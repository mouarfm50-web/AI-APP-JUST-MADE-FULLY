/**
 * Priority 1 Regression Test Suite — Webhook Durable Persistence & Readiness Probes.
 *
 * Covers all 12 mandatory webhook persistence, fail-closed startup, multi-instance
 * durability, and `/healthz` vs `/readyz` scenarios.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  PaymobPaymentService,
  type PaymobConfig,
  type PaymobRawTransactionObj,
} from './paymob.ts';
import {
  FirestorePaymobPersistenceAdapter,
  WebhookPersistenceStartupError,
  initializeWebhookPersistenceFromEnv,
  resolveWebhookPersistencePolicy,
} from './firestorePaymobAdapter.ts';
import { createWebhookOnlyApp } from '../../server.ts';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';

const TEST_HMAC_SECRET = 'TEST_SANDBOX_HMAC_SECRET_9876543210';

const TEST_PAYMOB_ENV: Record<string, string> = {
  PAYMOB_SANDBOX_MODE: 'true',
  PAYMOB_SECRET_KEY: 'egy_sk_test_000000000000',
  PAYMOB_PUBLIC_KEY: 'egy_pk_test_000000000000',
  PAYMOB_HMAC_SECRET: TEST_HMAC_SECRET,
  PAYMOB_CARD_INTEGRATION_ID: '5900404',
  PAYMOB_CARD_ENABLED: 'true',
  PAYMOB_WALLET_INTEGRATION_ID: '6104343',
  PAYMOB_WALLET_ENABLED: 'false',
  PAYMOB_BASE_URL: 'https://accept.paymob.com',
  APP_URL: 'https://example.local',
};

function buildSignedWebhookBody(params: {
  paymobTxId: number;
  orderId: number;
  amountCents: number;
  specialReference: string;
  success: boolean;
  integrationId?: number;
  isVoided?: boolean;
  isRefunded?: boolean;
  refundedAmountCents?: number;
  currency?: string;
}): { body: Record<string, unknown>; hmac: string } {
  const obj: Record<string, unknown> = {
    id: params.paymobTxId,
    amount_cents: params.amountCents,
    created_at: '2026-12-13T01:00:00.000Z',
    currency: params.currency ?? 'EGP',
    error_occured: !params.success,
    has_parent_transaction: false,
    integration_id: params.integrationId ?? 5900404,
    is_3d_secure: true,
    is_auth: false,
    is_capture: false,
    is_refunded: Boolean(params.isRefunded),
    is_standalone_payment: true,
    is_voided: Boolean(params.isVoided),
    order: {
      id: params.orderId,
      merchant_order_id: params.specialReference,
    },
    owner: 12345,
    pending: false,
    source_data: {
      pan: '2346',
      sub_type: 'MasterCard',
      type: 'card',
    },
    success: params.success,
    ...(params.refundedAmountCents !== undefined
      ? { refunded_amount_cents: params.refundedAmountCents }
      : {}),
    payment_key_claims: {
      extra: {
        special_reference: params.specialReference,
        merchant_order_id: params.specialReference,
      },
    },
  };
  const hmac = computeHmacSha512Hex(
    buildPaymobWebhookHmacString(obj as unknown as PaymobRawTransactionObj),
    TEST_HMAC_SECRET
  );
  return {
    body: {
      type: 'TRANSACTION',
      obj,
    },
    hmac,
  };
}

async function withServer<T>(
  app: ReturnType<typeof createWebhookOnlyApp>,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('P1.1: Explicit local memory test mode allowed ONLY in non-strict dev/test env', async () => {
  const policy = resolveWebhookPersistencePolicy({
    NODE_ENV: 'test',
    ENABLE_FIRESTORE_PERSISTENCE: 'false',
    ALLOW_IN_MEMORY_WEBHOOK_FALLBACK: 'true',
  });
  assert.equal(policy.strictDurableRequired, false);
  assert.equal(policy.persistenceEnabled, false);
  assert.equal(policy.mode, 'LOCAL_MEMORY_TEST');
  assert.equal(policy.durable, false);

  const boot = await initializeWebhookPersistenceFromEnv({
    NODE_ENV: 'test',
    ENABLE_FIRESTORE_PERSISTENCE: 'false',
  });
  assert.equal(boot.policy.mode, 'LOCAL_MEMORY_TEST');
  assert.equal(boot.adapter, undefined);
});

test('P1.2: Strict mode (Cloud Run / production / WEBHOOK_STRICT_PERSISTENCE=true) refuses in-memory fallback', () => {
  assert.throws(
    () =>
      resolveWebhookPersistencePolicy({
        K_SERVICE: 'sanayee-paymob-webhook',
        ENABLE_FIRESTORE_PERSISTENCE: 'false',
      }),
    (err: unknown) =>
      err instanceof WebhookPersistenceStartupError && err.code === 'PERSISTENCE_REQUIRED'
  );

  assert.throws(
    () =>
      resolveWebhookPersistencePolicy({
        NODE_ENV: 'production',
        ENABLE_FIRESTORE_PERSISTENCE: 'false',
      }),
    (err: unknown) =>
      err instanceof WebhookPersistenceStartupError && err.code === 'PERSISTENCE_REQUIRED'
  );

  assert.throws(
    () =>
      resolveWebhookPersistencePolicy({
        WEBHOOK_STRICT_PERSISTENCE: 'true',
        ENABLE_FIRESTORE_PERSISTENCE: 'false',
      }),
    (err: unknown) =>
      err instanceof WebhookPersistenceStartupError && err.code === 'PERSISTENCE_REQUIRED'
  );
});

test('P1.3: Firestore init success attaches durable adapter and passes startup readiness probe', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const adapter = new FirestorePaymobPersistenceAdapter({
    db,
    projectId: 'scenic-slate-d4cnq',
    databaseId: 'ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0',
  });

  const boot = await initializeWebhookPersistenceFromEnv(
    {
      NODE_ENV: 'production',
      WEBHOOK_STRICT_PERSISTENCE: 'true',
      ENABLE_FIRESTORE_PERSISTENCE: 'true',
      EXPECTED_FIRESTORE_DATABASE_ID:
        'ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0',
    },
    {
      adapterFactory: async () => ({
        adapter,
        target: {
          projectId: 'scenic-slate-d4cnq',
          firestoreDatabaseId:
            'ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0',
          source: 'env',
        },
      }),
    }
  );

  assert.equal(boot.policy.mode, 'FIRESTORE');
  assert.equal(boot.policy.durable, true);
  assert.ok(boot.adapter);
});

test('P1.4: Missing Firestore config in strict mode fails closed with MISSING_FIRESTORE_CONFIG', async () => {
  await assert.rejects(
    () =>
      initializeWebhookPersistenceFromEnv(
        {
          WEBHOOK_STRICT_PERSISTENCE: 'true',
          ENABLE_FIRESTORE_PERSISTENCE: 'true',
          FIRESTORE_PROJECT_ID: '',
        },
        { configPath: '/nonexistent/firebase-applet-config.json' }
      ),
    (err: unknown) =>
      err instanceof WebhookPersistenceStartupError && err.code === 'MISSING_FIRESTORE_CONFIG'
  );
});

test('P1.5: Invalid credentials / unauthenticated error fails startup closed', async () => {
  const db = new IndexValidatingFirestoreEngine();
  db.setFaultInjector(() => {
    const err = new Error('Could not load the default credentials') as Error & { code?: number };
    err.code = 16;
    return err;
  });
  const adapter = new FirestorePaymobPersistenceAdapter({
    db,
    projectId: 'scenic-slate-d4cnq',
    databaseId: 'ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0',
  });

  await assert.rejects(
    () =>
      initializeWebhookPersistenceFromEnv(
        {
          WEBHOOK_STRICT_PERSISTENCE: 'true',
          ENABLE_FIRESTORE_PERSISTENCE: 'true',
        },
        {
          adapterFactory: async () => ({
            adapter,
            target: {
              projectId: 'scenic-slate-d4cnq',
              firestoreDatabaseId:
                'ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0',
              source: 'env',
            },
          }),
        }
      ),
    (err: unknown) =>
      err instanceof WebhookPersistenceStartupError &&
      (err.code === 'INVALID_CREDENTIALS' || err.code === 'FIRESTORE_UNAVAILABLE')
  );
});

test('P1.6: Firestore PERMISSION_DENIED fails startup readiness probe closed', async () => {
  const db = new IndexValidatingFirestoreEngine();
  db.setFaultInjector(() => {
    const err = new Error('7 PERMISSION_DENIED: Missing or insufficient permissions') as Error & {
      code?: number;
    };
    err.code = 7;
    return err;
  });
  const adapter = new FirestorePaymobPersistenceAdapter({
    db,
    projectId: 'scenic-slate-d4cnq',
    databaseId: 'ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0',
  });

  await assert.rejects(
    () =>
      initializeWebhookPersistenceFromEnv(
        {
          WEBHOOK_STRICT_PERSISTENCE: 'true',
          ENABLE_FIRESTORE_PERSISTENCE: 'true',
        },
        {
          adapterFactory: async () => ({
            adapter,
            target: {
              projectId: 'scenic-slate-d4cnq',
              firestoreDatabaseId:
                'ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0',
              source: 'env',
            },
          }),
        }
      ),
    (err: unknown) =>
      err instanceof WebhookPersistenceStartupError && err.code === 'FIRESTORE_PERMISSION_DENIED'
  );
});

test('P1.7: Firestore UNAVAILABLE fails startup readiness probe closed', async () => {
  const db = new IndexValidatingFirestoreEngine();
  db.setFaultInjector(() => {
    const err = new Error('14 UNAVAILABLE: Service unreachable') as Error & { code?: number };
    err.code = 14;
    return err;
  });
  const adapter = new FirestorePaymobPersistenceAdapter({
    db,
    projectId: 'scenic-slate-d4cnq',
    databaseId: 'ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0',
  });

  await assert.rejects(
    () =>
      initializeWebhookPersistenceFromEnv(
        {
          WEBHOOK_STRICT_PERSISTENCE: 'true',
          ENABLE_FIRESTORE_PERSISTENCE: 'true',
        },
        {
          adapterFactory: async () => ({
            adapter,
            target: {
              projectId: 'scenic-slate-d4cnq',
              firestoreDatabaseId:
                'ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0',
              source: 'env',
            },
          }),
        }
      ),
    (err: unknown) =>
      err instanceof WebhookPersistenceStartupError && err.code === 'FIRESTORE_UNAVAILABLE'
  );
});

test('P1.8: Named Firestore database ID mismatch fails closed with DATABASE_MISMATCH', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const adapter = new FirestorePaymobPersistenceAdapter({
    db,
    projectId: 'scenic-slate-d4cnq',
    databaseId: '(default)',
  });

  await assert.rejects(
    () =>
      initializeWebhookPersistenceFromEnv(
        {
          WEBHOOK_STRICT_PERSISTENCE: 'true',
          ENABLE_FIRESTORE_PERSISTENCE: 'true',
          EXPECTED_FIRESTORE_DATABASE_ID:
            'ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0',
        },
        {
          adapterFactory: async () => ({
            adapter,
            target: {
              projectId: 'scenic-slate-d4cnq',
              firestoreDatabaseId: '(default)',
              source: 'env',
            },
          }),
        }
      ),
    (err: unknown) =>
      err instanceof WebhookPersistenceStartupError && err.code === 'DATABASE_MISMATCH'
  );
});

test('P1.9 & P1.10: Container restart persistence & cross-instance duplicate webhook idempotency', async () => {
  const sharedDb = new IndexValidatingFirestoreEngine();
  sharedDb.seed('wallets/cust_durable_1', {
    ownerId: 'cust_durable_1',
    currency: 'EGP',
    bookBalance: 100,
    reservedBalance: 25,
    availableBalance: 75,
    updatedAt: new Date('2026-12-13T00:00:00.000Z'),
  });
  sharedDb.seed('payment_transactions/pay_durable_1', {
    id: 'pay_durable_1',
    userId: 'cust_durable_1',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 150,
    amountCents: 15000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_durable_1',
    paymobOrderId: '880001',
    idempotencyKey: 'idem_durable_1',
    credited: false,
    createdAt: new Date('2026-12-13T00:00:00.000Z'),
    updatedAt: new Date('2026-12-13T00:00:00.000Z'),
  });

  // Instance A settles the webhook
  const adapterA = new FirestorePaymobPersistenceAdapter({ db: sharedDb });
  const serviceA = new PaymobPaymentService({
    envSource: () => TEST_PAYMOB_ENV,
    persistence: adapterA,
  });
  const appA = createWebhookOnlyApp(serviceA, {
    strictPersistence: true,
    persistenceMode: 'FIRESTORE',
  });

  const signed = buildSignedWebhookBody({
    paymobTxId: 770001,
    orderId: 880001,
    amountCents: 15000,
    specialReference: 'pay_durable_1',
    success: true,
  });

  await withServer(appA, async (baseUrl) => {
    const res1 = await fetch(`${baseUrl}/api/payments/paymob/webhook?hmac=${signed.hmac}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signed.body),
    });
    assert.equal(res1.status, 200);
    const json1 = (await res1.json()) as Record<string, unknown>;
    assert.equal(json1.ok, true);
    assert.equal(json1.credited, true);
    assert.equal(json1.duplicate, false);
    assert.equal(json1.ledgerEntryId, 'led_paymob_770001');
  });

  // Simulated container restart -> brand new Instance B (empty in-memory maps, same shared Firestore)
  const adapterB = new FirestorePaymobPersistenceAdapter({ db: sharedDb });
  const serviceB = new PaymobPaymentService({
    envSource: () => TEST_PAYMOB_ENV,
    persistence: adapterB,
  });
  const appB = createWebhookOnlyApp(serviceB, {
    strictPersistence: true,
    persistenceMode: 'FIRESTORE',
  });

  await withServer(appB, async (baseUrl) => {
    const res2 = await fetch(`${baseUrl}/api/payments/paymob/webhook?hmac=${signed.hmac}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signed.body),
    });
    assert.equal(res2.status, 200);
    const json2 = (await res2.json()) as Record<string, unknown>;
    assert.equal(json2.ok, true);
    assert.equal(json2.duplicate, true);
    assert.equal(json2.credited, false);
  });

  // Verify wallet credited EXACTLY ONCE and reservedBalance untouched
  const wallet = sharedDb.readRaw('wallets/cust_durable_1');
  assert.equal(wallet?.bookBalance, 250);
  assert.equal(wallet?.reservedBalance, 25);
  assert.equal(wallet?.availableBalance, 225);
  assert.equal(sharedDb.countCollection('wallets/cust_durable_1/ledgers'), 1);
});

test('P1.11: Persistence failure / tx timeout before settlement returns 503 (NEVER 200) and allows safe retry', async () => {
  const db = new IndexValidatingFirestoreEngine();
  db.seed('wallets/cust_retry_1', {
    ownerId: 'cust_retry_1',
    currency: 'EGP',
    bookBalance: 0,
    reservedBalance: 0,
    availableBalance: 0,
    updatedAt: new Date('2026-12-13T00:00:00.000Z'),
  });
  db.seed('payment_transactions/pay_retry_1', {
    id: 'pay_retry_1',
    userId: 'cust_retry_1',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 200,
    amountCents: 20000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_retry_1',
    paymobOrderId: '880002',
    idempotencyKey: 'idem_retry_1',
    credited: false,
    createdAt: new Date('2026-12-13T00:00:00.000Z'),
    updatedAt: new Date('2026-12-13T00:00:00.000Z'),
  });

  // Inject deadline-exceeded outage on first webhook attempt
  db.setFaultInjector(() => {
    const err = new Error('4 DEADLINE_EXCEEDED: Transaction timed out') as Error & {
      code?: string;
    };
    err.code = 'deadline-exceeded';
    return err;
  });

  const adapter = new FirestorePaymobPersistenceAdapter({ db });
  const service = new PaymobPaymentService({
    envSource: () => TEST_PAYMOB_ENV,
    persistence: adapter,
  });
  const app = createWebhookOnlyApp(service, {
    strictPersistence: true,
    persistenceMode: 'FIRESTORE',
  });

  const signed = buildSignedWebhookBody({
    paymobTxId: 770002,
    orderId: 880002,
    amountCents: 20000,
    specialReference: 'pay_retry_1',
    success: true,
  });

  await withServer(app, async (baseUrl) => {
    const failedRes = await fetch(`${baseUrl}/api/payments/paymob/webhook?hmac=${signed.hmac}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signed.body),
    });
    // MUST return 503 so Paymob retries — NEVER 200 on uncommitted settlement!
    assert.equal(failedRes.status, 503);
    const failedJson = (await failedRes.json()) as Record<string, unknown>;
    assert.equal(failedJson.ok, false);
    assert.equal(db.readRaw('wallets/cust_retry_1')?.bookBalance, 0);

    // Clear outage -> Paymob retries -> succeeds atomically
    db.setFaultInjector(null);
    const retryRes = await fetch(`${baseUrl}/api/payments/paymob/webhook?hmac=${signed.hmac}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signed.body),
    });
    assert.equal(retryRes.status, 200);
    const retryJson = (await retryRes.json()) as Record<string, unknown>;
    assert.equal(retryJson.ok, true);
    assert.equal(retryJson.credited, true);
    assert.equal(db.readRaw('wallets/cust_retry_1')?.bookBalance, 200);
  });
});

test('P1.12: /healthz vs /readyz distinction & strict fail-closed rejection when adapter missing', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const adapter = new FirestorePaymobPersistenceAdapter({ db });
  const durableService = new PaymobPaymentService({
    envSource: () => TEST_PAYMOB_ENV,
    persistence: adapter,
  });
  const durableApp = createWebhookOnlyApp(durableService, {
    strictPersistence: true,
    persistenceMode: 'FIRESTORE',
  });

  await withServer(durableApp, async (baseUrl) => {
    // Healthy Firestore -> both /healthz and /readyz return 200 with durable=true, persistence='firestore'
    const h1 = await fetch(`${baseUrl}/healthz`);
    assert.equal(h1.status, 200);
    const h1Json = (await h1.json()) as Record<string, unknown>;
    assert.equal(h1Json.persistence, 'firestore');
    assert.equal(h1Json.durable, true);

    const r1 = await fetch(`${baseUrl}/readyz`);
    assert.equal(r1.status, 200);
    const r1Json = (await r1.json()) as Record<string, unknown>;
    assert.equal(r1Json.ready, true);
    assert.equal(r1Json.persistence, 'firestore');

    // Simulate live Firestore outage -> /healthz still reports process liveness (200),
    // while /readyz actively probes Firestore and fails closed with 503!
    db.setFaultInjector(() => {
      const err = new Error('14 UNAVAILABLE') as Error & { code?: number };
      err.code = 14;
      return err;
    });
    const h2 = await fetch(`${baseUrl}/healthz`);
    assert.equal(h2.status, 200);

    const r2 = await fetch(`${baseUrl}/readyz`);
    assert.equal(r2.status, 503);
    const r2Json = (await r2.json()) as Record<string, unknown>;
    assert.equal(r2Json.ready, false);
    assert.equal(r2Json.code, 'FIRESTORE_UNAVAILABLE');
  });

  // Strict webhook app WITHOUT persistent adapter must fail closed on /healthz, /readyz, and POST webhook
  const memoryService = new PaymobPaymentService({ envSource: () => TEST_PAYMOB_ENV });
  const strictBrokenApp = createWebhookOnlyApp(memoryService, {
    strictPersistence: true,
    persistenceMode: 'LOCAL_MEMORY_TEST',
  });

  await withServer(strictBrokenApp, async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}/healthz`)).status, 503);
    const r3 = await fetch(`${baseUrl}/readyz`);
    assert.equal(r3.status, 503);
    assert.equal(((await r3.json()) as Record<string, unknown>).code, 'PERSISTENCE_REQUIRED');

    const signed = buildSignedWebhookBody({
      paymobTxId: 770099,
      orderId: 880099,
      amountCents: 10000,
      specialReference: 'pay_blocked_1',
      success: true,
    });
    const wRes = await fetch(`${baseUrl}/api/payments/paymob/webhook?hmac=${signed.hmac}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signed.body),
    });
    assert.equal(wRes.status, 503);
    assert.equal(((await wRes.json()) as Record<string, unknown>).code, 'PERSISTENCE_REQUIRED');
  });
});
