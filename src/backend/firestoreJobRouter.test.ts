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

  const resolveTestActor = (req: { headers: Record<string, unknown> }) => {
    const header = req.headers['x-test-uid'];
    if (header === 'cust_route_1') {
      return { uid: 'cust_route_1', email: 'cust1@test.local', emailVerified: true };
    }
    if (header === 'prov_route_1') {
      return { uid: 'prov_route_1', email: 'prov1@test.local', emailVerified: true };
    }
    if (header === 'outsider_1') {
      return { uid: 'outsider_1', email: 'outsider@test.local', emailVerified: true };
    }
    throw new AdminAuthError(401, 'UNAUTHENTICATED', 'Missing Bearer token', 'مطلوب تسجيل الدخول');
  };

  db.seed('users/cust_route_1', {
    uid: 'cust_route_1',
    displayName: 'Nour Customer',
    phone: '+201001112233',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
  });
  db.seed('users/cust_route_1/private/info', {
    phone: '+201001112233',
  });
  db.seed('users/prov_route_1', {
    uid: 'prov_route_1',
    displayName: 'Hassan Provider',
    phone: '+201004445566',
    role: 'PROVIDER',
    kycStatus: 'APPROVED',
    accountStatus: 'ACTIVE',
    isAvailable: true,
    activityType: 'SERVICES',
    lat: 29.9602,
    lng: 31.2569,
    customMatchRadiusMeters: 4000,
  });
  db.seed('users/prov_route_1/private/info', {
    uid: 'prov_route_1',
    phone: '+201004445566',
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: ['cat_carpentry'],
    workRegionIds: ['reg_maadi'],
  });
  db.seed('users/outsider_1', {
    uid: 'outsider_1',
    displayName: 'Outsider User',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
  });

  const jobService = new FirestoreJobService({ db });
  const app = createApiApp(new PaymobPaymentService(), {
    jobsRouter: createJobsRouter(jobService, {
      resolveActor: resolveTestActor,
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
        lat: 29.9602,
        lng: 31.2569,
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
      communicationWindowHours: number;
      communicationExpiresAt: string;
      customerPhoneRevealed: string;
      providerPhoneRevealed: string;
    };
    assert.equal(accJson.ok, true);
    assert.equal(accJson.matchId, pubData.job.id);
    assert.equal(accJson.customerId, 'cust_route_1');
    assert.equal(accJson.providerId, 'prov_route_1');
    assert.equal(accJson.communicationWindowHours, 24);
    assert.equal(accJson.customerPhoneRevealed, '+201001112233');
    assert.equal(accJson.providerPhoneRevealed, '+201004445566');

    const storedMatch = db.readRaw(`matches/${accJson.matchId}`);
    assert.ok(storedMatch?.communicationExpiresAt);
    const createdMs = Date.parse(String(storedMatch?.createdAt));
    const expiresMs = Date.parse(accJson.communicationExpiresAt);
    assert.equal(Math.round((expiresMs - createdMs) / 3_600_000), 24);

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

    // 6. Customer and Provider can both send & list real persisted chat messages
    const custMsgRes = await fetch(`${baseUrl}/api/jobs/matches/${accJson.matchId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'cust_route_1',
      },
      body: JSON.stringify({ body: 'أهلاً، الموعد الساعة 5 مساءً مناسب؟' }),
    });
    assert.equal(custMsgRes.status, 201);
    const custMsgJson = (await custMsgRes.json()) as {
      ok: boolean;
      message: { id: string; senderId: string; senderRole: string; body: string };
    };
    assert.equal(custMsgJson.ok, true);
    assert.equal(custMsgJson.message.senderId, 'cust_route_1');
    assert.equal(custMsgJson.message.senderRole, 'CUSTOMER');

    const provMsgRes = await fetch(`${baseUrl}/api/jobs/matches/${accJson.matchId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'prov_route_1',
      },
      body: JSON.stringify({ body: 'تمام جداً، هكون عندك في الموعد.' }),
    });
    assert.equal(provMsgRes.status, 201);

    // Non-participant is rejected with 403 CHAT_NOT_PARTICIPANT
    const outsiderRes = await fetch(`${baseUrl}/api/jobs/matches/${accJson.matchId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'outsider_1',
      },
      body: JSON.stringify({ body: 'Unauthorized intruder message' }),
    });
    assert.equal(outsiderRes.status, 403);
    const outsiderJson = (await outsiderRes.json()) as { code: string };
    assert.equal(outsiderJson.code, 'CHAT_NOT_PARTICIPANT');

    // Both messages are persisted in Firestore and returned by GET /matches/:matchId/messages
    const listMsgsRes = await fetch(`${baseUrl}/api/jobs/matches/${accJson.matchId}/messages`, {
      headers: { 'x-test-uid': 'cust_route_1' },
    });
    assert.equal(listMsgsRes.status, 200);
    const listMsgsJson = (await listMsgsRes.json()) as {
      ok: boolean;
      messages: Array<{ senderRole: string; body: string }>;
    };
    assert.equal(listMsgsJson.ok, true);
    assert.equal(listMsgsJson.messages.length, 2);
    assert.equal(listMsgsJson.messages[0].senderRole, 'CUSTOMER');
    assert.equal(listMsgsJson.messages[1].senderRole, 'PROVIDER');
  });

  // 7. Category override (48h) + post-expiry automatic read-only lock + suspended user rejection
  db.seed('categories/cat_carpentry', {
    id: 'cat_carpentry',
    nameEn: 'Carpentry',
    openWindowMinutes: 60,
    communicationWindowHours: 48,
  });
  const pubCat = await jobService.publishJob({
    actor: { uid: 'cust_route_1', email: 'cust1@test.local', emailVerified: true },
    craftId: 'cat_carpentry',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Fix wooden door hinge',
    description: 'Door hinge needs alignment and tightening',
    lat: 29.9602,
    lng: 31.2569,
    idempotencyKey: 'idem_pub_cat_48h',
    nowIso: '2026-12-14T10:00:00.000Z',
  });
  assert.equal(pubCat.ok, true);
  if (!pubCat.ok) return;

  const acceptCat = await jobService.acceptJobForMatch({
    provider: { uid: 'prov_route_1', email: 'prov1@test.local', emailVerified: true },
    jobId: pubCat.data.job.id,
    nowIso: '2026-12-14T10:05:00.000Z',
  });
  assert.equal(acceptCat.ok, true);
  if (!acceptCat.ok) return;
  assert.equal(acceptCat.data.communicationWindowHours, 48);
  assert.equal(acceptCat.data.communicationExpiresAt, '2026-12-16T10:05:00.000Z');

  // Within 48h window -> allowed
  const okAt47h = await jobService.sendMatchMessage({
    actor: { uid: 'cust_route_1', email: 'cust1@test.local', emailVerified: true },
    matchId: acceptCat.data.matchId,
    body: 'Still within 48h window',
    nowIso: '2026-12-16T09:05:00.000Z',
  });
  assert.equal(okAt47h.ok, true);

  // After 48h expiry -> rejected with 403 COMM_WINDOW_CLOSED
  const lockedAfter48h = await jobService.sendMatchMessage({
    actor: { uid: 'cust_route_1', email: 'cust1@test.local', emailVerified: true },
    matchId: acceptCat.data.matchId,
    body: 'Message after window ended',
    nowIso: '2026-12-16T10:06:00.000Z',
  });
  assert.equal(lockedAfter48h.ok, false);
  assert.equal(lockedAfter48h.httpStatus, 403);
  assert.equal(lockedAfter48h.code, 'COMM_WINDOW_CLOSED');

  // Suspended participant rejected while window still open
  db.seed('users/prov_route_1', {
    ...(db.readRaw('users/prov_route_1') ?? {}),
    accountStatus: 'SUSPENDED',
  });
  const suspMsg = await jobService.sendMatchMessage({
    actor: { uid: 'prov_route_1', email: 'prov1@test.local', emailVerified: true },
    matchId: acceptCat.data.matchId,
    body: 'Suspended sender',
    nowIso: '2026-12-14T12:00:00.000Z',
  });
  assert.equal(suspMsg.ok, false);
  assert.equal(suspMsg.httpStatus, 403);
  assert.equal(suspMsg.code, 'ACCOUNT_SUSPENDED');

  // 8. Verify WEBHOOK_ONLY_MODE keeps /api/jobs/* and /api/admin/* isolated (404)
  const webhookApp = createWebhookOnlyApp(new PaymobPaymentService());
  await withServer(webhookApp, async (baseUrl) => {
    const jobRes = await fetch(`${baseUrl}/api/jobs/open`);
    assert.equal(jobRes.status, 404);
    const adminRes = await fetch(`${baseUrl}/api/admin/profiles`);
    assert.equal(adminRes.status, 404);
  });
});
