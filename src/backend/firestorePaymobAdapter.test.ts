import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  FirestorePaymobPersistenceAdapter,
  createLazyFirestoreAdapterFromEnv,
  resolveFirestoreRuntimeTarget,
  toFirestorePaymentTransactionDoc,
  type FirestoreClientLike,
  type FirestoreDocRefLike,
  type FirestoreDocSnapshotLike,
  type FirestoreTransactionLike,
} from './firestorePaymobAdapter.ts';
import {
  PaymobPaymentService,
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  type PaymobRawTransactionObj,
} from './paymob.ts';
import { createWebhookOnlyApp } from '../../server.ts';

/**
 * Faithful in-memory transactional Firestore simulator for deterministic unit tests:
 * - Enforces Firestore's strict "all reads before any writes" transaction invariant.
 * - Serializes commits with snapshot isolation so concurrent webhook races behave like real Firestore.
 * - Captures raw stored documents for schema compliance verification against `firebase-blueprint.json`.
 */
class MockTransactionalFirestore implements FirestoreClientLike {
  readonly store = new Map<string, Record<string, unknown>>();
  txAttempts = 0;
  writeCount = 0;
  private commitChain: Promise<void> = Promise.resolve();

  private cloneDoc(doc: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(doc)) {
      if (v instanceof Date) {
        out[k] = new Date(v.getTime());
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = this.cloneDoc(v as Record<string, unknown>);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  seed(docPath: string, data: Record<string, unknown>): void {
    this.store.set(docPath, this.cloneDoc(data));
  }

  readRaw(docPath: string): Record<string, unknown> | undefined {
    const found = this.store.get(docPath);
    return found ? this.cloneDoc(found) : undefined;
  }

  doc(documentPath: string): FirestoreDocRefLike {
    const parts = documentPath.split('/').filter(Boolean);
    const id = parts[parts.length - 1] ?? '';
    return {
      id,
      path: documentPath,
      get: async (): Promise<FirestoreDocSnapshotLike> => {
        const existing = this.store.get(documentPath);
        return {
          exists: Boolean(existing),
          id,
          data: () => (existing ? this.cloneDoc(existing) : undefined),
        };
      },
      set: async (data: Record<string, unknown>, options?: { merge?: boolean }) => {
        const prev = options?.merge ? this.store.get(documentPath) ?? {} : {};
        this.store.set(documentPath, this.cloneDoc({ ...prev, ...data }));
        this.writeCount += 1;
      },
    };
  }

  async runTransaction<T>(
    updateFunction: (tx: FirestoreTransactionLike) => Promise<T>
  ): Promise<T> {
    // Serialize transaction execution cleanly to emulate Firestore atomic optimistic locking
    const prior = this.commitChain;
    let release!: () => void;
    this.commitChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;

    try {
      this.txAttempts += 1;
      let hasWritten = false;
      const pendingWrites: Array<{ path: string; data: Record<string, unknown>; merge: boolean }> = [];

      const tx: FirestoreTransactionLike = {
        get: async (ref: FirestoreDocRefLike): Promise<FirestoreDocSnapshotLike> => {
          if (hasWritten) {
            throw new Error(
              'FIRESTORE_TRANSACTION_RULE_VIOLATION: All reads must be executed before any writes.'
            );
          }
          const existing = this.store.get(ref.path);
          return {
            exists: Boolean(existing),
            id: ref.id,
            data: () => (existing ? this.cloneDoc(existing) : undefined),
          };
        },
        set: (
          ref: FirestoreDocRefLike,
          data: Record<string, unknown>,
          options?: { merge?: boolean }
        ) => {
          hasWritten = true;
          pendingWrites.push({
            path: ref.path,
            data: this.cloneDoc(data),
            merge: Boolean(options?.merge),
          });
          return tx;
        },
      };

      const result = await updateFunction(tx);
      for (const w of pendingWrites) {
        const prev = w.merge ? this.store.get(w.path) ?? {} : {};
        this.store.set(w.path, this.cloneDoc({ ...prev, ...w.data }));
        this.writeCount += 1;
      }
      return result;
    } finally {
      release();
    }
  }
}

const SYNTHETIC_SANDBOX_ENV: Record<string, string> = {
  PAYMOB_SECRET_KEY: 'egy_sk_test_synthetic_firestore_adapter_00000000',
  PAYMOB_PUBLIC_KEY: 'egy_pk_test_synthetic_firestore_adapter_00000000',
  PAYMOB_HMAC_SECRET: 'SYNTHETIC_FIRESTORE_ADAPTER_HMAC_HEX_99887766',
  PAYMOB_CARD_INTEGRATION_ID: '5900404',
  PAYMOB_CARD_ENABLED: 'true',
  PAYMOB_WALLET_INTEGRATION_ID: '6104343',
  PAYMOB_WALLET_ENABLED: 'false',
  PAYMOB_SANDBOX_MODE: 'true',
  PAYMOB_BASE_URL: 'https://accept.paymob.com',
  APP_URL: 'https://sandbox.sanayee.example',
};

function makeSignedWebhook(
  overrides: Partial<PaymobRawTransactionObj> = {}
): { body: { type: string; obj: PaymobRawTransactionObj }; hmac: string } {
  const obj: PaymobRawTransactionObj = {
    id: 593990001,
    amount_cents: 10000,
    created_at: '2026-12-13T00:00:00.000Z',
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
    order: { id: 676990001, merchant_order_id: 'pay_test_fs_1' },
    owner: 1226185,
    pending: false,
    source_data: { pan: '2346', sub_type: 'MasterCard', type: 'card' },
    success: true,
    data: { message: 'Approved' },
    ...overrides,
  };
  const hmac = computeHmacSha512Hex(
    buildPaymobWebhookHmacString(obj),
    SYNTHETIC_SANDBOX_ENV.PAYMOB_HMAC_SECRET
  );
  return { body: { type: 'TRANSACTION', obj }, hmac };
}

test('Stateless Cloud Run settlement: Instance A creates PENDING intention in Firestore -> stateless Instance B settles PAID atomically while preserving reservedBalance', async () => {
  const mockDb = new MockTransactionalFirestore();
  // Seed existing customer wallet with active Match Fee reservation (book=130, reserved=20, available=110)
  mockDb.seed('wallets/cust_nour', {
    ownerId: 'cust_nour',
    currency: 'EGP',
    bookBalance: 130,
    reservedBalance: 20,
    availableBalance: 110,
    updatedAt: new Date('2026-12-12T10:00:00.000Z'),
  });
  // Seed separate provider wallet to verify strict account isolation
  mockDb.seed('wallets/prov_hassan', {
    ownerId: 'prov_hassan',
    currency: 'EGP',
    bookBalance: 200,
    reservedBalance: 0,
    availableBalance: 200,
    updatedAt: new Date('2026-12-12T10:00:00.000Z'),
  });

  const adapterA = new FirestorePaymobPersistenceAdapter({ db: mockDb });
  const mockPaymobFetch = (async () =>
    new Response(
      JSON.stringify({
        id: 'pi_test_fs_001',
        client_secret: 'egy_csk_test_fs_secret_1',
        intention_order_id: 676990001,
      }),
      { status: 201, headers: { 'Content-Type': 'application/json' } }
    )) as typeof fetch;

  // Instance A (app server) creates PENDING intention and persists to Firestore
  const instanceA = new PaymobPaymentService({
    persistence: adapterA,
    fetchImpl: mockPaymobFetch,
    envSource: () => SYNTHETIC_SANDBOX_ENV,
  });
  const initRes = await instanceA.createTopUpIntention(
    { userId: 'cust_nour', amountEgp: 100 },
    '2026-12-13T00:01:00.000Z'
  );
  assert.equal(initRes.ok, true);
  if (!initRes.ok) return;
  const paymentId = initRes.data.transaction.id;

  const storedPending = mockDb.readRaw(`payment_transactions/${paymentId}`);
  assert.ok(storedPending);
  assert.equal(storedPending.status, 'PENDING');
  assert.equal(storedPending.credited, false);
  // PENDING transactions persist checkoutUrl & integrationIdUsed for multi-instance recovery
  assert.equal(typeof storedPending.checkoutUrl, 'string');
  assert.ok(String(storedPending.checkoutUrl).includes('unifiedcheckout'));
  assert.equal(storedPending.integrationIdUsed, '5900404');

  // Instance B (separate stateless Cloud Run WEBHOOK_ONLY_MODE container with empty RAM)
  const adapterB = new FirestorePaymobPersistenceAdapter({ db: mockDb });
  const instanceB = new PaymobPaymentService({
    persistence: adapterB,
    envSource: () => SYNTHETIC_SANDBOX_ENV,
  });
  const appB = createWebhookOnlyApp(instanceB);
  const server = appB.listen(0, '127.0.0.1');

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', () => resolve());
      server.once('error', reject);
    });
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // Verify /healthz reports firestore persistence cleanly without leaking secrets
    const healthRes = await fetch(`${base}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.persistence, 'firestore');
    assert.equal(healthJson.mode, 'SANDBOX');
    assert.equal('secretKey' in healthJson, false);

    // Send verified PAID webhook to stateless Instance B (note: NO extra userId needed because Firestore has payment_transactions/{paymentId}!)
    const { body, hmac } = makeSignedWebhook({
      id: 593990001,
      amount_cents: 10000,
      order: { id: 676990001, merchant_order_id: paymentId },
    });
    const whRes = await fetch(`${base}/api/payments/paymob/webhook?hmac=${hmac}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(whRes.status, 200);
    const whJson = (await whRes.json()) as {
      status: string;
      credited: boolean;
      duplicate: boolean;
      ledgerEntryId: string;
    };
    assert.equal(whJson.status, 'PAID');
    assert.equal(whJson.credited, true);
    assert.equal(whJson.duplicate, false);
    assert.equal(whJson.ledgerEntryId, 'led_paymob_593990001');

    // Verify Firestore documents after atomic commit
    const settledTx = mockDb.readRaw(`payment_transactions/${paymentId}`)!;
    assert.equal(settledTx.status, 'PAID');
    assert.equal(settledTx.credited, true);
    assert.equal(settledTx.ledgerEntryId, 'led_paymob_593990001');
    assert.equal(settledTx.paymobTransactionId, '593990001');
    assert.equal('checkoutUrl' in settledTx, false);
    assert.equal(settledTx.integrationIdUsed, '5900404');

    const custWallet = mockDb.readRaw('wallets/cust_nour')!;
    assert.equal(custWallet.bookBalance, 230);
    assert.equal(custWallet.reservedBalance, 20); // Existing Match Fee reservation preserved untouched!
    assert.equal(custWallet.availableBalance, 210);
    assert.equal(
      custWallet.bookBalance,
      Number(custWallet.reservedBalance) + Number(custWallet.availableBalance)
    );

    const ledgerDoc = mockDb.readRaw('wallets/cust_nour/ledgers/led_paymob_593990001')!;
    assert.equal(ledgerDoc.id, 'led_paymob_593990001');
    assert.equal(ledgerDoc.ownerId, 'cust_nour');
    assert.equal(ledgerDoc.entryType, 'TOP_UP');
    assert.equal(ledgerDoc.amount, 100);
    assert.equal(ledgerDoc.idempotencyKey, 'paymob_tx_593990001');

    // Provider wallet strictly isolated and untouched
    const provWallet = mockDb.readRaw('wallets/prov_hassan')!;
    assert.equal(provWallet.bookBalance, 200);
    assert.equal(provWallet.reservedBalance, 0);
    assert.equal(provWallet.availableBalance, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Concurrent duplicate webhooks across two stateless instances produce exactly ONE wallet credit and ZERO duplicate ledger entries', async () => {
  const mockDb = new MockTransactionalFirestore();
  mockDb.seed('payment_transactions/pay_race_1', {
    id: 'pay_race_1',
    userId: 'cust_nour',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 150,
    amountCents: 15000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_race_1',
    paymobOrderId: '676990777',
    idempotencyKey: 'paymob_init_pay_race_1',
    credited: false,
    createdAt: new Date('2026-12-13T00:05:00.000Z'),
    updatedAt: new Date('2026-12-13T00:05:00.000Z'),
  });

  const svc1 = new PaymobPaymentService({
    persistence: new FirestorePaymobPersistenceAdapter({ db: mockDb }),
    envSource: () => SYNTHETIC_SANDBOX_ENV,
  });
  const svc2 = new PaymobPaymentService({
    persistence: new FirestorePaymobPersistenceAdapter({ db: mockDb }),
    envSource: () => SYNTHETIC_SANDBOX_ENV,
  });

  const { body, hmac } = makeSignedWebhook({
    id: 593990777,
    amount_cents: 15000,
    order: { id: 676990777, merchant_order_id: 'pay_race_1' },
  });

  // Fire 5 simultaneous duplicate webhook deliveries across both stateless instances
  const results = await Promise.all([
    svc1.handleWebhook({ body, receivedHmac: hmac }),
    svc2.handleWebhook({ body, receivedHmac: hmac }),
    svc1.handleWebhook({ body, receivedHmac: hmac }),
    svc2.handleWebhook({ body, receivedHmac: hmac }),
    svc1.handleWebhook({ body, receivedHmac: hmac }),
  ]);

  const creditedCount = results.filter((r) => r.ok && r.data.credited).length;
  const duplicateCount = results.filter((r) => r.ok && r.data.duplicate).length;
  assert.equal(creditedCount, 1);
  assert.equal(duplicateCount, 4);

  const wallet = mockDb.readRaw('wallets/cust_nour')!;
  assert.equal(wallet.bookBalance, 150);
  assert.equal(wallet.reservedBalance, 0);
  assert.equal(wallet.availableBalance, 150);

  const ledgerDocs = Array.from(mockDb.store.keys()).filter((k) =>
    k.startsWith('wallets/cust_nour/ledgers/')
  );
  assert.equal(ledgerDocs.length, 1);
});

test('Failed, cancelled, tampered-amount, stale-downgrade, and refund transitions preserve strict financial invariants', async () => {
  const mockDb = new MockTransactionalFirestore();
  mockDb.seed('wallets/cust_nour', {
    ownerId: 'cust_nour',
    currency: 'EGP',
    bookBalance: 50,
    reservedBalance: 10,
    availableBalance: 40,
    updatedAt: new Date('2026-12-13T00:00:00.000Z'),
  });
  mockDb.seed('payment_transactions/pay_fail_1', {
    id: 'pay_fail_1',
    userId: 'cust_nour',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 50,
    amountCents: 5000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_fail_1',
    paymobOrderId: '676990102',
    idempotencyKey: 'paymob_init_pay_fail_1',
    credited: false,
    createdAt: new Date('2026-12-13T00:00:00.000Z'),
    updatedAt: new Date('2026-12-13T00:00:00.000Z'),
  });
  mockDb.seed('payment_transactions/pay_ok_1', {
    id: 'pay_ok_1',
    userId: 'cust_nour',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 80,
    amountCents: 8000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_ok_1',
    paymobOrderId: '676990103',
    idempotencyKey: 'paymob_init_pay_ok_1',
    credited: false,
    createdAt: new Date('2026-12-13T00:00:00.000Z'),
    updatedAt: new Date('2026-12-13T00:00:00.000Z'),
  });

  const svc = new PaymobPaymentService({
    persistence: new FirestorePaymobPersistenceAdapter({ db: mockDb }),
    envSource: () => SYNTHETIC_SANDBOX_ENV,
  });

  // 1. Amount mismatch against persisted Firestore doc -> rejected 400, 0 credits
  const badAmt = makeSignedWebhook({
    id: 593990101,
    amount_cents: 99900,
    order: { id: 676990103, merchant_order_id: 'pay_ok_1' },
  });
  const badAmtRes = await svc.handleWebhook({ body: badAmt.body, receivedHmac: badAmt.hmac });
  assert.equal(badAmtRes.ok, false);
  if (!badAmtRes.ok) assert.equal(badAmtRes.code, 'AMOUNT_MISMATCH');

  // 2. Failed/cancelled payment -> FAILED, credited=false, 0 wallet delta, 0 ledger entries
  const failed = makeSignedWebhook({
    id: 593990102,
    amount_cents: 5000,
    success: false,
    order: { id: 676990102, merchant_order_id: 'pay_fail_1' },
    data: { message: 'AUTHENTICATION_FAILED' },
  });
  const failedRes = await svc.handleWebhook({ body: failed.body, receivedHmac: failed.hmac });
  assert.equal(failedRes.ok, true);
  if (failedRes.ok) {
    assert.equal(failedRes.data.status, 'FAILED');
    assert.equal(failedRes.data.credited, false);
  }
  assert.equal(mockDb.readRaw('wallets/cust_nour')?.bookBalance, 50);
  assert.equal(mockDb.readRaw('wallets/cust_nour/ledgers/led_paymob_593990102'), undefined);

  // 3. Valid PAID on pay_ok_1 -> credits 80 EGP (book 50->130, reserved stays 10, available 40->120)
  const paid = makeSignedWebhook({
    id: 593990103,
    amount_cents: 8000,
    order: { id: 676990103, merchant_order_id: 'pay_ok_1' },
  });
  const paidRes = await svc.handleWebhook({ body: paid.body, receivedHmac: paid.hmac });
  assert.equal(paidRes.ok, true);
  if (paidRes.ok) {
    assert.equal(paidRes.data.status, 'PAID');
    assert.equal(paidRes.data.credited, true);
  }
  const wAfterPaid = mockDb.readRaw('wallets/cust_nour')!;
  assert.equal(wAfterPaid.bookBalance, 130);
  assert.equal(wAfterPaid.reservedBalance, 10);
  assert.equal(wAfterPaid.availableBalance, 120);

  // 4. Stale/out-of-order FAILED webhook after PAID -> ignored, status stays PAID, 0 extra writes
  const writesBeforeStale = mockDb.writeCount;
  const staleFail = makeSignedWebhook({
    id: 593990103,
    amount_cents: 8000,
    success: false,
    order: { id: 676990103, merchant_order_id: 'pay_ok_1' },
  });
  const staleRes = await svc.handleWebhook({ body: staleFail.body, receivedHmac: staleFail.hmac });
  assert.equal(staleRes.ok, true);
  if (staleRes.ok) {
    assert.equal(staleRes.data.status, 'PAID');
    assert.equal(staleRes.data.duplicate, true);
    assert.equal(staleRes.data.credited, false);
  }
  assert.equal(mockDb.writeCount, writesBeforeStale);

  // 5. Refund webhook after PAID -> transitions PAID -> REFUNDED without mutating append-only ledger
  const refund = makeSignedWebhook({
    id: 593990104,
    amount_cents: 8000,
    is_refunded: true,
    order: { id: 676990103, merchant_order_id: 'pay_ok_1' },
  });
  const refundRes = await svc.handleWebhook({ body: refund.body, receivedHmac: refund.hmac });
  assert.equal(refundRes.ok, true);
  if (refundRes.ok) {
    assert.equal(refundRes.data.status, 'REFUNDED');
    assert.equal(refundRes.data.credited, false);
  }
  assert.equal(mockDb.readRaw('payment_transactions/pay_ok_1')?.status, 'REFUNDED');
  // Original append-only TOP_UP ledger entry remains intact
  assert.equal(mockDb.readRaw('wallets/cust_nour/ledgers/led_paymob_593990103')?.amount, 80);
});

test('Firestore serialization strictly matches firebase-blueprint.json allowlists and lazy loader stays disabled unless ENABLE_FIRESTORE_PERSISTENCE=true', async () => {
  const blueprint = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'firebase-blueprint.json'), 'utf8')
  ) as {
    entities: {
      PaymentTransaction: { properties: Record<string, unknown>; required: string[] };
    };
  };
  const allowedKeys = new Set(Object.keys(blueprint.entities.PaymentTransaction.properties));
  const requiredKeys = blueprint.entities.PaymentTransaction.required;

  const serialized = toFirestorePaymentTransactionDoc({
    id: 'pay_schema_1',
    userId: 'cust_nour',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 100,
    amountCents: 10000,
    currency: 'EGP',
    status: 'PAID',
    specialReference: 'pay_schema_1',
    intentionId: 'pi_test_1',
    paymobOrderId: '676001',
    paymobTransactionId: '593001',
    integrationIdUsed: '5900404', // blueprint field preserved
    checkoutUrl: 'https://accept.paymob.com/unifiedcheckout/?secret=x', // stripped on PAID
    sourcePanLast4: '2346', // runtime-only -> must be stripped
    idempotencyKey: 'paymob_tx_593001',
    ledgerEntryId: 'led_paymob_593001',
    credited: true,
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:01:00.000Z',
  });

  assert.equal(serialized.integrationIdUsed, '5900404');
  assert.equal('checkoutUrl' in serialized, false);
  for (const req of requiredKeys) {
    assert.ok(req in serialized, `Missing required blueprint field: ${req}`);
  }
  for (const key of Object.keys(serialized)) {
    assert.ok(allowedKeys.has(key), `Unexpected non-blueprint field written to Firestore: ${key}`);
  }

  // Lazy Firestore loader MUST stay disabled when ENABLE_FIRESTORE_PERSISTENCE is unset or false
  const disabledResult = await createLazyFirestoreAdapterFromEnv({});
  assert.equal(disabledResult, null);

  // Target resolver reads projectId & named databaseId from firebase-applet-config.json cleanly
  const target = resolveFirestoreRuntimeTarget({});
  assert.ok(target);
  assert.equal(target.projectId, 'scenic-slate-d4cnq');
  assert.equal(
    target.firestoreDatabaseId,
    'ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0'
  );
});
