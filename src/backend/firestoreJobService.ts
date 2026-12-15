/**
 * Authoritative Transactional Backend Service for Job Publishing, Match Fee Reservation,
 * Cancellation/Expiration Release, and First-Valid-Accept Matching Guards.
 *
 * Security & Atomicity Guarantees (Priority 3):
 * - Clients NEVER compute fees, NEVER create `OPEN` jobs directly, and NEVER mutate
 *   `wallets/{uid}` or `job_reservations/{jobId}` directly (enforced in `firestore.rules`).
 * - `publishJob` executes ALL checks and writes in a SINGLE Firestore `runTransaction()`:
 *   1. Validates authenticated active CUSTOMER caller (rejects PROVIDER / SUSPENDED).
 *   2. Enforces mandatory `idempotencyKey` with SHA-256 payload conflict detection (`409`).
 *   3. Resolves authoritative `customerGrossFee`, `providerGrossFee`, and `openWindowMinutes`
 *      from server-side `fee_configs/*`, `categories/{craftId}`, and `platform_settings/global`.
 *   4. Verifies `wallet.availableBalance >= customerGrossFee` in integer piastres (`400`).
 *   5. Atomically reserves Match Fee on `wallets/{uid}`, creates `jobs/{jobId}` (`OPEN`),
 *      creates `job_reservations/{jobId}` (`ACTIVE`), stores `job_publish_idempotency/{keyHash}`,
 *      and appends an immutable `audit_logs/aud_jobpub_{jobId}` record.
 * - `cancelJob` and `expireJob` atomically transition `OPEN -> EXPIRED`, mark
 *   `job_reservations/{jobId}` as `RELEASED`, and restore `reservedBalance -> availableBalance`
 *   without ever double-releasing on duplicate calls.
 * - `acceptJobForMatch` verifies `job.status === 'OPEN'` and `expiresAt > now` inside the
 *   transaction so cancelled or expired jobs can NEVER be matched.
 */

import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { encodeGeohash } from '../domain/geohash.ts';
import { runWithContentionRetry } from '../lib/shardedCounters.ts';
import type { JobActivityType } from '../domain/types.ts';
import {
  classifyFirestoreError,
  type FirestoreTimestampFactory,
} from './firestorePaymobAdapter.ts';
import type { ProfileReviewFirestoreClient } from './firestoreProfileReviewAdapter.ts';
import {
  FOUNDER_OWNERSHIP_DOC_PATH,
  resolveAuthoritativeAdminRoleFromSnapshots,
} from './firestoreFounderOwnership.ts';
import {
  extractValidWalletCents,
  fromPiastresStrict,
  releaseJobReservationStrictInTx,
  toPiastresStrict,
  type ReservationDiscrepancyCode,
} from './reservationRelease.ts';

function parseStrictExpiryMs(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (
    typeof raw === 'object' &&
    'toDate' in raw &&
    typeof (raw as { toDate?: unknown }).toDate === 'function'
  ) {
    try {
      const ms = (raw as { toDate: () => Date }).toDate().getTime();
      return Number.isFinite(ms) ? ms : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

const DEFAULT_CUSTOMER_FEE_EGP = 25;
const DEFAULT_PROVIDER_FEE_EGP = 35;
const DEFAULT_OPEN_WINDOW_MINUTES = 30;
const DEFAULT_COMM_WINDOW_HOURS = 24;

export interface JobActorIdentity {
  uid: string;
  email?: string;
  emailVerified: boolean;
}

export type JobServiceResult<T> =
  | { ok: true; httpStatus: number; data: T }
  | {
      ok: false;
      httpStatus: number;
      code: string;
      messageEn: string;
      messageAr: string;
    };

export interface PublishJobInput {
  actor: JobActorIdentity | null | undefined;
  craftId: string;
  activityType: JobActivityType;
  regionId: string;
  title: string;
  description: string;
  budgetText?: string;
  lat?: number;
  lng?: number;
  idempotencyKey: string;
  nowIso?: string;
}

export interface PublishedJobSummary {
  id: string;
  customerId: string;
  craftId: string;
  activityType: JobActivityType;
  regionId: string;
  title: string;
  description: string;
  budgetText?: string;
  lat?: number;
  lng?: number;
  geohash5?: string;
  geohash6?: string;
  status: 'OPEN' | 'MATCHED' | 'EXPIRED';
  customerGrossFee: number;
  providerGrossFee: number;
  openWindowMinutes: number;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface JobReservationRecord {
  id: string;
  jobId: string;
  customerId: string;
  status: 'ACTIVE' | 'CONSUMED' | 'RELEASED' | 'RECONCILIATION_REQUIRED';
  reservedAmountEgp: number;
  grossFeeEgp: number;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
}

export interface MatchChatMessageRecord {
  id: string;
  matchId: string;
  senderId: string;
  senderRole: 'CUSTOMER' | 'PROVIDER';
  body: string;
  createdAt: string;
}

function toCents(egp: number): number {
  return Math.round(egp * 100);
}

function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

function shortSha256(input: string, len = 28): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, len);
}

function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(10).toString('hex')}`;
}

function clampString(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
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
      return (val as { toDate: () => Date }).toDate().toISOString();
    } catch {
      return fallbackIso;
    }
  }
  return fallbackIso;
}

export class FirestoreJobService {
  private readonly db: ProfileReviewFirestoreClient;
  private readonly toTimestamp: FirestoreTimestampFactory;

  constructor(options: {
    db: ProfileReviewFirestoreClient;
    toTimestamp?: FirestoreTimestampFactory;
  }) {
    this.db = options.db;
    this.toTimestamp = options.toTimestamp ?? ((iso) => new Date(iso));
  }

  /**
   * Atomically validates customer eligibility, calculates authoritative server-side
   * Match Fees, reserves the customer's Match Fee on `wallets/{uid}`, publishes the
   * `OPEN` job, writes `job_reservations/{jobId}`, persists idempotency proof, and
   * writes an immutable audit log — ALL inside ONE Firestore transaction.
   */
  async publishJob(input: PublishJobInput): Promise<
    JobServiceResult<{
      duplicate: boolean;
      job: PublishedJobSummary;
      reservation: JobReservationRecord;
      walletSnapshot: {
        bookBalance: number;
        reservedBalance: number;
        availableBalance: number;
      };
    }>
  > {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);

    if (!input.actor || !input.actor.uid || !VALID_ID_REGEX.test(input.actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required to publish a job.',
        messageAr: 'يجب تسجيل الدخول لنشر طلب جديد.',
      };
    }

    if (!input.actor.emailVerified) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_NOT_VERIFIED',
        messageEn: 'A verified email address is required to publish a job.',
        messageAr: 'يتطلب نشر الطلب توثيق البريد الإلكتروني.',
      };
    }

    const customerId = input.actor.uid;
    const craftId = clampString(input.craftId, 128);
    const regionId = clampString(input.regionId, 128);
    const title = clampString(input.title, 140);
    const description = clampString(input.description, 1500);
    const budgetText = clampString(input.budgetText, 80) || undefined;
    const idempotencyKey = clampString(input.idempotencyKey, 128);

    if (!craftId || !VALID_ID_REGEX.test(craftId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_CRAFT_ID',
        messageEn: 'A valid craftId is required.',
        messageAr: 'معرف الحرفة غير صالح.',
      };
    }

    if (input.activityType !== 'SERVICES' && input.activityType !== 'PRODUCTS_AND_GOODS') {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_ACTIVITY_TYPE',
        messageEn: 'activityType must be SERVICES or PRODUCTS_AND_GOODS.',
        messageAr: 'نوع النشاط غير صالح.',
      };
    }

    if (!regionId || !VALID_ID_REGEX.test(regionId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_REGION_ID',
        messageEn: 'A valid regionId is required.',
        messageAr: 'معرف المنطقة غير صالح.',
      };
    }

    if (title.length < 3 || description.length < 5) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_JOB_CONTENT',
        messageEn: 'Job title (min 3 chars) and description (min 5 chars) are required.',
        messageAr: 'عنوان الطلب (3 أحرف على الأقل) والوصف (5 أحرف على الأقل) مطلوبان.',
      };
    }

    if (idempotencyKey.length < 3) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'MISSING_IDEMPOTENCY_KEY',
        messageEn: 'A non-empty idempotencyKey (min 3 characters) is mandatory for publishing jobs.',
        messageAr: 'مفتاح عدم التكرار مطلوب عند نشر الطلب.',
      };
    }

    let lat: number | undefined;
    let lng: number | undefined;
    let geohash5: string | undefined;
    let geohash6: string | undefined;

    if (input.lat !== undefined || input.lng !== undefined) {
      if (
        typeof input.lat !== 'number' ||
        typeof input.lng !== 'number' ||
        !Number.isFinite(input.lat) ||
        !Number.isFinite(input.lng) ||
        input.lat < -90 ||
        input.lat > 90 ||
        input.lng < -180 ||
        input.lng > 180
      ) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'INVALID_COORDINATES',
          messageEn: 'Both lat (-90..90) and lng (-180..180) must be valid finite numbers.',
          messageAr: 'إحداثيات الموقع غير صالحة.',
        };
      }
      lat = input.lat;
      lng = input.lng;
      geohash5 = encodeGeohash(lat, lng, 5);
      geohash6 = encodeGeohash(lat, lng, 6);
    }

    // Canonical payload digest so duplicate key with altered payload returns 409
    const payloadHash = shortSha256(
      JSON.stringify({
        customerId,
        craftId,
        activityType: input.activityType,
        regionId,
        title,
        description,
        budgetText: budgetText ?? null,
        lat: lat ?? null,
        lng: lng ?? null,
      }),
      32
    );

    const idemDocId = `jpub_${shortSha256(`${customerId}:${idempotencyKey}`, 28)}`;
    const idemRef = this.db.doc(`job_publish_idempotency/${idemDocId}`);
    const userRef = this.db.doc(`users/${customerId}`);
    const privateRef = this.db.doc(`users/${customerId}/private/info`);
    const walletRef = this.db.doc(`wallets/${customerId}`);
    const categoryRef = this.db.doc(`categories/${craftId}`);
    const settingsRef = this.db.doc('platform_settings/global');

    const actKey = input.activityType.toLowerCase();
    const custCatFeeRef = this.db.doc(`fee_configs/fee_customer_category_override_${craftId}_all`);
    const custActFeeRef = this.db.doc(`fee_configs/fee_customer_activity_default_all_${actKey}`);
    const custGenFeeRef = this.db.doc('fee_configs/fee_customer_general_default_all_all');
    const provCatFeeRef = this.db.doc(`fee_configs/fee_provider_category_override_${craftId}_all`);
    const provActFeeRef = this.db.doc(`fee_configs/fee_provider_activity_default_all_${actKey}`);
    const provGenFeeRef = this.db.doc('fee_configs/fee_provider_general_default_all_all');

    const newJobId = generateId('job');
    const newJobRef = this.db.doc(`jobs/${newJobId}`);
    const newReservationRef = this.db.doc(`job_reservations/${newJobId}`);
    const auditRef = this.db.doc(`audit_logs/aud_jobpub_${newJobId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          // Phase 1: ALL reads before ANY writes
          const [
            idemSnap,
            userSnap,
            privateSnap,
            walletSnap,
            categorySnap,
            settingsSnap,
            custCatFeeSnap,
            custActFeeSnap,
            custGenFeeSnap,
            provCatFeeSnap,
            provActFeeSnap,
            provGenFeeSnap,
          ] = await Promise.all([
            tx.get(idemRef),
            tx.get(userRef),
            tx.get(privateRef),
            tx.get(walletRef),
            tx.get(categoryRef),
            tx.get(settingsRef),
            tx.get(custCatFeeRef),
            tx.get(custActFeeRef),
            tx.get(custGenFeeRef),
            tx.get(provCatFeeRef),
            tx.get(provActFeeRef),
            tx.get(provGenFeeRef),
          ]);

          // Check caller existence, role, and account status BEFORE exposing replay data
          if (!userSnap.exists || !userSnap.data()) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'USER_NOT_FOUND',
              messageEn: 'Customer profile was not found.',
              messageAr: 'حساب العميل غير موجود.',
            };
          }

          const userData = userSnap.data()!;
          const privateData = privateSnap.exists ? privateSnap.data() ?? {} : {};
          const canPublishAsCustomer =
            userData.role === 'CUSTOMER' ||
            (userData.role === 'PROVIDER' && privateData.customerEnabled === true);
          if (!canPublishAsCustomer) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'ROLE_MISMATCH',
              messageEn: 'Only CUSTOMER accounts are permitted to publish jobs.',
              messageAr: 'نشر الطلبات متاح لحسابات العملاء فقط.',
            };
          }

          if (userData.accountStatus !== 'ACTIVE') {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'ACCOUNT_SUSPENDED',
              messageEn: 'Suspended accounts cannot publish new jobs.',
              messageAr: 'لا يمكن للحسابات الموقوفة نشر طلبات جديدة.',
            };
          }

          // Idempotency replay vs payload conflict check
          if (idemSnap.exists && idemSnap.data()) {
            const idemData = idemSnap.data()!;
            if (idemData.payloadHash !== payloadHash) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'IDEMPOTENCY_KEY_CONFLICT',
                messageEn: `Idempotency key "${idempotencyKey}" was already used with a different job payload.`,
                messageAr: 'مفتاح عدم التكرار مستخدم مسبقاً ببيانات طلب مختلفة.',
              };
            }

            const existingJobId = String(idemData.jobId ?? '');
            const [existingJobSnap, existingResvSnap] = await Promise.all([
              tx.get(this.db.doc(`jobs/${existingJobId}`)),
              tx.get(this.db.doc(`job_reservations/${existingJobId}`)),
            ]);
            const jd = existingJobSnap.data() ?? {};
            const rd = existingResvSnap.data() ?? {};
            const wd = walletSnap.exists ? walletSnap.data() ?? {} : {};
            const book = fromCents(toCents(Number(wd.bookBalance ?? 0)));
            const reserved = fromCents(toCents(Number(wd.reservedBalance ?? 0)));
            const available = fromCents(toCents(Number(wd.availableBalance ?? book - reserved)));

            return {
              ok: true as const,
              httpStatus: 200,
              data: {
                duplicate: true,
                job: this.deserializeJob(existingJobId, jd, nowIso),
                reservation: this.deserializeReservation(existingJobId, rd, nowIso),
                walletSnapshot: {
                  bookBalance: book,
                  reservedBalance: reserved,
                  availableBalance: available,
                },
              },
            };
          }

          // Resolve authoritative server-side fees & open window (NEVER trust client)
          const settings = settingsSnap.exists ? settingsSnap.data() ?? {} : {};
          const category = categorySnap.exists ? categorySnap.data() ?? {} : {};

          const pickFee = (
            catSnap: { exists: boolean; data(): Record<string, unknown> | undefined },
            actSnap: { exists: boolean; data(): Record<string, unknown> | undefined },
            genSnap: { exists: boolean; data(): Record<string, unknown> | undefined },
            settingsFallback: number
          ): number => {
            for (const s of [catSnap, actSnap, genSnap]) {
              if (s.exists && s.data() && Number.isFinite(Number(s.data()!.amountEgp))) {
                const v = Number(s.data()!.amountEgp);
                if (v >= 0 && v <= 10_000) return v;
              }
            }
            return settingsFallback;
          };

          const settingsCustFee = Number.isFinite(Number(settings.defaultCustomerFeeEgp))
            ? Number(settings.defaultCustomerFeeEgp)
            : DEFAULT_CUSTOMER_FEE_EGP;
          const settingsProvFee = Number.isFinite(Number(settings.defaultProviderFeeEgp))
            ? Number(settings.defaultProviderFeeEgp)
            : DEFAULT_PROVIDER_FEE_EGP;

          const customerFeeCents = toCents(
            pickFee(custCatFeeSnap, custActFeeSnap, custGenFeeSnap, settingsCustFee)
          );
          const providerFeeCents = toCents(
            pickFee(provCatFeeSnap, provActFeeSnap, provGenFeeSnap, settingsProvFee)
          );
          const customerGrossFee = fromCents(customerFeeCents);
          const providerGrossFee = fromCents(providerFeeCents);

          const openWindowMinutesRaw = Number(
            category.openWindowMinutes ?? settings.jobOpenWindowMinutes ?? DEFAULT_OPEN_WINDOW_MINUTES
          );
          const openWindowMinutes =
            Number.isFinite(openWindowMinutesRaw) && openWindowMinutesRaw >= 1 && openWindowMinutesRaw <= 1440
              ? Math.round(openWindowMinutesRaw)
              : DEFAULT_OPEN_WINDOW_MINUTES;

          // Validate wallet balances in integer piastres
          const prevWallet = walletSnap.exists ? walletSnap.data() ?? {} : {};
          const prevBookRaw = Number(prevWallet.bookBalance ?? 0);
          const prevReservedRaw = Number(prevWallet.reservedBalance ?? 0);
          const prevAvailableRaw = walletSnap.exists
            ? Number(prevWallet.availableBalance ?? prevBookRaw - prevReservedRaw)
            : 0;

          if (
            !Number.isFinite(prevBookRaw) ||
            !Number.isFinite(prevReservedRaw) ||
            !Number.isFinite(prevAvailableRaw)
          ) {
            return {
              ok: false as const,
              httpStatus: 500,
              code: 'WALLET_CORRUPTION',
              messageEn: 'Customer wallet contains invalid non-finite balance.',
              messageAr: 'رصيد محفظة العميل غير صالح.',
            };
          }

          const prevBookCents = toCents(prevBookRaw);
          const prevReservedCents = toCents(prevReservedRaw);
          const prevAvailableCents = toCents(prevAvailableRaw);

          if (
            prevBookCents < 0 ||
            prevReservedCents < 0 ||
            prevAvailableCents < 0 ||
            prevBookCents !== prevReservedCents + prevAvailableCents
          ) {
            return {
              ok: false as const,
              httpStatus: 500,
              code: 'WALLET_INVARIANT_BROKEN',
              messageEn: 'Customer wallet invariant violated before publishing.',
              messageAr: 'تم اكتشاف خلل في توازن محفظة العميل.',
            };
          }

          if (prevAvailableCents < customerFeeCents) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'INSUFFICIENT_BALANCE',
              messageEn: `Insufficient available balance (${fromCents(prevAvailableCents)} EGP) to reserve Match Fee (${customerGrossFee} EGP).`,
              messageAr: `الرصيد المتاح (${fromCents(prevAvailableCents)} ج.م) غير كافٍ لحجز رسوم المطابقة (${customerGrossFee} ج.م).`,
            };
          }

          const nextBookCents = prevBookCents;
          const nextReservedCents = prevReservedCents + customerFeeCents;
          const nextAvailableCents = prevAvailableCents - customerFeeCents;

          if (
            nextAvailableCents < 0 ||
            nextBookCents !== nextReservedCents + nextAvailableCents
          ) {
            return {
              ok: false as const,
              httpStatus: 500,
              code: 'WALLET_INVARIANT_BROKEN',
              messageEn: 'Wallet reservation invariant check failed.',
              messageAr: 'فشل التحقق من توازن حجز المحفظة.',
            };
          }

          const nextBook = fromCents(nextBookCents);
          const nextReserved = fromCents(nextReservedCents);
          const nextAvailable = fromCents(nextAvailableCents);
          const expiresAtIso = new Date(nowMs + openWindowMinutes * 60_000).toISOString();

          const jobDoc: Record<string, unknown> = {
            id: newJobId,
            customerId,
            craftId,
            activityType: input.activityType,
            regionId,
            title,
            description,
            status: 'OPEN',
            customerGrossFee,
            providerGrossFee,
            openWindowMinutes,
            expiresAt: this.toTimestamp(expiresAtIso),
            createdAt: this.toTimestamp(nowIso),
            updatedAt: this.toTimestamp(nowIso),
          };
          if (budgetText) jobDoc.budgetText = budgetText;
          if (lat !== undefined && lng !== undefined) {
            jobDoc.lat = lat;
            jobDoc.lng = lng;
            if (geohash5) jobDoc.geohash5 = geohash5;
            if (geohash6) jobDoc.geohash6 = geohash6;
          }

          const reservationDoc: Record<string, unknown> = {
            id: newJobId,
            jobId: newJobId,
            customerId,
            status: 'ACTIVE',
            reservedAmountEgp: customerGrossFee,
            grossFeeEgp: customerGrossFee,
            idempotencyKey,
            createdAt: this.toTimestamp(nowIso),
            updatedAt: this.toTimestamp(nowIso),
          };

          // Phase 2: Atomic writes
          tx.set(walletRef, {
            ownerId: customerId,
            currency: 'EGP',
            bookBalance: nextBook,
            reservedBalance: nextReserved,
            availableBalance: nextAvailable,
            updatedAt: this.toTimestamp(nowIso),
          });

          tx.set(newJobRef, jobDoc);
          tx.set(newReservationRef, reservationDoc);

          tx.set(idemRef, {
            id: idemDocId,
            customerId,
            jobId: newJobId,
            idempotencyKey,
            payloadHash,
            createdAt: this.toTimestamp(nowIso),
          });

          tx.set(auditRef, {
            id: `aud_jobpub_${newJobId}`,
            actorId: customerId,
            action: 'JOB_PUBLISHED_ATOMIC',
            targetType: 'JOB',
            targetId: newJobId,
            summary: `Customer ${customerId} published OPEN job ${newJobId} (craft=${craftId}, reservedFee=${customerGrossFee} EGP, providerFee=${providerGrossFee} EGP, window=${openWindowMinutes}m).`,
            createdAt: this.toTimestamp(nowIso),
          });

          const jobSummary: PublishedJobSummary = {
            id: newJobId,
            customerId,
            craftId,
            activityType: input.activityType,
            regionId,
            title,
            description,
            budgetText,
            lat,
            lng,
            geohash5,
            geohash6,
            status: 'OPEN',
            customerGrossFee,
            providerGrossFee,
            openWindowMinutes,
            expiresAt: expiresAtIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          };

          const reservationSummary: JobReservationRecord = {
            id: newJobId,
            jobId: newJobId,
            customerId,
            status: 'ACTIVE',
            reservedAmountEgp: customerGrossFee,
            grossFeeEgp: customerGrossFee,
            idempotencyKey,
            createdAt: nowIso,
            updatedAt: nowIso,
          };

          return {
            ok: true as const,
            httpStatus: 201,
            data: {
              duplicate: false,
              job: jobSummary,
              reservation: reservationSummary,
              walletSnapshot: {
                bookBalance: nextBook,
                reservedBalance: nextReserved,
                availableBalance: nextAvailable,
              },
            },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    return retryRes.value;
  }

  /**
   * Atomically cancels an OPEN customer job and releases its reserved Match Fee back to
   * `availableBalance`. Duplicate cancellation is safely idempotent (zero double-release).
   * Cannot cancel an already MATCHED job (`409 JOB_ALREADY_MATCHED`).
   */
  async cancelJob(params: {
    actor: JobActorIdentity | null | undefined;
    jobId: string;
    nowIso?: string;
  }): Promise<
    JobServiceResult<{
      jobId: string;
      status: 'EXPIRED';
      duplicate: boolean;
      releasedAmountEgp: number;
      reconciliationRequired?: boolean;
      reconciliationCode?: ReservationDiscrepancyCode;
      reconciliationId?: string;
      walletSnapshot: {
        bookBalance: number;
        reservedBalance: number;
        availableBalance: number;
      };
    }>
  > {
    const nowIso = params.nowIso ?? new Date().toISOString();
    if (!params.actor || !params.actor.uid || !VALID_ID_REGEX.test(params.actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required to cancel a job.',
        messageAr: 'يجب تسجيل الدخول لإلغاء الطلب.',
      };
    }

    const jobId = clampString(params.jobId, 128);
    if (!jobId || !VALID_ID_REGEX.test(jobId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_JOB_ID',
        messageEn: 'Invalid jobId.',
        messageAr: 'معرف الطلب غير صالح.',
      };
    }

    const customerId = params.actor.uid;
    const jobRef = this.db.doc(`jobs/${jobId}`);
    const resvRef = this.db.doc(`job_reservations/${jobId}`);
    const walletRef = this.db.doc(`wallets/${customerId}`);
    const reconciliationRef = this.db.doc(`reservation_reconciliations/${jobId}`);
    const auditRef = this.db.doc(`audit_logs/aud_jobcan_${jobId}`);
    const reconciliationAuditRef = this.db.doc(`audit_logs/aud_resvrec_can_${jobId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const [jobSnap, resvSnap, walletSnap] = await Promise.all([
            tx.get(jobRef),
            tx.get(resvRef),
            tx.get(walletRef),
          ]);

          if (!jobSnap.exists || !jobSnap.data()) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'JOB_NOT_FOUND',
              messageEn: `Job "${jobId}" was not found.`,
              messageAr: 'الطلب غير موجود.',
            };
          }

          const jd = jobSnap.data()!;
          if (jd.customerId !== customerId) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'FORBIDDEN_JOB_ACCESS',
              messageEn: 'Only the customer who published this job may cancel it.',
              messageAr: 'لا يملك هذا الحساب صلاحية إلغاء هذا الطلب.',
            };
          }

          const walletCheck = extractValidWalletCents(
            walletSnap.exists ? walletSnap.data() : undefined
          );
          const safeWalletSnap = walletCheck.ok
            ? walletCheck.snapshot
            : { bookBalance: 0, reservedBalance: 0, availableBalance: 0 };

          if (jd.status === 'MATCHED') {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'JOB_ALREADY_MATCHED',
              messageEn: 'Cannot cancel a job that has already been matched.',
              messageAr: 'لا يمكن إلغاء طلب تم قبوله ومطابقته بالفعل.',
            };
          }

          // Duplicate cancel / already expired -> idempotent no-op (ZERO double-release)
          if (jd.status === 'EXPIRED') {
            const resvStatus = resvSnap.exists ? resvSnap.data()?.status : undefined;
            const recRequired =
              resvStatus === 'RECONCILIATION_REQUIRED' || Boolean(jd.reservationReconciliationRequired);
            return {
              ok: true as const,
              httpStatus: 200,
              data: {
                jobId,
                status: 'EXPIRED' as const,
                duplicate: true,
                releasedAmountEgp: 0,
                ...(recRequired
                  ? { reconciliationRequired: true, reconciliationId: jobId }
                  : {}),
                walletSnapshot: safeWalletSnap,
              },
            };
          }

          const expectedJobFeeEgp =
            typeof jd.customerGrossFee === 'number' && Number.isFinite(jd.customerGrossFee)
              ? jd.customerGrossFee
              : null;

          const nowTs = this.toTimestamp(nowIso);
          const releaseOutcome = releaseJobReservationStrictInTx({
            tx,
            jobId,
            customerId,
            expectedJobFeeEgp,
            resvRef,
            resvSnap,
            walletRef,
            walletSnap,
            reconciliationRef,
            auditRef: reconciliationAuditRef,
            triggerSource: 'CUSTOMER_CANCEL',
            releaseReason: 'CUSTOMER_CANCELLED',
            actorId: customerId,
            nowDate: new Date(nowIso),
          });

          if (releaseOutcome.outcome === 'RECONCILIATION_REQUIRED') {
            tx.set(jobRef, {
              ...jd,
              status: 'EXPIRED',
              reservationReconciliationRequired: true,
              updatedAt: nowTs,
            });

            return {
              ok: true as const,
              httpStatus: 200,
              data: {
                jobId,
                status: 'EXPIRED' as const,
                duplicate: false,
                releasedAmountEgp: 0,
                reconciliationRequired: true,
                reconciliationCode: releaseOutcome.code,
                reconciliationId: releaseOutcome.reconciliationId,
                walletSnapshot: releaseOutcome.walletSnapshot ?? safeWalletSnap,
              },
            };
          }

          tx.set(jobRef, {
            ...jd,
            status: 'EXPIRED',
            updatedAt: nowTs,
          });

          tx.set(auditRef, {
            id: `aud_jobcan_${jobId}`,
            actorId: customerId,
            action: 'JOB_CANCELLED_AND_RELEASED',
            targetType: 'JOB',
            targetId: jobId,
            summary: `Customer ${customerId} cancelled OPEN job ${jobId}; released ${releaseOutcome.releasedAmountEgp} EGP back to availableBalance.`,
            createdAt: nowTs,
          });

          return {
            ok: true as const,
            httpStatus: 200,
            data: {
              jobId,
              status: 'EXPIRED' as const,
              duplicate: false,
              releasedAmountEgp: releaseOutcome.releasedAmountEgp,
              walletSnapshot: releaseOutcome.walletSnapshot ?? safeWalletSnap,
            },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    return retryRes.value;
  }

  /**
   * Trusted backend expiration helper for OPEN jobs whose `expiresAt` has elapsed.
   */
  async expireJob(params: {
    jobId: string;
    nowIso?: string;
  }): Promise<
    JobServiceResult<{
      jobId: string;
      expired: boolean;
      releasedAmountEgp: number;
      reconciliationRequired?: boolean;
      reconciliationCode?: ReservationDiscrepancyCode;
      reconciliationId?: string;
    }>
  > {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const jobId = clampString(params.jobId, 128);
    if (!jobId || !VALID_ID_REGEX.test(jobId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_JOB_ID',
        messageEn: 'Invalid jobId.',
        messageAr: 'معرف الطلب غير صالح.',
      };
    }

    const jobRef = this.db.doc(`jobs/${jobId}`);
    const resvRef = this.db.doc(`job_reservations/${jobId}`);
    const reconciliationRef = this.db.doc(`reservation_reconciliations/${jobId}`);
    const reconciliationAuditRef = this.db.doc(`audit_logs/aud_resvrec_exp_${jobId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const jobSnap = await tx.get(jobRef);
          if (!jobSnap.exists || !jobSnap.data()) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'JOB_NOT_FOUND',
              messageEn: `Job "${jobId}" was not found.`,
              messageAr: 'الطلب غير موجود.',
            };
          }
          const jd = jobSnap.data()!;
          if (jd.status === 'MATCHED') {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'JOB_ALREADY_MATCHED',
              messageEn: 'Cannot expire a matched job.',
              messageAr: 'لا يمكن إنهاء صلاحية طلب تمت مطابقته.',
            };
          }
          if (jd.status !== 'OPEN') {
            return {
              ok: true as const,
              httpStatus: 200,
              data: { jobId, expired: false, releasedAmountEgp: 0 },
            };
          }

          const expiresAtIso = toIsoString(jd.expiresAt, '');
          if (expiresAtIso && Date.parse(expiresAtIso) > nowMs) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'JOB_NOT_YET_EXPIRED',
              messageEn: 'Job open window has not elapsed yet.',
              messageAr: 'لم تنتهِ مهلة الطلب بعد.',
            };
          }

          const customerId = String(jd.customerId ?? '');
          const walletRef = this.db.doc(`wallets/${customerId}`);
          const [resvSnap, walletSnap] = await Promise.all([tx.get(resvRef), tx.get(walletRef)]);

          const expectedJobFeeEgp =
            typeof jd.customerGrossFee === 'number' && Number.isFinite(jd.customerGrossFee)
              ? jd.customerGrossFee
              : null;

          const nowTs = this.toTimestamp(nowIso);
          const releaseOutcome = releaseJobReservationStrictInTx({
            tx,
            jobId,
            customerId,
            expectedJobFeeEgp,
            resvRef,
            resvSnap,
            walletRef,
            walletSnap,
            reconciliationRef,
            auditRef: reconciliationAuditRef,
            triggerSource: 'JOB_EXPIRE',
            releaseReason: 'JOB_EXPIRED',
            actorId: 'job_expiry_system',
            nowDate: new Date(nowIso),
          });

          if (releaseOutcome.outcome === 'RECONCILIATION_REQUIRED') {
            tx.set(jobRef, {
              ...jd,
              status: 'EXPIRED',
              reservationReconciliationRequired: true,
              updatedAt: nowTs,
            });
            return {
              ok: true as const,
              httpStatus: 200,
              data: {
                jobId,
                expired: true,
                releasedAmountEgp: 0,
                reconciliationRequired: true,
                reconciliationCode: releaseOutcome.code,
                reconciliationId: releaseOutcome.reconciliationId,
              },
            };
          }

          tx.set(jobRef, {
            ...jd,
            status: 'EXPIRED',
            updatedAt: nowTs,
          });

          return {
            ok: true as const,
            httpStatus: 200,
            data: {
              jobId,
              expired: true,
              releasedAmountEgp: releaseOutcome.releasedAmountEgp,
            },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    return retryRes.value;
  }

  /**
   * Atomic First-Valid-Accept matching guard.
   * Ensures cancelled or expired jobs (`status !== 'OPEN'` or `expiresAt <= now`)
   * can NEVER be matched (`409 JOB_NOT_OPEN` / `409 JOB_EXPIRED`).
   */
  async acceptJobForMatch(params: {
    provider: JobActorIdentity | null | undefined;
    jobId: string;
    nowIso?: string;
  }): Promise<
    JobServiceResult<{
      matchId: string;
      jobId: string;
      customerId: string;
      providerId: string;
      customerFee: number;
      providerFee: number;
      communicationWindowHours: number;
      communicationExpiresAt: string;
      customerPhoneRevealed: string;
      providerPhoneRevealed: string;
    }>
  > {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    if (!params.provider || !params.provider.uid || !VALID_ID_REGEX.test(params.provider.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required to accept a job.',
        messageAr: 'يجب تسجيل الدخول لقبول الطلب.',
      };
    }

    const providerId = params.provider.uid;
    const jobId = clampString(params.jobId, 128);
    if (!jobId || !VALID_ID_REGEX.test(jobId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_JOB_ID',
        messageEn: 'Invalid jobId.',
        messageAr: 'معرف الطلب غير صالح.',
      };
    }

    const jobRef = this.db.doc(`jobs/${jobId}`);
    const resvRef = this.db.doc(`job_reservations/${jobId}`);
    const matchRef = this.db.doc(`matches/${jobId}`);
    const providerRef = this.db.doc(`users/${providerId}`);
    const providerPrivateRef = this.db.doc(`users/${providerId}/private/info`);
    const providerWalletRef = this.db.doc(`wallets/${providerId}`);
    const settingsRef = this.db.doc('platform_settings/global');

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const [
            jobSnap,
            resvSnap,
            matchSnap,
            providerSnap,
            providerPrivateSnap,
            providerWalletSnap,
            settingsSnap,
          ] = await Promise.all([
            tx.get(jobRef),
            tx.get(resvRef),
            tx.get(matchRef),
            tx.get(providerRef),
            tx.get(providerPrivateRef),
            tx.get(providerWalletRef),
            tx.get(settingsRef),
          ]);

          if (!jobSnap.exists || !jobSnap.data()) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'JOB_NOT_FOUND',
              messageEn: `Job "${jobId}" was not found.`,
              messageAr: 'الطلب غير موجود.',
            };
          }

          const jd = jobSnap.data()!;
          if (jd.status !== 'OPEN' || matchSnap.exists) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'JOB_NOT_OPEN',
              messageEn: `Job "${jobId}" is no longer OPEN (current status: ${String(jd.status)}).`,
              messageAr: 'الطلب لم يعد متاحاً للقبول.',
            };
          }

          const expiresAtIso = toIsoString(jd.expiresAt, '');
          if (expiresAtIso && Date.parse(expiresAtIso) <= nowMs) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'JOB_EXPIRED',
              messageEn: 'Job open window has expired and can no longer be matched.',
              messageAr: 'انتهت مهلة الطلب ولا يمكن مطابقته.',
            };
          }

          if (!providerSnap.exists || !providerSnap.data()) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'PROVIDER_NOT_FOUND',
              messageEn: 'Provider profile not found.',
              messageAr: 'حساب الصنايعي غير موجود.',
            };
          }

          const pd = providerSnap.data()!;
          if (pd.role !== 'PROVIDER' || pd.kycStatus !== 'APPROVED' || pd.accountStatus !== 'ACTIVE') {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'PROVIDER_NOT_ELIGIBLE',
              messageEn: 'Only active, KYC-approved PROVIDER accounts can accept jobs.',
              messageAr: 'قبول الطلبات متاح فقط لحسابات الصنايعية النشطة والمعتمدة.',
            };
          }

          const customerId = String(jd.customerId);
          if (customerId === providerId) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'SELF_MATCH_FORBIDDEN',
              messageEn: 'Cannot accept your own job request.',
              messageAr: 'لا يمكنك قبول طلبك الشخصي.',
            };
          }

          const craftId = clampString(jd.craftId, 128) || 'cat_plumbing';
          const customerRef = this.db.doc(`users/${customerId}`);
          const customerPrivateRef = this.db.doc(`users/${customerId}/private/info`);
          const customerWalletRef = this.db.doc(`wallets/${customerId}`);
          const categoryRef = this.db.doc(`categories/${craftId}`);

          const [customerSnap, customerPrivateSnap, customerWalletSnap, categorySnap] =
            await Promise.all([
              tx.get(customerRef),
              tx.get(customerPrivateRef),
              tx.get(customerWalletRef),
              tx.get(categoryRef),
            ]);

          const settingsData = settingsSnap.exists ? settingsSnap.data() ?? {} : {};
          const categoryData = categorySnap.exists ? categorySnap.data() ?? {} : {};
          const catCommRaw = Number(categoryData.communicationWindowHours);
          const globalCommRaw = Number(settingsData.communicationWindowHours);
          let communicationWindowHours = DEFAULT_COMM_WINDOW_HOURS;
          if (Number.isFinite(catCommRaw) && catCommRaw >= 1 && catCommRaw <= 720) {
            communicationWindowHours = Math.round(catCommRaw);
          } else if (Number.isFinite(globalCommRaw) && globalCommRaw >= 1 && globalCommRaw <= 720) {
            communicationWindowHours = Math.round(globalCommRaw);
          }
          const communicationExpiresAtIso = new Date(
            nowMs + communicationWindowHours * 3_600_000
          ).toISOString();

          const cd = customerSnap.exists ? customerSnap.data() ?? {} : {};
          const cPriv = customerPrivateSnap.exists ? customerPrivateSnap.data() ?? {} : {};
          const pPriv = providerPrivateSnap.exists ? providerPrivateSnap.data() ?? {} : {};
          const customerPhoneRevealed = clampString(cPriv.phone ?? cd.phone, 32);
          const providerPhoneRevealed = clampString(pPriv.phone ?? pd.phone, 32);
          const customerDisplayName = clampString(cd.displayName, 120);
          const providerDisplayName = clampString(pd.displayName, 120);
          const jobTitle = clampString(jd.title, 140);
          const activityType =
            jd.activityType === 'PRODUCTS_AND_GOODS' ? 'PRODUCTS_AND_GOODS' : 'SERVICES';

          const customerFeeCents = toPiastresStrict(jd.customerGrossFee ?? 0);
          const providerFeeCents = toPiastresStrict(jd.providerGrossFee ?? 0);
          if (
            customerFeeCents === null ||
            customerFeeCents < 0 ||
            providerFeeCents === null ||
            providerFeeCents < 0
          ) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'CORRUPT_JOB_FEES',
              messageEn: 'Job fee configuration is invalid or corrupted.',
              messageAr: 'بيانات رسوم الطلب غير صالحة.',
            };
          }

          let pBookCents = 0;
          let pResvCents = 0;
          let pAvailCents = 0;
          const pwd = providerWalletSnap.exists ? providerWalletSnap.data() ?? {} : {};
          if (providerWalletSnap.exists) {
            const pWalletCheck = extractValidWalletCents(providerWalletSnap.data());
            if (!pWalletCheck.ok) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: pWalletCheck.code,
                messageEn: pWalletCheck.reason,
                messageAr: 'تعذر التحقق من سلامة محفظة الصنايعي.',
              };
            }
            pBookCents = pWalletCheck.bookCents;
            pResvCents = pWalletCheck.reservedCents;
            pAvailCents = pWalletCheck.availableCents;
          }

          if (pAvailCents < providerFeeCents) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'PROVIDER_INSUFFICIENT_BALANCE',
              messageEn: `Provider available balance (${fromPiastresStrict(pAvailCents)} EGP) is below required Match Fee (${fromPiastresStrict(providerFeeCents)} EGP).`,
              messageAr: 'رصيد الصنايعي المتاح غير كافٍ لسداد رسوم المطابقة.',
            };
          }

          // Strict reservation record verification
          if (customerFeeCents > 0) {
            if (!resvSnap.exists || !resvSnap.data()) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'RESERVATION_MISSING',
                messageEn: `Customer reservation record job_reservations/${jobId} is missing.`,
                messageAr: 'سجل حجز رسوم المطابقة للعميل مفقود.',
              };
            }
            const rd = resvSnap.data()!;
            if (rd.status !== 'ACTIVE') {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'RESERVATION_INVALID',
                messageEn: `Reservation job_reservations/${jobId} has status '${String(rd.status)}' (expected 'ACTIVE').`,
                messageAr: 'حجز رسوم المطابقة لم يعد نشطاً.',
              };
            }
            if (String(rd.customerId ?? '') !== customerId) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'RESERVATION_OWNER_MISMATCH',
                messageEn: 'Reservation owner does not match the job customer.',
                messageAr: 'مالك حجز الرسوم لا يطابق صاحب الطلب.',
              };
            }
            const recordedResvCents = toPiastresStrict(rd.reservedAmountEgp);
            if (recordedResvCents !== customerFeeCents) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'RESERVATION_AMOUNT_MISMATCH',
                messageEn: 'Reserved amount does not match the authoritative customer Match Fee.',
                messageAr: 'مبلغ الحجز لا يطابق رسوم العميل المعتمدة.',
              };
            }
          } else if (resvSnap.exists && resvSnap.data()) {
            const rd = resvSnap.data()!;
            if (
              rd.status !== 'ACTIVE' ||
              String(rd.customerId ?? '') !== customerId ||
              toPiastresStrict(rd.reservedAmountEgp) !== 0
            ) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'RESERVATION_INVALID',
                messageEn: `Zero-fee reservation job_reservations/${jobId} is inconsistent.`,
                messageAr: 'بيانات حجز الرسوم غير متسقة.',
              };
            }
          }

          let cBookCents = 0;
          let cResvCents = 0;
          let cAvailCents = 0;
          const cwd = customerWalletSnap.exists ? customerWalletSnap.data() ?? {} : {};
          if (customerWalletSnap.exists || customerFeeCents > 0) {
            const cWalletCheck = extractValidWalletCents(
              customerWalletSnap.exists ? customerWalletSnap.data() : undefined
            );
            if (!cWalletCheck.ok) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: cWalletCheck.code,
                messageEn: cWalletCheck.reason,
                messageAr: 'تعذر التحقق من سلامة محفظة العميل.',
              };
            }
            cBookCents = cWalletCheck.bookCents;
            cResvCents = cWalletCheck.reservedCents;
            cAvailCents = cWalletCheck.availableCents;
          }

          if (cResvCents < customerFeeCents) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'RESERVATION_MISSING',
              messageEn: 'Customer Match Fee reservation balance is insufficient.',
              messageAr: 'رصيد حجز رسوم المطابقة للعميل غير مكتمل.',
            };
          }

          // Consume customer reservation + deduct provider fee atomically
          const nextCBookCents = cBookCents - customerFeeCents;
          const nextCResvCents = cResvCents - customerFeeCents;
          const nextPBookCents = pBookCents - providerFeeCents;
          const nextPAvailCents = pAvailCents - providerFeeCents;
          if (
            nextCBookCents < 0 ||
            nextCResvCents < 0 ||
            nextCBookCents !== nextCResvCents + cAvailCents ||
            nextPBookCents < 0 ||
            nextPAvailCents < 0 ||
            nextPBookCents !== pResvCents + nextPAvailCents
          ) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'WALLET_INVARIANT_VIOLATION',
              messageEn: 'Post-match wallet invariant validation failed.',
              messageAr: 'فشل التحقق من توازن المحافظ عند المطابقة.',
            };
          }

          tx.set(customerWalletRef, {
            ...cwd,
            ownerId: customerId,
            currency: 'EGP',
            bookBalance: fromPiastresStrict(nextCBookCents),
            reservedBalance: fromPiastresStrict(nextCResvCents),
            availableBalance: fromPiastresStrict(cAvailCents),
            updatedAt: this.toTimestamp(nowIso),
          });

          tx.set(providerWalletRef, {
            ...pwd,
            ownerId: providerId,
            currency: 'EGP',
            bookBalance: fromPiastresStrict(nextPBookCents),
            reservedBalance: fromPiastresStrict(pResvCents),
            availableBalance: fromPiastresStrict(nextPAvailCents),
            updatedAt: this.toTimestamp(nowIso),
          });

          if (customerFeeCents > 0) {
            tx.set(this.db.doc(`wallets/${customerId}/ledgers/led_match_c_${jobId}`), {
              id: `led_match_c_${jobId}`,
              ownerId: customerId,
              entryType: 'MATCH_FEE',
              amount: -fromPiastresStrict(customerFeeCents),
              idempotencyKey: `match_c_${jobId}`,
              note: `Match Fee consumed on First-Valid-Accept for job ${jobId}`,
              createdAt: this.toTimestamp(nowIso),
            });
          }

          if (providerFeeCents > 0) {
            tx.set(this.db.doc(`wallets/${providerId}/ledgers/led_match_p_${jobId}`), {
              id: `led_match_p_${jobId}`,
              ownerId: providerId,
              entryType: 'MATCH_FEE',
              amount: -fromPiastresStrict(providerFeeCents),
              idempotencyKey: `match_p_${jobId}`,
              note: `Provider Match Fee consumed on First-Valid-Accept for job ${jobId}`,
              createdAt: this.toTimestamp(nowIso),
            });
          }

          if (resvSnap.exists && resvSnap.data()) {
            tx.set(resvRef, {
              ...resvSnap.data()!,
              status: 'CONSUMED',
              consumedAt: this.toTimestamp(nowIso),
              updatedAt: this.toTimestamp(nowIso),
            });
          }

          tx.set(jobRef, {
            ...jd,
            status: 'MATCHED',
            updatedAt: this.toTimestamp(nowIso),
          });

          tx.set(matchRef, {
            id: jobId,
            jobId,
            customerId,
            providerId,
            craftId,
            activityType,
            customerFee: fromCents(customerFeeCents),
            providerFee: fromCents(providerFeeCents),
            customerCoverage: 0,
            providerCoverage: 0,
            communicationWindowHours,
            communicationExpiresAt: this.toTimestamp(communicationExpiresAtIso),
            ...(customerPhoneRevealed ? { customerPhoneRevealed } : {}),
            ...(providerPhoneRevealed ? { providerPhoneRevealed } : {}),
            ...(customerDisplayName ? { customerDisplayName } : {}),
            ...(providerDisplayName ? { providerDisplayName } : {}),
            ...(jobTitle ? { jobTitle } : {}),
            createdAt: this.toTimestamp(nowIso),
          });

          return {
            ok: true as const,
            httpStatus: 201,
            data: {
              matchId: jobId,
              jobId,
              customerId,
              providerId,
              customerFee: fromCents(customerFeeCents),
              providerFee: fromCents(providerFeeCents),
              communicationWindowHours,
              communicationExpiresAt: communicationExpiresAtIso,
              customerPhoneRevealed,
              providerPhoneRevealed,
            },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

    return retryRes.value;
  }

  /**
   * Resolves effective communication window expiration for a match document,
   * supporting explicit `communicationExpiresAt` or deriving from `createdAt + communicationWindowHours`
   * (minimum 24h fallback when unset).
   */
  private resolveMatchExpiresAtIso(
    matchData: Record<string, unknown>,
    fallbackNowIso: string
  ): { communicationWindowHours: number; communicationExpiresAtIso: string; createdAtIso: string } {
    const createdAtIso = toIsoString(matchData.createdAt, fallbackNowIso);
    const hoursRaw = Number(matchData.communicationWindowHours);
    const communicationWindowHours =
      Number.isFinite(hoursRaw) && hoursRaw >= 1 && hoursRaw <= 720
        ? Math.round(hoursRaw)
        : DEFAULT_COMM_WINDOW_HOURS;

    const explicitExpires = matchData.communicationExpiresAt
      ? toIsoString(matchData.communicationExpiresAt, '')
      : '';
    const createdMs = Date.parse(createdAtIso);
    const explicitMs = explicitExpires ? Date.parse(explicitExpires) : NaN;

    if (
      explicitExpires &&
      Number.isFinite(explicitMs) &&
      (!Number.isFinite(createdMs) || explicitMs > createdMs)
    ) {
      return {
        communicationWindowHours,
        communicationExpiresAtIso: explicitExpires,
        createdAtIso,
      };
    }

    const baseMs = Number.isFinite(createdMs) ? createdMs : Date.parse(fallbackNowIso);
    return {
      communicationWindowHours,
      communicationExpiresAtIso: new Date(
        baseMs + communicationWindowHours * 3_600_000
      ).toISOString(),
      createdAtIso,
    };
  }

  /**
   * Lists messages for a match (`matches/{matchId}/messages`), enforcing participant-only access.
   */
  async listMatchMessages(params: {
    actor: JobActorIdentity | null | undefined;
    matchId: string;
    limit?: number;
  }): Promise<JobServiceResult<{ messages: MatchChatMessageRecord[]; communicationExpiresAt: string }>> {
    if (!params.actor || !params.actor.uid || !VALID_ID_REGEX.test(params.actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required to view match messages.',
        messageAr: 'يجب تسجيل الدخول لعرض رسائل المحادثة.',
      };
    }

    const matchId = clampString(params.matchId, 128);
    if (!matchId || !VALID_ID_REGEX.test(matchId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_MATCH_ID',
        messageEn: 'Invalid matchId.',
        messageAr: 'معرف المطابقة غير صالح.',
      };
    }

    const matchSnap = await this.db.doc(`matches/${matchId}`).get();
    if (!matchSnap.exists || !matchSnap.data()) {
      return {
        ok: false,
        httpStatus: 404,
        code: 'MATCH_NOT_FOUND',
        messageEn: `Match "${matchId}" was not found.`,
        messageAr: 'المطابقة غير موجودة.',
      };
    }

    const md = matchSnap.data()!;
    const customerId = String(md.customerId ?? '');
    const providerId = String(md.providerId ?? '');
    if (params.actor.uid !== customerId && params.actor.uid !== providerId) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'CHAT_NOT_PARTICIPANT',
        messageEn: 'You are not a participant in this match chat.',
        messageAr: 'غير مصرح لك بعرض رسائل هذه المطابقة.',
      };
    }

    const fallbackIso = new Date().toISOString();
    const { communicationExpiresAtIso } = this.resolveMatchExpiresAtIso(md, fallbackIso);
    const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(params.limit ?? 50) || 50)));

    const msgSnap = await this.db
      .collection(`matches/${matchId}/messages`)
      .orderBy('createdAt', 'asc')
      .orderBy('__name__', 'asc')
      .limit(safeLimit)
      .get();

    const messages: MatchChatMessageRecord[] = msgSnap.docs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const data = d.data()!;
        const senderId = String(data.senderId ?? '');
        const senderRole: 'CUSTOMER' | 'PROVIDER' =
          data.senderRole === 'PROVIDER' || senderId === providerId ? 'PROVIDER' : 'CUSTOMER';
        return {
          id: typeof data.id === 'string' && data.id ? data.id : d.id,
          matchId,
          senderId,
          senderRole,
          body: String(data.body ?? ''),
          createdAt: toIsoString(data.createdAt, fallbackIso),
        };
      });

    return {
      ok: true,
      httpStatus: 200,
      data: {
        messages,
        communicationExpiresAt: communicationExpiresAtIso,
      },
    };
  }

  /**
   * Sends a persisted chat message inside `matches/{matchId}/messages/{msgId}`,
   * enforcing participant membership, ACTIVE account status, message length (1..1000),
   * and open communication window (`nowMs <= communicationExpiresAt`).
   */
  async sendMatchMessage(params: {
    actor: JobActorIdentity | null | undefined;
    matchId: string;
    body: string;
    nowIso?: string;
  }): Promise<JobServiceResult<{ message: MatchChatMessageRecord; communicationExpiresAt: string }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);

    if (!params.actor || !params.actor.uid || !VALID_ID_REGEX.test(params.actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required to send chat messages.',
        messageAr: 'يجب تسجيل الدخول لإرسال رسائل المحادثة.',
      };
    }

    if (!params.actor.emailVerified) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_NOT_VERIFIED',
        messageEn: 'Verified email is required to send chat messages.',
        messageAr: 'يتطلب إرسال الرسائل توثيق البريد الإلكتروني.',
      };
    }

    const matchId = clampString(params.matchId, 128);
    if (!matchId || !VALID_ID_REGEX.test(matchId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_MATCH_ID',
        messageEn: 'Invalid matchId.',
        messageAr: 'معرف المطابقة غير صالح.',
      };
    }

    const cleanBody = clampString(params.body, 1000);
    if (!cleanBody || cleanBody.length < 1) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'EMPTY_MESSAGE',
        messageEn: 'Message body must be between 1 and 1000 characters.',
        messageAr: 'يجب أن تحتوي الرسالة على نص بين 1 و 1000 حرف.',
      };
    }

    const senderId = params.actor.uid;
    const matchRef = this.db.doc(`matches/${matchId}`);
    const senderRef = this.db.doc(`users/${senderId}`);
    const msgId = generateId('msg');
    const msgRef = this.db.doc(`matches/${matchId}/messages/${msgId}`);

    const retryRes = await runWithContentionRetry(
      () =>
        this.db.runTransaction(async (tx) => {
          const [matchSnap, senderSnap] = await Promise.all([
            tx.get(matchRef),
            tx.get(senderRef),
          ]);

          if (!matchSnap.exists || !matchSnap.data()) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'MATCH_NOT_FOUND',
              messageEn: `Match "${matchId}" was not found.`,
              messageAr: 'المطابقة غير موجودة.',
            };
          }

          const md = matchSnap.data()!;
          const customerId = String(md.customerId ?? '');
          const providerId = String(md.providerId ?? '');
          if (senderId !== customerId && senderId !== providerId) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'CHAT_NOT_PARTICIPANT',
              messageEn: 'You are not a participant in this match chat.',
              messageAr: 'غير مصرح لك بإرسال رسائل في هذه المحادثة.',
            };
          }

          if (!senderSnap.exists || !senderSnap.data()) {
            return {
              ok: false as const,
              httpStatus: 404,
              code: 'USER_NOT_FOUND',
              messageEn: 'Sender account profile not found.',
              messageAr: 'حساب المرسل غير موجود.',
            };
          }

          const senderData = senderSnap.data()!;
          if (senderData.accountStatus !== 'ACTIVE') {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'ACCOUNT_SUSPENDED',
              messageEn: 'Your account is suspended; chat is currently read-only.',
              messageAr: 'حسابك معلق حالياً؛ المحادثة متاحة للقراءة فقط.',
            };
          }

          const { communicationExpiresAtIso } = this.resolveMatchExpiresAtIso(md, nowIso);
          if (nowMs > Date.parse(communicationExpiresAtIso)) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'COMM_WINDOW_CLOSED',
              messageEn: 'The communication window for this match has closed (read-only).',
              messageAr: 'انتهت نافذة التواصل الخاصة بهذه المطابقة (للقراءة فقط).',
            };
          }

          const senderRole: 'CUSTOMER' | 'PROVIDER' =
            senderId === providerId ? 'PROVIDER' : 'CUSTOMER';

          tx.set(msgRef, {
            id: msgId,
            matchId,
            senderId,
            senderRole,
            body: cleanBody,
            createdAt: this.toTimestamp(nowIso),
          });

          return {
            ok: true as const,
            httpStatus: 201,
            data: {
              message: {
                id: msgId,
                matchId,
                senderId,
                senderRole,
                body: cleanBody,
                createdAt: nowIso,
              },
              communicationExpiresAt: communicationExpiresAtIso,
            },
          };
        }),
      { maxAttempts: 4, baseDelayMs: 20, maxDelayMs: 400 }
    );

    return retryRes.value;
  }

  /**
   * Lists jobs owned by the authenticated caller using composite index #1
   * (`customerId ASC, createdAt DESC, __name__ DESC`), strictly bounded <= 50.
   */
  async listCustomerJobs(params: {
    actor: JobActorIdentity | null | undefined;
    limit?: number;
  }): Promise<JobServiceResult<{ jobs: PublishedJobSummary[] }>> {
    if (!params.actor || !params.actor.uid || !VALID_ID_REGEX.test(params.actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required to list your jobs.',
        messageAr: 'يجب تسجيل الدخول لعرض طلباتك.',
      };
    }

    const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(params.limit ?? 25) || 25)));
    const fallbackIso = new Date().toISOString();
    const snap = await this.db
      .collection('jobs')
      .where('customerId', '==', params.actor.uid)
      .orderBy('createdAt', 'desc')
      .orderBy('__name__', 'desc')
      .limit(safeLimit)
      .get();

    return {
      ok: true,
      httpStatus: 200,
      data: {
        jobs: snap.docs.map((d) =>
          this.deserializeJob(d.id, (d.data() ?? {}) as Record<string, unknown>, fallbackIso)
        ),
      },
    };
  }

  /**
   * Lists active (non-expired) OPEN jobs using composite index #3/#4 when `regionId` is
   * specified or single-field `status == 'OPEN'` index otherwise, strictly bounded <= 50.
   *
   * SECURITY (P1-04):
   * - Authorizes ONLY:
   *   1. An active, KYC-approved provider (`role === 'PROVIDER'`, `kycStatus === 'APPROVED'`,
   *      `accountStatus === 'ACTIVE'`), OR
   *   2. An actively authorized full administrator (`SUPER_ADMIN` Founder or active `ADMIN`)
   *      verified via the authoritative P0 RBAC mechanism.
   * - Rejects ordinary customers, unapproved providers, suspended/inactive accounts,
   *   and unauthorized administrators with HTTP 403.
   * - Strictly excludes expired jobs (`Date.parse(expiresAt) <= nowMs`) and safely
   *   drops any record with a missing or invalid `expiresAt` value.
   */
  async listOpenJobs(params: {
    actor: JobActorIdentity | null | undefined;
    regionId?: string;
    craftId?: string;
    limit?: number;
    nowIso?: string;
  }): Promise<JobServiceResult<{ jobs: PublishedJobSummary[] }>> {
    if (!params.actor || !params.actor.uid || !VALID_ID_REGEX.test(params.actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required to view open jobs.',
        messageAr: 'يجب تسجيل الدخول لعرض الطلبات المفتوحة.',
      };
    }

    if (!params.actor.emailVerified) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_NOT_VERIFIED',
        messageEn: 'A verified email address is required to view open jobs.',
        messageAr: 'يجب توثيق البريد الإلكتروني أولاً لعرض الطلبات المفتوحة.',
      };
    }

    const actorUid = params.actor.uid.trim();
    const [userSnap, ownershipSnap, adminSnap] = await Promise.all([
      this.db.doc(`users/${actorUid}`).get(),
      this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH).get(),
      this.db.doc(`admins/${actorUid}`).get(),
    ]);

    const userData = userSnap.exists && userSnap.data() ? userSnap.data()! : null;
    const isApprovedActiveProvider = Boolean(
      userData &&
        userData.role === 'PROVIDER' &&
        userData.kycStatus === 'APPROVED' &&
        userData.accountStatus === 'ACTIVE'
    );

    const adminAuthz = isApprovedActiveProvider
      ? null
      : resolveAuthoritativeAdminRoleFromSnapshots({
          actor: {
            uid: actorUid,
            email: params.actor.email,
            emailVerified: params.actor.emailVerified,
          },
          ownershipSnap,
          actorAdminSnap: adminSnap,
          actorUserSnap: userSnap,
          requiredPermission: 'audit:read',
        });

    if (!isApprovedActiveProvider && (!adminAuthz || !adminAuthz.ok)) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'FORBIDDEN_OPEN_JOBS_ACCESS',
        messageEn:
          'Only active KYC-approved providers and authorized administrators may browse open jobs.',
        messageAr:
          'عرض الطلبات المفتوحة مقتصر على مقدمي الخدمة المعتمدين والنشطين ومسؤولي المنصة المعتمدين فقط.',
      };
    }

    const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(params.limit ?? 25) || 25)));
    const regionId = clampString(params.regionId, 128);
    const craftId = clampString(params.craftId, 128);
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_TIMESTAMP',
        messageEn: 'Invalid reference timestamp.',
        messageAr: 'الطابع الزمني المرجعي غير صالح.',
      };
    }

    let baseQuery = this.db.collection('jobs').where('status', '==', 'OPEN');
    if (regionId) {
      baseQuery = baseQuery.where('regionId', '==', regionId);
      if (craftId) {
        baseQuery = baseQuery.where('craftId', '==', craftId);
      }
      baseQuery = baseQuery.orderBy('createdAt', 'desc').orderBy('__name__', 'desc');
    } else {
      // Single-field automatic index on `status` + implicit `__name__` ASC order supports
      // deterministic cursor pagination without requiring any new composite index.
      baseQuery = baseQuery.orderBy('__name__', 'asc');
    }

    // Bounded cursor-paginated scan (P1-04A): prevents expired OPEN jobs or unmatched
    // `craftId` docs from consuming `safeLimit` and hiding valid unexpired jobs while
    // keeping read fan-out strictly bounded.
    const MAX_SCAN_PAGES = 10;
    const MAX_SCANNED_DOCS = 500;
    const batchSize = Math.min(50, Math.max(safeLimit, 25));

    const jobs: PublishedJobSummary[] = [];
    let scannedDocs = 0;
    let cursorArgs: unknown[] | null = null;
    let lastCursorDocId: string | null = null;

    for (let page = 0; page < MAX_SCAN_PAGES && jobs.length < safeLimit && scannedDocs < MAX_SCANNED_DOCS; page += 1) {
      let pageQuery = baseQuery;
      if (cursorArgs && pageQuery.startAfter) {
        pageQuery = pageQuery.startAfter(...cursorArgs);
      }
      const snap = await pageQuery.limit(batchSize).get();
      if (snap.docs.length === 0) {
        break;
      }
      scannedDocs += snap.docs.length;

      for (const d of snap.docs) {
        if (jobs.length >= safeLimit) break;
        const raw = (d.data() ?? {}) as Record<string, unknown>;
        const expiryMs = parseStrictExpiryMs(raw.expiresAt);
        if (expiryMs === null || expiryMs <= nowMs) {
          continue;
        }
        const job = this.deserializeJob(d.id, raw, nowIso);
        const deserializedExpiryMs = Date.parse(job.expiresAt);
        if (!Number.isFinite(deserializedExpiryMs) || deserializedExpiryMs <= nowMs) {
          continue;
        }
        if (craftId && !regionId && job.craftId !== craftId) {
          continue;
        }
        jobs.push(job);
      }

      if (snap.docs.length < batchSize || !baseQuery.startAfter) {
        break;
      }

      const lastDoc = snap.docs[snap.docs.length - 1];
      if (!lastDoc || lastDoc.id === lastCursorDocId) {
        break;
      }
      lastCursorDocId = lastDoc.id;

      if (regionId) {
        const lastRaw = (lastDoc.data() ?? {}) as Record<string, unknown>;
        if (lastRaw.createdAt === undefined || lastRaw.createdAt === null) {
          break;
        }
        cursorArgs = [lastRaw.createdAt, lastDoc.id];
      } else {
        cursorArgs = [lastDoc.id];
      }
    }

    return {
      ok: true,
      httpStatus: 200,
      data: { jobs },
    };
  }

  private deserializeJob(
    id: string,
    d: Record<string, unknown>,
    fallbackIso: string
  ): PublishedJobSummary {
    return {
      id,
      customerId: String(d.customerId ?? ''),
      craftId: String(d.craftId ?? ''),
      activityType: d.activityType === 'PRODUCTS_AND_GOODS' ? 'PRODUCTS_AND_GOODS' : 'SERVICES',
      regionId: String(d.regionId ?? ''),
      title: String(d.title ?? ''),
      description: String(d.description ?? ''),
      budgetText: typeof d.budgetText === 'string' ? d.budgetText : undefined,
      lat: typeof d.lat === 'number' ? d.lat : undefined,
      lng: typeof d.lng === 'number' ? d.lng : undefined,
      geohash5: typeof d.geohash5 === 'string' ? d.geohash5 : undefined,
      geohash6: typeof d.geohash6 === 'string' ? d.geohash6 : undefined,
      status: d.status === 'MATCHED' ? 'MATCHED' : d.status === 'EXPIRED' ? 'EXPIRED' : 'OPEN',
      customerGrossFee: Number(d.customerGrossFee ?? 0),
      providerGrossFee: Number(d.providerGrossFee ?? 0),
      openWindowMinutes: Number(d.openWindowMinutes ?? DEFAULT_OPEN_WINDOW_MINUTES),
      expiresAt: toIsoString(d.expiresAt, fallbackIso),
      createdAt: toIsoString(d.createdAt, fallbackIso),
      updatedAt: toIsoString(d.updatedAt, fallbackIso),
    };
  }

  private deserializeReservation(
    id: string,
    d: Record<string, unknown>,
    fallbackIso: string
  ): JobReservationRecord {
    return {
      id,
      jobId: String(d.jobId ?? id),
      customerId: String(d.customerId ?? ''),
      status:
        d.status === 'CONSUMED'
          ? 'CONSUMED'
          : d.status === 'RELEASED'
            ? 'RELEASED'
            : d.status === 'RECONCILIATION_REQUIRED'
              ? 'RECONCILIATION_REQUIRED'
              : 'ACTIVE',
      reservedAmountEgp: Number(d.reservedAmountEgp ?? 0),
      grossFeeEgp: Number(d.grossFeeEgp ?? 0),
      idempotencyKey: String(d.idempotencyKey ?? ''),
      createdAt: toIsoString(d.createdAt, fallbackIso),
      updatedAt: toIsoString(d.updatedAt, fallbackIso),
    };
  }
}

export interface JobsRouterOptions {
  resolveActor: (req: Request) => Promise<JobActorIdentity | null> | JobActorIdentity | null;
}

export function createJobsRouter(
  service: FirestoreJobService,
  options: JobsRouterOptions
): express.Router {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  const asyncRoute = (
    handler: (req: Request, res: Response, next: NextFunction) => Promise<void> | void
  ) => {
    return (req: Request, res: Response, next: NextFunction) => {
      Promise.resolve(handler(req, res, next)).catch(next);
    };
  };

  router.get(
    '/mine',
    asyncRoute(async (req, res) => {
      const actor = await options.resolveActor(req);
      const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      const result = await service.listCustomerJobs({ actor, limit: limitRaw });
      if (!result.ok) {
        res.status(result.httpStatus).json(result);
        return;
      }
      res.status(result.httpStatus).json({ ok: true, ...result.data });
    })
  );

  router.get(
    '/open',
    asyncRoute(async (req, res) => {
      const actor = await options.resolveActor(req);
      const regionId = typeof req.query.regionId === 'string' ? req.query.regionId : undefined;
      const craftId = typeof req.query.craftId === 'string' ? req.query.craftId : undefined;
      const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      const result = await service.listOpenJobs({
        actor,
        regionId,
        craftId,
        limit: limitRaw,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json(result);
        return;
      }
      res.status(result.httpStatus).json({ ok: true, ...result.data });
    })
  );

  router.post(
    '/publish',
    asyncRoute(async (req, res) => {
      const actor = await options.resolveActor(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const headerIdem =
        typeof req.headers['x-idempotency-key'] === 'string'
          ? req.headers['x-idempotency-key'].trim()
          : '';
      const idempotencyKey =
        (typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '') || headerIdem;

      const result = await service.publishJob({
        actor,
        craftId: typeof body.craftId === 'string' ? body.craftId : '',
        activityType:
          body.activityType === 'PRODUCTS_AND_GOODS' ? 'PRODUCTS_AND_GOODS' : 'SERVICES',
        regionId: typeof body.regionId === 'string' ? body.regionId : '',
        title: typeof body.title === 'string' ? body.title : '',
        description: typeof body.description === 'string' ? body.description : '',
        budgetText: typeof body.budgetText === 'string' ? body.budgetText : undefined,
        lat: typeof body.lat === 'number' ? body.lat : undefined,
        lng: typeof body.lng === 'number' ? body.lng : undefined,
        idempotencyKey,
      });

      if (!result.ok) {
        res.status(result.httpStatus).json(result);
        return;
      }
      res.status(result.httpStatus).json({ ok: true, ...result.data });
    })
  );

  router.post(
    '/:jobId/cancel',
    asyncRoute(async (req, res) => {
      const actor = await options.resolveActor(req);
      const result = await service.cancelJob({
        actor,
        jobId: String(req.params.jobId ?? ''),
      });

      if (!result.ok) {
        res.status(result.httpStatus).json(result);
        return;
      }
      res.status(result.httpStatus).json({ ok: true, ...result.data });
    })
  );

  router.post(
    '/:jobId/accept',
    asyncRoute(async (req, res) => {
      const actor = await options.resolveActor(req);
      const result = await service.acceptJobForMatch({
        provider: actor,
        jobId: String(req.params.jobId ?? ''),
      });

      if (!result.ok) {
        res.status(result.httpStatus).json(result);
        return;
      }
      res.status(result.httpStatus).json({ ok: true, ...result.data });
    })
  );

  router.get(
    '/matches/:matchId/messages',
    asyncRoute(async (req, res) => {
      const actor = await options.resolveActor(req);
      const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      const result = await service.listMatchMessages({
        actor,
        matchId: String(req.params.matchId ?? ''),
        limit: limitRaw,
      });

      if (!result.ok) {
        res.status(result.httpStatus).json(result);
        return;
      }
      res.status(result.httpStatus).json({ ok: true, ...result.data });
    })
  );

  router.post(
    '/matches/:matchId/messages',
    asyncRoute(async (req, res) => {
      const actor = await options.resolveActor(req);
      const bodyObj = (req.body ?? {}) as Record<string, unknown>;
      const result = await service.sendMatchMessage({
        actor,
        matchId: String(req.params.matchId ?? ''),
        body: typeof bodyObj.body === 'string' ? bodyObj.body : '',
      });

      if (!result.ok) {
        res.status(result.httpStatus).json(result);
        return;
      }
      res.status(result.httpStatus).json({ ok: true, ...result.data });
    })
  );

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (
      err &&
      typeof err === 'object' &&
      'httpStatus' in err &&
      'code' in err &&
      typeof (err as { httpStatus?: unknown }).httpStatus === 'number' &&
      (err as { httpStatus: number }).httpStatus >= 400 &&
      (err as { httpStatus: number }).httpStatus < 500
    ) {
      const authErr = err as {
        httpStatus: number;
        code: string;
        messageEn?: string;
        messageAr?: string;
      };
      res.status(authErr.httpStatus).json({
        ok: false,
        code: authErr.code,
        messageEn: authErr.messageEn ?? 'Authentication or request validation error.',
        messageAr: authErr.messageAr ?? 'فشل التحقق من الهوية أو صحة الطلب.',
      });
      return;
    }

    const classified = classifyFirestoreError(err);
    res.status(classified.httpStatus).json({
      ok: false,
      code: classified.code,
      messageEn: classified.messageEn,
      messageAr: 'خدمة الطلبات غير متاحة مؤقتاً. يرجى المحاولة مرة أخرى.',
    });
  });

  return router;
}
