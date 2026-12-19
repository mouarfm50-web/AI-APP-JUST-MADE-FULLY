import { buildKycReviewAdminMessage } from './adminMessages.ts';
import type { EngineResult } from './engine.ts';
import type {
  AccountStatus,
  AdminMessageRecord,
  AdminRole,
  AdminRoleAssignment,
  AdminRoleHistoryEntry,
  AppNotification,
  AuditLogEntry,
  CorrectionFieldKey,
  KycReviewTask,
  KycStatus,
  MarketplaceState,
  ProfileReviewDecisionType,
  ProfileReviewNote,
  ProfileReviewRecord,
  ProfileTargetType,
} from './types.ts';

export const FOUNDER_SUPER_ADMIN_EMAIL = 'coolmou245@gmail.com';

export type AdminPermission =
  | 'profile:read'
  | 'profile:review'
  | 'profile:note'
  | 'profile:history'
  | 'accounts:manage'
  | 'fees:manage'
  | 'categories:manage'
  | 'settings:manage'
  | 'wallet:manage'
  | 'ledger:manage'
  | 'payments:manage'
  | 'maintenance:run'
  | 'promotions:manage'
  | 'audit:read'
  | 'roles:read'
  | 'roles:assign'
  | 'roles:revoke';

export const ADMIN_ROLE_PERMISSIONS: Readonly<Record<AdminRole, readonly AdminPermission[]>> = {
  PROFILE_REVIEW_ADMIN: [
    'profile:read',
    'profile:review',
    'profile:note',
    'profile:history',
  ],
  ADMIN: [
    'profile:read',
    'profile:review',
    'profile:note',
    'profile:history',
    'accounts:manage',
    'fees:manage',
    'categories:manage',
    'settings:manage',
    'wallet:manage',
    'ledger:manage',
    'payments:manage',
    'maintenance:run',
    'promotions:manage',
    'audit:read',
  ],
  SUPER_ADMIN: [
    'profile:read',
    'profile:review',
    'profile:note',
    'profile:history',
    'accounts:manage',
    'fees:manage',
    'categories:manage',
    'settings:manage',
    'wallet:manage',
    'ledger:manage',
    'payments:manage',
    'maintenance:run',
    'promotions:manage',
    'audit:read',
    'roles:read',
    'roles:assign',
    'roles:revoke',
  ],
} as const;

export interface AdminActorIdentity {
  uid: string;
  email?: string;
  displayName?: string;
  emailVerified: boolean;
  /** Firebase ID token `auth_time` (Unix epoch seconds) for recent re-authentication checks. */
  authTime?: number;
}

export interface AssignableAccountSummary {
  userId: string;
  email: string;
  emailVerified: boolean;
  fullNameAr: string;
  fullNameEn: string;
  baseUserRole: 'CUSTOMER' | 'PROVIDER';
  accountStatus: AccountStatus;
  currentAdminRole: AdminRole | 'NONE';
}

export interface ReviewableProfileSummary {
  profileId: string;
  profileOwnerId: string;
  profileType: ProfileTargetType;
  fullNameAr: string;
  fullNameEn: string;
  email: string;
  phone: string;
  accountStatus: AccountStatus;
  verificationStatus: KycStatus;
  rejectionReason: string | null;
  delayReason: string | null;
  reviewRound: number;
  reviewVersion: number;
  documents: Array<{
    key: string;
    labelAr: string;
    labelEn: string;
    url: string | null;
    required: boolean;
  }>;
  address: string | null;
  coordinates: { lat: number; lng: number } | null;
  providerType: string | null;
  activityType: string | null;
  openTask: KycReviewTask | null;
  createdAt: string;
}

let seq = 1;
function nextPrId(prefix: string): string {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}_${seq.toString(36)}`;
}

/**
 * Authoritatively resolves an actor's active AdminRole from persisted state.
 * Never trusts client-claimed roles; enforces verified email and active assignment status.
 */
export function resolveEffectiveAdminRole(
  state: MarketplaceState,
  actor: AdminActorIdentity | null | undefined
): { role: AdminRole; actorId: string; actorName: string; email: string } | null {
  if (!actor || !actor.uid || !actor.emailVerified) {
    return null;
  }

  const normalizedEmail = (actor.email ?? '').trim().toLowerCase();
  const founderEmail = state.admin.email.trim().toLowerCase();

  if (actor.uid === state.admin.id || (normalizedEmail && normalizedEmail === founderEmail)) {
    return {
      role: state.admin.adminRole ?? 'SUPER_ADMIN',
      actorId: state.admin.id,
      actorName: actor.displayName?.trim() || state.admin.fullNameEn,
      email: state.admin.email,
    };
  }

  const assignments = state.adminRoleAssignments ?? [];
  const active = assignments.find(
    (a) =>
      a.status === 'ACTIVE' &&
      (a.userId === actor.uid ||
        (normalizedEmail.length > 0 && a.email.trim().toLowerCase() === normalizedEmail))
  );

  if (!active) return null;

  return {
    role: active.adminRole,
    actorId: active.userId,
    actorName: actor.displayName?.trim() || active.fullNameEn,
    email: active.email,
  };
}

export function hasAdminPermission(role: AdminRole | null | undefined, permission: AdminPermission): boolean {
  if (!role) return false;
  return ADMIN_ROLE_PERMISSIONS[role].includes(permission);
}

export function authorizeAdminActor(
  state: MarketplaceState,
  actor: AdminActorIdentity | null | undefined,
  permission: AdminPermission
): EngineResult<{ role: AdminRole; actorId: string; actorName: string; email: string }> {
  if (!actor || !actor.uid) {
    return {
      ok: false,
      code: 'UNAUTHENTICATED',
      messageAr: 'يجب تسجيل الدخول للوصول إلى هذا الإجراء الإداري.',
      messageEn: 'Authentication is required for this administrative action.',
    };
  }

  if (!actor.emailVerified) {
    return {
      ok: false,
      code: 'EMAIL_NOT_VERIFIED',
      messageAr: 'يتطلب هذا الإجراء بريداً إلكترونياً موثقاً.',
      messageEn: 'A verified email address is required for administrative access.',
    };
  }

  const resolved = resolveEffectiveAdminRole(state, actor);
  if (!resolved) {
    return {
      ok: false,
      code: 'FORBIDDEN_ADMIN_ACCESS',
      messageAr: 'غير مصرح لك بالوصول إلى صلاحيات الإدارة.',
      messageEn: 'You do not hold an active administrative role.',
    };
  }

  if (!hasAdminPermission(resolved.role, permission)) {
    return {
      ok: false,
      code: 'INSUFFICIENT_ADMIN_PERMISSION',
      messageAr: `دورك الحالي (${resolved.role}) لا يملك صلاحية (${permission}).`,
      messageEn: `Role ${resolved.role} is not permitted to perform ${permission}.`,
    };
  }

  return { ok: true, state, data: resolved };
}

function appendAudit(
  state: MarketplaceState,
  entry: Omit<AuditLogEntry, 'id' | 'createdAt'>,
  nowIso: string
): AuditLogEntry[] {
  return [
    {
      ...entry,
      id: nextPrId('aud'),
      createdAt: nowIso,
    },
    ...state.auditLogs,
  ];
}

function appendNotifications(
  state: MarketplaceState,
  items: Array<Omit<AppNotification, 'id' | 'read' | 'createdAt'>>,
  nowIso: string
): AppNotification[] {
  const created: AppNotification[] = items.map((item) => ({
    ...item,
    id: nextPrId('notif'),
    read: false,
    createdAt: nowIso,
  }));
  return [...created, ...state.notifications];
}

/**
 * Founder / Super Admin: Search existing accounts by verified email or user ID.
 */
export function searchAssignableAccounts(
  state: MarketplaceState,
  params: { actor: AdminActorIdentity; query: string }
): EngineResult<AssignableAccountSummary[]> {
  const authz = authorizeAdminActor(state, params.actor, 'roles:read');
  if (!authz.ok) return authz;

  const q = params.query.trim().toLowerCase();
  const activeByUserId = new Map<string, AdminRole>();
  for (const a of state.adminRoleAssignments ?? []) {
    if (a.status === 'ACTIVE') {
      activeByUserId.set(a.userId, a.adminRole);
    }
  }

  const all: AssignableAccountSummary[] = [
    ...state.customers.map((c) => ({
      userId: c.id,
      email: c.email,
      emailVerified: c.emailVerified !== false,
      fullNameAr: c.fullNameAr,
      fullNameEn: c.fullNameEn,
      baseUserRole: 'CUSTOMER' as const,
      accountStatus: c.accountStatus,
      currentAdminRole: activeByUserId.get(c.id) ?? ('NONE' as const),
    })),
    ...state.providers.map((p) => ({
      userId: p.id,
      email: p.email,
      emailVerified: p.emailVerified !== false,
      fullNameAr: p.fullNameAr,
      fullNameEn: p.fullNameEn,
      baseUserRole: 'PROVIDER' as const,
      accountStatus: p.accountStatus,
      currentAdminRole: activeByUserId.get(p.id) ?? ('NONE' as const),
    })),
  ];

  const matched = q
    ? all.filter(
        (u) =>
          u.userId.toLowerCase().includes(q) ||
          u.email.toLowerCase().includes(q) ||
          u.fullNameEn.toLowerCase().includes(q) ||
          u.fullNameAr.toLowerCase().includes(q)
      )
    : all;

  return { ok: true, state, data: matched };
}

/**
 * Founder / Super Admin: Assign PROFILE_REVIEW_ADMIN to an existing verified user account.
 * Strictly prevents self-assignment, role escalation by non-Super-Admins, and unverified targets.
 */
export function assignProfileReviewAdminRole(
  state: MarketplaceState,
  params: {
    actor: AdminActorIdentity;
    targetIdentifier: string; // verified email or userId
    targetRole?: AdminRole;
    reason?: string;
    nowIso?: string;
  }
): EngineResult<{ assignment: AdminRoleAssignment; historyEntry: AdminRoleHistoryEntry }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const authz = authorizeAdminActor(state, params.actor, 'roles:assign');
  if (!authz.ok) return authz;

  if (authz.data.role !== 'SUPER_ADMIN') {
    return {
      ok: false,
      code: 'SUPER_ADMIN_REQUIRED',
      messageAr: 'تعيين الأدوار الإدارية مقصور على المؤسس / المشرف الأعلى فقط.',
      messageEn: 'Assigning administrative roles is restricted to Super Admin only.',
    };
  }

  const desiredRole: AdminRole = params.targetRole ?? 'PROFILE_REVIEW_ADMIN';
  if (desiredRole !== 'PROFILE_REVIEW_ADMIN') {
    return {
      ok: false,
      code: 'ROLE_ESCALATION_BLOCKED',
      messageAr: 'هذا المسار مخصص فقط لتعيين دور مشرف مراجعة الملفات (PROFILE_REVIEW_ADMIN).',
      messageEn: 'This workflow only permits assigning the restricted PROFILE_REVIEW_ADMIN role.',
    };
  }

  const needle = params.targetIdentifier.trim().toLowerCase();
  if (!needle) {
    return {
      ok: false,
      code: 'TARGET_REQUIRED',
      messageAr: 'يرجى إدخال البريد الإلكتروني الموثق أو معرف الحساب.',
      messageEn: 'Provide a verified email address or user ID.',
    };
  }

  if (
    needle === state.admin.id.toLowerCase() ||
    needle === state.admin.email.trim().toLowerCase() ||
    needle === authz.data.actorId.toLowerCase()
  ) {
    return {
      ok: false,
      code: 'SELF_OR_FOUNDER_ASSIGNMENT_FORBIDDEN',
      messageAr: 'لا يمكن تعيين أو تعديل صلاحيات حساب المؤسس أو التعيين الذاتي.',
      messageEn: 'Cannot self-assign or modify the Founder Super Admin role.',
    };
  }

  const customer = state.customers.find(
    (c) => c.id.toLowerCase() === needle || c.email.trim().toLowerCase() === needle
  );
  const provider = !customer
    ? state.providers.find(
        (p) => p.id.toLowerCase() === needle || p.email.trim().toLowerCase() === needle
      )
    : undefined;
  const target = customer ?? provider;

  if (!target) {
    return {
      ok: false,
      code: 'TARGET_ACCOUNT_NOT_FOUND',
      messageAr: 'لم يتم العثور على حساب مطابق لهذا البريد الإلكتروني أو المعرف.',
      messageEn: 'No existing account matches that email or user ID.',
    };
  }

  if (target.emailVerified === false) {
    return {
      ok: false,
      code: 'TARGET_EMAIL_UNVERIFIED',
      messageAr: 'يجب أن يكون البريد الإلكتروني للحساب المستهدف موثقاً قبل تعيين الصلاحية.',
      messageEn: 'Target account must have a verified email address before role assignment.',
    };
  }

  if (
    target.accountStatus === 'PENDING_DELETION' ||
    target.accountStatus === 'DELETION_PROCESSING' ||
    target.accountStatus === 'DELETION_BLOCKED' ||
    target.accountStatus === 'DELETED'
  ) {
    return {
      ok: false,
      code: 'ACCOUNT_DELETION_LOCKED',
      messageAr: 'لا يمكن تعيين صلاحية إدارية لحساب في حالة الحذف.',
      messageEn: 'Cannot assign an administrative role to an account in the deletion lifecycle.',
    };
  }

  if (target.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      code: 'TARGET_ACCOUNT_SUSPENDED',
      messageAr: 'لا يمكن تعيين صلاحية إدارية لحساب موقوف.',
      messageEn: 'Cannot assign an administrative role to a suspended account.',
    };
  }

  const existingAssignments = state.adminRoleAssignments ?? [];
  const existing = existingAssignments.find((a) => a.userId === target.id);
  if (existing && existing.status === 'ACTIVE' && existing.adminRole === 'PROFILE_REVIEW_ADMIN') {
    return {
      ok: false,
      code: 'ROLE_ALREADY_ASSIGNED',
      messageAr: 'هذا الحساب يملك بالفعل صلاحية مشرف مراجعة الملفات.',
      messageEn: 'This account already holds the PROFILE_REVIEW_ADMIN role.',
    };
  }

  const previousRole: AdminRole | 'NONE' =
    existing && existing.status === 'ACTIVE' ? existing.adminRole : 'NONE';
  const reason = (params.reason ?? '').trim() || 'Assigned dedicated Profile Review Admin permissions';

  const assignment: AdminRoleAssignment = {
    userId: target.id,
    email: target.email,
    fullNameAr: target.fullNameAr,
    fullNameEn: target.fullNameEn,
    baseUserRole: target.role,
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    assignedById: authz.data.actorId,
    assignedByName: authz.data.actorName,
    assignedAt: nowIso,
    revokedById: null,
    revokedByName: null,
    revokedAt: null,
    revokeReason: null,
    updatedAt: nowIso,
  };

  const historyEntry: AdminRoleHistoryEntry = {
    id: nextPrId('rolehist'),
    action: 'ASSIGNED',
    targetUserId: target.id,
    targetEmail: target.email,
    targetName: target.fullNameEn,
    previousRole,
    newRole: 'PROFILE_REVIEW_ADMIN',
    actorId: authz.data.actorId,
    actorName: authz.data.actorName,
    actorRole: authz.data.role,
    reason,
    createdAt: nowIso,
  };

  const nextAssignments = existing
    ? existingAssignments.map((a) => (a.userId === target.id ? assignment : a))
    : [assignment, ...existingAssignments];

  const nextState: MarketplaceState = {
    ...state,
    adminRoleAssignments: nextAssignments,
    adminRoleHistory: [historyEntry, ...(state.adminRoleHistory ?? [])],
    auditLogs: appendAudit(
      state,
      {
        actorId: authz.data.actorId,
        actorName: authz.data.actorName,
        action: 'ADMIN_ROLE_ASSIGNED',
        targetType: 'ADMIN_ROLE',
        targetId: target.id,
        summaryAr: `تعيين دور مشرف مراجعة الملفات (PROFILE_REVIEW_ADMIN) للحساب ${target.fullNameAr} (${target.email})`,
        summaryEn: `Assigned PROFILE_REVIEW_ADMIN role to ${target.fullNameEn} (${target.email})`,
      },
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: { assignment, historyEntry } };
}

/**
 * Founder / Super Admin: Revoke PROFILE_REVIEW_ADMIN role with immediate effect.
 */
export function revokeProfileReviewAdminRole(
  state: MarketplaceState,
  params: {
    actor: AdminActorIdentity;
    targetUserId: string;
    reason: string;
    nowIso?: string;
  }
): EngineResult<{ assignment: AdminRoleAssignment; historyEntry: AdminRoleHistoryEntry }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const authz = authorizeAdminActor(state, params.actor, 'roles:revoke');
  if (!authz.ok) return authz;

  if (authz.data.role !== 'SUPER_ADMIN') {
    return {
      ok: false,
      code: 'SUPER_ADMIN_REQUIRED',
      messageAr: 'سحب الأدوار الإدارية مقصور على المؤسس / المشرف الأعلى فقط.',
      messageEn: 'Revoking administrative roles is restricted to Super Admin only.',
    };
  }

  const reason = params.reason.trim();
  if (reason.length < 3) {
    return {
      ok: false,
      code: 'REASON_REQUIRED',
      messageAr: 'يرجى كتابة سبب سحب الصلاحية (3 أحرف على الأقل).',
      messageEn: 'A revocation reason (3+ chars) is required.',
    };
  }

  const existingAssignments = state.adminRoleAssignments ?? [];
  const existing = existingAssignments.find(
    (a) => a.userId === params.targetUserId && a.status === 'ACTIVE'
  );
  if (!existing) {
    return {
      ok: false,
      code: 'ROLE_ASSIGNMENT_NOT_FOUND',
      messageAr: 'لا يوجد دور نشط لهذا الحساب لسحبه.',
      messageEn: 'No active administrative role assignment found for this account.',
    };
  }

  const updatedAssignment: AdminRoleAssignment = {
    ...existing,
    status: 'REVOKED',
    revokedById: authz.data.actorId,
    revokedByName: authz.data.actorName,
    revokedAt: nowIso,
    revokeReason: reason,
    updatedAt: nowIso,
  };

  const historyEntry: AdminRoleHistoryEntry = {
    id: nextPrId('rolehist'),
    action: 'REVOKED',
    targetUserId: existing.userId,
    targetEmail: existing.email,
    targetName: existing.fullNameEn,
    previousRole: existing.adminRole,
    newRole: 'NONE',
    actorId: authz.data.actorId,
    actorName: authz.data.actorName,
    actorRole: authz.data.role,
    reason,
    createdAt: nowIso,
  };

  const nextState: MarketplaceState = {
    ...state,
    adminRoleAssignments: existingAssignments.map((a) =>
      a.userId === existing.userId ? updatedAssignment : a
    ),
    adminRoleHistory: [historyEntry, ...(state.adminRoleHistory ?? [])],
    auditLogs: appendAudit(
      state,
      {
        actorId: authz.data.actorId,
        actorName: authz.data.actorName,
        action: 'ADMIN_ROLE_REVOKED',
        targetType: 'ADMIN_ROLE',
        targetId: existing.userId,
        summaryAr: `سحب دور ${existing.adminRole} من الحساب ${existing.fullNameAr}: ${reason}`,
        summaryEn: `Revoked ${existing.adminRole} from ${existing.fullNameEn}: ${reason}`,
      },
      nowIso
    ),
  };

  return {
    ok: true,
    state: nextState,
    data: { assignment: updatedAssignment, historyEntry },
  };
}

/**
 * Lists Customer and Provider profiles for authorized Profile Review Admins and full Admins.
 */
export function listProfilesForReview(
  state: MarketplaceState,
  params: {
    actor: AdminActorIdentity;
    profileType?: 'ALL' | ProfileTargetType;
    status?: 'ALL' | KycStatus;
    search?: string;
  }
): EngineResult<ReviewableProfileSummary[]> {
  const authz = authorizeAdminActor(state, params.actor, 'profile:read');
  if (!authz.ok) return authz;

  const openTaskByProvider = new Map<string, KycReviewTask>();
  for (const t of state.kycTasks) {
    if (t.status === 'OPEN' && !openTaskByProvider.has(t.providerId)) {
      openTaskByProvider.set(t.providerId, t);
    }
  }

  const providerItems: ReviewableProfileSummary[] = state.providers.map((p) => {
    const requiresStorefront =
      p.providerType === 'SHOP_STORE' ||
      p.providerType === 'TRADER_MERCHANT' ||
      p.providerType === 'HYBRID';
    return {
      profileId: p.id,
      profileOwnerId: p.id,
      profileType: 'PROVIDER',
      fullNameAr: p.fullNameAr,
      fullNameEn: p.fullNameEn,
      email: p.email,
      phone: p.phone,
      accountStatus: p.accountStatus,
      verificationStatus: p.kycStatus,
      rejectionReason: p.kycRejectionReason,
      delayReason: p.kycDelayReason,
      reviewRound: p.reviewRound,
      reviewVersion: p.reviewVersion ?? 1,
      documents: [
        {
          key: 'national_id_front_url',
          labelAr: 'وجه البطاقة المصرية',
          labelEn: 'National ID Front',
          url: p.nationalIdFrontUrl,
          required: true,
        },
        {
          key: 'national_id_back_url',
          labelAr: 'ظهر البطاقة المصرية',
          labelEn: 'National ID Back',
          url: p.nationalIdBackUrl,
          required: true,
        },
        ...(requiresStorefront || p.storefrontPhotoUrl
          ? [
              {
                key: 'storefront_photo_url',
                labelAr: 'صورة واجهة النشاط',
                labelEn: 'Storefront Photo',
                url: p.storefrontPhotoUrl,
                required: requiresStorefront,
              },
            ]
          : []),
      ],
      address: p.baseLocationAddress,
      coordinates: p.baseLocation,
      providerType: p.providerType,
      activityType: p.activityType,
      openTask: openTaskByProvider.get(p.id) ?? null,
      createdAt: p.createdAt,
    };
  });

  const customerItems: ReviewableProfileSummary[] = state.customers.map((c) => {
    const region = state.regions.find((r) => r.id === c.regionId);
    return {
      profileId: c.id,
      profileOwnerId: c.id,
      profileType: 'CUSTOMER',
      fullNameAr: c.fullNameAr,
      fullNameEn: c.fullNameEn,
      email: c.email,
      phone: c.phone,
      accountStatus: c.accountStatus,
      verificationStatus: c.profileReviewStatus ?? 'APPROVED',
      rejectionReason: c.profileReviewReason ?? null,
      delayReason: null,
      reviewRound: c.profileReviewRound ?? 1,
      reviewVersion: c.reviewVersion ?? 1,
      documents: [
        {
          key: 'profile_photo_url',
          labelAr: 'صورة الملف الشخصي',
          labelEn: 'Profile Photo',
          url: c.profilePhotoUrl ?? null,
          required: false,
        },
        {
          key: 'verification_doc_url',
          labelAr: 'مستند التحقق المرفق',
          labelEn: 'Verification Document',
          url: c.verificationDocUrl ?? null,
          required: false,
        },
      ],
      address: region ? `${region.nameEn} (${region.governorateEn})` : c.regionId,
      coordinates: region ? region.center : null,
      providerType: null,
      activityType: null,
      openTask: openTaskByProvider.get(c.id) ?? null,
      createdAt: c.createdAt,
    };
  });

  const q = (params.search ?? '').trim().toLowerCase();
  const typeFilter = params.profileType ?? 'ALL';
  const statusFilter = params.status ?? 'ALL';

  const combined = [...providerItems, ...customerItems]
    .filter((item) => (typeFilter === 'ALL' ? true : item.profileType === typeFilter))
    .filter((item) => (statusFilter === 'ALL' ? true : item.verificationStatus === statusFilter))
    .filter((item) => {
      if (!q) return true;
      return (
        item.profileId.toLowerCase().includes(q) ||
        item.fullNameAr.toLowerCase().includes(q) ||
        item.fullNameEn.toLowerCase().includes(q) ||
        item.email.toLowerCase().includes(q) ||
        item.phone.toLowerCase().includes(q)
      );
    });

  // Sort PENDING_REVIEW first for queue clarity
  combined.sort((a, b) => {
    const aPend = a.verificationStatus === 'PENDING_REVIEW' ? 0 : 1;
    const bPend = b.verificationStatus === 'PENDING_REVIEW' ? 0 : 1;
    if (aPend !== bPend) return aPend - bPend;
    return Date.parse(b.createdAt) - Date.parse(a.createdAt);
  });

  return { ok: true, state, data: combined };
}

/**
 * Authorized Profile Review Decision (Customer or Provider) with:
 * - Server-authoritative RBAC (`PROFILE_REVIEW_ADMIN`, `ADMIN`, `SUPER_ADMIN`)
 * - Optimistic concurrency control (`expectedVersion`) preventing conflicting decisions
 * - Mandatory reason enforcement on REJECTED & CHANGES_REQUESTED
 * - Append-only ProfileReviewRecord + AuditLogEntry + owner notification
 */
export function decideProfileReview(
  state: MarketplaceState,
  params: {
    actor: AdminActorIdentity;
    profileId: string;
    profileType: ProfileTargetType;
    decisionType: ProfileReviewDecisionType;
    reason?: string;
    internalNote?: string;
    requestedFields?: Partial<Record<CorrectionFieldKey, string>>;
    expectedVersion?: number;
    nowIso?: string;
  }
): EngineResult<{ reviewRecord: ProfileReviewRecord; newStatus: KycStatus; newVersion: number }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const authz = authorizeAdminActor(state, params.actor, 'profile:review');
  if (!authz.ok) return authz;

  // AUD-R1-03: Segregation of Duties — reviewers cannot decide on their own profile
  if (params.profileId === authz.data.actorId) {
    return {
      ok: false,
      code: 'SELF_REVIEW_FORBIDDEN',
      messageAr: 'لا يمكنك مراجعة ملفك الشخصي أو اتخاذ قرار بشأنه.',
      messageEn: 'You cannot review or submit a decision on your own profile.',
    };
  }

  const reason = (params.reason ?? '').trim();
  const internalNote = (params.internalNote ?? '').trim() || null;

  if (
    (params.decisionType === 'REJECTED' || params.decisionType === 'CHANGES_REQUESTED') &&
    reason.length < 3
  ) {
    return {
      ok: false,
      code: 'REASON_REQUIRED',
      messageAr:
        params.decisionType === 'REJECTED'
          ? 'يجب إدخال سبب واضح للرفض (3 أحرف على الأقل).'
          : 'يجب إدخال شرح واضح للتعديلات المطلوبة (3 أحرف على الأقل).',
      messageEn:
        params.decisionType === 'REJECTED'
          ? 'A clear rejection reason (3+ chars) is mandatory.'
          : 'A clear change-request explanation (3+ chars) is mandatory.',
    };
  }

  if (params.profileType === 'PROVIDER') {
    const provider = state.providers.find((p) => p.id === params.profileId);
    if (!provider) {
      return {
        ok: false,
        code: 'PROFILE_NOT_FOUND',
        messageAr: 'ملف مقدم الخدمة غير موجود.',
        messageEn: 'Provider profile not found.',
      };
    }

    const currentVersion = provider.reviewVersion ?? 1;
    if (
      typeof params.expectedVersion === 'number' &&
      params.expectedVersion !== currentVersion
    ) {
      return {
        ok: false,
        code: 'CONCURRENT_REVIEW_CONFLICT',
        messageAr:
          'تم تعديل حالة هذا الملف بواسطة مراجع آخر في نفس الوقت. يرجى تحديث الصفحة ومراجعة الحالة الحالية.',
        messageEn: `Concurrent review conflict: expected version ${params.expectedVersion}, found version ${currentVersion}.`,
      };
    }

    // Preserve Blueprint §D.5 document requirement on approval
    if (params.decisionType === 'APPROVED') {
      const requiresStorefront =
        provider.providerType === 'SHOP_STORE' ||
        provider.providerType === 'TRADER_MERCHANT' ||
        provider.providerType === 'HYBRID';
      if (!provider.nationalIdFrontUrl?.trim() || !provider.nationalIdBackUrl?.trim()) {
        return {
          ok: false,
          code: 'MISSING_REQUIRED_KYC_DOCUMENTS',
          messageAr: 'لا يمكن اعتماد الملف قبل استيفاء صورتي وجه وظهر البطاقة المصرية.',
          messageEn: 'Cannot approve provider profile without National ID front and back.',
        };
      }
      if (requiresStorefront && !provider.storefrontPhotoUrl?.trim()) {
        return {
          ok: false,
          code: 'STOREFRONT_PHOTO_REQUIRED',
          messageAr: 'يتطلب هذا النوع من النشاط صورة واجهة المحل قبل الاعتماد.',
          messageEn: 'Storefront photo is required before approving this provider type.',
        };
      }
    }

    const previousStatus = provider.kycStatus;
    const newStatus: KycStatus =
      params.decisionType === 'APPROVED'
        ? 'APPROVED'
        : params.decisionType === 'REJECTED'
        ? 'REJECTED'
        : 'PENDING_REVIEW'; // Blueprint §D.1: Correction Request keeps PENDING_REVIEW with open review task
    const newVersion = currentVersion + 1;

    const sanitizedFields: Partial<Record<CorrectionFieldKey, string>> = {};
    if (params.decisionType === 'CHANGES_REQUESTED') {
      const entries = Object.entries(params.requestedFields ?? {}).filter(
        ([, v]) => typeof v === 'string' && v.trim().length > 0
      );
      if (entries.length > 0) {
        for (const [k, v] of entries) {
          sanitizedFields[k as CorrectionFieldKey] = (v as string).trim();
        }
      } else {
        sanitizedFields.base_location_address = reason;
      }
    }

    let nextKycTasks = state.kycTasks.map((t) =>
      t.providerId === provider.id && t.status === 'OPEN'
        ? { ...t, status: 'RESOLVED' as const, resolvedAt: nowIso }
        : t
    );

    let createdTaskId: string | null = null;
    if (params.decisionType === 'CHANGES_REQUESTED') {
      const task: KycReviewTask = {
        id: nextPrId('kyctask'),
        providerId: provider.id,
        reviewRound: provider.reviewRound,
        status: 'OPEN',
        requestedFields: sanitizedFields,
        adminNote: reason,
        createdAt: nowIso,
        resolvedAt: null,
      };
      createdTaskId = task.id;
      nextKycTasks = [task, ...nextKycTasks];
    }

    const reviewRecord: ProfileReviewRecord = {
      id: nextPrId('prev'),
      profileId: provider.id,
      profileOwnerId: provider.id,
      profileType: 'PROVIDER',
      reviewerId: authz.data.actorId,
      reviewerName: authz.data.actorName,
      reviewerRole: authz.data.role,
      previousStatus,
      newStatus,
      decisionType: params.decisionType,
      reason: reason || null,
      internalNote,
      reviewRound: provider.reviewRound,
      previousVersion: currentVersion,
      newVersion,
      ...(params.decisionType === 'CHANGES_REQUESTED' ? { requestedFields: sanitizedFields } : {}),
      createdAt: nowIso,
    };

    const nextState: MarketplaceState = {
      ...state,
      kycTasks: nextKycTasks,
      providers: state.providers.map((p) =>
        p.id === provider.id
          ? {
              ...p,
              kycStatus: newStatus,
              kycRejectionReason: params.decisionType === 'REJECTED' ? reason : null,
              kycDelayReason: null,
              isAvailable: newStatus === 'APPROVED' ? p.isAvailable : false,
              reviewVersion: newVersion,
            }
          : p
      ),
      profileReviews: [reviewRecord, ...(state.profileReviews ?? [])],
      adminMessages: (() => {
        const msgId = `admmsg_prev_${reviewRecord.id}`;
        const existing = state.adminMessages ?? [];
        if (existing.some((m) => m.id === msgId)) return existing;
        const msg: AdminMessageRecord = buildKycReviewAdminMessage({
          id: msgId,
          recipientUid: provider.id,
          decisionType: params.decisionType,
          profileType: 'PROVIDER',
          reason: reason || null,
          relatedEntityId: reviewRecord.id,
          createdAt: nowIso,
        });
        return [msg, ...existing];
      })(),
      notifications: appendNotifications(
        state,
        [
          {
            userId: provider.id,
            type:
              params.decisionType === 'APPROVED'
                ? 'KYC_APPROVED'
                : params.decisionType === 'REJECTED'
                ? 'KYC_REJECTED'
                : 'CORRECTION_REQUIRED',
            titleAr:
              params.decisionType === 'APPROVED'
                ? 'تم اعتماد ملفك الشخصي ومستندات التحقق'
                : params.decisionType === 'REJECTED'
                ? 'لم تتم الموافقة على ملفك الشخصي'
                : 'تحتاج بعض البيانات إلى تحديث',
            titleEn:
              params.decisionType === 'APPROVED'
                ? 'Profile & Verification Approved'
                : params.decisionType === 'REJECTED'
                ? 'Profile Review Rejected'
                : 'Profile Changes Requested',
            bodyAr:
              params.decisionType === 'APPROVED'
                ? 'حسابك معتمد الآن ويمكنك تفعيل حالة التوفر واستقبال الطلبات.'
                : `السبب: ${reason}`,
            bodyEn:
              params.decisionType === 'APPROVED'
                ? 'Your profile is approved. You can now enable availability and accept requests.'
                : `Reason: ${reason}`,
            referenceId: createdTaskId ?? provider.id,
          },
        ],
        nowIso
      ),
      auditLogs: appendAudit(
        state,
        {
          actorId: authz.data.actorId,
          actorName: authz.data.actorName,
          action: `PROFILE_REVIEW_${params.decisionType}`,
          targetType: 'PROVIDER',
          targetId: provider.id,
          summaryAr: `قرار مراجعة ملف مقدم الخدمة ${provider.fullNameAr}: ${params.decisionType} (${previousStatus} → ${newStatus})`,
          summaryEn: `Provider profile review for ${provider.fullNameEn}: ${params.decisionType} (${previousStatus} -> ${newStatus})`,
        },
        nowIso
      ),
    };

    return { ok: true, state: nextState, data: { reviewRecord, newStatus, newVersion } };
  }

  // CUSTOMER profile review path
  const customer = state.customers.find((c) => c.id === params.profileId);
  if (!customer) {
    return {
      ok: false,
      code: 'PROFILE_NOT_FOUND',
      messageAr: 'ملف العميل غير موجود.',
      messageEn: 'Customer profile not found.',
    };
  }

  const currentVersion = customer.reviewVersion ?? 1;
  if (
    typeof params.expectedVersion === 'number' &&
    params.expectedVersion !== currentVersion
  ) {
    return {
      ok: false,
      code: 'CONCURRENT_REVIEW_CONFLICT',
      messageAr:
        'تم تعديل حالة هذا الملف بواسطة مراجع آخر في نفس الوقت. يرجى تحديث الصفحة ومراجعة الحالة الحالية.',
      messageEn: `Concurrent review conflict: expected version ${params.expectedVersion}, found version ${currentVersion}.`,
    };
  }

  const previousStatus: KycStatus = customer.profileReviewStatus ?? 'PENDING_REVIEW';
  const newStatus: KycStatus =
    params.decisionType === 'APPROVED'
      ? 'APPROVED'
      : params.decisionType === 'REJECTED'
      ? 'REJECTED'
      : 'PENDING_REVIEW';
  const newVersion = currentVersion + 1;
  const reviewRound = customer.profileReviewRound ?? 1;

  const sanitizedFields: Partial<Record<CorrectionFieldKey, string>> = {};
  if (params.decisionType === 'CHANGES_REQUESTED') {
    const entries = Object.entries(params.requestedFields ?? {}).filter(
      ([, v]) => typeof v === 'string' && v.trim().length > 0
    );
    if (entries.length > 0) {
      for (const [k, v] of entries) {
        sanitizedFields[k as CorrectionFieldKey] = (v as string).trim();
      }
    } else {
      sanitizedFields.verification_doc_url = reason;
    }
  }

  let nextKycTasks = state.kycTasks.map((t) =>
    t.providerId === customer.id && t.status === 'OPEN'
      ? { ...t, status: 'RESOLVED' as const, resolvedAt: nowIso }
      : t
  );

  let createdTaskId: string | null = null;
  if (params.decisionType === 'CHANGES_REQUESTED') {
    const task: KycReviewTask = {
      id: nextPrId('kyctask'),
      providerId: customer.id,
      reviewRound,
      status: 'OPEN',
      requestedFields: sanitizedFields,
      adminNote: reason,
      createdAt: nowIso,
      resolvedAt: null,
    };
    createdTaskId = task.id;
    nextKycTasks = [task, ...nextKycTasks];
  }

  const reviewRecord: ProfileReviewRecord = {
    id: nextPrId('prev'),
    profileId: customer.id,
    profileOwnerId: customer.id,
    profileType: 'CUSTOMER',
    reviewerId: authz.data.actorId,
    reviewerName: authz.data.actorName,
    reviewerRole: authz.data.role,
    previousStatus,
    newStatus,
    decisionType: params.decisionType,
    reason: reason || null,
    internalNote,
    reviewRound,
    previousVersion: currentVersion,
    newVersion,
    ...(params.decisionType === 'CHANGES_REQUESTED' ? { requestedFields: sanitizedFields } : {}),
    createdAt: nowIso,
  };

  const nextState: MarketplaceState = {
    ...state,
    kycTasks: nextKycTasks,
    customers: state.customers.map((c) =>
      c.id === customer.id
        ? {
            ...c,
            profileReviewStatus: newStatus,
            profileReviewReason:
              params.decisionType === 'REJECTED' || params.decisionType === 'CHANGES_REQUESTED'
                ? reason
                : null,
            reviewVersion: newVersion,
          }
        : c
    ),
    profileReviews: [reviewRecord, ...(state.profileReviews ?? [])],
    adminMessages: (() => {
      const msgId = `admmsg_prev_${reviewRecord.id}`;
      const existing = state.adminMessages ?? [];
      if (existing.some((m) => m.id === msgId)) return existing;
      const msg: AdminMessageRecord = buildKycReviewAdminMessage({
        id: msgId,
        recipientUid: customer.id,
        decisionType: params.decisionType,
        profileType: 'CUSTOMER',
        reason: reason || null,
        relatedEntityId: reviewRecord.id,
        createdAt: nowIso,
      });
      return [msg, ...existing];
    })(),
    notifications: appendNotifications(
      state,
      [
        {
          userId: customer.id,
          type:
            params.decisionType === 'APPROVED'
              ? 'KYC_APPROVED'
              : params.decisionType === 'REJECTED'
              ? 'KYC_REJECTED'
              : 'CORRECTION_REQUIRED',
          titleAr:
            params.decisionType === 'APPROVED'
              ? 'تم اعتماد ملفك الشخصي بنجاح'
              : params.decisionType === 'REJECTED'
              ? 'لم تتم الموافقة على مراجعة ملفك الشخصي'
              : 'مطلوب تعديل بيانات ملفك الشخصي',
          titleEn:
            params.decisionType === 'APPROVED'
              ? 'Customer Profile Approved'
              : params.decisionType === 'REJECTED'
              ? 'Customer Profile Rejected'
              : 'Customer Profile Changes Requested',
          bodyAr:
            params.decisionType === 'APPROVED'
              ? 'تم التحقق من بيانات ملفك الشخصي واعتماده.'
              : `السبب: ${reason}`,
          bodyEn:
            params.decisionType === 'APPROVED'
              ? 'Your customer profile has been reviewed and approved.'
              : `Reason: ${reason}`,
          referenceId: createdTaskId ?? customer.id,
        },
      ],
      nowIso
    ),
    auditLogs: appendAudit(
      state,
      {
        actorId: authz.data.actorId,
        actorName: authz.data.actorName,
        action: `PROFILE_REVIEW_${params.decisionType}`,
        targetType: 'CUSTOMER',
        targetId: customer.id,
        summaryAr: `قرار مراجعة ملف العميل ${customer.fullNameAr}: ${params.decisionType} (${previousStatus} → ${newStatus})`,
        summaryEn: `Customer profile review for ${customer.fullNameEn}: ${params.decisionType} (${previousStatus} -> ${newStatus})`,
      },
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: { reviewRecord, newStatus, newVersion } };
}

/**
 * Append-only internal review note (visible only to authorized reviewers & admins, never end users).
 */
export function addProfileInternalReviewNote(
  state: MarketplaceState,
  params: {
    actor: AdminActorIdentity;
    profileId: string;
    profileType: ProfileTargetType;
    note: string;
    nowIso?: string;
  }
): EngineResult<{ reviewNote: ProfileReviewNote }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const authz = authorizeAdminActor(state, params.actor, 'profile:note');
  if (!authz.ok) return authz;

  // AUD-R1-03: Segregation of Duties — reviewers cannot add internal notes on their own profile
  if (params.profileId === authz.data.actorId) {
    return {
      ok: false,
      code: 'SELF_REVIEW_FORBIDDEN',
      messageAr: 'لا يمكنك إضافة ملاحظات مراجعة داخلية على ملفك الشخصي.',
      messageEn: 'You cannot add internal review notes to your own profile.',
    };
  }

  const trimmed = params.note.trim();
  if (trimmed.length < 3 || trimmed.length > 1000) {
    return {
      ok: false,
      code: 'INVALID_NOTE',
      messageAr: 'يجب أن تكون الملاحظة الداخلية بين 3 و 1000 حرف.',
      messageEn: 'Internal review note must be between 3 and 1000 characters.',
    };
  }

  const target =
    params.profileType === 'PROVIDER'
      ? state.providers.find((p) => p.id === params.profileId)
      : state.customers.find((c) => c.id === params.profileId);

  if (!target) {
    return {
      ok: false,
      code: 'PROFILE_NOT_FOUND',
      messageAr: 'الملف المطلوب غير موجود.',
      messageEn: 'Target profile not found.',
    };
  }

  const reviewNote: ProfileReviewNote = {
    id: nextPrId('pnote'),
    profileId: target.id,
    profileOwnerId: target.id,
    profileType: params.profileType,
    reviewerId: authz.data.actorId,
    reviewerName: authz.data.actorName,
    reviewerRole: authz.data.role,
    note: trimmed,
    createdAt: nowIso,
  };

  const nextState: MarketplaceState = {
    ...state,
    profileReviewNotes: [reviewNote, ...(state.profileReviewNotes ?? [])],
    auditLogs: appendAudit(
      state,
      {
        actorId: authz.data.actorId,
        actorName: authz.data.actorName,
        action: 'PROFILE_REVIEW_NOTE_ADDED',
        targetType: params.profileType,
        targetId: target.id,
        summaryAr: `إضافة ملاحظة مراجعة داخلية على ملف ${target.fullNameAr}`,
        summaryEn: `Added internal review note on ${params.profileType.toLowerCase()} profile ${target.fullNameEn}`,
      },
      nowIso
    ),
  };

  return { ok: true, state: nextState, data: { reviewNote } };
}

/**
 * Returns append-only profile review history and internal notes for an authorized reviewer.
 */
export function getProfileReviewHistory(
  state: MarketplaceState,
  params: { actor: AdminActorIdentity; profileId: string }
): EngineResult<{
  decisions: ProfileReviewRecord[];
  notes: ProfileReviewNote[];
  tasks: KycReviewTask[];
}> {
  const authz = authorizeAdminActor(state, params.actor, 'profile:history');
  if (!authz.ok) return authz;

  const decisions = (state.profileReviews ?? []).filter((r) => r.profileId === params.profileId);
  const notes = (state.profileReviewNotes ?? []).filter((n) => n.profileId === params.profileId);
  const tasks = state.kycTasks.filter((t) => t.providerId === params.profileId);

  return { ok: true, state, data: { decisions, notes, tasks } };
}
