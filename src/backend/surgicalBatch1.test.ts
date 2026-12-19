/**
 * SANAYEE — SURGICAL IMPLEMENTATION BATCH 1
 * Focused Regression Suite covering Workstreams A, B, C, D, and E.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Express } from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { FirestoreAccountService } from './firestoreAccountService.ts';
import { FirestoreAccountDeletionService } from './firestoreAccountDeletionService.ts';
import { createAdminRouter, ProfileReviewAdminService } from './profileReviewAdmin.ts';
import { createInitialMarketplaceState } from '../domain/seed.ts';
import { providerHandleCorrection } from '../domain/engine.ts';
import { assignProfileReviewAdminRole } from '../domain/profileReview.ts';
import { statusColorClass } from '../i18n/translations.ts';
import type { AccountStatus } from '../domain/types.ts';

const DELETION_LIFECYCLE_STATUSES: AccountStatus[] = [
  'PENDING_DELETION',
  'DELETION_PROCESSING',
  'DELETION_BLOCKED',
  'DELETED',
];

async function withServer(app: Express, fn: (baseUrl: string) => Promise<void>): Promise<void> {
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

async function listCol(
  db: IndexValidatingFirestoreEngine,
  collectionPath: string
): Promise<Array<{ id: string; data: Record<string, unknown> }>> {
  const snap = await db.collection(collectionPath).get();
  return snap.docs.map((d) => ({ id: d.id, data: d.data() ?? {} }));
}

function createHarness() {
  const db = new IndexValidatingFirestoreEngine();
  const revokedUids: string[] = [];
  const now = new Date('2026-12-19T01:00:00.000Z');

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

  db.seed('users/uid_founder', {
    uid: 'uid_founder',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    profileReviewStatus: 'APPROVED',
    displayName: 'Platform Founder',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('users/uid_founder/private/info', {
    uid: 'uid_founder',
    email: 'founder@sanayee.eg',
    phone: '01000000000',
  });
  db.seed('admins/uid_founder', {
    uid: 'uid_founder',
    email: 'founder@sanayee.eg',
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    grantedAt: now,
    grantedBy: 'uid_founder',
  });

  const adminOps = new FirestoreAdminOperationsAdapter({
    db: db as never,
    authClient: {
      revokeRefreshTokens: async (uid: string) => {
        revokedUids.push(uid);
      },
    },
  });
  const profileReview = new FirestoreProfileReviewPersistenceAdapter({
    db: db as never,
  });
  const accountService = new FirestoreAccountService({ db: db as never });
  const deletionService = new FirestoreAccountDeletionService({ db: db as never });

  const founderActor = {
    uid: 'uid_founder',
    email: 'founder@sanayee.eg',
    displayName: 'Platform Founder',
    emailVerified: true,
  };

  return {
    db,
    revokedUids,
    now,
    adminOps,
    profileReview,
    accountService,
    deletionService,
    founderActor,
  };
}

// =============================================================================
// WORKSTREAM A — ACCOUNT DELETION LIFECYCLE SAFETY
// =============================================================================

test('Workstream A1: updateAccountStatus blocks ACTIVE/SUSPENDED transitions for all deletion lifecycle states with 409 ACCOUNT_DELETION_LOCKED and zero side effects', async () => {
  const { db, revokedUids, now, adminOps, founderActor } = createHarness();

  for (const status of DELETION_LIFECYCLE_STATUSES) {
    const uid = `uid_del_${status.toLowerCase()}`;
    db.seed(`users/${uid}`, {
      uid,
      role: 'CUSTOMER',
      accountStatus: status,
      emailVerified: true,
      profileReviewStatus: 'APPROVED',
      displayName: `User ${status}`,
      createdAt: now,
      updatedAt: now,
    });
    db.seed(`users/${uid}/private/info`, {
      uid,
      email: `${uid}@sanayee.eg`,
      phone: '01011111111',
    });

    const beforeAuditCount = (await listCol(db, 'audit_logs')).length;
    const beforeMsgCount = (await listCol(db, 'admin_messages')).length;

    for (const nextStatus of ['ACTIVE', 'SUSPENDED'] as const) {
      const res = await adminOps.updateAccountStatus({
        actor: founderActor,
        userId: uid,
        targetRole: 'CUSTOMER',
        nextStatus,
        visibleReason: nextStatus === 'SUSPENDED' ? 'Attempting suspend on deleting user' : '',
        internalNote: '',
        nowIso: '2026-12-19T02:00:00.000Z',
      });
      assert.equal(res.ok, false, `Expected failure for ${status} -> ${nextStatus}`);
      if (!res.ok) {
        assert.equal(res.httpStatus, 409);
        assert.equal(res.code, 'ACCOUNT_DELETION_LOCKED');
      }
      assert.equal(db.readRaw(`users/${uid}`)?.accountStatus, status);
    }

    assert.equal(revokedUids.length, 0);
    assert.equal((await listCol(db, 'audit_logs')).length, beforeAuditCount);
    assert.equal((await listCol(db, 'admin_messages')).length, beforeMsgCount);
  }
});

test('Workstream A2: adjustWallet and createLedgerEntry block all deletion lifecycle states with 409 ACCOUNT_DELETION_LOCKED and zero writes', async () => {
  const { db, now, adminOps, founderActor } = createHarness();

  for (const status of DELETION_LIFECYCLE_STATUSES) {
    const uid = `uid_wal_${status.toLowerCase()}`;
    db.seed(`users/${uid}`, {
      uid,
      role: 'PROVIDER',
      accountStatus: status,
      emailVerified: true,
      kycStatus: 'APPROVED',
      displayName: `Wallet User ${status}`,
      createdAt: now,
      updatedAt: now,
    });
    db.seed(`wallets/${uid}`, {
      ownerId: uid,
      currency: 'EGP',
      bookBalance: 100,
      reservedBalance: 0,
      availableBalance: 100,
      updatedAt: now,
    });

    const beforeAuditCount = (await listCol(db, 'audit_logs')).length;

    const adjRes = await adminOps.adjustWallet({
      actor: founderActor,
      userId: uid,
      amountEgp: 50,
      reason: 'Manual adjustment should be blocked',
      idempotencyKey: `idem_adj_${status}`,
      nowIso: '2026-12-19T02:05:00.000Z',
    });
    assert.equal(adjRes.ok, false);
    if (!adjRes.ok) {
      assert.equal(adjRes.httpStatus, 409);
      assert.equal(adjRes.code, 'ACCOUNT_DELETION_LOCKED');
    }

    const ledRes = await adminOps.createLedgerEntry({
      actor: founderActor,
      userId: uid,
      entryType: 'TECHNICAL_REFUND',
      amountEgp: 25,
      note: 'Manual ledger entry should be blocked',
      idempotencyKey: `idem_led_${status}`,
      nowIso: '2026-12-19T02:06:00.000Z',
    });
    assert.equal(ledRes.ok, false);
    if (!ledRes.ok) {
      assert.equal(ledRes.httpStatus, 409);
      assert.equal(ledRes.code, 'ACCOUNT_DELETION_LOCKED');
    }

    assert.equal(db.readRaw(`wallets/${uid}`)?.bookBalance, 100);
    assert.equal((await listCol(db, `wallets/${uid}/ledgers`)).length, 0);
    assert.equal((await listCol(db, 'audit_logs')).length, beforeAuditCount);
  }
});

test('Workstream A3: grantPromotion rejects all deletion lifecycle states with 409 ACCOUNT_DELETION_LOCKED and zero partial writes', async () => {
  const { db, now, adminOps, founderActor } = createHarness();

  for (const status of DELETION_LIFECYCLE_STATUSES) {
    const uid = `uid_promo_${status.toLowerCase()}`;
    db.seed(`users/${uid}`, {
      uid,
      role: 'CUSTOMER',
      accountStatus: status,
      emailVerified: true,
      displayName: `Promo User ${status}`,
      createdAt: now,
      updatedAt: now,
    });

    const beforePromos = (await listCol(db, 'promotions')).length;
    const beforeAudit = (await listCol(db, 'audit_logs')).length;

    const res = await adminOps.grantPromotion({
      actor: founderActor,
      targetUserId: uid,
      audience: 'BOTH',
      quantity: 2,
      validFrom: '2026-12-19T00:00:00.000Z',
      validTo: '2026-12-30T00:00:00.000Z',
      idempotencyKey: `idem_promo_${status}`,
      nowIso: '2026-12-19T02:10:00.000Z',
    });

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.httpStatus, 409);
      assert.equal(res.code, 'ACCOUNT_DELETION_LOCKED');
    }
    assert.equal((await listCol(db, 'promotions')).length, beforePromos);
    assert.equal((await listCol(db, 'audit_logs')).length, beforeAudit);
  }
});

test('Workstream A4: submitReviewDecision blocks APPROVED, REJECTED, and CHANGES_REQUESTED on deletion lifecycle accounts with 409 ACCOUNT_DELETION_LOCKED and zero side effects', async () => {
  const { db, now, profileReview, founderActor } = createHarness();

  for (const status of DELETION_LIFECYCLE_STATUSES) {
    const uid = `uid_kyc_${status.toLowerCase()}`;
    db.seed(`users/${uid}`, {
      uid,
      role: 'PROVIDER',
      providerType: 'CRAFTSMAN',
      activityType: 'SERVICES',
      accountStatus: status,
      emailVerified: true,
      kycStatus: 'PENDING_REVIEW',
      reviewVersion: 1,
      reviewRound: 1,
      displayName: `KYC User ${status}`,
      createdAt: now,
      updatedAt: now,
    });
    db.seed(`users/${uid}/private/info`, {
      uid,
      email: `${uid}@sanayee.eg`,
      phone: '01022222222',
      nationalIdFrontUrl: `kyc/${uid}/front.jpg`,
      nationalIdBackUrl: `kyc/${uid}/back.jpg`,
    });

    const beforeReviews = (await listCol(db, 'profile_reviews')).length;
    const beforeAudits = (await listCol(db, 'audit_logs')).length;
    const beforeMsgs = (await listCol(db, 'admin_messages')).length;

    for (const decisionType of ['APPROVED', 'REJECTED', 'CHANGES_REQUESTED'] as const) {
      const res = await profileReview.submitReviewDecision({
        actor: founderActor,
        profileId: uid,
        profileType: 'PROVIDER',
        decisionType,
        reason: decisionType === 'APPROVED' ? undefined : 'Clear explanation for decision',
        expectedVersion: 1,
        nowIso: '2026-12-19T02:15:00.000Z',
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.httpStatus, 409);
        assert.equal(res.code, 'ACCOUNT_DELETION_LOCKED');
      }
    }

    assert.equal(db.readRaw(`users/${uid}`)?.kycStatus, 'PENDING_REVIEW');
    assert.equal(db.readRaw(`users/${uid}`)?.reviewVersion, 1);
    assert.equal((await listCol(db, 'profile_reviews')).length, beforeReviews);
    assert.equal((await listCol(db, 'audit_logs')).length, beforeAudits);
    assert.equal((await listCol(db, 'admin_messages')).length, beforeMsgs);
  }
});

// =============================================================================
// WORKSTREAM B — GUIDED KYC CORRECTION & RESUBMISSION LIFECYCLE
// =============================================================================

test('Workstream B1-B4: requestedFields persistence, real KycReviewTask/openTask, draft-save vs resubmit separation, and reviewRound-aware closure', async () => {
  const { db, now, profileReview, accountService, founderActor } = createHarness();

  const provUid = 'uid_prov_guided';
  db.seed(`users/${provUid}`, {
    uid: provUid,
    role: 'PROVIDER',
    providerType: 'SHOP_STORE',
    activityType: 'PRODUCTS_AND_GOODS',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    kycStatus: 'PENDING_REVIEW',
    reviewVersion: 1,
    reviewRound: 1,
    displayName: 'Guided Provider',
    regionIds: ['reg_maadi'],
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: [],
    lat: 29.96,
    lng: 31.25,
    createdAt: now,
    updatedAt: now,
  });
  db.seed(`users/${provUid}/private/info`, {
    uid: provUid,
    email: 'guided@sanayee.eg',
    phone: '01033333333',
    baseAddress: 'Maadi Street 9',
    nationalIdFrontUrl: `users/${provUid}/kyc/front_v1.jpg`,
    nationalIdBackUrl: `users/${provUid}/kyc/back_v1.jpg`,
    storefrontPhotoUrl: `users/${provUid}/storefront/storefront_v1.jpg`,
  });

  // B1 Negative: reject unsupported correction field keys
  const badFieldRes = await profileReview.submitReviewDecision({
    actor: founderActor,
    profileId: provUid,
    profileType: 'PROVIDER',
    decisionType: 'CHANGES_REQUESTED',
    reason: 'Please fix invalid field',
    requestedFields: { unsupported_field_xyz: 'bad' } as never,
    expectedVersion: 1,
    nowIso: '2026-12-19T03:00:00.000Z',
  });
  assert.equal(badFieldRes.ok, false);
  if (!badFieldRes.ok) {
    assert.equal(badFieldRes.httpStatus, 400);
    assert.equal(badFieldRes.code, 'INVALID_REQUESTED_FIELDS');
  }

  // B1 & B2 Positive: persist requestedFields + internalNote (never leaked to openTask)
  const changeReqRes = await profileReview.submitReviewDecision({
    actor: founderActor,
    profileId: provUid,
    profileType: 'PROVIDER',
    decisionType: 'CHANGES_REQUESTED',
    reason: 'Please upload clearer ID front and storefront photo',
    internalNote: 'CONFIDENTIAL_ADMIN_ONLY_NOTE_999',
    requestedFields: {
      national_id_front_url: 'Photo is blurry',
      storefront_photo_url: 'Storefront sign is cut off',
    },
    expectedVersion: 1,
    nowIso: '2026-12-19T03:01:00.000Z',
  });
  assert.equal(changeReqRes.ok, true);
  if (!changeReqRes.ok) return;
  assert.deepEqual(changeReqRes.data.reviewRecord.requestedFields, {
    national_id_front_url: 'Photo is blurry',
    storefront_photo_url: 'Storefront sign is cut off',
  });

  const details1 = await profileReview.getProfileDetails({
    actor: founderActor,
    profileId: provUid,
  });
  assert.equal(details1.ok, true);
  if (!details1.ok) return;
  assert.equal(details1.data.tasks.length, 1);
  assert.equal(details1.data.tasks[0].status, 'OPEN');
  assert.equal(details1.data.profile.openTask?.status, 'OPEN');
  assert.deepEqual(details1.data.profile.openTask?.requestedFields, {
    national_id_front_url: 'Photo is blurry',
    storefront_photo_url: 'Storefront sign is cut off',
  });
  assert.equal(
    details1.data.profile.openTask?.adminNote,
    'Please upload clearer ID front and storefront photo'
  );
  assert.ok(
    !JSON.stringify(details1.data.profile.openTask).includes('CONFIDENTIAL_ADMIN_ONLY_NOTE_999')
  );

  // B3: Draft save (resubmitForReview !== true) with updated KYC doc MUST NOT increment reviewRound or emit PROVIDER_KYC_RESUBMITTED or close openTask
  const provActor = {
    uid: provUid,
    email: 'guided@sanayee.eg',
    displayName: 'Guided Provider',
    emailVerified: true,
  };
  const beforeAudits = (await listCol(db, 'audit_logs')).length;
  const draftRes = await accountService.updateProviderOperationalProfile({
    actor: provActor,
    nationalIdFrontUrl: `users/${provUid}/kyc/front_v2.jpg`,
    storefrontPhotoUrl: `users/${provUid}/storefront/storefront_v2.jpg`,
    resubmitForReview: false,
    nowIso: '2026-12-19T03:05:00.000Z',
  });
  assert.equal(draftRes.ok, true);
  assert.equal(db.readRaw(`users/${provUid}`)?.reviewRound, 1);
  assert.equal(
    db.readRaw(`users/${provUid}/private/info`)?.nationalIdFrontUrl,
    `users/${provUid}/kyc/front_v2.jpg`
  );
  assert.equal(
    db.readRaw(`users/${provUid}/private/info`)?.storefrontPhotoUrl,
    `users/${provUid}/storefront/storefront_v2.jpg`
  );
  assert.equal((await listCol(db, 'audit_logs')).length, beforeAudits);

  // B4: After draft save, getAccountState MUST keep the correction task OPEN
  const stateAfterDraft = await accountService.getAccountState({
    actor: provActor,
    nowIso: '2026-12-19T03:06:00.000Z',
  });
  assert.equal(stateAfterDraft.ok, true);
  if (!stateAfterDraft.ok) return;
  assert.equal(stateAfterDraft.data.kycTasks.length, 1);
  assert.equal(stateAfterDraft.data.kycTasks[0].status, 'OPEN');

  // B3 + B4: Explicit resubmit (resubmitForReview: true) advances reviewRound, logs once, and resolves prior task
  const resubmitRes = await accountService.updateProviderOperationalProfile({
    actor: provActor,
    storefrontPhotoUrl: `users/${provUid}/storefront/storefront_v2.jpg`,
    resubmitForReview: true,
    nowIso: '2026-12-19T03:10:00.000Z',
  });
  assert.equal(resubmitRes.ok, true);
  assert.equal(db.readRaw(`users/${provUid}`)?.reviewRound, 2);
  const resubAudits = (await listCol(db, 'audit_logs')).filter(
    (a) => a.data.action === 'PROVIDER_KYC_RESUBMITTED'
  );
  assert.equal(resubAudits.length, 1);

  const stateAfterResubmit = await accountService.getAccountState({
    actor: provActor,
    nowIso: '2026-12-19T03:11:00.000Z',
  });
  assert.equal(stateAfterResubmit.ok, true);
  if (!stateAfterResubmit.ok) return;
  assert.equal(stateAfterResubmit.data.kycTasks.length, 1);
  assert.equal(stateAfterResubmit.data.kycTasks[0].status, 'RESOLVED');

  const detailsAfterResubmit = await profileReview.getProfileDetails({
    actor: founderActor,
    profileId: provUid,
  });
  assert.equal(detailsAfterResubmit.ok, true);
  if (!detailsAfterResubmit.ok) return;
  assert.equal(detailsAfterResubmit.data.profile.openTask, null);
  assert.equal(detailsAfterResubmit.data.tasks[0].status, 'RESOLVED');

  // Approved guard preservation: APPROVED provider still blocked from changing KYC docs without resubmitForReview: true
  const approveRes = await profileReview.submitReviewDecision({
    actor: founderActor,
    profileId: provUid,
    profileType: 'PROVIDER',
    decisionType: 'APPROVED',
    nowIso: '2026-12-19T03:15:00.000Z',
  });
  assert.equal(approveRes.ok, true);
  const approvedSilentChange = await accountService.updateProviderOperationalProfile({
    actor: provActor,
    nationalIdFrontUrl: `users/${provUid}/kyc/front_v3.jpg`,
    resubmitForReview: false,
    nowIso: '2026-12-19T03:16:00.000Z',
  });
  assert.equal(approvedSilentChange.ok, false);
  if (!approvedSilentChange.ok) {
    assert.equal(approvedSilentChange.httpStatus, 403);
    assert.equal(approvedSilentChange.code, 'KYC_DOCUMENT_CHANGE_REQUIRES_RESUBMIT');
  }
});

test('Workstream B1 legacy compatibility: profile_reviews docs without requestedFields deserialize cleanly', async () => {
  const { db, now, profileReview, founderActor } = createHarness();
  const uid = 'uid_legacy_rev';
  db.seed(`users/${uid}`, {
    uid,
    role: 'PROVIDER',
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    kycStatus: 'PENDING_REVIEW',
    reviewVersion: 2,
    reviewRound: 1,
    displayName: 'Legacy Provider',
    createdAt: now,
    updatedAt: now,
  });
  db.seed(`profile_reviews/prev_legacy_1`, {
    id: 'prev_legacy_1',
    profileId: uid,
    profileOwnerId: uid,
    profileType: 'PROVIDER',
    reviewerId: 'uid_founder',
    reviewerRole: 'SUPER_ADMIN',
    previousStatus: 'PENDING_REVIEW',
    newStatus: 'PENDING_REVIEW',
    decisionType: 'CHANGES_REQUESTED',
    reason: 'Legacy change request without requestedFields',
    reviewRound: 1,
    previousVersion: 1,
    newVersion: 2,
    createdAt: now,
  });

  const details = await profileReview.getProfileDetails({
    actor: founderActor,
    profileId: uid,
  });
  assert.equal(details.ok, true);
  if (!details.ok) return;
  assert.equal(details.data.decisions.length, 1);
  assert.equal(details.data.decisions[0].requestedFields, undefined);
  assert.equal(details.data.profile.openTask?.status, 'OPEN');
  assert.deepEqual(details.data.profile.openTask?.requestedFields, {});
});

test('Workstream B5: providerHandleCorrection validates and persists storefrontPhotoUrl on SAVE and RESUBMIT', () => {
  const baseState = createInitialMarketplaceState();
  const targetProv = baseState.providers[0];
  const stateWithTask = {
    ...baseState,
    providers: baseState.providers.map((p) =>
      p.id === targetProv.id
        ? { ...p, storefrontPhotoUrl: '', kycStatus: 'PENDING_REVIEW' as const }
        : p
    ),
    kycTasks: [
      {
        id: 'task_storefront_1',
        providerId: targetProv.id,
        reviewRound: targetProv.reviewRound,
        status: 'OPEN' as const,
        adminNote: 'Upload storefront photo',
        requestedFields: { storefront_photo_url: 'Clear storefront photo needed' },
        createdAt: '2026-12-19T00:00:00.000Z',
        resolvedAt: null,
      },
    ],
  };

  // RESUBMIT with empty storefrontPhotoUrl must fail completeness check
  const incompleteRes = providerHandleCorrection(stateWithTask, {
    providerId: targetProv.id,
    mode: 'RESUBMIT',
    updates: { storefrontPhotoUrl: '' },
  });
  assert.equal(incompleteRes.ok, false);
  if (!incompleteRes.ok) {
    assert.equal(incompleteRes.code, 'CORRECTION_INCOMPLETE');
  }

  // SAVE persists storefrontPhotoUrl without incrementing reviewRound
  const saveRes = providerHandleCorrection(stateWithTask, {
    providerId: targetProv.id,
    mode: 'SAVE',
    updates: { storefrontPhotoUrl: `kyc/${targetProv.id}/storefront_new.jpg` },
  });
  assert.equal(saveRes.ok, true);
  if (!saveRes.ok) return;
  const savedProv = saveRes.state.providers.find((p) => p.id === targetProv.id);
  assert.equal(savedProv?.storefrontPhotoUrl, `kyc/${targetProv.id}/storefront_new.jpg`);
  assert.equal(savedProv?.reviewRound, targetProv.reviewRound);

  // RESUBMIT succeeds and increments reviewRound
  const resubmitRes = providerHandleCorrection(saveRes.state, {
    providerId: targetProv.id,
    mode: 'RESUBMIT',
    updates: { storefrontPhotoUrl: `kyc/${targetProv.id}/storefront_new.jpg` },
  });
  assert.equal(resubmitRes.ok, true);
  if (!resubmitRes.ok) return;
  const resubProv = resubmitRes.state.providers.find((p) => p.id === targetProv.id);
  assert.equal(resubProv?.reviewRound, targetProv.reviewRound + 1);
  assert.equal(resubProv?.storefrontPhotoUrl, `kyc/${targetProv.id}/storefront_new.jpg`);
});

// =============================================================================
// WORKSTREAM C — ACTIVE COMPLAINTS AS ACCOUNT DELETION BLOCKERS
// =============================================================================

test('Workstream C: evaluateHardBlockers blocks deletion with OPEN_DISPUTE for OPEN complaints and allows REPLIED/CLOSED complaints', async () => {
  const { db, now, deletionService } = createHarness();
  const uid = 'uid_complaint_user';

  db.seed(`users/${uid}`, {
    uid,
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    displayName: 'Complaint User',
    createdAt: now,
    updatedAt: now,
  });
  db.seed(`users/${uid}/private/info`, {
    uid,
    email: 'complaint@sanayee.eg',
    phone: '01044444444',
  });
  db.seed(`wallets/${uid}`, {
    ownerId: uid,
    currency: 'EGP',
    bookBalance: 0,
    reservedBalance: 0,
    availableBalance: 0,
    updatedAt: now,
  });

  // Resolved complaints (REPLIED & CLOSED) must NOT block
  db.seed('complaints/cmp_replied_1', {
    id: 'cmp_replied_1',
    uid,
    status: 'REPLIED',
    subject: 'Resolved issue',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('complaints/cmp_closed_1', {
    id: 'cmp_closed_1',
    uid,
    status: 'CLOSED',
    subject: 'Closed issue',
    createdAt: now,
    updatedAt: now,
  });

  const blockersResolved = await deletionService.evaluateHardBlockers({
    uid,
    nowIso: '2026-12-19T04:00:00.000Z',
  });
  assert.equal(
    blockersResolved.some((b) => b.code === 'OPEN_DISPUTE'),
    false,
    'Resolved complaints must not block deletion'
  );

  // Add an OPEN complaint -> MUST trigger OPEN_DISPUTE blocker (single-field uid query validated by IndexValidatingFirestoreEngine)
  db.seed('complaints/cmp_open_1', {
    id: 'cmp_open_1',
    uid,
    status: 'OPEN',
    subject: 'Unresolved service complaint',
    createdAt: now,
    updatedAt: now,
  });

  const blockersOpen = await deletionService.evaluateHardBlockers({
    uid,
    nowIso: '2026-12-19T04:01:00.000Z',
  });
  assert.equal(
    blockersOpen.some((b) => b.code === 'OPEN_DISPUTE'),
    true,
    'OPEN complaint must trigger OPEN_DISPUTE blocker'
  );
});

// =============================================================================
// WORKSTREAM D — SIX-STATE ACCOUNTSTATUS & FAIL-CLOSED ADMIN ROLE PARSING
// =============================================================================

test('Workstream D1-D4: 6-state AccountStatus preservation, fail-closed malformed admin docs, deletion-lifecycle role-assignment block, and statusColorClass', async () => {
  const { db, now, profileReview, founderActor } = createHarness();

  // Seed all 4 deletion-lifecycle accounts
  for (const status of DELETION_LIFECYCLE_STATUSES) {
    const uid = `uid_d_${status.toLowerCase()}`;
    db.seed(`users/${uid}`, {
      uid,
      role: 'CUSTOMER',
      accountStatus: status,
      emailVerified: true,
      profileReviewStatus: 'PENDING_REVIEW',
      displayName: `Status ${status}`,
      createdAt: now,
      updatedAt: now,
    });
    db.seed(`users/${uid}/private/info`, {
      uid,
      email: `${uid}@sanayee.eg`,
      phone: '01055555555',
    });

    // D1: getProfileDetails preserves exact status
    const det = await profileReview.getProfileDetails({ actor: founderActor, profileId: uid });
    assert.equal(det.ok, true);
    if (det.ok) assert.equal(det.data.profile.accountStatus, status);

    // D1: searchAssignableAccounts preserves exact status
    const srch = await profileReview.searchAssignableAccounts({
      actor: founderActor,
      query: uid,
    });
    assert.equal(srch.ok, true);
    if (srch.ok) {
      assert.equal(srch.data.accounts[0]?.accountStatus, status);
    }

    // D3: assignProfileReviewAdmin blocks all deletion lifecycle states with 409 ACCOUNT_DELETION_LOCKED
    const assignRes = await profileReview.assignProfileReviewAdmin({
      actor: founderActor,
      targetIdentifier: uid,
      nowIso: '2026-12-19T05:00:00.000Z',
    });
    assert.equal(assignRes.ok, false);
    if (!assignRes.ok) {
      assert.equal(assignRes.httpStatus, 409);
      assert.equal(assignRes.code, 'ACCOUNT_DELETION_LOCKED');
    }

    // D4: statusColorClass returns explicit non-empty class
    assert.ok(statusColorClass(status).startsWith('text-'));
  }

  // D2: Malformed /admins docs fail closed (missing status, unknown status, invalid adminRole)
  db.seed('users/uid_malformed_1', {
    uid: 'uid_malformed_1',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    displayName: 'Malformed Missing Status',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('admins/uid_malformed_1', {
    uid: 'uid_malformed_1',
    email: 'malformed1@sanayee.eg',
    adminRole: 'ADMIN',
    // status intentionally omitted!
  });

  db.seed('users/uid_malformed_2', {
    uid: 'uid_malformed_2',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    displayName: 'Malformed Bad Role',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('admins/uid_malformed_2', {
    uid: 'uid_malformed_2',
    email: 'malformed2@sanayee.eg',
    adminRole: 'UNKNOWN_SUPER_ROLE',
    status: 'ACTIVE',
  });

  const rolesRes = await profileReview.listRoleAssignments(founderActor);
  assert.equal(rolesRes.ok, true);
  if (rolesRes.ok) {
    const activeIds = rolesRes.data.activeAssignments.map((a) => a.userId);
    assert.equal(activeIds.includes('uid_malformed_1'), false);
    assert.equal(activeIds.includes('uid_malformed_2'), false);
    const mal2 = rolesRes.data.allAssignments.find((a) => a.userId === 'uid_malformed_2');
    assert.equal(mal2?.status, 'REVOKED');
    assert.notEqual(mal2?.adminRole, 'ADMIN');
  }

  const searchMal1 = await profileReview.searchAssignableAccounts({
    actor: founderActor,
    query: 'uid_malformed_1',
  });
  assert.equal(searchMal1.ok, true);
  if (searchMal1.ok) {
    assert.equal(searchMal1.data.accounts[0]?.currentAdminRole, 'NONE');
  }

  const searchMal2 = await profileReview.searchAssignableAccounts({
    actor: founderActor,
    query: 'uid_malformed_2',
  });
  assert.equal(searchMal2.ok, true);
  if (searchMal2.ok) {
    assert.equal(searchMal2.data.accounts[0]?.currentAdminRole, 'NONE');
  }

  // D3 Domain helper: assignProfileReviewAdminRole rejects deletion-lifecycle accounts
  const domainState = createInitialMarketplaceState();
  const targetCust = domainState.customers[0];
  const stateWithDeletingCust = {
    ...domainState,
    customers: domainState.customers.map((c) =>
      c.id === targetCust.id ? { ...c, accountStatus: 'PENDING_DELETION' as const } : c
    ),
  };
  const domainAssignRes = assignProfileReviewAdminRole(stateWithDeletingCust, {
    actor: {
      uid: 'admin_founder',
      email: 'coolmou245@gmail.com',
      displayName: 'Founder',
      emailVerified: true,
    },
    targetIdentifier: targetCust.email,
  });
  assert.equal(domainAssignRes.ok, false);
  if (!domainAssignRes.ok) {
    assert.equal(domainAssignRes.code, 'ACCOUNT_DELETION_LOCKED');
  }
});

// =============================================================================
// WORKSTREAM E — END-TO-END maxOpenWindowMinutes CONTRACT
// =============================================================================

test('Workstream E: maxOpenWindowMinutes validation, cross-field enforcement, partial updates, overview & public config readback', async () => {
  const { db, adminOps, profileReview, accountService, founderActor } = createHarness();

  const service = new ProfileReviewAdminService({
    persistence: profileReview,
    adminOps,
  });
  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminRouter(service, {
      resolveActor: async () => founderActor,
    })
  );

  await withServer(app, async (baseUrl) => {
    // 1. Valid update: set jobOpenWindowMinutes=30 and maxOpenWindowMinutes=180
    const res1 = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobOpenWindowMinutes: 30,
        maxOpenWindowMinutes: 180,
      }),
    });
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as {
      ok: boolean;
      settings: { jobOpenWindowMinutes: number; maxOpenWindowMinutes: number };
    };
    assert.equal(body1.ok, true);
    assert.equal(body1.settings.jobOpenWindowMinutes, 30);
    assert.equal(body1.settings.maxOpenWindowMinutes, 180);

    // 2. Partial update (only minTopUpEgp) MUST preserve maxOpenWindowMinutes=180
    const resPartial = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ minTopUpEgp: 10 }),
    });
    assert.equal(resPartial.status, 200);
    const bodyPartial = (await resPartial.json()) as {
      ok: boolean;
      settings: { maxOpenWindowMinutes: number; minTopUpEgp: number };
    };
    assert.equal(bodyPartial.settings.maxOpenWindowMinutes, 180);
    assert.equal(bodyPartial.settings.minTopUpEgp, 10);

    // 3. Cross-field violation on merged settings: jobOpenWindowMinutes=240 > persisted maxOpenWindowMinutes=180 -> 400 (NO silent clamp!)
    const resCross1 = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobOpenWindowMinutes: 240 }),
    });
    assert.equal(resCross1.status, 400);
    const bodyCross1 = (await resCross1.json()) as { ok: boolean; code: string };
    assert.equal(bodyCross1.ok, false);
    assert.equal(bodyCross1.code, 'INVALID_PLATFORM_SETTING');

    // 4. Cross-field violation lowering maxOpenWindowMinutes below persisted jobOpenWindowMinutes=30 -> 400
    const resCross2 = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxOpenWindowMinutes: 20 }),
    });
    assert.equal(resCross2.status, 400);
    const bodyCross2 = (await resCross2.json()) as { ok: boolean; code: string };
    assert.equal(bodyCross2.code, 'INVALID_PLATFORM_SETTING');

    // 5. Strict out-of-range & non-numeric rejection (null, string, <5, >1440)
    for (const invalidVal of [4, 1441, null, '', '120']) {
      const resInv = await fetch(`${baseUrl}/api/admin/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxOpenWindowMinutes: invalidVal }),
      });
      assert.equal(
        resInv.status,
        400,
        `Expected 400 for maxOpenWindowMinutes=${String(invalidVal)}`
      );
      const bodyInv = (await resInv.json()) as { ok: boolean; code: string };
      assert.equal(bodyInv.code, 'INVALID_PLATFORM_SETTING');
    }

    // 6. Overview returns persisted maxOpenWindowMinutes=180
    const resOverview = await fetch(`${baseUrl}/api/admin/overview`);
    assert.equal(resOverview.status, 200);
    const overviewBody = (await resOverview.json()) as {
      ok: boolean;
      settings: { maxOpenWindowMinutes: number; jobOpenWindowMinutes: number };
    };
    assert.equal(overviewBody.settings.maxOpenWindowMinutes, 180);
    assert.equal(overviewBody.settings.jobOpenWindowMinutes, 30);

    // 7. Public marketplace config returns persisted maxOpenWindowMinutes=180
    const pubConfig = await accountService.getPublicMarketplaceConfig();
    assert.equal(pubConfig.settings.maxOpenWindowMinutes, 180);
    assert.equal(pubConfig.settings.jobOpenWindowMinutes, 30);

    // 8. Persisted doc still intact in Firestore
    assert.equal(db.readRaw('platform_settings/global')?.maxOpenWindowMinutes, 180);
  });
});

// =============================================================================
// HARD RED LINE — firestore.indexes.json UNTOUCHED
// =============================================================================

test('Red-Line Verification: firestore.indexes.json remains strictly untouched', () => {
  const indexPath = path.resolve(process.cwd(), 'firestore.indexes.json');
  const raw = fs.readFileSync(indexPath);
  const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
  assert.equal(
    sha256,
    '3505ae686be4d4a8c014f77d8bed93423ad7590d8f11a99b94205ff49023a3ac',
    'firestore.indexes.json MUST NEVER be modified'
  );
});
