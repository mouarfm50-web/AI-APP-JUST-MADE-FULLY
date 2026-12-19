/**
 * Durable Transactional Firestore Adapter for Full-Admin Financial, Commercial,
 * Account Control, Payment Config, and Maintenance Operations.
 *
 * Replaces the legacy process-local in-memory admin mutations in
 * `ProfileReviewAdminService` with authoritative Firestore `runTransaction()`
 * operations featuring:
 * - Transaction-time RBAC re-verification from `/admins/{uid}` + Founder bootstrap check
 * - Integer minor-unit (piastres) arithmetic for all wallet & ledger calculations
 * - Deterministic idempotency keys with SHA-256 payload conflict detection (`409`)
 * - Strict balance solvency (`bookBalance === reservedBalance + availableBalance >= 0`)
 * - Immutable `/audit_logs/{auditId}` records written atomically with every mutation
 * - Bounded, index-aligned maintenance queries (reusing verified composite indexes #9 & #13)
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  ADMIN_REPLY_MAX,
  ADMIN_REPLY_MIN,
  buildAccountStatusAdminMessage,
  buildCategoryDecisionAdminMessage,
  buildComplaintReplyAdminMessage,
  buildReclassificationAdminMessage,
} from '../domain/adminMessages.ts';
import {
  type AdminActorIdentity,
  type AdminPermission,
} from '../domain/profileReview.ts';
import type {
  AccountStatus,
  ActivityType,
  AdminMessageRecord,
  AdminRole,
  CategoryChangeRequest,
  CategoryReferenceReport,
  ComplaintCategory,
  ComplaintRecord,
  ComplaintStatus,
  ComplaintUserRoleContext,
  FeeResolverScope,
  FeeSide,
  JobActivityType,
  PromotionAudience,
  ProviderReclassificationRequest,
  ProviderType,
  ServiceCategory,
} from '../domain/types.ts';
import {
  countOperationalCategoryBlockers,
  generateUniqueCategoryId,
  isProviderModeCompatibleWithCategory,
  normalizeCategoryNotice,
  requiresStorefrontForProviderType,
  slugifyCategoryName,
} from '../domain/categories.ts';
import { createInitialMarketplaceState } from '../domain/seed.ts';
import {
  WALKING_DELIVERY_COPY,
  WALKING_DELIVERY_SETTINGS_DOC_PATH,
  isWalkingDeliveryCategory,
  normalizeWalkingDeliverySettings,
  validateWalkingDeliverySettingsPatch,
  type WalkingDeliverySettings,
} from '../domain/walkingDelivery.ts';
import {
  DEFAULT_PROVIDER_SHARD_COUNT,
  applyCounterShardDelta,
  pickShardId,
  runWithContentionRetry,
  type ProviderCounterShard,
} from '../lib/shardedCounters.ts';
import {
  getPublicPaymobConfigStatus,
  type PublicPaymobConfigStatus,
} from './paymob.ts';
import type {
  FirestoreDocRefLike,
  FirestoreDocSnapshotLike,
  FirestoreTimestampFactory,
} from './firestorePaymobAdapter.ts';
import type {
  FirestoreQueryLike,
  ProfileReviewFirestoreClient,
  ProfileReviewTransactionLike,
} from './firestoreProfileReviewAdapter.ts';
import {
  FOUNDER_OWNERSHIP_DOC_PATH,
  resolveAuthoritativeAdminRoleFromSnapshots,
} from './firestoreFounderOwnership.ts';
import {
  extractValidWalletCents,
  fromPiastresStrict,
  releaseJobReservationStrictInTx,
  toPiastresStrict,
} from './reservationRelease.ts';
import {
  isDeletionLifecycleStatus,
  normalizeAccountStatus,
  type AccountDeletionSweepSummary,
  type FirestoreAccountDeletionService,
} from './firestoreAccountDeletionService.ts';

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_WALLET_ADJUSTMENT_EGP = 100_000;
const MAX_FEE_AMOUNT_EGP = 10_000;
const ALLOWED_ADMIN_LEDGER_TYPES = new Set([
  'TOP_UP',
  'ADMIN_ADJUSTMENT',
  'TECHNICAL_REFUND',
] as const);

export type AdminLedgerEntryType = 'TOP_UP' | 'ADMIN_ADJUSTMENT' | 'TECHNICAL_REFUND';

export type AdminOpResult<T> =
  | { ok: true; httpStatus: number; data: T }
  | {
      ok: false;
      httpStatus: number;
      code: string;
      messageEn: string;
      messageAr: string;
      details?: unknown;
    };

export interface PersistedPaymentGatewayConfig {
  cardEnabled: boolean;
  walletEnabled: boolean;
  minTopUpEgp: number;
  maxTopUpEgp: number;
  sandboxNoticeEn: string;
  sandboxNoticeAr: string;
  updatedAt: string;
  updatedBy: string;
}

export interface PersistedPlatformSettingsRecord {
  jobOpenWindowMinutes: number;
  maxOpenWindowMinutes: number;
  communicationWindowHours: number;
  minTopUpEgp: number;
  defaultCustomerFeeEgp: number;
  defaultProviderFeeEgp: number;
  defaultCommercialFeeEgp: number;
  updatedAt: string;
  updatedBy: string;
}

export interface PersistedFeeConfigRecord {
  id: string;
  side: FeeSide;
  scope: FeeResolverScope;
  categoryId: string | null;
  activityType: JobActivityType | null;
  amountEgp: number;
  updatedAt: string;
  updatedBy: string;
}

export interface AdminMaintenanceRunResult {
  runId: string;
  duplicate: boolean;
  resumed?: boolean;
  expiredJobsCount: number;
  releasedReservationsCount: number;
  reconciliationFlaggedCount: number;
  reconciliationJobIds: string[];
  expiredCreditsCount: number;
  cursorJobId?: string | null;
  cursorPromoId?: string | null;
  nextCursorJob?: string | null;
  nextCursorPromo?: string | null;
  hasMore?: boolean;
  processedDeletionsCount?: number;
  completedDeletionsCount?: number;
  blockedDeletionsCount?: number;
  retriedDeletionsCount?: number;
  failedDeletionsCount?: number;
  hasMoreDeletions?: boolean;
}

export type ShortfallRecoverySource = 'WALLET_DEBIT' | 'EXTERNAL_SETTLEMENT';
export type ReversalShortfallStatus = 'OPEN_SHORTFALL' | 'PARTIALLY_RECOVERED' | 'RECOVERED';

export interface ReconcileShortfallResult {
  paymentId: string;
  userId: string;
  recoveryId: string;
  recoverySource: ShortfallRecoverySource;
  duplicate: boolean;
  status: ReversalShortfallStatus;
  originalAmountEgp: number;
  reversedAmountEgp: number;
  recoveredAmountEgp: number;
  outstandingAmountEgp: number;
  appliedRecoveryEgp: number;
  ledgerEntryId: string | null;
  closedAt: string | null;
  walletSnapshot: {
    bookBalance: number;
    reservedBalance: number;
    availableBalance: number;
  } | null;
}

export interface PersistedPromotionRecord {
  id: string;
  targetRole: 'CUSTOMER' | 'PROVIDER';
  targetUserId: string;
  discountType: 'FREE_MATCH';
  titleAr: string;
  titleEn: string;
  note: string | null;
  grantGroupId: string | null;
  status: 'ACTIVE' | 'USED' | 'EXPIRED';
  validFrom: string;
  validTo: string;
  usedAt: string | null;
  usedOnMatchId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminAccountSummaryRecord {
  uid: string;
  displayName: string;
  email: string;
  phone: string;
  role: 'CUSTOMER' | 'PROVIDER' | 'ADMIN';
  accountStatus: AccountStatus;
  kycStatus: string;
  profileReviewStatus: string;
  suspensionReasonVisible: string | null;
  providerType?: ProviderType;
  activityType?: ActivityType;
  primaryCategoryId?: string;
  secondaryCategoryIds?: string[];
  workRegionIds?: string[];
  isAvailable?: boolean;
  wallet: {
    bookBalance: number;
    reservedBalance: number;
    availableBalance: number;
  };
  createdAt: string;
  updatedAt: string;
}

export interface AdminOverviewSummary {
  settings: PersistedPlatformSettingsRecord;
  paymentConfig: PersistedPaymentGatewayConfig;
  paymentRuntimeStatus: PublicPaymobConfigStatus;
  counts: {
    accounts: number;
    openJobs: number;
    activePromotions: number;
    openShortfalls: number;
    pendingCategoryRequests: number;
    pendingReclassifications: number;
    completedMatches: number;
    suspendedAccounts: number;
  };
}

export interface AdminAuditLogRecord {
  id: string;
  actorId: string;
  action: string;
  targetType: string;
  targetId: string;
  summary: string;
  createdAt: string;
}

export interface AdminShortfallRecord {
  paymentId: string;
  userId: string;
  status: ReversalShortfallStatus;
  originalAmountEgp: number;
  reversedAmountEgp: number;
  recoveredAmountEgp: number;
  outstandingAmountEgp: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface AdminReviewRecord {
  id: string;
  matchId: string;
  jobId: string;
  customerId: string;
  providerId: string;
  rating: number;
  comment: string;
  isHidden: boolean;
  moderationNote: string | null;
  createdAt: string;
}

export interface FirestoreAdminOperationsBackend {
  adjustWallet(params: {
    actor: AdminActorIdentity;
    userId: string;
    amountEgp: number;
    idempotencyKey: string;
    reason?: string;
    nowIso?: string;
  }): Promise<
    AdminOpResult<{
      ledgerEntryId: string;
      duplicate: boolean;
      bookBalance: number;
      reservedBalance: number;
      availableBalance: number;
    }>
  >;

  createLedgerEntry(params: {
    actor: AdminActorIdentity;
    userId: string;
    amountEgp: number;
    entryType?: AdminLedgerEntryType;
    idempotencyKey: string;
    note?: string;
    nowIso?: string;
  }): Promise<
    AdminOpResult<{
      ledgerEntryId: string;
      entryType: AdminLedgerEntryType;
      duplicate: boolean;
      bookBalance: number;
      reservedBalance: number;
      availableBalance: number;
    }>
  >;

  updateFeeConfig(params: {
    actor: AdminActorIdentity;
    side: FeeSide;
    scope: FeeResolverScope;
    categoryId: string | null;
    activityType: JobActivityType | null;
    amountEgp: number;
    nowIso?: string;
  }): Promise<AdminOpResult<{ updated: boolean; feeConfig: PersistedFeeConfigRecord }>>;

  deleteFeeConfig(params: {
    actor: AdminActorIdentity;
    feeId: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ deleted: boolean; feeId: string }>>;

  resetFeeExceptions(params: {
    actor: AdminActorIdentity;
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
    defaultCommercialFeeEgp?: number;
    nowIso?: string;
  }): Promise<
    AdminOpResult<{
      resetCount: number;
      settings: PersistedPlatformSettingsRecord;
      feeConfigs: PersistedFeeConfigRecord[];
    }>
  >;

  updatePlatformSettings(params: {
    actor: AdminActorIdentity;
    jobOpenWindowMinutes?: number;
    maxOpenWindowMinutes?: number;
    communicationWindowHours?: number;
    minTopUpEgp?: number;
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
    defaultCommercialFeeEgp?: number;
    nowIso?: string;
  }): Promise<AdminOpResult<{ updated: boolean; settings: PersistedPlatformSettingsRecord }>>;

  getWalkingDeliverySettings(params: {
    actor: AdminActorIdentity;
  }): Promise<AdminOpResult<{ settings: WalkingDeliverySettings }>>;

  updateWalkingDeliverySettings(params: {
    actor: AdminActorIdentity;
    patch?: Record<string, unknown>;
    nowIso?: string;
  }): Promise<AdminOpResult<{ updated: boolean; settings: WalkingDeliverySettings }>>;

  getPaymentConfig(params: {
    actor: AdminActorIdentity;
  }): Promise<
    AdminOpResult<{
      config: PersistedPaymentGatewayConfig;
      runtimeStatus: PublicPaymobConfigStatus;
    }>
  >;

  updatePaymentConfig(params: {
    actor: AdminActorIdentity;
    patch?: Record<string, unknown>;
    nowIso?: string;
  }): Promise<
    AdminOpResult<{
      allowed: boolean;
      config: PersistedPaymentGatewayConfig;
      runtimeStatus: PublicPaymobConfigStatus;
    }>
  >;

  runMaintenance(params: {
    actor: AdminActorIdentity;
    idempotencyKey?: string;
    batchLimit?: number;
    cursorJobId?: string;
    cursorPromoId?: string;
    cursorJob?: string;
    cursorPromo?: string;
    nowIso?: string;
  }): Promise<AdminOpResult<AdminMaintenanceRunResult>>;

  runScheduledMaintenance(params: {
    schedulerEmail: string;
    schedulerSub?: string;
    idempotencyKey?: string;
    batchLimit?: number;
    cursorJobId?: string;
    cursorPromoId?: string;
    cursorJob?: string;
    cursorPromo?: string;
    nowIso?: string;
  }): Promise<AdminOpResult<AdminMaintenanceRunResult>>;

  updateAccountStatus(params: {
    actor: AdminActorIdentity;
    userId: string;
    targetRole: 'CUSTOMER' | 'PROVIDER';
    nextStatus: AccountStatus;
    visibleReason: string;
    internalNote: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ status: AccountStatus; userId: string }>>;

  reconcileReversalShortfall(params: {
    actor: AdminActorIdentity;
    paymentId: string;
    recoveryAmountEgp: number;
    recoverySource: ShortfallRecoverySource;
    idempotencyKey: string;
    note?: string;
    nowIso?: string;
  }): Promise<AdminOpResult<ReconcileShortfallResult>>;

  grantPromotion(params: {
    actor: AdminActorIdentity;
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
    AdminOpResult<{
      duplicate: boolean;
      grantGroupId: string;
      grantedCount: number;
      promotions: PersistedPromotionRecord[];
      promotion: PersistedPromotionRecord;
    }>
  >;

  getOverview(params: {
    actor: AdminActorIdentity;
    nowIso?: string;
  }): Promise<AdminOpResult<AdminOverviewSummary>>;

  listAccounts(params: {
    actor: AdminActorIdentity;
    role?: string;
    status?: string;
    search?: string;
    limit?: number;
    cursor?: string;
  }): Promise<
    AdminOpResult<{
      accounts: AdminAccountSummaryRecord[];
      nextCursor?: string | null;
      hasMore?: boolean;
    }>
  >;

  listFeeConfigs(params: {
    actor: AdminActorIdentity;
  }): Promise<AdminOpResult<{ feeConfigs: PersistedFeeConfigRecord[] }>>;

  listAuditLogs(params: {
    actor: AdminActorIdentity;
    limit?: number;
  }): Promise<AdminOpResult<{ auditLogs: AdminAuditLogRecord[] }>>;

  listPromotions(params: {
    actor: AdminActorIdentity;
    targetUserId?: string;
    status?: string;
    limit?: number;
  }): Promise<AdminOpResult<{ promotions: PersistedPromotionRecord[] }>>;

  listShortfalls(params: {
    actor: AdminActorIdentity;
    limit?: number;
  }): Promise<AdminOpResult<{ shortfalls: AdminShortfallRecord[] }>>;

  listCategories(params: {
    actor: AdminActorIdentity;
  }): Promise<AdminOpResult<{ categories: ServiceCategory[] }>>;

  listCategoryRequests(params: {
    actor: AdminActorIdentity;
    limit?: number;
  }): Promise<AdminOpResult<{ requests: CategoryChangeRequest[] }>>;

  listReclassificationRequests(params: {
    actor: AdminActorIdentity;
    limit?: number;
  }): Promise<AdminOpResult<{ requests: ProviderReclassificationRequest[] }>>;

  listReviews(params: {
    actor: AdminActorIdentity;
    limit?: number;
  }): Promise<AdminOpResult<{ reviews: AdminReviewRecord[] }>>;

  createCategory(params: {
    actor: AdminActorIdentity;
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
  }): Promise<AdminOpResult<{ category: ServiceCategory }>>;

  updateCategoryConfig(params: {
    actor: AdminActorIdentity;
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
  }): Promise<AdminOpResult<{ category: ServiceCategory }>>;

  inspectCategoryReferences(params: {
    actor: AdminActorIdentity;
    categoryId: string;
  }): Promise<AdminOpResult<{ categoryId: string; references: CategoryReferenceReport }>>;

  deleteOrDeactivateCategory(params: {
    actor: AdminActorIdentity;
    categoryId: string;
    mode?: 'DELETE' | 'DEACTIVATE';
    nowIso?: string;
  }): Promise<
    AdminOpResult<{
      action: 'DELETED' | 'DEACTIVATED';
      categoryId: string;
      category?: ServiceCategory;
      references: CategoryReferenceReport;
    }>
  >;

  reactivateCategory(params: {
    actor: AdminActorIdentity;
    categoryId: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ category: ServiceCategory }>>;

  decideCategoryRequest(params: {
    actor: AdminActorIdentity;
    requestId: string;
    approve: boolean;
    adminNote?: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ request: CategoryChangeRequest }>>;

  initiateReclassification(params: {
    actor: AdminActorIdentity;
    providerId: string;
    targetProviderType: ProviderType;
    targetActivityType: ActivityType;
    reason: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ request: ProviderReclassificationRequest }>>;

  decideReclassification(params: {
    actor: AdminActorIdentity;
    requestId: string;
    approve: boolean;
    adminNote?: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ request: ProviderReclassificationRequest }>>;

  toggleReviewVisibility(params: {
    actor: AdminActorIdentity;
    reviewId: string;
    hide: boolean;
    moderationNote?: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ review: AdminReviewRecord }>>;

  listComplaints(params: {
    actor: AdminActorIdentity;
    status?: ComplaintStatus | 'ALL';
    limit?: number;
  }): Promise<
    AdminOpResult<{
      complaints: ComplaintRecord[];
      openCount: number;
      totalCount: number;
    }>
  >;

  replyComplaint(params: {
    actor: AdminActorIdentity;
    complaintId: string;
    reply?: string;
    status?: Exclude<ComplaintStatus, 'OPEN'>;
    nowIso?: string;
  }): Promise<
    AdminOpResult<{
      complaint: ComplaintRecord;
      createdAdminMessage: AdminMessageRecord | null;
    }>
  >;

  setAccountDeletionService(service: FirestoreAccountDeletionService): void;
}

function normalizeEmail(email: string | undefined | null): string {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function toCents(egp: number): number {
  return Math.round(egp * 100);
}

function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

function shortSha256(input: string, len = 24): string {
  return createHash('sha256').update(input).digest('hex').slice(0, len);
}

function clampString(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function toIsoString(val: unknown, fallbackIso: string): string {
  if (typeof val === 'string' && val.trim()) return val;
  if (val instanceof Date) return val.toISOString();
  if (
    typeof val === 'object' &&
    val !== null &&
    'toDate' in val &&
    typeof (val as { toDate: unknown }).toDate === 'function'
  ) {
    try {
      return (val as { toDate: () => Date }).toDate().toISOString();
    } catch {
      return fallbackIso;
    }
  }
  return fallbackIso;
}

function isValidAdminRole(role: unknown): role is AdminRole {
  return role === 'SUPER_ADMIN' || role === 'ADMIN' || role === 'PROFILE_REVIEW_ADMIN';
}

function buildFeeConfigDocId(params: {
  side: FeeSide;
  scope: FeeResolverScope;
  categoryId: string | null;
  activityType: JobActivityType | null;
}): string {
  const parts = [
    'fee',
    params.side.toLowerCase(),
    params.scope.toLowerCase(),
    params.categoryId ? params.categoryId.trim() : 'all',
    params.activityType ? params.activityType.toLowerCase() : 'all',
  ];
  const raw = parts.join('_').replace(/[^a-zA-Z0-9_-]/g, '_');
  return raw.slice(0, 120);
}

const CATEGORY_DELETION_LOCK_TTL_MS = 30_000;
const CATEGORY_SCAN_PAGE_SIZE = 250;

function isCategoryDeletionLocked(
  lockSnap: FirestoreDocSnapshotLike | null | undefined,
  nowMs = Date.now()
): boolean {
  if (!lockSnap || !lockSnap.exists) return false;
  const data = lockSnap.data();
  if (!data || data.status !== 'DELETING') return false;
  const expiresAtEpochMs = Number(data.expiresAtEpochMs ?? 0);
  return Number.isFinite(expiresAtEpochMs) && expiresAtEpochMs > nowMs;
}

async function paginateAllCollectionDocs(
  buildBaseQuery: () => FirestoreQueryLike,
  pageSize = CATEGORY_SCAN_PAGE_SIZE
): Promise<FirestoreDocSnapshotLike[]> {
  const allDocs: FirestoreDocSnapshotLike[] = [];
  let cursorDocId: string | null = null;

  while (true) {
    let query = buildBaseQuery();
    if (typeof query.orderBy === 'function') {
      query = query.orderBy('__name__', 'asc');
    }
    if (cursorDocId !== null) {
      if (typeof query.startAfter !== 'function') {
        throw new Error('Pagination requires startAfter support on Firestore query.');
      }
      query = query.startAfter(cursorDocId);
    }
    if (typeof query.limit === 'function') {
      query = query.limit(pageSize);
    }
    const snap = await query.get();
    const docs = snap.docs ?? [];
    if (docs.length === 0) break;

    allDocs.push(...docs);
    const lastId = docs[docs.length - 1]?.id;
    if (docs.length < pageSize) {
      break;
    }
    if (!lastId || lastId === cursorDocId || typeof query.startAfter !== 'function') {
      throw new Error('Incomplete category reference scan: pagination cursor cannot advance.');
    }
    cursorDocId = lastId;
  }

  return allDocs;
}

async function countQueryDocs(buildQuery: () => FirestoreQueryLike): Promise<number> {
  const base = buildQuery();
  const maybeAgg = base as FirestoreQueryLike & {
    count?: () => { get: () => Promise<{ data?: () => { count?: number } }> };
  };
  if (typeof maybeAgg.count === 'function') {
    const aggSnap = await maybeAgg.count().get();
    const rawCount = aggSnap?.data?.()?.count;
    if (typeof rawCount === 'number' && Number.isFinite(rawCount)) {
      return Math.max(0, Math.round(rawCount));
    }
  }
  const docs = await paginateAllCollectionDocs(buildQuery);
  return docs.length;
}

async function readDocSnapshotsChunked(
  db: ProfileReviewFirestoreClient,
  refs: ReadonlyArray<FirestoreDocRefLike>,
  chunkSize = 100
): Promise<FirestoreDocSnapshotLike[]> {
  if (refs.length === 0) return [];
  const results: FirestoreDocSnapshotLike[] = [];
  for (let i = 0; i < refs.length; i += chunkSize) {
    const chunk = refs.slice(i, i + chunkSize);
    if (typeof db.getAll === 'function') {
      const snaps = await db.getAll(...chunk);
      results.push(...snaps);
    } else {
      const snaps = await Promise.all(chunk.map((ref) => ref.get()));
      results.push(...snaps);
    }
  }
  return results;
}

const DEFAULT_MIN_TOPUP_EGP = 5;
const DEFAULT_MAX_TOPUP_EGP = 50_000;

const DEFAULT_PLATFORM_SETTINGS: Omit<PersistedPlatformSettingsRecord, 'updatedAt' | 'updatedBy'> = {
  jobOpenWindowMinutes: 15,
  maxOpenWindowMinutes: 1440,
  communicationWindowHours: 24,
  minTopUpEgp: DEFAULT_MIN_TOPUP_EGP,
  defaultCustomerFeeEgp: 20,
  defaultProviderFeeEgp: 20,
  defaultCommercialFeeEgp: 25,
};

const DEFAULT_PAYMENT_GATEWAY_CONFIG: Omit<
  PersistedPaymentGatewayConfig,
  'updatedAt' | 'updatedBy'
> = {
  cardEnabled: true,
  walletEnabled: false,
  minTopUpEgp: DEFAULT_MIN_TOPUP_EGP,
  maxTopUpEgp: DEFAULT_MAX_TOPUP_EGP,
  sandboxNoticeEn: 'Online card top-ups are processed via Paymob Egypt.',
  sandboxNoticeAr: 'تتم معالجة شحن المحفظة بالبطاقات عبر Paymob مصر.',
};

const FORBIDDEN_SECRET_KEYS = new Set([
  'secretkey',
  'hmacsecret',
  'apikey',
  'paymob_secret_key',
  'paymob_hmac_secret',
  'paymob_public_key',
  'privatekey',
  'token',
  'password',
]);

export interface AdminAuthRevocationClient {
  revokeRefreshTokens(uid: string): Promise<unknown>;
}

export class FirestoreAdminOperationsAdapter implements FirestoreAdminOperationsBackend {
  private readonly db: ProfileReviewFirestoreClient;
  private readonly toTimestamp: FirestoreTimestampFactory;
  private readonly envSource: () => Record<string, string | undefined>;
  private accountDeletionService?: FirestoreAccountDeletionService;
  private authClient?: AdminAuthRevocationClient;

  constructor(options: {
    db: ProfileReviewFirestoreClient;
    toTimestamp?: FirestoreTimestampFactory;
    envSource?: () => Record<string, string | undefined>;
    accountDeletionService?: FirestoreAccountDeletionService;
    authClient?: AdminAuthRevocationClient;
  }) {
    this.db = options.db;
    this.toTimestamp = options.toTimestamp ?? ((iso) => new Date(iso));
    this.envSource = options.envSource ?? (() => process.env);
    this.accountDeletionService = options.accountDeletionService;
    this.authClient = options.authClient;
  }

  setAccountDeletionService(service: FirestoreAccountDeletionService): void {
    this.accountDeletionService = service;
  }

  setAuthClient(client: AdminAuthRevocationClient): void {
    this.authClient = client;
  }

  /**
   * Re-verifies admin identity and permission inside the same Firestore transaction
   * so revoked/downgraded admins cannot execute mutations during a race.
   */
  private async verifyActorInTx(
    tx: ProfileReviewTransactionLike,
    actor: AdminActorIdentity,
    requiredPermission: AdminPermission
  ): Promise<
    | { ok: true; actorId: string; role: AdminRole; email: string; isFounder: boolean; founderUid: string | null }
    | { ok: false; httpStatus: number; code: string; messageEn: string; messageAr: string }
  > {
    if (!actor || !actor.uid || !VALID_ID_REGEX.test(actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required for administrative actions.',
        messageAr: 'يجب تسجيل الدخول لتنفيذ الإجراءات الإدارية.',
      };
    }

    const email = normalizeEmail(actor.email);
    const ownershipRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);
    const adminRef = this.db.doc(`admins/${actor.uid}`);
    const userRef = this.db.doc(`users/${actor.uid}`);
    const [ownershipSnap, adminSnap, userSnap] = await Promise.all([
      tx.get(ownershipRef),
      tx.get(adminRef),
      tx.get(userRef),
    ]);

    const authz = resolveAuthoritativeAdminRoleFromSnapshots({
      actor,
      ownershipSnap,
      actorAdminSnap: adminSnap,
      actorUserSnap: userSnap,
      requiredPermission,
    });
    if (!authz.ok) {
      return authz;
    }

    return {
      ok: true,
      actorId: actor.uid,
      role: authz.data.role,
      email,
      isFounder: authz.data.isFounder,
      founderUid: authz.data.founderUid,
    };
  }

  // ---------------------------------------------------------------------------
  // 1 & 2. Atomic Wallet Adjustment & Explicit Ledger Entry
  // ---------------------------------------------------------------------------

  async adjustWallet(params: {
    actor: AdminActorIdentity;
    userId: string;
    amountEgp: number;
    idempotencyKey: string;
    reason?: string;
    nowIso?: string;
  }): Promise<
    AdminOpResult<{
      ledgerEntryId: string;
      duplicate: boolean;
      bookBalance: number;
      reservedBalance: number;
      availableBalance: number;
    }>
  > {
    const res = await this.executeWalletLedgerTx({
      actor: params.actor,
      requiredPermission: 'wallet:manage',
      userId: params.userId,
      amountEgp: params.amountEgp,
      entryType: 'ADMIN_ADJUSTMENT',
      idempotencyKey: params.idempotencyKey,
      note:
        clampString(params.reason, 200) ||
        `Admin wallet adjustment (${params.amountEgp >= 0 ? '+' : ''}${params.amountEgp} EGP)`,
      httpSuccessStatus: 200,
      nowIso: params.nowIso,
    });
    if (!res.ok) return res;
    return {
      ok: true,
      httpStatus: 200,
      data: {
        ledgerEntryId: res.data.ledgerEntryId,
        duplicate: res.data.duplicate,
        bookBalance: res.data.bookBalance,
        reservedBalance: res.data.reservedBalance,
        availableBalance: res.data.availableBalance,
      },
    };
  }

  async createLedgerEntry(params: {
    actor: AdminActorIdentity;
    userId: string;
    amountEgp: number;
    entryType?: AdminLedgerEntryType;
    idempotencyKey: string;
    note?: string;
    nowIso?: string;
  }): Promise<
    AdminOpResult<{
      ledgerEntryId: string;
      entryType: AdminLedgerEntryType;
      duplicate: boolean;
      bookBalance: number;
      reservedBalance: number;
      availableBalance: number;
    }>
  > {
    const entryType: AdminLedgerEntryType = params.entryType ?? 'ADMIN_ADJUSTMENT';
    if (!ALLOWED_ADMIN_LEDGER_TYPES.has(entryType)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_LEDGER_ENTRY_TYPE',
        messageEn: 'Allowed admin ledger entry types are TOP_UP, ADMIN_ADJUSTMENT, TECHNICAL_REFUND.',
        messageAr: 'أنواع القيود الإدارية المسموحة هي TOP_UP و ADMIN_ADJUSTMENT و TECHNICAL_REFUND.',
      };
    }

    if (entryType === 'TOP_UP' && params.amountEgp <= 0) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_AMOUNT',
        messageEn: 'TOP_UP ledger entries must have a positive amount.',
        messageAr: 'يجب أن يكون مبلغ قيد الشحن موجباً.',
      };
    }

    return this.executeWalletLedgerTx({
      actor: params.actor,
      requiredPermission: 'ledger:manage',
      userId: params.userId,
      amountEgp: params.amountEgp,
      entryType,
      idempotencyKey: params.idempotencyKey,
      note:
        clampString(params.note, 200) ||
        `Admin ${entryType} ledger entry (${params.amountEgp >= 0 ? '+' : ''}${params.amountEgp} EGP)`,
      httpSuccessStatus: 201,
      nowIso: params.nowIso,
    });
  }

  private async executeWalletLedgerTx(params: {
    actor: AdminActorIdentity;
    requiredPermission: AdminPermission;
    userId: string;
    amountEgp: number;
    entryType: AdminLedgerEntryType;
    idempotencyKey: string;
    note: string;
    httpSuccessStatus: number;
    nowIso?: string;
  }): Promise<
    AdminOpResult<{
      ledgerEntryId: string;
      entryType: AdminLedgerEntryType;
      duplicate: boolean;
      bookBalance: number;
      reservedBalance: number;
      availableBalance: number;
    }>
  > {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const userId = clampString(params.userId, 128);
    if (!userId || !VALID_ID_REGEX.test(userId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_USER_ID',
        messageEn: 'A valid target userId is required.',
        messageAr: 'يجب إدخال معرف مستخدم صالح.',
      };
    }

    const idempotencyKey = clampString(params.idempotencyKey, 128);
    if (idempotencyKey.length < 3) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'MISSING_IDEMPOTENCY_KEY',
        messageEn: 'A non-empty idempotencyKey (min 3 characters) is mandatory for financial mutations.',
        messageAr: 'مفتاح عدم التكرار (idempotencyKey) مطلوب لجميع العمليات المالية.',
      };
    }

    const amountNum = Number(params.amountEgp);
    const amountCents = toCents(amountNum);
    if (
      !Number.isFinite(amountNum) ||
      !Number.isInteger(amountCents) ||
      amountCents === 0 ||
      Math.abs(amountNum) > MAX_WALLET_ADJUSTMENT_EGP
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_AMOUNT',
        messageEn: `Amount must be a finite non-zero EGP value within [-${MAX_WALLET_ADJUSTMENT_EGP}, +${MAX_WALLET_ADJUSTMENT_EGP}].`,
        messageAr: 'يجب أن يكون المبلغ قيمة صحيحة غير صفرية ضمن النطاق المسموح.',
      };
    }

    const normalizedAmountEgp = fromCents(amountCents);
    const ledgerEntryId = `led_adm_${shortSha256(`${userId}:${idempotencyKey}`, 28)}`;
    const auditId = `aud_admled_${shortSha256(`${userId}:${idempotencyKey}`, 24)}`;

    const userRef = this.db.doc(`users/${userId}`);
    const walletRef = this.db.doc(`wallets/${userId}`);
    const ledgerRef = this.db.doc(`wallets/${userId}/ledgers/${ledgerEntryId}`);
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          // Phase 1: All reads BEFORE writes
          const authz = await this.verifyActorInTx(tx, params.actor, params.requiredPermission);
          if (!authz.ok) return authz;

          const [userSnap, walletSnap, ledgerSnap] = await Promise.all([
            tx.get(userRef),
            tx.get(walletRef),
            tx.get(ledgerRef),
          ]);

          if (!userSnap.exists) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'TARGET_ACCOUNT_NOT_FOUND',
              messageEn: `Target user "${userId}" was not found.`,
              messageAr: 'الحساب المستهدف غير موجود.',
            };
          }

          const targetAccountStatus = normalizeAccountStatus(userSnap.data()?.accountStatus);
          if (isDeletionLifecycleStatus(targetAccountStatus)) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'ACCOUNT_DELETION_LOCKED',
              messageEn: `Wallet and ledger mutations are blocked because account "${userId}" is in deletion lifecycle state "${targetAccountStatus}".`,
              messageAr: `لا يمكن تعديل المحفظة أو السجل المالي لأن الحساب في حالة الحذف (${targetAccountStatus}).`,
            };
          }

          const prevWallet = walletSnap.exists ? walletSnap.data() ?? {} : {};
          const prevBookRaw = Number(prevWallet.bookBalance ?? 0);
          const prevReservedRaw = Number(prevWallet.reservedBalance ?? 0);
          const prevAvailableRaw = walletSnap.exists
            ? Number(prevWallet.availableBalance ?? prevBookRaw - prevReservedRaw)
            : 0;

          if (
            !Number.isFinite(prevBookRaw) ||
            !Number.isFinite(prevReservedRaw) ||
            !Number.isFinite(prevAvailableRaw)
          ) {
            return {
              ok: false as const,
              httpStatus: 500,
              code: 'WALLET_CORRUPTION',
              messageEn: 'Target wallet contains non-finite balances.',
              messageAr: 'تم اكتشاف أرصدة محفظة غير صالحة.',
            };
          }

          const prevBookCents = toCents(prevBookRaw);
          const prevReservedCents = toCents(prevReservedRaw);
          const prevAvailableCents = toCents(prevAvailableRaw);

          // Idempotent replay vs conflict check
          if (ledgerSnap.exists) {
            const existing = ledgerSnap.data() ?? {};
            const existingAmountCents = toCents(Number(existing.amount ?? 0));
            const existingEntryType = String(existing.entryType ?? '');
            if (
              existingAmountCents !== amountCents ||
              existingEntryType !== params.entryType
            ) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'IDEMPOTENCY_KEY_CONFLICT',
                messageEn: `Idempotency key "${idempotencyKey}" was already used with a different amount or entryType.`,
                messageAr: 'مفتاح عدم التكرار مستخدم مسبقاً ببيانات مختلفة.',
              };
            }
            return {
              ok: true as const,
              httpStatus: 200,
              data: {
                ledgerEntryId,
                entryType: params.entryType,
                duplicate: true,
                bookBalance: fromCents(prevBookCents),
                reservedBalance: fromCents(prevReservedCents),
                availableBalance: fromCents(prevAvailableCents),
              },
            };
          }

          const nextBookCents = prevBookCents + amountCents;
          const nextReservedCents = prevReservedCents;
          const nextAvailableCents = prevAvailableCents + amountCents;

          if (
            nextAvailableCents < 0 ||
            nextBookCents < 0 ||
            nextReservedCents < 0 ||
            nextBookCents !== nextReservedCents + nextAvailableCents
          ) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'INSUFFICIENT_AVAILABLE_BALANCE',
              messageEn: `Adjustment (${normalizedAmountEgp} EGP) would violate wallet solvency (availableBalance=${fromCents(prevAvailableCents)} EGP).`,
              messageAr: 'لا يمكن خصم مبلغ يتجاوز الرصيد المتاح في المحفظة.',
            };
          }

          const nextBook = fromCents(nextBookCents);
          const nextReserved = fromCents(nextReservedCents);
          const nextAvailable = fromCents(nextAvailableCents);

          // Phase 2: Atomic writes
          tx.set(walletRef, {
            ownerId: userId,
            currency: 'EGP',
            bookBalance: nextBook,
            reservedBalance: nextReserved,
            availableBalance: nextAvailable,
            updatedAt: this.toTimestamp(nowIso),
          });

          tx.set(ledgerRef, {
            id: ledgerEntryId,
            ownerId: userId,
            entryType: params.entryType,
            amount: normalizedAmountEgp,
            idempotencyKey,
            note: params.note.slice(0, 240),
            createdAt: this.toTimestamp(nowIso),
          });

          tx.set(auditRef, {
            id: auditId,
            actorId: authz.actorId,
            action:
              params.requiredPermission === 'wallet:manage'
                ? 'ADMIN_WALLET_ADJUST'
                : 'ADMIN_LEDGER_ENTRY_CREATE',
            targetType: 'WALLET',
            targetId: userId,
            summary: `${params.entryType} ${normalizedAmountEgp >= 0 ? '+' : ''}${normalizedAmountEgp} EGP on wallet ${userId} (key=${idempotencyKey}; book=${nextBook}, available=${nextAvailable}).`,
            createdAt: this.toTimestamp(nowIso),
          });

          return {
            ok: true as const,
            httpStatus: params.httpSuccessStatus,
            data: {
              ledgerEntryId,
              entryType: params.entryType,
              duplicate: false,
              bookBalance: nextBook,
              reservedBalance: nextReserved,
              availableBalance: nextAvailable,
            },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    return retryRes.value;
  }

  // ---------------------------------------------------------------------------
  // 3. Durable Fee Configuration Upsert
  // ---------------------------------------------------------------------------

  async updateFeeConfig(params: {
    actor: AdminActorIdentity;
    side: FeeSide;
    scope: FeeResolverScope;
    categoryId: string | null;
    activityType: JobActivityType | null;
    amountEgp: number;
    nowIso?: string;
  }): Promise<AdminOpResult<{ updated: boolean; feeConfig: PersistedFeeConfigRecord }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    if (params.side !== 'CUSTOMER' && params.side !== 'PROVIDER') {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_FEE_SIDE',
        messageEn: 'side must be CUSTOMER or PROVIDER.',
        messageAr: 'يجب أن يكون الطرف CUSTOMER أو PROVIDER.',
      };
    }

    if (
      params.scope !== 'GENERAL_DEFAULT' &&
      params.scope !== 'ACTIVITY_DEFAULT' &&
      params.scope !== 'PARENT_OVERRIDE' &&
      params.scope !== 'CATEGORY_OVERRIDE'
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_FEE_SCOPE',
        messageEn: 'Invalid fee resolver scope.',
        messageAr: 'نطاق تسعير الرسوم غير صالح.',
      };
    }

    // AUD-R1-07: Strict numeric validation — reject null, "", booleans, arrays, strings, NaN, Infinity
    if (
      typeof params.amountEgp !== 'number' ||
      !Number.isFinite(params.amountEgp) ||
      params.amountEgp < 0 ||
      params.amountEgp > MAX_FEE_AMOUNT_EGP
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_FEE_AMOUNT',
        messageEn: `Fee amount must be a finite number between 0 and ${MAX_FEE_AMOUNT_EGP} EGP.`,
        messageAr: `يجب أن تكون قيمة الرسم رقماً صالحاً بين 0 و ${MAX_FEE_AMOUNT_EGP} ج.م.`,
      };
    }
    const amountNum = params.amountEgp;

    if (
      (params.scope === 'CATEGORY_OVERRIDE' || params.scope === 'PARENT_OVERRIDE') &&
      (!params.categoryId || !VALID_ID_REGEX.test(params.categoryId))
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_CATEGORY_ID',
        messageEn: `Scope ${params.scope} requires a valid categoryId.`,
        messageAr: 'هذا النطاق يتطلب معرف فئة صالح.',
      };
    }

    if (
      params.scope === 'ACTIVITY_DEFAULT' &&
      params.activityType !== 'SERVICES' &&
      params.activityType !== 'PRODUCTS_AND_GOODS'
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_ACTIVITY_TYPE',
        messageEn: 'Scope ACTIVITY_DEFAULT requires activityType SERVICES or PRODUCTS_AND_GOODS.',
        messageAr: 'نطاق النشاط يتطلب نوع نشاط صالح.',
      };
    }

    const normalizedAmountEgp = fromCents(toCents(amountNum));
    const docId = buildFeeConfigDocId(params);
    const feeRef = this.db.doc(`fee_configs/${docId}`);
    const requiresCategoryRef =
      (params.scope === 'CATEGORY_OVERRIDE' || params.scope === 'PARENT_OVERRIDE') &&
      Boolean(params.categoryId);
    const catRef = requiresCategoryRef ? this.db.doc(`categories/${params.categoryId}`) : null;
    const catLockRef = requiresCategoryRef
      ? this.db.doc(`category_deletion_locks/${params.categoryId}`)
      : null;
    const tombRef = requiresCategoryRef ? this.db.doc('platform_settings/category_tombstones') : null;
    const seedCategories = createInitialMarketplaceState(nowIso).categories;
    const auditId = `aud_fee_${shortSha256(`${docId}:${nowIso}:${normalizedAmountEgp}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'fees:manage');
          if (!authz.ok) return authz;

          const [existingSnap, catSnap, catLockSnap, tombSnap] = await Promise.all([
            tx.get(feeRef),
            catRef ? tx.get(catRef) : Promise.resolve(null),
            catLockRef ? tx.get(catLockRef) : Promise.resolve(null),
            tombRef ? tx.get(tombRef) : Promise.resolve(null),
          ]);

          if (requiresCategoryRef && params.categoryId) {
            if (isCategoryDeletionLocked(catLockSnap)) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'CATEGORY_DELETION_IN_PROGRESS',
                messageEn: `Category "${params.categoryId}" is currently undergoing deletion verification.`,
                messageAr: 'الفئة المختارة قيد التحقق للحذف حالياً ولا يمكن ربط قاعدة رسوم بها.',
              };
            }
            const rawTombDeleted = tombSnap?.exists ? tombSnap.data()?.deletedIds : undefined;
            const deletedIds = Array.isArray(rawTombDeleted)
              ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
              : [];
            const seedCat = seedCategories.find((c) => c.id === params.categoryId);
            if (deletedIds.includes(params.categoryId) || (!(catSnap && catSnap.exists) && !seedCat)) {
              return {
                ok: false as const,
                httpStatus: 404,
                code: 'CATEGORY_NOT_FOUND',
                messageEn: `Category "${params.categoryId}" was not found.`,
                messageAr: 'الفئة المختارة غير موجودة أو تم حذفها.',
              };
            }
          }

          const prevAmount = existingSnap.exists ? existingSnap.data()?.amountEgp : undefined;

          const record: PersistedFeeConfigRecord = {
            id: docId,
            side: params.side,
            scope: params.scope,
            categoryId: params.categoryId,
            activityType: params.activityType,
            amountEgp: normalizedAmountEgp,
            updatedAt: nowIso,
            updatedBy: authz.actorId,
          };

          const nowTs = this.toTimestamp(nowIso);
          tx.set(feeRef, {
            ...record,
            updatedAt: nowTs,
          });

          // Keep global platform_settings synced whenever a global/commercial default fee row is edited
          if (params.scope === 'GENERAL_DEFAULT' || (params.scope === 'ACTIVITY_DEFAULT' && params.side === 'CUSTOMER' && params.activityType === 'PRODUCTS_AND_GOODS')) {
            const globalRef = this.db.doc('platform_settings/global');
            const globalPatch: Record<string, unknown> = { updatedAt: nowTs, updatedBy: authz.actorId };
            if (params.scope === 'GENERAL_DEFAULT' && params.side === 'CUSTOMER') {
              globalPatch.defaultCustomerFeeEgp = normalizedAmountEgp;
            } else if (params.scope === 'GENERAL_DEFAULT' && params.side === 'PROVIDER') {
              globalPatch.defaultProviderFeeEgp = normalizedAmountEgp;
            } else {
              globalPatch.defaultCommercialFeeEgp = normalizedAmountEgp;
            }
            tx.set(globalRef, globalPatch, { merge: true });
          }

          tx.set(auditRef, {
            id: auditId,
            actorId: authz.actorId,
            action: 'ADMIN_FEE_CONFIG_UPDATE',
            targetType: 'FEE_CONFIG',
            targetId: docId,
            summary: `Updated fee ${docId} (${params.side}/${params.scope}): ${prevAmount ?? 'unset'} -> ${normalizedAmountEgp} EGP.`,
            createdAt: nowTs,
          });

          return {
            ok: true as const,
            httpStatus: 200,
            data: { updated: true, feeConfig: record },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    return retryRes.value;
  }

  async deleteFeeConfig(params: {
    actor: AdminActorIdentity;
    feeId: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ deleted: boolean; feeId: string }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const feeId = clampString(params.feeId, 128);
    if (!feeId || !VALID_ID_REGEX.test(feeId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_FEE_ID',
        messageEn: 'Invalid fee configuration ID.',
        messageAr: 'معرف قاعدة التسعير غير صالح.',
      };
    }

    const seed = createInitialMarketplaceState();
    const feeProbeSnap = await this.db.collection('fee_configs').limit(5).get();

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction(async (tx) => {
        const authz = await this.verifyActorInTx(tx, params.actor, 'fees:manage');
        if (!authz.ok) return authz;

        const targetRef = this.db.doc(`fee_configs/${feeId}`);
        const snap = await tx.get(targetRef);
        const raw = snap.exists ? snap.data() : undefined;
        const seedMatch = seed.feeConfigs.find(
          (fc) =>
            fc.id === feeId ||
            buildFeeConfigDocId({
              side: fc.side,
              scope: fc.scope,
              categoryId: fc.categoryId,
              activityType: fc.activityType,
            }) === feeId
        );

        const scope = raw?.scope ?? seedMatch?.scope;
        if (scope !== 'CATEGORY_OVERRIDE' && scope !== 'PARENT_OVERRIDE') {
          if (!snap.exists && !seedMatch) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'FEE_CONFIG_NOT_FOUND',
              messageEn: 'Fee exception rule was not found.',
              messageAr: 'الاستثناء المخصص غير موجود.',
            };
          }
          return {
            ok: false as const,
            httpStatus: 400,
            code: 'CANNOT_DELETE_DEFAULT_FEE',
            messageEn: 'Default general fee rules cannot be deleted; update their value above instead.',
            messageAr: 'لا يمكن حذف الأسعار العامة الافتراضية؛ يمكنك تعديل قيمتها من الأعلى.',
          };
        }

        const nowTs = this.toTimestamp(nowIso);
        const hasOtherNonDeletedDocs = feeProbeSnap.docs.some((d) => {
          if (d.id === feeId || (seedMatch && d.id === seedMatch.id)) return false;
          const dd = d.data();
          return Boolean(dd && !dd.deleted);
        });
        // Materialize global defaults in fee_configs if no other docs remain so seed overrides do not resurrect
        if (!hasOtherNonDeletedDocs) {
          const custGenRef = this.db.doc('fee_configs/fee_customer_general_default_all_all');
          const provGenRef = this.db.doc('fee_configs/fee_provider_general_default_all_all');
          const commRef = this.db.doc('fee_configs/fee_customer_activity_default_all_products_and_goods');
          const [cG, pG, cA] = await Promise.all([tx.get(custGenRef), tx.get(provGenRef), tx.get(commRef)]);
          if (!cG.exists) {
            tx.set(custGenRef, {
              id: 'fee_customer_general_default_all_all',
              side: 'CUSTOMER',
              scope: 'GENERAL_DEFAULT',
              categoryId: null,
              activityType: null,
              amountEgp: seed.settings.defaultCustomerFeeEgp,
              updatedAt: nowTs,
              updatedBy: authz.actorId,
            });
          }
          if (!pG.exists) {
            tx.set(provGenRef, {
              id: 'fee_provider_general_default_all_all',
              side: 'PROVIDER',
              scope: 'GENERAL_DEFAULT',
              categoryId: null,
              activityType: null,
              amountEgp: seed.settings.defaultProviderFeeEgp,
              updatedAt: nowTs,
              updatedBy: authz.actorId,
            });
          }
          if (!cA.exists) {
            tx.set(commRef, {
              id: 'fee_customer_activity_default_all_products_and_goods',
              side: 'CUSTOMER',
              scope: 'ACTIVITY_DEFAULT',
              categoryId: null,
              activityType: 'PRODUCTS_AND_GOODS',
              amountEgp: seed.settings.defaultCommercialFeeEgp,
              updatedAt: nowTs,
              updatedBy: authz.actorId,
            });
          }
        }

        if (snap.exists) {
          if (typeof tx.delete === 'function') {
            tx.delete(targetRef);
          } else {
            tx.set(targetRef, { ...raw, deleted: true, updatedAt: nowTs }, { merge: true });
          }
        }
        // Also delete legacy seed alias if different from feeId
        if (seedMatch && seedMatch.id !== feeId) {
          const legacyRef = this.db.doc(`fee_configs/${seedMatch.id}`);
          if (typeof tx.delete === 'function') {
            tx.delete(legacyRef);
          } else {
            tx.set(legacyRef, { deleted: true, updatedAt: nowTs }, { merge: true });
          }
        }

        const auditId = `aud_feedel_${shortSha256(`${feeId}:${nowIso}`, 24)}`;
        tx.set(this.db.doc(`audit_logs/${auditId}`), {
          id: auditId,
          actorId: authz.actorId,
          action: 'ADMIN_FEE_EXCEPTION_DELETED',
          targetType: 'FEE_CONFIG',
          targetId: feeId,
          summary: `Deleted custom fee exception ${feeId}.`,
          createdAt: nowTs,
        });

        return {
          ok: true as const,
          httpStatus: 200,
          data: { deleted: true, feeId },
        };
      })
    );
    return retryRes.value;
  }

  async resetFeeExceptions(params: {
    actor: AdminActorIdentity;
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
    defaultCommercialFeeEgp?: number;
    nowIso?: string;
  }): Promise<
    AdminOpResult<{
      resetCount: number;
      settings: PersistedPlatformSettingsRecord;
      feeConfigs: PersistedFeeConfigRecord[];
    }>
  > {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const validateFee = (val: number | undefined, field: string) => {
      if (val === undefined) return null;
      if (!Number.isFinite(val) || val < 0 || val > MAX_FEE_AMOUNT_EGP) {
        return `${field} must be between 0 and ${MAX_FEE_AMOUNT_EGP}.`;
      }
      return null;
    };
    const err =
      validateFee(params.defaultCustomerFeeEgp, 'defaultCustomerFeeEgp') ??
      validateFee(params.defaultProviderFeeEgp, 'defaultProviderFeeEgp') ??
      validateFee(params.defaultCommercialFeeEgp, 'defaultCommercialFeeEgp');
    if (err) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_FEE_AMOUNT',
        messageEn: err,
        messageAr: 'قيمة أحد الرسوم العامة غير صالحة.',
      };
    }

    const allFeeDocs = await paginateAllCollectionDocs(() => this.db.collection('fee_configs'));
    const overrideIds = allFeeDocs
      .filter((d) => {
        const data = d.data();
        return (
          data &&
          !data.deleted &&
          (data.scope === 'CATEGORY_OVERRIDE' || data.scope === 'PARENT_OVERRIDE')
        );
      })
      .map((d) => d.id);

    const settingsRef = this.db.doc('platform_settings/global');
    const custGenRef = this.db.doc('fee_configs/fee_customer_general_default_all_all');
    const provGenRef = this.db.doc('fee_configs/fee_provider_general_default_all_all');
    const commRef = this.db.doc('fee_configs/fee_customer_activity_default_all_products_and_goods');

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction(async (tx) => {
        const authz = await this.verifyActorInTx(tx, params.actor, 'fees:manage');
        if (!authz.ok) return authz;

        const [globalSnap, ...overrideSnaps] = await Promise.all([
          tx.get(settingsRef),
          ...overrideIds.map((id) => tx.get(this.db.doc(`fee_configs/${id}`))),
        ]);
        const current = globalSnap.exists ? globalSnap.data() ?? {} : {};
        const nextCustomerFee = fromCents(
          toCents(
            params.defaultCustomerFeeEgp ??
              Number(current.defaultCustomerFeeEgp ?? DEFAULT_PLATFORM_SETTINGS.defaultCustomerFeeEgp)
          )
        );
        const nextProviderFee = fromCents(
          toCents(
            params.defaultProviderFeeEgp ??
              Number(current.defaultProviderFeeEgp ?? DEFAULT_PLATFORM_SETTINGS.defaultProviderFeeEgp)
          )
        );
        const nextCommercialFee = fromCents(
          toCents(
            params.defaultCommercialFeeEgp ??
              Number(current.defaultCommercialFeeEgp ?? DEFAULT_PLATFORM_SETTINGS.defaultCommercialFeeEgp)
          )
        );

        const nowTs = this.toTimestamp(nowIso);
        const merged: PersistedPlatformSettingsRecord = {
          jobOpenWindowMinutes: Math.round(
            Number(current.jobOpenWindowMinutes ?? DEFAULT_PLATFORM_SETTINGS.jobOpenWindowMinutes)
          ),
          maxOpenWindowMinutes: Math.round(
            Number(current.maxOpenWindowMinutes ?? DEFAULT_PLATFORM_SETTINGS.maxOpenWindowMinutes)
          ),
          communicationWindowHours: Math.round(
            Number(
              current.communicationWindowHours ?? DEFAULT_PLATFORM_SETTINGS.communicationWindowHours
            )
          ),
          minTopUpEgp: fromCents(
            toCents(Number(current.minTopUpEgp ?? DEFAULT_PLATFORM_SETTINGS.minTopUpEgp))
          ),
          defaultCustomerFeeEgp: nextCustomerFee,
          defaultProviderFeeEgp: nextProviderFee,
          defaultCommercialFeeEgp: nextCommercialFee,
          updatedAt: nowIso,
          updatedBy: authz.actorId,
        };

        let resetCount = 0;
        for (let i = 0; i < overrideIds.length; i += 1) {
          const snap = overrideSnaps[i];
          if (!snap?.exists) continue;
          const ref = this.db.doc(`fee_configs/${overrideIds[i]}`);
          if (typeof tx.delete === 'function') {
            tx.delete(ref);
          } else {
            tx.set(ref, { ...snap.data(), deleted: true, updatedAt: nowTs }, { merge: true });
          }
          resetCount += 1;
        }

        const feeConfigs: PersistedFeeConfigRecord[] = [
          {
            id: 'fee_customer_general_default_all_all',
            side: 'CUSTOMER',
            scope: 'GENERAL_DEFAULT',
            categoryId: null,
            activityType: null,
            amountEgp: nextCustomerFee,
            updatedAt: nowIso,
            updatedBy: authz.actorId,
          },
          {
            id: 'fee_provider_general_default_all_all',
            side: 'PROVIDER',
            scope: 'GENERAL_DEFAULT',
            categoryId: null,
            activityType: null,
            amountEgp: nextProviderFee,
            updatedAt: nowIso,
            updatedBy: authz.actorId,
          },
          {
            id: 'fee_customer_activity_default_all_products_and_goods',
            side: 'CUSTOMER',
            scope: 'ACTIVITY_DEFAULT',
            categoryId: null,
            activityType: 'PRODUCTS_AND_GOODS',
            amountEgp: nextCommercialFee,
            updatedAt: nowIso,
            updatedBy: authz.actorId,
          },
        ];

        tx.set(custGenRef, { ...feeConfigs[0], updatedAt: nowTs });
        tx.set(provGenRef, { ...feeConfigs[1], updatedAt: nowTs });
        tx.set(commRef, { ...feeConfigs[2], updatedAt: nowTs });
        tx.set(settingsRef, { ...merged, updatedAt: nowTs });

        const auditId = `aud_feerst_${shortSha256(`${nowIso}:${resetCount}`, 24)}`;
        tx.set(this.db.doc(`audit_logs/${auditId}`), {
          id: auditId,
          actorId: authz.actorId,
          action: 'ADMIN_FEE_EXCEPTIONS_RESET',
          targetType: 'FEE_CONFIG',
          targetId: 'all_exceptions',
          summary: `Reset ${resetCount} custom fee exceptions; applied defaults cust=${nextCustomerFee}, prov=${nextProviderFee}, commercial=${nextCommercialFee} EGP.`,
          createdAt: nowTs,
        });

        return {
          ok: true as const,
          httpStatus: 200,
          data: { resetCount, settings: merged, feeConfigs },
        };
      })
    );
    return retryRes.value;
  }

  // ---------------------------------------------------------------------------
  // 4. Durable Platform Settings Update
  // ---------------------------------------------------------------------------

  async getWalkingDeliverySettings(params: {
    actor: AdminActorIdentity;
  }): Promise<AdminOpResult<{ settings: WalkingDeliverySettings }>> {
    const walkingRef = this.db.doc(WALKING_DELIVERY_SETTINGS_DOC_PATH);
    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'settings:manage');
          if (!authz.ok) return authz;
          const snap = await tx.get(walkingRef);
          const settings = normalizeWalkingDeliverySettings(
            snap.exists ? snap.data() ?? undefined : undefined
          );
          return {
            ok: true as const,
            httpStatus: 200,
            data: { settings },
          };
        }),
      { maxAttempts: 3, baseDelayMs: 20, maxDelayMs: 300 }
    );
    return retryRes.value;
  }

  async updateWalkingDeliverySettings(params: {
    actor: AdminActorIdentity;
    patch?: Record<string, unknown>;
    nowIso?: string;
  }): Promise<AdminOpResult<{ updated: boolean; settings: WalkingDeliverySettings }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const walkingRef = this.db.doc(WALKING_DELIVERY_SETTINGS_DOC_PATH);
    const auditId = `aud_wdset_${shortSha256(`${nowIso}:${JSON.stringify(params.patch ?? {})}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'settings:manage');
          if (!authz.ok) return authz;

          const snap = await tx.get(walkingRef);
          const current = normalizeWalkingDeliverySettings(
            snap.exists ? snap.data() ?? undefined : undefined
          );
          const validation = validateWalkingDeliverySettingsPatch(current, params.patch);
          if (!validation.ok) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: validation.code,
              messageEn: validation.messageEn,
              messageAr: validation.messageAr,
            };
          }

          const nextSettings: WalkingDeliverySettings = {
            ...validation.next,
            updatedAt: nowIso,
            updatedBy: params.actor.uid,
          };

          const nowTs = this.toTimestamp(nowIso);
          tx.set(walkingRef, {
            enabled: nextSettings.enabled,
            maxRadiusMeters: nextSettings.maxRadiusMeters,
            matchFee: nextSettings.matchFee,
            quickFeeOptions: nextSettings.quickFeeOptions,
            minDeliveryFee: nextSettings.minDeliveryFee,
            autoExpireMinutes: nextSettings.autoExpireMinutes,
            updatedAt: nowTs,
            updatedBy: params.actor.uid,
          });

          tx.set(auditRef, {
            id: auditId,
            actorId: params.actor.uid,
            action: 'WALKING_DELIVERY_SETTINGS_UPDATED',
            targetType: 'PLATFORM_SETTINGS',
            targetId: WALKING_DELIVERY_SETTINGS_DOC_PATH,
            summary: `Updated Walking Delivery settings: enabled=${nextSettings.enabled}, maxRadiusMeters=${nextSettings.maxRadiusMeters}, matchFee=${nextSettings.matchFee} EGP, minDeliveryFee=${nextSettings.minDeliveryFee} EGP, autoExpireMinutes=${nextSettings.autoExpireMinutes}m, quickFeeOptions=${JSON.stringify(nextSettings.quickFeeOptions)}`,
            createdAt: nowTs,
          });

          return {
            ok: true as const,
            httpStatus: 200,
            data: { updated: true, settings: nextSettings },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    return retryRes.value;
  }

  async updatePlatformSettings(params: {
    actor: AdminActorIdentity;
    jobOpenWindowMinutes?: number;
    maxOpenWindowMinutes?: number;
    communicationWindowHours?: number;
    minTopUpEgp?: number;
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
    defaultCommercialFeeEgp?: number;
    nowIso?: string;
  }): Promise<AdminOpResult<{ updated: boolean; settings: PersistedPlatformSettingsRecord }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const hasAnyField =
      params.jobOpenWindowMinutes !== undefined ||
      params.maxOpenWindowMinutes !== undefined ||
      params.communicationWindowHours !== undefined ||
      params.minTopUpEgp !== undefined ||
      params.defaultCustomerFeeEgp !== undefined ||
      params.defaultProviderFeeEgp !== undefined ||
      params.defaultCommercialFeeEgp !== undefined;

    if (!hasAnyField) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'EMPTY_SETTINGS_PATCH',
        messageEn: 'At least one platform setting field must be provided.',
        messageAr: 'يجب تحديد إعداد واحد على الأقل للتحديث.',
      };
    }

    const validateRange = (
      val: unknown,
      min: number,
      max: number,
      field: string
    ): string | null => {
      if (val === undefined) return null;
      if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
        return `${field} must be a finite number between ${min} and ${max}.`;
      }
      return null;
    };

    const validationError =
      validateRange(params.jobOpenWindowMinutes, 5, 1440, 'jobOpenWindowMinutes') ??
      validateRange(params.maxOpenWindowMinutes, 5, 1440, 'maxOpenWindowMinutes') ??
      validateRange(params.communicationWindowHours, 1, 168, 'communicationWindowHours') ??
      validateRange(params.minTopUpEgp, 1, 50_000, 'minTopUpEgp') ??
      validateRange(params.defaultCustomerFeeEgp, 0, MAX_FEE_AMOUNT_EGP, 'defaultCustomerFeeEgp') ??
      validateRange(params.defaultProviderFeeEgp, 0, MAX_FEE_AMOUNT_EGP, 'defaultProviderFeeEgp') ??
      validateRange(params.defaultCommercialFeeEgp, 0, MAX_FEE_AMOUNT_EGP, 'defaultCommercialFeeEgp');

    if (validationError) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_PLATFORM_SETTING',
        messageEn: validationError,
        messageAr: 'قيمة أحد إعدادات المنصة غير صالحة.',
      };
    }

    const settingsRef = this.db.doc('platform_settings/global');
    const paymentConfigRef = this.db.doc('platform_settings/payment_config');
    const custGenRef = this.db.doc('fee_configs/fee_customer_general_default_all_all');
    const provGenRef = this.db.doc('fee_configs/fee_provider_general_default_all_all');
    const commRef = this.db.doc('fee_configs/fee_customer_activity_default_all_products_and_goods');
    const auditId = `aud_set_${shortSha256(`${nowIso}:${JSON.stringify(params)}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'settings:manage');
          if (!authz.ok) return authz;

          const [snap, paymentConfigSnap] = await Promise.all([
            tx.get(settingsRef),
            tx.get(paymentConfigRef),
          ]);
          const current = snap.exists ? snap.data() ?? {} : {};
          const paymentCurrent = paymentConfigSnap.exists ? paymentConfigSnap.data() ?? {} : {};
          const currentMaxTopUp = Number.isFinite(Number(paymentCurrent.maxTopUpEgp))
            ? fromCents(toCents(Number(paymentCurrent.maxTopUpEgp)))
            : DEFAULT_MAX_TOPUP_EGP;

          const nextMinTopUp = fromCents(
            toCents(
              params.minTopUpEgp ??
                Number(current.minTopUpEgp ?? DEFAULT_PLATFORM_SETTINGS.minTopUpEgp)
            )
          );
          if (nextMinTopUp > currentMaxTopUp) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'INVALID_PLATFORM_SETTING',
              messageEn: `minTopUpEgp (${nextMinTopUp}) cannot exceed configured maxTopUpEgp (${currentMaxTopUp}).`,
              messageAr: 'الحد الأدنى للشحن لا يمكن أن يتجاوز الحد الأقصى للشحن.',
            };
          }

          const nextJobOpenWindow = Math.round(
            params.jobOpenWindowMinutes ??
              Number(current.jobOpenWindowMinutes ?? DEFAULT_PLATFORM_SETTINGS.jobOpenWindowMinutes)
          );
          const nextMaxOpenWindow = Math.round(
            params.maxOpenWindowMinutes ??
              Number(current.maxOpenWindowMinutes ?? DEFAULT_PLATFORM_SETTINGS.maxOpenWindowMinutes)
          );
          if (nextJobOpenWindow > nextMaxOpenWindow) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'INVALID_PLATFORM_SETTING',
              messageEn: `jobOpenWindowMinutes (${nextJobOpenWindow}) cannot exceed maxOpenWindowMinutes (${nextMaxOpenWindow}).`,
              messageAr: 'مدة فتح الطلب الافتراضية لا يمكن أن تتجاوز الحد الأقصى لمدة فتح الطلب.',
            };
          }

          const merged: PersistedPlatformSettingsRecord = {
            jobOpenWindowMinutes: nextJobOpenWindow,
            maxOpenWindowMinutes: nextMaxOpenWindow,
            communicationWindowHours: Math.round(
              params.communicationWindowHours ??
                Number(
                  current.communicationWindowHours ??
                    DEFAULT_PLATFORM_SETTINGS.communicationWindowHours
                )
            ),
            minTopUpEgp: nextMinTopUp,
            defaultCustomerFeeEgp: fromCents(
              toCents(
                params.defaultCustomerFeeEgp ??
                  Number(
                    current.defaultCustomerFeeEgp ?? DEFAULT_PLATFORM_SETTINGS.defaultCustomerFeeEgp
                  )
              )
            ),
            defaultProviderFeeEgp: fromCents(
              toCents(
                params.defaultProviderFeeEgp ??
                  Number(
                    current.defaultProviderFeeEgp ?? DEFAULT_PLATFORM_SETTINGS.defaultProviderFeeEgp
                  )
              )
            ),
            defaultCommercialFeeEgp: fromCents(
              toCents(
                params.defaultCommercialFeeEgp ??
                  Number(
                    current.defaultCommercialFeeEgp ?? DEFAULT_PLATFORM_SETTINGS.defaultCommercialFeeEgp
                  )
              )
            ),
            updatedAt: nowIso,
            updatedBy: authz.actorId,
          };

          const nowTs = this.toTimestamp(nowIso);
          tx.set(settingsRef, {
            ...merged,
            updatedAt: nowTs,
          });

          if (params.defaultCustomerFeeEgp !== undefined) {
            tx.set(custGenRef, {
              id: 'fee_customer_general_default_all_all',
              side: 'CUSTOMER',
              scope: 'GENERAL_DEFAULT',
              categoryId: null,
              activityType: null,
              amountEgp: merged.defaultCustomerFeeEgp,
              updatedAt: nowTs,
              updatedBy: authz.actorId,
            });
          }
          if (params.defaultProviderFeeEgp !== undefined) {
            tx.set(provGenRef, {
              id: 'fee_provider_general_default_all_all',
              side: 'PROVIDER',
              scope: 'GENERAL_DEFAULT',
              categoryId: null,
              activityType: null,
              amountEgp: merged.defaultProviderFeeEgp,
              updatedAt: nowTs,
              updatedBy: authz.actorId,
            });
          }
          if (params.defaultCommercialFeeEgp !== undefined) {
            tx.set(commRef, {
              id: 'fee_customer_activity_default_all_products_and_goods',
              side: 'CUSTOMER',
              scope: 'ACTIVITY_DEFAULT',
              categoryId: null,
              activityType: 'PRODUCTS_AND_GOODS',
              amountEgp: merged.defaultCommercialFeeEgp,
              updatedAt: nowTs,
              updatedBy: authz.actorId,
            });
          }

          tx.set(auditRef, {
            id: auditId,
            actorId: authz.actorId,
            action: 'ADMIN_PLATFORM_SETTINGS_UPDATE',
            targetType: 'PLATFORM_SETTINGS',
            targetId: 'global',
            summary: `Updated platform settings: openWindow=${merged.jobOpenWindowMinutes}m, maxOpenWindow=${merged.maxOpenWindowMinutes}m, commWindow=${merged.communicationWindowHours}h, minTopUp=${merged.minTopUpEgp}, custFee=${merged.defaultCustomerFeeEgp}, provFee=${merged.defaultProviderFeeEgp}, commercialFee=${merged.defaultCommercialFeeEgp}.`,
            createdAt: nowTs,
          });

          return {
            ok: true as const,
            httpStatus: 200,
            data: { updated: true, settings: merged },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    return retryRes.value;
  }

  // ---------------------------------------------------------------------------
  // 5. Durable Non-Secret Payment Gateway Configuration (GET + POST)
  // ---------------------------------------------------------------------------

  async getPaymentConfig(params: {
    actor: AdminActorIdentity;
  }): Promise<
    AdminOpResult<{
      config: PersistedPaymentGatewayConfig;
      runtimeStatus: PublicPaymobConfigStatus;
    }>
  > {
    const configRef = this.db.doc('platform_settings/payment_config');
    const globalRef = this.db.doc('platform_settings/global');
    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'payments:manage');
          if (!authz.ok) return authz;

          const [snap, globalSnap] = await Promise.all([tx.get(configRef), tx.get(globalRef)]);
          const raw = snap.exists ? snap.data() ?? {} : {};
          const globalData = globalSnap.exists ? globalSnap.data() ?? {} : {};
          const envNow = this.envSource();
          const envCardDefault = (envNow.PAYMOB_CARD_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
          const envWalletDefault = (envNow.PAYMOB_WALLET_ENABLED ?? 'false').trim().toLowerCase() === 'true';
          const nowIso = new Date().toISOString();

          // platform_settings/global is the authoritative owner of minTopUpEgp;
          // fall back to payment_config only if legacy doc has not been migrated yet.
          const resolvedMin = Number.isFinite(Number(globalData.minTopUpEgp))
            ? fromCents(toCents(Number(globalData.minTopUpEgp)))
            : Number.isFinite(Number(raw.minTopUpEgp))
            ? fromCents(toCents(Number(raw.minTopUpEgp)))
            : DEFAULT_MIN_TOPUP_EGP;

          const config: PersistedPaymentGatewayConfig = {
            cardEnabled:
              typeof raw.cardEnabled === 'boolean' ? raw.cardEnabled : envCardDefault,
            walletEnabled:
              typeof raw.walletEnabled === 'boolean' ? raw.walletEnabled : envWalletDefault,
            minTopUpEgp: resolvedMin,
            maxTopUpEgp: Number.isFinite(Number(raw.maxTopUpEgp))
              ? fromCents(toCents(Number(raw.maxTopUpEgp)))
              : DEFAULT_MAX_TOPUP_EGP,
            sandboxNoticeEn:
              typeof raw.sandboxNoticeEn === 'string' && raw.sandboxNoticeEn.trim()
                ? raw.sandboxNoticeEn
                : DEFAULT_PAYMENT_GATEWAY_CONFIG.sandboxNoticeEn,
            sandboxNoticeAr:
              typeof raw.sandboxNoticeAr === 'string' && raw.sandboxNoticeAr.trim()
                ? raw.sandboxNoticeAr
                : DEFAULT_PAYMENT_GATEWAY_CONFIG.sandboxNoticeAr,
            updatedAt: toIsoString(raw.updatedAt, nowIso),
            updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : 'system_default',
          };

          return {
            ok: true as const,
            httpStatus: 200,
            data: {
              config,
              runtimeStatus: getPublicPaymobConfigStatus(envNow, {
                minTopUpEgp: config.minTopUpEgp,
                maxTopUpEgp: config.maxTopUpEgp,
                cardEnabled: config.cardEnabled,
                walletEnabled: config.walletEnabled,
                sandboxNoticeEn: config.sandboxNoticeEn,
                sandboxNoticeAr: config.sandboxNoticeAr,
              }),
            },
          };
        }),
      { maxAttempts: 3, baseDelayMs: 20, maxDelayMs: 300 }
    );
    return retryRes.value;
  }

  async updatePaymentConfig(params: {
    actor: AdminActorIdentity;
    patch?: Record<string, unknown>;
    nowIso?: string;
  }): Promise<
    AdminOpResult<{
      allowed: boolean;
      config: PersistedPaymentGatewayConfig;
      runtimeStatus: PublicPaymobConfigStatus;
    }>
  > {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const patch = params.patch ?? {};

    // Reject any attempt to store secrets in Firestore
    for (const key of Object.keys(patch)) {
      if (FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'SECRET_FIELD_FORBIDDEN',
          messageEn: `Payment secret field "${key}" must never be stored in Firestore; configure secrets via Secret Manager / server environment only.`,
          messageAr: 'يُمنع حفظ المفاتيح السرية لبوابة الدفع في قاعدة البيانات.',
        };
      }
    }

    if (patch.cardEnabled !== undefined && typeof patch.cardEnabled !== 'boolean') {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_PAYMENT_CONFIG',
        messageEn: 'cardEnabled must be a boolean value.',
        messageAr: 'قيمة تفعيل الدفع بالبطاقات غير صالحة.',
      };
    }

    if (patch.walletEnabled !== undefined && typeof patch.walletEnabled !== 'boolean') {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_PAYMENT_CONFIG',
        messageEn: 'walletEnabled must be a boolean value.',
        messageAr: 'قيمة تفعيل المحافظ الإلكترونية غير صالحة.',
      };
    }

    const configRef = this.db.doc('platform_settings/payment_config');
    const globalRef = this.db.doc('platform_settings/global');
    const auditId = `aud_paycfg_${shortSha256(`${nowIso}:${JSON.stringify(patch)}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'payments:manage');
          if (!authz.ok) return authz;

          const [snap, globalSnap] = await Promise.all([tx.get(configRef), tx.get(globalRef)]);
          const current = snap.exists ? snap.data() ?? {} : {};
          const globalCurrent = globalSnap.exists ? globalSnap.data() ?? {} : {};
          const envNow = this.envSource();
          const envCardDefault = (envNow.PAYMOB_CARD_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
          const envWalletDefault = (envNow.PAYMOB_WALLET_ENABLED ?? 'false').trim().toLowerCase() === 'true';

          const existingMin = Number.isFinite(Number(globalCurrent.minTopUpEgp))
            ? Number(globalCurrent.minTopUpEgp)
            : Number.isFinite(Number(current.minTopUpEgp))
            ? Number(current.minTopUpEgp)
            : DEFAULT_MIN_TOPUP_EGP;

          const nextMin =
            patch.minTopUpEgp !== undefined ? Number(patch.minTopUpEgp) : existingMin;
          const nextMax =
            patch.maxTopUpEgp !== undefined
              ? Number(patch.maxTopUpEgp)
              : Number(current.maxTopUpEgp ?? DEFAULT_MAX_TOPUP_EGP);

          if (
            !Number.isFinite(nextMin) ||
            !Number.isFinite(nextMax) ||
            nextMin < 1 ||
            nextMax > DEFAULT_MAX_TOPUP_EGP ||
            nextMin > nextMax
          ) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'INVALID_PAYMENT_CONFIG',
              messageEn: 'minTopUpEgp and maxTopUpEgp must be finite values with 1 <= min <= max <= 50000.',
              messageAr: 'حدود الشحن غير صالحة.',
            };
          }

          const merged: PersistedPaymentGatewayConfig = {
            cardEnabled:
              typeof patch.cardEnabled === 'boolean'
                ? patch.cardEnabled
                : typeof current.cardEnabled === 'boolean'
                ? current.cardEnabled
                : envCardDefault,
            walletEnabled:
              typeof patch.walletEnabled === 'boolean'
                ? patch.walletEnabled
                : typeof current.walletEnabled === 'boolean'
                ? current.walletEnabled
                : envWalletDefault,
            minTopUpEgp: fromCents(toCents(nextMin)),
            maxTopUpEgp: fromCents(toCents(nextMax)),
            sandboxNoticeEn:
              typeof patch.sandboxNoticeEn === 'string' && patch.sandboxNoticeEn.trim()
                ? clampString(patch.sandboxNoticeEn, 240)
                : typeof current.sandboxNoticeEn === 'string' && current.sandboxNoticeEn.trim()
                ? current.sandboxNoticeEn
                : DEFAULT_PAYMENT_GATEWAY_CONFIG.sandboxNoticeEn,
            sandboxNoticeAr:
              typeof patch.sandboxNoticeAr === 'string' && patch.sandboxNoticeAr.trim()
                ? clampString(patch.sandboxNoticeAr, 240)
                : typeof current.sandboxNoticeAr === 'string' && current.sandboxNoticeAr.trim()
                ? current.sandboxNoticeAr
                : DEFAULT_PAYMENT_GATEWAY_CONFIG.sandboxNoticeAr,
            updatedAt: nowIso,
            updatedBy: authz.actorId,
          };

          const hasMutablePatch =
            patch.cardEnabled !== undefined ||
            patch.walletEnabled !== undefined ||
            patch.minTopUpEgp !== undefined ||
            patch.maxTopUpEgp !== undefined ||
            patch.sandboxNoticeEn !== undefined ||
            patch.sandboxNoticeAr !== undefined;

          if (hasMutablePatch) {
            // Single-source-of-truth: store minTopUpEgp ONLY in platform_settings/global
            if (patch.minTopUpEgp !== undefined) {
              const globalMerged: PersistedPlatformSettingsRecord = {
                jobOpenWindowMinutes: Math.round(
                  Number(
                    globalCurrent.jobOpenWindowMinutes ??
                      DEFAULT_PLATFORM_SETTINGS.jobOpenWindowMinutes
                  )
                ),
                maxOpenWindowMinutes: Math.round(
                  Number(
                    globalCurrent.maxOpenWindowMinutes ??
                      DEFAULT_PLATFORM_SETTINGS.maxOpenWindowMinutes
                  )
                ),
                communicationWindowHours: Math.round(
                  Number(
                    globalCurrent.communicationWindowHours ??
                      DEFAULT_PLATFORM_SETTINGS.communicationWindowHours
                  )
                ),
                minTopUpEgp: merged.minTopUpEgp,
                defaultCustomerFeeEgp: fromCents(
                  toCents(
                    Number(
                      globalCurrent.defaultCustomerFeeEgp ??
                        DEFAULT_PLATFORM_SETTINGS.defaultCustomerFeeEgp
                    )
                  )
                ),
                defaultProviderFeeEgp: fromCents(
                  toCents(
                    Number(
                      globalCurrent.defaultProviderFeeEgp ??
                        DEFAULT_PLATFORM_SETTINGS.defaultProviderFeeEgp
                    )
                  )
                ),
                defaultCommercialFeeEgp: fromCents(
                  toCents(
                    Number(
                      globalCurrent.defaultCommercialFeeEgp ??
                        DEFAULT_PLATFORM_SETTINGS.defaultCommercialFeeEgp
                    )
                  )
                ),
                updatedAt: nowIso,
                updatedBy: authz.actorId,
              };
              tx.set(globalRef, {
                ...globalMerged,
                updatedAt: this.toTimestamp(nowIso),
              });
            }

            // Store gateway operational config in platform_settings/payment_config WITHOUT duplicate minTopUpEgp
            tx.set(configRef, {
              cardEnabled: merged.cardEnabled,
              walletEnabled: merged.walletEnabled,
              maxTopUpEgp: merged.maxTopUpEgp,
              sandboxNoticeEn: merged.sandboxNoticeEn,
              sandboxNoticeAr: merged.sandboxNoticeAr,
              updatedAt: this.toTimestamp(nowIso),
              updatedBy: merged.updatedBy,
            });

            tx.set(auditRef, {
              id: auditId,
              actorId: authz.actorId,
              action: 'ADMIN_PAYMENT_CONFIG_UPDATE',
              targetType: 'PAYMENT_CONFIG',
              targetId: 'payment_config',
              summary: `Updated non-secret payment config: cardEnabled=${merged.cardEnabled}, walletEnabled=${merged.walletEnabled}, range=${merged.minTopUpEgp}-${merged.maxTopUpEgp} EGP.`,
              createdAt: this.toTimestamp(nowIso),
            });
          }

          return {
            ok: true as const,
            httpStatus: 200,
            data: {
              allowed: true,
              config: merged,
              runtimeStatus: getPublicPaymobConfigStatus(envNow, {
                minTopUpEgp: merged.minTopUpEgp,
                maxTopUpEgp: merged.maxTopUpEgp,
                cardEnabled: merged.cardEnabled,
                walletEnabled: merged.walletEnabled,
                sandboxNoticeEn: merged.sandboxNoticeEn,
                sandboxNoticeAr: merged.sandboxNoticeAr,
              }),
            },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    return retryRes.value;
  }

  // ---------------------------------------------------------------------------
  // 6. Durable Account Status Control (Suspend / Reactivate)
  // ---------------------------------------------------------------------------

  async updateAccountStatus(params: {
    actor: AdminActorIdentity;
    userId: string;
    targetRole: 'CUSTOMER' | 'PROVIDER';
    nextStatus: AccountStatus;
    visibleReason: string;
    internalNote: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ status: AccountStatus; userId: string }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const userId = clampString(params.userId, 128);
    if (!userId || !VALID_ID_REGEX.test(userId)) {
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

    const visibleReason = clampString(params.visibleReason, 300);
    const internalNote = clampString(params.internalNote, 500);
    if (params.nextStatus === 'SUSPENDED' && visibleReason.length < 3) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'MISSING_SUSPENSION_REASON',
        messageEn: 'Suspending an account requires a visibleReason (at least 3 characters).',
        messageAr: 'إيقاف الحساب يتطلب توضيح السبب.',
      };
    }

    const userRef = this.db.doc(`users/${userId}`);
    const targetAdminRef = this.db.doc(`admins/${userId}`);
    const targetPrivateRef = this.db.doc(`users/${userId}/private/info`);
    const auditId = `aud_acc_${shortSha256(`${userId}:${params.nextStatus}:${nowIso}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);
    const adminMsgId = `admmsg_acct_${shortSha256(`${userId}:${params.nextStatus}:${nowIso}`, 20)}`;
    const adminMsgRef = this.db.doc(`admin_messages/${adminMsgId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'accounts:manage');
          if (!authz.ok) return authz;

          const [userSnap, targetAdminSnap, targetPrivateSnap, adminMsgSnap] = await Promise.all([
            tx.get(userRef),
            tx.get(targetAdminRef),
            tx.get(targetPrivateRef),
            tx.get(adminMsgRef),
          ]);

          if (!userSnap.exists) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'TARGET_ACCOUNT_NOT_FOUND',
              messageEn: `Target user "${userId}" was not found.`,
              messageAr: 'الحساب المستهدف غير موجود.',
            };
          }

          const userData = userSnap.data() ?? {};
          const targetAdminData = targetAdminSnap.exists ? targetAdminSnap.data() : undefined;
          const targetAdminStatus =
            targetAdminData && typeof targetAdminData.status === 'string'
              ? targetAdminData.status
              : 'ACTIVE';
          const targetAdminRole = targetAdminData?.adminRole ?? targetAdminData?.role;

          if (
            (authz.founderUid && userId === authz.founderUid) ||
            (targetAdminData && targetAdminStatus === 'ACTIVE' && targetAdminRole === 'SUPER_ADMIN') ||
            userId === authz.actorId
          ) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'FORBIDDEN_ACCOUNT_CONTROL',
              messageEn: 'Cannot suspend or change status of the Founder, SUPER_ADMIN, or yourself.',
              messageAr: 'لا يمكن إيقاف حساب المؤسس أو المدير الأعلى أو حسابك الشخصي.',
            };
          }

          // AUD-R1-04: Cross-Admin Lockout Prevention — non-SUPER_ADMIN cannot suspend or reactivate
          // any active ADMIN or PROFILE_REVIEW_ADMIN (verified atomically inside transaction via /admins/{targetUserId})
          if (
            targetAdminData &&
            targetAdminStatus === 'ACTIVE' &&
            (targetAdminRole === 'ADMIN' || targetAdminRole === 'PROFILE_REVIEW_ADMIN') &&
            authz.role !== 'SUPER_ADMIN'
          ) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'FORBIDDEN_ACCOUNT_CONTROL',
              messageEn:
                'Only the Founder (SUPER_ADMIN) can change the account status of another active admin or profile reviewer.',
              messageAr:
                'فقط المؤسس (SUPER_ADMIN) يملك صلاحية تغيير حالة حساب مشرف أو مراجع ملفات نشط.',
            };
          }

          const actualRole = String(userData.role ?? '');
          if (actualRole !== 'CUSTOMER' && actualRole !== 'PROVIDER') {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'INVALID_TARGET_ROLE',
              messageEn: `Target account role "${actualRole}" cannot be modified via customer/provider status control.`,
              messageAr: 'لا يمكن تعديل حالة هذا الحساب عبر هذا المسار.',
            };
          }

          // Account deletion lifecycle lock: NEVER overwrite PENDING_DELETION / DELETION_PROCESSING / DELETION_BLOCKED / DELETED
          const currentStatus = normalizeAccountStatus(userData.accountStatus);
          if (isDeletionLifecycleStatus(currentStatus)) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'ACCOUNT_DELETION_LOCKED',
              messageEn: `Account "${userId}" is in deletion lifecycle state "${currentStatus}" and cannot be transitioned to "${params.nextStatus}".`,
              messageAr: `لا يمكن تغيير حالة الحساب لأنه في حالة الحذف (${currentStatus}).`,
            };
          }

          // EDGE-01: Idempotent no-op if accountStatus already matches nextStatus
          if (currentStatus === params.nextStatus) {
            return {
              ok: true as const,
              httpStatus: 200,
              data: { status: params.nextStatus, userId },
              _noOp: true as const,
            };
          }

          const nowTs = this.toTimestamp(nowIso);
          const updatedUser: Record<string, unknown> = {
            ...userData,
            accountStatus: params.nextStatus,
            updatedAt: nowTs,
          };
          // Never write or retain suspensionReason on public users/{userId}
          delete updatedUser.suspensionReason;
          if (params.nextStatus === 'SUSPENDED') {
            updatedUser.isAvailable = false;
          }

          tx.set(userRef, updatedUser, { merge: false });

          const existingPrivate = targetPrivateSnap.exists ? targetPrivateSnap.data() ?? {} : {};
          tx.set(
            targetPrivateRef,
            {
              ...existingPrivate,
              uid:
                typeof existingPrivate.uid === 'string' && existingPrivate.uid
                  ? existingPrivate.uid
                  : userId,
              suspensionReasonVisible: params.nextStatus === 'SUSPENDED' ? visibleReason : null,
              suspensionNoteInternal:
                params.nextStatus === 'SUSPENDED' ? internalNote || null : null,
              updatedAt: nowTs,
            },
            { merge: true }
          );

          tx.set(auditRef, {
            id: auditId,
            actorId: authz.actorId,
            action:
              params.nextStatus === 'SUSPENDED'
                ? 'ADMIN_ACCOUNT_SUSPEND'
                : 'ADMIN_ACCOUNT_REACTIVATE',
            targetType: 'USER',
            targetId: userId,
            summary: `Changed ${actualRole} ${userId} accountStatus ${currentStatus} -> ${params.nextStatus}. Visible: ${visibleReason || 'n/a'}. Internal: ${internalNote || 'n/a'}.`,
            createdAt: nowTs,
          });
          if (!adminMsgSnap.exists) {
            const adminMsg = buildAccountStatusAdminMessage({
              id: adminMsgId,
              recipientUid: userId,
              nextStatus: params.nextStatus,
              visibleReason: params.nextStatus === 'SUSPENDED' ? visibleReason : null,
              createdAt: nowIso,
            });
            tx.set(
              adminMsgRef,
              {
                ...adminMsg,
                createdAt: nowTs,
              },
              { merge: false }
            );
          }

          return {
            ok: true as const,
            httpStatus: 200,
            data: { status: params.nextStatus, userId },
            _noOp: false as const,
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    const isNoOp = retryRes.value.ok && '_noOp' in retryRes.value && retryRes.value._noOp === true;

    if (retryRes.value.ok && !isNoOp && params.nextStatus === 'SUSPENDED' && this.authClient) {
      try {
        await this.authClient.revokeRefreshTokens(userId);
      } catch (err) {
        console.warn(
          `[admin-ops] Failed to revoke refresh tokens for suspended user ${userId}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    if (retryRes.value.ok) {
      return {
        ok: true,
        httpStatus: retryRes.value.httpStatus,
        data: retryRes.value.data,
      };
    }
    return retryRes.value;
  }

  // ---------------------------------------------------------------------------
  // 7. Bounded Non-Destructive Maintenance Runner
  //    Uses verified composite indexes:
  //    - jobs(status ASC, updatedAt ASC, __name__ ASC) [Index #9]
  //    - promotions(status ASC, validTo ASC, __name__ ASC) [Index #13]
  // ---------------------------------------------------------------------------

  private encodeMaintenanceCursor(tsIso: string, id: string): string {
    return Buffer.from(JSON.stringify({ ts: tsIso, id }), 'utf8').toString('base64url');
  }

  private decodeMaintenanceCursor(raw: string | undefined): { ts: string; id: string } | null {
    if (!raw || typeof raw !== 'string') return null;
    try {
      const parsed = JSON.parse(Buffer.from(raw.trim(), 'base64url').toString('utf8')) as {
        ts?: unknown;
        id?: unknown;
      };
      if (
        typeof parsed.ts === 'string' &&
        Number.isFinite(Date.parse(parsed.ts)) &&
        typeof parsed.id === 'string' &&
        VALID_ID_REGEX.test(parsed.id)
      ) {
        return { ts: parsed.ts, id: parsed.id };
      }
      return null;
    } catch {
      return null;
    }
  }

  async runMaintenance(params: {
    actor: AdminActorIdentity;
    idempotencyKey?: string;
    batchLimit?: number;
    cursorJobId?: string;
    cursorPromoId?: string;
    cursorJob?: string;
    cursorPromo?: string;
    nowIso?: string;
  }): Promise<AdminOpResult<AdminMaintenanceRunResult>> {
    return this.executeMaintenanceSweep({
      mode: 'ADMIN',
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

  async runScheduledMaintenance(params: {
    schedulerEmail: string;
    schedulerSub?: string;
    idempotencyKey?: string;
    batchLimit?: number;
    cursorJobId?: string;
    cursorPromoId?: string;
    cursorJob?: string;
    cursorPromo?: string;
    nowIso?: string;
  }): Promise<AdminOpResult<AdminMaintenanceRunResult>> {
    const cleanEmail = normalizeEmail(params.schedulerEmail);
    if (!cleanEmail) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'FORBIDDEN_OIDC_CALLER',
        messageEn: 'Verified scheduler service account email is required.',
        messageAr: 'يلزم وجود بريد حساب الخدمة الموثق لتشغيل الصيانة المجدولة.',
      };
    }
    return this.executeMaintenanceSweep({
      mode: 'SCHEDULER',
      schedulerActorId: `scheduler_${shortSha256(cleanEmail, 16)}`,
      schedulerEmail: cleanEmail,
      idempotencyKey: params.idempotencyKey,
      batchLimit: params.batchLimit,
      cursorJobId: params.cursorJobId,
      cursorPromoId: params.cursorPromoId,
      cursorJob: params.cursorJob,
      cursorPromo: params.cursorPromo,
      nowIso: params.nowIso,
    });
  }

  private async executeMaintenanceSweep(
    params:
      | {
          mode: 'ADMIN';
          actor: AdminActorIdentity;
          idempotencyKey?: string;
          batchLimit?: number;
          cursorJobId?: string;
          cursorPromoId?: string;
          cursorJob?: string;
          cursorPromo?: string;
          nowIso?: string;
        }
      | {
          mode: 'SCHEDULER';
          schedulerActorId: string;
          schedulerEmail: string;
          idempotencyKey?: string;
          batchLimit?: number;
          cursorJobId?: string;
          cursorPromoId?: string;
          cursorJob?: string;
          cursorPromo?: string;
          nowIso?: string;
        }
  ): Promise<AdminOpResult<AdminMaintenanceRunResult>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_TIMESTAMP',
        messageEn: 'Invalid maintenance reference timestamp.',
        messageAr: 'طابع الوقت غير صالح.',
      };
    }

    const batchLimit = Math.max(1, Math.min(50, Math.round(params.batchLimit ?? 25)));
    const idemKey = clampString(params.idempotencyKey, 128);
    const defaultActorId =
      params.mode === 'ADMIN' ? params.actor.uid : params.schedulerActorId;
    const runId = idemKey
      ? `maint_${shortSha256(idemKey, 24)}`
      : `maint_${shortSha256(`${defaultActorId}:${nowIso}`, 24)}`;
    const runRef = this.db.doc(`maintenance_runs/${runId}`);

    // Pre-check authorization & idempotent replay (resumable if prior run did not reach COMPLETED)
    const authAndReplay = await this.db.runTransaction(async (tx) => {
      let actorId: string;
      if (params.mode === 'ADMIN') {
        const authz = await this.verifyActorInTx(tx, params.actor, 'maintenance:run');
        if (!authz.ok) return authz;
        actorId = authz.actorId;
      } else {
        actorId = params.schedulerActorId;
      }

      const runSnap = await tx.get(runRef);
      if (idemKey && runSnap.exists) {
        const d = runSnap.data() ?? {};
        const runStatus = typeof d.status === 'string' ? d.status : 'COMPLETED';
        if (runStatus === 'COMPLETED') {
          return {
            ok: true as const,
            replay: true as const,
            resumed: false,
            actorId,
            result: {
              runId,
              duplicate: true,
              expiredJobsCount: Number(d.expiredJobsCount ?? 0),
              releasedReservationsCount: Number(d.releasedReservationsCount ?? 0),
              reconciliationFlaggedCount: Number(d.reconciliationFlaggedCount ?? 0),
              reconciliationJobIds: Array.isArray(d.reconciliationJobIds)
                ? d.reconciliationJobIds.filter((x): x is string => typeof x === 'string')
                : [],
              expiredCreditsCount: Number(d.expiredCreditsCount ?? 0),
              cursorJobId: typeof d.cursorJobId === 'string' ? d.cursorJobId : null,
              cursorPromoId: typeof d.cursorPromoId === 'string' ? d.cursorPromoId : null,
              nextCursorJob: typeof d.nextCursorJob === 'string' ? d.nextCursorJob : null,
              nextCursorPromo: typeof d.nextCursorPromo === 'string' ? d.nextCursorPromo : null,
              hasMore: Boolean(d.hasMore),
            },
          };
        }
        return {
          ok: true as const,
          replay: false as const,
          resumed: true,
          actorId,
          priorExpiredJobs: Number(d.expiredJobsCount ?? 0),
          priorReleasedReservations: Number(d.releasedReservationsCount ?? 0),
          priorReconciliationFlagged: Number(d.reconciliationFlaggedCount ?? 0),
          priorReconciliationJobIds: Array.isArray(d.reconciliationJobIds)
            ? d.reconciliationJobIds.filter((x): x is string => typeof x === 'string')
            : [],
          priorExpiredCredits: Number(d.expiredCreditsCount ?? 0),
        };
      }

      tx.set(runRef, {
        id: runId,
        actorId,
        triggerSource: params.mode,
        idempotencyKey: idemKey || runId,
        status: 'IN_PROGRESS',
        expiredJobsCount: 0,
        releasedReservationsCount: 0,
        reconciliationFlaggedCount: 0,
        reconciliationJobIds: [],
        expiredCreditsCount: 0,
        startedAt: this.toTimestamp(nowIso),
        executedAt: this.toTimestamp(nowIso),
      });

      return {
        ok: true as const,
        replay: false as const,
        resumed: false,
        actorId,
        priorExpiredJobs: 0,
        priorReleasedReservations: 0,
        priorReconciliationFlagged: 0,
        priorReconciliationJobIds: [] as string[],
        priorExpiredCredits: 0,
      };
    });

    if (!authAndReplay.ok) return authAndReplay;
    if (authAndReplay.replay) {
      return { ok: true, httpStatus: 200, data: authAndReplay.result };
    }

    let expiredJobsCount = authAndReplay.priorExpiredJobs;
    let releasedReservationsCount = authAndReplay.priorReleasedReservations;
    let reconciliationFlaggedCount = authAndReplay.priorReconciliationFlagged;
    const reconciliationJobIds = new Set<string>(authAndReplay.priorReconciliationJobIds);
    let expiredCreditsCount = authAndReplay.priorExpiredCredits;

    // Resolve durable pagination cursors (supporting opaque base64url cursors or raw doc IDs)
    let jobStartAfter: [unknown, string] | null = null;
    const decodedJobCursor = this.decodeMaintenanceCursor(params.cursorJob);
    if (decodedJobCursor) {
      jobStartAfter = [this.toTimestamp(decodedJobCursor.ts), decodedJobCursor.id];
    } else if (params.cursorJobId && VALID_ID_REGEX.test(params.cursorJobId.trim())) {
      const cSnap = await this.db.doc(`jobs/${params.cursorJobId.trim()}`).get();
      if (cSnap.exists && cSnap.data()?.updatedAt !== undefined) {
        jobStartAfter = [cSnap.data()!.updatedAt, cSnap.id];
      }
    }

    let promoStartAfter: [unknown, string] | null = null;
    const decodedPromoCursor = this.decodeMaintenanceCursor(params.cursorPromo);
    if (decodedPromoCursor) {
      promoStartAfter = [this.toTimestamp(decodedPromoCursor.ts), decodedPromoCursor.id];
    } else if (params.cursorPromoId && VALID_ID_REGEX.test(params.cursorPromoId.trim())) {
      const pSnap = await this.db.doc(`promotions/${params.cursorPromoId.trim()}`).get();
      if (pSnap.exists && pSnap.data()?.validTo !== undefined) {
        promoStartAfter = [pSnap.data()!.validTo, pSnap.id];
      }
    }

    // 7A. Expire stale OPEN jobs using verified composite index #9 (status ASC, updatedAt ASC, __name__ ASC)
    let jobsQuery = this.db
      .collection('jobs')
      .where('status', '==', 'OPEN')
      .orderBy('updatedAt', 'asc')
      .orderBy('__name__', 'asc');
    if (jobStartAfter && typeof jobsQuery.startAfter === 'function') {
      jobsQuery = jobsQuery.startAfter(jobStartAfter[0], jobStartAfter[1]);
    }
    const openJobsSnap = await jobsQuery.limit(batchLimit + 1).get();
    const hasMoreJobs = openJobsSnap.docs.length > batchLimit;
    const jobPageDocs = hasMoreJobs ? openJobsSnap.docs.slice(0, batchLimit) : openJobsSnap.docs;
    const lastJobDoc = hasMoreJobs ? jobPageDocs[jobPageDocs.length - 1] : null;
    const nextCursorJobId = lastJobDoc ? lastJobDoc.id : null;
    const nextCursorJob = lastJobDoc
      ? this.encodeMaintenanceCursor(
          toIsoString((lastJobDoc.data() ?? {}).updatedAt, nowIso),
          lastJobDoc.id
        )
      : null;

    for (const jobDoc of jobPageDocs) {
      const jd = jobDoc.data() ?? {};
      const expiresAtIso =
        typeof jd.expiresAt === 'string' ||
        jd.expiresAt instanceof Date ||
        (jd.expiresAt && typeof jd.expiresAt === 'object')
          ? toIsoString(jd.expiresAt, '')
          : '';
      const createdAtIso = toIsoString(jd.createdAt, nowIso);
      const openWindowMins = Number(
        jd.openWindowMinutes ?? DEFAULT_PLATFORM_SETTINGS.jobOpenWindowMinutes
      );
      const effectiveExpiryMs = expiresAtIso
        ? Date.parse(expiresAtIso)
        : Date.parse(createdAtIso) + Math.max(1, openWindowMins) * 60_000;

      if (!Number.isFinite(effectiveExpiryMs) || effectiveExpiryMs > nowMs) {
        continue;
      }

      const jobRef = this.db.doc(`jobs/${jobDoc.id}`);
      const resvRef = this.db.doc(`job_reservations/${jobDoc.id}`);
      const reconRef = this.db.doc(`reservation_reconciliations/${jobDoc.id}`);
      const reconAuditRef = this.db.doc(`audit_logs/aud_resvrec_${jobDoc.id}`);
      const customerId = typeof jd.customerId === 'string' ? jd.customerId : '';

      const txOutcome = await runWithContentionRetry(
        () =>
          this.db.runTransaction(async (tx) => {
            let txActorId = authAndReplay.actorId;
            if (params.mode === 'ADMIN') {
              const reAuth = await this.verifyActorInTx(tx, params.actor, 'maintenance:run');
              if (!reAuth.ok) {
                return { expired: false, released: false, flagged: false, authError: reAuth };
              }
              txActorId = reAuth.actorId;
            }

            const freshJobSnap = await tx.get(jobRef);
            if (!freshJobSnap.exists) {
              return { expired: false, released: false, flagged: false, authError: null };
            }
            const freshJob = freshJobSnap.data() ?? {};
            if (freshJob.status !== 'OPEN') {
              return { expired: false, released: false, flagged: false, authError: null };
            }

            const freshExpIso =
              typeof freshJob.expiresAt === 'string' ||
              freshJob.expiresAt instanceof Date ||
              (freshJob.expiresAt && typeof freshJob.expiresAt === 'object')
                ? toIsoString(freshJob.expiresAt, '')
                : '';
            const freshCreatedIso = toIsoString(freshJob.createdAt, nowIso);
            const freshWindowMins = Number(
              freshJob.openWindowMinutes ?? DEFAULT_PLATFORM_SETTINGS.jobOpenWindowMinutes
            );
            const freshEffExpMs = freshExpIso
              ? Date.parse(freshExpIso)
              : Date.parse(freshCreatedIso) + Math.max(1, freshWindowMins) * 60_000;
            if (!Number.isFinite(freshEffExpMs) || freshEffExpMs > nowMs) {
              return { expired: false, released: false, flagged: false, authError: null };
            }

            const targetCustId =
              typeof freshJob.customerId === 'string' && VALID_ID_REGEX.test(freshJob.customerId)
                ? freshJob.customerId
                : customerId;
            const walletRef = this.db.doc(`wallets/${targetCustId || '__missing__'}`);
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

            const releaseOutcome = releaseJobReservationStrictInTx({
              tx,
              jobId: jobDoc.id,
              customerId: targetCustId,
              expectedJobFeeEgp: expectedFeeEgp,
              resvRef,
              resvSnap,
              walletRef,
              walletSnap,
              reconciliationRef: reconRef,
              auditRef: reconAuditRef,
              promoRef,
              promoSnap,
              triggerSource: 'MAINTENANCE_EXPIRE',
              releaseReason: 'JOB_EXPIRED_MAINTENANCE',
              actorId: txActorId,
              nowDate: new Date(nowIso),
            });

            const nextJobDoc: Record<string, unknown> = {
              ...freshJob,
              status: 'EXPIRED',
              updatedAt: this.toTimestamp(nowIso),
            };
            if (releaseOutcome.outcome === 'RECONCILIATION_REQUIRED') {
              nextJobDoc.reservationReconciliationRequired = true;
            }
            tx.set(jobRef, nextJobDoc);

            return {
              expired: true,
              released: releaseOutcome.outcome === 'RELEASED',
              flagged: releaseOutcome.outcome === 'RECONCILIATION_REQUIRED',
              authError: null,
            };
          }),
        { maxAttempts: 3, baseDelayMs: 20, maxDelayMs: 300 }
      );

      if (txOutcome.value.authError) {
        return txOutcome.value.authError;
      }
      if (txOutcome.value.expired) expiredJobsCount += 1;
      if (txOutcome.value.released) releasedReservationsCount += 1;
      if (txOutcome.value.flagged) {
        reconciliationFlaggedCount += 1;
        reconciliationJobIds.add(jobDoc.id);
      }
    }

    // 7B. Expire stale ACTIVE promotions using verified composite index #13
    let promosQuery = this.db
      .collection('promotions')
      .where('status', '==', 'ACTIVE')
      .where('validTo', '<=', this.toTimestamp(nowIso))
      .orderBy('validTo', 'asc')
      .orderBy('__name__', 'asc');
    if (promoStartAfter && typeof promosQuery.startAfter === 'function') {
      promosQuery = promosQuery.startAfter(promoStartAfter[0], promoStartAfter[1]);
    }
    const expiredPromosSnap = await promosQuery.limit(batchLimit + 1).get();
    const hasMorePromos = expiredPromosSnap.docs.length > batchLimit;
    const promoPageDocs = hasMorePromos
      ? expiredPromosSnap.docs.slice(0, batchLimit)
      : expiredPromosSnap.docs;
    const lastPromoDoc = hasMorePromos ? promoPageDocs[promoPageDocs.length - 1] : null;
    const nextCursorPromoId = lastPromoDoc ? lastPromoDoc.id : null;
    const nextCursorPromo = lastPromoDoc
      ? this.encodeMaintenanceCursor(
          toIsoString((lastPromoDoc.data() ?? {}).validTo, nowIso),
          lastPromoDoc.id
        )
      : null;

    for (const promoDoc of promoPageDocs) {
      const promoRef = this.db.doc(`promotions/${promoDoc.id}`);
      const promoOutcome = await runWithContentionRetry(
        () =>
          this.db.runTransaction(async (tx) => {
            const freshSnap = await tx.get(promoRef);
            if (!freshSnap.exists) return false;
            const pd = freshSnap.data() ?? {};
            if (pd.status !== 'ACTIVE') return false;
            tx.set(promoRef, {
              ...pd,
              status: 'EXPIRED',
              earmarkedJobId: null,
              updatedAt: this.toTimestamp(nowIso),
            });
            return true;
          }),
        { maxAttempts: 3, baseDelayMs: 20, maxDelayMs: 300 }
      );
      if (promoOutcome.value) expiredCreditsCount += 1;
    }

    // 7C. Process due / retryable / stale-lease Account Deletion requests via unified maintenance worker
    let deletionSweep: AccountDeletionSweepSummary = {
      processedDeletionsCount: 0,
      completedDeletionsCount: 0,
      blockedDeletionsCount: 0,
      retriedDeletionsCount: 0,
      failedDeletionsCount: 0,
      skippedDeletionsCount: 0,
      hasMoreDeletions: false,
    };
    if (this.accountDeletionService) {
      deletionSweep = await this.accountDeletionService.processDueDeletions({
        workerId: `${params.mode.toLowerCase()}:${runId}`,
        batchLimit,
        nowIso,
      });
    }

    const hasMore = hasMoreJobs || hasMorePromos || deletionSweep.hasMoreDeletions;

    // 7D. Record durable COMPLETED maintenance run + immutable audit log
    const auditId = `aud_maint_${shortSha256(`${runId}:${nowIso}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);
    const reconciliationIdsList = Array.from(reconciliationJobIds);
    await this.db.runTransaction(async (tx) => {
      tx.set(runRef, {
        id: runId,
        actorId: authAndReplay.actorId,
        triggerSource: params.mode,
        idempotencyKey: idemKey || runId,
        status: 'COMPLETED',
        expiredJobsCount,
        releasedReservationsCount,
        reconciliationFlaggedCount,
        reconciliationJobIds: reconciliationIdsList,
        expiredCreditsCount,
        processedDeletionsCount: deletionSweep.processedDeletionsCount,
        completedDeletionsCount: deletionSweep.completedDeletionsCount,
        blockedDeletionsCount: deletionSweep.blockedDeletionsCount,
        retriedDeletionsCount: deletionSweep.retriedDeletionsCount,
        failedDeletionsCount: deletionSweep.failedDeletionsCount,
        hasMoreDeletions: deletionSweep.hasMoreDeletions,
        cursorJobId: nextCursorJobId,
        cursorPromoId: nextCursorPromoId,
        nextCursorJob,
        nextCursorPromo,
        hasMore,
        executedAt: this.toTimestamp(nowIso),
        completedAt: this.toTimestamp(nowIso),
      });
      tx.set(auditRef, {
        id: auditId,
        actorId: authAndReplay.actorId,
        action:
          params.mode === 'SCHEDULER' ? 'SCHEDULED_MAINTENANCE_RUN' : 'ADMIN_MAINTENANCE_RUN',
        targetType: 'SYSTEM',
        targetId: runId,
        summary: `Maintenance run ${runId} (${params.mode}): expiredJobs=${expiredJobsCount}, releasedReservations=${releasedReservationsCount}, reconciliationFlagged=${reconciliationFlaggedCount}, expiredPromotions=${expiredCreditsCount}, deletionsProcessed=${deletionSweep.processedDeletionsCount} (completed=${deletionSweep.completedDeletionsCount}, blocked=${deletionSweep.blockedDeletionsCount}, failed=${deletionSweep.failedDeletionsCount}), hasMore=${hasMore}.`,
        createdAt: this.toTimestamp(nowIso),
      });
    });

    return {
      ok: true,
      httpStatus: 200,
      data: {
        runId,
        duplicate: false,
        resumed: authAndReplay.resumed,
        expiredJobsCount,
        releasedReservationsCount,
        reconciliationFlaggedCount,
        reconciliationJobIds: reconciliationIdsList,
        expiredCreditsCount,
        processedDeletionsCount: deletionSweep.processedDeletionsCount,
        completedDeletionsCount: deletionSweep.completedDeletionsCount,
        blockedDeletionsCount: deletionSweep.blockedDeletionsCount,
        retriedDeletionsCount: deletionSweep.retriedDeletionsCount,
        failedDeletionsCount: deletionSweep.failedDeletionsCount,
        hasMoreDeletions: deletionSweep.hasMoreDeletions,
        cursorJobId: nextCursorJobId,
        cursorPromoId: nextCursorPromoId,
        nextCursorJob,
        nextCursorPromo,
        hasMore,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 8. Paymob Reversal Shortfall Lifecycle Reconciliation (Phase 4)
  //    Supports partial or full recovery via WALLET_DEBIT or EXTERNAL_SETTLEMENT.
  //    Enforces RBAC, idempotency, anti-over-recovery, wallet solvency
  //    (never invades reservedBalance), atomic closure ONLY when outstanding === 0,
  //    and immutable audit logs.
  // ---------------------------------------------------------------------------

  async reconcileReversalShortfall(params: {
    actor: AdminActorIdentity;
    paymentId: string;
    recoveryAmountEgp: number;
    recoverySource: ShortfallRecoverySource;
    idempotencyKey: string;
    note?: string;
    nowIso?: string;
  }): Promise<AdminOpResult<ReconcileShortfallResult>> {
    const paymentId = (params.paymentId ?? '').trim();
    if (!VALID_ID_REGEX.test(paymentId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_PAYMENT_ID',
        messageEn: 'Invalid paymentId format.',
        messageAr: 'معرف الدفعة غير صالح.',
      };
    }

    const recoveryCents = toPiastresStrict(params.recoveryAmountEgp);
    if (recoveryCents === null || recoveryCents <= 0) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_RECOVERY_AMOUNT',
        messageEn: 'recoveryAmountEgp must be a finite positive number.',
        messageAr: 'مبلغ الاسترداد يجب أن يكون رقماً موجباً صالحاً.',
      };
    }

    if (params.recoverySource !== 'WALLET_DEBIT' && params.recoverySource !== 'EXTERNAL_SETTLEMENT') {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_RECOVERY_SOURCE',
        messageEn: 'recoverySource must be WALLET_DEBIT or EXTERNAL_SETTLEMENT.',
        messageAr: 'مصدر استرداد العجز يجب أن يكون WALLET_DEBIT أو EXTERNAL_SETTLEMENT.',
      };
    }

    const idemKey = clampString(params.idempotencyKey, 128);
    if (!idemKey) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        messageEn: 'idempotencyKey is required for shortfall reconciliation.',
        messageAr: 'مفتاح عدم التكرار مطلوب لتسوية العجز.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowTs = this.toTimestamp(nowIso);
    const note =
      clampString(params.note, 240) ||
      `Shortfall recovery (${fromPiastresStrict(recoveryCents)} EGP via ${params.recoverySource})`;
    const recoveryHash = shortSha256(`${paymentId}:${idemKey}`, 24);
    const recoveryId = `sfrec_${recoveryHash}`;
    const payloadHash = shortSha256(
      `${paymentId}|${recoveryCents}|${params.recoverySource}`,
      32
    );

    const shortfallRef = this.db.doc(`reversal_shortfalls/${paymentId}`);
    const recoveryRef = this.db.doc(`reversal_shortfalls/${paymentId}/recoveries/${recoveryId}`);
    const auditRef = this.db.doc(`audit_logs/aud_${recoveryId}`);

    const retryRes = await runWithContentionRetry<AdminOpResult<ReconcileShortfallResult>>(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'wallet:manage');
          if (!authz.ok) return authz;

          const [shortfallSnap, existingRecoverySnap] = await Promise.all([
            tx.get(shortfallRef),
            tx.get(recoveryRef),
          ]);

          if (!shortfallSnap.exists || !shortfallSnap.data()) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'SHORTFALL_NOT_FOUND',
              messageEn: `No reversal shortfall record exists for payment "${paymentId}".`,
              messageAr: 'لا يوجد سجل عجز مطابق لهذا المعرف.',
            };
          }

          const sf = shortfallSnap.data()!;
          const userId = typeof sf.userId === 'string' ? sf.userId.trim() : '';
          if (!VALID_ID_REGEX.test(userId)) {
            return {
              ok: false as const,
              httpStatus: 500,
              code: 'CORRUPT_SHORTFALL_RECORD',
              messageEn: 'Shortfall record is missing a valid userId.',
              messageAr: 'سجل العجز يفتقد معرف مستخدم صالح.',
            };
          }

          // Read wallet BEFORE any writes (required when WALLET_DEBIT or for snapshot reporting)
          const walletRef = this.db.doc(`wallets/${userId}`);
          const ledgerEntryId =
            params.recoverySource === 'WALLET_DEBIT' ? `led_${recoveryId}` : null;
          const ledgerRef = ledgerEntryId
            ? this.db.doc(`wallets/${userId}/ledgers/${ledgerEntryId}`)
            : null;
          const [walletSnap, existingLedgerSnap] = await Promise.all([
            tx.get(walletRef),
            ledgerRef ? tx.get(ledgerRef) : Promise.resolve(null),
          ]);

          const walletCheck = extractValidWalletCents(
            walletSnap.exists ? walletSnap.data() : undefined
          );

          const originalCents =
            toPiastresStrict(sf.originalAmountEgp) ??
            toPiastresStrict(sf.requestedAmountEgp) ??
            0;
          const reversedCents =
            toPiastresStrict(sf.reversedAmountEgp) ??
            toPiastresStrict(sf.requestedAmountEgp) ??
            originalCents;
          const prevRecoveredCents = toPiastresStrict(sf.recoveredAmountEgp) ?? 0;
          const prevOutstandingCents =
            toPiastresStrict(sf.outstandingAmountEgp) ??
            toPiastresStrict(sf.shortfallAmountEgp) ??
            Math.max(0, reversedCents - prevRecoveredCents);

          // Idempotent replay check
          if (existingRecoverySnap.exists && existingRecoverySnap.data()) {
            const recData = existingRecoverySnap.data()!;
            if (recData.payloadHash !== payloadHash) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'IDEMPOTENCY_KEY_CONFLICT',
                messageEn:
                  'idempotencyKey was already used for a different shortfall recovery amount or source.',
                messageAr: 'مفتاح عدم التكرار مستخدم بالفعل لعملية تسوية مختلفة.',
              };
            }
            const existingStatus: ReversalShortfallStatus =
              sf.status === 'RECOVERED'
                ? 'RECOVERED'
                : sf.status === 'PARTIALLY_RECOVERED'
                  ? 'PARTIALLY_RECOVERED'
                  : 'OPEN_SHORTFALL';
            return {
              ok: true as const,
              httpStatus: 200,
              data: {
                paymentId,
                userId,
                recoveryId,
                recoverySource: params.recoverySource,
                duplicate: true,
                status: existingStatus,
                originalAmountEgp: fromPiastresStrict(originalCents),
                reversedAmountEgp: fromPiastresStrict(reversedCents),
                recoveredAmountEgp: fromPiastresStrict(prevRecoveredCents),
                outstandingAmountEgp: fromPiastresStrict(prevOutstandingCents),
                appliedRecoveryEgp: 0,
                ledgerEntryId:
                  typeof recData.ledgerEntryId === 'string' ? recData.ledgerEntryId : null,
                closedAt: sf.closedAt ? toIsoString(sf.closedAt, nowIso) : null,
                walletSnapshot: walletCheck.ok ? walletCheck.snapshot : null,
              },
            };
          }

          if (sf.status === 'RECOVERED' || prevOutstandingCents <= 0) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'SHORTFALL_ALREADY_RECOVERED',
              messageEn: `Shortfall for payment "${paymentId}" is already fully RECOVERED.`,
              messageAr: 'تم استرداد هذا العجز بالكامل مسبقاً.',
            };
          }

          // Strict anti-over-recovery guard
          if (recoveryCents > prevOutstandingCents) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'OVER_RECOVERY_FORBIDDEN',
              messageEn: `Recovery amount (${fromPiastresStrict(recoveryCents)} EGP) exceeds outstanding shortfall (${fromPiastresStrict(prevOutstandingCents)} EGP).`,
              messageAr: 'مبلغ الاسترداد يتجاوز العجز المتبقي.',
            };
          }

          let nextWalletSnap = walletCheck.ok ? walletCheck.snapshot : null;

          if (params.recoverySource === 'WALLET_DEBIT') {
            if (!walletCheck.ok) {
              return {
                ok: false as const,
                httpStatus: 400,
                code: walletCheck.code,
                messageEn: walletCheck.reason,
                messageAr: 'تعذر التحقق من سلامة رصيد المحفظة.',
              };
            }
            // NEVER invade reservedBalance! Only debit availableBalance!
            if (walletCheck.availableCents < recoveryCents) {
              return {
                ok: false as const,
                httpStatus: 400,
                code: 'INSUFFICIENT_AVAILABLE_BALANCE',
                messageEn: `Available balance (${fromPiastresStrict(walletCheck.availableCents)} EGP) is insufficient to recover ${fromPiastresStrict(recoveryCents)} EGP without invading reservedBalance.`,
                messageAr: 'الرصيد المتاح غير كافٍ لاسترداد العجز دون المساس بالرصيد المحجوز.',
              };
            }
            if (existingLedgerSnap?.exists) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'DUPLICATE_LEDGER_ENTRY',
                messageEn: 'Recovery ledger entry already exists.',
                messageAr: 'قيد الاسترداد موجود مسبقاً.',
              };
            }

            const nextBookCents = walletCheck.bookCents - recoveryCents;
            const nextAvailableCents = walletCheck.availableCents - recoveryCents;
            if (
              nextBookCents < 0 ||
              nextAvailableCents < 0 ||
              nextBookCents !== walletCheck.reservedCents + nextAvailableCents
            ) {
              return {
                ok: false as const,
                httpStatus: 500,
                code: 'WALLET_INVARIANT_VIOLATION',
                messageEn: 'Wallet invariant failed during shortfall recovery.',
                messageAr: 'انتهاك معادلة توازن المحفظة أثناء تسوية العجز.',
              };
            }

            nextWalletSnap = {
              bookBalance: fromPiastresStrict(nextBookCents),
              reservedBalance: fromPiastresStrict(walletCheck.reservedCents),
              availableBalance: fromPiastresStrict(nextAvailableCents),
            };

            tx.set(
              walletRef,
              {
                ownerId: userId,
                currency: 'EGP',
                bookBalance: nextWalletSnap.bookBalance,
                reservedBalance: nextWalletSnap.reservedBalance,
                availableBalance: nextWalletSnap.availableBalance,
                updatedAt: nowTs,
              },
              { merge: true }
            );

            tx.set(ledgerRef!, {
              id: ledgerEntryId,
              ownerId: userId,
              entryType: 'TECHNICAL_REFUND',
              amount: -fromPiastresStrict(recoveryCents),
              idempotencyKey: `shortfall_rec_${recoveryHash}`,
              note,
              createdAt: nowTs,
            });
          }

          const nextRecoveredCents = prevRecoveredCents + recoveryCents;
          const nextOutstandingCents = prevOutstandingCents - recoveryCents;
          const nextStatus: ReversalShortfallStatus =
            nextOutstandingCents === 0 ? 'RECOVERED' : 'PARTIALLY_RECOVERED';
          const closedAtIso = nextOutstandingCents === 0 ? nowIso : null;

          const existingLedgerRefs = Array.isArray(sf.recoveryLedgerEntryIds)
            ? sf.recoveryLedgerEntryIds.filter((x): x is string => typeof x === 'string')
            : [];
          const nextLedgerRefs = ledgerEntryId
            ? [...existingLedgerRefs, ledgerEntryId]
            : existingLedgerRefs;

          const existingRecoveryIds = Array.isArray(sf.recoveryIds)
            ? sf.recoveryIds.filter((x): x is string => typeof x === 'string')
            : [];
          const nextRecoveryIds = [...existingRecoveryIds, recoveryId];

          tx.set(shortfallRef, {
            ...sf,
            id: paymentId,
            paymentId,
            userId,
            originalAmountEgp: fromPiastresStrict(originalCents),
            reversedAmountEgp: fromPiastresStrict(reversedCents),
            requestedAmountEgp: fromPiastresStrict(reversedCents),
            recoveredAmountEgp: fromPiastresStrict(nextRecoveredCents),
            outstandingAmountEgp: fromPiastresStrict(nextOutstandingCents),
            shortfallAmountEgp: fromPiastresStrict(nextOutstandingCents),
            status: nextStatus,
            recoveryLedgerEntryIds: nextLedgerRefs,
            recoveryIds: nextRecoveryIds,
            closedAt: closedAtIso ? this.toTimestamp(closedAtIso) : null,
            closedBy: closedAtIso ? authz.actorId : null,
            updatedAt: nowTs,
          });

          tx.set(recoveryRef, {
            id: recoveryId,
            paymentId,
            userId,
            recoveryAmountEgp: fromPiastresStrict(recoveryCents),
            recoverySource: params.recoverySource,
            idempotencyKey: idemKey,
            payloadHash,
            ledgerEntryId,
            actorId: authz.actorId,
            note,
            createdAt: nowTs,
          });

          tx.set(auditRef, {
            id: `aud_${recoveryId}`,
            actorId: authz.actorId,
            action:
              nextStatus === 'RECOVERED'
                ? 'REVERSAL_SHORTFALL_RECOVERED'
                : 'REVERSAL_SHORTFALL_PARTIALLY_RECOVERED',
            targetType: 'REVERSAL_SHORTFALL',
            targetId: paymentId,
            summary: `Recovered ${fromPiastresStrict(recoveryCents)} EGP via ${params.recoverySource} for shortfall ${paymentId} (user=${userId}, outstanding=${fromPiastresStrict(nextOutstandingCents)} EGP, status=${nextStatus})`,
            createdAt: nowTs,
          });

          return {
            ok: true as const,
            httpStatus: 200,
            data: {
              paymentId,
              userId,
              recoveryId,
              recoverySource: params.recoverySource,
              duplicate: false,
              status: nextStatus,
              originalAmountEgp: fromPiastresStrict(originalCents),
              reversedAmountEgp: fromPiastresStrict(reversedCents),
              recoveredAmountEgp: fromPiastresStrict(nextRecoveredCents),
              outstandingAmountEgp: fromPiastresStrict(nextOutstandingCents),
              appliedRecoveryEgp: fromPiastresStrict(recoveryCents),
              ledgerEntryId,
              closedAt: closedAtIso,
              walletSnapshot: nextWalletSnap,
            },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    return retryRes.value;
  }

  /**
   * Trusted backend Admin SDK write path for `/promotions/{promoId}` — Temporary Free-Match Credits ONLY.
   * Zero coupon codes, zero FIXED_EGP discounts, zero bulk grants, zero post-grant revocation.
   * Supports granting 1..20 FREE_MATCH gift credits to CUSTOMER, PROVIDER, or BOTH roles for a
   * single user with explicit start/end validity window (`validFrom < validTo`), atomic
   * idempotency (`grantGroupId`), and immutable audit logging.
   */
  async grantPromotion(params: {
    actor: AdminActorIdentity;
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
    AdminOpResult<{
      duplicate: boolean;
      grantGroupId: string;
      grantedCount: number;
      promotions: PersistedPromotionRecord[];
      promotion: PersistedPromotionRecord;
    }>
  > {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const targetUserId = clampString(params.targetUserId, 128);
    const idemKey = clampString(params.idempotencyKey, 128);

    // Explicitly reject legacy coupon codes & FIXED_EGP discounts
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

    if (!targetUserId || !VALID_ID_REGEX.test(targetUserId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_USER_ID',
        messageEn: 'Invalid targetUserId.',
        messageAr: 'معرف المستخدم المستهدف غير صالح.',
      };
    }

    const audienceRaw = params.audience ?? params.targetRole;
    if (
      audienceRaw !== 'CUSTOMER' &&
      audienceRaw !== 'PROVIDER' &&
      audienceRaw !== 'BOTH'
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_AUDIENCE',
        messageEn: 'audience must be CUSTOMER, PROVIDER, or BOTH.',
        messageAr: 'الفئة المستهدفة يجب أن تكون CUSTOMER أو PROVIDER أو BOTH.',
      };
    }

    const quantity = Math.round(Number(params.quantity ?? 1));
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_QUANTITY',
        messageEn: 'quantity must be an integer between 1 and 20.',
        messageAr: 'عدد الطلبات المجانية يجب أن يكون رقماً صحيحاً بين 1 و20.',
      };
    }

    let validFromIso: string;
    let validToIso: string;
    if (params.validFrom || params.validTo) {
      const fromMs = params.validFrom ? Date.parse(params.validFrom) : nowMs;
      const toMs = params.validTo ? Date.parse(params.validTo) : NaN;
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'INVALID_VALIDITY',
          messageEn: 'validFrom must be strictly earlier than validTo.',
          messageAr: 'تاريخ البداية يجب أن يسبق تاريخ الانتهاء.',
        };
      }
      if (toMs <= nowMs) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'INVALID_VALIDITY',
          messageEn: 'validTo must be in the future.',
          messageAr: 'تاريخ الانتهاء يجب أن يكون في المستقبل.',
        };
      }
      if (toMs - fromMs > 366 * 86_400_000) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'INVALID_VALIDITY',
          messageEn: 'Validity window cannot exceed 365 days.',
          messageAr: 'مدة الصلاحية لا يمكن أن تتجاوز 365 يوماً.',
        };
      }
      validFromIso = new Date(fromMs).toISOString();
      validToIso = new Date(toMs).toISOString();
    } else {
      const validDays = Math.round(Number(params.validDays ?? 0));
      if (!Number.isFinite(validDays) || validDays < 1 || validDays > 365) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'INVALID_VALIDITY',
          messageEn: 'Provide validFrom/validTo dates or validDays between 1 and 365.',
          messageAr: 'يرجى تحديد تاريخي البداية والانتهاء أو مدة صلاحية بين 1 و365 يوماً.',
        };
      }
      validFromIso = nowIso;
      validToIso = new Date(nowMs + validDays * 86_400_000).toISOString();
    }

    if (idemKey.length < 3) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'MISSING_IDEMPOTENCY_KEY',
        messageEn: 'An idempotencyKey (min 3 characters) is mandatory when granting free-match credits.',
        messageAr: 'مفتاح عدم التكرار مطلوب عند منح رصيد المطابقة المجانية.',
      };
    }

    const note = clampString(params.note, 240) || null;
    const targetRoles: Array<'CUSTOMER' | 'PROVIDER'> =
      audienceRaw === 'BOTH' ? ['CUSTOMER', 'PROVIDER'] : [audienceRaw];
    const grantGroupId = `pgrp_${shortSha256(`${targetUserId}:${idemKey}`, 24)}`;
    const payloadHash = shortSha256(
      JSON.stringify({
        targetUserId,
        audience: audienceRaw,
        quantity,
        validFromIso,
        validToIso,
        note,
      }),
      32
    );

    const plannedItems: Array<{ promoId: string; role: 'CUSTOMER' | 'PROVIDER'; index: number }> = [];
    for (const role of targetRoles) {
      for (let i = 0; i < quantity; i += 1) {
        const promoId = `promo_${shortSha256(`${grantGroupId}:${role}:${i}`, 24)}`;
        plannedItems.push({ promoId, role, index: i });
      }
    }

    const userRef = this.db.doc(`users/${targetUserId}`);
    const auditRef = this.db.doc(`audit_logs/aud_${grantGroupId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'promotions:manage');
          if (!authz.ok) return authz;

          const [userSnap, ...existingPromoSnaps] = await Promise.all([
            tx.get(userRef),
            ...plannedItems.map((item) => tx.get(this.db.doc(`promotions/${item.promoId}`))),
          ]);

          const firstExistingSnap = existingPromoSnaps[0];
          if (firstExistingSnap?.exists && firstExistingSnap.data()) {
            const firstExisting = firstExistingSnap.data()!;
            if (firstExisting.payloadHash && firstExisting.payloadHash !== payloadHash) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'IDEMPOTENCY_KEY_CONFLICT',
                messageEn: `Idempotency key "${idemKey}" was already used with different grant parameters.`,
                messageAr: 'مفتاح عدم التكرار مستخدم مسبقاً ببيانات هدية مختلفة.',
              };
            }
            const replayedPromos: PersistedPromotionRecord[] = [];
            for (let i = 0; i < existingPromoSnaps.length; i += 1) {
              const snap = existingPromoSnaps[i];
              if (!snap?.exists || !snap.data()) continue;
              replayedPromos.push(
                this.deserializePromotion(plannedItems[i].promoId, snap.data()!, nowIso)
              );
            }
            return {
              ok: true as const,
              httpStatus: 200,
              data: {
                duplicate: true,
                grantGroupId,
                grantedCount: replayedPromos.length,
                promotions: replayedPromos,
                promotion: replayedPromos[0],
              },
            };
          }

          if (!userSnap.exists || !userSnap.data()) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'USER_NOT_FOUND',
              messageEn: `Target user "${targetUserId}" was not found.`,
              messageAr: 'المستخدم المستهدف غير موجود.',
            };
          }

          const targetAccountStatus = normalizeAccountStatus(userSnap.data()!.accountStatus);
          if (isDeletionLifecycleStatus(targetAccountStatus)) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'ACCOUNT_DELETION_LOCKED',
              messageEn: `Cannot grant promotion credits to account "${targetUserId}" because it is in deletion lifecycle state "${targetAccountStatus}".`,
              messageAr: `لا يمكن منح هدايا أو عروض لهذا الحساب لأنه في حالة الحذف (${targetAccountStatus}).`,
            };
          }

          const nowTs = this.toTimestamp(nowIso);
          const validFromTs = this.toTimestamp(validFromIso);
          const validToTs = this.toTimestamp(validToIso);
          const createdPromotions: PersistedPromotionRecord[] = [];

          for (const item of plannedItems) {
            const defaultTitleAr =
              item.role === 'CUSTOMER'
                ? 'هدية مطابقة مجانية — طلب مجاني للعميل'
                : 'هدية مطابقة مجانية — استقبال طلب مجاني للصنايعي';
            const defaultTitleEn =
              item.role === 'CUSTOMER'
                ? 'Free-Match Gift Credit (Customer)'
                : 'Free-Match Gift Credit (Provider)';
            const titleAr = clampString(params.titleAr, 140) || defaultTitleAr;
            const titleEn = clampString(params.titleEn, 140) || defaultTitleEn;

            tx.set(this.db.doc(`promotions/${item.promoId}`), {
              id: item.promoId,
              targetRole: item.role,
              targetUserId,
              discountType: 'FREE_MATCH',
              titleAr,
              titleEn,
              ...(note ? { note } : {}),
              grantGroupId,
              status: 'ACTIVE',
              validFrom: validFromTs,
              validTo: validToTs,
              idempotencyKey: idemKey,
              payloadHash,
              grantedBy: authz.actorId,
              createdAt: nowTs,
              updatedAt: nowTs,
            });

            createdPromotions.push({
              id: item.promoId,
              targetRole: item.role,
              targetUserId,
              discountType: 'FREE_MATCH',
              titleAr,
              titleEn,
              note,
              grantGroupId,
              status: 'ACTIVE',
              validFrom: validFromIso,
              validTo: validToIso,
              usedAt: null,
              usedOnMatchId: null,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }

          tx.set(auditRef, {
            id: `aud_${grantGroupId}`,
            actorId: authz.actorId,
            action: 'PROMOTION_GRANTED',
            targetType: 'PROMOTION',
            targetId: grantGroupId,
            summary: `Admin ${authz.actorId} granted ${createdPromotions.length} temporary FREE_MATCH gift credit(s) (audience=${audienceRaw}, qty=${quantity}) to ${targetUserId} valid ${validFromIso}..${validToIso}.`,
            createdAt: nowTs,
          });

          return {
            ok: true as const,
            httpStatus: 201,
            data: {
              duplicate: false,
              grantGroupId,
              grantedCount: createdPromotions.length,
              promotions: createdPromotions,
              promotion: createdPromotions[0],
            },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    return retryRes.value;
  }

  private deserializePromotion(
    id: string,
    d: Record<string, unknown>,
    fallbackIso: string
  ): PersistedPromotionRecord {
    const targetRole: 'CUSTOMER' | 'PROVIDER' =
      d.targetRole === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER';
    const status: 'ACTIVE' | 'USED' | 'EXPIRED' =
      d.status === 'USED' || d.status === 'EXPIRED' ? d.status : 'ACTIVE';
    return {
      id,
      targetRole,
      targetUserId: String(d.targetUserId ?? ''),
      discountType: 'FREE_MATCH',
      titleAr:
        typeof d.titleAr === 'string' && d.titleAr.trim()
          ? d.titleAr.trim()
          : targetRole === 'CUSTOMER'
            ? 'هدية مطابقة مجانية — طلب مجاني للعميل'
            : 'هدية مطابقة مجانية — استقبال طلب مجاني للصنايعي',
      titleEn:
        typeof d.titleEn === 'string' && d.titleEn.trim()
          ? d.titleEn.trim()
          : targetRole === 'CUSTOMER'
            ? 'Free-Match Gift Credit (Customer)'
            : 'Free-Match Gift Credit (Provider)',
      note: typeof d.note === 'string' && d.note.trim() ? d.note.trim() : null,
      grantGroupId:
        typeof d.grantGroupId === 'string' && d.grantGroupId.trim() ? d.grantGroupId.trim() : null,
      status,
      validFrom: toIsoString(d.validFrom, fallbackIso),
      validTo: toIsoString(d.validTo, fallbackIso),
      usedAt: d.usedAt ? toIsoString(d.usedAt, fallbackIso) : null,
      usedOnMatchId:
        typeof d.usedOnMatchId === 'string' && d.usedOnMatchId.trim()
          ? d.usedOnMatchId.trim()
          : null,
      createdAt: toIsoString(d.createdAt, fallbackIso),
      updatedAt: toIsoString(d.updatedAt, fallbackIso),
    };
  }

  private async verifyActorForRead(
    actor: AdminActorIdentity,
    requiredPermission: AdminPermission
  ): Promise<
    | { ok: true; actorId: string; role: AdminRole }
    | { ok: false; httpStatus: number; code: string; messageEn: string; messageAr: string }
  > {
    if (!actor || !actor.uid || !VALID_ID_REGEX.test(actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required.',
        messageAr: 'يجب تسجيل الدخول.',
      };
    }
    const [ownershipSnap, adminSnap, userSnap] = await Promise.all([
      this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH).get(),
      this.db.doc(`admins/${actor.uid}`).get(),
      this.db.doc(`users/${actor.uid}`).get(),
    ]);
    const authz = resolveAuthoritativeAdminRoleFromSnapshots({
      actor,
      ownershipSnap,
      actorAdminSnap: adminSnap,
      actorUserSnap: userSnap,
      requiredPermission,
    });
    if (!authz.ok) return authz;
    return { ok: true, actorId: actor.uid, role: authz.data.role };
  }

  // ---------------------------------------------------------------------------
  // 9. Authoritative Admin READ Endpoints (AUD-02)
  // ---------------------------------------------------------------------------

  async getOverview(params: {
    actor: AdminActorIdentity;
    nowIso?: string;
  }): Promise<AdminOpResult<AdminOverviewSummary>> {
    const authz = await this.verifyActorForRead(params.actor, 'audit:read');
    if (!authz.ok) return authz;
    const nowIso = params.nowIso ?? new Date().toISOString();

    const [
      settingsSnap,
      payCfgSnap,
      accountsCount,
      openJobsCount,
      activePromoDocs,
      openShortfallCount,
      partiallyRecoveredShortfallCount,
      pendingCategoryRequestsCount,
      pendingReclassReviewCount,
      pendingReclassConfirmCount,
      pendingReclassConsentCount,
      completedMatchesCount,
      suspendedAccountsCount,
    ] = await Promise.all([
      this.db.doc('platform_settings/global').get(),
      this.db.doc('platform_settings/payment_config').get(),
      countQueryDocs(() => this.db.collection('users')),
      countQueryDocs(() => this.db.collection('jobs').where('status', '==', 'OPEN')),
      paginateAllCollectionDocs(() =>
        this.db.collection('promotions').where('status', '==', 'ACTIVE')
      ),
      countQueryDocs(() =>
        this.db.collection('reversal_shortfalls').where('status', '==', 'OPEN_SHORTFALL')
      ),
      countQueryDocs(() =>
        this.db.collection('reversal_shortfalls').where('status', '==', 'PARTIALLY_RECOVERED')
      ),
      countQueryDocs(() =>
        this.db.collection('category_requests').where('status', '==', 'PENDING_REVIEW')
      ),
      countQueryDocs(() =>
        this.db.collection('reclassification_requests').where('status', '==', 'PENDING_REVIEW')
      ),
      countQueryDocs(() =>
        this.db
          .collection('reclassification_requests')
          .where('status', '==', 'AWAITING_PROVIDER_CONFIRMATION')
      ),
      countQueryDocs(() =>
        this.db
          .collection('reclassification_requests')
          .where('status', '==', 'AWAITING_PROVIDER_CONSENT')
      ),
      countQueryDocs(() => this.db.collection('matches')),
      countQueryDocs(() => this.db.collection('users').where('accountStatus', '==', 'SUSPENDED')),
    ]);

    const sd = settingsSnap.exists ? settingsSnap.data() ?? {} : {};
    const settings: PersistedPlatformSettingsRecord = {
      jobOpenWindowMinutes: Number(
        sd.jobOpenWindowMinutes ?? DEFAULT_PLATFORM_SETTINGS.jobOpenWindowMinutes
      ),
      maxOpenWindowMinutes: Number(
        sd.maxOpenWindowMinutes ?? DEFAULT_PLATFORM_SETTINGS.maxOpenWindowMinutes
      ),
      communicationWindowHours: Number(
        sd.communicationWindowHours ?? DEFAULT_PLATFORM_SETTINGS.communicationWindowHours
      ),
      minTopUpEgp: Number(sd.minTopUpEgp ?? DEFAULT_PLATFORM_SETTINGS.minTopUpEgp),
      defaultCustomerFeeEgp: Number(
        sd.defaultCustomerFeeEgp ?? DEFAULT_PLATFORM_SETTINGS.defaultCustomerFeeEgp
      ),
      defaultProviderFeeEgp: Number(
        sd.defaultProviderFeeEgp ?? DEFAULT_PLATFORM_SETTINGS.defaultProviderFeeEgp
      ),
      defaultCommercialFeeEgp: Number(
        sd.defaultCommercialFeeEgp ?? DEFAULT_PLATFORM_SETTINGS.defaultCommercialFeeEgp
      ),
      updatedAt: toIsoString(sd.updatedAt, nowIso),
      updatedBy: typeof sd.updatedBy === 'string' ? sd.updatedBy : 'system',
    };

    const pd = payCfgSnap.exists ? payCfgSnap.data() ?? {} : {};
    const paymentConfig: PersistedPaymentGatewayConfig = {
      cardEnabled:
        typeof pd.cardEnabled === 'boolean'
          ? pd.cardEnabled
          : DEFAULT_PAYMENT_GATEWAY_CONFIG.cardEnabled,
      walletEnabled:
        typeof pd.walletEnabled === 'boolean'
          ? pd.walletEnabled
          : DEFAULT_PAYMENT_GATEWAY_CONFIG.walletEnabled,
      minTopUpEgp: Number(settings.minTopUpEgp ?? pd.minTopUpEgp ?? DEFAULT_MIN_TOPUP_EGP),
      maxTopUpEgp: Number(pd.maxTopUpEgp ?? DEFAULT_MAX_TOPUP_EGP),
      sandboxNoticeEn:
        typeof pd.sandboxNoticeEn === 'string' && pd.sandboxNoticeEn.trim()
          ? pd.sandboxNoticeEn.trim()
          : DEFAULT_PAYMENT_GATEWAY_CONFIG.sandboxNoticeEn,
      sandboxNoticeAr:
        typeof pd.sandboxNoticeAr === 'string' && pd.sandboxNoticeAr.trim()
          ? pd.sandboxNoticeAr.trim()
          : DEFAULT_PAYMENT_GATEWAY_CONFIG.sandboxNoticeAr,
      updatedAt: toIsoString(pd.updatedAt, nowIso),
      updatedBy: typeof pd.updatedBy === 'string' ? pd.updatedBy : 'system',
    };

    const openShortfalls = openShortfallCount + partiallyRecoveredShortfallCount;
    const activePromotions = activePromoDocs.filter(
      (d) => d.data()?.discountType === 'FREE_MATCH'
    ).length;

    return {
      ok: true,
      httpStatus: 200,
      data: {
        settings,
        paymentConfig,
        paymentRuntimeStatus: getPublicPaymobConfigStatus(this.envSource(), {
          ...paymentConfig,
          minTopUpEgp: settings.minTopUpEgp,
        }),
        counts: {
          accounts: accountsCount,
          openJobs: openJobsCount,
          activePromotions,
          openShortfalls,
          pendingCategoryRequests: pendingCategoryRequestsCount,
          pendingReclassifications:
            pendingReclassReviewCount + pendingReclassConfirmCount + pendingReclassConsentCount,
          completedMatches: completedMatchesCount,
          suspendedAccounts: suspendedAccountsCount,
        },
      },
    };
  }

  async listAccounts(params: {
    actor: AdminActorIdentity;
    role?: string;
    status?: string;
    search?: string;
    limit?: number;
    cursor?: string;
  }): Promise<
    AdminOpResult<{
      accounts: AdminAccountSummaryRecord[];
      nextCursor?: string | null;
      hasMore?: boolean;
    }>
  > {
    const authz = await this.verifyActorForRead(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    const fallbackIso = new Date().toISOString();
    const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(params.limit ?? 50) || 50)));
    const searchQ = (params.search ?? '').trim().toLowerCase();
    const roleFilter = (params.role ?? '').trim().toUpperCase();
    const statusFilter = (params.status ?? '').trim().toUpperCase();
    const hasRoleFilter = Boolean(roleFilter && roleFilter !== 'ALL');
    const hasStatusFilter = Boolean(statusFilter && statusFilter !== 'ALL');
    const rawCursor = clampString(params.cursor, 128);
    let cursorDocId: string | null = rawCursor && VALID_ID_REGEX.test(rawCursor) ? rawCursor : null;

    const buildUserScanQuery = () => {
      let q: FirestoreQueryLike = this.db.collection('users');
      if (hasRoleFilter && !hasStatusFilter) {
        q = q.where('role', '==', roleFilter);
      } else if (hasStatusFilter && !hasRoleFilter) {
        q = q.where('accountStatus', '==', statusFilter);
      }
      if (typeof q.orderBy === 'function') {
        q = q.orderBy('__name__', 'asc');
      }
      return q;
    };

    const accounts: AdminAccountSummaryRecord[] = [];
    let hasMore = false;
    let lastAcceptedUid: string | null = null;
    const batchSize = hasRoleFilter || hasStatusFilter || Boolean(searchQ) ? 100 : safeLimit + 1;
    const MAX_SCAN_PAGES = 20;

    for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
      let q = buildUserScanQuery();
      if (cursorDocId !== null && typeof q.startAfter === 'function') {
        q = q.startAfter(cursorDocId);
      }
      if (typeof q.limit === 'function') {
        q = q.limit(batchSize);
      }
      const snap = await q.get();
      const userDocs = snap.docs.filter((d) => Boolean(d.data()));
      if (userDocs.length === 0) break;

      const [privSnaps, walletSnaps] = await Promise.all([
        readDocSnapshotsChunked(
          this.db,
          userDocs.map((d) => this.db.doc(`users/${d.id}/private/info`)),
          100
        ),
        readDocSnapshotsChunked(
          this.db,
          userDocs.map((d) => this.db.doc(`wallets/${d.id}`)),
          100
        ),
      ]);

      for (let idx = 0; idx < userDocs.length; idx += 1) {
        const doc = userDocs[idx];
        const ud = doc.data()!;
        const pd = privSnaps[idx]?.exists ? privSnaps[idx].data() ?? {} : {};
        const wd = walletSnaps[idx]?.exists ? walletSnaps[idx].data() ?? {} : {};
        const role: 'CUSTOMER' | 'PROVIDER' | 'ADMIN' =
          ud.role === 'PROVIDER' ? 'PROVIDER' : ud.role === 'ADMIN' ? 'ADMIN' : 'CUSTOMER';
        const accountStatus: AccountStatus = normalizeAccountStatus(ud.accountStatus);
        const wCheck = extractValidWalletCents(wd);
        const item: AdminAccountSummaryRecord = {
          uid: doc.id,
          displayName: String(ud.displayName ?? doc.id),
          email: typeof pd.email === 'string' ? pd.email : '',
          phone: typeof pd.phone === 'string' ? pd.phone : '',
          role,
          accountStatus,
          kycStatus: typeof ud.kycStatus === 'string' ? ud.kycStatus : 'DRAFT',
          profileReviewStatus:
            typeof ud.profileReviewStatus === 'string' ? ud.profileReviewStatus : 'APPROVED',
          suspensionReasonVisible:
            typeof pd.suspensionReasonVisible === 'string' ? pd.suspensionReasonVisible : null,
          providerType:
            typeof ud.providerType === 'string' ? (ud.providerType as ProviderType) : undefined,
          activityType:
            typeof ud.activityType === 'string' ? (ud.activityType as ActivityType) : undefined,
          primaryCategoryId:
            typeof pd.primaryCategoryId === 'string' ? pd.primaryCategoryId : undefined,
          secondaryCategoryIds: Array.isArray(pd.secondaryCategoryIds)
            ? pd.secondaryCategoryIds.filter((x): x is string => typeof x === 'string')
            : undefined,
          workRegionIds: Array.isArray(pd.workRegionIds)
            ? pd.workRegionIds.filter((x): x is string => typeof x === 'string')
            : undefined,
          isAvailable: typeof ud.isAvailable === 'boolean' ? ud.isAvailable : undefined,
          wallet: wCheck.ok
            ? wCheck.snapshot
            : { bookBalance: 0, reservedBalance: 0, availableBalance: 0 },
          createdAt: toIsoString(ud.createdAt, fallbackIso),
          updatedAt: toIsoString(ud.updatedAt, fallbackIso),
        };

        if (hasRoleFilter && item.role !== roleFilter) continue;
        if (hasStatusFilter && item.accountStatus !== statusFilter) continue;
        if (
          searchQ &&
          !item.uid.toLowerCase().includes(searchQ) &&
          !item.displayName.toLowerCase().includes(searchQ) &&
          !item.email.toLowerCase().includes(searchQ) &&
          !item.phone.toLowerCase().includes(searchQ)
        ) {
          continue;
        }

        if (accounts.length >= safeLimit) {
          hasMore = true;
          break;
        }
        accounts.push(item);
        lastAcceptedUid = item.uid;
      }

      if (hasMore || snap.docs.length < batchSize) {
        break;
      }
      const lastRawId = snap.docs[snap.docs.length - 1]?.id;
      if (!lastRawId || lastRawId === cursorDocId || typeof q.startAfter !== 'function') {
        break;
      }
      cursorDocId = lastRawId;
    }

    return {
      ok: true,
      httpStatus: 200,
      data: {
        accounts,
        nextCursor: hasMore && lastAcceptedUid ? lastAcceptedUid : null,
        hasMore,
      },
    };
  }

  async listFeeConfigs(params: {
    actor: AdminActorIdentity;
  }): Promise<AdminOpResult<{ feeConfigs: PersistedFeeConfigRecord[] }>> {
    const authz = await this.verifyActorForRead(params.actor, 'fees:manage');
    if (!authz.ok) return authz;
    const fallbackIso = new Date().toISOString();
    const [feeDocs, settingsSnap] = await Promise.all([
      paginateAllCollectionDocs(() => this.db.collection('fee_configs')),
      this.db.doc('platform_settings/global').get(),
    ]);
    const map = new Map<string, PersistedFeeConfigRecord>();
    const activeDocs = feeDocs.filter((d) => Boolean(d.data()) && !d.data()!.deleted);
    if (feeDocs.length === 0 && !settingsSnap.exists) {
      const seed = createInitialMarketplaceState();
      for (const fc of seed.feeConfigs) {
        const docId = buildFeeConfigDocId({
          side: fc.side,
          scope: fc.scope,
          categoryId: fc.categoryId,
          activityType: fc.activityType,
        });
        map.set(docId, {
          id: docId,
          side: fc.side,
          scope: fc.scope,
          categoryId: fc.categoryId,
          activityType: fc.activityType,
          amountEgp: fc.amountEgp,
          updatedAt: fc.updatedAt,
          updatedBy: 'seed',
        });
      }
    }
    for (const d of activeDocs) {
      const data = d.data()!;
      map.set(d.id, {
        id: d.id,
        side: data.side === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER',
        scope:
          data.scope === 'CATEGORY_OVERRIDE' ||
          data.scope === 'PARENT_OVERRIDE' ||
          data.scope === 'ACTIVITY_DEFAULT'
            ? data.scope
            : 'GENERAL_DEFAULT',
        categoryId: typeof data.categoryId === 'string' ? data.categoryId : null,
        activityType:
          data.activityType === 'SERVICES' || data.activityType === 'PRODUCTS_AND_GOODS'
            ? data.activityType
            : null,
        amountEgp: Number(data.amountEgp ?? 20),
        updatedAt: toIsoString(data.updatedAt, fallbackIso),
        updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : 'admin',
      });
    }
    return { ok: true, httpStatus: 200, data: { feeConfigs: Array.from(map.values()) } };
  }

  async listAuditLogs(params: {
    actor: AdminActorIdentity;
    limit?: number;
  }): Promise<AdminOpResult<{ auditLogs: AdminAuditLogRecord[] }>> {
    const authz = await this.verifyActorForRead(params.actor, 'audit:read');
    if (!authz.ok) return authz;
    const fallbackIso = new Date().toISOString();
    const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(params.limit ?? 50) || 50)));
    const snap = await this.db
      .collection('audit_logs')
      .orderBy('createdAt', 'desc')
      .limit(safeLimit)
      .get();
    const auditLogs: AdminAuditLogRecord[] = snap.docs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const data = d.data()!;
        return {
          id: typeof data.id === 'string' ? data.id : d.id,
          actorId: String(data.actorId ?? ''),
          action: String(data.action ?? ''),
          targetType: String(data.targetType ?? ''),
          targetId: String(data.targetId ?? ''),
          summary: String(data.summary ?? ''),
          createdAt: toIsoString(data.createdAt, fallbackIso),
        };
      });
    return { ok: true, httpStatus: 200, data: { auditLogs } };
  }

  async listPromotions(params: {
    actor: AdminActorIdentity;
    targetUserId?: string;
    status?: string;
    limit?: number;
  }): Promise<AdminOpResult<{ promotions: PersistedPromotionRecord[] }>> {
    const authz = await this.verifyActorForRead(params.actor, 'promotions:manage');
    if (!authz.ok) return authz;
    const fallbackIso = new Date().toISOString();
    const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(params.limit ?? 50) || 50)));
    const cleanTargetUid = clampString(params.targetUserId, 128);
    const snap = cleanTargetUid
      ? await this.db
          .collection('promotions')
          .where('targetUserId', '==', cleanTargetUid)
          .limit(safeLimit)
          .get()
      : await this.db.collection('promotions').orderBy('createdAt', 'desc').limit(safeLimit).get();
    const statusFilter = (params.status ?? '').trim().toUpperCase();

    const promotions = snap.docs
      .filter((d) => {
        const data = d.data();
        if (!data || data.discountType !== 'FREE_MATCH') return false;
        if (statusFilter && statusFilter !== 'ALL' && String(data.status ?? '') !== statusFilter) {
          return false;
        }
        return true;
      })
      .map((d) => this.deserializePromotion(d.id, d.data()!, fallbackIso))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return { ok: true, httpStatus: 200, data: { promotions } };
  }

  async listShortfalls(params: {
    actor: AdminActorIdentity;
    limit?: number;
  }): Promise<AdminOpResult<{ shortfalls: AdminShortfallRecord[] }>> {
    const authz = await this.verifyActorForRead(params.actor, 'wallet:manage');
    if (!authz.ok) return authz;
    const fallbackIso = new Date().toISOString();
    const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(params.limit ?? 50) || 50)));
    const docs = await paginateAllCollectionDocs(() => this.db.collection('reversal_shortfalls'));
    const shortfalls: AdminShortfallRecord[] = docs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const data = d.data()!;
        const status: ReversalShortfallStatus =
          data.status === 'RECOVERED'
            ? 'RECOVERED'
            : data.status === 'PARTIALLY_RECOVERED'
              ? 'PARTIALLY_RECOVERED'
              : 'OPEN_SHORTFALL';
        return {
          paymentId: typeof data.paymentId === 'string' ? data.paymentId : d.id,
          userId: String(data.userId ?? ''),
          status,
          originalAmountEgp: Number(data.originalAmountEgp ?? 0),
          reversedAmountEgp: Number(data.reversedAmountEgp ?? 0),
          recoveredAmountEgp: Number(data.recoveredAmountEgp ?? 0),
          outstandingAmountEgp: Number(data.outstandingAmountEgp ?? 0),
          createdAt: toIsoString(data.createdAt, fallbackIso),
          updatedAt: toIsoString(data.updatedAt, fallbackIso),
          closedAt: data.closedAt ? toIsoString(data.closedAt, fallbackIso) : null,
        };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, safeLimit);
    return { ok: true, httpStatus: 200, data: { shortfalls } };
  }

  async listCategories(params: {
    actor: AdminActorIdentity;
  }): Promise<AdminOpResult<{ categories: ServiceCategory[] }>> {
    const authz = await this.verifyActorForRead(params.actor, 'settings:manage');
    if (!authz.ok) return authz;
    const seed = createInitialMarketplaceState();
    const [catDocs, tombSnap] = await Promise.all([
      paginateAllCollectionDocs(() => this.db.collection('categories')),
      this.db.doc('platform_settings/category_tombstones').get(),
    ]);
    const snap = { docs: catDocs };
    const rawTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
    const deletedIds = new Set<string>(
      Array.isArray(rawTombDeleted)
        ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
        : []
    );
    const map = new Map<string, ServiceCategory>();
    for (const c of seed.categories) {
      if (!deletedIds.has(c.id)) {
        map.set(c.id, { ...c });
      }
    }
    for (const d of snap.docs) {
      const data = d.data();
      if (!data || deletedIds.has(d.id)) continue;
      const base = map.get(d.id);
      map.set(d.id, {
        id: d.id,
        slug: typeof data.slug === 'string' ? data.slug : base?.slug ?? d.id,
        nameAr: typeof data.nameAr === 'string' ? data.nameAr : base?.nameAr ?? d.id,
        nameEn: typeof data.nameEn === 'string' ? data.nameEn : base?.nameEn ?? d.id,
        parentId:
          typeof data.parentId === 'string'
            ? data.parentId
            : data.parentId === null
              ? null
              : base?.parentId ?? null,
        activityApplicability:
          data.activityApplicability === 'SERVICES' ||
          data.activityApplicability === 'PRODUCTS_AND_GOODS' ||
          data.activityApplicability === 'BOTH'
            ? data.activityApplicability
            : base?.activityApplicability ?? 'SERVICES',
        isActive: typeof data.isActive === 'boolean' ? data.isActive : base?.isActive ?? true,
        openWindowMinutes:
          typeof data.openWindowMinutes === 'number'
            ? data.openWindowMinutes
            : data.openWindowMinutes === null
              ? null
              : base?.openWindowMinutes ?? null,
        noticeAr:
          data.noticeAr === null
            ? null
            : typeof data.noticeAr === 'string'
              ? data.noticeAr
              : base?.noticeAr ?? null,
        noticeEn:
          data.noticeEn === null
            ? null
            : typeof data.noticeEn === 'string'
              ? data.noticeEn
              : base?.noticeEn ?? null,
      });
    }
    return { ok: true, httpStatus: 200, data: { categories: Array.from(map.values()) } };
  }

  async listCategoryRequests(params: {
    actor: AdminActorIdentity;
    limit?: number;
  }): Promise<AdminOpResult<{ requests: CategoryChangeRequest[] }>> {
    const authz = await this.verifyActorForRead(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    const fallbackIso = new Date().toISOString();
    const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(params.limit ?? 50) || 50)));
    const snap = await this.db
      .collection('category_requests')
      .orderBy('createdAt', 'desc')
      .limit(safeLimit)
      .get();
    const requests: CategoryChangeRequest[] = snap.docs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const data = d.data()!;
        return {
          id: typeof data.id === 'string' ? data.id : d.id,
          providerId: String(data.providerId ?? ''),
          requestType:
            data.requestType === 'REMOVE_SECONDARY' || data.requestType === 'CHANGE_PRIMARY'
              ? data.requestType
              : 'ADD_SECONDARY',
          targetCategoryId: String(data.targetCategoryId ?? ''),
          retainOldPrimaryAsSecondary: Boolean(data.retainOldPrimaryAsSecondary),
          reconciliationPlan: Array.isArray(data.reconciliationPlan)
            ? (data.reconciliationPlan as CategoryChangeRequest['reconciliationPlan'])
            : [],
          status:
            data.status === 'APPROVED' ||
            data.status === 'REJECTED' ||
            data.status === 'DECLINED' ||
            data.status === 'AWAITING_PROVIDER_CONFIRMATION'
              ? data.status
              : 'PENDING_REVIEW',
          reason: String(data.reason ?? ''),
          adminNote: typeof data.adminNote === 'string' ? data.adminNote : null,
          createdAt: toIsoString(data.createdAt, fallbackIso),
          decidedAt: data.decidedAt ? toIsoString(data.decidedAt, fallbackIso) : null,
        };
      });
    return { ok: true, httpStatus: 200, data: { requests } };
  }

  async listReclassificationRequests(params: {
    actor: AdminActorIdentity;
    limit?: number;
  }): Promise<AdminOpResult<{ requests: ProviderReclassificationRequest[] }>> {
    const authz = await this.verifyActorForRead(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    const fallbackIso = new Date().toISOString();
    const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(params.limit ?? 50) || 50)));
    const snap = await this.db
      .collection('reclassification_requests')
      .orderBy('createdAt', 'desc')
      .limit(safeLimit)
      .get();
    const requests: ProviderReclassificationRequest[] = snap.docs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const data = d.data()!;
        return {
          id: typeof data.id === 'string' ? data.id : d.id,
          providerId: String(data.providerId ?? ''),
          initiatedBy: data.initiatedBy === 'ADMIN' ? 'ADMIN' : 'PROVIDER',
          targetProviderType: (typeof data.targetProviderType === 'string'
            ? data.targetProviderType
            : 'CRAFTSMAN') as ProviderType,
          targetActivityType: (typeof data.targetActivityType === 'string'
            ? data.targetActivityType
            : 'SERVICES') as ActivityType,
          storefrontPhotoUrl:
            typeof data.storefrontPhotoUrl === 'string' ? data.storefrontPhotoUrl : null,
          status:
            data.status === 'APPROVED' ||
            data.status === 'REJECTED' ||
            data.status === 'DECLINED' ||
            data.status === 'AWAITING_PROVIDER_CONFIRMATION'
              ? data.status
              : 'PENDING_REVIEW',
          reason: String(data.reason ?? ''),
          adminNote: typeof data.adminNote === 'string' ? data.adminNote : null,
          createdAt: toIsoString(data.createdAt, fallbackIso),
          decidedAt: data.decidedAt ? toIsoString(data.decidedAt, fallbackIso) : null,
        };
      });
    return { ok: true, httpStatus: 200, data: { requests } };
  }

  async listReviews(params: {
    actor: AdminActorIdentity;
    limit?: number;
  }): Promise<AdminOpResult<{ reviews: AdminReviewRecord[] }>> {
    const authz = await this.verifyActorForRead(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;
    const fallbackIso = new Date().toISOString();
    const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(params.limit ?? 50) || 50)));
    const snap = await this.db
      .collection('reviews')
      .orderBy('createdAt', 'desc')
      .limit(safeLimit)
      .get();
    const reviews: AdminReviewRecord[] = snap.docs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const data = d.data()!;
        return {
          id: typeof data.id === 'string' ? data.id : d.id,
          matchId: String(data.matchId ?? d.id),
          jobId: String(data.jobId ?? data.matchId ?? d.id),
          customerId: String(data.customerId ?? ''),
          providerId: String(data.providerId ?? ''),
          rating: Number(data.rating ?? 5),
          comment: String(data.comment ?? ''),
          isHidden: Boolean(data.isHidden),
          moderationNote: typeof data.moderationNote === 'string' ? data.moderationNote : null,
          createdAt: toIsoString(data.createdAt, fallbackIso),
        };
      });
    return { ok: true, httpStatus: 200, data: { reviews } };
  }

  private async computeCategoryReferences(categoryId: string): Promise<CategoryReferenceReport> {
    const [
      userDocs,
      serviceDocs,
      jobDocs,
      matchDocs,
      catReqDocs,
      feeDocs,
      catDocs,
      tombSnap,
    ] = await Promise.all([
      paginateAllCollectionDocs(() => this.db.collection('users')),
      paginateAllCollectionDocs(() =>
        this.db.collection('provider_services').where('categoryId', '==', categoryId)
      ),
      paginateAllCollectionDocs(() =>
        this.db.collection('jobs').where('craftId', '==', categoryId)
      ),
      paginateAllCollectionDocs(() =>
        this.db.collection('matches').where('craftId', '==', categoryId)
      ),
      paginateAllCollectionDocs(() =>
        this.db.collection('category_requests').where('targetCategoryId', '==', categoryId)
      ),
      paginateAllCollectionDocs(() =>
        this.db.collection('fee_configs').where('categoryId', '==', categoryId)
      ),
      paginateAllCollectionDocs(() => this.db.collection('categories')),
      this.db.doc('platform_settings/category_tombstones').get(),
    ]);

    const privRefs = userDocs.map((u) => this.db.doc(`users/${u.id}/private/info`));
    const privSnaps = await readDocSnapshotsChunked(this.db, privRefs, 100);

    let providersPrimary = 0;
    let providersSecondary = 0;
    for (let i = 0; i < userDocs.length; i += 1) {
      const ud = userDocs[i].data() ?? {};
      const pd = privSnaps[i]?.exists ? privSnaps[i].data() ?? {} : {};
      const isProviderRecord =
        ud.role === 'PROVIDER' || pd.providerEnabled === true || ud.providerEnabled === true;
      if (!isProviderRecord) continue;
      const primary =
        typeof pd.primaryCategoryId === 'string'
          ? pd.primaryCategoryId
          : typeof ud.primaryCategoryId === 'string'
            ? ud.primaryCategoryId
            : '';
      const secondaries = Array.isArray(pd.secondaryCategoryIds)
        ? pd.secondaryCategoryIds.filter((x): x is string => typeof x === 'string')
        : Array.isArray(ud.secondaryCategoryIds)
          ? ud.secondaryCategoryIds.filter((x): x is string => typeof x === 'string')
          : [];
      if (primary === categoryId) providersPrimary += 1;
      if (secondaries.includes(categoryId)) providersSecondary += 1;
    }

    const rawTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
    const deletedIds = new Set<string>(
      Array.isArray(rawTombDeleted)
        ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
        : []
    );
    const seed = createInitialMarketplaceState();
    const catParentMap = new Map<string, string | null>();
    for (const sc of seed.categories) {
      if (!deletedIds.has(sc.id)) catParentMap.set(sc.id, sc.parentId);
    }
    for (const d of catDocs) {
      if (!d.data() || deletedIds.has(d.id)) continue;
      const p = d.data()!.parentId;
      catParentMap.set(d.id, typeof p === 'string' ? p : p === null ? null : catParentMap.get(d.id) ?? null);
    }
    let childCategories = 0;
    for (const [id, parentId] of catParentMap.entries()) {
      if (id !== categoryId && parentId === categoryId) childCategories += 1;
    }

    const services = serviceDocs.filter((d) => Boolean(d.data())).length;
    const jobs = jobDocs.filter((d) => Boolean(d.data()) && d.data()?.status !== 'DELETED').length;
    const matches = matchDocs.filter((d) => Boolean(d.data())).length;
    const categoryRequests = catReqDocs.filter((d) => Boolean(d.data())).length;
    const feeConfigs = feeDocs.filter((d) => Boolean(d.data()) && !d.data()?.deleted).length;

    const total =
      providersPrimary +
      providersSecondary +
      services +
      jobs +
      matches +
      categoryRequests +
      feeConfigs +
      childCategories;

    return {
      categoryId,
      total,
      providersPrimary,
      providersSecondary,
      services,
      jobs,
      matches,
      categoryRequests,
      feeConfigs,
      childCategories,
    };
  }

  async createCategory(params: {
    actor: AdminActorIdentity;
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
  }): Promise<AdminOpResult<{ category: ServiceCategory }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nameAr = clampString(params.nameAr, 120);
    const nameEn = clampString(params.nameEn, 120);
    if (!nameAr || !nameEn) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_CATEGORY_NAME',
        messageEn: 'Both nameAr and nameEn are required.',
        messageAr: 'الاسم العربي والاسم الإنجليزي مطلوبان للفئة.',
      };
    }
    const noticeArCheck = normalizeCategoryNotice(params.noticeAr);
    if (!noticeArCheck.ok) {
      return {
        ok: false,
        httpStatus: 400,
        code: noticeArCheck.code,
        messageEn: noticeArCheck.messageEn,
        messageAr: noticeArCheck.messageAr,
      };
    }
    const noticeEnCheck = normalizeCategoryNotice(params.noticeEn);
    if (!noticeEnCheck.ok) {
      return {
        ok: false,
        httpStatus: 400,
        code: noticeEnCheck.code,
        messageEn: noticeEnCheck.messageEn,
        messageAr: noticeEnCheck.messageAr,
      };
    }
    if (
      params.activityApplicability !== 'SERVICES' &&
      params.activityApplicability !== 'PRODUCTS_AND_GOODS' &&
      params.activityApplicability !== 'BOTH'
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_APPLICABILITY',
        messageEn: 'activityApplicability must be SERVICES, PRODUCTS_AND_GOODS, or BOTH.',
        messageAr: 'نطاق الفئة غير صالح.',
      };
    }
    if (
      params.openWindowMinutes !== undefined &&
      params.openWindowMinutes !== null &&
      (!Number.isFinite(params.openWindowMinutes) ||
        params.openWindowMinutes < 1 ||
        params.openWindowMinutes > 1440)
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_WINDOW',
        messageEn: 'openWindowMinutes must be null or between 1 and 1440.',
        messageAr: 'مدة فتح الطلب يجب أن تكون بين دقيقة و1440 دقيقة.',
      };
    }

    const parentId =
      typeof params.parentId === 'string' && params.parentId.trim()
        ? clampString(params.parentId, 128)
        : null;
    if (parentId && !VALID_ID_REGEX.test(parentId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_PARENT_ID',
        messageEn: 'Invalid parentId.',
        messageAr: 'معرف الفئة الأم غير صالح.',
      };
    }

    const explicitId = params.id ? clampString(params.id, 128) : '';
    if (explicitId && !VALID_ID_REGEX.test(explicitId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_CATEGORY_ID',
        messageEn: 'Invalid category id format.',
        messageAr: 'معرف الفئة غير صالح.',
      };
    }

    const [catDocs, tombSnap] = await Promise.all([
      paginateAllCollectionDocs(() => this.db.collection('categories')),
      this.db.doc('platform_settings/category_tombstones').get(),
    ]);
    const seed = createInitialMarketplaceState();
    const rawTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
    const deletedIds = new Set<string>(
      Array.isArray(rawTombDeleted)
        ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
        : []
    );
    const activeIds = new Set<string>();
    for (const c of seed.categories) {
      if (!deletedIds.has(c.id)) activeIds.add(c.id);
    }
    for (const d of catDocs) {
      if (d.data() && !deletedIds.has(d.id)) activeIds.add(d.id);
    }

    const categoryId = explicitId || generateUniqueCategoryId(nameEn, nameAr, new Set([...activeIds, ...deletedIds]));
    if (activeIds.has(categoryId)) {
      return {
        ok: false,
        httpStatus: 409,
        code: 'CATEGORY_ALREADY_EXISTS',
        messageEn: `Category "${categoryId}" already exists.`,
        messageAr: 'توجد فئة بنفس المعرف بالفعل.',
      };
    }

    const catRef = this.db.doc(`categories/${categoryId}`);
    const lockRef = this.db.doc(`category_deletion_locks/${categoryId}`);
    const tombRef = this.db.doc('platform_settings/category_tombstones');
    const parentRef = parentId ? this.db.doc(`categories/${parentId}`) : null;
    const parentLockRef = parentId ? this.db.doc(`category_deletion_locks/${parentId}`) : null;
    const auditId = `aud_catcrt_${shortSha256(`${categoryId}:${nowIso}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction(async (tx) => {
        const authz = await this.verifyActorInTx(tx, params.actor, 'settings:manage');
        if (!authz.ok) return authz;
        if (authz.role !== 'SUPER_ADMIN') {
          return {
            ok: false as const,
            httpStatus: 403,
            code: 'SUPER_ADMIN_REQUIRED',
            messageEn: 'Only SUPER_ADMIN can create, modify, deactivate, or delete categories.',
            messageAr: 'إنشاء وتعديل وتعطيل وحذف الفئات متاح للمؤسس (SUPER_ADMIN) فقط.',
          };
        }

        const [existingSnap, lockSnap, tSnap, pSnap, pLockSnap] = await Promise.all([
          tx.get(catRef),
          tx.get(lockRef),
          tx.get(tombRef),
          parentRef ? tx.get(parentRef) : Promise.resolve(null),
          parentLockRef ? tx.get(parentLockRef) : Promise.resolve(null),
        ]);
        if (isCategoryDeletionLocked(lockSnap)) {
          return {
            ok: false as const,
            httpStatus: 409,
            code: 'CATEGORY_DELETION_IN_PROGRESS',
            messageEn: `Category "${categoryId}" is currently undergoing deletion.`,
            messageAr: 'هذا المعرف قيد الحذف حالياً.',
          };
        }
        const rawTxTombDeleted = tSnap.exists ? tSnap.data()?.deletedIds : undefined;
        const currentDeleted: string[] = Array.isArray(rawTxTombDeleted)
          ? rawTxTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
          : [];
        if (existingSnap.exists && !currentDeleted.includes(categoryId)) {
          return {
            ok: false as const,
            httpStatus: 409,
            code: 'CATEGORY_ALREADY_EXISTS',
            messageEn: `Category "${categoryId}" already exists.`,
            messageAr: 'توجد فئة بنفس المعرف بالفعل.',
          };
        }

        if (parentId) {
          if (isCategoryDeletionLocked(pLockSnap)) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'CATEGORY_DELETION_IN_PROGRESS',
              messageEn: `Parent category "${parentId}" is currently undergoing deletion.`,
              messageAr: 'الفئة الأم قيد التحقق للحذف حالياً ولا يمكن ربط فئة فرعية بها.',
            };
          }
          const seedParent = seed.categories.find((c) => c.id === parentId);
          const parentIsTombstoned = currentDeleted.includes(parentId);
          if (parentIsTombstoned || (!(pSnap && pSnap.exists) && !seedParent) || parentId === categoryId) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'PARENT_CATEGORY_NOT_FOUND',
              messageEn: 'Selected parent category does not exist.',
              messageAr: 'الفئة الأم المختارة غير موجودة.',
            };
          }
        }

        const slug = slugifyCategoryName(nameEn, nameAr) || categoryId;
        const created: ServiceCategory = {
          id: categoryId,
          slug,
          nameAr,
          nameEn,
          parentId,
          activityApplicability: params.activityApplicability,
          isActive: params.isActive !== false,
          openWindowMinutes:
            params.openWindowMinutes !== undefined && params.openWindowMinutes !== null
              ? Math.round(params.openWindowMinutes)
              : null,
          noticeAr: noticeArCheck.value,
          noticeEn: noticeEnCheck.value,
        };

        const nowTs = this.toTimestamp(nowIso);
        tx.set(catRef, {
          ...created,
          updatedBy: authz.actorId,
          createdAt: nowTs,
          updatedAt: nowTs,
        });
        if (currentDeleted.includes(categoryId)) {
          tx.set(
            tombRef,
            {
              deletedIds: currentDeleted.filter((id) => id !== categoryId),
              updatedAt: nowTs,
            },
            { merge: true }
          );
        }
        tx.set(auditRef, {
          id: auditId,
          actorId: authz.actorId,
          action: 'CATEGORY_CREATED',
          targetType: 'CATEGORY',
          targetId: categoryId,
          summary: `Created category ${categoryId} (${nameEn} / ${nameAr}, ${created.activityApplicability}).`,
          createdAt: nowTs,
        });

        return { ok: true as const, httpStatus: 201, data: { category: created } };
      })
    );
    return retryRes.value;
  }

  async updateCategoryConfig(params: {
    actor: AdminActorIdentity;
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
  }): Promise<AdminOpResult<{ category: ServiceCategory }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const categoryId = clampString(params.categoryId, 128);
    if (!categoryId || !VALID_ID_REGEX.test(categoryId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_CATEGORY_ID',
        messageEn: 'Invalid categoryId.',
        messageAr: 'معرف الفئة غير صالح.',
      };
    }

    if (
      params.activityApplicability !== undefined &&
      params.activityApplicability !== 'SERVICES' &&
      params.activityApplicability !== 'PRODUCTS_AND_GOODS' &&
      params.activityApplicability !== 'BOTH'
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_APPLICABILITY',
        messageEn: 'activityApplicability must be SERVICES, PRODUCTS_AND_GOODS, or BOTH.',
        messageAr: 'نطاق الفئة غير صالح.',
      };
    }

    if (
      params.openWindowMinutes !== undefined &&
      params.openWindowMinutes !== null &&
      (!Number.isFinite(params.openWindowMinutes) ||
        params.openWindowMinutes < 1 ||
        params.openWindowMinutes > 1440)
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_WINDOW',
        messageEn: 'openWindowMinutes must be null or between 1 and 1440.',
        messageAr: 'نافذة الطلب المفتوح يجب أن تكون بين دقيقة و1440 دقيقة.',
      };
    }

    if (params.parentId === categoryId) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_PARENT_ID',
        messageEn: 'A category cannot be its own parent.',
        messageAr: 'لا يمكن أن تكون الفئة أماً لنفسها.',
      };
    }

    const noticeArCheck =
      params.noticeAr !== undefined ? normalizeCategoryNotice(params.noticeAr) : null;
    if (noticeArCheck && !noticeArCheck.ok) {
      return {
        ok: false,
        httpStatus: 400,
        code: noticeArCheck.code,
        messageEn: noticeArCheck.messageEn,
        messageAr: noticeArCheck.messageAr,
      };
    }
    const noticeEnCheck =
      params.noticeEn !== undefined ? normalizeCategoryNotice(params.noticeEn) : null;
    if (noticeEnCheck && !noticeEnCheck.ok) {
      return {
        ok: false,
        httpStatus: 400,
        code: noticeEnCheck.code,
        messageEn: noticeEnCheck.messageEn,
        messageAr: noticeEnCheck.messageAr,
      };
    }

    const seedBase = createInitialMarketplaceState().categories.find((c) => c.id === categoryId);
    const catRef = this.db.doc(`categories/${categoryId}`);
    const lockRef = this.db.doc(`category_deletion_locks/${categoryId}`);
    const tombRef = this.db.doc('platform_settings/category_tombstones');
    const parentIdTrimmed =
      typeof params.parentId === 'string' && params.parentId.trim() ? params.parentId.trim() : '';

    if (parentIdTrimmed) {
      const [allCatDocs, preTombSnap] = await Promise.all([
        paginateAllCollectionDocs(() => this.db.collection('categories')),
        tombRef.get(),
      ]);
      const preRawDeleted = preTombSnap.exists ? preTombSnap.data()?.deletedIds : undefined;
      const preDeletedIds = new Set<string>(
        Array.isArray(preRawDeleted)
          ? preRawDeleted.filter((x: unknown): x is string => typeof x === 'string')
          : []
      );
      const parentLookup = new Map<string, string | null>();
      for (const sc of createInitialMarketplaceState().categories) {
        if (!preDeletedIds.has(sc.id)) {
          parentLookup.set(sc.id, sc.parentId ?? null);
        }
      }
      for (const doc of allCatDocs) {
        if (preDeletedIds.has(doc.id)) continue;
        const d = doc.data();
        if (!d) continue;
        parentLookup.set(doc.id, typeof d.parentId === 'string' ? d.parentId : null);
      }
      parentLookup.set(categoryId, parentIdTrimmed);

      const visited = new Set<string>([categoryId]);
      let curr: string | null = parentIdTrimmed;
      let steps = 0;
      while (curr && steps <= parentLookup.size + 2) {
        if (visited.has(curr)) {
          return {
            ok: false,
            httpStatus: 400,
            code: 'CATEGORY_PARENT_CYCLE',
            messageEn: 'Setting this parent would create a category hierarchy cycle.',
            messageAr: 'لا يمكن اختيار هذه الفئة الأم لأنها تؤدي إلى حلقة دائرية في التصنيفات.',
          };
        }
        visited.add(curr);
        curr = parentLookup.get(curr) ?? null;
        steps += 1;
      }
    }

    const parentRef = parentIdTrimmed ? this.db.doc(`categories/${parentIdTrimmed}`) : null;
    const parentLockRef = parentIdTrimmed
      ? this.db.doc(`category_deletion_locks/${parentIdTrimmed}`)
      : null;
    const auditId = `aud_cat_${shortSha256(`${categoryId}:${nowIso}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction(async (tx) => {
        const authz = await this.verifyActorInTx(tx, params.actor, 'settings:manage');
        if (!authz.ok) return authz;
        if (authz.role !== 'SUPER_ADMIN') {
          return {
            ok: false as const,
            httpStatus: 403,
            code: 'SUPER_ADMIN_REQUIRED',
            messageEn: 'Only SUPER_ADMIN can modify categories.',
            messageAr: 'تعديل الفئات متاح للمؤسس (SUPER_ADMIN) فقط.',
          };
        }
        const [snap, lockSnap, tombSnap, pSnap, pLockSnap] = await Promise.all([
          tx.get(catRef),
          tx.get(lockRef),
          tx.get(tombRef),
          parentRef ? tx.get(parentRef) : Promise.resolve(null),
          parentLockRef ? tx.get(parentLockRef) : Promise.resolve(null),
        ]);
        if (isCategoryDeletionLocked(lockSnap)) {
          return {
            ok: false as const,
            httpStatus: 409,
            code: 'CATEGORY_DELETION_IN_PROGRESS',
            messageEn: `Category "${categoryId}" is currently undergoing deletion.`,
            messageAr: 'الفئة قيد الحذف حالياً ولا يمكن تعديلها.',
          };
        }
        const rawTxTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
        const deletedIds: string[] = Array.isArray(rawTxTombDeleted)
          ? rawTxTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
          : [];
        const existing = snap.exists ? snap.data() ?? {} : {};
        if (deletedIds.includes(categoryId) || (!snap.exists && !seedBase)) {
          return {
            ok: false as const,
            httpStatus: 404,
            code: 'CATEGORY_NOT_FOUND',
            messageEn: `Category "${categoryId}" was not found.`,
            messageAr: 'الفئة المطلوبة غير موجودة.',
          };
        }

        if (parentRef && parentIdTrimmed) {
          if (isCategoryDeletionLocked(pLockSnap)) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'CATEGORY_DELETION_IN_PROGRESS',
              messageEn: `Parent category "${parentIdTrimmed}" is currently undergoing deletion.`,
              messageAr: 'الفئة الأم قيد التحقق للحذف حالياً ولا يمكن ربط فئة فرعية بها.',
            };
          }
          const seedParent = createInitialMarketplaceState().categories.find(
            (c) => c.id === parentIdTrimmed
          );
          if (deletedIds.includes(parentIdTrimmed) || (!(pSnap && pSnap.exists) && !seedParent)) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'PARENT_CATEGORY_NOT_FOUND',
              messageEn: 'Selected parent category does not exist.',
              messageAr: 'الفئة الأم المختارة غير موجودة.',
            };
          }
          const pData = pSnap && pSnap.exists ? pSnap.data() : undefined;
          const parentParentId =
            pData && typeof pData.parentId === 'string'
              ? pData.parentId
              : seedParent?.parentId ?? null;
          if (parentParentId === categoryId) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'CATEGORY_PARENT_CYCLE',
              messageEn: 'Setting this parent would create a category hierarchy cycle.',
              messageAr: 'لا يمكن اختيار هذه الفئة الأم لأنها تؤدي إلى حلقة دائرية في التصنيفات.',
            };
          }
        }

        const nextNameAr =
          params.nameAr !== undefined
            ? clampString(params.nameAr, 120)
            : typeof existing.nameAr === 'string'
              ? existing.nameAr
              : seedBase?.nameAr ?? categoryId;
        const nextNameEn =
          params.nameEn !== undefined
            ? clampString(params.nameEn, 120)
            : typeof existing.nameEn === 'string'
              ? existing.nameEn
              : seedBase?.nameEn ?? categoryId;
        if (!nextNameAr || !nextNameEn) {
          return {
            ok: false as const,
            httpStatus: 400,
            code: 'INVALID_CATEGORY_NAME',
            messageEn: 'Category names cannot be empty.',
            messageAr: 'اسم الفئة لا يمكن أن يكون فارغاً.',
          };
        }

        const nextCategory: ServiceCategory = {
          id: categoryId,
          slug: typeof existing.slug === 'string' ? existing.slug : seedBase?.slug ?? categoryId,
          nameAr: nextNameAr,
          nameEn: nextNameEn,
          parentId:
            params.parentId !== undefined
              ? params.parentId
              : typeof existing.parentId === 'string'
                ? existing.parentId
                : seedBase?.parentId ?? null,
          activityApplicability:
            params.activityApplicability ??
            (existing.activityApplicability === 'SERVICES' ||
            existing.activityApplicability === 'PRODUCTS_AND_GOODS' ||
            existing.activityApplicability === 'BOTH'
              ? existing.activityApplicability
              : seedBase?.activityApplicability ?? 'SERVICES'),
          isActive:
            typeof params.isActive === 'boolean'
              ? params.isActive
              : typeof existing.isActive === 'boolean'
                ? existing.isActive
                : seedBase?.isActive ?? true,
          openWindowMinutes:
            params.openWindowMinutes !== undefined
              ? params.openWindowMinutes === null
                ? null
                : Math.round(params.openWindowMinutes)
              : typeof existing.openWindowMinutes === 'number'
                ? existing.openWindowMinutes
                : seedBase?.openWindowMinutes ?? null,
          noticeAr: noticeArCheck
            ? noticeArCheck.value
            : existing.noticeAr === null
              ? null
              : typeof existing.noticeAr === 'string'
                ? existing.noticeAr
                : seedBase?.noticeAr ?? null,
          noticeEn: noticeEnCheck
            ? noticeEnCheck.value
            : existing.noticeEn === null
              ? null
              : typeof existing.noticeEn === 'string'
                ? existing.noticeEn
                : seedBase?.noticeEn ?? null,
        };

        const nowTs = this.toTimestamp(nowIso);
        tx.set(catRef, {
          ...nextCategory,
          updatedBy: authz.actorId,
          updatedAt: nowTs,
        });
        tx.set(auditRef, {
          id: auditId,
          actorId: authz.actorId,
          action: 'CATEGORY_CONFIG_UPDATED',
          targetType: 'CATEGORY',
          targetId: categoryId,
          summary: `Updated category ${categoryId} (isActive=${nextCategory.isActive}, applicability=${nextCategory.activityApplicability}, openWindowMinutes=${String(nextCategory.openWindowMinutes)}).`,
          createdAt: nowTs,
        });

        return { ok: true as const, httpStatus: 200, data: { category: nextCategory } };
      })
    );
    return retryRes.value;
  }

  async inspectCategoryReferences(params: {
    actor: AdminActorIdentity;
    categoryId: string;
  }): Promise<AdminOpResult<{ categoryId: string; references: CategoryReferenceReport }>> {
    const authz = await this.verifyActorForRead(params.actor, 'settings:manage');
    if (!authz.ok) return authz;
    if (authz.role !== 'SUPER_ADMIN') {
      return {
        ok: false,
        httpStatus: 403,
        code: 'SUPER_ADMIN_REQUIRED',
        messageEn: 'Only SUPER_ADMIN can inspect category deletion references.',
        messageAr: 'فحص ارتباطات الفئة قبل الحذف متاح للمؤسس (SUPER_ADMIN) فقط.',
      };
    }
    const categoryId = clampString(params.categoryId, 128);
    if (!categoryId || !VALID_ID_REGEX.test(categoryId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_CATEGORY_ID',
        messageEn: 'Invalid categoryId.',
        messageAr: 'معرف الفئة غير صالح.',
      };
    }
    const references = await this.computeCategoryReferences(categoryId);
    return { ok: true, httpStatus: 200, data: { categoryId, references } };
  }

  async deleteOrDeactivateCategory(params: {
    actor: AdminActorIdentity;
    categoryId: string;
    mode?: 'DELETE' | 'DEACTIVATE';
    nowIso?: string;
  }): Promise<
    AdminOpResult<{
      action: 'DELETED' | 'DEACTIVATED';
      categoryId: string;
      category?: ServiceCategory;
      references: CategoryReferenceReport;
    }>
  > {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const categoryId = clampString(params.categoryId, 128);
    if (!categoryId || !VALID_ID_REGEX.test(categoryId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_CATEGORY_ID',
        messageEn: 'Invalid categoryId.',
        messageAr: 'معرف الفئة غير صالح.',
      };
    }
    const mode = params.mode === 'DEACTIVATE' ? 'DEACTIVATE' : 'DELETE';
    const seedBase = createInitialMarketplaceState().categories.find((c) => c.id === categoryId);
    const catRef = this.db.doc(`categories/${categoryId}`);
    const tombRef = this.db.doc('platform_settings/category_tombstones');
    const lockRef = this.db.doc(`category_deletion_locks/${categoryId}`);
    const auditId = `aud_catdel_${shortSha256(`${categoryId}:${mode}:${nowIso}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    if (mode === 'DEACTIVATE') {
      let references: CategoryReferenceReport;
      try {
        references = await this.computeCategoryReferences(categoryId);
      } catch {
        references = {
          categoryId,
          total: 0,
          providersPrimary: 0,
          providersSecondary: 0,
          services: 0,
          jobs: 0,
          matches: 0,
          categoryRequests: 0,
          feeConfigs: 0,
          childCategories: 0,
        };
      }
      const retryRes = await runWithContentionRetry(() =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'settings:manage');
          if (!authz.ok) return authz;
          if (authz.role !== 'SUPER_ADMIN') {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'SUPER_ADMIN_REQUIRED',
              messageEn: 'Only SUPER_ADMIN can delete or deactivate categories.',
              messageAr: 'حذف أو تعطيل الفئات متاح للمؤسس (SUPER_ADMIN) فقط.',
            };
          }

          const [snap, tombSnap, lockSnap] = await Promise.all([
            tx.get(catRef),
            tx.get(tombRef),
            tx.get(lockRef),
          ]);
          const rawTxTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
          const deletedIds: string[] = Array.isArray(rawTxTombDeleted)
            ? rawTxTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
            : [];
          if (deletedIds.includes(categoryId) || (!snap.exists && !seedBase)) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'CATEGORY_NOT_FOUND',
              messageEn: `Category "${categoryId}" was not found.`,
              messageAr: 'الفئة المطلوبة غير موجودة.',
            };
          }
          if (isCategoryDeletionLocked(lockSnap)) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'CATEGORY_DELETION_IN_PROGRESS',
              messageEn: `Category "${categoryId}" is currently locked for deletion verification.`,
              messageAr: 'الفئة قيد الحذف حالياً، يرجى الانتظار قليلاً ثم إعادة المحاولة.',
            };
          }

          const nowTs = this.toTimestamp(nowIso);
          const existing = snap.exists ? snap.data() ?? {} : {};
          const deactivated: ServiceCategory = {
            id: categoryId,
            slug: typeof existing.slug === 'string' ? existing.slug : seedBase?.slug ?? categoryId,
            nameAr: typeof existing.nameAr === 'string' ? existing.nameAr : seedBase?.nameAr ?? categoryId,
            nameEn: typeof existing.nameEn === 'string' ? existing.nameEn : seedBase?.nameEn ?? categoryId,
            parentId:
              typeof existing.parentId === 'string'
                ? existing.parentId
                : existing.parentId === null
                  ? null
                  : seedBase?.parentId ?? null,
            activityApplicability:
              existing.activityApplicability === 'SERVICES' ||
              existing.activityApplicability === 'PRODUCTS_AND_GOODS' ||
              existing.activityApplicability === 'BOTH'
                ? existing.activityApplicability
                : seedBase?.activityApplicability ?? 'SERVICES',
            isActive: false,
            openWindowMinutes:
              typeof existing.openWindowMinutes === 'number'
                ? existing.openWindowMinutes
                : existing.openWindowMinutes === null
                  ? null
                  : seedBase?.openWindowMinutes ?? null,
            noticeAr:
              existing.noticeAr === null
                ? null
                : typeof existing.noticeAr === 'string'
                  ? existing.noticeAr
                  : seedBase?.noticeAr ?? null,
            noticeEn:
              existing.noticeEn === null
                ? null
                : typeof existing.noticeEn === 'string'
                  ? existing.noticeEn
                  : seedBase?.noticeEn ?? null,
          };

          tx.set(catRef, {
            ...deactivated,
            updatedBy: authz.actorId,
            updatedAt: nowTs,
          });
          tx.set(auditRef, {
            id: auditId,
            actorId: authz.actorId,
            action: 'CATEGORY_DEACTIVATED',
            targetType: 'CATEGORY',
            targetId: categoryId,
            summary: `Deactivated category ${categoryId} (${references.total} existing references preserved).`,
            createdAt: nowTs,
          });

          return {
            ok: true as const,
            httpStatus: 200,
            data: { action: 'DEACTIVATED' as const, categoryId, category: deactivated, references },
          };
        })
      );
      return retryRes.value;
    }

    // Two-phase locked hard-delete protocol:
    // Phase 1: Acquire exclusive deletion lock transactionally so all reference-creating writers
    // abort via OCC or reject with 409 CATEGORY_DELETION_IN_PROGRESS before Phase 2 starts.
    const lockToken = `del_${randomBytes(12).toString('hex')}`;
    const phase1Res = await runWithContentionRetry(() =>
      this.db.runTransaction(async (tx) => {
        const authz = await this.verifyActorInTx(tx, params.actor, 'settings:manage');
        if (!authz.ok) return authz;
        if (authz.role !== 'SUPER_ADMIN') {
          return {
            ok: false as const,
            httpStatus: 403,
            code: 'SUPER_ADMIN_REQUIRED',
            messageEn: 'Only SUPER_ADMIN can delete or deactivate categories.',
            messageAr: 'حذف أو تعطيل الفئات متاح للمؤسس (SUPER_ADMIN) فقط.',
          };
        }

        const [snap, tombSnap, lockSnap] = await Promise.all([
          tx.get(catRef),
          tx.get(tombRef),
          tx.get(lockRef),
        ]);
        const rawTxTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
        const deletedIds: string[] = Array.isArray(rawTxTombDeleted)
          ? rawTxTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
          : [];
        if (deletedIds.includes(categoryId) || (!snap.exists && !seedBase)) {
          return {
            ok: false as const,
            httpStatus: 404,
            code: 'CATEGORY_NOT_FOUND',
            messageEn: `Category "${categoryId}" was not found.`,
            messageAr: 'الفئة المطلوبة غير موجودة.',
          };
        }
        if (isCategoryDeletionLocked(lockSnap)) {
          return {
            ok: false as const,
            httpStatus: 409,
            code: 'CATEGORY_DELETION_IN_PROGRESS',
            messageEn: `Another deletion check is already running for category "${categoryId}".`,
            messageAr: 'عملية فحص وحذف لهذه الفئة قيد التنفيذ بالفعل.',
          };
        }

        const nowTs = this.toTimestamp(nowIso);
        tx.set(lockRef, {
          categoryId,
          status: 'DELETING',
          lockToken,
          actorId: authz.actorId,
          expiresAtEpochMs: Date.now() + CATEGORY_DELETION_LOCK_TTL_MS,
          updatedAt: nowTs,
        });
        return { ok: true as const, httpStatus: 200, data: { lockToken } };
      })
    );

    if (!phase1Res.value.ok) {
      return phase1Res.value;
    }

    let committed = false;
    try {
      // Phase 2: Full paginated reference scan (fail closed on any query/pagination error)
      let references: CategoryReferenceReport;
      let orphanFeeDocIds: string[] = [];
      let feeProbeDocs: ReadonlyArray<{
        id: string;
        data: () => Record<string, unknown> | undefined;
      }> = [];
      try {
        const [refReport, matchingFeeDocs, feeProbeSnap] = await Promise.all([
          this.computeCategoryReferences(categoryId),
          paginateAllCollectionDocs(() =>
            this.db.collection('fee_configs').where('categoryId', '==', categoryId)
          ),
          this.db.collection('fee_configs').limit(20).get(),
        ]);
        references = refReport;
        orphanFeeDocIds = Array.from(
          new Set(
            matchingFeeDocs
              .filter((d) => {
                const fd = d.data();
                return Boolean(
                  fd &&
                    !fd.deleted &&
                    (fd.scope === 'CATEGORY_OVERRIDE' || fd.scope === 'PARENT_OVERRIDE')
                );
              })
              .map((d) => d.id)
          )
        );
        feeProbeDocs = feeProbeSnap.docs;
      } catch {
        return {
          ok: false,
          httpStatus: 503,
          code: 'CATEGORY_REFERENCE_SCAN_FAILED',
          messageEn: `Unable to verify all references for category "${categoryId}". Hard deletion aborted safely; deactivate/archive instead.`,
          messageAr: 'تعذر التحقق الكامل من كافة ارتباطات الفئة. تم إلغاء الحذف النهائي حفاظاً على سلامة البيانات؛ يمكنك التعطيل بدلاً من ذلك.',
        };
      }

      // Operational blockers exclude orphaned feeConfigs targeting this unused category.
      const operationalBlockers = countOperationalCategoryBlockers(references);
      if (operationalBlockers > 0) {
        return {
          ok: false,
          httpStatus: 409,
          code: 'CATEGORY_HAS_REFERENCES',
          messageEn: `Cannot permanently delete category "${categoryId}" because ${operationalBlockers} existing operational record(s) reference it. Deactivate/archive it instead.`,
          messageAr: `لا يمكن حذف الفئة نهائياً لوجود ${operationalBlockers} سجل تشغيلي مرتبط بها. يمكنك تعطيلها بدلاً من الحذف.`,
          details: { references },
        };
      }

      const seedState = createInitialMarketplaceState();
      const seedFeesForCategory = seedState.feeConfigs.filter(
        (fc) =>
          fc.categoryId === categoryId &&
          (fc.scope === 'CATEGORY_OVERRIDE' || fc.scope === 'PARENT_OVERRIDE')
      );
      const orphanFeeIdSet = new Set(orphanFeeDocIds);
      const hasOtherNonDeletedFeeDocs = feeProbeDocs.some((d) => {
        if (orphanFeeIdSet.has(d.id)) return false;
        const dd = d.data();
        return Boolean(dd && !dd.deleted);
      });
      const shouldMaterializeGlobalDefaults =
        !hasOtherNonDeletedFeeDocs && (orphanFeeDocIds.length > 0 || seedFeesForCategory.length > 0);

      // Phase 3: Commit delete + tombstone + atomic orphan fee cleanup only if our exclusive lockToken is still held
      const phase3Res = await runWithContentionRetry(() =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'settings:manage');
          if (!authz.ok) return authz;
          if (authz.role !== 'SUPER_ADMIN') {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'SUPER_ADMIN_REQUIRED',
              messageEn: 'Only SUPER_ADMIN can delete or deactivate categories.',
              messageAr: 'حذف أو تعطيل الفئات متاح للمؤسس (SUPER_ADMIN) فقط.',
            };
          }

          // Strict reads-before-writes: read category, tombstone, lock, orphan fee docs, and global defaults upfront.
          const orphanFeeRefs = orphanFeeDocIds.map((fid) => this.db.doc(`fee_configs/${fid}`));
          const custGenRef = this.db.doc('fee_configs/fee_customer_general_default_all_all');
          const provGenRef = this.db.doc('fee_configs/fee_provider_general_default_all_all');
          const commRef = this.db.doc('fee_configs/fee_customer_activity_default_all_products_and_goods');

          const [snap, tombSnap, lockSnap, orphanFeeSnaps, defaultFeeSnaps] = await Promise.all([
            tx.get(catRef),
            tx.get(tombRef),
            tx.get(lockRef),
            Promise.all(orphanFeeRefs.map((ref) => tx.get(ref))),
            shouldMaterializeGlobalDefaults
              ? Promise.all([tx.get(custGenRef), tx.get(provGenRef), tx.get(commRef)])
              : Promise.resolve(null),
          ]);

          const currentLockData = lockSnap.exists ? lockSnap.data() : undefined;
          const lockExpiresAtMs = Number(currentLockData?.expiresAtEpochMs ?? 0);
          if (
            !currentLockData ||
            currentLockData.status !== 'DELETING' ||
            currentLockData.lockToken !== lockToken ||
            !Number.isFinite(lockExpiresAtMs) ||
            lockExpiresAtMs <= Date.now()
          ) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'CATEGORY_DELETION_LOCK_LOST',
              messageEn: `Deletion lock for category "${categoryId}" expired or was superseded. Please retry.`,
              messageAr: 'انتهت صلاحية قفل التحقق للحذف. يرجى المحاولة مرة أخرى.',
            };
          }

          const rawTxTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
          const deletedIds: string[] = Array.isArray(rawTxTombDeleted)
            ? rawTxTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
            : [];
          if (deletedIds.includes(categoryId) || (!snap.exists && !seedBase)) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'CATEGORY_NOT_FOUND',
              messageEn: `Category "${categoryId}" was not found.`,
              messageAr: 'الفئة المطلوبة غير موجودة.',
            };
          }

          const nowTs = this.toTimestamp(nowIso);
          const existing = snap.exists ? snap.data() ?? {} : {};
          if (snap.exists && typeof tx.delete === 'function') {
            tx.delete(catRef);
          } else if (snap.exists) {
            tx.set(catRef, { ...existing, isActive: false, updatedAt: nowTs }, { merge: true });
          }

          // Materialize global defaults if deleting orphan overrides would leave fee_configs empty (prevents seed resurrection)
          if (defaultFeeSnaps) {
            const [cG, pG, cA] = defaultFeeSnaps;
            if (!cG.exists) {
              tx.set(custGenRef, {
                id: 'fee_customer_general_default_all_all',
                side: 'CUSTOMER',
                scope: 'GENERAL_DEFAULT',
                categoryId: null,
                activityType: null,
                amountEgp: seedState.settings.defaultCustomerFeeEgp,
                updatedAt: nowTs,
                updatedBy: authz.actorId,
              });
            }
            if (!pG.exists) {
              tx.set(provGenRef, {
                id: 'fee_provider_general_default_all_all',
                side: 'PROVIDER',
                scope: 'GENERAL_DEFAULT',
                categoryId: null,
                activityType: null,
                amountEgp: seedState.settings.defaultProviderFeeEgp,
                updatedAt: nowTs,
                updatedBy: authz.actorId,
              });
            }
            if (!cA.exists) {
              tx.set(commRef, {
                id: 'fee_customer_activity_default_all_products_and_goods',
                side: 'CUSTOMER',
                scope: 'ACTIVITY_DEFAULT',
                categoryId: null,
                activityType: 'PRODUCTS_AND_GOODS',
                amountEgp: seedState.settings.defaultCommercialFeeEgp,
                updatedAt: nowTs,
                updatedBy: authz.actorId,
              });
            }
          }

          // Atomically delete/clean up orphaned fee_configs targeting this categoryId
          let cleanedOrphanFees = 0;
          for (let i = 0; i < orphanFeeRefs.length; i += 1) {
            const feeSnap = orphanFeeSnaps[i];
            const feeData = feeSnap.exists ? feeSnap.data() : undefined;
            if (
              feeSnap.exists &&
              feeData &&
              !feeData.deleted &&
              feeData.categoryId === categoryId &&
              (feeData.scope === 'CATEGORY_OVERRIDE' || feeData.scope === 'PARENT_OVERRIDE')
            ) {
              cleanedOrphanFees += 1;
              if (typeof tx.delete === 'function') {
                tx.delete(orphanFeeRefs[i]);
              } else {
                tx.set(
                  orphanFeeRefs[i],
                  { ...feeData, deleted: true, updatedAt: nowTs, updatedBy: authz.actorId },
                  { merge: true }
                );
              }
            }
          }

          const nextDeletedIds = Array.from(new Set([...deletedIds, categoryId]));
          tx.set(
            tombRef,
            {
              deletedIds: nextDeletedIds,
              updatedAt: nowTs,
              updatedBy: authz.actorId,
            },
            { merge: true }
          );
          tx.set(lockRef, {
            categoryId,
            status: 'DELETED',
            lockToken: null,
            actorId: authz.actorId,
            expiresAtEpochMs: 0,
            updatedAt: nowTs,
          });
          tx.set(auditRef, {
            id: auditId,
            actorId: authz.actorId,
            action: 'CATEGORY_DELETED',
            targetType: 'CATEGORY',
            targetId: categoryId,
            summary:
              cleanedOrphanFees > 0
                ? `Permanently deleted unreferenced category ${categoryId} and cleaned ${cleanedOrphanFees} orphaned fee config(s).`
                : `Permanently deleted unreferenced category ${categoryId}.`,
            createdAt: nowTs,
          });

          return {
            ok: true as const,
            httpStatus: 200,
            data: { action: 'DELETED' as const, categoryId, references },
          };
        })
      );
      if (phase3Res.value.ok) {
        committed = true;
      }
      return phase3Res.value;
    } finally {
      if (!committed) {
        try {
          await runWithContentionRetry(() =>
            this.db.runTransaction(async (tx) => {
              const lockSnap = await tx.get(lockRef);
              const ld = lockSnap.exists ? lockSnap.data() : undefined;
              if (ld && ld.status === 'DELETING' && ld.lockToken === lockToken) {
                tx.set(lockRef, {
                  categoryId,
                  status: 'RELEASED',
                  lockToken: null,
                  actorId: ld.actorId ?? params.actor.uid,
                  expiresAtEpochMs: 0,
                  updatedAt: this.toTimestamp(new Date().toISOString()),
                });
              }
            })
          );
        } catch {
          // TTL auto-expires lock if cleanup fails transiently
        }
      }
    }
  }

  async reactivateCategory(params: {
    actor: AdminActorIdentity;
    categoryId: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ category: ServiceCategory }>> {
    return this.updateCategoryConfig({
      actor: params.actor,
      categoryId: params.categoryId,
      isActive: true,
      nowIso: params.nowIso,
    });
  }

  async decideCategoryRequest(params: {
    actor: AdminActorIdentity;
    requestId: string;
    approve: boolean;
    adminNote?: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ request: CategoryChangeRequest }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const requestId = clampString(params.requestId, 128);
    if (!requestId || !VALID_ID_REGEX.test(requestId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_REQUEST_ID',
        messageEn: 'Invalid category request ID.',
        messageAr: 'معرف طلب الفئة غير صالح.',
      };
    }

    const reqRef = this.db.doc(`category_requests/${requestId}`);
    const tombRef = this.db.doc('platform_settings/category_tombstones');
    const seedCategories = createInitialMarketplaceState(nowIso).categories;
    const adminNote = clampString(params.adminNote, 400) || null;
    const auditId = `aud_catreq_${shortSha256(`${requestId}:${params.approve}:${nowIso}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const preReqSnap = await reqRef.get();
    const preProviderId =
      preReqSnap.exists && typeof preReqSnap.data()?.providerId === 'string'
        ? String(preReqSnap.data()!.providerId)
        : '';
    const preServiceDocs =
      preProviderId && VALID_ID_REGEX.test(preProviderId)
        ? await paginateAllCollectionDocs(() =>
            this.db.collection('provider_services').where('providerId', '==', preProviderId)
          )
        : [];
    const preServiceEntries = preServiceDocs.map((d) => ({
      id: d.id,
      ref: this.db.doc(`provider_services/${d.id}`),
    }));

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction(async (tx) => {
        const authz = await this.verifyActorInTx(tx, params.actor, 'accounts:manage');
        if (!authz.ok) return authz;
        const reqSnap = await tx.get(reqRef);
        if (!reqSnap.exists || !reqSnap.data()) {
          return {
            ok: false as const,
            httpStatus: 404,
            code: 'REQUEST_NOT_FOUND',
            messageEn: 'Category change request not found.',
            messageAr: 'طلب تغيير الفئة غير موجود.',
          };
        }
        const rd = reqSnap.data()!;
        if (rd.status !== 'PENDING_REVIEW') {
          return {
            ok: false as const,
            httpStatus: 409,
            code: 'REQUEST_ALREADY_DECIDED',
            messageEn: 'This category request has already been decided.',
            messageAr: 'تم البت في طلب تغيير الفئة هذا مسبقاً.',
          };
        }

        const providerId = String(rd.providerId ?? '');
        const targetCat = String(rd.targetCategoryId ?? '').trim();
        const userRef = this.db.doc(`users/${providerId}`);
        const privRef = this.db.doc(`users/${providerId}/private/info`);
        const adminMsgId = `admmsg_catreq_${requestId}`;
        const adminMsgRef = this.db.doc(`admin_messages/${adminMsgId}`);
        const hasValidTargetCat = Boolean(targetCat && VALID_ID_REGEX.test(targetCat));
        const needsTargetCategoryCheck =
          params.approve &&
          hasValidTargetCat &&
          (rd.requestType === 'ADD_SECONDARY' || rd.requestType === 'CHANGE_PRIMARY');
        const needsWalkingToggleCheck =
          needsTargetCategoryCheck && isWalkingDeliveryCategory(targetCat);

        const [
          userSnap,
          privSnap,
          targetCatSnap,
          targetLockSnap,
          tombSnap,
          walkingSettingsSnap,
          adminMsgSnap,
          ...serviceSnaps
        ] = await Promise.all([
          tx.get(userRef),
          tx.get(privRef),
          hasValidTargetCat
            ? tx.get(this.db.doc(`categories/${targetCat}`))
            : Promise.resolve(null),
          needsTargetCategoryCheck
            ? tx.get(this.db.doc(`category_deletion_locks/${targetCat}`))
            : Promise.resolve(null),
          needsTargetCategoryCheck ? tx.get(tombRef) : Promise.resolve(null),
          needsWalkingToggleCheck
            ? tx.get(this.db.doc(WALKING_DELIVERY_SETTINGS_DOC_PATH))
            : Promise.resolve(null),
          tx.get(adminMsgRef),
          ...preServiceEntries.map((entry) => tx.get(entry.ref)),
        ]);

        const seedCat = seedCategories.find((c) => c.id === targetCat);
        const catData = targetCatSnap?.exists ? targetCatSnap.data() ?? {} : {};
        const categoryNameAr =
          typeof catData.nameAr === 'string' && catData.nameAr.trim()
            ? catData.nameAr.trim()
            : seedCat?.nameAr ?? null;
        const categoryNameEn =
          typeof catData.nameEn === 'string' && catData.nameEn.trim()
            ? catData.nameEn.trim()
            : seedCat?.nameEn ?? null;

        if (needsTargetCategoryCheck) {
          if (needsWalkingToggleCheck) {
            const walkingSettings = normalizeWalkingDeliverySettings(
              walkingSettingsSnap?.exists ? walkingSettingsSnap.data() ?? undefined : undefined
            );
            if (!walkingSettings.enabled) {
              return {
                ok: false as const,
                httpStatus: 403,
                code: 'WALKING_DELIVERY_DISABLED',
                messageEn: WALKING_DELIVERY_COPY.disabledEn,
                messageAr: WALKING_DELIVERY_COPY.disabledAr,
              };
            }
          }
          if (isCategoryDeletionLocked(targetLockSnap)) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'CATEGORY_DELETION_IN_PROGRESS',
              messageEn: `Target category "${targetCat}" is currently locked for deletion.`,
              messageAr: 'الفئة المستهدفة قيد الحذف حالياً ولا يمكن اعتماد الطلب.',
            };
          }
          const rawTombDeleted = tombSnap?.exists ? tombSnap.data()?.deletedIds : undefined;
          const deletedIds = Array.isArray(rawTombDeleted)
            ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
            : [];
          if (
            deletedIds.includes(targetCat) ||
            (!(targetCatSnap && targetCatSnap.exists) && !seedCat)
          ) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'CATEGORY_NOT_FOUND',
              messageEn: `Target category "${targetCat}" no longer exists.`,
              messageAr: 'الفئة المستهدفة لم تعد موجودة.',
            };
          }
          const catIsActive =
            typeof catData.isActive === 'boolean' ? catData.isActive : seedCat?.isActive ?? true;
          if (!catIsActive) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'CATEGORY_INACTIVE',
              messageEn: `Target category "${targetCat}" is currently inactive.`,
              messageAr: 'الفئة المستهدفة معطلة حالياً.',
            };
          }
          const ud = userSnap.exists ? userSnap.data() ?? {} : {};
          const rawProviderType = typeof ud.providerType === 'string' ? ud.providerType : '';
          const providerType: ProviderType =
            rawProviderType === 'CRAFTSMAN' ||
            rawProviderType === 'SHOP_STORE' ||
            rawProviderType === 'TRADER_MERCHANT' ||
            rawProviderType === 'SERVICE_PROVIDER' ||
            rawProviderType === 'HYBRID'
              ? rawProviderType
              : 'CRAFTSMAN';
          const activityType = (
            ud.activityType === 'SERVICES' ||
            ud.activityType === 'PRODUCTS_AND_GOODS' ||
            ud.activityType === 'BOTH'
              ? ud.activityType
              : 'SERVICES'
          ) as ActivityType;
          const rawCatApp = catData.activityApplicability ?? catData.activityType;
          const catApp: ActivityType =
            rawCatApp === 'SERVICES' || rawCatApp === 'PRODUCTS_AND_GOODS' || rawCatApp === 'BOTH'
              ? rawCatApp
              : seedCat?.activityApplicability ?? 'BOTH';
          if (!isProviderModeCompatibleWithCategory(providerType, activityType, catApp)) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'PROVIDER_MODE_CATEGORY_MISMATCH',
              messageEn: `Target category (${catApp}) is incompatible with provider mode (${providerType}/${activityType}).`,
              messageAr: 'الفئة المستهدفة غير متوافقة مع نوع حساب ونشاط مقدم الخدمة.',
            };
          }
        }

        const nowTs = this.toTimestamp(nowIso);
        const nextStatus: 'APPROVED' | 'REJECTED' = params.approve ? 'APPROVED' : 'REJECTED';

        if (params.approve && privSnap.exists && privSnap.data()) {
          const pd = { ...privSnap.data()! };
          let primary = typeof pd.primaryCategoryId === 'string' ? pd.primaryCategoryId : '';
          let secondaries = Array.isArray(pd.secondaryCategoryIds)
            ? pd.secondaryCategoryIds.filter((x): x is string => typeof x === 'string')
            : [];
          const removedCategoryIds = new Set<string>();
          if (rd.requestType === 'ADD_SECONDARY' && targetCat && targetCat !== primary) {
            if (!secondaries.includes(targetCat)) secondaries = [...secondaries, targetCat];
          } else if (rd.requestType === 'REMOVE_SECONDARY') {
            secondaries = secondaries.filter((id) => id !== targetCat);
            if (targetCat) removedCategoryIds.add(targetCat);
          } else if (rd.requestType === 'CHANGE_PRIMARY' && targetCat) {
            const oldPrimary = primary;
            primary = targetCat;
            secondaries = secondaries.filter((id) => id !== targetCat);
            if (rd.retainOldPrimaryAsSecondary && oldPrimary && oldPrimary !== targetCat) {
              secondaries = [...secondaries, oldPrimary];
            } else if (oldPrimary && oldPrimary !== targetCat) {
              removedCategoryIds.add(oldPrimary);
            }
          }
          tx.set(
            privRef,
            {
              primaryCategoryId: primary,
              secondaryCategoryIds: secondaries,
              updatedAt: nowTs,
            },
            { merge: true }
          );

          const planByServiceId = new Map<
            string,
            { action: 'REMAP' | 'WITHDRAW'; newCategoryId?: string }
          >();
          if (Array.isArray(rd.reconciliationPlan)) {
            for (const item of rd.reconciliationPlan) {
              if (!item || typeof item !== 'object') continue;
              const rec = item as Record<string, unknown>;
              const sId = typeof rec.serviceId === 'string' ? rec.serviceId.trim() : '';
              const action = rec.action === 'REMAP' ? 'REMAP' : rec.action === 'WITHDRAW' ? 'WITHDRAW' : null;
              if (!sId || !action) continue;
              const newCatId =
                typeof rec.newCategoryId === 'string' && VALID_ID_REGEX.test(rec.newCategoryId.trim())
                  ? rec.newCategoryId.trim()
                  : undefined;
              planByServiceId.set(sId, { action, newCategoryId: newCatId });
            }
          }

          for (let i = 0; i < preServiceEntries.length; i += 1) {
            const sSnap = serviceSnaps[i];
            const sd = sSnap?.exists ? sSnap.data() : undefined;
            if (!sd || sd.providerId !== providerId) continue;
            const serviceCategoryId = String(sd.categoryId ?? '');
            const planItem = planByServiceId.get(preServiceEntries[i].id);
            if (
              planItem?.action === 'REMAP' &&
              planItem.newCategoryId &&
              !removedCategoryIds.has(planItem.newCategoryId)
            ) {
              tx.set(
                preServiceEntries[i].ref,
                { categoryId: planItem.newCategoryId, updatedAt: nowTs },
                { merge: true }
              );
            } else if (
              planItem?.action === 'WITHDRAW' ||
              (sd.isActive !== false && removedCategoryIds.has(serviceCategoryId))
            ) {
              tx.set(
                preServiceEntries[i].ref,
                { isActive: false, updatedAt: nowTs },
                { merge: true }
              );
            }
          }
        }

        tx.set(
          reqRef,
          {
            status: nextStatus,
            adminNote,
            decidedAt: nowTs,
            decidedBy: authz.actorId,
            updatedAt: nowTs,
          },
          { merge: true }
        );
        tx.set(auditRef, {
          id: auditId,
          actorId: authz.actorId,
          action: params.approve ? 'CATEGORY_REQUEST_APPROVED' : 'CATEGORY_REQUEST_REJECTED',
          targetType: 'CATEGORY_REQUEST',
          targetId: requestId,
          summary: `${nextStatus} category request ${requestId} for provider ${providerId}.`,
          createdAt: nowTs,
        });
        if (!adminMsgSnap.exists && providerId) {
          const requestType = (rd.requestType ?? 'ADD_SECONDARY') as CategoryChangeRequest['requestType'];
          const adminMsg = buildCategoryDecisionAdminMessage({
            id: adminMsgId,
            recipientUid: providerId,
            requestType,
            approved: params.approve,
            categoryNameAr,
            categoryNameEn,
            targetCategoryId: targetCat || null,
            adminNote,
            createdAt: nowIso,
          });
          tx.set(
            adminMsgRef,
            {
              ...adminMsg,
              createdAt: nowTs,
            },
            { merge: false }
          );
        }

        return {
          ok: true as const,
          httpStatus: 200,
          data: {
            request: {
              id: requestId,
              providerId,
              requestType: (rd.requestType ?? 'ADD_SECONDARY') as CategoryChangeRequest['requestType'],
              targetCategoryId: String(rd.targetCategoryId ?? ''),
              retainOldPrimaryAsSecondary: Boolean(rd.retainOldPrimaryAsSecondary),
              reconciliationPlan: Array.isArray(rd.reconciliationPlan)
                ? (rd.reconciliationPlan as CategoryChangeRequest['reconciliationPlan'])
                : [],
              status: nextStatus,
              reason: String(rd.reason ?? ''),
              adminNote,
              createdAt: toIsoString(rd.createdAt, nowIso),
              decidedAt: nowIso,
            },
          },
        };
      })
    );
    return retryRes.value;
  }

  async initiateReclassification(params: {
    actor: AdminActorIdentity;
    providerId: string;
    targetProviderType: ProviderType;
    targetActivityType: ActivityType;
    reason: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ request: ProviderReclassificationRequest }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const providerId = clampString(params.providerId, 128);
    const reason = clampString(params.reason, 400);
    if (!providerId || !VALID_ID_REGEX.test(providerId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_USER_ID',
        messageEn: 'Invalid providerId.',
        messageAr: 'معرف مقدم الخدمة غير صالح.',
      };
    }
    if (reason.length < 3) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'REASON_REQUIRED',
        messageEn: 'A reason (min 3 characters) is required to initiate reclassification.',
        messageAr: 'يجب إدخال سبب واضح لطلب إعادة التصنيف.',
      };
    }

    const reqId = `reclass_${shortSha256(`${providerId}:${nowIso}:${params.targetProviderType}`, 20)}`;
    const reqRef = this.db.doc(`reclassification_requests/${reqId}`);
    const providerRef = this.db.doc(`users/${providerId}`);
    const privRef = this.db.doc(`users/${providerId}/private/info`);
    const tombRef = this.db.doc('platform_settings/category_tombstones');
    const seedCategories = createInitialMarketplaceState(nowIso).categories;
    const auditId = `aud_${reqId}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction(async (tx) => {
        const authz = await this.verifyActorInTx(tx, params.actor, 'accounts:manage');
        if (!authz.ok) return authz;
        const [provSnap, privSnap, tombSnap] = await Promise.all([
          tx.get(providerRef),
          tx.get(privRef),
          tx.get(tombRef),
        ]);
        if (!provSnap.exists || !provSnap.data()) {
          return {
            ok: false as const,
            httpStatus: 404,
            code: 'USER_NOT_FOUND',
            messageEn: 'Target provider was not found.',
            messageAr: 'مقدم الخدمة المستهدف غير موجود.',
          };
        }

        const pd = privSnap.exists ? privSnap.data() ?? {} : {};
        const primaryCategoryId =
          typeof pd.primaryCategoryId === 'string' && pd.primaryCategoryId.trim()
            ? pd.primaryCategoryId.trim()
            : '';
        if (primaryCategoryId && VALID_ID_REGEX.test(primaryCategoryId)) {
          const primaryCatSnap = await tx.get(this.db.doc(`categories/${primaryCategoryId}`));
          const rawTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
          const deletedIds = Array.isArray(rawTombDeleted)
            ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
            : [];
          const seedCat = seedCategories.find((c) => c.id === primaryCategoryId);
          if (!deletedIds.includes(primaryCategoryId) && (primaryCatSnap.exists || seedCat)) {
            const catData = primaryCatSnap.exists ? primaryCatSnap.data() ?? {} : {};
            const rawCatApp = catData.activityApplicability ?? catData.activityType;
            const catApp: ActivityType =
              rawCatApp === 'SERVICES' || rawCatApp === 'PRODUCTS_AND_GOODS' || rawCatApp === 'BOTH'
                ? rawCatApp
                : seedCat?.activityApplicability ?? 'BOTH';
            if (
              !isProviderModeCompatibleWithCategory(
                params.targetProviderType,
                params.targetActivityType,
                catApp
              )
            ) {
              return {
                ok: false as const,
                httpStatus: 400,
                code: 'PROVIDER_MODE_CATEGORY_MISMATCH',
                messageEn: `Target classification (${params.targetProviderType}/${params.targetActivityType}) is incompatible with provider's primary category (${catApp}).`,
                messageAr: 'نوع الحساب المطلوب غير متوافق مع التخصص الأساسي الحالي لمقدم الخدمة.',
              };
            }
          }
        }

        const nowTs = this.toTimestamp(nowIso);
        const docData = {
          id: reqId,
          providerId,
          initiatedBy: 'ADMIN' as const,
          targetProviderType: params.targetProviderType,
          targetActivityType: params.targetActivityType,
          storefrontPhotoUrl: null,
          status: 'AWAITING_PROVIDER_CONFIRMATION' as const,
          reason,
          adminNote: reason,
          initiatedByAdminId: authz.actorId,
          createdAt: nowTs,
          updatedAt: nowTs,
          decidedAt: null,
        };
        tx.set(reqRef, docData);
        tx.set(auditRef, {
          id: auditId,
          actorId: authz.actorId,
          action: 'RECLASSIFICATION_INITIATED',
          targetType: 'RECLASSIFICATION_REQUEST',
          targetId: reqId,
          summary: `Admin initiated reclassification for ${providerId} to ${params.targetProviderType}/${params.targetActivityType}.`,
          createdAt: nowTs,
        });

        return {
          ok: true as const,
          httpStatus: 201,
          data: {
            request: {
              id: reqId,
              providerId,
              initiatedBy: 'ADMIN' as const,
              targetProviderType: params.targetProviderType,
              targetActivityType: params.targetActivityType,
              storefrontPhotoUrl: null,
              status: 'AWAITING_PROVIDER_CONFIRMATION' as const,
              reason,
              adminNote: reason,
              createdAt: nowIso,
              decidedAt: null,
            },
          },
        };
      })
    );
    return retryRes.value;
  }

  async decideReclassification(params: {
    actor: AdminActorIdentity;
    requestId: string;
    approve: boolean;
    adminNote?: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ request: ProviderReclassificationRequest }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const requestId = clampString(params.requestId, 128);
    if (!requestId || !VALID_ID_REGEX.test(requestId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_REQUEST_ID',
        messageEn: 'Invalid reclassification request ID.',
        messageAr: 'معرف طلب إعادة التصنيف غير صالح.',
      };
    }

    const reqRef = this.db.doc(`reclassification_requests/${requestId}`);
    const tombRef = this.db.doc('platform_settings/category_tombstones');
    const seedCategories = createInitialMarketplaceState(nowIso).categories;
    const adminNote = clampString(params.adminNote, 400) || null;
    const auditId = `aud_recldec_${shortSha256(`${requestId}:${params.approve}:${nowIso}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const preReqSnap = await reqRef.get();
    const preProviderId =
      preReqSnap.exists && typeof preReqSnap.data()?.providerId === 'string'
        ? String(preReqSnap.data()!.providerId)
        : '';
    const preServiceDocs =
      preProviderId && VALID_ID_REGEX.test(preProviderId)
        ? await paginateAllCollectionDocs(() =>
            this.db.collection('provider_services').where('providerId', '==', preProviderId)
          )
        : [];
    const preServiceEntries = preServiceDocs.map((d) => ({
      id: d.id,
      ref: this.db.doc(`provider_services/${d.id}`),
    }));

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction(async (tx) => {
        const authz = await this.verifyActorInTx(tx, params.actor, 'accounts:manage');
        if (!authz.ok) return authz;
        const reqSnap = await tx.get(reqRef);
        if (!reqSnap.exists || !reqSnap.data()) {
          return {
            ok: false as const,
            httpStatus: 404,
            code: 'REQUEST_NOT_FOUND',
            messageEn: 'Reclassification request not found.',
            messageAr: 'طلب إعادة التصنيف غير موجود.',
          };
        }
        const rd = reqSnap.data()!;
        if (rd.status !== 'PENDING_REVIEW') {
          return {
            ok: false as const,
            httpStatus: 409,
            code: 'REQUEST_ALREADY_DECIDED',
            messageEn: 'This reclassification request is not awaiting admin review.',
            messageAr: 'هذا الطلب ليس في حالة انتظار مراجعة الإدارة.',
          };
        }

        const providerId = String(rd.providerId ?? '');
        const userRef = this.db.doc(`users/${providerId}`);
        const privRef = this.db.doc(`users/${providerId}/private/info`);
        const adminMsgId = `admmsg_reclass_${requestId}`;
        const adminMsgRef = this.db.doc(`admin_messages/${adminMsgId}`);
        const [userSnap, privSnap, tombSnap, adminMsgSnap, ...serviceSnaps] = await Promise.all([
          tx.get(userRef),
          tx.get(privRef),
          tx.get(tombRef),
          tx.get(adminMsgRef),
          ...preServiceEntries.map((entry) => tx.get(entry.ref)),
        ]);

        const targetProviderType = rd.targetProviderType as ProviderType;
        const targetActivityType = rd.targetActivityType as ActivityType;
        const pd = privSnap.exists ? privSnap.data() ?? {} : {};
        const finalStorefront =
          (typeof rd.storefrontPhotoUrl === 'string' && rd.storefrontPhotoUrl.trim()) ||
          (typeof pd.storefrontPhotoUrl === 'string' && pd.storefrontPhotoUrl.trim()) ||
          '';

        if (params.approve) {
          if (requiresStorefrontForProviderType(targetProviderType) && !finalStorefront) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'STOREFRONT_PHOTO_REQUIRED',
              messageEn: 'Storefront photo is required before approving this provider classification.',
              messageAr: 'صورة واجهة المحل مطلوبة قبل اعتماد هذا التصنيف.',
            };
          }
          const primaryCategoryId =
            typeof pd.primaryCategoryId === 'string' && pd.primaryCategoryId.trim()
              ? pd.primaryCategoryId.trim()
              : '';
          if (primaryCategoryId && VALID_ID_REGEX.test(primaryCategoryId)) {
            const primaryCatSnap = await tx.get(this.db.doc(`categories/${primaryCategoryId}`));
            const rawTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
            const deletedIds = Array.isArray(rawTombDeleted)
              ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
              : [];
            const seedCat = seedCategories.find((c) => c.id === primaryCategoryId);
            if (!deletedIds.includes(primaryCategoryId) && (primaryCatSnap.exists || seedCat)) {
              const catData = primaryCatSnap.exists ? primaryCatSnap.data() ?? {} : {};
              const rawCatApp = catData.activityApplicability ?? catData.activityType;
              const catApp: ActivityType =
                rawCatApp === 'SERVICES' || rawCatApp === 'PRODUCTS_AND_GOODS' || rawCatApp === 'BOTH'
                  ? rawCatApp
                  : seedCat?.activityApplicability ?? 'BOTH';
              if (
                !isProviderModeCompatibleWithCategory(
                  targetProviderType,
                  targetActivityType,
                  catApp
                )
              ) {
                return {
                  ok: false as const,
                  httpStatus: 400,
                  code: 'PROVIDER_MODE_CATEGORY_MISMATCH',
                  messageEn: `Target classification (${targetProviderType}/${targetActivityType}) is incompatible with primary category (${catApp}).`,
                  messageAr: 'نوع الحساب المطلوب غير متوافق مع التخصص الأساسي الحالي لمقدم الخدمة.',
                };
              }
            }
          }
        }

        const nowTs = this.toTimestamp(nowIso);
        const nextStatus: 'APPROVED' | 'REJECTED' = params.approve ? 'APPROVED' : 'REJECTED';

        if (params.approve && userSnap.exists) {
          tx.set(
            userRef,
            {
              providerType: rd.targetProviderType,
              activityType: rd.targetActivityType,
              updatedAt: nowTs,
            },
            { merge: true }
          );
          if (
            typeof rd.storefrontPhotoUrl === 'string' &&
            rd.storefrontPhotoUrl.trim().length > 0 &&
            privSnap.exists
          ) {
            tx.set(
              privRef,
              {
                storefrontPhotoUrl: rd.storefrontPhotoUrl.trim(),
                updatedAt: nowTs,
              },
              { merge: true }
            );
          }
          if (targetActivityType !== 'BOTH') {
            for (let i = 0; i < preServiceEntries.length; i += 1) {
              const sSnap = serviceSnaps[i];
              const sd = sSnap?.exists ? sSnap.data() : undefined;
              if (
                sd &&
                sd.providerId === providerId &&
                sd.isActive !== false &&
                sd.activityType !== targetActivityType
              ) {
                tx.set(
                  preServiceEntries[i].ref,
                  { isActive: false, updatedAt: nowTs },
                  { merge: true }
                );
              }
            }
          }
        }

        tx.set(
          reqRef,
          {
            status: nextStatus,
            adminNote,
            decidedAt: nowTs,
            decidedBy: authz.actorId,
            updatedAt: nowTs,
          },
          { merge: true }
        );
        tx.set(auditRef, {
          id: auditId,
          actorId: authz.actorId,
          action: params.approve ? 'RECLASSIFICATION_APPROVED' : 'RECLASSIFICATION_REJECTED',
          targetType: 'RECLASSIFICATION_REQUEST',
          targetId: requestId,
          summary: `${nextStatus} reclassification request ${requestId} for provider ${providerId}.`,
          createdAt: nowTs,
        });
        if (!adminMsgSnap.exists && providerId) {
          const adminMsg = buildReclassificationAdminMessage({
            id: adminMsgId,
            recipientUid: providerId,
            approved: params.approve,
            targetProviderType,
            targetActivityType,
            adminNote,
            relatedEntityId: requestId,
            createdAt: nowIso,
          });
          tx.set(
            adminMsgRef,
            {
              ...adminMsg,
              createdAt: nowTs,
            },
            { merge: false }
          );
        }

        return {
          ok: true as const,
          httpStatus: 200,
          data: {
            request: {
              id: requestId,
              providerId,
              initiatedBy: (rd.initiatedBy === 'ADMIN' ? 'ADMIN' : 'PROVIDER') as 'ADMIN' | 'PROVIDER',
              targetProviderType,
              targetActivityType,
              storefrontPhotoUrl:
                typeof rd.storefrontPhotoUrl === 'string' ? rd.storefrontPhotoUrl : null,
              status: nextStatus,
              reason: String(rd.reason ?? ''),
              adminNote,
              createdAt: toIsoString(rd.createdAt, nowIso),
              decidedAt: nowIso,
            },
          },
        };
      })
    );
    return retryRes.value;
  }

  async toggleReviewVisibility(params: {
    actor: AdminActorIdentity;
    reviewId: string;
    hide: boolean;
    moderationNote?: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ review: AdminReviewRecord }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const reviewId = clampString(params.reviewId, 128);
    if (!reviewId || !VALID_ID_REGEX.test(reviewId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_REVIEW_ID',
        messageEn: 'Invalid reviewId.',
        messageAr: 'معرف التقييم غير صالح.',
      };
    }

    const reviewRef = this.db.doc(`reviews/${reviewId}`);
    const moderationNote = clampString(params.moderationNote, 300) || null;
    const auditId = `aud_revmod_${shortSha256(`${reviewId}:${params.hide}:${nowIso}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction(async (tx) => {
        const authz = await this.verifyActorInTx(tx, params.actor, 'accounts:manage');
        if (!authz.ok) return authz;
        const snap = await tx.get(reviewRef);
        if (!snap.exists || !snap.data()) {
          return {
            ok: false as const,
            httpStatus: 404,
            code: 'REVIEW_NOT_FOUND',
            messageEn: 'Review not found.',
            messageAr: 'التقييم غير موجود.',
          };
        }
        const rd = snap.data()!;
        const wasHidden = Boolean(rd.isHidden);
        const nextHidden = Boolean(params.hide);
        const visibilityChanged = wasHidden !== nextHidden;
        const providerId = clampString(rd.providerId, 128);
        const reviewRating = Math.max(1, Math.min(5, Math.round(Number(rd.rating ?? 0))));
        const hasValidRating = Number.isFinite(Number(rd.rating)) && Number(rd.rating) >= 1 && Number(rd.rating) <= 5;

        // Phase 1B: Read provider counter shard strictly BEFORE any transaction writes
        const shouldAdjustCounterShard =
          visibilityChanged && hasValidRating && Boolean(providerId) && VALID_ID_REGEX.test(providerId);
        const counterShardId = shouldAdjustCounterShard
          ? pickShardId(DEFAULT_PROVIDER_SHARD_COUNT, reviewId)
          : null;
        const counterShardRef =
          shouldAdjustCounterShard && counterShardId
            ? this.db.doc(`users/${providerId}/counter_shards/${counterShardId}`)
            : null;
        const counterShardSnap = counterShardRef ? await tx.get(counterShardRef) : null;

        const nowTs = this.toTimestamp(nowIso);
        tx.set(
          reviewRef,
          {
            isHidden: nextHidden,
            moderationNote,
            updatedAt: nowTs,
          },
          { merge: true }
        );

        if (counterShardRef && counterShardId) {
          const existingRaw =
            counterShardSnap?.exists && counterShardSnap.data() ? counterShardSnap.data()! : null;
          const existingShard: ProviderCounterShard | undefined = existingRaw
            ? {
                shardId:
                  typeof existingRaw.shardId === 'string' && existingRaw.shardId
                    ? existingRaw.shardId
                    : counterShardId,
                completedMatchesCount: Math.max(
                  0,
                  Math.round(Number(existingRaw.completedMatchesCount ?? 0) || 0)
                ),
                ratingSum: Math.max(0, Math.round(Number(existingRaw.ratingSum ?? 0) || 0)),
                ratingCount: Math.max(0, Math.round(Number(existingRaw.ratingCount ?? 0) || 0)),
                updatedAt: toIsoString(existingRaw.updatedAt, nowIso),
              }
            : undefined;
          const ratingDelta = nextHidden ? -reviewRating : reviewRating;
          const countDelta = nextHidden ? -1 : 1;
          const updatedShard = applyCounterShardDelta(
            existingShard,
            counterShardId,
            { ratingSumDelta: ratingDelta, ratingCountDelta: countDelta },
            nowIso
          );
          tx.set(counterShardRef, {
            ...updatedShard,
            updatedAt: nowTs,
          });
        }

        tx.set(auditRef, {
          id: auditId,
          actorId: authz.actorId,
          action: nextHidden ? 'REVIEW_HIDDEN' : 'REVIEW_RESTORED',
          targetType: 'REVIEW',
          targetId: reviewId,
          summary: `${nextHidden ? 'Hid' : 'Restored'} review ${reviewId}.`,
          createdAt: nowTs,
        });

        return {
          ok: true as const,
          httpStatus: 200,
          data: {
            review: {
              id: reviewId,
              matchId: String(rd.matchId ?? reviewId),
              jobId: String(rd.jobId ?? rd.matchId ?? reviewId),
              customerId: String(rd.customerId ?? ''),
              providerId,
              rating: Number(rd.rating ?? 5),
              comment: String(rd.comment ?? ''),
              isHidden: nextHidden,
              moderationNote,
              createdAt: toIsoString(rd.createdAt, nowIso),
            },
          },
        };
      })
    );
    return retryRes.value;
  }

  async listComplaints(params: {
    actor: AdminActorIdentity;
    status?: ComplaintStatus | 'ALL';
    limit?: number;
  }): Promise<
    AdminOpResult<{
      complaints: ComplaintRecord[];
      openCount: number;
      totalCount: number;
    }>
  > {
    const authz = await this.verifyActorForRead(params.actor, 'accounts:manage');
    if (!authz.ok) return authz;

    const statusFilter: ComplaintStatus | 'ALL' =
      params.status === 'OPEN' || params.status === 'REPLIED' || params.status === 'CLOSED'
        ? params.status
        : 'ALL';
    const maxLimit = Math.min(Math.max(Math.round(Number(params.limit) || 150), 1), 250);

    const docs = await paginateAllCollectionDocs(() => this.db.collection('complaints'));
    const fallbackNow = new Date().toISOString();
    const mapped: ComplaintRecord[] = docs.map((snap) => {
      const d = snap.data() ?? {};
      const statusRaw = String(d.status ?? 'OPEN');
      const status: ComplaintStatus =
        statusRaw === 'REPLIED' || statusRaw === 'CLOSED' ? statusRaw : 'OPEN';
      const roleRaw = String(d.userRoleContext ?? 'CUSTOMER');
      const userRoleContext: ComplaintUserRoleContext =
        roleRaw === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER';
      const catRaw = String(d.category ?? 'SUGGESTION_OTHER');
      const category: ComplaintCategory =
        catRaw === 'WALLET_PAYMENT' ||
        catRaw === 'PARTY_COMPLAINT' ||
        catRaw === 'JOB_MATCH_ISSUE' ||
        catRaw === 'TECHNICAL_ISSUE'
          ? catRaw
          : 'SUGGESTION_OTHER';
      return {
        id: snap.id,
        uid: String(d.uid ?? ''),
        userRoleContext,
        userName: String(d.userName ?? ''),
        userPhone: String(d.userPhone ?? ''),
        category,
        relatedJobId: typeof d.relatedJobId === 'string' && d.relatedJobId ? d.relatedJobId : null,
        relatedJobSummary:
          typeof d.relatedJobSummary === 'string' && d.relatedJobSummary ? d.relatedJobSummary : null,
        subject: String(d.subject ?? ''),
        message: String(d.message ?? ''),
        status,
        adminReply: typeof d.adminReply === 'string' && d.adminReply ? d.adminReply : null,
        repliedByAdminUid:
          typeof d.repliedByAdminUid === 'string' && d.repliedByAdminUid ? d.repliedByAdminUid : null,
        repliedAt: d.repliedAt ? toIsoString(d.repliedAt, fallbackNow) : null,
        createdAt: toIsoString(d.createdAt, fallbackNow),
        updatedAt: toIsoString(d.updatedAt ?? d.createdAt, fallbackNow),
      };
    });

    mapped.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const openCount = mapped.filter((c) => c.status === 'OPEN').length;
    const filtered =
      statusFilter === 'ALL' ? mapped : mapped.filter((c) => c.status === statusFilter);

    return {
      ok: true,
      httpStatus: 200,
      data: {
        complaints: filtered.slice(0, maxLimit),
        openCount,
        totalCount: mapped.length,
      },
    };
  }

  async replyComplaint(params: {
    actor: AdminActorIdentity;
    complaintId: string;
    reply?: string;
    status?: Exclude<ComplaintStatus, 'OPEN'>;
    nowIso?: string;
  }): Promise<
    AdminOpResult<{
      complaint: ComplaintRecord;
      createdAdminMessage: AdminMessageRecord | null;
    }>
  > {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const complaintId = clampString(params.complaintId, 128);
    if (!complaintId || !VALID_ID_REGEX.test(complaintId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_COMPLAINT_ID',
        messageEn: 'Invalid complaint ID.',
        messageAr: 'معرف الشكوى غير صالح.',
      };
    }

    if (
      params.status !== undefined &&
      params.status !== 'REPLIED' &&
      params.status !== 'CLOSED'
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_COMPLAINT_STATUS',
        messageEn: 'Target complaint status must be REPLIED or CLOSED.',
        messageAr: 'حالة الشكوى المستهدفة يجب أن تكون REPLIED أو CLOSED.',
      };
    }

    if (params.reply !== undefined && typeof params.reply !== 'string') {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_REPLY',
        messageEn: 'Admin reply must be a string.',
        messageAr: 'نص الرد الإداري غير صالح.',
      };
    }

    const nextStatus: Exclude<ComplaintStatus, 'OPEN'> = params.status ?? 'REPLIED';
    const trimmedReply = typeof params.reply === 'string' ? params.reply.trim() : '';
    if (trimmedReply.length > ADMIN_REPLY_MAX) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'REPLY_TOO_LONG',
        messageEn: `Admin reply exceeds ${ADMIN_REPLY_MAX} characters.`,
        messageAr: `الرد الإداري طويل جداً (الحد الأقصى ${ADMIN_REPLY_MAX} حرفاً).`,
      };
    }

    const complaintRef = this.db.doc(`complaints/${complaintId}`);
    const adminMsgId = trimmedReply
      ? `admmsg_cmp_${complaintId}_${shortSha256(trimmedReply, 16)}`
      : null;
    const adminMsgRef = adminMsgId ? this.db.doc(`admin_messages/${adminMsgId}`) : null;
    const auditId = `aud_cmp_${shortSha256(`${complaintId}:${nextStatus}:${trimmedReply}:${nowIso}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction(async (tx) => {
        const authz = await this.verifyActorInTx(tx, params.actor, 'accounts:manage');
        if (!authz.ok) return authz;

        const [complaintSnap, adminMsgSnap] = await Promise.all([
          tx.get(complaintRef),
          adminMsgRef ? tx.get(adminMsgRef) : Promise.resolve(null),
        ]);

        if (!complaintSnap.exists || !complaintSnap.data()) {
          return {
            ok: false as const,
            httpStatus: 404,
            code: 'COMPLAINT_NOT_FOUND',
            messageEn: 'Complaint not found.',
            messageAr: 'الشكوى غير موجودة.',
          };
        }

        const cd = complaintSnap.data()!;
        const existingReply = typeof cd.adminReply === 'string' ? cd.adminReply.trim() : '';
        const hasExistingReply = existingReply.length > 0;

        if ((nextStatus === 'REPLIED' || !hasExistingReply) && trimmedReply.length < ADMIN_REPLY_MIN) {
          return {
            ok: false as const,
            httpStatus: 400,
            code: 'REPLY_REQUIRED',
            messageEn: `Admin reply (at least ${ADMIN_REPLY_MIN} characters) is required.`,
            messageAr: 'يرجى كتابة رد واضح للشكوى قبل الإرسال.',
          };
        }

        const isClosingWithoutNewReply =
          nextStatus === 'CLOSED' && trimmedReply.length === 0 && hasExistingReply;
        const replyChanged =
          trimmedReply.length >= ADMIN_REPLY_MIN && trimmedReply !== existingReply;
        const effectiveReply = isClosingWithoutNewReply ? existingReply : trimmedReply;

        const recipientUid = String(cd.uid ?? '');
        const complaintSubject = String(cd.subject ?? '');
        const catRaw = String(cd.category ?? 'SUGGESTION_OTHER');
        const complaintCategory: ComplaintCategory =
          catRaw === 'WALLET_PAYMENT' ||
          catRaw === 'PARTY_COMPLAINT' ||
          catRaw === 'JOB_MATCH_ISSUE' ||
          catRaw === 'TECHNICAL_ISSUE'
            ? catRaw
            : 'SUGGESTION_OTHER';
        const roleRaw = String(cd.userRoleContext ?? 'CUSTOMER');
        const userRoleContext: ComplaintUserRoleContext =
          roleRaw === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER';
        const createdAtIso = toIsoString(cd.createdAt, nowIso);
        const existingRepliedAtIso = cd.repliedAt ? toIsoString(cd.repliedAt, nowIso) : null;
        const nowTs = this.toTimestamp(nowIso);
        const effectiveRepliedAtIso = replyChanged ? nowIso : existingRepliedAtIso ?? nowIso;
        const effectiveRepliedByUid = replyChanged
          ? authz.actorId
          : typeof cd.repliedByAdminUid === 'string' && cd.repliedByAdminUid
            ? cd.repliedByAdminUid
            : authz.actorId;

        tx.set(
          complaintRef,
          {
            status: nextStatus,
            adminReply: effectiveReply || null,
            repliedByAdminUid: effectiveRepliedByUid,
            repliedAt: replyChanged ? nowTs : cd.repliedAt ?? nowTs,
            updatedAt: nowTs,
          },
          { merge: true }
        );

        let createdAdminMessage: AdminMessageRecord | null = null;
        if (replyChanged && adminMsgRef && adminMsgId && effectiveReply && recipientUid && !adminMsgSnap?.exists) {
          createdAdminMessage = buildComplaintReplyAdminMessage({
            id: adminMsgId,
            recipientUid,
            complaintId,
            complaintSubject,
            complaintCategory,
            reply: effectiveReply,
            createdAt: nowIso,
          });
          tx.set(
            adminMsgRef,
            {
              ...createdAdminMessage,
              createdAt: nowTs,
            },
            { merge: false }
          );
        }

        tx.set(auditRef, {
          id: auditId,
          actorId: authz.actorId,
          action: nextStatus === 'CLOSED' ? 'COMPLAINT_CLOSED' : 'COMPLAINT_REPLIED',
          targetType: 'COMPLAINT',
          targetId: complaintId,
          summary: `${nextStatus === 'CLOSED' ? 'Closed' : 'Replied to'} complaint ${complaintId} for user ${recipientUid}.`,
          createdAt: nowTs,
        });

        const updatedComplaint: ComplaintRecord = {
          id: complaintId,
          uid: recipientUid,
          userRoleContext,
          userName: String(cd.userName ?? ''),
          userPhone: String(cd.userPhone ?? ''),
          category: complaintCategory,
          relatedJobId:
            typeof cd.relatedJobId === 'string' && cd.relatedJobId ? cd.relatedJobId : null,
          relatedJobSummary:
            typeof cd.relatedJobSummary === 'string' && cd.relatedJobSummary
              ? cd.relatedJobSummary
              : null,
          subject: complaintSubject,
          message: String(cd.message ?? ''),
          status: nextStatus,
          adminReply: effectiveReply || null,
          repliedByAdminUid: effectiveRepliedByUid,
          repliedAt: effectiveRepliedAtIso,
          createdAt: createdAtIso,
          updatedAt: nowIso,
        };

        return {
          ok: true as const,
          httpStatus: 200,
          data: {
            complaint: updatedComplaint,
            createdAdminMessage,
          },
        };
      })
    );
    return retryRes.value;
  }
}

/**
 * Idempotent, non-destructive startup seed for `cat_nearby_delivery` and its initial
 * 5 EGP CATEGORY_OVERRIDE rules in Firestore (both fresh and existing databases).
 *
 * Guarantees:
 * - Runs at most once (`platform_settings/nearby_delivery_seed_v1.seeded === true`).
 * - Never overwrites admin-edited category fields, archived (`isActive: false`), or tombstoned deletions.
 * - Never overwrites or re-creates admin-modified/deleted/reset fee overrides once seeded.
 */
export async function ensureNearbyDeliveryCatalogSeeded(params: {
  db: ProfileReviewFirestoreClient;
  toTimestamp: (iso: string) => unknown;
  nowIso?: string;
}): Promise<{ applied: boolean }> {
  const { db, toTimestamp } = params;
  const nowIso = params.nowIso ?? new Date().toISOString();
  const seedState = createInitialMarketplaceState(nowIso);
  const seedCat = seedState.categories.find((c) => c.id === 'cat_nearby_delivery');
  if (!seedCat) return { applied: false };

  const markerRef = db.doc('platform_settings/nearby_delivery_seed_v1');
  const catRef = db.doc('categories/cat_nearby_delivery');
  const tombRef = db.doc('platform_settings/category_tombstones');
  const custFeeRef = db.doc('fee_configs/fee_customer_category_override_cat_nearby_delivery_all');
  const provFeeRef = db.doc('fee_configs/fee_provider_category_override_cat_nearby_delivery_all');

  const res = await runWithContentionRetry(() =>
    db.runTransaction(async (tx) => {
      const [markerSnap, catSnap, tombSnap, custFeeSnap, provFeeSnap] = await Promise.all([
        tx.get(markerRef),
        tx.get(catRef),
        tx.get(tombRef),
        tx.get(custFeeRef),
        tx.get(provFeeRef),
      ]);

      if (markerSnap.exists && markerSnap.data()?.seeded === true) {
        return { ok: true as const, applied: false };
      }

      const rawTomb = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
      const deletedIds = Array.isArray(rawTomb)
        ? rawTomb.filter((x: unknown): x is string => typeof x === 'string')
        : [];
      const isTombstoned = deletedIds.includes('cat_nearby_delivery');
      const nowTs = toTimestamp(nowIso);

      if (!isTombstoned) {
        if (!catSnap.exists) {
          tx.set(catRef, {
            id: seedCat.id,
            slug: seedCat.slug,
            nameAr: seedCat.nameAr,
            nameEn: seedCat.nameEn,
            parentId: seedCat.parentId,
            activityApplicability: seedCat.activityApplicability,
            isActive: seedCat.isActive,
            openWindowMinutes: seedCat.openWindowMinutes,
            noticeAr: seedCat.noticeAr ?? null,
            noticeEn: seedCat.noticeEn ?? null,
            updatedBy: 'system_seed',
            createdAt: nowTs,
            updatedAt: nowTs,
          });
        }
        if (!custFeeSnap.exists) {
          tx.set(custFeeRef, {
            id: 'fee_customer_category_override_cat_nearby_delivery_all',
            side: 'CUSTOMER',
            scope: 'CATEGORY_OVERRIDE',
            categoryId: 'cat_nearby_delivery',
            activityType: null,
            amountEgp: 5,
            updatedAt: nowTs,
            updatedBy: 'system_seed',
          });
        }
        if (!provFeeSnap.exists) {
          tx.set(provFeeRef, {
            id: 'fee_provider_category_override_cat_nearby_delivery_all',
            side: 'PROVIDER',
            scope: 'CATEGORY_OVERRIDE',
            categoryId: 'cat_nearby_delivery',
            activityType: null,
            amountEgp: 5,
            updatedAt: nowTs,
            updatedBy: 'system_seed',
          });
        }
      }

      tx.set(markerRef, {
        seeded: true,
        version: 1,
        seededAt: nowTs,
      });

      return { ok: true as const, applied: !isTombstoned };
    })
  );

  return { applied: res.value.applied };
}
