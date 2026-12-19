import express, { type NextFunction, type Request, type Response } from 'express';
import {
  adminCreateCategory,
  adminDecideCategoryChangeRequest,
  adminDeleteFeeConfig,
  adminDeleteOrDeactivateCategory,
  adminGrantPromotionCredit,
  adminReactivateCategory,
  adminResetFeeExceptions,
  adminSetAccountStatus,
  adminToggleReviewVisibility,
  adminUpdateCategoryConfig,
  adminUpdatePlatformSettings,
  adminUpdateWalkingDeliverySettings,
  adminUpsertFeeConfig,
  decideReclassificationRequest,
  replyComplaintInState,
  runFinancialMaintenance,
  submitReclassificationRequest,
  topUpWallet,
  type EngineResult,
} from '../domain/engine.ts';
import { countCategoryReferencesInState } from '../domain/categories.ts';
import { computeWalletSummary } from '../domain/eligibility.ts';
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
  ActivityType,
  AdminMessageRecord,
  AdminRole,
  AdminRoleAssignment,
  AdminRoleHistoryEntry,
  CategoryChangeRequest,
  CategoryReferenceReport,
  ComplaintRecord,
  ComplaintStatus,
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
  PromotionAudience,
  ProviderReclassificationRequest,
  ProviderType,
  ServiceCategory,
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
  AdminAccountSummaryRecord,
  AdminAuditLogRecord,
  AdminLedgerEntryType,
  AdminOverviewSummary,
  AdminReviewRecord,
  AdminShortfallRecord,
  FirestoreAdminOperationsBackend,
  PersistedFeeConfigRecord,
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
  details?: unknown;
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
  /**
   * When true (production/staging runtimes), strictly forbids silently falling back to an
   * in-memory demo MarketplaceState if a durable Firestore persistence adapter is absent.
   */
  requirePersistence?: boolean;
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
    case 'SELF_REVIEW_FORBIDDEN':
    case 'FORBIDDEN_ACCOUNT_CONTROL':
      return 403;
    case 'PROFILE_NOT_FOUND':
    case 'TARGET_ACCOUNT_NOT_FOUND':
    case 'ROLE_ASSIGNMENT_NOT_FOUND':
    case 'CATEGORY_NOT_FOUND':
      return 404;
    case 'CONCURRENT_REVIEW_CONFLICT':
    case 'ROLE_ALREADY_ASSIGNED':
    case 'IDEMPOTENCY_KEY_CONFLICT':
    case 'CATEGORY_HAS_REFERENCES':
    case 'CATEGORY_ALREADY_EXISTS':
    case 'PENDING_CATEGORY_REQUEST_EXISTS':
    case 'PENDING_RECLASSIFICATION_EXISTS':
    case 'REQUEST_ALREADY_DECIDED':
      return 409;
    default:
      return 400;
  }
}

function toServiceFailure(res: Extract<EngineResult<unknown>, { ok: false }>): AdminServiceError {
  const withDetails = res as Extract<EngineResult<unknown>, { ok: false }> & { details?: unknown };
  return {
    ok: false,
    httpStatus: mapEngineErrorToHttpStatus(res.code),
    code: res.code,
    messageEn: res.messageEn,
    messageAr: res.messageAr,
    ...(withDetails.details !== undefined ? { details: withDetails.details } : {}),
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
        'initialState' in input ||
        'requirePersistence' in input) &&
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
      if (input.requirePersistence && !input.persistence) {
        throw new Error(
          'ADMIN_PERSISTENCE_REQUIRED: ProfileReviewAdminService cannot initialize with an in-memory fallback store when durable Firestore persistence is required.'
        );
      }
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

  async deleteFeeConfig(params: {
    actor: AdminActorIdentity | null | undefined;
    feeId: string;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ deleted: boolean; feeId: string }>> {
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
      return this.adminOps.deleteFeeConfig({
        actor: params.actor,
        feeId: params.feeId,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'fees:manage');
    if (!authz.ok) return authz;

    const res = adminDeleteFeeConfig(this.state, { feeId: params.feeId });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return { ok: true, httpStatus: 200, data: { deleted: true, feeId: params.feeId } };
  }

  async resetFeeExceptions(params: {
    actor: AdminActorIdentity | null | undefined;
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
    defaultCommercialFeeEgp?: number;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ resetCount: number; settings: unknown; feeConfigs: unknown }>> {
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
      return this.adminOps.resetFeeExceptions({
        actor: params.actor,
        defaultCustomerFeeEgp: params.defaultCustomerFeeEgp,
        defaultProviderFeeEgp: params.defaultProviderFeeEgp,
        defaultCommercialFeeEgp: params.defaultCommercialFeeEgp,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'fees:manage');
    if (!authz.ok) return authz;

    const res = adminResetFeeExceptions(this.state, {
      defaultCustomerFeeEgp: params.defaultCustomerFeeEgp,
      defaultProviderFeeEgp: params.defaultProviderFeeEgp,
      defaultCommercialFeeEgp: params.defaultCommercialFeeEgp,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return {
      ok: true,
      httpStatus: 200,
      data: {
        resetCount: res.data.deletedCount,
        settings: res.state.settings,
        feeConfigs: res.state.feeConfigs,
      },
    };
  }

  async updatePlatformSettings(params: {
    actor: AdminActorIdentity | null | undefined;
    jobOpenWindowMinutes?: number;
    maxOpenWindowMinutes?: number;
    communicationWindowHours?: number;
    minTopUpEgp?: number;
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
    defaultCommercialFeeEgp?: number;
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
        maxOpenWindowMinutes: params.maxOpenWindowMinutes,
        communicationWindowHours: params.communicationWindowHours,
        minTopUpEgp: params.minTopUpEgp,
        defaultCustomerFeeEgp: params.defaultCustomerFeeEgp,
        defaultProviderFeeEgp: params.defaultProviderFeeEgp,
        defaultCommercialFeeEgp: params.defaultCommercialFeeEgp,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'settings:manage');
    if (!authz.ok) return authz;

    if (
      params.maxOpenWindowMinutes !== undefined &&
      (typeof params.maxOpenWindowMinutes !== 'number' ||
        !Number.isFinite(params.maxOpenWindowMinutes) ||
        params.maxOpenWindowMinutes < 5 ||
        params.maxOpenWindowMinutes > 1440)
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_PLATFORM_SETTING',
        messageEn: 'maxOpenWindowMinutes must be a finite number between 5 and 1440.',
        messageAr: 'الحد الأقصى لمدة فتح الطلب يجب أن يكون بين 5 و 1440 دقيقة.',
      };
    }
    if (
      params.jobOpenWindowMinutes !== undefined &&
      (typeof params.jobOpenWindowMinutes !== 'number' ||
        !Number.isFinite(params.jobOpenWindowMinutes) ||
        params.jobOpenWindowMinutes < 5 ||
        params.jobOpenWindowMinutes > 1440)
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_PLATFORM_SETTING',
        messageEn: 'jobOpenWindowMinutes must be a finite number between 5 and 1440.',
        messageAr: 'مدة فتح الطلب الافتراضية يجب أن تكون بين 5 و 1440 دقيقة.',
      };
    }
    const mergedJobOpen = Math.round(
      params.jobOpenWindowMinutes ?? this.state.settings.jobOpenWindowMinutes
    );
    const mergedMaxOpen = Math.round(
      params.maxOpenWindowMinutes ?? this.state.settings.maxOpenWindowMinutes
    );
    if (mergedJobOpen > mergedMaxOpen) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_PLATFORM_SETTING',
        messageEn: `jobOpenWindowMinutes (${mergedJobOpen}) cannot exceed maxOpenWindowMinutes (${mergedMaxOpen}).`,
        messageAr: 'مدة فتح الطلب الافتراضية لا يمكن أن تتجاوز الحد الأقصى لمدة فتح الطلب.',
      };
    }

    const res = adminUpdatePlatformSettings(this.state, {
      jobOpenWindowMinutes: params.jobOpenWindowMinutes,
      maxOpenWindowMinutes: params.maxOpenWindowMinutes,
      communicationWindowHours: params.communicationWindowHours,
      minTopUpEgp: params.minTopUpEgp,
      defaultCustomerFeeEgp: params.defaultCustomerFeeEgp,
      defaultProviderFeeEgp: params.defaultProviderFeeEgp,
      defaultCommercialFeeEgp: params.defaultCommercialFeeEgp,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return { ok: true, httpStatus: 200, data: { updated: true, settings: res.state.settings } };
  }

  async getWalkingDeliverySettings(params: {
    actor: AdminActorIdentity | null | undefined;
  }): Promise<AdminServiceResult<{ settings: unknown }>> {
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
      return this.adminOps.getWalkingDeliverySettings({ actor: params.actor });
    }

    const authz = await this.authorize(params.actor, 'settings:manage');
    if (!authz.ok) return authz;
    return {
      ok: true,
      httpStatus: 200,
      data: { settings: this.state.walkingDeliverySettings },
    };
  }

  async updateWalkingDeliverySettings(params: {
    actor: AdminActorIdentity | null | undefined;
    patch?: Record<string, unknown>;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ updated: boolean; settings: unknown }>> {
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
      return this.adminOps.updateWalkingDeliverySettings({
        actor: params.actor,
        patch: params.patch,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'settings:manage');
    if (!authz.ok) return authz;
    const res = adminUpdateWalkingDeliverySettings(this.state, {
      ...(params.patch ?? {}),
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return {
      ok: true,
      httpStatus: 200,
      data: { updated: true, settings: res.state.walkingDeliverySettings },
    };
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
    cursorJobId?: string;
    cursorPromoId?: string;
    cursorJob?: string;
    cursorPromo?: string;
    nowIso?: string;
  }): Promise<
    AdminServiceResult<{
      runId?: string;
      duplicate?: boolean;
      expiredJobsCount: number;
      releasedReservationsCount: number;
      expiredCreditsCount: number;
      cursorJobId?: string | null;
      cursorPromoId?: string | null;
      nextCursorJob?: string | null;
      nextCursorPromo?: string | null;
      hasMore?: boolean;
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
        cursorJobId: params.cursorJobId,
        cursorPromoId: params.cursorPromoId,
        cursorJob: params.cursorJob,
        cursorPromo: params.cursorPromo,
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
    return {
      ok: true,
      httpStatus: 200,
      data: {
        ...res.data,
        cursorJobId: null,
        cursorPromoId: null,
        nextCursorJob: null,
        nextCursorPromo: null,
        hasMore: false,
      },
    };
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

    if (!params.userId || !VALID_ID_REGEX.test(params.userId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_USER_ID',
        messageEn: 'A valid target userId is required.',
        messageAr: 'معرف المستخدم غير صالح.',
      };
    }
    if (params.targetRole !== 'CUSTOMER' && params.targetRole !== 'PROVIDER') {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_TARGET_ROLE',
        messageEn: 'targetRole must be CUSTOMER or PROVIDER.',
        messageAr: 'نوع الحساب المستهدف يجب أن يكون CUSTOMER أو PROVIDER.',
      };
    }
    if (params.nextStatus !== 'ACTIVE' && params.nextStatus !== 'SUSPENDED') {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_ACCOUNT_STATUS',
        messageEn: 'nextStatus must be ACTIVE or SUSPENDED.',
        messageAr: 'حالة الحساب يجب أن تكون ACTIVE أو SUSPENDED.',
      };
    }

    // AUD-R1-04: Cross-Admin Lockout Prevention on in-memory fallback path
    const targetAdminAssignment = (this.state.adminRoleAssignments ?? []).find(
      (a) => a.userId === params.userId && a.status === 'ACTIVE'
    );
    if (
      params.userId === authz.data.actorId ||
      params.userId === this.state.admin.id ||
      targetAdminAssignment?.adminRole === 'SUPER_ADMIN'
    ) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'FORBIDDEN_ACCOUNT_CONTROL',
        messageEn: 'Cannot suspend or change status of the Founder, SUPER_ADMIN, or yourself.',
        messageAr: 'لا يمكن إيقاف حساب المؤسس أو المدير الأعلى أو حسابك الشخصي.',
      };
    }
    if (
      targetAdminAssignment &&
      (targetAdminAssignment.adminRole === 'ADMIN' ||
        targetAdminAssignment.adminRole === 'PROFILE_REVIEW_ADMIN') &&
      authz.data.role !== 'SUPER_ADMIN'
    ) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'FORBIDDEN_ACCOUNT_CONTROL',
        messageEn:
          'Only the Founder (SUPER_ADMIN) can change the account status of another active admin or profile reviewer.',
        messageAr:
          'فقط المؤسس (SUPER_ADMIN) يملك صلاحية تغيير حالة حساب مشرف أو مراجع ملفات نشط.',
      };
    }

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
    audience?: PromotionAudience;
    targetRole?: 'CUSTOMER' | 'PROVIDER';
    quantity?: number;
    validFrom?: string;
    validTo?: string;
    validDays?: number;
    note?: string;
    titleAr?: string;
    titleEn?: string;
    code?: unknown;
    discountType?: unknown;
    idempotencyKey: string;
    nowIso?: string;
  }): Promise<
    AdminServiceResult<{
      duplicate: boolean;
      grantGroupId: string;
      grantedCount: number;
      promotions: PersistedPromotionRecord[];
      promotion: PersistedPromotionRecord;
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
      return this.adminOps.grantPromotion({
        actor: params.actor,
        targetUserId: params.targetUserId,
        audience: params.audience,
        targetRole: params.targetRole,
        quantity: params.quantity,
        validFrom: params.validFrom,
        validTo: params.validTo,
        validDays: params.validDays,
        note: params.note,
        titleAr: params.titleAr,
        titleEn: params.titleEn,
        code: params.code,
        discountType: params.discountType,
        idempotencyKey: params.idempotencyKey,
        nowIso: params.nowIso,
      });
    }

    const authz = await this.authorize(params.actor, 'promotions:manage');
    if (!authz.ok) return authz;

    if (typeof params.code === 'string' && params.code.trim().length > 0) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'PROMO_CODES_DISABLED',
        messageEn: 'Coupon/promo codes are disabled. Grant Temporary Free-Match Gift Credits directly to a user.',
        messageAr: 'أكواد الخصم غير مدعومة. يرجى منح رصيد هدية مطابقة مجانية مؤقت مباشرة لحساب المستخدم.',
      };
    }

    if (
      params.discountType !== undefined &&
      params.discountType !== null &&
      params.discountType !== '' &&
      params.discountType !== 'FREE_MATCH'
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'FIXED_DISCOUNT_DISABLED',
        messageEn: 'Only Temporary Free-Match Credits (FREE_MATCH) are supported.',
        messageAr: 'يتم دعم رصيد المطابقة المجانية المؤقت (FREE_MATCH) فقط.',
      };
    }

    const audience = params.audience ?? params.targetRole;
    if (audience !== 'CUSTOMER' && audience !== 'PROVIDER' && audience !== 'BOTH') {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_AUDIENCE',
        messageEn: 'audience must be CUSTOMER, PROVIDER, or BOTH.',
        messageAr: 'الفئة المستهدفة يجب أن تكون CUSTOMER أو PROVIDER أو BOTH.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const res = adminGrantPromotionCredit(this.state, {
      userId: params.targetUserId,
      audience,
      quantity: params.quantity,
      validFrom: params.validFrom,
      validTo: params.validTo,
      validDays: params.validDays,
      note: params.note,
      titleAr: params.titleAr,
      titleEn: params.titleEn,
      nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    const createdList = res.data.creditIds
      .map((cid) => res.state.promotionCredits.find((c) => c.id === cid))
      .filter((c): c is NonNullable<typeof c> => Boolean(c));
    const promotions: PersistedPromotionRecord[] = createdList.map((created) => {
      const createdAtIso = created.createdAt ?? nowIso;
      return {
        id: created.id,
        targetRole: created.targetRole,
        targetUserId: created.userId,
        discountType: 'FREE_MATCH',
        titleAr: created.titleAr,
        titleEn: created.titleEn,
        note: created.note ?? null,
        grantGroupId: created.grantGroupId ?? null,
        status: created.status,
        validFrom: created.validFrom,
        validTo: created.expiresAt,
        usedAt: created.usedAt ?? null,
        usedOnMatchId: created.matchId ?? null,
        createdAt: createdAtIso,
        updatedAt: createdAtIso,
      };
    });
    return {
      ok: true,
      httpStatus: 201,
      data: {
        duplicate: false,
        grantGroupId: promotions[0]?.grantGroupId ?? `grp_${res.data.creditId}`,
        grantedCount: promotions.length,
        promotions,
        promotion: promotions[0],
      },
    };
  }

  // ---------------------------------------------------------------------------
  // AUD-02 Authoritative Admin READ Methods (RBAC-gated)
  // ---------------------------------------------------------------------------

  async getOverview(params: {
    actor: AdminActorIdentity | null | undefined;
    nowIso?: string;
  }): Promise<AdminServiceResult<AdminOverviewSummary>> {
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
      return this.adminOps.getOverview({ actor: params.actor, nowIso: params.nowIso });
    }
    const authz = await this.authorize(params.actor, 'settings:manage');
    if (!authz.ok) return authz;
    const nowIso = params.nowIso ?? new Date().toISOString();
    const s = this.state.settings;
    return {
      ok: true,
      httpStatus: 200,
      data: {
        settings: {
          jobOpenWindowMinutes: s.jobOpenWindowMinutes,
          maxOpenWindowMinutes: s.maxOpenWindowMinutes,
          communicationWindowHours: s.communicationWindowHours,
          minTopUpEgp: s.minTopUpEgp,
          defaultCustomerFeeEgp: s.defaultCustomerFeeEgp,
          defaultProviderFeeEgp: s.defaultProviderFeeEgp,
          defaultCommercialFeeEgp: s.defaultCommercialFeeEgp,
          updatedAt: nowIso,
          updatedBy: 'local_preview',
        },
        paymentConfig: {
          cardEnabled: true,
          walletEnabled: false,
          minTopUpEgp: s.minTopUpEgp,
          maxTopUpEgp: 50_000,
          sandboxNoticeEn: 'Sandbox/test mode enabled.',
          sandboxNoticeAr: 'الوضع التجريبي مفعل.',
          updatedAt: nowIso,
          updatedBy: 'local_preview',
        },
        paymentRuntimeStatus: getPublicPaymobConfigStatus(),
        counts: {
          accounts: this.state.customers.length + this.state.providers.length,
          openJobs: this.state.jobs.filter((j) => j.status === 'OPEN').length,
          activePromotions: this.state.promotionCredits.filter((p) => p.status === 'ACTIVE').length,
          openShortfalls: 0,
          pendingCategoryRequests: this.state.categoryRequests.filter(
            (r) => r.status === 'PENDING_REVIEW'
          ).length,
          pendingReclassifications: this.state.reclassificationRequests.filter(
            (r) => r.status === 'PENDING_REVIEW'
          ).length,
          completedMatches: this.state.matches.length,
          suspendedAccounts:
            this.state.customers.filter((c) => c.accountStatus === 'SUSPENDED').length +
            this.state.providers.filter((p) => p.accountStatus === 'SUSPENDED').length,
        },
      },
    };
  }

  async listAccounts(params: {
    actor: AdminActorIdentity | null | undefined;
    role?: string;
    status?: string;
    search?: string;
    limit?: number;
    cursor?: string;
  }): Promise<
    AdminServiceResult<{
      accounts: AdminAccountSummaryRecord[];
      nextCursor?: string | null;
      hasMore?: boolean;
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
      return this.adminOps.listAccounts({
        actor: params.actor,
        role: params.role,
        status: params.status,
        search: params.search,
        limit: params.limit,
        cursor: params.cursor,
      });
    }
    const authz = await this.authorize(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    const nowIso = new Date().toISOString();
    const list: AdminAccountSummaryRecord[] = [
      ...this.state.customers.map((c) => {
        const w = computeWalletSummary({
          userId: c.id,
          ledgers: this.state.ledgers,
          reservations: this.state.reservations,
          promotionCredits: this.state.promotionCredits,
          nowIso,
        });
        return {
          uid: c.id,
          displayName: c.fullNameAr || c.fullNameEn,
          email: c.email ?? '',
          phone: c.phone,
          role: 'CUSTOMER' as const,
          accountStatus: c.accountStatus,
          kycStatus: 'DRAFT',
          profileReviewStatus: c.profileReviewStatus ?? 'APPROVED',
          suspensionReasonVisible: c.suspensionReasonVisible ?? null,
          wallet: {
            bookBalance: w.bookBalanceEgp,
            reservedBalance: w.reservedBalanceEgp,
            availableBalance: w.availableBalanceEgp,
          },
          createdAt: c.createdAt,
          updatedAt: nowIso,
        };
      }),
      ...this.state.providers.map((p) => {
        const w = computeWalletSummary({
          userId: p.id,
          ledgers: this.state.ledgers,
          reservations: this.state.reservations,
          promotionCredits: this.state.promotionCredits,
          nowIso,
        });
        return {
          uid: p.id,
          displayName: p.fullNameAr || p.fullNameEn,
          email: p.email ?? '',
          phone: p.phone,
          role: 'PROVIDER' as const,
          accountStatus: p.accountStatus,
          kycStatus: p.kycStatus,
          profileReviewStatus: p.kycStatus,
          suspensionReasonVisible: p.suspensionReasonVisible ?? null,
          providerType: p.providerType,
          activityType: p.activityType,
          primaryCategoryId: p.primaryCategoryId,
          secondaryCategoryIds: p.secondaryCategoryIds,
          workRegionIds: p.workRegionIds,
          isAvailable: p.isAvailable,
          wallet: {
            bookBalance: w.bookBalanceEgp,
            reservedBalance: w.reservedBalanceEgp,
            availableBalance: w.availableBalanceEgp,
          },
          createdAt: p.createdAt,
          updatedAt: nowIso,
        };
      }),
    ];
    return { ok: true, httpStatus: 200, data: { accounts: list } };
  }

  async listFeeConfigs(params: {
    actor: AdminActorIdentity | null | undefined;
  }): Promise<AdminServiceResult<{ feeConfigs: PersistedFeeConfigRecord[] }>> {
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
      return this.adminOps.listFeeConfigs({ actor: params.actor });
    }
    const authz = await this.authorize(params.actor, 'fees:manage');
    if (!authz.ok) return authz;
    const feeConfigs: PersistedFeeConfigRecord[] = this.state.feeConfigs.map((f) => ({
      id: f.id,
      side: f.side,
      scope: f.scope,
      categoryId: f.categoryId,
      activityType: f.activityType,
      amountEgp: f.amountEgp,
      updatedAt: f.updatedAt,
      updatedBy: 'local_preview',
    }));
    return { ok: true, httpStatus: 200, data: { feeConfigs } };
  }

  async listAuditLogs(params: {
    actor: AdminActorIdentity | null | undefined;
    limit?: number;
  }): Promise<AdminServiceResult<{ auditLogs: AdminAuditLogRecord[] }>> {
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
      return this.adminOps.listAuditLogs({ actor: params.actor, limit: params.limit });
    }
    const authz = await this.authorize(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    const auditLogs: AdminAuditLogRecord[] = this.state.auditLogs.map((a) => ({
      id: a.id,
      actorId: a.actorId,
      action: a.action,
      targetType: a.targetType,
      targetId: a.targetId,
      summary: a.summaryEn || a.summaryAr,
      createdAt: a.createdAt,
    }));
    return { ok: true, httpStatus: 200, data: { auditLogs } };
  }

  async listPromotions(params: {
    actor: AdminActorIdentity | null | undefined;
    targetUserId?: string;
    status?: string;
    limit?: number;
  }): Promise<AdminServiceResult<{ promotions: PersistedPromotionRecord[] }>> {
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
      return this.adminOps.listPromotions({
        actor: params.actor,
        targetUserId: params.targetUserId,
        status: params.status,
        limit: params.limit,
      });
    }
    const authz = await this.authorize(params.actor, 'promotions:manage');
    if (!authz.ok) return authz;
    const nowIso = new Date().toISOString();
    const promotions: PersistedPromotionRecord[] = this.state.promotionCredits
      .filter((c) => (!params.targetUserId ? true : c.userId === params.targetUserId))
      .filter((c) => (!params.status || params.status === 'ALL' ? true : c.status === params.status))
      .map((c) => {
        const createdAtIso = c.createdAt ?? nowIso;
        return {
          id: c.id,
          targetRole: c.targetRole,
          targetUserId: c.userId,
          discountType: 'FREE_MATCH',
          titleAr: c.titleAr,
          titleEn: c.titleEn,
          note: c.note ?? null,
          grantGroupId: c.grantGroupId ?? null,
          status: c.status,
          validFrom: c.validFrom,
          validTo: c.expiresAt,
          usedAt: c.usedAt ?? null,
          usedOnMatchId: c.matchId ?? null,
          createdAt: createdAtIso,
          updatedAt: createdAtIso,
        };
      });
    return { ok: true, httpStatus: 200, data: { promotions } };
  }

  async listShortfalls(params: {
    actor: AdminActorIdentity | null | undefined;
    limit?: number;
  }): Promise<AdminServiceResult<{ shortfalls: AdminShortfallRecord[] }>> {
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
      return this.adminOps.listShortfalls({ actor: params.actor, limit: params.limit });
    }
    const authz = await this.authorize(params.actor, 'wallet:manage');
    if (!authz.ok) return authz;
    return { ok: true, httpStatus: 200, data: { shortfalls: [] } };
  }

  async listCategories(params: {
    actor: AdminActorIdentity | null | undefined;
  }): Promise<AdminServiceResult<{ categories: ServiceCategory[] }>> {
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
      return this.adminOps.listCategories({ actor: params.actor });
    }
    const authz = await this.authorize(params.actor, 'settings:manage');
    if (!authz.ok) return authz;
    return { ok: true, httpStatus: 200, data: { categories: this.state.categories } };
  }

  async listCategoryRequests(params: {
    actor: AdminActorIdentity | null | undefined;
    limit?: number;
  }): Promise<AdminServiceResult<{ requests: CategoryChangeRequest[] }>> {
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
      return this.adminOps.listCategoryRequests({ actor: params.actor, limit: params.limit });
    }
    const authz = await this.authorize(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    return { ok: true, httpStatus: 200, data: { requests: this.state.categoryRequests } };
  }

  async listReclassificationRequests(params: {
    actor: AdminActorIdentity | null | undefined;
    limit?: number;
  }): Promise<AdminServiceResult<{ requests: ProviderReclassificationRequest[] }>> {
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
      return this.adminOps.listReclassificationRequests({
        actor: params.actor,
        limit: params.limit,
      });
    }
    const authz = await this.authorize(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    return { ok: true, httpStatus: 200, data: { requests: this.state.reclassificationRequests } };
  }

  async listReviews(params: {
    actor: AdminActorIdentity | null | undefined;
    limit?: number;
  }): Promise<AdminServiceResult<{ reviews: AdminReviewRecord[] }>> {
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
      return this.adminOps.listReviews({ actor: params.actor, limit: params.limit });
    }
    const authz = await this.authorize(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    const reviews: AdminReviewRecord[] = this.state.reviews.map((r) => ({
      id: r.id,
      matchId: r.matchId,
      jobId: r.jobId,
      customerId: r.customerId,
      providerId: r.providerId,
      rating: r.rating,
      comment: r.comment,
      isHidden: r.isHidden,
      moderationNote: r.moderationNote ?? null,
      createdAt: r.createdAt,
    }));
    return { ok: true, httpStatus: 200, data: { reviews } };
  }

  // ---------------------------------------------------------------------------
  // AUD-05 Authoritative Admin Workflow Writes (Categories, Reclass, Reviews)
  // ---------------------------------------------------------------------------

  async createCategory(params: {
    actor: AdminActorIdentity | null | undefined;
    id?: string;
    nameAr: string;
    nameEn: string;
    parentId?: string | null;
    activityApplicability: ActivityType;
    openWindowMinutes?: number | null;
    noticeAr?: string | null;
    noticeEn?: string | null;
    isActive?: boolean;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ category: ServiceCategory }>> {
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
      return this.adminOps.createCategory({
        actor: params.actor,
        id: params.id,
        nameAr: params.nameAr,
        nameEn: params.nameEn,
        parentId: params.parentId,
        activityApplicability: params.activityApplicability,
        openWindowMinutes: params.openWindowMinutes,
        noticeAr: params.noticeAr,
        noticeEn: params.noticeEn,
        isActive: params.isActive,
        nowIso: params.nowIso,
      });
    }
    const authz = await this.authorize(params.actor, 'settings:manage');
    if (!authz.ok) return authz;
    if (authz.data.role !== 'SUPER_ADMIN') {
      return {
        ok: false,
        httpStatus: 403,
        code: 'SUPER_ADMIN_REQUIRED',
        messageEn: 'Only SUPER_ADMIN can create, modify, deactivate, or delete categories.',
        messageAr: 'إنشاء وتعديل وتعطيل وحذف الفئات متاح للمؤسس (SUPER_ADMIN) فقط.',
      };
    }
    const res = adminCreateCategory(this.state, {
      nameAr: params.nameAr,
      nameEn: params.nameEn,
      parentId: params.parentId,
      activityApplicability: params.activityApplicability,
      openWindowMinutes: params.openWindowMinutes,
      noticeAr: params.noticeAr,
      noticeEn: params.noticeEn,
      isActive: params.isActive,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return { ok: true, httpStatus: 201, data: { category: res.data.category } };
  }

  async updateCategoryConfig(params: {
    actor: AdminActorIdentity | null | undefined;
    categoryId: string;
    nameAr?: string;
    nameEn?: string;
    parentId?: string | null;
    activityApplicability?: ActivityType;
    isActive?: boolean;
    openWindowMinutes?: number | null;
    noticeAr?: string | null;
    noticeEn?: string | null;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ category: ServiceCategory }>> {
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
      return this.adminOps.updateCategoryConfig({
        actor: params.actor,
        categoryId: params.categoryId,
        nameAr: params.nameAr,
        nameEn: params.nameEn,
        parentId: params.parentId,
        activityApplicability: params.activityApplicability,
        isActive: params.isActive,
        openWindowMinutes: params.openWindowMinutes,
        noticeAr: params.noticeAr,
        noticeEn: params.noticeEn,
        nowIso: params.nowIso,
      });
    }
    const authz = await this.authorize(params.actor, 'settings:manage');
    if (!authz.ok) return authz;
    if (authz.data.role !== 'SUPER_ADMIN') {
      return {
        ok: false,
        httpStatus: 403,
        code: 'SUPER_ADMIN_REQUIRED',
        messageEn: 'Only SUPER_ADMIN can modify categories.',
        messageAr: 'تعديل الفئات متاح للمؤسس (SUPER_ADMIN) فقط.',
      };
    }
    const existingCat = this.state.categories.find((c) => c.id === params.categoryId);
    const res = adminUpdateCategoryConfig(this.state, {
      categoryId: params.categoryId,
      nameAr: params.nameAr,
      nameEn: params.nameEn,
      parentId: params.parentId,
      activityApplicability:
        params.activityApplicability ?? existingCat?.activityApplicability ?? 'SERVICES',
      isActive: params.isActive ?? existingCat?.isActive ?? true,
      openWindowMinutes:
        params.openWindowMinutes !== undefined
          ? params.openWindowMinutes
          : existingCat?.openWindowMinutes ?? null,
      noticeAr: params.noticeAr,
      noticeEn: params.noticeEn,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    const cat = res.state.categories.find((c) => c.id === params.categoryId)!;
    return { ok: true, httpStatus: 200, data: { category: cat } };
  }

  async inspectCategoryReferences(params: {
    actor: AdminActorIdentity | null | undefined;
    categoryId: string;
  }): Promise<AdminServiceResult<{ categoryId: string; references: CategoryReferenceReport }>> {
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
      return this.adminOps.inspectCategoryReferences({
        actor: params.actor,
        categoryId: params.categoryId,
      });
    }
    const authz = await this.authorize(params.actor, 'settings:manage');
    if (!authz.ok) return authz;
    if (authz.data.role !== 'SUPER_ADMIN') {
      return {
        ok: false,
        httpStatus: 403,
        code: 'SUPER_ADMIN_REQUIRED',
        messageEn: 'Only SUPER_ADMIN can inspect category deletion references.',
        messageAr: 'فحص ارتباطات الفئة قبل الحذف متاح للمؤسس (SUPER_ADMIN) فقط.',
      };
    }
    const existingCat = this.state.categories.find((c) => c.id === params.categoryId);
    if (!existingCat) {
      return {
        ok: false,
        httpStatus: 404,
        code: 'CATEGORY_NOT_FOUND',
        messageEn: `Category "${params.categoryId}" was not found.`,
        messageAr: 'الفئة المطلوبة غير موجودة.',
      };
    }
    const references = countCategoryReferencesInState(this.state, params.categoryId);
    return { ok: true, httpStatus: 200, data: { categoryId: params.categoryId, references } };
  }

  async deleteOrDeactivateCategory(params: {
    actor: AdminActorIdentity | null | undefined;
    categoryId: string;
    mode?: 'DELETE' | 'DEACTIVATE';
    nowIso?: string;
  }): Promise<
    AdminServiceResult<{
      action: 'DELETED' | 'DEACTIVATED';
      categoryId: string;
      category?: ServiceCategory;
      references: CategoryReferenceReport;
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
      return this.adminOps.deleteOrDeactivateCategory({
        actor: params.actor,
        categoryId: params.categoryId,
        mode: params.mode,
        nowIso: params.nowIso,
      });
    }
    const authz = await this.authorize(params.actor, 'settings:manage');
    if (!authz.ok) return authz;
    if (authz.data.role !== 'SUPER_ADMIN') {
      return {
        ok: false,
        httpStatus: 403,
        code: 'SUPER_ADMIN_REQUIRED',
        messageEn: 'Only SUPER_ADMIN can delete or deactivate categories.',
        messageAr: 'حذف أو تعطيل الفئات متاح للمؤسس (SUPER_ADMIN) فقط.',
      };
    }
    const res = adminDeleteOrDeactivateCategory(this.state, {
      categoryId: params.categoryId,
      mode: params.mode === 'DEACTIVATE' ? 'deactivate' : 'delete',
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    const updatedCategory = this.state.categories.find((c) => c.id === params.categoryId);
    return {
      ok: true,
      httpStatus: 200,
      data: {
        action: res.data.action,
        categoryId: params.categoryId,
        category: updatedCategory,
        references: res.data.references,
      },
    };
  }

  async reactivateCategory(params: {
    actor: AdminActorIdentity | null | undefined;
    categoryId: string;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ category: ServiceCategory }>> {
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
      return this.adminOps.reactivateCategory({
        actor: params.actor,
        categoryId: params.categoryId,
        nowIso: params.nowIso,
      });
    }
    const authz = await this.authorize(params.actor, 'settings:manage');
    if (!authz.ok) return authz;
    if (authz.data.role !== 'SUPER_ADMIN') {
      return {
        ok: false,
        httpStatus: 403,
        code: 'SUPER_ADMIN_REQUIRED',
        messageEn: 'Only SUPER_ADMIN can reactivate categories.',
        messageAr: 'إعادة تفعيل الفئات متاحة للمؤسس (SUPER_ADMIN) فقط.',
      };
    }
    const res = adminReactivateCategory(this.state, {
      categoryId: params.categoryId,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    const category = this.state.categories.find((c) => c.id === params.categoryId)!;
    return { ok: true, httpStatus: 200, data: { category } };
  }

  async decideCategoryRequest(params: {
    actor: AdminActorIdentity | null | undefined;
    requestId: string;
    approve: boolean;
    adminNote?: string;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ request: CategoryChangeRequest }>> {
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
      return this.adminOps.decideCategoryRequest({
        actor: params.actor,
        requestId: params.requestId,
        approve: params.approve,
        adminNote: params.adminNote,
        nowIso: params.nowIso,
      });
    }
    const authz = await this.authorize(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    const res = adminDecideCategoryChangeRequest(this.state, {
      requestId: params.requestId,
      decision: params.approve ? 'APPROVED' : 'REJECTED',
      adminNote: params.adminNote ?? '',
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    const reqObj = res.state.categoryRequests.find((r) => r.id === params.requestId)!;
    return { ok: true, httpStatus: 200, data: { request: reqObj } };
  }

  async initiateReclassification(params: {
    actor: AdminActorIdentity | null | undefined;
    providerId: string;
    targetProviderType: ProviderType;
    targetActivityType: ActivityType;
    reason: string;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ request: ProviderReclassificationRequest }>> {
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
      return this.adminOps.initiateReclassification({
        actor: params.actor,
        providerId: params.providerId,
        targetProviderType: params.targetProviderType,
        targetActivityType: params.targetActivityType,
        reason: params.reason,
        nowIso: params.nowIso,
      });
    }
    const authz = await this.authorize(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    const res = submitReclassificationRequest(this.state, {
      providerId: params.providerId,
      initiatedBy: 'ADMIN',
      targetProviderType: params.targetProviderType,
      targetActivityType: params.targetActivityType,
      reason: params.reason,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    const reqObj = res.state.reclassificationRequests.find((r) => r.id === res.data.requestId)!;
    return { ok: true, httpStatus: 201, data: { request: reqObj } };
  }

  async decideReclassification(params: {
    actor: AdminActorIdentity | null | undefined;
    requestId: string;
    approve: boolean;
    adminNote?: string;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ request: ProviderReclassificationRequest }>> {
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
      return this.adminOps.decideReclassification({
        actor: params.actor,
        requestId: params.requestId,
        approve: params.approve,
        adminNote: params.adminNote,
        nowIso: params.nowIso,
      });
    }
    const authz = await this.authorize(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    const res = decideReclassificationRequest(this.state, {
      requestId: params.requestId,
      actor: 'ADMIN',
      action: params.approve ? 'APPROVE' : 'REJECT',
      note: params.adminNote,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    const reqObj = res.state.reclassificationRequests.find((r) => r.id === params.requestId)!;
    return { ok: true, httpStatus: 200, data: { request: reqObj } };
  }

  async toggleReviewVisibility(params: {
    actor: AdminActorIdentity | null | undefined;
    reviewId: string;
    hide: boolean;
    moderationNote?: string;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ review: AdminReviewRecord }>> {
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
      return this.adminOps.toggleReviewVisibility({
        actor: params.actor,
        reviewId: params.reviewId,
        hide: params.hide,
        moderationNote: params.moderationNote,
        nowIso: params.nowIso,
      });
    }
    const authz = await this.authorize(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    const res = adminToggleReviewVisibility(this.state, {
      reviewId: params.reviewId,
      hide: params.hide,
      note: params.moderationNote ?? '',
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    const r = res.state.reviews.find((rev) => rev.id === params.reviewId)!;
    return {
      ok: true,
      httpStatus: 200,
      data: {
        review: {
          id: r.id,
          matchId: r.matchId,
          jobId: r.jobId,
          customerId: r.customerId,
          providerId: r.providerId,
          rating: r.rating,
          comment: r.comment,
          isHidden: r.isHidden,
          moderationNote: r.moderationNote ?? null,
          createdAt: r.createdAt,
        },
      },
    };
  }

  async listComplaints(params: {
    actor: AdminActorIdentity | null | undefined;
    status?: ComplaintStatus | 'ALL';
    limit?: number;
  }): Promise<
    AdminServiceResult<{
      complaints: ComplaintRecord[];
      openCount: number;
      totalCount: number;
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
      return this.adminOps.listComplaints({
        actor: params.actor,
        status: params.status,
        limit: params.limit,
      });
    }
    const authz = await this.authorize(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    const all = [...(this.state.complaints ?? [])].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
    );
    const openCount = all.filter((c) => c.status === 'OPEN').length;
    const statusFilter =
      params.status === 'OPEN' || params.status === 'REPLIED' || params.status === 'CLOSED'
        ? params.status
        : 'ALL';
    const filtered = statusFilter === 'ALL' ? all : all.filter((c) => c.status === statusFilter);
    const maxLimit = Math.min(Math.max(Math.round(Number(params.limit) || 150), 1), 250);
    return {
      ok: true,
      httpStatus: 200,
      data: {
        complaints: filtered.slice(0, maxLimit),
        openCount,
        totalCount: all.length,
      },
    };
  }

  async replyComplaint(params: {
    actor: AdminActorIdentity | null | undefined;
    complaintId: string;
    reply?: string;
    status?: Exclude<ComplaintStatus, 'OPEN'>;
    nowIso?: string;
  }): Promise<
    AdminServiceResult<{
      complaint: ComplaintRecord;
      createdAdminMessage: AdminMessageRecord | null;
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
      return this.adminOps.replyComplaint({
        actor: params.actor,
        complaintId: params.complaintId,
        reply: params.reply,
        status: params.status,
        nowIso: params.nowIso,
      });
    }
    const authz = await this.authorize(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    const res = replyComplaintInState(this.state, {
      complaintId: params.complaintId,
      adminUid: authz.data.actorId,
      adminName: authz.data.actorName,
      reply: params.reply,
      status: params.status,
      nowIso: params.nowIso,
    });
    if (!res.ok) return toServiceFailure(res);
    this.state = res.state;
    return {
      ok: true,
      httpStatus: 200,
      data: res.data,
    };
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

  /**
   * AUD-04: Allows ANY authenticated email-verified user to check if they have an active
   * incoming Founder Ownership Transfer nomination (never leaks transfers for other users).
   */
  async getIncomingFounderTransfer(params: {
    actor: AdminActorIdentity | null | undefined;
    nowIso?: string;
  }): Promise<AdminServiceResult<{ transfer: FounderTransferRecord | null }>> {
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
        ok: true,
        httpStatus: 200,
        data: { transfer: null },
      };
    }
    return this.founderOwnership.getIncomingFounderTransferForNominee({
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
        ...(result.details !== undefined ? { details: result.details } : {}),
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
    requirePermission('profile:read'),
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
    requirePermission('profile:history'),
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
      // AUD-R1-03 (Fail-Fast route guard): block self-review immediately
      if (req.resolvedActor?.uid && profileId === req.resolvedActor.uid) {
        res.status(403).json({
          ok: false,
          code: 'SELF_REVIEW_FORBIDDEN',
          messageEn: 'You cannot review or submit a decision on your own profile.',
          messageAr: 'لا يمكنك مراجعة ملفك الشخصي أو اتخاذ قرار بشأنه.',
        });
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
      // AUD-R1-03 (Fail-Fast route guard): block self-notes immediately
      if (req.resolvedActor?.uid && profileId === req.resolvedActor.uid) {
        res.status(403).json({
          ok: false,
          code: 'SELF_REVIEW_FORBIDDEN',
          messageEn: 'You cannot add internal review notes to your own profile.',
          messageAr: 'لا يمكنك إضافة ملاحظات مراجعة داخلية على ملفك الشخصي.',
        });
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
    requirePermission('roles:read'),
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
    requirePermission('roles:read'),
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
      // AUD-R1-07: Strict allowlist validation — no silent enum fallbacks or Number() coercion
      if (body.side !== 'CUSTOMER' && body.side !== 'PROVIDER') {
        res.status(400).json({
          ok: false,
          code: 'INVALID_FEE_SIDE',
          messageEn: 'side must be CUSTOMER or PROVIDER.',
          messageAr: 'يجب أن يكون الطرف CUSTOMER أو PROVIDER.',
        });
        return;
      }
      if (
        body.scope !== 'GENERAL_DEFAULT' &&
        body.scope !== 'ACTIVITY_DEFAULT' &&
        body.scope !== 'PARENT_OVERRIDE' &&
        body.scope !== 'CATEGORY_OVERRIDE'
      ) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_FEE_SCOPE',
          messageEn:
            'scope must be GENERAL_DEFAULT, ACTIVITY_DEFAULT, PARENT_OVERRIDE, or CATEGORY_OVERRIDE.',
          messageAr: 'نطاق تسعير الرسوم غير صالح.',
        });
        return;
      }
      if (
        typeof body.amountEgp !== 'number' ||
        !Number.isFinite(body.amountEgp) ||
        body.amountEgp < 0 ||
        body.amountEgp > 10_000
      ) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_FEE_AMOUNT',
          messageEn: 'amountEgp must be a finite number between 0 and 10000.',
          messageAr: 'يجب أن تكون قيمة الرسم رقماً صالحاً بين 0 و 10000 ج.م.',
        });
        return;
      }

      const side: FeeSide = body.side;
      const scope: FeeResolverScope = body.scope;

      let categoryId: string | null = null;
      if (body.categoryId !== undefined && body.categoryId !== null) {
        if (typeof body.categoryId !== 'string' || !VALID_ID_REGEX.test(body.categoryId.trim())) {
          res.status(400).json({
            ok: false,
            code: 'INVALID_CATEGORY_ID',
            messageEn: 'categoryId must be a valid identifier or null.',
            messageAr: 'معرف الفئة غير صالح.',
          });
          return;
        }
        categoryId = body.categoryId.trim();
      }
      if ((scope === 'CATEGORY_OVERRIDE' || scope === 'PARENT_OVERRIDE') && !categoryId) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_CATEGORY_ID',
          messageEn: `Scope ${scope} requires a valid categoryId.`,
          messageAr: 'هذا النطاق يتطلب معرف فئة صالح.',
        });
        return;
      }

      let activityType: JobActivityType | null = null;
      if (body.activityType !== undefined && body.activityType !== null) {
        if (body.activityType !== 'SERVICES' && body.activityType !== 'PRODUCTS_AND_GOODS') {
          res.status(400).json({
            ok: false,
            code: 'INVALID_ACTIVITY_TYPE',
            messageEn: 'activityType must be SERVICES, PRODUCTS_AND_GOODS, or null.',
            messageAr: 'نوع النشاط غير صالح.',
          });
          return;
        }
        activityType = body.activityType;
      }
      if (scope === 'ACTIVITY_DEFAULT' && !activityType) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_ACTIVITY_TYPE',
          messageEn: 'Scope ACTIVITY_DEFAULT requires activityType SERVICES or PRODUCTS_AND_GOODS.',
          messageAr: 'نطاق النشاط يتطلب نوع نشاط صالح.',
        });
        return;
      }

      sendResult(
        res,
        await service.updateFeeConfig({
          actor: req.resolvedActor,
          side,
          scope,
          categoryId,
          activityType,
          amountEgp: body.amountEgp,
        })
      );
    })
  );

  router.delete(
    '/fees/:feeId',
    requirePermission('fees:manage'),
    asyncRoute(async (req, res) => {
      sendResult(
        res,
        await service.deleteFeeConfig({
          actor: req.resolvedActor,
          feeId: String(req.params.feeId ?? '').trim(),
        })
      );
    })
  );

  router.post(
    '/fees/reset-exceptions',
    requirePermission('fees:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.resetFeeExceptions({
          actor: req.resolvedActor,
          defaultCustomerFeeEgp:
            typeof body.defaultCustomerFeeEgp === 'number' ? body.defaultCustomerFeeEgp : undefined,
          defaultProviderFeeEgp:
            typeof body.defaultProviderFeeEgp === 'number' ? body.defaultProviderFeeEgp : undefined,
          defaultCommercialFeeEgp:
            typeof body.defaultCommercialFeeEgp === 'number'
              ? body.defaultCommercialFeeEgp
              : undefined,
        })
      );
    })
  );

  router.post(
    '/settings',
    requirePermission('settings:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const numericKeys = [
        'jobOpenWindowMinutes',
        'maxOpenWindowMinutes',
        'communicationWindowHours',
        'minTopUpEgp',
        'defaultCustomerFeeEgp',
        'defaultProviderFeeEgp',
        'defaultCommercialFeeEgp',
      ] as const;
      for (const key of numericKeys) {
        if (key in body && body[key] !== undefined) {
          const v = body[key];
          if (typeof v !== 'number' || !Number.isFinite(v)) {
            res.status(400).json({
              ok: false,
              code: 'INVALID_PLATFORM_SETTING',
              messageEn: `${key} must be a finite number.`,
              messageAr: 'قيمة أحد إعدادات المنصة غير صالحة.',
            });
            return;
          }
        }
      }
      sendResult(
        res,
        await service.updatePlatformSettings({
          actor: req.resolvedActor,
          jobOpenWindowMinutes:
            typeof body.jobOpenWindowMinutes === 'number' ? body.jobOpenWindowMinutes : undefined,
          maxOpenWindowMinutes:
            typeof body.maxOpenWindowMinutes === 'number' ? body.maxOpenWindowMinutes : undefined,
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
          defaultCommercialFeeEgp:
            typeof body.defaultCommercialFeeEgp === 'number'
              ? body.defaultCommercialFeeEgp
              : undefined,
        })
      );
    })
  );

  router.get(
    '/walking-delivery-settings',
    requirePermission('settings:manage'),
    asyncRoute(async (req, res) => {
      sendResult(
        res,
        await service.getWalkingDeliverySettings({ actor: req.resolvedActor })
      );
    })
  );

  router.post(
    '/walking-delivery-settings',
    requirePermission('settings:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.updateWalkingDeliverySettings({
          actor: req.resolvedActor,
          patch: body,
        })
      );
    })
  );

  router.patch(
    '/walking-delivery-settings',
    requirePermission('settings:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.updateWalkingDeliverySettings({
          actor: req.resolvedActor,
          patch: body,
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
          cursorJobId: typeof body.cursorJobId === 'string' ? body.cursorJobId : undefined,
          cursorPromoId: typeof body.cursorPromoId === 'string' ? body.cursorPromoId : undefined,
          cursorJob: typeof body.cursorJob === 'string' ? body.cursorJob : undefined,
          cursorPromo: typeof body.cursorPromo === 'string' ? body.cursorPromo : undefined,
        })
      );
    })
  );

  router.post(
    '/accounts/status',
    requirePermission('accounts:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      // AUD-R1-07: Strict Fail-Closed validation — no silent fallback to ACTIVE or CUSTOMER
      const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
      if (!userId || !VALID_ID_REGEX.test(userId)) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_USER_ID',
          messageEn: 'A valid target userId is required.',
          messageAr: 'معرف المستخدم غير صالح.',
        });
        return;
      }
      if (body.targetRole !== 'CUSTOMER' && body.targetRole !== 'PROVIDER') {
        res.status(400).json({
          ok: false,
          code: 'INVALID_TARGET_ROLE',
          messageEn: 'targetRole must be CUSTOMER or PROVIDER.',
          messageAr: 'نوع الحساب المستهدف يجب أن يكون CUSTOMER أو PROVIDER.',
        });
        return;
      }
      if (body.nextStatus !== 'ACTIVE' && body.nextStatus !== 'SUSPENDED') {
        res.status(400).json({
          ok: false,
          code: 'INVALID_ACCOUNT_STATUS',
          messageEn: 'nextStatus must be ACTIVE or SUSPENDED.',
          messageAr: 'حالة الحساب يجب أن تكون ACTIVE أو SUSPENDED.',
        });
        return;
      }
      sendResult(
        res,
        await service.updateAccountStatus({
          actor: req.resolvedActor,
          userId,
          targetRole: body.targetRole,
          nextStatus: body.nextStatus,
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
      const rawAudience =
        typeof body.audience === 'string'
          ? body.audience.trim().toUpperCase()
          : typeof body.targetRole === 'string'
            ? body.targetRole.trim().toUpperCase()
            : '';
      const audience =
        rawAudience === 'CUSTOMER' || rawAudience === 'PROVIDER' || rawAudience === 'BOTH'
          ? (rawAudience as PromotionAudience)
          : undefined;
      sendResult(
        res,
        await service.grantPromotion({
          actor: req.resolvedActor,
          targetUserId: typeof body.targetUserId === 'string' ? body.targetUserId : '',
          audience,
          targetRole:
            body.targetRole === 'CUSTOMER' || body.targetRole === 'PROVIDER'
              ? body.targetRole
              : undefined,
          quantity: body.quantity !== undefined ? Number(body.quantity) : undefined,
          validFrom: typeof body.validFrom === 'string' ? body.validFrom : undefined,
          validTo: typeof body.validTo === 'string' ? body.validTo : undefined,
          validDays: body.validDays !== undefined ? Number(body.validDays) : undefined,
          note: typeof body.note === 'string' ? body.note : undefined,
          titleAr: typeof body.titleAr === 'string' ? body.titleAr : undefined,
          titleEn: typeof body.titleEn === 'string' ? body.titleEn : undefined,
          code: body.code,
          discountType: body.discountType,
          idempotencyKey: readIdempotencyKey(req, body) ?? '',
        })
      );
    })
  );

  // ===========================================================================
  // 3B. AUD-02 Admin READ Routes & AUD-05 Admin Operational Workflow Routes
  // ===========================================================================

  router.get(
    '/overview',
    requirePermission('settings:manage'),
    asyncRoute(async (req, res) => {
      sendResult(res, await service.getOverview({ actor: req.resolvedActor }));
    })
  );

  router.get(
    '/accounts',
    requirePermission('accounts:manage'),
    asyncRoute(async (req, res) => {
      const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      sendResult(
        res,
        await service.listAccounts({
          actor: req.resolvedActor,
          role: typeof req.query.role === 'string' ? req.query.role : undefined,
          status: typeof req.query.status === 'string' ? req.query.status : undefined,
          search: typeof req.query.search === 'string' ? req.query.search : undefined,
          limit: typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : undefined,
          cursor: typeof req.query.cursor === 'string' ? req.query.cursor : undefined,
        })
      );
    })
  );

  router.get(
    '/fees',
    requirePermission('fees:manage'),
    asyncRoute(async (req, res) => {
      sendResult(res, await service.listFeeConfigs({ actor: req.resolvedActor }));
    })
  );

  router.get(
    '/audit-logs',
    requirePermission('accounts:manage'),
    asyncRoute(async (req, res) => {
      const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      sendResult(
        res,
        await service.listAuditLogs({
          actor: req.resolvedActor,
          limit: typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : undefined,
        })
      );
    })
  );

  router.get(
    '/promotions',
    requirePermission('promotions:manage'),
    asyncRoute(async (req, res) => {
      const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      sendResult(
        res,
        await service.listPromotions({
          actor: req.resolvedActor,
          targetUserId: typeof req.query.targetUserId === 'string' ? req.query.targetUserId : undefined,
          status: typeof req.query.status === 'string' ? req.query.status : undefined,
          limit: typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : undefined,
        })
      );
    })
  );

  router.get(
    '/shortfalls',
    requirePermission('wallet:manage'),
    asyncRoute(async (req, res) => {
      const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      sendResult(
        res,
        await service.listShortfalls({
          actor: req.resolvedActor,
          limit: typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : undefined,
        })
      );
    })
  );

  router.get(
    '/categories',
    requirePermission('settings:manage'),
    asyncRoute(async (req, res) => {
      sendResult(res, await service.listCategories({ actor: req.resolvedActor }));
    })
  );

  router.post(
    '/categories',
    requirePermission('settings:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const activityApplicability =
        body.activityApplicability === 'SERVICES' ||
        body.activityApplicability === 'PRODUCTS_AND_GOODS' ||
        body.activityApplicability === 'BOTH'
          ? body.activityApplicability
          : ('' as ActivityType);
      const openWindowMinutes =
        body.openWindowMinutes === null
          ? null
          : typeof body.openWindowMinutes === 'number'
            ? body.openWindowMinutes
            : undefined;
      sendResult(
        res,
        await service.createCategory({
          actor: req.resolvedActor,
          id: typeof body.id === 'string' ? body.id : undefined,
          nameAr: typeof body.nameAr === 'string' ? body.nameAr : '',
          nameEn: typeof body.nameEn === 'string' ? body.nameEn : '',
          parentId:
            body.parentId === null
              ? null
              : typeof body.parentId === 'string'
                ? body.parentId
                : undefined,
          activityApplicability,
          openWindowMinutes,
          noticeAr:
            body.noticeAr === null
              ? null
              : typeof body.noticeAr === 'string'
                ? body.noticeAr
                : undefined,
          noticeEn:
            body.noticeEn === null
              ? null
              : typeof body.noticeEn === 'string'
                ? body.noticeEn
                : undefined,
          isActive: typeof body.isActive === 'boolean' ? body.isActive : undefined,
        })
      );
    })
  );

  router.get(
    '/categories/:categoryId/references',
    requirePermission('settings:manage'),
    asyncRoute(async (req, res) => {
      sendResult(
        res,
        await service.inspectCategoryReferences({
          actor: req.resolvedActor,
          categoryId: String(req.params.categoryId ?? '').trim(),
        })
      );
    })
  );

  const handleUpdateCategoryConfig = asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const openWindowMinutes =
      body.openWindowMinutes === null
        ? null
        : typeof body.openWindowMinutes === 'number'
          ? body.openWindowMinutes
          : undefined;
    const activityApplicability =
      body.activityApplicability === 'SERVICES' ||
      body.activityApplicability === 'PRODUCTS_AND_GOODS' ||
      body.activityApplicability === 'BOTH'
        ? body.activityApplicability
        : undefined;
    sendResult(
      res,
      await service.updateCategoryConfig({
        actor: req.resolvedActor,
        categoryId: String(req.params.categoryId ?? '').trim(),
        nameAr: typeof body.nameAr === 'string' ? body.nameAr : undefined,
        nameEn: typeof body.nameEn === 'string' ? body.nameEn : undefined,
        parentId:
          body.parentId === null
            ? null
            : typeof body.parentId === 'string'
              ? body.parentId
              : undefined,
        activityApplicability,
        isActive: typeof body.isActive === 'boolean' ? body.isActive : undefined,
        openWindowMinutes,
        noticeAr:
          body.noticeAr === null
            ? null
            : typeof body.noticeAr === 'string'
              ? body.noticeAr
              : undefined,
        noticeEn:
          body.noticeEn === null
            ? null
            : typeof body.noticeEn === 'string'
              ? body.noticeEn
              : undefined,
      })
    );
  });

  router.post('/categories/:categoryId', requirePermission('settings:manage'), handleUpdateCategoryConfig);
  router.patch('/categories/:categoryId', requirePermission('settings:manage'), handleUpdateCategoryConfig);

  router.delete(
    '/categories/:categoryId',
    requirePermission('settings:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const rawMode =
        typeof req.query.mode === 'string'
          ? req.query.mode
          : typeof body.mode === 'string'
            ? body.mode
            : 'DELETE';
      const mode = rawMode.toUpperCase() === 'DEACTIVATE' ? 'DEACTIVATE' : 'DELETE';
      sendResult(
        res,
        await service.deleteOrDeactivateCategory({
          actor: req.resolvedActor,
          categoryId: String(req.params.categoryId ?? '').trim(),
          mode,
        })
      );
    })
  );

  router.post(
    '/categories/:categoryId/reactivate',
    requirePermission('settings:manage'),
    asyncRoute(async (req, res) => {
      sendResult(
        res,
        await service.reactivateCategory({
          actor: req.resolvedActor,
          categoryId: String(req.params.categoryId ?? '').trim(),
        })
      );
    })
  );

  router.get(
    '/category-requests',
    requirePermission('accounts:manage'),
    asyncRoute(async (req, res) => {
      const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      sendResult(
        res,
        await service.listCategoryRequests({
          actor: req.resolvedActor,
          limit: typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : undefined,
        })
      );
    })
  );

  router.post(
    '/category-requests/:requestId/decision',
    requirePermission('accounts:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.decideCategoryRequest({
          actor: req.resolvedActor,
          requestId: String(req.params.requestId ?? '').trim(),
          approve: body.approve === true,
          adminNote: typeof body.adminNote === 'string' ? body.adminNote : undefined,
        })
      );
    })
  );

  router.get(
    '/reclassifications',
    requirePermission('accounts:manage'),
    asyncRoute(async (req, res) => {
      const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      sendResult(
        res,
        await service.listReclassificationRequests({
          actor: req.resolvedActor,
          limit: typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : undefined,
        })
      );
    })
  );

  router.post(
    '/reclassifications/initiate',
    requirePermission('accounts:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.initiateReclassification({
          actor: req.resolvedActor,
          providerId: typeof body.providerId === 'string' ? body.providerId : '',
          targetProviderType: String(body.targetProviderType ?? '') as ProviderType,
          targetActivityType: String(body.targetActivityType ?? '') as ActivityType,
          reason: typeof body.reason === 'string' ? body.reason : '',
        })
      );
    })
  );

  router.post(
    '/reclassifications/:requestId/decision',
    requirePermission('accounts:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.decideReclassification({
          actor: req.resolvedActor,
          requestId: String(req.params.requestId ?? '').trim(),
          approve: body.approve === true,
          adminNote: typeof body.adminNote === 'string' ? body.adminNote : undefined,
        })
      );
    })
  );

  router.get(
    '/reviews',
    requirePermission('accounts:manage'),
    asyncRoute(async (req, res) => {
      const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      sendResult(
        res,
        await service.listReviews({
          actor: req.resolvedActor,
          limit: typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : undefined,
        })
      );
    })
  );

  router.post(
    '/reviews/:reviewId/visibility',
    requirePermission('accounts:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      sendResult(
        res,
        await service.toggleReviewVisibility({
          actor: req.resolvedActor,
          reviewId: String(req.params.reviewId ?? '').trim(),
          hide: body.hide === true,
          moderationNote: typeof body.moderationNote === 'string' ? body.moderationNote : undefined,
        })
      );
    })
  );

  router.get(
    '/complaints',
    requirePermission('accounts:manage'),
    asyncRoute(async (req, res) => {
      const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim() : 'ALL';
      if (
        rawStatus !== 'ALL' &&
        rawStatus !== 'OPEN' &&
        rawStatus !== 'REPLIED' &&
        rawStatus !== 'CLOSED'
      ) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_COMPLAINT_STATUS',
          messageEn: 'Invalid status filter. Use ALL, OPEN, REPLIED, or CLOSED.',
          messageAr: 'فلتر حالة الشكوى غير صالح.',
        });
        return;
      }
      const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      sendResult(
        res,
        await service.listComplaints({
          actor: req.resolvedActor,
          status: rawStatus,
          limit: typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? rawLimit : undefined,
        })
      );
    })
  );

  router.post(
    '/complaints/:complaintId/reply',
    requirePermission('accounts:manage'),
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const allowedKeys = new Set(['reply', 'status']);
      const unexpectedKeys = Object.keys(body).filter((k) => !allowedKeys.has(k));
      if (unexpectedKeys.length > 0) {
        res.status(400).json({
          ok: false,
          code: 'UNEXPECTED_FIELDS',
          messageEn: `Unexpected field(s): ${unexpectedKeys.join(', ')}`,
          messageAr: 'تم إرسال حقول غير مسموح بها في الطلب.',
        });
        return;
      }
      const status =
        body.status === undefined
          ? undefined
          : body.status === 'REPLIED' || body.status === 'CLOSED'
            ? body.status
            : '__INVALID__';
      if (status === '__INVALID__') {
        res.status(400).json({
          ok: false,
          code: 'INVALID_COMPLAINT_STATUS',
          messageEn: 'Target status must be REPLIED or CLOSED.',
          messageAr: 'حالة الشكوى المستهدفة يجب أن تكون REPLIED أو CLOSED.',
        });
        return;
      }
      sendResult(
        res,
        await service.replyComplaint({
          actor: req.resolvedActor,
          complaintId: String(req.params.complaintId ?? '').trim(),
          reply: body.reply as string | undefined,
          status,
        })
      );
    })
  );

  // ===========================================================================
  // 4. Authoritative Founder Ownership & Two-Step Transfer Routes
  // ===========================================================================

  router.get(
    '/ownership/founder/pending',
    asyncRoute(async (req, res) => {
      sendResult(
        res,
        await service.getIncomingFounderTransfer({
          actor: req.resolvedActor,
        })
      );
    })
  );

  router.get(
    '/ownership/founder',
    requirePermission('audit:read'),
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
