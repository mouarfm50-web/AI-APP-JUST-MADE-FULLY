import type {
  FeeResolverScope,
  FeeSide,
  JobActivityType,
  JobCommercialSnapshot,
  MatchFeeConfig,
  PlatformSettings,
  PromotionCredit,
  ServiceCategory,
  WalkingDeliverySettings,
} from './types.ts';
import { isWalkingDeliveryCategory } from './walkingDelivery.ts';

export interface ResolvedFee {
  amountEgp: number;
  scope: FeeResolverScope;
}

export interface ResolvedOpenWindow {
  minutes: number;
  source: 'CATEGORY_OVERRIDE' | 'PARENT_OVERRIDE' | 'GLOBAL_DEFAULT';
}

/**
 * Blueprint §F.7 Match Fee Resolution Precedence (independently for CUSTOMER and PROVIDER):
 * 0. Dedicated Walking Delivery independent matchFee (cat_nearby_delivery only, when provided)
 * 1. Selected category override (CATEGORY_OVERRIDE)
 * 2. Parent category override (PARENT_OVERRIDE)
 * 3. Activity default (ACTIVITY_DEFAULT) — explicitly skipped if the selected category supports BOTH
 * 4. General default (GENERAL_DEFAULT)
 */
export function resolveMatchFee(params: {
  side: FeeSide;
  category: ServiceCategory;
  parentCategory: ServiceCategory | null;
  activityType: JobActivityType;
  feeConfigs: MatchFeeConfig[];
  settings: PlatformSettings;
  walkingDeliverySettings?: WalkingDeliverySettings | null;
}): ResolvedFee {
  const {
    side,
    category,
    parentCategory,
    activityType,
    feeConfigs,
    settings,
    walkingDeliverySettings,
  } = params;

  if (isWalkingDeliveryCategory(category.id) && walkingDeliverySettings) {
    return {
      amountEgp: walkingDeliverySettings.matchFee,
      scope: 'CATEGORY_OVERRIDE',
    };
  }

  const sideConfigs = feeConfigs.filter((c) => c.side === side);

  // 1. Selected category override
  const categoryOverride = sideConfigs.find(
    (c) => c.scope === 'CATEGORY_OVERRIDE' && c.categoryId === category.id
  );
  if (categoryOverride) {
    return { amountEgp: categoryOverride.amountEgp, scope: 'CATEGORY_OVERRIDE' };
  }

  // 2. Parent category override
  if (parentCategory) {
    const parentOverride = sideConfigs.find(
      (c) =>
        (c.scope === 'PARENT_OVERRIDE' || c.scope === 'CATEGORY_OVERRIDE') &&
        c.categoryId === parentCategory.id
    );
    if (parentOverride) {
      return { amountEgp: parentOverride.amountEgp, scope: 'PARENT_OVERRIDE' };
    }
  }

  // 3. Activity default — skipped when selected category supports BOTH
  if (category.activityApplicability !== 'BOTH') {
    const activityDefault = sideConfigs.find(
      (c) => c.scope === 'ACTIVITY_DEFAULT' && c.activityType === activityType
    );
    if (activityDefault) {
      return { amountEgp: activityDefault.amountEgp, scope: 'ACTIVITY_DEFAULT' };
    }
    if (side === 'CUSTOMER' && activityType === 'PRODUCTS_AND_GOODS') {
      const commercialDefault =
        typeof settings.defaultCommercialFeeEgp === 'number' &&
        Number.isFinite(settings.defaultCommercialFeeEgp)
          ? settings.defaultCommercialFeeEgp
          : 25;
      return { amountEgp: commercialDefault, scope: 'ACTIVITY_DEFAULT' };
    }
  }

  // 4. General default
  const generalOverride = sideConfigs.find((c) => c.scope === 'GENERAL_DEFAULT');
  if (generalOverride) {
    return { amountEgp: generalOverride.amountEgp, scope: 'GENERAL_DEFAULT' };
  }

  return {
    amountEgp: side === 'CUSTOMER' ? settings.defaultCustomerFeeEgp : settings.defaultProviderFeeEgp,
    scope: 'GENERAL_DEFAULT',
  };
}

/**
 * Returns true ONLY for explicit category/parent fee override records, ensuring every
 * configured custom exception remains visible and manageable even if its amount
 * temporarily matches the current global default.
 */
export function isCustomFeeException(
  cfg: MatchFeeConfig,
  _settings?: Pick<PlatformSettings, 'defaultCustomerFeeEgp' | 'defaultProviderFeeEgp'>
): boolean {
  return cfg.scope === 'CATEGORY_OVERRIDE' || cfg.scope === 'PARENT_OVERRIDE';
}

/**
 * Resolves the Job Open Window duration in minutes with precedence:
 * Walking Delivery dedicated autoExpireMinutes -> Selected category override ->
 * Parent category override -> Global platform default, clamped to [1, max].
 */
export function resolveJobOpenWindow(params: {
  category: ServiceCategory;
  parentCategory: ServiceCategory | null;
  settings: PlatformSettings;
  walkingDeliverySettings?: WalkingDeliverySettings | null;
}): ResolvedOpenWindow {
  const { category, parentCategory, settings, walkingDeliverySettings } = params;
  const maxAllowed = Math.max(settings.maxOpenWindowMinutes, 1440);
  const clamp = (val: number) => Math.max(1, Math.min(settings.maxOpenWindowMinutes, Math.round(val)));

  if (isWalkingDeliveryCategory(category.id) && walkingDeliverySettings) {
    const minutes = Math.max(1, Math.min(maxAllowed, Math.round(walkingDeliverySettings.autoExpireMinutes)));
    return { minutes, source: 'CATEGORY_OVERRIDE' };
  }

  if (category.openWindowMinutes !== null && category.openWindowMinutes > 0) {
    return { minutes: clamp(category.openWindowMinutes), source: 'CATEGORY_OVERRIDE' };
  }
  if (parentCategory && parentCategory.openWindowMinutes !== null && parentCategory.openWindowMinutes > 0) {
    return { minutes: clamp(parentCategory.openWindowMinutes), source: 'PARENT_OVERRIDE' };
  }
  return { minutes: clamp(settings.jobOpenWindowMinutes), source: 'GLOBAL_DEFAULT' };
}

/**
 * Captures the immutable Job Commercial Snapshot at Publish time.
 * Subsequent admin fee or open-window changes MUST NEVER alter this snapshot.
 */
export function createJobCommercialSnapshot(params: {
  jobId: string;
  category: ServiceCategory;
  parentCategory: ServiceCategory | null;
  activityType: JobActivityType;
  feeConfigs: MatchFeeConfig[];
  settings: PlatformSettings;
  walkingDeliverySettings?: WalkingDeliverySettings | null;
  nowIso: string;
}): JobCommercialSnapshot {
  const customerFee = resolveMatchFee({
    side: 'CUSTOMER',
    category: params.category,
    parentCategory: params.parentCategory,
    activityType: params.activityType,
    feeConfigs: params.feeConfigs,
    settings: params.settings,
    walkingDeliverySettings: params.walkingDeliverySettings,
  });

  const providerFee = resolveMatchFee({
    side: 'PROVIDER',
    category: params.category,
    parentCategory: params.parentCategory,
    activityType: params.activityType,
    feeConfigs: params.feeConfigs,
    settings: params.settings,
    walkingDeliverySettings: params.walkingDeliverySettings,
  });

  const openWindow = resolveJobOpenWindow({
    category: params.category,
    parentCategory: params.parentCategory,
    settings: params.settings,
    walkingDeliverySettings: params.walkingDeliverySettings,
  });

  return {
    jobId: params.jobId,
    currency: 'EGP',
    customerGrossFeeEgp: customerFee.amountEgp,
    customerResolverScope: customerFee.scope,
    providerGrossFeeEgp: providerFee.amountEgp,
    providerResolverScope: providerFee.scope,
    openWindowMinutes: openWindow.minutes,
    openWindowSource: openWindow.source,
    capturedAt: params.nowIso,
  };
}

/**
 * Returns IDs of promotion credits already earmarked by an ACTIVE customer reservation
 * so a single credit cannot be double-committed across concurrent open jobs.
 */
export function getEarmarkedPromotionCreditIds(
  reservations: Array<{ customerId: string; status: string; promotionCreditId: string | null }>,
  customerId: string
): Set<string> {
  const earmarked = new Set<string>();
  for (const r of reservations) {
    if (r.customerId === customerId && r.status === 'ACTIVE' && r.promotionCreditId) {
      earmarked.add(r.promotionCreditId);
    }
  }
  return earmarked;
}

/**
 * Selects the best-fit ACTIVE, non-expired promotion credit for a user & role.
 * Prefers highest coverage value (capped at grossFeeEgp), breaking ties by earliest expiry.
 * Optionally excludes credit IDs already earmarked on active open-job reservations.
 */
export function selectBestPromotionCredit(params: {
  credits: PromotionCredit[];
  userId: string;
  side: FeeSide;
  grossFeeEgp: number;
  nowIso: string;
  excludeCreditIds?: Set<string>;
  userCredits?: PromotionCredit[];
  nowMs?: number;
}): { credit: PromotionCredit | null; coverageEgp: number; netDueEgp: number } {
  const { credits, userId, side, grossFeeEgp, nowIso, excludeCreditIds, userCredits } = params;
  const nowMs = params.nowMs ?? Date.parse(nowIso);
  const source = userCredits ?? credits;

  let bestCredit: PromotionCredit | null = null;
  let bestCoverage = 0;
  let bestExpiryMs = Number.POSITIVE_INFINITY;

  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (!userCredits && c.userId !== userId) continue;
    if (c.status !== 'ACTIVE') continue;
    if (c.targetRole !== side) continue;
    if (c.discountType !== 'FREE_MATCH') continue;
    if (c.validFrom) {
      const fromMs = Date.parse(c.validFrom);
      if (!Number.isFinite(fromMs) || fromMs > nowMs) continue;
    }
    const expMs = Date.parse(c.expiresAt);
    if (!Number.isFinite(expMs) || !(expMs > nowMs)) continue;
    if (excludeCreditIds && excludeCreditIds.has(c.id)) continue;

    const coverageEgp = grossFeeEgp;
    if (!(coverageEgp > 0)) continue;

    if (
      coverageEgp > bestCoverage ||
      (coverageEgp === bestCoverage && expMs < bestExpiryMs)
    ) {
      bestCredit = c;
      bestCoverage = coverageEgp;
      bestExpiryMs = expMs;
    }
  }

  if (!bestCredit) {
    return { credit: null, coverageEgp: 0, netDueEgp: grossFeeEgp };
  }

  const roundedCoverage = Math.round(bestCoverage * 100) / 100;
  return {
    credit: bestCredit,
    coverageEgp: roundedCoverage,
    netDueEgp: Math.max(0, Math.round((grossFeeEgp - bestCoverage) * 100) / 100),
  };
}
