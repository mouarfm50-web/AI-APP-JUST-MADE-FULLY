/**
 * Express HTTP Security Hardening (P1-07):
 * - Helmet security headers with SPA/Firebase/Google-Fonts/Paymob-compatible CSP
 * - Explicit restricted CORS allowlist derived from APP_URL / CORS_ALLOWED_ORIGINS
 *   (no wildcard `*` with credentials; Paymob server-to-server webhooks bypassed cleanly)
 * - Route-specific rate limiting combining authenticated-UID keying + IP-layer protection
 *   honoring Express `trust proxy: 1`.
 *
 * IMPORTANT DEPLOYMENT LIMITATION (Cloud Run / Multi-Instance):
 * `express-rate-limit`'s built-in MemoryStore is process-local to a single container instance
 * and resets on container restarts / scale-out. It provides real single-instance protection
 * and deterministic abuse throttling, NOT globally distributed rate limiting across multiple
 * Cloud Run revisions/instances. For global distributed enforcement in production, attach a
 * shared Redis / Google Cloud Memorystore store and/or Google Cloud Armor rate-limiting rules.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';

export interface RouteRateLimitConfig {
  windowMs: number;
  maxPerIdentity: number;
  maxPerIp: number;
}

export interface RateLimitOverrides {
  me?: Partial<RouteRateLimitConfig>;
  paymobIntention?: Partial<RouteRateLimitConfig>;
  paymobRead?: Partial<RouteRateLimitConfig>;
  jobsMine?: Partial<RouteRateLimitConfig>;
  jobsOpen?: Partial<RouteRateLimitConfig>;
  jobsPublish?: Partial<RouteRateLimitConfig>;
  jobsAccept?: Partial<RouteRateLimitConfig>;
  jobsCancel?: Partial<RouteRateLimitConfig>;
  matchMessages?: Partial<RouteRateLimitConfig>;
  admin?: Partial<RouteRateLimitConfig>;
  marketplaceConfig?: Partial<RouteRateLimitConfig>;
  internalMaintenance?: Partial<RouteRateLimitConfig>;
  accountDeletion?: Partial<RouteRateLimitConfig>;
}

export interface HttpSecurityOptions {
  isProduction?: boolean;
  appUrl?: string;
  additionalAllowedOrigins?: string[];
  enableHsts?: boolean;
  cspFrameAncestors?: string[];
  rateLimitOverrides?: RateLimitOverrides;
  /**
   * Optional async/sync resolver that returns a verified authenticated user ID (UID)
   * for UID-scoped rate-limit bucketing. Must NEVER trust spoofable client headers in
   * production; when null/rejected, requests safely fall back to IP-based limiting.
   */
  resolveIdentityUid?: (req: Request) => Promise<string | null> | string | null;
}

const DEFAULT_DEV_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

const DEFAULT_RATE_LIMITS: Record<keyof RateLimitOverrides, RouteRateLimitConfig> = {
  me: { windowMs: 60_000, maxPerIdentity: 60, maxPerIp: 120 },
  paymobIntention: { windowMs: 60_000, maxPerIdentity: 10, maxPerIp: 30 },
  paymobRead: { windowMs: 60_000, maxPerIdentity: 60, maxPerIp: 120 },
  jobsMine: { windowMs: 60_000, maxPerIdentity: 60, maxPerIp: 120 },
  jobsOpen: { windowMs: 60_000, maxPerIdentity: 60, maxPerIp: 120 },
  jobsPublish: { windowMs: 60_000, maxPerIdentity: 15, maxPerIp: 45 },
  jobsAccept: { windowMs: 60_000, maxPerIdentity: 20, maxPerIp: 60 },
  jobsCancel: { windowMs: 60_000, maxPerIdentity: 20, maxPerIp: 60 },
  matchMessages: { windowMs: 60_000, maxPerIdentity: 60, maxPerIp: 120 },
  admin: { windowMs: 60_000, maxPerIdentity: 60, maxPerIp: 120 },
  marketplaceConfig: { windowMs: 60_000, maxPerIdentity: 120, maxPerIp: 240 },
  internalMaintenance: { windowMs: 60_000, maxPerIdentity: 15, maxPerIp: 30 },
  accountDeletion: { windowMs: 60_000, maxPerIdentity: 15, maxPerIp: 45 },
};

export function normalizeOrigin(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveAllowedCorsOrigins(options?: {
  env?: NodeJS.ProcessEnv;
  isProduction?: boolean;
  appUrl?: string;
  additionalAllowedOrigins?: string[];
}): Set<string> {
  const env = options?.env ?? process.env;
  const isProduction =
    options?.isProduction ?? (env.NODE_ENV ?? 'development').trim().toLowerCase() === 'production';

  const origins = new Set<string>();

  const primaryOrigin = normalizeOrigin(options?.appUrl ?? env.APP_URL);
  if (primaryOrigin) {
    origins.add(primaryOrigin);
  }

  const rawEnvExtra = env.CORS_ALLOWED_ORIGINS ?? '';
  for (const part of rawEnvExtra.split(',')) {
    const normalized = normalizeOrigin(part);
    if (normalized) origins.add(normalized);
  }

  if (options?.additionalAllowedOrigins) {
    for (const part of options.additionalAllowedOrigins) {
      const normalized = normalizeOrigin(part);
      if (normalized) origins.add(normalized);
    }
  }

  if (!isProduction) {
    for (const devOrigin of DEFAULT_DEV_ORIGINS) {
      origins.add(devOrigin);
    }
  }

  return origins;
}

export function isHttpsAppUrl(rawUrl: string | undefined | null): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    return new URL(rawUrl.trim()).protocol === 'https:';
  } catch {
    return false;
  }
}

export function isAiStudioPreviewUrl(rawUrl: string | undefined | null): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const host = new URL(rawUrl.trim()).hostname.toLowerCase();
    return (
      host.startsWith('ais-dev-') ||
      host.startsWith('ais-pre-') ||
      host === 'aistudio.google.com' ||
      host.endsWith('.usercontent.goog')
    );
  } catch {
    return false;
  }
}

export function createHelmetMiddleware(options?: {
  isProduction?: boolean;
  appUrl?: string;
  enableHsts?: boolean;
  cspFrameAncestors?: string[];
  webhookOnly?: boolean;
}): RequestHandler {
  const isProduction =
    options?.isProduction ??
    (process.env.NODE_ENV ?? 'development').trim().toLowerCase() === 'production';
  const effectiveAppUrl = options?.appUrl ?? process.env.APP_URL;
  const shouldEnableHsts =
    options?.enableHsts ?? (isProduction && isHttpsAppUrl(effectiveAppUrl));

  if (options?.webhookOnly) {
    // Production Cloud Run webhook-only services terminate TLS at the load balancer and
    // typically omit APP_URL (deploy/cloudrun-webhook.yaml). Emit HSTS by default in production
    // unless an explicit non-HTTPS appUrl or enableHsts: false is supplied.
    const shouldEnableWebhookHsts =
      options?.enableHsts ??
      (isProduction && (!effectiveAppUrl || isHttpsAppUrl(effectiveAppUrl)));

    return helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'none'"],
        },
      },
      frameguard: { action: 'deny' },
      xContentTypeOptions: true,
      referrerPolicy: { policy: 'no-referrer' },
      hsts: shouldEnableWebhookHsts
        ? { maxAge: 31_536_000, includeSubDomains: true, preload: false }
        : false,
      crossOriginEmbedderPolicy: false,
    });
  }

  const allowPreviewEmbedding = !isProduction || isAiStudioPreviewUrl(effectiveAppUrl);

  const scriptSrc = isProduction
    ? ["'self'", 'https://apis.google.com', 'https://www.gstatic.com']
    : ["'self'", "'unsafe-inline'", 'https://apis.google.com', 'https://www.gstatic.com'];

  const connectSrc = [
    "'self'",
    'https://identitytoolkit.googleapis.com',
    'https://securetoken.googleapis.com',
    'https://firestore.googleapis.com',
    'https://firebasestorage.googleapis.com',
    'https://storage.googleapis.com',
    'https://*.googleapis.com',
    'https://*.firebaseio.com',
    'wss://*.firebaseio.com',
    'https://*.firebaseapp.com',
    'https://accept.paymob.com',
    ...(isProduction ? [] : ['ws://localhost:*', 'ws://127.0.0.1:*', 'http://localhost:*']),
  ];

  const frameAncestors =
    options?.cspFrameAncestors && options.cspFrameAncestors.length > 0
      ? options.cspFrameAncestors
      : allowPreviewEmbedding
      ? ["'self'", 'https://aistudio.google.com', 'https://*.usercontent.goog']
      : ["'none'"];

  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        objectSrc: ["'none'"],
        scriptSrc,
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
        imgSrc: [
          "'self'",
          'data:',
          'blob:',
          'https://firebasestorage.googleapis.com',
          'https://storage.googleapis.com',
          'https://*.googleusercontent.com',
        ],
        connectSrc,
        frameSrc: [
          "'self'",
          'https://*.firebaseapp.com',
          'https://accounts.google.com',
          'https://accept.paymob.com',
        ],
        formAction: ["'self'", 'https://accept.paymob.com'],
        frameAncestors,
      },
    },
    frameguard: allowPreviewEmbedding ? false : { action: 'deny' },
    xContentTypeOptions: true,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    hsts: shouldEnableHsts
      ? { maxAge: 31_536_000, includeSubDomains: true, preload: false }
      : false,
    // Keep Firebase Auth signInWithPopup working cleanly
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    crossOriginEmbedderPolicy: false,
  });
}

export function createCorsMiddleware(options?: {
  env?: NodeJS.ProcessEnv;
  isProduction?: boolean;
  appUrl?: string;
  additionalAllowedOrigins?: string[];
  bypassPaths?: string[];
}): RequestHandler {
  const allowedOrigins = resolveAllowedCorsOrigins(options);
  const bypassPaths = new Set(options?.bypassPaths ?? ['/api/payments/paymob/webhook']);

  const corsHandler = cors({
    origin: (origin, callback) => {
      // Non-browser / server-to-server / same-origin requests without Origin header are allowed
      if (!origin) {
        callback(null, true);
        return;
      }
      const normalized = normalizeOrigin(origin);
      if (normalized && allowedOrigins.has(normalized)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'X-Idempotency-Key'],
    exposedHeaders: ['RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'Retry-After'],
    maxAge: 600,
    optionsSuccessStatus: 204,
  });

  return (req: Request, res: Response, next: NextFunction): void => {
    // Paymob webhooks are server-to-server and must NEVER be affected by browser CORS rules
    if (bypassPaths.has(req.path)) {
      next();
      return;
    }

    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string' && originHeader.trim().length > 0) {
      const normalized = normalizeOrigin(originHeader);
      if (!normalized || !allowedOrigins.has(normalized)) {
        res.setHeader('Vary', 'Origin');
        res.status(403).json({
          ok: false,
          code: 'CORS_ORIGIN_FORBIDDEN',
          messageEn: 'Cross-origin request from this origin is not permitted.',
          messageAr: 'طلب عبر النطاق غير مسموح به من هذا المصدر.',
        });
        return;
      }
    }

    corsHandler(req, res, next);
  };
}

function normalizedClientIp(req: Request): string {
  const rawIp = req.ip || req.socket?.remoteAddress || '127.0.0.1';
  return ipKeyGenerator(rawIp);
}

function createTwoLayerRouteLimiter(
  bucketName: string,
  config: RouteRateLimitConfig,
  resolveIdentityUid?: (req: Request) => Promise<string | null> | string | null
): RequestHandler {
  const rateLimitMessage = {
    ok: false,
    code: 'RATE_LIMIT_EXCEEDED',
    messageEn: 'Too many requests. Please wait a moment and try again.',
    messageAr: 'تم تجاوز الحد المسموح من الطلبات. يرجى الانتظار قليلاً ثم المحاولة مرة أخرى.',
  };

  // Layer 1: IP-level ceiling (protects unauthenticated floods & multi-account single-IP abuse)
  const ipLimiter = rateLimit({
    windowMs: config.windowMs,
    limit: config.maxPerIp,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => `${bucketName}:ip:${normalizedClientIp(req)}`,
    handler: (_req, res) => {
      res.status(429).json(rateLimitMessage);
    },
    validate: { xForwardedForHeader: false },
  });

  // Layer 2: Authenticated UID-level limiter (isolates authenticated users sharing a NAT/CGNAT IP;
  // falls back to IP key when no verified identity is present)
  const identityLimiter = rateLimit({
    windowMs: config.windowMs,
    limit: config.maxPerIdentity,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: async (req) => {
      if (resolveIdentityUid) {
        try {
          const uid = await resolveIdentityUid(req);
          if (uid && uid.trim()) {
            return `${bucketName}:uid:${uid.trim()}`;
          }
        } catch {
          // Fall back safely to IP bucket on unauthenticated/invalid tokens
        }
      }
      return `${bucketName}:anon:${normalizedClientIp(req)}`;
    },
    handler: (_req, res) => {
      res.status(429).json(rateLimitMessage);
    },
    validate: { xForwardedForHeader: false },
  });

  return (req: Request, res: Response, next: NextFunction): void => {
    ipLimiter(req, res, (ipErr?: unknown) => {
      if (ipErr || res.headersSent) {
        if (ipErr) next(ipErr);
        return;
      }
      identityLimiter(req, res, next);
    });
  };
}

export interface RouteRateLimiters {
  me: RequestHandler;
  paymobIntention: RequestHandler;
  paymobRead: RequestHandler;
  jobsMine: RequestHandler;
  jobsOpen: RequestHandler;
  jobsPublish: RequestHandler;
  jobsAccept: RequestHandler;
  jobsCancel: RequestHandler;
  matchMessages: RequestHandler;
  admin: RequestHandler;
  marketplaceConfig: RequestHandler;
  internalMaintenance: RequestHandler;
  accountDeletion: RequestHandler;
}

export function createRouteRateLimiters(options?: {
  overrides?: RateLimitOverrides;
  resolveIdentityUid?: (req: Request) => Promise<string | null> | string | null;
}): RouteRateLimiters {
  const mergeCfg = (key: keyof RateLimitOverrides): RouteRateLimitConfig => ({
    ...DEFAULT_RATE_LIMITS[key],
    ...(options?.overrides?.[key] ?? {}),
  });

  return {
    me: createTwoLayerRouteLimiter('me', mergeCfg('me'), options?.resolveIdentityUid),
    paymobIntention: createTwoLayerRouteLimiter(
      'paymob_intention',
      mergeCfg('paymobIntention'),
      options?.resolveIdentityUid
    ),
    paymobRead: createTwoLayerRouteLimiter(
      'paymob_read',
      mergeCfg('paymobRead'),
      options?.resolveIdentityUid
    ),
    jobsMine: createTwoLayerRouteLimiter(
      'jobs_mine',
      mergeCfg('jobsMine'),
      options?.resolveIdentityUid
    ),
    jobsOpen: createTwoLayerRouteLimiter(
      'jobs_open',
      mergeCfg('jobsOpen'),
      options?.resolveIdentityUid
    ),
    jobsPublish: createTwoLayerRouteLimiter(
      'jobs_publish',
      mergeCfg('jobsPublish'),
      options?.resolveIdentityUid
    ),
    jobsAccept: createTwoLayerRouteLimiter(
      'jobs_accept',
      mergeCfg('jobsAccept'),
      options?.resolveIdentityUid
    ),
    jobsCancel: createTwoLayerRouteLimiter(
      'jobs_cancel',
      mergeCfg('jobsCancel'),
      options?.resolveIdentityUid
    ),
    matchMessages: createTwoLayerRouteLimiter(
      'match_messages',
      mergeCfg('matchMessages'),
      options?.resolveIdentityUid
    ),
    admin: createTwoLayerRouteLimiter('admin', mergeCfg('admin'), options?.resolveIdentityUid),
    marketplaceConfig: createTwoLayerRouteLimiter(
      'marketplace_config',
      mergeCfg('marketplaceConfig'),
      options?.resolveIdentityUid
    ),
    internalMaintenance: createTwoLayerRouteLimiter(
      'internal_maintenance',
      mergeCfg('internalMaintenance'),
      options?.resolveIdentityUid
    ),
    accountDeletion: createTwoLayerRouteLimiter(
      'account_deletion',
      mergeCfg('accountDeletion'),
      options?.resolveIdentityUid
    ),
  };
}
