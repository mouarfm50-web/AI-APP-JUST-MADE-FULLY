/**
 * Comprehensive Automated Test Suite for Sanayee Account Deletion & Data Retention v1.0.
 *
 * Covers all 15 product/operational scenarios + 13 security, integrity, rules,
 * scheduled maintenance, and client parsing tests (28 total tests) running against
 * `IndexValidatingFirestoreEngine` (strictly validating all `firestore.indexes.json`
 * composite indexes) and real Express HTTP routers via `createApiApp`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type express from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { createApiApp } from '../../server.ts';
import { PaymobPaymentService } from './paymob.ts';
import { AdminAuthError, type AccountDeletionAuthClient } from './firebaseAdminAuth.ts';
import {
  ACCOUNT_DELETION_CONFIRMATION_PHRASE_AR,
  ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
  ACCOUNT_DELETION_GRACE_PERIOD_MS,
  createAccountDeletionRouter,
  FirestoreAccountDeletionService,
  normalizeVerifiedUserOwnedObjectPath,
  type AccountDeletionStorageClient,
} from './firestoreAccountDeletionService.ts';
import { createMeRouter, FirestoreAccountService } from './firestoreAccountService.ts';
import { createJobsRouter, FirestoreJobService } from './firestoreJobService.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { createAdminRouter, ProfileReviewAdminService } from './profileReviewAdmin.ts';
import {
  clearMaintenanceJwksCacheForTests,
  createScheduledMaintenanceHandler,
  type GoogleOidcJwksResponse,
} from './scheduledMaintenance.ts';
import { FOUNDER_OWNERSHIP_DOC_PATH } from './firestoreFounderOwnership.ts';
import { FOUNDER_SUPER_ADMIN_EMAIL, type AdminActorIdentity } from '../domain/profileReview.ts';
import {
  formatGraceCountdown,
  isConfirmationPhraseValid as clientIsConfirmationPhraseValid,
  isLockedDeletionStatus,
  parseAccountDeletionResponse,
} from '../lib/accountDeletionClient.ts';

const BASE_NOW_ISO = '2026-12-15T12:00:00.000Z';
const BASE_NOW_MS = Date.parse(BASE_NOW_ISO);
const AFTER_30_DAYS_ISO = new Date(BASE_NOW_MS + ACCOUNT_DELETION_GRACE_PERIOD_MS + 60_000).toISOString();

interface AuthSpy extends AccountDeletionAuthClient {
  revokedUids: string[];
  deletedUids: string[];
  failDeleteOnce: boolean;
  failDeleteAlways: boolean;
  simulateNotFoundOnDelete: boolean;
}

function createAuthSpy(): AuthSpy {
  const spy: AuthSpy = {
    revokedUids: [],
    deletedUids: [],
    failDeleteOnce: false,
    failDeleteAlways: false,
    simulateNotFoundOnDelete: false,
    async revokeRefreshTokens(uid: string) {
      spy.revokedUids.push(uid);
      return { revoked: true };
    },
    async deleteUser(uid: string) {
      if (spy.failDeleteAlways) {
        throw new Error('TRANSIENT_AUTH_BACKEND_ERROR');
      }
      if (spy.failDeleteOnce) {
        spy.failDeleteOnce = false;
        throw new Error('TRANSIENT_AUTH_TIMEOUT');
      }
      spy.deletedUids.push(uid);
      if (spy.simulateNotFoundOnDelete) {
        return { deleted: true, alreadyDeleted: true };
      }
      return { deleted: true, alreadyDeleted: false };
    },
  };
  return spy;
}

interface StorageSpy extends AccountDeletionStorageClient {
  deletedPaths: Array<{ uid: string; objectPath: string }>;
  failOnPath: string | null;
  failOnce: boolean;
}

function createStorageSpy(): StorageSpy {
  const spy: StorageSpy = {
    deletedPaths: [],
    failOnPath: null,
    failOnce: false,
    async deleteOwnedObject(params: { uid: string; objectPath: string }) {
      const verified = normalizeVerifiedUserOwnedObjectPath(params.uid, params.objectPath);
      if (!verified) {
        throw new Error('FORBIDDEN_STORAGE_DELETE_PATH');
      }
      if (spy.failOnPath && verified === spy.failOnPath) {
        throw new Error('TRANSIENT_GCS_503');
      }
      if (spy.failOnce) {
        spy.failOnce = false;
        throw new Error('TRANSIENT_GCS_TIMEOUT');
      }
      spy.deletedPaths.push({ uid: params.uid, objectPath: verified });
      return { deleted: true };
    },
  };
  return spy;
}

function makeFreshActor(
  uid: string,
  nowMs: number = BASE_NOW_MS,
  overrides: Partial<AdminActorIdentity> = {}
): AdminActorIdentity {
  return {
    uid,
    email: `${uid}@test.local`,
    displayName: `User ${uid}`,
    emailVerified: true,
    authTime: Math.floor(nowMs / 1000) - 30, // 30s ago (fresh <= 300s)
    ...overrides,
  };
}

function seedCustomer(
  db: IndexValidatingFirestoreEngine,
  uid: string,
  opts: {
    bookBalance?: number;
    reservedBalance?: number;
    availableBalance?: number;
    accountStatus?: string;
    securityHold?: boolean;
    securityHoldNote?: string;
    photoUrl?: string;
  } = {}
) {
  const book = opts.bookBalance ?? 0;
  const reserved = opts.reservedBalance ?? 0;
  const available = opts.availableBalance ?? book - reserved;
  const ts = new Date('2026-11-01T10:00:00.000Z');
  db.seed(`users/${uid}`, {
    uid,
    displayName: `Customer ${uid}`,
    email: `${uid}@test.local`,
    phone: '+201001112233',
    regionId: 'reg_maadi',
    role: 'CUSTOMER',
    accountStatus: opts.accountStatus ?? 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    customerEnabled: true,
    providerEnabled: false,
    baseAddress: '12 Street 9, Maadi',
    lat: 29.9602,
    lng: 31.2569,
    geohash5: 'stq4g',
    geohash6: 'stq4g5',
    ...(opts.photoUrl ? { profilePhotoUrl: opts.photoUrl } : {}),
    ...(opts.securityHold ? { securityHold: true } : {}),
    ...(opts.securityHoldNote ? { securityHoldInternalNote: opts.securityHoldNote } : {}),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed(`users/${uid}/private/info`, {
    uid,
    email: `${uid}@test.local`,
    phone: '+201001112233',
    baseAddress: '12 Street 9, Maadi',
    lat: 29.9602,
    lng: 31.2569,
    deviceTokens: ['fcm_token_secret_1'],
    ...(opts.photoUrl ? { profilePhotoUrl: opts.photoUrl } : {}),
    ...(opts.securityHold ? { securityHold: true } : {}),
    ...(opts.securityHoldNote ? { fraudInvestigationDetails: opts.securityHoldNote } : {}),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed(`wallets/${uid}`, {
    ownerId: uid,
    currency: 'EGP',
    bookBalance: book,
    reservedBalance: reserved,
    availableBalance: available,
    updatedAt: ts,
  });
  if (book > 0) {
    db.seed(`wallets/${uid}/ledgers/led_init_${uid}`, {
      id: `led_init_${uid}`,
      userId: uid,
      entryType: 'TOP_UP',
      amountEgp: book,
      noteAr: 'شحن رصيد أولي',
      noteEn: 'Initial wallet top-up',
      createdAt: ts,
    });
  }
}

function seedProvider(
  db: IndexValidatingFirestoreEngine,
  uid: string,
  opts: {
    bookBalance?: number;
    kycStatus?: string;
    accountStatus?: string;
    frontUrl?: string;
    backUrl?: string;
    storefrontUrl?: string;
  } = {}
) {
  const book = opts.bookBalance ?? 100;
  const ts = new Date('2026-11-01T10:00:00.000Z');
  db.seed(`users/${uid}`, {
    uid,
    displayName: `Provider ${uid}`,
    email: `${uid}@test.local`,
    phone: '+201009998877',
    regionId: 'reg_maadi',
    role: 'PROVIDER',
    providerType: 'SHOP_STORE',
    activityType: 'SERVICES',
    primaryCategoryId: 'cat_plumbing',
    craftIds: ['cat_plumbing'],
    serviceRegionIds: ['reg_maadi'],
    accountStatus: opts.accountStatus ?? 'ACTIVE',
    kycStatus: opts.kycStatus ?? 'APPROVED',
    profileReviewStatus: 'APPROVED',
    customerEnabled: true,
    providerEnabled: true,
    isAvailable: true,
    baseAddress: '45 Degla, Maadi',
    lat: 29.961,
    lng: 31.257,
    geohash5: 'stq4g',
    geohash6: 'stq4g5',
    nationalIdFrontUrl: opts.frontUrl ?? `users/${uid}/kyc/front.jpg`,
    nationalIdBackUrl: opts.backUrl ?? `users/${uid}/kyc/back.jpg`,
    storefrontPhotoUrl: opts.storefrontUrl ?? `users/${uid}/storefront/shop.jpg`,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed(`users/${uid}/private/info`, {
    uid,
    email: `${uid}@test.local`,
    phone: '+201009998877',
    baseAddress: '45 Degla, Maadi',
    lat: 29.961,
    lng: 31.257,
    nationalIdFrontUrl: opts.frontUrl ?? `users/${uid}/kyc/front.jpg`,
    nationalIdBackUrl: opts.backUrl ?? `users/${uid}/kyc/back.jpg`,
    storefrontPhotoUrl: opts.storefrontUrl ?? `users/${uid}/storefront/shop.jpg`,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed(`wallets/${uid}`, {
    ownerId: uid,
    currency: 'EGP',
    bookBalance: book,
    reservedBalance: 0,
    availableBalance: book,
    updatedAt: ts,
  });
}

async function withServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = await new Promise<ReturnType<express.Express['listen']>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function createFullTestApp(params: {
  db: IndexValidatingFirestoreEngine;
  nowMs: () => number;
  authSpy: AuthSpy;
  storageSpy: StorageSpy;
  actors: Record<string, AdminActorIdentity>;
}) {
  const { db, nowMs, authSpy, storageSpy, actors } = params;
  const resolveActor = (req: { headers: Record<string, unknown> }) => {
    const uid = typeof req.headers['x-test-uid'] === 'string' ? req.headers['x-test-uid'] : '';
    if (!uid || !actors[uid]) {
      throw new AdminAuthError(401, 'UNAUTHENTICATED', 'Authentication required', 'يجب تسجيل الدخول');
    }
    return actors[uid];
  };

  const deletionService = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(nowMs()),
  });
  const accountService = new FirestoreAccountService({ db });
  const jobService = new FirestoreJobService({ db });
  const reviewAdapter = new FirestoreProfileReviewPersistenceAdapter({ db });
  reviewAdapter.getAdminOperationsAdapter().setAccountDeletionService(deletionService);
  const adminOpsAdapter = reviewAdapter.getAdminOperationsAdapter();
  const reviewService = new ProfileReviewAdminService({
    persistence: reviewAdapter,
  });

  const paymobService = new PaymobPaymentService({
    envSource: () => ({
      PAYMOB_API_KEY: 'test_key',
      PAYMOB_SECRET_KEY: 'egy_sk_test_secret_1234567890',
      PAYMOB_PUBLIC_KEY: 'egy_pk_test_public_1234567890',
      PAYMOB_HMAC_SECRET: 'hmac_test_secret',
      PAYMOB_INTEGRATION_ID_CARD: '5001',
      APP_URL: 'http://127.0.0.1:3000',
      PAYMOB_WEBHOOK_URL: 'http://127.0.0.1:3000/api/payments/paymob/webhook',
    }),
  });

  const app = createApiApp(paymobService, {
    paymobOptions: {
      requireAuth: true,
      resolveActor: async (req) => {
        try {
          const actor = resolveActor(req);
          return {
            ok: true as const,
            actor: {
              uid: actor.uid,
              email: actor.email ?? '',
              emailVerified: actor.emailVerified,
            },
          };
        } catch (err) {
          if (err instanceof AdminAuthError) {
            return {
              ok: false as const,
              httpStatus: err.httpStatus,
              code: err.code,
              messageEn: err.messageEn,
              messageAr: err.messageAr,
            };
          }
          throw err;
        }
      },
      assertAccountActive: (uid: string) => deletionService.assertAccountActive(uid),
    },
    accountDeletionRouter: createAccountDeletionRouter(deletionService, {
      resolveActor,
    }),
    meRouter: createMeRouter(accountService, {
      resolveActor: async (req) => resolveActor(req),
    }),
    jobsRouter: createJobsRouter(jobService, {
      resolveActor: async (req) => resolveActor(req),
    }),
    adminRouter: createAdminRouter(reviewService, {
      resolveActor: async (req) => resolveActor(req),
    }),
  });

  return { app, deletionService, accountService, jobService, adminOpsAdapter };
}

// ============================================================================
// SCENARIO 1: Standard Customer Deletion Request + Immediate Suspension & Blocking
// ============================================================================
test('Scenario 1: Customer deletion request sets 30-day PENDING_DELETION, revokes tokens, and blocks normal APIs immediately', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s1', { bookBalance: 0 });
  db.seed('platform_settings/global', { defaultCustomerFeeEgp: 20, jobOpenWindowMinutes: 15 });
  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const actors = { cust_s1: makeFreshActor('cust_s1', BASE_NOW_MS) };
  const { app } = createFullTestApp({ db, nowMs: () => BASE_NOW_MS, authSpy, storageSpy, actors });

  await withServer(app, async (baseUrl) => {
    const reqRes = await fetch(`${baseUrl}/api/account/deletion/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'cust_s1' },
      body: JSON.stringify({
        confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
        acknowledgeForfeiture: false,
      }),
    });
    assert.equal(reqRes.status, 201);
    const body = (await reqRes.json()) as {
      ok: boolean;
      data: { request: { status: string; requestedAt: string; gracePeriodEndsAt: string; refreshTokensRevoked: boolean } };
    };
    assert.equal(body.ok, true);
    assert.equal(body.data.request.status, 'PENDING_DELETION');
    assert.equal(body.data.request.refreshTokensRevoked, true);
    const diffMs =
      Date.parse(body.data.request.gracePeriodEndsAt) - Date.parse(body.data.request.requestedAt);
    assert.equal(diffMs, ACCOUNT_DELETION_GRACE_PERIOD_MS);
    assert.deepEqual(authSpy.revokedUids, ['cust_s1']);

    // Even with an unexpired token, normal operations are IMMEDIATELY blocked server-side
    const pubRes = await fetch(`${baseUrl}/api/jobs/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'cust_s1' },
      body: JSON.stringify({
        idempotencyKey: 'pub_s1_blocked_1',
        craftId: 'cat_plumbing',
        activityType: 'SERVICES',
        regionId: 'reg_maadi',
        title: 'Leak fix',
        description: 'Pipe leaking badly',
        addressDetails: '12 Street 9, Maadi',
        lat: 29.96,
        lng: 31.25,
      }),
    });
    assert.equal(pubRes.status, 403);
    const pubJson = (await pubRes.json()) as { code: string };
    assert.equal(pubJson.code, 'ACCOUNT_PENDING_DELETION');

    const actRes = await fetch(`${baseUrl}/api/me/provider/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'cust_s1' },
      body: JSON.stringify({
        displayName: 'Blocked Provider',
        phone: '01012345678',
        providerType: 'CRAFTSMAN',
        activityType: 'SERVICES',
        primaryCategoryId: 'cat_plumbing',
        workRegionIds: ['reg_maadi'],
        baseAddress: 'Maadi',
        lat: 29.96,
        lng: 31.25,
        nationalIdFrontUrl: 'users/cust_s1/kyc/front.jpg',
        nationalIdBackUrl: 'users/cust_s1/kyc/back.jpg',
      }),
    });
    assert.equal(actRes.status, 403);

    const payRes = await fetch(`${baseUrl}/api/payments/paymob/intention`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'cust_s1' },
      body: JSON.stringify({ amountEgp: 100 }),
    });
    assert.equal(payRes.status, 403);
    const payJson = (await payRes.json()) as { code: string };
    assert.equal(payJson.code, 'ACCOUNT_PENDING_DELETION');

    // Read-only /api/account/deletion/status and /api/me/state remain accessible
    const statusRes = await fetch(`${baseUrl}/api/account/deletion/status`, {
      headers: { 'x-test-uid': 'cust_s1' },
    });
    assert.equal(statusRes.status, 200);
    const stateRes = await fetch(`${baseUrl}/api/me/state`, {
      headers: { 'x-test-uid': 'cust_s1' },
    });
    assert.equal(stateRes.status, 200);
  });
});

// ============================================================================
// SCENARIO 2: Grace-Period Cancellation (Idempotent, No Duplicate Audit Logs)
// ============================================================================
test('Scenario 2: Grace-period cancellation restores ACTIVE, resumes ops, and is idempotent without duplicate audit logs', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s2', { bookBalance: 0 });
  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const actor = makeFreshActor('cust_s2', BASE_NOW_MS);
  const reqRes = await service.requestAccountDeletion({
    actor,
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_AR,
    acknowledgeForfeiture: false,
  });
  assert.equal(reqRes.ok, true);

  // Cancel during grace period
  const cancel1 = await service.cancelAccountDeletion({ actor });
  assert.equal(cancel1.ok, true);
  if (cancel1.ok) {
    assert.equal(cancel1.data.accountStatus, 'ACTIVE');
    assert.equal(cancel1.data.idempotent, false);
    assert.equal(cancel1.data.request?.status, 'CANCELLED');
  }

  const userAfter = (await db.doc('users/cust_s2').get()).data()!;
  assert.equal(userAfter.accountStatus, 'ACTIVE');
  assert.equal(userAfter.activeDeletionRequestId, null);

  // Count cancellation audit logs
  const auditsBefore = (await db.collection('audit_logs').limit(50).get()).docs.filter(
    (d) => d.data()?.action === 'ACCOUNT_DELETION_CANCELLED'
  );
  assert.equal(auditsBefore.length, 1);

  // Replay cancel — idempotent, ZERO duplicate audit logs
  const cancel2 = await service.cancelAccountDeletion({ actor });
  assert.equal(cancel2.ok, true);
  if (cancel2.ok) {
    assert.equal(cancel2.data.idempotent, true);
    assert.equal(cancel2.data.accountStatus, 'ACTIVE');
  }
  const auditsAfter = (await db.collection('audit_logs').limit(50).get()).docs.filter(
    (d) => d.data()?.action === 'ACCOUNT_DELETION_CANCELLED'
  );
  assert.equal(auditsAfter.length, 1);
});

// ============================================================================
// SCENARIO 3: Positive Wallet Balance Forfeiture (Server-Recalculated at Execution)
// ============================================================================
test('Scenario 3: Positive wallet balance requires forfeiture ack, recalculates at execution, writes ONE immutable forfeit ledger', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s3', { bookBalance: 120 });
  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  let currentMs = BASE_NOW_MS;
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(currentMs),
  });
  const actor = makeFreshActor('cust_s3', BASE_NOW_MS);

  // Rejected without explicit forfeiture acknowledgment
  const rejected = await service.requestAccountDeletion({
    actor,
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.code, 'FORFEITURE_ACKNOWLEDGMENT_REQUIRED');
  }

  // Accepted with explicit acknowledgment
  const accepted = await service.requestAccountDeletion({
    actor,
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: true,
  });
  assert.equal(accepted.ok, true);
  assert.ok(accepted.ok);
  assert.equal(accepted.data.request.balanceAtRequest, 120);
  assert.equal(accepted.data.request.acknowledgedBalanceForfeiture, true);
  assert.ok(accepted.data.request.acknowledgedAt);

  // Simulate balance change during grace period (e.g., technical refund added +30 EGP -> 150 EGP)
  db.seed('wallets/cust_s3', {
    ownerId: 'cust_s3',
    currency: 'EGP',
    bookBalance: 150,
    reservedBalance: 0,
    availableBalance: 150,
    updatedAt: new Date(BASE_NOW_MS + 3600_000),
  });

  // Advance past 30-day grace period and execute
  currentMs = Date.parse(AFTER_30_DAYS_ISO);
  const exec = await service.executeDeletionRequest({
    requestId: accepted.data.request.id,
    workerId: 'worker_s3',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(exec.outcome, 'COMPLETED');
  assert.equal(exec.request?.balanceAtExecution, 150);
  assert.ok(exec.request?.forfeitLedgerEntryId);

  // Wallet zeroed atomically
  const walletAfter = (await db.doc('wallets/cust_s3').get()).data()!;
  assert.equal(walletAfter.bookBalance, 0);
  assert.equal(walletAfter.reservedBalance, 0);
  assert.equal(walletAfter.availableBalance, 0);

  // Prior ledger preserved + exactly ONE forfeit ledger entry for -150 EGP
  const ledgers = (await db.collection('wallets/cust_s3/ledgers').limit(50).get()).docs
    .map((d) => d.data())
    .filter((l): l is Record<string, unknown> => Boolean(l));
  assert.equal(ledgers.length, 2);
  const forfeit = ledgers.find((l) => l.entryType === 'ACCOUNT_DELETION_FORFEIT');
  assert.ok(forfeit);
  assert.equal(forfeit.amountEgp, -150);
  assert.equal(forfeit.idempotencyKey, `account_deletion_forfeit:${accepted.data.request.id}`);
  assert.ok(ledgers.some((l) => l.entryType === 'TOP_UP' && l.amountEgp === 120));
});

// ============================================================================
// SCENARIO 4: Zero-Balance Account Deletion (No Forfeiture Ack / No Forfeit Ledger)
// ============================================================================
test('Scenario 4: Zero-balance account succeeds without forfeiture acknowledgment and creates no forfeit ledger entry', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s4', { bookBalance: 0 });
  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const actor = makeFreshActor('cust_s4', BASE_NOW_MS);
  const req = await service.requestAccountDeletion({
    actor,
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.equal(req.ok, true);
  assert.ok(req.ok);

  const exec = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s4',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(exec.outcome, 'COMPLETED');
  assert.equal(exec.request?.balanceAtExecution, 0);
  assert.equal(exec.request?.forfeitLedgerEntryId, null);

  const ledgers = (await db.collection('wallets/cust_s4/ledgers').limit(50).get()).docs;
  assert.equal(ledgers.length, 0);
});

// ============================================================================
// SCENARIO 5: Unmatched OPEN/DRAFT Jobs & Valid-Only Temporary Free-Match Credits
// ============================================================================
test('Scenario 5: Cancels OPEN/DRAFT jobs, preserves MATCHED jobs, releases valid promos without extending validTo, expires past-due promos', async () => {
  const db = new IndexValidatingFirestoreEngine();
  // Wallet has 100 book, 20 reserved (for open job 1), 80 available
  seedCustomer(db, 'cust_s5', { bookBalance: 100, reservedBalance: 20, availableBalance: 80 });
  const ts = new Date('2026-12-15T10:00:00.000Z');
  const validToFuture = '2026-12-25T12:00:00.000Z';
  const validToExpired = '2026-12-10T12:00:00.000Z';

  // OPEN job 1 (pure cash reservation 20 EGP, no promo)
  db.seed('jobs/job_open_1', {
    id: 'job_open_1',
    customerId: 'cust_s5',
    status: 'OPEN',
    title: 'Fix tap',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('job_reservations/job_open_1', {
    id: 'job_open_1',
    jobId: 'job_open_1',
    customerId: 'cust_s5',
    status: 'ACTIVE',
    reservedAmountEgp: 20,
    grossFeeEgp: 20,
    promotionCoverageEgp: 0,
    promotionCreditId: null,
    createdAt: ts,
  });

  // OPEN job 2 (covered by VALID earmarked credit)
  db.seed('jobs/job_open_2', {
    id: 'job_open_2',
    customerId: 'cust_s5',
    status: 'OPEN',
    title: 'Fix shower',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('job_reservations/job_open_2', {
    id: 'job_open_2',
    jobId: 'job_open_2',
    customerId: 'cust_s5',
    status: 'ACTIVE',
    reservedAmountEgp: 0,
    grossFeeEgp: 20,
    promotionCoverageEgp: 20,
    promotionCreditId: 'promo_valid_1',
    createdAt: ts,
  });
  db.seed('promotions/promo_valid_1', {
    id: 'promo_valid_1',
    targetUserId: 'cust_s5',
    targetRole: 'CUSTOMER',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    earmarkedJobId: 'job_open_2',
    validFrom: ts,
    validTo: new Date(validToFuture),
    createdAt: ts,
  });

  // OPEN job 3 (covered by EXPIRED earmarked credit)
  db.seed('jobs/job_open_3', {
    id: 'job_open_3',
    customerId: 'cust_s5',
    status: 'OPEN',
    title: 'Fix sink',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('job_reservations/job_open_3', {
    id: 'job_open_3',
    jobId: 'job_open_3',
    customerId: 'cust_s5',
    status: 'ACTIVE',
    reservedAmountEgp: 0,
    grossFeeEgp: 20,
    promotionCoverageEgp: 20,
    promotionCreditId: 'promo_expired_1',
    createdAt: ts,
  });
  db.seed('promotions/promo_expired_1', {
    id: 'promo_expired_1',
    targetUserId: 'cust_s5',
    targetRole: 'CUSTOMER',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    earmarkedJobId: 'job_open_3',
    validFrom: new Date('2026-11-01T00:00:00.000Z'),
    validTo: new Date(validToExpired),
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
  });

  // DRAFT job
  db.seed('jobs/job_draft_1', {
    id: 'job_draft_1',
    customerId: 'cust_s5',
    status: 'DRAFT',
    title: 'Draft job',
    createdAt: ts,
    updatedAt: ts,
  });

  // MATCHED job (MUST NEVER be cancelled!)
  db.seed('jobs/job_matched_1', {
    id: 'job_matched_1',
    customerId: 'cust_s5',
    status: 'MATCHED',
    title: 'Matched job',
    createdAt: ts,
    updatedAt: ts,
  });

  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const res = await service.requestAccountDeletion({
    actor: makeFreshActor('cust_s5', BASE_NOW_MS),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: true,
  });
  assert.equal(res.ok, true);
  assert.ok(res.ok);
  assert.equal(res.data.request.cancelledOpenJobsCount, 3);
  assert.equal(res.data.request.cancelledDraftJobsCount, 1);

  // OPEN jobs closed cleanly & reservations released
  assert.equal((await db.doc('jobs/job_open_1').get()).data()!.status, 'EXPIRED');
  assert.equal((await db.doc('jobs/job_open_2').get()).data()!.status, 'EXPIRED');
  assert.equal((await db.doc('jobs/job_open_3').get()).data()!.status, 'EXPIRED');
  assert.equal((await db.doc('job_reservations/job_open_1').get()).data()!.status, 'RELEASED');
  assert.equal((await db.doc('job_reservations/job_open_2').get()).data()!.status, 'RELEASED');
  assert.equal((await db.doc('job_reservations/job_open_3').get()).data()!.status, 'RELEASED');

  // Wallet reservedBalance returned to 0 and availableBalance restored to 100
  const wallet = (await db.doc('wallets/cust_s5').get()).data()!;
  assert.equal(wallet.reservedBalance, 0);
  assert.equal(wallet.availableBalance, 100);
  assert.equal(wallet.bookBalance, 100);

  // DRAFT job closed (not deleted)
  const draftDoc = await db.doc('jobs/job_draft_1').get();
  assert.equal(draftDoc.exists, true);
  assert.equal(draftDoc.data()!.status, 'EXPIRED');

  // MATCHED job untouched!
  assert.equal((await db.doc('jobs/job_matched_1').get()).data()!.status, 'MATCHED');

  // Valid promo released WITHOUT extending validTo
  const validPromo = (await db.doc('promotions/promo_valid_1').get()).data()!;
  assert.equal(validPromo.status, 'ACTIVE');
  assert.equal(validPromo.earmarkedJobId, null);
  assert.equal(new Date(validPromo.validTo as Date).toISOString(), validToFuture);

  // Expired promo marked EXPIRED (NEVER revived as usable ACTIVE!)
  const expiredPromo = (await db.doc('promotions/promo_expired_1').get()).data()!;
  assert.equal(expiredPromo.status, 'EXPIRED');
  assert.equal(expiredPromo.earmarkedJobId, null);
});

// ============================================================================
// SCENARIO 6: Blocker — Active Match Obligation
// ============================================================================
test('Scenario 6: Active match blocks final deletion (DELETION_BLOCKED, zero PII erasure) and succeeds once completed', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s6', { bookBalance: 0 });
  db.seed('matches/match_active_1', {
    id: 'match_active_1',
    customerId: 'cust_s6',
    providerId: 'prov_other',
    status: 'ACTIVE',
    communicationExpiresAt: new Date(Date.parse(AFTER_30_DAYS_ISO) + 3600_000),
    createdAt: new Date(BASE_NOW_MS),
  });

  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const req = await service.requestAccountDeletion({
    actor: makeFreshActor('cust_s6', BASE_NOW_MS),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.ok(req.ok);

  const blocked = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s6',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(blocked.outcome, 'BLOCKED');
  assert.ok(blocked.request?.blockReasons.some((b) => b.code === 'ACTIVE_MATCH_OBLIGATION'));
  assert.ok(blocked.request?.nextRetryAt);

  // Zero partial PII erasure!
  const userBlocked = (await db.doc('users/cust_s6').get()).data()!;
  assert.equal(userBlocked.accountStatus, 'DELETION_BLOCKED');
  assert.equal(userBlocked.displayName, 'Customer cust_s6');
  assert.equal(authSpy.deletedUids.length, 0);

  // Mark match COMPLETED -> retry succeeds!
  db.seed('matches/match_active_1', {
    id: 'match_active_1',
    customerId: 'cust_s6',
    providerId: 'prov_other',
    status: 'COMPLETED',
    communicationExpiresAt: new Date(Date.parse(AFTER_30_DAYS_ISO) - 3600_000),
    createdAt: new Date(BASE_NOW_MS),
  });
  const retryIso = new Date(Date.parse(blocked.request!.nextRetryAt!) + 1000).toISOString();
  const completed = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s6_retry',
    nowIso: retryIso,
  });
  assert.equal(completed.outcome, 'COMPLETED');
  assert.equal((await db.doc('users/cust_s6').get()).data()!.accountStatus, 'DELETED');
});

// ============================================================================
// SCENARIO 7: Blocker — Pending Paymob Transaction
// ============================================================================
test('Scenario 7: Pending Paymob transaction blocks final deletion and succeeds after settlement', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s7', { bookBalance: 0 });
  db.seed('payment_transactions/pay_pend_1', {
    id: 'pay_pend_1',
    userId: 'cust_s7',
    status: 'PENDING',
    amountEgp: 50,
    createdAt: new Date(BASE_NOW_MS),
  });

  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const req = await service.requestAccountDeletion({
    actor: makeFreshActor('cust_s7', BASE_NOW_MS),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.ok(req.ok);

  const blocked = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s7',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(blocked.outcome, 'BLOCKED');
  assert.ok(blocked.request?.blockReasons.some((b) => b.code === 'PENDING_PAYMOB_TRANSACTION'));

  // Settle transaction as FAILED -> retry succeeds
  db.seed('payment_transactions/pay_pend_1', {
    id: 'pay_pend_1',
    userId: 'cust_s7',
    status: 'FAILED',
    amountEgp: 50,
    createdAt: new Date(BASE_NOW_MS),
  });
  const retryIso = new Date(Date.parse(blocked.request!.nextRetryAt!) + 1000).toISOString();
  const done = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s7_2',
    nowIso: retryIso,
  });
  assert.equal(done.outcome, 'COMPLETED');
  // Historical payment record preserved intact!
  assert.equal((await db.doc('payment_transactions/pay_pend_1').get()).exists, true);
});

// ============================================================================
// SCENARIO 8: Blocker — Active Refund / Reversal Shortfall / Reconciliation
// ============================================================================
test('Scenario 8: Unresolved reversal shortfall / open reconciliation blocks deletion until settled', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s8', { bookBalance: 0 });
  db.seed('reversal_shortfalls/sf_1', {
    id: 'sf_1',
    userId: 'cust_s8',
    status: 'OPEN',
    shortfallEgp: 40,
    createdAt: new Date(BASE_NOW_MS),
  });
  db.seed('reservation_reconciliations/rec_1', {
    id: 'rec_1',
    customerId: 'cust_s8',
    status: 'OPEN',
    createdAt: new Date(BASE_NOW_MS),
  });

  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const req = await service.requestAccountDeletion({
    actor: makeFreshActor('cust_s8', BASE_NOW_MS),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.ok(req.ok);

  const blocked = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s8',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(blocked.outcome, 'BLOCKED');
  assert.ok(blocked.request?.blockReasons.some((b) => b.code === 'ACTIVE_REFUND_OR_SETTLEMENT'));

  // Resolve shortfall & reconciliation -> retry succeeds
  db.seed('reversal_shortfalls/sf_1', {
    id: 'sf_1',
    userId: 'cust_s8',
    status: 'RESOLVED',
    shortfallEgp: 40,
    createdAt: new Date(BASE_NOW_MS),
  });
  db.seed('reservation_reconciliations/rec_1', {
    id: 'rec_1',
    customerId: 'cust_s8',
    status: 'RESOLVED',
    createdAt: new Date(BASE_NOW_MS),
  });

  const retryIso = new Date(Date.parse(blocked.request!.nextRetryAt!) + 1000).toISOString();
  const done = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s8_2',
    nowIso: retryIso,
  });
  assert.equal(done.outcome, 'COMPLETED');
  assert.equal((await db.doc('reversal_shortfalls/sf_1').get()).exists, true);
  assert.equal((await db.doc('reservation_reconciliations/rec_1').get()).exists, true);
});

// ============================================================================
// SCENARIO 9: Blocker — Open Dispute / Security Hold (Redacted User-Safe Text)
// ============================================================================
test('Scenario 9: Open dispute & securityHold block deletion and strictly redact internal investigation details', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s9', {
    bookBalance: 0,
    securityHold: true,
    securityHoldNote: 'SECRET_FRAUD_CASE_99481_INTERNAL_DO_NOT_LEAK',
  });
  db.seed('disputes/disp_1', {
    id: 'disp_1',
    customerId: 'cust_s9',
    status: 'OPEN',
    internalSummary: 'INTERNAL_DISPUTE_NOTES_XYZ',
    createdAt: new Date(BASE_NOW_MS),
  });

  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const actor = makeFreshActor('cust_s9', BASE_NOW_MS);
  const statusRes = await service.getDeletionStatus({ actor });
  assert.ok(statusRes.ok);
  const serialized = JSON.stringify(statusRes.data);
  assert.ok(!serialized.includes('SECRET_FRAUD_CASE_99481'), 'Must NEVER leak internal fraud note');
  assert.ok(!serialized.includes('INTERNAL_DISPUTE_NOTES_XYZ'), 'Must NEVER leak internal dispute notes');
  assert.ok(statusRes.data.blockers.some((b) => b.code === 'OPEN_DISPUTE'));
  assert.ok(statusRes.data.blockers.some((b) => b.code === 'SECURITY_RESTRICTION'));

  const req = await service.requestAccountDeletion({
    actor,
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.ok(req.ok);

  // Cancellation also blocked while securityHold is active!
  const cancelDenied = await service.cancelAccountDeletion({ actor });
  assert.equal(cancelDenied.ok, false);

  const blocked = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s9',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(blocked.outcome, 'BLOCKED');
  const blockedSerialized = JSON.stringify(blocked.request);
  assert.ok(!blockedSerialized.includes('SECRET_FRAUD_CASE_99481'));
});

// ============================================================================
// SCENARIO 10: Blocker — Sole Founder Ownership (NEVER Bypass Transfer!)
// ============================================================================
test('Scenario 10: Sole Founder ownership blocks deletion until Founder Ownership Transfer moves ownerUid', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'founder_uid', { bookBalance: 0 });
  db.seed('admins/founder_uid', {
    uid: 'founder_uid',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    createdAt: new Date(BASE_NOW_MS),
  });
  db.seed(FOUNDER_OWNERSHIP_DOC_PATH, {
    ownerUid: 'founder_uid',
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    updatedAt: new Date(BASE_NOW_MS),
  });

  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const req = await service.requestAccountDeletion({
    actor: makeFreshActor('founder_uid', BASE_NOW_MS, { email: FOUNDER_SUPER_ADMIN_EMAIL }),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.ok(req.ok);

  const blocked = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s10',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(blocked.outcome, 'BLOCKED');
  assert.ok(blocked.request?.blockReasons.some((b) => b.code === 'SOLE_FOUNDER_OWNERSHIP'));
  // Founder ownership document MUST remain intact!
  assert.equal((await db.doc(FOUNDER_OWNERSHIP_DOC_PATH).get()).data()!.ownerUid, 'founder_uid');

  // After Founder Ownership Transfer completes to successor_uid:
  db.seed(FOUNDER_OWNERSHIP_DOC_PATH, {
    ownerUid: 'successor_uid',
    ownerEmail: 'successor@test.local',
    status: 'ACTIVE',
    updatedAt: new Date(AFTER_30_DAYS_ISO),
  });
  const retryIso = new Date(Date.parse(blocked.request!.nextRetryAt!) + 1000).toISOString();
  const done = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s10_2',
    nowIso: retryIso,
  });
  assert.equal(done.outcome, 'COMPLETED');
  assert.equal((await db.doc('users/founder_uid').get()).data()!.accountStatus, 'DELETED');
  assert.equal((await db.doc('admins/founder_uid').get()).data()!.status, 'REVOKED');
});

// ============================================================================
// SCENARIO 11: Full 30-Day Execution — PII Scrub, Storage, Auth & Immutable Retention
// ============================================================================
test('Scenario 11: Full execution scrubs PII, deletes owned Storage files, deletes Auth user, and preserves immutable records', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedProvider(db, 'prov_s11', {
    bookBalance: 50,
    frontUrl: 'users/prov_s11/kyc/id_front.jpg',
    backUrl: 'users/prov_s11/kyc/id_back.jpg',
    storefrontUrl: 'users/prov_s11/storefront/shop.jpg',
  });
  db.seed('matches/m_hist_11', {
    id: 'm_hist_11',
    customerId: 'cust_other',
    providerId: 'prov_s11',
    status: 'COMPLETED',
    communicationExpiresAt: new Date('2026-11-10T00:00:00.000Z'),
    createdAt: new Date('2026-11-08T00:00:00.000Z'),
  });
  db.seed('promotions/promo_hist_11', {
    id: 'promo_hist_11',
    targetUserId: 'prov_s11',
    targetRole: 'PROVIDER',
    status: 'USED',
    validTo: new Date('2026-12-01T00:00:00.000Z'),
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
  });

  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const req = await service.requestAccountDeletion({
    actor: makeFreshActor('prov_s11', BASE_NOW_MS),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: true,
  });
  assert.ok(req.ok);

  const exec = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s11',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(exec.outcome, 'COMPLETED');
  assert.deepEqual(exec.request?.stepsCompleted, {
    financialClosure: true,
    personalDataCleanup: true,
    storageCleanup: true,
    firebaseAuthCleanup: true,
    finalized: true,
  });

  // Public & private user PII completely scrubbed
  const pubUser = (await db.doc('users/prov_s11').get()).data()!;
  assert.equal(pubUser.accountStatus, 'DELETED');
  assert.equal(pubUser.displayName, 'Deleted Account');
  assert.equal(pubUser.email ?? null, null);
  assert.equal(pubUser.phone ?? null, null);
  assert.equal(pubUser.baseAddress ?? null, null);
  assert.equal(pubUser.nationalIdFrontUrl ?? null, null);
  assert.equal(pubUser.nationalIdBackUrl ?? null, null);
  assert.equal(pubUser.storefrontPhotoUrl ?? null, null);
  assert.equal(pubUser.lat ?? null, null);
  assert.equal(pubUser.lng ?? null, null);
  assert.ok(typeof pubUser.anonymizedRef === 'string' && pubUser.anonymizedRef.startsWith('anon_'));

  const privUser = (await db.doc('users/prov_s11/private/info').get()).data()!;
  assert.equal(privUser.email, '');
  assert.equal(privUser.phone, '');
  assert.equal(privUser.baseAddress, '');
  assert.equal(privUser.nationalIdFrontUrl, '');
  assert.equal(privUser.nationalIdBackUrl, '');
  assert.equal(privUser.storefrontPhotoUrl, null);

  // All 3 verified owned storage objects deleted
  const deletedPaths = storageSpy.deletedPaths.map((p) => p.objectPath).sort();
  assert.deepEqual(deletedPaths, [
    'users/prov_s11/kyc/id_back.jpg',
    'users/prov_s11/kyc/id_front.jpg',
    'users/prov_s11/storefront/shop.jpg',
  ]);

  // Firebase Auth user deleted
  assert.deepEqual(authSpy.deletedUids, ['prov_s11']);

  // Immutable records preserved intact
  assert.equal((await db.doc('matches/m_hist_11').get()).exists, true);
  assert.equal((await db.doc('promotions/promo_hist_11').get()).exists, true);
  assert.equal((await db.doc('wallets/prov_s11').get()).exists, true);
  assert.equal((await db.doc(`account_deletion_requests/${req.data.request.id}`).get()).exists, true);
});

// ============================================================================
// SCENARIO 12: Storage Failure & Resumable Retry (No Duplicate Forfeit Ledger)
// ============================================================================
test('Scenario 12: Transient Storage failure preserves checkpoints and retries cleanly without duplicating forfeit ledger', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedProvider(db, 'prov_s12', {
    bookBalance: 75,
    frontUrl: 'users/prov_s12/kyc/front.jpg',
    backUrl: 'users/prov_s12/kyc/back.jpg',
    storefrontUrl: '',
  });
  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  storageSpy.failOnPath = 'users/prov_s12/kyc/back.jpg';

  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const req = await service.requestAccountDeletion({
    actor: makeFreshActor('prov_s12', BASE_NOW_MS),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: true,
  });
  assert.ok(req.ok);

  const attempt1 = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s12_1',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(attempt1.outcome, 'RETRYABLE_FAILURE');
  assert.equal(attempt1.request?.stepsCompleted.financialClosure, true);
  assert.equal(attempt1.request?.stepsCompleted.personalDataCleanup, true);
  assert.equal(attempt1.request?.stepsCompleted.storageCleanup, false);
  assert.equal(authSpy.deletedUids.length, 0);
  assert.ok(attempt1.request?.nextRetryAt);

  // Clear transient Storage fault and retry -> resumes cleanly from Storage!
  storageSpy.failOnPath = null;
  const retryIso = new Date(Date.parse(attempt1.request!.nextRetryAt!) + 1000).toISOString();
  const attempt2 = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s12_2',
    nowIso: retryIso,
  });
  assert.equal(attempt2.outcome, 'COMPLETED');
  assert.deepEqual(authSpy.deletedUids, ['prov_s12']);

  // Exactly ONE forfeit ledger entry (never duplicated across retries!)
  const forfeitLedgers = (await db.collection('wallets/prov_s12/ledgers').limit(50).get()).docs.filter(
    (d) => d.data()?.entryType === 'ACCOUNT_DELETION_FORFEIT'
  );
  assert.equal(forfeitLedgers.length, 1);
  assert.equal(forfeitLedgers[0].data()?.amountEgp, -75);
});

// ============================================================================
// SCENARIO 13: Firebase Auth Failure & Idempotent Retry (`auth/user-not-found`)
// ============================================================================
test('Scenario 13: Auth deletion failure preserves prior checkpoints and retry handles auth/user-not-found cleanly', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s13', { bookBalance: 25 });
  const authSpy = createAuthSpy();
  authSpy.failDeleteOnce = true;
  const storageSpy = createStorageSpy();

  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const req = await service.requestAccountDeletion({
    actor: makeFreshActor('cust_s13', BASE_NOW_MS),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: true,
  });
  assert.ok(req.ok);

  const attempt1 = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s13_1',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(attempt1.outcome, 'RETRYABLE_FAILURE');
  assert.equal(attempt1.request?.stepsCompleted.financialClosure, true);
  assert.equal(attempt1.request?.stepsCompleted.personalDataCleanup, true);
  assert.equal(attempt1.request?.stepsCompleted.storageCleanup, true);
  assert.equal(attempt1.request?.stepsCompleted.firebaseAuthCleanup, false);

  // On retry, simulate Firebase Auth already deleted (`auth/user-not-found`)
  authSpy.simulateNotFoundOnDelete = true;
  const retryIso = new Date(Date.parse(attempt1.request!.nextRetryAt!) + 1000).toISOString();
  const attempt2 = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s13_2',
    nowIso: retryIso,
  });
  assert.equal(attempt2.outcome, 'COMPLETED');
  assert.equal((await db.doc('users/cust_s13').get()).data()!.accountStatus, 'DELETED');
});

// ============================================================================
// SCENARIO 14: Concurrent Maintenance Workers + Stale Lease Recovery
// ============================================================================
test('Scenario 14: Concurrent workers racing on same due request guarantee 1 winner; expired stale lease is safely recovered', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s14', { bookBalance: 60 });
  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const req = await service.requestAccountDeletion({
    actor: makeFreshActor('cust_s14', BASE_NOW_MS),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: true,
  });
  assert.ok(req.ok);

  const [r1, r2] = await Promise.all([
    service.executeDeletionRequest({
      requestId: req.data.request.id,
      workerId: 'worker_A',
      nowIso: AFTER_30_DAYS_ISO,
    }),
    service.executeDeletionRequest({
      requestId: req.data.request.id,
      workerId: 'worker_B',
      nowIso: AFTER_30_DAYS_ISO,
    }),
  ]);
  const outcomes = [r1.outcome, r2.outcome].sort();
  assert.deepEqual(outcomes, ['COMPLETED', 'SKIPPED']);
  assert.equal(authSpy.deletedUids.length, 1);

  // Verify stale lease recovery on a second user whose worker crashed mid-lease
  seedCustomer(db, 'cust_s14_stale', { bookBalance: 0 });
  const req2 = await service.requestAccountDeletion({
    actor: makeFreshActor('cust_s14_stale', BASE_NOW_MS),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.ok(req2.ok);
  const req2Doc = (await db.doc(`account_deletion_requests/${req2.data.request.id}`).get()).data()!;
  db.seed(`account_deletion_requests/${req2.data.request.id}`, {
    ...req2Doc,
    status: 'DELETION_PROCESSING',
    processingLeaseOwner: 'crashed_worker',
    processingLeaseExpiresAt: new Date(Date.parse(AFTER_30_DAYS_ISO) - 60_000), // expired
  });
  db.seed('users/cust_s14_stale', {
    ...(await db.doc('users/cust_s14_stale').get()).data()!,
    accountStatus: 'DELETION_PROCESSING',
  });

  const sweep = await service.processDueDeletions({
    workerId: 'recovery_worker',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(sweep.completedDeletionsCount, 1);
  assert.equal((await db.doc('users/cust_s14_stale').get()).data()!.accountStatus, 'DELETED');
});

// ============================================================================
// SCENARIO 15: Cancellation vs. Maintenance Worker Race
// ============================================================================
test('Scenario 15: Cancellation vs. maintenance worker race never deletes a cancelled account or resurrects a processing account', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s15', { bookBalance: 0 });
  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });
  const actor = makeFreshActor('cust_s15', BASE_NOW_MS);

  const req = await service.requestAccountDeletion({
    actor,
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.ok(req.ok);

  // Race cancel (just before expiry) against worker execution
  const nearExpiryMs = Date.parse(req.data.request.gracePeriodEndsAt) - 1000;
  const [cancelRes, workerRes] = await Promise.all([
    service.cancelAccountDeletion({
      actor: makeFreshActor('cust_s15', nearExpiryMs),
      nowIso: new Date(nearExpiryMs).toISOString(),
    }),
    service.executeDeletionRequest({
      requestId: req.data.request.id,
      workerId: 'worker_race',
      nowIso: AFTER_30_DAYS_ISO,
    }),
  ]);

  const finalUserStatus = (await db.doc('users/cust_s15').get()).data()!.accountStatus;
  if (cancelRes.ok) {
    // Cancel won -> worker MUST skip, account remains ACTIVE and Auth user NOT deleted
    assert.equal(workerRes.outcome, 'SKIPPED');
    assert.equal(finalUserStatus, 'ACTIVE');
    assert.equal(authSpy.deletedUids.length, 0);
  } else {
    // Worker won -> account finalized DELETED, cancel rejected
    assert.equal(workerRes.outcome, 'COMPLETED');
    assert.equal(finalUserStatus, 'DELETED');
  }
});

// ============================================================================
// SECURITY TESTS 16–24
// ============================================================================
test('Security Test 16: Stale auth_time (> 5 minutes) is rejected with 403 REAUTH_REQUIRED on both /request and /cancel', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s16', { bookBalance: 0 });
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: createAuthSpy(),
    storageClient: createStorageSpy(),
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const staleActor = makeFreshActor('cust_s16', BASE_NOW_MS, {
    authTime: Math.floor(BASE_NOW_MS / 1000) - 600, // 10 minutes ago!
  });
  const reqDenied = await service.requestAccountDeletion({
    actor: staleActor,
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.equal(reqDenied.ok, false);
  if (!reqDenied.ok) {
    assert.equal(reqDenied.httpStatus, 403);
    assert.equal(reqDenied.code, 'REAUTH_REQUIRED');
  }

  // Request with fresh actor, then attempt cancel with stale actor
  const freshReq = await service.requestAccountDeletion({
    actor: makeFreshActor('cust_s16', BASE_NOW_MS),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.ok(freshReq.ok);

  const cancelDenied = await service.cancelAccountDeletion({ actor: staleActor });
  assert.equal(cancelDenied.ok, false);
  if (!cancelDenied.ok) {
    assert.equal(cancelDenied.httpStatus, 403);
    assert.equal(cancelDenied.code, 'REAUTH_REQUIRED');
  }
});

test('Security Test 17: Unverified email is rejected with 403 EMAIL_NOT_VERIFIED', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s17', { bookBalance: 0 });
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: createAuthSpy(),
    storageClient: createStorageSpy(),
    nowProvider: () => new Date(BASE_NOW_MS),
  });
  const unverified = makeFreshActor('cust_s17', BASE_NOW_MS, { emailVerified: false });
  const res = await service.requestAccountDeletion({
    actor: unverified,
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.httpStatus, 403);
    assert.equal(res.code, 'EMAIL_NOT_VERIFIED');
  }
});

test('Security Test 18: Unauthenticated HTTP request to /api/account/deletion/* returns 401 UNAUTHENTICATED', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const { app } = createFullTestApp({
    db,
    nowMs: () => BASE_NOW_MS,
    authSpy: createAuthSpy(),
    storageSpy: createStorageSpy(),
    actors: {},
  });
  await withServer(app, async (baseUrl) => {
    const r1 = await fetch(`${baseUrl}/api/account/deletion/status`);
    assert.equal(r1.status, 401);
    const r2 = await fetch(`${baseUrl}/api/account/deletion/request`, { method: 'POST' });
    assert.equal(r2.status, 401);
    const r3 = await fetch(`${baseUrl}/api/account/deletion/cancel`, { method: 'POST' });
    assert.equal(r3.status, 401);
  });
});

test('Security Test 19: Wrong confirmation phrase rejected and client-supplied scheduledDeletionAt/balanceAtRequest ignored', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s19', { bookBalance: 85 });
  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const actors = { cust_s19: makeFreshActor('cust_s19', BASE_NOW_MS) };
  const { app } = createFullTestApp({ db, nowMs: () => BASE_NOW_MS, authSpy, storageSpy, actors });

  await withServer(app, async (baseUrl) => {
    const badPhrase = await fetch(`${baseUrl}/api/account/deletion/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'cust_s19' },
      body: JSON.stringify({
        confirmationPhrase: 'delete please',
        acknowledgeForfeiture: true,
      }),
    });
    assert.equal(badPhrase.status, 400);

    // Client tries to tamper scheduledDeletionAt (1 second from now) & balanceAtRequest (0)
    const tampered = await fetch(`${baseUrl}/api/account/deletion/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'cust_s19' },
      body: JSON.stringify({
        confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
        acknowledgeForfeiture: true,
        scheduledDeletionAt: '2026-12-15T12:00:01.000Z',
        gracePeriodEndsAt: '2026-12-15T12:00:01.000Z',
        balanceAtRequest: 0,
        uid: 'other_victim_uid',
      }),
    });
    assert.equal(tampered.status, 201);
    const json = (await tampered.json()) as {
      data: { request: { uid: string; balanceAtRequest: number; requestedAt: string; gracePeriodEndsAt: string } };
    };
    assert.equal(json.data.request.uid, 'cust_s19');
    assert.equal(json.data.request.balanceAtRequest, 85);
    assert.equal(
      Date.parse(json.data.request.gracePeriodEndsAt) - Date.parse(json.data.request.requestedAt),
      ACCOUNT_DELETION_GRACE_PERIOD_MS
    );
  });
});

test('Security Test 20: PENDING_DELETION account is blocked on drafts, accept, provider profile, Paymob, and admin endpoints', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedProvider(db, 'prov_s20', { bookBalance: 100, accountStatus: 'PENDING_DELETION' });
  db.seed('admins/prov_s20', {
    uid: 'prov_s20',
    email: 'prov_s20@test.local',
    adminRole: 'ADMIN',
    status: 'ACTIVE',
    createdAt: new Date(BASE_NOW_MS),
  });
  db.seed('jobs/job_open_s20', {
    id: 'job_open_s20',
    customerId: 'cust_other',
    status: 'OPEN',
    craftId: 'cat_plumbing',
    regionId: 'reg_maadi',
    createdAt: new Date(Date.now() - 60_000),
    expiresAt: new Date(Date.now() + 3_600_000),
  });

  const actors = { prov_s20: makeFreshActor('prov_s20', BASE_NOW_MS) };
  const { app } = createFullTestApp({
    db,
    nowMs: () => BASE_NOW_MS,
    authSpy: createAuthSpy(),
    storageSpy: createStorageSpy(),
    actors,
  });

  await withServer(app, async (baseUrl) => {
    const draftRes = await fetch(`${baseUrl}/api/jobs/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'prov_s20' },
      body: JSON.stringify({
        craftId: 'cat_plumbing',
        activityType: 'SERVICES',
        regionId: 'reg_maadi',
        title: 'Test draft',
        description: 'Test description',
        addressDetails: 'Maadi',
        lat: 29.96,
        lng: 31.25,
      }),
    });
    assert.equal(draftRes.status, 403);

    const acceptRes = await fetch(`${baseUrl}/api/jobs/job_open_s20/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'prov_s20' },
    });
    assert.equal(acceptRes.status, 403);

    const profRes = await fetch(`${baseUrl}/api/me/provider/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'prov_s20' },
      body: JSON.stringify({ isAvailable: true }),
    });
    assert.equal(profRes.status, 403);

    const payRes = await fetch(`${baseUrl}/api/payments/paymob/intention`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'prov_s20' },
      body: JSON.stringify({ amountEgp: 100 }),
    });
    assert.equal(payRes.status, 403);

    const adminRes = await fetch(`${baseUrl}/api/admin/profiles`, {
      headers: { 'x-test-uid': 'prov_s20' },
    });
    assert.equal(adminRes.status, 403);
  });
});

test('Security Test 21: Permanently DELETED user is blocked from /api/me/bootstrap reactivation (403 ACCOUNT_DELETED)', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s21', { bookBalance: 0, accountStatus: 'DELETED' });
  const actors = { cust_s21: makeFreshActor('cust_s21', BASE_NOW_MS) };
  const { app } = createFullTestApp({
    db,
    nowMs: () => BASE_NOW_MS,
    authSpy: createAuthSpy(),
    storageSpy: createStorageSpy(),
    actors,
  });

  await withServer(app, async (baseUrl) => {
    const bootRes = await fetch(`${baseUrl}/api/me/bootstrap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'cust_s21' },
      body: JSON.stringify({ displayName: 'Trying to come back' }),
    });
    assert.equal(bootRes.status, 403);
    const json = (await bootRes.json()) as { code: string };
    assert.equal(json.code, 'ACCOUNT_DELETED');
    assert.equal((await db.doc('users/cust_s21').get()).data()!.accountStatus, 'DELETED');
  });
});

test('Security Test 22: Duplicate /request calls while PENDING_DELETION remain idempotent with zero duplicate docs or audit spam', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s22', { bookBalance: 0 });
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: createAuthSpy(),
    storageClient: createStorageSpy(),
    nowProvider: () => new Date(BASE_NOW_MS),
  });
  const actor = makeFreshActor('cust_s22', BASE_NOW_MS);

  const r1 = await service.requestAccountDeletion({
    actor,
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  const r2 = await service.requestAccountDeletion({
    actor,
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.ok(r1.ok && r2.ok);
  assert.equal(r1.data.request.id, r2.data.request.id);
  assert.equal(r2.data.idempotent, true);

  const reqDocs = (await db.collection('account_deletion_requests').limit(50).get()).docs;
  assert.equal(reqDocs.length, 1);
  const reqAudits = (await db.collection('audit_logs').limit(50).get()).docs.filter(
    (d) => d.data()?.action === 'ACCOUNT_DELETION_REQUESTED'
  );
  assert.equal(reqAudits.length, 1);
});

test('Integrity Test 23: Wallet invariant mismatch stops destructive cleanup immediately (zero PII scrub, zero Auth delete)', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s23', { bookBalance: 50, reservedBalance: 0, availableBalance: 50 });
  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const req = await service.requestAccountDeletion({
    actor: makeFreshActor('cust_s23', BASE_NOW_MS),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: true,
  });
  assert.ok(req.ok);

  // Corrupt wallet invariant before final execution: book (100) !== reserved (0) + available (50)
  db.seed('wallets/cust_s23', {
    ownerId: 'cust_s23',
    currency: 'EGP',
    bookBalance: 100,
    reservedBalance: 0,
    availableBalance: 50,
    updatedAt: new Date(BASE_NOW_MS),
  });

  const exec = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s23',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(exec.outcome, 'BLOCKED');
  assert.ok(exec.request?.blockReasons.some((b) => b.code === 'WALLET_INTEGRITY_FAILURE'));
  assert.equal(exec.request?.nextRetryAt, null);
  assert.equal((await db.doc('users/cust_s23').get()).data()!.displayName, 'Customer cust_s23');
  assert.equal(authSpy.deletedUids.length, 0);
});

test('Security Test 24: Storage ownership guard strictly rejects cross-user paths, path traversal, and external URLs', () => {
  assert.equal(
    normalizeVerifiedUserOwnedObjectPath('uid_a', 'users/uid_a/kyc/front.jpg'),
    'users/uid_a/kyc/front.jpg'
  );
  assert.equal(
    normalizeVerifiedUserOwnedObjectPath('uid_a', 'gs://my-bucket/users/uid_a/storefront/s.png'),
    'users/uid_a/storefront/s.png'
  );
  assert.equal(normalizeVerifiedUserOwnedObjectPath('uid_a', 'users/uid_b/kyc/front.jpg'), null);
  assert.equal(
    normalizeVerifiedUserOwnedObjectPath('uid_a', 'users/uid_a/kyc/../../uid_b/kyc/x.jpg'),
    null
  );
  assert.equal(
    normalizeVerifiedUserOwnedObjectPath('uid_a', 'https://evil.example.com/users/uid_a/kyc/x.jpg'),
    null
  );
  assert.equal(
    normalizeVerifiedUserOwnedObjectPath('uid_a', 'platform_assets/logo.png'),
    null
  );
});

// ============================================================================
// INTEGRATION, RBAC, RULES & CLIENT HELPER TESTS 25–28
// ============================================================================
test('Integration Test 25: POST /api/internal/maintenance/run (OIDC scheduler) sweeps due deletions alongside job/promo maintenance', async () => {
  clearMaintenanceJwksCacheForTests();
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_s25', { bookBalance: 0 });
  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  let currentMs = BASE_NOW_MS;

  const deletionService = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(currentMs),
  });
  const adminOpsAdapter = new FirestoreAdminOperationsAdapter({ db, accountDeletionService: deletionService });

  const req = await deletionService.requestAccountDeletion({
    actor: makeFreshActor('cust_s25', BASE_NOW_MS),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.ok(req.ok);

  // Advance clock past 30 days
  currentMs = Date.parse(AFTER_30_DAYS_ISO);

  // Sign a real RS256 OIDC JWT for Cloud Scheduler verification
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubJwk = publicKey.export({ format: 'jwk' }) as { n: string; e: string };
  const jwks: GoogleOidcJwksResponse = {
    keys: [{ kty: 'RSA', kid: 'kid_del_test', use: 'sig', alg: 'RS256', n: pubJwk.n, e: pubJwk.e }],
  };
  const b64u = (v: Buffer | string) =>
    (typeof v === 'string' ? Buffer.from(v, 'utf8') : v)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
  const nowSec = Math.floor(currentMs / 1000);
  const header = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'kid_del_test' }));
  const payload = b64u(
    JSON.stringify({
      iss: 'https://accounts.google.com',
      aud: 'https://sanayee.example.com/api/internal/maintenance/run',
      email: 'scheduler@sanayee.iam.gserviceaccount.com',
      email_verified: true,
      iat: nowSec - 10,
      exp: nowSec + 300,
    })
  );
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const token = `${header}.${payload}.${b64u(signer.sign(privateKey))}`;

  const maintenanceHandler = createScheduledMaintenanceHandler({
    executeMaintenance: async (input) => {
      const res = await adminOpsAdapter.runScheduledMaintenance({
        ...input,
        nowIso: AFTER_30_DAYS_ISO,
      });
      if (!res.ok) return res;
      return {
        ok: true,
        httpStatus: res.httpStatus,
        data: res.data as unknown as Record<string, unknown>,
      };
    },
    envSource: () => ({
      MAINTENANCE_OIDC_AUDIENCE: 'https://sanayee.example.com/api/internal/maintenance/run',
      MAINTENANCE_OIDC_SERVICE_ACCOUNT_EMAIL: 'scheduler@sanayee.iam.gserviceaccount.com',
    }),
    jwksFetcher: async () => jwks,
    nowMs: () => currentMs,
  });

  const paymobService = new PaymobPaymentService();
  const app = createApiApp(paymobService, {
    internalMaintenanceHandler: maintenanceHandler,
  });

  await withServer(app, async (baseUrl) => {
    const runRes = await fetch(`${baseUrl}/api/internal/maintenance/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchLimit: 20 }),
    });
    assert.equal(runRes.status, 200);
    const json = (await runRes.json()) as {
      ok: boolean;
      processedDeletionsCount?: number;
      completedDeletionsCount?: number;
      data?: { processedDeletionsCount?: number; completedDeletionsCount?: number };
    };
    assert.equal(json.ok, true);
    const processed = json.processedDeletionsCount ?? json.data?.processedDeletionsCount;
    const completed = json.completedDeletionsCount ?? json.data?.completedDeletionsCount;
    assert.equal(processed, 1);
    assert.equal(completed, 1);
    assert.equal((await db.doc('users/cust_s25').get()).data()!.accountStatus, 'DELETED');
  });
});

test('Security Test 26: Non-Founder active admin undergoing final deletion has admins/{uid}.status revoked to REVOKED', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'admin_rev_26', { bookBalance: 0 });
  db.seed('admins/admin_rev_26', {
    uid: 'admin_rev_26',
    email: 'admin_rev_26@test.local',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    createdAt: new Date(BASE_NOW_MS),
  });
  db.seed(FOUNDER_OWNERSHIP_DOC_PATH, {
    ownerUid: 'other_founder_uid',
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    updatedAt: new Date(BASE_NOW_MS),
  });

  const service = new FirestoreAccountDeletionService({
    db,
    authClient: createAuthSpy(),
    storageClient: createStorageSpy(),
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const req = await service.requestAccountDeletion({
    actor: makeFreshActor('admin_rev_26', BASE_NOW_MS),
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: false,
  });
  assert.ok(req.ok);

  const exec = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_s26',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(exec.outcome, 'COMPLETED');
  const adminDoc = (await db.doc('admins/admin_rev_26').get()).data()!;
  assert.equal(adminDoc.status, 'REVOKED');
});

test('Rules Test 27: firestore.rules enforces server-only deletion writes, server-only user/private writes, and zero client delete on protected collections', () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  // Server-only collections for account_deletion_requests & disputes
  assert.match(rulesText, /match \/account_deletion_requests\/\{requestId\}/);
  assert.match(rulesText, /match \/disputes\/\{disputeId\}/);
  // AUD-R1-02 / AUD-R1-08: users & users/private forbid ALL client SDK writes (create, update, delete)
  const usersIdx = rulesText.indexOf('match /users/{userId}');
  const categoriesIdx = rulesText.indexOf('match /categories/{categoryId}');
  assert.ok(usersIdx > 0 && categoriesIdx > usersIdx);
  const usersSection = rulesText.slice(usersIdx, categoriesIdx);
  const privateIdx = usersSection.indexOf('match /private/{docId}');
  const shardsIdx = usersSection.indexOf('match /counter_shards/{shardId}');
  assert.ok(privateIdx > 0 && shardsIdx > privateIdx);
  const usersDocRules = usersSection.slice(0, privateIdx);
  const privateDocRules = usersSection.slice(privateIdx, shardsIdx);
  assert.ok(usersDocRules.includes('allow create, update, delete: if false;'));
  assert.ok(privateDocRules.includes('allow create, update, delete: if false;'));
  assert.equal(usersDocRules.includes('allow update: if'), false);
  assert.equal(privateDocRules.includes('allow update: if'), false);
});

test('Client Helper Test 28: accountDeletionClient validates bilingual phrases, countdown, locked states, and fails closed on non-JSON / 503', async () => {
  assert.equal(clientIsConfirmationPhraseValid('DELETE MY ACCOUNT'), true);
  assert.equal(clientIsConfirmationPhraseValid('  delete   my account '), true);
  assert.equal(clientIsConfirmationPhraseValid('حذف حسابي'), true);
  assert.equal(clientIsConfirmationPhraseValid('delete'), false);

  assert.equal(isLockedDeletionStatus('PENDING_DELETION'), true);
  assert.equal(isLockedDeletionStatus('DELETION_PROCESSING'), true);
  assert.equal(isLockedDeletionStatus('DELETION_BLOCKED'), true);
  assert.equal(isLockedDeletionStatus('DELETED'), true);
  assert.equal(isLockedDeletionStatus('ACTIVE'), false);
  assert.equal(isLockedDeletionStatus('SUSPENDED'), false);

  assert.ok(formatGraceCountdown(2 * 86_400_000 + 3 * 3_600_000, 'en').includes('2d 3h'));
  assert.ok(formatGraceCountdown(2 * 86_400_000 + 3 * 3_600_000, 'ar').includes('2 يوم'));

  // Fail closed on HTML 200 SPA fallback
  const htmlResp = new Response('<html><body>SPA</body></html>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });
  const parsedHtml = await parseAccountDeletionResponse(htmlResp);
  assert.equal(parsedHtml.ok, false);
  if (!parsedHtml.ok) {
    assert.equal(parsedHtml.code, 'INVALID_SERVER_RESPONSE');
  }

  // Persistence unavailable 503 flagged accurately
  const unavailableResp = new Response(
    JSON.stringify({ ok: false, code: 'PERSISTENCE_REQUIRED', messageEn: 'Disabled' }),
    { status: 503, headers: { 'content-type': 'application/json' } }
  );
  const parsed503 = await parseAccountDeletionResponse(unavailableResp);
  assert.equal(parsed503.ok, false);
  if (!parsed503.ok) {
    assert.equal(parsed503.persistenceUnavailable, true);
  }
});

// ============================================================================
// BUG-02 & EDGE-01 Regression: RECOVERED shortfalls & canonical forfeit fields
// ============================================================================
test('BUG-02: RECOVERED shortfall with 0 outstanding allows deletion, while positive/invalid amounts or open statuses fail closed', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCustomer(db, 'cust_bug02', { bookBalance: 65 });

  // 1. RECOVERED with positive outstandingAmountEgp still blocks
  db.seed('reversal_shortfalls/sf_bug02', {
    id: 'sf_bug02',
    userId: 'cust_bug02',
    status: 'RECOVERED',
    outstandingAmountEgp: 15,
    shortfallAmountEgp: 0,
    createdAt: new Date(BASE_NOW_MS),
  });

  const authSpy = createAuthSpy();
  const storageSpy = createStorageSpy();
  const service = new FirestoreAccountDeletionService({
    db,
    authClient: authSpy,
    storageClient: storageSpy,
    nowProvider: () => new Date(BASE_NOW_MS),
  });

  const actor = makeFreshActor('cust_bug02', BASE_NOW_MS);
  const posCheck = await service.getDeletionStatus({ actor });
  assert.ok(posCheck.ok);
  assert.ok(
    posCheck.data.blockers.some((b) => b.code === 'ACTIVE_REFUND_OR_SETTLEMENT'),
    'RECOVERED shortfall with positive outstandingAmountEgp must block'
  );

  // 2. RECOVERED with invalid/non-finite outstandingAmountEgp fails closed
  db.seed('reversal_shortfalls/sf_bug02', {
    id: 'sf_bug02',
    userId: 'cust_bug02',
    status: 'RECOVERED',
    outstandingAmountEgp: 'corrupt',
    shortfallAmountEgp: 0,
    createdAt: new Date(BASE_NOW_MS),
  });
  const badCheck = await service.getDeletionStatus({ actor });
  assert.ok(badCheck.ok);
  assert.ok(
    badCheck.data.blockers.some((b) => b.code === 'ACTIVE_REFUND_OR_SETTLEMENT'),
    'Non-finite/invalid outstandingAmountEgp must fail closed'
  );

  // 3. Legacy RECOVERED with undefined outstandingAmountEgp and positive shortfallAmountEgp blocks
  db.seed('reversal_shortfalls/sf_bug02', {
    id: 'sf_bug02',
    userId: 'cust_bug02',
    status: 'RECOVERED',
    shortfallAmountEgp: 25,
    createdAt: new Date(BASE_NOW_MS),
  });
  const legacyPosCheck = await service.getDeletionStatus({ actor });
  assert.ok(legacyPosCheck.ok);
  assert.ok(
    legacyPosCheck.data.blockers.some((b) => b.code === 'ACTIVE_REFUND_OR_SETTLEMENT'),
    'Legacy positive shortfallAmountEgp must block'
  );

  // 4. OPEN_SHORTFALL / PARTIALLY_RECOVERED with 0 amount still blocks
  db.seed('reversal_shortfalls/sf_bug02', {
    id: 'sf_bug02',
    userId: 'cust_bug02',
    status: 'PARTIALLY_RECOVERED',
    outstandingAmountEgp: 0,
    shortfallAmountEgp: 0,
    createdAt: new Date(BASE_NOW_MS),
  });
  const openStatusCheck = await service.getDeletionStatus({ actor });
  assert.ok(openStatusCheck.ok);
  assert.ok(
    openStatusCheck.data.blockers.some((b) => b.code === 'ACTIVE_REFUND_OR_SETTLEMENT'),
    'Non-closed status must block even if amount is 0'
  );

  // 5. RECOVERED with outstandingAmountEgp === 0 (and shortfallAmountEgp === 0) unblocks deletion
  db.seed('reversal_shortfalls/sf_bug02', {
    id: 'sf_bug02',
    userId: 'cust_bug02',
    status: 'RECOVERED',
    outstandingAmountEgp: 0,
    shortfallAmountEgp: 0,
    createdAt: new Date(BASE_NOW_MS),
  });
  const clearCheck = await service.getDeletionStatus({ actor });
  assert.ok(clearCheck.ok);
  assert.equal(
    clearCheck.data.blockers.some((b) => b.code === 'ACTIVE_REFUND_OR_SETTLEMENT'),
    false,
    'Settled RECOVERED shortfall with 0 outstanding must NOT block account deletion'
  );

  // 6. Full execution succeeds and writes canonical ownerId, amount, and note on ACCOUNT_DELETION_FORFEIT
  const req = await service.requestAccountDeletion({
    actor,
    confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE_EN,
    acknowledgeForfeiture: true,
  });
  assert.ok(req.ok);
  const done = await service.executeDeletionRequest({
    requestId: req.data.request.id,
    workerId: 'worker_bug02',
    nowIso: AFTER_30_DAYS_ISO,
  });
  assert.equal(done.outcome, 'COMPLETED');
  const forfeitId = done.request?.forfeitLedgerEntryId;
  assert.ok(forfeitId, 'Expected forfeitLedgerEntryId to be recorded for positive wallet balance');
  const forfeitDoc = db.readRaw(`wallets/cust_bug02/ledgers/${forfeitId}`);
  assert.ok(forfeitDoc);
  assert.equal(forfeitDoc.entryType, 'ACCOUNT_DELETION_FORFEIT');
  assert.equal(forfeitDoc.ownerId, 'cust_bug02');
  assert.equal(forfeitDoc.userId, 'cust_bug02');
  assert.equal(forfeitDoc.amount, -65);
  assert.equal(forfeitDoc.amountEgp, -65);
  assert.equal(forfeitDoc.note, forfeitDoc.noteEn);
  assert.ok(
    String(forfeitDoc.note).includes('Final balance closure forfeit (65 EGP) upon permanent account deletion')
  );
});

