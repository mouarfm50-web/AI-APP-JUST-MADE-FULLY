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
import type {
  ActivityType,
  AdminRole,
  KycStatus,
  LedgerEntryType,
  ProviderType,
} from '../domain/types.ts';
import { runWithContentionRetry } from '../lib/shardedCounters.ts';
import type { AdminActorIdentity } from '../domain/profileReview.ts';
import { AdminAuthError } from './firebaseAdminAuth.ts';

export type MeActorResolver = (
  req: Request
) => Promise<AdminActorIdentity | null> | AdminActorIdentity | null;
import {
  FOUNDER_OWNERSHIP_DOC_PATH,
  resolveAuthoritativeAdminRoleFromSnapshots,
} from './firestoreFounderOwnership.ts';
import {
  classifyFirestoreError,
  type FirestoreTimestampFactory,
} from './firestorePaymobAdapter.ts';
import type { FirestoreKycMediaService } from './kycMediaService.ts';
import type { ProfileReviewFirestoreClient } from './firestoreProfileReviewAdapter.ts';
import { extractValidWalletCents, fromPiastresStrict } from './reservationRelease.ts';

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
}

export interface CloudAccountProfileSnapshot {
  uid: string;
  email: string;
  displayName: string;
  phone: string;
  regionId: string;
  role: 'CUSTOMER' | 'PROVIDER';
  accountStatus: 'ACTIVE' | 'SUSPENDED';
  suspensionReasonVisible: string | null;
  profileReviewStatus: KycStatus;
  kycStatus: KycStatus;
  kycRejectionReason: string | null;
  reviewRound: number;
  reviewVersion: number;
  customerEnabled: boolean;
  providerEnabled: boolean;
  adminRole: AdminRole | null;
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

export interface CloudAccountStateSnapshot {
  account: CloudAccountProfileSnapshot;
  ledgers: CloudAccountLedgerItem[];
  reservations: Array<Record<string, unknown> & { id: string }>;
  jobs: Array<Record<string, unknown> & { id: string }>;
  matches: Array<Record<string, unknown> & { id: string }>;
  chatMessages: Array<Record<string, unknown> & { id: string }>;
  promotions: Array<Record<string, unknown> & { id: string }>;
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
    raw === 'ADMIN_ADJUSTMENT'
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

  private buildAccountSnapshot(params: {
    uid: string;
    userData: Record<string, unknown>;
    privateData: Record<string, unknown>;
    walletData: Record<string, unknown> | undefined;
    adminRole: AdminRole | null;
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
    const accountStatus: 'ACTIVE' | 'SUSPENDED' =
      userData.accountStatus === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE';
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
    const regionId = workRegionIds[0] || 'reg_maadi';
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
        }
      : null;

    return {
      uid,
      email,
      displayName,
      phone,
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
      this.db.runTransaction<AccountServiceResult<CloudAccountProfileSnapshot>>(async (tx) => {
        const [userSnap, privateSnap, walletSnap, adminSnap, founderSnap] = await Promise.all([
          tx.get(userRef),
          tx.get(privateRef),
          tx.get(walletRef),
          tx.get(adminRef),
          tx.get(founderRef),
        ]);

        let userData: Record<string, unknown>;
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
          if (!userData.displayName && fallbackName) {
            userData.displayName = fallbackName;
            tx.set(userRef, { displayName: fallbackName, updatedAt: nowTs }, { merge: true });
          }
        }

        let privateData: Record<string, unknown>;
        if (!privateSnap.exists || !privateSnap.data()) {
          privateData = {
            uid: actor.uid,
            email: normalizedEmail,
            customerEnabled: true,
            updatedAt: nowTs,
          };
          tx.set(privateRef, privateData);
        } else {
          privateData = { ...privateSnap.data()! };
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

        const snapshot = this.buildAccountSnapshot({
          uid: actor.uid,
          userData,
          privateData,
          walletData,
          adminRole: authRoleRes.ok ? authRoleRes.data.role : null,
          fallbackEmail: normalizedEmail,
          fallbackDisplayName: fallbackName,
          nowIso,
        });

        return { ok: true, httpStatus: 200, data: snapshot };
      })
    );
    return retryRes.value;
  }

  /**
   * Returns complete server-authoritative state for the signed-in user:
   * account + provider profile + wallet balance + recent ledgers + reservations + jobs + matches + promos.
   */
  async getAccountState(params: {
    actor: AccountActorIdentity | null | undefined;
    nowIso?: string;
  }): Promise<AccountServiceResult<CloudAccountStateSnapshot>> {
    const bootRes = await this.bootstrapAccount({
      actor: params.actor,
      nowIso: params.nowIso,
    });
    if (!bootRes.ok) return bootRes;

    const uid = bootRes.data.uid;
    const nowIso = params.nowIso ?? new Date().toISOString();

    const [
      ledgersSnap,
      reservationsSnap,
      jobsSnap,
      customerMatchesSnap,
      providerMatchesSnap,
      promotionsSnap,
    ] = await Promise.all([
      this.db
        .collection(`wallets/${uid}/ledgers`)
        .orderBy('createdAt', 'desc')
        .limit(40)
        .get(),
      this.db.collection('job_reservations').where('customerId', '==', uid).limit(40).get(),
      this.db
        .collection('jobs')
        .where('customerId', '==', uid)
        .orderBy('createdAt', 'desc')
        .orderBy('__name__', 'desc')
        .limit(40)
        .get(),
      this.db
        .collection('matches')
        .where('customerId', '==', uid)
        .orderBy('createdAt', 'desc')
        .orderBy('__name__', 'desc')
        .limit(40)
        .get(),
      this.db
        .collection('matches')
        .where('providerId', '==', uid)
        .orderBy('createdAt', 'desc')
        .orderBy('__name__', 'desc')
        .limit(40)
        .get(),
      this.db
        .collection('promotions')
        .where('targetUserId', '==', uid)
        .where('status', '==', 'ACTIVE')
        .where('validTo', '>', this.toTimestamp(nowIso))
        .orderBy('validTo', 'asc')
        .orderBy('__name__', 'asc')
        .limit(30)
        .get(),
    ]);

    const ledgers: CloudAccountLedgerItem[] = ledgersSnap.docs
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
      });

    const reservations = reservationsSnap.docs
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
    for (const d of jobsSnap.docs) {
      const data = d.data();
      if (!data) continue;
      jobsById.set(d.id, {
        ...data,
        id: d.id,
        expiresAt: toIsoString(data.expiresAt, nowIso),
        createdAt: toIsoString(data.createdAt, nowIso),
        updatedAt: toIsoString(data.updatedAt, nowIso),
      });
    }

    const matchMap = new Map<string, Record<string, unknown> & { id: string }>();
    for (const snap of [customerMatchesSnap, providerMatchesSnap]) {
      for (const d of snap.docs) {
        const data = d.data();
        if (!data) continue;
        const createdAtIso = toIsoString(data.createdAt, nowIso);
        const hoursRaw = Number(data.communicationWindowHours);
        const commHours =
          Number.isFinite(hoursRaw) && hoursRaw >= 1 && hoursRaw <= 720
            ? Math.round(hoursRaw)
            : 24;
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
              .orderBy('createdAt', 'asc')
              .orderBy('__name__', 'asc')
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
      for (const d of snap.docs) {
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

    const promotions = promotionsSnap.docs
      .filter((d) => Boolean(d.data()))
      .map((d) => {
        const data = d.data()!;
        return {
          ...data,
          id: d.id,
          validFrom: toIsoString(data.validFrom, nowIso),
          validTo: toIsoString(data.validTo, nowIso),
          createdAt: toIsoString(data.createdAt, nowIso),
        };
      });

    return {
      ok: true,
      httpStatus: 200,
      data: {
        account: bootRes.data,
        ledgers,
        reservations,
        jobs: Array.from(jobsById.values()),
        matches: enrichedMatches,
        chatMessages,
        promotions,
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

    const requiresStorefront =
      providerType === 'SHOP_STORE' ||
      providerType === 'TRADER_MERCHANT' ||
      providerType === 'HYBRID';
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

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction<AccountServiceResult<CloudAccountProfileSnapshot>>(async (tx) => {
        const [userSnap, privateSnap, walletSnap, adminSnap, founderSnap] = await Promise.all([
          tx.get(userRef),
          tx.get(privateRef),
          tx.get(walletRef),
          tx.get(adminRef),
          tx.get(founderRef),
        ]);

        const existingUser = userSnap.exists ? userSnap.data() ?? {} : {};
        if (existingUser.accountStatus === 'SUSPENDED') {
          return {
            ok: false,
            httpStatus: 403,
            code: 'ACCOUNT_SUSPENDED',
            messageEn: 'Suspended accounts cannot submit provider KYC applications.',
            messageAr: 'لا يمكن للحسابات الموقوفة تقديم طلب توثيق مقدم خدمة.',
          };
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
          accountStatus:
            existingUser.accountStatus === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE',
          profileReviewStatus: existingUser.profileReviewStatus ?? 'APPROVED',
          kycStatus: 'PENDING_REVIEW',
          kycRejectionReason: null,
          reviewRound: nextRound,
          reviewVersion: nextVersion,
          providerType,
          activityType,
          isAvailable: false,
          customMatchRadiusMeters: radiusMeters,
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

        const snapshot = this.buildAccountSnapshot({
          uid: actor.uid,
          userData: nextUserData,
          privateData: nextPrivateData,
          walletData,
          adminRole: authRoleRes.ok ? authRoleRes.data.role : null,
          fallbackEmail: normalizedEmail,
          fallbackDisplayName: displayName,
          nowIso,
        });

        return { ok: true, httpStatus: 201, data: snapshot };
      })
    );
    return retryRes.value;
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

    const retryRes = await runWithContentionRetry(() =>
      this.db.runTransaction<AccountServiceResult<CloudAccountProfileSnapshot>>(async (tx) => {
        const [userSnap, privateSnap, walletSnap, adminSnap, founderSnap] = await Promise.all([
          tx.get(userRef),
          tx.get(privateRef),
          tx.get(walletRef),
          tx.get(adminRef),
          tx.get(founderRef),
        ]);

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

        if (userData.accountStatus !== 'ACTIVE') {
          return {
            ok: false,
            httpStatus: 403,
            code: 'ACCOUNT_SUSPENDED',
            messageEn: 'Suspended provider accounts cannot update settings.',
            messageAr: 'الحساب معلق ولا يمكن تعديل الإعدادات التشغيلية.',
          };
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
          userData.customMatchRadiusMeters = Math.max(
            300,
            Math.min(5000, Math.round(input.customMatchRadiusMeters))
          );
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
          privateData.storefrontPhotoUrl = check.objectPath;
        }

        if (input.resubmitForReview) {
          const prevRound = Math.max(1, Math.round(Number(userData.reviewRound ?? 1)));
          const prevVersion = Math.max(1, Math.round(Number(userData.reviewVersion ?? 1)));
          userData.kycStatus = 'PENDING_REVIEW';
          userData.kycRejectionReason = null;
          userData.isAvailable = false;
          userData.reviewRound = prevRound + 1;
          userData.reviewVersion = prevVersion + 1;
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

        return {
          ok: true,
          httpStatus: 200,
          data: this.buildAccountSnapshot({
            uid: actor.uid,
            userData,
            privateData,
            walletData,
            adminRole: authRoleRes.ok ? authRoleRes.data.role : null,
            fallbackEmail: normalizedEmail,
            fallbackDisplayName: String(userData.displayName ?? actor.uid),
            nowIso,
          }),
        };
      })
    );
    return retryRes.value;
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
