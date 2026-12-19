import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import type express from 'express';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { createApiApp } from '../../server.ts';
import { PaymobPaymentService } from './paymob.ts';
import { FirestoreAccountService } from './firestoreAccountService.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import {
  isProductionAdminRuntime,
  resolveAdminAuthMode,
  validateAdminRuntimeSecurityConfig,
} from './firebaseAdminAuth.ts';
import { ProfileReviewAdminService } from './profileReviewAdmin.ts';
import { FOUNDER_SUPER_ADMIN_EMAIL, type AdminActorIdentity } from '../domain/profileReview.ts';
import type { ProfileReviewFirestoreClient } from './firestoreProfileReviewAdapter.ts';

const ROOT = process.cwd();
const NOW_ISO = '2026-12-19T12:00:00.000Z';

const FOUNDER_ACTOR: AdminActorIdentity = {
  uid: 'founder_b4',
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

// =============================================================================
// Workstream C2: Safe Firestore Read Reductions (Zero Index Changes)
// =============================================================================

test('Workstream C2: Admin getOverview counts OPEN_SHORTFALL + PARTIALLY_RECOVERED via filtered queries without scanning RECOVERED shortfalls', async () => {
  const baseDb = new IndexValidatingFirestoreEngine();
  const ts = new Date(NOW_ISO);

  baseDb.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: FOUNDER_ACTOR.uid,
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    version: 1,
    transferCount: 0,
    createdAt: ts,
    updatedAt: ts,
  });
  baseDb.seed(`admins/${FOUNDER_ACTOR.uid}`, {
    uid: FOUNDER_ACTOR.uid,
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    assignedBy: 'founder_bootstrap',
    createdAt: ts,
    updatedAt: ts,
  });
  baseDb.seed(`users/${FOUNDER_ACTOR.uid}`, {
    uid: FOUNDER_ACTOR.uid,
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    displayName: 'Founder',
    role: 'ADMIN',
    accountStatus: 'ACTIVE',
    adminRole: 'SUPER_ADMIN',
    emailVerified: true,
    createdAt: ts,
    updatedAt: ts,
  });

  // Seed 2 OPEN_SHORTFALL, 1 PARTIALLY_RECOVERED, and 5 historical RECOVERED shortfalls
  baseDb.seed('reversal_shortfalls/sf_open_1', { status: 'OPEN_SHORTFALL', createdAt: ts, updatedAt: ts });
  baseDb.seed('reversal_shortfalls/sf_open_2', { status: 'OPEN_SHORTFALL', createdAt: ts, updatedAt: ts });
  baseDb.seed('reversal_shortfalls/sf_partial_1', { status: 'PARTIALLY_RECOVERED', createdAt: ts, updatedAt: ts });
  for (let i = 1; i <= 5; i++) {
    baseDb.seed(`reversal_shortfalls/sf_recovered_${i}`, {
      status: 'RECOVERED',
      createdAt: ts,
      updatedAt: ts,
    });
  }

  let unfilteredShortfallScanCount = 0;
  let filteredShortfallQueries = 0;

  const instrumentedDb: ProfileReviewFirestoreClient = {
    doc: (p) => baseDb.doc(p),
    collection: (colPath) => {
      const col = baseDb.collection(colPath);
      if (colPath !== 'reversal_shortfalls') return col;
      return {
        where: (field, op, value) => {
          filteredShortfallQueries += 1;
          return col.where(field, op, value);
        },
        orderBy: (field, dir) => col.orderBy(field, dir),
        limit: (n) => {
          unfilteredShortfallScanCount += 1;
          return col.limit(n);
        },
        get: () => {
          unfilteredShortfallScanCount += 1;
          return col.get();
        },
      };
    },
    runTransaction: (fn) => baseDb.runTransaction(fn),
  };

  const adapter = new FirestoreAdminOperationsAdapter({ db: instrumentedDb });
  const res = await adapter.getOverview({ actor: FOUNDER_ACTOR, nowIso: NOW_ISO });
  assert.equal(res.ok, true);
  if (!res.ok) return;

  assert.equal(res.data.counts.openShortfalls, 3);
  assert.equal(
    unfilteredShortfallScanCount,
    0,
    'getOverview must NOT scan the entire reversal_shortfalls collection'
  );
  assert.equal(
    filteredShortfallQueries,
    2,
    'getOverview should issue exactly 2 single-field filtered count queries (OPEN_SHORTFALL & PARTIALLY_RECOVERED)'
  );
});

test('Workstream C2: FirestoreAccountService.getAccountState reads platform_ownership/founder only once and preserves incomingFounderTransfer', async () => {
  const baseDb = new IndexValidatingFirestoreEngine();
  const ts = new Date(NOW_ISO);
  const expiresAt = new Date(Date.parse(NOW_ISO) + 3_600_000);

  baseDb.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'founder_old',
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    pendingTransferId: 'ft_pending_1',
    version: 1,
    transferCount: 0,
    createdAt: ts,
    updatedAt: ts,
  });
  baseDb.seed('founder_transfers/ft_pending_1', {
    id: 'ft_pending_1',
    fromUid: 'founder_old',
    fromEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    toUid: 'nominee_uid',
    toEmail: 'nominee@sanayee.eg',
    status: 'PENDING',
    reason: 'Handover',
    idempotencyKey: 'idem_ft_1',
    expiresAt,
    createdAt: ts,
    updatedAt: ts,
  });

  let directFounderDocGetCount = 0;
  let txFounderDocGetCount = 0;

  const instrumentedDb: ProfileReviewFirestoreClient = {
    doc: (docPath) => {
      const ref = baseDb.doc(docPath);
      if (docPath !== 'platform_ownership/founder') return ref;
      return {
        ...ref,
        get: async () => {
          directFounderDocGetCount += 1;
          return ref.get();
        },
      };
    },
    collection: (colPath) => baseDb.collection(colPath),
    runTransaction: (fn) =>
      baseDb.runTransaction(async (tx) => {
        const wrappedTx = {
          ...tx,
          get: (ref: Parameters<typeof tx.get>[0]) => {
            if (ref.path === 'platform_ownership/founder') {
              txFounderDocGetCount += 1;
            }
            return tx.get(ref);
          },
        };
        return fn(wrappedTx);
      }),
  };

  const service = new FirestoreAccountService({ db: instrumentedDb });
  const stateRes = await service.getAccountState({
    actor: {
      uid: 'nominee_uid',
      email: 'nominee@sanayee.eg',
      displayName: 'Nominee',
      emailVerified: true,
    },
    nowIso: NOW_ISO,
  });

  assert.equal(stateRes.ok, true);
  if (!stateRes.ok) return;

  assert.equal(stateRes.data.incomingFounderTransfer?.id, 'ft_pending_1');
  assert.equal(stateRes.data.incomingFounderTransfer?.toUid, 'nominee_uid');
  assert.equal(
    txFounderDocGetCount,
    1,
    'Founder ownership doc should be read once inside bootstrapAccount transaction'
  );
  assert.equal(
    directFounderDocGetCount,
    0,
    'getAccountState must NOT perform a duplicate direct read of platform_ownership/founder'
  );
});

// =============================================================================
// Workstream D1 (HIGH-05): Fail-Closed Production Admin Persistence & Auth
// =============================================================================

test('Workstream D1: isProductionAdminRuntime distinguishes production/staging/Cloud Run from local dev and AI Studio preview', () => {
  assert.equal(isProductionAdminRuntime({ NODE_ENV: 'production' }), true);
  assert.equal(isProductionAdminRuntime({ NODE_ENV: 'development', APP_ENV: 'production' }), true);
  assert.equal(isProductionAdminRuntime({ NODE_ENV: 'development', APP_ENV: 'staging' }), true);
  assert.equal(
    isProductionAdminRuntime({
      NODE_ENV: 'development',
      K_SERVICE: 'sanayee-app-prod',
      APP_URL: 'https://sanayee.eg',
    }),
    true
  );

  // Local dev, unit tests, and AI Studio preview containers stay non-production
  assert.equal(isProductionAdminRuntime({ NODE_ENV: 'development' }), false);
  assert.equal(isProductionAdminRuntime({ NODE_ENV: 'test', K_SERVICE: 'sanayee' }), false);
  assert.equal(
    isProductionAdminRuntime({
      NODE_ENV: 'development',
      K_SERVICE: 'ais-preview',
      APP_URL: 'https://ais-dev-abc123.europe-west1.run.app',
    }),
    false
  );
});

test('Workstream D1: validateAdminRuntimeSecurityConfig and resolveAdminAuthMode fail closed under APP_ENV=production and staging', () => {
  assert.throws(
    () =>
      resolveAdminAuthMode({
        NODE_ENV: 'development',
        APP_ENV: 'production',
        ADMIN_AUTH_MODE: 'local_dev',
      }),
    /INSECURE_AUTH_CONFIG/
  );
  assert.throws(
    () =>
      validateAdminRuntimeSecurityConfig({
        NODE_ENV: 'development',
        APP_ENV: 'staging',
        ADMIN_AUTH_MODE: 'firebase',
        ENABLE_FIRESTORE_PERSISTENCE: 'false',
        FIRESTORE_PROJECT_ID: 'proj-1',
        FIRESTORE_DATABASE_ID: 'db-1',
      }),
    /INCOMPLETE_PERSISTENCE_CONFIG/
  );
});

test('Workstream D1: ProfileReviewAdminService throws ADMIN_PERSISTENCE_REQUIRED when requirePersistence=true without adapter', () => {
  assert.throws(
    () => new ProfileReviewAdminService({ requirePersistence: true }),
    /ADMIN_PERSISTENCE_REQUIRED/
  );
  // Local dev / tests without requirePersistence still initialize normally
  const devService = new ProfileReviewAdminService();
  assert.equal(devService.hasPersistentAdapter(), false);
});

test('Workstream D1: createApiApp fails closed (503 PERSISTENCE_REQUIRED) on /api/admin/* when adminRouter is unmounted', async () => {
  const paymobService = new PaymobPaymentService();
  const app = createApiApp(paymobService, {
    requirePersistence: true,
    securityOptions: { isProduction: true, appUrl: 'https://sanayee.eg' },
  });

  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/admin/overview`);
    assert.equal(res.status, 503);
    const body = (await res.json()) as { ok: boolean; code: string };
    assert.equal(body.ok, false);
    assert.equal(body.code, 'PERSISTENCE_REQUIRED');
  });
});

// =============================================================================
// Workstream D2 & D3 (LOW-02, LOW-03): Dockerfile & .env.example Hardening
// =============================================================================

test('Workstream D2: Dockerfile and Dockerfile.webhook do not require a missing package-lock.json and preserve production safety', () => {
  const dockerfile = fs.readFileSync(path.resolve(ROOT, 'Dockerfile'), 'utf8');
  const webhookDockerfile = fs.readFileSync(path.resolve(ROOT, 'Dockerfile.webhook'), 'utf8');

  // Neither Dockerfile should hard-fail on missing package-lock.json
  assert.doesNotMatch(dockerfile, /^COPY package\.json package-lock\.json \.\//m);
  assert.match(dockerfile, /COPY package\.json package-lock\.json\* \.\//);
  assert.match(dockerfile, /if \[ -f package-lock\.json \]/);
  assert.match(dockerfile, /ENV NODE_ENV=production/);
  assert.match(dockerfile, /ENV ENABLE_FIRESTORE_PERSISTENCE=true/);
  assert.match(dockerfile, /ENV ADMIN_AUTH_MODE=firebase/);
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /CMD \["node", "server\.ts"\]/);
  assert.doesNotMatch(dockerfile, /ENV PAYMOB_SANDBOX_MODE=true/);

  assert.doesNotMatch(webhookDockerfile, /^COPY package\.json package-lock\.json \.\//m);
  assert.match(webhookDockerfile, /COPY package\.json package-lock\.json\* \.\//);
  assert.match(webhookDockerfile, /if \[ -f package-lock\.json \]/);
  assert.match(webhookDockerfile, /USER node/);
});

test('Workstream D3: .env.example removes obsolete keys, covers active runtime vars, and separates server secrets from VITE_*', () => {
  const envExample = fs.readFileSync(path.resolve(ROOT, '.env.example'), 'utf8');

  // Obsolete unused keys removed
  assert.doesNotMatch(envExample, /^CRON_SHARED_SECRET=/m);
  assert.doesNotMatch(envExample, /^SUPPORT_EMAIL=/m);

  // Active server & client keys present
  for (const requiredKey of [
    'NODE_ENV',
    'APP_ENV',
    'PORT',
    'APP_URL',
    'CORS_ALLOWED_ORIGINS',
    'WEBHOOK_ONLY_MODE',
    'ADMIN_AUTH_MODE',
    'ENABLE_FIRESTORE_PERSISTENCE',
    'WEBHOOK_STRICT_PERSISTENCE',
    'FIREBASE_AUTH_CHECK_REVOKED',
    'FIRESTORE_PROJECT_ID',
    'FIRESTORE_DATABASE_ID',
    'EXPECTED_FIRESTORE_DATABASE_ID',
    'FIREBASE_STORAGE_BUCKET',
    'PAYMOB_SANDBOX_MODE',
    'PAYMOB_SECRET_KEY',
    'PAYMOB_PUBLIC_KEY',
    'PAYMOB_HMAC_SECRET',
    'MAINTENANCE_OIDC_AUDIENCE',
    'MAINTENANCE_OIDC_SERVICE_ACCOUNT_EMAIL',
    'FOUNDER_BOOTSTRAP_ENABLED',
    'VITE_SUPPORT_EMAIL',
  ]) {
    assert.match(
      envExample,
      new RegExp(`^${requiredKey}=`, 'm'),
      `.env.example missing ${requiredKey}`
    );
  }

  // No secrets leaked in VITE_* or secret keys
  assert.doesNotMatch(envExample, /^VITE_.*(SECRET|KEY|TOKEN)/m);
  assert.match(envExample, /^PAYMOB_SECRET_KEY=$/m);
  assert.match(envExample, /^PAYMOB_HMAC_SECRET=$/m);
  assert.match(envExample, /^FOUNDER_BOOTSTRAP_SECRET=$/m);
});
