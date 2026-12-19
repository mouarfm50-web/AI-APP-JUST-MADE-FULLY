/**
 * SANAYEE — SURGICAL IMPLEMENTATION BATCH 2
 * Focused Regression Suite covering Workstreams A, B, C, D, and E:
 *  - Workstream A (AUD-R2-01): Cloud match promo coverage & net fee hydration
 *  - Workstream B (HIGH-03): Provider sharded counters & rating aggregation (match, review, hide/unhide, snapshot hydration)
 *  - Workstream C (MEDIUM-01): Match chat 50-message truncation fix (latest 50 in ascending order across all 3 paths)
 *  - Workstream D (HIGH-04, MEDIUM-03, LOW-01): Walking Delivery region bypass, draft GPS preservation & effective coords, circular category guard
 *  - Workstream E (MEDIUM-04, MEDIUM-06): Honest cloud publish expiry feedback & unified Paymob webhook contract
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Express } from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { FirestoreJobService } from './firestoreJobService.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import { FirestoreAccountService } from './firestoreAccountService.ts';
import {
  PaymobPaymentService,
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  type PaymobRawTransactionObj,
} from './paymob.ts';
import { createPaymobRouter, createWebhookOnlyApp } from '../../server.ts';
import { createInitialMarketplaceState } from '../domain/seed.ts';
import {
  acceptJobMatch,
  adminUpdateCategoryConfig,
  createAndOptionallyPublishJob,
} from '../domain/engine.ts';
import { encodeGeohash } from '../domain/geohash.ts';
import { WALKING_DELIVERY_CATEGORY_ID } from '../domain/walkingDelivery.ts';
import {
  buildProviderProfileFromCloud,
  mergeCloudAccountStateIntoMarketplace,
} from '../lib/cloudStateSync.ts';
import { getCloudPublishFeedback } from '../lib/jobsClient.ts';
import { DEFAULT_PROVIDER_SHARD_COUNT, pickShardId } from '../lib/shardedCounters.ts';
import type { ClientCloudAccountState } from '../lib/accountClient.ts';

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

function createBackendHarness() {
  const db = new IndexValidatingFirestoreEngine();
  const nowIso = '2026-12-19T10:00:00.000Z';
  const now = new Date(nowIso);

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

  db.seed('users/cust_1', {
    uid: 'cust_1',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    profileReviewStatus: 'APPROVED',
    displayName: 'Ahmed Customer',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('users/cust_1/private/info', {
    uid: 'cust_1',
    email: 'cust1@sanayee.eg',
    phone: '01011111111',
    regionId: 'reg_maadi',
    customerEnabled: true,
    providerEnabled: false,
  });
  db.seed('wallets/cust_1', {
    ownerId: 'cust_1',
    currency: 'EGP',
    bookBalance: 500,
    reservedBalance: 0,
    availableBalance: 500,
    updatedAt: now,
  });

  db.seed('users/prov_1', {
    uid: 'prov_1',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    emailVerified: true,
    profileReviewStatus: 'APPROVED',
    kycStatus: 'APPROVED',
    isAvailable: true,
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: [],
    workRegionIds: ['reg_maadi'],
    lat: 29.9602,
    lng: 31.2569,
    customMatchRadiusMeters: 2500,
    displayName: 'Hassan Plumber',
    createdAt: now,
    updatedAt: now,
  });
  db.seed('users/prov_1/private/info', {
    uid: 'prov_1',
    email: 'prov1@sanayee.eg',
    phone: '01022222222',
    regionId: 'reg_maadi',
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: [],
    workRegionIds: ['reg_maadi'],
    baseAddress: 'Maadi, Cairo',
    customerEnabled: true,
    providerEnabled: true,
  });
  db.seed('wallets/prov_1', {
    ownerId: 'prov_1',
    currency: 'EGP',
    bookBalance: 500,
    reservedBalance: 0,
    availableBalance: 500,
    updatedAt: now,
  });

  const jobService = new FirestoreJobService({ db });
  const accountService = new FirestoreAccountService({ db });
  const adminAdapter = new FirestoreAdminOperationsAdapter({ db });

  return {
    db,
    nowIso,
    jobService,
    accountService,
    adminAdapter,
    founderActor: {
      uid: 'uid_founder',
      email: 'founder@sanayee.eg',
      displayName: 'Platform Founder',
      emailVerified: true,
    },
    customerActor: {
      uid: 'cust_1',
      email: 'cust1@sanayee.eg',
      displayName: 'Ahmed Customer',
      emailVerified: true,
    },
    providerActor: {
      uid: 'prov_1',
      email: 'prov1@sanayee.eg',
      displayName: 'Hassan Plumber',
      emailVerified: true,
    },
  };
}

// ============================================================================
// Workstream A — Cloud Match Promo Coverage & Net Fee Hydration (AUD-R2-01)
// ============================================================================

test('Workstream A: mergeCloudAccountStateIntoMarketplace hydrates authoritative customerCoverage/providerCoverage and customerNetFee/providerNetFee', () => {
  const base = createInitialMarketplaceState('2026-12-19T10:00:00.000Z');
  const cloudState: ClientCloudAccountState = {
    account: {
      uid: 'prov_cloud_1',
      email: 'prov@sanayee.eg',
      displayName: 'Cloud Provider',
      phone: '01099998888',
      regionId: 'reg_maadi',
      role: 'PROVIDER',
      accountStatus: 'ACTIVE',
      suspensionReasonVisible: null,
      profileReviewStatus: 'APPROVED',
      kycStatus: 'APPROVED',
      kycRejectionReason: null,
      reviewRound: 1,
      reviewVersion: 1,
      customerEnabled: true,
      providerEnabled: true,
      adminRole: null,
      createdAt: '2026-12-19T10:00:00.000Z',
      updatedAt: '2026-12-19T10:00:00.000Z',
      providerProfile: {
        id: 'prov_cloud_1',
        displayName: 'Cloud Provider',
        phone: '01099998888',
        providerType: 'CRAFTSMAN',
        activityType: 'SERVICES',
        primaryCategoryId: 'cat_plumbing',
        secondaryCategoryIds: [],
        workRegionIds: ['reg_maadi'],
        baseAddress: 'Maadi',
        lat: 29.9602,
        lng: 31.2569,
        customMatchRadiusMeters: 2500,
        isAvailable: true,
        kycStatus: 'APPROVED',
        kycRejectionReason: null,
        reviewRound: 1,
        reviewVersion: 1,
        nationalIdFrontUrl: '',
        nationalIdBackUrl: '',
        storefrontPhotoUrl: null,
        completedMatchesCount: 7,
        ratingCount: 5,
        ratingAverage: 4.8,
      },
      wallet: { bookBalance: 100, reservedBalance: 0, availableBalance: 100 },
    },
    ledgers: [],
    reservations: [],
    jobs: [],
    matches: [
      {
        // Authoritative backend fields (100% promo coverage for both sides)
        id: 'match_full_promo',
        jobId: 'match_full_promo',
        customerId: 'cust_other',
        providerId: 'prov_cloud_1',
        craftId: 'cat_plumbing',
        activityType: 'SERVICES',
        customerFee: 20,
        customerCoverage: 20,
        customerNetFee: 0,
        providerFee: 20,
        providerCoverage: 20,
        providerNetFee: 0,
        customerPhoneRevealed: '01011112222',
        providerPhoneRevealed: '01099998888',
        communicationWindowHours: 48,
        communicationExpiresAt: '2026-12-21T10:00:00.000Z',
        createdAt: '2026-12-19T10:00:00.000Z',
      },
      {
        // Legacy field fallback (no explicit netFee fields, legacy *PromoCoverage fields)
        id: 'match_legacy_promo',
        jobId: 'match_legacy_promo',
        customerId: 'cust_other',
        providerId: 'prov_cloud_1',
        craftId: 'cat_plumbing',
        activityType: 'SERVICES',
        customerFee: 30,
        customerPromoCoverage: 10,
        providerFee: 25,
        providerPromoCoverage: 25,
        customerPhoneRevealed: '01011112222',
        providerPhoneRevealed: '01099998888',
        createdAt: '2026-12-19T10:05:00.000Z',
      },
    ],
    promotions: [],
  };

  const merged = mergeCloudAccountStateIntoMarketplace(base, cloudState);

  const fullPromo = merged.matches.find((m) => m.id === 'match_full_promo');
  assert.ok(fullPromo);
  assert.equal(fullPromo.customerGrossFeeEgp, 20);
  assert.equal(fullPromo.customerPromotionCoverageEgp, 20);
  assert.equal(fullPromo.customerNetPaidEgp, 0);
  assert.equal(fullPromo.providerGrossFeeEgp, 20);
  assert.equal(fullPromo.providerPromotionCoverageEgp, 20);
  assert.equal(fullPromo.providerNetPaidEgp, 0);

  const legacyPromo = merged.matches.find((m) => m.id === 'match_legacy_promo');
  assert.ok(legacyPromo);
  assert.equal(legacyPromo.customerGrossFeeEgp, 30);
  assert.equal(legacyPromo.customerPromotionCoverageEgp, 10);
  assert.equal(legacyPromo.customerNetPaidEgp, 20);
  assert.equal(legacyPromo.providerGrossFeeEgp, 25);
  assert.equal(legacyPromo.providerPromotionCoverageEgp, 25);
  assert.equal(legacyPromo.providerNetPaidEgp, 0);

  // Also verify Workstream B hydration in the same cloud sync
  const hydratedProvider = merged.providers.find((p) => p.id === 'prov_cloud_1');
  assert.ok(hydratedProvider);
  assert.equal(hydratedProvider.completedMatchesCount, 7);
  assert.equal(hydratedProvider.ratingCount, 5);
  assert.equal(hydratedProvider.ratingAverage, 4.8);
});

// ============================================================================
// Workstream B — Provider Sharded Counters & Rating Aggregation (HIGH-03)
// ============================================================================

test('Workstream B: match acceptance, review submission, duplicate guards, hide/unhide moderation, and cloud snapshot aggregation', async () => {
  const { db, nowIso, jobService, accountService, adminAdapter, founderActor, customerActor, providerActor } =
    createBackendHarness();

  // 1. Publish & match job #1
  const pub1 = await jobService.publishJob({
    actor: customerActor,
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Fix kitchen leak',
    description: 'Leaking pipe under the kitchen sink needs urgent repair.',
    lat: 29.9605,
    lng: 31.257,
    idempotencyKey: 'b2_pub_1',
    nowIso,
  });
  assert.equal(pub1.ok, true);
  if (!pub1.ok) return;

  const acc1 = await jobService.acceptJobForMatch({
    provider: providerActor,
    jobId: pub1.data.job.id,
    nowIso: '2026-12-19T10:01:00.000Z',
  });
  assert.equal(acc1.ok, true);
  if (!acc1.ok) return;

  // Duplicate accept must fail with 409 JOB_NOT_OPEN and NOT double-increment completedMatchesCount
  const dupAcc1 = await jobService.acceptJobForMatch({
    provider: providerActor,
    jobId: pub1.data.job.id,
    nowIso: '2026-12-19T10:01:10.000Z',
  });
  assert.equal(dupAcc1.ok, false);
  if (!dupAcc1.ok) assert.equal(dupAcc1.code, 'JOB_NOT_OPEN');

  const shard1Id = pickShardId(DEFAULT_PROVIDER_SHARD_COUNT, acc1.data.matchId);
  const shard1Snap = await db.doc(`users/prov_1/counter_shards/${shard1Id}`).get();
  assert.equal(shard1Snap.exists, true);
  assert.equal(shard1Snap.data()?.completedMatchesCount, 1);

  // 2. Submit review #1 (rating = 5) + duplicate review guard
  const rev1 = await jobService.submitMatchReview({
    actor: customerActor,
    matchId: acc1.data.matchId,
    rating: 5,
    comment: 'Excellent and fast plumbing repair!',
    nowIso: '2026-12-19T10:10:00.000Z',
  });
  assert.equal(rev1.ok, true);

  const dupRev1 = await jobService.submitMatchReview({
    actor: customerActor,
    matchId: acc1.data.matchId,
    rating: 1,
    comment: 'Duplicate attempt should fail',
    nowIso: '2026-12-19T10:11:00.000Z',
  });
  assert.equal(dupRev1.ok, false);
  if (!dupRev1.ok) assert.equal(dupRev1.code, 'REVIEW_ALREADY_SUBMITTED');

  // 3. Publish & match job #2 + review #2 (rating = 4)
  const pub2 = await jobService.publishJob({
    actor: customerActor,
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Replace bathroom valve',
    description: 'Main shutoff valve in bathroom needs replacement.',
    lat: 29.9606,
    lng: 31.2571,
    idempotencyKey: 'b2_pub_2',
    nowIso: '2026-12-19T10:20:00.000Z',
  });
  assert.equal(pub2.ok, true);
  if (!pub2.ok) return;

  const acc2 = await jobService.acceptJobForMatch({
    provider: providerActor,
    jobId: pub2.data.job.id,
    nowIso: '2026-12-19T10:21:00.000Z',
  });
  assert.equal(acc2.ok, true);
  if (!acc2.ok) return;

  const rev2 = await jobService.submitMatchReview({
    actor: customerActor,
    matchId: acc2.data.matchId,
    rating: 4,
    comment: 'Good job overall.',
    nowIso: '2026-12-19T10:25:00.000Z',
  });
  assert.equal(rev2.ok, true);

  // Verify FirestoreAccountService.getAccountState aggregates across shards (2 matches, avg 4.5, count 2)
  const stateBeforeHide = await accountService.getAccountState({
    actor: providerActor,
    nowIso: '2026-12-19T10:30:00.000Z',
  });
  assert.equal(stateBeforeHide.ok, true);
  if (!stateBeforeHide.ok) return;
  assert.equal(stateBeforeHide.data.account.providerProfile?.completedMatchesCount, 2);
  assert.equal(stateBeforeHide.data.account.providerProfile?.ratingCount, 2);
  assert.equal(stateBeforeHide.data.account.providerProfile?.ratingAverage, 4.5);

  // Verify buildProviderProfileFromCloud hydrates those exact values
  const clientProv = buildProviderProfileFromCloud(stateBeforeHide.data.account);
  assert.ok(clientProv);
  assert.equal(clientProv.completedMatchesCount, 2);
  assert.equal(clientProv.ratingCount, 2);
  assert.equal(clientProv.ratingAverage, 4.5);

  // 4. Hide review #2 (rating 4) -> remaining visible rating should be 5.0 (count 1)
  const hideRes = await adminAdapter.toggleReviewVisibility({
    actor: founderActor,
    reviewId: acc2.data.matchId,
    hide: true,
    moderationNote: 'Temporarily hidden during review',
    nowIso: '2026-12-19T10:35:00.000Z',
  });
  assert.equal(hideRes.ok, true);

  // Calling hide: true again MUST be a no-op on counters (no double-decrement!)
  const hideRepeatRes = await adminAdapter.toggleReviewVisibility({
    actor: founderActor,
    reviewId: acc2.data.matchId,
    hide: true,
    moderationNote: 'Still hidden',
    nowIso: '2026-12-19T10:36:00.000Z',
  });
  assert.equal(hideRepeatRes.ok, true);

  const stateAfterHide = await accountService.getAccountState({
    actor: providerActor,
    nowIso: '2026-12-19T10:37:00.000Z',
  });
  assert.equal(stateAfterHide.ok, true);
  if (!stateAfterHide.ok) return;
  assert.equal(stateAfterHide.data.account.providerProfile?.completedMatchesCount, 2);
  assert.equal(stateAfterHide.data.account.providerProfile?.ratingCount, 1);
  assert.equal(stateAfterHide.data.account.providerProfile?.ratingAverage, 5);

  // 5. Unhide review #2 -> rating returns cleanly to 4.5 (count 2)
  const unhideRes = await adminAdapter.toggleReviewVisibility({
    actor: founderActor,
    reviewId: acc2.data.matchId,
    hide: false,
    moderationNote: 'Restored after check',
    nowIso: '2026-12-19T10:40:00.000Z',
  });
  assert.equal(unhideRes.ok, true);

  const stateAfterUnhide = await accountService.getAccountState({
    actor: providerActor,
    nowIso: '2026-12-19T10:41:00.000Z',
  });
  assert.equal(stateAfterUnhide.ok, true);
  if (!stateAfterUnhide.ok) return;
  assert.equal(stateAfterUnhide.data.account.providerProfile?.completedMatchesCount, 2);
  assert.equal(stateAfterUnhide.data.account.providerProfile?.ratingCount, 2);
  assert.equal(stateAfterUnhide.data.account.providerProfile?.ratingAverage, 4.5);
});

// ============================================================================
// Workstream C — Match Chat 50-Message Truncation Fix (MEDIUM-01)
// ============================================================================

test('Workstream C: listMatchMessages and getAccountState return the LATEST 50 messages in ascending chronological order (and firebase listener uses desc+reverse)', async () => {
  const { db, nowIso, jobService, accountService, customerActor } = createBackendHarness();
  const matchId = 'match_chat_65';
  const baseMs = Date.parse(nowIso);

  db.seed(`matches/${matchId}`, {
    id: matchId,
    jobId: matchId,
    customerId: 'cust_1',
    providerId: 'prov_1',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    customerFee: 20,
    providerFee: 20,
    customerCoverage: 0,
    providerCoverage: 0,
    customerNetFee: 20,
    providerNetFee: 20,
    communicationWindowHours: 48,
    communicationExpiresAt: new Date(baseMs + 48 * 3_600_000),
    createdAt: new Date(baseMs),
  });

  // Seed 65 sequential messages (msg_01 .. msg_65)
  for (let i = 1; i <= 65; i++) {
    const padded = String(i).padStart(2, '0');
    db.seed(`matches/${matchId}/messages/msg_${padded}`, {
      id: `msg_${padded}`,
      matchId,
      senderId: i % 2 === 1 ? 'cust_1' : 'prov_1',
      senderRole: i % 2 === 1 ? 'CUSTOMER' : 'PROVIDER',
      body: `Message #${padded}`,
      createdAt: new Date(baseMs + i * 1000),
    });
  }

  // 1. FirestoreJobService.listMatchMessages -> latest 50 (#16 .. #65) oldest -> newest
  const listRes = await jobService.listMatchMessages({
    actor: customerActor,
    matchId,
    limit: 50,
  });
  assert.equal(listRes.ok, true);
  if (!listRes.ok) return;
  assert.equal(listRes.data.messages.length, 50);
  assert.equal(listRes.data.messages[0].id, 'msg_16');
  assert.equal(listRes.data.messages[0].body, 'Message #16');
  assert.equal(listRes.data.messages[49].id, 'msg_65');
  assert.equal(listRes.data.messages[49].body, 'Message #65');
  for (let idx = 1; idx < listRes.data.messages.length; idx++) {
    assert.ok(
      Date.parse(listRes.data.messages[idx].createdAt) >=
        Date.parse(listRes.data.messages[idx - 1].createdAt)
    );
  }

  // 2. FirestoreAccountService.getAccountState -> latest 50 (#16 .. #65) oldest -> newest
  const acctRes = await accountService.getAccountState({
    actor: customerActor,
    nowIso: new Date(baseMs + 120_000).toISOString(),
  });
  assert.equal(acctRes.ok, true);
  if (!acctRes.ok) return;
  const matchMsgs = acctRes.data.chatMessages.filter((m) => m.matchId === matchId);
  assert.equal(matchMsgs.length, 50);
  assert.equal(matchMsgs[0].id, 'msg_16');
  assert.equal(matchMsgs[49].id, 'msg_65');

  // 3. Static contract check on subscribeScopedMatchMessages in src/lib/firebase.ts
  const firebaseSrc = fs.readFileSync(path.resolve('src/lib/firebase.ts'), 'utf8');
  const subStart = firebaseSrc.indexOf('export function subscribeScopedMatchMessages(');
  assert.ok(subStart > 0);
  const subSlice = firebaseSrc.slice(subStart, subStart + 1000);
  assert.ok(subSlice.includes("orderBy('createdAt', 'desc')"));
  assert.ok(subSlice.includes('limit(boundedLimit)'));
  assert.ok(subSlice.includes('.reverse()'));
  assert.ok(!subSlice.includes("orderBy('createdAt', 'asc')"));
});

// ============================================================================
// Workstream D1 — Walking Delivery Region Bypass in engine.ts (HIGH-04)
// ============================================================================

test('Workstream D1: acceptJobMatch bypasses workRegionIds membership for Walking Delivery while keeping it enforced for standard crafts', () => {
  const nowIso = '2026-12-19T10:00:00.000Z';
  const base = createInitialMarketplaceState(nowIso);

  const customer = base.customers[0];
  const baseProvider = base.providers[0];
  assert.ok(customer && baseProvider);

  // Configure provider in reg_nasr_city ONLY (NOT reg_maadi), with Walking Delivery + Plumbing,
  // and give both customer and provider ample wallet balance.
  const state = {
    ...base,
    customers: base.customers.map((c) =>
      c.id === customer.id
        ? {
            ...c,
            accountStatus: 'ACTIVE' as const,
            wallet: { bookBalance: 500, reservedBalance: 0, availableBalance: 500 },
          }
        : c
    ),
    providers: base.providers.map((p) =>
      p.id === baseProvider.id
        ? {
            ...p,
            accountStatus: 'ACTIVE' as const,
            kycStatus: 'APPROVED' as const,
            isAvailable: true,
            activityType: 'SERVICES' as const,
            primaryCategoryId: 'cat_plumbing',
            secondaryCategoryIds: [WALKING_DELIVERY_CATEGORY_ID],
            workRegionIds: ['reg_nasr_city'], // deliberately excludes reg_maadi
            baseLocation: { lat: 29.9602, lng: 31.2569 },
            baseGeohash5: encodeGeohash(29.9602, 31.2569, 5),
            baseGeohash6: encodeGeohash(29.9602, 31.2569, 6),
            customMatchRadiusMeters: 2000,
            wallet: { bookBalance: 500, reservedBalance: 0, availableBalance: 500 },
          }
        : p
    ),
  };

  // 1. Publish a Walking Delivery job in reg_maadi within 200m of provider's live GPS
  const walkPub = createAndOptionallyPublishJob(state, {
    customerId: customer.id,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    location: { lat: 29.961, lng: 31.2572 },
    addressDetails: 'Street 9, Maadi',
    title: 'Walk pharmacy pickup',
    description: 'Pick up medicine from the pharmacy two blocks away.',
    deliveryFeeEgp: 35,
    purchaseCashTier: 'UNDER_100',
    publishImmediately: true,
    nowIso,
  });
  assert.equal(walkPub.ok, true);
  if (!walkPub.ok) return;
  assert.equal(walkPub.data.job.status, 'OPEN');

  const walkAccept = acceptJobMatch(walkPub.state, {
    jobId: walkPub.data.job.id,
    providerId: baseProvider.id,
    liveLocation: { lat: 29.9605, lng: 31.257 },
    nowIso: '2026-12-19T10:01:00.000Z',
  });
  assert.equal(walkAccept.ok, true);

  // 2. Standard plumbing job in reg_maadi MUST STILL fail with PROVIDER_SCOPE_MISMATCH
  //    when provider only works in reg_nasr_city!
  // Add an eligible Maadi plumber so the job publishes as OPEN, then test our Nasr-City-only provider.
  const maadiPlumber = {
    ...state.providers[0],
    id: 'prov_maadi_helper',
    primaryCategoryId: 'cat_plumbing',
    workRegionIds: ['reg_maadi'],
  };
  const stateWithMaadiPlumber = {
    ...state,
    providers: [...state.providers, maadiPlumber],
    ledgers: [
      ...state.ledgers,
      {
        id: 'led_maadi_helper_topup',
        userId: maadiPlumber.id,
        entryType: 'TOP_UP' as const,
        amountEgp: 500,
        referenceId: 'topup_maadi_helper',
        idempotencyKey: 'idem_maadi_helper_topup',
        noteAr: 'شحن تجريبي',
        noteEn: 'Test top-up',
        createdAt: nowIso,
      },
    ],
  };
  const plumbPub = createAndOptionallyPublishJob(stateWithMaadiPlumber, {
    customerId: customer.id,
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    location: { lat: 29.9605, lng: 31.257 },
    addressDetails: 'Street 9, Maadi',
    title: 'Plumbing leak in Maadi',
    description: 'Need sink repair in Maadi',
    publishImmediately: true,
    nowIso,
  });
  assert.equal(plumbPub.ok, true);
  if (!plumbPub.ok) return;
  assert.equal(plumbPub.data.job.status, 'OPEN');

  const plumbAccept = acceptJobMatch(plumbPub.state, {
    jobId: plumbPub.data.job.id,
    providerId: baseProvider.id,
    nowIso: '2026-12-19T10:01:00.000Z',
  });
  assert.equal(plumbAccept.ok, false);
  if (!plumbAccept.ok) assert.equal(plumbAccept.code, 'PROVIDER_SCOPE_MISMATCH');
});

// ============================================================================
// Workstream D2 — Draft GPS Preservation & Effective Coordinates (MEDIUM-03)
// ============================================================================

test('Workstream D2: publishJob preserves saved draft GPS for craft & walking drafts and returns effectiveLat/Lng/geohash5/6 in jobSummary', async () => {
  const { db, nowIso, jobService, customerActor } = createBackendHarness();

  // 1. Non-walking craft draft with custom GPS far from reg_maadi center (29.9602, 31.2569)
  const customCraftLat = 30.0123;
  const customCraftLng = 31.4321;
  db.seed('jobs/draft_craft_gps', {
    id: 'draft_craft_gps',
    customerId: 'cust_1',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Saved craft draft with GPS',
    description: 'Draft saved with exact customer location.',
    status: 'DRAFT',
    lat: customCraftLat,
    lng: customCraftLng,
    geohash5: encodeGeohash(customCraftLat, customCraftLng, 5),
    geohash6: encodeGeohash(customCraftLat, customCraftLng, 6),
    createdAt: new Date(nowIso),
    updatedAt: new Date(nowIso),
  });

  const pubCraftDraft = await jobService.publishJob({
    actor: customerActor,
    draftJobId: 'draft_craft_gps',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Saved craft draft with GPS',
    description: 'Draft saved with exact customer location.',
    idempotencyKey: 'b2_draft_craft_gps',
    nowIso,
  });
  assert.equal(pubCraftDraft.ok, true);
  if (!pubCraftDraft.ok) return;
  assert.equal(pubCraftDraft.data.job.lat, customCraftLat);
  assert.equal(pubCraftDraft.data.job.lng, customCraftLng);
  assert.equal(pubCraftDraft.data.job.geohash5, encodeGeohash(customCraftLat, customCraftLng, 5));
  assert.equal(pubCraftDraft.data.job.geohash6, encodeGeohash(customCraftLat, customCraftLng, 6));

  const storedCraftSnap = await db.doc('jobs/draft_craft_gps').get();
  assert.equal(storedCraftSnap.data()?.lat, customCraftLat);
  assert.equal(storedCraftSnap.data()?.lng, customCraftLng);

  // 2. Walking Delivery draft saved with real GPS published without input.lat/lng returns effective coords in jobSummary
  const walkLat = 29.9612;
  const walkLng = 31.2588;
  db.seed('jobs/draft_walk_gps', {
    id: 'draft_walk_gps',
    customerId: 'cust_1',
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Saved walking draft',
    description: 'Pick up bread from bakery down the street.',
    status: 'DRAFT',
    deliveryFeeEgp: 30,
    purchaseCashTier: 'UNDER_100',
    lat: walkLat,
    lng: walkLng,
    geohash5: encodeGeohash(walkLat, walkLng, 5),
    geohash6: encodeGeohash(walkLat, walkLng, 6),
    createdAt: new Date(nowIso),
    updatedAt: new Date(nowIso),
  });

  const pubWalkDraft = await jobService.publishJob({
    actor: customerActor,
    draftJobId: 'draft_walk_gps',
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Saved walking draft',
    description: 'Pick up bread from bakery down the street.',
    idempotencyKey: 'b2_draft_walk_gps',
    nowIso,
  });
  assert.equal(pubWalkDraft.ok, true);
  if (!pubWalkDraft.ok) return;
  assert.equal(pubWalkDraft.data.job.lat, walkLat);
  assert.equal(pubWalkDraft.data.job.lng, walkLng);
  assert.equal(pubWalkDraft.data.job.geohash5, encodeGeohash(walkLat, walkLng, 5));
  assert.equal(pubWalkDraft.data.job.geohash6, encodeGeohash(walkLat, walkLng, 6));

  // 3. Non-walking craft draft WITHOUT saved GPS falls back cleanly to region center
  db.seed('jobs/draft_craft_nogps', {
    id: 'draft_craft_nogps',
    customerId: 'cust_1',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Craft draft without GPS',
    description: 'Should gracefully fall back to region center.',
    status: 'DRAFT',
    createdAt: new Date(nowIso),
    updatedAt: new Date(nowIso),
  });

  const pubNoGpsDraft = await jobService.publishJob({
    actor: customerActor,
    draftJobId: 'draft_craft_nogps',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Craft draft without GPS',
    description: 'Should gracefully fall back to region center.',
    idempotencyKey: 'b2_draft_craft_nogps',
    nowIso,
  });
  assert.equal(pubNoGpsDraft.ok, true);
  if (!pubNoGpsDraft.ok) return;
  assert.equal(typeof pubNoGpsDraft.data.job.lat, 'number');
  assert.equal(typeof pubNoGpsDraft.data.job.lng, 'number');
  assert.ok(pubNoGpsDraft.data.job.geohash5);
  assert.ok(pubNoGpsDraft.data.job.geohash6);
});

// ============================================================================
// Workstream D3 — Circular Category Hierarchy Guard in engine.ts (LOW-01)
// ============================================================================

test('Workstream D3: adminUpdateCategoryConfig rejects self-parent, missing parent, and indirect category cycles', () => {
  const nowIso = '2026-12-19T10:00:00.000Z';
  const base = createInitialMarketplaceState(nowIso);
  const state = {
    ...base,
    categories: [
      ...base.categories,
      {
        id: 'cat_a',
        slug: 'cat-a',
        nameAr: 'فئة أ',
        nameEn: 'Category A',
        parentId: null,
        activityApplicability: 'SERVICES' as const,
        openWindowMinutes: null,
        isActive: true,
        updatedAt: nowIso,
      },
      {
        id: 'cat_b',
        slug: 'cat-b',
        nameAr: 'فئة ب',
        nameEn: 'Category B',
        parentId: 'cat_a',
        activityApplicability: 'SERVICES' as const,
        openWindowMinutes: null,
        isActive: true,
        updatedAt: nowIso,
      },
      {
        id: 'cat_c',
        slug: 'cat-c',
        nameAr: 'فئة ج',
        nameEn: 'Category C',
        parentId: 'cat_b',
        activityApplicability: 'SERVICES' as const,
        openWindowMinutes: null,
        isActive: true,
        updatedAt: nowIso,
      },
    ],
  };

  // Direct self-cycle: A -> A
  const selfCycle = adminUpdateCategoryConfig(state, {
    categoryId: 'cat_a',
    parentId: 'cat_a',
    activityApplicability: 'SERVICES',
    openWindowMinutes: null,
    isActive: true,
    nowIso,
  });
  assert.equal(selfCycle.ok, false);
  if (!selfCycle.ok) assert.equal(selfCycle.code, 'INVALID_PARENT_ID');

  // Non-existent parent
  const missingParent = adminUpdateCategoryConfig(state, {
    categoryId: 'cat_a',
    parentId: 'cat_does_not_exist',
    activityApplicability: 'SERVICES',
    openWindowMinutes: null,
    isActive: true,
    nowIso,
  });
  assert.equal(missingParent.ok, false);
  if (!missingParent.ok) assert.equal(missingParent.code, 'PARENT_CATEGORY_NOT_FOUND');

  // Indirect 2-node cycle: A -> B (while B -> A)
  const twoNodeCycle = adminUpdateCategoryConfig(state, {
    categoryId: 'cat_a',
    parentId: 'cat_b',
    activityApplicability: 'SERVICES',
    openWindowMinutes: null,
    isActive: true,
    nowIso,
  });
  assert.equal(twoNodeCycle.ok, false);
  if (!twoNodeCycle.ok) assert.equal(twoNodeCycle.code, 'CATEGORY_PARENT_CYCLE');

  // Indirect 3-node cycle: A -> C (while C -> B -> A)
  const threeNodeCycle = adminUpdateCategoryConfig(state, {
    categoryId: 'cat_a',
    parentId: 'cat_c',
    activityApplicability: 'SERVICES',
    openWindowMinutes: null,
    isActive: true,
    nowIso,
  });
  assert.equal(threeNodeCycle.ok, false);
  if (!threeNodeCycle.ok) assert.equal(threeNodeCycle.code, 'CATEGORY_PARENT_CYCLE');

  // Valid non-circular reparenting: C -> A succeeds
  const validReparent = adminUpdateCategoryConfig(state, {
    categoryId: 'cat_c',
    parentId: 'cat_a',
    activityApplicability: 'SERVICES',
    openWindowMinutes: null,
    isActive: true,
    nowIso,
  });
  assert.equal(validReparent.ok, true);
  if (validReparent.ok) {
    const updatedC = validReparent.state.categories.find((c) => c.id === 'cat_c');
    assert.equal(updatedC?.parentId, 'cat_a');
  }
});

// ============================================================================
// Workstream E1 — Honest Cloud Publish Feedback (MEDIUM-04)
// ============================================================================

test('Workstream E1: getCloudPublishFeedback reports honest warning on EXPIRED and success on OPEN (AR & EN, direct & draft)', () => {
  const expDirectAr = getCloudPublishFeedback({ status: 'EXPIRED', isAr: true, isDraft: false });
  assert.equal(expDirectAr.kind, 'warning');
  assert.ok(expDirectAr.text.includes('فُك الحجز'));

  const expDirectEn = getCloudPublishFeedback({ status: 'EXPIRED', isAr: false, isDraft: false });
  assert.equal(expDirectEn.kind, 'warning');
  assert.ok(expDirectEn.text.toLowerCase().includes('expired'));
  assert.ok(expDirectEn.text.toLowerCase().includes('released'));

  const expDraftEn = getCloudPublishFeedback({ status: 'EXPIRED', isAr: false, isDraft: true });
  assert.equal(expDraftEn.kind, 'warning');
  assert.ok(expDraftEn.text.toLowerCase().includes('expired'));

  const openDirectEn = getCloudPublishFeedback({ status: 'OPEN', isAr: false, isDraft: false });
  assert.equal(openDirectEn.kind, 'success');
  assert.ok(openDirectEn.text.toLowerCase().includes('published'));

  const openDraftAr = getCloudPublishFeedback({ status: 'OPEN', isAr: true, isDraft: true });
  assert.equal(openDraftAr.kind, 'success');
  assert.ok(openDraftAr.text.includes('نشر المسودة'));

  // Verify App.tsx wires getCloudPublishFeedback in both onCreateJob and onPublishDraft
  const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
  assert.ok(appSrc.includes('getCloudPublishFeedback({'));
  assert.ok(appSrc.includes('status: srv.job?.status'));
});

// ============================================================================
// Workstream E2 — Unified Paymob Webhook Contract (MEDIUM-06)
// ============================================================================

test('Workstream E2: createPaymobRouter and createWebhookOnlyApp return identical reversal fields and transient Firestore 503 retry semantics', async () => {
  const hmacSecret = 'SYNTHETIC_BATCH2_HMAC_SECRET_HEX_1234567890';
  const syntheticEnv: Record<string, string> = {
    PAYMOB_SECRET_KEY: 'egy_sk_test_synthetic_batch2_0000000000000000',
    PAYMOB_PUBLIC_KEY: 'egy_pk_test_synthetic_batch2_0000000000000000',
    PAYMOB_HMAC_SECRET: hmacSecret,
    PAYMOB_INTEGRATION_ID: '6104343',
    PAYMOB_SANDBOX_MODE: 'true',
    PAYMOB_BASE_URL: 'https://accept.paymob.com',
    APP_URL: 'https://sandbox.sanayee.example',
  };

  function buildPaymobService() {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          id: 'pi_batch2_123',
          client_secret: 'egy_csk_test_batch2_secret',
          intention_order_id: 888001,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    return new PaymobPaymentService({
      envSource: () => syntheticEnv,
      fetchImpl,
    });
  }

  async function runReversalScenario(mode: 'full-router' | 'webhook-only') {
    const svc = buildPaymobService();
    const intent = await svc.createTopUpIntention({
      userId: 'cust_webhook_1',
      amountEgp: 100,
    });
    assert.equal(intent.ok, true);
    if (!intent.ok) throw new Error('Failed to create top-up intention');
    const specialRef = intent.data.transaction.specialReference;

    const app =
      mode === 'full-router'
        ? (() => {
            const a = express();
            a.use(express.json());
            a.use('/api/payments/paymob', createPaymobRouter(svc));
            return a;
          })()
        : createWebhookOnlyApp(svc, { strictPersistence: false });

    const webhookPath = '/api/payments/paymob/webhook';

    let paidBody: Record<string, unknown> = {};
    let reversedBody: Record<string, unknown> = {};
    await withServer(app, async (baseUrl) => {
      // 1. Initial PAID settlement
      const paidObj: PaymobRawTransactionObj = {
        id: 9000101,
        amount_cents: 10000,
        created_at: '2026-12-19T10:00:00.000Z',
        currency: 'EGP',
        error_occured: false,
        has_parent_transaction: false,
        integration_id: 6104343,
        is_3d_secure: true,
        is_auth: false,
        is_capture: false,
        is_refunded: false,
        is_standalone_payment: true,
        is_voided: false,
        order: { id: 888001, merchant_order_id: specialRef },
        owner: 1,
        pending: false,
        source_data: { pan: '2346', sub_type: 'MasterCard', type: 'card' },
        success: true,
        payment_key_claims: {
          extra: {
            paymentId: intent.data.transaction.id,
            userId: 'cust_webhook_1',
          },
        },
      };
      const paidHmac = computeHmacSha512Hex(buildPaymobWebhookHmacString(paidObj), hmacSecret);
      const paidRes = await fetch(`${baseUrl}${webhookPath}?hmac=${paidHmac}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'TRANSACTION', obj: paidObj }),
      });
      assert.equal(paidRes.status, 200);
      paidBody = (await paidRes.json()) as Record<string, unknown>;

      // 2. Subsequent REFUNDED/REVERSED webhook
      const revObj: PaymobRawTransactionObj = {
        ...paidObj,
        is_refunded: true,
      };
      const revHmac = computeHmacSha512Hex(buildPaymobWebhookHmacString(revObj), hmacSecret);
      const revRes = await fetch(`${baseUrl}${webhookPath}?hmac=${revHmac}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'TRANSACTION', obj: revObj }),
      });
      assert.equal(revRes.status, 200);
      reversedBody = (await revRes.json()) as Record<string, unknown>;
    });

    return { paidBody, reversedBody };
  }

  const fullResult = await runReversalScenario('full-router');
  const webhookOnlyResult = await runReversalScenario('webhook-only');

  // Exact key parity and identical reversal contract on both PAID and REVERSED responses
  assert.deepEqual(
    Object.keys(fullResult.paidBody).sort(),
    Object.keys(webhookOnlyResult.paidBody).sort()
  );
  assert.equal(fullResult.paidBody.credited, true);
  assert.equal(fullResult.paidBody.reversed, false);
  assert.equal(fullResult.paidBody.recoveredReversalEgp, 0);
  assert.equal(fullResult.paidBody.unrecoveredShortfallEgp, 0);
  assert.equal(fullResult.paidBody.reversalLedgerEntryId, null);

  assert.deepEqual(
    Object.keys(fullResult.reversedBody).sort(),
    Object.keys(webhookOnlyResult.reversedBody).sort()
  );
  assert.equal(fullResult.reversedBody.reversed, true);
  assert.equal(webhookOnlyResult.reversedBody.reversed, true);
  assert.equal(fullResult.reversedBody.recoveredReversalEgp, 100);
  assert.equal(webhookOnlyResult.reversedBody.recoveredReversalEgp, 100);
  assert.equal(fullResult.reversedBody.unrecoveredShortfallEgp, 0);
  assert.equal(webhookOnlyResult.reversedBody.unrecoveredShortfallEgp, 0);
  assert.ok(typeof fullResult.reversedBody.reversalLedgerEntryId === 'string');
  assert.ok(typeof webhookOnlyResult.reversedBody.reversalLedgerEntryId === 'string');

  // Transient Firestore error handling parity (503 SERVICE_UNAVAILABLE on both apps)
  const failingSvc = buildPaymobService();
  failingSvc.handleWebhook = async () => {
    const err = new Error('14 UNAVAILABLE: transient backend outage') as Error & { code?: number };
    err.code = 14;
    throw err;
  };

  const fullFailApp = express();
  fullFailApp.use(express.json());
  fullFailApp.use('/api/payments/paymob', createPaymobRouter(failingSvc));

  const webhookOnlyFailApp = createWebhookOnlyApp(failingSvc, { strictPersistence: false });

  let fullFailStatus = 0;
  let fullFailJson: Record<string, unknown> = {};
  await withServer(fullFailApp, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/payments/paymob/webhook?hmac=abc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'TRANSACTION', obj: {} }),
    });
    fullFailStatus = res.status;
    fullFailJson = (await res.json()) as Record<string, unknown>;
  });

  let onlyFailStatus = 0;
  let onlyFailJson: Record<string, unknown> = {};
  await withServer(webhookOnlyFailApp, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/payments/paymob/webhook?hmac=abc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'TRANSACTION', obj: {} }),
    });
    onlyFailStatus = res.status;
    onlyFailJson = (await res.json()) as Record<string, unknown>;
  });

  assert.equal(fullFailStatus, 503);
  assert.equal(onlyFailStatus, 503);
  assert.equal(fullFailJson.code, 'SERVICE_UNAVAILABLE');
  assert.equal(onlyFailJson.code, 'SERVICE_UNAVAILABLE');
  assert.deepEqual(fullFailJson, onlyFailJson);
});

// ============================================================================
// Hard Red Line Guard — firestore.indexes.json untouched
// ============================================================================

test('Hard Red Line: firestore.indexes.json SHA-256 remains unmodified', () => {
  const bytes = fs.readFileSync(path.resolve('firestore.indexes.json'));
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha, '3505ae686be4d4a8c014f77d8bed93423ad7590d8f11a99b94205ff49023a3ac');
});
