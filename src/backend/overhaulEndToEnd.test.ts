import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
import {
  filterActiveCategoriesForSelection,
  getAllowedProviderModesForCategory,
  isJobActivityAllowedForCategory,
  isProviderModeCompatibleWithCategory,
  resolveDefaultJobActivityForCategory,
} from '../domain/categories.ts';
import { isCustomFeeException } from '../domain/fees.ts';
import type { MatchFeeConfig, ServiceCategory } from '../domain/types.ts';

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

function buildTestHarness() {
  const db = new IndexValidatingFirestoreEngine();
  const ts = new Date('2026-12-15T10:00:00.000Z');

  db.seed('platform_ownership/founder', {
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

  db.seed('admins/founder_uid', {
    uid: 'founder_uid',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    assignedBy: 'founder_bootstrap',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/founder_uid', {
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

  db.seed('admins/ops_admin_uid', {
    uid: 'ops_admin_uid',
    email: 'ops.admin@sanayee.test',
    adminRole: 'ADMIN',
    status: 'ACTIVE',
    assignedBy: 'founder_uid',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/ops_admin_uid', {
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

  db.seed('admins/reviewer_uid', {
    uid: 'reviewer_uid',
    email: 'reviewer@sanayee.test',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    assignedBy: 'founder_uid',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/reviewer_uid', {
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

  db.seed('users/cust_1', {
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
  db.seed('users/cust_1/private/info', {
    uid: 'cust_1',
    phone: '+201001112233',
    defaultRegionId: 'reg_maadi',
    defaultAddress: '9 Maadi Corniche',
    updatedAt: ts,
  });
  db.seed('wallets/cust_1', {
    ownerId: 'cust_1',
    currency: 'EGP',
    bookBalance: 500,
    reservedBalance: 0,
    availableBalance: 500,
    updatedAt: ts,
  });

  db.seed('users/prov_1', {
    uid: 'prov_1',
    email: 'prov1@sanayee.test',
    displayName: 'Hassan Provider',
    role: 'PROVIDER',
    customerEnabled: true,
    providerEnabled: true,
    accountStatus: 'ACTIVE',
    kycStatus: 'APPROVED',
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
  db.seed('users/prov_1/private/info', {
    uid: 'prov_1',
    phone: '+201009998877',
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: ['cat_electrical'],
    workRegionIds: ['reg_maadi'],
    baseAddress: 'Maadi Square',
    updatedAt: ts,
  });
  db.seed('wallets/prov_1', {
    ownerId: 'prov_1',
    currency: 'EGP',
    bookBalance: 500,
    reservedBalance: 0,
    availableBalance: 500,
    updatedAt: ts,
  });

  db.seed('platform_settings/global', {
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
  const persistence = new FirestoreProfileReviewPersistenceAdapter({ db: db as never });
  const adminOps = new FirestoreAdminOperationsAdapter({ db: db as never });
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

  return { db, app, accountService, adminService, jobService };
}

test('Overhaul Domain Helpers: dynamic category behavior, mode filtering, active filter, and custom fee exception isolation', () => {
  assert.equal(isJobActivityAllowedForCategory('SERVICES', 'SERVICES'), true);
  assert.equal(isJobActivityAllowedForCategory('PRODUCTS_AND_GOODS', 'SERVICES'), false);
  assert.equal(isJobActivityAllowedForCategory('SERVICES', 'PRODUCTS_AND_GOODS'), false);
  assert.equal(isJobActivityAllowedForCategory('PRODUCTS_AND_GOODS', 'PRODUCTS_AND_GOODS'), true);
  assert.equal(isJobActivityAllowedForCategory('SERVICES', 'BOTH'), true);
  assert.equal(isJobActivityAllowedForCategory('PRODUCTS_AND_GOODS', 'BOTH'), true);

  assert.equal(resolveDefaultJobActivityForCategory('SERVICES'), 'SERVICES');
  assert.equal(resolveDefaultJobActivityForCategory('PRODUCTS_AND_GOODS'), 'PRODUCTS_AND_GOODS');
  assert.equal(resolveDefaultJobActivityForCategory('BOTH'), 'SERVICES');

  assert.deepEqual(
    getAllowedProviderModesForCategory('SERVICES').map((m) => m.providerType),
    ['CRAFTSMAN']
  );
  assert.deepEqual(
    getAllowedProviderModesForCategory('PRODUCTS_AND_GOODS').map((m) => m.providerType),
    ['SHOP_STORE']
  );
  assert.deepEqual(
    getAllowedProviderModesForCategory('BOTH').map((m) => m.providerType),
    ['CRAFTSMAN', 'SHOP_STORE', 'HYBRID']
  );

  assert.equal(isProviderModeCompatibleWithCategory('CRAFTSMAN', 'SERVICES', 'SERVICES'), true);
  assert.equal(isProviderModeCompatibleWithCategory('SHOP_STORE', 'PRODUCTS_AND_GOODS', 'SERVICES'), false);
  assert.equal(isProviderModeCompatibleWithCategory('HYBRID', 'BOTH', 'SERVICES'), false);
  assert.equal(isProviderModeCompatibleWithCategory('SHOP_STORE', 'PRODUCTS_AND_GOODS', 'PRODUCTS_AND_GOODS'), true);
  assert.equal(isProviderModeCompatibleWithCategory('CRAFTSMAN', 'SERVICES', 'PRODUCTS_AND_GOODS'), false);
  assert.equal(isProviderModeCompatibleWithCategory('HYBRID', 'BOTH', 'BOTH'), true);

  const cats: ServiceCategory[] = [
    {
      id: 'c1',
      slug: 'c1',
      nameAr: 'نشط',
      nameEn: 'Active',
      parentId: null,
      activityApplicability: 'SERVICES',
      isActive: true,
      openWindowMinutes: null,
    },
    {
      id: 'c2',
      slug: 'c2',
      nameAr: 'مؤرشف',
      nameEn: 'Archived',
      parentId: null,
      activityApplicability: 'BOTH',
      isActive: false,
      openWindowMinutes: null,
    },
  ];
  assert.deepEqual(filterActiveCategoriesForSelection(cats).map((c) => c.id), ['c1']);
  assert.deepEqual(filterActiveCategoriesForSelection(cats, 'c2').map((c) => c.id), ['c1', 'c2']);

  const defaults = { defaultCustomerFeeEgp: 15, defaultProviderFeeEgp: 25 };
  const genFee: MatchFeeConfig = {
    id: 'fee_gen_cust',
    side: 'CUSTOMER',
    scope: 'GENERAL_DEFAULT',
    categoryId: null,
    activityType: null,
    amountEgp: 15,
    updatedAt: '2026-12-15T00:00:00.000Z',
  };
  const goodsDefault: MatchFeeConfig = {
    id: 'fee_act_goods_cust',
    side: 'CUSTOMER',
    scope: 'ACTIVITY_DEFAULT',
    categoryId: null,
    activityType: 'PRODUCTS_AND_GOODS',
    amountEgp: 30,
    updatedAt: '2026-12-15T00:00:00.000Z',
  };
  const customOverride: MatchFeeConfig = {
    id: 'fee_cat_plumbing_cust',
    side: 'CUSTOMER',
    scope: 'CATEGORY_OVERRIDE',
    categoryId: 'cat_plumbing',
    activityType: null,
    amountEgp: 40,
    updatedAt: '2026-12-15T00:00:00.000Z',
  };
  assert.equal(isCustomFeeException(genFee, defaults), false);
  assert.equal(isCustomFeeException(goodsDefault, defaults), false);
  assert.equal(isCustomFeeException(customOverride, defaults), true);
});

test('Overhaul E2E: SUPER_ADMIN-only Category CRUD, 0-ref delete + tombstone vs >=1-ref 409 conflict, deactivate/reactivate, & activity enforcement', async () => {
  const { app } = buildTestHarness();

  await withServer(app, async (baseUrl) => {
    const api = async (
      token: string | null,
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
      const json = (await res.json()) as Record<string, unknown>;
      return { status: res.status, json };
    };

    // 1. Non-SUPER_ADMIN actors are strictly blocked from creating/modifying/deleting categories
    for (const badToken of ['tok-cust', 'tok-prov', 'tok-reviewer', 'tok-admin']) {
      const createRes = await api(badToken, 'POST', '/api/admin/categories', {
        nameAr: 'اختبار غير مصرح',
        nameEn: 'Unauthorized Category',
        activityApplicability: 'SERVICES',
      });
      assert.equal(createRes.status, 403, `Expected 403 for ${badToken} on category create`);
      if (badToken === 'tok-admin') {
        assert.equal(createRes.json.code, 'SUPER_ADMIN_REQUIRED');
      }

      const patchRes = await api(badToken, 'PATCH', '/api/admin/categories/cat_plumbing', {
        nameAr: 'تعديل',
      });
      assert.equal(patchRes.status, 403);

      const delRes = await api(badToken, 'DELETE', '/api/admin/categories/cat_plumbing');
      assert.equal(delRes.status, 403);
    }

    // 2. SUPER_ADMIN creates unreferenced category -> edits -> inspects 0 refs -> hard deletes -> tombstoned
    const createSpare = await api('tok-founder', 'POST', '/api/admin/categories', {
      id: 'cat_temp_spare',
      nameAr: 'قطع غيار مؤقتة',
      nameEn: 'Temp Spare Parts',
      activityApplicability: 'PRODUCTS_AND_GOODS',
      openWindowMinutes: 25,
    });
    assert.equal(createSpare.status, 201);
    assert.equal((createSpare.json.category as { id: string }).id, 'cat_temp_spare');

    const patchSpare = await api('tok-founder', 'PATCH', '/api/admin/categories/cat_temp_spare', {
      nameAr: 'قطع غيار سيارات محدثة',
      openWindowMinutes: 35,
    });
    assert.equal(patchSpare.status, 200);
    assert.equal((patchSpare.json.category as { nameAr: string }).nameAr, 'قطع غيار سيارات محدثة');

    const refZero = await api('tok-founder', 'GET', '/api/admin/categories/cat_temp_spare/references');
    assert.equal(refZero.status, 200);
    assert.equal((refZero.json.references as { total: number }).total, 0);

    const hardDelete = await api('tok-founder', 'DELETE', '/api/admin/categories/cat_temp_spare');
    assert.equal(hardDelete.status, 200);
    assert.equal(hardDelete.json.action, 'DELETED');

    const pubAfterDelete = await api(null, 'GET', '/api/marketplace/config');
    assert.equal(pubAfterDelete.status, 200);
    const pubCats = (pubAfterDelete.json.data as { categories: ServiceCategory[] }).categories;
    assert.equal(pubCats.some((c) => c.id === 'cat_temp_spare'), false);

    // 3. SUPER_ADMIN creates cat_smart_home (BOTH); Customer publishes PRODUCTS_AND_GOODS job -> 409 delete conflict -> deactivate preserves history & blocks new requests -> reactivate works
    const createSmart = await api('tok-founder', 'POST', '/api/admin/categories', {
      id: 'cat_smart_home',
      nameAr: 'الأنظمة الذكية',
      nameEn: 'Smart Home Systems',
      activityApplicability: 'BOTH',
    });
    assert.equal(createSmart.status, 201);

    // Enforcement: cannot publish PRODUCTS_AND_GOODS on SERVICES-only category cat_carpentry
    const mismatchJob = await api('tok-cust', 'POST', '/api/jobs/publish', {
      craftId: 'cat_carpentry',
      activityType: 'PRODUCTS_AND_GOODS',
      regionId: 'reg_maadi',
      title: 'شراء أخشاب',
      description: 'مطلوب شراء أخشاب فقط',
      lat: 29.9602,
      lng: 31.2569,
      idempotencyKey: 'overhaul-mismatch-1',
    });
    assert.equal(mismatchJob.status, 400);
    assert.equal(mismatchJob.json.code, 'CATEGORY_ACTIVITY_MISMATCH');

    // Seed category cat_plumbing is BOTH and accepts PRODUCTS_AND_GOODS as well as SERVICES
    const plumbingGoodsJob = await api('tok-cust', 'POST', '/api/jobs/publish', {
      craftId: 'cat_plumbing',
      activityType: 'PRODUCTS_AND_GOODS',
      regionId: 'reg_maadi',
      title: 'شراء خلاط مياه وسيفون',
      description: 'مطلوب توريد أدوات سباكة للمطبخ',
      lat: 29.9602,
      lng: 31.2569,
      idempotencyKey: 'overhaul-plumbing-goods-1',
    });
    assert.equal(plumbingGoodsJob.status, 201);

    // Publishing PRODUCTS_AND_GOODS on BOTH category cat_smart_home succeeds
    const validSmartJob = await api('tok-cust', 'POST', '/api/jobs/publish', {
      craftId: 'cat_smart_home',
      activityType: 'PRODUCTS_AND_GOODS',
      regionId: 'reg_maadi',
      title: 'شراء حساس إضاءة ذكي',
      description: 'تركيب أو شراء حساس حركة للإنارة',
      lat: 29.9602,
      lng: 31.2569,
      idempotencyKey: 'overhaul-smart-1',
    });
    assert.equal(validSmartJob.status, 201);

    // Hard delete on referenced category returns 409 CATEGORY_HAS_REFERENCES with reference breakdown
    const conflictDel = await api('tok-founder', 'DELETE', '/api/admin/categories/cat_smart_home');
    assert.equal(conflictDel.status, 409);
    assert.equal(conflictDel.json.code, 'CATEGORY_HAS_REFERENCES');
    const details = conflictDel.json.details as { references: { jobs: number; total: number } };
    assert.ok(details.references.jobs >= 1);
    assert.ok(details.references.total >= 1);

    // Deactivate succeeds and preserves history while blocking new jobs/requests
    const deactRes = await api(
      'tok-founder',
      'DELETE',
      '/api/admin/categories/cat_smart_home?mode=DEACTIVATE'
    );
    assert.equal(deactRes.status, 200);
    assert.equal(deactRes.json.action, 'DEACTIVATED');

    const newJobInactive = await api('tok-cust', 'POST', '/api/jobs/publish', {
      craftId: 'cat_smart_home',
      activityType: 'SERVICES',
      regionId: 'reg_maadi',
      title: 'طلب جديد على تخصص معطل',
      description: 'يجب رفض الطلبات الجديدة على تخصص معطل',
      lat: 29.9602,
      lng: 31.2569,
      idempotencyKey: 'overhaul-inactive-1',
    });
    assert.equal(newJobInactive.status, 400);
    assert.equal(newJobInactive.json.code, 'CATEGORY_INACTIVE');

    const newSecReqInactive = await api('tok-prov', 'POST', '/api/me/category-requests', {
      requestType: 'ADD_SECONDARY',
      targetCategoryId: 'cat_smart_home',
      reason: 'إضافة تخصص معطل',
    });
    assert.equal(newSecReqInactive.status, 400);
    assert.equal(newSecReqInactive.json.code, 'CATEGORY_INACTIVE');

    // Reactivate restores availability for new requests
    const reactRes = await api(
      'tok-founder',
      'POST',
      '/api/admin/categories/cat_smart_home/reactivate',
      {}
    );
    assert.equal(reactRes.status, 200);
    assert.equal((reactRes.json.category as { isActive: boolean }).isActive, true);
  });
});

test('Overhaul E2E: Provider Mode Compatibility, Single-Pending Request Guards, Fee Exception Delete & Reset-All', async () => {
  const { app, db } = buildTestHarness();

  // Seed a SERVICES-only provider (cat_carpentry) alongside prov_1 (cat_plumbing = BOTH)
  db.seed('users/prov_1/private/info', {
    uid: 'prov_1',
    phone: '+201009998877',
    primaryCategoryId: 'cat_carpentry',
    secondaryCategoryIds: ['cat_electrical'],
    workRegionIds: ['reg_maadi'],
    baseAddress: 'Maadi Square',
    updatedAt: new Date('2026-12-15T10:00:00.000Z'),
  });

  await withServer(app, async (baseUrl) => {
    const api = async (
      token: string | null,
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
      const json = (await res.json()) as Record<string, unknown>;
      return { status: res.status, json };
    };

    // 1. Provider whose primaryCategoryId is cat_carpentry (SERVICES-only) CANNOT reclassify to SHOP_STORE / PRODUCTS_AND_GOODS
    const badReclass = await api('tok-prov', 'POST', '/api/me/reclassifications', {
      targetProviderType: 'SHOP_STORE',
      targetActivityType: 'PRODUCTS_AND_GOODS',
      reason: 'تحويل لمحل نجارة',
      storefrontPhotoUrl: 'users/prov_1/storefront/shop.jpg',
    });
    assert.equal(badReclass.status, 400);
    assert.equal(badReclass.json.code, 'PROVIDER_MODE_CATEGORY_MISMATCH');

    // 2. Single-pending category request guard
    const firstCatReq = await api('tok-prov', 'POST', '/api/me/category-requests', {
      requestType: 'ADD_SECONDARY',
      targetCategoryId: 'cat_painting',
      reason: 'خبرة في أعمال النجارة الخفيفة',
    });
    assert.equal(firstCatReq.status, 201);

    const dupCatReq = await api('tok-prov', 'POST', '/api/me/category-requests', {
      requestType: 'ADD_SECONDARY',
      targetCategoryId: 'cat_painting',
      reason: 'طلب ثانٍ أثناء وجود طلب معلق',
    });
    assert.equal(dupCatReq.status, 409);
    assert.equal(dupCatReq.json.code, 'PENDING_CATEGORY_REQUEST_EXISTS');

    // 3. Fee Exception Creation, Global Delete Protection, Custom Exception Delete, and Reset-All
    const addOverride = await api('tok-admin', 'POST', '/api/admin/fees', {
      side: 'CUSTOMER',
      scope: 'CATEGORY_OVERRIDE',
      categoryId: 'cat_plumbing',
      amountEgp: 55,
    });
    assert.equal(addOverride.status, 200);

    const feesBefore = await api('tok-admin', 'GET', '/api/admin/fees');
    assert.equal(feesBefore.status, 200);
    const feeList = feesBefore.json.feeConfigs as MatchFeeConfig[];
    const overrideRow = feeList.find(
      (f) => f.scope === 'CATEGORY_OVERRIDE' && f.categoryId === 'cat_plumbing'
    );
    assert.ok(overrideRow, 'Expected custom CATEGORY_OVERRIDE fee row to exist');

    // Deleting a global default fee must be rejected
    const delGlobal = await api('tok-admin', 'DELETE', '/api/admin/fees/fee_gen_cust');
    assert.equal(delGlobal.status, 400);
    assert.equal(delGlobal.json.code, 'CANNOT_DELETE_DEFAULT_FEE');

    // Deleting custom exception succeeds
    const delOverride = await api(
      'tok-admin',
      'DELETE',
      `/api/admin/fees/${encodeURIComponent(overrideRow.id)}`
    );
    assert.equal(delOverride.status, 200);

    // Add 2 overrides and verify Reset-All clears all custom exceptions & updates global defaults cleanly
    await api('tok-admin', 'POST', '/api/admin/fees', {
      side: 'CUSTOMER',
      scope: 'CATEGORY_OVERRIDE',
      categoryId: 'cat_electrical',
      amountEgp: 60,
    });
    await api('tok-admin', 'POST', '/api/admin/fees', {
      side: 'PROVIDER',
      scope: 'PARENT_OVERRIDE',
      categoryId: 'cat_plumbing',
      amountEgp: 70,
    });

    const resetRes = await api('tok-admin', 'POST', '/api/admin/fees/reset-exceptions', {
      defaultCustomerFeeEgp: 18,
      defaultProviderFeeEgp: 22,
      defaultCommercialFeeEgp: 33,
    });
    assert.equal(resetRes.status, 200);
    assert.equal(Number(resetRes.json.resetCount) >= 2, true);

    const feesAfter = await api('tok-admin', 'GET', '/api/admin/fees');
    const afterList = feesAfter.json.feeConfigs as MatchFeeConfig[];
    const remainingExceptions = afterList.filter((cfg) =>
      isCustomFeeException(cfg, {
        defaultCustomerFeeEgp: 18,
        defaultProviderFeeEgp: 22,
      })
    );
    assert.equal(remainingExceptions.length, 0, 'Reset-All must leave zero custom fee exceptions');
  });
});

test('Overhaul UI Structural Verification: Portal Separation, Zero Manual Lat/Lng, 3 Provider Sub-Tabs, and Admin Fees Restructuring', () => {
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  const custSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/CustomerWorkspace.tsx'),
    'utf8'
  );
  const provSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ProviderWorkspace.tsx'),
    'utf8'
  );
  const adminSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/AdminWorkspace.tsx'),
    'utf8'
  );

  // 1. Sidebar Portal Separation & Egyptian Arabic Copy
  assert.ok(appSrc.includes('data-testid="nav-customer-portal-btn"'));
  assert.ok(appSrc.includes('أنا عميل — اطلب خدمة'));
  assert.ok(appSrc.includes('data-testid="nav-provider-portal-btn"'));
  assert.ok(appSrc.includes('لو كنت مقدم خدمة / صاحب محل'));
  assert.ok(
    appSrc.indexOf('nav-customer-portal-btn') < appSrc.indexOf('nav-provider-portal-btn'),
    'Primary Customer CTA must appear above separated Provider CTA'
  );

  // 2. Customer Request: Zero manual lat/lng inputs + auto geolocation button + clickable dynamic behavior cards
  assert.equal(custSrc.includes('id="req-lat"'), false);
  assert.equal(custSrc.includes('id="req-lng"'), false);
  assert.ok(custSrc.includes('data-testid="customer-gps-detect-btn"'));
  assert.ok(custSrc.includes('تحديد موقعي الحالي تلقائياً (GPS)'));
  assert.ok(custSrc.includes('data-testid="customer-activity-cards"'));

  // 3. Provider: 3 Sub-Tabs + Onboarding GPS + Dynamic Mode Cards
  assert.ok(provSrc.includes('data-testid="provider-subtab-area"'));
  assert.ok(provSrc.includes('data-testid="provider-subtab-specialties"'));
  assert.ok(provSrc.includes('data-testid="provider-subtab-account-type"'));
  assert.ok(provSrc.includes('منطقة شغلي'));
  assert.ok(provSrc.includes('تخصصاتي'));
  assert.ok(provSrc.includes('نوع الحساب والتوثيق'));
  assert.equal(provSrc.includes('id="onb-lat"'), false);
  assert.equal(provSrc.includes('id="onb-lng"'), false);
  assert.ok(provSrc.includes('data-testid="provider-onb-gps-btn"'));

  // 4. Admin: Global Defaults + Exceptions Only + Reset-All Confirm + Super Admin Category Conflict Modal
  assert.ok(adminSrc.includes('defaultCustFeeInput'));
  assert.ok(adminSrc.includes('defaultProvFeeInput'));
  assert.ok(adminSrc.includes('defaultCommFeeInput'));
  assert.ok(adminSrc.includes('customFeeExceptions'));
  assert.ok(adminSrc.includes('isCustomFeeException'));
  assert.ok(adminSrc.includes('data-testid="reset-fee-exceptions-btn"'));
  assert.ok(adminSrc.includes('data-testid="category-reference-conflict-modal"'));
});

test('Batch 2: isCustomFeeException identifies category/parent overrides regardless of amount and PATCH /api/me/profile persists customer details', async () => {
  const { app } = buildTestHarness();

  const sameAsGlobalCategoryOverride: MatchFeeConfig = {
    id: 'fee_cat_same',
    side: 'CUSTOMER',
    scope: 'CATEGORY_OVERRIDE',
    categoryId: 'cat_plumbing',
    activityType: null,
    amountEgp: 20,
    updatedAt: '2026-12-15T10:00:00.000Z',
  };
  const globalDefaultCfg: MatchFeeConfig = {
    id: 'fee_global_cust',
    side: 'CUSTOMER',
    scope: 'GENERAL_DEFAULT',
    categoryId: null,
    activityType: null,
    amountEgp: 20,
    updatedAt: '2026-12-15T10:00:00.000Z',
  };
  assert.equal(
    isCustomFeeException(sameAsGlobalCategoryOverride, {
      defaultCustomerFeeEgp: 20,
      defaultProviderFeeEgp: 20,
    }),
    true
  );
  assert.equal(
    isCustomFeeException(globalDefaultCfg, {
      defaultCustomerFeeEgp: 20,
      defaultProviderFeeEgp: 20,
    }),
    false
  );

  await withServer(app, async (baseUrl) => {
    const meBeforeRes = await fetch(`${baseUrl}/api/me/state`, {
      headers: { Authorization: 'Bearer tok-cust' },
    });
    assert.equal(meBeforeRes.status, 200);
    const meBefore = (await meBeforeRes.json()) as {
      ok: boolean;
      data: { account: { canBootstrapFounder?: boolean } };
    };
    assert.equal(meBefore.data.account.canBootstrapFounder, false);

    const invalidPhoneRes = await fetch(`${baseUrl}/api/me/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer tok-cust',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        displayName: 'Nadia Updated',
        phone: '123',
      }),
    });
    assert.equal(invalidPhoneRes.status, 400);

    const patchRes = await fetch(`${baseUrl}/api/me/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer tok-cust',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        displayName: 'Nadia Updated',
        phone: '01098765432',
        regionId: 'reg_maadi',
        defaultAddress: '22 Degla Street, Maadi',
      }),
    });
    assert.equal(patchRes.status, 200);
    const patchBody = (await patchRes.json()) as {
      ok: boolean;
      data: { displayName: string; phone: string; defaultAddress: string };
    };
    assert.equal(patchBody.ok, true);
    assert.equal(patchBody.data.displayName, 'Nadia Updated');
    assert.equal(patchBody.data.phone, '01098765432');
    assert.equal(patchBody.data.defaultAddress, '22 Degla Street, Maadi');

    const meAfterRes = await fetch(`${baseUrl}/api/me/state`, {
      headers: { Authorization: 'Bearer tok-cust' },
    });
    assert.equal(meAfterRes.status, 200);
    const meAfterJson = (await meAfterRes.json()) as {
      ok: boolean;
      data: {
        account: {
          displayName: string;
          phone: string;
          defaultAddress: string;
          canBootstrapFounder: boolean;
        };
      };
    };
    assert.equal(meAfterJson.data.account.displayName, 'Nadia Updated');
    assert.equal(meAfterJson.data.account.phone, '01098765432');
    assert.equal(meAfterJson.data.account.defaultAddress, '22 Degla Street, Maadi');
    assert.equal(meAfterJson.data.account.canBootstrapFounder, false);
  });
});
