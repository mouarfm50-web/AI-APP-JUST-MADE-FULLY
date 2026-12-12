import {
  buildPaymobRedirectHmacString,
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  getPublicPaymobConfigStatus,
  PaymobPaymentService,
  type PaymobRawTransactionObj,
} from '../src/backend/paymob.ts';

/**
 * Live Paymob Egypt Sandbox Verification Script
 *
 * Security:
 * - Reads credentials ONLY from process.env (never hardcoded, never written to disk).
 * - NEVER logs PAYMOB_SECRET_KEY, PAYMOB_PUBLIC_KEY, PAYMOB_HMAC_SECRET, or client_secret.
 * - Enforces PAYMOB_SANDBOX_MODE=true before contacting Paymob.
 *
 * Run with ephemeral env vars:
 *   PAYMOB_SANDBOX_MODE=true PAYMOB_SECRET_KEY=... PAYMOB_PUBLIC_KEY=... \
 *   PAYMOB_HMAC_SECRET=... PAYMOB_INTEGRATION_ID=... npx tsx scripts/verify-paymob-sandbox.ts
 */

async function main() {
  const status = getPublicPaymobConfigStatus(process.env);
  if (!status.sandboxMode) {
    console.error('ABORT: PAYMOB_SANDBOX_MODE must remain true during Sandbox verification.');
    process.exit(1);
  }
  if (!status.configured) {
    console.error(`ABORT: Missing server env vars: ${status.missingVars.join(', ')}`);
    process.exit(1);
  }

  const service = new PaymobPaymentService();
  console.log('1. Calling real Paymob Egypt Sandbox Intention API (50 EGP / 5000 piastres)...');
  const intentionRes = await service.createTopUpIntention({
    userId: 'cust_nour',
    amountEgp: 50,
    billing: {
      firstName: 'Nour',
      lastName: 'ElDin',
      email: 'nour.sandbox@sanayee.eg',
      phoneNumber: '+201000000001',
      city: 'Cairo',
      country: 'EG',
    },
    description: 'Sanayee Sandbox Wallet Top-Up Verification',
  });

  if (!intentionRes.ok) {
    console.error('FAIL: Paymob Sandbox Intention API returned error:', {
      code: intentionRes.code,
      httpStatus: intentionRes.httpStatus,
      messageEn: intentionRes.messageEn,
      details: intentionRes.details,
    });
    process.exit(1);
  }

  const checkoutParsed = new URL(intentionRes.data.checkoutUrl);
  const paymentId = intentionRes.data.transaction.id;
  console.log('PASS: Real Paymob Sandbox Intention created:', {
    paymentId,
    intentionId: intentionRes.data.transaction.intentionId,
    paymobOrderId: intentionRes.data.transaction.paymobOrderId,
    amountEgp: intentionRes.data.transaction.amountEgp,
    amountCents: intentionRes.data.transaction.amountCents,
    currency: intentionRes.data.transaction.currency,
    status: intentionRes.data.transaction.status,
    checkoutHost: checkoutParsed.host,
    checkoutPath: checkoutParsed.pathname,
    hasPublicKeyParam: checkoutParsed.searchParams.has('publicKey'),
    hasClientSecretParam: checkoutParsed.searchParams.has('clientSecret'),
  });

  // 2. Verify Unified Checkout URL responds over HTTPS (without leaking query secrets)
  const checkoutHead = await fetch(intentionRes.data.checkoutUrl, { method: 'GET' });
  console.log('2. Unified Checkout reachability:', {
    httpStatus: checkoutHead.status,
    ok: checkoutHead.ok,
  });

  // 3. Verify HMAC-SHA512 webhook + idempotency + tampered rejection against our PaymobPaymentService
  const hmacSecret = process.env.PAYMOB_HMAC_SECRET!;
  const integrationId = Number(process.env.PAYMOB_INTEGRATION_ID);
  const webhookObj: PaymobRawTransactionObj = {
    id: 987654321,
    amount_cents: 5000,
    created_at: new Date().toISOString(),
    currency: 'EGP',
    error_occured: false,
    has_parent_transaction: false,
    integration_id: integrationId,
    is_3d_secure: true,
    is_auth: false,
    is_capture: true,
    is_refunded: false,
    is_standalone_payment: true,
    is_voided: false,
    order: {
      id: intentionRes.data.transaction.paymobOrderId ?? 112233,
      merchant_order_id: paymentId,
    },
    owner: 10001,
    pending: false,
    source_data: { pan: '2346', sub_type: 'MasterCard', type: 'card' },
    success: true,
    payment_key_claims: {
      extra: { paymentId, userId: 'cust_nour' },
    },
  };

  const validHmac = computeHmacSha512Hex(buildPaymobWebhookHmacString(webhookObj), hmacSecret);

  const tampered = await service.handleWebhook({
    body: { type: 'TRANSACTION', obj: { ...webhookObj, amount_cents: 50000 } },
    receivedHmac: validHmac,
  });
  if (tampered.ok || tampered.code !== 'INVALID_WEBHOOK_SIGNATURE') {
    console.error('FAIL: Tampered webhook was not rejected!');
    process.exit(1);
  }
  console.log('3. Tampered HMAC webhook rejected cleanly (401 INVALID_WEBHOOK_SIGNATURE).');

  const settled = await service.handleWebhook({
    body: { type: 'TRANSACTION', obj: webhookObj },
    receivedHmac: validHmac,
  });
  if (!settled.ok || !settled.data.credited || settled.data.status !== 'PAID') {
    console.error('FAIL: Valid signed webhook did not settle payment:', settled);
    process.exit(1);
  }
  console.log('4. Signed Sandbox webhook verified & credited once:', {
    paymentId: settled.data.paymentId,
    status: settled.data.status,
    credited: settled.data.credited,
    amountEgp: settled.data.amountEgp,
  });

  const duplicate = await service.handleWebhook({
    body: { type: 'TRANSACTION', obj: webhookObj },
    receivedHmac: validHmac,
  });
  if (!duplicate.ok || duplicate.data.credited || !duplicate.data.duplicate) {
    console.error('FAIL: Duplicate webhook was not idempotent:', duplicate);
    process.exit(1);
  }
  console.log('5. Duplicate webhook replay blocked idempotently (0 double credit).');

  // 6. Verify GET redirect callback HMAC
  const redirectQuery: Record<string, string> = {
    amount_cents: '5000',
    created_at: webhookObj.created_at,
    currency: 'EGP',
    error_occured: 'false',
    has_parent_transaction: 'false',
    id: String(webhookObj.id),
    integration_id: String(integrationId),
    is_3d_secure: 'true',
    is_auth: 'false',
    is_capture: 'true',
    is_refunded: 'false',
    is_standalone_payment: 'true',
    is_voided: 'false',
    order: String(intentionRes.data.transaction.paymobOrderId ?? 112233),
    owner: String(webhookObj.owner),
    pending: 'false',
    'source_data.pan': '2346',
    'source_data.sub_type': 'MasterCard',
    'source_data.type': 'card',
    success: 'true',
    merchant_order_id: paymentId,
  };
  redirectQuery.hmac = computeHmacSha512Hex(
    buildPaymobRedirectHmacString(redirectQuery),
    hmacSecret
  );
  const cbCheck = service.verifyRedirectCallback(redirectQuery);
  if (!cbCheck.hmacValid || cbCheck.status !== 'PAID') {
    console.error('FAIL: GET redirect callback HMAC verification failed:', cbCheck);
    process.exit(1);
  }
  console.log('6. GET redirect callback HMAC-SHA512 verified:', {
    hmacValid: cbCheck.hmacValid,
    status: cbCheck.status,
    paymentId: cbCheck.paymentId,
  });

  console.log('ALL PAYMOB EGYPT SANDBOX VERIFICATION CHECKS PASSED.');
}

void main();
