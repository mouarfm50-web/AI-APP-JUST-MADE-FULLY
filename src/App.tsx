/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Bell,
  Briefcase,
  ChevronLeft,
  ChevronRight,
  FileText,
  Globe,
  LogIn,
  LogOut,
  Mail,
  Menu,
  RotateCcw,
  Shield,
  ShieldCheck,
  User as UserIcon,
  Wrench,
  X,
} from 'lucide-react';
import {
  acceptJobMatch,
  adminCreateCategory,
  adminDecideCategoryChangeRequest,
  adminDeleteFeeConfig,
  adminDeleteOrDeactivateCategory,
  adminGrantPromotionCredit,
  adminReactivateCategory,
  adminResetFeeExceptions,
  adminReviewKyc,
  adminSetAccountStatus,
  adminToggleReviewVisibility,
  adminUpdateCategoryConfig,
  adminUpdatePlatformSettings,
  adminUpdateWalkingDeliverySettings,
  adminUpsertFeeConfig,
  createAndOptionallyPublishJob,
  customerCancelOpenJob,
  customerDeleteDraftJob,
  decideReclassificationRequest,
  markAdminMessageReadInState,
  markAllAdminMessagesReadInState,
  providerHandleCorrection,
  providerToggleServiceListing,
  providerUpdateOperationalProfile,
  publishDraftJob,
  replyComplaintInState,
  runFinancialMaintenance,
  sendMatchChatMessage,
  submitCategoryChangeRequest,
  submitComplaintInState,
  submitMatchReview,
  submitReclassificationRequest,
  topUpWallet,
  type EngineResult,
} from './domain/engine';
import { countCategoryReferencesInState } from './domain/categories';
import {
  isValidPurchaseCashTier,
  normalizeWalkingDeliverySettings,
} from './domain/walkingDelivery';
import {
  addProfileInternalReviewNote,
  assignProfileReviewAdminRole,
  decideProfileReview,
  revokeProfileReviewAdminRole,
  type AdminActorIdentity,
} from './domain/profileReview';
import { createInitialMarketplaceState } from './domain/seed';
import type {
  AdminMessageRecord,
  AdminRole,
  CategoryReferenceReport,
  ComplaintCategory,
  ComplaintRecord,
  ComplaintUserRoleContext,
  JobRequest,
  JobStatus,
  Locale,
  MarketplaceState,
  MatchRecord,
  PromotionCredit,
  UserRole,
} from './domain/types';
import {
  checkIsVerifiedAdmin,
  resolveVerifiedAdminRole,
  signInWithGoogle,
  signOutUser,
  subscribeScopedMatchMessages,
  subscribeToAuth,
} from './lib/firebase';
import { backfillGeohashesInState, computeGeoFields } from './domain/geohash';
import { marketplaceListenerManager } from './lib/realtimeStore';
import { labelAdminRole, labelKycStatus } from './i18n/translations';
import { fetchPaymobPaymentStatus } from './lib/paymobClient';
import {
  acceptJobViaServer,
  cancelJobViaServer,
  deleteDraftJobViaServer,
  fetchMatchMessagesFromServer,
  fetchOpenJobsFromServer,
  getCloudPublishFeedback,
  publishJobViaServer,
  saveDraftJobViaServer,
  sendMatchMessageViaServer,
  submitMatchReviewViaServer,
} from './lib/jobsClient';
import {
  activateProviderViaServer,
  bootstrapMeViaServer,
  fetchMeStateFromServer,
  fetchMyAdminMessagesFromServer,
  fetchMyComplaintsFromServer,
  fetchPublicMarketplaceConfig,
  markAdminMessageReadViaServer,
  markAllAdminMessagesReadViaServer,
  respondReclassificationViaServer,
  submitCategoryRequestViaServer,
  submitComplaintViaServer,
  submitReclassificationViaServer,
  toggleServiceListingViaServer,
  updateCustomerProfileViaServer,
  updateProviderAvailabilityViaServer,
  updateProviderProfileViaServer,
  type ClientCloudAccountProfile,
  type ClientIncomingFounderTransfer,
} from './lib/accountClient';
import {
  applyCloudAccountProfileIntoMarketplace,
  applyPublicMarketplaceConfigIntoMarketplace,
  mergeCloudAccountStateIntoMarketplace,
  upsertSignedInUserInState,
} from './lib/cloudStateSync';
import {
  acceptFounderTransferViaServer,
  addProfileNoteViaServer,
  assignProfileReviewAdminViaServer,
  bootstrapFounderViaServer,
  cancelFounderTransferViaServer,
  createCategoryViaServer,
  decideCategoryRequestViaServer,
  decideProfileReviewViaServer,
  decideReclassificationViaServer,
  deleteFeeConfigViaServer,
  deleteOrDeactivateCategoryViaServer,
  executeCloudSinglePromoGrant,
  grantAdminPromotion,
  initiateReclassificationViaServer,
  reactivateCategoryViaServer,
  resetFeeExceptionsViaServer,
  revokeProfileReviewAdminViaServer,
  runMaintenanceViaServer,
  toggleReviewVisibilityViaServer,
  updateAccountStatusViaServer,
  updateCategoryConfigViaServer,
  updatePlatformSettingsViaServer,
  updateWalkingDeliverySettingsViaServer,
  upsertFeeConfigViaServer,
} from './lib/adminClient';
import {
  beginAuthenticatedSession,
  canAccessAdminConsole,
  canFallbackToDemoMutation,
  clearDemoStateStorage,
  createAuthenticatedCustomerStub,
  createCleanAuthenticatedMarketplaceState,
  createUnactivatedCloudProviderStub,
  DEMO_STATE_STORAGE_KEY,
  executeUnifiedSignOutCleanup,
  filterVisibleAdminCandidates,
  filterVisibleCustomers,
  filterVisibleProviders,
  guardCloudOnlyLocalMutation,
  isSessionActiveFor,
  loadSavedLocalePreference,
  persistDemoStateIfAllowed,
  sanitizeMarketplaceStateForAuthenticatedUser,
  saveLocalePreference,
} from './lib/clientSessionGuard';
import type { CustomerTab } from './components/CustomerWorkspace';
import type { ProviderTab } from './components/ProviderWorkspace';
import type { AdminTab } from './components/AdminWorkspace';
import { ConfirmDialog } from './components/ConfirmDialog';
import { isLockedDeletionStatus } from './lib/accountDeletionClient';
import {
  LegalPagesView,
  PlatformExplainerCard,
  parseLegalRoute,
  type LegalRoute,
} from './components/LegalPagesView';
import { buildSupportMailtoHref, resolveSupportEmail } from './lib/supportContact';

const AccountDeletionPanel = lazy(() =>
  import('./components/AccountDeletionPanel').then((m) => ({ default: m.AccountDeletionPanel }))
);
const CustomerWorkspace = lazy(() =>
  import('./components/CustomerWorkspace').then((m) => ({ default: m.CustomerWorkspace }))
);
const ProviderWorkspace = lazy(() =>
  import('./components/ProviderWorkspace').then((m) => ({ default: m.ProviderWorkspace }))
);
const AdminWorkspace = lazy(() =>
  import('./components/AdminWorkspace').then((m) => ({ default: m.AdminWorkspace }))
);
const MatchChatModal = lazy(() =>
  import('./components/MatchChatModal').then((m) => ({ default: m.MatchChatModal }))
);
const NotificationsPanel = lazy(() =>
  import('./components/NotificationsPanel').then((m) => ({ default: m.NotificationsPanel }))
);

const STORAGE_KEY = DEMO_STATE_STORAGE_KEY;
const ACTIVE_ROLE_SESSION_KEY = 'sanayee_active_role';

function loadPersistedActiveRole(): UserRole {
  if (typeof window === 'undefined') return 'CUSTOMER';
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_ROLE_SESSION_KEY);
    if (raw === 'CUSTOMER' || raw === 'PROVIDER' || raw === 'ADMIN') {
      return raw;
    }
  } catch {
    // Ignore unavailable or restricted sessionStorage
  }
  return 'CUSTOMER';
}

function savePersistedActiveRole(role: UserRole): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(ACTIVE_ROLE_SESSION_KEY, role);
  } catch {
    // Ignore unavailable or restricted sessionStorage
  }
}

interface ToastMessage {
  kind: 'success' | 'warning' | 'error';
  text: string;
}

function loadPersistedState(): MarketplaceState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as MarketplaceState;
      if (parsed && Array.isArray(parsed.categories) && Array.isArray(parsed.providers)) {
        const backfilled = backfillGeohashesInState(parsed).state;
        return {
          ...backfilled,
          walkingDeliverySettings: normalizeWalkingDeliverySettings(
            backfilled.walkingDeliverySettings as unknown as Record<string, unknown> | undefined
          ),
        };
      }
    }
  } catch {
    // Fallback to clean seed state
  }
  return createInitialMarketplaceState();
}

export default function App() {
  const [state, setState] = useState<MarketplaceState>(() => loadPersistedState());
  const [locale, setLocale] = useState<Locale>(() =>
    loadSavedLocalePreference(typeof window !== 'undefined' ? window.localStorage : null)
  );
  const [activeRole, setActiveRole] = useState<UserRole>(() => loadPersistedActiveRole());
  const [activeCustomerId, setActiveCustomerId] = useState<string>('cust_nour');
  const [activeProviderId, setActiveProviderId] = useState<string>('prov_hassan');
  const [activeAdminActorId, setActiveAdminActorId] = useState<string>('admin_ops');

  const [customerTab, setCustomerTab] = useState<CustomerTab>('request');
  const [providerTab, setProviderTab] = useState<ProviderTab>('feed');
  const [adminTab, setAdminTab] = useState<AdminTab>('profile_review');

  const [openMatchId, setOpenMatchId] = useState<string | null>(null);
  const [legalRoute, setLegalRoute] = useState<LegalRoute | null>(() =>
    typeof window !== 'undefined' ? parseLegalRoute(window.location.pathname) : null
  );
  const [showNotifications, setShowNotifications] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [authResolved, setAuthResolved] = useState<boolean>(false);
  const [roleValidationResolved, setRoleValidationResolved] = useState<boolean>(false);
  const [isCloudAdmin, setIsCloudAdmin] = useState<boolean>(false);
  const [cloudAdminRole, setCloudAdminRole] = useState<AdminRole | null>(null);
  const [cloudAccount, setCloudAccount] = useState<ClientCloudAccountProfile | null>(null);
  const [cloudAdminMessages, setCloudAdminMessages] = useState<AdminMessageRecord[]>([]);
  const [cloudComplaints, setCloudComplaints] = useState<ComplaintRecord[]>([]);
  const [deletedAccountNotice, setDeletedAccountNotice] = useState<boolean>(false);
  const [incomingFounderTransfer, setIncomingFounderTransfer] =
    useState<ClientIncomingFounderTransfer | null>(null);
  const [founderTransferBusy, setFounderTransferBusy] = useState<boolean>(false);
  const [founderBootstrapBusy, setFounderBootstrapBusy] = useState<boolean>(false);
  const [cloudProfileRefreshNonce, setCloudProfileRefreshNonce] = useState<number>(0);
  const [pendingPaymobCallback, setPendingPaymobCallback] = useState<{
    paymentId: string;
    hmacValid: boolean;
    redirectStatus: string;
  } | null>(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    if (params.get('payment_provider') !== 'paymob') return null;
    return {
      paymentId: params.get('payment_id') ?? '',
      hmacValid: params.get('hmac_valid') === 'true',
      redirectStatus: params.get('payment_status') ?? '',
    };
  });
  const authSessionGenRef = useRef<number>(0);
  const activeAuthUidRef = useRef<string | null>(null);
  const firebaseUserRef = useRef<User | null>(null);
  const cloudSyncSeqRef = useRef<number>(0);
  const serverAuthRoleResolvedRef = useRef<string | null>(null);
  const hadAuthenticatedUserRef = useRef<boolean>(false);
  const sessionRefs = useMemo(
    () => ({ authSessionGenRef, cloudSyncSeqRef, activeAuthUidRef }),
    []
  );

  const isAr = locale === 'ar';
  const localeRef = useRef<Locale>(locale);
  const matchesRef = useRef<MatchRecord[]>(state.matches);

  useEffect(() => {
    localeRef.current = locale;
  }, [locale]);

  useEffect(() => {
    matchesRef.current = state.matches;
  }, [state.matches]);

  // Sync HTML dir/lang with active locale and persist non-sensitive language preference
  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
    saveLocalePreference(window.localStorage, locale);
  }, [locale]);

  const navigateLegalRoute = useCallback((nextRoute: LegalRoute | null) => {
    setLegalRoute(nextRoute);
    setMobileMenuOpen(false);
    if (typeof window !== 'undefined') {
      const targetPath =
        nextRoute === 'terms' ? '/terms' : nextRoute === 'privacy' ? '/privacy' : '/';
      if (window.location.pathname !== targetPath) {
        window.history.pushState({}, '', targetPath);
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      setLegalRoute(parseLegalRoute(window.location.pathname));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Close mobile drawer on Escape and lock background body scroll while open
  useEffect(() => {
    if (!mobileMenuOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    window.addEventListener('keydown', handleKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKey);
    };
  }, [mobileMenuOpen]);

  // P1-02: Persist Demo state to localStorage ONLY when unauthenticated and auth has resolved.
  // Authenticated cloud users NEVER persist cloud data (phones, chats, ledgers, KYC) to localStorage.
  useEffect(() => {
    if (firebaseUser) {
      clearDemoStateStorage(window.localStorage);
      return;
    }
    if (!authResolved) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (activeAuthUidRef.current !== null) {
        clearDemoStateStorage(window.localStorage);
        return;
      }
      persistDemoStateIfAllowed(window.localStorage, state, {
        isAuthenticatedCloudUser: false,
      });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [state, firebaseUser, authResolved]);

  // Live countdown ticker (every 10 seconds to keep UI light and deterministic)
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  // P1-03: Single unified sign-out cleanup invoked from both handleSignOut and subscribeToAuth(null)
  const performSignOutCleanup = useCallback(() => {
    hadAuthenticatedUserRef.current = false;
    firebaseUserRef.current = null;
    serverAuthRoleResolvedRef.current = null;
    setRoleValidationResolved(true);
    setDeletedAccountNotice(false);
    setIncomingFounderTransfer(null);
    setCloudAdminMessages([]);
    setCloudComplaints([]);
    setFounderTransferBusy(false);
    setFounderBootstrapBusy(false);
    savePersistedActiveRole('CUSTOMER');
    executeUnifiedSignOutCleanup({
      authSessionGenRef,
      activeAuthUidRef,
      cloudSyncSeqRef,
      listenerManager: marketplaceListenerManager,
      storage: typeof window !== 'undefined' ? window.localStorage : null,
      setState,
      setOpenMatchId,
      setCloudAccount,
      setIsCloudAdmin,
      setCloudAdminRole,
      setActiveCustomerId,
      setActiveProviderId,
      setActiveAdminActorId,
      setFirebaseUser,
      setShowNotifications,
      setActiveRole,
    });
  }, []);

  const syncCloudAccountFromServer = useCallback(
    async (
      user: User | null,
      expectedSessionGen?: number,
      liveLocation?: { lat: number; lng: number } | null
    ) => {
      if (!user) return;
      const sessionGen = expectedSessionGen ?? authSessionGenRef.current;
      const expectedUid = user.uid;
      const syncSeq = ++cloudSyncSeqRef.current;
      const isSyncStillValid = () =>
        isSessionActiveFor(sessionRefs, sessionGen, expectedUid) &&
        syncSeq === cloudSyncSeqRef.current;

      try {
        const bootstrapRes = await bootstrapMeViaServer(user.displayName ?? undefined);
        if (!isSyncStillValid()) return;
        if (!bootstrapRes.ok && bootstrapRes.code === 'ACCOUNT_DELETED') {
          setDeletedAccountNotice(true);
          setCloudAccount(null);
          setIsCloudAdmin(false);
          setCloudAdminRole(null);
          return;
        }
        const meRes = await fetchMeStateFromServer();
        if (!isSyncStillValid()) return;
        if (!meRes.ok) {
          if (meRes.code === 'ACCOUNT_DELETED') {
            setDeletedAccountNotice(true);
            setCloudAccount(null);
            setIsCloudAdmin(false);
            setCloudAdminRole(null);
          }
          return;
        }

        const acc = meRes.data.account;
        setDeletedAccountNotice(acc.accountStatus === 'DELETED');
        setCloudAccount(acc);
        setIncomingFounderTransfer(meRes.data.incomingFounderTransfer ?? null);
        const authoritativeAdminRole: AdminRole | null =
          user.emailVerified &&
          (acc.adminRole === 'SUPER_ADMIN' ||
            acc.adminRole === 'ADMIN' ||
            acc.adminRole === 'PROFILE_REVIEW_ADMIN')
            ? acc.adminRole
            : null;
        serverAuthRoleResolvedRef.current = `${expectedUid}:${sessionGen}`;
        setCloudAdminRole(authoritativeAdminRole);
        setIsCloudAdmin(
          authoritativeAdminRole === 'SUPER_ADMIN' || authoritativeAdminRole === 'ADMIN'
        );
        setRoleValidationResolved(true);

        let openServerJobs: Array<Record<string, unknown> & { id: string }> = [];
        const [openRes, adminMsgsRes, complaintsRes] = await Promise.all([
          acc.providerProfile?.kycStatus === 'APPROVED'
            ? fetchOpenJobsFromServer({
                limit: 50,
                lat: liveLocation?.lat,
                lng: liveLocation?.lng,
              })
            : Promise.resolve(null),
          fetchMyAdminMessagesFromServer(),
          fetchMyComplaintsFromServer(),
        ]);
        if (!isSyncStillValid()) return;
        if (openRes && openRes.ok && Array.isArray(openRes.jobs)) {
          openServerJobs = openRes.jobs;
        }
        if (adminMsgsRes.ok) {
          setCloudAdminMessages(adminMsgsRes.data.messages);
        }
        if (complaintsRes.ok) {
          setCloudComplaints(complaintsRes.data.complaints);
        }

        setState((prev) => {
          const cleanPrev = sanitizeMarketplaceStateForAuthenticatedUser(prev, expectedUid);
          let next = mergeCloudAccountStateIntoMarketplace(cleanPrev, meRes.data);
          if (openServerJobs.length > 0) {
            const mergedJobsMap = new Map<string, JobRequest>(next.jobs.map((j) => [j.id, j]));
            for (const rawJob of openServerJobs) {
              const hasExactCoords =
                typeof rawJob.lat === 'number' &&
                Number.isFinite(rawJob.lat) &&
                typeof rawJob.lng === 'number' &&
                Number.isFinite(rawJob.lng);
              const geo = hasExactCoords
                ? computeGeoFields({ lat: rawJob.lat as number, lng: rawJob.lng as number })
                : null;
              const createdAt = typeof rawJob.createdAt === 'string' ? rawJob.createdAt : acc.createdAt;
              const expiresAt = typeof rawJob.expiresAt === 'string' ? rawJob.expiresAt : acc.createdAt;
              const status: JobStatus =
                rawJob.status === 'MATCHED' || rawJob.status === 'EXPIRED' || rawJob.status === 'DRAFT'
                  ? rawJob.status
                  : 'OPEN';
              mergedJobsMap.set(rawJob.id, {
                id: rawJob.id,
                customerId: typeof rawJob.customerId === 'string' ? rawJob.customerId : '',
                craftId: typeof rawJob.craftId === 'string' ? rawJob.craftId : 'cat_plumbing',
                activityType:
                  rawJob.activityType === 'PRODUCTS_AND_GOODS' ? 'PRODUCTS_AND_GOODS' : 'SERVICES',
                regionId: typeof rawJob.regionId === 'string' ? rawJob.regionId : 'reg_maadi',
                location: hasExactCoords
                  ? { lat: rawJob.lat as number, lng: rawJob.lng as number }
                  : { lat: 0, lng: 0 },
                geohash5:
                  typeof rawJob.geohash5 === 'string' ? rawJob.geohash5 : geo?.geohash5,
                geohash6:
                  typeof rawJob.geohash6 === 'string' ? rawJob.geohash6 : geo?.geohash6,
                coordinatesRedacted: !hasExactCoords,
                addressDetails: typeof rawJob.addressDetails === 'string' ? rawJob.addressDetails : '',
                title: typeof rawJob.title === 'string' ? rawJob.title : '',
                description: typeof rawJob.description === 'string' ? rawJob.description : '',
                budgetText: typeof rawJob.budgetText === 'string' ? rawJob.budgetText : '',
                deliveryFeeEgp:
                  typeof rawJob.deliveryFeeEgp === 'number' && Number.isFinite(rawJob.deliveryFeeEgp)
                    ? rawJob.deliveryFeeEgp
                    : null,
                purchaseCashTier: isValidPurchaseCashTier(rawJob.purchaseCashTier)
                  ? rawJob.purchaseCashTier
                  : null,
                approximateDistanceMeters:
                  typeof rawJob.approximateDistanceMeters === 'number' &&
                  Number.isFinite(rawJob.approximateDistanceMeters)
                    ? rawJob.approximateDistanceMeters
                    : null,
                status,
                expiredReason: typeof rawJob.expiredReason === 'string' ? rawJob.expiredReason : null,
                eligibleProviderCountAtPublish: Number(rawJob.eligibleProviderCountAtPublish ?? 0),
                snapshot: {
                  jobId: rawJob.id,
                  currency: 'EGP',
                  customerGrossFeeEgp: Number(rawJob.customerGrossFee ?? 20),
                  providerGrossFeeEgp: Number(rawJob.providerGrossFee ?? 20),
                  customerResolverScope: 'GENERAL_DEFAULT',
                  providerResolverScope: 'GENERAL_DEFAULT',
                  openWindowMinutes: Number(rawJob.openWindowMinutes ?? 15),
                  openWindowSource: 'GLOBAL_DEFAULT',
                  capturedAt: createdAt,
                },
                publishedAt: createdAt,
                expiresAt,
                createdAt,
                updatedAt: typeof rawJob.updatedAt === 'string' ? rawJob.updatedAt : createdAt,
              });
            }
            next = { ...next, jobs: Array.from(mergedJobsMap.values()) };
          }
          return sanitizeMarketplaceStateForAuthenticatedUser(next, expectedUid);
        });

        if (acc.providerProfile) {
          setActiveProviderId((prevId) =>
            prevId === 'prov_hassan' || prevId === expectedUid ? expectedUid : prevId
          );
        }
      } finally {
        if (isSyncStillValid()) {
          setRoleValidationResolved(true);
        }
      }
    },
    [sessionRefs]
  );

  // AUD-06: Hydrate public marketplace settings/fees/categories/regions on startup, tab focus & after admin edits
  const publicConfigInFlightRef = useRef<boolean>(false);
  const refreshPublicMarketplaceConfig = useCallback(async () => {
    if (publicConfigInFlightRef.current) return;
    publicConfigInFlightRef.current = true;
    try {
      const res = await fetchPublicMarketplaceConfig();
      if (!res.ok) return;
      setState((prev) => applyPublicMarketplaceConfigIntoMarketplace(prev, res.data));
    } finally {
      publicConfigInFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    void refreshPublicMarketplaceConfig();
    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void refreshPublicMarketplaceConfig();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [refreshPublicMarketplaceConfig]);

  // Firebase Auth listener + scoped listener cleanup (AUD-10: no unauthenticated Firestore ping)
  useEffect(() => {
    const handleOnline = () => marketplaceListenerManager.setOnlineStatus(true);
    const handleOffline = () => marketplaceListenerManager.setOnlineStatus(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    const unsub = subscribeToAuth((user) => {
      setAuthResolved(true);
      if (user) {
        const { sessionGen, isNewSession } = beginAuthenticatedSession(sessionRefs, user.uid);
        firebaseUserRef.current = user;
        clearDemoStateStorage(window.localStorage);
        setFirebaseUser(user);

        if (isNewSession) {
          serverAuthRoleResolvedRef.current = null;
          setRoleValidationResolved(false);
          if (hadAuthenticatedUserRef.current) {
            marketplaceListenerManager.cleanupAll();
            setOpenMatchId(null);
            setDeletedAccountNotice(false);
            setCloudAccount(null);
            setCloudAdminMessages([]);
            setCloudComplaints([]);
            setIncomingFounderTransfer(null);
            setIsCloudAdmin(false);
            setCloudAdminRole(null);
          }
          hadAuthenticatedUserRef.current = true;
          // P1-02: Always start a newly authenticated cloud session from a clean state
          // so stale Demo localStorage records can NEVER leak into authenticated state.
          setState(
            upsertSignedInUserInState(createCleanAuthenticatedMarketplaceState(), {
              uid: user.uid,
              email: user.email ?? '',
              displayName: user.displayName ?? user.email ?? 'حسابي المسجل',
            })
          );
        } else {
          hadAuthenticatedUserRef.current = true;
          setState((prev) =>
            upsertSignedInUserInState(
              sanitizeMarketplaceStateForAuthenticatedUser(prev, user.uid),
              {
                uid: user.uid,
                email: user.email ?? '',
                displayName: user.displayName ?? user.email ?? 'حسابي المسجل',
              }
            )
          );
        }

        setActiveCustomerId(user.uid);
        setActiveProviderId(user.uid);

        // P1-03A + AUD-03B: Guard parallel client admin probes against sessionGen AND never
        // overwrite an authoritative adminRole already resolved from /api/me/state for this session.
        const sessionTag = `${user.uid}:${sessionGen}`;
        void checkIsVerifiedAdmin(user).then((isAdm) => {
          if (!isSessionActiveFor(sessionRefs, sessionGen, user.uid)) return;
          if (serverAuthRoleResolvedRef.current === sessionTag) return;
          setIsCloudAdmin(isAdm);
        });
        void resolveVerifiedAdminRole(user).then((role) => {
          if (!isSessionActiveFor(sessionRefs, sessionGen, user.uid)) return;
          if (serverAuthRoleResolvedRef.current === sessionTag) return;
          setCloudAdminRole(role);
        });
        void syncCloudAccountFromServer(user, sessionGen);
      } else {
        firebaseUserRef.current = null;
        if (hadAuthenticatedUserRef.current) {
          performSignOutCleanup();
        } else {
          activeAuthUidRef.current = null;
          setRoleValidationResolved(true);
          setFirebaseUser(null);
          setDeletedAccountNotice(false);
          setCloudAccount(null);
          setCloudAdminMessages([]);
          setCloudComplaints([]);
          setIncomingFounderTransfer(null);
          setIsCloudAdmin(false);
          setCloudAdminRole(null);
          setActiveCustomerId('cust_nour');
          setActiveProviderId('prov_hassan');
          setActiveAdminActorId('admin_ops');
        }
      }
    });
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      marketplaceListenerManager.cleanupAll();
      unsub();
    };
  }, [syncCloudAccountFromServer, performSignOutCleanup, sessionRefs]);

  // Auto-dismiss toast
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 4500);
    return () => window.clearTimeout(t);
  }, [toast]);

  // Strip Paymob return query params immediately from browser address bar on mount
  useEffect(() => {
    if (!pendingPaymobCallback) return;
    if (typeof window !== 'undefined' && window.location.search) {
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [pendingPaymobCallback]);

  // Handle Paymob redirect return strictly AFTER auth hydration resolves so Bearer verification
  // succeeds against `/api/payments/paymob/status/:paymentId` (never trusting URL query params alone).
  useEffect(() => {
    if (!authResolved || !pendingPaymobCallback) return;

    const { paymentId, hmacValid, redirectStatus } = pendingPaymobCallback;
    setPendingPaymobCallback(null);
    const ar = localeRef.current === 'ar';

    if (!hmacValid) {
      setToast({
        kind: 'error',
        text: ar
          ? 'فشل التحقق من توقيع عودة الدفع من Paymob.'
          : 'Paymob payment callback signature verification failed.',
      });
      return;
    }

    if (!paymentId) {
      setToast({
        kind: redirectStatus === 'PAID' ? 'success' : 'error',
        text:
          redirectStatus === 'PAID'
            ? ar
              ? 'تمت عملية الدفع بنجاح بانتظار تأكيد إشعار الخادم.'
              : 'Payment submitted — awaiting server webhook confirmation.'
            : ar
            ? 'لم تكتمل عملية الدفع عبر Paymob.'
            : 'Paymob payment was not completed.',
      });
      return;
    }

    const redirectSessionGen = authSessionGenRef.current;
    const redirectUid = activeAuthUidRef.current;
    void fetchPaymobPaymentStatus(paymentId).then((res) => {
      // P1-03B: Guard post-await Paymob redirect callback against session changes/sign-out
      const currentUid = activeAuthUidRef.current;
      const sessionChanged =
        redirectUid !== null && !isSessionActiveFor(sessionRefs, redirectSessionGen, redirectUid);
      if (sessionChanged) {
        return;
      }
      const curAr = localeRef.current === 'ar';
      if (!res.ok || !res.transaction) {
        setToast({
          kind: 'error',
          text: curAr
            ? 'تعذر التحقق من سجل الدفع على الخادم.'
            : 'Could not verify payment record on the server.',
        });
        return;
      }
      const tx = res.transaction;
      if (currentUid !== null && tx.userId !== currentUid) {
        return;
      }
      if (tx.status === 'PAID' && tx.credited) {
        if (currentUid !== null && firebaseUserRef.current) {
          void syncCloudAccountFromServer(firebaseUserRef.current, authSessionGenRef.current);
        } else if (currentUid === null && redirectSessionGen === authSessionGenRef.current) {
          setState((prev) => {
            const topUpRes = topUpWallet(prev, {
              userId: tx.userId,
              amountEgp: tx.amountEgp,
              idempotencyKey: tx.idempotencyKey,
            });
            return topUpRes.ok ? topUpRes.state : prev;
          });
        }
        setToast({
          kind: 'success',
          text: curAr
            ? `تم تأكيد شحن المحفظة عبر Paymob بمبلغ ${tx.amountEgp} ج.م.`
            : `Paymob wallet top-up of ${tx.amountEgp} EGP verified and credited.`,
        });
      } else if (tx.status === 'PAID' || tx.status === 'PENDING') {
        if (currentUid !== null && firebaseUserRef.current) {
          void syncCloudAccountFromServer(firebaseUserRef.current, authSessionGenRef.current);
        }
        setToast({
          kind: 'success',
          text: curAr
            ? 'عملية Paymob قيد المعالجة — سيُضاف الرصيد فور وصول تأكيد الخادم.'
            : 'Paymob payment is pending server webhook confirmation.',
        });
      } else if (tx.status === 'CANCELLED' || tx.status === 'EXPIRED') {
        setToast({
          kind: 'error',
          text:
            tx.status === 'CANCELLED'
              ? curAr
                ? 'تم إلغاء عملية الدفع عبر Paymob.'
                : 'Paymob payment was cancelled.'
              : curAr
              ? 'انتهت صلاحية جلسة الدفع عبر Paymob.'
              : 'Paymob payment session expired.',
        });
      } else {
        setToast({
          kind: 'error',
          text: curAr
            ? 'لم تكتمل عملية الدفع عبر Paymob.'
            : 'Paymob payment did not succeed.',
        });
      }
    });
  }, [authResolved, pendingPaymobCallback, syncCloudAccountFromServer, sessionRefs]);

  // P1-01A: Always pass sanitized MarketplaceState to EVERY child workspace when signed in
  // so synthetic Demo personas & seeded Demo operational records NEVER reach child components.
  const workspaceState = useMemo(
    () =>
      firebaseUser
        ? sanitizeMarketplaceStateForAuthenticatedUser(state, firebaseUser.uid)
        : state,
    [state, firebaseUser]
  );

  const visibleCustomers = useMemo(
    () =>
      filterVisibleCustomers(workspaceState.customers, {
        authenticatedUid: firebaseUser?.uid ?? null,
      }),
    [workspaceState.customers, firebaseUser]
  );

  const visibleProviders = useMemo(
    () =>
      filterVisibleProviders(workspaceState.providers, {
        authenticatedUid: firebaseUser?.uid ?? null,
      }),
    [workspaceState.providers, firebaseUser]
  );

  const authenticatedCustomerStub = useMemo(
    () =>
      firebaseUser
        ? createAuthenticatedCustomerStub({
            uid: firebaseUser.uid,
            email: firebaseUser.email ?? '',
            displayName: firebaseUser.displayName ?? firebaseUser.email ?? '',
          })
        : null,
    [firebaseUser]
  );

  const unactivatedCloudProviderStub = useMemo(
    () =>
      firebaseUser
        ? createUnactivatedCloudProviderStub({
            uid: firebaseUser.uid,
            email: firebaseUser.email ?? '',
            displayName: firebaseUser.displayName ?? firebaseUser.email ?? '',
          })
        : null,
    [firebaseUser]
  );

  const activeCustomer =
    visibleCustomers.find((c) => c.id === activeCustomerId) ??
    visibleCustomers[0] ??
    authenticatedCustomerStub ??
    state.customers[0];

  const activeProvider =
    visibleProviders.find((p) => p.id === activeProviderId) ??
    visibleProviders[0] ??
    unactivatedCloudProviderStub ??
    state.providers[0];

  const activeAdminCandidates = useMemo(() => {
    const cloudCand =
      firebaseUser && cloudAdminRole
        ? [
            {
              uid: firebaseUser.uid,
              email: firebaseUser.email ?? '',
              fullNameAr: firebaseUser.displayName || firebaseUser.email || 'المشرف المسجل',
              fullNameEn: firebaseUser.displayName || firebaseUser.email || 'Signed-in Admin',
              adminRole: cloudAdminRole,
            },
          ]
        : [];
    const founder = {
      uid: state.admin.id,
      email: state.admin.email,
      fullNameAr: state.admin.fullNameAr,
      fullNameEn: state.admin.fullNameEn,
      adminRole: (state.admin.adminRole ?? 'SUPER_ADMIN') as AdminRole,
    };
    const assigned = (state.adminRoleAssignments ?? [])
      .filter((a) => a.status === 'ACTIVE')
      .map((a) => ({
        uid: a.userId,
        email: a.email,
        fullNameAr: a.fullNameAr,
        fullNameEn: a.fullNameEn,
        adminRole: a.adminRole,
      }));
    const dedup = new Map<
      string,
      {
        uid: string;
        email: string;
        fullNameAr: string;
        fullNameEn: string;
        adminRole: AdminRole;
      }
    >();
    for (const c of [...cloudCand, founder, ...assigned]) {
      if (!dedup.has(c.uid)) dedup.set(c.uid, c);
    }
    return filterVisibleAdminCandidates(Array.from(dedup.values()), {
      authenticatedUid: firebaseUser?.uid ?? null,
    });
  }, [firebaseUser, cloudAdminRole, state.admin, state.adminRoleAssignments]);

  useEffect(() => {
    if (firebaseUser && cloudAdminRole) {
      setActiveAdminActorId(firebaseUser.uid);
    }
  }, [firebaseUser, cloudAdminRole]);

  const activeAdminSelection = useMemo(() => {
    const found =
      activeAdminCandidates.find((c) => c.uid === activeAdminActorId) ?? activeAdminCandidates[0];
    if (found) return found;
    if (firebaseUser) {
      return {
        uid: firebaseUser.uid,
        email: firebaseUser.email ?? '',
        fullNameAr: firebaseUser.displayName || firebaseUser.email || 'الحساب المسجل',
        fullNameEn: firebaseUser.displayName || firebaseUser.email || 'Signed-in Account',
        adminRole: (cloudAdminRole ?? 'PROFILE_REVIEW_ADMIN') as AdminRole,
      };
    }
    return {
      uid: state.admin.id,
      email: state.admin.email,
      fullNameAr: state.admin.fullNameAr,
      fullNameEn: state.admin.fullNameEn,
      adminRole: (state.admin.adminRole ?? 'SUPER_ADMIN') as AdminRole,
    };
  }, [activeAdminCandidates, activeAdminActorId, firebaseUser, cloudAdminRole, state.admin]);

  useEffect(() => {
    if (activeAdminSelection.uid !== activeAdminActorId) {
      setActiveAdminActorId(activeAdminSelection.uid);
    }
  }, [activeAdminSelection.uid, activeAdminActorId]);

  const activeAdminActor: AdminActorIdentity = useMemo(
    () => ({
      uid: activeAdminSelection.uid,
      email: activeAdminSelection.email,
      displayName: activeAdminSelection.fullNameEn,
      emailVerified: firebaseUser ? Boolean(firebaseUser.emailVerified) : true,
    }),
    [activeAdminSelection, firebaseUser]
  );

  const isAccountDeletionLocked = Boolean(
    firebaseUser &&
      (deletedAccountNotice || isLockedDeletionStatus(cloudAccount?.accountStatus))
  );

  // Fail-closed RBAC gate for Platform Management (Admin Console):
  // NEVER visible or accessible to Guests, Customers, Providers, unverified users,
  // revoked admins, or accounts in deletion lifecycle states.
  const canAccessAdmin = canAccessAdminConsole({
    isAuthenticated: Boolean(firebaseUser),
    emailVerified: Boolean(firebaseUser?.emailVerified),
    adminRole: cloudAdminRole,
  }) && !isAccountDeletionLocked;

  const activeAdminRole: AdminRole =
    canAccessAdmin && cloudAdminRole ? cloudAdminRole : 'PROFILE_REVIEW_ADMIN';

  const isRoleAuthorizationReady =
    authResolved && (!firebaseUser || roleValidationResolved);

  const displayRole: UserRole = !isRoleAuthorizationReady
    ? 'CUSTOMER'
    : activeRole === 'ADMIN' && !canAccessAdmin
    ? 'CUSTOMER'
    : activeRole;

  // Persist activeRole UI preference strictly after authentication & authoritative role resolution
  useEffect(() => {
    if (!isRoleAuthorizationReady) return;
    if (activeRole === 'ADMIN' && !canAccessAdmin) return;
    savePersistedActiveRole(activeRole);
  }, [isRoleAuthorizationReady, activeRole, canAccessAdmin]);

  // Immediately exit ADMIN workspace if the user signs out, is unverified, or lacks/loses an admin role
  useEffect(() => {
    if (!isRoleAuthorizationReady) return;
    if (activeRole === 'ADMIN' && !canAccessAdmin) {
      setActiveRole('CUSTOMER');
    }
  }, [isRoleAuthorizationReady, activeRole, canAccessAdmin]);

  // Immediately lock restricted admin tabs whenever switching to PROFILE_REVIEW_ADMIN
  useEffect(() => {
    if (!canAccessAdmin) return;
    if (activeAdminRole === 'PROFILE_REVIEW_ADMIN' && adminTab !== 'profile_review') {
      setAdminTab('profile_review');
    } else if (activeAdminRole !== 'SUPER_ADMIN' && adminTab === 'roles') {
      setAdminTab('profile_review');
    }
  }, [canAccessAdmin, activeAdminRole, adminTab]);

  const activeActorId =
    displayRole === 'CUSTOMER'
      ? activeCustomer.id
      : displayRole === 'PROVIDER'
      ? activeProvider.id
      : activeAdminSelection.uid;

  const actorNotifications = useMemo(
    () => workspaceState.notifications.filter((n) => n.userId === activeActorId),
    [workspaceState.notifications, activeActorId]
  );

  const activeAdminMessages = useMemo(() => {
    if (firebaseUser) {
      return [...cloudAdminMessages].sort((a, b) => (b.createdAt > a.createdAt ? 1 : -1));
    }
    return (workspaceState.adminMessages ?? [])
      .filter((m) => m.recipientUid === activeActorId)
      .sort((a, b) => (b.createdAt > a.createdAt ? 1 : -1));
  }, [firebaseUser, cloudAdminMessages, workspaceState.adminMessages, activeActorId]);

  const activeComplaints = useMemo(() => {
    if (firebaseUser) {
      return [...cloudComplaints].sort((a, b) => (b.createdAt > a.createdAt ? 1 : -1));
    }
    return (workspaceState.complaints ?? [])
      .filter((c) => c.uid === activeActorId)
      .sort((a, b) => (b.createdAt > a.createdAt ? 1 : -1));
  }, [firebaseUser, cloudComplaints, workspaceState.complaints, activeActorId]);

  const unreadCount = useMemo(
    () =>
      actorNotifications.filter((n) => !n.read).length +
      activeAdminMessages.filter((m) => !m.readAt).length,
    [actorNotifications, activeAdminMessages]
  );

  const openMatch: MatchRecord | null = useMemo(
    () => (openMatchId ? workspaceState.matches.find((m) => m.id === openMatchId) ?? null : null),
    [openMatchId, workspaceState.matches]
  );

  // Scoped real-time Firestore chat listener + initial server hydration while MatchChatModal is open
  useEffect(() => {
    if (!openMatchId || !firebaseUser) return;
    let active = true;
    const chatSessionGen = authSessionGenRef.current;
    const chatUid = firebaseUser.uid;

    const toIsoSafe = (val: unknown, fallback: string): string => {
      if (typeof val === 'string' && val.trim()) return val;
      if (val instanceof Date) return val.toISOString();
      if (
        typeof val === 'object' &&
        val !== null &&
        'toDate' in val &&
        typeof (val as { toDate: unknown }).toDate === 'function'
      ) {
        try {
          return (val as { toDate: () => Date }).toDate().toISOString();
        } catch {
          return fallback;
        }
      }
      return fallback;
    };

    const mergeLiveMessages = (
      matchId: string,
      incoming: Array<{
        id: string;
        matchId: string;
        senderId: string;
        senderRole: 'CUSTOMER' | 'PROVIDER';
        body: string;
        createdAt: string;
      }>,
      updatedExpiresAt?: string
    ) => {
      if (!active || !isSessionActiveFor(sessionRefs, chatSessionGen, chatUid)) return;
      setState((prev) => {
        const matchObj = prev.matches.find((m) => m.id === matchId);
        const existingMap = new Map(
          prev.chatMessages.filter((m) => m.matchId === matchId).map((m) => [m.id, m])
        );
        for (const msg of incoming) {
          existingMap.set(msg.id, {
            id: msg.id,
            matchId,
            senderId: msg.senderId,
            senderRole:
              msg.senderRole === 'PROVIDER' || (matchObj && msg.senderId === matchObj.providerId)
                ? 'PROVIDER'
                : 'CUSTOMER',
            body: msg.body,
            createdAt: msg.createdAt,
          });
        }
        const mergedForMatch = Array.from(existingMap.values()).sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt)
        );
        const others = prev.chatMessages.filter((m) => m.matchId !== matchId);
        const nextMatches =
          updatedExpiresAt && matchObj
            ? prev.matches.map((m) =>
                m.id === matchId
                  ? { ...m, communicationWindowUntil: updatedExpiresAt }
                  : m
              )
            : prev.matches;
        return {
          ...prev,
          matches: nextMatches,
          chatMessages: [...others, ...mergedForMatch],
        };
      });
    };

    void fetchMatchMessagesFromServer(openMatchId, 50).then((res) => {
      if (active && isSessionActiveFor(sessionRefs, chatSessionGen, chatUid) && res.ok) {
        mergeLiveMessages(openMatchId, res.messages, res.communicationExpiresAt);
      }
    });

    const unsubMessages = subscribeScopedMatchMessages(
      openMatchId,
      (docs) => {
        if (!active || !isSessionActiveFor(sessionRefs, chatSessionGen, chatUid) || docs.length === 0) {
          return;
        }
        const nowIso = new Date().toISOString();
        const matchObj = matchesRef.current.find((m) => m.id === openMatchId);
        const mapped = docs.map((d) => {
          const senderId = String(d.senderId ?? '');
          const senderRole: 'CUSTOMER' | 'PROVIDER' =
            d.senderRole === 'PROVIDER' || (matchObj && senderId === matchObj.providerId)
              ? 'PROVIDER'
              : 'CUSTOMER';
          return {
            id: d.id,
            matchId: openMatchId,
            senderId,
            senderRole,
            body: String(d.body ?? ''),
            createdAt: toIsoSafe(d.createdAt, nowIso),
          };
        });
        mergeLiveMessages(openMatchId, mapped);
      },
      50
    );

    return () => {
      active = false;
      unsubMessages();
    };
  }, [openMatchId, firebaseUser, sessionRefs]);

  function applyResult<T>(
    result: EngineResult<T>,
    successMsgAr: string,
    successMsgEn: string
  ): T | null {
    if (!result.ok) {
      setToast({
        kind: 'error',
        text: isAr ? result.messageAr : result.messageEn,
      });
      return null;
    }
    setState(result.state);
    setToast({
      kind: 'success',
      text: isAr ? successMsgAr : successMsgEn,
    });
    return result.data;
  }

  const handleMarkNotificationsRead = () => {
    setState((prev) => ({
      ...prev,
      notifications: prev.notifications.map((n) =>
        n.userId === activeActorId ? { ...n, read: true } : n
      ),
    }));
  };

  const handleMarkAdminMessageRead = async (messageId: string) => {
    if (!firebaseUser) {
      const res = markAdminMessageReadInState(state, {
        uid: activeActorId,
        messageId,
      });
      if (res.ok) {
        setState(res.state);
      }
      return;
    }
    const reqSessionGen = authSessionGenRef.current;
    const reqUid = firebaseUser.uid;
    const srv = await markAdminMessageReadViaServer(messageId);
    if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
    if (srv.ok) {
      setCloudAdminMessages((prev) =>
        prev.map((m) => (m.id === srv.data.message.id ? srv.data.message : m))
      );
    } else {
      setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
    }
  };

  const handleMarkAllAdminMessagesRead = async () => {
    if (!firebaseUser) {
      const res = markAllAdminMessagesReadInState(state, { uid: activeActorId });
      if (res.ok) {
        setState(res.state);
      }
      return;
    }
    const reqSessionGen = authSessionGenRef.current;
    const reqUid = firebaseUser.uid;
    const srv = await markAllAdminMessagesReadViaServer();
    if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
    if (srv.ok) {
      const nowIso = new Date().toISOString();
      setCloudAdminMessages((prev) =>
        prev.map((m) => (m.readAt ? m : { ...m, readAt: nowIso }))
      );
    } else {
      setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
    }
  };

  const handleSubmitComplaint = async (payload: {
    category: ComplaintCategory;
    relatedJobId: string | null;
    subject: string;
    message: string;
    userRoleContext: ComplaintUserRoleContext;
  }): Promise<{ ok: boolean; errorMessage?: string }> => {
    if (!firebaseUser) {
      const res = submitComplaintInState(state, {
        uid: activeActorId,
        category: payload.category,
        relatedJobId: payload.relatedJobId,
        subject: payload.subject,
        message: payload.message,
        userRoleContext: payload.userRoleContext,
      });
      if (!res.ok) {
        const errorMessage = isAr ? res.messageAr : res.messageEn;
        setToast({ kind: 'error', text: errorMessage });
        return { ok: false, errorMessage };
      }
      setState(res.state);
      setToast({
        kind: 'success',
        text: isAr
          ? 'تم تسجيل الشكوى بنجاح في وضع المعاينة.'
          : 'Complaint submitted in demo preview.',
      });
      return { ok: true };
    }

    if (!firebaseUser.emailVerified) {
      const errorMessage = isAr
        ? 'يجب توثيق البريد الإلكتروني قبل إرسال شكوى أو طلب دعم.'
        : 'Please verify your email address before submitting a complaint.';
      setToast({ kind: 'error', text: errorMessage });
      return { ok: false, errorMessage };
    }

    const reqSessionGen = authSessionGenRef.current;
    const reqUid = firebaseUser.uid;
    const srv = await submitComplaintViaServer({
      category: payload.category,
      relatedJobId: payload.relatedJobId,
      subject: payload.subject,
      message: payload.message,
      userRoleContext: payload.userRoleContext,
    });
    if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
      return { ok: false, errorMessage: '' };
    }
    if (!srv.ok) {
      const errorMessage = isAr ? srv.messageAr : srv.messageEn;
      setToast({ kind: 'error', text: errorMessage });
      return { ok: false, errorMessage };
    }
    setCloudComplaints((prev) => [
      srv.data.complaint,
      ...prev.filter((c) => c.id !== srv.data.complaint.id),
    ]);
    setToast({
      kind: 'success',
      text: isAr
        ? 'تم إرسال شكواك بنجاح وسيتابعها فريق الإدارة.'
        : 'Your complaint has been submitted and will be reviewed by our team.',
    });
    return { ok: true };
  };

  const handleOpenSupportFromNotifications = () => {
    setShowNotifications(false);
    if (displayRole === 'PROVIDER') {
      setProviderTab('support');
    } else if (displayRole === 'ADMIN' && canAccessAdmin) {
      if (activeAdminRole !== 'PROFILE_REVIEW_ADMIN') {
        setAdminTab('complaints');
      } else {
        setActiveRole('CUSTOMER');
        setCustomerTab('support');
      }
    } else {
      setCustomerTab('support');
    }
  };

  const handleResetDemo = () => {
    const guard = guardCloudOnlyLocalMutation({
      isAuthenticatedCloudUser: Boolean(firebaseUser),
      locale,
      actionLabelAr: 'إعادة ضبط البيانات التجريبية',
      actionLabelEn: 'Resetting demo data',
    });
    if (!guard.allowed) {
      setShowResetConfirm(false);
      setToast({ kind: 'error', text: guard.message });
      return;
    }
    const fresh = createInitialMarketplaceState();
    setState(fresh);
    setOpenMatchId(null);
    setShowResetConfirm(false);
    setToast({
      kind: 'success',
      text: isAr ? 'تمت إعادة ضبط بيانات المنصة بنجاح.' : 'Marketplace workspace reset to defaults.',
    });
  };

  const handleSignOut = useCallback(async () => {
    performSignOutCleanup();
    await signOutUser();
  }, [performSignOutCleanup]);

  const handleGoogleSignIn = async () => {
    const { user, error } = await signInWithGoogle();
    if (error || !user) {
      setToast({
        kind: 'error',
        text: isAr
          ? 'تعذر إتمام تسجيل الدخول بحساب Google. تأكد من السماح بالنوافذ المنبثقة.'
          : `Google sign-in failed: ${error || 'cancelled'}.`,
      });
      return;
    }
    setToast({
      kind: 'success',
      text: isAr
        ? `تم تسجيل الدخول بنجاح (${user.email}).`
        : `Signed in as ${user.email}.`,
    });
  };

  const handleTopUp = (userId: string, amountEgp: number, idempotencyKey: string) => {
    const cloudGuard = guardCloudOnlyLocalMutation({
      isAuthenticatedCloudUser: Boolean(firebaseUser),
      locale,
      actionLabelAr: 'الشحن المحلي الفوري للمحفظة',
      actionLabelEn: 'Local simulated wallet top-up',
      hintAr: 'استخدم بوابة الدفع المعتمدة Paymob لشحن رصيد حسابك الحقيقي.',
      hintEn: 'Please use the official Paymob checkout flow to top up your real wallet.',
    });
    if (!cloudGuard.allowed) {
      setToast({ kind: 'error', text: cloudGuard.message });
      return;
    }

    const res = topUpWallet(state, { userId, amountEgp, idempotencyKey });
    if (!res.ok) {
      setToast({
        kind: 'error',
        text: isAr ? res.messageAr : res.messageEn,
      });
      return;
    }
    if (res.data.duplicate) {
      setToast({
        kind: 'error',
        text: isAr
          ? 'تمت معالجة عملية الشحن هذه مسبقاً دون تكرار.'
          : 'Duplicate top-up request ignored — already processed.',
      });
      return;
    }
    applyResult(
      res,
      `تم شحن المحفظة بمبلغ ${amountEgp} ج.م بنجاح.`,
      `Wallet topped up with ${amountEgp} EGP.`
    );
  };

  const topBarTitle = isAccountDeletionLocked
    ? isAr
      ? 'حالة حذف الحساب'
      : 'Account Deletion Status'
    : legalRoute !== null
    ? isAr
      ? 'السياسات والشفافية'
      : 'Legal & Transparency'
    : !isRoleAuthorizationReady && activeRole !== 'CUSTOMER'
    ? isAr
      ? 'جاري التحقق من الجلسة...'
      : 'Verifying workspace...'
    : displayRole === 'PROVIDER'
    ? isAr
      ? 'بوابة مقدم الخدمة'
      : 'Provider Workspace'
    : displayRole === 'ADMIN' && canAccessAdmin
    ? activeAdminRole === 'PROFILE_REVIEW_ADMIN'
      ? isAr
        ? 'بوابة مراجعة الملفات'
        : 'Profile Review Console'
      : isAr
      ? 'لوحة عمليات الإدارة'
      : 'Admin Operations Console'
    : isAr
    ? 'بوابة العميل'
    : 'Customer Workspace';

  const activeSubSectionLabel = useMemo(() => {
    if (isAccountDeletionLocked) {
      return isAr ? 'حساب مقفل خلال إجراءات الحذف' : 'Deletion Lifecycle Lock';
    }
    if (legalRoute === 'terms') {
      return isAr ? 'الشروط والأحكام' : 'Terms & Conditions';
    }
    if (legalRoute === 'privacy') {
      return isAr ? 'سياسة الخصوصية' : 'Privacy Policy';
    }
    if (!isRoleAuthorizationReady && activeRole !== 'CUSTOMER') {
      return isAr ? 'استعادة مساحة العمل' : 'Restoring Workspace';
    }
    if (displayRole === 'PROVIDER') {
      if (providerTab === 'feed') return isAr ? 'الطلبات المتاحة' : 'Live Job Feed';
      if (providerTab === 'matches') return isAr ? 'مطابقاتي والمحادثات' : 'Matches & Chat';
      if (providerTab === 'profile') return isAr ? 'النطاق والفئات والخدمات' : 'Radius & Services';
      if (providerTab === 'support') return isAr ? 'الشكاوى والدعم' : 'Complaints & Support';
      if (providerTab === 'account') return isAr ? 'إدارة وحذف الحساب' : 'Account & Deletion';
      return isAr ? 'المحفظة التشغيلية' : 'Operational Wallet';
    }
    if (displayRole === 'ADMIN' && canAccessAdmin) {
      if (adminTab === 'profile_review') return isAr ? 'مراجعة الملفات' : 'Profile Review';
      if (adminTab === 'roles') return isAr ? 'مشرفو المراجعة' : 'Review Admins';
      if (adminTab === 'kyc') return isAr ? 'مراجعة التوثيق' : 'KYC Review Queue';
      if (adminTab === 'accounts') return isAr ? 'إدارة الحسابات' : 'Account Control';
      if (adminTab === 'fees') return isAr ? 'الفئات والرسوم' : 'Categories & Fees';
      if (adminTab === 'ops') return isAr ? 'الأرصدة والاعتمادات' : 'Credits & Approvals';
      if (adminTab === 'complaints') return isAr ? 'الشكاوى والدعم' : 'Complaints & Support';
      return isAr ? 'سجل التدقيق' : 'Audit Log';
    }
    if (customerTab === 'request') return isAr ? 'إنشاء طلب جديد' : 'New Request';
    if (customerTab === 'jobs') return isAr ? 'طلباتي والمحادثات' : 'My Requests & Chats';
    if (customerTab === 'support') return isAr ? 'الشكاوى والدعم' : 'Complaints & Support';
    if (customerTab === 'account') return isAr ? 'إدارة وحذف الحساب' : 'Account & Deletion';
    return isAr ? 'المحفظة التشغيلية' : 'Operational Wallet';
  }, [isAccountDeletionLocked, legalRoute, isRoleAuthorizationReady, activeRole, displayRole, canAccessAdmin, customerTab, providerTab, adminTab, isAr]);

  const activeActorDisplayName =
    displayRole === 'PROVIDER'
      ? isAr
        ? activeProvider.fullNameAr
        : activeProvider.fullNameEn
      : displayRole === 'ADMIN' && canAccessAdmin
      ? `${isAr ? activeAdminSelection.fullNameAr : activeAdminSelection.fullNameEn} · ${labelAdminRole(
          activeAdminRole,
          locale
        )}`
      : isAr
      ? activeCustomer.fullNameAr
      : activeCustomer.fullNameEn;

  const BreadcrumbChevron = isAr ? ChevronLeft : ChevronRight;

  const sidebarContent = (
    <div className="h-full flex flex-col bg-white border-e border-stone-200">
      {/* Brand Lockup */}
      <div className="h-14 px-5 flex items-center justify-between border-b border-stone-200 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-[#0F766E] text-white flex items-center justify-center shrink-0">
            <Wrench className="w-4 h-4" />
          </div>
          <span className="text-base font-bold tracking-tight text-[#14171A] whitespace-nowrap">
            {isAr ? 'سوق الصنايعية' : 'Sanayee'}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          aria-label={isAr ? 'إغلاق القائمة' : 'Close menu'}
          className="lg:hidden min-h-[36px] min-w-[36px] flex items-center justify-center p-1.5 text-stone-500 hover:text-[#14171A] rounded-lg"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Role & Persona Switcher */}
      <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-5">
        {!isAccountDeletionLocked && (
        <div className="space-y-2">
          <p className="px-2 text-[11px] font-semibold text-stone-500">
            {isAr ? 'تحتاج صنايعي أو خدمة؟' : 'Looking for a craftsman or service?'}
          </p>
          <nav aria-label={isAr ? 'التنقل الأساسي للعميل' : 'Primary Customer Navigation'} className="space-y-1.5">
            <button
              type="button"
              data-testid="nav-customer-portal-btn"
              onClick={() => {
                setActiveRole('CUSTOMER');
                navigateLegalRoute(null);
              }}
              className={`w-full min-h-[42px] px-3 py-2 text-xs sm:text-sm font-bold rounded-lg flex items-center gap-2.5 text-start leading-snug ${
                displayRole === 'CUSTOMER' && legalRoute === null
                  ? 'bg-[#0F766E] text-white shadow-xs'
                  : 'bg-teal-50/70 text-[#0F766E] border border-teal-200 hover:bg-teal-100/70'
              }`}
            >
              <UserIcon className="w-4 h-4 shrink-0" />
              <span>{isAr ? 'أنا عميل — اطلب خدمة' : 'I am a Customer — Request Service'}</span>
            </button>
          </nav>
        </div>
        )}

        {/* Active Account Selector */}
        {!isAccountDeletionLocked && displayRole === 'CUSTOMER' && (
          <div className="space-y-1.5 pt-4 border-t border-stone-100">
            <label
              htmlFor="active-customer-select"
              className="block px-2 text-[11px] font-semibold text-stone-400"
            >
              {isAr ? 'حساب العميل النشط' : 'Active Customer Account'}
            </label>
            <select
              id="active-customer-select"
              value={activeCustomer.id}
              onChange={(e) => setActiveCustomerId(e.target.value)}
              className="w-full min-h-[38px] px-3 py-2 text-xs font-semibold bg-stone-50 border border-stone-200 rounded-lg text-[#14171A]"
            >
              {visibleCustomers.slice(0, 100).map((c) => {
                const isMe = Boolean(firebaseUser && c.id === firebaseUser.uid);
                const roleTag = firebaseUser && isMe
                  ? isAr
                    ? ' (حسابك المسجل)'
                    : ' (Your Account)'
                  : '';
                return (
                  <option key={c.id} value={c.id}>
                    {isAr ? c.fullNameAr : c.fullNameEn}
                    {roleTag}
                    {c.accountStatus === 'SUSPENDED'
                      ? isAr
                        ? ' (معلق)'
                        : ' (Suspended)'
                      : ''}
                  </option>
                );
              })}
            </select>
          </div>
        )}

        {!isAccountDeletionLocked && displayRole === 'PROVIDER' && (
          <div className="space-y-1.5 pt-4 border-t border-stone-100">
            <label
              htmlFor="active-provider-select"
              className="block px-2 text-[11px] font-semibold text-stone-400"
            >
              {isAr ? 'حساب مقدم الخدمة النشط' : 'Active Provider Account'}
            </label>
            {visibleProviders.length > 0 ? (
              <select
                id="active-provider-select"
                value={activeProvider.id}
                onChange={(e) => setActiveProviderId(e.target.value)}
                className="w-full min-h-[38px] px-3 py-2 text-xs font-semibold bg-stone-50 border border-stone-200 rounded-lg text-[#14171A]"
              >
                {visibleProviders.slice(0, 100).map((p) => {
                  const isMe = Boolean(firebaseUser && p.id === firebaseUser.uid);
                  const roleTag = firebaseUser && isMe
                    ? isAr
                      ? ' (حسابك المسجل)'
                      : ' (Your Account)'
                    : '';
                  return (
                    <option key={p.id} value={p.id}>
                      {isAr ? p.fullNameAr : p.fullNameEn}
                      {roleTag} — {labelKycStatus(p.kycStatus, locale)}
                    </option>
                  );
                })}
              </select>
            ) : (
              <p className="px-2 text-[11px] text-[#0F766E] leading-snug">
                {isAr
                  ? 'فعّل حسابك الحقيقي كمقدم خدمة من النموذج في مساحة العمل.'
                  : 'Activate your real provider account from the form in this workspace.'}
              </p>
            )}
          </div>
        )}

        {displayRole === 'ADMIN' && canAccessAdmin && (
          <div className="pt-4 border-t border-stone-100 space-y-1.5">
            <label
              htmlFor="active-admin-select"
              className="block px-2 text-[11px] font-semibold text-stone-400"
            >
              {isAr ? 'هوية ودور المشرف النشط' : 'Active Admin Identity'}
            </label>
            {activeAdminCandidates.length > 0 ? (
              <select
                id="active-admin-select"
                data-testid="active-admin-select"
                value={activeAdminSelection.uid}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setActiveAdminActorId(nextId);
                  const nextCand = activeAdminCandidates.find((c) => c.uid === nextId);
                  if (nextCand?.adminRole === 'PROFILE_REVIEW_ADMIN') {
                    setAdminTab('profile_review');
                  }
                }}
                className="w-full min-h-[38px] px-3 py-2 text-xs font-semibold bg-stone-50 border border-stone-200 rounded-lg text-[#14171A]"
              >
                {activeAdminCandidates.map((cand) => (
                  <option key={cand.uid} value={cand.uid}>
                    {isAr ? cand.fullNameAr : cand.fullNameEn} — {labelAdminRole(cand.adminRole, locale)}
                  </option>
                ))}
              </select>
            ) : (
              <p className="px-2 text-[11px] text-stone-500">
                {isAr
                  ? 'لا توجد صلاحية إدارية نشطة لهذا الحساب.'
                  : 'No active administrative role assigned to this account.'}
              </p>
            )}
            <p className="px-2 text-[11px] text-stone-500 truncate">
              {activeAdminSelection.email}
            </p>
          </div>
        )}

        {/* Visually Separated Provider & Admin Entry Block (above Preferences & Account) */}
        {!isAccountDeletionLocked && (
          <div className="mt-auto pt-4 border-t border-stone-200 space-y-2">
            <p className="px-2 text-[11px] font-medium text-stone-500 leading-snug">
              {isAr ? 'تعمل كصنايعي أو لديك محل؟' : 'Are you a technician or shop owner?'}
            </p>
            <button
              type="button"
              data-testid="nav-provider-portal-btn"
              onClick={() => {
                setActiveRole('PROVIDER');
                navigateLegalRoute(null);
              }}
              className={`w-full min-h-[40px] px-3 py-2 text-xs font-semibold rounded-lg flex items-center gap-2.5 whitespace-nowrap border ${
                displayRole === 'PROVIDER' && legalRoute === null
                  ? 'bg-[#0F766E] text-white border-[#0F766E]'
                  : 'bg-stone-50 text-stone-700 border-stone-200 hover:bg-stone-100'
              }`}
            >
              <Briefcase className="w-4 h-4 shrink-0" />
              <span>{isAr ? 'لو كنت مقدم خدمة / صاحب محل' : 'Provider / Shop Portal'}</span>
            </button>

            {canAccessAdmin && (
              <button
                type="button"
                data-testid="nav-admin-console-btn"
                onClick={() => {
                  if (!canAccessAdmin) return;
                  setActiveRole('ADMIN');
                  navigateLegalRoute(null);
                }}
                className={`w-full min-h-[38px] px-3 py-2 text-xs font-semibold rounded-lg flex items-center gap-2.5 whitespace-nowrap ${
                  displayRole === 'ADMIN' && legalRoute === null
                    ? 'bg-[#0F766E] text-white'
                    : 'text-stone-700 hover:bg-stone-100'
                }`}
              >
                <Shield className="w-4 h-4 shrink-0" />
                <span>{isAr ? 'إدارة المنصة' : 'Admin Console'}</span>
              </button>
            )}

            {!canAccessAdmin &&
              firebaseUser?.emailVerified &&
              cloudAccount?.canBootstrapFounder === true && (
                <button
                  type="button"
                  disabled={founderBootstrapBusy}
                  data-testid="founder-bootstrap-btn"
                  onClick={async () => {
                    if (!firebaseUser) return;
                    const reqSessionGen = authSessionGenRef.current;
                    const reqUid = firebaseUser.uid;
                    setFounderBootstrapBusy(true);
                    try {
                      const srv = await bootstrapFounderViaServer();
                      if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                      if (srv.ok) {
                        await syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                        if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                        setActiveRole('ADMIN');
                        setAdminTab('roles');
                        setMobileMenuOpen(false);
                        setToast({
                          kind: 'success',
                          text: isAr
                            ? 'تمت تهيئة ملكية المؤسس (SUPER_ADMIN) بنجاح وأُغلقت التهيئة الأولية نهائياً.'
                            : 'Founder (SUPER_ADMIN) ownership initialized and bootstrap permanently locked.',
                        });
                      } else {
                        setToast({
                          kind: 'error',
                          text: isAr ? srv.messageAr : srv.messageEn,
                        });
                      }
                    } finally {
                      setFounderBootstrapBusy(false);
                    }
                  }}
                  className="w-full min-h-[38px] px-3 py-2 text-xs font-semibold rounded-lg flex items-center gap-2.5 whitespace-nowrap border border-amber-300 bg-amber-50 text-amber-950 hover:bg-amber-100 disabled:opacity-50"
                >
                  <Shield className="w-4 h-4 shrink-0 text-amber-700" />
                  <span>
                    {founderBootstrapBusy
                      ? isAr
                        ? 'جاري التفعيل...'
                        : 'Initializing...'
                      : isAr
                        ? 'تهيئة المؤسس الأول'
                        : 'Initialize Founder'}
                  </span>
                </button>
              )}
          </div>
        )}

        {/* Language & Cloud Account Controls */}
        <div className={`${isAccountDeletionLocked ? 'mt-auto ' : ''}pt-3 border-t border-stone-100 space-y-2`}>
          <p className="px-2 text-[11px] font-semibold text-stone-400">
            {isAr ? 'التفضيلات والحساب' : 'Preferences & Account'}
          </p>

          <button
            type="button"
            onClick={() => setLocale((prev) => (prev === 'ar' ? 'en' : 'ar'))}
            className="w-full min-h-[38px] px-3 py-2 text-xs font-semibold text-stone-700 bg-stone-50 hover:bg-stone-100 border border-stone-200 rounded-lg flex items-center justify-between"
          >
            <span className="inline-flex items-center gap-2">
              <Globe className="w-3.5 h-3.5" />
              <span>{isAr ? 'اللغة' : 'Language'}</span>
            </span>
            <span className="font-mono-num text-[#0F766E]">
              {isAr ? 'English' : 'العربية'}
            </span>
          </button>

          {firebaseUser ? (
            <div className="space-y-1.5">
              <div className="px-3 py-2 text-xs bg-emerald-50/70 border border-emerald-200 rounded-lg space-y-0.5">
                <p className="font-bold text-[#14171A] truncate">
                  {firebaseUser.displayName || firebaseUser.email}
                </p>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[#15803D] font-semibold">
                  <span>{isAr ? 'عميل مفعل' : 'Customer Active'}</span>
                  {cloudAccount?.providerProfile && (
                    <>
                      <span>·</span>
                      <span>
                        {isAr ? 'مقدم خدمة' : 'Provider'} (
                        {labelKycStatus(cloudAccount.providerProfile.kycStatus, locale)})
                      </span>
                    </>
                  )}
                  {(isCloudAdmin || cloudAdminRole) && (
                    <>
                      <span>·</span>
                      <span>{labelAdminRole(cloudAdminRole ?? 'SUPER_ADMIN', locale)}</span>
                    </>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="w-full min-h-[36px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-stone-50 hover:bg-stone-100 border border-stone-200 rounded-lg flex items-center justify-between gap-2"
              >
                <span className="inline-flex items-center gap-2">
                  <LogOut className="w-3.5 h-3.5 shrink-0" />
                  <span>{isAr ? 'تسجيل الخروج' : 'Sign out'}</span>
                </span>
                <span className="text-[11px] text-stone-500 font-mono-num">
                  {firebaseUser.email?.split('@')[0]}
                </span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => void handleGoogleSignIn()}
              className="w-full min-h-[38px] px-3 py-2 text-xs font-semibold text-stone-700 bg-stone-50 hover:bg-stone-100 border border-stone-200 rounded-lg flex items-center gap-2"
            >
              <LogIn className="w-3.5 h-3.5 shrink-0 text-[#0F766E]" />
              <span className="truncate">
                {isAr ? 'تسجيل الدخول بحساب Google' : 'Sign in with Google'}
              </span>
            </button>
          )}

          {!firebaseUser && (
            <button
              type="button"
              onClick={() => setShowResetConfirm(true)}
              className="w-full min-h-[38px] px-3 py-2 text-xs font-medium text-stone-500 hover:text-[#14171A] hover:bg-stone-100 rounded-lg flex items-center gap-2"
            >
              <RotateCcw className="w-3.5 h-3.5 shrink-0" />
              <span>{isAr ? 'إعادة ضبط البيانات التجريبية' : 'Reset Demo Data'}</span>
            </button>
          )}
        </div>

        {/* Legal & Support Footer (always reachable pre-login and post-login) */}
        <div className="pt-3 border-t border-stone-100 space-y-1.5" data-testid="sidebar-legal-footer">
          <p className="px-2 text-[11px] font-semibold text-stone-400">
            {isAr ? 'السياسات والدعم' : 'Policies & Support'}
          </p>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              data-testid="sidebar-terms-btn"
              onClick={() => navigateLegalRoute('terms')}
              className={`min-h-[34px] px-2.5 py-1.5 text-[11px] font-semibold rounded-lg inline-flex items-center justify-center gap-1.5 border ${
                legalRoute === 'terms'
                  ? 'bg-[#0F766E] text-white border-[#0F766E]'
                  : 'bg-stone-50 text-stone-700 border-stone-200 hover:bg-stone-100'
              }`}
            >
              <FileText className="w-3 h-3 shrink-0" />
              <span className="truncate">{isAr ? 'الشروط' : 'Terms'}</span>
            </button>
            <button
              type="button"
              data-testid="sidebar-privacy-btn"
              onClick={() => navigateLegalRoute('privacy')}
              className={`min-h-[34px] px-2.5 py-1.5 text-[11px] font-semibold rounded-lg inline-flex items-center justify-center gap-1.5 border ${
                legalRoute === 'privacy'
                  ? 'bg-[#0F766E] text-white border-[#0F766E]'
                  : 'bg-stone-50 text-stone-700 border-stone-200 hover:bg-stone-100'
              }`}
            >
              <ShieldCheck className="w-3 h-3 shrink-0" />
              <span className="truncate">{isAr ? 'الخصوصية' : 'Privacy'}</span>
            </button>
          </div>
          <a
            href={buildSupportMailtoHref()}
            data-testid="sidebar-support-email"
            className="w-full min-h-[32px] px-2.5 py-1 text-[11px] font-medium text-stone-600 hover:text-[#0F766E] hover:bg-stone-50 rounded-lg inline-flex items-center gap-1.5 truncate"
          >
            <Mail className="w-3 h-3 shrink-0 text-stone-400" />
            <span dir="ltr" className="truncate font-mono-num">
              {resolveSupportEmail()}
            </span>
          </a>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#F6F5F2] text-[#14171A] flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-64 shrink-0 sticky top-0 h-screen">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex h-[100dvh] overscroll-contain">
          <div className="w-72 max-w-[85vw] h-full overscroll-contain">{sidebarContent}</div>
          <button
            type="button"
            aria-label={isAr ? 'إغلاق القائمة الجانبية' : 'Close sidebar overlay'}
            onClick={() => setMobileMenuOpen(false)}
            className="flex-1 bg-stone-950/40"
          />
        </div>
      )}

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col overflow-x-hidden">
        {/* Clean 3-Zone Top Bar (<= 56px height, no duplicated role nav) */}
        <header className="h-14 sticky top-0 z-30 bg-white border-b border-stone-200 px-4 lg:px-8 flex items-center justify-between gap-3">
          {/* Zone 1: Mobile Menu + Contextual Breadcrumb */}
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label={isAr ? 'فتح القائمة' : 'Open navigation menu'}
              className="lg:hidden min-h-[38px] min-w-[38px] flex items-center justify-center p-1.5 text-stone-600 hover:text-[#14171A] rounded-lg shrink-0"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-1.5 min-w-0">
              <h1 className="text-sm sm:text-base font-bold text-[#14171A] whitespace-nowrap truncate">
                {topBarTitle}
              </h1>
              <BreadcrumbChevron className="hidden sm:block w-4 h-4 text-stone-400 shrink-0" />
              <span className="hidden sm:inline text-xs font-medium text-stone-500 whitespace-nowrap truncate">
                {activeSubSectionLabel}
              </span>
            </div>
          </div>

          {/* Zone 2: Active Persona Context (Desktop) */}
          <div className="hidden md:flex items-center gap-2 text-xs text-stone-500 min-w-0">
            <span className="truncate font-semibold text-stone-700">{activeActorDisplayName}</span>
          </div>

          {/* Zone 3: Notifications Utility */}
          {!isAccountDeletionLocked && (
          <div className="shrink-0">
            <button
              type="button"
              data-testid="topbar-notifications-btn"
              onClick={() => {
                setShowNotifications(true);
                if (firebaseUser) {
                  const sessionGen = authSessionGenRef.current;
                  const expectedUid = firebaseUser.uid;
                  void fetchMyAdminMessagesFromServer().then((res) => {
                    if (!isSessionActiveFor(sessionRefs, sessionGen, expectedUid)) return;
                    if (res.ok) {
                      setCloudAdminMessages(res.data.messages);
                    }
                  });
                }
              }}
              aria-label={isAr ? 'الإشعارات' : 'Notifications'}
              className="min-h-[36px] px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Bell className="w-4 h-4 text-[#0F766E]" />
              <span className="hidden sm:inline">{isAr ? 'الإشعارات' : 'Notifications'}</span>
              {unreadCount > 0 && (
                <span className="font-mono-num text-[#0F766E] font-bold">({unreadCount})</span>
              )}
            </button>
          </div>
          )}
        </header>

        {/* Inline Toast Feedback */}
        {toast && (
          <div className="px-4 lg:px-8 pt-4">
            <div
              role="status"
              data-testid="app-toast"
              className={`max-w-6xl mx-auto px-4 py-3 rounded-xl border text-xs font-semibold flex items-center justify-between gap-3 ${
                toast.kind === 'success'
                  ? 'bg-emerald-50/90 border-emerald-200 text-[#15803D]'
                  : toast.kind === 'warning'
                    ? 'bg-amber-50/90 border-amber-300 text-[#92400E]'
                    : 'bg-red-50/90 border-red-200 text-[#B91C1C]'
              }`}
            >
              <span>{toast.text}</span>
              <button
                type="button"
                onClick={() => setToast(null)}
                aria-label={isAr ? 'إخفاء التنبيه' : 'Dismiss notification'}
                className="p-1 hover:opacity-70 shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Active Workspace Viewport */}
        <main className="flex-1 p-4 lg:p-8 max-w-6xl w-full mx-auto">
          {authResolved && !firebaseUser && legalRoute === null && (
            <>
              <div
                data-testid="guest-demo-banner"
                className="mb-4 bg-white border border-stone-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3"
              >
                <p className="text-xs text-stone-700 leading-relaxed">
                  <strong className="text-[#14171A] me-1.5">
                    {isAr ? 'معاينة تجريبية:' : 'Demo Preview:'}
                  </strong>
                  {isAr
                    ? 'أنت تتصفح بيانات تجريبية محلية. سجّل الدخول بحساب Google لحفظ طلباتك ومحفظتك الحقيقية.'
                    : 'You are exploring local demo data. Sign in with Google to save real requests and wallet balances.'}
                </p>
                <button
                  type="button"
                  data-testid="guest-google-signin-btn"
                  onClick={() => void handleGoogleSignIn()}
                  className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                >
                  <LogIn className="w-3.5 h-3.5" />
                  <span>{isAr ? 'تسجيل الدخول بحساب Google' : 'Sign in with Google'}</span>
                </button>
              </div>
              <div className="mb-5">
                <PlatformExplainerCard
                  locale={locale}
                  onNavigateLegal={(r) => navigateLegalRoute(r)}
                />
              </div>
            </>
          )}
          {/* AUD-04: Global Incoming Founder Transfer Nominee Banner for ANY signed-in user */}
          {firebaseUser && incomingFounderTransfer && incomingFounderTransfer.status === 'PENDING' && (
            <div
              data-testid="global-founder-transfer-banner"
              className="mb-5 bg-amber-50 border border-amber-300 rounded-xl p-4 flex flex-col md:flex-row md:items-center md:justify-between gap-3"
            >
              <div className="space-y-1">
                <p className="text-sm font-bold text-amber-950">
                  {isAr
                    ? 'دعوة لنقل ملكية المؤسس (SUPER_ADMIN) إلى حسابك'
                    : 'Incoming Founder Ownership (SUPER_ADMIN) Transfer Request'}
                </p>
                <p className="text-xs text-amber-900">
                  {isAr
                    ? `بادر المؤسس الحالي (${incomingFounderTransfer.fromEmail}) بطلب نقل ملكية المنصة إليك. ينتهي الطلب في ${new Date(
                        incomingFounderTransfer.expiresAt
                      ).toLocaleString('ar-EG')}.`
                    : `Current Founder (${incomingFounderTransfer.fromEmail}) initiated a Founder Ownership transfer to your account. Expires ${new Date(
                        incomingFounderTransfer.expiresAt
                      ).toLocaleString('en-US')}.`}
                </p>
                {incomingFounderTransfer.reason && (
                  <p className="text-[11px] text-amber-800">
                    {isAr ? 'السبب: ' : 'Reason: '}
                    {incomingFounderTransfer.reason}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={founderTransferBusy}
                  data-testid="global-accept-founder-transfer-btn"
                  onClick={() => {
                    if (!firebaseUser || !incomingFounderTransfer) return;
                    const transferId = incomingFounderTransfer.id;
                    const reqSessionGen = authSessionGenRef.current;
                    const reqUid = firebaseUser.uid;
                    setFounderTransferBusy(true);
                    void acceptFounderTransferViaServer({ transferId }).then(async (srv) => {
                      if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                      setFounderTransferBusy(false);
                      if (srv.ok) {
                        setIncomingFounderTransfer(null);
                        const [isAdm, role] = await Promise.all([
                          checkIsVerifiedAdmin(firebaseUser),
                          resolveVerifiedAdminRole(firebaseUser),
                        ]);
                        if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                        setIsCloudAdmin(isAdm);
                        setCloudAdminRole(role ?? 'SUPER_ADMIN');
                        void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                        setCloudProfileRefreshNonce((n) => n + 1);
                        setToast({
                          kind: 'success',
                          text: isAr
                            ? 'تم قبول نقل ملكية المؤسس بنجاح. حسابك الآن هو المؤسس النشط (SUPER_ADMIN).'
                            : 'Founder Ownership transfer accepted! Your account is now the active SUPER_ADMIN.',
                        });
                        return;
                      }
                      setToast({
                        kind: 'error',
                        text: isAr ? srv.messageAr : srv.messageEn,
                      });
                    });
                  }}
                  className="min-h-[38px] px-3.5 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-50"
                >
                  {isAr ? 'قبول ملكية المؤسس' : 'Accept Founder Ownership'}
                </button>
                <button
                  type="button"
                  disabled={founderTransferBusy}
                  data-testid="global-decline-founder-transfer-btn"
                  onClick={() => {
                    if (!firebaseUser || !incomingFounderTransfer) return;
                    const transferId = incomingFounderTransfer.id;
                    const reqSessionGen = authSessionGenRef.current;
                    const reqUid = firebaseUser.uid;
                    setFounderTransferBusy(true);
                    void cancelFounderTransferViaServer({
                      transferId,
                      reason: isAr ? 'رفض المرشح طلب نقل الملكية' : 'Declined by nominated recipient',
                    }).then((srv) => {
                      if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                      setFounderTransferBusy(false);
                      if (srv.ok) {
                        setIncomingFounderTransfer(null);
                        void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                        setToast({
                          kind: 'success',
                          text: isAr
                            ? 'تم رفض طلب نقل ملكية المؤسس.'
                            : 'Founder Ownership transfer request declined.',
                        });
                        return;
                      }
                      setToast({
                        kind: 'error',
                        text: isAr ? srv.messageAr : srv.messageEn,
                      });
                    });
                  }}
                  className="min-h-[38px] px-3.5 py-2 text-xs font-semibold text-amber-950 bg-white hover:bg-amber-100 border border-amber-300 rounded-lg disabled:opacity-50"
                >
                  {isAr ? 'رفض' : 'Decline'}
                </button>
              </div>
            </div>
          )}
          <Suspense
            fallback={
              <div className="bg-white border border-stone-200 rounded-xl p-8 text-center text-xs text-stone-500">
                {isAr ? 'جاري تحميل مساحة العمل...' : 'Loading workspace...'}
              </div>
            }
          >
          {isAccountDeletionLocked && firebaseUser ? (
            <AccountDeletionPanel
              locale={locale}
              nowMs={nowMs}
              fullPageLock
              forcedDeletedNotice={deletedAccountNotice}
              accountStatus={
                deletedAccountNotice ? 'DELETED' : cloudAccount?.accountStatus ?? 'PENDING_DELETION'
              }
              signedInUser={{
                uid: firebaseUser.uid,
                email: firebaseUser.email ?? '',
                displayName: firebaseUser.displayName ?? firebaseUser.email ?? '',
                emailVerified: Boolean(firebaseUser.emailVerified),
              }}
              onAccountStatusChanged={async () => {
                if (firebaseUser) {
                  await syncCloudAccountFromServer(firebaseUser, authSessionGenRef.current);
                }
              }}
              onSignOut={handleSignOut}
            />
          ) : legalRoute !== null ? (
            <LegalPagesView
              route={legalRoute}
              locale={locale}
              isAuthenticated={Boolean(firebaseUser)}
              onSelectRoute={(r) => navigateLegalRoute(r)}
              onBackToApp={() => navigateLegalRoute(null)}
              onOpenSupport={
                firebaseUser
                  ? () => {
                      navigateLegalRoute(null);
                      if (displayRole === 'PROVIDER') {
                        setActiveRole('PROVIDER');
                        setProviderTab('support');
                      } else {
                        setActiveRole('CUSTOMER');
                        setCustomerTab('support');
                      }
                    }
                  : undefined
              }
            />
          ) : !isRoleAuthorizationReady && activeRole !== 'CUSTOMER' ? (
            <div
              data-testid="workspace-restoring-card"
              className="bg-white border border-stone-200 rounded-xl p-8 text-center text-xs text-stone-500"
            >
              {isAr
                ? 'جاري استعادة مساحة العمل بعد التحقق من الجلسة...'
                : 'Verifying session and restoring workspace...'}
            </div>
          ) : (
          <>
          {displayRole === 'CUSTOMER' && (
            <CustomerWorkspace
              state={workspaceState}
              customer={activeCustomer}
              activeTab={customerTab}
              onTabChange={setCustomerTab}
              locale={locale}
              nowMs={nowMs}
              onNavigateLegal={(r) => navigateLegalRoute(r)}
              signedInUid={firebaseUser?.uid ?? null}
              signedInEmail={firebaseUser?.email ?? null}
              signedInDisplayName={firebaseUser?.displayName || firebaseUser?.email || null}
              signedInEmailVerified={Boolean(firebaseUser?.emailVerified)}
              cloudWalletBalance={cloudAccount?.wallet ?? null}
              onSwitchToSignedInCustomer={() => {
                if (firebaseUser) setActiveCustomerId(firebaseUser.uid);
              }}
              onRefreshCloudState={async () => {
                if (firebaseUser) {
                  await syncCloudAccountFromServer(firebaseUser, authSessionGenRef.current);
                }
              }}
              onSignOut={handleSignOut}
              onSignInRequested={handleGoogleSignIn}
              onSaveContactProfile={async (profilePayload) => {
                if (!firebaseUser) {
                  setState((prev) => ({
                    ...prev,
                    customers: prev.customers.map((c) =>
                      c.id === activeCustomer.id
                        ? {
                            ...c,
                            fullNameAr: profilePayload.displayName.trim() || c.fullNameAr,
                            fullNameEn: profilePayload.displayName.trim() || c.fullNameEn,
                            phone: profilePayload.phone.trim(),
                            regionId: profilePayload.regionId ?? c.regionId,
                            defaultAddress:
                              profilePayload.defaultAddress !== undefined
                                ? profilePayload.defaultAddress
                                : c.defaultAddress,
                          }
                        : c
                    ),
                  }));
                  setToast({
                    kind: 'success',
                    text: isAr
                      ? 'تم حفظ بيانات التواصل في المعاينة التجريبية.'
                      : 'Contact profile saved in demo preview.',
                  });
                  return true;
                }
                if (!firebaseUser.emailVerified) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'يجب توثيق البريد الإلكتروني قبل حفظ بيانات التواصل.'
                      : 'Please verify your email address before saving contact details.',
                  });
                  return false;
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const srv = await updateCustomerProfileViaServer(profilePayload);
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                if (srv.ok) {
                  setCloudAccount(srv.data);
                  setState((prev) =>
                    sanitizeMarketplaceStateForAuthenticatedUser(
                      applyCloudAccountProfileIntoMarketplace(prev, srv.data),
                      reqUid
                    )
                  );
                  setToast({
                    kind: 'success',
                    text: isAr
                      ? 'تم حفظ بيانات التواصل على الخادم بنجاح.'
                      : 'Contact details saved on the server.',
                  });
                  return true;
                }
                setToast({
                  kind: 'error',
                  text: isAr ? srv.messageAr : srv.messageEn,
                });
                return false;
              }}
              onCreateJob={async (payload) => {
                const runLocalCreateAndSync = (): boolean => {
                  const res = createAndOptionallyPublishJob(state, {
                    customerId: activeCustomer.id,
                    craftId: payload.craftId,
                    activityType: payload.activityType,
                    regionId: payload.regionId,
                    location: { lat: payload.lat, lng: payload.lng },
                    addressDetails: payload.addressDetails,
                    title: payload.title,
                    description: payload.description,
                    budgetText: payload.budgetText,
                    deliveryFeeEgp: payload.deliveryFeeEgp,
                    purchaseCashTier: payload.purchaseCashTier,
                    publishImmediately: payload.publishImmediately,
                  });
                  applyResult(
                    res,
                    payload.publishImmediately
                      ? res.ok && res.data.eligibleCount === 0
                        ? 'لم يتوفر مقدمو خدمة مؤهلون — تم فك الحجز المالي تلقائياً.'
                        : 'تم نشر الطلب وتثبيت اللقطة التجارية وحجز الرسوم.'
                      : 'تم حفظ الطلب كمسودة بنجاح.',
                    payload.publishImmediately
                      ? res.ok && res.data.eligibleCount === 0
                        ? 'No eligible providers found — job expired and hold released.'
                        : 'Job published with immutable commercial snapshot & reservation.'
                      : 'Job request saved as draft.'
                  );
                  return res.ok;
                };

                if (!firebaseUser) {
                  return runLocalCreateAndSync();
                }

                if (!firebaseUser.emailVerified) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'يجب توثيق البريد الإلكتروني قبل حفظ أو نشر الطلب على الخادم.'
                      : 'Please verify your email address before saving or publishing a job.',
                  });
                  return false;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;

                if (!payload.publishImmediately) {
                  const srv = await saveDraftJobViaServer({
                    craftId: payload.craftId,
                    activityType: payload.activityType,
                    regionId: payload.regionId,
                    title: payload.title,
                    description: payload.description,
                    budgetText: payload.budgetText,
                    deliveryFeeEgp: payload.deliveryFeeEgp,
                    purchaseCashTier: payload.purchaseCashTier,
                    addressDetails: payload.addressDetails,
                    lat: payload.lat,
                    lng: payload.lng,
                  });
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم حفظ مسودة الطلب على الخادم بنجاح.'
                        : 'Draft job saved on the server.',
                    });
                    return true;
                  }
                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    return runLocalCreateAndSync();
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                  return false;
                }

                const idemKey = `jobpub_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                const srv = await publishJobViaServer({
                  craftId: payload.craftId,
                  activityType: payload.activityType,
                  regionId: payload.regionId,
                  title: payload.title,
                  description: payload.description,
                  budgetText: payload.budgetText,
                  deliveryFeeEgp: payload.deliveryFeeEgp,
                  purchaseCashTier: payload.purchaseCashTier,
                  addressDetails: payload.addressDetails,
                  lat: payload.lat,
                  lng: payload.lng,
                  idempotencyKey: idemKey,
                });
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                if (srv.ok) {
                  void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                  setToast(
                    getCloudPublishFeedback({
                      status: srv.job?.status,
                      isAr,
                      isDraft: false,
                    })
                  );
                  return true;
                }
                if (
                  canFallbackToDemoMutation({
                    isAuthenticatedCloudUser: Boolean(firebaseUser),
                    persistenceUnavailable: srv.persistenceUnavailable,
                  })
                ) {
                  return runLocalCreateAndSync();
                }
                setToast({
                  kind: 'error',
                  text: isAr ? srv.messageAr : srv.messageEn,
                });
                return false;
              }}
              onPublishDraft={async (jobId) => {
                const draft = workspaceState.jobs.find((j) => j.id === jobId);
                const runLocalPublishAndSync = (): boolean => {
                  const res = publishDraftJob(state, {
                    jobId,
                    customerId: activeCustomer.id,
                  });
                  applyResult(
                    res,
                    res.ok && res.data.eligibleCount === 0
                      ? 'لم يتوفر مقدمو خدمة مؤهلون — انتهى الطلب وفُك الحجز المالي تلقائياً.'
                      : 'تم نشر المسودة وحجز رسوم المطابقة بنجاح.',
                    res.ok && res.data.eligibleCount === 0
                      ? 'No eligible providers found — job expired and hold released.'
                      : 'Draft published and fee reserved.'
                  );
                  return res.ok;
                };

                if (!firebaseUser) {
                  return runLocalPublishAndSync();
                }
                if (!firebaseUser.emailVerified) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'يجب توثيق البريد الإلكتروني قبل نشر المسودة على الخادم.'
                      : 'Please verify your email address before publishing this draft.',
                  });
                  return false;
                }
                if (!draft) {
                  setToast({
                    kind: 'error',
                    text: isAr ? 'المسودة المطلوبة غير موجودة.' : 'Draft job was not found.',
                  });
                  return false;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const hasValidDraftCoords =
                  !draft.coordinatesRedacted &&
                  draft.location &&
                  Number.isFinite(draft.location.lat) &&
                  Number.isFinite(draft.location.lng) &&
                  (draft.location.lat !== 0 || draft.location.lng !== 0);
                try {
                  const srv = await publishJobViaServer({
                    draftJobId: jobId,
                    craftId: draft.craftId,
                    activityType: draft.activityType,
                    regionId: draft.regionId,
                    title: draft.title,
                    description: draft.description,
                    budgetText: draft.budgetText,
                    deliveryFeeEgp: draft.deliveryFeeEgp,
                    purchaseCashTier: draft.purchaseCashTier,
                    addressDetails: draft.addressDetails,
                    lat: hasValidDraftCoords ? draft.location.lat : undefined,
                    lng: hasValidDraftCoords ? draft.location.lng : undefined,
                    idempotencyKey: `draftpub_${jobId}`,
                  });
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setState((prev) => ({
                      ...prev,
                      jobs: prev.jobs.filter((j) => j.id !== jobId),
                    }));
                    void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    setToast(
                      getCloudPublishFeedback({
                        status: srv.job?.status,
                        isAr,
                        isDraft: true,
                      })
                    );
                    return true;
                  }
                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    return runLocalPublishAndSync();
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء نشر المسودة. يرجى المحاولة مرة أخرى.'
                        : 'Unable to reach the server while publishing draft. Please try again.',
                    });
                  }
                  return false;
                }
              }}
              onCancelOpenJob={(jobId) => {
                const runLocalCancel = () => {
                  const res = customerCancelOpenJob(state, {
                    jobId,
                    customerId: activeCustomer.id,
                  });
                  applyResult(
                    res,
                    'تم إلغاء الطلب المفتوح وفك الحجز المالي بنجاح.',
                    'Open request cancelled and reservation released.'
                  );
                };

                if (!firebaseUser) {
                  runLocalCancel();
                  return;
                }
                if (!firebaseUser.emailVerified) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'يجب توثيق البريد الإلكتروني لإلغاء الطلب على الخادم.'
                      : 'Please verify your email address to cancel this job.',
                  });
                  return;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const reqCustomerId = activeCustomer.id;
                void cancelJobViaServer(jobId).then((srv) => {
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                  if (srv.ok) {
                    setState((prev) => {
                      const localRes = customerCancelOpenJob(prev, {
                        jobId,
                        customerId: reqCustomerId,
                      });
                      return localRes.ok ? localRes.state : prev;
                    });
                    void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم إلغاء الطلب وفك الحجز المالي على الخادم بنجاح.'
                        : 'Open request cancelled and hold released on the server.',
                    });
                    return;
                  }
                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    runLocalCancel();
                    return;
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                });
              }}
              onDeleteDraftJob={(jobId) => {
                if (!firebaseUser) {
                  const res = customerDeleteDraftJob(state, {
                    jobId,
                    customerId: activeCustomer.id,
                  });
                  applyResult(res, 'تم حذف المسودة بنجاح.', 'Draft request deleted.');
                  return;
                }
                if (!firebaseUser.emailVerified) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'يجب توثيق البريد الإلكتروني لحذف المسودة على الخادم.'
                      : 'Please verify your email address to delete this draft.',
                  });
                  return;
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                void deleteDraftJobViaServer(jobId).then((srv) => {
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                  if (srv.ok) {
                    setState((prev) => ({
                      ...prev,
                      jobs: prev.jobs.filter((j) => j.id !== jobId),
                    }));
                    void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم حذف المسودة على الخادم بنجاح.'
                        : 'Draft request deleted on the server.',
                    });
                    return;
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                });
              }}
              onTopUp={(amount, idemKey) => handleTopUp(activeCustomer.id, amount, idemKey)}
              onOpenMatch={(match) => setOpenMatchId(match.id)}
              complaints={activeComplaints}
              onSubmitComplaint={handleSubmitComplaint}
            />
          )}

          {displayRole === 'PROVIDER' && (
            <ProviderWorkspace
              state={workspaceState}
              provider={activeProvider}
              activeTab={providerTab}
              onTabChange={setProviderTab}
              locale={locale}
              nowMs={nowMs}
              signedInUser={
                firebaseUser
                  ? {
                      uid: firebaseUser.uid,
                      email: firebaseUser.email ?? '',
                      displayName: firebaseUser.displayName ?? firebaseUser.email ?? '',
                      emailVerified: Boolean(firebaseUser.emailVerified),
                    }
                  : null
              }
              hasCloudProviderProfile={Boolean(cloudAccount?.providerProfile)}
              cloudWalletBalance={cloudAccount?.wallet ?? null}
              onSwitchToSignedInProvider={() => {
                if (firebaseUser && cloudAccount?.providerProfile) {
                  setActiveProviderId(firebaseUser.uid);
                }
              }}
              onRefreshCloudState={async (liveLocation) => {
                if (firebaseUser) {
                  await syncCloudAccountFromServer(
                    firebaseUser,
                    authSessionGenRef.current,
                    liveLocation
                  );
                }
              }}
              onSignOut={handleSignOut}
              onSignInRequested={handleGoogleSignIn}
              onActivateCloudProvider={async (payload) => {
                if (!firebaseUser) {
                  return {
                    ok: false,
                    message: isAr ? 'يجب تسجيل الدخول أولاً.' : 'Please sign in first.',
                  };
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const res = await activateProviderViaServer(payload);
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                  return { ok: false, message: '' };
                }
                if (!res.ok) {
                  const msg = isAr ? res.messageAr : res.messageEn;
                  setToast({ kind: 'error', text: msg });
                  return { ok: false, message: msg };
                }
                await syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                  return { ok: false, message: '' };
                }
                setActiveProviderId(reqUid);
                setCloudProfileRefreshNonce((n) => n + 1);
                setToast({
                  kind: 'success',
                  text: isAr
                    ? 'تم إرسال ملف مقدم الخدمة ومستندات التوثيق للمراجعة الإدارية بنجاح.'
                    : 'Provider profile & KYC documents submitted for Admin review.',
                });
                return { ok: true };
              }}
              onRefreshOpenJobsWithLiveLocation={async (liveLocation) => {
                if (!firebaseUser || !firebaseUser.emailVerified) return;
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const openRes = await fetchOpenJobsFromServer({
                  limit: 50,
                  lat: liveLocation?.lat,
                  lng: liveLocation?.lng,
                });
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                if (!openRes.ok || !Array.isArray(openRes.jobs)) return;
                setState((prev) => {
                  const keptNonOpen = prev.jobs.filter((j) => j.status !== 'OPEN' || j.customerId === reqUid);
                  const mergedMap = new Map<string, JobRequest>(keptNonOpen.map((j) => [j.id, j]));
                  for (const rawJob of openRes.jobs) {
                    const hasExactCoords =
                      typeof rawJob.lat === 'number' &&
                      Number.isFinite(rawJob.lat) &&
                      typeof rawJob.lng === 'number' &&
                      Number.isFinite(rawJob.lng);
                    const geo = hasExactCoords
                      ? computeGeoFields({ lat: rawJob.lat as number, lng: rawJob.lng as number })
                      : null;
                    const createdAt =
                      typeof rawJob.createdAt === 'string' ? rawJob.createdAt : new Date().toISOString();
                    const expiresAt =
                      typeof rawJob.expiresAt === 'string' ? rawJob.expiresAt : createdAt;
                    mergedMap.set(rawJob.id, {
                      id: rawJob.id,
                      customerId: typeof rawJob.customerId === 'string' ? rawJob.customerId : '',
                      craftId: typeof rawJob.craftId === 'string' ? rawJob.craftId : 'cat_plumbing',
                      activityType:
                        rawJob.activityType === 'PRODUCTS_AND_GOODS'
                          ? 'PRODUCTS_AND_GOODS'
                          : 'SERVICES',
                      regionId: typeof rawJob.regionId === 'string' ? rawJob.regionId : 'reg_maadi',
                      location: hasExactCoords
                        ? { lat: rawJob.lat as number, lng: rawJob.lng as number }
                        : { lat: 0, lng: 0 },
                      geohash5:
                        typeof rawJob.geohash5 === 'string' ? rawJob.geohash5 : geo?.geohash5,
                      geohash6:
                        typeof rawJob.geohash6 === 'string' ? rawJob.geohash6 : geo?.geohash6,
                      coordinatesRedacted: !hasExactCoords,
                      addressDetails: '',
                      title: typeof rawJob.title === 'string' ? rawJob.title : '',
                      description: typeof rawJob.description === 'string' ? rawJob.description : '',
                      budgetText: typeof rawJob.budgetText === 'string' ? rawJob.budgetText : '',
                      deliveryFeeEgp:
                        typeof rawJob.deliveryFeeEgp === 'number' &&
                        Number.isFinite(rawJob.deliveryFeeEgp)
                          ? rawJob.deliveryFeeEgp
                          : null,
                      purchaseCashTier: isValidPurchaseCashTier(rawJob.purchaseCashTier)
                        ? rawJob.purchaseCashTier
                        : null,
                      approximateDistanceMeters:
                        typeof rawJob.approximateDistanceMeters === 'number' &&
                        Number.isFinite(rawJob.approximateDistanceMeters)
                          ? rawJob.approximateDistanceMeters
                          : null,
                      status: 'OPEN',
                      expiredReason: null,
                      eligibleProviderCountAtPublish: Number(rawJob.eligibleProviderCountAtPublish ?? 0),
                      snapshot: {
                        jobId: rawJob.id,
                        currency: 'EGP',
                        customerGrossFeeEgp: Number(rawJob.customerGrossFee ?? 20),
                        providerGrossFeeEgp: Number(rawJob.providerGrossFee ?? 20),
                        customerResolverScope: 'GENERAL_DEFAULT',
                        providerResolverScope: 'GENERAL_DEFAULT',
                        openWindowMinutes: Number(rawJob.openWindowMinutes ?? 15),
                        openWindowSource: 'GLOBAL_DEFAULT',
                        capturedAt: createdAt,
                      },
                      publishedAt: createdAt,
                      expiresAt,
                      createdAt,
                      updatedAt: typeof rawJob.updatedAt === 'string' ? rawJob.updatedAt : createdAt,
                    });
                  }
                  return { ...prev, jobs: Array.from(mergedMap.values()) };
                });
              }}
              onAcceptJob={async (jobId, liveLocation) => {
                const runLocalAccept = (): boolean => {
                  const res = acceptJobMatch(state, {
                    jobId,
                    providerId: activeProvider.id,
                    liveLocation: liveLocation ?? undefined,
                  });
                  const data = applyResult(
                    res,
                    'تم قبول الطلب بنجاح وإنشاء المطابقة وكشف بيانات التواصل.',
                    'Job accepted atomically! Match created and contacts revealed.'
                  );
                  if (data) {
                    setOpenMatchId(data.match.id);
                    return true;
                  }
                  return false;
                };

                if (!firebaseUser) {
                  return runLocalAccept();
                }
                if (!firebaseUser.emailVerified) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'يجب توثيق البريد الإلكتروني قبل قبول الطلب على الخادم.'
                      : 'Please verify your email address before accepting jobs.',
                  });
                  return false;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                try {
                  const srv = await acceptJobViaServer(jobId, liveLocation);
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    await syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                    setOpenMatchId(srv.matchId);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم قبول الطلب وتأكيد المطابقة على الخادم بنجاح.'
                        : 'Job accepted atomically on the server! Match created.',
                    });
                    return true;
                  }
                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    return runLocalAccept();
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء قبول الطلب. يرجى المحاولة مرة أخرى.'
                        : 'Unable to reach the server while accepting the job. Please try again.',
                    });
                  }
                  return false;
                }
              }}
              onUpdateProfile={async (payload) => {
                const payloadKeys = Object.keys(payload).filter(
                  (k) => payload[k as keyof typeof payload] !== undefined
                );
                const isAvailabilityToggle =
                  typeof payload.isAvailable === 'boolean' &&
                  payloadKeys.length === 1 &&
                  payloadKeys[0] === 'isAvailable';

                const getSuccessToastText = (nextAvailable?: boolean) => {
                  if (isAvailabilityToggle) {
                    const online =
                      typeof nextAvailable === 'boolean'
                        ? nextAvailable
                        : Boolean(payload.isAvailable);
                    return online
                      ? isAr
                        ? 'تم حفظ حالتك بنجاح: متاح لاستقبال الطلبات.'
                        : 'Saved: You are now available for jobs.'
                      : isAr
                      ? 'تم حفظ حالتك بنجاح: غير متاح حالياً.'
                      : 'Saved: You are now offline.';
                  }
                  return isAr
                    ? 'تم حفظ إعدادات التشغيل والمستندات بنجاح.'
                    : 'Operational settings and documents saved.';
                };

                const runLocalUpdate = (): boolean => {
                  const res = providerUpdateOperationalProfile(state, {
                    providerId: activeProvider.id,
                    ...payload,
                  });
                  if (!res.ok) {
                    setToast({
                      kind: 'error',
                      text: isAr ? res.messageAr : res.messageEn,
                    });
                    return false;
                  }
                  setState(res.state);
                  persistDemoStateIfAllowed(window.localStorage, res.state, {
                    isAuthenticatedCloudUser: Boolean(firebaseUser),
                  });
                  setToast({
                    kind: 'success',
                    text: getSuccessToastText(payload.isAvailable),
                  });
                  return true;
                };

                if (firebaseUser) {
                  const reqSessionGen = authSessionGenRef.current;
                  const reqUid = firebaseUser.uid;
                  // Invalidate any earlier in-flight /api/me/state hydration before persisting
                  cloudSyncSeqRef.current += 1;
                  const srv = isAvailabilityToggle
                    ? await updateProviderAvailabilityViaServer(Boolean(payload.isAvailable))
                    : await updateProviderProfileViaServer(payload);

                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    return false;
                  }

                  if (srv.ok) {
                    cloudSyncSeqRef.current += 1;
                    setCloudAccount(srv.data);
                    setState((prev) =>
                      sanitizeMarketplaceStateForAuthenticatedUser(
                        applyCloudAccountProfileIntoMarketplace(prev, srv.data),
                        reqUid
                      )
                    );
                    setToast({
                      kind: 'success',
                      text: getSuccessToastText(srv.data.providerProfile?.isAvailable),
                    });
                    if (
                      srv.data.providerProfile?.isAvailable &&
                      srv.data.providerProfile.kycStatus === 'APPROVED'
                    ) {
                      void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    }
                    return true;
                  }

                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    return runLocalUpdate();
                  }

                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                  return false;
                }

                return runLocalUpdate();
              }}
              onHandleCorrection={async (mode, updates) => {
                const runLocalCorrection = (): boolean => {
                  const res = providerHandleCorrection(state, {
                    providerId: activeProvider.id,
                    mode,
                    updates,
                  });
                  applyResult(
                    res,
                    mode === 'SAVE'
                      ? 'تم حفظ تعديلات التصحيح كمسودة.'
                      : 'تمت إعادة إرسال الملف للمراجعة (ارتفعت جولة المراجعة).',
                    mode === 'SAVE'
                      ? 'Correction draft saved.'
                      : 'Corrections resubmitted for Admin review.'
                  );
                  return res.ok;
                };

                if (firebaseUser) {
                  const reqSessionGen = authSessionGenRef.current;
                  const reqUid = firebaseUser.uid;
                  const srv = await updateProviderProfileViaServer({
                    baseAddress: updates.baseLocationAddress,
                    lat: updates.baseLocation?.lat,
                    lng: updates.baseLocation?.lng,
                    nationalIdFrontUrl: updates.nationalIdFrontUrl,
                    nationalIdBackUrl: updates.nationalIdBackUrl,
                    storefrontPhotoUrl: updates.storefrontPhotoUrl,
                    resubmitForReview: mode === 'RESUBMIT',
                  });
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setCloudAccount(srv.data);
                    await syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    setCloudProfileRefreshNonce((n) => n + 1);
                    setToast({
                      kind: 'success',
                      text:
                        mode === 'RESUBMIT'
                          ? isAr
                            ? 'تمت إعادة إرسال الملف للمراجعة الإدارية على الخادم بنجاح.'
                            : 'Corrections resubmitted for Admin review on the server.'
                          : isAr
                          ? 'تم حفظ التعديلات على الخادم بنجاح.'
                          : 'Correction updates saved on the server.',
                    });
                    return true;
                  }
                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    return runLocalCorrection();
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                  return false;
                }

                return runLocalCorrection();
              }}
              onSubmitCategoryRequest={async (payload) => {
                if (!firebaseUser) {
                  const res = submitCategoryChangeRequest(state, {
                    providerId: activeProvider.id,
                    ...payload,
                  });
                  applyResult(
                    res,
                    'تم تسجيل طلب تعديل الفئة بنجاح.',
                    'Category change request submitted.'
                  );
                  return res.ok;
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                try {
                  const srv = await submitCategoryRequestViaServer(payload);
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم إرسال طلب تعديل الفئة إلى الخادم للمراجعة الإدارية.'
                        : 'Category change request submitted to the server for Admin review.',
                    });
                    return true;
                  }
                  setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء إرسال طلب الفئة.'
                        : 'Unable to reach the server while submitting the category request.',
                    });
                  }
                  return false;
                }
              }}
              onToggleServiceListing={(serviceId, isActive) => {
                if (!firebaseUser) {
                  const res = providerToggleServiceListing(state, {
                    providerId: activeProvider.id,
                    serviceId,
                    isActive,
                  });
                  applyResult(
                    res,
                    isActive ? 'تمت إعادة تفعيل الخدمة.' : 'تم سحب الخدمة بنجاح.',
                    isActive ? 'Service listing reactivated.' : 'Service listing withdrawn.'
                  );
                  return;
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                void toggleServiceListingViaServer({ serviceId, isActive }).then((srv) => {
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                  if (srv.ok) {
                    void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    setToast({
                      kind: 'success',
                      text: isActive
                        ? isAr
                          ? 'تمت إعادة تفعيل الخدمة على الخادم.'
                          : 'Service listing reactivated on the server.'
                        : isAr
                        ? 'تم سحب الخدمة على الخادم بنجاح.'
                        : 'Service listing withdrawn on the server.',
                    });
                    return;
                  }
                  setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
                });
              }}
              onSubmitReclassification={async (payload) => {
                if (!firebaseUser) {
                  const res = submitReclassificationRequest(state, {
                    providerId: activeProvider.id,
                    initiatedBy: 'PROVIDER',
                    ...payload,
                  });
                  applyResult(
                    res,
                    'تم تقديم طلب إعادة التصنيف للمراجعة الإدارية.',
                    'Reclassification request submitted for review.'
                  );
                  return res.ok;
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                try {
                  const srv = await submitReclassificationViaServer(payload);
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم تقديم طلب إعادة التصنيف على الخادم بنجاح.'
                        : 'Reclassification request submitted on the server.',
                    });
                    return true;
                  }
                  setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء إرسال طلب إعادة التصنيف.'
                        : 'Unable to reach the server while submitting the reclassification request.',
                    });
                  }
                  return false;
                }
              }}
              onRespondReclassification={async (requestId, action, storefrontPhotoUrl) => {
                if (!firebaseUser) {
                  const res = decideReclassificationRequest(state, {
                    requestId,
                    actor: 'PROVIDER',
                    action,
                    storefrontPhotoUrl,
                  });
                  applyResult(
                    res,
                    action === 'CONFIRM'
                      ? 'تم تأكيد إعادة التصنيف وإرسالها للاعتماد النهائي.'
                      : 'تم رفض مقترح إعادة التصنيف.',
                    action === 'CONFIRM'
                      ? 'Reclassification confirmed and sent for final approval.'
                      : 'Reclassification proposal declined.'
                  );
                  return res.ok;
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                try {
                  const srv = await respondReclassificationViaServer({
                    requestId,
                    accept: action === 'CONFIRM',
                    storefrontPhotoUrl,
                  });
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    setToast({
                      kind: 'success',
                      text:
                        action === 'CONFIRM'
                          ? isAr
                            ? 'تم تأكيد إعادة التصنيف على الخادم بنجاح.'
                            : 'Reclassification confirmed on the server.'
                          : isAr
                          ? 'تم رفض مقترح إعادة التصنيف على الخادم.'
                          : 'Reclassification proposal declined on the server.',
                    });
                    return true;
                  }
                  setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء الرد على طلب إعادة التصنيف.'
                        : 'Unable to reach the server while responding to the reclassification request.',
                    });
                  }
                  return false;
                }
              }}
              onTopUp={(amount, idemKey) => handleTopUp(activeProvider.id, amount, idemKey)}
              onOpenMatch={(match) => setOpenMatchId(match.id)}
              complaints={activeComplaints}
              onSubmitComplaint={handleSubmitComplaint}
              onNavigateLegal={(r) => navigateLegalRoute(r)}
            />
          )}

          {isRoleAuthorizationReady && (
            <>
          {activeRole === 'ADMIN' && canAccessAdmin && (
            <AdminWorkspace
              state={workspaceState}
              activeTab={adminTab}
              onTabChange={setAdminTab}
              activeAdminRole={activeAdminRole}
              activeAdminActor={activeAdminActor}
              locale={locale}
              cloudAccount={
                firebaseUser
                  ? {
                      uid: firebaseUser.uid,
                      email: firebaseUser.email ?? '',
                      emailVerified: Boolean(firebaseUser.emailVerified),
                      adminRole: cloudAdminRole,
                      canBootstrapFounder: cloudAccount?.canBootstrapFounder === true,
                    }
                  : null
              }
              cloudProfileRefreshNonce={cloudProfileRefreshNonce}
              onRefreshCloudRole={async () => {
                if (!firebaseUser) return;
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const [isAdm, role] = await Promise.all([
                  checkIsVerifiedAdmin(firebaseUser),
                  resolveVerifiedAdminRole(firebaseUser),
                ]);
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                setIsCloudAdmin(isAdm);
                setCloudAdminRole(role);
                await syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                setCloudProfileRefreshNonce((n) => n + 1);
              }}
              onNotify={(kind, text) => setToast({ kind, text })}
              onDecideProfileReview={async (payload) => {
                const runLocalAndDirectSync = (): boolean => {
                  const res = decideProfileReview(state, {
                    actor: activeAdminActor,
                    ...payload,
                  });
                  applyResult(
                    res,
                    payload.decisionType === 'APPROVED'
                      ? 'تم اعتماد الملف الشخصي وتسجيل القرار في سجل المراجعة.'
                      : payload.decisionType === 'REJECTED'
                      ? 'تم رفض الملف الشخصي وتسجيل السبب في سجل المراجعة.'
                      : 'تم إرسال طلب التعديلات للمستخدم وتسجيله في سجل المراجعة.',
                    payload.decisionType === 'APPROVED'
                      ? 'Profile approved and recorded in append-only review history.'
                      : payload.decisionType === 'REJECTED'
                      ? 'Profile rejected and reason recorded in audit trail.'
                      : 'Change request sent to profile owner and recorded in review history.'
                  );
                  return res.ok;
                };

                if (!firebaseUser) {
                  return runLocalAndDirectSync();
                }
                if (!firebaseUser.emailVerified || !cloudAdminRole) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'لا تملك صلاحية إدارية نشطة لتسجيل قرار مراجعة.'
                      : 'You do not hold an active administrative role to record a review decision.',
                  });
                  return false;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const reqActor = activeAdminActor;
                try {
                  const srv = await decideProfileReviewViaServer({
                    profileId: payload.profileId,
                    profileType: payload.profileType,
                    decisionType: payload.decisionType,
                    reason: payload.reason,
                    internalNote: payload.internalNote,
                    requestedFields: payload.requestedFields,
                    expectedVersion: payload.expectedVersion,
                  });
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setState((prev) => {
                      const localRes = decideProfileReview(prev, {
                        actor: reqActor,
                        ...payload,
                      });
                      return localRes.ok ? localRes.state : prev;
                    });
                    setCloudProfileRefreshNonce((n) => n + 1);
                    void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم تسجيل قرار المراجعة واعتماده على الخادم بنجاح.'
                        : 'Profile review decision recorded on the backend server.',
                    });
                    return true;
                  }
                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    return runLocalAndDirectSync();
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء تسجيل قرار المراجعة.'
                        : 'Unable to reach the server while recording the review decision.',
                    });
                  }
                  return false;
                }
              }}
              onAddProfileNote={async (payload) => {
                const runLocalAndDirectSync = (): boolean => {
                  const res = addProfileInternalReviewNote(state, {
                    actor: activeAdminActor,
                    ...payload,
                  });
                  applyResult(
                    res,
                    'تم حفظ الملاحظة الداخلية في سجل المراجعة.',
                    'Internal review note saved (reviewers only).'
                  );
                  return res.ok;
                };

                if (!firebaseUser) {
                  return runLocalAndDirectSync();
                }
                if (!firebaseUser.emailVerified || !cloudAdminRole) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'لا تملك صلاحية إدارية نشطة لإضافة ملاحظة مراجعة.'
                      : 'You do not hold an active administrative role to add a review note.',
                  });
                  return false;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const reqActor = activeAdminActor;
                try {
                  const srv = await addProfileNoteViaServer({
                    profileId: payload.profileId,
                    profileType: payload.profileType,
                    note: payload.note,
                  });
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setState((prev) => {
                      const localRes = addProfileInternalReviewNote(prev, {
                        actor: reqActor,
                        ...payload,
                      });
                      return localRes.ok ? localRes.state : prev;
                    });
                    setCloudProfileRefreshNonce((n) => n + 1);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم حفظ الملاحظة الداخلية على الخادم بنجاح.'
                        : 'Internal review note saved on the server.',
                    });
                    return true;
                  }
                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    return runLocalAndDirectSync();
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء حفظ الملاحظة الداخلية.'
                        : 'Unable to reach the server while saving the internal note.',
                    });
                  }
                  return false;
                }
              }}
              onAssignProfileReviewAdmin={async (payload) => {
                const runLocalAndDirectSync = (): boolean => {
                  const res = assignProfileReviewAdminRole(state, {
                    actor: activeAdminActor,
                    targetIdentifier: payload.targetIdentifier,
                    reason: payload.reason,
                  });
                  applyResult(
                    res,
                    'تم تعيين دور مشرف مراجعة الملفات (PROFILE_REVIEW_ADMIN) بنجاح.',
                    'PROFILE_REVIEW_ADMIN role assigned successfully.'
                  );
                  return res.ok;
                };

                if (!firebaseUser) {
                  return runLocalAndDirectSync();
                }
                if (!firebaseUser.emailVerified || cloudAdminRole !== 'SUPER_ADMIN') {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'تعيين مشرفي المراجعة مقتصر على حساب المؤسس (SUPER_ADMIN) فقط.'
                      : 'Assigning review admins is restricted to the active Founder (SUPER_ADMIN).',
                  });
                  return false;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const reqActor = activeAdminActor;
                try {
                  const srv = await assignProfileReviewAdminViaServer({
                    targetIdentifier: payload.targetIdentifier,
                    reason: payload.reason ?? '',
                  });
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setState((prev) => {
                      const localRes = assignProfileReviewAdminRole(prev, {
                        actor: reqActor,
                        targetIdentifier: payload.targetIdentifier,
                        reason: payload.reason,
                      });
                      return localRes.ok ? localRes.state : prev;
                    });
                    setCloudProfileRefreshNonce((n) => n + 1);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم تعيين مشرف المراجعة عبر الخادم بنجاح.'
                        : 'PROFILE_REVIEW_ADMIN role assigned via backend server.',
                    });
                    return true;
                  }
                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    return runLocalAndDirectSync();
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء تعيين مشرف المراجعة.'
                        : 'Unable to reach the server while assigning the review admin role.',
                    });
                  }
                  return false;
                }
              }}
              onRevokeProfileReviewAdmin={async (payload) => {
                const runLocalAndDirectSync = (): boolean => {
                  const res = revokeProfileReviewAdminRole(state, {
                    actor: activeAdminActor,
                    targetUserId: payload.targetUserId,
                    reason: payload.reason,
                  });
                  applyResult(
                    res,
                    'تم سحب صلاحية مشرف مراجعة الملفات بأثر فوري.',
                    'PROFILE_REVIEW_ADMIN role revoked with immediate effect.'
                  );
                  return res.ok;
                };

                if (!firebaseUser) {
                  return runLocalAndDirectSync();
                }
                if (!firebaseUser.emailVerified || cloudAdminRole !== 'SUPER_ADMIN') {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'سحب صلاحيات المشرفين مقتصر على حساب المؤسس (SUPER_ADMIN) فقط.'
                      : 'Revoking review admin roles is restricted to the active Founder (SUPER_ADMIN).',
                  });
                  return false;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const reqActor = activeAdminActor;
                try {
                  const srv = await revokeProfileReviewAdminViaServer({
                    targetUserId: payload.targetUserId,
                    reason: payload.reason,
                  });
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setState((prev) => {
                      const localRes = revokeProfileReviewAdminRole(prev, {
                        actor: reqActor,
                        targetUserId: payload.targetUserId,
                        reason: payload.reason,
                      });
                      return localRes.ok ? localRes.state : prev;
                    });
                    setCloudProfileRefreshNonce((n) => n + 1);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم سحب الصلاحية على الخادم بأثر فوري.'
                        : 'PROFILE_REVIEW_ADMIN role revoked on the server.',
                    });
                    return true;
                  }
                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    return runLocalAndDirectSync();
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء سحب الصلاحية.'
                        : 'Unable to reach the server while revoking the review admin role.',
                    });
                  }
                  return false;
                }
              }}
              onReviewKyc={(payload) => {
                const guard = guardCloudOnlyLocalMutation({
                  isAuthenticatedCloudUser: Boolean(firebaseUser),
                  locale,
                  actionLabelAr: 'مراجعة التوثيق المحلية',
                  actionLabelEn: 'Local KYC review',
                  hintAr: 'استخدم بوابة مراجعة الملفات السحابية المعتمدة.',
                  hintEn: 'Use the Cloud Profile Review panel instead.',
                });
                if (!guard.allowed) {
                  setToast({ kind: 'error', text: guard.message });
                  return;
                }
                const res = adminReviewKyc(state, payload);
                applyResult(
                  res,
                  'تم تنفيذ قرار مراجعة التوثيق وتسجيله في سجل التدقيق.',
                  'KYC review decision recorded and audited.'
                );
              }}
              onSetAccountStatus={async (payload) => {
                const runLocalStatus = (): boolean => {
                  const res = adminSetAccountStatus(state, payload);
                  applyResult(
                    res,
                    payload.nextStatus === 'SUSPENDED'
                      ? 'تم تعليق الحساب وإخطار المستخدم.'
                      : 'تمت إعادة تفعيل الحساب بنجاح.',
                    payload.nextStatus === 'SUSPENDED'
                      ? 'Account suspended and user notified.'
                      : 'Account reactivated successfully.'
                  );
                  return res.ok;
                };

                if (!firebaseUser) {
                  return runLocalStatus();
                }
                if (!firebaseUser.emailVerified || !isCloudAdmin) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'تغيير حالة الحسابات مقتصر على مسؤولي المنصة المعتمدين.'
                      : 'Updating account status requires an authorized platform administrator.',
                  });
                  return false;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                try {
                  const srv = await updateAccountStatusViaServer({
                    userId: payload.userId,
                    targetRole: payload.targetRole,
                    nextStatus: payload.nextStatus,
                    visibleReason: payload.visibleReason,
                    internalNote: payload.internalNote,
                  });
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setState((prev) => {
                      const localRes = adminSetAccountStatus(prev, payload);
                      return localRes.ok ? localRes.state : prev;
                    });
                    setCloudProfileRefreshNonce((n) => n + 1);
                    setToast({
                      kind: 'success',
                      text:
                        payload.nextStatus === 'SUSPENDED'
                          ? isAr
                            ? 'تم تعليق الحساب على الخادم وإخطار المستخدم.'
                            : 'Account suspended on the server and user notified.'
                          : isAr
                          ? 'تمت إعادة تفعيل الحساب على الخادم بنجاح.'
                          : 'Account reactivated on the server.',
                    });
                    return true;
                  }
                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    return runLocalStatus();
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء تحديث حالة الحساب.'
                        : 'Unable to reach the server while updating account status.',
                    });
                  }
                  return false;
                }
              }}
              onUpsertFeeConfig={async (payload) => {
                const runLocalFees = (): boolean => {
                  const res = adminUpsertFeeConfig(state, payload);
                  applyResult(
                    res,
                    'تم تحديث قاعدة التسعير (تُطبق على الطلبات الجديدة فقط).',
                    'Match fee rule saved (applies to future jobs only).'
                  );
                  return res.ok;
                };

                if (!firebaseUser) {
                  return runLocalFees();
                }
                if (!firebaseUser.emailVerified || !isCloudAdmin) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'تعديل قواعد الرسوم مقتصر على مسؤولي المنصة المعتمدين.'
                      : 'Updating match fee rules requires an authorized platform administrator.',
                  });
                  return false;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                try {
                  const srv = await upsertFeeConfigViaServer(payload);
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setState((prev) => {
                      const localRes = adminUpsertFeeConfig(prev, payload);
                      return localRes.ok ? localRes.state : prev;
                    });
                    void refreshPublicMarketplaceConfig();
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم حفظ قاعدة التسعير على الخادم بنجاح.'
                        : 'Match fee rule saved on the backend server.',
                    });
                    return true;
                  }
                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    return runLocalFees();
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء حفظ قاعدة التسعير.'
                        : 'Unable to reach the server while saving the match fee rule.',
                    });
                  }
                  return false;
                }
              }}
              onDeleteFeeConfig={async (feeId) => {
                if (!firebaseUser) {
                  const res = adminDeleteFeeConfig(state, { feeId });
                  applyResult(
                    res,
                    'تم حذف الاستثناء والرجوع للسعر الافتراضي.',
                    'Fee exception deleted; global default restored.'
                  );
                  return;
                }
                if (!firebaseUser.emailVerified || !isCloudAdmin) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'حذف الاستثناءات مقتصر على مسؤولي المنصة المعتمدين.'
                      : 'Deleting fee exceptions requires an authorized platform administrator.',
                  });
                  return;
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const srv = await deleteFeeConfigViaServer(feeId);
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                if (srv.ok) {
                  setState((prev) => {
                    const localRes = adminDeleteFeeConfig(prev, { feeId });
                    return localRes.ok ? localRes.state : prev;
                  });
                  void refreshPublicMarketplaceConfig();
                  setToast({
                    kind: 'success',
                    text: isAr
                      ? 'تم حذف استثناء الرسوم من الخادم بنجاح.'
                      : 'Fee exception deleted on the server.',
                  });
                  return;
                }
                setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
              }}
              onResetFeeExceptions={async (payload) => {
                if (!firebaseUser) {
                  const res = adminResetFeeExceptions(state, payload ?? {});
                  applyResult(
                    res,
                    'تم تطبيق الأسعار الافتراضية وتصفير جميع الاستثناءات بنجاح.',
                    'Global default fees applied and all custom exceptions cleared.'
                  );
                  return;
                }
                if (!firebaseUser.emailVerified || !isCloudAdmin) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'تصفير الاستثناءات مقتصر على مسؤولي المنصة المعتمدين.'
                      : 'Resetting fee exceptions requires an authorized platform administrator.',
                  });
                  return;
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const srv = await resetFeeExceptionsViaServer(payload ?? {});
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                if (srv.ok) {
                  setState((prev) => {
                    const localRes = adminResetFeeExceptions(prev, payload ?? {});
                    return localRes.ok ? localRes.state : prev;
                  });
                  void refreshPublicMarketplaceConfig();
                  setToast({
                    kind: 'success',
                    text: isAr
                      ? `تم تطبيق الأسعار الافتراضية وتصفير ${srv.resetCount} استثناء على الخادم.`
                      : `Applied default fees and cleared ${srv.resetCount} custom exceptions on the server.`,
                  });
                  return;
                }
                setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
              }}
              onCreateCategory={async (payload) => {
                if (activeAdminRole !== 'SUPER_ADMIN') {
                  const msg = isAr
                    ? 'إضافة الفئات والتخصصات متاحة لحساب المؤسس (SUPER_ADMIN) فقط.'
                    : 'Creating categories is restricted to SUPER_ADMIN only.';
                  setToast({ kind: 'error', text: msg });
                  return { ok: false, message: msg };
                }
                if (!firebaseUser) {
                  const res = adminCreateCategory(state, payload);
                  applyResult(
                    res,
                    'تم إنشاء التخصص الجديد بنجاح.',
                    'New category created successfully.'
                  );
                  return res.ok
                    ? { ok: true }
                    : { ok: false, message: isAr ? res.messageAr : res.messageEn };
                }
                if (!firebaseUser.emailVerified || cloudAdminRole !== 'SUPER_ADMIN') {
                  const msg = isAr
                    ? 'إضافة التخصصات مقتصرة على SUPER_ADMIN الموثق.'
                    : 'Creating categories requires a verified SUPER_ADMIN.';
                  setToast({ kind: 'error', text: msg });
                  return { ok: false, message: msg };
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const srv = await createCategoryViaServer(payload);
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                  return { ok: false };
                }
                if (srv.ok) {
                  setState((prev) => ({
                    ...prev,
                    categories: [...prev.categories.filter((c) => c.id !== srv.category.id), srv.category],
                  }));
                  setCloudProfileRefreshNonce((n) => n + 1);
                  void refreshPublicMarketplaceConfig();
                  setToast({
                    kind: 'success',
                    text: isAr
                      ? 'تم إنشاء التخصص الجديد وحفظه على الخادم.'
                      : 'Category created and saved on the server.',
                  });
                  return { ok: true };
                }
                const msg = isAr ? srv.messageAr : srv.messageEn;
                setToast({ kind: 'error', text: msg });
                return { ok: false, message: msg };
              }}
              onUpdateCategory={async (payload) => {
                if (activeAdminRole !== 'SUPER_ADMIN') {
                  const msg = isAr
                    ? 'تعديل الفئات متاح لحساب المؤسس (SUPER_ADMIN) فقط.'
                    : 'Updating categories is restricted to SUPER_ADMIN only.';
                  setToast({ kind: 'error', text: msg });
                  return { ok: false, message: msg };
                }
                if (!firebaseUser) {
                  const res = adminUpdateCategoryConfig(state, payload);
                  applyResult(
                    res,
                    'تم تحديث إعدادات الفئة بنجاح.',
                    'Category configuration updated.'
                  );
                  return res.ok
                    ? { ok: true }
                    : { ok: false, message: isAr ? res.messageAr : res.messageEn };
                }
                if (!firebaseUser.emailVerified || cloudAdminRole !== 'SUPER_ADMIN') {
                  const msg = isAr
                    ? 'تعديل الفئات مقتصر على SUPER_ADMIN الموثق.'
                    : 'Updating categories requires a verified SUPER_ADMIN.';
                  setToast({ kind: 'error', text: msg });
                  return { ok: false, message: msg };
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const srv = await updateCategoryConfigViaServer(payload);
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                  return { ok: false };
                }
                if (srv.ok) {
                  setState((prev) => {
                    const localRes = adminUpdateCategoryConfig(prev, payload);
                    if (localRes.ok) return localRes.state;
                    return prev;
                  });
                  setCloudProfileRefreshNonce((n) => n + 1);
                  void refreshPublicMarketplaceConfig();
                  setToast({
                    kind: 'success',
                    text: isAr
                      ? 'تم تحديث إعدادات الفئة على الخادم بنجاح.'
                      : 'Category configuration updated on the server.',
                  });
                  return { ok: true };
                }
                const msg = isAr ? srv.messageAr : srv.messageEn;
                setToast({ kind: 'error', text: msg });
                return { ok: false, message: msg };
              }}
              onDeleteOrDeactivateCategory={async (payload) => {
                if (activeAdminRole !== 'SUPER_ADMIN') {
                  const msg = isAr
                    ? 'حذف أو تعطيل الفئات مقتصر على SUPER_ADMIN فقط.'
                    : 'Deleting or deactivating categories is restricted to SUPER_ADMIN only.';
                  setToast({ kind: 'error', text: msg });
                  return { ok: false, message: msg };
                }
                if (!firebaseUser) {
                  const res = adminDeleteOrDeactivateCategory(state, payload);
                  if (!res.ok && res.code === 'CATEGORY_HAS_REFERENCES') {
                    const references = countCategoryReferencesInState(state, payload.categoryId);
                    return {
                      ok: false,
                      references,
                      message: isAr ? res.messageAr : res.messageEn,
                    };
                  }
                  applyResult(
                    res,
                    payload.mode === 'delete'
                      ? 'تم حذف التخصص نهائياً لعدم وجود أي ارتباطات.'
                      : 'تم تعطيل التخصص وأرشفته مع الحفاظ على السجل التاريخي.',
                    payload.mode === 'delete'
                      ? 'Category permanently deleted.'
                      : 'Category deactivated and preserved for history.'
                  );
                  return res.ok
                    ? { ok: true, action: res.data.action, references: res.data.references }
                    : { ok: false, message: isAr ? res.messageAr : res.messageEn };
                }
                if (!firebaseUser.emailVerified || cloudAdminRole !== 'SUPER_ADMIN') {
                  const msg = isAr
                    ? 'حذف أو تعطيل الفئات مقتصر على SUPER_ADMIN الموثق.'
                    : 'Deleting or deactivating categories requires a verified SUPER_ADMIN.';
                  setToast({ kind: 'error', text: msg });
                  return { ok: false, message: msg };
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const srv = await deleteOrDeactivateCategoryViaServer({
                  categoryId: payload.categoryId,
                  mode: payload.mode === 'deactivate' ? 'DEACTIVATE' : 'DELETE',
                });
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                  return { ok: false };
                }
                if (srv.ok) {
                  setState((prev) => {
                    const localRes = adminDeleteOrDeactivateCategory(prev, payload);
                    if (localRes.ok) return localRes.state;
                    if (srv.action === 'DELETED') {
                      return {
                        ...prev,
                        categories: prev.categories.filter((c) => c.id !== payload.categoryId),
                      };
                    }
                    return {
                      ...prev,
                      categories: prev.categories.map((c) =>
                        c.id === payload.categoryId ? { ...c, isActive: false } : c
                      ),
                    };
                  });
                  setCloudProfileRefreshNonce((n) => n + 1);
                  void refreshPublicMarketplaceConfig();
                  setToast({
                    kind: 'success',
                    text:
                      srv.action === 'DELETED'
                        ? isAr
                          ? 'تم حذف التخصص نهائياً من الخادم.'
                          : 'Category permanently deleted on the server.'
                        : isAr
                        ? 'تم تعطيل التخصص على الخادم مع الحفاظ على السجلات المرتبطة.'
                        : 'Category deactivated on the server; historical records preserved.',
                  });
                  return { ok: true, action: srv.action, references: srv.references };
                }
                const detailsObj =
                  srv.details && typeof srv.details === 'object'
                    ? (srv.details as { references?: CategoryReferenceReport })
                    : null;
                if (srv.code === 'CATEGORY_HAS_REFERENCES' && detailsObj?.references) {
                  return {
                    ok: false,
                    references: detailsObj.references,
                    message: isAr ? srv.messageAr : srv.messageEn,
                  };
                }
                const msg = isAr ? srv.messageAr : srv.messageEn;
                setToast({ kind: 'error', text: msg });
                return { ok: false, message: msg };
              }}
              onReactivateCategory={async (categoryId) => {
                if (activeAdminRole !== 'SUPER_ADMIN') {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'إعادة تفعيل الفئات مقتصر على SUPER_ADMIN فقط.'
                      : 'Reactivating categories is restricted to SUPER_ADMIN only.',
                  });
                  return;
                }
                if (!firebaseUser) {
                  const res = adminReactivateCategory(state, { categoryId });
                  applyResult(
                    res,
                    'تمت إعادة تفعيل التخصص بنجاح.',
                    'Category reactivated successfully.'
                  );
                  return;
                }
                if (!firebaseUser.emailVerified || cloudAdminRole !== 'SUPER_ADMIN') {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'إعادة تفعيل الفئات مقتصر على SUPER_ADMIN الموثق.'
                      : 'Reactivating categories requires a verified SUPER_ADMIN.',
                  });
                  return;
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const srv = await reactivateCategoryViaServer(categoryId);
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return;
                if (srv.ok) {
                  setState((prev) => {
                    const localRes = adminReactivateCategory(prev, { categoryId });
                    return localRes.ok ? localRes.state : prev;
                  });
                  setCloudProfileRefreshNonce((n) => n + 1);
                  void refreshPublicMarketplaceConfig();
                  setToast({
                    kind: 'success',
                    text: isAr
                      ? 'تمت إعادة تفعيل التخصص على الخادم بنجاح.'
                      : 'Category reactivated on the server.',
                  });
                  return;
                }
                setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
              }}
              onUpdateWalkingDeliverySettings={async (payload) => {
                const runLocalWalkingSettings = () => {
                  const res = adminUpdateWalkingDeliverySettings(state, payload);
                  applyResult(
                    res,
                    'تم تحديث إعدادات توصيل المشي بنجاح.',
                    'Walking Delivery settings updated.'
                  );
                  return res.ok;
                };

                if (!firebaseUser) {
                  return runLocalWalkingSettings();
                }
                if (!firebaseUser.emailVerified || !isCloudAdmin) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'تحديث إعدادات توصيل المشي مقتصر على مسؤولي المنصة المعتمدين.'
                      : 'Updating Walking Delivery settings requires an authorized platform administrator.',
                  });
                  return false;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const srv = await updateWalkingDeliverySettingsViaServer(payload);
                if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                if (srv.ok) {
                  setState((prev) => ({
                    ...prev,
                    walkingDeliverySettings: srv.settings,
                  }));
                  void refreshPublicMarketplaceConfig();
                  setCloudProfileRefreshNonce((n) => n + 1);
                  setToast({
                    kind: 'success',
                    text: isAr
                      ? 'تم حفظ إعدادات توصيل المشي على الخادم بنجاح.'
                      : 'Walking Delivery settings saved on the server.',
                  });
                  return true;
                }
                if (
                  canFallbackToDemoMutation({
                    isAuthenticatedCloudUser: Boolean(firebaseUser),
                    persistenceUnavailable: srv.persistenceUnavailable,
                  })
                ) {
                  return runLocalWalkingSettings();
                }
                setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
                return false;
              }}
              onUpdateSettings={async (payload) => {
                const runLocalSettings = (): boolean => {
                  const res = adminUpdatePlatformSettings(state, payload);
                  applyResult(
                    res,
                    'تم تحديث إعدادات المنصة العالمية.',
                    'Global platform settings updated.'
                  );
                  return res.ok;
                };

                if (!firebaseUser) {
                  return runLocalSettings();
                }
                if (!firebaseUser.emailVerified || !isCloudAdmin) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'تحديث إعدادات المنصة مقتصر على مسؤولي المنصة المعتمدين.'
                      : 'Updating platform settings requires an authorized platform administrator.',
                  });
                  return false;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                try {
                  const srv = await updatePlatformSettingsViaServer({
                    jobOpenWindowMinutes: payload.jobOpenWindowMinutes,
                    maxOpenWindowMinutes: payload.maxOpenWindowMinutes,
                    communicationWindowHours: payload.communicationWindowHours,
                    minTopUpEgp: payload.minTopUpEgp,
                    defaultCustomerFeeEgp: payload.defaultCustomerFeeEgp,
                    defaultProviderFeeEgp: payload.defaultProviderFeeEgp,
                    defaultCommercialFeeEgp: payload.defaultCommercialFeeEgp,
                  });
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setState((prev) => {
                      const localRes = adminUpdatePlatformSettings(prev, payload);
                      return localRes.ok ? localRes.state : prev;
                    });
                    void refreshPublicMarketplaceConfig();
                    setCloudProfileRefreshNonce((n) => n + 1);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم تحديث إعدادات المنصة على الخادم بنجاح.'
                        : 'Platform settings updated on the server.',
                    });
                    return true;
                  }
                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    return runLocalSettings();
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء حفظ إعدادات المنصة.'
                        : 'Unable to reach the server while saving platform settings.',
                    });
                  }
                  return false;
                }
              }}
              onDecideCategoryRequest={async (requestId, decision, adminNote) => {
                if (!firebaseUser) {
                  const res = adminDecideCategoryChangeRequest(state, {
                    requestId,
                    decision,
                    adminNote,
                  });
                  applyResult(
                    res,
                    'تم تنفيذ قرار طلب الفئة وتحديث ملف مقدم الخدمة.',
                    'Category request decision applied.'
                  );
                  return res.ok;
                }
                if (!firebaseUser.emailVerified || !isCloudAdmin) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'البت في طلبات الفئات مقتصر على مسؤولي المنصة المعتمدين.'
                      : 'Deciding category change requests requires an authorized platform administrator.',
                  });
                  return false;
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                try {
                  const srv = await decideCategoryRequestViaServer({
                    requestId,
                    approve: decision === 'APPROVED',
                    adminNote,
                  });
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setCloudProfileRefreshNonce((n) => n + 1);
                    void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم اعتماد قرار طلب الفئة على الخادم بنجاح.'
                        : 'Category request decision applied on the server.',
                    });
                    return true;
                  }
                  setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء تنفيذ قرار طلب الفئة.'
                        : 'Unable to reach the server while deciding the category request.',
                    });
                  }
                  return false;
                }
              }}
              onDecideReclassification={async (requestId, action, note) => {
                if (!firebaseUser) {
                  const res = decideReclassificationRequest(state, {
                    requestId,
                    actor: 'ADMIN',
                    action,
                    note,
                  });
                  applyResult(
                    res,
                    'تم تنفيذ قرار إعادة التصنيف بنجاح.',
                    'Reclassification decision applied.'
                  );
                  return res.ok;
                }
                if (!firebaseUser.emailVerified || !isCloudAdmin) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'البت في طلبات إعادة التصنيف مقتصر على مسؤولي المنصة المعتمدين.'
                      : 'Deciding reclassification requests requires an authorized platform administrator.',
                  });
                  return false;
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                try {
                  const srv = await decideReclassificationViaServer({
                    requestId,
                    approve: action === 'APPROVE',
                    adminNote: note,
                  });
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setCloudProfileRefreshNonce((n) => n + 1);
                    void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم تنفيذ قرار إعادة التصنيف على الخادم بنجاح.'
                        : 'Reclassification decision applied on the server.',
                    });
                    return true;
                  }
                  setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء تنفيذ قرار إعادة التصنيف.'
                        : 'Unable to reach the server while deciding the reclassification request.',
                    });
                  }
                  return false;
                }
              }}
              onAdminInitiateReclassification={async (payload) => {
                if (!firebaseUser) {
                  const res = submitReclassificationRequest(state, {
                    ...payload,
                    initiatedBy: 'ADMIN',
                  });
                  applyResult(
                    res,
                    'تم إرسال مقترح إعادة التصنيف بانتظار تأكيد مقدم الخدمة.',
                    'Reclassification proposed — awaiting provider confirmation.'
                  );
                  return res.ok;
                }
                if (!firebaseUser.emailVerified || !isCloudAdmin) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'إرسال مقترحات إعادة التصنيف مقتصر على مسؤولي المنصة المعتمدين.'
                      : 'Initiating reclassification requires an authorized platform administrator.',
                  });
                  return false;
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                try {
                  const srv = await initiateReclassificationViaServer(payload);
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setCloudProfileRefreshNonce((n) => n + 1);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? 'تم إرسال مقترح إعادة التصنيف على الخادم بنجاح.'
                        : 'Reclassification proposal sent on the server.',
                    });
                    return true;
                  }
                  setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء إرسال مقترح إعادة التصنيف.'
                        : 'Unable to reach the server while proposing reclassification.',
                    });
                  }
                  return false;
                }
              }}
              onGrantPromo={async (payload) => {
                if (!firebaseUser) {
                  const res = adminGrantPromotionCredit(state, payload);
                  applyResult(
                    res,
                    `تم منح ${res.ok ? res.data.grantedCount : 1} هدية مطابقة مجانية مؤقتة وإخطار المستخدم.`,
                    `Granted ${res.ok ? res.data.grantedCount : 1} temporary free-match gift credit(s) and notified recipient.`
                  );
                  return;
                }
                if (!firebaseUser.emailVerified || !isCloudAdmin) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'منح هدايا المطابقة المجانية مقتصر على مسؤولي المنصة المعتمدين.'
                      : 'Granting temporary free-match credits requires an authorized platform administrator.',
                  });
                  return;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                const reqUser = firebaseUser;
                await executeCloudSinglePromoGrant({
                  payload,
                  locale,
                  sessionRefs,
                  reqSessionGen,
                  reqUid,
                  grantFn: grantAdminPromotion,
                  onSuccess: (srv) => {
                    const ownedCredits = srv.promotions.filter((p) => p.targetUserId === reqUid);
                    if (ownedCredits.length > 0) {
                      setState((prev) => {
                        const existingIds = new Set(prev.promotionCredits.map((c) => c.id));
                        const additions: PromotionCredit[] = ownedCredits
                          .filter((p) => !existingIds.has(p.id))
                          .map((p) => ({
                            id: p.id,
                            userId: p.targetUserId,
                            titleAr: p.titleAr,
                            titleEn: p.titleEn,
                            note: p.note,
                            grantGroupId: p.grantGroupId,
                            targetRole: p.targetRole,
                            discountType: 'FREE_MATCH',
                            status: p.status,
                            validFrom: p.validFrom,
                            expiresAt: p.validTo,
                            usedAt: p.usedAt,
                            matchId: p.usedOnMatchId,
                            createdAt: p.createdAt,
                          }));
                        if (additions.length === 0) return prev;
                        return {
                          ...prev,
                          promotionCredits: [...additions, ...prev.promotionCredits],
                        };
                      });
                    }
                    setCloudProfileRefreshNonce((n) => n + 1);
                    void syncCloudAccountFromServer(reqUser, reqSessionGen);
                    setToast({
                      kind: 'success',
                      text: srv.duplicate
                        ? isAr
                          ? 'تم تأكيد منحة الهدايا المجانية مسبقاً عبر مفتاح عدم التكرار.'
                          : 'Free-match gift grant was already recorded (idempotent replay).'
                        : isAr
                        ? `تم منح ${srv.grantedCount} رصيد هدية مطابقة مجانية مؤقتة على الخادم بنجاح.`
                        : `Granted ${srv.grantedCount} temporary free-match gift credit(s) on the server.`,
                    });
                  },
                  onError: (message) => {
                    setToast({
                      kind: 'error',
                      text: message,
                    });
                  },
                });
              }}
              onToggleReviewVisibility={async (reviewId, hide, note) => {
                if (!firebaseUser) {
                  const res = adminToggleReviewVisibility(state, { reviewId, hide, note });
                  applyResult(
                    res,
                    hide ? 'تم إخفاء التقييم.' : 'تمت استعادة التقييم.',
                    hide ? 'Review hidden.' : 'Review restored.'
                  );
                  return res.ok;
                }
                if (!firebaseUser.emailVerified || !isCloudAdmin) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'إدارة التقييمات مقتصرة على مسؤولي المنصة المعتمدين.'
                      : 'Moderating reviews requires an authorized platform administrator.',
                  });
                  return false;
                }
                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                try {
                  const srv = await toggleReviewVisibilityViaServer({
                    reviewId,
                    hide,
                    moderationNote: note,
                  });
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setCloudProfileRefreshNonce((n) => n + 1);
                    setToast({
                      kind: 'success',
                      text: hide
                        ? isAr
                          ? 'تم إخفاء التقييم على الخادم.'
                          : 'Review hidden on the server.'
                        : isAr
                        ? 'تمت استعادة التقييم على الخادم.'
                        : 'Review restored on the server.',
                    });
                    return true;
                  }
                  setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء تحديث حالة التقييم.'
                        : 'Unable to reach the server while updating review visibility.',
                    });
                  }
                  return false;
                }
              }}
              onRunMaintenance={async () => {
                const runLocalMaintenance = (): boolean => {
                  const res = runFinancialMaintenance(state);
                  if (res.ok) {
                    applyResult(
                      res,
                      `اكتملت الصيانة المالية: إنهاء ${res.data.expiredJobsCount} طلبات، فك ${res.data.releasedReservationsCount} حجوزات، وإنهاء ${res.data.expiredCreditsCount} أرصدة منتهية.`,
                      `Maintenance completed: ${res.data.expiredJobsCount} jobs expired, ${res.data.releasedReservationsCount} holds released, ${res.data.expiredCreditsCount} credits expired.`
                    );
                    return true;
                  }
                  applyResult(res, '', '');
                  return false;
                };

                if (!firebaseUser) {
                  return runLocalMaintenance();
                }
                if (!firebaseUser.emailVerified || !isCloudAdmin) {
                  setToast({
                    kind: 'error',
                    text: isAr
                      ? 'تشغيل الصيانة المالية مقتصر على مسؤولي المنصة المعتمدين.'
                      : 'Running financial maintenance requires an authorized platform administrator.',
                  });
                  return false;
                }

                const reqSessionGen = authSessionGenRef.current;
                const reqUid = firebaseUser.uid;
                try {
                  const srv = await runMaintenanceViaServer();
                  if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                  if (srv.ok) {
                    setState((prev) => {
                      const localRes = runFinancialMaintenance(prev);
                      return localRes.ok ? localRes.state : prev;
                    });
                    setCloudProfileRefreshNonce((n) => n + 1);
                    setToast({
                      kind: 'success',
                      text: isAr
                        ? `اكتملت الصيانة المالية على الخادم: إنهاء ${srv.expiredJobsCount} طلبات وفك ${srv.releasedReservationsCount} حجوزات.`
                        : `Server maintenance completed: ${srv.expiredJobsCount} jobs expired, ${srv.releasedReservationsCount} holds released.`,
                    });
                    return true;
                  }
                  if (
                    canFallbackToDemoMutation({
                      isAuthenticatedCloudUser: Boolean(firebaseUser),
                      persistenceUnavailable: srv.persistenceUnavailable,
                    })
                  ) {
                    return runLocalMaintenance();
                  }
                  setToast({
                    kind: 'error',
                    text: isAr ? srv.messageAr : srv.messageEn,
                  });
                  return false;
                } catch {
                  if (isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) {
                    setToast({
                      kind: 'error',
                      text: isAr
                        ? 'تعذر الاتصال بالخادم أثناء تشغيل الصيانة المالية.'
                        : 'Unable to reach the server while running financial maintenance.',
                    });
                  }
                  return false;
                }
              }}
              onDemoReplyComplaint={(payload) => {
                const res = replyComplaintInState(state, {
                  complaintId: payload.complaintId,
                  adminUid: activeAdminActor.uid,
                  adminName: activeAdminActor.displayName,
                  reply: payload.reply,
                  status: payload.status,
                });
                if (!res.ok) {
                  const errorMessage = isAr ? res.messageAr : res.messageEn;
                  setToast({ kind: 'error', text: errorMessage });
                  return { ok: false, errorMessage };
                }
                setState(res.state);
                setToast({
                  kind: 'success',
                  text: isAr
                    ? 'تم حفظ رد الإدارة وتسليم رسالة رسمية للمستخدم.'
                    : 'Admin reply saved and Admin Message delivered.',
                });
                return { ok: true };
              }}
            />
          )}
            </>
          )}
          </>
          )}
          </Suspense>
        </main>
      </div>

      {/* Match Chat & Post-Match Review Drawer */}
      <Suspense fallback={null}>
        {openMatch && isRoleAuthorizationReady && (displayRole === 'CUSTOMER' || displayRole === 'PROVIDER') && (
          <MatchChatModal
            state={workspaceState}
            match={openMatch}
            viewerRole={displayRole}
            viewerId={displayRole === 'CUSTOMER' ? activeCustomer.id : activeProvider.id}
            viewerAccountStatus={
              displayRole === 'CUSTOMER'
                ? activeCustomer.accountStatus
                : activeProvider.accountStatus
            }
            locale={locale}
            nowMs={nowMs}
            onClose={() => setOpenMatchId(null)}
            onSendMessage={async (matchId, body) => {
              const runLocalSend = (): boolean => {
                const res = sendMatchChatMessage(state, {
                  matchId,
                  senderId: displayRole === 'CUSTOMER' ? activeCustomer.id : activeProvider.id,
                  body,
                });
                const ok = applyResult(res, 'تم إرسال الرسالة.', 'Message sent.') !== null;
                return ok;
              };

              if (!firebaseUser) {
                return runLocalSend();
              }
              if (!firebaseUser.emailVerified) {
                setToast({
                  kind: 'error',
                  text: isAr
                    ? 'يجب توثيق البريد الإلكتروني لإرسال الرسائل.'
                    : 'Please verify your email address before sending messages.',
                });
                return false;
              }

              const reqSessionGen = authSessionGenRef.current;
              const reqUid = firebaseUser.uid;
              const srv = await sendMatchMessageViaServer(matchId, body);
              if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
              if (srv.ok) {
                setState((prev) => {
                  const exists = prev.chatMessages.some((m) => m.id === srv.message.id);
                  const nextMessages = exists
                    ? prev.chatMessages
                    : [...prev.chatMessages, srv.message].sort((a, b) =>
                        a.createdAt.localeCompare(b.createdAt)
                      );
                  const nextMatches = srv.communicationExpiresAt
                    ? prev.matches.map((m) =>
                        m.id === matchId
                          ? { ...m, communicationWindowUntil: srv.communicationExpiresAt! }
                          : m
                      )
                    : prev.matches;
                  return {
                    ...prev,
                    matches: nextMatches,
                    chatMessages: nextMessages,
                  };
                });
                setToast({
                  kind: 'success',
                  text: isAr ? 'تم إرسال الرسالة.' : 'Message sent.',
                });
                return true;
              }
              if (
                canFallbackToDemoMutation({
                  isAuthenticatedCloudUser: Boolean(firebaseUser),
                  persistenceUnavailable: srv.persistenceUnavailable,
                })
              ) {
                return runLocalSend();
              }
              setToast({
                kind: 'error',
                text: isAr ? srv.messageAr : srv.messageEn,
              });
              return false;
            }}
            onSubmitReview={
              displayRole === 'CUSTOMER'
                ? async (matchId, rating, comment) => {
                    if (!firebaseUser) {
                      const res = submitMatchReview(state, {
                        matchId,
                        customerId: activeCustomer.id,
                        rating,
                        comment,
                      });
                      return applyResult(res, 'تم إرسال التقييم بنجاح.', 'Review submitted.') !== null;
                    }
                    if (!firebaseUser.emailVerified) {
                      setToast({
                        kind: 'error',
                        text: isAr
                          ? 'يجب توثيق البريد الإلكتروني لإرسال التقييم.'
                          : 'Please verify your email address before submitting a review.',
                      });
                      return false;
                    }
                    const reqSessionGen = authSessionGenRef.current;
                    const reqUid = firebaseUser.uid;
                    const srv = await submitMatchReviewViaServer({ matchId, rating, comment });
                    if (!isSessionActiveFor(sessionRefs, reqSessionGen, reqUid)) return false;
                    if (srv.ok) {
                      setState((prev) => {
                        if (prev.reviews.some((r) => r.matchId === srv.review.matchId)) {
                          return prev;
                        }
                        return {
                          ...prev,
                          reviews: [
                            {
                              id: srv.review.id,
                              matchId: srv.review.matchId,
                              jobId: srv.review.jobId,
                              customerId: srv.review.customerId,
                              providerId: srv.review.providerId,
                              rating: srv.review.rating,
                              comment: srv.review.comment,
                              isHidden: srv.review.isHidden,
                              moderationNote: null,
                              createdAt: srv.review.createdAt,
                            },
                            ...prev.reviews,
                          ],
                        };
                      });
                      void syncCloudAccountFromServer(firebaseUser, reqSessionGen);
                      setToast({
                        kind: 'success',
                        text: isAr
                          ? 'تم حفظ التقييم على الخادم بنجاح.'
                          : 'Review submitted on the server.',
                      });
                      return true;
                    }
                    setToast({ kind: 'error', text: isAr ? srv.messageAr : srv.messageEn });
                    return false;
                  }
                : undefined
            }
          />
        )}

        {/* Notifications Drawer */}
        {showNotifications && (
          <NotificationsPanel
            notifications={actorNotifications}
            adminMessages={activeAdminMessages}
            locale={locale}
            onClose={() => setShowNotifications(false)}
            onMarkAllRead={handleMarkNotificationsRead}
            onMarkAdminMessageRead={(id) => void handleMarkAdminMessageRead(id)}
            onMarkAllAdminMessagesRead={() => void handleMarkAllAdminMessagesRead()}
            onOpenSupport={handleOpenSupportFromNotifications}
          />
        )}
      </Suspense>

      {/* Reset Demo Data Confirmation */}
      <ConfirmDialog
        open={showResetConfirm}
        locale={locale}
        tone="danger"
        title={isAr ? 'إعادة ضبط البيانات التجريبية' : 'Reset Demo Data'}
        description={
          isAr
            ? 'سيتم مسح جميع التعديلات والطلبات والمحافظ والأرصدة المنصية المحلية والعودة للبيانات الافتراضية.'
            : 'All local jobs, wallet transactions, platform credits, and admin changes will be cleared back to default seed data.'
        }
        confirmLabel={isAr ? 'نعم، إعادة الضبط' : 'Yes, Reset Data'}
        onCancel={() => setShowResetConfirm(false)}
        onConfirm={handleResetDemo}
      />
    </div>
  );
}
