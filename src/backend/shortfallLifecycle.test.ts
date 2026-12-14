import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { FirestorePaymobPersistenceAdapter } from './firestorePaymobAdapter.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { createAdminRouter, ProfileReviewAdminService } from './profileReviewAdmin.ts';
import { createLocalDevActorResolver } from './firebaseAdminAuth.ts';
import {
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  PaymobPaymentService,
  type PaymobRawTransactionObj,
} from './paymob.ts';
import { FOUNDER_SUPER_ADMIN_EMAIL } from '../domain/profileReview.ts';

const TEST_HMAC = 'TEST_SHORTFALL_LIFECYCLE_HMAC_SECRET';
const TEST_ENV: Record<string, string> = {
  PAYMOB_SANDBOX_MODE: 'true',
  PAYMOB_SECRET_KEY: 'egy_sk_test_000000000000',
  PAYMOB_PUBLIC_KEY: 'egy_pk_test_000000000000',
  PAYMOB_HMAC_SECRET: TEST_HMAC,
  PAYMOB_CARD_INTEGRATION_ID: '5900404',
  PAYMOB_CARD_ENABLED: 'true',
  PAYMOB_BASE_URL: 'https://accept.paymob.com',
  APP_URL: 'https://example.local',
};

function signedTxEvent(params: {
  paymobTxId: number;
  orderId: number;
  amountCents: number;
  specialReference: string;
  success: boolean;
  isRefunded?: boolean;
  isVoided?: boolean;
  refundedAmountCents?: number;
}) {
  const obj: Record<string, unknown> = {
    id: params.paymobTxId,
    amount_cents: params.amountCents,
    created_at: '2026-12-13T08:00:00.000Z',
    currency: 'EGP',
    error_occured: !params.success,
    has_parent_transaction: false,
    integration_id: 5900404,
    is_3d_secure: true,
    is_auth: false,
    is_capture: true,
    is_refunded: Boolean(params.isRefunded),
    is_standalone_payment: true,
    is_voided: Boolean(params.isVoided),
    order: { id: params.orderId, merchant_order_id: params.specialReference },
    owner: 55555,
    pending: false,
    source_data: { pan: '2346', sub_type: 'MasterCard', type: 'card' },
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
  return {
    body: { type: 'TRANSACTION', obj },
    hmac: computeHmacSha512Hex(
      buildPaymobWebhookHmacString(obj as unknown as PaymobRawTransactionObj),
      TEST_HMAC
    ),
  };
}

function seedAdminSetup(db: IndexValidatingFirestoreEngine) {
  const ts = new Date('2026-12-13T00:00:00.000Z');
  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'admin_ops',
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
    transferCount: 0,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/admin_ops', {
    uid: 'admin_ops',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    grantedAt: ts,
  });
  db.seed('admins/uid_reviewer_1', {
    uid: 'uid_reviewer_1',
    email: 'reviewer1@sanayee.eg',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    grantedAt: ts,
  });
  db.seed('users/uid_reviewer_1', {
    uid: 'uid_reviewer_1',
    displayName: 'Reviewer One',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    createdAt: ts,
    updatedAt: ts,
  });
}

async function httpJson(
  baseUrl: string,
  routePath: string,
  options: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: unknown } = {}
) {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method: options.method ?? 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers ?? {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

test('Phase 4: Complete shortfall creation, partial/full recovery, reservedBalance protection, idempotency, and HTTP RBAC', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedAdminSetup(db);
  const ts = new Date('2026-12-13T00:00:00.000Z');

  // Seed customer wallet with 150 EGP: 50 EGP reserved (untouchable), 100 EGP available
  db.seed('users/cust_sf_1', {
    uid: 'cust_sf_1',
    displayName: 'Shortfall Customer',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('wallets/cust_sf_1', {
    ownerId: 'cust_sf_1',
    currency: 'EGP',
    bookBalance: 150,
    reservedBalance: 50,
    availableBalance: 100,
    updatedAt: ts,
  });
  // Payment of 200 EGP was already PAID earlier, customer spent/reserved part of it -> only 100 EGP available!
  db.seed('payment_transactions/pay_sf_200', {
    id: 'pay_sf_200',
    userId: 'cust_sf_1',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 200,
    amountCents: 20000,
    currency: 'EGP',
    status: 'PAID',
    specialReference: 'pay_sf_200',
    paymobOrderId: '99100',
    idempotencyKey: 'idem_sf_200',
    credited: true,
    createdAt: ts,
    updatedAt: ts,
  });

  const paymobService = new PaymobPaymentService({
    envSource: () => TEST_ENV,
    persistence: new FirestorePaymobPersistenceAdapter({ db }),
  });

  // 1. Partial Paymob refund remains explicitly blocked with 422 PARTIAL_REFUND_UNSUPPORTED
  const partialEvt = signedTxEvent({
    paymobTxId: 777001,
    orderId: 99100,
    amountCents: 20000,
    specialReference: 'pay_sf_200',
    success: true,
    isRefunded: true,
    refundedAmountCents: 5000,
  });
  const partialRes = await paymobService.handleWebhook({
    body: partialEvt.body,
    receivedHmac: partialEvt.hmac,
  });
  assert.equal(partialRes.ok, false);
  if (!partialRes.ok) {
    assert.equal(partialRes.httpStatus, 422);
    assert.equal(partialRes.code, 'PARTIAL_REFUND_UNSUPPORTED');
  }

  // 2. Full refund reverses 100 EGP availableBalance, leaves 50 EGP reservedBalance intact, creates 100 EGP shortfall
  const fullRefundEvt = signedTxEvent({
    paymobTxId: 777002,
    orderId: 99100,
    amountCents: 20000,
    specialReference: 'pay_sf_200',
    success: true,
    isRefunded: true,
    refundedAmountCents: 20000,
  });
  const refundRes = await paymobService.handleWebhook({
    body: fullRefundEvt.body,
    receivedHmac: fullRefundEvt.hmac,
  });
  assert.equal(refundRes.ok, true);
  if (!refundRes.ok) return;
  assert.equal(refundRes.data.recoveredReversalEgp, 100);
  assert.equal(refundRes.data.unrecoveredShortfallEgp, 100);

  assert.equal(db.readRaw('wallets/cust_sf_1')?.bookBalance, 50);
  assert.equal(db.readRaw('wallets/cust_sf_1')?.reservedBalance, 50);
  assert.equal(db.readRaw('wallets/cust_sf_1')?.availableBalance, 0);

  const initialShortfall = db.readRaw('reversal_shortfalls/pay_sf_200');
  assert.ok(initialShortfall);
  assert.equal(initialShortfall?.status, 'OPEN_SHORTFALL');
  assert.equal(initialShortfall?.originalAmountEgp, 200);
  assert.equal(initialShortfall?.reversedAmountEgp, 200);
  assert.equal(initialShortfall?.recoveredAmountEgp, 100);
  assert.equal(initialShortfall?.outstandingAmountEgp, 100);
  assert.equal(initialShortfall?.closedAt, null);
  assert.equal(initialShortfall?.closedBy, null);

  // Set up Admin HTTP server
  const adapter = new FirestoreProfileReviewPersistenceAdapter({ db });
  const adminService = new ProfileReviewAdminService({ persistence: adapter });
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminRouter(adminService, { resolveActor: createLocalDevActorResolver() })
  );
  const server = await new Promise<ReturnType<typeof app.listen>>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const adminHeaders = {
    'x-actor-uid': 'admin_ops',
    'x-actor-email': FOUNDER_SUPER_ADMIN_EMAIL,
    'x-actor-email-verified': 'true',
  };
  const reviewerHeaders = {
    'x-actor-uid': 'uid_reviewer_1',
    'x-actor-email': 'reviewer1@sanayee.eg',
    'x-actor-email-verified': 'true',
  };

  try {
    // 3. PROFILE_REVIEW_ADMIN is DENIED (403) and unauthenticated is DENIED (401)
    const unauth = await httpJson(
      baseUrl,
      '/api/admin/reversals/shortfalls/pay_sf_200/reconcile',
      {
        method: 'POST',
        body: { recoveryAmountEgp: 10, recoverySource: 'EXTERNAL_SETTLEMENT', idempotencyKey: 'x1' },
      }
    );
    assert.equal(unauth.status, 401);

    const reviewerDenied = await httpJson(
      baseUrl,
      '/api/admin/reversals/shortfalls/pay_sf_200/reconcile',
      {
        method: 'POST',
        headers: reviewerHeaders,
        body: { recoveryAmountEgp: 10, recoverySource: 'EXTERNAL_SETTLEMENT', idempotencyKey: 'x2' },
      }
    );
    assert.equal(reviewerDenied.status, 403);

    // 4. Attempting WALLET_DEBIT when availableBalance == 0 (while reservedBalance == 50!) -> MUST fail 400
    const invadeReservedAttempt = await httpJson(
      baseUrl,
      '/api/admin/reversals/shortfalls/pay_sf_200/reconcile',
      {
        method: 'POST',
        headers: adminHeaders,
        body: {
          recoveryAmountEgp: 25,
          recoverySource: 'WALLET_DEBIT',
          idempotencyKey: 'sf_invade_blocked',
        },
      }
    );
    assert.equal(invadeReservedAttempt.status, 400);
    assert.equal(invadeReservedAttempt.json.code, 'INSUFFICIENT_AVAILABLE_BALANCE');
    assert.equal(db.readRaw('wallets/cust_sf_1')?.reservedBalance, 50);

    // 5. Credit 60 EGP availableBalance to customer wallet, then recover 60 EGP via WALLET_DEBIT -> PARTIALLY_RECOVERED
    const topupRes = await adminService.adjustWallet({
      actor: { uid: 'admin_ops', email: FOUNDER_SUPER_ADMIN_EMAIL, emailVerified: true },
      userId: 'cust_sf_1',
      amountEgp: 60,
      idempotencyKey: 'topup_for_shortfall_1',
      reason: 'Customer subsequent top-up',
    });
    assert.equal(topupRes.ok, true);

    const partialWalletRec = await httpJson(
      baseUrl,
      '/api/admin/reversals/shortfalls/pay_sf_200/reconcile',
      {
        method: 'POST',
        headers: adminHeaders,
        body: {
          recoveryAmountEgp: 60,
          recoverySource: 'WALLET_DEBIT',
          idempotencyKey: 'sf_rec_step_1',
          note: 'Recovered 60 EGP from wallet availableBalance',
        },
      }
    );
    assert.equal(partialWalletRec.status, 200);
    assert.equal(partialWalletRec.json.status, 'PARTIALLY_RECOVERED');
    assert.equal(partialWalletRec.json.recoveredAmountEgp, 160);
    assert.equal(partialWalletRec.json.outstandingAmountEgp, 40);
    assert.equal(db.readRaw('wallets/cust_sf_1')?.reservedBalance, 50);
    assert.equal(db.readRaw('wallets/cust_sf_1')?.availableBalance, 0);

    // 6. Idempotent replay with identical key & payload -> 200 duplicate: true (zero extra debit)
    const replayStep1 = await httpJson(
      baseUrl,
      '/api/admin/reversals/shortfalls/pay_sf_200/reconcile',
      {
        method: 'POST',
        headers: adminHeaders,
        body: {
          recoveryAmountEgp: 60,
          recoverySource: 'WALLET_DEBIT',
          idempotencyKey: 'sf_rec_step_1',
        },
      }
    );
    assert.equal(replayStep1.status, 200);
    assert.equal(replayStep1.json.duplicate, true);
    assert.equal(replayStep1.json.appliedRecoveryEgp, 0);

    // 7. Conflicting idempotency key with different payload -> 409 IDEMPOTENCY_KEY_CONFLICT
    const conflictStep1 = await httpJson(
      baseUrl,
      '/api/admin/reversals/shortfalls/pay_sf_200/reconcile',
      {
        method: 'POST',
        headers: adminHeaders,
        body: {
          recoveryAmountEgp: 40,
          recoverySource: 'EXTERNAL_SETTLEMENT',
          idempotencyKey: 'sf_rec_step_1',
        },
      }
    );
    assert.equal(conflictStep1.status, 409);
    assert.equal(conflictStep1.json.code, 'IDEMPOTENCY_KEY_CONFLICT');

    // 8. Over-recovery attempt (50 > 40 outstanding) -> 400 OVER_RECOVERY_FORBIDDEN
    const overRecover = await httpJson(
      baseUrl,
      '/api/admin/reversals/shortfalls/pay_sf_200/reconcile',
      {
        method: 'POST',
        headers: adminHeaders,
        body: {
          recoveryAmountEgp: 50,
          recoverySource: 'EXTERNAL_SETTLEMENT',
          idempotencyKey: 'sf_over_1',
        },
      }
    );
    assert.equal(overRecover.status, 400);
    assert.equal(overRecover.json.code, 'OVER_RECOVERY_FORBIDDEN');

    // 9. Recover remaining 40 EGP via EXTERNAL_SETTLEMENT -> status: RECOVERED, closedAt & closedBy set
    const finalExtRec = await httpJson(
      baseUrl,
      '/api/admin/payments/shortfalls/pay_sf_200/reconcile',
      {
        method: 'POST',
        headers: adminHeaders,
        body: {
          recoveryAmountEgp: 40,
          recoverySource: 'EXTERNAL_SETTLEMENT',
          idempotencyKey: 'sf_rec_step_2',
          note: 'Settled remaining 40 EGP externally',
        },
      }
    );
    assert.equal(finalExtRec.status, 200);
    assert.equal(finalExtRec.json.status, 'RECOVERED');
    assert.equal(finalExtRec.json.recoveredAmountEgp, 200);
    assert.equal(finalExtRec.json.outstandingAmountEgp, 0);
    assert.ok(finalExtRec.json.closedAt);

    const closedDoc = db.readRaw('reversal_shortfalls/pay_sf_200');
    assert.equal(closedDoc?.status, 'RECOVERED');
    assert.equal(closedDoc?.closedBy, 'admin_ops');
    assert.ok(closedDoc?.closedAt);
    assert.equal(db.countCollection('reversal_shortfalls/pay_sf_200/recoveries'), 2);

    // 10. Post-RECOVERED additional recovery attempt -> 409 SHORTFALL_ALREADY_RECOVERED
    const afterClosed = await httpJson(
      baseUrl,
      '/api/admin/reversals/shortfalls/pay_sf_200/reconcile',
      {
        method: 'POST',
        headers: adminHeaders,
        body: {
          recoveryAmountEgp: 1,
          recoverySource: 'EXTERNAL_SETTLEMENT',
          idempotencyKey: 'sf_rec_after_closed',
        },
      }
    );
    assert.equal(afterClosed.status, 409);
    assert.equal(afterClosed.json.code, 'SHORTFALL_ALREADY_RECOVERED');
  } finally {
    await new Promise<void>((r, rej) => server.close((e) => (e ? rej(e) : r())));
  }
});
