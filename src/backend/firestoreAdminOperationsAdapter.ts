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

import { createHash } from 'node:crypto';
import {
  type AdminActorIdentity,
  type AdminPermission,
} from '../domain/profileReview.ts';
import type {
  AccountStatus,
  AdminRole,
  FeeResolverScope,
  FeeSide,
  JobActivityType,
} from '../domain/types.ts';
import { runWithContentionRetry } from '../lib/shardedCounters.ts';
import {
  getPublicPaymobConfigStatus,
  type PublicPaymobConfigStatus,
} from './paymob.ts';
import type { FirestoreTimestampFactory } from './firestorePaymobAdapter.ts';
import type {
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
  communicationWindowHours: number;
  minTopUpEgp: number;
  defaultCustomerFeeEgp: number;
  defaultProviderFeeEgp: number;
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
  code: string;
  targetRole: 'CUSTOMER' | 'PROVIDER';
  targetUserId: string;
  discountType: 'FIXED_EGP' | 'FREE_MATCH';
  value: number;
  titleAr: string;
  titleEn: string;
  status: 'ACTIVE' | 'USED' | 'EXPIRED' | 'REVOKED';
  validFrom: string;
  validTo: string;
  createdAt: string;
  updatedAt: string;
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

  updatePlatformSettings(params: {
    actor: AdminActorIdentity;
    jobOpenWindowMinutes?: number;
    communicationWindowHours?: number;
    minTopUpEgp?: number;
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
    nowIso?: string;
  }): Promise<AdminOpResult<{ updated: boolean; settings: PersistedPlatformSettingsRecord }>>;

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
    targetRole: 'CUSTOMER' | 'PROVIDER';
    code: string;
    discountType: 'FREE_MATCH' | 'FIXED_EGP';
    valueEgp: number;
    validDays: number;
    titleAr?: string;
    titleEn?: string;
    idempotencyKey: string;
    nowIso?: string;
  }): Promise<AdminOpResult<{ duplicate: boolean; promotion: PersistedPromotionRecord }>>;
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

const DEFAULT_PLATFORM_SETTINGS: Omit<PersistedPlatformSettingsRecord, 'updatedAt' | 'updatedBy'> = {
  jobOpenWindowMinutes: 30,
  communicationWindowHours: 24,
  minTopUpEgp: 50,
  defaultCustomerFeeEgp: 25,
  defaultProviderFeeEgp: 35,
};

const DEFAULT_PAYMENT_GATEWAY_CONFIG: Omit<
  PersistedPaymentGatewayConfig,
  'updatedAt' | 'updatedBy'
> = {
  cardEnabled: true,
  walletEnabled: false,
  minTopUpEgp: 10,
  maxTopUpEgp: 50_000,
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

export class FirestoreAdminOperationsAdapter implements FirestoreAdminOperationsBackend {
  private readonly db: ProfileReviewFirestoreClient;
  private readonly toTimestamp: FirestoreTimestampFactory;
  private readonly envSource: () => Record<string, string | undefined>;

  constructor(options: {
    db: ProfileReviewFirestoreClient;
    toTimestamp?: FirestoreTimestampFactory;
    envSource?: () => Record<string, string | undefined>;
  }) {
    this.db = options.db;
    this.toTimestamp = options.toTimestamp ?? ((iso) => new Date(iso));
    this.envSource = options.envSource ?? (() => process.env);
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

    const amountNum = Number(params.amountEgp);
    if (!Number.isFinite(amountNum) || amountNum < 0 || amountNum > MAX_FEE_AMOUNT_EGP) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_FEE_AMOUNT',
        messageEn: `Fee amount must be between 0 and ${MAX_FEE_AMOUNT_EGP} EGP.`,
        messageAr: `يجب أن تكون قيمة الرسم بين 0 و ${MAX_FEE_AMOUNT_EGP} ج.م.`,
      };
    }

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
    const auditId = `aud_fee_${shortSha256(`${docId}:${nowIso}:${normalizedAmountEgp}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'fees:manage');
          if (!authz.ok) return authz;

          const existingSnap = await tx.get(feeRef);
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

          tx.set(feeRef, {
            ...record,
            updatedAt: this.toTimestamp(nowIso),
          });

          tx.set(auditRef, {
            id: auditId,
            actorId: authz.actorId,
            action: 'ADMIN_FEE_CONFIG_UPDATE',
            targetType: 'FEE_CONFIG',
            targetId: docId,
            summary: `Updated fee ${docId} (${params.side}/${params.scope}): ${prevAmount ?? 'unset'} -> ${normalizedAmountEgp} EGP.`,
            createdAt: this.toTimestamp(nowIso),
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

  // ---------------------------------------------------------------------------
  // 4. Durable Platform Settings Update
  // ---------------------------------------------------------------------------

  async updatePlatformSettings(params: {
    actor: AdminActorIdentity;
    jobOpenWindowMinutes?: number;
    communicationWindowHours?: number;
    minTopUpEgp?: number;
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
    nowIso?: string;
  }): Promise<AdminOpResult<{ updated: boolean; settings: PersistedPlatformSettingsRecord }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const hasAnyField =
      params.jobOpenWindowMinutes !== undefined ||
      params.communicationWindowHours !== undefined ||
      params.minTopUpEgp !== undefined ||
      params.defaultCustomerFeeEgp !== undefined ||
      params.defaultProviderFeeEgp !== undefined;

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
      val: number | undefined,
      min: number,
      max: number,
      field: string
    ): string | null => {
      if (val === undefined) return null;
      if (!Number.isFinite(val) || val < min || val > max) {
        return `${field} must be between ${min} and ${max}.`;
      }
      return null;
    };

    const validationError =
      validateRange(params.jobOpenWindowMinutes, 5, 1440, 'jobOpenWindowMinutes') ??
      validateRange(params.communicationWindowHours, 1, 168, 'communicationWindowHours') ??
      validateRange(params.minTopUpEgp, 1, 50_000, 'minTopUpEgp') ??
      validateRange(params.defaultCustomerFeeEgp, 0, MAX_FEE_AMOUNT_EGP, 'defaultCustomerFeeEgp') ??
      validateRange(params.defaultProviderFeeEgp, 0, MAX_FEE_AMOUNT_EGP, 'defaultProviderFeeEgp');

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
    const auditId = `aud_set_${shortSha256(`${nowIso}:${JSON.stringify(params)}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'settings:manage');
          if (!authz.ok) return authz;

          const snap = await tx.get(settingsRef);
          const current = snap.exists ? snap.data() ?? {} : {};

          const merged: PersistedPlatformSettingsRecord = {
            jobOpenWindowMinutes: Math.round(
              params.jobOpenWindowMinutes ??
                Number(current.jobOpenWindowMinutes ?? DEFAULT_PLATFORM_SETTINGS.jobOpenWindowMinutes)
            ),
            communicationWindowHours: Math.round(
              params.communicationWindowHours ??
                Number(
                  current.communicationWindowHours ??
                    DEFAULT_PLATFORM_SETTINGS.communicationWindowHours
                )
            ),
            minTopUpEgp: fromCents(
              toCents(
                params.minTopUpEgp ??
                  Number(current.minTopUpEgp ?? DEFAULT_PLATFORM_SETTINGS.minTopUpEgp)
              )
            ),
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
            updatedAt: nowIso,
            updatedBy: authz.actorId,
          };

          tx.set(settingsRef, {
            ...merged,
            updatedAt: this.toTimestamp(nowIso),
          });

          tx.set(auditRef, {
            id: auditId,
            actorId: authz.actorId,
            action: 'ADMIN_PLATFORM_SETTINGS_UPDATE',
            targetType: 'PLATFORM_SETTINGS',
            targetId: 'global',
            summary: `Updated platform settings: openWindow=${merged.jobOpenWindowMinutes}m, commWindow=${merged.communicationWindowHours}h, minTopUp=${merged.minTopUpEgp}, custFee=${merged.defaultCustomerFeeEgp}, provFee=${merged.defaultProviderFeeEgp}.`,
            createdAt: this.toTimestamp(nowIso),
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
    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'payments:manage');
          if (!authz.ok) return authz;

          const snap = await tx.get(configRef);
          const raw = snap.exists ? snap.data() ?? {} : {};
          const nowIso = new Date().toISOString();
          const config: PersistedPaymentGatewayConfig = {
            cardEnabled:
              typeof raw.cardEnabled === 'boolean'
                ? raw.cardEnabled
                : DEFAULT_PAYMENT_GATEWAY_CONFIG.cardEnabled,
            walletEnabled:
              typeof raw.walletEnabled === 'boolean'
                ? raw.walletEnabled
                : DEFAULT_PAYMENT_GATEWAY_CONFIG.walletEnabled,
            minTopUpEgp: Number.isFinite(Number(raw.minTopUpEgp))
              ? fromCents(toCents(Number(raw.minTopUpEgp)))
              : DEFAULT_PAYMENT_GATEWAY_CONFIG.minTopUpEgp,
            maxTopUpEgp: Number.isFinite(Number(raw.maxTopUpEgp))
              ? fromCents(toCents(Number(raw.maxTopUpEgp)))
              : DEFAULT_PAYMENT_GATEWAY_CONFIG.maxTopUpEgp,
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
              runtimeStatus: getPublicPaymobConfigStatus(this.envSource()),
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

    const configRef = this.db.doc('platform_settings/payment_config');
    const auditId = `aud_paycfg_${shortSha256(`${nowIso}:${JSON.stringify(patch)}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'payments:manage');
          if (!authz.ok) return authz;

          const snap = await tx.get(configRef);
          const current = snap.exists ? snap.data() ?? {} : {};

          const nextMin =
            patch.minTopUpEgp !== undefined
              ? Number(patch.minTopUpEgp)
              : Number(current.minTopUpEgp ?? DEFAULT_PAYMENT_GATEWAY_CONFIG.minTopUpEgp);
          const nextMax =
            patch.maxTopUpEgp !== undefined
              ? Number(patch.maxTopUpEgp)
              : Number(current.maxTopUpEgp ?? DEFAULT_PAYMENT_GATEWAY_CONFIG.maxTopUpEgp);

          if (
            !Number.isFinite(nextMin) ||
            !Number.isFinite(nextMax) ||
            nextMin < 1 ||
            nextMax > 50_000 ||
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
                : DEFAULT_PAYMENT_GATEWAY_CONFIG.cardEnabled,
            walletEnabled:
              typeof patch.walletEnabled === 'boolean'
                ? patch.walletEnabled
                : typeof current.walletEnabled === 'boolean'
                ? current.walletEnabled
                : DEFAULT_PAYMENT_GATEWAY_CONFIG.walletEnabled,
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
            tx.set(configRef, {
              ...merged,
              updatedAt: this.toTimestamp(nowIso),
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
              runtimeStatus: getPublicPaymobConfigStatus(this.envSource()),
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

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'accounts:manage');
          if (!authz.ok) return authz;

          const [userSnap, targetAdminSnap, targetPrivateSnap] = await Promise.all([
            tx.get(userRef),
            tx.get(targetAdminRef),
            tx.get(targetPrivateRef),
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

          const updatedUser: Record<string, unknown> = {
            ...userData,
            accountStatus: params.nextStatus,
            updatedAt: this.toTimestamp(nowIso),
          };
          if (params.nextStatus === 'SUSPENDED') {
            updatedUser.isAvailable = false;
            updatedUser.suspensionReason = visibleReason;
          } else {
            delete updatedUser.suspensionReason;
          }

          tx.set(userRef, updatedUser, { merge: false });

          tx.set(auditRef, {
            id: auditId,
            actorId: authz.actorId,
            action:
              params.nextStatus === 'SUSPENDED'
                ? 'ADMIN_ACCOUNT_SUSPEND'
                : 'ADMIN_ACCOUNT_REACTIVATE',
            targetType: 'USER',
            targetId: userId,
            summary: `Changed ${actualRole} ${userId} accountStatus ${String(userData.accountStatus ?? 'ACTIVE')} -> ${params.nextStatus}. Visible: ${visibleReason || 'n/a'}. Internal: ${internalNote || 'n/a'}.`,
            createdAt: this.toTimestamp(nowIso),
          });

          return {
            ok: true as const,
            httpStatus: 200,
            data: { status: params.nextStatus, userId },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    return retryRes.value;
  }

  // ---------------------------------------------------------------------------
  // 7. Bounded Non-Destructive Maintenance Runner
  //    Uses verified composite indexes:
  //    - jobs(status ASC, updatedAt ASC, __name__ ASC) [Index #9]
  //    - promotions(status ASC, validTo ASC, __name__ ASC) [Index #13]
  // ---------------------------------------------------------------------------

  async runMaintenance(params: {
    actor: AdminActorIdentity;
    idempotencyKey?: string;
    batchLimit?: number;
    nowIso?: string;
  }): Promise<AdminOpResult<AdminMaintenanceRunResult>> {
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
    const runId = idemKey
      ? `maint_${shortSha256(idemKey, 24)}`
      : `maint_${shortSha256(`${params.actor.uid}:${nowIso}`, 24)}`;
    const runRef = this.db.doc(`maintenance_runs/${runId}`);

    // Pre-check authorization & idempotent replay (resumable if prior run did not reach COMPLETED)
    const authAndReplay = await this.db.runTransaction(async (tx) => {
      const authz = await this.verifyActorInTx(tx, params.actor, 'maintenance:run');
      if (!authz.ok) return authz;
      const runSnap = await tx.get(runRef);
      if (idemKey && runSnap.exists) {
        const d = runSnap.data() ?? {};
        const runStatus = typeof d.status === 'string' ? d.status : 'COMPLETED';
        if (runStatus === 'COMPLETED') {
          return {
            ok: true as const,
            replay: true as const,
            resumed: false,
            actorId: authz.actorId,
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
            },
          };
        }
        return {
          ok: true as const,
          replay: false as const,
          resumed: true,
          actorId: authz.actorId,
          priorExpiredJobs: Number(d.expiredJobsCount ?? 0),
          priorReleasedReservations: Number(d.releasedReservationsCount ?? 0),
          priorReconciliationFlagged: Number(d.reconciliationFlaggedCount ?? 0),
          priorReconciliationJobIds: Array.isArray(d.reconciliationJobIds)
            ? d.reconciliationJobIds.filter((x): x is string => typeof x === 'string')
            : [],
          priorExpiredCredits: Number(d.expiredCreditsCount ?? 0),
        };
      }

      // Mark run IN_PROGRESS so mid-batch interruption can be cleanly resumed on retry
      tx.set(runRef, {
        id: runId,
        actorId: authz.actorId,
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
        actorId: authz.actorId,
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

    // 7A. Expire stale OPEN jobs & atomically release active customer Match Fee reservations
    //     STRICT INTEGRITY: Never mark a reservation RELEASED unless full wallet release succeeds!
    const openJobsSnap = await this.db
      .collection('jobs')
      .where('status', '==', 'OPEN')
      .orderBy('updatedAt', 'asc')
      .limit(batchLimit)
      .get();

    for (const jobDoc of openJobsSnap.docs) {
      const jd = jobDoc.data() ?? {};
      const expiresAtIso =
        typeof jd.expiresAt === 'string' ||
        jd.expiresAt instanceof Date ||
        (jd.expiresAt && typeof jd.expiresAt === 'object')
          ? toIsoString(jd.expiresAt, '')
          : '';
      const createdAtIso = toIsoString(jd.createdAt, nowIso);
      const openWindowMins = Number(jd.openWindowMinutes ?? 30);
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
            // Re-verify inside transaction that actor still holds active maintenance permission
            const reAuth = await this.verifyActorInTx(tx, params.actor, 'maintenance:run');
            if (!reAuth.ok) {
              return { expired: false, released: false, flagged: false, authError: reAuth };
            }

            const freshJobSnap = await tx.get(jobRef);
            if (!freshJobSnap.exists) {
              return { expired: false, released: false, flagged: false, authError: null };
            }
            const freshJob = freshJobSnap.data() ?? {};
            if (freshJob.status !== 'OPEN') {
              return { expired: false, released: false, flagged: false, authError: null };
            }

            // Re-check expiration timestamp against fresh transactional document
            const freshExpIso =
              typeof freshJob.expiresAt === 'string' ||
              freshJob.expiresAt instanceof Date ||
              (freshJob.expiresAt && typeof freshJob.expiresAt === 'object')
                ? toIsoString(freshJob.expiresAt, '')
                : '';
            const freshCreatedIso = toIsoString(freshJob.createdAt, nowIso);
            const freshWindowMins = Number(freshJob.openWindowMinutes ?? 30);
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
            const promoRef = earmarkedPromoId ? this.db.doc(`promotions/${earmarkedPromoId}`) : undefined;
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
              actorId: reAuth.actorId,
              nowDate: new Date(nowIso),
            });

            // Always transition expired OPEN job to EXPIRED so providers can never accept an expired job.
            // If reservation release hit a discrepancy, reservation stays RECONCILIATION_REQUIRED (NOT RELEASED)
            // and the job carries `reservationReconciliationRequired: true` for finance ops.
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
    const expiredPromosSnap = await this.db
      .collection('promotions')
      .where('status', '==', 'ACTIVE')
      .where('validTo', '<=', this.toTimestamp(nowIso))
      .orderBy('validTo', 'asc')
      .limit(batchLimit)
      .get();

    for (const promoDoc of expiredPromosSnap.docs) {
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
              updatedAt: this.toTimestamp(nowIso),
            });
            return true;
          }),
        { maxAttempts: 3, baseDelayMs: 20, maxDelayMs: 300 }
      );
      if (promoOutcome.value) expiredCreditsCount += 1;
    }

    // 7C. Record durable COMPLETED maintenance run + immutable audit log
    const auditId = `aud_maint_${shortSha256(`${runId}:${nowIso}`, 24)}`;
    const auditRef = this.db.doc(`audit_logs/${auditId}`);
    const reconciliationIdsList = Array.from(reconciliationJobIds);
    await this.db.runTransaction(async (tx) => {
      tx.set(runRef, {
        id: runId,
        actorId: authAndReplay.actorId,
        idempotencyKey: idemKey || runId,
        status: 'COMPLETED',
        expiredJobsCount,
        releasedReservationsCount,
        reconciliationFlaggedCount,
        reconciliationJobIds: reconciliationIdsList,
        expiredCreditsCount,
        executedAt: this.toTimestamp(nowIso),
        completedAt: this.toTimestamp(nowIso),
      });
      tx.set(auditRef, {
        id: auditId,
        actorId: authAndReplay.actorId,
        action: 'ADMIN_MAINTENANCE_RUN',
        targetType: 'SYSTEM',
        targetId: runId,
        summary: `Maintenance run ${runId}: expiredJobs=${expiredJobsCount}, releasedReservations=${releasedReservationsCount}, reconciliationFlagged=${reconciliationFlaggedCount}, expiredPromotions=${expiredCreditsCount}.`,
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
   * Trusted backend Admin SDK write path for `/promotions/{promoId}` following the established
   * `adminGrantPromotionCredit` domain contract (`promotions:manage` RBAC for ADMIN/SUPER_ADMIN,
   * `firebase-blueprint.json` `targetRole: 'CUSTOMER' | 'PROVIDER'`, integer piastres, composite
   * index #14 duplicate active-code prevention, SHA-256 idempotency, and immutable audit log).
   */
  async grantPromotion(params: {
    actor: AdminActorIdentity;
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
  }): Promise<AdminOpResult<{ duplicate: boolean; promotion: PersistedPromotionRecord }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const targetUserId = clampString(params.targetUserId, 128);
    const cleanCode = clampString(params.code, 32).toUpperCase();
    const idemKey = clampString(params.idempotencyKey, 128);

    if (!targetUserId || !VALID_ID_REGEX.test(targetUserId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_USER_ID',
        messageEn: 'Invalid targetUserId.',
        messageAr: 'معرف المستخدم المستهدف غير صالح.',
      };
    }

    if (params.targetRole !== 'CUSTOMER' && params.targetRole !== 'PROVIDER') {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_TARGET_ROLE',
        messageEn: 'targetRole must be CUSTOMER or PROVIDER.',
        messageAr: 'دور المستفيد يجب أن يكون عميل أو مقدم خدمة.',
      };
    }

    if (!/^[A-Z0-9_-]{3,32}$/.test(cleanCode)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_PROMO_CODE',
        messageEn: 'Promotion code must be 3–32 characters (A–Z, 0–9, _, -).',
        messageAr: 'كود الرصيد يجب أن يتكون من 3 إلى 32 حرفاً (A–Z, 0–9, _, -).',
      };
    }

    if (params.discountType !== 'FREE_MATCH' && params.discountType !== 'FIXED_EGP') {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_DISCOUNT_TYPE',
        messageEn: 'discountType must be FREE_MATCH or FIXED_EGP.',
        messageAr: 'نوع الخصم يجب أن يكون FREE_MATCH أو FIXED_EGP.',
      };
    }

    let valueCents = 0;
    if (params.discountType === 'FIXED_EGP') {
      const parsedCents = toPiastresStrict(params.valueEgp);
      if (parsedCents === null || parsedCents <= 0 || parsedCents > MAX_FEE_AMOUNT_EGP * 100) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'INVALID_PROMO_VALUE',
          messageEn: `Fixed credit value must be between 0.01 and ${MAX_FEE_AMOUNT_EGP} EGP.`,
          messageAr: `قيمة الرصيد الثابت يجب أن تكون بين 0.01 و${MAX_FEE_AMOUNT_EGP} ج.م.`,
        };
      }
      valueCents = parsedCents;
    }

    const validDays = Math.round(Number(params.validDays));
    if (!Number.isFinite(validDays) || validDays < 1 || validDays > 365) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_VALIDITY',
        messageEn: 'Validity duration must be between 1 and 365 days.',
        messageAr: 'مدة الصلاحية يجب أن تكون بين يوم واحد و365 يوماً.',
      };
    }

    if (idemKey.length < 3) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'MISSING_IDEMPOTENCY_KEY',
        messageEn: 'An idempotencyKey (min 3 characters) is mandatory when granting promotions.',
        messageAr: 'مفتاح عدم التكرار مطلوب عند منح الرصيد الترويجي.',
      };
    }

    const valueEgpNormalized = fromPiastresStrict(valueCents);
    const titleAr =
      clampString(params.titleAr, 140) ||
      (params.discountType === 'FREE_MATCH'
        ? 'رصيد منصي — مطابقة مجانية'
        : `رصيد منصي ${valueEgpNormalized} ج.م`);
    const titleEn =
      clampString(params.titleEn, 140) ||
      (params.discountType === 'FREE_MATCH'
        ? 'Platform Credit — Free Match'
        : `${valueEgpNormalized} EGP Platform Credit`);

    const payloadHash = shortSha256(
      JSON.stringify({
        targetUserId,
        targetRole: params.targetRole,
        code: cleanCode,
        discountType: params.discountType,
        valueCents,
        validDays,
      }),
      32
    );

    const promoId = `promo_${shortSha256(`${targetUserId}:${cleanCode}:${idemKey}`, 24)}`;
    const promoRef = this.db.doc(`promotions/${promoId}`);
    const userRef = this.db.doc(`users/${targetUserId}`);
    const auditRef = this.db.doc(`audit_logs/aud_${promoId}`);

    const retryRes = await runWithContentionRetry(
      async () => {
        // Pre-tx duplicate active-code lookup using verified composite index #14
        // promotions(code ASC, status ASC, targetUserId ASC, __name__ ASC)
        const dupSnap = await this.db
          .collection('promotions')
          .where('code', '==', cleanCode)
          .where('status', '==', 'ACTIVE')
          .where('targetUserId', '==', targetUserId)
          .limit(10)
          .get();
        const dupRefs = dupSnap.docs
          .filter((d) => d.id !== promoId && VALID_ID_REGEX.test(d.id))
          .map((d) => ({ id: d.id, ref: this.db.doc(`promotions/${d.id}`) }));

        return this.db.runTransaction(async (tx) => {
          const authz = await this.verifyActorInTx(tx, params.actor, 'promotions:manage');
          if (!authz.ok) return authz;

          const [existingPromoSnap, userSnap, ...dupTxSnaps] = await Promise.all([
            tx.get(promoRef),
            tx.get(userRef),
            ...dupRefs.map((entry) => tx.get(entry.ref)),
          ]);

          if (existingPromoSnap.exists && existingPromoSnap.data()) {
            const existing = existingPromoSnap.data()!;
            if (existing.payloadHash && existing.payloadHash !== payloadHash) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'IDEMPOTENCY_KEY_CONFLICT',
                messageEn: `Idempotency key "${idemKey}" was already used with different promotion parameters.`,
                messageAr: 'مفتاح عدم التكرار مستخدم مسبقاً ببيانات عرض ترويجي مختلفة.',
              };
            }
            const existingTargetRole: 'CUSTOMER' | 'PROVIDER' =
              existing.targetRole === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER';
            const existingDiscountType: 'FIXED_EGP' | 'FREE_MATCH' =
              existing.discountType === 'FREE_MATCH' ? 'FREE_MATCH' : 'FIXED_EGP';
            const existingStatus: 'ACTIVE' | 'USED' | 'EXPIRED' | 'REVOKED' =
              existing.status === 'USED' ||
              existing.status === 'EXPIRED' ||
              existing.status === 'REVOKED'
                ? existing.status
                : 'ACTIVE';
            const replayPromo: PersistedPromotionRecord = {
              id: promoId,
              code: String(existing.code ?? cleanCode),
              targetRole: existingTargetRole,
              targetUserId: String(existing.targetUserId ?? targetUserId),
              discountType: existingDiscountType,
              value: Number(existing.value ?? 0),
              titleAr: String(existing.titleAr ?? titleAr),
              titleEn: String(existing.titleEn ?? titleEn),
              status: existingStatus,
              validFrom: toIsoString(existing.validFrom, nowIso),
              validTo: toIsoString(existing.validTo, nowIso),
              createdAt: toIsoString(existing.createdAt, nowIso),
              updatedAt: toIsoString(existing.updatedAt, nowIso),
            };
            return {
              ok: true as const,
              httpStatus: 200,
              data: {
                duplicate: true,
                promotion: replayPromo,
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

          // Re-verify duplicate active unexpired promotion with identical code inside tx
          for (const snap of dupTxSnaps) {
            if (!snap.exists || !snap.data()) continue;
            const d = snap.data()!;
            if (d.status !== 'ACTIVE') continue;
            const vTo = toIsoString(d.validTo, '');
            if (vTo && Date.parse(vTo) > nowMs) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'DUPLICATE_ACTIVE_PROMO',
                messageEn: `User "${targetUserId}" already holds an active credit with code ${cleanCode}.`,
                messageAr: `هذا المستخدم لديه بالفعل رصيد نشط بنفس الكود (${cleanCode}).`,
              };
            }
          }

          const validToIso = new Date(nowMs + validDays * 86_400_000).toISOString();
          const nowTs = this.toTimestamp(nowIso);
          const validToTs = this.toTimestamp(validToIso);

          tx.set(promoRef, {
            id: promoId,
            code: cleanCode,
            targetRole: params.targetRole,
            targetUserId,
            discountType: params.discountType,
            value: valueEgpNormalized,
            titleAr,
            titleEn,
            status: 'ACTIVE',
            validFrom: nowTs,
            validTo: validToTs,
            idempotencyKey: idemKey,
            payloadHash,
            grantedBy: authz.actorId,
            createdAt: nowTs,
            updatedAt: nowTs,
          });

          tx.set(auditRef, {
            id: `aud_${promoId}`,
            actorId: authz.actorId,
            action: 'PROMOTION_GRANTED',
            targetType: 'PROMOTION',
            targetId: promoId,
            summary: `Admin ${authz.actorId} granted ${params.discountType} (${valueEgpNormalized} EGP, code=${cleanCode}, role=${params.targetRole}) to ${targetUserId} for ${validDays}d.`,
            createdAt: nowTs,
          });

          return {
            ok: true as const,
            httpStatus: 201,
            data: {
              duplicate: false,
              promotion: {
                id: promoId,
                code: cleanCode,
                targetRole: params.targetRole,
                targetUserId,
                discountType: params.discountType,
                value: valueEgpNormalized,
                titleAr,
                titleEn,
                status: 'ACTIVE' as const,
                validFrom: nowIso,
                validTo: validToIso,
                createdAt: nowIso,
                updatedAt: nowIso,
              },
            },
          };
        });
      },
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    return retryRes.value;
  }
}
