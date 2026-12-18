import type {
  ActivityType,
  CategoryReferenceReport,
  JobActivityType,
  MarketplaceState,
  ProviderType,
  ServiceCategory,
} from './types.ts';

export type CategoryBehaviorKey = 'both' | 'service_only' | 'purchase_only';

export interface ProviderModeOption {
  providerType: ProviderType;
  activityType: ActivityType;
  labelAr: string;
  labelEn: string;
  descriptionAr: string;
  descriptionEn: string;
  requiresStorefront: boolean;
}

export const ALL_PROVIDER_MODE_OPTIONS: ReadonlyArray<ProviderModeOption> = [
  {
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    labelAr: 'صنايعي (بقدّم خدمة كاملة)',
    labelEn: 'Craftsman / Technician (Full Service)',
    descriptionAr: 'معاينة وإصلاح وتنفيذ الأعمال الفنية عند العميل.',
    descriptionEn: 'On-site inspection, repair, and full service execution.',
    requiresStorefront: false,
  },
  {
    providerType: 'SHOP_STORE',
    activityType: 'PRODUCTS_AND_GOODS',
    labelAr: 'محل / بياع (ببيع قطع ومنتجات)',
    labelEn: 'Shop / Store (Sell Parts & Products)',
    descriptionAr: 'بيع قطع الغيار والأدوات والخامات فقط (مطلوب صورة واجهة المحل).',
    descriptionEn: 'Sell spare parts, tools, and goods only (storefront photo required).',
    requiresStorefront: true,
  },
  {
    providerType: 'HYBRID',
    activityType: 'BOTH',
    labelAr: 'محل وصنايعي مع بعض (ببيع وبعمل خدمة كاملة)',
    labelEn: 'Shop & Craftsman Hybrid (Sell + Full Service)',
    descriptionAr: 'تقديم خدمات المعاينة والإصلاح وبيع المنتجات معاً (مطلوب صورة واجهة المحل).',
    descriptionEn: 'Provide both on-site services and product sales (storefront photo required).',
    requiresStorefront: true,
  },
];

export function toCategoryBehaviorKey(applicability: ActivityType): CategoryBehaviorKey {
  if (applicability === 'BOTH') return 'both';
  if (applicability === 'PRODUCTS_AND_GOODS') return 'purchase_only';
  return 'service_only';
}

export function fromCategoryBehaviorKey(behavior: CategoryBehaviorKey): ActivityType {
  if (behavior === 'both') return 'BOTH';
  if (behavior === 'purchase_only') return 'PRODUCTS_AND_GOODS';
  return 'SERVICES';
}

export function isJobActivityAllowedForCategory(
  jobActivity: JobActivityType,
  categoryApplicability: ActivityType
): boolean {
  if (categoryApplicability === 'BOTH') return true;
  return categoryApplicability === jobActivity;
}

export function resolveDefaultJobActivityForCategory(
  categoryApplicability: ActivityType
): JobActivityType {
  if (categoryApplicability === 'PRODUCTS_AND_GOODS') return 'PRODUCTS_AND_GOODS';
  return 'SERVICES';
}

export function requiresStorefrontForProviderType(providerType: ProviderType): boolean {
  return (
    providerType === 'SHOP_STORE' ||
    providerType === 'TRADER_MERCHANT' ||
    providerType === 'HYBRID'
  );
}

export function getAllowedProviderModesForCategory(
  categoryApplicability: ActivityType
): ProviderModeOption[] {
  if (categoryApplicability === 'SERVICES') {
    return ALL_PROVIDER_MODE_OPTIONS.filter((o) => o.activityType === 'SERVICES');
  }
  if (categoryApplicability === 'PRODUCTS_AND_GOODS') {
    return ALL_PROVIDER_MODE_OPTIONS.filter((o) => o.activityType === 'PRODUCTS_AND_GOODS');
  }
  return [...ALL_PROVIDER_MODE_OPTIONS];
}

export function isProviderModeCompatibleWithCategory(
  providerType: ProviderType,
  activityType: ActivityType,
  categoryApplicability: ActivityType
): boolean {
  if (categoryApplicability === 'BOTH') {
    return true;
  }
  if (categoryApplicability === 'SERVICES') {
    return (
      activityType === 'SERVICES' &&
      (providerType === 'CRAFTSMAN' || providerType === 'SERVICE_PROVIDER')
    );
  }
  // PRODUCTS_AND_GOODS
  return (
    activityType === 'PRODUCTS_AND_GOODS' &&
    (providerType === 'SHOP_STORE' || providerType === 'TRADER_MERCHANT')
  );
}

export function deriveProviderActivityTypeFromType(providerType: ProviderType): ActivityType {
  if (providerType === 'SHOP_STORE' || providerType === 'TRADER_MERCHANT') {
    return 'PRODUCTS_AND_GOODS';
  }
  if (providerType === 'HYBRID') {
    return 'BOTH';
  }
  return 'SERVICES';
}

export function slugifyCategoryName(nameEn: string, nameAr: string, suffixSeed?: string): string {
  const cleanEn = nameEn
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (cleanEn.length >= 2) {
    return cleanEn.slice(0, 64);
  }
  const cleanArSlug = nameAr
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 32);
  if (suffixSeed && suffixSeed.trim()) {
    return suffixSeed.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '');
  }
  if (cleanArSlug.length > 0) {
    return `cat-${Math.abs(hashString(cleanArSlug)).toString(36)}`;
  }
  return `cat-${Date.now().toString(36)}`;
}

function hashString(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return hash;
}

export function generateUniqueCategoryId(
  nameEn: string,
  nameAr: string,
  existingIds: ReadonlySet<string>
): string {
  const baseSlug = slugifyCategoryName(nameEn, nameAr);
  const sanitized = baseSlug.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const baseId = sanitized.startsWith('cat_') ? sanitized : `cat_${sanitized || 'custom'}`;
  const clamped = baseId.slice(0, 60);
  if (!existingIds.has(clamped)) return clamped;
  for (let i = 2; i <= 999; i += 1) {
    const candidate = `${clamped.slice(0, 54)}_${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `cat_${Date.now().toString(36)}`;
}

export function countCategoryReferencesInState(
  state: MarketplaceState,
  categoryId: string
): CategoryReferenceReport {
  let providersPrimary = 0;
  let providersSecondary = 0;
  for (const p of state.providers) {
    if (p.primaryCategoryId === categoryId) providersPrimary += 1;
    if (p.secondaryCategoryIds.includes(categoryId)) providersSecondary += 1;
  }
  const services = state.providerServices.filter((s) => s.categoryId === categoryId).length;
  const jobs = state.jobs.filter((j) => j.craftId === categoryId).length;
  const matches = state.matches.filter((m) => m.craftId === categoryId).length;
  const categoryRequests = state.categoryRequests.filter(
    (r) => r.targetCategoryId === categoryId
  ).length;
  const feeConfigs = state.feeConfigs.filter((f) => f.categoryId === categoryId).length;
  const childCategories = state.categories.filter((c) => c.parentId === categoryId).length;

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

/**
 * Operational references that strictly block permanent category deletion.
 * Orphaned `feeConfigs` targeting an unused category are NOT operational blockers
 * and are cleaned up atomically during permanent deletion.
 */
export function countOperationalCategoryBlockers(
  report: Pick<
    CategoryReferenceReport,
    | 'providersPrimary'
    | 'providersSecondary'
    | 'services'
    | 'jobs'
    | 'matches'
    | 'categoryRequests'
    | 'childCategories'
  >
): number {
  return (
    report.providersPrimary +
    report.providersSecondary +
    report.services +
    report.jobs +
    report.matches +
    report.categoryRequests +
    report.childCategories
  );
}

export function filterActiveCategoriesForSelection(
  categories: ReadonlyArray<ServiceCategory>,
  selectedId?: string | null
): ServiceCategory[] {
  return categories.filter((c) => c.isActive || (selectedId && c.id === selectedId));
}

export const MAX_CATEGORY_NOTICE_LENGTH = 500;

export type CategoryNoticeValidationResult =
  | { ok: true; value: string | null }
  | { ok: false; code: 'INVALID_CATEGORY_NOTICE'; messageAr: string; messageEn: string };

/**
 * Normalizes and validates an optional per-trade guidance notice:
 * - `null`, `undefined`, empty string, or whitespace-only -> `{ ok: true, value: null }`
 * - Trims leading/trailing whitespace
 * - Rejects strings exceeding 500 chars cleanly without silent truncation
 */
export function normalizeCategoryNotice(raw: unknown): CategoryNoticeValidationResult {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return {
      ok: false,
      code: 'INVALID_CATEGORY_NOTICE',
      messageAr: 'نص بطاقة التوضيح يجب أن يكون نصاً عادياً لا يتجاوز 500 حرف.',
      messageEn: 'Guidance card notice must be plain text of at most 500 characters.',
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (trimmed.length > MAX_CATEGORY_NOTICE_LENGTH) {
    return {
      ok: false,
      code: 'INVALID_CATEGORY_NOTICE',
      messageAr: `نص بطاقة التوضيح يجب ألا يتجاوز ${MAX_CATEGORY_NOTICE_LENGTH} حرف (الحالي: ${trimmed.length}).`,
      messageEn: `Guidance card notice must not exceed ${MAX_CATEGORY_NOTICE_LENGTH} characters (currently ${trimmed.length}).`,
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Resolves the plain-text guidance notice for a category in the active locale,
 * falling back cleanly to the alternate language only if non-empty, or returning null.
 */
export function resolveCategoryNotice(
  category: Pick<ServiceCategory, 'noticeAr' | 'noticeEn'> | null | undefined,
  locale: 'ar' | 'en'
): string | null {
  if (!category) return null;
  const ar = typeof category.noticeAr === 'string' ? category.noticeAr.trim() : '';
  const en = typeof category.noticeEn === 'string' ? category.noticeEn.trim() : '';
  if (locale === 'ar') {
    return ar || en || null;
  }
  return en || ar || null;
}
