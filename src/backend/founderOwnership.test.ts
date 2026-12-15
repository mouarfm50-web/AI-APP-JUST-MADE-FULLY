import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { FirestoreFounderOwnershipService } from './firestoreFounderOwnership.ts';
import { createAdminRouter, ProfileReviewAdminService } from './profileReviewAdmin.ts';
import { createLocalDevActorResolver } from './firebaseAdminAuth.ts';
import type { AdminActorIdentity } from '../domain/profileReview.ts';

function seedUser(
  db: IndexValidatingFirestoreEngine,
  params: {
    uid: string;
    email: string;
    displayName: string;
    role?: 'CUSTOMER' | 'PROVIDER' | 'ADMIN';
    accountStatus?: 'ACTIVE' | 'SUSPENDED';
    emailVerified?: boolean;
  }
) {
  const ts = new Date('2026-12-13T00:00:00.000Z');
  db.seed(`users/${params.uid}`, {
    uid: params.uid,
    displayName: params.displayName,
    role: params.role ?? 'CUSTOMER',
    accountStatus: params.accountStatus ?? 'ACTIVE',
    emailVerified: params.emailVerified ?? true,
    profileReviewStatus: 'APPROVED',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed(`users/${params.uid}/private/info`, {
    uid: params.uid,
    email: params.email.toLowerCase(),
    phone: '01012345678',
    updatedAt: ts,
  });
}

async function httpJson(
  baseUrl: string,
  routePath: string,
  options: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: unknown } = {}
) {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method: options.method ?? 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers ?? {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

test('Phase 1.1: Historical Founder email is DENIED without /platform_ownership/founder and rules/client contain zero email bypasses', async () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  assert.equal(
    rulesText.includes('coolmou245@gmail.com'),
    false,
    'firestore.rules MUST NOT contain hardcoded Founder email bypass'
  );
  assert.match(rulesText, /platform_ownership\/founder/);

  const clientFirebaseText = fs.readFileSync(
    path.resolve(process.cwd(), 'src/lib/firebase.ts'),
    'utf8'
  );
  assert.equal(
    clientFirebaseText.includes('coolmou245@gmail.com'),
    false,
    'src/lib/firebase.ts MUST NOT contain hardcoded Founder email bypass'
  );

  const db = new IndexValidatingFirestoreEngine();
  seedUser(db, {
    uid: 'uid_historical_founder',
    email: 'coolmou245@gmail.com',
    displayName: 'Founder User',
  });
  // Even if stale /admins/{uid} exists with SUPER_ADMIN, missing /platform_ownership/founder MUST fail closed!
  db.seed('admins/uid_historical_founder', {
    uid: 'uid_historical_founder',
    email: 'coolmou245@gmail.com',
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    grantedAt: new Date('2026-12-13T00:00:00.000Z'),
  });

  const adapter = new FirestoreProfileReviewPersistenceAdapter({ db });
  const historicalActor: AdminActorIdentity = {
    uid: 'uid_historical_founder',
    email: 'coolmou245@gmail.com',
    emailVerified: true,
  };

  const authz = await adapter.authorize(historicalActor, 'roles:assign');
  assert.equal(authz.ok, false);
  if (!authz.ok) {
    assert.equal(authz.httpStatus, 403);
  }
});

test('Phase 1.2: One-time Founder bootstrap enforces policy checks and permanently locks after first initialization', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedUser(db, {
    uid: 'uid_founder_1',
    email: 'founder.one@sanayee.eg',
    displayName: 'Founder One',
  });
  seedUser(db, {
    uid: 'uid_other',
    email: 'other@sanayee.eg',
    displayName: 'Other User',
  });
  seedUser(db, {
    uid: 'uid_suspended',
    email: 'susp@sanayee.eg',
    displayName: 'Suspended User',
    accountStatus: 'SUSPENDED',
  });

  const founderActor: AdminActorIdentity = {
    uid: 'uid_founder_1',
    email: 'founder.one@sanayee.eg',
    emailVerified: true,
  };

  // 1. Disabled bootstrap fails closed
  const disabledOwnership = new FirestoreFounderOwnershipService({
    db,
    bootstrapPolicy: { enabled: false },
  });
  const disRes = await disabledOwnership.bootstrapFounder({ actor: founderActor });
  assert.equal(disRes.ok, false);
  if (!disRes.ok) {
    assert.equal(disRes.httpStatus, 403);
    assert.equal(disRes.code, 'FOUNDER_BOOTSTRAP_DISABLED');
  }

  // 2. Wrong secret / wrong UID / unverified / suspended fail closed
  const strictOwnership = new FirestoreFounderOwnershipService({
    db,
    bootstrapPolicy: {
      enabled: true,
      secret: 'top_secret_boot_key_123',
      allowedUid: 'uid_founder_1',
      allowedEmail: 'founder.one@sanayee.eg',
    },
  });

  const badSecret = await strictOwnership.bootstrapFounder({
    actor: founderActor,
    bootstrapSecret: 'wrong_secret',
  });
  assert.equal(badSecret.ok, false);
  if (!badSecret.ok) assert.equal(badSecret.code, 'INVALID_BOOTSTRAP_SECRET');

  const wrongUid = await strictOwnership.bootstrapFounder({
    actor: { uid: 'uid_other', email: 'other@sanayee.eg', emailVerified: true },
    bootstrapSecret: 'top_secret_boot_key_123',
  });
  assert.equal(wrongUid.ok, false);
  if (!wrongUid.ok) assert.equal(wrongUid.code, 'FOUNDER_BOOTSTRAP_FORBIDDEN');

  const unverified = await strictOwnership.bootstrapFounder({
    actor: { uid: 'uid_founder_1', email: 'founder.one@sanayee.eg', emailVerified: false },
    bootstrapSecret: 'top_secret_boot_key_123',
  });
  assert.equal(unverified.ok, false);
  if (!unverified.ok) assert.equal(unverified.code, 'EMAIL_NOT_VERIFIED');

  // P1-11: Unrestricted enabled policy (no allowedUid and no allowedEmail) MUST fail closed with 500
  const misconfiguredOwnership = new FirestoreFounderOwnershipService({
    db,
    bootstrapPolicy: { enabled: true },
  });
  const misconfRes = await misconfiguredOwnership.bootstrapFounder({
    actor: founderActor,
  });
  assert.equal(misconfRes.ok, false);
  if (!misconfRes.ok) {
    assert.equal(misconfRes.httpStatus, 500);
    assert.equal(misconfRes.code, 'FOUNDER_BOOTSTRAP_MISCONFIGURED');
  }

  // Suspended check on allowlisted enabled policy
  const suspOwnership = new FirestoreFounderOwnershipService({
    db,
    bootstrapPolicy: { enabled: true, allowedUid: 'uid_suspended' },
  });
  const suspRes = await suspOwnership.bootstrapFounder({
    actor: { uid: 'uid_suspended', email: 'susp@sanayee.eg', emailVerified: true },
  });
  assert.equal(suspRes.ok, false);
  if (!suspRes.ok) assert.equal(suspRes.code, 'ACCOUNT_SUSPENDED');

  // 3. Valid bootstrap succeeds cleanly -> creates /platform_ownership/founder + /admins/{uid} + history + audit
  const okBoot = await strictOwnership.bootstrapFounder({
    actor: founderActor,
    bootstrapSecret: 'top_secret_boot_key_123',
    nowIso: '2026-12-13T10:00:00.000Z',
  });
  assert.equal(okBoot.ok, true);
  if (!okBoot.ok) return;
  assert.equal(okBoot.httpStatus, 201);
  assert.equal(okBoot.data.ownership.ownerUid, 'uid_founder_1');
  assert.equal(okBoot.data.ownership.bootstrapCompleted, true);
  assert.equal(okBoot.data.ownership.version, 1);

  assert.equal(db.readRaw('admins/uid_founder_1')?.adminRole, 'SUPER_ADMIN');
  assert.equal(db.readRaw('admins/uid_founder_1')?.status, 'ACTIVE');
  assert.ok(db.readRaw('admin_role_history/rolehist_founder_bootstrap'));
  assert.ok(db.readRaw('audit_logs/aud_founder_bootstrap'));

  // 4. Subsequent bootstrap call is permanently locked (409 FOUNDER_ALREADY_INITIALIZED), even with valid secret
  const retryBoot = await strictOwnership.bootstrapFounder({
    actor: founderActor,
    bootstrapSecret: 'top_secret_boot_key_123',
  });
  assert.equal(retryBoot.ok, false);
  if (!retryBoot.ok) {
    assert.equal(retryBoot.httpStatus, 409);
    assert.equal(retryBoot.code, 'FOUNDER_ALREADY_INITIALIZED');
  }
});

test('Phase 1.3: Complete two-step Founder ownership transfer lifecycle, concurrency locks, and old Founder revocation', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedUser(db, {
    uid: 'uid_f1',
    email: 'coolmou245@gmail.com',
    displayName: 'Original Founder',
  });
  seedUser(db, {
    uid: 'uid_f2',
    email: 'successor.founder@sanayee.eg',
    displayName: 'Successor Founder',
  });
  seedUser(db, {
    uid: 'uid_bystander',
    email: 'bystander@sanayee.eg',
    displayName: 'Bystander User',
  });
  seedUser(db, {
    uid: 'uid_reviewer_candidate',
    email: 'reviewer.cand@sanayee.eg',
    displayName: 'Reviewer Candidate',
  });

  const adapter = new FirestoreProfileReviewPersistenceAdapter({
    db,
    bootstrapPolicy: { enabled: true, allowedUid: 'uid_f1', allowedEmail: 'coolmou245@gmail.com' },
  });
  const service = new ProfileReviewAdminService({ persistence: adapter });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminRouter(service, { resolveActor: createLocalDevActorResolver() })
  );
  const server = await new Promise<ReturnType<typeof app.listen>>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const f1Headers = {
    'x-actor-uid': 'uid_f1',
    'x-actor-email': 'coolmou245@gmail.com',
    'x-actor-email-verified': 'true',
  };
  const f2Headers = {
    'x-actor-uid': 'uid_f2',
    'x-actor-email': 'successor.founder@sanayee.eg',
    'x-actor-email-verified': 'true',
  };
  const bystanderHeaders = {
    'x-actor-uid': 'uid_bystander',
    'x-actor-email': 'bystander@sanayee.eg',
    'x-actor-email-verified': 'true',
  };

  try {
    // 1. Bootstrap Founder 1 over HTTP
    const bootRes = await httpJson(baseUrl, '/api/admin/ownership/founder/bootstrap', {
      method: 'POST',
      headers: f1Headers,
      body: {},
    });
    assert.equal(bootRes.status, 201);

    // 2. Get ownership status over HTTP
    const status1 = await httpJson(baseUrl, '/api/admin/ownership/founder', { headers: f1Headers });
    assert.equal(status1.status, 200);
    assert.equal(status1.json.initialized, true);

    // 3. Initiate transfer #1, then cancel it by nominee
    const initCancel = await httpJson(baseUrl, '/api/admin/ownership/founder/transfer/initiate', {
      method: 'POST',
      headers: f1Headers,
      body: { targetUid: 'uid_f2', idempotencyKey: 'tr_cancel_1', reason: 'Test cancel flow' },
    });
    assert.equal(initCancel.status, 201);
    const trCancelId = (initCancel.json.transfer as { id: string }).id;

    // Competing transfer initiation while PENDING -> 409 TRANSFER_ALREADY_PENDING
    const competingInit = await httpJson(
      baseUrl,
      '/api/admin/ownership/founder/transfer/initiate',
      {
        method: 'POST',
        headers: f1Headers,
        body: { targetUid: 'uid_bystander', idempotencyKey: 'tr_compete_2' },
      }
    );
    assert.equal(competingInit.status, 409);
    assert.equal(competingInit.json.code, 'TRANSFER_ALREADY_PENDING');

    // Bystander cannot cancel -> 403
    const bystanderCancel = await httpJson(
      baseUrl,
      '/api/admin/ownership/founder/transfer/cancel',
      {
        method: 'POST',
        headers: bystanderHeaders,
        body: { transferId: trCancelId },
      }
    );
    assert.equal(bystanderCancel.status, 403);

    // Nominee cancels/declines -> 200 CANCELLED
    const f2Cancel = await httpJson(baseUrl, '/api/admin/ownership/founder/transfer/cancel', {
      method: 'POST',
      headers: f2Headers,
      body: { transferId: trCancelId, reason: 'Declined for test' },
    });
    assert.equal(f2Cancel.status, 200);

    // 4. Expired transfer check via direct service with controlled timestamps
    const expInit = await service.initiateFounderTransfer({
      actor: { uid: 'uid_f1', email: 'coolmou245@gmail.com', emailVerified: true },
      targetUid: 'uid_f2',
      idempotencyKey: 'tr_expire_test',
      expiresInHours: 1,
      nowIso: '2026-12-13T12:00:00.000Z',
    });
    assert.equal(expInit.ok, true);
    if (!expInit.ok) return;

    const expiredAccept = await service.acceptFounderTransfer({
      actor: { uid: 'uid_f2', email: 'successor.founder@sanayee.eg', emailVerified: true },
      transferId: expInit.data.transfer.id,
      nowIso: '2026-12-13T14:00:00.000Z',
    });
    assert.equal(expiredAccept.ok, false);
    if (!expiredAccept.ok) {
      assert.equal(expiredAccept.httpStatus, 409);
      assert.equal(expiredAccept.code, 'TRANSFER_EXPIRED');
    }

    // 5. Initiate fresh valid transfer -> idempotent replay -> non-nominee accept 403 -> nominee accept 200
    const initReal = await httpJson(baseUrl, '/api/admin/ownership/founder/transfer/initiate', {
      method: 'POST',
      headers: f1Headers,
      body: { targetUid: 'uid_f2', idempotencyKey: 'tr_real_handover', reason: 'Full handover' },
    });
    assert.equal(initReal.status, 201);
    const trRealId = (initReal.json.transfer as { id: string }).id;

    // Replay same key & target -> 200 duplicate: true
    const replayReal = await httpJson(baseUrl, '/api/admin/ownership/founder/transfer/initiate', {
      method: 'POST',
      headers: f1Headers,
      body: { targetUid: 'uid_f2', idempotencyKey: 'tr_real_handover' },
    });
    assert.equal(replayReal.status, 200);
    assert.equal(replayReal.json.duplicate, true);

    // Same key with different target -> 409 IDEMPOTENCY_KEY_CONFLICT
    const conflictReal = await httpJson(baseUrl, '/api/admin/ownership/founder/transfer/initiate', {
      method: 'POST',
      headers: f1Headers,
      body: { targetUid: 'uid_bystander', idempotencyKey: 'tr_real_handover' },
    });
    assert.equal(conflictReal.status, 409);
    assert.equal(conflictReal.json.code, 'IDEMPOTENCY_KEY_CONFLICT');

    // Bystander accept blocked -> 403
    const bystanderAccept = await httpJson(
      baseUrl,
      '/api/admin/ownership/founder/transfer/accept',
      {
        method: 'POST',
        headers: bystanderHeaders,
        body: { transferId: trRealId },
      }
    );
    assert.equal(bystanderAccept.status, 403);
    assert.equal(bystanderAccept.json.code, 'FORBIDDEN_TRANSFER_ACCEPTANCE');

    // Nominee accepts -> atomic swap!
    const accRes = await httpJson(baseUrl, '/api/admin/ownership/founder/transfer/accept', {
      method: 'POST',
      headers: f2Headers,
      body: { transferId: trRealId },
    });
    assert.equal(accRes.status, 200);

    const ownershipDoc = db.readRaw('platform_ownership/founder');
    assert.equal(ownershipDoc?.ownerUid, 'uid_f2');
    assert.equal(ownershipDoc?.previousOwnerUid, 'uid_f1');
    assert.equal(ownershipDoc?.transferCount, 1);
    assert.equal(ownershipDoc?.pendingTransferId, null);

    // Old Founder is REVOKED immediately and DENIED even with original email!
    assert.equal(db.readRaw('admins/uid_f1')?.status, 'REVOKED');
    assert.equal(db.readRaw('admins/uid_f2')?.status, 'ACTIVE');
    assert.equal(db.readRaw('admins/uid_f2')?.adminRole, 'SUPER_ADMIN');

    const oldFounderAssignDenied = await httpJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      headers: f1Headers,
      body: { targetIdentifier: 'uid_reviewer_candidate' },
    });
    assert.equal(oldFounderAssignDenied.status, 403);

    const oldFounderInitDenied = await httpJson(
      baseUrl,
      '/api/admin/ownership/founder/transfer/initiate',
      {
        method: 'POST',
        headers: f1Headers,
        body: { targetUid: 'uid_bystander', idempotencyKey: 'tr_post_revocation' },
      }
    );
    assert.equal(oldFounderInitDenied.status, 403);

    // New Founder has full SUPER_ADMIN authority and can assign PROFILE_REVIEW_ADMIN
    const newFounderAssignOk = await httpJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      headers: f2Headers,
      body: { targetIdentifier: 'uid_reviewer_candidate', idempotencyKey: 'assign_after_transfer' },
    });
    assert.equal(newFounderAssignOk.status, 201);
  } finally {
    await new Promise<void>((r, rej) => server.close((e) => (e ? rej(e) : r())));
  }
});

test('Phase 1.4: In-memory preview ProfileReviewAdminService fails closed (401/503) on Founder ownership routes', async () => {
  const memService = new ProfileReviewAdminService();
  assert.equal(memService.hasPersistentFounderOwnership(), false);

  const unauth = await memService.getFounderOwnershipStatus({ actor: null });
  assert.equal(unauth.ok, false);
  if (!unauth.ok) assert.equal(unauth.httpStatus, 401);

  const noPersist = await memService.bootstrapFounder({
    actor: { uid: 'uid_1', email: 'u1@sanayee.eg', emailVerified: true },
  });
  assert.equal(noPersist.ok, false);
  if (!noPersist.ok) {
    assert.equal(noPersist.httpStatus, 503);
    assert.equal(noPersist.code, 'PERSISTENCE_REQUIRED');
  }
});
