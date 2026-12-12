import React, { useMemo, useState } from 'react';
import { RefreshCw, Search, ShieldCheck, ShieldOff } from 'lucide-react';
import type {
  AccountStatus,
  ActivityType,
  AdminKycAction,
  CorrectionFieldKey,
  FeeResolverScope,
  FeeSide,
  JobActivityType,
  Locale,
  MarketplaceState,
  PlatformSettings,
  PromotionTargetRole,
  ProviderType,
} from '../domain/types';
import {
  formatDateTime,
  formatEgp,
  labelAccountStatus,
  labelActivityType,
  labelCorrectionField,
  labelFeeScope,
  labelKycStatus,
  labelProviderType,
  statusColorClass,
} from '../i18n/translations';

export type AdminTab = 'kyc' | 'accounts' | 'fees' | 'ops' | 'audit';

interface AdminWorkspaceProps {
  state: MarketplaceState;
  activeTab: AdminTab;
  onTabChange: (tab: AdminTab) => void;
  locale: Locale;
  onReviewKyc: (payload: {
    providerId: string;
    action: AdminKycAction;
    reason?: string;
    requestedFields?: Partial<Record<CorrectionFieldKey, string>>;
  }) => void;
  onSetAccountStatus: (payload: {
    targetRole: 'CUSTOMER' | 'PROVIDER';
    userId: string;
    nextStatus: AccountStatus;
    visibleReason: string;
    internalNote: string;
  }) => void;
  onUpsertFeeConfig: (payload: {
    side: FeeSide;
    scope: FeeResolverScope;
    categoryId: string | null;
    activityType: JobActivityType | null;
    amountEgp: number;
  }) => void;
  onUpdateCategory: (payload: {
    categoryId: string;
    activityApplicability: ActivityType;
    openWindowMinutes: number | null;
    isActive: boolean;
  }) => void;
  onUpdateSettings: (payload: Partial<PlatformSettings>) => void;
  onDecideCategoryRequest: (
    requestId: string,
    decision: 'APPROVED' | 'REJECTED',
    adminNote: string
  ) => void;
  onDecideReclassification: (
    requestId: string,
    action: 'APPROVE' | 'REJECT',
    note: string
  ) => void;
  onAdminInitiateReclassification: (payload: {
    providerId: string;
    targetProviderType: ProviderType;
    targetActivityType: ActivityType;
    reason: string;
  }) => void;
  onGrantPromo: (payload: {
    userId: string;
    code: string;
    titleAr: string;
    titleEn: string;
    targetRole: PromotionTargetRole;
    discountType: 'FREE_MATCH' | 'FIXED_EGP';
    valueEgp: number;
    validDays: number;
  }) => void;
  onToggleReviewVisibility: (reviewId: string, hide: boolean, note: string) => void;
  onRunMaintenance: () => void;
}

const CORRECTION_FIELDS: CorrectionFieldKey[] = [
  'base_location_address',
  'national_id_back_url',
  'national_id_front_url',
  'base_location',
];

export const AdminWorkspace: React.FC<AdminWorkspaceProps> = ({
  state,
  activeTab,
  onTabChange,
  locale,
  onReviewKyc,
  onSetAccountStatus,
  onUpsertFeeConfig,
  onUpdateCategory,
  onUpdateSettings,
  onDecideCategoryRequest,
  onDecideReclassification,
  onAdminInitiateReclassification,
  onGrantPromo,
  onToggleReviewVisibility,
  onRunMaintenance,
}) => {
  const isAr = locale === 'ar';

  // KYC Review state
  const [selectedProviderId, setSelectedProviderId] = useState<string>(
    state.providers.find((p) => p.kycStatus === 'PENDING_REVIEW')?.id ??
      state.providers[0]?.id ??
      ''
  );
  const [kycReason, setKycReason] = useState('');
  const [corrFieldChecks, setCorrFieldChecks] = useState<Partial<Record<CorrectionFieldKey, boolean>>>({
    base_location_address: true,
    national_id_back_url: true,
  });
  const [corrFieldNotes, setCorrFieldNotes] = useState<Partial<Record<CorrectionFieldKey, string>>>({
    base_location_address: isAr ? 'يرجى كتابة رقم العمارة والدور' : 'Please include building & floor number',
    national_id_back_url: isAr ? 'الصورة غير واضحة — أعد الرفع' : 'Photo blurry — please re-upload',
  });

  // Account Control Plane state
  const [acpReason, setAcpReason] = useState('');
  const [acpInternalNote, setAcpInternalNote] = useState('');

  // Fee Config state
  const [feeSide, setFeeSide] = useState<FeeSide>('CUSTOMER');
  const [feeScope, setFeeScope] = useState<FeeResolverScope>('CATEGORY_OVERRIDE');
  const [feeCategoryId, setFeeCategoryId] = useState<string>('cat_plumbing');
  const [feeActivityType, setFeeActivityType] = useState<JobActivityType>('SERVICES');
  const [feeAmount, setFeeAmount] = useState<string>('35');

  // Platform Settings state
  const [openWinInput, setOpenWinInput] = useState(String(state.settings.jobOpenWindowMinutes));
  const [maxWinInput, setMaxWinInput] = useState(String(state.settings.maxOpenWindowMinutes));
  const [commWinInput, setCommWinInput] = useState(String(state.settings.communicationWindowHours));
  const [minTopUpInput, setMinTopUpInput] = useState(String(state.settings.minTopUpEgp));

  // Grant Promo state
  const [promoUserId, setPromoUserId] = useState<string>('cust_nour');
  const [promoCode, setPromoCode] = useState('SPRING15');
  const [promoValue, setPromoValue] = useState('15');

  // Audit search
  const [auditQuery, setAuditQuery] = useState('');

  const selectedProvider =
    state.providers.find((p) => p.id === selectedProviderId) ?? state.providers[0];

  const kpis = useMemo(() => {
    const openJobs = state.jobs.filter((j) => j.status === 'OPEN').length;
    const matchedJobs = state.matches.length;
    const pendingKyc = state.providers.filter((p) => p.kycStatus === 'PENDING_REVIEW').length;
    const suspendedAccounts =
      state.customers.filter((c) => c.accountStatus === 'SUSPENDED').length +
      state.providers.filter((p) => p.accountStatus === 'SUSPENDED').length;
    return { openJobs, matchedJobs, pendingKyc, suspendedAccounts };
  }, [state.jobs, state.matches, state.providers, state.customers]);

  const filteredAudit = useMemo(() => {
    const q = auditQuery.trim().toLowerCase();
    if (!q) return state.auditLogs;
    return state.auditLogs.filter(
      (log) =>
        log.action.toLowerCase().includes(q) ||
        log.summaryEn.toLowerCase().includes(q) ||
        log.summaryAr.toLowerCase().includes(q) ||
        log.targetId.toLowerCase().includes(q)
    );
  }, [state.auditLogs, auditQuery]);

  const handleRequestCorrection = () => {
    if (!selectedProvider) return;
    const requestedFields: Partial<Record<CorrectionFieldKey, string>> = {};
    for (const key of CORRECTION_FIELDS) {
      if (corrFieldChecks[key]) {
        requestedFields[key] =
          corrFieldNotes[key]?.trim() ||
          (isAr ? 'مطلوب مراجعة وتصحيح هذا الحقل' : 'Please review and correct this field');
      }
    }
    onReviewKyc({
      providerId: selectedProvider.id,
      action: 'REQUEST_CORRECTION',
      reason: kycReason,
      requestedFields,
    });
    setKycReason('');
  };

  return (
    <div className="space-y-6">
      {/* Real Operational KPI Strip */}
      <div className="bg-white border border-stone-200 rounded-xl grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x rtl:lg:divide-x-reverse divide-stone-200">
        <div className="p-4">
          <p className="text-xs text-stone-500">{isAr ? 'طلبات مفتوحة الآن' : 'Open Requests'}</p>
          <p className="mt-1 text-2xl font-bold font-mono-num text-[#14171A]">{kpis.openJobs}</p>
        </div>
        <div className="p-4">
          <p className="text-xs text-stone-500">{isAr ? 'إجمالي المطابقات' : 'Completed Matches'}</p>
          <p className="mt-1 text-2xl font-bold font-mono-num text-[#15803D]">{kpis.matchedJobs}</p>
        </div>
        <div className="p-4">
          <p className="text-xs text-stone-500">{isAr ? 'ملفات توثيق معلقة' : 'Pending KYC Queue'}</p>
          <p className="mt-1 text-2xl font-bold font-mono-num text-[#B45309]">{kpis.pendingKyc}</p>
        </div>
        <div className="p-4">
          <p className="text-xs text-stone-500">{isAr ? 'حسابات موقوفة' : 'Suspended Accounts'}</p>
          <p className="mt-1 text-2xl font-bold font-mono-num text-[#B91C1C]">
            {kpis.suspendedAccounts}
          </p>
        </div>
      </div>

      {/* Admin Sub-Navigation */}
      <div className="flex items-center gap-1 p-1 bg-stone-200/70 rounded-lg w-fit max-w-full overflow-x-auto">
        {(
          [
            { id: 'kyc', ar: 'مراجعة التوثيق KYC', en: 'KYC Review Queue' },
            { id: 'accounts', ar: 'إدارة الحسابات', en: 'Account Control' },
            { id: 'fees', ar: 'الفئات والرسوم', en: 'Categories & Fees' },
            { id: 'ops', ar: 'الاعتمادات والصيانة', en: 'Approvals & Ops' },
            { id: 'audit', ar: 'سجل التدقيق', en: 'Audit Log' },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => onTabChange(tab.id)}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap ${
              activeTab === tab.id
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? tab.ar : tab.en}
          </button>
        ))}
      </div>

      {/* TAB 1: KYC Review Queue */}
      {activeTab === 'kyc' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Provider Queue List */}
          <section className="lg:col-span-5 bg-white border border-stone-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-stone-200">
              <h2 className="text-sm font-bold text-[#14171A]">
                {isAr ? 'قائمة مقدمي الخدمة' : 'Providers KYC Directory'}
              </h2>
            </div>
            <div className="divide-y divide-stone-100">
              {state.providers.map((prov) => {
                const isSelected = prov.id === selectedProvider?.id;
                const openTask = state.kycTasks.find(
                  (t) => t.providerId === prov.id && t.status === 'OPEN'
                );
                return (
                  <button
                    key={prov.id}
                    type="button"
                    onClick={() => setSelectedProviderId(prov.id)}
                    className={`w-full text-start px-4 py-3.5 hover:bg-stone-50 ${
                      isSelected ? 'bg-teal-50/50' : 'bg-white'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-bold text-[#14171A]">
                        {isAr ? prov.fullNameAr : prov.fullNameEn}
                      </span>
                      <span className={`text-xs font-semibold ${statusColorClass(prov.kycStatus)}`}>
                        {labelKycStatus(prov.kycStatus, locale)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500 mt-1">
                      <span>{labelProviderType(prov.providerType, locale)}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-num">
                        {isAr ? `الجولة ${prov.reviewRound}` : `Round ${prov.reviewRound}`}
                      </span>
                      {openTask && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-[#B45309] font-semibold">
                            {isAr ? 'بانتظار التصحيح' : 'Correction Open'}
                          </span>
                        </>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          {/* KYC Action Workspace */}
          {selectedProvider && (
            <section className="lg:col-span-7 bg-white border border-stone-200 rounded-xl p-5 space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-stone-100 pb-4">
                <div>
                  <h2 className="text-base font-bold text-[#14171A]">
                    {isAr ? selectedProvider.fullNameAr : selectedProvider.fullNameEn}
                  </h2>
                  <p className="text-xs text-stone-500 mt-0.5">
                    <span className={`font-semibold ${statusColorClass(selectedProvider.kycStatus)}`}>
                      {labelKycStatus(selectedProvider.kycStatus, locale)}
                    </span>
                    {' · '}
                    <span className="font-mono-num">
                      {isAr ? `جولة المراجعة #${selectedProvider.reviewRound}` : `Review Round #${selectedProvider.reviewRound}`}
                    </span>
                    {' · '}
                    <span dir="ltr" className="font-mono-num">
                      {selectedProvider.phone}
                    </span>
                  </p>
                </div>
              </div>

              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs bg-stone-50 border border-stone-200 rounded-lg p-3.5">
                <div>
                  <dt className="text-stone-500">{isAr ? 'العنوان المسجل' : 'Base Address'}</dt>
                  <dd className="font-medium text-[#14171A] mt-0.5">
                    {selectedProvider.baseLocationAddress}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500">{isAr ? 'الإحداثيات' : 'Coordinates'}</dt>
                  <dd className="font-mono-num text-[#14171A] mt-0.5">
                    {selectedProvider.baseLocation.lat.toFixed(4)},{' '}
                    {selectedProvider.baseLocation.lng.toFixed(4)}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500">{isAr ? 'وجه البطاقة' : 'National ID Front'}</dt>
                  <dd className="font-mono-num text-stone-700 mt-0.5 break-all">
                    {selectedProvider.nationalIdFrontUrl}
                  </dd>
                </div>
                <div>
                  <dt className="text-stone-500">{isAr ? 'ظهر البطاقة' : 'National ID Back'}</dt>
                  <dd className="font-mono-num text-stone-700 mt-0.5 break-all">
                    {selectedProvider.nationalIdBackUrl}
                  </dd>
                </div>
              </dl>

              {/* Guided Correction Field Selector */}
              <div className="space-y-3 border-t border-stone-100 pt-4">
                <h3 className="text-xs font-bold text-[#14171A]">
                  {isAr
                    ? 'طلب تصحيح حقول محددة (REQUEST_CORRECTION)'
                    : 'Request Field-Level Corrections (REQUEST_CORRECTION)'}
                </h3>
                <div className="space-y-2">
                  {CORRECTION_FIELDS.map((fieldKey) => (
                    <div
                      key={fieldKey}
                      className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center"
                    >
                      <label className="sm:col-span-5 flex items-center gap-2 text-xs text-stone-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={Boolean(corrFieldChecks[fieldKey])}
                          onChange={(e) =>
                            setCorrFieldChecks((prev) => ({
                              ...prev,
                              [fieldKey]: e.target.checked,
                            }))
                          }
                          className="accent-[#0F766E]"
                        />
                        <span>{labelCorrectionField(fieldKey, locale)}</span>
                      </label>
                      <input
                        type="text"
                        aria-label={`${labelCorrectionField(fieldKey, locale)} reason`}
                        disabled={!corrFieldChecks[fieldKey]}
                        value={corrFieldNotes[fieldKey] ?? ''}
                        onChange={(e) =>
                          setCorrFieldNotes((prev) => ({
                            ...prev,
                            [fieldKey]: e.target.value,
                          }))
                        }
                        placeholder={isAr ? 'سبب التصحيح...' : 'Correction instruction...'}
                        className="sm:col-span-7 px-2.5 py-1.5 text-xs border border-stone-300 rounded-lg disabled:bg-stone-100"
                      />
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <label
                  htmlFor="admin-kyc-reason"
                  className="block text-xs font-semibold text-stone-700 mb-1"
                >
                  {isAr
                    ? 'ملاحظة / سبب القرار (إلزامي للرفض أو التعليق أو التأخير)'
                    : 'Decision Note / Reason (Required for Reject, Suspend, or Delay)'}
                </label>
                <input
                  id="admin-kyc-reason"
                  type="text"
                  value={kycReason}
                  onChange={(e) => setKycReason(e.target.value)}
                  placeholder={
                    isAr
                      ? 'اكتب سبب القرار الإداري أو سبب التأخير...'
                      : 'Enter reason for rejection, suspension, or delay...'
                  }
                  className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() =>
                    onReviewKyc({
                      providerId: selectedProvider.id,
                      action: 'APPROVE',
                      reason: kycReason,
                    })
                  }
                  className="px-3.5 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg whitespace-nowrap"
                >
                  {isAr ? 'اعتماد التوثيق' : 'Approve KYC'}
                </button>
                <button
                  type="button"
                  onClick={handleRequestCorrection}
                  className="px-3 py-2 text-xs font-semibold text-[#B45309] bg-amber-50 border border-amber-300 hover:bg-amber-100 rounded-lg whitespace-nowrap"
                >
                  {isAr ? 'طلب تصحيح الحقول' : 'Request Correction'}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onReviewKyc({
                      providerId: selectedProvider.id,
                      action: 'SET_DELAY_REASON',
                      reason: kycReason || (isAr ? 'مراجعة أمنية إضافية' : 'Extended document check'),
                    })
                  }
                  className="px-3 py-2 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg whitespace-nowrap"
                >
                  {isAr ? 'سبب تأخير' : 'Set Delay'}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onReviewKyc({
                      providerId: selectedProvider.id,
                      action: 'REJECT',
                      reason: kycReason,
                    })
                  }
                  className="px-3 py-2 text-xs font-semibold text-[#B91C1C] bg-white border border-red-200 hover:bg-red-50 rounded-lg whitespace-nowrap"
                >
                  {isAr ? 'رفض' : 'Reject'}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onReviewKyc({
                      providerId: selectedProvider.id,
                      action: 'SUSPEND',
                      reason: kycReason,
                    })
                  }
                  className="px-3 py-2 text-xs font-semibold text-[#B91C1C] bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg whitespace-nowrap"
                >
                  {isAr ? 'تعليق التوثيق' : 'Suspend KYC'}
                </button>
              </div>
            </section>
          )}
        </div>
      )}

      {/* TAB 2: Account Control Plane (ACP v1.3.6) */}
      {activeTab === 'accounts' && (
        <div className="space-y-4">
          <div className="bg-white border border-stone-200 rounded-xl p-5 grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label htmlFor="acp-visible-reason" className="block text-xs font-semibold text-stone-700 mb-1">
                {isAr ? 'سبب التعليق الظاهر للمستخدم' : 'User-Visible Suspension Reason'}
              </label>
              <input
                id="acp-visible-reason"
                type="text"
                value={acpReason}
                onChange={(e) => setAcpReason(e.target.value)}
                placeholder={
                  isAr
                    ? 'مثال: مراجعة أمنية مؤقتة على طلبات الحساب'
                    : 'e.g. Temporary policy review on account activity'
                }
                className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg"
              />
            </div>
            <div>
              <label htmlFor="acp-internal-note" className="block text-xs font-semibold text-stone-700 mb-1">
                {isAr ? 'ملاحظة داخلية لفريق العمليات' : 'Internal Ops Note (Admin Only)'}
              </label>
              <input
                id="acp-internal-note"
                type="text"
                value={acpInternalNote}
                onChange={(e) => setAcpInternalNote(e.target.value)}
                placeholder={isAr ? 'تذكرة داخلية #OPS-412' : 'Internal ticket #OPS-412'}
                className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg"
              />
            </div>
          </div>

          <section className="bg-white border border-stone-200 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-stone-200">
              <h2 className="text-sm font-bold text-[#14171A]">
                {isAr
                  ? 'لوحة التحكم في حالة الحسابات (مستقلة عن حالة KYC)'
                  : 'Account Status Control Plane (Independent of KYC)'}
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-stone-50/70 border-b border-stone-200 text-xs text-stone-500">
                    <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'الاسم' : 'Account'}</th>
                    <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'الدور' : 'Role'}</th>
                    <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'حالة الحساب' : 'Status'}</th>
                    <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'السبب الظاهر' : 'Visible Reason'}</th>
                    <th className="py-2.5 px-4 text-end font-semibold">{isAr ? 'الإجراء' : 'Action'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {[
                    ...state.customers.map((c) => ({
                      id: c.id,
                      role: 'CUSTOMER' as const,
                      name: isAr ? c.fullNameAr : c.fullNameEn,
                      email: c.email,
                      status: c.accountStatus,
                      reason: c.suspensionReasonVisible,
                    })),
                    ...state.providers.map((p) => ({
                      id: p.id,
                      role: 'PROVIDER' as const,
                      name: isAr ? p.fullNameAr : p.fullNameEn,
                      email: p.email,
                      status: p.accountStatus,
                      reason: p.suspensionReasonVisible,
                    })),
                  ].map((acc) => (
                    <tr key={acc.id} className="hover:bg-stone-50/60">
                      <td className="py-3 px-4">
                        <p className="font-semibold text-[#14171A]">{acc.name}</p>
                        <p className="text-xs text-stone-500 font-mono-num">{acc.email}</p>
                      </td>
                      <td className="py-3 px-4 text-xs text-stone-600">{acc.role}</td>
                      <td className={`py-3 px-4 text-xs font-bold ${statusColorClass(acc.status)}`}>
                        {labelAccountStatus(acc.status, locale)}
                      </td>
                      <td className="py-3 px-4 text-xs text-stone-600">
                        {acc.reason || '—'}
                      </td>
                      <td className="py-3 px-4 text-end whitespace-nowrap">
                        {acc.status === 'ACTIVE' ? (
                          <button
                            type="button"
                            onClick={() =>
                              onSetAccountStatus({
                                targetRole: acc.role,
                                userId: acc.id,
                                nextStatus: 'SUSPENDED',
                                visibleReason:
                                  acpReason.trim() ||
                                  (isAr
                                    ? 'مراجعة تشغيلية مؤقتة على الحساب'
                                    : 'Temporary operational review'),
                                internalNote: acpInternalNote,
                              })
                            }
                            className="px-3 py-1.5 text-xs font-semibold text-[#B91C1C] bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg inline-flex items-center gap-1"
                          >
                            <ShieldOff className="w-3.5 h-3.5" />
                            <span>{isAr ? 'تعليق الحساب' : 'Suspend'}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              onSetAccountStatus({
                                targetRole: acc.role,
                                userId: acc.id,
                                nextStatus: 'ACTIVE',
                                visibleReason: '',
                                internalNote: acpInternalNote,
                              })
                            }
                            className="px-3 py-1.5 text-xs font-semibold text-[#15803D] bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-lg inline-flex items-center gap-1"
                          >
                            <ShieldCheck className="w-3.5 h-3.5" />
                            <span>{isAr ? 'إعادة التفعيل' : 'Reactivate'}</span>
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* TAB 3: Categories, Match Fees & Platform Settings */}
      {activeTab === 'fees' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Match Fee Config Form */}
            <section className="lg:col-span-6 bg-white border border-stone-200 rounded-xl p-5 space-y-4">
              <div>
                <h2 className="text-base font-bold text-[#14171A]">
                  {isAr ? 'تكوين رسوم المطابقة (§F.7)' : 'Match Fee Configuration (§F.7)'}
                </h2>
                <p className="text-xs text-stone-500 mt-1">
                  {isAr
                    ? 'الأولوية: تخصيص الفئة ← الفئة الأم ← افتراضي النشاط (يُتخطى لفئات BOTH) ← الافتراضي العام. يؤثر على الطلبات الجديدة فقط.'
                    : 'Precedence: Category → Parent → Activity (skipped on BOTH) → General. Affects future jobs only.'}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="fee-side-select" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'الطرف' : 'Fee Side'}
                  </label>
                  <select
                    id="fee-side-select"
                    value={feeSide}
                    onChange={(e) => setFeeSide(e.target.value as FeeSide)}
                    className="w-full px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
                  >
                    <option value="CUSTOMER">{isAr ? 'العميل (CUSTOMER)' : 'Customer'}</option>
                    <option value="PROVIDER">{isAr ? 'مقدم الخدمة (PROVIDER)' : 'Provider'}</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="fee-scope-select" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'نطاق الأولوية' : 'Resolver Scope'}
                  </label>
                  <select
                    id="fee-scope-select"
                    value={feeScope}
                    onChange={(e) => setFeeScope(e.target.value as FeeResolverScope)}
                    className="w-full px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
                  >
                    <option value="CATEGORY_OVERRIDE">
                      {labelFeeScope('CATEGORY_OVERRIDE', locale)}
                    </option>
                    <option value="ACTIVITY_DEFAULT">
                      {labelFeeScope('ACTIVITY_DEFAULT', locale)}
                    </option>
                    <option value="GENERAL_DEFAULT">
                      {labelFeeScope('GENERAL_DEFAULT', locale)}
                    </option>
                  </select>
                </div>
              </div>

              {feeScope === 'CATEGORY_OVERRIDE' && (
                <div>
                  <label htmlFor="fee-category-select" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'الفئة' : 'Target Category'}
                  </label>
                  <select
                    id="fee-category-select"
                    value={feeCategoryId}
                    onChange={(e) => setFeeCategoryId(e.target.value)}
                    className="w-full px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
                  >
                    {state.categories.map((cat) => (
                      <option key={cat.id} value={cat.id}>
                        {isAr ? cat.nameAr : cat.nameEn}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {feeScope === 'ACTIVITY_DEFAULT' && (
                <div>
                  <label htmlFor="fee-activity-select" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'نوع النشاط' : 'Activity Type'}
                  </label>
                  <select
                    id="fee-activity-select"
                    value={feeActivityType}
                    onChange={(e) => setFeeActivityType(e.target.value as JobActivityType)}
                    className="w-full px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
                  >
                    <option value="SERVICES">{labelActivityType('SERVICES', locale)}</option>
                    <option value="PRODUCTS_AND_GOODS">
                      {labelActivityType('PRODUCTS_AND_GOODS', locale)}
                    </option>
                  </select>
                </div>
              )}

              <div className="flex items-end gap-3">
                <div className="flex-1">
                  <label htmlFor="fee-amount-input" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'قيمة الرسوم (ج.م)' : 'Fee Amount (EGP)'}
                  </label>
                  <input
                    id="fee-amount-input"
                    type="number"
                    min={0}
                    max={10000}
                    value={feeAmount}
                    onChange={(e) => setFeeAmount(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono-num border border-stone-300 rounded-lg"
                  />
                </div>
                <button
                  type="button"
                  onClick={() =>
                    onUpsertFeeConfig({
                      side: feeSide,
                      scope: feeScope,
                      categoryId: feeScope === 'CATEGORY_OVERRIDE' ? feeCategoryId : null,
                      activityType: feeScope === 'ACTIVITY_DEFAULT' ? feeActivityType : null,
                      amountEgp: Number(feeAmount),
                    })
                  }
                  className="px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg whitespace-nowrap shrink-0"
                >
                  {isAr ? 'حفظ قاعدة التسعير' : 'Save Fee Rule'}
                </button>
              </div>

              <div className="pt-3 border-t border-stone-100 space-y-1.5">
                <p className="text-xs font-semibold text-stone-600">
                  {isAr ? 'القواعد النشطة حالياً' : 'Active Fee Rules'}
                </p>
                <div className="divide-y divide-stone-100 text-xs">
                  {state.feeConfigs.map((cfg) => {
                    const cat = cfg.categoryId
                      ? state.categories.find((c) => c.id === cfg.categoryId)
                      : null;
                    return (
                      <div key={cfg.id} className="py-2 flex items-center justify-between gap-2">
                        <span className="text-stone-700">
                          <strong>{cfg.side}</strong> · {labelFeeScope(cfg.scope, locale)}
                          {cat ? ` (${isAr ? cat.nameAr : cat.nameEn})` : ''}
                          {cfg.activityType ? ` (${labelActivityType(cfg.activityType, locale)})` : ''}
                        </span>
                        <span className="font-mono-num font-bold text-[#14171A]">
                          {formatEgp(cfg.amountEgp, locale)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>

            {/* Global Platform Settings */}
            <section className="lg:col-span-6 bg-white border border-stone-200 rounded-xl p-5 space-y-4">
              <div>
                <h2 className="text-base font-bold text-[#14171A]">
                  {isAr ? 'إعدادات التشغيل العالمية' : 'Global Platform Settings'}
                </h2>
                <p className="text-xs text-stone-500 mt-1">
                  {isAr
                    ? 'نافذة فتح الطلب الافتراضية (15 دقيقة افتراضياً)، الحد الأقصى، نافذة التواصل، والحد الأدنى للشحن.'
                    : 'Default open window (15 min default), provisional max cap, communication window, and minimum top-up.'}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="set-open-win" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'نافذة فتح الطلب (دقيقة)' : 'Job Open Window (min)'}
                  </label>
                  <input
                    id="set-open-win"
                    type="number"
                    min={1}
                    max={1440}
                    value={openWinInput}
                    onChange={(e) => setOpenWinInput(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono-num border border-stone-300 rounded-lg"
                  />
                </div>
                <div>
                  <label htmlFor="set-max-win" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'الحد الأقصى للنافذة (دقيقة)' : 'Max Open Window Cap (min)'}
                  </label>
                  <input
                    id="set-max-win"
                    type="number"
                    min={15}
                    max={1440}
                    value={maxWinInput}
                    onChange={(e) => setMaxWinInput(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono-num border border-stone-300 rounded-lg"
                  />
                </div>
                <div>
                  <label htmlFor="set-comm-win" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'نافذة التواصل بعد المطابقة (ساعة)' : 'Communication Window (hrs)'}
                  </label>
                  <input
                    id="set-comm-win"
                    type="number"
                    min={1}
                    max={720}
                    value={commWinInput}
                    onChange={(e) => setCommWinInput(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono-num border border-stone-300 rounded-lg"
                  />
                </div>
                <div>
                  <label htmlFor="set-min-topup" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'الحد الأدنى للشحن (ج.م)' : 'Min Wallet Top-Up (EGP)'}
                  </label>
                  <input
                    id="set-min-topup"
                    type="number"
                    min={1}
                    value={minTopUpInput}
                    onChange={(e) => setMinTopUpInput(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono-num border border-stone-300 rounded-lg"
                  />
                </div>
              </div>

              <button
                type="button"
                onClick={() =>
                  onUpdateSettings({
                    jobOpenWindowMinutes: Number(openWinInput),
                    maxOpenWindowMinutes: Number(maxWinInput),
                    communicationWindowHours: Number(commWinInput),
                    minTopUpEgp: Number(minTopUpInput),
                  })
                }
                className="px-4 py-2 text-xs font-semibold text-white bg-[#14171A] hover:bg-stone-800 rounded-lg whitespace-nowrap"
              >
                {isAr ? 'حفظ الإعدادات العالمية' : 'Save Platform Settings'}
              </button>
            </section>
          </div>

          {/* Adopted Taxonomy Table */}
          <section className="bg-white border border-stone-200 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-stone-200">
              <h2 className="text-sm font-bold text-[#14171A]">
                {isAr
                  ? 'شجرة الفئات المعتمدة وقابلية النشاط ومدة النافذة'
                  : 'Adopted Category Hierarchy & Activity Applicability'}
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-stone-50/70 border-b border-stone-200 text-stone-500">
                    <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'الفئة' : 'Category'}</th>
                    <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'قابلية النشاط' : 'Activity'}</th>
                    <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'تخصيص النافذة' : 'Window Override'}</th>
                    <th className="py-2.5 px-4 text-end font-semibold">{isAr ? 'الحالة' : 'State'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {state.categories.map((cat) => (
                    <tr key={cat.id} className="hover:bg-stone-50/60">
                      <td className="py-2.5 px-4 font-semibold text-[#14171A]">
                        {cat.parentId ? '↳ ' : ''}
                        {isAr ? cat.nameAr : cat.nameEn}
                      </td>
                      <td className="py-2.5 px-4">
                        <select
                          aria-label={`${cat.nameEn} activity`}
                          value={cat.activityApplicability}
                          onChange={(e) =>
                            onUpdateCategory({
                              categoryId: cat.id,
                              activityApplicability: e.target.value as ActivityType,
                              openWindowMinutes: cat.openWindowMinutes,
                              isActive: cat.isActive,
                            })
                          }
                          className="px-2 py-1 text-xs bg-white border border-stone-300 rounded"
                        >
                          <option value="SERVICES">{labelActivityType('SERVICES', locale)}</option>
                          <option value="PRODUCTS_AND_GOODS">
                            {labelActivityType('PRODUCTS_AND_GOODS', locale)}
                          </option>
                          <option value="BOTH">{labelActivityType('BOTH', locale)}</option>
                        </select>
                      </td>
                      <td className="py-2.5 px-4 font-mono-num text-stone-700">
                        {cat.openWindowMinutes
                          ? `${cat.openWindowMinutes} ${isAr ? 'د' : 'min'}`
                          : isAr
                          ? 'افتراضي عام'
                          : 'Global default'}
                      </td>
                      <td className="py-2.5 px-4 text-end">
                        <button
                          type="button"
                          onClick={() =>
                            onUpdateCategory({
                              categoryId: cat.id,
                              activityApplicability: cat.activityApplicability,
                              openWindowMinutes: cat.openWindowMinutes,
                              isActive: !cat.isActive,
                            })
                          }
                          className={`font-semibold ${
                            cat.isActive ? 'text-[#15803D]' : 'text-stone-400'
                          }`}
                        >
                          {cat.isActive ? (isAr ? 'نشط' : 'Active') : isAr ? 'معطل' : 'Disabled'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* TAB 4: Approvals, Promotions, Reviews & Financial Maintenance */}
      {activeTab === 'ops' && (
        <div className="space-y-6">
          {/* Financial Maintenance Runner */}
          <section className="bg-white border border-stone-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-bold text-[#14171A]">
                {isAr ? 'تشغيل الصيانة المالية (إغلاق المنتهي وفك الحجوزات)' : 'Financial Maintenance Runner'}
              </h2>
              <p className="text-xs text-stone-500 mt-1">
                {isAr
                  ? 'ينفّذ release_expired_jobs لفك حجوزات الطلبات المنتهية و expire_stale_promotion_credits للأرصدة الترويجية المنتهية.'
                  : 'Runs release_expired_jobs to release elapsed reservations and expire_stale_promotion_credits for stale promos.'}
              </p>
            </div>
            <button
              type="button"
              onClick={onRunMaintenance}
              className="px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg inline-flex items-center gap-2 whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-4 h-4" />
              <span>{isAr ? 'تشغيل الصيانة المالية الآن' : 'Run Financial Maintenance'}</span>
            </button>
          </section>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Category Change Requests */}
            <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-3">
              <h2 className="text-sm font-bold text-[#14171A]">
                {isAr ? 'طلبات تعديل الفئات (رئيسية / ثانوية)' : 'Category Change Approvals'}
              </h2>
              {state.categoryRequests.length === 0 ? (
                <p className="text-xs text-stone-500">{isAr ? 'لا توجد طلبات.' : 'No requests.'}</p>
              ) : (
                <div className="divide-y divide-stone-100">
                  {state.categoryRequests.map((req) => {
                    const prov = state.providers.find((p) => p.id === req.providerId);
                    const targetCat = state.categories.find((c) => c.id === req.targetCategoryId);
                    return (
                      <div key={req.id} className="py-3 space-y-2">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-bold text-[#14171A]">
                            {isAr ? prov?.fullNameAr : prov?.fullNameEn}
                          </span>
                          <span className={`font-semibold ${statusColorClass(req.status)}`}>
                            {req.status}
                          </span>
                        </div>
                        <p className="text-xs text-stone-600">
                          {req.requestType} → {isAr ? targetCat?.nameAr : targetCat?.nameEn} · {req.reason}
                        </p>
                        {req.status === 'PENDING_REVIEW' && (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                onDecideCategoryRequest(req.id, 'APPROVED', 'Approved by operations')
                              }
                              className="px-3 py-1 text-xs font-semibold text-white bg-[#0F766E] rounded-md"
                            >
                              {isAr ? 'اعتماد' : 'Approve'}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                onDecideCategoryRequest(req.id, 'REJECTED', 'Insufficient trade proof')
                              }
                              className="px-3 py-1 text-xs font-semibold text-[#B91C1C] border border-red-200 rounded-md"
                            >
                              {isAr ? 'رفض' : 'Reject'}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Reclassification Queue + Admin Initiate */}
            <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-[#14171A]">
                  {isAr ? 'طلبات إعادة التصنيف' : 'Provider Reclassification Queue'}
                </h2>
                <button
                  type="button"
                  onClick={() =>
                    onAdminInitiateReclassification({
                      providerId: 'prov_hassan',
                      targetProviderType: 'HYBRID',
                      targetActivityType: 'BOTH',
                      reason: isAr
                        ? 'ترقية مقترحة بناءً على نشاط بيع قطع الغيار'
                        : 'Suggested upgrade based on parts & service orders',
                    })
                  }
                  className="text-xs font-semibold text-[#0F766E] hover:underline whitespace-nowrap"
                >
                  {isAr ? '+ اقتراح إعادة تصنيف لحسن' : '+ Propose for Hassan'}
                </button>
              </div>
              {state.reclassificationRequests.length === 0 ? (
                <p className="text-xs text-stone-500">
                  {isAr ? 'لا توجد طلبات إعادة تصنيف حالياً.' : 'No reclassification requests yet.'}
                </p>
              ) : (
                <div className="divide-y divide-stone-100">
                  {state.reclassificationRequests.map((req) => {
                    const prov = state.providers.find((p) => p.id === req.providerId);
                    return (
                      <div key={req.id} className="py-3 space-y-2">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-bold text-[#14171A]">
                            {isAr ? prov?.fullNameAr : prov?.fullNameEn}
                          </span>
                          <span className={`font-semibold ${statusColorClass(req.status)}`}>
                            {req.status}
                          </span>
                        </div>
                        <p className="text-xs text-stone-600">
                          {labelProviderType(req.targetProviderType, locale)} ·{' '}
                          {labelActivityType(req.targetActivityType, locale)} — {req.reason}
                        </p>
                        {req.status === 'PENDING_REVIEW' && (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                onDecideReclassification(req.id, 'APPROVE', 'Verified')
                              }
                              className="px-3 py-1 text-xs font-semibold text-white bg-[#0F766E] rounded-md"
                            >
                              {isAr ? 'اعتماد' : 'Approve'}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                onDecideReclassification(req.id, 'REJECT', 'Missing signage')
                              }
                              className="px-3 py-1 text-xs font-semibold text-[#B91C1C] border border-red-200 rounded-md"
                            >
                              {isAr ? 'رفض' : 'Reject'}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Grant Promotion Credit */}
            <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-3">
              <h2 className="text-sm font-bold text-[#14171A]">
                {isAr ? 'منح رصيد ترويجي لمستخدم' : 'Grant Promotion Credit'}
              </h2>
              <div className="grid grid-cols-3 gap-2">
                <select
                  aria-label={isAr ? 'المستخدم' : 'User'}
                  value={promoUserId}
                  onChange={(e) => setPromoUserId(e.target.value)}
                  className="px-2.5 py-2 text-xs bg-white border border-stone-300 rounded-lg"
                >
                  {state.customers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {isAr ? c.fullNameAr : c.fullNameEn}
                    </option>
                  ))}
                  {state.providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {isAr ? p.fullNameAr : p.fullNameEn}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  aria-label="Promo code"
                  value={promoCode}
                  onChange={(e) => setPromoCode(e.target.value)}
                  className="px-2.5 py-2 text-xs font-mono-num border border-stone-300 rounded-lg"
                />
                <input
                  type="number"
                  aria-label="Promo EGP value"
                  min={5}
                  value={promoValue}
                  onChange={(e) => setPromoValue(e.target.value)}
                  className="px-2.5 py-2 text-xs font-mono-num border border-stone-300 rounded-lg"
                />
              </div>
              <button
                type="button"
                onClick={() =>
                  onGrantPromo({
                    userId: promoUserId,
                    code: promoCode || 'BONUS15',
                    titleAr: `رصيد ترويجي ${promoValue} ج.م`,
                    titleEn: `${promoValue} EGP Promotion Credit`,
                    targetRole: 'BOTH',
                    discountType: 'FIXED_EGP',
                    valueEgp: Number(promoValue) || 15,
                    validDays: 14,
                  })
                }
                className="px-4 py-2 text-xs font-semibold text-white bg-[#14171A] hover:bg-stone-800 rounded-lg"
              >
                {isAr ? 'إصدار الرصيد الترويجي' : 'Issue Credit'}
              </button>
            </section>

            {/* Review Moderation */}
            <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-3">
              <h2 className="text-sm font-bold text-[#14171A]">
                {isAr ? 'مراجعة وإشراف التقييمات' : 'Review Moderation'}
              </h2>
              <div className="divide-y divide-stone-100">
                {state.reviews.map((rev) => (
                  <div key={rev.id} className="py-2.5 flex items-start justify-between gap-3 text-xs">
                    <div className="space-y-0.5">
                      <p className="font-semibold text-[#14171A] font-mono-num">
                        ★ {rev.rating}/5 · {rev.providerId}
                      </p>
                      <p className="text-stone-600">{rev.comment}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        onToggleReviewVisibility(
                          rev.id,
                          !rev.isHidden,
                          rev.isHidden ? 'Restored' : 'Policy moderation'
                        )
                      }
                      className="text-xs font-semibold text-[#0F766E] hover:underline whitespace-nowrap shrink-0"
                    >
                      {rev.isHidden
                        ? isAr
                          ? 'إظهار'
                          : 'Restore'
                        : isAr
                        ? 'إخفاء'
                        : 'Hide'}
                    </button>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </div>
      )}

      {/* TAB 5: Immutable Audit Log */}
      {activeTab === 'audit' && (
        <section className="bg-white border border-stone-200 rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-stone-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-[#14171A]">
                {isAr ? 'سجل التدقيق الإداري غير القابل للتعديل' : 'Immutable Operations Audit Log'}
              </h2>
              <p className="text-xs text-stone-500">
                {isAr ? 'توثيق كامل لكل قرار KYC أو تسعير أو تعليق حساب' : 'Every KYC, fee, suspension, and maintenance action is recorded permanently'}
              </p>
            </div>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-stone-400 absolute start-3 top-1/2 -translate-y-1/2" />
              <label htmlFor="audit-search-input" className="sr-only">
                {isAr ? 'بحث في السجل' : 'Search audit log'}
              </label>
              <input
                id="audit-search-input"
                type="search"
                value={auditQuery}
                onChange={(e) => setAuditQuery(e.target.value)}
                placeholder={isAr ? 'بحث بالإجراء أو المعرف...' : 'Filter by action or ID...'}
                className="ps-8 pe-3 py-1.5 text-xs border border-stone-300 rounded-lg w-full sm:w-60"
              />
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="bg-stone-50/70 border-b border-stone-200 text-stone-500">
                  <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'الإجراء' : 'Action'}</th>
                  <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'التفاصيل' : 'Summary'}</th>
                  <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'الهدف' : 'Target'}</th>
                  <th className="py-2.5 px-4 text-end font-semibold">{isAr ? 'الوقت' : 'Time'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {filteredAudit.map((entry) => (
                  <tr key={entry.id} className="hover:bg-stone-50/60">
                    <td className="py-2.5 px-4 font-mono-num font-semibold text-[#14171A] whitespace-nowrap">
                      {entry.action}
                    </td>
                    <td className="py-2.5 px-4 text-stone-700">
                      {isAr ? entry.summaryAr : entry.summaryEn}
                    </td>
                    <td className="py-2.5 px-4 font-mono-num text-stone-500 whitespace-nowrap">
                      {entry.targetId}
                    </td>
                    <td className="py-2.5 px-4 font-mono-num text-stone-500 text-end whitespace-nowrap">
                      {formatDateTime(entry.createdAt, locale)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
};
