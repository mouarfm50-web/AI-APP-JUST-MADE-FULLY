import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  FileCheck2,
  FileWarning,
  Lock,
  MessageSquarePlus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  UserCheck,
  XCircle,
} from 'lucide-react';
import {
  getProfileReviewHistory,
  listProfilesForReview,
  type AdminActorIdentity,
  type ReviewableProfileSummary,
} from '../domain/profileReview';
import {
  isSelfProfileReview,
  settleBooleanMutation,
  shouldClearBusyToken,
} from '../lib/batch3AsyncHelpers';
import type {
  ActivityType,
  AdminRole,
  CategoryChangeRequest,
  CorrectionFieldKey,
  KycReviewTask,
  KycStatus,
  Locale,
  MarketplaceState,
  ProfileReviewDecisionType,
  ProfileReviewNote,
  ProfileReviewRecord,
  ProfileTargetType,
  ProviderReclassificationRequest,
  ProviderType,
  ServiceCategory,
} from '../domain/types';
import {
  listProfilesForReviewViaServer,
  getProfileDetailsViaServer,
  getProfileDocumentSignedUrlViaServer,
} from '../lib/adminClient';
import { isCanonicalKycObjectPath } from '../domain/kycMedia';
import {
  formatDateTime,
  labelActivityType,
  labelAdminRole,
  labelCategoryRequestType,
  labelCorrectionField,
  labelKycStatus,
  labelProfileReviewDecision,
  labelProviderType,
  labelWorkflowStatus,
  statusColorClass,
} from '../i18n/translations';
import { ConfirmDialog } from './ConfirmDialog';

interface ProfileReviewPanelProps {
  state: MarketplaceState;
  actor: AdminActorIdentity;
  actorRole: AdminRole;
  locale: Locale;
  cloudAdminEnabled?: boolean;
  cloudRefreshNonce?: number;
  onCloudPendingCountChange?: (pendingCount: number) => void;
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
  canManageCategoryAndReclass?: boolean;
  categoryRequests?: CategoryChangeRequest[];
  reclassificationRequests?: ProviderReclassificationRequest[];
  categories?: ServiceCategory[];
  providersForPropose?: Array<{ id: string; label: string }>;
  onDecideCategoryRequest?: (
    requestId: string,
    decision: 'APPROVED' | 'REJECTED',
    adminNote: string
  ) => Promise<boolean>;
  onDecideReclassification?: (
    requestId: string,
    action: 'APPROVE' | 'REJECT',
    note: string
  ) => Promise<boolean>;
  onAdminInitiateReclassification?: (payload: {
    providerId: string;
    targetProviderType: ProviderType;
    targetActivityType: ActivityType;
    reason: string;
  }) => Promise<boolean>;
}

const PROVIDER_CORRECTION_FIELDS: CorrectionFieldKey[] = [
  'base_location_address',
  'national_id_front_url',
  'national_id_back_url',
  'storefront_photo_url',
  'base_location',
];

const CUSTOMER_CORRECTION_FIELDS: CorrectionFieldKey[] = [
  'profile_photo_url',
  'verification_doc_url',
];

export const ProfileReviewPanel: React.FC<ProfileReviewPanelProps> = ({
  state,
  actor,
  actorRole,
  locale,
  cloudAdminEnabled = false,
  cloudRefreshNonce = 0,
  onCloudPendingCountChange,
  onDecideProfileReview,
  onAddProfileNote,
  canManageCategoryAndReclass = false,
  categoryRequests,
  reclassificationRequests,
  categories,
  providersForPropose,
  onDecideCategoryRequest,
  onDecideReclassification,
  onAdminInitiateReclassification,
}) => {
  const isAr = locale === 'ar';
  const showUnifiedQueues = Boolean(
    canManageCategoryAndReclass && actorRole !== 'PROFILE_REVIEW_ADMIN'
  );

  const [queueSection, setQueueSection] = useState<'ALL' | 'KYC' | 'CATEGORIES' | 'RECLASS'>('ALL');
  const [typeFilter, setTypeFilter] = useState<'ALL' | ProfileTargetType>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | KycStatus>('ALL');
  const [search, setSearch] = useState('');

  const [cloudProfiles, setCloudProfiles] = useState<ReviewableProfileSummary[] | null>(null);
  const [cloudKycPendingCount, setCloudKycPendingCount] = useState<number>(0);
  const [cloudLoading, setCloudLoading] = useState<boolean>(false);
  const [cloudLoadError, setCloudLoadError] = useState<string | null>(null);
  const [localRefreshTick, setLocalRefreshTick] = useState<number>(0);
  const [catNotes, setCatNotes] = useState<Record<string, string>>({});
  const [reclassNotes, setReclassNotes] = useState<Record<string, string>>({});
  const [isSubmittingDecision, setIsSubmittingDecision] = useState(false);
  const decisionTokenRef = useRef(0);
  const [isSubmittingNote, setIsSubmittingNote] = useState(false);
  const noteTokenRef = useRef(0);
  const [decidingCatReqId, setDecidingCatReqId] = useState<string | null>(null);
  const catReqTokenRef = useRef(0);
  const [decidingReclassReqId, setDecidingReclassReqId] = useState<string | null>(null);
  const reclassReqTokenRef = useRef(0);
  const [isProposingReclass, setIsProposingReclass] = useState(false);
  const proposeReclassTokenRef = useRef(0);
  const [catReqSearch, setCatReqSearch] = useState('');
  const [catReqStatusFilter, setCatReqStatusFilter] = useState<'ALL' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED'>('ALL');
  const [catReqPageSize, setCatReqPageSize] = useState(25);
  const [reclassSearch, setReclassSearch] = useState('');
  const [reclassStatusFilter, setReclassStatusFilter] = useState<
    'ALL' | 'PENDING_REVIEW' | 'AWAITING_PROVIDER_CONFIRMATION' | 'APPROVED' | 'REJECTED' | 'DECLINED'
  >('ALL');
  const [reclassPageSize, setReclassPageSize] = useState(25);
  const [showProposeReclass, setShowProposeReclass] = useState(false);
  const [proposeProviderId, setProposeProviderId] = useState(
    providersForPropose?.[0]?.id ?? state.providers[0]?.id ?? ''
  );
  const [proposeProvType, setProposeProvType] = useState<ProviderType>('HYBRID');
  const [proposeActType, setProposeActType] = useState<ActivityType>('BOTH');
  const [proposeReason, setProposeReason] = useState('');
  const [proposeError, setProposeError] = useState<string | null>(null);
  const [cloudDetails, setCloudDetails] = useState<{
    profileId: string;
    decisions: ProfileReviewRecord[];
    notes: ProfileReviewNote[];
    tasks: KycReviewTask[];
  } | null>(null);
  const [signedDocsByKey, setSignedDocsByKey] = useState<
    Record<
      string,
      {
        status: 'loading' | 'ready' | 'error';
        signedUrl?: string;
        expiresAt?: string;
        errorMessage?: string;
      }
    >
  >({});
  const [signedDocRefreshNonce, setSignedDocRefreshNonce] = useState(0);

  useEffect(() => {
    if (!cloudAdminEnabled) {
      setCloudProfiles(null);
      setCloudKycPendingCount(0);
      setCloudLoadError(null);
      return;
    }
    let cancelled = false;
    setCloudLoading(true);
    setCloudLoadError(null);
    void listProfilesForReviewViaServer({
      type: typeFilter,
      status: statusFilter,
      search,
      pageSize: 50,
    }).then((res) => {
      if (cancelled) return;
      setCloudLoading(false);
      if (res.ok) {
        setCloudProfiles(res.profiles);
        setCloudKycPendingCount(res.pendingCount);
        setCloudLoadError(null);
      } else {
        setCloudProfiles([]);
        setCloudKycPendingCount(0);
        setCloudLoadError(isAr ? res.messageAr : res.messageEn);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    cloudAdminEnabled,
    typeFilter,
    statusFilter,
    search,
    cloudRefreshNonce,
    localRefreshTick,
    isAr,
  ]);

  const localProfiles = useMemo<ReviewableProfileSummary[]>(() => {
    if (cloudAdminEnabled) return [];
    const res = listProfilesForReview(state, {
      actor,
      profileType: typeFilter,
      status: statusFilter,
      search,
    });
    return res.ok ? res.data : [];
  }, [cloudAdminEnabled, state, actor, typeFilter, statusFilter, search]);

  const cloudProfileIds = useMemo(
    () => new Set((cloudProfiles ?? []).map((p) => p.profileId)),
    [cloudProfiles]
  );

  const profiles = useMemo<ReviewableProfileSummary[]>(() => {
    if (cloudAdminEnabled) return cloudProfiles ?? [];
    return localProfiles;
  }, [cloudAdminEnabled, cloudProfiles, localProfiles]);

  const [selectedProfileId, setSelectedProfileId] = useState<string>('');

  useEffect(() => {
    if (profiles.length === 0) {
      setSelectedProfileId('');
      return;
    }
    if (!profiles.some((p) => p.profileId === selectedProfileId)) {
      const firstPending = profiles.find((p) => p.verificationStatus === 'PENDING_REVIEW');
      setSelectedProfileId(firstPending?.profileId ?? profiles[0].profileId);
    }
  }, [profiles, selectedProfileId]);

  const selectedProfile = useMemo(
    () => profiles.find((p) => p.profileId === selectedProfileId) ?? profiles[0] ?? null,
    [profiles, selectedProfileId]
  );

  useEffect(() => {
    if (!cloudAdminEnabled || !selectedProfile || !cloudProfileIds.has(selectedProfile.profileId)) {
      setCloudDetails(null);
      return;
    }
    let cancelled = false;
    void getProfileDetailsViaServer(selectedProfile.profileId).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setCloudDetails({
          profileId: selectedProfile.profileId,
          decisions: res.decisions,
          notes: res.notes,
          tasks: res.tasks,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cloudAdminEnabled, selectedProfile?.profileId, cloudProfileIds, cloudRefreshNonce, localRefreshTick]);

  const selectedProfileIdForSign = selectedProfile?.profileId ?? '';
  const selectedDocKeysSignature = useMemo(() => {
    if (!selectedProfile) return '';
    return selectedProfile.documents
      .filter((d) => {
        const ref = (d.url ?? '').trim();
        return ref.length > 0 && !ref.startsWith('data:image/');
      })
      .map((d) => `${d.key}:${(d.url ?? '').trim()}`)
      .sort()
      .join('|');
  }, [selectedProfile]);

  // Fetch short-lived backend Signed URLs for every attached cloud document (P0-02)
  useEffect(() => {
    if (
      !cloudAdminEnabled ||
      !selectedProfileIdForSign ||
      !selectedDocKeysSignature ||
      !cloudProfileIds.has(selectedProfileIdForSign)
    ) {
      return;
    }
    const profileId = selectedProfileIdForSign;
    const docKeysToSign = selectedDocKeysSignature
      .split('|')
      .map((entry) => entry.slice(0, entry.indexOf(':')))
      .filter((key): key is CorrectionFieldKey => key.length > 0);
    if (docKeysToSign.length === 0) return;

    let cancelled = false;
    setSignedDocsByKey((prev) => {
      const next = { ...prev };
      for (const docKey of docKeysToSign) {
        next[`${profileId}:${docKey}`] = { status: 'loading' };
      }
      return next;
    });

    void Promise.all(
      docKeysToSign.map(async (docKey) => {
        const res = await getProfileDocumentSignedUrlViaServer(profileId, docKey);
        return { key: docKey, res };
      })
    ).then((results) => {
      if (cancelled) return;
      setSignedDocsByKey((prev) => {
        const next = { ...prev };
        for (const { key, res } of results) {
          if (res.ok) {
            next[`${profileId}:${key}`] = {
              status: 'ready',
              signedUrl: res.signedUrl,
              expiresAt: res.expiresAt,
            };
          } else {
            next[`${profileId}:${key}`] = {
              status: 'error',
              errorMessage: isAr ? res.messageAr : res.messageEn,
            };
          }
        }
        return next;
      });
    });

    return () => {
      cancelled = true;
    };
  }, [
    cloudAdminEnabled,
    selectedProfileIdForSign,
    selectedDocKeysSignature,
    cloudProfileIds,
    cloudRefreshNonce,
    localRefreshTick,
    signedDocRefreshNonce,
    isAr,
  ]);

  const history = useMemo(() => {
    if (!selectedProfile) {
      return { decisions: [], notes: [], tasks: [] };
    }
    if (cloudDetails && cloudDetails.profileId === selectedProfile.profileId) {
      return {
        decisions: cloudDetails.decisions,
        notes: cloudDetails.notes,
        tasks: cloudDetails.tasks,
      };
    }
    const res = getProfileReviewHistory(state, {
      actor,
      profileId: selectedProfile.profileId,
    });
    return res.ok ? res.data : { decisions: [], notes: [], tasks: [] };
  }, [state, actor, selectedProfile, cloudDetails]);

  const [decisionReason, setDecisionReason] = useState('');
  const [decisionInternalNote, setDecisionInternalNote] = useState('');
  const [selectedCorrFields, setSelectedCorrFields] = useState<
    Partial<Record<CorrectionFieldKey, boolean>>
  >({});
  const [standaloneNote, setStandaloneNote] = useState('');
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [confirmRejectOpen, setConfirmRejectOpen] = useState(false);

  // Reset form fields when switching target profile
  useEffect(() => {
    setDecisionReason('');
    setDecisionInternalNote('');
    setSelectedCorrFields({});
    setStandaloneNote('');
    setInlineError(null);
    setNoteError(null);
    setConfirmRejectOpen(false);
  }, [selectedProfile?.profileId]);

  const correctionFieldOptions =
    selectedProfile?.profileType === 'PROVIDER'
      ? PROVIDER_CORRECTION_FIELDS
      : CUSTOMER_CORRECTION_FIELDS;

  // AUD-R2-05 / AUD-R1-03: Segregation of Duties UI guard
  const isSelfReview = useMemo(
    () => isSelfProfileReview(selectedProfile, actor),
    [selectedProfile, actor]
  );

  const handleApprove = async () => {
    if (!selectedProfile || isSelfReview || isSubmittingDecision) return;
    setInlineError(null);
    const targetProfile = selectedProfile;
    const internalNote = decisionInternalNote.trim() || undefined;
    const token = ++decisionTokenRef.current;
    setIsSubmittingDecision(true);
    try {
      const ok = await settleBooleanMutation(() =>
        onDecideProfileReview({
          profileId: targetProfile.profileId,
          profileType: targetProfile.profileType,
          decisionType: 'APPROVED',
          internalNote,
          expectedVersion: targetProfile.reviewVersion,
        })
      );
      if (ok) {
        setDecisionReason('');
        setDecisionInternalNote('');
        setSelectedCorrFields({});
      }
    } finally {
      if (shouldClearBusyToken(decisionTokenRef.current, token)) {
        setIsSubmittingDecision(false);
      }
    }
  };

  const handleRequestChanges = async () => {
    if (!selectedProfile || isSelfReview || isSubmittingDecision) return;
    const trimmed = decisionReason.trim();
    if (trimmed.length < 3) {
      setInlineError(
        isAr
          ? 'يرجى كتابة شرح واضح للتعديلات المطلوبة (3 أحرف على الأقل).'
          : 'Please provide a clear explanation of the requested changes (3+ chars).'
      );
      return;
    }
    setInlineError(null);
    const targetProfile = selectedProfile;
    const internalNote = decisionInternalNote.trim() || undefined;
    const requestedFields: Partial<Record<CorrectionFieldKey, string>> = {};
    for (const key of correctionFieldOptions) {
      if (selectedCorrFields[key]) {
        requestedFields[key] = trimmed;
      }
    }
    const token = ++decisionTokenRef.current;
    setIsSubmittingDecision(true);
    try {
      const ok = await settleBooleanMutation(() =>
        onDecideProfileReview({
          profileId: targetProfile.profileId,
          profileType: targetProfile.profileType,
          decisionType: 'CHANGES_REQUESTED',
          reason: trimmed,
          internalNote,
          requestedFields: Object.keys(requestedFields).length > 0 ? requestedFields : undefined,
          expectedVersion: targetProfile.reviewVersion,
        })
      );
      if (ok) {
        setDecisionReason('');
        setDecisionInternalNote('');
        setSelectedCorrFields({});
      }
    } finally {
      if (shouldClearBusyToken(decisionTokenRef.current, token)) {
        setIsSubmittingDecision(false);
      }
    }
  };

  const handleRejectClick = () => {
    if (!selectedProfile || isSelfReview || isSubmittingDecision) return;
    const trimmed = decisionReason.trim();
    if (trimmed.length < 3) {
      setInlineError(
        isAr
          ? 'يجب إدخال سبب واضح للرفض قبل تأكيد رفض الملف (3 أحرف على الأقل).'
          : 'A clear rejection reason (3+ chars) is mandatory before rejecting a profile.'
      );
      return;
    }
    setInlineError(null);
    setConfirmRejectOpen(true);
  };

  const handleConfirmReject = async () => {
    if (!selectedProfile || isSelfReview || isSubmittingDecision) return;
    const targetProfile = selectedProfile;
    const reason = decisionReason.trim();
    const internalNote = decisionInternalNote.trim() || undefined;
    const token = ++decisionTokenRef.current;
    setIsSubmittingDecision(true);
    try {
      const ok = await settleBooleanMutation(() =>
        onDecideProfileReview({
          profileId: targetProfile.profileId,
          profileType: targetProfile.profileType,
          decisionType: 'REJECTED',
          reason,
          internalNote,
          expectedVersion: targetProfile.reviewVersion,
        })
      );
      if (ok) {
        setConfirmRejectOpen(false);
        setDecisionReason('');
        setDecisionInternalNote('');
        setSelectedCorrFields({});
      }
    } finally {
      if (shouldClearBusyToken(decisionTokenRef.current, token)) {
        setIsSubmittingDecision(false);
      }
    }
  };

  const handleAddNoteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile || isSubmittingNote) return;
    const trimmed = standaloneNote.trim();
    if (trimmed.length < 3) {
      setNoteError(
        isAr
          ? 'يجب أن تكون الملاحظة الداخلية 3 أحرف على الأقل.'
          : 'Internal review note must be at least 3 characters.'
      );
      return;
    }
    setNoteError(null);
    const targetProfile = selectedProfile;
    const token = ++noteTokenRef.current;
    setIsSubmittingNote(true);
    try {
      const ok = await settleBooleanMutation(() =>
        onAddProfileNote({
          profileId: targetProfile.profileId,
          profileType: targetProfile.profileType,
          note: trimmed,
        })
      );
      if (ok) {
        setStandaloneNote('');
      }
    } finally {
      if (shouldClearBusyToken(noteTokenRef.current, token)) {
        setIsSubmittingNote(false);
      }
    }
  };

  const activeCatList = categories ?? state.categories;
  const catMap = useMemo(
    () => new Map(activeCatList.map((c) => [c.id, c])),
    [activeCatList]
  );
  const providerNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of state.providers) {
      map.set(p.id, isAr ? p.fullNameAr : p.fullNameEn);
    }
    for (const p of providersForPropose ?? []) {
      map.set(p.id, p.label);
    }
    return map;
  }, [state.providers, providersForPropose, isAr]);

  const effectiveCatRequests = useMemo(
    () => (showUnifiedQueues ? categoryRequests ?? state.categoryRequests : []),
    [showUnifiedQueues, categoryRequests, state.categoryRequests]
  );
  const effectiveReclassRequests = useMemo(
    () => (showUnifiedQueues ? reclassificationRequests ?? state.reclassificationRequests : []),
    [showUnifiedQueues, reclassificationRequests, state.reclassificationRequests]
  );

  const filteredCatRequests = useMemo(() => {
    const q = catReqSearch.trim().toLowerCase();
    return effectiveCatRequests
      .filter((req) => (catReqStatusFilter === 'ALL' ? true : req.status === catReqStatusFilter))
      .filter((req) => {
        if (!q) return true;
        const provName = (providerNameMap.get(req.providerId) ?? '').toLowerCase();
        const cat = catMap.get(req.targetCategoryId);
        const catNameAr = (cat?.nameAr ?? '').toLowerCase();
        const catNameEn = (cat?.nameEn ?? '').toLowerCase();
        return (
          provName.includes(q) ||
          req.providerId.toLowerCase().includes(q) ||
          catNameAr.includes(q) ||
          catNameEn.includes(q) ||
          req.targetCategoryId.toLowerCase().includes(q) ||
          req.reason.toLowerCase().includes(q)
        );
      });
  }, [effectiveCatRequests, catReqSearch, catReqStatusFilter, providerNameMap, catMap]);

  const visibleCatRequests = useMemo(
    () => filteredCatRequests.slice(0, catReqPageSize),
    [filteredCatRequests, catReqPageSize]
  );

  const filteredReclassRequests = useMemo(() => {
    const q = reclassSearch.trim().toLowerCase();
    return effectiveReclassRequests
      .filter((req) => (reclassStatusFilter === 'ALL' ? true : req.status === reclassStatusFilter))
      .filter((req) => {
        if (!q) return true;
        const provName = (providerNameMap.get(req.providerId) ?? '').toLowerCase();
        return (
          provName.includes(q) ||
          req.providerId.toLowerCase().includes(q) ||
          req.targetProviderType.toLowerCase().includes(q) ||
          req.targetActivityType.toLowerCase().includes(q) ||
          req.reason.toLowerCase().includes(q)
        );
      });
  }, [effectiveReclassRequests, reclassSearch, reclassStatusFilter, providerNameMap]);

  const visibleReclassRequests = useMemo(
    () => filteredReclassRequests.slice(0, reclassPageSize),
    [filteredReclassRequests, reclassPageSize]
  );

  const pendingKycTotal = cloudAdminEnabled
    ? cloudKycPendingCount
    : profiles.filter((p) => p.verificationStatus === 'PENDING_REVIEW').length;
  const pendingCatTotal = effectiveCatRequests.filter(
    (r) => r.status === 'PENDING_REVIEW'
  ).length;
  const pendingReclassTotal = effectiveReclassRequests.filter(
    (r) => r.status === 'PENDING_REVIEW' || r.status === 'AWAITING_PROVIDER_CONFIRMATION'
  ).length;
  const pendingTotal = pendingKycTotal + pendingCatTotal + pendingReclassTotal;

  useEffect(() => {
    if (cloudAdminEnabled) {
      onCloudPendingCountChange?.(pendingTotal);
    }
  }, [cloudAdminEnabled, pendingTotal, onCloudPendingCountChange]);

  const handleProposeReclassSubmit = async () => {
    if (!onAdminInitiateReclassification || isProposingReclass) return;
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
    const token = ++proposeReclassTokenRef.current;
    setIsProposingReclass(true);
    try {
      const ok = await settleBooleanMutation(() =>
        onAdminInitiateReclassification({
          providerId: proposeProviderId,
          targetProviderType: proposeProvType,
          targetActivityType: proposeActType,
          reason: proposeReason.trim(),
        })
      );
      if (ok) {
        setProposeReason('');
        setShowProposeReclass(false);
      }
    } finally {
      if (shouldClearBusyToken(proposeReclassTokenRef.current, token)) {
        setIsProposingReclass(false);
      }
    }
  };

  const handleDecideCategoryRequestClick = async (
    requestId: string,
    decision: 'APPROVED' | 'REJECTED',
    adminNote: string
  ) => {
    if (!onDecideCategoryRequest || decidingCatReqId) return;
    const token = ++catReqTokenRef.current;
    setDecidingCatReqId(requestId);
    try {
      const ok = await settleBooleanMutation(() =>
        onDecideCategoryRequest(requestId, decision, adminNote)
      );
      if (ok) {
        setCatNotes((prev) => {
          const next = { ...prev };
          delete next[requestId];
          return next;
        });
      }
    } finally {
      if (shouldClearBusyToken(catReqTokenRef.current, token)) {
        setDecidingCatReqId(null);
      }
    }
  };

  const handleDecideReclassificationClick = async (
    requestId: string,
    action: 'APPROVE' | 'REJECT',
    note: string
  ) => {
    if (!onDecideReclassification || decidingReclassReqId) return;
    const token = ++reclassReqTokenRef.current;
    setDecidingReclassReqId(requestId);
    try {
      const ok = await settleBooleanMutation(() =>
        onDecideReclassification(requestId, action, note)
      );
      if (ok) {
        setReclassNotes((prev) => {
          const next = { ...prev };
          delete next[requestId];
          return next;
        });
      }
    } finally {
      if (shouldClearBusyToken(reclassReqTokenRef.current, token)) {
        setDecidingReclassReqId(null);
      }
    }
  };

  return (
    <div className="space-y-4" data-testid="profile-review-panel">
      {/* Scope Notice for Restricted PROFILE_REVIEW_ADMIN */}
      {actorRole === 'PROFILE_REVIEW_ADMIN' && (
        <div
          data-testid="profile-review-scope-banner"
          className="bg-teal-50/80 border border-teal-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs text-teal-900"
        >
          <div className="flex items-center gap-2">
            <UserCheck className="w-4 h-4 text-[#0F766E] shrink-0" />
            <span className="font-semibold">
              {isAr
                ? 'صلاحية مراجعة الملفات المخصصة (PROFILE_REVIEW_ADMIN): يمكنك مراجعة ملفات العملاء ومقدمي الخدمة، اعتمادها، رفضها، طلب التعديلات، وإضافة الملاحظات الداخلية فقط.'
                : 'Dedicated Profile Review Scope (PROFILE_REVIEW_ADMIN): Permitted to inspect, approve, reject, request changes, and add internal notes on Customer & Provider profiles only.'}
            </span>
          </div>
          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-teal-800">
            <Lock className="w-3.5 h-3.5" />
            {isAr ? 'العمليات المالية والإعدادات محجوبة' : 'Financial & settings access blocked'}
          </span>
        </div>
      )}

      {/* Unified Queue Filter Tabs for Full Admin */}
      {showUnifiedQueues && (
        <div
          data-testid="unified-review-tabs"
          className="flex flex-nowrap sm:flex-wrap items-center gap-1 p-1.5 bg-stone-200/70 rounded-lg w-fit max-w-full overflow-x-auto"
        >
          <button
            type="button"
            onClick={() => setQueueSection('ALL')}
            className={`shrink-0 min-h-[34px] px-3 py-1 text-xs font-semibold rounded-md whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
              queueSection === 'ALL'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? 'كل المراجعات' : 'All Queues'} (
            <span className="font-mono-num">{pendingTotal}</span>)
          </button>
          <button
            type="button"
            onClick={() => setQueueSection('KYC')}
            className={`shrink-0 min-h-[34px] px-3 py-1 text-xs font-semibold rounded-md whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
              queueSection === 'KYC'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? 'ملفات التوثيق' : 'KYC Profiles'} (
            <span className="font-mono-num">{pendingKycTotal}</span>)
          </button>
          <button
            type="button"
            onClick={() => setQueueSection('CATEGORIES')}
            className={`shrink-0 min-h-[34px] px-3 py-1 text-xs font-semibold rounded-md whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
              queueSection === 'CATEGORIES'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? 'طلبات التخصصات' : 'Category Requests'} (
            <span className="font-mono-num">{pendingCatTotal}</span>)
          </button>
          <button
            type="button"
            onClick={() => setQueueSection('RECLASS')}
            className={`shrink-0 min-h-[34px] px-3 py-1 text-xs font-semibold rounded-md whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F766E]/40 ${
              queueSection === 'RECLASS'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? 'طلبات نوع الحساب' : 'Account Type Changes'} (
            <span className="font-mono-num">{pendingReclassTotal}</span>)
          </button>
        </div>
      )}

      {(!showUnifiedQueues || queueSection === 'ALL' || queueSection === 'KYC') && (
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Queue Panel */}
        <section className="lg:col-span-5 bg-white border border-stone-200 rounded-xl overflow-hidden">
          <div className="p-4 border-b border-stone-200 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-[#14171A]">
                {isAr ? 'قائمة مراجعة الملفات الشخصية' : 'Profile Review Queue'}
              </h2>
              <div className="flex items-center gap-2">
                {cloudAdminEnabled && (
                  <button
                    type="button"
                    data-testid="profile-review-refresh-btn"
                    onClick={() => setLocalRefreshTick((n) => n + 1)}
                    aria-label={isAr ? 'تحديث قائمة السحابة' : 'Refresh cloud queue'}
                    className="p-1 text-stone-500 hover:text-[#0F766E] rounded"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${cloudLoading ? 'animate-spin' : ''}`} />
                  </button>
                )}
                <span className="text-xs font-mono-num text-stone-600">
                  {isAr ? `قيد المراجعة: ${pendingTotal}` : `Pending: ${pendingTotal}`}
                </span>
              </div>
            </div>
            {cloudLoadError && (
              <div
                role="alert"
                className="px-4 py-2.5 text-xs font-semibold text-[#B91C1C] bg-red-50 border-b border-red-200"
              >
                {cloudLoadError}
              </div>
            )}

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-stone-400 absolute start-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                data-testid="profile-review-search"
                placeholder={
                  isAr ? 'بحث بالاسم أو البريد أو المعرف...' : 'Search name, email, phone, or ID...'
                }
                aria-label={isAr ? 'بحث في الملفات' : 'Search profiles'}
                className="w-full min-h-[36px] ps-8 pe-3 py-1.5 text-xs border border-stone-300 rounded-lg"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <select
                aria-label={isAr ? 'نوع الحساب' : 'Profile type filter'}
                data-testid="profile-review-type-filter"
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value as 'ALL' | ProfileTargetType)}
                className="min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
              >
                <option value="ALL">{isAr ? 'العملاء ومقدمو الخدمة' : 'All Profile Types'}</option>
                <option value="PROVIDER">{isAr ? 'مقدمو الخدمة' : 'Providers'}</option>
                <option value="CUSTOMER">{isAr ? 'العملاء' : 'Customers'}</option>
              </select>

              <select
                aria-label={isAr ? 'حالة المراجعة' : 'Verification status filter'}
                data-testid="profile-review-status-filter"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as 'ALL' | KycStatus)}
                className="min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
              >
                <option value="ALL">{isAr ? 'كل الحالات' : 'All Statuses'}</option>
                <option value="PENDING_REVIEW">{labelKycStatus('PENDING_REVIEW', locale)}</option>
                <option value="APPROVED">{labelKycStatus('APPROVED', locale)}</option>
                <option value="REJECTED">{labelKycStatus('REJECTED', locale)}</option>
              </select>
            </div>
          </div>

          <div className="divide-y divide-stone-100 max-h-[680px] overflow-y-auto">
            {profiles.length === 0 ? (
              <div className="p-8 text-center text-xs text-stone-500">
                {isAr ? 'لا توجد ملفات مطابقة لمرشحات البحث الحالية.' : 'No profiles match the current filters.'}
              </div>
            ) : (
              profiles.map((item) => {
                const isSelected = selectedProfile?.profileId === item.profileId;
                return (
                  <button
                    key={item.profileId}
                    type="button"
                    data-testid={`profile-queue-item-${item.profileId}`}
                    onClick={() => setSelectedProfileId(item.profileId)}
                    className={`w-full text-start p-3.5 transition-colors flex flex-col gap-1.5 ${
                      isSelected
                        ? 'bg-teal-50/80 ring-1 ring-inset ring-[#0F766E]/35'
                        : 'hover:bg-stone-50'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-[#14171A] truncate">
                          {isAr ? item.fullNameAr : item.fullNameEn}
                        </p>
                        <p className="text-[11px] text-stone-500 truncate">{item.email}</p>
                      </div>
                      <span
                        className={`px-2 py-0.5 text-[11px] font-semibold rounded border shrink-0 ${statusColorClass(
                          item.verificationStatus
                        )}`}
                      >
                        {labelKycStatus(item.verificationStatus, locale)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11px] text-stone-500">
                      <span className="font-semibold text-stone-700 inline-flex items-center gap-1.5">
                        <span>
                          {item.profileType === 'PROVIDER'
                            ? isAr
                              ? 'مقدم خدمة'
                              : 'Provider'
                            : isAr
                            ? 'عميل'
                            : 'Customer'}
                        </span>
                        {cloudProfileIds.has(item.profileId) && (
                          <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-teal-50 text-[#0F766E] border border-teal-200 rounded">
                            {isAr ? 'سحابي' : 'Cloud'}
                          </span>
                        )}
                      </span>
                      <span className="font-mono-num">
                        {isAr ? `جولة ${item.reviewRound}` : `Round ${item.reviewRound}`} · v{item.reviewVersion}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Right Detail, Decision, Notes & History Panel */}
        <section className="lg:col-span-7 space-y-5">
          {!selectedProfile ? (
            <div className="bg-white border border-stone-200 rounded-xl p-10 text-center text-xs text-stone-500">
              {isAr ? 'اختر ملفاً من القائمة لعرض تفاصيله ومستنداته.' : 'Select a profile from the queue to inspect details and documents.'}
            </div>
          ) : (
            <>
              {/* Profile Details & Documents Card */}
              <div className="bg-white border border-stone-200 rounded-xl p-5 space-y-5">
                <div className="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-stone-100">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-base font-bold text-[#14171A]" data-testid="selected-profile-name">
                        {isAr ? selectedProfile.fullNameAr : selectedProfile.fullNameEn}
                      </h3>
                      <span className="px-2 py-0.5 text-[11px] font-semibold bg-stone-100 text-stone-700 rounded border border-stone-200">
                        {selectedProfile.profileType === 'PROVIDER'
                          ? isAr
                            ? 'مقدم خدمة'
                            : 'Provider'
                          : isAr
                          ? 'عميل'
                          : 'Customer'}
                      </span>
                    </div>
                    <p className="text-xs text-stone-500 font-mono-num">
                      ID: {selectedProfile.profileId} · {selectedProfile.email} · {selectedProfile.phone}
                    </p>
                  </div>
                  <div className="text-end space-y-1">
                    <span
                      data-testid="selected-profile-status"
                      className={`inline-block px-2.5 py-1 text-xs font-semibold rounded border ${statusColorClass(
                        selectedProfile.verificationStatus
                      )}`}
                    >
                      {labelKycStatus(selectedProfile.verificationStatus, locale)}
                    </span>
                    <p className="text-[11px] text-stone-500 font-mono-num">
                      {isAr ? `جولة المراجعة: ${selectedProfile.reviewRound}` : `Round ${selectedProfile.reviewRound}`} · v
                      {selectedProfile.reviewVersion}
                    </p>
                  </div>
                </div>

                {/* Metadata Grid */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="p-3 rounded-lg bg-stone-50 border border-stone-100">
                    <p className="text-[11px] text-stone-500">{isAr ? 'العنوان / المنطقة' : 'Address / Region'}</p>
                    <p className="mt-0.5 font-semibold text-[#14171A]">
                      {selectedProfile.address || (isAr ? 'غير محدد' : 'Not provided')}
                    </p>
                  </div>
                  <div className="p-3 rounded-lg bg-stone-50 border border-stone-100">
                    <p className="text-[11px] text-stone-500">
                      {selectedProfile.profileType === 'PROVIDER'
                        ? isAr
                          ? 'تصنيف النشاط'
                          : 'Provider Classification'
                        : isAr
                        ? 'تاريخ التسجيل'
                        : 'Registered On'}
                    </p>
                    <p className="mt-0.5 font-semibold text-[#14171A]">
                      {selectedProfile.profileType === 'PROVIDER' &&
                      selectedProfile.providerType &&
                      selectedProfile.activityType
                        ? `${labelProviderType(selectedProfile.providerType as never, locale)} · ${labelActivityType(
                            selectedProfile.activityType as never,
                            locale
                          )}`
                        : formatDateTime(selectedProfile.createdAt, locale)}
                    </p>
                  </div>
                </div>

                {/* Open Change Request Banner */}
                {selectedProfile.openTask && (
                  <div className="p-3.5 rounded-lg bg-amber-50 border border-amber-200 text-xs space-y-1">
                    <p className="font-bold text-amber-900 flex items-center gap-1.5">
                      <Clock className="w-3.5 h-3.5" />
                      {isAr ? 'طلب تعديلات مفتوح حالياً' : 'Open Change Request Task'}
                    </p>
                    <p className="text-amber-800">{selectedProfile.openTask.adminNote}</p>
                    <p className="text-[11px] text-amber-700">
                      {Object.keys(selectedProfile.openTask.requestedFields)
                        .map((k) => labelCorrectionField(k as CorrectionFieldKey, locale))
                        .join(' · ')}
                    </p>
                  </div>
                )}

                {selectedProfile.rejectionReason && (
                  <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-900">
                    <span className="font-bold">{isAr ? 'آخر سبب رفض: ' : 'Latest rejection reason: '}</span>
                    {selectedProfile.rejectionReason}
                  </div>
                )}

                {/* Submitted Documents & Photos */}
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="text-xs font-bold text-[#14171A]">
                      {isAr ? 'الصور ومستندات التحقق المرفقة' : 'Submitted Photos & Verification Documents'}
                    </h4>
                    {cloudAdminEnabled && (
                      <button
                        type="button"
                        onClick={() => setSignedDocRefreshNonce((n) => n + 1)}
                        className="text-[11px] font-semibold text-[#0F766E] hover:underline inline-flex items-center gap-1"
                      >
                        <RefreshCw className="w-3 h-3" />
                        <span>{isAr ? 'تحديث الروابط المؤقتة' : 'Refresh Signed Links'}</span>
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {selectedProfile.documents.map((docItem) => {
                      const rawRef = (docItem.url ?? '').trim();
                      const hasDoc = rawRef.length > 0;
                      const isLocalDemoDataUri = rawRef.startsWith('data:image/');
                      const signedEntry = signedDocsByKey[`${selectedProfile.profileId}:${docItem.key}`];
                      const renderSrc = isLocalDemoDataUri
                        ? rawRef
                        : signedEntry?.status === 'ready'
                        ? signedEntry.signedUrl ?? null
                        : null;

                      return (
                        <div
                          key={docItem.key}
                          className={`p-3 rounded-lg border text-xs flex items-start gap-2.5 ${
                            hasDoc
                              ? 'bg-emerald-50/40 border-emerald-200'
                              : docItem.required
                              ? 'bg-red-50/50 border-red-200'
                              : 'bg-stone-50 border-stone-200'
                          }`}
                        >
                          {hasDoc ? (
                            <FileCheck2 className="w-4 h-4 text-[#15803D] shrink-0 mt-0.5" />
                          ) : (
                            <FileWarning
                              className={`w-4 h-4 shrink-0 mt-0.5 ${
                                docItem.required ? 'text-[#B91C1C]' : 'text-stone-400'
                              }`}
                            />
                          )}
                          <div className="min-w-0 flex-1 space-y-1">
                            <p className="font-semibold text-[#14171A]">
                              {isAr ? docItem.labelAr : docItem.labelEn}
                              {docItem.required && (
                                <span className="text-[#B91C1C] ms-1">*</span>
                              )}
                            </p>
                            {hasDoc ? (
                              <div className="space-y-1.5">
                                {renderSrc ? (
                                  <a
                                    href={renderSrc}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="block"
                                  >
                                    <img
                                      src={renderSrc}
                                      alt={isAr ? docItem.labelAr : docItem.labelEn}
                                      referrerPolicy="no-referrer"
                                      className="w-full max-h-28 object-cover rounded border border-emerald-200 bg-white"
                                    />
                                  </a>
                                ) : signedEntry?.status === 'loading' ? (
                                  <p className="text-[11px] text-[#0F766E]">
                                    {isAr
                                      ? 'جاري إصدار رابط عرض مؤقت وآمن...'
                                      : 'Generating short-lived signed view link...'}
                                  </p>
                                ) : signedEntry?.status === 'error' ? (
                                  <div className="text-[11px] text-[#B91C1C] space-y-1">
                                    <p>{signedEntry.errorMessage}</p>
                                    <button
                                      type="button"
                                      onClick={() => setSignedDocRefreshNonce((n) => n + 1)}
                                      className="font-semibold text-[#0F766E] hover:underline"
                                    >
                                      {isAr ? 'إعادة طلب الرابط المؤقت' : 'Retry Signed Link'}
                                    </button>
                                  </div>
                                ) : null}
                                <p className="text-[11px] font-mono-num text-stone-600 break-all">
                                  {isLocalDemoDataUri
                                    ? isAr
                                      ? 'صورة مرفوعة (معاينة محلية)'
                                      : 'Uploaded image (local preview)'
                                    : isCanonicalKycObjectPath(rawRef)
                                    ? rawRef
                                    : isAr
                                    ? 'مرجع خاص محمي'
                                    : 'Protected private reference'}
                                </p>
                                {signedEntry?.status === 'ready' && signedEntry.expiresAt && (
                                  <p className="text-[10px] text-stone-500 flex items-center gap-1">
                                    <Lock className="w-3 h-3 shrink-0" />
                                    <span>
                                      {isAr
                                        ? `رابط مؤقت ينتهي: ${formatDateTime(signedEntry.expiresAt, locale)}`
                                        : `Short-lived link expires: ${formatDateTime(signedEntry.expiresAt, locale)}`}
                                    </span>
                                  </p>
                                )}
                              </div>
                            ) : (
                              <p className="text-[11px] text-stone-500">
                                {docItem.required
                                  ? isAr
                                    ? 'مستند إلزامي غير مرفق'
                                    : 'Required document missing'
                                  : isAr
                                  ? 'غير مرفق (اختياري)'
                                  : 'Not uploaded (optional)'}
                              </p>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Review Decision Form */}
                <div className="pt-4 border-t border-stone-200 space-y-3.5">
                  <h4 className="text-xs font-bold text-[#14171A]">
                    {isAr ? 'اتخاذ قرار المراجعة' : 'Record Profile Review Decision'}
                  </h4>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="profile-review-reason"
                      className="block text-[11px] font-semibold text-stone-600"
                    >
                      {isAr
                        ? 'سبب الرفض أو شرح التعديلات المطلوبة (إلزامي عند الرفض أو طلب تعديلات — يظهر للمستخدم)'
                        : 'Rejection reason or change-request explanation (mandatory for Reject / Request Changes — shown to user)'}
                    </label>
                    <textarea
                      id="profile-review-reason"
                      data-testid="profile-review-reason-input"
                      rows={2}
                      value={decisionReason}
                      onChange={(e) => {
                        setDecisionReason(e.target.value);
                        if (inlineError) setInlineError(null);
                      }}
                      placeholder={
                        isAr
                          ? 'مثال: صورة ظهر البطاقة غير واضحة، يرجى إعادة الرفع بإضاءة أفضل...'
                          : 'e.g., National ID back image is blurry; please re-upload clearly...'
                      }
                      className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg"
                    />
                  </div>

                  {/* Specific fields for Request Changes */}
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-semibold text-stone-500">
                      {isAr
                        ? 'تحديد الحقول المطلوب تعديلها (اختياري عند طلب التعديلات)'
                        : 'Fields needing correction (optional for Request Changes)'}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {correctionFieldOptions.map((key) => {
                        const checked = Boolean(selectedCorrFields[key]);
                        return (
                          <label
                            key={key}
                            className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-medium cursor-pointer inline-flex items-center gap-1.5 ${
                              checked
                                ? 'bg-amber-50 border-amber-300 text-amber-900'
                                : 'bg-stone-50 border-stone-200 text-stone-600'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                setSelectedCorrFields((prev) => ({
                                  ...prev,
                                  [key]: e.target.checked,
                                }))
                              }
                              className="rounded border-stone-300"
                            />
                            <span>{labelCorrectionField(key, locale)}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="profile-review-decision-note"
                      className="block text-[11px] font-semibold text-stone-600"
                    >
                      {isAr
                        ? 'ملاحظة داخلية مرافقة للقرار (اختياري — سرية للمراجعين فقط ولا تظهر للمستخدم)'
                        : 'Internal note attached to decision (optional — reviewers only, never shown to user)'}
                    </label>
                    <input
                      id="profile-review-decision-note"
                      type="text"
                      value={decisionInternalNote}
                      onChange={(e) => setDecisionInternalNote(e.target.value)}
                      placeholder={
                        isAr ? 'ملاحظة توثيق داخلية لفريق المراجعة...' : 'Internal audit context for reviewers...'
                      }
                      className="w-full min-h-[36px] px-3 py-1.5 text-xs border border-stone-300 rounded-lg"
                    />
                  </div>

                  {isSelfReview && (
                    <div
                      role="status"
                      data-testid="self-review-guard-banner"
                      className="p-3 rounded-lg bg-amber-50 border border-amber-300 text-xs text-amber-900 flex items-start gap-2"
                    >
                      <ShieldAlert className="w-4 h-4 text-[#B45309] shrink-0 mt-0.5" />
                      <div className="space-y-0.5">
                        <p className="font-bold">
                          {isAr
                            ? 'الفصل بين المهام — لا يمكنك مراجعة ملفك الشخصي'
                            : 'Segregation of Duties — Self-Review Restricted'}
                        </p>
                        <p className="text-[11px] text-amber-800">
                          {isAr
                            ? 'هذا الملف يخص حسابك المسجّل حالياً. تم تعطيل أزرار الاعتماد وطلب التعديلات والرفض، ويجب أن يقوم مشرف آخر باتخاذ القرار.'
                            : 'This profile belongs to your currently signed-in account. Approve, Request Changes, and Reject actions are disabled; another reviewer must decide on this profile.'}
                        </p>
                      </div>
                    </div>
                  )}

                  {inlineError && (
                    <p
                      role="alert"
                      data-testid="profile-review-error"
                      className="text-xs font-semibold text-[#B91C1C] bg-red-50 border border-red-200 rounded-lg px-3 py-2"
                    >
                      {inlineError}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center gap-2.5 pt-1">
                    <button
                      type="button"
                      data-testid="btn-approve-profile"
                      disabled={isSelfReview || isSubmittingDecision}
                      onClick={() => void handleApprove()}
                      className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#0D655E] rounded-lg inline-flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      <span>
                        {isSubmittingDecision
                          ? isAr
                            ? 'جارٍ التنفيذ...'
                            : 'Submitting...'
                          : isAr
                          ? 'اعتماد الملف'
                          : 'Approve Profile'}
                      </span>
                    </button>

                    <button
                      type="button"
                      data-testid="btn-request-changes-profile"
                      disabled={isSelfReview || isSubmittingDecision}
                      onClick={() => void handleRequestChanges()}
                      className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#B45309] hover:bg-[#92400E] rounded-lg inline-flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <RotateCcw className="w-4 h-4" />
                      <span>
                        {isSubmittingDecision
                          ? isAr
                            ? 'جارٍ التنفيذ...'
                            : 'Submitting...'
                          : isAr
                          ? 'طلب تعديلات'
                          : 'Request Changes'}
                      </span>
                    </button>

                    <button
                      type="button"
                      data-testid="btn-reject-profile"
                      disabled={isSelfReview || isSubmittingDecision}
                      onClick={handleRejectClick}
                      className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#B91C1C] hover:bg-[#991B1B] rounded-lg inline-flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <XCircle className="w-4 h-4" />
                      <span>{isAr ? 'رفض الملف' : 'Reject Profile'}</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Standalone Append-Only Internal Review Notes Card */}
              <div className="bg-white border border-stone-200 rounded-xl p-5 space-y-3.5">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-sm font-bold text-[#14171A] flex items-center gap-1.5">
                    <MessageSquarePlus className="w-4 h-4 text-[#0F766E]" />
                    <span>{isAr ? 'ملاحظات المراجعة الداخلية' : 'Internal Review Notes'}</span>
                  </h4>
                  <span className="text-[11px] font-semibold text-stone-500 inline-flex items-center gap-1">
                    <Lock className="w-3 h-3" />
                    {isAr ? 'للمراجعين فقط' : 'Internal only'}
                  </span>
                </div>

                <form onSubmit={(e) => void handleAddNoteSubmit(e)} className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={standaloneNote}
                    data-testid="internal-note-input"
                    disabled={isSubmittingNote}
                    onChange={(e) => {
                      setStandaloneNote(e.target.value);
                      if (noteError) setNoteError(null);
                    }}
                    placeholder={
                      isAr
                        ? 'أضف ملاحظة داخلية دائمة حول هذا الملف...'
                        : 'Add an append-only internal note for this profile...'
                    }
                    className="flex-1 min-h-[38px] px-3 py-1.5 text-xs border border-stone-300 rounded-lg disabled:bg-stone-100"
                  />
                  <button
                    type="submit"
                    data-testid="btn-add-internal-note"
                    disabled={isSubmittingNote}
                    className="min-h-[38px] px-4 py-1.5 text-xs font-semibold text-[#14171A] bg-stone-100 hover:bg-stone-200 border border-stone-300 rounded-lg whitespace-nowrap disabled:opacity-50"
                  >
                    {isSubmittingNote
                      ? isAr
                        ? 'جارٍ الحفظ...'
                        : 'Saving...'
                      : isAr
                      ? 'حفظ الملاحظة'
                      : 'Add Note'}
                  </button>
                </form>

                {noteError && (
                  <p className="text-xs font-semibold text-[#B91C1C]">{noteError}</p>
                )}

                {history.notes.length > 0 && (
                  <div className="space-y-2 pt-1" data-testid="internal-notes-list">
                    {history.notes.map((n) => (
                      <div
                        key={n.id}
                        className="p-3 rounded-lg bg-stone-50 border border-stone-200 text-xs space-y-1"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-500">
                          <span className="font-semibold text-stone-700">
                            {n.reviewerName} · {labelAdminRole(n.reviewerRole, locale)}
                          </span>
                          <span className="font-mono-num">{formatDateTime(n.createdAt, locale)}</span>
                        </div>
                        <p className="text-[#14171A]">{n.note}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Append-Only Profile Review History Card */}
              <div className="bg-white border border-stone-200 rounded-xl p-5 space-y-3.5">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-sm font-bold text-[#14171A]">
                    {isAr ? 'سجل قرارات المراجعة (غير قابل للتعديل)' : 'Profile Review History (Append-Only)'}
                  </h4>
                  <span className="text-xs font-mono-num text-stone-500">
                    {history.decisions.length}
                  </span>
                </div>

                {history.decisions.length === 0 ? (
                  <p className="text-xs text-stone-500">
                    {isAr
                      ? 'لا توجد قرارات مراجعة مسجلة لهذا الملف حتى الآن.'
                      : 'No review decisions recorded for this profile yet.'}
                  </p>
                ) : (
                  <div className="space-y-2.5" data-testid="profile-review-history-list">
                    {history.decisions.map((rec) => (
                      <div
                        key={rec.id}
                        className="p-3.5 rounded-lg border border-stone-200 bg-stone-50/60 text-xs space-y-1.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`px-2 py-0.5 text-[11px] font-semibold rounded border ${statusColorClass(
                                rec.decisionType
                              )}`}
                            >
                              {labelProfileReviewDecision(rec.decisionType, locale)}
                            </span>
                            <span className="text-[11px] font-mono-num text-stone-600">
                              {labelKycStatus(rec.previousStatus, locale)} →{' '}
                              {labelKycStatus(rec.newStatus, locale)} (v{rec.previousVersion} → v
                              {rec.newVersion})
                            </span>
                          </div>
                          <span className="text-[11px] font-mono-num text-stone-500">
                            {formatDateTime(rec.createdAt, locale)}
                          </span>
                        </div>
                        <p className="text-[11px] text-stone-600">
                          <span className="font-semibold text-[#14171A]">{rec.reviewerName}</span> (
                          {labelAdminRole(rec.reviewerRole, locale)})
                        </p>
                        {rec.reason && (
                          <p className="text-[#14171A]">
                            <span className="font-semibold text-stone-600">
                              {isAr ? 'السبب: ' : 'Reason: '}
                            </span>
                            {rec.reason}
                          </p>
                        )}
                        {rec.internalNote && (
                          <p className="text-[11px] text-stone-600 bg-white border border-stone-200 rounded px-2.5 py-1.5">
                            <span className="font-semibold">{isAr ? 'ملاحظة داخلية: ' : 'Internal note: '}</span>
                            {rec.internalNote}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </div>
      )}

      {/* Unified Category Requests & Provider Reclassifications Queues (Full Admin Only) */}
      {showUnifiedQueues && (queueSection === 'ALL' || queueSection === 'CATEGORIES' || queueSection === 'RECLASS') && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {(queueSection === 'ALL' || queueSection === 'CATEGORIES') && (
            <section
              data-testid="unified-category-requests-section"
              className={`bg-white border border-stone-200 rounded-xl p-5 space-y-3 ${
                queueSection === 'CATEGORIES' ? 'lg:col-span-2' : ''
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-[#14171A]">
                  {isAr ? 'طلبات تغيير وإضافة التخصصات' : 'Category Change Approvals'}
                </h3>
                <span className="text-xs font-mono-num text-stone-500">
                  {pendingCatTotal} {isAr ? 'معلق' : 'pending'}
                </span>
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <div className="relative flex-1">
                  <Search className="w-3.5 h-3.5 text-stone-400 absolute start-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    data-testid="cat-req-search"
                    value={catReqSearch}
                    onChange={(e) => {
                      setCatReqSearch(e.target.value);
                      setCatReqPageSize(25);
                    }}
                    placeholder={isAr ? 'بحث بالاسم أو الفئة أو السبب...' : 'Search provider, category, or reason...'}
                    aria-label={isAr ? 'بحث في طلبات التخصصات' : 'Search category requests'}
                    className="w-full min-h-[34px] ps-8 pe-2.5 py-1 text-xs border border-stone-300 rounded-lg"
                  />
                </div>
                <select
                  data-testid="cat-req-status-filter"
                  aria-label={isAr ? 'تصفية طلبات التخصصات حسب الحالة' : 'Filter category requests by status'}
                  value={catReqStatusFilter}
                  onChange={(e) => {
                    setCatReqStatusFilter(
                      e.target.value as 'ALL' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED'
                    );
                    setCatReqPageSize(25);
                  }}
                  className="min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
                >
                  <option value="ALL">{isAr ? 'كل الحالات' : 'All Statuses'}</option>
                  <option value="PENDING_REVIEW">{labelWorkflowStatus('PENDING_REVIEW', locale)}</option>
                  <option value="APPROVED">{labelWorkflowStatus('APPROVED', locale)}</option>
                  <option value="REJECTED">{labelWorkflowStatus('REJECTED', locale)}</option>
                </select>
              </div>
              {filteredCatRequests.length === 0 ? (
                <p className="text-xs text-stone-500">
                  {effectiveCatRequests.length === 0
                    ? isAr
                      ? 'لا توجد طلبات.'
                      : 'No requests.'
                    : isAr
                    ? 'لا توجد طلبات مطابقة للتصفية.'
                    : 'No matching category requests.'}
                </p>
              ) : (
                <>
                  <div className="divide-y divide-stone-100">
                    {visibleCatRequests.map((req) => {
                      const targetCat = catMap.get(req.targetCategoryId);
                      const noteVal = catNotes[req.id] ?? '';
                      return (
                        <div key={req.id} className="py-3 space-y-2">
                          <div className="flex items-center justify-between text-xs gap-2">
                            <span className="font-bold text-[#14171A]">
                              {providerNameMap.get(req.providerId) ?? req.providerId}
                            </span>
                            <span className={`font-semibold ${statusColorClass(req.status)}`}>
                              {labelWorkflowStatus(req.status, locale)}
                            </span>
                          </div>
                          <p className="text-xs text-stone-600">
                            {labelCategoryRequestType(req.requestType, locale)} →{' '}
                            {isAr
                              ? targetCat?.nameAr ?? req.targetCategoryId
                              : targetCat?.nameEn ?? req.targetCategoryId}{' '}
                            · {req.reason}
                          </p>
                          {req.status === 'PENDING_REVIEW' && onDecideCategoryRequest && (
                            <div className="space-y-2 pt-1">
                              <input
                                type="text"
                                value={noteVal}
                                onChange={(e) =>
                                  setCatNotes((prev) => ({ ...prev, [req.id]: e.target.value }))
                                }
                                placeholder={
                                  isAr ? 'ملاحظة القرار (اختياري)...' : 'Decision note (optional)...'
                                }
                                className="w-full min-h-[34px] px-2.5 py-1 text-xs border border-stone-300 rounded-lg"
                              />
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  disabled={Boolean(decidingCatReqId)}
                                  onClick={() =>
                                    void handleDecideCategoryRequestClick(
                                      req.id,
                                      'APPROVED',
                                      noteVal.trim() || (isAr ? 'معتمد من الإدارة' : 'Approved')
                                    )
                                  }
                                  className="min-h-[32px] px-3 py-1 text-xs font-semibold text-white bg-[#0F766E] rounded-md disabled:opacity-40"
                                >
                                  {decidingCatReqId === req.id
                                    ? isAr
                                      ? 'جارٍ التنفيذ...'
                                      : 'Saving...'
                                    : isAr
                                    ? 'اعتماد'
                                    : 'Approve'}
                                </button>
                                <button
                                  type="button"
                                  disabled={Boolean(decidingCatReqId)}
                                  onClick={() =>
                                    void handleDecideCategoryRequestClick(
                                      req.id,
                                      'REJECTED',
                                      noteVal.trim() ||
                                        (isAr ? 'مرفوض لعدم استيفاء الشروط' : 'Rejected')
                                    )
                                  }
                                  className="min-h-[32px] px-3 py-1 text-xs font-semibold text-[#B91C1C] border border-red-200 rounded-md disabled:opacity-40"
                                >
                                  {isAr ? 'رفض' : 'Reject'}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  {filteredCatRequests.length > visibleCatRequests.length && (
                    <div className="pt-2 flex justify-center">
                      <button
                        type="button"
                        data-testid="cat-req-load-more"
                        onClick={() => setCatReqPageSize((n) => n + 25)}
                        className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
                      >
                        {isAr
                          ? `عرض المزيد (${visibleCatRequests.length} / ${filteredCatRequests.length})`
                          : `Load More (${visibleCatRequests.length} / ${filteredCatRequests.length})`}
                      </button>
                    </div>
                  )}
                </>
              )}
            </section>
          )}

          {(queueSection === 'ALL' || queueSection === 'RECLASS') && (
            <section
              data-testid="unified-reclass-requests-section"
              className={`bg-white border border-stone-200 rounded-xl p-5 space-y-3 ${
                queueSection === 'RECLASS' ? 'lg:col-span-2' : ''
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-[#14171A]">
                  {isAr ? 'طلبات تغيير نوع الحساب (صنايعي / محل / هجين)' : 'Provider Reclassification Queue'}
                </h3>
                {onAdminInitiateReclassification && (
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
                      ? '+ اقتراح تعديل نوع حساب'
                      : '+ Propose Reclassification'}
                  </button>
                )}
              </div>

              {showProposeReclass && onAdminInitiateReclassification && (
                <div className="p-3.5 rounded-lg bg-stone-50 border border-stone-200 space-y-2.5">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <select
                      aria-label={isAr ? 'اختر مقدم الخدمة' : 'Select provider'}
                      value={proposeProviderId}
                      onChange={(e) => setProposeProviderId(e.target.value)}
                      className="min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
                    >
                      {(providersForPropose && providersForPropose.length > 0
                        ? providersForPropose
                        : state.providers.slice(0, 100).map((p) => ({
                            id: p.id,
                            label: isAr ? p.fullNameAr : p.fullNameEn,
                          }))
                      ).map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={isAr ? 'نوع الحساب المستهدف' : 'Target provider type'}
                      value={proposeProvType}
                      onChange={(e) => setProposeProvType(e.target.value as ProviderType)}
                      className="min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
                    >
                      {(
                        [
                          'CRAFTSMAN',
                          'SHOP_STORE',
                          'TRADER_MERCHANT',
                          'SERVICE_PROVIDER',
                          'HYBRID',
                        ] as ProviderType[]
                      ).map((pt) => (
                        <option key={pt} value={pt}>
                          {labelProviderType(pt, locale)}
                        </option>
                      ))}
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
                        isAr ? 'سبب مقترح تعديل نوع الحساب...' : 'Reason for proposed reclassification...'
                      }
                      className="flex-1 min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
                    />
                    <button
                      type="button"
                      disabled={isProposingReclass}
                      onClick={() => void handleProposeReclassSubmit()}
                      className="min-h-[34px] px-3 py-1 text-xs font-semibold text-white bg-[#0F766E] rounded-lg whitespace-nowrap disabled:opacity-50"
                    >
                      {isProposingReclass
                        ? isAr
                          ? 'جارٍ الإرسال...'
                          : 'Sending...'
                        : isAr
                        ? 'إرسال المقترح'
                        : 'Send Proposal'}
                    </button>
                  </div>
                  {proposeError && (
                    <p className="text-xs text-[#B91C1C]" role="alert">
                      {proposeError}
                    </p>
                  )}
                </div>
              )}

              <div className="flex flex-col sm:flex-row gap-2">
                <div className="relative flex-1">
                  <Search className="w-3.5 h-3.5 text-stone-400 absolute start-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    data-testid="reclass-req-search"
                    value={reclassSearch}
                    onChange={(e) => {
                      setReclassSearch(e.target.value);
                      setReclassPageSize(25);
                    }}
                    placeholder={isAr ? 'بحث بالاسم أو النوع أو السبب...' : 'Search provider, type, or reason...'}
                    aria-label={isAr ? 'بحث في طلبات تعديل نوع الحساب' : 'Search reclassification requests'}
                    className="w-full min-h-[34px] ps-8 pe-2.5 py-1 text-xs border border-stone-300 rounded-lg"
                  />
                </div>
                <select
                  data-testid="reclass-req-status-filter"
                  aria-label={isAr ? 'تصفية طلبات نوع الحساب حسب الحالة' : 'Filter reclassification requests by status'}
                  value={reclassStatusFilter}
                  onChange={(e) => {
                    setReclassStatusFilter(
                      e.target.value as
                        | 'ALL'
                        | 'PENDING_REVIEW'
                        | 'AWAITING_PROVIDER_CONFIRMATION'
                        | 'APPROVED'
                        | 'REJECTED'
                        | 'DECLINED'
                    );
                    setReclassPageSize(25);
                  }}
                  className="min-h-[34px] px-2.5 py-1 text-xs bg-white border border-stone-300 rounded-lg"
                >
                  <option value="ALL">{isAr ? 'كل الحالات' : 'All Statuses'}</option>
                  <option value="PENDING_REVIEW">{labelWorkflowStatus('PENDING_REVIEW', locale)}</option>
                  <option value="AWAITING_PROVIDER_CONFIRMATION">
                    {labelWorkflowStatus('AWAITING_PROVIDER_CONFIRMATION', locale)}
                  </option>
                  <option value="APPROVED">{labelWorkflowStatus('APPROVED', locale)}</option>
                  <option value="REJECTED">{labelWorkflowStatus('REJECTED', locale)}</option>
                  <option value="DECLINED">{labelWorkflowStatus('DECLINED', locale)}</option>
                </select>
              </div>

              {filteredReclassRequests.length === 0 ? (
                <p className="text-xs text-stone-500">
                  {effectiveReclassRequests.length === 0
                    ? isAr
                      ? 'لا توجد طلبات تعديل نوع حساب حالياً.'
                      : 'No reclassification requests yet.'
                    : isAr
                    ? 'لا توجد طلبات مطابقة للتصفية.'
                    : 'No matching reclassification requests.'}
                </p>
              ) : (
                <>
                  <div className="divide-y divide-stone-100">
                    {visibleReclassRequests.map((req) => {
                      const noteVal = reclassNotes[req.id] ?? '';
                      return (
                        <div key={req.id} className="py-3 space-y-2">
                          <div className="flex items-center justify-between text-xs gap-2">
                            <span className="font-bold text-[#14171A]">
                              {providerNameMap.get(req.providerId) ?? req.providerId}
                            </span>
                            <span className={`font-semibold ${statusColorClass(req.status)}`}>
                              {labelWorkflowStatus(req.status, locale)}
                            </span>
                          </div>
                          <p className="text-xs text-stone-600">
                            {labelProviderType(req.targetProviderType, locale)} ·{' '}
                            {labelActivityType(req.targetActivityType, locale)} — {req.reason}
                          </p>
                          {req.status === 'PENDING_REVIEW' && onDecideReclassification && (
                            <div className="space-y-2 pt-1">
                              <input
                                type="text"
                                value={noteVal}
                                onChange={(e) =>
                                  setReclassNotes((prev) => ({ ...prev, [req.id]: e.target.value }))
                                }
                                placeholder={
                                  isAr ? 'ملاحظة الاعتماد أو الرفض...' : 'Approval or rejection note...'
                                }
                                className="w-full min-h-[34px] px-2.5 py-1 text-xs border border-stone-300 rounded-lg"
                              />
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  disabled={Boolean(decidingReclassReqId)}
                                  onClick={() =>
                                    void handleDecideReclassificationClick(
                                      req.id,
                                      'APPROVE',
                                      noteVal.trim() || (isAr ? 'تم التحقق والاعتماد' : 'Verified')
                                    )
                                  }
                                  className="min-h-[32px] px-3 py-1 text-xs font-semibold text-white bg-[#0F766E] rounded-md disabled:opacity-40"
                                >
                                  {decidingReclassReqId === req.id
                                    ? isAr
                                      ? 'جارٍ التنفيذ...'
                                      : 'Saving...'
                                    : isAr
                                    ? 'اعتماد'
                                    : 'Approve'}
                                </button>
                                <button
                                  type="button"
                                  disabled={Boolean(decidingReclassReqId)}
                                  onClick={() =>
                                    void handleDecideReclassificationClick(
                                      req.id,
                                      'REJECT',
                                      noteVal.trim() ||
                                        (isAr ? 'المستندات غير مكتملة' : 'Missing evidence')
                                    )
                                  }
                                  className="min-h-[32px] px-3 py-1 text-xs font-semibold text-[#B91C1C] border border-red-200 rounded-md disabled:opacity-40"
                                >
                                  {isAr ? 'رفض' : 'Reject'}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  {filteredReclassRequests.length > visibleReclassRequests.length && (
                    <div className="pt-2 flex justify-center">
                      <button
                        type="button"
                        data-testid="reclass-req-load-more"
                        onClick={() => setReclassPageSize((n) => n + 25)}
                        className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
                      >
                        {isAr
                          ? `عرض المزيد (${visibleReclassRequests.length} / ${filteredReclassRequests.length})`
                          : `Load More (${visibleReclassRequests.length} / ${filteredReclassRequests.length})`}
                      </button>
                    </div>
                  )}
                </>
              )}
            </section>
          )}
        </div>
      )}

      {/* Mandatory Rejection Confirmation Modal */}
      <ConfirmDialog
        open={confirmRejectOpen && Boolean(selectedProfile)}
        locale={locale}
        tone="danger"
        title={isAr ? 'تأكيد رفض الملف الشخصي' : 'Confirm Profile Rejection'}
        description={
          selectedProfile
            ? isAr
              ? `سيتم رفض ملف "${selectedProfile.fullNameAr}" وتسجيل السبب في سجل المراجعة وإشعار صاحب الحساب. السبب: "${decisionReason.trim()}".`
              : `This will reject "${selectedProfile.fullNameEn}", record the decision in the append-only audit history, and notify the user. Reason: "${decisionReason.trim()}".`
            : ''
        }
        confirmLabel={
          isSubmittingDecision
            ? isAr
              ? 'جارٍ الرفض...'
              : 'Rejecting...'
            : isAr
            ? 'تأكيد الرفض'
            : 'Confirm Reject'
        }
        busy={isSubmittingDecision}
        onCancel={() => {
          if (!isSubmittingDecision) setConfirmRejectOpen(false);
        }}
        onConfirm={() => void handleConfirmReject()}
      />
    </div>
  );
};
