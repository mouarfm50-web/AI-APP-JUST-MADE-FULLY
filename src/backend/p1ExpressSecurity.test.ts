/**
 * Phase 3 Regression Test Suite — P1-07 (Express Security Hardening):
 * - Helmet security headers & compatible CSP (API + Webhook-only, prod HSTS vs dev)
 * - Restricted CORS allowlist (allowed origin, rejected unauthorized origin, no wildcard '*')
 * - Route-specific rate limiting (UID-based isolation + IP-layer protection with trust proxy)
 * - Paymob webhook delivery without Origin + preserved HMAC-SHA512 & duplicate idempotency
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import express, { type Express } from 'express';
import { createApiApp, createWebhookOnlyApp } from '../../server.ts';
import {
  buildPaymobWebhookHmacString,
  computeHmacSha512Hex,
  PaymobPaymentService,
  type PaymobRawTransactionObj,
} from './paymob.ts';

const TEST_HMAC = 'P107_SECURITY_TEST_HMAC_SECRET';
const TEST_PAYMOB_ENV: Record<string, string> = {
  PAYMOB_SANDBOX_MODE: 'true',
  PAYMOB_SECRET_KEY: 'egy_sk_test_000000000000',
  PAYMOB_PUBLIC_KEY: 'egy_pk_test_000000000000',
  PAYMOB_HMAC_SECRET: TEST_HMAC,
  PAYMOB_CARD_INTEGRATION_ID: '5900404',
  PAYMOB_CARD_ENABLED: 'true',
  PAYMOB_BASE_URL: 'https://accept.paymob.com',
  APP_URL: 'https://app.sanayee.eg',
};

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

function createSignedPaymobWebhook(overrides: {
  id: number;
  amount_cents: number;
  merchant_order_id: string;
}) {
  const obj: PaymobRawTransactionObj = {
    id: overrides.id,
    amount_cents: overrides.amount_cents,
    created_at: '2026-12-14T12:00:00.000Z',
    currency: 'EGP',
    error_occured: false,
    has_parent_transaction: false,
    integration_id: 5900404,
    is_3d_secure: true,
    is_auth: false,
    is_capture: true,
    is_refunded: false,
    is_standalone_payment: true,
    is_voided: false,
    order: { id: 99100, merchant_order_id: overrides.merchant_order_id },
    owner: 42,
    pending: false,
    source_data: { pan: '1111', sub_type: 'Visa', type: 'card' },
    success: true,
  };
  return {
    body: { type: 'TRANSACTION', obj },
    hmac: computeHmacSha512Hex(buildPaymobWebhookHmacString(obj), TEST_HMAC),
  };
}

test('P1-07A/B: Enforces Helmet security headers, compatible CSP, production HSTS, and strict CORS allowlist (no wildcard)', async () => {
  const paymob = new PaymobPaymentService({ envSource: () => TEST_PAYMOB_ENV });
  const prodApp = createApiApp(paymob, {
    securityOptions: {
      isProduction: true,
      appUrl: 'https://app.sanayee.eg',
    },
  });

  await withServer(prodApp, async (baseUrl) => {
    // 1. Allowed APP_URL origin receives exact ACAO + credentials + Helmet headers + HSTS
    const allowedRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://app.sanayee.eg' },
    });
    assert.equal(allowedRes.status, 200);
    assert.equal(
      allowedRes.headers.get('access-control-allow-origin'),
      'https://app.sanayee.eg'
    );
    assert.equal(allowedRes.headers.get('access-control-allow-credentials'), 'true');
    assert.match(allowedRes.headers.get('vary') ?? '', /Origin/i);
    assert.equal(allowedRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(allowedRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(allowedRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(
      allowedRes.headers.get('cross-origin-opener-policy'),
      'same-origin-allow-popups'
    );
    assert.equal(allowedRes.headers.get('x-powered-by'), null);

    // Production HTTPS enables HSTS
    const hsts = allowedRes.headers.get('strict-transport-security') ?? '';
    assert.match(hsts, /max-age=31536000/i);

    // CSP includes Firebase, Google Fonts, Paymob, object-src 'none', and strict frame-ancestors 'none'
    const csp = allowedRes.headers.get('content-security-policy') ?? '';
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /fonts\.googleapis\.com/);
    assert.match(csp, /fonts\.gstatic\.com/);
    assert.match(csp, /identitytoolkit\.googleapis\.com/);
    assert.match(csp, /firebasestorage\.googleapis\.com/);
    assert.match(csp, /accept\.paymob\.com/);

    // 2. Allowed origin preflight OPTIONS succeeds with 204
    const preflightAllowed = await fetch(`${baseUrl}/api/health`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.sanayee.eg',
        'Access-Control-Request-Method': 'POST',
      },
    });
    assert.equal(preflightAllowed.status, 204);
    assert.equal(
      preflightAllowed.headers.get('access-control-allow-origin'),
      'https://app.sanayee.eg'
    );
    const allowedHeaders = (
      preflightAllowed.headers.get('access-control-allow-headers') ?? ''
    ).toLowerCase();
    assert.equal(
      allowedHeaders.includes('x-founder-bootstrap-secret'),
      false,
      'X-Founder-Bootstrap-Secret must remain excluded from browser CORS allowedHeaders'
    );

    // 3. Unauthorized browser origin is strictly rejected (403, NO ACAO header, NO wildcard '*')
    const evilRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evil-attacker.example' },
    });
    assert.equal(evilRes.status, 403);
    assert.equal(evilRes.headers.get('access-control-allow-origin'), null);
    const evilBody = (await evilRes.json()) as { ok: boolean; code: string };
    assert.equal(evilBody.ok, false);
    assert.equal(evilBody.code, 'CORS_ORIGIN_FORBIDDEN');

    // 4. Localhost dev origin is ALSO rejected in production mode unless explicitly configured
    const devInProdRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'http://localhost:3000' },
    });
    assert.equal(devInProdRes.status, 403);
    assert.equal(devInProdRes.headers.get('access-control-allow-origin'), null);
  });

  // Dev HTTP mode disables HSTS, allows AI Studio Preview iframe embedding, and allows explicit localhost dev origin
  const devApp = createApiApp(paymob, {
    securityOptions: {
      isProduction: false,
      appUrl: 'http://localhost:3000',
    },
  });
  await withServer(devApp, async (baseUrl) => {
    const devRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'http://localhost:3000' },
    });
    assert.equal(devRes.status, 200);
    assert.equal(devRes.headers.get('access-control-allow-origin'), 'http://localhost:3000');
    assert.equal(devRes.headers.get('strict-transport-security'), null);
    assert.equal(devRes.headers.get('x-frame-options'), null);
    const devCsp = devRes.headers.get('content-security-policy') ?? '';
    assert.match(
      devCsp,
      /frame-ancestors 'self' https:\/\/aistudio\.google\.com https:\/\/\*\.usercontent\.goog/
    );
  });

  // AI Studio Preview host (ais-pre-*) also permits AI Studio iframe embedding even if NODE_ENV=production
  const previewApp = createApiApp(paymob, {
    securityOptions: {
      isProduction: true,
      appUrl: 'https://ais-pre-example-12345.europe-west2.run.app',
    },
  });
  await withServer(previewApp, async (baseUrl) => {
    const previewRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get('x-frame-options'), null);
    const previewCsp = previewRes.headers.get('content-security-policy') ?? '';
    assert.match(
      previewCsp,
      /frame-ancestors 'self' https:\/\/aistudio\.google\.com https:\/\/\*\.usercontent\.goog/
    );
  });

  // Webhook-only app enforces strict webhook Helmet headers AND emits HSTS in production
  // EVEN WHEN APP_URL is omitted (matching deploy/cloudrun-webhook.yaml)!
  const webhookOnlyNoAppUrl = createWebhookOnlyApp(paymob, {
    securityOptions: {
      isProduction: true,
      appUrl: '',
    },
  });
  await withServer(webhookOnlyNoAppUrl, async (baseUrl) => {
    const hz = await fetch(`${baseUrl}/healthz`);
    assert.equal(hz.status, 200);
    assert.equal(hz.headers.get('x-frame-options'), 'DENY');
    assert.equal(hz.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(hz.headers.get('referrer-policy'), 'no-referrer');
    assert.match(hz.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.match(
      hz.headers.get('strict-transport-security') ?? '',
      /max-age=31536000;\s*includeSubDomains/i
    );
  });

  // Explicit HTTP appUrl in webhook-only mode disables HSTS for local HTTP verification
  const webhookOnlyHttp = createWebhookOnlyApp(paymob, {
    securityOptions: {
      isProduction: true,
      appUrl: 'http://localhost:8080',
    },
  });
  await withServer(webhookOnlyHttp, async (baseUrl) => {
    const hz = await fetch(`${baseUrl}/healthz`);
    assert.equal(hz.status, 200);
    assert.equal(hz.headers.get('strict-transport-security'), null);
  });
});

test('P1-07C: Enforces route-specific rate limits with authenticated UID isolation + IP ceiling behind trust proxy', async () => {
  const paymob = new PaymobPaymentService({ envSource: () => TEST_PAYMOB_ENV });

  const stubJobs = express.Router();
  stubJobs.get('/mine', (_req, res) => res.status(200).json({ ok: true, route: 'mine' }));
  stubJobs.get('/open', (_req, res) => res.status(200).json({ ok: true, route: 'open' }));
  stubJobs.post('/publish', (_req, res) => res.status(201).json({ ok: true, route: 'publish' }));
  stubJobs.post('/:jobId/accept', (_req, res) => res.status(201).json({ ok: true, route: 'accept' }));
  stubJobs.post('/:jobId/cancel', (_req, res) => res.status(200).json({ ok: true, route: 'cancel' }));
  stubJobs.get('/matches/:matchId/messages', (_req, res) =>
    res.status(200).json({ ok: true, route: 'messages_get' })
  );
  stubJobs.post('/matches/:matchId/messages', (_req, res) =>
    res.status(201).json({ ok: true, route: 'messages_post' })
  );

  const stubMe = express.Router();
  stubMe.get('/state', (_req, res) => res.status(200).json({ ok: true, route: 'me' }));

  const stubAdmin = express.Router();
  stubAdmin.get('/profiles', (_req, res) => res.status(200).json({ ok: true, route: 'admin' }));

  const app = createApiApp(paymob, {
    jobsRouter: stubJobs,
    meRouter: stubMe,
    adminRouter: stubAdmin,
    securityOptions: {
      isProduction: false,
      appUrl: 'http://localhost:3000',
      resolveIdentityUid: (req) => {
        const token = req.headers['x-verified-test-uid'];
        return typeof token === 'string' && token.trim() ? token.trim() : null;
      },
      rateLimitOverrides: {
        jobsMine: { windowMs: 60_000, maxPerIdentity: 2, maxPerIp: 10 },
        jobsOpen: { windowMs: 60_000, maxPerIdentity: 2, maxPerIp: 10 },
        jobsPublish: { windowMs: 60_000, maxPerIdentity: 2, maxPerIp: 5 },
        jobsAccept: { windowMs: 60_000, maxPerIdentity: 2, maxPerIp: 10 },
        jobsCancel: { windowMs: 60_000, maxPerIdentity: 2, maxPerIp: 10 },
        matchMessages: { windowMs: 60_000, maxPerIdentity: 2, maxPerIp: 10 },
        me: { windowMs: 60_000, maxPerIdentity: 2, maxPerIp: 10 },
        admin: { windowMs: 60_000, maxPerIdentity: 2, maxPerIp: 10 },
        paymobIntention: { windowMs: 60_000, maxPerIdentity: 2, maxPerIp: 10 },
      },
    },
  });

  await withServer(app, async (baseUrl) => {
    const sharedClientIp = '198.51.100.10';

    // 1. User A hits per-UID limit (2) on POST /api/jobs/publish
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${baseUrl}/api/jobs/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': sharedClientIp,
          'x-verified-test-uid': 'uid_user_a',
        },
        body: JSON.stringify({}),
      });
      assert.equal(r.status, 201);
    }
    const userABlocked = await fetch(`${baseUrl}/api/jobs/publish`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': sharedClientIp,
        'x-verified-test-uid': 'uid_user_a',
      },
      body: JSON.stringify({}),
    });
    assert.equal(userABlocked.status, 429);
    const blockedBody = (await userABlocked.json()) as { ok: boolean; code: string };
    assert.equal(blockedBody.ok, false);
    assert.equal(blockedBody.code, 'RATE_LIMIT_EXCEEDED');

    // 2. User B on the EXACT SAME IP (NAT/CGNAT) is NOT blocked by User A's UID bucket!
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${baseUrl}/api/jobs/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': sharedClientIp,
          'x-verified-test-uid': 'uid_user_b',
        },
        body: JSON.stringify({}),
      });
      assert.equal(r.status, 201);
    }

    // 3. IP ceiling (maxPerIp = 4) now blocks User C from the SAME forwarded IP (2 from A + 2 from B + 1 blocked A = 5 > 4)
    const userCSameIp = await fetch(`${baseUrl}/api/jobs/publish`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': sharedClientIp,
        'x-verified-test-uid': 'uid_user_c',
      },
      body: JSON.stringify({}),
    });
    assert.equal(userCSameIp.status, 429);

    // 4. User C from a DIFFERENT forwarded IP succeeds (proves trust proxy honors X-Forwarded-For!)
    const userCOtherIp = await fetch(`${baseUrl}/api/jobs/publish`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.55',
        'x-verified-test-uid': 'uid_user_c',
      },
      body: JSON.stringify({}),
    });
    assert.equal(userCOtherIp.status, 201);

    // 5. Verify route-specific limits on /mine, /open, /accept, /cancel, /matches/:id/messages (GET & POST), /me, /admin, and /paymob/intention
    const routeChecks = [
      { method: 'GET', path: '/api/jobs/mine', uid: 'uid_rt_mine' },
      { method: 'GET', path: '/api/jobs/open', uid: 'uid_rt_open' },
      { method: 'POST', path: '/api/jobs/job_1/accept', uid: 'uid_rt_accept' },
      { method: 'POST', path: '/api/jobs/job_1/cancel', uid: 'uid_rt_cancel' },
      { method: 'GET', path: '/api/jobs/matches/job_1/messages', uid: 'uid_rt_msg_get' },
      { method: 'POST', path: '/api/jobs/matches/job_1/messages', uid: 'uid_rt_msg_post' },
      { method: 'GET', path: '/api/me/state', uid: 'uid_rt_me' },
      { method: 'GET', path: '/api/admin/profiles', uid: 'uid_rt_admin' },
      { method: 'POST', path: '/api/payments/paymob/intention', uid: 'uid_rt_paymob' },
    ] as const;

    for (const check of routeChecks) {
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${baseUrl}${check.path}`, {
          method: check.method,
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': '203.0.113.77',
            'x-verified-test-uid': check.uid,
          },
          ...(check.method === 'POST' ? { body: JSON.stringify({}) } : {}),
        });
        assert.notEqual(
          res.status,
          429,
          `Expected request ${i + 1} to ${check.method} ${check.path} not to be rate-limited`
        );
      }
      const third = await fetch(`${baseUrl}${check.path}`, {
        method: check.method,
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.77',
          'x-verified-test-uid': check.uid,
        },
        ...(check.method === 'POST' ? { body: JSON.stringify({}) } : {}),
      });
      assert.equal(
        third.status,
        429,
        `Expected 3rd request to ${check.method} ${check.path} to return 429`
      );
      const thirdJson = (await third.json()) as { code: string };
      assert.equal(thirdJson.code, 'RATE_LIMIT_EXCEEDED');
    }
  });
});

test('P1-07: Paymob webhook succeeds without Origin, is never rate-limited on retries, and preserves HMAC verification + duplicate idempotency', async () => {
  const paymob = new PaymobPaymentService({
    envSource: () => TEST_PAYMOB_ENV,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          id: 'pi_test_p107',
          client_secret: 'egy_csk_test_p107',
          intention_order_id: 99100,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      ),
  });

  // Create a real top-up intention first
  const intention = await paymob.createTopUpIntention({
    userId: 'cust_webhook_p107',
    amountEgp: 100,
    billing: {
      firstName: 'Test',
      lastName: 'User',
      email: 'test@sanayee.eg',
      phoneNumber: '+201001112233',
    },
  });
  assert.equal(intention.ok, true);
  if (!intention.ok) return;
  const paymentId = intention.data.transaction.id;

  const app = createApiApp(paymob, {
    securityOptions: {
      isProduction: true,
      appUrl: 'https://app.sanayee.eg',
      rateLimitOverrides: {
        paymobIntention: { windowMs: 60_000, maxPerIdentity: 1, maxPerIp: 1 },
      },
    },
  });

  await withServer(app, async (baseUrl) => {
    const signed = createSignedPaymobWebhook({
      id: 777001,
      amount_cents: 10_000,
      merchant_order_id: paymentId,
    });

    // 1. Invalid HMAC still strictly rejected with 401
    const badHmacRes = await fetch(`${baseUrl}/api/payments/paymob/webhook?hmac=bad_signature`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signed.body),
    });
    assert.equal(badHmacRes.status, 401);
    const badHmacJson = (await badHmacRes.json()) as { code: string };
    assert.equal(badHmacJson.code, 'INVALID_WEBHOOK_SIGNATURE');

    // 2. First valid server-to-server webhook (NO Origin header) settles and credits once
    const firstRes = await fetch(
      `${baseUrl}/api/payments/paymob/webhook?hmac=${encodeURIComponent(signed.hmac)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signed.body),
      }
    );
    assert.equal(firstRes.status, 200);
    const firstJson = (await firstRes.json()) as {
      ok: boolean;
      credited: boolean;
      duplicate: boolean;
      status: string;
    };
    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.credited, true);
    assert.equal(firstJson.duplicate, false);
    assert.equal(firstJson.status, 'PAID');

    // 3. Rapid repeated Paymob retries NEVER get 429 rate-limited AND remain strictly idempotent (zero double-credit)
    for (let i = 0; i < 6; i++) {
      const retryRes = await fetch(
        `${baseUrl}/api/payments/paymob/webhook?hmac=${encodeURIComponent(signed.hmac)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(signed.body),
        }
      );
      assert.equal(retryRes.status, 200, `Retry #${i + 1} must NOT be blocked by rate limit or CORS`);
      const retryJson = (await retryRes.json()) as {
        ok: boolean;
        credited: boolean;
        duplicate: boolean;
      };
      assert.equal(retryJson.ok, true);
      assert.equal(retryJson.credited, false);
      assert.equal(retryJson.duplicate, true);
    }
  });
});

test('Phase 3 Closure: Paymob read and redirect callback GET endpoints enforce rate limiting while POST /webhook stays exempt', async () => {
  const paymob = new PaymobPaymentService({
    envSource: () => TEST_PAYMOB_ENV,
  });

  const app = createApiApp(paymob, {
    securityOptions: {
      isProduction: true,
      appUrl: 'https://app.sanayee.eg',
      resolveIdentityUid: (req) => {
        const token = req.headers['x-verified-test-uid'];
        return typeof token === 'string' && token.trim() ? token.trim() : null;
      },
      rateLimitOverrides: {
        paymobRead: { windowMs: 60_000, maxPerIdentity: 2, maxPerIp: 20 },
      },
    },
  });

  await withServer(app, async (baseUrl) => {
    const readChecks = [
      { path: '/api/payments/paymob/config', uid: 'uid_pm_cfg', ip: '198.51.100.41' },
      { path: '/api/payments/paymob/status/pay_missing_1', uid: 'uid_pm_status', ip: '198.51.100.42' },
      { path: '/api/payments/paymob/user/uid_pm_user', uid: 'uid_pm_list', ip: '198.51.100.43' },
      { path: '/api/payments/paymob/callback?success=false', uid: 'uid_pm_cb', ip: '198.51.100.44' },
    ];

    for (const check of readChecks) {
      for (let i = 0; i < 2; i++) {
        const okRes = await fetch(`${baseUrl}${check.path}`, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            'X-Forwarded-For': check.ip,
            'x-verified-test-uid': check.uid,
          },
        });
        assert.notEqual(
          okRes.status,
          429,
          `Expected request ${i + 1} to ${check.path} not to be rate-limited`
        );
      }

      const throttled = await fetch(`${baseUrl}${check.path}`, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'X-Forwarded-For': check.ip,
          'x-verified-test-uid': check.uid,
        },
      });
      assert.equal(throttled.status, 429, `Expected 3rd GET ${check.path} to return 429`);
      const body = (await throttled.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'RATE_LIMIT_EXCEEDED');
    }

    // Even after read limits are exhausted, POST /api/payments/paymob/webhook is NEVER rate-limited
    for (let i = 0; i < 5; i++) {
      const whRes = await fetch(`${baseUrl}/api/payments/paymob/webhook?hmac=bad_sig`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.41',
          'x-verified-test-uid': 'uid_pm_cfg',
        },
        body: JSON.stringify({ obj: { id: 123 } }),
      });
      assert.notEqual(whRes.status, 429, `Webhook call #${i + 1} must never receive 429`);
    }
  });
});

