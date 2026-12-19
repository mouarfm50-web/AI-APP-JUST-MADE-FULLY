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
import { encodeGeohash, getGeohashNeighbors, isValidCoordinate } from '../domain/geohash.ts';
import { calculateDistanceMeters, isActivityCompatible } from '../domain/eligibility.ts';
import { isJobActivityAllowedForCategory } from '../domain/categories.ts';
import { isMatchChatExpired } from '../domain/chatLifecycle.ts';
import { resolveJobOpenWindow, resolveMatchFee } from '../domain/fees.ts';
import { ADOPTED_REGIONS, createInitialMarketplaceState } from '../domain/seed.ts';
import {
  DEFAULT_PROVIDER_SHARD_COUNT,
  applyCounterShardDelta,
  pickShardId,
  runWithContentionRetry,
  type ProviderCounterShard,
} from '../lib/shardedCounters.ts';
import type {
  ActivityType,
  JobActivityType,
  MatchFeeConfig,
  PlatformSettings,
  PurchaseCashTier,
  ServiceCategory,
} from '../domain/types.ts';
import {
  WALKING_DELIVERY_CATEGORY_ID,
  WALKING_DELIVERY_COPY,
  WALKING_DELIVERY_GPS_LIMITS,
  WALKING_DELIVERY_SETTINGS_DOC_PATH,
  isValidPurchaseCashTier,
  isWalkingDeliveryCategory,
  normalizeWalkingDeliverySettings,
  roundDistanceToNearest50m,
  validateWalkingDeliveryJobFields,
} from '../domain/walkingDelivery.ts';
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
import {
  buildInactiveAccountRejection,
  normalizeAccountStatus,
} from './firestoreAccountDeletionService.ts';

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

const DEFAULT_CUSTOMER_FEE_EGP = 20;
const DEFAULT_PROVIDER_FEE_EGP = 20;
const DEFAULT_COMMERCIAL_FEE_EGP = 25;
const DEFAULT_OPEN_WINDOW_MINUTES = 15;
const DEFAULT_COMM_WINDOW_HOURS = 24;
const MIN_MATCH_RADIUS_METERS = 300;
const MAX_MATCH_RADIUS_METERS = 5000;

function resolveEffectiveCategoryFromSnap(params: {
  categoryId: string;
  categorySnap: { exists: boolean; data(): Record<string, unknown> | undefined } | null;
  deletedIds: ReadonlyArray<string>;
  seedCategories: ReadonlyArray<ServiceCategory>;
}): ServiceCategory | null {
  const { categoryId, categorySnap, deletedIds, seedCategories } = params;
  if (deletedIds.includes(categoryId)) return null;
  const seedCat = seedCategories.find((c) => c.id === categoryId);
  const exists = Boolean(categorySnap && categorySnap.exists && categorySnap.data());
  if (!exists && !seedCat) return null;

  const cd = exists ? categorySnap!.data()! : {};
  const rawApp = cd.activityApplicability ?? cd.activityType;
  const activityApplicability: ActivityType =
    rawApp === 'SERVICES' || rawApp === 'PRODUCTS_AND_GOODS' || rawApp === 'BOTH'
      ? rawApp
      : exists
        ? seedCat?.activityApplicability ?? 'BOTH'
        : seedCat!.activityApplicability;

  return {
    id: categoryId,
    slug: typeof cd.slug === 'string' && cd.slug ? cd.slug : seedCat?.slug ?? categoryId,
    nameAr: typeof cd.nameAr === 'string' && cd.nameAr ? cd.nameAr : seedCat?.nameAr ?? categoryId,
    nameEn: typeof cd.nameEn === 'string' && cd.nameEn ? cd.nameEn : seedCat?.nameEn ?? categoryId,
    parentId:
      typeof cd.parentId === 'string'
        ? cd.parentId
        : cd.parentId === null
          ? null
          : seedCat?.parentId ?? null,
    activityApplicability,
    isActive: typeof cd.isActive === 'boolean' ? cd.isActive : seedCat?.isActive ?? true,
    openWindowMinutes:
      typeof cd.openWindowMinutes === 'number' && Number.isFinite(cd.openWindowMinutes)
        ? Math.round(cd.openWindowMinutes)
        : cd.openWindowMinutes === null
          ? null
          : seedCat?.openWindowMinutes ?? null,
    noticeAr:
      cd.noticeAr === null
        ? null
        : typeof cd.noticeAr === 'string'
          ? cd.noticeAr
          : seedCat?.noticeAr ?? null,
    noticeEn:
      cd.noticeEn === null
        ? null
        : typeof cd.noticeEn === 'string'
          ? cd.noticeEn
          : seedCat?.noticeEn ?? null,
  };
}

interface CandidatePromotionSnapshot {
  id: string;
  ref: ReturnType<ProfileReviewFirestoreClient['doc']>;
  data: Record<string, unknown>;
}

interface SelectedPromotionInPiastres {
  promoId: string | null;
  promoRef: ReturnType<ProfileReviewFirestoreClient['doc']> | null;
  promoData: Record<string, unknown> | null;
  coverageCents: number;
  netDueCents: number;
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function selectBestPromotionInPiastres(params: {
  candidates: CandidatePromotionSnapshot[];
  userId: string;
  targetRole: 'CUSTOMER' | 'PROVIDER';
  grossFeeCents: number;
  nowMs: number;
  excludePromoIds?: ReadonlySet<string>;
  allowEarmarkedJobId?: string;
}): SelectedPromotionInPiastres {
  const {
    candidates,
    userId,
    targetRole,
    grossFeeCents,
    nowMs,
    excludePromoIds,
    allowEarmarkedJobId,
  } = params;
  if (!Number.isInteger(grossFeeCents) || grossFeeCents <= 0) {
    return {
      promoId: null,
      promoRef: null,
      promoData: null,
      coverageCents: 0,
      netDueCents: Math.max(0, grossFeeCents),
    };
  }

  const eligible: Array<{
    candidate: CandidatePromotionSnapshot;
    coverageCents: number;
    validToMs: number;
  }> = [];

  for (const candidate of candidates) {
    if (excludePromoIds?.has(candidate.id)) continue;
    const d = candidate.data;
    if (d.status !== 'ACTIVE') continue;
    // Strictly Temporary Free-Match Credits only (no coupon codes, no FIXED_EGP)
    if (d.discountType !== 'FREE_MATCH') continue;
    const earmarkedFor =
      typeof d.earmarkedJobId === 'string' && d.earmarkedJobId.trim()
        ? d.earmarkedJobId.trim()
        : null;
    if (earmarkedFor && earmarkedFor !== allowEarmarkedJobId) continue;
    if (String(d.targetUserId ?? '') !== userId) continue;
    if (d.targetRole !== targetRole) continue;

    const validFromMs = parseStrictExpiryMs(d.validFrom);
    const validToMs = parseStrictExpiryMs(d.validTo);
    if (validFromMs === null || validToMs === null) continue;
    if (validFromMs > nowMs || validToMs <= nowMs) continue;

    const coverageCents = grossFeeCents;
    eligible.push({ candidate, coverageCents, validToMs });
  }

  if (eligible.length === 0) {
    return {
      promoId: null,
      promoRef: null,
      promoData: null,
      coverageCents: 0,
      netDueCents: grossFeeCents,
    };
  }

  eligible.sort((a, b) => {
    if (a.validToMs !== b.validToMs) return a.validToMs - b.validToMs;
    return a.candidate.id.localeCompare(b.candidate.id);
  });

  const best = eligible[0];

  return {
    promoId: best.candidate.id,
    promoRef: best.candidate.ref,
    promoData: best.candidate.data,
    coverageCents: best.coverageCents,
    netDueCents: grossFeeCents - best.coverageCents,
  };
}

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
  draftJobId?: string;
  craftId: string;
  activityType: JobActivityType;
  regionId: string;
  title: string;
  description: string;
  addressDetails?: string;
  budgetText?: string;
  deliveryFeeEgp?: number | null;
  purchaseCashTier?: PurchaseCashTier | null;
  lat?: number;
  lng?: number;
  idempotencyKey: string;
  nowIso?: string;
}

export interface SaveDraftJobInput {
  actor: JobActorIdentity | null | undefined;
  draftJobId?: string;
  craftId: string;
  activityType: JobActivityType;
  regionId: string;
  title: string;
  description: string;
  addressDetails?: string;
  budgetText?: string;
  deliveryFeeEgp?: number | null;
  purchaseCashTier?: PurchaseCashTier | null;
  lat?: number;
  lng?: number;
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
  addressDetails?: string;
  budgetText?: string;
  deliveryFeeEgp?: number;
  purchaseCashTier?: PurchaseCashTier;
  approximateDistanceMeters?: number;
  lat?: number;
  lng?: number;
  geohash5?: string;
  geohash6?: string;
  status: 'DRAFT' | 'OPEN' | 'MATCHED' | 'EXPIRED';
  customerGrossFee: number;
  providerGrossFee: number;
  openWindowMinutes: number;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface MatchReviewRecord {
  id: string;
  matchId: string;
  jobId: string;
  customerId: string;
  providerId: string;
  rating: number;
  comment: string;
  isHidden: boolean;
  moderationNote: string | null;
  createdAt: string;
}

export interface JobReservationRecord {
  id: string;
  jobId: string;
  customerId: string;
  status: 'ACTIVE' | 'CONSUMED' | 'RELEASED' | 'RECONCILIATION_REQUIRED';
  reservedAmountEgp: number;
  grossFeeEgp: number;
  promotionCreditId: string | null;
  promotionCoverageEgp: number;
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
   * Loads unexpired ACTIVE promotion IDs for `targetUid` using composite index #12
   * (`promotions(targetUserId ASC, status ASC, validTo ASC, __name__ ASC)`).
   *
   * - Filters `validTo > nowTs` directly in the index so >20 unswept expired ACTIVE records
   *   can NEVER starve valid promotions.
   * - Paginates deterministically up to 200 unexpired candidates via `startAfter`.
   * - NEVER swallows Firestore query/index/transient errors — errors propagate to
   *   `runWithContentionRetry` (retrying transient faults and failing closed otherwise).
   */
  private async loadCandidatePromoIds(targetUid: string, nowIso: string): Promise<string[]> {
    if (!targetUid || !VALID_ID_REGEX.test(targetUid)) return [];
    const nowTs = this.toTimestamp(nowIso);
    const ids: string[] = [];
    const seen = new Set<string>();
    const PAGE_SIZE = 50;
    const MAX_PAGES = 4;
    let cursorValidTo: unknown = undefined;
    let cursorDocId: string | null = null;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      let q = this.db
        .collection('promotions')
        .where('targetUserId', '==', targetUid)
        .where('status', '==', 'ACTIVE')
        .where('validTo', '>', nowTs)
        .orderBy('validTo', 'asc')
        .orderBy('__name__', 'asc');

      if (cursorDocId !== null && cursorValidTo !== undefined && typeof q.startAfter === 'function') {
        q = q.startAfter(cursorValidTo, cursorDocId);
      }

      const snap = await q.limit(PAGE_SIZE).get();
      for (const docSnap of snap.docs) {
        if (VALID_ID_REGEX.test(docSnap.id) && !seen.has(docSnap.id)) {
          seen.add(docSnap.id);
          ids.push(docSnap.id);
        }
      }

      if (snap.docs.length < PAGE_SIZE || typeof q.startAfter !== 'function') {
        break;
      }

      const lastDoc = snap.docs[snap.docs.length - 1];
      const lastData = lastDoc?.data();
      if (!lastDoc || !lastData || lastData.validTo === undefined) {
        break;
      }
      cursorValidTo = lastData.validTo;
      cursorDocId = lastDoc.id;
    }

    return ids;
  }

  /**
   * Loads active reservation document IDs for `customerId` (single-field index on `customerId`).
   * All returned reservation refs are authoritatively re-read via `tx.get()` inside the transaction
   * to prevent double-earmarking of a promotion across multiple OPEN jobs.
   */
  private async loadActiveCustomerReservationIds(customerId: string): Promise<string[]> {
    if (!customerId || !VALID_ID_REGEX.test(customerId)) return [];
    const PAGE_SIZE = 250;
    const ids: string[] = [];
    let cursorDocId: string | null = null;

    while (true) {
      let query = this.db
        .collection('job_reservations')
        .where('customerId', '==', customerId)
        .orderBy('__name__', 'asc');
      if (cursorDocId !== null) {
        if (typeof query.startAfter !== 'function') break;
        query = query.startAfter(cursorDocId);
      }
      query = query.limit(PAGE_SIZE);
      const snap = await query.get();
      const docs = snap.docs ?? [];
      if (docs.length === 0) break;

      for (const d of docs) {
        const data = d.data();
        if (data && data.status === 'ACTIVE' && VALID_ID_REGEX.test(d.id)) {
          ids.push(d.id);
        }
      }
      if (docs.length < PAGE_SIZE) break;
      const lastId = docs[docs.length - 1]?.id;
      if (!lastId || lastId === cursorDocId || typeof query.startAfter !== 'function') {
        break;
      }
      cursorDocId = lastId;
    }

    return ids;
  }

  private buildPromotionLookupFailure(
    err: unknown,
    context: 'publish' | 'accept'
  ): {
    ok: false;
    httpStatus: number;
    code: string;
    messageEn: string;
    messageAr: string;
  } {
    const classified = classifyFirestoreError(err);
    const errObj = (err && typeof err === 'object' ? err : {}) as {
      code?: unknown;
      message?: unknown;
    };
    const rawCode = String(errObj.code ?? '').toLowerCase();
    const rawMsg = String(errObj.message ?? err ?? '').toLowerCase();
    const isIndexOrPrecondition =
      rawCode === '9' ||
      rawCode === 'failed-precondition' ||
      rawCode === 'failed_precondition' ||
      rawMsg.includes('failed_precondition') ||
      rawMsg.includes('index');

    const actionEn = context === 'publish' ? 'publishing job' : 'accepting job';
    const actionAr = context === 'publish' ? 'نشر الطلب' : 'قبول الطلب';
    return {
      ok: false,
      httpStatus: classified.httpStatus >= 500 ? classified.httpStatus : 503,
      code: 'PROMOTION_LOOKUP_FAILED',
      messageEn: isIndexOrPrecondition
        ? `Unable to verify eligible promotions while ${actionEn} (required Firestore index/query precondition failed). No fees were charged.`
        : `Unable to verify eligible promotions while ${actionEn} (${classified.code}). Please retry; no fees were charged.`,
      messageAr: `تعذر التحقق من الأرصدة الترويجية المؤهلة أثناء ${actionAr}. لم يتم خصم أي رسوم، يرجى المحاولة مرة أخرى.`,
    };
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
    const draftJobIdRaw = clampString(input.draftJobId, 128);
    if (draftJobIdRaw && !VALID_ID_REGEX.test(draftJobIdRaw)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_JOB_ID',
        messageEn: 'Invalid draftJobId.',
        messageAr: 'معرف المسودة غير صالح.',
      };
    }

    const isWalkingCraft = isWalkingDeliveryCategory(craftId);
    let geohash5: string | undefined;
    let geohash6: string | undefined;
    let regionFallbackLat: number | undefined;
    let regionFallbackLng: number | undefined;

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
    } else if (isWalkingCraft) {
      // Walking Delivery strictly requires real GPS coordinates — NEVER fall back to region center.
      // When publishing a previously saved draft, we check inside the transaction if the draft
      // already holds real saved GPS coordinates; otherwise reject immediately before any writes.
      if (!draftJobIdRaw) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'WALKING_LOCATION_REQUIRED',
          messageEn: WALKING_DELIVERY_COPY.locationRequiredEn,
          messageAr: WALKING_DELIVERY_COPY.locationRequiredAr,
        };
      }
    } else {
      const regionSnap = await this.db.doc(`regions/${regionId}`).get();
      const rd = regionSnap.exists ? regionSnap.data() : undefined;
      const centerObj =
        rd?.center && typeof rd.center === 'object'
          ? (rd.center as Record<string, unknown>)
          : null;
      const docLat =
        typeof centerObj?.lat === 'number'
          ? centerObj.lat
          : typeof rd?.centerLat === 'number'
            ? rd.centerLat
            : undefined;
      const docLng =
        typeof centerObj?.lng === 'number'
          ? centerObj.lng
          : typeof rd?.centerLng === 'number'
            ? rd.centerLng
            : undefined;
      const fallbackSeedRegion = ADOPTED_REGIONS.find((r) => r.id === regionId);
      const fallbackLat =
        docLat !== undefined && Number.isFinite(docLat)
          ? docLat
          : fallbackSeedRegion?.center.lat;
      const fallbackLng =
        docLng !== undefined && Number.isFinite(docLng)
          ? docLng
          : fallbackSeedRegion?.center.lng;
      if (
        typeof fallbackLat === 'number' &&
        typeof fallbackLng === 'number' &&
        isValidCoordinate({ lat: fallbackLat, lng: fallbackLng })
      ) {
        regionFallbackLat = fallbackLat;
        regionFallbackLng = fallbackLng;
        // When publishing a saved craft draft without explicit coordinates, do NOT overwrite
        // persisted draft GPS with region center — defer to the transaction so saved draft GPS wins.
        if (!draftJobIdRaw) {
          lat = fallbackLat;
          lng = fallbackLng;
          geohash5 = encodeGeohash(lat, lng, 5);
          geohash6 = encodeGeohash(lat, lng, 6);
        }
      }
    }

    const addressDetails = clampString(input.addressDetails, 240) || undefined;

    // Canonical payload digest so duplicate key with altered payload returns 409
    const payloadHash = shortSha256(
      JSON.stringify({
        customerId,
        draftJobId: draftJobIdRaw || null,
        craftId,
        activityType: input.activityType,
        regionId,
        title,
        description,
        addressDetails: addressDetails ?? null,
        budgetText: budgetText ?? null,
        deliveryFeeEgp: input.deliveryFeeEgp ?? null,
        purchaseCashTier: input.purchaseCashTier ?? null,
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
    const catLockRef = this.db.doc(`category_deletion_locks/${craftId}`);
    const tombRef = this.db.doc('platform_settings/category_tombstones');
    const settingsRef = this.db.doc('platform_settings/global');
    const walkingSettingsRef = this.db.doc(WALKING_DELIVERY_SETTINGS_DOC_PATH);

    const actKey = input.activityType.toLowerCase();
    const custCatFeeRef = this.db.doc(`fee_configs/fee_customer_category_override_${craftId}_all`);
    const custActFeeRef = this.db.doc(`fee_configs/fee_customer_activity_default_all_${actKey}`);
    const custGenFeeRef = this.db.doc('fee_configs/fee_customer_general_default_all_all');
    const provCatFeeRef = this.db.doc(`fee_configs/fee_provider_category_override_${craftId}_all`);
    const provActFeeRef = this.db.doc(`fee_configs/fee_provider_activity_default_all_${actKey}`);
    const provGenFeeRef = this.db.doc('fee_configs/fee_provider_general_default_all_all');

    const newJobId = draftJobIdRaw || generateId('job');
    const newJobRef = this.db.doc(`jobs/${newJobId}`);
    const newReservationRef = this.db.doc(`job_reservations/${newJobId}`);
    const auditRef = this.db.doc(`audit_logs/aud_jobpub_${newJobId}`);

    let failureStage: 'lookup' | 'transaction' = 'lookup';
    try {
      const retryRes = await runWithContentionRetry(
        async () => {
          // Pre-transaction authoritative lookup (re-executed on every contention retry;
          // every candidate promotion and active reservation is re-read via tx.get() inside runTransaction).
          failureStage = 'lookup';
          const [customerPromoIds, activeResvIds] = await Promise.all([
            this.loadCandidatePromoIds(customerId, nowIso),
            this.loadActiveCustomerReservationIds(customerId),
          ]);
          const customerPromoRefs = customerPromoIds.map((id) => ({
            id,
            ref: this.db.doc(`promotions/${id}`),
          }));
          const activeResvRefs = activeResvIds.map((id) => ({
            id,
            ref: this.db.doc(`job_reservations/${id}`),
          }));

          failureStage = 'transaction';
          return this.db.runTransaction(async (tx) => {
            // Phase 1: ALL reads before ANY writes
            const [
              idemSnap,
              userSnap,
              privateSnap,
              walletSnap,
              categorySnap,
              catLockSnap,
              tombSnap,
              settingsSnap,
              walkingSettingsSnap,
              custCatFeeSnap,
              custActFeeSnap,
              custGenFeeSnap,
              provCatFeeSnap,
              provActFeeSnap,
              provGenFeeSnap,
              existingTargetJobSnap,
              ...promoAndResvSnaps
            ] = await Promise.all([
              tx.get(idemRef),
              tx.get(userRef),
              tx.get(privateRef),
              tx.get(walletRef),
              tx.get(categoryRef),
              tx.get(catLockRef),
              tx.get(tombRef),
              tx.get(settingsRef),
              tx.get(walkingSettingsRef),
              tx.get(custCatFeeRef),
              tx.get(custActFeeRef),
              tx.get(custGenFeeRef),
              tx.get(provCatFeeRef),
              tx.get(provActFeeRef),
              tx.get(provGenFeeRef),
              draftJobIdRaw ? tx.get(newJobRef) : Promise.resolve(null),
              ...customerPromoRefs.map((entry) => tx.get(entry.ref)),
              ...activeResvRefs.map((entry) => tx.get(entry.ref)),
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
              return buildInactiveAccountRejection(
                userData.accountStatus,
                'publish new jobs',
                'نشر طلبات جديدة'
              );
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

            if (draftJobIdRaw) {
              if (!existingTargetJobSnap || !existingTargetJobSnap.exists || !existingTargetJobSnap.data()) {
                return {
                  ok: false as const,
                  httpStatus: 404,
                  code: 'JOB_NOT_FOUND',
                  messageEn: `Draft job "${draftJobIdRaw}" was not found.`,
                  messageAr: 'مسودة الطلب غير موجودة.',
                };
              }
              const draftData = existingTargetJobSnap.data()!;
              if (String(draftData.customerId ?? '') !== customerId) {
                return {
                  ok: false as const,
                  httpStatus: 403,
                  code: 'FORBIDDEN_JOB_ACCESS',
                  messageEn: 'You can only publish your own draft jobs.',
                  messageAr: 'لا يمكنك نشر مسودة طلب تخص مستخدماً آخر.',
                };
              }
              if (draftData.status !== 'DRAFT') {
                return {
                  ok: false as const,
                  httpStatus: 409,
                  code: 'JOB_NOT_DRAFT',
                  messageEn: `Job "${draftJobIdRaw}" is already ${String(draftData.status)} and cannot be republished as a draft.`,
                  messageAr: 'هذا الطلب لم يعد في حالة مسودة.',
                };
              }
            }

            // Validate deletion lock, category existence, active state, and activity compatibility
            const catLockData = catLockSnap.exists ? catLockSnap.data() : undefined;
            if (
              catLockData &&
              catLockData.status === 'DELETING' &&
              Number(catLockData.expiresAtEpochMs ?? 0) > Date.now()
            ) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'CATEGORY_DELETION_IN_PROGRESS',
                messageEn: `Category "${craftId}" is currently undergoing deletion verification.`,
                messageAr: 'الفئة المختارة قيد التحقق للحذف حالياً ولا يمكن نشر طلبات عليها.',
              };
            }

            const seedDefaults = createInitialMarketplaceState(nowIso);
            const rawTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
            const deletedCatIds = Array.isArray(rawTombDeleted)
              ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
              : [];
            const resolvedCategory = resolveEffectiveCategoryFromSnap({
              categoryId: craftId,
              categorySnap,
              deletedIds: deletedCatIds,
              seedCategories: seedDefaults.categories,
            });
            if (!resolvedCategory) {
              return {
                ok: false as const,
                httpStatus: 404,
                code: 'CATEGORY_NOT_FOUND',
                messageEn: `Category "${craftId}" was not found or was removed.`,
                messageAr: 'الفئة المختارة غير موجودة أو تم حذفها.',
              };
            }
            if (!resolvedCategory.isActive) {
              return {
                ok: false as const,
                httpStatus: 400,
                code: 'CATEGORY_INACTIVE',
                messageEn: `Category "${craftId}" is currently inactive and cannot accept new jobs.`,
                messageAr: 'هذه الفئة معطلة حالياً ولا تقبل طلبات جديدة.',
              };
            }
            const walkingSettings = normalizeWalkingDeliverySettings(
              walkingSettingsSnap.exists ? walkingSettingsSnap.data() ?? undefined : undefined
            );
            const isWalkingJob = isWalkingDeliveryCategory(craftId);
            let validatedDeliveryFee: number | undefined;
            let validatedPurchaseCashTier: PurchaseCashTier | undefined;
            let effectiveLat = lat;
            let effectiveLng = lng;
            let effectiveGeohash5 = geohash5;
            let effectiveGeohash6 = geohash6;

            const existingDraftData =
              existingTargetJobSnap?.exists && existingTargetJobSnap.data()
                ? existingTargetJobSnap.data()!
                : undefined;

            // Preserve valid saved GPS coordinates on persisted drafts when request omits lat/lng
            if (
              (effectiveLat === undefined || effectiveLng === undefined) &&
              existingDraftData &&
              typeof existingDraftData.lat === 'number' &&
              typeof existingDraftData.lng === 'number' &&
              isValidCoordinate({ lat: existingDraftData.lat, lng: existingDraftData.lng })
            ) {
              effectiveLat = existingDraftData.lat;
              effectiveLng = existingDraftData.lng;
              effectiveGeohash5 = encodeGeohash(effectiveLat, effectiveLng, 5);
              effectiveGeohash6 = encodeGeohash(effectiveLat, effectiveLng, 6);
            }

            if (isWalkingJob) {
              if (!walkingSettings.enabled) {
                return {
                  ok: false as const,
                  httpStatus: 403,
                  code: 'WALKING_DELIVERY_DISABLED',
                  messageEn: WALKING_DELIVERY_COPY.disabledEn,
                  messageAr: WALKING_DELIVERY_COPY.disabledAr,
                };
              }
              // Never silently fall back to draft values when caller explicitly supplied null/invalid values
              const rawDeliveryFee =
                input.deliveryFeeEgp !== undefined
                  ? input.deliveryFeeEgp
                  : existingDraftData?.deliveryFeeEgp;
              const rawCashTier =
                input.purchaseCashTier !== undefined
                  ? input.purchaseCashTier
                  : existingDraftData?.purchaseCashTier;
              const walkCheck = validateWalkingDeliveryJobFields({
                deliveryFeeEgp: rawDeliveryFee,
                purchaseCashTier: rawCashTier,
                settings: walkingSettings,
              });
              if (!walkCheck.ok) {
                return {
                  ok: false as const,
                  httpStatus: 400,
                  code: walkCheck.code,
                  messageEn: walkCheck.messageEn,
                  messageAr: walkCheck.messageAr,
                };
              }
              if (
                effectiveLat === undefined ||
                effectiveLng === undefined ||
                !isValidCoordinate({ lat: effectiveLat, lng: effectiveLng })
              ) {
                return {
                  ok: false as const,
                  httpStatus: 400,
                  code: 'WALKING_LOCATION_REQUIRED',
                  messageEn: WALKING_DELIVERY_COPY.locationRequiredEn,
                  messageAr: WALKING_DELIVERY_COPY.locationRequiredAr,
                };
              }
              validatedDeliveryFee = walkCheck.deliveryFeeEgp;
              validatedPurchaseCashTier = walkCheck.purchaseCashTier;
            } else if (
              (effectiveLat === undefined || effectiveLng === undefined) &&
              regionFallbackLat !== undefined &&
              regionFallbackLng !== undefined
            ) {
              effectiveLat = regionFallbackLat;
              effectiveLng = regionFallbackLng;
              effectiveGeohash5 = encodeGeohash(effectiveLat, effectiveLng, 5);
              effectiveGeohash6 = encodeGeohash(effectiveLat, effectiveLng, 6);
            }

            if (
              !isJobActivityAllowedForCategory(
                input.activityType,
                resolvedCategory.activityApplicability
              )
            ) {
              return {
                ok: false as const,
                httpStatus: 400,
                code: 'CATEGORY_ACTIVITY_MISMATCH',
                messageEn: `Category "${resolvedCategory.nameEn}" does not support "${input.activityType}".`,
                messageAr: `الفئة المختارة (${resolvedCategory.nameAr}) لا تدعم نوع النشاط المطلوب.`,
              };
            }

            // Phase 1B (still BEFORE any writes): read parent category & parent fee overrides if applicable
            const parentId = resolvedCategory.parentId;
            const [parentCatSnap, parentLockSnap, custParentFeeSnap, provParentFeeSnap] = parentId
              ? await Promise.all([
                  tx.get(this.db.doc(`categories/${parentId}`)),
                  tx.get(this.db.doc(`category_deletion_locks/${parentId}`)),
                  tx.get(this.db.doc(`fee_configs/fee_customer_parent_override_${parentId}_all`)),
                  tx.get(this.db.doc(`fee_configs/fee_provider_parent_override_${parentId}_all`)),
                ])
              : [null, null, null, null];

            const parentLockData = parentLockSnap?.exists ? parentLockSnap.data() : undefined;
            if (
              parentLockData &&
              parentLockData.status === 'DELETING' &&
              Number(parentLockData.expiresAtEpochMs ?? 0) > Date.now()
            ) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'CATEGORY_DELETION_IN_PROGRESS',
                messageEn: `Parent category "${parentId}" is currently undergoing deletion verification.`,
                messageAr: 'الفئة الأم المختارة قيد التحقق للحذف حالياً.',
              };
            }

            const resolvedParentCategory = parentId
              ? resolveEffectiveCategoryFromSnap({
                  categoryId: parentId,
                  categorySnap: parentCatSnap,
                  deletedIds: deletedCatIds,
                  seedCategories: seedDefaults.categories,
                })
              : null;

            // Resolve authoritative server-side fees & open window (NEVER trust client)
            const settings = settingsSnap.exists ? settingsSnap.data() ?? {} : {};
            const settingsCustFee = Number.isFinite(Number(settings.defaultCustomerFeeEgp))
              ? Number(settings.defaultCustomerFeeEgp)
              : DEFAULT_CUSTOMER_FEE_EGP;
            const settingsProvFee = Number.isFinite(Number(settings.defaultProviderFeeEgp))
              ? Number(settings.defaultProviderFeeEgp)
              : DEFAULT_PROVIDER_FEE_EGP;
            const settingsCommercialFee = Number.isFinite(Number(settings.defaultCommercialFeeEgp))
              ? Number(settings.defaultCommercialFeeEgp)
              : DEFAULT_COMMERCIAL_FEE_EGP;
            const openWindowDefaultRaw = Number(
              settings.jobOpenWindowMinutes ?? DEFAULT_OPEN_WINDOW_MINUTES
            );
            const maxOpenWindowRaw = Number(
              settings.maxOpenWindowMinutes ?? seedDefaults.settings.maxOpenWindowMinutes
            );
            const resolvedPlatformSettings: PlatformSettings = {
              ...seedDefaults.settings,
              jobOpenWindowMinutes:
                Number.isFinite(openWindowDefaultRaw) &&
                openWindowDefaultRaw >= 1 &&
                openWindowDefaultRaw <= 1440
                  ? Math.round(openWindowDefaultRaw)
                  : DEFAULT_OPEN_WINDOW_MINUTES,
              maxOpenWindowMinutes:
                Number.isFinite(maxOpenWindowRaw) &&
                maxOpenWindowRaw >= 5 &&
                maxOpenWindowRaw <= 1440
                  ? Math.round(maxOpenWindowRaw)
                  : seedDefaults.settings.maxOpenWindowMinutes,
              defaultCustomerFeeEgp: settingsCustFee,
              defaultProviderFeeEgp: settingsProvFee,
              defaultCommercialFeeEgp: settingsCommercialFee,
            };

            const feeConfigs: MatchFeeConfig[] = [];
            const pushFeeSnap = (
              snap: { exists: boolean; id?: string; data(): Record<string, unknown> | undefined } | null,
              fallbackId: string
            ) => {
              if (!snap || !snap.exists) return;
              const fd = snap.data();
              if (!fd || fd.deleted === true) return;
              const amt = Number(fd.amountEgp);
              if (!Number.isFinite(amt) || amt < 0 || amt > 10_000) return;
              feeConfigs.push({
                id: typeof fd.id === 'string' && fd.id ? fd.id : snap.id || fallbackId,
                side: fd.side === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER',
                scope:
                  fd.scope === 'CATEGORY_OVERRIDE' ||
                  fd.scope === 'PARENT_OVERRIDE' ||
                  fd.scope === 'ACTIVITY_DEFAULT'
                    ? fd.scope
                    : 'GENERAL_DEFAULT',
                categoryId: typeof fd.categoryId === 'string' ? fd.categoryId : null,
                activityType:
                  fd.activityType === 'SERVICES' || fd.activityType === 'PRODUCTS_AND_GOODS'
                    ? fd.activityType
                    : null,
                amountEgp: amt,
                updatedAt: nowIso,
              });
            };

            pushFeeSnap(custCatFeeSnap, `fee_customer_category_override_${craftId}_all`);
            pushFeeSnap(custParentFeeSnap, `fee_customer_parent_override_${parentId ?? 'none'}_all`);
            pushFeeSnap(custActFeeSnap, `fee_customer_activity_default_all_${actKey}`);
            pushFeeSnap(custGenFeeSnap, 'fee_customer_general_default_all_all');
            pushFeeSnap(provCatFeeSnap, `fee_provider_category_override_${craftId}_all`);
            pushFeeSnap(provParentFeeSnap, `fee_provider_parent_override_${parentId ?? 'none'}_all`);
            pushFeeSnap(provActFeeSnap, `fee_provider_activity_default_all_${actKey}`);
            pushFeeSnap(provGenFeeSnap, 'fee_provider_general_default_all_all');

            if (
              !settingsSnap.exists &&
              !custCatFeeSnap.exists &&
              !custActFeeSnap.exists &&
              !custGenFeeSnap.exists
            ) {
              for (const fc of seedDefaults.feeConfigs) {
                if (
                  fc.side === 'CUSTOMER' &&
                  fc.scope === 'CATEGORY_OVERRIDE' &&
                  fc.categoryId === craftId
                ) {
                  feeConfigs.push(fc);
                }
              }
            }
            if (
              !settingsSnap.exists &&
              !provCatFeeSnap.exists &&
              !provActFeeSnap.exists &&
              !provGenFeeSnap.exists
            ) {
              for (const fc of seedDefaults.feeConfigs) {
                if (
                  fc.side === 'PROVIDER' &&
                  fc.scope === 'CATEGORY_OVERRIDE' &&
                  fc.categoryId === craftId
                ) {
                  feeConfigs.push(fc);
                }
              }
            }

            const resolvedCustomerFee = resolveMatchFee({
              side: 'CUSTOMER',
              category: resolvedCategory,
              parentCategory: resolvedParentCategory,
              activityType: input.activityType,
              feeConfigs,
              settings: resolvedPlatformSettings,
              walkingDeliverySettings: walkingSettings,
            });
            const resolvedProviderFee = resolveMatchFee({
              side: 'PROVIDER',
              category: resolvedCategory,
              parentCategory: resolvedParentCategory,
              activityType: input.activityType,
              feeConfigs,
              settings: resolvedPlatformSettings,
              walkingDeliverySettings: walkingSettings,
            });
            const resolvedOpenWindow = resolveJobOpenWindow({
              category: resolvedCategory,
              parentCategory: resolvedParentCategory,
              settings: resolvedPlatformSettings,
              walkingDeliverySettings: walkingSettings,
            });

            const customerFeeCents = toCents(resolvedCustomerFee.amountEgp);
            const providerFeeCents = toCents(resolvedProviderFee.amountEgp);
            const customerGrossFee = fromCents(customerFeeCents);
            const providerGrossFee = fromCents(providerFeeCents);
            const openWindowMinutes = resolvedOpenWindow.minutes;

            // Evaluate publish-time customer promotion & earmark (matching engine.ts publishDraftJob)
            const customerPromoCandidates: CandidatePromotionSnapshot[] = [];
            for (let i = 0; i < customerPromoRefs.length; i += 1) {
              const snap = promoAndResvSnaps[i];
              if (snap?.exists && snap.data()) {
                customerPromoCandidates.push({
                  id: customerPromoRefs[i].id,
                  ref: customerPromoRefs[i].ref,
                  data: snap.data()!,
                });
              }
            }

            const earmarkedPromoIds = new Set<string>();
            for (let i = 0; i < activeResvRefs.length; i += 1) {
              const snap = promoAndResvSnaps[customerPromoRefs.length + i];
              const rd = snap?.exists ? snap.data() : undefined;
              if (
                rd &&
                rd.status === 'ACTIVE' &&
                String(rd.customerId ?? '') === customerId &&
                typeof rd.promotionCreditId === 'string' &&
                rd.promotionCreditId.trim()
              ) {
                earmarkedPromoIds.add(rd.promotionCreditId.trim());
              }
            }

            const customerPromo = selectBestPromotionInPiastres({
              candidates: customerPromoCandidates,
              userId: customerId,
              targetRole: 'CUSTOMER',
              grossFeeCents: customerFeeCents,
              nowMs,
              excludePromoIds: earmarkedPromoIds,
            });
            const promoCoverageCents = customerPromo.coverageCents;
            const netReserveCents = customerPromo.netDueCents;
            const promoCoverageEgp = fromPiastresStrict(promoCoverageCents);
            const reservedAmountEgp = fromPiastresStrict(netReserveCents);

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

            if (prevAvailableCents < netReserveCents) {
              return {
                ok: false as const,
                httpStatus: 400,
                code: 'INSUFFICIENT_BALANCE',
                messageEn: `Insufficient available balance (${fromCents(prevAvailableCents)} EGP) to reserve Match Fee (${reservedAmountEgp} EGP).`,
                messageAr: `الرصيد المتاح (${fromCents(prevAvailableCents)} ج.م) غير كافٍ لحجز رسوم المطابقة (${reservedAmountEgp} ج.م).`,
              };
            }

            const nextBookCents = prevBookCents;
            const nextReservedCents = prevReservedCents + netReserveCents;
            const nextAvailableCents = prevAvailableCents - netReserveCents;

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
              createdAt:
                existingTargetJobSnap?.exists && existingTargetJobSnap.data()?.createdAt
                  ? existingTargetJobSnap.data()!.createdAt
                  : this.toTimestamp(nowIso),
              updatedAt: this.toTimestamp(nowIso),
            };
            if (addressDetails) jobDoc.addressDetails = addressDetails;
            if (!isWalkingJob && budgetText) jobDoc.budgetText = budgetText;
            if (isWalkingJob && validatedDeliveryFee !== undefined && validatedPurchaseCashTier) {
              jobDoc.deliveryFeeEgp = validatedDeliveryFee;
              jobDoc.purchaseCashTier = validatedPurchaseCashTier;
            }
            if (effectiveLat !== undefined && effectiveLng !== undefined) {
              jobDoc.lat = effectiveLat;
              jobDoc.lng = effectiveLng;
              if (effectiveGeohash5) jobDoc.geohash5 = effectiveGeohash5;
              if (effectiveGeohash6) jobDoc.geohash6 = effectiveGeohash6;
            }

            const reservationDoc: Record<string, unknown> = {
              id: newJobId,
              jobId: newJobId,
              customerId,
              status: 'ACTIVE',
              reservedAmountEgp,
              grossFeeEgp: customerGrossFee,
              promotionCreditId: customerPromo.promoId,
              promotionCoverageEgp: promoCoverageEgp,
              idempotencyKey,
              createdAt: this.toTimestamp(nowIso),
              updatedAt: this.toTimestamp(nowIso),
            };

            // Phase 2: Atomic writes
            // Writing walletRef even when netReserveCents === 0 serializes concurrent publishJob calls
            // for the same customer so a single promotion can NEVER be double-earmarked.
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

            // Earmark the selected customer promotion inside the transaction (keeping status: 'ACTIVE')
            // so even internal Firestore SDK transaction retries see the latest earmarkedJobId via tx.get().
            if (customerPromo.promoRef && customerPromo.promoId) {
              tx.set(
                customerPromo.promoRef,
                {
                  earmarkedJobId: newJobId,
                  updatedAt: this.toTimestamp(nowIso),
                },
                { merge: true }
              );
            }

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
              summary: `Customer ${customerId} published OPEN job ${newJobId} (craft=${craftId}, grossFee=${customerGrossFee} EGP, promoCoverage=${promoCoverageEgp} EGP, reservedFee=${reservedAmountEgp} EGP, providerFee=${providerGrossFee} EGP, window=${openWindowMinutes}m).`,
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
              addressDetails,
              budgetText: isWalkingJob ? undefined : budgetText,
              ...(isWalkingJob && validatedDeliveryFee !== undefined && validatedPurchaseCashTier
                ? {
                    deliveryFeeEgp: validatedDeliveryFee,
                    purchaseCashTier: validatedPurchaseCashTier,
                  }
                : {}),
              lat: effectiveLat,
              lng: effectiveLng,
              geohash5: effectiveGeohash5,
              geohash6: effectiveGeohash6,
              status: 'OPEN',
              customerGrossFee,
              providerGrossFee,
              openWindowMinutes,
              expiresAt: expiresAtIso,
              createdAt:
                existingTargetJobSnap?.exists && existingTargetJobSnap.data()?.createdAt
                  ? toIsoString(existingTargetJobSnap.data()!.createdAt, nowIso)
                  : nowIso,
              updatedAt: nowIso,
            };

            const reservationSummary: JobReservationRecord = {
              id: newJobId,
              jobId: newJobId,
              customerId,
              status: 'ACTIVE',
              reservedAmountEgp,
              grossFeeEgp: customerGrossFee,
              promotionCreditId: customerPromo.promoId,
              promotionCoverageEgp: promoCoverageEgp,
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
          });
        },
        { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
      );

      return retryRes.value;
    } catch (err) {
      if (failureStage === 'lookup') {
        return this.buildPromotionLookupFailure(err, 'publish');
      }
      throw err;
    }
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

          const earmarkedPromoId =
            resvSnap.exists &&
            resvSnap.data() &&
            typeof resvSnap.data()!.promotionCreditId === 'string' &&
            VALID_ID_REGEX.test(String(resvSnap.data()!.promotionCreditId).trim())
              ? String(resvSnap.data()!.promotionCreditId).trim()
              : null;
          const promoRef = earmarkedPromoId ? this.db.doc(`promotions/${earmarkedPromoId}`) : undefined;
          const promoSnap = promoRef ? await tx.get(promoRef) : undefined;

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
            promoRef,
            promoSnap,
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

          const earmarkedPromoId =
            resvSnap.exists &&
            resvSnap.data() &&
            typeof resvSnap.data()!.promotionCreditId === 'string' &&
            VALID_ID_REGEX.test(String(resvSnap.data()!.promotionCreditId).trim())
              ? String(resvSnap.data()!.promotionCreditId).trim()
              : null;
          const promoRef = earmarkedPromoId ? this.db.doc(`promotions/${earmarkedPromoId}`) : undefined;
          const promoSnap = promoRef ? await tx.get(promoRef) : undefined;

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
            promoRef,
            promoSnap,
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
   * Atomic First-Valid-Accept matching guard (P1-05 + P1-06 hardened).
   * Enforces authoritatively inside the Firestore transaction:
   * - Verified Firebase Auth email (`emailVerified === true`)
   * - Active, KYC-approved, available (`isAvailable === true`) PROVIDER profile
   * - Self-match prohibition, job OPEN & unexpired check
   * - Craft, activityType, workRegionIds, valid coordinates & Haversine distance <= customMatchRadiusMeters
   * - Authoritative promotion selection and atomic consumption in integer piastres
   * - Exact Match Fee, reservation consumption, wallet invariants, and double-entry ledgers
   */
  async acceptJobForMatch(params: {
    provider: JobActorIdentity | null | undefined;
    jobId: string;
    liveLat?: number;
    liveLng?: number;
    liveGpsCapturedAtMs?: unknown;
    nowIso?: string;
  }): Promise<
    JobServiceResult<{
      matchId: string;
      jobId: string;
      customerId: string;
      providerId: string;
      customerFee: number;
      providerFee: number;
      customerCoverage: number;
      providerCoverage: number;
      customerNetFee: number;
      providerNetFee: number;
      customerPromotionId: string | null;
      providerPromotionId: string | null;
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

    if (params.provider.emailVerified !== true) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_NOT_VERIFIED',
        messageEn: 'A verified email address is required to accept jobs.',
        messageAr: 'يجب توثيق البريد الإلكتروني قبل قبول الطلبات.',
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

    let hasValidLiveCoords = false;
    let liveLatNum: number | undefined;
    let liveLngNum: number | undefined;
    if (params.liveLat !== undefined || params.liveLng !== undefined) {
      if (
        typeof params.liveLat !== 'number' ||
        typeof params.liveLng !== 'number' ||
        !isValidCoordinate({ lat: params.liveLat, lng: params.liveLng })
      ) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'INVALID_LIVE_COORDINATES',
          messageEn: 'Provided live GPS coordinates are invalid.',
          messageAr: 'إحداثيات الموقع اللحظي (GPS) غير صالحة.',
        };
      }
      hasValidLiveCoords = true;
      liveLatNum = params.liveLat;
      liveLngNum = params.liveLng;
    }

    const jobRef = this.db.doc(`jobs/${jobId}`);
    const resvRef = this.db.doc(`job_reservations/${jobId}`);
    const matchRef = this.db.doc(`matches/${jobId}`);
    const providerRef = this.db.doc(`users/${providerId}`);
    const providerPrivateRef = this.db.doc(`users/${providerId}/private/info`);
    const providerWalletRef = this.db.doc(`wallets/${providerId}`);
    const providerCounterShardId = pickShardId(DEFAULT_PROVIDER_SHARD_COUNT, jobId);
    const providerCounterShardRef = this.db.doc(
      `users/${providerId}/counter_shards/${providerCounterShardId}`
    );
    const settingsRef = this.db.doc('platform_settings/global');
    const walkingSettingsRef = this.db.doc(WALKING_DELIVERY_SETTINGS_DOC_PATH);

    let failureStage: 'lookup' | 'transaction' = 'lookup';
    try {
      const retryRes = await runWithContentionRetry(
        async () => {
          // Pre-transaction candidate promotion & active reservation lookup (re-fetched on every
          // contention retry; NEVER silently swallows errors; every candidate doc is re-read via
          // tx.get() inside runTransaction).
          failureStage = 'lookup';
          const peekJobSnap = await jobRef.get();
          const peekedCustomerId =
            peekJobSnap.exists && peekJobSnap.data()
              ? clampString(peekJobSnap.data()!.customerId, 128)
              : '';

          const [providerPromoIds, customerPromoIds, customerActiveResvIds] = await Promise.all([
            this.loadCandidatePromoIds(providerId, nowIso),
            peekedCustomerId && peekedCustomerId !== providerId
              ? this.loadCandidatePromoIds(peekedCustomerId, nowIso)
              : Promise.resolve([]),
            peekedCustomerId && peekedCustomerId !== providerId
              ? this.loadActiveCustomerReservationIds(peekedCustomerId)
              : Promise.resolve([]),
          ]);

          const providerPromoRefs = providerPromoIds.map((id) => ({
            id,
            ref: this.db.doc(`promotions/${id}`),
          }));
          const customerPromoRefs = customerPromoIds.map((id) => ({
            id,
            ref: this.db.doc(`promotions/${id}`),
          }));
          const otherCustomerResvRefs = customerActiveResvIds
            .filter((id) => id !== jobId)
            .map((id) => ({
              id,
              ref: this.db.doc(`job_reservations/${id}`),
            }));

          failureStage = 'transaction';
          return this.db.runTransaction(async (tx) => {
          // Phase 1: ALL reads strictly before ANY writes
          const [
            jobSnap,
            resvSnap,
            matchSnap,
            providerSnap,
            providerPrivateSnap,
            providerWalletSnap,
            providerCounterShardSnap,
            settingsSnap,
            walkingSettingsSnap,
          ] = await Promise.all([
            tx.get(jobRef),
            tx.get(resvRef),
            tx.get(matchRef),
            tx.get(providerRef),
            tx.get(providerPrivateRef),
            tx.get(providerWalletRef),
            tx.get(providerCounterShardRef),
            tx.get(settingsRef),
            tx.get(walkingSettingsRef),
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

          if (pd.isAvailable !== true) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'PROVIDER_UNAVAILABLE',
              messageEn: 'Provider must be available/online to accept jobs.',
              messageAr: 'يجب تفعيل حالة التوفر لاستقبال وقبول الطلبات.',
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

          // P1-06A: Authoritative craft & activity compatibility
          const pPriv = providerPrivateSnap.exists ? providerPrivateSnap.data() ?? {} : {};
          const craftId = clampString(jd.craftId, 128);
          const primaryCategoryId =
            clampString(pPriv.primaryCategoryId, 128) || clampString(pd.primaryCategoryId, 128);
          const secondaryCategoryIds =
            Array.isArray(pPriv.secondaryCategoryIds)
              ? normalizeStringArray(pPriv.secondaryCategoryIds)
              : normalizeStringArray(pd.secondaryCategoryIds);

          const hasCraftMatch =
            Boolean(craftId) &&
            Boolean(primaryCategoryId) &&
            (primaryCategoryId === craftId || secondaryCategoryIds.includes(craftId));

          if (!hasCraftMatch) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'PROVIDER_CRAFT_MISMATCH',
              messageEn: 'This job craft/category is outside your approved provider specialties.',
              messageAr: 'هذا الطلب خارج التخصصات المعتمدة لحسابك.',
            };
          }

          const jobActivityType: JobActivityType | null =
            jd.activityType === 'PRODUCTS_AND_GOODS'
              ? 'PRODUCTS_AND_GOODS'
              : jd.activityType === 'SERVICES'
              ? 'SERVICES'
              : null;
          const providerActivityType: ActivityType | null =
            pd.activityType === 'SERVICES' ||
            pd.activityType === 'PRODUCTS_AND_GOODS' ||
            pd.activityType === 'BOTH'
              ? pd.activityType
              : null;

          if (
            !jobActivityType ||
            !providerActivityType ||
            !isActivityCompatible(providerActivityType, jobActivityType)
          ) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'PROVIDER_ACTIVITY_MISMATCH',
              messageEn: 'Your provider activity type is not compatible with this job.',
              messageAr: 'نوع نشاط حسابك غير متوافق مع نوع هذا الطلب.',
            };
          }

          // P1-06B: Authoritative region, coordinate validity & Haversine geodesic distance
          const walkingSettings = normalizeWalkingDeliverySettings(
            walkingSettingsSnap.exists ? walkingSettingsSnap.data() ?? undefined : undefined
          );
          const isWalkingJob = isWalkingDeliveryCategory(craftId);

          const jobRegionId = clampString(jd.regionId, 128);
          const workRegionIds =
            Array.isArray(pPriv.workRegionIds)
              ? normalizeStringArray(pPriv.workRegionIds)
              : normalizeStringArray(pd.workRegionIds);

          // Walking Delivery uses real-time geodesic proximity across administrative boundaries;
          // standard trade categories remain bound to approved workRegionIds.
          if (!isWalkingJob && (!jobRegionId || !workRegionIds.includes(jobRegionId))) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'PROVIDER_REGION_MISMATCH',
              messageEn: 'This job is outside your approved service regions.',
              messageAr: 'هذا الطلب خارج مناطق عملك المعتمدة.',
            };
          }

          const jobLat = jd.lat;
          const jobLng = jd.lng;
          const provLat = pd.lat;
          const provLng = pd.lng;

          if (
            typeof jobLat !== 'number' ||
            typeof jobLng !== 'number' ||
            !isValidCoordinate({ lat: jobLat, lng: jobLng })
          ) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'INVALID_MATCH_COORDINATES',
              messageEn:
                'Valid geographic coordinates for the job are required to verify match eligibility.',
              messageAr: 'يلزم توفر إحداثيات موقع صالحة للطلب للتحقق من أهلية المطابقة.',
            };
          }

          if (isWalkingJob) {
            if (!hasValidLiveCoords || liveLatNum === undefined || liveLngNum === undefined) {
              return {
                ok: false as const,
                httpStatus: 400,
                code: 'WALKING_LIVE_GPS_REQUIRED',
                messageEn: WALKING_DELIVERY_COPY.liveGpsRequiredEn,
                messageAr: WALKING_DELIVERY_COPY.liveGpsRequiredAr,
              };
            }
            const capturedAtMs = params.liveGpsCapturedAtMs;
            if (
              typeof capturedAtMs !== 'number' ||
              !Number.isFinite(capturedAtMs) ||
              nowMs - capturedAtMs > WALKING_DELIVERY_GPS_LIMITS.maxAgeMs ||
              capturedAtMs - nowMs > WALKING_DELIVERY_GPS_LIMITS.maxFutureSkewMs
            ) {
              return {
                ok: false as const,
                httpStatus: 400,
                code: 'WALKING_GPS_STALE',
                messageEn: WALKING_DELIVERY_COPY.gpsStaleEn,
                messageAr: WALKING_DELIVERY_COPY.gpsStaleAr,
              };
            }
          } else if (
            typeof provLat !== 'number' ||
            typeof provLng !== 'number' ||
            !isValidCoordinate({ lat: provLat, lng: provLng })
          ) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'INVALID_MATCH_COORDINATES',
              messageEn:
                'Valid geographic coordinates for both the job and provider are required to verify match eligibility.',
              messageAr: 'يلزم توفر إحداثيات موقع صالحة لكل من الطلب ومقدم الخدمة للتحقق من أهلية المطابقة.',
            };
          }

          let providerRadiusMeters = MAX_MATCH_RADIUS_METERS;
          if (pd.customMatchRadiusMeters !== undefined && pd.customMatchRadiusMeters !== null) {
            if (
              typeof pd.customMatchRadiusMeters !== 'number' ||
              !Number.isFinite(pd.customMatchRadiusMeters) ||
              pd.customMatchRadiusMeters <= 0
            ) {
              return {
                ok: false as const,
                httpStatus: 400,
                code: 'INVALID_MATCH_RADIUS',
                messageEn: 'Provider match radius configuration is invalid.',
                messageAr: 'إعداد نطاق المطابقة لحساب الصنايعي غير صالح.',
              };
            }
            providerRadiusMeters = Math.min(
              MAX_MATCH_RADIUS_METERS,
              Math.max(MIN_MATCH_RADIUS_METERS, Math.round(pd.customMatchRadiusMeters))
            );
          }

          const effectiveOrigin = isWalkingJob
            ? { lat: liveLatNum!, lng: liveLngNum! }
            : { lat: provLat as number, lng: provLng as number };

          const distanceMeters = calculateDistanceMeters(effectiveOrigin, {
            lat: jobLat,
            lng: jobLng,
          });
          if (isWalkingJob) {
            const effectiveWalkingMax = Math.min(
              providerRadiusMeters,
              walkingSettings.maxRadiusMeters
            );
            if (distanceMeters > effectiveWalkingMax) {
              return {
                ok: false as const,
                httpStatus: 403,
                code: 'WALKING_OUTSIDE_MAX_RADIUS',
                messageEn: WALKING_DELIVERY_COPY.outsideRadiusEn,
                messageAr: WALKING_DELIVERY_COPY.outsideRadiusAr,
              };
            }
          } else if (distanceMeters > providerRadiusMeters) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'OUTSIDE_CUSTOM_RADIUS',
              messageEn: `Job distance (${distanceMeters}m) exceeds your configured match radius (${providerRadiusMeters}m).`,
              messageAr: `المسافة إلى الطلب (${distanceMeters}م) تتجاوز نطاق المطابقة المخصص لك (${providerRadiusMeters}م).`,
            };
          }

          // Second read batch (strictly before ANY writes): customer docs, category, candidate promotions,
          // other active customer reservations, and any earmarked promotion directly referenced by resvSnap
          const customerRef = this.db.doc(`users/${customerId}`);
          const customerPrivateRef = this.db.doc(`users/${customerId}/private/info`);
          const customerWalletRef = this.db.doc(`wallets/${customerId}`);
          const categoryRef = this.db.doc(`categories/${craftId}`);

          const resvDataRaw = resvSnap.exists ? resvSnap.data() : undefined;
          const earmarkedPromoId =
            resvDataRaw &&
            typeof resvDataRaw.promotionCreditId === 'string' &&
            VALID_ID_REGEX.test(resvDataRaw.promotionCreditId.trim())
              ? resvDataRaw.promotionCreditId.trim()
              : null;
          const needExtraEarmarkedRead =
            earmarkedPromoId !== null && !customerPromoRefs.some((e) => e.id === earmarkedPromoId);
          const extraEarmarkedRef = needExtraEarmarkedRead
            ? this.db.doc(`promotions/${earmarkedPromoId}`)
            : null;

          const [
            customerSnap,
            customerPrivateSnap,
            customerWalletSnap,
            categorySnap,
            ...dynamicSnaps
          ] = await Promise.all([
            tx.get(customerRef),
            tx.get(customerPrivateRef),
            tx.get(customerWalletRef),
            tx.get(categoryRef),
            ...providerPromoRefs.map((entry) => tx.get(entry.ref)),
            ...customerPromoRefs.map((entry) => tx.get(entry.ref)),
            ...otherCustomerResvRefs.map((entry) => tx.get(entry.ref)),
            ...(extraEarmarkedRef ? [tx.get(extraEarmarkedRef)] : []),
          ]);

          const cd = customerSnap.exists ? customerSnap.data() ?? {} : {};
          if (customerSnap.exists && cd.accountStatus && cd.accountStatus !== 'ACTIVE') {
            return buildInactiveAccountRejection(
              cd.accountStatus,
              'complete job matching',
              'إتمام المطابقة على هذا الطلب'
            );
          }

          const providerPromoCandidates: CandidatePromotionSnapshot[] = [];
          for (let i = 0; i < providerPromoRefs.length; i++) {
            const snap = dynamicSnaps[i];
            if (snap?.exists && snap.data()) {
              providerPromoCandidates.push({
                id: providerPromoRefs[i].id,
                ref: providerPromoRefs[i].ref,
                data: snap.data()!,
              });
            }
          }

          const customerPromoCandidates: CandidatePromotionSnapshot[] = [];
          const custPromoOffset = providerPromoRefs.length;
          for (let i = 0; i < customerPromoRefs.length; i++) {
            const snap = dynamicSnaps[custPromoOffset + i];
            if (snap?.exists && snap.data()) {
              customerPromoCandidates.push({
                id: customerPromoRefs[i].id,
                ref: customerPromoRefs[i].ref,
                data: snap.data()!,
              });
            }
          }

          const otherResvOffset = custPromoOffset + customerPromoRefs.length;
          const otherEarmarkedPromoIds = new Set<string>();
          for (let i = 0; i < otherCustomerResvRefs.length; i++) {
            const snap = dynamicSnaps[otherResvOffset + i];
            const ord = snap?.exists ? snap.data() : undefined;
            if (
              ord &&
              ord.status === 'ACTIVE' &&
              String(ord.customerId ?? '') === customerId &&
              typeof ord.promotionCreditId === 'string' &&
              ord.promotionCreditId.trim()
            ) {
              otherEarmarkedPromoIds.add(ord.promotionCreditId.trim());
            }
          }

          if (extraEarmarkedRef && earmarkedPromoId) {
            const extraSnap = dynamicSnaps[otherResvOffset + otherCustomerResvRefs.length];
            if (extraSnap?.exists && extraSnap.data()) {
              customerPromoCandidates.push({
                id: earmarkedPromoId,
                ref: extraEarmarkedRef,
                data: extraSnap.data()!,
              });
            }
          }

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

          const cPriv = customerPrivateSnap.exists ? customerPrivateSnap.data() ?? {} : {};
          const customerPhoneRevealed = clampString(cPriv.phone ?? cd.phone, 32);
          const providerPhoneRevealed = clampString(pPriv.phone ?? pd.phone, 32);
          const customerDisplayName = clampString(cd.displayName, 120);
          const providerDisplayName = clampString(pd.displayName, 120);
          const jobTitle = clampString(jd.title, 140);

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

          // Strict reservation record verification (supports publish-time earmarked promo coverage
          // as well as legacy full-gross reservations).
          let recordedResvCents = 0;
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
            const parsedResvCents = toPiastresStrict(rd.reservedAmountEgp);
            if (parsedResvCents === null || parsedResvCents < 0) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'RESERVATION_AMOUNT_MISMATCH',
                messageEn: 'Reserved amount is invalid.',
                messageAr: 'مبلغ الحجز غير صالح.',
              };
            }
            const rawRecCov = rd.promotionCoverageEgp;
            const recordedCovCents =
              rawRecCov === undefined || rawRecCov === null ? 0 : toPiastresStrict(rawRecCov);
            if (
              recordedCovCents === null ||
              recordedCovCents < 0 ||
              (earmarkedPromoId !== null && recordedCovCents <= 0) ||
              (earmarkedPromoId === null && recordedCovCents > 0)
            ) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'RESERVATION_AMOUNT_MISMATCH',
                messageEn: 'Reservation promotion coverage metadata is inconsistent.',
                messageAr: 'بيانات تغطية العرض الترويجي في الحجز غير متسقة.',
              };
            }
            if (rd.grossFeeEgp !== undefined && rd.grossFeeEgp !== null) {
              const recordedGrossCents = toPiastresStrict(rd.grossFeeEgp);
              if (recordedGrossCents === null || recordedGrossCents !== customerFeeCents) {
                return {
                  ok: false as const,
                  httpStatus: 409,
                  code: 'RESERVATION_AMOUNT_MISMATCH',
                  messageEn: 'Reservation gross fee does not match the authoritative customer Match Fee.',
                  messageAr: 'رسوم الحجز الإجمالية لا تطابق رسوم العميل المعتمدة.',
                };
              }
            }
            if (parsedResvCents + recordedCovCents !== customerFeeCents) {
              return {
                ok: false as const,
                httpStatus: 409,
                code: 'RESERVATION_AMOUNT_MISMATCH',
                messageEn: 'Reserved amount plus earmarked coverage does not match the authoritative customer Match Fee.',
                messageAr: 'مبلغ الحجز مع التغطية الترويجية لا يطابق رسوم العميل المعتمدة.',
              };
            }
            recordedResvCents = parsedResvCents;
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
            recordedResvCents = 0;
          }

          // P1-06C: Authoritative promotion resolution in integer piastres (atomic inside tx)
          const providerPromo = selectBestPromotionInPiastres({
            candidates: providerPromoCandidates,
            userId: providerId,
            targetRole: 'PROVIDER',
            grossFeeCents: providerFeeCents,
            nowMs,
          });

          // Customer promotion resolution matches engine.ts contract:
          // - If publishJob earmarked a promotion on this reservation, re-verify THAT exact promotion
          //   (if expired/revoked/used mid-window, coverage drops to 0 and solvency is verified below).
          // - Otherwise (job published before a promo was granted), select best non-earmarked active promo.
          const customerPromo = earmarkedPromoId
            ? selectBestPromotionInPiastres({
                candidates: customerPromoCandidates.filter((c) => c.id === earmarkedPromoId),
                userId: customerId,
                targetRole: 'CUSTOMER',
                grossFeeCents: customerFeeCents,
                nowMs,
                allowEarmarkedJobId: jobId,
              })
            : selectBestPromotionInPiastres({
                candidates: customerPromoCandidates,
                userId: customerId,
                targetRole: 'CUSTOMER',
                grossFeeCents: customerFeeCents,
                nowMs,
                excludePromoIds: otherEarmarkedPromoIds,
              });

          const providerCoverageCents = providerPromo.coverageCents;
          const providerNetCents = providerPromo.netDueCents;
          const customerCoverageCents = customerPromo.coverageCents;
          const customerNetCents = customerPromo.netDueCents;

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

          if (pAvailCents < providerNetCents) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'PROVIDER_INSUFFICIENT_BALANCE',
              messageEn: `Provider available balance (${fromPiastresStrict(pAvailCents)} EGP) is below required Match Fee (${fromPiastresStrict(providerNetCents)} EGP).`,
              messageAr: 'رصيد الصنايعي المتاح غير كافٍ لسداد رسوم المطابقة.',
            };
          }

          let cBookCents = 0;
          let cResvCents = 0;
          let cAvailCents = 0;
          const cwd = customerWalletSnap.exists ? customerWalletSnap.data() ?? {} : {};
          if (customerWalletSnap.exists || recordedResvCents > 0 || customerNetCents > 0) {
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

          if (cResvCents < recordedResvCents) {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'RESERVATION_MISSING',
              messageEn: 'Customer Match Fee reservation balance is insufficient.',
              messageAr: 'رصيد حجز رسوم المطابقة للعميل غير مكتمل.',
            };
          }

          // Customer solvency invariant (handles mid-window promo expiration without overdraft)
          if (cAvailCents + recordedResvCents < customerNetCents) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: 'CUSTOMER_INSUFFICIENT_BALANCE',
              messageEn:
                'Customer promotion credit is no longer active and available funds cannot cover the match fee (0 EGP charged).',
              messageAr:
                'انتهت صلاحية الرصيد الترويجي للعميل ولم يعد رصيده كافياً لتغطية رسوم المطابقة (لم يتم خصم أي رسوم).',
            };
          }

          // Consume exact recorded customer reservation, settle net customer fee, and return any excess
          // reservation back to availableBalance (or draw remaining shortfall from availableBalance if
          // earmarked promo expired and customer has sufficient cash) — strictly in integer piastres.
          const nextCResvCents = cResvCents - recordedResvCents;
          const nextCAvailCents = cAvailCents + recordedResvCents - customerNetCents;
          const nextCBookCents = cBookCents - customerNetCents;
          const nextPBookCents = pBookCents - providerNetCents;
          const nextPAvailCents = pAvailCents - providerNetCents;
          if (
            nextCBookCents < 0 ||
            nextCResvCents < 0 ||
            nextCAvailCents < 0 ||
            nextCBookCents !== nextCResvCents + nextCAvailCents ||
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

          // Phase 2: Atomic writes
          tx.set(customerWalletRef, {
            ...cwd,
            ownerId: customerId,
            currency: 'EGP',
            bookBalance: fromPiastresStrict(nextCBookCents),
            reservedBalance: fromPiastresStrict(nextCResvCents),
            availableBalance: fromPiastresStrict(nextCAvailCents),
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

          if (customerCoverageCents > 0 && customerPromo.promoId) {
            tx.set(this.db.doc(`wallets/${customerId}/ledgers/led_promo_c_${jobId}`), {
              id: `led_promo_c_${jobId}`,
              ownerId: customerId,
              entryType: 'PROMOTION_COVERAGE',
              amount: fromPiastresStrict(customerCoverageCents),
              idempotencyKey: `promo_c_${jobId}`,
              promotionId: customerPromo.promoId,
              note: `Temporary free-match gift credit (${customerPromo.promoId}) applied for job ${jobId}`,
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

          if (providerCoverageCents > 0 && providerPromo.promoId) {
            tx.set(this.db.doc(`wallets/${providerId}/ledgers/led_promo_p_${jobId}`), {
              id: `led_promo_p_${jobId}`,
              ownerId: providerId,
              entryType: 'PROMOTION_COVERAGE',
              amount: fromPiastresStrict(providerCoverageCents),
              idempotencyKey: `promo_p_${jobId}`,
              promotionId: providerPromo.promoId,
              note: `Temporary free-match gift credit (${providerPromo.promoId}) applied for job ${jobId}`,
              createdAt: this.toTimestamp(nowIso),
            });
          }

          if (customerPromo.promoRef && customerPromo.promoData) {
            tx.set(customerPromo.promoRef, {
              ...customerPromo.promoData,
              status: 'USED',
              earmarkedJobId: null,
              usedAt: this.toTimestamp(nowIso),
              usedOnMatchId: jobId,
              updatedAt: this.toTimestamp(nowIso),
            });
          } else if (earmarkedPromoId) {
            const expiredEarmarked = customerPromoCandidates.find((c) => c.id === earmarkedPromoId);
            if (expiredEarmarked && expiredEarmarked.data.earmarkedJobId === jobId) {
              tx.set(
                expiredEarmarked.ref,
                {
                  earmarkedJobId: null,
                  updatedAt: this.toTimestamp(nowIso),
                },
                { merge: true }
              );
            }
          }

          if (providerPromo.promoRef && providerPromo.promoData) {
            tx.set(providerPromo.promoRef, {
              ...providerPromo.promoData,
              status: 'USED',
              usedAt: this.toTimestamp(nowIso),
              usedOnMatchId: jobId,
              updatedAt: this.toTimestamp(nowIso),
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

          const customerGrossEgp = fromPiastresStrict(customerFeeCents);
          const providerGrossEgp = fromPiastresStrict(providerFeeCents);
          const customerCoverageEgp = fromPiastresStrict(customerCoverageCents);
          const providerCoverageEgp = fromPiastresStrict(providerCoverageCents);
          const customerNetEgp = fromPiastresStrict(customerNetCents);
          const providerNetEgp = fromPiastresStrict(providerNetCents);

          tx.set(matchRef, {
            id: jobId,
            jobId,
            customerId,
            providerId,
            craftId,
            activityType: jobActivityType,
            customerFee: customerGrossEgp,
            providerFee: providerGrossEgp,
            customerCoverage: customerCoverageEgp,
            providerCoverage: providerCoverageEgp,
            customerNetFee: customerNetEgp,
            providerNetFee: providerNetEgp,
            ...(customerPromo.promoId ? { customerPromotionId: customerPromo.promoId } : {}),
            ...(providerPromo.promoId ? { providerPromotionId: providerPromo.promoId } : {}),
            communicationWindowHours,
            communicationExpiresAt: this.toTimestamp(communicationExpiresAtIso),
            ...(customerPhoneRevealed ? { customerPhoneRevealed } : {}),
            ...(providerPhoneRevealed ? { providerPhoneRevealed } : {}),
            ...(customerDisplayName ? { customerDisplayName } : {}),
            ...(providerDisplayName ? { providerDisplayName } : {}),
            ...(jobTitle ? { jobTitle } : {}),
            createdAt: this.toTimestamp(nowIso),
          });

          // Atomically increment provider's deterministic sharded completedMatchesCount counter
          const existingCounterRaw =
            providerCounterShardSnap.exists && providerCounterShardSnap.data()
              ? providerCounterShardSnap.data()!
              : null;
          const existingCounterShard: ProviderCounterShard | undefined = existingCounterRaw
            ? {
                shardId:
                  typeof existingCounterRaw.shardId === 'string' && existingCounterRaw.shardId
                    ? existingCounterRaw.shardId
                    : providerCounterShardId,
                completedMatchesCount: Math.max(
                  0,
                  Math.round(Number(existingCounterRaw.completedMatchesCount ?? 0) || 0)
                ),
                ratingSum: Math.max(0, Math.round(Number(existingCounterRaw.ratingSum ?? 0) || 0)),
                ratingCount: Math.max(
                  0,
                  Math.round(Number(existingCounterRaw.ratingCount ?? 0) || 0)
                ),
                updatedAt: toIsoString(existingCounterRaw.updatedAt, nowIso),
              }
            : undefined;
          const updatedProviderCounterShard = applyCounterShardDelta(
            existingCounterShard,
            providerCounterShardId,
            { completedMatchesDelta: 1 },
            nowIso
          );
          tx.set(providerCounterShardRef, {
            ...updatedProviderCounterShard,
            updatedAt: this.toTimestamp(nowIso),
          });

          // AUD-R1-09: Deterministic atomic audit log inside the same match transaction
          const matchAuditId = `aud_match_${jobId}`;
          const promoSummaryParts: string[] = [];
          if (customerPromo.promoId) promoSummaryParts.push(`customerPromo=${customerPromo.promoId}`);
          if (providerPromo.promoId) promoSummaryParts.push(`providerPromo=${providerPromo.promoId}`);
          const promoSummary =
            promoSummaryParts.length > 0 ? promoSummaryParts.join(', ') : 'none';
          tx.set(this.db.doc(`audit_logs/${matchAuditId}`), {
            id: matchAuditId,
            actorId: providerId,
            action: 'JOB_MATCH_ACCEPTED',
            targetType: 'MATCH',
            targetId: jobId,
            summary: `Match ${jobId} accepted by provider ${providerId} for customer ${customerId}. Customer fee: gross=${customerGrossEgp}, coverage=${customerCoverageEgp}, net=${customerNetEgp} EGP; Provider fee: gross=${providerGrossEgp}, coverage=${providerCoverageEgp}, net=${providerNetEgp} EGP; Promos: ${promoSummary}.`,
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
              customerFee: fromPiastresStrict(customerFeeCents),
              providerFee: fromPiastresStrict(providerFeeCents),
              customerCoverage: fromPiastresStrict(customerCoverageCents),
              providerCoverage: fromPiastresStrict(providerCoverageCents),
              customerNetFee: fromPiastresStrict(customerNetCents),
              providerNetFee: fromPiastresStrict(providerNetCents),
              customerPromotionId: customerPromo.promoId,
              providerPromotionId: providerPromo.promoId,
              communicationWindowHours,
              communicationExpiresAt: communicationExpiresAtIso,
              customerPhoneRevealed,
              providerPhoneRevealed,
            },
          };
        });
      },
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );

      return retryRes.value;
    } catch (err) {
      if (failureStage === 'lookup') {
        return this.buildPromotionLookupFailure(err, 'accept');
      }
      throw err;
    }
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
      .orderBy('createdAt', 'desc')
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
      })
      .reverse();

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
   * and open communication window (`nowMs < communicationExpiresAt`).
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
            return buildInactiveAccountRejection(
              senderData.accountStatus,
              'send chat messages',
              'إرسال رسائل في المحادثة'
            );
          }

          const { communicationExpiresAtIso } = this.resolveMatchExpiresAtIso(md, nowIso);
          if (isMatchChatExpired(communicationExpiresAtIso, nowMs)) {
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
   * Saves a customer job draft (`status: 'DRAFT'`) in Firestore without reserving wallet funds.
   */
  async saveDraftJob(
    input: SaveDraftJobInput
  ): Promise<JobServiceResult<{ job: PublishedJobSummary }>> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    if (!input.actor || !input.actor.uid || !VALID_ID_REGEX.test(input.actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required to save a draft job.',
        messageAr: 'يجب تسجيل الدخول لحفظ مسودة الطلب.',
      };
    }
    if (!input.actor.emailVerified) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_NOT_VERIFIED',
        messageEn: 'A verified email address is required to save a draft job.',
        messageAr: 'يتطلب حفظ مسودة الطلب توثيق البريد الإلكتروني.',
      };
    }

    const customerId = input.actor.uid;
    const draftJobId = clampString(input.draftJobId, 128) || generateId('job');
    if (!VALID_ID_REGEX.test(draftJobId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_JOB_ID',
        messageEn: 'Invalid draftJobId.',
        messageAr: 'معرف المسودة غير صالح.',
      };
    }
    const craftId = clampString(input.craftId, 128);
    const regionId = clampString(input.regionId, 128);
    const title = clampString(input.title, 140);
    const description = clampString(input.description, 1500);
    const addressDetails = clampString(input.addressDetails, 240) || undefined;
    const budgetText = clampString(input.budgetText, 80) || undefined;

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

    let lat: number | undefined;
    let lng: number | undefined;
    let geohash5: string | undefined;
    let geohash6: string | undefined;
    if (input.lat !== undefined || input.lng !== undefined) {
      if (
        typeof input.lat !== 'number' ||
        typeof input.lng !== 'number' ||
        !isValidCoordinate({ lat: input.lat, lng: input.lng })
      ) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'INVALID_COORDINATES',
          messageEn: 'Invalid geographic coordinates.',
          messageAr: 'إحداثيات الموقع غير صالحة.',
        };
      }
      lat = input.lat;
      lng = input.lng;
      geohash5 = encodeGeohash(lat, lng, 5);
      geohash6 = encodeGeohash(lat, lng, 6);
    }

    const userRef = this.db.doc(`users/${customerId}`);
    const privateRef = this.db.doc(`users/${customerId}/private/info`);
    const jobRef = this.db.doc(`jobs/${draftJobId}`);
    const categoryRef = this.db.doc(`categories/${craftId}`);
    const catLockRef = this.db.doc(`category_deletion_locks/${craftId}`);
    const tombRef = this.db.doc('platform_settings/category_tombstones');
    const walkingSettingsRef = this.db.doc(WALKING_DELIVERY_SETTINGS_DOC_PATH);

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction(async (tx) => {
        const [
          userSnap,
          privateSnap,
          existingSnap,
          categorySnap,
          catLockSnap,
          tombSnap,
          walkingSettingsSnap,
        ] = await Promise.all([
          tx.get(userRef),
          tx.get(privateRef),
          tx.get(jobRef),
          tx.get(categoryRef),
          tx.get(catLockRef),
          tx.get(tombRef),
          tx.get(walkingSettingsRef),
        ]);
        if (!userSnap.exists || !userSnap.data()) {
          return {
            ok: false as const,
            httpStatus: 404,
            code: 'USER_NOT_FOUND',
            messageEn: 'Customer account not found.',
            messageAr: 'حساب العميل غير موجود.',
          };
        }
        const ud = userSnap.data()!;
        const pd = privateSnap.exists ? privateSnap.data() ?? {} : {};
        const canDraft =
          ud.role === 'CUSTOMER' || (ud.role === 'PROVIDER' && pd.customerEnabled === true);
        if (!canDraft) {
          return {
            ok: false as const,
            httpStatus: 403,
            code: 'ROLE_MISMATCH',
            messageEn: 'Only CUSTOMER accounts may save job drafts.',
            messageAr: 'حفظ مسودات الطلبات متاح لحسابات العملاء فقط.',
          };
        }
        if (ud.accountStatus !== 'ACTIVE') {
          return buildInactiveAccountRejection(
            ud.accountStatus,
            'save job drafts',
            'حفظ مسودات الطلبات'
          );
        }

        const catLockData = catLockSnap.exists ? catLockSnap.data() : undefined;
        if (
          catLockData &&
          catLockData.status === 'DELETING' &&
          Number(catLockData.expiresAtEpochMs ?? 0) > Date.now()
        ) {
          return {
            ok: false as const,
            httpStatus: 409,
            code: 'CATEGORY_DELETION_IN_PROGRESS',
            messageEn: `Category "${craftId}" is currently undergoing deletion verification.`,
            messageAr: 'الفئة المختارة قيد التحقق للحذف حالياً.',
          };
        }

        const seedCats = createInitialMarketplaceState(nowIso).categories;
        const rawTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
        const deletedCatIds = Array.isArray(rawTombDeleted)
          ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
          : [];
        const resolvedCategory = resolveEffectiveCategoryFromSnap({
          categoryId: craftId,
          categorySnap,
          deletedIds: deletedCatIds,
          seedCategories: seedCats,
        });
        if (!resolvedCategory) {
          return {
            ok: false as const,
            httpStatus: 404,
            code: 'CATEGORY_NOT_FOUND',
            messageEn: `Category "${craftId}" was not found or was removed.`,
            messageAr: 'الفئة المختارة غير موجودة أو تم حذفها.',
          };
        }
        if (!resolvedCategory.isActive) {
          return {
            ok: false as const,
            httpStatus: 400,
            code: 'CATEGORY_INACTIVE',
            messageEn: `Category "${craftId}" is currently inactive.`,
            messageAr: 'هذه الفئة معطلة حالياً.',
          };
        }
        if (
          !isJobActivityAllowedForCategory(
            input.activityType,
            resolvedCategory.activityApplicability
          )
        ) {
          return {
            ok: false as const,
            httpStatus: 400,
            code: 'CATEGORY_ACTIVITY_MISMATCH',
            messageEn: `Category "${resolvedCategory.nameEn}" does not support "${input.activityType}".`,
            messageAr: `الفئة المختارة (${resolvedCategory.nameAr}) لا تدعم نوع النشاط المطلوب.`,
          };
        }

        if (existingSnap.exists && existingSnap.data()) {
          const ex = existingSnap.data()!;
          if (String(ex.customerId ?? '') !== customerId) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'FORBIDDEN_JOB_ACCESS',
              messageEn: 'You do not own this draft job.',
              messageAr: 'لا تملك صلاحية تعديل هذه المسودة.',
            };
          }
          if (ex.status !== 'DRAFT') {
            return {
              ok: false as const,
              httpStatus: 409,
              code: 'JOB_NOT_DRAFT',
              messageEn: 'Only DRAFT jobs can be modified as drafts.',
              messageAr: 'يمكن تعديل الطلبات في حالة المسودة فقط.',
            };
          }
        }

        const walkingSettings = normalizeWalkingDeliverySettings(
          walkingSettingsSnap.exists ? walkingSettingsSnap.data() ?? undefined : undefined
        );
        const isWalkingJob = isWalkingDeliveryCategory(craftId);
        let validatedDeliveryFee: number | undefined;
        let validatedPurchaseCashTier: PurchaseCashTier | undefined;
        if (isWalkingJob) {
          if (!walkingSettings.enabled) {
            return {
              ok: false as const,
              httpStatus: 403,
              code: 'WALKING_DELIVERY_DISABLED',
              messageEn: WALKING_DELIVERY_COPY.disabledEn,
              messageAr: WALKING_DELIVERY_COPY.disabledAr,
            };
          }
          const walkCheck = validateWalkingDeliveryJobFields({
            deliveryFeeEgp: input.deliveryFeeEgp,
            purchaseCashTier: input.purchaseCashTier,
            settings: walkingSettings,
          });
          if (!walkCheck.ok) {
            return {
              ok: false as const,
              httpStatus: 400,
              code: walkCheck.code,
              messageEn: walkCheck.messageEn,
              messageAr: walkCheck.messageAr,
            };
          }
          validatedDeliveryFee = walkCheck.deliveryFeeEgp;
          validatedPurchaseCashTier = walkCheck.purchaseCashTier;
        }

        const nowTs = this.toTimestamp(nowIso);
        const createdAtTs =
          existingSnap.exists && existingSnap.data()?.createdAt
            ? existingSnap.data()!.createdAt
            : nowTs;
        const jobDoc: Record<string, unknown> = {
          id: draftJobId,
          customerId,
          craftId,
          activityType: input.activityType,
          regionId,
          title,
          description,
          status: 'DRAFT',
          customerGrossFee: 0,
          providerGrossFee: 0,
          openWindowMinutes: isWalkingJob
            ? walkingSettings.autoExpireMinutes
            : DEFAULT_OPEN_WINDOW_MINUTES,
          createdAt: createdAtTs,
          updatedAt: nowTs,
        };
        if (addressDetails) jobDoc.addressDetails = addressDetails;
        if (!isWalkingJob && budgetText) jobDoc.budgetText = budgetText;
        if (isWalkingJob && validatedDeliveryFee !== undefined && validatedPurchaseCashTier) {
          jobDoc.deliveryFeeEgp = validatedDeliveryFee;
          jobDoc.purchaseCashTier = validatedPurchaseCashTier;
        }
        if (lat !== undefined && lng !== undefined) {
          jobDoc.lat = lat;
          jobDoc.lng = lng;
          if (geohash5) jobDoc.geohash5 = geohash5;
          if (geohash6) jobDoc.geohash6 = geohash6;
        }
        tx.set(jobRef, jobDoc);

        return {
          ok: true as const,
          httpStatus: existingSnap.exists ? 200 : 201,
          data: {
            job: this.deserializeJob(draftJobId, jobDoc, nowIso),
          },
        };
      })
    );
    return retryRes.value;
  }

  /**
   * Deletes an unpublished customer DRAFT job. Refuses OPEN, MATCHED, or EXPIRED jobs.
   */
  async deleteDraftJob(params: {
    actor: JobActorIdentity | null | undefined;
    jobId: string;
    nowIso?: string;
  }): Promise<JobServiceResult<{ jobId: string; deleted: boolean }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    if (!params.actor || !params.actor.uid || !VALID_ID_REGEX.test(params.actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required to delete a draft job.',
        messageAr: 'يجب تسجيل الدخول لحذف مسودة الطلب.',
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
    const userRef = this.db.doc(`users/${customerId}`);
    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction(async (tx) => {
        const [snap, userSnap] = await Promise.all([tx.get(jobRef), tx.get(userRef)]);
        if (userSnap.exists && normalizeAccountStatus(userSnap.data()?.accountStatus) !== 'ACTIVE') {
          return buildInactiveAccountRejection(
            userSnap.data()?.accountStatus,
            'delete draft jobs',
            'حذف مسودات الطلبات'
          );
        }
        if (!snap.exists || !snap.data()) {
          return {
            ok: false as const,
            httpStatus: 404,
            code: 'JOB_NOT_FOUND',
            messageEn: `Draft job "${jobId}" was not found.`,
            messageAr: 'مسودة الطلب غير موجودة.',
          };
        }
        const jd = snap.data()!;
        if (String(jd.customerId ?? '') !== customerId) {
          return {
            ok: false as const,
            httpStatus: 403,
            code: 'FORBIDDEN_JOB_ACCESS',
            messageEn: 'Only the draft owner can delete this draft job.',
            messageAr: 'لا تملك صلاحية حذف هذه المسودة.',
          };
        }
        if (jd.status !== 'DRAFT') {
          return {
            ok: false as const,
            httpStatus: 409,
            code: 'JOB_NOT_DRAFT',
            messageEn: 'Only DRAFT jobs can be deleted. Cancel OPEN jobs instead.',
            messageAr: 'يمكن حذف المسودات فقط. يرجى إلغاء الطلبات المفتوحة بدلاً من الحذف.',
          };
        }
        if (typeof tx.delete === 'function') {
          tx.delete(jobRef);
        } else {
          tx.set(jobRef, { ...jd, status: 'DELETED', updatedAt: this.toTimestamp(nowIso) });
        }
        return {
          ok: true as const,
          httpStatus: 200,
          data: { jobId, deleted: true },
        };
      })
    );
    return retryRes.value;
  }

  /**
   * Submits a verified post-match customer review (`reviews/{matchId}`).
   * Enforces customer participant ownership, rating 1..5 integer, and one review per match.
   */
  async submitMatchReview(params: {
    actor: JobActorIdentity | null | undefined;
    matchId: string;
    rating: number;
    comment: string;
    nowIso?: string;
  }): Promise<JobServiceResult<{ review: MatchReviewRecord }>> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    if (!params.actor || !params.actor.uid || !VALID_ID_REGEX.test(params.actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required to submit a review.',
        messageAr: 'يجب تسجيل الدخول لإرسال التقييم.',
      };
    }
    if (!params.actor.emailVerified) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_NOT_VERIFIED',
        messageEn: 'A verified email address is required to submit a review.',
        messageAr: 'يتطلب إرسال التقييم توثيق البريد الإلكتروني.',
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
    const rating = Math.round(Number(params.rating));
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_RATING',
        messageEn: 'Rating must be an integer between 1 and 5.',
        messageAr: 'التقييم يجب أن يكون رقماً صحيحاً بين 1 و5.',
      };
    }
    const comment = clampString(params.comment, 600);
    const customerId = params.actor.uid;

    const matchRef = this.db.doc(`matches/${matchId}`);
    const reviewRef = this.db.doc(`reviews/${matchId}`);
    const userRef = this.db.doc(`users/${customerId}`);

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction(async (tx) => {
        const [matchSnap, reviewSnap, userSnap] = await Promise.all([
          tx.get(matchRef),
          tx.get(reviewRef),
          tx.get(userRef),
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
        if (String(md.customerId ?? '') !== customerId) {
          return {
            ok: false as const,
            httpStatus: 403,
            code: 'FORBIDDEN_REVIEW_ACCESS',
            messageEn: 'Only the matched customer may review this provider.',
            messageAr: 'يحق للعميل صاحب المطابقة فقط إرسال التقييم.',
          };
        }
        if (userSnap.exists && normalizeAccountStatus(userSnap.data()?.accountStatus) !== 'ACTIVE') {
          return buildInactiveAccountRejection(
            userSnap.data()?.accountStatus,
            'submit reviews',
            'إرسال التقييمات'
          );
        }
        if (reviewSnap.exists && reviewSnap.data()) {
          return {
            ok: false as const,
            httpStatus: 409,
            code: 'REVIEW_ALREADY_SUBMITTED',
            messageEn: 'A review has already been submitted for this match.',
            messageAr: 'تم إرسال تقييم لهذه المطابقة مسبقاً.',
          };
        }

        const providerId = String(md.providerId ?? '');
        const jobId = String(md.jobId ?? matchId);

        // Phase 1B: Read provider counter shard strictly BEFORE any writes
        const hasValidProviderId = Boolean(providerId) && VALID_ID_REGEX.test(providerId);
        const reviewShardId = hasValidProviderId
          ? pickShardId(DEFAULT_PROVIDER_SHARD_COUNT, matchId)
          : null;
        const reviewCounterShardRef =
          hasValidProviderId && reviewShardId
            ? this.db.doc(`users/${providerId}/counter_shards/${reviewShardId}`)
            : null;
        const reviewCounterShardSnap = reviewCounterShardRef
          ? await tx.get(reviewCounterShardRef)
          : null;

        const nowTs = this.toTimestamp(nowIso);
        tx.set(reviewRef, {
          id: matchId,
          matchId,
          jobId,
          customerId,
          providerId,
          rating,
          comment,
          isHidden: false,
          moderationNote: null,
          createdAt: nowTs,
        });

        if (reviewCounterShardRef && reviewShardId) {
          const existingRaw =
            reviewCounterShardSnap?.exists && reviewCounterShardSnap.data()
              ? reviewCounterShardSnap.data()!
              : null;
          const existingShard: ProviderCounterShard | undefined = existingRaw
            ? {
                shardId:
                  typeof existingRaw.shardId === 'string' && existingRaw.shardId
                    ? existingRaw.shardId
                    : reviewShardId,
                completedMatchesCount: Math.max(
                  0,
                  Math.round(Number(existingRaw.completedMatchesCount ?? 0) || 0)
                ),
                ratingSum: Math.max(0, Math.round(Number(existingRaw.ratingSum ?? 0) || 0)),
                ratingCount: Math.max(0, Math.round(Number(existingRaw.ratingCount ?? 0) || 0)),
                updatedAt: toIsoString(existingRaw.updatedAt, nowIso),
              }
            : undefined;
          const updatedShard = applyCounterShardDelta(
            existingShard,
            reviewShardId,
            { ratingSumDelta: rating, ratingCountDelta: 1 },
            nowIso
          );
          tx.set(reviewCounterShardRef, {
            ...updatedShard,
            updatedAt: nowTs,
          });
        }

        const auditId = `aud_rev_${shortSha256(`${matchId}:${customerId}`, 24)}`;
        tx.set(this.db.doc(`audit_logs/${auditId}`), {
          id: auditId,
          actorId: customerId,
          action: 'MATCH_REVIEW_SUBMITTED',
          targetType: 'REVIEW',
          targetId: matchId,
          summary: `Customer ${customerId} rated provider ${providerId} (${rating}/5) for match ${matchId}.`,
          createdAt: nowTs,
        });

        return {
          ok: true as const,
          httpStatus: 201,
          data: {
            review: {
              id: matchId,
              matchId,
              jobId,
              customerId,
              providerId,
              rating,
              comment,
              isHidden: false,
              moderationNote: null,
              createdAt: nowIso,
            },
          },
        };
      })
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
        jobs: snap.docs
          .filter((d) => (d.data() ?? {}).status !== 'DELETED')
          .map((d) =>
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
    liveLat?: number;
    liveLng?: number;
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
    const [userSnap, ownershipSnap, adminSnap, walkingSettingsSnap] = await Promise.all([
      this.db.doc(`users/${actorUid}`).get(),
      this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH).get(),
      this.db.doc(`admins/${actorUid}`).get(),
      this.db.doc(WALKING_DELIVERY_SETTINGS_DOC_PATH).get(),
    ]);
    const walkingSettings = normalizeWalkingDeliverySettings(
      walkingSettingsSnap.exists ? walkingSettingsSnap.data() ?? undefined : undefined
    );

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

    // Bounded cursor-paginated scan (P1-04A): prevents expired OPEN jobs or unmatched
    // `craftId` docs from consuming `safeLimit` and hiding valid unexpired jobs while
    // keeping read fan-out strictly bounded.
    const MAX_SCAN_PAGES = 10;
    const MAX_SCANNED_DOCS = 500;
    const batchSize = Math.min(50, Math.max(safeLimit, 25));

    const hasLiveOrigin =
      typeof params.liveLat === 'number' &&
      typeof params.liveLng === 'number' &&
      isValidCoordinate({ lat: params.liveLat, lng: params.liveLng });
    const providerOrigin =
      hasLiveOrigin && params.liveLat !== undefined && params.liveLng !== undefined
        ? { lat: params.liveLat, lng: params.liveLng }
        : userData &&
            typeof userData.lat === 'number' &&
            typeof userData.lng === 'number' &&
            isValidCoordinate({ lat: userData.lat, lng: userData.lng })
          ? { lat: userData.lat, lng: userData.lng }
          : null;
    const providerRadiusMeters =
      userData &&
      typeof userData.customMatchRadiusMeters === 'number' &&
      Number.isFinite(userData.customMatchRadiusMeters)
        ? Math.min(
            MAX_MATCH_RADIUS_METERS,
            Math.max(MIN_MATCH_RADIUS_METERS, Math.round(userData.customMatchRadiusMeters))
          )
        : MAX_MATCH_RADIUS_METERS;

    const stripPreMatchPrivateFields = (job: PublishedJobSummary): PublishedJobSummary => {
      delete job.addressDetails;
      delete job.lat;
      delete job.lng;
      delete job.geohash5;
      delete job.geohash6;
      return job;
    };

    const walkingJobs: PublishedJobSummary[] = [];
    const regularJobs: PublishedJobSummary[] = [];
    const seenIds = new Set<string>();

    const isWalkingOnlyFilter = isWalkingDeliveryCategory(craftId);
    const providerDeclaredCrafts = userData
      ? Array.from(
          new Set([
            ...normalizeStringArray(userData.craftIds),
            ...(typeof userData.primaryCategoryId === 'string' && userData.primaryCategoryId.trim()
              ? [userData.primaryCategoryId.trim()]
              : []),
            ...normalizeStringArray(userData.secondaryCategoryIds),
          ])
        )
      : [];
    const providerMayReceiveWalking =
      isWalkingOnlyFilter ||
      (!craftId &&
        (providerDeclaredCrafts.length === 0 ||
          providerDeclaredCrafts.includes(WALKING_DELIVERY_CATEGORY_ID)));

    const runWalkingNeighborQuery =
      isApprovedActiveProvider && providerOrigin !== null && providerMayReceiveWalking;

    // 1) Indexed 9-cell geohash5 neighbor query for Walking Delivery (cross-region & cross-cell).
    // Reuses existing composite index: jobs(status ASC, geohash5 ASC, craftId ASC, createdAt DESC, __name__ DESC).
    if (runWalkingNeighborQuery && providerOrigin) {
      const centerHash5 = encodeGeohash(providerOrigin.lat, providerOrigin.lng, 5);
      const neighborCells = Array.from(new Set(getGeohashNeighbors(centerHash5)));
      const effectiveWalkingMax = Math.min(providerRadiusMeters, walkingSettings.maxRadiusMeters);

      const walkBaseQuery = this.db
        .collection('jobs')
        .where('status', '==', 'OPEN')
        .where('craftId', '==', WALKING_DELIVERY_CATEGORY_ID)
        .where('geohash5', 'in', neighborCells)
        .orderBy('createdAt', 'desc')
        .orderBy('__name__', 'desc');

      let walkScanned = 0;
      let walkCursorArgs: unknown[] | null = null;
      let walkLastCursorDocId: string | null = null;

      for (
        let page = 0;
        page < MAX_SCAN_PAGES && walkingJobs.length < safeLimit && walkScanned < MAX_SCANNED_DOCS;
        page += 1
      ) {
        let pageQuery = walkBaseQuery;
        if (walkCursorArgs && pageQuery.startAfter) {
          pageQuery = pageQuery.startAfter(...walkCursorArgs);
        }
        const snap = await pageQuery.limit(batchSize).get();
        if (snap.docs.length === 0) break;
        walkScanned += snap.docs.length;

        for (const d of snap.docs) {
          if (walkingJobs.length >= safeLimit) break;
          if (seenIds.has(d.id)) continue;
          const raw = (d.data() ?? {}) as Record<string, unknown>;
          const expiryMs = parseStrictExpiryMs(raw.expiresAt);
          if (expiryMs === null || expiryMs <= nowMs) continue;
          const job = this.deserializeJob(d.id, raw, nowIso);
          const deserializedExpiryMs = Date.parse(job.expiresAt);
          if (!Number.isFinite(deserializedExpiryMs) || deserializedExpiryMs <= nowMs) continue;

          const hasJobCoords =
            typeof job.lat === 'number' &&
            typeof job.lng === 'number' &&
            isValidCoordinate({ lat: job.lat, lng: job.lng });
          if (!hasJobCoords) continue;

          const distMeters = calculateDistanceMeters(providerOrigin, {
            lat: job.lat!,
            lng: job.lng!,
          });
          if (distMeters > effectiveWalkingMax) continue;

          job.approximateDistanceMeters = roundDistanceToNearest50m(distMeters);
          seenIds.add(d.id);
          walkingJobs.push(stripPreMatchPrivateFields(job));
        }

        if (snap.docs.length < batchSize || !walkBaseQuery.startAfter) break;
        const lastDoc = snap.docs[snap.docs.length - 1];
        if (!lastDoc || lastDoc.id === walkLastCursorDocId) break;
        walkLastCursorDocId = lastDoc.id;
        const lastRaw = (lastDoc.data() ?? {}) as Record<string, unknown>;
        if (lastRaw.createdAt === undefined || lastRaw.createdAt === null) break;
        walkCursorArgs = [lastRaw.createdAt, lastDoc.id];
      }
    }

    // 2) Standard open jobs scan for non-walking jobs (or admin browsing when !isApprovedActiveProvider)
    if (!isWalkingOnlyFilter || !isApprovedActiveProvider) {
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

      let scannedDocs = 0;
      let cursorArgs: unknown[] | null = null;
      let lastCursorDocId: string | null = null;

      for (
        let page = 0;
        page < MAX_SCAN_PAGES && regularJobs.length < safeLimit && scannedDocs < MAX_SCANNED_DOCS;
        page += 1
      ) {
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
          if (regularJobs.length >= safeLimit) break;
          if (seenIds.has(d.id)) continue;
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
          if (isApprovedActiveProvider) {
            if (isWalkingDeliveryCategory(job.craftId)) {
              // Walking Delivery for providers is strictly handled by the indexed 9-cell neighbor query above
              continue;
            }
            const hasJobCoords =
              typeof job.lat === 'number' &&
              typeof job.lng === 'number' &&
              isValidCoordinate({ lat: job.lat, lng: job.lng });
            if (providerOrigin && hasJobCoords) {
              const distMeters = calculateDistanceMeters(providerOrigin, {
                lat: job.lat!,
                lng: job.lng!,
              });
              job.approximateDistanceMeters = roundDistanceToNearest50m(distMeters);
            }
          }
          seenIds.add(d.id);
          regularJobs.push(stripPreMatchPrivateFields(job));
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
    }

    const jobs =
      walkingJobs.length > 0 && regularJobs.length > 0
        ? [...walkingJobs, ...regularJobs]
            .sort((a, b) => {
              const dt = Date.parse(b.createdAt) - Date.parse(a.createdAt);
              if (Number.isFinite(dt) && dt !== 0) return dt;
              return b.id.localeCompare(a.id);
            })
            .slice(0, safeLimit)
        : walkingJobs.length > 0
          ? walkingJobs.slice(0, safeLimit)
          : regularJobs.slice(0, safeLimit);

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
      addressDetails: typeof d.addressDetails === 'string' ? d.addressDetails : undefined,
      budgetText: typeof d.budgetText === 'string' ? d.budgetText : undefined,
      deliveryFeeEgp:
        typeof d.deliveryFeeEgp === 'number' && Number.isFinite(d.deliveryFeeEgp)
          ? d.deliveryFeeEgp
          : undefined,
      purchaseCashTier: isValidPurchaseCashTier(d.purchaseCashTier)
        ? d.purchaseCashTier
        : undefined,
      lat: typeof d.lat === 'number' ? d.lat : undefined,
      lng: typeof d.lng === 'number' ? d.lng : undefined,
      geohash5: typeof d.geohash5 === 'string' ? d.geohash5 : undefined,
      geohash6: typeof d.geohash6 === 'string' ? d.geohash6 : undefined,
      status:
        d.status === 'DRAFT'
          ? 'DRAFT'
          : d.status === 'MATCHED'
            ? 'MATCHED'
            : d.status === 'EXPIRED'
              ? 'EXPIRED'
              : 'OPEN',
      customerGrossFee: Number(d.customerGrossFee ?? 0),
      providerGrossFee: Number(d.providerGrossFee ?? 0),
      openWindowMinutes: Number(d.openWindowMinutes ?? DEFAULT_OPEN_WINDOW_MINUTES),
      expiresAt: d.expiresAt ? toIsoString(d.expiresAt, fallbackIso) : '',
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
      promotionCreditId:
        typeof d.promotionCreditId === 'string' && d.promotionCreditId.trim()
          ? d.promotionCreditId.trim()
          : null,
      promotionCoverageEgp: Number(d.promotionCoverageEgp ?? 0),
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
      const liveLatRaw =
        typeof req.query.lat === 'string' && req.query.lat.trim() !== ''
          ? Number(req.query.lat)
          : undefined;
      const liveLngRaw =
        typeof req.query.lng === 'string' && req.query.lng.trim() !== ''
          ? Number(req.query.lng)
          : undefined;
      const result = await service.listOpenJobs({
        actor,
        regionId,
        craftId,
        liveLat: liveLatRaw,
        liveLng: liveLngRaw,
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
    '/drafts',
    asyncRoute(async (req, res) => {
      const actor = await options.resolveActor(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (
        body.deliveryFeeEgp !== undefined &&
        (typeof body.deliveryFeeEgp !== 'number' || !Number.isFinite(body.deliveryFeeEgp))
      ) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_WALKING_DELIVERY_FEE',
          messageEn: 'deliveryFeeEgp must be a valid finite number.',
          messageAr: 'أجر التوصيل المقترح يجب أن يكون رقماً صالحاً.',
        });
        return;
      }
      const result = await service.saveDraftJob({
        actor,
        draftJobId: typeof body.draftJobId === 'string' ? body.draftJobId : undefined,
        craftId: typeof body.craftId === 'string' ? body.craftId : '',
        activityType:
          body.activityType === 'PRODUCTS_AND_GOODS' ? 'PRODUCTS_AND_GOODS' : 'SERVICES',
        regionId: typeof body.regionId === 'string' ? body.regionId : '',
        title: typeof body.title === 'string' ? body.title : '',
        description: typeof body.description === 'string' ? body.description : '',
        addressDetails: typeof body.addressDetails === 'string' ? body.addressDetails : undefined,
        budgetText: typeof body.budgetText === 'string' ? body.budgetText : undefined,
        deliveryFeeEgp:
          typeof body.deliveryFeeEgp === 'number' ? body.deliveryFeeEgp : undefined,
        purchaseCashTier: isValidPurchaseCashTier(body.purchaseCashTier)
          ? body.purchaseCashTier
          : undefined,
        lat: body.lat !== undefined ? (body.lat as number) : undefined,
        lng: body.lng !== undefined ? (body.lng as number) : undefined,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json(result);
        return;
      }
      res.status(result.httpStatus).json({ ok: true, ...result.data });
    })
  );

  router.delete(
    '/:jobId/draft',
    asyncRoute(async (req, res) => {
      const actor = await options.resolveActor(req);
      const result = await service.deleteDraftJob({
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
    '/publish',
    asyncRoute(async (req, res) => {
      const actor = await options.resolveActor(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (
        body.deliveryFeeEgp !== undefined &&
        (typeof body.deliveryFeeEgp !== 'number' || !Number.isFinite(body.deliveryFeeEgp))
      ) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_WALKING_DELIVERY_FEE',
          messageEn: 'deliveryFeeEgp must be a valid finite number.',
          messageAr: 'أجر التوصيل المقترح يجب أن يكون رقماً صالحاً.',
        });
        return;
      }
      const headerIdem =
        typeof req.headers['x-idempotency-key'] === 'string'
          ? req.headers['x-idempotency-key'].trim()
          : '';
      const idempotencyKey =
        (typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '') || headerIdem;

      const result = await service.publishJob({
        actor,
        draftJobId: typeof body.draftJobId === 'string' ? body.draftJobId : undefined,
        craftId: typeof body.craftId === 'string' ? body.craftId : '',
        activityType:
          body.activityType === 'PRODUCTS_AND_GOODS' ? 'PRODUCTS_AND_GOODS' : 'SERVICES',
        regionId: typeof body.regionId === 'string' ? body.regionId : '',
        title: typeof body.title === 'string' ? body.title : '',
        description: typeof body.description === 'string' ? body.description : '',
        addressDetails: typeof body.addressDetails === 'string' ? body.addressDetails : undefined,
        budgetText: typeof body.budgetText === 'string' ? body.budgetText : undefined,
        deliveryFeeEgp:
          typeof body.deliveryFeeEgp === 'number' ? body.deliveryFeeEgp : undefined,
        purchaseCashTier:
          body.purchaseCashTier !== undefined
            ? (body.purchaseCashTier as PurchaseCashTier)
            : undefined,
        lat: body.lat !== undefined ? (body.lat as number) : undefined,
        lng: body.lng !== undefined ? (body.lng as number) : undefined,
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
      const body = (req.body ?? {}) as Record<string, unknown>;
      const rawLat = body.liveLat !== undefined ? body.liveLat : body.lat;
      const rawLng = body.liveLng !== undefined ? body.liveLng : body.lng;
      const rawCapturedAtMs =
        body.liveGpsCapturedAtMs !== undefined ? body.liveGpsCapturedAtMs : body.capturedAtMs;
      const result = await service.acceptJobForMatch({
        provider: actor,
        jobId: String(req.params.jobId ?? ''),
        liveLat: rawLat !== undefined ? (rawLat as number) : undefined,
        liveLng: rawLng !== undefined ? (rawLng as number) : undefined,
        liveGpsCapturedAtMs: rawCapturedAtMs,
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

  router.post(
    '/matches/:matchId/review',
    asyncRoute(async (req, res) => {
      const actor = await options.resolveActor(req);
      const bodyObj = (req.body ?? {}) as Record<string, unknown>;
      const result = await service.submitMatchReview({
        actor,
        matchId: String(req.params.matchId ?? ''),
        rating: Number(bodyObj.rating),
        comment: typeof bodyObj.comment === 'string' ? bodyObj.comment : '',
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
