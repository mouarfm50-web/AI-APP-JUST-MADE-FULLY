import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Express } from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { createJobsRouter, FirestoreJobService } from './firestoreJobService.ts';
import { AdminAuthError } from './firebaseAdminAuth.ts';
import { createApiApp } from '../../server.ts';
import { PaymobPaymentService } from './paymob.ts';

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

function seedOpenJobsFixture(nowIso: string): IndexValidatingFirestoreEngine {
  const db = new IndexValidatingFirestoreEngine();
  const nowMs = Date.parse(nowIso);
  const futureIso = new Date(nowMs + 25 * 60_000).toISOString();
  const futureIso2 = new Date(nowMs + 45 * 60_000).toISOString();
  const pastIso = new Date(nowMs - 5 * 60_000).toISOString();
  const createdAtIso = new Date(nowMs - 10 * 60_000).toISOString();

  // --- Users & Admin RBAC ---
  db.seed('users/cust_ordinary', {
    uid: 'cust_ordinary',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
  });

  db.seed('users/prov_approved_active', {
    uid: 'prov_approved_active',
    role: 'PROVIDER',
    kycStatus: 'APPROVED',
    accountStatus: 'ACTIVE',
    craftIds: ['cat_plumbing'],
    serviceRegionIds: ['reg_maadi'],
  });

  db.seed('users/prov_pending', {
    uid: 'prov_pending',
    role: 'PROVIDER',
    kycStatus: 'PENDING_REVIEW',
    accountStatus: 'ACTIVE',
  });

  db.seed('users/prov_changes_req', {
    uid: 'prov_changes_req',
    role: 'PROVIDER',
    kycStatus: 'CHANGES_REQUESTED',
    accountStatus: 'ACTIVE',
  });

  db.seed('users/prov_rejected', {
    uid: 'prov_rejected',
    role: 'PROVIDER',
    kycStatus: 'REJECTED',
    accountStatus: 'ACTIVE',
  });

  db.seed('users/prov_suspended', {
    uid: 'prov_suspended',
    role: 'PROVIDER',
    kycStatus: 'APPROVED',
    accountStatus: 'SUSPENDED',
  });

  db.seed('users/admin_founder', {
    uid: 'admin_founder',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
  });
  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'admin_founder',
    ownerEmail: 'founder@sanayee.app',
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
    transferCount: 0,
  });
  db.seed('admins/admin_founder', {
    uid: 'admin_founder',
    email: 'founder@sanayee.app',
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
  });

  db.seed('users/admin_full', {
    uid: 'admin_full',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
  });
  db.seed('admins/admin_full', {
    uid: 'admin_full',
    email: 'ops@sanayee.app',
    adminRole: 'ADMIN',
    status: 'ACTIVE',
  });

  db.seed('users/admin_review_only', {
    uid: 'admin_review_only',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
  });
  db.seed('admins/admin_review_only', {
    uid: 'admin_review_only',
    email: 'reviewer@sanayee.app',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
  });

  db.seed('users/admin_revoked', {
    uid: 'admin_revoked',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
  });
  db.seed('admins/admin_revoked', {
    uid: 'admin_revoked',
    email: 'revoked@sanayee.app',
    adminRole: 'ADMIN',
    status: 'REVOKED',
  });

  db.seed('users/admin_suspended', {
    uid: 'admin_suspended',
    role: 'CUSTOMER',
    accountStatus: 'SUSPENDED',
  });
  db.seed('admins/admin_suspended', {
    uid: 'admin_suspended',
    email: 'suspended-admin@sanayee.app',
    adminRole: 'ADMIN',
    status: 'ACTIVE',
  });

  // --- Jobs ---
  // 1. Valid active OPEN job (Maadi + Plumbing)
  db.seed('jobs/job_open_valid_1', {
    id: 'job_open_valid_1',
    customerId: 'cust_ordinary',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Active valid plumbing job',
    description: 'Kitchen pipe leak repair needed',
    status: 'OPEN',
    customerGrossFee: 25,
    providerGrossFee: 35,
    openWindowMinutes: 30,
    expiresAt: futureIso,
    createdAt: createdAtIso,
    updatedAt: createdAtIso,
  });

  // 2. Valid active OPEN job (Nasr City + Electrical)
  db.seed('jobs/job_open_valid_2', {
    id: 'job_open_valid_2',
    customerId: 'cust_ordinary',
    craftId: 'cat_electrical',
    activityType: 'SERVICES',
    regionId: 'reg_nasr_city',
    title: 'Active valid electrical job',
    description: 'Circuit breaker replacement',
    status: 'OPEN',
    customerGrossFee: 25,
    providerGrossFee: 35,
    openWindowMinutes: 30,
    expiresAt: futureIso2,
    createdAt: createdAtIso,
    updatedAt: createdAtIso,
  });

  // 3. Expired OPEN job (expiresAt in the past — MUST be excluded)
  db.seed('jobs/job_open_expired_past', {
    id: 'job_open_expired_past',
    customerId: 'cust_ordinary',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Expired open job',
    description: 'Should not be returned after expiry',
    status: 'OPEN',
    customerGrossFee: 25,
    providerGrossFee: 35,
    openWindowMinutes: 30,
    expiresAt: pastIso,
    createdAt: createdAtIso,
    updatedAt: createdAtIso,
  });

  // 4. Boundary OPEN job (expiresAt === nowIso — MUST be excluded)
  db.seed('jobs/job_open_expired_exact', {
    id: 'job_open_expired_exact',
    customerId: 'cust_ordinary',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Boundary expired open job',
    description: 'Expires at exact current timestamp',
    status: 'OPEN',
    customerGrossFee: 25,
    providerGrossFee: 35,
    openWindowMinutes: 30,
    expiresAt: nowIso,
    createdAt: createdAtIso,
    updatedAt: createdAtIso,
  });

  // 5. OPEN job missing expiresAt — MUST be safely excluded
  db.seed('jobs/job_open_missing_expiry', {
    id: 'job_open_missing_expiry',
    customerId: 'cust_ordinary',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Missing expiry open job',
    description: 'Missing expiresAt field must not leak',
    status: 'OPEN',
    customerGrossFee: 25,
    providerGrossFee: 35,
    openWindowMinutes: 30,
    createdAt: createdAtIso,
    updatedAt: createdAtIso,
  });

  // 6. OPEN job with invalid expiresAt — MUST be safely excluded
  db.seed('jobs/job_open_invalid_expiry', {
    id: 'job_open_invalid_expiry',
    customerId: 'cust_ordinary',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Corrupted expiry open job',
    description: 'Unparseable expiresAt must not leak',
    status: 'OPEN',
    customerGrossFee: 25,
    providerGrossFee: 35,
    openWindowMinutes: 30,
    expiresAt: 'not-a-valid-timestamp',
    createdAt: createdAtIso,
    updatedAt: createdAtIso,
  });

  // 7. MATCHED job — MUST never appear in open list
  db.seed('jobs/job_already_matched', {
    id: 'job_already_matched',
    customerId: 'cust_ordinary',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'Already matched job',
    description: 'Not open anymore',
    status: 'MATCHED',
    customerGrossFee: 25,
    providerGrossFee: 35,
    openWindowMinutes: 30,
    expiresAt: futureIso,
    createdAt: createdAtIso,
    updatedAt: createdAtIso,
  });

  return db;
}

// =============================================================================
// P1-04: Backend Authorization & Expiry Filtering (Service Layer)
// =============================================================================

test('P1-04: listOpenJobs rejects customers, unapproved/suspended/unverified providers, PROFILE_REVIEW_ADMIN, and revoked/suspended admins with 403', async () => {
  const nowIso = '2026-06-15T12:00:00.000Z';
  const db = seedOpenJobsFixture(nowIso);
  const service = new FirestoreJobService({ db });

  const deniedActors = [
    { label: 'ordinary customer', actor: { uid: 'cust_ordinary', email: 'c@test.local', emailVerified: true } },
    { label: 'pending KYC provider', actor: { uid: 'prov_pending', email: 'p1@test.local', emailVerified: true } },
    { label: 'changes requested provider', actor: { uid: 'prov_changes_req', email: 'p2@test.local', emailVerified: true } },
    { label: 'rejected KYC provider', actor: { uid: 'prov_rejected', email: 'p3@test.local', emailVerified: true } },
    { label: 'suspended approved provider', actor: { uid: 'prov_suspended', email: 'p4@test.local', emailVerified: true } },
    { label: 'unverified email approved provider', actor: { uid: 'prov_approved_active', email: 'p5@test.local', emailVerified: false } },
    { label: 'PROFILE_REVIEW_ADMIN', actor: { uid: 'admin_review_only', email: 'reviewer@sanayee.app', emailVerified: true } },
    { label: 'revoked admin', actor: { uid: 'admin_revoked', email: 'revoked@sanayee.app', emailVerified: true } },
    { label: 'suspended admin', actor: { uid: 'admin_suspended', email: 'suspended-admin@sanayee.app', emailVerified: true } },
    { label: 'non-existent user doc', actor: { uid: 'ghost_user_404', email: 'ghost@test.local', emailVerified: true } },
  ];

  for (const { label, actor } of deniedActors) {
    const res = await service.listOpenJobs({ actor, nowIso });
    assert.equal(res.ok, false, `Expected ${label} to be denied`);
    if (!res.ok) {
      assert.equal(res.httpStatus, 403, `Expected HTTP 403 for ${label}, got ${res.httpStatus}`);
    }
  }
});

test('P1-04: listOpenJobs allows active KYC-approved provider, Founder SUPER_ADMIN, and active ADMIN — and strictly excludes expired/invalid jobs', async () => {
  const nowIso = '2026-06-15T12:00:00.000Z';
  const db = seedOpenJobsFixture(nowIso);
  const service = new FirestoreJobService({ db });

  const allowedActors = [
    { label: 'active approved provider', actor: { uid: 'prov_approved_active', email: 'p@test.local', emailVerified: true } },
    { label: 'Founder SUPER_ADMIN', actor: { uid: 'admin_founder', email: 'founder@sanayee.app', emailVerified: true } },
    { label: 'active full ADMIN', actor: { uid: 'admin_full', email: 'ops@sanayee.app', emailVerified: true } },
  ];

  for (const { label, actor } of allowedActors) {
    const allRes = await service.listOpenJobs({ actor, nowIso });
    assert.equal(allRes.ok, true, `Expected ${label} to be allowed`);
    if (allRes.ok) {
      const ids = allRes.data.jobs.map((j) => j.id).sort();
      assert.deepEqual(
        ids,
        ['job_open_valid_1', 'job_open_valid_2'],
        `${label} must receive ONLY valid non-expired OPEN jobs`
      );
    }
  }

  // Region + craft filter preserves indexed querying while still excluding expired/invalid jobs
  const filteredRes = await service.listOpenJobs({
    actor: { uid: 'prov_approved_active', email: 'p@test.local', emailVerified: true },
    regionId: 'reg_maadi',
    craftId: 'cat_plumbing',
    nowIso,
  });
  assert.equal(filteredRes.ok, true);
  if (filteredRes.ok) {
    assert.deepEqual(
      filteredRes.data.jobs.map((j) => j.id),
      ['job_open_valid_1']
    );
  }
});

// =============================================================================
// P1-04: HTTP Route GET /api/jobs/open Authorization Verification
// =============================================================================

test('P1-04: GET /api/jobs/open enforces HTTP 401/403/200 and excludes expired jobs end-to-end', async () => {
  const nowIso = new Date().toISOString();
  const db = seedOpenJobsFixture(nowIso);
  const jobService = new FirestoreJobService({ db });

  const resolveActor = (req: { headers: Record<string, unknown> }) => {
    const uid = typeof req.headers['x-test-uid'] === 'string' ? req.headers['x-test-uid'] : '';
    if (!uid) {
      throw new AdminAuthError(401, 'UNAUTHENTICATED', 'Missing Bearer token', 'مطلوب تسجيل الدخول');
    }
    return {
      uid,
      email: `${uid}@test.local`,
      emailVerified: req.headers['x-test-verified'] !== 'false',
    };
  };

  const app = createApiApp(new PaymobPaymentService(), {
    jobsRouter: createJobsRouter(jobService, { resolveActor }),
  });

  await withServer(app, async (baseUrl) => {
    // 401 unauthenticated
    const r401 = await fetch(`${baseUrl}/api/jobs/open`);
    assert.equal(r401.status, 401);

    // 403 ordinary customer
    const rCust = await fetch(`${baseUrl}/api/jobs/open`, {
      headers: { 'x-test-uid': 'cust_ordinary' },
    });
    assert.equal(rCust.status, 403);
    const custBody = (await rCust.json()) as { ok: boolean; code: string };
    assert.equal(custBody.ok, false);
    assert.equal(custBody.code, 'FORBIDDEN_OPEN_JOBS_ACCESS');

    // 403 unapproved provider
    const rUnapproved = await fetch(`${baseUrl}/api/jobs/open`, {
      headers: { 'x-test-uid': 'prov_pending' },
    });
    assert.equal(rUnapproved.status, 403);

    // 403 suspended approved provider
    const rSuspended = await fetch(`${baseUrl}/api/jobs/open`, {
      headers: { 'x-test-uid': 'prov_suspended' },
    });
    assert.equal(rSuspended.status, 403);

    // 403 PROFILE_REVIEW_ADMIN
    const rReviewer = await fetch(`${baseUrl}/api/jobs/open`, {
      headers: { 'x-test-uid': 'admin_review_only' },
    });
    assert.equal(rReviewer.status, 403);

    // 200 active approved provider -> ONLY valid non-expired jobs
    const rProv = await fetch(`${baseUrl}/api/jobs/open?regionId=reg_maadi&craftId=cat_plumbing`, {
      headers: { 'x-test-uid': 'prov_approved_active' },
    });
    assert.equal(rProv.status, 200);
    const provBody = (await rProv.json()) as { ok: boolean; jobs: Array<{ id: string }> };
    assert.equal(provBody.ok, true);
    assert.deepEqual(
      provBody.jobs.map((j) => j.id),
      ['job_open_valid_1']
    );

    // 200 active full admin
    const rAdmin = await fetch(`${baseUrl}/api/jobs/open`, {
      headers: { 'x-test-uid': 'admin_founder' },
    });
    assert.equal(rAdmin.status, 200);
    const adminBody = (await rAdmin.json()) as { ok: boolean; jobs: Array<{ id: string }> };
    assert.equal(adminBody.ok, true);
    assert.deepEqual(
      adminBody.jobs.map((j) => j.id).sort(),
      ['job_open_valid_1', 'job_open_valid_2']
    );
  });
});

// =============================================================================
// P1-04: Firestore Rules Static Audit for /jobs/{jobId}
// =============================================================================

test('P1-04: firestore.rules restricts direct OPEN job get/list to job owner, isActiveApprovedProvider(), or isFullAdmin() with no overlapping broadening rule', () => {
  const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
  const rules = fs.readFileSync(rulesPath, 'utf8');

  // 1. Helper isActiveApprovedProvider enforces verified + active account + PROVIDER + APPROVED
  const helperMatch = rules.match(/function\s+isActiveApprovedProvider\(\)\s*\{([\s\S]*?)\}/);
  assert.ok(helperMatch, 'firestore.rules must define isActiveApprovedProvider()');
  const helperBody = helperMatch[1];
  assert.ok(helperBody.includes('isVerified()'));
  assert.ok(helperBody.includes('isActiveAccount()'));
  assert.ok(helperBody.includes(".role == 'PROVIDER'"));
  assert.ok(helperBody.includes(".kycStatus == 'APPROVED'"));

  // 2. Only a single match /jobs/{jobId} block exists (no overlapping wildcard OR broadening)
  const jobMatches = rules.match(/match\s+\/jobs\//g) ?? [];
  assert.equal(jobMatches.length, 1, 'Expected exactly one match /jobs/{jobId} block');

  // 3. Extract match /jobs/{jobId} block using balanced brace matching
  const matchHeader = 'match /jobs/{jobId}';
  const blockStart = rules.indexOf(matchHeader);
  assert.ok(blockStart >= 0, 'Unable to locate match /jobs/{jobId} block');
  const openBraceIdx = rules.indexOf('{', blockStart + matchHeader.length);
  assert.ok(openBraceIdx >= 0);
  let depth = 0;
  let closeBraceIdx = -1;
  for (let i = openBraceIdx; i < rules.length; i += 1) {
    if (rules[i] === '{') depth += 1;
    else if (rules[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        closeBraceIdx = i;
        break;
      }
    }
  }
  assert.ok(closeBraceIdx > openBraceIdx, 'Unbalanced braces in match /jobs/{jobId}');
  const jobsBlock = rules.slice(openBraceIdx + 1, closeBraceIdx);

  // Must NOT allow arbitrary isSignedIn() && resource.data.status == 'OPEN'
  assert.equal(
    /allow\s+(?:get|list)\s*:[^;]*resource\.data\.status\s*==\s*'OPEN'\s*\|\|/.test(jobsBlock),
    false,
    'OPEN job reads must never be granted to arbitrary signed-in users'
  );
  // Must NOT allow approved providers to read expired OPEN jobs (must check isOpenJobUnexpired)
  const unexpiredHelperMatch = jobsBlock.match(/function\s+isOpenJobUnexpired\(d\)\s*\{([\s\S]*?)\}/);
  assert.ok(unexpiredHelperMatch, 'match /jobs/{jobId} must define isOpenJobUnexpired(d)');
  const unexpiredBody = unexpiredHelperMatch[1];
  assert.ok(unexpiredBody.includes("d.status == 'OPEN'"));
  assert.ok(unexpiredBody.includes("'expiresAt' in d"));
  assert.ok(unexpiredBody.includes('d.expiresAt is timestamp'));
  assert.ok(unexpiredBody.includes('d.expiresAt > request.time'));

  const allowGetMatch = jobsBlock.match(/allow\s+get\s*:([\s\S]*?);/);
  const allowListMatch = jobsBlock.match(/allow\s+list\s*:([\s\S]*?);/);
  assert.ok(allowGetMatch, 'match /jobs/{jobId} must define allow get');
  assert.ok(allowListMatch, 'match /jobs/{jobId} must define allow list');

  for (const [label, body] of [
    ['allow get', allowGetMatch[1]],
    ['allow list', allowListMatch[1]],
  ] as const) {
    assert.ok(
      body.includes('(isOpenJobUnexpired(resource.data) && isActiveApprovedProvider())'),
      `${label} must restrict provider OPEN job reads to strictly unexpired jobs`
    );
    assert.ok(
      body.includes('resource.data.customerId == request.auth.uid'),
      `${label} must preserve job owner read access`
    );
    assert.ok(
      body.includes('isFullAdmin()'),
      `${label} must preserve full admin read access`
    );
  }

  // 4. Confirm the only wildcard match block is the global default-deny (`allow read, write: if false`)
  const wildcardMatches = rules.match(/match\s+\/\{[^}]*\=\*\*\}\s*\{[^}]*\}/g) ?? [];
  assert.equal(wildcardMatches.length, 1);
  assert.ok(wildcardMatches[0].includes('allow read, write: if false;'));
});

// =============================================================================
// P1-04A: Bounded Cursor Pagination Prevents Starvation by Expired / Unmatched Jobs
// =============================================================================

test('P1-04A: listOpenJobs paginates past expired OPEN jobs and unmatched craftId docs so valid active jobs are never starved', async () => {
  const nowIso = '2026-06-15T12:00:00.000Z';
  const nowMs = Date.parse(nowIso);
  const db = new IndexValidatingFirestoreEngine();

  db.seed('users/prov_approved_active', {
    uid: 'prov_approved_active',
    role: 'PROVIDER',
    kycStatus: 'APPROVED',
    accountStatus: 'ACTIVE',
    craftIds: ['cat_plumbing'],
    serviceRegionIds: ['reg_maadi'],
  });

  // Seed 65 EXPIRED OPEN jobs with NEWER createdAt timestamps (so they sort BEFORE valid jobs!)
  for (let i = 0; i < 65; i += 1) {
    const id = `job_exp_${String(i).padStart(3, '0')}`;
    const createdAt = new Date(nowMs - (100 - i) * 1000).toISOString();
    const expiredAt = new Date(nowMs - 60_000).toISOString();
    db.seed(`jobs/${id}`, {
      id,
      customerId: 'cust_ordinary',
      craftId: 'cat_plumbing',
      activityType: 'SERVICES',
      regionId: 'reg_maadi',
      title: `Expired plumbing job ${i}`,
      description: 'Expired open job that should be skipped across pages',
      status: 'OPEN',
      customerGrossFee: 25,
      providerGrossFee: 35,
      openWindowMinutes: 30,
      expiresAt: expiredAt,
      createdAt,
      updatedAt: createdAt,
    });
  }

  // Seed 40 valid active OPEN jobs in a DIFFERENT craft (to test craftId-only without regionId scan)
  for (let i = 0; i < 40; i += 1) {
    const id = `job_other_craft_${String(i).padStart(3, '0')}`;
    const createdAt = new Date(nowMs - 300_000 - i * 1000).toISOString();
    const futureAt = new Date(nowMs + 30 * 60_000).toISOString();
    db.seed(`jobs/${id}`, {
      id,
      customerId: 'cust_ordinary',
      craftId: 'cat_electrical',
      activityType: 'SERVICES',
      regionId: 'reg_nasr_city',
      title: `Active electrical job ${i}`,
      description: 'Different craft active job',
      status: 'OPEN',
      customerGrossFee: 25,
      providerGrossFee: 35,
      openWindowMinutes: 30,
      expiresAt: futureAt,
      createdAt,
      updatedAt: createdAt,
    });
  }

  // Seed 8 VALID active OPEN plumbing jobs with OLDER createdAt timestamps AND higher lexical IDs
  const expectedValidIds: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    const id = `job_z_valid_${String(i).padStart(2, '0')}`;
    expectedValidIds.push(id);
    const createdAt = new Date(nowMs - 600_000 - i * 1000).toISOString();
    const futureAt = new Date(nowMs + 40 * 60_000).toISOString();
    db.seed(`jobs/${id}`, {
      id,
      customerId: 'cust_ordinary',
      craftId: 'cat_plumbing',
      activityType: 'SERVICES',
      regionId: 'reg_maadi',
      title: `Valid active plumbing job ${i}`,
      description: 'Valid unexpired plumbing request',
      status: 'OPEN',
      customerGrossFee: 25,
      providerGrossFee: 35,
      openWindowMinutes: 30,
      expiresAt: futureAt,
      createdAt,
      updatedAt: createdAt,
    });
  }

  const service = new FirestoreJobService({ db });
  const providerActor = { uid: 'prov_approved_active', email: 'p@test.local', emailVerified: true };

  // Case 1: Indexed region + craft query with limit: 10 (65 newer expired jobs precede the 8 valid ones)
  const regionFiltered = await service.listOpenJobs({
    actor: providerActor,
    regionId: 'reg_maadi',
    craftId: 'cat_plumbing',
    limit: 10,
    nowIso,
  });
  assert.equal(regionFiltered.ok, true);
  if (regionFiltered.ok) {
    assert.deepEqual(
      regionFiltered.data.jobs.map((j) => j.id),
      expectedValidIds,
      'Valid active jobs must NOT be starved by 65 newer expired OPEN jobs'
    );
  }

  // Case 2: Craft-only query without regionId (65 expired + 40 other-craft docs precede job_z_valid_*)
  const craftOnlyFiltered = await service.listOpenJobs({
    actor: providerActor,
    craftId: 'cat_plumbing',
    limit: 10,
    nowIso,
  });
  assert.equal(craftOnlyFiltered.ok, true);
  if (craftOnlyFiltered.ok) {
    assert.deepEqual(
      craftOnlyFiltered.data.jobs.map((j) => j.id),
      expectedValidIds,
      'Craft-only query without regionId must paginate past expired & other-craft jobs'
    );
  }

  // Case 3: Respect requested limit strictly (e.g. limit: 5 returns at most 5 valid jobs)
  const limited = await service.listOpenJobs({
    actor: providerActor,
    regionId: 'reg_maadi',
    craftId: 'cat_plumbing',
    limit: 5,
    nowIso,
  });
  assert.equal(limited.ok, true);
  if (limited.ok) {
    assert.equal(limited.data.jobs.length, 5);
    assert.deepEqual(
      limited.data.jobs.map((j) => j.id),
      expectedValidIds.slice(0, 5)
    );
  }
});

