import React, { useMemo, useState } from 'react';
import { MessageSquare, PlusCircle, ShieldAlert } from 'lucide-react';
import {
  computeWalletSummary,
  findEligibleProvidersForJob,
} from '../domain/eligibility';
import {
  createJobCommercialSnapshot,
  selectBestPromotionCredit,
} from '../domain/fees';
import type {
  CustomerProfile,
  JobActivityType,
  JobStatus,
  Locale,
  MarketplaceState,
  MatchRecord,
} from '../domain/types';
import {
  formatDateTime,
  formatEgp,
  formatRemainingMinutes,
  labelActivityType,
  labelFeeScope,
  labelJobStatus,
  statusColorClass,
} from '../i18n/translations';
import { WalletPanel } from './WalletPanel';

export type CustomerTab = 'request' | 'jobs' | 'wallet';

interface CustomerWorkspaceProps {
  state: MarketplaceState;
  customer: CustomerProfile;
  activeTab: CustomerTab;
  onTabChange: (tab: CustomerTab) => void;
  locale: Locale;
  nowMs: number;
  onCreateJob: (payload: {
    craftId: string;
    activityType: JobActivityType;
    regionId: string;
    lat: number;
    lng: number;
    addressDetails: string;
    title: string;
    description: string;
    budgetText: string;
    publishImmediately: boolean;
  }) => void;
  onPublishDraft: (jobId: string) => void;
  onTopUp: (amountEgp: number, idempotencyKey: string) => void;
  onOpenMatch: (match: MatchRecord) => void;
}

export const CustomerWorkspace: React.FC<CustomerWorkspaceProps> = ({
  state,
  customer,
  activeTab,
  onTabChange,
  locale,
  nowMs,
  onCreateJob,
  onPublishDraft,
  onTopUp,
  onOpenMatch,
}) => {
  const isAr = locale === 'ar';
  const activeCategories = useMemo(
    () => state.categories.filter((c) => c.isActive),
    [state.categories]
  );

  const [craftId, setCraftId] = useState<string>(activeCategories[0]?.id ?? 'cat_plumbing');
  const [activityType, setActivityType] = useState<JobActivityType>('SERVICES');
  const [regionId, setRegionId] = useState<string>(customer.regionId || 'reg_maadi');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [addressDetails, setAddressDetails] = useState('');
  const [budgetText, setBudgetText] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | JobStatus>('ALL');
  const [formError, setFormError] = useState<string | null>(null);

  const selectedCategory =
    state.categories.find((c) => c.id === craftId) ?? activeCategories[0];
  const selectedRegion =
    state.regions.find((r) => r.id === regionId) ?? state.regions[0];

  const effectiveActivity: JobActivityType =
    selectedCategory?.activityApplicability === 'PRODUCTS_AND_GOODS'
      ? 'PRODUCTS_AND_GOODS'
      : selectedCategory?.activityApplicability === 'SERVICES'
      ? 'SERVICES'
      : activityType;

  const nowIso = new Date(nowMs).toISOString();

  const wallet = useMemo(
    () =>
      computeWalletSummary({
        userId: customer.id,
        ledgers: state.ledgers,
        reservations: state.reservations,
        promotionCredits: state.promotionCredits,
        nowIso,
      }),
    [customer.id, state.ledgers, state.reservations, state.promotionCredits, nowIso]
  );

  const previewSnapshot = useMemo(() => {
    if (!selectedCategory) return null;
    const parent = selectedCategory.parentId
      ? state.categories.find((c) => c.id === selectedCategory.parentId) ?? null
      : null;
    return createJobCommercialSnapshot({
      jobId: 'preview',
      category: selectedCategory,
      parentCategory: parent,
      activityType: effectiveActivity,
      feeConfigs: state.feeConfigs,
      settings: state.settings,
      nowIso,
    });
  }, [selectedCategory, effectiveActivity, state.categories, state.feeConfigs, state.settings, nowIso]);

  const promoPreview = useMemo(() => {
    if (!previewSnapshot) return { credit: null, coverageEgp: 0, netDueEgp: 0 };
    return selectBestPromotionCredit({
      credits: state.promotionCredits,
      userId: customer.id,
      side: 'CUSTOMER',
      grossFeeEgp: previewSnapshot.customerGrossFeeEgp,
      nowIso,
    });
  }, [previewSnapshot, state.promotionCredits, customer.id, nowIso]);

  const eligibleProvidersPreview = useMemo(() => {
    if (!previewSnapshot || !selectedCategory || !selectedRegion) return [];
    return findEligibleProvidersForJob({
      job: {
        craftId: selectedCategory.id,
        activityType: effectiveActivity,
        regionId: selectedRegion.id,
        location: selectedRegion.center,
      },
      providerGrossFeeEgp: previewSnapshot.providerGrossFeeEgp,
      providers: state.providers,
      ledgers: state.ledgers,
      reservations: state.reservations,
      promotionCredits: state.promotionCredits,
      broadcastFanoutLimit: state.settings.broadcastFanoutLimit,
      nowIso,
    });
  }, [
    previewSnapshot,
    selectedCategory,
    selectedRegion,
    effectiveActivity,
    state.providers,
    state.ledgers,
    state.reservations,
    state.promotionCredits,
    state.settings.broadcastFanoutLimit,
    nowIso,
  ]);

  const myJobs = useMemo(
    () =>
      state.jobs
        .filter((j) => j.customerId === customer.id)
        .filter((j) => (statusFilter === 'ALL' ? true : j.status === statusFilter)),
    [state.jobs, customer.id, statusFilter]
  );

  const handleSubmit = (publishImmediately: boolean) => {
    setFormError(null);
    if (customer.accountStatus !== 'ACTIVE') {
      setFormError(
        isAr
          ? 'حسابك معلق حالياً ولا يمكن نشر طلبات جديدة.'
          : 'Your account is suspended and cannot publish new requests.'
      );
      return;
    }
    if (title.trim().length < 3 || description.trim().length < 5 || addressDetails.trim().length < 3) {
      setFormError(
        isAr
          ? 'يرجى استكمال عنوان الطلب والوصف وتفاصيل الموقع بشكل واضح.'
          : 'Please complete the request title, description, and address details.'
      );
      return;
    }
    onCreateJob({
      craftId: selectedCategory.id,
      activityType: effectiveActivity,
      regionId: selectedRegion.id,
      lat: selectedRegion.center.lat,
      lng: selectedRegion.center.lng,
      addressDetails,
      title,
      description,
      budgetText,
      publishImmediately,
    });
    setTitle('');
    setDescription('');
    setAddressDetails('');
    setBudgetText('');
    onTabChange('jobs');
  };

  const isSuspended = customer.accountStatus !== 'ACTIVE';

  return (
    <div className="space-y-6">
      {/* Suspension Notice (Read-Only State) */}
      {isSuspended && (
        <div
          role="alert"
          data-testid="customer-suspension-banner"
          className="bg-red-50/80 border border-red-200 rounded-xl p-4 flex items-start gap-3"
        >
          <ShieldAlert className="w-5 h-5 text-[#B91C1C] shrink-0 mt-0.5" />
          <div className="space-y-1">
            <h2 className="text-sm font-bold text-[#B91C1C]">
              {isAr ? 'الحساب معلق مؤقتاً — وضع القراءة فقط' : 'Account Suspended — Read-Only Mode'}
            </h2>
            <p className="text-xs text-stone-700">
              {customer.suspensionReasonVisible ||
                (isAr
                  ? 'تم تعليق هذا الحساب بواسطة إدارة المنصة.'
                  : 'This account has been suspended by platform operations.')}
            </p>
            <p className="text-xs text-stone-500">
              {isAr
                ? 'يمكنك الاطلاع على طلباتك السابقة وسجل المحفظة والمحادثات للقراءة فقط، ولا يمكن إنشاء طلبات جديدة أو إرسال رسائل.'
                : 'You retain read-only access to past jobs, wallet ledger, and chat transcripts. Publishing new requests and sending messages are disabled.'}
            </p>
          </div>
        </div>
      )}

      {/* Workspace Section Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-200 pb-3">
        <div className="flex items-center gap-1 p-1 bg-stone-200/70 rounded-lg max-w-full overflow-x-auto">
          <button
            type="button"
            onClick={() => onTabChange('request')}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap ${
              activeTab === 'request'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? 'إنشاء طلب جديد' : 'New Request Card'}
          </button>
          <button
            type="button"
            onClick={() => onTabChange('jobs')}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap ${
              activeTab === 'jobs'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? 'طلباتي والمطابقات' : 'My Jobs & Matches'} (
            <span className="font-mono-num">
              {state.jobs.filter((j) => j.customerId === customer.id).length}
            </span>
            )
          </button>
          <button
            type="button"
            onClick={() => onTabChange('wallet')}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap ${
              activeTab === 'wallet'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? 'المحفظة التشغيلية' : 'Operational Wallet'}
          </button>
        </div>

        <div className="flex items-center gap-3 text-xs text-stone-600">
          <span>
            {isAr ? 'الرصيد المتاح' : 'Available'}:{' '}
            <strong className="font-mono-num text-[#14171A]">
              {formatEgp(wallet.availableBalanceEgp, locale)}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            {isAr ? 'المحجوز' : 'Reserved'}:{' '}
            <strong className="font-mono-num text-[#B45309]">
              {formatEgp(wallet.reservedBalanceEgp, locale)}
            </strong>
          </span>
        </div>
      </div>

      {/* TAB 1: New Job Request Card Builder */}
      {activeTab === 'request' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <section className="lg:col-span-7 bg-white border border-stone-200 rounded-xl p-6 space-y-5">
            <div>
              <h2 className="text-lg font-bold text-[#14171A]">
                {isAr ? 'بطاقة طلب خدمة أو منتج' : 'Create Job Request Card'}
              </h2>
              <p className="text-xs text-stone-500 mt-1">
                {isAr
                  ? 'يتم تثبيت رسوم المطابقة ونافذة الطلب عند النشر دون أي تغيير لاحق.'
                  : 'Match fees and open-window duration are captured as an immutable snapshot on publish.'}
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label
                  htmlFor="job-category-select"
                  className="block text-xs font-semibold text-stone-700 mb-1.5"
                >
                  {isAr ? 'الفئة / التخصص' : 'Service Category'}
                </label>
                <select
                  id="job-category-select"
                  value={craftId}
                  onChange={(e) => setCraftId(e.target.value)}
                  disabled={isSuspended}
                  className="w-full px-3 py-2 text-sm bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
                >
                  {activeCategories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {isAr ? cat.nameAr : cat.nameEn}
                      {cat.parentId ? (isAr ? ' (فرعي)' : ' (Sub)') : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="job-activity-select"
                  className="block text-xs font-semibold text-stone-700 mb-1.5"
                >
                  {isAr ? 'نوع النشاط (أحادي لكل طلب)' : 'Activity Type (Atomic)'}
                </label>
                <select
                  id="job-activity-select"
                  value={effectiveActivity}
                  onChange={(e) => setActivityType(e.target.value as JobActivityType)}
                  disabled={
                    isSuspended || selectedCategory?.activityApplicability !== 'BOTH'
                  }
                  className="w-full px-3 py-2 text-sm bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
                >
                  {(selectedCategory?.activityApplicability === 'SERVICES' ||
                    selectedCategory?.activityApplicability === 'BOTH') && (
                    <option value="SERVICES">{labelActivityType('SERVICES', locale)}</option>
                  )}
                  {(selectedCategory?.activityApplicability === 'PRODUCTS_AND_GOODS' ||
                    selectedCategory?.activityApplicability === 'BOTH') && (
                    <option value="PRODUCTS_AND_GOODS">
                      {labelActivityType('PRODUCTS_AND_GOODS', locale)}
                    </option>
                  )}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label
                  htmlFor="job-region-select"
                  className="block text-xs font-semibold text-stone-700 mb-1.5"
                >
                  {isAr ? 'المنطقة الإدارية' : 'Service Region'}
                </label>
                <select
                  id="job-region-select"
                  value={regionId}
                  onChange={(e) => setRegionId(e.target.value)}
                  disabled={isSuspended}
                  className="w-full px-3 py-2 text-sm bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
                >
                  {state.regions.map((reg) => (
                    <option key={reg.id} value={reg.id}>
                      {isAr
                        ? `${reg.nameAr} — ${reg.governorateAr}`
                        : `${reg.nameEn} — ${reg.governorateEn}`}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="job-budget-input"
                  className="block text-xs font-semibold text-stone-700 mb-1.5"
                >
                  {isAr ? 'الميزانية التقديرية (اختياري)' : 'Estimated Budget (Optional)'}
                </label>
                <input
                  id="job-budget-input"
                  type="text"
                  value={budgetText}
                  onChange={(e) => setBudgetText(e.target.value)}
                  disabled={isSuspended}
                  placeholder={isAr ? 'مثال: 400 - 600 ج.م' : 'e.g. 400 - 600 EGP'}
                  className="w-full px-3 py-2 text-sm bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="job-title-input"
                className="block text-xs font-semibold text-stone-700 mb-1.5"
              >
                {isAr ? 'عنوان الطلب' : 'Request Title'}
              </label>
              <input
                id="job-title-input"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                disabled={isSuspended}
                placeholder={
                  isAr
                    ? 'مثال: إصلاح تسريب مياه في حوض المطبخ وتغيير السيفون'
                    : 'e.g. Repair kitchen sink leak and replace trap'
                }
                className="w-full px-3 py-2 text-sm bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
              />
            </div>

            <div>
              <label
                htmlFor="job-address-input"
                className="block text-xs font-semibold text-stone-700 mb-1.5"
              >
                {isAr ? 'تفاصيل العنوان (يُكشف كاملاً بعد المطابقة)' : 'Address Details'}
              </label>
              <input
                id="job-address-input"
                type="text"
                value={addressDetails}
                onChange={(e) => setAddressDetails(e.target.value)}
                disabled={isSuspended}
                placeholder={
                  isAr
                    ? 'رقم العمارة، اسم الشارع، الدور وأقرب علامة مميزة'
                    : 'Building no., street name, floor, nearest landmark'
                }
                className="w-full px-3 py-2 text-sm bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
              />
            </div>

            <div>
              <label
                htmlFor="job-description-input"
                className="block text-xs font-semibold text-stone-700 mb-1.5"
              >
                {isAr ? 'وصف المشكلة أو المواصفات المطلوبة' : 'Detailed Description'}
              </label>
              <textarea
                id="job-description-input"
                rows={4}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                disabled={isSuspended}
                placeholder={
                  isAr
                    ? 'اشرح العطل أو المطلوب بالتفصيل والوقت المناسب للزيارة...'
                    : 'Describe the issue, required tools/parts, and preferred timing...'
                }
                className="w-full px-3 py-2 text-sm bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
              />
            </div>

            {formError && (
              <p className="text-xs text-[#B91C1C]" role="alert">
                {formError}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-3 pt-2">
              <button
                type="button"
                disabled={isSuspended}
                onClick={() => handleSubmit(true)}
                className="px-5 py-2.5 text-sm font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-2 whitespace-nowrap"
              >
                <PlusCircle className="w-4 h-4" />
                <span>{isAr ? 'نشر الطلب وحجز الرسوم' : 'Publish & Reserve Fee'}</span>
              </button>
              <button
                type="button"
                disabled={isSuspended}
                onClick={() => handleSubmit(false)}
                className="px-4 py-2.5 text-sm font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg disabled:opacity-40 whitespace-nowrap"
              >
                {isAr ? 'حفظ كمسودة' : 'Save as Draft'}
              </button>
            </div>
          </section>

          {/* Live Commercial Snapshot Preview */}
          <aside className="lg:col-span-5 bg-white border border-stone-200 rounded-xl p-6 space-y-5">
            <div>
              <h3 className="text-sm font-bold text-[#14171A]">
                {isAr ? 'معاينة اللقطة التجارية للطلب' : 'Commercial Snapshot Preview'}
              </h3>
              <p className="text-xs text-stone-500 mt-1">
                {isAr
                  ? 'يتم حجز صافي الرسوم مؤقتاً ولا يُخصم إلا عند قبول أول مقدم خدمة مؤهل.'
                  : 'Net fee is temporarily reserved and charged only upon first valid match.'}
              </p>
            </div>

            {previewSnapshot && (
              <dl className="divide-y divide-stone-100 text-sm">
                <div className="py-2.5 flex items-center justify-between gap-2">
                  <dt className="text-stone-600">{isAr ? 'رسوم مطابقة العميل' : 'Customer Gross Fee'}</dt>
                  <dd className="font-mono-num font-semibold text-[#14171A]" data-testid="preview-customer-fee">
                    {formatEgp(previewSnapshot.customerGrossFeeEgp, locale)}
                  </dd>
                </div>
                <div className="py-2.5 flex items-center justify-between gap-2">
                  <dt className="text-stone-600">{isAr ? 'مصدر التسعير' : 'Fee Resolver Scope'}</dt>
                  <dd className="text-xs font-medium text-stone-700">
                    {labelFeeScope(previewSnapshot.customerResolverScope, locale)}
                  </dd>
                </div>
                <div className="py-2.5 flex items-center justify-between gap-2">
                  <dt className="text-stone-600">{isAr ? 'التغطية الترويجية التلقائية' : 'Auto Promo Credit'}</dt>
                  <dd className="font-mono-num font-semibold text-[#15803D]">
                    {promoPreview.coverageEgp > 0
                      ? `-${formatEgp(promoPreview.coverageEgp, locale)} (${promoPreview.credit?.code})`
                      : formatEgp(0, locale)}
                  </dd>
                </div>
                <div className="py-2.5 flex items-center justify-between gap-2">
                  <dt className="font-semibold text-[#14171A]">
                    {isAr ? 'المبلغ المحجوز من المحفظة' : 'Net Wallet Reservation'}
                  </dt>
                  <dd className="font-mono-num font-bold text-[#0F766E] text-base">
                    {formatEgp(promoPreview.netDueEgp, locale)}
                  </dd>
                </div>
                <div className="py-2.5 flex items-center justify-between gap-2">
                  <dt className="text-stone-600">{isAr ? 'نافذة فتح الطلب' : 'Open Window Duration'}</dt>
                  <dd className="font-mono-num text-stone-800">
                    {previewSnapshot.openWindowMinutes} {isAr ? 'دقيقة' : 'min'}
                  </dd>
                </div>
                <div className="py-2.5 flex items-center justify-between gap-2">
                  <dt className="text-stone-600">
                    {isAr ? 'مقدمو الخدمة المؤهلون الآن' : 'Eligible Providers Nearby'}
                  </dt>
                  <dd
                    data-testid="preview-eligible-count"
                    className={`font-mono-num font-bold ${
                      eligibleProvidersPreview.length > 0 ? 'text-[#15803D]' : 'text-[#B45309]'
                    }`}
                  >
                    {eligibleProvidersPreview.length}
                  </dd>
                </div>
              </dl>
            )}

            {eligibleProvidersPreview.length === 0 && (
              <div className="p-3.5 rounded-lg bg-amber-50/70 border border-amber-200 text-xs text-stone-700 leading-relaxed">
                {isAr
                  ? 'تنبيه: لا يوجد حالياً مقدمو خدمة متاحون ومؤهلون في هذه الفئة والمنطقة. عند النشر سينتهي الطلب تلقائياً ويُعاد فك الحجز المالي فوراً بدون أي خصم.'
                  : 'Notice: Zero eligible providers currently match this category & region. Publishing will immediately expire the request and release your reservation at 0 EGP cost.'}
              </div>
            )}

            {wallet.availableBalanceEgp < promoPreview.netDueEgp && (
              <div className="p-3.5 rounded-lg bg-red-50/70 border border-red-200 text-xs text-[#B91C1C]">
                {isAr
                  ? 'رصيدك المتاح غير كافٍ. يرجى شحن المحفظة التشغيلية أولاً.'
                  : 'Insufficient available balance. Please top up your operational wallet first.'}
              </div>
            )}
          </aside>
        </div>
      )}

      {/* TAB 2: My Jobs & Matches */}
      {activeTab === 'jobs' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? 'سجل طلباتي وحالة المطابقات' : 'My Requests & Matches'}
            </h2>
            <div className="flex items-center gap-1 p-1 bg-stone-200/70 rounded-lg max-w-full overflow-x-auto">
              {(['ALL', 'OPEN', 'MATCHED', 'DRAFT', 'EXPIRED'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setStatusFilter(st)}
                  className={`px-2.5 py-1 text-xs font-semibold rounded-md whitespace-nowrap ${
                    statusFilter === st
                      ? 'bg-white text-[#14171A] shadow-xs'
                      : 'text-stone-600 hover:text-[#14171A]'
                  }`}
                >
                  {st === 'ALL' ? (isAr ? 'الكل' : 'All') : labelJobStatus(st, locale)}
                </button>
              ))}
            </div>
          </div>

          {myJobs.length === 0 ? (
            <div className="bg-white border border-stone-200 rounded-xl p-10 text-center space-y-3">
              <p className="text-sm text-stone-500">
                {isAr ? 'لا توجد طلبات مطابقة للتصفية الحالية.' : 'No requests match the selected filter.'}
              </p>
              <button
                type="button"
                onClick={() => onTabChange('request')}
                className="px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg"
              >
                {isAr ? 'إنشاء طلب جديد' : 'Create New Request'}
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {myJobs.map((job) => {
                const cat = state.categories.find((c) => c.id === job.craftId);
                const reg = state.regions.find((r) => r.id === job.regionId);
                const match = state.matches.find((m) => m.jobId === job.id);
                const matchedProvider = match
                  ? state.providers.find((p) => p.id === match.providerId)
                  : null;
                const reservation = state.reservations.find((r) => r.jobId === job.id);

                return (
                  <article
                    key={job.id}
                    data-testid={`customer-job-${job.id}`}
                    className="bg-white border border-stone-200 rounded-xl p-5 space-y-3"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <h3 className="text-base font-bold text-[#14171A]">{job.title}</h3>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
                          <span className={`font-semibold ${statusColorClass(job.status)}`}>
                            {labelJobStatus(job.status, locale)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{isAr ? cat?.nameAr : cat?.nameEn}</span>
                          <span aria-hidden="true">·</span>
                          <span>{labelActivityType(job.activityType, locale)}</span>
                          <span aria-hidden="true">·</span>
                          <span>{isAr ? reg?.nameAr : reg?.nameEn}</span>
                          {job.budgetText && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono-num">{job.budgetText}</span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {job.status === 'DRAFT' && (
                          <button
                            type="button"
                            disabled={isSuspended}
                            onClick={() => onPublishDraft(job.id)}
                            className="px-3.5 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 whitespace-nowrap"
                          >
                            {isAr ? 'نشر الطلب الآن' : 'Publish Now'}
                          </button>
                        )}
                        {match && (
                          <button
                            type="button"
                            onClick={() => onOpenMatch(match)}
                            className="px-3.5 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                          >
                            <MessageSquare className="w-3.5 h-3.5" />
                            <span>{isAr ? 'المحادثة والتقييم' : 'Chat & Review'}</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <p className="text-sm text-stone-600 leading-relaxed">{job.description}</p>

                    <div className="pt-3 border-t border-stone-100 flex flex-wrap items-center justify-between gap-2 text-xs text-stone-500">
                      <div className="flex flex-wrap items-center gap-2">
                        {job.snapshot ? (
                          <>
                            <span>
                              {isAr ? 'رسوم اللقطة المثبتة' : 'Snapshotted Fee'}:{' '}
                              <strong className="font-mono-num text-[#14171A]">
                                {formatEgp(job.snapshot.customerGrossFeeEgp, locale)}
                              </strong>
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {labelFeeScope(job.snapshot.customerResolverScope, locale)}
                            </span>
                          </>
                        ) : (
                          <span>{isAr ? 'مسودة قبل النشر' : 'Draft — not yet snapshotted'}</span>
                        )}
                        {reservation && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>
                              {isAr ? 'الحجز' : 'Hold'}:{' '}
                              <span className="font-mono-num">
                                {formatEgp(reservation.reservedAmountEgp, locale)} ({reservation.status})
                              </span>
                            </span>
                          </>
                        )}
                      </div>

                      <div className="font-mono-num">
                        {job.status === 'OPEN' && (
                          <span className="text-[#B45309] font-semibold">
                            {isAr ? 'المتبقي' : 'Expires in'}:{' '}
                            {formatRemainingMinutes(job.expiresAt, nowMs, locale)}
                          </span>
                        )}
                        {job.status === 'MATCHED' && matchedProvider && (
                          <span className="text-[#15803D] font-semibold">
                            {isAr ? matchedProvider.fullNameAr : matchedProvider.fullNameEn}
                          </span>
                        )}
                        {job.status === 'EXPIRED' && (
                          <span className="text-[#B91C1C]">
                            {job.expiredReason === 'NO_ELIGIBLE_PROVIDERS'
                              ? isAr
                                ? 'لا يوجد مقدمو خدمة مؤهلون (تم فك الحجز)'
                                : 'No eligible providers (hold released)'
                              : isAr
                              ? 'انتهت نافذة الطلب (تم فك الحجز)'
                              : 'Open window elapsed (hold released)'}
                          </span>
                        )}
                        {job.status === 'DRAFT' && (
                          <span>{formatDateTime(job.createdAt, locale)}</span>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: Operational Wallet */}
      {activeTab === 'wallet' && (
        <WalletPanel
          state={state}
          userId={customer.id}
          accountStatus={customer.accountStatus}
          locale={locale}
          onTopUp={onTopUp}
        />
      )}
    </div>
  );
};
