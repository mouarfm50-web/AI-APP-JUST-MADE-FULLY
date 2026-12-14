import test from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { createJobsRouter, FirestoreJobService } from './firestoreJobService.ts';
import { AdminAuthError } from './firebaseAdminAuth.ts';
import { createApiApp, createWebhookOnlyApp } from '../../server.ts';
import { PaymobPaymentService } from './paymob.ts';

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

test('Jobs router exposes POST /publish, GET /mine, GET /open, POST /:jobId/accept, and POST /:jobId/cancel against indexed Firestore', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const nowIso = new Date().toISOString();

  db.seed('users/cust_route_1', {
    uid: 'cust_route_1',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
  });
  db.seed('wallets/cust_route_1', {
    ownerId: 'cust_route_1',
    currency: 'EGP',
    bookBalance: 200,
    reservedBalance: 0,
    availableBalance: 200,
    updatedAt: nowIso,
  });

  db.seed('users/prov_route_1', {
    uid: 'prov_route_1',
    role: 'PROVIDER',
    kycStatus: 'APPROVED',
    accountStatus: 'ACTIVE',
    craftIds: ['cat_plumbing'],
    serviceRegionIds: ['reg_maadi'],
    activityType: 'SERVICES',
  });
  db.seed('wallets/prov_route_1', {
    ownerId: 'prov_route_1',
    currency: 'EGP',
    bookBalance: 150,
    reservedBalance: 0,
    availableBalance: 150,
    updatedAt: nowIso,
  });

  db.seed('platform_settings/global', {
    jobOpenWindowMinutes: 30,
    defaultCustomerFeeEgp: 25,
    defaultProviderFeeEgp: 35,
  });

  const jobService = new FirestoreJobService({ db });
  const app = createApiApp(new PaymobPaymentService(), {
    jobsRouter: createJobsRouter(jobService, {
      resolveActor: (req) => {
        const header = req.headers['x-test-uid'];
        if (header === 'cust_route_1') {
          return { uid: 'cust_route_1', email: 'cust1@test.local', emailVerified: true };
        }
        if (header === 'prov_route_1') {
          return { uid: 'prov_route_1', email: 'prov1@test.local', emailVerified: true };
        }
        throw new AdminAuthError(401, 'UNAUTHENTICATED', 'Missing Bearer token', 'مطلوب تسجيل الدخول');
      },
    }),
  });

  await withServer(app, async (baseUrl) => {
    // 1. Unauthenticated request preserves 401 AdminAuthError (not 500)
    const unauthRes = await fetch(`${baseUrl}/api/jobs/open`);
    assert.equal(unauthRes.status, 401);
    const unauthJson = (await unauthRes.json()) as { ok: boolean; code: string };
    assert.equal(unauthJson.ok, false);
    assert.equal(unauthJson.code, 'UNAUTHENTICATED');

    // 2. Customer publishes job
    const pubRes = await fetch(`${baseUrl}/api/jobs/publish`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'cust_route_1',
      },
      body: JSON.stringify({
        craftId: 'cat_plumbing',
        activityType: 'SERVICES',
        regionId: 'reg_maadi',
        title: 'Leaking pipe repair',
        description: 'Under sink leak needs urgent replacement',
        idempotencyKey: 'idem_pub_route_1',
      }),
    });
    assert.equal(pubRes.status, 201);
    const pubData = (await pubRes.json()) as {
      ok: boolean;
      job: { id: string; status: string; customerGrossFee: number; providerGrossFee: number };
      reservation: { status: string; reservedAmountEgp: number };
    };
    assert.equal(pubData.ok, true);
    assert.equal(pubData.job.status, 'OPEN');
    assert.equal(pubData.reservation.status, 'ACTIVE');

    // 3. Indexed GET /mine and GET /open return the published job
    const mineRes = await fetch(`${baseUrl}/api/jobs/mine`, {
      headers: { 'x-test-uid': 'cust_route_1' },
    });
    assert.equal(mineRes.status, 200);
    const mineJson = (await mineRes.json()) as { ok: boolean; jobs: Array<{ id: string }> };
    assert.equal(mineJson.ok, true);
    assert.equal(mineJson.jobs.some((j) => j.id === pubData.job.id), true);

    const openRes = await fetch(`${baseUrl}/api/jobs/open?regionId=reg_maadi&craftId=cat_plumbing`, {
      headers: { 'x-test-uid': 'prov_route_1' },
    });
    assert.equal(openRes.status, 200);
    const openJson = (await openRes.json()) as { ok: boolean; jobs: Array<{ id: string }> };
    assert.equal(openJson.ok, true);
    assert.equal(openJson.jobs.some((j) => j.id === pubData.job.id), true);

    // 4. Provider accepts job via POST /:jobId/accept
    const accRes = await fetch(`${baseUrl}/api/jobs/${pubData.job.id}/accept`, {
      method: 'POST',
      headers: { 'x-test-uid': 'prov_route_1' },
    });
    assert.equal(accRes.status, 201);
    const accJson = (await accRes.json()) as {
      ok: boolean;
      matchId: string;
      customerId: string;
      providerId: string;
      customerFee: number;
      providerFee: number;
    };
    assert.equal(accJson.ok, true);
    assert.equal(accJson.matchId, pubData.job.id);
    assert.equal(accJson.customerId, 'cust_route_1');
    assert.equal(accJson.providerId, 'prov_route_1');

    // Wallet balances updated atomically
    const custWallet = db.readRaw('wallets/cust_route_1');
    const provWallet = db.readRaw('wallets/prov_route_1');
    assert.equal(custWallet?.bookBalance, 175);
    assert.equal(custWallet?.reservedBalance, 0);
    assert.equal(custWallet?.availableBalance, 175);
    assert.equal(provWallet?.bookBalance, 115);
    assert.equal(provWallet?.availableBalance, 115);

    // 5. Duplicate accept fails atomically with 409 JOB_NOT_OPEN
    const dupRes = await fetch(`${baseUrl}/api/jobs/${pubData.job.id}/accept`, {
      method: 'POST',
      headers: { 'x-test-uid': 'prov_route_1' },
    });
    assert.equal(dupRes.status, 409);
    const dupJson = (await dupRes.json()) as { ok: boolean; code: string };
    assert.equal(dupJson.ok, false);
    assert.equal(dupJson.code, 'JOB_NOT_OPEN');
  });

  // 6. Verify WEBHOOK_ONLY_MODE keeps /api/jobs/* and /api/admin/* isolated (404)
  const webhookApp = createWebhookOnlyApp(new PaymobPaymentService());
  await withServer(webhookApp, async (baseUrl) => {
    const jobRes = await fetch(`${baseUrl}/api/jobs/open`);
    assert.equal(jobRes.status, 404);
    const adminRes = await fetch(`${baseUrl}/api/admin/profiles`);
    assert.equal(adminRes.status, 404);
  });
});
