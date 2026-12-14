import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApiApp, createWebhookOnlyApp } from '../../server.ts';
import { PaymobPaymentService } from './paymob.ts';
import {
  createAdminRouter,
  ProfileReviewAdminService,
} from './profileReviewAdmin.ts';
import {
  createFirebaseAdminIdTokenVerifier,
  createFirebaseBearerActorResolver,
  resolveAdminAuthMode,
  validateAdminRuntimeSecurityConfig,
  type FirebaseIdTokenVerifier,
  type VerifiedFirebaseIdToken,
} from './firebaseAdminAuth.ts';
import {
  createLazyProfileReviewFirestoreAdapterFromEnv,
  FirestoreProfileReviewPersistenceAdapter,
  toFirestoreAdminRecordDoc,
  toFirestoreAdminRoleHistoryDoc,
  toFirestoreAuditLogDoc,
  toFirestoreProfileReviewNoteDoc,
  toFirestoreProfileReviewRecordDoc,
  type FirestoreQueryLike,
  type FirestoreQuerySnapshotLike,
  type ProfileReviewFirestoreClient,
} from './firestoreProfileReviewAdapter.ts';
import type {
  FirestoreDocRefLike,
  FirestoreDocSnapshotLike,
  FirestoreTransactionLike,
} from './firestorePaymobAdapter.ts';

/**
 * Strict in-memory transactional Firestore simulator for deterministic unit tests:
 * - Enforces Firestore's "all reads before any writes" transaction invariant.
 * - Serializes commits with snapshot isolation so concurrent review races behave like real Firestore.
 * - Supports injected commit failures to verify atomic rollback (zero partial writes).
 * - Supports collection `where('==' | 'in')`, `orderBy`, and `limit` queries.
 */
class MockProfileReviewFirestore implements ProfileReviewFirestoreClient {
  readonly store = new Map<string, Record<string, unknown>>();
  txAttempts = 0;
  writeCount = 0;
  failNextCommitMessage: string | null = null;
  private commitChain: Promise<void> = Promise.resolve();

  private cloneDoc(doc: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(doc)) {
      if (v instanceof Date) {
        out[k] = new Date(v.getTime());
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = this.cloneDoc(v as Record<string, unknown>);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  seed(docPath: string, data: Record<string, unknown>): void {
    this.store.set(docPath, this.cloneDoc(data));
  }

  readRaw(docPath: string): Record<string, unknown> | undefined {
    const found = this.store.get(docPath);
    return found ? this.cloneDoc(found) : undefined;
  }

  listCollectionRaw(collectionPath: string): Array<{ id: string; data: Record<string, unknown> }> {
    const prefix = `${collectionPath}/`;
    const out: Array<{ id: string; data: Record<string, unknown> }> = [];
    for (const [docPath, data] of this.store.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const remainder = docPath.slice(prefix.length);
      if (remainder.includes('/')) continue; // Direct children only
      out.push({ id: remainder, data: this.cloneDoc(data) });
    }
    return out;
  }

  doc(documentPath: string): FirestoreDocRefLike {
    const parts = documentPath.split('/').filter(Boolean);
    const id = parts[parts.length - 1] ?? '';
    return {
      id,
      path: documentPath,
      get: async (): Promise<FirestoreDocSnapshotLike> => {
        const existing = this.store.get(documentPath);
        return {
          exists: Boolean(existing),
          id,
          data: () => (existing ? this.cloneDoc(existing) : undefined),
        };
      },
      set: async (data: Record<string, unknown>, options?: { merge?: boolean }) => {
        const prev = options?.merge ? this.store.get(documentPath) ?? {} : {};
        this.store.set(documentPath, this.cloneDoc({ ...prev, ...data }));
        this.writeCount += 1;
      },
    };
  }

  collection(collectionPath: string): FirestoreQueryLike {
    const filters: Array<{
      field: string;
      op: '==' | 'in' | '<=' | '>=' | '<' | '>';
      value: unknown;
    }> = [];
    let orderField: string | null = null;
    let orderDir: 'asc' | 'desc' = 'asc';
    let limitCount: number | null = null;

    const queryObj: FirestoreQueryLike = {
      where: (fieldPath, opStr, value) => {
        filters.push({ field: fieldPath, op: opStr, value });
        return queryObj;
      },
      orderBy: (fieldPath, directionStr = 'asc') => {
        orderField = fieldPath;
        orderDir = directionStr;
        return queryObj;
      },
      limit: (n) => {
        limitCount = n;
        return queryObj;
      },
      get: async (): Promise<FirestoreQuerySnapshotLike> => {
        let rows = this.listCollectionRaw(collectionPath);
        for (const f of filters) {
          rows = rows.filter((r) => {
            const val = r.data[f.field];
            if (f.op === '==') return val === f.value;
            if (f.op === 'in' && Array.isArray(f.value)) return f.value.includes(val);
            return false;
          });
        }
        if (orderField) {
          const field = orderField;
          const mult = orderDir === 'desc' ? -1 : 1;
          rows.sort((a, b) => {
            const av = a.data[field];
            const bv = b.data[field];
            const an = av instanceof Date ? av.getTime() : String(av ?? '');
            const bn = bv instanceof Date ? bv.getTime() : String(bv ?? '');
            if (an < bn) return -1 * mult;
            if (an > bn) return 1 * mult;
            return a.id.localeCompare(b.id) * mult;
          });
        }
        if (limitCount !== null) {
          rows = rows.slice(0, limitCount);
        }
        return {
          docs: rows.map((r) => ({
            exists: true,
            id: r.id,
            data: () => this.cloneDoc(r.data),
          })),
        };
      },
    };

    return queryObj;
  }

  async runTransaction<T>(
    updateFunction: (tx: FirestoreTransactionLike) => Promise<T>
  ): Promise<T> {
    const prior = this.commitChain;
    let release!: () => void;
    this.commitChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;

    try {
      this.txAttempts += 1;
      let hasWritten = false;
      const pendingWrites: Array<{ path: string; data: Record<string, unknown>; merge: boolean }> =
        [];

      const tx: FirestoreTransactionLike = {
        get: async (ref: FirestoreDocRefLike): Promise<FirestoreDocSnapshotLike> => {
          if (hasWritten) {
            throw new Error(
              'FIRESTORE_TRANSACTION_RULE_VIOLATION: All reads must be executed before any writes.'
            );
          }
          const existing = this.store.get(ref.path);
          return {
            exists: Boolean(existing),
            id: ref.id,
            data: () => (existing ? this.cloneDoc(existing) : undefined),
          };
        },
        set: (
          ref: FirestoreDocRefLike,
          data: Record<string, unknown>,
          options?: { merge?: boolean }
        ) => {
          hasWritten = true;
          pendingWrites.push({
            path: ref.path,
            data: this.cloneDoc(data),
            merge: Boolean(options?.merge),
          });
          return tx;
        },
      };

      const result = await updateFunction(tx);

      if (this.failNextCommitMessage) {
        const msg = this.failNextCommitMessage;
        this.failNextCommitMessage = null;
        throw new Error(msg);
      }

      for (const w of pendingWrites) {
        const prev = w.merge ? this.store.get(w.path) ?? {} : {};
        this.store.set(w.path, this.cloneDoc({ ...prev, ...w.data }));
        this.writeCount += 1;
      }
      return result;
    } finally {
      release();
    }
  }
}

function seedBaselineFirestore(db: MockProfileReviewFirestore): void {
  const t0 = new Date('2026-12-10T10:00:00.000Z');

  // Seed authoritative Founder Ownership + Founder Admin record
  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'uid_founder',
    ownerEmail: 'coolmou245@gmail.com',
    status: 'ACTIVE',
    bootstrapCompleted: true,
    bootstrappedAt: t0,
    bootstrappedBy: 'uid_founder',
    version: 1,
    transferCount: 0,
    createdAt: t0,
    updatedAt: t0,
  });
  db.seed('admins/uid_founder', {
    uid: 'uid_founder',
    email: 'coolmou245@gmail.com',
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    grantedAt: t0,
    updatedAt: t0,
  });

  // Seed Full Admin (separate from Founder Super Admin)
  db.seed('admins/uid_full_admin', {
    uid: 'uid_full_admin',
    email: 'ops.admin@sanayee.eg',
    adminRole: 'ADMIN',
    status: 'ACTIVE',
    grantedBy: 'uid_founder',
    grantedAt: t0,
    updatedAt: t0,
  });

  // Seed Customer: Nour (candidate reviewer)
  db.seed('users/uid_nour', {
    uid: 'uid_nour',
    displayName: 'Nour Mansour',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    reviewRound: 1,
    reviewVersion: 1,
    createdAt: t0,
    updatedAt: t0,
  });
  db.seed('users/uid_nour/private/info', {
    uid: 'uid_nour',
    email: 'nour.mansour@sanayee.eg',
    phone: '+201001112233',
    baseAddress: 'Maadi, Cairo',
    updatedAt: t0,
  });

  // Seed Customer: Salma (PENDING_REVIEW)
  db.seed('users/uid_salma', {
    uid: 'uid_salma',
    displayName: 'Salma Fathy',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'PENDING_REVIEW',
    reviewRound: 1,
    reviewVersion: 1,
    createdAt: new Date('2026-12-11T10:00:00.000Z'),
    updatedAt: new Date('2026-12-11T10:00:00.000Z'),
  });
  db.seed('users/uid_salma/private/info', {
    uid: 'uid_salma',
    email: 'salma.fathy@sanayee.eg',
    phone: '+201004445566',
    baseAddress: 'Nasr City, Cairo',
    verificationDocUrl: 'https://storage.sanayee.eg/kyc/salma-doc.jpg',
    updatedAt: t0,
  });

  // Seed Provider: Tarek (PENDING_REVIEW with valid National ID front + back)
  db.seed('users/uid_tarek', {
    uid: 'uid_tarek',
    displayName: 'Tarek Electricity',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    kycStatus: 'PENDING_REVIEW',
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    isAvailable: false,
    reviewRound: 1,
    reviewVersion: 1,
    createdAt: new Date('2026-12-12T10:00:00.000Z'),
    updatedAt: new Date('2026-12-12T10:00:00.000Z'),
  });
  db.seed('users/uid_tarek/private/info', {
    uid: 'uid_tarek',
    email: 'tarek.electric@sanayee.eg',
    phone: '+201007778899',
    baseAddress: 'Heliopolis, Cairo',
    nationalIdFrontUrl: 'https://storage.sanayee.eg/kyc/tarek-front.jpg',
    nationalIdBackUrl: 'https://storage.sanayee.eg/kyc/tarek-back.jpg',
    updatedAt: t0,
  });

  // Seed Provider: Karim (SHOP_STORE missing storefront photo -> must block APPROVED)
  db.seed('users/uid_karim', {
    uid: 'uid_karim',
    displayName: 'Karim Plumbing Supply',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    kycStatus: 'PENDING_REVIEW',
    providerType: 'SHOP_STORE',
    activityType: 'PRODUCTS_AND_GOODS',
    isAvailable: false,
    reviewRound: 1,
    reviewVersion: 1,
    createdAt: new Date('2026-12-12T08:00:00.000Z'),
    updatedAt: new Date('2026-12-12T08:00:00.000Z'),
  });
  db.seed('users/uid_karim/private/info', {
    uid: 'uid_karim',
    email: 'karim.shop@sanayee.eg',
    phone: '+201009990011',
    nationalIdFrontUrl: 'https://storage.sanayee.eg/kyc/karim-front.jpg',
    nationalIdBackUrl: 'https://storage.sanayee.eg/kyc/karim-back.jpg',
    updatedAt: t0,
  });

  // Seed Provider: Hassan (second candidate reviewer)
  db.seed('users/uid_hassan', {
    uid: 'uid_hassan',
    displayName: 'Hassan El-Masry',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    kycStatus: 'APPROVED',
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    isAvailable: true,
    reviewRound: 1,
    reviewVersion: 1,
    createdAt: t0,
    updatedAt: t0,
  });
  db.seed('users/uid_hassan/private/info', {
    uid: 'uid_hassan',
    email: 'hassan.plumbing@sanayee.eg',
    phone: '+201002223344',
    nationalIdFrontUrl: 'https://storage.sanayee.eg/kyc/hassan-front.jpg',
    nationalIdBackUrl: 'https://storage.sanayee.eg/kyc/hassan-back.jpg',
    updatedAt: t0,
  });
}

function createMockTokenVerifier(): FirebaseIdTokenVerifier {
  const validTokens: Record<string, VerifiedFirebaseIdToken> = {
    'tok-founder': {
      uid: 'uid_founder',
      email: 'coolmou245@gmail.com',
      email_verified: true,
      name: 'Founder Super Admin',
    },
    'tok-full-admin': {
      uid: 'uid_full_admin',
      email: 'ops.admin@sanayee.eg',
      email_verified: true,
      name: 'Operations Full Admin',
    },
    'tok-nour': {
      uid: 'uid_nour',
      email: 'nour.mansour@sanayee.eg',
      email_verified: true,
      name: 'Nour Mansour',
    },
    'tok-hassan': {
      uid: 'uid_hassan',
      email: 'hassan.plumbing@sanayee.eg',
      email_verified: true,
      name: 'Hassan El-Masry',
    },
    'tok-salma': {
      uid: 'uid_salma',
      email: 'salma.fathy@sanayee.eg',
      email_verified: true,
      name: 'Salma Fathy',
    },
    'tok-unverified-founder': {
      uid: 'uid_founder',
      email: 'coolmou245@gmail.com',
      email_verified: false,
      name: 'Unverified Founder',
    },
  };

  return {
    async verifyIdToken(idToken: string): Promise<VerifiedFirebaseIdToken> {
      if (idToken === 'tok-expired') {
        const err = new Error('Firebase ID token has expired.') as Error & { code: string };
        err.code = 'auth/id-token-expired';
        throw err;
      }
      if (idToken === 'tok-revoked') {
        const err = new Error('Firebase ID token has been revoked.') as Error & { code: string };
        err.code = 'auth/id-token-revoked';
        throw err;
      }
      const found = validTokens[idToken];
      if (!found) {
        const err = new Error('Decoding Firebase ID token failed.') as Error & { code: string };
        err.code = 'auth/argument-error';
        throw err;
      }
      return found;
    },
  };
}

async function startFirestoreBackedAdminServer(
  db: MockProfileReviewFirestore,
  verifier: FirebaseIdTokenVerifier = createMockTokenVerifier()
): Promise<{
  baseUrl: string;
  service: ProfileReviewAdminService;
  close: () => Promise<void>;
}> {
  const adapter = new FirestoreProfileReviewPersistenceAdapter({ db });
  const adminService = new ProfileReviewAdminService({ persistence: adapter });
  const resolveActor = createFirebaseBearerActorResolver({ verifier });
  const app = createApiApp(new PaymobPaymentService(), {
    adminRouter: createAdminRouter(adminService, { resolveActor }),
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolveListen) => {
    const s = app.listen(0, '127.0.0.1', () => resolveListen(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    service: adminService,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) =>
        server.close((err) => (err ? rejectClose(err) : resolveClose()))
      ),
  };
}

async function httpJson(
  baseUrl: string,
  route: string,
  options: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown } = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers ?? {}),
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  const res = await fetch(`${baseUrl}${route}`, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

// =============================================================================
// 1. Firebase ID-Token Authentication & Header Spoofing Defense Tests
// =============================================================================

test('Firebase Bearer Auth: missing, invalid, expired, and revoked tokens return 401; client UID/role headers are completely ignored', async () => {
  const db = new MockProfileReviewFirestore();
  seedBaselineFirestore(db);
  const { baseUrl, close } = await startFirestoreBackedAdminServer(db);

  try {
    // Missing Authorization header -> 401 (even if local_dev x-actor-uid Founder headers are sent!)
    const missing = await httpJson(baseUrl, '/api/admin/profiles', {
      headers: {
        'x-actor-uid': 'uid_founder',
        'x-actor-email': 'coolmou245@gmail.com',
        'x-actor-email-verified': 'true',
        'x-actor-role': 'SUPER_ADMIN',
      },
    });
    assert.equal(missing.status, 401);
    assert.equal(missing.json.code, 'UNAUTHENTICATED');

    // Invalid token -> 401 INVALID_AUTH_TOKEN
    const invalid = await httpJson(baseUrl, '/api/admin/profiles', { token: 'not-a-valid-jwt' });
    assert.equal(invalid.status, 401);
    assert.equal(invalid.json.code, 'INVALID_AUTH_TOKEN');

    // Expired token -> 401 TOKEN_EXPIRED
    const expired = await httpJson(baseUrl, '/api/admin/profiles', { token: 'tok-expired' });
    assert.equal(expired.status, 401);
    assert.equal(expired.json.code, 'TOKEN_EXPIRED');

    // Revoked session token -> 401 TOKEN_REVOKED
    const revoked = await httpJson(baseUrl, '/api/admin/profiles', { token: 'tok-revoked' });
    assert.equal(revoked.status, 401);
    assert.equal(revoked.json.code, 'TOKEN_REVOKED');

    // Unverified email token -> 403 EMAIL_NOT_VERIFIED
    const unverified = await httpJson(baseUrl, '/api/admin/profiles', {
      token: 'tok-unverified-founder',
    });
    assert.equal(unverified.status, 403);
    assert.equal(unverified.json.code, 'EMAIL_NOT_VERIFIED');

    // UID substitution + role escalation attempt: Regular user (Salma) sends Founder headers & role claims
    const spoofed = await httpJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      token: 'tok-salma',
      headers: {
        'x-actor-uid': 'uid_founder',
        'x-actor-email': 'coolmou245@gmail.com',
        'x-actor-role': 'SUPER_ADMIN',
        'x-admin-role': 'SUPER_ADMIN',
      },
      body: { targetIdentifier: 'uid_salma', actorUid: 'uid_founder' },
    });
    assert.equal(spoofed.status, 403);
    assert.equal(spoofed.json.code, 'FORBIDDEN_ADMIN_ACCESS');
  } finally {
    await close();
  }
});

test('Real firebase-admin/auth SDK initializes with projectId (no JSON keys) and rejects malformed/tampered JWTs with 401', async () => {
  const realVerifier = await createFirebaseAdminIdTokenVerifier({
    projectId: 'scenic-slate-d4cnq',
  });
  const db = new MockProfileReviewFirestore();
  seedBaselineFirestore(db);
  const { baseUrl, close } = await startFirestoreBackedAdminServer(db, realVerifier);

  try {
    // 1. Missing Bearer token -> 401
    const noAuth = await httpJson(baseUrl, '/api/admin/profiles');
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.json.code, 'UNAUTHENTICATED');

    // 2. Forged unsigned JWT with alg=none claiming Founder email -> rejected by REAL firebase-admin/auth!
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: 'uid_founder',
        user_id: 'uid_founder',
        email: 'coolmou245@gmail.com',
        email_verified: true,
        aud: 'scenic-slate-d4cnq',
        iss: 'https://securetoken.google.com/scenic-slate-d4cnq',
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    ).toString('base64url');
    const forgedJwt = `${header}.${payload}.`;

    const forgedRes = await httpJson(baseUrl, '/api/admin/profiles', { token: forgedJwt });
    assert.equal(forgedRes.status, 401);
    assert.equal(forgedRes.json.code, 'INVALID_AUTH_TOKEN');
  } finally {
    await close();
  }
});

// =============================================================================
// 2. Role Hierarchy, Firestore Persistence, Idempotency & Immediate Revocation
// =============================================================================

test('Firestore Persistence: Role assignment, Full Admin vs Super Admin separation, immediate revocation, and append-only role history', async () => {
  const db = new MockProfileReviewFirestore();
  seedBaselineFirestore(db);
  const { baseUrl, close } = await startFirestoreBackedAdminServer(db);

  try {
    // Full Admin (ADMIN) CAN review profiles and access full-admin ops, CANNOT assign/revoke roles
    const adminProfiles = await httpJson(baseUrl, '/api/admin/profiles', {
      token: 'tok-full-admin',
    });
    assert.equal(adminProfiles.status, 200);

    const adminSettings = await httpJson(baseUrl, '/api/admin/payments/config', {
      method: 'POST',
      token: 'tok-full-admin',
      body: {},
    });
    assert.equal(adminSettings.status, 200);

    const adminAssignBlocked = await httpJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      token: 'tok-full-admin',
      body: { targetIdentifier: 'uid_nour' },
    });
    assert.equal(adminAssignBlocked.status, 403);
    assert.equal(adminAssignBlocked.json.code, 'INSUFFICIENT_ADMIN_PERMISSION');

    // Founder (SUPER_ADMIN) cannot escalate target to ADMIN/SUPER_ADMIN or self-assign
    const escalateBlocked = await httpJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      token: 'tok-founder',
      body: { targetIdentifier: 'uid_nour', targetRole: 'ADMIN' },
    });
    assert.equal(escalateBlocked.status, 403);
    assert.equal(escalateBlocked.json.code, 'ROLE_ESCALATION_BLOCKED');

    const selfAssignBlocked = await httpJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      token: 'tok-founder',
      body: { targetIdentifier: 'coolmou245@gmail.com' },
    });
    assert.equal(selfAssignBlocked.status, 403);
    assert.equal(selfAssignBlocked.json.code, 'SELF_OR_FOUNDER_ASSIGNMENT_FORBIDDEN');

    // Founder assigns PROFILE_REVIEW_ADMIN to Nour by email with idempotencyKey
    const assign1 = await httpJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      token: 'tok-founder',
      body: {
        targetIdentifier: 'nour.mansour@sanayee.eg',
        reason: 'Cairo onboarding profile reviewer',
        idempotencyKey: 'assign_nour_key_001',
      },
    });
    assert.equal(assign1.status, 201);
    assert.equal(assign1.json.duplicate, false);

    // Verify atomic Firestore writes across /admins, /admin_role_history, /audit_logs
    const adminDoc = db.readRaw('admins/uid_nour')!;
    assert.equal(adminDoc.uid, 'uid_nour');
    assert.equal(adminDoc.adminRole, 'PROFILE_REVIEW_ADMIN');
    assert.equal(adminDoc.status, 'ACTIVE');
    assert.equal(adminDoc.grantedBy, 'uid_founder');
    assert.equal(db.listCollectionRaw('admin_role_history').length, 1);
    assert.equal(db.listCollectionRaw('audit_logs').length, 1);

    // Idempotent retry with SAME idempotencyKey -> 200 duplicate=true, ZERO extra writes
    const writesAfterAssign = db.writeCount;
    const assignRetry = await httpJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      token: 'tok-founder',
      body: {
        targetIdentifier: 'nour.mansour@sanayee.eg',
        reason: 'Cairo onboarding profile reviewer',
        idempotencyKey: 'assign_nour_key_001',
      },
    });
    assert.equal(assignRetry.status, 200);
    assert.equal(assignRetry.json.duplicate, true);
    assert.equal(db.writeCount, writesAfterAssign);

    // Duplicate assignment with DIFFERENT key while ACTIVE -> 409 ROLE_ALREADY_ASSIGNED
    const dupAssign = await httpJson(baseUrl, '/api/admin/roles/assign', {
      method: 'POST',
      token: 'tok-founder',
      body: { targetIdentifier: 'uid_nour', idempotencyKey: 'assign_nour_key_002' },
    });
    assert.equal(dupAssign.status, 409);
    assert.equal(dupAssign.json.code, 'ROLE_ALREADY_ASSIGNED');

    // Nour now has PROFILE_REVIEW_ADMIN access to profile queue
    const nourQueue = await httpJson(baseUrl, '/api/admin/profiles', { token: 'tok-nour' });
    assert.equal(nourQueue.status, 200);
    assert.equal((nourQueue.json.profiles as unknown[]).length, 5);

    // Nour is STRICTLY DENIED every financial, payment, settings, account-status, and role endpoint
    const blockedEndpoints: Array<{ method: string; route: string; body?: unknown }> = [
      {
        method: 'POST',
        route: '/api/admin/wallet/adjust',
        body: { userId: 'uid_nour', amountEgp: 500, idempotencyKey: 'h1' },
      },
      {
        method: 'POST',
        route: '/api/admin/ledger/entry',
        body: { userId: 'uid_nour', amountEgp: 100, idempotencyKey: 'h2' },
      },
      {
        method: 'POST',
        route: '/api/admin/fees',
        body: { side: 'CUSTOMER', scope: 'GENERAL_DEFAULT', amountEgp: 0 },
      },
      { method: 'POST', route: '/api/admin/settings', body: { minTopUpEgp: 1 } },
      { method: 'POST', route: '/api/admin/payments/config', body: {} },
      { method: 'POST', route: '/api/admin/maintenance/run', body: {} },
      {
        method: 'POST',
        route: '/api/admin/accounts/status',
        body: {
          userId: 'uid_hassan',
          targetRole: 'PROVIDER',
          nextStatus: 'SUSPENDED',
          visibleReason: 'Unauthorized',
          internalNote: 'Unauthorized',
        },
      },
      { method: 'GET', route: '/api/admin/roles' },
      { method: 'GET', route: '/api/admin/roles/search?q=salma' },
      {
        method: 'POST',
        route: '/api/admin/roles/assign',
        body: { targetIdentifier: 'uid_salma' },
      },
      {
        method: 'POST',
        route: '/api/admin/roles/revoke',
        body: { targetUserId: 'uid_nour', reason: 'Self revoke' },
      },
    ];

    for (const ep of blockedEndpoints) {
      const r = await httpJson(baseUrl, ep.route, {
        method: ep.method,
        token: 'tok-nour',
        headers: { 'x-actor-role': 'SUPER_ADMIN' }, // Attempt header role escalation
        body: ep.body,
      });
      assert.equal(r.status, 403, `Expected 403 on ${ep.method} ${ep.route}, got ${r.status}`);
      assert.equal(r.json.code, 'INSUFFICIENT_ADMIN_PERMISSION');
    }

    // Founder revokes Nour -> persisted in Firestore + immediate denial on next request
    const revokeRes = await httpJson(baseUrl, '/api/admin/roles/revoke', {
      method: 'POST',
      token: 'tok-founder',
      body: {
        targetUserId: 'uid_nour',
        reason: 'End of temporary review shift',
        idempotencyKey: 'revoke_nour_001',
      },
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(db.readRaw('admins/uid_nour')?.status, 'REVOKED');
    assert.equal(db.readRaw('admins/uid_nour')?.revokeReason, 'End of temporary review shift');
    assert.equal(db.listCollectionRaw('admin_role_history').length, 2); // Append-only ASSIGNED + REVOKED

    // Immediate revocation check: Nour's STILL-VALID Firebase token is immediately denied 403!
    const postRevokeRead = await httpJson(baseUrl, '/api/admin/profiles', { token: 'tok-nour' });
    assert.equal(postRevokeRead.status, 403);
    assert.equal(postRevokeRead.json.code, 'FORBIDDEN_ADMIN_ACCESS');

    const postRevokeDecision = await httpJson(baseUrl, '/api/admin/profiles/uid_salma/decision', {
      method: 'POST',
      token: 'tok-nour',
      body: { profileType: 'CUSTOMER', decisionType: 'APPROVED', expectedVersion: 1 },
    });
    assert.equal(postRevokeDecision.status, 403);
    assert.equal(postRevokeDecision.json.code, 'FORBIDDEN_ADMIN_ACCESS');
  } finally {
    await close();
  }
});

// =============================================================================
// 3. Atomic Review Decisions, Internal Notes, Concurrency, Stale Version & Rollback
// =============================================================================

test('Firestore Persistence: Review decisions, internal notes, Blueprint KYC doc guard, idempotency, concurrency (409), stale version, and transaction failure rollback', async () => {
  const db = new MockProfileReviewFirestore();
  seedBaselineFirestore(db);
  const { baseUrl, close } = await startFirestoreBackedAdminServer(db);

  try {
    // Founder assigns BOTH Nour and Hassan as PROFILE_REVIEW_ADMIN
    assert.equal(
      (
        await httpJson(baseUrl, '/api/admin/roles/assign', {
          method: 'POST',
          token: 'tok-founder',
          body: { targetIdentifier: 'uid_nour' },
        })
      ).status,
      201
    );
    assert.equal(
      (
        await httpJson(baseUrl, '/api/admin/roles/assign', {
          method: 'POST',
          token: 'tok-founder',
          body: { targetIdentifier: 'uid_hassan' },
        })
      ).status,
      201
    );

    // 1. Blueprint §D.5 enforcement: Karim (SHOP_STORE without storefrontPhotoUrl) CANNOT be approved
    const karimApprove = await httpJson(baseUrl, '/api/admin/profiles/uid_karim/decision', {
      method: 'POST',
      token: 'tok-nour',
      body: { profileType: 'PROVIDER', decisionType: 'APPROVED', expectedVersion: 1 },
    });
    assert.equal(karimApprove.status, 400);
    assert.equal(karimApprove.json.code, 'STOREFRONT_PHOTO_REQUIRED');
    assert.equal(db.readRaw('users/uid_karim')?.kycStatus, 'PENDING_REVIEW');
    assert.equal(db.readRaw('users/uid_karim')?.reviewVersion, 1);

    // 2. Internal note persistence + idempotency (never mutates /users/{id})
    const userBeforeNote = db.readRaw('users/uid_tarek');
    const note1 = await httpJson(baseUrl, '/api/admin/profiles/uid_tarek/notes', {
      method: 'POST',
      token: 'tok-nour',
      body: {
        profileType: 'PROVIDER',
        note: 'PRIVATE_NOTE: Verified Cairo ID watermark cleanly.',
        idempotencyKey: 'note_tarek_001',
      },
    });
    assert.equal(note1.status, 201);
    assert.deepEqual(db.readRaw('users/uid_tarek'), userBeforeNote);
    assert.equal(db.listCollectionRaw('profile_review_notes').length, 1);

    const writesAfterNote = db.writeCount;
    const noteRetry = await httpJson(baseUrl, '/api/admin/profiles/uid_tarek/notes', {
      method: 'POST',
      token: 'tok-nour',
      body: {
        profileType: 'PROVIDER',
        note: 'PRIVATE_NOTE: Verified Cairo ID watermark cleanly.',
        idempotencyKey: 'note_tarek_001',
      },
    });
    assert.equal(noteRetry.status, 200);
    assert.equal(noteRetry.json.duplicate, true);
    assert.equal(db.writeCount, writesAfterNote);

    // 3a. Non-transient transaction failure & atomic rollback recovery test
    const reviewsBeforeFail = db.listCollectionRaw('profile_reviews').length;
    const auditsBeforeFail = db.listCollectionRaw('audit_logs').length;
    db.failNextCommitMessage = 'SIMULATED_FIRESTORE_INTERNAL_COMMIT_ERROR';

    const failedTxRes = await httpJson(baseUrl, '/api/admin/profiles/uid_salma/decision', {
      method: 'POST',
      token: 'tok-nour',
      body: {
        profileType: 'CUSTOMER',
        decisionType: 'APPROVED',
        internalNote: 'INTERNAL_ONLY_SALMA_CHECK',
        expectedVersion: 1,
        idempotencyKey: 'salma_approve_001',
      },
    });
    assert.equal(failedTxRes.status, 500);
    assert.equal(failedTxRes.json.code, 'ADMIN_BACKEND_ERROR');
    // Verify ZERO partial writes leaked into ANY collection!
    assert.equal(db.readRaw('users/uid_salma')?.profileReviewStatus, 'PENDING_REVIEW');
    assert.equal(db.readRaw('users/uid_salma')?.reviewVersion, 1);
    assert.equal(db.listCollectionRaw('profile_reviews').length, reviewsBeforeFail);
    assert.equal(db.listCollectionRaw('audit_logs').length, auditsBeforeFail);

    // 3b. Transient ABORTED contention error is automatically retried by runWithContentionRetry
    db.failNextCommitMessage = 'SIMULATED_FIRESTORE_ABORTED_TRANSIENT';
    const recoveredRes = await httpJson(baseUrl, '/api/admin/profiles/uid_salma/decision', {
      method: 'POST',
      token: 'tok-nour',
      body: {
        profileType: 'CUSTOMER',
        decisionType: 'APPROVED',
        internalNote: 'INTERNAL_ONLY_SALMA_CHECK',
        expectedVersion: 1,
        idempotencyKey: 'salma_approve_001',
      },
    });
    assert.equal(recoveredRes.status, 200);
    assert.equal(recoveredRes.json.newStatus, 'APPROVED');
    assert.equal(recoveredRes.json.newVersion, 2);

    const salmaUserDoc = db.readRaw('users/uid_salma')!;
    assert.equal(salmaUserDoc.profileReviewStatus, 'APPROVED');
    assert.equal(salmaUserDoc.reviewVersion, 2);
    assert.equal(salmaUserDoc.role, 'CUSTOMER');
    assert.equal(salmaUserDoc.accountStatus, 'ACTIVE');
    // Internal note MUST NEVER appear on /users/{uid}
    assert.equal('internalNote' in salmaUserDoc, false);
    assert.equal(JSON.stringify(salmaUserDoc).includes('INTERNAL_ONLY_SALMA_CHECK'), false);

    // 4. Duplicate decision idempotency & key conflict checks
    const writesAfterSalma = db.writeCount;
    const salmaIdemReplay = await httpJson(baseUrl, '/api/admin/profiles/uid_salma/decision', {
      method: 'POST',
      token: 'tok-nour',
      body: {
        profileType: 'CUSTOMER',
        decisionType: 'APPROVED',
        expectedVersion: 1,
        idempotencyKey: 'salma_approve_001',
      },
    });
    assert.equal(salmaIdemReplay.status, 200);
    assert.equal(salmaIdemReplay.json.duplicate, true);
    assert.equal(db.writeCount, writesAfterSalma);

    const salmaKeyConflict = await httpJson(baseUrl, '/api/admin/profiles/uid_salma/decision', {
      method: 'POST',
      token: 'tok-nour',
      body: {
        profileType: 'CUSTOMER',
        decisionType: 'REJECTED',
        reason: 'Conflicting reuse of idempotency key',
        expectedVersion: 2,
        idempotencyKey: 'salma_approve_001',
      },
    });
    assert.equal(salmaKeyConflict.status, 409);
    assert.equal(salmaKeyConflict.json.code, 'IDEMPOTENCY_KEY_CONFLICT');

    // 5. Stale version rejection (Salma is now v2; submitting expectedVersion: 1 fails 409 with zero writes)
    const staleRes = await httpJson(baseUrl, '/api/admin/profiles/uid_salma/decision', {
      method: 'POST',
      token: 'tok-hassan',
      body: {
        profileType: 'CUSTOMER',
        decisionType: 'REJECTED',
        reason: 'Stale review tab attempt',
        expectedVersion: 1,
      },
    });
    assert.equal(staleRes.status, 409);
    assert.equal(staleRes.json.code, 'CONCURRENT_REVIEW_CONFLICT');
    assert.equal(db.writeCount, writesAfterSalma);

    // 6. Concurrent conflicting decisions on Tarek (v1) across two stateless service instances
    const [raceA, raceB] = await Promise.all([
      httpJson(baseUrl, '/api/admin/profiles/uid_tarek/decision', {
        method: 'POST',
        token: 'tok-nour',
        body: {
          profileType: 'PROVIDER',
          decisionType: 'APPROVED',
          expectedVersion: 1,
        },
      }),
      httpJson(baseUrl, '/api/admin/profiles/uid_tarek/decision', {
        method: 'POST',
        token: 'tok-hassan',
        body: {
          profileType: 'PROVIDER',
          decisionType: 'REJECTED',
          reason: 'Blurry ID back photo',
          expectedVersion: 1,
        },
      }),
    ]);

    const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b);
    assert.deepEqual(raceStatuses, [200, 409]);
    const loser = raceA.status === 409 ? raceA : raceB;
    assert.equal(loser.json.code, 'CONCURRENT_REVIEW_CONFLICT');
    assert.equal(db.readRaw('users/uid_tarek')?.reviewVersion, 2);

    // Verify profile details API returns persisted append-only decisions & notes
    const details = await httpJson(baseUrl, '/api/admin/profiles/uid_tarek', {
      token: 'tok-nour',
    });
    assert.equal(details.status, 200);
    assert.equal((details.json.decisions as unknown[]).length, 1);
    assert.equal((details.json.notes as unknown[]).length, 1);
  } finally {
    await close();
  }
});

// =============================================================================
// 4. Schema Parity, Production/Local Fail-Closed Separation & Webhook Isolation
// =============================================================================

test('Firestore serializers match firebase-blueprint.json allowlists strictly and production/local separation fails closed', async () => {
  const blueprint = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'firebase-blueprint.json'), 'utf8')
  ) as {
    entities: Record<string, { properties: Record<string, unknown>; required: string[] }>;
  };

  const assertMatchesBlueprint = (entityName: string, doc: Record<string, unknown>) => {
    const schema = blueprint.entities[entityName];
    assert.ok(schema, `Missing entity ${entityName} in firebase-blueprint.json`);
    const allowed = new Set(Object.keys(schema.properties));
    for (const reqKey of schema.required) {
      assert.ok(reqKey in doc, `${entityName} missing required field: ${reqKey}`);
    }
    for (const key of Object.keys(doc)) {
      assert.ok(allowed.has(key), `${entityName} contains undocumented field: ${key}`);
    }
  };

  const now = '2026-12-13T01:00:00.000Z';

  assertMatchesBlueprint(
    'AdminRecord',
    toFirestoreAdminRecordDoc({
      uid: 'uid_nour',
      email: 'nour.mansour@sanayee.eg',
      adminRole: 'PROFILE_REVIEW_ADMIN',
      status: 'REVOKED',
      grantedBy: 'uid_founder',
      grantedAt: now,
      revokedBy: 'uid_founder',
      revokedAt: now,
      revokeReason: 'Shift ended',
      updatedAt: now,
    })
  );

  assertMatchesBlueprint(
    'AdminRoleHistoryEntry',
    toFirestoreAdminRoleHistoryDoc({
      id: 'rolehist_1',
      action: 'ASSIGNED',
      targetUserId: 'uid_nour',
      targetEmail: 'nour.mansour@sanayee.eg',
      previousRole: 'NONE',
      newRole: 'PROFILE_REVIEW_ADMIN',
      actorId: 'uid_founder',
      actorRole: 'SUPER_ADMIN',
      reason: 'Onboarding reviewer',
      createdAt: now,
    })
  );

  assertMatchesBlueprint(
    'ProfileReviewRecord',
    toFirestoreProfileReviewRecordDoc({
      id: 'prev_1',
      profileId: 'uid_tarek',
      profileOwnerId: 'uid_tarek',
      profileType: 'PROVIDER',
      reviewerId: 'uid_nour',
      reviewerName: 'Nour Mansour', // Must be stripped by serializer!
      reviewerRole: 'PROFILE_REVIEW_ADMIN',
      previousStatus: 'PENDING_REVIEW',
      newStatus: 'APPROVED',
      decisionType: 'APPROVED',
      reason: null,
      internalNote: 'Verified ID',
      reviewRound: 1,
      previousVersion: 1,
      newVersion: 2,
      createdAt: now,
    })
  );

  assertMatchesBlueprint(
    'ProfileReviewNote',
    toFirestoreProfileReviewNoteDoc({
      id: 'pnote_1',
      profileId: 'uid_tarek',
      profileOwnerId: 'uid_tarek',
      profileType: 'PROVIDER',
      reviewerId: 'uid_nour',
      reviewerName: 'Nour Mansour', // Must be stripped by serializer!
      reviewerRole: 'PROFILE_REVIEW_ADMIN',
      note: 'Internal verification note.',
      createdAt: now,
    })
  );

  assertMatchesBlueprint(
    'AuditLog',
    toFirestoreAuditLogDoc({
      id: 'aud_1',
      actorId: 'uid_nour',
      action: 'PROFILE_REVIEW_APPROVED',
      targetType: 'PROVIDER',
      targetId: 'uid_tarek',
      summary: 'Approved provider profile',
      createdAt: now,
    })
  );

  // Production/local auth mode separation checks
  assert.equal(resolveAdminAuthMode({ NODE_ENV: 'development' }), 'local_dev');
  assert.equal(
    resolveAdminAuthMode({ NODE_ENV: 'development', ENABLE_FIRESTORE_PERSISTENCE: 'true' }),
    'firebase'
  );
  assert.equal(resolveAdminAuthMode({ NODE_ENV: 'production' }), 'firebase');

  // Production MUST reject ADMIN_AUTH_MODE=local_dev!
  assert.throws(
    () => resolveAdminAuthMode({ NODE_ENV: 'production', ADMIN_AUTH_MODE: 'local_dev' }),
    /INSECURE_AUTH_CONFIG/
  );

  // Production MUST fail securely if Firestore persistence is disabled!
  assert.throws(
    () =>
      validateAdminRuntimeSecurityConfig({
        NODE_ENV: 'production',
        ENABLE_FIRESTORE_PERSISTENCE: 'false',
      }),
    /INCOMPLETE_PERSISTENCE_CONFIG/
  );

  // Production succeeds cleanly when both firebase auth + Firestore persistence + valid target are configured
  const prodCfg = validateAdminRuntimeSecurityConfig({
    NODE_ENV: 'production',
    ENABLE_FIRESTORE_PERSISTENCE: 'true',
    FIRESTORE_PROJECT_ID: 'scenic-slate-d4cnq',
    FIRESTORE_DATABASE_ID: 'ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0',
  });
  assert.equal(prodCfg.authMode, 'firebase');
  assert.equal(prodCfg.persistenceEnabled, true);
  assert.equal(prodCfg.target?.projectId, 'scenic-slate-d4cnq');

  // Lazy adapter stays completely inactive unless ENABLE_FIRESTORE_PERSISTENCE=true
  assert.equal(await createLazyProfileReviewFirestoreAdapterFromEnv({}), null);

  // Webhook-only app remains 100% isolated from /api/admin/* even with a Bearer token
  const webhookApp = createWebhookOnlyApp(new PaymobPaymentService());
  const whServer = await new Promise<ReturnType<typeof webhookApp.listen>>((r) => {
    const s = webhookApp.listen(0, '127.0.0.1', () => r(s));
  });
  const { port } = whServer.address() as AddressInfo;
  try {
    const blocked = await httpJson(`http://127.0.0.1:${port}`, '/api/admin/profiles', {
      token: 'tok-founder',
    });
    assert.equal(blocked.status, 404);
    assert.equal(blocked.json.code, 'NOT_FOUND');
  } finally {
    await new Promise<void>((r, rej) => whServer.close((e) => (e ? rej(e) : r())));
  }
});
