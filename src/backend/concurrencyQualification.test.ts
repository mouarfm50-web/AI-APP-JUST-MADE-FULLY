import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { FirestoreJobService } from './firestoreJobService.ts';
import { FirestorePaymobPersistenceAdapter } from './firestorePaymobAdapter.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import {
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  PaymobPaymentService,
  type PaymobRawTransactionObj,
} from './paymob.ts';
import { FOUNDER_SUPER_ADMIN_EMAIL } from '../domain/profileReview.ts';

const TEST_HMAC = 'CONCURRENCY_QUALIFICATION_HMAC_SECRET';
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

function signWebhook(overrides: Partial<PaymobRawTransactionObj> & { id: number; amount_cents: number }) {
  const obj: PaymobRawTransactionObj = {
    id: overrides.id,
    amount_cents: overrides.amount_cents,
    created_at: overrides.created_at ?? '2026-12-13T10:00:00.000Z',
    currency: overrides.currency ?? 'EGP',
    error_occured: overrides.error_occured ?? false,
    has_parent_transaction: overrides.has_parent_transaction ?? false,
    integration_id: overrides.integration_id ?? 5900404,
    is_3d_secure: overrides.is_3d_secure ?? true,
    is_auth: overrides.is_auth ?? false,
    is_capture: overrides.is_capture ?? true,
    is_refunded: overrides.is_refunded ?? false,
    is_standalone_payment: overrides.is_standalone_payment ?? true,
    is_voided: overrides.is_voided ?? false,
    order: overrides.order ?? { id: 88001, merchant_order_id: 'pay_cq_1' },
    owner: overrides.owner ?? 42,
    pending: overrides.pending ?? false,
    source_data: overrides.source_data ?? { pan: '1111', sub_type: 'Visa', type: 'card' },
    success: overrides.success ?? true,
    refunded_amount_cents: overrides.refunded_amount_cents,
    payment_key_claims: overrides.payment_key_claims,
  };
  return {
    body: { type: 'TRANSACTION', obj },
    hmac: computeHmacSha512Hex(buildPaymobWebhookHmacString(obj), TEST_HMAC),
  };
}

function assertWalletInvariant(db: IndexValidatingFirestoreEngine, userId: string) {
  const w = db.readRaw(`wallets/${userId}`);
  assert.ok(w, `Expected wallet wallets/${userId} to exist`);
  const book = Math.round(Number(w.bookBalance) * 100);
  const resv = Math.round(Number(w.reservedBalance) * 100);
  const avail = Math.round(Number(w.availableBalance) * 100);
  assert.ok(book >= 0 && resv >= 0 && avail >= 0, `Negative balance on wallets/${userId}`);
  assert.equal(book, resv + avail, `Invariant broken on wallets/${userId}`);
}

function seedQualificationEnv(db: IndexValidatingFirestoreEngine) {
  const ts = new Date('2026-12-13T00:00:00.000Z');
  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'uid_founder',
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
    transferCount: 0,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/uid_founder', {
    uid: 'uid_founder',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    grantedAt: ts,
  });
  db.seed('admins/uid_rev', {
    uid: 'uid_rev',
    email: 'rev@sanayee.eg',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    grantedAt: ts,
  });
  db.seed('users/uid_rev', {
    uid: 'uid_rev',
    displayName: 'Reviewer',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/uid_successor', {
    uid: 'uid_successor',
    displayName: 'Successor',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/uid_successor/private/info', {
    uid: 'uid_successor',
    email: 'successor@sanayee.eg',
    updatedAt: ts,
  });
  db.seed('users/cust_1', {
    uid: 'cust_1',
    displayName: 'Customer CQ',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    profileReviewStatus: 'PENDING_REVIEW',
    reviewVersion: 1,
    reviewRound: 1,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('wallets/cust_1', {
    ownerId: 'cust_1',
    currency: 'EGP',
    bookBalance: 100,
    reservedBalance: 0,
    availableBalance: 100,
    updatedAt: ts,
  });
  db.seed('users/prov_1', {
    uid: 'prov_1',
    displayName: 'Provider CQ',
    role: 'PROVIDER',
    kycStatus: 'APPROVED',
    accountStatus: 'ACTIVE',
    isAvailable: true,
    activityType: 'SERVICES',
    lat: 30.0444,
    lng: 31.2357,
    customMatchRadiusMeters: 4000,
    emailVerified: true,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/prov_1/private/info', {
    uid: 'prov_1',
    primaryCategoryId: 'plumbing',
    secondaryCategoryIds: [],
    workRegionIds: ['cairo'],
    updatedAt: ts,
  });
  db.seed('wallets/prov_1', {
    ownerId: 'prov_1',
    currency: 'EGP',
    bookBalance: 200,
    reservedBalance: 0,
    availableBalance: 200,
    updatedAt: ts,
  });
  db.seed('categories/plumbing', {
    id: 'plumbing',
    nameAr: 'سباكة',
    nameEn: 'Plumbing',
    activityApplicability: 'SERVICES',
    isActive: true,
    openWindowMinutes: 30,
    updatedAt: ts,
  });
  db.seed('platform_settings/global', {
    jobOpenWindowMinutes: 30,
    maxOpenWindowMinutes: 120,
    communicationWindowHours: 24,
    minTopUpEgp: 25,
    defaultCustomerFeeEgp: 25,
    defaultProviderFeeEgp: 35,
    updatedAt: ts,
  });
}

test('Phase 5: Paymob webhook rejects missing HMAC, pending state does not credit, and unknown paymentId fails closed', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedQualificationEnv(db);
  const paymob = new PaymobPaymentService({
    envSource: () => TEST_ENV,
    persistence: new FirestorePaymobPersistenceAdapter({ db }),
  });

  // 1. Missing HMAC -> 401 INVALID_WEBHOOK_SIGNATURE
  const evt = signWebhook({ id: 551001, amount_cents: 10000 });
  const missingHmacRes = await paymob.handleWebhook({ body: evt.body, receivedHmac: '' });
  assert.equal(missingHmacRes.ok, false);
  if (!missingHmacRes.ok) {
    assert.equal(missingHmacRes.httpStatus, 401);
    assert.equal(missingHmacRes.code, 'INVALID_WEBHOOK_SIGNATURE');
  }

  // 2. Pending transaction -> does NOT credit wallet
  const ts = new Date('2026-12-13T09:00:00.000Z');
  db.seed('payment_transactions/pay_pend_1', {
    id: 'pay_pend_1',
    userId: 'cust_1',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 50,
    amountCents: 5000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_pend_1',
    paymobOrderId: '88002',
    idempotencyKey: 'idem_pend_1',
    credited: false,
    createdAt: ts,
    updatedAt: ts,
  });
  const pendEvt = signWebhook({
    id: 551002,
    amount_cents: 5000,
    pending: true,
    success: false,
    order: { id: 88002, merchant_order_id: 'pay_pend_1' },
  });
  const pendRes = await paymob.handleWebhook({ body: pendEvt.body, receivedHmac: pendEvt.hmac });
  assert.equal(pendRes.ok, true);
  if (pendRes.ok) {
    assert.equal(pendRes.data.status, 'PENDING');
    assert.equal(pendRes.data.credited, false);
  }
  assert.equal(db.readRaw('wallets/cust_1')?.bookBalance, 100);

  // 3. Unknown paymentId without userId -> rejected safely
  const unknownEvt = signWebhook({
    id: 551003,
    amount_cents: 5000,
    order: { id: 88099, merchant_order_id: 'pay_nonexistent_999' },
  });
  const unknownRes = await paymob.handleWebhook({
    body: unknownEvt.body,
    receivedHmac: unknownEvt.hmac,
  });
  assert.equal(unknownRes.ok, false);
});

test('Phase 6.1: Concurrent job publish, Paymob top-up webhook, and duplicate publish idempotency preserve wallet invariants', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedQualificationEnv(db);
  const ts = new Date('2026-12-13T09:00:00.000Z');
  db.seed('payment_transactions/pay_conc_1', {
    id: 'pay_conc_1',
    userId: 'cust_1',
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 100,
    amountCents: 10000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_conc_1',
    paymobOrderId: '88010',
    idempotencyKey: 'idem_conc_1',
    credited: false,
    createdAt: ts,
    updatedAt: ts,
  });

  const jobService = new FirestoreJobService({ db });
  const paymob = new PaymobPaymentService({
    envSource: () => TEST_ENV,
    persistence: new FirestorePaymobPersistenceAdapter({ db }),
  });

  const paidEvt = signWebhook({
    id: 661001,
    amount_cents: 10000,
    order: { id: 88010, merchant_order_id: 'pay_conc_1' },
  });
  const custActor = { uid: 'cust_1', email: 'c1@sanayee.eg', emailVerified: true };

  // Race: Paymob top-up (+100) + 6 parallel identical publishJob calls (25 EGP each, same idempotencyKey)
  const [topupRes, ...pubResults] = await Promise.all([
    paymob.handleWebhook({ body: paidEvt.body, receivedHmac: paidEvt.hmac }),
    ...Array.from({ length: 6 }, () =>
      jobService.publishJob({
        actor: custActor,
        craftId: 'plumbing',
        activityType: 'SERVICES',
        regionId: 'cairo',
        title: 'Concurrent Publish Job',
        description: 'Testing wallet race safety and idempotency',
        idempotencyKey: 'same_pub_key_1',
        nowIso: '2026-12-13T10:00:00.000Z',
      })
    ),
  ]);

  assert.equal(topupRes.ok, true);
  const okPubs = pubResults.filter((r) => r.ok);
  assert.equal(okPubs.length, 6);
  const nonDupPubs = okPubs.filter((r) => r.ok && !r.data.duplicate);
  assert.equal(nonDupPubs.length, 1);
  assert.equal(db.countCollection('jobs'), 1);

  assertWalletInvariant(db, 'cust_1');
  assert.equal(db.readRaw('wallets/cust_1')?.bookBalance, 200);
  assert.equal(db.readRaw('wallets/cust_1')?.reservedBalance, 25);
  assert.equal(db.readRaw('wallets/cust_1')?.availableBalance, 175);

  // Conflicting idempotency key payload -> 409 IDEMPOTENCY_KEY_CONFLICT
  const conflictPub = await jobService.publishJob({
    actor: custActor,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'giza',
    title: 'Different payload same key',
    description: 'Should conflict cleanly',
    idempotencyKey: 'same_pub_key_1',
  });
  assert.equal(conflictPub.ok, false);
  if (!conflictPub.ok) {
    assert.equal(conflictPub.httpStatus, 409);
    assert.equal(conflictPub.code, 'IDEMPOTENCY_KEY_CONFLICT');
  }
});

test('Phase 6.2: Concurrent acceptJobForMatch vs cancelJob and acceptJobForMatch vs expireJob are mutually exclusive', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedQualificationEnv(db);
  const jobService = new FirestoreJobService({ db });
  const custActor = { uid: 'cust_1', email: 'c1@sanayee.eg', emailVerified: true };
  const provActor = { uid: 'prov_1', email: 'p1@sanayee.eg', emailVerified: true };

  // Race A: acceptJobForMatch vs cancelJob
  const pA = await jobService.publishJob({
    actor: custActor,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Race A job',
    description: 'Accept vs cancel race',
    lat: 30.0444,
    lng: 31.2357,
    idempotencyKey: 'race_a_1',
    nowIso: '2026-12-13T10:00:00.000Z',
  });
  assert.equal(pA.ok, true);
  if (!pA.ok) return;

  const [acceptA, cancelA] = await Promise.all([
    jobService.acceptJobForMatch({
      provider: provActor,
      jobId: pA.data.job.id,
      nowIso: '2026-12-13T10:05:00.000Z',
    }),
    jobService.cancelJob({
      actor: custActor,
      jobId: pA.data.job.id,
      nowIso: '2026-12-13T10:05:00.000Z',
    }),
  ]);
  assert.notEqual(acceptA.ok, cancelA.ok, 'Accept and cancel cannot both succeed');
  assertWalletInvariant(db, 'cust_1');
  assertWalletInvariant(db, 'prov_1');

  // Race B: expireJob vs acceptJobForMatch right at expiry boundary
  const pB = await jobService.publishJob({
    actor: custActor,
    craftId: 'plumbing',
    activityType: 'SERVICES',
    regionId: 'cairo',
    title: 'Race B job',
    description: 'Expire vs accept race',
    lat: 30.0444,
    lng: 31.2357,
    idempotencyKey: 'race_b_1',
    nowIso: '2026-12-13T11:00:00.000Z',
  });
  assert.equal(pB.ok, true);
  if (!pB.ok) return;

  // At 11:25 (still OPEN) accept can run; if we race expire (11:45) and accept (11:25), mutually exclusive
  const [expireB, acceptB] = await Promise.all([
    jobService.expireJob({
      jobId: pB.data.job.id,
      nowIso: '2026-12-13T11:45:00.000Z',
    }),
    jobService.acceptJobForMatch({
      provider: provActor,
      jobId: pB.data.job.id,
      nowIso: '2026-12-13T11:25:00.000Z',
    }),
  ]);
  // Either expireB expired it (and acceptB returned ok: false), or acceptB matched it (and expireB returned ok: false JOB_ALREADY_MATCHED)
  if (acceptB.ok) {
    assert.equal(expireB.ok, false);
  } else {
    assert.equal(expireB.ok, true);
  }
  assertWalletInvariant(db, 'cust_1');
  assertWalletInvariant(db, 'prov_1');
});

test('Phase 6.3: Concurrent admin role revocation, Founder ownership transfer, and shortfall recovery races maintain strict exclusivity', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedQualificationEnv(db);

  const prAdapter = new FirestoreProfileReviewPersistenceAdapter({ db });
  const ownership = prAdapter.getFounderOwnershipService();
  const adminOps = new FirestoreAdminOperationsAdapter({ db });

  const founderActor = { uid: 'uid_founder', email: FOUNDER_SUPER_ADMIN_EMAIL, emailVerified: true };
  const revActor = { uid: 'uid_rev', email: 'rev@sanayee.eg', emailVerified: true };
  const successorActor = { uid: 'uid_successor', email: 'successor@sanayee.eg', emailVerified: true };

  // 1. Race: revokeProfileReviewAdmin vs submitReviewDecision by that admin
  const [revokeRes, reviewRes] = await Promise.all([
    prAdapter.revokeProfileReviewAdmin({
      actor: founderActor,
      targetUserId: 'uid_rev',
      reason: 'Concurrency revocation check',
    }),
    prAdapter.submitReviewDecision({
      actor: revActor,
      profileId: 'cust_1',
      profileType: 'CUSTOMER',
      decisionType: 'APPROVED',
      expectedVersion: 1,
    }),
  ]);
  assert.equal(revokeRes.ok, true);
  assert.equal(typeof reviewRes.ok, 'boolean');
  // Regardless of ordering, subsequent call by revoked admin MUST fail immediately with 403!
  const postRevoke = await prAdapter.addInternalNote({
    actor: revActor,
    profileId: 'cust_1',
    profileType: 'CUSTOMER',
    note: 'Should be rejected immediately',
  });
  assert.equal(postRevoke.ok, false);
  if (!postRevoke.ok) assert.equal(postRevoke.httpStatus, 403);

  // 2. Race: Founder ownership transfer initiate -> parallel accept calls -> exactly 1 succeeds!
  const trInit = await ownership.initiateFounderTransfer({
    actor: founderActor,
    targetUid: 'uid_successor',
    idempotencyKey: 'cq_tr_1',
    nowIso: '2026-12-13T12:00:00.000Z',
  });
  assert.equal(trInit.ok, true);
  if (!trInit.ok) return;

  const [acc1, acc2] = await Promise.all([
    ownership.acceptFounderTransfer({
      actor: successorActor,
      transferId: trInit.data.transfer.id,
      nowIso: '2026-12-13T12:05:00.000Z',
    }),
    ownership.acceptFounderTransfer({
      actor: successorActor,
      transferId: trInit.data.transfer.id,
      nowIso: '2026-12-13T12:05:00.000Z',
    }),
  ]);
  const accSuccesses = [acc1, acc2].filter((r) => r.ok);
  assert.equal(accSuccesses.length, 1);
  assert.equal(db.readRaw('platform_ownership/founder')?.ownerUid, 'uid_successor');
  assert.equal(db.readRaw('admins/uid_founder')?.status, 'REVOKED');

  // 3. Race: Concurrent identical shortfall recovery calls -> exactly ONE applies recovery
  const ts = new Date('2026-12-13T12:00:00.000Z');
  db.seed('reversal_shortfalls/pay_cq_sf', {
    id: 'pay_cq_sf',
    paymentId: 'pay_cq_sf',
    userId: 'cust_1',
    reversalType: 'REFUNDED',
    originalAmountEgp: 50,
    reversedAmountEgp: 50,
    requestedAmountEgp: 50,
    recoveredAmountEgp: 0,
    outstandingAmountEgp: 50,
    shortfallAmountEgp: 50,
    status: 'OPEN_SHORTFALL',
    recoveryIds: [],
    recoveryLedgerEntryIds: [],
    createdAt: ts,
    updatedAt: ts,
  });

  const [sf1, sf2, sf3] = await Promise.all([
    adminOps.reconcileReversalShortfall({
      actor: successorActor,
      paymentId: 'pay_cq_sf',
      recoveryAmountEgp: 50,
      recoverySource: 'EXTERNAL_SETTLEMENT',
      idempotencyKey: 'cq_sf_idem',
      nowIso: '2026-12-13T12:10:00.000Z',
    }),
    adminOps.reconcileReversalShortfall({
      actor: successorActor,
      paymentId: 'pay_cq_sf',
      recoveryAmountEgp: 50,
      recoverySource: 'EXTERNAL_SETTLEMENT',
      idempotencyKey: 'cq_sf_idem',
      nowIso: '2026-12-13T12:10:00.000Z',
    }),
    adminOps.reconcileReversalShortfall({
      actor: successorActor,
      paymentId: 'pay_cq_sf',
      recoveryAmountEgp: 50,
      recoverySource: 'EXTERNAL_SETTLEMENT',
      idempotencyKey: 'cq_sf_idem',
      nowIso: '2026-12-13T12:10:00.000Z',
    }),
  ]);
  const applied = [sf1, sf2, sf3].filter((r) => r.ok && !r.data.duplicate);
  assert.equal(applied.length, 1);
  assert.equal(db.readRaw('reversal_shortfalls/pay_cq_sf')?.status, 'RECOVERED');
  assert.equal(db.countCollection('reversal_shortfalls/pay_cq_sf/recoveries'), 1);
});

test('Phase 7: firestore.rules & firebase-blueprint.json maintain strict ownership, reconciliation, and shortfall parity', () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const blueprint = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'firebase-blueprint.json'), 'utf8')
  ) as {
    entities: Record<string, { properties?: Record<string, { enum?: string[] }> }>;
    firestore: Record<string, unknown>;
  };

  // Rules security invariants
  assert.equal(rulesText.includes('coolmou245@gmail.com'), false);
  assert.match(rulesText, /function isAuthoritativeFounder\(\)/);
  assert.match(rulesText, /match \/platform_ownership\/\{docId\}/);
  assert.match(rulesText, /match \/founder_transfers\/\{transferId\}/);
  assert.match(rulesText, /match \/reservation_reconciliations\/\{jobId\}/);
  assert.match(rulesText, /match \/recoveries\/\{recoveryId\}/);

  // Blueprint entities & collections parity
  assert.ok(blueprint.entities.PlatformOwnership);
  assert.ok(blueprint.entities.FounderTransfer);
  assert.ok(blueprint.entities.ReservationReconciliation);
  assert.ok(blueprint.entities.ReversalShortfallRecovery);

  assert.deepEqual(blueprint.entities.JobReservationRecord.properties?.status?.enum, [
    'ACTIVE',
    'CONSUMED',
    'RELEASED',
    'RECONCILIATION_REQUIRED',
  ]);
  assert.deepEqual(blueprint.entities.ReversalShortfallRecord.properties?.status?.enum, [
    'OPEN_SHORTFALL',
    'PARTIALLY_RECOVERED',
    'RECOVERED',
  ]);

  assert.ok(blueprint.firestore['/platform_ownership/{docId}']);
  assert.ok(blueprint.firestore['/founder_transfers/{transferId}']);
  assert.ok(blueprint.firestore['/reservation_reconciliations/{jobId}']);
  assert.ok(blueprint.firestore['/reversal_shortfalls/{shortfallId}/recoveries/{recoveryId}']);
});
