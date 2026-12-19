import {
  calculateDistanceMeters,
  computeWalletSummary,
  findEligibleProvidersForJob,
  isActivityCompatible,
} from './eligibility.ts';
import {
  createJobCommercialSnapshot,
  getEarmarkedPromotionCreditIds,
  selectBestPromotionCredit,
} from './fees.ts';
import { computeGeoFields } from './geohash.ts';
import {
  countCategoryReferencesInState,
  countOperationalCategoryBlockers,
  generateUniqueCategoryId,
  isJobActivityAllowedForCategory,
  normalizeCategoryNotice,
  slugifyCategoryName,
} from './categories.ts';
import { isMatchChatExpired } from './chatLifecycle.ts';
import {
  DEFAULT_WALKING_DELIVERY_SETTINGS,
  WALKING_DELIVERY_COPY,
  clampProviderRadiusForWalkingDelivery,
  isWalkingDeliveryCategory,
  validateWalkingDeliveryJobFields,
  validateWalkingDeliverySettingsPatch,
  type PurchaseCashTier,
  type WalkingDeliverySettingsPatch,
} from './walkingDelivery.ts';
import {
  ADMIN_REPLY_MAX,
  ADMIN_REPLY_MIN,
  COMPLAINT_CATEGORIES,
  COMPLAINT_MESSAGE_MAX,
  COMPLAINT_MESSAGE_MIN,
  COMPLAINT_SUBJECT_MAX,
  COMPLAINT_SUBJECT_MIN,
  MAX_COMPLAINTS_PER_DAY,
  buildAccountStatusAdminMessage,
  buildCategoryDecisionAdminMessage,
  buildComplaintReplyAdminMessage,
  buildKycReviewAdminMessage,
  buildReclassificationAdminMessage,
  formatRelatedJobSummary,
  getUtcDayString,
} from './adminMessages.ts';
import type {
  AccountStatus,
  ActivityType,
  AdminKycAction,
  AdminMessageRecord,
  AppNotification,
  AuditLogEntry,
  CategoryReferenceReport,
  CategoryRequestType,
  ComplaintCategory,
  ComplaintRecord,
  ComplaintStatus,
  ComplaintUserRoleContext,
  CorrectionFieldKey,
  FeeResolverScope,
  FeeSide,
  GeoPoint,
  JobActivityType,
  JobRequest,
  MarketplaceState,
  MatchRecord,
  PlatformSettings,
  PromotionAudience,
  PromotionCredit,
  PromotionTargetRole,
  ProviderType,
  ServiceCategory,
} from './types.ts';

export type EngineResult<T = undefined> =
  | { ok: true; state: MarketplaceState; data: T }
  | { ok: false; code: string; messageAr: string; messageEn: string };

let idSequence = 1000;
function nextId(prefix: string): string {
  idSequence += 1;
  return `${prefix}_${Date.now().toString(36)}_${idSequence}`;
}

function appendAudit(
  state: MarketplaceState,
  entry: Omit<AuditLogEntry, 'id' | 'createdAt'>,
  nowIso: string
): AuditLogEntry[] {
  return [
    {
      ...entry,
      id: nextId('aud'),
      createdAt: nowIso,
    },
    ...state.auditLogs,
  ];
}

function appendNotifications(
  state: MarketplaceState,
  items: Array<Omit<AppNotification, 'id' | 'read' | 'createdAt'>>,
  nowIso: string
): AppNotification[] {
  if (items.length === 0) return state.notifications;
  const created = items.map((item) => ({
    ...item,
    id: nextId('notif'),
    read: false,
    createdAt: nowIso,
  }));
  return [...created, ...state.notifications];
}

/**
 * Operational Wallet Top-Up with:
 * - ACTIVE account check (suspended users cannot initiate top-ups)
 * - Minimum top-up amount validation
 * - Idempotency key protection (prevents duplicate crediting)
 * - Append-only TOP_UP ledger write
 */
export function topUpWallet(
  state: MarketplaceState,
  params: {
    userId: string;
    amountEgp: number;
    idempotencyKey: string;
    nowIso?: string;
  }
): EngineResult<{ ledgerEntryId: string; duplicate: boolean }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const customer = state.customers.find((c) => c.id === params.userId);
  const provider = state.providers.find((p) => p.id === params.userId);
  const accountStatus = customer?.accountStatus ?? provider?.accountStatus;

  if (!accountStatus) {
    return {
      ok: false,
      code: 'USER_NOT_FOUND',
      messageAr: 'الحساب غير موجود.',
      messageEn: 'Account not found.',
    };
  }

  if (accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      code: 'ACCOUNT_SUSPENDED',
      messageAr: 'لا يمكن شحن المحفظة أثناء تعليق الحساب.',
      messageEn: 'Cannot initiate wallet top-up while account is suspended.',
    };
  }

  if (!Number.isFinite(params.amountEgp) || params.amountEgp < state.settings.minTopUpEgp) {
    return {
      ok: false,
      code: 'BELOW_MIN_TOPUP',
      messageAr: `الحد الأدنى للشحن هو ${state.settings.minTopUpEgp} ج.م.`,
      messageEn: `Minimum top-up amount is ${state.settings.minTopUpEgp} EGP.`,
    };
  }

  if (params.amountEgp > 50_000) {
    return {
      ok: false,
      code: 'ABOVE_MAX_TOPUP',
      messageAr: 'الحد الأقصى للعملية الواحدة هو 50,000 ج.م.',
      messageEn: 'Maximum single top-up is 50,000 EGP.',
    };
  }

  const idemKey = params.idempotencyKey.trim();
  if (idemKey.length < 3) {
    return {
      ok: false,
      code: 'INVALID_IDEMPOTENCY_KEY',
      messageAr: 'مفتاح منع التكرار غير صالح.',
      messageEn: 'Invalid idempotency key.',
    };
  }

  const existing = state.ledgers.find(
    (l) => l.userId === params.userId && l.idempotencyKey === idemKey
  );
  if (existing) {
    return {
      ok: true,
      state,
      data: { ledgerEntryId: existing.id, duplicate: true },
    };
  }

  const ledgerEntryId = nextId('ldg');
  const rounded = Math.round(params.amountEgp * 100) / 100;
  const nextState: MarketplaceState = {
    ...state,
    ledgers: [
      {
        id: ledgerEntryId,
        userId: params.userId,
        entryType: 'TOP_UP',
        amountEgp: rounded,
        referenceId: nextId('paymob'),
        idempotencyKey: idemKey,
        noteAr: `شحن محفظة بمبلغ ${rounded} ج.م عبر بوابة الدفع`,
        noteEn: `Wallet top-up of ${rounded} EGP via payment rail`,
        createdAt: nowIso,
      },
      ...state.ledgers,
    ],
  };

  return { ok: true, state: nextState, data: { ledgerEntryId, duplicate: false } };
}

/**
 * Creates a Job Request Card as DRAFT, or directly publishes it atomically
 * with immutable commercial snapshot + customer reservation + eligible provider broadcast.
 */
export function createAndOptionallyPublishJob(
  state: MarketplaceState,
  params: {
    customerId: string;
    craftId: string;
    activityType: JobActivityType;
    regionId: string;
    location: GeoPoint;
    addressDetails: string;
    title: string;
    description: string;
    budgetText?: string;
    deliveryFeeEgp?: number | null;
    purchaseCashTier?: PurchaseCashTier | null;
    publishImmediately: boolean;
    nowIso?: string;
  }
): EngineResult<{ job: JobRequest; eligibleCount: number }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const customer = state.customers.find((c) => c.id === params.customerId);
  if (!customer) {
    return {
      ok: false,
      code: 'CUSTOMER_NOT_FOUND',
      messageAr: 'العميل غير موجود.',
      messageEn: 'Customer not found.',
    };
  }
  if (customer.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      code: 'ACCOUNT_SUSPENDED',
      messageAr: 'حسابك معلق حالياً ولا يمكنك إنشاء أو نشر طلبات جديدة.',
      messageEn: 'Your account is suspended and cannot create or publish new requests.',
    };
  }

  const category = state.categories.find((c) => c.id === params.craftId && c.isActive);
  if (!category) {
    return {
      ok: false,
      code: 'INVALID_CATEGORY',
      messageAr: 'الفئة المختارة غير متاحة.',
      messageEn: 'Selected category is invalid or inactive.',
    };
  }

  if (
    category.activityApplicability !== 'BOTH' &&
    category.activityApplicability !== params.activityType
  ) {
    return {
      ok: false,
      code: 'INCOMPATIBLE_ACTIVITY',
      messageAr: 'نوع النشاط المختار غير متوافق مع هذه الفئة.',
      messageEn: 'Selected activity type is incompatible with this category.',
    };
  }

  const title = params.title.trim();
  const description = params.description.trim();
  const addressDetails = params.addressDetails.trim();
  if (title.length < 3 || description.length < 5 || addressDetails.length < 3) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      messageAr: 'يرجى إدخال عنوان الطلب ووصف واضح وتفاصيل العنوان.',
      messageEn: 'Please provide a valid job title, description, and address details.',
    };
  }

  const walkingSettings = state.walkingDeliverySettings ?? DEFAULT_WALKING_DELIVERY_SETTINGS;
  const isWalkingJob = isWalkingDeliveryCategory(category.id);
  if (isWalkingJob && !walkingSettings.enabled) {
    return {
      ok: false,
      code: 'WALKING_DELIVERY_DISABLED',
      messageAr: WALKING_DELIVERY_COPY.disabledAr,
      messageEn: WALKING_DELIVERY_COPY.disabledEn,
    };
  }

  let validatedDeliveryFee: number | null = null;
  let validatedPurchaseCashTier: PurchaseCashTier | null = null;
  if (isWalkingJob) {
    const check = validateWalkingDeliveryJobFields({
      deliveryFeeEgp: params.deliveryFeeEgp,
      purchaseCashTier: params.purchaseCashTier,
      settings: walkingSettings,
    });
    if (!check.ok) {
      return {
        ok: false,
        code: check.code,
        messageAr: check.messageAr,
        messageEn: check.messageEn,
      };
    }
    validatedDeliveryFee = check.deliveryFeeEgp;
    validatedPurchaseCashTier = check.purchaseCashTier;
  }

  const jobId = nextId('job');
  const geo = computeGeoFields(params.location);
  const draftJob: JobRequest = {
    id: jobId,
    customerId: customer.id,
    craftId: category.id,
    activityType: params.activityType,
    regionId: params.regionId,
    location: params.location,
    geohash5: geo.geohash5,
    geohash6: geo.geohash6,
    addressDetails,
    title,
    description,
    budgetText: isWalkingJob ? '' : (params.budgetText ?? '').trim(),
    ...(isWalkingJob
      ? {
          deliveryFeeEgp: validatedDeliveryFee,
          purchaseCashTier: validatedPurchaseCashTier,
        }
      : {}),
    status: 'DRAFT',
    snapshot: null,
    publishedAt: null,
    expiresAt: null,
    expiredReason: null,
    eligibleProviderCountAtPublish: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const stateWithDraft: MarketplaceState = {
    ...state,
    jobs: [draftJob, ...state.jobs],
  };

  if (!params.publishImmediately) {
    return { ok: true, state: stateWithDraft, data: { job: draftJob, eligibleCount: 0 } };
  }

  return publishDraftJob(stateWithDraft, { jobId, customerId: customer.id, nowIso });
}

/**
 * Publishes a DRAFT job atomically:
 * 1. Validates ACTIVE customer account & DRAFT status
 * 2. Captures immutable JobCommercialSnapshot (fees + open window)
 * 3. Selects best-fit customer promotion credit & checks available wallet balance
 * 4. Creates ACTIVE customer reservation
 * 5. Computes eligible providers; if 0 eligible, immediately releases reservation and marks job EXPIRED
 * 6. Otherwise marks job OPEN with snapshotted expiresAt & dispatches JOB_AVAILABLE notifications
 */
export function publishDraftJob(
  state: MarketplaceState,
  params: { jobId: string; customerId: string; nowIso?: string }
): EngineResult<{ job: JobRequest; eligibleCount: number }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const customer = state.customers.find((c) => c.id === params.customerId);
  if (!customer || customer.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      code: 'ACCOUNT_SUSPENDED',
      messageAr: 'لا يمكن نشر الطلب لأن الحساب معلق أو غير موجود.',
      messageEn: 'Cannot publish job because the customer account is suspended or missing.',
    };
  }

  const job = state.jobs.find((j) => j.id === params.jobId && j.customerId === params.customerId);
  if (!job) {
    return {
      ok: false,
      code: 'JOB_NOT_FOUND',
      messageAr: 'الطلب غير موجود.',
      messageEn: 'Job request not found.',
    };
  }

  if (job.status !== 'DRAFT') {
    return {
      ok: false,
      code: 'JOB_NOT_DRAFT',
      messageAr: 'الطلب منشور مسبقاً ولا يمكن إعادة نشره.',
      messageEn: 'Job is already published and cannot be republished.',
    };
  }

  const category = state.categories.find((c) => c.id === job.craftId);
  if (!category || !category.isActive) {
    return {
      ok: false,
      code: 'INVALID_CATEGORY',
      messageAr: 'فئة الطلب غير متاحة أو متوقفة حالياً.',
      messageEn: 'Job category is missing or inactive.',
    };
  }
  if (!isJobActivityAllowedForCategory(job.activityType, category.activityApplicability)) {
    return {
      ok: false,
      code: 'INCOMPATIBLE_ACTIVITY',
      messageAr: 'نوع النشاط المختار غير متوافق مع هذه الفئة.',
      messageEn: 'Selected activity type is incompatible with this category.',
    };
  }
  const parentCategory = category.parentId
    ? state.categories.find((c) => c.id === category.parentId) ?? null
    : null;

  const walkingSettings = state.walkingDeliverySettings ?? DEFAULT_WALKING_DELIVERY_SETTINGS;
  const isWalkingJob = isWalkingDeliveryCategory(category.id);
  if (isWalkingJob) {
    if (!walkingSettings.enabled) {
      return {
        ok: false,
        code: 'WALKING_DELIVERY_DISABLED',
        messageAr: WALKING_DELIVERY_COPY.disabledAr,
        messageEn: WALKING_DELIVERY_COPY.disabledEn,
      };
    }
    const fieldCheck = validateWalkingDeliveryJobFields({
      deliveryFeeEgp: job.deliveryFeeEgp,
      purchaseCashTier: job.purchaseCashTier,
      settings: walkingSettings,
    });
    if (!fieldCheck.ok) {
      return {
        ok: false,
        code: fieldCheck.code,
        messageAr: fieldCheck.messageAr,
        messageEn: fieldCheck.messageEn,
      };
    }
  }

  const snapshot = createJobCommercialSnapshot({
    jobId: job.id,
    category,
    parentCategory,
    activityType: job.activityType,
    feeConfigs: state.feeConfigs,
    settings: state.settings,
    walkingDeliverySettings: walkingSettings,
    nowIso,
  });

  const earmarkedPromoIds = getEarmarkedPromotionCreditIds(state.reservations, customer.id);
  const promo = selectBestPromotionCredit({
    credits: state.promotionCredits,
    userId: customer.id,
    side: 'CUSTOMER',
    grossFeeEgp: snapshot.customerGrossFeeEgp,
    nowIso,
    excludeCreditIds: earmarkedPromoIds,
  });

  const wallet = computeWalletSummary({
    userId: customer.id,
    ledgers: state.ledgers,
    reservations: state.reservations,
    promotionCredits: state.promotionCredits,
    nowIso,
  });

  if (wallet.availableBalanceEgp < promo.netDueEgp) {
    return {
      ok: false,
      code: 'INSUFFICIENT_BALANCE',
      messageAr: `الرصيد المتاح (${wallet.availableBalanceEgp} ج.م) غير كافٍ لحجز رسوم المطابقة (${promo.netDueEgp} ج.م).`,
      messageEn: `Available balance (${wallet.availableBalanceEgp} EGP) is insufficient to reserve the ${promo.netDueEgp} EGP match fee.`,
    };
  }

  const eligibleProviders = findEligibleProvidersForJob({
    job,
    providerGrossFeeEgp: snapshot.providerGrossFeeEgp,
    providers: state.providers,
    ledgers: state.ledgers,
    reservations: state.reservations,
    promotionCredits: state.promotionCredits,
    broadcastFanoutLimit: state.settings.broadcastFanoutLimit,
    walkingDeliverySettings: walkingSettings,
    nowIso,
  });

  const reservationId = nextId('res');
  const expiresAt = new Date(
    Date.parse(nowIso) + snapshot.openWindowMinutes * 60_000
  ).toISOString();

  // Zero-eligible-provider safeguard: immediate release + expire
  if (eligibleProviders.length === 0) {
    const expiredJob: JobRequest = {
      ...job,
      status: 'EXPIRED',
      snapshot,
      publishedAt: nowIso,
      expiresAt: nowIso,
      expiredReason: 'NO_ELIGIBLE_PROVIDERS',
      eligibleProviderCountAtPublish: 0,
      updatedAt: nowIso,
    };

    const releasedReservation = {
      id: reservationId,
      jobId: job.id,
      customerId: customer.id,
      grossFeeEgp: snapshot.customerGrossFeeEgp,
      promotionCreditId: promo.credit ? promo.credit.id : null,
      promotionCoverageEgp: promo.coverageEgp,
      reservedAmountEgp: promo.netDueEgp,
      status: 'RELEASED' as const,
      createdAt: nowIso,
      resolvedAt: nowIso,
    };

    const nextState: MarketplaceState = {
      ...state,
      jobs: state.jobs.map((j) => (j.id === job.id ? expiredJob : j)),
      reservations: [releasedReservation, ...state.reservations],
      notifications: appendNotifications(
        state,
        [
          {
            userId: customer.id,
            type: 'JOB_EXPIRED',
            titleAr: 'لم يتوفر مقدمو خدمة مؤهلون حالياً',
            titleEn: 'No Eligible Providers Currently Available',
            bodyAr: `تم إنهاء الطلب "${job.title}" تلقائياً وإعادة فك الحجز المالي بالكامل.`,
            bodyEn: `Request "${job.title}" expired automatically and your reservation was released.`,
            referenceId: job.id,
          },
        ],
        nowIso
      ),
    };

    return { ok: true, state: nextState, data: { job: expiredJob, eligibleCount: 0 } };
  }

  const openJob: JobRequest = {
    ...job,
    status: 'OPEN',
    snapshot,
    publishedAt: nowIso,
    expiresAt,
    expiredReason: null,
    eligibleProviderCountAtPublish: eligibleProviders.length,
    updatedAt: nowIso,
  };

  const activeReservation = {
    id: reservationId,
    jobId: job.id,
    customerId: customer.id,
    grossFeeEgp: snapshot.customerGrossFeeEgp,
    promotionCreditId: promo.credit ? promo.credit.id : null,
    promotionCoverageEgp: promo.coverageEgp,
    reservedAmountEgp: promo.netDueEgp,
    status: 'ACTIVE' as const,
    createdAt: nowIso,
    resolvedAt: null,
  };

  const providerNotifs = eligibleProviders.map((match) => ({
    userId: match.provider.id,
    type: 'JOB_AVAILABLE' as const,
    titleAr: `طلب جديد: ${job.title}`,
    titleEn: `New Job Card: ${job.title}`,
    bodyAr: `المسافة التقديرية ${match.distanceBucketMeters}م — صافي الرسوم ${match.netFeeEgp} ج.م.`,
    bodyEn: `Approx. ${match.distanceBucketMeters}m away — net match fee ${match.netFeeEgp} EGP.`,
    referenceId: job.id,
  }));

  const nextState: MarketplaceState = {
    ...state,
    jobs: state.jobs.map((j) => (j.id === job.id ? openJob : j)),
    reservations: [activeReservation, ...state.reservations],
    notifications: appendNotifications(state, providerNotifs, nowIso),
  };

  return {
    ok: true,
    state: nextState,
    data: { job: openJob, eligibleCount: eligibleProviders.length },
  };
}

/**
 * Allows an ACTIVE customer to cancel their own OPEN job before match acceptance,
 * atomically releasing the ACTIVE financial reservation back to available balance.
 */
export function customerCancelOpenJob(
  state: MarketplaceState,
  params: { jobId: string; customerId: string; nowIso?: string }
): EngineResult<{ releasedAmountEgp: number }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const customer = state.customers.find((c) => c.id === params.customerId);
  if (!customer || customer.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      code: 'ACCOUNT_SUSPENDED',
      messageAr: 'لا يمكن إلغاء الطلب أثناء تعليق الحساب.',
      messageEn: 'Cannot cancel request while account is suspended.',
    };
  }

  const job = state.jobs.find((j) => j.id === params.jobId && j.customerId === customer.id);
  if (!job) {
    return {
      ok: false,
      code: 'JOB_NOT_FOUND',
      messageAr: 'الطلب غير موجود.',
      messageEn: 'Job request not found.',
    };
  }

  if (job.status !== 'OPEN') {
    return {
      ok: false,
      code: 'JOB_NOT_OPEN',
      messageAr: 'يمكن إلغاء الطلبات المفتوحة فقط قبل قبول مقدم الخدمة.',
      messageEn: 'Only open requests can be cancelled before provider acceptance.',
    };
  }

  let releasedAmountEgp = 0;
  const nextReservations = state.reservations.map((res) => {
    if (res.jobId === job.id && res.customerId === customer.id && res.status === 'ACTIVE') {
      releasedAmountEgp += res.reservedAmountEgp;
      return { ...res, status: 'RELEASED' as const, resolvedAt: nowIso };
    }
    return res;
  });

  const nextState: MarketplaceState = {
    ...state,
    jobs: state.jobs.map((j) =>
      j.id === job.id
        ? {
            ...j,
            status: 'EXPIRED' as const,
            expiredReason: 'CUSTOMER_CANCELLED',
            updatedAt: nowIso,
          }
        : j
    ),
    reservations: nextReservations,
    notifications: appendNotifications(
      state,
      [
        {
          userId: customer.id,
          type: 'JOB_EXPIRED',
          titleAr: 'تم إلغاء الطلب وفك الحجز المالي',
          titleEn: 'Request Cancelled & Hold Released',
          bodyAr: `تم إلغاء الطلب "${job.title}" وإعادة ${releasedAmountEgp} ج.م إلى رصيدك المتاح.`,
          bodyEn: `Request "${job.title}" was cancelled and ${releasedAmountEgp} EGP was released back to your available balance.`,
          referenceId: job.id,
        },
      ],
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: { releasedAmountEgp } };
}

/**
 * Deletes an unpublished DRAFT job belonging to an ACTIVE customer.
 */
export function customerDeleteDraftJob(
  state: MarketplaceState,
  params: { jobId: string; customerId: string }
): EngineResult {
  const customer = state.customers.find((c) => c.id === params.customerId);
  if (!customer || customer.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      code: 'ACCOUNT_SUSPENDED',
      messageAr: 'لا يمكن حذف المسودة أثناء تعليق الحساب.',
      messageEn: 'Cannot delete draft while account is suspended.',
    };
  }

  const job = state.jobs.find((j) => j.id === params.jobId && j.customerId === customer.id);
  if (!job || job.status !== 'DRAFT') {
    return {
      ok: false,
      code: 'DRAFT_NOT_FOUND',
      messageAr: 'المسودة غير موجودة أو تم نشرها بالفعل.',
      messageEn: 'Draft not found or already published.',
    };
  }

  return {
    ok: true,
    state: {
      ...state,
      jobs: state.jobs.filter((j) => j.id !== job.id),
    },
    data: undefined,
  };
}

/**
 * Atomic First-Valid-Accept Match Engine:
 * - Revalidates job OPEN & unexpired, ACTIVE accounts, provider KYC/availability/category/activity/area/radius
 * - Resolves snapshotted gross fees (NEVER recalculates from newer fee configs)
 * - Consumes customer reservation & optional customer/provider promotion credits
 * - Writes append-only MATCH_FEE (-gross) and PROMOTION_COVERAGE (+coverage) ledgers for both sides
 * - Creates immutable MatchRecord revealing phone numbers & setting communicationWindowUntil
 * - Second caller after match fails with ALREADY_MATCHED and pays 0 EGP
 */
export function acceptJobMatch(
  state: MarketplaceState,
  params: { jobId: string; providerId: string; liveLocation?: GeoPoint | null; nowIso?: string }
): EngineResult<{ match: MatchRecord }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const job = state.jobs.find((j) => j.id === params.jobId);
  if (!job || !job.snapshot) {
    return {
      ok: false,
      code: 'JOB_NOT_FOUND',
      messageAr: 'الطلب غير موجود.',
      messageEn: 'Job request not found.',
    };
  }

  if (job.status === 'MATCHED') {
    return {
      ok: false,
      code: 'ALREADY_MATCHED',
      messageAr: 'تمت مطابقة هذا الطلب بالفعل مع مقدم خدمة آخر (لم يتم خصم أي رسوم).',
      messageEn: 'This job has already been matched by another provider (0 EGP charged).',
    };
  }

  if (job.status !== 'OPEN' || (job.expiresAt && Date.parse(job.expiresAt) <= Date.parse(nowIso))) {
    return {
      ok: false,
      code: 'JOB_EXPIRED',
      messageAr: 'انتهت نافذة قبول هذا الطلب.',
      messageEn: 'This job open window has expired.',
    };
  }

  const provider = state.providers.find((p) => p.id === params.providerId);
  const customer = state.customers.find((c) => c.id === job.customerId);
  if (!provider || !customer) {
    return {
      ok: false,
      code: 'ACTOR_NOT_FOUND',
      messageAr: 'تعذر التحقق من أطراف الطلب.',
      messageEn: 'Could not verify job participants.',
    };
  }

  if (provider.accountStatus !== 'ACTIVE' || customer.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      code: 'ACCOUNT_SUSPENDED',
      messageAr: 'أحد الحسابات معلق حالياً ولا يمكن إتمام المطابقة.',
      messageEn: 'One of the accounts is suspended; match cannot proceed.',
    };
  }

  if (provider.kycStatus !== 'APPROVED' || !provider.isAvailable) {
    return {
      ok: false,
      code: 'PROVIDER_NOT_ELIGIBLE',
      messageAr: 'يجب أن يكون حسابك موثقاً ومتاحاً لاستقبال الطلبات.',
      messageEn: 'Provider must be KYC-approved and available to accept jobs.',
    };
  }

  const walkingSettings = state.walkingDeliverySettings ?? DEFAULT_WALKING_DELIVERY_SETTINGS;
  const isWalkingJob = isWalkingDeliveryCategory(job.craftId);
  const hasCategory =
    provider.primaryCategoryId === job.craftId ||
    provider.secondaryCategoryIds.includes(job.craftId);
  if (
    !hasCategory ||
    !isActivityCompatible(provider.activityType, job.activityType) ||
    (!isWalkingJob && !provider.workRegionIds.includes(job.regionId))
  ) {
    return {
      ok: false,
      code: 'PROVIDER_SCOPE_MISMATCH',
      messageAr: 'هذا الطلب خارج تخصصك أو منطقة عملك المعتمدة.',
      messageEn: 'This job is outside your approved categories, activity, or work areas.',
    };
  }

  const effectiveOrigin =
    isWalkingJob && params.liveLocation ? params.liveLocation : provider.baseLocation;
  const distanceMeters = calculateDistanceMeters(effectiveOrigin, job.location);
  if (isWalkingJob) {
    const walkingEffectiveMax = Math.min(
      provider.customMatchRadiusMeters,
      walkingSettings.maxRadiusMeters
    );
    if (distanceMeters > walkingEffectiveMax) {
      return {
        ok: false,
        code: 'WALKING_OUTSIDE_MAX_RADIUS',
        messageAr: WALKING_DELIVERY_COPY.outsideRadiusAr,
        messageEn: WALKING_DELIVERY_COPY.outsideRadiusEn,
      };
    }
  } else if (distanceMeters > provider.customMatchRadiusMeters) {
    return {
      ok: false,
      code: 'OUTSIDE_CUSTOM_RADIUS',
      messageAr: `المسافة (${distanceMeters}م) تتجاوز نطاقك المخصص (${provider.customMatchRadiusMeters}م).`,
      messageEn: `Distance (${distanceMeters}m) exceeds your custom match radius (${provider.customMatchRadiusMeters}m).`,
    };
  }

  const activeReservation = state.reservations.find(
    (r) => r.jobId === job.id && r.customerId === customer.id && r.status === 'ACTIVE'
  );
  if (!activeReservation) {
    return {
      ok: false,
      code: 'MISSING_RESERVATION',
      messageAr: 'لا يوجد حجز مالي نشط لهذا الطلب.',
      messageEn: 'No active customer fee reservation found for this job.',
    };
  }

  const providerGrossFee = job.snapshot.providerGrossFeeEgp;
  const providerPromo = selectBestPromotionCredit({
    credits: state.promotionCredits,
    userId: provider.id,
    side: 'PROVIDER',
    grossFeeEgp: providerGrossFee,
    nowIso,
  });

  const providerWallet = computeWalletSummary({
    userId: provider.id,
    ledgers: state.ledgers,
    reservations: state.reservations,
    promotionCredits: state.promotionCredits,
    nowIso,
  });

  if (providerWallet.availableBalanceEgp < providerPromo.netDueEgp) {
    return {
      ok: false,
      code: 'INSUFFICIENT_PROVIDER_BALANCE',
      messageAr: `رصيدك المتاح (${providerWallet.availableBalanceEgp} ج.م) غير كافٍ لسداد رسوم المطابقة (${providerPromo.netDueEgp} ج.م).`,
      messageEn: `Your available balance (${providerWallet.availableBalanceEgp} EGP) is below the required ${providerPromo.netDueEgp} EGP match fee.`,
    };
  }

  // Re-verify customer promotion credit if reserved with one
  const nowMs = Date.parse(nowIso);
  const customerPromoCredit = activeReservation.promotionCreditId
    ? state.promotionCredits.find(
        (c) =>
          c.id === activeReservation.promotionCreditId &&
          c.status === 'ACTIVE' &&
          c.discountType === 'FREE_MATCH' &&
          (!c.validFrom || Date.parse(c.validFrom) <= nowMs) &&
          Date.parse(c.expiresAt) > nowMs
      ) ?? null
    : null;
  const customerGrossFee = job.snapshot.customerGrossFeeEgp;
  const customerCoverage = customerPromoCredit ? activeReservation.promotionCoverageEgp : 0;
  const customerNetPaid = Math.max(0, Math.round((customerGrossFee - customerCoverage) * 100) / 100);

  // Enforce financial solvency invariant: customer must cover customerNetPaid from
  // their reserved hold + unreserved available balance so bookBalance never goes negative.
  const customerWallet = computeWalletSummary({
    userId: customer.id,
    ledgers: state.ledgers,
    reservations: state.reservations,
    promotionCredits: state.promotionCredits,
    nowIso,
  });
  const customerSpendableForJob =
    Math.round((customerWallet.availableBalanceEgp + activeReservation.reservedAmountEgp) * 100) / 100;
  if (customerSpendableForJob < customerNetPaid) {
    return {
      ok: false,
      code: 'CUSTOMER_INSUFFICIENT_BALANCE',
      messageAr:
        'انتهت صلاحية الرصيد الترويجي للعميل ولم يعد رصيده كافياً لتغطية رسوم المطابقة (لم يتم خصم أي رسوم).',
      messageEn:
        'Customer promotion credit is no longer active and available funds cannot cover the match fee (0 EGP charged).',
    };
  }

  const matchId = nextId('match');
  const communicationWindowUntil = new Date(
    Date.parse(nowIso) + state.settings.communicationWindowHours * 3_600_000
  ).toISOString();

  const match: MatchRecord = {
    id: matchId,
    jobId: job.id,
    customerId: customer.id,
    providerId: provider.id,
    craftId: job.craftId,
    activityType: job.activityType,
    customerGrossFeeEgp: customerGrossFee,
    customerPromotionCoverageEgp: customerCoverage,
    customerNetPaidEgp: customerNetPaid,
    providerGrossFeeEgp: providerGrossFee,
    providerPromotionCoverageEgp: providerPromo.coverageEgp,
    providerNetPaidEgp: providerPromo.netDueEgp,
    customerPhoneRevealed: customer.phone,
    providerPhoneRevealed: provider.phone,
    communicationWindowUntil,
    createdAt: nowIso,
  };

  // Append-only ledger entries: gross debit + promotion coverage credit (if any)
  const newLedgerEntries = [
    {
      id: nextId('ldg'),
      userId: customer.id,
      entryType: 'MATCH_FEE' as const,
      amountEgp: -customerGrossFee,
      referenceId: matchId,
      idempotencyKey: `match_fee_cust_${matchId}`,
      noteAr: `رسوم مطابقة الطلب: ${job.title}`,
      noteEn: `Match fee for job: ${job.title}`,
      createdAt: nowIso,
    },
    ...(customerCoverage > 0
      ? [
          {
            id: nextId('ldg'),
            userId: customer.id,
            entryType: 'PROMOTION_COVERAGE' as const,
            amountEgp: customerCoverage,
            referenceId: matchId,
            idempotencyKey: `promo_cust_${matchId}`,
            noteAr: 'تغطية هدية طلب مجاني مؤقت للعميل',
            noteEn: 'Temporary free-match customer gift credit coverage',
            createdAt: nowIso,
          },
        ]
      : []),
    {
      id: nextId('ldg'),
      userId: provider.id,
      entryType: 'MATCH_FEE' as const,
      amountEgp: -providerGrossFee,
      referenceId: matchId,
      idempotencyKey: `match_fee_prov_${matchId}`,
      noteAr: `رسوم قبول الطلب: ${job.title}`,
      noteEn: `Match acceptance fee: ${job.title}`,
      createdAt: nowIso,
    },
    ...(providerPromo.coverageEgp > 0
      ? [
          {
            id: nextId('ldg'),
            userId: provider.id,
            entryType: 'PROMOTION_COVERAGE' as const,
            amountEgp: providerPromo.coverageEgp,
            referenceId: matchId,
            idempotencyKey: `promo_prov_${matchId}`,
            noteAr: 'تغطية هدية استقبال طلب مجاني مؤقت لمقدم الخدمة',
            noteEn: 'Temporary free-match provider gift credit coverage',
            createdAt: nowIso,
          },
        ]
      : []),
  ];

  const usedCreditIds = new Set<string>();
  if (customerPromoCredit) usedCreditIds.add(customerPromoCredit.id);
  if (providerPromo.credit) usedCreditIds.add(providerPromo.credit.id);

  const nextState: MarketplaceState = {
    ...state,
    jobs: state.jobs.map((j) =>
      j.id === job.id ? { ...j, status: 'MATCHED', updatedAt: nowIso } : j
    ),
    reservations: state.reservations.map((r) =>
      r.id === activeReservation.id ? { ...r, status: 'CONSUMED', resolvedAt: nowIso } : r
    ),
    promotionCredits: state.promotionCredits.map((c) =>
      usedCreditIds.has(c.id) ? { ...c, status: 'USED', usedAt: nowIso, matchId } : c
    ),
    ledgers: [...newLedgerEntries, ...state.ledgers],
    matches: [match, ...state.matches],
    providers: state.providers.map((p) =>
      p.id === provider.id ? { ...p, completedMatchesCount: p.completedMatchesCount + 1 } : p
    ),
    notifications: appendNotifications(
      state,
      [
        {
          userId: customer.id,
          type: 'MATCH_CREATED',
          titleAr: `تم قبول طلبك بواسطة ${provider.fullNameAr}`,
          titleEn: `Your request was accepted by ${provider.fullNameEn}`,
          bodyAr: 'تم كشف بيانات التواصل وفتح محادثة المطابقة.',
          bodyEn: 'Contact details are now revealed and Match Chat is open.',
          referenceId: matchId,
        },
        {
          userId: provider.id,
          type: 'MATCH_CREATED',
          titleAr: `تمت المطابقة مع العميل ${customer.fullNameAr}`,
          titleEn: `Matched with customer ${customer.fullNameEn}`,
          bodyAr: 'يمكنك الآن التواصل مباشرة والبدء في التنفيذ.',
          bodyEn: 'You can now contact the customer and coordinate execution.',
          referenceId: matchId,
        },
      ],
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: { match } };
}

/**
 * Send Match Chat message with participant, ACTIVE account, communication window, and rate-limit checks.
 */
export function sendMatchChatMessage(
  state: MarketplaceState,
  params: { matchId: string; senderId: string; body: string; nowIso?: string }
): EngineResult<{ messageId: string }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const match = state.matches.find((m) => m.id === params.matchId);
  if (!match) {
    return {
      ok: false,
      code: 'MATCH_NOT_FOUND',
      messageAr: 'المطابقة غير موجودة.',
      messageEn: 'Match not found.',
    };
  }

  const isCustomer = match.customerId === params.senderId;
  const isProvider = match.providerId === params.senderId;
  if (!isCustomer && !isProvider) {
    return {
      ok: false,
      code: 'NOT_A_PARTICIPANT',
      messageAr: 'غير مصرح لك بإرسال رسائل في هذه المحادثة.',
      messageEn: 'You are not a participant in this match chat.',
    };
  }

  const senderStatus = isCustomer
    ? state.customers.find((c) => c.id === params.senderId)?.accountStatus
    : state.providers.find((p) => p.id === params.senderId)?.accountStatus;
  if (senderStatus !== 'ACTIVE') {
    return {
      ok: false,
      code: 'ACCOUNT_SUSPENDED',
      messageAr: 'حسابك معلق حالياً؛ المحادثة متاحة للقراءة فقط.',
      messageEn: 'Your account is suspended; chat is currently read-only.',
    };
  }

  if (isMatchChatExpired(match.communicationWindowUntil, Date.parse(nowIso))) {
    return {
      ok: false,
      code: 'COMM_WINDOW_CLOSED',
      messageAr: 'انتهت نافذة التواصل الخاصة بهذه المطابقة (للقراءة فقط).',
      messageEn: 'The communication window for this match has closed (read-only).',
    };
  }

  const trimmed = params.body.trim();
  if (!trimmed || trimmed.length > 1000) {
    return {
      ok: false,
      code: 'INVALID_MESSAGE',
      messageAr: 'يجب أن تحتوي الرسالة على نص بين 1 و 1000 حرف.',
      messageEn: 'Message must be between 1 and 1000 characters.',
    };
  }

  const oneMinuteAgoMs = Date.parse(nowIso) - 60_000;
  const recentSent = state.chatMessages.filter(
    (m) =>
      m.matchId === match.id &&
      m.senderId === params.senderId &&
      Date.parse(m.createdAt) >= oneMinuteAgoMs
  ).length;

  if (recentSent >= state.settings.chatRateLimitPerMinute) {
    return {
      ok: false,
      code: 'CHAT_RATE_LIMITED',
      messageAr: 'تم تجاوز حد إرسال الرسائل في الدقيقة. يرجى الانتظار قليلاً.',
      messageEn: 'Chat rate limit reached. Please wait a moment.',
    };
  }

  const messageId = nextId('msg');
  const nextState: MarketplaceState = {
    ...state,
    chatMessages: [
      ...state.chatMessages,
      {
        id: messageId,
        matchId: match.id,
        senderId: params.senderId,
        senderRole: isCustomer ? 'CUSTOMER' : 'PROVIDER',
        body: trimmed,
        createdAt: nowIso,
      },
    ],
  };

  return { ok: true, state: nextState, data: { messageId } };
}

/**
 * Customer post-match review (1–5 stars + comment, strictly one per match).
 */
export function submitMatchReview(
  state: MarketplaceState,
  params: {
    matchId: string;
    customerId: string;
    rating: number;
    comment: string;
    nowIso?: string;
  }
): EngineResult<{ reviewId: string }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const match = state.matches.find(
    (m) => m.id === params.matchId && m.customerId === params.customerId
  );
  if (!match) {
    return {
      ok: false,
      code: 'MATCH_NOT_FOUND',
      messageAr: 'المطابقة غير موجودة.',
      messageEn: 'Match not found.',
    };
  }

  const customer = state.customers.find((c) => c.id === params.customerId);
  if (!customer || customer.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      code: 'ACCOUNT_SUSPENDED',
      messageAr: 'لا يمكن إرسال تقييم أثناء تعليق الحساب.',
      messageEn: 'Cannot submit a review while account is suspended.',
    };
  }

  const alreadyReviewed = state.reviews.some((r) => r.matchId === match.id);
  if (alreadyReviewed) {
    return {
      ok: false,
      code: 'ALREADY_REVIEWED',
      messageAr: 'تم تقييم هذه المطابقة مسبقاً.',
      messageEn: 'This match has already been reviewed.',
    };
  }

  const rating = Math.round(params.rating);
  if (!Number.isFinite(params.rating) || rating < 1 || rating > 5) {
    return {
      ok: false,
      code: 'INVALID_RATING',
      messageAr: 'التقييم يجب أن يكون بين 1 و 5 نجوم.',
      messageEn: 'Rating must be between 1 and 5 stars.',
    };
  }

  const reviewId = nextId('rev');
  const newReview = {
    id: reviewId,
    matchId: match.id,
    jobId: match.jobId,
    customerId: match.customerId,
    providerId: match.providerId,
    rating,
    comment: params.comment.trim().slice(0, 600),
    isHidden: false,
    moderationNote: null,
    createdAt: nowIso,
  };

  const nextReviews = [newReview, ...state.reviews];
  let ratingSum = 0;
  let visibleCount = 0;
  for (let i = 0; i < nextReviews.length; i += 1) {
    const r = nextReviews[i];
    if (r.providerId === match.providerId && !r.isHidden) {
      ratingSum += r.rating;
      visibleCount += 1;
    }
  }
  const avg = visibleCount > 0 ? Math.round((ratingSum / visibleCount) * 10) / 10 : 0;

  const nextState: MarketplaceState = {
    ...state,
    reviews: nextReviews,
    providers: state.providers.map((p) =>
      p.id === match.providerId
        ? { ...p, ratingAverage: avg, ratingCount: visibleCount }
        : p
    ),
  };

  return { ok: true, state: nextState, data: { reviewId } };
}

/**
 * Financial Maintenance Runner:
 * 1. release_expired_jobs: marks expired OPEN jobs EXPIRED & releases ACTIVE reservations
 * 2. expire_stale_promotion_credits: marks expired ACTIVE credits EXPIRED
 */
export function runFinancialMaintenance(
  state: MarketplaceState,
  params: { actorId?: string; nowIso?: string } = {}
): EngineResult<{ expiredJobsCount: number; releasedReservationsCount: number; expiredCreditsCount: number }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);

  const expiredJobIds = new Set<string>();
  const expiredJobOwners: Array<{ jobId: string; customerId: string; title: string }> = [];

  const nextJobs = state.jobs.map((job) => {
    if (job.status === 'OPEN' && job.expiresAt && Date.parse(job.expiresAt) <= nowMs) {
      expiredJobIds.add(job.id);
      expiredJobOwners.push({ jobId: job.id, customerId: job.customerId, title: job.title });
      return {
        ...job,
        status: 'EXPIRED' as const,
        expiredReason: 'OPEN_WINDOW_ELAPSED',
        updatedAt: nowIso,
      };
    }
    return job;
  });

  let releasedReservationsCount = 0;
  const nextReservations = state.reservations.map((res) => {
    if (res.status === 'ACTIVE' && expiredJobIds.has(res.jobId)) {
      releasedReservationsCount += 1;
      return { ...res, status: 'RELEASED' as const, resolvedAt: nowIso };
    }
    return res;
  });

  let expiredCreditsCount = 0;
  const nextCredits = state.promotionCredits.map((credit) => {
    if (credit.status === 'ACTIVE' && Date.parse(credit.expiresAt) <= nowMs) {
      expiredCreditsCount += 1;
      return { ...credit, status: 'EXPIRED' as const };
    }
    return credit;
  });

  const jobNotifications = expiredJobOwners.map((item) => ({
    userId: item.customerId,
    type: 'JOB_EXPIRED' as const,
    titleAr: 'انتهت مدة الطلب وتم فك الحجز المالي',
    titleEn: 'Request Expired & Reservation Released',
    bodyAr: `انتهت نافذة الطلب "${item.title}" وتم تحرير رصيدك المحجوز بالكامل.`,
    bodyEn: `The open window for "${item.title}" elapsed and your reserved balance was released.`,
    referenceId: item.jobId,
  }));

  const nextState: MarketplaceState = {
    ...state,
    jobs: nextJobs,
    reservations: nextReservations,
    promotionCredits: nextCredits,
    notifications: appendNotifications(state, jobNotifications, nowIso),
    auditLogs: appendAudit(
      state,
      {
        actorId: params.actorId ?? state.admin.id,
        actorName: state.admin.fullNameEn,
        action: 'FINANCIAL_MAINTENANCE_RUN',
        targetType: 'SYSTEM',
        targetId: 'maintenance',
        summaryAr: `صيانة مالية: إنهاء ${expiredJobIds.size} طلبات منتهية، فك ${releasedReservationsCount} حجوزات، وإنهاء ${expiredCreditsCount} أرصدة ترويجية`,
        summaryEn: `Maintenance: expired ${expiredJobIds.size} jobs, released ${releasedReservationsCount} reservations, expired ${expiredCreditsCount} stale credits`,
      },
      nowIso
    ),
  };

  return {
    ok: true,
    state: nextState,
    data: {
      expiredJobsCount: expiredJobIds.size,
      releasedReservationsCount,
      expiredCreditsCount,
    },
  };
}

/**
 * Admin KYC Review Lifecycle (v3.15.8):
 * Actions: APPROVE | REJECT | REQUEST_CORRECTION | SET_DELAY_REASON | SUSPEND
 */
export function adminReviewKyc(
  state: MarketplaceState,
  params: {
    providerId: string;
    action: AdminKycAction;
    reason?: string;
    requestedFields?: Partial<Record<CorrectionFieldKey, string>>;
    nowIso?: string;
  }
): EngineResult<{ kycStatus: string }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const provider = state.providers.find((p) => p.id === params.providerId);
  if (!provider) {
    return {
      ok: false,
      code: 'PROVIDER_NOT_FOUND',
      messageAr: 'مقدم الخدمة غير موجود.',
      messageEn: 'Provider not found.',
    };
  }

  const reason = (params.reason ?? '').trim();

  if ((params.action === 'REJECT' || params.action === 'SUSPEND') && reason.length < 3) {
    return {
      ok: false,
      code: 'REASON_REQUIRED',
      messageAr: 'يجب كتابة سبب واضح لهذا الإجراء.',
      messageEn: 'A clear reason is required for this KYC action.',
    };
  }

  if (params.action === 'REQUEST_CORRECTION') {
    const entries = Object.entries(params.requestedFields ?? {}).filter(
      ([, v]) => typeof v === 'string' && v.trim().length > 0
    );
    if (entries.length === 0) {
      return {
        ok: false,
        code: 'CORRECTION_FIELDS_REQUIRED',
        messageAr: 'يرجى تحديد حقل واحد على الأقل مع سبب التصحيح المطلوب.',
        messageEn: 'Select at least one field with a correction reason.',
      };
    }

    const sanitizedMap: Partial<Record<CorrectionFieldKey, string>> = {};
    for (const [k, v] of entries) {
      sanitizedMap[k as CorrectionFieldKey] = (v as string).trim();
    }

    const task = {
      id: nextId('kyctask'),
      providerId: provider.id,
      reviewRound: provider.reviewRound,
      status: 'OPEN' as const,
      requestedFields: sanitizedMap,
      adminNote: reason,
      createdAt: nowIso,
      resolvedAt: null,
    };

    const nextState: MarketplaceState = {
      ...state,
      kycTasks: [
        task,
        ...state.kycTasks.map((t) =>
          t.providerId === provider.id && t.status === 'OPEN'
            ? { ...t, status: 'RESOLVED' as const, resolvedAt: nowIso }
            : t
        ),
      ],
      providers: state.providers.map((p) =>
        p.id === provider.id ? { ...p, kycStatus: 'PENDING_REVIEW', isAvailable: false } : p
      ),
      notifications: appendNotifications(
        state,
        [
          {
            userId: provider.id,
            type: 'CORRECTION_REQUIRED',
            titleAr: 'مطلوب تصحيح بيانات التوثيق',
            titleEn: 'KYC Correction Requested',
            bodyAr: `يرجى تعديل الحقول المطلوبة (${Object.keys(sanitizedMap).length}) وإعادة إرسال الملف للمراجعة.`,
            bodyEn: `Please update ${Object.keys(sanitizedMap).length} requested field(s) and resubmit for review.`,
            referenceId: task.id,
          },
        ],
        nowIso
      ),
      adminMessages: [
        buildKycReviewAdminMessage({
          id: nextId('admmsg_kyc'),
          recipientUid: provider.id,
          decisionType: 'CHANGES_REQUESTED',
          profileType: 'PROVIDER',
          reason,
          relatedEntityId: task.id,
          createdAt: nowIso,
        }),
        ...(state.adminMessages ?? []),
      ],
      auditLogs: appendAudit(
        state,
        {
          actorId: state.admin.id,
          actorName: state.admin.fullNameEn,
          action: 'KYC_REQUEST_CORRECTION',
          targetType: 'PROVIDER',
          targetId: provider.id,
          summaryAr: `طلب تصحيح مستندات التوثيق لمقدم الخدمة ${provider.fullNameAr}`,
          summaryEn: `Requested KYC corrections for ${provider.fullNameEn}`,
        },
        nowIso
      ),
    };
    return { ok: true, state: nextState, data: { kycStatus: 'PENDING_REVIEW' } };
  }

  if (params.action === 'SET_DELAY_REASON') {
    if (reason.length < 3) {
      return {
        ok: false,
        code: 'REASON_REQUIRED',
        messageAr: 'يرجى كتابة سبب التأخير في المراجعة.',
        messageEn: 'Please provide a delay reason.',
      };
    }
    const nextState: MarketplaceState = {
      ...state,
      providers: state.providers.map((p) =>
        p.id === provider.id ? { ...p, kycDelayReason: reason } : p
      ),
      auditLogs: appendAudit(
        state,
        {
          actorId: state.admin.id,
          actorName: state.admin.fullNameEn,
          action: 'KYC_SET_DELAY_REASON',
          targetType: 'PROVIDER',
          targetId: provider.id,
          summaryAr: `تسجيل سبب تأخير مراجعة ${provider.fullNameAr}: ${reason}`,
          summaryEn: `Set KYC review delay reason for ${provider.fullNameEn}: ${reason}`,
        },
        nowIso
      ),
    };
    return { ok: true, state: nextState, data: { kycStatus: provider.kycStatus } };
  }

  const nextStatus =
    params.action === 'APPROVE'
      ? 'APPROVED'
      : params.action === 'REJECT'
      ? 'REJECTED'
      : 'SUSPENDED';

  const nextState: MarketplaceState = {
    ...state,
    kycTasks: state.kycTasks.map((t) =>
      t.providerId === provider.id && t.status === 'OPEN'
        ? { ...t, status: 'RESOLVED' as const, resolvedAt: nowIso }
        : t
    ),
    providers: state.providers.map((p) =>
      p.id === provider.id
        ? {
            ...p,
            kycStatus: nextStatus,
            kycRejectionReason: nextStatus === 'REJECTED' || nextStatus === 'SUSPENDED' ? reason : null,
            kycDelayReason: null,
            isAvailable: nextStatus === 'APPROVED' ? p.isAvailable : false,
          }
        : p
    ),
      notifications: appendNotifications(
        state,
        [
          {
            userId: provider.id,
            type: nextStatus === 'APPROVED' ? 'KYC_APPROVED' : 'KYC_REJECTED',
            titleAr:
              nextStatus === 'APPROVED'
                ? 'تم اعتماد ملف التوثيق بنجاح'
                : nextStatus === 'REJECTED'
                ? 'تم رفض ملف التوثيق'
                : 'تم تعليق حالة التوثيق',
            titleEn:
              nextStatus === 'APPROVED'
                ? 'KYC Verification Approved'
                : nextStatus === 'REJECTED'
                ? 'KYC Verification Rejected'
                : 'KYC Status Suspended',
            bodyAr:
              nextStatus === 'APPROVED'
                ? 'يمكنك الآن تفعيل حالة التوفر واستقبال الطلبات القريبة منك.'
                : `السبب: ${reason}`,
            bodyEn:
              nextStatus === 'APPROVED'
                ? 'You can now toggle availability on and accept nearby job cards.'
                : `Reason: ${reason}`,
            referenceId: provider.id,
          },
        ],
        nowIso
      ),
      adminMessages: [
        buildKycReviewAdminMessage({
          id: nextId('admmsg_kyc'),
          recipientUid: provider.id,
          decisionType: nextStatus === 'APPROVED' ? 'APPROVED' : 'REJECTED',
          profileType: 'PROVIDER',
          reason: reason || null,
          relatedEntityId: provider.id,
          createdAt: nowIso,
        }),
        ...(state.adminMessages ?? []),
      ],
      auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: `KYC_${params.action}`,
        targetType: 'PROVIDER',
        targetId: provider.id,
        summaryAr: `تحديث حالة توثيق ${provider.fullNameAr} إلى ${nextStatus}`,
        summaryEn: `Updated KYC status for ${provider.fullNameEn} to ${nextStatus}`,
      },
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: { kycStatus: nextStatus } };
}

/**
 * Craftsman Correction Workflow (v1.9.1):
 * - SAVE updates ONLY the fields explicitly requested in the open KycReviewTask
 * - RESUBMIT validates edits, resolves the open task, increments reviewRound, keeps PENDING_REVIEW
 */
export function providerHandleCorrection(
  state: MarketplaceState,
  params: {
    providerId: string;
    mode: 'SAVE' | 'RESUBMIT';
    updates: {
      baseLocation?: GeoPoint;
      baseLocationAddress?: string;
      nationalIdFrontUrl?: string;
      nationalIdBackUrl?: string;
      storefrontPhotoUrl?: string;
    };
    nowIso?: string;
  }
): EngineResult<{ reviewRound: number }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const provider = state.providers.find((p) => p.id === params.providerId);
  if (!provider) {
    return {
      ok: false,
      code: 'PROVIDER_NOT_FOUND',
      messageAr: 'مقدم الخدمة غير موجود.',
      messageEn: 'Provider not found.',
    };
  }

  const openTask = state.kycTasks.find(
    (t) => t.providerId === provider.id && t.status === 'OPEN'
  );
  if (!openTask) {
    return {
      ok: false,
      code: 'NO_OPEN_CORRECTION_TASK',
      messageAr: 'لا يوجد طلب تصحيح مفتوح حالياً.',
      messageEn: 'There is no open correction task to update.',
    };
  }

  const allowed = new Set(Object.keys(openTask.requestedFields));

  const nextProvider = { ...provider };
  if (params.updates.baseLocation && allowed.has('base_location')) {
    const { lat, lng } = params.updates.baseLocation;
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return {
        ok: false,
        code: 'INVALID_COORDINATES',
        messageAr: 'يرجى إدخال إحداثيات جغرافية صالحة.',
        messageEn: 'Please provide valid geographic coordinates.',
      };
    }
    nextProvider.baseLocation = { lat, lng };
    const geo = computeGeoFields({ lat, lng });
    nextProvider.geohash5 = geo.geohash5;
    nextProvider.geohash6 = geo.geohash6;
  }
  if (
    typeof params.updates.baseLocationAddress === 'string' &&
    allowed.has('base_location_address')
  ) {
    nextProvider.baseLocationAddress = params.updates.baseLocationAddress.trim();
  }
  if (
    typeof params.updates.nationalIdFrontUrl === 'string' &&
    allowed.has('national_id_front_url')
  ) {
    nextProvider.nationalIdFrontUrl = params.updates.nationalIdFrontUrl.trim();
  }
  if (
    typeof params.updates.nationalIdBackUrl === 'string' &&
    allowed.has('national_id_back_url')
  ) {
    nextProvider.nationalIdBackUrl = params.updates.nationalIdBackUrl.trim();
  }
  if (
    typeof params.updates.storefrontPhotoUrl === 'string' &&
    allowed.has('storefront_photo_url')
  ) {
    nextProvider.storefrontPhotoUrl = params.updates.storefrontPhotoUrl.trim();
  }

  if (params.mode === 'SAVE') {
    const nextState: MarketplaceState = {
      ...state,
      providers: state.providers.map((p) => (p.id === provider.id ? nextProvider : p)),
    };
    return { ok: true, state: nextState, data: { reviewRound: nextProvider.reviewRound } };
  }

  // RESUBMIT validation: every requested field must be non-empty
  if (
    (allowed.has('base_location_address') && nextProvider.baseLocationAddress.length < 3) ||
    (allowed.has('national_id_front_url') && nextProvider.nationalIdFrontUrl.length < 3) ||
    (allowed.has('national_id_back_url') && nextProvider.nationalIdBackUrl.length < 3) ||
    (allowed.has('storefront_photo_url') &&
      (!nextProvider.storefrontPhotoUrl || nextProvider.storefrontPhotoUrl.trim().length < 3))
  ) {
    return {
      ok: false,
      code: 'CORRECTION_INCOMPLETE',
      messageAr: 'يرجى استكمال جميع الحقول المطلوبة قبل إعادة الإرسال للمراجعة.',
      messageEn: 'Please fill in all requested correction fields before resubmitting.',
    };
  }

  // RESUBMIT
  nextProvider.reviewRound = provider.reviewRound + 1;
  nextProvider.kycStatus = 'PENDING_REVIEW';

  const nextState: MarketplaceState = {
    ...state,
    providers: state.providers.map((p) => (p.id === provider.id ? nextProvider : p)),
    kycTasks: state.kycTasks.map((t) =>
      t.id === openTask.id ? { ...t, status: 'RESOLVED' as const, resolvedAt: nowIso } : t
    ),
    notifications: appendNotifications(
      state,
      [
        {
          userId: state.admin.id,
          type: 'KYC_RESUBMITTED',
          titleAr: `إعادة إرسال ملف توثيق (الجولة ${nextProvider.reviewRound})`,
          titleEn: `KYC Resubmitted (Round ${nextProvider.reviewRound})`,
          bodyAr: `قام ${provider.fullNameAr} بتصحيح الحقول المطلوبة وإعادة الإرسال للمراجعة.`,
          bodyEn: `${provider.fullNameEn} updated the requested fields and resubmitted for review.`,
          referenceId: provider.id,
        },
      ],
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: { reviewRound: nextProvider.reviewRound } };
}

/**
 * Provider operational controls: Availability (strictly APPROVED + ACTIVE), Radius (300-5000m), Work Areas.
 */
export function providerUpdateOperationalProfile(
  state: MarketplaceState,
  params: {
    providerId: string;
    isAvailable?: boolean;
    customMatchRadiusMeters?: number;
    workRegionIds?: string[];
    nationalIdFrontUrl?: string;
    nationalIdBackUrl?: string;
    storefrontPhotoUrl?: string;
  }
): EngineResult {
  const provider = state.providers.find((p) => p.id === params.providerId);
  if (!provider) {
    return {
      ok: false,
      code: 'PROVIDER_NOT_FOUND',
      messageAr: 'مقدم الخدمة غير موجود.',
      messageEn: 'Provider not found.',
    };
  }

  if (provider.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      code: 'ACCOUNT_SUSPENDED',
      messageAr: 'لا يمكن تعديل إعدادات التشغيل أثناء تعليق الحساب.',
      messageEn: 'Cannot modify operational settings while account is suspended.',
    };
  }

  if (params.isAvailable === true && provider.kycStatus !== 'APPROVED') {
    return {
      ok: false,
      code: 'KYC_NOT_APPROVED',
      messageAr: 'تفعيل حالة التوفر متاح فقط بعد اعتماد التوثيق (APPROVED).',
      messageEn: 'Availability can only be enabled once KYC status is APPROVED.',
    };
  }

  const walkingSettings = state.walkingDeliverySettings ?? DEFAULT_WALKING_DELIVERY_SETTINGS;
  const nextRadius =
    typeof params.customMatchRadiusMeters === 'number'
      ? clampProviderRadiusForWalkingDelivery({
          radiusMeters: params.customMatchRadiusMeters,
          primaryCategoryId: provider.primaryCategoryId,
          walkingSettings,
        })
      : clampProviderRadiusForWalkingDelivery({
          radiusMeters: provider.customMatchRadiusMeters,
          primaryCategoryId: provider.primaryCategoryId,
          walkingSettings,
        });

  const nextRegions =
    params.workRegionIds && params.workRegionIds.length > 0
      ? params.workRegionIds
      : provider.workRegionIds;

  const nextState: MarketplaceState = {
    ...state,
    providers: state.providers.map((p) =>
      p.id === provider.id
        ? {
            ...p,
            isAvailable:
              typeof params.isAvailable === 'boolean' ? params.isAvailable : p.isAvailable,
            customMatchRadiusMeters: nextRadius,
            workRegionIds: nextRegions,
            ...(params.nationalIdFrontUrl?.trim()
              ? { nationalIdFrontUrl: params.nationalIdFrontUrl.trim() }
              : {}),
            ...(params.nationalIdBackUrl?.trim()
              ? { nationalIdBackUrl: params.nationalIdBackUrl.trim() }
              : {}),
            ...(params.storefrontPhotoUrl?.trim()
              ? { storefrontPhotoUrl: params.storefrontPhotoUrl.trim() }
              : {}),
          }
        : p
    ),
  };

  return { ok: true, state: nextState, data: undefined };
}

/**
 * Allows an ACTIVE provider to activate or withdraw one of their own service listings.
 * Withdrawing a listing preserves its historical record (no silent deletion) and allows
 * removing a secondary category once no active listings remain in it.
 */
export function providerToggleServiceListing(
  state: MarketplaceState,
  params: { providerId: string; serviceId: string; isActive: boolean }
): EngineResult {
  const provider = state.providers.find((p) => p.id === params.providerId);
  if (!provider || provider.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      code: 'ACCOUNT_SUSPENDED',
      messageAr: 'لا يمكن تعديل الخدمات أثناء تعليق الحساب.',
      messageEn: 'Cannot modify service listings while account is suspended.',
    };
  }

  const srv = state.providerServices.find(
    (s) => s.id === params.serviceId && s.providerId === provider.id
  );
  if (!srv) {
    return {
      ok: false,
      code: 'SERVICE_NOT_FOUND',
      messageAr: 'الخدمة غير موجودة.',
      messageEn: 'Service listing not found.',
    };
  }

  const approvedCats = [provider.primaryCategoryId, ...provider.secondaryCategoryIds];
  if (params.isActive && !approvedCats.includes(srv.categoryId)) {
    return {
      ok: false,
      code: 'CATEGORY_NOT_APPROVED',
      messageAr: 'لا يمكن تفعيل خدمة خارج فئاتك المعتمدة.',
      messageEn: 'Cannot activate a service outside your approved categories.',
    };
  }

  return {
    ok: true,
    state: {
      ...state,
      providerServices: state.providerServices.map((s) =>
        s.id === srv.id ? { ...s, isActive: params.isActive } : s
      ),
    },
    data: undefined,
  };
}

/**
 * Primary / Secondary Category Change Workflow (Founder Addendum §4):
 * - ADD_SECONDARY -> requires Admin approval
 * - REMOVE_SECONDARY -> blocks if active services still exist in that category
 * - CHANGE_PRIMARY -> explicit retainOldPrimaryAsSecondary flag + service reconciliation (REMAP / WITHDRAW)
 */
export function submitCategoryChangeRequest(
  state: MarketplaceState,
  params: {
    providerId: string;
    requestType: CategoryRequestType;
    targetCategoryId: string;
    retainOldPrimaryAsSecondary?: boolean;
    reconciliationPlan?: Array<{
      serviceId: string;
      action: 'REMAP' | 'WITHDRAW';
      newCategoryId?: string;
    }>;
    reason: string;
    nowIso?: string;
  }
): EngineResult<{ requestId: string }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const provider = state.providers.find((p) => p.id === params.providerId);
  if (!provider || provider.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      code: 'ACCOUNT_INVALID',
      messageAr: 'تعذر تقديم الطلب لأن الحساب غير نشط.',
      messageEn: 'Cannot submit category change because account is inactive.',
    };
  }

  const trimmedReason = params.reason.trim();
  if (trimmedReason.length < 3) {
    return {
      ok: false,
      code: 'REASON_REQUIRED',
      messageAr: 'يرجى كتابة مبرر واضح للطلب (3 أحرف على الأقل).',
      messageEn: 'Please provide a brief reason (at least 3 characters).',
    };
  }

  const targetCategory = state.categories.find((c) => c.id === params.targetCategoryId && c.isActive);
  if (!targetCategory) {
    return {
      ok: false,
      code: 'INVALID_CATEGORY',
      messageAr: 'الفئة المستهدفة غير متاحة.',
      messageEn: 'Target category is invalid or inactive.',
    };
  }

  if (params.requestType === 'REMOVE_SECONDARY') {
    if (!provider.secondaryCategoryIds.includes(params.targetCategoryId)) {
      return {
        ok: false,
        code: 'SECONDARY_NOT_ASSIGNED',
        messageAr: 'هذه الفئة غير مضافة حالياً ضمن فئاتك الثانوية.',
        messageEn: 'This category is not currently in your approved secondary categories.',
      };
    }

    const activeServicesInCategory = state.providerServices.filter(
      (s) =>
        s.providerId === provider.id &&
        s.categoryId === params.targetCategoryId &&
        s.isActive
    );
    if (activeServicesInCategory.length > 0) {
      return {
        ok: false,
        code: 'ACTIVE_SERVICES_BLOCK_REMOVAL',
        messageAr: 'لا يمكن إزالة فئة ثانوية مع وجود خدمات نشطة مرتبطة بها. يرجى نقل أو إيقاف الخدمات أولاً.',
        messageEn: 'Cannot remove secondary category while active services remain in it. Reconcile or withdraw them first.',
      };
    }

    const nextState: MarketplaceState = {
      ...state,
      providers: state.providers.map((p) =>
        p.id === provider.id
          ? {
              ...p,
              secondaryCategoryIds: p.secondaryCategoryIds.filter(
                (id) => id !== params.targetCategoryId
              ),
            }
          : p
      ),
      auditLogs: appendAudit(
        state,
        {
          actorId: provider.id,
          actorName: provider.fullNameEn,
          action: 'SECONDARY_CATEGORY_REMOVED',
          targetType: 'PROVIDER',
          targetId: provider.id,
          summaryAr: `إزالة الفئة الثانوية ${targetCategory.nameAr} بواسطة مقدم الخدمة`,
          summaryEn: `Provider withdrew secondary category ${targetCategory.nameEn}`,
        },
        nowIso
      ),
    };
    return { ok: true, state: nextState, data: { requestId: 'immediate_removed' } };
  }

  if (params.requestType === 'ADD_SECONDARY') {
    if (
      provider.primaryCategoryId === params.targetCategoryId ||
      provider.secondaryCategoryIds.includes(params.targetCategoryId)
    ) {
      return {
        ok: false,
        code: 'CATEGORY_ALREADY_ASSIGNED',
        messageAr: 'هذه الفئة معتمدة لديك بالفعل.',
        messageEn: 'This category is already assigned to your profile.',
      };
    }
  }

  if (params.requestType === 'CHANGE_PRIMARY') {
    if (provider.primaryCategoryId === params.targetCategoryId) {
      return {
        ok: false,
        code: 'SAME_PRIMARY_CATEGORY',
        messageAr: 'الفئة المختارة هي بالفعل فئتك الرئيسية الحالية.',
        messageEn: 'Selected category is already your current primary category.',
      };
    }
  }

  const duplicatePending = state.categoryRequests.some(
    (r) =>
      r.providerId === provider.id &&
      r.requestType === params.requestType &&
      r.status === 'PENDING_REVIEW'
  );
  if (duplicatePending) {
    return {
      ok: false,
      code: 'DUPLICATE_PENDING_REQUEST',
      messageAr: 'لديك طلب معلق من نفس النوع قيد المراجعة حالياً عند الإدارة.',
      messageEn: 'You already have a pending request of this type awaiting admin review.',
    };
  }

  if (params.requestType === 'CHANGE_PRIMARY' && !params.retainOldPrimaryAsSecondary) {
    const affectedServices = state.providerServices.filter(
      (s) =>
        s.providerId === provider.id &&
        s.categoryId === provider.primaryCategoryId &&
        s.isActive
    );
    const planIds = new Set((params.reconciliationPlan ?? []).map((p) => p.serviceId));
    const missingReconciliation = affectedServices.some((s) => !planIds.has(s.id));
    if (missingReconciliation) {
      return {
        ok: false,
        code: 'SERVICE_RECONCILIATION_REQUIRED',
        messageAr: 'تغيير الفئة الرئيسية بدون الاحتفاظ بالسابقة يتطلب تحديد مصير كل خدمة نشطة (نقل أو سحب).',
        messageEn: 'Changing primary category without retaining the old one requires reconciling every active service (REMAP or WITHDRAW).',
      };
    }
  }

  const requestId = nextId('catreq');
  const nextState: MarketplaceState = {
    ...state,
    categoryRequests: [
      {
        id: requestId,
        providerId: provider.id,
        requestType: params.requestType,
        targetCategoryId: params.targetCategoryId,
        retainOldPrimaryAsSecondary: Boolean(params.retainOldPrimaryAsSecondary),
        reconciliationPlan: params.reconciliationPlan ?? [],
        status: 'PENDING_REVIEW',
        reason: trimmedReason,
        adminNote: null,
        createdAt: nowIso,
        decidedAt: null,
      },
      ...state.categoryRequests,
    ],
  };

  return { ok: true, state: nextState, data: { requestId } };
}

export function adminDecideCategoryChangeRequest(
  state: MarketplaceState,
  params: {
    requestId: string;
    decision: 'APPROVED' | 'REJECTED';
    adminNote: string;
    nowIso?: string;
  }
): EngineResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const req = state.categoryRequests.find((r) => r.id === params.requestId);
  if (!req || req.status !== 'PENDING_REVIEW') {
    return {
      ok: false,
      code: 'REQUEST_NOT_PENDING',
      messageAr: 'الطلب غير متاح للقرار.',
      messageEn: 'Category request is not pending review.',
    };
  }

  let nextProviders = state.providers;
  let nextServices = state.providerServices;

  if (params.decision === 'APPROVED') {
    nextProviders = state.providers.map((p) => {
      if (p.id !== req.providerId) return p;
      if (req.requestType === 'ADD_SECONDARY') {
        const set = new Set(p.secondaryCategoryIds);
        if (req.targetCategoryId !== p.primaryCategoryId) set.add(req.targetCategoryId);
        return { ...p, secondaryCategoryIds: Array.from(set) };
      }
      if (req.requestType === 'CHANGE_PRIMARY') {
        const oldPrimary = p.primaryCategoryId;
        const nextSecondaries = new Set(
          p.secondaryCategoryIds.filter((id) => id !== req.targetCategoryId)
        );
        if (req.retainOldPrimaryAsSecondary) {
          nextSecondaries.add(oldPrimary);
        }
        return {
          ...p,
          primaryCategoryId: req.targetCategoryId,
          secondaryCategoryIds: Array.from(nextSecondaries),
        };
      }
      return p;
    });

    if (req.requestType === 'CHANGE_PRIMARY' && req.reconciliationPlan.length > 0) {
      const planMap = new Map(req.reconciliationPlan.map((item) => [item.serviceId, item]));
      nextServices = state.providerServices.map((srv) => {
        const plan = planMap.get(srv.id);
        if (!plan) return srv;
        if (plan.action === 'WITHDRAW') {
          return { ...srv, isActive: false };
        }
        return {
          ...srv,
          categoryId: plan.newCategoryId || req.targetCategoryId,
        };
      });
    }
  }

  const nextState: MarketplaceState = {
    ...state,
    providers: nextProviders,
    providerServices: nextServices,
    categoryRequests: state.categoryRequests.map((r) =>
      r.id === req.id
        ? { ...r, status: params.decision, adminNote: params.adminNote.trim(), decidedAt: nowIso }
        : r
    ),
    notifications: appendNotifications(
      state,
      [
        {
          userId: req.providerId,
          type: 'CATEGORY_UPDATED',
          titleAr: params.decision === 'APPROVED' ? 'تمت الموافقة على طلب الفئة' : 'تم رفض طلب الفئة',
          titleEn:
            params.decision === 'APPROVED'
              ? 'Category Request Approved'
              : 'Category Request Rejected',
          bodyAr: params.adminNote.trim() || 'تم تحديث فئاتك المعتمدة في الملف الشخصي.',
          bodyEn: params.adminNote.trim() || 'Your approved provider categories have been updated.',
          referenceId: req.id,
        },
      ],
      nowIso
    ),
    adminMessages: (() => {
      const msgId = `admmsg_catreq_${req.id}`;
      const existing = state.adminMessages ?? [];
      if (existing.some((m) => m.id === msgId)) return existing;
      const targetCat = state.categories.find((c) => c.id === req.targetCategoryId);
      const msg = buildCategoryDecisionAdminMessage({
        id: msgId,
        recipientUid: req.providerId,
        requestType: req.requestType,
        approved: params.decision === 'APPROVED',
        categoryNameAr: targetCat?.nameAr ?? null,
        categoryNameEn: targetCat?.nameEn ?? null,
        targetCategoryId: req.targetCategoryId,
        adminNote: params.adminNote,
        createdAt: nowIso,
      });
      return [msg, ...existing];
    })(),
    auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: `CATEGORY_REQUEST_${params.decision}`,
        targetType: 'CATEGORY_REQUEST',
        targetId: req.id,
        summaryAr: `${params.decision === 'APPROVED' ? 'اعتماد' : 'رفض'} طلب تعديل الفئة (${req.requestType})`,
        summaryEn: `${params.decision} category change request (${req.requestType})`,
      },
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: undefined };
}

/**
 * Provider Reclassification Workflow (Founder Addendum §5):
 * Post-approval changes to providerType / activityType require workflow approval
 * + storefront photo evidence when moving to SHOP_STORE / TRADER_MERCHANT / HYBRID.
 */
export function submitReclassificationRequest(
  state: MarketplaceState,
  params: {
    providerId: string;
    initiatedBy: 'PROVIDER' | 'ADMIN';
    targetProviderType: ProviderType;
    targetActivityType: ActivityType;
    storefrontPhotoUrl?: string | null;
    reason: string;
    nowIso?: string;
  }
): EngineResult<{ requestId: string }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const provider = state.providers.find((p) => p.id === params.providerId);
  if (!provider) {
    return {
      ok: false,
      code: 'PROVIDER_NOT_FOUND',
      messageAr: 'مقدم الخدمة غير موجود.',
      messageEn: 'Provider not found.',
    };
  }

  const trimmedReason = params.reason.trim();
  if (trimmedReason.length < 3) {
    return {
      ok: false,
      code: 'REASON_REQUIRED',
      messageAr: 'يرجى كتابة سبب واضح لإعادة التصنيف.',
      messageEn: 'Please provide a clear reason for reclassification.',
    };
  }

  if (
    provider.providerType === params.targetProviderType &&
    provider.activityType === params.targetActivityType
  ) {
    return {
      ok: false,
      code: 'NO_CLASSIFICATION_CHANGE',
      messageAr: 'التصنيف المستهدف مطابق لتصنيف مقدم الخدمة الحالي بالفعل.',
      messageEn: 'Target classification matches the current provider classification.',
    };
  }

  const hasOpenReclass = state.reclassificationRequests.some(
    (r) =>
      r.providerId === provider.id &&
      (r.status === 'PENDING_REVIEW' || r.status === 'AWAITING_PROVIDER_CONFIRMATION')
  );
  if (hasOpenReclass) {
    return {
      ok: false,
      code: 'RECLASS_ALREADY_OPEN',
      messageAr: 'يوجد بالفعل طلب إعادة تصنيف مفتوح لهذا الحساب.',
      messageEn: 'An open reclassification request already exists for this provider.',
    };
  }

  const requiresStorefront = ['SHOP_STORE', 'TRADER_MERCHANT', 'HYBRID'].includes(
    params.targetProviderType
  );
  const photo = params.storefrontPhotoUrl?.trim() || provider.storefrontPhotoUrl;
  if (params.initiatedBy === 'PROVIDER' && requiresStorefront && !photo) {
    return {
      ok: false,
      code: 'STOREFRONT_PHOTO_REQUIRED',
      messageAr: 'يتطلب التحول إلى محل أو تاجر أو هجين إرفاق صورة واجهة المحل/النشاط.',
      messageEn: 'Storefront photo evidence is required for SHOP_STORE, TRADER_MERCHANT, or HYBRID classification.',
    };
  }

  const requestId = nextId('reclass');
  const initialStatus =
    params.initiatedBy === 'ADMIN' ? 'AWAITING_PROVIDER_CONFIRMATION' : 'PENDING_REVIEW';

  const nextState: MarketplaceState = {
    ...state,
    reclassificationRequests: [
      {
        id: requestId,
        providerId: provider.id,
        initiatedBy: params.initiatedBy,
        targetProviderType: params.targetProviderType,
        targetActivityType: params.targetActivityType,
        storefrontPhotoUrl: photo ?? null,
        status: initialStatus,
        reason: params.reason.trim(),
        adminNote: null,
        createdAt: nowIso,
        decidedAt: null,
      },
      ...state.reclassificationRequests,
    ],
    notifications: appendNotifications(
      state,
      [
        {
          userId: params.initiatedBy === 'ADMIN' ? provider.id : state.admin.id,
          type: 'RECLASSIFICATION_UPDATED',
          titleAr:
            params.initiatedBy === 'ADMIN'
              ? 'مطلوب تأكيد إعادة التصنيف من الإدارة'
              : 'طلب إعادة تصنيف مقدم خدمة جديد',
          titleEn:
            params.initiatedBy === 'ADMIN'
              ? 'Admin Reclassification Requires Your Confirmation'
              : 'New Provider Reclassification Request',
          bodyAr: `التصنيف المستهدف: ${params.targetProviderType} / ${params.targetActivityType}`,
          bodyEn: `Target classification: ${params.targetProviderType} / ${params.targetActivityType}`,
          referenceId: requestId,
        },
      ],
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: { requestId } };
}

export function decideReclassificationRequest(
  state: MarketplaceState,
  params: {
    requestId: string;
    actor: 'PROVIDER' | 'ADMIN';
    action: 'CONFIRM' | 'DECLINE' | 'APPROVE' | 'REJECT';
    note?: string;
    storefrontPhotoUrl?: string;
    nowIso?: string;
  }
): EngineResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const req = state.reclassificationRequests.find((r) => r.id === params.requestId);
  if (!req) {
    return {
      ok: false,
      code: 'REQUEST_NOT_FOUND',
      messageAr: 'طلب إعادة التصنيف غير موجود.',
      messageEn: 'Reclassification request not found.',
    };
  }

  if (params.actor === 'PROVIDER') {
    if (req.status !== 'AWAITING_PROVIDER_CONFIRMATION') {
      return {
        ok: false,
        code: 'INVALID_STATE',
        messageAr: 'هذا الطلب لا ينتظر تأكيد مقدم الخدمة.',
        messageEn: 'This request is not awaiting provider confirmation.',
      };
    }
    const nextStatus = params.action === 'CONFIRM' ? 'PENDING_REVIEW' : 'DECLINED';
    const nextState: MarketplaceState = {
      ...state,
      reclassificationRequests: state.reclassificationRequests.map((r) =>
        r.id === req.id
          ? {
              ...r,
              status: nextStatus,
              storefrontPhotoUrl: params.storefrontPhotoUrl?.trim() || r.storefrontPhotoUrl,
              decidedAt: nextStatus === 'DECLINED' ? nowIso : null,
            }
          : r
      ),
    };
    return { ok: true, state: nextState, data: undefined };
  }

  // ADMIN decision
  if (req.status !== 'PENDING_REVIEW') {
    return {
      ok: false,
      code: 'INVALID_STATE',
      messageAr: 'الطلب غير جاهز للقرار الإداري بعد.',
      messageEn: 'Request is not in PENDING_REVIEW state.',
    };
  }

  const nextStatus = params.action === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  const nextProviders =
    nextStatus === 'APPROVED'
      ? state.providers.map((p) =>
          p.id === req.providerId
            ? {
                ...p,
                providerType: req.targetProviderType,
                activityType: req.targetActivityType,
                storefrontPhotoUrl: req.storefrontPhotoUrl ?? p.storefrontPhotoUrl,
              }
            : p
        )
      : state.providers;

  const nextState: MarketplaceState = {
    ...state,
    providers: nextProviders,
    reclassificationRequests: state.reclassificationRequests.map((r) =>
      r.id === req.id
        ? { ...r, status: nextStatus, adminNote: (params.note ?? '').trim(), decidedAt: nowIso }
        : r
    ),
    adminMessages: (() => {
      const msgId = `admmsg_reclass_${req.id}`;
      const existing = state.adminMessages ?? [];
      if (existing.some((m) => m.id === msgId)) return existing;
      const msg = buildReclassificationAdminMessage({
        id: msgId,
        recipientUid: req.providerId,
        approved: nextStatus === 'APPROVED',
        targetProviderType: req.targetProviderType,
        targetActivityType: req.targetActivityType,
        adminNote: params.note ?? null,
        relatedEntityId: req.id,
        createdAt: nowIso,
      });
      return [msg, ...existing];
    })(),
    auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: `RECLASSIFICATION_${nextStatus}`,
        targetType: 'PROVIDER',
        targetId: req.providerId,
        summaryAr: `${nextStatus === 'APPROVED' ? 'اعتماد' : 'رفض'} إعادة تصنيف مقدم الخدمة إلى ${req.targetProviderType}`,
        summaryEn: `${nextStatus} provider reclassification to ${req.targetProviderType} (${req.targetActivityType})`,
      },
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: undefined };
}

/**
 * Account Control Plane (ACP v1.3.6):
 * Suspend / Reactivate Customer or Provider accounts independently from KYC.
 * Suspended users keep read-only access to status/history/wallet/chat, cannot create/publish/accept/chat.
 */
export function adminSetAccountStatus(
  state: MarketplaceState,
  params: {
    targetRole: 'CUSTOMER' | 'PROVIDER';
    userId: string;
    nextStatus: AccountStatus;
    visibleReason: string;
    internalNote: string;
    nowIso?: string;
  }
): EngineResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  if (params.targetRole !== 'CUSTOMER' && params.targetRole !== 'PROVIDER') {
    return {
      ok: false,
      code: 'INVALID_TARGET_ROLE',
      messageAr: 'نوع الحساب المستهدف يجب أن يكون CUSTOMER أو PROVIDER.',
      messageEn: 'targetRole must be CUSTOMER or PROVIDER.',
    };
  }
  if (params.nextStatus !== 'ACTIVE' && params.nextStatus !== 'SUSPENDED') {
    return {
      ok: false,
      code: 'INVALID_ACCOUNT_STATUS',
      messageAr: 'حالة الحساب يجب أن تكون ACTIVE أو SUSPENDED.',
      messageEn: 'nextStatus must be ACTIVE or SUSPENDED.',
    };
  }
  const visibleReason = params.visibleReason.trim();
  if (params.nextStatus === 'SUSPENDED' && visibleReason.length < 3) {
    return {
      ok: false,
      code: 'REASON_REQUIRED',
      messageAr: 'يرجى كتابة سبب تعليق ظاهر للمستخدم.',
      messageEn: 'A visible suspension reason is required.',
    };
  }

  let targetName = '';
  const nextCustomers =
    params.targetRole === 'CUSTOMER'
      ? state.customers.map((c) => {
          if (c.id !== params.userId) return c;
          targetName = c.fullNameEn;
          return {
            ...c,
            accountStatus: params.nextStatus,
            suspensionReasonVisible: params.nextStatus === 'SUSPENDED' ? visibleReason : null,
            suspensionNoteInternal:
              params.nextStatus === 'SUSPENDED' ? params.internalNote.trim() : null,
          };
        })
      : state.customers;

  const nextProviders =
    params.targetRole === 'PROVIDER'
      ? state.providers.map((p) => {
          if (p.id !== params.userId) return p;
          targetName = p.fullNameEn;
          return {
            ...p,
            accountStatus: params.nextStatus,
            isAvailable: params.nextStatus === 'SUSPENDED' ? false : p.isAvailable,
            suspensionReasonVisible: params.nextStatus === 'SUSPENDED' ? visibleReason : null,
            suspensionNoteInternal:
              params.nextStatus === 'SUSPENDED' ? params.internalNote.trim() : null,
          };
        })
      : state.providers;

  if (!targetName) {
    return {
      ok: false,
      code: 'USER_NOT_FOUND',
      messageAr: 'المستخدم غير موجود.',
      messageEn: 'User account not found.',
    };
  }

  const nextState: MarketplaceState = {
    ...state,
    customers: nextCustomers,
    providers: nextProviders,
    notifications: appendNotifications(
      state,
      [
        {
          userId: params.userId,
          type: params.nextStatus === 'SUSPENDED' ? 'ACCOUNT_SUSPENDED' : 'ACCOUNT_REACTIVATED',
          titleAr:
            params.nextStatus === 'SUSPENDED' ? 'تم تعليق الحساب مؤقتاً' : 'تمت إعادة تفعيل حسابك',
          titleEn:
            params.nextStatus === 'SUSPENDED' ? 'Account Suspended' : 'Account Reactivated',
          bodyAr:
            params.nextStatus === 'SUSPENDED'
              ? `السبب: ${visibleReason}. يمكنك الاطلاع على سجل المحفظة والمطابقات السابقة للقراءة فقط.`
              : 'تم رفع التعليق ويمكنك استئناف استخدام المنصة بشكل كامل.',
          bodyEn:
            params.nextStatus === 'SUSPENDED'
              ? `Reason: ${visibleReason}. You retain read-only access to wallet history and past matches.`
              : 'Your account is active again with full marketplace access.',
          referenceId: params.userId,
        },
      ],
      nowIso
    ),
    adminMessages: [
      buildAccountStatusAdminMessage({
        id: nextId('admmsg_acct'),
        recipientUid: params.userId,
        nextStatus: params.nextStatus,
        visibleReason: params.nextStatus === 'SUSPENDED' ? visibleReason : null,
        createdAt: nowIso,
      }),
      ...(state.adminMessages ?? []),
    ],
    auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: params.nextStatus === 'SUSPENDED' ? 'ACCOUNT_SUSPENDED' : 'ACCOUNT_REACTIVATED',
        targetType: params.targetRole,
        targetId: params.userId,
        summaryAr: `${params.nextStatus === 'SUSPENDED' ? 'تعليق' : 'تفعيل'} حساب ${targetName}`,
        summaryEn: `${params.nextStatus === 'SUSPENDED' ? 'Suspended' : 'Reactivated'} ${params.targetRole.toLowerCase()} account ${targetName}`,
      },
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: undefined };
}

/**
 * Admin Match Fee Configuration upsert (affects FUTURE published jobs only; existing snapshots remain immutable).
 */
export function adminUpsertFeeConfig(
  state: MarketplaceState,
  params: {
    side: FeeSide;
    scope: FeeResolverScope;
    categoryId: string | null;
    activityType: JobActivityType | null;
    amountEgp: number;
    nowIso?: string;
  }
): EngineResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  if (params.side !== 'CUSTOMER' && params.side !== 'PROVIDER') {
    return {
      ok: false,
      code: 'INVALID_FEE_SIDE',
      messageAr: 'يجب أن يكون الطرف CUSTOMER أو PROVIDER.',
      messageEn: 'side must be CUSTOMER or PROVIDER.',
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
      code: 'INVALID_FEE_SCOPE',
      messageAr: 'نطاق تسعير الرسوم غير صالح.',
      messageEn: 'Invalid fee resolver scope.',
    };
  }
  if (
    typeof params.amountEgp !== 'number' ||
    !Number.isFinite(params.amountEgp) ||
    params.amountEgp < 0 ||
    params.amountEgp > 10_000
  ) {
    return {
      ok: false,
      code: 'INVALID_FEE',
      messageAr: 'قيمة الرسوم يجب أن تكون رقماً صالحاً بين 0 و 10000 ج.م.',
      messageEn: 'Fee amount must be a finite number between 0 and 10,000 EGP.',
    };
  }

  const rounded = Math.round(params.amountEgp * 100) / 100;
  const existingIdx = state.feeConfigs.findIndex(
    (c) =>
      c.side === params.side &&
      c.scope === params.scope &&
      c.categoryId === params.categoryId &&
      c.activityType === params.activityType
  );

  const nextConfigs = [...state.feeConfigs];
  if (existingIdx >= 0) {
    nextConfigs[existingIdx] = {
      ...nextConfigs[existingIdx],
      amountEgp: rounded,
      updatedAt: nowIso,
    };
  } else {
    nextConfigs.push({
      id: nextId('fee'),
      side: params.side,
      scope: params.scope,
      categoryId: params.categoryId,
      activityType: params.activityType,
      amountEgp: rounded,
      updatedAt: nowIso,
    });
  }

  const nextSettings: PlatformSettings = {
    ...state.settings,
    ...(params.scope === 'GENERAL_DEFAULT' && params.side === 'CUSTOMER'
      ? { defaultCustomerFeeEgp: rounded }
      : {}),
    ...(params.scope === 'GENERAL_DEFAULT' && params.side === 'PROVIDER'
      ? { defaultProviderFeeEgp: rounded }
      : {}),
    ...(params.scope === 'ACTIVITY_DEFAULT' &&
    params.side === 'CUSTOMER' &&
    params.activityType === 'PRODUCTS_AND_GOODS'
      ? { defaultCommercialFeeEgp: rounded }
      : {}),
  };

  const nextState: MarketplaceState = {
    ...state,
    settings: nextSettings,
    feeConfigs: nextConfigs,
    auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: 'FEE_CONFIG_UPDATED',
        targetType: params.scope,
        targetId: params.categoryId ?? params.activityType ?? 'GENERAL',
        summaryAr: `تحديث رسوم ${params.side === 'CUSTOMER' ? 'العميل' : 'مقدم الخدمة'} (${params.scope}) إلى ${rounded} ج.م`,
        summaryEn: `Updated ${params.side} fee (${params.scope}) to ${rounded} EGP`,
      },
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: undefined };
}

export function adminDeleteFeeConfig(
  state: MarketplaceState,
  params: { feeId: string; nowIso?: string }
): EngineResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const target = state.feeConfigs.find((f) => f.id === params.feeId);
  if (!target) {
    return {
      ok: false,
      code: 'FEE_NOT_FOUND',
      messageAr: 'الاستثناء المطلوب غير موجود.',
      messageEn: 'Fee exception not found.',
    };
  }
  if (target.scope !== 'CATEGORY_OVERRIDE' && target.scope !== 'PARENT_OVERRIDE') {
    return {
      ok: false,
      code: 'CANNOT_DELETE_DEFAULT_FEE',
      messageAr: 'لا يمكن حذف السعر الافتراضي العام؛ يمكنك تعديله من قسم الأسعار الافتراضية.',
      messageEn: 'Global default fees cannot be deleted; edit them in Global Default Pricing.',
    };
  }
  const nextState: MarketplaceState = {
    ...state,
    feeConfigs: state.feeConfigs.filter((f) => f.id !== target.id),
    auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: 'FEE_EXCEPTION_DELETED',
        targetType: target.scope,
        targetId: target.categoryId ?? target.id,
        summaryAr: `حذف استثناء التسعير (${target.side}) للفئة ${target.categoryId ?? target.id}`,
        summaryEn: `Deleted fee exception (${target.side}) for ${target.categoryId ?? target.id}`,
      },
      nowIso
    ),
  };
  return { ok: true, state: nextState, data: undefined };
}

export function adminResetFeeExceptions(
  state: MarketplaceState,
  params: {
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
    defaultCommercialFeeEgp?: number;
    nowIso?: string;
  } = {}
): EngineResult<{ deletedCount: number }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const safeFee = (val: number | undefined, fallback: number) => {
    const n = typeof val === 'number' && Number.isFinite(val) ? val : fallback;
    return Math.max(0, Math.min(10_000, Math.round(n * 100) / 100));
  };
  const nextCust = safeFee(params.defaultCustomerFeeEgp, state.settings.defaultCustomerFeeEgp);
  const nextProv = safeFee(params.defaultProviderFeeEgp, state.settings.defaultProviderFeeEgp);
  const nextComm = safeFee(params.defaultCommercialFeeEgp, state.settings.defaultCommercialFeeEgp ?? 25);

  const deletedCount = state.feeConfigs.filter(
    (f) => f.scope === 'CATEGORY_OVERRIDE' || f.scope === 'PARENT_OVERRIDE'
  ).length;

  const baseDefaults = state.feeConfigs.filter(
    (f) => f.scope !== 'CATEGORY_OVERRIDE' && f.scope !== 'PARENT_OVERRIDE'
  );
  const upsertGlobalInList = (
    list: typeof baseDefaults,
    id: string,
    side: FeeSide,
    scope: 'GENERAL_DEFAULT' | 'ACTIVITY_DEFAULT',
    activityType: JobActivityType | null,
    amountEgp: number
  ) => {
    const idx = list.findIndex(
      (c) => c.side === side && c.scope === scope && c.activityType === activityType
    );
    if (idx >= 0) {
      list[idx] = { ...list[idx], amountEgp, updatedAt: nowIso };
    } else {
      list.push({
        id,
        side,
        scope,
        categoryId: null,
        activityType,
        amountEgp,
        updatedAt: nowIso,
      });
    }
  };
  upsertGlobalInList(baseDefaults, 'fee_gen_cust', 'CUSTOMER', 'GENERAL_DEFAULT', null, nextCust);
  upsertGlobalInList(baseDefaults, 'fee_gen_prov', 'PROVIDER', 'GENERAL_DEFAULT', null, nextProv);
  upsertGlobalInList(
    baseDefaults,
    'fee_act_goods_cust',
    'CUSTOMER',
    'ACTIVITY_DEFAULT',
    'PRODUCTS_AND_GOODS',
    nextComm
  );

  const nextState: MarketplaceState = {
    ...state,
    settings: {
      ...state.settings,
      defaultCustomerFeeEgp: nextCust,
      defaultProviderFeeEgp: nextProv,
      defaultCommercialFeeEgp: nextComm,
    },
    feeConfigs: baseDefaults,
    auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: 'FEE_EXCEPTIONS_RESET_ALL',
        targetType: 'SETTINGS',
        targetId: 'global',
        summaryAr: `تطبيق الأسعار الافتراضية (${nextCust} / ${nextProv} / ${nextComm} ج.م) وتصفير ${deletedCount} استثناء`,
        summaryEn: `Applied global defaults (${nextCust}/${nextProv}/${nextComm} EGP) and cleared ${deletedCount} exceptions`,
      },
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: { deletedCount } };
}

export function adminCreateCategory(
  state: MarketplaceState,
  params: {
    nameAr: string;
    nameEn?: string;
    parentId?: string | null;
    activityApplicability: ActivityType;
    openWindowMinutes?: number | null;
    noticeAr?: string | null;
    noticeEn?: string | null;
    isActive?: boolean;
    nowIso?: string;
  }
): EngineResult<{ category: ServiceCategory }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const nameAr = params.nameAr.trim().slice(0, 120);
  const nameEn = (params.nameEn ?? '').trim().slice(0, 120) || nameAr;
  if (nameAr.length < 2) {
    return {
      ok: false,
      code: 'INVALID_CATEGORY_NAME',
      messageAr: 'يرجى إدخال اسم واضح للتخصص (حرفان على الأقل).',
      messageEn: 'Category Arabic name must be at least 2 characters.',
    };
  }
  const noticeArCheck = normalizeCategoryNotice(params.noticeAr);
  if (!noticeArCheck.ok) {
    return {
      ok: false,
      code: noticeArCheck.code,
      messageAr: noticeArCheck.messageAr,
      messageEn: noticeArCheck.messageEn,
    };
  }
  const noticeEnCheck = normalizeCategoryNotice(params.noticeEn);
  if (!noticeEnCheck.ok) {
    return {
      ok: false,
      code: noticeEnCheck.code,
      messageAr: noticeEnCheck.messageAr,
      messageEn: noticeEnCheck.messageEn,
    };
  }
  const parentId = params.parentId && params.parentId.trim() ? params.parentId.trim() : null;
  if (parentId && !state.categories.some((c) => c.id === parentId)) {
    return {
      ok: false,
      code: 'INVALID_PARENT_CATEGORY',
      messageAr: 'الفئة الأم المختارة غير موجودة.',
      messageEn: 'Selected parent category does not exist.',
    };
  }
  const existingIds = new Set(state.categories.map((c) => c.id));
  const id = generateUniqueCategoryId(nameEn, nameAr, existingIds);
  const slug = slugifyCategoryName(nameEn, nameAr, id);
  const openWindowMinutes =
    typeof params.openWindowMinutes === 'number' && Number.isFinite(params.openWindowMinutes)
      ? Math.max(1, Math.min(state.settings.maxOpenWindowMinutes, Math.round(params.openWindowMinutes)))
      : null;

  const created: ServiceCategory = {
    id,
    slug,
    nameAr,
    nameEn,
    parentId,
    activityApplicability: params.activityApplicability,
    isActive: params.isActive ?? true,
    openWindowMinutes,
    noticeAr: noticeArCheck.value,
    noticeEn: noticeEnCheck.value,
  };

  const nextState: MarketplaceState = {
    ...state,
    categories: [...state.categories, created],
    auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: 'CATEGORY_CREATED',
        targetType: 'CATEGORY',
        targetId: id,
        summaryAr: `إنشاء تخصص جديد: ${nameAr} (${params.activityApplicability})`,
        summaryEn: `Created category ${nameEn} (${params.activityApplicability})`,
      },
      nowIso
    ),
  };
  return { ok: true, state: nextState, data: { category: created } };
}

export function adminUpdateCategoryConfig(
  state: MarketplaceState,
  params: {
    categoryId: string;
    nameAr?: string;
    nameEn?: string;
    parentId?: string | null;
    activityApplicability: ActivityType;
    openWindowMinutes: number | null;
    noticeAr?: string | null;
    noticeEn?: string | null;
    isActive: boolean;
    nowIso?: string;
  }
): EngineResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const cat = state.categories.find((c) => c.id === params.categoryId);
  if (!cat) {
    return {
      ok: false,
      code: 'CATEGORY_NOT_FOUND',
      messageAr: 'الفئة غير موجودة.',
      messageEn: 'Category not found.',
    };
  }

  let nextNoticeAr: string | null | undefined = cat.noticeAr ?? null;
  if (params.noticeAr !== undefined) {
    const checkAr = normalizeCategoryNotice(params.noticeAr);
    if (!checkAr.ok) {
      return {
        ok: false,
        code: checkAr.code,
        messageAr: checkAr.messageAr,
        messageEn: checkAr.messageEn,
      };
    }
    nextNoticeAr = checkAr.value;
  }
  let nextNoticeEn: string | null | undefined = cat.noticeEn ?? null;
  if (params.noticeEn !== undefined) {
    const checkEn = normalizeCategoryNotice(params.noticeEn);
    if (!checkEn.ok) {
      return {
        ok: false,
        code: checkEn.code,
        messageAr: checkEn.messageAr,
        messageEn: checkEn.messageEn,
      };
    }
    nextNoticeEn = checkEn.value;
  }

  const nextNameAr =
    typeof params.nameAr === 'string' && params.nameAr.trim().length >= 2
      ? params.nameAr.trim().slice(0, 120)
      : cat.nameAr;
  const nextNameEn =
    typeof params.nameEn === 'string' && params.nameEn.trim().length >= 1
      ? params.nameEn.trim().slice(0, 120)
      : cat.nameEn;
  let nextParentId: string | null = cat.parentId;
  if (params.parentId !== undefined) {
    const requestedParentId =
      typeof params.parentId === 'string' && params.parentId.trim()
        ? params.parentId.trim()
        : null;
    if (requestedParentId) {
      if (requestedParentId === cat.id) {
        return {
          ok: false,
          code: 'INVALID_PARENT_ID',
          messageAr: 'لا يمكن أن تكون الفئة أماً لنفسها.',
          messageEn: 'A category cannot be its own parent.',
        };
      }
      const parentExists = state.categories.some((c) => c.id === requestedParentId);
      if (!parentExists) {
        return {
          ok: false,
          code: 'PARENT_CATEGORY_NOT_FOUND',
          messageAr: 'الفئة الأم المختارة غير موجودة.',
          messageEn: 'Selected parent category was not found.',
        };
      }
      const parentLookup = new Map<string, string | null>(
        state.categories.map((c) => [c.id, c.parentId ?? null])
      );
      parentLookup.set(cat.id, requestedParentId);
      const visited = new Set<string>([cat.id]);
      let curr: string | null = requestedParentId;
      let steps = 0;
      while (curr && steps <= parentLookup.size + 2) {
        if (visited.has(curr)) {
          return {
            ok: false,
            code: 'CATEGORY_PARENT_CYCLE',
            messageAr: 'لا يمكن اختيار هذه الفئة الأم لأنها تؤدي إلى حلقة دائرية في التصنيفات.',
            messageEn: 'Setting this parent would create a category hierarchy cycle.',
          };
        }
        visited.add(curr);
        curr = parentLookup.get(curr) ?? null;
        steps += 1;
      }
      nextParentId = requestedParentId;
    } else {
      nextParentId = null;
    }
  }

  const clampedWindow =
    params.openWindowMinutes !== null
      ? Math.max(1, Math.min(state.settings.maxOpenWindowMinutes, Math.round(params.openWindowMinutes)))
      : null;

  const nextState: MarketplaceState = {
    ...state,
    categories: state.categories.map((c) =>
      c.id === cat.id
        ? {
            ...c,
            nameAr: nextNameAr,
            nameEn: nextNameEn,
            parentId: nextParentId,
            activityApplicability: params.activityApplicability,
            openWindowMinutes: clampedWindow,
            noticeAr: nextNoticeAr,
            noticeEn: nextNoticeEn,
            isActive: params.isActive,
          }
        : c
    ),
    auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: 'CATEGORY_CONFIG_UPDATED',
        targetType: 'CATEGORY',
        targetId: cat.id,
        summaryAr: `تحديث إعدادات فئة ${nextNameAr} (النشاط: ${params.activityApplicability})`,
        summaryEn: `Updated category ${nextNameEn} (activity: ${params.activityApplicability})`,
      },
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: undefined };
}

export function adminDeleteOrDeactivateCategory(
  state: MarketplaceState,
  params: {
    categoryId: string;
    mode: 'delete' | 'deactivate';
    nowIso?: string;
  }
): EngineResult<{ action: 'DELETED' | 'DEACTIVATED'; references: CategoryReferenceReport }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const cat = state.categories.find((c) => c.id === params.categoryId);
  if (!cat) {
    return {
      ok: false,
      code: 'CATEGORY_NOT_FOUND',
      messageAr: 'الفئة غير موجودة.',
      messageEn: 'Category not found.',
    };
  }

  const references = countCategoryReferencesInState(state, cat.id);
  const operationalBlockers = countOperationalCategoryBlockers(references);
  if (params.mode === 'delete' && operationalBlockers > 0) {
    return {
      ok: false,
      code: 'CATEGORY_HAS_REFERENCES',
      messageAr: `لا يمكن حذف هذا التخصص نهائياً لوجود ${operationalBlockers} ارتباط نشط أو تاريخي به؛ يمكنك إيقافه/أرشفته بدلاً من ذلك.`,
      messageEn: `Cannot permanently delete category because ${operationalBlockers} operational references exist; deactivate/archive it instead.`,
    };
  }

  if (params.mode === 'delete') {
    const cleanedFeeCount = state.feeConfigs.filter((f) => f.categoryId === cat.id).length;
    const nextState: MarketplaceState = {
      ...state,
      categories: state.categories.filter((c) => c.id !== cat.id),
      feeConfigs: state.feeConfigs.filter((f) => f.categoryId !== cat.id),
      auditLogs: appendAudit(
        state,
        {
          actorId: state.admin.id,
          actorName: state.admin.fullNameEn,
          action: 'CATEGORY_HARD_DELETED',
          targetType: 'CATEGORY',
          targetId: cat.id,
          summaryAr:
            cleanedFeeCount > 0
              ? `حذف التخصص نهائياً: ${cat.nameAr} مع تنظيف ${cleanedFeeCount} قاعدة رسوم مخصصة مرتبطة به`
              : `حذف التخصص نهائياً: ${cat.nameAr} (بدون أي ارتباطات)`,
          summaryEn:
            cleanedFeeCount > 0
              ? `Permanently deleted unreferenced category ${cat.nameEn} and cleaned ${cleanedFeeCount} orphaned fee rule(s)`
              : `Permanently deleted unreferenced category ${cat.nameEn}`,
        },
        nowIso
      ),
    };
    return { ok: true, state: nextState, data: { action: 'DELETED', references } };
  }

  const nextState: MarketplaceState = {
    ...state,
    categories: state.categories.map((c) => (c.id === cat.id ? { ...c, isActive: false } : c)),
    auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: 'CATEGORY_DEACTIVATED',
        targetType: 'CATEGORY',
        targetId: cat.id,
        summaryAr: `إيقاف وأرشفة التخصص: ${cat.nameAr}`,
        summaryEn: `Deactivated/archived category ${cat.nameEn}`,
      },
      nowIso
    ),
  };
  return { ok: true, state: nextState, data: { action: 'DEACTIVATED', references } };
}

export function adminReactivateCategory(
  state: MarketplaceState,
  params: { categoryId: string; nowIso?: string }
): EngineResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const cat = state.categories.find((c) => c.id === params.categoryId);
  if (!cat) {
    return {
      ok: false,
      code: 'CATEGORY_NOT_FOUND',
      messageAr: 'الفئة غير موجودة.',
      messageEn: 'Category not found.',
    };
  }
  const nextState: MarketplaceState = {
    ...state,
    categories: state.categories.map((c) => (c.id === cat.id ? { ...c, isActive: true } : c)),
    auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: 'CATEGORY_REACTIVATED',
        targetType: 'CATEGORY',
        targetId: cat.id,
        summaryAr: `إعادة تفعيل التخصص: ${cat.nameAr}`,
        summaryEn: `Reactivated category ${cat.nameEn}`,
      },
      nowIso
    ),
  };
  return { ok: true, state: nextState, data: undefined };
}

export function adminUpdateWalkingDeliverySettings(
  state: MarketplaceState,
  params: WalkingDeliverySettingsPatch & { nowIso?: string }
): EngineResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const current = state.walkingDeliverySettings ?? {
    ...DEFAULT_WALKING_DELIVERY_SETTINGS,
    quickFeeOptions: [...DEFAULT_WALKING_DELIVERY_SETTINGS.quickFeeOptions],
  };
  const validation = validateWalkingDeliverySettingsPatch(current, params);
  if (!validation.ok) {
    return {
      ok: false,
      code: validation.code,
      messageAr: validation.messageAr,
      messageEn: validation.messageEn,
    };
  }
  const nextSettings = {
    ...validation.next,
    updatedAt: nowIso,
    updatedBy: state.admin.id,
  };
  return {
    ok: true,
    state: {
      ...state,
      walkingDeliverySettings: nextSettings,
      auditLogs: appendAudit(
        state,
        {
          actorId: state.admin.id,
          actorName: state.admin.fullNameEn,
          action: 'ADMIN_UPDATE_WALKING_DELIVERY_SETTINGS',
          targetType: 'PLATFORM_SETTINGS',
          targetId: 'platform_settings/walking_delivery',
          summaryAr: `تحديث إعدادات توصيل المشي: مفعّل=${nextSettings.enabled} · أقصى مسافة=${nextSettings.maxRadiusMeters}م · رسوم المطابقة=${nextSettings.matchFee} ج.م · الانتهاء=${nextSettings.autoExpireMinutes}د`,
          summaryEn: `Updated Walking Delivery settings: enabled=${nextSettings.enabled}, maxRadius=${nextSettings.maxRadiusMeters}m, matchFee=${nextSettings.matchFee} EGP, autoExpire=${nextSettings.autoExpireMinutes}m`,
        },
        nowIso
      ),
    },
    data: undefined,
  };
}

export function adminUpdatePlatformSettings(
  state: MarketplaceState,
  params: Partial<PlatformSettings> & { nowIso?: string }
): EngineResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const safeNum = (val: number | undefined, fallback: number, min: number, max: number) => {
    const n = typeof val === 'number' && Number.isFinite(val) ? val : fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  };

  const maxOpenWindowMinutes = safeNum(
    params.maxOpenWindowMinutes,
    state.settings.maxOpenWindowMinutes,
    15,
    1440
  );
  const jobOpenWindowMinutes = safeNum(
    params.jobOpenWindowMinutes,
    state.settings.jobOpenWindowMinutes,
    1,
    maxOpenWindowMinutes
  );
  const communicationWindowHours = safeNum(
    params.communicationWindowHours,
    state.settings.communicationWindowHours,
    1,
    720
  );
  const minTopUpEgp = safeNum(params.minTopUpEgp, state.settings.minTopUpEgp, 1, 100_000);
  const chatRateLimitPerMinute = safeNum(
    params.chatRateLimitPerMinute,
    state.settings.chatRateLimitPerMinute,
    1,
    120
  );
  const broadcastFanoutLimit = safeNum(
    params.broadcastFanoutLimit,
    state.settings.broadcastFanoutLimit,
    1,
    500
  );
  const defaultCustomerFeeEgp = safeNum(
    params.defaultCustomerFeeEgp,
    state.settings.defaultCustomerFeeEgp,
    0,
    10_000
  );
  const defaultProviderFeeEgp = safeNum(
    params.defaultProviderFeeEgp,
    state.settings.defaultProviderFeeEgp,
    0,
    10_000
  );
  const defaultCommercialFeeEgp = safeNum(
    params.defaultCommercialFeeEgp,
    state.settings.defaultCommercialFeeEgp ?? 25,
    0,
    10_000
  );

  const nextSettings: PlatformSettings = {
    ...state.settings,
    ...params,
    maxOpenWindowMinutes,
    jobOpenWindowMinutes,
    communicationWindowHours,
    minTopUpEgp,
    chatRateLimitPerMinute,
    broadcastFanoutLimit,
    defaultCustomerFeeEgp,
    defaultProviderFeeEgp,
    defaultCommercialFeeEgp,
  };

  let nextFeeConfigs = [...state.feeConfigs];
  const syncDefaultFee = (
    id: string,
    side: FeeSide,
    scope: 'GENERAL_DEFAULT' | 'ACTIVITY_DEFAULT',
    activityType: JobActivityType | null,
    amountEgp: number
  ) => {
    const idx = nextFeeConfigs.findIndex(
      (f) => f.side === side && f.scope === scope && f.activityType === activityType
    );
    if (idx >= 0) {
      nextFeeConfigs[idx] = { ...nextFeeConfigs[idx], amountEgp, updatedAt: nowIso };
    } else {
      nextFeeConfigs.push({
        id,
        side,
        scope,
        categoryId: null,
        activityType,
        amountEgp,
        updatedAt: nowIso,
      });
    }
  };
  syncDefaultFee('fee_gen_cust', 'CUSTOMER', 'GENERAL_DEFAULT', null, defaultCustomerFeeEgp);
  syncDefaultFee('fee_gen_prov', 'PROVIDER', 'GENERAL_DEFAULT', null, defaultProviderFeeEgp);
  syncDefaultFee(
    'fee_act_goods_cust',
    'CUSTOMER',
    'ACTIVITY_DEFAULT',
    'PRODUCTS_AND_GOODS',
    defaultCommercialFeeEgp
  );

  const nextState: MarketplaceState = {
    ...state,
    settings: nextSettings,
    feeConfigs: nextFeeConfigs,
    auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: 'PLATFORM_SETTINGS_UPDATED',
        targetType: 'SETTINGS',
        targetId: 'global',
        summaryAr: `تحديث إعدادات المنصة (نافذة الطلب ${jobOpenWindowMinutes} دقيقة، نافذة التواصل ${nextSettings.communicationWindowHours} ساعة)`,
        summaryEn: `Updated platform settings (open window ${jobOpenWindowMinutes}m, comm window ${nextSettings.communicationWindowHours}h)`,
      },
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: undefined };
}

function validateFreeMatchGrantInput(params: {
  audience: PromotionAudience;
  quantity?: number;
  validFrom?: string;
  validTo?: string;
  validDays?: number;
  nowIso: string;
}):
  | {
      ok: true;
      roles: PromotionTargetRole[];
      quantity: number;
      validFromIso: string;
      validToIso: string;
    }
  | { ok: false; code: string; messageAr: string; messageEn: string } {
  if (params.audience !== 'CUSTOMER' && params.audience !== 'PROVIDER' && params.audience !== 'BOTH') {
    return {
      ok: false,
      code: 'INVALID_AUDIENCE',
      messageAr: 'نطاق الهدية يجب أن يكون العميل أو مقدم الخدمة أو كلاهما.',
      messageEn: 'Gift credit audience must be CUSTOMER, PROVIDER, or BOTH.',
    };
  }

  const quantity = params.quantity === undefined ? 1 : Math.round(Number(params.quantity));
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
    return {
      ok: false,
      code: 'INVALID_QUANTITY',
      messageAr: 'الكمية يجب أن تكون رقماً صحيحاً بين 1 و 20.',
      messageEn: 'Quantity must be an integer between 1 and 20.',
    };
  }

  const nowMs = Date.parse(params.nowIso);
  const validFromIso = (params.validFrom ?? params.nowIso).trim();
  const validFromMs = Date.parse(validFromIso);
  if (!Number.isFinite(validFromMs)) {
    return {
      ok: false,
      code: 'INVALID_VALIDITY_WINDOW',
      messageAr: 'تاريخ بداية الصلاحية غير صالح.',
      messageEn: 'Invalid validFrom date.',
    };
  }

  let validToIso = (params.validTo ?? '').trim();
  if (!validToIso && typeof params.validDays === 'number' && Number.isFinite(params.validDays)) {
    const days = Math.round(params.validDays);
    if (days >= 1 && days <= 365) {
      validToIso = new Date(validFromMs + days * 86_400_000).toISOString();
    }
  }
  const validToMs = Date.parse(validToIso);
  if (!Number.isFinite(validToMs) || validFromMs >= validToMs || validToMs <= nowMs) {
    return {
      ok: false,
      code: 'INVALID_VALIDITY_WINDOW',
      messageAr: 'تاريخ انتهاء الصلاحية يجب أن يكون لاحقاً لتاريخ البداية وللوقت الحالي.',
      messageEn: 'validTo must be strictly later than validFrom and in the future.',
    };
  }

  if (validToMs - validFromMs > 366 * 86_400_000) {
    return {
      ok: false,
      code: 'INVALID_VALIDITY_WINDOW',
      messageAr: 'المدة القصوى للهدية المؤقتة هي 365 يوماً.',
      messageEn: 'Maximum gift credit duration is 365 days.',
    };
  }

  const roles: PromotionTargetRole[] =
    params.audience === 'BOTH' ? ['CUSTOMER', 'PROVIDER'] : [params.audience];

  return {
    ok: true,
    roles,
    quantity,
    validFromIso: new Date(validFromMs).toISOString(),
    validToIso: new Date(validToMs).toISOString(),
  };
}

export function adminGrantPromotionCredit(
  state: MarketplaceState,
  params: {
    userId: string;
    audience?: PromotionAudience;
    targetRole?: PromotionTargetRole;
    quantity?: number;
    validFrom?: string;
    validTo?: string;
    validDays?: number;
    note?: string;
    titleAr?: string;
    titleEn?: string;
    nowIso?: string;
  }
): EngineResult<{ creditId: string; creditIds: string[]; grantedCount: number }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const audience: PromotionAudience =
    params.audience ?? (params.targetRole === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER');

  const validation = validateFreeMatchGrantInput({
    audience,
    quantity: params.quantity,
    validFrom: params.validFrom,
    validTo: params.validTo,
    validDays: params.validDays,
    nowIso,
  });
  if (!validation.ok) return validation;

  const customer = state.customers.find((c) => c.id === params.userId);
  const provider = state.providers.find((p) => p.id === params.userId);
  if (!customer && !provider) {
    return {
      ok: false,
      code: 'USER_NOT_FOUND',
      messageAr: 'المستخدم المستهدف غير موجود.',
      messageEn: 'Target user not found.',
    };
  }

  const recipientNameAr = customer?.fullNameAr ?? provider!.fullNameAr;
  const recipientNameEn = customer?.fullNameEn ?? provider!.fullNameEn;
  const cleanNote = (params.note ?? '').trim().slice(0, 300) || null;
  const grantGroupId = nextId('grp');

  const createdCredits: PromotionCredit[] = [];
  for (const role of validation.roles) {
    const defaultTitleAr =
      role === 'CUSTOMER'
        ? 'هدية طلب مجاني مؤقت (للعميل)'
        : 'هدية استقبال طلب مجاني مؤقت (لمقدم الخدمة)';
    const defaultTitleEn =
      role === 'CUSTOMER'
        ? 'Temporary Free-Match Customer Gift'
        : 'Temporary Free-Match Provider Gift';

    for (let i = 0; i < validation.quantity; i += 1) {
      createdCredits.push({
        id: nextId('promo'),
        userId: params.userId,
        titleAr: (params.titleAr ?? '').trim() || defaultTitleAr,
        titleEn: (params.titleEn ?? '').trim() || defaultTitleEn,
        note: cleanNote,
        grantGroupId,
        targetRole: role,
        discountType: 'FREE_MATCH',
        status: 'ACTIVE',
        validFrom: validation.validFromIso,
        expiresAt: validation.validToIso,
        usedAt: null,
        matchId: null,
        createdAt: nowIso,
      });
    }
  }

  const endDateStr = validation.validToIso.slice(0, 10);
  const primaryId = createdCredits[0].id;
  const countLabelAr =
    validation.quantity === 1 ? 'طلب واحد مجاناً' : `${validation.quantity} طلبات مجاناً`;
  const countLabelEn =
    validation.quantity === 1 ? '1 free match' : `${validation.quantity} free matches`;

  const nextState: MarketplaceState = {
    ...state,
    promotionCredits: [...createdCredits, ...state.promotionCredits],
    notifications: appendNotifications(
      state,
      [
        {
          userId: params.userId,
          type: 'PROMOTION_GRANTED',
          titleAr: '🎁 هدية لك! تم تفعيل مطابقة مجانية مؤقتة',
          titleEn: '🎁 Gift for you! Temporary free-match credit added',
          bodyAr: `لديك ${countLabelAr} حتى ${endDateStr}.`,
          bodyEn: `You have ${countLabelEn} valid until ${endDateStr}.`,
          referenceId: primaryId,
        },
      ],
      nowIso
    ),
    auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: 'PROMOTION_GRANTED',
        targetType: 'PROMOTION',
        targetId: grantGroupId,
        summaryAr: `منح ${createdCredits.length} رصيد مطابقة مجانية مؤقتة (${audience}) إلى ${recipientNameAr}`,
        summaryEn: `Granted ${createdCredits.length} temporary free-match credit(s) (${audience}) to ${recipientNameEn}`,
      },
      nowIso
    ),
  };

  return {
    ok: true,
    state: nextState,
    data: {
      creditId: primaryId,
      creditIds: createdCredits.map((c) => c.id),
      grantedCount: createdCredits.length,
    },
  };
}

export function adminToggleReviewVisibility(
  state: MarketplaceState,
  params: { reviewId: string; hide: boolean; note: string; nowIso?: string }
): EngineResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const target = state.reviews.find((r) => r.id === params.reviewId);
  if (!target) {
    return {
      ok: false,
      code: 'REVIEW_NOT_FOUND',
      messageAr: 'التقييم غير موجود.',
      messageEn: 'Review not found.',
    };
  }

  const nextReviews = state.reviews.map((r) =>
    r.id === target.id
      ? { ...r, isHidden: params.hide, moderationNote: params.note.trim() || null }
      : r
  );

  let ratingSum = 0;
  let visibleCount = 0;
  for (let i = 0; i < nextReviews.length; i += 1) {
    const r = nextReviews[i];
    if (r.providerId === target.providerId && !r.isHidden) {
      ratingSum += r.rating;
      visibleCount += 1;
    }
  }
  const avg = visibleCount > 0 ? Math.round((ratingSum / visibleCount) * 10) / 10 : 0;

  const nextState: MarketplaceState = {
    ...state,
    reviews: nextReviews,
    providers: state.providers.map((p) =>
      p.id === target.providerId
        ? { ...p, ratingAverage: avg, ratingCount: visibleCount }
        : p
    ),
    auditLogs: appendAudit(
      state,
      {
        actorId: state.admin.id,
        actorName: state.admin.fullNameEn,
        action: params.hide ? 'REVIEW_HIDDEN' : 'REVIEW_RESTORED',
        targetType: 'REVIEW',
        targetId: target.id,
        summaryAr: `${params.hide ? 'إخفاء' : 'إظهار'} التقييم ${target.id}`,
        summaryEn: `${params.hide ? 'Hidden' : 'Restored'} review ${target.id}`,
      },
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: undefined };
}

export function markAdminMessageReadInState(
  state: MarketplaceState,
  params: { uid: string; messageId: string; nowIso?: string }
): EngineResult<{ message: AdminMessageRecord }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const list = state.adminMessages ?? [];
  const target = list.find((m) => m.id === params.messageId);
  if (!target) {
    return {
      ok: false,
      code: 'ADMIN_MESSAGE_NOT_FOUND',
      messageAr: 'الرسالة الإدارية غير موجودة.',
      messageEn: 'Admin message not found.',
    };
  }
  if (target.recipientUid !== params.uid) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      messageAr: 'لا تملك صلاحية قراءة هذه الرسالة.',
      messageEn: 'You do not have permission to access this admin message.',
    };
  }
  const updated: AdminMessageRecord = target.readAt ? target : { ...target, readAt: nowIso };
  const nextState: MarketplaceState = {
    ...state,
    adminMessages: list.map((m) => (m.id === updated.id ? updated : m)),
  };
  return { ok: true, state: nextState, data: { message: updated } };
}

export function markAllAdminMessagesReadInState(
  state: MarketplaceState,
  params: { uid: string; nowIso?: string }
): EngineResult<{ updatedCount: number }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const list = state.adminMessages ?? [];
  let updatedCount = 0;
  const nextMessages = list.map((m) => {
    if (m.recipientUid === params.uid && !m.readAt) {
      updatedCount += 1;
      return { ...m, readAt: nowIso };
    }
    return m;
  });
  return {
    ok: true,
    state: { ...state, adminMessages: nextMessages },
    data: { updatedCount },
  };
}

export function submitComplaintInState(
  state: MarketplaceState,
  params: {
    uid: string;
    userRoleContext: ComplaintUserRoleContext;
    category: ComplaintCategory;
    relatedJobId?: string | null;
    subject: string;
    message: string;
    nowIso?: string;
  }
): EngineResult<{ complaint: ComplaintRecord }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  if (!COMPLAINT_CATEGORIES.includes(params.category)) {
    return {
      ok: false,
      code: 'INVALID_COMPLAINT_CATEGORY',
      messageAr: 'تصنيف الشكوى غير صالح.',
      messageEn: 'Invalid complaint category.',
    };
  }

  const subject = params.subject.trim();
  if (subject.length < COMPLAINT_SUBJECT_MIN || subject.length > COMPLAINT_SUBJECT_MAX) {
    return {
      ok: false,
      code: 'INVALID_COMPLAINT_SUBJECT',
      messageAr: `يجب أن يتراوح عنوان الشكوى بين ${COMPLAINT_SUBJECT_MIN} و${COMPLAINT_SUBJECT_MAX} حرفاً.`,
      messageEn: `Subject must be between ${COMPLAINT_SUBJECT_MIN} and ${COMPLAINT_SUBJECT_MAX} characters.`,
    };
  }

  const message = params.message.trim();
  if (message.length < COMPLAINT_MESSAGE_MIN || message.length > COMPLAINT_MESSAGE_MAX) {
    return {
      ok: false,
      code: 'INVALID_COMPLAINT_MESSAGE',
      messageAr: `يجب أن تتراوح تفاصيل الشكوى بين ${COMPLAINT_MESSAGE_MIN} و${COMPLAINT_MESSAGE_MAX} حرفاً.`,
      messageEn: `Details must be between ${COMPLAINT_MESSAGE_MIN} and ${COMPLAINT_MESSAGE_MAX} characters.`,
    };
  }

  const customer = state.customers.find((c) => c.id === params.uid);
  const provider = state.providers.find((p) => p.id === params.uid);
  const userName =
    params.userRoleContext === 'PROVIDER'
      ? provider?.fullNameAr || provider?.fullNameEn || customer?.fullNameAr || 'مستخدم'
      : customer?.fullNameAr || customer?.fullNameEn || provider?.fullNameAr || 'مستخدم';
  const userPhone =
    params.userRoleContext === 'PROVIDER'
      ? provider?.phone || customer?.phone || ''
      : customer?.phone || provider?.phone || '';

  if (!customer && !provider) {
    return {
      ok: false,
      code: 'USER_NOT_FOUND',
      messageAr: 'الحساب غير موجود.',
      messageEn: 'User account not found.',
    };
  }

  const todayKey = getUtcDayString(nowIso);
  const existingComplaints = state.complaints ?? [];
  const todaysCount = existingComplaints.filter(
    (c) => c.uid === params.uid && getUtcDayString(c.createdAt) === todayKey
  ).length;
  if (todaysCount >= MAX_COMPLAINTS_PER_DAY) {
    return {
      ok: false,
      code: 'COMPLAINT_DAILY_LIMIT_REACHED',
      messageAr: `تم بلوغ الحد الأقصى للشكاوى اليومي (${MAX_COMPLAINTS_PER_DAY} شكاوى يومياً).`,
      messageEn: `Daily complaint submission limit reached (${MAX_COMPLAINTS_PER_DAY} per UTC day).`,
    };
  }

  const trimmedJobId = params.relatedJobId ? params.relatedJobId.trim() : '';
  let relatedJobId: string | null = null;
  let relatedJobSummary: string | null = null;
  if (trimmedJobId) {
    const job = state.jobs.find((j) => j.id === trimmedJobId);
    if (!job) {
      return {
        ok: false,
        code: 'JOB_NOT_FOUND',
        messageAr: 'الطلب المرتبط غير موجود.',
        messageEn: 'Related job not found.',
      };
    }
    const ownsJob =
      job.customerId === params.uid ||
      state.matches.some(
        (m) => m.jobId === job.id && (m.providerId === params.uid || m.customerId === params.uid)
      );
    if (!ownsJob) {
      return {
        ok: false,
        code: 'FORBIDDEN_JOB_ACCESS',
        messageAr: 'لا يمكنك ربط الشكوى بطلب لا يخص حسابك.',
        messageEn: 'You can only link complaints to jobs belonging to your account.',
      };
    }
    const cat = state.categories.find((c) => c.id === job.craftId);
    relatedJobId = job.id;
    relatedJobSummary = formatRelatedJobSummary({
      title: job.title,
      categoryNameAr: cat?.nameAr ?? null,
      categoryNameEn: cat?.nameEn ?? null,
      craftId: job.craftId,
    });
  }

  const complaint: ComplaintRecord = {
    id: nextId('cmp'),
    uid: params.uid,
    userRoleContext: params.userRoleContext,
    userName,
    userPhone,
    category: params.category,
    relatedJobId,
    relatedJobSummary,
    subject,
    message,
    status: 'OPEN',
    adminReply: null,
    repliedByAdminUid: null,
    repliedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  return {
    ok: true,
    state: {
      ...state,
      complaints: [complaint, ...existingComplaints],
    },
    data: { complaint },
  };
}

export function replyComplaintInState(
  state: MarketplaceState,
  params: {
    complaintId: string;
    adminUid: string;
    adminName?: string;
    reply?: string | null;
    status?: Exclude<ComplaintStatus, 'OPEN'>;
    nowIso?: string;
  }
): EngineResult<{ complaint: ComplaintRecord; createdAdminMessage: AdminMessageRecord | null }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const existingComplaints = state.complaints ?? [];
  const complaint = existingComplaints.find((c) => c.id === params.complaintId);
  if (!complaint) {
    return {
      ok: false,
      code: 'COMPLAINT_NOT_FOUND',
      messageAr: 'الشكوى غير موجودة.',
      messageEn: 'Complaint not found.',
    };
  }

  const nextStatus: Exclude<ComplaintStatus, 'OPEN'> = params.status ?? 'REPLIED';
  const trimmedReply = (params.reply ?? '').trim();

  if (trimmedReply.length > ADMIN_REPLY_MAX) {
    return {
      ok: false,
      code: 'REPLY_TOO_LONG',
      messageAr: `الرد الإداري طويل جداً (الحد الأقصى ${ADMIN_REPLY_MAX} حرفاً).`,
      messageEn: `Admin reply exceeds ${ADMIN_REPLY_MAX} characters.`,
    };
  }

  const hasExistingReply = Boolean((complaint.adminReply ?? '').trim());
  if ((nextStatus === 'REPLIED' || !hasExistingReply) && trimmedReply.length < ADMIN_REPLY_MIN) {
    return {
      ok: false,
      code: 'REPLY_REQUIRED',
      messageAr: 'يرجى كتابة رد واضح للشكوى قبل الإرسال.',
      messageEn: 'Please provide a clear admin reply before submitting.',
    };
  }

  const isClosingWithoutNewReply =
    nextStatus === 'CLOSED' && trimmedReply.length === 0 && hasExistingReply;
  const effectiveReply = isClosingWithoutNewReply ? complaint.adminReply : trimmedReply;
  const replyChanged =
    trimmedReply.length >= ADMIN_REPLY_MIN && trimmedReply !== (complaint.adminReply ?? '').trim();

  const updatedComplaint: ComplaintRecord = {
    ...complaint,
    status: nextStatus,
    adminReply: effectiveReply ?? null,
    repliedByAdminUid: replyChanged ? params.adminUid : complaint.repliedByAdminUid ?? params.adminUid,
    repliedAt: replyChanged ? nowIso : complaint.repliedAt ?? nowIso,
    updatedAt: nowIso,
  };

  let createdAdminMessage: AdminMessageRecord | null = null;
  const nextAdminMessages = [...(state.adminMessages ?? [])];
  if (replyChanged && effectiveReply) {
    createdAdminMessage = buildComplaintReplyAdminMessage({
      id: nextId('admmsg_cmp'),
      recipientUid: complaint.uid,
      complaintId: complaint.id,
      complaintSubject: complaint.subject,
      complaintCategory: complaint.category,
      reply: effectiveReply,
      createdAt: nowIso,
    });
    nextAdminMessages.unshift(createdAdminMessage);
  }

  return {
    ok: true,
    state: {
      ...state,
      complaints: existingComplaints.map((c) => (c.id === updatedComplaint.id ? updatedComplaint : c)),
      adminMessages: nextAdminMessages,
      auditLogs: appendAudit(
        state,
        {
          actorId: params.adminUid,
          actorName: params.adminName || state.admin.fullNameEn || 'Admin',
          action: nextStatus === 'CLOSED' ? 'COMPLAINT_CLOSED' : 'COMPLAINT_REPLIED',
          targetType: 'COMPLAINT',
          targetId: complaint.id,
          summaryAr: `${nextStatus === 'CLOSED' ? 'إغلاق الشكوى' : 'الرد على الشكوى'}: ${complaint.subject}`,
          summaryEn: `${nextStatus === 'CLOSED' ? 'Closed' : 'Replied to'} complaint: ${complaint.subject}`,
        },
        nowIso
      ),
    },
    data: { complaint: updatedComplaint, createdAdminMessage },
  };
}
