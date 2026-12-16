import test from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { createApiApp } from '../../server.ts';
import { AdminAuthError } from './firebaseAdminAuth.ts';
import { createMeRouter, FirestoreAccountService } from './firestoreAccountService.ts';
import { FirestoreJobService } from './firestoreJobService.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { FirestorePaymobPersistenceAdapter } from './firestorePaymobAdapter.ts';
import { PaymobPaymentService } from './paymob.ts';
import { createInitialMarketplaceState } from '../domain/seed.ts';
import { mergeCloudAccountStateIntoMarketplace } from '../lib/cloudStateSync.ts';

async function withServer(
  app: Express,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('FirestoreAccountService bootstraps real Firebase user idempotently and resolves authoritative founder role only from ownership record', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const nowIso = '2026-12-14T10:00:00.000Z';

  // Seed Founder ownership bound to uid_founder (NOT email bypass)
  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'uid_founder',
    ownerEmail: 'founder@sanayee.app',
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
  });

  const service = new FirestoreAccountService({ db });

  // 1. Regular signed-in user gets real CUSTOMER profile & 0 EGP wallet
  const custBoot = await service.bootstrapAccount({
    actor: {
      uid: 'uid_ahmed',
      email: 'ahmed@example.com',
      displayName: 'Ahmed Ali',
      emailVerified: true,
    },
    nowIso,
  });
  assert.equal(custBoot.ok, true);
  if (!custBoot.ok) return;
  assert.equal(custBoot.data.uid, 'uid_ahmed');
  assert.equal(custBoot.data.role, 'CUSTOMER');
  assert.equal(custBoot.data.customerEnabled, true);
  assert.equal(custBoot.data.providerEnabled, false);
  assert.equal(custBoot.data.adminRole, null);
  assert.equal(custBoot.data.wallet.availableBalance, 0);

  // 2. Spoofing founder email with a different UID NEVER grants adminRole
  const spoofRes = await service.bootstrapAccount({
    actor: {
      uid: 'uid_impostor',
      email: 'founder@sanayee.app',
      displayName: 'Impostor',
      emailVerified: true,
    },
    nowIso,
  });
  assert.equal(spoofRes.ok, true);
  if (spoofRes.ok) {
    assert.equal(spoofRes.data.adminRole, null);
  }

  // 3. Authoritative founder UID gets BOTH a Customer profile/wallet AND SUPER_ADMIN adminRole
  const founderBoot = await service.bootstrapAccount({
    actor: {
      uid: 'uid_founder',
      email: 'founder@sanayee.app',
      displayName: 'Founder Admin',
      emailVerified: true,
    },
    nowIso,
  });
  assert.equal(founderBoot.ok, true);
  if (founderBoot.ok) {
    assert.equal(founderBoot.data.uid, 'uid_founder');
    assert.equal(founderBoot.data.role, 'CUSTOMER');
    assert.equal(founderBoot.data.customerEnabled, true);
    assert.equal(founderBoot.data.adminRole, 'SUPER_ADMIN');
  }

  // 4. Re-running bootstrap never overwrites existing provider role or suspension
  const existingUserSnap = await db.doc('users/uid_ahmed').get();
  db.seed('users/uid_ahmed', {
    ...(existingUserSnap.data() ?? {}),
    role: 'PROVIDER',
    accountStatus: 'SUSPENDED',
    kycStatus: 'APPROVED',
  });
  const repeatRes = await service.bootstrapAccount({
    actor: {
      uid: 'uid_ahmed',
      email: 'ahmed@example.com',
      displayName: 'Ahmed Ali',
      emailVerified: true,
    },
    nowIso,
  });
  assert.equal(repeatRes.ok, true);
  if (repeatRes.ok) {
    assert.equal(repeatRes.data.role, 'PROVIDER');
    assert.equal(repeatRes.data.accountStatus, 'SUSPENDED');
    assert.equal(repeatRes.data.kycStatus, 'APPROVED');
  }
});

test('Provider activation enters Admin Profile Review queue, enforces approval before going Online, and supports dual-role job publishing with SELF_MATCH_FORBIDDEN', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const nowIso = '2026-12-14T11:00:00.000Z';

  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'uid_founder',
    ownerEmail: 'founder@sanayee.app',
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
  });
  db.seed('platform_settings/global', {
    jobOpenWindowMinutes: 30,
    defaultCustomerFeeEgp: 25,
    defaultProviderFeeEgp: 35,
  });

  const accountService = new FirestoreAccountService({ db });
  const adminService = new FirestoreProfileReviewPersistenceAdapter({ db });
  const jobService = new FirestoreJobService({ db });

  // Bootstrap founder and dual-role user
  await accountService.bootstrapAccount({
    actor: { uid: 'uid_founder', email: 'founder@sanayee.app', displayName: 'Founder', emailVerified: true },
    nowIso,
  });
  await accountService.bootstrapAccount({
    actor: { uid: 'uid_dual', email: 'dual@example.com', displayName: 'Tarek Plumber', emailVerified: true },
    nowIso,
  });

  // Reject raw data URI and external HTTP(S) URL images (P0-02)
  const badImgRes = await accountService.activateProviderProfile({
    actor: { uid: 'uid_dual', email: 'dual@example.com', emailVerified: true },
    displayName: 'Tarek Workshop',
    phone: '01012345678',
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    primaryCategoryId: 'cat_plumbing',
    workRegionIds: ['reg_maadi'],
    baseAddress: 'Street 9, Maadi',
    lat: 29.9602,
    lng: 31.2569,
    nationalIdFrontUrl: 'data:image/png;base64,AAA',
    nationalIdBackUrl: 'users/uid_dual/kyc/national_id_back_1.jpg',
    nowIso,
  });
  assert.equal(badImgRes.ok, false);
  assert.equal(badImgRes.code, 'INVALID_KYC_OBJECT_PATH');

  const externalUrlRes = await accountService.activateProviderProfile({
    actor: { uid: 'uid_dual', email: 'dual@example.com', emailVerified: true },
    displayName: 'Tarek Workshop',
    phone: '01012345678',
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    primaryCategoryId: 'cat_plumbing',
    workRegionIds: ['reg_maadi'],
    baseAddress: 'Street 9, Maadi',
    lat: 29.9602,
    lng: 31.2569,
    nationalIdFrontUrl: 'https://storage.example/front.jpg',
    nationalIdBackUrl: 'https://storage.example/back.jpg',
    nowIso,
  });
  assert.equal(externalUrlRes.ok, false);
  assert.equal(externalUrlRes.code, 'INVALID_KYC_OBJECT_PATH');

  // Require storefront for SHOP_STORE
  const missingStoreRes = await accountService.activateProviderProfile({
    actor: { uid: 'uid_dual', email: 'dual@example.com', emailVerified: true },
    displayName: 'Tarek Hardware Shop',
    phone: '01012345678',
    providerType: 'SHOP_STORE',
    activityType: 'BOTH',
    primaryCategoryId: 'cat_electrical_supplies',
    workRegionIds: ['reg_maadi'],
    baseAddress: 'Street 9, Maadi',
    lat: 29.9602,
    lng: 31.2569,
    nationalIdFrontUrl: 'users/uid_dual/kyc/national_id_front_1.jpg',
    nationalIdBackUrl: 'users/uid_dual/kyc/national_id_back_1.jpg',
    nowIso,
  });
  assert.equal(missingStoreRes.ok, false);
  assert.equal(missingStoreRes.code, 'STOREFRONT_PHOTO_REQUIRED');

  // Valid activation with canonical private Storage objectPaths enters PENDING_REVIEW
  const actRes = await accountService.activateProviderProfile({
    actor: { uid: 'uid_dual', email: 'dual@example.com', emailVerified: true },
    displayName: 'Tarek Hardware Shop',
    phone: '01012345678',
    providerType: 'SHOP_STORE',
    activityType: 'BOTH',
    primaryCategoryId: 'cat_electrical_supplies',
    workRegionIds: ['reg_maadi'],
    baseAddress: 'Street 9, Maadi',
    lat: 29.9602,
    lng: 31.2569,
    customMatchRadiusMeters: 3500,
    nationalIdFrontUrl: 'users/uid_dual/kyc/national_id_front_1.jpg',
    nationalIdBackUrl: 'users/uid_dual/kyc/national_id_back_1.jpg',
    storefrontPhotoUrl: 'users/uid_dual/storefront/storefront_photo_1.jpg',
    nowIso,
  });
  assert.equal(actRes.ok, true);
  if (!actRes.ok) return;
  assert.equal(actRes.data.role, 'PROVIDER');
  assert.equal(actRes.data.customerEnabled, true);
  assert.equal(actRes.data.providerEnabled, true);
  assert.equal(actRes.data.kycStatus, 'PENDING_REVIEW');
  assert.equal(actRes.data.providerProfile?.isAvailable, false);

  // Cannot go online while still PENDING_REVIEW
  const onlineBeforeApprove = await accountService.updateProviderOperationalProfile({
    actor: { uid: 'uid_dual', email: 'dual@example.com', emailVerified: true },
    isAvailable: true,
    nowIso,
  });
  assert.equal(onlineBeforeApprove.ok, false);
  assert.equal(onlineBeforeApprove.code, 'KYC_APPROVAL_REQUIRED');

  // Appears in Admin Profile Review queue and can be approved
  const queueRes = await adminService.listProfiles({
    actor: { uid: 'uid_founder', email: 'founder@sanayee.app', emailVerified: true },
    profileType: 'PROVIDER',
    status: 'PENDING_REVIEW',
  });
  assert.equal(queueRes.ok, true);
  if (queueRes.ok) {
    assert.ok(queueRes.data.profiles.some((p) => p.profileId === 'uid_dual'));
  }

  const approveRes = await adminService.submitReviewDecision({
    actor: { uid: 'uid_founder', email: 'founder@sanayee.app', emailVerified: true },
    profileId: 'uid_dual',
    profileType: 'PROVIDER',
    decisionType: 'APPROVED',
    expectedVersion: 2,
    idempotencyKey: 'approve_dual_1',
    nowIso,
  });
  assert.equal(approveRes.ok, true);

  // Now provider CAN go online
  const onlineAfterApprove = await accountService.updateProviderOperationalProfile({
    actor: { uid: 'uid_dual', email: 'dual@example.com', emailVerified: true },
    isAvailable: true,
    nowIso,
  });
  assert.equal(onlineAfterApprove.ok, true);
  if (onlineAfterApprove.ok) {
    assert.equal(onlineAfterApprove.data.providerProfile?.isAvailable, true);
    assert.equal(onlineAfterApprove.data.kycStatus, 'APPROVED');
  }

  // Dual-role user can still publish a job as Customer when funded
  db.seed('wallets/uid_dual', {
    ownerId: 'uid_dual',
    currency: 'EGP',
    bookBalance: 100,
    reservedBalance: 0,
    availableBalance: 100,
    updatedAt: nowIso,
  });
  const pubRes = await jobService.publishJob({
    actor: { uid: 'uid_dual', email: 'dual@example.com', emailVerified: true },
    craftId: 'cat_electrical_supplies',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Fix bathroom mixer',
    description: 'Urgent pipe fitting needed',
    idempotencyKey: 'idem_dual_job_1',
    nowIso,
  });
  assert.equal(pubRes.ok, true);
  if (!pubRes.ok) return;

  // Same user CANNOT accept their own job
  const selfAcceptRes = await jobService.acceptJobForMatch({
    jobId: pubRes.data.job.id,
    provider: { uid: 'uid_dual', email: 'dual@example.com', emailVerified: true },
    nowIso,
  });
  assert.equal(selfAcceptRes.ok, false);
  assert.equal(selfAcceptRes.code, 'SELF_MATCH_FORBIDDEN');

  // Pure provider WITHOUT customerEnabled STILL fails ROLE_MISMATCH
  db.seed('users/uid_pure_prov', {
    uid: 'uid_pure_prov',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    kycStatus: 'APPROVED',
  });
  db.seed('wallets/uid_pure_prov', {
    ownerId: 'uid_pure_prov',
    currency: 'EGP',
    bookBalance: 200,
    reservedBalance: 0,
    availableBalance: 200,
    updatedAt: nowIso,
  });
  const pureProvPub = await jobService.publishJob({
    actor: { uid: 'uid_pure_prov', email: 'pure@example.com', emailVerified: true },
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Blocked pure provider publish',
    description: 'Should be rejected',
    idempotencyKey: 'idem_pure_prov_1',
    nowIso,
  });
  assert.equal(pureProvPub.ok, false);
  assert.equal(pureProvPub.code, 'ROLE_MISMATCH');
});

test('/api/me/* router and Paymob /intention enforce auth uid binding and prevent FORBIDDEN_USER_MISMATCH', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const accountService = new FirestoreAccountService({ db });
  const persistence = new FirestorePaymobPersistenceAdapter({ db });
  const paymobService = new PaymobPaymentService({
    persistence,
    envSource: () => ({
      PAYMOB_SECRET_KEY: 'egy_sk_test_123',
      PAYMOB_PUBLIC_KEY: 'egy_pk_test_123',
      PAYMOB_HMAC_SECRET: 'hmac_test_secret',
      PAYMOB_INTEGRATION_ID: '5900404',
      PAYMOB_SANDBOX_MODE: 'true',
      APP_URL: 'https://staging.sanayee.app',
    }),
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          id: 'int_test_100',
          client_secret: 'sec_test_100',
          intention_order_id: 90100,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      ),
  });

  const resolveActor = (req: { headers: Record<string, unknown> }) => {
    const uid = req.headers['x-test-uid'];
    if (uid === 'uid_real_user') {
      return {
        uid: 'uid_real_user',
        email: 'real@sanayee.app',
        displayName: 'Real User',
        emailVerified: true,
      };
    }
    throw new AdminAuthError(401, 'UNAUTHENTICATED', 'Authentication required', 'مطلوب تسجيل الدخول');
  };

  const app = createApiApp(paymobService, {
    paymobOptions: {
      requireAuth: true,
      resolveActor: async (req) => {
        try {
          const actor = resolveActor(req);
          return { ok: true, actor };
        } catch (err) {
          if (err instanceof AdminAuthError) {
            return {
              ok: false,
              httpStatus: err.httpStatus,
              code: err.code,
              messageEn: err.messageEn,
              messageAr: err.messageAr,
            };
          }
          return {
            ok: false,
            httpStatus: 401,
            code: 'UNAUTHENTICATED',
            messageEn: 'Authentication required',
            messageAr: 'مطلوب تسجيل الدخول',
          };
        }
      },
    },
    meRouter: createMeRouter(accountService, {
      resolveActor: async (req: { headers: Record<string, unknown> }) => resolveActor(req),
    }),
  });

  await withServer(app, async (baseUrl) => {
    // 1. Unauthenticated /api/me/state -> 401
    const unauth = await fetch(`${baseUrl}/api/me/state`);
    assert.equal(unauth.status, 401);

    // 2. Authenticated bootstrap + state fetch
    const stateRes = await fetch(`${baseUrl}/api/me/state`, {
      headers: { 'x-test-uid': 'uid_real_user' },
    });
    assert.equal(stateRes.status, 200);
    const stateJson = (await stateRes.json()) as {
      ok: boolean;
      data: { account: { uid: string; role: string; wallet: { availableBalance: number } } };
    };
    assert.equal(stateJson.ok, true);
    assert.equal(stateJson.data.account.uid, 'uid_real_user');
    assert.equal(stateJson.data.account.role, 'CUSTOMER');
    assert.equal(stateJson.data.account.wallet.availableBalance, 0);

    // 3. Paymob intention with demo userId 'cust_nour' -> 403 FORBIDDEN_USER_MISMATCH
    const mismatchRes = await fetch(`${baseUrl}/api/payments/paymob/intention`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'uid_real_user',
      },
      body: JSON.stringify({
        userId: 'cust_nour',
        amountEgp: 100,
      }),
    });
    assert.equal(mismatchRes.status, 403);
    const mismatchJson = (await mismatchRes.json()) as { code: string };
    assert.equal(mismatchJson.code, 'FORBIDDEN_USER_MISMATCH');

    // 4. Paymob intention with real signed-in uid -> 201 Created
    const validRes = await fetch(`${baseUrl}/api/payments/paymob/intention`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'uid_real_user',
      },
      body: JSON.stringify({
        userId: 'uid_real_user',
        amountEgp: 100,
        billing: {
          firstName: 'Real',
          lastName: 'User',
          email: 'real@sanayee.app',
          phoneNumber: '+201012345678',
        },
      }),
    });
    assert.equal(validRes.status, 201);
    const validJson = (await validRes.json()) as {
      ok: boolean;
      amountEgp: number;
      checkoutUrl: string;
    };
    assert.equal(validJson.ok, true);
    assert.equal(validJson.amountEgp, 100);
    assert.ok(validJson.checkoutUrl.includes('sec_test_100'));
  });
});

test('getAccountState and mergeCloudAccountStateIntoMarketplace backfill missing communicationExpiresAt (24h+) and hydrate matched job and chat messages', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const createdIso = '2026-12-14T08:00:00.000Z';
  const accountService = new FirestoreAccountService({ db });

  db.seed('users/uid_cust_chat', {
    uid: 'uid_cust_chat',
    email: 'custchat@sanayee.app',
    displayName: 'Salma Customer',
    phone: '+201011111111',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    createdAt: createdIso,
    updatedAt: createdIso,
  });
  db.seed('users/uid_prov_chat', {
    uid: 'uid_prov_chat',
    email: 'provchat@sanayee.app',
    displayName: 'Karim Electrician',
    phone: '+201022222222',
    role: 'PROVIDER',
    kycStatus: 'APPROVED',
    accountStatus: 'ACTIVE',
    createdAt: createdIso,
    updatedAt: createdIso,
  });
  db.seed('jobs/job_legacy_1', {
    id: 'job_legacy_1',
    customerId: 'uid_cust_chat',
    craftId: 'cat_electrical',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Fix distribution breaker',
    description: 'Main breaker trips frequently',
    status: 'MATCHED',
    customerGrossFee: 25,
    providerGrossFee: 35,
    openWindowMinutes: 30,
    expiresAt: '2026-12-14T08:30:00.000Z',
    createdAt: createdIso,
    updatedAt: createdIso,
  });
  // Legacy match document WITHOUT explicit communicationExpiresAt
  db.seed('matches/job_legacy_1', {
    id: 'job_legacy_1',
    jobId: 'job_legacy_1',
    customerId: 'uid_cust_chat',
    providerId: 'uid_prov_chat',
    customerFee: 25,
    providerFee: 35,
    customerCoverage: 0,
    providerCoverage: 0,
    communicationWindowHours: 24,
    createdAt: new Date(createdIso),
  });
  db.seed('matches/job_legacy_1/messages/msg_1', {
    id: 'msg_1',
    matchId: 'job_legacy_1',
    senderId: 'uid_cust_chat',
    senderRole: 'CUSTOMER',
    body: 'ممكن توصل الساعة 3؟',
    createdAt: new Date('2026-12-14T08:05:00.000Z'),
  });

  const stateRes = await accountService.getAccountState({
    actor: {
      uid: 'uid_prov_chat',
      email: 'provchat@sanayee.app',
      displayName: 'Karim Electrician',
      emailVerified: true,
    },
    nowIso: '2026-12-14T09:00:00.000Z',
  });
  assert.equal(stateRes.ok, true);
  if (!stateRes.ok) return;

  assert.equal(stateRes.data.matches.length, 1);
  // Derived expiry must be createdIso + 24h = 2026-12-15T08:00:00.000Z (NEVER 0h)
  assert.equal(stateRes.data.matches[0].communicationExpiresAt, '2026-12-15T08:00:00.000Z');
  assert.equal(stateRes.data.matches[0].jobTitle, 'Fix distribution breaker');
  assert.equal(stateRes.data.matches[0].customerDisplayName, 'Salma Customer');
  assert.equal(stateRes.data.matches[0].customerPhoneRevealed, '+201011111111');
  assert.equal(stateRes.data.jobs.some((j) => j.id === 'job_legacy_1'), true);
  assert.equal(stateRes.data.chatMessages.length, 1);
  assert.equal(stateRes.data.chatMessages[0].body, 'ممكن توصل الساعة 3؟');

  const merged = mergeCloudAccountStateIntoMarketplace(createInitialMarketplaceState(), stateRes.data);
  const mergedMatch = merged.matches.find((m) => m.id === 'job_legacy_1');
  assert.ok(mergedMatch);
  assert.equal(mergedMatch.communicationWindowUntil, '2026-12-15T08:00:00.000Z');
  assert.equal(merged.chatMessages.some((m) => m.id === 'msg_1'), true);
});

test('PATCH /api/me/provider/availability persists isAvailable in Firestore across refresh/re-login and enforces KYC/suspension/validation', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const nowIso = '2026-12-14T12:00:00.000Z';

  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'uid_founder',
    ownerEmail: 'founder@sanayee.app',
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
  });

  // 1. Approved provider starting offline
  db.seed('users/uid_prov_avail', {
    uid: 'uid_prov_avail',
    displayName: 'Hassan Plumbing',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    kycStatus: 'APPROVED',
    isAvailable: false,
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    customMatchRadiusMeters: 3000,
    lat: 29.9602,
    lng: 31.2569,
    reviewRound: 1,
    reviewVersion: 2,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  db.seed('users/uid_prov_avail/private/info', {
    uid: 'uid_prov_avail',
    email: 'hassan@sanayee.app',
    phone: '+201012345678',
    primaryCategoryId: 'cat_plumbing',
    workRegionIds: ['reg_maadi'],
    baseAddress: 'Maadi, Cairo',
    customerEnabled: true,
    providerEnabled: true,
    updatedAt: nowIso,
  });

  // 2. Dual-role provider whose users/{uid}.role remained CUSTOMER while private.providerEnabled === true
  db.seed('users/uid_dual_avail', {
    uid: 'uid_dual_avail',
    displayName: 'Dual Role Pro',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    kycStatus: 'APPROVED',
    isAvailable: false,
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    customMatchRadiusMeters: 2500,
    lat: 29.9602,
    lng: 31.2569,
    reviewRound: 1,
    reviewVersion: 2,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  db.seed('users/uid_dual_avail/private/info', {
    uid: 'uid_dual_avail',
    email: 'dualpro@sanayee.app',
    phone: '+201022223333',
    primaryCategoryId: 'cat_electrical',
    workRegionIds: ['reg_maadi'],
    baseAddress: 'Maadi, Cairo',
    customerEnabled: true,
    providerEnabled: true,
    updatedAt: nowIso,
  });

  // 3. Pending KYC provider
  db.seed('users/uid_prov_pending', {
    uid: 'uid_prov_pending',
    displayName: 'Pending Pro',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    kycStatus: 'PENDING_REVIEW',
    isAvailable: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  // 4. Suspended provider
  db.seed('users/uid_prov_suspended', {
    uid: 'uid_prov_suspended',
    displayName: 'Suspended Pro',
    role: 'PROVIDER',
    accountStatus: 'SUSPENDED',
    kycStatus: 'APPROVED',
    isAvailable: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  const accountService = new FirestoreAccountService({ db });
  const paymobService = new PaymobPaymentService();
  const actors: Record<string, { uid: string; email: string; displayName: string; emailVerified: boolean }> = {
    uid_prov_avail: { uid: 'uid_prov_avail', email: 'hassan@sanayee.app', displayName: 'Hassan Plumbing', emailVerified: true },
    uid_dual_avail: { uid: 'uid_dual_avail', email: 'dualpro@sanayee.app', displayName: 'Dual Role Pro', emailVerified: true },
    uid_prov_pending: { uid: 'uid_prov_pending', email: 'pending@sanayee.app', displayName: 'Pending Pro', emailVerified: true },
    uid_prov_suspended: { uid: 'uid_prov_suspended', email: 'suspended@sanayee.app', displayName: 'Suspended Pro', emailVerified: true },
  };

  const app = createApiApp(paymobService, {
    meRouter: createMeRouter(accountService, {
      resolveActor: async (req: { headers: Record<string, unknown> }) => {
        const uid = String(req.headers['x-test-uid'] ?? '');
        const found = actors[uid];
        if (!found) {
          throw new AdminAuthError(401, 'UNAUTHENTICATED', 'Authentication required', 'مطلوب تسجيل الدخول');
        }
        return found;
      },
    }),
  });

  await withServer(app, async (baseUrl) => {
    // Unauthenticated call -> 401
    const unauthRes = await fetch(`${baseUrl}/api/me/provider/availability`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isAvailable: true }),
    });
    assert.equal(unauthRes.status, 401);

    // Invalid payload -> 400
    const badRes = await fetch(`${baseUrl}/api/me/provider/availability`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_prov_avail' },
      body: JSON.stringify({ isAvailable: 'yes' }),
    });
    assert.equal(badRes.status, 400);
    const badJson = (await badRes.json()) as { code: string };
    assert.equal(badJson.code, 'INVALID_AVAILABILITY');

    // Pending KYC provider cannot go online -> 403
    const pendingRes = await fetch(`${baseUrl}/api/me/provider/availability`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_prov_pending' },
      body: JSON.stringify({ isAvailable: true }),
    });
    assert.equal(pendingRes.status, 403);
    assert.equal(((await pendingRes.json()) as { code: string }).code, 'KYC_APPROVAL_REQUIRED');

    // Suspended provider cannot toggle -> 403
    const suspRes = await fetch(`${baseUrl}/api/me/provider/availability`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_prov_suspended' },
      body: JSON.stringify({ isAvailable: true }),
    });
    assert.equal(suspRes.status, 403);
    assert.equal(((await suspRes.json()) as { code: string }).code, 'ACCOUNT_SUSPENDED');

    // Approved provider toggles ONLINE -> persisted immediately in Firestore
    const onlineRes = await fetch(`${baseUrl}/api/me/provider/availability`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_prov_avail' },
      body: JSON.stringify({ isAvailable: true }),
    });
    assert.equal(onlineRes.status, 200);
    const onlineJson = (await onlineRes.json()) as {
      ok: boolean;
      data: { providerProfile: { isAvailable: boolean; availabilityStatus: string } };
    };
    assert.equal(onlineJson.ok, true);
    assert.equal(onlineJson.data.providerProfile.isAvailable, true);
    assert.equal(onlineJson.data.providerProfile.availabilityStatus, 'ONLINE');
    assert.equal(db.readRaw('users/uid_prov_avail')?.isAvailable, true);

    // Simulated Page Refresh / Re-login: fresh GET /api/me/state MUST still return isAvailable === true
    const refreshRes = await fetch(`${baseUrl}/api/me/state`, {
      headers: { 'x-test-uid': 'uid_prov_avail' },
    });
    assert.equal(refreshRes.status, 200);
    const refreshJson = (await refreshRes.json()) as {
      ok: boolean;
      data: Parameters<typeof mergeCloudAccountStateIntoMarketplace>[1];
    };
    assert.equal(refreshJson.data.account.providerProfile?.isAvailable, true);
    assert.equal(refreshJson.data.account.providerProfile?.availabilityStatus, 'ONLINE');

    // Hydrating clean frontend state after refresh preserves isAvailable === true
    const hydratedAfterRefresh = mergeCloudAccountStateIntoMarketplace(
      createInitialMarketplaceState(),
      refreshJson.data
    );
    const hydratedProv = hydratedAfterRefresh.providers.find((p) => p.id === 'uid_prov_avail');
    assert.ok(hydratedProv);
    assert.equal(hydratedProv.isAvailable, true);

    // Toggle back OFFLINE -> persisted in Firestore and confirmed on refresh
    const offlineRes = await fetch(`${baseUrl}/api/me/provider/availability`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_prov_avail' },
      body: JSON.stringify({ isAvailable: false }),
    });
    assert.equal(offlineRes.status, 200);
    assert.equal(db.readRaw('users/uid_prov_avail')?.isAvailable, false);

    const refreshOfflineRes = await fetch(`${baseUrl}/api/me/state`, {
      headers: { 'x-test-uid': 'uid_prov_avail' },
    });
    const refreshOfflineJson = (await refreshOfflineRes.json()) as {
      data: { account: { providerProfile: { isAvailable: boolean; availabilityStatus: string } } };
    };
    assert.equal(refreshOfflineJson.data.account.providerProfile.isAvailable, false);
    assert.equal(refreshOfflineJson.data.account.providerProfile.availabilityStatus, 'OFFLINE');

    // Dual-role provider with private.providerEnabled === true also persists cleanly
    const dualRes = await fetch(`${baseUrl}/api/me/provider/availability`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_dual_avail' },
      body: JSON.stringify({ isAvailable: true }),
    });
    assert.equal(dualRes.status, 200);
    assert.equal(db.readRaw('users/uid_dual_avail')?.isAvailable, true);
    assert.equal(db.readRaw('users/uid_dual_avail')?.role, 'PROVIDER');
  });
});

