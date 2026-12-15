import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEMO_STATE_STORAGE_KEY,
  LOCALE_PREFERENCE_STORAGE_KEY,
  SYNTHETIC_DEMO_ACCOUNT_IDS,
  beginAuthenticatedSession,
  canFallbackToDemoMutation,
  createAuthenticatedCustomerStub,
  createCleanAuthenticatedMarketplaceState,
  createUnactivatedCloudProviderStub,
  executeUnifiedSignOutCleanup,
  filterVisibleAdminCandidates,
  filterVisibleCustomers,
  filterVisibleProviders,
  guardCloudOnlyLocalMutation,
  isSessionActiveFor,
  isSyntheticDemoAccountId,
  loadSavedLocalePreference,
  persistDemoStateIfAllowed,
  sanitizeMarketplaceStateForAuthenticatedUser,
  saveLocalePreference,
  type AdminIdentityCandidate,
  type SessionGuardState,
  type StorageLike,
} from './clientSessionGuard.ts';
import {
  mergeCloudAccountStateIntoMarketplace,
  upsertSignedInUserInState,
} from './cloudStateSync.ts';
import {
  acceptJobViaServer,
  cancelJobViaServer,
  fetchMatchMessagesFromServer,
  fetchMyJobsFromServer,
  fetchOpenJobsFromServer,
  publishJobViaServer,
  sendMatchMessageViaServer,
} from './jobsClient.ts';
import {
  decideProfileReviewViaServer,
  executeCloudSinglePromoGrant,
  fetchFounderOwnershipFromServer,
  grantAdminPromotion,
  listProfilesForReviewViaServer,
  updatePlatformSettingsViaServer,
} from './adminClient.ts';
import { ScopedListenerManager } from './realtimeStore.ts';
import { createInitialMarketplaceState } from '../domain/seed.ts';
import type { MarketplaceState } from '../domain/types.ts';

function createMemoryStorage(): StorageLike & { dump: () => Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

async function withMockedFetch<T>(
  mockFn: typeof globalThis.fetch,
  run: () => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFn;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// =============================================================================
// P1-01: Eliminate Silent Client Fallback and False Success
// =============================================================================

test('P1-01: jobsClient network failures return persistenceUnavailable: false (matching accountClient)', async () => {
  const failingFetch: typeof globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };

  await withMockedFetch(failingFetch, async () => {
    const results = await Promise.all([
      publishJobViaServer({
        craftId: 'cat_plumbing',
        activityType: 'SERVICES',
        regionId: 'reg_maadi',
        title: 'Leak repair',
        description: 'Under sink leak needs repair',
        idempotencyKey: 'idem_net_fail_1',
      }),
      cancelJobViaServer('job_123'),
      acceptJobViaServer('job_123'),
      fetchMatchMessagesFromServer('match_123'),
      sendMatchMessageViaServer('match_123', 'Hello'),
      fetchMyJobsFromServer(10),
      fetchOpenJobsFromServer({ regionId: 'reg_maadi', craftId: 'cat_plumbing' }),
    ]);

    for (const res of results) {
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.httpStatus, 0);
        assert.equal(res.code, 'NETWORK_ERROR');
        assert.equal(res.persistenceUnavailable, false);
        assert.ok(res.messageEn.length > 10);
        assert.ok(res.messageAr.length > 10);
      }
    }
  });
});

test('P1-01: adminClient network failures return persistenceUnavailable: false (matching accountClient)', async () => {
  const failingFetch: typeof globalThis.fetch = async () => {
    throw new TypeError('Network disconnected');
  };

  await withMockedFetch(failingFetch, async () => {
    const results = await Promise.all([
      listProfilesForReviewViaServer({ type: 'ALL', status: 'ALL', pageSize: 20 }),
      decideProfileReviewViaServer({
        profileId: 'user_real_1',
        profileType: 'PROVIDER',
        decisionType: 'APPROVED',
        expectedVersion: 1,
      }),
      updatePlatformSettingsViaServer({ jobOpenWindowMinutes: 30 }),
      fetchFounderOwnershipFromServer(),
    ]);

    for (const res of results) {
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.httpStatus, 0);
        assert.equal(res.code, 'NETWORK_ERROR');
        assert.equal(res.persistenceUnavailable, false);
        assert.ok(res.messageEn.length > 10);
        assert.ok(res.messageAr.length > 10);
      }
    }
  });
});

test('P1-01: jobsClient and adminClient HTTP 500/403/401 server errors return persistenceUnavailable: false', async () => {
  const serverErrorFetch: typeof globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        ok: false,
        code: 'INTERNAL_SERVER_ERROR',
        messageEn: 'Backend database unreachable',
        messageAr: 'تعذر الوصول لقاعدة البيانات',
      }),
      { status: 500, headers: { 'content-type': 'application/json' } }
    );

  await withMockedFetch(serverErrorFetch, async () => {
    const jobRes = await acceptJobViaServer('job_999');
    assert.equal(jobRes.ok, false);
    if (!jobRes.ok) {
      assert.equal(jobRes.httpStatus, 500);
      assert.equal(jobRes.persistenceUnavailable, false);
    }

    const adminRes = await updatePlatformSettingsViaServer({ jobOpenWindowMinutes: 45 });
    assert.equal(adminRes.ok, false);
    if (!adminRes.ok) {
      assert.equal(adminRes.httpStatus, 500);
      assert.equal(adminRes.persistenceUnavailable, false);
    }
  });
});

test('P1-01: canFallbackToDemoMutation strictly blocks fallback for authenticated cloud users', () => {
  // Authenticated cloud user: NEVER fall back to Demo local mutation
  assert.equal(
    canFallbackToDemoMutation({ isAuthenticatedCloudUser: true, persistenceUnavailable: true }),
    false
  );
  assert.equal(
    canFallbackToDemoMutation({ isAuthenticatedCloudUser: true, persistenceUnavailable: false }),
    false
  );

  // Unauthenticated Demo mode: only when backend indicates local preview mode
  assert.equal(
    canFallbackToDemoMutation({ isAuthenticatedCloudUser: false, persistenceUnavailable: true }),
    true
  );
  assert.equal(
    canFallbackToDemoMutation({ isAuthenticatedCloudUser: false, persistenceUnavailable: false }),
    false
  );
});

test('P1-01: synthetic Demo accounts are hidden when an authenticated cloud user is active, and preserved in Demo mode', () => {
  const initial = createInitialMarketplaceState();
  const realCustomer = {
    ...initial.customers[0],
    id: 'uid_real_customer_42',
    fullNameAr: 'عميل حقيقي',
    fullNameEn: 'Real Customer',
  };
  const realProvider = {
    ...initial.providers[0],
    id: 'uid_real_provider_99',
    fullNameAr: 'صنايعي حقيقي',
    fullNameEn: 'Real Provider',
  };

  const mixedCustomers = [...initial.customers, realCustomer];
  const mixedProviders = [...initial.providers, realProvider];
  const mixedAdmins: AdminIdentityCandidate[] = [
    {
      uid: 'admin_ops',
      email: 'ops@sanayee.demo',
      fullNameAr: 'أدمن ديمو',
      fullNameEn: 'Demo Admin',
      adminRole: 'SUPER_ADMIN',
    },
    {
      uid: 'uid_real_founder',
      email: 'founder@sanayee.app',
      fullNameAr: 'المؤسس',
      fullNameEn: 'Founder',
      adminRole: 'SUPER_ADMIN',
    },
  ];

  // Signed-in cloud session: ALL synthetic Demo accounts must be stripped
  const cloudCustomers = filterVisibleCustomers(mixedCustomers, {
    authenticatedUid: 'uid_real_customer_42',
  });
  assert.deepEqual(
    cloudCustomers.map((c) => c.id),
    ['uid_real_customer_42']
  );

  const cloudProviders = filterVisibleProviders(mixedProviders, {
    authenticatedUid: 'uid_real_provider_99',
  });
  assert.deepEqual(
    cloudProviders.map((p) => p.id),
    ['uid_real_provider_99']
  );

  const cloudAdmins = filterVisibleAdminCandidates(mixedAdmins, {
    authenticatedUid: 'uid_real_founder',
  });
  assert.deepEqual(
    cloudAdmins.map((a) => a.uid),
    ['uid_real_founder']
  );

  for (const demoId of ['cust_nour', 'cust_salma', 'prov_hassan', 'prov_karim', 'prov_tarek', 'admin_ops']) {
    assert.equal(isSyntheticDemoAccountId(demoId), true);
    assert.equal(SYNTHETIC_DEMO_ACCOUNT_IDS.has(demoId), true);
  }

  // Unauthenticated Demo mode: synthetic Demo personas remain available
  const demoCustomers = filterVisibleCustomers(initial.customers, { authenticatedUid: null });
  assert.equal(demoCustomers.some((c) => c.id === 'cust_nour'), true);
  const demoProviders = filterVisibleProviders(initial.providers, { authenticatedUid: null });
  assert.equal(demoProviders.some((p) => p.id === 'prov_hassan'), true);

  // Unactivated cloud provider stub is strictly bound to authenticated UID (never prov_hassan)
  const stub = createUnactivatedCloudProviderStub({
    uid: 'uid_new_user_7',
    email: 'newuser@example.com',
    displayName: 'New User',
  });
  assert.equal(stub.id, 'uid_new_user_7');
  assert.equal(isSyntheticDemoAccountId(stub.id), false);
  assert.equal(stub.kycStatus, 'PENDING_REVIEW');
  assert.equal(stub.isAvailable, false);
});

// =============================================================================
// P1-02: Cloud Data Isolation (localStorage)
// =============================================================================

test('P1-02: authenticated cloud session NEVER writes cloud-derived sensitive data to localStorage and clears stale state', () => {
  const storage = createMemoryStorage();
  saveLocalePreference(storage, 'en');

  // Seed a stale demo entry before cloud sign-in
  const demoState = createInitialMarketplaceState();
  assert.equal(
    persistDemoStateIfAllowed(storage, demoState, { isAuthenticatedCloudUser: false }),
    true
  );
  assert.ok(storage.getItem(DEMO_STATE_STORAGE_KEY) !== null);

  // Construct a cloud-hydrated state with sensitive PII (phone, chat, ledger, KYC object path)
  const cloudState: MarketplaceState = {
    ...createInitialMarketplaceState(),
    customers: [
      {
        ...demoState.customers[0],
        id: 'uid_cloud_cust_1',
        phone: '+201099887766',
        verificationDocUrl: 'kyc/uid_cloud_cust_1/verification/doc_secret.jpg',
      },
    ],
    chatMessages: [
      {
        id: 'msg_cloud_secret',
        matchId: 'match_cloud_1',
        senderId: 'uid_cloud_cust_1',
        senderRole: 'CUSTOMER',
        body: 'Confidential apartment entry code 4812',
        createdAt: new Date().toISOString(),
      },
    ],
    ledgers: [
      {
        id: 'led_cloud_1',
        userId: 'uid_cloud_cust_1',
        entryType: 'TOP_UP',
        amountEgp: 500,
        referenceId: 'pay_999',
        idempotencyKey: 'idem_pay_999',
        noteAr: 'شحن محفظة سحابي',
        noteEn: 'Cloud wallet top-up',
        createdAt: new Date().toISOString(),
      },
    ],
  };

  // Attempt to persist while authenticated: MUST refuse and delete stale DEMO_STATE_STORAGE_KEY
  const wrote = persistDemoStateIfAllowed(storage, cloudState, {
    isAuthenticatedCloudUser: true,
  });
  assert.equal(wrote, false);
  assert.equal(storage.getItem(DEMO_STATE_STORAGE_KEY), null);

  // Ensure ZERO sensitive strings exist anywhere in storage
  const serializedAll = JSON.stringify(storage.dump());
  assert.equal(serializedAll.includes('+201099887766'), false);
  assert.equal(serializedAll.includes('Confidential apartment entry code'), false);
  assert.equal(serializedAll.includes('doc_secret.jpg'), false);
  assert.equal(serializedAll.includes('pay_999'), false);

  // Language preference MUST remain intact
  assert.equal(loadSavedLocalePreference(storage), 'en');
  assert.equal(storage.getItem(LOCALE_PREFERENCE_STORAGE_KEY), 'en');
});

test('P1-02: unauthenticated Demo mode preserves localStorage persistence and locale preference', () => {
  const storage = createMemoryStorage();
  saveLocalePreference(storage, 'ar');

  const demoState = createInitialMarketplaceState();
  const wrote = persistDemoStateIfAllowed(storage, demoState, {
    isAuthenticatedCloudUser: false,
  });
  assert.equal(wrote, true);
  assert.ok(storage.getItem(DEMO_STATE_STORAGE_KEY) !== null);
  assert.equal(loadSavedLocalePreference(storage), 'ar');
});

// =============================================================================
// P1-03: Unified Sign-Out Cleanup
// =============================================================================

test('P1-03: executeUnifiedSignOutCleanup increments seq, detaches all listeners, wipes storage, resets state/openMatchId, and blocks stale async writes', () => {
  const storage = createMemoryStorage();
  saveLocalePreference(storage, 'en');
  storage.setItem(DEMO_STATE_STORAGE_KEY, JSON.stringify({ leaked: 'sensitive_phone_+201000000' }));

  const listenerManager = new ScopedListenerManager();
  let unsub1Calls = 0;
  let unsub2Calls = 0;
  listenerManager.acquire(
    'match:match_cloud_1:messages',
    () => () => {
      unsub1Calls += 1;
    },
    () => {}
  );
  listenerManager.acquire(
    'provider:uid_cloud_1:wallet',
    () => () => {
      unsub2Calls += 1;
    },
    () => {}
  );
  assert.equal(listenerManager.activeCount(), 2);

  const cloudSyncSeqRef = { current: 7 };
  const inFlightSeqBeforeSignOut = cloudSyncSeqRef.current;

  let currentState: MarketplaceState = {
    ...createInitialMarketplaceState(),
    customers: [
      {
        ...createInitialMarketplaceState().customers[0],
        id: 'uid_cloud_user_99',
        phone: '+201055554444',
      },
    ],
    chatMessages: [
      {
        id: 'msg_private_1',
        matchId: 'match_cloud_1',
        senderId: 'uid_cloud_user_99',
        senderRole: 'CUSTOMER',
        body: 'Private message from signed-in session',
        createdAt: new Date().toISOString(),
      },
    ],
  };
  let openMatchId: string | null = 'match_cloud_1';
  let cloudAccount: unknown = { uid: 'uid_cloud_user_99', role: 'CUSTOMER' };
  let isCloudAdmin = true;
  let cloudAdminRole: unknown = 'SUPER_ADMIN';
  let firebaseUser: unknown = { uid: 'uid_cloud_user_99' };
  let showNotifications = true;
  let activeCustomerId = 'uid_cloud_user_99';
  let activeProviderId = 'uid_cloud_prov_99';
  let activeAdminActorId = 'uid_cloud_user_99';

  const nextSeq = executeUnifiedSignOutCleanup({
    cloudSyncSeqRef,
    listenerManager,
    storage,
    setState: (s) => {
      currentState = s;
    },
    setOpenMatchId: (id) => {
      openMatchId = id;
    },
    setCloudAccount: (a) => {
      cloudAccount = a;
    },
    setIsCloudAdmin: (v) => {
      isCloudAdmin = v;
    },
    setCloudAdminRole: (r) => {
      cloudAdminRole = r;
    },
    setActiveCustomerId: (id) => {
      activeCustomerId = id;
    },
    setActiveProviderId: (id) => {
      activeProviderId = id;
    },
    setActiveAdminActorId: (id) => {
      activeAdminActorId = id;
    },
    setFirebaseUser: (u) => {
      firebaseUser = u;
    },
    setShowNotifications: (v) => {
      showNotifications = v;
    },
  });

  // 1. Sequence incremented (invalidates in-flight async operations)
  assert.equal(nextSeq, 8);
  assert.equal(cloudSyncSeqRef.current, 8);
  assert.notEqual(inFlightSeqBeforeSignOut, cloudSyncSeqRef.current);

  // 2. All realtime listeners immediately detached
  assert.equal(listenerManager.activeCount(), 0);
  assert.equal(unsub1Calls, 1);
  assert.equal(unsub2Calls, 1);

  // 3. DEMO_STATE_STORAGE_KEY removed, locale preserved
  assert.equal(storage.getItem(DEMO_STATE_STORAGE_KEY), null);
  assert.equal(loadSavedLocalePreference(storage), 'en');

  // 4. All cloud-derived state reset cleanly (no residual PII/messages/accounts)
  assert.equal(openMatchId, null);
  assert.equal(cloudAccount, null);
  assert.equal(isCloudAdmin, false);
  assert.equal(cloudAdminRole, null);
  assert.equal(firebaseUser, null);
  assert.equal(showNotifications, false);
  assert.equal(activeCustomerId, 'cust_nour');
  assert.equal(activeProviderId, 'prov_hassan');
  assert.equal(activeAdminActorId, 'admin_ops');
  assert.equal(
    currentState.customers.some((c) => c.id === 'uid_cloud_user_99'),
    false
  );
  assert.equal(
    currentState.chatMessages.some((m) => m.id === 'msg_private_1'),
    false
  );

  // 5. Simulate stale async callback completing after sign-out: guarded by cloudSyncSeqRef
  const applyStaleCloudHydration = (capturedSeq: number) => {
    if (capturedSeq !== cloudSyncSeqRef.current) {
      return false;
    }
    currentState = {
      ...currentState,
      customers: [
        ...currentState.customers,
        {
          ...createInitialMarketplaceState().customers[0],
          id: 'uid_stale_leaked',
        },
      ],
    };
    return true;
  };
  assert.equal(applyStaleCloudHydration(inFlightSeqBeforeSignOut), false);
  assert.equal(
    currentState.customers.some((c) => c.id === 'uid_stale_leaked'),
    false
  );
});

// =============================================================================
// Static Regression Guards on App.tsx & Admin Panels (P1-01 / P1-02 / P1-03)
// =============================================================================

test('P1-01/02/03 structural guards: App.tsx enforces unified sign-out cleanup, no raw localStorage writes, and no unguarded persistenceUnavailable fallback', () => {
  const appPath = path.resolve(process.cwd(), 'src/App.tsx');
  const appSource = fs.readFileSync(appPath, 'utf8');

  // P1-02: No direct window.localStorage.setItem(STORAGE_KEY, ...) calls left in App.tsx
  assert.equal(
    /localStorage\.setItem\(\s*STORAGE_KEY/.test(appSource),
    false,
    'App.tsx must persist Demo state solely through persistDemoStateIfAllowed'
  );

  // P1-03: Both handleSignOut and subscribeToAuth unauthenticated branch invoke performSignOutCleanup
  const cleanupCalls = appSource.match(/performSignOutCleanup\(/g) ?? [];
  assert.ok(
    cleanupCalls.length >= 2,
    `Expected performSignOutCleanup to be called from both handleSignOut and subscribeToAuth, found ${cleanupCalls.length} calls`
  );
  assert.ok(appSource.includes('executeUnifiedSignOutCleanup'));

  // P1-01: No raw `if (srv.persistenceUnavailable)` bypasses remain in App.tsx
  assert.equal(
    /if\s*\(\s*!?\s*(?:srv|res)\.persistenceUnavailable\s*\)/.test(appSource),
    false,
    'App.tsx must gate every local fallback via canFallbackToDemoMutation'
  );

  // P1-01: ProfileReviewPanel never mixes localProfiles when cloudAdminEnabled is true
  const profileReviewPath = path.resolve(process.cwd(), 'src/components/ProfileReviewPanel.tsx');
  const profileReviewSource = fs.readFileSync(profileReviewPath, 'utf8');
  assert.ok(
    profileReviewSource.includes('if (cloudAdminEnabled) return [];'),
    'ProfileReviewPanel must not generate local Demo profiles when cloudAdminEnabled is true'
  );
  assert.ok(
    profileReviewSource.includes('if (cloudAdminEnabled) return cloudProfiles ?? [];'),
    'ProfileReviewPanel must never fall back to localProfiles in cloud admin mode'
  );

  // P1-01A: All child workspaces receive sanitized `workspaceState` (never raw `state`)
  for (const tag of ['<CustomerWorkspace', '<ProviderWorkspace', '<AdminWorkspace', '<MatchChatModal']) {
    const idx = appSource.indexOf(tag);
    assert.ok(idx >= 0, `Expected ${tag} in App.tsx`);
    const snippet = appSource.slice(idx, idx + 200);
    assert.ok(
      snippet.includes('state={workspaceState}'),
      `${tag} must receive state={workspaceState}, not raw state`
    );
  }

  // P1-01A: AdminWorkspace promoUserId never defaults to synthetic 'cust_nour'
  const adminWorkspacePath = path.resolve(process.cwd(), 'src/components/AdminWorkspace.tsx');
  const adminWorkspaceSource = fs.readFileSync(adminWorkspacePath, 'utf8');
  assert.equal(
    adminWorkspaceSource.includes("'cust_nour'"),
    false,
    'AdminWorkspace.tsx must not default promoUserId to synthetic Demo persona cust_nour'
  );

  // AUD-05 + P1-01B: Real workflows in App.tsx are wired to authoritative Cloud APIs;
  // only strictly Demo-only handlers (handleResetDemo, handleTopUp, legacy onReviewKyc) invoke guardCloudOnlyLocalMutation.
  const localGuardCalls = appSource.match(/guardCloudOnlyLocalMutation\(/g) ?? [];
  assert.ok(
    localGuardCalls.length >= 3,
    `Expected at least 3 guardCloudOnlyLocalMutation calls in App.tsx (demo-only handlers), found ${localGuardCalls.length}`
  );
  for (const cloudFn of [
    'saveDraftJobViaServer',
    'deleteDraftJobViaServer',
    'submitMatchReviewViaServer',
    'submitCategoryRequestViaServer',
    'toggleServiceListingViaServer',
    'submitReclassificationViaServer',
    'respondReclassificationViaServer',
    'updateCategoryConfigViaServer',
    'decideCategoryRequestViaServer',
    'initiateReclassificationViaServer',
    'decideReclassificationViaServer',
    'toggleReviewVisibilityViaServer',
    'grantAdminPromotion',
    'executeCloudSinglePromoGrant',
  ]) {
    assert.ok(appSource.includes(cloudFn), `Expected AUD-05 Cloud API helper ${cloudFn} in App.tsx`);
  }
  const audienceSelectStart = adminWorkspaceSource.indexOf('id="single-promo-audience"');
  assert.ok(audienceSelectStart >= 0, 'Expected single-promo-audience select in AdminWorkspace.tsx');
  const audienceSelectEnd = adminWorkspaceSource.indexOf('</select>', audienceSelectStart);
  const audienceSelectSnippet = adminWorkspaceSource.slice(audienceSelectStart, audienceSelectEnd);
  assert.ok(
    audienceSelectSnippet.includes('CUSTOMER') &&
      audienceSelectSnippet.includes('PROVIDER') &&
      audienceSelectSnippet.includes('BOTH'),
    'Temporary Free-Match Credits audience selector must support CUSTOMER, PROVIDER, and BOTH'
  );
  // Verify ZERO coupon codes, ZERO FIXED_EGP, and ZERO bulk grant UI remain in AdminWorkspace
  assert.equal(adminWorkspaceSource.includes('FIXED_EGP'), false);
  assert.equal(adminWorkspaceSource.includes('onGrantBulkPromo'), false);

  // P1-02: Demo localStorage persistence effect waits for authResolved && !firebaseUser
  assert.ok(
    appSource.includes('if (!authResolved)') &&
      appSource.includes('if (activeAuthUidRef.current !== null)'),
    'App.tsx must wait for authResolved and check activeAuthUidRef before persisting Demo state to localStorage'
  );

  // P1-03A/B: App.tsx uses decoupled session generation + post-await isSessionActiveFor guards
  assert.ok(appSource.includes('beginAuthenticatedSession('));
  const postAwaitGuardCalls = appSource.match(/isSessionActiveFor\(/g) ?? [];
  assert.ok(
    postAwaitGuardCalls.length >= 20,
    `Expected comprehensive post-await isSessionActiveFor guards in App.tsx, found ${postAwaitGuardCalls.length}`
  );
});

// =============================================================================
// Phase 2 Residual Defect Closure Regression Tests (P1-01A/B, P1-02, P1-03A/B)
// =============================================================================

test('P1-01A: sanitizeMarketplaceStateForAuthenticatedUser strips ALL synthetic Demo personas and seeded Demo records from child workspace state', () => {
  const seeded = createInitialMarketplaceState('2026-06-15T12:00:00.000Z');
  const realUid = 'uid_real_cloud_user_55';
  const withRealUser: MarketplaceState = {
    ...seeded,
    customers: [
      ...seeded.customers,
      createAuthenticatedCustomerStub({
        uid: realUid,
        email: 'real@example.com',
        displayName: 'Real User',
      }),
    ],
    providers: [
      ...seeded.providers,
      createUnactivatedCloudProviderStub({
        uid: 'uid_real_provider_88',
        email: 'prov@example.com',
        displayName: 'Real Provider',
      }),
    ],
    jobs: [
      ...seeded.jobs,
      {
        ...seeded.jobs[0],
        id: 'job_cloud_real_1',
        customerId: realUid,
        status: 'OPEN',
      },
    ],
    matches: [
      ...seeded.matches,
      {
        ...seeded.matches[0],
        id: 'match_cloud_real_1',
        jobId: 'job_cloud_real_1',
        customerId: realUid,
        providerId: 'uid_real_provider_88',
      },
    ],
  };

  const sanitized = sanitizeMarketplaceStateForAuthenticatedUser(withRealUser, realUid);

  // Zero synthetic Demo personas anywhere in customers, providers, or admin
  assert.deepEqual(
    sanitized.customers.map((c) => c.id),
    [realUid]
  );
  assert.deepEqual(
    sanitized.providers.map((p) => p.id),
    ['uid_real_provider_88']
  );
  assert.equal(isSyntheticDemoAccountId(sanitized.admin.id), false);

  // Zero Demo jobs, matches, chats, ledgers, reservations, reviews, KYC tasks, notifications, or role assignments
  assert.deepEqual(
    sanitized.jobs.map((j) => j.id),
    ['job_cloud_real_1']
  );
  assert.deepEqual(
    sanitized.matches.map((m) => m.id),
    ['match_cloud_real_1']
  );
  assert.equal(
    sanitized.ledgers.some((l) => isSyntheticDemoAccountId(l.userId)),
    false
  );
  assert.equal(
    sanitized.notifications.some((n) => isSyntheticDemoAccountId(n.userId)),
    false
  );
  assert.equal(
    (sanitized.adminRoleAssignments ?? []).some((a) => isSyntheticDemoAccountId(a.userId)),
    false
  );
  // Static catalog & config remain preserved
  assert.ok(sanitized.categories.length > 0);
  assert.ok(sanitized.regions.length > 0);
  assert.ok(sanitized.feeConfigs.length > 0);
});

test('P1-01B: guardCloudOnlyLocalMutation refuses local-only mutations for authenticated cloud users and allows Demo mode', () => {
  const deniedEn = guardCloudOnlyLocalMutation({
    isAuthenticatedCloudUser: true,
    locale: 'en',
    actionLabelAr: 'منح الأرصدة الترويجية',
    actionLabelEn: 'Granting promotional credits',
  });
  assert.equal(deniedEn.allowed, false);
  if (!deniedEn.allowed) {
    assert.ok(deniedEn.message.includes('Granting promotional credits'));
  }

  const deniedAr = guardCloudOnlyLocalMutation({
    isAuthenticatedCloudUser: true,
    locale: 'ar',
    actionLabelAr: 'حفظ مسودات الطلبات محلياً',
    actionLabelEn: 'Saving draft jobs locally',
  });
  assert.equal(deniedAr.allowed, false);
  if (!deniedAr.allowed) {
    assert.ok(deniedAr.message.includes('حفظ مسودات الطلبات محلياً'));
  }

  const allowedDemo = guardCloudOnlyLocalMutation({
    isAuthenticatedCloudUser: false,
    locale: 'en',
    actionLabelAr: 'إرسال التقييمات',
    actionLabelEn: 'Submitting match reviews',
  });
  assert.equal(allowedDemo.allowed, true);
});

test('P1-02: cloud sign-in starts from createCleanAuthenticatedMarketplaceState so stale Demo localStorage data can NEVER enter authenticated state', () => {
  const storage = createMemoryStorage();
  const nowIso = '2026-06-15T12:00:00.000Z';
  const staleDemo = createInitialMarketplaceState(nowIso);
  persistDemoStateIfAllowed(storage, staleDemo, { isAuthenticatedCloudUser: false });
  assert.ok(storage.getItem(DEMO_STATE_STORAGE_KEY) !== null);

  // On cloud sign-in, state resets from clean authenticated baseline (ignoring stale Demo storage)
  const cleanBase = createCleanAuthenticatedMarketplaceState(nowIso);
  assert.equal(cleanBase.customers.length, 0);
  assert.equal(cleanBase.providers.length, 0);
  assert.equal(cleanBase.jobs.length, 0);
  assert.equal(cleanBase.matches.length, 0);
  assert.equal(cleanBase.chatMessages.length, 0);
  assert.equal(cleanBase.ledgers.length, 0);
  assert.equal(cleanBase.notifications.length, 0);
  assert.ok(cleanBase.categories.length > 0);
  assert.ok(cleanBase.regions.length > 0);

  // Hydrate real signed-in user + authoritative cloud state
  const withUser = upsertSignedInUserInState(cleanBase, {
    uid: 'uid_real_signed_in_1',
    displayName: 'Mona Real',
    email: 'mona@example.com',
  });
  const hydrated = mergeCloudAccountStateIntoMarketplace(withUser, {
    account: {
      uid: 'uid_real_signed_in_1',
      email: 'mona@example.com',
      displayName: 'Mona Real',
      phone: '+201012345678',
      regionId: 'reg_maadi',
      role: 'CUSTOMER',
      accountStatus: 'ACTIVE',
      suspensionReasonVisible: null,
      profileReviewStatus: 'APPROVED',
      kycStatus: 'APPROVED',
      kycRejectionReason: null,
      reviewRound: 1,
      reviewVersion: 1,
      customerEnabled: true,
      providerEnabled: false,
      adminRole: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      providerProfile: null,
      wallet: {
        bookBalance: 250,
        reservedBalance: 0,
        availableBalance: 250,
      },
    },
    ledgers: [],
    reservations: [],
    jobs: [],
    matches: [],
    chatMessages: [],
    promotions: [],
  });

  // Zero synthetic Demo accounts or Demo jobs/matches/chats in hydrated state
  assert.deepEqual(
    hydrated.customers.map((c) => c.id),
    ['uid_real_signed_in_1']
  );
  assert.equal(hydrated.providers.length, 0);
  assert.equal(hydrated.jobs.length, 0);
  assert.equal(hydrated.matches.length, 0);
  assert.equal(hydrated.chatMessages.length, 0);
  assert.equal(
    hydrated.customers.some((c) => isSyntheticDemoAccountId(c.id)),
    false
  );
});

test('P1-03A: syncCloudAccountFromServer incrementing cloudSyncSeqRef does NOT self-cancel parallel sign-in admin checks', () => {
  const sessionRefs: SessionGuardState = {
    authSessionGenRef: { current: 0 },
    cloudSyncSeqRef: { current: 0 },
    activeAuthUidRef: { current: null },
  };

  // Sign-in begins for Founder UID A
  const { sessionGen: sessionGenA, isNewSession } = beginAuthenticatedSession(
    sessionRefs,
    'uid_founder_A'
  );
  assert.equal(isNewSession, true);
  assert.equal(sessionGenA, 1);

  // syncCloudAccountFromServer fires in parallel and increments cloudSyncSeqRef multiple times
  sessionRefs.cloudSyncSeqRef.current += 1;
  sessionRefs.cloudSyncSeqRef.current += 1;
  sessionRefs.cloudSyncSeqRef.current += 1;

  // Parallel checkIsVerifiedAdmin / resolveVerifiedAdminRole callbacks still pass isSessionActiveFor
  assert.equal(isSessionActiveFor(sessionRefs, sessionGenA, 'uid_founder_A'), true);
});

test('P1-03B: pending async operations from Session A cannot modify state after sign-out or after switching to Session B', () => {
  const storage = createMemoryStorage();
  const listenerManager = new ScopedListenerManager();
  const sessionRefs: SessionGuardState = {
    authSessionGenRef: { current: 0 },
    cloudSyncSeqRef: { current: 0 },
    activeAuthUidRef: { current: null },
  };

  // Session A starts an async request
  const { sessionGen: sessionGenA } = beginAuthenticatedSession(sessionRefs, 'uid_session_A');
  assert.equal(isSessionActiveFor(sessionRefs, sessionGenA, 'uid_session_A'), true);

  // Case 1: User signs out before Session A's async request resolves
  executeUnifiedSignOutCleanup({
    cloudSyncSeqRef: sessionRefs.cloudSyncSeqRef,
    authSessionGenRef: sessionRefs.authSessionGenRef,
    activeAuthUidRef: sessionRefs.activeAuthUidRef,
    listenerManager,
    storage,
    setState: () => {},
    setOpenMatchId: () => {},
    setCloudAccount: () => {},
    setIsCloudAdmin: () => {},
    setCloudAdminRole: () => {},
    setActiveCustomerId: () => {},
    setActiveProviderId: () => {},
    setActiveAdminActorId: () => {},
    setFirebaseUser: () => {},
    setShowNotifications: () => {},
  });
  assert.equal(
    isSessionActiveFor(sessionRefs, sessionGenA, 'uid_session_A'),
    false,
    'Session A callback must be invalidated after sign-out'
  );

  // Case 2: Session B signs in (either directly or after sign-out)
  const { sessionGen: sessionGenB } = beginAuthenticatedSession(sessionRefs, 'uid_session_B');
  assert.equal(
    isSessionActiveFor(sessionRefs, sessionGenA, 'uid_session_A'),
    false,
    'Stale Session A callback must be blocked when Session B is active'
  );
  assert.equal(
    isSessionActiveFor(sessionRefs, sessionGenB, 'uid_session_B'),
    true,
    'Active Session B callback must be permitted'
  );

  // Case 3: Direct Session B -> Session C switch without intermediate sign-out invalidates Session B
  const { sessionGen: sessionGenC } = beginAuthenticatedSession(sessionRefs, 'uid_session_C');
  assert.equal(isSessionActiveFor(sessionRefs, sessionGenB, 'uid_session_B'), false);
  assert.equal(isSessionActiveFor(sessionRefs, sessionGenC, 'uid_session_C'), true);
});

// =============================================================================
// Phase 3 Functional Closure: Single-Promo Admin Client & App Flow Regression
// =============================================================================

test('Phase 3 Closure: grantAdminPromotion sends Temporary Free-Match Credits payload with X-Idempotency-Key and handles errors fail-closed', async () => {
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: Record<string, unknown> = {};

  const samplePromo = {
    id: 'promo_srv_1',
    targetRole: 'CUSTOMER' as const,
    targetUserId: 'uid_cust_101',
    discountType: 'FREE_MATCH' as const,
    titleAr: 'هدية مطابقة مجانية مؤقتة',
    titleEn: 'Temporary Free-Match Gift Credit',
    note: 'VIP welcome',
    grantGroupId: 'grp_promo_srv_1',
    status: 'ACTIVE' as const,
    validFrom: '2026-06-15T12:00:00.000Z',
    validTo: '2026-06-29T12:00:00.000Z',
    usedAt: null,
    usedOnMatchId: null,
    createdAt: '2026-06-15T12:00:00.000Z',
    updatedAt: '2026-06-15T12:00:00.000Z',
  };

  const successFetch: typeof globalThis.fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        ok: true,
        duplicate: false,
        grantGroupId: 'grp_promo_srv_1',
        grantedCount: 1,
        promotions: [samplePromo],
        promotion: samplePromo,
      }),
      { status: 201, headers: { 'content-type': 'application/json' } }
    );
  };

  await withMockedFetch(successFetch, async () => {
    const res = await grantAdminPromotion(
      {
        targetUserId: 'uid_cust_101',
        audience: 'CUSTOMER',
        quantity: 1,
        validFrom: '2026-06-15T12:00:00.000Z',
        validTo: '2026-06-29T12:00:00.000Z',
        note: 'VIP welcome',
        idempotencyKey: 'idem_promo_ui_1',
      },
      {
        uid: 'uid_admin_1',
        email: 'admin@sanayee.eg',
        displayName: 'Ops Admin',
        emailVerified: true,
      }
    );
    assert.equal(capturedUrl, '/api/admin/promotions');
    assert.equal(capturedHeaders['x-idempotency-key'], 'idem_promo_ui_1');
    assert.equal(capturedBody.targetUserId, 'uid_cust_101');
    assert.equal(capturedBody.audience, 'CUSTOMER');
    assert.equal(capturedBody.quantity, 1);
    assert.equal('code' in capturedBody, false);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.promotion.id, 'promo_srv_1');
      assert.equal(res.grantedCount, 1);
      assert.equal(res.duplicate, false);
    }
  });

  // HTTP 400 / 403 / 404 server rejection & network errors return persistenceUnavailable: false
  for (const status of [400, 403, 404] as const) {
    const rejectFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          ok: false,
          code: status === 400 ? 'INVALID_VALIDITY_WINDOW' : status === 404 ? 'USER_NOT_FOUND' : 'FORBIDDEN',
          messageEn: `Server rejected (${status})`,
          messageAr: `رفض الخادم (${status})`,
        }),
        { status, headers: { 'content-type': 'application/json' } }
      );
    await withMockedFetch(rejectFetch, async () => {
      const errRes = await grantAdminPromotion({
        targetUserId: 'uid_cust_101',
        audience: 'CUSTOMER',
        quantity: 1,
        validFrom: '2026-06-15T12:00:00.000Z',
        validTo: '2026-06-29T12:00:00.000Z',
      });
      assert.equal(errRes.ok, false);
      if (!errRes.ok) {
        assert.equal(errRes.httpStatus, status);
        assert.equal(errRes.persistenceUnavailable, false);
      }
    });
  }

  const netFailFetch: typeof globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };
  await withMockedFetch(netFailFetch, async () => {
    const netRes = await grantAdminPromotion({
      targetUserId: 'uid_cust_101',
      audience: 'PROVIDER',
      quantity: 2,
      validFrom: '2026-06-15T12:00:00.000Z',
      validTo: '2026-06-22T12:00:00.000Z',
    });
    assert.equal(netRes.ok, false);
    if (!netRes.ok) {
      assert.equal(netRes.code, 'NETWORK_ERROR');
      assert.equal(netRes.persistenceUnavailable, false);
    }
  });
});

test('Phase 3 Closure: executeCloudSinglePromoGrant updates only on server ok, surfaces errors without fallback, and respects isSessionActiveFor', async () => {
  const sessionRefs: SessionGuardState = {
    authSessionGenRef: { current: 0 },
    cloudSyncSeqRef: { current: 0 },
    activeAuthUidRef: { current: null },
  };
  const { sessionGen } = beginAuthenticatedSession(sessionRefs, 'uid_cloud_admin_1');

  const payload = {
    userId: 'uid_target_cust_1',
    audience: 'CUSTOMER' as const,
    quantity: 1,
    validFrom: '2026-06-15T12:00:00.000Z',
    validTo: '2026-06-25T12:00:00.000Z',
    note: 'Goodwill gift',
  };

  const createdPromo = {
    id: 'promo_ok_1',
    targetRole: 'CUSTOMER' as const,
    targetUserId: 'uid_target_cust_1',
    discountType: 'FREE_MATCH' as const,
    titleAr: 'هدية مطابقة مجانية مؤقتة',
    titleEn: 'Temporary Free-Match Gift Credit',
    note: 'Goodwill gift',
    grantGroupId: 'grp_ok_1',
    status: 'ACTIVE' as const,
    validFrom: '2026-06-15T12:00:00.000Z',
    validTo: '2026-06-25T12:00:00.000Z',
    usedAt: null,
    usedOnMatchId: null,
    createdAt: '2026-06-15T12:00:00.000Z',
    updatedAt: '2026-06-15T12:00:00.000Z',
  };

  // 1. Success path while session is active
  let successCount = 0;
  let errorCount = 0;
  const okOutcome = await executeCloudSinglePromoGrant({
    payload,
    locale: 'en',
    sessionRefs,
    reqSessionGen: sessionGen,
    reqUid: 'uid_cloud_admin_1',
    grantFn: async () => ({
      ok: true,
      duplicate: false,
      grantGroupId: 'grp_ok_1',
      grantedCount: 1,
      promotions: [createdPromo],
      promotion: createdPromo,
    }),
    onSuccess: () => {
      successCount += 1;
    },
    onError: () => {
      errorCount += 1;
    },
  });
  assert.equal(okOutcome, true);
  assert.equal(successCount, 1);
  assert.equal(errorCount, 0);

  // 2. Server rejection (400) surfaces error and NEVER invokes onSuccess
  let lastErr = '';
  const errOutcome = await executeCloudSinglePromoGrant({
    payload,
    locale: 'en',
    sessionRefs,
    reqSessionGen: sessionGen,
    reqUid: 'uid_cloud_admin_1',
    grantFn: async () => ({
      ok: false,
      httpStatus: 400,
      code: 'PROMO_CODES_DISABLED',
      messageEn: 'Coupon codes are not supported.',
      messageAr: 'أكواد الخصم غير مدعومة.',
      persistenceUnavailable: false,
    }),
    onSuccess: () => {
      successCount += 1;
    },
    onError: (msg) => {
      errorCount += 1;
      lastErr = msg;
    },
  });
  assert.equal(errOutcome, false);
  assert.equal(successCount, 1);
  assert.equal(errorCount, 1);
  assert.equal(lastErr, 'Coupon codes are not supported.');

  // 3. Stale session (admin signs out / switches while request is in-flight) blocks callbacks
  let staleSuccess = 0;
  let staleError = 0;
  const staleOutcome = await executeCloudSinglePromoGrant({
    payload,
    locale: 'en',
    sessionRefs,
    reqSessionGen: sessionGen,
    reqUid: 'uid_cloud_admin_1',
    grantFn: async () => {
      beginAuthenticatedSession(sessionRefs, 'uid_other_user_2');
      return {
        ok: true,
        duplicate: false,
        grantGroupId: 'grp_stale_1',
        grantedCount: 1,
        promotions: [{ ...createdPromo, id: 'promo_stale_1' }],
        promotion: { ...createdPromo, id: 'promo_stale_1' },
      };
    },
    onSuccess: () => {
      staleSuccess += 1;
    },
    onError: () => {
      staleError += 1;
    },
  });
  assert.equal(staleOutcome, false);
  assert.equal(staleSuccess, 0);
  assert.equal(staleError, 0);
});

test('AdminWorkspace Paymob gateway config renders clear bilingual Min/Max Top-up labels and syncs with global minTopUpEgp (default 20)', () => {
  const adminWorkspacePath = path.resolve(process.cwd(), 'src/components/AdminWorkspace.tsx');
  const source = fs.readFileSync(adminWorkspacePath, 'utf8');

  // 1. Explicit bilingual labels bound to the two numeric inputs
  assert.ok(source.includes('htmlFor="paymob-min-topup-input"'));
  assert.ok(source.includes("الحد الأدنى للشحن (ج.م)"));
  assert.ok(source.includes("Min Top-up (EGP)"));
  assert.ok(source.includes('htmlFor="paymob-max-topup-input"'));
  assert.ok(source.includes("الحد الأقصى للشحن (ج.م)"));
  assert.ok(source.includes("Max Top-up (EGP)"));

  // 2. No hardcoded 50 default/fallback on payCfgMinTopUp; uses authoritative global minTopUpEgp ?? 20
  assert.equal(source.includes("setPayCfgMinTopUp] = useState('50')"), false);
  assert.equal(source.includes('payCfgRes.config.minTopUpEgp ?? 50'), false);
  assert.ok(
    source.includes('cloudOverview?.settings?.minTopUpEgp ?? state.settings.minTopUpEgp ?? 20')
  );
  assert.ok(source.includes('setPayCfgMinTopUp(String(authoritativeMinTopUpEgp))'));
  assert.ok(source.includes('...(minChanged ? { minTopUpEgp: parsedMin } : {})'));
});
