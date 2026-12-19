/**
 * Transactional Firestore Persistence Adapter for Paymob Egypt Wallet Top-Ups.
 *
 * Architectural & Security Guarantees:
 * - Strictly aligned with `firebase-blueprint.json` & `firestore.rules` schemas:
 *   - `/payment_transactions/{paymentId}` (`PaymentTransaction`)
 *   - `/wallets/{userId}` (`WalletAccount`)
 *   - `/wallets/{userId}/ledgers/{entryId}` (`WalletLedgerEntry`, append-only)
 * - Uses direct document-ID reads/writes inside a single Firestore `runTransaction()`
 *   (read-before-write compliant, zero composite index dependency on settlement path).
 * - Preserves `bookBalance === reservedBalance + availableBalance` without touching
 *   existing customer Match Fee reservations (`reservedBalance`).
 * - Deterministic append-only ledger ID (`led_paymob_<paymobTxId>`) prevents double
 *   crediting even under concurrent duplicate webhook deliveries across Cloud Run instances.
 * - Lazy runtime activation: remains completely inactive unless
 *   `ENABLE_FIRESTORE_PERSISTENCE === 'true'` is explicitly set (e.g., on Cloud Run
 *   after project ownership & `roles/datastore.user` IAM are configured).
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  evaluatePaymobStateTransition,
  type OperationalPaymentConfig,
  type PaymobMode,
  type PaymobPaymentStatus,
  type PaymobPersistenceAdapter,
  type PaymobReadinessCheckResult,
  type PaymentTransactionRecord,
  type ServerWalletCreditEntry,
} from './paymob.ts';
import { runWithContentionRetry } from '../lib/shardedCounters.ts';

export interface FirestoreDocSnapshotLike {
  readonly exists: boolean;
  readonly id: string;
  data(): Record<string, unknown> | undefined;
}

export interface FirestoreDocRefLike {
  readonly id: string;
  readonly path: string;
  get(): Promise<FirestoreDocSnapshotLike>;
  set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<unknown>;
}

export interface FirestoreQuerySnapshotBasic {
  readonly docs: ReadonlyArray<FirestoreDocSnapshotLike>;
}

export interface FirestoreCollectionQueryLike {
  where(fieldPath: string, opStr: '==' | 'in', value: unknown): FirestoreCollectionQueryLike;
  orderBy(fieldPath: string, directionStr?: 'asc' | 'desc'): FirestoreCollectionQueryLike;
  startAfter?(...fieldValues: unknown[]): FirestoreCollectionQueryLike;
  limit(limitCount: number): FirestoreCollectionQueryLike;
  get(): Promise<FirestoreQuerySnapshotBasic>;
}

export interface FirestoreTransactionLike {
  get(ref: FirestoreDocRefLike): Promise<FirestoreDocSnapshotLike>;
  set(
    ref: FirestoreDocRefLike,
    data: Record<string, unknown>,
    options?: { merge?: boolean }
  ): unknown;
  delete?(ref: FirestoreDocRefLike): unknown;
}

export interface FirestoreClientLike {
  doc(documentPath: string): FirestoreDocRefLike;
  collection?(collectionPath: string): FirestoreCollectionQueryLike;
  runTransaction<T>(updateFunction: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T>;
}

export interface FirestoreCursorToken {
  createdAt: string;
  id: string;
}

export interface PaginatedFirestoreResult<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  pageSize: number;
}

export interface PersistedWalletSummary {
  ownerId: string;
  currency: 'EGP';
  bookBalance: number;
  reservedBalance: number;
  availableBalance: number;
  updatedAt: string;
}

export interface PersistedWalletLedgerRecord {
  id: string;
  ownerId: string;
  entryType:
    | 'TOP_UP'
    | 'MATCH_FEE'
    | 'PROMOTION_COVERAGE'
    | 'TECHNICAL_REFUND'
    | 'ADMIN_ADJUSTMENT'
    | 'ACCOUNT_DELETION_FORFEIT';
  amount: number;
  idempotencyKey?: string;
  note: string;
  createdAt: string;
}

export interface AtomicWebhookSettlementInput {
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
}

export type AtomicWebhookSettlementResult =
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
      walletSnapshot?: {
        bookBalance: number;
        reservedBalance: number;
        availableBalance: number;
      };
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
    };

export type FirestoreTimestampFactory = (isoString: string) => unknown;

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function toCents(egp: number): number {
  return Math.round(egp * 100);
}

function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

function toIsoString(val: unknown, fallbackIso: string): string {
  if (typeof val === 'string' && val.trim()) return val;
  if (val instanceof Date) return val.toISOString();
  if (
    typeof val === 'object' &&
    val !== null &&
    'toDate' in val &&
    typeof (val as { toDate: unknown }).toDate === 'function'
  ) {
    try {
      return ((val as { toDate: () => Date }).toDate()).toISOString();
    } catch {
      return fallbackIso;
    }
  }
  return fallbackIso;
}

function clampString(value: string | undefined, maxLen: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

const DEFAULT_QUERY_PAGE_SIZE = 25;
const MAX_QUERY_PAGE_SIZE = 50;

export function clampFirestorePageSize(pageSize?: number): number {
  if (typeof pageSize !== 'number' || !Number.isFinite(pageSize)) return DEFAULT_QUERY_PAGE_SIZE;
  return Math.max(1, Math.min(MAX_QUERY_PAGE_SIZE, Math.round(pageSize)));
}

export function encodeFirestoreCursor(token: FirestoreCursorToken): string {
  return Buffer.from(JSON.stringify({ c: token.createdAt, id: token.id }), 'utf8').toString('base64url');
}

export function decodeFirestoreCursor(cursor: string | undefined): FirestoreCursorToken | null {
  if (!cursor || typeof cursor !== 'string') return null;
  const trimmed = cursor.trim();
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const parsed = JSON.parse(Buffer.from(trimmed, 'base64url').toString('utf8')) as {
      c?: unknown;
      id?: unknown;
    };
    if (
      typeof parsed.c === 'string' &&
      parsed.c.length > 0 &&
      !Number.isNaN(Date.parse(parsed.c)) &&
      typeof parsed.id === 'string' &&
      VALID_ID_REGEX.test(parsed.id)
    ) {
      return { createdAt: parsed.c, id: parsed.id };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Serializes a PaymentTransactionRecord into the field allowlist defined by
 * `firebase-blueprint.json` (`PaymentTransaction`). Persists `integrationIdUsed`
 * for cross-instance webhook validation and persists `checkoutUrl` strictly while
 * `status === 'PENDING'` (stripping it automatically upon terminal/settled updates).
 */
export function toFirestorePaymentTransactionDoc(
  tx: PaymentTransactionRecord,
  toTimestamp: FirestoreTimestampFactory = (iso) => new Date(iso)
): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: tx.id,
    userId: tx.userId,
    provider: 'PAYMOB',
    mode: tx.mode,
    amountEgp: round2(tx.amountEgp),
    amountCents: Math.round(tx.amountCents),
    currency: 'EGP',
    status: tx.status,
    specialReference: tx.specialReference,
    idempotencyKey: tx.idempotencyKey.slice(0, 128),
    credited: Boolean(tx.credited),
    createdAt: toTimestamp(tx.createdAt),
    updatedAt: toTimestamp(tx.updatedAt),
  };

  const intentionId = clampString(tx.intentionId, 128);
  if (intentionId) doc.intentionId = intentionId;

  const paymobOrderId = clampString(tx.paymobOrderId, 128);
  if (paymobOrderId) doc.paymobOrderId = paymobOrderId;

  const paymobTransactionId = clampString(tx.paymobTransactionId, 128);
  if (paymobTransactionId) doc.paymobTransactionId = paymobTransactionId;

  const integrationIdUsed = clampString(tx.integrationIdUsed, 128);
  if (integrationIdUsed) doc.integrationIdUsed = integrationIdUsed;

  if (tx.status === 'PENDING') {
    const checkoutUrl = clampString(tx.checkoutUrl, 1024);
    if (checkoutUrl) doc.checkoutUrl = checkoutUrl;
  }

  const ledgerEntryId = clampString(tx.ledgerEntryId, 128);
  if (ledgerEntryId) doc.ledgerEntryId = ledgerEntryId;

  const failureReason = clampString(tx.failureReason, 200);
  if (failureReason) doc.failureReason = failureReason;

  return doc;
}

/**
 * Deserializes a Firestore `payment_transactions/{paymentId}` document back into
 * a typed `PaymentTransactionRecord`.
 */
export function fromFirestorePaymentTransactionDoc(
  docId: string,
  data: Record<string, unknown>,
  fallbackIso: string = new Date().toISOString()
): PaymentTransactionRecord {
  const statusRaw = String(data.status ?? 'PENDING');
  const status: PaymobPaymentStatus =
    statusRaw === 'PAID' ||
    statusRaw === 'FAILED' ||
    statusRaw === 'CANCELLED' ||
    statusRaw === 'EXPIRED' ||
    statusRaw === 'VOIDED' ||
    statusRaw === 'REFUNDED'
      ? statusRaw
      : 'PENDING';

  const mode: PaymobMode = data.mode === 'LIVE' ? 'LIVE' : 'SANDBOX';
  const amountCents = Math.round(Number(data.amountCents ?? 0));
  const amountEgp = round2(Number(data.amountEgp ?? amountCents / 100));

  return {
    id: typeof data.id === 'string' && data.id ? data.id : docId,
    userId: String(data.userId ?? ''),
    provider: 'PAYMOB',
    mode,
    amountEgp,
    amountCents,
    currency: 'EGP',
    status,
    specialReference:
      typeof data.specialReference === 'string' && data.specialReference
        ? data.specialReference
        : docId,
    intentionId: typeof data.intentionId === 'string' ? data.intentionId : undefined,
    paymobOrderId: typeof data.paymobOrderId === 'string' ? data.paymobOrderId : undefined,
    paymobTransactionId:
      typeof data.paymobTransactionId === 'string' ? data.paymobTransactionId : undefined,
    integrationIdUsed:
      typeof data.integrationIdUsed === 'string' && data.integrationIdUsed
        ? data.integrationIdUsed
        : undefined,
    idempotencyKey:
      typeof data.idempotencyKey === 'string' && data.idempotencyKey
        ? data.idempotencyKey
        : `paymob_init_${docId}`,
    ledgerEntryId: typeof data.ledgerEntryId === 'string' ? data.ledgerEntryId : undefined,
    credited: Boolean(data.credited),
    checkoutUrl:
      status === 'PENDING' && typeof data.checkoutUrl === 'string' && data.checkoutUrl
        ? data.checkoutUrl
        : undefined,
    failureReason: typeof data.failureReason === 'string' ? data.failureReason : undefined,
    createdAt: toIsoString(data.createdAt, fallbackIso),
    updatedAt: toIsoString(data.updatedAt, fallbackIso),
  };
}

/**
 * Transactional Firestore persistence adapter implementing `PaymobPersistenceAdapter`
 * plus atomic webhook settlement across `payment_transactions`, `wallets`, and `ledgers`.
 */
export class FirestorePaymobPersistenceAdapter implements PaymobPersistenceAdapter {
  private readonly db: FirestoreClientLike;
  private readonly toTimestamp: FirestoreTimestampFactory;
  private readonly projectId?: string;
  private readonly databaseId?: string;
  private readonly readinessTimeoutMs: number;

  constructor(options: {
    db: FirestoreClientLike;
    toTimestamp?: FirestoreTimestampFactory;
    projectId?: string;
    databaseId?: string;
    readinessTimeoutMs?: number;
  }) {
    this.db = options.db;
    this.toTimestamp = options.toTimestamp ?? ((iso) => new Date(iso));
    this.projectId = options.projectId;
    this.databaseId = options.databaseId;
    this.readinessTimeoutMs = Math.max(100, options.readinessTimeoutMs ?? 5_000);
  }

  /**
   * Live Firestore readiness probe used by startup validation and `/readyz`.
   * Performs a single lightweight document read against the configured named database
   * to verify network reachability, valid ADC credentials, IAM access, and database existence.
   */
  async checkReadiness(): Promise<PaymobReadinessCheckResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const probePromise = this.db.doc('_system_health/webhook_readiness').get();
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`Firestore readiness probe timed out after ${this.readinessTimeoutMs}ms.`);
          (err as { code?: number }).code = 4; // gRPC DEADLINE_EXCEEDED
          reject(err);
        }, this.readinessTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      });

      await Promise.race([probePromise, timeoutPromise]);
      return {
        ok: true,
        projectId: this.projectId,
        databaseId: this.databaseId,
        messageEn: 'Firestore durable persistence is reachable and ready.',
      };
    } catch (err) {
      const classified = classifyFirestoreError(err);
      return {
        ok: false,
        code: classified.code,
        httpStatus: classified.httpStatus,
        projectId: this.projectId,
        databaseId: this.databaseId,
        messageEn: classified.messageEn,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async loadTransaction(paymentId: string): Promise<PaymentTransactionRecord | undefined> {
    if (!VALID_ID_REGEX.test(paymentId)) return undefined;
    const ref = this.db.doc(`payment_transactions/${paymentId}`);
    const snap = await ref.get();
    if (!snap.exists) return undefined;
    const data = snap.data();
    if (!data) return undefined;
    return fromFirestorePaymentTransactionDoc(snap.id, data);
  }

  /**
   * Loads authoritative non-secret operational payment configuration from Firestore:
   * - `platform_settings/global`: authoritative `minTopUpEgp`
   * - `platform_settings/payment_config`: authoritative `cardEnabled`, `walletEnabled`,
   *   `maxTopUpEgp`, and notices (`sandboxNoticeEn`, `sandboxNoticeAr`).
   */
  async loadOperationalPaymentConfig(): Promise<OperationalPaymentConfig | null> {
    const [globalSnap, paymentCfgSnap] = await Promise.all([
      this.db.doc('platform_settings/global').get(),
      this.db.doc('platform_settings/payment_config').get(),
    ]);
    if (!globalSnap.exists && !paymentCfgSnap.exists) {
      return null;
    }

    const globalData = globalSnap.exists ? globalSnap.data() ?? {} : {};
    const paymentCfgData = paymentCfgSnap.exists ? paymentCfgSnap.data() ?? {} : {};
    const out: OperationalPaymentConfig = {};

    const globalMin = Number(globalData.minTopUpEgp);
    const legacyCfgMin = Number(paymentCfgData.minTopUpEgp);
    if (Number.isFinite(globalMin) && globalMin > 0) {
      out.minTopUpEgp = fromCents(toCents(globalMin));
    } else if (Number.isFinite(legacyCfgMin) && legacyCfgMin > 0) {
      out.minTopUpEgp = fromCents(toCents(legacyCfgMin));
    }

    const rawMax = Number(paymentCfgData.maxTopUpEgp);
    if (Number.isFinite(rawMax) && rawMax > 0) {
      out.maxTopUpEgp = fromCents(toCents(rawMax));
    }

    if (typeof paymentCfgData.cardEnabled === 'boolean') {
      out.cardEnabled = paymentCfgData.cardEnabled;
    }
    if (typeof paymentCfgData.walletEnabled === 'boolean') {
      out.walletEnabled = paymentCfgData.walletEnabled;
    }
    if (typeof paymentCfgData.sandboxNoticeEn === 'string' && paymentCfgData.sandboxNoticeEn.trim()) {
      out.sandboxNoticeEn = paymentCfgData.sandboxNoticeEn.trim();
    }
    if (typeof paymentCfgData.sandboxNoticeAr === 'string' && paymentCfgData.sandboxNoticeAr.trim()) {
      out.sandboxNoticeAr = paymentCfgData.sandboxNoticeAr.trim();
    }

    return Object.keys(out).length > 0 ? out : null;
  }

  async saveTransaction(txRecord: PaymentTransactionRecord): Promise<void> {
    if (!VALID_ID_REGEX.test(txRecord.id)) {
      throw new Error(`Invalid paymentId for Firestore persistence: ${txRecord.id}`);
    }
    const ref = this.db.doc(`payment_transactions/${txRecord.id}`);
    const payload = toFirestorePaymentTransactionDoc(txRecord, this.toTimestamp);

    // Non-clobbering write: if a faster Paymob webhook already settled this transaction
    // beyond PENDING (or credited it), NEVER overwrite it back to PENDING.
    await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const existingSnap = await tx.get(ref);
          if (existingSnap.exists && existingSnap.data()) {
            const existing = fromFirestorePaymentTransactionDoc(
              existingSnap.id,
              existingSnap.data()!
            );
            if (
              txRecord.status === 'PENDING' &&
              (existing.status !== 'PENDING' || existing.credited)
            ) {
              return;
            }
          }
          tx.set(ref, payload, { merge: false });
        }),
      { maxAttempts: 5, baseDelayMs: 20, maxDelayMs: 400 }
    );
  }

  async saveWalletCredit(credit: ServerWalletCreditEntry): Promise<void> {
    if (!VALID_ID_REGEX.test(credit.userId) || !VALID_ID_REGEX.test(credit.id)) {
      throw new Error('Invalid userId or ledgerEntryId for Firestore wallet credit.');
    }
    if (!Number.isFinite(credit.amountEgp) || credit.amountEgp <= 0) {
      throw new Error('Invalid non-finite or non-positive credit amount.');
    }

    const walletRef = this.db.doc(`wallets/${credit.userId}`);
    const ledgerRef = this.db.doc(`wallets/${credit.userId}/ledgers/${credit.id}`);

    await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          // Strictly read before write
          const [walletSnap, ledgerSnap] = await Promise.all([
            tx.get(walletRef),
            tx.get(ledgerRef),
          ]);
          if (ledgerSnap.exists) {
            return;
          }

          const prevData = walletSnap.exists ? walletSnap.data() ?? {} : {};
          const prevBook = Number(prevData.bookBalance ?? 0);
          const prevReserved = Number(prevData.reservedBalance ?? 0);
          const nextBook = round2(prevBook + credit.amountEgp);
          const nextReserved = round2(prevReserved);
          const nextAvailable = round2(nextBook - nextReserved);

          if (
            !Number.isFinite(prevBook) ||
            !Number.isFinite(prevReserved) ||
            !Number.isFinite(nextBook) ||
            !Number.isFinite(nextReserved) ||
            !Number.isFinite(nextAvailable) ||
            nextBook < 0 ||
            nextReserved < 0 ||
            nextAvailable < 0 ||
            Math.abs(nextBook - round2(nextReserved + nextAvailable)) > 0.001
          ) {
            throw new Error('Wallet balance invariant violation prevented during credit.');
          }

          tx.set(walletRef, {
            ownerId: credit.userId,
            currency: 'EGP',
            bookBalance: nextBook,
            reservedBalance: nextReserved,
            availableBalance: nextAvailable,
            updatedAt: this.toTimestamp(credit.createdAt),
          });

          tx.set(ledgerRef, {
            id: credit.id,
            ownerId: credit.userId,
            entryType: 'TOP_UP',
            amount: round2(credit.amountEgp),
            idempotencyKey: credit.idempotencyKey.slice(0, 128),
            note: credit.noteEn.slice(0, 240),
            createdAt: this.toTimestamp(credit.createdAt),
          });
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );
  }

  /**
   * Direct O(1) document read of a user's operational wallet summary (`wallets/{userId}`).
   */
  async getWalletSummary(userId: string): Promise<PersistedWalletSummary | null> {
    if (!VALID_ID_REGEX.test(userId)) return null;
    const snap = await this.db.doc(`wallets/${userId}`).get();
    if (!snap.exists || !snap.data()) return null;
    const data = snap.data()!;
    const rawBook = Number(data.bookBalance ?? 0);
    const rawReserved = Number(data.reservedBalance ?? 0);
    const rawAvailable = Number(data.availableBalance ?? rawBook - rawReserved);
    if (!Number.isFinite(rawBook) || !Number.isFinite(rawReserved) || !Number.isFinite(rawAvailable)) {
      throw new Error(`Corrupted non-finite wallet balances in wallets/${userId}.`);
    }
    const bookBalance = round2(rawBook);
    const reservedBalance = round2(rawReserved);
    const availableBalance = round2(rawAvailable);
    return {
      ownerId: typeof data.ownerId === 'string' && data.ownerId ? data.ownerId : userId,
      currency: 'EGP',
      bookBalance,
      reservedBalance,
      availableBalance,
      updatedAt: toIsoString(data.updatedAt, new Date().toISOString()),
    };
  }

  /**
   * Bounded, cursor-paginated read of `wallets/{userId}/ledgers`.
   * - Without `entryType`: uses single-field `createdAt DESC, __name__ DESC`.
   * - With `entryType`: matches composite index #22 (`ledgers: entryType ASC, createdAt DESC, __name__ DESC`).
   */
  async listWalletLedgers(params: {
    userId: string;
    entryType?: PersistedWalletLedgerRecord['entryType'];
    pageSize?: number;
    cursor?: string;
  }): Promise<PaginatedFirestoreResult<PersistedWalletLedgerRecord>> {
    const safeLimit = clampFirestorePageSize(params.pageSize);
    if (!VALID_ID_REGEX.test(params.userId) || !this.db.collection) {
      return { items: [], nextCursor: null, hasMore: false, pageSize: safeLimit };
    }
    let q = this.db.collection(`wallets/${params.userId}/ledgers`);
    if (params.entryType) {
      q = q.where('entryType', '==', params.entryType);
    }
    q = q.orderBy('createdAt', 'desc').orderBy('__name__', 'desc');
    const decoded = decodeFirestoreCursor(params.cursor);
    if (decoded && q.startAfter) {
      q = q.startAfter(this.toTimestamp(decoded.createdAt), decoded.id);
    }
    const snap = await q.limit(safeLimit + 1).get();
    const hasMore = snap.docs.length > safeLimit;
    const pageDocs = hasMore ? snap.docs.slice(0, safeLimit) : snap.docs;
    const nowIso = new Date().toISOString();
    const items: PersistedWalletLedgerRecord[] = pageDocs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const raw = d.data()!;
        const entryTypeRaw = String(raw.entryType ?? 'TOP_UP');
        const entryType: PersistedWalletLedgerRecord['entryType'] =
          entryTypeRaw === 'MATCH_FEE' ||
          entryTypeRaw === 'PROMOTION_COVERAGE' ||
          entryTypeRaw === 'TECHNICAL_REFUND' ||
          entryTypeRaw === 'ADMIN_ADJUSTMENT' ||
          entryTypeRaw === 'ACCOUNT_DELETION_FORFEIT'
            ? entryTypeRaw
            : 'TOP_UP';
        return {
          id: typeof raw.id === 'string' && raw.id ? raw.id : d.id,
          ownerId: typeof raw.ownerId === 'string' && raw.ownerId ? raw.ownerId : params.userId,
          entryType,
          amount: round2(Number(raw.amount ?? raw.amountEgp ?? 0)),
          idempotencyKey:
            typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey : undefined,
          note: typeof raw.note === 'string' ? raw.note : '',
          createdAt: toIsoString(raw.createdAt, nowIso),
        };
      });
    const last = items.length > 0 ? items[items.length - 1] : null;
    return {
      items,
      nextCursor: hasMore && last ? encodeFirestoreCursor({ createdAt: last.createdAt, id: last.id }) : null,
      hasMore,
      pageSize: safeLimit,
    };
  }

  async loadWalletLedgerEntry(params: {
    userId: string;
    entryId: string;
  }): Promise<ServerWalletCreditEntry | null> {
    if (!VALID_ID_REGEX.test(params.userId) || !VALID_ID_REGEX.test(params.entryId)) {
      return null;
    }
    const snap = await this.db.doc(`wallets/${params.userId}/ledgers/${params.entryId}`).get();
    if (!snap.exists || !snap.data()) return null;
    const raw = snap.data()!;
    const amountEgp = round2(Number(raw.amount ?? raw.amountEgp ?? 0));
    const noteText = typeof raw.note === 'string' && raw.note ? raw.note : `Top-up ${amountEgp} EGP`;
    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id : snap.id,
      userId: typeof raw.ownerId === 'string' && raw.ownerId ? raw.ownerId : params.userId,
      paymentId: typeof raw.paymentId === 'string' ? raw.paymentId : '',
      paymobTransactionId:
        typeof raw.paymobTransactionId === 'string' ? raw.paymobTransactionId : '',
      idempotencyKey: typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey : '',
      amountEgp,
      currency: 'EGP',
      noteAr: typeof raw.noteAr === 'string' && raw.noteAr ? raw.noteAr : noteText,
      noteEn: typeof raw.noteEn === 'string' && raw.noteEn ? raw.noteEn : noteText,
      createdAt: toIsoString(raw.createdAt, new Date().toISOString()),
    };
  }

  async listUserTopUpCredits(params: {
    userId: string;
    limit?: number;
  }): Promise<ServerWalletCreditEntry[]> {
    const page = await this.listWalletLedgers({
      userId: params.userId,
      entryType: 'TOP_UP',
      pageSize: params.limit ?? 25,
    });
    return page.items.map((item) => ({
      id: item.id,
      userId: item.ownerId,
      paymentId: '',
      paymobTransactionId: '',
      idempotencyKey: item.idempotencyKey ?? '',
      amountEgp: item.amount,
      currency: 'EGP',
      noteAr: item.note || `شحن رصيد عبر Paymob بمبلغ ${item.amount} جنيه`,
      noteEn: item.note || `Wallet top-up via Paymob (${item.amount} EGP)`,
      createdAt: item.createdAt,
    }));
  }

  /**
   * Bounded, cursor-paginated read of a user's Paymob payment transactions.
   * Matches composite index #23 (`payment_transactions: userId ASC, createdAt DESC, __name__ DESC`).
   */
  async listUserPaymentTransactions(params: {
    userId: string;
    pageSize?: number;
    cursor?: string;
  }): Promise<PaginatedFirestoreResult<PaymentTransactionRecord>> {
    const safeLimit = clampFirestorePageSize(params.pageSize);
    if (!VALID_ID_REGEX.test(params.userId) || !this.db.collection) {
      return { items: [], nextCursor: null, hasMore: false, pageSize: safeLimit };
    }
    let q = this.db
      .collection('payment_transactions')
      .where('userId', '==', params.userId)
      .orderBy('createdAt', 'desc')
      .orderBy('__name__', 'desc');
    const decoded = decodeFirestoreCursor(params.cursor);
    if (decoded && q.startAfter) {
      q = q.startAfter(this.toTimestamp(decoded.createdAt), decoded.id);
    }
    const snap = await q.limit(safeLimit + 1).get();
    const hasMore = snap.docs.length > safeLimit;
    const pageDocs = hasMore ? snap.docs.slice(0, safeLimit) : snap.docs;
    const nowIso = new Date().toISOString();
    const items = pageDocs
      .filter((d) => Boolean(d.data()))
      .map((d) => fromFirestorePaymentTransactionDoc(d.id, d.data()!, nowIso));
    const last = items.length > 0 ? items[items.length - 1] : null;
    return {
      items,
      nextCursor: hasMore && last ? encodeFirestoreCursor({ createdAt: last.createdAt, id: last.id }) : null,
      hasMore,
      pageSize: safeLimit,
    };
  }

  /**
   * Bounded, cursor-paginated ops lookup of payment transactions by settlement status.
   * Matches composite index #24 (`payment_transactions: status ASC, createdAt DESC, __name__ DESC`).
   */
  async listPaymentTransactionsByStatus(params: {
    status: PaymobPaymentStatus;
    pageSize?: number;
    cursor?: string;
  }): Promise<PaginatedFirestoreResult<PaymentTransactionRecord>> {
    const safeLimit = clampFirestorePageSize(params.pageSize);
    if (!this.db.collection) {
      return { items: [], nextCursor: null, hasMore: false, pageSize: safeLimit };
    }
    let q = this.db
      .collection('payment_transactions')
      .where('status', '==', params.status)
      .orderBy('createdAt', 'desc')
      .orderBy('__name__', 'desc');
    const decoded = decodeFirestoreCursor(params.cursor);
    if (decoded && q.startAfter) {
      q = q.startAfter(this.toTimestamp(decoded.createdAt), decoded.id);
    }
    const snap = await q.limit(safeLimit + 1).get();
    const hasMore = snap.docs.length > safeLimit;
    const pageDocs = hasMore ? snap.docs.slice(0, safeLimit) : snap.docs;
    const nowIso = new Date().toISOString();
    const items = pageDocs
      .filter((d) => Boolean(d.data()))
      .map((d) => fromFirestorePaymentTransactionDoc(d.id, d.data()!, nowIso));
    const last = items.length > 0 ? items[items.length - 1] : null;
    return {
      items,
      nextCursor: hasMore && last ? encodeFirestoreCursor({ createdAt: last.createdAt, id: last.id }) : null,
      hasMore,
      pageSize: safeLimit,
    };
  }

  /**
   * Atomically settles a verified Paymob webhook inside a single Firestore transaction:
   * 1. Reads `payment_transactions/{paymentId}`, `wallets/{userId}`, and
   *    `wallets/{userId}/ledgers/led_paymob_{paymobTxId}` before writing anything.
   * 2. Validates amount parity, ownership, and valid state transitions (`firestore.rules`).
   * 3. For first-time `PAID`, atomically writes the payment status, append-only ledger entry,
   *    and updated wallet summary while preserving `reservedBalance` and
   *    `bookBalance === reservedBalance + availableBalance`.
   * 4. For duplicate replays or stale downgrades, performs ZERO writes and returns `duplicate: true`.
   */
  async settleWebhookTransactionAtomic(
    input: AtomicWebhookSettlementInput
  ): Promise<AtomicWebhookSettlementResult> {
    if (!VALID_ID_REGEX.test(input.paymentId)) {
      return {
        ok: false,
        code: 'PAYMENT_INTENTION_NOT_FOUND',
        httpStatus: 404,
        messageEn: 'Invalid or unknown paymentId for transactional settlement.',
        messageAr: 'معرف نية الدفع غير صالح أو غير موجود.',
      };
    }

    const paymobTxId = String(input.paymobTransactionId ?? '').trim();
    if (!VALID_ID_REGEX.test(paymobTxId)) {
      return {
        ok: false,
        code: 'INVALID_STATE',
        httpStatus: 400,
        messageEn: 'Invalid Paymob transaction identifier.',
        messageAr: 'معرف معاملة Paymob غير صالح.',
      };
    }

    const incomingOrderId = String(input.paymobOrderId ?? '').trim();
    if (!incomingOrderId) {
      return {
        ok: false,
        code: 'ORDER_MISMATCH',
        httpStatus: 400,
        messageEn: 'Missing required Paymob order ID for settlement.',
        messageAr: 'رقم طلب Paymob مطلوب لإتمام التسوية.',
      };
    }

    if (input.currency && input.currency !== 'EGP') {
      return {
        ok: false,
        code: 'UNSUPPORTED_CURRENCY',
        httpStatus: 400,
        messageEn: `Unsupported settlement currency: ${input.currency}.`,
        messageAr: 'العملة غير مدعومة (المطلوب EGP).',
      };
    }

    const paymentRef = this.db.doc(`payment_transactions/${input.paymentId}`);
    const paymobTxLockRef = this.db.doc(`paymob_transactions/${paymobTxId}`);
    const ledgerEntryId = `led_paymob_${paymobTxId}`;
    if (!VALID_ID_REGEX.test(ledgerEntryId)) {
      return {
        ok: false,
        code: 'INVALID_STATE',
        httpStatus: 400,
        messageEn: 'Invalid Paymob transaction identifier.',
        messageAr: 'معرف معاملة Paymob غير صالح.',
      };
    }

    const reversalLedgerId = `led_payrev_${input.paymentId.slice(0, 80)}`;
    if (!VALID_ID_REGEX.test(reversalLedgerId)) {
      return {
        ok: false,
        code: 'INVALID_STATE',
        httpStatus: 400,
        messageEn: 'Invalid reversal ledger identifier.',
        messageAr: 'معرف قيد عكس العملية غير صالح.',
      };
    }

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx): Promise<AtomicWebhookSettlementResult> => {
          // Phase 1: Read authoritative intention AND global Paymob transaction lock atomically
          const [paymentSnap, paymobTxLockSnap] = await Promise.all([
            tx.get(paymentRef),
            tx.get(paymobTxLockRef),
          ]);

          // AUD-R1-01: Fail closed with 404 if no pre-existing intention exists (ZERO writes)
          if (!paymentSnap.exists) {
            return {
              ok: false,
              code: 'PAYMENT_INTENTION_NOT_FOUND',
              httpStatus: 404,
              messageEn: `Payment intention (${input.paymentId}) does not exist.`,
              messageAr: 'لم يتم العثور على نية الدفع المسجلة في النظام.',
            };
          }
          const rawPayment = paymentSnap.data();
          if (!rawPayment) {
            return {
              ok: false,
              code: 'PAYMENT_INTENTION_NOT_FOUND',
              httpStatus: 404,
              messageEn: `Payment intention (${input.paymentId}) has no data.`,
              messageAr: 'بيانات نية الدفع المسجلة غير موجودة.',
            };
          }

          const existing = fromFirestorePaymentTransactionDoc(paymentSnap.id, rawPayment, input.nowIso);

          const rawCurrency = String(rawPayment.currency ?? '').trim().toUpperCase();
          if (rawCurrency !== 'EGP') {
            return {
              ok: false,
              code: 'UNSUPPORTED_CURRENCY',
              httpStatus: 400,
              messageEn: `Stored payment intention currency (${rawCurrency || 'MISSING'}) is not EGP.`,
              messageAr: 'عملة نية الدفع المحفوظة غير مدعومة.',
            };
          }

          const resolvedUserId = existing.userId;
          if (!resolvedUserId || !VALID_ID_REGEX.test(resolvedUserId)) {
            return {
              ok: false,
              code: 'MISSING_PAYMENT_REFERENCE',
              httpStatus: 400,
              messageEn: 'Stored payment record has an invalid owner userId.',
              messageAr: 'سجل نية الدفع لا يحتوي على معرف مستخدم صالح.',
            };
          }

          if (input.claimedUserId && resolvedUserId !== input.claimedUserId) {
            return {
              ok: false,
              code: 'OWNERSHIP_MISMATCH',
              httpStatus: 400,
              messageEn: `Webhook owner (${input.claimedUserId}) does not match stored payment owner (${resolvedUserId}).`,
              messageAr: 'صاحب المعاملة في إشعار الدفع لا يطابق صاحب سجل الدفع الأصلي.',
            };
          }

          // Strict paymobOrderId parity (stored intention MUST hold matching paymobOrderId)
          if (!existing.paymobOrderId || existing.paymobOrderId !== incomingOrderId) {
            return {
              ok: false,
              code: 'ORDER_MISMATCH',
              httpStatus: 400,
              messageEn: `Webhook order ID (${incomingOrderId}) does not match stored Paymob order ID (${existing.paymobOrderId || 'MISSING'}).`,
              messageAr: 'رقم طلب Paymob في إشعار الدفع لا يطابق رقم الطلب المحفوظ.',
            };
          }

          // Global atomic lock validation: `paymob_transactions/{paymobTxId}`
          // Blocks cross-account and cross-intention replay across stateless Cloud Run instances
          const existingLockData = paymobTxLockSnap.exists ? paymobTxLockSnap.data() ?? {} : null;
          if (existingLockData) {
            const lockPaymentId =
              typeof existingLockData.paymentId === 'string' ? existingLockData.paymentId.trim() : '';
            const lockUserId =
              typeof existingLockData.userId === 'string' ? existingLockData.userId.trim() : '';
            if (lockPaymentId !== existing.id || lockUserId !== resolvedUserId) {
              return {
                ok: false,
                code: 'PAYMOB_TX_ALREADY_CONSUMED',
                httpStatus: 409,
                messageEn: `Paymob transaction ID (${paymobTxId}) is already consumed by another payment intention or account.`,
                messageAr: 'معرف معاملة Paymob مستخدم بالفعل لنية دفع أو حساب آخر.',
              };
            }
          }

          // Detect partial refund BEFORE generic amount mismatch so ops gets explicit 422
          if (
            input.nextStatus === 'REFUNDED' &&
            ((input.refundedAmountCents !== undefined &&
              input.refundedAmountCents > 0 &&
              input.refundedAmountCents < existing.amountCents) ||
              input.amountCents < existing.amountCents)
          ) {
            const alertId = `aud_paypart_${existing.id.slice(0, 48)}_${paymobTxId.slice(0, 28)}`;
            const alertRef = this.db.doc(`audit_logs/${alertId}`);
            tx.set(alertRef, {
              id: alertId,
              actorId: 'paymob_webhook_system',
              action: 'PAYMOB_PARTIAL_REFUND_REJECTED',
              targetType: 'PAYMENT_TRANSACTION',
              targetId: existing.id,
              summary: `Rejected unsupported partial refund (${input.refundedAmountCents ?? input.amountCents} piastres of ${existing.amountCents} piastres) on tx #${paymobTxId} for user ${resolvedUserId}. Manual finance resolution required.`,
              createdAt: this.toTimestamp(input.nowIso),
            });
            return {
              ok: false,
              code: 'PARTIAL_REFUND_UNSUPPORTED',
              httpStatus: 422,
              messageEn: `Partial refund (${input.refundedAmountCents ?? input.amountCents} piastres of ${existing.amountCents} piastres) is not supported; manual finance handling required.`,
              messageAr: 'الاسترداد الجزئي غير مدعوم آلياً ويتطلب معالجة مالية يدوية.',
            };
          }

          if (existing.amountCents !== input.amountCents) {
            return {
              ok: false,
              code: 'AMOUNT_MISMATCH',
              httpStatus: 400,
              messageEn: `Webhook amount (${input.amountCents} piastres) does not match stored payment amount (${existing.amountCents} piastres).`,
              messageAr: 'قيمة المبلغ في إشعار الدفع لا تطابق المبلغ المحفوظ في قاعدة البيانات.',
            };
          }

          // Phase 2: Complete all remaining reads BEFORE any write (Firestore transaction rule)
          const walletRef = this.db.doc(`wallets/${resolvedUserId}`);
          const ledgerRef = this.db.doc(`wallets/${resolvedUserId}/ledgers/${ledgerEntryId}`);
          const reversalLedgerRef = this.db.doc(
            `wallets/${resolvedUserId}/ledgers/${reversalLedgerId}`
          );
          const [walletSnap, ledgerSnap, reversalLedgerSnap] = await Promise.all([
            tx.get(walletRef),
            tx.get(ledgerRef),
            tx.get(reversalLedgerRef),
          ]);

          const baseRecord: PaymentTransactionRecord = existing;

          const prevWalletData = walletSnap.exists ? walletSnap.data() ?? {} : {};
          const prevBookRaw = Number(prevWalletData.bookBalance ?? 0);
          const prevReservedRaw = Number(prevWalletData.reservedBalance ?? 0);
          const prevAvailableRaw = walletSnap.exists
            ? Number(prevWalletData.availableBalance ?? prevBookRaw - prevReservedRaw)
            : 0;
          if (
            !Number.isFinite(prevBookRaw) ||
            !Number.isFinite(prevReservedRaw) ||
            !Number.isFinite(prevAvailableRaw)
          ) {
            return {
              ok: false,
              code: 'INVALID_STATE',
              httpStatus: 500,
              messageEn: 'Corrupted non-finite wallet balance detected before settlement.',
              messageAr: 'تم اكتشاف رصيد محفظة غير صالح قبل تسوية العملية.',
            };
          }
          const prevBookCents = toCents(prevBookRaw);
          const prevReservedCents = toCents(prevReservedRaw);
          const prevAvailableCents = toCents(prevAvailableRaw);
          const prevBook = fromCents(prevBookCents);
          const prevReserved = fromCents(prevReservedCents);
          const prevAvailable = fromCents(prevAvailableCents);

          if (
            prevBookCents < 0 ||
            prevReservedCents < 0 ||
            prevAvailableCents < 0 ||
            prevBookCents !== prevReservedCents + prevAvailableCents
          ) {
            return {
              ok: false,
              code: 'INVALID_STATE',
              httpStatus: 500,
              messageEn: 'Corrupted wallet balance invariant detected before settlement.',
              messageAr: 'تم اكتشاف خلل في توازن المحفظة قبل تسوية العملية.',
            };
          }

          // Same-(paymentId, userId) lock already credited and PAID replayed -> ZERO writes
          if (existingLockData?.credited === true && input.nextStatus === 'PAID') {
            const existingCredit: ServerWalletCreditEntry | undefined = ledgerSnap.exists
              ? this.readCreditFromSnapshot(ledgerSnap, resolvedUserId, baseRecord.id, paymobTxId)
              : undefined;
            return {
              ok: true,
              transaction: baseRecord,
              duplicate: true,
              credited: false,
              reversed: false,
              ledgerEntry: existingCredit,
              walletSnapshot: {
                bookBalance: prevBook,
                reservedBalance: prevReserved,
                availableBalance: prevAvailable,
              },
            };
          }

          // Evaluate authoritative state machine
          const transition = evaluatePaymobStateTransition(baseRecord.status, input.nextStatus);
          if (transition.action === 'REJECT') {
            return {
              ok: false,
              code: 'INVALID_STATE',
              httpStatus: transition.httpStatus ?? 409,
              messageEn:
                transition.reason ??
                `Cannot transition payment status ${baseRecord.status} to ${input.nextStatus}.`,
              messageAr: 'انتقال حالة عملية الدفع غير مسموح به.',
            };
          }

          // First-time PENDING webhook binds `paymob_transactions/{paymobTxId}` with credited=false
          // so the same paymobTxId can never be replayed against another account, while still
          // allowing the later signed PENDING -> PAID transition for the same (paymentId, userId).
          if (baseRecord.status === 'PENDING' && input.nextStatus === 'PENDING') {
            if (!paymobTxLockSnap.exists) {
              const nowTs = this.toTimestamp(input.nowIso);
              const pendingRecord: PaymentTransactionRecord = {
                ...baseRecord,
                paymobTransactionId: paymobTxId,
                integrationIdUsed: input.integrationIdUsed ?? baseRecord.integrationIdUsed,
                updatedAt: input.nowIso,
              };
              tx.set(
                paymentRef,
                toFirestorePaymentTransactionDoc(pendingRecord, this.toTimestamp),
                { merge: false }
              );
              tx.set(paymobTxLockRef, {
                id: paymobTxId,
                paymobTransactionId: paymobTxId,
                paymentId: baseRecord.id,
                userId: resolvedUserId,
                paymobOrderId: baseRecord.paymobOrderId,
                amountCents: baseRecord.amountCents,
                currency: 'EGP',
                status: 'PENDING',
                credited: false,
                settledAt: null,
                createdAt: nowTs,
                updatedAt: nowTs,
              });
              return {
                ok: true,
                transaction: pendingRecord,
                duplicate: false,
                credited: false,
                reversed: false,
                recoveredReversalEgp: 0,
                unrecoveredShortfallEgp: 0,
                walletSnapshot: {
                  bookBalance: prevBook,
                  reservedBalance: prevReserved,
                  availableBalance: prevAvailable,
                },
              };
            }
            return {
              ok: true,
              transaction: baseRecord,
              duplicate: true,
              credited: false,
              reversed: false,
              recoveredReversalEgp: 0,
              unrecoveredShortfallEgp: 0,
              walletSnapshot: {
                bookBalance: prevBook,
                reservedBalance: prevReserved,
                availableBalance: prevAvailable,
              },
            };
          }

          if (transition.action === 'NOOP_DUPLICATE' || transition.action === 'NOOP_STALE') {
            const existingCredit: ServerWalletCreditEntry | undefined = ledgerSnap.exists
              ? this.readCreditFromSnapshot(ledgerSnap, resolvedUserId, baseRecord.id, paymobTxId)
              : undefined;
            const existingReversal: ServerWalletCreditEntry | undefined = reversalLedgerSnap.exists
              ? this.readCreditFromSnapshot(
                  reversalLedgerSnap,
                  resolvedUserId,
                  baseRecord.id,
                  paymobTxId
                )
              : undefined;
            return {
              ok: true,
              transaction: baseRecord,
              duplicate: true,
              credited: false,
              reversed: false,
              recoveredReversalEgp: 0,
              unrecoveredShortfallEgp: 0,
              ledgerEntry: existingCredit,
              reversalLedgerEntry: existingReversal,
              walletSnapshot: {
                bookBalance: prevBook,
                reservedBalance: prevReserved,
                availableBalance: prevAvailable,
              },
            };
          }

          // Secondary idempotency guard: PAID replay where credit ledger already exists -> ZERO writes
          if (
            input.nextStatus === 'PAID' &&
            (baseRecord.credited || ledgerSnap.exists || Boolean(baseRecord.ledgerEntryId))
          ) {
            const existingCredit: ServerWalletCreditEntry | undefined = ledgerSnap.exists
              ? this.readCreditFromSnapshot(ledgerSnap, resolvedUserId, baseRecord.id, paymobTxId)
              : undefined;
            return {
              ok: true,
              transaction: baseRecord,
              duplicate: true,
              credited: false,
              reversed: false,
              ledgerEntry: existingCredit,
              walletSnapshot: {
                bookBalance: prevBook,
                reservedBalance: prevReserved,
                availableBalance: prevAvailable,
              },
            };
          }

          // Phase 3: Atomic writes (integer minor-unit arithmetic)
          let createdCredit: ServerWalletCreditEntry | undefined;
          let createdReversal: ServerWalletCreditEntry | undefined;
          let newlyCredited = false;
          let reversed = false;
          let recoveredReversalEgp = 0;
          let unrecoveredShortfallEgp = 0;
          let finalWalletSnapshot = {
            bookBalance: prevBook,
            reservedBalance: prevReserved,
            availableBalance: prevAvailable,
          };

          if (input.nextStatus === 'PAID' && !baseRecord.credited && !ledgerSnap.exists) {
            const creditCents = baseRecord.amountCents;
            const nextBookCents = prevBookCents + creditCents;
            const nextReservedCents = prevReservedCents;
            const nextAvailableCents = prevAvailableCents + creditCents;

            if (
              !Number.isInteger(creditCents) ||
              creditCents <= 0 ||
              nextBookCents < 0 ||
              nextReservedCents < 0 ||
              nextAvailableCents < 0 ||
              nextBookCents !== nextReservedCents + nextAvailableCents
            ) {
              return {
                ok: false,
                code: 'INVALID_STATE',
                httpStatus: 500,
                messageEn: 'Wallet balance invariant check failed before committing credit.',
                messageAr: 'تعذر التحقق من توازن المحفظة قبل إضافة الرصيد.',
              };
            }

            const nextBook = fromCents(nextBookCents);
            const nextReserved = fromCents(nextReservedCents);
            const nextAvailable = fromCents(nextAvailableCents);
            const creditAmountEgp = fromCents(creditCents);

            const noteAr = `شحن المحفظة عبر Paymob (${
              baseRecord.mode === 'SANDBOX' ? 'وضع التجربة' : 'مباشر'
            } · #${paymobTxId})`;
            const noteEn = `Paymob wallet top-up (${baseRecord.mode} · tx #${paymobTxId})`;

            createdCredit = {
              id: ledgerEntryId,
              userId: resolvedUserId,
              paymentId: baseRecord.id,
              paymobTransactionId: paymobTxId,
              idempotencyKey: input.idempotencyKey,
              amountEgp: creditAmountEgp,
              currency: 'EGP',
              noteAr,
              noteEn,
              createdAt: input.nowIso,
            };

            tx.set(walletRef, {
              ownerId: resolvedUserId,
              currency: 'EGP',
              bookBalance: nextBook,
              reservedBalance: nextReserved,
              availableBalance: nextAvailable,
              updatedAt: this.toTimestamp(input.nowIso),
            });

            tx.set(ledgerRef, {
              id: ledgerEntryId,
              ownerId: resolvedUserId,
              entryType: 'TOP_UP',
              amount: creditAmountEgp,
              idempotencyKey: input.idempotencyKey.slice(0, 128),
              note: noteEn.slice(0, 240),
              createdAt: this.toTimestamp(input.nowIso),
            });

            newlyCredited = true;
            finalWalletSnapshot = {
              bookBalance: nextBook,
              reservedBalance: nextReserved,
              availableBalance: nextAvailable,
            };
          }

          // Post-settlement full financial reversal (PAID -> REFUNDED | VOIDED):
          // Policy: DEBIT_AVAILABLE_AND_RECORD_SHORTFALL
          if (
            baseRecord.status === 'PAID' &&
            baseRecord.credited &&
            (input.nextStatus === 'REFUNDED' || input.nextStatus === 'VOIDED')
          ) {
            if (!reversalLedgerSnap.exists) {
              const reversalCents = baseRecord.amountCents;
              const recoverableCents = Math.min(prevAvailableCents, reversalCents);
              const shortfallCents = reversalCents - recoverableCents;
              const nextBookCents = prevBookCents - recoverableCents;
              const nextReservedCents = prevReservedCents;
              const nextAvailableCents = prevAvailableCents - recoverableCents;

              if (
                nextBookCents < 0 ||
                nextReservedCents < 0 ||
                nextAvailableCents < 0 ||
                nextBookCents !== nextReservedCents + nextAvailableCents
              ) {
                return {
                  ok: false,
                  code: 'INVALID_STATE',
                  httpStatus: 500,
                  messageEn: 'Wallet balance invariant check failed before committing reversal.',
                  messageAr: 'تعذر التحقق من توازن المحفظة قبل تنفيذ عكس العملية.',
                };
              }

              const nextBook = fromCents(nextBookCents);
              const nextReserved = fromCents(nextReservedCents);
              const nextAvailable = fromCents(nextAvailableCents);
              recoveredReversalEgp = fromCents(recoverableCents);
              unrecoveredShortfallEgp = fromCents(shortfallCents);

              if (recoverableCents > 0) {
                const revIdemKey = `paymob_rev_${baseRecord.id}`;
                const revNoteEn =
                  shortfallCents > 0
                    ? `Paymob ${input.nextStatus} partial-recovery debit (${recoveredReversalEgp}/${baseRecord.amountEgp} EGP; shortfall ${unrecoveredShortfallEgp} EGP · tx #${paymobTxId})`
                    : `Paymob ${input.nextStatus} full wallet reversal (-${recoveredReversalEgp} EGP · tx #${paymobTxId})`;
                const revNoteAr = `عكس شحن Paymob (${input.nextStatus} · -${recoveredReversalEgp} ج.م · #${paymobTxId})`;

                createdReversal = {
                  id: reversalLedgerId,
                  userId: resolvedUserId,
                  paymentId: baseRecord.id,
                  paymobTransactionId: paymobTxId,
                  idempotencyKey: revIdemKey,
                  amountEgp: -recoveredReversalEgp,
                  currency: 'EGP',
                  noteAr: revNoteAr,
                  noteEn: revNoteEn,
                  createdAt: input.nowIso,
                };

                tx.set(walletRef, {
                  ownerId: resolvedUserId,
                  currency: 'EGP',
                  bookBalance: nextBook,
                  reservedBalance: nextReserved,
                  availableBalance: nextAvailable,
                  updatedAt: this.toTimestamp(input.nowIso),
                });

                tx.set(reversalLedgerRef, {
                  id: reversalLedgerId,
                  ownerId: resolvedUserId,
                  entryType: 'TECHNICAL_REFUND',
                  amount: -recoveredReversalEgp,
                  idempotencyKey: revIdemKey.slice(0, 128),
                  note: revNoteEn.slice(0, 240),
                  createdAt: this.toTimestamp(input.nowIso),
                });

                finalWalletSnapshot = {
                  bookBalance: nextBook,
                  reservedBalance: nextReserved,
                  availableBalance: nextAvailable,
                };
              }

              if (shortfallCents > 0) {
                const shortfallRef = this.db.doc(`reversal_shortfalls/${baseRecord.id}`);
                tx.set(shortfallRef, {
                  id: baseRecord.id,
                  paymentId: baseRecord.id,
                  userId: resolvedUserId,
                  reversalType: input.nextStatus,
                  originalAmountEgp: baseRecord.amountEgp,
                  reversedAmountEgp: baseRecord.amountEgp,
                  requestedAmountEgp: baseRecord.amountEgp,
                  recoveredAmountEgp: recoveredReversalEgp,
                  outstandingAmountEgp: unrecoveredShortfallEgp,
                  shortfallAmountEgp: unrecoveredShortfallEgp,
                  status: 'OPEN_SHORTFALL',
                  paymobTransactionId: paymobTxId,
                  recoveryLedgerEntryIds: [],
                  recoveryIds: [],
                  closedAt: null,
                  closedBy: null,
                  createdAt: this.toTimestamp(input.nowIso),
                  updatedAt: this.toTimestamp(input.nowIso),
                });
              }

              const reversalAuditId = `aud_payrev_${baseRecord.id.slice(0, 48)}_${paymobTxId.slice(0, 28)}`;
              const auditRef = this.db.doc(`audit_logs/${reversalAuditId}`);
              tx.set(auditRef, {
                id: reversalAuditId,
                actorId: 'paymob_webhook_system',
                action:
                  shortfallCents > 0
                    ? 'PAYMOB_REVERSAL_WITH_SHORTFALL'
                    : 'PAYMOB_POST_SETTLEMENT_REVERSAL',
                targetType: 'PAYMENT_TRANSACTION',
                targetId: baseRecord.id,
                summary: `Post-settlement ${input.nextStatus} for payment ${baseRecord.id} (tx #${paymobTxId}, user ${resolvedUserId}): reversed ${recoveredReversalEgp} EGP of ${baseRecord.amountEgp} EGP (shortfall: ${unrecoveredShortfallEgp} EGP).`,
                createdAt: this.toTimestamp(input.nowIso),
              });

              reversed = true;
            }
          }

          const updatedRecord: PaymentTransactionRecord = {
            ...baseRecord,
            status: input.nextStatus,
            paymobTransactionId: paymobTxId,
            paymobOrderId: baseRecord.paymobOrderId,
            integrationIdUsed: input.integrationIdUsed ?? baseRecord.integrationIdUsed,
            idempotencyKey: input.idempotencyKey,
            credited: baseRecord.credited || newlyCredited,
            ledgerEntryId: baseRecord.ledgerEntryId ?? createdCredit?.id,
            failureReason:
              input.nextStatus === 'FAILED' ||
              input.nextStatus === 'CANCELLED' ||
              input.nextStatus === 'EXPIRED'
                ? clampString(input.failureReason, 200) ??
                  `Payment ${input.nextStatus.toLowerCase()}`
                : baseRecord.failureReason,
            sourceType: input.sourceType ?? baseRecord.sourceType,
            sourceSubType: input.sourceSubType ?? baseRecord.sourceSubType,
            sourcePanLast4: input.sourcePanLast4 ?? baseRecord.sourcePanLast4,
            updatedAt: input.nowIso,
          };

          const nowTs = this.toTimestamp(input.nowIso);

          // Write PaymentTransaction (strictly filtered to blueprint/rules keys)
          tx.set(paymentRef, toFirestorePaymentTransactionDoc(updatedRecord, this.toTimestamp), {
            merge: false,
          });

          // Atomically bind/update global Paymob transaction lock inside the SAME transaction
          tx.set(
            paymobTxLockRef,
            {
              id: paymobTxId,
              paymobTransactionId: paymobTxId,
              paymentId: updatedRecord.id,
              userId: resolvedUserId,
              paymobOrderId: updatedRecord.paymobOrderId,
              amountCents: updatedRecord.amountCents,
              currency: 'EGP',
              status: updatedRecord.status,
              credited: updatedRecord.credited,
              settledAt: newlyCredited
                ? nowTs
                : existingLockData && existingLockData.settledAt !== undefined
                ? existingLockData.settledAt
                : updatedRecord.credited
                ? nowTs
                : null,
              createdAt:
                existingLockData && existingLockData.createdAt !== undefined
                  ? existingLockData.createdAt
                  : nowTs,
              updatedAt: nowTs,
            },
            { merge: false }
          );

          return {
            ok: true,
            transaction: updatedRecord,
            duplicate: false,
            credited: newlyCredited,
            reversed,
            recoveredReversalEgp,
            unrecoveredShortfallEgp,
            ledgerEntry: createdCredit,
            reversalLedgerEntry: createdReversal,
            walletSnapshot: finalWalletSnapshot,
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );
    return retryRes.value;
  }

  private readCreditFromSnapshot(
    snap: FirestoreDocSnapshotLike,
    userId: string,
    paymentId: string,
    paymobTransactionId: string
  ): ServerWalletCreditEntry {
    const data = snap.data() ?? {};
    const amountEgp = round2(Number(data.amount ?? 0));
    const note = typeof data.note === 'string' ? data.note : `Paymob wallet top-up (#${paymobTransactionId})`;
    return {
      id: snap.id,
      userId,
      paymentId,
      paymobTransactionId,
      idempotencyKey:
        typeof data.idempotencyKey === 'string'
          ? data.idempotencyKey
          : `paymob_tx_${paymobTransactionId}`,
      amountEgp,
      currency: 'EGP',
      noteAr: note,
      noteEn: note,
      createdAt: toIsoString(data.createdAt, new Date().toISOString()),
    };
  }
}

export interface FirestoreRuntimeTarget {
  projectId: string;
  firestoreDatabaseId: string;
}

/**
 * Reads the target Firebase projectId and named Firestore databaseId from environment
 * variables (preferred on Cloud Run) with fallback to `firebase-applet-config.json`.
 */
export function resolveFirestoreRuntimeTarget(
  env: Record<string, string | undefined> = process.env,
  configPath: string = path.resolve(process.cwd(), 'firebase-applet-config.json')
): FirestoreRuntimeTarget | null {
  let fileProjectId = '';
  let fileDatabaseId = '';

  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      if (typeof parsed.projectId === 'string') fileProjectId = parsed.projectId.trim();
      if (typeof parsed.firestoreDatabaseId === 'string') {
        fileDatabaseId = parsed.firestoreDatabaseId.trim();
      }
    } catch {
      // Ignore malformed config file; fall back to env vars
    }
  }

  const projectId = (env.FIRESTORE_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT || fileProjectId).trim();
  const firestoreDatabaseId = (env.FIRESTORE_DATABASE_ID || fileDatabaseId || '(default)').trim();

  if (
    !projectId ||
    projectId === 'remixed-project-id' ||
    firestoreDatabaseId === 'remixed-firestore-database-id'
  ) {
    return null;
  }

  return { projectId, firestoreDatabaseId };
}

export type WebhookPersistenceMode = 'FIRESTORE' | 'LOCAL_MEMORY_TEST';

export interface WebhookPersistencePolicy {
  strictDurableRequired: boolean;
  persistenceEnabled: boolean;
  allowInMemoryFallback: boolean;
  mode: WebhookPersistenceMode;
  durable: boolean;
  expectedDatabaseId?: string;
}

export type WebhookPersistenceStartupErrorCode =
  | 'PERSISTENCE_REQUIRED'
  | 'MISSING_FIRESTORE_CONFIG'
  | 'DATABASE_MISMATCH'
  | 'INVALID_CREDENTIALS'
  | 'FIRESTORE_PERMISSION_DENIED'
  | 'FIRESTORE_UNAVAILABLE'
  | 'TRANSACTION_TIMEOUT'
  | 'ADMIN_SDK_MISSING';

export class WebhookPersistenceStartupError extends Error {
  readonly code: WebhookPersistenceStartupErrorCode;
  readonly httpStatus: number;

  constructor(code: WebhookPersistenceStartupErrorCode, message: string, httpStatus = 503) {
    super(message);
    this.name = 'WebhookPersistenceStartupError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface ClassifiedFirestoreError {
  code:
    | 'FIRESTORE_PERMISSION_DENIED'
    | 'INVALID_CREDENTIALS'
    | 'DATABASE_MISMATCH'
    | 'FIRESTORE_UNAVAILABLE'
    | 'TRANSACTION_TIMEOUT';
  httpStatus: number;
  retryable: boolean;
  messageEn: string;
}

/**
 * Classifies low-level Firestore / gRPC / ADC exceptions into deterministic
 * operational error codes so webhook handlers and `/readyz` fail closed with
 * accurate HTTP status codes (never silently returning 200 or falling back to memory).
 */
export function classifyFirestoreError(err: unknown): ClassifiedFirestoreError {
  const errObj = (err && typeof err === 'object' ? err : {}) as {
    code?: number | string;
    message?: string;
    details?: string;
  };
  const rawCode = errObj.code;
  const rawMsg = `${errObj.message ?? ''} ${errObj.details ?? ''} ${String(err ?? '')}`.toLowerCase();

  if (
    rawCode === 7 ||
    rawCode === 'permission-denied' ||
    rawCode === 'PERMISSION_DENIED' ||
    rawMsg.includes('permission_denied') ||
    rawMsg.includes('missing or insufficient permissions')
  ) {
    return {
      code: 'FIRESTORE_PERMISSION_DENIED',
      httpStatus: 503,
      retryable: false,
      messageEn:
        'Firestore access denied (IAM permission missing for the configured service account).',
    };
  }

  if (
    rawCode === 16 ||
    rawCode === 'unauthenticated' ||
    rawCode === 'UNAUTHENTICATED' ||
    rawMsg.includes('could not load the default credentials') ||
    rawMsg.includes('invalid_grant') ||
    rawMsg.includes('unable to detect a project id') ||
    rawMsg.includes('unauthenticated') ||
    rawMsg.includes('invalid credentials')
  ) {
    return {
      code: 'INVALID_CREDENTIALS',
      httpStatus: 503,
      retryable: false,
      messageEn: 'Invalid or missing Google Application Default Credentials for Firestore.',
    };
  }

  if (
    rawCode === 5 ||
    rawCode === 'not-found' ||
    rawCode === 'NOT_FOUND' ||
    (rawMsg.includes('database') && (rawMsg.includes('does not exist') || rawMsg.includes('not found')))
  ) {
    return {
      code: 'DATABASE_MISMATCH',
      httpStatus: 503,
      retryable: false,
      messageEn: 'Configured Firestore database ID was not found in the target GCP project.',
    };
  }

  if (
    rawCode === 4 ||
    rawCode === 'deadline-exceeded' ||
    rawCode === 'DEADLINE_EXCEEDED' ||
    rawMsg.includes('deadline_exceeded') ||
    rawMsg.includes('timed out') ||
    rawMsg.includes('timeout')
  ) {
    return {
      code: 'TRANSACTION_TIMEOUT',
      httpStatus: 503,
      retryable: true,
      messageEn: 'Firestore transaction or readiness probe timed out.',
    };
  }

  return {
    code: 'FIRESTORE_UNAVAILABLE',
    httpStatus: 503,
    retryable: true,
    messageEn: 'Firestore persistence backend is temporarily unavailable.',
  };
}

/**
 * Resolves the mandatory persistence policy for webhook execution.
 *
 * Fail-closed rules:
 * - In staging, production, Cloud Run (`K_SERVICE`), or when `WEBHOOK_STRICT_PERSISTENCE=true`,
 *   durable Firestore persistence is MANDATORY and in-memory fallback is STRICTLY FORBIDDEN.
 * - Explicit local-only memory mode is allowed ONLY in non-strict dev/test environments when
 *   `ENABLE_FIRESTORE_PERSISTENCE !== 'true'` (or `ALLOW_IN_MEMORY_PERSISTENCE=true`).
 */
export function resolveWebhookPersistencePolicy(
  env: Record<string, string | undefined> = process.env
): WebhookPersistencePolicy {
  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
  const appEnv = (env.APP_ENV ?? '').trim().toLowerCase();
  const isCloudRun = Boolean((env.K_SERVICE ?? '').trim());
  const explicitStrict = (env.WEBHOOK_STRICT_PERSISTENCE ?? '').trim().toLowerCase() === 'true';
  const allowMemExplicit = (env.ALLOW_IN_MEMORY_PERSISTENCE ?? '').trim().toLowerCase() === 'true';

  const strictDurableRequired =
    explicitStrict ||
    isCloudRun ||
    appEnv === 'staging' ||
    appEnv === 'production' ||
    nodeEnv === 'production';

  const rawEnableFs = (env.ENABLE_FIRESTORE_PERSISTENCE ?? '').trim().toLowerCase();
  const expectedDatabaseId = (env.EXPECTED_FIRESTORE_DATABASE_ID ?? '').trim() || undefined;

  if (strictDurableRequired) {
    if (allowMemExplicit) {
      throw new WebhookPersistenceStartupError(
        'PERSISTENCE_REQUIRED',
        'ALLOW_IN_MEMORY_PERSISTENCE=true is forbidden when strict durable webhook persistence is required (staging/production/Cloud Run).'
      );
    }
    if (rawEnableFs === 'false') {
      throw new WebhookPersistenceStartupError(
        'PERSISTENCE_REQUIRED',
        'ENABLE_FIRESTORE_PERSISTENCE=false is forbidden in strict/staging/production webhook mode. Durable Firestore persistence is mandatory.'
      );
    }
    return {
      strictDurableRequired: true,
      persistenceEnabled: true,
      allowInMemoryFallback: false,
      mode: 'FIRESTORE',
      durable: true,
      expectedDatabaseId,
    };
  }

  const persistenceEnabled = rawEnableFs === 'true';
  if (persistenceEnabled) {
    return {
      strictDurableRequired: false,
      persistenceEnabled: true,
      allowInMemoryFallback: false,
      mode: 'FIRESTORE',
      durable: true,
      expectedDatabaseId,
    };
  }

  return {
    strictDurableRequired: false,
    persistenceEnabled: false,
    allowInMemoryFallback: true,
    mode: 'LOCAL_MEMORY_TEST',
    durable: false,
    expectedDatabaseId,
  };
}

/**
 * Lazily initializes `FirestorePaymobPersistenceAdapter` using `firebase-admin`
 * and Application Default Credentials (NO static JSON service-account keys).
 *
 * Remains inactive (`returns null`) ONLY in non-strict dev/test environments when
 * `ENABLE_FIRESTORE_PERSISTENCE !== 'true'`.
 */
export async function createLazyFirestoreAdapterFromEnv(
  env: Record<string, string | undefined> = process.env,
  configPath?: string
): Promise<{
  adapter: FirestorePaymobPersistenceAdapter;
  target: FirestoreRuntimeTarget;
} | null> {
  const enabled = (env.ENABLE_FIRESTORE_PERSISTENCE ?? 'false').trim().toLowerCase() === 'true';
  if (!enabled) return null;

  const target = resolveFirestoreRuntimeTarget(env, configPath);
  if (!target) {
    throw new WebhookPersistenceStartupError(
      'MISSING_FIRESTORE_CONFIG',
      'ENABLE_FIRESTORE_PERSISTENCE=true requires FIRESTORE_PROJECT_ID (or firebase-applet-config.json) with a valid projectId.'
    );
  }

  const expectedDb = (env.EXPECTED_FIRESTORE_DATABASE_ID ?? '').trim();
  if (expectedDb && target.firestoreDatabaseId !== expectedDb) {
    throw new WebhookPersistenceStartupError(
      'DATABASE_MISMATCH',
      `Configured Firestore databaseId "${target.firestoreDatabaseId}" does not match EXPECTED_FIRESTORE_DATABASE_ID "${expectedDb}".`
    );
  }

  // Dynamic import so preview builds do not require `firebase-admin` until enabled
  const adminAppModName = 'firebase-admin/app';
  const adminFsModName = 'firebase-admin/firestore';

  let appMod: {
    getApps: () => unknown[];
    getApp: () => unknown;
    initializeApp: (opts?: Record<string, unknown>) => unknown;
  };
  let fsMod: {
    getFirestore: (app: unknown, databaseId?: string) => unknown;
    Timestamp: { fromDate: (d: Date) => unknown };
  };

  try {
    appMod = (await import(adminAppModName)) as typeof appMod;
    fsMod = (await import(adminFsModName)) as typeof fsMod;
  } catch (err) {
    throw new WebhookPersistenceStartupError(
      'ADMIN_SDK_MISSING',
      `ENABLE_FIRESTORE_PERSISTENCE=true requires the "firebase-admin" package in the container: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  let db: FirestoreClientLike;
  try {
    const app = appMod.getApps().length
      ? appMod.getApp()
      : appMod.initializeApp({ projectId: target.projectId });

    db = (
      target.firestoreDatabaseId && target.firestoreDatabaseId !== '(default)'
        ? fsMod.getFirestore(app, target.firestoreDatabaseId)
        : fsMod.getFirestore(app)
    ) as FirestoreClientLike;
  } catch (err) {
    const classified = classifyFirestoreError(err);
    throw new WebhookPersistenceStartupError(classified.code, classified.messageEn);
  }

  const adapter = new FirestorePaymobPersistenceAdapter({
    db,
    toTimestamp: (iso) => fsMod.Timestamp.fromDate(new Date(iso)),
    projectId: target.projectId,
    databaseId: target.firestoreDatabaseId,
  });

  return { adapter, target };
}

/**
 * Authoritative webhook persistence bootstrapper used by `WEBHOOK_ONLY_MODE`.
 * Enforces strict fail-closed initialization in staging/production/Cloud Run, verifies
 * database ID alignment, and runs a live startup readiness probe unless explicitly skipped.
 */
export async function initializeWebhookPersistenceFromEnv(
  env: Record<string, string | undefined> = process.env,
  options?: {
    configPath?: string;
    adapterFactory?: (
      env: Record<string, string | undefined>
    ) => Promise<{
      adapter: FirestorePaymobPersistenceAdapter;
      target: FirestoreRuntimeTarget;
    } | null>;
    runReadinessProbe?: boolean;
  }
): Promise<{
  policy: WebhookPersistencePolicy;
  adapter?: FirestorePaymobPersistenceAdapter;
  target?: FirestoreRuntimeTarget;
}> {
  const policy = resolveWebhookPersistencePolicy(env);
  if (!policy.persistenceEnabled) {
    return { policy };
  }

  const normalizedEnv: Record<string, string | undefined> = {
    ...env,
    ENABLE_FIRESTORE_PERSISTENCE: 'true',
  };

  const binding = options?.adapterFactory
    ? await options.adapterFactory(normalizedEnv)
    : await createLazyFirestoreAdapterFromEnv(normalizedEnv, options?.configPath);

  if (!binding) {
    throw new WebhookPersistenceStartupError(
      'PERSISTENCE_REQUIRED',
      'Durable Firestore persistence adapter failed to initialize.'
    );
  }

  if (
    policy.expectedDatabaseId &&
    binding.target.firestoreDatabaseId !== policy.expectedDatabaseId
  ) {
    throw new WebhookPersistenceStartupError(
      'DATABASE_MISMATCH',
      `Firestore database mismatch: got "${binding.target.firestoreDatabaseId}", expected "${policy.expectedDatabaseId}".`
    );
  }

  const skipStartupProbe =
    (env.SKIP_STARTUP_FIRESTORE_PROBE ?? 'false').trim().toLowerCase() === 'true';
  const shouldProbe = options?.runReadinessProbe ?? (policy.strictDurableRequired && !skipStartupProbe);

  if (shouldProbe) {
    const readiness = await binding.adapter.checkReadiness();
    if (!readiness.ok) {
      throw new WebhookPersistenceStartupError(
        (readiness.code as WebhookPersistenceStartupErrorCode) ?? 'FIRESTORE_UNAVAILABLE',
        readiness.messageEn ?? 'Firestore startup readiness probe failed.'
      );
    }
  }

  return {
    policy,
    adapter: binding.adapter,
    target: binding.target,
  };
}
