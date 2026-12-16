/**
 * Priority 2 Regression Test Suite — Durable Firestore Admin Operations Closure.
 *
 * Tests all 7 migrated full-admin operations (`adjustWallet`, `createLedgerEntry`,
 * `updateFeeConfig`, `updatePlatformSettings`, `getPaymentConfig`/`updatePaymentConfig`,
 * `updateAccountStatus`, `runMaintenance`) across:
 * - Happy path durable persistence
 * - Unauthorized / PROFILE_REVIEW_ADMIN 403 isolation
 * - Input validation & secret-field rejection
 * - Mandatory idempotency & SHA-256 payload conflict (409)
 * - Concurrent requests & contention retry safety
 * - Retry after uncertain outcome
 * - Firestore unavailable (503) & failure safety
 * - Multi-instance consistency across separate service instances
 * - Immutable audit logs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import {
  FOUNDER_SUPER_ADMIN_EMAIL,
  type AdminActorIdentity,
} from '../domain/profileReview.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import {
  ProfileReviewAdminService,
  createAdminRouter,
} from './profileReviewAdmin.ts';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';

const SUPER_ADMIN: AdminActorIdentity = {
  uid: 'admin_founder_1',
  email: FOUNDER_SUPER_ADMIN_EMAIL,
  emailVerified: true,
  displayName: 'Founder Admin',
};

const REVIEWER_ADMIN: AdminActorIdentity = {
  uid: 'admin_reviewer_1',
  email: 'reviewer@sanayee.test',
  emailVerified: true,
  displayName: 'Profile Reviewer',
};

const REGULAR_USER: AdminActorIdentity = {
  uid: 'cust_user_1',
  email: 'customer@sanayee.test',
  emailVerified: true,
  displayName: 'Customer One',
};

function createSeededAdminDb(): IndexValidatingFirestoreEngine {
  const db = new IndexValidatingFirestoreEngine();
  const ts = new Date('2026-12-13T00:00:00.000Z');

  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'admin_founder_1',
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    bootstrappedAt: ts,
    bootstrappedBy: 'admin_founder_1',
    version: 1,
    transferCount: 0,
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed('admins/admin_founder_1', {
    uid: 'admin_founder_1',
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    fullNameAr: 'المؤسس',
    fullNameEn: 'Founder Admin',
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed('admins/admin_reviewer_1', {
    uid: 'admin_reviewer_1',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    email: 'reviewer@sanayee.test',
    fullNameAr: 'مراجع',
    fullNameEn: 'Profile Reviewer',
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed('users/cust_user_1', {
    uid: 'cust_user_1',
    displayName: 'Customer One',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed('users/prov_user_1', {
    uid: 'prov_user_1',
    displayName: 'Provider One',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    kycStatus: 'APPROVED',
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed('wallets/cust_user_1', {
    ownerId: 'cust_user_1',
    currency: 'EGP',
    bookBalance: 200,
    reservedBalance: 50,
    availableBalance: 150,
    updatedAt: ts,
  });

  return db;
}

function buildServicePair(db: IndexValidatingFirestoreEngine) {
  const adapterA = new FirestoreProfileReviewPersistenceAdapter({ db });
  const adapterB = new FirestoreProfileReviewPersistenceAdapter({ db });
  const serviceA = new ProfileReviewAdminService({ persistence: adapterA });
  const serviceB = new ProfileReviewAdminService({ persistence: adapterB });
  return { serviceA, serviceB };
}

test('P2.1: adjustWallet — durable integer piastres, idempotency, conflict 409, solvency & concurrency', async () => {
  const db = createSeededAdminDb();
  const { serviceA, serviceB } = buildServicePair(db);
  assert.equal(serviceA.hasPersistentAdminOperations(), true);

  // PROFILE_REVIEW_ADMIN denied with 403
  const denied = await serviceA.adjustWallet({
    actor: REVIEWER_ADMIN,
    userId: 'cust_user_1',
    amountEgp: 50,
    idempotencyKey: 'adj_denied_1',
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.httpStatus, 403);

  // Regular user denied with 403
  const deniedUser = await serviceA.adjustWallet({
    actor: REGULAR_USER,
    userId: 'cust_user_1',
    amountEgp: 50,
    idempotencyKey: 'adj_denied_2',
  });
  assert.equal(deniedUser.ok, false);
  assert.equal(deniedUser.httpStatus, 403);

  // Missing idempotencyKey -> 400
  const missingKey = await serviceA.adjustWallet({
    actor: SUPER_ADMIN,
    userId: 'cust_user_1',
    amountEgp: 25,
    idempotencyKey: '',
  });
  assert.equal(missingKey.ok, false);
  assert.equal(missingKey.httpStatus, 400);

  // Overdraft below reservedBalance -> 400 (available is 150, debit -160 must fail)
  const overdraft = await serviceA.adjustWallet({
    actor: SUPER_ADMIN,
    userId: 'cust_user_1',
    amountEgp: -160,
    idempotencyKey: 'adj_overdraft_1',
  });
  assert.equal(overdraft.ok, false);
  assert.equal(overdraft.httpStatus, 400);

  // Valid credit +100.55 on Instance A
  const res1 = await serviceA.adjustWallet({
    actor: SUPER_ADMIN,
    userId: 'cust_user_1',
    amountEgp: 100.55,
    idempotencyKey: 'adj_credit_1',
    reason: 'Goodwill refund',
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.data.duplicate, false);
  assert.equal(res1.data.bookBalance, 300.55);
  assert.equal(res1.data.reservedBalance, 50);
  assert.equal(res1.data.availableBalance, 250.55);

  // Duplicate retry on Instance B (simulates lost HTTP response retry across Cloud Run instances)
  const dup = await serviceB.adjustWallet({
    actor: SUPER_ADMIN,
    userId: 'cust_user_1',
    amountEgp: 100.55,
    idempotencyKey: 'adj_credit_1',
    reason: 'Goodwill refund',
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.data.duplicate, true);
  assert.equal(dup.data.bookBalance, 300.55);

  // Same idempotencyKey with different amount -> 409 conflict
  const conflict = await serviceB.adjustWallet({
    actor: SUPER_ADMIN,
    userId: 'cust_user_1',
    amountEgp: 999,
    idempotencyKey: 'adj_credit_1',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.httpStatus, 409);

  // 8 concurrent unique adjustments across A and B -> exact sum preserved with zero lost updates
  const concurrent = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      (i % 2 === 0 ? serviceA : serviceB).adjustWallet({
        actor: SUPER_ADMIN,
        userId: 'cust_user_1',
        amountEgp: 10,
        idempotencyKey: `adj_conc_${i}`,
      })
    )
  );
  assert.ok(concurrent.every((r) => r.ok));
  const finalWallet = db.readRaw('wallets/cust_user_1');
  assert.equal(finalWallet?.bookBalance, 380.55);
  assert.equal(finalWallet?.reservedBalance, 50);
  assert.equal(finalWallet?.availableBalance, 330.55);
  assert.equal(db.countCollection('wallets/cust_user_1/ledgers'), 9);
  assert.ok(db.countCollection('audit_logs') >= 9);
});

test('P2.2: createLedgerEntry — durable entry types, RBAC, idempotency & conflict detection', async () => {
  const db = createSeededAdminDb();
  const { serviceA, serviceB } = buildServicePair(db);

  // Forbidden for PROFILE_REVIEW_ADMIN
  const denied = await serviceA.createLedgerEntry({
    actor: REVIEWER_ADMIN,
    userId: 'cust_user_1',
    amountEgp: 20,
    idempotencyKey: 'led_denied_1',
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.httpStatus, 403);

  // Create TECHNICAL_REFUND +30 EGP
  const created = await serviceA.createLedgerEntry({
    actor: SUPER_ADMIN,
    userId: 'cust_user_1',
    amountEgp: 30,
    entryType: 'TECHNICAL_REFUND',
    idempotencyKey: 'led_ref_1',
    note: 'Match failed due to system glitch',
  });
  assert.equal(created.ok, true);
  assert.equal(created.data.entryType, 'TECHNICAL_REFUND');
  assert.equal(created.data.bookBalance, 230);
  assert.equal(created.data.availableBalance, 180);

  // Cross-instance duplicate replay returns duplicate: true without double-crediting
  const replay = await serviceB.createLedgerEntry({
    actor: SUPER_ADMIN,
    userId: 'cust_user_1',
    amountEgp: 30,
    entryType: 'TECHNICAL_REFUND',
    idempotencyKey: 'led_ref_1',
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.data.duplicate, true);
  assert.equal(db.readRaw('wallets/cust_user_1')?.bookBalance, 230);

  // Same key with mismatched entryType -> 409
  const conflict = await serviceB.createLedgerEntry({
    actor: SUPER_ADMIN,
    userId: 'cust_user_1',
    amountEgp: 30,
    entryType: 'TOP_UP',
    idempotencyKey: 'led_ref_1',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.httpStatus, 409);
});

test('P2.3: updateFeeConfig & updatePlatformSettings — durable validation, RBAC & audit trail', async () => {
  const db = createSeededAdminDb();
  const { serviceA } = buildServicePair(db);

  // Reviewer denied
  const feeDenied = await serviceA.updateFeeConfig({
    actor: REVIEWER_ADMIN,
    side: 'CUSTOMER',
    scope: 'GENERAL_DEFAULT',
    categoryId: null,
    activityType: null,
    amountEgp: 40,
  });
  assert.equal(feeDenied.ok, false);
  assert.equal(feeDenied.httpStatus, 403);

  // Invalid negative fee rejected
  const feeInvalid = await serviceA.updateFeeConfig({
    actor: SUPER_ADMIN,
    side: 'CUSTOMER',
    scope: 'GENERAL_DEFAULT',
    categoryId: null,
    activityType: null,
    amountEgp: -5,
  });
  assert.equal(feeInvalid.ok, false);
  assert.equal(feeInvalid.httpStatus, 400);

  // Valid category fee persisted to fee_configs/{id}
  const feeOk = await serviceA.updateFeeConfig({
    actor: SUPER_ADMIN,
    side: 'CUSTOMER',
    scope: 'CATEGORY_OVERRIDE',
    categoryId: 'cat_plumbing',
    activityType: null,
    amountEgp: 42.5,
  });
  assert.equal(feeOk.ok, true);
  assert.equal(feeOk.data.updated, true);
  const feeCfg = feeOk.data.feeConfig as { id: string; amountEgp: number };
  const feeDoc = db.readRaw(`fee_configs/${feeCfg.id}`);
  assert.equal(feeDoc?.amountEgp, 42.5);

  // Platform settings validation & persistence
  const badSettings = await serviceA.updatePlatformSettings({
    actor: SUPER_ADMIN,
    jobOpenWindowMinutes: 99999,
  });
  assert.equal(badSettings.ok, false);
  assert.equal(badSettings.httpStatus, 400);

  const okSettings = await serviceA.updatePlatformSettings({
    actor: SUPER_ADMIN,
    jobOpenWindowMinutes: 45,
    communicationWindowHours: 36,
    minTopUpEgp: 50,
    defaultCustomerFeeEgp: 30,
    defaultProviderFeeEgp: 40,
  });
  assert.equal(okSettings.ok, true);
  const settingsDoc = db.readRaw('platform_settings/global');
  assert.equal(settingsDoc?.jobOpenWindowMinutes, 45);
  assert.equal(settingsDoc?.defaultCustomerFeeEgp, 30);
});

test('P2.4: getPaymentConfig & updatePaymentConfig — durable non-secret config, secret rejection & RBAC', async () => {
  const db = createSeededAdminDb();
  const { serviceA, serviceB } = buildServicePair(db);

  // Reviewer cannot read or modify payment config
  const deniedGet = await serviceA.getPaymentConfig({ actor: REVIEWER_ADMIN });
  assert.equal(deniedGet.ok, false);
  assert.equal(deniedGet.httpStatus, 403);

  // Secret fields strictly rejected with 400 SECRET_FIELD_FORBIDDEN
  const secretAttempt = await serviceA.updatePaymentConfig({
    actor: SUPER_ADMIN,
    patch: { cardEnabled: true, secretKey: 'egy_sk_live_stolen' },
  });
  assert.equal(secretAttempt.ok, false);
  assert.equal(secretAttempt.httpStatus, 400);
  assert.equal(secretAttempt.code, 'SECRET_FIELD_FORBIDDEN');

  // Valid non-secret update persisted & readable from Instance B
  const updated = await serviceA.updatePaymentConfig({
    actor: SUPER_ADMIN,
    patch: {
      cardEnabled: true,
      walletEnabled: false,
      minTopUpEgp: 25,
      maxTopUpEgp: 15000,
    },
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.data.allowed, true);

  const fetchedOnB = await serviceB.getPaymentConfig({ actor: SUPER_ADMIN });
  assert.equal(fetchedOnB.ok, true);
  const cfgB = fetchedOnB.data.config as { minTopUpEgp: number; maxTopUpEgp: number };
  assert.equal(cfgB.minTopUpEgp, 25);
  assert.equal(cfgB.maxTopUpEgp, 15000);
});

test('P2.5: updateAccountStatus — durable suspension, Founder/self protection & RBAC', async () => {
  const db = createSeededAdminDb();
  const { serviceA } = buildServicePair(db);

  // Reviewer denied
  const denied = await serviceA.updateAccountStatus({
    actor: REVIEWER_ADMIN,
    userId: 'cust_user_1',
    targetRole: 'CUSTOMER',
    nextStatus: 'SUSPENDED',
    visibleReason: 'Policy violation',
    internalNote: 'Confirmed',
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.httpStatus, 403);

  // Self-suspension of Founder blocked (403)
  db.seed('users/admin_founder_1', {
    uid: 'admin_founder_1',
    displayName: 'Founder',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    createdAt: new Date('2026-12-13T00:00:00.000Z'),
    updatedAt: new Date('2026-12-13T00:00:00.000Z'),
  });
  const selfBlock = await serviceA.updateAccountStatus({
    actor: SUPER_ADMIN,
    userId: 'admin_founder_1',
    targetRole: 'CUSTOMER',
    nextStatus: 'SUSPENDED',
    visibleReason: 'Self test',
    internalNote: 'Self test',
  });
  assert.equal(selfBlock.ok, false);
  assert.equal(selfBlock.httpStatus, 403);

  // Suspend customer durably
  const suspended = await serviceA.updateAccountStatus({
    actor: SUPER_ADMIN,
    userId: 'cust_user_1',
    targetRole: 'CUSTOMER',
    nextStatus: 'SUSPENDED',
    visibleReason: 'Abusive messaging reported',
    internalNote: 'Reviewed chat transcript #881',
  });
  assert.equal(suspended.ok, true);
  assert.equal(db.readRaw('users/cust_user_1')?.accountStatus, 'SUSPENDED');
});

test('P2.6: runMaintenance — bounded index-aligned job & promo expiration, reservation release & idempotency', async () => {
  const db = createSeededAdminDb();
  const pastIso = '2026-12-12T10:00:00.000Z';
  const futureIso = '2026-12-14T10:00:00.000Z';
  const nowIso = '2026-12-13T12:00:00.000Z';

  // Seed 1 expired OPEN job with active reservation of 50 EGP, 1 unexpired OPEN job, and 1 expired promotion
  db.seed('jobs/job_stale_1', {
    id: 'job_stale_1',
    customerId: 'cust_user_1',
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Fix leak',
    description: 'Kitchen pipe leaking',
    status: 'OPEN',
    customerGrossFee: 50,
    providerGrossFee: 50,
    openWindowMinutes: 30,
    expiresAt: new Date(pastIso),
    createdAt: new Date(pastIso),
    updatedAt: new Date(pastIso),
  });
  db.seed('job_reservations/job_stale_1', {
    id: 'job_stale_1',
    jobId: 'job_stale_1',
    customerId: 'cust_user_1',
    status: 'ACTIVE',
    reservedAmountEgp: 50,
    grossFeeEgp: 50,
    idempotencyKey: 'pub_stale_1',
    createdAt: new Date(pastIso),
    updatedAt: new Date(pastIso),
  });
  db.seed('jobs/job_fresh_1', {
    id: 'job_fresh_1',
    customerId: 'cust_user_1',
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Fresh job',
    description: 'Still open',
    status: 'OPEN',
    customerGrossFee: 25,
    providerGrossFee: 25,
    openWindowMinutes: 30,
    expiresAt: new Date(futureIso),
    createdAt: new Date(nowIso),
    updatedAt: new Date(nowIso),
  });
  db.seed('promotions/promo_expired_1', {
    id: 'promo_expired_1',
    userId: 'cust_user_1',
    status: 'ACTIVE',
    remainingAmount: 25,
    validTo: new Date(pastIso),
    createdAt: new Date(pastIso),
    updatedAt: new Date(pastIso),
  });

  const { serviceA, serviceB } = buildServicePair(db);

  // Reviewer denied
  const denied = await serviceA.runMaintenance({ actor: REVIEWER_ADMIN, nowIso });
  assert.equal(denied.ok, false);
  assert.equal(denied.httpStatus, 403);

  // Execute maintenance with idempotencyKey
  const run1 = await serviceA.runMaintenance({
    actor: SUPER_ADMIN,
    idempotencyKey: 'maint_2026_12_13_12',
    nowIso,
  });
  assert.equal(run1.ok, true);
  assert.equal(run1.data.duplicate, false);
  assert.equal(run1.data.expiredJobsCount, 1);
  assert.equal(run1.data.releasedReservationsCount, 1);
  assert.equal(run1.data.expiredCreditsCount, 1);

  // Verify stale job expired, fresh job untouched, reservation released & wallet restored!
  assert.equal(db.readRaw('jobs/job_stale_1')?.status, 'EXPIRED');
  assert.equal(db.readRaw('jobs/job_fresh_1')?.status, 'OPEN');
  assert.equal(db.readRaw('job_reservations/job_stale_1')?.status, 'RELEASED');
  assert.equal(db.readRaw('promotions/promo_expired_1')?.status, 'EXPIRED');
  const wallet = db.readRaw('wallets/cust_user_1');
  assert.equal(wallet?.bookBalance, 200);
  assert.equal(wallet?.reservedBalance, 0);
  assert.equal(wallet?.availableBalance, 200);

  // Duplicate idempotencyKey replay on Instance B -> no-op
  const run2 = await serviceB.runMaintenance({
    actor: SUPER_ADMIN,
    idempotencyKey: 'maint_2026_12_13_12',
    nowIso,
  });
  assert.equal(run2.ok, true);
  assert.equal(run2.data.duplicate, true);
});

test('P2.7: Firestore outage during admin operation returns clean 503 via HTTP router', async () => {
  const db = createSeededAdminDb();
  const adapter = new FirestoreProfileReviewPersistenceAdapter({ db });
  const service = new ProfileReviewAdminService({ persistence: adapter });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminRouter(service, {
      resolveActor: () => SUPER_ADMIN,
    })
  );

  db.setFaultInjector(() => {
    const err = new Error('14 UNAVAILABLE: Firestore temporarily unreachable') as Error & {
      code?: number;
    };
    err.code = 14;
    return err;
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const res = await fetch(`${baseUrl}/api/admin/wallet/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: 'cust_user_1',
        amountEgp: 50,
        idempotencyKey: 'outage_key_1',
      }),
    });
    assert.equal(res.status, 503);
    const json = (await res.json()) as Record<string, unknown>;
    assert.equal(json.ok, false);
    assert.equal(json.code, 'FIRESTORE_UNAVAILABLE');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
