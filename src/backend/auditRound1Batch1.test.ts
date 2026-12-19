/**
 * Audit Round 1 (Batch 1) — Surgical Security & Financial Integrity Regression Suite.
 *
 * Covers:
 * - 4.1 Cold-Webhook Rejection (AUD-R1-01): unknown paymentId / missing intention / unsigned extra.userId -> 404, 0 writes
 * - 4.2 Cross-Account Replay Rejection (AUD-R1-01): paymob_transactions/{paymobTxId} global lock across fresh Cloud Run instances -> 409, 0 writes
 * - 4.3 Legitimate PENDING -> PAID & Sequential / Cold-Start / Concurrent Retries (AUD-R1-01)
 * - 4.4 Strict paymobOrderId, amount_cents, and currency parity (AUD-R1-01)
 * - 4.5 HMAC-Signed Status Integrity vs. unsigned is_canceled / is_cancelled / is_expired (AUD-R1-06)
 * - 4.6 firestore.rules Client Write Lockdown (AUD-R1-02 & AUD-R1-08) & untouched firestore.indexes.json red line
 * - 4.7 Financial Atomicity on Firestore Transaction Failure, Retry & Concurrent Contention
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  PaymobPaymentService,
  type PaymobRawTransactionObj,
} from './paymob.ts';
import { FirestorePaymobPersistenceAdapter } from './firestorePaymobAdapter.ts';
import { createWebhookOnlyApp } from '../../server.ts';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';

const TEST_HMAC_SECRET = 'TEST_AUDIT_R1_BATCH1_HMAC_SECRET_999';

const TEST_ENV: Record<string, string> = {
  PAYMOB_SANDBOX_MODE: 'true',
  PAYMOB_SECRET_KEY: 'egy_sk_test_audit_r1_batch1_000000',
  PAYMOB_PUBLIC_KEY: 'egy_pk_test_audit_r1_batch1_000000',
  PAYMOB_HMAC_SECRET: TEST_HMAC_SECRET,
  PAYMOB_CARD_INTEGRATION_ID: '5900404',
  PAYMOB_CARD_ENABLED: 'true',
  PAYMOB_BASE_URL: 'https://accept.paymob.com',
  APP_URL: 'https://sandbox.sanayee.example',
};

function makeSignedWebhook(overrides: Partial<PaymobRawTransactionObj> & Record<string, unknown>) {
  const base: PaymobRawTransactionObj = {
    id: 810000,
    amount_cents: 10000,
    created_at: '2026-12-18T12:00:00.000Z',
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
    order: { id: 700001, merchant_order_id: 'pay_default_1' },
    owner: 4242,
    pending: false,
    source_data: { pan: '2346', sub_type: 'MasterCard', type: 'card' },
    success: true,
    ...overrides,
  };
  const hmac = computeHmacSha512Hex(buildPaymobWebhookHmacString(base), TEST_HMAC_SECRET);
  return {
    body: { type: 'TRANSACTION', obj: base },
    hmac,
  };
}

function seedIntention(
  db: IndexValidatingFirestoreEngine,
  params: {
    paymentId: string;
    userId: string;
    paymobOrderId?: string;
    amountEgp?: number;
    currency?: string;
    status?: string;
  }
) {
  const amountEgp = params.amountEgp ?? 100;
  const ts = new Date('2026-12-18T11:00:00.000Z');
  const doc: Record<string, unknown> = {
    id: params.paymentId,
    userId: params.userId,
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp,
    amountCents: Math.round(amountEgp * 100),
    currency: params.currency ?? 'EGP',
    status: params.status ?? 'PENDING',
    specialReference: params.paymentId,
    idempotencyKey: `paymob_init_${params.paymentId}`,
    credited: false,
    createdAt: ts,
    updatedAt: ts,
  };
  if (params.paymobOrderId !== undefined) {
    doc.paymobOrderId = params.paymobOrderId;
  }
  db.seed(`payment_transactions/${params.paymentId}`, doc);
}

// =============================================================================
// 4.1 Cold-Webhook Rejection (AUD-R1-01)
// =============================================================================

test('AUD-R1-01 (4.1): Cold webhook with non-existent paymentId or injected extra.userId is rejected 404 with ZERO writes', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const adapter = new FirestorePaymobPersistenceAdapter({ db });
  const svc = new PaymobPaymentService({
    persistence: adapter,
    envSource: () => TEST_ENV,
  });

  // Case A: Non-existent merchant_order_id + injected unsigned extra.userId -> 404 PAYMENT_INTENTION_NOT_FOUND
  const forgedWithRef = makeSignedWebhook({
    id: 810011,
    amount_cents: 50000,
    order: { id: 700011, merchant_order_id: 'pay_forged_cold_1' },
    payment_key_claims: { extra: { paymentId: 'pay_forged_cold_1', userId: 'attacker_uid_1' } },
  });
  const resA = await svc.handleWebhook({ body: forgedWithRef.body, receivedHmac: forgedWithRef.hmac });
  assert.equal(resA.ok, false);
  if (!resA.ok) {
    assert.equal(resA.httpStatus, 404);
    assert.equal(resA.code, 'PAYMENT_INTENTION_NOT_FOUND');
  }

  // Case B: Missing merchant_order_id & paymentId (attempting pay_tx_<id> synthesis) -> 404 PAYMENT_INTENTION_NOT_FOUND
  const forgedNoRef = makeSignedWebhook({
    id: 810012,
    amount_cents: 50000,
    order: { id: 700012, merchant_order_id: '' },
    payment_key_claims: { extra: { userId: 'attacker_uid_1' } },
  });
  const resB = await svc.handleWebhook({ body: forgedNoRef.body, receivedHmac: forgedNoRef.hmac });
  assert.equal(resB.ok, false);
  if (!resB.ok) {
    assert.equal(resB.httpStatus, 404);
    assert.equal(resB.code, 'PAYMENT_INTENTION_NOT_FOUND');
  }

  // Verify ZERO writes across all collections
  assert.equal(db.countCollection('payment_transactions'), 0);
  assert.equal(db.countCollection('paymob_transactions'), 0);
  assert.equal(db.readRaw('wallets/attacker_uid_1'), undefined);
  assert.equal(db.countCollection('wallets/attacker_uid_1/ledgers'), 0);

  // Case C: Non-atomic (in-memory) service also rejects cold webhook with 404 and zero credits
  const memSvc = new PaymobPaymentService({ envSource: () => TEST_ENV });
  const resC = await memSvc.handleWebhook({ body: forgedWithRef.body, receivedHmac: forgedWithRef.hmac });
  assert.equal(resC.ok, false);
  if (!resC.ok) {
    assert.equal(resC.httpStatus, 404);
    assert.equal(resC.code, 'PAYMENT_INTENTION_NOT_FOUND');
  }
  assert.equal(memSvc.listUserCredits('attacker_uid_1').length, 0);

  // Case D: createTopUpIntention fails closed (502) if Paymob response omits intention_order_id
  const badUpstreamSvc = new PaymobPaymentService({
    persistence: adapter,
    envSource: () => TEST_ENV,
    fetchImpl: async () =>
      new Response(JSON.stringify({ id: 'pi_missing_order', client_secret: 'egy_csk_test_x' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  const initRes = await badUpstreamSvc.createTopUpIntention({ userId: 'cust_valid_1', amountEgp: 100 });
  assert.equal(initRes.ok, false);
  if (!initRes.ok) {
    assert.equal(initRes.httpStatus, 502);
    assert.equal(initRes.code, 'PAYMOB_UPSTREAM_ERROR');
  }
  assert.equal(db.countCollection('payment_transactions'), 0);
});

// =============================================================================
// 4.2 Cross-Account Replay Rejection across Fresh Cloud Run Instances (AUD-R1-01)
// =============================================================================

test('AUD-R1-01 (4.2): Replaying a consumed paymobTxId against another account/intention on a fresh stateless instance returns 409 PAYMOB_TX_ALREADY_CONSUMED with ZERO writes', async () => {
  const sharedDb = new IndexValidatingFirestoreEngine();
  seedIntention(sharedDb, {
    paymentId: 'pay_user_A_1',
    userId: 'user_A',
    paymobOrderId: '701001',
    amountEgp: 100,
  });
  // Attacker seeds/creates a separate intention for user_B (even if orderId collided or matched)
  seedIntention(sharedDb, {
    paymentId: 'pay_user_B_1',
    userId: 'user_B',
    paymobOrderId: '701001',
    amountEgp: 100,
  });

  // Instance A settles user_A's legitimate PAID webhook (paymobTxId = 810100)
  const instanceA = new PaymobPaymentService({
    persistence: new FirestorePaymobPersistenceAdapter({ db: sharedDb }),
    envSource: () => TEST_ENV,
  });
  const legitA = makeSignedWebhook({
    id: 810100,
    amount_cents: 10000,
    order: { id: 701001, merchant_order_id: 'pay_user_A_1' },
    payment_key_claims: { extra: { paymentId: 'pay_user_A_1', userId: 'user_A' } },
  });
  const resA = await instanceA.handleWebhook({ body: legitA.body, receivedHmac: legitA.hmac });
  assert.equal(resA.ok, true);
  if (resA.ok) {
    assert.equal(resA.data.status, 'PAID');
    assert.equal(resA.data.credited, true);
  }
  assert.equal(sharedDb.readRaw('wallets/user_A')?.bookBalance, 100);

  // Verify global atomic lock document `paymob_transactions/810100`
  const lockDoc = sharedDb.readRaw('paymob_transactions/810100');
  assert.ok(lockDoc, 'Expected global paymob_transactions/{paymobTxId} lock document');
  assert.equal(lockDoc.paymentId, 'pay_user_A_1');
  assert.equal(lockDoc.userId, 'user_A');
  assert.equal(lockDoc.status, 'PAID');
  assert.equal(lockDoc.credited, true);
  assert.ok(lockDoc.settledAt, 'Expected settledAt timestamp on credited lock');

  // Fresh stateless Instance B (empty memory maps) receives replayed paymobTxId=810100 targeting user_B!
  const instanceB = new PaymobPaymentService({
    persistence: new FirestorePaymobPersistenceAdapter({ db: sharedDb }),
    envSource: () => TEST_ENV,
  });
  const replayForB = makeSignedWebhook({
    id: 810100,
    amount_cents: 10000,
    order: { id: 701001, merchant_order_id: 'pay_user_B_1' },
    payment_key_claims: { extra: { paymentId: 'pay_user_B_1', userId: 'user_B' } },
  });
  const resB = await instanceB.handleWebhook({ body: replayForB.body, receivedHmac: replayForB.hmac });
  assert.equal(resB.ok, false);
  if (!resB.ok) {
    assert.equal(resB.httpStatus, 409);
    assert.equal(resB.code, 'PAYMOB_TX_ALREADY_CONSUMED');
  }

  // Verify ZERO credit or mutation on user_B, and user_A lock remains intact
  assert.equal(sharedDb.readRaw('wallets/user_B'), undefined);
  assert.equal(sharedDb.countCollection('wallets/user_B/ledgers'), 0);
  assert.equal(sharedDb.readRaw('payment_transactions/pay_user_B_1')?.status, 'PENDING');
  assert.equal(sharedDb.readRaw('payment_transactions/pay_user_B_1')?.credited, false);
  assert.equal(sharedDb.readRaw('paymob_transactions/810100')?.userId, 'user_A');

  // Also test cross-account replay against a PENDING-locked paymobTxId (credited=false)
  seedIntention(sharedDb, {
    paymentId: 'pay_pend_A',
    userId: 'user_A',
    paymobOrderId: '701002',
    amountEgp: 50,
  });
  seedIntention(sharedDb, {
    paymentId: 'pay_pend_B',
    userId: 'user_B',
    paymobOrderId: '701002',
    amountEgp: 50,
  });
  const pendA = makeSignedWebhook({
    id: 810101,
    amount_cents: 5000,
    pending: true,
    success: false,
    order: { id: 701002, merchant_order_id: 'pay_pend_A' },
  });
  const pendResA = await instanceA.handleWebhook({ body: pendA.body, receivedHmac: pendA.hmac });
  assert.equal(pendResA.ok, true);
  assert.equal(sharedDb.readRaw('paymob_transactions/810101')?.credited, false);

  const replayPendToB = makeSignedWebhook({
    id: 810101,
    amount_cents: 5000,
    pending: false,
    success: true,
    order: { id: 701002, merchant_order_id: 'pay_pend_B' },
  });
  const pendResB = await instanceB.handleWebhook({
    body: replayPendToB.body,
    receivedHmac: replayPendToB.hmac,
  });
  assert.equal(pendResB.ok, false);
  if (!pendResB.ok) {
    assert.equal(pendResB.httpStatus, 409);
    assert.equal(pendResB.code, 'PAYMOB_TX_ALREADY_CONSUMED');
  }
  assert.equal(sharedDb.readRaw('wallets/user_B'), undefined);
});

// =============================================================================
// 4.3 Legitimate PENDING -> PAID & Sequential / Cold-Start / Concurrent Retries
// =============================================================================

test('AUD-R1-01 (4.3): Legitimate PENDING -> PAID transition credits exactly once, and sequential/cold-start/concurrent retries remain strictly idempotent', async () => {
  const sharedDb = new IndexValidatingFirestoreEngine();
  const adapterA = new FirestorePaymobPersistenceAdapter({ db: sharedDb });
  const adapterB = new FirestorePaymobPersistenceAdapter({ db: sharedDb });

  const svcA = new PaymobPaymentService({
    persistence: adapterA,
    envSource: () => TEST_ENV,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          id: 'pi_legit_flow_1',
          client_secret: 'egy_csk_test_legit_1',
          intention_order_id: 702001,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      ),
  });

  // 1. Server creates top-up intention and persists paymobOrderId
  const initRes = await svcA.createTopUpIntention({ userId: 'cust_flow_1', amountEgp: 150 });
  assert.equal(initRes.ok, true);
  if (!initRes.ok) return;
  const paymentId = initRes.data.transaction.id;
  assert.equal(initRes.data.transaction.paymobOrderId, '702001');
  assert.equal(sharedDb.readRaw(`payment_transactions/${paymentId}`)?.paymobOrderId, '702001');

  // 2. First webhook arrives in signed PENDING state -> binds lock with credited=false, 0 wallet credit
  const pendEvt = makeSignedWebhook({
    id: 820001,
    amount_cents: 15000,
    pending: true,
    success: false,
    order: { id: 702001, merchant_order_id: paymentId },
  });
  const pendRes1 = await svcA.handleWebhook({ body: pendEvt.body, receivedHmac: pendEvt.hmac });
  assert.equal(pendRes1.ok, true);
  if (pendRes1.ok) {
    assert.equal(pendRes1.data.status, 'PENDING');
    assert.equal(pendRes1.data.credited, false);
    assert.equal(pendRes1.data.duplicate, false);
  }
  assert.equal(sharedDb.readRaw('wallets/cust_flow_1'), undefined);
  assert.equal(sharedDb.readRaw('paymob_transactions/820001')?.credited, false);
  assert.equal(sharedDb.readRaw('paymob_transactions/820001')?.status, 'PENDING');

  // Duplicate PENDING -> idempotent no-op
  const pendRes2 = await svcA.handleWebhook({ body: pendEvt.body, receivedHmac: pendEvt.hmac });
  assert.equal(pendRes2.ok, true);
  if (pendRes2.ok) {
    assert.equal(pendRes2.data.status, 'PENDING');
    assert.equal(pendRes2.data.duplicate, true);
    assert.equal(pendRes2.data.credited, false);
  }

  // 3. Same (paymentId, userId, paymobTxId=820001) transitions PENDING -> PAID across 8 concurrent deliveries on 2 instances!
  const paidEvt = makeSignedWebhook({
    id: 820001,
    amount_cents: 15000,
    pending: false,
    success: true,
    order: { id: 702001, merchant_order_id: paymentId },
  });
  const svcB = new PaymobPaymentService({
    persistence: adapterB,
    envSource: () => TEST_ENV,
  });

  const concurrent = await Promise.all(
    Array.from({ length: 8 }, (_, idx) =>
      (idx % 2 === 0 ? svcA : svcB).handleWebhook({
        body: paidEvt.body,
        receivedHmac: paidEvt.hmac,
      })
    )
  );
  assert.ok(concurrent.every((r) => r.ok));
  assert.equal(concurrent.filter((r) => r.ok && r.data.credited).length, 1);
  assert.equal(concurrent.filter((r) => r.ok && r.data.duplicate).length, 7);

  // 4. Cold-start sequential retry on brand-new Instance C -> duplicate: true, credited: false
  const svcC = new PaymobPaymentService({
    persistence: new FirestorePaymobPersistenceAdapter({ db: sharedDb }),
    envSource: () => TEST_ENV,
  });
  const coldRetry = await svcC.handleWebhook({ body: paidEvt.body, receivedHmac: paidEvt.hmac });
  assert.equal(coldRetry.ok, true);
  if (coldRetry.ok) {
    assert.equal(coldRetry.data.status, 'PAID');
    assert.equal(coldRetry.data.duplicate, true);
    assert.equal(coldRetry.data.credited, false);
  }

  // Verify exact single credit & updated lock state
  assert.equal(sharedDb.readRaw('wallets/cust_flow_1')?.bookBalance, 150);
  assert.equal(sharedDb.countCollection('wallets/cust_flow_1/ledgers'), 1);
  const finalLock = sharedDb.readRaw('paymob_transactions/820001');
  assert.equal(finalLock?.credited, true);
  assert.equal(finalLock?.status, 'PAID');
  assert.ok(finalLock?.settledAt);
});

// =============================================================================
// 4.4 Strict paymobOrderId, amount_cents, and currency parity (AUD-R1-01)
// =============================================================================

test('AUD-R1-01 (4.4): Rejects paymobOrderId mismatch, missing stored paymobOrderId, amount_cents mismatch, and non-EGP currency with ZERO writes', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedIntention(db, {
    paymentId: 'pay_parity_1',
    userId: 'cust_parity',
    paymobOrderId: '703001',
    amountEgp: 200,
  });
  seedIntention(db, {
    paymentId: 'pay_no_order',
    userId: 'cust_parity',
    amountEgp: 200, // deliberately omits paymobOrderId
  });
  seedIntention(db, {
    paymentId: 'pay_bad_curr',
    userId: 'cust_parity',
    paymobOrderId: '703003',
    amountEgp: 200,
    currency: 'USD',
  });

  const svc = new PaymobPaymentService({
    persistence: new FirestorePaymobPersistenceAdapter({ db }),
    envSource: () => TEST_ENV,
  });

  // 1. Mismatched order.id
  const badOrder = makeSignedWebhook({
    id: 830001,
    amount_cents: 20000,
    order: { id: 999999, merchant_order_id: 'pay_parity_1' },
  });
  const r1 = await svc.handleWebhook({ body: badOrder.body, receivedHmac: badOrder.hmac });
  assert.equal(r1.ok, false);
  if (!r1.ok) {
    assert.equal(r1.httpStatus, 400);
    assert.equal(r1.code, 'ORDER_MISMATCH');
  }

  // 2. Stored intention without paymobOrderId -> fails closed with ORDER_MISMATCH
  const noStoredOrder = makeSignedWebhook({
    id: 830002,
    amount_cents: 20000,
    order: { id: 703002, merchant_order_id: 'pay_no_order' },
  });
  const r2 = await svc.handleWebhook({ body: noStoredOrder.body, receivedHmac: noStoredOrder.hmac });
  assert.equal(r2.ok, false);
  if (!r2.ok) {
    assert.equal(r2.httpStatus, 400);
    assert.equal(r2.code, 'ORDER_MISMATCH');
  }

  // 3. Amount mismatch
  const badAmount = makeSignedWebhook({
    id: 830003,
    amount_cents: 19900,
    order: { id: 703001, merchant_order_id: 'pay_parity_1' },
  });
  const r3 = await svc.handleWebhook({ body: badAmount.body, receivedHmac: badAmount.hmac });
  assert.equal(r3.ok, false);
  if (!r3.ok) {
    assert.equal(r3.httpStatus, 400);
    assert.equal(r3.code, 'AMOUNT_MISMATCH');
  }

  // 4. Non-EGP webhook currency
  const badWebhookCurr = makeSignedWebhook({
    id: 830004,
    amount_cents: 20000,
    currency: 'USD',
    order: { id: 703001, merchant_order_id: 'pay_parity_1' },
  });
  const r4 = await svc.handleWebhook({ body: badWebhookCurr.body, receivedHmac: badWebhookCurr.hmac });
  assert.equal(r4.ok, false);
  if (!r4.ok) {
    assert.equal(r4.httpStatus, 400);
    assert.equal(r4.code, 'UNSUPPORTED_CURRENCY');
  }

  // 5. Stored intention has non-EGP currency
  const badStoredCurr = makeSignedWebhook({
    id: 830005,
    amount_cents: 20000,
    currency: 'EGP',
    order: { id: 703003, merchant_order_id: 'pay_bad_curr' },
  });
  const r5 = await svc.handleWebhook({ body: badStoredCurr.body, receivedHmac: badStoredCurr.hmac });
  assert.equal(r5.ok, false);
  if (!r5.ok) {
    assert.equal(r5.httpStatus, 400);
    assert.equal(r5.code, 'UNSUPPORTED_CURRENCY');
  }

  assert.equal(db.readRaw('wallets/cust_parity'), undefined);
  assert.equal(db.countCollection('paymob_transactions'), 0);
});

// =============================================================================
// 4.5 HMAC-Signed Status Integrity (AUD-R1-06)
// =============================================================================

test('AUD-R1-06 (4.5): Unsigned is_canceled / is_cancelled / is_expired NEVER override signed PAID or poison PENDING, and only annotate failureReason when signed success=false && pending=false', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedIntention(db, { paymentId: 'pay_hmac_paid', userId: 'cust_hmac', paymobOrderId: '704001', amountEgp: 100 });
  seedIntention(db, { paymentId: 'pay_hmac_pend', userId: 'cust_hmac', paymobOrderId: '704002', amountEgp: 75 });
  seedIntention(db, { paymentId: 'pay_hmac_fail_c', userId: 'cust_hmac', paymobOrderId: '704003', amountEgp: 50 });
  seedIntention(db, { paymentId: 'pay_hmac_fail_e', userId: 'cust_hmac', paymobOrderId: '704004', amountEgp: 50 });

  const svc = new PaymobPaymentService({
    persistence: new FirestorePaymobPersistenceAdapter({ db }),
    envSource: () => TEST_ENV,
  });

  // 1. Signed PAID + attacker-injected unsigned is_canceled=true, is_cancelled=true, is_expired=true
  //    MUST remain PAID and credit the wallet!
  const signedPaidTampered = makeSignedWebhook({
    id: 840001,
    amount_cents: 10000,
    success: true,
    pending: false,
    error_occured: false,
    is_refunded: false,
    is_voided: false,
    is_canceled: true,
    is_cancelled: true,
    is_expired: true,
    data: { txn_response_code: 'CANCELLED', message: 'spoofed cancel' },
    order: { id: 704001, merchant_order_id: 'pay_hmac_paid' },
  });
  const paidRes = await svc.handleWebhook({
    body: signedPaidTampered.body,
    receivedHmac: signedPaidTampered.hmac,
  });
  assert.equal(paidRes.ok, true);
  if (paidRes.ok) {
    assert.equal(paidRes.data.status, 'PAID');
    assert.equal(paidRes.data.credited, true);
  }
  assert.equal(db.readRaw('wallets/cust_hmac')?.bookBalance, 100);

  // 2. Signed PENDING + injected unsigned is_canceled=true & is_expired=true
  //    MUST stay PENDING (cannot be poisoned to terminal CANCELLED/EXPIRED!)
  const signedPendTampered = makeSignedWebhook({
    id: 840002,
    amount_cents: 7500,
    success: false,
    pending: true,
    error_occured: false,
    is_canceled: true,
    is_expired: true,
    order: { id: 704002, merchant_order_id: 'pay_hmac_pend' },
  });
  const pendRes = await svc.handleWebhook({
    body: signedPendTampered.body,
    receivedHmac: signedPendTampered.hmac,
  });
  assert.equal(pendRes.ok, true);
  if (pendRes.ok) {
    assert.equal(pendRes.data.status, 'PENDING');
    assert.equal(pendRes.data.credited, false);
  }
  assert.equal(db.readRaw('payment_transactions/pay_hmac_pend')?.status, 'PENDING');

  // Later signed PAID for pay_hmac_pend STILL succeeds cleanly because PENDING was not poisoned!
  const laterPaid = makeSignedWebhook({
    id: 840002,
    amount_cents: 7500,
    success: true,
    pending: false,
    error_occured: false,
    order: { id: 704002, merchant_order_id: 'pay_hmac_pend' },
  });
  const laterRes = await svc.handleWebhook({ body: laterPaid.body, receivedHmac: laterPaid.hmac });
  assert.equal(laterRes.ok, true);
  if (laterRes.ok) {
    assert.equal(laterRes.data.status, 'PAID');
    assert.equal(laterRes.data.credited, true);
  }
  assert.equal(db.readRaw('wallets/cust_hmac')?.bookBalance, 175);

  // 3. Signed failure (success=false, pending=false) + unsigned is_canceled=true -> status FAILED + cancellation reason
  const failCancel = makeSignedWebhook({
    id: 840003,
    amount_cents: 5000,
    success: false,
    pending: false,
    error_occured: true,
    is_canceled: true,
    order: { id: 704003, merchant_order_id: 'pay_hmac_fail_c' },
  });
  const failCancelRes = await svc.handleWebhook({ body: failCancel.body, receivedHmac: failCancel.hmac });
  assert.equal(failCancelRes.ok, true);
  if (failCancelRes.ok) {
    assert.equal(failCancelRes.data.status, 'FAILED');
    assert.equal(failCancelRes.data.credited, false);
  }
  assert.match(String(db.readRaw('payment_transactions/pay_hmac_fail_c')?.failureReason ?? ''), /cancel/i);

  // 4. Signed failure (success=false, pending=false) + unsigned is_expired=true -> status FAILED + expiry reason
  const failExpire = makeSignedWebhook({
    id: 840004,
    amount_cents: 5000,
    success: false,
    pending: false,
    error_occured: true,
    is_expired: true,
    order: { id: 704004, merchant_order_id: 'pay_hmac_fail_e' },
  });
  const failExpireRes = await svc.handleWebhook({ body: failExpire.body, receivedHmac: failExpire.hmac });
  assert.equal(failExpireRes.ok, true);
  if (failExpireRes.ok) {
    assert.equal(failExpireRes.data.status, 'FAILED');
    assert.equal(failExpireRes.data.credited, false);
  }
  assert.match(String(db.readRaw('payment_transactions/pay_hmac_fail_e')?.failureReason ?? ''), /expir/i);

  // 5. Signed VOIDED & REFUNDED after PAID ignore unsigned flags
  const voidEvt = makeSignedWebhook({
    id: 840002,
    amount_cents: 7500,
    success: true,
    pending: false,
    is_voided: true,
    is_canceled: true,
    order: { id: 704002, merchant_order_id: 'pay_hmac_pend' },
  });
  const voidRes = await svc.handleWebhook({ body: voidEvt.body, receivedHmac: voidEvt.hmac });
  assert.equal(voidRes.ok, true);
  if (voidRes.ok) {
    assert.equal(voidRes.data.status, 'VOIDED');
    assert.equal(voidRes.data.reversed, true);
  }
  assert.equal(db.readRaw('wallets/cust_hmac')?.bookBalance, 100);
});

// =============================================================================
// 4.6 firestore.rules Client Write Lockdown & Untouched firestore.indexes.json
// =============================================================================

test('AUD-R1-02 & AUD-R1-08 (4.6): firestore.rules locks down client writes on paymob_transactions, admin/audit/review, users, and users/private while firestore.indexes.json stays untouched', () => {
  const root = process.cwd();
  const rulesText = fs.readFileSync(path.resolve(root, 'firestore.rules'), 'utf8');

  // Helper to extract a top-level match block cleanly
  const extractBlock = (startMarker: string, endMarker: string) => {
    const start = rulesText.indexOf(startMarker);
    const end = rulesText.indexOf(endMarker, start + startMarker.length);
    assert.ok(start > 0 && end > start, `Expected markers ${startMarker} .. ${endMarker}`);
    return rulesText.slice(start, end);
  };

  // 1. paymob_transactions/{txId} -> allow read, write: if false;
  const paymobLockBlock = extractBlock('match /paymob_transactions/{txId}', 'match /fee_configs/{feeId}');
  assert.ok(paymobLockBlock.includes('allow read, write: if false;'));
  assert.equal(paymobLockBlock.includes('allow get:'), false);
  assert.equal(paymobLockBlock.includes('allow list:'), false);

  // 2. All 7 administrative, audit, review, user, and private PII collections strictly deny client writes
  const lockedBlocks: Array<{ name: string; block: string; expectedRead: string }> = [
    {
      name: 'admins',
      block: extractBlock('match /admins/{adminId}', 'match /admin_role_history/{entryId}'),
      expectedRead: 'allow list: if isSuperAdmin();',
    },
    {
      name: 'admin_role_history',
      block: extractBlock('match /admin_role_history/{entryId}', 'match /profile_reviews/{reviewId}'),
      expectedRead: 'allow list: if isSuperAdmin();',
    },
    {
      name: 'profile_reviews',
      block: extractBlock('match /profile_reviews/{reviewId}', 'match /profile_review_notes/{noteId}'),
      expectedRead: 'allow list: if canReviewProfiles();',
    },
    {
      name: 'profile_review_notes',
      block: extractBlock('match /profile_review_notes/{noteId}', 'match /users/{userId}'),
      expectedRead: 'allow list: if canReviewProfiles();',
    },
    {
      name: 'users',
      block: extractBlock('match /users/{userId}', 'match /private/{docId}'),
      expectedRead: 'allow get: if isValidId(userId) && (isOwner(userId) || canReviewProfiles());',
    },
    {
      name: 'users/private',
      block: extractBlock('match /private/{docId}', 'match /counter_shards/{shardId}'),
      expectedRead: 'allow list: if false;',
    },
    {
      name: 'audit_logs',
      block: extractBlock('match /audit_logs/{logId}', 'match /payment_transactions/{paymentId}'),
      expectedRead: 'allow get: if isValidId(logId)',
    },
  ];

  for (const item of lockedBlocks) {
    assert.ok(
      item.block.includes('allow create, update, delete: if false;'),
      `${item.name} must deny all client writes`
    );
    assert.equal(item.block.includes('allow create: if'), false, `${item.name} must not allow client create`);
    assert.equal(item.block.includes('allow update: if'), false, `${item.name} must not allow client update`);
    assert.equal(item.block.includes('allow write: if'), false, `${item.name} must not allow client write`);
    assert.ok(item.block.includes(item.expectedRead), `${item.name} must preserve legitimate read rule`);
  }

  // 3. Verify frontend has ZERO direct Client SDK Firestore write API imports/calls
  const firebaseClientLib = fs.readFileSync(path.resolve(root, 'src/lib/firebase.ts'), 'utf8');
  for (const writeApi of ['setDoc', 'addDoc', 'updateDoc', 'deleteDoc', 'writeBatch', 'runTransaction']) {
    assert.equal(
      firebaseClientLib.includes(writeApi),
      false,
      `Frontend firebase.ts must not use direct Client SDK write API: ${writeApi}`
    );
  }

  // 4. Hard Red Line (AUD-R1-05 EXCLUDED): firestore.indexes.json MUST remain untouched
  const indexesJson = JSON.parse(
    fs.readFileSync(path.resolve(root, 'firestore.indexes.json'), 'utf8')
  ) as {
    indexes: Array<{ collectionGroup: string; fields: Array<{ fieldPath: string }> }>;
    fieldOverrides: unknown[];
  };
  assert.equal(indexesJson.indexes.length, 35, 'Expected all 35 indexes preserved in firestore.indexes.json');
  assert.deepEqual(indexesJson.fieldOverrides, [], 'fieldOverrides must stay empty [] for Firestore Enterprise Edition');
  assert.ok(
    indexesJson.indexes.some(
      (idx) =>
        idx.collectionGroup === 'private' &&
        idx.fields.length === 1 &&
        idx.fields[0].fieldPath === 'email'
    ),
    'private.email index must remain in indexes array (never moved to fieldOverrides)'
  );
});

// =============================================================================
// 4.7 Financial Atomicity on Transaction Failure, Retry & Contention
// =============================================================================

test('AUD-R1-01 (4.7): Transaction failure leaves ZERO partial writes across payment_transactions, paymob_transactions, wallets, and ledgers, and subsequent retry commits atomically', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedIntention(db, {
    paymentId: 'pay_atomic_1',
    userId: 'cust_atomic_1',
    paymobOrderId: '705001',
    amountEgp: 300,
  });

  // Inject hard Firestore outage during settlement
  db.setFaultInjector(() => {
    const err = new Error('14 UNAVAILABLE: Transient Firestore outage') as Error & { code?: string };
    err.code = 'unavailable';
    return err;
  });

  const adapter = new FirestorePaymobPersistenceAdapter({ db });
  const svc = new PaymobPaymentService({
    persistence: adapter,
    envSource: () => TEST_ENV,
  });
  const app = createWebhookOnlyApp(svc, {
    strictPersistence: true,
    persistenceMode: 'FIRESTORE',
  });
  const server = app.listen(0, '127.0.0.1');

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', () => resolve());
      server.once('error', reject);
    });
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const signed = makeSignedWebhook({
      id: 850001,
      amount_cents: 30000,
      order: { id: 705001, merchant_order_id: 'pay_atomic_1' },
    });

    // Attempt 1 fails with 503 -> ZERO partial writes across ALL 4 collections
    const failRes = await fetch(`${base}/api/payments/paymob/webhook?hmac=${signed.hmac}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signed.body),
    });
    assert.equal(failRes.status, 503);
    assert.equal(db.readRaw('payment_transactions/pay_atomic_1')?.status, 'PENDING');
    assert.equal(db.readRaw('payment_transactions/pay_atomic_1')?.credited, false);
    assert.equal(db.readRaw('paymob_transactions/850001'), undefined);
    assert.equal(db.readRaw('wallets/cust_atomic_1'), undefined);
    assert.equal(db.countCollection('wallets/cust_atomic_1/ledgers'), 0);

    // Clear outage -> retry commits ALL 4 documents atomically
    db.setFaultInjector(null);
    const okRes = await fetch(`${base}/api/payments/paymob/webhook?hmac=${signed.hmac}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signed.body),
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as { ok: boolean; credited: boolean; status: string };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.credited, true);
    assert.equal(okJson.status, 'PAID');

    assert.equal(db.readRaw('payment_transactions/pay_atomic_1')?.status, 'PAID');
    assert.equal(db.readRaw('payment_transactions/pay_atomic_1')?.credited, true);
    assert.equal(db.readRaw('paymob_transactions/850001')?.credited, true);
    assert.equal(db.readRaw('paymob_transactions/850001')?.paymentId, 'pay_atomic_1');
    assert.equal(db.readRaw('wallets/cust_atomic_1')?.bookBalance, 300);
    assert.equal(db.readRaw('wallets/cust_atomic_1')?.availableBalance, 300);
    assert.equal(db.countCollection('wallets/cust_atomic_1/ledgers'), 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
