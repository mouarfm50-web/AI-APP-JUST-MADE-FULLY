import 'dotenv/config';
import express, { type Express, type Request, type Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadPaymobConfigFromEnv,
  PaymobPaymentService,
  type PaymobBillingDataInput,
} from './src/backend/paymob.ts';
import { createLazyFirestoreAdapterFromEnv } from './src/backend/firestorePaymobAdapter.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export function createPaymobRouter(service: PaymobPaymentService): express.Router {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // 1. Safe public readiness check (NEVER exposes secrets or credentials)
  router.get('/config', (_req: Request, res: Response) => {
    res.json(service.getPublicConfigStatus());
  });

  // 2. Create Paymob Intention (server-side only, returns Unified Checkout URL)
  router.post('/intention', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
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
  });

  // 3. Official Paymob Transaction Processed Callback (Server-to-Server Webhook)
  router.post('/webhook', async (req: Request, res: Response) => {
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
  });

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

  // 5. Query server-verified payment status & credit receipt
  router.get('/status/:paymentId', (req: Request, res: Response) => {
    const paymentId = String(req.params.paymentId ?? '').trim();
    if (!VALID_ID_REGEX.test(paymentId)) {
      res.status(400).json({ ok: false, code: 'INVALID_INPUT', messageEn: 'Invalid paymentId.' });
      return;
    }

    const tx = service.getTransaction(paymentId);
    if (!tx) {
      res.status(404).json({ ok: false, code: 'NOT_FOUND', messageEn: 'Payment record not found.' });
      return;
    }

    const credit = service.getCreditByPaymentId(paymentId);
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
  });

  // 6. List recent Paymob payment attempts & confirmed server credits for a user
  router.get('/user/:userId', (req: Request, res: Response) => {
    const userId = String(req.params.userId ?? '').trim();
    if (!VALID_ID_REGEX.test(userId)) {
      res.status(400).json({ ok: false, code: 'INVALID_INPUT', messageEn: 'Invalid userId.' });
      return;
    }

    const transactions = service.listUserTransactions(userId, 25).map((tx) => ({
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

    const credits = service.listUserCredits(userId);
    res.json({ ok: true, transactions, credits });
  });

  return router;
}

export function createWebhookOnlyApp(
  service: PaymobPaymentService = new PaymobPaymentService()
): Express {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Minimal readiness probe only (no secrets, no raw IDs, no sensitive metadata)
  app.get('/healthz', (_req: Request, res: Response) => {
    const cfg = service.getPublicConfigStatus();
    res.status(cfg.configured ? 200 : 503).json({
      ok: cfg.configured,
      service: 'sanayee-paymob-webhook-only',
      mode: cfg.mode,
      configured: cfg.configured,
      persistence: service.hasPersistentAdapter() ? 'firestore' : 'memory',
    });
  });

  // Expose ONLY Paymob Transaction Processed Webhook (mandatory HMAC-SHA512 inside handleWebhook)
  app.post('/api/payments/paymob/webhook', async (req: Request, res: Response) => {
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
  });

  // Explicitly block every other route (SPA, intention creation, user queries, config)
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ ok: false, code: 'NOT_FOUND' });
  });

  return app;
}

export function createApiApp(
  service: PaymobPaymentService = new PaymobPaymentService(),
  options?: { adminRouter?: express.Router }
): Express {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, service: 'sanayee-marketplace-server' });
  });

  app.use('/api/payments/paymob', createPaymobRouter(service));
  if (options?.adminRouter) {
    app.use('/api/admin', options.adminRouter);
  }
  return app;
}

async function startServer(): Promise<void> {
  const PORT = Number(process.env.PORT ?? 3000) || 3000;
  const webhookOnly = (process.env.WEBHOOK_ONLY_MODE ?? 'false').trim().toLowerCase() === 'true';

  const firestoreBinding = await createLazyFirestoreAdapterFromEnv(process.env);
  const service = new PaymobPaymentService({
    persistence: firestoreBinding?.adapter,
  });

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
    const configValidation = loadPaymobConfigFromEnv(process.env);
    if (!configValidation.ok) {
      console.error(
        `WEBHOOK_ONLY_MODE startup failed (${configValidation.code}): ${configValidation.messageEn}`
      );
      process.exit(1);
    }

    const app = createWebhookOnlyApp(service);
    const server = app.listen(PORT, '0.0.0.0', () => {
      console.log(
        `Sanayee Paymob webhook-only listener running on http://0.0.0.0:${PORT} ` +
          `(mode=${configValidation.data.sandboxMode ? 'SANDBOX' : 'LIVE'}, ` +
          `persistence=${firestoreBinding ? 'firestore' : 'memory'})`
      );
    });
    attachShutdownHandlers(server);
    return;
  }

  // Lazy-load Profile Review Admin modules ONLY in full API mode so Dockerfile.webhook
  // remains strictly isolated to Paymob webhook files.
  const [
    { createAdminRouter, ProfileReviewAdminService },
    {
      createFirebaseAdminIdTokenVerifier,
      createFirebaseBearerActorResolver,
      createLocalDevActorResolver,
      validateAdminRuntimeSecurityConfig,
    },
    { createLazyProfileReviewFirestoreAdapterFromEnv },
  ] = await Promise.all([
    import('./src/backend/profileReviewAdmin.ts'),
    import('./src/backend/firebaseAdminAuth.ts'),
    import('./src/backend/firestoreProfileReviewAdapter.ts'),
  ]);

  let adminConfig;
  try {
    adminConfig = validateAdminRuntimeSecurityConfig(process.env);
  } catch (err) {
    console.error(
      `Admin backend security configuration failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  }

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
  const app = createApiApp(service, {
    adminRouter: createAdminRouter(adminService, { resolveActor }),
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir, { index: false }));
    app.get('*', (req: Request, res: Response, next) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND' });
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'), (err) => {
        if (err) next(err);
      });
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Sanayee server listening on http://0.0.0.0:${PORT} ` +
        `(paymobPersistence=${firestoreBinding ? 'firestore' : 'memory'}, ` +
        `adminPersistence=${adminService.hasPersistentAdapter() ? 'firestore' : 'memory'}, ` +
        `adminAuth=${adminConfig.authMode})`
    );
  });
  attachShutdownHandlers(server);
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  void startServer();
}
