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
    seedMarketplace(db, { providerUser: { activityType: 'SERVICES' } });
    const service = new FirestoreJobService({ db });
    const jobId = await publishStandardJob(service, { activityType: 'PRODUCTS_AND_GOODS' });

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
    const noCoordJobId = await publishStandardJob(service, { lat: undefined, lng: undefined });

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
// P1-06C — Authoritative Promotion Resolution & Atomic Consumption (Integer Piastres)
// ============================================================================

test('P1-06C: Applies eligible customer FIXED_EGP & provider FREE_MATCH promotions in integer piastres, writes double-entry ledgers, and marks USED atomically', async () => {
  const db = new IndexValidatingFirestoreEngine();
  // Provider starts with 0 EGP balance -> FREE_MATCH covers 100% of 40 EGP fee!
  seedMarketplace(db, { customerBalance: 100, providerBalance: 0 });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // Customer FIXED_EGP promo with fractional piastres (10.55 EGP off 30 EGP -> net 19.45 EGP)
  db.seed('promotions/promo_cust_fixed', {
    id: 'promo_cust_fixed',
    code: 'WELCOME1055',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FIXED_EGP',
    value: 10.55,
    titleAr: 'خصم ترحيبي',
    titleEn: 'Welcome discount',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T23:59:59.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  // Provider FREE_MATCH promo covering full 40 EGP fee
  db.seed('promotions/promo_prov_free', {
    id: 'promo_prov_free',
    code: 'PRO_FREE_1',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FREE_MATCH',
    value: 0,
    titleAr: 'مطابقة مجانية',
    titleEn: 'Free match credit',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T23:59:59.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  const service = new FirestoreJobService({ db });
  const jobId = await publishStandardJob(service);

  // After publish (publish-time customer promo earmarking):
  // gross=30, earmarked promo=10.55 -> reserved=19.45, avail=80.55; promo stays ACTIVE until match!
  assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 19.45);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 80.55);
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.reservedAmountEgp, 19.45);
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.promotionCreditId, 'promo_cust_fixed');
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.promotionCoverageEgp, 10.55);
  assert.equal(db.readRaw('promotions/promo_cust_fixed')?.status, 'ACTIVE');

  const acc = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId,
    nowIso: NOW_ISO,
  });
  assert.equal(acc.ok, true);
  if (!acc.ok) return;

  assert.equal(acc.data.customerFee, 30);
  assert.equal(acc.data.customerCoverage, 10.55);
  assert.equal(acc.data.customerNetFee, 19.45);
  assert.equal(acc.data.customerPromotionId, 'promo_cust_fixed');

  assert.equal(acc.data.providerFee, 40);
  assert.equal(acc.data.providerCoverage, 40);
  assert.equal(acc.data.providerNetFee, 0);
  assert.equal(acc.data.providerPromotionId, 'promo_prov_free');

  // Verify customer wallet: 100 - 19.45 = 80.55 book, 0 reserved, 80.55 available
  assertWalletInvariant(db, 'cust_p3_1');
  assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 80.55);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 0);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 80.55);

  // Verify provider wallet: 0 - 0 = 0 book, 0 reserved, 0 available
  assertWalletInvariant(db, 'prov_p3_1');
  assert.equal(db.readRaw('wallets/prov_p3_1')?.bookBalance, 0);
  assert.equal(db.readRaw('wallets/prov_p3_1')?.availableBalance, 0);

  // Verify promotions atomically marked USED
  assert.equal(db.readRaw('promotions/promo_cust_fixed')?.status, 'USED');
  assert.equal(db.readRaw('promotions/promo_cust_fixed')?.usedOnMatchId, jobId);
  assert.equal(db.readRaw('promotions/promo_prov_free')?.status, 'USED');
  assert.equal(db.readRaw('promotions/promo_prov_free')?.usedOnMatchId, jobId);

  // Verify persisted match record reflects real non-zero coverage
  const matchDoc = db.readRaw(`matches/${jobId}`);
  assert.equal(matchDoc?.customerCoverage, 10.55);
  assert.equal(matchDoc?.providerCoverage, 40);
  assert.equal(matchDoc?.customerNetFee, 19.45);
  assert.equal(matchDoc?.providerNetFee, 0);

  // Verify double-entry ledgers sum exactly to net wallet change on both sides
  const custLedgers = (await db.collection('wallets/cust_p3_1/ledgers').get()).docs.map((d) =>
    d.data()
  );
  assert.equal(custLedgers.length, 2);
  const custLedgerSumCents = custLedgers.reduce(
    (sum, l) => sum + Math.round(Number(l?.amount ?? 0) * 100),
    0
  );
  assert.equal(custLedgerSumCents, -1945);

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

test('P1-06C: Ignores expired, not-yet-valid, USED, REVOKED, wrong-owner, and wrong-role promotions without altering Match Fee accounting', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 200, providerBalance: 200 });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // Expired
  db.seed('promotions/promo_expired', {
    id: 'promo_expired',
    code: 'OLD',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    value: 0,
    status: 'ACTIVE',
    validFrom: new Date('2026-11-01T00:00:00.000Z'),
    validTo: new Date('2026-12-14T11:59:59.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  // Not yet valid (starts in future)
  db.seed('promotions/promo_future', {
    id: 'promo_future',
    code: 'FUTURE',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    value: 0,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-15T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  // Already USED
  db.seed('promotions/promo_used', {
    id: 'promo_used',
    code: 'USED1',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FREE_MATCH',
    value: 0,
    status: 'USED',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  // REVOKED
  db.seed('promotions/promo_revoked', {
    id: 'promo_revoked',
    code: 'REV1',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FIXED_EGP',
    value: 20,
    status: 'REVOKED',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  // Wrong role (CUSTOMER promo assigned to provider UID)
  db.seed('promotions/promo_wrong_role', {
    id: 'promo_wrong_role',
    code: 'WRONGROLE',
    targetRole: 'CUSTOMER',
    targetUserId: 'prov_p3_1',
    discountType: 'FREE_MATCH',
    value: 0,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  // Wrong owner
  db.seed('promotions/promo_other_user', {
    id: 'promo_other_user',
    code: 'OTHER',
    targetRole: 'PROVIDER',
    targetUserId: 'someone_else',
    discountType: 'FREE_MATCH',
    value: 0,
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

test('P1-06C: Concurrent acceptances across two jobs NEVER double-spend the same promotion credit', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 300, providerBalance: 300 });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // Single 15 EGP promotion for provider and single 10 EGP promotion for customer
  db.seed('promotions/promo_single_prov', {
    id: 'promo_single_prov',
    code: 'ONE_USE_PROV',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FIXED_EGP',
    value: 15,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_single_cust', {
    id: 'promo_single_cust',
    code: 'ONE_USE_CUST',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FIXED_EGP',
    value: 10,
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

  // Strictly ONE of the two matches may consume each promotion (zero double-spend)
  const provCoverages = [resA.data.providerCoverage, resB.data.providerCoverage].sort((a, b) => a - b);
  assert.deepEqual(provCoverages, [0, 15], 'Provider promotion must be applied to strictly one match');

  const custCoverages = [resA.data.customerCoverage, resB.data.customerCoverage].sort((a, b) => a - b);
  assert.deepEqual(custCoverages, [0, 10], 'Customer promotion must be applied to strictly one match');

  // Verify exact final wallet balances:
  // Customer paid (30 - 10) + 30 = 50 EGP total -> 300 - 50 = 250 EGP
  assertWalletInvariant(db, 'cust_p3_1');
  assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 250);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 0);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 250);

  // Provider paid (40 - 15) + 40 = 65 EGP total -> 300 - 65 = 235 EGP
  assertWalletInvariant(db, 'prov_p3_1');
  assert.equal(db.readRaw('wallets/prov_p3_1')?.bookBalance, 235);
  assert.equal(db.readRaw('wallets/prov_p3_1')?.availableBalance, 235);

  // Both promotions strictly USED
  assert.equal(db.readRaw('promotions/promo_single_prov')?.status, 'USED');
  assert.equal(db.readRaw('promotions/promo_single_cust')?.status, 'USED');

  // Subsequent third job sees BOTH promotions already consumed -> 0 coverage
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
// P1-06 Remediation — Full 10-Scenario Promotion Regression & Admin Grant Suite
// ============================================================================

test('P1-06-R1: FIXED_EGP exceeding gross fee is capped at gross fee in integer piastres with zero negative balance', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, {
    customerBalance: 0,
    providerBalance: 0,
    customerFeeEgp: 30,
    providerFeeEgp: 40,
  });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  db.seed('promotions/promo_cust_big', {
    id: 'promo_cust_big',
    code: 'BIG_CUST_50',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FIXED_EGP',
    value: 50,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_prov_big', {
    id: 'promo_prov_big',
    code: 'BIG_PROV_6550',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FIXED_EGP',
    value: 65.5,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  const service = new FirestoreJobService({ db });
  const jobId = await publishStandardJob(service);

  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.reservedAmountEgp, 0);
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.promotionCoverageEgp, 30);

  const acc = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId,
    nowIso: NOW_ISO,
  });
  assert.equal(acc.ok, true);
  if (!acc.ok) return;

  assert.equal(acc.data.customerCoverage, 30);
  assert.equal(acc.data.customerNetFee, 0);
  assert.equal(acc.data.providerCoverage, 40);
  assert.equal(acc.data.providerNetFee, 0);

  assertWalletInvariant(db, 'cust_p3_1');
  assertWalletInvariant(db, 'prov_p3_1');
  assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 0);
  assert.equal(db.readRaw('wallets/prov_p3_1')?.bookBalance, 0);
  assert.equal(db.readRaw('promotions/promo_cust_big')?.status, 'USED');
  assert.equal(db.readRaw('promotions/promo_prov_big')?.status, 'USED');

  const custLedgers = (await db.collection('wallets/cust_p3_1/ledgers').get()).docs.map((d) => d.data());
  const custSumCents = custLedgers.reduce((s, l) => s + Math.round(Number(l?.amount ?? 0) * 100), 0);
  assert.equal(custSumCents, 0);
});

test('P1-06-R2: Deterministic best-promotion selection (highest coverage -> earliest validTo -> lexical id)', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 100, providerBalance: 100, customerFeeEgp: 30, providerFeeEgp: 40 });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // Customer promotions: two equal 20 EGP promos with same earliest validTo -> lexical ID 'promo_c_a' beats 'promo_c_b'
  db.seed('promotions/promo_c_low', {
    id: 'promo_c_low',
    code: 'LOW10',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FIXED_EGP',
    value: 10,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-15T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_c_later', {
    id: 'promo_c_later',
    code: 'LATER20',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FIXED_EGP',
    value: 20,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-28T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_c_b', {
    id: 'promo_c_b',
    code: 'TIE20_B',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FIXED_EGP',
    value: 20,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-20T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_c_a', {
    id: 'promo_c_a',
    code: 'TIE20_A',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FIXED_EGP',
    value: 20,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-20T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  // Provider promotions: FREE_MATCH (40 EGP coverage) beats 25 EGP FIXED_EGP even if validTo is later
  db.seed('promotions/promo_p_fixed25', {
    id: 'promo_p_fixed25',
    code: 'PFIXED25',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FIXED_EGP',
    value: 25,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-16T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_p_free', {
    id: 'promo_p_free',
    code: 'PFREE',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FREE_MATCH',
    value: 0,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-30T00:00:00.000Z'),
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
  assert.equal(acc.data.customerCoverage, 20);
  assert.equal(acc.data.providerPromotionId, 'promo_p_free');
  assert.equal(acc.data.providerCoverage, 40);
  assert.equal(db.readRaw('promotions/promo_c_b')?.status, 'ACTIVE');
  assert.equal(db.readRaw('promotions/promo_p_fixed25')?.status, 'ACTIVE');
});

test('P1-06-R3: Injected ABORTED transaction faults retry cleanly with single promo consumption and zero duplicate ledgers', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 100, providerBalance: 100 });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  db.seed('promotions/promo_abort_c', {
    id: 'promo_abort_c',
    code: 'ABORT_C',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FIXED_EGP',
    value: 12,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_abort_p', {
    id: 'promo_abort_p',
    code: 'ABORT_P',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FIXED_EGP',
    value: 15,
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

  assert.equal(acc.data.customerNetFee, 18);
  assert.equal(acc.data.providerNetFee, 25);
  assertWalletInvariant(db, 'cust_p3_1');
  assertWalletInvariant(db, 'prov_p3_1');
  assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 82);
  assert.equal(db.readRaw('wallets/prov_p3_1')?.bookBalance, 75);
  assert.equal(db.readRaw('promotions/promo_abort_c')?.status, 'USED');
  assert.equal(db.readRaw('promotions/promo_abort_p')?.status, 'USED');

  const custLedgers = (await db.collection('wallets/cust_p3_1/ledgers').get()).docs;
  const provLedgers = (await db.collection('wallets/prov_p3_1/ledgers').get()).docs;
  assert.equal(custLedgers.length, 2);
  assert.equal(provLedgers.length, 2);
});

test('P1-06-R4: Failed acceptance (craft mismatch or provider insufficient funds) never consumes promotions or mutates wallets', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 100, providerBalance: 10, customerFeeEgp: 30, providerFeeEgp: 40 });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  db.seed('promotions/promo_fail_c', {
    id: 'promo_fail_c',
    code: 'FAIL_C',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FIXED_EGP',
    value: 10,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_fail_p', {
    id: 'promo_fail_p',
    code: 'FAIL_P',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FIXED_EGP',
    value: 15, // net required for provider = 25 > 10 available -> fails!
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
  assert.equal(db.readRaw('promotions/promo_fail_p')?.status, 'ACTIVE');
  assert.equal(db.readRaw(`jobs/${jobId}`)?.status, 'OPEN');
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.status, 'ACTIVE');
  assert.equal(db.readRaw(`matches/${jobId}`), undefined);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 20);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 80);
  assert.equal(db.readRaw('wallets/prov_p3_1')?.availableBalance, 10);
});

test('P1-06-R5: More than 20 unswept expired ACTIVE promotions NEVER hide a valid promotion', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, { customerBalance: 100, providerBalance: 100 });
  const ts = new Date('2026-12-01T00:00:00.000Z');

  // Seed 25 expired ACTIVE promotions for customer and 25 for provider
  for (let i = 1; i <= 25; i += 1) {
    const expiredDate = new Date(Date.parse('2026-11-01T00:00:00.000Z') + i * 3600_000);
    db.seed(`promotions/promo_exp_c_${String(i).padStart(2, '0')}`, {
      id: `promo_exp_c_${String(i).padStart(2, '0')}`,
      code: `EXPC_${i}`,
      targetRole: 'CUSTOMER',
      targetUserId: 'cust_p3_1',
      discountType: 'FREE_MATCH',
      value: 0,
      status: 'ACTIVE',
      validFrom: new Date('2026-10-01T00:00:00.000Z'),
      validTo: expiredDate,
      createdAt: ts,
      updatedAt: ts,
    });
    db.seed(`promotions/promo_exp_p_${String(i).padStart(2, '0')}`, {
      id: `promo_exp_p_${String(i).padStart(2, '0')}`,
      code: `EXPP_${i}`,
      targetRole: 'PROVIDER',
      targetUserId: 'prov_p3_1',
      discountType: 'FREE_MATCH',
      value: 0,
      status: 'ACTIVE',
      validFrom: new Date('2026-10-01T00:00:00.000Z'),
      validTo: expiredDate,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  // Seed 1 valid ACTIVE promotion for each side (with validTo > NOW_ISO)
  db.seed('promotions/promo_valid_c_26', {
    id: 'promo_valid_c_26',
    code: 'VALID_C26',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FIXED_EGP',
    value: 15,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_valid_p_26', {
    id: 'promo_valid_p_26',
    code: 'VALID_P26',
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

  const service = new FirestoreJobService({ db });
  const jobId = await publishStandardJob(service);
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.promotionCreditId, 'promo_valid_c_26');
  assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 15);

  const acc = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId,
    nowIso: NOW_ISO,
  });
  assert.equal(acc.ok, true);
  if (!acc.ok) return;

  assert.equal(acc.data.customerPromotionId, 'promo_valid_c_26');
  assert.equal(acc.data.customerCoverage, 15);
  assert.equal(acc.data.providerPromotionId, 'promo_valid_p_26');
  assert.equal(acc.data.providerCoverage, 20);
});

test('P1-06-R6: Firestore promotion lookup retries transient UNAVAILABLE and fails closed (503 PROMOTION_LOOKUP_FAILED) on persistent/index errors', async () => {
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // 6a. Transient UNAVAILABLE on first promotions query -> retries and succeeds with promo applied
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { customerBalance: 100, providerBalance: 100 });
    db.seed('promotions/promo_transient_p', {
      id: 'promo_transient_p',
      code: 'TRANS_P',
      targetRole: 'PROVIDER',
      targetUserId: 'prov_p3_1',
      discountType: 'FIXED_EGP',
      value: 10,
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
      assert.equal(acc.data.providerCoverage, 10);
    }
  }

  // 6b. Persistent FAILED_PRECONDITION (missing index) on promotions query during accept -> fails closed 503 with zero mutation
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { customerBalance: 100, providerBalance: 100 });
    db.seed('promotions/promo_failclosed_p', {
      id: 'promo_failclosed_p',
      code: 'FC_P',
      targetRole: 'PROVIDER',
      targetUserId: 'prov_p3_1',
      discountType: 'FREE_MATCH',
      value: 0,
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
    code: 'FREE_ZERO_CASH',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FREE_MATCH',
    value: 0,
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

  // Cancel job1 -> reservation released strictly, earmarkedJobId cleared, promo remains ACTIVE and reusable
  const cancelRes = await service.cancelJob({
    actor: CUSTOMER_ACTOR,
    jobId: job1,
    nowIso: NOW_ISO,
  });
  assert.equal(cancelRes.ok, true);
  assert.equal(db.readRaw(`job_reservations/${job1}`)?.status, 'RELEASED');
  assert.equal(db.readRaw('promotions/promo_cust_free0')?.status, 'ACTIVE');
  assert.equal(db.readRaw('promotions/promo_cust_free0')?.earmarkedJobId ?? null, null);

  // Publish job2 with 0 EGP cash reusing the same FREE_MATCH promo, then accept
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

test('P1-06-R8: Customer insufficient cash with partial promotion coverage & mid-window promo expiration fail safely without overdraft', async () => {
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // 8a. Gross 30, promo 20 -> net 10 required; customer with 5 EGP rejected at publish
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { customerBalance: 5, providerBalance: 100, customerFeeEgp: 30 });
    db.seed('promotions/promo_partial_20', {
      id: 'promo_partial_20',
      code: 'PART20',
      targetRole: 'CUSTOMER',
      targetUserId: 'cust_p3_1',
      discountType: 'FIXED_EGP',
      value: 20,
      status: 'ACTIVE',
      validFrom: new Date('2026-12-01T00:00:00.000Z'),
      validTo: new Date('2026-12-31T00:00:00.000Z'),
      createdAt: ts,
      updatedAt: ts,
    });
    const service = new FirestoreJobService({ db });
    const pub = await service.publishJob({
      actor: CUSTOMER_ACTOR,
      craftId: 'cat_plumbing',
      activityType: 'SERVICES',
      regionId: 'reg_maadi',
      title: 'Partial coverage short cash',
      description: 'Customer has 5 EGP but needs 10 EGP net',
      lat: 29.9615,
      lng: 31.258,
      idempotencyKey: 'idem_part_short',
      nowIso: NOW_ISO,
    });
    assert.equal(pub.ok, false);
    if (!pub.ok) {
      assert.equal(pub.httpStatus, 400);
      assert.equal(pub.code, 'INSUFFICIENT_BALANCE');
    }
    assert.equal(db.readRaw('promotions/promo_partial_20')?.status, 'ACTIVE');
    assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 5);
    assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 0);
  }

  // 8b. Customer with 15 EGP publishes (reserves 10, avail 5), then promo expires before accept -> 400 CUSTOMER_INSUFFICIENT_BALANCE (no overdraft)
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { customerBalance: 15, providerBalance: 100, customerFeeEgp: 30 });
    db.seed('promotions/promo_short_window', {
      id: 'promo_short_window',
      code: 'SHORT20',
      targetRole: 'CUSTOMER',
      targetUserId: 'cust_p3_1',
      discountType: 'FIXED_EGP',
      value: 20,
      status: 'ACTIVE',
      validFrom: new Date('2026-12-01T00:00:00.000Z'),
      validTo: new Date('2026-12-14T12:05:00.000Z'), // expires 5 min after NOW_ISO
      createdAt: ts,
      updatedAt: ts,
    });
    const service = new FirestoreJobService({ db });
    const jobId = await publishStandardJob(service, { idempotencyKey: 'idem_mid_window_exp' });
    assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 10);
    assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 5);

    // Accept 10 min later (job still OPEN in 45m window, but promo expired -> gross 30 > 15 total cash)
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
    assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 15);
    assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 10);
    assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 5);
  }
});

test('P1-06-R9: Concurrent publishJob calls NEVER double-earmark a single customer promotion', async () => {
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // 9a. Customer with 50 EGP + 1 promo (20 EGP off 30) fires 2 concurrent publishes -> 1 reserves 10, 1 reserves 30 (40 total)
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { customerBalance: 50, providerBalance: 200, customerFeeEgp: 30 });
    db.seed('promotions/promo_conc_pub', {
      id: 'promo_conc_pub',
      code: 'CONC_PUB_20',
      targetRole: 'CUSTOMER',
      targetUserId: 'cust_p3_1',
      discountType: 'FIXED_EGP',
      value: 20,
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
    assert.deepEqual(reservedAmounts, [10, 30]);
    const promoIds = [r1?.promotionCreditId ?? null, r2?.promotionCreditId ?? null].filter(Boolean);
    assert.deepEqual(promoIds, ['promo_conc_pub']);
    assertWalletInvariant(db, 'cust_p3_1');
    assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 40);
    assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 10);
  }

  // 9b. Customer with 25 EGP + 1 promo (20 EGP off 30) fires 2 concurrent publishes -> strictly ONE succeeds, ONE rejected INSUFFICIENT_BALANCE
  {
    const db = new IndexValidatingFirestoreEngine();
    seedMarketplace(db, { customerBalance: 25, providerBalance: 200, customerFeeEgp: 30 });
    db.seed('promotions/promo_conc_tight', {
      id: 'promo_conc_tight',
      code: 'CONC_TIGHT',
      targetRole: 'CUSTOMER',
      targetUserId: 'cust_p3_1',
      discountType: 'FIXED_EGP',
      value: 20,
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
    assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 10);
    assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 15);
  }
});

test('P1-06-R10: Customer and provider fractional-piastre FIXED_EGP promotions settle together with exact double-entry ledgers', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db, {
    customerBalance: 50,
    providerBalance: 60,
    customerFeeEgp: 25,
    providerFeeEgp: 35,
  });
  const ts = new Date('2026-12-14T00:00:00.000Z');

  db.seed('promotions/promo_both_c', {
    id: 'promo_both_c',
    code: 'CUST_1235',
    targetRole: 'CUSTOMER',
    targetUserId: 'cust_p3_1',
    discountType: 'FIXED_EGP',
    value: 12.35,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_both_p', {
    id: 'promo_both_p',
    code: 'PROV_1575',
    targetRole: 'PROVIDER',
    targetUserId: 'prov_p3_1',
    discountType: 'FIXED_EGP',
    value: 15.75,
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date('2026-12-31T00:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  const service = new FirestoreJobService({ db });
  const jobId = await publishStandardJob(service);
  // Customer reserved 25.00 - 12.35 = 12.65 EGP (1265 piastres)
  assert.equal(db.readRaw('wallets/cust_p3_1')?.reservedBalance, 12.65);
  assert.equal(db.readRaw('wallets/cust_p3_1')?.availableBalance, 37.35);

  const acc = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId,
    nowIso: NOW_ISO,
  });
  assert.equal(acc.ok, true);
  if (!acc.ok) return;

  assert.equal(acc.data.customerCoverage, 12.35);
  assert.equal(acc.data.customerNetFee, 12.65);
  assert.equal(acc.data.providerCoverage, 15.75);
  assert.equal(acc.data.providerNetFee, 19.25);

  assertWalletInvariant(db, 'cust_p3_1');
  assertWalletInvariant(db, 'prov_p3_1');
  assert.equal(db.readRaw('wallets/cust_p3_1')?.bookBalance, 37.35);
  assert.equal(db.readRaw('wallets/prov_p3_1')?.bookBalance, 40.75);

  const custSumCents = (await db.collection('wallets/cust_p3_1/ledgers').get()).docs
    .map((d) => d.data())
    .reduce((s, l) => s + Math.round(Number(l?.amount ?? 0) * 100), 0);
  const provSumCents = (await db.collection('wallets/prov_p3_1/ledgers').get()).docs
    .map((d) => d.data())
    .reduce((s, l) => s + Math.round(Number(l?.amount ?? 0) * 100), 0);
  assert.equal(custSumCents, -1265);
  assert.equal(provSumCents, -1925);
});

test('P1-06-Admin: Trusted backend POST /api/admin/promotions enforces RBAC, schema targetRole, idempotency, duplicate active code, and audit logging', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedMarketplace(db);
  const ts = new Date('2026-12-14T00:00:00.000Z');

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
        targetRole: 'CUSTOMER',
        code: 'DENIED_CODE',
        discountType: 'FIXED_EGP',
        valueEgp: 10,
        validDays: 14,
        idempotencyKey: 'idem_denied_promo',
      }),
    });
    assert.equal(denied.status, 403);

    // 2. Invalid targetRole 'BOTH' rejected -> 400 INVALID_TARGET_ROLE
    const badRole = await fetch(`${baseUrl}/api/admin/promotions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-admin-uid': 'adm_super_1' },
      body: JSON.stringify({
        targetUserId: 'cust_p3_1',
        targetRole: 'BOTH',
        code: 'BAD_ROLE',
        discountType: 'FIXED_EGP',
        valueEgp: 10,
        validDays: 14,
        idempotencyKey: 'idem_bad_role',
      }),
    });
    assert.equal(badRole.status, 400);
    assert.equal(((await badRole.json()) as { code: string }).code, 'INVALID_TARGET_ROLE');

    // 3. Valid SUPER_ADMIN grant -> 201, persisted in promotions/ + audit_logs/
    const created = await fetch(`${baseUrl}/api/admin/promotions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-admin-uid': 'adm_super_1' },
      body: JSON.stringify({
        targetUserId: 'cust_p3_1',
        targetRole: 'CUSTOMER',
        code: 'TRUSTED_15',
        discountType: 'FIXED_EGP',
        valueEgp: 15,
        validDays: 30,
        idempotencyKey: 'idem_trusted_grant_1',
      }),
    });
    assert.equal(created.status, 201);
    const createdJson = (await created.json()) as {
      ok: boolean;
      duplicate: boolean;
      promotion: { id: string; code: string; value: number; status: string; targetRole: string };
    };
    assert.equal(createdJson.ok, true);
    assert.equal(createdJson.duplicate, false);
    assert.equal(createdJson.promotion.code, 'TRUSTED_15');
    assert.equal(createdJson.promotion.value, 15);
    assert.equal(createdJson.promotion.targetRole, 'CUSTOMER');
    assert.ok(db.readRaw(`promotions/${createdJson.promotion.id}`));
    assert.ok(db.readRaw(`audit_logs/aud_${createdJson.promotion.id}`));

    // 4. Idempotent replay with same idempotencyKey -> 200 duplicate: true
    const replay = await fetch(`${baseUrl}/api/admin/promotions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-admin-uid': 'adm_super_1' },
      body: JSON.stringify({
        targetUserId: 'cust_p3_1',
        targetRole: 'CUSTOMER',
        code: 'TRUSTED_15',
        discountType: 'FIXED_EGP',
        valueEgp: 15,
        validDays: 30,
        idempotencyKey: 'idem_trusted_grant_1',
      }),
    });
    assert.equal(replay.status, 200);
    const replayJson = (await replay.json()) as { duplicate: boolean; promotion: { id: string } };
    assert.equal(replayJson.duplicate, true);
    assert.equal(replayJson.promotion.id, createdJson.promotion.id);

    // 5. Duplicate active code with DIFFERENT idempotencyKey -> 409 DUPLICATE_ACTIVE_PROMO
    const dupCode = await fetch(`${baseUrl}/api/admin/promotions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-admin-uid': 'adm_super_1' },
      body: JSON.stringify({
        targetUserId: 'cust_p3_1',
        targetRole: 'CUSTOMER',
        code: 'TRUSTED_15',
        discountType: 'FIXED_EGP',
        valueEgp: 15,
        validDays: 30,
        idempotencyKey: 'idem_trusted_grant_2',
      }),
    });
    assert.equal(dupCode.status, 409);
    assert.equal(((await dupCode.json()) as { code: string }).code, 'DUPLICATE_ACTIVE_PROMO');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
