/**
 * Authoritative Firestore Founder Ownership & Two-Step Transfer Service.
 *
 * Replaces permanent email-based Founder bypasses with a server-controlled
 * Firestore authority document (`/platform_ownership/founder`), a permanent
 * one-time bootstrap lock, and an atomic, auditable two-step ownership
 * transfer workflow (`/founder_transfers/{transferId}`).
 *
 * Security invariants enforced on every transaction:
 * 1. Zero email-based privilege bypasses: runtime Founder privileges are
 *    resolved EXCLUSIVELY from `/platform_ownership/founder` (`status == 'ACTIVE'`
 *    and `ownerUid == actor.uid`) cross-checked against `/admins/{uid}` and
 *    `/users/{uid}`.
 * 2. Revoked `/admins/{uid}` or suspended `/users/{uid}` is ALWAYS denied, even
 *    if the email matches a historical Founder email.
 * 3. Exactly ONE active Founder exists after bootstrap; the platform can never
 *    become ownerless or have two simultaneous active Founders.
 * 4. One-time bootstrap permanently locks itself once `/platform_ownership/founder`
 *    exists and fails closed (`409 FOUNDER_ALREADY_INITIALIZED`) on any retry.
 * 5. Ownership transfer requires explicit initiation by the current Founder AND
 *    explicit authenticated acceptance by the eligible nominee, committing
 *    ownership swap + old Founder revocation + new Founder promotion + audit
 *    records in a single Firestore transaction.
 */

import crypto from 'node:crypto';
import {
  hasAdminPermission,
  type AdminActorIdentity,
  type AdminPermission,
} from '../domain/profileReview.ts';
import type { AdminRole } from '../domain/types.ts';
import { runWithContentionRetry } from '../lib/shardedCounters.ts';
import type {
  ProfileReviewFirestoreClientLike,
  ProfileReviewDocSnapshotLike,
} from './firestoreProfileReviewAdapter.ts';

export const FOUNDER_OWNERSHIP_DOC_PATH = 'platform_ownership/founder';
export const FOUNDER_TRANSFERS_COLLECTION = 'founder_transfers';
export const DEFAULT_TRANSFER_TTL_HOURS = 48;
export const MAX_TRANSFER_TTL_HOURS = 168; // 7 days

export type FounderTransferStatus = 'PENDING' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED';

export interface FounderOwnershipRecord {
  id: 'founder';
  ownerUid: string;
  ownerEmail: string;
  status: 'ACTIVE';
  bootstrapCompleted: true;
  bootstrappedAt: string;
  bootstrappedBy: string;
  version: number;
  transferCount: number;
  pendingTransferId: string | null;
  lastTransferredAt: string | null;
  previousOwnerUid: string | null;
  updatedAt: string;
}

export interface FounderTransferRecord {
  id: string;
  fromUid: string;
  fromEmail: string;
  toUid: string;
  toEmail: string;
  status: FounderTransferStatus;
  reason: string;
  idempotencyKey: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
}

export type OwnershipResult<T> =
  | { ok: true; httpStatus: number; data: T }
  | {
      ok: false;
      httpStatus: number;
      code: string;
      messageEn: string;
      messageAr: string;
    };

export interface AuthorizedAdminContext {
  actor: AdminActorIdentity;
  role: AdminRole;
  isFounder: boolean;
  founderUid: string | null;
}

export interface FounderBootstrapPolicy {
  enabled?: boolean;
  secret?: string;
  allowedUid?: string;
  allowedEmail?: string;
}

function normalizeEmail(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function toIso(value: unknown, fallbackIso: string): string {
  if (!value) return fallbackIso;
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object' && value !== null && 'toDate' in value) {
    const fn = (value as { toDate?: () => Date }).toDate;
    if (typeof fn === 'function') return fn().toISOString();
  }
  return fallbackIso;
}

function toDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'string') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === 'object' && value !== null && 'toDate' in value) {
    const fn = (value as { toDate?: () => Date }).toDate;
    if (typeof fn === 'function') {
      const d = fn();
      return Number.isNaN(d.getTime()) ? null : d;
    }
  }
  return null;
}

function parseAdminRole(value: unknown): AdminRole | null {
  if (value === 'SUPER_ADMIN' || value === 'ADMIN' || value === 'PROFILE_REVIEW_ADMIN') {
    return value;
  }
  return null;
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function deterministicTransferId(idempotencyKey: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`founder_transfer:${idempotencyKey}`)
    .digest('hex')
    .slice(0, 24);
  return `fxf_${hash}`;
}

export function fromFirestoreOwnershipDoc(
  data: Record<string, unknown>,
  fallbackIso: string
): FounderOwnershipRecord {
  return {
    id: 'founder',
    ownerUid: typeof data.ownerUid === 'string' ? data.ownerUid : '',
    ownerEmail: typeof data.ownerEmail === 'string' ? data.ownerEmail : '',
    status: 'ACTIVE',
    bootstrapCompleted: true,
    bootstrappedAt: toIso(data.bootstrappedAt, fallbackIso),
    bootstrappedBy: typeof data.bootstrappedBy === 'string' ? data.bootstrappedBy : '',
    version: typeof data.version === 'number' && Number.isFinite(data.version) ? data.version : 1,
    transferCount:
      typeof data.transferCount === 'number' && Number.isFinite(data.transferCount)
        ? data.transferCount
        : 0,
    pendingTransferId:
      typeof data.pendingTransferId === 'string' && data.pendingTransferId.trim()
        ? data.pendingTransferId.trim()
        : null,
    lastTransferredAt: data.lastTransferredAt ? toIso(data.lastTransferredAt, fallbackIso) : null,
    previousOwnerUid:
      typeof data.previousOwnerUid === 'string' && data.previousOwnerUid.trim()
        ? data.previousOwnerUid.trim()
        : null,
    updatedAt: toIso(data.updatedAt, fallbackIso),
  };
}

export function fromFirestoreTransferDoc(
  id: string,
  data: Record<string, unknown>,
  fallbackIso: string
): FounderTransferRecord {
  const rawStatus = data.status;
  const status: FounderTransferStatus =
    rawStatus === 'PENDING' ||
    rawStatus === 'COMPLETED' ||
    rawStatus === 'CANCELLED' ||
    rawStatus === 'EXPIRED'
      ? rawStatus
      : 'PENDING';

  return {
    id,
    fromUid: typeof data.fromUid === 'string' ? data.fromUid : '',
    fromEmail: typeof data.fromEmail === 'string' ? data.fromEmail : '',
    toUid: typeof data.toUid === 'string' ? data.toUid : '',
    toEmail: typeof data.toEmail === 'string' ? data.toEmail : '',
    status,
    reason: typeof data.reason === 'string' ? data.reason : '',
    idempotencyKey: typeof data.idempotencyKey === 'string' ? data.idempotencyKey : '',
    expiresAt: toIso(data.expiresAt, fallbackIso),
    createdAt: toIso(data.createdAt, fallbackIso),
    updatedAt: toIso(data.updatedAt, fallbackIso),
    completedAt: data.completedAt ? toIso(data.completedAt, fallbackIso) : null,
    cancelledAt: data.cancelledAt ? toIso(data.cancelledAt, fallbackIso) : null,
    cancelledBy: typeof data.cancelledBy === 'string' ? data.cancelledBy : null,
    cancelReason: typeof data.cancelReason === 'string' ? data.cancelReason : null,
  };
}

/**
 * Resolves authoritative Founder & Admin privileges purely from server-controlled
 * Firestore documents (`/platform_ownership/founder`, `/admins/{uid}`, `/users/{uid}`).
 *
 * NEVER grants privileges based on an email comparison.
 * ALWAYS denies revoked admin accounts and suspended user accounts.
 */
export function resolveAuthoritativeAdminRoleFromSnapshots(params: {
  actor: AdminActorIdentity | null;
  ownershipSnap: ProfileReviewDocSnapshotLike | null;
  actorAdminSnap: ProfileReviewDocSnapshotLike | null;
  actorUserSnap?: ProfileReviewDocSnapshotLike | null;
  requiredPermission?: AdminPermission;
}): OwnershipResult<AuthorizedAdminContext> {
  const { actor, ownershipSnap, actorAdminSnap, actorUserSnap, requiredPermission } = params;

  if (!actor || !actor.uid || !actor.uid.trim()) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'UNAUTHENTICATED',
      messageEn: 'Authentication is required.',
      messageAr: 'يجب تسجيل الدخول للمتابعة.',
    };
  }

  if (!actor.emailVerified) {
    return {
      ok: false,
      httpStatus: 403,
      code: 'EMAIL_NOT_VERIFIED',
      messageEn: 'Verified email authentication is required for administrative access.',
      messageAr: 'يجب توثيق البريد الإلكتروني للوصول إلى لوحة الإدارة.',
    };
  }

  // Suspended or non-ACTIVE user accounts NEVER retain administrative privileges
  if (actorUserSnap?.exists && actorUserSnap.data()) {
    const accountStatus = actorUserSnap.data()!.accountStatus;
    if (accountStatus !== 'ACTIVE') {
      return {
        ok: false,
        httpStatus: 403,
        code: 'ACCOUNT_SUSPENDED',
        messageEn: 'Suspended or inactive accounts cannot perform administrative operations.',
        messageAr: 'لا يمكن للحسابات الموقوفة أو غير النشطة تنفيذ العمليات الإدارية.',
      };
    }
  }

  // Extract authoritative Founder UID from /platform_ownership/founder
  const ownershipData =
    ownershipSnap?.exists && ownershipSnap.data() ? ownershipSnap.data()! : null;
  const authoritativeFounderUid =
    ownershipData &&
    ownershipData.status === 'ACTIVE' &&
    typeof ownershipData.ownerUid === 'string' &&
    ownershipData.ownerUid.trim().length > 0
      ? ownershipData.ownerUid.trim()
      : null;

  const adminData =
    actorAdminSnap?.exists && actorAdminSnap.data() ? actorAdminSnap.data()! : null;
  const adminStatus =
    adminData && typeof adminData.status === 'string' ? adminData.status : null;

  // Fail closed: any existing /admins/{uid} doc MUST explicitly declare status === 'ACTIVE'
  if (adminData && adminStatus !== 'ACTIVE') {
    return {
      ok: false,
      httpStatus: 403,
      code: 'FORBIDDEN_ADMIN_ACCESS',
      messageEn: 'Your administrative record is revoked or missing an explicit ACTIVE status.',
      messageAr: 'سجل الصلاحيات الإدارية ملغى أو غير نشط ولا يمكنك الوصول.',
    };
  }

  let resolvedRole: AdminRole | null = null;
  let isFounder = false;

  if (authoritativeFounderUid && authoritativeFounderUid === actor.uid) {
    // If an /admins/{uid} record exists for the Founder, it MUST explicitly hold SUPER_ADMIN
    if (adminData && parseAdminRole(adminData.adminRole) !== 'SUPER_ADMIN') {
      return {
        ok: false,
        httpStatus: 403,
        code: 'FORBIDDEN_ADMIN_ACCESS',
        messageEn: 'Founder admin record is malformed or does not match SUPER_ADMIN.',
        messageAr: 'سجل صلاحية المؤسس غير مكتمل أو غير مطابق.',
      };
    }
    // Sole authoritative Founder verified via /platform_ownership/founder (and active /admins record if present)
    resolvedRole = 'SUPER_ADMIN';
    isFounder = true;
  } else if (adminData) {
    const parsed = parseAdminRole(adminData.adminRole);
    if (parsed === 'SUPER_ADMIN') {
      // CRITICAL: A /admins/{uid} doc claiming SUPER_ADMIN without matching /platform_ownership/founder
      // MUST NEVER grant SUPER_ADMIN privileges (prevents dual-founder or stale privilege leakage).
      return {
        ok: false,
        httpStatus: 403,
        code: 'FORBIDDEN_ADMIN_ACCESS',
        messageEn: 'Founder ownership authority is not held by this account.',
        messageAr: 'هذا الحساب لا يحمل صلاحية المؤسس المعتمدة في النظام.',
      };
    } else if (parsed === 'ADMIN' || parsed === 'PROFILE_REVIEW_ADMIN') {
      resolvedRole = parsed;
    } else {
      // Fail closed (P0-03): NEVER default a missing/unknown adminRole to ADMIN
      return {
        ok: false,
        httpStatus: 403,
        code: 'FORBIDDEN_ADMIN_ACCESS',
        messageEn: 'Administrative record is missing an explicit valid adminRole.',
        messageAr: 'سجل الإدارة يفتقر إلى دور إداري صريح وصالح.',
      };
    }
  }

  if (!resolvedRole) {
    return {
      ok: false,
      httpStatus: 403,
      code: 'FORBIDDEN_ADMIN_ACCESS',
      messageEn: 'You do not have active administrative privileges.',
      messageAr: 'لا تملك صلاحيات إدارية نشطة للوصول إلى هذا المسار.',
    };
  }

  if (requiredPermission && !hasAdminPermission(resolvedRole, requiredPermission)) {
    return {
      ok: false,
      httpStatus: 403,
      code: 'INSUFFICIENT_ADMIN_PERMISSION',
      messageEn: `Your administrative role (${resolvedRole}) is not permitted to perform ${requiredPermission}.`,
      messageAr: `دورك الإداري الحالي (${resolvedRole}) لا يسمح بتنفيذ هذه العملية (${requiredPermission}).`,
    };
  }

  return {
    ok: true,
    httpStatus: 200,
    data: {
      actor,
      role: resolvedRole,
      isFounder,
      founderUid: authoritativeFounderUid,
    },
  };
}

export class FirestoreFounderOwnershipService {
  private readonly db: ProfileReviewFirestoreClientLike;
  private readonly bootstrapPolicy: FounderBootstrapPolicy;

  constructor(options: {
    db: ProfileReviewFirestoreClientLike;
    bootstrapPolicy?: FounderBootstrapPolicy;
  }) {
    this.db = options.db;
    this.bootstrapPolicy = options.bootstrapPolicy ?? {};
  }

  /**
   * Returns current authoritative Founder ownership record and any pending transfer.
   * Restricted to active SUPER_ADMIN (Founder) or active ADMIN (read-only visibility).
   */
  async getOwnershipStatus(params: {
    actor: AdminActorIdentity | null;
    nowIso?: string;
  }): Promise<
    OwnershipResult<{
      initialized: boolean;
      ownership: FounderOwnershipRecord | null;
      pendingTransfer: FounderTransferRecord | null;
    }>
  > {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const ownershipRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);
    const actorUid = params.actor?.uid?.trim() || '__anonymous__';
    const [ownershipSnap, actorAdminSnap, actorUserSnap] = await Promise.all([
      ownershipRef.get(),
      params.actor?.uid ? this.db.doc(`admins/${actorUid}`).get() : Promise.resolve(null),
      params.actor?.uid ? this.db.doc(`users/${actorUid}`).get() : Promise.resolve(null),
    ]);

    const authz = resolveAuthoritativeAdminRoleFromSnapshots({
      actor: params.actor,
      ownershipSnap,
      actorAdminSnap,
      actorUserSnap,
      requiredPermission: 'audit:read',
    });
    if (!authz.ok) return authz;
    if (authz.data.role !== 'SUPER_ADMIN' && authz.data.role !== 'ADMIN') {
      return {
        ok: false,
        httpStatus: 403,
        code: 'INSUFFICIENT_ADMIN_PERMISSION',
        messageEn: 'Viewing platform ownership requires Founder or Full Admin privileges.',
        messageAr: 'عرض ملكية المنصة يتطلب صلاحية المؤسس أو المدير الكامل.',
      };
    }

    if (!ownershipSnap.exists || !ownershipSnap.data()) {
      return {
        ok: true,
        httpStatus: 200,
        data: { initialized: false, ownership: null, pendingTransfer: null },
      };
    }

    const ownership = fromFirestoreOwnershipDoc(ownershipSnap.data()!, nowIso);
    let pendingTransfer: FounderTransferRecord | null = null;
    if (ownership.pendingTransferId) {
      const trSnap = await this.db
        .doc(`${FOUNDER_TRANSFERS_COLLECTION}/${ownership.pendingTransferId}`)
        .get();
      if (trSnap.exists && trSnap.data()) {
        pendingTransfer = fromFirestoreTransferDoc(trSnap.id, trSnap.data()!, nowIso);
      }
    }

    return {
      ok: true,
      httpStatus: 200,
      data: {
        initialized: true,
        ownership,
        pendingTransfer,
      },
    };
  }

  /**
   * Returns a pending Founder ownership transfer ONLY when the signed-in,
   * email-verified caller is the nominated recipient (`transfer.toUid === actor.uid`).
   * Never requires admin privileges and never leaks data to non-nominees.
   */
  async getIncomingFounderTransferForNominee(params: {
    actor: AdminActorIdentity | null;
    nowIso?: string;
  }): Promise<OwnershipResult<{ transfer: FounderTransferRecord | null }>> {
    if (!params.actor || !params.actor.uid || !params.actor.uid.trim()) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required.',
        messageAr: 'يجب تسجيل الدخول.',
      };
    }

    if (!params.actor.emailVerified) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_NOT_VERIFIED',
        messageEn: 'Verified email authentication is required.',
        messageAr: 'يجب توثيق البريد الإلكتروني.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const callerUid = params.actor.uid.trim();
    const ownershipSnap = await this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH).get();
    if (!ownershipSnap.exists || !ownershipSnap.data()) {
      return { ok: true, httpStatus: 200, data: { transfer: null } };
    }

    const ownership = fromFirestoreOwnershipDoc(ownershipSnap.data()!, nowIso);
    if (!ownership.pendingTransferId) {
      return { ok: true, httpStatus: 200, data: { transfer: null } };
    }

    const trSnap = await this.db
      .doc(`${FOUNDER_TRANSFERS_COLLECTION}/${ownership.pendingTransferId}`)
      .get();
    if (!trSnap.exists || !trSnap.data()) {
      return { ok: true, httpStatus: 200, data: { transfer: null } };
    }

    const transfer = fromFirestoreTransferDoc(trSnap.id, trSnap.data()!, nowIso);
    if (
      transfer.toUid !== callerUid ||
      transfer.status !== 'PENDING' ||
      Date.parse(transfer.expiresAt) <= nowMs
    ) {
      return { ok: true, httpStatus: 200, data: { transfer: null } };
    }

    return { ok: true, httpStatus: 200, data: { transfer } };
  }

  /**
   * One-time Founder bootstrap.
   *
   * Permanently locks itself after creating `/platform_ownership/founder`:
   * - Requires explicit server-side bootstrap enablement (enabled flag or matching secret).
   * - If `allowedUid` or `allowedEmail` is configured on the server bootstrap policy,
   *   the authenticated caller must match.
   * - Atomically creates `/platform_ownership/founder`, `/admins/{uid}` (`SUPER_ADMIN`, `ACTIVE`),
   *   `/admin_role_history/rolehist_founder_bootstrap`, and `/audit_logs/aud_founder_bootstrap`.
   * - Any subsequent call fails closed with `409 FOUNDER_ALREADY_INITIALIZED`, even if
   *   environment variables remain set.
   */
  async bootstrapFounder(params: {
    actor: AdminActorIdentity | null;
    bootstrapSecret?: string;
    nowIso?: string;
  }): Promise<OwnershipResult<{ ownership: FounderOwnershipRecord }>> {
    if (!params.actor || !params.actor.uid || !params.actor.uid.trim()) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authenticated identity is required to bootstrap Founder ownership.',
        messageAr: 'يجب تسجيل الدخول لتهيئة ملكية المؤسس.',
      };
    }

    if (!params.actor.emailVerified || !normalizeEmail(params.actor.email)) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_NOT_VERIFIED',
        messageEn: 'Founder bootstrap requires a verified email address.',
        messageAr: 'تتطلب تهيئة المؤسس بريداً إلكترونياً موثقاً.',
      };
    }

    const policy = this.bootstrapPolicy;
    const hasSecretPolicy = typeof policy.secret === 'string' && policy.secret.trim().length > 0;
    const isEnabled = Boolean(policy.enabled) || hasSecretPolicy;
    if (!isEnabled) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'FOUNDER_BOOTSTRAP_DISABLED',
        messageEn: 'Founder one-time bootstrap is disabled on this server.',
        messageAr: 'آلية التهيئة لمرة واحدة للمؤسس معطلة على هذا الخادم.',
      };
    }

    const hasUidConstraint = Boolean(policy.allowedUid && policy.allowedUid.trim().length > 0);
    const hasEmailConstraint = Boolean(
      policy.allowedEmail && normalizeEmail(policy.allowedEmail).length > 0
    );
    if (!hasUidConstraint && !hasEmailConstraint) {
      return {
        ok: false,
        httpStatus: 500,
        code: 'FOUNDER_BOOTSTRAP_MISCONFIGURED',
        messageEn:
          'Founder bootstrap requires FOUNDER_BOOTSTRAP_UID or FOUNDER_BOOTSTRAP_EMAIL to be explicitly configured.',
        messageAr:
          'تهيئة المؤسس تتطلب تحديد معرف الحساب أو البريد الإلكتروني المصرح له صراحةً في إعدادات الخادم.',
      };
    }

    if (hasSecretPolicy) {
      const provided = typeof params.bootstrapSecret === 'string' ? params.bootstrapSecret : '';
      if (!provided || !timingSafeEqualString(provided, policy.secret!.trim())) {
        return {
          ok: false,
          httpStatus: 403,
          code: 'INVALID_BOOTSTRAP_SECRET',
          messageEn: 'Invalid Founder bootstrap authorization secret.',
          messageAr: 'رمز التهيئة غير صالح.',
        };
      }
    }

    const callerEmail = normalizeEmail(params.actor.email);
    if (policy.allowedUid && policy.allowedUid.trim() !== params.actor.uid.trim()) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'FOUNDER_BOOTSTRAP_FORBIDDEN',
        messageEn: 'This account is not authorized for initial Founder bootstrap.',
        messageAr: 'هذا الحساب غير مصرح له بالتهيئة الأولية للمؤسس.',
      };
    }
    if (policy.allowedEmail && normalizeEmail(policy.allowedEmail) !== callerEmail) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'FOUNDER_BOOTSTRAP_FORBIDDEN',
        messageEn: 'This account email does not match the initial Founder bootstrap target.',
        messageAr: 'البريد الإلكتروني لا يطابق هدف التهيئة الأولية للمؤسس.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowDate = new Date(nowIso);
    const uid = params.actor.uid.trim();
    const ownershipRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);
    const adminRef = this.db.doc(`admins/${uid}`);
    const userRef = this.db.doc(`users/${uid}`);
    const roleHistRef = this.db.doc('admin_role_history/rolehist_founder_bootstrap');
    const auditRef = this.db.doc('audit_logs/aud_founder_bootstrap');

    const retry = await runWithContentionRetry<
      OwnershipResult<{ ownership: FounderOwnershipRecord }>
    >(
      () =>
        this.db.runTransaction(async (tx) => {
          const [ownershipSnap, userSnap] = await Promise.all([
            tx.get(ownershipRef),
            tx.get(userRef),
          ]);

          if (ownershipSnap.exists && ownershipSnap.data()) {
            return {
              ok: false,
              httpStatus: 409,
              code: 'FOUNDER_ALREADY_INITIALIZED',
              messageEn:
                'Founder ownership has already been initialized and one-time bootstrap is permanently locked.',
              messageAr:
                'تمت تهيئة ملكية المؤسس بالفعل وتم إغلاق التهيئة لمرة واحدة نهائياً.',
            };
          }

          if (userSnap.exists && userSnap.data()?.accountStatus && userSnap.data()!.accountStatus !== 'ACTIVE') {
            return {
              ok: false,
              httpStatus: 403,
              code: 'ACCOUNT_SUSPENDED',
              messageEn: 'Cannot bootstrap Founder ownership onto a suspended account.',
              messageAr: 'لا يمكن تهيئة ملكية المؤسس على حساب موقوف.',
            };
          }

          const ownershipDoc: Record<string, unknown> = {
            id: 'founder',
            ownerUid: uid,
            ownerEmail: callerEmail,
            status: 'ACTIVE',
            bootstrapCompleted: true,
            bootstrappedAt: nowDate,
            bootstrappedBy: uid,
            version: 1,
            transferCount: 0,
            pendingTransferId: null,
            lastTransferredAt: null,
            previousOwnerUid: null,
            updatedAt: nowDate,
          };

          tx.set(ownershipRef, ownershipDoc);
          tx.set(adminRef, {
            uid,
            email: callerEmail,
            adminRole: 'SUPER_ADMIN',
            status: 'ACTIVE',
            grantedBy: 'SYSTEM_BOOTSTRAP',
            grantedAt: nowDate,
            updatedAt: nowDate,
          });
          tx.set(roleHistRef, {
            id: 'rolehist_founder_bootstrap',
            action: 'ASSIGNED',
            targetUserId: uid,
            targetEmail: callerEmail,
            previousRole: 'NONE',
            newRole: 'SUPER_ADMIN',
            actorId: uid,
            actorRole: 'SUPER_ADMIN',
            reason: 'One-time authoritative Founder ownership bootstrap',
            createdAt: nowDate,
          });
          tx.set(auditRef, {
            id: 'aud_founder_bootstrap',
            actorId: uid,
            action: 'FOUNDER_OWNERSHIP_BOOTSTRAPPED',
            targetType: 'PLATFORM_OWNERSHIP',
            targetId: 'founder',
            summary: `Initialized sole authoritative Founder ownership for uid=${uid}`,
            createdAt: nowDate,
          });

          return {
            ok: true,
            httpStatus: 201,
            data: { ownership: fromFirestoreOwnershipDoc(ownershipDoc, nowIso) },
          };
        }),
      { maxAttempts: 4, baseDelayMs: 25, maxDelayMs: 300 }
    );

    return retry.value;
  }

  /**
   * Step 1 of Two-Step Founder Ownership Transfer:
   * Current active Founder nominates an eligible active, email-verified user.
   */
  async initiateFounderTransfer(params: {
    actor: AdminActorIdentity | null;
    targetUid: string;
    reason?: string;
    idempotencyKey: string;
    expiresInHours?: number;
    nowIso?: string;
  }): Promise<OwnershipResult<{ transfer: FounderTransferRecord; duplicate: boolean }>> {
    const targetUid = (params.targetUid ?? '').trim();
    if (!targetUid) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'TARGET_UID_REQUIRED',
        messageEn: 'Target nominee UID is required.',
        messageAr: 'معرف المرشح لنقل الملكية مطلوب.',
      };
    }

    const idemKey = (params.idempotencyKey ?? '').trim();
    if (!idemKey || idemKey.length > 128) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        messageEn: 'A valid idempotencyKey (1-128 chars) is required for Founder transfer initiation.',
        messageAr: 'مفتاح عدم التكرار مطلوب لبدء نقل ملكية المؤسس.',
      };
    }

    const ttlHours =
      typeof params.expiresInHours === 'number' && Number.isFinite(params.expiresInHours)
        ? Math.max(1, Math.min(MAX_TRANSFER_TTL_HOURS, Math.round(params.expiresInHours)))
        : DEFAULT_TRANSFER_TTL_HOURS;

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowDate = new Date(nowIso);
    const expiresDate = new Date(nowDate.getTime() + ttlHours * 3_600_000);
    const reason =
      (params.reason ?? '').trim().slice(0, 300) || 'Planned Founder ownership handover';
    const transferId = deterministicTransferId(idemKey);

    const ownershipRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);
    const actorUid = params.actor?.uid?.trim() || '__anonymous__';
    const actorAdminRef = this.db.doc(`admins/${actorUid}`);
    const actorUserRef = this.db.doc(`users/${actorUid}`);
    const targetUserRef = this.db.doc(`users/${targetUid}`);
    const targetPrivateRef = this.db.doc(`users/${targetUid}/private/info`);
    const transferRef = this.db.doc(`${FOUNDER_TRANSFERS_COLLECTION}/${transferId}`);
    const auditRef = this.db.doc(`audit_logs/aud_fxinit_${transferId}`);

    const retry = await runWithContentionRetry<
      OwnershipResult<{ transfer: FounderTransferRecord; duplicate: boolean }>
    >(
      () =>
        this.db.runTransaction(async (tx) => {
          // Read all static refs first
          const [
            ownershipSnap,
            actorAdminSnap,
            actorUserSnap,
            targetUserSnap,
            targetPrivateSnap,
            existingTransferSnap,
          ] = await Promise.all([
            tx.get(ownershipRef),
            tx.get(actorAdminRef),
            tx.get(actorUserRef),
            tx.get(targetUserRef),
            tx.get(targetPrivateRef),
            tx.get(transferRef),
          ]);

          const authz = resolveAuthoritativeAdminRoleFromSnapshots({
            actor: params.actor,
            ownershipSnap,
            actorAdminSnap,
            actorUserSnap,
          });
          if (!authz.ok) return authz;
          if (!authz.data.isFounder) {
            return {
              ok: false,
              httpStatus: 403,
              code: 'FOUNDER_ONLY_OPERATION',
              messageEn: 'Only the current authoritative Founder can initiate an ownership transfer.',
              messageAr: 'المؤسس الحالي المعتمد فقط يمكنه بدء نقل ملكية المنصة.',
            };
          }

          const ownershipData = ownershipSnap.data()!;
          const existingPendingId =
            typeof ownershipData.pendingTransferId === 'string' &&
            ownershipData.pendingTransferId.trim()
              ? ownershipData.pendingTransferId.trim()
              : null;

          // Read existing pending transfer before any writes if different from transferId
          const existingPendingRef =
            existingPendingId && existingPendingId !== transferId
              ? this.db.doc(`${FOUNDER_TRANSFERS_COLLECTION}/${existingPendingId}`)
              : null;
          const existingPendingSnap = existingPendingRef
            ? await tx.get(existingPendingRef)
            : null;

          // Idempotency replay check
          if (existingTransferSnap.exists && existingTransferSnap.data()) {
            const existingTr = fromFirestoreTransferDoc(
              existingTransferSnap.id,
              existingTransferSnap.data()!,
              nowIso
            );
            if (existingTr.fromUid === authz.data.actor.uid && existingTr.toUid === targetUid) {
              return {
                ok: true,
                httpStatus: 200,
                data: { transfer: existingTr, duplicate: true },
              };
            }
            return {
              ok: false,
              httpStatus: 409,
              code: 'IDEMPOTENCY_KEY_CONFLICT',
              messageEn: 'idempotencyKey was already used for a different Founder transfer request.',
              messageAr: 'تم استخدام مفتاح عدم التكرار لطلب نقل ملكية مختلف.',
            };
          }

          if (targetUid === authz.data.actor.uid) {
            return {
              ok: false,
              httpStatus: 400,
              code: 'SELF_TRANSFER_FORBIDDEN',
              messageEn: 'Cannot initiate a Founder ownership transfer to yourself.',
              messageAr: 'لا يمكن نقل ملكية المؤسس إلى نفس الحساب.',
            };
          }

          if (!targetUserSnap.exists || !targetUserSnap.data()) {
            return {
              ok: false,
              httpStatus: 404,
              code: 'TARGET_ACCOUNT_NOT_FOUND',
              messageEn: 'Target nominee account does not exist.',
              messageAr: 'حساب المرشح المستهدف غير موجود.',
            };
          }

          const targetUser = targetUserSnap.data()!;
          if (targetUser.accountStatus !== 'ACTIVE') {
            return {
              ok: false,
              httpStatus: 400,
              code: 'TARGET_ACCOUNT_SUSPENDED',
              messageEn: 'Target nominee account must be ACTIVE.',
              messageAr: 'يجب أن يكون حساب المرشح نشطاً.',
            };
          }

          const targetPrivate = targetPrivateSnap.exists ? targetPrivateSnap.data() ?? {} : {};
          const targetEmail = normalizeEmail(
            typeof targetPrivate.email === 'string' ? targetPrivate.email : ''
          );
          if (targetUser.emailVerified === false || !targetEmail) {
            return {
              ok: false,
              httpStatus: 400,
              code: 'TARGET_EMAIL_UNVERIFIED',
              messageEn: 'Target nominee account must have a verified email address.',
              messageAr: 'يجب أن يمتلك المرشح بريداً إلكترونياً موثقاً.',
            };
          }

          // Guard against competing concurrent PENDING transfers
          let expireOldPending = false;
          if (existingPendingSnap?.exists && existingPendingSnap.data()) {
            const oldData = existingPendingSnap.data()!;
            if (oldData.status === 'PENDING') {
              const oldExp = toDate(oldData.expiresAt);
              if (!oldExp || oldExp.getTime() > nowDate.getTime()) {
                return {
                  ok: false,
                  httpStatus: 409,
                  code: 'TRANSFER_ALREADY_PENDING',
                  messageEn:
                    'Another Founder ownership transfer is already pending. Cancel or wait for it to expire before initiating a new one.',
                  messageAr:
                    'يوجد طلب نقل ملكية قيد الانتظار بالفعل. يجب إلغاؤه قبل إنشاء طلب جديد.',
                };
              }
              expireOldPending = true;
            }
          }

          const fromEmail =
            normalizeEmail(authz.data.actor.email) ||
            normalizeEmail(
              typeof ownershipData.ownerEmail === 'string' ? ownershipData.ownerEmail : ''
            );

          const transferDoc: Record<string, unknown> = {
            id: transferId,
            fromUid: authz.data.actor.uid,
            fromEmail,
            toUid: targetUid,
            toEmail: targetEmail,
            status: 'PENDING',
            reason,
            idempotencyKey: idemKey,
            expiresAt: expiresDate,
            createdAt: nowDate,
            updatedAt: nowDate,
            completedAt: null,
            cancelledAt: null,
            cancelledBy: null,
            cancelReason: null,
          };

          // Phase 3: ALL WRITES
            if (expireOldPending && existingPendingRef) {
              tx.set(
                existingPendingRef,
                {
                  status: 'EXPIRED',
                  updatedAt: nowDate,
                },
                { merge: true }
              );
            }

            tx.set(transferRef, transferDoc);
            tx.set(
              ownershipRef,
              {
                pendingTransferId: transferId,
                updatedAt: nowDate,
              },
              { merge: true }
            );
          tx.set(auditRef, {
            id: `aud_fxinit_${transferId}`,
            actorId: authz.data.actor.uid,
            action: 'FOUNDER_TRANSFER_INITIATED',
            targetType: 'FOUNDER_TRANSFER',
            targetId: transferId,
            summary: `Founder ${authz.data.actor.uid} nominated ${targetUid} (${targetEmail}) for Founder ownership transfer`,
            createdAt: nowDate,
          });

          return {
            ok: true,
            httpStatus: 201,
            data: {
              transfer: fromFirestoreTransferDoc(transferId, transferDoc, nowIso),
              duplicate: false,
            },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 400 }
    );

    return retry.value;
  }

  /**
   * Step 2 of Two-Step Founder Ownership Transfer:
   * Nominated authenticated user explicitly accepts transfer.
   * Atomically swaps `/platform_ownership/founder`, revokes previous Founder in `/admins/{fromUid}`,
   * promotes new Founder in `/admins/{toUid}`, completes transfer, and writes immutable audit logs.
   */
  async acceptFounderTransfer(params: {
    actor: AdminActorIdentity | null;
    transferId: string;
    nowIso?: string;
  }): Promise<
    OwnershipResult<{
      ownership: FounderOwnershipRecord;
      transfer: FounderTransferRecord;
    }>
  > {
    if (!params.actor || !params.actor.uid || !params.actor.uid.trim()) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required to accept Founder ownership.',
        messageAr: 'يجب تسجيل الدخول لقبول نقل ملكية المؤسس.',
      };
    }

    if (!params.actor.emailVerified) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_NOT_VERIFIED',
        messageEn: 'Verified email authentication is required to accept Founder ownership.',
        messageAr: 'يجب توثيق البريد الإلكتروني لقبول ملكية المؤسس.',
      };
    }

    const transferId = (params.transferId ?? '').trim();
    if (!transferId) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'TRANSFER_ID_REQUIRED',
        messageEn: 'transferId is required.',
        messageAr: 'معرف طلب النقل مطلوب.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowDate = new Date(nowIso);
    const callerUid = params.actor.uid.trim();

    const ownershipRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);
    const transferRef = this.db.doc(`${FOUNDER_TRANSFERS_COLLECTION}/${transferId}`);
    const callerUserRef = this.db.doc(`users/${callerUid}`);
    const callerPrivateRef = this.db.doc(`users/${callerUid}/private/info`);
    const callerAdminRef = this.db.doc(`admins/${callerUid}`);

    const retry = await runWithContentionRetry<
      OwnershipResult<{
        ownership: FounderOwnershipRecord;
        transfer: FounderTransferRecord;
      }>
    >(
      () =>
        this.db.runTransaction(async (tx) => {
          // Read ownership, transfer, and caller docs before any writes
          const [ownershipSnap, transferSnap, callerUserSnap, callerPrivateSnap, callerAdminSnap] =
            await Promise.all([
              tx.get(ownershipRef),
              tx.get(transferRef),
              tx.get(callerUserRef),
              tx.get(callerPrivateRef),
              tx.get(callerAdminRef),
            ]);

          if (!transferSnap.exists || !transferSnap.data()) {
            return {
              ok: false,
              httpStatus: 404,
              code: 'TRANSFER_NOT_FOUND',
              messageEn: 'Founder ownership transfer request not found.',
              messageAr: 'طلب نقل ملكية المؤسس غير موجود.',
            };
          }

          const transfer = fromFirestoreTransferDoc(transferSnap.id, transferSnap.data()!, nowIso);

          // Strict nominee check BEFORE reading previous founder doc or mutating
          if (transfer.toUid !== callerUid) {
            return {
              ok: false,
              httpStatus: 403,
              code: 'FORBIDDEN_TRANSFER_ACCEPTANCE',
              messageEn: 'Only the nominated recipient can accept this Founder ownership transfer.',
              messageAr: 'المرشح المحدد فقط يمكنه قبول طلب نقل ملكية المؤسس.',
            };
          }

          if (!ownershipSnap.exists || !ownershipSnap.data()) {
            return {
              ok: false,
              httpStatus: 409,
              code: 'FOUNDER_NOT_INITIALIZED',
              messageEn: 'Founder ownership authority record is missing.',
              messageAr: 'سجل ملكية المؤسس غير مهيأ.',
            };
          }

          const prevAdminRef = this.db.doc(`admins/${transfer.fromUid}`);
          const prevAdminSnap = await tx.get(prevAdminRef);

          // Lifecycle status guards
          if (transfer.status === 'COMPLETED') {
            return {
              ok: false,
              httpStatus: 409,
              code: 'TRANSFER_ALREADY_COMPLETED',
              messageEn: 'This Founder ownership transfer has already been completed.',
              messageAr: 'تم إكمال طلب نقل الملكية هذا بالفعل.',
            };
          }
          if (transfer.status === 'CANCELLED') {
            return {
              ok: false,
              httpStatus: 409,
              code: 'TRANSFER_CANCELLED',
              messageEn: 'This Founder ownership transfer was cancelled.',
              messageAr: 'تم إلغاء طلب نقل الملكية هذا.',
            };
          }

          const ownership = fromFirestoreOwnershipDoc(ownershipSnap.data()!, nowIso);
          const expiresDate = toDate(transferSnap.data()!.expiresAt);
          if (transfer.status === 'EXPIRED' || (expiresDate && expiresDate.getTime() < nowDate.getTime())) {
            if (transfer.status === 'PENDING') {
              tx.set(transferRef, { status: 'EXPIRED', updatedAt: nowDate }, { merge: true });
              if (ownership.pendingTransferId === transferId) {
                tx.set(ownershipRef, { pendingTransferId: null, updatedAt: nowDate }, { merge: true });
              }
            }
            return {
              ok: false,
              httpStatus: 409,
              code: 'TRANSFER_EXPIRED',
              messageEn: 'This Founder ownership transfer request has expired.',
              messageAr: 'انتهت صلاحية طلب نقل ملكية المؤسس.',
            };
          }

          if (ownership.ownerUid !== transfer.fromUid || ownership.pendingTransferId !== transferId) {
            return {
              ok: false,
              httpStatus: 409,
              code: 'TRANSFER_STALE_OR_SUPERSEDED',
              messageEn:
                'This transfer request is no longer active or does not match the current Founder.',
              messageAr: 'طلب نقل الملكية لم يعد نشطاً أو تم استبداله.',
            };
          }

          if (!callerUserSnap.exists || !callerUserSnap.data()) {
            return {
              ok: false,
              httpStatus: 403,
              code: 'TARGET_ACCOUNT_NOT_FOUND',
              messageEn: 'Nominee user profile not found.',
              messageAr: 'لم يتم العثور على ملف المرشح.',
            };
          }
          if (callerUserSnap.data()!.accountStatus !== 'ACTIVE') {
            return {
              ok: false,
              httpStatus: 403,
              code: 'ACCOUNT_SUSPENDED',
              messageEn: 'Suspended accounts cannot accept Founder ownership.',
              messageAr: 'لا يمكن للحسابات الموقوفة قبول ملكية المؤسس.',
            };
          }

          const callerPrivate = callerPrivateSnap.exists ? callerPrivateSnap.data() ?? {} : {};
          const newFounderEmail =
            normalizeEmail(params.actor?.email) ||
            normalizeEmail(typeof callerPrivate.email === 'string' ? callerPrivate.email : '') ||
            transfer.toEmail;
          const prevRole =
            callerAdminSnap.exists && callerAdminSnap.data()
              ? parseAdminRole(callerAdminSnap.data()!.adminRole) ?? 'NONE'
              : 'NONE';

          const nextOwnershipDoc: Record<string, unknown> = {
            id: 'founder',
            ownerUid: callerUid,
            ownerEmail: newFounderEmail,
            status: 'ACTIVE',
            bootstrapCompleted: true,
            bootstrappedAt: ownershipSnap.data()!.bootstrappedAt ?? nowDate,
            bootstrappedBy: ownership.bootstrappedBy || transfer.fromUid,
            version: ownership.version + 1,
            transferCount: ownership.transferCount + 1,
            pendingTransferId: null,
            lastTransferredAt: nowDate,
            previousOwnerUid: transfer.fromUid,
            updatedAt: nowDate,
          };

          const prevAdminData = prevAdminSnap.exists ? prevAdminSnap.data() ?? {} : {};

          // ATOMIC HANDOVER WRITES:
          // 1. Update sole authoritative Founder record
          tx.set(ownershipRef, nextOwnershipDoc);

          // 2. Immediately revoke previous Founder privileges
          tx.set(prevAdminRef, {
            uid: transfer.fromUid,
            email:
              typeof prevAdminData.email === 'string' && prevAdminData.email.trim()
                ? prevAdminData.email.trim().toLowerCase()
                : transfer.fromEmail,
            adminRole: 'SUPER_ADMIN',
            status: 'REVOKED',
            grantedBy:
              typeof prevAdminData.grantedBy === 'string'
                ? prevAdminData.grantedBy
                : 'SYSTEM_BOOTSTRAP',
            grantedAt: prevAdminData.grantedAt ?? nowDate,
            revokedBy: callerUid,
            revokedAt: nowDate,
            revokeReason: `Founder ownership transferred via ${transferId}`,
            updatedAt: nowDate,
          });

          // 3. Promote sole new Founder to active SUPER_ADMIN
          tx.set(callerAdminRef, {
            uid: callerUid,
            email: newFounderEmail,
            adminRole: 'SUPER_ADMIN',
            status: 'ACTIVE',
            grantedBy: transfer.fromUid,
            grantedAt: nowDate,
            updatedAt: nowDate,
          });

          // 4. Mark transfer COMPLETED
          tx.set(
            transferRef,
            {
              status: 'COMPLETED',
              completedAt: nowDate,
              updatedAt: nowDate,
            },
            { merge: true }
          );

          // 5. Append-only role history records
          tx.set(this.db.doc(`admin_role_history/rolehist_fx_rev_${transferId}`), {
            id: `rolehist_fx_rev_${transferId}`,
            action: 'REVOKED',
            targetUserId: transfer.fromUid,
            targetEmail: transfer.fromEmail,
            previousRole: 'SUPER_ADMIN',
            newRole: 'NONE',
            actorId: callerUid,
            actorRole: 'SUPER_ADMIN',
            reason: `Founder ownership transferred to ${callerUid} (${transferId})`,
            createdAt: nowDate,
          });
          tx.set(this.db.doc(`admin_role_history/rolehist_fx_prom_${transferId}`), {
            id: `rolehist_fx_prom_${transferId}`,
            action: 'ASSIGNED',
            targetUserId: callerUid,
            targetEmail: newFounderEmail,
            previousRole: prevRole,
            newRole: 'SUPER_ADMIN',
            actorId: transfer.fromUid,
            actorRole: 'SUPER_ADMIN',
            reason: `Accepted Founder ownership transfer (${transferId})`,
            createdAt: nowDate,
          });

          // 6. Immutable audit log
          tx.set(this.db.doc(`audit_logs/aud_fxacc_${transferId}`), {
            id: `aud_fxacc_${transferId}`,
            actorId: callerUid,
            action: 'FOUNDER_TRANSFER_COMPLETED',
            targetType: 'PLATFORM_OWNERSHIP',
            targetId: 'founder',
            summary: `Founder ownership atomically transferred from ${transfer.fromUid} to ${callerUid} (transfer=${transferId}, version=${ownership.version + 1})`,
            createdAt: nowDate,
          });

          return {
            ok: true,
            httpStatus: 200,
            data: {
              ownership: fromFirestoreOwnershipDoc(nextOwnershipDoc, nowIso),
              transfer: {
                ...transfer,
                status: 'COMPLETED',
                completedAt: nowIso,
                updatedAt: nowIso,
              },
            },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 400 }
    );

    return retry.value;
  }

  /**
   * Cancels (by current Founder) or declines (by nominated recipient) a PENDING
   * Founder ownership transfer request atomically.
   */
  async cancelFounderTransfer(params: {
    actor: AdminActorIdentity | null;
    transferId: string;
    reason?: string;
    nowIso?: string;
  }): Promise<OwnershipResult<{ transfer: FounderTransferRecord }>> {
    if (!params.actor || !params.actor.uid || !params.actor.uid.trim()) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required.',
        messageAr: 'يجب تسجيل الدخول.',
      };
    }

    if (!params.actor.emailVerified) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_NOT_VERIFIED',
        messageEn: 'Verified email authentication is required.',
        messageAr: 'يجب توثيق البريد الإلكتروني.',
      };
    }

    const transferId = (params.transferId ?? '').trim();
    if (!transferId) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'TRANSFER_ID_REQUIRED',
        messageEn: 'transferId is required.',
        messageAr: 'معرف طلب النقل مطلوب.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowDate = new Date(nowIso);
    const callerUid = params.actor.uid.trim();
    const cancelReason =
      (params.reason ?? '').trim().slice(0, 300) || 'Transfer request cancelled';

    const ownershipRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);
    const transferRef = this.db.doc(`${FOUNDER_TRANSFERS_COLLECTION}/${transferId}`);
    const callerAdminRef = this.db.doc(`admins/${callerUid}`);
    const callerUserRef = this.db.doc(`users/${callerUid}`);

    const retry = await runWithContentionRetry<
      OwnershipResult<{ transfer: FounderTransferRecord }>
    >(
      () =>
        this.db.runTransaction(async (tx) => {
          const [ownershipSnap, transferSnap, callerAdminSnap, callerUserSnap] = await Promise.all([
            tx.get(ownershipRef),
            tx.get(transferRef),
            tx.get(callerAdminRef),
            tx.get(callerUserRef),
          ]);

          if (!transferSnap.exists || !transferSnap.data()) {
            return {
              ok: false,
              httpStatus: 404,
              code: 'TRANSFER_NOT_FOUND',
              messageEn: 'Founder ownership transfer request not found.',
              messageAr: 'طلب نقل ملكية المؤسس غير موجود.',
            };
          }

          const transfer = fromFirestoreTransferDoc(transferSnap.id, transferSnap.data()!, nowIso);
          const ownership =
            ownershipSnap.exists && ownershipSnap.data()
              ? fromFirestoreOwnershipDoc(ownershipSnap.data()!, nowIso)
              : null;

          // Only the current active Founder who initiated OR the nominee can cancel/decline
          const isActiveFounderCaller =
            Boolean(ownership && ownership.ownerUid === callerUid && transfer.fromUid === callerUid) &&
            !(callerAdminSnap.exists && callerAdminSnap.data()?.status && callerAdminSnap.data()!.status !== 'ACTIVE') &&
            !(callerUserSnap.exists && callerUserSnap.data()?.accountStatus && callerUserSnap.data()!.accountStatus !== 'ACTIVE');
          const isNomineeCaller =
            transfer.toUid === callerUid &&
            !(callerUserSnap.exists && callerUserSnap.data()?.accountStatus && callerUserSnap.data()!.accountStatus !== 'ACTIVE');

          if (!isActiveFounderCaller && !isNomineeCaller) {
            return {
              ok: false,
              httpStatus: 403,
              code: 'FORBIDDEN_TRANSFER_CANCEL',
              messageEn: 'Only the current Founder or the nominated recipient can cancel this transfer.',
              messageAr: 'المؤسس الحالي أو المرشح فقط يمكنه إلغاء طلب نقل الملكية.',
            };
          }

          if (transfer.status !== 'PENDING') {
            return {
              ok: false,
              httpStatus: 409,
              code: 'TRANSFER_NOT_PENDING',
              messageEn: `Cannot cancel transfer in status ${transfer.status}.`,
              messageAr: `لا يمكن إلغاء طلب نقل الملكية في الحالة ${transfer.status}.`,
            };
          }

          tx.set(
            transferRef,
            {
              status: 'CANCELLED',
              cancelledAt: nowDate,
              cancelledBy: callerUid,
              cancelReason,
              updatedAt: nowDate,
            },
            { merge: true }
          );
          if (ownership && ownership.pendingTransferId === transferId) {
            tx.set(
              ownershipRef,
              {
                pendingTransferId: null,
                updatedAt: nowDate,
              },
              { merge: true }
            );
          }
          tx.set(this.db.doc(`audit_logs/aud_fxcan_${transferId}`), {
            id: `aud_fxcan_${transferId}`,
            actorId: callerUid,
            action: 'FOUNDER_TRANSFER_CANCELLED',
            targetType: 'FOUNDER_TRANSFER',
            targetId: transferId,
            summary: `Founder transfer ${transferId} cancelled by ${callerUid}: ${cancelReason}`,
            createdAt: nowDate,
          });

          return {
            ok: true,
            httpStatus: 200,
            data: {
              transfer: {
                ...transfer,
                status: 'CANCELLED',
                cancelledAt: nowIso,
                cancelledBy: callerUid,
                cancelReason,
                updatedAt: nowIso,
              },
            },
          };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 400 }
    );

    return retry.value;
  }
}
