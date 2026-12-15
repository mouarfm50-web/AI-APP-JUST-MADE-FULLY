/**
 * Platform Management (Admin Console) Visibility & RBAC Access Control Verification Suite.
 *
 * Independently verifies BOTH UI fail-closed gating and direct backend Admin API
 * authentication + RBAC enforcement across all 5 actor roles:
 *   1. Guest (unauthenticated / invalid Bearer token)
 *   2. Customer (authenticated, verified, non-admin)
 *   3. Provider (authenticated, verified, non-admin)
 *   4. Unauthorized / Revoked / Suspended / Stale / Unverified Admin
 *   5. Authorized Admin (PROFILE_REVIEW_ADMIN, ADMIN, Founder SUPER_ADMIN)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { createApiApp } from '../../server.ts';
import { PaymobPaymentService } from './paymob.ts';
import {
  createFirebaseBearerActorResolver,
  type FirebaseIdTokenVerifier,
  type VerifiedFirebaseIdToken,
} from './firebaseAdminAuth.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { createAdminRouter, ProfileReviewAdminService } from './profileReviewAdmin.ts';
import { createMeRouter, FirestoreAccountService } from './firestoreAccountService.ts';
import { FOUNDER_SUPER_ADMIN_EMAIL } from '../domain/profileReview.ts';
import {
  canAccessAdminConsole,
  executeUnifiedSignOutCleanup,
} from '../lib/clientSessionGuard.ts';
import type { AdminRole } from '../domain/types.ts';

async function withServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = await new Promise<ReturnType<express.Express['listen']>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function seedRbacFixture(db: IndexValidatingFirestoreEngine) {
  const ts = new Date('2026-12-15T00:00:00.000Z');

  // 1. Founder SUPER_ADMIN
  db.seed('users/founder_uid', {
    uid: 'founder_uid',
    displayName: 'Platform Founder',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    emailVerified: true,
    role: 'ADMIN',
    accountStatus: 'ACTIVE',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/founder_uid', {
    uid: 'founder_uid',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    grantedAt: ts,
    updatedAt: ts,
  });
  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'founder_uid',
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    bootstrappedAt: ts,
    bootstrappedBy: 'founder_uid',
    version: 1,
    transferCount: 0,
    pendingTransferId: null,
    lastTransferredAt: null,
    previousOwnerUid: null,
    updatedAt: ts,
  });

  // 2. Full ADMIN
  db.seed('users/full_admin_uid', {
    uid: 'full_admin_uid',
    displayName: 'Ops Admin',
    email: 'ops.admin@sanayee.test',
    emailVerified: true,
    role: 'ADMIN',
    accountStatus: 'ACTIVE',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/full_admin_uid', {
    uid: 'full_admin_uid',
    email: 'ops.admin@sanayee.test',
    adminRole: 'ADMIN',
    status: 'ACTIVE',
    grantedAt: ts,
    updatedAt: ts,
  });

  // 3. Scoped PROFILE_REVIEW_ADMIN
  db.seed('users/reviewer_uid', {
    uid: 'reviewer_uid',
    displayName: 'Profile Reviewer',
    email: 'reviewer@sanayee.test',
    emailVerified: true,
    role: 'ADMIN',
    accountStatus: 'ACTIVE',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/reviewer_uid', {
    uid: 'reviewer_uid',
    email: 'reviewer@sanayee.test',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    grantedAt: ts,
    updatedAt: ts,
  });

  // 4. Customer (non-admin)
  db.seed('users/customer_uid', {
    uid: 'customer_uid',
    displayName: 'Nour Customer',
    email: 'customer@sanayee.test',
    emailVerified: true,
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/customer_uid/private/info', {
    uid: 'customer_uid',
    email: 'customer@sanayee.test',
    phone: '+201001112233',
    updatedAt: ts,
  });
  db.seed('wallets/customer_uid', {
    ownerId: 'customer_uid',
    currency: 'EGP',
    bookBalance: 100,
    reservedBalance: 0,
    availableBalance: 100,
    updatedAt: ts,
  });

  // 5. Provider (non-admin)
  db.seed('users/provider_uid', {
    uid: 'provider_uid',
    displayName: 'Hassan Provider',
    email: 'provider@sanayee.test',
    emailVerified: true,
    role: 'PROVIDER',
    providerType: 'INDIVIDUAL',
    activityType: 'SERVICES',
    primaryCategoryId: 'cat_plumbing',
    kycStatus: 'PENDING_REVIEW',
    accountStatus: 'ACTIVE',
    reviewRound: 1,
    reviewVersion: 1,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/provider_uid/private/info', {
    uid: 'provider_uid',
    email: 'provider@sanayee.test',
    phone: '+201004445566',
    updatedAt: ts,
  });
  db.seed('wallets/provider_uid', {
    ownerId: 'provider_uid',
    currency: 'EGP',
    bookBalance: 50,
    reservedBalance: 0,
    availableBalance: 50,
    updatedAt: ts,
  });

  // 6. Revoked Admin
  db.seed('users/revoked_admin_uid', {
    uid: 'revoked_admin_uid',
    displayName: 'Revoked Admin',
    email: 'revoked@sanayee.test',
    emailVerified: true,
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/revoked_admin_uid', {
    uid: 'revoked_admin_uid',
    email: 'revoked@sanayee.test',
    adminRole: 'ADMIN',
    status: 'REVOKED',
    revokedAt: ts,
    updatedAt: ts,
  });

  // 7. Suspended Admin
  db.seed('users/suspended_admin_uid', {
    uid: 'suspended_admin_uid',
    displayName: 'Suspended Admin',
    email: 'suspended.admin@sanayee.test',
    emailVerified: true,
    role: 'ADMIN',
    accountStatus: 'SUSPENDED',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/suspended_admin_uid', {
    uid: 'suspended_admin_uid',
    email: 'suspended.admin@sanayee.test',
    adminRole: 'ADMIN',
    status: 'ACTIVE',
    grantedAt: ts,
    updatedAt: ts,
  });

  // 8. Stale non-founder SUPER_ADMIN
  db.seed('users/stale_super_uid', {
    uid: 'stale_super_uid',
    displayName: 'Stale Super Admin',
    email: 'stale.super@sanayee.test',
    emailVerified: true,
    role: 'ADMIN',
    accountStatus: 'ACTIVE',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/stale_super_uid', {
    uid: 'stale_super_uid',
    email: 'stale.super@sanayee.test',
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    grantedAt: ts,
    updatedAt: ts,
  });

  // 9. Unverified-email Admin
  db.seed('users/unverified_admin_uid', {
    uid: 'unverified_admin_uid',
    displayName: 'Unverified Admin',
    email: 'unverified.admin@sanayee.test',
    emailVerified: false,
    role: 'ADMIN',
    accountStatus: 'ACTIVE',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('admins/unverified_admin_uid', {
    uid: 'unverified_admin_uid',
    email: 'unverified.admin@sanayee.test',
    adminRole: 'ADMIN',
    status: 'ACTIVE',
    grantedAt: ts,
    updatedAt: ts,
  });
}

test('UI RBAC Gate: canAccessAdminConsole denies Guest, Customer, Provider, unverified, and revoked admins; allows only verified RBAC admins', () => {
  // 1. Guest (unauthenticated) -> ALWAYS denied even if adminRole is forged
  assert.equal(
    canAccessAdminConsole({ isAuthenticated: false, emailVerified: false, adminRole: null }),
    false
  );
  assert.equal(
    canAccessAdminConsole({ isAuthenticated: false, emailVerified: true, adminRole: 'SUPER_ADMIN' }),
    false
  );

  // 2. Authenticated Customer (no admin role) -> denied
  assert.equal(
    canAccessAdminConsole({ isAuthenticated: true, emailVerified: true, adminRole: null }),
    false
  );

  // 3. Authenticated Provider (no admin role) -> denied
  assert.equal(
    canAccessAdminConsole({ isAuthenticated: true, emailVerified: true, adminRole: undefined }),
    false
  );

  // 4. Unverified admin -> denied
  assert.equal(
    canAccessAdminConsole({ isAuthenticated: true, emailVerified: false, adminRole: 'SUPER_ADMIN' }),
    false
  );
  assert.equal(
    canAccessAdminConsole({ isAuthenticated: true, emailVerified: false, adminRole: 'ADMIN' }),
    false
  );

  // 5. Invalid/unknown role string -> denied (fail closed)
  assert.equal(
    canAccessAdminConsole({
      isAuthenticated: true,
      emailVerified: true,
      adminRole: 'CUSTOMER' as unknown as AdminRole,
    }),
    false
  );

  // 6. Verified authorized admins -> allowed
  assert.equal(
    canAccessAdminConsole({ isAuthenticated: true, emailVerified: true, adminRole: 'SUPER_ADMIN' }),
    true
  );
  assert.equal(
    canAccessAdminConsole({ isAuthenticated: true, emailVerified: true, adminRole: 'ADMIN' }),
    true
  );
  assert.equal(
    canAccessAdminConsole({
      isAuthenticated: true,
      emailVerified: true,
      adminRole: 'PROFILE_REVIEW_ADMIN',
    }),
    true
  );
});

test('UI Sign-Out Cleanup resets activeRole back to CUSTOMER alongside admin role state', () => {
  let activeRole: 'CUSTOMER' | 'PROVIDER' | 'ADMIN' = 'ADMIN';
  let cloudAdminRole: AdminRole | null = 'SUPER_ADMIN';
  let isCloudAdmin = true;

  executeUnifiedSignOutCleanup({
    authSessionGenRef: { current: 1 },
    activeAuthUidRef: { current: 'founder_uid' },
    cloudSyncSeqRef: { current: 1 },
    listenerManager: { cleanupAll: () => {} },
    storage: null,
    setState: () => {},
    setOpenMatchId: () => {},
    setCloudAccount: () => {},
    setIsCloudAdmin: (v) => {
      isCloudAdmin = v;
    },
    setCloudAdminRole: (v) => {
      cloudAdminRole = v;
    },
    setActiveCustomerId: () => {},
    setActiveProviderId: () => {},
    setActiveAdminActorId: () => {},
    setActiveRole: (v) => {
      activeRole = v;
    },
  });

  assert.equal(activeRole, 'CUSTOMER');
  assert.equal(cloudAdminRole, null);
  assert.equal(isCloudAdmin, false);
});

test('UI Structural Guards: App.tsx & AdminWorkspace.tsx strictly gate Platform Management nav, rendering, revocation sync, and fallback', () => {
  const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  const adminWorkspaceSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/AdminWorkspace.tsx'),
    'utf8'
  );

  // 1. App.tsx derives canAccessAdmin via canAccessAdminConsole
  assert.ok(appSource.includes('const canAccessAdmin = canAccessAdminConsole({'));

  // 2. Navigation button for Platform Management is strictly gated behind {canAccessAdmin && (
  const navBtnIdx = appSource.indexOf('data-testid="nav-admin-console-btn"');
  assert.ok(navBtnIdx > 0, 'Expected nav-admin-console-btn in App.tsx');
  const navContext = appSource.slice(Math.max(0, navBtnIdx - 120), navBtnIdx + 260);
  assert.ok(
    navContext.includes('{canAccessAdmin && ('),
    'Platform Management nav button must be conditionally rendered only when canAccessAdmin is true'
  );
  assert.ok(
    navContext.includes('if (!canAccessAdmin) return;'),
    'Platform Management nav button click handler must guard with canAccessAdmin'
  );

  // 3. AdminWorkspace and sidebar admin identity selector are both gated behind activeRole === ADMIN && canAccessAdmin
  assert.ok(
    appSource.includes("{activeRole === 'ADMIN' && canAccessAdmin && (\n            <AdminWorkspace"),
    'AdminWorkspace must only mount when activeRole === ADMIN && canAccessAdmin'
  );

  // 4. Auto-reset effect exits ADMIN role immediately whenever !canAccessAdmin
  assert.ok(
    appSource.includes("if (activeRole === 'ADMIN' && !canAccessAdmin) {\n      setActiveRole('CUSTOMER');"),
    'App.tsx must auto-reset activeRole away from ADMIN when !canAccessAdmin'
  );

  // 5. No Guest -> SUPER_ADMIN fallback remains
  assert.equal(
    appSource.includes("resolvedAdmin?.role ?? 'SUPER_ADMIN'"),
    false,
    'Guest fallback to SUPER_ADMIN must be removed'
  );

  // 6. syncCloudAccountFromServer clears cloudAdminRole on revocation and restricts isCloudAdmin to SUPER_ADMIN | ADMIN
  assert.ok(
    appSource.includes("setCloudAdminRole(authoritativeAdminRole);"),
    'syncCloudAccountFromServer must overwrite cloudAdminRole authoritatively (including clearing revoked roles)'
  );
  assert.ok(
    appSource.includes("authoritativeAdminRole === 'SUPER_ADMIN' || authoritativeAdminRole === 'ADMIN'"),
    'isCloudAdmin must only be true for SUPER_ADMIN or ADMIN'
  );

  // 7. AdminWorkspace has its own fail-closed defensive guard
  assert.ok(
    adminWorkspaceSource.includes('if (!isAuthorizedAdminSession) {') &&
      adminWorkspaceSource.includes('data-testid="admin-access-denied"'),
    'AdminWorkspace.tsx must fail closed with an access-denied fallback if mounted without an authorized admin session'
  );
});

test('Backend Direct API RBAC Matrix: Guest (401), Customer (403), Provider (403), Unauthorized/Revoked/Suspended/Stale/Unverified Admin (403), and Scoped/Full/Founder Admin (RBAC 200/403)', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedRbacFixture(db);

  const tokens: Record<string, VerifiedFirebaseIdToken> = {
    'tok-founder': {
      uid: 'founder_uid',
      email: FOUNDER_SUPER_ADMIN_EMAIL,
      email_verified: true,
      name: 'Platform Founder',
    },
    'tok-full-admin': {
      uid: 'full_admin_uid',
      email: 'ops.admin@sanayee.test',
      email_verified: true,
      name: 'Ops Admin',
    },
    'tok-reviewer': {
      uid: 'reviewer_uid',
      email: 'reviewer@sanayee.test',
      email_verified: true,
      name: 'Profile Reviewer',
    },
    'tok-customer': {
      uid: 'customer_uid',
      email: 'customer@sanayee.test',
      email_verified: true,
      name: 'Nour Customer',
    },
    'tok-provider': {
      uid: 'provider_uid',
      email: 'provider@sanayee.test',
      email_verified: true,
      name: 'Hassan Provider',
    },
    'tok-revoked-admin': {
      uid: 'revoked_admin_uid',
      email: 'revoked@sanayee.test',
      email_verified: true,
      name: 'Revoked Admin',
    },
    'tok-suspended-admin': {
      uid: 'suspended_admin_uid',
      email: 'suspended.admin@sanayee.test',
      email_verified: true,
      name: 'Suspended Admin',
    },
    'tok-stale-super': {
      uid: 'stale_super_uid',
      email: 'stale.super@sanayee.test',
      email_verified: true,
      name: 'Stale Super Admin',
    },
    'tok-unverified-admin': {
      uid: 'unverified_admin_uid',
      email: 'unverified.admin@sanayee.test',
      email_verified: false,
      name: 'Unverified Admin',
    },
  };

  const verifier: FirebaseIdTokenVerifier = {
    async verifyIdToken(idToken: string): Promise<VerifiedFirebaseIdToken> {
      const match = tokens[idToken];
      if (!match) {
        const err = new Error('Invalid token') as Error & { code?: string };
        err.code = 'auth/argument-error';
        throw err;
      }
      return match;
    },
  };

  const bearerResolver = createFirebaseBearerActorResolver({ verifier });
  const persistence = new FirestoreProfileReviewPersistenceAdapter({ db: db as never });
  const adminOps = new FirestoreAdminOperationsAdapter({ db: db as never });
  const adminService = new ProfileReviewAdminService({ persistence, adminOps });
  const adminRouter = createAdminRouter(adminService, { resolveActor: bearerResolver });

  const accountService = new FirestoreAccountService({ db: db as never });
  const meRouter = createMeRouter(accountService, { resolveActor: bearerResolver });

  const paymentService = new PaymobPaymentService();

  const app = createApiApp(paymentService, {
    adminRouter,
    meRouter,
    securityOptions: {
      rateLimitOverrides: {
        admin: { windowMs: 60_000, maxPerIdentity: 1000, maxPerIp: 1000 },
        me: { windowMs: 60_000, maxPerIdentity: 1000, maxPerIp: 1000 },
      },
    },
  });

  await withServer(app, async (baseUrl) => {
    const reqApi = async (
      token: string | null,
      method: 'GET' | 'POST',
      urlPath: string,
      body?: Record<string, unknown>,
      extraHeaders: Record<string, string> = {}
    ) => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...extraHeaders,
      };
      if (token !== null) {
        headers.Authorization = `Bearer ${token}`;
      }
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = (await res.json()) as Record<string, unknown>;
      return { status: res.status, json };
    };

    const allAdminEndpoints: Array<{
      method: 'GET' | 'POST';
      path: string;
      body?: Record<string, unknown>;
      minScope: 'PROFILE_REVIEW_ADMIN' | 'ADMIN' | 'SUPER_ADMIN';
    }> = [
      { method: 'GET', path: '/api/admin/profiles', minScope: 'PROFILE_REVIEW_ADMIN' },
      { method: 'GET', path: '/api/admin/profiles/provider_uid', minScope: 'PROFILE_REVIEW_ADMIN' },
      { method: 'GET', path: '/api/admin/overview', minScope: 'ADMIN' },
      { method: 'GET', path: '/api/admin/accounts', minScope: 'ADMIN' },
      { method: 'GET', path: '/api/admin/fees', minScope: 'ADMIN' },
      { method: 'GET', path: '/api/admin/promotions', minScope: 'ADMIN' },
      { method: 'GET', path: '/api/admin/audit-logs', minScope: 'ADMIN' },
      { method: 'GET', path: '/api/admin/shortfalls', minScope: 'ADMIN' },
      { method: 'GET', path: '/api/admin/categories', minScope: 'ADMIN' },
      { method: 'GET', path: '/api/admin/category-requests', minScope: 'ADMIN' },
      { method: 'GET', path: '/api/admin/reclassifications', minScope: 'ADMIN' },
      { method: 'GET', path: '/api/admin/reviews', minScope: 'ADMIN' },
      { method: 'GET', path: '/api/admin/payments/config', minScope: 'ADMIN' },
      { method: 'GET', path: '/api/admin/ownership/founder', minScope: 'ADMIN' },
      {
        method: 'POST',
        path: '/api/admin/settings',
        body: { minTopUpEgp: 25 },
        minScope: 'ADMIN',
      },
      {
        method: 'POST',
        path: '/api/admin/promotions',
        body: {
          userId: 'customer_uid',
          audience: 'CUSTOMER',
          benefitType: 'FREE_MATCH',
          quantity: 1,
          validFrom: '2026-12-15T00:00:00.000Z',
          validTo: '2026-12-30T00:00:00.000Z',
          idempotencyKey: 'rbac-promo-test-1',
        },
        minScope: 'ADMIN',
      },
      { method: 'GET', path: '/api/admin/roles', minScope: 'SUPER_ADMIN' },
      { method: 'GET', path: '/api/admin/roles/search?q=customer', minScope: 'SUPER_ADMIN' },
      {
        method: 'POST',
        path: '/api/admin/roles/assign',
        body: { targetIdentifier: 'customer_uid', targetRole: 'PROFILE_REVIEW_ADMIN' },
        minScope: 'SUPER_ADMIN',
      },
    ];

    // -----------------------------------------------------------------------
    // 1. GUEST (no token + invalid token + forged x-actor headers) -> 401
    // -----------------------------------------------------------------------
    for (const ep of allAdminEndpoints) {
      const noAuth = await reqApi(null, ep.method, ep.path, ep.body, {
        'x-actor-uid': 'founder_uid',
        'x-actor-email': FOUNDER_SUPER_ADMIN_EMAIL,
        'x-actor-email-verified': 'true',
      });
      assert.equal(noAuth.status, 401, `Guest (no token) must get 401 on ${ep.method} ${ep.path}`);

      const badToken = await reqApi('forged-invalid-token', ep.method, ep.path, ep.body);
      assert.equal(
        badToken.status,
        401,
        `Guest (invalid token) must get 401 on ${ep.method} ${ep.path}`
      );
    }
    const guestPending = await reqApi(null, 'GET', '/api/admin/ownership/founder/pending');
    assert.equal(guestPending.status, 401, 'Guest must get 401 on /ownership/founder/pending');

    const guestMe = await reqApi(null, 'GET', '/api/me/state');
    assert.equal(guestMe.status, 401, 'Guest must get 401 on /api/me/state');

    // -----------------------------------------------------------------------
    // 2. CUSTOMER (verified non-admin) -> 403 on ALL admin endpoints
    // -----------------------------------------------------------------------
    for (const ep of allAdminEndpoints) {
      const res = await reqApi('tok-customer', ep.method, ep.path, ep.body);
      assert.equal(res.status, 403, `Customer must get 403 on ${ep.method} ${ep.path}`);
      assert.equal(res.json.ok, false);
    }
    const customerPending = await reqApi('tok-customer', 'GET', '/api/admin/ownership/founder/pending');
    assert.equal(customerPending.status, 200);
    assert.equal(customerPending.json.transfer, null);

    const readMeAdminRole = (json: Record<string, unknown>) => {
      const data = (json.data ?? json) as { account?: { adminRole?: unknown } };
      return data.account?.adminRole ?? null;
    };

    const customerMe = await reqApi('tok-customer', 'GET', '/api/me/state');
    assert.equal(customerMe.status, 200);
    assert.equal(readMeAdminRole(customerMe.json), null);

    // -----------------------------------------------------------------------
    // 3. PROVIDER (verified non-admin) -> 403 on ALL admin endpoints
    // -----------------------------------------------------------------------
    for (const ep of allAdminEndpoints) {
      const res = await reqApi('tok-provider', ep.method, ep.path, ep.body);
      assert.equal(res.status, 403, `Provider must get 403 on ${ep.method} ${ep.path}`);
      assert.equal(res.json.ok, false);
    }
    const providerMe = await reqApi('tok-provider', 'GET', '/api/me/state');
    assert.equal(providerMe.status, 200);
    assert.equal(readMeAdminRole(providerMe.json), null);

    // -----------------------------------------------------------------------
    // 4. UNAUTHORIZED / REVOKED / SUSPENDED / STALE / UNVERIFIED ADMINS -> 403
    // -----------------------------------------------------------------------
    const unauthorizedAdminTokens = [
      ['revoked admin', 'tok-revoked-admin'],
      ['suspended admin', 'tok-suspended-admin'],
      ['stale non-founder SUPER_ADMIN', 'tok-stale-super'],
      ['unverified-email admin', 'tok-unverified-admin'],
    ] as const;

    for (const [label, tok] of unauthorizedAdminTokens) {
      for (const ep of allAdminEndpoints) {
        const res = await reqApi(tok, ep.method, ep.path, ep.body);
        assert.equal(res.status, 403, `${label} must get 403 on ${ep.method} ${ep.path}`);
        assert.equal(res.json.ok, false);
      }
    }

    const revokedMe = await reqApi('tok-revoked-admin', 'GET', '/api/me/state');
    assert.equal(revokedMe.status, 200);
    assert.equal(readMeAdminRole(revokedMe.json), null);

    // -----------------------------------------------------------------------
    // 5A. AUTHORIZED PROFILE_REVIEW_ADMIN -> 200 on profile review ONLY, 403 on full-admin & roles
    // -----------------------------------------------------------------------
    for (const ep of allAdminEndpoints) {
      const res = await reqApi('tok-reviewer', ep.method, ep.path, ep.body);
      if (ep.minScope === 'PROFILE_REVIEW_ADMIN') {
        assert.equal(
          res.status,
          200,
          `PROFILE_REVIEW_ADMIN should get 200 on ${ep.method} ${ep.path}`
        );
      } else {
        assert.equal(
          res.status,
          403,
          `PROFILE_REVIEW_ADMIN must get 403 on ${ep.method} ${ep.path}`
        );
      }
    }
    const reviewerMe = await reqApi('tok-reviewer', 'GET', '/api/me/state');
    assert.equal(reviewerMe.status, 200);
    assert.equal(readMeAdminRole(reviewerMe.json), 'PROFILE_REVIEW_ADMIN');

    // -----------------------------------------------------------------------
    // 5B. AUTHORIZED FULL ADMIN -> 200 on profile review + operational admin, 403 on roles (SUPER_ADMIN only)
    // -----------------------------------------------------------------------
    for (const ep of allAdminEndpoints) {
      if (ep.method === 'POST') continue; // check GET matrix without mutating state for founder test
      const res = await reqApi('tok-full-admin', ep.method, ep.path);
      if (ep.minScope === 'SUPER_ADMIN') {
        assert.equal(res.status, 403, `ADMIN must get 403 on SUPER_ADMIN route ${ep.path}`);
      } else {
        assert.equal(res.status, 200, `ADMIN should get 200 on ${ep.path}`);
      }
    }
    const fullAdminAssign = await reqApi('tok-full-admin', 'POST', '/api/admin/roles/assign', {
      targetIdentifier: 'customer_uid',
      targetRole: 'PROFILE_REVIEW_ADMIN',
    });
    assert.equal(fullAdminAssign.status, 403, 'ADMIN must get 403 on POST /api/admin/roles/assign');

    const fullAdminMe = await reqApi('tok-full-admin', 'GET', '/api/me/state');
    assert.equal(fullAdminMe.status, 200);
    assert.equal(readMeAdminRole(fullAdminMe.json), 'ADMIN');

    // -----------------------------------------------------------------------
    // 5C. AUTHORIZED FOUNDER SUPER_ADMIN -> 200 across all admin + roles + ownership routes
    // -----------------------------------------------------------------------
    for (const ep of allAdminEndpoints) {
      if (ep.method === 'POST') continue;
      const res = await reqApi('tok-founder', ep.method, ep.path);
      assert.equal(res.status, 200, `Founder SUPER_ADMIN should get 200 on ${ep.path}`);
    }
    const founderMe = await reqApi('tok-founder', 'GET', '/api/me/state');
    assert.equal(founderMe.status, 200);
    assert.equal(readMeAdminRole(founderMe.json), 'SUPER_ADMIN');
  });
});
