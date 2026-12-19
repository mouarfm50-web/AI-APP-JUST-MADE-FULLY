/**
 * Production-capable Firebase Auth ID-Token verification and strict
 * Production/Local authentication mode separation for `/api/admin/*`.
 *
 * Security guarantees:
 * - In `firebase` mode, derives `uid`, `email`, and `emailVerified` EXCLUSIVELY
 *   from a cryptographically verified Firebase Auth Bearer ID token via
 *   `firebase-admin/auth` `verifyIdToken()`.
 * - Completely ignores any client-supplied UID, role, permission, or admin headers.
 * - Never permits `local_dev` header authentication when `NODE_ENV === 'production'`.
 * - Defaults fail-closed to `firebase` when `NODE_ENV === 'production'` or
 *   `ENABLE_FIRESTORE_PERSISTENCE === 'true'`.
 * - Never loads or requires static JSON service-account key files.
 */

import type { Request } from 'express';
import type { AdminActorIdentity } from '../domain/profileReview.ts';
import {
  resolveFirestoreRuntimeTarget,
  type FirestoreRuntimeTarget,
} from './firestorePaymobAdapter.ts';

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export type AdminAuthMode = 'firebase' | 'local_dev';

export interface VerifiedFirebaseIdToken {
  uid: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  auth_time?: number;
  exp?: number;
  iat?: number;
  iss?: string;
  aud?: string;
}

export interface FirebaseIdTokenVerifier {
  verifyIdToken(idToken: string, checkRevoked?: boolean): Promise<VerifiedFirebaseIdToken>;
}

export interface AccountDeletionAuthClient {
  revokeRefreshTokens(uid: string): Promise<{ revoked: boolean; alreadyMissing?: boolean }>;
  deleteUser(uid: string): Promise<{ deleted: boolean; alreadyMissing?: boolean }>;
}

export class AdminAuthError extends Error {
  readonly httpStatus: number;
  readonly code: string;
  readonly messageEn: string;
  readonly messageAr: string;

  constructor(httpStatus: number, code: string, messageEn: string, messageAr: string) {
    super(messageEn);
    this.name = 'AdminAuthError';
    this.httpStatus = httpStatus;
    this.code = code;
    this.messageEn = messageEn;
    this.messageAr = messageAr;
  }
}

export interface AdminRuntimeSecurityConfig {
  authMode: AdminAuthMode;
  persistenceEnabled: boolean;
  checkRevoked: boolean;
  target: FirestoreRuntimeTarget | null;
}

/**
 * Detects whether the backend is running in a genuine hosted production/staging runtime
 * (never treating local development, unit tests, or AI Studio dev/preview containers as prod).
 */
export function isProductionAdminRuntime(
  env: Record<string, string | undefined> = process.env
): boolean {
  const nodeEnv = (env.NODE_ENV ?? 'development').trim().toLowerCase();
  const appEnv = (env.APP_ENV ?? '').trim().toLowerCase();
  if (nodeEnv === 'production' || appEnv === 'production' || appEnv === 'staging') {
    return true;
  }

  const kService = (env.K_SERVICE ?? '').trim();
  if (!kService) return false;
  if (nodeEnv === 'test' || appEnv === 'development' || appEnv === 'preview') {
    return false;
  }

  const appUrl = (env.APP_URL ?? '').trim().toLowerCase();
  if (
    nodeEnv === 'development' &&
    (!appUrl || /^https?:\/\/ais-(dev|pre)-[a-z0-9.-]+\.run\.app(?:[:/]|$)/.test(appUrl))
  ) {
    return false;
  }

  return true;
}

/**
 * Resolves the active authentication mode for `/api/admin/*` with strict fail-closed
 * production separation:
 * - `ADMIN_AUTH_MODE=local_dev` is strictly rejected in production/staging runtimes.
 * - When `ADMIN_AUTH_MODE` is unset, production/staging or
 *   `ENABLE_FIRESTORE_PERSISTENCE=true` automatically forces `'firebase'`.
 */
export function resolveAdminAuthMode(
  env: Record<string, string | undefined> = process.env
): AdminAuthMode {
  const isProdRuntime = isProductionAdminRuntime(env);
  const explicit = (env.ADMIN_AUTH_MODE ?? '').trim().toLowerCase();
  const persistenceEnabled =
    (env.ENABLE_FIRESTORE_PERSISTENCE ?? 'false').trim().toLowerCase() === 'true';

  if (explicit === 'local_dev') {
    if (isProdRuntime) {
      throw new Error(
        'INSECURE_AUTH_CONFIG: ADMIN_AUTH_MODE=local_dev is forbidden in production/staging runtimes. Use ADMIN_AUTH_MODE=firebase.'
      );
    }
    return 'local_dev';
  }

  if (explicit === 'firebase') {
    return 'firebase';
  }

  if (explicit !== '') {
    throw new Error(
      `INVALID_ADMIN_AUTH_MODE: Unsupported ADMIN_AUTH_MODE="${explicit}". Expected "firebase" or "local_dev".`
    );
  }

  if (isProdRuntime || persistenceEnabled) {
    return 'firebase';
  }

  return 'local_dev';
}

/**
 * Validates full-server admin security and persistence configuration on startup.
 * Fails securely if hosted production configuration is incomplete.
 */
export function validateAdminRuntimeSecurityConfig(
  env: Record<string, string | undefined> = process.env,
  configPath?: string
): AdminRuntimeSecurityConfig {
  const isProdRuntime = isProductionAdminRuntime(env);
  const authMode = resolveAdminAuthMode(env);
  const persistenceEnabled =
    (env.ENABLE_FIRESTORE_PERSISTENCE ?? 'false').trim().toLowerCase() === 'true';
  const checkRevoked =
    (env.FIREBASE_AUTH_CHECK_REVOKED ?? 'false').trim().toLowerCase() === 'true';

  const target = resolveFirestoreRuntimeTarget(env, configPath);

  if (isProdRuntime) {
    if (authMode !== 'firebase') {
      throw new Error(
        'INSECURE_AUTH_CONFIG: Production backend requires ADMIN_AUTH_MODE=firebase.'
      );
    }
    if (!persistenceEnabled) {
      throw new Error(
        'INCOMPLETE_PERSISTENCE_CONFIG: Production admin backend requires ENABLE_FIRESTORE_PERSISTENCE=true so admin roles and profile reviews persist durably in Firestore.'
      );
    }
    if (!target) {
      throw new Error(
        'INCOMPLETE_FIRESTORE_TARGET: Production backend requires FIRESTORE_PROJECT_ID and FIRESTORE_DATABASE_ID (or valid firebase-applet-config.json).'
      );
    }
  } else if (authMode === 'firebase' && !target) {
    throw new Error(
      'INCOMPLETE_FIREBASE_AUTH_CONFIG: ADMIN_AUTH_MODE=firebase requires FIRESTORE_PROJECT_ID (or valid firebase-applet-config.json).'
    );
  }

  return {
    authMode,
    persistenceEnabled,
    checkRevoked,
    target,
  };
}

/**
 * Extracts a raw JWT from `Authorization: Bearer <token>`.
 * Returns `null` if absent or malformed.
 */
export function extractBearerToken(req: Request): string | null {
  const raw = req.headers.authorization;
  if (typeof raw !== 'string') return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(raw.trim());
  if (!match) return null;
  const token = match[1]?.trim() ?? '';
  if (!token || token.length > 16_384) return null;
  return token;
}

/**
 * Creates a Firebase Admin Auth ID-token verifier initialized once with projectId / ADC.
 * Standard `verifyIdToken(token, false)` verifies Google's public signing keys and works
 * without static service-account JSON keys.
 */
export async function createFirebaseAdminIdTokenVerifier(options: {
  projectId: string;
}): Promise<FirebaseIdTokenVerifier> {
  if (!options.projectId || options.projectId === 'remixed-project-id') {
    throw new Error(
      'INCOMPLETE_FIREBASE_AUTH_CONFIG: Valid Firebase projectId is required to verify ID tokens.'
    );
  }

  const adminAppModName = 'firebase-admin/app';
  const adminAuthModName = 'firebase-admin/auth';

  let appMod: {
    getApps: () => unknown[];
    getApp: () => unknown;
    initializeApp: (opts?: Record<string, unknown>) => unknown;
  };
  let authMod: {
    getAuth: (app: unknown) => {
      verifyIdToken: (idToken: string, checkRevoked?: boolean) => Promise<VerifiedFirebaseIdToken>;
    };
  };

  try {
    appMod = (await import(adminAppModName)) as typeof appMod;
    authMod = (await import(adminAuthModName)) as typeof authMod;
  } catch (err) {
    throw new Error(
      `ADMIN_AUTH_MODE=firebase requires the "firebase-admin" package: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const app = appMod.getApps().length
    ? appMod.getApp()
    : appMod.initializeApp({ projectId: options.projectId });
  const adminAuth = authMod.getAuth(app);

  return {
    verifyIdToken(idToken: string, checkRevoked = false): Promise<VerifiedFirebaseIdToken> {
      return adminAuth.verifyIdToken(idToken, checkRevoked);
    },
  };
}

/**
 * Creates a Firebase Admin Auth lifecycle client for Account Deletion (`revokeRefreshTokens` + `deleteUser`).
 * Reuses the initialized Firebase Admin app / ADC (never reads static JSON key files).
 * Safely treats `auth/user-not-found` as already completed for idempotent retries.
 */
export async function createFirebaseAdminAuthLifecycleClient(options: {
  projectId: string;
}): Promise<AccountDeletionAuthClient> {
  if (!options.projectId || options.projectId === 'remixed-project-id') {
    throw new Error(
      'INCOMPLETE_FIREBASE_AUTH_CONFIG: Valid Firebase projectId is required for Firebase Admin Auth lifecycle operations.'
    );
  }

  const adminAppModName = 'firebase-admin/app';
  const adminAuthModName = 'firebase-admin/auth';

  let appMod: {
    getApps: () => unknown[];
    getApp: () => unknown;
    initializeApp: (opts?: Record<string, unknown>) => unknown;
  };
  let authMod: {
    getAuth: (app: unknown) => {
      revokeRefreshTokens: (uid: string) => Promise<void>;
      deleteUser: (uid: string) => Promise<void>;
    };
  };

  try {
    appMod = (await import(adminAppModName)) as typeof appMod;
    authMod = (await import(adminAuthModName)) as typeof authMod;
  } catch (err) {
    throw new Error(
      `Account deletion Auth lifecycle requires the "firebase-admin" package: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const app = appMod.getApps().length
    ? appMod.getApp()
    : appMod.initializeApp({ projectId: options.projectId });
  const adminAuth = authMod.getAuth(app);

  const isUserNotFound = (err: unknown): boolean => {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : '';
    return code === 'auth/user-not-found';
  };

  return {
    async revokeRefreshTokens(uid: string) {
      try {
        await adminAuth.revokeRefreshTokens(uid);
        return { revoked: true };
      } catch (err) {
        if (isUserNotFound(err)) {
          return { revoked: true, alreadyMissing: true };
        }
        throw err;
      }
    },
    async deleteUser(uid: string) {
      try {
        await adminAuth.deleteUser(uid);
        return { deleted: true };
      } catch (err) {
        if (isUserNotFound(err)) {
          return { deleted: true, alreadyMissing: true };
        }
        throw err;
      }
    },
  };
}

/**
 * Production actor resolver for `/api/admin/*`.
 * - Requires `Authorization: Bearer <Firebase ID Token>`.
 * - Ignores ALL client-supplied identity, UID, role, or permission headers.
 * - Maps missing/invalid/expired/revoked tokens cleanly to HTTP 401.
 */
export function createFirebaseBearerActorResolver(options: {
  verifier: FirebaseIdTokenVerifier;
  checkRevoked?: boolean;
}): (req: Request) => Promise<AdminActorIdentity> {
  const checkRevoked = Boolean(options.checkRevoked);

  return async (req: Request): Promise<AdminActorIdentity> => {
    const token = extractBearerToken(req);
    if (!token) {
      throw new AdminAuthError(
        401,
        'UNAUTHENTICATED',
        'A valid Authorization: Bearer <Firebase ID token> header is required.',
        'يلزم إرسال رمز مصادقة Firebase صالح في ترويسة Authorization.'
      );
    }

    let decoded: VerifiedFirebaseIdToken;
    try {
      decoded = await options.verifier.verifyIdToken(token, checkRevoked);
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code ?? '')
          : '';
      const msg = err instanceof Error ? err.message : String(err);

      if (code === 'auth/id-token-expired' || /expired/i.test(msg)) {
        throw new AdminAuthError(
          401,
          'TOKEN_EXPIRED',
          'Firebase authentication token has expired. Please sign in again.',
          'انتهت صلاحية رمز المصادقة. يرجى تسجيل الدخول مرة أخرى.'
        );
      }
      if (code === 'auth/id-token-revoked' || /revoked/i.test(msg)) {
        throw new AdminAuthError(
          401,
          'TOKEN_REVOKED',
          'Firebase authentication session has been revoked.',
          'تم إبطال جلسة المصادقة الحالية.'
        );
      }
      if (code === 'auth/user-disabled') {
        throw new AdminAuthError(
          403,
          'USER_DISABLED',
          'This Firebase account is disabled.',
          'تم تعطيل حساب المصادقة هذا.'
        );
      }

      throw new AdminAuthError(
        401,
        'INVALID_AUTH_TOKEN',
        'Invalid Firebase authentication token.',
        'رمز المصادقة غير صالح.'
      );
    }

    const uid = typeof decoded.uid === 'string' ? decoded.uid.trim() : '';
    if (!uid || !VALID_ID_REGEX.test(uid)) {
      throw new AdminAuthError(
        401,
        'INVALID_AUTH_TOKEN',
        'Verified authentication token did not include a valid UID.',
        'رمز المصادقة لا يحتوي على معرف مستخدم صالح.'
      );
    }

    const authTime =
      typeof decoded.auth_time === 'number' && Number.isFinite(decoded.auth_time)
        ? Math.floor(decoded.auth_time)
        : undefined;

    return {
      uid,
      email: typeof decoded.email === 'string' ? decoded.email.trim() : undefined,
      displayName: typeof decoded.name === 'string' ? decoded.name.trim() : undefined,
      emailVerified: decoded.email_verified === true,
      authTime,
    };
  };
}

/**
 * Explicit local-development / preview-only actor resolver reading test identity headers.
 * SECURITY: Still strictly ignores any client-supplied role or permission headers;
 * effective roles are always resolved server-side from authoritative records.
 */
export function createLocalDevActorResolver(): (req: Request) => AdminActorIdentity | null {
  return (req: Request): AdminActorIdentity | null => {
    const uidHeader =
      typeof req.headers['x-actor-uid'] === 'string' ? req.headers['x-actor-uid'].trim() : '';
    if (!uidHeader || !VALID_ID_REGEX.test(uidHeader)) {
      return null;
    }
    const email =
      typeof req.headers['x-actor-email'] === 'string'
        ? req.headers['x-actor-email'].trim()
        : undefined;
    const displayName =
      typeof req.headers['x-actor-name'] === 'string'
        ? req.headers['x-actor-name'].trim()
        : undefined;
    const verifiedHeader =
      typeof req.headers['x-actor-email-verified'] === 'string'
        ? req.headers['x-actor-email-verified'].trim().toLowerCase()
        : 'false';
    const rawAuthTime =
      typeof req.headers['x-actor-auth-time'] === 'string'
        ? Number(req.headers['x-actor-auth-time'].trim())
        : NaN;
    return {
      uid: uidHeader,
      email,
      displayName,
      emailVerified: verifiedHeader === 'true',
      authTime: Number.isFinite(rawAuthTime) ? Math.floor(rawAuthTime) : undefined,
    };
  };
}
