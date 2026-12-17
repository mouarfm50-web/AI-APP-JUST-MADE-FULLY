/**
 * Phase 3 Regression Test Suite — P1-05 (Authoritative Provider Eligibility)
 * and P1-06 (Backend Matching Eligibility & Atomic Integer-Piastre Promotions).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import {
  createJobsRouter,
  FirestoreJobService,
  type JobActorIdentity,
} from './firestoreJobService.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { createAdminRouter, ProfileReviewAdminService } from './profileReviewAdmin.ts';
import { FOUNDER_SUPER_ADMIN_EMAIL } from '../domain/profileReview.ts';

const NOW_ISO = '2026-12-14T12:00:00.000Z';

const CUSTOMER_ACTOR: JobActorIdentity = {
  uid: 'cust_p3_1',
  email: 'cust_p3@sanayee.test',
  emailVerified: true,
};

const PROVIDER_ACTOR: JobActorIdentity = {
  uid: 'prov_p3_1',
  email: 'prov_p3@sanayee.test',
  emailVerified: true,
};

function assertWalletInvariant(db: IndexValidatingFirestoreEngine, uid: string) {
  const w = db.readRaw(`wallets/${uid}`);
  assert.ok(w, `Expected wallet wallets/${uid} to exist`);
  const book = Math.round(Number(w.bookBalance) * 100);
  const resv = Math.round(Number(w.reservedBalance) * 100);
  const avail = Math.round(Number(w.availableBalance) * 100);
  assert.ok(book >= 0 && resv >= 0 && avail >= 0, `Negative balance on wallets/${uid}`);
  assert.equal(book, resv + avail, `Wallet invariant broken on wallets/${uid}`);
}

function seedMarketplace(
  db: IndexValidatingFirestoreEngine,
  overrides?: {
    customerBalance?: number;
    providerBalance?: number;
    providerUser?: Record<string, unknown>;
    providerPrivate?: Record<string, unknown>;
    customerFeeEgp?: number;
    providerFeeEgp?: number;
  }
) {
  const ts = new Date('2026-12-14T00:00:00.000Z');
  const custBal = overrides?.customerBalance ?? 200;
  const provBal = overrides?.providerBalance ?? 200;

  db.seed('users/cust_p3_1', {
    uid: 'cust_p3_1',
    displayName: 'Nadia Customer',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/cust_p3_1/private/info', {
    uid: 'cust_p3_1',
    phone: '+201001234567',
    updatedAt: ts,
  });
  db.seed('wallets/cust_p3_1', {
    ownerId: 'cust_p3_1',
    currency: 'EGP',
    bookBalance: custBal,
    reservedBalance: 0,
    availableBalance: custBal,
    updatedAt: ts,
  });

  db.seed('users/prov_p3_1', {
    uid: 'prov_p3_1',
    displayName: 'Tarek Provider',
    role: 'PROVIDER',
    kycStatus: 'APPROVED',
    accountStatus: 'ACTIVE',
    isAvailable: true,
    activityType: 'SERVICES',
    lat: 29.9602,
    lng: 31.2569,
    customMatchRadiusMeters: 3000,
    createdAt: ts,
    updatedAt: ts,
    ...(overrides?.providerUser ?? {}),
  });
  db.seed('users/prov_p3_1/private/info', {
    uid: 'prov_p3_1',
    phone: '+201009876543',
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: ['cat_electrical'],
    workRegionIds: ['reg_maadi', 'reg_nasr_city'],
    updatedAt: ts,
    ...(overrides?.providerPrivate ?? {}),
  });
  db.seed('wallets/prov_p3_1', {
    ownerId: 'prov_p3_1',
    currency: 'EGP',
    bookBalance: provBal,
    reservedBalance: 0,
    availableBalance: provBal,
    updatedAt: ts,
  });

  db.seed('platform_settings/global', {
    jobOpenWindowMinutes: 45,
    communicationWindowHours: 24,
    defaultCustomerFeeEgp: overrides?.customerFeeEgp ?? 30,
    defaultProviderFeeEgp: overrides?.providerFeeEgp ?? 40,
    updatedAt: ts,
  });
}

async function publishStandardJob(
  service: FirestoreJobService,
  overrides?: Partial<{
    craftId: string;
    activityType: 'SERVICES' | 'PRODUCTS_AND_GOODS';
    regionId: string;
    lat: number;
    lng: number;
    idempotencyKey: string;
  }>
): Promise<string> {
  const res = await service.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: overrides?.craftId ?? 'cat_plumbing',
    activityType: overrides?.activityType ?? 'SERVICES',
    regionId: overrides?.regionId ?? 'reg_maadi',
    title: 'Urgent pipe repair',
    description: 'Kitchen sink valve leaking and needs replacement',
    lat: overrides && 'lat' in overrides ? overrides.lat : 29.9615,
    lng: overrides && 'lng' in overrides ? overrides.lng : 31.258,
    idempotencyKey: overrides?.idempotencyKey ?? `idem_${Math.random().toString(36).slice(2, 10)}`,
    nowIso: NOW_ISO,
  });
  assert.equal(res.ok, true, `Expected publishJob to succeed, got ${JSON.stringify(res)}`);
  if (!res.ok) throw new Error('publish failed');
  return res.data.job.id;
}

// ============================================================================
// P1-05 — Authoritative Provider Eligibility During Job Acceptance
// ============================================================================

test('P1-05: Rejects unverified email, offline/unavailable provider, suspended account, unapproved KYC, and accepts valid eligible provider', async () => {
  // 1. Unverified email -> 403 EMAIL_NOT_VERIFIED
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db);
    const service = new FirestoreJobService({ db });
    const jobId = await publishStandardJob(service);

    const res = await service.acceptJobForMatch({
      provider: { ...PROVIDER_ACTOR, emailVerified: false },
      jobId,
      nowIso: NOW_ISO,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.httpStatus, 403);
      assert.equal(res.code, 'EMAIL_NOT_VERIFIED');
    }
    assert.equal(db.readRaw(`jobs/${jobId}`)?.status, 'OPEN');
    assert.equal(db.readRaw('wallets/prov_p3_1')?.availableBalance, 200);
  }

  // 2. Unavailable/offline provider (isAvailable: false) -> 403 PROVIDER_UNAVAILABLE
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { providerUser: { isAvailable: false } });
    const service = new FirestoreJobService({ db });
    const jobId = await publishStandardJob(service);

    const res = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId,
      nowIso: NOW_ISO,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.httpStatus, 403);
      assert.equal(res.code, 'PROVIDER_UNAVAILABLE');
    }
    assert.equal(db.readRaw(`jobs/${jobId}`)?.status, 'OPEN');
    assert.equal(db.readRaw(`job_reservations/${jobId}`)?.status, 'ACTIVE');
  }

  // 3. Suspended provider -> 403 PROVIDER_NOT_ELIGIBLE
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { providerUser: { accountStatus: 'SUSPENDED' } });
    const service = new FirestoreJobService({ db });
    const jobId = await publishStandardJob(service);

    const res = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId,
      nowIso: NOW_ISO,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.httpStatus, 403);
      assert.equal(res.code, 'PROVIDER_NOT_ELIGIBLE');
    }
  }

  // 4. Unapproved KYC (PENDING_REVIEW) -> 403 PROVIDER_NOT_ELIGIBLE
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { providerUser: { kycStatus: 'PENDING_REVIEW' } });
    const service = new FirestoreJobService({ db });
    const jobId = await publishStandardJob(service);

    const res = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId,
      nowIso: NOW_ISO,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.httpStatus, 403);
      assert.equal(res.code, 'PROVIDER_NOT_ELIGIBLE');
    }
  }

  // 5. Valid active, verified, KYC-approved, available provider succeeds & preserves accounting invariants
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db);
    const service = new FirestoreJobService({ db });
    const jobId = await publishStandardJob(service);

    const res = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId,
      nowIso: NOW_ISO,
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.customerFee, 30);
      assert.equal(res.data.providerFee, 40);
      assert.equal(res.data.customerCoverage, 0);
      assert.equal(res.data.providerCoverage, 0);
      assert.equal(res.data.customerNetFee, 30);
      assert.equal(res.data.providerNetFee, 40);
    }
    assertWalletInvariant(db, 'cust_p3_1');
    assertWalletInvariant(db, 'prov_p3_1');
    assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 170);
    assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 0);
    assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 170);
    assert.equal(db.readRaw('wallets/prov_p3_1')?.bookBalance, 160);
    assert.equal(db.readRaw('wallets/prov_p3_1')?.availableBalance, 160);
  }
});

// ============================================================================
// P1-06A & P1-06B — Authoritative Matching Eligibility (Craft, Activity, Region, Coords, Radius)
// ============================================================================

test('P1-06A/B: Enforces craft (primary & secondary), activityType, region, valid coordinates, and Haversine radius authoritatively on backend', async () => {
  // 1. Wrong craft -> 403 PROVIDER_CRAFT_MISMATCH
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db);
    const service = new FirestoreJobService({ db });
    const jobId = await publishStandardJob(service, { craftId: 'cat_carpentry' });

    const res = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId,
      nowIso: NOW_ISO,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.httpStatus, 403);
      assert.equal(res.code, 'PROVIDER_CRAFT_MISMATCH');
    }
  }

  // 2. Secondary craft IS allowed -> 201
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db);
    const service = new FirestoreJobService({ db });
    const jobId = await publishStandardJob(service, { craftId: 'cat_electrical' });

    const res = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId,
      nowIso: NOW_ISO,
    });
    assert.equal(res.ok, true);
  }

  // 3. Unsupported activity type -> 403 PROVIDER_ACTIVITY_MISMATCH; BOTH activity -> allowed
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, {
      providerUser: { activityType: 'SERVICES' },
      providerPrivate: { secondaryCategoryIds: ['cat_electrical', 'cat_electrical_supplies'] },
    });
    const service = new FirestoreJobService({ db });
    const jobId = await publishStandardJob(service, {
      craftId: 'cat_electrical_supplies',
      activityType: 'PRODUCTS_AND_GOODS',
    });

    const res = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId,
      nowIso: NOW_ISO,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.httpStatus, 403);
      assert.equal(res.code, 'PROVIDER_ACTIVITY_MISMATCH');
    }

    // Provider with BOTH activity can accept PRODUCTS_AND_GOODS
    db.seed('users/prov_p3_1', {
      ...(db.readRaw('users/prov_p3_1') ?? {}),
      activityType: 'BOTH',
    });
    const okRes = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId,
      nowIso: NOW_ISO,
    });
    assert.equal(okRes.ok, true);
  }

  // 4. Region mismatch -> 403 PROVIDER_REGION_MISMATCH
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db);
    const service = new FirestoreJobService({ db });
    const jobId = await publishStandardJob(service, { regionId: 'reg_zamalek' });

    const res = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId,
      nowIso: NOW_ISO,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.httpStatus, 403);
      assert.equal(res.code, 'PROVIDER_REGION_MISMATCH');
    }
  }

  // 5. Outside provider customMatchRadiusMeters (Haversine geodesic check) -> 403 OUTSIDE_CUSTOM_RADIUS
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, {
      providerUser: { lat: 29.9602, lng: 31.2569, customMatchRadiusMeters: 1000 },
    });
    const service = new FirestoreJobService({ db });
    // ~4.4 km away (same regionId, well outside 1000m radius)
    const farJobId = await publishStandardJob(service, {
      lat: 30.0,
      lng: 31.2569,
    });

    const farRes = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId: farJobId,
      nowIso: NOW_ISO,
    });
    assert.equal(farRes.ok, false);
    if (!farRes.ok) {
      assert.equal(farRes.httpStatus, 403);
      assert.equal(farRes.code, 'OUTSIDE_CUSTOM_RADIUS');
    }

    // ~200m away (inside 1000m radius) -> succeeds
    const nearJobId = await publishStandardJob(service, {
      lat: 29.962,
      lng: 31.2569,
    });
    const nearRes = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId: nearJobId,
      nowIso: NOW_ISO,
    });
    assert.equal(nearRes.ok, true);
  }

  // 6. Missing or out-of-range coordinates on job or provider -> 400 INVALID_MATCH_COORDINATES
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db);
    const service = new FirestoreJobService({ db });
    const fallbackCoordJobId = await publishStandardJob(service, { lat: undefined, lng: undefined });
    const fallbackJobDoc = db.readRaw(`jobs/${fallbackCoordJobId}`) ?? {};
    assert.equal(typeof fallbackJobDoc.lat, 'number');
    assert.equal(typeof fallbackJobDoc.lng, 'number');

    const noCoordJobId = 'job_missing_coords_1';
    db.seed(`jobs/${noCoordJobId}`, {
      id: noCoordJobId,
      customerId: 'cust_p3_1',
      craftId: 'cat_plumbing',
      categoryId: 'cat_plumbing',
      activityType: 'SERVICES',
      regionId: 'reg_maadi',
      title: 'Missing coordinates job',
      description: 'Valid description for matching coordinate validation.',
      status: 'OPEN',
      openWindowMinutes: 15,
      matchCount: 0,
      expiresAt: new Date(Date.parse(NOW_ISO) + 15 * 60_000).toISOString(),
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    });

    const missingJobCoordRes = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId: noCoordJobId,
      nowIso: NOW_ISO,
    });
    assert.equal(missingJobCoordRes.ok, false);
    if (!missingJobCoordRes.ok) {
      assert.equal(missingJobCoordRes.httpStatus, 400);
      assert.equal(missingJobCoordRes.code, 'INVALID_MATCH_COORDINATES');
    }

    // Out-of-range provider coordinate
    const validJobId = await publishStandardJob(service);
    db.seed('users/prov_p3_1', {
      ...(db.readRaw('users/prov_p3_1') ?? {}),
      lat: 120.5,
      lng: 31.2569,
    });
    const badProvCoordRes = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId: validJobId,
      nowIso: NOW_ISO,
    });
    assert.equal(badProvCoordRes.ok, false);
    if (!badProvCoordRes.ok) {
      assert.equal(badProvCoordRes.httpStatus, 400);
      assert.equal(badProvCoordRes.code, 'INVALID_MATCH_COORDINATES');
    }
  }

  // 7. HTTP POST /api/jobs/publish rejects malformed string coordinates instead of stripping them
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db);
    const service = new FirestoreJobService({ db });
    const app = express();
    app.use(express.json());
    app.use(
      '/api/jobs',
      createJobsRouter(service, {
        resolveActor: () => CUSTOMER_ACTOR,
      })
    );
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/jobs/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          craftId: 'cat_plumbing',
          activityType: 'SERVICES',
          regionId: 'reg_maadi',
          title: 'Malformed coords job',
          description: 'Sending string lat to verify strict validation',
          lat: 'not-a-number',
          lng: 31.25,
          idempotencyKey: 'idem_bad_coord_http',
        }),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { code: string };
      assert.equal(body.code, 'INVALID_COORDINATES');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

// ============================================================================
// P1-06C — Authoritative Temporary Free-Match Credits Resolution & Atomic Consumption
// ============================================================================

test('P1-06C: Applies eligible customer & provider FREE_MATCH credits in integer piastres, writes double-entry ledgers, and marks USED atomically without touching cash wallet', async () => {
  const db = new IndexValidatingFirestoreEngine();
  // Both customer and provider start with 0 EGP cash -> FREE_MATCH covers 100% of fees!
  seedMarketplace(db, { customerBalance: 0, providerBalance: 0 });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  db.seed('promotions/promo_cust_free', {
    id: 'promo_cust_free',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    titleAr: 'هدية مطابقة مجانية مؤقتة',
    titleEn: 'Temporary Free-Match Gift Credit',
    note: 'Goodwill customer gift',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T23:59:59.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed('promotions/promo_prov_free', {
    id: 'promo_prov_free',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FREE_MATCH',
    titleAr: 'هدية مطابقة مجانية مؤقتة',
    titleEn: 'Temporary Free-Match Gift Credit',
    note: 'Goodwill provider gift',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T23:59:59.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  const service = new FirestoreJobService({ db });
  const jobId = await publishStandardJob(service);

  // After publish: gross=30, earmarked FREE_MATCH=30 -> reserved=0, avail=0; credit stays ACTIVE until match!
  assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 0);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 0);
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.reservedAmountEgp, 0);
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.promotionCreditId, 'promo_cust_free');
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.promotionCoverageEgp, 30);
  assert.equal(db.readRaw('promotions/promo_cust_free')?.status, 'ACTIVE');
  assert.equal(db.readRaw('promotions/promo_cust_free')?.earmarkedJobId, jobId);

  const acc = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId,
    nowIso: NOW_ISO,
  });
  assert.equal(acc.ok, true);
  if (!acc.ok) return;

  assert.equal(acc.data.customerFee, 30);
  assert.equal(acc.data.customerCoverage, 30);
  assert.equal(acc.data.customerNetFee, 0);
  assert.equal(acc.data.customerPromotionId, 'promo_cust_free');

  assert.equal(acc.data.providerFee, 40);
  assert.equal(acc.data.providerCoverage, 40);
  assert.equal(acc.data.providerNetFee, 0);
  assert.equal(acc.data.providerPromotionId, 'promo_prov_free');

  // Cash wallets completely untouched
  assertWalletInvariant(db, 'cust_p3_1');
  assertWalletInvariant(db, 'prov_p3_1');
  assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 0);
  assert.equal(db.readRaw('wallets/prov_p3_1')?.bookBalance, 0);

  // Credits atomically marked USED
  assert.equal(db.readRaw('promotions/promo_cust_free')?.status, 'USED');
  assert.equal(db.readRaw('promotions/promo_cust_free')?.usedOnMatchId, jobId);
  assert.equal(db.readRaw('promotions/promo_prov_free')?.status, 'USED');
  assert.equal(db.readRaw('promotions/promo_prov_free')?.usedOnMatchId, jobId);

  // Persisted match reflects full coverage
  const matchDoc = db.readRaw(`matches/${jobId}`);
  assert.equal(matchDoc?.customerCoverage, 30);
  assert.equal(matchDoc?.providerCoverage, 40);
  assert.equal(matchDoc?.customerNetFee, 0);
  assert.equal(matchDoc?.providerNetFee, 0);

  // Double-entry ledgers sum exactly to 0 cash change on both sides
  const custLedgers = (await db.collection('wallets/cust_p3_1/ledgers').get()).docs.map((d) =>
    d.data()
  );
  assert.equal(custLedgers.length, 2);
  const custLedgerSumCents = custLedgers.reduce(
    (sum, l) => sum + Math.round(Number(l?.amount ?? 0) * 100),
    0
  );
  assert.equal(custLedgerSumCents, 0);

  const provLedgers = (await db.collection('wallets/prov_p3_1/ledgers').get()).docs.map((d) =>
    d.data()
  );
  assert.equal(provLedgers.length, 2);
  const provLedgerSumCents = provLedgers.reduce(
    (sum, l) => sum + Math.round(Number(l?.amount ?? 0) * 100),
    0
  );
  assert.equal(provLedgerSumCents, 0);
});

test('P1-06C: Ignores expired, not-yet-valid, USED, legacy FIXED_EGP, wrong-owner, and wrong-role promotions without altering Match Fee accounting', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 200, providerBalance: 200 });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // Expired
  db.seed('promotions/promo_expired', {
    id: 'promo_expired',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-11-01T00:00:00.000Z'),
    validTo: new Date('2026-12-14T11:59:59.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  // Not yet valid (starts in future)
  db.seed('promotions/promo_future', {
    id: 'promo_future',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-15T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  // Already USED
  db.seed('promotions/promo_used', {
    id: 'promo_used',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FREE_MATCH',
    status: 'USED',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  // Legacy FIXED_EGP ignored (only FREE_MATCH temporary credits are eligible)
  db.seed('promotions/promo_legacy_fixed', {
    id: 'promo_legacy_fixed',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FIXED_EGP',
    value: 20,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  // Wrong role (CUSTOMER promo assigned to provider UID)
  db.seed('promotions/promo_wrong_role', {
    id: 'promo_wrong_role',
    targetRole: 'CUSTOMER',
    targetUserId: 'prov_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  // Wrong owner
  db.seed('promotions/promo_other_user', {
    id: 'promo_other_user',
    targetRole: 'PROVIDER',
    targetUserId: 'someone_else',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  const service = new FirestoreJobService({ db });
  const jobId = await publishStandardJob(service);
  const acc = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId,
    nowIso: NOW_ISO,
  });
  assert.equal(acc.ok, true);
  if (!acc.ok) return;

  assert.equal(acc.data.customerCoverage, 0);
  assert.equal(acc.data.providerCoverage, 0);
  assert.equal(acc.data.customerNetFee, 30);
  assert.equal(acc.data.providerNetFee, 40);
  assert.equal(acc.data.customerPromotionId, null);
  assert.equal(acc.data.providerPromotionId, null);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 170);
  assert.equal(db.readRaw('wallets/prov_p3_1')?.bookBalance, 160);
});

test('P1-06C: Concurrent acceptances across two jobs NEVER double-spend the same FREE_MATCH credit', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 300, providerBalance: 300 });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // Single FREE_MATCH credit for provider and single FREE_MATCH credit for customer
  db.seed('promotions/promo_single_prov', {
    id: 'promo_single_prov',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_single_cust', {
    id: 'promo_single_cust',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  const service = new FirestoreJobService({ db });
  const jobA = await publishStandardJob(service, { idempotencyKey: 'conc_promo_job_a' });
  const jobB = await publishStandardJob(service, { idempotencyKey: 'conc_promo_job_b' });

  // Fire BOTH acceptances concurrently!
  const [resA, resB] = await Promise.all([
    service.acceptJobForMatch({ provider: PROVIDER_ACTOR, jobId: jobA, nowIso: NOW_ISO }),
    service.acceptJobForMatch({ provider: PROVIDER_ACTOR, jobId: jobB, nowIso: NOW_ISO }),
  ]);

  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  if (!resA.ok || !resB.ok) return;

  // Strictly ONE of the two matches may consume each FREE_MATCH credit (zero double-spend)
  const provCoverages = [resA.data.providerCoverage, resB.data.providerCoverage].sort((a, b) => a - b);
  assert.deepEqual(provCoverages, [0, 40], 'Provider credit must be applied to strictly one match');

  const custCoverages = [resA.data.customerCoverage, resB.data.customerCoverage].sort((a, b) => a - b);
  assert.deepEqual(custCoverages, [0, 30], 'Customer credit must be applied to strictly one match');

  // Customer paid 0 + 30 = 30 EGP total -> 300 - 30 = 270 EGP
  assertWalletInvariant(db, 'cust_p3_1');
  assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 270);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 0);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 270);

  // Provider paid 0 + 40 = 40 EGP total -> 300 - 40 = 260 EGP
  assertWalletInvariant(db, 'prov_p3_1');
  assert.equal(db.readRaw('wallets/prov_p3_1')?.bookBalance, 260);
  assert.equal(db.readRaw('wallets/prov_p3_1')?.availableBalance, 260);

  assert.equal(db.readRaw('promotions/promo_single_prov')?.status, 'USED');
  assert.equal(db.readRaw('promotions/promo_single_cust')?.status, 'USED');

  // Subsequent third job sees BOTH credits already consumed -> 0 coverage
  const jobC = await publishStandardJob(service, { idempotencyKey: 'conc_promo_job_c' });
  const resC = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId: jobC,
    nowIso: NOW_ISO,
  });
  assert.equal(resC.ok, true);
  if (resC.ok) {
    assert.equal(resC.data.customerCoverage, 0);
    assert.equal(resC.data.providerCoverage, 0);
  }
});

// ============================================================================
// P1-06 Remediation — Full Temporary Free-Match Credits & Admin Grant Suite
// ============================================================================

test('P1-06-R1: Fractional-piastre Match Fee is 100% covered by FREE_MATCH with zero negative balance and balanced double-entry ledgers', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, {
    customerBalance: 0,
    providerBalance: 0,
    customerFeeEgp: 22.75,
    providerFeeEgp: 35.5,
  });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  db.seed('promotions/promo_cust_frac', {
    id: 'promo_cust_frac',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_prov_frac', {
    id: 'promo_prov_frac',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  const service = new FirestoreJobService({ db });
  const jobId = await publishStandardJob(service);

  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.reservedAmountEgp, 0);
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.promotionCoverageEgp, 22.75);

  const acc = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId,
    nowIso: NOW_ISO,
  });
  assert.equal(acc.ok, true);
  if (!acc.ok) return;

  assert.equal(acc.data.customerCoverage, 22.75);
  assert.equal(acc.data.customerNetFee, 0);
  assert.equal(acc.data.providerCoverage, 35.5);
  assert.equal(acc.data.providerNetFee, 0);

  assertWalletInvariant(db, 'cust_p3_1');
  assertWalletInvariant(db, 'prov_p3_1');
  assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 0);
  assert.equal(db.readRaw('wallets/prov_p3_1')?.bookBalance, 0);
  assert.equal(db.readRaw('promotions/promo_cust_frac')?.status, 'USED');
  assert.equal(db.readRaw('promotions/promo_prov_frac')?.status, 'USED');

  const custLedgers = (await db.collection('wallets/cust_p3_1/ledgers').get()).docs.map((d) => d.data());
  const custSumCents = custLedgers.reduce((s, l) => s + Math.round(Number(l?.amount ?? 0) * 100), 0);
  assert.equal(custSumCents, 0);
});

test('P1-06-R2: Deterministic FREE_MATCH selection (earliest validTo -> lexical id)', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 100, providerBalance: 100, customerFeeEgp: 30, providerFeeEgp: 40 });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // Customer FREE_MATCH credits: two with same earliest validTo -> lexical ID 'promo_c_a' beats 'promo_c_b' & later 'promo_c_later'
  db.seed('promotions/promo_c_later', {
    id: 'promo_c_later',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-28T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_c_b', {
    id: 'promo_c_b',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-20T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_c_a', {
    id: 'promo_c_a',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-20T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  // Provider FREE_MATCH credits: earliest validTo 'promo_p_soon' beats later 'promo_p_later'
  db.seed('promotions/promo_p_later', {
    id: 'promo_p_later',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-30T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_p_soon', {
    id: 'promo_p_soon',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-16T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  const service = new FirestoreJobService({ db });
  const jobId = await publishStandardJob(service);
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.promotionCreditId, 'promo_c_a');

  const acc = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId,
    nowIso: NOW_ISO,
  });
  assert.equal(acc.ok, true);
  if (!acc.ok) return;

  assert.equal(acc.data.customerPromotionId, 'promo_c_a');
  assert.equal(acc.data.customerCoverage, 30);
  assert.equal(acc.data.providerPromotionId, 'promo_p_soon');
  assert.equal(acc.data.providerCoverage, 40);
  assert.equal(db.readRaw('promotions/promo_c_b')?.status, 'ACTIVE');
  assert.equal(db.readRaw('promotions/promo_p_later')?.status, 'ACTIVE');
});

test('P1-06-R3: Injected ABORTED transaction faults retry cleanly with single FREE_MATCH consumption and zero duplicate ledgers', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 100, providerBalance: 100 });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  db.seed('promotions/promo_abort_c', {
    id: 'promo_abort_c',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_abort_p', {
    id: 'promo_abort_p',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  const service = new FirestoreJobService({ db });
  const jobId = await publishStandardJob(service);

  let injectedAborts = 0;
  db.setFaultInjector((op) => {
    if (op === 'transaction' && injectedAborts < 2) {
      injectedAborts += 1;
      const err = new Error('ABORTED: simulated optimistic concurrency conflict') as Error & { code?: string };
      err.code = 'ABORTED';
      return err;
    }
    return null;
  });

  const acc = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId,
    nowIso: NOW_ISO,
  });
  db.setFaultInjector(null);

  assert.equal(injectedAborts, 2);
  assert.equal(acc.ok, true);
  if (!acc.ok) return;

  assert.equal(acc.data.customerNetFee, 0);
  assert.equal(acc.data.providerNetFee, 0);
  assertWalletInvariant(db, 'cust_p3_1');
  assertWalletInvariant(db, 'prov_p3_1');
  assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 100);
  assert.equal(db.readRaw('wallets/prov_p3_1')?.bookBalance, 100);
  assert.equal(db.readRaw('promotions/promo_abort_c')?.status, 'USED');
  assert.equal(db.readRaw('promotions/promo_abort_p')?.status, 'USED');

  const custLedgers = (await db.collection('wallets/cust_p3_1/ledgers').get()).docs;
  const provLedgers = (await db.collection('wallets/prov_p3_1/ledgers').get()).docs;
  assert.equal(custLedgers.length, 2);
  assert.equal(provLedgers.length, 2);
});

test('P1-06-R4: Failed acceptance (provider insufficient funds without promo) never consumes customer earmarked credit or mutates wallets', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 100, providerBalance: 10, customerFeeEgp: 30, providerFeeEgp: 40 });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  db.seed('promotions/promo_fail_c', {
    id: 'promo_fail_c',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  const service = new FirestoreJobService({ db });
  const jobId = await publishStandardJob(service);

  const failedRes = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId,
    nowIso: NOW_ISO,
  });
  assert.equal(failedRes.ok, false);
  if (!failedRes.ok) {
    assert.equal(failedRes.httpStatus, 400);
    assert.equal(failedRes.code, 'PROVIDER_INSUFFICIENT_BALANCE');
  }

  assert.equal(db.readRaw('promotions/promo_fail_c')?.status, 'ACTIVE');
  assert.equal(db.readRaw(`jobs/${jobId}`)?.status, 'OPEN');
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.status, 'ACTIVE');
  assert.equal(db.readRaw(`matches/${jobId}`), undefined);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 0);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 100);
  assert.equal(db.readRaw('wallets/prov_p3_1')?.availableBalance, 10);
});

test('P1-06-R5: More than 20 unswept expired ACTIVE promotions NEVER hide a valid FREE_MATCH credit', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 100, providerBalance: 100 });
  const ts = new Date('2026-12-01T00:00:00.000Z');

  for (let i = 1; i <= 25; i += 1) {
    const expiredDate = new Date(Date.parse('2026-11-01T00:00:00.000Z') + i * 3600_000);
    db.seed(`promotions/promo_exp_c_${String(i).padStart(2, '0')}`, {
      id: `promo_exp_c_${String(i).padStart(2, '0')}`,
      targetRole: 'CUSTOMER',
      targetUserId: 'cust_p3_1',
      discountType: 'FREE_MATCH',
      status: 'ACTIVE',
      validFrom: new Date('2026-10-01T00:00:00.000Z'),
      validTo: expiredDate,
      createdAt: ts,
      updatedAt: ts,
    });
    db.seed(`promotions/promo_exp_p_${String(i).padStart(2, '0')}`, {
      id: `promo_exp_p_${String(i).padStart(2, '0')}`,
      targetRole: 'PROVIDER',
      targetUserId: 'prov_p3_1',
      discountType: 'FREE_MATCH',
      status: 'ACTIVE',
      validFrom: new Date('2026-10-01T00:00:00.000Z'),
      validTo: expiredDate,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  db.seed('promotions/promo_valid_c_26', {
    id: 'promo_valid_c_26',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_valid_p_26', {
    id: 'promo_valid_p_26',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  const service = new FirestoreJobService({ db });
  const jobId = await publishStandardJob(service);
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.promotionCreditId, 'promo_valid_c_26');
  assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 0);

  const acc = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId,
    nowIso: NOW_ISO,
  });
  assert.equal(acc.ok, true);
  if (!acc.ok) return;

  assert.equal(acc.data.customerPromotionId, 'promo_valid_c_26');
  assert.equal(acc.data.customerCoverage, 30);
  assert.equal(acc.data.providerPromotionId, 'promo_valid_p_26');
  assert.equal(acc.data.providerCoverage, 40);
});

test('P1-06-R6: Firestore promotion lookup retries transient UNAVAILABLE and fails closed (503 PROMOTION_LOOKUP_FAILED) on persistent/index errors', async () => {
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // 6a. Transient UNAVAILABLE on first promotions query -> retries and succeeds with FREE_MATCH applied
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { customerBalance: 100, providerBalance: 100 });
    db.seed('promotions/promo_transient_p', {
      id: 'promo_transient_p',
      targetRole: 'PROVIDER',
      targetUserId: 'prov_p3_1',
      discountType: 'FREE_MATCH',
      status: 'ACTIVE',
      validFrom: new Date('2026-12-01T00:00:00.000Z'),
      validTo: new Date('2026-12-31T00:00:00.000Z'),
      createdAt: ts,
      updatedAt: ts,
    });
    const service = new FirestoreJobService({ db });
    const jobId = await publishStandardJob(service);

    let failedOnce = false;
    db.setFaultInjector((op, detail) => {
      if (op === 'read' && detail === 'query:promotions' && !failedOnce) {
        failedOnce = true;
        const err = new Error('UNAVAILABLE: transient Firestore backend hiccup') as Error & { code?: string };
        err.code = 'UNAVAILABLE';
        return err;
      }
      return null;
    });

    const acc = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId,
      nowIso: NOW_ISO,
    });
    db.setFaultInjector(null);

    assert.equal(failedOnce, true);
    assert.equal(acc.ok, true);
    if (acc.ok) {
      assert.equal(acc.data.providerPromotionId, 'promo_transient_p');
      assert.equal(acc.data.providerCoverage, 40);
    }
  }

  // 6b. Persistent FAILED_PRECONDITION (missing index) on promotions query during accept -> fails closed 503 with zero mutation
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { customerBalance: 100, providerBalance: 100 });
    db.seed('promotions/promo_failclosed_p', {
      id: 'promo_failclosed_p',
      targetRole: 'PROVIDER',
      targetUserId: 'prov_p3_1',
      discountType: 'FREE_MATCH',
      status: 'ACTIVE',
      validFrom: new Date('2026-12-01T00:00:00.000Z'),
      validTo: new Date('2026-12-31T00:00:00.000Z'),
      createdAt: ts,
      updatedAt: ts,
    });
    const service = new FirestoreJobService({ db });
    const jobId = await publishStandardJob(service);

    db.setFaultInjector((op, detail) => {
      if (op === 'read' && detail === 'query:promotions') {
        const err = new Error('FAILED_PRECONDITION: composite index missing') as Error & { code?: string };
        err.code = 'failed-precondition';
        return err;
      }
      return null;
    });

    const acc = await service.acceptJobForMatch({
      provider: PROVIDER_ACTOR,
      jobId,
      nowIso: NOW_ISO,
    });
    db.setFaultInjector(null);

    assert.equal(acc.ok, false);
    if (!acc.ok) {
      assert.equal(acc.httpStatus, 503);
      assert.equal(acc.code, 'PROMOTION_LOOKUP_FAILED');
    }
    assert.equal(db.readRaw(`jobs/${jobId}`)?.status, 'OPEN');
    assert.equal(db.readRaw(`matches/${jobId}`), undefined);
    assert.equal(db.readRaw('wallets/prov_p3_1')?.bookBalance, 100);
    assert.equal(db.readRaw('promotions/promo_failclosed_p')?.status, 'ACTIVE');
  }

  // 6c. Persistent UNAVAILABLE on promotions query during publishJob -> fails closed 503 with zero job/wallet mutation
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { customerBalance: 100, providerBalance: 100 });
    const service = new FirestoreJobService({ db });

    db.setFaultInjector((op, detail) => {
      if (op === 'read' && detail === 'query:promotions') {
        const err = new Error('UNAVAILABLE: Firestore outage') as Error & { code?: string };
        err.code = 'UNAVAILABLE';
        return err;
      }
      return null;
    });

    const pub = await service.publishJob({
      actor: CUSTOMER_ACTOR,
      craftId: 'cat_plumbing',
      activityType: 'SERVICES',
      regionId: 'reg_maadi',
      title: 'Outage test job',
      description: 'Must fail closed when promo lookup fails',
      lat: 29.9615,
      lng: 31.258,
      idempotencyKey: 'idem_promo_outage_pub',
      nowIso: NOW_ISO,
    });
    db.setFaultInjector(null);

    assert.equal(pub.ok, false);
    if (!pub.ok) {
      assert.equal(pub.httpStatus, 503);
      assert.equal(pub.code, 'PROMOTION_LOOKUP_FAILED');
    }
    assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 0);
    assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 100);
  }
});

test('P1-06-R7: Customer FREE_MATCH publishes with 0 EGP cash, releases cleanly on cancel for reuse, and settles on match', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 0, providerBalance: 100, customerFeeEgp: 30, providerFeeEgp: 40 });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  db.seed('promotions/promo_cust_free0', {
    id: 'promo_cust_free0',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  const service = new FirestoreJobService({ db });
  const job1 = await publishStandardJob(service, { idempotencyKey: 'free_zero_1' });

  assert.equal(db.readRaw(`job_reservations/${job1}`)?.reservedAmountEgp, 0);
  assert.equal(db.readRaw(`job_reservations/${job1}`)?.promotionCreditId, 'promo_cust_free0');
  assert.equal(db.readRaw(`job_reservations/${job1}`)?.promotionCoverageEgp, 30);
  assert.equal(db.readRaw('promotions/promo_cust_free0')?.status, 'ACTIVE');
  assertWalletInvariant(db, 'cust_p3_1');

  // Cancel job1 -> reservation released strictly, earmarkedJobId cleared, credit remains ACTIVE and reusable
  const cancelRes = await service.cancelJob({
    actor: CUSTOMER_ACTOR,
    jobId: job1,
    nowIso: NOW_ISO,
  });
  assert.equal(cancelRes.ok, true);
  assert.equal(db.readRaw(`job_reservations/${job1}`)?.status, 'RELEASED');
  assert.equal(db.readRaw('promotions/promo_cust_free0')?.status, 'ACTIVE');
  assert.equal(db.readRaw('promotions/promo_cust_free0')?.earmarkedJobId ?? null, null);

  // Publish job2 with 0 EGP cash reusing the same FREE_MATCH credit, then accept
  const job2 = await publishStandardJob(service, { idempotencyKey: 'free_zero_2' });
  const acc = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId: job2,
    nowIso: NOW_ISO,
  });
  assert.equal(acc.ok, true);
  if (!acc.ok) return;

  assert.equal(acc.data.customerCoverage, 30);
  assert.equal(acc.data.customerNetFee, 0);
  assert.equal(acc.data.customerPromotionId, 'promo_cust_free0');
  assert.equal(db.readRaw('promotions/promo_cust_free0')?.status, 'USED');
  assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 0);
  assertWalletInvariant(db, 'cust_p3_1');
});

test('P1-06-R8: Mid-window FREE_MATCH expiration fails safely without overdraft when customer has insufficient cash', async () => {
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // Customer with 5 EGP cash and 1 short-lived FREE_MATCH credit publishes (0 cash reserved),
  // then credit expires before accept -> 400 CUSTOMER_INSUFFICIENT_BALANCE (zero overdraft!)
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 5, providerBalance: 100, customerFeeEgp: 30 });
  db.seed('promotions/promo_short_window', {
    id: 'promo_short_window',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-14T12:05:00.000Z'), // expires 5 min after NOW_ISO
    createdAt: ts,
    updatedAt: ts,
  });
  const service = new FirestoreJobService({ db });
  const jobId = await publishStandardJob(service, { idempotencyKey: 'idem_mid_window_exp' });
  assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 0);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 5);

  // Accept 10 min later (job still OPEN in 45m window, but FREE_MATCH expired -> gross 30 > 5 total cash)
  const acc = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId,
    nowIso: '2026-12-14T12:10:00.000Z',
  });
  assert.equal(acc.ok, false);
  if (!acc.ok) {
    assert.equal(acc.httpStatus, 400);
    assert.equal(acc.code, 'CUSTOMER_INSUFFICIENT_BALANCE');
  }
  assertWalletInvariant(db, 'cust_p3_1');
  assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 5);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 0);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 5);
});

test('P1-06-R9: Concurrent publishJob calls NEVER double-earmark a single customer FREE_MATCH credit', async () => {
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // 9a. Customer with 50 EGP + 1 FREE_MATCH fires 2 concurrent publishes -> 1 reserves 0, 1 reserves 30 (30 total)
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { customerBalance: 50, providerBalance: 200, customerFeeEgp: 30 });
    db.seed('promotions/promo_conc_pub', {
      id: 'promo_conc_pub',
      targetRole: 'CUSTOMER',
      targetUserId: 'cust_p3_1',
      discountType: 'FREE_MATCH',
      status: 'ACTIVE',
      validFrom: new Date('2026-12-01T00:00:00.000Z'),
      validTo: new Date('2026-12-31T00:00:00.000Z'),
      createdAt: ts,
      updatedAt: ts,
    });
    const service = new FirestoreJobService({ db });

    const [p1, p2] = await Promise.all([
      service.publishJob({
        actor: CUSTOMER_ACTOR,
        craftId: 'cat_plumbing',
        activityType: 'SERVICES',
        regionId: 'reg_maadi',
        title: 'Concurrent job 1',
        description: 'Testing concurrent promo earmarking 1',
        lat: 29.9615,
        lng: 31.258,
        idempotencyKey: 'idem_conc_pub_1',
        nowIso: NOW_ISO,
      }),
      service.publishJob({
        actor: CUSTOMER_ACTOR,
        craftId: 'cat_plumbing',
        activityType: 'SERVICES',
        regionId: 'reg_maadi',
        title: 'Concurrent job 2',
        description: 'Testing concurrent promo earmarking 2',
        lat: 29.9615,
        lng: 31.258,
        idempotencyKey: 'idem_conc_pub_2',
        nowIso: NOW_ISO,
      }),
    ]);

    assert.equal(p1.ok, true);
    assert.equal(p2.ok, true);
    if (!p1.ok || !p2.ok) return;

    const r1 = db.readRaw(`job_reservations/${p1.data.job.id}`);
    const r2 = db.readRaw(`job_reservations/${p2.data.job.id}`);
    const reservedAmounts = [Number(r1?.reservedAmountEgp), Number(r2?.reservedAmountEgp)].sort((a, b) => a - b);
    assert.deepEqual(reservedAmounts, [0, 30]);
    const promoIds = [r1?.promotionCreditId ?? null, r2?.promotionCreditId ?? null].filter(Boolean);
    assert.deepEqual(promoIds, ['promo_conc_pub']);
    assertWalletInvariant(db, 'cust_p3_1');
    assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 30);
    assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 20);
  }

  // 9b. Customer with 10 EGP + 1 FREE_MATCH fires 2 concurrent publishes -> strictly ONE succeeds (0 cash), ONE rejected INSUFFICIENT_BALANCE
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { customerBalance: 10, providerBalance: 200, customerFeeEgp: 30 });
    db.seed('promotions/promo_conc_tight', {
      id: 'promo_conc_tight',
      targetRole: 'CUSTOMER',
      targetUserId: 'cust_p3_1',
      discountType: 'FREE_MATCH',
      status: 'ACTIVE',
      validFrom: new Date('2026-12-01T00:00:00.000Z'),
      validTo: new Date('2026-12-31T00:00:00.000Z'),
      createdAt: ts,
      updatedAt: ts,
    });
    const service = new FirestoreJobService({ db });

    const results = await Promise.all([
      service.publishJob({
        actor: CUSTOMER_ACTOR,
        craftId: 'cat_plumbing',
        activityType: 'SERVICES',
        regionId: 'reg_maadi',
        title: 'Tight concurrent 1',
        description: 'Only one should succeed with promo',
        lat: 29.9615,
        lng: 31.258,
        idempotencyKey: 'idem_tight_1',
        nowIso: NOW_ISO,
      }),
      service.publishJob({
        actor: CUSTOMER_ACTOR,
        craftId: 'cat_plumbing',
        activityType: 'SERVICES',
        regionId: 'reg_maadi',
        title: 'Tight concurrent 2',
        description: 'Second must fail insufficient balance',
        lat: 29.9615,
        lng: 31.258,
        idempotencyKey: 'idem_tight_2',
        nowIso: NOW_ISO,
      }),
    ]);

    const okCount = results.filter((r) => r.ok).length;
    const failResults = results.filter((r) => !r.ok);
    assert.equal(okCount, 1);
    assert.equal(failResults.length, 1);
    if (!failResults[0].ok) {
      assert.equal(failResults[0].code, 'INSUFFICIENT_BALANCE');
    }
    assertWalletInvariant(db, 'cust_p3_1');
    assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 0);
    assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 10);
  }
});

test('P1-06-Admin: Trusted backend POST /api/admin/promotions enforces RBAC, rejects coupon codes & FIXED_EGP, supports CUSTOMER/PROVIDER/BOTH with quantity 1..20, idempotency, and audit logging', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db);
  const ts = new Date('2026-12-14T00:00:00.000Z');
  const validFrom = '2026-12-14T12:00:00.000Z';
  const validTo = '2027-01-14T12:00:00.000Z';

  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'adm_super_1',
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    bootstrappedAt: ts,
    bootstrappedBy: 'adm_super_1',
    version: 1,
    transferCount: 0,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/adm_super_1', {
    uid: 'adm_super_1',
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    displayName: 'Super Admin',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/adm_reviewer_1', {
    uid: 'adm_reviewer_1',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    email: 'adm_reviewer_1@sanayee.test',
    displayName: 'Reviewer Admin',
    createdAt: ts,
    updatedAt: ts,
  });

  const persistence = new FirestoreProfileReviewPersistenceAdapter({ db });
  const adminOps = new FirestoreAdminOperationsAdapter({ db });
  const adminService = new ProfileReviewAdminService({ persistence, adminOps });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminRouter(adminService, {
      resolveActor: (req) => {
        const uid = req.headers['x-test-admin-uid'];
        if (typeof uid !== 'string' || !uid) return null;
        return {
          uid,
          email: uid === 'adm_super_1' ? FOUNDER_SUPER_ADMIN_EMAIL : `${uid}@sanayee.test`,
          emailVerified: true,
        };
      },
    })
  );

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. PROFILE_REVIEW_ADMIN denied (lacks promotions:manage) -> 403
    const denied = await fetch(`${baseUrl}/api/admin/promotions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-admin-uid': 'adm_reviewer_1' },
      body: JSON.stringify({
        targetUserId: 'cust_p3_1',
        audience: 'CUSTOMER',
        quantity: 1,
        validFrom,
        validTo,
        idempotencyKey: 'idem_denied_promo',
      }),
    });
    assert.equal(denied.status, 403);

    // 2. Coupon code rejected -> 400 PROMO_CODES_DISABLED
    const withCode = await fetch(`${baseUrl}/api/admin/promotions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-admin-uid': 'adm_super_1' },
      body: JSON.stringify({
        targetUserId: 'cust_p3_1',
        audience: 'CUSTOMER',
        quantity: 1,
        validFrom,
        validTo,
        code: 'DISCOUNT50',
        idempotencyKey: 'idem_bad_code',
      }),
    });
    assert.equal(withCode.status, 400);
    assert.equal(((await withCode.json()) as { code: string }).code, 'PROMO_CODES_DISABLED');

    // 3. FIXED_EGP rejected -> 400 FIXED_DISCOUNT_DISABLED
    const withFixed = await fetch(`${baseUrl}/api/admin/promotions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-admin-uid': 'adm_super_1' },
      body: JSON.stringify({
        targetUserId: 'cust_p3_1',
        audience: 'CUSTOMER',
        quantity: 1,
        validFrom,
        validTo,
        discountType: 'FIXED_EGP',
        valueEgp: 15,
        idempotencyKey: 'idem_bad_fixed',
      }),
    });
    assert.equal(withFixed.status, 400);
    assert.equal(((await withFixed.json()) as { code: string }).code, 'FIXED_DISCOUNT_DISABLED');

    // 4. Invalid window (validFrom >= validTo) -> 400 INVALID_VALIDITY_WINDOW
    const badWin = await fetch(`${baseUrl}/api/admin/promotions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-admin-uid': 'adm_super_1' },
      body: JSON.stringify({
        targetUserId: 'cust_p3_1',
        audience: 'CUSTOMER',
        quantity: 1,
        validFrom: validTo,
        validTo: validFrom,
        idempotencyKey: 'idem_bad_win',
      }),
    });
    assert.equal(badWin.status, 400);
    assert.equal(((await badWin.json()) as { code: string }).code, 'INVALID_VALIDITY');

    // 5. Valid SUPER_ADMIN grant with audience: 'BOTH' & quantity: 2 -> 201, 4 atomic FREE_MATCH docs (2 CUSTOMER + 2 PROVIDER) + audit_logs
    const created = await fetch(`${baseUrl}/api/admin/promotions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-admin-uid': 'adm_super_1' },
      body: JSON.stringify({
        targetUserId: 'cust_p3_1',
        audience: 'BOTH',
        quantity: 2,
        validFrom,
        validTo,
        note: 'VIP dual goodwill',
        idempotencyKey: 'idem_trusted_grant_both_1',
      }),
    });
    assert.equal(created.status, 201);
    const createdJson = (await created.json()) as {
      ok: boolean;
      duplicate: boolean;
      grantGroupId: string;
      grantedCount: number;
      promotions: Array<{ id: string; discountType: string; targetRole: string; status: string }>;
      promotion: { id: string; discountType: string; targetRole: string; status: string };
    };
    assert.equal(createdJson.ok, true);
    assert.equal(createdJson.duplicate, false);
    assert.equal(createdJson.grantedCount, 4);
    assert.equal(createdJson.promotions.length, 4);
    assert.equal(createdJson.promotions.filter((p) => p.targetRole === 'CUSTOMER').length, 2);
    assert.equal(createdJson.promotions.filter((p) => p.targetRole === 'PROVIDER').length, 2);
    assert.ok(createdJson.promotions.every((p) => p.discountType === 'FREE_MATCH' && p.status === 'ACTIVE'));
    for (const p of createdJson.promotions) {
      const stored = db.readRaw(`promotions/${p.id}`);
      assert.ok(stored, `Expected promotions/${p.id} in Firestore`);
      assert.equal('code' in stored, false, 'No coupon code field should be stored on temporary free-match credit');
    }
    assert.ok(db.readRaw(`audit_logs/aud_${createdJson.grantGroupId}`));

    // 6. Idempotent replay with same idempotencyKey -> 200 duplicate: true with identical promotions
    const replay = await fetch(`${baseUrl}/api/admin/promotions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-admin-uid': 'adm_super_1' },
      body: JSON.stringify({
        targetUserId: 'cust_p3_1',
        audience: 'BOTH',
        quantity: 2,
        validFrom,
        validTo,
        note: 'VIP dual goodwill',
        idempotencyKey: 'idem_trusted_grant_both_1',
      }),
    });
    assert.equal(replay.status, 200);
    const replayJson = (await replay.json()) as {
      duplicate: boolean;
      grantGroupId: string;
      grantedCount: number;
      promotion: { id: string };
    };
    assert.equal(replayJson.duplicate, true);
    assert.equal(replayJson.grantGroupId, createdJson.grantGroupId);
    assert.equal(replayJson.grantedCount, 4);
    assert.equal(replayJson.promotion.id, createdJson.promotion.id);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
