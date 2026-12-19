import type { Locale } from './types.ts';

/**
 * Dedicated, permanent category ID for «شراء وتوصيل الطلبات سيراً على الأقدام»
 * (Walking Delivery — everyday purchases from nearby shops on foot).
 */
export const WALKING_DELIVERY_CATEGORY_ID = 'cat_nearby_delivery' as const;

/**
 * Dedicated Firestore document path for Walking Delivery operational settings.
 * Protected by firestore.rules: signed-in read-only, writes strictly server-only via Admin SDK.
 */
export const WALKING_DELIVERY_SETTINGS_DOC_PATH = 'platform_settings/walking_delivery' as const;

/**
 * Mandatory single-click approximate purchase cash tiers for Walking Delivery requests.
 * Strictly restricted to these 4 values — no free-text or parcel-only mode.
 */
export type PurchaseCashTier =
  | 'UNDER_100'
  | '100_TO_250'
  | '250_TO_500'
  | 'OVER_500';

export interface PurchaseCashTierOption {
  id: PurchaseCashTier;
  labelAr: string;
  labelEn: string;
}

export const PURCHASE_CASH_TIERS: readonly PurchaseCashTierOption[] = [
  { id: 'UNDER_100', labelAr: 'أقل من 100 ج.م', labelEn: 'Under 100 EGP' },
  { id: '100_TO_250', labelAr: '100 – 250 ج.م', labelEn: '100 – 250 EGP' },
  { id: '250_TO_500', labelAr: '250 – 500 ج.م', labelEn: '250 – 500 EGP' },
  { id: 'OVER_500', labelAr: 'أكتر من 500 ج.م', labelEn: 'Over 500 EGP' },
] as const;

const PURCHASE_CASH_TIER_SET = new Set<string>(PURCHASE_CASH_TIERS.map((t) => t.id));

export interface WalkingDeliverySettings {
  /** Master Toggle: when false, hides Walking Delivery from new jobs/filters/provider onboarding while existing active/matched jobs continue normally */
  enabled: boolean;
  /** Maximum allowed walking distance in meters (default: 1500m) */
  maxRadiusMeters: number;
  /** Independent match fee (EGP) exclusively for Walking Delivery requests (default: 5 EGP) */
  matchFee: number;
  /** Quick-select suggested delivery fee chips shown to customers (default: [15, 20, 25, 30]) */
  quickFeeOptions: number[];
  /** Minimum accepted suggested delivery fee in EGP to prevent zero/fake values (default: 10 EGP) */
  minDeliveryFee: number;
  /** Auto-expiry open window in minutes for unmatched Walking Delivery jobs (default: 45 min) */
  autoExpireMinutes: number;
  updatedAt?: string;
  updatedBy?: string;
}

export const DEFAULT_WALKING_DELIVERY_SETTINGS: Readonly<WalkingDeliverySettings> = Object.freeze({
  enabled: true,
  maxRadiusMeters: 1500,
  matchFee: 5,
  quickFeeOptions: [15, 20, 25, 30],
  minDeliveryFee: 10,
  autoExpireMinutes: 45,
});

export const WALKING_DELIVERY_LIMITS = Object.freeze({
  minRadiusMeters: 300,
  maxRadiusMeters: 5000,
  minMatchFeeEgp: 0,
  maxMatchFeeEgp: 1000,
  minDeliveryFeeFloorEgp: 1,
  maxDeliveryFeeEgp: 5000,
  minQuickFeeOptions: 1,
  maxQuickFeeOptions: 8,
  minAutoExpireMinutes: 5,
  maxAutoExpireMinutes: 240,
});

export const WALKING_DELIVERY_GPS_LIMITS = Object.freeze({
  /** Maximum accepted age of a live GPS fix during Walking Delivery acceptance (2 minutes) */
  maxAgeMs: 120_000,
  /** Maximum accepted future clock skew for a live GPS fix timestamp (30 seconds) */
  maxFutureSkewMs: 30_000,
});

export const WALKING_DELIVERY_COPY = Object.freeze({
  scopeNoticeAr:
    'الخدمة لشراء المشتريات اليومية من المحلات القريبة فقط، ولا تشمل نقل الطرود أو الأمانات الشخصية.',
  scopeNoticeEn:
    'This service is strictly for purchasing and delivering everyday items from nearby shops on foot, and does not include personal parcels, sealed packages, or valuables.',
  feeAdvisoryAr:
    'أجر المشوار استرشادي ويُتفق عليه مباشرة بين العميل والمندوب دون تسعير إلزامي من المنصة.',
  feeAdvisoryEn:
    'The suggested delivery fee is advisory only and agreed directly between customer and courier with no mandatory platform pricing.',
  cashOnDeliveryReminderAr: 'ثمن المشتريات يُدفع عند الاستلام (غير شامل أجر المشوار).',
  cashOnDeliveryReminderEn: 'Item purchase cost is paid on delivery (separate from the delivery fee).',
  invoiceTipTitleAr: 'اختياري لكن يُنصح به',
  invoiceTipTitleEn: 'Optional but Recommended',
  invoiceTipBodyAr:
    'يُفضّل شراء الطلبات من محل يُصدر فاتورة أو إيصال وتسليمها للعميل عند الاستلام، لضمان الثقة وتفادي أي اختلاف حول الأسعار.',
  invoiceTipBodyEn:
    'We recommend purchasing items from a shop that issues a receipt or invoice and handing it to the customer upon delivery to build trust and avoid any price misunderstandings.',
  outsideRadiusAr: 'الطلب خارج نطاق المشي المسموح حالياً',
  outsideRadiusEn: 'This request is currently outside the allowed walking delivery radius.',
  disabledAr: 'خدمة شراء وتوصيل الطلبات سيراً على الأقدام متوقفة حالياً من إعدادات الإدارة.',
  disabledEn: 'Walking Delivery is currently paused in platform settings.',
  locationRequiredAr:
    'يلزم تفعيل وتحديد موقعك الفعلي (GPS) لنشر طلب توصيل مشي حتى نتمكن من ربطك بأقرب مندوب بدقة.',
  locationRequiredEn:
    'Live GPS location is required to publish a Walking Delivery request so we can match you accurately with nearby couriers.',
  liveGpsRequiredAr:
    'يلزم مشاركة موقعك اللحظي (GPS) لقبول طلبات توصيل المشي والتحقق من قربك الفعلي من الطلب.',
  liveGpsRequiredEn:
    'A live GPS location fix is required to accept Walking Delivery requests and verify your current proximity.',
  gpsStaleAr:
    'بيانات موقعك اللحظي (GPS) قديمة أو غير صالحة. يرجى تحديث موقعك الحالي والمحاولة مرة أخرى.',
  gpsStaleEn:
    'Your live GPS location fix is stale or invalid. Please refresh your current location and try again.',
});

export function isWalkingDeliveryCategory(craftId: string | null | undefined): boolean {
  return typeof craftId === 'string' && craftId.trim() === WALKING_DELIVERY_CATEGORY_ID;
}

export function isValidPurchaseCashTier(value: unknown): value is PurchaseCashTier {
  return typeof value === 'string' && PURCHASE_CASH_TIER_SET.has(value);
}

export function formatPurchaseCashTier(tier: PurchaseCashTier, locale: Locale): string {
  const found = PURCHASE_CASH_TIERS.find((t) => t.id === tier);
  if (!found) return tier;
  return locale === 'ar' ? found.labelAr : found.labelEn;
}

function roundMoney2(n: number): number {
  return Math.round(n * 100) / 100;
}

function isStrictFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function buildSafeFallbackQuickFees(minDeliveryFee: number): number[] {
  const fromDefaults = DEFAULT_WALKING_DELIVERY_SETTINGS.quickFeeOptions.filter(
    (n) => n >= minDeliveryFee && n <= WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp
  );
  if (fromDefaults.length > 0) {
    return fromDefaults;
  }
  const candidates = [
    roundMoney2(minDeliveryFee),
    roundMoney2(Math.min(WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp, minDeliveryFee + 5)),
    roundMoney2(Math.min(WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp, minDeliveryFee + 10)),
  ];
  return Array.from(new Set(candidates)).sort((a, b) => a - b);
}

/**
 * Safely normalizes a raw Firestore/JSON payload into a complete WalkingDeliverySettings object
 * with validated bounds and safe defaults.
 * - Cold start (`raw === null || raw === undefined`): silently returns defaults.
 * - Corrupted / invalid present field(s): logs a structured warning and falls back ONLY that
 *   field to its safe default while preserving all other valid fields.
 * - Strictly rejects JS numeric coercion (`Number(null) === 0`, `Number("") === 0`, booleans, etc.).
 */
export function normalizeWalkingDeliverySettings(
  raw: Record<string, unknown> | null | undefined
): WalkingDeliverySettings {
  if (raw === null || raw === undefined) {
    return {
      ...DEFAULT_WALKING_DELIVERY_SETTINGS,
      quickFeeOptions: [...DEFAULT_WALKING_DELIVERY_SETTINGS.quickFeeOptions],
    };
  }
  const data = raw;
  const warnCorrupt = (field: string, value: unknown) => {
    console.warn(
      `[WalkingDeliverySettings] Corrupted or out-of-range "${field}" value encountered; falling back to default.`,
      { field, receivedType: typeof value, value }
    );
  };

  let enabled = DEFAULT_WALKING_DELIVERY_SETTINGS.enabled;
  if (data.enabled !== undefined) {
    if (typeof data.enabled === 'boolean') {
      enabled = data.enabled;
    } else {
      warnCorrupt('enabled', data.enabled);
    }
  }

  let maxRadiusMeters = DEFAULT_WALKING_DELIVERY_SETTINGS.maxRadiusMeters;
  if (data.maxRadiusMeters !== undefined) {
    if (
      isStrictFiniteNumber(data.maxRadiusMeters) &&
      data.maxRadiusMeters >= WALKING_DELIVERY_LIMITS.minRadiusMeters &&
      data.maxRadiusMeters <= WALKING_DELIVERY_LIMITS.maxRadiusMeters
    ) {
      maxRadiusMeters = Math.round(data.maxRadiusMeters);
    } else {
      warnCorrupt('maxRadiusMeters', data.maxRadiusMeters);
    }
  }

  let matchFee = DEFAULT_WALKING_DELIVERY_SETTINGS.matchFee;
  if (data.matchFee !== undefined) {
    if (
      isStrictFiniteNumber(data.matchFee) &&
      data.matchFee >= WALKING_DELIVERY_LIMITS.minMatchFeeEgp &&
      data.matchFee <= WALKING_DELIVERY_LIMITS.maxMatchFeeEgp
    ) {
      matchFee = roundMoney2(data.matchFee);
    } else {
      warnCorrupt('matchFee', data.matchFee);
    }
  }

  let minDeliveryFee = DEFAULT_WALKING_DELIVERY_SETTINGS.minDeliveryFee;
  if (data.minDeliveryFee !== undefined) {
    if (
      isStrictFiniteNumber(data.minDeliveryFee) &&
      data.minDeliveryFee >= WALKING_DELIVERY_LIMITS.minDeliveryFeeFloorEgp &&
      data.minDeliveryFee <= WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp
    ) {
      minDeliveryFee = roundMoney2(data.minDeliveryFee);
    } else {
      warnCorrupt('minDeliveryFee', data.minDeliveryFee);
    }
  }

  let autoExpireMinutes = DEFAULT_WALKING_DELIVERY_SETTINGS.autoExpireMinutes;
  if (data.autoExpireMinutes !== undefined) {
    if (
      isStrictFiniteNumber(data.autoExpireMinutes) &&
      data.autoExpireMinutes >= WALKING_DELIVERY_LIMITS.minAutoExpireMinutes &&
      data.autoExpireMinutes <= WALKING_DELIVERY_LIMITS.maxAutoExpireMinutes
    ) {
      autoExpireMinutes = Math.round(data.autoExpireMinutes);
    } else {
      warnCorrupt('autoExpireMinutes', data.autoExpireMinutes);
    }
  }

  let quickFeeOptions: number[] = buildSafeFallbackQuickFees(minDeliveryFee);
  if (data.quickFeeOptions !== undefined) {
    if (Array.isArray(data.quickFeeOptions)) {
      const cleaned = Array.from(
        new Set(
          data.quickFeeOptions
            .filter(
              (item): item is number =>
                isStrictFiniteNumber(item) &&
                item >= minDeliveryFee &&
                item <= WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp
            )
            .map((n) => roundMoney2(n))
        )
      )
        .sort((a, b) => a - b)
        .slice(0, WALKING_DELIVERY_LIMITS.maxQuickFeeOptions);
      if (cleaned.length > 0) {
        if (cleaned.length < data.quickFeeOptions.length) {
          warnCorrupt('quickFeeOptions', data.quickFeeOptions);
        }
        quickFeeOptions = cleaned;
      } else {
        warnCorrupt('quickFeeOptions', data.quickFeeOptions);
      }
    } else {
      warnCorrupt('quickFeeOptions', data.quickFeeOptions);
    }
  }

  return {
    enabled,
    maxRadiusMeters,
    matchFee,
    quickFeeOptions,
    minDeliveryFee,
    autoExpireMinutes,
    ...(typeof data.updatedAt === 'string' && data.updatedAt ? { updatedAt: data.updatedAt } : {}),
    ...(typeof data.updatedBy === 'string' && data.updatedBy ? { updatedBy: data.updatedBy } : {}),
  };
}

export type WalkingDeliverySettingsPatch = Partial<
  Pick<
    WalkingDeliverySettings,
    | 'enabled'
    | 'maxRadiusMeters'
    | 'matchFee'
    | 'quickFeeOptions'
    | 'minDeliveryFee'
    | 'autoExpireMinutes'
  >
>;

/**
 * Validates and merges an admin settings update patch against current WalkingDeliverySettings.
 * Rejects empty patches, out-of-range numbers, and quickFeeOptions lower than minDeliveryFee.
 */
export function validateWalkingDeliverySettingsPatch(
  current: WalkingDeliverySettings,
  input: unknown
):
  | { ok: true; next: WalkingDeliverySettings }
  | { ok: false; code: string; messageAr: string; messageEn: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {
      ok: false,
      code: 'INVALID_SETTINGS_PAYLOAD',
      messageAr: 'بيانات إعدادات توصيل المشي غير صالحة.',
      messageEn: 'Invalid walking delivery settings payload.',
    };
  }
  const raw = input as Record<string, unknown>;
  const hasAny =
    raw.enabled !== undefined ||
    raw.maxRadiusMeters !== undefined ||
    raw.matchFee !== undefined ||
    raw.quickFeeOptions !== undefined ||
    raw.minDeliveryFee !== undefined ||
    raw.autoExpireMinutes !== undefined;

  if (!hasAny) {
    return {
      ok: false,
      code: 'EMPTY_SETTINGS_PATCH',
      messageAr: 'يجب تحديد إعداد واحد على الأقل للتحديث.',
      messageEn: 'At least one walking delivery setting must be provided.',
    };
  }

  let enabled = current.enabled;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      return {
        ok: false,
        code: 'INVALID_WALKING_ENABLED',
        messageAr: 'قيمة تفعيل/إيقاف الخدمة يجب أن تكون منطقية.',
        messageEn: 'enabled must be a boolean.',
      };
    }
    enabled = raw.enabled;
  }

  let maxRadiusMeters = current.maxRadiusMeters;
  if (raw.maxRadiusMeters !== undefined) {
    if (
      !isStrictFiniteNumber(raw.maxRadiusMeters) ||
      raw.maxRadiusMeters < WALKING_DELIVERY_LIMITS.minRadiusMeters ||
      raw.maxRadiusMeters > WALKING_DELIVERY_LIMITS.maxRadiusMeters
    ) {
      return {
        ok: false,
        code: 'INVALID_WALKING_MAX_RADIUS',
        messageAr: `أقصى مسافة مشي يجب أن تكون رقماً بين ${WALKING_DELIVERY_LIMITS.minRadiusMeters} و${WALKING_DELIVERY_LIMITS.maxRadiusMeters} متر.`,
        messageEn: `maxRadiusMeters must be a number between ${WALKING_DELIVERY_LIMITS.minRadiusMeters} and ${WALKING_DELIVERY_LIMITS.maxRadiusMeters} meters.`,
      };
    }
    maxRadiusMeters = Math.round(raw.maxRadiusMeters);
  }

  let matchFee = current.matchFee;
  if (raw.matchFee !== undefined) {
    if (
      !isStrictFiniteNumber(raw.matchFee) ||
      raw.matchFee < WALKING_DELIVERY_LIMITS.minMatchFeeEgp ||
      raw.matchFee > WALKING_DELIVERY_LIMITS.maxMatchFeeEgp
    ) {
      return {
        ok: false,
        code: 'INVALID_WALKING_MATCH_FEE',
        messageAr: `رسوم المطابقة يجب أن تكون رقماً بين ${WALKING_DELIVERY_LIMITS.minMatchFeeEgp} و${WALKING_DELIVERY_LIMITS.maxMatchFeeEgp} ج.م.`,
        messageEn: `matchFee must be a number between ${WALKING_DELIVERY_LIMITS.minMatchFeeEgp} and ${WALKING_DELIVERY_LIMITS.maxMatchFeeEgp} EGP.`,
      };
    }
    matchFee = roundMoney2(raw.matchFee);
  }

  let minDeliveryFee = current.minDeliveryFee;
  if (raw.minDeliveryFee !== undefined) {
    if (
      !isStrictFiniteNumber(raw.minDeliveryFee) ||
      raw.minDeliveryFee < WALKING_DELIVERY_LIMITS.minDeliveryFeeFloorEgp ||
      raw.minDeliveryFee > WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp
    ) {
      return {
        ok: false,
        code: 'INVALID_WALKING_MIN_DELIVERY_FEE',
        messageAr: `الحد الأدنى لأجر التوصيل يجب أن يكون رقماً بين ${WALKING_DELIVERY_LIMITS.minDeliveryFeeFloorEgp} و${WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp} ج.م.`,
        messageEn: `minDeliveryFee must be a number between ${WALKING_DELIVERY_LIMITS.minDeliveryFeeFloorEgp} and ${WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp} EGP.`,
      };
    }
    minDeliveryFee = roundMoney2(raw.minDeliveryFee);
  }

  let autoExpireMinutes = current.autoExpireMinutes;
  if (raw.autoExpireMinutes !== undefined) {
    if (
      !isStrictFiniteNumber(raw.autoExpireMinutes) ||
      raw.autoExpireMinutes < WALKING_DELIVERY_LIMITS.minAutoExpireMinutes ||
      raw.autoExpireMinutes > WALKING_DELIVERY_LIMITS.maxAutoExpireMinutes
    ) {
      return {
        ok: false,
        code: 'INVALID_WALKING_AUTO_EXPIRE',
        messageAr: `مدة انتهاء الطلب التلقائي يجب أن تكون رقماً بين ${WALKING_DELIVERY_LIMITS.minAutoExpireMinutes} و${WALKING_DELIVERY_LIMITS.maxAutoExpireMinutes} دقيقة.`,
        messageEn: `autoExpireMinutes must be a number between ${WALKING_DELIVERY_LIMITS.minAutoExpireMinutes} and ${WALKING_DELIVERY_LIMITS.maxAutoExpireMinutes} minutes.`,
      };
    }
    autoExpireMinutes = Math.round(raw.autoExpireMinutes);
  }

  let quickFeeOptions = [...current.quickFeeOptions];
  if (raw.quickFeeOptions !== undefined) {
    if (!Array.isArray(raw.quickFeeOptions) || raw.quickFeeOptions.length === 0) {
      return {
        ok: false,
        code: 'INVALID_WALKING_QUICK_FEES',
        messageAr: 'يجب إدخال خيار واحد على الأقل لأجور التوصيل السريعة.',
        messageEn: 'quickFeeOptions must be a non-empty array of numeric fee options.',
      };
    }
    if (raw.quickFeeOptions.length > WALKING_DELIVERY_LIMITS.maxQuickFeeOptions) {
      return {
        ok: false,
        code: 'INVALID_WALKING_QUICK_FEES',
        messageAr: `الحد الأقصى لخيارات الأجر السريعة هو ${WALKING_DELIVERY_LIMITS.maxQuickFeeOptions} خيارات.`,
        messageEn: `quickFeeOptions cannot exceed ${WALKING_DELIVERY_LIMITS.maxQuickFeeOptions} items.`,
      };
    }
    const parsed: number[] = [];
    for (const entry of raw.quickFeeOptions) {
      if (
        !isStrictFiniteNumber(entry) ||
        entry < minDeliveryFee ||
        entry > WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp
      ) {
        return {
          ok: false,
          code: 'INVALID_WALKING_QUICK_FEES',
          messageAr: `جميع خيارات الأجر السريعة يجب أن تكون أرقاماً لا تقل عن الحد الأدنى (${minDeliveryFee} ج.م).`,
          messageEn: `Every quick fee option must be a number between minDeliveryFee (${minDeliveryFee} EGP) and ${WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp} EGP.`,
        };
      }
      parsed.push(roundMoney2(entry));
    }
    quickFeeOptions = Array.from(new Set(parsed)).sort((a, b) => a - b);
  } else {
    // Keep existing quick options consistent if minDeliveryFee increased
    const filtered = quickFeeOptions.filter((n) => n >= minDeliveryFee);
    if (filtered.length === 0) {
      return {
        ok: false,
        code: 'INVALID_WALKING_QUICK_FEES',
        messageAr: `يرجى تحديث خيارات الأجر السريعة لتكون أكبر من أو تساوي الحد الأدنى الجديد (${minDeliveryFee} ج.م).`,
        messageEn: `Please update quickFeeOptions so at least one option is >= minDeliveryFee (${minDeliveryFee} EGP).`,
      };
    }
    quickFeeOptions = filtered;
  }

  return {
    ok: true,
    next: {
      enabled,
      maxRadiusMeters,
      matchFee,
      quickFeeOptions,
      minDeliveryFee,
      autoExpireMinutes,
    },
  };
}

/**
 * Validates the two mandatory Walking Delivery fields on both client and server:
 * 1) Suggested delivery fee (excluding item cost) >= settings.minDeliveryFee
 * 2) Approximate purchase cash tier strictly within the 4 approved tiers
 */
export function validateWalkingDeliveryJobFields(params: {
  deliveryFeeEgp: unknown;
  purchaseCashTier: unknown;
  settings: WalkingDeliverySettings;
}):
  | { ok: true; deliveryFeeEgp: number; purchaseCashTier: PurchaseCashTier }
  | { ok: false; code: string; messageAr: string; messageEn: string } {
  if (
    !isStrictFiniteNumber(params.deliveryFeeEgp) ||
    params.deliveryFeeEgp < params.settings.minDeliveryFee ||
    params.deliveryFeeEgp > WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp
  ) {
    return {
      ok: false,
      code: 'INVALID_WALKING_DELIVERY_FEE',
      messageAr: `يرجى إدخال أجر توصيل مقترح صحيح لا يقل عن ${params.settings.minDeliveryFee} ج.م.`,
      messageEn: `Please enter a valid suggested delivery fee of at least ${params.settings.minDeliveryFee} EGP.`,
    };
  }
  const feeNum = params.deliveryFeeEgp;

  if (!isValidPurchaseCashTier(params.purchaseCashTier)) {
    return {
      ok: false,
      code: 'INVALID_PURCHASE_CASH_TIER',
      messageAr: 'يرجى اختيار شريحة الكاش التقريبي المطلوب للمشتريات (شراء وتوصيل يومي فقط).',
      messageEn: 'Please select one of the 4 approximate purchase cash tiers.',
    };
  }

  return {
    ok: true,
    deliveryFeeEgp: roundMoney2(feeNum),
    purchaseCashTier: params.purchaseCashTier,
  };
}

/**
 * Clamps a provider's operational work radius when their primary category is Walking Delivery.
 * Guarantees Walking Delivery couriers can never set a radius above admin `maxRadiusMeters`.
 */
export function clampProviderRadiusForWalkingDelivery(params: {
  radiusMeters: number;
  primaryCategoryId: string;
  walkingSettings: WalkingDeliverySettings;
  minRadiusMeters?: number;
  maxGlobalRadiusMeters?: number;
}): number {
  const minR = params.minRadiusMeters ?? WALKING_DELIVERY_LIMITS.minRadiusMeters;
  const maxGlobal = params.maxGlobalRadiusMeters ?? WALKING_DELIVERY_LIMITS.maxRadiusMeters;
  const maxCap = isWalkingDeliveryCategory(params.primaryCategoryId)
    ? Math.min(maxGlobal, params.walkingSettings.maxRadiusMeters)
    : maxGlobal;
  const normalized = Number.isFinite(params.radiusMeters) ? Math.round(params.radiusMeters) : minR;
  return Math.max(minR, Math.min(maxCap, normalized));
}

/**
 * Rounds an exact distance in meters to the nearest 50 meters (minimum 50m for privacy so exact
 * doorstep proximity is never leaked before matching).
 */
export function roundDistanceToNearest50m(distanceMeters: number): number {
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) {
    return 50;
  }
  return Math.max(50, Math.round(distanceMeters / 50) * 50);
}

/**
 * Formats an approximate distance label rounded to the nearest 50 meters:
 * - AR: "يبعد ~650 متر" or "يبعد ~1.2 كم"
 * - EN: "~650 m away" or "~1.2 km away"
 */
export function formatApproxDistanceLabel(distanceMeters: number, locale: Locale): string {
  const rounded = roundDistanceToNearest50m(distanceMeters);
  if (rounded < 1000) {
    return locale === 'ar' ? `يبعد ~${rounded} متر` : `~${rounded} m away`;
  }
  const kmValue = (rounded / 1000).toFixed(1).replace(/\.0$/, '');
  return locale === 'ar' ? `يبعد ~${kmValue} كم` : `~${kmValue} km away`;
}
