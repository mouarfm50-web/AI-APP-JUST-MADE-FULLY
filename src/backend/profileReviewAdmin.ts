import express, { type NextFunction, type Request, type Response } from 'express';
import {
  adminGrantPromotionCredit,
  adminSetAccountStatus,
  adminUpdatePlatformSettings,
  adminUpsertFeeConfig,
  runFinancialMaintenance,
  topUpWallet,
  type EngineResult,
} from '../domain/engine.ts';
import {
  addProfileInternalReviewNote,
  assignProfileReviewAdminRole,
  authorizeAdminActor,
  decideProfileReview,
  getProfileReviewHistory,
  listProfilesForReview,
  revokeProfileReviewAdminRole,
  searchAssignableAccounts,
  type AdminActorIdentity,
  type AdminPermission,
  type AssignableAccountSummary,
  type ReviewableProfileSummary,
} from '../domain/profileReview.ts';
import { createInitialMarketplaceState } from '../domain/seed.ts';
import type {
  AccountStatus,
  AdminRole,
  AdminRoleAssignment,
  AdminRoleHistoryEntry,
  CorrectionFieldKey,
  FeeResolverScope,
  FeeSide,
  JobActivityType,
  KycReviewTask,
  KycStatus,
  MarketplaceState,
  ProfileReviewDecisionType,
  ProfileReviewNote,
  ProfileReviewRecord,
  ProfileTargetType,
} from '../domain/types.ts';
import {
  AdminAuthError,
  createLocalDevActorResolver,
} from './firebaseAdminAuth.ts';
import type {
  ProfileReviewPersistenceBackend,
  ResolvedAdminActor,
} from './firestoreProfileReviewAdapter.ts';
import type {
  AdminLedgerEntryType,
  FirestoreAdminOperationsBackend,
  PersistedPromotionRecord,
  ReconcileShortfallResult,
  ShortfallRecoverySource,
} from './firestoreAdminOperationsAdapter.ts';
import type {
  FirestoreFounderOwnershipService,
  FounderOwnershipRecord,
  FounderTransferRecord,
} from './firestoreFounderOwnership.ts';
import { classifyFirestoreError } from './firestorePaymobAdapter.ts';
import type { FirestoreKycMediaService } from './kycMediaService.ts';
import { getPublicPaymobConfigStatus } from './paymob.ts';

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export interface AdminServiceError {
  ok: false;
  httpStatus: number;
  code: string;
  messageEn: string;
  messageAr: string;
}

export interface AdminServiceSuccess<T> {
  ok: true;
  httpStatus: number;
  data: T;
}

export type AdminServiceResult<T> = AdminServiceSuccess<T> | AdminServiceError;

export interface AdminRouterOptions {
  /**
   * Production hook to extract a verified identity (e.g. Firebase Auth Bearer ID token).
   * SECURITY: Must NEVER trust a client-supplied role claim — role is always resolved
   * server-side from authoritative state or Firestore `/admins/{uid}`.
   */
  resolveActor?: (req: Request) => Promise<AdminActorIdentity | null> | AdminActorIdentity | null;
  /**
   * Short-lived GCS V4 Signed URL service for private KYC/storefront documents (P0-02).
   */
  kycMediaService?: FirestoreKycMediaService;
}

export interface ProfileReviewAdminServiceOptions {
  initialState?: MarketplaceState;
  persistence?: ProfileReviewPersistenceBackend;
  adminOps?: FirestoreAdminOperationsBackend;
  founderOwnership?: FirestoreFounderOwnershipService;
}

function mapEngineErrorToHttpStatus(code: string): number {
  switch (code) {
    case 'UNAUTHENTICATED':
    case 'INVALID_AUTH_TOKEN':
    case 'TOKEN_EXPIRED':
    case 'TOKEN_REVOKED':
      return 401;
    case 'EMAIL_NOT_VERIFIED':
    case 'FORBIDDEN_ADMIN_ACCESS':
    case 'INSUFFICIENT_ADMIN_PERMISSION':
    case 'SUPER_ADMIN_REQUIRED':
    case 'ROLE_ESCALATION_BLOCKED':
    case 'SELF_OR_FOUNDER_ASSIGNMENT_FORBIDDEN':
    case 'FORBIDDEN_ACCOUNT_CONTROL':
      return 403;
    case 'PROFILE_NOT_FOUND':
    case 'TARGET_ACCOUNT_NOT_FOUND':
    case 'ROLE_ASSIGNMENT_NOT_FOUND':
      return 404;
    case 'CONCURRENT_REVIEW_CONFLICT':
    case 'ROLE_ALREADY_ASSIGNED':
    case 'IDEMPOTENCY_KEY_CONFLICT':
      return 409;
    default:
      return 400;
  }
}

function toServiceFailure(res: Extract<EngineResult<unknown>, { ok: false }>): AdminServiceError {
  return {
    ok: false,
    httpStatus: mapEngineErrorToHttpStatus(res.code),
    code: res.code,
    messageEn: res.messageEn,
    messageAr: res.messageAr,
  };
}

function isServiceOptions(
  input: MarketplaceState | ProfileReviewAdminServiceOptions | undefined
): input is ProfileReviewAdminServiceOptions {
  return Boolean(
    input &&
      typeof input === 'object' &&
      ('persistence' in input ||
        'adminOps' in input ||
        'founderOwnership' in input ||
        'initialState' in input) &&
      !('customers' in input)
  );
}

/**
 * Authoritative server-side service for Profile Review Administration and
 * Founder/Super Admin role management.
 *
 * Supports two cleanly separated persistence backends:
 * 1. `FirestoreProfileReviewPersistenceAdapter` (transactional Firestore persistence
 *    for hosted/staging/production environments).
 * 2. Pure domain in-memory `MarketplaceState` (for local Preview and deterministic tests).
 *
 * Security guarantees:
 * - Every operation re-validates actor authentication, verified email, active role,
 *   and granular permission against current authoritative records (immediate revocation).
 * - Optimistic `expectedVersion` + atomic transactions/locks prevent conflicting
 *   concurrent review decisions.
 * - Financial, Ledger, Fee, Settings, Payment, Maintenance, and Account Control
 *   operations strictly require full ADMIN / SUPER_ADMIN permissions and return 403
 *   to PROFILE_REVIEW_ADMIN.
 */
export class ProfileReviewAdminService {
  private state: MarketplaceState;
  private readonly persistence?: ProfileReviewPersistenceBackend;
  private readonly adminOps?: FirestoreAdminOperationsBackend;
  private readonly founderOwnership?: FirestoreFounderOwnershipService;
  private profileLocks = new Map<string, Promise<unknown>>();

  constructor(input?: MarketplaceState | ProfileReviewAdminServiceOptions) {
    if (isServiceOptions(input)) {
      this.state = input.initialState ?? createInitialMarketplaceState();
      this.persistence = input.persistence;
      this.adminOps =
        input.adminOps ??
        (typeof input.persistence?.getAdminOperationsAdapter === 'function'
          ? input.persistence.getAdminOperationsAdapter()
          : undefined);
      this.founderOwnership =
        input.founderOwnership ??
        (typeof input.persistence?.getFounderOwnershipService === 'function'
          ? input.persistence.getFounderOwnershipService()
          : undefined);
    } else {
      this.state = input ?? createInitialMarketplaceState();
    }
  }

  hasPersistentAdapter(): boolean {
    return Boolean(this.persistence);
  }

  hasPersistentAdminOperations(): boolean {
    return Boolean(this.adminOps);
  }

  hasPersistentFounderOwnership(): boolean {
    return Boolean(this.founderOwnership);
  }

  getState(): MarketplaceState {
    return this.state;
  }

  async authorize(
    actor: AdminActorIdentity | null | undefined,
    permission: AdminPermission
  ): Promise<AdminServiceResult<ResolvedAdminActor>> {
    if (this.persistence) {
      return this.persistence.authorize(actor, permission);
    }
    const res = authorizeAdminActor(this.state, actor, permission);
    if (!res.ok) return toServiceFailure(res);
    return { ok: true, httpStatus: 200, data: res.data };
  }

  /**
   * Serializes concurrent review mutations targeting the same profileId in in-memory mode
   * so optimistic version checks are atomic even under parallel async requests.
   */
  private async withProfileLock<T>(profileId: string, fn: () => Promise<T> | T): Promise<T> {
    const previous = this.profileLocks.get(profileId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.profileLocks.set(profileId, tail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.profileLocks.get(profileId) === tail) {
        this.profileLocks.delete(profileId);
      }
    }
  }

  async listProfiles(params: {
    actor: AdminActorIdentity | null | undefined;
    profileType?: 'ALL' | ProfileTargetType;
    status?: 'ALL' | KycStatus;
    search?: string;
    pageSize?: number;
    cursor?: string;
  }): Promise<
    AdminServiceResult<{
      profiles: ReviewableProfileSummary[];
      pendingCount: number;
      nextCursor?: string | null;
      hasMore?: boolean;
      pageSize?: number;
    }>
  > {
    if (this.persistence) {
      return this.persistence.listProfiles(params);
    }
    const res = listProfilesForReview(this.state, {
      actor: params.actor as AdminActorIdentity,
      profileType: params.profileType,
      status: params.status,
      search: params.search,
    });
    if (!res.ok) return toServiceFailure(res);
    const allForType = listProfilesForReview(this.state, {
      actor: params.actor as AdminActorIdentity,
      profileType: params.profileType,
      status: 'ALL',
      search: undefined,
    });
    const pendingCount = allForType.ok
      ? allForType.data.filter((p) => p.verificationStatus === 'PENDING_REVIEW').length
      : res.data.filter((p) => p.verificationStatus === 'PENDING_REVIEW').length;
    return {
      ok: true,
      httpStatus: 200,
      data: {
        profiles: res.data,
        pendingCount,
        nextCursor: null,
        hasMore: false,
        pageSize: params.pageSize ?? 25,
      },
    };
  }

  async getProfileDetails(params: {
    actor: AdminActorIdentity | null | undefined;
    profileId: string;
  }): Promise<
    AdminServiceResult<{
      profile: ReviewableProfileSummary;
      decisions: ProfileReviewRecord[];
      notes: ProfileReviewNote[];
      tasks: KycReviewTask[];
    }>
  > {
    if (this.persistence) {
      return this.persistence.getProfileDetails(params);
    }
    const listRes = listProfilesForReview(this.state, {
      actor: params.actor as AdminActorIdentity,
    });
    if (!listRes.ok) return toServiceFailure(listRes);

    const profile = listRes.data.find((p) => p.profileId === params.profileId);
    if (!profile) {
      return {
        ok: false,
        httpStatus: 404,
        code: 'PROFILE_NOT_FOUND',
        messageAr: 'الملف المطلوب غير موجود.',
        messageEn: 'Profile not found.',
      };
    }

    const histRes = getProfileReviewHistory(this.state, {
      actor: params.actor as AdminActorIdentity,
      profileId: params.profileId,
    });
    if (!histRes.ok) return toServiceFailure(histRes);

    return {
      ok: true,
      httpStatus: 200,
      data: {
        profile,
        decisions: histRes.data.decisions,
        notes: histRes.data.notes,
        tasks: histRes.data.tasks,
      },
    };
  }

  async submitReviewDecision(params: {
    actor: AdminActorIdentity | null | undefined;
    profileId: string;
    profileType: ProfileTargetType;
    decisionType: ProfileReviewDecisionType;
    reason?: string;
    internalNote?: string;
    requestedFields?: Partial<Record<CorrectionFieldKey, string>>;
    expectedVersion?: number;
    idempotencyKey?: string;
    nowIso?: string;
  }): Promise<
    AdminServiceResult<{
      reviewRecord: ProfileReviewRecord;
      newStatus: KycStatus;
      newVersion: number;
      duplicate?: boolean;
    }>
  > {
    if (this.persistence) {
      return this.persistence.submitReviewDecision(params);
    }
    return this.withProfileLock(params.profileId, () => {
      const res = decideProfileReview(this.state, {
        actor: params.actor as AdminActorIdentity,
        profileId: params.profileId,
        profileType: params.profileType,
        decisionType: params.decisionType,
        reason: params.reason,
        internalNote: params.internalNote,
        requestedFields: params.requestedFields,
        expectedVersion: params.expectedVersion,
        nowIso: params.nowIso,
      });
      if (!res.ok) return toServiceFailure(res);
      this.state = res.state;
      return { ok: true, httpStatus: 200, data: res.data };
    });
  }

  async addInternalNote(params: {
    actor: AdminActorIdentity | null | undefined;
    profileId: string;
    profileType: ProfileTargetType;
    note: string;
    idempotencyKey?: string;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ reviewNote: ProfileReviewNote; duplicate?: boolean }>> {
    if (this.persistence) {
      return this.persistence.addInternalNote(params);
    }
    return this.withProfileLock(params.profileId, () => {
      const res = addProfileInternalReviewNote(this.state, {
        actor: params.actor as AdminActorIdentity,
        profileId: params.profileId,
        profileType: params.profileType,
        note: params.note,
        nowIso: params.nowIso,
      });
      if (!res.ok) return toServiceFailure(res);
      this.state = res.state;
      return { ok: true, httpStatus: 201, data: res.data };
    });
  }

  async searchAssignableAccounts(params: {
    actor: AdminActorIdentity | null | undefined;
    query: string;
  }): Promise<AdminServiceResult<{ accounts: AssignableAccountSummary[] }>> {
    if (this.persistence) {
      return this.persistence.searchAssignableAccounts(params);
    }
    const res = searchAssignableAccounts(this.state, {
      actor: params.actor as AdminActorIdentity,
      query: params.query,
    });
    if (!res.ok) return toServiceFailure(res);
    return { ok: true, httpStatus: 200, data: { accounts: res.data } };
  }

  async listRoleAssignments(actor: AdminActorIdentity | null | undefined): Promise<
    AdminServiceResult<{
      activeAssignments: AdminRoleAssignment[];
      allAssignments: AdminRoleAssignment[];
      history: AdminRoleHistoryEntry[];
    }>
  > {
    if (this.persistence) {
      return this.persistence.listRoleAssignments(actor);
    }
    const authz = await this.authorize(actor, 'roles:read');
    if (!authz.ok) return authz;

    const allAssignments = this.state.adminRoleAssignments ?? [];
    const activeAssignments = allAssignments.filter((a) => a.status === 'ACTIVE');
    const history = this.state.adminRoleHistory ?? [];
    return {
      ok: true,
      httpStatus: 200,
      data: { activeAssignments, allAssignments, history },
    };
  }

  async assignProfileReviewAdmin(params: {
    actor: AdminActorIdentity | null | undefined;
    targetIdentifier: string;
    targetRole?: AdminRole;
    reason?: string;
    idempotencyKey?: string;
    nowIso?: string;
  }): Promise<
    AdminServiceResult<{
      assignment: AdminRoleAssignment;
      historyEntry: AdminRoleHistoryEntry;
      duplicate?: boolean;
    }>
  > {
    if (this.persistence) {
      return this.persistence.assignProfileReviewAdmin(params);
    }
    const res = assignProfileReviewAdminRole(this.state, {
      actor: params.actor as AdminActorIdentity,
      targetIdentifier: params.targetIdentifier,
      targetRole: params.targetRole,
      reason: params.reason,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return { ok: true, httpStatus: 201, data: res.data };
  }

  async revokeProfileReviewAdmin(params: {
    actor: AdminActorIdentity | null | undefined;
    targetUserId: string;
    reason: string;
    idempotencyKey?: string;
    nowIso?: string;
  }): Promise<
    AdminServiceResult<{
      assignment: AdminRoleAssignment;
      historyEntry: AdminRoleHistoryEntry;
      duplicate?: boolean;
    }>
  > {
    if (this.persistence) {
      return this.persistence.revokeProfileReviewAdmin(params);
    }
    const res = revokeProfileReviewAdminRole(this.state, {
      actor: params.actor as AdminActorIdentity,
      targetUserId: params.targetUserId,
      reason: params.reason,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return { ok: true, httpStatus: 200, data: res.data };
  }

  // ---------------------------------------------------------------------------
  // Strictly Restricted Full-Admin Financial, Commercial, & System Endpoints
  // (Explicitly denied to PROFILE_REVIEW_ADMIN with 403 INSUFFICIENT_ADMIN_PERMISSION;
  //  delegated to durable transactional FirestoreAdminOperationsAdapter whenever active)
  // ---------------------------------------------------------------------------

  async adjustWallet(params: {
    actor: AdminActorIdentity | null | undefined;
    userId: string;
    amountEgp: number;
    idempotencyKey: string;
    reason?: string;
    nowIso?: string;
  }): Promise<
    AdminServiceResult<{
      ledgerEntryId: string;
      duplicate: boolean;
      bookBalance?: number;
      reservedBalance?: number;
      availableBalance?: number;
    }>
  > {
    if (this.adminOps) {
      if (!params.actor) {
        return {
          ok: false,
          httpStatus: 401,
          code: 'UNAUTHENTICATED',
          messageEn: 'Authentication is required.',
          messageAr: 'يجب تسجيل الدخول.',
        };
      }
      return this.adminOps.adjustWallet({
        actor: params.actor,
        userId: params.userId,
        amountEgp: params.amountEgp,
        idempotencyKey: params.idempotencyKey,
        reason: params.reason,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'wallet:manage');
    if (!authz.ok) return authz;

    const res = topUpWallet(this.state, {
      userId: params.userId,
      amountEgp: params.amountEgp,
      idempotencyKey: params.idempotencyKey,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return { ok: true, httpStatus: 200, data: res.data };
  }

  async createLedgerEntry(params: {
    actor: AdminActorIdentity | null | undefined;
    userId: string;
    amountEgp: number;
    entryType?: AdminLedgerEntryType;
    idempotencyKey: string;
    note?: string;
    nowIso?: string;
  }): Promise<
    AdminServiceResult<{
      ledgerEntryId: string;
      entryType?: AdminLedgerEntryType;
      duplicate: boolean;
      bookBalance?: number;
      reservedBalance?: number;
      availableBalance?: number;
    }>
  > {
    if (this.adminOps) {
      if (!params.actor) {
        return {
          ok: false,
          httpStatus: 401,
          code: 'UNAUTHENTICATED',
          messageEn: 'Authentication is required.',
          messageAr: 'يجب تسجيل الدخول.',
        };
      }
      return this.adminOps.createLedgerEntry({
        actor: params.actor,
        userId: params.userId,
        amountEgp: params.amountEgp,
        entryType: params.entryType,
        idempotencyKey: params.idempotencyKey,
        note: params.note,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'ledger:manage');
    if (!authz.ok) return authz;

    const res = topUpWallet(this.state, {
      userId: params.userId,
      amountEgp: params.amountEgp,
      idempotencyKey: params.idempotencyKey,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return { ok: true, httpStatus: 201, data: res.data };
  }

  async updateFeeConfig(params: {
    actor: AdminActorIdentity | null | undefined;
    side: FeeSide;
    scope: FeeResolverScope;
    categoryId: string | null;
    activityType: JobActivityType | null;
    amountEgp: number;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ updated: boolean; feeConfig?: unknown }>> {
    if (this.adminOps) {
      if (!params.actor) {
        return {
          ok: false,
          httpStatus: 401,
          code: 'UNAUTHENTICATED',
          messageEn: 'Authentication is required.',
          messageAr: 'يجب تسجيل الدخول.',
        };
      }
      return this.adminOps.updateFeeConfig({
        actor: params.actor,
        side: params.side,
        scope: params.scope,
        categoryId: params.categoryId,
        activityType: params.activityType,
        amountEgp: params.amountEgp,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'fees:manage');
    if (!authz.ok) return authz;

    const res = adminUpsertFeeConfig(this.state, {
      side: params.side,
      scope: params.scope,
      categoryId: params.categoryId,
      activityType: params.activityType,
      amountEgp: params.amountEgp,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return { ok: true, httpStatus: 200, data: { updated: true } };
  }

  async updatePlatformSettings(params: {
    actor: AdminActorIdentity | null | undefined;
    jobOpenWindowMinutes?: number;
    communicationWindowHours?: number;
    minTopUpEgp?: number;
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ updated: boolean; settings?: unknown }>> {
    if (this.adminOps) {
      if (!params.actor) {
        return {
          ok: false,
          httpStatus: 401,
          code: 'UNAUTHENTICATED',
          messageEn: 'Authentication is required.',
          messageAr: 'يجب تسجيل الدخول.',
        };
      }
      return this.adminOps.updatePlatformSettings({
        actor: params.actor,
        jobOpenWindowMinutes: params.jobOpenWindowMinutes,
        communicationWindowHours: params.communicationWindowHours,
        minTopUpEgp: params.minTopUpEgp,
        defaultCustomerFeeEgp: params.defaultCustomerFeeEgp,
        defaultProviderFeeEgp: params.defaultProviderFeeEgp,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'settings:manage');
    if (!authz.ok) return authz;

    const res = adminUpdatePlatformSettings(this.state, {
      jobOpenWindowMinutes: params.jobOpenWindowMinutes,
      communicationWindowHours: params.communicationWindowHours,
      minTopUpEgp: params.minTopUpEgp,
      defaultCustomerFeeEgp: params.defaultCustomerFeeEgp,
      defaultProviderFeeEgp: params.defaultProviderFeeEgp,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return { ok: true, httpStatus: 200, data: { updated: true } };
  }

  async getPaymentConfig(params: {
    actor: AdminActorIdentity | null | undefined;
  }): Promise<AdminServiceResult<{ config?: unknown; runtimeStatus: unknown }>> {
    if (this.adminOps) {
      if (!params.actor) {
        return {
          ok: false,
          httpStatus: 401,
          code: 'UNAUTHENTICATED',
          messageEn: 'Authentication is required.',
          messageAr: 'يجب تسجيل الدخول.',
        };
      }
      return this.adminOps.getPaymentConfig({ actor: params.actor });
    }

    const authz = await this.authorize(params.actor, 'payments:manage');
    if (!authz.ok) return authz;
    return {
      ok: true,
      httpStatus: 200,
      data: { runtimeStatus: getPublicPaymobConfigStatus() },
    };
  }

  async updatePaymentConfig(params: {
    actor: AdminActorIdentity | null | undefined;
    patch?: Record<string, unknown>;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ allowed: boolean; config?: unknown; runtimeStatus?: unknown }>> {
    if (this.adminOps) {
      if (!params.actor) {
        return {
          ok: false,
          httpStatus: 401,
          code: 'UNAUTHENTICATED',
          messageEn: 'Authentication is required.',
          messageAr: 'يجب تسجيل الدخول.',
        };
      }
      return this.adminOps.updatePaymentConfig({
        actor: params.actor,
        patch: params.patch,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'payments:manage');
    if (!authz.ok) return authz;
    return { ok: true, httpStatus: 200, data: { allowed: true } };
  }

  async runMaintenance(params: {
    actor: AdminActorIdentity | null | undefined;
    idempotencyKey?: string;
    batchLimit?: number;
    nowIso?: string;
  }): Promise<
    AdminServiceResult<{
      runId?: string;
      duplicate?: boolean;
      expiredJobsCount: number;
      releasedReservationsCount: number;
      expiredCreditsCount: number;
    }>
  > {
    if (this.adminOps) {
      if (!params.actor) {
        return {
          ok: false,
          httpStatus: 401,
          code: 'UNAUTHENTICATED',
          messageEn: 'Authentication is required.',
          messageAr: 'يجب تسجيل الدخول.',
        };
      }
      return this.adminOps.runMaintenance({
        actor: params.actor,
        idempotencyKey: params.idempotencyKey,
        batchLimit: params.batchLimit,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'maintenance:run');
    if (!authz.ok) return authz;

    const res = runFinancialMaintenance(this.state, {
      actorId: authz.data.actorId,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return { ok: true, httpStatus: 200, data: res.data };
  }

  async updateAccountStatus(params: {
    actor: AdminActorIdentity | null | undefined;
    userId: string;
    targetRole: 'CUSTOMER' | 'PROVIDER';
    nextStatus: AccountStatus;
    visibleReason: string;
    internalNote: string;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ status: AccountStatus; userId?: string }>> {
    if (this.adminOps) {
      if (!params.actor) {
        return {
          ok: false,
          httpStatus: 401,
          code: 'UNAUTHENTICATED',
          messageEn: 'Authentication is required.',
          messageAr: 'يجب تسجيل الدخول.',
        };
      }
      return this.adminOps.updateAccountStatus({
        actor: params.actor,
        userId: params.userId,
        targetRole: params.targetRole,
        nextStatus: params.nextStatus,
        visibleReason: params.visibleReason,
        internalNote: params.internalNote,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;

    const res = adminSetAccountStatus(this.state, {
      userId: params.userId,
      targetRole: params.targetRole,
      nextStatus: params.nextStatus,
      visibleReason: params.visibleReason,
      internalNote: params.internalNote,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return { ok: true, httpStatus: 200, data: { status: params.nextStatus } };
  }

  async grantPromotion(params: {
    actor: AdminActorIdentity | null | undefined;
    targetUserId: string;
    targetRole: 'CUSTOMER' | 'PROVIDER';
    code: string;
    discountType: 'FREE_MATCH' | 'FIXED_EGP';
    valueEgp: number;
    validDays: number;
    titleAr?: string;
    titleEn?: string;
    idempotencyKey: string;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ promotion: PersistedPromotionRecord; duplicate: boolean }>> {
    if (this.adminOps) {
      if (!params.actor) {
        return {
          ok: false,
          httpStatus: 401,
          code: 'UNAUTHENTICATED',
          messageEn: 'Authentication is required.',
          messageAr: 'يجب تسجيل الدخول.',
        };
      }
      return this.adminOps.grantPromotion({
        actor: params.actor,
        targetUserId: params.targetUserId,
        targetRole: params.targetRole,
        code: params.code,
        discountType: params.discountType,
        valueEgp: params.valueEgp,
        validDays: params.validDays,
        titleAr: params.titleAr,
        titleEn: params.titleEn,
        idempotencyKey: params.idempotencyKey,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'promotions:manage');
    if (!authz.ok) return authz;

    if (params.targetRole !== 'CUSTOMER' && params.targetRole !== 'PROVIDER') {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_TARGET_ROLE',
        messageEn: 'targetRole must be CUSTOMER or PROVIDER.',
        messageAr: 'يجب أن يكون دور المستفيد CUSTOMER أو PROVIDER.',
      };
    }
    if (params.discountType !== 'FREE_MATCH' && params.discountType !== 'FIXED_EGP') {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_DISCOUNT_TYPE',
        messageEn: 'discountType must be FREE_MATCH or FIXED_EGP.',
        messageAr: 'يجب أن يكون نوع الخصم FREE_MATCH أو FIXED_EGP.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const res = adminGrantPromotionCredit(this.state, {
      userId: params.targetUserId,
      code: params.code,
      titleAr: params.titleAr ?? '',
      titleEn: params.titleEn ?? '',
      targetRole: params.targetRole,
      discountType: params.discountType,
      valueEgp: params.discountType === 'FREE_MATCH' ? 0 : params.valueEgp,
      validDays: params.validDays,
      nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    const created = res.state.promotionCredits.find((c) => c.id === res.data.creditId)!;
    const promotion: PersistedPromotionRecord = {
      id: created.id,
      code: created.code,
      targetRole: params.targetRole,
      targetUserId: created.userId,
      discountType: created.discountType,
      value: created.valueEgp,
      status: 'ACTIVE',
      validFrom: nowIso,
      validTo: created.expiresAt,
      createdAt: nowIso,
      updatedAt: nowIso,
      titleAr: created.titleAr,
      titleEn: created.titleEn,
    };
    return { ok: true, httpStatus: 201, data: { promotion, duplicate: false } };
  }

  // ===========================================================================
  // Founder Ownership Lifecycle & Two-Step Transfer
  // ===========================================================================

  async getFounderOwnershipStatus(params: {
    actor: AdminActorIdentity | null | undefined;
    nowIso?: string;
  }): Promise<
    AdminServiceResult<{
      initialized: boolean;
      ownership: FounderOwnershipRecord | null;
      pendingTransfer: FounderTransferRecord | null;
    }>
  > {
    if (!params.actor || !params.actor.uid) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required.',
        messageAr: 'يجب تسجيل الدخول.',
      };
    }
    if (!this.founderOwnership) {
      return {
        ok: false,
        httpStatus: 503,
        code: 'PERSISTENCE_REQUIRED',
        messageEn: 'Durable Firestore persistence is required for Founder ownership operations.',
        messageAr: 'يتطلب عرض ملكية المؤسس تفعيل قاعدة بيانات Firestore الدائمة.',
      };
    }
    return this.founderOwnership.getOwnershipStatus({
      actor: params.actor,
      nowIso: params.nowIso,
    });
  }

  async bootstrapFounder(params: {
    actor: AdminActorIdentity | null | undefined;
    bootstrapSecret?: string;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ ownership: FounderOwnershipRecord }>> {
    if (!params.actor || !params.actor.uid) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authenticated identity is required to bootstrap Founder ownership.',
        messageAr: 'يجب تسجيل الدخول لتهيئة ملكية المؤسس.',
      };
    }
    if (!this.founderOwnership) {
      return {
        ok: false,
        httpStatus: 503,
        code: 'PERSISTENCE_REQUIRED',
        messageEn: 'Durable Firestore persistence is required for Founder bootstrap.',
        messageAr: 'تتطلب تهيئة المؤسس تفعيل قاعدة بيانات Firestore الدائمة.',
      };
    }
    return this.founderOwnership.bootstrapFounder({
      actor: params.actor,
      bootstrapSecret: params.bootstrapSecret,
      nowIso: params.nowIso,
    });
  }

  async initiateFounderTransfer(params: {
    actor: AdminActorIdentity | null | undefined;
    targetUid: string;
    reason?: string;
    idempotencyKey: string;
    expiresInHours?: number;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ transfer: FounderTransferRecord; duplicate: boolean }>> {
    if (!params.actor || !params.actor.uid) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required.',
        messageAr: 'يجب تسجيل الدخول.',
      };
    }
    if (!this.founderOwnership) {
      return {
        ok: false,
        httpStatus: 503,
        code: 'PERSISTENCE_REQUIRED',
        messageEn: 'Durable Firestore persistence is required for Founder ownership transfers.',
        messageAr: 'يتطلب نقل ملكية المؤسس تفعيل قاعدة بيانات Firestore الدائمة.',
      };
    }
    return this.founderOwnership.initiateFounderTransfer({
      actor: params.actor,
      targetUid: params.targetUid,
      reason: params.reason,
      idempotencyKey: params.idempotencyKey,
      expiresInHours: params.expiresInHours,
      nowIso: params.nowIso,
    });
  }

  async acceptFounderTransfer(params: {
    actor: AdminActorIdentity | null | undefined;
    transferId: string;
    nowIso?: string;
  }): Promise<
    AdminServiceResult<{
      ownership: FounderOwnershipRecord;
      transfer: FounderTransferRecord;
    }>
  > {
    if (!params.actor || !params.actor.uid) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required.',
        messageAr: 'يجب تسجيل الدخول.',
      };
    }
    if (!this.founderOwnership) {
      return {
        ok: false,
        httpStatus: 503,
        code: 'PERSISTENCE_REQUIRED',
        messageEn: 'Durable Firestore persistence is required for Founder ownership transfers.',
        messageAr: 'يتطلب قبول ملكية المؤسس تفعيل قاعدة بيانات Firestore الدائمة.',
      };
    }
    return this.founderOwnership.acceptFounderTransfer({
      actor: params.actor,
      transferId: params.transferId,
      nowIso: params.nowIso,
    });
  }

  async cancelFounderTransfer(params: {
    actor: AdminActorIdentity | null | undefined;
    transferId: string;
    reason?: string;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ transfer: FounderTransferRecord }>> {
    if (!params.actor || !params.actor.uid) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required.',
        messageAr: 'يجب تسجيل الدخول.',
      };
    }
    if (!this.founderOwnership) {
      return {
        ok: false,
        httpStatus: 503,
        code: 'PERSISTENCE_REQUIRED',
        messageEn: 'Durable Firestore persistence is required for Founder ownership transfers.',
        messageAr: 'يتطلب إلغاء نقل ملكية المؤسس تفعيل قاعدة بيانات Firestore الدائمة.',
      };
    }
    return this.founderOwnership.cancelFounderTransfer({
      actor: params.actor,
      transferId: params.transferId,
      reason: params.reason,
      nowIso: params.nowIso,
    });
  }

  async reconcileReversalShortfall(params: {
    actor: AdminActorIdentity | null | undefined;
    paymentId: string;
    recoveryAmountEgp: number;
    recoverySource: ShortfallRecoverySource;
    idempotencyKey: string;
    note?: string;
    nowIso?: string;
  }): Promise<AdminServiceResult<ReconcileShortfallResult>> {
    if (this.adminOps) {
      if (!params.actor) {
        return {
          ok: false,
          httpStatus: 401,
          code: 'UNAUTHENTICATED',
          messageEn: 'Authentication is required.',
          messageAr: 'يجب تسجيل الدخول.',
        };
      }
      return this.adminOps.reconcileReversalShortfall({
        actor: params.actor,
        paymentId: params.paymentId,
        recoveryAmountEgp: params.recoveryAmountEgp,
        recoverySource: params.recoverySource,
        idempotencyKey: params.idempotencyKey,
        note: params.note,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'wallet:manage');
    if (!authz.ok) return authz;

    return {
      ok: false,
      httpStatus: 503,
      code: 'PERSISTENCE_REQUIRED',
      messageEn: 'Durable Firestore persistence is required for reversal shortfall reconciliation.',
      messageAr: 'تتطلب تسوية عجز الاسترداد تفعيل قاعدة بيانات Firestore الدائمة.',
    };
  }
}

interface AuthenticatedAdminRequest extends Request {
  resolvedActor?: AdminActorIdentity | null;
}

function readIdempotencyKey(req: Request, body: Record<string, unknown>): string | undefined {
  if (typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()) {
    return body.idempotencyKey.trim();
  }
  const headerVal = req.headers['x-idempotency-key'];
  if (typeof headerVal === 'string' && headerVal.trim()) {
    return headerVal.trim();
  }
  return undefined;
}

export function createAdminRouter(
  service: ProfileReviewAdminService = new ProfileReviewAdminService(),
  options: AdminRouterOptions = {}
): express.Router {
  const router = express.Router();
  const resolveActor = options.resolveActor ?? createLocalDevActorResolver();

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Extract verified actor identity once per request (never trusts client-claimed roles)
  router.use(async (req: AuthenticatedAdminRequest, res: Response, next: NextFunction) => {
    try {
      req.resolvedActor = await resolveActor(req);
      next();
    } catch (err) {
      if (err instanceof AdminAuthError) {
        res.status(err.httpStatus).json({
          ok: false,
          code: err.code,
          messageEn: err.messageEn,
          messageAr: err.messageAr,
        });
        return;
      }
      next(err);
    }
  });

  const requirePermission = (permission: AdminPermission) => {
    return async (req: AuthenticatedAdminRequest, res: Response, next: NextFunction) => {
      try {
        const authz = await service.authorize(req.resolvedActor, permission);
        if (!authz.ok) {
          res.status(authz.httpStatus).json({
            ok: false,
            code: authz.code,
            messageEn: authz.messageEn,
            messageAr: authz.messageAr,
          });
          return;
        }
        next();
      } catch (err) {
        next(err);
      }
    };
  };

  const sendResult = <T>(res: Response, result: AdminServiceResult<T>) => {
    if (!result.ok) {
      res.status(result.httpStatus).json({
        ok: false,
        code: result.code,
        messageEn: result.messageEn,
        messageAr: result.messageAr,
      });
      return;
    }
    res.status(result.httpStatus).json({ ok: true, ...result.data });
  };

  const asyncRoute =
    (handler: (req: AuthenticatedAdminRequest, res: Response) => Promise<void>) =>
    (req: AuthenticatedAdminRequest, res: Response, next: NextFunction) => {
      void handler(req, res).catch(next);
    };

  // ===========================================================================
  // 1. Profile Review Administration Routes (PROFILE_REVIEW_ADMIN, ADMIN, SUPER_ADMIN)
  // ===========================================================================

  router.get(
    '/profiles',
    asyncRoute(async (req, res) => {
      const rawType = typeof req.query.type === 'string' ? req.query.type.toUpperCase() : 'ALL';
      const profileType: 'ALL' | ProfileTargetType =
        rawType === 'CUSTOMER' || rawType === 'PROVIDER' ? rawType : 'ALL';

      const rawStatus =
        typeof req.query.status === 'string' ? req.query.status.toUpperCase() : 'ALL';
      const validStatuses: ReadonlyArray<KycStatus> = [
        'DRAFT',
        'PENDING_REVIEW',
        'APPROVED',
        'REJECTED',
        'SUSPENDED',
      ];
      const status: 'ALL' | KycStatus = validStatuses.includes(rawStatus as KycStatus)
        ? (rawStatus as KycStatus)
        : 'ALL';

      const search = typeof req.query.search === 'string' ? req.query.search : '';
      const rawPageSize =
        typeof req.query.pageSize === 'string' ? Number(req.query.pageSize) : undefined;
      const pageSize =
        typeof rawPageSize === 'number' && Number.isFinite(rawPageSize) ? rawPageSize : undefined;
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
      sendResult(
        res,
        await service.listProfiles({
          actor: req.resolvedActor,
          profileType,
          status,
          search,
          pageSize,
          cursor,
        })
      );
    })
  );

  router.get(
    '/profiles/:profileId',
    asyncRoute(async (req, res) => {
      const profileId = String(req.params.profileId ?? '').trim();
      sendResult(
        res,
        await service.getProfileDetails({
          actor: req.resolvedActor,
          profileId,
        })
      );
    })
  );

  router.get(
    '/profiles/:profileId/documents/:docKey/signed-url',
    requirePermission('profile:read'),
    asyncRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      if (!options.kycMediaService) {
        res.status(503).json({
          ok: false,
          code: 'KYC_MEDIA_SIGNING_UNAVAILABLE',
          messageEn: 'Private KYC media signing service is not configured on this server.',
          messageAr: 'خدمة إصدار الروابط المؤقتة لمستندات التوثيق غير مهيأة على هذا الخادم.',
        });
        return;
      }
      const profileId = String(req.params.profileId ?? '').trim();
      const docKey = String(req.params.docKey ?? '').trim();
      const result = await options.kycMediaService.issueReviewerSignedUrl({
        actor: req.resolvedActor,
        profileId,
        docKey,
      });
      sendResult(res, result);
    })
  );

  router.post(
    '/profiles/:profileId/decision',
    requirePermission('profile:review'),
    asyncRoute(async (req, res) => {
      const profileId = String(req.params.profileId ?? '').trim();
      if (!VALID_ID_REGEX.test(profileId)) {
        res.status(400).json({ ok: false, code: 'INVALID_INPUT', messageEn: 'Invalid profileId.' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const profileType = body.profileType;
      const decisionType = body.decisionType;

      if (profileType !== 'CUSTOMER' && profileType !== 'PROVIDER') {
        res.status(400).json({
          ok: false,
          code: 'INVALID_PROFILE_TYPE',
          messageEn: 'profileType must be CUSTOMER or PROVIDER.',
        });
        return;
      }

      if (
        decisionType !== 'APPROVED' &&
        decisionType !== 'REJECTED' &&
        decisionType !== 'CHANGES_REQUESTED'
      ) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_DECISION_TYPE',
          messageEn: 'decisionType must be APPROVED, REJECTED, or CHANGES_REQUESTED.',
        });
        return;
      }

      const expectedVersion =
        typeof body.expectedVersion === 'number' && Number.isInteger(body.expectedVersion)
          ? body.expectedVersion
          : undefined;

      const requestedFields =
        body.requestedFields && typeof body.requestedFields === 'object'
          ? (body.requestedFields as Partial<Record<CorrectionFieldKey, string>>)
          : undefined;

      const result = await service.submitReviewDecision({
        actor: req.resolvedActor,
        profileId,
        profileType,
        decisionType,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        internalNote: typeof body.internalNote === 'string' ? body.internalNote : undefined,
        requestedFields,
        expectedVersion,
        idempotencyKey: readIdempotencyKey(req, body),
      });
      sendResult(res, result);
    })
  );

  router.post(
    '/profiles/:profileId/notes',
    requirePermission('profile:note'),
    asyncRoute(async (req, res) => {
      const profileId = String(req.params.profileId ?? '').trim();
      if (!VALID_ID_REGEX.test(profileId)) {
        res.status(400).json({ ok: false, code: 'INVALID_INPUT', messageEn: 'Invalid profileId.' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const profileType = body.profileType;
      if (profileType !== 'CUSTOMER' && profileType !== 'PROVIDER') {
        res.status(400).json({
          ok: false,
          code: 'INVALID_PROFILE_TYPE',
          messageEn: 'profileType must be CUSTOMER or PROVIDER.',
        });
        return;
      }

      const result = await service.addInternalNote({
        actor: req.resolvedActor,
        profileId,
        profileType,
        note: typeof body.note === 'string' ? body.note : '',
        idempotencyKey: readIdempotencyKey(req, body),
      });
      sendResult(res, result);
    })
  );

  // ===========================================================================
  // 2. Founder / Super Admin Role Management Routes (SUPER_ADMIN ONLY)
  // ===========================================================================

  router.get(
    '/roles/search',
    asyncRoute(async (req, res) => {
      const query = typeof req.query.q === 'string' ? req.query.q : '';
      sendResult(
        res,
        await service.searchAssignableAccounts({
          actor: req.resolvedActor,
          query,
        })
      );
    })
  );

  router.get(
    '/roles',
    asyncRoute(async (req, res) => {
      sendResult(res, await service.listRoleAssignments(req.resolvedActor));
    })
  );

  router.post(
    '/roles/assign',
    requirePermission('roles:assign'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const targetIdentifier =
        typeof body.targetIdentifier === 'string' ? body.targetIdentifier : '';
      const targetRole =
        typeof body.targetRole === 'string' ? (body.targetRole as AdminRole) : undefined;
      const reason = typeof body.reason === 'string' ? body.reason : undefined;

      sendResult(
        res,
        await service.assignProfileReviewAdmin({
          actor: req.resolvedActor,
          targetIdentifier,
          targetRole,
          reason,
          idempotencyKey: readIdempotencyKey(req, body),
        })
      );
    })
  );

  router.post(
    '/roles/revoke',
    requirePermission('roles:revoke'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const targetUserId =
        typeof body.targetUserId === 'string' ? body.targetUserId.trim() : '';
      const reason = typeof body.reason === 'string' ? body.reason : '';

      if (!VALID_ID_REGEX.test(targetUserId)) {
        res
          .status(400)
          .json({ ok: false, code: 'INVALID_INPUT', messageEn: 'Invalid targetUserId.' });
        return;
      }

      sendResult(
        res,
        await service.revokeProfileReviewAdmin({
          actor: req.resolvedActor,
          targetUserId,
          reason,
          idempotencyKey: readIdempotencyKey(req, body),
        })
      );
    })
  );

  // ===========================================================================
  // 3. Strictly Restricted Full-Admin Financial, Commercial & System Routes
  // (All denied to PROFILE_REVIEW_ADMIN via server-side RBAC middleware)
  // ===========================================================================

  router.post(
    '/wallet/adjust',
    requirePermission('wallet:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.adjustWallet({
          actor: req.resolvedActor,
          userId: typeof body.userId === 'string' ? body.userId : '',
          amountEgp: Number(body.amountEgp),
          idempotencyKey: readIdempotencyKey(req, body) ?? '',
          reason: typeof body.reason === 'string' ? body.reason : undefined,
        })
      );
    })
  );

  router.post(
    '/ledger/entry',
    requirePermission('ledger:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const entryType =
        body.entryType === 'TOP_UP' ||
        body.entryType === 'ADMIN_ADJUSTMENT' ||
        body.entryType === 'TECHNICAL_REFUND'
          ? body.entryType
          : undefined;
      sendResult(
        res,
        await service.createLedgerEntry({
          actor: req.resolvedActor,
          userId: typeof body.userId === 'string' ? body.userId : '',
          amountEgp: Number(body.amountEgp),
          entryType,
          idempotencyKey: readIdempotencyKey(req, body) ?? '',
          note: typeof body.note === 'string' ? body.note : undefined,
        })
      );
    })
  );

  router.post(
    '/fees',
    requirePermission('fees:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const side: FeeSide = body.side === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER';
      const scope: FeeResolverScope =
        body.scope === 'PARENT_OVERRIDE' ||
        body.scope === 'CATEGORY_OVERRIDE' ||
        body.scope === 'ACTIVITY_DEFAULT'
          ? body.scope
          : 'GENERAL_DEFAULT';
      const categoryId = typeof body.categoryId === 'string' ? body.categoryId : null;
      const activityType: JobActivityType | null =
        body.activityType === 'SERVICES' || body.activityType === 'PRODUCTS_AND_GOODS'
          ? body.activityType
          : null;
      sendResult(
        res,
        await service.updateFeeConfig({
          actor: req.resolvedActor,
          side,
          scope,
          categoryId,
          activityType,
          amountEgp: Number(body.amountEgp),
        })
      );
    })
  );

  router.post(
    '/settings',
    requirePermission('settings:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.updatePlatformSettings({
          actor: req.resolvedActor,
          jobOpenWindowMinutes:
            typeof body.jobOpenWindowMinutes === 'number' ? body.jobOpenWindowMinutes : undefined,
          communicationWindowHours:
            typeof body.communicationWindowHours === 'number'
              ? body.communicationWindowHours
              : undefined,
          minTopUpEgp: typeof body.minTopUpEgp === 'number' ? body.minTopUpEgp : undefined,
          defaultCustomerFeeEgp:
            typeof body.defaultCustomerFeeEgp === 'number'
              ? body.defaultCustomerFeeEgp
              : undefined,
          defaultProviderFeeEgp:
            typeof body.defaultProviderFeeEgp === 'number'
              ? body.defaultProviderFeeEgp
              : undefined,
        })
      );
    })
  );

  router.get(
    '/payments/config',
    requirePermission('payments:manage'),
    asyncRoute(async (req, res) => {
      sendResult(res, await service.getPaymentConfig({ actor: req.resolvedActor }));
    })
  );

  router.post(
    '/payments/config',
    requirePermission('payments:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.updatePaymentConfig({ actor: req.resolvedActor, patch: body })
      );
    })
  );

  router.post(
    '/maintenance/run',
    requirePermission('maintenance:run'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.runMaintenance({
          actor: req.resolvedActor,
          idempotencyKey: readIdempotencyKey(req, body),
          batchLimit: typeof body.batchLimit === 'number' ? body.batchLimit : undefined,
        })
      );
    })
  );

  router.post(
    '/accounts/status',
    requirePermission('accounts:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const targetRole = body.targetRole === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER';
      const nextStatus: AccountStatus = body.nextStatus === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE';
      sendResult(
        res,
        await service.updateAccountStatus({
          actor: req.resolvedActor,
          userId: typeof body.userId === 'string' ? body.userId : '',
          targetRole,
          nextStatus,
          visibleReason: typeof body.visibleReason === 'string' ? body.visibleReason : '',
          internalNote: typeof body.internalNote === 'string' ? body.internalNote : '',
        })
      );
    })
  );

  router.post(
    '/promotions',
    requirePermission('promotions:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const targetRole =
        body.targetRole === 'PROVIDER'
          ? 'PROVIDER'
          : body.targetRole === 'CUSTOMER'
            ? 'CUSTOMER'
            : ('' as 'CUSTOMER' | 'PROVIDER');
      const discountType =
        body.discountType === 'FREE_MATCH'
          ? 'FREE_MATCH'
          : body.discountType === 'FIXED_EGP'
            ? 'FIXED_EGP'
            : ('' as 'FREE_MATCH' | 'FIXED_EGP');
      sendResult(
        res,
        await service.grantPromotion({
          actor: req.resolvedActor,
          targetUserId: typeof body.targetUserId === 'string' ? body.targetUserId : '',
          targetRole,
          code: typeof body.code === 'string' ? body.code : '',
          discountType,
          valueEgp: Number(body.valueEgp ?? body.value ?? 0),
          validDays: Number(body.validDays),
          titleAr: typeof body.titleAr === 'string' ? body.titleAr : undefined,
          titleEn: typeof body.titleEn === 'string' ? body.titleEn : undefined,
          idempotencyKey: readIdempotencyKey(req, body) ?? '',
        })
      );
    })
  );

  // ===========================================================================
  // 4. Authoritative Founder Ownership & Two-Step Transfer Routes
  // ===========================================================================

  router.get(
    '/ownership/founder',
    asyncRoute(async (req, res) => {
      sendResult(
        res,
        await service.getFounderOwnershipStatus({
          actor: req.resolvedActor,
        })
      );
    })
  );

  router.post(
    '/ownership/founder/bootstrap',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const headerSecret =
        typeof req.headers['x-founder-bootstrap-secret'] === 'string'
          ? req.headers['x-founder-bootstrap-secret']
          : undefined;
      sendResult(
        res,
        await service.bootstrapFounder({
          actor: req.resolvedActor,
          bootstrapSecret:
            typeof body.bootstrapSecret === 'string' ? body.bootstrapSecret : headerSecret,
        })
      );
    })
  );

  router.post(
    '/ownership/founder/transfer/initiate',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.initiateFounderTransfer({
          actor: req.resolvedActor,
          targetUid: typeof body.targetUid === 'string' ? body.targetUid : '',
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          idempotencyKey: readIdempotencyKey(req, body) ?? '',
          expiresInHours: typeof body.expiresInHours === 'number' ? body.expiresInHours : undefined,
        })
      );
    })
  );

  router.post(
    '/ownership/founder/transfer/accept',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.acceptFounderTransfer({
          actor: req.resolvedActor,
          transferId: typeof body.transferId === 'string' ? body.transferId : '',
        })
      );
    })
  );

  router.post(
    '/ownership/founder/transfer/cancel',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.cancelFounderTransfer({
          actor: req.resolvedActor,
          transferId: typeof body.transferId === 'string' ? body.transferId : '',
          reason: typeof body.reason === 'string' ? body.reason : undefined,
        })
      );
    })
  );

  // ===========================================================================
  // 5. Reversal Shortfall Reconciliation Route (Full Admin Only)
  // ===========================================================================

  const handleShortfallReconcile = asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawSource =
      typeof body.recoverySource === 'string'
        ? (body.recoverySource.trim() as ShortfallRecoverySource)
        : ('' as ShortfallRecoverySource);
    sendResult(
      res,
      await service.reconcileReversalShortfall({
        actor: req.resolvedActor,
        paymentId: String(req.params.paymentId ?? ''),
        recoveryAmountEgp: Number(body.recoveryAmountEgp),
        recoverySource: rawSource,
        idempotencyKey: readIdempotencyKey(req, body) ?? '',
        note: typeof body.note === 'string' ? body.note : undefined,
      })
    );
  });

  router.post(
    '/reversals/shortfalls/:paymentId/reconcile',
    requirePermission('wallet:manage'),
    handleShortfallReconcile
  );

  router.post(
    '/payments/shortfalls/:paymentId/reconcile',
    requirePermission('wallet:manage'),
    handleShortfallReconcile
  );

  // Sanitized error handler for persistence/runtime failures (never leaks stack traces or secrets)
  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AdminAuthError) {
      res.status(err.httpStatus).json({
        ok: false,
        code: err.code,
        messageEn: err.messageEn,
        messageAr: err.messageAr,
      });
      return;
    }
    const rawCode =
      err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
    const rawMsg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
    if (
      rawCode === 14 ||
      rawCode === 4 ||
      rawCode === 7 ||
      rawCode === 16 ||
      rawCode === 'unavailable' ||
      rawCode === 'deadline-exceeded' ||
      rawMsg.includes('unavailable') ||
      rawMsg.includes('deadline_exceeded') ||
      rawMsg.includes('permission_denied') ||
      rawMsg.includes('timed out')
    ) {
      const classified = classifyFirestoreError(err);
      res.status(classified.httpStatus).json({
        ok: false,
        code: classified.code,
        messageEn: classified.messageEn,
        messageAr: 'خدمة قاعدة البيانات غير متاحة مؤقتاً. يرجى المحاولة مرة أخرى.',
      });
      return;
    }
    res.status(500).json({
      ok: false,
      code: 'ADMIN_BACKEND_ERROR',
      messageEn: 'An internal administrative backend error occurred. Please retry.',
      messageAr: 'حدث خطأ داخلي في الخادم الإداري. يرجى المحاولة مرة أخرى.',
    });
  });

  return router;
}
