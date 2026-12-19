import { createInitialMarketplaceState } from '../domain/seed.ts';
import type {
  AdminRole,
  CustomerProfile,
  Locale,
  MarketplaceState,
  ProviderProfile,
} from '../domain/types.ts';

export const DEMO_STATE_STORAGE_KEY = 'sanayee_marketplace_state_v1';
export const LOCALE_PREFERENCE_STORAGE_KEY = 'sanayee_locale_pref_v1';

/**
 * Built-in synthetic Demo personas seeded by `createInitialMarketplaceState()`.
 * These must NEVER appear in real-user lists or child workspaces while an
 * authenticated cloud user is active.
 */
export const SYNTHETIC_DEMO_CUSTOMER_IDS: ReadonlySet<string> = new Set([
  'cust_nour',
  'cust_salma',
]);

export const SYNTHETIC_DEMO_PROVIDER_IDS: ReadonlySet<string> = new Set([
  'prov_hassan',
  'prov_karim',
  'prov_tarek',
]);

export const SYNTHETIC_DEMO_ADMIN_IDS: ReadonlySet<string> = new Set(['admin_ops']);

export const SYNTHETIC_DEMO_ACCOUNT_IDS: ReadonlySet<string> = new Set([
  ...SYNTHETIC_DEMO_CUSTOMER_IDS,
  ...SYNTHETIC_DEMO_PROVIDER_IDS,
  ...SYNTHETIC_DEMO_ADMIN_IDS,
]);

export function isSyntheticDemoAccountId(id: string | null | undefined): boolean {
  if (!id) return false;
  return SYNTHETIC_DEMO_ACCOUNT_IDS.has(id);
}

export const AUTHORIZED_ADMIN_ROLES: ReadonlySet<AdminRole> = new Set<AdminRole>([
  'SUPER_ADMIN',
  'ADMIN',
  'PROFILE_REVIEW_ADMIN',
]);

/**
 * Fail-closed UI gate for the Platform Management (Admin Console) section.
 * Grants visibility ONLY to an authenticated, email-verified user holding an
 * active RBAC admin role resolved authoritatively from Firestore / server state.
 * Always denies Guests, Customers, Providers, unverified users, and revoked admins.
 */
export function canAccessAdminConsole(params: {
  isAuthenticated: boolean;
  emailVerified: boolean;
  adminRole: AdminRole | null | undefined;
}): boolean {
  if (!params.isAuthenticated || !params.emailVerified) {
    return false;
  }
  if (!params.adminRole) {
    return false;
  }
  return AUTHORIZED_ADMIN_ROLES.has(params.adminRole);
}

/**
 * P1-01 Guard:
 * Authenticated Firebase users must NEVER fall back to local/Demo mutations on any
 * server/network/persistence failure. Local fallback is only permitted when explicitly
 * operating in unauthenticated Demo mode and the backend indicates local preview mode.
 */
export function canFallbackToDemoMutation(params: {
  isAuthenticatedCloudUser: boolean;
  persistenceUnavailable: boolean;
}): boolean {
  if (params.isAuthenticatedCloudUser) {
    return false;
  }
  return Boolean(params.persistenceUnavailable);
}

/**
 * P1-01B Guard:
 * Refuses local-only mutations that have no implemented backend cloud persistence path
 * whenever an authenticated cloud user is active. Preserves unauthenticated Demo mode.
 */
export function guardCloudOnlyLocalMutation(params: {
  isAuthenticatedCloudUser: boolean;
  locale: Locale;
  actionLabelAr: string;
  actionLabelEn: string;
  hintAr?: string;
  hintEn?: string;
}): { allowed: true } | { allowed: false; message: string } {
  if (!params.isAuthenticatedCloudUser) {
    return { allowed: true };
  }
  const message =
    params.locale === 'ar'
      ? `عملية "${params.actionLabelAr}" غير متاحة للحسابات السحابية المسجلة حالياً لعدم توفر حفظ سحابي معتمد لها.${params.hintAr ? ` ${params.hintAr}` : ''}`
      : `"${params.actionLabelEn}" is currently unavailable for authenticated cloud accounts because server persistence is not yet enabled for this action.${params.hintEn ? ` ${params.hintEn}` : ''}`;
  return { allowed: false, message };
}

/**
 * P1-02 & P1-01A Clean Authenticated Baseline State:
 * Preserves ONLY static catalog & commercial configuration (settings, regions, categories,
 * feeConfigs) while starting every user, operational, financial, chat, and review table
 * completely empty so stale local Demo state and synthetic Demo personas can NEVER leak
 * into an authenticated cloud session.
 */
export function createCleanAuthenticatedMarketplaceState(
  nowIso: string = new Date().toISOString()
): MarketplaceState {
  const seed = createInitialMarketplaceState(nowIso);
  return {
    settings: { ...seed.settings },
    walkingDeliverySettings: {
      ...seed.walkingDeliverySettings,
      quickFeeOptions: [...seed.walkingDeliverySettings.quickFeeOptions],
    },
    regions: seed.regions.map((r) => ({ ...r, center: { ...r.center } })),
    categories: seed.categories.map((c) => ({ ...c })),
    feeConfigs: seed.feeConfigs.map((f) => ({ ...f })),
    customers: [],
    providers: [],
    providerServices: [],
    admin: {
      id: '',
      role: 'ADMIN',
      adminRole: 'PROFILE_REVIEW_ADMIN',
      fullNameAr: '',
      fullNameEn: '',
      email: '',
      titleAr: '',
      titleEn: '',
    },
    ledgers: [],
    reservations: [],
    promotionCredits: [],
    jobs: [],
    matches: [],
    chatMessages: [],
    reviews: [],
    kycTasks: [],
    categoryRequests: [],
    reclassificationRequests: [],
    notifications: [],
    auditLogs: [],
    adminRoleAssignments: [],
    adminRoleHistory: [],
    profileReviews: [],
    profileReviewNotes: [],
    adminMessages: [],
    complaints: [],
  };
}

/**
 * P1-01A Defense-in-Depth Workspace State Sanitizer:
 * Strips all synthetic Demo personas (`cust_nour`, `cust_salma`, `prov_hassan`,
 * `prov_karim`, `prov_tarek`, `admin_ops`) and any seeded operational records bound to
 * them before passing `MarketplaceState` to any child workspace (`AdminWorkspace`,
 * `CustomerWorkspace`, `ProviderWorkspace`, `AdminRolesPanel`, `MatchChatModal`, or
 * spatial provider indexes) while an authenticated cloud user is active.
 */
export function sanitizeMarketplaceStateForAuthenticatedUser(
  state: MarketplaceState,
  authenticatedUid: string | null | undefined
): MarketplaceState {
  if (!authenticatedUid) {
    return state;
  }

  const isDemoId = (id: string | null | undefined) => isSyntheticDemoAccountId(id);

  const customers = state.customers.filter((c) => !isDemoId(c.id));
  const providers = state.providers.filter((p) => !isDemoId(p.id));
  const providerServices = state.providerServices.filter((s) => !isDemoId(s.providerId));
  const ledgers = state.ledgers.filter((l) => !isDemoId(l.userId));
  const reservations = state.reservations.filter((r) => !isDemoId(r.customerId));
  const promotionCredits = state.promotionCredits.filter((c) => !isDemoId(c.userId));
  const jobs = state.jobs.filter((j) => !isDemoId(j.customerId));
  const matches = state.matches.filter(
    (m) => !isDemoId(m.customerId) && !isDemoId(m.providerId)
  );
  const validMatchIds = new Set(matches.map((m) => m.id));
  const chatMessages = state.chatMessages.filter(
    (msg) => !isDemoId(msg.senderId) && (validMatchIds.size === 0 ? !msg.id.startsWith('msg_seed_') : validMatchIds.has(msg.matchId))
  );
  const reviews = state.reviews.filter(
    (r) => !isDemoId(r.customerId) && !isDemoId(r.providerId)
  );
  const kycTasks = state.kycTasks.filter((t) => !isDemoId(t.providerId));
  const categoryRequests = state.categoryRequests.filter((r) => !isDemoId(r.providerId));
  const reclassificationRequests = state.reclassificationRequests.filter(
    (r) => !isDemoId(r.providerId)
  );
  const notifications = state.notifications.filter((n) => !isDemoId(n.userId));
  const auditLogs = state.auditLogs.filter(
    (a) => !isDemoId(a.actorId) && !isDemoId(a.targetId)
  );
  const adminRoleAssignments = (state.adminRoleAssignments ?? []).filter(
    (a) => !isDemoId(a.userId) && !isDemoId(a.assignedById)
  );
  const adminRoleHistory = (state.adminRoleHistory ?? []).filter(
    (h) => !isDemoId(h.targetUserId) && !isDemoId(h.actorId)
  );
  const profileReviews = (state.profileReviews ?? []).filter(
    (r) => !isDemoId(r.profileId) && !isDemoId(r.profileOwnerId) && !isDemoId(r.reviewerId)
  );
  const profileReviewNotes = (state.profileReviewNotes ?? []).filter(
    (n) => !isDemoId(n.profileId) && !isDemoId(n.profileOwnerId) && !isDemoId(n.reviewerId)
  );
  const adminMessages = (state.adminMessages ?? []).filter((m) => !isDemoId(m.recipientUid));
  const complaints = (state.complaints ?? []).filter((c) => !isDemoId(c.uid));

  const admin = isDemoId(state.admin?.id)
    ? {
        id: '',
        role: 'ADMIN' as const,
        adminRole: 'PROFILE_REVIEW_ADMIN' as const,
        fullNameAr: '',
        fullNameEn: '',
        email: '',
        titleAr: '',
        titleEn: '',
      }
    : state.admin;

  return {
    ...state,
    admin,
    customers,
    providers,
    providerServices,
    ledgers,
    reservations,
    promotionCredits,
    jobs,
    matches,
    chatMessages,
    reviews,
    kycTasks,
    categoryRequests,
    reclassificationRequests,
    notifications,
    auditLogs,
    adminRoleAssignments,
    adminRoleHistory,
    profileReviews,
    profileReviewNotes,
    adminMessages,
    complaints,
  };
}

/**
 * P1-01 Guard:
 * Filters customer lists so synthetic Demo accounts (`cust_nour`, `cust_salma`) are
 * never exposed when an authenticated cloud account is active.
 */
export function filterVisibleCustomers(
  customers: readonly CustomerProfile[],
  options: { authenticatedUid: string | null; demoModeExplicit?: boolean }
): CustomerProfile[] {
  if (!options.authenticatedUid && options.demoModeExplicit !== false) {
    return [...customers];
  }
  return customers.filter((c) => !isSyntheticDemoAccountId(c.id));
}

/**
 * P1-01 Guard:
 * Filters provider lists so synthetic Demo accounts (`prov_hassan`, `prov_karim`, `prov_tarek`)
 * are never exposed when an authenticated cloud account is active.
 */
export function filterVisibleProviders(
  providers: readonly ProviderProfile[],
  options: { authenticatedUid: string | null; demoModeExplicit?: boolean }
): ProviderProfile[] {
  if (!options.authenticatedUid && options.demoModeExplicit !== false) {
    return [...providers];
  }
  return providers.filter((p) => !isSyntheticDemoAccountId(p.id));
}

export interface AdminIdentityCandidate {
  uid: string;
  email: string;
  fullNameAr: string;
  fullNameEn: string;
  adminRole: AdminRole;
}

/**
 * P1-01 Guard:
 * Filters admin identity candidates so synthetic Demo admin (`admin_ops`) and seeded demo
 * review admins are never exposed when an authenticated cloud account is active.
 */
export function filterVisibleAdminCandidates(
  candidates: readonly AdminIdentityCandidate[],
  options: { authenticatedUid: string | null; demoModeExplicit?: boolean }
): AdminIdentityCandidate[] {
  if (!options.authenticatedUid && options.demoModeExplicit !== false) {
    return [...candidates];
  }
  return candidates.filter((c) => !isSyntheticDemoAccountId(c.uid));
}

/**
 * Creates a clean, minimal customer placeholder bound strictly to the signed-in user's UID
 * so CustomerWorkspace never falls back to `cust_nour` before cloud hydration finishes.
 */
export function createAuthenticatedCustomerStub(user: {
  uid: string;
  email: string;
  displayName: string;
}): CustomerProfile {
  const cleanName = user.displayName.trim() || user.email.split('@')[0] || 'حسابي المسجل';
  return {
    id: user.uid,
    role: 'CUSTOMER',
    fullNameAr: cleanName,
    fullNameEn: cleanName,
    phone: '',
    email: user.email,
    regionId: 'reg_maadi',
    accountStatus: 'ACTIVE',
    suspensionReasonVisible: null,
    suspensionNoteInternal: null,
    profileReviewStatus: 'APPROVED',
    profileReviewReason: null,
    profileReviewRound: 1,
    reviewVersion: 1,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Creates a clean, unactivated provider placeholder bound strictly to the signed-in user's UID
 * so the Provider workspace onboarding form renders without falling back to `prov_hassan`.
 */
export function createUnactivatedCloudProviderStub(user: {
  uid: string;
  email: string;
  displayName: string;
}): ProviderProfile {
  const cleanName = user.displayName.trim() || user.email.split('@')[0] || 'حسابي المسجل';
  const nowIso = new Date().toISOString();
  return {
    id: user.uid,
    role: 'PROVIDER',
    fullNameAr: cleanName,
    fullNameEn: cleanName,
    phone: '',
    email: user.email,
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: [],
    workRegionIds: ['reg_maadi'],
    baseLocation: { lat: 29.9602, lng: 31.2569 },
    geohash5: 'stq4s',
    geohash6: 'stq4su',
    baseLocationAddress: '',
    customMatchRadiusMeters: 3000,
    isAvailable: false,
    kycStatus: 'PENDING_REVIEW',
    accountStatus: 'ACTIVE',
    suspensionReasonVisible: null,
    suspensionNoteInternal: null,
    kycRejectionReason: null,
    kycDelayReason: null,
    nationalIdFrontUrl: '',
    nationalIdBackUrl: '',
    storefrontPhotoUrl: null,
    reviewRound: 1,
    reviewVersion: 1,
    ratingAverage: 0,
    ratingCount: 0,
    completedMatchesCount: 0,
    createdAt: nowIso,
  };
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function loadSavedLocalePreference(storage: StorageLike | null | undefined): Locale {
  if (!storage) return 'ar';
  try {
    const raw = storage.getItem(LOCALE_PREFERENCE_STORAGE_KEY);
    if (raw === 'en' || raw === 'ar') return raw;
  } catch {
    // Ignore storage read errors
  }
  return 'ar';
}

export function saveLocalePreference(
  storage: StorageLike | null | undefined,
  locale: Locale
): void {
  if (!storage) return;
  try {
    storage.setItem(LOCALE_PREFERENCE_STORAGE_KEY, locale);
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * P1-02 Guard:
 * Persists Demo marketplace state to `localStorage` ONLY when no authenticated cloud user
 * is active. When a cloud user is signed in, removes any stale `DEMO_STATE_STORAGE_KEY`
 * entry and refuses to write cloud-derived sensitive records (phones, chats, ledgers, KYC).
 */
export function persistDemoStateIfAllowed(
  storage: StorageLike | null | undefined,
  state: MarketplaceState,
  options: { isAuthenticatedCloudUser: boolean }
): boolean {
  if (!storage) return false;
  if (options.isAuthenticatedCloudUser) {
    try {
      storage.removeItem(DEMO_STATE_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
    return false;
  }
  try {
    storage.setItem(DEMO_STATE_STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

export function clearDemoStateStorage(storage: StorageLike | null | undefined): void {
  if (!storage) return;
  try {
    storage.removeItem(DEMO_STATE_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

/**
 * P1-03 Session Generation & Sync Sequence Guard:
 * Separates two distinct lifecycles:
 * 1. `sessionGen` — increments ONLY when the authenticated user changes (sign-in of a new
 *    UID, account switch A -> B, or sign-out). Never incremented by nested calls belonging
 *    to the same active session, so parallel sign-in admin checks & profile sync do NOT
 *    cancel one another.
 * 2. `syncSeq` — increments on each cloud hydration or profile write within a session so
 *    an older `/api/me/state` fetch cannot overwrite a newer mutation, AND increments on
 *    sign-out to invalidate every in-flight sync.
 */
export interface SessionGuardState {
  authSessionGenRef: { current: number };
  cloudSyncSeqRef: { current: number };
  activeAuthUidRef: { current: string | null };
}

export function beginAuthenticatedSession(
  refs: SessionGuardState,
  uid: string
): { sessionGen: number; isNewSession: boolean } {
  if (refs.activeAuthUidRef.current === uid) {
    return { sessionGen: refs.authSessionGenRef.current, isNewSession: false };
  }
  const sessionGen = ++refs.authSessionGenRef.current;
  refs.cloudSyncSeqRef.current += 1;
  refs.activeAuthUidRef.current = uid;
  return { sessionGen, isNewSession: true };
}

export function isSessionActiveFor(
  refs: SessionGuardState,
  capturedSessionGen: number,
  expectedUid?: string | null
): boolean {
  if (capturedSessionGen !== refs.authSessionGenRef.current) {
    return false;
  }
  if (expectedUid !== undefined && refs.activeAuthUidRef.current !== expectedUid) {
    return false;
  }
  return true;
}

export interface SignOutCleanupDeps {
  authSessionGenRef?: { current: number };
  activeAuthUidRef?: { current: string | null };
  cloudSyncSeqRef: { current: number };
  listenerManager: { cleanupAll: () => void };
  storage: StorageLike | null | undefined;
  setState: (next: MarketplaceState) => void;
  setOpenMatchId: (next: string | null) => void;
  setCloudAccount: (next: null) => void;
  setIsCloudAdmin: (next: boolean) => void;
  setCloudAdminRole: (next: null) => void;
  setActiveCustomerId: (next: string) => void;
  setActiveProviderId: (next: string) => void;
  setActiveAdminActorId: (next: string) => void;
  setFirebaseUser?: (next: null) => void;
  setShowNotifications?: (next: boolean) => void;
  setActiveRole?: (next: 'CUSTOMER') => void;
  createCleanState?: () => MarketplaceState;
}

/**
 * P1-03 Unified Sign-Out Cleanup:
 * Single authoritative cleanup path called by BOTH `handleSignOut` and the unauthenticated
 * `else` branch of `subscribeToAuth`.
 *
 * Guarantees:
 * 1. Increments `authSessionGenRef.current` (if provided) and `cloudSyncSeqRef.current`,
 *    and clears `activeAuthUidRef.current = null` to invalidate every in-flight async
 *    callback from the ending session.
 * 2. Calls `listenerManager.cleanupAll()` immediately to detach all live Firestore listeners.
 * 3. Removes `DEMO_STATE_STORAGE_KEY` from `localStorage` (while keeping locale preferences intact).
 * 4. Resets all cloud-derived application state to a clean initial state.
 * 5. Closes any active conversation (`openMatchId = null`).
 *
 * Returns the newly incremented `cloudSyncSeqRef.current` sequence number.
 */
export function executeUnifiedSignOutCleanup(deps: SignOutCleanupDeps): number {
  if (deps.authSessionGenRef) {
    deps.authSessionGenRef.current += 1;
  }
  if (deps.activeAuthUidRef) {
    deps.activeAuthUidRef.current = null;
  }
  const nextSeq = ++deps.cloudSyncSeqRef.current;
  deps.listenerManager.cleanupAll();
  clearDemoStateStorage(deps.storage);

  const cleanState = deps.createCleanState
    ? deps.createCleanState()
    : createInitialMarketplaceState();

  deps.setFirebaseUser?.(null);
  deps.setCloudAccount(null);
  deps.setIsCloudAdmin(false);
  deps.setCloudAdminRole(null);
  deps.setOpenMatchId(null);
  deps.setShowNotifications?.(false);
  deps.setState(cleanState);
  deps.setActiveCustomerId('cust_nour');
  deps.setActiveProviderId('prov_hassan');
  deps.setActiveAdminActorId('admin_ops');
  deps.setActiveRole?.('CUSTOMER');

  return nextSeq;
}
