import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Crosshair,
  Loader2,
  MessageSquare,
  PlusCircle,
  Search,
  ShieldAlert,
  ShoppingBag,
  Trash2,
  Wallet,
  Wrench,
  XCircle,
} from 'lucide-react';
import {
  computeWalletSummary,
  findEligibleProvidersForJob,
} from '../domain/eligibility';
import {
  filterActiveCategoriesForSelection,
  resolveDefaultJobActivityForCategory,
} from '../domain/categories';
import {
  createJobCommercialSnapshot,
  getEarmarkedPromotionCreditIds,
  selectBestPromotionCredit,
} from '../domain/fees';
import { buildGeoSpatialProviderIndex } from '../domain/geohash';
import { isMatchChatExpired } from '../domain/chatLifecycle';
import {
  DEFAULT_WALKING_DELIVERY_SETTINGS,
  PURCHASE_CASH_TIERS,
  WALKING_DELIVERY_COPY,
  formatPurchaseCashTier,
  isWalkingDeliveryCategory,
  validateWalkingDeliveryJobFields,
} from '../domain/walkingDelivery';
import { requestOneTimeLiveGps } from '../lib/liveLocation';
import type {
  CustomerProfile,
  JobActivityType,
  JobStatus,
  Locale,
  MarketplaceState,
  MatchRecord,
  PurchaseCashTier,
} from '../domain/types';
import {
  formatDateTime,
  formatEgp,
  formatRemainingMinutes,
  labelActivityType,
  labelFeeScope,
  labelJobStatus,
  labelReservationStatus,
  statusColorClass,
} from '../i18n/translations';
import { ConfirmDialog } from './ConfirmDialog';
import { WalletPanel } from './WalletPanel';
import { AccountDeletionPanel } from './AccountDeletionPanel';
import { ComplaintsSupportPanel } from './ComplaintsSupportPanel';
import { TradeGuidanceCard } from './TradeGuidanceCard';
import { PlatformExplainerCard, type LegalRoute } from './LegalPagesView';
import type {
  ComplaintCategory,
  ComplaintRecord,
  ComplaintUserRoleContext,
} from '../domain/types';
import {
  computeNextAddressDetailsOnSync,
  settleBooleanMutation,
  shouldClearBusyToken,
} from '../lib/batch3AsyncHelpers';

export type CustomerTab = 'request' | 'jobs' | 'wallet' | 'account' | 'support';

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
    deliveryFeeEgp?: number | null;
    purchaseCashTier?: PurchaseCashTier | null;
    publishImmediately: boolean;
  }) => Promise<boolean> | boolean | void;
  onPublishDraft: (jobId: string) => Promise<boolean>;
  onCancelOpenJob: (jobId: string) => void;
  onDeleteDraftJob: (jobId: string) => void;
  signedInUid?: string | null;
  signedInEmail?: string | null;
  signedInDisplayName?: string | null;
  signedInEmailVerified?: boolean;
  cloudWalletBalance?: {
    bookBalance: number;
    reservedBalance: number;
    availableBalance: number;
  } | null;
  onSwitchToSignedInCustomer?: () => void;
  onRefreshCloudState?: () => Promise<void> | void;
  onSignOut?: () => Promise<void> | void;
  onSignInRequested?: () => Promise<void> | void;
  onSaveContactProfile?: (payload: {
    displayName: string;
    phone: string;
    regionId?: string;
    defaultAddress?: string | null;
  }) => Promise<boolean> | boolean | void;
  onTopUp: (amountEgp: number, idempotencyKey: string) => void;
  onOpenMatch: (match: MatchRecord) => void;
  complaints?: ComplaintRecord[];
  onSubmitComplaint?: (payload: {
    category: ComplaintCategory;
    relatedJobId: string | null;
    subject: string;
    message: string;
    userRoleContext: ComplaintUserRoleContext;
  }) => Promise<{ ok: boolean; errorMessage?: string }>;
  onNavigateLegal?: (route: LegalRoute) => void;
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
  onCancelOpenJob,
  onDeleteDraftJob,
  signedInUid,
  signedInEmail,
  signedInDisplayName,
  signedInEmailVerified,
  cloudWalletBalance,
  onSwitchToSignedInCustomer,
  onRefreshCloudState,
  onSignOut,
  onSignInRequested,
  onSaveContactProfile,
  onTopUp,
  onOpenMatch,
  complaints = [],
  onSubmitComplaint,
  onNavigateLegal,
}) => {
  const isAr = locale === 'ar';
  const isViewingSignedInCustomer = Boolean(signedInUid && customer.id === signedInUid);
  const walkingSettings = state.walkingDeliverySettings ?? DEFAULT_WALKING_DELIVERY_SETTINGS;
  const activeCategories = useMemo(
    () =>
      filterActiveCategoriesForSelection(state.categories).filter(
        (cat) => walkingSettings.enabled || !isWalkingDeliveryCategory(cat.id)
      ),
    [state.categories, walkingSettings.enabled]
  );

  const [craftId, setCraftId] = useState<string>(activeCategories[0]?.id ?? 'cat_plumbing');
  const [activityType, setActivityType] = useState<JobActivityType>('SERVICES');
  const [regionId, setRegionId] = useState<string>(customer.regionId || 'reg_maadi');
  const [contactName, setContactName] = useState<string>(
    isAr ? customer.fullNameAr : customer.fullNameEn
  );
  const [contactPhone, setContactPhone] = useState<string>(customer.phone || '');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [addressDetails, setAddressDetails] = useState(customer.defaultAddress ?? '');
  const [budgetText, setBudgetText] = useState('');
  const [deliveryFeeEgp, setDeliveryFeeEgp] = useState<number | null>(
    walkingSettings.quickFeeOptions[1] ?? walkingSettings.quickFeeOptions[0] ?? 20
  );
  const [customDeliveryFeeMode, setCustomDeliveryFeeMode] = useState(false);
  const [customDeliveryFeeInput, setCustomDeliveryFeeInput] = useState('');
  const [purchaseCashTier, setPurchaseCashTier] = useState<PurchaseCashTier | null>(null);
  const [gpsCoords, setGpsCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [gpsStatus, setGpsStatus] = useState<
    'idle' | 'loading' | 'success' | 'denied' | 'unsupported' | 'error'
  >('idle');
  const [gpsNoticeMessage, setGpsNoticeMessage] = useState<string | null>(null);
  const walkingGpsAutoRequestedRef = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [publishingDraftId, setPublishingDraftId] = useState<string | null>(null);
  const publishDraftTokenRef = useRef(0);
  const [isSavingContact, setIsSavingContact] = useState(false);
  const [contactNotice, setContactNotice] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'ALL' | JobStatus>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [jobsPageSize, setJobsPageSize] = useState(25);
  const [formError, setFormError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<
    | { type: 'cancel'; jobId: string; title: string; reservedAmountEgp: number }
    | { type: 'delete'; jobId: string; title: string }
    | null
  >(null);
  const lastCustomerIdRef = useRef<string>(customer.id);
  const contactDirtyRef = useRef<boolean>(false);

  const categoryMap = useMemo(
    () => new Map(state.categories.map((c) => [c.id, c])),
    [state.categories]
  );
  const regionMap = useMemo(
    () => new Map(state.regions.map((r) => [r.id, r])),
    [state.regions]
  );
  const providerMap = useMemo(
    () => new Map(state.providers.map((p) => [p.id, p])),
    [state.providers]
  );
  const matchByJobId = useMemo(
    () => new Map(state.matches.map((m) => [m.jobId, m])),
    [state.matches]
  );
  const reservationByJobId = useMemo(
    () => new Map(state.reservations.map((r) => [r.jobId, r])),
    [state.reservations]
  );

  // Sync suggested delivery fee chips when admin updates quickFeeOptions / minDeliveryFee
  const quickFeeOptionsKey = walkingSettings.quickFeeOptions.join(',');
  useEffect(() => {
    if (customDeliveryFeeMode) return;
    const opts = walkingSettings.quickFeeOptions;
    setDeliveryFeeEgp((prev) => {
      if (prev !== null && prev >= walkingSettings.minDeliveryFee && opts.includes(prev)) {
        return prev;
      }
      return opts[1] ?? opts[0] ?? walkingSettings.minDeliveryFee;
    });
  }, [
    customDeliveryFeeMode,
    quickFeeOptionsKey,
    walkingSettings.minDeliveryFee,
    walkingSettings.quickFeeOptions,
  ]);

  // Sync customer profile auto-fill when switching persona OR when cloud hydration fills empty fields cleanly
  useEffect(() => {
    const switchedCustomer = lastCustomerIdRef.current !== customer.id;
    if (switchedCustomer) {
      lastCustomerIdRef.current = customer.id;
      contactDirtyRef.current = false;
      setRegionId(customer.regionId || state.regions[0]?.id || 'reg_maadi');
      setContactName(isAr ? customer.fullNameAr : customer.fullNameEn);
      setContactPhone(customer.phone || '');
      setAddressDetails(
        computeNextAddressDetailsOnSync({
          currentAddress: '',
          defaultAddress: customer.defaultAddress,
          isDirty: false,
          switchedCustomer: true,
        })
      );
      setGpsCoords(null);
      setGpsStatus('idle');
      setJobsPageSize(25);
      setFormError(null);
      setContactNotice(null);
      return;
    }
    if (!contactDirtyRef.current) {
      setContactName(isAr ? customer.fullNameAr : customer.fullNameEn);
      setContactPhone(customer.phone || '');
      setAddressDetails((prev) =>
        computeNextAddressDetailsOnSync({
          currentAddress: prev,
          defaultAddress: customer.defaultAddress,
          isDirty: contactDirtyRef.current,
          switchedCustomer: false,
        })
      );
    }
  }, [
    customer.id,
    customer.regionId,
    customer.fullNameAr,
    customer.fullNameEn,
    customer.phone,
    customer.defaultAddress,
    state.regions,
    isAr,
  ]);

  // Keep selected category pointed at an active category for new requests
  useEffect(() => {
    if (activeCategories.length > 0 && !activeCategories.some((c) => c.id === craftId)) {
      setCraftId(activeCategories[0].id);
    }
  }, [activeCategories, craftId]);

  const selectedCategory =
    activeCategories.find((c) => c.id === craftId) ??
    categoryMap.get(craftId) ??
    activeCategories[0];
  const selectedRegion = regionMap.get(regionId) ?? state.regions[0];

  const effectiveActivity: JobActivityType =
    selectedCategory && selectedCategory.activityApplicability !== 'BOTH'
      ? resolveDefaultJobActivityForCategory(selectedCategory.activityApplicability)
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

  const effectiveWallet = useMemo(() => {
    if (isViewingSignedInCustomer && cloudWalletBalance) {
      return {
        ...wallet,
        availableBalanceEgp: cloudWalletBalance.availableBalance,
        reservedBalanceEgp: cloudWalletBalance.reservedBalance,
        bookBalanceEgp: cloudWalletBalance.bookBalance,
      };
    }
    return wallet;
  }, [wallet, isViewingSignedInCustomer, cloudWalletBalance]);

  const isWalkingJob = isWalkingDeliveryCategory(selectedCategory?.id);

  const previewSnapshot = useMemo(() => {
    if (!selectedCategory) return null;
    const parent = selectedCategory.parentId
      ? categoryMap.get(selectedCategory.parentId) ?? null
      : null;
    return createJobCommercialSnapshot({
      jobId: 'preview',
      category: selectedCategory,
      parentCategory: parent,
      activityType: effectiveActivity,
      feeConfigs: state.feeConfigs,
      settings: state.settings,
      walkingDeliverySettings: walkingSettings,
      nowIso,
    });
  }, [
    selectedCategory,
    effectiveActivity,
    categoryMap,
    state.feeConfigs,
    state.settings,
    walkingSettings,
    nowIso,
  ]);

  const promoPreview = useMemo(() => {
    if (!previewSnapshot) return { credit: null, coverageEgp: 0, netDueEgp: 0 };
    const excludeCreditIds = getEarmarkedPromotionCreditIds(state.reservations, customer.id);
    return selectBestPromotionCredit({
      credits: state.promotionCredits,
      userId: customer.id,
      side: 'CUSTOMER',
      grossFeeEgp: previewSnapshot.customerGrossFeeEgp,
      nowIso,
      excludeCreditIds,
    });
  }, [previewSnapshot, state.promotionCredits, state.reservations, customer.id, nowIso]);

  const activeCustomerGifts = useMemo(() => {
    const earmarkedIds = getEarmarkedPromotionCreditIds(state.reservations, customer.id);
    return state.promotionCredits
      .filter((c) => {
        if (c.userId !== customer.id) return false;
        if (c.targetRole !== 'CUSTOMER') return false;
        if (c.status !== 'ACTIVE') return false;
        if (earmarkedIds.has(c.id)) return false;
        if (c.earmarkedJobId) return false;
        const startsAt = c.validFrom ? Date.parse(c.validFrom) : 0;
        const endsAt = Date.parse(c.expiresAt);
        return (!Number.isFinite(startsAt) || startsAt <= nowMs) && Number.isFinite(endsAt) && endsAt > nowMs;
      })
      .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
  }, [state.promotionCredits, state.reservations, customer.id, nowMs]);

  const soonestGiftDateLabel = useMemo(() => {
    const first = activeCustomerGifts[0];
    if (!first) return '';
    return new Date(first.expiresAt).toLocaleDateString(isAr ? 'ar-EG' : 'en-GB', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  }, [activeCustomerGifts, isAr]);

  const geoProviderIndex = useMemo(
    () => buildGeoSpatialProviderIndex(state.providers),
    [state.providers]
  );

  const eligibleProvidersPreview = useMemo(() => {
    if (!previewSnapshot || !selectedCategory || !selectedRegion) return [];
    return findEligibleProvidersForJob({
      job: {
        craftId: selectedCategory.id,
        activityType: effectiveActivity,
        regionId: selectedRegion.id,
        location: gpsCoords ?? selectedRegion.center,
      },
      providerGrossFeeEgp: previewSnapshot.providerGrossFeeEgp,
      providers: state.providers,
      ledgers: state.ledgers,
      reservations: state.reservations,
      promotionCredits: state.promotionCredits,
      broadcastFanoutLimit: state.settings.broadcastFanoutLimit,
      nowIso,
      geoProviderIndex,
      walkingDeliverySettings: walkingSettings,
    });
  }, [
    previewSnapshot,
    selectedCategory,
    selectedRegion,
    gpsCoords,
    effectiveActivity,
    state.providers,
    state.ledgers,
    state.reservations,
    state.promotionCredits,
    state.settings.broadcastFanoutLimit,
    nowIso,
    geoProviderIndex,
    walkingSettings,
  ]);

  const allMyJobs = useMemo(
    () => state.jobs.filter((j) => j.customerId === customer.id),
    [state.jobs, customer.id]
  );

  const myJobs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allMyJobs
      .filter((j) => (statusFilter === 'ALL' ? true : j.status === statusFilter))
      .filter((j) => {
        if (!q) return true;
        const cat = categoryMap.get(j.craftId);
        const reg = regionMap.get(j.regionId);
        return (
          j.title.toLowerCase().includes(q) ||
          j.description.toLowerCase().includes(q) ||
          (cat && (cat.nameAr.toLowerCase().includes(q) || cat.nameEn.toLowerCase().includes(q))) ||
          (reg && (reg.nameAr.toLowerCase().includes(q) || reg.nameEn.toLowerCase().includes(q)))
        );
      });
  }, [allMyJobs, statusFilter, searchQuery, categoryMap, regionMap]);

  const visibleMyJobs = useMemo(
    () => myJobs.slice(0, jobsPageSize),
    [myJobs, jobsPageSize]
  );

  const handleDetectGps = async () => {
    setGpsStatus('loading');
    setGpsNoticeMessage(null);
    const res = await requestOneTimeLiveGps();
    if (res.ok) {
      setGpsCoords(res.coords);
      setGpsStatus('success');
      setGpsNoticeMessage(null);
    } else {
      setGpsStatus(
        res.reason === 'denied'
          ? 'denied'
          : res.reason === 'unsupported'
          ? 'unsupported'
          : 'error'
      );
      setGpsNoticeMessage(isAr ? res.messageAr : res.messageEn);
    }
  };

  useEffect(() => {
    if (!isWalkingJob) {
      walkingGpsAutoRequestedRef.current = false;
      return;
    }
    if (!walkingGpsAutoRequestedRef.current && !gpsCoords && gpsStatus === 'idle') {
      walkingGpsAutoRequestedRef.current = true;
      void handleDetectGps();
    }
  }, [isWalkingJob, gpsCoords, gpsStatus]);

  const isValidContactPhone = (rawPhone: string): boolean => {
    const compact = rawPhone.trim().replace(/[\s\-().]/g, '');
    return /^(\+?20|0)?1[0125][0-9]{8}$/.test(compact) || /^\+?[0-9]{8,15}$/.test(compact);
  };

  const handleSaveContactDetails = async (): Promise<boolean> => {
    if (!onSaveContactProfile || isSavingContact) return true;
    const cleanName = contactName.trim();
    const cleanPhone = contactPhone.trim();
    if (cleanName.length < 2) {
      setFormError(
        isAr ? 'يجب كتابة الاسم (حرفين على الأقل).' : 'Please enter your name (at least 2 characters).'
      );
      return false;
    }
    if (!isValidContactPhone(cleanPhone)) {
      setFormError(
        isAr
          ? 'يرجى إدخال رقم موبايل صحيح (مثل 01012345678).'
          : 'Please enter a valid mobile phone number (e.g. 01012345678).'
      );
      return false;
    }
    setFormError(null);
    setContactNotice(null);
    setIsSavingContact(true);
    try {
      const ok = await onSaveContactProfile({
        displayName: cleanName,
        phone: cleanPhone,
        regionId,
        defaultAddress: addressDetails.trim() || null,
      });
      if (ok !== false) {
        contactDirtyRef.current = false;
        setContactNotice(isAr ? 'تم حفظ بيانات التواصل.' : 'Contact details saved.');
        return true;
      }
      return false;
    } finally {
      setIsSavingContact(false);
    }
  };

  const handleSubmit = async (publishImmediately: boolean) => {
    if (isSubmitting) return;
    setFormError(null);
    if (customer.accountStatus !== 'ACTIVE') {
      setFormError(
        isAr
          ? 'حسابك معلق حالياً ولا يمكن نشر طلبات جديدة.'
          : 'Your account is suspended and cannot publish new requests.'
      );
      return;
    }
    if (!selectedCategory || !selectedCategory.isActive) {
      setFormError(
        isAr
          ? 'يرجى اختيار تخصص متاح حالياً للطلب.'
          : 'Please select an active category for this request.'
      );
      return;
    }
    if (contactName.trim().length < 2 || !isValidContactPhone(contactPhone)) {
      setFormError(
        isAr
          ? 'يرجى إدخال الاسم ورقم موبايل صحيح ليظهر لمقدم الخدمة عند المطابقة.'
          : 'Please enter your name and a valid mobile phone number for post-match contact.'
      );
      return;
    }
    if (title.trim().length < 3 || description.trim().length < 5 || addressDetails.trim().length < 3) {
      setFormError(
        isAr
          ? 'من فضلك اكتب عنوان الطلب (3 حروف على الأقل) والوصف (5 حروف) والعنوان بالتفصيل.'
          : 'Please complete the request title (3+ chars), description (5+ chars), and address details.'
      );
      return;
    }
    let resolvedDeliveryFeeEgp: number | null = null;
    let resolvedPurchaseCashTier: PurchaseCashTier | null = null;
    if (isWalkingJob) {
      if (!walkingSettings.enabled) {
        setFormError(
          isAr
            ? 'خدمة توصيل المشي متوقفة مؤقتاً من الإدارة حالياً.'
            : 'Walking Delivery is temporarily disabled by platform administration.'
        );
        return;
      }
      const feeCandidate = customDeliveryFeeMode
        ? customDeliveryFeeInput.trim() === ''
          ? NaN
          : Number(customDeliveryFeeInput.trim())
        : deliveryFeeEgp;
      const walkingCheck = validateWalkingDeliveryJobFields({
        deliveryFeeEgp: feeCandidate,
        purchaseCashTier,
        settings: walkingSettings,
      });
      if (!walkingCheck.ok) {
        setFormError(isAr ? walkingCheck.messageAr : walkingCheck.messageEn);
        return;
      }
      if (!gpsCoords) {
        setFormError(
          isAr ? WALKING_DELIVERY_COPY.locationRequiredAr : WALKING_DELIVERY_COPY.locationRequiredEn
        );
        return;
      }
      resolvedDeliveryFeeEgp = walkingCheck.deliveryFeeEgp;
      resolvedPurchaseCashTier = walkingCheck.purchaseCashTier;
    }
    if (publishImmediately && effectiveWallet.availableBalanceEgp < promoPreview.netDueEgp) {
      setFormError(
        isAr
          ? 'الرصيد المتاح لا يكفي لحجز رسوم النشر. يمكنك حفظ الطلب كمسودة أو شحن المحفظة أولاً.'
          : 'Available balance is too low to reserve the publish fee. Save as draft or top up your wallet first.'
      );
      return;
    }
    const currentServerName = isAr ? customer.fullNameAr : customer.fullNameEn;
    const contactChanged =
      contactDirtyRef.current ||
      contactPhone.trim() !== (customer.phone || '').trim() ||
      contactName.trim() !== currentServerName.trim();
    if (contactChanged && onSaveContactProfile) {
      const saved = await handleSaveContactDetails();
      if (!saved) return;
    }
    const targetCoords = isWalkingJob ? gpsCoords! : gpsCoords ?? selectedRegion.center;
    setIsSubmitting(true);
    try {
      const ok = await onCreateJob({
        craftId: selectedCategory.id,
        activityType: effectiveActivity,
        regionId: selectedRegion.id,
        lat: targetCoords.lat,
        lng: targetCoords.lng,
        addressDetails: addressDetails.trim(),
        title: title.trim(),
        description: description.trim(),
        budgetText: isWalkingJob ? '' : budgetText.trim(),
        deliveryFeeEgp: resolvedDeliveryFeeEgp,
        purchaseCashTier: resolvedPurchaseCashTier,
        publishImmediately,
      });
      if (ok !== false) {
        contactDirtyRef.current = false;
        setTitle('');
        setDescription('');
        setAddressDetails(customer.defaultAddress ?? '');
        setBudgetText('');
        setPurchaseCashTier(null);
        setCustomDeliveryFeeMode(false);
        setCustomDeliveryFeeInput('');
        onTabChange('jobs');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handlePublishDraftClick = async (jobId: string) => {
    if (publishingDraftId) return;
    const token = ++publishDraftTokenRef.current;
    setPublishingDraftId(jobId);
    try {
      await settleBooleanMutation(() => onPublishDraft(jobId));
    } finally {
      if (shouldClearBusyToken(publishDraftTokenRef.current, token)) {
        setPublishingDraftId(null);
      }
    }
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

      {/* Customer Free-Match Gift Banner */}
      {!isSuspended && activeCustomerGifts.length > 0 && (
        <div
          role="status"
          data-testid="customer-gift-banner"
          className="bg-emerald-50/90 border border-emerald-200 rounded-xl px-4 py-3.5 flex flex-wrap items-center justify-between gap-3"
        >
          <p className="text-sm font-bold text-[#14532D]">
            {isAr
              ? activeCustomerGifts.length === 1
                ? `🎁 هدية لك! لديك طلب واحد مجانًا حتى ${soonestGiftDateLabel}.`
                : `🎁 هدية لك! لديك ${activeCustomerGifts.length} طلبات مجانًا حتى ${soonestGiftDateLabel}.`
              : activeCustomerGifts.length === 1
              ? `🎁 A gift for you! You have 1 free request until ${soonestGiftDateLabel}.`
              : `🎁 A gift for you! You have ${activeCustomerGifts.length} free requests until ${soonestGiftDateLabel}.`}
          </p>
          <span className="text-xs font-medium text-[#15803D]">
            {isAr
              ? 'يُطبّق تلقائياً عند نشر الطلب دون خصم من محفظتك النقدية'
              : 'Applied automatically at publish with 0 EGP deducted from your cash wallet'}
          </span>
        </div>
      )}

      {/* Workspace Section Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-200 pb-3">
        <div
          data-testid="customer-subnav"
          className="flex flex-nowrap sm:flex-wrap items-center gap-1 p-1.5 bg-stone-200/70 rounded-lg max-w-full overflow-x-auto"
        >
          <button
            type="button"
            onClick={() => onTabChange('request')}
            className={`shrink-0 min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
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
            className={`shrink-0 min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
              activeTab === 'jobs'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? 'طلباتي والمحادثات' : 'My Requests & Chats'} (
            <span className="font-mono-num">{allMyJobs.length}</span>)
          </button>
          <button
            type="button"
            onClick={() => onTabChange('wallet')}
            className={`shrink-0 min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
              activeTab === 'wallet'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? 'المحفظة التشغيلية' : 'Operational Wallet'}
          </button>
          <button
            type="button"
            data-testid="customer-tab-account"
            onClick={() => onTabChange('account')}
            className={`shrink-0 min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
              activeTab === 'account'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? 'إدارة وحذف الحساب' : 'Account & Deletion'}
          </button>
          <button
            type="button"
            data-testid="customer-tab-support"
            onClick={() => onTabChange('support')}
            className={`shrink-0 min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
              activeTab === 'support'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? 'الشكاوى والدعم' : 'Complaints & Support'}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs text-stone-600">
          <span>
            {isAr ? 'الرصيد المتاح' : 'Available'}:{' '}
            <strong className="font-mono-num text-[#14171A]">
              {formatEgp(effectiveWallet.availableBalanceEgp, locale)}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            {isAr ? 'المحجوز' : 'Reserved'}:{' '}
            <strong className="font-mono-num text-[#B45309]">
              {formatEgp(effectiveWallet.reservedBalanceEgp, locale)}
            </strong>
          </span>
          {activeCustomerGifts.length > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-[#15803D] font-semibold">
                {isAr
                  ? `${activeCustomerGifts.length} هدية طلب مجاني`
                  : `${activeCustomerGifts.length} free request gift`}
              </span>
            </>
          )}
        </div>
      </div>

      {/* TAB 1: New Job Request Card Builder */}
      {activeTab === 'request' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <section className="lg:col-span-7 bg-white border border-stone-200 rounded-xl p-5 sm:p-6 space-y-5">
            <div>
              <h2 className="text-lg font-bold text-[#14171A]">
                {isAr ? 'اطلب صنايعي أو قطعة غيار' : 'Create Job Request'}
              </h2>
              <p className="text-xs text-stone-500 mt-1">
                {isAr
                  ? 'اكتب تفاصيل اللي محتاجه وسعر المطابقة هيتثبت وقت النشر بدون أي مصاريف خفية.'
                  : 'Match fees and open-window duration are locked cleanly at publish time.'}
              </p>
            </div>

            <div className="space-y-4">
              <div>
                <label
                  htmlFor="job-category-select"
                  className="block text-xs font-semibold text-stone-700 mb-1.5"
                >
                  {isAr ? 'تخصص الخدمة أو المنتج' : 'Category'}
                </label>
                <select
                  id="job-category-select"
                  value={craftId}
                  onChange={(e) => setCraftId(e.target.value)}
                  disabled={isSuspended || activeCategories.length === 0}
                  className="w-full min-h-[40px] px-3 py-2 text-sm bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
                >
                  {activeCategories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {isAr ? cat.nameAr : cat.nameEn}
                      {cat.parentId ? (isAr ? ' (فرعي)' : ' (Sub)') : ''}
                    </option>
                  ))}
                </select>
                {selectedCategory && (
                  <div className="mt-2.5">
                    <TradeGuidanceCard
                      category={selectedCategory}
                      locale={locale}
                      testId="customer-job-trade-guidance"
                    />
                  </div>
                )}
              </div>

              {selectedCategory?.activityApplicability === 'BOTH' && (
                <div className="space-y-2" data-testid="customer-activity-cards">
                  <p className="text-xs font-semibold text-stone-700">
                    {isAr ? 'محتاج إيه بالضبط في الطلب ده؟' : 'What do you need?'}
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <button
                      type="button"
                      data-testid="activity-card-services"
                      aria-pressed={effectiveActivity === 'SERVICES'}
                      disabled={isSuspended}
                      onClick={() => setActivityType('SERVICES')}
                      className={`text-start p-3.5 rounded-xl border transition-colors flex items-start gap-3 disabled:opacity-50 ${
                        effectiveActivity === 'SERVICES'
                          ? 'border-[#0F766E] bg-teal-50/70 ring-1 ring-[#0F766E]'
                          : 'border-stone-200 bg-white hover:bg-stone-50'
                      }`}
                    >
                      <Wrench
                        className={`w-4 h-4 mt-0.5 shrink-0 ${
                          effectiveActivity === 'SERVICES' ? 'text-[#0F766E]' : 'text-stone-400'
                        }`}
                      />
                      <div className="space-y-0.5">
                        <p className="text-xs font-bold text-[#14171A]">
                          {isAr ? 'خدمة كاملة (معاينة وإصلاح)' : 'Full Service (Inspect & Repair)'}
                        </p>
                        <p className="text-[11px] text-stone-500 leading-snug">
                          {isAr
                            ? 'صنايعي أو فني للمعاينة والتنفيذ عندك في المكان'
                            : 'Technician visits on-site to inspect and complete the work'}
                        </p>
                      </div>
                    </button>

                    <button
                      type="button"
                      data-testid="activity-card-goods"
                      aria-pressed={effectiveActivity === 'PRODUCTS_AND_GOODS'}
                      disabled={isSuspended}
                      onClick={() => setActivityType('PRODUCTS_AND_GOODS')}
                      className={`text-start p-3.5 rounded-xl border transition-colors flex items-start gap-3 disabled:opacity-50 ${
                        effectiveActivity === 'PRODUCTS_AND_GOODS'
                          ? 'border-[#0F766E] bg-teal-50/70 ring-1 ring-[#0F766E]'
                          : 'border-stone-200 bg-white hover:bg-stone-50'
                      }`}
                    >
                      <ShoppingBag
                        className={`w-4 h-4 mt-0.5 shrink-0 ${
                          effectiveActivity === 'PRODUCTS_AND_GOODS'
                            ? 'text-[#0F766E]'
                            : 'text-stone-400'
                        }`}
                      />
                      <div className="space-y-0.5">
                        <p className="text-xs font-bold text-[#14171A]">
                          {isAr ? 'شراء فقط' : 'Purchase Only'}
                        </p>
                        <p className="text-[11px] text-stone-500 leading-snug">
                          {isAr
                            ? 'شراء قطع غيار أو خامات من محل أو بياع مباشر'
                            : 'Buy spare parts, tools, or supplies directly from a store'}
                        </p>
                      </div>
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="job-contact-name"
                    className="block text-xs font-semibold text-stone-700 mb-1.5"
                  >
                    {isAr ? 'الاسم (من حسابك)' : 'Your Name (Prefilled)'}
                  </label>
                  <input
                    id="job-contact-name"
                    data-testid="job-contact-name-input"
                    type="text"
                    value={contactName}
                    onChange={(e) => {
                      contactDirtyRef.current = true;
                      setContactNotice(null);
                      setContactName(e.target.value);
                    }}
                    disabled={isSuspended}
                    className="w-full min-h-[40px] px-3 py-2 text-sm bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
                  />
                </div>

                <div>
                  <label
                    htmlFor="job-contact-phone"
                    className="block text-xs font-semibold text-stone-700 mb-1.5"
                  >
                    {isAr ? 'رقم الموبايل (من حسابك)' : 'Mobile Phone (Prefilled)'}
                  </label>
                  <input
                    id="job-contact-phone"
                    data-testid="job-contact-phone-input"
                    type="tel"
                    dir="ltr"
                    value={contactPhone}
                    onChange={(e) => {
                      contactDirtyRef.current = true;
                      setContactNotice(null);
                      setContactPhone(e.target.value);
                    }}
                    disabled={isSuspended}
                    placeholder="01012345678"
                    className="w-full min-h-[40px] px-3 py-2 text-sm font-mono-num bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
                  />
                </div>
              </div>
              {onSaveContactProfile && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] text-stone-500">
                    {contactNotice ? (
                      <span className="text-[#15803D] font-semibold">{contactNotice}</span>
                    ) : isAr ? (
                      'يُستخدم هذا الرقم لإتمام التواصل بعد المطابقة.'
                    ) : (
                      'Used to coordinate after a provider accepts your job.'
                    )}
                  </span>
                  <button
                    type="button"
                    data-testid="save-contact-profile-btn"
                    disabled={isSuspended || isSavingContact}
                    onClick={() => void handleSaveContactDetails()}
                    className="min-h-[30px] px-2.5 py-1 text-[11px] font-semibold text-[#0F766E] bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg disabled:opacity-50"
                  >
                    {isSavingContact
                      ? isAr
                        ? 'جاري الحفظ...'
                        : 'Saving...'
                      : isAr
                        ? 'حفظ بيانات التواصل'
                        : 'Save Contact Info'}
                  </button>
                </div>
              )}
            </div>

            <div className={isWalkingJob ? 'space-y-4' : 'grid grid-cols-1 sm:grid-cols-2 gap-4'}>
              <div>
                <label
                  htmlFor="job-region-select"
                  className="block text-xs font-semibold text-stone-700 mb-1.5"
                >
                  {isAr ? 'المنطقة / الحي' : 'Area / Region'}
                </label>
                <select
                  id="job-region-select"
                  value={regionId}
                  onChange={(e) => setRegionId(e.target.value)}
                  disabled={isSuspended}
                  className="w-full min-h-[40px] px-3 py-2 text-sm bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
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

              {!isWalkingJob ? (
                <div>
                  <label
                    htmlFor="job-budget-input"
                    className="block text-xs font-semibold text-stone-700 mb-1.5"
                  >
                    {isAr ? 'الميزانية التقريبية (اختياري)' : 'Estimated Budget (Optional)'}
                  </label>
                  <input
                    id="job-budget-input"
                    type="text"
                    value={budgetText}
                    onChange={(e) => setBudgetText(e.target.value)}
                    disabled={isSuspended}
                    placeholder={isAr ? 'مثال: 400 - 600 ج.م' : 'e.g. 400 - 600 EGP'}
                    className="w-full min-h-[40px] px-3 py-2 text-sm bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
                  />
                </div>
              ) : (
                <div
                  data-testid="walking-delivery-fields-panel"
                  className="space-y-4 bg-stone-50 border border-stone-200 rounded-xl p-4"
                >
                  {/* Scope Notice: Purchase & Delivery Only */}
                  <div
                    data-testid="walking-delivery-scope-notice"
                    className="bg-teal-50/70 border border-teal-200 rounded-lg px-3 py-2 text-xs text-teal-950 leading-relaxed"
                  >
                    {isAr
                      ? WALKING_DELIVERY_COPY.scopeNoticeAr
                      : WALKING_DELIVERY_COPY.scopeNoticeEn}
                  </div>

                  {/* Field 1: Suggested Delivery Fee (Excluding Item Cost) */}
                  <div className="space-y-2">
                    <p className="text-xs font-bold text-[#14171A]">
                      {isAr
                        ? '1. أجر التوصيل المقترح (بخلاف ثمن الطلبات)'
                        : '1. Suggested Delivery Fee (Excluding Item Cost)'}{' '}
                      *
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {walkingSettings.quickFeeOptions.map((feeOpt) => {
                        const selected = !customDeliveryFeeMode && deliveryFeeEgp === feeOpt;
                        return (
                          <button
                            key={feeOpt}
                            type="button"
                            data-testid={`walking-fee-chip-${feeOpt}`}
                            aria-pressed={selected}
                            disabled={isSuspended}
                            onClick={() => {
                              setCustomDeliveryFeeMode(false);
                              setDeliveryFeeEgp(feeOpt);
                            }}
                            className={`min-h-[38px] px-3.5 py-1.5 text-xs font-bold font-mono-num rounded-lg border transition-colors ${
                              selected
                                ? 'bg-[#0F766E] text-white border-[#0F766E]'
                                : 'bg-white text-stone-700 border-stone-300 hover:bg-stone-100'
                            }`}
                          >
                            {feeOpt} {isAr ? 'ج.م' : 'EGP'}
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        data-testid="walking-fee-chip-custom"
                        aria-pressed={customDeliveryFeeMode}
                        disabled={isSuspended}
                        onClick={() => {
                          setCustomDeliveryFeeMode(true);
                          if (!customDeliveryFeeInput && deliveryFeeEgp) {
                            setCustomDeliveryFeeInput(String(deliveryFeeEgp));
                          }
                        }}
                        className={`min-h-[38px] px-3.5 py-1.5 text-xs font-semibold rounded-lg border transition-colors ${
                          customDeliveryFeeMode
                            ? 'bg-[#0F766E] text-white border-[#0F766E]'
                            : 'bg-white text-stone-700 border-stone-300 hover:bg-stone-100'
                        }`}
                      >
                        {isAr ? 'مبلغ آخر' : 'Other amount'}
                      </button>
                    </div>
                    {customDeliveryFeeMode && (
                      <div className="pt-1">
                        <label htmlFor="walking-custom-fee-input" className="sr-only">
                          {isAr ? 'أدخل أجر التوصيل بالجنيه' : 'Enter delivery fee in EGP'}
                        </label>
                        <input
                          id="walking-custom-fee-input"
                          data-testid="walking-custom-fee-input"
                          type="number"
                          min={walkingSettings.minDeliveryFee}
                          max={5000}
                          step={1}
                          disabled={isSuspended}
                          value={customDeliveryFeeInput}
                          onChange={(e) => setCustomDeliveryFeeInput(e.target.value)}
                          placeholder={
                            isAr
                              ? `الحد الأدنى ${walkingSettings.minDeliveryFee} ج.م`
                              : `Minimum ${walkingSettings.minDeliveryFee} EGP`
                          }
                          className="w-full sm:w-56 min-h-[38px] px-3 py-1.5 text-sm font-mono-num bg-white border border-stone-300 rounded-lg"
                        />
                      </div>
                    )}
                    <p className="text-[11px] text-stone-500">
                      {isAr
                        ? WALKING_DELIVERY_COPY.feeAdvisoryAr
                        : WALKING_DELIVERY_COPY.feeAdvisoryEn}
                    </p>
                  </div>

                  {/* Field 2: Approximate Cash Needed for Purchases */}
                  <div className="space-y-2 pt-3 border-t border-stone-200">
                    <p className="text-xs font-bold text-[#14171A]">
                      {isAr
                        ? '2. القيمة النقدية التقريبية المطلوبة لشراء الطلبات'
                        : '2. Approximate Cash Needed to Purchase Items'}{' '}
                      *
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      {PURCHASE_CASH_TIERS.map((tier) => {
                        const selected = purchaseCashTier === tier.id;
                        return (
                          <button
                            key={tier.id}
                            type="button"
                            data-testid={`walking-cash-tier-${tier.id}`}
                            aria-pressed={selected}
                            disabled={isSuspended}
                            onClick={() => setPurchaseCashTier(tier.id)}
                            className={`min-h-[40px] px-3 py-2 text-xs font-semibold rounded-lg border text-center transition-colors ${
                              selected
                                ? 'bg-teal-50 text-[#0F766E] border-[#0F766E] ring-1 ring-[#0F766E]/40'
                                : 'bg-white text-stone-700 border-stone-300 hover:bg-stone-100'
                            }`}
                          >
                            {isAr ? tier.labelAr : tier.labelEn}
                          </button>
                        );
                      })}
                    </div>
                    <p className="text-[11px] text-stone-500">
                      {isAr
                        ? WALKING_DELIVERY_COPY.cashOnDeliveryReminderAr
                        : WALKING_DELIVERY_COPY.cashOnDeliveryReminderEn}
                    </p>
                  </div>

                  {gpsNoticeMessage && (
                    <p
                      data-testid="customer-walking-gps-notice"
                      className="text-[11px] text-[#B45309] bg-amber-50 border border-amber-200 rounded-lg px-3 py-2"
                    >
                      {gpsNoticeMessage}
                    </p>
                  )}
                </div>
              )}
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
                className="w-full min-h-[40px] px-3 py-2 text-sm bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
              />
            </div>

            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="job-address-input"
                  className="block text-xs font-semibold text-stone-700"
                >
                  {isAr
                    ? 'العنوان بالتفصيل (يظهر للصنايعي فقط بعد الموافقة)'
                    : 'Address Details (Revealed after Match)'}
                </label>
                <button
                  type="button"
                  data-testid="customer-gps-detect-btn"
                  disabled={isSuspended || gpsStatus === 'loading'}
                  onClick={handleDetectGps}
                  className="min-h-[32px] px-3 py-1 text-xs font-semibold text-[#0F766E] bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg inline-flex items-center gap-1.5 disabled:opacity-50 whitespace-nowrap"
                >
                  {gpsStatus === 'loading' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : gpsStatus === 'success' ? (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  ) : (
                    <Crosshair className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {gpsStatus === 'loading'
                      ? isAr
                        ? 'جاري تحديد موقعك...'
                        : 'Detecting location...'
                      : isAr
                      ? 'تحديد موقعي الحالي تلقائياً (GPS)'
                      : 'Detect My Location Automatically (GPS)'}
                  </span>
                </button>
              </div>
              <input
                id="job-address-input"
                data-testid="job-address-input"
                type="text"
                value={addressDetails}
                onChange={(e) => {
                  contactDirtyRef.current = true;
                  setAddressDetails(e.target.value);
                }}
                disabled={isSuspended}
                placeholder={
                  isAr
                    ? 'رقم العمارة، اسم الشارع، الدور وأقرب علامة مميزة'
                    : 'Building no., street name, floor, nearest landmark'
                }
                className="w-full min-h-[40px] px-3 py-2 text-sm bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
              />
              {gpsStatus === 'success' && (
                <p className="text-[11px] font-medium text-[#15803D]" data-testid="customer-gps-status">
                  {isAr
                    ? 'تم تحديد موقعك بدقة عبر GPS وإرساله لإيجاد أقرب مقدمي الخدمة.'
                    : 'Current GPS location detected cleanly for nearby provider matching.'}
                </p>
              )}
              {gpsStatus === 'denied' && (
                <p className="text-[11px] text-[#B45309]" data-testid="customer-gps-status">
                  {isWalkingJob
                    ? isAr
                      ? 'تم رفض إذن الموقع — تفعيل GPS إلزامي لنشر طلب توصيل مشي. يرجى السماح بصلاحية الموقع ثم إعادة المحاولة.'
                      : 'Location permission was denied — live GPS is required for Walking Delivery requests. Please allow location access and retry.'
                    : isAr
                    ? 'تم رفض إذن الموقع — تقدر تختار المنطقة وتكتب العنوان يدوياً بدون مشكلة.'
                    : 'Location permission was denied — choose your region and enter the street address manually.'}
                </p>
              )}
              {gpsStatus === 'unsupported' && (
                <p className="text-[11px] text-stone-500" data-testid="customer-gps-status">
                  {isWalkingJob
                    ? isAr
                      ? 'المتصفح لا يدعم تحديد الموقع التلقائي (GPS) — يلزم استخدام متصفح يدعم GPS لنشر طلبات توصيل المشي.'
                      : 'Browser geolocation is not supported — a GPS-capable browser is required to publish Walking Delivery requests.'
                    : isAr
                    ? 'المتصفح لا يدعم تحديد الموقع التلقائي — اختار المنطقة واكتب العنوان يدوياً.'
                    : 'Browser geolocation is not supported — select your region and enter your address manually.'}
                </p>
              )}
              {gpsStatus === 'error' && (
                <p className="text-[11px] text-[#B45309]" data-testid="customer-gps-status">
                  {isWalkingJob
                    ? isAr
                      ? 'تعذر قراءة الموقع من GPS — يلزم تحديد موقعك الحالي بنجاح قبل نشر طلب توصيل المشي.'
                      : 'Could not read GPS signal — a live GPS fix is required before publishing a Walking Delivery request.'
                    : isAr
                    ? 'تعذر قراءة الموقع من GPS — اختار المنطقة واكتب العنوان يدوياً.'
                    : 'Could not read GPS signal — choose your region and enter the street address manually.'}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="job-description-input"
                className="block text-xs font-semibold text-stone-700 mb-1.5"
              >
                {isAr ? 'وصف المشكلة أو اللي محتاجه' : 'Detailed Description'}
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
                data-testid="publish-job-btn"
                disabled={isSuspended || isSubmitting}
                onClick={() => void handleSubmit(true)}
                className="min-h-[42px] px-5 py-2.5 text-sm font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-2 whitespace-nowrap"
              >
                <PlusCircle className="w-4 h-4" />
                <span>
                  {isSubmitting
                    ? isAr
                      ? 'جاري التنفيذ...'
                      : 'Submitting...'
                    : isAr
                    ? 'انشر الطلب واحجز الرسوم'
                    : 'Publish & Reserve Fee'}
                </span>
              </button>
              <button
                type="button"
                data-testid="save-draft-job-btn"
                disabled={isSuspended || isSubmitting}
                onClick={() => void handleSubmit(false)}
                className="min-h-[42px] px-4 py-2.5 text-sm font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg disabled:opacity-40 whitespace-nowrap"
              >
                {isAr ? 'احفظه كمسودة' : 'Save as Draft'}
              </button>
            </div>
          </section>

          {/* Live Commercial Snapshot Preview */}
          <aside className="lg:col-span-5 bg-white border border-stone-200 rounded-xl p-5 sm:p-6 space-y-5">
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
                  <dt className="text-stone-600">{isAr ? 'التغطية الترويجية التلقائية' : 'Auto Free-Match Gift'}</dt>
                  <dd className="font-mono-num font-semibold text-[#15803D]">
                    {promoPreview.coverageEgp > 0
                      ? `-${formatEgp(promoPreview.coverageEgp, locale)} (${isAr ? 'طلب مجاني' : 'Free match'})`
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
                {!isViewingSignedInCustomer && (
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
                )}
              </dl>
            )}

            {isViewingSignedInCustomer ? (
              <div
                data-testid="cloud-matching-notice"
                className="p-3.5 rounded-lg bg-stone-50 border border-stone-200 text-xs text-stone-700 leading-relaxed"
              >
                {isAr
                  ? 'عند النشر يقوم الخادم بالتحقق الفوري من مقدمي الخدمة المتاحين والقريبين وإشعارهم بطلبك. في حال عدم توفر مقدم خدمة مؤهل يُفك الحجز المالي تلقائياً بدون أي خصم.'
                  : 'Upon publishing, the server queries live verified providers near your pinned location and notifies matches immediately. If none are eligible, your fee reservation is released at 0 EGP cost.'}
              </div>
            ) : (
              eligibleProvidersPreview.length === 0 && (
                <div className="p-3.5 rounded-lg bg-amber-50/70 border border-amber-200 text-xs text-stone-700 leading-relaxed">
                  {isAr
                    ? 'تنبيه: لا يوجد حالياً مقدمو خدمة متاحون ومؤهلون في هذه الفئة والمنطقة. عند النشر سينتهي الطلب تلقائياً ويُعاد فك الحجز المالي فوراً بدون أي خصم.'
                    : 'Notice: Zero eligible providers currently match this category & region. Publishing will immediately expire the request and release your reservation at 0 EGP cost.'}
                </div>
              )
            )}

            {effectiveWallet.availableBalanceEgp < promoPreview.netDueEgp && (
              <div className="p-3.5 rounded-lg bg-red-50/70 border border-red-200 space-y-2.5">
                <p className="text-xs text-[#B91C1C]">
                  {isAr
                    ? 'رصيدك المتاح غير كافٍ لحجز رسوم الطلب. يرجى شحن المحفظة التشغيلية أولاً.'
                    : 'Insufficient available balance for the fee reservation. Please top up your wallet first.'}
                </p>
                <button
                  type="button"
                  onClick={() => onTabChange('wallet')}
                  className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg inline-flex items-center gap-1.5"
                >
                  <Wallet className="w-3.5 h-3.5" />
                  <span>{isAr ? 'الانتقال لشحن المحفظة' : 'Go to Wallet Top-Up'}</span>
                </button>
              </div>
            )}
          </aside>
        </div>
      )}

      {/* TAB 2: My Requests & Chats */}
      {activeTab === 'jobs' && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? 'طلباتي والمحادثات' : 'My Requests & Chats'}
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 sm:flex-none sm:w-56">
                <Search className="w-3.5 h-3.5 text-stone-400 absolute top-1/2 -translate-y-1/2 start-3 pointer-events-none" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setJobsPageSize(25);
                  }}
                  placeholder={isAr ? 'بحث في طلباتي...' : 'Search my jobs...'}
                  aria-label={isAr ? 'بحث في طلباتي' : 'Search my jobs'}
                  className="w-full min-h-[36px] ps-8 pe-3 py-1.5 text-xs bg-white border border-stone-300 rounded-lg"
                />
              </div>
              <div className="flex items-center gap-1 p-1 bg-stone-200/70 rounded-lg max-w-full overflow-x-auto">
                {(['ALL', 'OPEN', 'MATCHED', 'DRAFT', 'EXPIRED'] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => {
                      setStatusFilter(st);
                      setJobsPageSize(25);
                    }}
                    className={`min-h-[32px] px-2.5 py-1 text-xs font-semibold rounded-md whitespace-nowrap ${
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
          </div>

          {myJobs.length === 0 ? (
            <div className="bg-white border border-stone-200 rounded-xl p-10 text-center space-y-3">
              <p className="text-sm text-stone-500">
                {isAr ? 'لا توجد طلبات مطابقة للتصفية الحالية.' : 'No requests match the selected filter.'}
              </p>
              <button
                type="button"
                onClick={() => {
                  setStatusFilter('ALL');
                  setSearchQuery('');
                  onTabChange('request');
                }}
                className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg"
              >
                {isAr ? 'إنشاء طلب جديد' : 'Create New Request'}
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {visibleMyJobs.map((job) => {
                const cat = categoryMap.get(job.craftId);
                const reg = regionMap.get(job.regionId);
                const match = matchByJobId.get(job.id);
                const matchedProvider = match
                  ? providerMap.get(match.providerId) ?? null
                  : null;
                const reservation = reservationByJobId.get(job.id);
                const chatExpired = match
                  ? isMatchChatExpired(match.communicationWindowUntil, nowMs)
                  : false;

                return (
                  <article
                    key={job.id}
                    data-testid={`customer-job-${job.id}`}
                    className="bg-white border border-stone-200 rounded-xl p-5 space-y-3"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-base font-bold text-[#14171A]">{job.title}</h3>
                          {match && chatExpired && (
                            <span
                              data-testid={`customer-chat-readonly-badge-${job.id}`}
                              className="inline-flex items-center px-2 py-0.5 text-[11px] font-medium text-stone-600 bg-stone-100 border border-stone-200 rounded-md whitespace-nowrap"
                            >
                              {isAr ? 'انتهت نافذة المحادثة · للقراءة فقط' : 'Chat ended · Read-only'}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
                          <span className={`font-semibold ${statusColorClass(job.status)}`}>
                            {labelJobStatus(job.status, locale)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{cat ? (isAr ? cat.nameAr : cat.nameEn) : job.craftId}</span>
                          <span aria-hidden="true">·</span>
                          <span>{labelActivityType(job.activityType, locale)}</span>
                          <span aria-hidden="true">·</span>
                          <span>{isAr ? reg?.nameAr : reg?.nameEn}</span>
                          {isWalkingDeliveryCategory(job.craftId) &&
                            typeof job.deliveryFeeEgp === 'number' && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono-num text-[#0F766E] font-semibold">
                                  {isAr ? 'توصيل' : 'Delivery'}:{' '}
                                  {formatEgp(job.deliveryFeeEgp, locale)}
                                </span>
                              </>
                            )}
                          {isWalkingDeliveryCategory(job.craftId) && job.purchaseCashTier && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="text-stone-700 font-medium">
                                {isAr ? 'نقدية الشراء' : 'Purchase cash'}:{' '}
                                {formatPurchaseCashTier(job.purchaseCashTier, locale)}
                              </span>
                            </>
                          )}
                          {!isWalkingDeliveryCategory(job.craftId) && job.budgetText && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono-num">{job.budgetText}</span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {job.status === 'DRAFT' && (() => {
                          const isWalkingDraftPaused =
                            isWalkingDeliveryCategory(job.craftId) && !walkingSettings.enabled;
                          return (
                            <>
                              <button
                                type="button"
                                data-testid={`publish-draft-btn-${job.id}`}
                                disabled={
                                  isSuspended ||
                                  isWalkingDraftPaused ||
                                  Boolean(publishingDraftId)
                                }
                                title={
                                  isWalkingDraftPaused
                                    ? isAr
                                      ? WALKING_DELIVERY_COPY.disabledAr
                                      : WALKING_DELIVERY_COPY.disabledEn
                                    : undefined
                                }
                                onClick={() => void handlePublishDraftClick(job.id)}
                                className="min-h-[36px] px-3.5 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
                              >
                                {publishingDraftId === job.id
                                  ? isAr
                                    ? 'جارٍ النشر...'
                                    : 'Publishing...'
                                  : isAr
                                  ? 'نشر الطلب الآن'
                                  : 'Publish Now'}
                              </button>
                              {isWalkingDraftPaused && (
                                <span
                                  data-testid={`walking-draft-paused-${job.id}`}
                                  className="text-[11px] font-medium text-[#B45309] bg-amber-50 border border-amber-200 rounded-md px-2 py-1"
                                >
                                  {isAr
                                    ? 'توصيل المشي متوقف مؤقتاً'
                                    : 'Walking Delivery paused'}
                                </span>
                              )}
                              <button
                                type="button"
                                disabled={isSuspended}
                                onClick={() =>
                                  setPendingAction({ type: 'delete', jobId: job.id, title: job.title })
                                }
                                aria-label={isAr ? 'حذف المسودة' : 'Delete draft'}
                                className="min-h-[36px] px-3 py-2 text-xs font-semibold text-[#B91C1C] bg-white border border-red-200 hover:bg-red-50 rounded-lg disabled:opacity-40 inline-flex items-center gap-1 whitespace-nowrap"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                <span>{isAr ? 'حذف' : 'Delete'}</span>
                              </button>
                            </>
                          );
                        })()}
                        {job.status === 'OPEN' && (
                          <button
                            type="button"
                            disabled={isSuspended}
                            onClick={() =>
                              setPendingAction({
                                type: 'cancel',
                                jobId: job.id,
                                title: job.title,
                                reservedAmountEgp: reservation?.reservedAmountEgp ?? 0,
                              })
                            }
                            className="min-h-[36px] px-3 py-2 text-xs font-semibold text-[#B91C1C] bg-white border border-red-200 hover:bg-red-50 rounded-lg disabled:opacity-40 inline-flex items-center gap-1.5 whitespace-nowrap"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            <span>{isAr ? 'إلغاء الطلب' : 'Cancel Request'}</span>
                          </button>
                        )}
                        {match && (
                          <button
                            type="button"
                            data-testid={`customer-open-chat-${job.id}`}
                            onClick={() => onOpenMatch(match)}
                            className={
                              chatExpired
                                ? 'min-h-[36px] px-3.5 py-2 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 border border-stone-300 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap'
                                : 'min-h-[36px] px-3.5 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap'
                            }
                          >
                            <MessageSquare className="w-3.5 h-3.5" />
                            <span>
                              {chatExpired
                                ? isAr
                                  ? 'سجل المحادثة والتقييم'
                                  : 'Chat History & Rating'
                                : isAr
                                ? 'المحادثة والتقييم'
                                : 'Chat & Review'}
                            </span>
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
                                {formatEgp(reservation.reservedAmountEgp, locale)} (
                                {labelReservationStatus(reservation.status, locale)})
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
                              : job.expiredReason === 'CUSTOMER_CANCELLED'
                              ? isAr
                                ? 'تم إلغاء الطلب بواسطة العميل (تم فك الحجز)'
                                : 'Cancelled by customer (hold released)'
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
              {myJobs.length > visibleMyJobs.length && (
                <div className="pt-2 flex items-center justify-center">
                  <button
                    type="button"
                    data-testid="customer-jobs-load-more"
                    onClick={() => setJobsPageSize((n) => n + 25)}
                    className="min-h-[38px] px-4 py-2 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
                  >
                    {isAr
                      ? `عرض المزيد (${visibleMyJobs.length} / ${myJobs.length})`
                      : `Load More (${visibleMyJobs.length} / ${myJobs.length})`}
                  </button>
                </div>
              )}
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
          nowMs={nowMs}
          userFullName={customer.fullNameEn}
          userEmail={customer.email}
          userPhone={customer.phone}
          signedInUid={signedInUid}
          signedInDisplayName={signedInDisplayName}
          cloudWalletBalance={cloudWalletBalance}
          onSwitchToSignedInCustomer={onSwitchToSignedInCustomer}
          onRefreshCloudState={onRefreshCloudState}
          onTopUp={onTopUp}
        />
      )}

      {/* TAB 4: Account & Deletion */}
      {activeTab === 'account' && (
        <AccountDeletionPanel
          locale={locale}
          nowMs={nowMs}
          signedInUser={
            signedInUid
              ? {
                  uid: signedInUid,
                  email: signedInEmail ?? customer.email,
                  displayName: signedInDisplayName ?? customer.fullNameEn,
                  emailVerified: signedInEmailVerified,
                }
              : null
          }
          accountStatus={customer.accountStatus}
          onAccountStatusChanged={onRefreshCloudState}
          onSignOut={onSignOut}
          onSignInRequested={onSignInRequested}
        />
      )}

      {/* TAB 5: Complaints & Support */}
      {activeTab === 'support' && onSubmitComplaint && (
        <ComplaintsSupportPanel
          state={state}
          actorUid={customer.id}
          roleContext="CUSTOMER"
          complaints={complaints}
          locale={locale}
          onSubmitComplaint={onSubmitComplaint}
        />
      )}

      {onNavigateLegal && (
        <PlatformExplainerCard
          locale={locale}
          onNavigateLegal={onNavigateLegal}
          onOpenSupport={() => onTabChange('support')}
          compact
        />
      )}

      {/* Confirmation Dialog for Cancel / Delete */}
      <ConfirmDialog
        open={pendingAction !== null}
        locale={locale}
        tone="danger"
        title={
          pendingAction?.type === 'cancel'
            ? isAr
              ? 'تأكيد إلغاء الطلب المفتوح'
              : 'Cancel Open Request'
            : isAr
            ? 'تأكيد حذف المسودة'
            : 'Delete Draft Request'
        }
        description={
          pendingAction?.type === 'cancel'
            ? isAr
              ? 'سيتم إغلاق هذا الطلب فوراً وإيقاف بثه لمقدمي الخدمة وفك الحجز المالي وإعادته لرصيدك المتاح.'
              : 'This request will close immediately, stop matching, and release the reserved hold back to your available balance.'
            : isAr
            ? 'سيتم حذف هذه المسودة نهائياً ولن يمكن استرجاعها.'
            : 'This draft will be permanently removed.'
        }
        details={
          pendingAction
            ? [
                `${isAr ? 'الطلب:' : 'Request:'} ${pendingAction.title}`,
                ...(pendingAction.type === 'cancel'
                  ? [
                      `${isAr ? 'الحجز الذي سيتم فكه:' : 'Hold to release:'} ${formatEgp(
                        pendingAction.reservedAmountEgp,
                        locale
                      )}`,
                    ]
                  : []),
              ]
            : undefined
        }
        confirmLabel={
          pendingAction?.type === 'cancel'
            ? isAr
              ? 'تأكيد الإلغاء وفك الحجز'
              : 'Confirm Cancel & Release'
            : isAr
            ? 'حذف المسودة'
            : 'Delete Draft'
        }
        onCancel={() => setPendingAction(null)}
        onConfirm={() => {
          if (!pendingAction) return;
          if (pendingAction.type === 'cancel') {
            onCancelOpenJob(pendingAction.jobId);
          } else {
            onDeleteDraftJob(pendingAction.jobId);
          }
          setPendingAction(null);
        }}
      />
    </div>
  );
};
