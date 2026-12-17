/**
 * Cloud Scheduler OIDC Authentication & Verification for Internal Maintenance (`P1-10`).
 *
 * Security Guarantees:
 * - Zero shared-secret headers or unauthenticated triggers: verifies Google Cloud
 *   OIDC RS256 Bearer JWT tokens against Google's public JWKS (`https://www.googleapis.com/oauth2/v3/certs`).
 * - Enforces exact `iss`, `aud === MAINTENANCE_OIDC_AUDIENCE`, `exp`/`nbf` validity,
 *   `email_verified === true`, and `email === MAINTENANCE_OIDC_SERVICE_ACCOUNT_EMAIL`.
 * - Fails closed (`503 MAINTENANCE_OIDC_MISCONFIGURED`) if server env configuration
 *   is incomplete, and `401`/`403` on missing, expired, tampered, or untrusted tokens.
 */

import crypto from 'node:crypto';
import type { Request, Response } from 'express';

export const DEFAULT_GOOGLE_OIDC_JWKS_URI = 'https://www.googleapis.com/oauth2/v3/certs';
const ACCEPTED_GOOGLE_ISSUERS = new Set([
  'https://accounts.google.com',
  'accounts.google.com',
]);
const CLOCK_SKEW_SECONDS = 30;
const JWKS_CACHE_TTL_MS = 5 * 60_000;

export interface MaintenanceOidcConfig {
  audience: string;
  serviceAccountEmail: string;
  jwksUri: string;
}

export interface GoogleOidcJwk {
  kty: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  [key: string]: unknown;
}

export interface GoogleOidcJwksResponse {
  keys: GoogleOidcJwk[];
}

export type JwksFetcher = (jwksUri: string) => Promise<GoogleOidcJwksResponse>;

export interface VerifiedMaintenanceOidcClaims {
  email: string;
  sub: string;
  iss: string;
  aud: string;
  exp: number;
}

export type MaintenanceOidcVerifyResult =
  | { ok: true; claims: VerifiedMaintenanceOidcClaims }
  | {
      ok: false;
      httpStatus: 401 | 403 | 503;
      code: string;
      messageEn: string;
      messageAr: string;
    };

export interface ScheduledMaintenanceExecutionInput {
  schedulerEmail: string;
  schedulerSub: string;
  idempotencyKey?: string;
  batchLimit?: number;
  cursorJobId?: string;
  cursorPromoId?: string;
  cursorJob?: string;
  cursorPromo?: string;
}

export type ScheduledMaintenanceExecutionResult =
  | { ok: true; httpStatus: number; data: Record<string, unknown> }
  | {
      ok: false;
      httpStatus: number;
      code: string;
      messageEn: string;
      messageAr: string;
    };

const cachedJwksByUri = new Map<
  string,
  { fetchedAtMs: number; response: GoogleOidcJwksResponse }
>();

export function clearMaintenanceJwksCacheForTests(): void {
  cachedJwksByUri.clear();
}

export function resolveMaintenanceOidcConfig(
  env: Record<string, string | undefined> = process.env
): MaintenanceOidcConfig | null {
  const audience = (env.MAINTENANCE_OIDC_AUDIENCE ?? '').trim();
  const serviceAccountEmail = (env.MAINTENANCE_OIDC_SERVICE_ACCOUNT_EMAIL ?? '')
    .trim()
    .toLowerCase();
  const jwksUri =
    (env.MAINTENANCE_OIDC_JWKS_URI ?? DEFAULT_GOOGLE_OIDC_JWKS_URI).trim() ||
    DEFAULT_GOOGLE_OIDC_JWKS_URI;

  if (!audience || !serviceAccountEmail) {
    return null;
  }

  return {
    audience,
    serviceAccountEmail,
    jwksUri,
  };
}

function decodeBase64UrlToBuffer(segment: string): Buffer | null {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    return Buffer.from(segment, 'base64url');
  } catch {
    return null;
  }
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  const buf = decodeBase64UrlToBuffer(segment);
  if (!buf) return null;
  try {
    const parsed = JSON.parse(buf.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

const JWKS_FETCH_TIMEOUT_MS = 5_000;

async function defaultJwksFetcher(jwksUri: string): Promise<GoogleOidcJwksResponse> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), JWKS_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(jwksUri, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`JWKS HTTP ${res.status}`);
    }
    const json = (await res.json()) as unknown;
    if (
      !json ||
      typeof json !== 'object' ||
      !Array.isArray((json as { keys?: unknown }).keys)
    ) {
      throw new Error('Malformed JWKS payload');
    }
    return json as GoogleOidcJwksResponse;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function resolveJwkByKid(params: {
  jwksUri: string;
  kid: string;
  jwksFetcher?: JwksFetcher;
  nowMs: number;
}): Promise<GoogleOidcJwk | null> {
  if (params.jwksFetcher) {
    const jwks = await params.jwksFetcher(params.jwksUri);
    const match = jwks.keys.find((k) => k && k.kid === params.kid && k.kty === 'RSA');
    return match ?? null;
  }

  const cached = cachedJwksByUri.get(params.jwksUri);
  if (cached && params.nowMs - cached.fetchedAtMs < JWKS_CACHE_TTL_MS) {
    const hit = cached.response.keys.find(
      (k) => k && k.kid === params.kid && k.kty === 'RSA'
    );
    if (hit) return hit;
  }

  const fresh = await defaultJwksFetcher(params.jwksUri);
  cachedJwksByUri.set(params.jwksUri, { fetchedAtMs: params.nowMs, response: fresh });
  return fresh.keys.find((k) => k && k.kid === params.kid && k.kty === 'RSA') ?? null;
}

function timingSafeEmailEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function verifyGoogleOidcJwt(params: {
  token: string;
  config: MaintenanceOidcConfig;
  jwksFetcher?: JwksFetcher;
  nowMs?: number;
}): Promise<MaintenanceOidcVerifyResult> {
  const nowMs = params.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const rawToken = params.token.trim();
  const parts = rawToken.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'INVALID_OIDC_TOKEN',
      messageEn: 'Malformed OIDC JWT.',
      messageAr: 'رمز المصادقة OIDC غير صالح.',
    };
  }

  const [encodedHeader, encodedPayload, encodedSig] = parts;
  const header = decodeBase64UrlJson(encodedHeader);
  const payload = decodeBase64UrlJson(encodedPayload);
  const sigBuf = decodeBase64UrlToBuffer(encodedSig);
  if (!header || !payload || !sigBuf || sigBuf.length === 0) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'INVALID_OIDC_TOKEN',
      messageEn: 'Malformed OIDC JWT encoding.',
      messageAr: 'تنسيق رمز المصادقة OIDC غير صالح.',
    };
  }

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid.trim()) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'INVALID_OIDC_TOKEN',
      messageEn: 'Unsupported OIDC JWT algorithm or missing key id.',
      messageAr: 'خوارزمية أو معرف مفتاح رمز OIDC غير مدعوم.',
    };
  }

  let jwk: GoogleOidcJwk | null = null;
  try {
    jwk = await resolveJwkByKid({
      jwksUri: params.config.jwksUri,
      kid: header.kid.trim(),
      jwksFetcher: params.jwksFetcher,
      nowMs,
    });
  } catch {
    return {
      ok: false,
      httpStatus: 503,
      code: 'OIDC_JWKS_UNAVAILABLE',
      messageEn: 'Unable to fetch Google OIDC signing keys.',
      messageAr: 'تعذر جلب مفاتيح التحقق من Google OIDC.',
    };
  }

  if (!jwk || (jwk.alg && jwk.alg !== 'RS256')) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'INVALID_OIDC_TOKEN',
      messageEn: 'OIDC signing key was not found in Google JWKS.',
      messageAr: 'مفتاح التوقيع غير موجود في مفاتيح Google JWKS.',
    };
  }

  let signatureValid = false;
  try {
    const publicKey = crypto.createPublicKey({
      key: jwk as crypto.JsonWebKey,
      format: 'jwk',
    });
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${encodedHeader}.${encodedPayload}`);
    verifier.end();
    signatureValid = verifier.verify(publicKey, sigBuf);
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'INVALID_OIDC_SIGNATURE',
      messageEn: 'OIDC JWT signature verification failed.',
      messageAr: 'فشل التحقق من توقيع رمز OIDC.',
    };
  }

  const iss = typeof payload.iss === 'string' ? payload.iss.trim() : '';
  if (!ACCEPTED_GOOGLE_ISSUERS.has(iss)) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'INVALID_OIDC_ISSUER',
      messageEn: 'Untrusted OIDC token issuer.',
      messageAr: 'مصدر رمز OIDC غير موثوق.',
    };
  }

  const aud = typeof payload.aud === 'string' ? payload.aud.trim() : '';
  if (!aud || aud !== params.config.audience) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'INVALID_OIDC_AUDIENCE',
      messageEn: 'OIDC token audience does not match maintenance endpoint.',
      messageAr: 'جمهور رمز OIDC لا يطابق نقطة الصيانة المجدولة.',
    };
  }

  const exp = typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp : null;
  if (exp === null || exp <= nowSec - CLOCK_SKEW_SECONDS) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'OIDC_TOKEN_EXPIRED',
      messageEn: 'OIDC token has expired.',
      messageAr: 'انتهت صلاحية رمز OIDC.',
    };
  }

  if (payload.nbf !== undefined) {
    const nbf = typeof payload.nbf === 'number' && Number.isFinite(payload.nbf) ? payload.nbf : null;
    if (nbf === null || nbf > nowSec + CLOCK_SKEW_SECONDS) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'OIDC_TOKEN_NOT_YET_VALID',
        messageEn: 'OIDC token is not valid yet.',
        messageAr: 'رمز OIDC غير ساري بعد.',
      };
    }
  }

  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  const emailVerified = payload.email_verified === true;
  if (
    !emailVerified ||
    !email ||
    !timingSafeEmailEqual(email, params.config.serviceAccountEmail)
  ) {
    return {
      ok: false,
      httpStatus: 403,
      code: 'FORBIDDEN_OIDC_CALLER',
      messageEn: 'OIDC caller service account is not authorized for scheduled maintenance.',
      messageAr: 'حساب الخدمة المرسل غير مصرح له بتشغيل الصيانة المجدولة.',
    };
  }

  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : email;
  return {
    ok: true,
    claims: {
      email,
      sub: sub || email,
      iss,
      aud,
      exp,
    },
  };
}

function extractBearerHeaderToken(req: Request): string | null {
  const raw = req.headers.authorization;
  if (typeof raw !== 'string') return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(raw.trim());
  if (!match) return null;
  const token = match[1]?.trim() ?? '';
  if (!token || token.length > 16_384) return null;
  return token;
}

export function createScheduledMaintenanceHandler(options: {
  executeMaintenance: (
    input: ScheduledMaintenanceExecutionInput
  ) => Promise<ScheduledMaintenanceExecutionResult>;
  envSource?: () => Record<string, string | undefined>;
  jwksFetcher?: JwksFetcher;
  nowMs?: () => number;
}): (req: Request, res: Response) => Promise<void> {
  const envSource = options.envSource ?? (() => process.env);

  return async (req: Request, res: Response): Promise<void> => {
    const config = resolveMaintenanceOidcConfig(envSource());
    if (!config) {
      res.status(503).json({
        ok: false,
        code: 'MAINTENANCE_OIDC_MISCONFIGURED',
        messageEn:
          'Scheduled maintenance requires MAINTENANCE_OIDC_AUDIENCE and MAINTENANCE_OIDC_SERVICE_ACCOUNT_EMAIL.',
        messageAr: 'تشغيل الصيانة المجدولة يتطلب ضبط إعدادات التحقق OIDC على الخادم.',
      });
      return;
    }

    const token = extractBearerHeaderToken(req);
    if (!token) {
      res.status(401).json({
        ok: false,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authorization: Bearer <OIDC JWT> header is required.',
        messageAr: 'يلزم إرسال رمز مصادقة OIDC صالح في ترويسة Authorization.',
      });
      return;
    }

    const verified = await verifyGoogleOidcJwt({
      token,
      config,
      jwksFetcher: options.jwksFetcher,
      nowMs: options.nowMs?.(),
    });
    if (!verified.ok) {
      res.status(verified.httpStatus).json({
        ok: false,
        code: verified.code,
        messageEn: verified.messageEn,
        messageAr: verified.messageAr,
      });
      return;
    }

    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};

    const result = await options.executeMaintenance({
      schedulerEmail: verified.claims.email,
      schedulerSub: verified.claims.sub,
      idempotencyKey:
        typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined,
      batchLimit: typeof body.batchLimit === 'number' ? body.batchLimit : undefined,
      cursorJobId: typeof body.cursorJobId === 'string' ? body.cursorJobId : undefined,
      cursorPromoId:
        typeof body.cursorPromoId === 'string' ? body.cursorPromoId : undefined,
      cursorJob: typeof body.cursorJob === 'string' ? body.cursorJob : undefined,
      cursorPromo: typeof body.cursorPromo === 'string' ? body.cursorPromo : undefined,
    });

    if (!result.ok) {
      res.status(result.httpStatus).json({
        ok: false,
        code: result.code,
        messageEn: result.messageEn,
        messageAr: result.messageAr,
      });
      return;
    }

    res.status(result.httpStatus).json({
      ok: true,
      ...result.data,
    });
  };
}
