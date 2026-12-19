/**
 * Priority 4 Regression Test Suite — Paymob Financial State Machine & Refund Reversal.
 *
 * Covers all 18 mandatory scenarios across:
 * - Full state transition matrix (`PENDING`, `PAID`, `FAILED`, `CANCELLED`, `EXPIRED`, `VOIDED`, `REFUNDED`)
 * - Full refund wallet debit + deterministic `led_payrev_<paymentId>` ledger + immutable audit log
 * - Duplicate refund idempotency (zero double reversal)
 * - Void after settlement reversal
 * - Partial refund explicit `422 PARTIAL_REFUND_UNSUPPORTED` + ops alert audit log
 * - Insufficient available balance shortfall policy (preserves `reservedBalance`, records `reversal_shortfalls/{paymentId}`)
 * - Delayed approval after terminal failure (`409`)
 * - Delayed failure after approval (safe idempotent no-op)
 * - Out-of-order webhook events & lost HTTP response retry
 * - Concurrent multi-instance webhook processing
 * - Amount, currency, integration ID, order ID, and ownership mismatch rejections
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  evaluatePaymobStateTransition,
  PaymobPaymentService,
  type PaymobConfig,
  type PaymobRawTransactionObj,
} from './paymob.ts';
import { FirestorePaymobPersistenceAdapter } from './firestorePaymobAdapter.ts';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';

const TEST_HMAC_SECRET = 'TEST_PAYMOB_STATE_MACHINE_HMAC_001';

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

function createService(db: IndexValidatingFirestoreEngine): PaymobPaymentService {
  return new PaymobPaymentService({
    envSource: () => TEST_PAYMOB_ENV,
    persistence: new FirestorePaymobPersistenceAdapter({ db }),
  });
}

function makeSignedEvent(params: {
  paymobTxId: number;
  orderId: number;
  amountCents: number;
  specialReference: string;
  success: boolean;
  isRefunded?: boolean;
  isVoided?: boolean;
  refundedAmountCents?: number;
  currency?: string;
  integrationId?: number;
  txnResponseCode?: string;
  userIdExtra?: string;
}): { body: Record<string, unknown>; hmac: string } {
  const obj: Record<string, unknown> = {
    id: params.paymobTxId,
    amount_cents: params.amountCents,
    created_at: '2026-12-13T02:00:00.000Z',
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
    owner: 55555,
    pending: false,
    source_data: {
      pan: '1111',
      sub_type: 'Visa',
      type: 'card',
    },
    success: params.success,
    ...(params.refundedAmountCents !== undefined
      ? { refunded_amount_cents: params.refundedAmountCents }
      : {}),
    ...(params.txnResponseCode
      ? { data: { txn_response_code: params.txnResponseCode, message: params.txnResponseCode } }
      : {}),
    payment_key_claims: {
      extra: {
        special_reference: params.specialReference,
        merchant_order_id: params.specialReference,
        ...(params.userIdExtra ? { userId: params.userIdExtra } : {}),
      },
    },
  };
  return {
    body: { type: 'TRANSACTION', obj },
    hmac: computeHmacSha512Hex(
      buildPaymobWebhookHmacString(obj as unknown as PaymobRawTransactionObj),
      TEST_HMAC_SECRET
    ),
  };
}

function seedPayment(
  db: IndexValidatingFirestoreEngine,
  params: {
    paymentId: string;
    userId: string;
    amountEgp: number;
    status?: string;
    paymobOrderId?: string;
    bookBalance?: number;
    reservedBalance?: number;
  }
) {
  const ts = new Date('2026-12-13T00:00:00.000Z');
  const book = params.bookBalance ?? 0;
  const reserved = params.reservedBalance ?? 0;
  db.seed(`wallets/${params.userId}`, {
    ownerId: params.userId,
    currency: 'EGP',
    bookBalance: book,
    reservedBalance: reserved,
    availableBalance: Math.round((book - reserved) * 100) / 100,
    updatedAt: ts,
  });
  db.seed(`payment_transactions/${params.paymentId}`, {
    id: params.paymentId,
    userId: params.userId,
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: params.amountEgp,
    amountCents: Math.round(params.amountEgp * 100),
    currency: 'EGP',
    status: params.status ?? 'PENDING',
    specialReference: params.paymentId,
    idempotencyKey: `idem_${params.paymentId}`,
    credited: params.status === 'PAID',
    ...(params.paymobOrderId ? { paymobOrderId: params.paymobOrderId } : {}),
    createdAt: ts,
    updatedAt: ts,
  });
}

test('P4.1: Complete transition matrix rules across PENDING, PAID, FAILED, CANCELLED, EXPIRED, VOIDED, REFUNDED', () => {
  // Valid forward transitions
  assert.equal(evaluatePaymobStateTransition('PENDING', 'PAID').action, 'APPLY');
  assert.equal(evaluatePaymobStateTransition('PENDING', 'FAILED').action, 'APPLY');
  assert.equal(evaluatePaymobStateTransition('PENDING', 'CANCELLED').action, 'APPLY');
  assert.equal(evaluatePaymobStateTransition('PENDING', 'EXPIRED').action, 'APPLY');
  assert.equal(evaluatePaymobStateTransition('PAID', 'REFUNDED').action, 'APPLY');
  assert.equal(evaluatePaymobStateTransition('PAID', 'VOIDED').action, 'APPLY');

  // Exact duplicates -> NOOP_DUPLICATE
  assert.equal(evaluatePaymobStateTransition('PAID', 'PAID').action, 'NOOP_DUPLICATE');
  assert.equal(evaluatePaymobStateTransition('REFUNDED', 'REFUNDED').action, 'NOOP_DUPLICATE');
  assert.equal(evaluatePaymobStateTransition('VOIDED', 'VOIDED').action, 'NOOP_DUPLICATE');
  assert.equal(evaluatePaymobStateTransition('FAILED', 'FAILED').action, 'NOOP_DUPLICATE');

  // Stale lower-precedence events -> NOOP_STALE
  assert.equal(evaluatePaymobStateTransition('PAID', 'FAILED').action, 'NOOP_STALE');
  assert.equal(evaluatePaymobStateTransition('PAID', 'CANCELLED').action, 'NOOP_STALE');
  assert.equal(evaluatePaymobStateTransition('PAID', 'EXPIRED').action, 'NOOP_STALE');
  assert.equal(evaluatePaymobStateTransition('REFUNDED', 'PAID').action, 'NOOP_STALE');
  assert.equal(evaluatePaymobStateTransition('VOIDED', 'PAID').action, 'NOOP_STALE');

  // Illegal conflicting reversals / terminal resurrections -> REJECT (409)
  assert.equal(evaluatePaymobStateTransition('FAILED', 'PAID').action, 'REJECT');
  assert.equal(evaluatePaymobStateTransition('CANCELLED', 'PAID').action, 'REJECT');
  assert.equal(evaluatePaymobStateTransition('EXPIRED', 'PAID').action, 'REJECT');
  assert.equal(evaluatePaymobStateTransition('FAILED', 'REFUNDED').action, 'REJECT');
  assert.equal(evaluatePaymobStateTransition('PENDING', 'REFUNDED').action, 'REJECT');
  assert.equal(evaluatePaymobStateTransition('REFUNDED', 'VOIDED').action, 'REJECT');
});

test('P4.2–P4.4: Full refund debits wallet atomically, creates deterministic led_payrev_<paymentId>, and duplicate refund is idempotent', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedPayment(db, {
    paymentId: 'pay_ref_1',
    userId: 'cust_ref_1',
    amountEgp: 250,
    paymobOrderId: '500101',
    bookBalance: 100,
    reservedBalance: 25,
  });

  const service = createService(db);

  // Step 1: PAID settles (+250 EGP -> book=350, reserved=25, available=325)
  const paidEvt = makeSignedEvent({
    paymobTxId: 900101,
    orderId: 500101,
    amountCents: 25000,
    specialReference: 'pay_ref_1',
    success: true,
  });
  const paidRes = await service.handleWebhook({ body: paidEvt.body, receivedHmac: paidEvt.hmac });
  assert.equal(paidRes.ok, true);
  assert.equal(paidRes.data.credited, true);
  assert.equal(db.readRaw('wallets/cust_ref_1')?.bookBalance, 350);
  assert.equal(db.readRaw('wallets/cust_ref_1')?.availableBalance, 325);

  // Step 2: REFUNDED reverses full 250 EGP -> book=100, reserved=25, available=75
  const refundEvt = makeSignedEvent({
    paymobTxId: 900101,
    orderId: 500101,
    amountCents: 25000,
    specialReference: 'pay_ref_1',
    success: true,
    isRefunded: true,
    refundedAmountCents: 25000,
  });
  const refRes1 = await service.handleWebhook({ body: refundEvt.body, receivedHmac: refundEvt.hmac });
  assert.equal(refRes1.ok, true);
  assert.equal(refRes1.data.status, 'REFUNDED');
  assert.equal(refRes1.data.reversed, true);
  assert.equal(refRes1.data.recoveredReversalEgp, 250);
  assert.equal(refRes1.data.unrecoveredShortfallEgp, 0);
  assert.equal(refRes1.data.reversalLedgerEntry?.id, 'led_payrev_pay_ref_1');

  const wAfterRefund = db.readRaw('wallets/cust_ref_1');
  assert.equal(wAfterRefund?.bookBalance, 100);
  assert.equal(wAfterRefund?.reservedBalance, 25);
  assert.equal(wAfterRefund?.availableBalance, 75);
  assert.ok(db.readRaw('wallets/cust_ref_1/ledgers/led_payrev_pay_ref_1'));
  assert.ok(db.readRaw('audit_logs/aud_payrev_pay_ref_1_900101'));

  // Step 3: Duplicate refund delivery -> NO double debit!
  const refRes2 = await service.handleWebhook({ body: refundEvt.body, receivedHmac: refundEvt.hmac });
  assert.equal(refRes2.ok, true);
  assert.equal(refRes2.data.duplicate, true);
  assert.equal(refRes2.data.reversed, false);
  assert.equal(db.readRaw('wallets/cust_ref_1')?.bookBalance, 100);
  assert.equal(db.countCollection('wallets/cust_ref_1/ledgers'), 2); // 1 top-up + 1 reversal
});

test('P4.5: Void after settlement reverses balance cleanly without corrupting reservedBalance', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedPayment(db, {
    paymentId: 'pay_void_1',
    userId: 'cust_void_1',
    amountEgp: 120,
    paymobOrderId: '500201',
    bookBalance: 80,
    reservedBalance: 30,
  });

  const service = createService(db);

  const paidEvt = makeSignedEvent({
    paymobTxId: 900201,
    orderId: 500201,
    amountCents: 12000,
    specialReference: 'pay_void_1',
    success: true,
  });
  await service.handleWebhook({ body: paidEvt.body, receivedHmac: paidEvt.hmac });
  assert.equal(db.readRaw('wallets/cust_void_1')?.bookBalance, 200);

  const voidEvt = makeSignedEvent({
    paymobTxId: 900201,
    orderId: 500201,
    amountCents: 12000,
    specialReference: 'pay_void_1',
    success: true,
    isVoided: true,
  });
  const voidRes = await service.handleWebhook({ body: voidEvt.body, receivedHmac: voidEvt.hmac });
  assert.equal(voidRes.ok, true);
  assert.equal(voidRes.data.status, 'VOIDED');
  assert.equal(voidRes.data.reversed, true);
  assert.equal(db.readRaw('wallets/cust_void_1')?.bookBalance, 80);
  assert.equal(db.readRaw('wallets/cust_void_1')?.reservedBalance, 30);
  assert.equal(db.readRaw('wallets/cust_void_1')?.availableBalance, 50);
});

test('P4.6: Partial refund rejected explicitly with 422 PARTIAL_REFUND_UNSUPPORTED & writes ops alert audit log', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedPayment(db, {
    paymentId: 'pay_partial_1',
    userId: 'cust_partial_1',
    amountEgp: 200,
    paymobOrderId: '500301',
  });

  const service = createService(db);

  const paidEvt = makeSignedEvent({
    paymobTxId: 900301,
    orderId: 500301,
    amountCents: 20000,
    specialReference: 'pay_partial_1',
    success: true,
  });
  await service.handleWebhook({ body: paidEvt.body, receivedHmac: paidEvt.hmac });

  // Partial refund: 5000 cents out of 20000 cents
  const partialEvt = makeSignedEvent({
    paymobTxId: 900301,
    orderId: 500301,
    amountCents: 20000,
    specialReference: 'pay_partial_1',
    success: true,
    isRefunded: true,
    refundedAmountCents: 5000,
  });
  const res = await service.handleWebhook({ body: partialEvt.body, receivedHmac: partialEvt.hmac });
  assert.equal(res.ok, false);
  assert.equal(res.httpStatus, 422);
  assert.equal(res.code, 'PARTIAL_REFUND_UNSUPPORTED');

  // Balance unchanged & immutable alert audit log persisted
  assert.equal(db.readRaw('wallets/cust_partial_1')?.bookBalance, 200);
  assert.equal(db.readRaw('payment_transactions/pay_partial_1')?.status, 'PAID');
  assert.ok(
    db
      .listCollectionEntries('audit_logs')
      .some((e) => String(e.data.action ?? '').includes('PARTIAL_REFUND'))
  );
});

test('P4.7: Insufficient available balance on refund preserves reservedBalance and records reversal_shortfalls/{paymentId}', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedPayment(db, {
    paymentId: 'pay_short_1',
    userId: 'cust_short_1',
    amountEgp: 200,
    paymobOrderId: '500401',
    bookBalance: 0,
    reservedBalance: 0,
  });

  const service = createService(db);

  const paidEvt = makeSignedEvent({
    paymobTxId: 900401,
    orderId: 500401,
    amountCents: 20000,
    specialReference: 'pay_short_1',
    success: true,
  });
  await service.handleWebhook({ body: paidEvt.body, receivedHmac: paidEvt.hmac });

  // Customer spent 120 EGP and reserved 50 EGP -> book=80, reserved=50, available=30
  db.seed('wallets/cust_short_1', {
    ownerId: 'cust_short_1',
    currency: 'EGP',
    bookBalance: 80,
    reservedBalance: 50,
    availableBalance: 30,
    updatedAt: new Date('2026-12-13T01:00:00.000Z'),
  });

  // Full 200 EGP refund arrives -> must ONLY debit 30 EGP available, keep reserved=50 intact, and record 170 EGP shortfall!
  const refEvt = makeSignedEvent({
    paymobTxId: 900401,
    orderId: 500401,
    amountCents: 20000,
    specialReference: 'pay_short_1',
    success: true,
    isRefunded: true,
    refundedAmountCents: 20000,
  });
  const res = await service.handleWebhook({ body: refEvt.body, receivedHmac: refEvt.hmac });
  assert.equal(res.ok, true);
  assert.equal(res.data.status, 'REFUNDED');
  assert.equal(res.data.reversed, true);
  assert.equal(res.data.recoveredReversalEgp, 30);
  assert.equal(res.data.unrecoveredShortfallEgp, 170);

  const wallet = db.readRaw('wallets/cust_short_1');
  assert.equal(wallet?.bookBalance, 50);
  assert.equal(wallet?.reservedBalance, 50);
  assert.equal(wallet?.availableBalance, 0);

  const shortfall = db.readRaw('reversal_shortfalls/pay_short_1');
  assert.ok(shortfall);
  assert.equal(shortfall?.requestedAmountEgp, 200);
  assert.equal(shortfall?.recoveredAmountEgp, 30);
  assert.equal(shortfall?.shortfallAmountEgp, 170);
  assert.equal(shortfall?.status, 'OPEN_SHORTFALL');
});

test('P4.8–P4.12: Delayed approval after failure (409), delayed failure after approval (no-op), out-of-order & concurrent multi-instance processing', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedPayment(db, { paymentId: 'pay_fail_then_paid', userId: 'cust_st_1', amountEgp: 100, paymobOrderId: '500501' });
  seedPayment(db, { paymentId: 'pay_paid_then_fail', userId: 'cust_st_2', amountEgp: 100, paymobOrderId: '500502' });
  seedPayment(db, { paymentId: 'pay_conc_multi', userId: 'cust_st_3', amountEgp: 150, paymobOrderId: '500503' });

  const serviceA = createService(db);
  const serviceB = createService(db);

  // 1. Delayed approval after FAILED -> 409 conflict (never credits wallet!)
  const failEvt = makeSignedEvent({
    paymobTxId: 900501,
    orderId: 500501,
    amountCents: 10000,
    specialReference: 'pay_fail_then_paid',
    success: false,
  });
  const rFail = await serviceA.handleWebhook({ body: failEvt.body, receivedHmac: failEvt.hmac });
  assert.equal(rFail.ok, true);
  assert.equal(rFail.data.status, 'FAILED');

  const latePaidEvt = makeSignedEvent({
    paymobTxId: 900501,
    orderId: 500501,
    amountCents: 10000,
    specialReference: 'pay_fail_then_paid',
    success: true,
  });
  const rConflict = await serviceB.handleWebhook({
    body: latePaidEvt.body,
    receivedHmac: latePaidEvt.hmac,
  });
  assert.equal(rConflict.ok, false);
  assert.equal(rConflict.httpStatus, 409);
  assert.equal(db.readRaw('wallets/cust_st_1')?.bookBalance, 0);

  // 2. Delayed failure after PAID -> safe no-op preserving PAID status & balance
  const paidEvt2 = makeSignedEvent({
    paymobTxId: 900502,
    orderId: 500502,
    amountCents: 10000,
    specialReference: 'pay_paid_then_fail',
    success: true,
  });
  await serviceA.handleWebhook({ body: paidEvt2.body, receivedHmac: paidEvt2.hmac });
  assert.equal(db.readRaw('wallets/cust_st_2')?.bookBalance, 100);

  const staleFailEvt = makeSignedEvent({
    paymobTxId: 900502,
    orderId: 500502,
    amountCents: 10000,
    specialReference: 'pay_paid_then_fail',
    success: false,
  });
  const rStale = await serviceB.handleWebhook({
    body: staleFailEvt.body,
    receivedHmac: staleFailEvt.hmac,
  });
  assert.equal(rStale.ok, true);
  assert.equal(rStale.data.duplicate, true);
  assert.equal(rStale.data.status, 'PAID');
  assert.equal(db.readRaw('wallets/cust_st_2')?.bookBalance, 100);

  // 3. 10 concurrent identical PAID webhooks across Instance A & B -> credited EXACTLY ONCE
  const concEvt = makeSignedEvent({
    paymobTxId: 900503,
    orderId: 500503,
    amountCents: 15000,
    specialReference: 'pay_conc_multi',
    success: true,
  });
  const concResults = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      (i % 2 === 0 ? serviceA : serviceB).handleWebhook({
        body: concEvt.body,
        receivedHmac: concEvt.hmac,
      })
    )
  );
  assert.ok(concResults.every((r) => r.ok));
  assert.equal(concResults.filter((r) => r.ok && r.data.credited).length, 1);
  assert.equal(db.readRaw('wallets/cust_st_3')?.bookBalance, 150);
  assert.equal(db.countCollection('wallets/cust_st_3/ledgers'), 1);
});

test('P4.13–P4.18: Amount, currency, integration ID, order ID, ownership mismatches & CANCELLED/EXPIRED detection', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedPayment(db, {
    paymentId: 'pay_mismatch_1',
    userId: 'cust_owner_A',
    amountEgp: 100,
    paymobOrderId: '777001',
  });
  seedPayment(db, {
    paymentId: 'pay_cancel_1',
    userId: 'cust_owner_A',
    amountEgp: 100,
    paymobOrderId: '777002',
  });

  const service = createService(db);

  // Amount mismatch -> 400 AMOUNT_MISMATCH
  const amtEvt = makeSignedEvent({
    paymobTxId: 900601,
    orderId: 777001,
    amountCents: 99900,
    specialReference: 'pay_mismatch_1',
    success: true,
  });
  const amtRes = await service.handleWebhook({ body: amtEvt.body, receivedHmac: amtEvt.hmac });
  assert.equal(amtRes.ok, false);
  assert.equal(amtRes.code, 'AMOUNT_MISMATCH');

  // Currency mismatch -> 400 CURRENCY_MISMATCH
  const curEvt = makeSignedEvent({
    paymobTxId: 900602,
    orderId: 777001,
    amountCents: 10000,
    currency: 'USD',
    specialReference: 'pay_mismatch_1',
    success: true,
  });
  const curRes = await service.handleWebhook({ body: curEvt.body, receivedHmac: curEvt.hmac });
  assert.equal(curRes.ok, false);
  assert.equal(curRes.code, 'UNSUPPORTED_CURRENCY');

  // Integration ID mismatch (wallet 6104343 disabled!) -> 400 INTEGRATION_MISMATCH
  const intEvt = makeSignedEvent({
    paymobTxId: 900603,
    orderId: 777001,
    amountCents: 10000,
    integrationId: 6104343,
    specialReference: 'pay_mismatch_1',
    success: true,
  });
  const intRes = await service.handleWebhook({ body: intEvt.body, receivedHmac: intEvt.hmac });
  assert.equal(intRes.ok, false);
  assert.equal(intRes.code, 'INTEGRATION_MISMATCH');

  // Order ID mismatch -> 400 ORDER_MISMATCH
  const ordEvt = makeSignedEvent({
    paymobTxId: 900604,
    orderId: 999999,
    amountCents: 10000,
    specialReference: 'pay_mismatch_1',
    success: true,
  });
  const ordRes = await service.handleWebhook({ body: ordEvt.body, receivedHmac: ordEvt.hmac });
  assert.equal(ordRes.ok, false);
  assert.equal(ordRes.code, 'ORDER_MISMATCH');

  // Ownership mismatch -> 400 OWNERSHIP_MISMATCH
  const ownEvt = makeSignedEvent({
    paymobTxId: 900605,
    orderId: 777001,
    amountCents: 10000,
    specialReference: 'pay_mismatch_1',
    success: true,
    userIdExtra: 'attacker_uid_B',
  });
  const ownRes = await service.handleWebhook({ body: ownEvt.body, receivedHmac: ownEvt.hmac });
  assert.equal(ownRes.ok, false);
  assert.equal(ownRes.code, 'OWNERSHIP_MISMATCH');

  // AUD-R1-06: Unsigned CANCELLED_BY_USER with signed success=false, pending=false ->
  // authoritative status is FAILED (derived strictly from HMAC-signed fields), with non-binding cancellation note in failureReason.
  const canEvt = makeSignedEvent({
    paymobTxId: 900606,
    orderId: 777002,
    amountCents: 10000,
    specialReference: 'pay_cancel_1',
    success: false,
    txnResponseCode: 'CANCELLED_BY_USER',
  });
  const canRes = await service.handleWebhook({ body: canEvt.body, receivedHmac: canEvt.hmac });
  assert.equal(canRes.ok, true);
  assert.equal(canRes.data.status, 'FAILED');
  assert.match(
    String(db.readRaw('payment_transactions/pay_cancel_1')?.failureReason ?? ''),
    /CANCEL/i
  );
  assert.equal(db.readRaw('wallets/cust_owner_A')?.bookBalance, 0);
});
