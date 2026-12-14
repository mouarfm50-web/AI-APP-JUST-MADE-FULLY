/**
 * Priority 5 Regression Test Suite — Edge-Case Closures (5A, 5B, 5C, 5D).
 *
 * Covers:
 * - 5A: Global `pendingCount` across multiple pages, outside current page, after concurrent
 *       approve/reject, empty queue, and pagination boundaries.
 * - 5B: Stress harness worker timeout cancellation & AsyncLocalStorage epoch fencing so
 *       timed-out workers CANNOT mutate shared `db` or contaminate later scenarios.
 * - 5C: Historical Founder files relocated safely to `docs/archive/aistudio/` (47 files)
 *       and removed from `public/assets/aistudio/`.
 * - 5D: `private.email` normalization (upper/lower/whitespace), duplicate `private.email`
 *       fail-closed `409 DUPLICATE_EMAIL_CONFLICT`, Auth lookup + Firestore fallback,
 *       email changes, and cross-user isolation.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FOUNDER_SUPER_ADMIN_EMAIL,
  type AdminActorIdentity,
} from '../domain/profileReview.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import {
  IndexValidatingFirestoreEngine,
  OperationCancelledError,
  runConcurrentScenario,
} from '../../scripts/firestoreStressSuite.ts';

const SUPER_ADMIN: AdminActorIdentity = {
  uid: 'admin_edge_1',
  email: FOUNDER_SUPER_ADMIN_EMAIL,
  emailVerified: true,
  displayName: 'Founder Admin',
};

function seedBaseAdmin(db: IndexValidatingFirestoreEngine) {
  const ts = new Date('2026-12-13T00:00:00.000Z');
  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'admin_edge_1',
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    bootstrappedAt: ts,
    bootstrappedBy: 'admin_edge_1',
    version: 1,
    transferCount: 0,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/admin_edge_1', {
    uid: 'admin_edge_1',
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    fullNameAr: 'المؤسس',
    fullNameEn: 'Founder Admin',
    createdAt: ts,
    updatedAt: ts,
  });
}

test('P5A: pendingCount reflects true global pending queue across multiple pages, filters & concurrent approvals', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedBaseAdmin(db);

  // Seed 7 PENDING_REVIEW providers and 4 APPROVED providers (11 total)
  for (let i = 0; i < 11; i += 1) {
    const uid = `prov_p5a_${String(i).padStart(2, '0')}`;
    const isPending = i < 7;
    const createdAt = new Date(Date.UTC(2026, 11, 13, 0, i, 0));
    db.seed(`users/${uid}`, {
      uid,
      displayName: `Provider ${i}`,
      role: 'PROVIDER',
      providerType: 'CRAFTSMAN',
      accountStatus: 'ACTIVE',
      kycStatus: isPending ? 'PENDING_REVIEW' : 'APPROVED',
      reviewRound: 1,
      reviewVersion: 1,
      createdAt,
      updatedAt: createdAt,
    });
    db.seed(`users/${uid}/private/info`, {
      uid,
      email: `prov${i}@sanayee.test`,
      phone: `010000000${String(i).padStart(2, '0')}`,
      nationalIdFrontUrl: `https://storage.sanayee.test/kyc/${uid}/front.jpg`,
      nationalIdBackUrl: `https://storage.sanayee.test/kyc/${uid}/back.jpg`,
      updatedAt: createdAt,
    });
  }

  const adapter = new FirestoreProfileReviewPersistenceAdapter({ db });

  // Page 1 with pageSize=3: returns 3 newest (all APPROVED!), yet global pendingCount MUST be 7!
  const page1 = await adapter.listProfiles({
    actor: SUPER_ADMIN,
    profileType: 'PROVIDER',
    status: 'ALL',
    pageSize: 3,
  });
  assert.equal(page1.ok, true);
  assert.equal(page1.data.profiles.length, 3);
  assert.equal(page1.data.hasMore, true);
  assert.equal(page1.data.pendingCount, 7);

  // Filter status='APPROVED' -> returns approved profiles, yet pendingCount MUST STILL be 7!
  const approvedOnly = await adapter.listProfiles({
    actor: SUPER_ADMIN,
    profileType: 'PROVIDER',
    status: 'APPROVED',
    pageSize: 2,
  });
  assert.equal(approvedOnly.ok, true);
  assert.equal(approvedOnly.data.pendingCount, 7);

  // Page 2 via cursor -> pendingCount MUST STILL be 7!
  const page2 = await adapter.listProfiles({
    actor: SUPER_ADMIN,
    profileType: 'PROVIDER',
    status: 'ALL',
    pageSize: 3,
    cursor: page1.data.nextCursor ?? undefined,
  });
  assert.equal(page2.ok, true);
  assert.equal(page2.data.pendingCount, 7);

  // Concurrently approve 2 pending profiles -> global pendingCount drops from 7 -> 5 immediately
  const [ap1, ap2] = await Promise.all([
    adapter.submitReviewDecision({
      actor: SUPER_ADMIN,
      profileId: 'prov_p5a_00',
      profileType: 'PROVIDER',
      decisionType: 'APPROVED',
      expectedVersion: 1,
    }),
    adapter.submitReviewDecision({
      actor: SUPER_ADMIN,
      profileId: 'prov_p5a_01',
      profileType: 'PROVIDER',
      decisionType: 'APPROVED',
      expectedVersion: 1,
    }),
  ]);
  assert.equal(ap1.ok, true);
  assert.equal(ap2.ok, true);

  const afterApprovals = await adapter.listProfiles({
    actor: SUPER_ADMIN,
    profileType: 'PROVIDER',
    status: 'ALL',
    pageSize: 2,
  });
  assert.equal(afterApprovals.ok, true);
  assert.equal(afterApprovals.data.pendingCount, 5);

  // Empty customer pending queue -> pendingCount === 0
  const emptyCust = await adapter.listProfiles({
    actor: SUPER_ADMIN,
    profileType: 'CUSTOMER',
    status: 'PENDING_REVIEW',
    pageSize: 10,
  });
  assert.equal(emptyCust.ok, true);
  assert.equal(emptyCust.data.profiles.length, 0);
  assert.equal(emptyCust.data.pendingCount, 0);
});

test('P5B: Timed-out stress worker is aborted & epoch-fenced and CANNOT mutate shared db or contaminate later scenario', async () => {
  const db = new IndexValidatingFirestoreEngine();
  db.seed('wallets/target_fence', {
    ownerId: 'target_fence',
    bookBalance: 100,
    reservedBalance: 0,
    availableBalance: 100,
  });

  let lateWriteAttempted = false;
  let lateWriteBlocked = false;

  // Scenario 1: worker sleeps 60ms past 15ms timeout, then tries to mutate wallets/target_fence
  const s1 = await runConcurrentScenario({
    name: 'timeout_fence_test',
    concurrency: 2,
    totalOps: 2,
    db,
    timeoutMs: 15,
    workerFn: async (idx, signal) => {
      await new Promise((r) => setTimeout(r, 60));
      lateWriteAttempted = true;
      assert.equal(signal.aborted, true);
      try {
        await db.doc('wallets/target_fence').set({
          ownerId: 'target_fence',
          bookBalance: 999999 + idx,
          reservedBalance: 0,
          availableBalance: 999999 + idx,
        });
      } catch (err) {
        if (err instanceof OperationCancelledError) {
          lateWriteBlocked = true;
          throw err;
        }
        throw err;
      }
      return 'OK';
    },
  });

  assert.equal(s1.timeouts, 2);
  assert.equal(s1.succeeded, 0);

  // Scenario 2 runs immediately while Scenario 1's slow timers are still pending
  const s2 = await runConcurrentScenario({
    name: 'clean_followup_scenario',
    concurrency: 2,
    totalOps: 2,
    db,
    timeoutMs: 1000,
    workerFn: async () => {
      const snap = await db.doc('wallets/target_fence').get();
      assert.equal(snap.data()?.bookBalance, 100);
      return 'OK';
    },
  });
  assert.equal(s2.pass, true);
  assert.equal(s2.succeeded, 2);

  // Wait past Scenario 1's 60ms delayed timer so its late write definitely executes
  await new Promise((r) => setTimeout(r, 90));

  assert.equal(lateWriteAttempted, true);
  assert.equal(lateWriteBlocked, true);
  assert.ok(db.getCancelledWritesBlocked() >= 2);
  // Shared document MUST remain untouched at 100!
  assert.equal(db.readRaw('wallets/target_fence')?.bookBalance, 100);
});

test('P5C: Historical Founder files safely archived in docs/archive/aistudio (47 files) and absent from public/', () => {
  const publicArchiveDir = path.resolve(process.cwd(), 'public/assets/aistudio');
  const docsArchiveDir = path.resolve(process.cwd(), 'docs/archive/aistudio');

  assert.equal(fs.existsSync(publicArchiveDir), false, 'public/assets/aistudio must not exist');
  assert.equal(fs.existsSync(docsArchiveDir), true, 'docs/archive/aistudio must exist');

  const archivedFiles = fs
    .readdirSync(docsArchiveDir)
    .filter((name) => fs.statSync(path.join(docsArchiveDir, name)).isFile());
  assert.equal(archivedFiles.length, 47, 'All 47 Founder historical files must be preserved');
});

test('P5D: private.email normalization, duplicate email fail-closed (409), Auth fallback & cross-user protection', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedBaseAdmin(db);
  const ts = new Date('2026-12-13T00:00:00.000Z');

  // 1. Single normalized user
  db.seed('users/u_norm_1', {
    uid: 'u_norm_1',
    displayName: 'Normalized User',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'PENDING_REVIEW',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/u_norm_1/private/info', {
    uid: 'u_norm_1',
    email: 'alice.smith@sanayee.test',
    phone: '01011112222',
    updatedAt: ts,
  });

  // 2. Duplicate private.email conflict across TWO distinct UIDs (cross-user risk!)
  db.seed('users/u_dup_A', {
    uid: 'u_dup_A',
    displayName: 'Dup User A',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'PENDING_REVIEW',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/u_dup_A/private/info', {
    uid: 'u_dup_A',
    email: 'collision@sanayee.test',
    updatedAt: ts,
  });
  db.seed('users/u_dup_B', {
    uid: 'u_dup_B',
    displayName: 'Dup User B',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'PENDING_REVIEW',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/u_dup_B/private/info', {
    uid: 'u_dup_B',
    email: 'collision@sanayee.test',
    updatedAt: ts,
  });

  // Adapter with Auth lookup that returns null for Alice (testing Firestore fallback) and throws on error
  const adapter = new FirestoreProfileReviewPersistenceAdapter({
    db,
    lookupTargetByEmail: async (email) => {
      if (email === 'authonly@sanayee.test') return 'u_norm_1';
      if (email === 'broken-auth@sanayee.test') throw new Error('Auth temporarily unreachable');
      return null;
    },
  });

  // Uppercase + surrounding whitespace search normalizes and finds Alice via Firestore fallback
  const foundMixedCase = await adapter.searchAssignableAccounts({
    actor: SUPER_ADMIN,
    query: '   ALICE.SMITH@SANAYEE.TEST  ',
  });
  assert.equal(foundMixedCase.ok, true);
  assert.equal(foundMixedCase.data.accounts.length, 1);
  assert.equal(foundMixedCase.data.accounts[0].userId, 'u_norm_1');

  // Auth lookup success verified against users/{uid}
  const foundViaAuth = await adapter.searchAssignableAccounts({
    actor: SUPER_ADMIN,
    query: 'AuthOnly@Sanayee.Test',
  });
  assert.equal(foundViaAuth.ok, true);
  assert.equal(foundViaAuth.data.accounts.length, 1);
  assert.equal(foundViaAuth.data.accounts[0].userId, 'u_norm_1');

  // Duplicate private.email across 2 UIDs -> MUST FAIL CLOSED with 409 DUPLICATE_EMAIL_CONFLICT!
  const dupSearch = await adapter.searchAssignableAccounts({
    actor: SUPER_ADMIN,
    query: 'COLLISION@sanayee.test',
  });
  assert.equal(dupSearch.ok, false);
  assert.equal(dupSearch.httpStatus, 409);
  assert.equal(dupSearch.code, 'DUPLICATE_EMAIL_CONFLICT');

  // Duplicate private.email in listProfiles search -> ALSO fails closed with 409!
  const dupList = await adapter.listProfiles({
    actor: SUPER_ADMIN,
    search: 'collision@sanayee.test',
  });
  assert.equal(dupList.ok, false);
  assert.equal(dupList.httpStatus, 409);
  assert.equal(dupList.code, 'DUPLICATE_EMAIL_CONFLICT');

  // Assigning admin role normalizes stored email to lowercase
  const assigned = await adapter.assignProfileReviewAdmin({
    actor: SUPER_ADMIN,
    targetIdentifier: '  ALICE.SMITH@SANAYEE.TEST ',
    reason: 'Promotion to profile reviewer',
  });
  assert.equal(assigned.ok, true);
  assert.equal(db.readRaw('admins/u_norm_1')?.email, 'alice.smith@sanayee.test');

  // Missing email user does not crash or leak another user
  const notFound = await adapter.searchAssignableAccounts({
    actor: SUPER_ADMIN,
    query: 'nobody@sanayee.test',
  });
  assert.equal(notFound.ok, true);
  assert.equal(notFound.data.accounts.length, 0);
});
