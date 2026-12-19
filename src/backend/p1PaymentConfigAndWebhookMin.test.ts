/**
 * Phase 4 Regression Test Suite — P1-08 (Payment Configuration Consistency) & P1-09 (Webhook Secret Minimization).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Express } from 'express';
import {
  createApiApp,
  createWebhookOnlyApp,
  validateWebhookOnlyRuntimeConfig,
} from '../../server.ts';
import {
  buildPaymobRedirectHmacString,
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  getPublicPaymobConfigStatus,
  getWebhookPaymobConfigStatus,
  loadPaymobConfigFromEnv,
  loadWebhookPaymobConfigFromEnv,
  PaymobPaymentService,
  type PaymobRawTransactionObj,
} from './paymob.ts';
import { FirestorePaymobPersistenceAdapter } from './firestorePaymobAdapter.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';

const TEST_HMAC = 'P108_P109_SYNTHETIC_WEBHOOK_HMAC_SECRET_9999';
const FULL_API_ENV: Record<string, string> = {
  PAYMOB_SANDBOX_MODE: 'true',
  PAYMOB_SECRET_KEY: 'egy_sk_test_synthetic_p108_0000000000',
  PAYMOB_PUBLIC_KEY: 'egy_pk_test_synthetic_p108_0000000000',
  PAYMOB_HMAC_SECRET: TEST_HMAC,
  PAYMOB_CARD_INTEGRATION_ID: '5900404',
  PAYMOB_CARD_ENABLED: 'true',
  PAYMOB_WALLET_INTEGRATION_ID: '6104343',
  PAYMOB_WALLET_ENABLED: 'false',
  PAYMOB_BASE_URL: 'https://accept.paymob.com',
  APP_URL: 'https://app.sanayee.example',
};

const WEBHOOK_ONLY_MINIMAL_ENV: Record<string, string> = {
  PAYMOB_SANDBOX_MODE: 'true',
  PAYMOB_HMAC_SECRET: TEST_HMAC,
  PAYMOB_CARD_INTEGRATION_ID: '5900404',
  PAYMOB_CARD_ENABLED: 'true',
  PAYMOB_WALLET_INTEGRATION_ID: '6104343',
  PAYMOB_WALLET_ENABLED: 'false',
};

const FOUNDER_ACTOR = {
  uid: 'founder_uid_1',
  email: 'founder@sanayee.example',
  emailVerified: true,
};

function seedFounderDb(): IndexValidatingFirestoreEngine {
  const db = new IndexValidatingFirestoreEngine();
  db.seed('platform_ownership/founder', {
    ownerUid: FOUNDER_ACTOR.uid,
    ownerEmail: FOUNDER_ACTOR.email,
    status: 'ACTIVE',
    version: 1,
    createdAt: new Date('2026-12-13T00:00:00.000Z'),
    updatedAt: new Date('2026-12-13T00:00:00.000Z'),
  });
  db.seed(`admins/${FOUNDER_ACTOR.uid}`, {
    uid: FOUNDER_ACTOR.uid,
    email: FOUNDER_ACTOR.email,
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    grantedAt: new Date('2026-12-13T00:00:00.000Z'),
  });
  db.seed(`users/${FOUNDER_ACTOR.uid}`, {
    uid: FOUNDER_ACTOR.uid,
    displayName: 'Founder Admin',
    role: 'ADMIN',
    accountStatus: 'ACTIVE',
    createdAt: new Date('2026-12-13T00:00:00.000Z'),
    updatedAt: new Date('2026-12-13T00:00:00.000Z'),
  });
  return db;
}

function makeSignedWebhook(params: {
  paymobTxId: number;
  orderId: number;
  amountCents: number;
  specialReference: string;
  integrationId?: number;
  success?: boolean;
  isRefunded?: boolean;
  userId?: string;
}): { body: Record<string, unknown>; hmac: string } {
  const obj: PaymobRawTransactionObj = {
    id: params.paymobTxId,
    amount_cents: params.amountCents,
    created_at: '2026-12-14T15:00:00.000Z',
    currency: 'EGP',
    error_occured: params.success === false,
    has_parent_transaction: false,
    integration_id: params.integrationId ?? 5900404,
    is_3d_secure: true,
    is_auth: false,
    is_capture: true,
    is_refunded: Boolean(params.isRefunded),
    is_standalone_payment: true,
    is_voided: false,
    order: { id: params.orderId, merchant_order_id: params.specialReference },
    owner: 42,
    pending: false,
    source_data: { pan: '4242', sub_type: 'Visa', type: 'card' },
    success: params.success ?? true,
    payment_key_claims: {
      extra: {
        paymentId: params.specialReference,
        ...(params.userId ? { userId: params.userId } : {}),
      },
    },
  };
  return {
    body: { type: 'TRANSACTION', obj },
    hmac: computeHmacSha512Hex(buildPaymobWebhookHmacString(obj), TEST_HMAC),
  };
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

test('P1-08A: Single authoritative owner per field, deterministic precedence, and runtimeStatus parity', async () => {
  const db = seedFounderDb();
  const envRef = { ...FULL_API_ENV };
  const adminOps = new FirestoreAdminOperationsAdapter({ db, envSource: () => envRef });
  const paymobPersistence = new FirestorePaymobPersistenceAdapter({ db });

  // 1. Default minTopUpEgp is unified at 5 EGP when Firestore settings docs are absent
  const initialCfg = await adminOps.getPaymentConfig({ actor: FOUNDER_ACTOR });
  assert.equal(initialCfg.ok, true);
  assert.equal(initialCfg.data.config.minTopUpEgp, 5);
  assert.equal(initialCfg.data.config.maxTopUpEgp, 50_000);
  assert.equal(initialCfg.data.runtimeStatus.minTopUpEgp, 5);
  assert.equal(initialCfg.data.runtimeStatus.channels.card.active, true);
  assert.equal(initialCfg.data.runtimeStatus.channels.wallet.active, false);

  // 2. Updating payment config via Admin stores minTopUpEgp ONLY in platform_settings/global
  //    and operational gateway fields ONLY in platform_settings/payment_config (no shadow minTopUpEgp).
  const updated = await adminOps.updatePaymentConfig({
    actor: FOUNDER_ACTOR,
    patch: {
      cardEnabled: true,
      walletEnabled: true,
      minTopUpEgp: 35,
      maxTopUpEgp: 12_000,
    },
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.data.config.minTopUpEgp, 35);
  assert.equal(updated.data.config.walletEnabled, true);
  assert.equal(updated.data.runtimeStatus.minTopUpEgp, 35);
  assert.equal(updated.data.runtimeStatus.maxTopUpEgp, 12_000);
  assert.equal(updated.data.runtimeStatus.channels.wallet.active, true);

  const rawGlobal = db.readRaw('platform_settings/global');
  const rawPayCfg = db.readRaw('platform_settings/payment_config');
  assert.equal(rawGlobal?.minTopUpEgp, 35);
  assert.equal(rawPayCfg?.minTopUpEgp, undefined, 'payment_config must not keep a competing minTopUpEgp copy');
  assert.equal(rawPayCfg?.walletEnabled, true);
  assert.equal(rawPayCfg?.maxTopUpEgp, 12_000);

  // 3. Cross-doc invariant: updatePlatformSettings rejects minTopUpEgp > payment_config.maxTopUpEgp
  const invalidMin = await adminOps.updatePlatformSettings({
    actor: FOUNDER_ACTOR,
    minTopUpEgp: 15_000,
  });
  assert.equal(invalidMin.ok, false);
  assert.equal(invalidMin.httpStatus, 400);
  assert.equal(invalidMin.code, 'INVALID_PLATFORM_SETTING');

  // 4. Conflicting legacy payment_config.minTopUpEgp=10 cannot override platform_settings/global.minTopUpEgp=40
  await adminOps.updatePlatformSettings({ actor: FOUNDER_ACTOR, minTopUpEgp: 40 });
  db.seed('platform_settings/payment_config', {
    ...rawPayCfg,
    minTopUpEgp: 10,
  });
  const opLoaded = await paymobPersistence.loadOperationalPaymentConfig();
  assert.equal(opLoaded?.minTopUpEgp, 40);
  assert.equal(opLoaded?.maxTopUpEgp, 12_000);
  assert.equal(opLoaded?.walletEnabled, true);

  // 5. PaymobPaymentService & GET /api/payments/paymob/config enforce Firestore operational config
  let sentMethods: unknown = null;
  const service = new PaymobPaymentService({
    persistence: paymobPersistence,
    envSource: () => envRef,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentMethods = body.payment_methods;
      return new Response(
        JSON.stringify({ id: 'pi_p108_1', client_secret: 'egy_csk_test_p108_1', intention_order_id: 4455 }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });

  const apiApp = createApiApp(service);
  await withServer(apiApp, async (baseUrl) => {
    const cfgRes = await fetch(`${baseUrl}/api/payments/paymob/config`);
    assert.equal(cfgRes.status, 200);
    const cfgJson = (await cfgRes.json()) as {
      minTopUpEgp: number;
      maxTopUpEgp: number;
      channels: { card: { active: boolean }; wallet: { active: boolean } };
      activeMethodCount: number;
    };
    assert.equal(cfgJson.minTopUpEgp, 40);
    assert.equal(cfgJson.maxTopUpEgp, 12_000);
    assert.equal(cfgJson.channels.wallet.active, true);
    assert.equal(cfgJson.activeMethodCount, 2);
  });

  // Below authoritative min (30 < 40) -> rejected; above authoritative max (13000 > 12000) -> rejected
  const belowMin = await service.createTopUpIntention({ userId: 'cust_1', amountEgp: 30 });
  assert.equal(belowMin.ok, false);
  assert.equal(belowMin.code, 'INVALID_INPUT');

  const aboveMax = await service.createTopUpIntention({ userId: 'cust_1', amountEgp: 13_000 });
  assert.equal(aboveMax.ok, false);
  assert.equal(aboveMax.code, 'INVALID_INPUT');

  // Within [40, 12000] -> succeeds and includes both Card (5900404) & Wallet (6104343)
  const validInit = await service.createTopUpIntention({ userId: 'cust_1', amountEgp: 75 });
  assert.equal(validInit.ok, true);
  assert.deepEqual(sentMethods, [5900404, 6104343]);

  // 6. Enabling walletEnabled without PAYMOB_WALLET_INTEGRATION_ID in env keeps wallet inactive
  const noWalletIdStatus = getPublicPaymobConfigStatus(
    { ...FULL_API_ENV, PAYMOB_WALLET_INTEGRATION_ID: '' },
    { walletEnabled: true, cardEnabled: true, minTopUpEgp: 40, maxTopUpEgp: 12_000 }
  );
  assert.equal(noWalletIdStatus.channels.wallet.configured, false);
  assert.equal(noWalletIdStatus.channels.wallet.active, false);
});

test('P1-08B: Sandbox/Live mode boundary & post-config-change webhook/reversal compatibility', async () => {
  const db = seedFounderDb();
  const envState: Record<string, string> = { ...FULL_API_ENV, PAYMOB_WALLET_ENABLED: 'false' };
  const adminOps = new FirestoreAdminOperationsAdapter({ db, envSource: () => envState });
  const adapter = new FirestorePaymobPersistenceAdapter({ db });

  // Sandbox blocks live keys; Live mode allows live keys
  const sandboxLiveBlocked = loadPaymobConfigFromEnv({
    ...FULL_API_ENV,
    PAYMOB_SANDBOX_MODE: 'true',
    PAYMOB_SECRET_KEY: 'egy_sk_live_000000000000',
  });
  assert.equal(sandboxLiveBlocked.ok, false);
  if (!sandboxLiveBlocked.ok) {
    assert.equal(sandboxLiveBlocked.code, 'LIVE_KEY_BLOCKED_IN_SANDBOX_MODE');
  }

  const liveAllowed = loadPaymobConfigFromEnv({
    ...FULL_API_ENV,
    PAYMOB_SANDBOX_MODE: 'false',
    PAYMOB_SECRET_KEY: 'egy_sk_live_000000000000',
    PAYMOB_PUBLIC_KEY: 'egy_pk_live_000000000000',
  });
  assert.equal(liveAllowed.ok, true);
  if (liveAllowed.ok) {
    assert.equal(liveAllowed.data.sandboxMode, false);
  }

  // Enable wallet in Firestore (while webhook env still has PAYMOB_WALLET_ENABLED=false), create a 50 EGP intention
  await adminOps.updatePaymentConfig({
    actor: FOUNDER_ACTOR,
    patch: { walletEnabled: true, minTopUpEgp: 25, maxTopUpEgp: 5000 },
  });

  const apiSvc = new PaymobPaymentService({
    persistence: adapter,
    envSource: () => envState,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ id: 'pi_compat_1', client_secret: 'egy_csk_test_compat_1', intention_order_id: 9011 }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      ),
  });

  const init = await apiSvc.createTopUpIntention({ userId: 'cust_compat_1', amountEgp: 50 });
  assert.equal(init.ok, true);
  if (!init.ok) return;
  const paymentId = init.data.transaction.id;

  // Now Admin tightens minTopUpEgp=100, lowers maxTopUpEgp=200, and turns walletEnabled=false
  await adminOps.updatePaymentConfig({
    actor: FOUNDER_ACTOR,
    patch: { walletEnabled: false, minTopUpEgp: 100, maxTopUpEgp: 200 },
  });

  // In-flight PAID webhook on original 50 EGP Wallet (6104343) payment MUST still settle 50 EGP
  const paidEvt = makeSignedWebhook({
    paymobTxId: 880101,
    orderId: 9011,
    amountCents: 5000,
    specialReference: paymentId,
    integrationId: 6104343,
    userId: 'cust_compat_1',
  });
  const paidRes = await apiSvc.handleWebhook({ body: paidEvt.body, receivedHmac: paidEvt.hmac });
  assert.equal(paidRes.ok, true);
  if (paidRes.ok) {
    assert.equal(paidRes.data.credited, true);
    assert.equal(paidRes.data.amountEgp, 50);
  }
  assert.equal(db.readRaw('wallets/cust_compat_1')?.bookBalance, 50);

  // Cold webhook-only instance (no in-memory map, no secret/public keys) processing post-settlement REFUNDED
  // after wallet was disabled MUST succeed and reverse exact original 50 EGP
  const coldWebhookSvc = new PaymobPaymentService({
    persistence: adapter,
    envSource: () => WEBHOOK_ONLY_MINIMAL_ENV,
  });
  const refundEvt = makeSignedWebhook({
    paymobTxId: 880102,
    orderId: 9011,
    amountCents: 5000,
    specialReference: paymentId,
    integrationId: 6104343,
    success: true,
    isRefunded: true,
    userId: 'cust_compat_1',
  });
  const refundRes = await coldWebhookSvc.handleWebhook({
    body: refundEvt.body,
    receivedHmac: refundEvt.hmac,
  });
  assert.equal(refundRes.ok, true);
  if (refundRes.ok) {
    assert.equal(refundRes.data.status, 'REFUNDED');
    assert.equal(refundRes.data.reversed, true);
  }
  assert.equal(db.readRaw('wallets/cust_compat_1')?.bookBalance, 0);
});

test('P1-09 (Manifest & Env Minimization): deploy/cloudrun-webhook.yaml contains only HMAC secret and zero API keys', () => {
  const manifestPath = path.resolve(process.cwd(), 'deploy/cloudrun-webhook.yaml');
  const manifest = fs.readFileSync(manifestPath, 'utf8');
  assert.equal(manifest.includes('PAYMOB_SECRET_KEY'), false);
  assert.equal(manifest.includes('PAYMOB_PUBLIC_KEY'), false);
  assert.equal(manifest.includes('paymob-sandbox-secret-key'), false);
  assert.equal(manifest.includes('paymob-sandbox-public-key'), false);
  assert.equal(manifest.includes('PAYMOB_HMAC_SECRET'), true);
  assert.equal(manifest.includes('paymob-sandbox-hmac-secret'), true);
});

test('P1-09 (1 & 2): Webhook-only startup, /healthz, and /readyz succeed without PAYMOB_PUBLIC_KEY and PAYMOB_SECRET_KEY', async () => {
  // 1. Missing PAYMOB_PUBLIC_KEY only
  const withoutPublicKey = { ...FULL_API_ENV };
  delete withoutPublicKey.PAYMOB_PUBLIC_KEY;
  assert.equal(validateWebhookOnlyRuntimeConfig(withoutPublicKey).ok, true);

  // 2. Missing PAYMOB_SECRET_KEY only, AND missing both PAYMOB_SECRET_KEY + PAYMOB_PUBLIC_KEY
  const withoutSecretKey = { ...FULL_API_ENV };
  delete withoutSecretKey.PAYMOB_SECRET_KEY;
  assert.equal(validateWebhookOnlyRuntimeConfig(withoutSecretKey).ok, true);
  assert.equal(validateWebhookOnlyRuntimeConfig(WEBHOOK_ONLY_MINIMAL_ENV).ok, true);

  const db = new IndexValidatingFirestoreEngine();
  const adapter = new FirestorePaymobPersistenceAdapter({ db });
  const webhookSvc = new PaymobPaymentService({
    persistence: adapter,
    envSource: () => WEBHOOK_ONLY_MINIMAL_ENV,
  });
  const app = createWebhookOnlyApp(webhookSvc, {
    strictPersistence: true,
    persistenceMode: 'FIRESTORE',
  });

  await withServer(app, async (baseUrl) => {
    const hz = await fetch(`${baseUrl}/healthz`);
    assert.equal(hz.status, 200);
    const hzJson = (await hz.json()) as { ok: boolean; configured: boolean; mode: string };
    assert.equal(hzJson.ok, true);
    assert.equal(hzJson.configured, true);
    assert.equal(hzJson.mode, 'SANDBOX');

    const rz = await fetch(`${baseUrl}/readyz`);
    assert.equal(rz.status, 200);
    const rzJson = (await rz.json()) as { ok: boolean; ready: boolean };
    assert.equal(rzJson.ok, true);
    assert.equal(rzJson.ready, true);
  });
});

test('P1-09 (3): Missing or invalid PAYMOB_HMAC_SECRET fails safely on startup, /healthz, /readyz, and POST /webhook', async () => {
  const noHmacEnv = { ...WEBHOOK_ONLY_MINIMAL_ENV };
  delete noHmacEnv.PAYMOB_HMAC_SECRET;

  const startupNoHmac = validateWebhookOnlyRuntimeConfig(noHmacEnv);
  assert.equal(startupNoHmac.ok, false);
  if (!startupNoHmac.ok) {
    assert.equal(startupNoHmac.code, 'PAYMOB_NOT_CONFIGURED');
    assert.deepEqual(startupNoHmac.details?.missingVars, ['PAYMOB_HMAC_SECRET']);
  }

  const shortHmacStatus = getWebhookPaymobConfigStatus({
    ...WEBHOOK_ONLY_MINIMAL_ENV,
    PAYMOB_HMAC_SECRET: 'tiny',
  });
  assert.equal(shortHmacStatus.configured, false);
  assert.equal(shortHmacStatus.hmacSecretConfigured, false);

  const db = new IndexValidatingFirestoreEngine();
  const adapter = new FirestorePaymobPersistenceAdapter({ db });
  const brokenSvc = new PaymobPaymentService({
    persistence: adapter,
    envSource: () => noHmacEnv,
  });
  const app = createWebhookOnlyApp(brokenSvc, {
    strictPersistence: true,
    persistenceMode: 'FIRESTORE',
  });

  await withServer(app, async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}/healthz`)).status, 503);
    const rz = await fetch(`${baseUrl}/readyz`);
    assert.equal(rz.status, 503);
    assert.equal(((await rz.json()) as { code: string }).code, 'PAYMOB_NOT_CONFIGURED');

    const signed = makeSignedWebhook({
      paymobTxId: 771100,
      orderId: 881100,
      amountCents: 10000,
      specialReference: 'pay_no_hmac_1',
      userId: 'cust_hmac_missing',
    });
    const wRes = await fetch(`${baseUrl}/api/payments/paymob/webhook?hmac=${signed.hmac}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signed.body),
    });
    assert.equal(wRes.status, 503);
    assert.equal(((await wRes.json()) as { code: string }).code, 'PAYMOB_NOT_CONFIGURED');
  });
});

test('P1-09 (4, 5, 6): Webhook-only service accepts valid HMAC, rejects invalid HMAC, and preserves idempotent settlement', async () => {
  const db = new IndexValidatingFirestoreEngine();
  db.seed('payment_transactions/pay_min_1', {
    id: 'pay_min_1',
    userId: 'cust_min_1',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 150,
    amountCents: 15000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_min_1',
    paymobOrderId: '882200',
    idempotencyKey: 'idem_min_1',
    credited: false,
    createdAt: new Date('2026-12-14T10:00:00.000Z'),
    updatedAt: new Date('2026-12-14T10:00:00.000Z'),
  });

  const adapter = new FirestorePaymobPersistenceAdapter({ db });
  const webhookSvc = new PaymobPaymentService({
    persistence: adapter,
    envSource: () => WEBHOOK_ONLY_MINIMAL_ENV,
  });
  const app = createWebhookOnlyApp(webhookSvc, {
    strictPersistence: true,
    persistenceMode: 'FIRESTORE',
  });

  const signed = makeSignedWebhook({
    paymobTxId: 772200,
    orderId: 882200,
    amountCents: 15000,
    specialReference: 'pay_min_1',
    userId: 'cust_min_1',
  });

  await withServer(app, async (baseUrl) => {
    // 5. Invalid HMAC rejected with 401 and zero wallet credit
    const badRes = await fetch(`${baseUrl}/api/payments/paymob/webhook?hmac=${'a'.repeat(128)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signed.body),
    });
    assert.equal(badRes.status, 401);
    assert.equal(((await badRes.json()) as { code: string }).code, 'INVALID_WEBHOOK_SIGNATURE');
    assert.equal(db.readRaw('wallets/cust_min_1'), undefined);

    // 4. Valid HMAC accepted and credits 150 EGP once
    const goodRes = await fetch(`${baseUrl}/api/payments/paymob/webhook?hmac=${signed.hmac}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signed.body),
    });
    assert.equal(goodRes.status, 200);
    const goodJson = (await goodRes.json()) as { ok: boolean; credited: boolean; duplicate: boolean };
    assert.equal(goodJson.ok, true);
    assert.equal(goodJson.credited, true);
    assert.equal(goodJson.duplicate, false);
    assert.equal(db.readRaw('wallets/cust_min_1')?.bookBalance, 150);

    // 6. Duplicate webhook delivery remains idempotent (zero double credit)
    const dupRes = await fetch(`${baseUrl}/api/payments/paymob/webhook?hmac=${signed.hmac}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signed.body),
    });
    assert.equal(dupRes.status, 200);
    const dupJson = (await dupRes.json()) as { ok: boolean; credited: boolean; duplicate: boolean };
    assert.equal(dupJson.ok, true);
    assert.equal(dupJson.credited, false);
    assert.equal(dupJson.duplicate, true);
    assert.equal(db.readRaw('wallets/cust_min_1')?.bookBalance, 150);
    assert.equal(db.countCollection('wallets/cust_min_1/ledgers'), 1);
  });

  // Redirect callback verification also succeeds without PAYMOB_SECRET_KEY / PAYMOB_PUBLIC_KEY
  const redirectQuery: Record<string, string> = {
    amount_cents: '15000',
    created_at: '2026-12-14T15:00:00.000Z',
    currency: 'EGP',
    error_occured: 'false',
    has_parent_transaction: 'false',
    id: '772200',
    integration_id: '5900404',
    is_3d_secure: 'true',
    is_auth: 'false',
    is_capture: 'true',
    is_refunded: 'false',
    is_standalone_payment: 'true',
    is_voided: 'false',
    order: '882200',
    owner: '42',
    pending: 'false',
    'source_data.pan': '4242',
    'source_data.sub_type': 'Visa',
    'source_data.type': 'card',
    success: 'true',
    merchant_order_id: 'pay_min_1',
  };
  redirectQuery.hmac = computeHmacSha512Hex(buildPaymobRedirectHmacString(redirectQuery), TEST_HMAC);
  const cbVerified = webhookSvc.verifyRedirectCallback(redirectQuery);
  assert.equal(cbVerified.hmacValid, true);
  assert.equal(cbVerified.status, 'PAID');
});

test('P1-09 (7): Full API payment-intention endpoint still requires and uses PAYMOB_SECRET_KEY + PAYMOB_PUBLIC_KEY + PAYMOB_HMAC_SECRET', async () => {
  // Missing PAYMOB_SECRET_KEY or PAYMOB_PUBLIC_KEY -> loadPaymobConfigFromEnv & intention creation fail closed (503)
  const missingSecretSvc = new PaymobPaymentService({
    envSource: () => WEBHOOK_ONLY_MINIMAL_ENV,
  });
  const blockedRes = await missingSecretSvc.createTopUpIntention({ userId: 'cust_api_1', amountEgp: 100 });
  assert.equal(blockedRes.ok, false);
  if (!blockedRes.ok) {
    assert.equal(blockedRes.code, 'PAYMOB_NOT_CONFIGURED');
    assert.equal(blockedRes.httpStatus, 503);
    assert.deepEqual(blockedRes.details?.missingVars, ['PAYMOB_SECRET_KEY', 'PAYMOB_PUBLIC_KEY']);
  }

  // With full API credentials -> Intention API receives Token <secretKey> and builds URL with <publicKey>
  let capturedAuth = '';
  const apiSvc = new PaymobPaymentService({
    envSource: () => FULL_API_ENV,
    fetchImpl: async (_url, init) => {
      capturedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
      return new Response(
        JSON.stringify({ id: 'pi_full_1', client_secret: 'egy_csk_test_full_1', intention_order_id: 3344 }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });
  const apiApp = createApiApp(apiSvc);
  await withServer(apiApp, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/payments/paymob/intention`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'cust_api_1', amountEgp: 100 }),
    });
    assert.equal(res.status, 201);
    const json = (await res.json()) as { ok: boolean; checkoutUrl: string };
    assert.equal(json.ok, true);
    assert.equal(capturedAuth, `Token ${FULL_API_ENV.PAYMOB_SECRET_KEY}`);
    assert.equal(json.checkoutUrl.includes(`publicKey=${FULL_API_ENV.PAYMOB_PUBLIC_KEY}`), true);
  });

  // Also ensure loadWebhookPaymobConfigFromEnv does NOT expose or require secretKey/publicKey
  const webhookCfg = loadWebhookPaymobConfigFromEnv(WEBHOOK_ONLY_MINIMAL_ENV);
  assert.equal(webhookCfg.ok, true);
  if (webhookCfg.ok) {
    assert.equal('secretKey' in webhookCfg.data, false);
    assert.equal('publicKey' in webhookCfg.data, false);
  }
});
