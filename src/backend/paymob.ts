import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Official Paymob Egypt Intention API (v1) Backend Service
 *
 * Security & Compliance Boundaries:
 * - Server-side ONLY. Never import this file from client React/Vite bundles.
 * - Reads all credentials strictly from server-side `process.env` (never hardcoded, never VITE_*).
 * - Enforces Sandbox safety guard: blocks live keys (`*_sk_live_*` / `*_pk_live_*`) while
 *   `PAYMOB_SANDBOX_MODE !== 'false'`.
 * - Supports multiple `payment_methods` integration IDs (e.g., Card VPC + Mobile Wallet UIG),
 *   activating each channel ONLY when explicitly marked eligible (`PAYMOB_WALLET_ENABLED=true`).
 * - Enforces HTTPS allowlist for Paymob API hosts to prevent SSRF.
 * - Verifies all Paymob POST webhooks and GET redirect callbacks using constant-time HMAC-SHA512.
 * - Guarantees payment idempotency by both `paymobTransactionId` and `specialReference`.
 * - Uses an adapter-ready persistence contract (`PaymobPersistenceAdapter`) so a user-owned
 *   Blaze Firestore Admin SDK implementation can be attached without modifying business logic.
 */

export type PaymobPaymentStatus =
  | 'PENDING'
  | 'PAID'
  | 'FAILED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'VOIDED'
  | 'REFUNDED';
export type PaymobMode = 'SANDBOX' | 'LIVE';

export interface PaymobStateTransitionDecision {
  action: 'APPLY' | 'NOOP_DUPLICATE' | 'NOOP_STALE' | 'REJECT';
  httpStatus?: number;
  reason?: string;
}

/**
 * Authoritative Paymob payment lifecycle state machine.
 * Enforces deterministic transitions across PENDING, PAID, FAILED, CANCELLED,
 * EXPIRED, VOIDED, and REFUNDED so delayed/out-of-order events can never corrupt
 * wallet solvency or trigger double credits / double reversals.
 */
export function evaluatePaymobStateTransition(
  currentStatus: PaymobPaymentStatus,
  nextStatus: PaymobPaymentStatus
): PaymobStateTransitionDecision {
  if (currentStatus === 'PENDING') {
    if (nextStatus === 'PENDING') {
      return { action: 'NOOP_DUPLICATE', reason: 'Payment is already PENDING.' };
    }
    if (nextStatus === 'REFUNDED') {
      return {
        action: 'REJECT',
        httpStatus: 409,
        reason: 'Cannot refund a payment that was never settled (PENDING).',
      };
    }
    return { action: 'APPLY' };
  }

  if (currentStatus === 'PAID') {
    if (nextStatus === 'PAID') {
      return { action: 'NOOP_DUPLICATE', reason: 'Payment is already PAID.' };
    }
    if (nextStatus === 'REFUNDED' || nextStatus === 'VOIDED') {
      return { action: 'APPLY' };
    }
    // Stale delayed PENDING / FAILED / CANCELLED / EXPIRED after settlement MUST NOT downgrade PAID
    return {
      action: 'NOOP_STALE',
      reason: `Ignoring stale ${nextStatus} event for already settled PAID payment.`,
    };
  }

  if (
    currentStatus === 'FAILED' ||
    currentStatus === 'CANCELLED' ||
    currentStatus === 'EXPIRED'
  ) {
    if (nextStatus === currentStatus) {
      return { action: 'NOOP_DUPLICATE', reason: `Payment is already ${currentStatus}.` };
    }
    return {
      action: 'REJECT',
      httpStatus: 409,
      reason: `Cannot transition terminal payment status ${currentStatus} to ${nextStatus}.`,
    };
  }

  // REFUNDED or VOIDED (terminal post-settlement or voided states)
  if (nextStatus === currentStatus) {
    return { action: 'NOOP_DUPLICATE', reason: `Payment is already ${currentStatus}.` };
  }
  if (nextStatus === 'PAID' || nextStatus === 'PENDING') {
    return {
      action: 'NOOP_STALE',
      reason: `Ignoring stale ${nextStatus} event for already ${currentStatus} payment.`,
    };
  }
  return {
    action: 'REJECT',
    httpStatus: 409,
    reason: `Cannot transition terminal reversed payment status ${currentStatus} to ${nextStatus}.`,
  };
}

export interface PaymobChannelDescriptor {
  kind: 'CARD' | 'WALLET' | 'CUSTOM';
  id: number | string;
  active: boolean;
}

export interface OperationalPaymentConfig {
  minTopUpEgp?: number;
  maxTopUpEgp?: number;
  cardEnabled?: boolean;
  walletEnabled?: boolean;
  sandboxNoticeEn?: string;
  sandboxNoticeAr?: string;
}

export interface WebhookPaymobConfig {
  hmacSecret: string;
  /** Primary active integration ID (first active entry) */
  integrationId?: number | string;
  /** All Paymob-eligible active integration IDs */
  activeIntegrationIds: Array<number | string>;
  /** All configured channels (active + configured-inactive) */
  channels: PaymobChannelDescriptor[];
  sandboxMode: boolean;
}

export interface WebhookPaymobConfigStatus {
  configured: boolean;
  sandboxMode: boolean;
  mode: PaymobMode;
  hmacSecretConfigured: boolean;
  integrationIdConfigured: boolean;
  activeMethodCount: number;
  channels: {
    card: { configured: boolean; active: boolean };
    wallet: { configured: boolean; active: boolean };
  };
  missingVars: string[];
}

export interface PaymobConfig {
  secretKey: string;
  publicKey: string;
  hmacSecret: string;
  /** Primary active integration ID (first active entry) */
  integrationId: number | string;
  /** All Paymob-eligible active integration IDs sent in `payment_methods` */
  activeIntegrationIds: Array<number | string>;
  /** All configured channels (including configured-but-inactive ones awaiting Paymob activation) */
  channels: PaymobChannelDescriptor[];
  sandboxMode: boolean;
  baseUrl: string;
  appUrl: string;
  webhookUrl: string;
  minTopUpEgp: number;
  maxTopUpEgp: number;
}

export interface PublicPaymobConfigStatus {
  configured: boolean;
  sandboxMode: boolean;
  mode: PaymobMode;
  secretKeyConfigured: boolean;
  publicKeyConfigured: boolean;
  hmacSecretConfigured: boolean;
  integrationIdConfigured: boolean;
  activeMethodCount: number;
  channels: {
    card: { configured: boolean; active: boolean };
    wallet: { configured: boolean; active: boolean };
  };
  minTopUpEgp: number;
  maxTopUpEgp: number;
  sandboxNoticeEn?: string;
  sandboxNoticeAr?: string;
  missingVars: string[];
  baseUrl: string;
  webhookUrl: string;
  callbackUrl: string;
}

export interface PaymobBillingDataInput {
  firstName?: string;
  lastName?: string;
  email?: string;
  phoneNumber?: string;
  city?: string;
  street?: string;
  building?: string;
  floor?: string;
  apartment?: string;
  postalCode?: string;
  state?: string;
  country?: string;
}

export interface CreatePaymobIntentionInput {
  userId: string;
  amountEgp: number;
  billing?: PaymobBillingDataInput;
  description?: string;
  /** Optional explicit override for testing; defaults to validated APP_URL endpoints */
  notificationUrl?: string;
  redirectionUrl?: string;
}

export interface PaymentTransactionRecord {
  id: string;
  userId: string;
  provider: 'PAYMOB';
  mode: PaymobMode;
  amountEgp: number;
  amountCents: number;
  currency: 'EGP';
  status: PaymobPaymentStatus;
  specialReference: string;
  intentionId?: string;
  paymobOrderId?: string;
  paymobTransactionId?: string;
  integrationIdUsed?: string;
  idempotencyKey: string;
  ledgerEntryId?: string;
  credited: boolean;
  checkoutUrl?: string;
  failureReason?: string;
  sourceType?: string;
  sourceSubType?: string;
  sourcePanLast4?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ServerWalletCreditEntry {
  id: string;
  userId: string;
  paymentId: string;
  paymobTransactionId: string;
  idempotencyKey: string;
  amountEgp: number;
  currency: 'EGP';
  noteAr: string;
  noteEn: string;
  createdAt: string;
}

export interface PaymobReadinessCheckResult {
  ok: boolean;
  code?:
    | 'FIRESTORE_PERMISSION_DENIED'
    | 'INVALID_CREDENTIALS'
    | 'DATABASE_MISMATCH'
    | 'FIRESTORE_UNAVAILABLE'
    | 'TRANSACTION_TIMEOUT'
    | 'PERSISTENCE_REQUIRED';
  httpStatus?: number;
  projectId?: string;
  databaseId?: string;
  messageEn?: string;
}

export interface PaymobPersistenceAdapter {
  saveTransaction(tx: PaymentTransactionRecord): Promise<void>;
  saveWalletCredit(credit: ServerWalletCreditEntry): Promise<void>;
  loadTransaction?(paymentId: string): Promise<PaymentTransactionRecord | undefined>;
  loadOperationalPaymentConfig?(): Promise<OperationalPaymentConfig | null>;
  checkReadiness?(): Promise<PaymobReadinessCheckResult>;
  listUserPaymentTransactions?(params: {
    userId: string;
    pageSize?: number;
    cursor?: string;
  }): Promise<{ items: PaymentTransactionRecord[] }>;
  loadWalletLedgerEntry?(params: {
    userId: string;
    entryId: string;
  }): Promise<ServerWalletCreditEntry | null>;
  listUserTopUpCredits?(params: {
    userId: string;
    limit?: number;
  }): Promise<ServerWalletCreditEntry[]>;
  settleWebhookTransactionAtomic?(input: {
    paymentId: string;
    specialReference: string;
    claimedUserId?: string;
    mode: PaymobMode;
    amountEgp: number;
    amountCents: number;
    currency?: 'EGP';
    refundedAmountCents?: number;
    nextStatus: PaymobPaymentStatus;
    paymobTransactionId: string;
    paymobOrderId: string;
    integrationIdUsed?: string;
    idempotencyKey: string;
    failureReason?: string;
    sourceType?: string;
    sourceSubType?: string;
    sourcePanLast4?: string;
    nowIso: string;
  }): Promise<
    | {
        ok: true;
        transaction: PaymentTransactionRecord;
        duplicate: boolean;
        credited: boolean;
        reversed?: boolean;
        recoveredReversalEgp?: number;
        unrecoveredShortfallEgp?: number;
        ledgerEntry?: ServerWalletCreditEntry;
        reversalLedgerEntry?: ServerWalletCreditEntry;
      }
    | {
        ok: false;
        code:
          | 'PAYMENT_INTENTION_NOT_FOUND'
          | 'PAYMOB_TX_ALREADY_CONSUMED'
          | 'UNSUPPORTED_CURRENCY'
          | 'AMOUNT_MISMATCH'
          | 'ORDER_MISMATCH'
          | 'OWNERSHIP_MISMATCH'
          | 'PARTIAL_REFUND_UNSUPPORTED'
          | 'MISSING_PAYMENT_REFERENCE'
          | 'INVALID_STATE';
        httpStatus: number;
        messageEn: string;
        messageAr: string;
      }
  >;
}

export interface PaymobRawTransactionObj {
  id: string | number;
  amount_cents: number | string;
  refunded_amount_cents?: number | string;
  created_at: string;
  currency: string;
  error_occured: boolean | string;
  has_parent_transaction: boolean | string;
  integration_id: string | number;
  is_3d_secure: boolean | string;
  is_auth: boolean | string;
  is_capture: boolean | string;
  is_refunded: boolean | string;
  is_standalone_payment: boolean | string;
  is_voided: boolean | string;
  is_canceled?: boolean | string;
  is_cancelled?: boolean | string;
  is_expired?: boolean | string;
  order?: {
    id?: string | number;
    merchant_order_id?: string | null;
  } | string | number;
  owner: string | number;
  pending: boolean | string;
  source_data?: {
    pan?: string;
    sub_type?: string;
    type?: string;
  };
  success: boolean | string;
  payment_key_claims?: {
    extra?: Record<string, unknown>;
    billing_data?: Record<string, unknown>;
  };
  data?: {
    message?: string;
    txn_response_code?: string;
  };
}

export interface PaymobWebhookEnvelope {
  type?: string;
  obj?: PaymobRawTransactionObj;
  hmac?: string;
}

export type PaymobServiceErrorCode =
  | 'PAYMOB_NOT_CONFIGURED'
  | 'LIVE_KEY_BLOCKED_IN_SANDBOX_MODE'
  | 'INVALID_BASE_URL'
  | 'INVALID_INPUT'
  | 'PAYMOB_UPSTREAM_ERROR'
  | 'INVALID_WEBHOOK_SIGNATURE'
  | 'UNSUPPORTED_CURRENCY'
  | 'PAYMENT_INTENTION_NOT_FOUND'
  | 'PAYMOB_TX_ALREADY_CONSUMED'
  | 'AMOUNT_MISMATCH'
  | 'ORDER_MISMATCH'
  | 'OWNERSHIP_MISMATCH'
  | 'PARTIAL_REFUND_UNSUPPORTED'
  | 'INTEGRATION_MISMATCH'
  | 'MISSING_PAYMENT_REFERENCE'
  | 'INVALID_STATE'
  | 'PERSISTENCE_UNAVAILABLE'
  | 'PERSISTENCE_REQUIRED';

export type PaymobResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      code: PaymobServiceErrorCode;
      httpStatus: number;
      messageEn: string;
      messageAr: string;
      details?: Record<string, unknown>;
    };

const ALLOWED_PAYMOB_HOSTS = new Set([
  'accept.paymob.com',
  'accept.paymobsolutions.com',
  'ksa.paymob.com',
  'uae.paymob.com',
]);

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const MIN_TOPUP_EGP = 5;
const MAX_TOPUP_EGP = 50_000;
const MIN_HMAC_SECRET_LENGTH = 8;

export function parseBoolFlag(val: unknown): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') return val.trim().toLowerCase() === 'true';
  return false;
}

function parseIntegrationIdToken(raw: string): number | string | null {
  const cleaned = raw.trim().replace(/^["']|["']$/g, '').trim();
  if (!cleaned) return null;
  return /^\d+$/.test(cleaned) ? Number(cleaned) : cleaned;
}

function resolveOperationalTopUpLimits(operationalConfig?: OperationalPaymentConfig): {
  minTopUpEgp: number;
  maxTopUpEgp: number;
  validBounds: boolean;
} {
  const rawMin = operationalConfig?.minTopUpEgp;
  const rawMax = operationalConfig?.maxTopUpEgp;
  const minTopUpEgp =
    typeof rawMin === 'number' && Number.isFinite(rawMin)
      ? Math.round(rawMin * 100) / 100
      : MIN_TOPUP_EGP;
  const maxTopUpEgp =
    typeof rawMax === 'number' && Number.isFinite(rawMax)
      ? Math.round(rawMax * 100) / 100
      : MAX_TOPUP_EGP;
  const validBounds =
    Number.isFinite(minTopUpEgp) &&
    Number.isFinite(maxTopUpEgp) &&
    minTopUpEgp >= 1 &&
    maxTopUpEgp <= MAX_TOPUP_EGP &&
    minTopUpEgp <= maxTopUpEgp;
  return { minTopUpEgp, maxTopUpEgp, validBounds };
}

function resolveConfiguredChannels(
  env: Record<string, string | undefined>,
  operationalConfig?: OperationalPaymentConfig
): {
  channels: PaymobChannelDescriptor[];
  activeIntegrationIds: Array<number | string>;
  cardConfigured: boolean;
  cardActive: boolean;
  walletConfigured: boolean;
  walletActive: boolean;
} {
  const channels: PaymobChannelDescriptor[] = [];
  const seenKey = new Set<string>();

  const pushChannel = (kind: 'CARD' | 'WALLET' | 'CUSTOM', raw: string | undefined, active: boolean) => {
    if (!raw) return false;
    const parsed = parseIntegrationIdToken(raw);
    if (parsed === null) return false;
    const key = `${kind}:${String(parsed)}`;
    if (seenKey.has(key)) return true;
    seenKey.add(key);
    channels.push({ kind, id: parsed, active });
    return true;
  };

  // Explicit card integration channel: Firestore operational config takes precedence over env default;
  // channel activation still strictly requires a configured integration ID in env.
  const cardEnabled =
    typeof operationalConfig?.cardEnabled === 'boolean'
      ? operationalConfig.cardEnabled
      : (env.PAYMOB_CARD_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
  const cardConfigured = pushChannel('CARD', env.PAYMOB_CARD_INTEGRATION_ID, cardEnabled);

  // Explicit mobile-wallet integration channel: Firestore operational config takes precedence over env default;
  // channel activation still strictly requires a configured integration ID in env.
  const walletEnabled =
    typeof operationalConfig?.walletEnabled === 'boolean'
      ? operationalConfig.walletEnabled
      : (env.PAYMOB_WALLET_ENABLED ?? 'false').trim().toLowerCase() === 'true';
  const walletConfigured = pushChannel('WALLET', env.PAYMOB_WALLET_INTEGRATION_ID, walletEnabled);

  // Optional comma-separated list of explicitly eligible active integration IDs
  const rawList = (env.PAYMOB_INTEGRATION_IDS ?? '').trim();
  if (rawList) {
    for (const part of rawList.split(',')) {
      pushChannel('CUSTOM', part, true);
    }
  }

  // Backward-compatible single PAYMOB_INTEGRATION_ID:
  // If explicit card/list active IDs already exist, preserve PAYMOB_INTEGRATION_ID without
  // overwriting or breaking it; otherwise treat PAYMOB_INTEGRATION_ID as active.
  const singleRaw = (env.PAYMOB_INTEGRATION_ID ?? '').trim();
  if (singleRaw) {
    const singleParsed = parseIntegrationIdToken(singleRaw);
    if (singleParsed !== null) {
      const alreadyTracked = channels.some((c) => String(c.id) === String(singleParsed));
      if (!alreadyTracked) {
        const hasOtherActive = channels.some((c) => c.active);
        pushChannel(hasOtherActive ? 'WALLET' : 'CUSTOM', singleRaw, !hasOtherActive);
      }
    }
  }

  const activeSet = new Map<string, number | string>();
  for (const ch of channels) {
    if (ch.active) {
      activeSet.set(String(ch.id), ch.id);
    }
  }

  const cardActive = channels.some((c) => c.kind === 'CARD' && c.active);
  const walletActive = channels.some((c) => c.kind === 'WALLET' && c.active);

  return {
    channels,
    activeIntegrationIds: Array.from(activeSet.values()),
    cardConfigured: cardConfigured || channels.some((c) => c.kind === 'CARD'),
    cardActive,
    walletConfigured: walletConfigured || channels.some((c) => c.kind === 'WALLET'),
    walletActive,
  };
}

function sanitizeText(input: unknown, fallback: string, maxLen = 80): string {
  if (typeof input !== 'string') return fallback;
  const cleaned = input.replace(/[\r\n\t<>]/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, maxLen);
}

function sanitizePhoneEgypt(input: unknown): string {
  if (typeof input !== 'string') return '+201000000000';
  const digits = input.replace(/[^\d+]/g, '').trim();
  if (digits.startsWith('+20') && digits.length >= 12 && digits.length <= 15) {
    return digits;
  }
  if (digits.startsWith('01') && digits.length === 11) {
    return `+2${digits}`;
  }
  if (digits.startsWith('20') && digits.length >= 11 && digits.length <= 14) {
    return `+${digits}`;
  }
  return '+201000000000';
}

function sanitizeEmail(input: unknown): string {
  if (typeof input !== 'string') return 'sandbox.customer@sanayee.eg';
  const trimmed = input.trim().slice(0, 120);
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return trimmed;
  return 'sandbox.customer@sanayee.eg';
}

function validatePaymobBaseUrl(rawUrl: string | undefined): string {
  const candidate = (rawUrl && rawUrl.trim()) || 'https://accept.paymob.com';
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('INVALID_BASE_URL');
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_PAYMOB_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('INVALID_BASE_URL');
  }
  return `https://${parsed.hostname.toLowerCase()}`;
}

function validateAppUrl(rawUrl: string | undefined): string {
  const fallback = 'http://localhost:3000';
  if (!rawUrl || !rawUrl.trim()) return fallback;
  const candidate = rawUrl.trim().replace(/\/+$/, '');
  if (candidate === 'MY_APP_URL') return fallback;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return fallback;
    }
    return parsed.origin;
  } catch {
    return fallback;
  }
}

function resolveWebhookUrl(rawWebhookUrl: string | undefined, appUrl: string): string {
  const defaultUrl = `${appUrl}/api/payments/paymob/webhook`;
  if (!rawWebhookUrl || !rawWebhookUrl.trim()) return defaultUrl;
  const candidate = rawWebhookUrl.trim();
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase();
    // Enforce HTTPS-only and block loopback/private metadata hosts on explicit webhook URLs
    if (
      parsed.protocol !== 'https:' ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '169.254.169.254' ||
      host.endsWith('.internal')
    ) {
      return defaultUrl;
    }
    return parsed.toString();
  } catch {
    return defaultUrl;
  }
}

export function isLivePaymobKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  return lower.includes('_sk_live_') || lower.includes('_pk_live_');
}

/**
 * Returns webhook-only readiness status requiring ONLY `PAYMOB_HMAC_SECRET` and
 * active Paymob integration ID(s) — never `PAYMOB_SECRET_KEY` or `PAYMOB_PUBLIC_KEY`.
 */
export function getWebhookPaymobConfigStatus(
  env: Record<string, string | undefined> = process.env,
  operationalConfig?: OperationalPaymentConfig
): WebhookPaymobConfigStatus {
  const hmacSecret = (env.PAYMOB_HMAC_SECRET ?? '').trim();
  const hmacValid = hmacSecret.length >= MIN_HMAC_SECRET_LENGTH;
  const sandboxMode = (env.PAYMOB_SANDBOX_MODE ?? 'true').trim().toLowerCase() !== 'false';
  const resolved = resolveConfiguredChannels(env, operationalConfig);

  const missingVars: string[] = [];
  if (!hmacValid) missingVars.push('PAYMOB_HMAC_SECRET');
  if (resolved.activeIntegrationIds.length === 0) {
    missingVars.push('PAYMOB_INTEGRATION_ID');
  }

  return {
    configured: missingVars.length === 0,
    sandboxMode,
    mode: sandboxMode ? 'SANDBOX' : 'LIVE',
    hmacSecretConfigured: hmacValid,
    integrationIdConfigured: resolved.activeIntegrationIds.length > 0,
    activeMethodCount: resolved.activeIntegrationIds.length,
    channels: {
      card: { configured: resolved.cardConfigured, active: resolved.cardActive },
      wallet: { configured: resolved.walletConfigured, active: resolved.walletActive },
    },
    missingVars,
  };
}

/**
 * Loads minimal Paymob configuration for isolated webhook/callback verification ONLY.
 * Strictly avoids requiring `PAYMOB_SECRET_KEY` or `PAYMOB_PUBLIC_KEY`.
 */
export function loadWebhookPaymobConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
  operationalConfig?: OperationalPaymentConfig
): PaymobResult<WebhookPaymobConfig> {
  const status = getWebhookPaymobConfigStatus(env, operationalConfig);
  if (!status.configured) {
    return {
      ok: false,
      code: 'PAYMOB_NOT_CONFIGURED',
      httpStatus: 503,
      messageEn: `Paymob webhook verification credentials are incomplete or invalid. Missing: ${status.missingVars.join(', ')}.`,
      messageAr: `بيانات التحقق من إشعارات Paymob غير مكتملة على الخادم. المتغيرات الناقصة: ${status.missingVars.join(', ')}.`,
      details: { missingVars: status.missingVars },
    };
  }

  const hmacSecret = (env.PAYMOB_HMAC_SECRET ?? '').trim();
  const resolved = resolveConfiguredChannels(env, operationalConfig);

  return {
    ok: true,
    data: {
      hmacSecret,
      integrationId: resolved.activeIntegrationIds[0],
      activeIntegrationIds: resolved.activeIntegrationIds,
      channels: resolved.channels,
      sandboxMode: status.sandboxMode,
    },
  };
}

/**
 * Returns non-secret readiness status safe to expose via GET /api/payments/paymob/config.
 * NEVER returns secret keys, HMAC secrets, or raw credentials.
 */
export function getPublicPaymobConfigStatus(
  env: Record<string, string | undefined> = process.env,
  operationalConfig?: OperationalPaymentConfig
): PublicPaymobConfigStatus {
  const secretKey = (env.PAYMOB_SECRET_KEY ?? '').trim();
  const publicKey = (env.PAYMOB_PUBLIC_KEY ?? '').trim();
  const hmacSecret = (env.PAYMOB_HMAC_SECRET ?? '').trim();
  const sandboxMode = (env.PAYMOB_SANDBOX_MODE ?? 'true').trim().toLowerCase() !== 'false';
  const resolved = resolveConfiguredChannels(env, operationalConfig);
  const limits = resolveOperationalTopUpLimits(operationalConfig);

  let baseUrl = 'https://accept.paymob.com';
  try {
    baseUrl = validatePaymobBaseUrl(env.PAYMOB_BASE_URL);
  } catch {
    baseUrl = 'https://accept.paymob.com';
  }
  const appUrl = validateAppUrl(env.APP_URL);
  const webhookUrl = resolveWebhookUrl(env.PAYMOB_WEBHOOK_URL, appUrl);

  const missingVars: string[] = [];
  if (!secretKey) missingVars.push('PAYMOB_SECRET_KEY');
  if (!publicKey) missingVars.push('PAYMOB_PUBLIC_KEY');
  if (hmacSecret.length < MIN_HMAC_SECRET_LENGTH) missingVars.push('PAYMOB_HMAC_SECRET');
  if (resolved.activeIntegrationIds.length === 0) {
    missingVars.push('PAYMOB_INTEGRATION_ID');
  }

  return {
    configured: missingVars.length === 0,
    sandboxMode,
    mode: sandboxMode ? 'SANDBOX' : 'LIVE',
    secretKeyConfigured: Boolean(secretKey),
    publicKeyConfigured: Boolean(publicKey),
    hmacSecretConfigured: hmacSecret.length >= MIN_HMAC_SECRET_LENGTH,
    integrationIdConfigured: resolved.activeIntegrationIds.length > 0,
    activeMethodCount: resolved.activeIntegrationIds.length,
    channels: {
      card: { configured: resolved.cardConfigured, active: resolved.cardActive },
      wallet: { configured: resolved.walletConfigured, active: resolved.walletActive },
    },
    minTopUpEgp: limits.minTopUpEgp,
    maxTopUpEgp: limits.maxTopUpEgp,
    ...(operationalConfig?.sandboxNoticeEn
      ? { sandboxNoticeEn: operationalConfig.sandboxNoticeEn }
      : {}),
    ...(operationalConfig?.sandboxNoticeAr
      ? { sandboxNoticeAr: operationalConfig.sandboxNoticeAr }
      : {}),
    missingVars,
    baseUrl,
    webhookUrl,
    callbackUrl: `${appUrl}/api/payments/paymob/callback`,
  };
}

/**
 * Loads and validates full Paymob server configuration from process.env + operational config.
 * Rejects live keys when sandboxMode is enabled.
 */
export function loadPaymobConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
  operationalConfig?: OperationalPaymentConfig
): PaymobResult<PaymobConfig> {
  const status = getPublicPaymobConfigStatus(env, operationalConfig);
  if (!status.configured) {
    return {
      ok: false,
      code: 'PAYMOB_NOT_CONFIGURED',
      httpStatus: 503,
      messageEn: `Paymob Egypt credentials are not configured on the server. Missing: ${status.missingVars.join(', ')}.`,
      messageAr: `بيانات اعتماد Paymob غير مضبوطة على الخادم. المتغيرات الناقصة: ${status.missingVars.join(', ')}.`,
      details: { missingVars: status.missingVars },
    };
  }

  const limits = resolveOperationalTopUpLimits(operationalConfig);
  if (!limits.validBounds) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      httpStatus: 400,
      messageEn: `Invalid operational top-up bounds (${limits.minTopUpEgp}..${limits.maxTopUpEgp} EGP).`,
      messageAr: 'حدود شحن المحفظة غير صالحة.',
    };
  }

  let baseUrl: string;
  try {
    baseUrl = validatePaymobBaseUrl(env.PAYMOB_BASE_URL);
  } catch {
    return {
      ok: false,
      code: 'INVALID_BASE_URL',
      httpStatus: 500,
      messageEn: 'PAYMOB_BASE_URL must be an allowlisted HTTPS Paymob endpoint.',
      messageAr: 'عنوان PAYMOB_BASE_URL غير مصرح به.',
    };
  }

  const secretKey = env.PAYMOB_SECRET_KEY!.trim();
  const publicKey = env.PAYMOB_PUBLIC_KEY!.trim();
  const hmacSecret = env.PAYMOB_HMAC_SECRET!.trim();
  const resolved = resolveConfiguredChannels(env, operationalConfig);

  if (status.sandboxMode && (isLivePaymobKey(secretKey) || isLivePaymobKey(publicKey))) {
    return {
      ok: false,
      code: 'LIVE_KEY_BLOCKED_IN_SANDBOX_MODE',
      httpStatus: 403,
      messageEn: 'Live Paymob keys are blocked while PAYMOB_SANDBOX_MODE is enabled.',
      messageAr: 'تم حظر مفاتيح Paymob الحقيقية أثناء تفعيل وضع التجربة (Sandbox).',
    };
  }

  return {
    ok: true,
    data: {
      secretKey,
      publicKey,
      hmacSecret,
      integrationId: resolved.activeIntegrationIds[0],
      activeIntegrationIds: resolved.activeIntegrationIds,
      channels: resolved.channels,
      sandboxMode: status.sandboxMode,
      baseUrl,
      appUrl: validateAppUrl(env.APP_URL),
      webhookUrl: status.webhookUrl,
      minTopUpEgp: limits.minTopUpEgp,
      maxTopUpEgp: limits.maxTopUpEgp,
    },
  };
}

/**
 * Builds the canonical 20-field Paymob HMAC-SHA512 string from a POST webhook transaction object.
 * Field order strictly follows Paymob Egypt's official specification.
 */
export function buildPaymobWebhookHmacString(obj: PaymobRawTransactionObj): string {
  const orderId =
    typeof obj.order === 'object' && obj.order !== null
      ? obj.order.id ?? ''
      : obj.order ?? '';

  const values = [
    obj.amount_cents ?? '',
    obj.created_at ?? '',
    obj.currency ?? '',
    obj.error_occured ?? false,
    obj.has_parent_transaction ?? false,
    obj.id ?? '',
    obj.integration_id ?? '',
    obj.is_3d_secure ?? false,
    obj.is_auth ?? false,
    obj.is_capture ?? false,
    obj.is_refunded ?? false,
    obj.is_standalone_payment ?? false,
    obj.is_voided ?? false,
    orderId,
    obj.owner ?? '',
    obj.pending ?? false,
    obj.source_data?.pan ?? '',
    obj.source_data?.sub_type ?? '',
    obj.source_data?.type ?? '',
    obj.success ?? false,
  ];
  return values.map((v) => String(v)).join('');
}

/**
 * Builds the canonical 20-field Paymob HMAC-SHA512 string from a GET redirect callback query object.
 */
export function buildPaymobRedirectHmacString(
  query: Record<string, string | string[] | undefined>
): string {
  const pick = (key: string): string => {
    const raw = query[key];
    if (Array.isArray(raw)) return raw[0] ?? '';
    return raw ?? '';
  };

  const fields = [
    'amount_cents',
    'created_at',
    'currency',
    'error_occured',
    'has_parent_transaction',
    'id',
    'integration_id',
    'is_3d_secure',
    'is_auth',
    'is_capture',
    'is_refunded',
    'is_standalone_payment',
    'is_voided',
    'order',
    'owner',
    'pending',
    'source_data.pan',
    'source_data.sub_type',
    'source_data.type',
    'success',
  ];

  return fields.map((k) => pick(k)).join('');
}

export function computeHmacSha512Hex(canonicalString: string, secret: string): string {
  return createHmac('sha512', secret).update(canonicalString, 'utf8').digest('hex');
}

export function verifyHmacSha512Hex(
  canonicalString: string,
  receivedHmac: string,
  secret: string
): boolean {
  if (!secret || secret.trim().length < 8) return false;
  const cleaned = (receivedHmac ?? '').trim().toLowerCase();
  if (!/^[a-f0-9]{128}$/.test(cleaned)) return false;

  const expectedHex = computeHmacSha512Hex(canonicalString, secret);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const receivedBuf = Buffer.from(cleaned, 'hex');
  if (expectedBuf.length !== receivedBuf.length) return false;
  return timingSafeEqual(expectedBuf, receivedBuf);
}

export function verifyPaymobWebhookSignature(
  obj: PaymobRawTransactionObj,
  receivedHmac: string,
  hmacSecret: string
): boolean {
  return verifyHmacSha512Hex(buildPaymobWebhookHmacString(obj), receivedHmac, hmacSecret);
}

export function verifyPaymobRedirectCallbackSignature(
  query: Record<string, string | string[] | undefined>,
  hmacSecret: string
): boolean {
  const rawHmac = query.hmac;
  const receivedHmac = Array.isArray(rawHmac) ? rawHmac[0] ?? '' : rawHmac ?? '';
  return verifyHmacSha512Hex(buildPaymobRedirectHmacString(query), receivedHmac, hmacSecret);
}

export function buildUnifiedCheckoutUrl(
  baseUrl: string,
  publicKey: string,
  clientSecret: string
): string {
  const url = new URL('/unifiedcheckout/', baseUrl);
  url.searchParams.set('publicKey', publicKey);
  url.searchParams.set('clientSecret', clientSecret);
  return url.toString();
}

export function generatePaymentReference(): string {
  // High-entropy random ID prevents monotonic __name__ tablet write hotspots in Firestore
  return `pay_${randomBytes(10).toString('hex')}`;
}

export function extractWebhookTransactionObj(
  body: unknown
): { obj: PaymobRawTransactionObj; bodyHmac?: string } | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as PaymobWebhookEnvelope & PaymobRawTransactionObj;
  if (record.obj && typeof record.obj === 'object') {
    return {
      obj: record.obj,
      bodyHmac: typeof record.hmac === 'string' ? record.hmac : undefined,
    };
  }
  if ('amount_cents' in record && 'id' in record && 'currency' in record) {
    return {
      obj: record as PaymobRawTransactionObj,
      bodyHmac: typeof record.hmac === 'string' ? record.hmac : undefined,
    };
  }
  return null;
}

/**
 * Stateful, idempotent Paymob Egypt Intention & Webhook Service.
 * Safe for Express server runtime and deterministic unit testing.
 */
export class PaymobPaymentService {
  private readonly transactionsById = new Map<string, PaymentTransactionRecord>();
  private readonly paymentIdBySpecialRef = new Map<string, string>();
  private readonly paymentIdByPaymobTxId = new Map<string, string>();
  private readonly paymobTxLocksById = new Map<
    string,
    {
      paymentId: string;
      userId: string;
      status: PaymobPaymentStatus;
      credited: boolean;
    }
  >();
  private readonly walletCreditsByIdempotencyKey = new Map<string, ServerWalletCreditEntry>();
  private readonly persistence?: PaymobPersistenceAdapter;
  private readonly fetchImpl: typeof fetch;
  private readonly envSource: () => Record<string, string | undefined>;
  private readonly operationalConfigSource?: () => OperationalPaymentConfig | null | undefined;

  private readonly fetchTimeoutMs: number;

  constructor(options?: {
    persistence?: PaymobPersistenceAdapter;
    fetchImpl?: typeof fetch;
    envSource?: () => Record<string, string | undefined>;
    operationalConfigSource?: () => OperationalPaymentConfig | null | undefined;
    fetchTimeoutMs?: number;
  }) {
    this.persistence = options?.persistence;
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.envSource = options?.envSource ?? (() => process.env);
    this.operationalConfigSource = options?.operationalConfigSource;
    this.fetchTimeoutMs = Math.max(100, options?.fetchTimeoutMs ?? 15_000);
  }

  private resolveOperationalConfigSync(): OperationalPaymentConfig | undefined {
    const raw = this.operationalConfigSource?.();
    return raw ?? undefined;
  }

  private async resolveOperationalConfigAsync(): Promise<OperationalPaymentConfig | undefined> {
    const syncCfg = this.resolveOperationalConfigSync();
    if (!this.persistence?.loadOperationalPaymentConfig) {
      return syncCfg;
    }
    const persisted = await this.persistence.loadOperationalPaymentConfig();
    if (!persisted && !syncCfg) return undefined;
    return {
      ...syncCfg,
      ...persisted,
    };
  }

  getPublicConfigStatus(): PublicPaymobConfigStatus {
    return getPublicPaymobConfigStatus(this.envSource(), this.resolveOperationalConfigSync());
  }

  async getPublicConfigStatusAsync(): Promise<PublicPaymobConfigStatus> {
    const operationalConfig = await this.resolveOperationalConfigAsync();
    return getPublicPaymobConfigStatus(this.envSource(), operationalConfig);
  }

  getWebhookConfigStatus(): WebhookPaymobConfigStatus {
    return getWebhookPaymobConfigStatus(this.envSource(), this.resolveOperationalConfigSync());
  }

  hasPersistentAdapter(): boolean {
    return Boolean(this.persistence);
  }

  async checkPersistenceReadiness(): Promise<PaymobReadinessCheckResult> {
    if (!this.persistence) {
      return {
        ok: true,
        messageEn: 'Running with explicit local in-memory persistence.',
      };
    }
    if (this.persistence.checkReadiness) {
      return this.persistence.checkReadiness();
    }
    return {
      ok: true,
      messageEn: 'Custom persistence adapter attached.',
    };
  }

  getTransaction(paymentId: string): PaymentTransactionRecord | undefined {
    return this.transactionsById.get(paymentId);
  }

  async getTransactionAsync(paymentId: string): Promise<PaymentTransactionRecord | undefined> {
    if (this.persistence?.loadTransaction && VALID_ID_REGEX.test(paymentId)) {
      const loaded = await this.persistence.loadTransaction(paymentId);
      if (loaded) {
        this.transactionsById.set(loaded.id, loaded);
        this.paymentIdBySpecialRef.set(loaded.specialReference, loaded.id);
        if (loaded.paymobTransactionId) {
          this.paymentIdByPaymobTxId.set(loaded.paymobTransactionId, loaded.id);
        }
        return loaded;
      }
      return undefined;
    }
    return this.transactionsById.get(paymentId);
  }

  getTransactionBySpecialRef(specialReference: string): PaymentTransactionRecord | undefined {
    const id = this.paymentIdBySpecialRef.get(specialReference);
    return id ? this.transactionsById.get(id) : undefined;
  }

  listUserTransactions(userId: string, limit = 25): PaymentTransactionRecord[] {
    const bounded = Math.max(1, Math.min(limit, 50));
    const list: PaymentTransactionRecord[] = [];
    for (const tx of this.transactionsById.values()) {
      if (tx.userId === userId) {
        list.push(tx);
      }
    }
    list.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return list.slice(0, bounded);
  }

  async listUserTransactionsAsync(
    userId: string,
    limit = 25
  ): Promise<PaymentTransactionRecord[]> {
    const bounded = Math.max(1, Math.min(limit, 50));
    if (this.persistence?.listUserPaymentTransactions && VALID_ID_REGEX.test(userId)) {
      const page = await this.persistence.listUserPaymentTransactions({
        userId,
        pageSize: bounded,
      });
      return page.items.slice(0, bounded);
    }
    return this.listUserTransactions(userId, bounded);
  }

  listUserCredits(userId: string): ServerWalletCreditEntry[] {
    const credits: ServerWalletCreditEntry[] = [];
    for (const credit of this.walletCreditsByIdempotencyKey.values()) {
      if (credit.userId === userId) {
        credits.push(credit);
      }
    }
    credits.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return credits;
  }

  async listUserCreditsAsync(userId: string, limit = 25): Promise<ServerWalletCreditEntry[]> {
    if (this.persistence?.listUserTopUpCredits && VALID_ID_REGEX.test(userId)) {
      return this.persistence.listUserTopUpCredits({
        userId,
        limit: Math.max(1, Math.min(limit, 50)),
      });
    }
    return this.listUserCredits(userId).slice(0, Math.max(1, Math.min(limit, 50)));
  }

  getCreditByPaymentId(paymentId: string): ServerWalletCreditEntry | undefined {
    for (const credit of this.walletCreditsByIdempotencyKey.values()) {
      if (credit.paymentId === paymentId) return credit;
    }
    return undefined;
  }

  async getCreditByPaymentIdAsync(
    paymentId: string,
    txHint?: PaymentTransactionRecord
  ): Promise<ServerWalletCreditEntry | undefined> {
    if (this.persistence?.loadWalletLedgerEntry && VALID_ID_REGEX.test(paymentId)) {
      const tx = txHint ?? (await this.getTransactionAsync(paymentId));
      if (tx && tx.userId && tx.ledgerEntryId) {
        const loaded = await this.persistence.loadWalletLedgerEntry({
          userId: tx.userId,
          entryId: tx.ledgerEntryId,
        });
        if (loaded) {
          return {
            ...loaded,
            paymentId: loaded.paymentId || tx.id,
            paymobTransactionId: loaded.paymobTransactionId || tx.paymobTransactionId || '',
          };
        }
      }
      return undefined;
    }
    return this.getCreditByPaymentId(paymentId);
  }

  /**
   * Step 1 of official Paymob Egypt Intention API flow:
   * Validates inputs, creates a PENDING transaction record with unique special_reference,
   * calls POST https://accept.paymob.com/v1/intention/ with all eligible active `payment_methods`,
   * and returns the Unified Checkout URL.
   */
  async createTopUpIntention(
    input: CreatePaymobIntentionInput,
    nowIso: string = new Date().toISOString()
  ): Promise<
    PaymobResult<{
      transaction: PaymentTransactionRecord;
      checkoutUrl: string;
      sandboxMode: boolean;
      activeIntegrationIds: Array<number | string>;
    }>
  > {
    const operationalConfig = await this.resolveOperationalConfigAsync();
    const configRes = loadPaymobConfigFromEnv(this.envSource(), operationalConfig);
    if (!configRes.ok) return configRes;
    const config = configRes.data;

    if (!input.userId || !VALID_ID_REGEX.test(input.userId)) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        httpStatus: 400,
        messageEn: 'Invalid userId format.',
        messageAr: 'معرف المستخدم غير صالح.',
      };
    }

    const amountEgp = Math.round(Number(input.amountEgp) * 100) / 100;
    if (!Number.isFinite(amountEgp) || amountEgp < config.minTopUpEgp || amountEgp > config.maxTopUpEgp) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        httpStatus: 400,
        messageEn: `Top-up amount must be between ${config.minTopUpEgp} and ${config.maxTopUpEgp} EGP.`,
        messageAr: `يجب أن يكون مبلغ الشحن بين ${config.minTopUpEgp} و ${config.maxTopUpEgp} ج.م.`,
      };
    }

    const amountCents = Math.round(amountEgp * 100);
    const paymentId = generatePaymentReference();
    const specialReference = paymentId;

    const billingData = {
      apartment: sanitizeText(input.billing?.apartment, 'NA', 32),
      first_name: sanitizeText(input.billing?.firstName, 'Sanayee', 50),
      last_name: sanitizeText(input.billing?.lastName, 'Customer', 50),
      street: sanitizeText(input.billing?.street, 'NA', 80),
      building: sanitizeText(input.billing?.building, 'NA', 32),
      phone_number: sanitizePhoneEgypt(input.billing?.phoneNumber),
      city: sanitizeText(input.billing?.city, 'Cairo', 50),
      country: sanitizeText(input.billing?.country, 'EG', 4).toUpperCase(),
      email: sanitizeEmail(input.billing?.email),
      floor: sanitizeText(input.billing?.floor, 'NA', 16),
      state: sanitizeText(input.billing?.state, 'Cairo', 50),
      postal_code: sanitizeText(input.billing?.postalCode, '11511', 16),
    };

    const payload: Record<string, unknown> = {
      amount: amountCents,
      currency: 'EGP',
      payment_methods: config.activeIntegrationIds,
      items: [
        {
          name: 'Sanayee Wallet Top-Up',
          amount: amountCents,
          description: sanitizeText(
            input.description,
            `Operational wallet top-up (${amountEgp} EGP)`,
            120
          ),
          quantity: 1,
        },
      ],
      billing_data: billingData,
      customer: {
        first_name: billingData.first_name,
        last_name: billingData.last_name,
        email: billingData.email,
      },
      extras: {
        paymentId,
        userId: input.userId,
        mode: config.sandboxMode ? 'SANDBOX' : 'LIVE',
      },
      special_reference: specialReference,
    };

    const notificationUrl =
      input.notificationUrl ??
      (config.webhookUrl.startsWith('https://') ? config.webhookUrl : undefined);
    const redirectionUrl =
      input.redirectionUrl ??
      (config.appUrl.startsWith('https://')
        ? `${config.appUrl}/api/payments/paymob/callback`
        : undefined);

    if (notificationUrl) payload.notification_url = notificationUrl;
    if (redirectionUrl) payload.redirection_url = redirectionUrl;

    let response: Response;
    let responseBody: Record<string, unknown> = {};
    const abortController = new AbortController();
    const timeoutHandle = setTimeout(() => abortController.abort(), this.fetchTimeoutMs);
    try {
      response = await this.fetchImpl(`${config.baseUrl}/v1/intention/`, {
        method: 'POST',
        headers: {
          Authorization: `Token ${config.secretKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
        signal: abortController.signal,
      });
      const text = await response.text();
      if (text) {
        try {
          responseBody = JSON.parse(text) as Record<string, unknown>;
        } catch {
          responseBody = { raw: text.slice(0, 240) };
        }
      }
    } catch (error) {
      const timedOut =
        abortController.signal.aborted ||
        (error instanceof Error && error.name === 'AbortError');
      return {
        ok: false,
        code: 'PAYMOB_UPSTREAM_ERROR',
        httpStatus: timedOut ? 504 : 502,
        messageEn: timedOut
          ? `Paymob Intention API request timed out after ${this.fetchTimeoutMs}ms.`
          : `Failed to reach Paymob Intention API: ${
              error instanceof Error ? error.message : 'network error'
            }`,
        messageAr: timedOut
          ? 'انتهت مهلة الاتصال بخادم Paymob لإنشاء نية الدفع.'
          : 'تعذر الاتصال بخادم Paymob لإنشاء نية الدفع.',
      };
    } finally {
      clearTimeout(timeoutHandle);
    }

    const clientSecret =
      typeof responseBody.client_secret === 'string' ? responseBody.client_secret : '';

    if (!response.ok || !clientSecret) {
      const upstreamDetail =
        typeof responseBody.detail === 'string'
          ? responseBody.detail
          : typeof responseBody.message === 'string'
          ? responseBody.message
          : `HTTP ${response.status}`;
      return {
        ok: false,
        code: 'PAYMOB_UPSTREAM_ERROR',
        httpStatus: 502,
        messageEn: `Paymob Intention API rejected request (${response.status}): ${upstreamDetail}`,
        messageAr: `رفضت بوابة Paymob طلب إنشاء الدفع (${response.status}).`,
        details: { upstreamStatus: response.status },
      };
    }

    const checkoutUrl = buildUnifiedCheckoutUrl(config.baseUrl, config.publicKey, clientSecret);
    const intentionId =
      typeof responseBody.id === 'string' || typeof responseBody.id === 'number'
        ? String(responseBody.id)
        : undefined;
    const rawOrderId =
      responseBody.intention_order_id ??
      responseBody.order_id ??
      (typeof responseBody.order === 'object' && responseBody.order !== null
        ? (responseBody.order as Record<string, unknown>).id
        : undefined);
    const paymobOrderId =
      typeof rawOrderId === 'string' || typeof rawOrderId === 'number'
        ? String(rawOrderId).trim()
        : '';

    if (!paymobOrderId) {
      return {
        ok: false,
        code: 'PAYMOB_UPSTREAM_ERROR',
        httpStatus: 502,
        messageEn: 'Paymob Intention API response missing required intention_order_id.',
        messageAr: 'استجابة بوابة Paymob لا تحتوي على رقم الطلب المطلوب (intention_order_id).',
      };
    }

    const txRecord: PaymentTransactionRecord = {
      id: paymentId,
      userId: input.userId,
      provider: 'PAYMOB',
      mode: config.sandboxMode ? 'SANDBOX' : 'LIVE',
      amountEgp,
      amountCents,
      currency: 'EGP',
      status: 'PENDING',
      specialReference,
      intentionId,
      paymobOrderId,
      integrationIdUsed: config.activeIntegrationIds.map(String).join(','),
      idempotencyKey: `paymob_init_${paymentId}`,
      credited: false,
      checkoutUrl,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Persist durably BEFORE mutating in-memory caches so failed writes never pollute memory.
    if (this.persistence) {
      await this.persistence.saveTransaction(txRecord);
    }

    this.transactionsById.set(paymentId, txRecord);
    this.paymentIdBySpecialRef.set(specialReference, paymentId);

    return {
      ok: true,
      data: {
        transaction: txRecord,
        checkoutUrl,
        sandboxMode: config.sandboxMode,
        activeIntegrationIds: config.activeIntegrationIds,
      },
    };
  }

  /**
   * Step 2 of official Paymob Egypt flow:
   * Handles server-to-server Transaction Processed Callback (POST webhook).
   * - Verifies HMAC-SHA512 in constant time BEFORE mutating any state.
   * - Validates currency, allowed integration IDs, and expected amount.
   * - Enforces strict idempotency so duplicate webhook deliveries NEVER double-credit wallets.
   */
  async handleWebhook(params: {
    body: unknown;
    receivedHmac: string;
    nowIso?: string;
  }): Promise<
    PaymobResult<{
      paymentId: string;
      paymobTransactionId: string;
      status: PaymobPaymentStatus;
      duplicate: boolean;
      credited: boolean;
      reversed?: boolean;
      recoveredReversalEgp?: number;
      unrecoveredShortfallEgp?: number;
      amountEgp: number;
      ledgerEntry?: ServerWalletCreditEntry;
      reversalLedgerEntry?: ServerWalletCreditEntry;
    }>
  > {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const operationalConfig = await this.resolveOperationalConfigAsync();
    const configRes = loadWebhookPaymobConfigFromEnv(this.envSource(), operationalConfig);
    if (!configRes.ok) return configRes;
    const config = configRes.data;

    const extracted = extractWebhookTransactionObj(params.body);
    if (!extracted) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        httpStatus: 400,
        messageEn: 'Malformed Paymob webhook payload.',
        messageAr: 'تنسيق إشعار الدفع من Paymob غير صالح.',
      };
    }

    const { obj, bodyHmac } = extracted;
    const effectiveHmac = (params.receivedHmac || bodyHmac || '').trim();

    if (!verifyPaymobWebhookSignature(obj, effectiveHmac, config.hmacSecret)) {
      return {
        ok: false,
        code: 'INVALID_WEBHOOK_SIGNATURE',
        httpStatus: 401,
        messageEn: 'Invalid Paymob webhook HMAC-SHA512 signature.',
        messageAr: 'توقيع HMAC-SHA512 لإشعار الدفع غير صالح.',
      };
    }

    const currency = String(obj.currency ?? '').trim().toUpperCase();
    if (currency !== 'EGP') {
      return {
        ok: false,
        code: 'UNSUPPORTED_CURRENCY',
        httpStatus: 400,
        messageEn: `Unsupported currency: ${currency || 'UNKNOWN'}. Expected EGP.`,
        messageAr: 'العملة غير مدعومة (المطلوب EGP).',
      };
    }

    const paymobTxId = String(obj.id ?? '').trim();
    const amountCents = Math.round(Number(obj.amount_cents));
    if (!paymobTxId || !Number.isFinite(amountCents) || amountCents <= 0) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        httpStatus: 400,
        messageEn: 'Invalid Paymob transaction ID or amount_cents.',
        messageAr: 'معرف المعاملة أو المبلغ غير صالح.',
      };
    }
    const amountEgp = Math.round((amountCents / 100) * 100) / 100;
    const refundedAmountCentsRaw =
      obj.refunded_amount_cents !== undefined && obj.refunded_amount_cents !== null
        ? Math.round(Number(obj.refunded_amount_cents))
        : undefined;
    const refundedAmountCents =
      refundedAmountCentsRaw !== undefined && Number.isFinite(refundedAmountCentsRaw) && refundedAmountCentsRaw > 0
        ? refundedAmountCentsRaw
        : undefined;

    // Resolve internal payment record references before checking integration fallback compatibility
    const extras = (obj.payment_key_claims?.extra ?? {}) as Record<string, unknown>;
    const merchantOrderId =
      typeof obj.order === 'object' && obj.order !== null && typeof obj.order.merchant_order_id === 'string'
        ? obj.order.merchant_order_id.trim()
        : '';
    const incomingOrderId =
      typeof obj.order === 'object' && obj.order !== null && obj.order.id !== undefined
        ? String(obj.order.id).trim()
        : typeof obj.order === 'string' || typeof obj.order === 'number'
        ? String(obj.order).trim()
        : '';
    const extraPaymentId = typeof extras.paymentId === 'string' ? extras.paymentId.trim() : '';
    const extraUserId = typeof extras.userId === 'string' ? extras.userId.trim() : '';

    if (!incomingOrderId) {
      return {
        ok: false,
        code: 'ORDER_MISMATCH',
        httpStatus: 400,
        messageEn: 'Webhook payload is missing required signed Paymob order ID.',
        messageAr: 'إشعار الدفع يفتقد رقم طلب Paymob الموقّع.',
      };
    }

    const specialRef = merchantOrderId || extraPaymentId;
    let existing =
      (specialRef ? this.getTransactionBySpecialRef(specialRef) : undefined) ??
      (extraPaymentId ? this.transactionsById.get(extraPaymentId) : undefined);

    const hasAtomicSettlement = Boolean(this.persistence?.settleWebhookTransactionAtomic);
    const candidatePaymentId =
      specialRef && VALID_ID_REGEX.test(specialRef)
        ? specialRef
        : extraPaymentId && VALID_ID_REGEX.test(extraPaymentId)
        ? extraPaymentId
        : existing?.id ?? '';

    // AUD-R1-06: Derive settlement state EXCLUSIVELY from the 20 HMAC-signed fields
    // (`is_refunded`, `is_voided`, `pending`, `success`, `error_occured`).
    // Unsigned flags (`is_canceled`, `is_cancelled`, `is_expired`, `txn_response_code`)
    // MUST NEVER override signed status or poison a PENDING payment.
    const isSuccess = parseBoolFlag(obj.success);
    const isPending = parseBoolFlag(obj.pending);
    const isError = parseBoolFlag(obj.error_occured);
    const isVoided = parseBoolFlag(obj.is_voided);
    const isRefunded = parseBoolFlag(obj.is_refunded);

    let nextStatus: PaymobPaymentStatus;
    if (isRefunded) {
      nextStatus = 'REFUNDED';
    } else if (isVoided) {
      nextStatus = 'VOIDED';
    } else if (isPending) {
      nextStatus = 'PENDING';
    } else if (isSuccess && !isError) {
      nextStatus = 'PAID';
    } else {
      nextStatus = 'FAILED';
    }

    // Unsigned cancellation/expiry indicators are strictly non-binding sub-classifications
    // of `failureReason`, ONLY when the HMAC-signed fields themselves confirm `success === false && pending === false`.
    let failureReason: string | undefined;
    if (nextStatus === 'FAILED') {
      const rawMessage = sanitizeText(obj.data?.message, '', 160);
      if (!isSuccess && !isPending) {
        const txnResponseCode = String(obj.data?.txn_response_code ?? '').trim().toUpperCase();
        const hintCancelled =
          parseBoolFlag(obj.is_canceled) ||
          parseBoolFlag(obj.is_cancelled) ||
          txnResponseCode.includes('CANCEL');
        const hintExpired =
          parseBoolFlag(obj.is_expired) || txnResponseCode.includes('EXPIRE');
        if (hintCancelled) {
          failureReason = rawMessage
            ? `CANCELLED: ${rawMessage}`.slice(0, 200)
            : 'Payment failed (cancelled)';
        } else if (hintExpired) {
          failureReason = rawMessage
            ? `EXPIRED: ${rawMessage}`.slice(0, 200)
            : 'Payment failed (expired)';
        } else {
          failureReason = rawMessage || 'Payment failed';
        }
      } else {
        failureReason = rawMessage || 'Payment failed (error_occured)';
      }
    }

    const incomingIntegration = String(obj.integration_id ?? '').trim();
    let allowedIntegrationSet = new Set(
      config.channels.filter((c) => c.active).map((c) => String(c.id))
    );
    let knownConfiguredIntegrationSet = new Set(config.channels.map((c) => String(c.id)));

    if (
      allowedIntegrationSet.size > 0 &&
      (!incomingIntegration || !allowedIntegrationSet.has(incomingIntegration))
    ) {
      // Check authoritative Firestore operational config if the channel was enabled dynamically
      if (this.persistence?.loadOperationalPaymentConfig) {
        const persistedOpCfg = await this.persistence.loadOperationalPaymentConfig();
        if (persistedOpCfg) {
          const resolvedChannels = resolveConfiguredChannels(this.envSource(), persistedOpCfg);
          allowedIntegrationSet = new Set(
            resolvedChannels.channels.filter((c) => c.active).map((c) => String(c.id))
          );
          knownConfiguredIntegrationSet = new Set(
            resolvedChannels.channels.map((c) => String(c.id))
          );
        }
      }

      if (!incomingIntegration || !allowedIntegrationSet.has(incomingIntegration)) {
        // Only load on this mismatch path so fast-path atomic settlement skips redundant pre-tx reads
        if (!existing && this.persistence?.loadTransaction) {
          const lookupIds = [specialRef, extraPaymentId].filter(
            (id): id is string => Boolean(id) && VALID_ID_REGEX.test(id)
          );
          for (const id of lookupIds) {
            const loaded = await this.persistence.loadTransaction(id);
            if (loaded) {
              existing = loaded;
              this.transactionsById.set(loaded.id, loaded);
              this.paymentIdBySpecialRef.set(loaded.specialReference, loaded.id);
              if (loaded.paymobTransactionId) {
                this.paymentIdByPaymobTxId.set(loaded.paymobTransactionId, loaded.id);
              }
              break;
            }
          }
        }

        const recordedIntegrations = existing?.integrationIdUsed
          ? existing.integrationIdUsed
              .split(',')
              .map((token) => token.trim())
              .filter(Boolean)
          : [];
        const matchesExistingTransactionIntegration =
          Boolean(incomingIntegration) && recordedIntegrations.includes(incomingIntegration);
        const isPostSettlementReversalOnKnownChannel =
          Boolean(incomingIntegration) &&
          existing?.status === 'PAID' &&
          (nextStatus === 'REFUNDED' || nextStatus === 'VOIDED') &&
          knownConfiguredIntegrationSet.has(incomingIntegration);

        if (!matchesExistingTransactionIntegration && !isPostSettlementReversalOnKnownChannel) {
          return {
            ok: false,
            code: 'INTEGRATION_MISMATCH',
            httpStatus: 400,
            messageEn: `Webhook integration_id (${incomingIntegration || 'MISSING'}) is not in active configured Paymob integrations.`,
            messageAr: 'معرف التكامل في إشعار الدفع لا يطابق قنوات الدفع المفعّلة.',
          };
        }
      }
    }

    // Stateless multi-instance lookup: skip pre-transaction load when atomic Firestore settlement
    // is available and we already have a valid paymentId candidate (saves 1 read per cold webhook).
    if (!existing && this.persistence?.loadTransaction && !(hasAtomicSettlement && candidatePaymentId)) {
      const lookupIds = [specialRef, extraPaymentId].filter(
        (id): id is string => Boolean(id) && VALID_ID_REGEX.test(id)
      );
      for (const id of lookupIds) {
        const loaded = await this.persistence.loadTransaction(id);
        if (loaded) {
          existing = loaded;
          this.transactionsById.set(loaded.id, loaded);
          this.paymentIdBySpecialRef.set(loaded.specialReference, loaded.id);
          if (loaded.paymobTransactionId) {
            this.paymentIdByPaymobTxId.set(loaded.paymobTransactionId, loaded.id);
          }
          break;
        }
      }
    }

    // AUD-R1-01: Strictly require a pre-existing server-created PaymentTransaction intention.
    // NEVER synthesize a cold-webhook transaction or trust unsigned `extra.userId`.
    if (!candidatePaymentId) {
      return {
        ok: false,
        code: 'PAYMENT_INTENTION_NOT_FOUND',
        httpStatus: 404,
        messageEn: 'No pre-existing payment intention matched this webhook reference.',
        messageAr: 'لم يتم العثور على نية دفع مسجلة مطابقة لهذا الإشعار.',
      };
    }

    const idempotencyKey = `paymob_tx_${paymobTxId}`;

    // Atomic transactional settlement path (e.g. Firestore runTransaction on Cloud Run).
    // Authoritative existence, paymobOrderId, amount, currency, ownership, and global
    // `paymob_transactions/{paymobTxId}` lock checks execute atomically inside the transaction.
    if (this.persistence?.settleWebhookTransactionAtomic) {
      const atomicRes = await this.persistence.settleWebhookTransactionAtomic({
        paymentId: existing?.id ?? candidatePaymentId,
        specialReference: existing?.specialReference ?? candidatePaymentId,
        claimedUserId: extraUserId || undefined,
        mode: existing?.mode ?? (config.sandboxMode ? 'SANDBOX' : 'LIVE'),
        amountEgp,
        amountCents,
        currency: 'EGP',
        refundedAmountCents,
        nextStatus,
        paymobTransactionId: paymobTxId,
        paymobOrderId: incomingOrderId,
        integrationIdUsed: incomingIntegration || existing?.integrationIdUsed,
        idempotencyKey,
        failureReason,
        sourceType: obj.source_data?.type ? sanitizeText(obj.source_data.type, '', 32) : undefined,
        sourceSubType: obj.source_data?.sub_type
          ? sanitizeText(obj.source_data.sub_type, '', 32)
          : undefined,
        sourcePanLast4: obj.source_data?.pan ? sanitizeText(obj.source_data.pan, '', 12) : undefined,
        nowIso,
      });

      if (!atomicRes.ok) {
        return atomicRes;
      }

      const committed = atomicRes.transaction;
      this.transactionsById.set(committed.id, committed);
      this.paymentIdBySpecialRef.set(committed.specialReference, committed.id);
      this.paymentIdByPaymobTxId.set(paymobTxId, committed.id);
      if (atomicRes.ledgerEntry) {
        this.walletCreditsByIdempotencyKey.set(idempotencyKey, atomicRes.ledgerEntry);
      }
      if (atomicRes.reversalLedgerEntry) {
        this.walletCreditsByIdempotencyKey.set(
          atomicRes.reversalLedgerEntry.idempotencyKey,
          atomicRes.reversalLedgerEntry
        );
      }

      return {
        ok: true,
        data: {
          paymentId: committed.id,
          paymobTransactionId: paymobTxId,
          status: committed.status,
          duplicate: atomicRes.duplicate,
          credited: atomicRes.credited,
          reversed: atomicRes.reversed,
          recoveredReversalEgp: atomicRes.recoveredReversalEgp,
          unrecoveredShortfallEgp: atomicRes.unrecoveredShortfallEgp,
          amountEgp: committed.amountEgp,
          ledgerEntry: atomicRes.ledgerEntry,
          reversalLedgerEntry: atomicRes.reversalLedgerEntry,
        },
      };
    }

    // Non-atomic (in-memory) path: reject cold webhooks that have no pre-existing intention
    if (!existing) {
      return {
        ok: false,
        code: 'PAYMENT_INTENTION_NOT_FOUND',
        httpStatus: 404,
        messageEn: 'No pre-existing payment intention matched this webhook reference.',
        messageAr: 'لم يتم العثور على نية دفع مسجلة مطابقة لهذا الإشعار.',
      };
    }

    // Pre-tx validations for in-memory path (mirrors Firestore atomic settlement rules)
    if (existing.currency !== 'EGP') {
      return {
        ok: false,
        code: 'UNSUPPORTED_CURRENCY',
        httpStatus: 400,
        messageEn: `Stored payment intention currency (${existing.currency}) is not EGP.`,
        messageAr: 'عملة نية الدفع المحفوظة غير مدعومة.',
      };
    }
    if (!existing.paymobOrderId || existing.paymobOrderId !== incomingOrderId) {
      return {
        ok: false,
        code: 'ORDER_MISMATCH',
        httpStatus: 400,
        messageEn: `Webhook order ID (${incomingOrderId}) does not match stored Paymob order ID (${existing.paymobOrderId || 'MISSING'}).`,
        messageAr: 'رقم طلب Paymob في إشعار الدفع لا يطابق رقم الطلب المحفوظ.',
      };
    }
    if (existing.userId && extraUserId && existing.userId !== extraUserId) {
      return {
        ok: false,
        code: 'OWNERSHIP_MISMATCH',
        httpStatus: 400,
        messageEn: `Webhook owner (${extraUserId}) does not match stored payment owner (${existing.userId}).`,
        messageAr: 'صاحب المعاملة في إشعار الدفع لا يطابق صاحب سجل الدفع الأصلي.',
      };
    }

    // In-memory global paymobTxId lock check (mirrors `paymob_transactions/{paymobTxId}`)
    const existingLock = this.paymobTxLocksById.get(paymobTxId);
    if (existingLock && (existingLock.paymentId !== existing.id || existingLock.userId !== existing.userId)) {
      return {
        ok: false,
        code: 'PAYMOB_TX_ALREADY_CONSUMED',
        httpStatus: 409,
        messageEn: `Paymob transaction ID (${paymobTxId}) is already consumed by another payment intention or account.`,
        messageAr: 'معرف معاملة Paymob مستخدم بالفعل لنية دفع أو حساب آخر.',
      };
    }

    if (
      nextStatus === 'REFUNDED' &&
      ((refundedAmountCents !== undefined && refundedAmountCents < existing.amountCents) ||
        amountCents < existing.amountCents)
    ) {
      return {
        ok: false,
        code: 'PARTIAL_REFUND_UNSUPPORTED',
        httpStatus: 422,
        messageEn: `Partial refund (${refundedAmountCents ?? amountCents} piastres of ${existing.amountCents} piastres) is not supported; manual finance handling required.`,
        messageAr: 'الاسترداد الجزئي غير مدعوم آلياً ويتطلب معالجة مالية يدوية.',
      };
    }
    if (existing.amountCents !== amountCents) {
      return {
        ok: false,
        code: 'AMOUNT_MISMATCH',
        httpStatus: 400,
        messageEn: `Webhook amount (${amountCents} piastres) does not match intention amount (${existing.amountCents} piastres).`,
        messageAr: 'قيمة المبلغ في إشعار الدفع لا تطابق قيمة نية الدفع الأصلية.',
      };
    }

    if (existingLock?.credited && nextStatus === 'PAID') {
      const existingCredit =
        this.walletCreditsByIdempotencyKey.get(idempotencyKey) ??
        (existing.ledgerEntryId ? this.getCreditByPaymentId(existing.id) : undefined);
      return {
        ok: true,
        data: {
          paymentId: existing.id,
          paymobTransactionId: paymobTxId,
          status: existing.status,
          duplicate: true,
          credited: false,
          reversed: false,
          amountEgp: existing.amountEgp,
          ledgerEntry: existingCredit,
        },
      };
    }

    // In-memory state-machine evaluation (mirrors Firestore atomic settlement rules)
    const transition = evaluatePaymobStateTransition(existing.status, nextStatus);
    if (transition.action === 'REJECT') {
      return {
        ok: false,
        code: 'INVALID_STATE',
        httpStatus: transition.httpStatus ?? 409,
        messageEn:
          transition.reason ?? `Cannot transition payment status ${existing.status} to ${nextStatus}.`,
        messageAr: 'انتقال حالة عملية الدفع غير مسموح به.',
      };
    }

    if (existing.status === 'PENDING' && nextStatus === 'PENDING') {
      const alreadyLocked = Boolean(existingLock);
      if (!alreadyLocked) {
        this.paymobTxLocksById.set(paymobTxId, {
          paymentId: existing.id,
          userId: existing.userId,
          status: 'PENDING',
          credited: false,
        });
        this.paymentIdByPaymobTxId.set(paymobTxId, existing.id);
      }
      return {
        ok: true,
        data: {
          paymentId: existing.id,
          paymobTransactionId: paymobTxId,
          status: 'PENDING',
          duplicate: alreadyLocked,
          credited: false,
          reversed: false,
          amountEgp: existing.amountEgp,
        },
      };
    }

    if (transition.action === 'NOOP_DUPLICATE' || transition.action === 'NOOP_STALE') {
      const existingCredit =
        this.walletCreditsByIdempotencyKey.get(idempotencyKey) ??
        (existing.ledgerEntryId ? this.getCreditByPaymentId(existing.id) : undefined);
      return {
        ok: true,
        data: {
          paymentId: existing.id,
          paymobTransactionId: paymobTxId,
          status: existing.status,
          duplicate: true,
          credited: false,
          reversed: false,
          amountEgp: existing.amountEgp,
          ledgerEntry: existingCredit,
        },
      };
    }

    if (
      existing.credited &&
      nextStatus === 'PAID' &&
      (this.walletCreditsByIdempotencyKey.has(idempotencyKey) || existing.ledgerEntryId)
    ) {
      return {
        ok: true,
        data: {
          paymentId: existing.id,
          paymobTransactionId: paymobTxId,
          status: existing.status,
          duplicate: true,
          credited: false,
          reversed: false,
          amountEgp: existing.amountEgp,
          ledgerEntry: this.walletCreditsByIdempotencyKey.get(idempotencyKey),
        },
      };
    }

    let createdCredit: ServerWalletCreditEntry | undefined;
    let reversalLedgerEntry: ServerWalletCreditEntry | undefined;
    let newlyCredited = false;
    let reversed = false;

    if (nextStatus === 'PAID' && !existing.credited) {
      const existingCredit = this.walletCreditsByIdempotencyKey.get(idempotencyKey);
      if (existingCredit) {
        createdCredit = existingCredit;
      } else {
        createdCredit = {
          id: `led_paymob_${paymobTxId}`,
          userId: existing.userId,
          paymentId: existing.id,
          paymobTransactionId: paymobTxId,
          idempotencyKey,
          amountEgp,
          currency: 'EGP',
          noteAr: `شحن المحفظة عبر Paymob (${existing.mode === 'SANDBOX' ? 'وضع التجربة' : 'مباشر'} · #${paymobTxId})`,
          noteEn: `Paymob wallet top-up (${existing.mode} · tx #${paymobTxId})`,
          createdAt: nowIso,
        };
        this.walletCreditsByIdempotencyKey.set(idempotencyKey, createdCredit);
        newlyCredited = true;
      }
    }

    if (
      existing.status === 'PAID' &&
      existing.credited &&
      (nextStatus === 'REFUNDED' || nextStatus === 'VOIDED')
    ) {
      const revIdemKey = `paymob_rev_${existing.id}`;
      if (!this.walletCreditsByIdempotencyKey.has(revIdemKey)) {
        reversalLedgerEntry = {
          id: `led_payrev_${existing.id.slice(0, 80)}`,
          userId: existing.userId,
          paymentId: existing.id,
          paymobTransactionId: paymobTxId,
          idempotencyKey: revIdemKey,
          amountEgp: -existing.amountEgp,
          currency: 'EGP',
          noteAr: `عكس شحن Paymob (${nextStatus} · #${paymobTxId})`,
          noteEn: `Paymob ${nextStatus.toLowerCase()} reversal (${existing.mode} · tx #${paymobTxId})`,
          createdAt: nowIso,
        };
        this.walletCreditsByIdempotencyKey.set(revIdemKey, reversalLedgerEntry);
        reversed = true;
      }
    }

    const updatedRecord: PaymentTransactionRecord = {
      ...existing,
      status: nextStatus,
      paymobTransactionId: paymobTxId,
      paymobOrderId: existing.paymobOrderId,
      integrationIdUsed: incomingIntegration || existing.integrationIdUsed,
      idempotencyKey,
      credited: existing.credited || newlyCredited,
      ledgerEntryId: existing.ledgerEntryId ?? createdCredit?.id,
      failureReason:
        nextStatus === 'FAILED' ? failureReason ?? 'Payment failed' : existing.failureReason,
      sourceType: obj.source_data?.type ? sanitizeText(obj.source_data.type, '', 32) : existing.sourceType,
      sourceSubType: obj.source_data?.sub_type
        ? sanitizeText(obj.source_data.sub_type, '', 32)
        : existing.sourceSubType,
      sourcePanLast4: obj.source_data?.pan
        ? sanitizeText(obj.source_data.pan, '', 12)
        : existing.sourcePanLast4,
      updatedAt: nowIso,
    };

    // Persist before mutating local memory caches so failed writes never pollute memory
    if (this.persistence) {
      await this.persistence.saveTransaction(updatedRecord);
      if (newlyCredited && createdCredit) {
        await this.persistence.saveWalletCredit(createdCredit);
      }
      if (reversed && reversalLedgerEntry) {
        await this.persistence.saveWalletCredit(reversalLedgerEntry);
      }
    }

    this.transactionsById.set(updatedRecord.id, updatedRecord);
    this.paymentIdBySpecialRef.set(updatedRecord.specialReference, updatedRecord.id);
    this.paymentIdByPaymobTxId.set(paymobTxId, updatedRecord.id);
    this.paymobTxLocksById.set(paymobTxId, {
      paymentId: updatedRecord.id,
      userId: updatedRecord.userId,
      status: updatedRecord.status,
      credited: updatedRecord.credited,
    });

    return {
      ok: true,
      data: {
        paymentId: updatedRecord.id,
        paymobTransactionId: paymobTxId,
        status: updatedRecord.status,
        duplicate: !newlyCredited && !reversed && nextStatus === 'PAID',
        credited: newlyCredited,
        reversed,
        recoveredReversalEgp: reversed ? existing.amountEgp : 0,
        unrecoveredShortfallEgp: 0,
        amountEgp: updatedRecord.amountEgp,
        ledgerEntry: createdCredit,
        reversalLedgerEntry,
      },
    };
  }

  /**
   * Verifies the browser redirect callback (GET /api/payments/paymob/callback).
   * SECURITY: NEVER credits wallet balance from the browser redirect — only the server-to-server
   * POST webhook is authoritative for settlement.
   */
  verifyRedirectCallback(query: Record<string, string | string[] | undefined>): {
    hmacValid: boolean;
    status: 'PAID' | 'FAILED' | 'PENDING' | 'INVALID';
    paymentId: string;
    paymobTransactionId: string;
  } {
    const pick = (k: string): string => {
      const v = query[k];
      return Array.isArray(v) ? v[0] ?? '' : v ?? '';
    };

    const configRes = loadWebhookPaymobConfigFromEnv(
      this.envSource(),
      this.resolveOperationalConfigSync()
    );
    const merchantOrderId = pick('merchant_order_id').trim();
    const paymobTxId = pick('id').trim();
    const resolvedTx =
      (merchantOrderId ? this.getTransactionBySpecialRef(merchantOrderId) : undefined) ??
      (paymobTxId && this.paymentIdByPaymobTxId.has(paymobTxId)
        ? this.transactionsById.get(this.paymentIdByPaymobTxId.get(paymobTxId)!)
        : undefined);
    const paymentId = resolvedTx?.id ?? (VALID_ID_REGEX.test(merchantOrderId) ? merchantOrderId : '');

    if (!configRes.ok) {
      return { hmacValid: false, status: 'INVALID', paymentId, paymobTransactionId: paymobTxId };
    }

    const hmacValid = verifyPaymobRedirectCallbackSignature(query, configRes.data.hmacSecret);
    if (!hmacValid) {
      return { hmacValid: false, status: 'INVALID', paymentId, paymobTransactionId: paymobTxId };
    }

    const success = parseBoolFlag(pick('success'));
    const pending = parseBoolFlag(pick('pending'));
    const errorOccured = parseBoolFlag(pick('error_occured'));

    const status: 'PAID' | 'FAILED' | 'PENDING' = pending
      ? 'PENDING'
      : success && !errorOccured
      ? 'PAID'
      : 'FAILED';

    return {
      hmacValid: true,
      status,
      paymentId,
      paymobTransactionId: paymobTxId,
    };
  }
}
