import React, { useEffect, useMemo, useState } from 'react';
import {
  Briefcase,
  Gift,
  RefreshCw,
  Search,
  ShieldCheck,
  ShieldOff,
  Users,
} from 'lucide-react';
import type {
  AccountStatus,
  ActivityType,
  AdminKycAction,
  AdminRole,
  BulkPromoScope,
  CorrectionFieldKey,
  FeeResolverScope,
  FeeSide,
  JobActivityType,
  KycStatus,
  Locale,
  MarketplaceState,
  PlatformSettings,
  ProfileReviewDecisionType,
  ProfileTargetType,
  PromotionTargetRole,
  ProviderType,
} from '../domain/types';
import type { AdminActorIdentity } from '../domain/profileReview';
import {
  formatDateTime,
  formatEgp,
  labelAccountStatus,
  labelActivityType,
  labelBulkPromoScope,
  labelCategoryRequestType,
  labelCorrectionField,
  labelFeeScope,
  labelKycStatus,
  labelProviderType,
  labelUserRole,
  labelWorkflowStatus,
  statusColorClass,
} from '../i18n/translations';
import { ConfirmDialog } from './ConfirmDialog';
import { ProfileReviewPanel } from './ProfileReviewPanel';
import { AdminRolesPanel } from './AdminRolesPanel';
import { isSyntheticDemoAccountId } from '../lib/clientSessionGuard';

export type AdminTab = 'profile_review' | 'roles' | 'kyc' | 'accounts' | 'fees' | 'ops' | 'audit';

interface AdminWorkspaceProps {
  state: MarketplaceState;
  activeTab: AdminTab;
  onTabChange: (tab: AdminTab) => void;
  activeAdminRole: AdminRole;
  activeAdminActor: AdminActorIdentity;
  locale: Locale;
  cloudAccount?: {
    uid: string;
    email: string;
    emailVerified: boolean;
    adminRole: AdminRole | null;
  } | null;
  cloudProfileRefreshNonce?: number;
  onRefreshCloudRole?: () => Promise<void> | void;
  onNotify?: (kind: 'success' | 'error', text: string) => void;
  onDecideProfileReview: (payload: {
    profileId: string;
    profileType: ProfileTargetType;
    decisionType: ProfileReviewDecisionType;
    reason?: string;
    internalNote?: string;
    requestedFields?: Partial<Record<CorrectionFieldKey, string>>;
    expectedVersion: number;
  }) => void;
  onAddProfileNote: (payload: {
    profileId: string;
    profileType: ProfileTargetType;
    note: string;
  }) => void;
  onAssignProfileReviewAdmin: (payload: {
    targetIdentifier: string;
    reason?: string;
  }) => void;
  onRevokeProfileReviewAdmin: (payload: {
    targetUserId: string;
    reason: string;
  }) => void;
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
  }) => Promise<void> | void;
  onGrantBulkPromo: (payload: {
    scope: BulkPromoScope;
    code: string;
    titleAr: string;
    titleEn: string;
    discountType: 'FREE_MATCH' | 'FIXED_EGP';
    valueEgp: number;
    validDays: number;
    onlyActiveAccounts: boolean;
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

type PendingConfirm =
  | {
      kind: 'KYC_DANGER';
      action: 'REJECT' | 'SUSPEND';
      providerId: string;
      providerName: string;
      reason: string;
    }
  | {
      kind: 'SUSPEND_ACCOUNT';
      targetRole: 'CUSTOMER' | 'PROVIDER';
      userId: string;
      name: string;
      visibleReason: string;
      internalNote: string;
    }
  | {
      kind: 'BULK_PROMO';
      scope: BulkPromoScope;
      recipientCount: number;
      skippedDuplicateCount: number;
      maxExposureEgp: number;
      code: string;
      discountType: 'FREE_MATCH' | 'FIXED_EGP';
      valueEgp: number;
      validDays: number;
      titleAr: string;
      titleEn: string;
      onlyActiveAccounts: boolean;
    };

export const AdminWorkspace: React.FC<AdminWorkspaceProps> = ({
  state,
  activeTab,
  onTabChange,
  activeAdminRole,
  activeAdminActor,
  locale,
  cloudAccount,
  cloudProfileRefreshNonce = 0,
  onRefreshCloudRole,
  onNotify,
  onDecideProfileReview,
  onAddProfileNote,
  onAssignProfileReviewAdmin,
  onRevokeProfileReviewAdmin,
  onReviewKyc,
  onSetAccountStatus,
  onUpsertFeeConfig,
  onUpdateCategory,
  onUpdateSettings,
  onDecideCategoryRequest,
  onDecideReclassification,
  onAdminInitiateReclassification,
  onGrantPromo,
  onGrantBulkPromo,
  onToggleReviewVisibility,
  onRunMaintenance,
}) => {
  const isAr = locale === 'ar';
  const isProfileReviewOnly = activeAdminRole === 'PROFILE_REVIEW_ADMIN';
  const isSuperAdmin = activeAdminRole === 'SUPER_ADMIN';
  const cloudAdminEnabled = Boolean(cloudAccount?.emailVerified && cloudAccount?.adminRole);
  const [cloudPendingCount, setCloudPendingCount] = useState<number | null>(null);

  const effectiveTab: AdminTab = isProfileReviewOnly
    ? 'profile_review'
    : !isSuperAdmin && activeTab === 'roles'
    ? 'profile_review'
    : activeTab;

  const reviewKpis = useMemo(() => {
    const pendingProviders = state.providers.filter((p) => p.kycStatus === 'PENDING_REVIEW').length;
    const pendingCustomers = state.customers.filter(
      (c) => (c.profileReviewStatus ?? 'APPROVED') === 'PENDING_REVIEW'
    ).length;
    return {
      pendingTotal:
        cloudAdminEnabled && cloudPendingCount !== null
          ? cloudPendingCount
          : pendingProviders + pendingCustomers,
      pendingProviders,
      pendingCustomers,
      recordedDecisions: (state.profileReviews ?? []).length,
    };
  }, [state.providers, state.customers, state.profileReviews, cloudAdminEnabled, cloudPendingCount]);

  const visibleTabs = useMemo(() => {
    if (isProfileReviewOnly) {
      return [{ id: 'profile_review' as const, ar: 'مراجعة الملفات', en: 'Profile Review' }];
    }
    return [
      { id: 'profile_review' as const, ar: 'مراجعة الملفات', en: 'Profile Review' },
      ...(isSuperAdmin
        ? [{ id: 'roles' as const, ar: 'مشرفو المراجعة', en: 'Review Admins' }]
        : []),
      { id: 'accounts' as const, ar: 'إدارة الحسابات', en: 'Account Control' },
      { id: 'fees' as const, ar: 'الفئات والرسوم', en: 'Categories & Fees' },
      { id: 'ops' as const, ar: 'الأرصدة والاعتمادات', en: 'Credits & Approvals' },
      { id: 'audit' as const, ar: 'سجل التدقيق', en: 'Audit Log' },
    ];
  }, [isProfileReviewOnly, isSuperAdmin]);

  // KYC Review state + search/filter
  const [selectedProviderId, setSelectedProviderId] = useState<string>(
    state.providers.find((p) => p.kycStatus === 'PENDING_REVIEW')?.id ??
      state.providers[0]?.id ??
      ''
  );
  const [kycSearch, setKycSearch] = useState('');
  const [kycStatusFilter, setKycStatusFilter] = useState<'ALL' | KycStatus>('ALL');
  const [kycReason, setKycReason] = useState('');
  const [kycInlineError, setKycInlineError] = useState<string | null>(null);
  const [corrFieldChecks, setCorrFieldChecks] = useState<Partial<Record<CorrectionFieldKey, boolean>>>({
    base_location_address: true,
    national_id_back_url: true,
  });
  const [corrFieldNotes, setCorrFieldNotes] = useState<Partial<Record<CorrectionFieldKey, string>>>({});

  // Account Control Plane state + search/filters
  const [acpReason, setAcpReason] = useState('');
  const [acpInternalNote, setAcpInternalNote] = useState('');
  const [acpError, setAcpError] = useState<string | null>(null);
  const [acpSearch, setAcpSearch] = useState('');
  const [acpRoleFilter, setAcpRoleFilter] = useState<'ALL' | 'CUSTOMER' | 'PROVIDER'>('ALL');
  const [acpStatusFilter, setAcpStatusFilter] = useState<'ALL' | AccountStatus>('ALL');

  // Fee Config state
  const [feeSide, setFeeSide] = useState<FeeSide>('CUSTOMER');
  const [feeScope, setFeeScope] = useState<FeeResolverScope>('CATEGORY_OVERRIDE');
  const [feeCategoryId, setFeeCategoryId] = useState<string>('cat_plumbing');
  const [feeActivityType, setFeeActivityType] = useState<JobActivityType>('SERVICES');
  const [feeAmount, setFeeAmount] = useState<string>('35');

  // Platform Settings state (re-synced when state.settings changes e.g. Reset Demo)
  const [openWinInput, setOpenWinInput] = useState(String(state.settings.jobOpenWindowMinutes));
  const [maxWinInput, setMaxWinInput] = useState(String(state.settings.maxOpenWindowMinutes));
  const [commWinInput, setCommWinInput] = useState(String(state.settings.communicationWindowHours));
  const [minTopUpInput, setMinTopUpInput] = useState(String(state.settings.minTopUpEgp));

  useEffect(() => {
    setOpenWinInput(String(state.settings.jobOpenWindowMinutes));
    setMaxWinInput(String(state.settings.maxOpenWindowMinutes));
    setCommWinInput(String(state.settings.communicationWindowHours));
    setMinTopUpInput(String(state.settings.minTopUpEgp));
  }, [state.settings]);

  // Platform Credit (Single + Bulk) state
  const [promoUserId, setPromoUserId] = useState<string>(() =>
    cloudAdminEnabled ? '' : state.customers[0]?.id ?? state.providers[0]?.id ?? ''
  );
  const [promoTargetRole, setPromoTargetRole] = useState<PromotionTargetRole>('CUSTOMER');
  const [isGrantingSinglePromo, setIsGrantingSinglePromo] = useState(false);
  const [promoCode, setPromoCode] = useState('BONUS20');
  const [promoDiscountType, setPromoDiscountType] = useState<'FIXED_EGP' | 'FREE_MATCH'>('FIXED_EGP');
  const [promoValue, setPromoValue] = useState('20');
  const [promoValidDays, setPromoValidDays] = useState('14');
  const [promoCustomTitle, setPromoCustomTitle] = useState('');
  const [promoOnlyActive, setPromoOnlyActive] = useState(true);
  const [promoError, setPromoError] = useState<string | null>(null);

  useEffect(() => {
    if (cloudAdminEnabled && isSyntheticDemoAccountId(promoUserId)) {
      setPromoUserId('');
    }
  }, [cloudAdminEnabled, promoUserId]);

  // Admin-Initiated Reclassification form state
  const [showProposeReclass, setShowProposeReclass] = useState(false);
  const [proposeProviderId, setProposeProviderId] = useState<string>(state.providers[0]?.id ?? '');
  const [proposeProvType, setProposeProvType] = useState<ProviderType>('HYBRID');
  const [proposeActType, setProposeActType] = useState<ActivityType>('BOTH');
  const [proposeReason, setProposeReason] = useState('');
  const [proposeError, setProposeError] = useState<string | null>(null);

  // Per-request decision notes
  const [catDecisionNotes, setCatDecisionNotes] = useState<Record<string, string>>({});
  const [reclassDecisionNotes, setReclassDecisionNotes] = useState<Record<string, string>>({});

  // Audit search
  const [auditQuery, setAuditQuery] = useState('');

  // Bounded client pagination limits
  const [kycPageSize, setKycPageSize] = useState(25);
  const [acpPageSize, setAcpPageSize] = useState(25);
  const [catReqPageSize, setCatReqPageSize] = useState(25);
  const [reclassPageSize, setReclassPageSize] = useState(25);
  const [reviewsPageSize, setReviewsPageSize] = useState(25);
  const [auditPageSize, setAuditPageSize] = useState(50);

  // Unified confirmation modal
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  const providerMap = useMemo(
    () => new Map(state.providers.map((p) => [p.id, p])),
    [state.providers]
  );
  const customerMap = useMemo(
    () => new Map(state.customers.map((c) => [c.id, c])),
    [state.customers]
  );
  const categoryMap = useMemo(
    () => new Map(state.categories.map((c) => [c.id, c])),
    [state.categories]
  );
  const openKycTaskByProviderId = useMemo(() => {
    const map = new Map<string, (typeof state.kycTasks)[number]>();
    for (const t of state.kycTasks) {
      if (t.status === 'OPEN' && !map.has(t.providerId)) {
        map.set(t.providerId, t);
      }
    }
    return map;
  }, [state.kycTasks]);

  const filteredProviders = useMemo(() => {
    const q = kycSearch.trim().toLowerCase();
    return state.providers
      .filter((p) => (kycStatusFilter === 'ALL' ? true : p.kycStatus === kycStatusFilter))
      .filter((p) => {
        if (!q) return true;
        return (
          p.fullNameAr.toLowerCase().includes(q) ||
          p.fullNameEn.toLowerCase().includes(q) ||
          p.phone.toLowerCase().includes(q) ||
          p.email.toLowerCase().includes(q)
        );
      });
  }, [state.providers, kycSearch, kycStatusFilter]);

  const selectedProvider =
    providerMap.get(selectedProviderId) ??
    filteredProviders[0] ??
    state.providers[0];

  const visibleProviders = useMemo(
    () => filteredProviders.slice(0, kycPageSize),
    [filteredProviders, kycPageSize]
  );

  const allAccounts = useMemo(
    () => [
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
    ],
    [state.customers, state.providers, isAr]
  );

  const filteredAccounts = useMemo(() => {
    const q = acpSearch.trim().toLowerCase();
    return allAccounts
      .filter((a) => (acpRoleFilter === 'ALL' ? true : a.role === acpRoleFilter))
      .filter((a) => (acpStatusFilter === 'ALL' ? true : a.status === acpStatusFilter))
      .filter((a) => {
        if (!q) return true;
        return a.name.toLowerCase().includes(q) || a.email.toLowerCase().includes(q);
      });
  }, [allAccounts, acpSearch, acpRoleFilter, acpStatusFilter]);

  const visibleAccounts = useMemo(
    () => filteredAccounts.slice(0, acpPageSize),
    [filteredAccounts, acpPageSize]
  );

  const bulkPreview = useMemo(() => {
    const normalizedCode = promoCode.trim().toUpperCase();
    const nowMsVal = Date.now();
    const activeCodeHolderIds = new Set<string>();
    if (normalizedCode.length >= 2) {
      for (const c of state.promotionCredits) {
        if (
          c.status === 'ACTIVE' &&
          c.code.trim().toUpperCase() === normalizedCode &&
          Date.parse(c.expiresAt) > nowMsVal
        ) {
          activeCodeHolderIds.add(c.userId);
        }
      }
    }

    let custTotal = 0;
    let custEligible = 0;
    for (const c of state.customers) {
      if (promoOnlyActive && c.accountStatus !== 'ACTIVE') continue;
      custTotal++;
      if (!activeCodeHolderIds.has(c.id)) custEligible++;
    }

    let provTotal = 0;
    let provEligible = 0;
    for (const p of state.providers) {
      if (promoOnlyActive && p.accountStatus !== 'ACTIVE') continue;
      provTotal++;
      if (!activeCodeHolderIds.has(p.id)) provEligible++;
    }

    let maxCustomerFee = 0;
    let maxProviderFee = 0;
    for (const f of state.feeConfigs) {
      if (f.side === 'CUSTOMER' && f.amountEgp > maxCustomerFee) maxCustomerFee = f.amountEgp;
      if (f.side === 'PROVIDER' && f.amountEgp > maxProviderFee) maxProviderFee = f.amountEgp;
    }

    const parsedVal = Number(promoValue);
    const unitVal = Number.isFinite(parsedVal) && parsedVal > 0 ? parsedVal : 0;

    const custExposure =
      promoDiscountType === 'FREE_MATCH'
        ? custEligible * maxCustomerFee
        : custEligible * unitVal;
    const provExposure =
      promoDiscountType === 'FREE_MATCH'
        ? provEligible * maxProviderFee
        : provEligible * unitVal;

    const custSkipped = custTotal - custEligible;
    const provSkipped = provTotal - provEligible;

    return {
      ALL_CUSTOMERS: {
        eligible: custEligible,
        skipped: custSkipped,
        total: custTotal,
        maxExposureEgp: Math.round(custExposure * 100) / 100,
      },
      ALL_PROVIDERS: {
        eligible: provEligible,
        skipped: provSkipped,
        total: provTotal,
        maxExposureEgp: Math.round(provExposure * 100) / 100,
      },
      ALL_USERS: {
        eligible: custEligible + provEligible,
        skipped: custSkipped + provSkipped,
        total: custTotal + provTotal,
        maxExposureEgp: Math.round((custExposure + provExposure) * 100) / 100,
      },
    };
  }, [
    state.customers,
    state.providers,
    state.promotionCredits,
    state.feeConfigs,
    promoOnlyActive,
    promoCode,
    promoDiscountType,
    promoValue,
  ]);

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

  const visibleAudit = useMemo(
    () => filteredAudit.slice(0, auditPageSize),
    [filteredAudit, auditPageSize]
  );

  const handleRequestCorrection = () => {
    if (!selectedProvider) return;
    setKycInlineError(null);
    const requestedFields: Partial<Record<CorrectionFieldKey, string>> = {};
    for (const key of CORRECTION_FIELDS) {
      if (corrFieldChecks[key]) {
        requestedFields[key] =
          corrFieldNotes[key]?.trim() ||
          (isAr ? 'مطلوب مراجعة وتصحيح هذا الحقل' : 'Please review and correct this field');
      }
    }
    if (Object.keys(requestedFields).length === 0) {
      setKycInlineError(
        isAr ? 'اختر حقلاً واحداً على الأقل لطلب التصحيح.' : 'Select at least one field to request correction.'
      );
      return;
    }
    onReviewKyc({
      providerId: selectedProvider.id,
      action: 'REQUEST_CORRECTION',
      reason: kycReason,
      requestedFields,
    });
    setKycReason('');
  };

  const triggerDangerousKycAction = (action: 'REJECT' | 'SUSPEND') => {
    if (!selectedProvider) return;
    setKycInlineError(null);
    if (kycReason.trim().length < 3) {
      setKycInlineError(
        isAr
          ? 'يرجى كتابة سبب واضح (3 أحرف على الأقل) قبل الرفض أو التعليق.'
          : 'Please enter a clear reason (3+ chars) before rejecting or suspending KYC.'
      );
      return;
    }
    setPendingConfirm({
      kind: 'KYC_DANGER',
      action,
      providerId: selectedProvider.id,
      providerName: isAr ? selectedProvider.fullNameAr : selectedProvider.fullNameEn,
      reason: kycReason.trim(),
    });
  };

  const triggerSuspendAccount = (acc: { id: string; role: 'CUSTOMER' | 'PROVIDER'; name: string }) => {
    setAcpError(null);
    if (acpReason.trim().length < 3) {
      setAcpError(
        isAr
          ? 'يرجى إدخال سبب التعليق الظاهر للمستخدم (3 أحرف على الأقل) قبل تعليق الحساب.'
          : 'Please enter a user-visible suspension reason (3+ chars) before suspending.'
      );
      return;
    }
    setPendingConfirm({
      kind: 'SUSPEND_ACCOUNT',
      targetRole: acc.role,
      userId: acc.id,
      name: acc.name,
      visibleReason: acpReason.trim(),
      internalNote: acpInternalNote.trim(),
    });
  };

  const validatePromoInputs = () => {
    const cleanCode = promoCode.trim().toUpperCase();
    const minCodeLen = cloudAdminEnabled ? 3 : 2;
    if (cleanCode.length < minCodeLen || cleanCode.length > 32 || !/^[A-Z0-9_-]+$/.test(cleanCode)) {
      setPromoError(
        isAr
          ? `كود الرصيد يجب أن يتكون من ${minCodeLen} إلى 32 حرفاً إنجليزياً أو أرقاماً (مثل BONUS20).`
          : `Promo code must be ${minCodeLen}–32 uppercase letters, digits, _ or - (e.g. BONUS20).`
      );
      return null;
    }
    const parsedValue = Number(promoValue);
    if (promoDiscountType === 'FIXED_EGP' && (!Number.isFinite(parsedValue) || parsedValue <= 0 || parsedValue > 10000)) {
      setPromoError(
        isAr
          ? 'قيمة الرصيد يجب أن تكون بين 1 و 10,000 ج.م.'
          : 'Credit amount must be between 1 and 10,000 EGP.'
      );
      return null;
    }
    const parsedDays = Math.round(Number(promoValidDays));
    if (!Number.isFinite(parsedDays) || parsedDays < 1 || parsedDays > 365) {
      setPromoError(
        isAr ? 'مدة الصلاحية يجب أن تكون بين 1 و 365 يوماً.' : 'Validity must be between 1 and 365 days.'
      );
      return null;
    }
    setPromoError(null);
    const val = promoDiscountType === 'FREE_MATCH' ? 0 : parsedValue;
    const custom = promoCustomTitle.trim();
    const titleAr =
      custom ||
      (promoDiscountType === 'FREE_MATCH'
        ? 'رصيد منصي — مطابقة مجانية كاملة'
        : `رصيد منصي بقيمة ${val} ج.م`);
    const titleEn =
      custom ||
      (promoDiscountType === 'FREE_MATCH'
        ? 'Platform Credit — Free Match'
        : `Platform Credit (${val} EGP)`);
    return { cleanCode, valueEgp: val, validDays: parsedDays, titleAr, titleEn };
  };

  const triggerBulkPromo = (scope: BulkPromoScope) => {
    const validated = validatePromoInputs();
    if (!validated) return;
    const preview = bulkPreview[scope];
    if (preview.total === 0) {
      setPromoError(
        isAr
          ? 'لا توجد حسابات مؤهلة في الفئة المختارة حالياً.'
          : 'No eligible accounts found in the selected group.'
      );
      return;
    }
    if (preview.eligible === 0) {
      setPromoError(
        isAr
          ? `جميع الحسابات المؤهلة (${preview.skipped}) تمتلك بالفعل رصيداً نشطاً بالكود ${validated.cleanCode}. استخدم كود حملة جديداً لمنع التكرار.`
          : `All eligible accounts (${preview.skipped}) already hold an active credit with code ${validated.cleanCode}. Use a new code to prevent duplicates.`
      );
      return;
    }
    setPendingConfirm({
      kind: 'BULK_PROMO',
      scope,
      recipientCount: preview.eligible,
      skippedDuplicateCount: preview.skipped,
      maxExposureEgp: preview.maxExposureEgp,
      code: validated.cleanCode,
      discountType: promoDiscountType,
      valueEgp: validated.valueEgp,
      validDays: validated.validDays,
      titleAr: validated.titleAr,
      titleEn: validated.titleEn,
      onlyActiveAccounts: promoOnlyActive,
    });
  };

  const handleSinglePromoGrant = async () => {
    const validated = validatePromoInputs();
    if (!validated) return;
    const cleanUserId = promoUserId.trim();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(cleanUserId)) {
      setPromoError(
        isAr
          ? 'يرجى اختيار مستخدم من القائمة أو إدخال معرف مستخدم صالح (UID).'
          : 'Please select a listed user or enter a valid target user ID.'
      );
      return;
    }
    if (cloudAdminEnabled && isSyntheticDemoAccountId(cleanUserId)) {
      setPromoError(
        isAr
          ? 'لا يمكن منح أرصدة لحسابات العرض التجريبية في الوضع السحابي.'
          : 'Synthetic Demo accounts cannot receive server promotion grants.'
      );
      return;
    }
    const resolvedTargetRole: PromotionTargetRole =
      promoTargetRole === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER';
    setPromoError(null);
    setIsGrantingSinglePromo(true);
    try {
      await onGrantPromo({
        userId: cleanUserId,
        code: validated.cleanCode,
        titleAr: validated.titleAr,
        titleEn: validated.titleEn,
        targetRole: resolvedTargetRole,
        discountType: promoDiscountType,
        valueEgp: validated.valueEgp,
        validDays: validated.validDays,
      });
    } finally {
      setIsGrantingSinglePromo(false);
    }
  };

  const handleProposeReclassSubmit = () => {
    setProposeError(null);
    if (!proposeProviderId) {
      setProposeError(isAr ? 'اختر مقدم الخدمة أولاً.' : 'Select a provider first.');
      return;
    }
    if (proposeReason.trim().length < 3) {
      setProposeError(
        isAr ? 'اكتب مبرر إعادة التصنيف (3 أحرف على الأقل).' : 'Enter a reason (at least 3 characters).'
      );
      return;
    }
    onAdminInitiateReclassification({
      providerId: proposeProviderId,
      targetProviderType: proposeProvType,
      targetActivityType: proposeActType,
      reason: proposeReason.trim(),
    });
    setProposeReason('');
    setShowProposeReclass(false);
  };

  const executeConfirmedAction = () => {
    if (!pendingConfirm) return;
    if (pendingConfirm.kind === 'KYC_DANGER') {
      onReviewKyc({
        providerId: pendingConfirm.providerId,
        action: pendingConfirm.action,
        reason: pendingConfirm.reason,
      });
      setKycReason('');
    } else if (pendingConfirm.kind === 'SUSPEND_ACCOUNT') {
      onSetAccountStatus({
        targetRole: pendingConfirm.targetRole,
        userId: pendingConfirm.userId,
        nextStatus: 'SUSPENDED',
        visibleReason: pendingConfirm.visibleReason,
        internalNote: pendingConfirm.internalNote,
      });
      setAcpReason('');
      setAcpInternalNote('');
    } else if (pendingConfirm.kind === 'BULK_PROMO') {
      onGrantBulkPromo({
        scope: pendingConfirm.scope,
        code: pendingConfirm.code,
        titleAr: pendingConfirm.titleAr,
        titleEn: pendingConfirm.titleEn,
        discountType: pendingConfirm.discountType,
        valueEgp: pendingConfirm.valueEgp,
        validDays: pendingConfirm.validDays,
        onlyActiveAccounts: pendingConfirm.onlyActiveAccounts,
      });
    }
    setPendingConfirm(null);
  };

  return (
    <div className="space-y-6">
      {/* Role-Scoped Operational KPI Strip */}
      {isProfileReviewOnly ? (
        <div
          data-testid="profile-review-kpi-strip"
          className="bg-white border border-stone-200 rounded-xl grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x rtl:lg:divide-x-reverse divide-stone-200"
        >
          <div className="p-4">
            <p className="text-xs text-stone-500">
              {isAr ? 'إجمالي الملفات المعلقة' : 'Pending Profiles'}
            </p>
            <p className="mt-1 text-2xl font-bold font-mono-num text-[#B45309]">
              {reviewKpis.pendingTotal}
            </p>
          </div>
          <div className="p-4">
            <p className="text-xs text-stone-500">
              {isAr ? 'ملفات مقدمي الخدمة المعلقة' : 'Pending Providers'}
            </p>
            <p className="mt-1 text-2xl font-bold font-mono-num text-[#14171A]">
              {reviewKpis.pendingProviders}
            </p>
          </div>
          <div className="p-4">
            <p className="text-xs text-stone-500">
              {isAr ? 'ملفات العملاء المعلقة' : 'Pending Customers'}
            </p>
            <p className="mt-1 text-2xl font-bold font-mono-num text-[#14171A]">
              {reviewKpis.pendingCustomers}
            </p>
          </div>
          <div className="p-4">
            <p className="text-xs text-stone-500">
              {isAr ? 'قرارات المراجعة المسجلة' : 'Recorded Decisions'}
            </p>
            <p className="mt-1 text-2xl font-bold font-mono-num text-[#0F766E]">
              {reviewKpis.recordedDecisions}
            </p>
          </div>
        </div>
      ) : (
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
            <p className="text-xs text-stone-500">{isAr ? 'ملفات مراجعة معلقة' : 'Pending Profiles'}</p>
            <p className="mt-1 text-2xl font-bold font-mono-num text-[#B45309]">
              {reviewKpis.pendingTotal}
            </p>
          </div>
          <div className="p-4">
            <p className="text-xs text-stone-500">{isAr ? 'حسابات موقوفة' : 'Suspended Accounts'}</p>
            <p className="mt-1 text-2xl font-bold font-mono-num text-[#B91C1C]">
              {kpis.suspendedAccounts}
            </p>
          </div>
        </div>
      )}

      {/* Admin Sub-Navigation (strictly scoped by activeAdminRole) */}
      <div
        data-testid="admin-subnav"
        className="flex flex-wrap items-center gap-1 p-1 bg-stone-200/70 rounded-lg w-fit max-w-full"
      >
        {visibleTabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            data-testid={`admin-tab-${tab.id}`}
            onClick={() => onTabChange(tab.id)}
            className={`min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap ${
              effectiveTab === tab.id
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? tab.ar : tab.en}
          </button>
        ))}
      </div>

      {/* TAB 0: Unified Customer & Provider Profile Review Queue */}
      {effectiveTab === 'profile_review' && (
        <ProfileReviewPanel
          state={state}
          actor={activeAdminActor}
          actorRole={activeAdminRole}
          locale={locale}
          cloudAdminEnabled={cloudAdminEnabled}
          cloudRefreshNonce={cloudProfileRefreshNonce}
          onCloudPendingCountChange={setCloudPendingCount}
          onDecideProfileReview={onDecideProfileReview}
          onAddProfileNote={onAddProfileNote}
        />
      )}

      {/* Quick prompt when Google user is signed in on cloud but Founder role is not initialized yet */}
      {cloudAccount?.emailVerified && !cloudAccount.adminRole && effectiveTab !== 'roles' && isSuperAdmin && (
        <div className="bg-teal-50/70 border border-teal-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-[#14171A] font-medium">
            {isAr
              ? `حساب Google المسجل (${cloudAccount.email}) غير مربوط كمشرف على الخادم بعد. يمكنك تهيئة حساب المؤسس (Super Admin) من تبويب «مشرفو المراجعة».`
              : `Signed-in Google account (${cloudAccount.email}) is not initialized on the server yet. Open Review Admins to run one-time Founder bootstrap.`}
          </p>
          <button
            type="button"
            onClick={() => onTabChange('roles')}
            className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg whitespace-nowrap"
          >
            {isAr ? 'فتح تهيئة المؤسس' : 'Open Founder Setup'}
          </button>
        </div>
      )}

      {/* TAB: Founder / Super Admin Role Assignment & Revocation */}
      {effectiveTab === 'roles' && isSuperAdmin && (
        <AdminRolesPanel
          state={state}
          actor={activeAdminActor}
          locale={locale}
          cloudAccount={cloudAccount}
          onRefreshCloudRole={onRefreshCloudRole}
          onNotify={onNotify}
          onAssignProfileReviewAdmin={onAssignProfileReviewAdmin}
          onRevokeProfileReviewAdmin={onRevokeProfileReviewAdmin}
        />
      )}

      {/* Legacy KYC Tab (Full Admin fallback only) */}
      {!isProfileReviewOnly && effectiveTab === 'kyc' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Provider Queue List with Search & Filter */}
          <section className="lg:col-span-5 bg-white border border-stone-200 rounded-xl overflow-hidden">
            <div className="p-4 border-b border-stone-200 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-[#14171A]">
                  {isAr ? 'قائمة مقدمي الخدمة' : 'Providers KYC Directory'}
                </h2>
                <span className="text-xs font-mono-num text-stone-500">
                  {filteredProviders.length}/{state.providers.length}
                </span>
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <div className="relative flex-1">
                  <Search className="w-3.5 h-3.5 text-stone-400 absolute start-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    value={kycSearch}
                    onChange={(e) => {
                      setKycSearch(e.target.value);
                      setKycPageSize(25);
                    }}
                    placeholder={isAr ? 'بحث بالاسم أو الهاتف...' : 'Search name or phone...'}
                    aria-label={isAr ? 'بحث في مقدمي الخدمة' : 'Search providers'}
                    className="w-full min-h-[34px] ps-8 pe-2.5 py-1 text-xs border border-stone-300 rounded-lg"
                  />
                </div>
                <select
                  aria-label={isAr ? 'تصفية حسب حالة التوثيق' : 'Filter by KYC status'}
                  value={kycStatusFilter}
                  onChange={(e) => {
                    setKycStatusFilter(e.target.value as 'ALL' | KycStatus);
                    setKycPageSize(25);
                  }}
                  className="min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
                >
                  <option value="ALL">{isAr ? 'كل الحالات' : 'All Statuses'}</option>
                  <option value="PENDING_REVIEW">{labelKycStatus('PENDING_REVIEW', locale)}</option>
                  <option value="APPROVED">{labelKycStatus('APPROVED', locale)}</option>
                  <option value="REJECTED">{labelKycStatus('REJECTED', locale)}</option>
                  <option value="SUSPENDED">{labelKycStatus('SUSPENDED', locale)}</option>
                </select>
              </div>
            </div>
            <div className="divide-y divide-stone-100">
              {filteredProviders.length === 0 ? (
                <p className="p-6 text-center text-xs text-stone-500">
                  {isAr ? 'لا توجد حسابات مطابقة للبحث.' : 'No providers match your filter.'}
                </p>
              ) : (
                <>
                  {visibleProviders.map((prov) => {
                    const isSelected = prov.id === selectedProvider?.id;
                    const openTask = openKycTaskByProviderId.get(prov.id);
                    return (
                      <button
                        key={prov.id}
                        type="button"
                        onClick={() => {
                          setSelectedProviderId(prov.id);
                          setKycInlineError(null);
                        }}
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
                  {filteredProviders.length > visibleProviders.length && (
                    <div className="p-3 flex justify-center">
                      <button
                        type="button"
                        data-testid="admin-kyc-load-more"
                        onClick={() => setKycPageSize((n) => n + 25)}
                        className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
                      >
                        {isAr
                          ? `عرض المزيد (${visibleProviders.length} / ${filteredProviders.length})`
                          : `Load More (${visibleProviders.length} / ${filteredProviders.length})`}
                      </button>
                    </div>
                  )}
                </>
              )}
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
                  {isAr ? 'طلب تصحيح حقول محددة' : 'Request Field-Level Corrections'}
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
                        placeholder={
                          fieldKey === 'base_location_address'
                            ? isAr
                              ? 'مثال: يرجى كتابة رقم العمارة والدور'
                              : 'e.g. Please include building & floor'
                            : isAr
                            ? 'سبب التصحيح المطلوب...'
                            : 'Correction instruction...'
                        }
                        className="sm:col-span-7 min-h-[36px] px-2.5 py-1.5 text-xs border border-stone-300 rounded-lg disabled:bg-stone-100"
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
                  onChange={(e) => {
                    setKycReason(e.target.value);
                    setKycInlineError(null);
                  }}
                  placeholder={
                    isAr
                      ? 'اكتب سبب القرار الإداري أو سبب التأخير...'
                      : 'Enter reason for rejection, suspension, or delay...'
                  }
                  className="w-full min-h-[38px] px-3 py-2 text-xs border border-stone-300 rounded-lg"
                />
              </div>

              {kycInlineError && (
                <p className="text-xs text-[#B91C1C]" role="alert">
                  {kycInlineError}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setKycInlineError(null);
                    onReviewKyc({
                      providerId: selectedProvider.id,
                      action: 'APPROVE',
                      reason: kycReason,
                    });
                    setKycReason('');
                  }}
                  className="min-h-[38px] px-3.5 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg whitespace-nowrap"
                >
                  {isAr ? 'اعتماد التوثيق' : 'Approve KYC'}
                </button>
                <button
                  type="button"
                  onClick={handleRequestCorrection}
                  className="min-h-[38px] px-3 py-2 text-xs font-semibold text-[#B45309] bg-amber-50 border border-amber-300 hover:bg-amber-100 rounded-lg whitespace-nowrap"
                >
                  {isAr ? 'طلب تصحيح الحقول' : 'Request Correction'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (kycReason.trim().length < 3) {
                      setKycInlineError(
                        isAr
                          ? 'يرجى كتابة سبب التأخير أولاً (3 أحرف على الأقل).'
                          : 'Please enter the delay reason first (3+ chars).'
                      );
                      return;
                    }
                    setKycInlineError(null);
                    onReviewKyc({
                      providerId: selectedProvider.id,
                      action: 'SET_DELAY_REASON',
                      reason: kycReason.trim(),
                    });
                    setKycReason('');
                  }}
                  className="min-h-[38px] px-3 py-2 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg whitespace-nowrap"
                >
                  {isAr ? 'سبب تأخير' : 'Set Delay'}
                </button>
                <button
                  type="button"
                  onClick={() => triggerDangerousKycAction('REJECT')}
                  className="min-h-[38px] px-3 py-2 text-xs font-semibold text-[#B91C1C] bg-white border border-red-200 hover:bg-red-50 rounded-lg whitespace-nowrap"
                >
                  {isAr ? 'رفض' : 'Reject'}
                </button>
                <button
                  type="button"
                  onClick={() => triggerDangerousKycAction('SUSPEND')}
                  className="min-h-[38px] px-3 py-2 text-xs font-semibold text-[#B91C1C] bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg whitespace-nowrap"
                >
                  {isAr ? 'تعليق التوثيق' : 'Suspend KYC'}
                </button>
              </div>
            </section>
          )}
        </div>
      )}

      {/* TAB 2: Account Control Plane */}
      {!isProfileReviewOnly && effectiveTab === 'accounts' && (
        <div className="space-y-4">
          <div className="bg-white border border-stone-200 rounded-xl p-5 space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label htmlFor="acp-visible-reason" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'سبب التعليق الظاهر للمستخدم (إلزامي قبل التعليق)' : 'User-Visible Suspension Reason (Required)'}
                </label>
                <input
                  id="acp-visible-reason"
                  type="text"
                  value={acpReason}
                  onChange={(e) => {
                    setAcpReason(e.target.value);
                    setAcpError(null);
                  }}
                  placeholder={
                    isAr
                      ? 'مثال: مراجعة أمنية مؤقتة على طلبات الحساب'
                      : 'e.g. Temporary policy review on account activity'
                  }
                  className="w-full min-h-[38px] px-3 py-2 text-xs border border-stone-300 rounded-lg"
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
                  className="w-full min-h-[38px] px-3 py-2 text-xs border border-stone-300 rounded-lg"
                />
              </div>
            </div>
            {acpError && (
              <p className="text-xs text-[#B91C1C]" role="alert">
                {acpError}
              </p>
            )}
          </div>

          <section className="bg-white border border-stone-200 rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-stone-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <h2 className="text-sm font-bold text-[#14171A]">
                {isAr
                  ? 'لوحة التحكم في حالة الحسابات (مستقلة عن التوثيق)'
                  : 'Account Status Control Plane (Independent of KYC)'}
              </h2>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-stone-400 absolute start-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    value={acpSearch}
                    onChange={(e) => {
                      setAcpSearch(e.target.value);
                      setAcpPageSize(25);
                    }}
                    placeholder={isAr ? 'بحث بالاسم أو البريد...' : 'Search account...'}
                    aria-label={isAr ? 'بحث في الحسابات' : 'Search accounts'}
                    className="min-h-[34px] ps-8 pe-2.5 py-1 text-xs border border-stone-300 rounded-lg w-44"
                  />
                </div>
                <select
                  aria-label={isAr ? 'تصفية بالدور' : 'Filter by role'}
                  value={acpRoleFilter}
                  onChange={(e) => {
                    setAcpRoleFilter(e.target.value as 'ALL' | 'CUSTOMER' | 'PROVIDER');
                    setAcpPageSize(25);
                  }}
                  className="min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
                >
                  <option value="ALL">{isAr ? 'كل الأدوار' : 'All Roles'}</option>
                  <option value="CUSTOMER">{labelUserRole('CUSTOMER', locale)}</option>
                  <option value="PROVIDER">{labelUserRole('PROVIDER', locale)}</option>
                </select>
                <select
                  aria-label={isAr ? 'تصفية بالحالة' : 'Filter by status'}
                  value={acpStatusFilter}
                  onChange={(e) => {
                    setAcpStatusFilter(e.target.value as 'ALL' | AccountStatus);
                    setAcpPageSize(25);
                  }}
                  className="min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
                >
                  <option value="ALL">{isAr ? 'كل الحالات' : 'All Statuses'}</option>
                  <option value="ACTIVE">{labelAccountStatus('ACTIVE', locale)}</option>
                  <option value="SUSPENDED">{labelAccountStatus('SUSPENDED', locale)}</option>
                </select>
              </div>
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
                  {filteredAccounts.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-xs text-stone-500">
                        {isAr ? 'لا توجد حسابات مطابقة للتصفية.' : 'No matching accounts.'}
                      </td>
                    </tr>
                  ) : (
                    visibleAccounts.map((acc) => (
                      <tr key={acc.id} className="hover:bg-stone-50/60">
                        <td className="py-3 px-4">
                          <p className="font-semibold text-[#14171A]">{acc.name}</p>
                          <p className="text-xs text-stone-500 font-mono-num">{acc.email}</p>
                        </td>
                        <td className="py-3 px-4 text-xs text-stone-600 whitespace-nowrap">
                          {labelUserRole(acc.role, locale)}
                        </td>
                        <td className={`py-3 px-4 text-xs font-bold whitespace-nowrap ${statusColorClass(acc.status)}`}>
                          {labelAccountStatus(acc.status, locale)}
                        </td>
                        <td className="py-3 px-4 text-xs text-stone-600">
                          {acc.reason || '—'}
                        </td>
                        <td className="py-3 px-4 text-end whitespace-nowrap">
                          {acc.status === 'ACTIVE' ? (
                            <button
                              type="button"
                              onClick={() => triggerSuspendAccount(acc)}
                              className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-[#B91C1C] bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg inline-flex items-center gap-1"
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
                              className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-[#15803D] bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-lg inline-flex items-center gap-1"
                            >
                              <ShieldCheck className="w-3.5 h-3.5" />
                              <span>{isAr ? 'إعادة التفعيل' : 'Reactivate'}</span>
                            </button>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            {filteredAccounts.length > visibleAccounts.length && (
              <div className="px-5 py-3 border-t border-stone-100 flex justify-center">
                <button
                  type="button"
                  data-testid="admin-accounts-load-more"
                  onClick={() => setAcpPageSize((n) => n + 25)}
                  className="min-h-[36px] px-4 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
                >
                  {isAr
                    ? `عرض المزيد (${visibleAccounts.length} / ${filteredAccounts.length})`
                    : `Load More (${visibleAccounts.length} / ${filteredAccounts.length})`}
                </button>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 3: Categories, Match Fees & Platform Settings */}
      {!isProfileReviewOnly && effectiveTab === 'fees' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Match Fee Config Form */}
            <section className="lg:col-span-6 bg-white border border-stone-200 rounded-xl p-5 space-y-4">
              <div>
                <h2 className="text-base font-bold text-[#14171A]">
                  {isAr ? 'تكوين رسوم المطابقة' : 'Match Fee Configuration'}
                </h2>
                <p className="text-xs text-stone-500 mt-1">
                  {isAr
                    ? 'الأولوية: تخصيص الفئة ← الفئة الأم ← افتراضي النشاط (يُتخطى لفئات الخدمات والمنتجات معاً) ← الافتراضي العام. يؤثر على الطلبات الجديدة فقط.'
                    : 'Precedence: Category → Parent → Activity (skipped on combined categories) → General. Affects future jobs only.'}
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="fee-side-select" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'الطرف' : 'Fee Side'}
                  </label>
                  <select
                    id="fee-side-select"
                    value={feeSide}
                    onChange={(e) => setFeeSide(e.target.value as FeeSide)}
                    className="w-full min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
                  >
                    <option value="CUSTOMER">{labelUserRole('CUSTOMER', locale)}</option>
                    <option value="PROVIDER">{labelUserRole('PROVIDER', locale)}</option>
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
                    className="w-full min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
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
                    className="w-full min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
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
                    className="w-full min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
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
                    inputMode="decimal"
                    min={0}
                    max={10000}
                    value={feeAmount}
                    onChange={(e) => setFeeAmount(e.target.value)}
                    className="w-full min-h-[38px] px-3 py-2 text-sm font-mono-num border border-stone-300 rounded-lg"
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
                  className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg whitespace-nowrap shrink-0"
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
                      ? categoryMap.get(cfg.categoryId) ?? null
                      : null;
                    return (
                      <div key={cfg.id} className="py-2 flex items-center justify-between gap-2">
                        <span className="text-stone-700">
                          <strong>{labelUserRole(cfg.side, locale)}</strong> ·{' '}
                          {labelFeeScope(cfg.scope, locale)}
                          {cat ? ` (${isAr ? cat.nameAr : cat.nameEn})` : ''}
                          {cfg.activityType ? ` (${labelActivityType(cfg.activityType, locale)})` : ''}
                        </span>
                        <span className="font-mono-num font-bold text-[#14171A] shrink-0">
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

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="set-open-win" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'نافذة فتح الطلب (دقيقة)' : 'Job Open Window (min)'}
                  </label>
                  <input
                    id="set-open-win"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={1440}
                    value={openWinInput}
                    onChange={(e) => setOpenWinInput(e.target.value)}
                    className="w-full min-h-[38px] px-3 py-2 text-sm font-mono-num border border-stone-300 rounded-lg"
                  />
                </div>
                <div>
                  <label htmlFor="set-max-win" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'الحد الأقصى للنافذة (دقيقة)' : 'Max Open Window Cap (min)'}
                  </label>
                  <input
                    id="set-max-win"
                    type="number"
                    inputMode="numeric"
                    min={15}
                    max={1440}
                    value={maxWinInput}
                    onChange={(e) => setMaxWinInput(e.target.value)}
                    className="w-full min-h-[38px] px-3 py-2 text-sm font-mono-num border border-stone-300 rounded-lg"
                  />
                </div>
                <div>
                  <label htmlFor="set-comm-win" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'نافذة التواصل بعد المطابقة (ساعة)' : 'Communication Window (hrs)'}
                  </label>
                  <input
                    id="set-comm-win"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={720}
                    value={commWinInput}
                    onChange={(e) => setCommWinInput(e.target.value)}
                    className="w-full min-h-[38px] px-3 py-2 text-sm font-mono-num border border-stone-300 rounded-lg"
                  />
                </div>
                <div>
                  <label htmlFor="set-min-topup" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'الحد الأدنى للشحن (ج.م)' : 'Min Wallet Top-Up (EGP)'}
                  </label>
                  <input
                    id="set-min-topup"
                    type="number"
                    inputMode="decimal"
                    min={1}
                    value={minTopUpInput}
                    onChange={(e) => setMinTopUpInput(e.target.value)}
                    className="w-full min-h-[38px] px-3 py-2 text-sm font-mono-num border border-stone-300 rounded-lg"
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
                className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#14171A] hover:bg-stone-800 rounded-lg whitespace-nowrap"
              >
                {isAr ? 'حفظ الإعدادات العالمية' : 'Save Platform Settings'}
              </button>
            </section>
          </div>

          {/* Adopted Taxonomy Table with Editable Open Window */}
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
                    <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'تخصيص النافذة (دقيقة)' : 'Window Override (min)'}</th>
                    <th className="py-2.5 px-4 text-end font-semibold">{isAr ? 'الحالة' : 'State'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {state.categories.map((cat) => (
                    <tr key={cat.id} className="hover:bg-stone-50/60">
                      <td className="py-2.5 px-4 font-semibold text-[#14171A] whitespace-nowrap">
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
                          className="min-h-[32px] px-2 py-1 text-xs bg-white border border-stone-300 rounded"
                        >
                          <option value="SERVICES">{labelActivityType('SERVICES', locale)}</option>
                          <option value="PRODUCTS_AND_GOODS">
                            {labelActivityType('PRODUCTS_AND_GOODS', locale)}
                          </option>
                          <option value="BOTH">{labelActivityType('BOTH', locale)}</option>
                        </select>
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            min={1}
                            max={state.settings.maxOpenWindowMinutes}
                            aria-label={`${cat.nameEn} open window override`}
                            placeholder={isAr ? 'افتراضي' : 'Default'}
                            value={cat.openWindowMinutes ?? ''}
                            onChange={(e) => {
                              const raw = e.target.value.trim();
                              onUpdateCategory({
                                categoryId: cat.id,
                                activityApplicability: cat.activityApplicability,
                                openWindowMinutes: raw === '' ? null : Number(raw),
                                isActive: cat.isActive,
                              });
                            }}
                            className="w-24 min-h-[30px] px-2 py-1 text-xs font-mono-num bg-white border border-stone-300 rounded"
                          />
                          {cat.openWindowMinutes !== null && (
                            <button
                              type="button"
                              onClick={() =>
                                onUpdateCategory({
                                  categoryId: cat.id,
                                  activityApplicability: cat.activityApplicability,
                                  openWindowMinutes: null,
                                  isActive: cat.isActive,
                                })
                              }
                              className="text-[11px] text-stone-500 hover:text-[#14171A] underline"
                            >
                              {isAr ? 'افتراضي' : 'Reset'}
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-4 text-end whitespace-nowrap">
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

      {/* TAB 4: Platform Credits (Bulk + Single), Approvals, Reviews & Financial Maintenance */}
      {!isProfileReviewOnly && effectiveTab === 'ops' && (
        <div className="space-y-6">
          {/* Platform Credit & Bulk Grant Hub (Customers / Providers / Individual) */}
          <section
            data-testid="admin-promo-hub"
            className="bg-white border border-stone-200 rounded-xl p-5 space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
              <div>
                <h2 className="text-base font-bold text-[#14171A] inline-flex items-center gap-2">
                  <Gift className="w-4 h-4 text-[#0F766E]" />
                  <span>
                    {isAr
                      ? 'منح الرصيد المنصي والترويجي (جماعي أو فردي)'
                      : 'Platform Credit Grants (Bulk & Individual)'}
                  </span>
                </h2>
                <p className="text-xs text-stone-500 mt-1">
                  {isAr
                    ? 'يمكنك منح رصيد منصي لجميع العملاء دفعة واحدة أو لجميع مقدمي الخدمة دفعة واحدة، أو لمستخدم محدد، مع إشعار فوري وتسجيل في سجل التدقيق.'
                    : 'Issue platform credit to all customers at once, all service providers at once, everyone, or a specific user with instant notification and audit logging.'}
                </p>
              </div>
            </div>

            {/* Shared Credit Parameters */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div>
                <label htmlFor="promo-code-input" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'كود الحملة / الرصيد' : 'Credit Code'}
                </label>
                <input
                  id="promo-code-input"
                  type="text"
                  value={promoCode}
                  onChange={(e) => {
                    setPromoCode(e.target.value.toUpperCase());
                    setPromoError(null);
                  }}
                  placeholder="BONUS20"
                  className="w-full min-h-[38px] px-3 py-2 text-xs font-mono-num uppercase border border-stone-300 rounded-lg"
                />
              </div>

              <div>
                <label htmlFor="promo-discount-type" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'نوع الرصيد المنصي' : 'Credit Type'}
                </label>
                <select
                  id="promo-discount-type"
                  value={promoDiscountType}
                  onChange={(e) => {
                    setPromoDiscountType(e.target.value as 'FIXED_EGP' | 'FREE_MATCH');
                    setPromoError(null);
                  }}
                  className="w-full min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
                >
                  <option value="FIXED_EGP">
                    {isAr ? 'مبلغ ثابت (ج.م)' : 'Fixed EGP Amount'}
                  </option>
                  <option value="FREE_MATCH">
                    {isAr ? 'مطابقة مجانية كاملة' : 'Free Match Coverage'}
                  </option>
                </select>
              </div>

              <div>
                <label htmlFor="promo-value-input" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'القيمة (ج.م)' : 'Amount (EGP)'}
                </label>
                <input
                  id="promo-value-input"
                  type="number"
                  inputMode="decimal"
                  min={1}
                  max={10000}
                  disabled={promoDiscountType === 'FREE_MATCH'}
                  value={promoDiscountType === 'FREE_MATCH' ? '0' : promoValue}
                  onChange={(e) => {
                    setPromoValue(e.target.value);
                    setPromoError(null);
                  }}
                  className="w-full min-h-[38px] px-3 py-2 text-xs font-mono-num border border-stone-300 rounded-lg disabled:bg-stone-100 disabled:text-stone-400"
                />
              </div>

              <div>
                <label htmlFor="promo-days-input" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'مدة الصلاحية (أيام)' : 'Valid For (Days)'}
                </label>
                <input
                  id="promo-days-input"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={365}
                  value={promoValidDays}
                  onChange={(e) => {
                    setPromoValidDays(e.target.value);
                    setPromoError(null);
                  }}
                  className="w-full min-h-[38px] px-3 py-2 text-xs font-mono-num border border-stone-300 rounded-lg"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center">
              <div>
                <label htmlFor="promo-custom-title" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'عنوان العرض للمستخدمين (اختياري)' : 'Campaign Title (Optional)'}
                </label>
                <input
                  id="promo-custom-title"
                  type="text"
                  value={promoCustomTitle}
                  onChange={(e) => setPromoCustomTitle(e.target.value)}
                  placeholder={
                    isAr ? 'مثال: هدية المنصة لجميع العملاء' : 'e.g. Platform Appreciation Credit'
                  }
                  className="w-full min-h-[38px] px-3 py-2 text-xs border border-stone-300 rounded-lg"
                />
              </div>
              <label className="flex items-center gap-2 text-xs text-stone-700 cursor-pointer pt-4 sm:pt-5">
                <input
                  type="checkbox"
                  checked={promoOnlyActive}
                  onChange={(e) => setPromoOnlyActive(e.target.checked)}
                  className="accent-[#0F766E]"
                />
                <span>
                  {isAr
                    ? 'شمل الحسابات النشطة فقط عند المنح الجماعي (استبعاد الموقوفة)'
                    : 'Active accounts only for bulk grants (exclude suspended accounts)'}
                </span>
              </label>
            </div>

            {promoError && (
              <p className="text-xs text-[#B91C1C]" role="alert">
                {promoError}
              </p>
            )}

            {/* Bulk Grant Action Bar */}
            <div className="p-4 rounded-xl bg-stone-50 border border-stone-200 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-bold text-[#14171A]">
                  {isAr ? 'منح جماعي بضغطة واحدة (مع منع التكرار)' : 'One-Click Bulk Platform Credit Grant (Duplicate-Safe)'}
                </p>
                {bulkPreview.ALL_USERS.skipped > 0 && (
                  <span className="text-[11px] font-medium text-[#B45309]">
                    {isAr
                      ? `${bulkPreview.ALL_USERS.skipped} حساب يمتلك الكود ${promoCode.trim().toUpperCase()} بالفعل وسيتم تخطيه`
                      : `${bulkPreview.ALL_USERS.skipped} account(s) already hold ${promoCode.trim().toUpperCase()} and will be skipped`}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <button
                  type="button"
                  data-testid="bulk-grant-customers-btn"
                  disabled={bulkPreview.ALL_CUSTOMERS.total === 0}
                  onClick={() => triggerBulkPromo('ALL_CUSTOMERS')}
                  className="min-h-[42px] px-4 py-2.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 inline-flex items-center justify-center gap-2 whitespace-nowrap"
                >
                  <Users className="w-4 h-4 shrink-0" />
                  <span>
                    {isAr
                      ? `منح جميع العملاء (${bulkPreview.ALL_CUSTOMERS.eligible}/${bulkPreview.ALL_CUSTOMERS.total})`
                      : `Grant All Customers (${bulkPreview.ALL_CUSTOMERS.eligible}/${bulkPreview.ALL_CUSTOMERS.total})`}
                  </span>
                </button>

                <button
                  type="button"
                  data-testid="bulk-grant-providers-btn"
                  disabled={bulkPreview.ALL_PROVIDERS.total === 0}
                  onClick={() => triggerBulkPromo('ALL_PROVIDERS')}
                  className="min-h-[42px] px-4 py-2.5 text-xs font-semibold text-white bg-[#14171A] hover:bg-stone-800 rounded-lg disabled:opacity-40 inline-flex items-center justify-center gap-2 whitespace-nowrap"
                >
                  <Briefcase className="w-4 h-4 shrink-0" />
                  <span>
                    {isAr
                      ? `منح جميع مقدمي الخدمة (${bulkPreview.ALL_PROVIDERS.eligible}/${bulkPreview.ALL_PROVIDERS.total})`
                      : `Grant All Providers (${bulkPreview.ALL_PROVIDERS.eligible}/${bulkPreview.ALL_PROVIDERS.total})`}
                  </span>
                </button>

                <button
                  type="button"
                  data-testid="bulk-grant-all-btn"
                  disabled={bulkPreview.ALL_USERS.total === 0}
                  onClick={() => triggerBulkPromo('ALL_USERS')}
                  className="min-h-[42px] px-4 py-2.5 text-xs font-semibold text-[#0F766E] bg-white border border-[#0F766E] hover:bg-teal-50 rounded-lg disabled:opacity-40 inline-flex items-center justify-center gap-2 whitespace-nowrap"
                >
                  <Gift className="w-4 h-4 shrink-0" />
                  <span>
                    {isAr
                      ? `منح الجميع معاً (${bulkPreview.ALL_USERS.eligible}/${bulkPreview.ALL_USERS.total})`
                      : `Grant Everyone (${bulkPreview.ALL_USERS.eligible}/${bulkPreview.ALL_USERS.total})`}
                  </span>
                </button>
              </div>
            </div>

            {/* Individual User Grant */}
            <div className="pt-3 border-t border-stone-100 grid grid-cols-1 sm:grid-cols-12 items-end gap-3">
              <div className="sm:col-span-4">
                <label htmlFor="single-promo-user" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'اختر من المستخدمين المتاحين' : 'Select Listed User'}
                </label>
                <select
                  id="single-promo-user"
                  value={
                    customerMap.has(promoUserId) || providerMap.has(promoUserId) ? promoUserId : ''
                  }
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setPromoUserId(nextId);
                    if (customerMap.has(nextId)) {
                      setPromoTargetRole('CUSTOMER');
                    } else if (providerMap.has(nextId)) {
                      setPromoTargetRole('PROVIDER');
                    }
                    setPromoError(null);
                  }}
                  className="w-full min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
                >
                  <option value="">
                    {isAr ? '— اختر أو أدخل المعرف —' : '— Select or enter UID —'}
                  </option>
                  {state.customers.filter((c) => !cloudAdminEnabled || !isSyntheticDemoAccountId(c.id)).length > 0 && (
                    <optgroup label={isAr ? 'العملاء' : 'Customers'}>
                      {state.customers
                        .filter((c) => !cloudAdminEnabled || !isSyntheticDemoAccountId(c.id))
                        .slice(0, 100)
                        .map((c) => (
                          <option key={c.id} value={c.id}>
                            {isAr ? c.fullNameAr : c.fullNameEn}
                          </option>
                        ))}
                    </optgroup>
                  )}
                  {state.providers.filter((p) => !cloudAdminEnabled || !isSyntheticDemoAccountId(p.id)).length > 0 && (
                    <optgroup label={isAr ? 'مقدمو الخدمة' : 'Providers'}>
                      {state.providers
                        .filter((p) => !cloudAdminEnabled || !isSyntheticDemoAccountId(p.id))
                        .slice(0, 100)
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {isAr ? p.fullNameAr : p.fullNameEn}
                          </option>
                        ))}
                    </optgroup>
                  )}
                </select>
              </div>
              <div className="sm:col-span-3">
                <label htmlFor="single-promo-user-id" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'معرف المستخدم (UID)' : 'Target User ID'}
                </label>
                <input
                  id="single-promo-user-id"
                  type="text"
                  value={promoUserId}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPromoUserId(val);
                    if (customerMap.has(val.trim())) {
                      setPromoTargetRole('CUSTOMER');
                    } else if (providerMap.has(val.trim())) {
                      setPromoTargetRole('PROVIDER');
                    }
                    setPromoError(null);
                  }}
                  placeholder={isAr ? 'أدخل UID المستهدف' : 'Enter target UID'}
                  className="w-full min-h-[38px] px-3 py-2 text-xs font-mono-num bg-white border border-stone-300 rounded-lg"
                />
              </div>
              <div className="sm:col-span-3">
                <label htmlFor="single-promo-target-role" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'الدور المستهدف' : 'Target Role'}
                </label>
                <select
                  id="single-promo-target-role"
                  value={promoTargetRole}
                  onChange={(e) => {
                    setPromoTargetRole(e.target.value === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER');
                    setPromoError(null);
                  }}
                  className="w-full min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
                >
                  <option value="CUSTOMER">{isAr ? 'عميل (CUSTOMER)' : 'Customer (CUSTOMER)'}</option>
                  <option value="PROVIDER">
                    {isAr ? 'مقدم خدمة (PROVIDER)' : 'Provider (PROVIDER)'}
                  </option>
                </select>
              </div>
              <button
                type="button"
                data-testid="single-promo-grant-btn"
                disabled={isGrantingSinglePromo}
                onClick={() => void handleSinglePromoGrant()}
                className="sm:col-span-2 min-h-[38px] px-4 py-2 text-xs font-semibold text-stone-800 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg whitespace-nowrap disabled:opacity-50"
              >
                {isGrantingSinglePromo
                  ? isAr
                    ? 'جارٍ المنح...'
                    : 'Issuing...'
                  : isAr
                  ? 'إصدار للمستخدم'
                  : 'Issue Credit'}
              </button>
            </div>
          </section>

          {/* Financial Maintenance Runner */}
          <section className="bg-white border border-stone-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-bold text-[#14171A]">
                {isAr ? 'تشغيل الصيانة المالية (إغلاق المنتهي وفك الحجوزات)' : 'Financial Maintenance Runner'}
              </h2>
              <p className="text-xs text-stone-500 mt-1">
                {isAr
                  ? 'يُغلق الطلبات التي انتهت نافذتها ويفك الحجوزات المالية وينهي الأرصدة الترويجية منتهية الصلاحية.'
                  : 'Closes elapsed open jobs, releases active holds, and expires stale promotion credits.'}
              </p>
            </div>
            <button
              type="button"
              onClick={onRunMaintenance}
              className="min-h-[40px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0"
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
                  {state.categoryRequests.slice(0, catReqPageSize).map((req) => {
                    const prov = providerMap.get(req.providerId);
                    const targetCat = categoryMap.get(req.targetCategoryId);
                    const noteVal = catDecisionNotes[req.id] ?? '';
                    return (
                      <div key={req.id} className="py-3 space-y-2">
                        <div className="flex items-center justify-between text-xs gap-2">
                          <span className="font-bold text-[#14171A]">
                            {isAr ? prov?.fullNameAr : prov?.fullNameEn}
                          </span>
                          <span className={`font-semibold ${statusColorClass(req.status)}`}>
                            {labelWorkflowStatus(req.status, locale)}
                          </span>
                        </div>
                        <p className="text-xs text-stone-600">
                          {labelCategoryRequestType(req.requestType, locale)} →{' '}
                          {isAr ? targetCat?.nameAr : targetCat?.nameEn} · {req.reason}
                        </p>
                        {req.status === 'PENDING_REVIEW' && (
                          <div className="space-y-2 pt-1">
                            <input
                              type="text"
                              value={noteVal}
                              onChange={(e) =>
                                setCatDecisionNotes((prev) => ({ ...prev, [req.id]: e.target.value }))
                              }
                              placeholder={isAr ? 'ملاحظة القرار (اختياري)...' : 'Decision note (optional)...'}
                              className="w-full min-h-[34px] px-2.5 py-1 text-xs border border-stone-300 rounded-lg"
                            />
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  onDecideCategoryRequest(
                                    req.id,
                                    'APPROVED',
                                    noteVal.trim() || (isAr ? 'معتمد من العمليات' : 'Approved by operations')
                                  )
                                }
                                className="min-h-[32px] px-3 py-1 text-xs font-semibold text-white bg-[#0F766E] rounded-md"
                              >
                                {isAr ? 'اعتماد' : 'Approve'}
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  onDecideCategoryRequest(
                                    req.id,
                                    'REJECTED',
                                    noteVal.trim() || (isAr ? 'مرفوض لعدم استيفاء الشروط' : 'Rejected by operations')
                                  )
                                }
                                className="min-h-[32px] px-3 py-1 text-xs font-semibold text-[#B91C1C] border border-red-200 rounded-md"
                              >
                                {isAr ? 'رفض' : 'Reject'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {state.categoryRequests.length > catReqPageSize && (
                    <div className="pt-2.5 flex justify-center">
                      <button
                        type="button"
                        onClick={() => setCatReqPageSize((n) => n + 25)}
                        className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
                      >
                        {isAr
                          ? `عرض المزيد (${Math.min(catReqPageSize, state.categoryRequests.length)} / ${state.categoryRequests.length})`
                          : `Load More (${Math.min(catReqPageSize, state.categoryRequests.length)} / ${state.categoryRequests.length})`}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Reclassification Queue + Admin Initiate Form */}
            <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-[#14171A]">
                  {isAr ? 'طلبات إعادة التصنيف' : 'Provider Reclassification Queue'}
                </h2>
                <button
                  type="button"
                  onClick={() => {
                    setShowProposeReclass((v) => !v);
                    setProposeError(null);
                  }}
                  className="text-xs font-semibold text-[#0F766E] hover:underline whitespace-nowrap"
                >
                  {showProposeReclass
                    ? isAr
                      ? 'إغلاق النموذج'
                      : 'Close Form'
                    : isAr
                    ? '+ اقتراح إعادة تصنيف'
                    : '+ Propose Reclassification'}
                </button>
              </div>

              {showProposeReclass && (
                <div className="p-3.5 rounded-lg bg-stone-50 border border-stone-200 space-y-2.5">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <select
                      aria-label={isAr ? 'اختر مقدم الخدمة' : 'Select provider'}
                      value={proposeProviderId}
                      onChange={(e) => setProposeProviderId(e.target.value)}
                      className="min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
                    >
                      {state.providers.slice(0, 100).map((p) => (
                        <option key={p.id} value={p.id}>
                          {isAr ? p.fullNameAr : p.fullNameEn}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={isAr ? 'نوع مقدم الخدمة المستهدف' : 'Target provider type'}
                      value={proposeProvType}
                      onChange={(e) => setProposeProvType(e.target.value as ProviderType)}
                      className="min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
                    >
                      {(['CRAFTSMAN', 'SHOP_STORE', 'TRADER_MERCHANT', 'SERVICE_PROVIDER', 'HYBRID'] as ProviderType[]).map(
                        (pt) => (
                          <option key={pt} value={pt}>
                            {labelProviderType(pt, locale)}
                          </option>
                        )
                      )}
                    </select>
                    <select
                      aria-label={isAr ? 'نوع النشاط المستهدف' : 'Target activity type'}
                      value={proposeActType}
                      onChange={(e) => setProposeActType(e.target.value as ActivityType)}
                      className="min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
                    >
                      {(['SERVICES', 'PRODUCTS_AND_GOODS', 'BOTH'] as ActivityType[]).map((at) => (
                        <option key={at} value={at}>
                          {labelActivityType(at, locale)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      value={proposeReason}
                      onChange={(e) => setProposeReason(e.target.value)}
                      placeholder={
                        isAr ? 'سبب مقترح إعادة التصنيف...' : 'Reason for proposed reclassification...'
                      }
                      className="flex-1 min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
                    />
                    <button
                      type="button"
                      onClick={handleProposeReclassSubmit}
                      className="min-h-[34px] px-3 py-1 text-xs font-semibold text-white bg-[#0F766E] rounded-lg whitespace-nowrap"
                    >
                      {isAr ? 'إرسال المقترح' : 'Send Proposal'}
                    </button>
                  </div>
                  {proposeError && (
                    <p className="text-xs text-[#B91C1C]" role="alert">
                      {proposeError}
                    </p>
                  )}
                </div>
              )}

              {state.reclassificationRequests.length === 0 ? (
                <p className="text-xs text-stone-500">
                  {isAr ? 'لا توجد طلبات إعادة تصنيف حالياً.' : 'No reclassification requests yet.'}
                </p>
              ) : (
                <div className="divide-y divide-stone-100">
                  {state.reclassificationRequests.slice(0, reclassPageSize).map((req) => {
                    const prov = providerMap.get(req.providerId);
                    const noteVal = reclassDecisionNotes[req.id] ?? '';
                    return (
                      <div key={req.id} className="py-3 space-y-2">
                        <div className="flex items-center justify-between text-xs gap-2">
                          <span className="font-bold text-[#14171A]">
                            {isAr ? prov?.fullNameAr : prov?.fullNameEn}
                          </span>
                          <span className={`font-semibold ${statusColorClass(req.status)}`}>
                            {labelWorkflowStatus(req.status, locale)}
                          </span>
                        </div>
                        <p className="text-xs text-stone-600">
                          {labelProviderType(req.targetProviderType, locale)} ·{' '}
                          {labelActivityType(req.targetActivityType, locale)} — {req.reason}
                        </p>
                        {req.status === 'PENDING_REVIEW' && (
                          <div className="space-y-2 pt-1">
                            <input
                              type="text"
                              value={noteVal}
                              onChange={(e) =>
                                setReclassDecisionNotes((prev) => ({
                                  ...prev,
                                  [req.id]: e.target.value,
                                }))
                              }
                              placeholder={isAr ? 'ملاحظة الاعتماد أو الرفض...' : 'Approval or rejection note...'}
                              className="w-full min-h-[34px] px-2.5 py-1 text-xs border border-stone-300 rounded-lg"
                            />
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  onDecideReclassification(
                                    req.id,
                                    'APPROVE',
                                    noteVal.trim() || (isAr ? 'تم التحقق والاعتماد' : 'Verified')
                                  )
                                }
                                className="min-h-[32px] px-3 py-1 text-xs font-semibold text-white bg-[#0F766E] rounded-md"
                              >
                                {isAr ? 'اعتماد' : 'Approve'}
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  onDecideReclassification(
                                    req.id,
                                    'REJECT',
                                    noteVal.trim() || (isAr ? 'المستندات غير مكتملة' : 'Missing verification evidence')
                                  )
                                }
                                className="min-h-[32px] px-3 py-1 text-xs font-semibold text-[#B91C1C] border border-red-200 rounded-md"
                              >
                                {isAr ? 'رفض' : 'Reject'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {state.reclassificationRequests.length > reclassPageSize && (
                    <div className="pt-2.5 flex justify-center">
                      <button
                        type="button"
                        onClick={() => setReclassPageSize((n) => n + 25)}
                        className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
                      >
                        {isAr
                          ? `عرض المزيد (${Math.min(reclassPageSize, state.reclassificationRequests.length)} / ${state.reclassificationRequests.length})`
                          : `Load More (${Math.min(reclassPageSize, state.reclassificationRequests.length)} / ${state.reclassificationRequests.length})`}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>

          {/* Review Moderation */}
          <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-3">
            <h2 className="text-sm font-bold text-[#14171A]">
              {isAr ? 'مراجعة وإشراف التقييمات' : 'Review Moderation'}
            </h2>
            {state.reviews.length === 0 ? (
              <p className="text-xs text-stone-500">
                {isAr ? 'لا توجد تقييمات مسجلة بعد.' : 'No reviews recorded yet.'}
              </p>
            ) : (
              <div className="divide-y divide-stone-100">
                {state.reviews.slice(0, reviewsPageSize).map((rev) => {
                  const prov = providerMap.get(rev.providerId);
                  const cust = customerMap.get(rev.customerId);
                  return (
                    <div key={rev.id} className="py-2.5 flex items-start justify-between gap-3 text-xs">
                      <div className="space-y-0.5">
                        <p className="font-semibold text-[#14171A]">
                          <span className="font-mono-num text-[#B45309]">★ {rev.rating}/5</span>
                          {' · '}
                          {isAr ? prov?.fullNameAr ?? rev.providerId : prov?.fullNameEn ?? rev.providerId}
                          <span className="text-stone-400 font-normal">
                            {' '}
                            ({isAr ? cust?.fullNameAr : cust?.fullNameEn})
                          </span>
                          {rev.isHidden && (
                            <span className="text-[#B91C1C] ms-1.5">
                              [{isAr ? 'مخفي' : 'Hidden'}]
                            </span>
                          )}
                        </p>
                        <p className="text-stone-600">{rev.comment || '—'}</p>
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
                        className="min-h-[30px] px-2.5 py-1 text-xs font-semibold text-[#0F766E] hover:bg-teal-50 rounded-md whitespace-nowrap shrink-0"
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
                  );
                })}
                {state.reviews.length > reviewsPageSize && (
                  <div className="pt-2.5 flex justify-center">
                    <button
                      type="button"
                      onClick={() => setReviewsPageSize((n) => n + 25)}
                      className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
                    >
                      {isAr
                        ? `عرض المزيد (${Math.min(reviewsPageSize, state.reviews.length)} / ${state.reviews.length})`
                        : `Load More (${Math.min(reviewsPageSize, state.reviews.length)} / ${state.reviews.length})`}
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 5: Immutable Audit Log */}
      {!isProfileReviewOnly && effectiveTab === 'audit' && (
        <section className="bg-white border border-stone-200 rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-stone-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-[#14171A]">
                {isAr ? 'سجل التدقيق الإداري غير القابل للتعديل' : 'Immutable Operations Audit Log'}
              </h2>
              <p className="text-xs text-stone-500">
                {isAr
                  ? 'توثيق كامل لكل قرار توثيق أو تسعير أو منح رصيد أو تعليق حساب'
                  : 'Every KYC, fee, credit grant, suspension, and maintenance action is recorded permanently'}
              </p>
            </div>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-stone-400 absolute start-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <label htmlFor="audit-search-input" className="sr-only">
                {isAr ? 'بحث في السجل' : 'Search audit log'}
              </label>
              <input
                id="audit-search-input"
                type="search"
                value={auditQuery}
                onChange={(e) => {
                  setAuditQuery(e.target.value);
                  setAuditPageSize(50);
                }}
                placeholder={isAr ? 'بحث بالإجراء أو المعرف...' : 'Filter by action or ID...'}
                className="min-h-[36px] ps-8 pe-3 py-1.5 text-xs border border-stone-300 rounded-lg w-full sm:w-60"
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
                {visibleAudit.map((entry) => (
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
          {filteredAudit.length > visibleAudit.length && (
            <div className="px-5 py-3 border-t border-stone-100 flex justify-center">
              <button
                type="button"
                data-testid="admin-audit-load-more"
                onClick={() => setAuditPageSize((n) => n + 50)}
                className="min-h-[36px] px-4 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
              >
                {isAr
                  ? `عرض المزيد (${visibleAudit.length} / ${filteredAudit.length})`
                  : `Load More (${visibleAudit.length} / ${filteredAudit.length})`}
              </button>
            </div>
          )}
        </section>
      )}

      {/* Confirmation Dialog for Dangerous / Bulk Admin Actions */}
      <ConfirmDialog
        open={pendingConfirm !== null}
        locale={locale}
        tone={pendingConfirm?.kind === 'BULK_PROMO' ? 'primary' : 'danger'}
        title={
          pendingConfirm?.kind === 'KYC_DANGER'
            ? pendingConfirm.action === 'REJECT'
              ? isAr
                ? 'تأكيد رفض التوثيق'
                : 'Confirm KYC Rejection'
              : isAr
              ? 'تأكيد تعليق التوثيق'
              : 'Confirm KYC Suspension'
            : pendingConfirm?.kind === 'SUSPEND_ACCOUNT'
            ? isAr
              ? 'تأكيد تعليق الحساب'
              : 'Confirm Account Suspension'
            : isAr
            ? 'تأكيد المنح الجماعي للرصيد المنصي'
            : 'Confirm Bulk Platform Credit Grant'
        }
        description={
          pendingConfirm?.kind === 'KYC_DANGER'
            ? isAr
              ? 'سيتم إيقاف توفر مقدم الخدمة فوراً وإبلاغه بسبب القرار وتسجيله في سجل التدقيق.'
              : 'This will immediately disable provider availability, notify them of the reason, and record an audit entry.'
            : pendingConfirm?.kind === 'SUSPEND_ACCOUNT'
            ? isAr
              ? 'سيدخل هذا الحساب في وضع القراءة فقط (يُمنع النشر، الشحن، القبول، والمراسلة) مع إظهار سبب التعليق للمستخدم.'
              : 'This account will enter read-only mode (no publishing, top-ups, job acceptance, or messaging) with the reason shown to the user.'
            : isAr
            ? 'سيتم إصدار رصيد منصي وإرسال إشعار لكل حساب مؤهل في المجموعة المحددة دفعة واحدة.'
            : 'A platform credit and notification will be issued to every eligible account in the selected group at once.'
        }
        details={
          pendingConfirm?.kind === 'KYC_DANGER'
            ? [
                `${isAr ? 'مقدم الخدمة:' : 'Provider:'} ${pendingConfirm.providerName}`,
                `${isAr ? 'السبب:' : 'Reason:'} ${pendingConfirm.reason}`,
              ]
            : pendingConfirm?.kind === 'SUSPEND_ACCOUNT'
            ? [
                `${isAr ? 'الحساب:' : 'Account:'} ${pendingConfirm.name} (${labelUserRole(pendingConfirm.targetRole, locale)})`,
                `${isAr ? 'السبب الظاهر:' : 'Visible Reason:'} ${pendingConfirm.visibleReason}`,
              ]
            : pendingConfirm?.kind === 'BULK_PROMO'
            ? [
                `${isAr ? 'الفئة المستهدفة:' : 'Target Group:'} ${labelBulkPromoScope(pendingConfirm.scope, locale)}`,
                `${isAr ? 'المستفيدون الجدد:' : 'New Recipients:'} ${pendingConfirm.recipientCount}${
                  pendingConfirm.skippedDuplicateCount > 0
                    ? isAr
                      ? ` (سيتم تخطي ${pendingConfirm.skippedDuplicateCount} حساب مكرر)`
                      : ` (${pendingConfirm.skippedDuplicateCount} duplicate account(s) skipped)`
                    : ''
                }`,
                `${isAr ? 'الكود والقيمة:' : 'Code & Value:'} ${pendingConfirm.code} — ${
                  pendingConfirm.discountType === 'FREE_MATCH'
                    ? `${isAr ? 'مطابقة مجانية كاملة' : 'Full Free Match'} (${isAr ? 'الحد الأقصى للتعرض المالي' : 'Max exposure'}: ${formatEgp(
                        pendingConfirm.maxExposureEgp,
                        locale
                      )})`
                    : `${formatEgp(pendingConfirm.valueEgp, locale)} (${isAr ? 'إجمالي أقصى' : 'Max exposure'}: ${formatEgp(
                        pendingConfirm.maxExposureEgp,
                        locale
                      )})`
                }`,
                `${isAr ? 'الصلاحية:' : 'Validity:'} ${pendingConfirm.validDays} ${isAr ? 'يوم' : 'days'}`,
              ]
            : undefined
        }
        confirmLabel={
          pendingConfirm?.kind === 'BULK_PROMO'
            ? isAr
              ? `تأكيد المنح (${pendingConfirm.recipientCount})`
              : `Confirm Grant (${pendingConfirm.recipientCount})`
            : isAr
            ? 'تأكيد التنفيذ'
            : 'Confirm Action'
        }
        onCancel={() => setPendingConfirm(null)}
        onConfirm={executeConfirmedAction}
      />
    </div>
  );
};
