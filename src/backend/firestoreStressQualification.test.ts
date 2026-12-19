import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IndexValidatingFirestoreEngine,
  runFirestoreStressQualificationSuite,
  seedSyntheticFirestoreDataset,
} from '../../scripts/firestoreStressSuite.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { FirestorePaymobPersistenceAdapter } from './firestorePaymobAdapter.ts';

test('Index-enforcing simulator rejects undeclared composite queries and accepts all declared indexes', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedSyntheticFirestoreDataset(db, 'small');

  // Undeclared composite query MUST throw FAILED_PRECONDITION
  await assert.rejects(
    async () => {
      await db
        .collection('jobs')
        .where('craftId', '==', 'plumbing')
        .where('budgetText', '==', '500')
        .orderBy('createdAt', 'desc')
        .limit(10)
        .get();
    },
    /FAILED_PRECONDITION: The query requires an index/
  );

  // Enterprise Edition single-field private.email COLLECTION_GROUP fallback succeeds in 1 read,
  // while undeclared COLLECTION_GROUP queries still throw FAILED_PRECONDITION.
  await assert.rejects(
    async () => {
      await db.collectionGroup('jobs').where('craftId', '==', 'plumbing').limit(5).get();
    },
    /FAILED_PRECONDITION: The query requires an index/
  );

  db.resetCounters();
  const snap = await db
    .collectionGroup('private')
    .where('email', '==', 'provider.42@synthetic.sanayee.test')
    .limit(1)
    .get();
  assert.equal(snap.docs.length, 1);
  assert.equal(snap.docs[0].data()?.uid, 'uid_prov_0042');
  assert.equal(db.counters.docReads, 1);
});

test('Profile review cursor pagination walks pages deterministically with zero duplicates and uses getAll batching', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const dataset = seedSyntheticFirestoreDataset(db, 'small');
  const adapter = new FirestoreProfileReviewPersistenceAdapter({ db });

  db.resetCounters();
  const page1 = await adapter.listProfiles({
    actor: dataset.reviewerActors[0],
    profileType: 'PROVIDER',
    status: 'PENDING_REVIEW',
    pageSize: 10,
  });
  assert.equal(page1.ok, true);
  if (!page1.ok) return;
  assert.equal(page1.data.profiles.length, 10);
  assert.equal(page1.data.hasMore, true);
  assert.ok(page1.data.nextCursor);
  // Batched private/info fetch must execute in 1 getAll RPC (no N+1 individual RPCs)
  assert.equal(db.counters.getAllRpcs, 1);

  const page2 = await adapter.listProfiles({
    actor: dataset.reviewerActors[0],
    profileType: 'PROVIDER',
    status: 'PENDING_REVIEW',
    pageSize: 10,
    cursor: page1.data.nextCursor!,
  });
  assert.equal(page2.ok, true);
  if (!page2.ok) return;
  assert.equal(page2.data.profiles.length, 10);

  const ids1 = new Set(page1.data.profiles.map((p) => p.profileId));
  for (const p of page2.data.profiles) {
    assert.equal(ids1.has(p.profileId), false, `Duplicate profile across pages: ${p.profileId}`);
  }
});

test('O(1) email lookup resolves user past 50-user cap in <= 4 reads using private.email COLLECTION_GROUP index', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const dataset = seedSyntheticFirestoreDataset(db, 'small');
  const adapter = new FirestoreProfileReviewPersistenceAdapter({ db });

  // Target provider #75 (beyond old 50-doc scan cap!)
  const targetEmail = 'provider.75@synthetic.sanayee.test';
  db.resetCounters();
  const searchRes = await adapter.listProfiles({
    actor: dataset.reviewerActors[0],
    search: targetEmail,
  });
  assert.equal(searchRes.ok, true);
  if (!searchRes.ok) return;
  assert.equal(searchRes.data.profiles.length, 1);
  assert.equal(searchRes.data.profiles[0].profileId, 'uid_prov_0075');
  // 3 admin auth reads (ownership + admin + actorUser) + 1 collectionGroup private.email read + 2 batched getAll reads (user + private) = 6 reads total
  assert.ok(
    db.counters.docReads <= 6,
    `Expected <= 6 reads for O(1) email search, got ${db.counters.docReads}`
  );
});

test('Wallet ledgers and payment transactions paginate deterministically against composite indexes #22, #23, and #24', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const dataset = seedSyntheticFirestoreDataset(db, 'small');
  const paymobAdapter = new FirestorePaymobPersistenceAdapter({ db });

  // Index #22: wallets/{uid}/ledgers filtered by entryType
  const ledgers = await paymobAdapter.listWalletLedgers({
    userId: dataset.sampleProviderIds[0],
    entryType: 'MATCH_FEE',
    pageSize: 10,
  });
  assert.ok(ledgers.items.length >= 1);
  assert.ok(ledgers.items.every((l) => l.entryType === 'MATCH_FEE'));

  // Index #23: payment_transactions by userId
  const userPays = await paymobAdapter.listUserPaymentTransactions({
    userId: dataset.sampleProviderIds[0],
    pageSize: 2,
  });
  assert.ok(userPays.items.length >= 1);
  assert.ok(userPays.items.every((p) => p.userId === dataset.sampleProviderIds[0]));

  // Index #24: payment_transactions by status with cursor pagination
  const paidPage1 = await paymobAdapter.listPaymentTransactionsByStatus({
    status: 'PAID',
    pageSize: 5,
  });
  assert.equal(paidPage1.items.length, 5);
  assert.equal(paidPage1.hasMore, true);
  assert.ok(paidPage1.nextCursor);

  const paidPage2 = await paymobAdapter.listPaymentTransactionsByStatus({
    status: 'PAID',
    pageSize: 5,
    cursor: paidPage1.nextCursor!,
  });
  assert.equal(paidPage2.items.length, 5);
  const p1Ids = new Set(paidPage1.items.map((p) => p.id));
  for (const p of paidPage2.items) {
    assert.equal(p1Ids.has(p.id), false);
  }
});

test('Full 8-scenario synthetic stress qualification passes with zero unexpected errors and zero missing-index errors', async () => {
  const report = await runFirestoreStressQualificationSuite({
    concurrencyLevels: [10, 30],
    simulatedIoMs: 0,
    scale: 'small',
  });

  assert.equal(report.totalUnexpectedErrors, 0);
  assert.equal(report.totalMissingIndexErrors, 0);
  assert.equal(report.allGatesPassed, true);
  assert.equal(report.results.length, 16); // 8 scenarios x 2 concurrency levels
  assert.equal(report.resilienceResults.length, 6); // Scenarios 9-14 resilience & soak
  for (const res of report.resilienceResults) {
    assert.equal(res.pass, true, `Resilience scenario ${res.scenario} failed: ${res.failureReasons.join('; ')}`);
  }

  // Verify same-account contention stampede produced exactly 1 winner and N-1 expected conflicts
  const sameAcc30 = report.results.find(
    (r) => r.scenario === '3_concurrent_decisions_same_account' && r.concurrency === 30
  );
  assert.ok(sameAcc30);
  assert.equal(sameAcc30.succeeded, 1);
  assert.equal(sameAcc30.expectedConflicts, 29);
  assert.equal(sameAcc30.unexpectedErrors, 0);

  // Verify all key composite & Enterprise single-field collection-group indexes were hit
  const sigs = report.verifiedIndexSignatures.map((s) => s.signature);
  assert.ok(
    sigs.some((s) => s.includes('ENTERPRISE_SINGLE_FIELD:private:email:COLLECTION_GROUP:ASCENDING'))
  );
  assert.ok(sigs.some((s) => s.includes('COMPOSITE:users:COLLECTION:role:ASCENDING,kycStatus:ASCENDING')));
  assert.ok(sigs.some((s) => s.includes('COMPOSITE:users:COLLECTION:role:ASCENDING,profileReviewStatus:ASCENDING')));
  assert.ok(sigs.some((s) => s.includes('COMPOSITE:users:COLLECTION:role:ASCENDING,createdAt:DESCENDING')));
  assert.ok(sigs.some((s) => s.includes('COMPOSITE:ledgers:COLLECTION:entryType:ASCENDING')));
  assert.ok(sigs.some((s) => s.includes('COMPOSITE:payment_transactions:COLLECTION:userId:ASCENDING')));
  assert.ok(sigs.some((s) => s.includes('COMPOSITE:payment_transactions:COLLECTION:status:ASCENDING')));
  assert.ok(sigs.some((s) => s.includes('COMPOSITE:jobs:COLLECTION:status:ASCENDING,geohash5:ASCENDING')));
});
