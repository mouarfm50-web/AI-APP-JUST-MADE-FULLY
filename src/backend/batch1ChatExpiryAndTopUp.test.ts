import test from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { createApiApp } from '../../server.ts';
import { createJobsRouter, FirestoreJobService } from './firestoreJobService.ts';
import {
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  PaymobPaymentService,
  type PaymobRawTransactionObj,
} from './paymob.ts';
import { FirestorePaymobPersistenceAdapter } from './firestorePaymobAdapter.ts';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';

const TEST_HMAC = 'BATCH1_SYNTHETIC_WEBHOOK_HMAC_SECRET_987654';
const PAYMOB_ENV: Record<string, string> = {
  PAYMOB_SANDBOX_MODE: 'true',
  PAYMOB_SECRET_KEY: 'egy_sk_test_batch1_0000000000000',
  PAYMOB_PUBLIC_KEY: 'egy_pk_test_batch1_0000000000000',
  PAYMOB_HMAC_SECRET: TEST_HMAC,
  PAYMOB_CARD_INTEGRATION_ID: '5900404',
  PAYMOB_CARD_ENABLED: 'true',
  PAYMOB_BASE_URL: 'https://accept.paymob.com',
  APP_URL: 'https://app.sanayee.example',
};

function makeTimestamp(iso: string): Date {
  return new Date(iso);
}

async function withServer(app: Express, fn: (baseUrl: string) => Promise<void>): Promise<void> {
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

test('Backend sendMatchMessage rejects at and after expiry, ignores client timestamps, and keeps MATCHED status & review working', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const jobService = new FirestoreJobService({
    db,
    toTimestamp: makeTimestamp,
  });

  db.seed('users/cust_b1', {
    uid: 'cust_b1',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    displayName: 'عميل تجريبي',
  });
  db.seed('users/cust_b1/private/contact', {
    phone: '+201001112233',
  });
  db.seed('users/prov_b1', {
    uid: 'prov_b1',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    displayName: 'فني تجريبي',
  });
  db.seed('users/prov_b1/private/contact', {
    phone: '+201112223344',
  });

  const matchCreatedAt = new Date(Date.now() - 25 * 3_600_000).toISOString();
  const matchExpiredAt = new Date(Date.now() - 1 * 3_600_000).toISOString();

  db.seed('jobs/job_b1_expired', {
    id: 'job_b1_expired',
    customerId: 'cust_b1',
    providerId: 'prov_b1',
    title: 'صيانة سخان غاز',
    status: 'MATCHED',
    createdAt: makeTimestamp(matchCreatedAt),
    updatedAt: makeTimestamp(matchCreatedAt),
  });
  db.seed('matches/job_b1_expired', {
    id: 'job_b1_expired',
    jobId: 'job_b1_expired',
    customerId: 'cust_b1',
    providerId: 'prov_b1',
    communicationWindowHours: 24,
    communicationExpiresAt: makeTimestamp(matchExpiredAt),
    createdAt: makeTimestamp(matchCreatedAt),
  });
  db.seed('matches/job_b1_expired/messages/msg_init', {
    id: 'msg_init',
    matchId: 'job_b1_expired',
    senderId: 'cust_b1',
    senderRole: 'CUSTOMER',
    body: 'تم الاتفاق على الموعد',
    createdAt: makeTimestamp(matchCreatedAt),
  });

  // 1. Service-level exact-boundary rejection (`nowMs === communicationExpiresAt`)
  const exactBoundary = await jobService.sendMatchMessage({
    actor: { uid: 'cust_b1', email: 'c@test.local', emailVerified: true },
    matchId: 'job_b1_expired',
    body: 'رسالة على الحدود الدقيقة',
    nowIso: matchExpiredAt,
  });
  assert.equal(exactBoundary.ok, false);
  assert.equal(exactBoundary.httpStatus, 403);
  assert.equal(exactBoundary.code, 'COMM_WINDOW_CLOSED');

  // 2. Service-level active-window check (1ms before expiry)
  const justBefore = new Date(Date.parse(matchExpiredAt) - 1).toISOString();
  const beforeRes = await jobService.sendMatchMessage({
    actor: { uid: 'cust_b1', email: 'c@test.local', emailVerified: true },
    matchId: 'job_b1_expired',
    body: 'رسالة قبل الانتهاء بلحظة',
    nowIso: justBefore,
  });
  assert.equal(beforeRes.ok, true);

  // 3. HTTP route rejects spoofed client timestamps (server clock is authoritative)
  const app = createApiApp(new PaymobPaymentService(), {
    jobsRouter: createJobsRouter(jobService, {
      resolveActor: async (req) => {
        const uid = req.header('x-test-uid');
        if (!uid) return null;
        return { uid, email: `${uid}@test.local`, emailVerified: true };
      },
    }),
  });

  await withServer(app, async (baseUrl) => {
    const spoofedRes = await fetch(`${baseUrl}/api/jobs/matches/job_b1_expired/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'cust_b1',
      },
      body: JSON.stringify({
        body: 'محاولة تجاوز بوقت مزيف',
        nowIso: matchCreatedAt,
        createdAt: matchCreatedAt,
        timestamp: matchCreatedAt,
        communicationExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    });
    assert.equal(spoofedRes.status, 403);
    const spoofJson = (await spoofedRes.json()) as { ok: boolean; code: string };
    assert.equal(spoofJson.ok, false);
    assert.equal(spoofJson.code, 'COMM_WINDOW_CLOSED');

    // Reading existing messages and submitting review after expiry continue to succeed
    const listRes = await fetch(`${baseUrl}/api/jobs/matches/job_b1_expired/messages`, {
      headers: { 'x-test-uid': 'cust_b1' },
    });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { messages: Array<{ body: string }> };
    assert.ok(listJson.messages.some((m) => m.body === 'تم الاتفاق على الموعد'));

    const reviewRes = await fetch(`${baseUrl}/api/jobs/matches/job_b1_expired/review`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-uid': 'cust_b1',
      },
      body: JSON.stringify({
        rating: 5,
        comment: 'تقييم متاح بعد انتهاء نافذة المحادثة',
      }),
    });
    assert.equal(reviewRes.status, 201);
  });

  // Job status remains MATCHED
  const rawJob = db.readRaw('jobs/job_b1_expired');
  assert.equal(rawJob?.status, 'MATCHED');
});

test('Multiple pending Paymob top-ups stay independent and Verify resolves each transaction accurately without mixing', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const adapter = new FirestorePaymobPersistenceAdapter({ db });
  let intentionCounter = 0;

  const paymobService = new PaymobPaymentService({
    persistence: adapter,
    envSource: () => PAYMOB_ENV,
    fetchImpl: async () => {
      intentionCounter += 1;
      return new Response(
        JSON.stringify({
          id: `int_${intentionCounter}`,
          client_secret: `cs_test_${intentionCounter}`,
          intention_order_id: 7000 + intentionCounter,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });

  db.seed('users/cust_pay_multi', {
    uid: 'cust_pay_multi',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    displayName: 'Multi Pending Customer',
  });

  const p1 = await paymobService.createTopUpIntention(
    { userId: 'cust_pay_multi', amountEgp: 20 },
    '2026-12-15T10:00:00.000Z'
  );
  const p2 = await paymobService.createTopUpIntention(
    { userId: 'cust_pay_multi', amountEgp: 50 },
    '2026-12-15T10:01:00.000Z'
  );
  assert.equal(p1.ok, true);
  assert.equal(p2.ok, true);
  if (!p1.ok || !p2.ok) return;

  const listBefore = await paymobService.listUserTransactionsAsync('cust_pay_multi');
  assert.equal(listBefore.length, 2);
  assert.equal(listBefore.filter((t) => t.status === 'PENDING').length, 2);

  // Settle ONLY p1 via signed webhook
  const obj1: PaymobRawTransactionObj = {
    id: 881001,
    amount_cents: 2000,
    created_at: '2026-12-15T10:02:00.000Z',
    currency: 'EGP',
    error_occured: false,
    has_parent_transaction: false,
    integration_id: 5900404,
    is_3d_secure: true,
    is_auth: false,
    is_capture: true,
    is_refunded: false,
    is_standalone_payment: true,
    is_voided: false,
    order: { id: 7001, merchant_order_id: p1.data.transaction.specialReference },
    owner: 1,
    pending: false,
    source_data: { pan: '1234', sub_type: 'MasterCard', type: 'card' },
    success: true,
    payment_key_claims: {
      extra: {
        paymentId: p1.data.transaction.id,
        userId: 'cust_pay_multi',
      },
    },
  };
  const hmac1 = computeHmacSha512Hex(buildPaymobWebhookHmacString(obj1), TEST_HMAC);
  const whRes = await paymobService.handleWebhook({
    body: { type: 'TRANSACTION', obj: obj1 },
    receivedHmac: hmac1,
    nowIso: '2026-12-15T10:02:00.000Z',
  });
  assert.equal(whRes.ok, true);

  // Verify p1 -> PAID & credited (20 EGP), while p2 remains PENDING & uncredited
  const verifyP1 = await paymobService.getTransactionAsync(p1.data.transaction.id);
  const verifyP2 = await paymobService.getTransactionAsync(p2.data.transaction.id);
  assert.equal(verifyP1?.status, 'PAID');
  assert.equal(verifyP1?.credited, true);
  assert.equal(verifyP2?.status, 'PENDING');
  assert.equal(verifyP2?.credited, false);

  const wallet = db.readRaw('wallets/cust_pay_multi');
  assert.equal(wallet?.availableBalance, 20);
  assert.equal(wallet?.bookBalance, 20);
});
