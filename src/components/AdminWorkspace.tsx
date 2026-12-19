import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Gift,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import type {
  AccountStatus,
  ActivityType,
  AdminKycAction,
  AdminRole,
  AuditLogEntry,
  CategoryChangeRequest,
  CategoryReferenceReport,
  ComplaintRecord,
  ComplaintStatus,
  CorrectionFieldKey,
  FeeResolverScope,
  FeeSide,
  JobActivityType,
  KycStatus,
  Locale,
  MarketplaceState,
  MatchFeeConfig,
  MatchReview,
  PlatformSettings,
  ProfileReviewDecisionType,
  ProfileTargetType,
  PromotionAudience,
  PromotionCredit,
  ProviderReclassificationRequest,
  ProviderType,
  ServiceCategory,
} from '../domain/types';
import type { AdminActorIdentity } from '../domain/profileReview';
import {
  complaintStatusChipClass,
  formatDateTime,
  formatEgp,
  labelAccountStatus,
  labelActivityType,
  labelAuditAction,
  labelCategoryRequestType,
  labelComplaintCategory,
  labelComplaintStatus,
  labelCorrectionField,
  labelFeeScope,
  labelKycStatus,
  labelLedgerType,
  labelPromoStatus,
  labelProviderType,
  labelShortfallStatus,
  labelUserRole,
  labelWorkflowStatus,
  statusColorClass,
} from '../i18n/translations';
import { ConfirmDialog } from './ConfirmDialog';
import { ProfileReviewPanel } from './ProfileReviewPanel';
import { AdminRolesPanel } from './AdminRolesPanel';
import { isCustomFeeException } from '../domain/fees';
import { MAX_CATEGORY_NOTICE_LENGTH } from '../domain/categories';
import { settleBooleanMutation, shouldClearBusyToken } from '../lib/batch3AsyncHelpers';
import { canAccessAdminConsole, isSyntheticDemoAccountId } from '../lib/clientSessionGuard';
import {
  adjustWalletViaServer,
  createLedgerEntryViaServer,
  fetchAdminAccountsFromServer,
  fetchAdminAuditLogsFromServer,
  fetchAdminCategoriesFromServer,
  fetchAdminCategoryRequestsFromServer,
  fetchAdminComplaintsFromServer,
  fetchAdminFeeConfigsFromServer,
  fetchAdminOverviewFromServer,
  fetchAdminPaymentConfigFromServer,
  fetchAdminPromotionsFromServer,
  fetchAdminReclassificationsFromServer,
  fetchAdminReviewsFromServer,
  fetchAdminShortfallsFromServer,
  fetchWalkingDeliverySettingsFromServer,
  reconcileReversalShortfallViaServer,
  replyAdminComplaintViaServer,
  updateAdminPaymentConfigViaServer,
  type ClientAdminAccountSummary,
  type ClientAdminOverview,
  type ClientAdminPaymentGatewayConfig,
  type ClientAdminShortfall,
  type ClientPersistedPromotion,
} from '../lib/adminClient';
import {
  DEFAULT_WALKING_DELIVERY_SETTINGS,
  WALKING_DELIVERY_LIMITS,
  isWalkingDeliveryCategory,
  validateWalkingDeliverySettingsPatch,
} from '../domain/walkingDelivery';
import type { WalkingDeliverySettings } from '../domain/types';

export type AdminTab =
  | 'profile_review'
  | 'roles'
  | 'kyc'
  | 'accounts'
  | 'fees'
  | 'walking_delivery'
  | 'ops'
  | 'complaints'
  | 'audit';

function toLocalDateTimeInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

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
    canBootstrapFounder?: boolean;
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
  }) => Promise<boolean>;
  onAddProfileNote: (payload: {
    profileId: string;
    profileType: ProfileTargetType;
    note: string;
  }) => Promise<boolean>;
  onAssignProfileReviewAdmin: (payload: {
    targetIdentifier: string;
    reason?: string;
  }) => Promise<boolean>;
  onRevokeProfileReviewAdmin: (payload: {
    targetUserId: string;
    reason: string;
  }) => Promise<boolean>;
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
  }) => Promise<boolean>;
  onUpsertFeeConfig: (payload: {
    side: FeeSide;
    scope: FeeResolverScope;
    categoryId: string | null;
    activityType: JobActivityType | null;
    amountEgp: number;
  }) => Promise<boolean>;
  onDeleteFeeConfig?: (feeId: string) => Promise<void> | void;
  onResetFeeExceptions?: (defaults?: {
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
    defaultCommercialFeeEgp?: number;
  }) => Promise<void> | void;
  onCreateCategory?: (payload: {
    nameAr: string;
    nameEn: string;
    parentId: string | null;
    activityApplicability: ActivityType;
    openWindowMinutes: number | null;
    noticeAr?: string | null;
    noticeEn?: string | null;
  }) => Promise<{ ok: boolean; message?: string } | void> | void;
  onUpdateCategory: (payload: {
    categoryId: string;
    nameAr?: string;
    nameEn?: string;
    parentId?: string | null;
    activityApplicability: ActivityType;
    openWindowMinutes: number | null;
    isActive: boolean;
    noticeAr?: string | null;
    noticeEn?: string | null;
  }) => Promise<{ ok: boolean; message?: string } | void> | void;
  onDeleteOrDeactivateCategory?: (payload: {
    categoryId: string;
    mode: 'delete' | 'deactivate';
  }) => Promise<
    | {
        ok: boolean;
        action?: 'DELETED' | 'DEACTIVATED';
        references?: CategoryReferenceReport;
        message?: string;
      }
    | void
  > | void;
  onReactivateCategory?: (categoryId: string) => Promise<{ ok: boolean; message?: string } | void> | void;
  onUpdateSettings: (payload: Partial<PlatformSettings>) => Promise<boolean>;
  onUpdateWalkingDeliverySettings?: (
    payload: Partial<Omit<WalkingDeliverySettings, 'updatedAt' | 'updatedBy'>>
  ) => Promise<boolean | void> | void;
  onDecideCategoryRequest: (
    requestId: string,
    decision: 'APPROVED' | 'REJECTED',
    adminNote: string
  ) => Promise<boolean>;
  onDecideReclassification: (
    requestId: string,
    action: 'APPROVE' | 'REJECT',
    note: string
  ) => Promise<boolean>;
  onAdminInitiateReclassification: (payload: {
    providerId: string;
    targetProviderType: ProviderType;
    targetActivityType: ActivityType;
    reason: string;
  }) => Promise<boolean>;
  onGrantPromo: (payload: {
    userId: string;
    audience: PromotionAudience;
    quantity: number;
    validFrom: string;
    validTo: string;
    note?: string;
    titleAr?: string;
    titleEn?: string;
  }) => Promise<boolean | void> | void;
  onToggleReviewVisibility: (reviewId: string, hide: boolean, note: string) => Promise<boolean>;
  onRunMaintenance: () => Promise<boolean>;
  onDemoReplyComplaint?: (payload: {
    complaintId: string;
    reply?: string;
    status: 'REPLIED' | 'CLOSED';
  }) => Promise<{ ok: boolean; errorMessage?: string }> | { ok: boolean; errorMessage?: string };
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
      kind: 'RESET_FEE_EXCEPTIONS';
    }
  | {
      kind: 'DELETE_CATEGORY';
      categoryId: string;
      categoryName: string;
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
  onDeleteFeeConfig,
  onResetFeeExceptions,
  onCreateCategory,
  onUpdateCategory,
  onDeleteOrDeactivateCategory,
  onReactivateCategory,
  onUpdateSettings,
  onUpdateWalkingDeliverySettings,
  onDecideCategoryRequest,
  onDecideReclassification,
  onAdminInitiateReclassification,
  onGrantPromo,
  onToggleReviewVisibility,
  onRunMaintenance,
  onDemoReplyComplaint,
}) => {
  const isAr = locale === 'ar';
  const isProfileReviewOnly = activeAdminRole === 'PROFILE_REVIEW_ADMIN';
  const isSuperAdmin = activeAdminRole === 'SUPER_ADMIN';
  const isAuthorizedAdminSession = canAccessAdminConsole({
    isAuthenticated: Boolean(cloudAccount?.uid),
    emailVerified: Boolean(cloudAccount?.emailVerified),
    adminRole: cloudAccount?.adminRole ?? null,
  });
  const cloudAdminEnabled = isAuthorizedAdminSession;
  const isFullCloudAdmin = Boolean(
    isAuthorizedAdminSession &&
      (cloudAccount?.adminRole === 'SUPER_ADMIN' || cloudAccount?.adminRole === 'ADMIN')
  );
  const [cloudPendingCount, setCloudPendingCount] = useState<number | null>(null);
  const [cloudComplaints, setCloudComplaints] = useState<ComplaintRecord[] | null>(null);
  const [cloudOpenComplaintsCount, setCloudOpenComplaintsCount] = useState<number>(0);
  const [complaintFilter, setComplaintFilter] = useState<ComplaintStatus | 'ALL'>('ALL');
  const [complaintReplyDrafts, setComplaintReplyDrafts] = useState<Record<string, string>>({});
  const [complaintBusyId, setComplaintBusyId] = useState<string | null>(null);
  const [complaintFeedbackById, setComplaintFeedbackById] = useState<
    Record<string, { kind: 'success' | 'error'; text: string }>
  >({});

  const effectiveTab: AdminTab = isProfileReviewOnly
    ? 'profile_review'
    : !isSuperAdmin && activeTab === 'roles'
    ? 'profile_review'
    : cloudAdminEnabled && activeTab === 'kyc'
    ? 'profile_review'
    : activeTab;

  const reviewKpis = useMemo(() => {
    const pendingProviders = state.providers.filter((p) => p.kycStatus === 'PENDING_REVIEW').length;
    const pendingCustomers = state.customers.filter(
      (c) => (c.profileReviewStatus ?? 'APPROVED') === 'PENDING_REVIEW'
    ).length;
    const pendingCats = isProfileReviewOnly
      ? 0
      : state.categoryRequests.filter((r) => r.status === 'PENDING_REVIEW').length;
    const pendingReclasses = isProfileReviewOnly
      ? 0
      : state.reclassificationRequests.filter((r) => r.status === 'PENDING_REVIEW').length;
    return {
      pendingTotal:
        cloudAdminEnabled && cloudPendingCount !== null
          ? cloudPendingCount
          : pendingProviders + pendingCustomers + pendingCats + pendingReclasses,
      pendingProviders,
      pendingCustomers,
      recordedDecisions: (state.profileReviews ?? []).length,
    };
  }, [
    state.providers,
    state.customers,
    state.profileReviews,
    state.categoryRequests,
    state.reclassificationRequests,
    isProfileReviewOnly,
    cloudAdminEnabled,
    cloudPendingCount,
  ]);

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
      { id: 'walking_delivery' as const, ar: 'إعدادات توصيل المشي', en: 'Walking Delivery Settings' },
      { id: 'ops' as const, ar: 'الأرصدة والاعتمادات', en: 'Credits & Approvals' },
      { id: 'complaints' as const, ar: 'الشكاوى والدعم', en: 'Complaints & Support' },
      { id: 'audit' as const, ar: 'سجل التدقيق', en: 'Audit Log' },
    ];
  }, [isProfileReviewOnly, isSuperAdmin]);

  // Walking Delivery Settings state (platform_settings/walking_delivery)
  const [cloudWalkingSettings, setCloudWalkingSettings] = useState<WalkingDeliverySettings | null>(
    null
  );
  const activeWalkingSettings =
    cloudWalkingSettings ?? state.walkingDeliverySettings ?? DEFAULT_WALKING_DELIVERY_SETTINGS;
  const [wdEnabled, setWdEnabled] = useState<boolean>(activeWalkingSettings.enabled);
  const [wdMaxRadius, setWdMaxRadius] = useState<string>(
    String(activeWalkingSettings.maxRadiusMeters)
  );
  const [wdMatchFee, setWdMatchFee] = useState<string>(String(activeWalkingSettings.matchFee));
  const [wdQuickFees, setWdQuickFees] = useState<number[]>(activeWalkingSettings.quickFeeOptions);
  const [wdNewChipInput, setWdNewChipInput] = useState<string>('');
  const [wdMinDeliveryFee, setWdMinDeliveryFee] = useState<string>(
    String(activeWalkingSettings.minDeliveryFee)
  );
  const [wdAutoExpireMinutes, setWdAutoExpireMinutes] = useState<string>(
    String(activeWalkingSettings.autoExpireMinutes)
  );
  const [wdError, setWdError] = useState<string | null>(null);
  const [wdSaving, setWdSaving] = useState<boolean>(false);

  useEffect(() => {
    setWdEnabled(activeWalkingSettings.enabled);
    setWdMaxRadius(String(activeWalkingSettings.maxRadiusMeters));
    setWdMatchFee(String(activeWalkingSettings.matchFee));
    setWdQuickFees(activeWalkingSettings.quickFeeOptions);
    setWdMinDeliveryFee(String(activeWalkingSettings.minDeliveryFee));
    setWdAutoExpireMinutes(String(activeWalkingSettings.autoExpireMinutes));
  }, [
    activeWalkingSettings.enabled,
    activeWalkingSettings.maxRadiusMeters,
    activeWalkingSettings.matchFee,
    activeWalkingSettings.quickFeeOptions,
    activeWalkingSettings.minDeliveryFee,
    activeWalkingSettings.autoExpireMinutes,
  ]);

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

  // Global Default Fees + Custom Exception Form state
  const [defaultCustFeeInput, setDefaultCustFeeInput] = useState(
    String(state.settings.defaultCustomerFeeEgp ?? 20)
  );
  const [defaultProvFeeInput, setDefaultProvFeeInput] = useState(
    String(state.settings.defaultProviderFeeEgp ?? 20)
  );
  const [defaultCommFeeInput, setDefaultCommFeeInput] = useState(
    String(state.settings.defaultCommercialFeeEgp ?? 20)
  );
  const [showAddExceptionForm, setShowAddExceptionForm] = useState(false);
  const [feeSide, setFeeSide] = useState<FeeSide>('CUSTOMER');
  const [feeScope, setFeeScope] = useState<'CATEGORY_OVERRIDE' | 'PARENT_OVERRIDE'>('CATEGORY_OVERRIDE');
  const [feeCategoryId, setFeeCategoryId] = useState<string>('cat_plumbing');
  const [feeAmount, setFeeAmount] = useState<string>('35');
  const [feeFormError, setFeeFormError] = useState<string | null>(null);
  const [globalSettingsError, setGlobalSettingsError] = useState<string | null>(null);

  // Category Hierarchy CRUD state (SUPER_ADMIN only)
  const [showNewCatForm, setShowNewCatForm] = useState(false);
  const [newCatNameAr, setNewCatNameAr] = useState('');
  const [newCatNameEn, setNewCatNameEn] = useState('');
  const [newCatParentId, setNewCatParentId] = useState<string>('');
  const [newCatApplicability, setNewCatApplicability] = useState<ActivityType>('SERVICES');
  const [newCatOpenWin, setNewCatOpenWin] = useState<string>('');
  const [newCatNoticeAr, setNewCatNoticeAr] = useState<string>('');
  const [newCatNoticeEn, setNewCatNoticeEn] = useState<string>('');
  const [newCatError, setNewCatError] = useState<string | null>(null);
  const [catCrudBusy, setCatCrudBusy] = useState(false);

  const [editingCatId, setEditingCatId] = useState<string | null>(null);
  const [editCatNameAr, setEditCatNameAr] = useState('');
  const [editCatNameEn, setEditCatNameEn] = useState('');
  const [editCatParentId, setEditCatParentId] = useState<string>('');
  const [editCatApplicability, setEditCatApplicability] = useState<ActivityType>('SERVICES');
  const [editCatOpenWin, setEditCatOpenWin] = useState<string>('');
  const [editCatNoticeAr, setEditCatNoticeAr] = useState<string>('');
  const [editCatNoticeEn, setEditCatNoticeEn] = useState<string>('');
  const [editCatError, setEditCatError] = useState<string | null>(null);
  const [catConflictModal, setCatConflictModal] = useState<{
    category: ServiceCategory;
    references: CategoryReferenceReport;
    message?: string;
  } | null>(null);

  // Platform Settings state (re-synced with authoritative global settings)
  const [openWinInput, setOpenWinInput] = useState(String(state.settings.jobOpenWindowMinutes));
  const [maxWinInput, setMaxWinInput] = useState(String(state.settings.maxOpenWindowMinutes));
  const [commWinInput, setCommWinInput] = useState(String(state.settings.communicationWindowHours));
  const [minTopUpInput, setMinTopUpInput] = useState(String(state.settings.minTopUpEgp ?? 5));

  // AUD-02 & AUD-08: Server-authoritative Cloud Admin state
  const [cloudOverview, setCloudOverview] = useState<ClientAdminOverview | null>(null);
  const [cloudAccounts, setCloudAccounts] = useState<ClientAdminAccountSummary[] | null>(null);
  const [cloudFeeConfigs, setCloudFeeConfigs] = useState<MatchFeeConfig[] | null>(null);
  const [cloudCategories, setCloudCategories] = useState<ServiceCategory[] | null>(null);
  const [cloudAuditLogs, setCloudAuditLogs] = useState<AuditLogEntry[] | null>(null);
  const [cloudPromotions, setCloudPromotions] = useState<ClientPersistedPromotion[] | null>(null);
  const [cloudCategoryRequests, setCloudCategoryRequests] = useState<CategoryChangeRequest[] | null>(null);
  const [cloudReclassifications, setCloudReclassifications] = useState<ProviderReclassificationRequest[] | null>(null);
  const [cloudReviews, setCloudReviews] = useState<MatchReview[] | null>(null);
  const [cloudShortfalls, setCloudShortfalls] = useState<ClientAdminShortfall[] | null>(null);
  const [cloudPaymentConfig, setCloudPaymentConfig] = useState<ClientAdminPaymentGatewayConfig | null>(null);
  const [cloudTabLoading, setCloudTabLoading] = useState(false);

  // AUD-08 Finance Controls state
  const [walletAdjUserId, setWalletAdjUserId] = useState('');
  const [walletAdjAmount, setWalletAdjAmount] = useState('50');
  const [walletAdjReason, setWalletAdjReason] = useState('');
  const [walletAdjBusy, setWalletAdjBusy] = useState(false);

  const [ledgerUserId, setLedgerUserId] = useState('');
  const [ledgerEntryType, setLedgerEntryType] = useState<'TOP_UP' | 'TECHNICAL_REFUND' | 'ADMIN_ADJUSTMENT'>('TECHNICAL_REFUND');
  const [ledgerAmount, setLedgerAmount] = useState('20');
  const [ledgerNote, setLedgerNote] = useState('');
  const [ledgerBusy, setLedgerBusy] = useState(false);

  const authoritativeMinTopUpEgp =
    cloudOverview?.settings?.minTopUpEgp ?? state.settings.minTopUpEgp ?? 5;

  const [payCfgCardEnabled, setPayCfgCardEnabled] = useState(true);
  const [payCfgWalletEnabled, setPayCfgWalletEnabled] = useState(true);
  const [payCfgMinTopUp, setPayCfgMinTopUp] = useState(() =>
    String(state.settings.minTopUpEgp ?? 5)
  );
  const [payCfgMaxTopUp, setPayCfgMaxTopUp] = useState('50000');
  const [payCfgBusy, setPayCfgBusy] = useState(false);

  const authoritativeDefaultCustomerFee =
    cloudOverview?.settings?.defaultCustomerFeeEgp ?? state.settings.defaultCustomerFeeEgp ?? 20;
  const authoritativeDefaultProviderFee =
    cloudOverview?.settings?.defaultProviderFeeEgp ?? state.settings.defaultProviderFeeEgp ?? 20;
  const authoritativeDefaultCommercialFee =
    cloudOverview?.settings?.defaultCommercialFeeEgp ??
    state.settings.defaultCommercialFeeEgp ??
    20;

  useEffect(() => {
    setOpenWinInput(
      String(cloudOverview?.settings?.jobOpenWindowMinutes ?? state.settings.jobOpenWindowMinutes)
    );
    setMaxWinInput(
      String(cloudOverview?.settings?.maxOpenWindowMinutes ?? state.settings.maxOpenWindowMinutes)
    );
    setCommWinInput(
      String(cloudOverview?.settings?.communicationWindowHours ?? state.settings.communicationWindowHours)
    );
    setMinTopUpInput(String(authoritativeMinTopUpEgp));
    setPayCfgMinTopUp(String(authoritativeMinTopUpEgp));
    setDefaultCustFeeInput(String(authoritativeDefaultCustomerFee));
    setDefaultProvFeeInput(String(authoritativeDefaultProviderFee));
    setDefaultCommFeeInput(String(authoritativeDefaultCommercialFee));
  }, [
    state.settings,
    cloudOverview?.settings,
    authoritativeMinTopUpEgp,
    authoritativeDefaultCustomerFee,
    authoritativeDefaultProviderFee,
    authoritativeDefaultCommercialFee,
  ]);

  const [reconcileNoteByPayment, setReconcileNoteByPayment] = useState<Record<string, string>>({});
  const [reconcilingPaymentId, setReconcilingPaymentId] = useState<string | null>(null);

  // Batch 3 (AUD-R2-02): Per-action in-flight busy states & monotonic tokens
  const [confirmActionBusy, setConfirmActionBusy] = useState(false);
  const confirmActionTokenRef = useRef(0);
  const [reactivatingAccountId, setReactivatingAccountId] = useState<string | null>(null);
  const reactivateTokenRef = useRef(0);
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const settingsTokenRef = useRef(0);
  const [isSavingFeeException, setIsSavingFeeException] = useState(false);
  const feeExceptionTokenRef = useRef(0);
  const [isRunningMaintenance, setIsRunningMaintenance] = useState(false);
  const maintenanceTokenRef = useRef(0);
  const [togglingReviewId, setTogglingReviewId] = useState<string | null>(null);
  const reviewToggleTokenRef = useRef(0);

  const refreshCloudAdminData = useCallback(async (tab: AdminTab) => {
    if (!isFullCloudAdmin) return;
    setCloudTabLoading(true);
    try {
      const overviewRes = await fetchAdminOverviewFromServer();
      if (overviewRes.ok) {
        setCloudOverview(overviewRes);
      }

      if (tab === 'profile_review') {
        const [catReqRes, reclassRes, catRes, accRes] = await Promise.all([
          fetchAdminCategoryRequestsFromServer(50),
          fetchAdminReclassificationsFromServer(50),
          fetchAdminCategoriesFromServer(),
          fetchAdminAccountsFromServer({ limit: 100 }),
        ]);
        if (catReqRes.ok) setCloudCategoryRequests(catReqRes.requests);
        if (reclassRes.ok) setCloudReclassifications(reclassRes.requests);
        if (catRes.ok) setCloudCategories(catRes.categories);
        if (accRes.ok) setCloudAccounts(accRes.accounts);
      }
      if (tab === 'accounts' || tab === 'ops') {
        const accRes = await fetchAdminAccountsFromServer({ limit: 100 });
        if (accRes.ok) setCloudAccounts(accRes.accounts);
      }
      if (tab === 'fees') {
        const [feeRes, catRes] = await Promise.all([
          fetchAdminFeeConfigsFromServer(),
          fetchAdminCategoriesFromServer(),
        ]);
        if (feeRes.ok) setCloudFeeConfigs(feeRes.feeConfigs);
        if (catRes.ok) setCloudCategories(catRes.categories);
      }
      if (tab === 'ops') {
        const [promoRes, revRes, sfRes, payCfgRes] = await Promise.all([
          fetchAdminPromotionsFromServer({ limit: 50 }),
          fetchAdminReviewsFromServer(50),
          fetchAdminShortfallsFromServer(50),
          fetchAdminPaymentConfigFromServer(),
        ]);
        if (promoRes.ok) setCloudPromotions(promoRes.promotions);
        if (revRes.ok) setCloudReviews(revRes.reviews);
        if (sfRes.ok) setCloudShortfalls(sfRes.shortfalls);
        if (payCfgRes.ok) {
          setCloudPaymentConfig(payCfgRes.config);
          setPayCfgCardEnabled(payCfgRes.config.cardEnabled);
          setPayCfgWalletEnabled(payCfgRes.config.walletEnabled);
          const syncedMinTopUp =
            overviewRes.ok && Number.isFinite(overviewRes.settings?.minTopUpEgp)
              ? overviewRes.settings.minTopUpEgp
              : payCfgRes.config.minTopUpEgp ?? state.settings.minTopUpEgp ?? 5;
          setPayCfgMinTopUp(String(syncedMinTopUp));
          setPayCfgMaxTopUp(String(payCfgRes.config.maxTopUpEgp ?? 50000));
        }
      }
      if (tab === 'complaints') {
        const cmpRes = await fetchAdminComplaintsFromServer({ status: 'ALL', limit: 200 });
        if (cmpRes.ok) {
          setCloudComplaints(cmpRes.complaints);
          setCloudOpenComplaintsCount(cmpRes.openCount);
        }
      } else if (cloudComplaints === null) {
        const cmpRes = await fetchAdminComplaintsFromServer({ status: 'ALL', limit: 100 });
        if (cmpRes.ok) {
          setCloudComplaints(cmpRes.complaints);
          setCloudOpenComplaintsCount(cmpRes.openCount);
        }
      }
      if (tab === 'walking_delivery') {
        const wdRes = await fetchWalkingDeliverySettingsFromServer();
        if (wdRes.ok) {
          setCloudWalkingSettings(wdRes.settings);
        }
      }
      if (tab === 'audit') {
        const auditRes = await fetchAdminAuditLogsFromServer(100);
        if (auditRes.ok) {
          setCloudAuditLogs(
            auditRes.auditLogs.map((l) => ({
              id: l.id,
              actorId: l.actorId,
              actorName: l.actorId,
              action: l.action,
              targetType: l.targetType,
              targetId: l.targetId,
              summaryAr: '',
              summaryEn: l.summary,
              createdAt: l.createdAt,
            }))
          );
        }
      }
    } finally {
      setCloudTabLoading(false);
    }
  }, [isFullCloudAdmin]);

  useEffect(() => {
    if (isFullCloudAdmin) {
      void refreshCloudAdminData(effectiveTab);
    } else {
      setCloudOverview(null);
      setCloudAccounts(null);
      setCloudFeeConfigs(null);
      setCloudCategories(null);
      setCloudWalkingSettings(null);
      setCloudAuditLogs(null);
      setCloudPromotions(null);
      setCloudCategoryRequests(null);
      setCloudReclassifications(null);
      setCloudReviews(null);
      setCloudShortfalls(null);
      setCloudPaymentConfig(null);
      setCloudComplaints(null);
      setCloudOpenComplaintsCount(0);
    }
  }, [isFullCloudAdmin, effectiveTab, cloudProfileRefreshNonce, refreshCloudAdminData]);

  // Temporary Free-Match Credits (Single User ONLY — zero coupon codes, zero fixed discounts, zero bulk)
  const [promoUserId, setPromoUserId] = useState<string>(() => {
    if (cloudAdminEnabled) return '';
    const firstEligible =
      state.customers.find((c) => c.accountStatus === 'ACTIVE' || c.accountStatus === 'SUSPENDED')
        ?.id ??
      state.providers.find((p) => p.accountStatus === 'ACTIVE' || p.accountStatus === 'SUSPENDED')
        ?.id ??
      '';
    return firstEligible;
  });
  const [promoAudience, setPromoAudience] = useState<PromotionAudience>('CUSTOMER');
  const [promoQuantity, setPromoQuantity] = useState<string>('1');
  const [promoValidFrom, setPromoValidFrom] = useState<string>(() =>
    toLocalDateTimeInputValue(new Date())
  );
  const [promoValidTo, setPromoValidTo] = useState<string>(() =>
    toLocalDateTimeInputValue(new Date(Date.now() + 14 * 24 * 60 * 60 * 1000))
  );
  const [promoNote, setPromoNote] = useState('');
  const [isGrantingSinglePromo, setIsGrantingSinglePromo] = useState(false);
  const [promoError, setPromoError] = useState<string | null>(null);

  useEffect(() => {
    if (cloudAdminEnabled && isSyntheticDemoAccountId(promoUserId)) {
      setPromoUserId('');
    }
  }, [cloudAdminEnabled, promoUserId]);

  // Audit search
  const [auditQuery, setAuditQuery] = useState('');

  // Bounded client pagination limits
  const [kycPageSize, setKycPageSize] = useState(25);
  const [acpPageSize, setAcpPageSize] = useState(25);
  const [reviewsPageSize, setReviewsPageSize] = useState(25);
  const [auditPageSize, setAuditPageSize] = useState(50);

  // Unified confirmation modal
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  const activeCategoriesList = isFullCloudAdmin && cloudCategories ? cloudCategories : state.categories;
  const activeFeeConfigsList = isFullCloudAdmin && cloudFeeConfigs ? cloudFeeConfigs : state.feeConfigs;
  const customFeeExceptions = useMemo(
    () =>
      activeFeeConfigsList.filter((cfg) =>
        isCustomFeeException(cfg, {
          defaultCustomerFeeEgp: authoritativeDefaultCustomerFee,
          defaultProviderFeeEgp: authoritativeDefaultProviderFee,
        })
      ),
    [activeFeeConfigsList, authoritativeDefaultCustomerFee, authoritativeDefaultProviderFee]
  );
  const activeCategoryRequestsList =
    isFullCloudAdmin && cloudCategoryRequests ? cloudCategoryRequests : state.categoryRequests;
  const activeReclassificationsList =
    isFullCloudAdmin && cloudReclassifications ? cloudReclassifications : state.reclassificationRequests;
  const activeReviewsList = isFullCloudAdmin && cloudReviews ? cloudReviews : state.reviews;
  const activeAuditLogsList = isFullCloudAdmin && cloudAuditLogs ? cloudAuditLogs : state.auditLogs;

  const activePromotionsHistory = useMemo<
    Array<{
      id: string;
      userId: string;
      targetRole: 'CUSTOMER' | 'PROVIDER';
      titleAr: string;
      titleEn: string;
      status: 'ACTIVE' | 'USED' | 'EXPIRED';
      validFrom?: string;
      expiresAt: string;
      note?: string;
    }>
  >(() => {
    if (isFullCloudAdmin && cloudPromotions) {
      return cloudPromotions.map((p) => ({
        id: p.id,
        userId: p.targetUserId,
        targetRole: p.targetRole,
        titleAr: p.titleAr,
        titleEn: p.titleEn,
        status: p.status === 'USED' || p.status === 'EXPIRED' ? p.status : 'ACTIVE',
        validFrom: p.validFrom,
        expiresAt: p.validTo,
        note: p.note ?? undefined,
      }));
    }
    return state.promotionCredits.map((c: PromotionCredit) => ({
      id: c.id,
      userId: c.userId,
      targetRole: c.targetRole,
      titleAr: c.titleAr,
      titleEn: c.titleEn,
      status: c.status,
      validFrom: c.validFrom,
      expiresAt: c.expiresAt,
      note: c.note ?? undefined,
    }));
  }, [isFullCloudAdmin, cloudPromotions, state.promotionCredits]);

  const providerMap = useMemo(
    () => new Map(state.providers.map((p) => [p.id, p])),
    [state.providers]
  );
  const customerMap = useMemo(
    () => new Map(state.customers.map((c) => [c.id, c])),
    [state.customers]
  );
  const categoryMap = useMemo(
    () => new Map(activeCategoriesList.map((c) => [c.id, c])),
    [activeCategoriesList]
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

  const allAccounts = useMemo(() => {
    if (isFullCloudAdmin && cloudAccounts) {
      return cloudAccounts.map((acc) => ({
        id: acc.uid,
        role: (acc.role === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER') as 'CUSTOMER' | 'PROVIDER',
        name: acc.displayName,
        email: acc.email || acc.uid,
        status: acc.accountStatus,
        reason: acc.suspensionReasonVisible || '',
      }));
    }
    return [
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
    ];
  }, [isFullCloudAdmin, cloudAccounts, state.customers, state.providers, isAr]);

  const accountNameById = useMemo(
    () => new Map(allAccounts.map((a) => [a.id, a.name])),
    [allAccounts]
  );

  const filteredAccounts = useMemo(() => {
    const q = acpSearch.trim().toLowerCase();
    return allAccounts
      .filter((a) => (acpRoleFilter === 'ALL' ? true : a.role === acpRoleFilter))
      .filter((a) => (acpStatusFilter === 'ALL' ? true : a.status === acpStatusFilter))
      .filter((a) => {
        if (!q) return true;
        return (
          a.name.toLowerCase().includes(q) ||
          a.email.toLowerCase().includes(q) ||
          a.id.toLowerCase().includes(q)
        );
      });
  }, [allAccounts, acpSearch, acpRoleFilter, acpStatusFilter]);

  const visibleAccounts = useMemo(
    () => filteredAccounts.slice(0, acpPageSize),
    [filteredAccounts, acpPageSize]
  );

  const kpis = useMemo(() => {
    if (isFullCloudAdmin && cloudOverview) {
      const suspendedCount =
        cloudOverview.counts.suspendedAccounts ??
        (cloudAccounts
          ? cloudAccounts.filter((a) => a.accountStatus === 'SUSPENDED').length
          : 0);
      return {
        openJobs: cloudOverview.counts.openJobs,
        matchedJobs: cloudOverview.counts.completedMatches ?? 0,
        pendingKyc: cloudPendingCount ?? 0,
        suspendedAccounts: suspendedCount,
      };
    }
    const openJobs = state.jobs.filter((j) => j.status === 'OPEN').length;
    const matchedJobs = state.matches.length;
    const pendingKyc = state.providers.filter((p) => p.kycStatus === 'PENDING_REVIEW').length;
    const suspendedAccounts =
      state.customers.filter((c) => c.accountStatus === 'SUSPENDED').length +
      state.providers.filter((p) => p.accountStatus === 'SUSPENDED').length;
    return { openJobs, matchedJobs, pendingKyc, suspendedAccounts };
  }, [
    isFullCloudAdmin,
    cloudOverview,
    cloudAccounts,
    cloudPendingCount,
    state.jobs,
    state.matches,
    state.providers,
    state.customers,
  ]);

  const filteredAudit = useMemo(() => {
    const q = auditQuery.trim().toLowerCase();
    if (!q) return activeAuditLogsList;
    return activeAuditLogsList.filter(
      (log) =>
        log.action.toLowerCase().includes(q) ||
        labelAuditAction(log.action, locale).toLowerCase().includes(q) ||
        log.summaryEn.toLowerCase().includes(q) ||
        log.summaryAr.toLowerCase().includes(q) ||
        log.targetId.toLowerCase().includes(q)
    );
  }, [activeAuditLogsList, auditQuery, locale]);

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

  const handleSinglePromoGrant = async () => {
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
          ? 'لا يمكن منح هدايا لحسابات العرض التجريبية في الوضع السحابي.'
          : 'Synthetic Demo accounts cannot receive server free-match grants.'
      );
      return;
    }
    const matchedPromoAccount = allAccounts.find((a) => a.id === cleanUserId);
    if (
      matchedPromoAccount &&
      matchedPromoAccount.status !== 'ACTIVE' &&
      matchedPromoAccount.status !== 'SUSPENDED'
    ) {
      setPromoError(
        isAr
          ? 'لا يمكن منح هدايا أو عروض لحساب في حالة الحذف.'
          : 'Cannot grant promotions to an account in the deletion lifecycle.'
      );
      return;
    }
    const qty = Math.round(Number(promoQuantity));
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) {
      setPromoError(
        isAr
          ? 'عدد الطلبات المجانية يجب أن يكون عدداً صحيحاً بين 1 و 20.'
          : 'Quantity must be a whole number between 1 and 20.'
      );
      return;
    }
    const fromMs = Date.parse(promoValidFrom);
    const toMs = Date.parse(promoValidTo);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
      setPromoError(
        isAr
          ? 'تاريخ الانتهاء يجب أن يكون بعد تاريخ البدء.'
          : 'End date must be strictly after start date.'
      );
      return;
    }

    setPromoError(null);
    setIsGrantingSinglePromo(true);
    try {
      await onGrantPromo({
        userId: cleanUserId,
        audience: promoAudience,
        quantity: qty,
        validFrom: new Date(fromMs).toISOString(),
        validTo: new Date(toMs).toISOString(),
        note: promoNote.trim() || undefined,
      });
      setPromoNote('');
      if (isFullCloudAdmin) {
        await refreshCloudAdminData('ops');
      }
    } finally {
      setIsGrantingSinglePromo(false);
    }
  };

  // AUD-08 Handlers
  const handleWalletAdjustSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const uid = walletAdjUserId.trim();
    const amountEgp = Number(walletAdjAmount);
    const reason = walletAdjReason.trim();
    if (!uid || !Number.isFinite(amountEgp) || amountEgp === 0 || reason.length < 3) {
      onNotify?.(
        'error',
        isAr
          ? 'أدخل معرف المستخدم ومبلغاً غير صفري وسبباً واضحاً (3 أحرف على الأقل).'
          : 'Enter a user UID, non-zero amount, and clear reason (3+ chars).'
      );
      return;
    }
    setWalletAdjBusy(true);
    try {
      const idempotencyKey = `wadj_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const res = await adjustWalletViaServer({
        userId: uid,
        amountEgp,
        reason,
        idempotencyKey,
      });
      if (!res.ok) {
        onNotify?.('error', isAr ? res.messageAr : res.messageEn);
        return;
      }
      setWalletAdjReason('');
      const avail = Number(res.balance?.availableBalance ?? 0);
      onNotify?.(
        'success',
        isAr
          ? `تم تعديل محفظة المستخدم (${uid}) بنجاح. الرصيد المتاح: ${avail} ج.م.`
          : `Wallet adjusted for ${uid}. Available balance: ${avail} EGP.`
      );
      await refreshCloudAdminData('ops');
    } finally {
      setWalletAdjBusy(false);
    }
  };

  const handleLedgerEntrySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const uid = ledgerUserId.trim();
    const amountEgp = Number(ledgerAmount);
    const note = ledgerNote.trim();
    if (!uid || !Number.isFinite(amountEgp) || amountEgp === 0 || note.length < 3) {
      onNotify?.(
        'error',
        isAr
          ? 'أدخل معرف المستخدم والمبلغ وملاحظة القيد المالي (3 أحرف على الأقل).'
          : 'Enter a user UID, non-zero amount, and ledger note (3+ chars).'
      );
      return;
    }
    setLedgerBusy(true);
    try {
      const idempotencyKey = `ledg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const res = await createLedgerEntryViaServer({
        userId: uid,
        entryType: ledgerEntryType,
        amountEgp,
        note,
        idempotencyKey,
      });
      if (!res.ok) {
        onNotify?.('error', isAr ? res.messageAr : res.messageEn);
        return;
      }
      setLedgerNote('');
      onNotify?.(
        'success',
        isAr
          ? `تم تسجيل القيد المالي (${labelLedgerType(ledgerEntryType, locale)}) بنجاح.`
          : `Ledger entry (${labelLedgerType(ledgerEntryType, locale)}) recorded successfully.`
      );
      await refreshCloudAdminData('ops');
    } finally {
      setLedgerBusy(false);
    }
  };

  const handleSavePaymentConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedMin = Number(payCfgMinTopUp);
    const parsedMax = Number(payCfgMaxTopUp);
    if (
      !Number.isFinite(parsedMin) ||
      !Number.isFinite(parsedMax) ||
      parsedMin < 1 ||
      parsedMax < 1 ||
      parsedMin > parsedMax
    ) {
      onNotify?.(
        'error',
        isAr
          ? 'تأكد من صحة الحد الأدنى والأقصى للشحن (يجب أن يكون الأدنى أقل من أو يساوي الأقصى).'
          : 'Enter valid top-up limits (Min Top-up must be >= 1 and <= Max Top-up).'
      );
      return;
    }

    const minChanged =
      Math.round(parsedMin * 100) !== Math.round(authoritativeMinTopUpEgp * 100);

    setPayCfgBusy(true);
    try {
      // Backend writes minTopUpEgp strictly to platform_settings/global and strips it from payment_config;
      // omit minTopUpEgp from the patch when unchanged to avoid unnecessary writes to global settings.
      const res = await updateAdminPaymentConfigViaServer({
        cardEnabled: payCfgCardEnabled,
        walletEnabled: payCfgWalletEnabled,
        maxTopUpEgp: parsedMax,
        ...(minChanged ? { minTopUpEgp: parsedMin } : {}),
      });
      if (!res.ok) {
        onNotify?.('error', isAr ? res.messageAr : res.messageEn);
        return;
      }
      const nextMinTopUp = res.config.minTopUpEgp ?? authoritativeMinTopUpEgp;
      setCloudPaymentConfig(res.config);
      setPayCfgCardEnabled(res.config.cardEnabled);
      setPayCfgWalletEnabled(res.config.walletEnabled);
      setPayCfgMinTopUp(String(nextMinTopUp));
      setPayCfgMaxTopUp(String(res.config.maxTopUpEgp));
      setMinTopUpInput(String(nextMinTopUp));
      setCloudOverview((prev) =>
        prev
          ? {
              ...prev,
              settings: {
                ...prev.settings,
                minTopUpEgp: nextMinTopUp,
              },
              paymentConfig: res.config,
            }
          : prev
      );
      onNotify?.(
        'success',
        isAr
          ? 'تم تحديث إعدادات بوابة Paymob على الخادم بنجاح.'
          : 'Paymob payment gateway configuration updated on the server.'
      );
      await refreshCloudAdminData('ops');
    } finally {
      setPayCfgBusy(false);
    }
  };

  const handleReconcileShortfall = async (sf: ClientAdminShortfall) => {
    const note = (reconcileNoteByPayment[sf.paymentId] ?? '').trim();
    if (note.length < 5) {
      onNotify?.(
        'error',
        isAr
          ? 'اكتب ملاحظة تسوية واضحة (5 أحرف على الأقل) قبل إغلاق العجز.'
          : 'Enter a reconciliation note (5+ chars) before closing the shortfall.'
      );
      return;
    }
    setReconcilingPaymentId(sf.paymentId);
    try {
      const idempotencyKey = `sfrec_${sf.paymentId}_${Date.now()}`;
      const res = await reconcileReversalShortfallViaServer({
        paymentId: sf.paymentId,
        recoveryAmountEgp: sf.outstandingAmountEgp,
        recoverySource: 'EXTERNAL_SETTLEMENT',
        note,
        idempotencyKey,
      });
      if (!res.ok) {
        onNotify?.('error', isAr ? res.messageAr : res.messageEn);
        return;
      }
      onNotify?.(
        'success',
        isAr
          ? `تمت تسوية عجز الاسترداد للعملية ${sf.paymentId} بنجاح.`
          : `Reversal shortfall ${sf.paymentId} reconciled successfully.`
      );
      await refreshCloudAdminData('ops');
    } finally {
      setReconcilingPaymentId(null);
    }
  };

  const executeConfirmedAction = async () => {
    if (!pendingConfirm || confirmActionBusy) return;
    const actionTarget = pendingConfirm;
    const token = ++confirmActionTokenRef.current;
    setConfirmActionBusy(true);
    try {
      if (actionTarget.kind === 'KYC_DANGER') {
        onReviewKyc({
          providerId: actionTarget.providerId,
          action: actionTarget.action,
          reason: actionTarget.reason,
        });
        setKycReason('');
        setPendingConfirm(null);
      } else if (actionTarget.kind === 'SUSPEND_ACCOUNT') {
        const ok = await settleBooleanMutation(() =>
          onSetAccountStatus({
            targetRole: actionTarget.targetRole,
            userId: actionTarget.userId,
            nextStatus: 'SUSPENDED',
            visibleReason: actionTarget.visibleReason,
            internalNote: actionTarget.internalNote,
          })
        );
        if (ok) {
          setAcpReason('');
          setAcpInternalNote('');
          setPendingConfirm(null);
          if (isFullCloudAdmin) {
            await refreshCloudAdminData('accounts');
          }
        }
      } else if (actionTarget.kind === 'RESET_FEE_EXCEPTIONS') {
        if (onResetFeeExceptions) {
          await onResetFeeExceptions({
            defaultCustomerFeeEgp: Number(defaultCustFeeInput),
            defaultProviderFeeEgp: Number(defaultProvFeeInput),
            defaultCommercialFeeEgp: Number(defaultCommFeeInput),
          });
          if (isFullCloudAdmin) {
            await refreshCloudAdminData('fees');
          }
        }
        setPendingConfirm(null);
      } else if (actionTarget.kind === 'DELETE_CATEGORY') {
        if (onDeleteOrDeactivateCategory) {
          setCatCrudBusy(true);
          try {
            const res = await onDeleteOrDeactivateCategory({
              categoryId: actionTarget.categoryId,
              mode: 'delete',
            });
            if (res && !res.ok && res.references) {
              const cat = activeCategoriesList.find((c) => c.id === actionTarget.categoryId);
              if (cat) {
                setCatConflictModal({
                  category: cat,
                  references: res.references,
                  message: res.message,
                });
              }
            } else if (isFullCloudAdmin) {
              await refreshCloudAdminData('fees');
            }
          } finally {
            setCatCrudBusy(false);
          }
        }
        setPendingConfirm(null);
      }
    } finally {
      if (shouldClearBusyToken(confirmActionTokenRef.current, token)) {
        setConfirmActionBusy(false);
      }
    }
  };

  if (!isAuthorizedAdminSession) {
    return (
      <div
        data-testid="admin-access-denied"
        className="bg-white border border-rose-200 rounded-xl p-6 text-center space-y-2 max-w-lg mx-auto my-8"
      >
        <ShieldOff className="w-8 h-8 text-rose-600 mx-auto" />
        <h2 className="text-base font-bold text-[#14171A]">
          {isAr ? 'غير مصرح بالوصول إلى إدارة المنصة' : 'Platform Management Access Denied'}
        </h2>
        <p className="text-sm text-stone-600">
          {isAr
            ? 'يتطلب الوصول إلى لوحة إدارة المنصة تسجيل الدخول بحساب موثق يملك صلاحية إدارية نشطة.'
            : 'Access to Platform Management requires a verified authenticated account with an active administrative role.'}
        </p>
      </div>
    );
  }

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
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          data-testid="admin-subnav"
          className="flex flex-nowrap sm:flex-wrap items-center gap-1 p-1.5 bg-stone-200/70 rounded-lg w-fit max-w-full overflow-x-auto"
        >
          {visibleTabs.map((tab) => {
            const openComplaintsCount =
              tab.id === 'complaints'
                ? isFullCloudAdmin
                  ? cloudComplaints !== null
                    ? cloudComplaints.filter((c) => c.status === 'OPEN').length
                    : cloudOpenComplaintsCount
                  : (state.complaints ?? []).filter((c) => c.status === 'OPEN').length
                : 0;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={`admin-tab-${tab.id}`}
                onClick={() => onTabChange(tab.id)}
                className={`shrink-0 min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap inline-flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
                  effectiveTab === tab.id
                    ? 'bg-white text-[#14171A] shadow-xs'
                    : 'text-stone-600 hover:text-[#14171A]'
                }`}
              >
                <span>{isAr ? tab.ar : tab.en}</span>
                {openComplaintsCount > 0 && (
                  <span
                    data-testid="admin-complaints-open-badge"
                    className="px-1.5 py-0.5 text-[11px] font-bold font-mono-num rounded bg-amber-100 text-[#B45309]"
                  >
                    {openComplaintsCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {isFullCloudAdmin && (
          <button
            type="button"
            disabled={cloudTabLoading}
            onClick={() => void refreshCloudAdminData(effectiveTab)}
            className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg inline-flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${cloudTabLoading ? 'animate-spin' : ''}`} />
            <span>{isAr ? 'تحديث البيانات السحابية' : 'Refresh Cloud Data'}</span>
          </button>
        )}
      </div>

      {/* TAB 0: Unified Customer, Provider, Category & Reclassification Review Queue */}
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
          canManageCategoryAndReclass={!isProfileReviewOnly}
          categoryRequests={activeCategoryRequestsList}
          reclassificationRequests={activeReclassificationsList}
          categories={activeCategoriesList}
          providersForPropose={
            isFullCloudAdmin && cloudAccounts
              ? cloudAccounts
                  .filter((a) => a.role === 'PROVIDER')
                  .map((a) => ({ id: a.uid, label: a.displayName }))
              : state.providers.slice(0, 100).map((p) => ({
                  id: p.id,
                  label: isAr ? p.fullNameAr : p.fullNameEn,
                }))
          }
          onDecideCategoryRequest={onDecideCategoryRequest}
          onDecideReclassification={onDecideReclassification}
          onAdminInitiateReclassification={onAdminInitiateReclassification}
        />
      )}

      {/* Quick prompt when Google user is signed in on cloud but Founder role is not initialized yet */}
      {cloudAccount?.emailVerified && !cloudAccount.adminRole && cloudAccount.canBootstrapFounder === true && effectiveTab !== 'roles' && isSuperAdmin && (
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
          cloudProfileRefreshNonce={cloudProfileRefreshNonce}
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
                  <option value="PENDING_DELETION">
                    {labelAccountStatus('PENDING_DELETION', locale)}
                  </option>
                  <option value="DELETION_PROCESSING">
                    {labelAccountStatus('DELETION_PROCESSING', locale)}
                  </option>
                  <option value="DELETION_BLOCKED">
                    {labelAccountStatus('DELETION_BLOCKED', locale)}
                  </option>
                  <option value="DELETED">{labelAccountStatus('DELETED', locale)}</option>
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
                              disabled={confirmActionBusy || Boolean(reactivatingAccountId)}
                              onClick={() => triggerSuspendAccount(acc)}
                              className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-[#B91C1C] bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg inline-flex items-center gap-1 disabled:opacity-40"
                            >
                              <ShieldOff className="w-3.5 h-3.5" />
                              <span>{isAr ? 'تعليق الحساب' : 'Suspend'}</span>
                            </button>
                          ) : acc.status === 'SUSPENDED' ? (
                            <button
                              type="button"
                              disabled={Boolean(reactivatingAccountId) || confirmActionBusy}
                              onClick={async () => {
                                if (reactivatingAccountId) return;
                                const token = ++reactivateTokenRef.current;
                                setReactivatingAccountId(acc.id);
                                try {
                                  const ok = await settleBooleanMutation(() =>
                                    onSetAccountStatus({
                                      targetRole: acc.role,
                                      userId: acc.id,
                                      nextStatus: 'ACTIVE',
                                      visibleReason: '',
                                      internalNote: acpInternalNote,
                                    })
                                  );
                                  if (ok) {
                                    setAcpInternalNote('');
                                    if (isFullCloudAdmin) {
                                      await refreshCloudAdminData('accounts');
                                    }
                                  }
                                } finally {
                                  if (shouldClearBusyToken(reactivateTokenRef.current, token)) {
                                    setReactivatingAccountId(null);
                                  }
                                }
                              }}
                              className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-[#15803D] bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-lg inline-flex items-center gap-1 disabled:opacity-40"
                            >
                              <ShieldCheck className="w-3.5 h-3.5" />
                              <span>
                                {reactivatingAccountId === acc.id
                                  ? isAr
                                    ? 'جارٍ التفعيل...'
                                    : 'Reactivating...'
                                  : isAr
                                  ? 'إعادة التفعيل'
                                  : 'Reactivate'}
                              </span>
                            </button>
                          ) : (
                            <span
                              data-testid={`acp-deletion-locked-${acc.id}`}
                              className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-md bg-stone-100 border border-stone-200 ${statusColorClass(
                                acc.status
                              )}`}
                            >
                              <ShieldAlert className="w-3.5 h-3.5" />
                              <span>
                                {isAr
                                  ? `مقفل للحذف — ${labelAccountStatus(acc.status, locale)}`
                                  : `Deletion Locked — ${labelAccountStatus(acc.status, locale)}`}
                              </span>
                            </span>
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

      {/* TAB 3: Global Default Pricing, Custom Fee Exceptions & SUPER_ADMIN Category Hierarchy */}
      {!isProfileReviewOnly && effectiveTab === 'fees' && (
        <div className="space-y-6">
          {/* Card 1: Global Default Pricing & Platform Settings */}
          <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-[#14171A]">
                  {isAr
                    ? 'الإعدادات الافتراضية والأسعار العامة'
                    : 'Global Default Pricing & Platform Settings'}
                </h2>
                <p className="text-xs text-stone-500 mt-1">
                  {isAr
                    ? 'تُطبق هذه الأسعار الافتراضية على جميع التخصصات تلقائياً ما لم يُسجّل لها استثناء مخصص أدناه. يؤثر التعديل على الطلبات الجديدة فقط.'
                    : 'These global defaults apply automatically to all categories unless overridden below. Changes affect future jobs only.'}
                </p>
              </div>
              {onResetFeeExceptions && (
                <button
                  type="button"
                  data-testid="reset-fee-exceptions-btn"
                  onClick={() => setPendingConfirm({ kind: 'RESET_FEE_EXCEPTIONS' })}
                  className="min-h-[36px] px-3.5 py-1.5 text-xs font-semibold text-[#B91C1C] bg-red-50/70 border border-red-200 hover:bg-red-100 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>{isAr ? 'تصفير كل الاستثناءات' : 'Reset All Exceptions'}</span>
                </button>
              )}
            </div>

            {/* Top Row: 3 Side-by-Side Global Default EGP Fee Inputs */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-4 rounded-xl bg-stone-50 border border-stone-200">
              <div>
                <label
                  htmlFor="default-cust-fee-input"
                  className="block text-xs font-semibold text-stone-700 mb-1"
                >
                  {isAr ? 'رسوم العميل الافتراضية (ج.م)' : 'Default Customer Fee (EGP)'}
                </label>
                <input
                  id="default-cust-fee-input"
                  data-testid="default-customer-fee-input"
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={10000}
                  value={defaultCustFeeInput}
                  onChange={(e) => setDefaultCustFeeInput(e.target.value)}
                  className="w-full min-h-[38px] px-3 py-2 text-sm font-mono-num bg-white border border-stone-300 rounded-lg"
                />
              </div>
              <div>
                <label
                  htmlFor="default-prov-fee-input"
                  className="block text-xs font-semibold text-stone-700 mb-1"
                >
                  {isAr ? 'رسوم مقدم الخدمة الافتراضية (ج.م)' : 'Default Provider Fee (EGP)'}
                </label>
                <input
                  id="default-prov-fee-input"
                  data-testid="default-provider-fee-input"
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={10000}
                  value={defaultProvFeeInput}
                  onChange={(e) => setDefaultProvFeeInput(e.target.value)}
                  className="w-full min-h-[38px] px-3 py-2 text-sm font-mono-num bg-white border border-stone-300 rounded-lg"
                />
              </div>
              <div>
                <label
                  htmlFor="default-comm-fee-input"
                  className="block text-xs font-semibold text-stone-700 mb-1"
                >
                  {isAr ? 'الرسوم التجارية الافتراضية (ج.م)' : 'Default Commercial Fee (EGP)'}
                </label>
                <input
                  id="default-comm-fee-input"
                  data-testid="default-commercial-fee-input"
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={10000}
                  value={defaultCommFeeInput}
                  onChange={(e) => setDefaultCommFeeInput(e.target.value)}
                  className="w-full min-h-[38px] px-3 py-2 text-sm font-mono-num bg-white border border-stone-300 rounded-lg"
                />
              </div>
            </div>

            {/* Operational Timing & Wallet Thresholds */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div>
                <label htmlFor="set-open-win" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'نافذة فتح الطلب (دقيقة)' : 'Job Open Window (min)'}
                </label>
                <input
                  id="set-open-win"
                  type="number"
                  inputMode="numeric"
                  min={5}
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

            {globalSettingsError && (
              <p className="text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                {globalSettingsError}
              </p>
            )}

            <div className="flex justify-end">
              <button
                type="button"
                data-testid="save-global-settings-btn"
                onClick={() => {
                  const rawInputs = [
                    defaultCustFeeInput,
                    defaultProvFeeInput,
                    defaultCommFeeInput,
                    openWinInput,
                    maxWinInput,
                    commWinInput,
                    minTopUpInput,
                  ];
                  if (
                    rawInputs.some((raw) => {
                      const t = raw.trim();
                      return t === '' || !Number.isFinite(Number(t));
                    })
                  ) {
                    setGlobalSettingsError(
                      isAr
                        ? 'يرجى إدخال أرقام صالحة وغير فارغة لجميع حقول التسعير والإعدادات.'
                        : 'Please enter valid non-empty numeric values for all pricing and settings fields.'
                    );
                    return;
                  }
                  const custFee = Number(defaultCustFeeInput.trim());
                  const provFee = Number(defaultProvFeeInput.trim());
                  const commFee = Number(defaultCommFeeInput.trim());
                  const openWin = Number(openWinInput.trim());
                  const maxWin = Number(maxWinInput.trim());
                  const commWin = Number(commWinInput.trim());
                  const minTopUp = Number(minTopUpInput.trim());
                  if (
                    custFee < 0 ||
                    custFee > 10_000 ||
                    provFee < 0 ||
                    provFee > 10_000 ||
                    commFee < 0 ||
                    commFee > 10_000
                  ) {
                    setGlobalSettingsError(
                      isAr
                        ? 'يجب أن تكون رسوم المطابقة بين 0 و 10000 ج.م.'
                        : 'Match fees must be between 0 and 10,000 EGP.'
                    );
                    return;
                  }
                  if (openWin < 5 || openWin > 1440 || maxWin < 5 || maxWin > 1440) {
                    setGlobalSettingsError(
                      isAr
                        ? 'يجب أن تكون مدة فتح الطلب والحد الأقصى بين 5 و 1440 دقيقة.'
                        : 'Default and max job open windows must be between 5 and 1440 minutes.'
                    );
                    return;
                  }
                  if (openWin > maxWin) {
                    setGlobalSettingsError(
                      isAr
                        ? 'مدة فتح الطلب الافتراضية لا يمكن أن تتجاوز الحد الأقصى لمدة فتح الطلب.'
                        : 'Default open window cannot exceed max open window.'
                    );
                    return;
                  }
                  setGlobalSettingsError(null);
                  if (isSavingSettings) return;
                  const token = ++settingsTokenRef.current;
                  setIsSavingSettings(true);
                  void (async () => {
                    try {
                      const ok = await settleBooleanMutation(() =>
                        onUpdateSettings({
                          defaultCustomerFeeEgp: custFee,
                          defaultProviderFeeEgp: provFee,
                          defaultCommercialFeeEgp: commFee,
                          jobOpenWindowMinutes: openWin,
                          maxOpenWindowMinutes: maxWin,
                          communicationWindowHours: commWin,
                          minTopUpEgp: minTopUp,
                        })
                      );
                      if (ok && isFullCloudAdmin) {
                        await refreshCloudAdminData('fees');
                      }
                    } finally {
                      if (shouldClearBusyToken(settingsTokenRef.current, token)) {
                        setIsSavingSettings(false);
                      }
                    }
                  })();
                }}
                disabled={isSavingSettings}
                className="min-h-[38px] px-5 py-2 text-xs font-semibold text-white bg-[#14171A] hover:bg-stone-800 rounded-lg whitespace-nowrap disabled:opacity-50"
              >
                {isSavingSettings
                  ? isAr
                    ? 'جارٍ الحفظ...'
                    : 'Saving...'
                  : isAr
                  ? 'حفظ الأسعار والإعدادات الافتراضية'
                  : 'Save Default Pricing & Settings'}
              </button>
            </div>
          </section>

          {/* Card 2: Custom Fee Exceptions ONLY */}
          <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-[#14171A]">
                  {isAr ? 'استثناءات التسعير المخصصة فقط' : 'Custom Fee Exceptions Only'}
                </h2>
                <p className="text-xs text-stone-500 mt-1">
                  {isAr
                    ? 'تظهر هنا التخصصات التي تختلف رسومها عن السعر الافتراضي العام فقط.'
                    : 'Only categories with explicit pricing exceptions differing from the global defaults are listed here.'}
                </p>
              </div>
              <button
                type="button"
                data-testid="toggle-add-exception-btn"
                onClick={() => setShowAddExceptionForm((v) => !v)}
                className="min-h-[36px] px-3.5 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{showAddExceptionForm ? (isAr ? 'إغلاق' : 'Close') : isAr ? '+ إضافة استثناء' : '+ Add Exception'}</span>
              </button>
            </div>

            {showAddExceptionForm && (
              <div className="p-4 rounded-xl bg-stone-50 border border-stone-200 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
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
                    {isAr ? 'نطاق الاستثناء' : 'Exception Scope'}
                  </label>
                  <select
                    id="fee-scope-select"
                    value={feeScope}
                    onChange={(e) =>
                      setFeeScope(e.target.value as 'CATEGORY_OVERRIDE' | 'PARENT_OVERRIDE')
                    }
                    className="w-full min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
                  >
                    <option value="CATEGORY_OVERRIDE">
                      {labelFeeScope('CATEGORY_OVERRIDE', locale)}
                    </option>
                    <option value="PARENT_OVERRIDE">
                      {labelFeeScope('PARENT_OVERRIDE', locale)}
                    </option>
                  </select>
                </div>

                <div className="lg:col-span-2">
                  <label htmlFor="fee-category-select" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'التخصص / الفئة المستهدفة' : 'Target Category'}
                  </label>
                  <select
                    id="fee-category-select"
                    value={feeCategoryId}
                    onChange={(e) => setFeeCategoryId(e.target.value)}
                    className="w-full min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
                  >
                    {activeCategoriesList
                      .filter((cat) => !isWalkingDeliveryCategory(cat.id))
                      .map((cat) => (
                        <option key={cat.id} value={cat.id}>
                          {isAr ? cat.nameAr : cat.nameEn}
                        </option>
                      ))}
                  </select>
                </div>

                <div className="flex items-end gap-2">
                  <div className="flex-1">
                    <label htmlFor="fee-amount-input" className="block text-xs font-semibold text-stone-700 mb-1">
                      {isAr ? 'الرسوم (ج.م)' : 'Amount (EGP)'}
                    </label>
                    <input
                      id="fee-amount-input"
                      type="number"
                      inputMode="decimal"
                      min={0}
                      max={10000}
                      value={feeAmount}
                      onChange={(e) => {
                        setFeeAmount(e.target.value);
                        if (feeFormError) setFeeFormError(null);
                      }}
                      className="w-full min-h-[38px] px-3 py-2 text-sm font-mono-num bg-white border border-stone-300 rounded-lg"
                    />
                  </div>
                  <button
                    type="button"
                    data-testid="save-fee-exception-btn"
                    disabled={isSavingFeeException}
                    onClick={async () => {
                      if (isSavingFeeException) return;
                      const trimmed = feeAmount.trim();
                      const parsed = Number(trimmed);
                      if (
                        trimmed === '' ||
                        !Number.isFinite(parsed) ||
                        parsed < 0 ||
                        parsed > 10_000
                      ) {
                        setFeeFormError(
                          isAr
                            ? 'يرجى إدخال قيمة رسوم رقمية صالحة بين 0 و 10000 ج.م.'
                            : 'Please enter a valid numeric fee between 0 and 10,000 EGP.'
                        );
                        return;
                      }
                      if (!feeCategoryId.trim()) {
                        setFeeFormError(
                          isAr
                            ? 'يرجى اختيار الفئة المستهدفة أولاً.'
                            : 'Please select a target category first.'
                        );
                        return;
                      }
                      setFeeFormError(null);
                      const token = ++feeExceptionTokenRef.current;
                      setIsSavingFeeException(true);
                      try {
                        const ok = await settleBooleanMutation(() =>
                          onUpsertFeeConfig({
                            side: feeSide,
                            scope: feeScope,
                            categoryId: feeCategoryId.trim(),
                            activityType: null,
                            amountEgp: parsed,
                          })
                        );
                        if (ok) {
                          setShowAddExceptionForm(false);
                          if (isFullCloudAdmin) {
                            await refreshCloudAdminData('fees');
                          }
                        }
                      } finally {
                        if (shouldClearBusyToken(feeExceptionTokenRef.current, token)) {
                          setIsSavingFeeException(false);
                        }
                      }
                    }}
                    className="min-h-[38px] px-3.5 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    {isSavingFeeException
                      ? isAr
                        ? 'جارٍ الحفظ...'
                        : 'Saving...'
                      : isAr
                      ? 'حفظ'
                      : 'Save'}
                  </button>
                </div>
                {feeFormError && (
                  <p
                    data-testid="fee-form-error"
                    className="sm:col-span-2 lg:col-span-5 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2"
                  >
                    {feeFormError}
                  </p>
                )}
              </div>
            )}

            <div
              data-testid="fees-walking-delivery-notice"
              className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-lg bg-teal-50/70 border border-teal-200 text-xs text-stone-700"
            >
              <span>
                {isAr
                  ? 'ملاحظة: رسوم المطابقة وإعدادات «توصيل المشي» تُدار حصرياً من تبويب «إعدادات توصيل المشي» ولا تتأثر باستثناءات هذا الجدول.'
                  : 'Note: Walking Delivery match fees and operational limits are managed exclusively from the "Walking Delivery Settings" tab.'}
              </span>
              <button
                type="button"
                onClick={() => onTabChange('walking_delivery')}
                className="text-xs font-semibold text-[#0F766E] hover:underline whitespace-nowrap"
              >
                {isAr ? 'فتح إعدادات توصيل المشي ←' : 'Open Walking Delivery Settings →'}
              </button>
            </div>

            {customFeeExceptions.length === 0 ? (
              <div
                data-testid="empty-fee-exceptions-state"
                className="py-8 px-4 text-center rounded-xl border border-dashed border-stone-300 bg-stone-50/60"
              >
                <p className="text-xs font-medium text-stone-600">
                  {isAr
                    ? 'لا توجد استثناءات تسعير مخصصة — جميع التخصصات تستخدم الأسعار الافتراضية العامة.'
                    : 'No custom pricing exceptions configured — all categories use global default pricing.'}
                </p>
              </div>
            ) : (
              <div className="divide-y divide-stone-100 text-xs">
                {customFeeExceptions.map((cfg) => {
                  const cat = cfg.categoryId ? categoryMap.get(cfg.categoryId) ?? null : null;
                  const isWalkingRow = isWalkingDeliveryCategory(cfg.categoryId);
                  return (
                    <div
                      key={cfg.id}
                      data-testid={`fee-exception-row-${cfg.id}`}
                      className="py-2.5 flex flex-wrap items-center justify-between gap-3"
                    >
                      <div className="space-y-0.5">
                        <p className="font-semibold text-[#14171A] flex flex-wrap items-center gap-2">
                          <span>
                            {labelUserRole(cfg.side, locale)} · {labelFeeScope(cfg.scope, locale)} ·{' '}
                            <span className="text-[#0F766E]">
                              {cat ? (isAr ? cat.nameAr : cat.nameEn) : cfg.categoryId ?? '—'}
                            </span>
                          </span>
                          {isWalkingRow && (
                            <span className="px-2 py-0.5 text-[10px] font-semibold bg-amber-50 text-[#B45309] border border-amber-200 rounded-md">
                              {isAr
                                ? 'يُدار حصرياً من تبويب إعدادات توصيل المشي'
                                : 'Managed exclusively in Walking Delivery Settings'}
                            </span>
                          )}
                        </p>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <span className="font-mono-num font-bold text-[#14171A] text-sm">
                          {formatEgp(cfg.amountEgp, locale)}
                        </span>
                        {isWalkingRow ? (
                          <button
                            type="button"
                            onClick={() => onTabChange('walking_delivery')}
                            className="min-h-[32px] px-2.5 py-1 text-xs font-semibold text-[#0F766E] bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg whitespace-nowrap"
                          >
                            {isAr ? 'إعدادات توصيل المشي' : 'Walking Settings'}
                          </button>
                        ) : (
                          onDeleteFeeConfig && (
                            <button
                              type="button"
                              data-testid={`delete-fee-exception-${cfg.id}`}
                              onClick={() =>
                                void Promise.resolve(onDeleteFeeConfig(cfg.id)).then(() => {
                                  if (isFullCloudAdmin) void refreshCloudAdminData('fees');
                                })
                              }
                              className="min-h-[32px] px-2.5 py-1 text-xs font-semibold text-[#B91C1C] bg-white border border-red-200 hover:bg-red-50 rounded-lg inline-flex items-center gap-1 whitespace-nowrap"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>{isAr ? 'حذف الاستثناء' : 'Delete Exception'}</span>
                            </button>
                          )
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Card 3: Category Hierarchy Management (SUPER_ADMIN CRUD) */}
          <section className="bg-white border border-stone-200 rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-stone-200 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-[#14171A]">
                  {isAr
                    ? 'إدارة شجرة التخصصات والفئات وسلوك النشاط'
                    : 'Category Hierarchy & Behavior Management'}
                </h2>
                <p className="text-xs text-stone-500 mt-0.5">
                  {isSuperAdmin
                    ? isAr
                      ? 'صلاحية المؤسس (SUPER_ADMIN): إضافة فئة، تعديل الاسم/السلوك، تعطيل، إعادة تفعيل، أو حذف الفئات غير المرتبطة ببيانات.'
                      : 'SUPER_ADMIN authority: add categories, edit name/behavior/parent, deactivate, reactivate, or hard-delete unreferenced categories.'
                    : isAr
                    ? 'عرض للقراءة فقط — تعديل وإنشاء وحذف التخصصات مقتصر على حساب المؤسس (SUPER_ADMIN).'
                    : 'Read-only view — creating, editing, and deleting categories requires SUPER_ADMIN role.'}
                </p>
              </div>
              {isSuperAdmin && onCreateCategory && (
                <button
                  type="button"
                  data-testid="toggle-new-category-btn"
                  onClick={() => {
                    setShowNewCatForm((v) => !v);
                    setNewCatError(null);
                  }}
                  className="min-h-[36px] px-3.5 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{showNewCatForm ? (isAr ? 'إغلاق' : 'Close') : isAr ? '+ إضافة فئة جديدة' : '+ Add Category'}</span>
                </button>
              )}
            </div>

            {isSuperAdmin && showNewCatForm && onCreateCategory && (
              <div className="p-5 bg-stone-50 border-b border-stone-200 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                  <div>
                    <label htmlFor="new-cat-name-ar" className="block text-xs font-semibold text-stone-700 mb-1">
                      {isAr ? 'الاسم بالعربية' : 'Arabic Name'} *
                    </label>
                    <input
                      id="new-cat-name-ar"
                      data-testid="new-cat-name-ar"
                      type="text"
                      value={newCatNameAr}
                      onChange={(e) => setNewCatNameAr(e.target.value)}
                      placeholder={isAr ? 'مثال: صيانة غسالات' : 'Arabic name'}
                      className="w-full min-h-[36px] px-2.5 py-1.5 text-xs bg-white border border-stone-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label htmlFor="new-cat-name-en" className="block text-xs font-semibold text-stone-700 mb-1">
                      {isAr ? 'الاسم بالإنجليزية' : 'English Name'}
                    </label>
                    <input
                      id="new-cat-name-en"
                      data-testid="new-cat-name-en"
                      type="text"
                      value={newCatNameEn}
                      onChange={(e) => setNewCatNameEn(e.target.value)}
                      placeholder="Appliance Repair"
                      className="w-full min-h-[36px] px-2.5 py-1.5 text-xs bg-white border border-stone-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label htmlFor="new-cat-parent" className="block text-xs font-semibold text-stone-700 mb-1">
                      {isAr ? 'الفئة الأم (اختياري)' : 'Parent Category'}
                    </label>
                    <select
                      id="new-cat-parent"
                      value={newCatParentId}
                      onChange={(e) => setNewCatParentId(e.target.value)}
                      className="w-full min-h-[36px] px-2.5 py-1.5 text-xs bg-white border border-stone-300 rounded-lg"
                    >
                      <option value="">{isAr ? '— فئة رئيسية (بدون أم) —' : '— Top-Level Category —'}</option>
                      {activeCategoriesList
                        .filter((c) => !c.parentId)
                        .map((c) => (
                          <option key={c.id} value={c.id}>
                            {isAr ? c.nameAr : c.nameEn}
                          </option>
                        ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="new-cat-behavior" className="block text-xs font-semibold text-stone-700 mb-1">
                      {isAr ? 'سلوك الفئة' : 'Category Behavior'}
                    </label>
                    <select
                      id="new-cat-behavior"
                      data-testid="new-cat-behavior"
                      value={newCatApplicability}
                      onChange={(e) => setNewCatApplicability(e.target.value as ActivityType)}
                      className="w-full min-h-[36px] px-2.5 py-1.5 text-xs bg-white border border-stone-300 rounded-lg"
                    >
                      <option value="SERVICES">{isAr ? 'خدمات فقط' : 'Service Only'}</option>
                      <option value="PRODUCTS_AND_GOODS">
                        {isAr ? 'منتجات وقطع غيار فقط' : 'Products Only'}
                      </option>
                      <option value="BOTH">{isAr ? 'خدمات ومنتجات معاً' : 'Services & Products'}</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="new-cat-win" className="block text-xs font-semibold text-stone-700 mb-1">
                      {isAr ? 'نافذة مخصصة (دقيقة)' : 'Window Override (min)'}
                    </label>
                    <input
                      id="new-cat-win"
                      type="number"
                      min={1}
                      max={state.settings.maxOpenWindowMinutes}
                      value={newCatOpenWin}
                      onChange={(e) => setNewCatOpenWin(e.target.value)}
                      placeholder={isAr ? 'افتراضي' : 'Default'}
                      className="w-full min-h-[36px] px-2.5 py-1.5 text-xs font-mono-num bg-white border border-stone-300 rounded-lg"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label htmlFor="new-cat-notice-ar" className="text-xs font-semibold text-stone-700">
                        {isAr ? 'بطاقة توضيح بالعربية (اختياري)' : 'Arabic Guidance Card (Optional)'}
                      </label>
                      <span className="text-[10px] font-mono-num text-stone-400">
                        {newCatNoticeAr.trim().length}/{MAX_CATEGORY_NOTICE_LENGTH}
                      </span>
                    </div>
                    <textarea
                      id="new-cat-notice-ar"
                      data-testid="new-cat-notice-ar"
                      rows={2}
                      maxLength={MAX_CATEGORY_NOTICE_LENGTH}
                      value={newCatNoticeAr}
                      onChange={(e) => setNewCatNoticeAr(e.target.value)}
                      placeholder={
                        isAr
                          ? 'نص توضيحي مختصر يظهر للعميل ومقدم الخدمة عند اختيار هذا التخصص (يُترك فارغاً إذا لم يكن مطلوباً)...'
                          : 'Optional guidance note shown in Arabic...'
                      }
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-stone-300 rounded-lg resize-y"
                    />
                  </div>
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label htmlFor="new-cat-notice-en" className="text-xs font-semibold text-stone-700">
                        {isAr ? 'بطاقة توضيح بالإنجليزية (اختياري)' : 'English Guidance Card (Optional)'}
                      </label>
                      <span className="text-[10px] font-mono-num text-stone-400">
                        {newCatNoticeEn.trim().length}/{MAX_CATEGORY_NOTICE_LENGTH}
                      </span>
                    </div>
                    <textarea
                      id="new-cat-notice-en"
                      data-testid="new-cat-notice-en"
                      rows={2}
                      maxLength={MAX_CATEGORY_NOTICE_LENGTH}
                      value={newCatNoticeEn}
                      onChange={(e) => setNewCatNoticeEn(e.target.value)}
                      placeholder="Optional guidance note shown to customers & providers in English..."
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-stone-300 rounded-lg resize-y"
                    />
                  </div>
                </div>
                {newCatError && (
                  <p className="text-xs font-semibold text-[#B91C1C]" role="alert">
                    {newCatError}
                  </p>
                )}
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    disabled={catCrudBusy}
                    onClick={async () => {
                      if (newCatNameAr.trim().length < 2) {
                        setNewCatError(
                          isAr ? 'أدخل اسم التخصص بالعربية (حرفين على الأقل).' : 'Enter Arabic name (2+ chars).'
                        );
                        return;
                      }
                      if (
                        newCatNoticeAr.trim().length > MAX_CATEGORY_NOTICE_LENGTH ||
                        newCatNoticeEn.trim().length > MAX_CATEGORY_NOTICE_LENGTH
                      ) {
                        setNewCatError(
                          isAr
                            ? `نص بطاقة التوضيح يجب ألا يتجاوز ${MAX_CATEGORY_NOTICE_LENGTH} حرف.`
                            : `Guidance notice must not exceed ${MAX_CATEGORY_NOTICE_LENGTH} characters.`
                        );
                        return;
                      }
                      setNewCatError(null);
                      setCatCrudBusy(true);
                      try {
                        const res = await onCreateCategory({
                          nameAr: newCatNameAr.trim(),
                          nameEn: newCatNameEn.trim() || newCatNameAr.trim(),
                          parentId: newCatParentId || null,
                          activityApplicability: newCatApplicability,
                          openWindowMinutes: newCatOpenWin.trim() ? Number(newCatOpenWin) : null,
                          noticeAr: newCatNoticeAr.trim() ? newCatNoticeAr.trim() : null,
                          noticeEn: newCatNoticeEn.trim() ? newCatNoticeEn.trim() : null,
                        });
                        if (res && res.ok === false) {
                          setNewCatError(res.message || (isAr ? 'تعذر إضافة الفئة.' : 'Could not create category.'));
                          return;
                        }
                        setNewCatNameAr('');
                        setNewCatNameEn('');
                        setNewCatParentId('');
                        setNewCatOpenWin('');
                        setNewCatNoticeAr('');
                        setNewCatNoticeEn('');
                        setShowNewCatForm(false);
                        if (isFullCloudAdmin) await refreshCloudAdminData('fees');
                      } finally {
                        setCatCrudBusy(false);
                      }
                    }}
                    className="min-h-[36px] px-4 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 whitespace-nowrap"
                  >
                    {isAr ? 'حفظ الفئة الجديدة' : 'Create Category'}
                  </button>
                </div>
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-stone-50/70 border-b border-stone-200 text-stone-500">
                    <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'الفئة / التخصص' : 'Category'}</th>
                    <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'سلوك الفئة' : 'Behavior'}</th>
                    <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'نافذة الطلب (دقيقة)' : 'Window (min)'}</th>
                    <th className="py-2.5 px-4 text-start font-semibold">{isAr ? 'الحالة' : 'Status'}</th>
                    {isSuperAdmin && (
                      <th className="py-2.5 px-4 text-end font-semibold">{isAr ? 'إدارة' : 'Manage'}</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {activeCategoriesList.map((cat) => {
                    const isEditing = isSuperAdmin && editingCatId === cat.id;
                    const parentCat = cat.parentId ? categoryMap.get(cat.parentId) : null;
                    return (
                      <tr
                        key={cat.id}
                        data-testid={`admin-category-row-${cat.id}`}
                        className={`hover:bg-stone-50/60 ${!cat.isActive ? 'opacity-65 bg-stone-50/40' : ''}`}
                      >
                        <td className="py-2.5 px-4 font-semibold text-[#14171A]">
                          {isEditing ? (
                            <div className="space-y-1.5 min-w-[240px]">
                              <input
                                type="text"
                                data-testid={`edit-cat-name-ar-${cat.id}`}
                                value={editCatNameAr}
                                onChange={(e) => setEditCatNameAr(e.target.value)}
                                placeholder={isAr ? 'الاسم بالعربية' : 'Arabic name'}
                                className="w-full min-h-[30px] px-2 py-1 text-xs border border-stone-300 rounded"
                              />
                              <input
                                type="text"
                                data-testid={`edit-cat-name-en-${cat.id}`}
                                value={editCatNameEn}
                                onChange={(e) => setEditCatNameEn(e.target.value)}
                                placeholder="English name"
                                className="w-full min-h-[30px] px-2 py-1 text-xs border border-stone-300 rounded"
                              />
                              <select
                                value={editCatParentId}
                                onChange={(e) => setEditCatParentId(e.target.value)}
                                className="w-full min-h-[30px] px-2 py-1 text-xs bg-white border border-stone-300 rounded"
                              >
                                <option value="">{isAr ? '— بدون فئة أم —' : '— Top Level —'}</option>
                                {activeCategoriesList
                                  .filter((c) => c.id !== cat.id && !c.parentId)
                                  .map((c) => (
                                    <option key={c.id} value={c.id}>
                                      {isAr ? c.nameAr : c.nameEn}
                                    </option>
                                  ))}
                              </select>
                              <div className="pt-1 space-y-1">
                                <div className="flex items-center justify-between gap-2 text-[10px] font-medium text-stone-500">
                                  <span>{isAr ? 'بطاقة توضيح (عربي)' : 'Guidance Card (AR)'}</span>
                                  <span className="font-mono-num">
                                    {editCatNoticeAr.trim().length}/{MAX_CATEGORY_NOTICE_LENGTH}
                                  </span>
                                </div>
                                <textarea
                                  data-testid={`edit-cat-notice-ar-${cat.id}`}
                                  rows={2}
                                  maxLength={MAX_CATEGORY_NOTICE_LENGTH}
                                  value={editCatNoticeAr}
                                  onChange={(e) => setEditCatNoticeAr(e.target.value)}
                                  placeholder={isAr ? 'اتركه فارغاً لإزالة بطاقة التوضيح' : 'Leave blank to clear'}
                                  className="w-full px-2 py-1 text-xs font-normal border border-stone-300 rounded resize-y"
                                />
                                <div className="flex items-center justify-between gap-2 text-[10px] font-medium text-stone-500">
                                  <span>{isAr ? 'بطاقة توضيح (إنجليزي)' : 'Guidance Card (EN)'}</span>
                                  <span className="font-mono-num">
                                    {editCatNoticeEn.trim().length}/{MAX_CATEGORY_NOTICE_LENGTH}
                                  </span>
                                </div>
                                <textarea
                                  data-testid={`edit-cat-notice-en-${cat.id}`}
                                  rows={2}
                                  maxLength={MAX_CATEGORY_NOTICE_LENGTH}
                                  value={editCatNoticeEn}
                                  onChange={(e) => setEditCatNoticeEn(e.target.value)}
                                  placeholder="Leave blank to clear English guidance card"
                                  className="w-full px-2 py-1 text-xs font-normal border border-stone-300 rounded resize-y"
                                />
                                {(editCatNoticeAr.trim().length > 0 || editCatNoticeEn.trim().length > 0) && (
                                  <button
                                    type="button"
                                    data-testid={`clear-cat-notice-${cat.id}`}
                                    onClick={() => {
                                      setEditCatNoticeAr('');
                                      setEditCatNoticeEn('');
                                    }}
                                    className="text-[11px] font-semibold text-stone-600 hover:text-[#B91C1C] hover:underline"
                                  >
                                    {isAr ? 'مسح بطاقة التوضيح' : 'Clear guidance card'}
                                  </button>
                                )}
                                {editCatError && (
                                  <p className="text-[11px] font-semibold text-[#B91C1C]" role="alert">
                                    {editCatError}
                                  </p>
                                )}
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-0.5 max-w-[320px]">
                              <div className="whitespace-nowrap">
                                <span>
                                  {cat.parentId ? '↳ ' : ''}
                                  {isAr ? cat.nameAr : cat.nameEn}
                                </span>
                                {parentCat && (
                                  <span className="text-[11px] font-normal text-stone-500 ms-1.5">
                                    ({isAr ? parentCat.nameAr : parentCat.nameEn})
                                  </span>
                                )}
                              </div>
                              {(isAr ? cat.noticeAr || cat.noticeEn : cat.noticeEn || cat.noticeAr) && (
                                <p className="text-[11px] font-normal text-stone-500 truncate">
                                  {isAr ? 'بطاقة توضيح:' : 'Guidance:'}{' '}
                                  {isAr ? cat.noticeAr || cat.noticeEn : cat.noticeEn || cat.noticeAr}
                                </p>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-4">
                          {isEditing ? (
                            <select
                              aria-label={`${cat.nameEn} activity`}
                              value={editCatApplicability}
                              onChange={(e) => setEditCatApplicability(e.target.value as ActivityType)}
                              className="min-h-[32px] px-2 py-1 text-xs bg-white border border-stone-300 rounded"
                            >
                              <option value="SERVICES">{isAr ? 'خدمات فقط' : 'Service Only'}</option>
                              <option value="PRODUCTS_AND_GOODS">
                                {isAr ? 'منتجات وقطع غيار فقط' : 'Products Only'}
                              </option>
                              <option value="BOTH">{isAr ? 'خدمات ومنتجات معاً' : 'Services & Products'}</option>
                            </select>
                          ) : (
                            <span>{labelActivityType(cat.activityApplicability, locale)}</span>
                          )}
                        </td>
                        <td className="py-2.5 px-4 font-mono-num">
                          {isEditing ? (
                            <input
                              type="number"
                              min={1}
                              max={state.settings.maxOpenWindowMinutes}
                              value={editCatOpenWin}
                              onChange={(e) => setEditCatOpenWin(e.target.value)}
                              placeholder={isAr ? 'افتراضي' : 'Default'}
                              className="w-24 min-h-[30px] px-2 py-1 text-xs font-mono-num bg-white border border-stone-300 rounded"
                            />
                          ) : (
                            <span>
                              {cat.openWindowMinutes !== null
                                ? `${cat.openWindowMinutes} ${isAr ? 'د' : 'm'}`
                                : isAr
                                ? 'افتراضي'
                                : 'Default'}
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-4 whitespace-nowrap">
                          <span
                            className={`font-semibold ${
                              cat.isActive ? 'text-[#15803D]' : 'text-stone-500'
                            }`}
                          >
                            {cat.isActive
                              ? isAr
                                ? 'نشط'
                                : 'Active'
                              : isAr
                              ? 'مؤرشف / مخفي'
                              : 'Archived / Hidden'}
                          </span>
                        </td>
                        {isSuperAdmin && (
                          <td className="py-2.5 px-4 text-end whitespace-nowrap">
                            {isEditing ? (
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  data-testid={`save-category-${cat.id}`}
                                  disabled={catCrudBusy}
                                  onClick={async () => {
                                    if (
                                      editCatNoticeAr.trim().length > MAX_CATEGORY_NOTICE_LENGTH ||
                                      editCatNoticeEn.trim().length > MAX_CATEGORY_NOTICE_LENGTH
                                    ) {
                                      setEditCatError(
                                        isAr
                                          ? `الحد الأقصى لبطاقة التوضيح ${MAX_CATEGORY_NOTICE_LENGTH} حرف.`
                                          : `Max guidance card length is ${MAX_CATEGORY_NOTICE_LENGTH} chars.`
                                      );
                                      return;
                                    }
                                    setEditCatError(null);
                                    setCatCrudBusy(true);
                                    try {
                                      const res = await onUpdateCategory({
                                        categoryId: cat.id,
                                        nameAr: editCatNameAr.trim() || cat.nameAr,
                                        nameEn: editCatNameEn.trim() || cat.nameEn,
                                        parentId: editCatParentId || null,
                                        activityApplicability: editCatApplicability,
                                        openWindowMinutes: editCatOpenWin.trim()
                                          ? Number(editCatOpenWin)
                                          : null,
                                        isActive: cat.isActive,
                                        noticeAr: editCatNoticeAr.trim() ? editCatNoticeAr.trim() : null,
                                        noticeEn: editCatNoticeEn.trim() ? editCatNoticeEn.trim() : null,
                                      });
                                      if (res && res.ok === false) {
                                        setEditCatError(
                                          res.message ||
                                            (isAr ? 'تعذر حفظ تعديلات الفئة.' : 'Could not update category.')
                                        );
                                        return;
                                      }
                                      setEditingCatId(null);
                                      if (isFullCloudAdmin) await refreshCloudAdminData('fees');
                                    } finally {
                                      setCatCrudBusy(false);
                                    }
                                  }}
                                  className="min-h-[30px] px-2.5 py-1 text-xs font-semibold text-white bg-[#0F766E] rounded"
                                >
                                  {isAr ? 'حفظ' : 'Save'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditCatError(null);
                                    setEditingCatId(null);
                                  }}
                                  className="min-h-[30px] px-2.5 py-1 text-xs font-semibold text-stone-600 bg-white border border-stone-300 rounded"
                                >
                                  {isAr ? 'إلغاء' : 'Cancel'}
                                </button>
                              </div>
                            ) : (
                              <div className="inline-flex items-center gap-2">
                                <button
                                  type="button"
                                  data-testid={`edit-category-${cat.id}`}
                                  onClick={() => {
                                    setEditCatError(null);
                                    setEditingCatId(cat.id);
                                    setEditCatNameAr(cat.nameAr);
                                    setEditCatNameEn(cat.nameEn);
                                    setEditCatParentId(cat.parentId ?? '');
                                    setEditCatApplicability(cat.activityApplicability);
                                    setEditCatOpenWin(
                                      cat.openWindowMinutes !== null
                                        ? String(cat.openWindowMinutes)
                                        : ''
                                    );
                                    setEditCatNoticeAr(cat.noticeAr ?? '');
                                    setEditCatNoticeEn(cat.noticeEn ?? '');
                                  }}
                                  className="text-xs font-semibold text-[#0F766E] hover:underline"
                                >
                                  {isAr ? 'تعديل' : 'Edit'}
                                </button>
                                {cat.isActive ? (
                                  <button
                                    type="button"
                                    data-testid={`archive-category-${cat.id}`}
                                    disabled={catCrudBusy}
                                    onClick={() =>
                                      void Promise.resolve(
                                        onDeleteOrDeactivateCategory
                                          ? onDeleteOrDeactivateCategory({
                                              categoryId: cat.id,
                                              mode: 'deactivate',
                                            })
                                          : onUpdateCategory({
                                              categoryId: cat.id,
                                              activityApplicability: cat.activityApplicability,
                                              openWindowMinutes: cat.openWindowMinutes,
                                              isActive: false,
                                            })
                                      ).then(() => {
                                        if (isFullCloudAdmin) void refreshCloudAdminData('fees');
                                      })
                                    }
                                    className="text-xs font-semibold text-[#B45309] hover:underline"
                                  >
                                    {isAr ? 'أرشفة / إخفاء' : 'Archive'}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    data-testid={`restore-category-${cat.id}`}
                                    disabled={catCrudBusy}
                                    onClick={() =>
                                      void Promise.resolve(
                                        onReactivateCategory
                                          ? onReactivateCategory(cat.id)
                                          : onUpdateCategory({
                                              categoryId: cat.id,
                                              activityApplicability: cat.activityApplicability,
                                              openWindowMinutes: cat.openWindowMinutes,
                                              isActive: true,
                                            })
                                      ).then(() => {
                                        if (isFullCloudAdmin) void refreshCloudAdminData('fees');
                                      })
                                    }
                                    className="text-xs font-semibold text-[#15803D] hover:underline"
                                  >
                                    {isAr ? 'استعادة' : 'Restore'}
                                  </button>
                                )}
                                {onDeleteOrDeactivateCategory && (
                                  <button
                                    type="button"
                                    data-testid={`delete-category-${cat.id}`}
                                    disabled={catCrudBusy}
                                    onClick={() =>
                                      setPendingConfirm({
                                        kind: 'DELETE_CATEGORY',
                                        categoryId: cat.id,
                                        categoryName: isAr ? cat.nameAr : cat.nameEn,
                                      })
                                    }
                                    className="text-xs font-semibold text-[#B91C1C] hover:underline"
                                  >
                                    {isAr ? 'حذف' : 'Delete'}
                                  </button>
                                )}
                              </div>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* TAB 4: Temporary Free-Match Credits, Finance Operations, Approvals & Reviews */}
      {!isProfileReviewOnly && effectiveTab === 'ops' && (
        <div className="space-y-6">
          {/* Temporary Free-Match Credits Hub (Single User ONLY — No Coupon Codes / No Fixed Discounts / No Bulk) */}
          <section
            data-testid="admin-promo-hub"
            className="bg-white border border-stone-200 rounded-xl p-5 space-y-5"
          >
            <div>
              <h2 className="text-base font-bold text-[#14171A] inline-flex items-center gap-2">
                <Gift className="w-4 h-4 text-[#0F766E]" />
                <span>
                  {isAr
                    ? 'منح هدايا الطلبات المجانية المؤقتة (لمستخدم محدد)'
                    : 'Temporary Free-Match Gift Credits (Single User Grant)'}
                </span>
              </h2>
              <p className="text-xs text-stone-500 mt-1">
                {isAr
                  ? 'امنح مستخدماً محدداً عدداً من الطلبات المجانية المؤقتة (للعميل أو مقدم الخدمة أو كليهما) خلال فترة صلاحية محددة. الرصيد منفصل عن المحفظة النقدية ويُطبّق تلقائياً بدون أكواد خصم.'
                  : 'Grant a specific user temporary free-match credits (Customer, Provider, or Both) for a defined validity window. Separate from cash wallet balance and applied automatically with no coupon codes.'}
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <div>
                <label htmlFor="single-promo-user" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'اختر من الحسابات المسجلة' : 'Select Account'}
                </label>
                <select
                  id="single-promo-user"
                  value={
                    allAccounts.some(
                      (a) =>
                        a.id === promoUserId &&
                        (a.status === 'ACTIVE' || a.status === 'SUSPENDED')
                    )
                      ? promoUserId
                      : ''
                  }
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setPromoUserId(nextId);
                    const matched = allAccounts.find((a) => a.id === nextId);
                    if (matched) {
                      setPromoAudience(matched.role === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER');
                    }
                    setPromoError(null);
                  }}
                  className="w-full min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
                >
                  <option value="">
                    {isAr ? '— اختر مستخدماً أو أدخل UID —' : '— Select user or enter UID —'}
                  </option>
                  {allAccounts
                    .filter(
                      (a) =>
                        (a.status === 'ACTIVE' || a.status === 'SUSPENDED') &&
                        (!cloudAdminEnabled || !isSyntheticDemoAccountId(a.id))
                    )
                    .slice(0, 100)
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name} ({labelUserRole(a.role, locale)})
                      </option>
                    ))}
                </select>
              </div>

              <div>
                <label htmlFor="single-promo-user-id" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'معرف المستخدم (UID)' : 'Target User ID'}
                </label>
                <input
                  id="single-promo-user-id"
                  type="text"
                  value={promoUserId}
                  onChange={(e) => {
                    setPromoUserId(e.target.value);
                    setPromoError(null);
                  }}
                  placeholder={isAr ? 'أدخل UID المستهدف' : 'Enter target UID'}
                  className="w-full min-h-[38px] px-3 py-2 text-xs font-mono-num bg-white border border-stone-300 rounded-lg"
                />
              </div>

              <div>
                <label htmlFor="single-promo-audience" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'نطاق الاستخدام (الجمهور)' : 'Credit Audience'}
                </label>
                <select
                  id="single-promo-audience"
                  data-testid="promo-audience-select"
                  value={promoAudience}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPromoAudience(
                      val === 'PROVIDER' || val === 'BOTH' ? val : 'CUSTOMER'
                    );
                    setPromoError(null);
                  }}
                  className="w-full min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg"
                >
                  <option value="CUSTOMER">{isAr ? 'عميل فقط (طلب مجاني)' : 'Customer Only (Free Request)'}</option>
                  <option value="PROVIDER">{isAr ? 'مقدم خدمة فقط (استقبال مجاني)' : 'Provider Only (Free Acceptance)'}</option>
                  <option value="BOTH">{isAr ? 'كلاهما (عميل + مقدم خدمة)' : 'Both (Customer + Provider)'}</option>
                </select>
              </div>

              <div>
                <label htmlFor="promo-quantity-input" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'عدد الطلبات المجانية (1–20)' : 'Free Matches Quantity (1–20)'}
                </label>
                <input
                  id="promo-quantity-input"
                  data-testid="promo-quantity-input"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={20}
                  value={promoQuantity}
                  onChange={(e) => {
                    setPromoQuantity(e.target.value);
                    setPromoError(null);
                  }}
                  className="w-full min-h-[38px] px-3 py-2 text-xs font-mono-num border border-stone-300 rounded-lg"
                />
              </div>

              <div>
                <label htmlFor="promo-valid-from" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'تاريخ ووقت البدء' : 'Valid From'}
                </label>
                <input
                  id="promo-valid-from"
                  data-testid="promo-valid-from"
                  type="datetime-local"
                  value={promoValidFrom}
                  onChange={(e) => {
                    setPromoValidFrom(e.target.value);
                    setPromoError(null);
                  }}
                  className="w-full min-h-[38px] px-3 py-2 text-xs font-mono-num border border-stone-300 rounded-lg"
                />
              </div>

              <div>
                <label htmlFor="promo-valid-to" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'تاريخ ووقت الانتهاء' : 'Valid To'}
                </label>
                <input
                  id="promo-valid-to"
                  data-testid="promo-valid-to"
                  type="datetime-local"
                  value={promoValidTo}
                  onChange={(e) => {
                    setPromoValidTo(e.target.value);
                    setPromoError(null);
                  }}
                  className="w-full min-h-[38px] px-3 py-2 text-xs font-mono-num border border-stone-300 rounded-lg"
                />
              </div>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-end gap-3">
              <div className="flex-1">
                <label htmlFor="promo-note-input" className="block text-xs font-semibold text-stone-700 mb-1">
                  {isAr ? 'ملاحظة أو سبب المنح (اختياري)' : 'Grant Note / Reason (Optional)'}
                </label>
                <input
                  id="promo-note-input"
                  data-testid="promo-note-input"
                  type="text"
                  value={promoNote}
                  onChange={(e) => setPromoNote(e.target.value)}
                  placeholder={
                    isAr ? 'مثال: هدية ترحيبية أو تعويض دعم فني' : 'e.g. Welcome gift or support goodwill'
                  }
                  className="w-full min-h-[38px] px-3 py-2 text-xs border border-stone-300 rounded-lg"
                />
              </div>
              <button
                type="button"
                data-testid="single-promo-grant-btn"
                disabled={isGrantingSinglePromo}
                onClick={() => void handleSinglePromoGrant()}
                className="min-h-[38px] px-5 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg whitespace-nowrap disabled:opacity-50"
              >
                {isGrantingSinglePromo
                  ? isAr
                    ? 'جارٍ المنح...'
                    : 'Granting...'
                  : isAr
                  ? 'منح الهدية المجانية'
                  : 'Grant Free-Match Gift'}
              </button>
            </div>

            {promoError && (
              <p className="text-xs text-[#B91C1C]" role="alert">
                {promoError}
              </p>
            )}

            {/* Grant History */}
            <div className="pt-4 border-t border-stone-100 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <h3 className="font-bold text-[#14171A]">
                  {isAr ? 'سجل هدايا الطلبات المجانية الممنوحة' : 'Free-Match Gift Grant History'}
                </h3>
                <span className="font-mono-num text-stone-500">{activePromotionsHistory.length}</span>
              </div>
              {activePromotionsHistory.length === 0 ? (
                <p className="text-xs text-stone-500">
                  {isAr ? 'لا توجد هدايا ممنوحة حتى الآن.' : 'No free-match gifts recorded yet.'}
                </p>
              ) : (
                <div className="overflow-x-auto max-h-60 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="bg-stone-50 border-b border-stone-200 text-stone-500">
                        <th className="py-2 px-3 text-start font-semibold">{isAr ? 'المستخدم' : 'User'}</th>
                        <th className="py-2 px-3 text-start font-semibold">{isAr ? 'النوع' : 'Role'}</th>
                        <th className="py-2 px-3 text-start font-semibold">{isAr ? 'الصلاحية' : 'Validity Window'}</th>
                        <th className="py-2 px-3 text-start font-semibold">{isAr ? 'ملاحظة' : 'Note'}</th>
                        <th className="py-2 px-3 text-end font-semibold">{isAr ? 'الحالة' : 'Status'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {activePromotionsHistory.slice(0, 30).map((item) => {
                        const expiresMs = Date.parse(item.expiresAt);
                        const effectiveStatus =
                          item.status === 'ACTIVE' && Number.isFinite(expiresMs) && expiresMs <= Date.now()
                            ? 'EXPIRED'
                            : item.status;
                        return (
                          <tr key={item.id}>
                            <td className="py-2 px-3 font-medium text-[#14171A]">
                              {accountNameById.get(item.userId) ?? item.userId}
                            </td>
                            <td className="py-2 px-3 text-stone-600 whitespace-nowrap">
                              {labelUserRole(item.targetRole, locale)}
                            </td>
                            <td className="py-2 px-3 font-mono-num text-stone-600 whitespace-nowrap">
                              {item.validFrom ? `${formatDateTime(item.validFrom, locale)} → ` : ''}
                              {formatDateTime(item.expiresAt, locale)}
                            </td>
                            <td className="py-2 px-3 text-stone-500">
                              {item.note || (isAr ? item.titleAr : item.titleEn)}
                            </td>
                            <td className={`py-2 px-3 text-end font-semibold whitespace-nowrap ${statusColorClass(effectiveStatus)}`}>
                              {labelPromoStatus(effectiveStatus, locale)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>

          {/* AUD-08: Finance Operations, Paymob Gateway Config & Reversal Shortfalls (Cloud Admin) */}
          {isFullCloudAdmin && (
            <section
              data-testid="admin-finance-ops-section"
              className="bg-white border border-stone-200 rounded-xl p-5 space-y-6"
            >
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold text-[#14171A] inline-flex items-center gap-2">
                    <Wallet className="w-4 h-4 text-[#0F766E]" />
                    <span>
                      {isAr
                        ? 'العمليات المالية وإعدادات Paymob وتسوية العجز'
                        : 'Finance Operations, Paymob Config & Shortfall Reconciliation'}
                    </span>
                  </h2>
                  <p className="text-xs text-stone-500 mt-0.5">
                    {isAr
                      ? 'أدوات إدارية معتمدة على الخادم لتعديلات المحافظ والقيود المالية وإعدادات Paymob وتسوية عجز الاسترداد.'
                      : 'Server-authoritative controls for manual wallet adjustments, ledger entries, Paymob config, and reversal shortfall reconciliation.'}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                {/* Manual Wallet Adjustment */}
                <form onSubmit={(e) => void handleWalletAdjustSubmit(e)} className="p-4 rounded-xl bg-stone-50 border border-stone-200 space-y-3">
                  <h3 className="text-xs font-bold text-[#14171A]">
                    {isAr ? 'تعديل رصيد محفظة يدوياً' : 'Manual Wallet Adjustment'}
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <input
                      type="text"
                      value={walletAdjUserId}
                      onChange={(e) => setWalletAdjUserId(e.target.value)}
                      placeholder={isAr ? 'معرف المستخدم (UID)' : 'Target User UID'}
                      className="min-h-[36px] px-3 py-1.5 text-xs font-mono-num bg-white border border-stone-300 rounded-lg"
                    />
                    <input
                      type="number"
                      step="0.5"
                      value={walletAdjAmount}
                      onChange={(e) => setWalletAdjAmount(e.target.value)}
                      placeholder={isAr ? 'المبلغ (+/- ج.م)' : 'Amount (+/- EGP)'}
                      className="min-h-[36px] px-3 py-1.5 text-xs font-mono-num bg-white border border-stone-300 rounded-lg"
                    />
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={walletAdjReason}
                      onChange={(e) => setWalletAdjReason(e.target.value)}
                      placeholder={isAr ? 'سبب التعديل المالي (إلزامي)...' : 'Adjustment reason (required)...'}
                      className="flex-1 min-h-[36px] px-3 py-1.5 text-xs bg-white border border-stone-300 rounded-lg"
                    />
                    <button
                      type="submit"
                      disabled={walletAdjBusy}
                      className="min-h-[36px] px-3.5 py-1.5 text-xs font-semibold text-white bg-[#14171A] hover:bg-stone-800 rounded-lg whitespace-nowrap disabled:opacity-50"
                    >
                      {isAr ? 'تنفيذ التعديل' : 'Apply'}
                    </button>
                  </div>
                </form>

                {/* Direct Ledger Entry */}
                <form onSubmit={(e) => void handleLedgerEntrySubmit(e)} className="p-4 rounded-xl bg-stone-50 border border-stone-200 space-y-3">
                  <h3 className="text-xs font-bold text-[#14171A]">
                    {isAr ? 'إضافة قيد دفتر مالي مباشر' : 'Direct Ledger Entry'}
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <input
                      type="text"
                      value={ledgerUserId}
                      onChange={(e) => setLedgerUserId(e.target.value)}
                      placeholder={isAr ? 'معرف المستخدم (UID)' : 'Target UID'}
                      className="min-h-[36px] px-2.5 py-1.5 text-xs font-mono-num bg-white border border-stone-300 rounded-lg"
                    />
                    <select
                      value={ledgerEntryType}
                      onChange={(e) =>
                        setLedgerEntryType(
                          e.target.value as 'TOP_UP' | 'TECHNICAL_REFUND' | 'ADMIN_ADJUSTMENT'
                        )
                      }
                      className="min-h-[36px] px-2.5 py-1.5 text-xs bg-white border border-stone-300 rounded-lg"
                    >
                      <option value="TECHNICAL_REFUND">{isAr ? 'استرداد تقني' : 'Technical Refund'}</option>
                      <option value="ADMIN_ADJUSTMENT">{isAr ? 'تسوية إدارية' : 'Admin Adjustment'}</option>
                      <option value="TOP_UP">{isAr ? 'إيداع يدوي' : 'Manual Top-Up'}</option>
                    </select>
                    <input
                      type="number"
                      step="0.5"
                      value={ledgerAmount}
                      onChange={(e) => setLedgerAmount(e.target.value)}
                      placeholder={isAr ? 'المبلغ (ج.م)' : 'Amount (EGP)'}
                      className="min-h-[36px] px-2.5 py-1.5 text-xs font-mono-num bg-white border border-stone-300 rounded-lg"
                    />
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={ledgerNote}
                      onChange={(e) => setLedgerNote(e.target.value)}
                      placeholder={isAr ? 'بيان القيد المالي (إلزامي)...' : 'Ledger entry note (required)...'}
                      className="flex-1 min-h-[36px] px-3 py-1.5 text-xs bg-white border border-stone-300 rounded-lg"
                    />
                    <button
                      type="submit"
                      disabled={ledgerBusy}
                      className="min-h-[36px] px-3.5 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg whitespace-nowrap disabled:opacity-50"
                    >
                      {isAr ? 'تسجيل القيد' : 'Record'}
                    </button>
                  </div>
                </form>
              </div>

              {/* Paymob Gateway Config */}
              <form onSubmit={(e) => void handleSavePaymentConfig(e)} className="p-4 rounded-xl bg-stone-50 border border-stone-200 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-bold text-[#14171A]">
                    {isAr ? 'إعدادات بوابة الدفع Paymob' : 'Paymob Payment Gateway Config'}
                  </h3>
                  {cloudPaymentConfig && (
                    <span className="text-[11px] font-medium text-stone-500">
                      {cloudPaymentConfig.cardEnabled
                        ? isAr
                          ? 'البطاقات مفعّلة'
                          : 'Card Enabled'
                        : isAr
                          ? 'البطاقات معطلة'
                          : 'Card Disabled'}{' '}
                      ·{' '}
                      {cloudPaymentConfig.walletEnabled
                        ? isAr
                          ? 'المحافظ مفعّلة'
                          : 'Wallets Enabled'
                        : isAr
                          ? 'المحافظ معطلة'
                          : 'Wallets Disabled'}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 items-end">
                  <label className="flex items-center gap-2 text-xs text-stone-700 min-h-[36px]">
                    <input
                      type="checkbox"
                      checked={payCfgCardEnabled}
                      onChange={(e) => setPayCfgCardEnabled(e.target.checked)}
                      className="accent-[#0F766E]"
                    />
                    <span>{isAr ? 'تفعيل البطاقات البنكية' : 'Card Payments Enabled'}</span>
                  </label>
                  <label className="flex items-center gap-2 text-xs text-stone-700 min-h-[36px]">
                    <input
                      type="checkbox"
                      checked={payCfgWalletEnabled}
                      onChange={(e) => setPayCfgWalletEnabled(e.target.checked)}
                      className="accent-[#0F766E]"
                    />
                    <span>{isAr ? 'تفعيل المحافظ الإلكترونية' : 'Mobile Wallets Enabled'}</span>
                  </label>
                  <div>
                    <label
                      htmlFor="paymob-min-topup-input"
                      className="block text-[11px] font-semibold text-stone-600 mb-1"
                    >
                      {isAr ? 'الحد الأدنى للشحن (ج.م)' : 'Min Top-up (EGP)'}
                    </label>
                    <input
                      id="paymob-min-topup-input"
                      data-testid="paymob-min-topup-input"
                      type="number"
                      min={1}
                      value={payCfgMinTopUp}
                      onChange={(e) => setPayCfgMinTopUp(e.target.value)}
                      placeholder={isAr ? 'الحد الأدنى للشحن (ج.م)' : 'Min Top-up (EGP)'}
                      className="w-full min-h-[36px] px-2.5 py-1.5 text-xs font-mono-num bg-white border border-stone-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="paymob-max-topup-input"
                      className="block text-[11px] font-semibold text-stone-600 mb-1"
                    >
                      {isAr ? 'الحد الأقصى للشحن (ج.م)' : 'Max Top-up (EGP)'}
                    </label>
                    <input
                      id="paymob-max-topup-input"
                      data-testid="paymob-max-topup-input"
                      type="number"
                      min={1}
                      value={payCfgMaxTopUp}
                      onChange={(e) => setPayCfgMaxTopUp(e.target.value)}
                      placeholder={isAr ? 'الحد الأقصى للشحن (ج.م)' : 'Max Top-up (EGP)'}
                      className="w-full min-h-[36px] px-2.5 py-1.5 text-xs font-mono-num bg-white border border-stone-300 rounded-lg"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={payCfgBusy}
                    className="min-h-[36px] px-3.5 py-1.5 text-xs font-semibold text-white bg-[#14171A] hover:bg-stone-800 rounded-lg whitespace-nowrap disabled:opacity-50"
                  >
                    {isAr ? 'حفظ إعدادات Paymob' : 'Save Paymob Config'}
                  </button>
                </div>
              </form>

              {/* Reversal Shortfalls Reconciliation */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <h3 className="font-bold text-[#14171A]">
                    {isAr ? 'سجل عجز الاسترداد المالي (Reversal Shortfalls)' : 'Reversal Shortfalls Queue'}
                  </h3>
                  <span className="font-mono-num text-stone-500">{cloudShortfalls?.length ?? 0}</span>
                </div>
                {!cloudShortfalls || cloudShortfalls.length === 0 ? (
                  <p className="text-xs text-stone-500">
                    {isAr ? 'لا توجد حالات عجز استرداد مفتوحة.' : 'No reversal shortfalls recorded.'}
                  </p>
                ) : (
                  <div className="divide-y divide-stone-100 border border-stone-200 rounded-lg">
                    {cloudShortfalls.map((sf) => (
                      <div key={sf.paymentId} className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                        <div className="space-y-0.5">
                          <p className="font-mono-num font-semibold text-[#14171A]">
                            {sf.paymentId} · {sf.userId}
                          </p>
                          <p className="text-stone-600">
                            {isAr ? 'العجز المتبقي:' : 'Outstanding:'}{' '}
                            <strong className="font-mono-num text-[#B91C1C]">
                              {formatEgp(sf.outstandingAmountEgp, locale)}
                            </strong>{' '}
                            · {labelShortfallStatus(sf.status, locale)}
                          </p>
                        </div>
                        {sf.status !== 'RECOVERED' ? (
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              value={reconcileNoteByPayment[sf.paymentId] ?? ''}
                              onChange={(e) =>
                                setReconcileNoteByPayment((prev) => ({
                                  ...prev,
                                  [sf.paymentId]: e.target.value,
                                }))
                              }
                              placeholder={isAr ? 'ملاحظة التسوية...' : 'Reconciliation note...'}
                              className="min-h-[34px] px-2.5 py-1 text-xs border border-stone-300 rounded-lg"
                            />
                            <button
                              type="button"
                              disabled={reconcilingPaymentId === sf.paymentId}
                              onClick={() => void handleReconcileShortfall(sf)}
                              className="min-h-[34px] px-3 py-1 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg whitespace-nowrap disabled:opacity-50"
                            >
                              {isAr ? 'تسوية العجز' : 'Reconcile'}
                            </button>
                          </div>
                        ) : (
                          <span className="text-[#15803D] font-semibold">
                            {isAr ? 'تمت التسوية' : 'Reconciled'}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          )}

          {/* Financial Maintenance Runner */}
          <section className="bg-white border border-stone-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-bold text-[#14171A]">
                {isAr ? 'تشغيل الصيانة المالية (إغلاق المنتهي وفك الحجوزات)' : 'Financial Maintenance Runner'}
              </h2>
              <p className="text-xs text-stone-500 mt-1">
                {isAr
                  ? 'يُغلق الطلبات التي انتهت نافذتها ويفك الحجوزات المالية وينهي هدايا الطلبات المجانية منتهية الصلاحية.'
                  : 'Closes elapsed open jobs, releases active holds, and expires stale temporary free-match credits.'}
              </p>
            </div>
            <button
              type="button"
              disabled={isRunningMaintenance}
              onClick={async () => {
                if (isRunningMaintenance) return;
                const token = ++maintenanceTokenRef.current;
                setIsRunningMaintenance(true);
                try {
                  const ok = await settleBooleanMutation(() => onRunMaintenance());
                  if (ok && isFullCloudAdmin) {
                    await refreshCloudAdminData('ops');
                  }
                } finally {
                  if (shouldClearBusyToken(maintenanceTokenRef.current, token)) {
                    setIsRunningMaintenance(false);
                  }
                }
              }}
              className="min-h-[40px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <RefreshCw className={`w-4 h-4 ${isRunningMaintenance ? 'animate-spin' : ''}`} />
              <span>
                {isRunningMaintenance
                  ? isAr
                    ? 'جارٍ تشغيل الصيانة...'
                    : 'Running Maintenance...'
                  : isAr
                  ? 'تشغيل الصيانة المالية الآن'
                  : 'Run Financial Maintenance'}
              </span>
            </button>
          </section>

          {/* Category & Reclassification Approvals are unified inside the Profile Review tab */}

          {/* Review Moderation */}
          <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-3">
            <h2 className="text-sm font-bold text-[#14171A]">
              {isAr ? 'مراجعة وإشراف التقييمات' : 'Review Moderation'}
            </h2>
            {activeReviewsList.length === 0 ? (
              <p className="text-xs text-stone-500">
                {isAr ? 'لا توجد تقييمات مسجلة بعد.' : 'No reviews recorded yet.'}
              </p>
            ) : (
              <div className="divide-y divide-stone-100">
                {activeReviewsList.slice(0, reviewsPageSize).map((rev) => {
                  const prov = providerMap.get(rev.providerId);
                  const cust = customerMap.get(rev.customerId);
                  return (
                    <div key={rev.id} className="py-2.5 flex items-start justify-between gap-3 text-xs">
                      <div className="space-y-0.5">
                        <p className="font-semibold text-[#14171A]">
                          <span className="font-mono-num text-[#B45309]">★ {rev.rating}/5</span>
                          {' · '}
                          {isAr
                            ? prov?.fullNameAr ?? accountNameById.get(rev.providerId) ?? rev.providerId
                            : prov?.fullNameEn ?? accountNameById.get(rev.providerId) ?? rev.providerId}
                          <span className="text-stone-400 font-normal">
                            {' '}
                            ({isAr
                              ? cust?.fullNameAr ?? accountNameById.get(rev.customerId) ?? rev.customerId
                              : cust?.fullNameEn ?? accountNameById.get(rev.customerId) ?? rev.customerId})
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
                        disabled={Boolean(togglingReviewId)}
                        onClick={async () => {
                          if (togglingReviewId) return;
                          const token = ++reviewToggleTokenRef.current;
                          setTogglingReviewId(rev.id);
                          try {
                            const ok = await settleBooleanMutation(() =>
                              onToggleReviewVisibility(
                                rev.id,
                                !rev.isHidden,
                                rev.isHidden ? 'Restored' : 'Policy moderation'
                              )
                            );
                            if (ok && isFullCloudAdmin) {
                              await refreshCloudAdminData('ops');
                            }
                          } finally {
                            if (shouldClearBusyToken(reviewToggleTokenRef.current, token)) {
                              setTogglingReviewId(null);
                            }
                          }
                        }}
                        className="min-h-[30px] px-2.5 py-1 text-xs font-semibold text-[#0F766E] hover:bg-teal-50 rounded-md whitespace-nowrap shrink-0 disabled:opacity-40"
                      >
                        {togglingReviewId === rev.id
                          ? isAr
                            ? 'جارٍ التحديث...'
                            : 'Updating...'
                          : rev.isHidden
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
                {activeReviewsList.length > reviewsPageSize && (
                  <div className="pt-2.5 flex justify-center">
                    <button
                      type="button"
                      onClick={() => setReviewsPageSize((n) => n + 25)}
                      className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
                    >
                      {isAr
                        ? `عرض المزيد (${Math.min(reviewsPageSize, activeReviewsList.length)} / ${activeReviewsList.length})`
                        : `Load More (${Math.min(reviewsPageSize, activeReviewsList.length)} / ${activeReviewsList.length})`}
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 4.5: Complaints & Support Management (ADMIN / SUPER_ADMIN only) */}
      {!isProfileReviewOnly && effectiveTab === 'complaints' && (
        <section
          className="bg-white border border-stone-200 rounded-xl p-5 space-y-5"
          data-testid="admin-complaints-section"
        >
          {(() => {
            const sourceComplaints =
              isFullCloudAdmin && cloudComplaints
                ? cloudComplaints
                : [...(state.complaints ?? [])].sort(
                    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
                  );
            const openCount = sourceComplaints.filter((c) => c.status === 'OPEN').length;
            const repliedCount = sourceComplaints.filter((c) => c.status === 'REPLIED').length;
            const closedCount = sourceComplaints.filter((c) => c.status === 'CLOSED').length;
            const visibleComplaints =
              complaintFilter === 'ALL'
                ? sourceComplaints
                : sourceComplaints.filter((c) => c.status === complaintFilter);

            const handleAdminComplaintAction = async (
              cmp: ComplaintRecord,
              targetStatus: 'REPLIED' | 'CLOSED'
            ) => {
              if (complaintBusyId) return;
              const draft = (complaintReplyDrafts[cmp.id] ?? '').trim();
              const hasExistingReply = Boolean((cmp.adminReply ?? '').trim());
              if ((targetStatus === 'REPLIED' || !hasExistingReply) && draft.length < 2) {
                setComplaintFeedbackById((prev) => ({
                  ...prev,
                  [cmp.id]: {
                    kind: 'error',
                    text: isAr
                      ? 'يرجى كتابة رد واضح للشكوى (حرفان على الأقل) قبل الإرسال.'
                      : 'Please enter a reply (at least 2 characters) before sending.',
                  },
                }));
                return;
              }

              setComplaintBusyId(cmp.id);
              setComplaintFeedbackById((prev) => {
                const next = { ...prev };
                delete next[cmp.id];
                return next;
              });

              try {
                if (isFullCloudAdmin) {
                  const res = await replyAdminComplaintViaServer({
                    complaintId: cmp.id,
                    ...(draft ? { reply: draft } : {}),
                    status: targetStatus,
                  });
                  if (!res.ok) {
                    const errText = isAr ? res.messageAr : res.messageEn;
                    setComplaintFeedbackById((prev) => ({
                      ...prev,
                      [cmp.id]: { kind: 'error', text: errText },
                    }));
                    onNotify?.('error', errText);
                    return;
                  }
                  setCloudComplaints((prev) => {
                    const next = (prev ?? []).map((item) =>
                      item.id === res.complaint.id ? res.complaint : item
                    );
                    setCloudOpenComplaintsCount(next.filter((x) => x.status === 'OPEN').length);
                    return next;
                  });
                  setComplaintReplyDrafts((prev) => ({ ...prev, [cmp.id]: '' }));
                  const okMsg =
                    res.createdAdminMessage !== null
                      ? isAr
                        ? 'تم حفظ الرد وتسليم نسخة رسمية إلى رسائل الإدارة للمستخدم.'
                        : 'Reply saved and delivered to user Admin Messages inbox.'
                      : isAr
                        ? 'تم تحديث حالة الشكوى بنجاح.'
                        : 'Complaint status updated.';
                  setComplaintFeedbackById((prev) => ({
                    ...prev,
                    [cmp.id]: { kind: 'success', text: okMsg },
                  }));
                  onNotify?.('success', okMsg);
                } else if (onDemoReplyComplaint) {
                  const res = await onDemoReplyComplaint({
                    complaintId: cmp.id,
                    ...(draft ? { reply: draft } : {}),
                    status: targetStatus,
                  });
                  if (!res.ok) {
                    setComplaintFeedbackById((prev) => ({
                      ...prev,
                      [cmp.id]: {
                        kind: 'error',
                        text:
                          res.errorMessage ||
                          (isAr ? 'تعذر إرسال الرد.' : 'Unable to send reply.'),
                      },
                    }));
                    return;
                  }
                  setComplaintReplyDrafts((prev) => ({ ...prev, [cmp.id]: '' }));
                  setComplaintFeedbackById((prev) => ({
                    ...prev,
                    [cmp.id]: {
                      kind: 'success',
                      text: isAr
                        ? 'تم حفظ الرد وتحديث رسائل الإدارة.'
                        : 'Reply saved and Admin Messages updated.',
                    },
                  }));
                }
              } finally {
                setComplaintBusyId(null);
              }
            };

            return (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-stone-100 pb-4">
                  <div>
                    <h2 className="text-base font-bold text-[#14171A]">
                      {isAr ? 'إدارة الشكاوى والدعم' : 'Complaints & Support Queue'}
                    </h2>
                    <p className="text-xs text-stone-500 mt-0.5">
                      {isAr
                        ? 'مراجعة شكاوى العملاء ومقدمي الخدمة. يصل أي رد جديد تلقائياً إلى صندوق رسائل الإدارة الخاص بالمستخدم.'
                        : 'Review customer & provider complaints. Any new reply automatically delivers an official Admin Message to the user.'}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        { id: 'ALL' as const, ar: 'الكل', en: 'All', count: sourceComplaints.length },
                        { id: 'OPEN' as const, ar: 'قيد المراجعة', en: 'Open', count: openCount },
                        { id: 'REPLIED' as const, ar: 'تم الرد', en: 'Replied', count: repliedCount },
                        { id: 'CLOSED' as const, ar: 'مغلقة', en: 'Closed', count: closedCount },
                      ] as const
                    ).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        data-testid={`admin-complaints-filter-${f.id}`}
                        onClick={() => setComplaintFilter(f.id)}
                        className={`min-h-[34px] px-3 py-1 text-xs font-semibold rounded-lg border whitespace-nowrap ${
                          complaintFilter === f.id
                            ? 'bg-[#0F766E] text-white border-[#0F766E]'
                            : 'bg-white text-stone-700 border-stone-200 hover:bg-stone-50'
                        }`}
                      >
                        {isAr ? f.ar : f.en} (<span className="font-mono-num">{f.count}</span>)
                      </button>
                    ))}
                  </div>
                </div>

                {visibleComplaints.length === 0 ? (
                  <p className="py-10 text-center text-xs text-stone-500">
                    {isAr
                      ? 'لا توجد شكاوى مطابقة لهذا التصنيف حالياً.'
                      : 'No complaints match the selected filter.'}
                  </p>
                ) : (
                  <div className="space-y-4">
                    {visibleComplaints.map((cmp) => {
                      const draftVal = complaintReplyDrafts[cmp.id] ?? '';
                      const isRowBusy = complaintBusyId === cmp.id;
                      const feedback = complaintFeedbackById[cmp.id];
                      const hasExistingReply = Boolean((cmp.adminReply ?? '').trim());
                      return (
                        <article
                          key={cmp.id}
                          data-testid={`admin-complaint-card-${cmp.id}`}
                          className="border border-stone-200 rounded-xl p-4 space-y-3 bg-white"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`px-2 py-0.5 text-[11px] font-bold rounded-md border ${complaintStatusChipClass(
                                  cmp.status
                                )}`}
                              >
                                {labelComplaintStatus(cmp.status, locale)}
                              </span>
                              <span className="px-2 py-0.5 text-[11px] font-medium rounded-md border border-stone-200 bg-stone-50 text-stone-700">
                                {labelComplaintCategory(cmp.category, locale)}
                              </span>
                              <span className="px-2 py-0.5 text-[11px] font-semibold rounded-md border border-teal-200 bg-teal-50 text-[#0F766E]">
                                {cmp.userRoleContext === 'PROVIDER'
                                  ? isAr
                                    ? 'مقدم خدمة'
                                    : 'Provider'
                                  : isAr
                                  ? 'عميل'
                                  : 'Customer'}
                              </span>
                            </div>
                            <span className="text-[11px] text-stone-400 font-mono-num">
                              {formatDateTime(cmp.createdAt, locale)}
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-stone-600">
                            <span>
                              <strong className="text-[#14171A]">{cmp.userName || cmp.uid}</strong>
                            </span>
                            {cmp.userPhone && (
                              <span dir="ltr" className="font-mono-num">
                                {cmp.userPhone}
                              </span>
                            )}
                            {cmp.relatedJobSummary && (
                              <span className="text-[#0F766E] font-medium">
                                {isAr ? 'الطلب المرتبط:' : 'Related Job:'} {cmp.relatedJobSummary}
                              </span>
                            )}
                          </div>

                          <div className="space-y-1">
                            <h3 className="text-sm font-bold text-[#14171A] break-words">
                              {cmp.subject}
                            </h3>
                            <p className="text-xs text-stone-700 leading-relaxed whitespace-pre-wrap break-words bg-stone-50 border border-stone-100 rounded-lg p-3">
                              {cmp.message}
                            </p>
                          </div>

                          {cmp.adminReply && (
                            <div className="rounded-lg bg-teal-50/60 border border-teal-200 p-3 space-y-1">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-[11px] font-bold text-[#0F766E]">
                                  {isAr ? 'الرد الحالي (مُرسل إلى رسائل الإدارة)' : 'Current Reply (Delivered to Admin Messages)'}
                                </span>
                                {cmp.repliedAt && (
                                  <span className="text-[11px] text-stone-500 font-mono-num">
                                    {formatDateTime(cmp.repliedAt, locale)}
                                  </span>
                                )}
                              </div>
                              <p className="text-xs text-[#14171A] leading-relaxed whitespace-pre-wrap break-words">
                                {cmp.adminReply}
                              </p>
                            </div>
                          )}

                          {feedback && (
                            <p
                              className={`text-xs font-medium ${
                                feedback.kind === 'error' ? 'text-[#B91C1C]' : 'text-[#15803D]'
                              }`}
                            >
                              {feedback.text}
                            </p>
                          )}

                          <div className="space-y-2 pt-1">
                            <label
                              htmlFor={`admin-complaint-reply-${cmp.id}`}
                              className="block text-[11px] font-semibold text-stone-600"
                            >
                              {hasExistingReply
                                ? isAr
                                  ? 'إضافة متابعة أو تحديث للرد'
                                  : 'Add a follow-up reply'
                                : isAr
                                  ? 'كتابة الرد الرسمي (يصل إلى رسائل الإدارة)'
                                  : 'Official Reply (delivered to Admin Messages)'}
                            </label>
                            <textarea
                              id={`admin-complaint-reply-${cmp.id}`}
                              data-testid={`admin-complaint-reply-input-${cmp.id}`}
                              rows={2}
                              value={draftVal}
                              disabled={isRowBusy}
                              onChange={(e) =>
                                setComplaintReplyDrafts((prev) => ({
                                  ...prev,
                                  [cmp.id]: e.target.value,
                                }))
                              }
                              placeholder={
                                isAr
                                  ? 'اكتب رد الإدارة الواضح على الشكوى...'
                                  : 'Write a clear administrative response...'
                              }
                              className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0F766E]/30 focus:border-[#0F766E]"
                            />
                            <div className="flex flex-wrap items-center justify-end gap-2">
                              <button
                                type="button"
                                data-testid={`admin-complaint-send-reply-${cmp.id}`}
                                disabled={isRowBusy}
                                onClick={() => void handleAdminComplaintAction(cmp, 'REPLIED')}
                                className="min-h-[34px] px-3.5 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-teal-800 disabled:opacity-50 rounded-lg whitespace-nowrap"
                              >
                                {isAr ? 'إرسال الرد' : 'Send Reply'}
                              </button>
                              <button
                                type="button"
                                data-testid={`admin-complaint-reply-close-${cmp.id}`}
                                disabled={isRowBusy}
                                onClick={() => void handleAdminComplaintAction(cmp, 'CLOSED')}
                                className="min-h-[34px] px-3.5 py-1.5 text-xs font-semibold text-[#14171A] bg-white border border-stone-300 hover:bg-stone-50 disabled:opacity-50 rounded-lg whitespace-nowrap"
                              >
                                {hasExistingReply && draftVal.trim().length === 0
                                  ? isAr
                                    ? 'إغلاق الشكوى'
                                    : 'Close Complaint'
                                  : isAr
                                    ? 'إرسال الرد وإغلاق الشكوى'
                                    : 'Send Reply & Close'}
                              </button>
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </>
            );
          })()}
        </section>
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
                {visibleAudit.map((entry) => {
                  const hasArabicSummary = Boolean(entry.summaryAr && entry.summaryAr.trim());
                  return (
                    <tr key={entry.id} className="hover:bg-stone-50/60">
                      <td
                        className="py-2.5 px-4 font-semibold text-[#14171A] whitespace-nowrap"
                        title={entry.action}
                      >
                        {labelAuditAction(entry.action, locale)}
                      </td>
                      <td className="py-2.5 px-4 text-stone-700">
                        {isAr ? (
                          hasArabicSummary ? (
                            entry.summaryAr
                          ) : (
                            <span dir="ltr" className="inline-block text-start">
                              {entry.summaryEn}
                            </span>
                          )
                        ) : (
                          entry.summaryEn
                        )}
                      </td>
                      <td className="py-2.5 px-4 font-mono-num text-stone-500 whitespace-nowrap">
                        {entry.targetId}
                      </td>
                      <td className="py-2.5 px-4 font-mono-num text-stone-500 text-end whitespace-nowrap">
                        {formatDateTime(entry.createdAt, locale)}
                      </td>
                    </tr>
                  );
                })}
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

      {/* DEDICATED TAB: Walking Delivery Settings (platform_settings/walking_delivery) */}
      {effectiveTab === 'walking_delivery' && !isProfileReviewOnly && (
        <section
          data-testid="admin-walking-delivery-panel"
          className="space-y-5"
        >
          {/* Master Toggle Card */}
          <div className="bg-white border border-stone-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-bold text-[#14171A]">
                  {isAr
                    ? 'إعدادات شراء وتوصيل الطلبات سيراً على الأقدام (توصيل المشي)'
                    : 'Walking Delivery Settings'}
                </h2>
                <span
                  data-testid="wd-master-status-badge"
                  className={`inline-flex items-center px-2.5 py-0.5 text-xs font-semibold rounded-md ${
                    wdEnabled
                      ? 'bg-emerald-50 text-[#15803D] border border-emerald-200'
                      : 'bg-amber-50 text-[#B45309] border border-amber-200'
                  }`}
                >
                  {wdEnabled
                    ? isAr
                      ? 'الخدمة مفعلة'
                      : 'Enabled'
                    : isAr
                    ? 'الخدمة متوقفة مؤقتاً'
                    : 'Paused'}
                </span>
              </div>
              <p className="text-xs text-stone-500 leading-relaxed max-w-2xl">
                {isAr
                  ? 'قسم مستقل لإدارة جميع قواعد توصيل المشي (النطاق الجغرافي، رسوم المطابقة المستقلة، خيارات الأجر السريعة، والانتهاء التلقائي). عند إيقاف الخدمة تختفي الفئة من إنشاء الطلبات الجديدة وتسجيل المندوبين الجدد مع الاحتفاظ بكافة الإعدادات واستمرار الطلبات والمطابقات القائمة بشكل طبيعي.'
                  : 'Dedicated panel for all Walking Delivery controls (radius cap, independent match fee, quick fee chips, and auto-expiry). Disabling hides the category from new job creation and new provider registration while preserving settings and letting existing active/matched jobs continue normally.'}
              </p>
            </div>
            <label className="inline-flex items-center gap-2.5 cursor-pointer shrink-0 bg-stone-50 border border-stone-200 rounded-lg px-3.5 py-2.5">
              <input
                type="checkbox"
                data-testid="wd-enabled-toggle"
                checked={wdEnabled}
                onChange={(e) => setWdEnabled(e.target.checked)}
                className="w-4 h-4 accent-[#0F766E]"
              />
              <span className="text-xs font-bold text-[#14171A]">
                {wdEnabled
                  ? isAr
                    ? 'تفعيل خدمة توصيل المشي'
                    : 'Walking Delivery Active'
                  : isAr
                  ? 'الخدمة متوقفة'
                  : 'Walking Delivery Paused'}
              </span>
            </label>
          </div>

          {/* Numeric Parameters & Quick Fee Chips */}
          <div className="bg-white border border-stone-200 rounded-xl p-5 space-y-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div>
                <label
                  htmlFor="wd-max-radius-input"
                  className="block text-xs font-semibold text-stone-700 mb-1.5"
                >
                  {isAr ? 'أقصى نطاق للمشي (بالمتر)' : 'Max Walking Radius (meters)'}
                </label>
                <input
                  id="wd-max-radius-input"
                  data-testid="wd-max-radius-input"
                  type="number"
                  min={WALKING_DELIVERY_LIMITS.minRadiusMeters}
                  max={WALKING_DELIVERY_LIMITS.maxRadiusMeters}
                  step={50}
                  value={wdMaxRadius}
                  onChange={(e) => setWdMaxRadius(e.target.value)}
                  className="w-full min-h-[38px] px-3 py-1.5 text-sm font-mono-num border border-stone-300 rounded-lg"
                />
                <p className="text-[11px] text-stone-400 mt-1">
                  {isAr ? 'الافتراضي 1500 متر (300 - 5000 م)' : 'Default 1500 m (300 - 5000 m)'}
                </p>
              </div>

              <div>
                <label
                  htmlFor="wd-match-fee-input"
                  className="block text-xs font-semibold text-stone-700 mb-1.5"
                >
                  {isAr ? 'رسوم المطابقة المستقلة (ج.م)' : 'Independent Match Fee (EGP)'}
                </label>
                <input
                  id="wd-match-fee-input"
                  data-testid="wd-match-fee-input"
                  type="number"
                  min={WALKING_DELIVERY_LIMITS.minMatchFeeEgp}
                  max={WALKING_DELIVERY_LIMITS.maxMatchFeeEgp}
                  step={1}
                  value={wdMatchFee}
                  onChange={(e) => setWdMatchFee(e.target.value)}
                  className="w-full min-h-[38px] px-3 py-1.5 text-sm font-mono-num border border-stone-300 rounded-lg"
                />
                <p className="text-[11px] text-stone-400 mt-1">
                  {isAr
                    ? 'تُطبق على العميل والمندوب لتوصيل المشي فقط'
                    : 'Applies to customer & courier for Walking Delivery only'}
                </p>
              </div>

              <div>
                <label
                  htmlFor="wd-min-fee-input"
                  className="block text-xs font-semibold text-stone-700 mb-1.5"
                >
                  {isAr ? 'الحد الأدنى لأجر التوصيل (ج.م)' : 'Min Suggested Delivery Fee (EGP)'}
                </label>
                <input
                  id="wd-min-fee-input"
                  data-testid="wd-min-fee-input"
                  type="number"
                  min={WALKING_DELIVERY_LIMITS.minDeliveryFeeFloorEgp}
                  max={WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp}
                  step={1}
                  value={wdMinDeliveryFee}
                  onChange={(e) => setWdMinDeliveryFee(e.target.value)}
                  className="w-full min-h-[38px] px-3 py-1.5 text-sm font-mono-num border border-stone-300 rounded-lg"
                />
                <p className="text-[11px] text-stone-400 mt-1">
                  {isAr ? 'الافتراضي 10 ج.م' : 'Default 10 EGP'}
                </p>
              </div>

              <div>
                <label
                  htmlFor="wd-auto-expire-input"
                  className="block text-xs font-semibold text-stone-700 mb-1.5"
                >
                  {isAr ? 'مدة الانتهاء التلقائي (دقيقة)' : 'Auto-Expire Window (minutes)'}
                </label>
                <input
                  id="wd-auto-expire-input"
                  data-testid="wd-auto-expire-input"
                  type="number"
                  min={WALKING_DELIVERY_LIMITS.minAutoExpireMinutes}
                  max={WALKING_DELIVERY_LIMITS.maxAutoExpireMinutes}
                  step={5}
                  value={wdAutoExpireMinutes}
                  onChange={(e) => setWdAutoExpireMinutes(e.target.value)}
                  className="w-full min-h-[38px] px-3 py-1.5 text-sm font-mono-num border border-stone-300 rounded-lg"
                />
                <p className="text-[11px] text-stone-400 mt-1">
                  {isAr ? 'الافتراضي 45 دقيقة (5 - 240 د)' : 'Default 45 min (5 - 240 min)'}
                </p>
              </div>
            </div>

            {/* Quick Suggested Delivery Fee Options Editor */}
            <div className="pt-4 border-t border-stone-100 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-bold text-[#14171A]">
                    {isAr
                      ? 'أزرار أجر التوصيل السريعة المقترحة للعميل (ج.م)'
                      : 'Customer Quick-Select Suggested Delivery Fee Chips (EGP)'}
                  </p>
                  <p className="text-[11px] text-stone-500 mt-0.5">
                    {isAr
                      ? 'يمكنك إضافة أو إزالة القيم السريعة التي تظهر للعميل عند إنشاء طلب توصيل مشي (بحد أقصى 8 خيارات).'
                      : 'Add or remove quick-select fee chips shown to customers on Walking Delivery requests (up to 8 options).'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setWdQuickFees([...DEFAULT_WALKING_DELIVERY_SETTINGS.quickFeeOptions])}
                  className="min-h-[32px] px-2.5 py-1 text-xs font-semibold text-stone-600 bg-stone-50 hover:bg-stone-100 border border-stone-200 rounded-lg"
                >
                  {isAr ? 'استعادة الافتراضي' : 'Reset Chips'}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {wdQuickFees.map((chip) => (
                  <span
                    key={chip}
                    data-testid={`wd-admin-chip-${chip}`}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-teal-50 border border-teal-200 text-[#0F766E] rounded-lg text-xs font-bold font-mono-num"
                  >
                    <span>
                      {chip} {isAr ? 'ج.م' : 'EGP'}
                    </span>
                    {wdQuickFees.length > 1 && (
                      <button
                        type="button"
                        aria-label={isAr ? `إزالة ${chip}` : `Remove ${chip}`}
                        onClick={() => setWdQuickFees((prev) => prev.filter((v) => v !== chip))}
                        className="text-teal-700 hover:text-rose-700 font-bold ms-0.5"
                      >
                        ×
                      </button>
                    )}
                  </span>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="number"
                  data-testid="wd-new-chip-input"
                  min={1}
                  max={WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp}
                  step={1}
                  value={wdNewChipInput}
                  onChange={(e) => setWdNewChipInput(e.target.value)}
                  placeholder={isAr ? 'إضافة قيمة جديدة (مثلاً 35)' : 'Add new chip (e.g. 35)'}
                  className="w-52 min-h-[36px] px-3 py-1.5 text-xs font-mono-num border border-stone-300 rounded-lg"
                />
                <button
                  type="button"
                  data-testid="wd-add-chip-btn"
                  disabled={wdQuickFees.length >= WALKING_DELIVERY_LIMITS.maxQuickFeeOptions}
                  onClick={() => {
                    const parsed = Math.round(Number(wdNewChipInput));
                    if (!Number.isFinite(parsed) || parsed < 1 || parsed > WALKING_DELIVERY_LIMITS.maxDeliveryFeeEgp) {
                      return;
                    }
                    setWdQuickFees((prev) =>
                      Array.from(new Set([...prev, parsed])).sort((a, b) => a - b)
                    );
                    setWdNewChipInput('');
                  }}
                  className="min-h-[36px] px-3.5 py-1.5 text-xs font-semibold text-[#0F766E] bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg disabled:opacity-40"
                >
                  {isAr ? 'إضافة خيار' : 'Add Option'}
                </button>
              </div>
            </div>

            {wdError && (
              <p
                role="alert"
                data-testid="wd-settings-error"
                className="text-xs font-medium text-[#B91C1C] bg-red-50 border border-red-200 rounded-lg px-3 py-2"
              >
                {wdError}
              </p>
            )}

            <div className="pt-3 border-t border-stone-100 flex flex-wrap items-center justify-between gap-3">
              <p className="text-[11px] text-stone-400 font-mono-num">
                {activeWalkingSettings.updatedAt
                  ? `${isAr ? 'آخر تحديث:' : 'Last updated:'} ${formatDateTime(
                      activeWalkingSettings.updatedAt,
                      locale
                    )}`
                  : isAr
                  ? 'الإعدادات الافتراضية المبدئية'
                  : 'Initial default settings'}
              </p>
              <button
                type="button"
                data-testid="wd-save-settings-btn"
                disabled={wdSaving || !onUpdateWalkingDeliverySettings}
                onClick={async () => {
                  if (!onUpdateWalkingDeliverySettings || wdSaving) return;
                  setWdError(null);
                  if (
                    wdMaxRadius.trim() === '' ||
                    wdMatchFee.trim() === '' ||
                    wdMinDeliveryFee.trim() === '' ||
                    wdAutoExpireMinutes.trim() === ''
                  ) {
                    setWdError(
                      isAr
                        ? 'يرجى تعبئة جميع الحقول الرقمية بقيم صالحة قبل الحفظ.'
                        : 'Please fill in all numeric fields with valid values before saving.'
                    );
                    return;
                  }
                  const candidate = {
                    enabled: wdEnabled,
                    maxRadiusMeters: Number(wdMaxRadius.trim()),
                    matchFee: Number(wdMatchFee.trim()),
                    quickFeeOptions: wdQuickFees,
                    minDeliveryFee: Number(wdMinDeliveryFee.trim()),
                    autoExpireMinutes: Number(wdAutoExpireMinutes.trim()),
                  };
                  const validation = validateWalkingDeliverySettingsPatch(
                    activeWalkingSettings,
                    candidate
                  );
                  if (!validation.ok) {
                    setWdError(isAr ? validation.messageAr : validation.messageEn);
                    return;
                  }
                  setWdSaving(true);
                  try {
                    const ok = await onUpdateWalkingDeliverySettings(candidate);
                    if (ok !== false && isFullCloudAdmin) {
                      await refreshCloudAdminData('walking_delivery');
                    }
                  } finally {
                    setWdSaving(false);
                  }
                }}
                className="min-h-[40px] px-5 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-50"
              >
                {wdSaving
                  ? isAr
                    ? 'جارٍ الحفظ...'
                    : 'Saving...'
                  : isAr
                  ? 'حفظ إعدادات توصيل المشي'
                  : 'Save Walking Delivery Settings'}
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Confirmation Dialog for Dangerous Admin Actions */}
      <ConfirmDialog
        open={pendingConfirm !== null}
        locale={locale}
        tone="danger"
        title={
          pendingConfirm?.kind === 'KYC_DANGER'
            ? pendingConfirm.action === 'REJECT'
              ? isAr
                ? 'تأكيد رفض التوثيق'
                : 'Confirm KYC Rejection'
              : isAr
              ? 'تأكيد تعليق التوثيق'
              : 'Confirm KYC Suspension'
            : pendingConfirm?.kind === 'RESET_FEE_EXCEPTIONS'
            ? isAr
              ? 'تأكيد تصفير كل الاستثناءات'
              : 'Confirm Reset All Fee Exceptions'
            : pendingConfirm?.kind === 'DELETE_CATEGORY'
            ? isAr
              ? 'تأكيد حذف التخصص'
              : 'Confirm Category Deletion'
            : isAr
            ? 'تأكيد تعليق الحساب'
            : 'Confirm Account Suspension'
        }
        description={
          pendingConfirm?.kind === 'KYC_DANGER'
            ? isAr
              ? 'سيتم إيقاف توفر مقدم الخدمة فوراً وإبلاغه بسبب القرار وتسجيله في سجل التدقيق.'
              : 'This will immediately disable provider availability, notify them of the reason, and record an audit entry.'
            : pendingConfirm?.kind === 'RESET_FEE_EXCEPTIONS'
            ? isAr
              ? 'سيتم حذف جميع استثناءات التسعير المخصصة وإرجاع كل التخصصات للأسعار الافتراضية العامة للطلبات الجديدة.'
              : 'This removes all custom category pricing exceptions and restores global default pricing for future jobs.'
            : pendingConfirm?.kind === 'DELETE_CATEGORY'
            ? isAr
              ? 'سيتم فحص جميع السجلات المرتبطة بهذه الفئة. إذا لم توجد أي ارتباطات سيتم حذفها نهائياً، وإلا سيُعرض عليك تعطيلها بأمان.'
              : 'All database references will be checked. Unreferenced categories are permanently deleted; referenced categories can be deactivated safely.'
            : isAr
            ? 'سيدخل هذا الحساب في وضع القراءة فقط (يُمنع النشر، الشحن، القبول، والمراسلة) مع إظهار سبب التعليق للمستخدم.'
            : 'This account will enter read-only mode (no publishing, top-ups, job acceptance, or messaging) with the reason shown to the user.'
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
            : pendingConfirm?.kind === 'DELETE_CATEGORY'
            ? [`${isAr ? 'التخصص:' : 'Category:'} ${pendingConfirm.categoryName}`]
            : undefined
        }
        confirmLabel={
          confirmActionBusy
            ? isAr
              ? 'جارٍ التنفيذ...'
              : 'Processing...'
            : isAr
            ? 'تأكيد التنفيذ'
            : 'Confirm Action'
        }
        busy={confirmActionBusy}
        onCancel={() => {
          if (!confirmActionBusy) setPendingConfirm(null);
        }}
        onConfirm={() => void executeConfirmedAction()}
      />

      {/* Category Reference Conflict Modal (409 CATEGORY_HAS_REFERENCES) */}
      {catConflictModal && (
        <div
          role="dialog"
          aria-modal="true"
          data-testid="category-reference-conflict-modal"
          className="fixed inset-0 z-50 bg-stone-900/50 backdrop-blur-[1px] flex items-center justify-center p-4 overscroll-contain"
        >
          <div className="bg-white border border-stone-200 rounded-xl shadow-xl max-w-md w-full max-h-[90dvh] overflow-y-auto overscroll-contain p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-bold text-[#14171A]">
                  {isAr ? 'تعذر الحذف النهائي — الفئة مرتبطة بسجلات' : 'Cannot Permanently Delete — Category Has References'}
                </h3>
                <p className="text-xs text-stone-600 mt-1">
                  {catConflictModal.message ||
                    (isAr
                      ? `الفئة «${catConflictModal.category.nameAr}» مرتبطة بسجلات حالية في المنصة. للحفاظ على البيانات والتقارير، يمكنك تعطيلها بدلاً من الحذف.`
                      : `Category "${catConflictModal.category.nameEn}" is referenced by existing records. You can safely deactivate it instead.`)}
                </p>
              </div>
              <button
                type="button"
                aria-label={isAr ? 'إغلاق' : 'Close'}
                onClick={() => setCatConflictModal(null)}
                className="p-1 text-stone-500 hover:text-stone-800 rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2 p-3 rounded-lg bg-stone-50 border border-stone-200 text-xs">
              <div>
                <span className="text-stone-500">{isAr ? 'مقدمو خدمة (رئيسي):' : 'Primary Providers:'}</span>{' '}
                <strong className="font-mono-num">{catConflictModal.references.providersPrimary}</strong>
              </div>
              <div>
                <span className="text-stone-500">{isAr ? 'مقدمو خدمة (ثانوي):' : 'Secondary Providers:'}</span>{' '}
                <strong className="font-mono-num">{catConflictModal.references.providersSecondary}</strong>
              </div>
              <div>
                <span className="text-stone-500">{isAr ? 'خدمات مسجلة:' : 'Services:'}</span>{' '}
                <strong className="font-mono-num">{catConflictModal.references.services}</strong>
              </div>
              <div>
                <span className="text-stone-500">{isAr ? 'طلبات عملاء:' : 'Jobs:'}</span>{' '}
                <strong className="font-mono-num">{catConflictModal.references.jobs}</strong>
              </div>
              <div>
                <span className="text-stone-500">{isAr ? 'مطابقات:' : 'Matches:'}</span>{' '}
                <strong className="font-mono-num">{catConflictModal.references.matches}</strong>
              </div>
              <div>
                <span className="text-stone-500">{isAr ? 'قواعد رسوم:' : 'Fee Rules:'}</span>{' '}
                <strong className="font-mono-num">{catConflictModal.references.feeConfigs}</strong>
              </div>
              <div>
                <span className="text-stone-500">{isAr ? 'طلبات تعديل:' : 'Category Requests:'}</span>{' '}
                <strong className="font-mono-num">{catConflictModal.references.categoryRequests}</strong>
              </div>
              <div>
                <span className="text-stone-500">{isAr ? 'فئات فرعية:' : 'Child Categories:'}</span>{' '}
                <strong className="font-mono-num">{catConflictModal.references.childCategories}</strong>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-stone-100">
              <button
                type="button"
                onClick={() => setCatConflictModal(null)}
                className="min-h-[36px] px-3.5 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
              >
                {isAr ? 'إلغاء' : 'Cancel'}
              </button>
              {onDeleteOrDeactivateCategory && (
                <button
                  type="button"
                  data-testid="confirm-deactivate-category-btn"
                  disabled={catCrudBusy}
                  onClick={async () => {
                    setCatCrudBusy(true);
                    try {
                      await onDeleteOrDeactivateCategory({
                        categoryId: catConflictModal.category.id,
                        mode: 'deactivate',
                      });
                      setCatConflictModal(null);
                      if (isFullCloudAdmin) await refreshCloudAdminData('fees');
                    } finally {
                      setCatCrudBusy(false);
                    }
                  }}
                  className="min-h-[36px] px-4 py-1.5 text-xs font-semibold text-white bg-[#B45309] hover:bg-amber-800 rounded-lg whitespace-nowrap"
                >
                  {isAr ? 'أرشفة وإخفاء الفئة بدلاً من الحذف' : 'Archive Instead'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
