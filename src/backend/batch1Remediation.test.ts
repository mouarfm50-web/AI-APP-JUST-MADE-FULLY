import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import type express from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { createApiApp } from '../../server.ts';
import { FirestoreAccountService } from './firestoreAccountService.ts';
import { FirestoreAccountDeletionService } from './firestoreAccountDeletionService.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import { FirestoreJobService } from './firestoreJobService.ts';
import { FirestorePaymobPersistenceAdapter } from './firestorePaymobAdapter.ts';
import {
  PaymobPaymentService,
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  type PaymobRawTransactionObj,
} from './paymob.ts';
import { FOUNDER_SUPER_ADMIN_EMAIL, type AdminActorIdentity } from '../domain/profileReview.ts';
import type { ProfileReviewFirestoreClient } from './firestoreProfileReviewAdapter.ts';
import type { FirestoreClientLike } from './firestorePaymobAdapter.ts';

const NOW_ISO = '2026-12-16T12:00:00.000Z';

const FOUNDER_ACTOR: AdminActorIdentity = {
  uid: 'founder_uid',
  email: FOUNDER_SUPER_ADMIN_EMAIL,
  emailVerified: true,
};

async function withServer(
  app: express.Express,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Unexpected server address');
    }
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function seedCoreActorsAndSettings(db: IndexValidatingFirestoreEngine): void {
  const ts = new Date(NOW_ISO);
  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'founder_uid',
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
    transferCount: 0,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/founder_uid', {
    uid: 'founder_uid',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    assignedBy: 'founder_bootstrap',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/founder_uid', {
    uid: 'founder_uid',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    displayName: 'Platform Founder',
    role: 'ADMIN',
    accountStatus: 'ACTIVE',
    adminRole: 'SUPER_ADMIN',
    emailVerified: true,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('platform_settings/global', {
    jobOpenWindowMinutes: 15,
    communicationWindowHours: 48,
    minTopUpEgp: 35,
    defaultCustomerFeeEgp: 20,
    defaultProviderFeeEgp: 20,
    defaultCommercialFeeEgp: 40,
    updatedAt: ts,
    updatedBy: 'founder_uid',
  });
  db.seed('platform_settings/payment_config', {
    cardEnabled: true,
    walletEnabled: false,
    maxTopUpEgp: 25_000,
    sandboxNoticeEn: 'Sandbox Paymob active',
    sandboxNoticeAr: 'وضع الاختبار مفعل',
    updatedAt: ts,
    updatedBy: 'founder_uid',
  });
}

// =============================================================================
// 1. CRIT-01: Admin getOverview() & listShortfalls() collection/query parity
// =============================================================================

test('CRIT-01: Admin getOverview reads payment_config + reversal_shortfalls and accurately counts matches without status field', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCoreActorsAndSettings(db);
  const ts = new Date(NOW_ISO);

  db.seed('users/cust_1', {
    uid: 'cust_1',
    displayName: 'Customer One',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/prov_1', {
    uid: 'prov_1',
    displayName: 'Suspended Provider',
    role: 'PROVIDER',
    accountStatus: 'SUSPENDED',
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('jobs/job_open_1', {
    id: 'job_open_1',
    customerId: 'cust_1',
    categoryId: 'cat_plumbing',
    status: 'OPEN',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('promotions/promo_1', {
    id: 'promo_1',
    targetUserId: 'cust_1',
    targetRole: 'CUSTOMER',
    discountType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: ts,
    validTo: new Date(Date.parse(NOW_ISO) + 86_400_000),
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('reversal_shortfalls/sf_1', {
    id: 'sf_1',
    userId: 'cust_1',
    paymentId: 'pay_1',
    originalAmountEgp: 100,
    recoveredAmountEgp: 40,
    outstandingAmountEgp: 60,
    status: 'PARTIALLY_RECOVERED',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('reversal_shortfalls/sf_2', {
    id: 'sf_2',
    userId: 'cust_1',
    paymentId: 'pay_2',
    originalAmountEgp: 50,
    recoveredAmountEgp: 50,
    outstandingAmountEgp: 0,
    status: 'RECOVERED',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('category_requests/catreq_1', {
    id: 'catreq_1',
    providerId: 'prov_1',
    status: 'PENDING_REVIEW',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('reclassification_requests/reclass_1', {
    id: 'reclass_1',
    providerId: 'prov_1',
    status: 'AWAITING_PROVIDER_CONFIRMATION',
    createdAt: ts,
    updatedAt: ts,
  });
  // Match documents in Sanayee do not carry a status field
  db.seed('matches/match_1', {
    id: 'match_1',
    jobId: 'job_open_1',
    customerId: 'cust_1',
    providerId: 'prov_1',
    matchedAt: ts,
    createdAt: ts,
  });

  const admin = new FirestoreAdminOperationsAdapter({
    db: db as unknown as ProfileReviewFirestoreClient,
  });

  const overview = await admin.getOverview({ actor: FOUNDER_ACTOR, nowIso: NOW_ISO });
  assert.equal(overview.ok, true);
  if (!overview.ok) return;

  assert.equal(overview.data.paymentConfig.walletEnabled, false);
  assert.equal(overview.data.paymentConfig.maxTopUpEgp, 25_000);
  // minTopUpEgp comes from authoritative platform_settings/global
  assert.equal(overview.data.paymentConfig.minTopUpEgp, 35);
  assert.equal(overview.data.counts.accounts, 3);
  assert.equal(overview.data.counts.openJobs, 1);
  assert.equal(overview.data.counts.activePromotions, 1);
  assert.equal(overview.data.counts.openShortfalls, 1);
  assert.equal(overview.data.counts.pendingCategoryRequests, 1);
  assert.equal(overview.data.counts.pendingReclassifications, 1);
  assert.equal(overview.data.counts.completedMatches, 1);
  assert.equal(overview.data.counts.suspendedAccounts, 1);

  const shortfalls = await admin.listShortfalls({ actor: FOUNDER_ACTOR });
  assert.equal(shortfalls.ok, true);
  if (!shortfalls.ok) return;
  assert.equal(shortfalls.data.shortfalls.length, 2);
  assert.equal(shortfalls.data.shortfalls[0].paymentId, 'pay_1');
  assert.equal(shortfalls.data.shortfalls[0].outstandingAmountEgp, 60);
});

// =============================================================================
// 2. CRIT-02: Cursor pagination beyond legacy truncation limits
// =============================================================================

test('CRIT-02: Pagination removes 30/50/100/150 truncation across fee reset, admin accounts, account state, job reservations, and deletion checks', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCoreActorsAndSettings(db);
  const ts = new Date(NOW_ISO);

  db.seed('users/cust_big', {
    uid: 'cust_big',
    displayName: 'Big Account',
    email: 'cust_big@sanayee.test',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/cust_big/private/info', {
    uid: 'cust_big',
    email: 'cust_big@sanayee.test',
    phone: '+201001112233',
    updatedAt: ts,
  });
  db.seed('wallets/cust_big', {
    ownerId: 'cust_big',
    currency: 'EGP',
    bookBalance: 0,
    reservedBalance: 0,
    availableBalance: 0,
    updatedAt: ts,
  });

  // Seed 65 fee overrides (> legacy 50-doc cap)
  for (let i = 0; i < 65; i += 1) {
    const id = `fee_ov_${String(i).padStart(3, '0')}`;
    db.seed(`fee_configs/${id}`, {
      id,
      side: i % 2 === 0 ? 'CUSTOMER' : 'PROVIDER',
      scope: 'CATEGORY_OVERRIDE',
      categoryId: `cat_${i}`,
      activityType: null,
      amountEgp: 25 + (i % 10),
      updatedAt: ts,
    });
  }

  // Seed 65 ledgers + 120 open jobs + 115 active reservations (> 50 / 100 caps)
  for (let i = 0; i < 65; i += 1) {
    const id = `led_${String(i).padStart(3, '0')}`;
    db.seed(`wallets/cust_big/ledgers/${id}`, {
      id,
      ownerId: 'cust_big',
      entryType: i === 64 ? 'ACCOUNT_DELETION_FORFEIT' : 'TOP_UP',
      amount: 10,
      createdAt: new Date(Date.parse(NOW_ISO) + i * 1000),
    });
  }
  for (let i = 0; i < 120; i += 1) {
    const jobId = `job_res_${String(i).padStart(3, '0')}`;
    const resId = `res_cust_big_${jobId}`;
    db.seed(`jobs/${jobId}`, {
      id: jobId,
      customerId: 'cust_big',
      categoryId: 'cat_plumbing',
      activityType: 'SERVICES',
      regionId: 'reg_maadi',
      title: `Job ${i}`,
      description: 'Valid description for pagination verification.',
      status: 'OPEN',
      lat: 29.9602,
      lng: 31.2569,
      openWindowMinutes: 15,
      matchCount: 0,
      expiresAt: new Date(Date.parse(NOW_ISO) + 900_000).toISOString(),
      createdAt: new Date(Date.parse(NOW_ISO) + i * 1000),
      updatedAt: new Date(Date.parse(NOW_ISO) + i * 1000),
    });
    db.seed(`job_reservations/${resId}`, {
      id: resId,
      jobId,
      customerId: 'cust_big',
      status: 'ACTIVE',
      reservedAmount: 20,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  // Seed 120 matches where the 118th is open for deletion hard-blocker check (> legacy 100-doc cap)
  for (let i = 0; i < 120; i += 1) {
    const matchId = `m_${String(i).padStart(3, '0')}`;
    db.seed(`matches/${matchId}`, {
      id: matchId,
      jobId: `job_${i}`,
      customerId: 'cust_big',
      providerId: 'prov_other',
      createdAt: ts,
      communicationExpiresAt:
        i === 118 ? new Date(Date.parse(NOW_ISO) + 3_600_000) : new Date(Date.parse(NOW_ISO) - 3_600_000),
    });
  }

  const admin = new FirestoreAdminOperationsAdapter({
    db: db as unknown as ProfileReviewFirestoreClient,
  });
  const accountSvc = new FirestoreAccountService({
    db: db as unknown as ProfileReviewFirestoreClient,
  });
  const jobSvc = new FirestoreJobService({
    db: db as unknown as ProfileReviewFirestoreClient,
  });
  const deletionSvc = new FirestoreAccountDeletionService({
    db: db as unknown as ProfileReviewFirestoreClient,
  });

  // 1. listFeeConfigs returns all 65 overrides
  const feeList = await admin.listFeeConfigs({ actor: FOUNDER_ACTOR });
  assert.equal(feeList.ok, true);
  if (feeList.ok) assert.equal(feeList.data.feeConfigs.length, 65);

  // 2. resetFeeExceptions deletes ALL 65 overrides
  const resetRes = await admin.resetFeeExceptions({ actor: FOUNDER_ACTOR, nowIso: NOW_ISO });
  assert.equal(resetRes.ok, true);
  if (resetRes.ok) assert.equal(resetRes.data.resetCount, 65);
  const feeAfterReset = await admin.listFeeConfigs({ actor: FOUNDER_ACTOR });
  assert.equal(feeAfterReset.ok, true);
  if (feeAfterReset.ok) {
    const remainingOverrides = feeAfterReset.data.feeConfigs.filter(
      (f) => f.scope === 'CATEGORY_OVERRIDE' || f.scope === 'PARENT_OVERRIDE'
    );
    assert.equal(remainingOverrides.length, 0);
    assert.equal(feeAfterReset.data.feeConfigs.length, 3);
  }

  // 3. listAccounts supports cursor pagination
  const page1 = await admin.listAccounts({ actor: FOUNDER_ACTOR, limit: 1 });
  assert.equal(page1.ok, true);
  if (page1.ok) {
    assert.equal(page1.data.accounts.length, 1);
    assert.equal(page1.data.hasMore, true);
    assert.ok(page1.data.nextCursor);
    const page2 = await admin.listAccounts({
      actor: FOUNDER_ACTOR,
      limit: 1,
      cursor: page1.data.nextCursor!,
    });
    assert.equal(page2.ok, true);
    if (page2.ok) {
      assert.equal(page2.data.accounts.length, 1);
      assert.notEqual(page2.data.accounts[0].uid, page1.data.accounts[0].uid);
    }
  }

  // 4. getAccountState loads all 65 ledgers, 120 jobs, 120 matches, 120 reservations
  const stateRes = await accountSvc.getAccountState({
    actor: { uid: 'cust_big', email: 'cust_big@sanayee.test', emailVerified: true },
    nowIso: NOW_ISO,
  });
  assert.equal(stateRes.ok, true);
  if (stateRes.ok) {
    assert.equal(stateRes.data.ledgers.length, 65);
    assert.equal(stateRes.data.ledgers[0].entryType, 'ACCOUNT_DELETION_FORFEIT');
    assert.equal(stateRes.data.jobs.length, 120);
    assert.equal(stateRes.data.matches.length, 120);
    assert.equal(stateRes.data.reservations.length, 120);
  }

  // 5. loadActiveCustomerReservationIds returns all 120 IDs beyond old 100 cap
  const activeResIds = await (
    jobSvc as unknown as { loadActiveCustomerReservationIds(id: string): Promise<string[]> }
  ).loadActiveCustomerReservationIds('cust_big');
  assert.equal(activeResIds.length, 120);

  // 6. Account deletion blocker evaluation finds open match at index 118 (> 100 cap)
  const precheck = await deletionSvc.getDeletionStatus({
    actor: { uid: 'cust_big', email: 'cust_big@sanayee.test', emailVerified: true },
    nowIso: NOW_ISO,
  });
  assert.equal(precheck.ok, true);
  if (precheck.ok) {
    assert.equal(precheck.data.blockers.some((b) => b.code === 'ACTIVE_MATCH_OBLIGATION'), true);
  }
});

// =============================================================================
// 3. HIGH-01 & HIGH-03: KYC document change enforcement, suspension privacy & kycTasks
// =============================================================================

test('HIGH-01 & HIGH-03: Silent KYC doc mutation on APPROVED provider is blocked; resubmitForReview transitions to PENDING_REVIEW; suspension privacy + token revocation + kycTasks', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCoreActorsAndSettings(db);
  const ts = new Date(NOW_ISO);

  db.seed('users/prov_kyc', {
    uid: 'prov_kyc',
    displayName: 'KYC Provider',
    email: 'prov_kyc@sanayee.test',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    kycStatus: 'APPROVED',
    profileReviewStatus: 'APPROVED',
    reviewRound: 1,
    reviewVersion: 2,
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    isAvailable: true,
    lat: 29.9602,
    lng: 31.2569,
    customMatchRadiusMeters: 2500,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/prov_kyc/private/info', {
    uid: 'prov_kyc',
    email: 'prov_kyc@sanayee.test',
    phone: '+201001234567',
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: [],
    workRegionIds: ['reg_maadi'],
    nationalIdFrontUrl: 'users/prov_kyc/kyc/old_front.jpg',
    nationalIdBackUrl: 'users/prov_kyc/kyc/old_back.jpg',
    storefrontPhotoUrl: '',
    providerEnabled: true,
    updatedAt: ts,
  });
  db.seed('profile_reviews/prev_1', {
    id: 'prev_1',
    profileOwnerId: 'prov_kyc',
    decisionType: 'CHANGES_REQUESTED',
    reviewRound: 1,
    reason: 'Please upload a clearer front ID photo.',
    internalNote: 'CONFIDENTIAL_INTERNAL_ONLY_NOTE',
    requestedFields: { nationalIdFrontUrl: 'Blurry ID photo' },
    createdAt: new Date(Date.parse(NOW_ISO) - 3_600_000),
  });

  const accountSvc = new FirestoreAccountService({
    db: db as unknown as ProfileReviewFirestoreClient,
  });
  const revokedUids: string[] = [];
  const admin = new FirestoreAdminOperationsAdapter({
    db: db as unknown as ProfileReviewFirestoreClient,
    authClient: {
      async revokeRefreshTokens(uid: string) {
        revokedUids.push(uid);
        return { revoked: true };
      },
    },
  });

  // Silent KYC URL change without resubmitForReview -> 403
  const silentEdit = await accountSvc.updateProviderOperationalProfile({
    actor: { uid: 'prov_kyc', email: 'prov_kyc@sanayee.test', emailVerified: true },
    nationalIdFrontUrl: 'users/prov_kyc/kyc/new_front.jpg',
    nowIso: NOW_ISO,
  });
  assert.equal(silentEdit.ok, false);
  if (!silentEdit.ok) {
    assert.equal(silentEdit.httpStatus, 403);
    assert.equal(silentEdit.code, 'KYC_DOCUMENT_CHANGE_REQUIRES_RESUBMIT');
  }

  // Explicit resubmitForReview: true -> resets to PENDING_REVIEW, isAvailable=false, increments round/version
  const resubRes = await accountSvc.updateProviderOperationalProfile({
    actor: { uid: 'prov_kyc', email: 'prov_kyc@sanayee.test', emailVerified: true },
    nationalIdFrontUrl: 'users/prov_kyc/kyc/new_front.jpg',
    resubmitForReview: true,
    nowIso: NOW_ISO,
  });
  assert.equal(resubRes.ok, true);
  if (resubRes.ok) {
    assert.equal(resubRes.data.kycStatus, 'PENDING_REVIEW');
    assert.equal(resubRes.data.providerProfile?.isAvailable, false);
  }
  const userDocAfterResub = db.readRaw('users/prov_kyc')!;
  assert.equal(userDocAfterResub.reviewRound, 2);
  assert.equal(userDocAfterResub.reviewVersion, 3);

  // Suspend account -> strips suspensionReason from public users doc, stores visible+internal in private, revokes refresh tokens
  db.seed('users/prov_kyc', {
    ...userDocAfterResub,
    suspensionReason: 'LEGACY_PUBLIC_FIELD',
  });
  const suspendRes = await admin.updateAccountStatus({
    actor: FOUNDER_ACTOR,
    userId: 'prov_kyc',
    targetRole: 'PROVIDER',
    nextStatus: 'SUSPENDED',
    visibleReason: 'Repeated policy violation',
    internalNote: 'Fraud queue escalation #912',
    nowIso: NOW_ISO,
  });
  assert.equal(suspendRes.ok, true);
  assert.deepEqual(revokedUids, ['prov_kyc']);

  const publicAfterSuspend = db.readRaw('users/prov_kyc')!;
  assert.equal('suspensionReason' in publicAfterSuspend, false);
  assert.equal(publicAfterSuspend.isAvailable, false);
  const privateAfterSuspend = db.readRaw('users/prov_kyc/private/info')!;
  assert.equal(privateAfterSuspend.suspensionReasonVisible, 'Repeated policy violation');
  assert.equal(privateAfterSuspend.suspensionNoteInternal, 'Fraud queue escalation #912');

  // getAccountState exposes kycTasks without internalNote and suspensionReasonVisible
  const state = await accountSvc.getAccountState({
    actor: { uid: 'prov_kyc', email: 'prov_kyc@sanayee.test', emailVerified: true },
    nowIso: NOW_ISO,
  });
  assert.equal(state.ok, true);
  if (state.ok) {
    assert.equal(state.data.account.suspensionReasonVisible, 'Repeated policy violation');
    assert.equal(state.data.kycTasks.length, 1);
    // Round 1 CHANGES_REQUESTED task is superseded/RESOLVED once provider resubmits (reviewRound=2)
    assert.equal(state.data.kycTasks[0].status, 'RESOLVED');
    assert.equal(state.data.kycTasks[0].adminNote, 'Please upload a clearer front ID photo.');
    assert.equal('internalNote' in state.data.kycTasks[0], false);
  }
});

// =============================================================================
// 4. HIGH-02: Paymob Ledger preserves ACCOUNT_DELETION_FORFEIT & amountEgp fallback
// =============================================================================

test('HIGH-02: FirestorePaymobPersistenceAdapter.listWalletLedgers preserves ACCOUNT_DELETION_FORFEIT and amountEgp fallback', async () => {
  const db = new IndexValidatingFirestoreEngine();
  db.seed('wallets/u_forfeit/ledgers/led_forfeit_1', {
    id: 'led_forfeit_1',
    ownerId: 'u_forfeit',
    entryType: 'ACCOUNT_DELETION_FORFEIT',
    amountEgp: -45.5,
    note: 'Account deletion forfeit',
    createdAt: new Date(NOW_ISO),
  });

  const adapter = new FirestorePaymobPersistenceAdapter({
    db: db as unknown as FirestoreClientLike,
  });
  const ledgers = await adapter.listWalletLedgers({ userId: 'u_forfeit' });
  assert.equal(ledgers.items.length, 1);
  assert.equal(ledgers.items[0].entryType, 'ACCOUNT_DELETION_FORFEIT');
  assert.equal(ledgers.items[0].amount, -45.5);
});

// =============================================================================
// 5. HIGH-04 & MED-02: Category cycles, provider mode / service reconciliation, job address stripping & coords fallback
// =============================================================================

test('HIGH-04 & MED-02: Multi-hop parent cycle blocked; category/reclassification enforce mode & reconcile services; open jobs strip addressDetails', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCoreActorsAndSettings(db);
  const ts = new Date(NOW_ISO);

  db.seed('categories/cat_a', {
    id: 'cat_a',
    parentId: null,
    nameAr: 'فئة أ',
    nameEn: 'Category A',
    activityApplicability: 'SERVICES',
    isActive: true,
  });
  db.seed('categories/cat_b', {
    id: 'cat_b',
    parentId: 'cat_a',
    nameAr: 'فئة ب',
    nameEn: 'Category B',
    activityApplicability: 'SERVICES',
    isActive: true,
  });
  db.seed('categories/cat_c', {
    id: 'cat_c',
    parentId: 'cat_b',
    nameAr: 'فئة ج',
    nameEn: 'Category C',
    activityApplicability: 'SERVICES',
    isActive: true,
  });

  const admin = new FirestoreAdminOperationsAdapter({
    db: db as unknown as ProfileReviewFirestoreClient,
  });

  // Multi-hop cycle: cat_a -> cat_c while cat_c -> cat_b -> cat_a
  const cycleRes = await admin.updateCategoryConfig({
    actor: FOUNDER_ACTOR,
    categoryId: 'cat_a',
    parentId: 'cat_c',
    nowIso: NOW_ISO,
  });
  assert.equal(cycleRes.ok, false);
  if (!cycleRes.ok) {
    assert.equal(cycleRes.httpStatus, 400);
    assert.equal(cycleRes.code, 'CATEGORY_PARENT_CYCLE');
  }

  // Provider category request & reclassification validation + service deactivation
  db.seed('users/prov_mode', {
    uid: 'prov_mode',
    displayName: 'Mode Provider',
    email: 'prov_mode@sanayee.test',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    kycStatus: 'APPROVED',
    profileReviewStatus: 'APPROVED',
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    isAvailable: true,
    lat: 29.9602,
    lng: 31.2569,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/prov_mode/private/info', {
    uid: 'prov_mode',
    email: 'prov_mode@sanayee.test',
    phone: '+201001112233',
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: ['cat_electrical'],
    workRegionIds: ['reg_maadi'],
    providerEnabled: true,
    updatedAt: ts,
  });
  db.seed('provider_services/srv_elec_1', {
    id: 'srv_elec_1',
    providerId: 'prov_mode',
    categoryId: 'cat_electrical',
    titleAr: 'كهرباء',
    titleEn: 'Electrical',
    activityType: 'SERVICES',
    isActive: true,
    createdAt: ts,
    updatedAt: ts,
  });

  const accountSvc = new FirestoreAccountService({
    db: db as unknown as ProfileReviewFirestoreClient,
  });

  // Duplicate secondary rejected (409)
  const dupSec = await accountSvc.submitCategoryRequest({
    actor: { uid: 'prov_mode', email: 'prov_mode@sanayee.test', emailVerified: true },
    requestType: 'ADD_SECONDARY',
    targetCategoryId: 'cat_electrical',
    reason: 'Already in my secondaries',
    nowIso: NOW_ISO,
  });
  assert.equal(dupSec.ok, false);
  if (!dupSec.ok) assert.equal(dupSec.code, 'CATEGORY_ALREADY_SECONDARY');

  // Remove missing secondary rejected (400)
  const missingSec = await accountSvc.submitCategoryRequest({
    actor: { uid: 'prov_mode', email: 'prov_mode@sanayee.test', emailVerified: true },
    requestType: 'REMOVE_SECONDARY',
    targetCategoryId: 'cat_carpentry',
    reason: 'Not in secondaries',
    nowIso: NOW_ISO,
  });
  assert.equal(missingSec.ok, false);
  if (!missingSec.ok) assert.equal(missingSec.code, 'CATEGORY_NOT_IN_SECONDARIES');

  // Products-only category rejected for CRAFTSMAN/SERVICES (400)
  db.seed('categories/cat_plumbing_supplies', {
    id: 'cat_plumbing_supplies',
    parentId: null,
    nameAr: 'لوازم سباكة',
    nameEn: 'Plumbing Supplies',
    activityApplicability: 'PRODUCTS_AND_GOODS',
    isActive: true,
  });
  const mismatchCat = await accountSvc.submitCategoryRequest({
    actor: { uid: 'prov_mode', email: 'prov_mode@sanayee.test', emailVerified: true },
    requestType: 'ADD_SECONDARY',
    targetCategoryId: 'cat_plumbing_supplies',
    reason: 'Shop supplies',
    nowIso: NOW_ISO,
  });
  assert.equal(mismatchCat.ok, false);
  if (!mismatchCat.ok) assert.equal(mismatchCat.code, 'PROVIDER_MODE_CATEGORY_MISMATCH');

  // Removing cat_electrical deactivates srv_elec_1 upon admin approval
  const remSec = await accountSvc.submitCategoryRequest({
    actor: { uid: 'prov_mode', email: 'prov_mode@sanayee.test', emailVerified: true },
    requestType: 'REMOVE_SECONDARY',
    targetCategoryId: 'cat_electrical',
    reason: 'No longer offering electrical services',
    nowIso: NOW_ISO,
  });
  assert.equal(remSec.ok, true);
  if (remSec.ok) {
    const dec = await admin.decideCategoryRequest({
      actor: FOUNDER_ACTOR,
      requestId: remSec.data.request.id,
      approve: true,
      nowIso: NOW_ISO,
    });
    assert.equal(dec.ok, true);
    assert.equal(db.readRaw('provider_services/srv_elec_1')?.isActive, false);
  }

  // No-op reclassification rejected (400)
  const noopReclass = await accountSvc.submitReclassification({
    actor: { uid: 'prov_mode', email: 'prov_mode@sanayee.test', emailVerified: true },
    targetProviderType: 'CRAFTSMAN',
    targetActivityType: 'SERVICES',
    reason: 'Same mode as current',
    nowIso: NOW_ISO,
  });
  assert.equal(noopReclass.ok, false);
  if (!noopReclass.ok) assert.equal(noopReclass.code, 'NO_RECLASSIFICATION_CHANGE');

  // Reclassification requiring storefront photo cannot be approved without storefront photo
  db.seed('reclassification_requests/reclass_shop_1', {
    id: 'reclass_shop_1',
    providerId: 'prov_mode',
    initiatedBy: 'PROVIDER',
    targetProviderType: 'HYBRID',
    targetActivityType: 'BOTH',
    storefrontPhotoUrl: null,
    status: 'PENDING_REVIEW',
    reason: 'Upgrading to hybrid shop',
    createdAt: ts,
    updatedAt: ts,
  });
  const missingStorefrontDec = await admin.decideReclassification({
    actor: FOUNDER_ACTOR,
    requestId: 'reclass_shop_1',
    approve: true,
    nowIso: NOW_ISO,
  });
  assert.equal(missingStorefrontDec.ok, false);
  if (!missingStorefrontDec.ok) {
    assert.equal(missingStorefrontDec.httpStatus, 400);
    assert.equal(missingStorefrontDec.code, 'STOREFRONT_PHOTO_REQUIRED');
  }

  // Publish job without lat/lng gets reg_maadi center coords & keeps addressDetails on owner doc,
  // while listOpenJobs strips addressDetails for public browsing
  db.seed('users/cust_job', {
    uid: 'cust_job',
    displayName: 'Job Customer',
    email: 'cust_job@sanayee.test',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('wallets/cust_job', {
    ownerId: 'cust_job',
    currency: 'EGP',
    bookBalance: 200,
    reservedBalance: 0,
    availableBalance: 200,
    updatedAt: ts,
  });
  const jobSvc = new FirestoreJobService({
    db: db as unknown as ProfileReviewFirestoreClient,
  });
  const pubRes = await jobSvc.publishJob({
    actor: { uid: 'cust_job', email: 'cust_job@sanayee.test', emailVerified: true },
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Fix kitchen sink',
    description: 'Kitchen pipe leak under the sink cabinet.',
    addressDetails: 'Building 14, Apt 5, 9th Street',
    idempotencyKey: 'job-addr-idem-1',
    nowIso: NOW_ISO,
  });
  assert.equal(pubRes.ok, true, JSON.stringify(pubRes));
  if (!pubRes.ok) return;
  assert.equal(typeof pubRes.data.job.lat, 'number');
  assert.equal(typeof pubRes.data.job.lng, 'number');
  assert.equal(pubRes.data.job.addressDetails, 'Building 14, Apt 5, 9th Street');

  // Same idempotencyKey with different addressDetails triggers conflict (409)
  const conflictRes = await jobSvc.publishJob({
    actor: { uid: 'cust_job', email: 'cust_job@sanayee.test', emailVerified: true },
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Fix kitchen sink',
    description: 'Kitchen pipe leak under the sink cabinet.',
    addressDetails: 'Different Apt 99',
    idempotencyKey: 'job-addr-idem-1',
    nowIso: NOW_ISO,
  });
  assert.equal(conflictRes.ok, false);
  if (!conflictRes.ok) assert.equal(conflictRes.httpStatus, 409);

  const openJobs = await jobSvc.listOpenJobs({
    actor: { uid: 'prov_mode', email: 'prov_mode@sanayee.test', emailVerified: true },
    nowIso: NOW_ISO,
  });
  assert.equal(openJobs.ok, true);
  if (openJobs.ok) {
    const listed = openJobs.data.jobs.find((j) => j.id === pubRes.data.job.id);
    assert.ok(listed);
    assert.equal('addressDetails' in listed!, false);
  }
});

// =============================================================================
// 6. HIGH-07: Paymob multi-instance transaction read, emailVerified check & webhook config refresh
// =============================================================================

test('HIGH-07: Paymob multi-instance getTransactionAsync reads Firestore, handleWebhook resolves fresh config, and intention requires verified email', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedCoreActorsAndSettings(db);
  const ts = new Date(NOW_ISO);
  db.seed('users/cust_pay', {
    uid: 'cust_pay',
    displayName: 'Pay Customer',
    email: 'cust_pay@sanayee.test',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: false,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('wallets/cust_pay', {
    ownerId: 'cust_pay',
    currency: 'EGP',
    bookBalance: 0,
    reservedBalance: 0,
    availableBalance: 0,
    updatedAt: ts,
  });

  const adapter = new FirestorePaymobPersistenceAdapter({
    db: db as unknown as FirestoreClientLike,
  });

  // Instance A holds only stale PENDING in memory, while Firestore has PAID updated by Instance B
  const hmacSecret = 'SYNTHETIC_BATCH1_HMAC_HEX_99887766';
  const instanceA = new PaymobPaymentService({
    persistence: adapter,
    envSource: () => ({
      PAYMOB_SANDBOX_MODE: 'true',
      PAYMOB_BASE_URL: 'https://accept.paymob.com',
      PAYMOB_SECRET_KEY: 'egy_sk_test_mock_batch1',
      PAYMOB_PUBLIC_KEY: 'egy_pk_test_mock_batch1',
      PAYMOB_HMAC_SECRET: hmacSecret,
      PAYMOB_CARD_INTEGRATION_ID: '123456',
      PAYMOB_CARD_ENABLED: 'true',
      PAYMOB_WALLET_INTEGRATION_ID: '654321',
      PAYMOB_WALLET_ENABLED: 'true',
      APP_URL: 'https://sandbox.sanayee.example',
    }),
  });
  db.seed('payment_transactions/pay_cross_1', {
    id: 'pay_cross_1',
    userId: 'cust_pay',
    method: 'CARD',
    mode: 'SANDBOX',
    amountEgp: 100,
    amountCents: 10_000,
    currency: 'EGP',
    status: 'PAID',
    specialReference: 'pay_cross_1',
    idempotencyKey: 'idem_cross_1',
    paymobTransactionId: 'pm_tx_9001',
    createdAt: ts,
    updatedAt: ts,
  });

  const fetched = await instanceA.getTransactionAsync('pay_cross_1');
  assert.ok(fetched);
  assert.equal(fetched?.status, 'PAID');
  assert.equal(fetched?.paymobTransactionId, 'pm_tx_9001');

  // handleWebhook calls operational config refresh from Firestore (e.g., maxTopUpEgp: 25_000)
  const rawTx: PaymobRawTransactionObj = {
    id: 9002,
    amount_cents: 10_000,
    created_at: NOW_ISO,
    currency: 'EGP',
    error_occured: false,
    has_parent_transaction: false,
    integration_id: 123456,
    is_3d_secure: true,
    is_auth: false,
    is_capture: true,
    is_refunded: false,
    is_standalone_payment: true,
    is_voided: false,
    order: { id: 8811, merchant_order_id: 'pay_cross_2' },
    owner: 1226185,
    pending: false,
    source_data: { pan: '1234', sub_type: 'Visa', type: 'card' },
    success: true,
    data: { message: 'Approved' },
  };
  db.seed('payment_transactions/pay_cross_2', {
    id: 'pay_cross_2',
    userId: 'cust_pay',
    method: 'CARD',
    mode: 'SANDBOX',
    amountEgp: 100,
    amountCents: 10_000,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: 'pay_cross_2',
    idempotencyKey: 'idem_cross_2',
    integrationIdUsed: '123456',
    paymobOrderId: '8811',
    createdAt: ts,
    updatedAt: ts,
  });
  const hmac = computeHmacSha512Hex(buildPaymobWebhookHmacString(rawTx), hmacSecret);
  const webhookRes = await instanceA.handleWebhook({
    body: { type: 'TRANSACTION', obj: rawTx },
    receivedHmac: hmac,
  });
  assert.equal(webhookRes.ok, true, JSON.stringify(webhookRes));
  if (webhookRes.ok) {
    assert.equal(webhookRes.data.status, 'PAID');
    assert.equal(webhookRes.data.credited, true);
  }

  // POST /api/payments/paymob/intention enforces verified email (403 EMAIL_NOT_VERIFIED)
  const app = createApiApp(instanceA, {
    paymobOptions: {
      requireAuth: true,
      resolveActor: async () => ({
        ok: true,
        actor: {
          uid: 'cust_pay',
          email: 'cust_pay@sanayee.test',
          emailVerified: false,
        },
      }),
    },
  });
  await withServer(app, async (baseUrl) => {
    const resp = await fetch(`${baseUrl}/api/payments/paymob/intention`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amountEgp: 100,
        method: 'CARD',
        idempotencyKey: 'idem_unverified_1',
      }),
    });
    assert.equal(resp.status, 403);
    const body = (await resp.json()) as { code?: string };
    assert.equal(body.code, 'EMAIL_NOT_VERIFIED');
  });
});

// =============================================================================
// 7. HIGH-08, MED-02, MED-03: Static deployment, IAM, firestore.rules & KYC inline disposition
// =============================================================================

test('HIGH-08, MED-02, MED-03: Manifests, IAM docs, firestore.rules job/suspension tightening, and kycMediaService inline + magic-byte checks', () => {
  const root = process.cwd();
  const schedulerYaml = fs.readFileSync(
    path.resolve(root, 'deploy/cloudscheduler-maintenance.yaml'),
    'utf8'
  );
  const cloudrunYaml = fs.readFileSync(path.resolve(root, 'deploy/cloudrun-app.yaml'), 'utf8');
  const activationDoc = fs.readFileSync(
    path.resolve(root, 'docs/FULL_SERVER_AND_PAYMOB_ACTIVATION.md'),
    'utf8'
  );
  const rulesText = fs.readFileSync(path.resolve(root, 'firestore.rules'), 'utf8');
  const kycServiceText = fs.readFileSync(
    path.resolve(root, 'src/backend/kycMediaService.ts'),
    'utf8'
  );

  assert.ok(schedulerYaml.includes('"batchLimit":50'));
  assert.ok(cloudrunYaml.includes('MAINTENANCE_OIDC_AUDIENCE'));
  assert.ok(cloudrunYaml.includes('MAINTENANCE_OIDC_SERVICE_ACCOUNT_EMAIL'));

  assert.equal(activationDoc.includes('roles/firebaseauth.viewer'), false);
  assert.ok(activationDoc.includes('roles/firebaseauth.admin'));
  assert.ok(activationDoc.includes('roles/storage.objectAdmin'));
  assert.ok(activationDoc.includes('roles/iam.serviceAccountTokenCreator'));

  const privateStart = rulesText.indexOf('match /private/{docId}');
  const shardsStart = rulesText.indexOf('match /counter_shards/{shardId}');
  assert.ok(privateStart > 0 && shardsStart > privateStart);
  const privateBlock = rulesText.slice(privateStart, shardsStart);
  assert.ok(privateBlock.includes('allow create, update, delete: if false;'));
  assert.ok(rulesText.includes('match /jobs/{jobId}'));
  assert.equal(rulesText.includes('isOpenJobUnexpired(resource.data) && isActiveApprovedProvider()'), false);

  assert.ok(kycServiceText.includes('hasSupportedImageMagicBytes'));
  assert.ok(kycServiceText.includes("responseDisposition: 'inline'"));
  assert.ok(kycServiceText.includes('UNSUPPORTED_MEDIA_TYPE'));
});
