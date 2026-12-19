import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApiApp, createWebhookOnlyApp } from '../../server.ts';
import {
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  PaymobPaymentService,
  type PaymobRawTransactionObj,
} from './paymob.ts';
import { FirestorePaymobPersistenceAdapter } from './firestorePaymobAdapter.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { runWithContentionRetry } from '../lib/shardedCounters.ts';
import { topUpWallet } from '../domain/engine.ts';
import { createInitialMarketplaceState } from '../domain/seed.ts';

const TEST_ENV: Record<string, string> = {
  PAYMOB_SANDBOX_MODE: 'true',
  PAYMOB_BASE_URL: 'https://accept.paymob.com',
  PAYMOB_SECRET_KEY: 'egy_sk_test_hardening_secret_key',
  PAYMOB_PUBLIC_KEY: 'egy_pk_test_hardening_public_key',
  PAYMOB_HMAC_SECRET: 'hardening_hmac_secret_value_1234567890',
  PAYMOB_CARD_INTEGRATION_ID: '5900404',
  PAYMOB_CARD_ENABLED: 'true',
  PAYMOB_WALLET_INTEGRATION_ID: '6104343',
  PAYMOB_WALLET_ENABLED: 'false',
  APP_URL: 'https://sanayee.example.test',
  PAYMOB_WEBHOOK_URL: 'https://webhook.sanayee.example.test/api/payments/paymob/webhook',
};

function makeSignedWebhook(
  overrides: Partial<PaymobRawTransactionObj>
): { body: { type: string; obj: PaymobRawTransactionObj }; hmac: string } {
  const obj: PaymobRawTransactionObj = {
    id: 599000101,
    amount_cents: 10000,
    created_at: '2026-12-13T12:00:00.000Z',
    currency: 'EGP',
    error_occured: false,
    has_parent_transaction: false,
    integration_id: 5900404,
    is_3d_secure: true,
    is_auth: false,
    is_capture: false,
    is_refunded: false,
    is_standalone_payment: true,
    is_voided: false,
    order: { id: 679000101, merchant_order_id: 'pay_hardening_1' },
    owner: 12345,
    pending: false,
    source_data: { pan: '2346', sub_type: 'MasterCard', type: 'card' },
    success: true,
    payment_key_claims: { extra: { paymentId: 'pay_hardening_1', userId: 'uid_user_a' } },
    ...overrides,
  };
  const hmac = computeHmacSha512Hex(
    buildPaymobWebhookHmacString(obj),
    TEST_ENV.PAYMOB_HMAC_SECRET
  );
  return { body: { type: 'TRANSACTION', obj }, hmac };
}

test('1. Dockerfile.webhook copies every transitive module required by server.ts in WEBHOOK_ONLY_MODE', () => {
  const dockerfile = fs.readFileSync(path.resolve(process.cwd(), 'Dockerfile.webhook'), 'utf8');
  const copiedFiles = new Set<string>();
  for (const line of dockerfile.split(/\r?\n/)) {
    const match = line.match(/^COPY\s+(\S+)\s+/);
    if (match) copiedFiles.add(match[1]);
  }

  // Must include server.ts, config, paymob, firestorePaymobAdapter, AND shardedCounters
  for (const required of [
    'package.json',
    'server.ts',
    'firebase-applet-config.json',
    'src/backend/paymob.ts',
    'src/backend/firestorePaymobAdapter.ts',
    'src/lib/shardedCounters.ts',
  ]) {
    assert.ok(copiedFiles.has(required), `Dockerfile.webhook missing COPY for ${required}`);
  }

  // Must NOT downgrade firebase-admin@^13.0.0
  assert.equal(dockerfile.includes('firebase-admin@^13.0.0'), false);

  // Verify every static relative import in server.ts, paymob.ts, firestorePaymobAdapter.ts, shardedCounters.ts is covered
  const checkFiles = [
    'server.ts',
    'src/backend/paymob.ts',
    'src/backend/firestorePaymobAdapter.ts',
    'src/lib/shardedCounters.ts',
  ];
  for (const relFile of checkFiles) {
    const content = fs.readFileSync(path.resolve(process.cwd(), relFile), 'utf8');
    const importRegex = /^import\s+[\s\S]*?from\s+['"](\.[^'"]+)['"]/gm;
    let m: RegExpExecArray | null;
    while ((m = importRegex.exec(content)) !== null) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relFile), m[1]));
      assert.ok(
        copiedFiles.has(resolved),
        `Static import '${resolved}' (imported by ${relFile}) is NOT copied in Dockerfile.webhook`
      );
    }
  }
});

test('2. NaN wallet balance invariant guard blocks corrupted non-finite balances from committing', async () => {
  const db = new IndexValidatingFirestoreEngine();
  db.seed('wallets/uid_corrupt', {
    ownerId: 'uid_corrupt',
    currency: 'EGP',
    bookBalance: 'not_a_number',
    reservedBalance: 0,
    availableBalance: 'not_a_number',
    updatedAt: new Date(),
  });
  const adapter = new FirestorePaymobPersistenceAdapter({ db });

  await assert.rejects(() => adapter.getWalletSummary('uid_corrupt'), /Corrupted non-finite/);

  await assert.rejects(
    () =>
      adapter.saveWalletCredit({
        id: 'led_paymob_nan1',
        userId: 'uid_corrupt',
        paymentId: 'pay_nan1',
        paymobTransactionId: 'nan1',
        idempotencyKey: 'paymob_tx_nan1',
        amountEgp: 100,
        currency: 'EGP',
        noteAr: 'شحن',
        noteEn: 'Top-up',
        createdAt: new Date().toISOString(),
      }),
    /Wallet balance invariant violation/
  );

  db.seed('payment_transactions/pay_nan2', {
    id: 'pay_nan2',
    userId: 'uid_corrupt',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 100,
    amountCents: 10000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_nan2',
    paymobOrderId: 'ord_nan2',
    idempotencyKey: 'paymob_init_pay_nan2',
    credited: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const settle = await adapter.settleWebhookTransactionAtomic({
    paymentId: 'pay_nan2',
    specialReference: 'pay_nan2',
    mode: 'SANDBOX',
    amountEgp: 100,
    amountCents: 10000,
    nextStatus: 'PAID',
    paymobTransactionId: 'nan2',
    paymobOrderId: 'ord_nan2',
    idempotencyKey: 'paymob_tx_nan2',
    nowIso: new Date().toISOString(),
  });
  assert.equal(settle.ok, false);
  if (!settle.ok) {
    assert.equal(settle.code, 'INVALID_STATE');
    assert.equal(settle.httpStatus, 500);
  }
  // Ensure no ledger entry was written
  assert.equal(db.readRaw('wallets/uid_corrupt/ledgers/led_paymob_nan2'), undefined);
});

test('3. saveTransaction non-clobber guard refuses to overwrite PAID settlement back to PENDING', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const adapter = new FirestorePaymobPersistenceAdapter({ db });

  db.seed('payment_transactions/pay_race_nonclobber', {
    id: 'pay_race_nonclobber',
    userId: 'uid_user_a',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 150,
    amountCents: 15000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_race_nonclobber',
    paymobOrderId: 'ord_nonclobber_1',
    idempotencyKey: 'paymob_init_pay_race_nonclobber',
    credited: false,
    createdAt: new Date('2026-12-13T11:59:59.000Z'),
    updatedAt: new Date('2026-12-13T11:59:59.000Z'),
  });

  // Fast webhook commits PAID first
  const settle = await adapter.settleWebhookTransactionAtomic({
    paymentId: 'pay_race_nonclobber',
    specialReference: 'pay_race_nonclobber',
    mode: 'SANDBOX',
    amountEgp: 150,
    amountCents: 15000,
    nextStatus: 'PAID',
    paymobTransactionId: '599111222',
    paymobOrderId: 'ord_nonclobber_1',
    idempotencyKey: 'paymob_tx_599111222',
    nowIso: '2026-12-13T12:00:00.000Z',
  });
  assert.equal(settle.ok, true);

  // Slower intention writer now tries to persist initial PENDING state
  await adapter.saveTransaction({
    id: 'pay_race_nonclobber',
    userId: 'uid_user_a',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 150,
    amountCents: 15000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_race_nonclobber',
    idempotencyKey: 'paymob_init_pay_race_nonclobber',
    credited: false,
    createdAt: '2026-12-13T11:59:59.000Z',
    updatedAt: '2026-12-13T11:59:59.000Z',
  });

  const stored = await adapter.loadTransaction('pay_race_nonclobber');
  assert.ok(stored);
  assert.equal(stored.status, 'PAID');
  assert.equal(stored.credited, true);
  assert.equal(stored.paymobTransactionId, '599111222');
});

test('4. Post-settlement REFUNDED/VOIDED webhook preserves wallet invariants and writes immutable audit_logs', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const adapter = new FirestorePaymobPersistenceAdapter({ db });

  db.seed('payment_transactions/pay_rev_1', {
    id: 'pay_rev_1',
    userId: 'uid_user_a',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 200,
    amountCents: 20000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_rev_1',
    paymobOrderId: 'ord_rev_1',
    idempotencyKey: 'paymob_init_pay_rev_1',
    credited: false,
    createdAt: new Date('2026-12-13T11:59:00.000Z'),
    updatedAt: new Date('2026-12-13T11:59:00.000Z'),
  });

  const paid = await adapter.settleWebhookTransactionAtomic({
    paymentId: 'pay_rev_1',
    specialReference: 'pay_rev_1',
    mode: 'SANDBOX',
    amountEgp: 200,
    amountCents: 20000,
    nextStatus: 'PAID',
    paymobTransactionId: '599333444',
    paymobOrderId: 'ord_rev_1',
    idempotencyKey: 'paymob_tx_599333444',
    nowIso: '2026-12-13T12:00:00.000Z',
  });
  assert.equal(paid.ok, true);

  const refund = await adapter.settleWebhookTransactionAtomic({
    paymentId: 'pay_rev_1',
    specialReference: 'pay_rev_1',
    mode: 'SANDBOX',
    amountEgp: 200,
    amountCents: 20000,
    nextStatus: 'REFUNDED',
    paymobTransactionId: '599333445',
    paymobOrderId: 'ord_rev_1',
    idempotencyKey: 'paymob_tx_599333445',
    nowIso: '2026-12-13T12:05:00.000Z',
  });
  assert.equal(refund.ok, true);

  const auditDoc = db.readRaw('audit_logs/aud_payrev_pay_rev_1_599333445');
  assert.ok(auditDoc, 'Expected immutable PAYMOB_POST_SETTLEMENT_REVERSAL audit log entry');
  assert.equal(auditDoc.action, 'PAYMOB_POST_SETTLEMENT_REVERSAL');
  assert.equal(auditDoc.targetId, 'pay_rev_1');

  const wallet = await adapter.getWalletSummary('uid_user_a');
  assert.ok(wallet);
  assert.equal(wallet.bookBalance, wallet.reservedBalance + wallet.availableBalance);
});

test('5. Empty integration_id rejected, Paymob upstream timeout returns 504, failed persistence does not pollute memory, and cold webhook skips redundant pre-tx read', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const adapter = new FirestorePaymobPersistenceAdapter({ db });

  // 5a. Empty integration_id rejected when active integration IDs are configured
  const svc = new PaymobPaymentService({
    persistence: adapter,
    envSource: () => TEST_ENV,
    fetchTimeoutMs: 120,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
  });

  const emptyIntWebhook = makeSignedWebhook({ integration_id: '' });
  const emptyIntRes = await svc.handleWebhook({
    body: emptyIntWebhook.body,
    receivedHmac: emptyIntWebhook.hmac,
  });
  assert.equal(emptyIntRes.ok, false);
  if (!emptyIntRes.ok) {
    assert.equal(emptyIntRes.code, 'INTEGRATION_MISMATCH');
    assert.equal(emptyIntRes.httpStatus, 400);
  }

  // 5b. Hanging upstream intention request aborts cleanly at fetchTimeoutMs with HTTP 504
  const timeoutRes = await svc.createTopUpIntention({
    userId: 'uid_user_a',
    amountEgp: 100,
  });
  assert.equal(timeoutRes.ok, false);
  if (!timeoutRes.ok) {
    assert.equal(timeoutRes.code, 'PAYMOB_UPSTREAM_ERROR');
    assert.equal(timeoutRes.httpStatus, 504);
  }

  // 5c. Persistence write failure during createTopUpIntention does NOT pollute in-memory map
  const failingSvc = new PaymobPaymentService({
    envSource: () => TEST_ENV,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ id: 'pi_fail_1', client_secret: 'cs_secret_1', intention_order_id: 679444001 }),
        {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        }
      ),
    persistence: {
      saveTransaction: async () => {
        throw new Error('Firestore temporarily unavailable');
      },
      saveWalletCredit: async () => undefined,
    },
  });
  await assert.rejects(
    () => failingSvc.createTopUpIntention({ userId: 'uid_user_a', amountEgp: 100 }),
    /Firestore temporarily unavailable/
  );
  assert.equal(failingSvc.listUserTransactions('uid_user_a').length, 0);

  // 5d. Cold webhook for a persisted intention skips redundant pre-tx loadTransaction()
  db.seed('payment_transactions/pay_cold_opt_1', {
    id: 'pay_cold_opt_1',
    userId: 'uid_user_a',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 100,
    amountCents: 10000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_cold_opt_1',
    paymobOrderId: '679444555',
    idempotencyKey: 'paymob_init_pay_cold_opt_1',
    credited: false,
    createdAt: new Date('2026-12-13T12:00:00.000Z'),
    updatedAt: new Date('2026-12-13T12:00:00.000Z'),
  });
  let preTxLoadCount = 0;
  const wrappedAdapter = Object.assign(Object.create(Object.getPrototypeOf(adapter)), adapter, {
    loadTransaction: async (id: string) => {
      preTxLoadCount += 1;
      return adapter.loadTransaction(id);
    },
  });
  const coldSvc = new PaymobPaymentService({
    persistence: wrappedAdapter,
    envSource: () => TEST_ENV,
  });
  const coldWebhook = makeSignedWebhook({
    id: 599444555,
    order: { id: 679444555, merchant_order_id: 'pay_cold_opt_1' },
    payment_key_claims: { extra: { paymentId: 'pay_cold_opt_1', userId: 'uid_user_a' } },
  });
  const coldRes = await coldSvc.handleWebhook({
    body: coldWebhook.body,
    receivedHmac: coldWebhook.hmac,
  });
  assert.equal(coldRes.ok, true);
  assert.equal(preTxLoadCount, 0, 'Cold atomic webhook should not issue redundant pre-tx loadTransaction');
});

test('6. Paymob HTTP routes enforce auth, block cross-user IDOR, read Firestore across cold instances, and sanitize async 503 errors', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const adapter = new FirestorePaymobPersistenceAdapter({ db });

  // Pre-seed a pending intention and settle it in Firestore (simulating another Cloud Run instance)
  db.seed('payment_transactions/pay_cross_inst_1', {
    id: 'pay_cross_inst_1',
    userId: 'uid_owner_a',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 125,
    amountCents: 12500,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_cross_inst_1',
    paymobOrderId: 'ord_cross_inst_1',
    idempotencyKey: 'paymob_init_pay_cross_inst_1',
    credited: false,
    createdAt: new Date('2026-12-13T12:09:00.000Z'),
    updatedAt: new Date('2026-12-13T12:09:00.000Z'),
  });
  const settled = await adapter.settleWebhookTransactionAtomic({
    paymentId: 'pay_cross_inst_1',
    specialReference: 'pay_cross_inst_1',
    mode: 'SANDBOX',
    amountEgp: 125,
    amountCents: 12500,
    nextStatus: 'PAID',
    paymobTransactionId: '599777888',
    paymobOrderId: 'ord_cross_inst_1',
    idempotencyKey: 'paymob_tx_599777888',
    nowIso: '2026-12-13T12:10:00.000Z',
  });
  assert.equal(settled.ok, true);

  // Cold PaymobPaymentService instance with EMPTY in-memory maps
  const coldService = new PaymobPaymentService({
    persistence: adapter,
    envSource: () => TEST_ENV,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ id: 'pi_auth_1', client_secret: 'cs_auth_1', intention_order_id: 679777001 }),
        {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        }
      ),
  });

  const app = createApiApp(coldService, {
    paymobOptions: {
      requireAuth: true,
      resolveActor: (req) => {
        const authHeader = req.headers.authorization;
        if (authHeader === 'Bearer tok-owner-a') {
          return { ok: true, actor: { uid: 'uid_owner_a', email: 'a@test.eg', emailVerified: true } };
        }
        if (authHeader === 'Bearer tok-attacker-b') {
          return { ok: true, actor: { uid: 'uid_attacker_b', email: 'b@test.eg', emailVerified: true } };
        }
        if (authHeader === 'Bearer tok-admin') {
          return { ok: true, actor: { uid: 'uid_admin', email: 'admin@test.eg', emailVerified: true } };
        }
        return {
          ok: false,
          httpStatus: 401,
          code: 'UNAUTHENTICATED',
          messageEn: 'Missing Bearer token.',
          messageAr: 'مطلوب تسجيل الدخول.',
        };
      },
      isFullAdmin: (actor) => actor.uid === 'uid_admin',
    },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // 6a. Unauthenticated requests rejected with 401
    const unauthStatus = await fetch(`${base}/api/payments/paymob/status/pay_cross_inst_1`);
    assert.equal(unauthStatus.status, 401);
    const unauthUser = await fetch(`${base}/api/payments/paymob/user/uid_owner_a`);
    assert.equal(unauthUser.status, 401);
    const unauthIntent = await fetch(`${base}/api/payments/paymob/intention`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'uid_owner_a', amountEgp: 100 }),
    });
    assert.equal(unauthIntent.status, 401);

    // 6b. Cross-user IDOR attempts rejected with 403
    const idorStatus = await fetch(`${base}/api/payments/paymob/status/pay_cross_inst_1`, {
      headers: { Authorization: 'Bearer tok-attacker-b' },
    });
    assert.equal(idorStatus.status, 403);

    const idorUser = await fetch(`${base}/api/payments/paymob/user/uid_owner_a`, {
      headers: { Authorization: 'Bearer tok-attacker-b' },
    });
    assert.equal(idorUser.status, 403);

    const idorIntent = await fetch(`${base}/api/payments/paymob/intention`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-attacker-b',
      },
      body: JSON.stringify({ userId: 'uid_owner_a', amountEgp: 100 }),
    });
    assert.equal(idorIntent.status, 403);

    // 6c. Legitimate owner reads Firestore-persisted payment across cold instance
    const ownerStatus = await fetch(`${base}/api/payments/paymob/status/pay_cross_inst_1`, {
      headers: { Authorization: 'Bearer tok-owner-a' },
    });
    assert.equal(ownerStatus.status, 200);
    const ownerStatusJson = (await ownerStatus.json()) as {
      ok: boolean;
      transaction: { id: string; status: string; amountEgp: number };
    };
    assert.equal(ownerStatusJson.ok, true);
    assert.equal(ownerStatusJson.transaction.id, 'pay_cross_inst_1');
    assert.equal(ownerStatusJson.transaction.status, 'PAID');
    assert.equal(ownerStatusJson.transaction.amountEgp, 125);

    const ownerList = await fetch(`${base}/api/payments/paymob/user/uid_owner_a`, {
      headers: { Authorization: 'Bearer tok-owner-a' },
    });
    assert.equal(ownerList.status, 200);
    const ownerListJson = (await ownerList.json()) as {
      ok: boolean;
      transactions: Array<{ id: string }>;
    };
    assert.equal(ownerListJson.transactions.length, 1);
    assert.equal(ownerListJson.transactions[0].id, 'pay_cross_inst_1');

    // 6d. Full admin can inspect another user's payment
    const adminStatus = await fetch(`${base}/api/payments/paymob/status/pay_cross_inst_1`, {
      headers: { Authorization: 'Bearer tok-admin' },
    });
    assert.equal(adminStatus.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 6e. Webhook-only app catches async Firestore unavailable rejections cleanly -> 503 JSON, no crash
  const crashingSvc = new PaymobPaymentService({
    envSource: () => TEST_ENV,
    persistence: {
      saveTransaction: async () => undefined,
      saveWalletCredit: async () => undefined,
      settleWebhookTransactionAtomic: async () => {
        const err = new Error('Firestore backend unavailable') as Error & { code?: string };
        err.code = 'unavailable';
        throw err;
      },
    },
  });
  const whApp = createWebhookOnlyApp(crashingSvc);
  const whServer = await new Promise<ReturnType<typeof whApp.listen>>((resolve) => {
    const s = whApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = whServer.address() as AddressInfo;
    const wh = makeSignedWebhook({ id: 599888999 });
    const res = await fetch(
      `http://127.0.0.1:${port}/api/payments/paymob/webhook?hmac=${encodeURIComponent(wh.hmac)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(wh.body),
      }
    );
    assert.equal(res.status, 503);
    const body = (await res.json()) as { ok: boolean; code: string; stack?: unknown };
    assert.equal(body.ok, false);
    assert.equal(body.code, 'SERVICE_UNAVAILABLE');
    assert.equal(body.stack, undefined);
  } finally {
    await new Promise<void>((resolve) => whServer.close(() => resolve()));
  }
});

test('7. runWithContentionRetry fails fast on failed-precondition (0 retries) and topUpWallet trims idempotencyKey before storing', async () => {
  let attempts = 0;
  await assert.rejects(
    () =>
      runWithContentionRetry(
        async () => {
          attempts += 1;
          const err = new Error('FAILED_PRECONDITION: missing index') as Error & { code?: string };
          err.code = 'failed-precondition';
          throw err;
        },
        { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 5 }
      ),
    /FAILED_PRECONDITION/
  );
  assert.equal(attempts, 1, 'failed-precondition must fail fast on attempt 1 with 0 retries');

  // topUpWallet whitespace idempotency key test
  const state = createInitialMarketplaceState();
  const customerId = state.customers[0].id;
  const first = topUpWallet(state, {
    userId: customerId,
    amountEgp: 100,
    idempotencyKey: '  idem_ws_test_001  ',
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.data.duplicate, false);

  const retry = topUpWallet(first.state, {
    userId: customerId,
    amountEgp: 100,
    idempotencyKey: 'idem_ws_test_001',
  });
  assert.equal(retry.ok, true);
  if (!retry.ok) return;
  assert.equal(retry.data.duplicate, true, 'Trimmed retry key must match stored idempotencyKey');
  assert.equal(retry.state.ledgers.length, first.state.ledgers.length);
});

test('8. Identical-timestamp mixed-case UID pagination yields 0 skips/0 duplicates and exact UID search avoids double-read', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const sameTs = new Date('2026-12-01T10:00:00.000Z');

  db.seed('admins/uid_rev_pag', {
    uid: 'uid_rev_pag',
    email: 'rev.pag@sanayee.test',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    grantedAt: sameTs,
    updatedAt: sameTs,
  });

  // Deliberately mix uppercase & lowercase UIDs and PROVIDER/CUSTOMER roles on identical createdAt
  const uids = [
    'uid_A_01',
    'uid_a_02',
    'uid_B_03',
    'uid_b_04',
    'uid_C_05',
    'uid_c_06',
    'uid_D_07',
    'uid_d_08',
    'uid_E_09',
    'uid_e_10',
    'uid_F_11',
    'uid_f_12',
  ];
  uids.forEach((uid, i) => {
    const isProvider = i % 2 === 0;
    db.seed(`users/${uid}`, {
      uid,
      displayName: `User ${uid}`,
      role: isProvider ? 'PROVIDER' : 'CUSTOMER',
      accountStatus: 'ACTIVE',
      ...(isProvider ? { kycStatus: 'PENDING_REVIEW' } : { profileReviewStatus: 'PENDING_REVIEW' }),
      reviewRound: 1,
      reviewVersion: 1,
      createdAt: sameTs,
      updatedAt: sameTs,
    });
    db.seed(`users/${uid}/private/info`, {
      uid,
      email: `${uid.toLowerCase()}@sanayee.test`,
      updatedAt: sameTs,
    });
  });

  const adapter = new FirestoreProfileReviewPersistenceAdapter({ db });
  const actor = { uid: 'uid_rev_pag', email: 'rev.pag@sanayee.test', emailVerified: true };

  // Walk ALL pages with pageSize=3
  const seen: string[] = [];
  let cursor: string | undefined;
  let guard = 0;
  while (guard < 10) {
    guard += 1;
    const page = await adapter.listProfiles({
      actor,
      profileType: 'ALL',
      status: 'PENDING_REVIEW',
      pageSize: 3,
      cursor,
    });
    assert.equal(page.ok, true);
    if (!page.ok) return;
    for (const p of page.data.profiles) {
      seen.push(p.profileId);
    }
    if (!page.data.hasMore || !page.data.nextCursor) break;
    cursor = page.data.nextCursor;
  }

  assert.equal(seen.length, uids.length, `Expected all ${uids.length} profiles, got ${seen.length}`);
  assert.equal(new Set(seen).size, uids.length, 'Expected zero duplicate profiles across pages');

  // Exact UID search must execute in <= 5 docReads (ownership + admin + actor user + target user + target private; zero double-read)
  db.resetCounters();
  const exactUidRes = await adapter.listProfiles({
    actor,
    search: 'uid_B_03',
  });
  assert.equal(exactUidRes.ok, true);
  if (!exactUidRes.ok) return;
  assert.equal(exactUidRes.data.profiles.length, 1);
  assert.equal(exactUidRes.data.profiles[0].profileId, 'uid_B_03');
  assert.equal(
    db.counters.docReads,
    5,
    `Expected exactly 5 reads for exact UID lookup (ownership + admin + actor user + target user + target private), got ${db.counters.docReads}`
  );
  // Ensure crypto import is used cleanly (sanity check on HMAC determinism)
  assert.equal(crypto.createHash('sha256').update('ok').digest('hex').length, 64);
});
