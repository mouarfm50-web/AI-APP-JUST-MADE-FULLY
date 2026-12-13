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
import type {
  PaymobMode,
  PaymobPaymentStatus,
  PaymobPersistenceAdapter,
  PaymentTransactionRecord,
  ServerWalletCreditEntry,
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
  entryType: 'TOP_UP' | 'MATCH_FEE' | 'PROMOTION_COVERAGE' | 'TECHNICAL_REFUND' | 'ADMIN_ADJUSTMENT';
  amount: number;
  idempotencyKey?: string;
  note: string;
  createdAt: string;
}

export interface AtomicWebhookSettlementInput {
  paymentId: string;
  specialReference: string;
  fallbackUserId?: string;
  mode: PaymobMode;
  amountEgp: number;
  amountCents: number;
  nextStatus: PaymobPaymentStatus;
  paymobTransactionId: string;
  paymobOrderId?: string;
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
      ledgerEntry?: ServerWalletCreditEntry;
      walletSnapshot?: {
        bookBalance: number;
        reservedBalance: number;
        availableBalance: number;
      };
    }
  | {
      ok: false;
      code: 'AMOUNT_MISMATCH' | 'MISSING_PAYMENT_REFERENCE' | 'INVALID_STATE';
      httpStatus: number;
      messageEn: string;
      messageAr: string;
    };

export type FirestoreTimestampFactory = (isoString: string) => unknown;

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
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
 * Serializes a PaymentTransactionRecord into the EXACT field allowlist defined by
 * `firebase-blueprint.json` (`PaymentTransaction`) and `firestore.rules`
 * (`isValidPaymentTransaction`). Non-schema runtime fields such as `checkoutUrl`
 * or `sourcePanLast4` are intentionally omitted.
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
    idempotencyKey:
      typeof data.idempotencyKey === 'string' && data.idempotencyKey
        ? data.idempotencyKey
        : `paymob_init_${docId}`,
    ledgerEntryId: typeof data.ledgerEntryId === 'string' ? data.ledgerEntryId : undefined,
    credited: Boolean(data.credited),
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

  constructor(options: {
    db: FirestoreClientLike;
    toTimestamp?: FirestoreTimestampFactory;
  }) {
    this.db = options.db;
    this.toTimestamp = options.toTimestamp ?? ((iso) => new Date(iso));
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
          entryTypeRaw === 'ADMIN_ADJUSTMENT'
            ? entryTypeRaw
            : 'TOP_UP';
        return {
          id: typeof raw.id === 'string' && raw.id ? raw.id : d.id,
          ownerId: typeof raw.ownerId === 'string' && raw.ownerId ? raw.ownerId : params.userId,
          entryType,
          amount: round2(Number(raw.amount ?? 0)),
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
        code: 'MISSING_PAYMENT_REFERENCE',
        httpStatus: 400,
        messageEn: 'Invalid paymentId for transactional settlement.',
        messageAr: 'معرف الدفع غير صالح للتسوية.',
      };
    }

    const paymentRef = this.db.doc(`payment_transactions/${input.paymentId}`);
    const ledgerEntryId = `led_paymob_${input.paymobTransactionId}`;
    if (!VALID_ID_REGEX.test(ledgerEntryId)) {
      return {
        ok: false,
        code: 'INVALID_STATE',
        httpStatus: 400,
        messageEn: 'Invalid Paymob transaction identifier.',
        messageAr: 'معرف معاملة Paymob غير صالح.',
      };
    }

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx): Promise<AtomicWebhookSettlementResult> => {
          // Phase 1: Read payment transaction first to determine authoritative owner userId
          const paymentSnap = await tx.get(paymentRef);
      let existing: PaymentTransactionRecord | undefined;

      if (paymentSnap.exists) {
        const raw = paymentSnap.data();
        if (raw) {
          existing = fromFirestorePaymentTransactionDoc(paymentSnap.id, raw, input.nowIso);
        }
      }

      if (existing && existing.amountCents !== input.amountCents) {
        return {
          ok: false,
          code: 'AMOUNT_MISMATCH',
          httpStatus: 400,
          messageEn: `Webhook amount (${input.amountCents} piastres) does not match stored payment amount (${existing.amountCents} piastres).`,
          messageAr: 'قيمة المبلغ في إشعار الدفع لا تطابق المبلغ المحفوظ في قاعدة البيانات.',
        };
      }

      const resolvedUserId = existing?.userId || input.fallbackUserId || '';
      if (!resolvedUserId || !VALID_ID_REGEX.test(resolvedUserId)) {
        return {
          ok: false,
          code: 'MISSING_PAYMENT_REFERENCE',
          httpStatus: 400,
          messageEn: 'Cannot resolve target wallet owner from stored payment record or webhook.',
          messageAr: 'تعذر تحديد صاحب المحفظة من سجل الدفع أو إشعار Paymob.',
        };
      }

      // Phase 2: Complete all remaining reads BEFORE any write (Firestore transaction rule)
      const walletRef = this.db.doc(`wallets/${resolvedUserId}`);
      const ledgerRef = this.db.doc(`wallets/${resolvedUserId}/ledgers/${ledgerEntryId}`);
      const [walletSnap, ledgerSnap] = await Promise.all([tx.get(walletRef), tx.get(ledgerRef)]);

      const baseRecord: PaymentTransactionRecord = existing ?? {
        id: input.paymentId,
        userId: resolvedUserId,
        provider: 'PAYMOB',
        mode: input.mode,
        amountEgp: round2(input.amountEgp),
        amountCents: Math.round(input.amountCents),
        currency: 'EGP',
        status: 'PENDING',
        specialReference: input.specialReference || input.paymentId,
        paymobOrderId: input.paymobOrderId,
        integrationIdUsed: input.integrationIdUsed,
        idempotencyKey: input.idempotencyKey,
        credited: false,
        createdAt: input.nowIso,
        updatedAt: input.nowIso,
      };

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
      const prevBook = round2(prevBookRaw);
      const prevReserved = round2(prevReservedRaw);
      const prevAvailable = round2(prevAvailableRaw);

      // Idempotency guard 1: Already credited & PAID replay -> ZERO writes
      if (
        input.nextStatus === 'PAID' &&
        (baseRecord.credited || ledgerSnap.exists || Boolean(baseRecord.ledgerEntryId))
      ) {
        const existingCredit: ServerWalletCreditEntry | undefined = ledgerSnap.exists
          ? this.readCreditFromSnapshot(ledgerSnap, resolvedUserId, baseRecord.id, input.paymobTransactionId)
          : undefined;
        return {
          ok: true,
          transaction: baseRecord,
          duplicate: true,
          credited: false,
          ledgerEntry: existingCredit,
          walletSnapshot: {
            bookBalance: prevBook,
            reservedBalance: prevReserved,
            availableBalance: prevAvailable,
          },
        };
      }

      // Guard 2: Stale/out-of-order downgrade of an already PAID record -> ZERO writes
      if (
        baseRecord.status === 'PAID' &&
        (input.nextStatus === 'PENDING' || input.nextStatus === 'FAILED')
      ) {
        return {
          ok: true,
          transaction: baseRecord,
          duplicate: true,
          credited: false,
          walletSnapshot: {
            bookBalance: prevBook,
            reservedBalance: prevReserved,
            availableBalance: prevAvailable,
          },
        };
      }

      // Guard 3: Terminal non-PAID state replay (e.g. duplicate FAILED/VOIDED/REFUNDED webhook) -> ZERO writes
      if (
        existing &&
        (baseRecord.status === 'FAILED' ||
          baseRecord.status === 'VOIDED' ||
          baseRecord.status === 'REFUNDED') &&
        baseRecord.status === input.nextStatus &&
        baseRecord.paymobTransactionId === input.paymobTransactionId
      ) {
        return {
          ok: true,
          transaction: baseRecord,
          duplicate: true,
          credited: false,
          walletSnapshot: {
            bookBalance: prevBook,
            reservedBalance: prevReserved,
            availableBalance: prevAvailable,
          },
        };
      }

      // Guard 4: Terminal FAILED/VOIDED/REFUNDED cannot transition to PAID on same payment record
      if (
        existing &&
        (baseRecord.status === 'FAILED' ||
          baseRecord.status === 'VOIDED' ||
          baseRecord.status === 'REFUNDED') &&
        input.nextStatus === 'PAID'
      ) {
        return {
          ok: false,
          code: 'INVALID_STATE',
          httpStatus: 409,
          messageEn: `Cannot transition terminal payment status ${baseRecord.status} to PAID.`,
          messageAr: 'لا يمكن تحويل معاملة منتهية إلى حالة مدفوعة.',
        };
      }

      // Phase 3: Atomic writes
      let createdCredit: ServerWalletCreditEntry | undefined;
      let newlyCredited = false;
      let finalWalletSnapshot = {
        bookBalance: prevBook,
        reservedBalance: prevReserved,
        availableBalance: prevAvailable,
      };

      if (input.nextStatus === 'PAID' && !baseRecord.credited && !ledgerSnap.exists) {
        const nextBook = round2(prevBook + baseRecord.amountEgp);
        const nextReserved = round2(prevReserved);
        const nextAvailable = round2(nextBook - nextReserved);

        if (
          !Number.isFinite(baseRecord.amountEgp) ||
          baseRecord.amountEgp <= 0 ||
          !Number.isFinite(nextBook) ||
          !Number.isFinite(nextReserved) ||
          !Number.isFinite(nextAvailable) ||
          nextBook < 0 ||
          nextReserved < 0 ||
          nextAvailable < 0 ||
          Math.abs(nextBook - round2(nextReserved + nextAvailable)) > 0.001
        ) {
          return {
            ok: false,
            code: 'INVALID_STATE',
            httpStatus: 500,
            messageEn: 'Wallet balance invariant check failed before committing credit.',
            messageAr: 'تعذر التحقق من توازن المحفظة قبل إضافة الرصيد.',
          };
        }

        const noteAr = `شحن المحفظة عبر Paymob (${
          baseRecord.mode === 'SANDBOX' ? 'وضع التجربة' : 'مباشر'
        } · #${input.paymobTransactionId})`;
        const noteEn = `Paymob wallet top-up (${baseRecord.mode} · tx #${input.paymobTransactionId})`;

        createdCredit = {
          id: ledgerEntryId,
          userId: resolvedUserId,
          paymentId: baseRecord.id,
          paymobTransactionId: input.paymobTransactionId,
          idempotencyKey: input.idempotencyKey,
          amountEgp: baseRecord.amountEgp,
          currency: 'EGP',
          noteAr,
          noteEn,
          createdAt: input.nowIso,
        };

        // Write updated WalletAccount (matches `isValidWalletAccount` in firestore.rules)
        tx.set(walletRef, {
          ownerId: resolvedUserId,
          currency: 'EGP',
          bookBalance: nextBook,
          reservedBalance: nextReserved,
          availableBalance: nextAvailable,
          updatedAt: this.toTimestamp(input.nowIso),
        });

        // Write append-only WalletLedgerEntry (matches `isValidWalletLedgerEntry` in firestore.rules)
        tx.set(ledgerRef, {
          id: ledgerEntryId,
          ownerId: resolvedUserId,
          entryType: 'TOP_UP',
          amount: baseRecord.amountEgp,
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

      // Post-settlement reversal (PAID -> REFUNDED/VOIDED): preserve wallet solvency invariants
      // and write an immutable reconciliation audit log entry atomically inside the same tx.
      if (
        baseRecord.credited &&
        (input.nextStatus === 'REFUNDED' || input.nextStatus === 'VOIDED')
      ) {
        const reversalAuditId = `aud_payrev_${baseRecord.id.slice(0, 48)}_${input.paymobTransactionId.slice(0, 32)}`;
        const auditRef = this.db.doc(`audit_logs/${reversalAuditId}`);
        tx.set(auditRef, {
          id: reversalAuditId,
          actorId: 'paymob_webhook_system',
          action: 'PAYMOB_POST_SETTLEMENT_REVERSAL',
          targetType: 'PAYMENT_TRANSACTION',
          targetId: baseRecord.id,
          summary: `Post-settlement ${input.nextStatus} received for credited payment ${baseRecord.id} (tx #${input.paymobTransactionId}, ${baseRecord.amountEgp} EGP, user ${resolvedUserId}). Manual finance reconciliation required; wallet solvency preserved.`,
          createdAt: this.toTimestamp(input.nowIso),
        });
      }

      const updatedRecord: PaymentTransactionRecord = {
        ...baseRecord,
        status: input.nextStatus,
        paymobTransactionId: input.paymobTransactionId,
        paymobOrderId: baseRecord.paymobOrderId ?? input.paymobOrderId,
        integrationIdUsed: input.integrationIdUsed ?? baseRecord.integrationIdUsed,
        idempotencyKey: input.idempotencyKey,
        credited: baseRecord.credited || newlyCredited,
        ledgerEntryId: baseRecord.ledgerEntryId ?? createdCredit?.id,
        failureReason:
          input.nextStatus === 'FAILED'
            ? clampString(input.failureReason, 200) ?? 'Transaction declined by payment gateway'
            : baseRecord.failureReason,
        sourceType: input.sourceType ?? baseRecord.sourceType,
        sourceSubType: input.sourceSubType ?? baseRecord.sourceSubType,
        sourcePanLast4: input.sourcePanLast4 ?? baseRecord.sourcePanLast4,
        updatedAt: input.nowIso,
      };

      // Write PaymentTransaction (strictly filtered to blueprint/rules keys)
      tx.set(paymentRef, toFirestorePaymentTransactionDoc(updatedRecord, this.toTimestamp), {
        merge: false,
      });

      return {
        ok: true,
        transaction: updatedRecord,
        duplicate: false,
        credited: newlyCredited,
        ledgerEntry: createdCredit,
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

/**
 * Lazily initializes `FirestorePaymobPersistenceAdapter` using `firebase-admin`
 * and Application Default Credentials (NO static JSON service-account keys).
 *
 * Remains completely inactive (`returns null`) unless `ENABLE_FIRESTORE_PERSISTENCE === 'true'`,
 * ensuring AI Studio preview containers never attempt unauthorized Admin SDK calls.
 */
export async function createLazyFirestoreAdapterFromEnv(
  env: Record<string, string | undefined> = process.env
): Promise<{
  adapter: FirestorePaymobPersistenceAdapter;
  target: FirestoreRuntimeTarget;
} | null> {
  const enabled = (env.ENABLE_FIRESTORE_PERSISTENCE ?? 'false').trim().toLowerCase() === 'true';
  if (!enabled) return null;

  const target = resolveFirestoreRuntimeTarget(env);
  if (!target) {
    throw new Error(
      'ENABLE_FIRESTORE_PERSISTENCE=true requires FIRESTORE_PROJECT_ID (or firebase-applet-config.json) with a valid projectId.'
    );
  }

  // Dynamic import so preview builds do not require `firebase-admin` until deployed to Cloud Run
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
    throw new Error(
      `ENABLE_FIRESTORE_PERSISTENCE=true requires the "firebase-admin" package in the Cloud Run container: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const app = appMod.getApps().length
    ? appMod.getApp()
    : appMod.initializeApp({ projectId: target.projectId });

  const db = (
    target.firestoreDatabaseId && target.firestoreDatabaseId !== '(default)'
      ? fsMod.getFirestore(app, target.firestoreDatabaseId)
      : fsMod.getFirestore(app)
  ) as FirestoreClientLike;

  const adapter = new FirestorePaymobPersistenceAdapter({
    db,
    toTimestamp: (iso) => fsMod.Timestamp.fromDate(new Date(iso)),
  });

  return { adapter, target };
}
