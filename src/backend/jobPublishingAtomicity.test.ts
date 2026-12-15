/**
 * Priority 3 Regression Test Suite — Atomic Job Publishing, Match Fee Reservation,
 * Cancellation/Expiration Release, Matching Guards & Firestore Rules Enforcement.
 *
 * Covers all 17 required Priority 3 edge cases plus structural verification of `firestore.rules`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FirestoreJobService,
  type JobActorIdentity,
} from './firestoreJobService.ts';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';

const CUSTOMER_ACTOR: JobActorIdentity = {
  uid: 'cust_job_1',
  email: 'cust1@sanayee.test',
  emailVerified: true,
};

const OTHER_CUSTOMER: JobActorIdentity = {
  uid: 'cust_job_2',
  email: 'cust2@sanayee.test',
  emailVerified: true,
};

const PROVIDER_ACTOR: JobActorIdentity = {
  uid: 'prov_job_1',
  email: 'prov1@sanayee.test',
  emailVerified: true,
};

const SUSPENDED_CUSTOMER: JobActorIdentity = {
  uid: 'cust_suspended_1',
  email: 'suspended@sanayee.test',
  emailVerified: true,
};

function createJobTestDb(initialCustomerBalance = 100): IndexValidatingFirestoreEngine {
  const db = new IndexValidatingFirestoreEngine();
  const ts = new Date('2026-12-13T00:00:00.000Z');

  db.seed('users/cust_job_1', {
    uid: 'cust_job_1',
    displayName: 'Customer One',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('wallets/cust_job_1', {
    ownerId: 'cust_job_1',
    currency: 'EGP',
    bookBalance: initialCustomerBalance,
    reservedBalance: 0,
    availableBalance: initialCustomerBalance,
    updatedAt: ts,
  });

  db.seed('users/cust_job_2', {
    uid: 'cust_job_2',
    displayName: 'Customer Two',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed('users/cust_suspended_1', {
    uid: 'cust_suspended_1',
    displayName: 'Suspended Customer',
    role: 'CUSTOMER',
    accountStatus: 'SUSPENDED',
    profileReviewStatus: 'APPROVED',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('wallets/cust_suspended_1', {
    ownerId: 'cust_suspended_1',
    currency: 'EGP',
    bookBalance: 500,
    reservedBalance: 0,
    availableBalance: 500,
    updatedAt: ts,
  });

  db.seed('users/prov_job_1', {
    uid: 'prov_job_1',
    displayName: 'Provider One',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    kycStatus: 'APPROVED',
    isAvailable: true,
    activityType: 'SERVICES',
    lat: 30.0444,
    lng: 31.2357,
    customMatchRadiusMeters: 4000,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/prov_job_1/private/info', {
    uid: 'prov_job_1',
    primaryCategoryId: 'plumbing',
    secondaryCategoryIds: [],
    workRegionIds: ['cairo'],
    updatedAt: ts,
  });
  db.seed('wallets/prov_job_1', {
    ownerId: 'prov_job_1',
    currency: 'EGP',
    bookBalance: 200,
    reservedBalance: 0,
    availableBalance: 200,
    updatedAt: ts,
  });

  db.seed('categories/plumbing', {
    id: 'plumbing',
    nameEn: 'Plumbing',
    openWindowMinutes: 45,
  });

  db.seed('fee_configs/fee_customer_category_override_plumbing_all', {
    id: 'fee_customer_category_override_plumbing_all',
    side: 'CUSTOMER',
    scope: 'CATEGORY_OVERRIDE',
    categoryId: 'plumbing',
    activityType: null,
    amountEgp: 30,
    updatedAt: ts,
    updatedBy: 'admin_founder_1',
  });

  db.seed('fee_configs/fee_provider_category_override_plumbing_all', {
    id: 'fee_provider_category_override_plumbing_all',
    side: 'PROVIDER',
    scope: 'CATEGORY_OVERRIDE',
    categoryId: 'plumbing',
    activityType: null,
    amountEgp: 40,
    updatedAt: ts,
    updatedBy: 'admin_founder_1',
  });

  db.seed('platform_settings/global', {
    jobOpenWindowMinutes: 30,
    communicationWindowHours: 24,
    defaultCustomerFeeEgp: 25,
    defaultProviderFeeEgp: 35,
  });

  return db;
}

test('P3.1 & P3.2: Happy path atomic publish + server-calculated fees (ignoring client fees) & insufficient balance', async () => {
  const db = createJobTestDb(100);
  const service = new FirestoreJobService({ db });

  // Publish job -> server resolves plumbing fees (30 EGP customer, 40 EGP provider, 45m window)
  const pub = await service.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Repair bathroom pipe',
    description: 'Leaking pipe under sink needs replacement',
    lat: 30.0444,
    lng: 31.2357,
    idempotencyKey: 'pub_happy_1',
    nowIso: '2026-12-13T10:00:00.000Z',
  });

  assert.equal(pub.ok, true);
  assert.equal(pub.httpStatus, 201);
  assert.equal(pub.data.duplicate, false);
  assert.equal(pub.data.job.status, 'OPEN');
  assert.equal(pub.data.job.customerGrossFee, 30);
  assert.equal(pub.data.job.providerGrossFee, 40);
  assert.equal(pub.data.job.openWindowMinutes, 45);
  assert.equal(pub.data.reservation.status, 'ACTIVE');
  assert.equal(pub.data.reservation.reservedAmountEgp, 30);
  assert.equal(pub.data.walletSnapshot.bookBalance, 100);
  assert.equal(pub.data.walletSnapshot.reservedBalance, 30);
  assert.equal(pub.data.walletSnapshot.availableBalance, 70);

  // Verify persisted job, reservation, idempotency, and audit docs exist atomically
  assert.equal(db.readRaw(`jobs/${pub.data.job.id}`)?.status, 'OPEN');
  assert.equal(db.readRaw(`job_reservations/${pub.data.job.id}`)?.status, 'ACTIVE');
  assert.ok(db.readRaw(`audit_logs/aud_jobpub_${pub.data.job.id}`));

  // Insufficient balance test (customer has 20 EGP, needs 30 EGP) -> 400, zero job/reservation created
  const dbLow = createJobTestDb(20);
  const lowSvc = new FirestoreJobService({ db: dbLow });
  const lowRes = await lowSvc.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Fix leak',
    description: 'Not enough balance',
    idempotencyKey: 'pub_low_1',
  });
  assert.equal(lowRes.ok, false);
  assert.equal(lowRes.httpStatus, 400);
  assert.equal(lowRes.code, 'INSUFFICIENT_BALANCE');
  assert.equal(dbLow.countCollection('jobs'), 0);
  assert.equal(dbLow.countCollection('job_reservations'), 0);
});

test('P3.3: Simultaneous publishing with balance for only ONE job allows exactly 1 and rejects the other', async () => {
  // Customer has 35 EGP; plumbing fee is 30 EGP -> can only afford 1 job!
  const db = createJobTestDb(35);
  const service = new FirestoreJobService({ db });

  const [r1, r2, r3] = await Promise.all([
    service.publishJob({
      actor: CUSTOMER_ACTOR,
      craftId: 'plumbing',
      activityType: 'SERVICES',
      regionId: 'cairo',
      title: 'Race job A',
      description: 'Concurrent job A',
      idempotencyKey: 'pub_race_A',
    }),
    service.publishJob({
      actor: CUSTOMER_ACTOR,
      craftId: 'plumbing',
      activityType: 'SERVICES',
      regionId: 'cairo',
      title: 'Race job B',
      description: 'Concurrent job B',
      idempotencyKey: 'pub_race_B',
    }),
    service.publishJob({
      actor: CUSTOMER_ACTOR,
      craftId: 'plumbing',
      activityType: 'SERVICES',
      regionId: 'cairo',
      title: 'Race job C',
      description: 'Concurrent job C',
      idempotencyKey: 'pub_race_C',
    }),
  ]);

  const successes = [r1, r2, r3].filter((r) => r.ok);
  const failures = [r1, r2, r3].filter((r) => !r.ok);
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 2);
  assert.ok(failures.every((f) => !f.ok && f.code === 'INSUFFICIENT_BALANCE'));

  assert.equal(db.countCollection('jobs'), 1);
  assert.equal(db.countCollection('job_reservations'), 1);
  const wallet = db.readRaw('wallets/cust_job_1');
  assert.equal(wallet?.bookBalance, 35);
  assert.equal(wallet?.reservedBalance, 30);
  assert.equal(wallet?.availableBalance, 5);
});

test('P3.4, P3.5 & P3.12: Duplicate idempotency key, payload conflict (409) & retry after uncertain response', async () => {
  const db = createJobTestDb(100);
  const serviceA = new FirestoreJobService({ db });
  const serviceB = new FirestoreJobService({ db });

  const baseReq = {
    actor: CUSTOMER_ACTOR,
    craftId: 'plumbing',
    activityType: 'SERVICES' as const,
    regionId: 'cairo',
    title: 'Install water heater',
    description: 'Need technician to install electric heater',
    idempotencyKey: 'pub_idem_1',
  };

  const first = await serviceA.publishJob(baseReq);
  assert.equal(first.ok, true);

  // Retry same key on second instance (simulating lost HTTP response) -> duplicate=true, same jobId, NO double reservation
  const replay = await serviceB.publishJob(baseReq);
  assert.equal(replay.ok, true);
  assert.equal(replay.data.duplicate, true);
  assert.equal(replay.data.job.id, first.data.job.id);
  assert.equal(db.countCollection('jobs'), 1);
  assert.equal(db.readRaw('wallets/cust_job_1')?.reservedBalance, 30);

  // Same key with DIFFERENT payload -> 409 IDEMPOTENCY_KEY_CONFLICT
  const conflict = await serviceB.publishJob({
    ...baseReq,
    title: 'Completely different job title',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.httpStatus, 409);
  assert.equal(conflict.code, 'IDEMPOTENCY_KEY_CONFLICT');
});

test('P3.6–P3.9: Invalid payload, unauthorized caller, role mismatch (PROVIDER -> 403), suspended customer (403)', async () => {
  const db = createJobTestDb(100);
  const service = new FirestoreJobService({ db });

  // Unauthenticated -> 401
  const unauth = await service.publishJob({
    actor: null,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Test job',
    description: 'Description',
    idempotencyKey: 'key_unauth_1',
  });
  assert.equal(unauth.ok, false);
  assert.equal(unauth.httpStatus, 401);

  // Invalid payload (short title) -> 400
  const invalid = await service.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'a',
    description: 'b',
    idempotencyKey: 'key_invalid_2',
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.httpStatus, 400);

  // PROVIDER cannot publish a customer job -> 403
  const provDenied = await service.publishJob({
    actor: PROVIDER_ACTOR,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Provider trying to publish',
    description: 'Should be rejected by role check',
    idempotencyKey: 'key_prov_3',
  });
  assert.equal(provDenied.ok, false);
  assert.equal(provDenied.httpStatus, 403);
  assert.equal(provDenied.code, 'ROLE_MISMATCH');

  // SUSPENDED customer rejected -> 403
  const suspDenied = await service.publishJob({
    actor: SUSPENDED_CUSTOMER,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Suspended trying to publish',
    description: 'Should be rejected by account status check',
    idempotencyKey: 'key_susp_4',
  });
  assert.equal(suspDenied.ok, false);
  assert.equal(suspDenied.httpStatus, 403);
  assert.equal(suspDenied.code, 'ACCOUNT_SUSPENDED');
});

test('P3.10 & P3.11: Transient tx contention retry succeeds; hard failure leaves zero partial job or reservation', async () => {
  const db = createJobTestDb(100);
  const service = new FirestoreJobService({ db });

  // Inject 2 transient 'aborted' errors -> runWithContentionRetry recovers on 3rd attempt
  let failCount = 0;
  db.setFaultInjector((op) => {
    if (op === 'transaction' && failCount < 2) {
      failCount += 1;
      const err = new Error('aborted: simulated contention') as Error & { code?: string };
      err.code = 'aborted';
      return err;
    }
    return null;
  });

  const recovered = await service.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Retryable job',
    description: 'Recovers after transient contention',
    idempotencyKey: 'pub_retry_ok',
  });
  assert.equal(recovered.ok, true);
  assert.equal(db.countCollection('jobs'), 1);

  // Inject hard permanent failure -> fails closed (503 PROMOTION_LOOKUP_FAILED or thrown error)
  // and leaves ZERO additional job or reservation
  db.setFaultInjector(() => {
    const err = new Error('14 UNAVAILABLE: Hard outage') as Error & { code?: number };
    err.code = 14;
    return err;
  });

  let outageThrew = false;
  let outageResult: Awaited<ReturnType<typeof service.publishJob>> | null = null;
  try {
    outageResult = await service.publishJob({
      actor: CUSTOMER_ACTOR,
      craftId: 'plumbing',
      activityType: 'SERVICES',
      regionId: 'cairo',
      title: 'Failed outage job',
      description: 'Must leave zero partial state',
      idempotencyKey: 'pub_outage_fail',
    });
  } catch {
    outageThrew = true;
  }
  if (!outageThrew) {
    assert.ok(outageResult && !outageResult.ok);
    assert.equal(outageResult.httpStatus, 503);
    assert.equal(outageResult.code, 'PROMOTION_LOOKUP_FAILED');
  }
  assert.equal(db.countCollection('jobs'), 1);
  assert.equal(db.countCollection('job_reservations'), 1);
  assert.equal(db.readRaw('wallets/cust_job_1')?.reservedBalance, 30);
});

test('P3.13–P3.16: Cancellation + duplicate cancel idempotency + expiration + matching blocked after cancel/expire', async () => {
  const db = createJobTestDb(100);
  const service = new FirestoreJobService({ db });

  // Job 1: Publish -> Cancel -> Duplicate Cancel -> Matching blocked
  const pub1 = await service.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Job to cancel',
    description: 'Testing atomic cancellation and fee release',
    idempotencyKey: 'pub_can_1',
    nowIso: '2026-12-13T10:00:00.000Z',
  });
  assert.equal(pub1.ok, true);
  const jobId1 = pub1.data.job.id;

  // Another customer cannot cancel -> 403
  const wrongOwner = await service.cancelJob({
    actor: OTHER_CUSTOMER,
    jobId: jobId1,
  });
  assert.equal(wrongOwner.ok, false);
  assert.equal(wrongOwner.httpStatus, 403);

  // Owner cancels -> reservation released cleanly
  const can1 = await service.cancelJob({
    actor: CUSTOMER_ACTOR,
    jobId: jobId1,
    nowIso: '2026-12-13T10:05:00.000Z',
  });
  assert.equal(can1.ok, true);
  assert.equal(can1.data.duplicate, false);
  assert.equal(can1.data.releasedAmountEgp, 30);
  assert.equal(can1.data.walletSnapshot.reservedBalance, 0);
  assert.equal(can1.data.walletSnapshot.availableBalance, 100);

  // Duplicate cancel -> idempotent no-op, zero double release!
  const can2 = await service.cancelJob({
    actor: CUSTOMER_ACTOR,
    jobId: jobId1,
    nowIso: '2026-12-13T10:06:00.000Z',
  });
  assert.equal(can2.ok, true);
  assert.equal(can2.data.duplicate, true);
  assert.equal(can2.data.releasedAmountEgp, 0);
  assert.equal(db.readRaw('wallets/cust_job_1')?.availableBalance, 100);

  // Provider attempting to match cancelled job -> 409 JOB_NOT_OPEN
  const matchAfterCancel = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId: jobId1,
    nowIso: '2026-12-13T10:07:00.000Z',
  });
  assert.equal(matchAfterCancel.ok, false);
  assert.equal(matchAfterCancel.httpStatus, 409);
  assert.equal(matchAfterCancel.code, 'JOB_NOT_OPEN');

  // Job 2: Publish -> Matching after expiresAt blocked (409 JOB_EXPIRED) -> expireJob releases reservation
  const pub2 = await service.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Job to expire',
    description: 'Testing expiration and matching guard',
    idempotencyKey: 'pub_exp_2',
    nowIso: '2026-12-13T10:00:00.000Z',
  });
  assert.equal(pub2.ok, true);
  const jobId2 = pub2.data.job.id;

  // Attempt accept after 45m window elapsed (even before background sweeper runs!) -> 409 JOB_EXPIRED
  const lateAccept = await service.acceptJobForMatch({
    provider: PROVIDER_ACTOR,
    jobId: jobId2,
    nowIso: '2026-12-13T11:00:00.000Z',
  });
  assert.equal(lateAccept.ok, false);
  assert.equal(lateAccept.httpStatus, 409);
  assert.equal(lateAccept.code, 'JOB_EXPIRED');

  // Expire job -> reservation released
  const exp = await service.expireJob({
    jobId: jobId2,
    nowIso: '2026-12-13T11:01:00.000Z',
  });
  assert.equal(exp.ok, true);
  assert.equal(exp.data.expired, true);
  assert.equal(exp.data.releasedAmountEgp, 30);
  assert.equal(db.readRaw('wallets/cust_job_1')?.reservedBalance, 0);
  assert.equal(db.readRaw('wallets/cust_job_1')?.availableBalance, 100);
});

test('P3.17: firestore.rules blocks direct client OPEN job creation and fee/reservation tampering', () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

  // Direct client create on jobs must restrict to DRAFT with zeroed fees
  assert.match(rulesText, /request\.resource\.data\.status == 'DRAFT'/);
  assert.match(rulesText, /request\.resource\.data\.customerGrossFee == 0/);
  assert.match(rulesText, /request\.resource\.data\.providerGrossFee == 0/);

  // Regular client updates on jobs cannot transition DRAFT -> OPEN or alter fees
  assert.match(rulesText, /resource\.data\.status == 'DRAFT'/);
  assert.match(rulesText, /request\.resource\.data\.customerGrossFee == resource\.data\.customerGrossFee/);
  assert.match(rulesText, /request\.resource\.data\.providerGrossFee == resource\.data\.providerGrossFee/);

  // job_reservations & job_publish_idempotency locked strictly to server-only writes (P0-03)
  assert.match(rulesText, /match \/job_reservations\/\{reservationId\}/);
  assert.match(rulesText, /match \/job_publish_idempotency\/\{keyId\}/);
  const resIdx = rulesText.indexOf('match /job_reservations/{reservationId}');
  const idemIdx = rulesText.indexOf('match /job_publish_idempotency/{keyId}');
  const resBlock = rulesText.slice(resIdx, idemIdx);
  assert.match(resBlock, /allow create, update, delete: if false;/);
});
