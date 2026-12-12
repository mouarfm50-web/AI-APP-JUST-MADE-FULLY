import type {
  FeeResolverScope,
  FeeSide,
  JobActivityType,
  JobCommercialSnapshot,
  MatchFeeConfig,
  PlatformSettings,
  PromotionCredit,
  ServiceCategory,
} from './types';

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
}): ResolvedFee {
  const { side, category, parentCategory, activityType, feeConfigs, settings } = params;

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
 * Resolves the Job Open Window duration in minutes with precedence:
 * Selected category override -> Parent category override -> Global platform default,
 * clamped to [1, settings.maxOpenWindowMinutes].
 */
export function resolveJobOpenWindow(params: {
  category: ServiceCategory;
  parentCategory: ServiceCategory | null;
  settings: PlatformSettings;
}): ResolvedOpenWindow {
  const { category, parentCategory, settings } = params;
  const clamp = (val: number) => Math.max(1, Math.min(settings.maxOpenWindowMinutes, Math.round(val)));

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
  nowIso: string;
}): JobCommercialSnapshot {
  const customerFee = resolveMatchFee({
    side: 'CUSTOMER',
    category: params.category,
    parentCategory: params.parentCategory,
    activityType: params.activityType,
    feeConfigs: params.feeConfigs,
    settings: params.settings,
  });

  const providerFee = resolveMatchFee({
    side: 'PROVIDER',
    category: params.category,
    parentCategory: params.parentCategory,
    activityType: params.activityType,
    feeConfigs: params.feeConfigs,
    settings: params.settings,
  });

  const openWindow = resolveJobOpenWindow({
    category: params.category,
    parentCategory: params.parentCategory,
    settings: params.settings,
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
 * Selects the best-fit ACTIVE, non-expired promotion credit for a user & role.
 * Prefers highest coverage value (capped at grossFeeEgp), breaking ties by earliest expiry.
 */
export function selectBestPromotionCredit(params: {
  credits: PromotionCredit[];
  userId: string;
  side: FeeSide;
  grossFeeEgp: number;
  nowIso: string;
}): { credit: PromotionCredit | null; coverageEgp: number; netDueEgp: number } {
  const { credits, userId, side, grossFeeEgp, nowIso } = params;
  const nowMs = Date.parse(nowIso);

  const eligible = credits
    .filter(
      (c) =>
        c.userId === userId &&
        c.status === 'ACTIVE' &&
        (c.targetRole === side || c.targetRole === 'BOTH') &&
        Date.parse(c.expiresAt) > nowMs
    )
    .map((credit) => {
      const coverageEgp =
        credit.discountType === 'FREE_MATCH'
          ? grossFeeEgp
          : Math.min(grossFeeEgp, Math.max(0, credit.valueEgp));
      return { credit, coverageEgp };
    })
    .filter((item) => item.coverageEgp > 0)
    .sort((a, b) => {
      if (b.coverageEgp !== a.coverageEgp) return b.coverageEgp - a.coverageEgp;
      return Date.parse(a.credit.expiresAt) - Date.parse(b.credit.expiresAt);
    });

  if (eligible.length === 0) {
    return { credit: null, coverageEgp: 0, netDueEgp: grossFeeEgp };
  }

  const best = eligible[0];
  return {
    credit: best.credit,
    coverageEgp: best.coverageEgp,
    netDueEgp: Math.max(0, grossFeeEgp - best.coverageEgp),
  };
}
