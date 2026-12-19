/**
 * Audit Round 1 (Batch 2) — Surgical Security, Validation & Audit Trail Regression Suite.
 *
 * Covers:
 * - AUD-R1-03: Segregation of Duties — Self-Review & Self-Note prevention (all admin roles & decision types)
 * - AUD-R1-04: Cross-Admin Lockout prevention — non-SUPER_ADMIN blocked from suspending/reactivating active ADMIN or PROFILE_REVIEW_ADMIN
 * - AUD-R1-07: Strict fail-closed validation on POST /api/admin/fees & POST /api/admin/accounts/status (no silent defaults or Number() coercion)
 * - AUD-R1-09: Deterministic atomic audit_logs in acceptJobForMatch & respondReclassification + listAuditLogs() readback compatibility
 * - Red-Line Verification: firestore.indexes.json remains strictly untouched (35 indexes, fieldOverrides: [], private.email in indexes)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Express } from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { createApiApp } from '../../server.ts';
import { createAdminRouter, ProfileReviewAdminService } from './profileReviewAdmin.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import { FirestoreJobService } from './firestoreJobService.ts';
import { FirestoreAccountService } from './firestoreAccountService.ts';
import { PaymobPaymentService } from './paymob.ts';
import { AdminAuthError } from './firebaseAdminAuth.ts';

async function withServer(
  app: Express,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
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

function createBatch2AdminHarness() {
  const db = new IndexValidatingFirestoreEngine();
  const revokedUids: string[] = [];
  const now = new Date('2026-12-18T12:00:00.000Z');

  // Authoritative Founder ownership record
  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'uid_founder',
    ownerEmail: 'founder@sanayee.eg',
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });

  // 1. Founder (SUPER_ADMIN) — also has a PROVIDER profile awaiting review to test self-review block
  db.seed('users/uid_founder', {
    uid: 'uid_founder',
    role: 'PROVIDER',
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    kycStatus: 'PENDING_REVIEW',
    reviewVersion: 1,
    reviewRound: 1,
    displayName: 'Founder Account',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('users/uid_founder/private/info', {
    uid: 'uid_founder',
    email: 'founder@sanayee.eg',
    phone: '01000000000',
    nationalIdFrontUrl: 'kyc/uid_founder/front.jpg',
    nationalIdBackUrl: 'kyc/uid_founder/back.jpg',
  });
  db.seed('admins/uid_founder', {
    uid: 'uid_founder',
    email: 'founder@sanayee.eg',
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    grantedAt: now,
    grantedBy: 'uid_founder',
  });

  // 2. Regular Full ADMIN #1 (caller)
  db.seed('users/uid_admin_1', {
    uid: 'uid_admin_1',
    role: 'PROVIDER',
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    kycStatus: 'PENDING_REVIEW',
    reviewVersion: 1,
    reviewRound: 1,
    displayName: 'Admin One',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('users/uid_admin_1/private/info', {
    uid: 'uid_admin_1',
    email: 'admin1@sanayee.eg',
    phone: '01000000001',
    nationalIdFrontUrl: 'kyc/uid_admin_1/front.jpg',
    nationalIdBackUrl: 'kyc/uid_admin_1/back.jpg',
  });
  db.seed('admins/uid_admin_1', {
    uid: 'uid_admin_1',
    email: 'admin1@sanayee.eg',
    adminRole: 'ADMIN',
    status: 'ACTIVE',
    grantedAt: now,
    grantedBy: 'uid_founder',
  });

  // 3. Regular Full ADMIN #2 (active peer admin target)
  db.seed('users/uid_admin_2', {
    uid: 'uid_admin_2',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    profileReviewStatus: 'APPROVED',
    displayName: 'Admin Two',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('users/uid_admin_2/private/info', {
    uid: 'uid_admin_2',
    email: 'admin2@sanayee.eg',
    phone: '01000000002',
  });
  db.seed('admins/uid_admin_2', {
    uid: 'uid_admin_2',
    email: 'admin2@sanayee.eg',
    adminRole: 'ADMIN',
    status: 'ACTIVE',
    grantedAt: now,
    grantedBy: 'uid_founder',
  });

  // 4. Active PROFILE_REVIEW_ADMIN (both self-review tester and cross-admin lockout target)
  db.seed('users/uid_reviewer_1', {
    uid: 'uid_reviewer_1',
    role: 'PROVIDER',
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    kycStatus: 'PENDING_REVIEW',
    reviewVersion: 1,
    reviewRound: 1,
    displayName: 'Reviewer One',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('users/uid_reviewer_1/private/info', {
    uid: 'uid_reviewer_1',
    email: 'reviewer1@sanayee.eg',
    phone: '01000000003',
    nationalIdFrontUrl: 'kyc/uid_reviewer_1/front.jpg',
    nationalIdBackUrl: 'kyc/uid_reviewer_1/back.jpg',
  });
  db.seed('admins/uid_reviewer_1', {
    uid: 'uid_reviewer_1',
    email: 'reviewer1@sanayee.eg',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    grantedAt: now,
    grantedBy: 'uid_founder',
  });

  // 5. Suspended active-role PROFILE_REVIEW_ADMIN (to test unauthorized reactivation attempt)
  db.seed('users/uid_reviewer_suspended', {
    uid: 'uid_reviewer_suspended',
    role: 'CUSTOMER',
    accountStatus: 'SUSPENDED',
    emailVerified: true,
    profileReviewStatus: 'APPROVED',
    displayName: 'Suspended Reviewer',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('admins/uid_reviewer_suspended', {
    uid: 'uid_reviewer_suspended',
    email: 'rev_susp@sanayee.eg',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    grantedAt: now,
    grantedBy: 'uid_founder',
  });

  // 6. Former admin (status === 'REVOKED') — normal ADMIN should still be allowed to suspend
  db.seed('users/uid_former_admin', {
    uid: 'uid_former_admin',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    profileReviewStatus: 'APPROVED',
    displayName: 'Former Admin',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('admins/uid_former_admin', {
    uid: 'uid_former_admin',
    email: 'former@sanayee.eg',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'REVOKED',
    grantedAt: now,
    grantedBy: 'uid_founder',
  });

  // 7. Regular CUSTOMER & PROVIDER accounts
  db.seed('users/uid_customer_1', {
    uid: 'uid_customer_1',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    profileReviewStatus: 'PENDING_REVIEW',
    reviewVersion: 1,
    reviewRound: 1,
    displayName: 'Customer One',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('users/uid_customer_1/private/info', {
    uid: 'uid_customer_1',
    email: 'cust1@sanayee.eg',
    phone: '01000000010',
  });

  db.seed('users/uid_provider_1', {
    uid: 'uid_provider_1',
    role: 'PROVIDER',
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    kycStatus: 'PENDING_REVIEW',
    reviewVersion: 1,
    reviewRound: 1,
    displayName: 'Provider One',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('users/uid_provider_1/private/info', {
    uid: 'uid_provider_1',
    email: 'prov1@sanayee.eg',
    phone: '01000000011',
    nationalIdFrontUrl: 'kyc/uid_provider_1/front.jpg',
    nationalIdBackUrl: 'kyc/uid_provider_1/back.jpg',
  });

  db.seed('users/uid_suspended_customer', {
    uid: 'uid_suspended_customer',
    role: 'CUSTOMER',
    accountStatus: 'SUSPENDED',
    emailVerified: true,
    profileReviewStatus: 'APPROVED',
    displayName: 'Suspended Customer',
    createdAt: now,
    updatedAt: now,
  });

  db.seed('platform_settings/global', {
    jobOpenWindowMinutes: 15,
    communicationWindowHours: 24,
    minTopUpEgp: 20,
    defaultCustomerFeeEgp: 25,
    defaultProviderFeeEgp: 35,
    defaultCommercialFeeEgp: 30,
  });

  db.seed('categories/cat_plumbing', {
    id: 'cat_plumbing',
    nameAr: 'سباكة',
    nameEn: 'Plumbing',
    isActive: true,
    applicability: 'SERVICES',
  });

  const adminOps = new FirestoreAdminOperationsAdapter({
    db,
    authClient: {
      revokeRefreshTokens: async (uid: string) => {
        revokedUids.push(uid);
      },
    },
  });
  const prAdapter = new FirestoreProfileReviewPersistenceAdapter({
    db,
  });
  const adminService = new ProfileReviewAdminService({
    persistence: prAdapter,
    adminOps,
  });

  const actors: Record<string, { uid: string; email: string; displayName: string; emailVerified: boolean }> = {
    uid_founder: {
      uid: 'uid_founder',
      email: 'founder@sanayee.eg',
      displayName: 'Founder Account',
      emailVerified: true,
    },
    uid_admin_1: {
      uid: 'uid_admin_1',
      email: 'admin1@sanayee.eg',
      displayName: 'Admin One',
      emailVerified: true,
    },
    uid_admin_2: {
      uid: 'uid_admin_2',
      email: 'admin2@sanayee.eg',
      displayName: 'Admin Two',
      emailVerified: true,
    },
    uid_reviewer_1: {
      uid: 'uid_reviewer_1',
      email: 'reviewer1@sanayee.eg',
      displayName: 'Reviewer One',
      emailVerified: true,
    },
  };

  const app = createApiApp(new PaymobPaymentService(), {
    adminRouter: createAdminRouter(adminService, {
      resolveActor: (req) => {
        const uid = String(req.headers['x-test-uid'] ?? '');
        const actor = actors[uid];
        if (!actor) {
          throw new AdminAuthError(401, 'UNAUTHENTICATED', 'Missing auth', 'مطلوب تسجيل الدخول');
        }
        return actor;
      },
    }),
  });

  return { db, adminOps, prAdapter, adminService, app, actors, revokedUids };
}

// =============================================================================
// 1. AUD-R1-03: Segregation of Duties — Self-Review & Self-Note Blocked
// =============================================================================

test('AUD-R1-03 (Case 1): Self-review decisions (APPROVED/REJECTED/CHANGES_REQUESTED) and self-notes are blocked with 403 SELF_REVIEW_FORBIDDEN for ALL admin roles with ZERO mutations', async () => {
  const { db, prAdapter, app, actors } = createBatch2AdminHarness();

  await withServer(app, async (baseUrl) => {
    const rolesToTest = [
      { uid: 'uid_reviewer_1', label: 'PROFILE_REVIEW_ADMIN' },
      { uid: 'uid_admin_1', label: 'ADMIN' },
      { uid: 'uid_founder', label: 'SUPER_ADMIN' },
    ];
    const decisions: Array<{ decisionType: 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED'; reason?: string }> = [
      { decisionType: 'APPROVED' },
      { decisionType: 'REJECTED', reason: 'Self rejection attempt' },
      { decisionType: 'CHANGES_REQUESTED', reason: 'Self changes attempt' },
    ];

    for (const roleCase of rolesToTest) {
      for (const dec of decisions) {
        // HTTP route test
        const res = await fetch(`${baseUrl}/api/admin/profiles/${roleCase.uid}/decision`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-uid': roleCase.uid },
          body: JSON.stringify({
            profileType: 'PROVIDER',
            decisionType: dec.decisionType,
            reason: dec.reason,
            expectedVersion: 1,
          }),
        });
        assert.equal(res.status, 403, `${roleCase.label} HTTP ${dec.decisionType} must be 403`);
        const json = (await res.json()) as { ok: boolean; code: string };
        assert.equal(json.ok, false);
        assert.equal(json.code, 'SELF_REVIEW_FORBIDDEN');

        // Direct adapter call (tests adapter fail-fast + defense-in-depth)
        const direct = await prAdapter.submitReviewDecision({
          actor: actors[roleCase.uid],
          profileId: roleCase.uid,
          profileType: 'PROVIDER',
          decisionType: dec.decisionType,
          reason: dec.reason,
          expectedVersion: 1,
        });
        assert.equal(direct.ok, false);
        if (!direct.ok) {
          assert.equal(direct.httpStatus, 403);
          assert.equal(direct.code, 'SELF_REVIEW_FORBIDDEN');
        }
      }

      // Self internal note blocked via HTTP and adapter
      const noteRes = await fetch(`${baseUrl}/api/admin/profiles/${roleCase.uid}/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': roleCase.uid },
        body: JSON.stringify({
          profileType: 'PROVIDER',
          note: 'Attempting self internal note',
        }),
      });
      assert.equal(noteRes.status, 403);
      const noteJson = (await noteRes.json()) as { ok: boolean; code: string };
      assert.equal(noteJson.ok, false);
      assert.equal(noteJson.code, 'SELF_REVIEW_FORBIDDEN');

      // Verify ZERO mutations to users/{uid}
      const userSnap = await db.doc(`users/${roleCase.uid}`).get();
      assert.equal(userSnap.data()?.kycStatus, 'PENDING_REVIEW');
      assert.equal(userSnap.data()?.reviewVersion, 1);
    }

    // Verify ZERO writes to profile_reviews, profile_review_notes, admin_messages, audit_logs
    assert.equal((await db.collection('profile_reviews').get()).docs.length, 0);
    assert.equal((await db.collection('profile_review_notes').get()).docs.length, 0);
    assert.equal((await db.collection('admin_messages').get()).docs.length, 0);
    assert.equal((await db.collection('audit_logs').get()).docs.length, 0);
  });
});

// =============================================================================
// 2. AUD-R1-03: Positive Control — Reviewing Another User Works Normally
// =============================================================================

test('AUD-R1-03 (Case 2): Authorized reviewer can approve and add internal notes on ANOTHER user profile without regression', async () => {
  const { db, app } = createBatch2AdminHarness();

  await withServer(app, async (baseUrl) => {
    const noteRes = await fetch(`${baseUrl}/api/admin/profiles/uid_provider_1/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_reviewer_1' },
      body: JSON.stringify({
        profileType: 'PROVIDER',
        note: 'Verified Egyptian national ID documents clearly.',
      }),
    });
    assert.equal(noteRes.status, 201);

    const approveRes = await fetch(`${baseUrl}/api/admin/profiles/uid_provider_1/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_reviewer_1' },
      body: JSON.stringify({
        profileType: 'PROVIDER',
        decisionType: 'APPROVED',
        expectedVersion: 1,
      }),
    });
    assert.equal(approveRes.status, 200);
    const approveJson = (await approveRes.json()) as { ok: boolean; newStatus: string; newVersion: number };
    assert.equal(approveJson.ok, true);
    assert.equal(approveJson.newStatus, 'APPROVED');
    assert.equal(approveJson.newVersion, 2);

    const provSnap = await db.doc('users/uid_provider_1').get();
    assert.equal(provSnap.data()?.kycStatus, 'APPROVED');
    assert.equal(provSnap.data()?.reviewVersion, 2);
    assert.equal((await db.collection('profile_reviews').get()).docs.length, 1);
    assert.equal((await db.collection('profile_review_notes').get()).docs.length, 1);
    assert.equal((await db.collection('admin_messages').get()).docs.length, 1);
  });
});

// =============================================================================
// 3 & 4. AUD-R1-04: Cross-Admin Lockout Prevention & Positive Controls
// =============================================================================

test('AUD-R1-04 (Cases 3 & 4): Regular ADMIN cannot suspend or reactivate active ADMIN/PROFILE_REVIEW_ADMIN (403, zero writes, zero token revocation), while regular users, revoked admins, and SUPER_ADMIN governance still work', async () => {
  const { db, app, revokedUids } = createBatch2AdminHarness();

  await withServer(app, async (baseUrl) => {
    // 3A. Regular ADMIN tries to SUSPEND active peer ADMIN -> 403 FORBIDDEN_ACCOUNT_CONTROL
    const suspPeerAdmin = await fetch(`${baseUrl}/api/admin/accounts/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_admin_1' },
      body: JSON.stringify({
        userId: 'uid_admin_2',
        targetRole: 'CUSTOMER',
        nextStatus: 'SUSPENDED',
        visibleReason: 'Unauthorized peer lockout attempt',
      }),
    });
    assert.equal(suspPeerAdmin.status, 403);
    assert.equal(((await suspPeerAdmin.json()) as { code: string }).code, 'FORBIDDEN_ACCOUNT_CONTROL');

    // 3B. Regular ADMIN tries to SUSPEND active PROFILE_REVIEW_ADMIN -> 403 FORBIDDEN_ACCOUNT_CONTROL
    const suspReviewer = await fetch(`${baseUrl}/api/admin/accounts/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_admin_1' },
      body: JSON.stringify({
        userId: 'uid_reviewer_1',
        targetRole: 'PROVIDER',
        nextStatus: 'SUSPENDED',
        visibleReason: 'Unauthorized reviewer lockout attempt',
      }),
    });
    assert.equal(suspReviewer.status, 403);
    assert.equal(((await suspReviewer.json()) as { code: string }).code, 'FORBIDDEN_ACCOUNT_CONTROL');

    // 3C. Regular ADMIN tries to REACTIVATE (ACTIVE) suspended active-role PROFILE_REVIEW_ADMIN -> 403
    const reactivateReviewer = await fetch(`${baseUrl}/api/admin/accounts/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_admin_1' },
      body: JSON.stringify({
        userId: 'uid_reviewer_suspended',
        targetRole: 'CUSTOMER',
        nextStatus: 'ACTIVE',
        visibleReason: 'Attempting unauthorized reactivation',
      }),
    });
    assert.equal(reactivateReviewer.status, 403);
    assert.equal(
      ((await reactivateReviewer.json()) as { code: string }).code,
      'FORBIDDEN_ACCOUNT_CONTROL'
    );

    // 3D. Regular ADMIN tries to SUSPEND Founder or self -> 403
    const suspFounder = await fetch(`${baseUrl}/api/admin/accounts/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_admin_1' },
      body: JSON.stringify({
        userId: 'uid_founder',
        targetRole: 'PROVIDER',
        nextStatus: 'SUSPENDED',
        visibleReason: 'Founder lockout attempt',
      }),
    });
    assert.equal(suspFounder.status, 403);

    // Verify ZERO state changes, ZERO token revocations, ZERO audit_logs from rejected attempts
    assert.equal((await db.doc('users/uid_admin_2').get()).data()?.accountStatus, 'ACTIVE');
    assert.equal((await db.doc('users/uid_reviewer_1').get()).data()?.accountStatus, 'ACTIVE');
    assert.equal((await db.doc('users/uid_reviewer_suspended').get()).data()?.accountStatus, 'SUSPENDED');
    assert.equal(revokedUids.length, 0);
    assert.equal((await db.collection('audit_logs').get()).docs.length, 0);

    // 4A. Positive control: Regular ADMIN suspends & reactivates regular CUSTOMER
    const suspCust = await fetch(`${baseUrl}/api/admin/accounts/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_admin_1' },
      body: JSON.stringify({
        userId: 'uid_customer_1',
        targetRole: 'CUSTOMER',
        nextStatus: 'SUSPENDED',
        visibleReason: 'Verified policy violation',
      }),
    });
    assert.equal(suspCust.status, 200);
    assert.equal((await db.doc('users/uid_customer_1').get()).data()?.accountStatus, 'SUSPENDED');
    assert.deepEqual(revokedUids, ['uid_customer_1']);

    // 4B. Positive control: Regular ADMIN can suspend a former admin whose role is REVOKED
    const suspFormer = await fetch(`${baseUrl}/api/admin/accounts/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_admin_1' },
      body: JSON.stringify({
        userId: 'uid_former_admin',
        targetRole: 'CUSTOMER',
        nextStatus: 'SUSPENDED',
        visibleReason: 'Former admin violated terms',
      }),
    });
    assert.equal(suspFormer.status, 200);
    assert.equal((await db.doc('users/uid_former_admin').get()).data()?.accountStatus, 'SUSPENDED');
    assert.deepEqual(revokedUids, ['uid_customer_1', 'uid_former_admin']);

    // 4C. Positive control: SUPER_ADMIN (Founder) CAN suspend and reactivate active ADMIN & PROFILE_REVIEW_ADMIN
    const founderSuspAdmin = await fetch(`${baseUrl}/api/admin/accounts/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_founder' },
      body: JSON.stringify({
        userId: 'uid_admin_2',
        targetRole: 'CUSTOMER',
        nextStatus: 'SUSPENDED',
        visibleReason: 'Founder governance hold',
      }),
    });
    assert.equal(founderSuspAdmin.status, 200);
    assert.equal((await db.doc('users/uid_admin_2').get()).data()?.accountStatus, 'SUSPENDED');
    assert.deepEqual(revokedUids, ['uid_customer_1', 'uid_former_admin', 'uid_admin_2']);

    const founderReactivateReviewer = await fetch(`${baseUrl}/api/admin/accounts/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_founder' },
      body: JSON.stringify({
        userId: 'uid_reviewer_suspended',
        targetRole: 'CUSTOMER',
        nextStatus: 'ACTIVE',
        visibleReason: 'Cleared by Founder',
      }),
    });
    assert.equal(founderReactivateReviewer.status, 200);
    assert.equal((await db.doc('users/uid_reviewer_suspended').get()).data()?.accountStatus, 'ACTIVE');
  });
});

// =============================================================================
// 5 & 6. AUD-R1-07: Strict Validation on /api/admin/fees & /api/admin/accounts/status
// =============================================================================

test('AUD-R1-07 (Case 5): POST /api/admin/fees rejects coerced/invalid amountEgp, side, scope, and missing scope params with 400 and ZERO mutations', async () => {
  const { db, app } = createBatch2AdminHarness();

  await withServer(app, async (baseUrl) => {
    const invalidPayloads: Array<{ label: string; body: Record<string, unknown> }> = [
      { label: 'amountEgp: null', body: { side: 'CUSTOMER', scope: 'GENERAL_DEFAULT', amountEgp: null } },
      { label: 'amountEgp: ""', body: { side: 'CUSTOMER', scope: 'GENERAL_DEFAULT', amountEgp: '' } },
      { label: 'amountEgp: "   "', body: { side: 'CUSTOMER', scope: 'GENERAL_DEFAULT', amountEgp: '   ' } },
      { label: 'amountEgp: "25" (string)', body: { side: 'CUSTOMER', scope: 'GENERAL_DEFAULT', amountEgp: '25' } },
      { label: 'amountEgp: false', body: { side: 'CUSTOMER', scope: 'GENERAL_DEFAULT', amountEgp: false } },
      { label: 'amountEgp: true', body: { side: 'CUSTOMER', scope: 'GENERAL_DEFAULT', amountEgp: true } },
      { label: 'amountEgp: []', body: { side: 'CUSTOMER', scope: 'GENERAL_DEFAULT', amountEgp: [] } },
      { label: 'amountEgp: {}', body: { side: 'CUSTOMER', scope: 'GENERAL_DEFAULT', amountEgp: {} } },
      { label: 'amountEgp: omitted', body: { side: 'CUSTOMER', scope: 'GENERAL_DEFAULT' } },
      { label: 'amountEgp: -1', body: { side: 'CUSTOMER', scope: 'GENERAL_DEFAULT', amountEgp: -1 } },
      { label: 'amountEgp: 10001', body: { side: 'CUSTOMER', scope: 'GENERAL_DEFAULT', amountEgp: 10001 } },
      { label: 'side: invalid', body: { side: 'BOTH', scope: 'GENERAL_DEFAULT', amountEgp: 25 } },
      { label: 'side: missing', body: { scope: 'GENERAL_DEFAULT', amountEgp: 25 } },
      { label: 'scope: invalid', body: { side: 'CUSTOMER', scope: 'INVALID_SCOPE', amountEgp: 25 } },
      { label: 'scope: missing', body: { side: 'CUSTOMER', amountEgp: 25 } },
      { label: 'CATEGORY_OVERRIDE missing categoryId', body: { side: 'CUSTOMER', scope: 'CATEGORY_OVERRIDE', amountEgp: 25 } },
      { label: 'ACTIVITY_DEFAULT missing activityType', body: { side: 'CUSTOMER', scope: 'ACTIVITY_DEFAULT', amountEgp: 25 } },
    ];

    for (const tc of invalidPayloads) {
      const res = await fetch(`${baseUrl}/api/admin/fees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_founder' },
        body: JSON.stringify(tc.body),
      });
      assert.equal(res.status, 400, `Expected 400 for ${tc.label}, got ${res.status}`);
      const json = (await res.json()) as { ok: boolean };
      assert.equal(json.ok, false);
    }

    // Verify ZERO fee_configs and ZERO changes to platform_settings/global (still 25/35)
    assert.equal((await db.collection('fee_configs').get()).docs.length, 0);
    assert.equal((await db.doc('platform_settings/global').get()).data()?.defaultCustomerFeeEgp, 25);
    assert.equal((await db.collection('audit_logs').get()).docs.length, 0);

    // Positive control: explicit numeric 0 and category override succeed
    const validZero = await fetch(`${baseUrl}/api/admin/fees`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_founder' },
      body: JSON.stringify({
        side: 'CUSTOMER',
        scope: 'CATEGORY_OVERRIDE',
        categoryId: 'cat_plumbing',
        activityType: null,
        amountEgp: 0,
      }),
    });
    assert.equal(validZero.status, 200);
    const validPositive = await fetch(`${baseUrl}/api/admin/fees`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_founder' },
      body: JSON.stringify({
        side: 'CUSTOMER',
        scope: 'GENERAL_DEFAULT',
        categoryId: null,
        activityType: null,
        amountEgp: 42.5,
      }),
    });
    assert.equal(validPositive.status, 200);
    assert.equal((await db.doc('platform_settings/global').get()).data()?.defaultCustomerFeeEgp, 42.5);
  });
});

test('AUD-R1-07 (Case 6): POST /api/admin/accounts/status rejects typos/null/undefined nextStatus or invalid targetRole with 400 (NEVER silently reactivates suspended accounts)', async () => {
  const { db, app } = createBatch2AdminHarness();

  await withServer(app, async (baseUrl) => {
    const invalidStatusPayloads: Array<{ label: string; body: Record<string, unknown> }> = [
      {
        label: 'typo "SUSPEND" on suspended account',
        body: {
          userId: 'uid_suspended_customer',
          targetRole: 'CUSTOMER',
          nextStatus: 'SUSPEND',
          visibleReason: 'Typo should fail closed',
        },
      },
      {
        label: 'lowercase "active"',
        body: {
          userId: 'uid_suspended_customer',
          targetRole: 'CUSTOMER',
          nextStatus: 'active',
          visibleReason: 'Case mismatch',
        },
      },
      {
        label: 'empty string nextStatus',
        body: {
          userId: 'uid_suspended_customer',
          targetRole: 'CUSTOMER',
          nextStatus: '',
          visibleReason: 'Empty status',
        },
      },
      {
        label: 'null nextStatus',
        body: {
          userId: 'uid_suspended_customer',
          targetRole: 'CUSTOMER',
          nextStatus: null,
          visibleReason: 'Null status',
        },
      },
      {
        label: 'missing nextStatus',
        body: {
          userId: 'uid_suspended_customer',
          targetRole: 'CUSTOMER',
          visibleReason: 'Undefined status',
        },
      },
      {
        label: 'missing targetRole',
        body: {
          userId: 'uid_suspended_customer',
          nextStatus: 'ACTIVE',
          visibleReason: 'Missing role',
        },
      },
      {
        label: 'invalid targetRole ADMIN',
        body: {
          userId: 'uid_suspended_customer',
          targetRole: 'ADMIN',
          nextStatus: 'ACTIVE',
          visibleReason: 'Wrong role',
        },
      },
      {
        label: 'invalid userId',
        body: {
          userId: 'bad/user/id',
          targetRole: 'CUSTOMER',
          nextStatus: 'ACTIVE',
          visibleReason: 'Bad uid',
        },
      },
    ];

    for (const tc of invalidStatusPayloads) {
      const res = await fetch(`${baseUrl}/api/admin/accounts/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': 'uid_founder' },
        body: JSON.stringify(tc.body),
      });
      assert.equal(res.status, 400, `Expected 400 for ${tc.label}, got ${res.status}`);
      const json = (await res.json()) as { ok: boolean };
      assert.equal(json.ok, false);
    }

    // Critical assertion: suspended account MUST STILL be SUSPENDED (zero accidental reactivation)
    assert.equal(
      (await db.doc('users/uid_suspended_customer').get()).data()?.accountStatus,
      'SUSPENDED'
    );
    assert.equal((await db.collection('audit_logs').get()).docs.length, 0);
  });
});

// =============================================================================
// 7, 8, 9 & 10. AUD-R1-09: Atomic audit_logs in acceptJobForMatch & respondReclassification
//               + listAuditLogs() compatibility + Red-Line firestore.indexes.json guard
// =============================================================================

test('AUD-R1-09 (Cases 7, 8, 9 & 10): acceptJobForMatch & respondReclassification write deterministic atomic audit_logs on success, ZERO on failure, and listAuditLogs() reads them cleanly', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const nowIso = '2026-12-18T14:00:00.000Z';
  const now = new Date(nowIso);
  const futureIso = '2026-12-18T15:00:00.000Z';
  const validToIso = '2026-12-25T14:00:00.000Z';

  // Seed Founder for listAuditLogs() verification
  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'uid_founder',
    ownerEmail: 'founder@sanayee.eg',
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
  });
  db.seed('users/uid_founder', {
    uid: 'uid_founder',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    profileReviewStatus: 'APPROVED',
  });
  db.seed('admins/uid_founder', {
    uid: 'uid_founder',
    email: 'founder@sanayee.eg',
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
  });

  // Seed Category & Settings
  db.seed('platform_settings/global', {
    jobOpenWindowMinutes: 15,
    communicationWindowHours: 24,
    minTopUpEgp: 20,
    defaultCustomerFeeEgp: 20,
    defaultProviderFeeEgp: 30,
  });
  db.seed('categories/cat_plumbing', {
    id: 'cat_plumbing',
    nameAr: 'سباكة',
    nameEn: 'Plumbing',
    isActive: true,
    applicability: 'SERVICES',
    communicationWindowHours: 24,
  });

  // Seed Customer + Wallet
  db.seed('users/uid_cust_match', {
    uid: 'uid_cust_match',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    profileReviewStatus: 'APPROVED',
    displayName: 'Match Customer',
  });
  db.seed('users/uid_cust_match/private/info', {
    uid: 'uid_cust_match',
    phone: '01011112222',
  });
  db.seed('wallets/uid_cust_match', {
    ownerId: 'uid_cust_match',
    currency: 'EGP',
    bookBalance: 100,
    reservedBalance: 20,
    availableBalance: 80,
    updatedAt: now,
  });

  // Seed Provider + Wallet + Active Provider Promotion
  db.seed('users/uid_prov_match', {
    uid: 'uid_prov_match',
    role: 'PROVIDER',
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    kycStatus: 'APPROVED',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    isAvailable: true,
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: [],
    workRegionIds: ['reg_cairo'],
    lat: 30.0444,
    lng: 31.2357,
    displayName: 'Match Provider',
  });
  db.seed('users/uid_prov_match/private/info', {
    uid: 'uid_prov_match',
    phone: '01033334444',
    primaryCategoryId: 'cat_plumbing',
    workRegionIds: ['reg_cairo'],
  });
  db.seed('wallets/uid_prov_match', {
    ownerId: 'uid_prov_match',
    currency: 'EGP',
    bookBalance: 50,
    reservedBalance: 0,
    availableBalance: 50,
    updatedAt: now,
  });
  db.seed('promotions/promo_prov_free_1', {
    id: 'promo_prov_free_1',
    targetUserId: 'uid_prov_match',
    targetRole: 'PROVIDER',
    audience: 'PROVIDER',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validTo: new Date(validToIso),
    createdAt: now,
    updatedAt: now,
  });

  // Seed Low-Balance Provider (for failed accept -> ZERO audit log test)
  db.seed('users/uid_prov_broke', {
    uid: 'uid_prov_broke',
    role: 'PROVIDER',
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    kycStatus: 'APPROVED',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    isAvailable: true,
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: [],
    workRegionIds: ['reg_cairo'],
    lat: 30.0444,
    lng: 31.2357,
    displayName: 'Broke Provider',
  });
  db.seed('wallets/uid_prov_broke', {
    ownerId: 'uid_prov_broke',
    currency: 'EGP',
    bookBalance: 5,
    reservedBalance: 0,
    availableBalance: 5,
    updatedAt: now,
  });

  // Seed OPEN Job + Active Reservation
  db.seed('jobs/job_aud_1', {
    id: 'job_aud_1',
    customerId: 'uid_cust_match',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_cairo',
    lat: 30.045,
    lng: 31.236,
    title: 'Fix kitchen sink leak',
    description: 'Pipe leaking under sink',
    status: 'OPEN',
    customerGrossFee: 20,
    providerGrossFee: 30,
    openWindowMinutes: 60,
    expiresAt: new Date(futureIso),
    createdAt: now,
    updatedAt: now,
  });
  db.seed('job_reservations/job_aud_1', {
    id: 'job_aud_1',
    jobId: 'job_aud_1',
    customerId: 'uid_cust_match',
    status: 'ACTIVE',
    grossFeeEgp: 20,
    reservedAmountEgp: 20,
    promotionCoverageEgp: 0,
    createdAt: now,
    updatedAt: now,
  });

  const jobService = new FirestoreJobService({ db });
  const accountService = new FirestoreAccountService({ db });
  const adminOps = new FirestoreAdminOperationsAdapter({ db });

  // Case 8: Failed accept (insufficient provider balance) -> ZERO audit_logs written
  const failedAccept = await jobService.acceptJobForMatch({
    provider: { uid: 'uid_prov_broke', emailVerified: true },
    jobId: 'job_aud_1',
    nowIso,
  });
  assert.equal(failedAccept.ok, false);
  if (!failedAccept.ok) {
    assert.equal(failedAccept.code, 'PROVIDER_INSUFFICIENT_BALANCE');
  }
  assert.equal((await db.doc('audit_logs/aud_match_job_aud_1').get()).exists, false);

  // Case 7: Successful accept with provider promotion -> deterministic audit_logs/aud_match_job_aud_1 written atomically
  const okAccept = await jobService.acceptJobForMatch({
    provider: { uid: 'uid_prov_match', emailVerified: true },
    jobId: 'job_aud_1',
    nowIso,
  });
  assert.equal(okAccept.ok, true);

  const matchAuditSnap = await db.doc('audit_logs/aud_match_job_aud_1').get();
  assert.equal(matchAuditSnap.exists, true);
  const matchAudit = matchAuditSnap.data()!;
  assert.equal(matchAudit.id, 'aud_match_job_aud_1');
  assert.equal(matchAudit.actorId, 'uid_prov_match');
  assert.equal(matchAudit.action, 'JOB_MATCH_ACCEPTED');
  assert.equal(matchAudit.targetType, 'MATCH');
  assert.equal(matchAudit.targetId, 'job_aud_1');
  assert.match(String(matchAudit.summary), /gross=20.*coverage=0.*net=20/i);
  assert.match(String(matchAudit.summary), /gross=30.*coverage=30.*net=0/i);
  assert.match(String(matchAudit.summary), /providerPromo=promo_prov_free_1/);

  // Case 9: respondReclassification — failed storefront -> ZERO audit log, then accept & decline -> deterministic atomic audit logs
  db.seed('reclassification_requests/reclass_req_accept', {
    id: 'reclass_req_accept',
    providerId: 'uid_prov_match',
    initiatedBy: 'ADMIN',
    targetProviderType: 'SHOP_STORE',
    targetActivityType: 'PRODUCTS_AND_GOODS',
    storefrontPhotoUrl: null,
    status: 'AWAITING_PROVIDER_CONFIRMATION',
    reason: 'Admin proposed shop upgrade',
    createdAt: now,
    updatedAt: now,
  });

  // Missing storefront photo on accept -> rejected 400, ZERO audit log
  const failedReclass = await accountService.respondReclassification({
    actor: { uid: 'uid_prov_match', emailVerified: true },
    requestId: 'reclass_req_accept',
    accept: true,
    nowIso: '2026-12-18T14:01:00.000Z',
  });
  assert.equal(failedReclass.ok, false);
  assert.equal((await db.doc('audit_logs/aud_reclass_resp_reclass_req_accept').get()).exists, false);

  // Accept with valid storefront object path -> audit_logs/aud_reclass_resp_reclass_req_accept written atomically
  const okReclassAccept = await accountService.respondReclassification({
    actor: { uid: 'uid_prov_match', emailVerified: true },
    requestId: 'reclass_req_accept',
    accept: true,
    storefrontPhotoUrl: 'users/uid_prov_match/storefront/store_1.jpg',
    nowIso: '2026-12-18T14:02:00.000Z',
  });
  assert.equal(okReclassAccept.ok, true);

  const reclassAcceptAuditSnap = await db.doc('audit_logs/aud_reclass_resp_reclass_req_accept').get();
  assert.equal(reclassAcceptAuditSnap.exists, true);
  const reclassAcceptAudit = reclassAcceptAuditSnap.data()!;
  assert.equal(reclassAcceptAudit.id, 'aud_reclass_resp_reclass_req_accept');
  assert.equal(reclassAcceptAudit.actorId, 'uid_prov_match');
  assert.equal(reclassAcceptAudit.action, 'RECLASSIFICATION_PROVIDER_ACCEPTED');
  assert.equal(reclassAcceptAudit.targetType, 'RECLASSIFICATION_REQUEST');
  assert.equal(reclassAcceptAudit.targetId, 'reclass_req_accept');
  assert.match(String(reclassAcceptAudit.summary), /ACCEPTED/);
  assert.match(String(reclassAcceptAudit.summary), /CRAFTSMAN -> SHOP_STORE/);
  assert.match(String(reclassAcceptAudit.summary), /SERVICES -> PRODUCTS_AND_GOODS/);

  // Decline reclassification -> audit_logs/aud_reclass_resp_reclass_req_decline written atomically
  db.seed('reclassification_requests/reclass_req_decline', {
    id: 'reclass_req_decline',
    providerId: 'uid_prov_match',
    initiatedBy: 'ADMIN',
    targetProviderType: 'HYBRID',
    targetActivityType: 'BOTH',
    storefrontPhotoUrl: null,
    status: 'AWAITING_PROVIDER_CONFIRMATION',
    reason: 'Admin proposed hybrid',
    createdAt: now,
    updatedAt: now,
  });
  const okReclassDecline = await accountService.respondReclassification({
    actor: { uid: 'uid_prov_match', emailVerified: true },
    requestId: 'reclass_req_decline',
    accept: false,
    nowIso: '2026-12-18T14:03:00.000Z',
  });
  assert.equal(okReclassDecline.ok, true);

  const reclassDeclineAuditSnap = await db
    .doc('audit_logs/aud_reclass_resp_reclass_req_decline')
    .get();
  assert.equal(reclassDeclineAuditSnap.exists, true);
  const reclassDeclineAudit = reclassDeclineAuditSnap.data()!;
  assert.equal(reclassDeclineAudit.action, 'RECLASSIFICATION_PROVIDER_DECLINED');
  assert.equal(reclassDeclineAudit.targetType, 'RECLASSIFICATION_REQUEST');
  assert.equal(reclassDeclineAudit.targetId, 'reclass_req_decline');
  assert.match(String(reclassDeclineAudit.summary), /DECLINED/);
  assert.match(String(reclassDeclineAudit.summary), /SHOP_STORE -> SHOP_STORE/);

  // Case 10: listAuditLogs() reads all three records cleanly with non-empty fields
  const listed = await adminOps.listAuditLogs({
    actor: {
      uid: 'uid_founder',
      email: 'founder@sanayee.eg',
      displayName: 'Founder',
      emailVerified: true,
    },
    limit: 20,
  });
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  const ids = listed.data.auditLogs.map((l) => l.id);
  assert.ok(ids.includes('aud_match_job_aud_1'));
  assert.ok(ids.includes('aud_reclass_resp_reclass_req_accept'));
  assert.ok(ids.includes('aud_reclass_resp_reclass_req_decline'));
  for (const rec of listed.data.auditLogs) {
    assert.ok(rec.id.length > 0);
    assert.ok(rec.actorId.length > 0);
    assert.ok(rec.action.length > 0);
    assert.ok(rec.targetType.length > 0);
    assert.ok(rec.targetId.length > 0);
    assert.ok(rec.summary.length > 0);
    assert.ok(rec.createdAt.length > 0);
  }
});

// =============================================================================
// Red-Line Guard: firestore.indexes.json Untouched (AUD-R1-05 Excluded)
// =============================================================================

test('RED LINE (AUD-R1-05 Excluded): firestore.indexes.json remains strictly untouched (35 indexes, fieldOverrides: [], private.email in indexes)', () => {
  const indexesPath = path.resolve(process.cwd(), 'firestore.indexes.json');
  const parsed = JSON.parse(fs.readFileSync(indexesPath, 'utf8')) as {
    indexes: Array<{ collectionGroup: string; queryScope?: string; fields: Array<{ fieldPath: string }> }>;
    fieldOverrides: unknown[];
  };
  assert.equal(parsed.indexes.length, 35);
  assert.deepEqual(parsed.fieldOverrides, []);
  const hasPrivateEmailIndex = parsed.indexes.some(
    (idx) =>
      idx.collectionGroup === 'private' &&
      idx.queryScope === 'COLLECTION_GROUP' &&
      idx.fields.some((f) => f.fieldPath === 'email')
  );
  assert.equal(hasPrivateEmailIndex, true);
});
