import test from 'node:test';
import assert from 'node:assert/strict';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { FirestoreJobService } from './firestoreJobService.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import { FOUNDER_SUPER_ADMIN_EMAIL } from '../domain/profileReview.ts';

function seedBaseMarketplaceForJobs(
  db: IndexValidatingFirestoreEngine,
  options: { customerBalance?: number; providerBalance?: number } = {}
) {
  const ts = new Date('2026-12-13T00:00:00.000Z');
  const custBal = options.customerBalance ?? 200;
  const provBal = options.providerBalance ?? 200;

  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'admin_ops',
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
    transferCount: 0,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/admin_ops', {
    uid: 'admin_ops',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    grantedAt: ts,
  });

  db.seed('users/cust_resv_1', {
    uid: 'cust_resv_1',
    displayName: 'Customer One',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('wallets/cust_resv_1', {
    ownerId: 'cust_resv_1',
    currency: 'EGP',
    bookBalance: custBal,
    reservedBalance: 0,
    availableBalance: custBal,
    updatedAt: ts,
  });

  db.seed('users/prov_resv_1', {
    uid: 'prov_resv_1',
    displayName: 'Provider One',
    role: 'PROVIDER',
    kycStatus: 'APPROVED',
    accountStatus: 'ACTIVE',
    isAvailable: true,
    activityType: 'SERVICES',
    lat: 30.0444,
    lng: 31.2357,
    customMatchRadiusMeters: 4000,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/prov_resv_1/private/info', {
    uid: 'prov_resv_1',
    primaryCategoryId: 'plumbing',
    secondaryCategoryIds: [],
    workRegionIds: ['cairo'],
    updatedAt: ts,
  });
  db.seed('wallets/prov_resv_1', {
    ownerId: 'prov_resv_1',
    currency: 'EGP',
    bookBalance: provBal,
    reservedBalance: 0,
    availableBalance: provBal,
    updatedAt: ts,
  });

  db.seed('categories/plumbing', {
    id: 'plumbing',
    nameAr: 'سباكة',
    nameEn: 'Plumbing',
    activityApplicability: 'SERVICES',
    isActive: true,
    openWindowMinutes: 30,
    updatedAt: ts,
  });
  db.seed('platform_settings/global', {
    jobOpenWindowMinutes: 30,
    maxOpenWindowMinutes: 120,
    communicationWindowHours: 24,
    minTopUpEgp: 25,
    defaultCustomerFeeEgp: 30,
    defaultProviderFeeEgp: 40,
    updatedAt: ts,
  });
}

const CUST_ACTOR = {
  uid: 'cust_resv_1',
  email: 'cust1@sanayee.eg',
  emailVerified: true,
};

const PROV_ACTOR = {
  uid: 'prov_resv_1',
  email: 'prov1@sanayee.eg',
  emailVerified: true,
};

const ADMIN_ACTOR = {
  uid: 'admin_ops',
  email: FOUNDER_SUPER_ADMIN_EMAIL,
  emailVerified: true,
};

test('Phase 2 & 3.1: Strict cancelJob & expireJob release exact full reservation amount cleanly', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedBaseMarketplaceForJobs(db, { customerBalance: 150 });
  const jobService = new FirestoreJobService({ db });

  const pub1 = await jobService.publishJob({
    actor: CUST_ACTOR,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Fix kitchen leak',
    description: 'Urgent pipe leak repair',
    idempotencyKey: 'rel_happy_1',
    nowIso: '2026-12-13T10:00:00.000Z',
  });
  assert.equal(pub1.ok, true);
  if (!pub1.ok) return;

  assert.equal(db.readRaw('wallets/cust_resv_1')?.reservedBalance, 30);
  assert.equal(db.readRaw('wallets/cust_resv_1')?.availableBalance, 120);

  const cancelRes = await jobService.cancelJob({
    actor: CUST_ACTOR,
    jobId: pub1.data.job.id,
    nowIso: '2026-12-13T10:05:00.000Z',
  });
  assert.equal(cancelRes.ok, true);
  if (!cancelRes.ok) return;
  assert.equal(cancelRes.data.releasedAmountEgp, 30);
  assert.equal(cancelRes.data.reconciliationRequired, undefined);
  assert.equal(db.readRaw(`job_reservations/${pub1.data.job.id}`)?.status, 'RELEASED');
  assert.equal(db.readRaw('wallets/cust_resv_1')?.reservedBalance, 0);
  assert.equal(db.readRaw('wallets/cust_resv_1')?.availableBalance, 150);
  assert.equal(db.countCollection('reservation_reconciliations'), 0);
});

test('Phase 2.2: Insufficient reservedBalance triggers RECONCILIATION_REQUIRED and NEVER silently Math.min() truncates', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedBaseMarketplaceForJobs(db, { customerBalance: 150 });
  const jobService = new FirestoreJobService({ db });

  const pub = await jobService.publishJob({
    actor: CUST_ACTOR,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Shortfall test job',
    description: 'Testing strict release without silent truncation',
    idempotencyKey: 'rel_shortfall_1',
    nowIso: '2026-12-13T10:00:00.000Z',
  });
  assert.equal(pub.ok, true);
  if (!pub.ok) return;
  const jobId = pub.data.job.id;

  // Simulate corrupted wallet where reservedBalance was drained to 10 (< 30) while maintaining book invariant
  db.seed('wallets/cust_resv_1', {
    ownerId: 'cust_resv_1',
    currency: 'EGP',
    bookBalance: 130,
    reservedBalance: 10,
    availableBalance: 120,
    updatedAt: new Date('2026-12-13T10:01:00.000Z'),
  });

  const cancelRes = await jobService.cancelJob({
    actor: CUST_ACTOR,
    jobId,
    nowIso: '2026-12-13T10:05:00.000Z',
  });
  assert.equal(cancelRes.ok, true);
  if (!cancelRes.ok) return;

  assert.equal(cancelRes.data.releasedAmountEgp, 0);
  assert.equal(cancelRes.data.reconciliationRequired, true);
  assert.equal(cancelRes.data.reconciliationCode, 'INSUFFICIENT_RESERVED_BALANCE');

  // Wallet MUST remain untouched (zero silent 10 EGP partial release)
  assert.equal(db.readRaw('wallets/cust_resv_1')?.reservedBalance, 10);
  assert.equal(db.readRaw('wallets/cust_resv_1')?.availableBalance, 120);

  // Reservation MUST be RECONCILIATION_REQUIRED (NOT RELEASED!)
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.status, 'RECONCILIATION_REQUIRED');
  assert.equal(db.readRaw(`jobs/${jobId}`)?.status, 'EXPIRED');
  assert.equal(db.readRaw(`jobs/${jobId}`)?.reservationReconciliationRequired, true);

  const rec = db.readRaw(`reservation_reconciliations/${jobId}`);
  assert.ok(rec);
  assert.equal(rec?.code, 'INSUFFICIENT_RESERVED_BALANCE');
  assert.equal(rec?.status, 'OPEN');
  assert.equal(rec?.expectedAmountEgp, 30);
  assert.equal(rec?.triggerSource, 'CUSTOMER_CANCEL');
  assert.ok(db.readRaw(`audit_logs/aud_resvrec_can_${jobId}`));

  // Repeat cancel is idempotent and does not re-flag or release anything
  const repeatCancel = await jobService.cancelJob({
    actor: CUST_ACTOR,
    jobId,
    nowIso: '2026-12-13T10:06:00.000Z',
  });
  assert.equal(repeatCancel.ok, true);
  if (repeatCancel.ok) {
    assert.equal(repeatCancel.data.duplicate, true);
    assert.equal(repeatCancel.data.releasedAmountEgp, 0);
    assert.equal(repeatCancel.data.reconciliationRequired, true);
  }
});

test('Phase 2.3–2.6: Missing reservation, owner mismatch, amount mismatch, and corrupted wallet invariants flag RECONCILIATION_REQUIRED', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedBaseMarketplaceForJobs(db, { customerBalance: 300 });
  const jobService = new FirestoreJobService({ db });
  const ts = new Date('2026-12-13T09:00:00.000Z');
  const pastExp = new Date('2026-12-13T09:30:00.000Z');

  // Case A: Non-zero job with MISSING reservation
  db.seed('jobs/job_missing_resv', {
    id: 'job_missing_resv',
    customerId: 'cust_resv_1',
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Missing reservation job',
    description: 'Testing missing reservation reconciliation',
    status: 'OPEN',
    customerGrossFee: 30,
    providerGrossFee: 40,
    openWindowMinutes: 30,
    expiresAt: pastExp,
    createdAt: ts,
    updatedAt: ts,
  });
  const expMissing = await jobService.expireJob({
    jobId: 'job_missing_resv',
    nowIso: '2026-12-13T10:00:00.000Z',
  });
  assert.equal(expMissing.ok, true);
  if (expMissing.ok) {
    assert.equal(expMissing.data.reconciliationRequired, true);
    assert.equal(expMissing.data.reconciliationCode, 'MISSING_RESERVATION_RECORD');
  }
  assert.equal(
    db.readRaw('reservation_reconciliations/job_missing_resv')?.code,
    'MISSING_RESERVATION_RECORD'
  );

  // Case B: Reservation owner mismatch
  db.seed('jobs/job_owner_mismatch', {
    id: 'job_owner_mismatch',
    customerId: 'cust_resv_1',
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Owner mismatch job',
    description: 'Testing owner mismatch',
    status: 'OPEN',
    customerGrossFee: 30,
    providerGrossFee: 40,
    openWindowMinutes: 30,
    expiresAt: pastExp,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('job_reservations/job_owner_mismatch', {
    id: 'job_owner_mismatch',
    jobId: 'job_owner_mismatch',
    customerId: 'someone_else',
    status: 'ACTIVE',
    reservedAmountEgp: 30,
    grossFeeEgp: 30,
    createdAt: ts,
    updatedAt: ts,
  });
  const expOwner = await jobService.expireJob({
    jobId: 'job_owner_mismatch',
    nowIso: '2026-12-13T10:00:00.000Z',
  });
  assert.equal(expOwner.ok, true);
  if (expOwner.ok) {
    assert.equal(expOwner.data.reconciliationCode, 'RESERVATION_OWNER_MISMATCH');
  }

  // Case C: Reservation amount mismatch
  db.seed('jobs/job_amt_mismatch', {
    id: 'job_amt_mismatch',
    customerId: 'cust_resv_1',
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Amount mismatch job',
    description: 'Testing amount mismatch',
    status: 'OPEN',
    customerGrossFee: 30,
    providerGrossFee: 40,
    openWindowMinutes: 30,
    expiresAt: pastExp,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('job_reservations/job_amt_mismatch', {
    id: 'job_amt_mismatch',
    jobId: 'job_amt_mismatch',
    customerId: 'cust_resv_1',
    status: 'ACTIVE',
    reservedAmountEgp: 15,
    grossFeeEgp: 15,
    createdAt: ts,
    updatedAt: ts,
  });
  const expAmt = await jobService.expireJob({
    jobId: 'job_amt_mismatch',
    nowIso: '2026-12-13T10:00:00.000Z',
  });
  assert.equal(expAmt.ok, true);
  if (expAmt.ok) {
    assert.equal(expAmt.data.reconciliationCode, 'RESERVATION_AMOUNT_MISMATCH');
  }

  // Case D: Broken wallet invariant (bookBalance != reservedBalance + availableBalance)
  db.seed('wallets/cust_resv_broken', {
    ownerId: 'cust_resv_broken',
    currency: 'EGP',
    bookBalance: 100,
    reservedBalance: 30,
    availableBalance: 20,
    updatedAt: ts,
  });
  db.seed('jobs/job_broken_wallet', {
    id: 'job_broken_wallet',
    customerId: 'cust_resv_broken',
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Broken wallet job',
    description: 'Testing wallet invariant violation',
    status: 'OPEN',
    customerGrossFee: 30,
    providerGrossFee: 40,
    openWindowMinutes: 30,
    expiresAt: pastExp,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('job_reservations/job_broken_wallet', {
    id: 'job_broken_wallet',
    jobId: 'job_broken_wallet',
    customerId: 'cust_resv_broken',
    status: 'ACTIVE',
    reservedAmountEgp: 30,
    grossFeeEgp: 30,
    createdAt: ts,
    updatedAt: ts,
  });
  const expBroken = await jobService.expireJob({
    jobId: 'job_broken_wallet',
    nowIso: '2026-12-13T10:00:00.000Z',
  });
  assert.equal(expBroken.ok, true);
  if (expBroken.ok) {
    assert.equal(expBroken.data.reconciliationCode, 'WALLET_INVARIANT_VIOLATION');
  }
});

test('Phase 2.7: runMaintenance isolates discrepant jobs with RECONCILIATION_REQUIRED without halting batch or fabricating releases', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedBaseMarketplaceForJobs(db, { customerBalance: 100 });
  const adminOps = new FirestoreAdminOperationsAdapter({ db });
  const jobService = new FirestoreJobService({ db });

  // Publish 2 legitimate jobs (reserves 60 EGP total -> reservedBalance = 60, availableBalance = 40)
  const p1 = await jobService.publishJob({
    actor: CUST_ACTOR,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Valid expired job 1',
    description: 'Should release cleanly',
    idempotencyKey: 'maint_j1',
    nowIso: '2026-12-13T08:00:00.000Z',
  });
  const p2 = await jobService.publishJob({
    actor: CUST_ACTOR,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Valid expired job 2',
    description: 'Should release cleanly',
    idempotencyKey: 'maint_j2',
    nowIso: '2026-12-13T08:01:00.000Z',
  });
  assert.equal(p1.ok && p2.ok, true);

  // Add a 3rd expired job with NO backing reservedBalance in wallet (phantom ACTIVE reservation)
  const ts = new Date('2026-12-13T08:02:00.000Z');
  db.seed('jobs/job_phantom_3', {
    id: 'job_phantom_3',
    customerId: 'cust_resv_1',
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Phantom reservation job',
    description: 'Exceeds actual wallet reservedBalance',
    status: 'OPEN',
    customerGrossFee: 30,
    providerGrossFee: 40,
    openWindowMinutes: 30,
    expiresAt: new Date('2026-12-13T08:32:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('job_reservations/job_phantom_3', {
    id: 'job_phantom_3',
    jobId: 'job_phantom_3',
    customerId: 'cust_resv_1',
    status: 'ACTIVE',
    reservedAmountEgp: 30,
    grossFeeEgp: 30,
    createdAt: ts,
    updatedAt: ts,
  });

  // Bounded batch execution (batchLimit: 2 -> first batch processes 2, second batch finishes remainder)
  const run1 = await adminOps.runMaintenance({
    actor: ADMIN_ACTOR,
    idempotencyKey: 'maint_batch_1',
    batchLimit: 2,
    nowIso: '2026-12-13T10:00:00.000Z',
  });
  assert.equal(run1.ok, true);
  if (!run1.ok) return;
  assert.equal(run1.data.expiredJobsCount, 2);

  const run2 = await adminOps.runMaintenance({
    actor: ADMIN_ACTOR,
    idempotencyKey: 'maint_batch_2',
    batchLimit: 2,
    nowIso: '2026-12-13T10:01:00.000Z',
  });
  assert.equal(run2.ok, true);
  if (!run2.ok) return;
  assert.equal(run2.data.expiredJobsCount, 1);

  // Exact net effect: 60 EGP restored from the 2 valid jobs, 0 fabricated from phantom job!
  assert.equal(db.readRaw('wallets/cust_resv_1')?.reservedBalance, 0);
  assert.equal(db.readRaw('wallets/cust_resv_1')?.availableBalance, 100);
  assert.equal(db.readRaw('job_reservations/job_phantom_3')?.status, 'RECONCILIATION_REQUIRED');
  assert.equal(
    db.readRaw('reservation_reconciliations/job_phantom_3')?.code,
    'INSUFFICIENT_RESERVED_BALANCE'
  );
});

test('Phase 3.2: Hardened acceptJobForMatch blocks missing/invalid reservations and corrupted wallet invariants', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedBaseMarketplaceForJobs(db, { customerBalance: 150, providerBalance: 150 });
  const jobService = new FirestoreJobService({ db });

  // 1. Missing job_reservations doc -> 409 RESERVATION_MISSING even if customer wallet has reservedBalance
  const ts = new Date('2026-12-13T10:00:00.000Z');
  db.seed('wallets/cust_resv_1', {
    ownerId: 'cust_resv_1',
    currency: 'EGP',
    bookBalance: 150,
    reservedBalance: 30,
    availableBalance: 120,
    updatedAt: ts,
  });
  db.seed('jobs/job_no_resv_match', {
    id: 'job_no_resv_match',
    customerId: 'cust_resv_1',
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    lat: 30.0444,
    lng: 31.2357,
    title: 'No resv match',
    description: 'Should reject match without active reservation',
    status: 'OPEN',
    customerGrossFee: 30,
    providerGrossFee: 40,
    openWindowMinutes: 30,
    expiresAt: new Date('2026-12-13T12:00:00.000Z'),
    createdAt: ts,
    updatedAt: ts,
  });

  const missingMatch = await jobService.acceptJobForMatch({
    provider: PROV_ACTOR,
    jobId: 'job_no_resv_match',
    nowIso: '2026-12-13T10:05:00.000Z',
  });
  assert.equal(missingMatch.ok, false);
  if (!missingMatch.ok) {
    assert.equal(missingMatch.httpStatus, 409);
    assert.equal(missingMatch.code, 'RESERVATION_MISSING');
  }

  // 2. Non-ACTIVE reservation -> 409 RESERVATION_INVALID
  db.seed('job_reservations/job_no_resv_match', {
    id: 'job_no_resv_match',
    jobId: 'job_no_resv_match',
    customerId: 'cust_resv_1',
    status: 'RECONCILIATION_REQUIRED',
    reservedAmountEgp: 30,
    grossFeeEgp: 30,
    createdAt: ts,
    updatedAt: ts,
  });
  const invalidResvMatch = await jobService.acceptJobForMatch({
    provider: PROV_ACTOR,
    jobId: 'job_no_resv_match',
    nowIso: '2026-12-13T10:05:00.000Z',
  });
  assert.equal(invalidResvMatch.ok, false);
  if (!invalidResvMatch.ok) {
    assert.equal(invalidResvMatch.httpStatus, 409);
    assert.equal(invalidResvMatch.code, 'RESERVATION_INVALID');
  }

  // 3. Corrupted non-finite provider wallet -> 409 WALLET_NON_FINITE_BALANCE
  db.seed('job_reservations/job_no_resv_match', {
    id: 'job_no_resv_match',
    jobId: 'job_no_resv_match',
    customerId: 'cust_resv_1',
    status: 'ACTIVE',
    reservedAmountEgp: 30,
    grossFeeEgp: 30,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('wallets/prov_resv_1', {
    ownerId: 'prov_resv_1',
    currency: 'EGP',
    bookBalance: Number.NaN,
    reservedBalance: 0,
    availableBalance: 200,
    updatedAt: ts,
  });
  const corruptProvMatch = await jobService.acceptJobForMatch({
    provider: PROV_ACTOR,
    jobId: 'job_no_resv_match',
    nowIso: '2026-12-13T10:05:00.000Z',
  });
  assert.equal(corruptProvMatch.ok, false);
  if (!corruptProvMatch.ok) {
    assert.equal(corruptProvMatch.httpStatus, 409);
    assert.equal(corruptProvMatch.code, 'NON_FINITE_WALLET_BALANCE');
  }
});
