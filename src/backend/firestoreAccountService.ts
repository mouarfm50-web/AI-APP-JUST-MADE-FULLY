/**
 * Authoritative Transactional Backend Service for Authenticated User Account Bootstrap,
 * Real Server Wallet/Job Hydration (`/api/me/state`), and Provider Profile Activation/KYC.
 *
 * Security Guarantees:
 * - Every route requires a verified Firebase Bearer actor (`actor.uid`) — never trusts
 *   client-supplied `userId` or demo seed personas.
 * - Never unconditionally grants admin privileges by email; reads authoritative role
 *   exclusively from `/platform_ownership/founder` + `/admins/{uid}` + `/users/{uid}`.
 * - Preserves existing `/users/{uid}` schema (`firestore.rules` + `firebase-blueprint.json`),
 *   storing `customerEnabled` & `providerEnabled` capabilities and KYC PII in
 *   `/users/{uid}/private/info` so dual Customer + Provider capability never weakens
 *   pure-PROVIDER `ROLE_MISMATCH` guards or `SELF_MATCH_FORBIDDEN`.
 */

import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { computeGeoFields, isValidCoordinate } from '../domain/geohash.ts';
import {
  resolveStoredKycDocumentReference,
  validateSubmittedKycObjectPath,
} from '../domain/kycMedia.ts';
import {
  isProviderModeCompatibleWithCategory,
  requiresStorefrontForProviderType,
} from '../domain/categories.ts';
import {
  COMPLAINT_CATEGORIES,
  COMPLAINT_MESSAGE_MAX,
  COMPLAINT_MESSAGE_MIN,
  COMPLAINT_SUBJECT_MAX,
  COMPLAINT_SUBJECT_MIN,
  MAX_COMPLAINTS_PER_DAY,
  formatRelatedJobSummary,
  getUtcDayCompact,
  getUtcDayString,
} from '../domain/adminMessages.ts';
import type {
  AccountStatus,
  ActivityType,
  AdminMessageCategory,
  AdminMessageDecision,
  AdminMessageRecord,
  AdminRegion,
  AdminRole,
  CategoryChangeRequest,
  CategoryRequestType,
  ComplaintCategory,
  ComplaintRecord,
  ComplaintStatus,
  ComplaintUserRoleContext,
  CorrectionFieldKey,
  KycReviewTask,
  KycStatus,
  LedgerEntryType,
  MatchFeeConfig,
  PlatformSettings,
  ProviderReclassificationRequest,
  ProviderServiceListing,
  ProviderType,
  ServiceCategory,
  WalkingDeliverySettings,
} from '../domain/types.ts';
import { createInitialMarketplaceState } from '../domain/seed.ts';
import {
  WALKING_DELIVERY_COPY,
  WALKING_DELIVERY_SETTINGS_DOC_PATH,
  clampProviderRadiusForWalkingDelivery,
  isWalkingDeliveryCategory,
  normalizeWalkingDeliverySettings,
} from '../domain/walkingDelivery.ts';
import {
  aggregateProviderCounterShards,
  runWithContentionRetry,
  type ProviderCounterShard,
} from '../lib/shardedCounters.ts';
import type { AdminActorIdentity } from '../domain/profileReview.ts';
import { AdminAuthError } from './firebaseAdminAuth.ts';

export type MeActorResolver = (
  req: Request
) => Promise<AdminActorIdentity | null> | AdminActorIdentity | null;
import {
  FOUNDER_OWNERSHIP_DOC_PATH,
  resolveAuthoritativeAdminRoleFromSnapshots,
  type FounderTransferRecord,
} from './firestoreFounderOwnership.ts';
import {
  classifyFirestoreError,
  type FirestoreDocSnapshotLike,
  type FirestoreTimestampFactory,
} from './firestorePaymobAdapter.ts';
import type { FirestoreKycMediaService } from './kycMediaService.ts';
import type {
  FirestoreQueryLike,
  ProfileReviewFirestoreClient,
} from './firestoreProfileReviewAdapter.ts';
import { extractValidWalletCents, fromPiastresStrict } from './reservationRelease.ts';
import {
  buildInactiveAccountRejection,
  isDeletionLifecycleStatus,
  normalizeAccountStatus,
} from './firestoreAccountDeletionService.ts';

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export interface AccountActorIdentity {
  uid: string;
  email?: string;
  displayName?: string;
  emailVerified: boolean;
}

export type AccountServiceResult<T> =
  | { ok: true; httpStatus: number; data: T }
  | {
      ok: false;
      httpStatus: number;
      code: string;
      messageEn: string;
      messageAr: string;
    };

function isCategoryDeletionLockedSnap(
  lockSnap: { exists: boolean; data(): Record<string, unknown> | undefined } | null | undefined,
  nowMs = Date.now()
): boolean {
  if (!lockSnap || !lockSnap.exists) return false;
  const data = lockSnap.data();
  if (!data || data.status !== 'DELETING') return false;
  const expiresAtEpochMs = Number(data.expiresAtEpochMs ?? 0);
  return Number.isFinite(expiresAtEpochMs) && expiresAtEpochMs > nowMs;
}

async function paginateAllSingleQueryDocs(
  buildBaseQuery: () => FirestoreQueryLike,
  pageSize = 250
): Promise<FirestoreDocSnapshotLike[]> {
  const allDocs: FirestoreDocSnapshotLike[] = [];
  let cursorDocId: string | null = null;

  while (true) {
    let query = buildBaseQuery();
    if (typeof query.orderBy === 'function') {
      query = query.orderBy('__name__', 'asc');
    }
    if (cursorDocId !== null) {
      if (typeof query.startAfter !== 'function') break;
      query = query.startAfter(cursorDocId);
    }
    if (typeof query.limit === 'function') {
      query = query.limit(pageSize);
    }
    const snap = await query.get();
    const docs = snap.docs ?? [];
    if (docs.length === 0) break;

    allDocs.push(...docs);
    if (docs.length < pageSize) break;
    const lastId = docs[docs.length - 1]?.id;
    if (!lastId || lastId === cursorDocId || typeof query.startAfter !== 'function') {
      break;
    }
    cursorDocId = lastId;
  }

  return allDocs;
}

export interface CloudProviderProfileSnapshot {
  id: string;
  displayName: string;
  phone: string;
  providerType: ProviderType;
  activityType: ActivityType;
  primaryCategoryId: string;
  secondaryCategoryIds: string[];
  workRegionIds: string[];
  baseAddress: string;
  lat: number;
  lng: number;
  customMatchRadiusMeters: number;
  isAvailable: boolean;
  availabilityStatus: 'ONLINE' | 'OFFLINE';
  kycStatus: KycStatus;
  kycRejectionReason: string | null;
  reviewRound: number;
  reviewVersion: number;
  nationalIdFrontUrl: string;
  nationalIdBackUrl: string;
  storefrontPhotoUrl: string | null;
  completedMatchesCount: number;
  ratingCount: number;
  ratingAverage: number;
}

export interface CloudAccountProfileSnapshot {
  uid: string;
  email: string;
  displayName: string;
  phone: string;
  defaultAddress: string | null;
  regionId: string;
  role: 'CUSTOMER' | 'PROVIDER';
  accountStatus: AccountStatus;
  suspensionReasonVisible: string | null;
  profileReviewStatus: KycStatus;
  kycStatus: KycStatus;
  kycRejectionReason: string | null;
  reviewRound: number;
  reviewVersion: number;
  customerEnabled: boolean;
  providerEnabled: boolean;
  adminRole: AdminRole | null;
  canBootstrapFounder: boolean;
  createdAt: string;
  updatedAt: string;
  providerProfile: CloudProviderProfileSnapshot | null;
  wallet: {
    bookBalance: number;
    reservedBalance: number;
    availableBalance: number;
  };
}

export interface CloudAccountLedgerItem {
  id: string;
  userId: string;
  entryType: LedgerEntryType;
  amountEgp: number;
  noteAr: string;
  noteEn: string;
  idempotencyKey?: string;
  createdAt: string;
}

export interface PublicMarketplaceConfigSnapshot {
  settings: PlatformSettings;
  walkingDeliverySettings: WalkingDeliverySettings;
  feeConfigs: MatchFeeConfig[];
  categories: ServiceCategory[];
  regions: AdminRegion[];
}

export interface CloudAccountStateSnapshot {
  account: CloudAccountProfileSnapshot;
  ledgers: CloudAccountLedgerItem[];
  reservations: Array<Record<string, unknown> & { id: string }>;
  jobs: Array<Record<string, unknown> & { id: string }>;
  matches: Array<Record<string, unknown> & { id: string }>;
  chatMessages: Array<Record<string, unknown> & { id: string }>;
  promotions: Array<Record<string, unknown> & { id: string }>;
  incomingFounderTransfer: FounderTransferRecord | null;
  marketplaceConfig: PublicMarketplaceConfigSnapshot;
  categoryRequests: CategoryChangeRequest[];
  reclassificationRequests: ProviderReclassificationRequest[];
  providerServices: ProviderServiceListing[];
  reviews: Array<Record<string, unknown> & { id: string }>;
  kycTasks: KycReviewTask[];
}

export interface ActivateProviderInput {
  actor: AccountActorIdentity | null | undefined;
  displayName?: string;
  phone: string;
  providerType: ProviderType;
  activityType: ActivityType;
  primaryCategoryId: string;
  secondaryCategoryIds?: string[];
  workRegionIds: string[];
  baseAddress: string;
  lat: number;
  lng: number;
  customMatchRadiusMeters?: number;
  nationalIdFrontUrl: string;
  nationalIdBackUrl: string;
  storefrontPhotoUrl?: string;
  nowIso?: string;
}

export interface UpdateProviderOperationalInput {
  actor: AccountActorIdentity | null | undefined;
  isAvailable?: boolean;
  customMatchRadiusMeters?: number;
  workRegionIds?: string[];
  baseAddress?: string;
  lat?: number;
  lng?: number;
  nationalIdFrontUrl?: string;
  nationalIdBackUrl?: string;
  storefrontPhotoUrl?: string;
  resubmitForReview?: boolean;
  nowIso?: string;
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

function normalizeEmail(email: string | undefined): string {
  return (email ?? '').trim().toLowerCase().slice(0, 200);
}

function parseKycStatus(raw: unknown, fallback: KycStatus): KycStatus {
  const s = String(raw ?? '');
  if (
    s === 'DRAFT' ||
    s === 'PENDING_REVIEW' ||
    s === 'APPROVED' ||
    s === 'REJECTED' ||
    s === 'SUSPENDED'
  ) {
    return s;
  }
  return fallback;
}

function parseProviderType(raw: unknown): ProviderType {
  if (
    raw === 'CRAFTSMAN' ||
    raw === 'SHOP_STORE' ||
    raw === 'TRADER_MERCHANT' ||
    raw === 'SERVICE_PROVIDER' ||
    raw === 'HYBRID'
  ) {
    return raw;
  }
  return 'CRAFTSMAN';
}

function parseActivityType(raw: unknown): ActivityType {
  if (raw === 'SERVICES' || raw === 'PRODUCTS_AND_GOODS' || raw === 'BOTH') {
    return raw;
  }
  return 'SERVICES';
}

function parseLedgerEntryType(raw: unknown): LedgerEntryType {
  if (
    raw === 'TOP_UP' ||
    raw === 'MATCH_FEE' ||
    raw === 'PROMOTION_COVERAGE' ||
    raw === 'TECHNICAL_REFUND' ||
    raw === 'ADMIN_ADJUSTMENT' ||
    raw === 'ACCOUNT_DELETION_FORFEIT'
  ) {
    return raw;
  }
  return 'TOP_UP';
}

function clampStringArray(raw: unknown, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, 80);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxLen) break;
  }
  return out;
}

function normalizeStoredKycFieldForResponse(
  rawValue: unknown,
  ownerUid: string,
  docKey: 'national_id_front_url' | 'national_id_back_url' | 'storefront_photo_url'
): string {
  const resolved = resolveStoredKycDocumentReference({
    rawValue,
    ownerUid,
    docKey,
  });
  return resolved.ok ? resolved.objectPath : '';
}

export class FirestoreAccountService {
  private readonly db: ProfileReviewFirestoreClient;
  private readonly toTimestamp: FirestoreTimestampFactory;

  constructor(options: {
    db: ProfileReviewFirestoreClient;
    toTimestamp?: FirestoreTimestampFactory;
  }) {
    this.db = options.db;
    this.toTimestamp = options.toTimestamp ?? ((iso) => new Date(iso));
  }

  private validateActor(
    actor: AccountActorIdentity | null | undefined
  ): AccountServiceResult<AccountActorIdentity> {
    if (!actor || !actor.uid || !VALID_ID_REGEX.test(actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required to access your account.',
        messageAr: 'يجب تسجيل الدخول للوصول إلى حسابك.',
      };
    }
    return { ok: true, httpStatus: 200, data: actor };
  }

  private async loadProviderCounters(
    uid: string,
    nowIso: string
  ): Promise<{ completedMatchesCount: number; ratingCount: number; ratingAverage: number }> {
    const shardDocs = await paginateAllSingleQueryDocs(() =>
      this.db.collection(`users/${uid}/counter_shards`)
    );
    const shards: ProviderCounterShard[] = shardDocs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const raw = d.data()!;
        return {
          shardId: typeof raw.shardId === 'string' && raw.shardId ? raw.shardId : d.id,
          completedMatchesCount: Math.max(
            0,
            Math.round(Number(raw.completedMatchesCount ?? 0) || 0)
          ),
          ratingSum: Math.max(0, Math.round(Number(raw.ratingSum ?? 0) || 0)),
          ratingCount: Math.max(0, Math.round(Number(raw.ratingCount ?? 0) || 0)),
          updatedAt: toIsoString(raw.updatedAt, nowIso),
        };
      });
    const agg = aggregateProviderCounterShards(shards);
    return {
      completedMatchesCount: Math.max(0, agg.completedMatchesCount),
      ratingCount: Math.max(0, agg.ratingCount),
      ratingAverage: agg.ratingCount > 0 ? Math.max(0, agg.ratingAverage) : 0,
    };
  }

  private async attachProviderCountersIfNeeded(
    result: AccountServiceResult<CloudAccountProfileSnapshot>,
    nowIso: string
  ): Promise<AccountServiceResult<CloudAccountProfileSnapshot>> {
    if (!result.ok || !result.data.providerProfile) {
      return result;
    }
    const counters = await this.loadProviderCounters(result.data.uid, nowIso);
    return {
      ...result,
      data: {
        ...result.data,
        providerProfile: {
          ...result.data.providerProfile,
          completedMatchesCount: counters.completedMatchesCount,
          ratingCount: counters.ratingCount,
          ratingAverage: counters.ratingAverage,
        },
      },
    };
  }

  private buildAccountSnapshot(params: {
    uid: string;
    userData: Record<string, unknown>;
    privateData: Record<string, unknown>;
    walletData: Record<string, unknown> | undefined;
    adminRole: AdminRole | null;
    canBootstrapFounder?: boolean;
    providerCounters?: {
      completedMatchesCount: number;
      ratingCount: number;
      ratingAverage: number;
    };
    fallbackEmail: string;
    fallbackDisplayName: string;
    nowIso: string;
  }): CloudAccountProfileSnapshot {
    const {
      uid,
      userData,
      privateData,
      walletData,
      adminRole,
      canBootstrapFounder = false,
      providerCounters,
      fallbackEmail,
      fallbackDisplayName,
      nowIso,
    } = params;

    const displayName =
      typeof userData.displayName === 'string' && userData.displayName.trim()
        ? userData.displayName.trim()
        : fallbackDisplayName;
    const email =
      typeof privateData.email === 'string' && privateData.email.trim()
        ? privateData.email.trim()
        : fallbackEmail;
    const phone = typeof privateData.phone === 'string' ? privateData.phone.trim() : '';
    const role: 'CUSTOMER' | 'PROVIDER' = userData.role === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER';
    const accountStatus: AccountStatus = normalizeAccountStatus(userData.accountStatus);
    const profileReviewStatus = parseKycStatus(userData.profileReviewStatus, 'APPROVED');
    const kycStatus = parseKycStatus(userData.kycStatus, 'DRAFT');
    const reviewRound = Math.max(1, Math.round(Number(userData.reviewRound ?? 1)));
    const reviewVersion = Math.max(1, Math.round(Number(userData.reviewVersion ?? 1)));

    const walletCheck = walletData ? extractValidWalletCents(walletData) : null;
    const bookBalance =
      walletCheck && walletCheck.ok ? fromPiastresStrict(walletCheck.bookCents) : 0;
    const reservedBalance =
      walletCheck && walletCheck.ok ? fromPiastresStrict(walletCheck.reservedCents) : 0;
    const availableBalance =
      walletCheck && walletCheck.ok ? fromPiastresStrict(walletCheck.availableCents) : 0;

    const workRegionIds = clampStringArray(privateData.workRegionIds, 20);
    const regionId =
      typeof privateData.regionId === 'string' && privateData.regionId.trim()
        ? privateData.regionId.trim()
        : workRegionIds[0] || 'reg_maadi';
    const customerEnabled = privateData.customerEnabled !== false;
    const providerEnabled = role === 'PROVIDER' || privateData.providerEnabled === true;

    const providerProfile: CloudProviderProfileSnapshot | null = providerEnabled
      ? {
          id: uid,
          displayName,
          phone,
          providerType: parseProviderType(userData.providerType),
          activityType: parseActivityType(userData.activityType),
          primaryCategoryId:
            typeof privateData.primaryCategoryId === 'string' && privateData.primaryCategoryId
              ? privateData.primaryCategoryId
              : 'cat_plumbing',
          secondaryCategoryIds: clampStringArray(privateData.secondaryCategoryIds, 10),
          workRegionIds: workRegionIds.length > 0 ? workRegionIds : ['reg_maadi'],
          baseAddress:
            typeof privateData.baseAddress === 'string' ? privateData.baseAddress : '',
          lat: typeof userData.lat === 'number' ? userData.lat : 29.9602,
          lng: typeof userData.lng === 'number' ? userData.lng : 31.2569,
          customMatchRadiusMeters: Math.max(
            300,
            Math.min(5000, Number(userData.customMatchRadiusMeters ?? 2500))
          ),
          isAvailable: Boolean(userData.isAvailable),
          availabilityStatus: Boolean(userData.isAvailable) ? 'ONLINE' : 'OFFLINE',
          kycStatus,
          kycRejectionReason:
            typeof userData.kycRejectionReason === 'string' ? userData.kycRejectionReason : null,
          reviewRound,
          reviewVersion,
          nationalIdFrontUrl: normalizeStoredKycFieldForResponse(
            privateData.nationalIdFrontUrl,
            uid,
            'national_id_front_url'
          ),
          nationalIdBackUrl: normalizeStoredKycFieldForResponse(
            privateData.nationalIdBackUrl,
            uid,
            'national_id_back_url'
          ),
          storefrontPhotoUrl:
            normalizeStoredKycFieldForResponse(
              privateData.storefrontPhotoUrl,
              uid,
              'storefront_photo_url'
            ) || null,
          completedMatchesCount: Math.max(0, Math.round(providerCounters?.completedMatchesCount ?? 0)),
          ratingCount: Math.max(0, Math.round(providerCounters?.ratingCount ?? 0)),
          ratingAverage: Math.max(0, Number(providerCounters?.ratingAverage ?? 0)),
        }
      : null;

    return {
      uid,
      email,
      displayName,
      phone,
      defaultAddress:
        typeof privateData.defaultAddress === 'string' && privateData.defaultAddress.trim()
          ? privateData.defaultAddress.trim()
          : null,
      regionId,
      role,
      accountStatus,
      suspensionReasonVisible:
        typeof privateData.suspensionReasonVisible === 'string'
          ? privateData.suspensionReasonVisible
          : null,
      profileReviewStatus,
      kycStatus,
      kycRejectionReason:
        typeof userData.kycRejectionReason === 'string' ? userData.kycRejectionReason : null,
      reviewRound,
      reviewVersion,
      customerEnabled,
      providerEnabled,
      adminRole,
      canBootstrapFounder: Boolean(canBootstrapFounder),
      createdAt: toIsoString(userData.createdAt, nowIso),
      updatedAt: toIsoString(userData.updatedAt, nowIso),
      providerProfile,
      wallet: {
        bookBalance,
        reservedBalance,
        availableBalance,
      },
    };
  }

  /**
   * Idempotently ensures `/users/{uid}`, `/users/{uid}/private/info`, and `/wallets/{uid}`
   * exist for the signed-in Firebase user without ever overwriting existing roles or statuses.
   */
  async bootstrapAccount(params: {
    actor: AccountActorIdentity | null | undefined;
    displayName?: string;
    nowIso?: string;
  }): Promise<AccountServiceResult<CloudAccountProfileSnapshot>> {
    const internalRes = await this.bootstrapAccountInternal(params);
    if (!internalRes.ok) return internalRes;
    return { ok: true, httpStatus: internalRes.httpStatus, data: internalRes.data.snapshot };
  }

  private async bootstrapAccountInternal(params: {
    actor: AccountActorIdentity | null | undefined;
    displayName?: string;
    nowIso?: string;
  }): Promise<
    AccountServiceResult<{
      snapshot: CloudAccountProfileSnapshot;
      pendingFounderTransferId: string | null;
    }>
  > {
    const actorRes = this.validateActor(params.actor);
    if (!actorRes.ok) return actorRes;
    const actor = actorRes.data;

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowTs = this.toTimestamp(nowIso);
    const normalizedEmail = normalizeEmail(actor.email);
    const fallbackName = (
      params.displayName ||
      actor.displayName ||
      normalizedEmail.split('@')[0] ||
      'مستخدم سوق الصنايعية'
    )
      .trim()
      .slice(0, 120);

    const userRef = this.db.doc(`users/${actor.uid}`);
    const privateRef = this.db.doc(`users/${actor.uid}/private/info`);
    const walletRef = this.db.doc(`wallets/${actor.uid}`);
    const adminRef = this.db.doc(`admins/${actor.uid}`);
    const founderRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction<
        AccountServiceResult<{
          snapshot: CloudAccountProfileSnapshot;
          pendingFounderTransferId: string | null;
        }>
      >(async (tx) => {
        const [userSnap, privateSnap, walletSnap, adminSnap, founderSnap] = await Promise.all([
          tx.get(userRef),
          tx.get(privateRef),
          tx.get(walletRef),
          tx.get(adminRef),
          tx.get(founderRef),
        ]);

        let userData: Record<string, unknown>;
        let inDeletionLifecycle = false;
        if (!userSnap.exists || !userSnap.data()) {
          userData = {
            uid: actor.uid,
            displayName: fallbackName,
            role: 'CUSTOMER',
            accountStatus: 'ACTIVE',
            profileReviewStatus: 'APPROVED',
            reviewRound: 1,
            reviewVersion: 1,
            createdAt: nowTs,
            updatedAt: nowTs,
          };
          tx.set(userRef, userData);
        } else {
          userData = { ...userSnap.data()! };
          const existingStatus = normalizeAccountStatus(userData.accountStatus);
          if (existingStatus === 'DELETED') {
            return buildInactiveAccountRejection(
              'DELETED',
              'access or reactivate this account',
              'الوصول إلى هذا الحساب أو إعادة تفعيله'
            );
          }
          inDeletionLifecycle = isDeletionLifecycleStatus(existingStatus);
          if (!inDeletionLifecycle) {
            const userBackfill: Record<string, unknown> = {};
            if (!userData.displayName && fallbackName) {
              userData.displayName = fallbackName;
              userBackfill.displayName = fallbackName;
            }
            if (!userData.profileReviewStatus) {
              userData.profileReviewStatus = 'APPROVED';
              userBackfill.profileReviewStatus = 'APPROVED';
            }
            if (typeof userData.reviewRound !== 'number' || !Number.isFinite(userData.reviewRound)) {
              userData.reviewRound = 1;
              userBackfill.reviewRound = 1;
            }
            if (typeof userData.reviewVersion !== 'number' || !Number.isFinite(userData.reviewVersion)) {
              userData.reviewVersion = 1;
              userBackfill.reviewVersion = 1;
            }
            if (Object.keys(userBackfill).length > 0) {
              userBackfill.updatedAt = nowTs;
              tx.set(userRef, userBackfill, { merge: true });
            }
          }
        }

        let privateData: Record<string, unknown>;
        if (!privateSnap.exists || !privateSnap.data()) {
          if (inDeletionLifecycle) {
            privateData = {
              uid: actor.uid,
              email: '',
              customerEnabled: false,
            };
          } else {
            privateData = {
              uid: actor.uid,
              email: normalizedEmail,
              customerEnabled: true,
              updatedAt: nowTs,
            };
            tx.set(privateRef, privateData);
          }
        } else {
          privateData = { ...privateSnap.data()! };
          if (!inDeletionLifecycle) {
            const patch: Record<string, unknown> = {};
            if (normalizedEmail && privateData.email !== normalizedEmail) {
              patch.email = normalizedEmail;
              privateData.email = normalizedEmail;
            }
            if (privateData.customerEnabled !== true && privateData.customerEnabled !== false) {
              patch.customerEnabled = true;
              privateData.customerEnabled = true;
            }
            if (Object.keys(patch).length > 0) {
              patch.updatedAt = nowTs;
              tx.set(privateRef, patch, { merge: true });
            }
          }
        }

        let walletData: Record<string, unknown>;
        if (!walletSnap.exists || !walletSnap.data()) {
          walletData = {
            ownerId: actor.uid,
            currency: 'EGP',
            bookBalance: 0,
            reservedBalance: 0,
            availableBalance: 0,
            updatedAt: nowTs,
          };
          tx.set(walletRef, walletData);
        } else {
          walletData = { ...walletSnap.data()! };
        }

        const authRoleRes = resolveAuthoritativeAdminRoleFromSnapshots({
          actor: {
            uid: actor.uid,
            email: normalizedEmail,
            displayName: fallbackName,
            emailVerified: actor.emailVerified,
          },
          ownershipSnap: founderSnap,
          actorAdminSnap: adminSnap,
          actorUserSnap: {
            exists: true,
            id: actor.uid,
            data: () => userData,
          },
        });

        const canBootstrapFounder =
          !founderSnap.exists &&
          Boolean(actor.emailVerified) &&
          !inDeletionLifecycle &&
          normalizeAccountStatus(userData.accountStatus) === 'ACTIVE';

        const snapshot = this.buildAccountSnapshot({
          uid: actor.uid,
          userData,
          privateData,
          walletData,
          adminRole: authRoleRes.ok ? authRoleRes.data.role : null,
          canBootstrapFounder,
          fallbackEmail: normalizedEmail,
          fallbackDisplayName: fallbackName,
          nowIso,
        });

        const pendingFounderTransferId =
          founderSnap.exists &&
          founderSnap.data() &&
          typeof founderSnap.data()!.pendingTransferId === 'string'
            ? String(founderSnap.data()!.pendingTransferId).trim() || null
            : null;

        return {
          ok: true,
          httpStatus: 200,
          data: { snapshot, pendingFounderTransferId },
        };
      })
    );
    if (!retryRes.value.ok) return retryRes.value;
    const hydrated = await this.attachProviderCountersIfNeeded(
      { ok: true, httpStatus: retryRes.value.httpStatus, data: retryRes.value.data.snapshot },
      nowIso
    );
    if (!hydrated.ok) return hydrated;
    return {
      ok: true,
      httpStatus: hydrated.httpStatus,
      data: {
        snapshot: hydrated.data,
        pendingFounderTransferId: retryRes.value.data.pendingFounderTransferId,
      },
    };
  }

  /**
   * Updates editable Customer contact & preference fields (`displayName`, `phone`, `regionId`,
   * `defaultAddress`) on `/users/{uid}` and `/users/{uid}/private/info`.
   */
  async updateCustomerProfile(params: {
    actor: AccountActorIdentity | null | undefined;
    displayName?: string;
    phone?: string;
    regionId?: string;
    defaultAddress?: string | null;
    nowIso?: string;
  }): Promise<AccountServiceResult<CloudAccountProfileSnapshot>> {
    const actorRes = this.validateActor(params.actor);
    if (!actorRes.ok) return actorRes;
    const actor = actorRes.data;

    if (!actor.emailVerified) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_VERIFICATION_REQUIRED',
        messageEn: 'Please verify your email address before updating your profile.',
        messageAr: 'يجب توثيق البريد الإلكتروني قبل حفظ بيانات الحساب.',
      };
    }

    let cleanDisplayName: string | undefined;
    if (params.displayName !== undefined) {
      const trimmed = String(params.displayName ?? '').trim().slice(0, 120);
      if (trimmed.length < 2) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'INVALID_DISPLAY_NAME',
          messageEn: 'Display name must be at least 2 characters.',
          messageAr: 'يجب أن يكون الاسم حرفين على الأقل.',
        };
      }
      cleanDisplayName = trimmed;
    }

    let cleanPhone: string | undefined;
    if (params.phone !== undefined) {
      const rawPhone = String(params.phone ?? '').trim().slice(0, 32);
      const compactPhone = rawPhone.replace(/[\s\-().]/g, '');
      const isValidEgyptOrIntl =
        /^(\+?20|0)?1[0125][0-9]{8}$/.test(compactPhone) ||
        /^\+?[0-9]{8,15}$/.test(compactPhone);
      if (!rawPhone || !isValidEgyptOrIntl) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'INVALID_PHONE',
          messageEn: 'Enter a valid mobile phone number.',
          messageAr: 'يرجى إدخال رقم هاتف محمول صحيح.',
        };
      }
      cleanPhone = rawPhone;
    }

    let cleanRegionId: string | undefined;
    if (params.regionId !== undefined) {
      const trimmedRegion = String(params.regionId ?? '').trim().slice(0, 80);
      if (!trimmedRegion || !VALID_ID_REGEX.test(trimmedRegion)) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'INVALID_REGION_ID',
          messageEn: 'Invalid region selection.',
          messageAr: 'المنطقة المختارة غير صالحة.',
        };
      }
      cleanRegionId = trimmedRegion;
    }

    let cleanDefaultAddress: string | null | undefined;
    if (params.defaultAddress !== undefined) {
      cleanDefaultAddress =
        params.defaultAddress === null
          ? null
          : String(params.defaultAddress).trim().slice(0, 240) || null;
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowTs = this.toTimestamp(nowIso);
    const normalizedEmail = normalizeEmail(actor.email);

    const userRef = this.db.doc(`users/${actor.uid}`);
    const privateRef = this.db.doc(`users/${actor.uid}/private/info`);
    const walletRef = this.db.doc(`wallets/${actor.uid}`);
    const adminRef = this.db.doc(`admins/${actor.uid}`);
    const founderRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction<AccountServiceResult<CloudAccountProfileSnapshot>>(async (tx) => {
        const [userSnap, privateSnap, walletSnap, adminSnap, founderSnap] = await Promise.all([
          tx.get(userRef),
          tx.get(privateRef),
          tx.get(walletRef),
          tx.get(adminRef),
          tx.get(founderRef),
        ]);

        const userData: Record<string, unknown> =
          userSnap.exists && userSnap.data()
            ? { ...userSnap.data()! }
            : {
                uid: actor.uid,
                displayName: cleanDisplayName ?? actor.displayName ?? normalizedEmail.split('@')[0] ?? 'مستخدم',
                role: 'CUSTOMER',
                accountStatus: 'ACTIVE',
                profileReviewStatus: 'APPROVED',
                reviewRound: 1,
                reviewVersion: 1,
                createdAt: nowTs,
              };

        if (normalizeAccountStatus(userData.accountStatus) !== 'ACTIVE') {
          return buildInactiveAccountRejection(
            userData.accountStatus,
            'update your profile',
            'تعديل بيانات الحساب'
          );
        }

        const privateData: Record<string, unknown> =
          privateSnap.exists && privateSnap.data()
            ? { ...privateSnap.data()! }
            : {
                uid: actor.uid,
                email: normalizedEmail,
                customerEnabled: true,
              };

        if (cleanDisplayName !== undefined) {
          userData.displayName = cleanDisplayName;
        }
        if (cleanPhone !== undefined) {
          privateData.phone = cleanPhone;
        }
        if (cleanRegionId !== undefined) {
          privateData.regionId = cleanRegionId;
        }
        if (cleanDefaultAddress !== undefined) {
          privateData.defaultAddress = cleanDefaultAddress;
        }

        userData.updatedAt = nowTs;
        privateData.updatedAt = nowTs;

        tx.set(userRef, userData, { merge: true });
        tx.set(privateRef, privateData, { merge: true });

        const walletData = walletSnap.exists ? walletSnap.data() ?? {} : {};
        const authRoleRes = resolveAuthoritativeAdminRoleFromSnapshots({
          actor: {
            uid: actor.uid,
            email: normalizedEmail,
            displayName: String(userData.displayName ?? ''),
            emailVerified: actor.emailVerified,
          },
          ownershipSnap: founderSnap,
          actorAdminSnap: adminSnap,
          actorUserSnap: {
            exists: true,
            id: actor.uid,
            data: () => userData,
          },
        });

        const canBootstrapFounder =
          !founderSnap.exists &&
          Boolean(actor.emailVerified) &&
          normalizeAccountStatus(userData.accountStatus) === 'ACTIVE';

        return {
          ok: true,
          httpStatus: 200,
          data: this.buildAccountSnapshot({
            uid: actor.uid,
            userData,
            privateData,
            walletData,
            adminRole: authRoleRes.ok ? authRoleRes.data.role : null,
            canBootstrapFounder,
            fallbackEmail: normalizedEmail,
            fallbackDisplayName: String(userData.displayName ?? actor.uid),
            nowIso,
          }),
        };
      })
    );
    return this.attachProviderCountersIfNeeded(retryRes.value, nowIso);
  }

  /**
   * AUD-06: Reads authoritative public marketplace configuration (`platform_settings/global`,
   * `fee_configs`, `categories`, `regions`) merged with domain defaults (`20 / 20 / 15m / 48h`).
   */
  async getPublicMarketplaceConfig(nowIso?: string): Promise<PublicMarketplaceConfigSnapshot> {
    const refNow = nowIso ?? new Date().toISOString();
    const defaults = createInitialMarketplaceState();

    const [settingsSnap, walkingSettingsSnap, feesDocs, categoriesDocs, regionsDocs, tombSnap] =
      await Promise.all([
        this.db.doc('platform_settings/global').get(),
        this.db.doc(WALKING_DELIVERY_SETTINGS_DOC_PATH).get(),
        paginateAllSingleQueryDocs(() => this.db.collection('fee_configs')),
        paginateAllSingleQueryDocs(() => this.db.collection('categories')),
        paginateAllSingleQueryDocs(() => this.db.collection('regions')),
        this.db.doc('platform_settings/category_tombstones').get(),
      ]);

    const walkingDeliverySettings = normalizeWalkingDeliverySettings(
      walkingSettingsSnap.exists ? walkingSettingsSnap.data() ?? undefined : undefined
    );
    const rawSettings = settingsSnap.exists ? settingsSnap.data() ?? {} : {};
    const settings: PlatformSettings = {
      ...defaults.settings,
      jobOpenWindowMinutes:
        typeof rawSettings.jobOpenWindowMinutes === 'number' &&
        Number.isFinite(rawSettings.jobOpenWindowMinutes) &&
        rawSettings.jobOpenWindowMinutes >= 1
          ? Math.round(rawSettings.jobOpenWindowMinutes)
          : defaults.settings.jobOpenWindowMinutes,
      maxOpenWindowMinutes:
        typeof rawSettings.maxOpenWindowMinutes === 'number' &&
        Number.isFinite(rawSettings.maxOpenWindowMinutes) &&
        rawSettings.maxOpenWindowMinutes >= 5 &&
        rawSettings.maxOpenWindowMinutes <= 1440
          ? Math.round(rawSettings.maxOpenWindowMinutes)
          : defaults.settings.maxOpenWindowMinutes,
      communicationWindowHours:
        typeof rawSettings.communicationWindowHours === 'number' &&
        Number.isFinite(rawSettings.communicationWindowHours) &&
        rawSettings.communicationWindowHours >= 1
          ? Math.round(rawSettings.communicationWindowHours)
          : defaults.settings.communicationWindowHours,
      minTopUpEgp:
        typeof rawSettings.minTopUpEgp === 'number' &&
        Number.isFinite(rawSettings.minTopUpEgp) &&
        rawSettings.minTopUpEgp >= 1
          ? Number(rawSettings.minTopUpEgp)
          : defaults.settings.minTopUpEgp,
      defaultCustomerFeeEgp:
        typeof rawSettings.defaultCustomerFeeEgp === 'number' &&
        Number.isFinite(rawSettings.defaultCustomerFeeEgp) &&
        rawSettings.defaultCustomerFeeEgp >= 0
          ? Number(rawSettings.defaultCustomerFeeEgp)
          : defaults.settings.defaultCustomerFeeEgp,
      defaultProviderFeeEgp:
        typeof rawSettings.defaultProviderFeeEgp === 'number' &&
        Number.isFinite(rawSettings.defaultProviderFeeEgp) &&
        rawSettings.defaultProviderFeeEgp >= 0
          ? Number(rawSettings.defaultProviderFeeEgp)
          : defaults.settings.defaultProviderFeeEgp,
      defaultCommercialFeeEgp:
        typeof rawSettings.defaultCommercialFeeEgp === 'number' &&
        Number.isFinite(rawSettings.defaultCommercialFeeEgp) &&
        rawSettings.defaultCommercialFeeEgp >= 0
          ? Number(rawSettings.defaultCommercialFeeEgp)
          : defaults.settings.defaultCommercialFeeEgp,
    };

    const activeFeeDocs = feesDocs.filter((d) => Boolean(d.data()) && !d.data()!.deleted);
    const feeConfigs: MatchFeeConfig[] =
      feesDocs.length === 0 && !settingsSnap.exists
        ? defaults.feeConfigs
        : activeFeeDocs.map((d) => {
            const fd = d.data()!;
            return {
              id: d.id,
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
              amountEgp: Number(fd.amountEgp ?? 20),
              updatedAt: toIsoString(fd.updatedAt, refNow),
            };
          });

    const rawTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
    const deletedCategoryIds = new Set<string>(
      Array.isArray(rawTombDeleted)
        ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
        : []
    );

    const categoryMap = new Map<string, ServiceCategory>();
    for (const defCat of defaults.categories) {
      if (!deletedCategoryIds.has(defCat.id)) {
        categoryMap.set(defCat.id, { ...defCat });
      }
    }
    for (const doc of categoriesDocs) {
      const cd = doc.data();
      if (!cd || deletedCategoryIds.has(doc.id)) continue;
      const base = categoryMap.get(doc.id);
      const rawApplicability = cd.activityApplicability ?? cd.activityType;
      categoryMap.set(doc.id, {
        id: doc.id,
        slug: typeof cd.slug === 'string' && cd.slug ? cd.slug : base?.slug ?? doc.id,
        parentId:
          typeof cd.parentId === 'string'
            ? cd.parentId
            : cd.parentId === null
              ? null
              : base?.parentId ?? null,
        nameAr: typeof cd.nameAr === 'string' && cd.nameAr ? cd.nameAr : base?.nameAr ?? doc.id,
        nameEn: typeof cd.nameEn === 'string' && cd.nameEn ? cd.nameEn : base?.nameEn ?? doc.id,
        activityApplicability:
          rawApplicability === 'SERVICES' ||
          rawApplicability === 'PRODUCTS_AND_GOODS' ||
          rawApplicability === 'BOTH'
            ? rawApplicability
            : base?.activityApplicability ?? 'SERVICES',
        isActive: typeof cd.isActive === 'boolean' ? cd.isActive : base?.isActive ?? true,
        openWindowMinutes:
          typeof cd.openWindowMinutes === 'number' && Number.isFinite(cd.openWindowMinutes)
            ? Math.round(cd.openWindowMinutes)
            : cd.openWindowMinutes === null
              ? null
              : base?.openWindowMinutes ?? null,
        noticeAr:
          cd.noticeAr === null
            ? null
            : typeof cd.noticeAr === 'string'
              ? cd.noticeAr
              : base?.noticeAr ?? null,
        noticeEn:
          cd.noticeEn === null
            ? null
            : typeof cd.noticeEn === 'string'
              ? cd.noticeEn
              : base?.noticeEn ?? null,
      });
    }

    const regionMap = new Map<string, AdminRegion>();
    for (const defReg of defaults.regions) {
      regionMap.set(defReg.id, { ...defReg });
    }
    for (const doc of regionsDocs) {
      const rd = doc.data();
      if (!rd) continue;
      const base = regionMap.get(doc.id);
      const centerObj =
        rd.center && typeof rd.center === 'object'
          ? (rd.center as Record<string, unknown>)
          : null;
      const lat =
        typeof centerObj?.lat === 'number'
          ? centerObj.lat
          : typeof rd.centerLat === 'number'
            ? rd.centerLat
            : base?.center.lat ?? 30.0444;
      const lng =
        typeof centerObj?.lng === 'number'
          ? centerObj.lng
          : typeof rd.centerLng === 'number'
            ? rd.centerLng
            : base?.center.lng ?? 31.2357;
      regionMap.set(doc.id, {
        id: doc.id,
        nameAr:
          typeof rd.nameAr === 'string'
            ? rd.nameAr
            : typeof rd.districtAr === 'string'
              ? rd.districtAr
              : base?.nameAr ?? doc.id,
        nameEn:
          typeof rd.nameEn === 'string'
            ? rd.nameEn
            : typeof rd.districtEn === 'string'
              ? rd.districtEn
              : base?.nameEn ?? doc.id,
        governorateAr:
          typeof rd.governorateAr === 'string' ? rd.governorateAr : base?.governorateAr ?? 'القاهرة',
        governorateEn:
          typeof rd.governorateEn === 'string' ? rd.governorateEn : base?.governorateEn ?? 'Cairo',
        center: { lat, lng },
        isActive: typeof rd.isActive === 'boolean' ? rd.isActive : base?.isActive ?? true,
      });
    }

    return {
      settings,
      walkingDeliverySettings,
      feeConfigs,
      categories: Array.from(categoryMap.values()),
      regions: Array.from(regionMap.values()),
    };
  }

  /**
   * Returns complete server-authoritative state for the signed-in user:
   * account + provider profile + wallet balance + recent ledgers + reservations + jobs + matches + promos
   * + incomingFounderTransfer + marketplaceConfig + provider workflows + reviews.
   */
  async getAccountState(params: {
    actor: AccountActorIdentity | null | undefined;
    nowIso?: string;
  }): Promise<AccountServiceResult<CloudAccountStateSnapshot>> {
    const bootInternal = await this.bootstrapAccountInternal({
      actor: params.actor,
      nowIso: params.nowIso,
    });
    if (!bootInternal.ok) return bootInternal;

    const bootRes = {
      ok: true as const,
      httpStatus: bootInternal.httpStatus,
      data: bootInternal.data.snapshot,
    };
    const pendingTransferId = bootInternal.data.pendingFounderTransferId;
    const uid = bootRes.data.uid;
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);

    const [
      ledgerDocs,
      reservationDocs,
      jobDocs,
      customerMatchDocs,
      providerMatchDocs,
      promotionDocs,
      marketplaceConfig,
      catReqDocs,
      reclassReqDocs,
      serviceDocs,
      customerReviewDocs,
      providerReviewDocs,
      profileReviewDocs,
      pendingTransferSnap,
    ] = await Promise.all([
      paginateAllSingleQueryDocs(() => this.db.collection(`wallets/${uid}/ledgers`)),
      paginateAllSingleQueryDocs(() =>
        this.db.collection('job_reservations').where('customerId', '==', uid)
      ),
      paginateAllSingleQueryDocs(() =>
        this.db.collection('jobs').where('customerId', '==', uid)
      ),
      paginateAllSingleQueryDocs(() =>
        this.db.collection('matches').where('customerId', '==', uid)
      ),
      paginateAllSingleQueryDocs(() =>
        this.db.collection('matches').where('providerId', '==', uid)
      ),
      // Single-field equality query returns ACTIVE, USED, and EXPIRED history without extra composite index
      paginateAllSingleQueryDocs(() =>
        this.db.collection('promotions').where('targetUserId', '==', uid)
      ),
      this.getPublicMarketplaceConfig(nowIso),
      paginateAllSingleQueryDocs(() =>
        this.db.collection('category_requests').where('providerId', '==', uid)
      ),
      paginateAllSingleQueryDocs(() =>
        this.db.collection('reclassification_requests').where('providerId', '==', uid)
      ),
      paginateAllSingleQueryDocs(() =>
        this.db.collection('provider_services').where('providerId', '==', uid)
      ),
      paginateAllSingleQueryDocs(() =>
        this.db.collection('reviews').where('customerId', '==', uid)
      ),
      paginateAllSingleQueryDocs(() =>
        this.db.collection('reviews').where('providerId', '==', uid)
      ),
      paginateAllSingleQueryDocs(() =>
        this.db.collection('profile_reviews').where('profileOwnerId', '==', uid)
      ),
      pendingTransferId && VALID_ID_REGEX.test(pendingTransferId)
        ? this.db.doc(`founder_transfers/${pendingTransferId}`).get()
        : Promise.resolve(null),
    ]);

    let incomingFounderTransfer: FounderTransferRecord | null = null;
    if (pendingTransferSnap && pendingTransferSnap.exists && pendingTransferSnap.data()) {
      const td = pendingTransferSnap.data()!;
      const expiresAtIso = toIsoString(td.expiresAt, '');
      const expiresMs = Date.parse(expiresAtIso);
      if (
        td.toUid === uid &&
        td.status === 'PENDING' &&
        Number.isFinite(expiresMs) &&
        expiresMs > nowMs
      ) {
        incomingFounderTransfer = {
          id: pendingTransferSnap.id,
          fromUid: String(td.fromUid ?? ''),
          fromEmail: String(td.fromEmail ?? ''),
          toUid: String(td.toUid ?? ''),
          toEmail: String(td.toEmail ?? ''),
          status: 'PENDING',
          reason: typeof td.reason === 'string' ? td.reason : '',
          idempotencyKey: typeof td.idempotencyKey === 'string' ? td.idempotencyKey : '',
          expiresAt: expiresAtIso,
          createdAt: toIsoString(td.createdAt ?? td.initiatedAt, nowIso),
          updatedAt: toIsoString(td.updatedAt ?? td.createdAt ?? td.initiatedAt, nowIso),
          completedAt: null,
          cancelledAt: null,
          cancelledBy: null,
          cancelReason: null,
        };
      }
    }

    const ledgers: CloudAccountLedgerItem[] = ledgerDocs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const data = d.data()!;
        const entryType = parseLedgerEntryType(data.entryType);
        const amountEgp = Number(data.amount ?? data.amountEgp ?? 0);
        const noteText =
          typeof data.note === 'string' && data.note.trim()
            ? data.note.trim()
            : entryType === 'TOP_UP'
            ? `Top-up ${amountEgp} EGP`
            : entryType;
        return {
          id: typeof data.id === 'string' && data.id ? data.id : d.id,
          userId: uid,
          entryType,
          amountEgp,
          noteAr: typeof data.noteAr === 'string' && data.noteAr ? data.noteAr : noteText,
          noteEn: typeof data.noteEn === 'string' && data.noteEn ? data.noteEn : noteText,
          idempotencyKey:
            typeof data.idempotencyKey === 'string' ? data.idempotencyKey : undefined,
          createdAt: toIsoString(data.createdAt, nowIso),
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const reservations = reservationDocs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const data = d.data()!;
        return {
          ...data,
          id: d.id,
          createdAt: toIsoString(data.createdAt, nowIso),
          updatedAt: toIsoString(data.updatedAt, nowIso),
        };
      });

    const jobsById = new Map<string, Record<string, unknown> & { id: string }>();
    for (const d of jobDocs) {
      const data = d.data();
      if (!data || data.status === 'DELETED') continue;
      jobsById.set(d.id, {
        ...data,
        id: d.id,
        expiresAt: toIsoString(data.expiresAt, nowIso),
        createdAt: toIsoString(data.createdAt, nowIso),
        updatedAt: toIsoString(data.updatedAt, nowIso),
      });
    }

    const matchMap = new Map<string, Record<string, unknown> & { id: string }>();
    for (const docs of [customerMatchDocs, providerMatchDocs]) {
      for (const d of docs) {
        const data = d.data();
        if (!data) continue;
        const createdAtIso = toIsoString(data.createdAt, nowIso);
        const hoursRaw = Number(data.communicationWindowHours);
        const commHours =
          Number.isFinite(hoursRaw) && hoursRaw >= 1 && hoursRaw <= 720
            ? Math.round(hoursRaw)
            : marketplaceConfig.settings.communicationWindowHours;
        const explicitExpires = data.communicationExpiresAt
          ? toIsoString(data.communicationExpiresAt, '')
          : '';
        const createdMs = Date.parse(createdAtIso);
        const explicitMs = explicitExpires ? Date.parse(explicitExpires) : NaN;
        const communicationExpiresAt =
          explicitExpires &&
          Number.isFinite(explicitMs) &&
          (!Number.isFinite(createdMs) || explicitMs > createdMs)
            ? explicitExpires
            : new Date(
                (Number.isFinite(createdMs) ? createdMs : Date.parse(nowIso)) +
                  commHours * 3_600_000
              ).toISOString();

        matchMap.set(d.id, {
          ...data,
          id: d.id,
          createdAt: createdAtIso,
          communicationWindowHours: commHours,
          communicationExpiresAt,
        });
      }
    }

    // Hydrate matched jobs (for provider-side views) & recent match chat messages (bounded)
    const matchEntries = Array.from(matchMap.values()).sort((a, b) =>
      String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))
    );
    const missingJobIds = Array.from(
      new Set(
        matchEntries
          .map((m) => (typeof m.jobId === 'string' && m.jobId ? m.jobId : m.id))
          .filter((jid) => jid && !jobsById.has(jid))
      )
    ).slice(0, 15);

    const recentMatchIdsForChat = matchEntries.slice(0, 10).map((m) => m.id);
    const missingCounterpartIds = Array.from(
      new Set(
        matchEntries
          .slice(0, 10)
          .flatMap((m) => {
            const needCust =
              !m.customerDisplayName || !m.customerPhoneRevealed ? [String(m.customerId ?? '')] : [];
            const needProv =
              !m.providerDisplayName || !m.providerPhoneRevealed ? [String(m.providerId ?? '')] : [];
            return [...needCust, ...needProv];
          })
          .filter((id) => Boolean(id) && id !== uid)
      )
    ).slice(0, 15);

    const [extraJobSnaps, matchMessageSnaps, counterpartUserSnaps, counterpartPrivSnaps] =
      await Promise.all([
        Promise.all(missingJobIds.map((jid) => this.db.doc(`jobs/${jid}`).get())),
        Promise.all(
          recentMatchIdsForChat.map((mid) =>
            this.db
              .collection(`matches/${mid}/messages`)
              .orderBy('createdAt', 'desc')
              .limit(50)
              .get()
          )
        ),
        Promise.all(missingCounterpartIds.map((cid) => this.db.doc(`users/${cid}`).get())),
        Promise.all(missingCounterpartIds.map((cid) => this.db.doc(`users/${cid}/private/info`).get())),
      ]);

    for (const jSnap of extraJobSnaps) {
      if (!jSnap.exists || !jSnap.data()) continue;
      const data = jSnap.data()!;
      jobsById.set(jSnap.id, {
        ...data,
        id: jSnap.id,
        expiresAt: toIsoString(data.expiresAt, nowIso),
        createdAt: toIsoString(data.createdAt, nowIso),
        updatedAt: toIsoString(data.updatedAt, nowIso),
      });
    }

    const counterpartMeta = new Map<string, { displayName?: string; phone?: string }>();
    missingCounterpartIds.forEach((cid, idx) => {
      const uData = counterpartUserSnaps[idx]?.exists ? counterpartUserSnaps[idx].data() ?? {} : {};
      const pData = counterpartPrivSnaps[idx]?.exists ? counterpartPrivSnaps[idx].data() ?? {} : {};
      counterpartMeta.set(cid, {
        displayName:
          typeof uData.displayName === 'string' && uData.displayName.trim()
            ? uData.displayName.trim()
            : undefined,
        phone:
          typeof pData.phone === 'string' && pData.phone.trim()
            ? pData.phone.trim()
            : typeof uData.phone === 'string' && uData.phone.trim()
              ? uData.phone.trim()
              : undefined,
      });
    });

    const enrichedMatches = matchEntries.map((m) => {
      const jid = typeof m.jobId === 'string' && m.jobId ? m.jobId : m.id;
      const jobDoc = jobsById.get(jid);
      const custId = String(m.customerId ?? '');
      const provId = String(m.providerId ?? '');
      const custMeta = counterpartMeta.get(custId);
      const provMeta = counterpartMeta.get(provId);
      return {
        ...m,
        craftId: typeof m.craftId === 'string' && m.craftId ? m.craftId : jobDoc?.craftId,
        activityType:
          typeof m.activityType === 'string' && m.activityType
            ? m.activityType
            : jobDoc?.activityType,
        jobTitle:
          typeof m.jobTitle === 'string' && m.jobTitle
            ? m.jobTitle
            : typeof jobDoc?.title === 'string'
              ? jobDoc.title
              : undefined,
        customerDisplayName:
          typeof m.customerDisplayName === 'string' && m.customerDisplayName
            ? m.customerDisplayName
            : custId === uid
              ? bootRes.data.displayName
              : custMeta?.displayName,
        providerDisplayName:
          typeof m.providerDisplayName === 'string' && m.providerDisplayName
            ? m.providerDisplayName
            : provId === uid
              ? bootRes.data.providerProfile?.displayName || bootRes.data.displayName
              : provMeta?.displayName,
        customerPhoneRevealed:
          typeof m.customerPhoneRevealed === 'string' && m.customerPhoneRevealed
            ? m.customerPhoneRevealed
            : custId === uid
              ? bootRes.data.phone
              : custMeta?.phone ?? '',
        providerPhoneRevealed:
          typeof m.providerPhoneRevealed === 'string' && m.providerPhoneRevealed
            ? m.providerPhoneRevealed
            : provId === uid
              ? bootRes.data.providerProfile?.phone || bootRes.data.phone
              : provMeta?.phone ?? '',
      };
    });

    const chatMessages: Array<Record<string, unknown> & { id: string }> = [];
    for (let i = 0; i < recentMatchIdsForChat.length; i += 1) {
      const mid = recentMatchIdsForChat[i];
      const matchObj = matchMap.get(mid);
      const provId = String(matchObj?.providerId ?? '');
      const snap = matchMessageSnaps[i];
      if (!snap) continue;
      for (const d of [...snap.docs].reverse()) {
        const data = d.data();
        if (!data) continue;
        const senderId = String(data.senderId ?? '');
        chatMessages.push({
          ...data,
          id: typeof data.id === 'string' && data.id ? data.id : d.id,
          matchId: mid,
          senderId,
          senderRole:
            data.senderRole === 'PROVIDER' || senderId === provId ? 'PROVIDER' : 'CUSTOMER',
          body: String(data.body ?? ''),
          createdAt: toIsoString(data.createdAt, nowIso),
        });
      }
    }

    const promotions = promotionDocs
      .filter((d) => {
        const data = d.data();
        return Boolean(data) && (data!.discountType === 'FREE_MATCH' || !data!.discountType);
      })
      .map((d) => {
        const data = d.data()!;
        const validToIso = toIsoString(data.validTo, nowIso);
        const rawStatus = String(data.status ?? 'ACTIVE');
        const effectiveStatus =
          rawStatus === 'ACTIVE' && Date.parse(validToIso) <= nowMs
            ? 'EXPIRED'
            : rawStatus === 'USED' || rawStatus === 'EXPIRED'
              ? rawStatus
              : 'ACTIVE';
        return {
          id: d.id,
          targetUserId: uid,
          targetRole: data.targetRole === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER',
          discountType: 'FREE_MATCH',
          status: effectiveStatus,
          titleAr:
            typeof data.titleAr === 'string' && data.titleAr
              ? data.titleAr
              : 'هدية مطابقة مجانية مؤقتة',
          titleEn:
            typeof data.titleEn === 'string' && data.titleEn
              ? data.titleEn
              : 'Temporary Free-Match Gift Credit',
          note: typeof data.note === 'string' ? data.note : null,
          grantGroupId: typeof data.grantGroupId === 'string' ? data.grantGroupId : null,
          validFrom: toIsoString(data.validFrom, nowIso),
          validTo: validToIso,
          usedAt: data.usedAt ? toIsoString(data.usedAt, nowIso) : null,
          usedOnMatchId: typeof data.usedOnMatchId === 'string' ? data.usedOnMatchId : null,
          earmarkedJobId: typeof data.earmarkedJobId === 'string' ? data.earmarkedJobId : null,
          createdAt: toIsoString(data.createdAt, nowIso),
        };
      })
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

    const categoryRequests: CategoryChangeRequest[] = catReqDocs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const r = d.data()!;
        const rawReqType = String(r.requestType ?? '');
        const requestType: CategoryRequestType =
          rawReqType === 'CHANGE_PRIMARY' || rawReqType === 'CHANGE_PRIMARY_CATEGORY'
            ? 'CHANGE_PRIMARY'
            : rawReqType === 'REMOVE_SECONDARY' || rawReqType === 'REMOVE_SECONDARY_CATEGORY'
              ? 'REMOVE_SECONDARY'
              : 'ADD_SECONDARY';
        const status: CategoryChangeRequest['status'] =
          r.status === 'APPROVED' || r.status === 'REJECTED' || r.status === 'DECLINED'
            ? r.status
            : 'PENDING_REVIEW';
        return {
          id: d.id,
          providerId: uid,
          requestType,
          targetCategoryId: String(r.targetCategoryId ?? ''),
          retainOldPrimaryAsSecondary: Boolean(r.retainOldPrimaryAsSecondary),
          reconciliationPlan: Array.isArray(r.reconciliationPlan)
            ? (r.reconciliationPlan as CategoryChangeRequest['reconciliationPlan'])
            : [],
          reason: String(r.reason ?? ''),
          status,
          adminNote: typeof r.adminNote === 'string' ? r.adminNote : null,
          createdAt: toIsoString(r.createdAt, nowIso),
          decidedAt: r.decidedAt ? toIsoString(r.decidedAt, nowIso) : null,
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const reclassificationRequests: ProviderReclassificationRequest[] = reclassReqDocs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const r = d.data()!;
        const status: ProviderReclassificationRequest['status'] =
          r.status === 'AWAITING_PROVIDER_CONFIRMATION' || r.status === 'AWAITING_PROVIDER_CONSENT'
            ? 'AWAITING_PROVIDER_CONFIRMATION'
            : r.status === 'APPROVED' || r.status === 'REJECTED' || r.status === 'DECLINED'
              ? r.status
              : 'PENDING_REVIEW';
        return {
          id: d.id,
          providerId: uid,
          initiatedBy: (r.initiatedBy === 'ADMIN' ? 'ADMIN' : 'PROVIDER') as 'ADMIN' | 'PROVIDER',
          targetProviderType: parseProviderType(r.targetProviderType),
          targetActivityType: parseActivityType(r.targetActivityType),
          storefrontPhotoUrl:
            typeof r.storefrontPhotoUrl === 'string' ? r.storefrontPhotoUrl : null,
          status,
          reason: String(r.reason ?? ''),
          adminNote: typeof r.adminNote === 'string' ? r.adminNote : null,
          createdAt: toIsoString(r.createdAt, nowIso),
          decidedAt: r.decidedAt ? toIsoString(r.decidedAt, nowIso) : null,
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const providerServices: ProviderServiceListing[] = serviceDocs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const s = d.data()!;
        return {
          id: d.id,
          providerId: uid,
          categoryId: String(s.categoryId ?? bootRes.data.providerProfile?.primaryCategoryId ?? 'cat_plumbing'),
          titleAr: String(s.titleAr ?? s.title ?? ''),
          titleEn: String(s.titleEn ?? s.title ?? ''),
          activityType: s.activityType === 'PRODUCTS_AND_GOODS' ? 'PRODUCTS_AND_GOODS' : 'SERVICES',
          isActive: s.isActive !== false,
        };
      });

    const reviewMap = new Map<string, Record<string, unknown> & { id: string }>();
    for (const docs of [customerReviewDocs, providerReviewDocs]) {
      for (const d of docs) {
        const r = d.data();
        if (!r) continue;
        reviewMap.set(d.id, {
          ...r,
          id: d.id,
          matchId: String(r.matchId ?? d.id),
          jobId: String(r.jobId ?? r.matchId ?? d.id),
          customerId: String(r.customerId ?? ''),
          providerId: String(r.providerId ?? ''),
          rating: Number(r.rating ?? 5),
          comment: String(r.comment ?? ''),
          isHidden: Boolean(r.isHidden),
          createdAt: toIsoString(r.createdAt, nowIso),
        });
      }
    }

    const sortedProfileReviews = profileReviewDocs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const pr = d.data()!;
        return {
          id: d.id,
          decisionType: String(pr.decisionType ?? ''),
          reviewRound: Math.max(1, Math.round(Number(pr.reviewRound ?? 1))),
          reason: typeof pr.reason === 'string' ? pr.reason : '',
          requestedFields:
            pr.requestedFields && typeof pr.requestedFields === 'object' && !Array.isArray(pr.requestedFields)
              ? (pr.requestedFields as Partial<Record<CorrectionFieldKey, string>>)
              : {},
          createdAt: toIsoString(pr.createdAt, nowIso),
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const currentReviewRound = Math.max(1, Math.round(Number(bootRes.data.reviewRound ?? 1)));
    const kycTasks: KycReviewTask[] = sortedProfileReviews
      .map((rec, idx) => {
        if (rec.decisionType !== 'CHANGES_REQUESTED') return null;
        const isOpen =
          idx === 0 &&
          rec.reviewRound >= currentReviewRound &&
          (bootRes.data.kycStatus === 'PENDING_REVIEW' ||
            bootRes.data.profileReviewStatus === 'PENDING_REVIEW');
        return {
          id: rec.id,
          providerId: uid,
          reviewRound: rec.reviewRound,
          status: isOpen ? ('OPEN' as const) : ('RESOLVED' as const),
          requestedFields: rec.requestedFields,
          adminNote: rec.reason,
          createdAt: rec.createdAt,
          resolvedAt: isOpen ? null : sortedProfileReviews[idx - 1]?.createdAt ?? bootRes.data.updatedAt,
        };
      })
      .filter((t): t is KycReviewTask => Boolean(t));

    const sortedJobs = Array.from(jobsById.values()).sort((a, b) =>
      String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))
    );

    return {
      ok: true,
      httpStatus: 200,
      data: {
        account: bootRes.data,
        ledgers,
        reservations,
        jobs: sortedJobs,
        matches: enrichedMatches,
        chatMessages,
        promotions,
        incomingFounderTransfer,
        marketplaceConfig,
        categoryRequests,
        reclassificationRequests,
        providerServices,
        reviews: Array.from(reviewMap.values()),
        kycTasks,
      },
    };
  }

  /**
   * Activates or resubmits a real Provider Profile bound strictly to the authenticated
   * `actor.uid` so it immediately enters the Admin Profile Review / KYC queue.
   * Preserves `customerEnabled: true` in `/users/{uid}/private/info` so dual-portal
   * users keep access to Customer Portal & Paymob top-ups while blocking self-match.
   */
  async activateProviderProfile(
    input: ActivateProviderInput
  ): Promise<AccountServiceResult<CloudAccountProfileSnapshot>> {
    const actorRes = this.validateActor(input.actor);
    if (!actorRes.ok) return actorRes;
    const actor = actorRes.data;

    const displayName = (input.displayName ?? actor.displayName ?? '').trim().slice(0, 120);
    const phone = (input.phone ?? '').trim().slice(0, 32);
    const baseAddress = (input.baseAddress ?? '').trim().slice(0, 240);
    const primaryCategoryId = (input.primaryCategoryId ?? '').trim().slice(0, 80);
    const secondaryCategoryIds = clampStringArray(input.secondaryCategoryIds, 10).filter(
      (id) => id !== primaryCategoryId
    );
    const workRegionIds = clampStringArray(input.workRegionIds, 20);
    const providerType = parseProviderType(input.providerType);
    const activityType = parseActivityType(input.activityType);
    const rawFront = typeof input.nationalIdFrontUrl === 'string' ? input.nationalIdFrontUrl.trim() : '';
    const rawBack = typeof input.nationalIdBackUrl === 'string' ? input.nationalIdBackUrl.trim() : '';
    const rawStorefront =
      typeof input.storefrontPhotoUrl === 'string' ? input.storefrontPhotoUrl.trim() : '';
    const radiusMeters = Math.max(
      300,
      Math.min(5000, Math.round(Number(input.customMatchRadiusMeters ?? 2500)))
    );

    if (displayName.length < 2) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_DISPLAY_NAME',
        messageEn: 'Display name must be at least 2 characters.',
        messageAr: 'يرجى كتابة الاسم الكامل (حرفان على الأقل).',
      };
    }
    if (phone.length < 8) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_PHONE',
        messageEn: 'A valid phone number is required.',
        messageAr: 'يرجى إدخال رقم هاتف صحيح للتواصل بعد المطابقة.',
      };
    }
    if (!primaryCategoryId) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'CATEGORY_REQUIRED',
        messageEn: 'Primary service category is required.',
        messageAr: 'يرجى اختيار التخصص أو الفئة الأساسية.',
      };
    }
    if (workRegionIds.length === 0) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'REGION_REQUIRED',
        messageEn: 'At least one service region is required.',
        messageAr: 'يرجى اختيار منطقة عمل واحدة على الأقل.',
      };
    }
    if (baseAddress.length < 3) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'ADDRESS_REQUIRED',
        messageEn: 'Base address details must be at least 3 characters.',
        messageAr: 'يرجى إدخال عنوان العمل بالتفصيل (3 أحرف على الأقل).',
      };
    }
    if (!isValidCoordinate({ lat: input.lat, lng: input.lng })) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_COORDINATES',
        messageEn: 'Valid latitude and longitude coordinates are required.',
        messageAr: 'الإحداثيات الجغرافية غير صالحة.',
      };
    }
    if (!rawFront || !rawBack) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'MISSING_REQUIRED_KYC_DOCUMENTS',
        messageEn: 'National ID front and back photos are required.',
        messageAr: 'يجب رفع صورتي وجه وظهر البطاقة الشخصية قبل الإرسال للمراجعة.',
      };
    }

    const frontCheck = validateSubmittedKycObjectPath({
      rawValue: rawFront,
      ownerUid: actor.uid,
      docKey: 'national_id_front_url',
    });
    if (!frontCheck.ok) {
      return {
        ok: false,
        httpStatus: frontCheck.code === 'FORBIDDEN_KYC_OBJECT_OWNER' ? 403 : 400,
        code: frontCheck.code,
        messageEn: frontCheck.messageEn,
        messageAr: frontCheck.messageAr,
      };
    }

    const backCheck = validateSubmittedKycObjectPath({
      rawValue: rawBack,
      ownerUid: actor.uid,
      docKey: 'national_id_back_url',
    });
    if (!backCheck.ok) {
      return {
        ok: false,
        httpStatus: backCheck.code === 'FORBIDDEN_KYC_OBJECT_OWNER' ? 403 : 400,
        code: backCheck.code,
        messageEn: backCheck.messageEn,
        messageAr: backCheck.messageAr,
      };
    }

    const requiresStorefront = requiresStorefrontForProviderType(providerType);
    if (requiresStorefront && !rawStorefront) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'STOREFRONT_PHOTO_REQUIRED',
        messageEn: 'Storefront photo is required for shop, trader, or hybrid provider accounts.',
        messageAr: 'صورة واجهة المحل أو المعرض مطلوبة لهذا النوع من مقدمي الخدمة.',
      };
    }

    let storefrontUrl = '';
    if (rawStorefront) {
      const storefrontCheck = validateSubmittedKycObjectPath({
        rawValue: rawStorefront,
        ownerUid: actor.uid,
        docKey: 'storefront_photo_url',
      });
      if (!storefrontCheck.ok) {
        return {
          ok: false,
          httpStatus: storefrontCheck.code === 'FORBIDDEN_KYC_OBJECT_OWNER' ? 403 : 400,
          code: storefrontCheck.code,
          messageEn: storefrontCheck.messageEn,
          messageAr: storefrontCheck.messageAr,
        };
      }
      storefrontUrl = storefrontCheck.objectPath;
    }

    const frontUrl = frontCheck.objectPath;
    const backUrl = backCheck.objectPath;

    const geo = computeGeoFields({ lat: input.lat, lng: input.lng });
    const nowIso = input.nowIso ?? new Date().toISOString();
    const nowTs = this.toTimestamp(nowIso);
    const normalizedEmail = normalizeEmail(actor.email);

    const userRef = this.db.doc(`users/${actor.uid}`);
    const privateRef = this.db.doc(`users/${actor.uid}/private/info`);
    const walletRef = this.db.doc(`wallets/${actor.uid}`);
    const adminRef = this.db.doc(`admins/${actor.uid}`);
    const founderRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);
    const categoryRef = this.db.doc(`categories/${primaryCategoryId}`);
    const categoryLockRef = this.db.doc(`category_deletion_locks/${primaryCategoryId}`);
    const secondaryCatRefs = secondaryCategoryIds.map((secId) => ({
      secId,
      catRef: this.db.doc(`categories/${secId}`),
      lockRef: this.db.doc(`category_deletion_locks/${secId}`),
    }));
    const tombRef = this.db.doc('platform_settings/category_tombstones');
    const walkingSettingsRef = this.db.doc(WALKING_DELIVERY_SETTINGS_DOC_PATH);
    const seedCategories = createInitialMarketplaceState(nowIso).categories;

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction<AccountServiceResult<CloudAccountProfileSnapshot>>(async (tx) => {
        const [
          userSnap,
          privateSnap,
          walletSnap,
          adminSnap,
          founderSnap,
          categorySnap,
          categoryLockSnap,
          tombSnap,
          walkingSettingsSnap,
          ...secondarySnaps
        ] = await Promise.all([
          tx.get(userRef),
          tx.get(privateRef),
          tx.get(walletRef),
          tx.get(adminRef),
          tx.get(founderRef),
          tx.get(categoryRef),
          tx.get(categoryLockRef),
          tx.get(tombRef),
          tx.get(walkingSettingsRef),
          ...secondaryCatRefs.flatMap((entry) => [tx.get(entry.catRef), tx.get(entry.lockRef)]),
        ]);

        const walkingSettings = normalizeWalkingDeliverySettings(
          walkingSettingsSnap.exists ? walkingSettingsSnap.data() ?? undefined : undefined
        );
        const requestsWalkingCategory =
          isWalkingDeliveryCategory(primaryCategoryId) ||
          secondaryCategoryIds.some((secId) => isWalkingDeliveryCategory(secId));
        if (requestsWalkingCategory && !walkingSettings.enabled) {
          return {
            ok: false,
            httpStatus: 403,
            code: 'WALKING_DELIVERY_DISABLED',
            messageEn: WALKING_DELIVERY_COPY.disabledEn,
            messageAr: WALKING_DELIVERY_COPY.disabledAr,
          };
        }
        const effectiveRadiusMeters = clampProviderRadiusForWalkingDelivery({
          radiusMeters,
          primaryCategoryId,
          walkingSettings,
        });

        if (isCategoryDeletionLockedSnap(categoryLockSnap)) {
          return {
            ok: false,
            httpStatus: 409,
            code: 'CATEGORY_DELETION_IN_PROGRESS',
            messageEn: `Primary category "${primaryCategoryId}" is currently undergoing deletion verification.`,
            messageAr: 'التخصص الأساسي المختار قيد التحقق للحذف حالياً.',
          };
        }

        const rawTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
        const deletedIds = Array.isArray(rawTombDeleted)
          ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
          : [];
        const seedCat = seedCategories.find((c) => c.id === primaryCategoryId);
        if (deletedIds.includes(primaryCategoryId) || (!categorySnap.exists && !seedCat)) {
          return {
            ok: false,
            httpStatus: 404,
            code: 'CATEGORY_NOT_FOUND',
            messageEn: `Primary category "${primaryCategoryId}" was not found.`,
            messageAr: 'التخصص الأساسي المختار غير موجود أو تم حذفه.',
          };
        }
        const catData = categorySnap.exists ? categorySnap.data() ?? {} : {};
        const catIsActive =
          typeof catData.isActive === 'boolean' ? catData.isActive : seedCat?.isActive ?? true;
        if (!catIsActive) {
          return {
            ok: false,
            httpStatus: 400,
            code: 'CATEGORY_INACTIVE',
            messageEn: 'Selected primary category is currently inactive.',
            messageAr: 'التخصص الأساسي المختار معطل حالياً.',
          };
        }
        for (let idx = 0; idx < secondaryCatRefs.length; idx += 1) {
          const secId = secondaryCatRefs[idx].secId;
          const secCatSnap = secondarySnaps[idx * 2];
          const secLockSnap = secondarySnaps[idx * 2 + 1];
          if (isCategoryDeletionLockedSnap(secLockSnap)) {
            return {
              ok: false,
              httpStatus: 409,
              code: 'CATEGORY_DELETION_IN_PROGRESS',
              messageEn: `Secondary category "${secId}" is currently undergoing deletion verification.`,
              messageAr: 'أحد التخصصات الفرعية قيد التحقق للحذف حالياً.',
            };
          }
          const secSeed = seedCategories.find((c) => c.id === secId);
          if (deletedIds.includes(secId) || (!secCatSnap.exists && !secSeed)) {
            return {
              ok: false,
              httpStatus: 404,
              code: 'CATEGORY_NOT_FOUND',
              messageEn: `Secondary category "${secId}" was not found.`,
              messageAr: 'أحد التخصصات الفرعية المختارة غير موجود أو تم حذفه.',
            };
          }
          const secData = secCatSnap.exists ? secCatSnap.data() ?? {} : {};
          const secActive =
            typeof secData.isActive === 'boolean' ? secData.isActive : secSeed?.isActive ?? true;
          if (!secActive) {
            return {
              ok: false,
              httpStatus: 400,
              code: 'CATEGORY_INACTIVE',
              messageEn: `Secondary category "${secId}" is currently inactive.`,
              messageAr: 'أحد التخصصات الفرعية المختارة معطل حالياً.',
            };
          }
        }
        const rawCatApp = catData.activityApplicability ?? catData.activityType;
        const catApplicability: ActivityType =
          rawCatApp === 'SERVICES' || rawCatApp === 'PRODUCTS_AND_GOODS' || rawCatApp === 'BOTH'
            ? rawCatApp
            : seedCat?.activityApplicability ?? 'SERVICES';
        if (!isProviderModeCompatibleWithCategory(providerType, activityType, catApplicability)) {
          return {
            ok: false,
            httpStatus: 400,
            code: 'PROVIDER_MODE_CATEGORY_MISMATCH',
            messageEn: `Provider mode (${providerType}/${activityType}) is not compatible with category "${primaryCategoryId}" (${catApplicability}).`,
            messageAr: 'نوع الحساب وطريقة الشغل المختارة غير متوافقة مع التخصص الأساسي المختار.',
          };
        }

        const existingUser = userSnap.exists ? userSnap.data() ?? {} : {};
        const existingStatus = normalizeAccountStatus(existingUser.accountStatus);
        if (existingStatus !== 'ACTIVE') {
          return buildInactiveAccountRejection(
            existingStatus,
            'submit provider KYC applications',
            'تقديم طلب توثيق مقدم خدمة'
          );
        }

        const existingPrivate = privateSnap.exists ? privateSnap.data() ?? {} : {};
        const prevRound = Math.max(1, Math.round(Number(existingUser.reviewRound ?? 1)));
        const prevVersion = Math.max(1, Math.round(Number(existingUser.reviewVersion ?? 1)));
        const wasSubmittedBefore =
          existingUser.role === 'PROVIDER' && Boolean(existingUser.kycStatus);
        const nextRound =
          wasSubmittedBefore &&
          (existingUser.kycStatus === 'REJECTED' || existingUser.kycStatus === 'PENDING_REVIEW')
            ? prevRound + 1
            : prevRound;
        const nextVersion = userSnap.exists ? prevVersion + 1 : 1;

        const nextUserData: Record<string, unknown> = {
          uid: actor.uid,
          displayName,
          role: 'PROVIDER',
          accountStatus: 'ACTIVE',
          profileReviewStatus: existingUser.profileReviewStatus ?? 'APPROVED',
          kycStatus: 'PENDING_REVIEW',
          kycRejectionReason: null,
          reviewRound: nextRound,
          reviewVersion: nextVersion,
          providerType,
          activityType,
          isAvailable: false,
          customMatchRadiusMeters: effectiveRadiusMeters,
          lat: input.lat,
          lng: input.lng,
          geohash5: geo.geohash5,
          geohash6: geo.geohash6,
          createdAt: existingUser.createdAt ?? nowTs,
          updatedAt: nowTs,
        };
        tx.set(userRef, nextUserData);

        const nextPrivateData: Record<string, unknown> = {
          ...existingPrivate,
          uid: actor.uid,
          email: normalizedEmail || existingPrivate.email || '',
          phone,
          baseAddress,
          primaryCategoryId,
          secondaryCategoryIds,
          workRegionIds,
          nationalIdFrontUrl: frontUrl,
          nationalIdBackUrl: backUrl,
          ...(storefrontUrl ? { storefrontPhotoUrl: storefrontUrl } : {}),
          customerEnabled: true,
          providerEnabled: true,
          updatedAt: nowTs,
        };
        tx.set(privateRef, nextPrivateData);

        let walletData: Record<string, unknown>;
        if (!walletSnap.exists || !walletSnap.data()) {
          walletData = {
            ownerId: actor.uid,
            currency: 'EGP',
            bookBalance: 0,
            reservedBalance: 0,
            availableBalance: 0,
            updatedAt: nowTs,
          };
          tx.set(walletRef, walletData);
        } else {
          walletData = { ...walletSnap.data()! };
        }

        const auditId = `aud_provsub_${actor.uid}_${crypto.randomBytes(6).toString('hex')}`;
        tx.set(this.db.doc(`audit_logs/${auditId}`), {
          id: auditId,
          actorId: actor.uid,
          action: 'PROVIDER_KYC_SUBMITTED',
          targetType: 'USER',
          targetId: actor.uid,
          summary: `Provider KYC submitted for ${displayName} (${providerType}, round ${nextRound})`,
          createdAt: nowTs,
        });

        const authRoleRes = resolveAuthoritativeAdminRoleFromSnapshots({
          actor: {
            uid: actor.uid,
            email: normalizedEmail,
            displayName,
            emailVerified: actor.emailVerified,
          },
          ownershipSnap: founderSnap,
          actorAdminSnap: adminSnap,
          actorUserSnap: {
            exists: true,
            id: actor.uid,
            data: () => nextUserData,
          },
        });

        const canBootstrapFounder =
          !founderSnap.exists &&
          Boolean(actor.emailVerified) &&
          normalizeAccountStatus(nextUserData.accountStatus) === 'ACTIVE';

        const snapshot = this.buildAccountSnapshot({
          uid: actor.uid,
          userData: nextUserData,
          privateData: nextPrivateData,
          walletData,
          adminRole: authRoleRes.ok ? authRoleRes.data.role : null,
          canBootstrapFounder,
          fallbackEmail: normalizedEmail,
          fallbackDisplayName: displayName,
          nowIso,
        });

        return { ok: true, httpStatus: 201, data: snapshot };
      })
    );
    return this.attachProviderCountersIfNeeded(retryRes.value, nowIso);
  }

  /**
   * Updates operational provider fields (`isAvailable`, `customMatchRadiusMeters`, `workRegionIds`)
   * or submits KYC correction fields (`resubmitForReview: true`) on `/users/{uid}`.
   */
  async updateProviderOperationalProfile(
    input: UpdateProviderOperationalInput
  ): Promise<AccountServiceResult<CloudAccountProfileSnapshot>> {
    const actorRes = this.validateActor(input.actor);
    if (!actorRes.ok) return actorRes;
    const actor = actorRes.data;

    const nowIso = input.nowIso ?? new Date().toISOString();
    const nowTs = this.toTimestamp(nowIso);
    const normalizedEmail = normalizeEmail(actor.email);

    const userRef = this.db.doc(`users/${actor.uid}`);
    const privateRef = this.db.doc(`users/${actor.uid}/private/info`);
    const walletRef = this.db.doc(`wallets/${actor.uid}`);
    const adminRef = this.db.doc(`admins/${actor.uid}`);
    const founderRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);
    const walkingSettingsRef = this.db.doc(WALKING_DELIVERY_SETTINGS_DOC_PATH);

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction<AccountServiceResult<CloudAccountProfileSnapshot>>(async (tx) => {
        const [userSnap, privateSnap, walletSnap, adminSnap, founderSnap, walkingSettingsSnap] =
          await Promise.all([
            tx.get(userRef),
            tx.get(privateRef),
            tx.get(walletRef),
            tx.get(adminRef),
            tx.get(founderRef),
            tx.get(walkingSettingsRef),
          ]);

        const walkingSettings = normalizeWalkingDeliverySettings(
          walkingSettingsSnap.exists ? walkingSettingsSnap.data() ?? undefined : undefined
        );

        const existingUserData =
          userSnap.exists && userSnap.data() ? { ...userSnap.data()! } : null;
        const privateData: Record<string, unknown> =
          privateSnap.exists && privateSnap.data()
            ? { ...privateSnap.data()! }
            : { uid: actor.uid };

        const isProviderAccount = Boolean(
          existingUserData &&
            (existingUserData.role === 'PROVIDER' || privateData.providerEnabled === true)
        );
        if (!existingUserData || !isProviderAccount) {
          return {
            ok: false,
            httpStatus: 404,
            code: 'PROVIDER_NOT_FOUND',
            messageEn: 'Activate your provider profile before updating operational settings.',
            messageAr: 'يرجى تفعيل ملف مقدم الخدمة وتقديم بيانات التوثيق أولاً.',
          };
        }

        const userData: Record<string, unknown> = {
          ...existingUserData,
          role: 'PROVIDER',
        };
        privateData.providerEnabled = true;

        if (normalizeAccountStatus(userData.accountStatus) !== 'ACTIVE') {
          return buildInactiveAccountRejection(
            userData.accountStatus,
            'update operational provider settings',
            'تعديل الإعدادات التشغيلية لمقدم الخدمة'
          );
        }

        if (typeof input.isAvailable === 'boolean') {
          if (input.isAvailable && userData.kycStatus !== 'APPROVED') {
            return {
              ok: false,
              httpStatus: 403,
              code: 'KYC_APPROVAL_REQUIRED',
              messageEn: 'You can only go Online after your KYC profile is APPROVED.',
              messageAr: 'لا يمكن تفعيل حالة التوفر قبل اعتماد ملف التوثيق من الإدارة.',
            };
          }
          userData.isAvailable = input.isAvailable;
        }

        if (typeof input.customMatchRadiusMeters === 'number' && Number.isFinite(input.customMatchRadiusMeters)) {
          const providerPrimaryCat =
            typeof privateData.primaryCategoryId === 'string' && privateData.primaryCategoryId
              ? privateData.primaryCategoryId
              : typeof userData.primaryCategoryId === 'string'
                ? userData.primaryCategoryId
                : '';
          userData.customMatchRadiusMeters = clampProviderRadiusForWalkingDelivery({
            radiusMeters: input.customMatchRadiusMeters,
            primaryCategoryId: providerPrimaryCat,
            walkingSettings,
          });
        }

        if (typeof input.lat === 'number' && typeof input.lng === 'number') {
          if (!isValidCoordinate({ lat: input.lat, lng: input.lng })) {
            return {
              ok: false,
              httpStatus: 400,
              code: 'INVALID_COORDINATES',
              messageEn: 'Invalid coordinates.',
              messageAr: 'الإحداثيات الجغرافية غير صالحة.',
            };
          }
          const geo = computeGeoFields({ lat: input.lat, lng: input.lng });
          userData.lat = input.lat;
          userData.lng = input.lng;
          userData.geohash5 = geo.geohash5;
          userData.geohash6 = geo.geohash6;
        }

        if (Array.isArray(input.workRegionIds)) {
          const cleanRegions = clampStringArray(input.workRegionIds, 20);
          if (cleanRegions.length === 0) {
            return {
              ok: false,
              httpStatus: 400,
              code: 'REGION_REQUIRED',
              messageEn: 'At least one work region is required.',
              messageAr: 'يجب الإبقاء على منطقة عمل واحدة على الأقل.',
            };
          }
          privateData.workRegionIds = cleanRegions;
        }

        if (typeof input.baseAddress === 'string' && input.baseAddress.trim().length >= 3) {
          privateData.baseAddress = input.baseAddress.trim().slice(0, 240);
        }

        const prevFront =
          typeof privateData.nationalIdFrontUrl === 'string'
            ? privateData.nationalIdFrontUrl.trim()
            : '';
        const prevBack =
          typeof privateData.nationalIdBackUrl === 'string'
            ? privateData.nationalIdBackUrl.trim()
            : '';
        const prevStorefront =
          typeof privateData.storefrontPhotoUrl === 'string'
            ? privateData.storefrontPhotoUrl.trim()
            : '';
        let anyKycDocumentChanged = false;

        if (typeof input.nationalIdFrontUrl === 'string' && input.nationalIdFrontUrl.trim().length > 0) {
          const check = validateSubmittedKycObjectPath({
            rawValue: input.nationalIdFrontUrl,
            ownerUid: actor.uid,
            docKey: 'national_id_front_url',
          });
          if (!check.ok) {
            return {
              ok: false,
              httpStatus: check.code === 'FORBIDDEN_KYC_OBJECT_OWNER' ? 403 : 400,
              code: check.code,
              messageEn: check.messageEn,
              messageAr: check.messageAr,
            };
          }
          if (check.objectPath !== prevFront) {
            anyKycDocumentChanged = true;
          }
          privateData.nationalIdFrontUrl = check.objectPath;
        }

        if (typeof input.nationalIdBackUrl === 'string' && input.nationalIdBackUrl.trim().length > 0) {
          const check = validateSubmittedKycObjectPath({
            rawValue: input.nationalIdBackUrl,
            ownerUid: actor.uid,
            docKey: 'national_id_back_url',
          });
          if (!check.ok) {
            return {
              ok: false,
              httpStatus: check.code === 'FORBIDDEN_KYC_OBJECT_OWNER' ? 403 : 400,
              code: check.code,
              messageEn: check.messageEn,
              messageAr: check.messageAr,
            };
          }
          if (check.objectPath !== prevBack) {
            anyKycDocumentChanged = true;
          }
          privateData.nationalIdBackUrl = check.objectPath;
        }

        if (typeof input.storefrontPhotoUrl === 'string' && input.storefrontPhotoUrl.trim().length > 0) {
          const check = validateSubmittedKycObjectPath({
            rawValue: input.storefrontPhotoUrl,
            ownerUid: actor.uid,
            docKey: 'storefront_photo_url',
          });
          if (!check.ok) {
            return {
              ok: false,
              httpStatus: check.code === 'FORBIDDEN_KYC_OBJECT_OWNER' ? 403 : 400,
              code: check.code,
              messageEn: check.messageEn,
              messageAr: check.messageAr,
            };
          }
          if (check.objectPath !== prevStorefront) {
            anyKycDocumentChanged = true;
          }
          privateData.storefrontPhotoUrl = check.objectPath;
        }

        if (
          existingUserData.kycStatus === 'APPROVED' &&
          anyKycDocumentChanged &&
          input.resubmitForReview !== true
        ) {
          return {
            ok: false,
            httpStatus: 403,
            code: 'KYC_DOCUMENT_CHANGE_REQUIRES_RESUBMIT',
            messageEn:
              'Changing identity or storefront verification documents requires explicit resubmission for admin review.',
            messageAr:
              'تغيير مستندات التوثيق أو صورة الواجهة يتطلب إعادة إرسال الملف للمراجعة الإدارية.',
          };
        }

        if (input.resubmitForReview === true) {
          const prevRound = Math.max(1, Math.round(Number(userData.reviewRound ?? 1)));
          const prevVersion = Math.max(1, Math.round(Number(userData.reviewVersion ?? 1)));
          userData.kycStatus = 'PENDING_REVIEW';
          userData.kycRejectionReason = null;
          userData.isAvailable = false;
          userData.reviewRound = prevRound + 1;
          userData.reviewVersion = prevVersion + 1;
          const auditId = `aud_kycresub_${crypto
            .createHash('sha256')
            .update(`${actor.uid}:${nowIso}:${userData.reviewVersion}`)
            .digest('hex')
            .slice(0, 24)}`;
          tx.set(this.db.doc(`audit_logs/${auditId}`), {
            id: auditId,
            actorId: actor.uid,
            action: 'PROVIDER_KYC_RESUBMITTED',
            targetType: 'PROVIDER',
            targetId: actor.uid,
            summary: `Provider ${actor.uid} ${anyKycDocumentChanged ? 'updated KYC documents and ' : ''}resubmitted for review (round ${userData.reviewRound}, version ${userData.reviewVersion}).`,
            createdAt: nowTs,
          });
        }

        userData.updatedAt = nowTs;
        privateData.updatedAt = nowTs;
        tx.set(userRef, userData);
        tx.set(privateRef, privateData);

        const walletData = walletSnap.exists ? walletSnap.data() ?? {} : {};
        const authRoleRes = resolveAuthoritativeAdminRoleFromSnapshots({
          actor: {
            uid: actor.uid,
            email: normalizedEmail,
            displayName: String(userData.displayName ?? ''),
            emailVerified: actor.emailVerified,
          },
          ownershipSnap: founderSnap,
          actorAdminSnap: adminSnap,
          actorUserSnap: {
            exists: true,
            id: actor.uid,
            data: () => userData,
          },
        });

        const canBootstrapFounder =
          !founderSnap.exists &&
          Boolean(actor.emailVerified) &&
          normalizeAccountStatus(userData.accountStatus) === 'ACTIVE';

        return {
          ok: true,
          httpStatus: 200,
          data: this.buildAccountSnapshot({
            uid: actor.uid,
            userData,
            privateData,
            walletData,
            adminRole: authRoleRes.ok ? authRoleRes.data.role : null,
            canBootstrapFounder,
            fallbackEmail: normalizedEmail,
            fallbackDisplayName: String(userData.displayName ?? actor.uid),
            nowIso,
          }),
        };
      })
    );
    return this.attachProviderCountersIfNeeded(retryRes.value, nowIso);
  }

  // ---------------------------------------------------------------------------
  // AUD-05: Authoritative Provider Workflow Endpoints
  // (Category Change Requests, Service Listings, Reclassification Requests)
  // ---------------------------------------------------------------------------

  async submitCategoryRequest(params: {
    actor: AccountActorIdentity | null | undefined;
    requestType: CategoryRequestType;
    targetCategoryId: string;
    retainOldPrimaryAsSecondary?: boolean;
    reconciliationPlan?: CategoryChangeRequest['reconciliationPlan'];
    reason: string;
    nowIso?: string;
  }): Promise<AccountServiceResult<{ request: CategoryChangeRequest }>> {
    const actorRes = this.validateActor(params.actor);
    if (!actorRes.ok) return actorRes;
    const actor = actorRes.data;

    const targetCategoryId = (params.targetCategoryId ?? '').trim().slice(0, 80);
    const reason = (params.reason ?? '').trim().slice(0, 400);
    if (!targetCategoryId || !VALID_ID_REGEX.test(targetCategoryId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_CATEGORY_ID',
        messageEn: 'A valid targetCategoryId is required.',
        messageAr: 'معرف الفئة المستهدفة غير صالح.',
      };
    }
    if (reason.length < 3) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'REASON_REQUIRED',
        messageEn: 'Please provide a reason for your category change request (at least 3 characters).',
        messageAr: 'يرجى كتابة سبب طلب تعديل التخصص (3 أحرف على الأقل).',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowTs = this.toTimestamp(nowIso);
    const requestId = `catreq_${actor.uid}_${crypto.randomBytes(6).toString('hex')}`;
    const userRef = this.db.doc(`users/${actor.uid}`);
    const privateRef = this.db.doc(`users/${actor.uid}/private/info`);
    const reqRef = this.db.doc(`category_requests/${requestId}`);
    const catRef = this.db.doc(`categories/${targetCategoryId}`);
    const catLockRef = this.db.doc(`category_deletion_locks/${targetCategoryId}`);
    const tombRef = this.db.doc('platform_settings/category_tombstones');
    const walkingSettingsRef = this.db.doc(WALKING_DELIVERY_SETTINGS_DOC_PATH);
    const seedCategories = createInitialMarketplaceState(nowIso).categories;
    const isTargetingWalking =
      isWalkingDeliveryCategory(targetCategoryId) &&
      (params.requestType === 'ADD_SECONDARY' || params.requestType === 'CHANGE_PRIMARY');

    const existingReqsDocs = await paginateAllSingleQueryDocs(() =>
      this.db.collection('category_requests').where('providerId', '==', actor.uid)
    );
    const candidatePendingRefs = existingReqsDocs
      .filter((d) => d.data()?.status === 'PENDING_REVIEW')
      .map((d) => this.db.doc(`category_requests/${d.id}`));

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction<AccountServiceResult<{ request: CategoryChangeRequest }>>(async (tx) => {
        const [
          userSnap,
          privSnap,
          catSnap,
          catLockSnap,
          tombSnap,
          walkingSettingsSnap,
          ...pendingSnaps
        ] = await Promise.all([
          tx.get(userRef),
          tx.get(privateRef),
          tx.get(catRef),
          tx.get(catLockRef),
          tx.get(tombRef),
          isTargetingWalking ? tx.get(walkingSettingsRef) : Promise.resolve(null),
          ...candidatePendingRefs.map((ref) => tx.get(ref)),
        ]);
        const u = userSnap.exists ? userSnap.data() ?? {} : {};
        const p = privSnap.exists ? privSnap.data() ?? {} : {};
        if (u.role !== 'PROVIDER' && p.providerEnabled !== true) {
          return {
            ok: false,
            httpStatus: 403,
            code: 'PROVIDER_REQUIRED',
            messageEn: 'Only activated providers can submit category change requests.',
            messageAr: 'هذه الخدمة متاحة لمقدمي الخدمة المفعلين فقط.',
          };
        }
        if (normalizeAccountStatus(u.accountStatus) !== 'ACTIVE') {
          return buildInactiveAccountRejection(
            u.accountStatus,
            'submit category change requests',
            'إرسال طلبات تعديل التخصص'
          );
        }

        if (isTargetingWalking) {
          const walkingSettings = normalizeWalkingDeliverySettings(
            walkingSettingsSnap?.exists ? walkingSettingsSnap.data() ?? undefined : undefined
          );
          if (!walkingSettings.enabled) {
            return {
              ok: false,
              httpStatus: 403,
              code: 'WALKING_DELIVERY_DISABLED',
              messageEn: WALKING_DELIVERY_COPY.disabledEn,
              messageAr: WALKING_DELIVERY_COPY.disabledAr,
            };
          }
        }

        if (isCategoryDeletionLockedSnap(catLockSnap)) {
          return {
            ok: false,
            httpStatus: 409,
            code: 'CATEGORY_DELETION_IN_PROGRESS',
            messageEn: `Category "${targetCategoryId}" is currently undergoing deletion verification.`,
            messageAr: 'الفئة المختارة قيد التحقق للحذف حالياً ولا يمكن تقديم طلب عليها.',
          };
        }

        const rawTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
        const deletedIds = Array.isArray(rawTombDeleted)
          ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
          : [];
        const seedCat = seedCategories.find((c) => c.id === targetCategoryId);
        if (deletedIds.includes(targetCategoryId) || (!catSnap.exists && !seedCat)) {
          return {
            ok: false,
            httpStatus: 404,
            code: 'CATEGORY_NOT_FOUND',
            messageEn: `Category "${targetCategoryId}" was not found.`,
            messageAr: 'الفئة المستهدفة غير موجودة.',
          };
        }
        const catData = catSnap.exists ? catSnap.data() ?? {} : {};
        const catIsActive =
          typeof catData.isActive === 'boolean' ? catData.isActive : seedCat?.isActive ?? true;
        if (!catIsActive && params.requestType !== 'REMOVE_SECONDARY') {
          return {
            ok: false,
            httpStatus: 400,
            code: 'CATEGORY_INACTIVE',
            messageEn: 'Cannot select an inactive category.',
            messageAr: 'لا يمكن اختيار فئة معطلة حالياً.',
          };
        }

        const currentPrimary = typeof p.primaryCategoryId === 'string' ? p.primaryCategoryId : '';
        const currentSecondaries = Array.isArray(p.secondaryCategoryIds)
          ? p.secondaryCategoryIds.filter((x): x is string => typeof x === 'string')
          : [];
        if (params.requestType === 'CHANGE_PRIMARY' && targetCategoryId === currentPrimary) {
          return {
            ok: false,
            httpStatus: 400,
            code: 'SAME_PRIMARY_CATEGORY',
            messageEn: 'Target category is already your primary category.',
            messageAr: 'الفئة المختارة هي تخصصك الأساسي الحالي بالفعل.',
          };
        }
        if (params.requestType === 'ADD_SECONDARY' && targetCategoryId === currentPrimary) {
          return {
            ok: false,
            httpStatus: 400,
            code: 'CATEGORY_ALREADY_PRIMARY',
            messageEn: 'Target category is already your primary category.',
            messageAr: 'الفئة المختارة هي تخصصك الأساسي بالفعل ولا يمكن إضافتها كفرعية.',
          };
        }
        if (params.requestType === 'ADD_SECONDARY' && currentSecondaries.includes(targetCategoryId)) {
          return {
            ok: false,
            httpStatus: 409,
            code: 'CATEGORY_ALREADY_SECONDARY',
            messageEn: 'Target category is already in your secondary categories.',
            messageAr: 'الفئة المختارة مضافة بالفعل كتخصص فرعي لديك.',
          };
        }
        if (params.requestType === 'REMOVE_SECONDARY' && !currentSecondaries.includes(targetCategoryId)) {
          return {
            ok: false,
            httpStatus: 400,
            code: 'CATEGORY_NOT_IN_SECONDARIES',
            messageEn: 'Target category is not in your secondary categories.',
            messageAr: 'الفئة المختارة ليست ضمن تخصصاتك الفرعية الحالية.',
          };
        }
        if (params.requestType === 'ADD_SECONDARY' || params.requestType === 'CHANGE_PRIMARY') {
          const rawCatApp = catData.activityApplicability ?? catData.activityType;
          const catApp: ActivityType =
            rawCatApp === 'SERVICES' || rawCatApp === 'PRODUCTS_AND_GOODS' || rawCatApp === 'BOTH'
              ? rawCatApp
              : seedCat?.activityApplicability ?? 'BOTH';
          const providerType = parseProviderType(u.providerType);
          const activityType = parseActivityType(u.activityType);
          if (!isProviderModeCompatibleWithCategory(providerType, activityType, catApp)) {
            return {
              ok: false,
              httpStatus: 400,
              code: 'PROVIDER_MODE_CATEGORY_MISMATCH',
              messageEn: `Target category (${catApp}) is incompatible with your account classification (${providerType}/${activityType}).`,
              messageAr: 'الفئة المختارة غير متوافقة مع نوع حسابك ونشاطك الحالي.',
            };
          }
        }

        for (const pSnap of pendingSnaps) {
          const pd = pSnap.exists ? pSnap.data() : undefined;
          if (!pd || pd.status !== 'PENDING_REVIEW') continue;
          const existingType =
            pd.requestType === 'CHANGE_PRIMARY' || pd.requestType === 'CHANGE_PRIMARY_CATEGORY'
              ? 'CHANGE_PRIMARY'
              : pd.requestType === 'REMOVE_SECONDARY' || pd.requestType === 'REMOVE_SECONDARY_CATEGORY'
                ? 'REMOVE_SECONDARY'
                : 'ADD_SECONDARY';
          if (existingType === params.requestType) {
            return {
              ok: false,
              httpStatus: 409,
              code: 'PENDING_CATEGORY_REQUEST_EXISTS',
              messageEn: 'You already have a pending category request of this type under admin review.',
              messageAr: 'لديك طلب تعديل تخصص من نفس النوع قيد المراجعة حالياً عند الإدارة.',
            };
          }
        }

        const record: CategoryChangeRequest = {
          id: requestId,
          providerId: actor.uid,
          requestType: params.requestType,
          targetCategoryId,
          retainOldPrimaryAsSecondary: Boolean(params.retainOldPrimaryAsSecondary),
          reconciliationPlan: Array.isArray(params.reconciliationPlan) ? params.reconciliationPlan : [],
          reason,
          status: 'PENDING_REVIEW',
          adminNote: null,
          createdAt: nowIso,
          decidedAt: null,
        };
        tx.set(reqRef, {
          ...record,
          createdAt: nowTs,
          updatedAt: nowTs,
        });
        return { ok: true, httpStatus: 201, data: { request: record } };
      })
    );
    return retryRes.value;
  }

  async toggleServiceListing(params: {
    actor: AccountActorIdentity | null | undefined;
    serviceId: string;
    isActive: boolean;
    titleAr?: string;
    titleEn?: string;
    categoryId?: string;
    activityType?: 'SERVICES' | 'PRODUCTS_AND_GOODS';
    nowIso?: string;
  }): Promise<AccountServiceResult<{ service: ProviderServiceListing }>> {
    const actorRes = this.validateActor(params.actor);
    if (!actorRes.ok) return actorRes;
    const actor = actorRes.data;

    const serviceId = (params.serviceId ?? '').trim().slice(0, 128);
    if (!serviceId || !VALID_ID_REGEX.test(serviceId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_SERVICE_ID',
        messageEn: 'Invalid serviceId.',
        messageAr: 'معرف الخدمة غير صالح.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowTs = this.toTimestamp(nowIso);
    const userRef = this.db.doc(`users/${actor.uid}`);
    const privRef = this.db.doc(`users/${actor.uid}/private/info`);
    const serviceRef = this.db.doc(`provider_services/${serviceId}`);

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction<AccountServiceResult<{ service: ProviderServiceListing }>>(async (tx) => {
        const [userSnap, privSnap, svcSnap] = await Promise.all([
          tx.get(userRef),
          tx.get(privRef),
          tx.get(serviceRef),
        ]);
        const u = userSnap.exists ? userSnap.data() ?? {} : {};
        const p = privSnap.exists ? privSnap.data() ?? {} : {};
        if (u.role !== 'PROVIDER' && p.providerEnabled !== true) {
          return {
            ok: false,
            httpStatus: 403,
            code: 'PROVIDER_REQUIRED',
            messageEn: 'Provider profile required.',
            messageAr: 'يجب تفعيل ملف مقدم الخدمة أولاً.',
          };
        }
        if (normalizeAccountStatus(u.accountStatus) !== 'ACTIVE') {
          return buildInactiveAccountRejection(
            u.accountStatus,
            'update service listings',
            'تعديل قائمة الخدمات'
          );
        }
        if (svcSnap.exists && svcSnap.data()?.providerId && svcSnap.data()!.providerId !== actor.uid) {
          return {
            ok: false,
            httpStatus: 403,
            code: 'FORBIDDEN_SERVICE_ACCESS',
            messageEn: 'You can only modify your own service listings.',
            messageAr: 'يمكنك تعديل خدماتك الخاصة فقط.',
          };
        }

        const existing = svcSnap.exists ? svcSnap.data() ?? {} : {};
        const effectiveCategoryId =
          (params.categoryId && params.categoryId.trim()) ||
          (typeof existing.categoryId === 'string' && existing.categoryId) ||
          (typeof p.primaryCategoryId === 'string' && p.primaryCategoryId) ||
          'cat_plumbing';

        const [catSnap, catLockSnap, tombSnap] = await Promise.all([
          tx.get(this.db.doc(`categories/${effectiveCategoryId}`)),
          tx.get(this.db.doc(`category_deletion_locks/${effectiveCategoryId}`)),
          tx.get(this.db.doc('platform_settings/category_tombstones')),
        ]);
        if (isCategoryDeletionLockedSnap(catLockSnap)) {
          return {
            ok: false,
            httpStatus: 409,
            code: 'CATEGORY_DELETION_IN_PROGRESS',
            messageEn: `Category "${effectiveCategoryId}" is currently undergoing deletion verification.`,
            messageAr: 'الفئة المختارة قيد التحقق للحذف حالياً ولا يمكن حفظ خدمة عليها.',
          };
        }
        const rawTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
        const deletedIds = Array.isArray(rawTombDeleted)
          ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
          : [];
        const seedCat = createInitialMarketplaceState(nowIso).categories.find(
          (c) => c.id === effectiveCategoryId
        );
        if (deletedIds.includes(effectiveCategoryId) || (!catSnap.exists && !seedCat)) {
          return {
            ok: false,
            httpStatus: 404,
            code: 'CATEGORY_NOT_FOUND',
            messageEn: `Category "${effectiveCategoryId}" was not found.`,
            messageAr: 'الفئة المختارة غير موجودة أو تم حذفها.',
          };
        }
        const catData = catSnap.exists ? catSnap.data() ?? {} : {};
        const catIsActive =
          typeof catData.isActive === 'boolean' ? catData.isActive : seedCat?.isActive ?? true;
        if (params.isActive && !catIsActive) {
          return {
            ok: false,
            httpStatus: 400,
            code: 'CATEGORY_INACTIVE',
            messageEn: `Category "${effectiveCategoryId}" is currently inactive.`,
            messageAr: 'الفئة المختارة معطلة حالياً.',
          };
        }

        const listing: ProviderServiceListing = {
          id: serviceId,
          providerId: actor.uid,
          categoryId: effectiveCategoryId,
          titleAr:
            (params.titleAr && params.titleAr.trim()) ||
            (typeof existing.titleAr === 'string' && existing.titleAr) ||
            'خدمة فنية',
          titleEn:
            (params.titleEn && params.titleEn.trim()) ||
            (typeof existing.titleEn === 'string' && existing.titleEn) ||
            'Service Listing',
          activityType:
            params.activityType === 'PRODUCTS_AND_GOODS' ||
            existing.activityType === 'PRODUCTS_AND_GOODS'
              ? 'PRODUCTS_AND_GOODS'
              : 'SERVICES',
          isActive: Boolean(params.isActive),
        };
        tx.set(
          serviceRef,
          {
            ...listing,
            createdAt: existing.createdAt ?? nowTs,
            updatedAt: nowTs,
          },
          { merge: true }
        );
        return { ok: true, httpStatus: 200, data: { service: listing } };
      })
    );
    return retryRes.value;
  }

  async submitReclassification(params: {
    actor: AccountActorIdentity | null | undefined;
    targetProviderType: ProviderType;
    targetActivityType: ActivityType;
    reason: string;
    storefrontPhotoUrl?: string;
    nowIso?: string;
  }): Promise<AccountServiceResult<{ request: ProviderReclassificationRequest }>> {
    const actorRes = this.validateActor(params.actor);
    if (!actorRes.ok) return actorRes;
    const actor = actorRes.data;

    const reason = (params.reason ?? '').trim().slice(0, 400);
    if (reason.length < 3) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'REASON_REQUIRED',
        messageEn: 'Reason must be at least 3 characters.',
        messageAr: 'يرجى كتابة سبب طلب إعادة التصنيف (3 أحرف على الأقل).',
      };
    }

    const targetProviderType = parseProviderType(params.targetProviderType);
    const targetActivityType = parseActivityType(params.targetActivityType);
    const requiresStorefront =
      targetProviderType === 'SHOP_STORE' ||
      targetProviderType === 'TRADER_MERCHANT' ||
      targetProviderType === 'HYBRID';
    let storefrontObjectPath: string | null = null;
    if (params.storefrontPhotoUrl && params.storefrontPhotoUrl.trim()) {
      const check = validateSubmittedKycObjectPath({
        rawValue: params.storefrontPhotoUrl,
        ownerUid: actor.uid,
        docKey: 'storefront_photo_url',
      });
      if (!check.ok) {
        return {
          ok: false,
          httpStatus: check.code === 'FORBIDDEN_KYC_OBJECT_OWNER' ? 403 : 400,
          code: check.code,
          messageEn: check.messageEn,
          messageAr: check.messageAr,
        };
      }
      storefrontObjectPath = check.objectPath;
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowTs = this.toTimestamp(nowIso);
    const requestId = `reclass_${actor.uid}_${crypto.randomBytes(6).toString('hex')}`;
    const userRef = this.db.doc(`users/${actor.uid}`);
    const privRef = this.db.doc(`users/${actor.uid}/private/info`);
    const reqRef = this.db.doc(`reclassification_requests/${requestId}`);
    const tombRef = this.db.doc('platform_settings/category_tombstones');
    const seedCategories = createInitialMarketplaceState(nowIso).categories;

    const existingReclassDocs = await paginateAllSingleQueryDocs(() =>
      this.db.collection('reclassification_requests').where('providerId', '==', actor.uid)
    );
    const openReclassRefs = existingReclassDocs
      .filter((d) => {
        const st = d.data()?.status;
        return (
          st === 'PENDING_REVIEW' ||
          st === 'AWAITING_PROVIDER_CONFIRMATION' ||
          st === 'AWAITING_PROVIDER_CONSENT'
        );
      })
      .map((d) => this.db.doc(`reclassification_requests/${d.id}`));

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction<AccountServiceResult<{ request: ProviderReclassificationRequest }>>(
        async (tx) => {
          const [userSnap, privSnap, tombSnap, ...openSnaps] = await Promise.all([
            tx.get(userRef),
            tx.get(privRef),
            tx.get(tombRef),
            ...openReclassRefs.map((ref) => tx.get(ref)),
          ]);
          const u = userSnap.exists ? userSnap.data() ?? {} : {};
          const p = privSnap.exists ? privSnap.data() ?? {} : {};
          if (u.role !== 'PROVIDER' && p.providerEnabled !== true) {
            return {
              ok: false,
              httpStatus: 403,
              code: 'PROVIDER_REQUIRED',
              messageEn: 'Only activated providers can submit reclassification requests.',
              messageAr: 'هذه الخدمة متاحة لمقدمي الخدمة فقط.',
            };
          }
          if (normalizeAccountStatus(u.accountStatus) !== 'ACTIVE') {
            return buildInactiveAccountRejection(
              u.accountStatus,
              'submit reclassification requests',
              'إرسال طلبات إعادة التصنيف'
            );
          }

          for (const os of openSnaps) {
            const st = os.exists ? os.data()?.status : undefined;
            if (
              st === 'PENDING_REVIEW' ||
              st === 'AWAITING_PROVIDER_CONFIRMATION' ||
              st === 'AWAITING_PROVIDER_CONSENT'
            ) {
              return {
                ok: false,
                httpStatus: 409,
                code: 'PENDING_RECLASSIFICATION_EXISTS',
                messageEn: 'You already have an open account classification request under review.',
                messageAr: 'لديك طلب تعديل نوع حساب قيد المراجعة حالياً عند الإدارة.',
              };
            }
          }

          const currentProviderType = parseProviderType(u.providerType);
          const currentActivityType = parseActivityType(u.activityType);
          if (
            targetProviderType === currentProviderType &&
            targetActivityType === currentActivityType
          ) {
            return {
              ok: false,
              httpStatus: 400,
              code: 'NO_RECLASSIFICATION_CHANGE',
              messageEn: 'Target provider type and activity type match your current classification.',
              messageAr: 'نوع الحساب والنشاط المطلوب مطابق لتصنيفك الحالي بالفعل.',
            };
          }

          const primaryCategoryId =
            typeof p.primaryCategoryId === 'string' && p.primaryCategoryId
              ? p.primaryCategoryId
              : 'cat_plumbing';
          const [primaryCatSnap, primaryLockSnap] = await Promise.all([
            tx.get(this.db.doc(`categories/${primaryCategoryId}`)),
            tx.get(this.db.doc(`category_deletion_locks/${primaryCategoryId}`)),
          ]);
          if (isCategoryDeletionLockedSnap(primaryLockSnap)) {
            return {
              ok: false,
              httpStatus: 409,
              code: 'CATEGORY_DELETION_IN_PROGRESS',
              messageEn: `Primary category "${primaryCategoryId}" is currently undergoing deletion verification.`,
              messageAr: 'التخصص الأساسي قيد التحقق للحذف حالياً.',
            };
          }
          const rawTombDeleted = tombSnap.exists ? tombSnap.data()?.deletedIds : undefined;
          const deletedIds = Array.isArray(rawTombDeleted)
            ? rawTombDeleted.filter((x: unknown): x is string => typeof x === 'string')
            : [];
          const seedCat = seedCategories.find((c) => c.id === primaryCategoryId);
          if (!deletedIds.includes(primaryCategoryId) && (primaryCatSnap.exists || seedCat)) {
            const catData = primaryCatSnap.exists ? primaryCatSnap.data() ?? {} : {};
            const rawCatApp = catData.activityApplicability ?? catData.activityType;
            const catApp: ActivityType =
              rawCatApp === 'SERVICES' || rawCatApp === 'PRODUCTS_AND_GOODS' || rawCatApp === 'BOTH'
                ? rawCatApp
                : seedCat?.activityApplicability ?? 'BOTH';
            if (
              !isProviderModeCompatibleWithCategory(
                targetProviderType,
                targetActivityType,
                catApp
              )
            ) {
              return {
                ok: false,
                httpStatus: 400,
                code: 'PROVIDER_MODE_CATEGORY_MISMATCH',
                messageEn: `Target classification (${targetProviderType}/${targetActivityType}) is incompatible with primary category (${catApp}).`,
                messageAr: 'نوع الحساب المطلوب غير متوافق مع تخصصك الأساسي الحالي.',
              };
            }
          }

          const existingStorefront =
            typeof p.storefrontPhotoUrl === 'string' && p.storefrontPhotoUrl.trim()
              ? p.storefrontPhotoUrl.trim()
              : null;
          const finalStorefront = storefrontObjectPath ?? existingStorefront;
          if (requiresStorefront && !finalStorefront) {
            return {
              ok: false,
              httpStatus: 400,
              code: 'STOREFRONT_PHOTO_REQUIRED',
              messageEn: 'Storefront photo is required for shop, trader, or hybrid classification.',
              messageAr: 'صورة واجهة المحل مطلوبة لتحويل نوع الحساب إلى محل أو هجين.',
            };
          }

          const record: ProviderReclassificationRequest = {
            id: requestId,
            providerId: actor.uid,
            initiatedBy: 'PROVIDER',
            targetProviderType,
            targetActivityType,
            storefrontPhotoUrl: finalStorefront,
            status: 'PENDING_REVIEW',
            reason,
            adminNote: null,
            createdAt: nowIso,
            decidedAt: null,
          };
          tx.set(reqRef, {
            ...record,
            createdAt: nowTs,
            updatedAt: nowTs,
          });
          return { ok: true, httpStatus: 201, data: { request: record } };
        }
      )
    );
    return retryRes.value;
  }

  async respondReclassification(params: {
    actor: AccountActorIdentity | null | undefined;
    requestId: string;
    accept: boolean;
    storefrontPhotoUrl?: string;
    nowIso?: string;
  }): Promise<AccountServiceResult<{ request: ProviderReclassificationRequest }>> {
    const actorRes = this.validateActor(params.actor);
    if (!actorRes.ok) return actorRes;
    const actor = actorRes.data;

    const requestId = (params.requestId ?? '').trim().slice(0, 128);
    if (!requestId || !VALID_ID_REGEX.test(requestId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_REQUEST_ID',
        messageEn: 'Invalid reclassification request ID.',
        messageAr: 'معرف طلب إعادة التصنيف غير صالح.',
      };
    }

    let storefrontObjectPath: string | null = null;
    if (params.storefrontPhotoUrl && params.storefrontPhotoUrl.trim()) {
      const check = validateSubmittedKycObjectPath({
        rawValue: params.storefrontPhotoUrl,
        ownerUid: actor.uid,
        docKey: 'storefront_photo_url',
      });
      if (!check.ok) {
        return {
          ok: false,
          httpStatus: check.code === 'FORBIDDEN_KYC_OBJECT_OWNER' ? 403 : 400,
          code: check.code,
          messageEn: check.messageEn,
          messageAr: check.messageAr,
        };
      }
      storefrontObjectPath = check.objectPath;
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowTs = this.toTimestamp(nowIso);
    const reqRef = this.db.doc(`reclassification_requests/${requestId}`);
    const userRef = this.db.doc(`users/${actor.uid}`);
    const privRef = this.db.doc(`users/${actor.uid}/private/info`);

    const serviceDocs = await paginateAllSingleQueryDocs(() =>
      this.db.collection('provider_services').where('providerId', '==', actor.uid)
    );
    const serviceEntries = serviceDocs.map((d) => ({
      id: d.id,
      ref: this.db.doc(`provider_services/${d.id}`),
    }));

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction<AccountServiceResult<{ request: ProviderReclassificationRequest }>>(
        async (tx) => {
          const [reqSnap, userSnap, privSnap, ...serviceSnaps] = await Promise.all([
            tx.get(reqRef),
            tx.get(userRef),
            tx.get(privRef),
            ...serviceEntries.map((entry) => tx.get(entry.ref)),
          ]);
          if (!reqSnap.exists || !reqSnap.data()) {
            return {
              ok: false,
              httpStatus: 404,
              code: 'REQUEST_NOT_FOUND',
              messageEn: 'Reclassification request not found.',
              messageAr: 'طلب إعادة التصنيف غير موجود.',
            };
          }
          const rd = reqSnap.data()!;
          if (rd.providerId !== actor.uid) {
            return {
              ok: false,
              httpStatus: 403,
              code: 'FORBIDDEN_REQUEST_ACCESS',
              messageEn: 'You are not authorized to respond to this reclassification request.',
              messageAr: 'غير مصرح لك بالرد على هذا الطلب.',
            };
          }
          if (userSnap.exists && normalizeAccountStatus(userSnap.data()?.accountStatus) !== 'ACTIVE') {
            return buildInactiveAccountRejection(
              userSnap.data()?.accountStatus,
              'respond to reclassification requests',
              'الرد على طلبات إعادة التصنيف'
            );
          }
          if (
            rd.status !== 'AWAITING_PROVIDER_CONFIRMATION' &&
            rd.status !== 'AWAITING_PROVIDER_CONSENT'
          ) {
            return {
              ok: false,
              httpStatus: 409,
              code: 'REQUEST_NOT_AWAITING_CONSENT',
              messageEn: 'This request is not awaiting provider confirmation.',
              messageAr: 'هذا الطلب لا ينتظر موافقة مقدم الخدمة.',
            };
          }

          const targetProviderType = parseProviderType(rd.targetProviderType);
          const targetActivityType = parseActivityType(rd.targetActivityType);
          const p = privSnap.exists ? privSnap.data() ?? {} : {};
          const finalStorefront =
            storefrontObjectPath ??
            (typeof rd.storefrontPhotoUrl === 'string' && rd.storefrontPhotoUrl
              ? rd.storefrontPhotoUrl
              : typeof p.storefrontPhotoUrl === 'string' && p.storefrontPhotoUrl
                ? p.storefrontPhotoUrl
                : null);
          const requiresStorefront =
            targetProviderType === 'SHOP_STORE' ||
            targetProviderType === 'TRADER_MERCHANT' ||
            targetProviderType === 'HYBRID';

          if (params.accept && requiresStorefront && !finalStorefront) {
            return {
              ok: false,
              httpStatus: 400,
              code: 'STOREFRONT_PHOTO_REQUIRED',
              messageEn: 'Storefront photo is required before accepting this reclassification.',
              messageAr: 'يرجى رفع صورة واجهة المحل قبل قبول إعادة التصنيف.',
            };
          }

          const ud = userSnap.exists ? userSnap.data() ?? {} : {};
          const previousProviderType = parseProviderType(ud.providerType);
          const previousActivityType = parseActivityType(ud.activityType);
          const afterProviderType = params.accept ? targetProviderType : previousProviderType;
          const afterActivityType = params.accept ? targetActivityType : previousActivityType;

          const nextStatus: 'APPROVED' | 'DECLINED' = params.accept ? 'APPROVED' : 'DECLINED';
          if (params.accept && userSnap.exists) {
            tx.set(
              userRef,
              {
                providerType: targetProviderType,
                activityType: targetActivityType,
                updatedAt: nowTs,
              },
              { merge: true }
            );
            if (storefrontObjectPath) {
              tx.set(
                privRef,
                { storefrontPhotoUrl: storefrontObjectPath, updatedAt: nowTs },
                { merge: true }
              );
            }
            if (targetActivityType !== 'BOTH') {
              for (let i = 0; i < serviceEntries.length; i += 1) {
                const sSnap = serviceSnaps[i];
                const sd = sSnap?.exists ? sSnap.data() : undefined;
                if (
                  sd &&
                  sd.providerId === actor.uid &&
                  sd.isActive !== false &&
                  sd.activityType !== targetActivityType
                ) {
                  tx.set(
                    serviceEntries[i].ref,
                    { isActive: false, updatedAt: nowTs },
                    { merge: true }
                  );
                }
              }
            }
          }

          tx.set(
            reqRef,
            {
              status: nextStatus,
              storefrontPhotoUrl: finalStorefront,
              decidedAt: nowTs,
              updatedAt: nowTs,
            },
            { merge: true }
          );

          // AUD-R1-09: Deterministic atomic audit log inside the same reclassification response transaction
          const reclassAuditId = `aud_reclass_resp_${requestId}`;
          tx.set(this.db.doc(`audit_logs/${reclassAuditId}`), {
            id: reclassAuditId,
            actorId: actor.uid,
            action: params.accept
              ? 'RECLASSIFICATION_PROVIDER_ACCEPTED'
              : 'RECLASSIFICATION_PROVIDER_DECLINED',
            targetType: 'RECLASSIFICATION_REQUEST',
            targetId: requestId,
            summary: `Provider ${actor.uid} ${params.accept ? 'ACCEPTED' : 'DECLINED'} reclassification request ${requestId}: providerType ${previousProviderType} -> ${afterProviderType}, activityType ${previousActivityType} -> ${afterActivityType}.`,
            createdAt: nowTs,
          });

          return {
            ok: true,
            httpStatus: 200,
            data: {
              request: {
                id: requestId,
                providerId: actor.uid,
                initiatedBy: (rd.initiatedBy === 'ADMIN' ? 'ADMIN' : 'PROVIDER') as 'ADMIN' | 'PROVIDER',
                targetProviderType,
                targetActivityType,
                storefrontPhotoUrl: finalStorefront,
                status: nextStatus,
                reason: String(rd.reason ?? ''),
                adminNote: typeof rd.adminNote === 'string' ? rd.adminNote : null,
                createdAt: toIsoString(rd.createdAt, nowIso),
                decidedAt: nowIso,
              },
            },
          };
        }
      )
    );
    return retryRes.value;
  }

  private mapAdminMessageDoc(
    id: string,
    d: Record<string, unknown>,
    fallbackIso: string
  ): AdminMessageRecord {
    const catRaw = String(d.category ?? 'ACCOUNT_NOTICE');
    const category: AdminMessageCategory =
      catRaw === 'TRADE_CHANGE' ||
      catRaw === 'SECONDARY_TRADE' ||
      catRaw === 'KYC_REVIEW' ||
      catRaw === 'COMPLAINT_REPLY'
        ? catRaw
        : 'ACCOUNT_NOTICE';
    const decRaw = String(d.decision ?? 'INFO');
    const decision: AdminMessageDecision =
      decRaw === 'APPROVED' || decRaw === 'REJECTED' || decRaw === 'REPLIED' ? decRaw : 'INFO';
    return {
      id,
      recipientUid: String(d.recipientUid ?? ''),
      category,
      decision,
      subjectAr: String(d.subjectAr ?? ''),
      subjectEn: String(d.subjectEn ?? ''),
      body: String(d.body ?? ''),
      relatedEntityId:
        typeof d.relatedEntityId === 'string' && d.relatedEntityId ? d.relatedEntityId : null,
      createdAt: toIsoString(d.createdAt, fallbackIso),
      readAt: d.readAt ? toIsoString(d.readAt, fallbackIso) : null,
    };
  }

  private mapComplaintDoc(
    id: string,
    d: Record<string, unknown>,
    fallbackIso: string
  ): ComplaintRecord {
    const statusRaw = String(d.status ?? 'OPEN');
    const status: ComplaintStatus =
      statusRaw === 'REPLIED' || statusRaw === 'CLOSED' ? statusRaw : 'OPEN';
    const roleRaw = String(d.userRoleContext ?? 'CUSTOMER');
    const userRoleContext: ComplaintUserRoleContext =
      roleRaw === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER';
    const catRaw = String(d.category ?? 'SUGGESTION_OTHER');
    const category: ComplaintCategory =
      catRaw === 'WALLET_PAYMENT' ||
      catRaw === 'PARTY_COMPLAINT' ||
      catRaw === 'JOB_MATCH_ISSUE' ||
      catRaw === 'TECHNICAL_ISSUE'
        ? catRaw
        : 'SUGGESTION_OTHER';
    return {
      id,
      uid: String(d.uid ?? ''),
      userRoleContext,
      userName: String(d.userName ?? ''),
      userPhone: String(d.userPhone ?? ''),
      category,
      relatedJobId: typeof d.relatedJobId === 'string' && d.relatedJobId ? d.relatedJobId : null,
      relatedJobSummary:
        typeof d.relatedJobSummary === 'string' && d.relatedJobSummary ? d.relatedJobSummary : null,
      subject: String(d.subject ?? ''),
      message: String(d.message ?? ''),
      status,
      adminReply: typeof d.adminReply === 'string' && d.adminReply ? d.adminReply : null,
      repliedByAdminUid:
        typeof d.repliedByAdminUid === 'string' && d.repliedByAdminUid ? d.repliedByAdminUid : null,
      repliedAt: d.repliedAt ? toIsoString(d.repliedAt, fallbackIso) : null,
      createdAt: toIsoString(d.createdAt, fallbackIso),
      updatedAt: toIsoString(d.updatedAt ?? d.createdAt, fallbackIso),
    };
  }

  async listAdminMessages(params: {
    actor: AccountActorIdentity | null | undefined;
    nowIso?: string;
  }): Promise<AccountServiceResult<{ messages: AdminMessageRecord[]; unreadCount: number }>> {
    const actorRes = this.validateActor(params.actor);
    if (!actorRes.ok) return actorRes;
    const actor = actorRes.data;
    const fallbackNow = params.nowIso ?? new Date().toISOString();

    const docs = await paginateAllSingleQueryDocs(() =>
      this.db.collection('admin_messages').where('recipientUid', '==', actor.uid)
    );
    const messages = docs
      .map((snap) => this.mapAdminMessageDoc(snap.id, snap.data() ?? {}, fallbackNow))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const unreadCount = messages.filter((m) => !m.readAt).length;

    return {
      ok: true,
      httpStatus: 200,
      data: {
        messages,
        unreadCount,
      },
    };
  }

  async markAdminMessageRead(params: {
    actor: AccountActorIdentity | null | undefined;
    messageId: string;
    nowIso?: string;
  }): Promise<AccountServiceResult<{ message: AdminMessageRecord }>> {
    const actorRes = this.validateActor(params.actor);
    if (!actorRes.ok) return actorRes;
    const actor = actorRes.data;

    const messageId = (params.messageId ?? '').trim().slice(0, 128);
    if (!messageId || !VALID_ID_REGEX.test(messageId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_ADMIN_MESSAGE_ID',
        messageEn: 'Invalid admin message ID.',
        messageAr: 'معرف الرسالة الإدارية غير صالح.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowTs = this.toTimestamp(nowIso);
    const msgRef = this.db.doc(`admin_messages/${messageId}`);

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction<AccountServiceResult<{ message: AdminMessageRecord }>>(async (tx) => {
        const snap = await tx.get(msgRef);
        if (!snap.exists || !snap.data()) {
          return {
            ok: false,
            httpStatus: 404,
            code: 'ADMIN_MESSAGE_NOT_FOUND',
            messageEn: 'Admin message not found.',
            messageAr: 'الرسالة الإدارية غير موجودة.',
          };
        }
        const d = snap.data()!;
        if (String(d.recipientUid ?? '') !== actor.uid) {
          return {
            ok: false,
            httpStatus: 403,
            code: 'FORBIDDEN_ADMIN_MESSAGE',
            messageEn: 'You do not have permission to access this admin message.',
            messageAr: 'لا تملك صلاحية الوصول إلى هذه الرسالة.',
          };
        }
        const mapped = this.mapAdminMessageDoc(snap.id, d, nowIso);
        if (mapped.readAt) {
          return { ok: true, httpStatus: 200, data: { message: mapped } };
        }
        tx.set(msgRef, { readAt: nowTs }, { merge: true });
        return {
          ok: true,
          httpStatus: 200,
          data: { message: { ...mapped, readAt: nowIso } },
        };
      })
    );
    return retryRes.value;
  }

  async markAllAdminMessagesRead(params: {
    actor: AccountActorIdentity | null | undefined;
    nowIso?: string;
  }): Promise<AccountServiceResult<{ updatedCount: number }>> {
    const actorRes = this.validateActor(params.actor);
    if (!actorRes.ok) return actorRes;
    const actor = actorRes.data;

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowTs = this.toTimestamp(nowIso);
    const docs = await paginateAllSingleQueryDocs(() =>
      this.db.collection('admin_messages').where('recipientUid', '==', actor.uid)
    );
    const unreadIds = docs.filter((d) => !d.data()?.readAt).map((d) => d.id);
    if (unreadIds.length === 0) {
      return { ok: true, httpStatus: 200, data: { updatedCount: 0 } };
    }

    let updatedCount = 0;
    const CHUNK_SIZE = 200;
    for (let i = 0; i < unreadIds.length; i += CHUNK_SIZE) {
      const chunkIds = unreadIds.slice(i, i + CHUNK_SIZE);
      const refs = chunkIds.map((id) => this.db.doc(`admin_messages/${id}`));
      const retryRes = await runWithContentionRetry(() =>
        this.db.runTransaction<AccountServiceResult<{ count: number }>>(async (tx) => {
          const snaps = await Promise.all(refs.map((r) => tx.get(r)));
          let chunkUpdated = 0;
          for (let j = 0; j < snaps.length; j += 1) {
            const snap = snaps[j];
            if (!snap.exists || !snap.data()) continue;
            const d = snap.data()!;
            if (String(d.recipientUid ?? '') !== actor.uid || d.readAt) continue;
            tx.set(refs[j], { readAt: nowTs }, { merge: true });
            chunkUpdated += 1;
          }
          return { ok: true, httpStatus: 200, data: { count: chunkUpdated } };
        })
      );
      if (!retryRes.value.ok) return retryRes.value;
      updatedCount += retryRes.value.data.count;
    }

    return { ok: true, httpStatus: 200, data: { updatedCount } };
  }

  async createComplaint(params: {
    actor: AccountActorIdentity | null | undefined;
    userRoleContext?: ComplaintUserRoleContext;
    category: ComplaintCategory;
    relatedJobId?: string | null;
    subject: string;
    message: string;
    nowIso?: string;
  }): Promise<AccountServiceResult<{ complaint: ComplaintRecord }>> {
    const actorRes = this.validateActor(params.actor);
    if (!actorRes.ok) return actorRes;
    const actor = actorRes.data;

    if (!actor.emailVerified) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_VERIFICATION_REQUIRED',
        messageEn: 'Please verify your email address before submitting a complaint.',
        messageAr: 'يجب توثيق البريد الإلكتروني قبل إرسال شكوى.',
      };
    }

    if (!COMPLAINT_CATEGORIES.includes(params.category)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_COMPLAINT_CATEGORY',
        messageEn: 'Invalid complaint category.',
        messageAr: 'تصنيف الشكوى غير صالح.',
      };
    }

    const subject = typeof params.subject === 'string' ? params.subject.trim() : '';
    if (subject.length < COMPLAINT_SUBJECT_MIN || subject.length > COMPLAINT_SUBJECT_MAX) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_COMPLAINT_SUBJECT',
        messageEn: `Subject must be between ${COMPLAINT_SUBJECT_MIN} and ${COMPLAINT_SUBJECT_MAX} characters.`,
        messageAr: `يجب أن يتراوح عنوان الشكوى بين ${COMPLAINT_SUBJECT_MIN} و${COMPLAINT_SUBJECT_MAX} حرفاً.`,
      };
    }

    const message = typeof params.message === 'string' ? params.message.trim() : '';
    if (message.length < COMPLAINT_MESSAGE_MIN || message.length > COMPLAINT_MESSAGE_MAX) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_COMPLAINT_MESSAGE',
        messageEn: `Details must be between ${COMPLAINT_MESSAGE_MIN} and ${COMPLAINT_MESSAGE_MAX} characters.`,
        messageAr: `يجب أن تتراوح تفاصيل الشكوى بين ${COMPLAINT_MESSAGE_MIN} و${COMPLAINT_MESSAGE_MAX} حرفاً.`,
      };
    }

    const rawJobId =
      params.relatedJobId === null || params.relatedJobId === undefined
        ? ''
        : typeof params.relatedJobId === 'string'
          ? params.relatedJobId.trim()
          : '__INVALID__';
    if (rawJobId === '__INVALID__' || (rawJobId && !VALID_ID_REGEX.test(rawJobId))) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_JOB_ID',
        messageEn: 'Invalid relatedJobId.',
        messageAr: 'معرف الطلب المرتبط غير صالح.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowTs = this.toTimestamp(nowIso);
    const utcDay = getUtcDayString(nowIso);
    const utcCompact = getUtcDayCompact(nowIso);
    const seedCategories = createInitialMarketplaceState(nowIso).categories;

    const userRef = this.db.doc(`users/${actor.uid}`);
    const privRef = this.db.doc(`users/${actor.uid}/private/info`);
    const rateLimitRef = this.db.doc(`complaint_rate_limits/${actor.uid}_${utcCompact}`);
    const complaintId = `cmp_${crypto.randomBytes(8).toString('hex')}`;
    const complaintRef = this.db.doc(`complaints/${complaintId}`);
    const jobRef = rawJobId ? this.db.doc(`jobs/${rawJobId}`) : null;

    const matchDocs = rawJobId
      ? await paginateAllSingleQueryDocs(() =>
          this.db.collection('matches').where('jobId', '==', rawJobId)
        )
      : [];
    const matchRefs = matchDocs.map((d) => this.db.doc(`matches/${d.id}`));

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction<AccountServiceResult<{ complaint: ComplaintRecord }>>(async (tx) => {
        const [userSnap, privSnap, rateSnap, jobSnap, ...matchSnaps] = await Promise.all([
          tx.get(userRef),
          tx.get(privRef),
          tx.get(rateLimitRef),
          jobRef ? tx.get(jobRef) : Promise.resolve(null),
          ...matchRefs.map((r) => tx.get(r)),
        ]);

        if (!userSnap.exists || !userSnap.data()) {
          return {
            ok: false,
            httpStatus: 404,
            code: 'ACCOUNT_NOT_FOUND',
            messageEn: 'User account was not found. Please refresh your session.',
            messageAr: 'الحساب غير موجود. يرجى تحديث الجلسة.',
          };
        }

        const ud = userSnap.data()!;
        const pd = privSnap.exists ? privSnap.data() ?? {} : {};
        const accStatus = normalizeAccountStatus(ud.accountStatus);
        if (accStatus === 'DELETED' || isDeletionLifecycleStatus(accStatus)) {
          return buildInactiveAccountRejection(
            accStatus,
            'submit a complaint',
            'إرسال شكوى'
          );
        }

        const requestedRole = params.userRoleContext;
        const hasProviderCapability = ud.role === 'PROVIDER' || pd.providerEnabled === true;
        if (requestedRole === 'PROVIDER' && !hasProviderCapability) {
          return {
            ok: false,
            httpStatus: 403,
            code: 'PROVIDER_PROFILE_REQUIRED',
            messageEn: 'Provider capability is required to submit a complaint under PROVIDER context.',
            messageAr: 'يلزم تفعيل حساب مقدم الخدمة لإرسال الشكوى بصفة مقدم خدمة.',
          };
        }
        const resolvedRoleContext: ComplaintUserRoleContext =
          requestedRole === 'PROVIDER' || (!requestedRole && ud.role === 'PROVIDER')
            ? 'PROVIDER'
            : 'CUSTOMER';

        let relatedJobId: string | null = null;
        let relatedJobSummary: string | null = null;
        if (rawJobId) {
          if (!jobSnap || !jobSnap.exists || !jobSnap.data()) {
            return {
              ok: false,
              httpStatus: 404,
              code: 'JOB_NOT_FOUND',
              messageEn: 'Related job request was not found.',
              messageAr: 'الطلب المرتبط غير موجود.',
            };
          }
          const jd = jobSnap.data()!;
          const isJobOwner = String(jd.customerId ?? '') === actor.uid;
          const isMatchParticipant = matchSnaps.some((ms) => {
            if (!ms.exists || !ms.data()) return false;
            const md = ms.data()!;
            return (
              String(md.providerId ?? '') === actor.uid ||
              String(md.customerId ?? '') === actor.uid
            );
          });
          if (!isJobOwner && !isMatchParticipant) {
            return {
              ok: false,
              httpStatus: 403,
              code: 'FORBIDDEN_JOB_ACCESS',
              messageEn: 'You can only link complaints to jobs belonging to your account.',
              messageAr: 'لا يمكنك ربط الشكوى بطلب لا يخص حسابك.',
            };
          }

          const craftId = typeof jd.craftId === 'string' ? jd.craftId.trim() : '';
          let catAr: string | null = null;
          let catEn: string | null = null;
          const seedCat = seedCategories.find((c) => c.id === craftId);
          if (seedCat) {
            catAr = seedCat.nameAr;
            catEn = seedCat.nameEn;
          } else if (craftId && VALID_ID_REGEX.test(craftId)) {
            const catSnap = await tx.get(this.db.doc(`categories/${craftId}`));
            if (catSnap.exists && catSnap.data()) {
              const cd = catSnap.data()!;
              catAr = typeof cd.nameAr === 'string' ? cd.nameAr : null;
              catEn = typeof cd.nameEn === 'string' ? cd.nameEn : null;
            }
          }
          relatedJobId = rawJobId;
          relatedJobSummary = formatRelatedJobSummary({
            title: typeof jd.title === 'string' ? jd.title : null,
            categoryNameAr: catAr,
            categoryNameEn: catEn,
            craftId,
          });
        }

        const rawRateCount = rateSnap.exists ? rateSnap.data()?.count : 0;
        const currentDailyCount =
          typeof rawRateCount === 'number' && Number.isFinite(rawRateCount)
            ? Math.max(0, Math.round(rawRateCount))
            : 0;
        if (currentDailyCount >= MAX_COMPLAINTS_PER_DAY) {
          return {
            ok: false,
            httpStatus: 429,
            code: 'COMPLAINT_DAILY_LIMIT_REACHED',
            messageEn: `Daily complaint submission limit reached (${MAX_COMPLAINTS_PER_DAY} per UTC day).`,
            messageAr: `لقد بلغت الحد الأقصى لإرسال الشكاوى اليوم (${MAX_COMPLAINTS_PER_DAY} شكاوى يومياً).`,
          };
        }

        const userName =
          (typeof ud.displayName === 'string' && ud.displayName.trim()) ||
          actor.displayName ||
          (typeof pd.email === 'string' && pd.email.split('@')[0]) ||
          'مستخدم المنصة';
        const userPhone = typeof pd.phone === 'string' ? pd.phone.trim() : '';

        const record: ComplaintRecord = {
          id: complaintId,
          uid: actor.uid,
          userRoleContext: resolvedRoleContext,
          userName,
          userPhone,
          category: params.category,
          relatedJobId,
          relatedJobSummary,
          subject,
          message,
          status: 'OPEN',
          adminReply: null,
          repliedByAdminUid: null,
          repliedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        tx.set(
          rateLimitRef,
          {
            uid: actor.uid,
            day: utcDay,
            count: currentDailyCount + 1,
            updatedAt: nowTs,
          },
          { merge: true }
        );
        tx.set(
          complaintRef,
          {
            ...record,
            createdAt: nowTs,
            updatedAt: nowTs,
          },
          { merge: false }
        );

        return {
          ok: true,
          httpStatus: 201,
          data: { complaint: record },
        };
      })
    );

    return retryRes.value;
  }

  async listMyComplaints(params: {
    actor: AccountActorIdentity | null | undefined;
    nowIso?: string;
  }): Promise<AccountServiceResult<{ complaints: ComplaintRecord[] }>> {
    const actorRes = this.validateActor(params.actor);
    if (!actorRes.ok) return actorRes;
    const actor = actorRes.data;
    const fallbackNow = params.nowIso ?? new Date().toISOString();

    const docs = await paginateAllSingleQueryDocs(() =>
      this.db.collection('complaints').where('uid', '==', actor.uid)
    );
    const complaints = docs
      .map((snap) => this.mapComplaintDoc(snap.id, snap.data() ?? {}, fallbackNow))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

    return {
      ok: true,
      httpStatus: 200,
      data: { complaints },
    };
  }
}

interface AuthenticatedAccountRequest extends Request {
  resolvedActor?: AccountActorIdentity | null;
}

export function createMeRouter(
  service: FirestoreAccountService,
  options: {
    resolveActor: MeActorResolver;
    kycMediaService?: FirestoreKycMediaService;
  }
): express.Router {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  router.use(async (req: AuthenticatedAccountRequest, res: Response, next: NextFunction) => {
    try {
      const actor = await options.resolveActor(req);
      if (!actor || !actor.uid) {
        res.status(401).json({
          ok: false,
          code: 'UNAUTHENTICATED',
          messageEn: 'Authentication is required.',
          messageAr: 'يجب تسجيل الدخول.',
        });
        return;
      }
      req.resolvedActor = {
        uid: actor.uid,
        email: actor.email,
        displayName: actor.displayName,
        emailVerified: Boolean(actor.emailVerified),
      };
      next();
    } catch (err) {
      if (err instanceof AdminAuthError) {
        res.status(err.httpStatus).json({
          ok: false,
          code: err.code,
          messageEn: err.messageEn,
          messageAr: err.messageAr,
        });
        return;
      }
      next(err);
    }
  });

  const asyncRoute =
    (handler: (req: AuthenticatedAccountRequest, res: Response) => Promise<void>) =>
    (req: AuthenticatedAccountRequest, res: Response, next: NextFunction) => {
      void handler(req, res).catch(next);
    };

  const sendResult = <T>(res: Response, result: AccountServiceResult<T>) => {
    if (!result.ok) {
      res.status(result.httpStatus).json({
        ok: false,
        code: result.code,
        messageEn: result.messageEn,
        messageAr: result.messageAr,
      });
      return;
    }
    res.status(result.httpStatus).json({ ok: true, data: result.data });
  };

  router.post(
    '/bootstrap',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await service.bootstrapAccount({
        actor: req.resolvedActor,
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
      });
      sendResult(res, result);
    })
  );

  router.get(
    '/state',
    asyncRoute(async (req, res) => {
      const result = await service.getAccountState({
        actor: req.resolvedActor,
      });
      sendResult(res, result);
    })
  );

  const handleCustomerProfileUpdate = asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await service.updateCustomerProfile({
      actor: req.resolvedActor,
      displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
      phone: typeof body.phone === 'string' ? body.phone : undefined,
      regionId: typeof body.regionId === 'string' ? body.regionId : undefined,
      defaultAddress:
        body.defaultAddress === null
          ? null
          : typeof body.defaultAddress === 'string'
            ? body.defaultAddress
            : undefined,
    });
    sendResult(res, result);
  });

  router.patch('/profile', handleCustomerProfileUpdate);
  router.post('/profile', handleCustomerProfileUpdate);

  router.post(
    '/provider/activate',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await service.activateProviderProfile({
        actor: req.resolvedActor,
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        phone: typeof body.phone === 'string' ? body.phone : '',
        providerType: parseProviderType(body.providerType),
        activityType: parseActivityType(body.activityType),
        primaryCategoryId:
          typeof body.primaryCategoryId === 'string' ? body.primaryCategoryId : '',
        secondaryCategoryIds: Array.isArray(body.secondaryCategoryIds)
          ? (body.secondaryCategoryIds as string[])
          : [],
        workRegionIds: Array.isArray(body.workRegionIds)
          ? (body.workRegionIds as string[])
          : [],
        baseAddress: typeof body.baseAddress === 'string' ? body.baseAddress : '',
        lat: Number(body.lat),
        lng: Number(body.lng),
        customMatchRadiusMeters:
          body.customMatchRadiusMeters !== undefined
            ? Number(body.customMatchRadiusMeters)
            : undefined,
        nationalIdFrontUrl:
          typeof body.nationalIdFrontUrl === 'string' ? body.nationalIdFrontUrl : '',
        nationalIdBackUrl:
          typeof body.nationalIdBackUrl === 'string' ? body.nationalIdBackUrl : '',
        storefrontPhotoUrl:
          typeof body.storefrontPhotoUrl === 'string' ? body.storefrontPhotoUrl : undefined,
      });
      sendResult(res, result);
    })
  );

  const handleProviderProfileUpdate = asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await service.updateProviderOperationalProfile({
      actor: req.resolvedActor,
      isAvailable: typeof body.isAvailable === 'boolean' ? body.isAvailable : undefined,
      customMatchRadiusMeters:
        body.customMatchRadiusMeters !== undefined
          ? Number(body.customMatchRadiusMeters)
          : undefined,
      workRegionIds: Array.isArray(body.workRegionIds)
        ? (body.workRegionIds as string[])
        : undefined,
      baseAddress: typeof body.baseAddress === 'string' ? body.baseAddress : undefined,
      lat: body.lat !== undefined ? Number(body.lat) : undefined,
      lng: body.lng !== undefined ? Number(body.lng) : undefined,
      nationalIdFrontUrl:
        typeof body.nationalIdFrontUrl === 'string' ? body.nationalIdFrontUrl : undefined,
      nationalIdBackUrl:
        typeof body.nationalIdBackUrl === 'string' ? body.nationalIdBackUrl : undefined,
      storefrontPhotoUrl:
        typeof body.storefrontPhotoUrl === 'string' ? body.storefrontPhotoUrl : undefined,
      resubmitForReview: body.resubmitForReview === true,
    });
    sendResult(res, result);
  });

  router.post('/provider/profile', handleProviderProfileUpdate);
  router.patch('/provider/profile', handleProviderProfileUpdate);

  const handleProviderAvailabilityUpdate = asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.isAvailable !== 'boolean') {
      res.status(400).json({
        ok: false,
        code: 'INVALID_AVAILABILITY',
        messageEn: 'isAvailable must be a boolean.',
        messageAr: 'قيمة حالة التوفر غير صالحة.',
      });
      return;
    }
    const result = await service.updateProviderOperationalProfile({
      actor: req.resolvedActor,
      isAvailable: body.isAvailable,
    });
    sendResult(res, result);
  });

  router.patch('/provider/availability', handleProviderAvailabilityUpdate);
  router.post('/provider/availability', handleProviderAvailabilityUpdate);

  router.get(
    '/kyc-documents/:docKey/signed-url',
    asyncRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      if (!options.kycMediaService) {
        res.status(503).json({
          ok: false,
          code: 'KYC_MEDIA_SIGNING_UNAVAILABLE',
          messageEn: 'Private KYC media signing service is not configured on this server.',
          messageAr: 'خدمة إصدار الروابط المؤقتة لمستندات التوثيق غير مهيأة على هذا الخادم.',
        });
        return;
      }
      const docKey = String(req.params.docKey ?? '').trim();
      const result = await options.kycMediaService.issueOwnerSignedUrl({
        actor: req.resolvedActor,
        docKey,
      });
      sendResult(res, result);
    })
  );

  router.post(
    '/category-requests',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const rawType = String(body.requestType ?? '');
      const requestType: CategoryRequestType =
        rawType === 'CHANGE_PRIMARY' || rawType === 'CHANGE_PRIMARY_CATEGORY'
          ? 'CHANGE_PRIMARY'
          : rawType === 'REMOVE_SECONDARY' || rawType === 'REMOVE_SECONDARY_CATEGORY'
            ? 'REMOVE_SECONDARY'
            : 'ADD_SECONDARY';
      const result = await service.submitCategoryRequest({
        actor: req.resolvedActor,
        requestType,
        targetCategoryId:
          typeof body.targetCategoryId === 'string' ? body.targetCategoryId : '',
        retainOldPrimaryAsSecondary: body.retainOldPrimaryAsSecondary === true,
        reconciliationPlan: Array.isArray(body.reconciliationPlan)
          ? (body.reconciliationPlan as CategoryChangeRequest['reconciliationPlan'])
          : undefined,
        reason: typeof body.reason === 'string' ? body.reason : '',
      });
      sendResult(res, result);
    })
  );

  const handleServiceToggle = asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await service.toggleServiceListing({
      actor: req.resolvedActor,
      serviceId: String(req.params.serviceId ?? '').trim(),
      isActive: body.isActive === true,
      titleAr: typeof body.titleAr === 'string' ? body.titleAr : undefined,
      titleEn: typeof body.titleEn === 'string' ? body.titleEn : undefined,
      categoryId: typeof body.categoryId === 'string' ? body.categoryId : undefined,
      activityType:
        body.activityType === 'PRODUCTS_AND_GOODS' ? 'PRODUCTS_AND_GOODS' : 'SERVICES',
    });
    sendResult(res, result);
  });

  router.patch('/services/:serviceId', handleServiceToggle);
  router.post('/services/:serviceId', handleServiceToggle);

  router.post(
    '/reclassifications',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await service.submitReclassification({
        actor: req.resolvedActor,
        targetProviderType: parseProviderType(body.targetProviderType),
        targetActivityType: parseActivityType(body.targetActivityType),
        reason: typeof body.reason === 'string' ? body.reason : '',
        storefrontPhotoUrl:
          typeof body.storefrontPhotoUrl === 'string' ? body.storefrontPhotoUrl : undefined,
      });
      sendResult(res, result);
    })
  );

  router.post(
    '/reclassifications/:requestId/respond',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await service.respondReclassification({
        actor: req.resolvedActor,
        requestId: String(req.params.requestId ?? '').trim(),
        accept: body.accept === true,
        storefrontPhotoUrl:
          typeof body.storefrontPhotoUrl === 'string' ? body.storefrontPhotoUrl : undefined,
      });
      sendResult(res, result);
    })
  );

  router.get(
    '/admin-messages',
    asyncRoute(async (req, res) => {
      const result = await service.listAdminMessages({
        actor: req.resolvedActor,
      });
      sendResult(res, result);
    })
  );

  router.post(
    '/admin-messages/mark-all-read',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body && typeof body === 'object' && Object.keys(body).length > 0) {
        res.status(400).json({
          ok: false,
          code: 'UNEXPECTED_FIELDS',
          messageEn: 'Unexpected fields in mark-all-read request.',
          messageAr: 'تم إرسال حقول غير متوقعة في الطلب.',
        });
        return;
      }
      const result = await service.markAllAdminMessagesRead({
        actor: req.resolvedActor,
      });
      sendResult(res, result);
    })
  );

  router.post(
    '/admin-messages/:id/read',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body && typeof body === 'object' && Object.keys(body).length > 0) {
        res.status(400).json({
          ok: false,
          code: 'UNEXPECTED_FIELDS',
          messageEn: 'Unexpected fields in mark-read request.',
          messageAr: 'تم إرسال حقول غير متوقعة في الطلب.',
        });
        return;
      }
      const result = await service.markAdminMessageRead({
        actor: req.resolvedActor,
        messageId: String(req.params.id ?? '').trim(),
      });
      sendResult(res, result);
    })
  );

  router.get(
    '/complaints',
    asyncRoute(async (req, res) => {
      const result = await service.listMyComplaints({
        actor: req.resolvedActor,
      });
      sendResult(res, result);
    })
  );

  router.post(
    '/complaints',
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const allowedKeys = new Set([
        'category',
        'relatedJobId',
        'subject',
        'message',
        'userRoleContext',
      ]);
      const unexpectedKeys = Object.keys(body).filter((k) => !allowedKeys.has(k));
      if (unexpectedKeys.length > 0) {
        res.status(400).json({
          ok: false,
          code: 'UNEXPECTED_FIELDS',
          messageEn: `Unexpected field(s): ${unexpectedKeys.join(', ')}`,
          messageAr: 'تم إرسال حقول غير مسموح بها في الطلب.',
        });
        return;
      }

      const rawContext = body.userRoleContext;
      if (rawContext !== undefined && rawContext !== 'CUSTOMER' && rawContext !== 'PROVIDER') {
        res.status(400).json({
          ok: false,
          code: 'INVALID_ROLE_CONTEXT',
          messageEn: 'userRoleContext must be CUSTOMER or PROVIDER.',
          messageAr: 'سياق الدور يجب أن يكون CUSTOMER أو PROVIDER.',
        });
        return;
      }

      const result = await service.createComplaint({
        actor: req.resolvedActor,
        userRoleContext: rawContext as ComplaintUserRoleContext | undefined,
        category: body.category as ComplaintCategory,
        relatedJobId:
          body.relatedJobId === null || body.relatedJobId === undefined
            ? null
            : (body.relatedJobId as string),
        subject: typeof body.subject === 'string' ? body.subject : '',
        message: typeof body.message === 'string' ? body.message : '',
      });
      sendResult(res, result);
    })
  );

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const classified = classifyFirestoreError(err);
    res.status(classified.httpStatus).json({
      ok: false,
      code: classified.code,
      messageEn: classified.messageEn,
      messageAr: 'خدمة الحسابات غير متاحة مؤقتاً. يرجى المحاولة مرة أخرى.',
    });
  });

  return router;
}
