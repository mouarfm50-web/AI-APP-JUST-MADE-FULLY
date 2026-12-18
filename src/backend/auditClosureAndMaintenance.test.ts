/**
 * Comprehensive Regression Suite for Audit Closure (AUD-01 .. AUD-10),
 * Scheduled Maintenance Cloud Scheduler OIDC & Pagination (P1-10),
 * and Founder Bootstrap Fail-Closed Enforcement (P1-11).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { createApiApp } from '../../server.ts';
import { PaymobPaymentService } from './paymob.ts';
import {
  clearMaintenanceJwksCacheForTests,
  createScheduledMaintenanceHandler,
} from './scheduledMaintenance.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { createAdminRouter, ProfileReviewAdminService } from './profileReviewAdmin.ts';
import { createJobsRouter, FirestoreJobService } from './firestoreJobService.ts';
import { createMeRouter, FirestoreAccountService } from './firestoreAccountService.ts';
import { FOUNDER_SUPER_ADMIN_EMAIL } from '../domain/profileReview.ts';
import {
  fetchPublicMarketplaceConfig,
  type AccountApiResult,
} from '../lib/accountClient.ts';
import type { GoogleOidcJwksResponse } from './scheduledMaintenance.ts';

const NOW_ISO = '2026-12-14T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function createSignedOidcJwt(params: {
  privateKey: crypto.KeyObject;
  kid: string;
  payload: Record<string, unknown>;
  alg?: string;
}): string {
  const header = { alg: params.alg ?? 'RS256', typ: 'JWT', kid: params.kid };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(params.payload));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${encodedHeader}.${encodedPayload}`);
  signer.end();
  const signature = signer.sign(params.privateKey);
  return `${encodedHeader}.${encodedPayload}.${base64UrlEncode(signature)}`;
}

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

function seedFullMarketplace(db: IndexValidatingFirestoreEngine) {
  const ts = new Date('2026-12-14T00:00:00.000Z');

  // Founder SUPER_ADMIN
  db.seed('users/founder_uid', {
    uid: 'founder_uid',
    displayName: 'Founder Admin',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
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
    isFounder: true,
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

  // Scoped PROFILE_REVIEW_ADMIN
  db.seed('users/reviewer_uid', {
    uid: 'reviewer_uid',
    displayName: 'Profile Reviewer',
    email: 'reviewer@sanayee.test',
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
    isFounder: false,
    grantedAt: ts,
    updatedAt: ts,
  });

  // Customer (also used as non-admin nominee for AUD-04)
  db.seed('users/cust_aud_1', {
    uid: 'cust_aud_1',
    displayName: 'Salma Customer',
    email: 'salma@sanayee.test',
    emailVerified: true,
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/cust_aud_1/private/info', {
    uid: 'cust_aud_1',
    email: 'salma@sanayee.test',
    phone: '+201001112233',
    updatedAt: ts,
  });
  db.seed('wallets/cust_aud_1', {
    ownerId: 'cust_aud_1',
    currency: 'EGP',
    bookBalance: 200,
    reservedBalance: 0,
    availableBalance: 200,
    updatedAt: ts,
  });

  // Provider
  db.seed('users/prov_aud_1', {
    uid: 'prov_aud_1',
    displayName: 'Hassan Plumber',
    email: 'hassan@sanayee.test',
    role: 'PROVIDER',
    providerType: 'INDIVIDUAL',
    activityType: 'SERVICES',
    kycStatus: 'APPROVED',
    profileReviewStatus: 'APPROVED',
    accountStatus: 'ACTIVE',
    isAvailable: true,
    lat: 29.9602,
    lng: 31.2569,
    customMatchRadiusMeters: 5000,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/prov_aud_1/private/info', {
    uid: 'prov_aud_1',
    email: 'hassan@sanayee.test',
    phone: '+201009998877',
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: [],
    workRegionIds: ['reg_maadi'],
    updatedAt: ts,
  });
  db.seed('wallets/prov_aud_1', {
    ownerId: 'prov_aud_1',
    currency: 'EGP',
    bookBalance: 200,
    reservedBalance: 0,
    availableBalance: 200,
    updatedAt: ts,
  });

  db.seed('platform_settings/global', {
    jobOpenWindowMinutes: 15,
    communicationWindowHours: 48,
    defaultCustomerFeeEgp: 20,
    defaultProviderFeeEgp: 20,
    updatedAt: ts,
  });
}

// =============================================================================
// 1. P1-10: Cloud Scheduler OIDC RS256 JWKS Verification
// =============================================================================

test('P1-10: Scheduled maintenance OIDC handler verifies RS256 Google JWT via JWKS and fails closed on every invalid condition', async () => {
  clearMaintenanceJwksCacheForTests();
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, string>;
  const kid = 'google-test-kid-1';
  const jwksResponse: GoogleOidcJwksResponse = {
    keys: [{ kty: jwk.kty || 'RSA', n: jwk.n, e: jwk.e, kid, alg: 'RS256', use: 'sig' }],
  };

  const AUDIENCE = 'https://sanayee-app.run.app/api/internal/maintenance/run';
  const SA_EMAIL = 'sanayee-maintenance@sanayee-prod.iam.gserviceaccount.com';

  let lastExecutedInput: Record<string, unknown> | null = null;
  let envConfig: Record<string, string | undefined> = {
    MAINTENANCE_OIDC_AUDIENCE: AUDIENCE,
    MAINTENANCE_OIDC_SERVICE_ACCOUNT_EMAIL: SA_EMAIL,
  };

  const handler = createScheduledMaintenanceHandler({
    executeMaintenance: async (input) => {
      lastExecutedInput = input as unknown as Record<string, unknown>;
      return {
        ok: true,
        httpStatus: 200,
        data: {
          expiredJobsCount: 1,
          expiredPromotionsCount: 2,
          hasMore: false,
          schedulerEmail: input.schedulerEmail,
        },
      };
    },
    envSource: () => envConfig,
    jwksFetcher: async () => jwksResponse,
    nowMs: () => NOW_MS,
  });

  const app = createApiApp(new PaymobPaymentService(), {
    internalMaintenanceHandler: handler,
  });

  await withServer(app, async (baseUrl) => {
    const endpoint = `${baseUrl}/api/internal/maintenance/run`;

    // 1. Missing Authorization header -> 401 UNAUTHENTICATED
    const missingAuth = await fetch(endpoint, { method: 'POST' });
    assert.equal(missingAuth.status, 401);
    assert.equal((await missingAuth.json()).code, 'UNAUTHENTICATED');

    // 2. Valid RS256 Google OIDC JWT -> 200 OK
    const nowSec = Math.floor(NOW_MS / 1000);
    const validToken = createSignedOidcJwt({
      privateKey,
      kid,
      payload: {
        iss: 'https://accounts.google.com',
        aud: AUDIENCE,
        email: SA_EMAIL,
        email_verified: true,
        sub: '1049203948102938',
        iat: nowSec - 60,
        exp: nowSec + 300,
      },
    });
    const okRes = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${validToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ batchLimit: 25 }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.schedulerEmail, SA_EMAIL);
    assert.equal(lastExecutedInput?.batchLimit, 25);

    // 3. Expired token -> 401 OIDC_TOKEN_EXPIRED
    const expiredToken = createSignedOidcJwt({
      privateKey,
      kid,
      payload: {
        iss: 'https://accounts.google.com',
        aud: AUDIENCE,
        email: SA_EMAIL,
        email_verified: true,
        exp: nowSec - 600,
      },
    });
    const expRes = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    assert.equal(expRes.status, 401);
    assert.equal((await expRes.json()).code, 'OIDC_TOKEN_EXPIRED');

    // 4. Wrong audience -> 401 INVALID_OIDC_AUDIENCE
    const wrongAudToken = createSignedOidcJwt({
      privateKey,
      kid,
      payload: {
        iss: 'https://accounts.google.com',
        aud: 'https://wrong-service.run.app/api/internal/maintenance/run',
        email: SA_EMAIL,
        email_verified: true,
        exp: nowSec + 300,
      },
    });
    const audRes = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${wrongAudToken}` },
    });
    assert.equal(audRes.status, 401);
    assert.equal((await audRes.json()).code, 'INVALID_OIDC_AUDIENCE');

    // 5. Wrong service account email -> 403 FORBIDDEN_OIDC_CALLER
    const wrongEmailToken = createSignedOidcJwt({
      privateKey,
      kid,
      payload: {
        iss: 'https://accounts.google.com',
        aud: AUDIENCE,
        email: 'attacker@other-project.iam.gserviceaccount.com',
        email_verified: true,
        exp: nowSec + 300,
      },
    });
    const emailRes = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${wrongEmailToken}` },
    });
    assert.equal(emailRes.status, 403);
    assert.equal((await emailRes.json()).code, 'FORBIDDEN_OIDC_CALLER');

    // 6. Unverified email -> 403 FORBIDDEN_OIDC_CALLER
    const unverifiedToken = createSignedOidcJwt({
      privateKey,
      kid,
      payload: {
        iss: 'https://accounts.google.com',
        aud: AUDIENCE,
        email: SA_EMAIL,
        email_verified: false,
        exp: nowSec + 300,
      },
    });
    const unverifiedRes = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${unverifiedToken}` },
    });
    assert.equal(unverifiedRes.status, 403);
    assert.equal((await unverifiedRes.json()).code, 'FORBIDDEN_OIDC_CALLER');

    // 7. Tampered signature -> 401 INVALID_OIDC_SIGNATURE
    const tamperedToken = `${validToken.slice(0, -4)}AAAA`;
    const tamperedRes = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tamperedToken}` },
    });
    assert.equal(tamperedRes.status, 401);
    assert.equal((await tamperedRes.json()).code, 'INVALID_OIDC_SIGNATURE');

    // 8. Missing OIDC env config -> 503 MAINTENANCE_OIDC_MISCONFIGURED
    envConfig = {};
    const misconfigRes = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(misconfigRes.status, 503);
    assert.equal((await misconfigRes.json()).code, 'MAINTENANCE_OIDC_MISCONFIGURED');
  });
});

// =============================================================================
// 2. P1-10: Durable Cursor Pagination + Earmarked Promo Release on Expiry
// =============================================================================

test('P1-10: runScheduledMaintenance paginates expired jobs & promotions with cursors and releases earmarked customer gift credits', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedFullMarketplace(db);

  const pastExpiry = new Date(Date.now() - 3_600_000);
  const futureValidTo = new Date(Date.now() + 7 * 86_400_000);
  const pastValidFrom = new Date(Date.now() - 14 * 86_400_000);

  // Seed 1 customer wallet with 40 EGP reserved across 2 cash jobs (20 EGP each)
  db.seed('wallets/cust_aud_1', {
    ownerId: 'cust_aud_1',
    currency: 'EGP',
    bookBalance: 200,
    reservedBalance: 40,
    availableBalance: 160,
    updatedAt: pastValidFrom,
  });

  // Seed an active customer free-match credit earmarked to job_exp_3 (zero-cash reservation)
  db.seed('promotions/promo_earmarked_live', {
    id: 'promo_earmarked_live',
    targetUserId: 'cust_aud_1',
    audience: 'CUSTOMER',
    benefitType: 'FREE_MATCH',
    status: 'ACTIVE',
    validFrom: pastValidFrom,
    validTo: futureValidTo,
    earmarkedJobId: 'job_exp_3',
    earmarkedAt: pastValidFrom,
    createdAt: pastValidFrom,
    updatedAt: pastValidFrom,
  });

  // Seed 3 expired OPEN jobs
  for (const [idx, jobId] of ['job_exp_1', 'job_exp_2', 'job_exp_3'].entries()) {
    const isPromoJob = jobId === 'job_exp_3';
    db.seed(`jobs/${jobId}`, {
      id: jobId,
      customerId: 'cust_aud_1',
      craftId: 'cat_plumbing',
      activityType: 'SERVICES',
      regionId: 'reg_maadi',
      title: `Expired job ${idx + 1}`,
      description: 'Test expiry pagination',
      status: 'OPEN',
      grossCustomerFeeEgp: 20,
      customerFeeEgp: isPromoJob ? 0 : 20,
      customerDiscountEgp: isPromoJob ? 20 : 0,
      customerPromotionId: isPromoJob ? 'promo_earmarked_live' : null,
      customerReservationId: jobId,
      expiresAt: new Date(pastExpiry.getTime() + idx * 1000),
      createdAt: pastValidFrom,
      updatedAt: pastValidFrom,
    });
    db.seed(`job_reservations/${jobId}`, {
      id: jobId,
      customerId: 'cust_aud_1',
      jobId,
      grossFeeEgp: 20,
      reservedAmountEgp: isPromoJob ? 0 : 20,
      promotionCreditId: isPromoJob ? 'promo_earmarked_live' : null,
      promotionCoverageEgp: isPromoJob ? 20 : 0,
      status: 'ACTIVE',
      createdAt: pastValidFrom,
      updatedAt: pastValidFrom,
    });
  }

  // Seed 3 expired ACTIVE promotions
  for (const [idx, promoId] of ['promo_exp_1', 'promo_exp_2', 'promo_exp_3'].entries()) {
    db.seed(`promotions/${promoId}`, {
      id: promoId,
      targetUserId: 'prov_aud_1',
      audience: 'PROVIDER',
      benefitType: 'FREE_MATCH',
      status: 'ACTIVE',
      validFrom: pastValidFrom,
      validTo: new Date(pastExpiry.getTime() + idx * 1000),
      earmarkedJobId: null,
      createdAt: pastValidFrom,
      updatedAt: pastValidFrom,
    });
  }

  const adapter = new FirestoreAdminOperationsAdapter({ db });

  // Page 1: batchLimit = 2
  const page1 = await adapter.runScheduledMaintenance({
    schedulerEmail: 'scheduler@sanayee.iam.gserviceaccount.com',
    batchLimit: 2,
  });
  assert.equal(page1.ok, true);
  if (!page1.ok) return;
  assert.equal(page1.data.expiredJobsCount, 2);
  assert.equal(page1.data.expiredCreditsCount, 2);
  assert.equal(page1.data.hasMore, true);
  assert.ok(page1.data.nextCursorJob);
  assert.ok(page1.data.nextCursorPromo);

  // Page 2: resume from durable cursors
  const page2 = await adapter.runScheduledMaintenance({
    schedulerEmail: 'scheduler@sanayee.iam.gserviceaccount.com',
    batchLimit: 2,
    cursorJobId: page1.data.nextCursorJob ?? undefined,
    cursorPromoId: page1.data.nextCursorPromo ?? undefined,
  });
  assert.equal(page2.ok, true);
  if (!page2.ok) return;
  assert.equal(page2.data.expiredJobsCount, 1);
  assert.equal(page2.data.expiredCreditsCount, 1);
  assert.equal(page2.data.hasMore, false);

  // Verify ALL 3 jobs are EXPIRED, wallet reservedBalance returned to 0, and earmarked promo released!
  for (const jobId of ['job_exp_1', 'job_exp_2', 'job_exp_3']) {
    assert.equal(db.readRaw(`jobs/${jobId}`)?.status, 'EXPIRED');
  }
  const walletAfter = db.readRaw('wallets/cust_aud_1');
  assert.equal(walletAfter?.reservedBalance, 0);
  assert.equal(walletAfter?.availableBalance, 200);
  const releasedPromo = db.readRaw('promotions/promo_earmarked_live');
  assert.equal(releasedPromo?.status, 'ACTIVE');
  assert.equal(releasedPromo?.earmarkedJobId, null);

  for (const promoId of ['promo_exp_1', 'promo_exp_2', 'promo_exp_3']) {
    assert.equal(db.readRaw(`promotions/${promoId}`)?.status, 'EXPIRED');
  }
});

// =============================================================================
// 3. AUD-01 + AUD-06: JSON Fail-Closed Routes, Config Defaults & Client HTML Guard
// =============================================================================

test('AUD-01 & AUD-06: Unmounted /api/me & /api/jobs return JSON 503, unknown /api/* returns JSON 404, /api/marketplace/config returns unified 20/20/15/24/5 defaults, and client rejects HTML 200', async () => {
  const app = createApiApp(new PaymobPaymentService());

  await withServer(app, async (baseUrl) => {
    const meRes = await fetch(`${baseUrl}/api/me/state`);
    assert.equal(meRes.status, 503);
    assert.ok((meRes.headers.get('content-type') ?? '').includes('application/json'));
    assert.equal((await meRes.json()).code, 'PERSISTENCE_REQUIRED');

    const jobsRes = await fetch(`${baseUrl}/api/jobs/open`);
    assert.equal(jobsRes.status, 503);
    assert.equal((await jobsRes.json()).code, 'PERSISTENCE_REQUIRED');

    const maintRes = await fetch(`${baseUrl}/api/internal/maintenance/run`, { method: 'POST' });
    assert.equal(maintRes.status, 503);
    assert.equal((await maintRes.json()).code, 'PERSISTENCE_REQUIRED');

    const notFoundRes = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(notFoundRes.status, 404);
    assert.ok((notFoundRes.headers.get('content-type') ?? '').includes('application/json'));
    assert.equal((await notFoundRes.json()).code, 'NOT_FOUND');

    const cfgRes = await fetch(`${baseUrl}/api/marketplace/config`);
    assert.equal(cfgRes.status, 200);
    const cfgBody = await cfgRes.json();
    assert.equal(cfgBody.ok, true);
    assert.equal(cfgBody.data.settings.defaultCustomerFeeEgp, 20);
    assert.equal(cfgBody.data.settings.defaultProviderFeeEgp, 20);
    assert.equal(cfgBody.data.settings.jobOpenWindowMinutes, 15);
    assert.equal(cfgBody.data.settings.communicationWindowHours, 24);
    assert.equal(cfgBody.data.settings.minTopUpEgp, 5);
  });

  // Frontend clients must fail closed when a proxy/SPA returns HTTP 200 text/html
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response('<!doctype html><html><body>SPA</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })) as typeof fetch;
  try {
    const htmlConfig: AccountApiResult<unknown> = await fetchPublicMarketplaceConfig();
    assert.equal(htmlConfig.ok, false);
    if (!htmlConfig.ok) {
      assert.equal(htmlConfig.code, 'INVALID_SERVER_RESPONSE');
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// =============================================================================
// 4. AUD-02, AUD-03, AUD-04, AUD-05: Full Integrated Cloud App Flow
// =============================================================================

test('AUD-02..AUD-05: RBAC admin READs, nominee Founder Transfer pending visibility, drafts, reviews, category requests, services, and reclassifications work end-to-end', async () => {
  const db = new IndexValidatingFirestoreEngine();
  seedFullMarketplace(db);

  const actors: Record<string, { uid: string; email: string; emailVerified: boolean }> = {
    founder: { uid: 'founder_uid', email: FOUNDER_SUPER_ADMIN_EMAIL, emailVerified: true },
    reviewer: { uid: 'reviewer_uid', email: 'reviewer@sanayee.test', emailVerified: true },
    customer: { uid: 'cust_aud_1', email: 'salma@sanayee.test', emailVerified: true },
    provider: { uid: 'prov_aud_1', email: 'hassan@sanayee.test', emailVerified: true },
  };

  const resolveActor = (req: express.Request) => {
    const key = String(req.headers['x-test-actor'] ?? '');
    const actor = actors[key];
    if (!actor) {
      const err = Object.assign(new Error('Unauthenticated'), {
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
      });
      throw err;
    }
    return actor;
  };

  const prAdapter = new FirestoreProfileReviewPersistenceAdapter({
    db,
    lookupTargetAuthUser: async (uid) => {
      const found = Object.values(actors).find((a) => a.uid === uid);
      return found
        ? { uid: found.uid, email: found.email, emailVerified: found.emailVerified, disabled: false }
        : null;
    },
  });
  const adminService = new ProfileReviewAdminService({ persistence: prAdapter });
  const jobService = new FirestoreJobService({ db });
  const accountService = new FirestoreAccountService({ db });

  const app = createApiApp(new PaymobPaymentService(), {
    adminRouter: createAdminRouter(adminService, { resolveActor }),
    jobsRouter: createJobsRouter(jobService, { resolveActor }),
    meRouter: createMeRouter(accountService, { resolveActor }),
    marketplaceConfigProvider: () => accountService.getPublicMarketplaceConfig(),
  });

  await withServer(app, async (baseUrl) => {
    const call = async (
      actorKey: keyof typeof actors,
      method: string,
      urlPath: string,
      body?: Record<string, unknown>,
      extraHeaders?: Record<string, string>
    ) => {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: {
          'x-test-actor': actorKey,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(extraHeaders ?? {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json() };
    };

    // --- AUD-02 & AUD-03: SUPER_ADMIN reads succeed; PROFILE_REVIEW_ADMIN is 403 ---
    for (const readPath of [
      '/api/admin/overview',
      '/api/admin/accounts',
      '/api/admin/fees',
      '/api/admin/audit-logs',
      '/api/admin/promotions',
      '/api/admin/shortfalls',
      '/api/admin/categories',
      '/api/admin/category-requests',
      '/api/admin/reclassifications',
      '/api/admin/reviews',
      '/api/admin/roles',
      '/api/admin/roles/search?q=hassan',
    ]) {
      const okRes = await call('founder', 'GET', readPath);
      assert.equal(okRes.status, 200, `Expected 200 for founder on ${readPath}, got ${okRes.status}`);
      assert.equal(okRes.json.ok, true);
    }

    for (const forbiddenPath of [
      '/api/admin/overview',
      '/api/admin/fees',
      '/api/admin/promotions',
      '/api/admin/shortfalls',
      '/api/admin/roles',
    ]) {
      const denyRes = await call('reviewer', 'GET', forbiddenPath);
      assert.equal(
        denyRes.status,
        403,
        `Expected 403 for PROFILE_REVIEW_ADMIN on ${forbiddenPath}, got ${denyRes.status}`
      );
    }

    // --- AUD-04: Founder initiates transfer to non-admin customer; nominee sees pending transfer ---
    const initTransfer = await call(
      'founder',
      'POST',
      '/api/admin/ownership/founder/transfer/initiate',
      {
        targetUid: 'cust_aud_1',
        idempotencyKey: 'ft_aud04_1',
        reason: 'Handing over founder ownership after verification.',
      },
      { 'X-Idempotency-Key': 'ft_aud04_1' }
    );
    assert.equal(initTransfer.status, 201, JSON.stringify(initTransfer.json));

    const nomineePending = await call('customer', 'GET', '/api/admin/ownership/founder/pending');
    assert.equal(nomineePending.status, 200);
    assert.equal(nomineePending.json.transfer?.toUid, 'cust_aud_1');

    const nomineeState = await call('customer', 'GET', '/api/me/state');
    assert.equal(nomineeState.status, 200);
    assert.equal(nomineeState.json.data?.incomingFounderTransfer?.toUid, 'cust_aud_1');

    // Cancel transfer so founder remains founder for subsequent admin assertions
    const cancelTransfer = await call(
      'founder',
      'POST',
      '/api/admin/ownership/founder/transfer/cancel',
      {
        transferId: initTransfer.json.transfer.id,
        reason: 'Resetting test transfer',
      }
    );
    assert.equal(cancelTransfer.status, 200);

    // --- AUD-05A: Drafts save -> delete -> publish from draft -> accept -> review -> moderate ---
    const draft1 = await call('customer', 'POST', '/api/jobs/drafts', {
      craftId: 'cat_plumbing',
      activityType: 'SERVICES',
      regionId: 'reg_maadi',
      title: 'Fix kitchen sink leak',
      description: 'Pipe leaking under sink',
      lat: 29.9602,
      lng: 31.2569,
    });
    assert.equal(draft1.status, 201);
    const draft1Id = draft1.json.job.id as string;

    const draft2 = await call('customer', 'POST', '/api/jobs/drafts', {
      craftId: 'cat_plumbing',
      activityType: 'SERVICES',
      regionId: 'reg_maadi',
      title: 'Disposable draft',
      description: 'Will be deleted',
    });
    assert.equal(draft2.status, 201);
    const delDraft2 = await call('customer', 'DELETE', `/api/jobs/${draft2.json.job.id}/draft`);
    assert.equal(delDraft2.status, 200);
    assert.equal(db.readRaw(`jobs/${draft2.json.job.id}`)?.status, 'DELETED');

    const published = await call(
      'customer',
      'POST',
      '/api/jobs/publish',
      {
        draftJobId: draft1Id,
        craftId: 'cat_plumbing',
        activityType: 'SERVICES',
        regionId: 'reg_maadi',
        title: 'Fix kitchen sink leak',
        description: 'Pipe leaking under sink',
        lat: 29.9602,
        lng: 31.2569,
      },
      { 'X-Idempotency-Key': 'pub_aud05_1' }
    );
    assert.equal(published.status, 201);
    assert.equal(published.json.job.id, draft1Id);
    assert.equal(published.json.job.status, 'OPEN');

    const accepted = await call('provider', 'POST', `/api/jobs/${draft1Id}/accept`);
    assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
    const matchId = (accepted.json.matchId ?? accepted.json.match?.id) as string;
    assert.ok(matchId, JSON.stringify(accepted.json));

    const reviewRes = await call('customer', 'POST', `/api/jobs/matches/${matchId}/review`, {
      rating: 5,
      comment: 'Fast and clean plumbing fix.',
    });
    assert.equal(reviewRes.status, 201);
    const reviewId = reviewRes.json.review.id as string;

    const hideRes = await call('founder', 'POST', `/api/admin/reviews/${reviewId}/visibility`, {
      hide: true,
      moderationNote: 'Moderation check',
    });
    assert.equal(hideRes.status, 200);
    assert.equal(hideRes.json.review.isHidden, true);

    // --- AUD-05B: Provider category request + service toggle + Admin decision ---
    const catReq = await call('provider', 'POST', '/api/me/category-requests', {
      requestType: 'ADD_SECONDARY',
      targetCategoryId: 'cat_electrical',
      reason: 'Licensed for residential electrical repairs as well.',
    });
    assert.equal(catReq.status, 201, JSON.stringify(catReq.json));
    const catReqId = catReq.json.data.request.id as string;

    const catDecide = await call(
      'founder',
      'POST',
      `/api/admin/category-requests/${catReqId}/decision`,
      { approve: true, adminNote: 'Approved' }
    );
    assert.equal(catDecide.status, 200, JSON.stringify(catDecide.json));
    assert.equal(catDecide.json.request.status, 'APPROVED');

    const svcToggle = await call('provider', 'PATCH', '/api/me/services/srv_custom_1', {
      isActive: true,
      titleAr: 'إصلاح تسربات المياه',
      titleEn: 'Leak Repair',
      categoryId: 'cat_plumbing',
      activityType: 'SERVICES',
    });
    assert.equal(svcToggle.status, 200, JSON.stringify(svcToggle.json));
    assert.equal(svcToggle.json.data.service.isActive, true);

    // --- AUD-05C: Admin category config update + Reclassification lifecycle ---
    const catUpdate = await call('founder', 'POST', '/api/admin/categories/cat_plumbing', {
      isActive: true,
      openWindowMinutes: 20,
    });
    assert.equal(catUpdate.status, 200, JSON.stringify(catUpdate.json));
    assert.equal(catUpdate.json.category.openWindowMinutes, 20);

    const reclassInit = await call('founder', 'POST', '/api/admin/reclassifications/initiate', {
      providerId: 'prov_aud_1',
      targetProviderType: 'SERVICE_PROVIDER',
      targetActivityType: 'SERVICES',
      reason: 'Operates a physical workshop location.',
    });
    assert.equal(reclassInit.status, 201, JSON.stringify(reclassInit.json));
    const reclassId = reclassInit.json.request.id as string;

    const reclassResp = await call('provider', 'POST', `/api/me/reclassifications/${reclassId}/respond`, {
      accept: true,
    });
    assert.equal(reclassResp.status, 200, JSON.stringify(reclassResp.json));
    assert.equal(reclassResp.json.data.request.status, 'APPROVED');
  });
});

// =============================================================================
// 5. AUD-07, AUD-09, AUD-10: Structural Security Guards on firebase.ts & App.tsx
// =============================================================================

test('AUD-07, AUD-09, AUD-10: src/lib/firebase.ts has ZERO client Firestore writes/bootstrap probes and App.tsx exposes global founder transfer banner', () => {
  const firebaseSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/lib/firebase.ts'),
    'utf8'
  );
  const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');

  for (const forbiddenSymbol of [
    'addDoc',
    'setDoc',
    'updateDoc',
    'deleteDoc',
    'writeBatch',
    'testFirestoreConnection',
    'syncSignedInUserProfile',
    'saveJobToFirestore',
    'createPaymentIntentInFirestore',
    'updateWalletBalanceInFirestore',
  ]) {
    assert.equal(
      firebaseSource.includes(forbiddenSymbol),
      false,
      `src/lib/firebase.ts must NOT contain legacy client Firestore write/probe symbol "${forbiddenSymbol}"`
    );
  }

  assert.equal(
    appSource.includes('testFirestoreConnection'),
    false,
    'src/App.tsx must NOT invoke unauthenticated startup testFirestoreConnection()'
  );
  assert.ok(
    appSource.includes('global-founder-transfer-banner'),
    'src/App.tsx must render global-founder-transfer-banner for incoming founder nominations (AUD-04)'
  );
});
