import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import {
  buildPaymobRedirectHmacString,
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  getPublicPaymobConfigStatus,
  loadPaymobConfigFromEnv,
  PaymobPaymentService,
  verifyPaymobRedirectCallbackSignature,
  verifyPaymobWebhookSignature,
  type PaymobRawTransactionObj,
} from './paymob.ts';
import { createApiApp, createWebhookOnlyApp } from '../../server.ts';

// Strictly synthetic unit-test fixtures (NEVER real credentials)
const SYNTHETIC_ENV: Record<string, string> = {
  PAYMOB_SECRET_KEY: 'egy_sk_test_synthetic_unit_fixture_0000000000000000',
  PAYMOB_PUBLIC_KEY: 'egy_pk_test_synthetic_unit_fixture_0000000000000000',
  PAYMOB_HMAC_SECRET: 'SYNTHETIC_UNIT_TEST_HMAC_SECRET_HEX_1234567890',
  PAYMOB_INTEGRATION_ID: '6104343',
  PAYMOB_SANDBOX_MODE: 'true',
  PAYMOB_BASE_URL: 'https://accept.paymob.com',
  APP_URL: 'https://sandbox.sanayee.example',
};

function makeWebhookObj(overrides: Partial<PaymobRawTransactionObj> = {}): PaymobRawTransactionObj {
  return {
    id: 9012345,
    amount_cents: 15000,
    created_at: '2026-12-12T10:00:00.000Z',
    currency: 'EGP',
    error_occured: false,
    has_parent_transaction: false,
    integration_id: 6104343,
    is_3d_secure: true,
    is_auth: false,
    is_capture: true,
    is_refunded: false,
    is_standalone_payment: true,
    is_voided: false,
    order: { id: 778899, merchant_order_id: 'pay_test_ref_1' },
    owner: 424242,
    pending: false,
    source_data: { pan: '2346', sub_type: 'MasterCard', type: 'card' },
    success: true,
    payment_key_claims: {
      extra: {
        paymentId: 'pay_test_ref_1',
        userId: 'cust_nour',
      },
    },
    ...overrides,
  };
}

test('Paymob config reports missing vars safely without ever leaking secret values', () => {
  const emptyStatus = getPublicPaymobConfigStatus({});
  assert.equal(emptyStatus.configured, false);
  assert.equal(emptyStatus.sandboxMode, true);
  assert.deepEqual(emptyStatus.missingVars, [
    'PAYMOB_SECRET_KEY',
    'PAYMOB_PUBLIC_KEY',
    'PAYMOB_HMAC_SECRET',
    'PAYMOB_INTEGRATION_ID',
  ]);

  const fullStatus = getPublicPaymobConfigStatus(SYNTHETIC_ENV);
  assert.equal(fullStatus.configured, true);
  assert.equal(fullStatus.sandboxMode, true);
  assert.equal(fullStatus.mode, 'SANDBOX');
  const serialized = JSON.stringify(fullStatus);
  assert.equal(serialized.includes(SYNTHETIC_ENV.PAYMOB_SECRET_KEY), false);
  assert.equal(serialized.includes(SYNTHETIC_ENV.PAYMOB_HMAC_SECRET), false);
  assert.equal(serialized.includes(SYNTHETIC_ENV.PAYMOB_PUBLIC_KEY), false);
});

test('Sandbox safety guard blocks live Paymob keys and SSRF base URLs', () => {
  const liveBlocked = loadPaymobConfigFromEnv({
    ...SYNTHETIC_ENV,
    PAYMOB_SECRET_KEY: 'egy_sk_live_should_never_be_allowed_in_sandbox',
  });
  assert.equal(liveBlocked.ok, false);
  if (!liveBlocked.ok) {
    assert.equal(liveBlocked.code, 'LIVE_KEY_BLOCKED_IN_SANDBOX_MODE');
  }

  const ssrfBlocked = loadPaymobConfigFromEnv({
    ...SYNTHETIC_ENV,
    PAYMOB_BASE_URL: 'https://attacker.example.com',
  });
  assert.equal(ssrfBlocked.ok, false);
  if (!ssrfBlocked.ok) {
    assert.equal(ssrfBlocked.code, 'INVALID_BASE_URL');
  }
});

test('Multi-method integration configuration keeps wallet configured-inactive until eligible and supports multiple active IDs', () => {
  // Wallet configured (6104343) + Card active (5900404), PAYMOB_WALLET_ENABLED=false
  const cardOnlyEnv = {
    ...SYNTHETIC_ENV,
    PAYMOB_CARD_INTEGRATION_ID: '5900404',
    PAYMOB_WALLET_INTEGRATION_ID: '6104343',
    PAYMOB_WALLET_ENABLED: 'false',
    PAYMOB_INTEGRATION_ID: '6104343',
  };
  const cfg1 = loadPaymobConfigFromEnv(cardOnlyEnv);
  assert.equal(cfg1.ok, true);
  if (cfg1.ok) {
    assert.deepEqual(cfg1.data.activeIntegrationIds, [5900404]);
    assert.equal(cfg1.data.channels.some((c) => c.kind === 'WALLET' && c.id === 6104343 && !c.active), true);
  }
  const pub1 = getPublicPaymobConfigStatus(cardOnlyEnv);
  assert.equal(pub1.channels.card.configured, true);
  assert.equal(pub1.channels.card.active, true);
  assert.equal(pub1.channels.wallet.configured, true);
  assert.equal(pub1.channels.wallet.active, false);
  assert.equal(pub1.activeMethodCount, 1);

  // Once Paymob confirms eligibility and PAYMOB_WALLET_ENABLED=true, both IDs are sent in payment_methods
  const bothEnv = { ...cardOnlyEnv, PAYMOB_WALLET_ENABLED: 'true' };
  const cfg2 = loadPaymobConfigFromEnv(bothEnv);
  assert.equal(cfg2.ok, true);
  if (cfg2.ok) {
    assert.deepEqual(cfg2.data.activeIntegrationIds, [5900404, 6104343]);
  }
});

test('Official Paymob Intention API request formatting, Unified Checkout URL, and idempotent webhook lifecycle', async () => {
  let capturedUrl = '';
  let capturedAuth = '';
  let capturedBody: Record<string, unknown> = {};

  const mockFetch = (async (input: string | URL, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        id: 'pi_sandbox_001',
        client_secret: 'egy_csk_test_mock_client_secret_xyz',
        intention_order_id: 778899,
      }),
      { status: 201, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const service = new PaymobPaymentService({
    fetchImpl: mockFetch,
    envSource: () => SYNTHETIC_ENV,
  });

  // 1. Create Intention
  const initRes = await service.createTopUpIntention({
    userId: 'cust_nour',
    amountEgp: 150,
    billing: {
      firstName: 'Nour',
      lastName: 'ElDin',
      email: 'nour@sanayee.eg',
      phoneNumber: '01012345678',
    },
  });

  assert.equal(initRes.ok, true);
  if (!initRes.ok) return;

  assert.equal(capturedUrl, 'https://accept.paymob.com/v1/intention/');
  assert.equal(capturedAuth, `Token ${SYNTHETIC_ENV.PAYMOB_SECRET_KEY}`);
  assert.equal(capturedBody.amount, 15000);
  assert.equal(capturedBody.currency, 'EGP');
  assert.deepEqual(capturedBody.payment_methods, [6104343]);
  assert.equal(capturedBody.special_reference, initRes.data.transaction.specialReference);
  assert.equal(
    capturedBody.notification_url,
    'https://sandbox.sanayee.example/api/payments/paymob/webhook'
  );
  assert.equal(
    capturedBody.redirection_url,
    'https://sandbox.sanayee.example/api/payments/paymob/callback'
  );
  assert.ok(
    initRes.data.checkoutUrl.startsWith(
      'https://accept.paymob.com/unifiedcheckout/?publicKey=egy_pk_test_synthetic_unit_fixture_0000000000000000&clientSecret=egy_csk_test_mock_client_secret_xyz'
    )
  );
  assert.equal(initRes.data.transaction.status, 'PENDING');
  assert.equal(initRes.data.transaction.credited, false);

  const paymentId = initRes.data.transaction.id;

  // 2. Tampered webhook signature MUST be rejected with 401
  const obj = makeWebhookObj({
    order: { id: 778899, merchant_order_id: paymentId },
    payment_key_claims: { extra: { paymentId, userId: 'cust_nour' } },
  });
  const validHmac = computeHmacSha512Hex(
    buildPaymobWebhookHmacString(obj),
    SYNTHETIC_ENV.PAYMOB_HMAC_SECRET
  );
  assert.equal(verifyPaymobWebhookSignature(obj, validHmac, SYNTHETIC_ENV.PAYMOB_HMAC_SECRET), true);

  const tamperedRes = await service.handleWebhook({
    body: { type: 'TRANSACTION', obj: { ...obj, amount_cents: 999900 } },
    receivedHmac: validHmac,
  });
  assert.equal(tamperedRes.ok, false);
  if (!tamperedRes.ok) {
    assert.equal(tamperedRes.code, 'INVALID_WEBHOOK_SIGNATURE');
    assert.equal(tamperedRes.httpStatus, 401);
  }
  assert.equal(service.listUserCredits('cust_nour').length, 0);

  // 3. Amount mismatch even with valid HMAC MUST be rejected
  const mismatchObj = makeWebhookObj({
    amount_cents: 20000, // differs from 15000 intention
    order: { id: 778899, merchant_order_id: paymentId },
    payment_key_claims: { extra: { paymentId, userId: 'cust_nour' } },
  });
  const mismatchHmac = computeHmacSha512Hex(
    buildPaymobWebhookHmacString(mismatchObj),
    SYNTHETIC_ENV.PAYMOB_HMAC_SECRET
  );
  const mismatchRes = await service.handleWebhook({
    body: { type: 'TRANSACTION', obj: mismatchObj },
    receivedHmac: mismatchHmac,
  });
  assert.equal(mismatchRes.ok, false);
  if (!mismatchRes.ok) {
    assert.equal(mismatchRes.code, 'AMOUNT_MISMATCH');
  }

  // 4. Valid PAID webhook credits wallet exactly once
  const firstPaid = await service.handleWebhook({
    body: { type: 'TRANSACTION', obj },
    receivedHmac: validHmac,
  });
  assert.equal(firstPaid.ok, true);
  if (firstPaid.ok) {
    assert.equal(firstPaid.data.status, 'PAID');
    assert.equal(firstPaid.data.credited, true);
    assert.equal(firstPaid.data.duplicate, false);
    assert.equal(firstPaid.data.amountEgp, 150);
  }
  assert.equal(service.listUserCredits('cust_nour').length, 1);

  // 5. Duplicate webhook replay is idempotent (0 extra credits)
  const replayPaid = await service.handleWebhook({
    body: { type: 'TRANSACTION', obj },
    receivedHmac: validHmac,
  });
  assert.equal(replayPaid.ok, true);
  if (replayPaid.ok) {
    assert.equal(replayPaid.data.status, 'PAID');
    assert.equal(replayPaid.data.credited, false);
    assert.equal(replayPaid.data.duplicate, true);
  }
  assert.equal(service.listUserCredits('cust_nour').length, 1);

  // 6. Refund webhook transitions PAID -> REFUNDED safely without double crediting
  const refundObj = makeWebhookObj({
    id: 9012346,
    is_refunded: true,
    order: { id: 778899, merchant_order_id: paymentId },
    payment_key_claims: { extra: { paymentId, userId: 'cust_nour' } },
  });
  const refundHmac = computeHmacSha512Hex(
    buildPaymobWebhookHmacString(refundObj),
    SYNTHETIC_ENV.PAYMOB_HMAC_SECRET
  );
  const refundRes = await service.handleWebhook({
    body: { type: 'TRANSACTION', obj: refundObj },
    receivedHmac: refundHmac,
  });
  assert.equal(refundRes.ok, true);
  if (refundRes.ok) {
    assert.equal(refundRes.data.status, 'REFUNDED');
    assert.equal(refundRes.data.credited, false);
  }
  assert.equal(service.getTransaction(paymentId)?.status, 'REFUNDED');
});

test('GET redirect callback verifies flat-query HMAC-SHA512 and NEVER credits wallets directly', () => {
  const service = new PaymobPaymentService({ envSource: () => SYNTHETIC_ENV });
  const query: Record<string, string> = {
    amount_cents: '10000',
    created_at: '2026-12-12T10:05:00.000Z',
    currency: 'EGP',
    error_occured: 'false',
    has_parent_transaction: 'false',
    id: '9055551',
    integration_id: '6104343',
    is_3d_secure: 'true',
    is_auth: 'false',
    is_capture: 'true',
    is_refunded: 'false',
    is_standalone_payment: 'true',
    is_voided: 'false',
    order: '779900',
    owner: '424242',
    pending: 'false',
    'source_data.pan': '2346',
    'source_data.sub_type': 'MasterCard',
    'source_data.type': 'card',
    success: 'true',
    merchant_order_id: 'pay_redirect_only_1',
  };
  const validHmac = computeHmacSha512Hex(
    buildPaymobRedirectHmacString(query),
    SYNTHETIC_ENV.PAYMOB_HMAC_SECRET
  );
  query.hmac = validHmac;

  assert.equal(
    verifyPaymobRedirectCallbackSignature(query, SYNTHETIC_ENV.PAYMOB_HMAC_SECRET),
    true
  );
  const result = service.verifyRedirectCallback(query);
  assert.equal(result.hmacValid, true);
  assert.equal(result.status, 'PAID');
  assert.equal(result.paymentId, 'pay_redirect_only_1');
  // Redirect callback must NOT create wallet credits
  assert.equal(service.listUserCredits('cust_nour').length, 0);

  // Tampered query fails HMAC
  const bad = service.verifyRedirectCallback({ ...query, amount_cents: '999900' });
  assert.equal(bad.hmacValid, false);
  assert.equal(bad.status, 'INVALID');
});

test('Express Paymob routes handle config, intention, webhook, status, and redirect callback end-to-end', async () => {
  const mockFetch = (async () =>
    new Response(
      JSON.stringify({
        id: 'pi_http_001',
        client_secret: 'egy_csk_test_http_secret_abc',
        intention_order_id: 551122,
      }),
      { status: 201, headers: { 'Content-Type': 'application/json' } }
    )) as typeof fetch;

  const service = new PaymobPaymentService({
    fetchImpl: mockFetch,
    envSource: () => SYNTHETIC_ENV,
  });
  const app = createApiApp(service);
  const server = app.listen(0, '127.0.0.1');

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', () => resolve());
      server.once('error', (err) => reject(err));
    });
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    // GET /config
    const cfgRes = await fetch(`${base}/api/payments/paymob/config`);
    assert.equal(cfgRes.status, 200);
    const cfg = (await cfgRes.json()) as { configured: boolean; sandboxMode: boolean };
    assert.equal(cfg.configured, true);
    assert.equal(cfg.sandboxMode, true);

    // POST /intention
    const initRes = await fetch(`${base}/api/payments/paymob/intention`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: 'cust_nour',
        amountEgp: 75,
        billing: { firstName: 'Nour', lastName: 'Ali', email: 'nour@sanayee.eg' },
      }),
    });
    assert.equal(initRes.status, 201);
    const initBody = (await initRes.json()) as {
      ok: boolean;
      paymentId: string;
      checkoutUrl: string;
    };
    assert.equal(initBody.ok, true);
    assert.ok(initBody.checkoutUrl.includes('accept.paymob.com/unifiedcheckout/'));

    // POST /webhook with invalid HMAC -> 401
    const txObj = makeWebhookObj({
      id: 9988771,
      amount_cents: 7500,
      order: { id: 551122, merchant_order_id: initBody.paymentId },
      payment_key_claims: { extra: { paymentId: initBody.paymentId, userId: 'cust_nour' } },
    });
    const badWh = await fetch(`${base}/api/payments/paymob/webhook?hmac=${'0'.repeat(128)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'TRANSACTION', obj: txObj }),
    });
    assert.equal(badWh.status, 401);

    // POST /webhook with valid HMAC -> 200 + credited
    const hmac = computeHmacSha512Hex(
      buildPaymobWebhookHmacString(txObj),
      SYNTHETIC_ENV.PAYMOB_HMAC_SECRET
    );
    const okWh = await fetch(`${base}/api/payments/paymob/webhook?hmac=${hmac}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'TRANSACTION', obj: txObj }),
    });
    assert.equal(okWh.status, 200);
    const whBody = (await okWh.json()) as { credited: boolean; status: string; duplicate: boolean };
    assert.equal(whBody.status, 'PAID');
    assert.equal(whBody.credited, true);
    assert.equal(whBody.duplicate, false);

    // GET /status/:paymentId -> PAID + credited
    const stRes = await fetch(`${base}/api/payments/paymob/status/${initBody.paymentId}`);
    assert.equal(stRes.status, 200);
    const stBody = (await stRes.json()) as {
      transaction: { status: string; credited: boolean };
      credit: { amountEgp: number } | null;
    };
    assert.equal(stBody.transaction.status, 'PAID');
    assert.equal(stBody.transaction.credited, true);
    assert.equal(stBody.credit?.amountEgp, 75);

    // GET /callback -> 302 redirect back to SPA
    const cbRes = await fetch(`${base}/api/payments/paymob/callback?success=true&hmac=invalid`, {
      redirect: 'manual',
    });
    assert.equal(cbRes.status, 302);
    const loc = cbRes.headers.get('location') ?? '';
    assert.ok(loc.startsWith('/?payment_provider=paymob'));
    assert.ok(loc.includes('hmac_valid=false'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('PAYMOB_WEBHOOK_URL enforces HTTPS and createWebhookOnlyApp exposes ONLY /healthz and POST /api/payments/paymob/webhook', async () => {
  const withCustomWebhook = getPublicPaymobConfigStatus({
    ...SYNTHETIC_ENV,
    PAYMOB_WEBHOOK_URL: 'https://hooks.staging.sanayee.eg/api/payments/paymob/webhook',
  });
  assert.equal(
    withCustomWebhook.webhookUrl,
    'https://hooks.staging.sanayee.eg/api/payments/paymob/webhook'
  );

  // Non-HTTPS or loopback webhook URLs are safely ignored and fall back to APP_URL
  const withInsecureWebhook = getPublicPaymobConfigStatus({
    ...SYNTHETIC_ENV,
    PAYMOB_WEBHOOK_URL: 'http://127.0.0.1:3000/api/payments/paymob/webhook',
  });
  assert.equal(
    withInsecureWebhook.webhookUrl,
    'https://sandbox.sanayee.example/api/payments/paymob/webhook'
  );

  const service = new PaymobPaymentService({ envSource: () => SYNTHETIC_ENV });
  const app = createWebhookOnlyApp(service);
  const server = app.listen(0, '127.0.0.1');

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', () => resolve());
      server.once('error', (err) => reject(err));
    });
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // Health check allowed
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);

    // Non-webhook routes MUST return 404 (strict surface isolation)
    for (const blockedPath of [
      '/',
      '/api/health',
      '/api/payments/paymob/config',
      '/api/payments/paymob/user/cust_nour',
      '/api/payments/paymob/status/pay_123',
    ]) {
      const r = await fetch(`${base}${blockedPath}`);
      assert.equal(r.status, 404, `Expected 404 for ${blockedPath}`);
    }
    const blockedIntention = await fetch(`${base}/api/payments/paymob/intention`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'cust_nour', amountEgp: 50 }),
    });
    assert.equal(blockedIntention.status, 404);

    // Webhook route enforces mandatory HMAC-SHA512 -> 401 on invalid signature
    const badWh = await fetch(`${base}/api/payments/paymob/webhook?hmac=${'0'.repeat(128)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'TRANSACTION', obj: makeWebhookObj() }),
    });
    assert.equal(badWh.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

