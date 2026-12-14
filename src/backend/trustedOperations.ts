import { createHmac, timingSafeEqual } from 'node:crypto';
import { computeWalletSummary } from '../domain/eligibility.ts';
import {
  acceptJobMatch,
  adminGrantBulkPromotionCredit,
  adminReviewKyc,
  adminSetAccountStatus,
  runFinancialMaintenance,
  topUpWallet,
  type EngineResult,
} from '../domain/engine.ts';
import type {
  AccountStatus,
  AdminKycAction,
  BulkPromoScope,
  CorrectionFieldKey,
  MarketplaceState,
  MatchRecord,
} from '../domain/types.ts';
import {
  applyCounterShardDelta,
  DEFAULT_PROVIDER_SHARD_COUNT,
  pickShardId,
  runWithContentionRetry,
  type ProviderCounterShard,
} from '../lib/shardedCounters.ts';

/**
 * Trusted Backend Operation Contracts & Pure Server-Side Executors
 *
 * Security boundary:
 * - Zero `firebase-admin` Firestore IAM calls are executed here so this module never
 *   triggers Starter-Tier IAM `7 PERMISSION_DENIED` errors in AI Studio containers.
 * - All secrets (PAYMOB_HMAC_SECRET, CRON_SHARED_SECRET) are injected exclusively via
 *   server-side environment variables and never exposed to client `VITE_*` bundles.
 * - Designed to plug directly into Cloud Functions (2nd Gen) or Cloud Run Express once
 *   deployed on a Blaze / user-owned GCP project.
 */

export interface TrustedActorContext {
  uid: string;
  role: 'CUSTOMER' | 'PROVIDER' | 'PROFILE_REVIEW_ADMIN' | 'ADMIN' | 'SUPER_ADMIN' | 'SYSTEM';
  emailVerified: boolean;
}

export interface PaymobTransactionWebhookPayload {
  id: string | number;
  amount_cents: number;
  created_at: string;
  currency: string;
  error_occured: boolean;
  has_parent_transaction: boolean;
  integration_id: string | number;
  is_3d_secure: boolean;
  is_auth: boolean;
  is_capture: boolean;
  is_refunded: boolean;
  is_standalone_payment: boolean;
  is_voided: boolean;
  order: {
    id: string | number;
    merchant_order_id?: string;
  };
  owner: string | number;
  pending: boolean;
  source_data: {
    pan: string;
    sub_type: string;
    type: string;
  };
  success: boolean;
  /** Target Sanayee userId resolved from Paymob merchant_order_id / metadata */
  targetUserId: string;
}

export interface TrustedBackendBoundaryEntry {
  operation: string;
  trustZone: 'TRUSTED_BACKEND_ONLY' | 'CLIENT_ALLOWED_WITH_RULES';
  firestoreRuleEnforced: string;
  idempotencyMechanism: string;
  containmentControl: string;
  deploymentStatus: 'IMPLEMENTED BUT NOT DEPLOYED' | 'DEPLOYED AND VERIFIED';
}

export const TRUSTED_BACKEND_BOUNDARY_MATRIX: TrustedBackendBoundaryEntry[] = [
  {
    operation: 'Paymob Wallet Top-Up Settlement',
    trustZone: 'TRUSTED_BACKEND_ONLY',
    firestoreRuleEnforced: '/wallets/{userId} & /ledgers/{entryId}: allow write if isFullAdmin()',
    idempotencyMechanism: 'Deterministic idempotencyKey = paymob_tx_${txId}',
    containmentControl: 'HMAC-SHA512 timingSafeEqual + EGP currency + success===true check',
    deploymentStatus: 'IMPLEMENTED BUT NOT DEPLOYED',
  },
  {
    operation: 'Atomic First-Valid-Accept + Dual-Side Financial Settlement',
    trustZone: 'TRUSTED_BACKEND_ONLY',
    firestoreRuleEnforced: '/matches/{jobId} atomic create + wallet full-admin-only writes',
    idempotencyMechanism: 'Deterministic /matches/{jobId} doc ID + match_fee_{side}_{matchId}',
    containmentControl: 'Full-jitter contention retry + sharded provider counters + book===reserved+available check',
    deploymentStatus: 'IMPLEMENTED BUT NOT DEPLOYED',
  },
  {
    operation: 'Scheduled Financial Maintenance (Expiry & Reservation Release)',
    trustZone: 'TRUSTED_BACKEND_ONLY',
    firestoreRuleEnforced: 'System/Full-Admin privileged status transition & reservation release',
    idempotencyMechanism: 'Status-guarded transitions (OPEN -> EXPIRED, ACTIVE -> RELEASED)',
    containmentControl: 'Bounded batch size + CRON_SHARED_SECRET / Cloud Scheduler OIDC auth',
    deploymentStatus: 'IMPLEMENTED BUT NOT DEPLOYED',
  },
  {
    operation: 'Bulk Promotion Credit Campaigns',
    trustZone: 'TRUSTED_BACKEND_ONLY',
    firestoreRuleEnforced: '/promotions/{promoId}: allow create/update if isFullAdmin()',
    idempotencyMechanism: 'Duplicate recipient+code exclusion per campaign',
    containmentControl: 'Chunked <=400 writes/batch + maxFinancialExposureEgp cap + audit log',
    deploymentStatus: 'IMPLEMENTED BUT NOT DEPLOYED',
  },
  {
    operation: 'Profile Review Administration (PROFILE_REVIEW_ADMIN)',
    trustZone: 'TRUSTED_BACKEND_ONLY',
    firestoreRuleEnforced:
      '/users/{userId} restricted review fields + append-only /profile_reviews & /profile_review_notes; zero financial/settings/role-management access',
    idempotencyMechanism: 'Optimistic concurrency lock (reviewVersion === expectedVersion) + append-only review record',
    containmentControl:
      'Active PROFILE_REVIEW_ADMIN role lookup + emailVerified === true + immediate revocation enforcement',
    deploymentStatus: 'IMPLEMENTED BUT NOT DEPLOYED',
  },
  {
    operation: 'Founder / Super Admin Role Assignment & Revocation',
    trustZone: 'TRUSTED_BACKEND_ONLY',
    firestoreRuleEnforced: '/admins/{adminId} & /admin_role_history/{entryId}: write if isSuperAdmin()',
    idempotencyMechanism: 'Per-user role assignment doc + append-only role history & audit log',
    containmentControl: 'No self-assignment, no role escalation above PROFILE_REVIEW_ADMIN, mandatory revocation reason',
    deploymentStatus: 'IMPLEMENTED BUT NOT DEPLOYED',
  },
  {
    operation: 'KYC Approval / Rejection & Account Suspension',
    trustZone: 'TRUSTED_BACKEND_ONLY',
    firestoreRuleEnforced: '/users/{userId}: role/accountStatus immutable for PROFILE_REVIEW_ADMIN & non-admins',
    idempotencyMechanism: 'State transition guard + mandatory audit_logs append',
    containmentControl: 'Verified Admin RBAC (PROFILE_REVIEW_ADMIN restricted to KYC review only; account suspension requires ADMIN/SUPER_ADMIN)',
    deploymentStatus: 'IMPLEMENTED BUT NOT DEPLOYED',
  },
  {
    operation: 'Sharded Provider Counter Aggregation & Increment',
    trustZone: 'TRUSTED_BACKEND_ONLY',
    firestoreRuleEnforced: '/users/{userId}/counter_shards/{shardId}: full-admin/backend write only',
    idempotencyMechanism: 'Random/seeded shard routing across 10 shards',
    containmentControl: 'Eliminates 1 write/sec single-document contention on users/{providerId}',
    deploymentStatus: 'IMPLEMENTED BUT NOT DEPLOYED',
  },
  {
    operation: 'Job Draft Creation / Cancellation & Match Chat Messages',
    trustZone: 'CLIENT_ALLOWED_WITH_RULES',
    firestoreRuleEnforced: '/jobs/{jobId} owner create/cancel; /matches/{id}/messages participant create',
    idempotencyMechanism: 'Client doc ID + serverTimestamp() validation',
    containmentControl: 'Strict schema validation, geohash regex, bounded pagination & rate limits',
    deploymentStatus: 'DEPLOYED AND VERIFIED',
  },
];

/**
 * Builds Paymob's canonical 20-field lexicographical HMAC input string.
 */
export function buildPaymobHmacConcatenatedString(
  payload: PaymobTransactionWebhookPayload
): string {
  const values = [
    payload.amount_cents,
    payload.created_at,
    payload.currency,
    payload.error_occured,
    payload.has_parent_transaction,
    payload.id,
    payload.integration_id,
    payload.is_3d_secure,
    payload.is_auth,
    payload.is_capture,
    payload.is_refunded,
    payload.is_standalone_payment,
    payload.is_voided,
    payload.order?.id ?? '',
    payload.owner,
    payload.pending,
    payload.source_data?.pan ?? '',
    payload.source_data?.sub_type ?? '',
    payload.source_data?.type ?? '',
    payload.success,
  ];
  return values.map((v) => String(v)).join('');
}

/**
 * Computes Paymob HMAC-SHA512 hex digest using server-side secret.
 */
export function computePaymobHmac(
  payload: PaymobTransactionWebhookPayload,
  secret: string
): string {
  const canonical = buildPaymobHmacConcatenatedString(payload);
  return createHmac('sha512', secret).update(canonical, 'utf8').digest('hex');
}

/**
 * Constant-time Paymob HMAC-SHA512 signature verifier (immune to timing side-channels).
 */
export function verifyPaymobHmac(
  payload: PaymobTransactionWebhookPayload,
  receivedHmac: string,
  secret: string
): boolean {
  if (!secret || secret.trim().length < 8) return false;
  if (!receivedHmac || !/^[a-f0-9]{128}$/i.test(receivedHmac.trim())) return false;

  const expectedHex = computePaymobHmac(payload, secret);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const receivedBuf = Buffer.from(receivedHmac.trim().toLowerCase(), 'hex');
  if (expectedBuf.length !== receivedBuf.length) return false;
  return timingSafeEqual(expectedBuf, receivedBuf);
}

/**
 * Verifies the core wallet accounting invariant:
 * `bookBalance >= 0 && reservedBalance >= 0 && availableBalance >= 0 && book === reserved + available`.
 */
export function assertWalletInvariant(
  state: MarketplaceState,
  userId: string,
  nowIso: string
): { valid: boolean; book: number; reserved: number; available: number } {
  const summary = computeWalletSummary({
    userId,
    ledgers: state.ledgers,
    reservations: state.reservations,
    promotionCredits: state.promotionCredits,
    nowIso,
  });
  const sum = Math.round((summary.reservedBalanceEgp + summary.availableBalanceEgp) * 100) / 100;
  const valid =
    summary.bookBalanceEgp >= 0 &&
    summary.reservedBalanceEgp >= 0 &&
    summary.availableBalanceEgp >= 0 &&
    Math.abs(summary.bookBalanceEgp - sum) < 0.001;
  return {
    valid,
    book: summary.bookBalanceEgp,
    reserved: summary.reservedBalanceEgp,
    available: summary.availableBalanceEgp,
  };
}

/**
 * Trusted Paymob Webhook Top-Up Executor:
 * 1. Verifies HMAC-SHA512 signature in constant time
 * 2. Enforces `success === true`, `pending === false`, `error_occured === false`, `currency === 'EGP'`
 * 3. Credits wallet idempotently using `paymob_tx_${payload.id}`
 * 4. Verifies post-settlement wallet accounting invariant
 */
export function executeTrustedPaymobWebhookTopUp(
  state: MarketplaceState,
  params: {
    payload: PaymobTransactionWebhookPayload;
    receivedHmac: string;
    hmacSecret: string;
    nowIso?: string;
  }
): EngineResult<{
  ledgerEntryId: string;
  duplicate: boolean;
  amountEgp: number;
  idempotencyKey: string;
}> {
  const nowIso = params.nowIso ?? new Date().toISOString();

  if (!verifyPaymobHmac(params.payload, params.receivedHmac, params.hmacSecret)) {
    return {
      ok: false,
      code: 'INVALID_WEBHOOK_SIGNATURE',
      messageAr: 'توقيع إشعار الدفع غير صالح.',
      messageEn: 'Invalid Paymob webhook HMAC signature.',
    };
  }

  if (
    !params.payload.success ||
    params.payload.pending ||
    params.payload.error_occured ||
    params.payload.is_voided ||
    params.payload.is_refunded
  ) {
    return {
      ok: false,
      code: 'PAYMENT_NOT_CAPTURED',
      messageAr: 'لم تكتمل عملية الدفع بنجاح.',
      messageEn: 'Payment transaction was not successfully captured.',
    };
  }

  if (String(params.payload.currency).toUpperCase() !== 'EGP') {
    return {
      ok: false,
      code: 'UNSUPPORTED_CURRENCY',
      messageAr: 'العملة غير مدعومة (المطلوب EGP).',
      messageEn: 'Unsupported currency (expected EGP).',
    };
  }

  const amountEgp = Math.round((Number(params.payload.amount_cents) / 100) * 100) / 100;
  const idempotencyKey = `paymob_tx_${String(params.payload.id).trim()}`;

  const res = topUpWallet(state, {
    userId: params.payload.targetUserId,
    amountEgp,
    idempotencyKey,
    nowIso,
  });
  if (!res.ok) return res;

  const inv = assertWalletInvariant(res.state, params.payload.targetUserId, nowIso);
  if (!inv.valid) {
    return {
      ok: false,
      code: 'WALLET_INVARIANT_VIOLATION',
      messageAr: 'فشل التحقق من توازن المحفظة بعد الشحن.',
      messageEn: 'Post-settlement wallet invariant verification failed.',
    };
  }

  return {
    ok: true,
    state: res.state,
    data: {
      ledgerEntryId: res.data.ledgerEntryId,
      duplicate: res.data.duplicate,
      amountEgp,
      idempotencyKey,
    },
  };
}

/**
 * Trusted Atomic First-Valid-Accept Executor with Contention Retry & Sharded Counter Update.
 */
export async function executeTrustedFirstValidAccept(params: {
  actor: TrustedActorContext;
  jobId: string;
  loadState: () => Promise<MarketplaceState>;
  commitState: (nextState: MarketplaceState, shardUpdate: ProviderCounterShard) => Promise<void>;
  existingShards?: Map<string, ProviderCounterShard>;
  nowIso?: string;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<
  EngineResult<{
    match: MatchRecord;
    attempts: number;
    shardId: string;
  }>
> {
  const nowIso = params.nowIso ?? new Date().toISOString();

  if (params.actor.role !== 'PROVIDER' || !params.actor.emailVerified) {
    return {
      ok: false,
      code: 'UNAUTHORIZED_ACTOR',
      messageAr: 'يتطلب قبول الطلب حساب مقدم خدمة موثق بالبريد الإلكتروني.',
      messageEn: 'Accepting a job requires a verified PROVIDER actor.',
    };
  }

  try {
    const retryResult = await runWithContentionRetry(
      async () => {
        const currentState = await params.loadState();
        const acceptRes = acceptJobMatch(currentState, {
          jobId: params.jobId,
          providerId: params.actor.uid,
          nowIso,
        });
        if (!acceptRes.ok) {
          return acceptRes;
        }

        const custInv = assertWalletInvariant(
          acceptRes.state,
          acceptRes.data.match.customerId,
          nowIso
        );
        const provInv = assertWalletInvariant(
          acceptRes.state,
          acceptRes.data.match.providerId,
          nowIso
        );
        if (!custInv.valid || !provInv.valid) {
          return {
            ok: false as const,
            code: 'WALLET_INVARIANT_VIOLATION',
            messageAr: 'فشل التحقق المالي للمطابقة.',
            messageEn: 'Post-match financial invariant verification failed.',
          };
        }

        const shardId = pickShardId(DEFAULT_PROVIDER_SHARD_COUNT, acceptRes.data.match.id);
        const updatedShard = applyCounterShardDelta(
          params.existingShards?.get(shardId),
          shardId,
          { completedMatchesDelta: 1 },
          nowIso
        );

        await params.commitState(acceptRes.state, updatedShard);
        return {
          ok: true as const,
          state: acceptRes.state,
          data: {
            match: acceptRes.data.match,
            shardId,
          },
        };
      },
      {
        maxAttempts: params.maxRetries ?? 5,
        baseDelayMs: 25,
        maxDelayMs: 600,
        sleep: params.sleep,
      }
    );

    if (!retryResult.value.ok) {
      return retryResult.value;
    }

    return {
      ok: true,
      state: retryResult.value.state,
      data: {
        match: retryResult.value.data.match,
        shardId: retryResult.value.data.shardId,
        attempts: retryResult.attempts,
      },
    };
  } catch (error) {
    return {
      ok: false,
      code: 'TRANSACTION_CONTENTION_EXHAUSTED',
      messageAr: 'تعذر إتمام المطابقة بسبب ضغط متزامن؛ يرجى المحاولة مجدداً.',
      messageEn:
        error instanceof Error
          ? `Transactional contention exhausted: ${error.message}`
          : 'Transactional contention exhausted.',
    };
  }
}

/**
 * Trusted Scheduled Financial Maintenance Runner (Admin / Cloud Scheduler System Actor).
 */
export function executeTrustedFinancialMaintenance(
  state: MarketplaceState,
  params: {
    actor: TrustedActorContext;
    nowIso?: string;
  }
): EngineResult<{
  expiredJobsCount: number;
  releasedReservationsCount: number;
  expiredCreditsCount: number;
}> {
  if (
    (params.actor.role !== 'SUPER_ADMIN' &&
      params.actor.role !== 'ADMIN' &&
      params.actor.role !== 'SYSTEM') ||
    !params.actor.emailVerified
  ) {
    return {
      ok: false,
      code: 'FORBIDDEN_MAINTENANCE_CALLER',
      messageAr: 'تشغيل الصيانة المالية مقصور على النظام أو المسؤول المعتمد.',
      messageEn: 'Financial maintenance is restricted to verified ADMIN, SUPER_ADMIN, or SYSTEM actors.',
    };
  }

  return runFinancialMaintenance(state, {
    actorId: params.actor.uid,
    nowIso: params.nowIso,
  });
}

/**
 * Trusted Bulk Promotion Campaign Executor:
 * - Enforces verified ADMIN RBAC
 * - Enforces strict `maxFinancialExposureEgp` budget cap BEFORE writing
 * - Returns exact Firestore WriteBatch chunk count (`<= 400` ops per batch)
 */
export function executeTrustedBulkPromotionGrant(
  state: MarketplaceState,
  params: {
    actor: TrustedActorContext;
    scope: BulkPromoScope;
    code: string;
    titleAr: string;
    titleEn: string;
    discountType: 'FREE_MATCH' | 'FIXED_EGP';
    valueEgp: number;
    validDays: number;
    onlyActiveAccounts: boolean;
    maxFinancialExposureEgp: number;
    nowIso?: string;
  }
): EngineResult<{
  grantedCount: number;
  skippedCount: number;
  estimatedExposureEgp: number;
  writeBatchChunks: number;
}> {
  if (
    (params.actor.role !== 'SUPER_ADMIN' && params.actor.role !== 'ADMIN') ||
    !params.actor.emailVerified
  ) {
    return {
      ok: false,
      code: 'ADMIN_REQUIRED',
      messageAr: 'منح الأرصدة الجماعية متاح فقط للمسؤول المعتمد.',
      messageEn: 'Bulk promotion credit campaigns require a verified ADMIN or SUPER_ADMIN actor.',
    };
  }

  if (!Number.isFinite(params.maxFinancialExposureEgp) || params.maxFinancialExposureEgp <= 0) {
    return {
      ok: false,
      code: 'INVALID_EXPOSURE_CAP',
      messageAr: 'يجب تحديد سقف مالي موجب للحملة.',
      messageEn: 'A positive maxFinancialExposureEgp ceiling is required.',
    };
  }

  const res = adminGrantBulkPromotionCredit(state, {
    scope: params.scope,
    code: params.code,
    titleAr: params.titleAr,
    titleEn: params.titleEn,
    discountType: params.discountType,
    valueEgp: params.valueEgp,
    validDays: params.validDays,
    onlyActiveAccounts: params.onlyActiveAccounts,
    nowIso: params.nowIso,
  });
  if (!res.ok) return res;

  const perUserExposure =
    params.discountType === 'FREE_MATCH'
      ? Math.max(state.settings.defaultCustomerFeeEgp, state.settings.defaultProviderFeeEgp)
      : params.valueEgp;
  const estimatedExposureEgp =
    Math.round(res.data.grantedCount * perUserExposure * 100) / 100;

  if (estimatedExposureEgp > params.maxFinancialExposureEgp) {
    return {
      ok: false,
      code: 'EXPOSURE_CAP_EXCEEDED',
      messageAr: `التكلفة التقديرية (${estimatedExposureEgp} ج.م) تتجاوز السقف المسموح (${params.maxFinancialExposureEgp} ج.م).`,
      messageEn: `Estimated exposure (${estimatedExposureEgp} EGP) exceeds configured ceiling (${params.maxFinancialExposureEgp} EGP).`,
    };
  }

  const CHUNK_SIZE = 400;
  const writeBatchChunks = Math.max(1, Math.ceil(res.data.grantedCount / CHUNK_SIZE));

  return {
    ok: true,
    state: res.state,
    data: {
      grantedCount: res.data.grantedCount,
      skippedCount: res.data.skippedDuplicateCount,
      estimatedExposureEgp,
      writeBatchChunks,
    },
  };
}

/**
 * Trusted Admin KYC & Account Status Transition Guard.
 */
export function executeTrustedKycOrAccountTransition(
  state: MarketplaceState,
  params:
    | {
        kind: 'KYC';
        actor: TrustedActorContext;
        providerId: string;
        action: AdminKycAction;
        reason?: string;
        requestedFields?: Partial<Record<CorrectionFieldKey, string>>;
        nowIso?: string;
      }
    | {
        kind: 'ACCOUNT_STATUS';
        actor: TrustedActorContext;
        userId: string;
        userRole: 'CUSTOMER' | 'PROVIDER';
        nextStatus: AccountStatus;
        reasonVisible: string;
        noteInternal: string;
        nowIso?: string;
      }
): EngineResult<{ status: string }> {
  const isFullAdminActor =
    (params.actor.role === 'ADMIN' || params.actor.role === 'SUPER_ADMIN') &&
    params.actor.emailVerified;
  const isProfileReviewActor =
    params.actor.role === 'PROFILE_REVIEW_ADMIN' && params.actor.emailVerified;

  if (params.kind === 'KYC') {
    if (isProfileReviewActor && params.action === 'SUSPEND') {
      return {
        ok: false,
        code: 'FORBIDDEN_ACCOUNT_CONTROL',
        messageAr: 'مشرف مراجعة الملفات لا يملك صلاحية إيقاف الحسابات.',
        messageEn: 'PROFILE_REVIEW_ADMIN is not permitted to suspend user accounts.',
      };
    }

    if (!isFullAdminActor && !isProfileReviewActor) {
      return {
        ok: false,
        code: 'ADMIN_REQUIRED',
        messageAr: 'تعديل حالة التوثيق مقصور على مشرف مراجعة الملفات أو المسؤول المعتمد.',
        messageEn: 'KYC review transitions require a verified PROFILE_REVIEW_ADMIN, ADMIN, or SUPER_ADMIN actor.',
      };
    }

    const res = adminReviewKyc(state, {
      providerId: params.providerId,
      action: params.action,
      reason: params.reason,
      requestedFields: params.requestedFields,
      nowIso: params.nowIso,
    });
    if (!res.ok) return res;
    return { ok: true, state: res.state, data: { status: res.data.kycStatus } };
  }

  if (!isFullAdminActor) {
    return {
      ok: false,
      code: isProfileReviewActor ? 'FORBIDDEN_ACCOUNT_CONTROL' : 'ADMIN_REQUIRED',
      messageAr: 'تعديل حالة الحساب (إيقاف/تفعيل) مقصور على المسؤول المعتمد فقط.',
      messageEn: 'Account suspension and reactivation require a verified ADMIN or SUPER_ADMIN actor.',
    };
  }

  const res = adminSetAccountStatus(state, {
    userId: params.userId,
    targetRole: params.userRole,
    nextStatus: params.nextStatus,
    visibleReason: params.reasonVisible,
    internalNote: params.noteInternal,
    nowIso: params.nowIso,
  });
  if (!res.ok) return res;
  return { ok: true, state: res.state, data: { status: params.nextStatus } };
}
