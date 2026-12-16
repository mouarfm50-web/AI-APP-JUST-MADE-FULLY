import test from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import express from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { createApiApp } from '../../server.ts';
import {
  createFirebaseBearerActorResolver,
  type FirebaseIdTokenVerifier,
  type VerifiedFirebaseIdToken,
} from './firebaseAdminAuth.ts';
import { FirestoreAccountService, createMeRouter } from './firestoreAccountService.ts';
import { FirestoreJobService, createJobsRouter } from './firestoreJobService.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { createAdminRouter, ProfileReviewAdminService } from './profileReviewAdmin.ts';
import { PaymobPaymentService } from './paymob.ts';
import { FOUNDER_SUPER_ADMIN_EMAIL } from '../domain/profileReview.ts';
import type { ProfileReviewFirestoreClient } from './firestoreProfileReviewAdapter.ts';

async function withServer(
  app: express.Express,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Unexpected server address');
    }
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function buildClosureHarness(options?: {
  yieldEveryOperation?: boolean;
  wrapDb?: (db: IndexValidatingFirestoreEngine) => ProfileReviewFirestoreClient;
}) {
  const engine = new IndexValidatingFirestoreEngine({
    simulatedIoMs: options?.yieldEveryOperation ? 1 : 0,
  });
  const db = options?.wrapDb ? options.wrapDb(engine) : (engine as unknown as ProfileReviewFirestoreClient);
  const ts = new Date('2026-12-15T10:00:00.000Z');

  engine.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'founder_uid',
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
    transferCount: 0,
    createdAt: ts,
    updatedAt: ts,
  });

  engine.seed('admins/founder_uid', {
    uid: 'founder_uid',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    assignedBy: 'founder_bootstrap',
    createdAt: ts,
    updatedAt: ts,
  });
  engine.seed('users/founder_uid', {
    uid: 'founder_uid',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    displayName: 'Platform Founder',
    role: 'ADMIN',
    accountStatus: 'ACTIVE',
    adminRole: 'SUPER_ADMIN',
    emailVerified: true,
    createdAt: ts,
    updatedAt: ts,
  });

  engine.seed('admins/ops_admin_uid', {
    uid: 'ops_admin_uid',
    email: 'ops.admin@sanayee.test',
    adminRole: 'ADMIN',
    status: 'ACTIVE',
    assignedBy: 'founder_uid',
    createdAt: ts,
    updatedAt: ts,
  });
  engine.seed('users/ops_admin_uid', {
    uid: 'ops_admin_uid',
    email: 'ops.admin@sanayee.test',
    displayName: 'Ops Admin',
    role: 'ADMIN',
    accountStatus: 'ACTIVE',
    adminRole: 'ADMIN',
    emailVerified: true,
    createdAt: ts,
    updatedAt: ts,
  });

  engine.seed('admins/reviewer_uid', {
    uid: 'reviewer_uid',
    email: 'reviewer@sanayee.test',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    assignedBy: 'founder_uid',
    createdAt: ts,
    updatedAt: ts,
  });
  engine.seed('users/reviewer_uid', {
    uid: 'reviewer_uid',
    email: 'reviewer@sanayee.test',
    displayName: 'Profile Reviewer',
    role: 'ADMIN',
    accountStatus: 'ACTIVE',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    emailVerified: true,
    createdAt: ts,
    updatedAt: ts,
  });

  engine.seed('users/cust_1', {
    uid: 'cust_1',
    email: 'cust1@sanayee.test',
    displayName: 'Nadia Customer',
    role: 'CUSTOMER',
    customerEnabled: true,
    providerEnabled: false,
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    defaultRegionId: 'reg_maadi',
    defaultAddress: '9 Maadi Corniche',
    emailVerified: true,
    createdAt: ts,
    updatedAt: ts,
  });
  engine.seed('users/cust_1/private/info', {
    uid: 'cust_1',
    phone: '+201001112233',
    defaultRegionId: 'reg_maadi',
    defaultAddress: '9 Maadi Corniche',
    updatedAt: ts,
  });
  engine.seed('wallets/cust_1', {
    ownerId: 'cust_1',
    currency: 'EGP',
    bookBalance: 500,
    reservedBalance: 0,
    availableBalance: 500,
    updatedAt: ts,
  });

  engine.seed('users/prov_1', {
    uid: 'prov_1',
    email: 'prov1@sanayee.test',
    displayName: 'Hassan Provider',
    role: 'PROVIDER',
    customerEnabled: true,
    providerEnabled: true,
    accountStatus: 'ACTIVE',
    kycStatus: 'APPROVED',
    profileReviewStatus: 'APPROVED',
    reviewVersion: 1,
    reviewRound: 1,
    isAvailable: true,
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    lat: 29.9602,
    lng: 31.2569,
    customMatchRadiusMeters: 3000,
    emailVerified: true,
    createdAt: ts,
    updatedAt: ts,
  });
  engine.seed('users/prov_1/private/info', {
    uid: 'prov_1',
    phone: '+201009998877',
    email: 'prov1@sanayee.test',
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: [],
    workRegionIds: ['reg_maadi'],
    baseAddress: 'Maadi Square',
    nationalIdFrontUrl: 'users/prov_1/kyc/front.jpg',
    nationalIdBackUrl: 'users/prov_1/kyc/back.jpg',
    updatedAt: ts,
  });
  engine.seed('wallets/prov_1', {
    ownerId: 'prov_1',
    currency: 'EGP',
    bookBalance: 500,
    reservedBalance: 0,
    availableBalance: 500,
    updatedAt: ts,
  });

  // Pending KYC provider for PROFILE_REVIEW_ADMIN tests
  engine.seed('users/prov_pending', {
    uid: 'prov_pending',
    email: 'prov.pending@sanayee.test',
    displayName: 'Mona Pending Provider',
    role: 'PROVIDER',
    customerEnabled: true,
    providerEnabled: true,
    accountStatus: 'ACTIVE',
    kycStatus: 'PENDING_REVIEW',
    profileReviewStatus: 'PENDING_REVIEW',
    reviewVersion: 1,
    reviewRound: 1,
    isAvailable: false,
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    lat: 29.9602,
    lng: 31.2569,
    customMatchRadiusMeters: 2500,
    emailVerified: true,
    createdAt: ts,
    updatedAt: ts,
  });
  engine.seed('users/prov_pending/private/info', {
    uid: 'prov_pending',
    phone: '+201005556677',
    email: 'prov.pending@sanayee.test',
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: [],
    workRegionIds: ['reg_maadi'],
    baseAddress: 'Degla, Maadi',
    nationalIdFrontUrl: 'users/prov_pending/kyc/front.jpg',
    nationalIdBackUrl: 'users/prov_pending/kyc/back.jpg',
    updatedAt: ts,
  });

  engine.seed('platform_settings/global', {
    jobOpenWindowMinutes: 30,
    communicationWindowHours: 48,
    minTopUpEgp: 20,
    defaultCustomerFeeEgp: 15,
    defaultProviderFeeEgp: 25,
    defaultCommercialFeeEgp: 30,
    updatedAt: ts,
  });

  const tokens: Record<string, VerifiedFirebaseIdToken> = {
    'tok-founder': {
      uid: 'founder_uid',
      email: FOUNDER_SUPER_ADMIN_EMAIL,
      email_verified: true,
      name: 'Platform Founder',
    },
    'tok-admin': {
      uid: 'ops_admin_uid',
      email: 'ops.admin@sanayee.test',
      email_verified: true,
      name: 'Ops Admin',
    },
    'tok-reviewer': {
      uid: 'reviewer_uid',
      email: 'reviewer@sanayee.test',
      email_verified: true,
      name: 'Profile Reviewer',
    },
    'tok-cust': {
      uid: 'cust_1',
      email: 'cust1@sanayee.test',
      email_verified: true,
      name: 'Nadia Customer',
    },
    'tok-prov': {
      uid: 'prov_1',
      email: 'prov1@sanayee.test',
      email_verified: true,
      name: 'Hassan Provider',
    },
  };

  const verifier: FirebaseIdTokenVerifier = {
    async verifyIdToken(idToken: string): Promise<VerifiedFirebaseIdToken> {
      const m = tokens[idToken];
      if (!m) throw new Error('Invalid token');
      return m;
    },
  };

  const bearerResolver = createFirebaseBearerActorResolver({ verifier });
  const persistence = new FirestoreProfileReviewPersistenceAdapter({ db });
  const adminOps = new FirestoreAdminOperationsAdapter({ db });
  const adminService = new ProfileReviewAdminService({ persistence, adminOps });
  const adminRouter = createAdminRouter(adminService, { resolveActor: bearerResolver });

  const accountService = new FirestoreAccountService({ db: db as never });
  const meRouter = createMeRouter(accountService, { resolveActor: bearerResolver });

  const jobService = new FirestoreJobService({ db: db as never });
  const jobsRouter = createJobsRouter(jobService, { resolveActor: bearerResolver });

  const paymentService = new PaymobPaymentService();
  const app = createApiApp(paymentService, {
    adminRouter,
    meRouter,
    jobsRouter,
    marketplaceConfigProvider: () => accountService.getPublicMarketplaceConfig(),
    securityOptions: {
      rateLimitOverrides: {
        admin: { windowMs: 60_000, maxPerIdentity: 500, maxPerIp: 500 },
        me: { windowMs: 60_000, maxPerIdentity: 500, maxPerIp: 500 },
      },
    },
  });

  return { engine, db, app, accountService, adminService, adminOps, jobService };
}

test('Priority 1 Boundary: Category deletion scan paginates past >500 users and >100 jobs with zero blind spots', async () => {
  const { engine, app } = buildClosureHarness();
  const ts = new Date('2026-12-15T10:00:00.000Z');

  // Seed two custom categories
  engine.seed('categories/cat_beyond_500_prov', {
    id: 'cat_beyond_500_prov',
    slug: 'beyond-500-prov',
    nameAr: 'فئة اختبار ٥٠٠ مزود',
    nameEn: 'Beyond 500 Providers',
    parentId: null,
    activityApplicability: 'BOTH',
    isActive: true,
    openWindowMinutes: null,
  });
  engine.seed('categories/cat_beyond_100_jobs', {
    id: 'cat_beyond_100_jobs',
    slug: 'beyond-100-jobs',
    nameAr: 'فئة اختبار ١٠٠ طلب',
    nameEn: 'Beyond 100 Jobs',
    parentId: null,
    activityApplicability: 'BOTH',
    isActive: true,
    openWindowMinutes: null,
  });

  // Seed 520 customer/provider records with the referencing provider intentionally beyond doc #500
  for (let i = 1; i <= 520; i += 1) {
    const uid = `u_bulk_${String(i).padStart(4, '0')}`;
    const isTarget = i === 515;
    engine.seed(`users/${uid}`, {
      uid,
      email: `${uid}@sanayee.test`,
      displayName: `Bulk User ${i}`,
      role: isTarget ? 'PROVIDER' : 'CUSTOMER',
      providerEnabled: isTarget,
      accountStatus: 'ACTIVE',
      createdAt: ts,
      updatedAt: ts,
    });
    engine.seed(`users/${uid}/private/info`, {
      uid,
      primaryCategoryId: isTarget ? 'cat_beyond_500_prov' : 'cat_plumbing',
      secondaryCategoryIds: [],
      workRegionIds: ['reg_maadi'],
      updatedAt: ts,
    });
  }

  // Seed 120 jobs referencing cat_beyond_100_jobs (beyond old limit(100))
  for (let j = 1; j <= 120; j += 1) {
    const jobId = `job_bulk_${String(j).padStart(4, '0')}`;
    engine.seed(`jobs/${jobId}`, {
      id: jobId,
      customerId: 'cust_1',
      craftId: 'cat_beyond_100_jobs',
      activityType: 'SERVICES',
      regionId: 'reg_maadi',
      status: 'COMPLETED',
      createdAt: ts,
      updatedAt: ts,
    });
  }

  await withServer(app, async (baseUrl) => {
    const provRefs = await fetch(
      `${baseUrl}/api/admin/categories/cat_beyond_500_prov/references`,
      { headers: { Authorization: 'Bearer tok-founder' } }
    );
    assert.equal(provRefs.status, 200);
    const provBody = (await provRefs.json()) as {
      references: { providersPrimary: number; total: number };
    };
    assert.equal(provBody.references.providersPrimary, 1);
    assert.equal(provBody.references.total, 1);

    const delProvCat = await fetch(
      `${baseUrl}/api/admin/categories/cat_beyond_500_prov`,
      {
        method: 'DELETE',
        headers: { Authorization: 'Bearer tok-founder' },
      }
    );
    assert.equal(delProvCat.status, 409);
    const delProvJson = (await delProvCat.json()) as { code: string };
    assert.equal(delProvJson.code, 'CATEGORY_HAS_REFERENCES');

    const jobRefs = await fetch(
      `${baseUrl}/api/admin/categories/cat_beyond_100_jobs/references`,
      { headers: { Authorization: 'Bearer tok-founder' } }
    );
    assert.equal(jobRefs.status, 200);
    const jobBody = (await jobRefs.json()) as {
      references: { jobs: number; total: number };
    };
    assert.equal(jobBody.references.jobs, 120);
    assert.equal(jobBody.references.total, 120);

    const delJobCat = await fetch(
      `${baseUrl}/api/admin/categories/cat_beyond_100_jobs`,
      {
        method: 'DELETE',
        headers: { Authorization: 'Bearer tok-founder' },
      }
    );
    assert.equal(delJobCat.status, 409);
    const delJobJson = (await delJobCat.json()) as { code: string };
    assert.equal(delJobJson.code, 'CATEGORY_HAS_REFERENCES');
  });
});

test('Priority 1 Fail-Closed: Reference scan error aborts hard delete cleanly (503) and releases lock', async () => {
  let injectScanFailure = true;

  const { engine, app } = buildClosureHarness({
    wrapDb: (inner) => {
      const proxy: ProfileReviewFirestoreClient = {
        doc: (p) => inner.doc(p),
        getAll: (...refs) => inner.getAll(...refs),
        runTransaction: (fn) => inner.runTransaction(fn as never),
        collectionGroup: (id) => inner.collectionGroup(id),
        collection: (collectionPath: string) => {
          const base = inner.collection(collectionPath);
          if (collectionPath !== 'jobs') return base;
          const wrapQuery = (q: ReturnType<typeof inner.collection>) => ({
            where: (f: string, op: '==' | 'in' | '<=' | '>=' | '<' | '>', v: unknown) =>
              wrapQuery(q.where(f, op, v) as never),
            orderBy: (f: string, dir?: 'asc' | 'desc') =>
              wrapQuery((q.orderBy ? q.orderBy(f, dir) : q) as never),
            startAfter: (...vals: unknown[]) =>
              wrapQuery((q.startAfter ? q.startAfter(...vals) : q) as never),
            limit: (n: number) => wrapQuery((q.limit ? q.limit(n) : q) as never),
            count: () => (q.count ? q.count() : { get: async () => ({ data: () => ({ count: 0 }) }) }),
            get: async () => {
              if (injectScanFailure) {
                throw new Error('SIMULATED_SCAN_NETWORK_DROP');
              }
              return q.get();
            },
          });
          return wrapQuery(base);
        },
      };
      return proxy;
    },
  });

  engine.seed('categories/cat_scan_fail', {
    id: 'cat_scan_fail',
    slug: 'cat-scan-fail',
    nameAr: 'فئة فشل الفحص',
    nameEn: 'Scan Failure Cat',
    parentId: null,
    activityApplicability: 'BOTH',
    isActive: true,
    openWindowMinutes: null,
  });

  await withServer(app, async (baseUrl) => {
    const failedDelete = await fetch(`${baseUrl}/api/admin/categories/cat_scan_fail`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer tok-founder' },
    });
    assert.equal(failedDelete.status, 503);
    const failedBody = (await failedDelete.json()) as { code: string };
    assert.equal(failedBody.code, 'CATEGORY_REFERENCE_SCAN_FAILED');

    // Category must remain intact and NOT tombstoned
    const catSnap = await engine.doc('categories/cat_scan_fail').get();
    assert.equal(catSnap.exists, true);
    const tombSnap = await engine.doc('platform_settings/category_tombstones').get();
    const deletedIds = (tombSnap.data()?.deletedIds as string[] | undefined) ?? [];
    assert.equal(deletedIds.includes('cat_scan_fail'), false);

    // Lock must be cleanly released so writers & recovery delete succeed once transient failure clears
    const lockSnap = await engine.doc('category_deletion_locks/cat_scan_fail').get();
    assert.equal(lockSnap.data()?.status, 'RELEASED');

    injectScanFailure = false;
    const retryDelete = await fetch(`${baseUrl}/api/admin/categories/cat_scan_fail`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer tok-founder' },
    });
    assert.equal(retryDelete.status, 200);
    const retryBody = (await retryDelete.json()) as { action: string };
    assert.equal(retryBody.action, 'DELETED');
  });
});

test('Priority 1 Concurrency & Lock Guards: Concurrent writers and active deletion locks prevent dangling category references', async () => {
  // Part A: Explicit lock rejection across all category-referencing writers
  const { engine: lockEngine, app: lockApp } = buildClosureHarness();
  const ts = new Date('2026-12-15T10:00:00.000Z');
  lockEngine.seed('categories/cat_locked', {
    id: 'cat_locked',
    slug: 'cat-locked',
    nameAr: 'فئة مقفولة',
    nameEn: 'Locked Category',
    parentId: null,
    activityApplicability: 'BOTH',
    isActive: true,
    openWindowMinutes: null,
  });
  lockEngine.seed('category_deletion_locks/cat_locked', {
    categoryId: 'cat_locked',
    status: 'DELETING',
    lockToken: 'lock_test_token',
    actorId: 'founder_uid',
    expiresAtEpochMs: Date.now() + 60_000,
    updatedAt: ts,
  });

  await withServer(lockApp, async (baseUrl) => {
    const call = async (token: string, method: 'POST' | 'PATCH' | 'DELETE', p: string, body?: unknown) => {
      const res = await fetch(`${baseUrl}${p}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    const jobPub = await call('tok-cust', 'POST', '/api/jobs/publish', {
      craftId: 'cat_locked',
      activityType: 'SERVICES',
      regionId: 'reg_maadi',
      title: 'سباكة مقفولة',
      description: 'اختبار قفل الحذف عند نشر الطلب',
      lat: 29.9602,
      lng: 31.2569,
      idempotencyKey: 'lock-job-1',
    });
    assert.equal(jobPub.status, 409);
    assert.equal(jobPub.json.code, 'CATEGORY_DELETION_IN_PROGRESS');

    const jobDraft = await call('tok-cust', 'POST', '/api/jobs/drafts', {
      craftId: 'cat_locked',
      activityType: 'SERVICES',
      regionId: 'reg_maadi',
      title: 'مسودة مقفولة',
      description: 'اختبار قفل الحذف للمسودة',
    });
    assert.equal(jobDraft.status, 409);
    assert.equal(jobDraft.json.code, 'CATEGORY_DELETION_IN_PROGRESS');

    const catReq = await call('tok-prov', 'POST', '/api/me/category-requests', {
      requestType: 'ADD_SECONDARY',
      targetCategoryId: 'cat_locked',
      reason: 'محاولة أثناء الحذف',
    });
    assert.equal(catReq.status, 409);
    assert.equal(catReq.json.code, 'CATEGORY_DELETION_IN_PROGRESS');

    const svcToggle = await call('tok-prov', 'POST', '/api/me/services/svc_lock_1', {
      categoryId: 'cat_locked',
      titleAr: 'خدمة أثناء الحذف',
      titleEn: 'Locked Service',
      activityType: 'SERVICES',
      isActive: true,
    });
    assert.equal(svcToggle.status, 409);
    assert.equal(svcToggle.json.code, 'CATEGORY_DELETION_IN_PROGRESS');

    const provActivate = await call('tok-cust', 'POST', '/api/me/provider/activate', {
      displayName: 'New Lock Prov',
      phone: '+201009998811',
      baseAddress: 'Maadi',
      primaryCategoryId: 'cat_locked',
      workRegionIds: ['reg_maadi'],
      providerType: 'CRAFTSMAN',
      activityType: 'SERVICES',
      lat: 29.9602,
      lng: 31.2569,
      nationalIdFrontUrl: 'users/cust_1/kyc/f.jpg',
      nationalIdBackUrl: 'users/cust_1/kyc/b.jpg',
    });
    assert.equal(provActivate.status, 409);
    assert.equal(provActivate.json.code, 'CATEGORY_DELETION_IN_PROGRESS');

    const feeSet = await call('tok-admin', 'POST', '/api/admin/fees', {
      side: 'CUSTOMER',
      scope: 'CATEGORY_OVERRIDE',
      categoryId: 'cat_locked',
      amountEgp: 44,
    });
    assert.equal(feeSet.status, 409);
    assert.equal(feeSet.json.code, 'CATEGORY_DELETION_IN_PROGRESS');
  });

  // Part B: Real concurrent race rounds with async DB I/O yields (zero TOCTOU invariant)
  for (let round = 0; round < 6; round += 1) {
    const { engine, app } = buildClosureHarness({ yieldEveryOperation: true });
    const raceCatId = `cat_race_${round}`;
    engine.seed(`categories/${raceCatId}`, {
      id: raceCatId,
      slug: `cat-race-${round}`,
      nameAr: `فئة سباق ${round}`,
      nameEn: `Race Cat ${round}`,
      parentId: null,
      activityApplicability: 'BOTH',
      isActive: true,
      openWindowMinutes: null,
    });

    await withServer(app, async (baseUrl) => {
      const api = async (
        token: string,
        method: 'POST' | 'DELETE',
        p: string,
        body?: unknown
      ) => {
        const res = await fetch(`${baseUrl}${p}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, json: (await res.json()) as Record<string, unknown> };
      };

      const [delRes, jobRes, svcRes, reqRes, feeRes] = await Promise.all([
        api('tok-founder', 'DELETE', `/api/admin/categories/${raceCatId}`),
        api('tok-cust', 'POST', '/api/jobs/publish', {
          craftId: raceCatId,
          activityType: 'SERVICES',
          regionId: 'reg_maadi',
          title: `سباق ${round}`,
          description: 'اختبار التزامن بين الحذف وإنشاء طلب',
          lat: 29.9602,
          lng: 31.2569,
          idempotencyKey: `race-job-${round}`,
        }),
        api('tok-prov', 'POST', `/api/me/services/svc_race_${round}`, {
          categoryId: raceCatId,
          titleAr: `خدمة سباق ${round}`,
          titleEn: `Race Service ${round}`,
          activityType: 'SERVICES',
          isActive: true,
        }),
        api('tok-prov', 'POST', '/api/me/category-requests', {
          requestType: 'ADD_SECONDARY',
          targetCategoryId: raceCatId,
          reason: 'اختبار سباق التزامن',
        }),
        api('tok-admin', 'POST', '/api/admin/fees', {
          side: 'CUSTOMER',
          scope: 'CATEGORY_OVERRIDE',
          categoryId: raceCatId,
          amountEgp: 45,
        }),
      ]);

      const jobsSnap = await engine.collection('jobs').where('craftId', '==', raceCatId).get();
      const svcsSnap = await engine
        .collection('provider_services')
        .where('categoryId', '==', raceCatId)
        .get();
      const reqsSnap = await engine
        .collection('category_requests')
        .where('targetCategoryId', '==', raceCatId)
        .get();
      const feesSnap = await engine
        .collection('fee_configs')
        .where('categoryId', '==', raceCatId)
        .get();
      const totalCreatedRefs =
        jobsSnap.docs.length +
        svcsSnap.docs.length +
        reqsSnap.docs.length +
        feesSnap.docs.length;

      if (delRes.status === 200) {
        assert.equal(delRes.json.action, 'DELETED');
        assert.equal(
          totalCreatedRefs,
          0,
          `Invariant broken on round ${round}: category was deleted while ${totalCreatedRefs} referencing doc(s) exist`
        );
        for (const writer of [jobRes, svcRes, reqRes, feeRes]) {
          assert.ok(
            writer.status === 409 || writer.status === 404,
            `Writer after/during deletion should return 409 or 404, got ${writer.status} (${JSON.stringify(writer.json)})`
          );
        }
      } else {
        assert.equal(delRes.status, 409);
        assert.equal(delRes.json.code, 'CATEGORY_HAS_REFERENCES');
        assert.ok(totalCreatedRefs >= 1);
        const catDoc = await engine.doc(`categories/${raceCatId}`).get();
        assert.equal(catDoc.exists, true);
      }
    });
  }
});

test('Priority 2 E2E & RBAC: Provider specialty changes, reclassification decisions, 409 duplicate guards, and PROFILE_REVIEW_ADMIN scope', async () => {
  const { app } = buildClosureHarness();

  await withServer(app, async (baseUrl) => {
    const api = async (
      token: string,
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      urlPath: string,
      body?: Record<string, unknown>
    ) => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    // 1. Primary specialty change: prov_1 (cat_plumbing) -> CHANGE_PRIMARY to cat_electrical, retainOldPrimaryAsSecondary=true
    const primaryReqRes = await api('tok-prov', 'POST', '/api/me/category-requests', {
      requestType: 'CHANGE_PRIMARY',
      targetCategoryId: 'cat_electrical',
      retainOldPrimaryAsSecondary: true,
      reason: 'التخصص الأساسي الآن أعمال الكهرباء مع الاحتفاظ بالسباكة كفرعي',
    });
    assert.equal(primaryReqRes.status, 201);
    const primaryReqId = (
      primaryReqRes.json.data as { request: { id: string } }
    ).request.id;

    // 2. Secondary specialty change: prov_1 -> ADD_SECONDARY cat_painting
    const secondaryReqRes = await api('tok-prov', 'POST', '/api/me/category-requests', {
      requestType: 'ADD_SECONDARY',
      targetCategoryId: 'cat_painting',
      reason: 'أعمال دهانات إضافية',
    });
    assert.equal(secondaryReqRes.status, 201);
    const secondaryReqId = (
      secondaryReqRes.json.data as { request: { id: string } }
    ).request.id;

    // Admin lists pending category requests
    const listCatReqs = await api('tok-admin', 'GET', '/api/admin/category-requests');
    assert.equal(listCatReqs.status, 200);
    const listedCatReqs = listCatReqs.json.requests as Array<{ id: string }>;
    assert.ok(listedCatReqs.some((r) => r.id === primaryReqId));
    assert.ok(listedCatReqs.some((r) => r.id === secondaryReqId));

    // ADMIN approves CHANGE_PRIMARY
    const approvePrimary = await api(
      'tok-admin',
      'POST',
      `/api/admin/category-requests/${primaryReqId}/decision`,
      { approve: true, adminNote: 'Approved after experience verification' }
    );
    assert.equal(approvePrimary.status, 200);
    assert.equal((approvePrimary.json.request as { status: string }).status, 'APPROVED');

    // Duplicate/stale decision on CHANGE_PRIMARY returns 409 REQUEST_ALREADY_DECIDED
    const dupPrimaryDecision = await api(
      'tok-admin',
      'POST',
      `/api/admin/category-requests/${primaryReqId}/decision`,
      { approve: false }
    );
    assert.equal(dupPrimaryDecision.status, 409);
    assert.equal(dupPrimaryDecision.json.code, 'REQUEST_ALREADY_DECIDED');

    // ADMIN rejects ADD_SECONDARY
    const rejectSecondary = await api(
      'tok-admin',
      'POST',
      `/api/admin/category-requests/${secondaryReqId}/decision`,
      { approve: false, adminNote: 'Need painting portfolio first' }
    );
    assert.equal(rejectSecondary.status, 200);
    assert.equal((rejectSecondary.json.request as { status: string }).status, 'REJECTED');

    // Duplicate/stale decision on ADD_SECONDARY returns 409 REQUEST_ALREADY_DECIDED
    const dupSecondaryDecision = await api(
      'tok-admin',
      'POST',
      `/api/admin/category-requests/${secondaryReqId}/decision`,
      { approve: true }
    );
    assert.equal(dupSecondaryDecision.status, 409);
    assert.equal(dupSecondaryDecision.json.code, 'REQUEST_ALREADY_DECIDED');

    // Verify read-after-write via GET /api/me/state
    const stateAfterCats = await api('tok-prov', 'GET', '/api/me/state');
    assert.equal(stateAfterCats.status, 200);
    const provSnapAfterCats = (
      stateAfterCats.json.data as {
        account: {
          providerProfile: { primaryCategoryId: string; secondaryCategoryIds: string[] };
        };
      }
    ).account.providerProfile;
    assert.equal(provSnapAfterCats.primaryCategoryId, 'cat_electrical');
    assert.deepEqual(provSnapAfterCats.secondaryCategoryIds, ['cat_plumbing']);

    // Switch back primary to cat_plumbing (BOTH) cleanly or test reclassification on BOTH category:
    // First approve CHANGE_PRIMARY back to cat_plumbing so provider can reclassify to HYBRID / BOTH
    const backToPlumbing = await api('tok-prov', 'POST', '/api/me/category-requests', {
      requestType: 'CHANGE_PRIMARY',
      targetCategoryId: 'cat_plumbing',
      retainOldPrimaryAsSecondary: false,
      reason: 'العودة لتخصص السباكة وفتح معرض أدوات صحية',
    });
    assert.equal(backToPlumbing.status, 201);
    const backReqId = (backToPlumbing.json.data as { request: { id: string } }).request.id;
    const approveBack = await api(
      'tok-admin',
      'POST',
      `/api/admin/category-requests/${backReqId}/decision`,
      { approve: true }
    );
    assert.equal(approveBack.status, 200);

    // 3. Reclassification: provider submits HYBRID / BOTH with storefront photo -> ADMIN approves
    const reclassSubmit = await api('tok-prov', 'POST', '/api/me/reclassifications', {
      targetProviderType: 'HYBRID',
      targetActivityType: 'BOTH',
      reason: 'امتلك معرض أدوات صحية بجانب خدمات التركيب',
      storefrontPhotoUrl: 'users/prov_1/storefront/main_shop.jpg',
    });
    assert.equal(reclassSubmit.status, 201);
    const reclassId = (reclassSubmit.json.data as { request: { id: string } }).request.id;

    const listReclass = await api('tok-admin', 'GET', '/api/admin/reclassifications');
    assert.equal(listReclass.status, 200);
    assert.ok(
      (listReclass.json.requests as Array<{ id: string }>).some((r) => r.id === reclassId)
    );

    const approveReclass = await api(
      'tok-admin',
      'POST',
      `/api/admin/reclassifications/${reclassId}/decision`,
      { approve: true, adminNote: 'Storefront verified' }
    );
    assert.equal(approveReclass.status, 200);
    assert.equal((approveReclass.json.request as { status: string }).status, 'APPROVED');

    const dupReclassDecision = await api(
      'tok-admin',
      'POST',
      `/api/admin/reclassifications/${reclassId}/decision`,
      { approve: false }
    );
    assert.equal(dupReclassDecision.status, 409);
    assert.equal(dupReclassDecision.json.code, 'REQUEST_ALREADY_DECIDED');

    const stateAfterReclass = await api('tok-prov', 'GET', '/api/me/state');
    assert.equal(stateAfterReclass.status, 200);
    const provAfterReclass = (
      stateAfterReclass.json.data as {
        account: { providerProfile: { providerType: string; activityType: string } };
      }
    ).account.providerProfile;
    assert.equal(provAfterReclass.providerType, 'HYBRID');
    assert.equal(provAfterReclass.activityType, 'BOTH');

    // Submit a second reclassification and ADMIN rejects it -> classification remains HYBRID / BOTH
    const reclassSubmit2 = await api('tok-prov', 'POST', '/api/me/reclassifications', {
      targetProviderType: 'SHOP_STORE',
      targetActivityType: 'PRODUCTS_AND_GOODS',
      reason: 'التحويل إلى بيع منتجات فقط',
    });
    assert.equal(reclassSubmit2.status, 201);
    const reclassId2 = (reclassSubmit2.json.data as { request: { id: string } }).request.id;

    const rejectReclass2 = await api(
      'tok-admin',
      'POST',
      `/api/admin/reclassifications/${reclassId2}/decision`,
      { approve: false, adminNote: 'Keep hybrid service eligibility' }
    );
    assert.equal(rejectReclass2.status, 200);
    assert.equal((rejectReclass2.json.request as { status: string }).status, 'REJECTED');

    const dupReclass2 = await api(
      'tok-admin',
      'POST',
      `/api/admin/reclassifications/${reclassId2}/decision`,
      { approve: true }
    );
    assert.equal(dupReclass2.status, 409);
    assert.equal(dupReclass2.json.code, 'REQUEST_ALREADY_DECIDED');

    const stateAfterReject = await api('tok-prov', 'GET', '/api/me/state');
    const provAfterReject = (
      stateAfterReject.json.data as {
        account: { providerProfile: { providerType: string; activityType: string } };
      }
    ).account.providerProfile;
    assert.equal(provAfterReject.providerType, 'HYBRID');
    assert.equal(provAfterReject.activityType, 'BOTH');

    // 4. PROFILE_REVIEW_ADMIN Backend RBAC Enforcement Matrix
    // Allowed: /profiles list, details, notes, KYC review decision
    const revList = await api('tok-reviewer', 'GET', '/api/admin/profiles');
    assert.equal(revList.status, 200);

    const revDetail = await api('tok-reviewer', 'GET', '/api/admin/profiles/prov_pending');
    assert.equal(revDetail.status, 200);

    const revNote = await api('tok-reviewer', 'POST', '/api/admin/profiles/prov_pending/notes', {
      profileType: 'PROVIDER',
      note: 'Checked national ID clarity for pending provider.',
    });
    assert.equal(revNote.status, 201);

    const revDecide = await api(
      'tok-reviewer',
      'POST',
      '/api/admin/profiles/prov_pending/decision',
      {
        profileType: 'PROVIDER',
        decisionType: 'APPROVED',
        expectedVersion: 1,
        idempotencyKey: 'rev-approve-prov-pending-1',
      }
    );
    assert.equal(revDecide.status, 200);

    // Strictly Forbidden (403) for PROFILE_REVIEW_ADMIN on all operations outside profile KYC review
    const forbiddenChecks: Array<{
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
      path: string;
      body?: Record<string, unknown>;
    }> = [
      { method: 'GET', path: '/api/admin/category-requests' },
      {
        method: 'POST',
        path: `/api/admin/category-requests/${primaryReqId}/decision`,
        body: { approve: true },
      },
      { method: 'GET', path: '/api/admin/reclassifications' },
      {
        method: 'POST',
        path: `/api/admin/reclassifications/${reclassId}/decision`,
        body: { approve: true },
      },
      {
        method: 'POST',
        path: '/api/admin/reclassifications/initiate',
        body: {
          providerId: 'prov_1',
          targetProviderType: 'CRAFTSMAN',
          targetActivityType: 'SERVICES',
          reason: 'Unauthorized initiate',
        },
      },
      { method: 'GET', path: '/api/admin/categories' },
      {
        method: 'POST',
        path: '/api/admin/categories',
        body: { nameAr: 'غير مصرح', nameEn: 'Unauthorized', activityApplicability: 'SERVICES' },
      },
      {
        method: 'PATCH',
        path: '/api/admin/categories/cat_plumbing',
        body: { nameEn: 'Tampered' },
      },
      { method: 'DELETE', path: '/api/admin/categories/cat_plumbing' },
      {
        method: 'POST',
        path: '/api/admin/fees',
        body: { side: 'CUSTOMER', scope: 'GENERAL_DEFAULT', amountEgp: 99 },
      },
      { method: 'GET', path: '/api/admin/reviews' },
      {
        method: 'POST',
        path: '/api/admin/accounts/status',
        body: { targetUserId: 'prov_1', nextStatus: 'SUSPENDED', reason: 'Unauthorized' },
      },
      { method: 'GET', path: '/api/admin/audit-logs' },
      { method: 'GET', path: '/api/admin/roles' },
    ];

    for (const check of forbiddenChecks) {
      const res = await api('tok-reviewer', check.method, check.path, check.body);
      assert.equal(
        res.status,
        403,
        `Expected 403 for PROFILE_REVIEW_ADMIN on ${check.method} ${check.path}, got ${res.status}`
      );
    }
  });
});

test('Lock Hygiene: 30s TTL recovers abandoned locks and blocks stale lock owner from committing Phase 3 after expiry', async () => {
  // 1. Abandoned lock whose 30s TTL has already expired recovers cleanly on retry
  const { engine: abandonedEngine, app: abandonedApp } = buildClosureHarness();
  abandonedEngine.seed('categories/cat_abandoned', {
    id: 'cat_abandoned',
    slug: 'cat-abandoned',
    nameAr: 'فئة متروكة',
    nameEn: 'Abandoned Lock Cat',
    parentId: null,
    activityApplicability: 'SERVICES',
    isActive: true,
    openWindowMinutes: null,
  });
  abandonedEngine.seed('category_deletion_locks/cat_abandoned', {
    categoryId: 'cat_abandoned',
    status: 'DELETING',
    lockToken: 'crashed_process_token',
    actorId: 'founder_uid',
    expiresAtEpochMs: Date.now() - 5_000,
    updatedAt: new Date('2026-12-15T10:00:00.000Z'),
  });

  await withServer(abandonedApp, async (baseUrl) => {
    const recoveryDel = await fetch(`${baseUrl}/api/admin/categories/cat_abandoned`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer tok-founder' },
    });
    assert.equal(recoveryDel.status, 200);
    const body = (await recoveryDel.json()) as { action: string };
    assert.equal(body.action, 'DELETED');
  });

  // 2. Stale lock owner whose 30s TTL expired before Phase 3 commit is rejected with 409 CATEGORY_DELETION_LOCK_LOST
  let simulatedTimeMs = Date.UTC(2026, 11, 15, 12, 0, 0);
  const originalDateNow = Date.now;
  try {
    let jobsQueryCalls = 0;
    const { engine: staleEngine, app: staleApp } = buildClosureHarness({
      wrapDb: (inner) => ({
        doc: (p) => inner.doc(p),
        getAll: (...refs) => inner.getAll(...refs),
        runTransaction: (fn) => inner.runTransaction(fn as never),
        collectionGroup: (id) => inner.collectionGroup(id),
        collection: (collectionPath: string) => {
          const base = inner.collection(collectionPath);
          if (collectionPath !== 'jobs') return base;
          const wrapQuery = (q: ReturnType<typeof inner.collection>) => ({
            where: (f: string, op: '==' | 'in' | '<=' | '>=' | '<' | '>', v: unknown) =>
              wrapQuery(q.where(f, op, v) as never),
            orderBy: (f: string, dir?: 'asc' | 'desc') =>
              wrapQuery((q.orderBy ? q.orderBy(f, dir) : q) as never),
            startAfter: (...vals: unknown[]) =>
              wrapQuery((q.startAfter ? q.startAfter(...vals) : q) as never),
            limit: (n: number) => wrapQuery((q.limit ? q.limit(n) : q) as never),
            count: () =>
              q.count ? q.count() : { get: async () => ({ data: () => ({ count: 0 }) }) },
            get: async () => {
              jobsQueryCalls += 1;
              // Simulate a 35-second stall during Phase 2 scan (exceeding the 30s lock TTL)
              if (jobsQueryCalls === 1) {
                simulatedTimeMs += 35_000;
              }
              return q.get();
            },
          });
          return wrapQuery(base);
        },
      }),
    });
    Date.now = () => simulatedTimeMs;

    staleEngine.seed('categories/cat_stale_ttl', {
      id: 'cat_stale_ttl',
      slug: 'cat-stale-ttl',
      nameAr: 'فئة متأخرة',
      nameEn: 'Stale TTL Cat',
      parentId: null,
      activityApplicability: 'SERVICES',
      isActive: true,
      openWindowMinutes: null,
    });

    await withServer(staleApp, async (baseUrl) => {
      const staleRes = await fetch(`${baseUrl}/api/admin/categories/cat_stale_ttl`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer tok-founder' },
      });
      assert.equal(staleRes.status, 409);
      const staleBody = (await staleRes.json()) as { code: string };
      assert.equal(staleBody.code, 'CATEGORY_DELETION_LOCK_LOST');

      // Category must NOT be deleted or tombstoned by the stale lock owner
      const catSnap = await staleEngine.doc('categories/cat_stale_ttl').get();
      assert.equal(catSnap.exists, true);
      const tombSnap = await staleEngine.doc('platform_settings/category_tombstones').get();
      const deletedIds = (tombSnap.data()?.deletedIds as string[] | undefined) ?? [];
      assert.equal(deletedIds.includes('cat_stale_ttl'), false);

      // Lock cleanup releases cleanly
      const lockSnap = await staleEngine.doc('category_deletion_locks/cat_stale_ttl').get();
      assert.equal(lockSnap.data()?.status, 'RELEASED');
    });
  } finally {
    Date.now = originalDateNow;
  }
});

