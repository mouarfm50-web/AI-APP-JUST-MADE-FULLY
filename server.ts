import 'dotenv/config';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadWebhookPaymobConfigFromEnv,
  PaymobPaymentService,
  type PaymobBillingDataInput,
} from './src/backend/paymob.ts';
import {
  classifyFirestoreError,
  createLazyFirestoreAdapterFromEnv,
  initializeWebhookPersistenceFromEnv,
  type WebhookPersistenceMode,
} from './src/backend/firestorePaymobAdapter.ts';
import {
  createCorsMiddleware,
  createHelmetMiddleware,
  createRouteRateLimiters,
  type HttpSecurityOptions,
} from './src/backend/httpSecurity.ts';

function createPersistenceRequiredRouter(scope: string): express.Router {
  const router = express.Router();
  router.use((_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(503).json({
      ok: false,
      code: 'PERSISTENCE_REQUIRED',
      messageEn: `Durable Firestore persistence is required for ${scope} backend operations.`,
      messageAr: 'يتطلب هذا المسار تفعيل قاعدة بيانات Firestore الدائمة على الخادم.',
    });
  });
  return router;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export interface PaymobAuthenticatedActor {
  uid: string;
  email?: string;
  emailVerified?: boolean;
}

export type PaymobActorResolution =
  | { ok: true; actor: PaymobAuthenticatedActor }
  | { ok: false; httpStatus: number; code: string; messageEn: string; messageAr: string };

export interface PaymobRouterOptions {
  requireAuth?: boolean;
  requirePersistence?: boolean;
  resolveActor?: (req: Request) => Promise<PaymobActorResolution> | PaymobActorResolution;
  isFullAdmin?: (actor: PaymobAuthenticatedActor) => Promise<boolean> | boolean;
  assertAccountActive?: (
    uid: string
  ) =>
    | Promise<
        | { ok: true }
        | { ok: false; httpStatus: number; code: string; messageEn: string; messageAr: string }
      >
    | { ok: true }
    | { ok: false; httpStatus: number; code: string; messageEn: string; messageAr: string };
}

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void> | void
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function sanitizedJsonErrorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (res.headersSent) return;
  const errObj = err && typeof err === 'object' ? (err as { code?: unknown; status?: unknown }) : {};
  const rawCode = errObj.code;
  const code = typeof rawCode === 'string' ? rawCode.toLowerCase() : '';
  const isTransient =
    rawCode === 4 ||
    rawCode === 8 ||
    rawCode === 10 ||
    rawCode === 14 ||
    code.includes('unavailable') ||
    code.includes('deadline-exceeded') ||
    code.includes('aborted') ||
    code.includes('resource-exhausted');
  const status =
    typeof errObj.status === 'number' && errObj.status >= 400 && errObj.status < 500
      ? errObj.status
      : isTransient
      ? 503
      : 500;
  res.status(status).json({
    ok: false,
    code: isTransient ? 'SERVICE_UNAVAILABLE' : status === 400 ? 'INVALID_REQUEST' : 'INTERNAL_ERROR',
    messageEn: isTransient
      ? 'Payment persistence backend is temporarily unavailable. Please retry.'
      : status === 400
      ? 'Malformed request payload.'
      : 'An internal server error occurred.',
  });
}

export function createPaymobRouter(
  service: PaymobPaymentService,
  options?: PaymobRouterOptions
): express.Router {
  const router = express.Router();
  const requireAuth = Boolean(options?.requireAuth);
  const requirePersistence = Boolean(options?.requirePersistence);

  const ensureDurablePersistence = (res: Response): boolean => {
    if (requirePersistence && !service.hasPersistentAdapter()) {
      res.status(503).json({
        ok: false,
        code: 'PERSISTENCE_REQUIRED',
        messageEn: 'Durable Firestore persistence is required for payment operations in production.',
      });
      return false;
    }
    return true;
  };

  const requireAuthenticatedActor = async (
    req: Request,
    res: Response
  ): Promise<PaymobAuthenticatedActor | null> => {
    if (!requireAuth) return null;
    if (!options?.resolveActor) {
      res.status(503).json({
        ok: false,
        code: 'AUTH_NOT_CONFIGURED',
        messageEn: 'Payment route authentication is not configured.',
      });
      return null;
    }
    const resolved = await options.resolveActor(req);
    if (!resolved.ok) {
      res.status(resolved.httpStatus).json({
        ok: false,
        code: resolved.code,
        messageEn: resolved.messageEn,
        messageAr: resolved.messageAr,
      });
      return null;
    }
    return resolved.actor;
  };

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // 1. Safe public readiness check (NEVER exposes secrets or credentials)
  router.get(
    '/config',
    asyncRoute(async (_req: Request, res: Response) => {
      res.json(await service.getPublicConfigStatusAsync());
    })
  );

  // 2. Create Paymob Intention (server-side only, returns Unified Checkout URL)
  router.post(
    '/intention',
    asyncRoute(async (req: Request, res: Response) => {
      if (!ensureDurablePersistence(res)) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      let userId = typeof body.userId === 'string' ? body.userId.trim() : '';

      if (requireAuth) {
        const actor = await requireAuthenticatedActor(req, res);
        if (!actor) return;
        if (!actor.emailVerified) {
          res.status(403).json({
            ok: false,
            code: 'EMAIL_NOT_VERIFIED',
            messageEn: 'A verified email address is required before topping up your wallet.',
            messageAr: 'يجب توثيق البريد الإلكتروني أولاً قبل شحن المحفظة.',
          });
          return;
        }
        if (userId && userId !== actor.uid) {
          res.status(403).json({
            ok: false,
            code: 'FORBIDDEN_USER_MISMATCH',
            messageEn: 'Cannot create a payment intention on behalf of another user.',
            messageAr: 'لا يمكن إنشاء عملية شحن نيابةً عن مستخدم آخر.',
          });
          return;
        }
        userId = actor.uid;
      }

      if (userId && options?.assertAccountActive) {
        const activeCheck = await options.assertAccountActive(userId);
        if (!activeCheck.ok) {
          res.status(activeCheck.httpStatus).json({
            ok: false,
            code: activeCheck.code,
            messageEn: activeCheck.messageEn,
            messageAr: activeCheck.messageAr,
          });
          return;
        }
      }

      const amountEgp = Number(body.amountEgp);
      const billingRaw = (body.billing ?? {}) as Record<string, unknown>;

      const billing: PaymobBillingDataInput = {
        firstName: typeof billingRaw.firstName === 'string' ? billingRaw.firstName : undefined,
        lastName: typeof billingRaw.lastName === 'string' ? billingRaw.lastName : undefined,
        email: typeof billingRaw.email === 'string' ? billingRaw.email : undefined,
        phoneNumber: typeof billingRaw.phoneNumber === 'string' ? billingRaw.phoneNumber : undefined,
        city: typeof billingRaw.city === 'string' ? billingRaw.city : undefined,
        street: typeof billingRaw.street === 'string' ? billingRaw.street : undefined,
        building: typeof billingRaw.building === 'string' ? billingRaw.building : undefined,
        floor: typeof billingRaw.floor === 'string' ? billingRaw.floor : undefined,
        apartment: typeof billingRaw.apartment === 'string' ? billingRaw.apartment : undefined,
        postalCode: typeof billingRaw.postalCode === 'string' ? billingRaw.postalCode : undefined,
        state: typeof billingRaw.state === 'string' ? billingRaw.state : undefined,
        country: typeof billingRaw.country === 'string' ? billingRaw.country : undefined,
      };

      const result = await service.createTopUpIntention({
        userId,
        amountEgp,
        billing,
        description: typeof body.description === 'string' ? body.description : undefined,
      });

      if (!result.ok) {
        res.status(result.httpStatus).json({
          ok: false,
          code: result.code,
          messageEn: result.messageEn,
          messageAr: result.messageAr,
          ...(result.details ? { details: result.details } : {}),
        });
        return;
      }

      const { transaction, checkoutUrl, sandboxMode } = result.data;
      res.status(201).json({
        ok: true,
        paymentId: transaction.id,
        specialReference: transaction.specialReference,
        intentionId: transaction.intentionId ?? null,
        paymobOrderId: transaction.paymobOrderId ?? null,
        amountEgp: transaction.amountEgp,
        amountCents: transaction.amountCents,
        currency: transaction.currency,
        status: transaction.status,
        sandboxMode,
        checkoutUrl,
        createdAt: transaction.createdAt,
      });
    })
  );

  // 3. Official Paymob Transaction Processed Callback (Server-to-Server Webhook)
  router.post(
    '/webhook',
    asyncRoute(async (req: Request, res: Response) => {
      if (!ensureDurablePersistence(res)) return;
      const queryHmac = typeof req.query.hmac === 'string' ? req.query.hmac : '';
      const headerHmac =
        typeof req.headers['x-paymob-hmac'] === 'string' ? req.headers['x-paymob-hmac'] : '';
      const receivedHmac = (queryHmac || headerHmac).trim();

      const result = await service.handleWebhook({
        body: req.body,
        receivedHmac,
      });

      if (!result.ok) {
        res.status(result.httpStatus).json({
          ok: false,
          code: result.code,
          messageEn: result.messageEn,
        });
        return;
      }

      res.status(200).json({
        ok: true,
        received: true,
        paymentId: result.data.paymentId,
        paymobTransactionId: result.data.paymobTransactionId,
        status: result.data.status,
        duplicate: result.data.duplicate,
        credited: result.data.credited,
        amountEgp: result.data.amountEgp,
        ledgerEntryId: result.data.ledgerEntry?.id ?? null,
      });
    })
  );

  // 4. Official Paymob Transaction Response Redirect Callback (Browser return URL)
  // SECURITY: Never credits wallets here; redirects cleanly to SPA which verifies server status.
  router.get('/callback', (req: Request, res: Response) => {
    const flatQuery: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(req.query)) {
      if (typeof v === 'string') {
        flatQuery[k] = v;
      } else if (Array.isArray(v)) {
        flatQuery[k] = v.map((item) => String(item));
      }
    }

    const verified = service.verifyRedirectCallback(flatQuery);
    const params = new URLSearchParams();
    params.set('payment_provider', 'paymob');
    params.set('payment_status', verified.status);
    params.set('hmac_valid', verified.hmacValid ? 'true' : 'false');
    if (verified.paymentId) params.set('payment_id', verified.paymentId);
    if (verified.paymobTransactionId && VALID_ID_REGEX.test(verified.paymobTransactionId)) {
      params.set('paymob_tx_id', verified.paymobTransactionId);
    }

    res.redirect(302, `/?${params.toString()}`);
  });

  // 5. Query server-verified payment status & credit receipt (Firestore-backed + ownership-guarded)
  router.get(
    '/status/:paymentId',
    asyncRoute(async (req: Request, res: Response) => {
      if (!ensureDurablePersistence(res)) return;
      const actor = requireAuth ? await requireAuthenticatedActor(req, res) : null;
      if (requireAuth && !actor) return;

      const paymentId = String(req.params.paymentId ?? '').trim();
      if (!VALID_ID_REGEX.test(paymentId)) {
        res.status(400).json({ ok: false, code: 'INVALID_INPUT', messageEn: 'Invalid paymentId.' });
        return;
      }

      const tx = await service.getTransactionAsync(paymentId);
      if (!tx) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', messageEn: 'Payment record not found.' });
        return;
      }

      if (requireAuth && actor && tx.userId !== actor.uid) {
        const isAdmin = options?.isFullAdmin ? await options.isFullAdmin(actor) : false;
        if (!isAdmin) {
          res.status(403).json({
            ok: false,
            code: 'FORBIDDEN_PAYMENT_ACCESS',
            messageEn: 'You are not authorized to view this payment transaction.',
            messageAr: 'غير مصرح لك بالاطلاع على هذه المعاملة.',
          });
          return;
        }
      }

      const credit = await service.getCreditByPaymentIdAsync(paymentId, tx);
      res.json({
        ok: true,
        transaction: {
          id: tx.id,
          userId: tx.userId,
          provider: tx.provider,
          mode: tx.mode,
          amountEgp: tx.amountEgp,
          amountCents: tx.amountCents,
          currency: tx.currency,
          status: tx.status,
          specialReference: tx.specialReference,
          intentionId: tx.intentionId ?? null,
          paymobOrderId: tx.paymobOrderId ?? null,
          paymobTransactionId: tx.paymobTransactionId ?? null,
          idempotencyKey: tx.idempotencyKey,
          ledgerEntryId: tx.ledgerEntryId ?? null,
          credited: tx.credited,
          failureReason: tx.failureReason ?? null,
          sourceType: tx.sourceType ?? null,
          sourceSubType: tx.sourceSubType ?? null,
          sourcePanLast4: tx.sourcePanLast4 ?? null,
          createdAt: tx.createdAt,
          updatedAt: tx.updatedAt,
        },
        credit: credit ?? null,
      });
    })
  );

  // 6. List recent Paymob payment attempts & confirmed server credits for a user (Firestore-backed + ownership-guarded)
  router.get(
    '/user/:userId',
    asyncRoute(async (req: Request, res: Response) => {
      if (!ensureDurablePersistence(res)) return;
      const actor = requireAuth ? await requireAuthenticatedActor(req, res) : null;
      if (requireAuth && !actor) return;

      const userId = String(req.params.userId ?? '').trim();
      if (!VALID_ID_REGEX.test(userId)) {
        res.status(400).json({ ok: false, code: 'INVALID_INPUT', messageEn: 'Invalid userId.' });
        return;
      }

      if (requireAuth && actor && userId !== actor.uid) {
        const isAdmin = options?.isFullAdmin ? await options.isFullAdmin(actor) : false;
        if (!isAdmin) {
          res.status(403).json({
            ok: false,
            code: 'FORBIDDEN_PAYMENT_ACCESS',
            messageEn: 'You are not authorized to list payment transactions for another user.',
            messageAr: 'غير مصرح لك بالاطلاع على معاملات مستخدم آخر.',
          });
          return;
        }
      }

      const rawTransactions = await service.listUserTransactionsAsync(userId, 25);
      const transactions = rawTransactions.map((tx) => ({
        id: tx.id,
        userId: tx.userId,
        mode: tx.mode,
        amountEgp: tx.amountEgp,
        currency: tx.currency,
        status: tx.status,
        paymobTransactionId: tx.paymobTransactionId ?? null,
        idempotencyKey: tx.idempotencyKey,
        credited: tx.credited,
        checkoutUrl: tx.status === 'PENDING' ? tx.checkoutUrl ?? null : null,
        failureReason: tx.failureReason ?? null,
        createdAt: tx.createdAt,
        updatedAt: tx.updatedAt,
      }));

      const credits = await service.listUserCreditsAsync(userId, 25);
      res.json({ ok: true, transactions, credits });
    })
  );

  router.use(sanitizedJsonErrorHandler);

  return router;
}

export interface WebhookOnlyAppOptions {
  /** When true (staging/production/Cloud Run), refuses webhook settlement & marks /readyz 503 if durable Firestore adapter is missing. */
  strictPersistence?: boolean;
  persistenceMode?: WebhookPersistenceMode;
  securityOptions?: Pick<HttpSecurityOptions, 'isProduction' | 'appUrl' | 'enableHsts'>;
  readinessProbe?: () => Promise<{
    ok: boolean;
    code?: string;
    messageEn?: string;
    databaseId?: string;
  }>;
}

export function createWebhookOnlyApp(
  service: PaymobPaymentService = new PaymobPaymentService(),
  options?: WebhookOnlyAppOptions
): Express {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(
    createHelmetMiddleware({
      isProduction: options?.securityOptions?.isProduction,
      appUrl: options?.securityOptions?.appUrl,
      enableHsts: options?.securityOptions?.enableHsts,
      webhookOnly: true,
    })
  );
  app.use(express.json({ limit: '256kb' }));
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const strictPersistence = Boolean(options?.strictPersistence);
  const resolvePersistenceMeta = () => {
    const durable = service.hasPersistentAdapter();
    const persistenceMode: WebhookPersistenceMode =
      options?.persistenceMode ?? (durable ? 'FIRESTORE' : 'LOCAL_MEMORY_TEST');
    return {
      durable,
      persistence: durable ? 'firestore' : 'memory',
      persistenceMode,
    } as const;
  };

  // Process liveness probe (checks process + minimal webhook HMAC config; never requires secretKey/publicKey)
  app.get('/healthz', (_req: Request, res: Response) => {
    const cfg = service.getWebhookConfigStatus();
    const meta = resolvePersistenceMeta();
    const liveOk = cfg.configured && (!strictPersistence || meta.durable);
    res.status(liveOk ? 200 : 503).json({
      ok: liveOk,
      service: 'sanayee-paymob-webhook-only',
      mode: cfg.mode,
      configured: cfg.configured,
      persistence: meta.persistence,
      persistenceMode: meta.persistenceMode,
      durable: meta.durable,
    });
  });

  // Payment-processing readiness probe (verifies webhook HMAC config + durable persistence + live Firestore reachability)
  app.get(
    '/readyz',
    asyncRoute(async (_req: Request, res: Response) => {
      const cfg = service.getWebhookConfigStatus();
      const meta = resolvePersistenceMeta();

      if (!cfg.configured) {
        res.status(503).json({
          ok: false,
          ready: false,
          code: 'PAYMOB_NOT_CONFIGURED',
          service: 'sanayee-paymob-webhook-only',
          mode: cfg.mode,
          persistence: meta.persistence,
          persistenceMode: meta.persistenceMode,
          durable: meta.durable,
          reason: 'Paymob webhook verification credentials (PAYMOB_HMAC_SECRET) are incomplete.',
        });
        return;
      }

      if (strictPersistence && !meta.durable) {
        res.status(503).json({
          ok: false,
          ready: false,
          code: 'PERSISTENCE_REQUIRED',
          service: 'sanayee-paymob-webhook-only',
          mode: cfg.mode,
          persistence: meta.persistence,
          persistenceMode: meta.persistenceMode,
          durable: false,
          reason: 'Strict webhook mode requires durable Firestore persistence.',
        });
        return;
      }

      const probe = options?.readinessProbe
        ? await options.readinessProbe()
        : await service.checkPersistenceReadiness();

      if (!probe.ok) {
        res.status(503).json({
          ok: false,
          ready: false,
          code: probe.code ?? 'FIRESTORE_UNAVAILABLE',
          service: 'sanayee-paymob-webhook-only',
          mode: cfg.mode,
          persistence: meta.persistence,
          persistenceMode: meta.persistenceMode,
          durable: meta.durable,
          reason: probe.messageEn ?? 'Durable persistence readiness check failed.',
        });
        return;
      }

      res.status(200).json({
        ok: true,
        ready: true,
        service: 'sanayee-paymob-webhook-only',
        mode: cfg.mode,
        persistence: meta.persistence,
        persistenceMode: meta.persistenceMode,
        durable: meta.durable,
      });
    })
  );

  // Expose ONLY Paymob Transaction Processed Webhook (mandatory HMAC-SHA512 inside handleWebhook)
  app.post(
    '/api/payments/paymob/webhook',
    asyncRoute(async (req: Request, res: Response) => {
      if (strictPersistence && !service.hasPersistentAdapter()) {
        res.status(503).json({
          ok: false,
          code: 'PERSISTENCE_REQUIRED',
          messageEn: 'Durable Firestore persistence is required for webhook settlement.',
        });
        return;
      }

      const queryHmac = typeof req.query.hmac === 'string' ? req.query.hmac : '';
      const headerHmac =
        typeof req.headers['x-paymob-hmac'] === 'string' ? req.headers['x-paymob-hmac'] : '';
      const receivedHmac = (queryHmac || headerHmac).trim();

      let result;
      try {
        result = await service.handleWebhook({
          body: req.body,
          receivedHmac,
        });
      } catch (err) {
        const classified = classifyFirestoreError(err);
        res.status(classified.httpStatus).json({
          ok: false,
          code:
            classified.code === 'FIRESTORE_UNAVAILABLE' ? 'SERVICE_UNAVAILABLE' : classified.code,
          messageEn: classified.messageEn,
        });
        return;
      }

      if (!result.ok) {
        res.status(result.httpStatus).json({
          ok: false,
          code: result.code,
          messageEn: result.messageEn,
        });
        return;
      }

      res.status(200).json({
        ok: true,
        received: true,
        paymentId: result.data.paymentId,
        paymobTransactionId: result.data.paymobTransactionId,
        status: result.data.status,
        duplicate: result.data.duplicate,
        credited: result.data.credited,
        reversed: Boolean(result.data.reversed),
        recoveredReversalEgp: result.data.recoveredReversalEgp ?? 0,
        unrecoveredShortfallEgp: result.data.unrecoveredShortfallEgp ?? 0,
        amountEgp: result.data.amountEgp,
        ledgerEntryId: result.data.ledgerEntry?.id ?? null,
        reversalLedgerEntryId: result.data.reversalLedgerEntry?.id ?? null,
      });
    })
  );

  // Explicitly block every other route (SPA, intention creation, user queries, config)
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ ok: false, code: 'NOT_FOUND' });
  });

  app.use(sanitizedJsonErrorHandler);

  return app;
}

export function createApiApp(
  service: PaymobPaymentService = new PaymobPaymentService(),
  options?: {
    adminRouter?: express.Router;
    jobsRouter?: express.Router;
    meRouter?: express.Router;
    accountDeletionRouter?: express.Router;
    internalMaintenanceHandler?: (req: Request, res: Response) => Promise<void> | void;
    marketplaceConfigProvider?: () => Promise<unknown> | unknown;
    paymobOptions?: PaymobRouterOptions;
    requirePersistence?: boolean;
    adminPersistenceMode?: 'firestore' | 'memory' | 'disabled_fail_closed';
    securityOptions?: HttpSecurityOptions;
  }
): Express {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(
    createHelmetMiddleware({
      isProduction: options?.securityOptions?.isProduction,
      appUrl: options?.securityOptions?.appUrl,
      enableHsts: options?.securityOptions?.enableHsts,
      cspFrameAncestors: options?.securityOptions?.cspFrameAncestors,
    })
  );
  app.use(
    createCorsMiddleware({
      isProduction: options?.securityOptions?.isProduction,
      appUrl: options?.securityOptions?.appUrl,
      additionalAllowedOrigins: options?.securityOptions?.additionalAllowedOrigins,
      bypassPaths: ['/api/payments/paymob/webhook'],
    })
  );
  app.use(express.json({ limit: '256kb' }));

  const rateLimiters = createRouteRateLimiters({
    overrides: options?.securityOptions?.rateLimitOverrides,
    resolveIdentityUid: options?.securityOptions?.resolveIdentityUid,
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, service: 'sanayee-marketplace-server' });
  });

  app.get('/healthz', (_req: Request, res: Response) => {
    const cfg = service.getPublicConfigStatus();
    const durable = service.hasPersistentAdapter();
    res.status(200).json({
      ok: true,
      service: 'sanayee-marketplace-server',
      paymobMode: cfg.mode,
      paymobConfigured: cfg.configured,
      persistence: durable ? 'firestore' : 'memory',
      adminPersistence: options?.adminPersistenceMode ?? (durable ? 'firestore' : 'memory'),
      durable,
    });
  });

  app.get(
    '/readyz',
    asyncRoute(async (_req: Request, res: Response) => {
      const cfg = service.getPublicConfigStatus();
      const durable = service.hasPersistentAdapter();
      const requirePersistence = Boolean(options?.requirePersistence);
      const adminPersistence =
        options?.adminPersistenceMode ?? (durable ? 'firestore' : 'memory');

      if ((requirePersistence && !durable) || adminPersistence === 'disabled_fail_closed') {
        res.status(503).json({
          ok: false,
          ready: false,
          code: 'PERSISTENCE_REQUIRED',
          service: 'sanayee-marketplace-server',
          paymobMode: cfg.mode,
          paymobConfigured: cfg.configured,
          persistence: durable ? 'firestore' : 'memory',
          adminPersistence,
          durable,
          reason: 'Durable Firestore persistence is required in production.',
        });
        return;
      }

      const probe = await service.checkPersistenceReadiness();
      if (!probe.ok) {
        res.status(503).json({
          ok: false,
          ready: false,
          code: probe.code ?? 'FIRESTORE_UNAVAILABLE',
          service: 'sanayee-marketplace-server',
          paymobMode: cfg.mode,
          paymobConfigured: cfg.configured,
          persistence: durable ? 'firestore' : 'memory',
          adminPersistence,
          durable,
          reason: probe.messageEn ?? 'Firestore readiness check failed.',
        });
        return;
      }

      res.status(200).json({
        ok: true,
        ready: true,
        service: 'sanayee-marketplace-server',
        paymobMode: cfg.mode,
        paymobConfigured: cfg.configured,
        persistence: durable ? 'firestore' : 'memory',
        adminPersistence,
        durable,
      });
    })
  );

  // AUD-06: Authoritative public marketplace configuration (settings, fees, categories, regions)
  app.get(
    '/api/marketplace/config',
    rateLimiters.marketplaceConfig,
    asyncRoute(async (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      if (options?.marketplaceConfigProvider) {
        const data = await options.marketplaceConfigProvider();
        res.status(200).json({ ok: true, data });
        return;
      }
      const { createInitialMarketplaceState } = await import('./src/domain/seed.ts');
      const defaults = createInitialMarketplaceState();
      res.status(200).json({
        ok: true,
        data: {
          settings: defaults.settings,
          walkingDeliverySettings: defaults.walkingDeliverySettings,
          feeConfigs: defaults.feeConfigs,
          categories: defaults.categories,
          regions: defaults.regions,
        },
      });
    })
  );

  // P1-10: Cloud Scheduler OIDC-authenticated internal maintenance trigger
  if (options?.internalMaintenanceHandler) {
    app.post(
      '/api/internal/maintenance/run',
      rateLimiters.internalMaintenance,
      asyncRoute(async (req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        await options.internalMaintenanceHandler!(req, res);
      })
    );
  } else {
    app.post('/api/internal/maintenance/run', rateLimiters.internalMaintenance, (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.status(503).json({
        ok: false,
        code: 'PERSISTENCE_REQUIRED',
        messageEn: 'Durable Firestore persistence is required for scheduled maintenance.',
        messageAr: 'تتطلب الصيانة المجدولة تفعيل قاعدة بيانات Firestore الدائمة.',
      });
    });
  }

  // Route-specific rate limits (Paymob webhook POST /api/payments/paymob/webhook is intentionally excluded
  // so legitimate Paymob retries are never dropped; HMAC + idempotency remain enforced unconditionally).
  app.get('/api/payments/paymob/config', rateLimiters.paymobRead);
  app.get('/api/payments/paymob/status/:paymentId', rateLimiters.paymobRead);
  app.get('/api/payments/paymob/user/:userId', rateLimiters.paymobRead);
  app.get('/api/payments/paymob/callback', rateLimiters.paymobRead);
  app.post('/api/payments/paymob/intention', rateLimiters.paymobIntention);
  app.use('/api/payments/paymob', createPaymobRouter(service, options?.paymobOptions));
  if (options?.adminRouter) {
    app.use('/api/admin', rateLimiters.admin, options.adminRouter);
  }
  if (options?.jobsRouter) {
    app.get('/api/jobs/mine', rateLimiters.jobsMine);
    app.get('/api/jobs/open', rateLimiters.jobsOpen);
    app.post('/api/jobs/drafts', rateLimiters.jobsPublish);
    app.delete('/api/jobs/:jobId/draft', rateLimiters.jobsCancel);
    app.post('/api/jobs/publish', rateLimiters.jobsPublish);
    app.post('/api/jobs/:jobId/accept', rateLimiters.jobsAccept);
    app.post('/api/jobs/:jobId/cancel', rateLimiters.jobsCancel);
    app.post('/api/jobs/matches/:matchId/review', rateLimiters.matchMessages);
    app.get('/api/jobs/matches/:matchId/messages', rateLimiters.matchMessages);
    app.post('/api/jobs/matches/:matchId/messages', rateLimiters.matchMessages);
    app.use('/api/jobs', options.jobsRouter);
  } else {
    // AUD-01: Never allow /api/jobs/* to fall through to Vite SPA HTML
    app.use('/api/jobs', createPersistenceRequiredRouter('jobs'));
  }
  if (options?.meRouter) {
    app.use('/api/me', rateLimiters.me, options.meRouter);
  } else {
    // AUD-01: Never allow /api/me/* to fall through to Vite SPA HTML
    app.use('/api/me', createPersistenceRequiredRouter('account'));
  }
  if (options?.accountDeletionRouter) {
    app.use('/api/account', rateLimiters.accountDeletion, options.accountDeletionRouter);
  } else {
    // Fail-closed JSON 503 when account deletion persistence is unmounted
    app.use('/api/account', createPersistenceRequiredRouter('account deletion'));
  }

  // AUD-01: Unconditional JSON 404 catch-all for any unmatched /api/* route BEFORE SPA/Vite middleware
  app.use('/api', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).json({
      ok: false,
      code: 'NOT_FOUND',
      messageEn: 'Requested API endpoint does not exist.',
      messageAr: 'نقطة الـAPI المطلوبة غير موجودة.',
    });
  });

  app.use(sanitizedJsonErrorHandler);
  return app;
}

export function validateWebhookOnlyRuntimeConfig(
  env: Record<string, string | undefined> = process.env
) {
  return loadWebhookPaymobConfigFromEnv(env);
}

async function startServer(): Promise<void> {
  const PORT = Number(process.env.PORT ?? 3000) || 3000;
  const webhookOnly = (process.env.WEBHOOK_ONLY_MODE ?? 'false').trim().toLowerCase() === 'true';

  const attachShutdownHandlers = (server: ReturnType<Express['listen']>) => {
    const shutdown = (signal: string) => {
      console.log(`Received ${signal}; shutting down gracefully...`);
      server.close(() => {
        process.exit(0);
      });
      setTimeout(() => process.exit(1), 10_000).unref();
    };
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
  };

  if (webhookOnly) {
    const configValidation = validateWebhookOnlyRuntimeConfig(process.env);
    if (!configValidation.ok) {
      console.error(
        `WEBHOOK_ONLY_MODE startup failed (${configValidation.code}): ${configValidation.messageEn}`
      );
      process.exit(1);
    }

    let webhookPersistence;
    try {
      webhookPersistence = await initializeWebhookPersistenceFromEnv(process.env);
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code ?? 'PERSISTENCE_INIT_FAILED')
          : 'PERSISTENCE_INIT_FAILED';
      console.error(
        `WEBHOOK_ONLY_MODE persistence startup failed (${code}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      process.exit(1);
    }

    const webhookService = new PaymobPaymentService({
      persistence: webhookPersistence.adapter,
    });

    const app = createWebhookOnlyApp(webhookService, {
      strictPersistence: webhookPersistence.policy.strictDurableRequired,
      persistenceMode: webhookPersistence.policy.mode,
    });
    const server = app.listen(PORT, '0.0.0.0', () => {
      console.log(
        `Sanayee Paymob webhook-only listener running on http://0.0.0.0:${PORT} ` +
          `(mode=${configValidation.data.sandboxMode ? 'SANDBOX' : 'LIVE'}, ` +
          `persistence=${webhookPersistence.adapter ? 'firestore' : 'memory'}, ` +
          `persistenceMode=${webhookPersistence.policy.mode}, ` +
          `strict=${webhookPersistence.policy.strictDurableRequired})`
      );
    });
    attachShutdownHandlers(server);
    return;
  }

  const firestoreBinding = await createLazyFirestoreAdapterFromEnv(process.env);
  const service = new PaymobPaymentService({
    persistence: firestoreBinding?.adapter,
  });

  // Lazy-load Profile Review Admin modules ONLY in full API mode so Dockerfile.webhook
  // remains strictly isolated to Paymob webhook files.
  const [
    { createAdminRouter, ProfileReviewAdminService },
    {
      createFirebaseAdminAuthLifecycleClient,
      createFirebaseAdminIdTokenVerifier,
      createFirebaseBearerActorResolver,
      createLocalDevActorResolver,
      validateAdminRuntimeSecurityConfig,
    },
    { createLazyProfileReviewFirestoreAdapterFromEnv },
    { createJobsRouter, FirestoreJobService },
    { createMeRouter, FirestoreAccountService },
    {
      createAccountDeletionRouter,
      createFirebaseAdminStorageDeletionClient,
      FirestoreAccountDeletionService,
    },
    {
      createFirebaseAdminStorageSigner,
      FirestoreKycMediaService,
      KycMediaSigningError,
      resolveConfiguredStorageBucket,
    },
    { createScheduledMaintenanceHandler },
  ] = await Promise.all([
    import('./src/backend/profileReviewAdmin.ts'),
    import('./src/backend/firebaseAdminAuth.ts'),
    import('./src/backend/firestoreProfileReviewAdapter.ts'),
    import('./src/backend/firestoreJobService.ts'),
    import('./src/backend/firestoreAccountService.ts'),
    import('./src/backend/firestoreAccountDeletionService.ts'),
    import('./src/backend/kycMediaService.ts'),
    import('./src/backend/scheduledMaintenance.ts'),
  ]);

  const nodeEnv = (process.env.NODE_ENV ?? 'development').trim().toLowerCase();
  const isProduction = nodeEnv === 'production';

  let adminConfig: Awaited<ReturnType<typeof validateAdminRuntimeSecurityConfig>> | null = null;
  let persistenceBlockedInProd = false;
  try {
    adminConfig = validateAdminRuntimeSecurityConfig(process.env);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isProduction && msg.startsWith('INCOMPLETE_PERSISTENCE_CONFIG:')) {
      persistenceBlockedInProd = true;
      console.warn(
        `[fail-closed] ${msg} Serving frontend SPA and /api/health while failing closed (503 PERSISTENCE_REQUIRED) on /api/admin/*, /api/jobs/*, and payment operations.`
      );
    } else {
      console.error(`Admin backend security configuration failed: ${msg}`);
      process.exit(1);
    }
  }

  let app: Express;
  let adminPersistenceMode = 'memory';
  let adminAuthModeLabel = 'firebase';

  if (persistenceBlockedInProd || !adminConfig) {
    const failClosedRouter = express.Router();
    failClosedRouter.use((_req: Request, res: Response) => {
      res.status(503).json({
        ok: false,
        code: 'PERSISTENCE_REQUIRED',
        messageEn:
          'Durable Firestore persistence is required for admin and job backend operations in production.',
      });
    });

    app = createApiApp(service, {
      adminRouter: failClosedRouter,
      jobsRouter: failClosedRouter,
      meRouter: failClosedRouter,
      accountDeletionRouter: failClosedRouter,
      requirePersistence: true,
      adminPersistenceMode: 'disabled_fail_closed',
      securityOptions: {
        isProduction,
        appUrl: process.env.APP_URL,
      },
      paymobOptions: {
        requireAuth: true,
        requirePersistence: true,
      },
    });
    adminPersistenceMode = 'disabled_fail_closed';
  } else {
    let profileReviewPersistence;
    if (adminConfig.persistenceEnabled) {
      try {
        const prBinding = await createLazyProfileReviewFirestoreAdapterFromEnv(process.env);
        profileReviewPersistence = prBinding?.adapter;
      } catch (err) {
        console.error(
          `Profile Review Firestore adapter initialization failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        process.exit(1);
      }
    }

    let resolveActor;
    if (adminConfig.authMode === 'firebase') {
      try {
        const verifier = await createFirebaseAdminIdTokenVerifier({
          projectId: adminConfig.target!.projectId,
        });
        resolveActor = createFirebaseBearerActorResolver({
          verifier,
          checkRevoked: adminConfig.checkRevoked,
        });
      } catch (err) {
        console.error(
          `Firebase Admin Auth initialization failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        process.exit(1);
      }
    } else {
      resolveActor = createLocalDevActorResolver();
    }

    const adminService = new ProfileReviewAdminService({
      persistence: profileReviewPersistence,
    });
    adminPersistenceMode = adminService.hasPersistentAdapter() ? 'firestore' : 'memory';
    adminAuthModeLabel = adminConfig.authMode;

    let kycMediaService: InstanceType<typeof FirestoreKycMediaService> | undefined;
    if (profileReviewPersistence && adminConfig.target?.projectId) {
      const storageBucket = resolveConfiguredStorageBucket(process.env);
      let signer;
      try {
        signer = await createFirebaseAdminStorageSigner({
          projectId: adminConfig.target.projectId,
          storageBucket,
        });
      } catch (err) {
        console.warn(
          `[kyc-media] Firebase Admin Storage signer unavailable: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        signer = {
          async signReadUrl() {
            throw new KycMediaSigningError({
              httpStatus: 503,
              code: 'KYC_MEDIA_SIGNING_UNAVAILABLE',
              messageEn: 'Private KYC media signing is not available in this runtime environment.',
              messageAr: 'خدمة التوقيع المؤقت لمستندات التوثيق غير متاحة في هذه البيئة.',
            });
          },
        };
      }
      kycMediaService = new FirestoreKycMediaService({
        db: profileReviewPersistence.getDb(),
        signer,
        allowedBuckets: storageBucket ? [storageBucket] : undefined,
      });
    }

    // Per-request memoization so Firebase ID token verification is performed at most ONCE
    // even when both the UID-based rate limiter and the route handler resolve the actor.
    const actorMemo = new WeakMap<
      Request,
      Promise<Awaited<ReturnType<typeof resolveActor>>>
    >();
    const memoizedResolveActor = (
      req: Request
    ): Promise<Awaited<ReturnType<typeof resolveActor>>> => {
      const cached = actorMemo.get(req);
      if (cached) return cached;
      const promise = Promise.resolve(resolveActor(req));
      actorMemo.set(req, promise);
      return promise;
    };

    if (profileReviewPersistence) {
      try {
        const { ensureNearbyDeliveryCatalogSeeded } = await import(
          './src/backend/firestoreAdminOperationsAdapter.ts'
        );
        await ensureNearbyDeliveryCatalogSeeded({
          db: profileReviewPersistence.getDb(),
          toTimestamp: profileReviewPersistence.getToTimestamp(),
        });
      } catch (err) {
        console.warn(
          `[catalog-seed] Nearby delivery default seed skipped: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    const accountService = profileReviewPersistence
      ? new FirestoreAccountService({
          db: profileReviewPersistence.getDb(),
          toTimestamp: profileReviewPersistence.getToTimestamp(),
        })
      : undefined;
    const jobsRouter = profileReviewPersistence
      ? createJobsRouter(
          new FirestoreJobService({
            db: profileReviewPersistence.getDb(),
            toTimestamp: profileReviewPersistence.getToTimestamp(),
          }),
          { resolveActor: memoizedResolveActor }
        )
      : undefined;
    const meRouter = accountService
      ? createMeRouter(accountService, { resolveActor: memoizedResolveActor, kycMediaService })
      : undefined;
    let accountDeletionService:
      | InstanceType<typeof FirestoreAccountDeletionService>
      | undefined;
    let authLifecycleClient:
      | Awaited<ReturnType<typeof createFirebaseAdminAuthLifecycleClient>>
      | undefined;
    if (profileReviewPersistence) {
      let storageDeletionClient;
      if (adminConfig.target?.projectId) {
        try {
          authLifecycleClient = await createFirebaseAdminAuthLifecycleClient({
            projectId: adminConfig.target.projectId,
          });
        } catch (err) {
          console.warn(
            `[account-deletion] Firebase Admin Auth lifecycle client unavailable: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
        try {
          const storageBucket = resolveConfiguredStorageBucket(process.env);
          if (storageBucket) {
            storageDeletionClient = await createFirebaseAdminStorageDeletionClient({
              projectId: adminConfig.target.projectId,
              storageBucket,
            });
          }
        } catch (err) {
          console.warn(
            `[account-deletion] Firebase Admin Storage deletion client unavailable: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
      accountDeletionService = new FirestoreAccountDeletionService({
        db: profileReviewPersistence.getDb(),
        toTimestamp: profileReviewPersistence.getToTimestamp(),
        authClient: authLifecycleClient,
        storageClient: storageDeletionClient,
      });
    }

    const accountDeletionRouter = accountDeletionService
      ? createAccountDeletionRouter(accountDeletionService, {
          resolveActor: memoizedResolveActor,
        })
      : undefined;

    const adminOpsAdapter = profileReviewPersistence?.getAdminOperationsAdapter();
    if (adminOpsAdapter && accountDeletionService) {
      adminOpsAdapter.setAccountDeletionService(accountDeletionService);
    }
    if (adminOpsAdapter && authLifecycleClient) {
      adminOpsAdapter.setAuthClient(authLifecycleClient);
    }
    const internalMaintenanceHandler = adminOpsAdapter
      ? createScheduledMaintenanceHandler({
          executeMaintenance: async (input) => {
            const res = await adminOpsAdapter.runScheduledMaintenance(input);
            if (!res.ok) return res;
            return {
              ok: true,
              httpStatus: res.httpStatus,
              data: res.data as unknown as Record<string, unknown>,
            };
          },
        })
      : undefined;
    app = createApiApp(service, {
      adminRouter: createAdminRouter(adminService, {
        resolveActor: memoizedResolveActor,
        kycMediaService,
      }),
      jobsRouter,
      meRouter,
      accountDeletionRouter,
      internalMaintenanceHandler,
      marketplaceConfigProvider: accountService
        ? () => accountService.getPublicMarketplaceConfig()
        : undefined,
      requirePersistence: isProduction,
      adminPersistenceMode: adminPersistenceMode as 'firestore' | 'memory',
      securityOptions: {
        isProduction,
        appUrl: process.env.APP_URL,
        resolveIdentityUid: async (req) => {
          try {
            const actor = await memoizedResolveActor(req);
            return actor && actor.uid ? actor.uid : null;
          } catch {
            return null;
          }
        },
      },
      paymobOptions:
        adminConfig.authMode === 'firebase'
          ? {
              requireAuth: true,
              requirePersistence: isProduction,
              resolveActor: async (req) => {
                try {
                  const actor = await memoizedResolveActor(req);
                  if (!actor || !actor.uid) {
                    return {
                      ok: false,
                      httpStatus: 401,
                      code: 'UNAUTHENTICATED',
                      messageEn: 'Authentication is required for this payment endpoint.',
                      messageAr: 'يجب تسجيل الدخول للوصول إلى نقطة الدفع.',
                    };
                  }
                  return { ok: true, actor };
                } catch (err) {
                  const authErr = err as {
                    httpStatus?: number;
                    code?: string;
                    messageEn?: string;
                    messageAr?: string;
                  };
                  return {
                    ok: false,
                    httpStatus: typeof authErr.httpStatus === 'number' ? authErr.httpStatus : 401,
                    code: typeof authErr.code === 'string' ? authErr.code : 'INVALID_ID_TOKEN',
                    messageEn:
                      typeof authErr.messageEn === 'string'
                        ? authErr.messageEn
                        : 'Invalid or expired Firebase ID token.',
                    messageAr:
                      typeof authErr.messageAr === 'string'
                        ? authErr.messageAr
                        : 'رمز التحقق من الهوية غير صالح أو منتهي الصلاحية.',
                  };
                }
              },
              isFullAdmin: async (actor) => {
                const authz = await adminService.authorize(
                  {
                    uid: actor.uid,
                    email: actor.email ?? '',
                    emailVerified: Boolean(actor.emailVerified),
                  },
                  'wallet:manage'
                );
                return authz.ok;
              },
              assertAccountActive: accountDeletionService
                ? (uid) =>
                    accountDeletionService!.assertAccountActive(
                      uid,
                      'initiate wallet top-up payments',
                      'إنشاء عمليات شحن المحفظة'
                    )
                : undefined,
            }
          : undefined,
    });
  }

  const distDir = path.resolve(__dirname, 'dist');
  const distIndexPath = path.join(distDir, 'index.html');
  if (isProduction && fs.existsSync(distIndexPath)) {
    app.use(express.static(distDir, { index: false }));
    app.get('*', (req: Request, res: Response, next) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND' });
        return;
      }
      res.sendFile(distIndexPath, (err) => {
        if (err) next(err);
      });
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Sanayee server listening on http://0.0.0.0:${PORT} ` +
        `(paymobPersistence=${firestoreBinding ? 'firestore' : 'memory'}, ` +
        `adminPersistence=${adminPersistenceMode}, ` +
        `adminAuth=${adminAuthModeLabel})`
    );
  });
  attachShutdownHandlers(server);
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  void startServer();
}
