/**
 * Authoritative Server-Side Account Deletion & Data Retention Service (v1.0).
 *
 * Security & Financial Invariants:
 * - Single authoritative lifecycle state on `users/{uid}.accountStatus`:
 *   `ACTIVE | SUSPENDED | PENDING_DELETION | DELETION_PROCESSING | DELETION_BLOCKED | DELETED`.
 * - 30-day server-calculated grace period (`scheduledDeletionAt = requestedAt + 30 days`).
 * - Fresh re-authentication enforced (`auth_time` within 5 minutes / 300s + `email_verified === true`)
 *   for both deletion confirmation and grace-period cancellation.
 * - Immediate Firebase refresh-token revocation + immediate server-side blocking of normal ops.
 * - Authoritative server-side wallet balance inspection via integer-piastre invariants
 *   (`extractValidWalletCents`), requiring explicit forfeiture acknowledgment iff balance > 0.
 * - Unmatched OPEN/DRAFT jobs cancelled cleanly via `releaseJobReservationStrictInTx`; MATCHED jobs
 *   are NEVER cancelled. Earmarked Temporary Free-Match Credits are released ONLY if still valid
 *   (`validTo > now`); expired credits are marked `EXPIRED`, never extended or revived.
 * - Hard blockers at final execution (active matches, pending Paymob tx, active refunds/shortfalls/
 *   reconciliations, open disputes/security holds, sole Founder ownership) transition cleanly to
 *   `DELETION_BLOCKED` without partially erasing PII.
 * - Resumable 7-step checkpointed execution pipeline with per-account Firestore transaction leases
 *   integrated directly into the existing `/api/internal/maintenance/run` sweep.
 * - Immutable financial, match, promotion, payment, dispute, and audit records are NEVER deleted
 *   or mutated to rewrite UIDs.
 */

import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import type {
  AccountDeletionBlocker,
  AccountDeletionRequestRecord,
  AccountDeletionRequestStatus,
  AccountDeletionStatusSnapshot,
  AccountDeletionStepsCompleted,
  AccountStatus,
} from '../domain/types.ts';
import type { AdminActorIdentity } from '../domain/profileReview.ts';
import {
  AdminAuthError,
  type AccountDeletionAuthClient,
} from './firebaseAdminAuth.ts';
import { FOUNDER_OWNERSHIP_DOC_PATH } from './firestoreFounderOwnership.ts';
import {
  classifyFirestoreError,
  type FirestoreDocSnapshotLike,
  type FirestoreTimestampFactory,
} from './firestorePaymobAdapter.ts';
import type {
  FirestoreQueryLike,
  ProfileReviewFirestoreClient,
} from './firestoreProfileReviewAdapter.ts';
import { runWithContentionRetry } from '../lib/shardedCounters.ts';
import {
  extractValidWalletCents,
  fromPiastresStrict,
  releaseJobReservationStrictInTx,
} from './reservationRelease.ts';
import { resolveConfiguredStorageBucket } from './kycMediaService.ts';

export const ACCOUNT_DELETION_GRACE_PERIOD_DAYS = 30;
export const ACCOUNT_DELETION_GRACE_PERIOD_MS =
  ACCOUNT_DELETION_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000;
export const ACCOUNT_DELETION_REAUTH_MAX_AGE_SECONDS = 300; // 5 minutes
export const ACCOUNT_DELETION_LEASE_MS = 5 * 60 * 1000; // 5 minutes recoverable lease
export const ACCOUNT_DELETION_TEMP_RETRY_MS = 6 * 60 * 60 * 1000; // 6 hours
export const ACCOUNT_DELETION_TECH_RETRY_MS = 30 * 60 * 1000; // 30 minutes
export const ACCOUNT_DELETION_PERMANENT_RETRY_MS = 24 * 60 * 60 * 1000; // 24 hours

export const ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN = 'DELETE MY ACCOUNT';
export const ACCOUNT_DELETION_CONFIRMATION_PHRASE_AR = 'حذف حسابي';

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

async function paginateAllSingleQueryDocs(
  buildBaseQuery: () => FirestoreQueryLike,
  pageSize = 250
): Promise<FirestoreDocSnapshotLike[]> {
  const allDocs: FirestoreDocSnapshotLike[] = [];
  let cursorDocId: string | null = null;

  while (true) {
    let query = buildBaseQuery();
    if (typeof query.orderBy === 'function') {
      query = query.orderBy('__name__', 'asc');
    }
    if (cursorDocId !== null) {
      if (typeof query.startAfter !== 'function') break;
      query = query.startAfter(cursorDocId);
    }
    if (typeof query.limit === 'function') {
      query = query.limit(pageSize);
    }
    const snap = await query.get();
    const docs = snap.docs ?? [];
    if (docs.length === 0) break;

    allDocs.push(...docs);
    if (docs.length < pageSize) break;
    const lastId = docs[docs.length - 1]?.id;
    if (!lastId || lastId === cursorDocId || typeof query.startAfter !== 'function') {
      break;
    }
    cursorDocId = lastId;
  }

  return allDocs;
}

const VALID_ACCOUNT_STATUSES = new Set<AccountStatus>([
  'ACTIVE',
  'SUSPENDED',
  'PENDING_DELETION',
  'DELETION_PROCESSING',
  'DELETION_BLOCKED',
  'DELETED',
]);

export function normalizeAccountStatus(raw: unknown): AccountStatus {
  if (typeof raw === 'string' && VALID_ACCOUNT_STATUSES.has(raw as AccountStatus)) {
    return raw as AccountStatus;
  }
  if (raw === undefined || raw === null || raw === '') {
    return 'ACTIVE';
  }
  return 'SUSPENDED';
}

export function isActiveAccountStatus(raw: unknown): boolean {
  return normalizeAccountStatus(raw) === 'ACTIVE';
}

export function isDeletionLifecycleStatus(raw: unknown): boolean {
  const status = normalizeAccountStatus(raw);
  return (
    status === 'PENDING_DELETION' ||
    status === 'DELETION_PROCESSING' ||
    status === 'DELETION_BLOCKED' ||
    status === 'DELETED'
  );
}

export interface InactiveAccountRejection {
  ok: false;
  httpStatus: 403;
  code:
    | 'ACCOUNT_SUSPENDED'
    | 'ACCOUNT_PENDING_DELETION'
    | 'ACCOUNT_DELETION_PROCESSING'
    | 'ACCOUNT_DELETION_BLOCKED'
    | 'ACCOUNT_DELETED';
  messageEn: string;
  messageAr: string;
}

export function buildInactiveAccountRejection(
  rawStatus: unknown,
  contextEn = 'perform this action',
  contextAr = 'تنفيذ هذا الإجراء'
): InactiveAccountRejection {
  const status = normalizeAccountStatus(rawStatus);
  switch (status) {
    case 'PENDING_DELETION':
      return {
        ok: false,
        httpStatus: 403,
        code: 'ACCOUNT_PENDING_DELETION',
        messageEn: `This account is pending deletion and suspended from normal operations. Cancel the deletion request during the 30-day grace period to ${contextEn}.`,
        messageAr: `هذا الحساب في فترة السماح للحذف وموقوف عن العمليات العادية. يمكنك إلغاء طلب الحذف خلال فترة السماح للتمكن من ${contextAr}.`,
      };
    case 'DELETION_PROCESSING':
      return {
        ok: false,
        httpStatus: 403,
        code: 'ACCOUNT_DELETION_PROCESSING',
        messageEn: `This account is currently undergoing final deletion processing and cannot ${contextEn}.`,
        messageAr: `هذا الحساب قيد تنفيذ الحذف النهائي حالياً ولا يمكنه ${contextAr}.`,
      };
    case 'DELETION_BLOCKED':
      return {
        ok: false,
        httpStatus: 403,
        code: 'ACCOUNT_DELETION_BLOCKED',
        messageEn: `This account is locked pending resolution of deletion blockers and cannot ${contextEn}.`,
        messageAr: `هذا الحساب مقفل بانتظار تسوية الالتزامات المانعة للحذف ولا يمكنه ${contextAr}.`,
      };
    case 'DELETED':
      return {
        ok: false,
        httpStatus: 403,
        code: 'ACCOUNT_DELETED',
        messageEn: `This account has been permanently deleted and cannot ${contextEn}.`,
        messageAr: `تم حذف هذا الحساب نهائياً ولا يمكنه ${contextAr}.`,
      };
    default:
      return {
        ok: false,
        httpStatus: 403,
        code: 'ACCOUNT_SUSPENDED',
        messageEn: `Suspended accounts cannot ${contextEn}.`,
        messageAr: `لا يمكن للحسابات الموقوفة ${contextAr}.`,
      };
  }
}

export interface AccountDeletionStorageClient {
  deleteOwnedObject(params: {
    uid: string;
    objectPath: string;
  }): Promise<{ deleted: boolean; alreadyMissing?: boolean }>;
}

/**
 * Strictly validates that a storage object path belongs to the target user's personal directories
 * (`users/{uid}/profile/...`, `users/{uid}/kyc/...`, `users/{uid}/storefront/...`).
 * Rejects path traversal, cross-user paths, external URLs, or shared platform buckets.
 */
export function normalizeVerifiedUserOwnedObjectPath(
  uid: string,
  rawValue: unknown
): string | null {
  if (!uid || !VALID_ID_REGEX.test(uid)) return null;
  if (typeof rawValue !== 'string') return null;
  let candidate = rawValue.trim();
  if (!candidate) return null;

  // Strip optional gs://<bucket>/ prefix only if path starts with users/{uid}/...
  if (candidate.startsWith('gs://')) {
    const rest = candidate.slice('gs://'.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0) return null;
    candidate = rest.slice(slashIdx + 1);
  }

  // Reject URLs, traversal, backslashes, query/fragment, or double slashes
  if (
    candidate.includes('://') ||
    candidate.startsWith('/') ||
    candidate.includes('\\') ||
    candidate.includes('..') ||
    candidate.includes('//') ||
    candidate.includes('?') ||
    candidate.includes('#')
  ) {
    return null;
  }

  const allowedPrefixes = [
    `users/${uid}/profile/`,
    `users/${uid}/kyc/`,
    `users/${uid}/storefront/`,
  ];
  if (!allowedPrefixes.some((prefix) => candidate.startsWith(prefix))) {
    return null;
  }
  const filePart = candidate.slice(`users/${uid}/`.length);
  if (filePart.length < 3 || filePart.length > 300) return null;
  return candidate;
}

/**
 * Creates a Firebase Admin Storage deletion client that ONLY deletes strictly verified
 * user-owned personal paths under `users/{uid}/(profile|kyc|storefront)/...`.
 */
export async function createFirebaseAdminStorageDeletionClient(options: {
  projectId: string;
  storageBucket?: string;
}): Promise<AccountDeletionStorageClient> {
  const bucketName = options.storageBucket?.trim() || resolveConfiguredStorageBucket();
  if (!options.projectId || !bucketName) {
    throw new Error(
      'INCOMPLETE_STORAGE_CONFIG: Valid projectId and storageBucket are required for Storage deletion.'
    );
  }

  const adminAppModName = 'firebase-admin/app';
  const adminStorageModName = 'firebase-admin/storage';

  const appMod = (await import(adminAppModName)) as {
    getApps: () => unknown[];
    getApp: () => unknown;
    initializeApp: (opts?: Record<string, unknown>) => unknown;
  };
  const storageMod = (await import(adminStorageModName)) as {
    getStorage: (app: unknown) => {
      bucket: (name?: string) => {
        file: (path: string) => {
          delete: (opts?: { ignoreNotFound?: boolean }) => Promise<unknown>;
        };
      };
    };
  };

  const app = appMod.getApps().length
    ? appMod.getApp()
    : appMod.initializeApp({ projectId: options.projectId, storageBucket: bucketName });
  const bucket = storageMod.getStorage(app).bucket(bucketName);

  return {
    async deleteOwnedObject(params: { uid: string; objectPath: string }) {
      const verifiedPath = normalizeVerifiedUserOwnedObjectPath(params.uid, params.objectPath);
      if (!verifiedPath) {
        throw new Error(
          `FORBIDDEN_STORAGE_DELETE_PATH: Refusing to delete unverified or non-owned object path.`
        );
      }
      try {
        await bucket.file(verifiedPath).delete({ ignoreNotFound: true });
        return { deleted: true };
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err
            ? Number((err as { code?: unknown }).code)
            : NaN;
        if (code === 404) {
          return { deleted: true, alreadyMissing: true };
        }
        throw err;
      }
    },
  };
}

function shortSha256(input: string, len = 20): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, len);
}

function toIsoString(val: unknown, fallback: string): string {
  if (typeof val === 'string' && val.trim().length > 0) return val;
  if (val instanceof Date) return val.toISOString();
  if (
    val &&
    typeof val === 'object' &&
    'toDate' in val &&
    typeof (val as { toDate: () => Date }).toDate === 'function'
  ) {
    return (val as { toDate: () => Date }).toDate().toISOString();
  }
  return fallback;
}

function toOptionalIsoString(val: unknown): string | null {
  if (val === null || val === undefined || val === '') return null;
  const iso = toIsoString(val, '');
  return iso || null;
}

function parseStepsCompleted(raw: unknown): AccountDeletionStepsCompleted {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    financialClosure: obj.financialClosure === true,
    personalDataCleanup: obj.personalDataCleanup === true,
    storageCleanup: obj.storageCleanup === true,
    firebaseAuthCleanup: obj.firebaseAuthCleanup === true,
    finalized: obj.finalized === true,
  };
}

function parseBlockers(raw: unknown): AccountDeletionBlocker[] {
  if (!Array.isArray(raw)) return [];
  const out: AccountDeletionBlocker[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.code !== 'string' || typeof rec.category !== 'string') continue;
    out.push({
      code: rec.code as AccountDeletionBlocker['code'],
      category: rec.category as AccountDeletionBlocker['category'],
      messageEn: typeof rec.messageEn === 'string' ? rec.messageEn : '',
      messageAr: typeof rec.messageAr === 'string' ? rec.messageAr : '',
      actionRequiredEn: typeof rec.actionRequiredEn === 'string' ? rec.actionRequiredEn : '',
      actionRequiredAr: typeof rec.actionRequiredAr === 'string' ? rec.actionRequiredAr : '',
    });
  }
  return out;
}

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
}

function serializeDeletionRequest(
  id: string,
  data: Record<string, unknown>,
  fallbackIso: string
): AccountDeletionRequestRecord {
  const rawStatus = String(data.status ?? 'PENDING_DELETION');
  const status: AccountDeletionRequestStatus =
    rawStatus === 'DELETION_PROCESSING' ||
    rawStatus === 'DELETION_BLOCKED' ||
    rawStatus === 'CANCELLED' ||
    rawStatus === 'DELETED'
      ? rawStatus
      : 'PENDING_DELETION';

  return {
    id,
    uid: String(data.uid ?? ''),
    role: data.role === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER',
    status,
    requestedAt: toIsoString(data.requestedAt, fallbackIso),
    gracePeriodEndsAt: toIsoString(data.gracePeriodEndsAt, fallbackIso),
    cancelledAt: toOptionalIsoString(data.cancelledAt),
    cancelledBy: typeof data.cancelledBy === 'string' ? data.cancelledBy : null,
    processedAt: toOptionalIsoString(data.processedAt),
    currency: 'EGP',
    balanceAtRequest:
      typeof data.balanceAtRequest === 'number' && Number.isFinite(data.balanceAtRequest)
        ? data.balanceAtRequest
        : 0,
    balanceAtExecution:
      typeof data.balanceAtExecution === 'number' && Number.isFinite(data.balanceAtExecution)
        ? data.balanceAtExecution
        : null,
    acknowledgedBalanceForfeiture: data.acknowledgedBalanceForfeiture === true,
    acknowledgedAt: toOptionalIsoString(data.acknowledgedAt),
    forfeitLedgerEntryId:
      typeof data.forfeitLedgerEntryId === 'string' ? data.forfeitLedgerEntryId : null,
    anonymizedRef: typeof data.anonymizedRef === 'string' ? data.anonymizedRef : null,
    blockReasons: parseBlockers(data.blockReasons),
    lastBlockerCheckAt: toOptionalIsoString(data.lastBlockerCheckAt),
    nextRetryAt: toOptionalIsoString(data.nextRetryAt),
    processingLeaseOwner:
      typeof data.processingLeaseOwner === 'string' ? data.processingLeaseOwner : null,
    processingLeaseExpiresAt: toOptionalIsoString(data.processingLeaseExpiresAt),
    attempts:
      typeof data.attempts === 'number' && Number.isFinite(data.attempts) ? data.attempts : 0,
    lastError: typeof data.lastError === 'string' ? data.lastError : null,
    failedStep: typeof data.failedStep === 'string' ? data.failedStep : null,
    refreshTokensRevoked: data.refreshTokensRevoked === true,
    cancelledOpenJobsCount: Number(data.cancelledOpenJobsCount ?? 0) || 0,
    cancelledDraftJobsCount: Number(data.cancelledDraftJobsCount ?? 0) || 0,
    releasedPromotionsCount: Number(data.releasedPromotionsCount ?? 0) || 0,
    expiredPromotionsCount: Number(data.expiredPromotionsCount ?? 0) || 0,
    pendingStorageObjectPaths: parseStringArray(data.pendingStorageObjectPaths),
    deletedStorageObjectPaths: parseStringArray(data.deletedStorageObjectPaths),
    stepsCompleted: parseStepsCompleted(data.stepsCompleted),
    createdAt: toIsoString(data.createdAt, fallbackIso),
    updatedAt: toIsoString(data.updatedAt, fallbackIso),
  };
}

export function isConfirmationPhraseValid(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return (
    trimmed.toUpperCase() === ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN ||
    trimmed === ACCOUNT_DELETION_CONFIRMATION_PHRASE_AR
  );
}

export type AccountDeletionServiceResult<T> =
  | { ok: true; httpStatus: number; data: T }
  | {
      ok: false;
      httpStatus: number;
      code: string;
      messageEn: string;
      messageAr: string;
      details?: Record<string, unknown>;
    };

export interface AccountDeletionSweepSummary {
  processedDeletionsCount: number;
  completedDeletionsCount: number;
  blockedDeletionsCount: number;
  retriedDeletionsCount: number;
  failedDeletionsCount: number;
  skippedDeletionsCount: number;
  hasMoreDeletions: boolean;
}

export interface FirestoreAccountDeletionServiceOptions {
  db: ProfileReviewFirestoreClient;
  toTimestamp?: FirestoreTimestampFactory;
  authClient?: AccountDeletionAuthClient;
  storageClient?: AccountDeletionStorageClient;
  nowProvider?: () => Date;
}

export class FirestoreAccountDeletionService {
  private readonly db: ProfileReviewFirestoreClient;
  private readonly toTimestamp: FirestoreTimestampFactory;
  private readonly authClient: AccountDeletionAuthClient;
  private readonly storageClient: AccountDeletionStorageClient;
  private readonly nowProvider: () => Date;

  constructor(options: FirestoreAccountDeletionServiceOptions) {
    this.db = options.db;
    this.toTimestamp = options.toTimestamp ?? ((iso: string) => new Date(iso));
    this.authClient = options.authClient ?? {
      async revokeRefreshTokens() {
        return { revoked: false };
      },
      async deleteUser() {
        throw new Error(
          'AUTH_LIFECYCLE_CLIENT_UNAVAILABLE: Firebase Admin Auth lifecycle client is not configured.'
        );
      },
    };
    this.storageClient = options.storageClient ?? {
      async deleteOwnedObject() {
        throw new Error(
          'STORAGE_DELETION_CLIENT_UNAVAILABLE: Firebase Admin Storage deletion client is not configured.'
        );
      },
    };
    this.nowProvider = options.nowProvider ?? (() => new Date());
  }

  private resolveNowIso(nowIso?: string): string {
    return nowIso ?? this.nowProvider().toISOString();
  }

  /**
   * Reusable server-authoritative guard rejecting non-ACTIVE accounts across
   * `/api/payments/paymob/intention`, `/api/jobs/*`, `/api/me/*`, and `/api/admin/*`.
   */
  async assertAccountActive(
    uid: string,
    contextEn = 'perform this action',
    contextAr = 'تنفيذ هذا الإجراء'
  ): Promise<{ ok: true; accountStatus: 'ACTIVE' } | InactiveAccountRejection> {
    if (!uid || !VALID_ID_REGEX.test(uid)) {
      return buildInactiveAccountRejection('SUSPENDED', contextEn, contextAr);
    }
    const userSnap = await this.db.doc(`users/${uid}`).get();
    if (!userSnap.exists || !userSnap.data()) {
      return { ok: true, accountStatus: 'ACTIVE' };
    }
    const status = normalizeAccountStatus(userSnap.data()!.accountStatus);
    if (status !== 'ACTIVE') {
      return buildInactiveAccountRejection(status, contextEn, contextAr);
    }
    return { ok: true, accountStatus: 'ACTIVE' };
  }

  /**
   * Verifies authenticated user identity + verified email + fresh `auth_time` (<= 5 minutes).
   */
  private validateFreshAuthenticatedActor(
    actor: AdminActorIdentity | null | undefined,
    nowMs: number,
    requireFreshReauth: boolean
  ):
    | { ok: true; actor: AdminActorIdentity }
    | { ok: false; httpStatus: number; code: string; messageEn: string; messageAr: string } {
    if (!actor || !actor.uid || !VALID_ID_REGEX.test(actor.uid.trim())) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required.',
        messageAr: 'يجب تسجيل الدخول أولاً.',
      };
    }

    if (!actor.emailVerified) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_NOT_VERIFIED',
        messageEn: 'A verified email address is required for account deletion actions.',
        messageAr: 'يتطلب هذا الإجراء بريداً إلكترونياً موثقاً.',
      };
    }

    if (requireFreshReauth) {
      const authTime = actor.authTime;
      if (typeof authTime !== 'number' || !Number.isFinite(authTime) || authTime <= 0) {
        return {
          ok: false,
          httpStatus: 403,
          code: 'REAUTH_REQUIRED',
          messageEn:
            'Fresh re-authentication within the last 5 minutes is required before confirming or cancelling account deletion.',
          messageAr:
            'يرجى إعادة التحقق من هويتك (إعادة تسجيل الدخول خلال آخر 5 دقائق) قبل تأكيد أو إلغاء حذف الحساب.',
        };
      }
      const nowSec = Math.floor(nowMs / 1000);
      const ageSec = nowSec - authTime;
      if (ageSec > ACCOUNT_DELETION_REAUTH_MAX_AGE_SECONDS || ageSec < -60) {
        return {
          ok: false,
          httpStatus: 403,
          code: 'REAUTH_REQUIRED',
          messageEn:
            'Your last sign-in is older than 5 minutes. Please re-authenticate and retry immediately.',
          messageAr:
            'مضى أكثر من 5 دقائق على آخر مصادقة. يرجى إعادة تسجيل الدخول والمحاولة فوراً.',
        };
      }
    }

    return { ok: true, actor: { ...actor, uid: actor.uid.trim() } };
  }

  /**
   * Evaluates ALL mandatory hard blockers authoritatively on the server.
   * Never leaks internal security investigation details in user-facing text.
   */
  async evaluateHardBlockers(params: {
    uid: string;
    nowIso?: string;
    includeWalletIntegrityCheck?: boolean;
  }): Promise<AccountDeletionBlocker[]> {
    const uid = params.uid.trim();
    const nowIso = this.resolveNowIso(params.nowIso);
    const nowMs = Date.parse(nowIso);
    const blockers: AccountDeletionBlocker[] = [];
    const seenCodes = new Set<string>();

    const addBlocker = (blocker: AccountDeletionBlocker) => {
      if (seenCodes.has(blocker.code)) return;
      seenCodes.add(blocker.code);
      blockers.push(blocker);
    };

    const [
      founderSnap,
      userSnap,
      privateSnap,
      walletSnap,
      custMatchesDocs,
      provMatchesDocs,
      paymentsDocs,
      shortfallsDocs,
      reconciliationsDocs,
      custDisputesDocs,
      provDisputesDocs,
      userDisputesDocs,
      userComplaintsDocs,
    ] = await Promise.all([
      this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH).get(),
      this.db.doc(`users/${uid}`).get(),
      this.db.doc(`users/${uid}/private/info`).get(),
      this.db.doc(`wallets/${uid}`).get(),
      paginateAllSingleQueryDocs(() => this.db.collection('matches').where('customerId', '==', uid)),
      paginateAllSingleQueryDocs(() => this.db.collection('matches').where('providerId', '==', uid)),
      paginateAllSingleQueryDocs(() =>
        this.db.collection('payment_transactions').where('userId', '==', uid)
      ),
      paginateAllSingleQueryDocs(() =>
        this.db.collection('reversal_shortfalls').where('userId', '==', uid)
      ),
      paginateAllSingleQueryDocs(() =>
        this.db.collection('reservation_reconciliations').where('customerId', '==', uid)
      ),
      paginateAllSingleQueryDocs(() => this.db.collection('disputes').where('customerId', '==', uid)),
      paginateAllSingleQueryDocs(() => this.db.collection('disputes').where('providerId', '==', uid)),
      paginateAllSingleQueryDocs(() => this.db.collection('disputes').where('userId', '==', uid)),
      paginateAllSingleQueryDocs(() => this.db.collection('complaints').where('uid', '==', uid)),
    ]);

    // A. Sole Founder Ownership Check (NEVER bypass Founder Ownership Transfer)
    if (founderSnap.exists && founderSnap.data()) {
      const fd = founderSnap.data()!;
      if (fd.status === 'ACTIVE' && String(fd.ownerUid ?? '') === uid) {
        addBlocker({
          code: 'SOLE_FOUNDER_OWNERSHIP',
          category: 'PERMANENT_USER_ACTION',
          messageEn:
            'This account currently holds sole Platform Founder ownership and cannot be deleted until ownership is transferred.',
          messageAr:
            'يحمل هذا الحساب حالياً ملكية مؤسس المنصة الوحيد ولا يمكن حذفه قبل إتمام نقل ملكية المؤسس إلى حساب مؤهل آخر.',
          actionRequiredEn:
            'Complete a verified Founder Ownership Transfer from Platform Management before deleting this account.',
          actionRequiredAr:
            'أكمل عملية نقل ملكية المؤسس الموثّقة من لوحة إدارة المنصة قبل حذف الحساب.',
        });
      }
    }

    // B. Active Matched Obligations (Customer or Provider)
    const allMatchDocs = [...custMatchesDocs, ...provMatchesDocs];
    const hasActiveMatch = allMatchDocs.some((doc) => {
      const md = doc.data() ?? {};
      const status = typeof md.status === 'string' ? md.status.toUpperCase() : '';
      if (status === 'COMPLETED' || status === 'CLOSED' || status === 'CANCELLED') {
        return false;
      }
      if (status === 'MATCHED' || status === 'IN_PROGRESS' || status === 'ACTIVE') {
        return true;
      }
      // Matches without an explicit terminal status remain active during their communication window
      const commEndIso = toOptionalIsoString(
        md.communicationExpiresAt ?? md.communicationWindowUntil
      );
      if (commEndIso) {
        const commEndMs = Date.parse(commEndIso);
        if (Number.isFinite(commEndMs) && commEndMs > nowMs) {
          return true;
        }
      }
      return false;
    });
    if (hasActiveMatch) {
      addBlocker({
        code: 'ACTIVE_MATCH_OBLIGATION',
        category: 'TEMPORARY_RETRYABLE',
        messageEn:
          'You have an active matched request or open communication window that must finish before final deletion.',
        messageAr:
          'لديك مطابقة نشطة أو نافذة تواصل مفتوحة يجب أن تنتهي قبل إتمام الحذف النهائي للحساب.',
        actionRequiredEn:
          'Wait for the active matched obligation and communication window to conclude; deletion will be rechecked automatically.',
        actionRequiredAr:
          'انتظر انتهاء الالتزام النشط ونافذة التواصل المرتبطة بالمطابقة؛ وسيتم إعادة فحص الطلب تلقائياً.',
      });
    }

    // C. Unsettled Paymob Transactions & Active Refunds/Settlements
    let hasPendingPaymob = false;
    let hasActiveRefundOrSettlement = false;
    for (const doc of paymentsDocs) {
      const pd = doc.data() ?? {};
      const status = String(pd.status ?? '').toUpperCase();
      const refundStatus = String(pd.refundStatus ?? '').toUpperCase();
      const settlementStatus = String(pd.settlementStatus ?? '').toUpperCase();
      if (status === 'PENDING') {
        hasPendingPaymob = true;
      }
      if (
        status === 'REFUND_PENDING' ||
        refundStatus === 'PENDING' ||
        refundStatus === 'PROCESSING' ||
        settlementStatus === 'PENDING' ||
        settlementStatus === 'PROCESSING'
      ) {
        hasActiveRefundOrSettlement = true;
      }
    }

    if (hasPendingPaymob) {
      addBlocker({
        code: 'PENDING_PAYMOB_TRANSACTION',
        category: 'TEMPORARY_RETRYABLE',
        messageEn:
          'There is an unsettled payment transaction still awaiting gateway confirmation.',
        messageAr: 'توجد عملية دفع معلّقة لم تُسوَّ بعد مع بوابة الدفع.',
        actionRequiredEn:
          'Wait for the pending payment transaction to settle or expire; deletion will retry automatically.',
        actionRequiredAr:
          'انتظر تسوية أو انتهاء صلاحية عملية الدفع المعلّقة؛ وسيتم إعادة المحاولة تلقائياً.',
      });
    }

    const CLOSED_SHORTFALL_STATUSES = new Set([
      'RECOVERED',
      'RECONCILED',
      'RESOLVED',
      'CLOSED',
    ]);
    const hasOpenShortfall = shortfallsDocs.some((doc) => {
      const sd = doc.data() ?? {};
      const st = String(sd.status ?? 'OPEN').trim().toUpperCase();
      if (!CLOSED_SHORTFALL_STATUSES.has(st)) {
        return true;
      }
      const rawOutstanding =
        sd.outstandingAmountEgp !== undefined ? sd.outstandingAmountEgp : sd.shortfallAmountEgp;
      if (rawOutstanding !== undefined) {
        if (typeof rawOutstanding !== 'number' || !Number.isFinite(rawOutstanding)) {
          return true;
        }
        if (rawOutstanding < 0 || rawOutstanding > 0) {
          return true;
        }
      }
      return false;
    });
    const hasOpenReconciliation = reconciliationsDocs.some((doc) => {
      const rd = doc.data() ?? {};
      return String(rd.status ?? 'OPEN').toUpperCase() === 'OPEN';
    });
    if (hasActiveRefundOrSettlement || hasOpenShortfall || hasOpenReconciliation) {
      addBlocker({
        code: 'ACTIVE_REFUND_OR_SETTLEMENT',
        category: 'TEMPORARY_RETRYABLE',
        messageEn:
          'There is an active refund, financial settlement, or wallet reconciliation in progress.',
        messageAr: 'توجد عملية استرداد أو تسوية مالية أو مطابقة رصيد قيد المعالجة حالياً.',
        actionRequiredEn:
          'Wait for the active financial settlement to finalize before account deletion completes.',
        actionRequiredAr: 'انتظر اكتمال التسوية المالية الجارية قبل إتمام حذف الحساب.',
      });
    }

    // D. Open Disputes, Complaints, or Security Investigations
    const allDisputeDocs = [
      ...custDisputesDocs,
      ...provDisputesDocs,
      ...userDisputesDocs,
    ];
    const hasOpenDispute = allDisputeDocs.some((doc) => {
      const dd = doc.data() ?? {};
      const st = String(dd.status ?? '').trim().toUpperCase();
      return st === 'OPEN' || st === 'UNDER_REVIEW' || st === 'INVESTIGATING';
    });
    const hasOpenComplaint = userComplaintsDocs.some((doc) => {
      const cd = doc.data() ?? {};
      const st = String(cd.status ?? '').trim().toUpperCase();
      return st === 'OPEN' || st === 'UNDER_REVIEW' || st === 'INVESTIGATING';
    });
    if (hasOpenDispute || hasOpenComplaint) {
      addBlocker({
        code: 'OPEN_DISPUTE',
        category: 'PERMANENT_USER_ACTION',
        messageEn:
          'An open dispute or complaint involving this account must be resolved before final deletion.',
        messageAr:
          'يوجد نزاع أو شكوى مفتوحة مرتبطة بهذا الحساب يجب البت فيها قبل إتمام الحذف النهائي.',
        actionRequiredEn:
          'Contact platform support or await resolution of the open dispute before deletion can proceed.',
        actionRequiredAr:
          'تواصل مع دعم المنصة أو انتظر إغلاق النزاع المفتوح حتى يتمكن النظام من إتمام الحذف.',
      });
    }

    const ud = userSnap.exists ? userSnap.data() ?? {} : {};
    const prd = privateSnap.exists ? privateSnap.data() ?? {} : {};
    const hasSecurityHold =
      ud.securityHold === true ||
      ud.securityInvestigationActive === true ||
      prd.securityHold === true ||
      prd.securityInvestigationActive === true;
    if (hasSecurityHold) {
      // Strictly user-safe copy — NEVER expose internal investigation details, ticket IDs, or reporter metadata
      addBlocker({
        code: 'SECURITY_RESTRICTION',
        category: 'PERMANENT_USER_ACTION',
        messageEn:
          'This account currently requires administrative review before deletion can be finalized.',
        messageAr: 'يتطلب هذا الحساب حالياً مراجعة إدارية قبل إتمام عملية الحذف النهائي.',
        actionRequiredEn:
          'Please contact platform support for assistance with your account review.',
        actionRequiredAr: 'يرجى التواصل مع فريق دعم المنصة للمساعدة بشأن مراجعة الحساب.',
      });
    }

    // E. Wallet Integrity & Remaining Reserved Funds Check (at final execution)
    if (params.includeWalletIntegrityCheck && walletSnap.exists && walletSnap.data()) {
      const walletCheck = extractValidWalletCents(walletSnap.data()!);
      if (!walletCheck.ok || walletCheck.reservedCents !== 0) {
        addBlocker({
          code: 'WALLET_INTEGRITY_FAILURE',
          category: 'INTEGRITY_FAILURE',
          messageEn:
            'Account deletion paused because wallet accounting requires reconciliation before balance closure.',
          messageAr:
            'تم إيقاف تنفيذ حذف الحساب مؤقتاً لحاجة رصيد المحفظة إلى مطابقة محاسبية قبل الإغلاق النهائي.',
          actionRequiredEn:
            'Platform operations must reconcile the wallet reservation/balance invariant before deletion can proceed.',
          actionRequiredAr:
            'يجب على إدارة المنصة تسوية ومطابقة رصيد المحفظة المحجوز قبل استكمال الحذف.',
        });
      }
    }

    return blockers;
  }

  /**
   * Loads the most recent or active deletion request for `uid`.
   */
  private async loadActiveOrLatestDeletionRequest(
    uid: string,
    userData: Record<string, unknown>,
    nowIso: string
  ): Promise<{ id: string; data: Record<string, unknown>; record: AccountDeletionRequestRecord } | null> {
    const activeId =
      typeof userData.activeDeletionRequestId === 'string' &&
      VALID_ID_REGEX.test(userData.activeDeletionRequestId)
        ? userData.activeDeletionRequestId
        : null;
    if (activeId) {
      const snap = await this.db.doc(`account_deletion_requests/${activeId}`).get();
      if (snap.exists && snap.data()) {
        const d = snap.data()!;
        return { id: snap.id, data: d, record: serializeDeletionRequest(snap.id, d, nowIso) };
      }
    }

    const listSnap = await this.db
      .collection('account_deletion_requests')
      .where('uid', '==', uid)
      .orderBy('createdAt', 'desc')
      .orderBy('__name__', 'desc')
      .limit(1)
      .get();
    if (listSnap.docs.length === 0) return null;
    const first = listSnap.docs[0];
    const d = first.data() ?? {};
    return { id: first.id, data: d, record: serializeDeletionRequest(first.id, d, nowIso) };
  }

  /**
   * GET /api/account/deletion/status
   * Returns authoritative account status, live wallet balance, active deletion request,
   * remaining grace period, and safe user-facing blockers.
   */
  async getDeletionStatus(params: {
    actor: AdminActorIdentity | null | undefined;
    nowIso?: string;
  }): Promise<AccountDeletionServiceResult<AccountDeletionStatusSnapshot>> {
    const nowIso = this.resolveNowIso(params.nowIso);
    const nowMs = Date.parse(nowIso);
    if (!params.actor || !params.actor.uid || !VALID_ID_REGEX.test(params.actor.uid.trim())) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required.',
        messageAr: 'يجب تسجيل الدخول أولاً.',
      };
    }
    const uid = params.actor.uid.trim();

    const [userSnap, walletSnap] = await Promise.all([
      this.db.doc(`users/${uid}`).get(),
      this.db.doc(`wallets/${uid}`).get(),
    ]);
    const userData = userSnap.exists ? userSnap.data() ?? {} : {};
    const accountStatus = normalizeAccountStatus(userData.accountStatus);

    const walletCheck = walletSnap.exists && walletSnap.data()
      ? extractValidWalletCents(walletSnap.data()!)
      : { ok: true as const, bookCents: 0, reservedCents: 0, availableCents: 0 };
    const bookBalance = walletCheck.ok ? fromPiastresStrict(walletCheck.bookCents) : 0;
    const reservedBalance = walletCheck.ok ? fromPiastresStrict(walletCheck.reservedCents) : 0;
    const availableBalance = walletCheck.ok ? fromPiastresStrict(walletCheck.availableCents) : 0;

    const latest = await this.loadActiveOrLatestDeletionRequest(uid, userData, nowIso);
    const activeRequest =
      latest &&
      (latest.record.status === 'PENDING_DELETION' ||
        latest.record.status === 'DELETION_PROCESSING' ||
        latest.record.status === 'DELETION_BLOCKED' ||
        latest.record.status === 'DELETED')
        ? latest.record
        : null;

    const blockers =
      accountStatus === 'DELETED'
        ? []
        : accountStatus === 'DELETION_BLOCKED' && activeRequest && activeRequest.blockReasons.length > 0
          ? activeRequest.blockReasons
          : await this.evaluateHardBlockers({ uid, nowIso });

    const remainingGracePeriodMs =
      activeRequest && activeRequest.status === 'PENDING_DELETION'
        ? Math.max(0, Date.parse(activeRequest.gracePeriodEndsAt) - nowMs)
        : null;

    const hasSecurityHold = blockers.some((b) => b.code === 'SECURITY_RESTRICTION');
    const canCancelDeletion =
      accountStatus === 'PENDING_DELETION' &&
      Boolean(activeRequest) &&
      remainingGracePeriodMs !== null &&
      remainingGracePeriodMs > 0 &&
      !hasSecurityHold;

    const canRequestDeletion = accountStatus === 'ACTIVE';
    const requiresForfeitureAcknowledgment = availableBalance > 0 || bookBalance > 0;

    return {
      ok: true,
      httpStatus: 200,
      data: {
        uid,
        accountStatus,
        currency: 'EGP',
        wallet: {
          bookBalance,
          reservedBalance,
          availableBalance,
        },
        requiresForfeitureAcknowledgment,
        gracePeriodDays: ACCOUNT_DELETION_GRACE_PERIOD_DAYS,
        reauthMaxAgeSeconds: ACCOUNT_DELETION_REAUTH_MAX_AGE_SECONDS,
        confirmationPhrases: {
          en: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
          ar: ACCOUNT_DELETION_CONFIRMATION_PHRASE_AR,
        },
        canRequestDeletion,
        canCancelDeletion,
        remainingGracePeriodMs,
        activeRequest,
        blockers,
      },
    };
  }

  /**
   * Cancels unmatched OPEN jobs (via `releaseJobReservationStrictInTx` + valid-only promotion
   * credit release) and closes DRAFT jobs (without deleting job documents) for `uid`.
   * NEVER cancels or modifies MATCHED jobs.
   */
  private async cleanupUnmatchedJobsAndPromotionsForDeletion(params: {
    uid: string;
    nowIso: string;
  }): Promise<{
    cancelledOpenJobsCount: number;
    cancelledDraftJobsCount: number;
    releasedPromotionsCount: number;
    expiredPromotionsCount: number;
  }> {
    const { uid, nowIso } = params;
    const nowMs = Date.parse(nowIso);
    const nowDate = new Date(nowIso);
    const nowTs = this.toTimestamp(nowIso);

    let cancelledOpenJobsCount = 0;
    let cancelledDraftJobsCount = 0;
    let releasedPromotionsCount = 0;
    let expiredPromotionsCount = 0;

    const jobDocs = await paginateAllSingleQueryDocs(() =>
      this.db.collection('jobs').where('customerId', '==', uid)
    );

    for (const jobDoc of jobDocs) {
      const jd = jobDoc.data() ?? {};
      const status = String(jd.status ?? '');
      // Strictly NEVER touch MATCHED jobs or already-EXPIRED jobs
      if (status !== 'OPEN' && status !== 'DRAFT') {
        continue;
      }

      const jobRef = this.db.doc(`jobs/${jobDoc.id}`);
      const resvRef = this.db.doc(`job_reservations/${jobDoc.id}`);
      const reconRef = this.db.doc(`reservation_reconciliations/${jobDoc.id}`);
      const reconAuditRef = this.db.doc(`audit_logs/aud_resvrec_del_${jobDoc.id}`);
      const walletRef = this.db.doc(`wallets/${uid}`);

      const txRes = await runWithContentionRetry(() =>
        this.db.runTransaction(async (tx) => {
          const freshJobSnap = await tx.get(jobRef);
          if (!freshJobSnap.exists || !freshJobSnap.data()) {
            return { kind: 'SKIP' as const, promoReleased: false, promoExpired: false };
          }
          const freshJob = freshJobSnap.data()!;
          const freshStatus = String(freshJob.status ?? '');
          if (freshStatus === 'DRAFT') {
            tx.set(jobRef, {
              ...freshJob,
              status: 'EXPIRED',
              expiredReason: 'ACCOUNT_DELETION_REQUESTED',
              updatedAt: nowTs,
            });
            return { kind: 'DRAFT' as const, promoReleased: false, promoExpired: false };
          }
          if (freshStatus !== 'OPEN') {
            return { kind: 'SKIP' as const, promoReleased: false, promoExpired: false };
          }

          const [resvSnap, walletSnap] = await Promise.all([
            tx.get(resvRef),
            tx.get(walletRef),
          ]);
          const earmarkedPromoId =
            resvSnap.exists &&
            resvSnap.data() &&
            typeof resvSnap.data()!.promotionCreditId === 'string' &&
            VALID_ID_REGEX.test(String(resvSnap.data()!.promotionCreditId).trim())
              ? String(resvSnap.data()!.promotionCreditId).trim()
              : null;
          const promoRef = earmarkedPromoId
            ? this.db.doc(`promotions/${earmarkedPromoId}`)
            : undefined;
          const promoSnap = promoRef ? await tx.get(promoRef) : undefined;

          const expectedFeeEgp =
            typeof freshJob.customerGrossFee === 'number' &&
            Number.isFinite(freshJob.customerGrossFee)
              ? freshJob.customerGrossFee
              : null;

          // Check promo expiration BEFORE passing to helper so expired credits are NEVER left ACTIVE
          let promoReleased = false;
          let promoExpired = false;
          const promoData = promoSnap && promoSnap.exists ? promoSnap.data() ?? null : null;
          const promoValidToIso = promoData
            ? toOptionalIsoString(promoData.validTo ?? promoData.expiresAt)
            : null;
          const isPromoExpired =
            promoValidToIso !== null &&
            Number.isFinite(Date.parse(promoValidToIso)) &&
            Date.parse(promoValidToIso) <= nowMs;

          const releaseOutcome = releaseJobReservationStrictInTx({
            tx,
            jobId: jobDoc.id,
            customerId: uid,
            expectedJobFeeEgp: expectedFeeEgp,
            resvRef,
            resvSnap,
            walletRef,
            walletSnap,
            reconciliationRef: reconRef,
            auditRef: reconAuditRef,
            // Pass promoRef only if NOT expired; if expired, handle explicitly below to mark EXPIRED
            promoRef: isPromoExpired ? undefined : promoRef,
            promoSnap: isPromoExpired ? undefined : promoSnap,
            triggerSource: 'CUSTOMER_CANCEL',
            releaseReason: 'ACCOUNT_DELETION_REQUESTED',
            actorId: uid,
            nowDate,
          });

          if (promoRef && promoData && promoData.earmarkedJobId === jobDoc.id) {
            if (isPromoExpired) {
              tx.set(promoRef, {
                ...promoData,
                status: 'EXPIRED',
                earmarkedJobId: null,
                updatedAt: nowTs,
              });
              promoExpired = true;
            } else if (promoData.status === 'ACTIVE') {
              // releaseJobReservationStrictInTx already cleared earmarkedJobId preserving validTo
              promoReleased = true;
            }
          }

          const nextJobDoc: Record<string, unknown> = {
            ...freshJob,
            status: 'EXPIRED',
            expiredReason: 'ACCOUNT_DELETION_REQUESTED',
            updatedAt: nowTs,
          };
          if (releaseOutcome.outcome === 'RECONCILIATION_REQUIRED') {
            nextJobDoc.reservationReconciliationRequired = true;
          }
          tx.set(jobRef, nextJobDoc);

          return { kind: 'OPEN' as const, promoReleased, promoExpired };
        })
      );

      if (txRes.value.kind === 'OPEN') cancelledOpenJobsCount += 1;
      if (txRes.value.kind === 'DRAFT') cancelledDraftJobsCount += 1;
      if (txRes.value.promoReleased) releasedPromotionsCount += 1;
      if (txRes.value.promoExpired) expiredPromotionsCount += 1;
    }

    return {
      cancelledOpenJobsCount,
      cancelledDraftJobsCount,
      releasedPromotionsCount,
      expiredPromotionsCount,
    };
  }

  /**
   * POST /api/account/deletion/request
   * Validates fresh re-authentication, confirmation phrase, authoritative balance forfeiture
   * consent, cancels unmatched open/draft jobs, enters `PENDING_DELETION` with 30-day
   * server-calculated grace period, revokes refresh tokens, and logs immutable audit event.
   */
  async requestAccountDeletion(params: {
    actor: AdminActorIdentity | null | undefined;
    confirmationPhrase: unknown;
    acknowledgeForfeiture?: unknown;
    idempotencyKey?: string;
    nowIso?: string;
  }): Promise<
    AccountDeletionServiceResult<{
      request: AccountDeletionRequestRecord;
      idempotent: boolean;
      status: AccountDeletionStatusSnapshot;
    }>
  > {
    const nowIso = this.resolveNowIso(params.nowIso);
    const nowMs = Date.parse(nowIso);
    const nowTs = this.toTimestamp(nowIso);

    const authCheck = this.validateFreshAuthenticatedActor(params.actor, nowMs, true);
    if (!authCheck.ok) return authCheck;
    const actor = authCheck.actor;

    if (!isConfirmationPhraseValid(params.confirmationPhrase)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_CONFIRMATION_PHRASE',
        messageEn: `Please type the exact confirmation phrase "${ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN}" or "${ACCOUNT_DELETION_CONFIRMATION_PHRASE_AR}".`,
        messageAr: `يرجى كتابة عبارة التأكيد بدقة: "${ACCOUNT_DELETION_CONFIRMATION_PHRASE_AR}" أو "${ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN}".`,
      };
    }

    const userRef = this.db.doc(`users/${actor.uid}`);
    const walletRef = this.db.doc(`wallets/${actor.uid}`);

    const [preUserSnap, preWalletSnap] = await Promise.all([userRef.get(), walletRef.get()]);
    const preUserData = preUserSnap.exists ? preUserSnap.data() ?? {} : {};
    const preStatus = normalizeAccountStatus(preUserData.accountStatus);

    if (preStatus === 'DELETED') {
      return {
        ok: false,
        httpStatus: 409,
        code: 'ACCOUNT_ALREADY_DELETED',
        messageEn: 'This account has already been permanently deleted.',
        messageAr: 'تم حذف هذا الحساب نهائياً بالفعل.',
      };
    }
    if (preStatus === 'DELETION_PROCESSING') {
      return {
        ok: false,
        httpStatus: 409,
        code: 'ACCOUNT_DELETION_IN_PROGRESS',
        messageEn: 'Account deletion is currently being finalized and cannot be re-submitted.',
        messageAr: 'جاري تنفيذ الحذف النهائي للحساب حالياً ولا يمكن إعادة تقديم الطلب.',
      };
    }

    // Idempotent return if already PENDING_DELETION or DELETION_BLOCKED
    if (preStatus === 'PENDING_DELETION' || preStatus === 'DELETION_BLOCKED') {
      const existing = await this.loadActiveOrLatestDeletionRequest(actor.uid, preUserData, nowIso);
      if (existing) {
        const statusRes = await this.getDeletionStatus({ actor, nowIso });
        return {
          ok: true,
          httpStatus: 200,
          data: {
            request: existing.record,
            idempotent: true,
            status: statusRes.ok
              ? statusRes.data
              : {
                  uid: actor.uid,
                  accountStatus: preStatus,
                  currency: 'EGP',
                  wallet: { bookBalance: 0, reservedBalance: 0, availableBalance: 0 },
                  requiresForfeitureAcknowledgment: false,
                  gracePeriodDays: ACCOUNT_DELETION_GRACE_PERIOD_DAYS,
                  reauthMaxAgeSeconds: ACCOUNT_DELETION_REAUTH_MAX_AGE_SECONDS,
                  confirmationPhrases: {
                    en: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
                    ar: ACCOUNT_DELETION_CONFIRMATION_PHRASE_AR,
                  },
                  canRequestDeletion: false,
                  canCancelDeletion: preStatus === 'PENDING_DELETION',
                  remainingGracePeriodMs: Math.max(
                    0,
                    Date.parse(existing.record.gracePeriodEndsAt) - nowMs
                  ),
                  activeRequest: existing.record,
                  blockers: existing.record.blockReasons,
                },
          },
        };
      }
    }

    if (preStatus === 'SUSPENDED') {
      return buildInactiveAccountRejection(
        'SUSPENDED',
        'request account deletion directly',
        'تقديم طلب حذف الحساب مباشرةً'
      );
    }

    // Authoritative wallet balance check BEFORE any job cancellation or mutation
    const preWalletCheck =
      preWalletSnap.exists && preWalletSnap.data()
        ? extractValidWalletCents(preWalletSnap.data()!)
        : { ok: true as const, bookCents: 0, reservedCents: 0, availableCents: 0 };

    if (!preWalletCheck.ok) {
      return {
        ok: false,
        httpStatus: 409,
        code: 'WALLET_INTEGRITY_ERROR',
        messageEn:
          'Wallet accounting requires administrative reconciliation before account deletion can be requested.',
        messageAr:
          'يتطلب رصيد المحفظة مطابقة محاسبية من الإدارة قبل التمكن من تقديم طلب حذف الحساب.',
      };
    }

    const acknowledgeForfeiture = params.acknowledgeForfeiture === true;
    const hasPositiveBalance = preWalletCheck.availableCents > 0 || preWalletCheck.bookCents > 0;
    if (hasPositiveBalance && !acknowledgeForfeiture) {
      const displayEgp = fromPiastresStrict(
        Math.max(preWalletCheck.availableCents, preWalletCheck.bookCents)
      );
      return {
        ok: false,
        httpStatus: 400,
        code: 'FORFEITURE_ACKNOWLEDGMENT_REQUIRED',
        messageEn: `You have a remaining wallet balance of ${displayEgp} EGP. You must explicitly acknowledge that any remaining wallet balance at final deletion will be forfeited.`,
        messageAr: `لديك رصيد متبقٍ في المحفظة قدره ${displayEgp} ج.م. يجب الإقرار صراحةً بفقدان أي رصيد متبقٍ عند تنفيذ الحذف النهائي.`,
        details: { balanceEgp: displayEgp },
      };
    }

    // Cancel unmatched OPEN jobs (releasing reservations & valid-only promotions) and close DRAFT jobs.
    // MATCHED jobs are NEVER cancelled.
    const jobCleanup = await this.cleanupUnmatchedJobsAndPromotionsForDeletion({
      uid: actor.uid,
      nowIso,
    });

    // Evaluate informational blockers to record visibility (request still enters 30-day grace period;
    // hard blockers are re-evaluated authoritatively at final execution).
    const initialBlockers = await this.evaluateHardBlockers({ uid: actor.uid, nowIso });

    const gracePeriodEndsAtIso = new Date(nowMs + ACCOUNT_DELETION_GRACE_PERIOD_MS).toISOString();
    const gracePeriodEndsAtTs = this.toTimestamp(gracePeriodEndsAtIso);
    const idemSeed = (params.idempotencyKey ?? '').trim() || `${actor.uid}:${nowIso}`;
    const requestId = `delreq_${shortSha256(`${actor.uid}:${idemSeed}`, 20)}`;
    const reqRef = this.db.doc(`account_deletion_requests/${requestId}`);
    const auditId = `aud_delreq_${shortSha256(`${requestId}:${nowIso}`, 20)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const txResult = await runWithContentionRetry(() =>
      this.db.runTransaction<
        | { ok: true; record: AccountDeletionRequestRecord; idempotent: boolean }
        | { ok: false; httpStatus: number; code: string; messageEn: string; messageAr: string }
      >(async (tx) => {
        const [freshUserSnap, freshWalletSnap, existingReqSnap] = await Promise.all([
          tx.get(userRef),
          tx.get(walletRef),
          tx.get(reqRef),
        ]);

        const freshUserData = freshUserSnap.exists ? freshUserSnap.data() ?? {} : {};
        const currentStatus = normalizeAccountStatus(freshUserData.accountStatus);

        if (existingReqSnap.exists && existingReqSnap.data()) {
          return {
            ok: true,
            idempotent: true,
            record: serializeDeletionRequest(existingReqSnap.id, existingReqSnap.data()!, nowIso),
          };
        }

        if (currentStatus === 'PENDING_DELETION' || currentStatus === 'DELETION_BLOCKED') {
          const activeReqId =
            typeof freshUserData.activeDeletionRequestId === 'string'
              ? freshUserData.activeDeletionRequestId
              : null;
          if (activeReqId) {
            const activeSnap = await tx.get(this.db.doc(`account_deletion_requests/${activeReqId}`));
            if (activeSnap.exists && activeSnap.data()) {
              return {
                ok: true,
                idempotent: true,
                record: serializeDeletionRequest(activeSnap.id, activeSnap.data()!, nowIso),
              };
            }
          }
        }

        if (currentStatus === 'DELETED') {
          return {
            ok: false,
            httpStatus: 409,
            code: 'ACCOUNT_ALREADY_DELETED',
            messageEn: 'This account has already been deleted.',
            messageAr: 'تم حذف هذا الحساب نهائياً بالفعل.',
          };
        }
        if (currentStatus === 'DELETION_PROCESSING') {
          return {
            ok: false,
            httpStatus: 409,
            code: 'ACCOUNT_DELETION_IN_PROGRESS',
            messageEn: 'Account deletion is currently processing.',
            messageAr: 'جاري تنفيذ الحذف النهائي للحساب حالياً.',
          };
        }
        if (currentStatus !== 'ACTIVE') {
          return buildInactiveAccountRejection(currentStatus);
        }

        const freshWalletCheck =
          freshWalletSnap.exists && freshWalletSnap.data()
            ? extractValidWalletCents(freshWalletSnap.data()!)
            : { ok: true as const, bookCents: 0, reservedCents: 0, availableCents: 0 };

        if (!freshWalletCheck.ok) {
          return {
            ok: false,
            httpStatus: 409,
            code: 'WALLET_INTEGRITY_ERROR',
            messageEn: 'Wallet integrity check failed. Contact support.',
            messageAr: 'فشل التحقق من سلامة رصيد المحفظة. يرجى التواصل مع الدعم.',
          };
        }

        const balanceAtRequest = fromPiastresStrict(freshWalletCheck.availableCents);
        const acknowledgedFlag = balanceAtRequest > 0 ? true : acknowledgeForfeiture;
        if (balanceAtRequest > 0 && !acknowledgeForfeiture) {
          return {
            ok: false,
            httpStatus: 400,
            code: 'FORFEITURE_ACKNOWLEDGMENT_REQUIRED',
            messageEn: `You have a remaining wallet balance of ${balanceAtRequest} EGP. Explicit forfeiture acknowledgment is required.`,
            messageAr: `لديك رصيد متبقٍ في المحفظة قدره ${balanceAtRequest} ج.م ويلزم الإقرار صراحةً بالتنازل عنه عند الحذف النهائي.`,
          };
        }

        const userRole: 'CUSTOMER' | 'PROVIDER' =
          freshUserData.role === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER';

        const deletionDoc: Record<string, unknown> = {
          id: requestId,
          uid: actor.uid,
          role: userRole,
          status: 'PENDING_DELETION',
          requestedAt: nowTs,
          gracePeriodEndsAt: gracePeriodEndsAtTs,
          cancelledAt: null,
          cancelledBy: null,
          processedAt: null,
          currency: 'EGP',
          balanceAtRequest,
          balanceAtExecution: null,
          acknowledgedBalanceForfeiture: acknowledgedFlag,
          acknowledgedAt: acknowledgedFlag ? nowTs : null,
          forfeitLedgerEntryId: null,
          anonymizedRef: null,
          blockReasons: initialBlockers,
          lastBlockerCheckAt: nowTs,
          nextRetryAt: null,
          processingLeaseOwner: null,
          processingLeaseExpiresAt: null,
          attempts: 0,
          lastError: null,
          failedStep: null,
          refreshTokensRevoked: false,
          cancelledOpenJobsCount: jobCleanup.cancelledOpenJobsCount,
          cancelledDraftJobsCount: jobCleanup.cancelledDraftJobsCount,
          releasedPromotionsCount: jobCleanup.releasedPromotionsCount,
          expiredPromotionsCount: jobCleanup.expiredPromotionsCount,
          pendingStorageObjectPaths: [],
          deletedStorageObjectPaths: [],
          stepsCompleted: {
            financialClosure: false,
            personalDataCleanup: false,
            storageCleanup: false,
            firebaseAuthCleanup: false,
            finalized: false,
          },
          createdAt: nowTs,
          updatedAt: nowTs,
        };

        tx.set(reqRef, deletionDoc);
        tx.set(
          userRef,
          {
            uid: actor.uid,
            role: userRole,
            accountStatus: 'PENDING_DELETION',
            isAvailable: false,
            scheduledDeletionAt: gracePeriodEndsAtTs,
            activeDeletionRequestId: requestId,
            updatedAt: nowTs,
          },
          { merge: true }
        );
        tx.set(auditRef, {
          id: auditId,
          actorId: actor.uid,
          action: 'ACCOUNT_DELETION_REQUESTED',
          targetType: 'ACCOUNT_DELETION',
          targetId: actor.uid,
          summary: `Account deletion requested for ${actor.uid} (request=${requestId}, balanceAtRequest=${balanceAtRequest} EGP, acknowledgedForfeiture=${acknowledgedFlag}, scheduledDeletionAt=${gracePeriodEndsAtIso}, cancelledOpenJobs=${jobCleanup.cancelledOpenJobsCount}, cancelledDraftJobs=${jobCleanup.cancelledDraftJobsCount}).`,
          createdAt: nowTs,
        });

        return {
          ok: true,
          idempotent: false,
          record: serializeDeletionRequest(requestId, deletionDoc, nowIso),
        };
      })
    );

    if (!txResult.value.ok) {
      return txResult.value;
    }

    let finalRecord = txResult.value.record;

    // Immediately revoke Firebase refresh tokens on newly accepted deletion request
    if (!txResult.value.idempotent) {
      let revoked = false;
      try {
        const revokeRes = await this.authClient.revokeRefreshTokens(actor.uid);
        revoked = revokeRes.revoked === true;
      } catch {
        // Non-fatal: account is already suspended server-side (`PENDING_DELETION`)
        revoked = false;
      }
      if (revoked) {
        await reqRef.set(
          {
            refreshTokensRevoked: true,
            updatedAt: nowTs,
          },
          { merge: true }
        );
        finalRecord = { ...finalRecord, refreshTokensRevoked: true };
      }
    }

    const statusRes = await this.getDeletionStatus({ actor, nowIso });
    return {
      ok: true,
      httpStatus: txResult.value.idempotent ? 200 : 201,
      data: {
        request: finalRecord,
        idempotent: txResult.value.idempotent,
        status: statusRes.ok
          ? statusRes.data
          : {
              uid: actor.uid,
              accountStatus: 'PENDING_DELETION',
              currency: 'EGP',
              wallet: {
                bookBalance: finalRecord.balanceAtRequest,
                reservedBalance: 0,
                availableBalance: finalRecord.balanceAtRequest,
              },
              requiresForfeitureAcknowledgment: finalRecord.balanceAtRequest > 0,
              gracePeriodDays: ACCOUNT_DELETION_GRACE_PERIOD_DAYS,
              reauthMaxAgeSeconds: ACCOUNT_DELETION_REAUTH_MAX_AGE_SECONDS,
              confirmationPhrases: {
                en: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
                ar: ACCOUNT_DELETION_CONFIRMATION_PHRASE_AR,
              },
              canRequestDeletion: false,
              canCancelDeletion: true,
              remainingGracePeriodMs: ACCOUNT_DELETION_GRACE_PERIOD_MS,
              activeRequest: finalRecord,
              blockers: finalRecord.blockReasons,
            },
      },
    };
  }

  /**
   * POST /api/account/deletion/cancel
   * Cancels a pending deletion request during the 30-day grace period after fresh re-auth.
   * Restores `users/{uid}.accountStatus = 'ACTIVE'`, marks request `CANCELLED`, logs audit event.
   * Repeated cancel requests remain idempotent without duplicate restoration audit logs.
   */
  async cancelAccountDeletion(params: {
    actor: AdminActorIdentity | null | undefined;
    nowIso?: string;
  }): Promise<
    AccountDeletionServiceResult<{
      request: AccountDeletionRequestRecord | null;
      accountStatus: AccountStatus;
      idempotent: boolean;
    }>
  > {
    const nowIso = this.resolveNowIso(params.nowIso);
    const nowMs = Date.parse(nowIso);
    const nowTs = this.toTimestamp(nowIso);

    const authCheck = this.validateFreshAuthenticatedActor(params.actor, nowMs, true);
    if (!authCheck.ok) return authCheck;
    const actor = authCheck.actor;

    const userRef = this.db.doc(`users/${actor.uid}`);
    const privateRef = this.db.doc(`users/${actor.uid}/private/info`);

    const preUserSnap = await userRef.get();
    const preUserData = preUserSnap.exists ? preUserSnap.data() ?? {} : {};
    const activeReqId =
      typeof preUserData.activeDeletionRequestId === 'string' &&
      VALID_ID_REGEX.test(preUserData.activeDeletionRequestId)
        ? preUserData.activeDeletionRequestId
        : null;
    const lastCancelledId =
      typeof preUserData.lastCancelledDeletionRequestId === 'string' &&
      VALID_ID_REGEX.test(preUserData.lastCancelledDeletionRequestId)
        ? preUserData.lastCancelledDeletionRequestId
        : null;

    const targetReqId = activeReqId ?? lastCancelledId;

    const txResult = await runWithContentionRetry(() =>
      this.db.runTransaction<
        AccountDeletionServiceResult<{
          request: AccountDeletionRequestRecord | null;
          accountStatus: AccountStatus;
          idempotent: boolean;
        }>
      >(async (tx) => {
        const [userSnap, privateSnap, reqSnap] = await Promise.all([
          tx.get(userRef),
          tx.get(privateRef),
          targetReqId
            ? tx.get(this.db.doc(`account_deletion_requests/${targetReqId}`))
            : Promise.resolve(null as FirestoreDocSnapshotLike | null),
        ]);

        const userData = userSnap.exists ? userSnap.data() ?? {} : {};
        const privateData = privateSnap.exists ? privateSnap.data() ?? {} : {};
        const status = normalizeAccountStatus(userData.accountStatus);

        if (status === 'DELETED') {
          return {
            ok: false,
            httpStatus: 409,
            code: 'ACCOUNT_ALREADY_DELETED',
            messageEn: 'This account has already been permanently deleted and cannot be restored.',
            messageAr: 'تم حذف هذا الحساب نهائياً بالفعل ولا يمكن استعادته.',
          };
        }

        if (status === 'DELETION_PROCESSING') {
          return {
            ok: false,
            httpStatus: 409,
            code: 'DELETION_ALREADY_PROCESSING',
            messageEn:
              'Account deletion has already entered irreversible final processing and cannot be cancelled.',
            messageAr: 'بدأ تنفيذ الحذف النهائي للحساب بالفعل ولا يمكن إلغاؤه.',
          };
        }

        // Idempotent replay after already cancelled & restored to ACTIVE
        if (status === 'ACTIVE') {
          if (reqSnap && reqSnap.exists && reqSnap.data()?.status === 'CANCELLED') {
            return {
              ok: true,
              httpStatus: 200,
              data: {
                request: serializeDeletionRequest(reqSnap.id, reqSnap.data()!, nowIso),
                accountStatus: 'ACTIVE',
                idempotent: true,
              },
            };
          }
          return {
            ok: false,
            httpStatus: 409,
            code: 'NO_PENDING_DELETION',
            messageEn: 'This account does not have an active pending deletion request.',
            messageAr: 'لا يوجد طلب حذف معلّق نشط لهذا الحساب.',
          };
        }

        if (status !== 'PENDING_DELETION') {
          return {
            ok: false,
            httpStatus: 409,
            code: 'DELETION_NOT_CANCELLABLE',
            messageEn: `Account in status "${status}" cannot be restored via grace-period cancellation.`,
            messageAr: 'حالة الحساب الحالية لا تسمح بإلغاء طلب الحذف من فترة السماح.',
          };
        }

        if (!reqSnap || !reqSnap.exists || !reqSnap.data()) {
          return {
            ok: false,
            httpStatus: 404,
            code: 'DELETION_REQUEST_NOT_FOUND',
            messageEn: 'Active deletion request record was not found.',
            messageAr: 'لم يتم العثور على سجل طلب الحذف النشط.',
          };
        }

        const reqData = reqSnap.data()!;
        if (String(reqData.uid ?? '') !== actor.uid) {
          return {
            ok: false,
            httpStatus: 403,
            code: 'FORBIDDEN_DELETION_ACCESS',
            messageEn: 'You can only cancel your own account deletion request.',
            messageAr: 'يمكنك إلغاء طلب حذف حسابك الشخصي فقط.',
          };
        }

        if (reqData.status === 'CANCELLED') {
          return {
            ok: true,
            httpStatus: 200,
            data: {
              request: serializeDeletionRequest(reqSnap.id, reqData, nowIso),
              accountStatus: 'ACTIVE',
              idempotent: true,
            },
          };
        }

        if (reqData.status !== 'PENDING_DELETION') {
          return {
            ok: false,
            httpStatus: 409,
            code: 'DELETION_NOT_CANCELLABLE',
            messageEn: `Deletion request in status "${String(reqData.status)}" cannot be cancelled.`,
            messageAr: 'لا يمكن إلغاء طلب الحذف في حالته الحالية.',
          };
        }

        const graceEndsIso = toIsoString(reqData.gracePeriodEndsAt, '');
        const graceEndsMs = Date.parse(graceEndsIso);
        if (!Number.isFinite(graceEndsMs) || nowMs >= graceEndsMs) {
          return {
            ok: false,
            httpStatus: 409,
            code: 'GRACE_PERIOD_EXPIRED',
            messageEn: 'The 30-day grace period has expired. Deletion can no longer be cancelled.',
            messageAr: 'انتهت فترة السماح البالغة 30 يوماً ولا يمكن إلغاء طلب الحذف بعد الآن.',
          };
        }

        if (
          userData.securityHold === true ||
          userData.securityInvestigationActive === true ||
          privateData.securityHold === true ||
          privateData.securityInvestigationActive === true
        ) {
          return {
            ok: false,
            httpStatus: 403,
            code: 'SECURITY_RESTRICTION_PREVENTS_RESTORATION',
            messageEn:
              'This account requires administrative review before it can be restored.',
            messageAr: 'يتطلب هذا الحساب مراجعة إدارية قبل إمكانية استعادته.',
          };
        }

        const reqRef = this.db.doc(`account_deletion_requests/${reqSnap.id}`);
        const updatedReqDoc: Record<string, unknown> = {
          ...reqData,
          status: 'CANCELLED',
          cancelledAt: nowTs,
          cancelledBy: actor.uid,
          updatedAt: nowTs,
        };

        tx.set(reqRef, updatedReqDoc);
        tx.set(
          userRef,
          {
            accountStatus: 'ACTIVE',
            scheduledDeletionAt: null,
            activeDeletionRequestId: null,
            lastCancelledDeletionRequestId: reqSnap.id,
            updatedAt: nowTs,
          },
          { merge: true }
        );

        const auditId = `aud_delcan_${shortSha256(`${reqSnap.id}:cancelled`, 20)}`;
        tx.set(this.db.doc(`audit_logs/${auditId}`), {
          id: auditId,
          actorId: actor.uid,
          action: 'ACCOUNT_DELETION_CANCELLED',
          targetType: 'ACCOUNT_DELETION',
          targetId: actor.uid,
          summary: `Account deletion request ${reqSnap.id} cancelled during 30-day grace period by ${actor.uid}; account restored to ACTIVE.`,
          createdAt: nowTs,
        });

        return {
          ok: true,
          httpStatus: 200,
          data: {
            request: serializeDeletionRequest(reqSnap.id, updatedReqDoc, nowIso),
            accountStatus: 'ACTIVE',
            idempotent: false,
          },
        };
      })
    );

    return txResult.value;
  }

  /**
   * Executes the 7-step checkpointed, lease-protected deletion pipeline for a single request.
   * Safe against concurrent workers, mid-pipeline crashes, cancellation races, and partial retries.
   */
  async executeDeletionRequest(params: {
    requestId: string;
    workerId: string;
    nowIso?: string;
  }): Promise<{
    outcome: 'COMPLETED' | 'BLOCKED' | 'RETRYABLE_FAILURE' | 'SKIPPED';
    request?: AccountDeletionRequestRecord;
    reason?: string;
  }> {
    const requestId = params.requestId.trim();
    const workerId = params.workerId.trim() || `worker_${crypto.randomBytes(6).toString('hex')}`;
    const nowIso = this.resolveNowIso(params.nowIso);
    const nowMs = Date.parse(nowIso);
    const nowTs = this.toTimestamp(nowIso);
    const leaseExpiresAtIso = new Date(nowMs + ACCOUNT_DELETION_LEASE_MS).toISOString();
    const leaseExpiresAtTs = this.toTimestamp(leaseExpiresAtIso);

    const reqRef = this.db.doc(`account_deletion_requests/${requestId}`);

    // -------------------------------------------------------------------------
    // STEP 1: Acquire Exclusive Execution Lease (Atomic Transaction)
    // -------------------------------------------------------------------------
    const leaseRes = await runWithContentionRetry(() =>
      this.db.runTransaction<
        | { acquired: false; reason: string }
        | { acquired: true; uid: string; request: AccountDeletionRequestRecord }
      >(async (tx) => {
        const reqSnap = await tx.get(reqRef);
        if (!reqSnap.exists || !reqSnap.data()) {
          return { acquired: false, reason: 'REQUEST_NOT_FOUND' };
        }
        const rd = reqSnap.data()!;
        const uid = String(rd.uid ?? '').trim();
        if (!uid || !VALID_ID_REGEX.test(uid)) {
          return { acquired: false, reason: 'INVALID_UID' };
        }

        const userRef = this.db.doc(`users/${uid}`);
        const userSnap = await tx.get(userRef);
        const ud = userSnap.exists ? userSnap.data() ?? {} : {};
        const userStatus = normalizeAccountStatus(ud.accountStatus);
        const reqStatus = String(rd.status ?? '');

        // Cancellation race or already terminal check
        if (reqStatus === 'CANCELLED' || reqStatus === 'DELETED' || userStatus === 'ACTIVE' || userStatus === 'DELETED') {
          return { acquired: false, reason: `TERMINAL_OR_CANCELLED:${reqStatus}/${userStatus}` };
        }

        if (reqStatus === 'PENDING_DELETION') {
          const graceEndMs = Date.parse(toIsoString(rd.gracePeriodEndsAt, ''));
          if (!Number.isFinite(graceEndMs) || nowMs < graceEndMs) {
            return { acquired: false, reason: 'GRACE_PERIOD_NOT_EXPIRED' };
          }
        } else if (reqStatus === 'DELETION_BLOCKED') {
          const nextRetryIso = toOptionalIsoString(rd.nextRetryAt);
          if (!nextRetryIso || Date.parse(nextRetryIso) > nowMs) {
            return { acquired: false, reason: 'RETRY_NOT_DUE' };
          }
        } else if (reqStatus === 'DELETION_PROCESSING') {
          const leaseExpIso = toOptionalIsoString(rd.processingLeaseExpiresAt);
          const leaseOwner = typeof rd.processingLeaseOwner === 'string' ? rd.processingLeaseOwner : null;
          if (
            leaseOwner &&
            leaseOwner !== workerId &&
            leaseExpIso &&
            Date.parse(leaseExpIso) > nowMs
          ) {
            return { acquired: false, reason: 'ACTIVE_LEASE_HELD' };
          }
        } else {
          return { acquired: false, reason: `UNEXPECTED_STATUS:${reqStatus}` };
        }

        const attempts = (Number(rd.attempts ?? 0) || 0) + 1;
        const leasedDoc: Record<string, unknown> = {
          ...rd,
          status: 'DELETION_PROCESSING',
          processingLeaseOwner: workerId,
          processingLeaseExpiresAt: leaseExpiresAtTs,
          attempts,
          lastAttemptAt: nowTs,
          updatedAt: nowTs,
        };
        tx.set(reqRef, leasedDoc);
        tx.set(
          userRef,
          {
            accountStatus: 'DELETION_PROCESSING',
            isAvailable: false,
            updatedAt: nowTs,
          },
          { merge: true }
        );

        return {
          acquired: true,
          uid,
          request: serializeDeletionRequest(requestId, leasedDoc, nowIso),
        };
      })
    );

    if (!leaseRes.value.acquired) {
      return { outcome: 'SKIPPED', reason: leaseRes.value.reason };
    }

    const uid = leaseRes.value.uid;
    let currentReq = leaseRes.value.request;
    const userRef = this.db.doc(`users/${uid}`);
    const privateRef = this.db.doc(`users/${uid}/private/info`);
    const walletRef = this.db.doc(`wallets/${uid}`);

    // Helper to transition cleanly to DELETION_BLOCKED / retry state while releasing the lease
    const transitionToBlocked = async (input: {
      blockers: AccountDeletionBlocker[];
      lastError?: string | null;
      failedStep?: string | null;
      isTechnicalRetry?: boolean;
    }): Promise<AccountDeletionRequestRecord> => {
      const hasIntegrityFailure = input.blockers.some((b) => b.category === 'INTEGRITY_FAILURE');
      const hasPermanent = input.blockers.some((b) => b.category === 'PERMANENT_USER_ACTION');
      const hasTemporary = input.blockers.some((b) => b.category === 'TEMPORARY_RETRYABLE');

      let nextRetryAtIso: string | null = null;
      if (hasIntegrityFailure) {
        // Never blindly loop on accounting/integrity failures
        nextRetryAtIso = null;
      } else if (input.isTechnicalRetry) {
        nextRetryAtIso = new Date(nowMs + ACCOUNT_DELETION_TECH_RETRY_MS).toISOString();
      } else if (hasTemporary && !hasPermanent) {
        nextRetryAtIso = new Date(nowMs + ACCOUNT_DELETION_TEMP_RETRY_MS).toISOString();
      } else {
        nextRetryAtIso = new Date(nowMs + ACCOUNT_DELETION_PERMANENT_RETRY_MS).toISOString();
      }

      const nextRetryTs = nextRetryAtIso ? this.toTimestamp(nextRetryAtIso) : null;
      const auditId = `aud_delblk_${shortSha256(`${requestId}:${currentReq.attempts}:${nowIso}`, 20)}`;

      const updated = await runWithContentionRetry(() =>
        this.db.runTransaction(async (tx) => {
          const freshReqSnap = await tx.get(reqRef);
          const rd = freshReqSnap.exists ? freshReqSnap.data() ?? {} : {};
          const blockedDoc: Record<string, unknown> = {
            ...rd,
            status: 'DELETION_BLOCKED',
            blockReasons: input.blockers,
            lastBlockerCheckAt: nowTs,
            nextRetryAt: nextRetryTs,
            processingLeaseOwner: null,
            processingLeaseExpiresAt: null,
            lastError: input.lastError ?? null,
            failedStep: input.failedStep ?? null,
            updatedAt: nowTs,
          };
          tx.set(reqRef, blockedDoc);
          tx.set(
            userRef,
            {
              accountStatus: 'DELETION_BLOCKED',
              isAvailable: false,
              updatedAt: nowTs,
            },
            { merge: true }
          );
          tx.set(this.db.doc(`audit_logs/${auditId}`), {
            id: auditId,
            actorId: workerId,
            action: 'ACCOUNT_DELETION_BLOCKED',
            targetType: 'ACCOUNT_DELETION',
            targetId: uid,
            summary: `Account deletion ${requestId} blocked for ${uid}: reasons=[${input.blockers
              .map((b) => b.code)
              .join(',')}], failedStep=${input.failedStep ?? 'blocker_revalidation'}, nextRetryAt=${nextRetryAtIso ?? 'manual'}.`,
            createdAt: nowTs,
          });
          return serializeDeletionRequest(requestId, blockedDoc, nowIso);
        })
      );
      return updated.value;
    };

    // -------------------------------------------------------------------------
    // STEP 2: Revalidate Eligibility & Hard Blockers (before irreversible steps)
    // -------------------------------------------------------------------------
    if (!currentReq.stepsCompleted.financialClosure) {
      const blockers = await this.evaluateHardBlockers({
        uid,
        nowIso,
        includeWalletIntegrityCheck: true,
      });
      if (blockers.length > 0) {
        const blockedRecord = await transitionToBlocked({
          blockers,
          lastError: null,
          failedStep: blockers.some((b) => b.category === 'INTEGRITY_FAILURE')
            ? 'financialClosure'
            : null,
        });
        return {
          outcome: 'BLOCKED',
          request: blockedRecord,
          reason: blockers.map((b) => b.code).join(','),
        };
      }
    }

    // -------------------------------------------------------------------------
    // STEP 3: Financial Closure (Recalculate live balance + single idempotent forfeit entry)
    // -------------------------------------------------------------------------
    if (!currentReq.stepsCompleted.financialClosure) {
      const forfeitLedgerId = `led_delforf_${shortSha256(requestId, 20)}`;
      const forfeitIdempotencyKey = `account_deletion_forfeit:${requestId}`;
      const forfeitLedgerRef = this.db.doc(`wallets/${uid}/ledgers/${forfeitLedgerId}`);

      const finRes = await runWithContentionRetry(() =>
        this.db.runTransaction<
          | { ok: true; record: AccountDeletionRequestRecord }
          | { ok: false; code: string; message: string }
        >(async (tx) => {
          const [freshReqSnap, freshWalletSnap, existingForfeitSnap] = await Promise.all([
            tx.get(reqRef),
            tx.get(walletRef),
            tx.get(forfeitLedgerRef),
          ]);
          if (!freshReqSnap.exists || !freshReqSnap.data()) {
            return { ok: false, code: 'REQUEST_NOT_FOUND', message: 'Deletion request disappeared.' };
          }
          const rd = freshReqSnap.data()!;
          if (rd.processingLeaseOwner !== workerId) {
            return { ok: false, code: 'LEASE_LOST', message: 'Execution lease was lost.' };
          }

          let balanceAtExecution = 0;
          let recordedForfeitId: string | null =
            typeof rd.forfeitLedgerEntryId === 'string' ? rd.forfeitLedgerEntryId : null;

          if (freshWalletSnap.exists && freshWalletSnap.data()) {
            const wd = freshWalletSnap.data()!;
            const check = extractValidWalletCents(wd);
            if (!check.ok || check.reservedCents !== 0) {
              return {
                ok: false,
                code: 'WALLET_INTEGRITY_FAILURE',
                message: check.ok
                  ? `Wallet still has reserved balance (${fromPiastresStrict(check.reservedCents)} EGP).`
                  : check.reason,
              };
            }

            if (existingForfeitSnap.exists && existingForfeitSnap.data()) {
              // Idempotent retry: forfeit ledger entry already exists
              recordedForfeitId = forfeitLedgerId;
              const existingForfeit = existingForfeitSnap.data()!;
              balanceAtExecution = Math.abs(
                Number(existingForfeit.amount ?? existingForfeit.amountEgp ?? 0)
              );
              if (check.bookCents !== 0 || check.availableCents !== 0) {
                tx.set(walletRef, {
                  ...wd,
                  bookBalance: 0,
                  reservedBalance: 0,
                  availableBalance: 0,
                  updatedAt: nowTs,
                });
              }
            } else if (check.availableCents > 0) {
              balanceAtExecution = fromPiastresStrict(check.availableCents);
              recordedForfeitId = forfeitLedgerId;
              const noteAr = `تسوية إغلاق الرصيد المتبقي (${balanceAtExecution} ج.م) عند حذف الحساب نهائياً`;
              const noteEn = `Final balance closure forfeit (${balanceAtExecution} EGP) upon permanent account deletion`;
              tx.set(forfeitLedgerRef, {
                id: forfeitLedgerId,
                ownerId: uid,
                userId: uid,
                entryType: 'ACCOUNT_DELETION_FORFEIT',
                amount: -balanceAtExecution,
                amountEgp: -balanceAtExecution,
                referenceId: requestId,
                idempotencyKey: forfeitIdempotencyKey,
                note: noteEn,
                noteAr,
                noteEn,
                createdAt: nowTs,
              });
              tx.set(walletRef, {
                ...wd,
                bookBalance: 0,
                reservedBalance: 0,
                availableBalance: 0,
                updatedAt: nowTs,
              });
            }
          }

          const nextSteps = {
            ...parseStepsCompleted(rd.stepsCompleted),
            financialClosure: true,
          };
          const updatedDoc: Record<string, unknown> = {
            ...rd,
            balanceAtExecution,
            forfeitLedgerEntryId: recordedForfeitId,
            stepsCompleted: nextSteps,
            updatedAt: nowTs,
          };
          tx.set(reqRef, updatedDoc);
          return { ok: true, record: serializeDeletionRequest(requestId, updatedDoc, nowIso) };
        })
      );

      if (!finRes.value.ok) {
        if (finRes.value.code === 'LEASE_LOST') {
          return { outcome: 'SKIPPED', reason: 'LEASE_LOST' };
        }
        const blockedRecord = await transitionToBlocked({
          blockers: [
            {
              code: 'WALLET_INTEGRITY_FAILURE',
              category: 'INTEGRITY_FAILURE',
              messageEn:
                'Account deletion stopped because wallet financial closure failed invariant verification.',
              messageAr:
                'توقف حذف الحساب مؤقتاً بسبب تعذر مطابقة الإغلاق المالي للمحفظة.',
              actionRequiredEn:
                'Platform operations must audit and reconcile the wallet balance before retrying.',
              actionRequiredAr: 'يلزم مراجعة ومطابقة رصيد المحفظة من إدارة المنصة قبل إعادة المحاولة.',
            },
          ],
          lastError: finRes.value.message,
          failedStep: 'financialClosure',
        });
        return { outcome: 'BLOCKED', request: blockedRecord, reason: finRes.value.code };
      }

      currentReq = finRes.value.record;
    }

    // -------------------------------------------------------------------------
    // STEP 4: Personal Data Cleanup (Scrub mutable PII + queue verified owned files)
    // -------------------------------------------------------------------------
    if (!currentReq.stepsCompleted.personalDataCleanup) {
      const adminRef = this.db.doc(`admins/${uid}`);
      const founderRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);

      const piiRes = await runWithContentionRetry(() =>
        this.db.runTransaction<
          | { ok: true; record: AccountDeletionRequestRecord }
          | { ok: false; code: string }
        >(async (tx) => {
          const [freshReqSnap, freshUserSnap, freshPrivateSnap, adminSnap, founderSnap] =
            await Promise.all([
              tx.get(reqRef),
              tx.get(userRef),
              tx.get(privateRef),
              tx.get(adminRef),
              tx.get(founderRef),
            ]);

          if (!freshReqSnap.exists || !freshReqSnap.data()) {
            return { ok: false, code: 'REQUEST_NOT_FOUND' };
          }
          const rd = freshReqSnap.data()!;
          if (rd.processingLeaseOwner !== workerId) {
            return { ok: false, code: 'LEASE_LOST' };
          }

          const ud = freshUserSnap.exists ? freshUserSnap.data() ?? {} : {};
          const pd = freshPrivateSnap.exists ? freshPrivateSnap.data() ?? {} : {};
          const anonymizedRef =
            (typeof rd.anonymizedRef === 'string' && rd.anonymizedRef) ||
            `anon_${shortSha256(`${uid}:${requestId}`, 16)}`;

          // Collect ONLY strictly verified user-owned storage paths BEFORE scrubbing private fields
          const candidatePaths = [
            ud.profilePhotoUrl,
            ud.avatarUrl,
            pd.profilePhotoUrl,
            pd.verificationDocUrl,
            pd.nationalIdFrontUrl,
            pd.nationalIdBackUrl,
            pd.storefrontPhotoUrl,
          ];
          const existingPending = new Set<string>(parseStringArray(rd.pendingStorageObjectPaths));
          for (const candidate of candidatePaths) {
            const verified = normalizeVerifiedUserOwnedObjectPath(uid, candidate);
            if (verified) {
              existingPending.add(verified);
            }
          }
          const pendingStorageObjectPaths = Array.from(existingPending);

          // Scrub mutable personal data in users/{uid} while preserving immutable reference keys
          const scrubbedUser: Record<string, unknown> = {
            uid,
            displayName: 'Deleted Account',
            role: ud.role === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER',
            accountStatus: 'DELETION_PROCESSING',
            isAvailable: false,
            profilePhotoUrl: null,
            avatarUrl: null,
            lat: null,
            lng: null,
            geohash5: null,
            geohash6: null,
            deviceTokens: [],
            preferences: null,
            kycRejectionReason: null,
            kycDelayReason: null,
            scheduledDeletionAt: null,
            anonymizedRef,
            activeDeletionRequestId: requestId,
            createdAt: ud.createdAt ?? nowTs,
            updatedAt: nowTs,
          };
          tx.set(userRef, scrubbedUser);

          // Scrub mutable PII in users/{uid}/private/info
          const scrubbedPrivate: Record<string, unknown> = {
            uid,
            email: '',
            phone: '',
            baseAddress: '',
            workRegionIds: [],
            secondaryCategoryIds: [],
            nationalIdFrontUrl: '',
            nationalIdBackUrl: '',
            storefrontPhotoUrl: null,
            profilePhotoUrl: null,
            verificationDocUrl: null,
            suspensionReasonVisible: null,
            suspensionNoteInternal: null,
            deviceTokens: [],
            customerEnabled: false,
            providerEnabled: false,
            anonymizedRef,
            updatedAt: nowTs,
          };
          tx.set(privateRef, scrubbedPrivate);

          // Revoke any active non-Founder admin role assignment while preserving audit history
          const isActiveFounder =
            founderSnap.exists &&
            founderSnap.data()?.status === 'ACTIVE' &&
            String(founderSnap.data()?.ownerUid ?? '') === uid;
          if (!isActiveFounder && adminSnap.exists && adminSnap.data()?.status === 'ACTIVE') {
            tx.set(adminRef, {
              ...adminSnap.data()!,
              status: 'REVOKED',
              revokedBy: workerId,
              revokedAt: nowTs,
              revokeReason: 'ACCOUNT_DELETED',
              updatedAt: nowTs,
            });
          }

          const nextSteps = {
            ...parseStepsCompleted(rd.stepsCompleted),
            personalDataCleanup: true,
          };
          const updatedDoc: Record<string, unknown> = {
            ...rd,
            anonymizedRef,
            pendingStorageObjectPaths,
            stepsCompleted: nextSteps,
            updatedAt: nowTs,
          };
          tx.set(reqRef, updatedDoc);
          return { ok: true, record: serializeDeletionRequest(requestId, updatedDoc, nowIso) };
        })
      );

      if (!piiRes.value.ok) {
        return { outcome: 'SKIPPED', reason: piiRes.value.code };
      }
      currentReq = piiRes.value.record;
    }

    // -------------------------------------------------------------------------
    // STEP 5: Storage Cleanup (Verified owned personal files only, resumable & idempotent)
    // -------------------------------------------------------------------------
    if (!currentReq.stepsCompleted.storageCleanup) {
      const alreadyDeleted = new Set<string>(currentReq.deletedStorageObjectPaths);
      const pending = currentReq.pendingStorageObjectPaths.filter((p) => !alreadyDeleted.has(p));

      try {
        for (const rawPath of pending) {
          const verifiedPath = normalizeVerifiedUserOwnedObjectPath(uid, rawPath);
          if (!verifiedPath) {
            continue;
          }
          await this.storageClient.deleteOwnedObject({ uid, objectPath: verifiedPath });
          alreadyDeleted.add(verifiedPath);
        }

        const deletedList = Array.from(alreadyDeleted);
        const nextSteps: AccountDeletionStepsCompleted = {
          ...currentReq.stepsCompleted,
          storageCleanup: true,
        };
        await reqRef.set(
          {
            deletedStorageObjectPaths: deletedList,
            stepsCompleted: nextSteps,
            lastError: null,
            failedStep: null,
            updatedAt: nowTs,
          },
          { merge: true }
        );
        currentReq = {
          ...currentReq,
          deletedStorageObjectPaths: deletedList,
          stepsCompleted: nextSteps,
          lastError: null,
          failedStep: null,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await reqRef.set(
          {
            deletedStorageObjectPaths: Array.from(alreadyDeleted),
            updatedAt: nowTs,
          },
          { merge: true }
        );
        const blockedRecord = await transitionToBlocked({
          blockers: [
            {
              code: 'STORAGE_CLEANUP_RETRY_PENDING',
              category: 'TECHNICAL_RETRYABLE',
              messageEn:
                'Temporary storage cleanup retry scheduled. Account deletion will resume automatically.',
              messageAr:
                'تمت جدولة إعادة محاولة مؤقتة لتنظيف الملفات الشخصية؛ وسيستكمل حذف الحساب تلقائياً.',
              actionRequiredEn: 'No action required. The maintenance worker will retry automatically.',
              actionRequiredAr: 'لا يلزم أي إجراء منك؛ سيعيد النظام المحاولة تلقائياً.',
            },
          ],
          lastError: msg.slice(0, 300),
          failedStep: 'storageCleanup',
          isTechnicalRetry: true,
        });
        return { outcome: 'RETRYABLE_FAILURE', request: blockedRecord, reason: 'STORAGE_CLEANUP_FAILED' };
      }
    }

    // -------------------------------------------------------------------------
    // STEP 6: Firebase Authentication Deletion (idempotent; treats user-not-found as done)
    // -------------------------------------------------------------------------
    if (!currentReq.stepsCompleted.firebaseAuthCleanup) {
      try {
        await this.authClient.deleteUser(uid);
        const nextSteps: AccountDeletionStepsCompleted = {
          ...currentReq.stepsCompleted,
          firebaseAuthCleanup: true,
        };
        await reqRef.set(
          {
            stepsCompleted: nextSteps,
            lastError: null,
            failedStep: null,
            updatedAt: nowTs,
          },
          { merge: true }
        );
        currentReq = {
          ...currentReq,
          stepsCompleted: nextSteps,
          lastError: null,
          failedStep: null,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const blockedRecord = await transitionToBlocked({
          blockers: [
            {
              code: 'AUTH_CLEANUP_RETRY_PENDING',
              category: 'TECHNICAL_RETRYABLE',
              messageEn:
                'Temporary authentication cleanup retry scheduled. Account deletion will resume automatically.',
              messageAr:
                'تمت جدولة إعادة محاولة مؤقتة لإغلاق بيانات المصادقة؛ وسيستكمل حذف الحساب تلقائياً.',
              actionRequiredEn: 'No action required. The maintenance worker will retry automatically.',
              actionRequiredAr: 'لا يلزم أي إجراء منك؛ سيعيد النظام المحاولة تلقائياً.',
            },
          ],
          lastError: msg.slice(0, 300),
          failedStep: 'firebaseAuthCleanup',
          isTechnicalRetry: true,
        });
        return { outcome: 'RETRYABLE_FAILURE', request: blockedRecord, reason: 'AUTH_CLEANUP_FAILED' };
      }
    }

    // -------------------------------------------------------------------------
    // STEP 7: Finalization (Only after all mandatory checkpoints succeeded)
    // -------------------------------------------------------------------------
    const finalRes = await runWithContentionRetry(() =>
      this.db.runTransaction<
        | { ok: true; record: AccountDeletionRequestRecord }
        | { ok: false; reason: string }
      >(async (tx) => {
        const freshReqSnap = await tx.get(reqRef);
        if (!freshReqSnap.exists || !freshReqSnap.data()) {
          return { ok: false, reason: 'REQUEST_NOT_FOUND' };
        }
        const rd = freshReqSnap.data()!;
        const steps = parseStepsCompleted(rd.stepsCompleted);
        if (
          !steps.financialClosure ||
          !steps.personalDataCleanup ||
          !steps.storageCleanup ||
          !steps.firebaseAuthCleanup
        ) {
          return { ok: false, reason: 'INCOMPLETE_CHECKPOINTS' };
        }

        const finalizedSteps: AccountDeletionStepsCompleted = {
          ...steps,
          finalized: true,
        };
        const finalizedDoc: Record<string, unknown> = {
          ...rd,
          status: 'DELETED',
          processedAt: nowTs,
          processingLeaseOwner: null,
          processingLeaseExpiresAt: null,
          blockReasons: [],
          nextRetryAt: null,
          lastError: null,
          failedStep: null,
          stepsCompleted: finalizedSteps,
          updatedAt: nowTs,
        };

        tx.set(reqRef, finalizedDoc);
        tx.set(
          userRef,
          {
            accountStatus: 'DELETED',
            isAvailable: false,
            deletedAt: nowTs,
            activeDeletionRequestId: null,
            scheduledDeletionAt: null,
            updatedAt: nowTs,
          },
          { merge: true }
        );

        const auditId = `aud_deldone_${shortSha256(`${requestId}:deleted`, 20)}`;
        tx.set(this.db.doc(`audit_logs/${auditId}`), {
          id: auditId,
          actorId: workerId,
          action: 'ACCOUNT_DELETION_COMPLETED',
          targetType: 'ACCOUNT_DELETION',
          targetId: uid,
          summary: `Account deletion completed for ${uid} (request=${requestId}, balanceAtExecution=${Number(rd.balanceAtExecution ?? 0)} EGP, forfeitLedger=${String(rd.forfeitLedgerEntryId ?? 'none')}, deletedFiles=${parseStringArray(rd.deletedStorageObjectPaths).length}).`,
          createdAt: nowTs,
        });

        return { ok: true, record: serializeDeletionRequest(requestId, finalizedDoc, nowIso) };
      })
    );

    if (!finalRes.value.ok) {
      return { outcome: 'SKIPPED', reason: finalRes.value.reason };
    }

    return { outcome: 'COMPLETED', request: finalRes.value.record };
  }

  /**
   * Processes due PENDING_DELETION, retry-eligible DELETION_BLOCKED, and stale-lease
   * DELETION_PROCESSING requests inside the existing scheduled maintenance sweep.
   */
  async processDueDeletions(params: {
    workerId: string;
    batchLimit?: number;
    nowIso?: string;
  }): Promise<AccountDeletionSweepSummary> {
    const nowIso = this.resolveNowIso(params.nowIso);
    const nowTs = this.toTimestamp(nowIso);
    const batchLimit = Math.max(1, Math.min(100, Math.floor(Number(params.batchLimit ?? 25))));

    const [duePendingSnap, dueBlockedSnap, staleProcessingSnap] = await Promise.all([
      this.db
        .collection('account_deletion_requests')
        .where('status', '==', 'PENDING_DELETION')
        .where('gracePeriodEndsAt', '<=', nowTs)
        .orderBy('gracePeriodEndsAt', 'asc')
        .orderBy('__name__', 'asc')
        .limit(batchLimit + 1)
        .get(),
      this.db
        .collection('account_deletion_requests')
        .where('status', '==', 'DELETION_BLOCKED')
        .where('nextRetryAt', '<=', nowTs)
        .orderBy('nextRetryAt', 'asc')
        .orderBy('__name__', 'asc')
        .limit(batchLimit + 1)
        .get(),
      this.db
        .collection('account_deletion_requests')
        .where('status', '==', 'DELETION_PROCESSING')
        .where('processingLeaseExpiresAt', '<=', nowTs)
        .orderBy('processingLeaseExpiresAt', 'asc')
        .orderBy('__name__', 'asc')
        .limit(batchLimit + 1)
        .get(),
    ]);

    const candidateIds: Array<{ id: string; isRetry: boolean }> = [];
    const seen = new Set<string>();
    const enqueue = (docs: FirestoreDocSnapshotLike[], isRetry: boolean) => {
      for (const doc of docs) {
        if (seen.has(doc.id)) continue;
        seen.add(doc.id);
        candidateIds.push({ id: doc.id, isRetry });
      }
    };

    enqueue(staleProcessingSnap.docs.slice(0, batchLimit), true);
    enqueue(duePendingSnap.docs.slice(0, batchLimit), false);
    enqueue(dueBlockedSnap.docs.slice(0, batchLimit), true);

    const hasMoreDeletions =
      duePendingSnap.docs.length > batchLimit ||
      dueBlockedSnap.docs.length > batchLimit ||
      staleProcessingSnap.docs.length > batchLimit ||
      candidateIds.length > batchLimit;

    const page = candidateIds.slice(0, batchLimit);
    let processedDeletionsCount = 0;
    let completedDeletionsCount = 0;
    let blockedDeletionsCount = 0;
    let retriedDeletionsCount = 0;
    let failedDeletionsCount = 0;
    let skippedDeletionsCount = 0;

    for (const item of page) {
      const outcome = await this.executeDeletionRequest({
        requestId: item.id,
        workerId: params.workerId,
        nowIso,
      });
      if (outcome.outcome === 'SKIPPED') {
        skippedDeletionsCount += 1;
        continue;
      }
      processedDeletionsCount += 1;
      if (item.isRetry) retriedDeletionsCount += 1;
      if (outcome.outcome === 'COMPLETED') {
        completedDeletionsCount += 1;
      } else if (outcome.outcome === 'BLOCKED') {
        blockedDeletionsCount += 1;
      } else if (outcome.outcome === 'RETRYABLE_FAILURE') {
        failedDeletionsCount += 1;
      }
    }

    return {
      processedDeletionsCount,
      completedDeletionsCount,
      blockedDeletionsCount,
      retriedDeletionsCount,
      failedDeletionsCount,
      skippedDeletionsCount,
      hasMoreDeletions,
    };
  }
}

// ============================================================================
// Express Router: `/api/account/deletion/*`
// ============================================================================

interface AuthenticatedDeletionRequest extends Request {
  resolvedActor?: AdminActorIdentity | null;
}

export type AccountDeletionActorResolver = (
  req: Request
) => Promise<AdminActorIdentity | null> | AdminActorIdentity | null;

export function createAccountDeletionRouter(
  service: FirestoreAccountDeletionService,
  options: {
    resolveActor: AccountDeletionActorResolver;
  }
): express.Router {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  router.use(async (req: AuthenticatedDeletionRequest, res: Response, next: NextFunction) => {
    try {
      const actor = await options.resolveActor(req);
      if (!actor || !actor.uid) {
        res.status(401).json({
          ok: false,
          code: 'UNAUTHENTICATED',
          messageEn: 'Authentication is required.',
          messageAr: 'يجب تسجيل الدخول أولاً.',
        });
        return;
      }
      req.resolvedActor = {
        uid: actor.uid,
        email: actor.email,
        displayName: actor.displayName,
        emailVerified: Boolean(actor.emailVerified),
        authTime: actor.authTime,
      };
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

  const asyncRoute =
    (handler: (req: AuthenticatedDeletionRequest, res: Response) => Promise<void>) =>
    (req: AuthenticatedDeletionRequest, res: Response, next: NextFunction) => {
      void handler(req, res).catch(next);
    };

  const sendResult = <T>(res: Response, result: AccountDeletionServiceResult<T>) => {
    if (!result.ok) {
      res.status(result.httpStatus).json({
        ok: false,
        code: result.code,
        messageEn: result.messageEn,
        messageAr: result.messageAr,
        ...(result.details ? { details: result.details } : {}),
      });
      return;
    }
    res.status(result.httpStatus).json({ ok: true, data: result.data });
  };

  router.get(
    '/deletion/status',
    asyncRoute(async (req, res) => {
      const result = await service.getDeletionStatus({
        actor: req.resolvedActor,
      });
      sendResult(res, result);
    })
  );

  router.post(
    '/deletion/request',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const idempotencyKey =
        typeof req.headers['x-idempotency-key'] === 'string'
          ? req.headers['x-idempotency-key']
          : typeof body.idempotencyKey === 'string'
            ? body.idempotencyKey
            : undefined;
      const result = await service.requestAccountDeletion({
        actor: req.resolvedActor,
        confirmationPhrase: body.confirmationPhrase,
        acknowledgeForfeiture: body.acknowledgeForfeiture,
        idempotencyKey,
      });
      sendResult(res, result);
    })
  );

  router.post(
    '/deletion/cancel',
    asyncRoute(async (req, res) => {
      const result = await service.cancelAccountDeletion({
        actor: req.resolvedActor,
      });
      sendResult(res, result);
    })
  );

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const classified = classifyFirestoreError(err);
    res.status(classified.httpStatus).json({
      ok: false,
      code: classified.code,
      messageEn: classified.messageEn,
      messageAr: 'خدمة حذف الحساب غير متاحة مؤقتاً. يرجى المحاولة مرة أخرى.',
    });
  });

  return router;
}
