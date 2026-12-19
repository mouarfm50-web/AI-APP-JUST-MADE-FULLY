import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import {
  resolveStoredKycDocumentReference,
  validateSubmittedKycObjectPath,
} from '../domain/kycMedia.ts';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { FirestoreJobService, createJobsRouter } from './firestoreJobService.ts';
import { FirestoreAccountService, createMeRouter } from './firestoreAccountService.ts';
import {
  FirestoreFounderOwnershipService,
  resolveAuthoritativeAdminRoleFromSnapshots,
} from './firestoreFounderOwnership.ts';
import {
  FirestoreProfileReviewPersistenceAdapter,
} from './firestoreProfileReviewAdapter.ts';
import { ProfileReviewAdminService, createAdminRouter } from './profileReviewAdmin.ts';
import { FirestoreKycMediaService, type KycMediaSigner } from './kycMediaService.ts';
import { createLocalDevActorResolver } from './firebaseAdminAuth.ts';

async function withHttpServer(
  app: express.Express,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function createFakeSigner(): {
  signer: KycMediaSigner;
  signedCalls: Array<{ objectPath: string; ttlSeconds: number }>;
} {
  const signedCalls: Array<{ objectPath: string; ttlSeconds: number }> = [];
  const signer: KycMediaSigner = {
    async signReadUrl({ objectPath, ttlSeconds, nowMs }) {
      signedCalls.push({ objectPath, ttlSeconds });
      const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();
      return {
        signedUrl: `https://storage.googleapis.com/scenic-slate-d4cnq.firebasestorage.app/${objectPath}?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Expires=${ttlSeconds}&X-Goog-Signature=TESTSIG`,
        expiresAt,
      };
    },
  };
  return { signer, signedCalls };
}

// =============================================================================
// P0-01: Match Fee Bypass Closure (Client Match Creation & OPEN->MATCHED Closed)
// =============================================================================

test('P0-01.1: firestore.rules blocks direct client match creation and OPEN->MATCHED job transitions, and client helper is removed', () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const firebaseClientText = fs.readFileSync(
    path.resolve(process.cwd(), 'src/lib/firebase.ts'),
    'utf8'
  );

  // 1. matches/{matchId} strictly denies client create/update/delete while keeping messages subcollection intact
  const matchesIdx = rulesText.indexOf('match /matches/{matchId}');
  const messagesIdx = rulesText.indexOf('match /messages/{messageId}');
  assert.ok(matchesIdx > 0 && messagesIdx > matchesIdx);
  const matchesHeaderBlock = rulesText.slice(matchesIdx, messagesIdx);
  assert.match(matchesHeaderBlock, /allow create:\s*if false;/);
  assert.match(matchesHeaderBlock, /allow update:\s*if false;/);
  assert.match(matchesHeaderBlock, /allow delete:\s*if false;/);
  assert.equal(matchesHeaderBlock.includes('matchesOpenJobAtomically'), false);
  assert.equal(matchesHeaderBlock.includes('isApprovedProvider'), false);

  // 2. jobs/{jobId} strictly blocks client OPEN -> MATCHED transitions
  const jobsIdx = rulesText.indexOf('match /jobs/{jobId}');
  const jobsBlock = rulesText.slice(jobsIdx, matchesIdx);
  assert.equal(jobsBlock.includes('isApprovedProvider'), false);
  assert.equal(jobsBlock.includes("request.resource.data.status == 'MATCHED'"), false);
  assert.equal(jobsBlock.includes('existsAfter(/databases/$(database)/documents/matches/'), false);
  assert.match(jobsBlock, /resource\.data\.status == 'DRAFT'/);
  assert.match(jobsBlock, /request\.resource\.data\.status == 'DRAFT'/);

  // 3. Legacy client bypass function acceptJobAtomicallyInFirestore is completely removed
  assert.equal(firebaseClientText.includes('acceptJobAtomicallyInFirestore'), false);
  assert.equal(firebaseClientText.includes('runTransaction'), false);
});

test('P0-01.2: Backend acceptJobAtomically deducts Match Fee accurately, creates Ledger, consumes Reservation, and enforces single winner under duplicate/concurrent race', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const nowIso = new Date().toISOString();

  // Seed customer + 3 approved eligible providers + wallets + settings
  db.seed('platform_settings/global', {
    jobOpenWindowMinutes: 60,
    maxOpenWindowMinutes: 180,
    communicationWindowHours: 24,
    minTopUpEgp: 50,
    defaultCustomerFeeEgp: 25,
    defaultProviderFeeEgp: 35,
  });
  db.seed('users/cust_p01', {
    uid: 'cust_p01',
    displayName: 'Customer One',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
  });
  db.seed('users/cust_p01/private/info', {
    uid: 'cust_p01',
    phone: '01000000001',
    customerEnabled: true,
  });
  db.seed('wallets/cust_p01', {
    ownerId: 'cust_p01',
    currency: 'EGP',
    bookBalance: 100,
    reservedBalance: 0,
    availableBalance: 100,
  });

  for (const provId of ['prov_p01_a', 'prov_p01_b', 'prov_p01_c']) {
    db.seed(`users/${provId}`, {
      uid: provId,
      displayName: `Provider ${provId}`,
      role: 'PROVIDER',
      accountStatus: 'ACTIVE',
      kycStatus: 'APPROVED',
      isAvailable: true,
      activityType: 'SERVICES',
      providerType: 'CRAFTSMAN',
      lat: 29.9602,
      lng: 31.2569,
      customMatchRadiusMeters: 4000,
    });
    db.seed(`users/${provId}/private/info`, {
      uid: provId,
      phone: `0109999000${provId.slice(-1)}`,
      primaryCategoryId: 'cat_plumbing',
      secondaryCategoryIds: [],
      workRegionIds: ['reg_maadi'],
    });
    db.seed(`wallets/${provId}`, {
      ownerId: provId,
      currency: 'EGP',
      bookBalance: 100,
      reservedBalance: 0,
      availableBalance: 100,
    });
  }

  const jobService = new FirestoreJobService({ db });

  // Publish job through authoritative backend -> reserves 25 EGP from customer
  const pubRes = await jobService.publishJob({
    actor: { uid: 'cust_p01', email: 'cust@example.com', emailVerified: true },
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Fix kitchen sink leak',
    description: 'Urgent plumbing repair needed under kitchen sink',
    lat: 29.9602,
    lng: 31.2569,
    idempotencyKey: 'idem_p01_publish_1',
    nowIso,
  });
  assert.equal(pubRes.ok, true);
  if (!pubRes.ok) return;
  const jobId = pubRes.data.job.id;

  const custWalletAfterPublish = db.readRaw('wallets/cust_p01')!;
  assert.equal(custWalletAfterPublish.bookBalance, 100);
  assert.equal(custWalletAfterPublish.reservedBalance, 25);
  assert.equal(custWalletAfterPublish.availableBalance, 75);
  assert.equal(db.readRaw(`job_reservations/${jobId}`)?.status, 'ACTIVE');

  // Mount HTTP router and fire 3 concurrent accept requests + 1 duplicate accept from winner
  const app = express();
  app.use(express.json());
  app.use('/api/jobs', createJobsRouter(jobService, { resolveActor: createLocalDevActorResolver() }));

  await withHttpServer(app, async (baseUrl) => {
    const acceptCall = (provId: string) =>
      fetch(`${baseUrl}/api/jobs/${encodeURIComponent(jobId)}/accept`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-actor-uid': provId,
          'x-actor-email': `${provId}@example.com`,
          'x-actor-email-verified': 'true',
        },
        body: JSON.stringify({}),
      }).then(async (r) => ({ provId, status: r.status, body: (await r.json()) as Record<string, unknown> }));

    const results = await Promise.all([
      acceptCall('prov_p01_a'),
      acceptCall('prov_p01_b'),
      acceptCall('prov_p01_c'),
    ]);

    const winners = results.filter((r) => r.status === 200 || r.status === 201);
    const losers = results.filter((r) => r.status === 409);
    assert.equal(winners.length, 1, 'Strictly 1 concurrent provider may win');
    assert.equal(losers.length, 2, 'Remaining 2 concurrent providers must get 409 conflict');
    for (const loser of losers) {
      assert.ok(
        loser.body.code === 'ALREADY_MATCHED' || loser.body.code === 'JOB_NOT_OPEN',
        `Unexpected 409 conflict code: ${String(loser.body.code)}`
      );
    }

    const winnerId = winners[0].provId;

    // Duplicate accept by the same winner must also be rejected (no double charge!)
    const dupRes = await acceptCall(winnerId);
    assert.equal(dupRes.status, 409);
    assert.ok(
      dupRes.body.code === 'ALREADY_MATCHED' || dupRes.body.code === 'JOB_NOT_OPEN',
      `Unexpected duplicate accept conflict code: ${String(dupRes.body.code)}`
    );

    // Verify Match Fee deducted accurately in integer piastres, Reservation CONSUMED, Ledgers written
    const custWalletFinal = db.readRaw('wallets/cust_p01')!;
    assert.equal(custWalletFinal.bookBalance, 75);
    assert.equal(custWalletFinal.reservedBalance, 0);
    assert.equal(custWalletFinal.availableBalance, 75);

    const winnerWalletFinal = db.readRaw(`wallets/${winnerId}`)!;
    assert.equal(winnerWalletFinal.bookBalance, 65);
    assert.equal(winnerWalletFinal.reservedBalance, 0);
    assert.equal(winnerWalletFinal.availableBalance, 65);

    // Losing providers untouched
    for (const loser of losers) {
      const loserWallet = db.readRaw(`wallets/${loser.provId}`)!;
      assert.equal(loserWallet.bookBalance, 100);
      assert.equal(loserWallet.availableBalance, 100);
    }

    assert.equal(db.readRaw(`jobs/${jobId}`)?.status, 'MATCHED');
    assert.equal(db.readRaw(`job_reservations/${jobId}`)?.status, 'CONSUMED');
    assert.equal(db.readRaw(`matches/${jobId}`)?.providerId, winnerId);

    const custLedgers = await db.collection('wallets/cust_p01/ledgers').get();
    assert.equal(custLedgers.docs.length, 1);
    assert.equal(custLedgers.docs[0].data()?.entryType, 'MATCH_FEE');
    assert.equal(custLedgers.docs[0].data()?.amount, -25);

    const provLedgers = await db.collection(`wallets/${winnerId}/ledgers`).get();
    assert.equal(provLedgers.docs.length, 1);
    assert.equal(provLedgers.docs[0].data()?.entryType, 'MATCH_FEE');
    assert.equal(provLedgers.docs[0].data()?.amount, -35);
  });
});

// =============================================================================
// P0-03: Fail-Closed Admin Authorization & Locked Client Writes on Financial Docs
// =============================================================================

test('P0-03.1: resolveAuthoritativeAdminRoleFromSnapshots fails closed on missing status, missing adminRole, non-founder SUPER_ADMIN, and SUSPENDED accounts', async () => {
  const db = new IndexValidatingFirestoreEngine();
  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'uid_founder',
    ownerEmail: 'founder@sanayee.app',
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
  });
  db.seed('users/uid_founder', { uid: 'uid_founder', role: 'ADMIN', accountStatus: 'ACTIVE' });
  db.seed('admins/uid_founder', {
    uid: 'uid_founder',
    email: 'founder@sanayee.app',
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
  });

  db.seed('users/uid_admin', { uid: 'uid_admin', role: 'ADMIN', accountStatus: 'ACTIVE' });
  db.seed('admins/uid_admin', {
    uid: 'uid_admin',
    email: 'ops@sanayee.app',
    adminRole: 'ADMIN',
    status: 'ACTIVE',
  });

  db.seed('users/uid_fake_super', { uid: 'uid_fake_super', role: 'ADMIN', accountStatus: 'ACTIVE' });
  db.seed('admins/uid_fake_super', {
    uid: 'uid_fake_super',
    email: 'fake@sanayee.app',
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
  });

  db.seed('users/uid_missing_status', { uid: 'uid_missing_status', role: 'ADMIN', accountStatus: 'ACTIVE' });
  db.seed('admins/uid_missing_status', {
    uid: 'uid_missing_status',
    email: 'nostatus@sanayee.app',
    adminRole: 'ADMIN',
  });

  db.seed('users/uid_missing_role', { uid: 'uid_missing_role', role: 'ADMIN', accountStatus: 'ACTIVE' });
  db.seed('admins/uid_missing_role', {
    uid: 'uid_missing_role',
    email: 'norole@sanayee.app',
    status: 'ACTIVE',
  });

  db.seed('users/uid_suspended_admin', {
    uid: 'uid_suspended_admin',
    role: 'ADMIN',
    accountStatus: 'SUSPENDED',
  });
  db.seed('admins/uid_suspended_admin', {
    uid: 'uid_suspended_admin',
    email: 'susp@sanayee.app',
    adminRole: 'ADMIN',
    status: 'ACTIVE',
  });

  db.seed('users/uid_reviewer', { uid: 'uid_reviewer', role: 'CUSTOMER', accountStatus: 'ACTIVE' });
  db.seed('admins/uid_reviewer', {
    uid: 'uid_reviewer',
    email: 'rev@sanayee.app',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
  });

  const checkRole = async (uid: string, requiredPermission?: 'profile:read' | 'wallet:manage') => {
    const [ownershipSnap, actorAdminSnap, actorUserSnap] = await Promise.all([
      db.doc('platform_ownership/founder').get(),
      db.doc(`admins/${uid}`).get(),
      db.doc(`users/${uid}`).get(),
    ]);
    return resolveAuthoritativeAdminRoleFromSnapshots({
      actor: { uid, email: `${uid}@sanayee.app`, emailVerified: true },
      ownershipSnap,
      actorAdminSnap,
      actorUserSnap,
      requiredPermission,
    });
  };

  // 1. Authoritative Founder -> SUPER_ADMIN
  const founderRes = await checkRole('uid_founder', 'wallet:manage');
  assert.equal(founderRes.ok, true);
  if (founderRes.ok) {
    assert.equal(founderRes.data.role, 'SUPER_ADMIN');
    assert.equal(founderRes.data.isFounder, true);
  }

  // 2. Active ADMIN -> ADMIN
  const adminRes = await checkRole('uid_admin', 'wallet:manage');
  assert.equal(adminRes.ok, true);
  if (adminRes.ok) {
    assert.equal(adminRes.data.role, 'ADMIN');
    assert.equal(adminRes.data.isFounder, false);
  }

  // 3. Non-founder SUPER_ADMIN -> DENIED 403
  const fakeSuperRes = await checkRole('uid_fake_super');
  assert.equal(fakeSuperRes.ok, false);
  if (!fakeSuperRes.ok) {
    assert.equal(fakeSuperRes.httpStatus, 403);
    assert.equal(fakeSuperRes.code, 'FORBIDDEN_ADMIN_ACCESS');
  }

  // 4. ADMIN missing status -> DENIED 403
  const missingStatusRes = await checkRole('uid_missing_status');
  assert.equal(missingStatusRes.ok, false);
  if (!missingStatusRes.ok) {
    assert.equal(missingStatusRes.httpStatus, 403);
    assert.equal(missingStatusRes.code, 'FORBIDDEN_ADMIN_ACCESS');
  }

  // 5. ADMIN missing adminRole -> DENIED 403 (NO fallback to ADMIN!)
  const missingRoleRes = await checkRole('uid_missing_role');
  assert.equal(missingRoleRes.ok, false);
  if (!missingRoleRes.ok) {
    assert.equal(missingRoleRes.httpStatus, 403);
    assert.equal(missingRoleRes.code, 'FORBIDDEN_ADMIN_ACCESS');
  }

  // 6. SUSPENDED account -> DENIED 403 ACCOUNT_SUSPENDED
  const suspendedRes = await checkRole('uid_suspended_admin');
  assert.equal(suspendedRes.ok, false);
  if (!suspendedRes.ok) {
    assert.equal(suspendedRes.httpStatus, 403);
    assert.equal(suspendedRes.code, 'ACCOUNT_SUSPENDED');
  }

  // 7. PROFILE_REVIEW_ADMIN keeps profile:read and is denied wallet:manage
  const revProfileOk = await checkRole('uid_reviewer', 'profile:read');
  assert.equal(revProfileOk.ok, true);
  const revWalletDenied = await checkRole('uid_reviewer', 'wallet:manage');
  assert.equal(revWalletDenied.ok, false);
  if (!revWalletDenied.ok) {
    assert.equal(revWalletDenied.httpStatus, 403);
    assert.equal(revWalletDenied.code, 'INSUFFICIENT_ADMIN_PERMISSION');
  }
});

test('P0-03.2: Founder Ownership Transfer (initiate -> accept) continues working seamlessly after P0-03 hardening', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const nowIso = '2026-12-14T12:00:00.000Z';

  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'uid_f_old',
    ownerEmail: 'oldfounder@sanayee.app',
    status: 'ACTIVE',
    bootstrapCompleted: true,
    bootstrappedAt: nowIso,
    bootstrappedBy: 'uid_f_old',
    version: 1,
    transferCount: 0,
    pendingTransferId: null,
    lastTransferredAt: null,
    previousOwnerUid: null,
    updatedAt: nowIso,
  });
  db.seed('users/uid_f_old', { uid: 'uid_f_old', displayName: 'Old Founder', role: 'ADMIN', accountStatus: 'ACTIVE' });
  db.seed('admins/uid_f_old', { uid: 'uid_f_old', email: 'oldfounder@sanayee.app', adminRole: 'SUPER_ADMIN', status: 'ACTIVE' });

  db.seed('users/uid_f_new', { uid: 'uid_f_new', displayName: 'New Founder', role: 'CUSTOMER', accountStatus: 'ACTIVE' });
  db.seed('users/uid_f_new/private/info', { uid: 'uid_f_new', email: 'newfounder@sanayee.app' });

  const founderSvc = new FirestoreFounderOwnershipService({ db });
  const initRes = await founderSvc.initiateFounderTransfer({
    actor: { uid: 'uid_f_old', email: 'oldfounder@sanayee.app', emailVerified: true },
    targetUid: 'uid_f_new',
    reason: 'Planned founder handover',
    idempotencyKey: 'idem_p03_transfer_1',
    nowIso,
  });
  assert.equal(initRes.ok, true);
  if (!initRes.ok) return;

  const acceptRes = await founderSvc.acceptFounderTransfer({
    actor: { uid: 'uid_f_new', email: 'newfounder@sanayee.app', emailVerified: true },
    transferId: initRes.data.transfer.id,
    nowIso: '2026-12-14T12:05:00.000Z',
  });
  assert.equal(acceptRes.ok, true);
  assert.equal(db.readRaw('platform_ownership/founder')?.ownerUid, 'uid_f_new');
  assert.equal(db.readRaw('admins/uid_f_old')?.status, 'REVOKED');
  assert.equal(db.readRaw('admins/uid_f_new')?.status, 'ACTIVE');
  assert.equal(db.readRaw('admins/uid_f_new')?.adminRole, 'SUPER_ADMIN');
});

test('P0-03.3: firestore.rules removes fail-open adminRole/status defaults and locks client writes on all sensitive financial/operational collections', () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

  // 1. No fail-open fallbacks for missing status or adminRole
  assert.equal(rulesText.includes("!('status' in get("), false);
  assert.equal(rulesText.includes("!('adminRole' in get("), false);
  assert.equal(rulesText.includes("currentAdminRole() in ['SUPER_ADMIN', 'ADMIN']"), false);

  // 2. hasActiveAdminRecord enforces isVerified(), isActiveAccount(), explicit ACTIVE status & adminRole
  const hasAdminIdx = rulesText.indexOf('function hasActiveAdminRecord()');
  const currentRoleIdx = rulesText.indexOf('function currentAdminRole()');
  const hasAdminBlock = rulesText.slice(hasAdminIdx, currentRoleIdx);
  assert.ok(hasAdminBlock.includes('isVerified()'));
  assert.ok(hasAdminBlock.includes('isActiveAccount()'));
  assert.ok(hasAdminBlock.includes("status == 'ACTIVE'"));
  assert.ok(hasAdminBlock.includes("'adminRole' in"));

  // 3. isFullAdmin strictly checks isSuperAdmin() || (hasActiveAdminRecord() && currentAdminRole() == 'ADMIN')
  const isFullIdx = rulesText.indexOf('function isFullAdmin()');
  const isRevIdx = rulesText.indexOf('function isProfileReviewAdmin()');
  const isFullBlock = rulesText.slice(isFullIdx, isRevIdx);
  assert.ok(isFullBlock.includes("currentAdminRole() == 'ADMIN'"));
  assert.ok(isFullBlock.includes('isSuperAdmin()'));

  // 4. All sensitive financial/operational collections deny client create/update/delete
  const lockedCollections = [
    'match /counter_shards/{shardId}',
    'match /wallets/{userId}',
    'match /ledgers/{entryId}',
    'match /promotions/{promoId}',
    'match /platform_settings/{settingId}',
    'match /payment_transactions/{paymentId}',
    'match /fee_configs/{feeId}',
    'match /job_reservations/{reservationId}',
    'match /job_publish_idempotency/{keyId}',
    'match /maintenance_runs/{runId}',
  ];
  for (const marker of lockedCollections) {
    const start = rulesText.indexOf(marker);
    assert.ok(start > 0, `Expected block ${marker} in firestore.rules`);
    const snippet = rulesText.slice(start, start + 500);
    assert.ok(
      snippet.includes('allow create, update, delete: if false;'),
      `Expected ${marker} to lock client writes with allow create, update, delete: if false;`
    );
  }
});

// =============================================================================
// P0-02: Private KYC Media Storage, Path Validation & Short-Lived Signed URLs
// =============================================================================

test('P0-02.1: validateSubmittedKycObjectPath and resolveStoredKycDocumentReference enforce strict canonical paths and safe transitional legacy extraction', () => {
  // Valid canonical paths
  assert.equal(
    validateSubmittedKycObjectPath({
      rawValue: 'users/uid_prov_1/kyc/national_id_front_1734180000.jpg',
      ownerUid: 'uid_prov_1',
      docKey: 'national_id_front_url',
    }).ok,
    true
  );
  assert.equal(
    validateSubmittedKycObjectPath({
      rawValue: 'users/uid_prov_1/storefront/storefront_photo_1734180000.webp',
      ownerUid: 'uid_prov_1',
      docKey: 'storefront_photo_url',
    }).ok,
    true
  );

  // Reject external HTTPS/HTTP, data:, blob:, javascript:, gs://, traversal, foreign owner, wrong category
  const invalidSubmissions = [
    'https://evil.example.com/pixel.png',
    'http://attacker.local/track.jpg',
    'https://firebasestorage.googleapis.com/v0/b/scenic-slate-d4cnq.firebasestorage.app/o/users%2Fuid_prov_1%2Fkyc%2Fid.jpg?alt=media&token=SECRET',
    'data:image/png;base64,iVBORw0KGgo=',
    'blob:https://sanayee.app/abc',
    'javascript:alert(1)',
    'gs://scenic-slate-d4cnq.firebasestorage.app/users/uid_prov_1/kyc/id.jpg',
    'users/uid_prov_1/kyc/../other.jpg',
    'users/uid_prov_1/profile/avatar.jpg', // wrong category for national_id_front_url
    'users/uid_prov_1/kyc/doc.svg', // disallowed extension
  ];
  for (const bad of invalidSubmissions) {
    const res = validateSubmittedKycObjectPath({
      rawValue: bad,
      ownerUid: 'uid_prov_1',
      docKey: 'national_id_front_url',
    });
    assert.equal(res.ok, false, `Expected rejection for: ${bad}`);
  }

  // Foreign owner path rejected with FORBIDDEN_KYC_OBJECT_OWNER
  const foreignRes = validateSubmittedKycObjectPath({
    rawValue: 'users/uid_victim/kyc/national_id_front_1.jpg',
    ownerUid: 'uid_attacker',
    docKey: 'national_id_front_url',
  });
  assert.equal(foreignRes.ok, false);
  if (!foreignRes.ok) {
    assert.equal(foreignRes.code, 'FORBIDDEN_KYC_OBJECT_OWNER');
  }

  // Transitional legacy Firebase Storage download URL for THIS project bucket resolves cleanly without token
  const legacyUrl =
    'https://firebasestorage.googleapis.com/v0/b/scenic-slate-d4cnq.firebasestorage.app/o/users%2Fuid_legacy%2Fkyc%2Fid_front_999.png?alt=media&token=LEGACY-PERMANENT-TOKEN-123';
  const legacyResolved = resolveStoredKycDocumentReference({
    rawValue: legacyUrl,
    ownerUid: 'uid_legacy',
    docKey: 'national_id_front_url',
  });
  assert.equal(legacyResolved.ok, true);
  if (legacyResolved.ok) {
    assert.equal(legacyResolved.source, 'legacy_firebase_url');
    assert.equal(legacyResolved.objectPath, 'users/uid_legacy/kyc/id_front_999.png');
    assert.equal(legacyResolved.objectPath.includes('token='), false);
  }

  // Legacy URL from a FOREIGN bucket or FOREIGN owner is strictly rejected
  const foreignBucketLegacy = resolveStoredKycDocumentReference({
    rawValue:
      'https://firebasestorage.googleapis.com/v0/b/attacker-bucket.appspot.com/o/users%2Fuid_legacy%2Fkyc%2Fid_front_999.png?alt=media&token=123',
    ownerUid: 'uid_legacy',
    docKey: 'national_id_front_url',
  });
  assert.equal(foreignBucketLegacy.ok, false);

  const foreignOwnerLegacy = resolveStoredKycDocumentReference({
    rawValue: legacyUrl,
    ownerUid: 'uid_someone_else',
    docKey: 'national_id_front_url',
  });
  assert.equal(foreignOwnerLegacy.ok, false);
});

test('P0-02.2: Signed URL endpoints enforce live RBAC (deny unauth, regular user, revoked & suspended reviewers; allow active reviewers & owner; handle legacy URLs without leaking tokens)', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const nowIso = '2026-12-14T12:00:00.000Z';

  // Seed Founder, Active Reviewer, Revoked Reviewer, Suspended Reviewer, Regular Customer, Target Provider (with canonical + legacy URLs)
  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'uid_founder',
    ownerEmail: 'founder@sanayee.app',
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
  });
  db.seed('users/uid_founder', { uid: 'uid_founder', displayName: 'Founder', role: 'ADMIN', accountStatus: 'ACTIVE' });
  db.seed('admins/uid_founder', { uid: 'uid_founder', email: 'founder@sanayee.app', adminRole: 'SUPER_ADMIN', status: 'ACTIVE' });

  db.seed('users/uid_rev_active', { uid: 'uid_rev_active', displayName: 'Active Reviewer', role: 'CUSTOMER', accountStatus: 'ACTIVE' });
  db.seed('admins/uid_rev_active', { uid: 'uid_rev_active', email: 'rev@sanayee.app', adminRole: 'PROFILE_REVIEW_ADMIN', status: 'ACTIVE' });

  db.seed('users/uid_rev_revoked', { uid: 'uid_rev_revoked', displayName: 'Revoked Reviewer', role: 'CUSTOMER', accountStatus: 'ACTIVE' });
  db.seed('admins/uid_rev_revoked', { uid: 'uid_rev_revoked', email: 'revoked@sanayee.app', adminRole: 'PROFILE_REVIEW_ADMIN', status: 'REVOKED' });

  db.seed('users/uid_rev_suspended', { uid: 'uid_rev_suspended', displayName: 'Suspended Reviewer', role: 'CUSTOMER', accountStatus: 'SUSPENDED' });
  db.seed('admins/uid_rev_suspended', { uid: 'uid_rev_suspended', email: 'susp@sanayee.app', adminRole: 'PROFILE_REVIEW_ADMIN', status: 'ACTIVE' });

  db.seed('users/uid_regular', { uid: 'uid_regular', displayName: 'Regular User', role: 'CUSTOMER', accountStatus: 'ACTIVE' });

  const legacyFrontDownloadUrl =
    'https://firebasestorage.googleapis.com/v0/b/scenic-slate-d4cnq.firebasestorage.app/o/users%2Fuid_prov_kyc%2Fkyc%2Fnational_id_front_101.jpg?alt=media&token=PERMANENT_SECRET_TOKEN_XYZ';
  db.seed('users/uid_prov_kyc', {
    uid: 'uid_prov_kyc',
    displayName: 'Hassan Plumber',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    kycStatus: 'PENDING_REVIEW',
    providerType: 'SHOP_STORE',
    activityType: 'BOTH',
    reviewRound: 1,
    reviewVersion: 1,
    createdAt: nowIso,
  });
  db.seed('users/uid_prov_kyc/private/info', {
    uid: 'uid_prov_kyc',
    email: 'hassan@example.com',
    phone: '01022223333',
    nationalIdFrontUrl: legacyFrontDownloadUrl, // legacy URL on existing doc
    nationalIdBackUrl: 'users/uid_prov_kyc/kyc/national_id_back_102.png', // new canonical path
    storefrontPhotoUrl: 'https://evil.tracker.example/pixel.jpg', // untrusted external URL
    providerEnabled: true,
    customerEnabled: true,
  });

  const { signer, signedCalls } = createFakeSigner();
  const kycMediaService = new FirestoreKycMediaService({ db, signer, defaultTtlSeconds: 120 });
  const persistence = new FirestoreProfileReviewPersistenceAdapter({ db });
  const adminService = new ProfileReviewAdminService({ persistence });
  const accountService = new FirestoreAccountService({ db });

  const app = express();
  app.use(express.json());
  const resolveActor = createLocalDevActorResolver();
  app.use('/api/admin', createAdminRouter(adminService, { resolveActor, kycMediaService }));
  app.use('/api/me', createMeRouter(accountService, { resolveActor, kycMediaService }));

  await withHttpServer(app, async (baseUrl) => {
    const reqAs = (uid: string | null, urlPath: string) =>
      fetch(`${baseUrl}${urlPath}`, {
        method: 'GET',
        headers: uid
          ? {
              'x-actor-uid': uid,
              'x-actor-email': `${uid}@sanayee.app`,
              'x-actor-email-verified': 'true',
            }
          : {},
      });

    // 1. Profile details NEVER leak the permanent legacy token or untrusted external URL
    const detailsRes = await reqAs('uid_rev_active', '/api/admin/profiles/uid_prov_kyc');
    assert.equal(detailsRes.status, 200);
    const detailsJson = (await detailsRes.json()) as {
      profile: { documents: Array<{ key: string; url: string | null }> };
    };
    const frontDoc = detailsJson.profile.documents.find((d) => d.key === 'national_id_front_url');
    const backDoc = detailsJson.profile.documents.find((d) => d.key === 'national_id_back_url');
    const storeDoc = detailsJson.profile.documents.find((d) => d.key === 'storefront_photo_url');
    assert.equal(frontDoc?.url, 'users/uid_prov_kyc/kyc/national_id_front_101.jpg');
    assert.equal(JSON.stringify(detailsJson).includes('PERMANENT_SECRET_TOKEN_XYZ'), false);
    assert.equal(backDoc?.url, 'users/uid_prov_kyc/kyc/national_id_back_102.png');
    assert.equal(storeDoc?.url, null, 'External untrusted URL must be stripped from reviewer response');

    // 2. Unauthenticated -> 401
    const unauthRes = await reqAs(
      null,
      '/api/admin/profiles/uid_prov_kyc/documents/national_id_back_url/signed-url'
    );
    assert.equal(unauthRes.status, 401);

    // 3. Regular non-admin user -> 403
    const regularRes = await reqAs(
      'uid_regular',
      '/api/admin/profiles/uid_prov_kyc/documents/national_id_back_url/signed-url'
    );
    assert.equal(regularRes.status, 403);

    // 4. Revoked reviewer -> 403 immediately (live DB check)
    const revokedRes = await reqAs(
      'uid_rev_revoked',
      '/api/admin/profiles/uid_prov_kyc/documents/national_id_back_url/signed-url'
    );
    assert.equal(revokedRes.status, 403);

    // 5. Suspended reviewer -> 403 immediately
    const suspendedRes = await reqAs(
      'uid_rev_suspended',
      '/api/admin/profiles/uid_prov_kyc/documents/national_id_back_url/signed-url'
    );
    assert.equal(suspendedRes.status, 403);

    // 6. Active PROFILE_REVIEW_ADMIN succeeds on canonical path AND legacy URL (without leaking permanent token)
    const revCanonicalRes = await reqAs(
      'uid_rev_active',
      '/api/admin/profiles/uid_prov_kyc/documents/national_id_back_url/signed-url'
    );
    assert.equal(revCanonicalRes.status, 200);
    assert.equal(revCanonicalRes.headers.get('cache-control'), 'private, no-store');
    assert.equal(revCanonicalRes.headers.get('referrer-policy'), 'no-referrer');
    const revCanonicalBody = (await revCanonicalRes.json()) as Record<string, unknown>;
    assert.equal(revCanonicalBody.objectPath, 'users/uid_prov_kyc/kyc/national_id_back_102.png');
    assert.equal(revCanonicalBody.ttlSeconds, 120);
    assert.equal(revCanonicalBody.legacyUrlResolved, false);
    assert.match(String(revCanonicalBody.signedUrl), /X-Goog-Expires=120/);

    const revLegacyRes = await reqAs(
      'uid_rev_active',
      '/api/admin/profiles/uid_prov_kyc/documents/national_id_front_url/signed-url'
    );
    assert.equal(revLegacyRes.status, 200);
    const revLegacyBody = (await revLegacyRes.json()) as Record<string, unknown>;
    assert.equal(revLegacyBody.objectPath, 'users/uid_prov_kyc/kyc/national_id_front_101.jpg');
    assert.equal(revLegacyBody.legacyUrlResolved, true);
    assert.equal(String(revLegacyBody.signedUrl).includes('PERMANENT_SECRET_TOKEN_XYZ'), false);

    // 7. Untrusted external URL stored in storefrontPhotoUrl cannot be signed -> 400
    const revExternalRes = await reqAs(
      'uid_rev_active',
      '/api/admin/profiles/uid_prov_kyc/documents/storefront_photo_url/signed-url'
    );
    assert.equal(revExternalRes.status, 400);

    // 8. Mid-session revocation immediately blocks next signed URL request
    db.seed('admins/uid_rev_active', {
      uid: 'uid_rev_active',
      email: 'rev@sanayee.app',
      adminRole: 'PROFILE_REVIEW_ADMIN',
      status: 'REVOKED',
    });
    const afterRevokeRes = await reqAs(
      'uid_rev_active',
      '/api/admin/profiles/uid_prov_kyc/documents/national_id_back_url/signed-url'
    );
    assert.equal(afterRevokeRes.status, 403);

    // 9. Account owner can preview their own KYC document via /api/me/kyc-documents/:docKey/signed-url
    const ownerRes = await reqAs(
      'uid_prov_kyc',
      '/api/me/kyc-documents/national_id_back_url/signed-url'
    );
    assert.equal(ownerRes.status, 200);
    assert.equal(ownerRes.headers.get('cache-control'), 'private, no-store');
    assert.equal(ownerRes.headers.get('referrer-policy'), 'no-referrer');
    const ownerBody = (await ownerRes.json()) as { data: Record<string, unknown> };
    assert.equal(ownerBody.data.objectPath, 'users/uid_prov_kyc/kyc/national_id_back_102.png');

    // 10. Founder still succeeds
    const founderSignedRes = await reqAs(
      'uid_founder',
      '/api/admin/profiles/uid_prov_kyc/documents/national_id_back_url/signed-url'
    );
    assert.equal(founderSignedRes.status, 200);

    assert.equal(signedCalls.length, 4);
  });
});

test('P0-02.3: storageUpload.ts never calls getDownloadURL, storage.rules disables direct client reads on KYC/storefront, and firestore.rules enforces owned media paths', () => {
  const storageUploadText = fs.readFileSync(
    path.resolve(process.cwd(), 'src/lib/storageUpload.ts'),
    'utf8'
  );
  const storageRulesText = fs.readFileSync(path.resolve(process.cwd(), 'storage.rules'), 'utf8');
  const firestoreRulesText = fs.readFileSync(
    path.resolve(process.cwd(), 'firestore.rules'),
    'utf8'
  );
  const imageUploadFieldText = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ImageUploadField.tsx'),
    'utf8'
  );

  // storageUpload.ts must NEVER import or call getDownloadURL in executable code
  const storageUploadCodeOnly = storageUploadText
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.equal(storageUploadCodeOnly.includes('getDownloadURL'), false);

  // storage.rules removes stale custom-claim reviewer bypass and disables client get on kyc & storefront
  assert.equal(storageRulesText.includes('isReviewerClaim'), false);
  const kycIdx = storageRulesText.indexOf('match /users/{userId}/kyc/{fileName}');
  const storefrontIdx = storageRulesText.indexOf('match /users/{userId}/storefront/{fileName}');
  const profileIdx = storageRulesText.indexOf('match /users/{userId}/profile/{fileName}');
  assert.ok(storageRulesText.slice(kycIdx, storefrontIdx).includes('allow get, list: if false;'));
  assert.ok(storageRulesText.slice(storefrontIdx, profileIdx).includes('allow get, list: if false;'));

  // firestore.rules completely locks down direct client writes on users/{userId}/private/{docId} (AUD-R1-08)
  const privIdx = firestoreRulesText.indexOf('match /private/{docId}');
  const shardIdx = firestoreRulesText.indexOf('match /counter_shards/{shardId}');
  assert.ok(privIdx > 0 && shardIdx > privIdx);
  const privBlock = firestoreRulesText.slice(privIdx, shardIdx);
  assert.ok(privBlock.includes('allow create, update, delete: if false;'));
  assert.equal(privBlock.includes('allow create: if'), false);
  assert.equal(privBlock.includes('allow update: if'), false);

  // ImageUploadField no longer renders a free-text URL input
  assert.equal(imageUploadFieldText.includes('type="text"'), false);
});

test('SEC-01 & EDGE-01: firestore.rules locks /categories/{categoryId} client writes and enforces strict < chat communication boundary', () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

  // 1. /categories/{categoryId} keeps get/list reads and denies create/update/delete for all clients
  const catStart = rulesText.indexOf('match /categories/{categoryId}');
  const jobsStart = rulesText.indexOf('match /jobs/{jobId}');
  assert.ok(catStart > 0 && jobsStart > catStart);
  const catBlock = rulesText.slice(catStart, jobsStart);
  assert.ok(catBlock.includes('allow get: if isValidId(categoryId) && isSignedIn();'));
  assert.ok(catBlock.includes('allow list: if isSignedIn() && (resource.data.isActive == true || isFullAdmin());'));
  assert.ok(catBlock.includes('allow create, update, delete: if false;'));
  assert.equal(catBlock.includes('allow create: if'), false);
  assert.equal(catBlock.includes('allow update: if'), false);

  // 2. Match chat isCommunicationWindowOpen uses strict < (never <=)
  const commStart = rulesText.indexOf('function isCommunicationWindowOpen()');
  const commEnd = rulesText.indexOf('function isValidChatMessage(');
  assert.ok(commStart > 0 && commEnd > commStart);
  const commBlock = rulesText.slice(commStart, commEnd);
  assert.ok(commBlock.includes('request.time < m.communicationExpiresAt'));
  assert.ok(commBlock.includes("request.time < m.createdAt + duration.value(m.communicationWindowHours, 'h')"));
  assert.ok(commBlock.includes("request.time < m.createdAt + duration.value(24, 'h')"));
  assert.equal(commBlock.includes('<='), false, 'Chat window boundary must be strictly < to match backend/domain');
});

