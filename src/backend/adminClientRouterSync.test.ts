import test from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { createApiApp } from '../../server.ts';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { createAdminRouter, ProfileReviewAdminService } from './profileReviewAdmin.ts';
import { AdminAuthError } from './firebaseAdminAuth.ts';
import { PaymobPaymentService, type PaymobPersistenceAdapter } from './paymob.ts';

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

test('createApiApp /healthz and /readyz enforce fail-closed readiness and expose no secrets', async () => {
  // 1. Fail-closed in production mode when persistent adapter is missing
  const failClosedApp = createApiApp(new PaymobPaymentService(), {
    requirePersistence: true,
    adminPersistenceMode: 'disabled_fail_closed',
  });
  await withServer(failClosedApp, async (baseUrl) => {
    const hz = await fetch(`${baseUrl}/healthz`);
    assert.equal(hz.status, 200);
    const hzJson = (await hz.json()) as Record<string, unknown>;
    assert.equal(hzJson.ok, true);
    assert.equal(hzJson.durable, false);

    const rz = await fetch(`${baseUrl}/readyz`);
    assert.equal(rz.status, 503);
    const rzJson = (await rz.json()) as Record<string, unknown>;
    assert.equal(rzJson.ok, false);
    assert.equal(rzJson.ready, false);
    assert.equal(rzJson.code, 'PERSISTENCE_REQUIRED');
  });

  // 2. Healthy readiness probe with attached persistence adapter
  const readyAdapter: PaymobPersistenceAdapter = {
    saveTransaction: async () => {},
    saveWalletCredit: async () => {},
    checkReadiness: async () => ({ ok: true, projectId: 'scenic-slate-d4cnq' }),
  };
  const healthyApp = createApiApp(new PaymobPaymentService({ persistence: readyAdapter }), {
    requirePersistence: true,
    adminPersistenceMode: 'firestore',
  });
  await withServer(healthyApp, async (baseUrl) => {
    const rz = await fetch(`${baseUrl}/readyz`);
    assert.equal(rz.status, 200);
    const rzJson = (await rz.json()) as Record<string, unknown>;
    assert.equal(rzJson.ok, true);
    assert.equal(rzJson.ready, true);
    assert.equal(rzJson.persistence, 'firestore');
    assert.equal(rzJson.adminPersistence, 'firestore');
  });
});

test('adminClient endpoint paths and payload schemas match createAdminRouter end-to-end', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const nowIso = new Date().toISOString();

  db.seed('users/uid_founder_test', {
    uid: 'uid_founder_test',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    profileReviewStatus: 'APPROVED',
  });
  db.seed('users/uid_founder_test/private/info', {
    uid: 'uid_founder_test',
    email: 'coolmou245@gmail.com',
  });

  db.seed('users/uid_reviewer_1', {
    uid: 'uid_reviewer_1',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    profileReviewStatus: 'APPROVED',
  });
  db.seed('users/uid_reviewer_1/private/info', {
    uid: 'uid_reviewer_1',
    email: 'reviewer1@sanayee.eg',
  });

  db.seed('users/uid_customer_target', {
    uid: 'uid_customer_target',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    profileReviewStatus: 'PENDING_REVIEW',
    reviewVersion: 1,
    reviewRound: 1,
    fullNameAr: 'عميل تجريبي',
    fullNameEn: 'Test Customer',
    city: 'Cairo',
    baseLocationAddress: 'Maadi',
  });
  db.seed('users/uid_customer_target/private/info', {
    uid: 'uid_customer_target',
    email: 'customer@sanayee.eg',
    phone: '01000000001',
  });

  db.seed('platform_settings/global', {
    jobOpenWindowMinutes: 30,
    communicationWindowHours: 24,
    minTopUpEgp: 20,
    defaultCustomerFeeEgp: 25,
    defaultProviderFeeEgp: 35,
  });

  const adapter = new FirestoreProfileReviewPersistenceAdapter({
    db,
    bootstrapPolicy: {
      enabled: true,
      allowedEmail: 'coolmou245@gmail.com',
    },
    lookupTargetByEmail: async (email) =>
      email.toLowerCase() === 'reviewer1@sanayee.eg' ? 'uid_reviewer_1' : null,
  });

  const adminService = new ProfileReviewAdminService({ persistence: adapter });
  const app = createApiApp(new PaymobPaymentService(), {
    adminRouter: createAdminRouter(adminService, {
      resolveActor: (req) => {
        const uid = req.headers['x-test-uid'];
        if (uid === 'uid_founder_test') {
          return {
            uid: 'uid_founder_test',
            email: 'coolmou245@gmail.com',
            displayName: 'Founder',
            emailVerified: true,
          };
        }
        if (uid === 'uid_reviewer_1') {
          return {
            uid: 'uid_reviewer_1',
            email: 'reviewer1@sanayee.eg',
            displayName: 'Reviewer 1',
            emailVerified: true,
          };
        }
        throw new AdminAuthError(401, 'UNAUTHENTICATED', 'Missing auth', 'مطلوب تسجيل الدخول');
      },
    }),
  });

  await withServer(app, async (baseUrl) => {
    const founderHeaders = {
      'Content-Type': 'application/json',
      'x-test-uid': 'uid_founder_test',
    };

    // 1. One-time Founder bootstrap without manual secret when email-pinned policy allows it
    const bootRes = await fetch(`${baseUrl}/api/admin/ownership/founder/bootstrap`, {
      method: 'POST',
      headers: founderHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(bootRes.status, 201);
    const bootJson = (await bootRes.json()) as {
      ok: boolean;
      ownership: { ownerUid: string; ownerEmail: string; bootstrapCompleted: boolean };
    };
    assert.equal(bootJson.ok, true);
    assert.equal(bootJson.ownership.ownerUid, 'uid_founder_test');
    assert.equal(bootJson.ownership.bootstrapCompleted, true);

    // Replay returns 409 FOUNDER_ALREADY_INITIALIZED
    const replayBoot = await fetch(`${baseUrl}/api/admin/ownership/founder/bootstrap`, {
      method: 'POST',
      headers: founderHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(replayBoot.status, 409);

    // 2. Ownership status check
    const ownStatus = await fetch(`${baseUrl}/api/admin/ownership/founder`, {
      headers: { 'x-test-uid': 'uid_founder_test' },
    });
    assert.equal(ownStatus.status, 200);
    const ownJson = (await ownStatus.json()) as { ok: boolean; initialized: boolean };
    assert.equal(ownJson.ok, true);
    assert.equal(ownJson.initialized, true);

    // 3. Assign & revoke Profile Review Admin (exact routes used by adminClient.ts)
    const assignRes = await fetch(`${baseUrl}/api/admin/roles/assign`, {
      method: 'POST',
      headers: founderHeaders,
      body: JSON.stringify({
        targetIdentifier: 'reviewer1@sanayee.eg',
        reason: 'Assign from adminClient contract check',
      }),
    });
    assert.equal(assignRes.status, 201);

    const revokeRes = await fetch(`${baseUrl}/api/admin/roles/revoke`, {
      method: 'POST',
      headers: founderHeaders,
      body: JSON.stringify({
        targetUserId: 'uid_reviewer_1',
        reason: 'Shift complete',
      }),
    });
    assert.equal(revokeRes.status, 200);

    // 4. Add internal note & decide profile review (confirming profileType field contract)
    const noteRes = await fetch(`${baseUrl}/api/admin/profiles/uid_customer_target/notes`, {
      method: 'POST',
      headers: founderHeaders,
      body: JSON.stringify({
        profileType: 'CUSTOMER',
        note: 'Verified residential address',
      }),
    });
    assert.equal(noteRes.status, 201);

    const decideRes = await fetch(`${baseUrl}/api/admin/profiles/uid_customer_target/decision`, {
      method: 'POST',
      headers: founderHeaders,
      body: JSON.stringify({
        profileType: 'CUSTOMER',
        decisionType: 'APPROVED',
        expectedVersion: 1,
      }),
    });
    assert.equal(decideRes.status, 200);

    // 5. Account status, Fee config, Platform settings, Maintenance
    const acctRes = await fetch(`${baseUrl}/api/admin/accounts/status`, {
      method: 'POST',
      headers: founderHeaders,
      body: JSON.stringify({
        userId: 'uid_customer_target',
        targetRole: 'CUSTOMER',
        nextStatus: 'SUSPENDED',
        visibleReason: 'Policy review hold',
        internalNote: 'Test suspension',
      }),
    });
    assert.equal(acctRes.status, 200);

    const feeRes = await fetch(`${baseUrl}/api/admin/fees`, {
      method: 'POST',
      headers: founderHeaders,
      body: JSON.stringify({
        side: 'CUSTOMER',
        scope: 'GENERAL_DEFAULT',
        categoryId: null,
        activityType: null,
        amountEgp: 30,
      }),
    });
    assert.equal(feeRes.status, 200);

    const settingsRes = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'POST',
      headers: founderHeaders,
      body: JSON.stringify({
        jobOpenWindowMinutes: 45,
        minTopUpEgp: 25,
      }),
    });
    assert.equal(settingsRes.status, 200);

    const maintRes = await fetch(`${baseUrl}/api/admin/maintenance/run`, {
      method: 'POST',
      headers: founderHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(maintRes.status, 200);

    // 6. Ownership transfer initiate & cancel
    const initTransfer = await fetch(`${baseUrl}/api/admin/ownership/founder/transfer/initiate`, {
      method: 'POST',
      headers: founderHeaders,
      body: JSON.stringify({
        targetUid: 'uid_reviewer_1',
        reason: 'Test transfer initiation',
        idempotencyKey: `fx_${nowIso}`,
      }),
    });
    assert.equal(initTransfer.status, 201);
    const initJson = (await initTransfer.json()) as {
      ok: boolean;
      transfer: { id: string; status: string };
    };
    assert.equal(initJson.transfer.status, 'PENDING');

    const cancelTransfer = await fetch(`${baseUrl}/api/admin/ownership/founder/transfer/cancel`, {
      method: 'POST',
      headers: founderHeaders,
      body: JSON.stringify({
        transferId: initJson.transfer.id,
        reason: 'Cancelled in test',
      }),
    });
    assert.equal(cancelTransfer.status, 200);
  });
});
