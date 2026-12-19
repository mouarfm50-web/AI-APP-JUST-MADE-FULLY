import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Crosshair, Loader2, MapPin, MessageSquare, RefreshCw, ShieldAlert, Star } from 'lucide-react';
import {
  computeWalletSummary,
  findEligibleJobsForProvider,
} from '../domain/eligibility';
import {
  filterActiveCategoriesForSelection,
  getAllowedProviderModesForCategory,
  requiresStorefrontForProviderType,
} from '../domain/categories';
import { buildGeoSpatialJobIndex } from '../domain/geohash';
import { isMatchChatExpired } from '../domain/chatLifecycle';
import {
  DEFAULT_WALKING_DELIVERY_SETTINGS,
  WALKING_DELIVERY_COPY,
  clampProviderRadiusForWalkingDelivery,
  formatApproxDistanceLabel,
  formatPurchaseCashTier,
  isWalkingDeliveryCategory,
} from '../domain/walkingDelivery';
import { requestOneTimeLiveGps, type LiveGeoCoords } from '../lib/liveLocation';
import { settleBooleanMutation, shouldClearBusyToken } from '../lib/batch3AsyncHelpers';
import type {
  ActivityType,
  CategoryRequestType,
  CorrectionFieldKey,
  Locale,
  MarketplaceState,
  MatchRecord,
  ProviderProfile,
  ProviderType,
} from '../domain/types';
import {
  formatDateTime,
  formatEgp,
  formatRemainingMinutes,
  labelActivityType,
  labelCorrectionField,
  labelKycStatus,
  labelProviderType,
  statusColorClass,
} from '../i18n/translations';
import { WalletPanel } from './WalletPanel';
import { ImageUploadField } from './ImageUploadField';
import { AccountDeletionPanel } from './AccountDeletionPanel';
import { ComplaintsSupportPanel } from './ComplaintsSupportPanel';
import { TradeGuidanceCard } from './TradeGuidanceCard';
import { PlatformExplainerCard, type LegalRoute } from './LegalPagesView';
import type {
  ComplaintCategory,
  ComplaintRecord,
  ComplaintUserRoleContext,
} from '../domain/types';

export type ProviderTab = 'feed' | 'matches' | 'profile' | 'wallet' | 'account' | 'support';
export type ProviderProfileSubTab = 'area' | 'specialties' | 'account_type';

interface ProviderWorkspaceProps {
  state: MarketplaceState;
  provider: ProviderProfile;
  activeTab: ProviderTab;
  onTabChange: (tab: ProviderTab) => void;
  locale: Locale;
  nowMs: number;
  onAcceptJob: (jobId: string, liveLocation?: LiveGeoCoords | null) => Promise<boolean>;
  onRefreshOpenJobsWithLiveLocation?: (liveLocation: LiveGeoCoords | null) => Promise<void> | void;
  onUpdateProfile: (payload: {
    isAvailable?: boolean;
    customMatchRadiusMeters?: number;
    workRegionIds?: string[];
    nationalIdFrontUrl?: string;
    nationalIdBackUrl?: string;
    storefrontPhotoUrl?: string;
    resubmitForReview?: boolean;
  }) => Promise<boolean | void> | void;
  onHandleCorrection: (
    mode: 'SAVE' | 'RESUBMIT',
    updates: {
      baseLocationAddress?: string;
      baseLocation?: { lat: number; lng: number };
      nationalIdFrontUrl?: string;
      nationalIdBackUrl?: string;
      storefrontPhotoUrl?: string;
    }
  ) => Promise<boolean | void> | void;
  onSubmitCategoryRequest: (payload: {
    requestType: CategoryRequestType;
    targetCategoryId: string;
    retainOldPrimaryAsSecondary: boolean;
    reconciliationPlan: Array<{
      serviceId: string;
      action: 'REMAP' | 'WITHDRAW';
      newCategoryId?: string;
    }>;
    reason: string;
  }) => Promise<boolean>;
  onToggleServiceListing: (serviceId: string, isActive: boolean) => void;
  onSubmitReclassification: (payload: {
    targetProviderType: ProviderType;
    targetActivityType: ActivityType;
    storefrontPhotoUrl: string;
    reason: string;
  }) => Promise<boolean>;
  onRespondReclassification: (
    requestId: string,
    action: 'CONFIRM' | 'DECLINE',
    storefrontPhotoUrl?: string
  ) => Promise<boolean>;
  onTopUp: (amountEgp: number, idempotencyKey: string) => void;
  onOpenMatch: (match: MatchRecord) => void;
  signedInUser?: { uid: string; email: string; displayName: string; emailVerified?: boolean } | null;
  hasCloudProviderProfile?: boolean;
  cloudWalletBalance?: {
    bookBalance: number;
    reservedBalance: number;
    availableBalance: number;
  } | null;
  onActivateCloudProvider?: (payload: {
    displayName: string;
    phone: string;
    providerType: ProviderType;
    activityType: ActivityType;
    primaryCategoryId: string;
    secondaryCategoryIds: string[];
    workRegionIds: string[];
    baseAddress: string;
    lat: number;
    lng: number;
    customMatchRadiusMeters: number;
    nationalIdFrontUrl: string;
    nationalIdBackUrl: string;
    storefrontPhotoUrl?: string;
  }) => Promise<{ ok: boolean; message?: string }>;
  onSwitchToSignedInProvider?: () => void;
  onRefreshCloudState?: (liveLocation?: LiveGeoCoords | null) => Promise<void> | void;
  onSignOut?: () => Promise<void> | void;
  onSignInRequested?: () => Promise<void> | void;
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

export const ProviderWorkspace: React.FC<ProviderWorkspaceProps> = ({
  state,
  provider,
  activeTab,
  onTabChange,
  locale,
  nowMs,
  onAcceptJob,
  onRefreshOpenJobsWithLiveLocation,
  onUpdateProfile,
  onHandleCorrection,
  onSubmitCategoryRequest,
  onToggleServiceListing,
  onSubmitReclassification,
  onRespondReclassification,
  onTopUp,
  onOpenMatch,
  signedInUser,
  hasCloudProviderProfile = false,
  cloudWalletBalance,
  onActivateCloudProvider,
  onSwitchToSignedInProvider,
  onRefreshCloudState,
  onSignOut,
  onSignInRequested,
  complaints = [],
  onSubmitComplaint,
  onNavigateLegal,
}) => {
  const isAr = locale === 'ar';
  const nowIso = new Date(nowMs).toISOString();
  const isViewingSignedInProvider = Boolean(signedInUser && provider.id === signedInUser.uid);

  const [profileSubTab, setProfileSubTab] = useState<ProviderProfileSubTab>('area');

  // Guided Correction & Rejected KYC Re-submission state (re-synced when provider changes)
  const [corrAddress, setCorrAddress] = useState(provider.baseLocationAddress);
  const [corrFrontUrl, setCorrFrontUrl] = useState(provider.nationalIdFrontUrl);
  const [corrBackUrl, setCorrBackUrl] = useState(provider.nationalIdBackUrl);
  const [corrStorefrontUrl, setCorrStorefrontUrl] = useState(provider.storefrontPhotoUrl ?? '');
  const [corrLat, setCorrLat] = useState(String(provider.baseLocation.lat));
  const [corrLng, setCorrLng] = useState(String(provider.baseLocation.lng));
  const [isCorrectionBusy, setIsCorrectionBusy] = useState(false);
  const [corrError, setCorrError] = useState<string | null>(null);

  // Staged radius slider + approved KYC doc re-verification mode
  const [draftRadius, setDraftRadius] = useState<number>(provider.customMatchRadiusMeters);
  const [kycDocEditMode, setKycDocEditMode] = useState<boolean>(false);
  const [stagedFrontUrl, setStagedFrontUrl] = useState<string>(provider.nationalIdFrontUrl);
  const [stagedBackUrl, setStagedBackUrl] = useState<string>(provider.nationalIdBackUrl);
  const [stagedStorefrontUrl, setStagedStorefrontUrl] = useState<string>(provider.storefrontPhotoUrl ?? '');
  const [isSubmittingKycDocs, setIsSubmittingKycDocs] = useState<boolean>(false);
  const [reclassStorefrontByReq, setReclassStorefrontByReq] = useState<Record<string, string>>({});
  const [isRefreshingFeed, setIsRefreshingFeed] = useState<boolean>(false);

  // Primary Category Change state
  const [primaryTargetCatId, setPrimaryTargetCatId] = useState<string>('');
  const [retainOldPrimary, setRetainOldPrimary] = useState<boolean>(false);
  const [primaryReason, setPrimaryReason] = useState('');
  const [primaryError, setPrimaryError] = useState<string | null>(null);
  const [reconcileActions, setReconcileActions] = useState<Record<string, 'REMAP' | 'WITHDRAW'>>({});

  // Secondary Category Add / Remove state
  const [addSecondaryTargetId, setAddSecondaryTargetId] = useState<string>('');
  const [secondaryReason, setSecondaryReason] = useState('');
  const [secondaryError, setSecondaryError] = useState<string | null>(null);

  // Reclassification Request state
  const [targetProvType, setTargetProvType] = useState<ProviderType>('HYBRID');
  const [targetActType, setTargetActType] = useState<ActivityType>('BOTH');
  const [storefrontUrl, setStorefrontUrl] = useState(provider.storefrontPhotoUrl ?? '');
  const [reclassReason, setReclassReason] = useState('');
  const [reclassError, setReclassError] = useState<string | null>(null);
  const [feedPageSize, setFeedPageSize] = useState(24);
  const [matchesPageSize, setMatchesPageSize] = useState(25);

  // Batch 3 (AUD-R2-03 & AUD-R2-09): Independent in-flight busy locks & monotonic tokens
  const acceptTokenRef = useRef(0);
  const [isSubmittingPrimaryChange, setIsSubmittingPrimaryChange] = useState(false);
  const primaryChangeTokenRef = useRef(0);
  const [isSubmittingAddSecondary, setIsSubmittingAddSecondary] = useState(false);
  const addSecondaryTokenRef = useRef(0);
  const [removingSecondaryId, setRemovingSecondaryId] = useState<string | null>(null);
  const removeSecondaryTokenRef = useRef(0);
  const [isSubmittingReclass, setIsSubmittingReclass] = useState(false);
  const reclassTokenRef = useRef(0);
  const [respondingReclassId, setRespondingReclassId] = useState<string | null>(null);
  const respondReclassTokenRef = useRef(0);

  // Cloud Provider KYC Activation / Onboarding state (for signed-in users without a provider profile yet)
  const [showOnboardingForm, setShowOnboardingForm] = useState<boolean>(false);
  const [onbDisplayName, setOnbDisplayName] = useState<string>(signedInUser?.displayName || '');
  const [onbPhone, setOnbPhone] = useState<string>('');
  const [onbProviderType, setOnbProviderType] = useState<ProviderType>('CRAFTSMAN');
  const [onbActivityType, setOnbActivityType] = useState<ActivityType>('SERVICES');
  const [onbPrimaryCatId, setOnbPrimaryCatId] = useState<string>(
    state.categories.find((c) => c.isActive)?.id ?? 'cat_plumbing'
  );
  const [onbRegionIds, setOnbRegionIds] = useState<string[]>([state.regions[0]?.id ?? 'reg_maadi']);
  const [onbAddress, setOnbAddress] = useState<string>('');
  const [onbGpsCoords, setOnbGpsCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [onbGpsStatus, setOnbGpsStatus] = useState<
    'idle' | 'loading' | 'success' | 'denied' | 'unsupported' | 'error'
  >('idle');
  const [onbRadius, setOnbRadius] = useState<number>(3000);
  const [onbIdFront, setOnbIdFront] = useState<string>('');
  const [onbIdBack, setOnbIdBack] = useState<string>('');
  const [onbStorefront, setOnbStorefront] = useState<string>('');
  const [onbBusy, setOnbBusy] = useState<boolean>(false);
  const [onbError, setOnbError] = useState<string | null>(null);
  const [isUpdatingAvailability, setIsUpdatingAvailability] = useState<boolean>(false);
  const availabilityUpdateInFlightRef = useRef<boolean>(false);

  const walkingSettings = state.walkingDeliverySettings ?? DEFAULT_WALKING_DELIVERY_SETTINGS;
  const providerServesWalkingDelivery =
    isWalkingDeliveryCategory(provider.primaryCategoryId) ||
    provider.secondaryCategoryIds.some((id) => isWalkingDeliveryCategory(id));

  const [liveProviderCoords, setLiveProviderCoords] = useState<LiveGeoCoords | null>(null);
  const [liveGpsStatus, setLiveGpsStatus] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');
  const [liveGpsMessage, setLiveGpsMessage] = useState<string | null>(null);
  const [acceptingJobId, setAcceptingJobId] = useState<string | null>(null);
  const feedGpsAutoRequestedRef = useRef(false);

  const activeOnboardingCategories = useMemo(
    () =>
      filterActiveCategoriesForSelection(state.categories).filter(
        (cat) => walkingSettings.enabled || !isWalkingDeliveryCategory(cat.id)
      ),
    [state.categories, walkingSettings.enabled]
  );

  const isOnboardingWalking = isWalkingDeliveryCategory(onbPrimaryCatId);
  const maxOnbRadiusMeters = isOnboardingWalking ? walkingSettings.maxRadiusMeters : 5000;
  const maxProfileRadiusMeters = providerServesWalkingDelivery
    ? walkingSettings.maxRadiusMeters
    : 5000;

  useEffect(() => {
    if (isOnboardingWalking && onbRadius > walkingSettings.maxRadiusMeters) {
      setOnbRadius(walkingSettings.maxRadiusMeters);
    }
  }, [isOnboardingWalking, onbRadius, walkingSettings.maxRadiusMeters]);

  useEffect(() => {
    if (providerServesWalkingDelivery && draftRadius > walkingSettings.maxRadiusMeters) {
      setDraftRadius(walkingSettings.maxRadiusMeters);
    }
  }, [providerServesWalkingDelivery, draftRadius, walkingSettings.maxRadiusMeters]);

  useEffect(() => {
    if (
      activeOnboardingCategories.length > 0 &&
      !activeOnboardingCategories.some((c) => c.id === onbPrimaryCatId)
    ) {
      setOnbPrimaryCatId(activeOnboardingCategories[0].id);
    }
  }, [activeOnboardingCategories, onbPrimaryCatId]);

  const onbSelectedCat = useMemo(
    () => state.categories.find((c) => c.id === onbPrimaryCatId),
    [state.categories, onbPrimaryCatId]
  );

  const onbAllowedModes = useMemo(
    () => getAllowedProviderModesForCategory(onbSelectedCat?.activityApplicability ?? 'BOTH'),
    [onbSelectedCat?.activityApplicability]
  );

  useEffect(() => {
    if (onbAllowedModes.length === 0) return;
    const stillValid = onbAllowedModes.some(
      (m) => m.providerType === onbProviderType && m.activityType === onbActivityType
    );
    if (!stillValid) {
      setOnbProviderType(onbAllowedModes[0].providerType);
      setOnbActivityType(onbAllowedModes[0].activityType);
    }
  }, [onbAllowedModes, onbProviderType, onbActivityType]);

  useEffect(() => {
    if (signedInUser?.displayName && !onbDisplayName) {
      setOnbDisplayName(signedInUser.displayName);
    }
  }, [signedInUser?.displayName, onbDisplayName]);

  useEffect(() => {
    setCorrAddress(provider.baseLocationAddress);
    setCorrFrontUrl(provider.nationalIdFrontUrl);
    setCorrBackUrl(provider.nationalIdBackUrl);
    setCorrStorefrontUrl(provider.storefrontPhotoUrl ?? '');
    setCorrLat(String(provider.baseLocation.lat));
    setCorrLng(String(provider.baseLocation.lng));
    setCorrError(null);
    setDraftRadius(provider.customMatchRadiusMeters);
    setStagedFrontUrl(provider.nationalIdFrontUrl);
    setStagedBackUrl(provider.nationalIdBackUrl);
    setStagedStorefrontUrl(provider.storefrontPhotoUrl ?? '');
    setKycDocEditMode(false);
    setStorefrontUrl(provider.storefrontPhotoUrl ?? '');
    setPrimaryError(null);
    setSecondaryError(null);
    setReclassError(null);
  }, [
    provider.id,
    provider.reviewRound,
    provider.kycStatus,
    provider.baseLocationAddress,
    provider.nationalIdFrontUrl,
    provider.nationalIdBackUrl,
    provider.baseLocation.lat,
    provider.baseLocation.lng,
    provider.storefrontPhotoUrl,
    provider.customMatchRadiusMeters,
  ]);

  const availablePrimaryTargets = useMemo(
    () =>
      filterActiveCategoriesForSelection(state.categories).filter(
        (c) =>
          c.id !== provider.primaryCategoryId &&
          (walkingSettings.enabled || !isWalkingDeliveryCategory(c.id))
      ),
    [state.categories, provider.primaryCategoryId, walkingSettings.enabled]
  );

  const availableAddSecondaryTargets = useMemo(
    () =>
      filterActiveCategoriesForSelection(state.categories).filter(
        (c) =>
          c.id !== provider.primaryCategoryId &&
          !provider.secondaryCategoryIds.includes(c.id) &&
          (walkingSettings.enabled || !isWalkingDeliveryCategory(c.id))
      ),
    [state.categories, provider.primaryCategoryId, provider.secondaryCategoryIds, walkingSettings.enabled]
  );

  useEffect(() => {
    if (availablePrimaryTargets.length === 0) {
      setPrimaryTargetCatId('');
    } else if (!availablePrimaryTargets.some((c) => c.id === primaryTargetCatId)) {
      setPrimaryTargetCatId(availablePrimaryTargets[0].id);
    }
  }, [availablePrimaryTargets, primaryTargetCatId]);

  useEffect(() => {
    if (availableAddSecondaryTargets.length === 0) {
      setAddSecondaryTargetId('');
    } else if (!availableAddSecondaryTargets.some((c) => c.id === addSecondaryTargetId)) {
      setAddSecondaryTargetId(availableAddSecondaryTargets[0].id);
    }
  }, [availableAddSecondaryTargets, addSecondaryTargetId]);

  const wallet = useMemo(
    () =>
      computeWalletSummary({
        userId: provider.id,
        ledgers: state.ledgers,
        reservations: state.reservations,
        promotionCredits: state.promotionCredits,
        nowIso,
      }),
    [provider.id, state.ledgers, state.reservations, state.promotionCredits, nowIso]
  );

  const effectiveWallet = useMemo(() => {
    if (isViewingSignedInProvider && cloudWalletBalance) {
      return {
        ...wallet,
        bookBalanceEgp: cloudWalletBalance.bookBalance,
        reservedBalanceEgp: cloudWalletBalance.reservedBalance,
        availableBalanceEgp: cloudWalletBalance.availableBalance,
      };
    }
    return wallet;
  }, [isViewingSignedInProvider, cloudWalletBalance, wallet]);

  const activeProviderGifts = useMemo(() => {
    return state.promotionCredits
      .filter((c) => {
        if (c.userId !== provider.id) return false;
        if (c.targetRole !== 'PROVIDER') return false;
        if (c.status !== 'ACTIVE') return false;
        const startsAt = c.validFrom ? Date.parse(c.validFrom) : 0;
        const endsAt = Date.parse(c.expiresAt);
        return (!Number.isFinite(startsAt) || startsAt <= nowMs) && Number.isFinite(endsAt) && endsAt > nowMs;
      })
      .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
  }, [state.promotionCredits, provider.id, nowMs]);

  const soonestGiftDateLabel = useMemo(() => {
    const first = activeProviderGifts[0];
    if (!first) return '';
    return new Date(first.expiresAt).toLocaleDateString(isAr ? 'ar-EG' : 'en-GB', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  }, [activeProviderGifts, isAr]);

  const openCorrectionTask = useMemo(
    () => state.kycTasks.find((t) => t.providerId === provider.id && t.status === 'OPEN') ?? null,
    [state.kycTasks, provider.id]
  );

  const awaitingReclassRequests = useMemo(
    () =>
      state.reclassificationRequests.filter(
        (r) => r.providerId === provider.id && r.status === 'AWAITING_PROVIDER_CONFIRMATION'
      ),
    [state.reclassificationRequests, provider.id]
  );

  const geoJobIndex = useMemo(() => buildGeoSpatialJobIndex(state.jobs), [state.jobs]);

  const handleCaptureLiveFeedGps = useCallback(async () => {
    setLiveGpsStatus('loading');
    setLiveGpsMessage(null);
    const res = await requestOneTimeLiveGps();
    if (res.ok) {
      setLiveProviderCoords(res.coords);
      setLiveGpsStatus('success');
      setLiveGpsMessage(null);
      if (onRefreshOpenJobsWithLiveLocation) {
        await onRefreshOpenJobsWithLiveLocation(res.coords);
      }
      return res.coords;
    }
    setLiveGpsStatus('error');
    setLiveGpsMessage(isAr ? res.messageAr : res.messageEn);
    return null;
  }, [isAr, onRefreshOpenJobsWithLiveLocation]);

  // One-time live GPS request when a Walking Delivery provider opens the live job feed
  useEffect(() => {
    if (
      activeTab !== 'feed' ||
      !providerServesWalkingDelivery ||
      provider.kycStatus !== 'APPROVED' ||
      !provider.isAvailable
    ) {
      return;
    }
    if (!feedGpsAutoRequestedRef.current) {
      feedGpsAutoRequestedRef.current = true;
      void handleCaptureLiveFeedGps();
    }
  }, [
    activeTab,
    providerServesWalkingDelivery,
    provider.kycStatus,
    provider.isAvailable,
    handleCaptureLiveFeedGps,
  ]);

  // Spatial-partitioned O(local_cells) Live Broadcast Discovery Feed reusing effective wallet
  const feedItems = useMemo(
    () =>
      findEligibleJobsForProvider({
        provider,
        jobs: state.jobs,
        ledgers: state.ledgers,
        reservations: state.reservations,
        promotionCredits: state.promotionCredits,
        nowIso,
        nowMs,
        walletSummary: effectiveWallet,
        geoJobIndex,
        liveLocation: liveProviderCoords,
        walkingDeliverySettings: walkingSettings,
      }),
    [
      provider,
      state.jobs,
      state.ledgers,
      state.reservations,
      state.promotionCredits,
      nowIso,
      nowMs,
      effectiveWallet,
      geoJobIndex,
      liveProviderCoords,
      walkingSettings,
    ]
  );

  const liveProviderCoordsRef = useRef<LiveGeoCoords | null>(liveProviderCoords);
  useEffect(() => {
    liveProviderCoordsRef.current = liveProviderCoords;
  }, [liveProviderCoords]);

  const handleAcceptFeedJob = async (jobId: string, craftId: string) => {
    if (acceptingJobId) return;
    const token = ++acceptTokenRef.current;
    setAcceptingJobId(jobId);
    try {
      if (!isWalkingDeliveryCategory(craftId)) {
        await settleBooleanMutation(() => onAcceptJob(jobId));
        return;
      }
      const freshCoords = await handleCaptureLiveFeedGps();
      if (!freshCoords) {
        setLiveGpsStatus('error');
        setLiveGpsMessage((prev) =>
          prev ||
          (isAr
            ? 'يلزم تحديث موقعك اللحظي (GPS) بنجاح قبل قبول طلب توصيل المشي. يرجى تفعيل الموقع وإعادة المحاولة.'
            : 'A fresh live GPS location fix is required before accepting a Walking Delivery request. Please enable location access and try again.')
        );
        return;
      }
      await settleBooleanMutation(() => onAcceptJob(jobId, freshCoords));
    } finally {
      if (shouldClearBusyToken(acceptTokenRef.current, token)) {
        setAcceptingJobId(null);
      }
    }
  };

  const handleRefreshFeed = useCallback(async () => {
    if (isRefreshingFeed) return;
    setIsRefreshingFeed(true);
    try {
      let coordsForSync: LiveGeoCoords | null = liveProviderCoordsRef.current;
      if (providerServesWalkingDelivery) {
        const coords = await handleCaptureLiveFeedGps();
        if (coords) {
          coordsForSync = coords;
          if (onRefreshOpenJobsWithLiveLocation && !onRefreshCloudState) {
            return;
          }
        }
      }
      if (onRefreshCloudState) {
        await onRefreshCloudState(providerServesWalkingDelivery ? coordsForSync : undefined);
      }
    } finally {
      setIsRefreshingFeed(false);
    }
  }, [
    onRefreshCloudState,
    onRefreshOpenJobsWithLiveLocation,
    isRefreshingFeed,
    providerServesWalkingDelivery,
    handleCaptureLiveFeedGps,
  ]);

  // Periodic visibility-gated 30s auto-refresh ONLY while viewing Live Job Feed as an APPROVED, AVAILABLE signed-in provider.
  // Routes to lightweight /api/jobs/open polling (instead of full /api/me/state) to minimize Firestore reads.
  useEffect(() => {
    if (
      activeTab !== 'feed' ||
      !isViewingSignedInProvider ||
      provider.kycStatus !== 'APPROVED' ||
      !provider.isAvailable ||
      (!onRefreshOpenJobsWithLiveLocation && !onRefreshCloudState)
    ) {
      return;
    }
    const intervalId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        const coords = providerServesWalkingDelivery ? liveProviderCoordsRef.current : null;
        if (onRefreshOpenJobsWithLiveLocation) {
          void onRefreshOpenJobsWithLiveLocation(coords);
        } else if (onRefreshCloudState) {
          void onRefreshCloudState(coords ?? undefined);
        }
      }
    }, 30_000);
    return () => window.clearInterval(intervalId);
  }, [
    activeTab,
    isViewingSignedInProvider,
    provider.kycStatus,
    provider.isAvailable,
    providerServesWalkingDelivery,
    onRefreshOpenJobsWithLiveLocation,
    onRefreshCloudState,
  ]);

  const visibleFeedItems = useMemo(
    () => feedItems.slice(0, feedPageSize),
    [feedItems, feedPageSize]
  );

  const categoryMap = useMemo(
    () => new Map(state.categories.map((c) => [c.id, c])),
    [state.categories]
  );
  const regionMap = useMemo(
    () => new Map(state.regions.map((r) => [r.id, r])),
    [state.regions]
  );
  const jobMap = useMemo(
    () => new Map(state.jobs.map((j) => [j.id, j])),
    [state.jobs]
  );
  const customerMap = useMemo(
    () => new Map(state.customers.map((c) => [c.id, c])),
    [state.customers]
  );
  const msgCountByMatch = useMemo(() => {
    const counts = new Map<string, number>();
    for (let i = 0; i < state.chatMessages.length; i += 1) {
      const mId = state.chatMessages[i].matchId;
      counts.set(mId, (counts.get(mId) ?? 0) + 1);
    }
    return counts;
  }, [state.chatMessages]);

  const myMatches = useMemo(
    () => state.matches.filter((m) => m.providerId === provider.id),
    [state.matches, provider.id]
  );

  const visibleMatches = useMemo(
    () => myMatches.slice(0, matchesPageSize),
    [myMatches, matchesPageSize]
  );

  const myServices = useMemo(
    () => state.providerServices.filter((s) => s.providerId === provider.id),
    [state.providerServices, provider.id]
  );

  const myActivePrimaryServices = useMemo(
    () => myServices.filter((s) => s.categoryId === provider.primaryCategoryId && s.isActive),
    [myServices, provider.primaryCategoryId]
  );

  const myVisibleReviews = useMemo(
    () => state.reviews.filter((r) => r.providerId === provider.id && !r.isHidden),
    [state.reviews, provider.id]
  );

  const isSuspended = provider.accountStatus !== 'ACTIVE';
  const primaryCat = categoryMap.get(provider.primaryCategoryId);

  const pendingCategoryRequest = useMemo(
    () =>
      state.categoryRequests.find(
        (r) => r.providerId === provider.id && r.status === 'PENDING_REVIEW'
      ) ?? null,
    [state.categoryRequests, provider.id]
  );

  const pendingReclassRequest = useMemo(
    () =>
      state.reclassificationRequests.find(
        (r) =>
          r.providerId === provider.id &&
          (r.status === 'PENDING_REVIEW' || r.status === 'AWAITING_PROVIDER_CONFIRMATION')
      ) ?? null,
    [state.reclassificationRequests, provider.id]
  );

  const allowedReclassModes = useMemo(
    () => getAllowedProviderModesForCategory(primaryCat?.activityApplicability ?? 'BOTH'),
    [primaryCat?.activityApplicability]
  );

  useEffect(() => {
    if (allowedReclassModes.length === 0) return;
    const valid = allowedReclassModes.some(
      (m) => m.providerType === targetProvType && m.activityType === targetActType
    );
    if (!valid) {
      setTargetProvType(allowedReclassModes[0].providerType);
      setTargetActType(allowedReclassModes[0].activityType);
    }
  }, [allowedReclassModes, targetProvType, targetActType]);

  const handleToggleRegion = (regionId: string) => {
    const has = provider.workRegionIds.includes(regionId);
    const next = has
      ? provider.workRegionIds.filter((r) => r !== regionId)
      : [...provider.workRegionIds, regionId];
    if (next.length > 0) {
      onUpdateProfile({ workRegionIds: next });
    }
  };

  const handleSubmitPrimaryChange = async () => {
    setPrimaryError(null);
    if (pendingCategoryRequest || isSubmittingPrimaryChange) return;
    if (!primaryTargetCatId) {
      setPrimaryError(
        isAr ? 'لا توجد فئة رئيسية متاحة للاختيار.' : 'No eligible primary category available.'
      );
      return;
    }
    if (primaryReason.trim().length < 3) {
      setPrimaryError(
        isAr
          ? 'يرجى كتابة مبرر واضح لتغيير التخصص الرئيسي (3 أحرف على الأقل).'
          : 'Please enter a brief justification (at least 3 characters).'
      );
      return;
    }
    const token = ++primaryChangeTokenRef.current;
    setIsSubmittingPrimaryChange(true);
    try {
      const ok = await settleBooleanMutation(() =>
        onSubmitCategoryRequest({
          requestType: 'CHANGE_PRIMARY',
          targetCategoryId: primaryTargetCatId,
          retainOldPrimaryAsSecondary: retainOldPrimary,
          reconciliationPlan: !retainOldPrimary
            ? myActivePrimaryServices.map((s) => ({
                serviceId: s.id,
                action: reconcileActions[s.id] ?? 'REMAP',
                newCategoryId: primaryTargetCatId,
              }))
            : [],
          reason: primaryReason.trim(),
        })
      );
      if (ok) {
        setPrimaryReason('');
      }
    } finally {
      if (shouldClearBusyToken(primaryChangeTokenRef.current, token)) {
        setIsSubmittingPrimaryChange(false);
      }
    }
  };

  const handleSubmitAddSecondary = async () => {
    setSecondaryError(null);
    if (pendingCategoryRequest || isSubmittingAddSecondary) return;
    if (!addSecondaryTargetId) {
      setSecondaryError(
        isAr ? 'لا توجد فئات ثانوية متاحة للإضافة.' : 'No eligible secondary categories to add.'
      );
      return;
    }
    if (secondaryReason.trim().length < 3) {
      setSecondaryError(
        isAr
          ? 'يرجى كتابة سبب الإضافة أو الخبرة (3 أحرف على الأقل).'
          : 'Please enter a brief reason (at least 3 characters).'
      );
      return;
    }
    const token = ++addSecondaryTokenRef.current;
    setIsSubmittingAddSecondary(true);
    try {
      const ok = await settleBooleanMutation(() =>
        onSubmitCategoryRequest({
          requestType: 'ADD_SECONDARY',
          targetCategoryId: addSecondaryTargetId,
          retainOldPrimaryAsSecondary: false,
          reconciliationPlan: [],
          reason: secondaryReason.trim(),
        })
      );
      if (ok) {
        setSecondaryReason('');
      }
    } finally {
      if (shouldClearBusyToken(addSecondaryTokenRef.current, token)) {
        setIsSubmittingAddSecondary(false);
      }
    }
  };

  const handleSubmitRemoveSecondary = async (categoryId: string) => {
    setSecondaryError(null);
    if (pendingCategoryRequest || removingSecondaryId) return;
    const reasonText =
      secondaryReason.trim().length >= 3
        ? secondaryReason.trim()
        : isAr
        ? 'طلب إزالة تخصص ثانوي لم يعد ضمن نطاق العمل'
        : 'Request to remove secondary category no longer offered';
    const token = ++removeSecondaryTokenRef.current;
    setRemovingSecondaryId(categoryId);
    try {
      const ok = await settleBooleanMutation(() =>
        onSubmitCategoryRequest({
          requestType: 'REMOVE_SECONDARY',
          targetCategoryId: categoryId,
          retainOldPrimaryAsSecondary: false,
          reconciliationPlan: [],
          reason: reasonText,
        })
      );
      if (ok) {
        setSecondaryReason('');
      }
    } finally {
      if (shouldClearBusyToken(removeSecondaryTokenRef.current, token)) {
        setRemovingSecondaryId(null);
      }
    }
  };

  const reclassRequiresStorefront = requiresStorefrontForProviderType(targetProvType);

  const handleSubmitReclass = async () => {
    setReclassError(null);
    if (pendingReclassRequest || isSubmittingReclass) return;
    if (reclassReason.trim().length < 3) {
      setReclassError(
        isAr
          ? 'يرجى توضيح سبب تعديل نوع الحساب (3 أحرف على الأقل).'
          : 'Please explain the reason for reclassification (at least 3 characters).'
      );
      return;
    }
    if (reclassRequiresStorefront && storefrontUrl.trim().length < 3) {
      setReclassError(
        isAr
          ? 'صورة واجهة المحل أو المعرض مطلوبة لهذا النوع من الحسابات.'
          : 'Storefront photo evidence is required for this account type.'
      );
      return;
    }
    const token = ++reclassTokenRef.current;
    setIsSubmittingReclass(true);
    try {
      const ok = await settleBooleanMutation(() =>
        onSubmitReclassification({
          targetProviderType: targetProvType,
          targetActivityType: targetActType,
          storefrontPhotoUrl: storefrontUrl.trim(),
          reason: reclassReason.trim(),
        })
      );
      if (ok) {
        setReclassReason('');
      }
    } finally {
      if (shouldClearBusyToken(reclassTokenRef.current, token)) {
        setIsSubmittingReclass(false);
      }
    }
  };

  const handleRespondReclassificationClick = async (
    requestId: string,
    action: 'CONFIRM' | 'DECLINE',
    storefrontPhotoUrl?: string
  ) => {
    if (respondingReclassId) return;
    const token = ++respondReclassTokenRef.current;
    setRespondingReclassId(requestId);
    try {
      await settleBooleanMutation(() =>
        onRespondReclassification(requestId, action, storefrontPhotoUrl)
      );
    } finally {
      if (shouldClearBusyToken(respondReclassTokenRef.current, token)) {
        setRespondingReclassId(null);
      }
    }
  };

  const onbRequiresStorefront = requiresStorefrontForProviderType(onbProviderType);

  const handleDetectOnboardingGps = () => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.geolocation ||
      typeof navigator.geolocation.getCurrentPosition !== 'function'
    ) {
      setOnbGpsStatus('unsupported');
      return;
    }
    setOnbGpsStatus('loading');
    try {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          setOnbGpsCoords({
            lat: Number(pos.coords.latitude.toFixed(6)),
            lng: Number(pos.coords.longitude.toFixed(6)),
          });
          setOnbGpsStatus('success');
        },
        (err) => {
          setOnbGpsStatus(err && err.code === 1 ? 'denied' : 'error');
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
      );
    } catch {
      setOnbGpsStatus('error');
    }
  };

  const handleToggleOnbRegion = (regionId: string) => {
    setOnbRegionIds((prev) => {
      const next = prev.includes(regionId)
        ? prev.filter((id) => id !== regionId)
        : [...prev, regionId];
      if (next.length === 0) return prev;
      return next;
    });
  };

  const handleActivateProviderSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onActivateCloudProvider || !signedInUser) return;
    setOnbError(null);

    if (onbDisplayName.trim().length < 2) {
      setOnbError(isAr ? 'أدخل الاسم التجاري أو المهني (حرفين على الأقل).' : 'Enter your display name (2+ chars).');
      return;
    }
    if (!/^(\+?20|0)?1[0125][0-9]{8}$/.test(onbPhone.trim())) {
      setOnbError(
        isAr
          ? 'أدخل رقم هاتف مصري صحيح مكون من 11 رقماً (مثل 01012345678).'
          : 'Enter a valid Egyptian mobile number (e.g. 01012345678).'
      );
      return;
    }
    if (onbAddress.trim().length < 4) {
      setOnbError(isAr ? 'أدخل العنوان التفصيلي للعمل أو السكن.' : 'Enter your base work address (4+ chars).');
      return;
    }
    if (!onbIdFront.trim() || !onbIdBack.trim()) {
      setOnbError(
        isAr
          ? 'يرجى رفع صورتي وجه وظهر البطاقة الشخصية لإتمام التوثيق.'
          : 'National ID front and back photos are required for KYC verification.'
      );
      return;
    }
    if (onbIdFront.startsWith('data:image/') || onbIdBack.startsWith('data:image/') || onbStorefront.startsWith('data:image/')) {
      setOnbError(
        isAr
          ? 'تعذر رفع الصور إلى التخزين السحابي؛ تأكد من رفع الصور على Firebase Storage أو إدخال رابط صالح.'
          : 'Cloud upload is required instead of local preview data URLs. Please retry uploading to Firebase Storage.'
      );
      return;
    }
    if (onbRequiresStorefront && onbStorefront.trim().length < 3) {
      setOnbError(
        isAr
          ? 'صورة واجهة المحل أو المعرض إلزامية لنوع النشاط المختار.'
          : 'Storefront photo evidence is required for Shop/Store, Trader, or Hybrid accounts.'
      );
      return;
    }

    const fallbackCenter =
      state.regions.find((r) => r.id === onbRegionIds[0])?.center ??
      state.regions[0]?.center ?? { lat: 29.9602, lng: 31.2569 };
    const effectiveCoords = onbGpsCoords ?? fallbackCenter;

    setOnbBusy(true);
    try {
      const res = await onActivateCloudProvider({
        displayName: onbDisplayName.trim(),
        phone: onbPhone.trim(),
        providerType: onbProviderType,
        activityType: onbActivityType,
        primaryCategoryId: onbPrimaryCatId,
        secondaryCategoryIds: [],
        workRegionIds: onbRegionIds,
        baseAddress: onbAddress.trim(),
        lat: effectiveCoords.lat,
        lng: effectiveCoords.lng,
        customMatchRadiusMeters: onbRadius,
        nationalIdFrontUrl: onbIdFront.trim(),
        nationalIdBackUrl: onbIdBack.trim(),
        storefrontPhotoUrl: onbStorefront.trim() || undefined,
      });
      if (!res.ok) {
        setOnbError(res.message || (isAr ? 'تعذر حفظ بيانات مقدم الخدمة.' : 'Could not activate provider profile.'));
        return;
      }
      setShowOnboardingForm(false);
    } finally {
      setOnbBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Real Firebase Auth Provider Onboarding / KYC Submission */}
      {signedInUser && !hasCloudProviderProfile && (
        <section
          data-testid="provider-cloud-onboarding"
          className="bg-white border-2 border-[#0F766E]/30 rounded-xl p-5 space-y-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <h2 className="text-base font-bold text-[#14171A]">
                {isAr
                  ? 'تفعيل حسابك الحقيقي كمقدم خدمة (التحقق KYC)'
                  : 'Activate Your Real Provider Profile (KYC Verification)'}
              </h2>
              <p className="text-xs text-stone-600 leading-relaxed max-w-2xl">
                {isAr
                  ? `حسابك المسجل (${signedInUser.email}) يعمل حالياً كعميل فقط. سجّل بياناتك ومستندات البطاقة هنا لإرسال طلب التوثيق للإدارة وظهورك في قائمة المراجعة.`
                  : `Your signed-in account (${signedInUser.email}) is currently Customer-only. Submit your provider profile & KYC documents to enter the Admin Profile Review queue.`}
              </p>
            </div>
            <button
              type="button"
              data-testid="toggle-provider-onboarding-btn"
              onClick={() => setShowOnboardingForm((v) => !v)}
              className="min-h-[36px] px-3.5 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg whitespace-nowrap"
            >
              {showOnboardingForm
                ? isAr
                  ? 'إخفاء نموذج التسجيل'
                  : 'Hide Activation Form'
                : isAr
                ? 'تفعيل حساب مقدم الخدمة الآن'
                : 'Activate Provider Account'}
            </button>
          </div>

          {(showOnboardingForm || provider.id !== signedInUser.uid) && (
            <form onSubmit={(e) => void handleActivateProviderSubmit(e)} className="pt-4 border-t border-stone-200 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div>
                  <label htmlFor="onb-display-name" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'الاسم التجاري / المهني' : 'Business / Display Name'} *
                  </label>
                  <input
                    id="onb-display-name"
                    type="text"
                    required
                    value={onbDisplayName}
                    onChange={(e) => setOnbDisplayName(e.target.value)}
                    placeholder={isAr ? 'ورشة النور للسباكة' : 'El-Nour Plumbing'}
                    className="w-full min-h-[38px] px-3 py-1.5 text-xs border border-stone-300 rounded-lg"
                  />
                </div>
                <div>
                  <label htmlFor="onb-phone" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'رقم الموبايل المصري' : 'Egyptian Mobile Number'} *
                  </label>
                  <input
                    id="onb-phone"
                    type="tel"
                    dir="ltr"
                    required
                    value={onbPhone}
                    onChange={(e) => setOnbPhone(e.target.value)}
                    placeholder="01012345678"
                    className="w-full min-h-[38px] px-3 py-1.5 text-xs font-mono-num border border-stone-300 rounded-lg"
                  />
                </div>
                <div>
                  <label htmlFor="onb-primary-cat" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'التخصص الرئيسي' : 'Primary Category'} *
                  </label>
                  <select
                    id="onb-primary-cat"
                    value={onbPrimaryCatId}
                    onChange={(e) => setOnbPrimaryCatId(e.target.value)}
                    className="w-full min-h-[38px] px-3 py-1.5 text-xs bg-white border border-stone-300 rounded-lg"
                  >
                    {activeOnboardingCategories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {isAr ? c.nameAr : c.nameEn}
                      </option>
                    ))}
                  </select>
                  {onbSelectedCat && (
                    <div className="mt-2">
                      <TradeGuidanceCard
                        category={onbSelectedCat}
                        locale={locale}
                        compact
                        testId="provider-onboarding-trade-guidance"
                      />
                    </div>
                  )}
                </div>
                <div>
                  <label htmlFor="onb-radius" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr
                      ? `نطاق التغطية (${Math.min(onbRadius, maxOnbRadiusMeters)} م)`
                      : `Match Radius (${Math.min(onbRadius, maxOnbRadiusMeters)} m)`}
                  </label>
                  <input
                    id="onb-radius"
                    type="range"
                    min={300}
                    max={maxOnbRadiusMeters}
                    step={100}
                    value={Math.min(onbRadius, maxOnbRadiusMeters)}
                    onChange={(e) =>
                      setOnbRadius(
                        clampProviderRadiusForWalkingDelivery({
                          radiusMeters: Number(e.target.value),
                          primaryCategoryId: onbPrimaryCatId,
                          walkingSettings,
                        })
                      )
                    }
                    className="w-full mt-2 accent-[#0F766E]"
                  />
                  {isOnboardingWalking && (
                    <p
                      data-testid="onb-walking-radius-cap"
                      className="text-[11px] text-[#0F766E] font-medium mt-1"
                    >
                      {isAr
                        ? `الحد الأقصى لنطاق توصيل المشي حالياً: ${walkingSettings.maxRadiusMeters} متر.`
                        : `Current Walking Delivery maximum radius cap: ${walkingSettings.maxRadiusMeters} m.`}
                    </p>
                  )}
                </div>
              </div>

              {/* Dynamic Provider Mode Selection filtered by Selected Category Applicability */}
              <div className="space-y-2">
                <p className="text-xs font-semibold text-stone-700">
                  {isAr ? 'اختر طريقة شغلك في هذا التخصص' : 'Choose Your Account Mode for This Specialty'} *
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  {onbAllowedModes.map((mode) => {
                    const selected =
                      onbProviderType === mode.providerType &&
                      onbActivityType === mode.activityType;
                    return (
                      <button
                        key={mode.providerType}
                        type="button"
                        data-testid={`onb-mode-${mode.providerType}`}
                        aria-pressed={selected}
                        onClick={() => {
                          setOnbProviderType(mode.providerType);
                          setOnbActivityType(mode.activityType);
                        }}
                        className={`text-start p-3 rounded-xl border transition-colors ${
                          selected
                            ? 'bg-teal-50/80 border-[#0F766E] ring-1 ring-[#0F766E]/30'
                            : 'bg-white border-stone-200 hover:bg-stone-50'
                        }`}
                      >
                        <p className="text-xs font-bold text-[#14171A]">
                          {isAr ? mode.labelAr : mode.labelEn}
                        </p>
                        <p className="text-[11px] text-stone-500 mt-1 leading-relaxed">
                          {isAr ? mode.descriptionAr : mode.descriptionEn}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                <div className="sm:col-span-2">
                  <label htmlFor="onb-address" className="block text-xs font-semibold text-stone-700 mb-1">
                    {isAr ? 'العنوان الأساسي التفصيلي' : 'Base Street Address'} *
                  </label>
                  <input
                    id="onb-address"
                    type="text"
                    required
                    value={onbAddress}
                    onChange={(e) => setOnbAddress(e.target.value)}
                    placeholder={isAr ? 'شارع 9، المعادي، القاهرة' : 'Street 9, Maadi, Cairo'}
                    className="w-full min-h-[38px] px-3 py-1.5 text-xs border border-stone-300 rounded-lg"
                  />
                </div>
                <div>
                  <button
                    type="button"
                    data-testid="provider-onb-gps-btn"
                    onClick={handleDetectOnboardingGps}
                    disabled={onbGpsStatus === 'loading'}
                    className="w-full min-h-[38px] px-3 py-1.5 text-xs font-semibold rounded-lg border border-[#0F766E]/40 bg-teal-50/70 text-[#0F766E] hover:bg-teal-100/70 inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-60"
                  >
                    {onbGpsStatus === 'loading' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Crosshair className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {isAr ? 'تحديد موقعي الحالي تلقائياً (GPS)' : 'Detect My Location (GPS)'}
                    </span>
                  </button>
                  {onbGpsStatus === 'success' && (
                    <p className="text-[11px] text-[#15803D] font-medium mt-1">
                      {isAr ? 'تم تحديد موقع المحل/الورشة بدقة.' : 'Exact GPS location captured.'}
                    </p>
                  )}
                  {(onbGpsStatus === 'denied' || onbGpsStatus === 'unsupported' || onbGpsStatus === 'error') && (
                    <p className="text-[11px] text-[#B45309] mt-1">
                      {isAr
                        ? 'سيتم استخدام مركز المنطقة المختارة تلقائياً.'
                        : 'Using selected work region center automatically.'}
                    </p>
                  )}
                </div>
              </div>

              <div className="space-y-1.5">
                <p className="text-xs font-semibold text-stone-700">
                  {isAr ? 'مناطق العمل المطلوب تغطيتها' : 'Work Regions'} *
                </p>
                <div className="flex flex-wrap gap-2">
                  {state.regions.map((reg) => {
                    const checked = onbRegionIds.includes(reg.id);
                    return (
                      <label
                        key={reg.id}
                        className={`px-3 py-1.5 rounded-lg border text-xs cursor-pointer inline-flex items-center gap-1.5 ${
                          checked
                            ? 'bg-teal-50 border-[#0F766E] text-[#0F766E] font-semibold'
                            : 'bg-white border-stone-200 text-stone-700'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleToggleOnbRegion(reg.id)}
                          className="accent-[#0F766E]"
                        />
                        <span>{isAr ? reg.nameAr : reg.nameEn}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-stone-100">
                <ImageUploadField
                  id="onb-id-front"
                  label={`${isAr ? 'صورة وجه البطاقة الشخصية' : 'National ID Front'} *`}
                  value={onbIdFront}
                  onChange={setOnbIdFront}
                  category="kyc"
                  docKey="national_id_front_url"
                  locale={locale}
                />
                <ImageUploadField
                  id="onb-id-back"
                  label={`${isAr ? 'صورة ظهر البطاقة الشخصية' : 'National ID Back'} *`}
                  value={onbIdBack}
                  onChange={setOnbIdBack}
                  category="kyc"
                  docKey="national_id_back_url"
                  locale={locale}
                />
              </div>

              <ImageUploadField
                id="onb-storefront"
                label={`${isAr ? 'صورة واجهة المحل / الورشة' : 'Storefront Photo'}${onbRequiresStorefront ? ' *' : isAr ? ' (اختياري)' : ' (Optional)'}`}
                value={onbStorefront}
                onChange={setOnbStorefront}
                category="storefront"
                docKey="storefront_photo_url"
                locale={locale}
              />

              {onbError && (
                <p className="text-xs font-semibold text-[#B91C1C]" role="alert">
                  {onbError}
                </p>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="submit"
                  data-testid="submit-provider-onboarding"
                  disabled={onbBusy}
                  className="min-h-[40px] px-5 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 whitespace-nowrap"
                >
                  {onbBusy
                    ? isAr
                      ? 'جاري إرسال طلب التوثيق...'
                      : 'Submitting KYC...'
                    : isAr
                    ? 'إرسال طلب التفعيل والمراجعة'
                    : 'Submit Provider Profile for KYC Review'}
                </button>
              </div>
            </form>
          )}
        </section>
      )}
      {/* Account Suspension Notice */}
      {isSuspended && (
        <div
          role="alert"
          className="bg-red-50/80 border border-red-200 rounded-xl p-4 flex items-start gap-3"
        >
          <ShieldAlert className="w-5 h-5 text-[#B91C1C] shrink-0 mt-0.5" />
          <div className="space-y-1">
            <h2 className="text-sm font-bold text-[#B91C1C]">
              {isAr ? 'حساب مقدم الخدمة معلق مؤقتاً' : 'Provider Account Suspended'}
            </h2>
            <p className="text-xs text-stone-700">{provider.suspensionReasonVisible}</p>
          </div>
        </div>
      )}

      {/* Guided KYC Correction Banner */}
      {openCorrectionTask ? (
        <section
          data-testid="provider-correction-panel"
          className="bg-amber-50/80 border border-amber-300 rounded-xl p-5 space-y-4"
        >
          <div>
            <p className="text-xs font-mono-num text-[#B45309] font-semibold">
              {isAr
                ? `مهمة تصحيح التوثيق · الجولة ${provider.reviewRound}`
                : `KYC Correction Task · Review Round ${provider.reviewRound}`}
            </p>
            <h2 className="text-base font-bold text-[#14171A] mt-0.5">
              {isAr
                ? 'مطلوب تعديل الحقول التالية فقط لإتمام المراجعة'
                : 'Please Update the Requested Fields to Complete Verification'}
            </h2>
            {openCorrectionTask.adminNote && (
              <p className="text-xs text-stone-700 mt-1">{openCorrectionTask.adminNote}</p>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {(Object.entries(openCorrectionTask.requestedFields) as Array<[CorrectionFieldKey, string]>).map(
              ([fieldKey, reason]) => (
                <div key={fieldKey} className="bg-white border border-amber-200 rounded-lg p-3.5 space-y-2">
                  <label
                    htmlFor={`corr-${fieldKey}`}
                    className="block text-xs font-bold text-[#14171A]"
                  >
                    {labelCorrectionField(fieldKey, locale)}
                  </label>
                  <p className="text-xs text-[#B45309]">{reason}</p>
                  {fieldKey === 'base_location_address' && (
                    <input
                      id={`corr-${fieldKey}`}
                      type="text"
                      value={corrAddress}
                      onChange={(e) => setCorrAddress(e.target.value)}
                      className="w-full min-h-[38px] px-3 py-1.5 text-sm border border-stone-300 rounded-lg"
                    />
                  )}
                  {fieldKey === 'national_id_front_url' && (
                    <ImageUploadField
                      id={`corr-${fieldKey}`}
                      label={isAr ? 'صورة وجه البطاقة' : 'National ID Front'}
                      value={corrFrontUrl}
                      onChange={setCorrFrontUrl}
                      category="kyc"
                      docKey="national_id_front_url"
                      locale={locale}
                      disabled={isSuspended || isCorrectionBusy}
                    />
                  )}
                  {fieldKey === 'national_id_back_url' && (
                    <ImageUploadField
                      id={`corr-${fieldKey}`}
                      label={isAr ? 'صورة ظهر البطاقة' : 'National ID Back'}
                      value={corrBackUrl}
                      onChange={setCorrBackUrl}
                      category="kyc"
                      docKey="national_id_back_url"
                      locale={locale}
                      disabled={isSuspended || isCorrectionBusy}
                    />
                  )}
                  {fieldKey === 'storefront_photo_url' && (
                    <ImageUploadField
                      id={`corr-${fieldKey}`}
                      label={isAr ? 'صورة واجهة المحل / الورشة' : 'Storefront Photo'}
                      value={corrStorefrontUrl}
                      onChange={setCorrStorefrontUrl}
                      category="storefront"
                      docKey="storefront_photo_url"
                      locale={locale}
                      disabled={isSuspended || isCorrectionBusy}
                    />
                  )}
                  {fieldKey === 'base_location' && (
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label htmlFor="corr-lat" className="block text-[11px] text-stone-500 mb-0.5">
                          {isAr ? 'خط العرض (Lat)' : 'Latitude'}
                        </label>
                        <input
                          id="corr-lat"
                          type="number"
                          step="0.0001"
                          value={corrLat}
                          onChange={(e) => setCorrLat(e.target.value)}
                          className="w-full min-h-[36px] px-2.5 py-1 text-xs font-mono-num border border-stone-300 rounded-lg"
                        />
                      </div>
                      <div>
                        <label htmlFor="corr-lng" className="block text-[11px] text-stone-500 mb-0.5">
                          {isAr ? 'خط الطول (Lng)' : 'Longitude'}
                        </label>
                        <input
                          id="corr-lng"
                          type="number"
                          step="0.0001"
                          value={corrLng}
                          onChange={(e) => setCorrLng(e.target.value)}
                          className="w-full min-h-[36px] px-2.5 py-1 text-xs font-mono-num border border-stone-300 rounded-lg"
                        />
                      </div>
                    </div>
                  )}
                </div>
              )
            )}
          </div>

          {corrError && (
            <div
              role="alert"
              data-testid="provider-correction-error"
              className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs font-medium text-[#B91C1C]"
            >
              {corrError}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            {(() => {
              const submitCorrectionAction = async (mode: 'SAVE' | 'RESUBMIT') => {
                if (isCorrectionBusy) return;
                const latStr = corrLat.trim();
                const lngStr = corrLng.trim();
                const requiresBaseLocation = Boolean(openCorrectionTask.requestedFields.base_location);

                let parsedBaseLocation: { lat: number; lng: number } | undefined;
                if (latStr !== '' || lngStr !== '') {
                  const latNum = latStr !== '' ? Number(latStr) : Number.NaN;
                  const lngNum = lngStr !== '' ? Number(lngStr) : Number.NaN;
                  if (
                    !Number.isFinite(latNum) ||
                    !Number.isFinite(lngNum) ||
                    latNum < -90 ||
                    latNum > 90 ||
                    lngNum < -180 ||
                    lngNum > 180
                  ) {
                    setCorrError(
                      isAr
                        ? 'يرجى إدخال إحداثيات جغرافية صالحة (خط العرض بين -90 و 90 وخط الطول بين -180 و 180).'
                        : 'Please enter valid coordinates (latitude -90 to 90 and longitude -180 to 180).'
                    );
                    return;
                  }
                  parsedBaseLocation = { lat: latNum, lng: lngNum };
                } else if (requiresBaseLocation && mode === 'RESUBMIT') {
                  setCorrError(
                    isAr
                      ? 'إحداثيات الموقع الأساسي مطلوبة قبل إعادة الإرسال للمراجعة.'
                      : 'Valid base location coordinates are required before resubmitting for review.'
                  );
                  return;
                }

                setCorrError(null);
                setIsCorrectionBusy(true);
                try {
                  await onHandleCorrection(mode, {
                    baseLocationAddress: corrAddress,
                    ...(parsedBaseLocation ? { baseLocation: parsedBaseLocation } : {}),
                    nationalIdFrontUrl: corrFrontUrl,
                    nationalIdBackUrl: corrBackUrl,
                    ...(corrStorefrontUrl ? { storefrontPhotoUrl: corrStorefrontUrl } : {}),
                  });
                } finally {
                  setIsCorrectionBusy(false);
                }
              };

              return (
                <>
                  <button
                    type="button"
                    disabled={isSuspended || isCorrectionBusy}
                    onClick={() => void submitCorrectionAction('SAVE')}
                    className="min-h-[38px] px-4 py-2 text-xs font-semibold text-stone-800 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg disabled:opacity-40 whitespace-nowrap"
                  >
                    {isAr ? 'حفظ التعديلات كمسودة' : 'Save Correction Draft'}
                  </button>
                  <button
                    type="button"
                    disabled={isSuspended || isCorrectionBusy}
                    onClick={() => void submitCorrectionAction('RESUBMIT')}
                    className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 whitespace-nowrap"
                  >
                    {isCorrectionBusy
                      ? isAr
                        ? 'جاري الإرسال...'
                        : 'Submitting...'
                      : isAr
                      ? 'إعادة الإرسال للمراجعة'
                      : 'Resubmit for Review'}
                  </button>
                </>
              );
            })()}
          </div>
        </section>
      ) : provider.kycStatus === 'REJECTED' ? (
        <section
          data-testid="provider-rejected-kyc-panel"
          className="bg-red-50/70 border border-red-200 rounded-xl p-5 space-y-4"
        >
          <div className="space-y-1">
            <p className="text-xs font-mono-num text-[#B91C1C] font-semibold">
              {isAr
                ? `ملف التوثيق مرفوض · الجولة ${provider.reviewRound}`
                : `KYC Verification Rejected · Review Round ${provider.reviewRound}`}
            </p>
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr
                ? 'حدّث بياناتك ومستنداتك ثم أعد إرسال الطلب للمراجعة'
                : 'Update Your Details & Documents, Then Resubmit for Review'}
            </h2>
            {provider.kycRejectionReason && (
              <p className="text-xs text-[#B91C1C]">
                {isAr ? 'سبب الرفض:' : 'Rejection reason:'} {provider.kycRejectionReason}
              </p>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="bg-white border border-red-200 rounded-lg p-3.5 space-y-2 md:col-span-2">
              <label htmlFor="rej-base-address" className="block text-xs font-bold text-[#14171A]">
                {isAr ? 'العنوان الأساسي التفصيلي' : 'Base Street Address'}
              </label>
              <input
                id="rej-base-address"
                type="text"
                value={corrAddress}
                disabled={isSuspended || isCorrectionBusy}
                onChange={(e) => {
                  setCorrAddress(e.target.value);
                  setCorrError(null);
                }}
                className="w-full min-h-[38px] px-3 py-1.5 text-sm border border-stone-300 rounded-lg"
              />
            </div>

            <div className="bg-white border border-red-200 rounded-lg p-3.5">
              <ImageUploadField
                id="rej-id-front"
                label={`${isAr ? 'صورة وجه البطاقة الشخصية' : 'National ID Front'} *`}
                value={corrFrontUrl}
                onChange={(val) => {
                  setCorrFrontUrl(val);
                  setCorrError(null);
                }}
                category="kyc"
                docKey="national_id_front_url"
                locale={locale}
                disabled={isSuspended || isCorrectionBusy}
              />
            </div>

            <div className="bg-white border border-red-200 rounded-lg p-3.5">
              <ImageUploadField
                id="rej-id-back"
                label={`${isAr ? 'صورة ظهر البطاقة الشخصية' : 'National ID Back'} *`}
                value={corrBackUrl}
                onChange={(val) => {
                  setCorrBackUrl(val);
                  setCorrError(null);
                }}
                category="kyc"
                docKey="national_id_back_url"
                locale={locale}
                disabled={isSuspended || isCorrectionBusy}
              />
            </div>

            {requiresStorefrontForProviderType(provider.providerType) && (
              <div className="bg-white border border-red-200 rounded-lg p-3.5 md:col-span-2">
                <ImageUploadField
                  id="rej-storefront"
                  label={`${isAr ? 'صورة واجهة المحل / الورشة' : 'Storefront Photo'} *`}
                  value={corrStorefrontUrl}
                  onChange={(val) => {
                    setCorrStorefrontUrl(val);
                    setCorrError(null);
                  }}
                  category="storefront"
                  docKey="storefront_photo_url"
                  locale={locale}
                  disabled={isSuspended || isCorrectionBusy}
                />
              </div>
            )}
          </div>

          {corrError && (
            <p className="text-xs font-semibold text-[#B91C1C]" role="alert">
              {corrError}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-end gap-3">
            <button
              type="button"
              data-testid="provider-rejected-resubmit-btn"
              disabled={isSuspended || isCorrectionBusy}
              onClick={async () => {
                if (isCorrectionBusy) return;
                setCorrError(null);
                if (corrAddress.trim().length < 3) {
                  setCorrError(
                    isAr ? 'أدخل العنوان التفصيلي (3 أحرف على الأقل).' : 'Enter base address (3+ chars).'
                  );
                  return;
                }
                if (!corrFrontUrl.trim() || !corrBackUrl.trim()) {
                  setCorrError(
                    isAr
                      ? 'صورتا وجه وظهر البطاقة مطلوبتان لإعادة الإرسال.'
                      : 'Both National ID front and back photos are required.'
                  );
                  return;
                }
                if (
                  requiresStorefrontForProviderType(provider.providerType) &&
                  corrStorefrontUrl.trim().length < 3
                ) {
                  setCorrError(
                    isAr
                      ? 'صورة واجهة المحل مطلوبة لهذا النوع من الحسابات.'
                      : 'Storefront photo is required for this account type.'
                  );
                  return;
                }
                if (
                  isViewingSignedInProvider &&
                  (corrFrontUrl.startsWith('data:image/') ||
                    corrBackUrl.startsWith('data:image/') ||
                    corrStorefrontUrl.startsWith('data:image/'))
                ) {
                  setCorrError(
                    isAr
                      ? 'يرجى رفع الصور إلى التخزين السحابي قبل إعادة الإرسال.'
                      : 'Please upload photos to cloud storage before resubmitting.'
                  );
                  return;
                }
                setIsCorrectionBusy(true);
                try {
                  await onHandleCorrection('RESUBMIT', {
                    baseLocationAddress: corrAddress.trim(),
                    nationalIdFrontUrl: corrFrontUrl.trim(),
                    nationalIdBackUrl: corrBackUrl.trim(),
                    ...(corrStorefrontUrl.trim()
                      ? { storefrontPhotoUrl: corrStorefrontUrl.trim() }
                      : {}),
                  });
                } finally {
                  setIsCorrectionBusy(false);
                }
              }}
              className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 whitespace-nowrap"
            >
              {isCorrectionBusy
                ? isAr
                  ? 'جاري الإرسال...'
                  : 'Resubmitting...'
                : isAr
                ? 'إعادة الإرسال للمراجعة'
                : 'Resubmit for Review'}
            </button>
          </div>
        </section>
      ) : null}

      {/* Admin-Initiated Reclassification Confirmation Banner */}
      {awaitingReclassRequests.map((req) => {
        const reqNeedsStorefront = requiresStorefrontForProviderType(req.targetProviderType);
        const effectiveReclassStorefront = (
          reclassStorefrontByReq[req.id] ??
          provider.storefrontPhotoUrl ??
          ''
        ).trim();
        const missingRequiredStorefront = reqNeedsStorefront && effectiveReclassStorefront.length < 3;
        return (
          <section
            key={req.id}
            data-testid={`awaiting-reclass-banner-${req.id}`}
            className="bg-stone-50 border border-stone-300 rounded-xl p-4 space-y-3"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-1">
                <h3 className="text-sm font-bold text-[#14171A]">
                  {isAr
                    ? 'طلب إعادة تصنيف مقترح من إدارة المنصة'
                    : 'Admin-Initiated Reclassification Awaiting Confirmation'}
                </h3>
                <p className="text-xs text-stone-600">
                  {labelProviderType(req.targetProviderType, locale)} ·{' '}
                  {labelActivityType(req.targetActivityType, locale)} — {req.reason}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={missingRequiredStorefront || Boolean(respondingReclassId)}
                  onClick={() =>
                    void handleRespondReclassificationClick(
                      req.id,
                      'CONFIRM',
                      effectiveReclassStorefront || undefined
                    )
                  }
                  className="min-h-[36px] px-3.5 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg whitespace-nowrap disabled:opacity-40"
                >
                  {respondingReclassId === req.id
                    ? isAr
                      ? 'جارٍ الإرسال...'
                      : 'Submitting...'
                    : isAr
                    ? 'تأكيد وإرسال للاعتماد'
                    : 'Confirm'}
                </button>
                <button
                  type="button"
                  disabled={Boolean(respondingReclassId)}
                  onClick={() => void handleRespondReclassificationClick(req.id, 'DECLINE')}
                  className="min-h-[36px] px-3.5 py-1.5 text-xs font-semibold text-[#B91C1C] bg-white border border-red-200 hover:bg-red-50 rounded-lg whitespace-nowrap disabled:opacity-40"
                >
                  {isAr ? 'رفض' : 'Decline'}
                </button>
              </div>
            </div>

            {reqNeedsStorefront && (
              <div className="bg-white border border-stone-200 rounded-lg p-3 space-y-2">
                <ImageUploadField
                  id={`awaiting-reclass-storefront-${req.id}`}
                  label={`${isAr ? 'صورة واجهة المحل / المعرض' : 'Storefront Photo Evidence'} *`}
                  value={effectiveReclassStorefront}
                  onChange={(nextUrl) =>
                    setReclassStorefrontByReq((prev) => ({
                      ...prev,
                      [req.id]: nextUrl,
                    }))
                  }
                  category="storefront"
                  docKey="storefront_photo_url"
                  locale={locale}
                  disabled={isSuspended}
                />
                {missingRequiredStorefront && (
                  <p className="text-[11px] text-[#B45309]">
                    {isAr
                      ? 'يجب إرفاق صورة واجهة المحل قبل تأكيد التحويل إلى هذا النوع.'
                      : 'Storefront photo evidence is required before confirming this account type.'}
                  </p>
                )}
              </div>
            )}
          </section>
        );
      })}

      {/* Provider Free-Match Gift Banner */}
      {!isSuspended && activeProviderGifts.length > 0 && (
        <div
          role="status"
          data-testid="provider-gift-banner"
          className="bg-emerald-50/90 border border-emerald-200 rounded-xl px-4 py-3.5 flex flex-wrap items-center justify-between gap-3"
        >
          <p className="text-sm font-bold text-[#14532D]">
            {isAr
              ? activeProviderGifts.length === 1
                ? `🎁 هدية لك! يمكنك استقبال طلب واحد مجانًا حتى ${soonestGiftDateLabel}.`
                : `🎁 هدية لك! يمكنك استقبال ${activeProviderGifts.length} طلبات مجانًا حتى ${soonestGiftDateLabel}.`
              : activeProviderGifts.length === 1
              ? `🎁 A gift for you! You can accept 1 free job request until ${soonestGiftDateLabel}.`
              : `🎁 A gift for you! You can accept ${activeProviderGifts.length} free job requests until ${soonestGiftDateLabel}.`}
          </p>
          <span className="text-xs font-medium text-[#15803D]">
            {isAr
              ? 'يُطبّق تلقائياً عند قبول الطلب دون خصم من محفظتك النقدية'
              : 'Applied automatically on acceptance with 0 EGP deducted from your cash wallet'}
          </span>
        </div>
      )}

      {/* Operational Header Bar & Availability Toggle */}
      <div className="bg-white border border-stone-200 rounded-xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
            <span className={`font-bold ${statusColorClass(provider.kycStatus)}`} data-testid="provider-kyc-status">
              {labelKycStatus(provider.kycStatus, locale)}
            </span>
            <span aria-hidden="true">·</span>
            <span>{labelProviderType(provider.providerType, locale)}</span>
            <span aria-hidden="true">·</span>
            <span>{isAr ? primaryCat?.nameAr : primaryCat?.nameEn}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono-num">
              {isAr ? 'نطاق' : 'Radius'} {provider.customMatchRadiusMeters}
              {isAr ? ' م' : 'm'}
            </span>
            {provider.ratingCount > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1 font-mono-num text-[#B45309] font-semibold">
                  <Star className="w-3.5 h-3.5 fill-current" />
                  {provider.ratingAverage} ({provider.ratingCount})
                </span>
              </>
            )}
          </div>
          {provider.kycDelayReason && (
            <p className="text-xs text-[#B45309]">
              {isAr ? 'ملاحظة تأخير المراجعة' : 'Review delay note'}: {provider.kycDelayReason}
            </p>
          )}
          {provider.kycRejectionReason && (
            <p className="text-xs text-[#B91C1C]">
              {isAr ? 'سبب قرار التوثيق' : 'KYC decision reason'}: {provider.kycRejectionReason}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-4 shrink-0">
          <div className="flex items-center gap-3 text-xs text-stone-600">
            <span>
              {isAr ? 'المتاح' : 'Available'}:{' '}
              <strong className="font-mono-num text-[#14171A]">
                {formatEgp(
                  isViewingSignedInProvider && cloudWalletBalance
                    ? cloudWalletBalance.availableBalance
                    : wallet.availableBalanceEgp,
                  locale
                )}
              </strong>
            </span>
            {activeProviderGifts.length > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[#15803D] font-semibold">
                  {isAr
                    ? `${activeProviderGifts.length} هدية استقبال مجاني`
                    : `${activeProviderGifts.length} free match gift`}
                </span>
              </>
            )}
          </div>
          <div
            role="group"
            aria-label={isAr ? 'حالة استقبال الطلبات' : 'Job availability status'}
            aria-busy={isUpdatingAvailability}
            data-testid="provider-availability-toggle"
            className="inline-flex w-full sm:w-auto max-w-full items-stretch p-1 rounded-xl bg-stone-100 border border-stone-200 gap-1"
          >
            {(() => {
              const isAvailabilityDisabled =
                isSuspended || provider.kycStatus !== 'APPROVED' || isUpdatingAvailability;
              const handleSelectAvailability = async (targetAvailable: boolean) => {
                if (
                  isAvailabilityDisabled ||
                  availabilityUpdateInFlightRef.current ||
                  provider.isAvailable === targetAvailable
                ) {
                  return;
                }
                availabilityUpdateInFlightRef.current = true;
                setIsUpdatingAvailability(true);
                try {
                  await onUpdateProfile({ isAvailable: targetAvailable });
                } finally {
                  availabilityUpdateInFlightRef.current = false;
                  setIsUpdatingAvailability(false);
                }
              };

              return (
                <>
                  <button
                    type="button"
                    data-testid="provider-availability-available-btn"
                    aria-pressed={provider.isAvailable}
                    aria-busy={isUpdatingAvailability}
                    disabled={isAvailabilityDisabled}
                    onClick={() => void handleSelectAvailability(true)}
                    className={`flex-1 sm:flex-initial min-h-[38px] px-3 sm:px-3.5 py-2 text-xs rounded-lg text-center leading-snug sm:whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed ${
                      provider.isAvailable
                        ? 'bg-emerald-700 text-white font-bold shadow-xs'
                        : 'bg-transparent text-stone-600 font-medium hover:text-stone-900 hover:bg-stone-200/60'
                    }`}
                  >
                    {isAr ? 'متاح لاستقبال الطلبات' : 'Available for Jobs'}
                  </button>
                  <button
                    type="button"
                    data-testid="provider-availability-unavailable-btn"
                    aria-pressed={!provider.isAvailable}
                    aria-busy={isUpdatingAvailability}
                    disabled={isAvailabilityDisabled}
                    onClick={() => void handleSelectAvailability(false)}
                    className={`flex-1 sm:flex-initial min-h-[38px] px-3 sm:px-3.5 py-2 text-xs rounded-lg text-center leading-snug sm:whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-slate-700 disabled:opacity-50 disabled:cursor-not-allowed ${
                      !provider.isAvailable
                        ? 'bg-slate-700 text-white font-bold shadow-xs'
                        : 'bg-transparent text-stone-600 font-medium hover:text-stone-900 hover:bg-stone-200/60'
                    }`}
                  >
                    {isAr ? 'غير متاح لاستقبال الطلبات' : 'Unavailable'}
                  </button>
                </>
              );
            })()}
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div
        data-testid="provider-subnav"
        className="flex flex-nowrap sm:flex-wrap items-center gap-1 p-1.5 bg-stone-200/70 rounded-lg w-fit max-w-full overflow-x-auto"
      >
        <button
          type="button"
          onClick={() => onTabChange('feed')}
          className={`shrink-0 min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
            activeTab === 'feed'
              ? 'bg-white text-[#14171A] shadow-xs'
              : 'text-stone-600 hover:text-[#14171A]'
          }`}
        >
          {isAr ? 'الطلبات المتاحة' : 'Live Job Feed'} (
          <span className="font-mono-num">{feedItems.length}</span>)
        </button>
        <button
          type="button"
          onClick={() => onTabChange('matches')}
          className={`shrink-0 min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
            activeTab === 'matches'
              ? 'bg-white text-[#14171A] shadow-xs'
              : 'text-stone-600 hover:text-[#14171A]'
          }`}
        >
          {isAr ? 'مطابقاتي والمحادثات' : 'Matches & Chat'} (
          <span className="font-mono-num">{myMatches.length}</span>)
        </button>
        <button
          type="button"
          onClick={() => onTabChange('profile')}
          className={`shrink-0 min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
            activeTab === 'profile'
              ? 'bg-white text-[#14171A] shadow-xs'
              : 'text-stone-600 hover:text-[#14171A]'
          }`}
        >
          {isAr ? 'النطاق والفئات والخدمات' : 'Radius, Categories & Services'}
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
          data-testid="provider-tab-account"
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
          data-testid="provider-tab-support"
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

      {/* TAB 1: Live Broadcast Discovery Feed */}
      {activeTab === 'feed' && (
        <div className="space-y-4">
          {isViewingSignedInProvider && onRefreshCloudState && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-stone-500">
                {provider.kycStatus === 'APPROVED' && provider.isAvailable
                  ? isAr
                    ? 'يتم تحديث الطلبات المتاحة تلقائياً كل 30 ثانية أثناء بقاء الصفحة مفتوحة.'
                    : 'Available jobs refresh automatically every 30s while this tab is visible.'
                  : isAr
                  ? 'يمكنك تحديث حالة الطلبات يدوياً في أي وقت.'
                  : 'Refresh live cloud jobs anytime.'}
              </p>
              <button
                type="button"
                data-testid="provider-refresh-feed-btn"
                disabled={isRefreshingFeed}
                onClick={() => void handleRefreshFeed()}
                className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-[#0F766E] bg-white border border-stone-300 hover:bg-stone-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingFeed ? 'animate-spin' : ''}`} />
                <span>{isAr ? 'تحديث الطلبات' : 'Refresh Jobs'}</span>
              </button>
            </div>
          )}
          {feedItems.length === 0 ? (
            <div className="bg-white border border-stone-200 rounded-xl p-10 text-center space-y-2">
              <p className="text-sm font-semibold text-[#14171A]">
                {isAr
                  ? 'لا توجد بطاقات طلبات مؤهلة في نطاقك حالياً'
                  : 'No Eligible Job Cards in Your Discovery Radius'}
              </p>
              <p className="text-xs text-stone-500 max-w-md mx-auto">
                {provider.kycStatus !== 'APPROVED'
                  ? isAr
                    ? 'تظهر الطلبات فور اعتماد ملف التوثيق وتفعيل حالة التوفر.'
                    : 'Live requests appear once your KYC is APPROVED and availability is ON.'
                  : !provider.isAvailable
                  ? isAr
                    ? 'فعّل زر "متاح لاستقبال الطلبات" أعلاه لعرض الطلبات القريبة.'
                    : 'Turn on Availability above to receive matching requests.'
                  : isAr
                  ? 'تحقق من اتساع نطاق المطابقة ومناطق العمل المعتمدة والرصيد المتاح.'
                  : 'Adjust your custom match radius, work areas, or available wallet balance.'}
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {providerServesWalkingDelivery && (
                <div
                  data-testid="provider-walking-gps-bar"
                  className="bg-stone-50 border border-stone-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs"
                >
                  <div className="space-y-0.5">
                    <p className="font-semibold text-[#14171A]">
                      {liveGpsStatus === 'success' && liveProviderCoords
                        ? isAr
                          ? 'تم التحقق من موقعك اللحظي (GPS) لطلبات توصيل المشي'
                          : 'Live GPS verified for Walking Delivery requests'
                        : isAr
                        ? `نطاق توصيل المشي مقيد حالياً بحد أقصى ${walkingSettings.maxRadiusMeters} متر من موقعك المباشر`
                        : `Walking Delivery requests are filtered within ${walkingSettings.maxRadiusMeters} m of your live GPS`}
                    </p>
                    {liveGpsMessage && (
                      <p data-testid="provider-walking-gps-error" className="text-[#B45309]">
                        {liveGpsMessage}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    data-testid="provider-walking-gps-refresh-btn"
                    disabled={liveGpsStatus === 'loading'}
                    onClick={() => void handleCaptureLiveFeedGps()}
                    className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-[#0F766E] bg-white hover:bg-teal-50 border border-[#0F766E]/30 rounded-lg inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    {liveGpsStatus === 'loading' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Crosshair className="w-3.5 h-3.5" />
                    )}
                    <span>{isAr ? 'تحديث موقعي اللحظي (GPS)' : 'Refresh Live GPS'}</span>
                  </button>
                </div>
              )}

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {visibleFeedItems.map(
                  ({
                    job,
                    distanceBucketMeters,
                    approximateDistanceMeters,
                    grossFeeEgp,
                    promotionCoverageEgp,
                    netFeeEgp,
                  }) => {
                    const cat = categoryMap.get(job.craftId);
                    const reg = regionMap.get(job.regionId);
                    const isWalkingJob = isWalkingDeliveryCategory(job.craftId);
                    const approxMeters =
                      job.approximateDistanceMeters ??
                      approximateDistanceMeters ??
                      distanceBucketMeters;
                    return (
                      <article
                        key={job.id}
                        data-testid={`provider-feed-job-${job.id}`}
                        className="bg-white border border-stone-200 rounded-xl p-5 flex flex-col justify-between gap-4"
                      >
                        <div className="space-y-2.5">
                          <div className="flex items-start justify-between gap-3">
                            <h3 className="text-base font-bold text-[#14171A]">{job.title}</h3>
                            <span className="text-xs font-mono-num font-semibold text-[#B45309] shrink-0">
                              {formatRemainingMinutes(job.expiresAt, nowMs, locale)}
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
                            <span>{cat ? (isAr ? cat.nameAr : cat.nameEn) : job.craftId}</span>
                            <span aria-hidden="true">·</span>
                            <span>{labelActivityType(job.activityType, locale)}</span>
                            <span aria-hidden="true">·</span>
                            <span className="inline-flex items-center gap-1">
                              <MapPin className="w-3.5 h-3.5" />
                              {isAr ? reg?.nameAr : reg?.nameEn}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span
                              data-testid={`provider-feed-distance-${job.id}`}
                              className="font-mono-num text-[#0F766E] font-semibold"
                            >
                              {formatApproxDistanceLabel(approxMeters, locale)}
                            </span>
                          </div>

                          {isWalkingJob && (
                            <div
                              data-testid={`provider-feed-walking-summary-${job.id}`}
                              className="grid grid-cols-1 sm:grid-cols-2 gap-2 bg-stone-50 border border-stone-200 rounded-lg p-3 text-xs"
                            >
                              <div>
                                <p className="text-stone-500">
                                  {isAr ? 'أجر التوصيل المقترح' : 'Suggested Delivery Fee'}
                                </p>
                                <p className="font-mono-num font-bold text-[#14171A] mt-0.5">
                                  {typeof job.deliveryFeeEgp === 'number'
                                    ? formatEgp(job.deliveryFeeEgp, locale)
                                    : isAr
                                    ? 'بالاتفاق المباشر'
                                    : 'Agreed directly'}
                                </p>
                              </div>
                              <div>
                                <p className="text-stone-500">
                                  {isAr ? 'نقدية شراء الطلبات التقريبية' : 'Approx. Purchase Cash'}
                                </p>
                                <p className="font-bold text-[#14171A] mt-0.5">
                                  {job.purchaseCashTier
                                    ? formatPurchaseCashTier(job.purchaseCashTier, locale)
                                    : isAr
                                    ? 'غير محدد'
                                    : 'Not specified'}
                                </p>
                              </div>
                            </div>
                          )}

                          <p className="text-sm text-stone-600 leading-relaxed">{job.description}</p>

                          {isWalkingJob && (
                            <div
                              data-testid={`provider-feed-invoice-tip-${job.id}`}
                              className="bg-amber-50/80 border border-amber-200 rounded-lg px-3 py-2 text-xs text-amber-950 space-y-0.5"
                            >
                              <p className="font-bold">
                                {isAr
                                  ? WALKING_DELIVERY_COPY.invoiceTipTitleAr
                                  : WALKING_DELIVERY_COPY.invoiceTipTitleEn}
                              </p>
                              <p className="text-amber-900 leading-relaxed">
                                {isAr
                                  ? WALKING_DELIVERY_COPY.invoiceTipBodyAr
                                  : WALKING_DELIVERY_COPY.invoiceTipBodyEn}
                              </p>
                            </div>
                          )}

                          {cat && (
                            <TradeGuidanceCard
                              category={cat}
                              locale={locale}
                              compact
                              testId={`provider-feed-guidance-${job.id}`}
                            />
                          )}
                          {!isWalkingJob && job.budgetText && (
                            <p className="text-xs text-stone-500">
                              {isAr ? 'الميزانية التقديرية' : 'Customer budget'}:{' '}
                              <span className="font-mono-num text-stone-800">{job.budgetText}</span>
                            </p>
                          )}
                        </div>

                        <div className="pt-3 border-t border-stone-100 flex flex-wrap items-center justify-between gap-3">
                          <div className="text-xs text-stone-600 space-y-0.5">
                            <div>
                              {isAr ? 'رسوم المطابقة' : 'Match Fee'}:{' '}
                              <strong className="font-mono-num text-[#14171A]">
                                {formatEgp(netFeeEgp, locale)}
                              </strong>
                              {promotionCoverageEgp > 0 && (
                                <span className="text-[#15803D] ms-1.5">
                                  ({isAr ? 'بعد خصم' : 'after'} {formatEgp(promotionCoverageEgp, locale)}{' '}
                                  {isAr ? 'من' : 'off'} {formatEgp(grossFeeEgp, locale)})
                                </span>
                              )}
                            </div>
                            <p className="text-[11px] text-stone-400">
                              {isAr
                                ? 'أول قبول مؤهل يفوز بالمطابقة فوراً — غير الفائزين يدفعون 0 ج.م'
                                : 'First valid acceptance wins atomically — others pay 0 EGP'}
                            </p>
                          </div>

                          <button
                            type="button"
                            disabled={Boolean(acceptingJobId)}
                            onClick={() => void handleAcceptFeedJob(job.id, job.craftId)}
                            className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-50"
                          >
                            {acceptingJobId === job.id ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                              <CheckCircle2 className="w-4 h-4" />
                            )}
                            <span>
                              {acceptingJobId === job.id
                                ? isAr
                                  ? 'جارٍ قبول الطلب...'
                                  : 'Accepting...'
                                : isAr
                                ? 'قبول الطلب الآن'
                                : 'Accept Job'}
                            </span>
                          </button>
                        </div>
                      </article>
                    );
                  }
                )}
              </div>
              {feedItems.length > visibleFeedItems.length && (
                <div className="flex justify-center pt-2">
                  <button
                    type="button"
                    onClick={() => setFeedPageSize((n) => n + 24)}
                    className="min-h-[38px] px-5 py-2 text-xs font-semibold text-[#0F766E] bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
                  >
                    {isAr
                      ? `عرض المزيد (${feedItems.length - visibleFeedItems.length} متبقي)`
                      : `Load More (${feedItems.length - visibleFeedItems.length} remaining)`}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: Active Matches & Chat */}
      {activeTab === 'matches' && (
        <div className="space-y-3">
          {myMatches.length === 0 ? (
            <div className="bg-white border border-stone-200 rounded-xl p-10 text-center text-sm text-stone-500">
              {isAr ? 'لا توجد مطابقات نشطة أو سابقة بعد.' : 'No matches yet.'}
            </div>
          ) : (
            <>
              {visibleMatches.map((match) => {
                const job = jobMap.get(match.jobId);
                const matchCat = categoryMap.get(job?.craftId ?? match.craftId);
                const customer = customerMap.get(match.customerId);
                const msgCount = msgCountByMatch.get(match.id) ?? 0;
                const chatExpired = isMatchChatExpired(match.communicationWindowUntil, nowMs);
                return (
                  <article
                    key={match.id}
                    data-testid={`provider-match-${match.id}`}
                    className="bg-white border border-stone-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                  >
                    <div className="space-y-1.5 min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-base font-bold text-[#14171A]">
                          {job?.title ?? match.jobTitle ?? (isAr ? 'مطابقة نشطة' : 'Active Match')}
                        </h3>
                        {chatExpired && (
                          <span
                            data-testid={`provider-chat-readonly-badge-${match.id}`}
                            className="inline-flex items-center px-2 py-0.5 text-[11px] font-medium text-stone-600 bg-stone-100 border border-stone-200 rounded-md whitespace-nowrap"
                          >
                            {isAr ? 'انتهت نافذة المحادثة · للقراءة فقط' : 'Chat ended · Read-only'}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
                        <span>
                          {(isAr ? customer?.fullNameAr : customer?.fullNameEn) ||
                            match.customerDisplayName ||
                            (isAr ? 'العميل' : 'Customer')}
                        </span>
                        {matchCat && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{isAr ? matchCat.nameAr : matchCat.nameEn}</span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        <span dir="ltr" className="font-mono-num text-[#0F766E] font-semibold">
                          {match.customerPhoneRevealed || (isAr ? 'غير متوفر' : 'Unavailable')}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono-num">
                          {isAr ? 'صافي الرسوم' : 'Net fee'}: {formatEgp(match.providerNetPaidEgp, locale)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono-num">{formatDateTime(match.createdAt, locale)}</span>
                      </div>
                      {isWalkingDeliveryCategory(job?.craftId ?? match.craftId) && (
                        <div className="space-y-1.5 pt-1">
                          {(typeof job?.deliveryFeeEgp === 'number' || job?.purchaseCashTier) && (
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-stone-700">
                              {typeof job?.deliveryFeeEgp === 'number' && (
                                <span>
                                  {isAr ? 'أجر التوصيل المقترح:' : 'Suggested delivery fee:'}{' '}
                                  <strong className="font-mono-num text-[#14171A]">
                                    {formatEgp(job.deliveryFeeEgp, locale)}
                                  </strong>
                                </span>
                              )}
                              {job?.purchaseCashTier && (
                                <span>
                                  {isAr ? 'نقدية الشراء:' : 'Purchase cash:'}{' '}
                                  <strong className="text-[#14171A]">
                                    {formatPurchaseCashTier(job.purchaseCashTier, locale)}
                                  </strong>
                                </span>
                              )}
                            </div>
                          )}
                          <div
                            data-testid={`provider-match-invoice-tip-${match.id}`}
                            className="bg-amber-50/80 border border-amber-200 rounded-lg px-3 py-2 text-xs text-amber-950 space-y-0.5"
                          >
                            <p className="font-bold">
                              {isAr
                                ? WALKING_DELIVERY_COPY.invoiceTipTitleAr
                                : WALKING_DELIVERY_COPY.invoiceTipTitleEn}
                            </p>
                            <p className="text-amber-900 leading-relaxed">
                              {isAr
                                ? WALKING_DELIVERY_COPY.invoiceTipBodyAr
                                : WALKING_DELIVERY_COPY.invoiceTipBodyEn}
                            </p>
                          </div>
                        </div>
                      )}
                      {matchCat && (
                        <TradeGuidanceCard
                          category={matchCat}
                          locale={locale}
                          compact
                          testId={`provider-match-guidance-${match.id}`}
                        />
                      )}
                    </div>
                    <button
                      type="button"
                      data-testid={`provider-open-chat-${match.id}`}
                      onClick={() => onOpenMatch(match)}
                      className={
                        chatExpired
                          ? 'min-h-[38px] px-4 py-2 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 border border-stone-300 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0'
                          : 'min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0'
                      }
                    >
                      <MessageSquare className="w-4 h-4" />
                      <span>
                        {chatExpired
                          ? isAr
                            ? 'سجل المحادثة والتقييم'
                            : 'Chat History & Rating'
                          : isAr
                          ? 'فتح المحادثة'
                          : 'Open Chat'}{' '}
                        ({msgCount})
                      </span>
                    </button>
                  </article>
                );
              })}
              {myMatches.length > visibleMatches.length && (
                <div className="flex justify-center pt-2">
                  <button
                    type="button"
                    onClick={() => setMatchesPageSize((n) => n + 25)}
                    className="min-h-[38px] px-5 py-2 text-xs font-semibold text-[#0F766E] bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
                  >
                    {isAr
                      ? `عرض المزيد (${myMatches.length - visibleMatches.length} متبقي)`
                      : `Load More (${myMatches.length - visibleMatches.length} remaining)`}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 3: Operational Profile Split Into 3 Clear Sub-Tabs */}
      {activeTab === 'profile' && (
        <div className="space-y-5">
          {/* Sub-Tab Selector */}
          <div
            data-testid="provider-profile-subnav"
            className="flex flex-nowrap sm:flex-wrap items-center gap-1.5 p-1.5 bg-stone-100 border border-stone-200 rounded-lg w-fit max-w-full overflow-x-auto"
          >
            <button
              type="button"
              data-testid="provider-subtab-area"
              onClick={() => setProfileSubTab('area')}
              className={`shrink-0 min-h-[34px] px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
                profileSubTab === 'area'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-stone-600 hover:text-[#14171A]'
              }`}
            >
              {isAr ? 'منطقة شغلي' : 'My Work Area'}
            </button>
            <button
              type="button"
              data-testid="provider-subtab-specialties"
              onClick={() => setProfileSubTab('specialties')}
              className={`shrink-0 min-h-[34px] px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
                profileSubTab === 'specialties'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-stone-600 hover:text-[#14171A]'
              }`}
            >
              {isAr ? 'تخصصاتي' : 'My Specialties'}
            </button>
            <button
              type="button"
              data-testid="provider-subtab-account-type"
              onClick={() => setProfileSubTab('account_type')}
              className={`shrink-0 min-h-[34px] px-3.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
                profileSubTab === 'account_type'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-stone-600 hover:text-[#14171A]'
              }`}
            >
              {isAr ? 'نوع الحساب والتوثيق' : 'Account Type & Verification'}
            </button>
          </div>

          {/* SUB-TAB 1: منطقة شغلي (Radius, Work Areas, Reviews) */}
          {profileSubTab === 'area' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <section className="lg:col-span-7 bg-white border border-stone-200 rounded-xl p-5 space-y-5">
                <div>
                  <h2 className="text-base font-bold text-[#14171A]">
                    {isAr ? 'نطاق المطابقة ومناطق العمل' : 'Match Radius & Work Areas'}
                  </h2>
                  <p className="text-xs text-stone-500 mt-1">
                    {providerServesWalkingDelivery
                      ? isAr
                        ? `نطاق التغطية الجغرافي مقيد لخدمة توصيل المشي بين 300 متر و ${maxProfileRadiusMeters} متر من موقعك الأساسي.`
                        : `Walking Delivery discovery radius is locked between 300m and ${maxProfileRadiusMeters}m from your base location.`
                      : isAr
                      ? 'نطاق التغطية الجغرافي المخصص بين 300 متر و 5000 متر من موقعك الأساسي.'
                      : 'Custom geodesic discovery radius between 300m and 5000m from your base location.'}
                  </p>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <label htmlFor="provider-radius-slider" className="font-semibold text-stone-700">
                      {isAr ? 'نطاق المطابقة المخصص' : 'Custom Match Radius'}
                    </label>
                    <span className="font-mono-num font-bold text-[#0F766E]">
                      {Math.min(draftRadius, maxProfileRadiusMeters)} {isAr ? 'م' : 'm'}
                    </span>
                  </div>
                  <input
                    id="provider-radius-slider"
                    type="range"
                    min={300}
                    max={maxProfileRadiusMeters}
                    step={100}
                    disabled={isSuspended}
                    value={Math.min(draftRadius, maxProfileRadiusMeters)}
                    onChange={(e) => setDraftRadius(Math.min(Number(e.target.value), maxProfileRadiusMeters))}
                    onMouseUp={() => {
                      const nextVal = Math.min(draftRadius, maxProfileRadiusMeters);
                      if (nextVal !== provider.customMatchRadiusMeters) {
                        void onUpdateProfile({ customMatchRadiusMeters: nextVal });
                      }
                    }}
                    onTouchEnd={() => {
                      const nextVal = Math.min(draftRadius, maxProfileRadiusMeters);
                      if (nextVal !== provider.customMatchRadiusMeters) {
                        void onUpdateProfile({ customMatchRadiusMeters: nextVal });
                      }
                    }}
                    onKeyUp={() => {
                      const nextVal = Math.min(draftRadius, maxProfileRadiusMeters);
                      if (nextVal !== provider.customMatchRadiusMeters) {
                        void onUpdateProfile({ customMatchRadiusMeters: nextVal });
                      }
                    }}
                    onBlur={() => {
                      const nextVal = Math.min(draftRadius, maxProfileRadiusMeters);
                      if (nextVal !== provider.customMatchRadiusMeters) {
                        void onUpdateProfile({ customMatchRadiusMeters: nextVal });
                      }
                    }}
                    className="w-full accent-[#0F766E]"
                  />
                  <div className="flex justify-between text-[11px] font-mono-num text-stone-400">
                    <span>300{isAr ? ' م' : 'm'}</span>
                    <span>
                      {Math.round((300 + maxProfileRadiusMeters) / 2)}
                      {isAr ? ' م' : 'm'}
                    </span>
                    <span>
                      {maxProfileRadiusMeters}
                      {isAr ? ' م' : 'm'}
                    </span>
                  </div>
                </div>

                <div className="space-y-2 pt-3 border-t border-stone-100">
                  <p className="text-xs font-semibold text-stone-700">
                    {isAr ? 'المناطق الإدارية المعتمدة' : 'Active Work Regions'}
                  </p>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {state.regions.map((reg) => {
                      const checked = provider.workRegionIds.includes(reg.id);
                      return (
                        <label
                          key={reg.id}
                          className={`flex items-center gap-2 text-xs p-2.5 rounded-lg border cursor-pointer transition-colors ${
                            checked
                              ? 'bg-teal-50/70 border-[#0F766E]/40 text-[#0F766E] font-semibold'
                              : 'border-stone-200 text-stone-700 hover:bg-stone-50'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={isSuspended}
                            onChange={() => handleToggleRegion(reg.id)}
                            className="accent-[#0F766E]"
                          />
                          <span className="truncate">{isAr ? reg.nameAr : reg.nameEn}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div className="pt-3 border-t border-stone-100 text-xs text-stone-600">
                  <span className="font-semibold text-stone-700">
                    {isAr ? 'العنوان المسجل:' : 'Registered Base Address:'}
                  </span>{' '}
                  {provider.baseLocationAddress}
                </div>
              </section>

              <section className="lg:col-span-5 bg-white border border-stone-200 rounded-xl p-5 space-y-3 h-fit">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold text-[#14171A]">
                    {isAr ? 'تقييمات العملاء' : 'Customer Reviews'}
                  </h2>
                  <span className="text-xs font-mono-num text-[#B45309] font-semibold">
                    ★ {provider.ratingAverage} ({myVisibleReviews.length})
                  </span>
                </div>
                {myVisibleReviews.length === 0 ? (
                  <p className="text-xs text-stone-500 py-6 text-center">
                    {isAr ? 'لا توجد تقييمات ظاهرة حتى الآن.' : 'No visible reviews yet.'}
                  </p>
                ) : (
                  <div className="divide-y divide-stone-100">
                    {myVisibleReviews.map((rev) => {
                      const cust = state.customers.find((c) => c.id === rev.customerId);
                      return (
                        <div key={rev.id} className="py-2.5 space-y-1 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-[#14171A]">
                              {isAr ? cust?.fullNameAr : cust?.fullNameEn}
                            </span>
                            <span className="font-mono-num text-[#B45309] font-semibold">
                              ★ {rev.rating}/5
                            </span>
                          </div>
                          <p className="text-stone-600">{rev.comment || '—'}</p>
                          <p className="text-[11px] text-stone-400 font-mono-num">
                            {formatDateTime(rev.createdAt, locale)}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* SUB-TAB 2: تخصصاتي (Primary Change vs Secondary Add/Remove + Service Listings) */}
          {profileSubTab === 'specialties' && (
            <div className="space-y-6">
              {/* Pending Category Request Lock Banner */}
              {pendingCategoryRequest && (
                <div
                  role="status"
                  data-testid="provider-pending-category-lock"
                  className="bg-amber-50 border border-amber-300 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="space-y-0.5">
                    <p className="text-sm font-bold text-[#B45309]">
                      {isAr
                        ? 'طلبك قيد المراجعة حالياً عند الإدارة'
                        : 'Your request is currently under admin review'}
                    </p>
                    <p className="text-xs text-stone-700">
                      {isAr ? 'التخصص المطلوب:' : 'Requested category:'}{' '}
                      <strong>
                        {isAr
                          ? categoryMap.get(pendingCategoryRequest.targetCategoryId)?.nameAr
                          : categoryMap.get(pendingCategoryRequest.targetCategoryId)?.nameEn}
                      </strong>{' '}
                      · {pendingCategoryRequest.reason}
                    </p>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {/* Card A: Change Primary Specialty */}
                <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-4">
                  <div>
                    <h2 className="text-base font-bold text-[#14171A]">
                      {isAr ? 'تغيير التخصص الرئيسي' : 'Change Primary Specialty'}
                    </h2>
                    <p className="text-xs text-stone-500 mt-1">
                      {isAr ? 'تخصصك الرئيسي الحالي:' : 'Current primary specialty:'}{' '}
                      <strong className="text-[#14171A]">
                        {isAr ? primaryCat?.nameAr : primaryCat?.nameEn}
                      </strong>
                    </p>
                  </div>

                  <div>
                    <label
                      htmlFor="primary-target-cat"
                      className="block text-xs font-semibold text-stone-700 mb-1"
                    >
                      {isAr ? 'التخصص الرئيسي الجديد' : 'New Primary Specialty'}
                    </label>
                    <select
                      id="primary-target-cat"
                      value={primaryTargetCatId}
                      disabled={isSuspended || Boolean(pendingCategoryRequest) || availablePrimaryTargets.length === 0}
                      onChange={(e) => setPrimaryTargetCatId(e.target.value)}
                      className="w-full min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
                    >
                      {availablePrimaryTargets.length === 0 ? (
                        <option value="">
                          {isAr ? 'لا توجد تخصصات أخرى متاحة' : 'No other active categories'}
                        </option>
                      ) : (
                        availablePrimaryTargets.map((cat) => (
                          <option key={cat.id} value={cat.id}>
                            {isAr ? cat.nameAr : cat.nameEn}
                          </option>
                        ))
                      )}
                    </select>
                    {primaryTargetCatId && categoryMap.get(primaryTargetCatId) && (
                      <div className="mt-2">
                        <TradeGuidanceCard
                          category={categoryMap.get(primaryTargetCatId)}
                          locale={locale}
                          compact
                          testId="provider-primary-target-guidance"
                        />
                      </div>
                    )}
                  </div>

                  <div className="space-y-3 p-3.5 rounded-lg bg-stone-50 border border-stone-200">
                    <label className="flex items-center gap-2 text-xs text-stone-700">
                      <input
                        type="checkbox"
                        checked={retainOldPrimary}
                        disabled={isSuspended || Boolean(pendingCategoryRequest)}
                        onChange={(e) => setRetainOldPrimary(e.target.checked)}
                        className="accent-[#0F766E]"
                      />
                      <span>
                        {isAr
                          ? 'الاحتفاظ بالتخصص الرئيسي السابق كتخصص ثانوي'
                          : 'Retain previous primary specialty as a secondary category'}
                      </span>
                    </label>

                    {!retainOldPrimary && myActivePrimaryServices.length > 0 && (
                      <div className="space-y-2 pt-2 border-t border-stone-200">
                        <p className="text-xs font-semibold text-stone-700">
                          {isAr
                            ? 'تسوية الخدمات النشطة في التخصص السابق:'
                            : 'Reconcile Active Services in Old Primary:'}
                        </p>
                        {myActivePrimaryServices.map((srv) => (
                          <div key={srv.id} className="flex items-center justify-between gap-2 text-xs">
                            <span className="truncate text-stone-700">
                              {isAr ? srv.titleAr : srv.titleEn}
                            </span>
                            <select
                              aria-label={isAr ? srv.titleAr : srv.titleEn}
                              value={reconcileActions[srv.id] ?? 'REMAP'}
                              disabled={isSuspended || Boolean(pendingCategoryRequest)}
                              onChange={(e) =>
                                setReconcileActions((prev) => ({
                                  ...prev,
                                  [srv.id]: e.target.value as 'REMAP' | 'WITHDRAW',
                                }))
                              }
                              className="px-2 py-1 text-xs bg-white border border-stone-300 rounded"
                            >
                              <option value="REMAP">
                                {isAr ? 'نقل للتخصص الجديد' : 'Remap to New'}
                              </option>
                              <option value="WITHDRAW">
                                {isAr ? 'سحب الخدمة' : 'Withdraw Service'}
                              </option>
                            </select>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {primaryError && (
                    <p className="text-xs text-[#B91C1C]" role="alert">
                      {primaryError}
                    </p>
                  )}

                  <div className="flex flex-col sm:flex-row gap-2">
                    <label htmlFor="primary-reason-input" className="sr-only">
                      {isAr ? 'مبرر تغيير التخصص الرئيسي' : 'Reason for changing primary'}
                    </label>
                    <input
                      id="primary-reason-input"
                      type="text"
                      value={primaryReason}
                      disabled={isSuspended || Boolean(pendingCategoryRequest)}
                      onChange={(e) => setPrimaryReason(e.target.value)}
                      placeholder={
                        isAr
                          ? 'سبب تغيير التخصص الرئيسي أو تفاصيل الخبرة...'
                          : 'Brief justification for primary change...'
                      }
                      className="flex-1 min-h-[38px] px-3 py-2 text-xs border border-stone-300 rounded-lg disabled:bg-stone-100"
                    />
                    <button
                      type="button"
                      data-testid="submit-change-primary-btn"
                      disabled={
                        isSuspended ||
                        Boolean(pendingCategoryRequest) ||
                        availablePrimaryTargets.length === 0 ||
                        isSubmittingPrimaryChange
                      }
                      onClick={() => void handleSubmitPrimaryChange()}
                      className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#14171A] hover:bg-stone-800 rounded-lg disabled:opacity-40 whitespace-nowrap shrink-0"
                    >
                      {isSubmittingPrimaryChange
                        ? isAr
                          ? 'جارٍ الإرسال...'
                          : 'Submitting...'
                        : isAr
                        ? 'طلب تغيير الرئيسي'
                        : 'Request Primary Change'}
                    </button>
                  </div>
                </section>

                {/* Card B: Add or Remove Secondary Specialties */}
                <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-4">
                  <div>
                    <h2 className="text-base font-bold text-[#14171A]">
                      {isAr ? 'التخصصات الثانوية الإضافية' : 'Secondary Specialties'}
                    </h2>
                    <p className="text-xs text-stone-500 mt-1">
                      {isAr
                        ? 'تستقبل طلبات من تخصصاتك الثانوية بعد اعتماد الإدارة وإيقاف أي خدمات مرتبطة قبل الإزالة.'
                        : 'Receive requests from additional specialties once approved by Admin.'}
                    </p>
                  </div>

                  {/* Current Secondary List with Remove Action */}
                  <div className="space-y-2">
                    <p className="text-xs font-semibold text-stone-700">
                      {isAr ? 'التخصصات الثانوية الحالية:' : 'Current Secondary Specialties:'}
                    </p>
                    {provider.secondaryCategoryIds.length === 0 ? (
                      <p className="text-xs text-stone-500 py-2 px-3 bg-stone-50 border border-stone-200 rounded-lg">
                        {isAr ? 'لا توجد تخصصات ثانوية مضافة حالياً.' : 'No secondary specialties yet.'}
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {provider.secondaryCategoryIds.map((secId) => {
                          const secCat = categoryMap.get(secId);
                          return (
                            <div
                              key={secId}
                              className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-stone-200 bg-stone-50 text-xs"
                            >
                              <span className="font-semibold text-[#14171A]">
                                {isAr ? secCat?.nameAr ?? secId : secCat?.nameEn ?? secId}
                              </span>
                              <button
                                type="button"
                                disabled={
                                  isSuspended ||
                                  Boolean(pendingCategoryRequest) ||
                                  Boolean(removingSecondaryId)
                                }
                                onClick={() => void handleSubmitRemoveSecondary(secId)}
                                className="min-h-[30px] px-2.5 py-1 text-[11px] font-semibold text-[#B91C1C] bg-white border border-red-200 hover:bg-red-50 rounded-md disabled:opacity-40 whitespace-nowrap"
                              >
                                {removingSecondaryId === secId
                                  ? isAr
                                    ? 'جارٍ الإرسال...'
                                    : 'Submitting...'
                                  : isAr
                                  ? 'طلب إزالة'
                                  : 'Request Removal'}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Add New Secondary Specialty (Strictly excluding current primary & existing secondaries) */}
                  <div className="pt-3 border-t border-stone-100 space-y-3">
                    <div>
                      <label
                        htmlFor="add-secondary-cat"
                        className="block text-xs font-semibold text-stone-700 mb-1"
                      >
                        {isAr ? 'إضافة تخصص ثانوي جديد' : 'Add New Secondary Specialty'}
                      </label>
                      <select
                        id="add-secondary-cat"
                        value={addSecondaryTargetId}
                        disabled={
                          isSuspended ||
                          Boolean(pendingCategoryRequest) ||
                          availableAddSecondaryTargets.length === 0
                        }
                        onChange={(e) => setAddSecondaryTargetId(e.target.value)}
                        className="w-full min-h-[38px] px-3 py-2 text-xs bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
                      >
                        {availableAddSecondaryTargets.length === 0 ? (
                          <option value="">
                            {isAr ? 'تمت إضافة جميع التخصصات المتاحة' : 'No more active categories available'}
                          </option>
                        ) : (
                          availableAddSecondaryTargets.map((cat) => (
                            <option key={cat.id} value={cat.id}>
                              {isAr ? cat.nameAr : cat.nameEn}
                            </option>
                          ))
                        )}
                      </select>
                      {addSecondaryTargetId && categoryMap.get(addSecondaryTargetId) && (
                        <div className="mt-2">
                          <TradeGuidanceCard
                            category={categoryMap.get(addSecondaryTargetId)}
                            locale={locale}
                            compact
                            testId="provider-secondary-target-guidance"
                          />
                        </div>
                      )}
                    </div>

                    {secondaryError && (
                      <p className="text-xs text-[#B91C1C]" role="alert">
                        {secondaryError}
                      </p>
                    )}

                    <div className="flex flex-col sm:flex-row gap-2">
                      <label htmlFor="secondary-reason-input" className="sr-only">
                        {isAr ? 'مبرر طلب التخصص الثانوي' : 'Secondary specialty reason'}
                      </label>
                      <input
                        id="secondary-reason-input"
                        type="text"
                        value={secondaryReason}
                        disabled={isSuspended || Boolean(pendingCategoryRequest)}
                        onChange={(e) => setSecondaryReason(e.target.value)}
                        placeholder={
                          isAr
                            ? 'اكتب خبرتك في التخصص المطلوب إضافته...'
                            : 'Brief experience or reason (required)...'
                        }
                        className="flex-1 min-h-[38px] px-3 py-2 text-xs border border-stone-300 rounded-lg disabled:bg-stone-100"
                      />
                      <button
                        type="button"
                        data-testid="submit-add-secondary-btn"
                        disabled={
                          isSuspended ||
                          Boolean(pendingCategoryRequest) ||
                          availableAddSecondaryTargets.length === 0 ||
                          isSubmittingAddSecondary
                        }
                        onClick={() => void handleSubmitAddSecondary()}
                        className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 whitespace-nowrap shrink-0"
                      >
                        {isSubmittingAddSecondary
                          ? isAr
                            ? 'جارٍ الإرسال...'
                            : 'Submitting...'
                          : isAr
                          ? 'طلب إضافة ثانوي'
                          : 'Request Add Secondary'}
                      </button>
                    </div>
                  </div>
                </section>
              </div>

              {/* My Service Listings */}
              <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-base font-bold text-[#14171A]">
                      {isAr ? 'قائمة خدماتي المرتبطة بالفئات' : 'My Service Listings'}
                    </h2>
                    <p className="text-xs text-stone-500 mt-0.5">
                      {isAr
                        ? 'يجب إيقاف/سحب الخدمات النشطة التابعة لفئة ثانوية قبل إزالتها.'
                        : 'Active services tied to a secondary category must be withdrawn before removing that category.'}
                    </p>
                  </div>
                  <span className="text-xs font-mono-num text-stone-500">{myServices.length}</span>
                </div>
                {myServices.length === 0 ? (
                  <p className="text-xs text-stone-500 py-3">
                    {isAr ? 'لا توجد خدمات مسجلة.' : 'No service listings yet.'}
                  </p>
                ) : (
                  <div className="divide-y divide-stone-100">
                    {myServices.map((srv) => {
                      const cat = state.categories.find((c) => c.id === srv.categoryId);
                      return (
                        <div
                          key={srv.id}
                          className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                        >
                          <div>
                            <p className="font-semibold text-[#14171A]">
                              {isAr ? srv.titleAr : srv.titleEn}
                            </p>
                            <p className="text-stone-500">
                              {isAr ? cat?.nameAr : cat?.nameEn} ·{' '}
                              <span className={srv.isActive ? 'text-[#15803D] font-semibold' : 'text-stone-400'}>
                                {srv.isActive ? (isAr ? 'نشطة' : 'Active') : isAr ? 'مسحوبة' : 'Withdrawn'}
                              </span>
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={isSuspended}
                            onClick={() => onToggleServiceListing(srv.id, !srv.isActive)}
                            className="min-h-[32px] px-3 py-1 text-xs font-semibold rounded-lg border border-stone-300 text-stone-700 hover:bg-stone-50 disabled:opacity-40 whitespace-nowrap"
                          >
                            {srv.isActive
                              ? isAr
                                ? 'سحب الخدمة'
                                : 'Withdraw'
                              : isAr
                              ? 'إعادة تفعيل'
                              : 'Activate'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* SUB-TAB 3: نوع الحساب والتوثيق (Mode Cards Filtered by Primary Category + KYC Docs) */}
          {profileSubTab === 'account_type' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              {/* Left 7 cols: Account Type & Activity Reclassification */}
              <section className="lg:col-span-7 bg-white border border-stone-200 rounded-xl p-5 space-y-4">
                <div>
                  <h2 className="text-base font-bold text-[#14171A]">
                    {isAr ? 'نوع الحساب وطريقة الشغل' : 'Account Type & Operating Mode'}
                  </h2>
                  <p className="text-xs text-stone-500 mt-1">
                    {isAr ? 'الوضع الحالي:' : 'Current mode:'}{' '}
                    <strong className="text-[#14171A]">
                      {labelProviderType(provider.providerType, locale)}
                    </strong>{' '}
                    · {labelActivityType(provider.activityType, locale)}
                  </p>
                </div>

                {pendingReclassRequest && (
                  <div
                    role="status"
                    data-testid="provider-pending-reclass-lock"
                    className="bg-amber-50 border border-amber-300 rounded-xl p-3.5 text-xs space-y-1"
                  >
                    <p className="font-bold text-[#B45309]">
                      {isAr
                        ? 'طلبك قيد المراجعة حالياً عند الإدارة'
                        : 'Your request is currently under admin review'}
                    </p>
                    <p className="text-stone-700">
                      {labelProviderType(pendingReclassRequest.targetProviderType, locale)} ·{' '}
                      {labelActivityType(pendingReclassRequest.targetActivityType, locale)} —{' '}
                      {pendingReclassRequest.reason}
                    </p>
                  </div>
                )}

                <div className="space-y-2">
                  <p className="text-xs font-semibold text-stone-700">
                    {isAr
                      ? `الأوضاع المتاحة لتخصص (${primaryCat?.nameAr ?? ''}):`
                      : `Available modes for (${primaryCat?.nameEn ?? ''}):`}
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    {allowedReclassModes.map((mode) => {
                      const selected =
                        targetProvType === mode.providerType && targetActType === mode.activityType;
                      return (
                        <button
                          key={mode.providerType}
                          type="button"
                          data-testid={`reclass-mode-${mode.providerType}`}
                          aria-pressed={selected}
                          disabled={isSuspended || Boolean(pendingReclassRequest)}
                          onClick={() => {
                            setTargetProvType(mode.providerType);
                            setTargetActType(mode.activityType);
                          }}
                          className={`text-start p-3 rounded-xl border transition-colors disabled:opacity-50 ${
                            selected
                              ? 'bg-teal-50/80 border-[#0F766E] ring-1 ring-[#0F766E]/30'
                              : 'bg-white border-stone-200 hover:bg-stone-50'
                          }`}
                        >
                          <p className="text-xs font-bold text-[#14171A]">
                            {isAr ? mode.labelAr : mode.labelEn}
                          </p>
                          <p className="text-[11px] text-stone-500 mt-1 leading-relaxed">
                            {isAr ? mode.descriptionAr : mode.descriptionEn}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <ImageUploadField
                      id="reclass-storefront"
                      label={`${isAr ? 'صورة واجهة المحل / الورشة' : 'Storefront Photo Evidence'}${
                        reclassRequiresStorefront ? ' *' : isAr ? ' (اختياري)' : ' (Optional)'
                      }`}
                      value={storefrontUrl}
                      onChange={setStorefrontUrl}
                      category="storefront"
                      docKey="storefront_photo_url"
                      locale={locale}
                      disabled={isSuspended || Boolean(pendingReclassRequest)}
                    />
                  </div>
                  <div>
                    <label htmlFor="reclass-reason" className="block text-xs font-semibold text-stone-700 mb-1">
                      {isAr ? 'سبب تعديل نوع الحساب (إلزامي)' : 'Reason (Required)'}
                    </label>
                    <input
                      id="reclass-reason"
                      type="text"
                      value={reclassReason}
                      disabled={isSuspended || Boolean(pendingReclassRequest)}
                      onChange={(e) => setReclassReason(e.target.value)}
                      placeholder={
                        isAr ? 'افتتاح معرض قطع غيار...' : 'Opened hardware storefront...'
                      }
                      className="w-full min-h-[38px] px-3 py-2 text-xs border border-stone-300 rounded-lg disabled:bg-stone-100"
                    />
                  </div>
                </div>

                {reclassError && (
                  <p className="text-xs text-[#B91C1C]" role="alert">
                    {reclassError}
                  </p>
                )}

                <button
                  type="button"
                  data-testid="submit-reclassification-btn"
                  disabled={
                    isSuspended ||
                    Boolean(pendingReclassRequest) ||
                    allowedReclassModes.length === 0 ||
                    isSubmittingReclass
                  }
                  onClick={() => void handleSubmitReclass()}
                  className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 whitespace-nowrap"
                >
                  {isSubmittingReclass
                    ? isAr
                      ? 'جارٍ الإرسال...'
                      : 'Submitting...'
                    : isAr
                    ? 'تقديم طلب تعديل نوع الحساب'
                    : 'Request Account Mode Change'}
                </button>
              </section>

              {/* Right 5 cols: KYC Verification & Documents */}
              <section className="lg:col-span-5 bg-white border border-stone-200 rounded-xl p-5 space-y-4 h-fit">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-base font-bold text-[#14171A]">
                    {isAr ? 'مستندات التوثيق والبطاقة' : 'KYC Verification Documents'}
                  </h2>
                  <span className="font-mono-num text-[11px] text-stone-500">
                    {isAr ? 'الجولة' : 'Round'} #{provider.reviewRound}
                  </span>
                </div>

                <div className="text-xs text-stone-600 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span>{isAr ? 'حالة التوثيق:' : 'Verification Status:'}</span>
                    <span className={`font-bold ${statusColorClass(provider.kycStatus)}`}>
                      {labelKycStatus(provider.kycStatus, locale)}
                    </span>
                  </div>
                  {provider.kycStatus === 'APPROVED' && !kycDocEditMode && (
                    <button
                      type="button"
                      data-testid="toggle-kyc-doc-edit-btn"
                      disabled={isSuspended}
                      onClick={() => {
                        setStagedFrontUrl(provider.nationalIdFrontUrl);
                        setStagedBackUrl(provider.nationalIdBackUrl);
                        setStagedStorefrontUrl(provider.storefrontPhotoUrl ?? '');
                        setKycDocEditMode(true);
                      }}
                      className="min-h-[30px] px-2.5 py-1 text-[11px] font-semibold text-[#0F766E] bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-md disabled:opacity-40 whitespace-nowrap"
                    >
                      {isAr ? 'تحديث المستندات وإعادة التوثيق' : 'Update Docs & Re-Verify'}
                    </button>
                  )}
                </div>

                {provider.kycStatus === 'APPROVED' && kycDocEditMode && (
                  <div
                    role="status"
                    className="bg-amber-50 border border-amber-300 rounded-lg p-3 text-[11px] text-[#B45309] leading-relaxed"
                  >
                    {isAr
                      ? 'تنبيه: إرسال مستندات جديدة سيعيد حالة التوثيق إلى «قيد المراجعة» ويوقف استقبال الطلبات مؤقتاً لحين موافقة الإدارة.'
                      : 'Notice: Submitting updated KYC documents resets verification status to "Pending Review" and pauses job availability until Admin re-approves.'}
                  </div>
                )}

                <ImageUploadField
                  id="provider-profile-id-front"
                  label={isAr ? 'صورة وجه البطاقة الشخصية' : 'National ID Front Photo'}
                  value={
                    provider.kycStatus === 'APPROVED'
                      ? kycDocEditMode
                        ? stagedFrontUrl
                        : provider.nationalIdFrontUrl
                      : provider.nationalIdFrontUrl
                  }
                  onChange={(nextUrl) => {
                    if (provider.kycStatus === 'APPROVED') {
                      setStagedFrontUrl(nextUrl);
                    } else {
                      void onUpdateProfile({ nationalIdFrontUrl: nextUrl });
                    }
                  }}
                  category="kyc"
                  docKey="national_id_front_url"
                  locale={locale}
                  disabled={
                    isSuspended ||
                    isSubmittingKycDocs ||
                    (provider.kycStatus === 'APPROVED' && !kycDocEditMode)
                  }
                />
                <ImageUploadField
                  id="provider-profile-id-back"
                  label={isAr ? 'صورة ظهر البطاقة الشخصية' : 'National ID Back Photo'}
                  value={
                    provider.kycStatus === 'APPROVED'
                      ? kycDocEditMode
                        ? stagedBackUrl
                        : provider.nationalIdBackUrl
                      : provider.nationalIdBackUrl
                  }
                  onChange={(nextUrl) => {
                    if (provider.kycStatus === 'APPROVED') {
                      setStagedBackUrl(nextUrl);
                    } else {
                      void onUpdateProfile({ nationalIdBackUrl: nextUrl });
                    }
                  }}
                  category="kyc"
                  docKey="national_id_back_url"
                  locale={locale}
                  disabled={
                    isSuspended ||
                    isSubmittingKycDocs ||
                    (provider.kycStatus === 'APPROVED' && !kycDocEditMode)
                  }
                />

                {(requiresStorefrontForProviderType(provider.providerType) ||
                  Boolean(provider.storefrontPhotoUrl)) && (
                  <ImageUploadField
                    id="provider-profile-storefront"
                    label={isAr ? 'صورة واجهة المحل / الورشة' : 'Storefront Photo'}
                    value={
                      provider.kycStatus === 'APPROVED'
                        ? kycDocEditMode
                          ? stagedStorefrontUrl
                          : provider.storefrontPhotoUrl ?? ''
                        : provider.storefrontPhotoUrl ?? ''
                    }
                    onChange={(nextUrl) => {
                      if (provider.kycStatus === 'APPROVED') {
                        setStagedStorefrontUrl(nextUrl);
                      } else {
                        void onUpdateProfile({ storefrontPhotoUrl: nextUrl });
                      }
                    }}
                    category="storefront"
                    docKey="storefront_photo_url"
                    locale={locale}
                    disabled={
                      isSuspended ||
                      isSubmittingKycDocs ||
                      (provider.kycStatus === 'APPROVED' && !kycDocEditMode)
                    }
                  />
                )}

                {provider.kycStatus === 'APPROVED' && kycDocEditMode && (
                  <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-stone-100">
                    <button
                      type="button"
                      disabled={isSubmittingKycDocs}
                      onClick={() => {
                        setStagedFrontUrl(provider.nationalIdFrontUrl);
                        setStagedBackUrl(provider.nationalIdBackUrl);
                        setStagedStorefrontUrl(provider.storefrontPhotoUrl ?? '');
                        setKycDocEditMode(false);
                      }}
                      className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
                    >
                      {isAr ? 'إلغاء' : 'Cancel'}
                    </button>
                    <button
                      type="button"
                      data-testid="submit-updated-kyc-docs-btn"
                      disabled={isSuspended || isSubmittingKycDocs}
                      onClick={async () => {
                        if (isSubmittingKycDocs) return;
                        setIsSubmittingKycDocs(true);
                        try {
                          const ok = await onUpdateProfile({
                            nationalIdFrontUrl: stagedFrontUrl,
                            nationalIdBackUrl: stagedBackUrl,
                            ...(stagedStorefrontUrl
                              ? { storefrontPhotoUrl: stagedStorefrontUrl }
                              : {}),
                            resubmitForReview: true,
                          });
                          if (ok !== false) {
                            setKycDocEditMode(false);
                          }
                        } finally {
                          setIsSubmittingKycDocs(false);
                        }
                      }}
                      className="min-h-[34px] px-3.5 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 whitespace-nowrap"
                    >
                      {isSubmittingKycDocs
                        ? isAr
                          ? 'جاري الإرسال...'
                          : 'Submitting...'
                        : isAr
                        ? 'إرسال المستندات للمراجعة'
                        : 'Submit Updated Docs for Review'}
                    </button>
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      )}

      {/* TAB 4: Operational Wallet */}
      {activeTab === 'wallet' && (
        <WalletPanel
          state={state}
          userId={provider.id}
          accountStatus={provider.accountStatus}
          locale={locale}
          nowMs={nowMs}
          userFullName={provider.fullNameEn}
          userEmail={provider.email}
          userPhone={provider.phone}
          signedInUid={signedInUser?.uid}
          signedInDisplayName={signedInUser?.displayName}
          cloudWalletBalance={cloudWalletBalance}
          onSwitchToSignedInCustomer={onSwitchToSignedInProvider}
          onRefreshCloudState={onRefreshCloudState}
          onTopUp={onTopUp}
        />
      )}

      {/* TAB 5: Account & Deletion */}
      {activeTab === 'account' && (
        <AccountDeletionPanel
          locale={locale}
          nowMs={nowMs}
          signedInUser={signedInUser ?? null}
          accountStatus={provider.accountStatus}
          onAccountStatusChanged={onRefreshCloudState}
          onSignOut={onSignOut}
          onSignInRequested={onSignInRequested}
        />
      )}

      {/* TAB 6: Complaints & Support */}
      {activeTab === 'support' && onSubmitComplaint && (
        <ComplaintsSupportPanel
          state={state}
          actorUid={provider.id}
          roleContext="PROVIDER"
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
    </div>
  );
};
