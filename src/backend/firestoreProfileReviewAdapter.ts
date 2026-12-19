/**
 * Transactional Firestore Persistence Adapter for Profile Review Administration.
 *
 * Architectural & Security Guarantees:
 * - Strictly reuses existing `firebase-blueprint.json` & `firestore.rules` collections
 *   (ZERO duplicate collections or competing sources of truth):
 *   - `/admins/{adminId}` (`AdminRecord`)
 *   - `/admin_role_history/{entryId}` (`AdminRoleHistoryEntry`, append-only)
 *   - `/profile_reviews/{reviewId}` (`ProfileReviewRecord`, append-only)
 *   - `/profile_review_notes/{noteId}` (`ProfileReviewNote`, append-only)
 *   - `/users/{userId}` (`UserProfile`) + `/users/{userId}/private/info` (`UserPrivateInfo`)
 *   - `/audit_logs/{logId}` (`AuditLog`, append-only)
 * - Uses atomic Firestore `runTransaction()` (strict read-before-write) for every
 *   multi-document state change (role assign, role revoke, review decision, internal note).
 * - Resolves effective permissions authoritatively from persisted `/admins/{uid}` inside
 *   transactions so revoked reviewers are blocked immediately, even mid-flight.
 * - Enforces optimistic concurrency (`expectedVersion === reviewVersion`) and optional
 *   idempotency keys (`prev_idem_*`, `pnote_idem_*`, `rolehist_idem_*`) to prevent
 *   duplicate or conflicting decisions.
 * - Preserves Blueprint §D.5 provider document validation on approval and never exposes
 *   internal review notes to user profile documents.
 * - Lazy runtime activation via Application Default Credentials (NO static JSON keys).
 */

import crypto from 'node:crypto';
import { resolveStoredKycDocumentReference } from '../domain/kycMedia.ts';
import { buildKycReviewAdminMessage } from '../domain/adminMessages.ts';
import {
  hasAdminPermission,
  type AdminActorIdentity,
  type AdminPermission,
  type AssignableAccountSummary,
  type ReviewableProfileSummary,
} from '../domain/profileReview.ts';
import type {
  AdminMessageRecord,
  AdminRole,
  AdminRoleAssignment,
  AdminRoleHistoryEntry,
  CorrectionFieldKey,
  KycReviewTask,
  KycStatus,
  ProfileReviewDecisionType,
  ProfileReviewNote,
  ProfileReviewRecord,
  ProfileTargetType,
} from '../domain/types.ts';
import {
  clampFirestorePageSize,
  decodeFirestoreCursor,
  encodeFirestoreCursor,
  resolveFirestoreRuntimeTarget,
  type FirestoreDocRefLike,
  type FirestoreDocSnapshotLike,
  type FirestoreRuntimeTarget,
  type FirestoreTimestampFactory,
  type FirestoreTransactionLike,
} from './firestorePaymobAdapter.ts';
import { runWithContentionRetry } from '../lib/shardedCounters.ts';

import {
  FirestoreAdminOperationsAdapter,
  type FirestoreAdminOperationsBackend,
} from './firestoreAdminOperationsAdapter.ts';
import {
  FOUNDER_OWNERSHIP_DOC_PATH,
  FirestoreFounderOwnershipService,
  resolveAuthoritativeAdminRoleFromSnapshots,
  type FounderBootstrapPolicy,
} from './firestoreFounderOwnership.ts';
import {
  isDeletionLifecycleStatus,
  normalizeAccountStatus,
} from './firestoreAccountDeletionService.ts';

const SUPPORTED_CORRECTION_FIELD_KEYS: ReadonlySet<CorrectionFieldKey> = new Set<CorrectionFieldKey>(
  [
    'base_location',
    'base_location_address',
    'national_id_front_url',
    'national_id_back_url',
    'storefront_photo_url',
    'profile_photo_url',
    'verification_doc_url',
  ]
);

function parseSanitizedRequestedFields(
  raw: unknown,
  options?: { strict?: boolean; fallbackNote?: string }
):
  | { ok: true; value: Partial<Record<CorrectionFieldKey, string>> | undefined }
  | { ok: false; invalidKey: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return options?.strict
      ? { ok: false, invalidKey: 'requestedFields' }
      : { ok: true, value: undefined };
  }
  const out: Partial<Record<CorrectionFieldKey, string>> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!SUPPORTED_CORRECTION_FIELD_KEYS.has(k as CorrectionFieldKey)) {
      if (options?.strict) {
        return { ok: false, invalidKey: k };
      }
      continue;
    }
    if (typeof v !== 'string') {
      if (options?.strict) {
        return { ok: false, invalidKey: k };
      }
      continue;
    }
    const trimmed = v.trim().slice(0, 300);
    const fallback = (options?.fallbackNote ?? '').trim().slice(0, 300);
    out[k as CorrectionFieldKey] = trimmed || fallback;
    count += 1;
  }
  return { ok: true, value: count > 0 ? out : undefined };
}

function buildKycReviewTasksFromRecords(params: {
  profileId: string;
  currentReviewRound: number;
  verificationStatus: KycStatus;
  decisions: ReadonlyArray<ProfileReviewRecord>;
  fallbackIso: string;
}): KycReviewTask[] {
  const sorted = [...params.decisions].sort((a, b) =>
    String(b.createdAt).localeCompare(String(a.createdAt))
  );
  const tasks: KycReviewTask[] = [];
  sorted.forEach((rec, idx) => {
    if (rec.decisionType !== 'CHANGES_REQUESTED') return;
    const isOpen =
      idx === 0 &&
      params.verificationStatus === 'PENDING_REVIEW' &&
      rec.reviewRound >= params.currentReviewRound;
    tasks.push({
      id: `kyc_task_${rec.id}`,
      providerId: params.profileId,
      reviewRound: rec.reviewRound,
      status: isOpen ? 'OPEN' : 'RESOLVED',
      adminNote: rec.reason ?? '',
      requestedFields: rec.requestedFields ? { ...rec.requestedFields } : {},
      createdAt: rec.createdAt,
      resolvedAt: isOpen ? null : sorted[idx - 1]?.createdAt ?? params.fallbackIso,
    });
  });
  return tasks;
}

export type ProfileReviewFirestoreClientLike = ProfileReviewFirestoreClient;
export type ProfileReviewDocRefLike = FirestoreDocRefLike;
export type ProfileReviewDocSnapshotLike = FirestoreDocSnapshotLike;
export type ProfileReviewTransactionLike = FirestoreTransactionLike;

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_QUERY_LIMIT = 50;
const GET_ALL_BATCH_SIZE = 100;

export function normalizeEmail(email: string | null | undefined): string {
  if (typeof email !== 'string') return '';
  return email.trim().toLowerCase().slice(0, 200);
}

export class DuplicateEmailConflictError extends Error {
  readonly code = 'DUPLICATE_EMAIL_CONFLICT';
  readonly httpStatus = 409;
  readonly normalizedEmail: string;

  constructor(normalizedEmail: string) {
    super(`Multiple user accounts share the same private email "${normalizedEmail}".`);
    this.name = 'DuplicateEmailConflictError';
    this.normalizedEmail = normalizedEmail;
  }
}

export interface FirestoreQuerySnapshotLike {
  readonly docs: ReadonlyArray<FirestoreDocSnapshotLike>;
}

export interface FirestoreAggregateCountSnapshotLike {
  data(): { count: number };
}

export interface FirestoreQueryLike {
  where(
    fieldPath: string,
    opStr: '==' | 'in' | '<=' | '>=' | '<' | '>',
    value: unknown
  ): FirestoreQueryLike;
  orderBy(fieldPath: string, directionStr?: 'asc' | 'desc'): FirestoreQueryLike;
  startAfter?(...fieldValues: unknown[]): FirestoreQueryLike;
  limit(limitCount: number): FirestoreQueryLike;
  count?(): { get(): Promise<FirestoreAggregateCountSnapshotLike> };
  get(): Promise<FirestoreQuerySnapshotLike>;
}

export interface ProfileReviewFirestoreClient {
  doc(documentPath: string): FirestoreDocRefLike;
  collection(collectionPath: string): FirestoreQueryLike;
  collectionGroup?(collectionId: string): FirestoreQueryLike;
  getAll?(...documentRefs: FirestoreDocRefLike[]): Promise<FirestoreDocSnapshotLike[]>;
  runTransaction<T>(updateFunction: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T>;
}

export type AdapterErrorResult = {
  ok: false;
  httpStatus: number;
  code: string;
  messageEn: string;
  messageAr: string;
};

export type AdapterSuccessResult<T> = {
  ok: true;
  httpStatus: number;
  data: T;
};

export type AdapterResult<T> = AdapterSuccessResult<T> | AdapterErrorResult;

export interface ResolvedAdminActor {
  role: AdminRole;
  actorId: string;
  actorName: string;
  email: string;
}

export interface TargetAuthStatusLookup {
  (uid: string): Promise<{ emailVerified: boolean; disabled: boolean } | null>;
}

export interface TargetEmailToUidLookup {
  (email: string): Promise<string | null>;
}

export interface ProfileReviewPersistenceBackend {
  authorize(
    actor: AdminActorIdentity | null | undefined,
    permission: AdminPermission
  ): Promise<AdapterResult<ResolvedAdminActor>>;

  listProfiles(params: {
    actor: AdminActorIdentity | null | undefined;
    profileType?: 'ALL' | ProfileTargetType;
    status?: 'ALL' | KycStatus;
    search?: string;
    pageSize?: number;
    cursor?: string;
  }): Promise<
    AdapterResult<{
      profiles: ReviewableProfileSummary[];
      pendingCount: number;
      nextCursor?: string | null;
      hasMore?: boolean;
      pageSize?: number;
    }>
  >;

  getProfileDetails(params: {
    actor: AdminActorIdentity | null | undefined;
    profileId: string;
  }): Promise<
    AdapterResult<{
      profile: ReviewableProfileSummary;
      decisions: ProfileReviewRecord[];
      notes: ProfileReviewNote[];
      tasks: KycReviewTask[];
    }>
  >;

  submitReviewDecision(params: {
    actor: AdminActorIdentity | null | undefined;
    profileId: string;
    profileType: ProfileTargetType;
    decisionType: ProfileReviewDecisionType;
    reason?: string;
    internalNote?: string;
    requestedFields?: Partial<Record<CorrectionFieldKey, string>>;
    expectedVersion?: number;
    idempotencyKey?: string;
    nowIso?: string;
  }): Promise<
    AdapterResult<{
      reviewRecord: ProfileReviewRecord;
      newStatus: KycStatus;
      newVersion: number;
      duplicate?: boolean;
    }>
  >;

  addInternalNote(params: {
    actor: AdminActorIdentity | null | undefined;
    profileId: string;
    profileType: ProfileTargetType;
    note: string;
    idempotencyKey?: string;
    nowIso?: string;
  }): Promise<AdapterResult<{ reviewNote: ProfileReviewNote; duplicate?: boolean }>>;

  searchAssignableAccounts(params: {
    actor: AdminActorIdentity | null | undefined;
    query: string;
  }): Promise<AdapterResult<{ accounts: AssignableAccountSummary[] }>>;

  listRoleAssignments(actor: AdminActorIdentity | null | undefined): Promise<
    AdapterResult<{
      activeAssignments: AdminRoleAssignment[];
      allAssignments: AdminRoleAssignment[];
      history: AdminRoleHistoryEntry[];
    }>
  >;

  assignProfileReviewAdmin(params: {
    actor: AdminActorIdentity | null | undefined;
    targetIdentifier: string;
    targetRole?: AdminRole;
    reason?: string;
    idempotencyKey?: string;
    nowIso?: string;
  }): Promise<
    AdapterResult<{
      assignment: AdminRoleAssignment;
      historyEntry: AdminRoleHistoryEntry;
      duplicate?: boolean;
    }>
  >;

  revokeProfileReviewAdmin(params: {
    actor: AdminActorIdentity | null | undefined;
    targetUserId: string;
    reason: string;
    idempotencyKey?: string;
    nowIso?: string;
  }): Promise<
    AdapterResult<{
      assignment: AdminRoleAssignment;
      historyEntry: AdminRoleHistoryEntry;
      duplicate?: boolean;
    }>
  >;

  getAdminOperationsAdapter?(): FirestoreAdminOperationsBackend;

  getFounderOwnershipService?(): FirestoreFounderOwnershipService;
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

function clampString(value: string | null | undefined, maxLen: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

function generateId(prefix: string): string {
  // High-entropy non-sequential ID avoids Firestore __name__ tablet write hotspots
  return `${prefix}_${crypto.randomBytes(10).toString('hex')}`;
}

function deterministicId(prefix: string, scope: string, idempotencyKey: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${scope}:${idempotencyKey.trim()}`)
    .digest('hex')
    .slice(0, 24);
  return `${prefix}_idem_${digest}`;
}

function normalizeIdempotencyKey(key: string | undefined): string | null {
  if (typeof key !== 'string') return null;
  const trimmed = key.trim();
  if (trimmed.length < 3 || trimmed.length > 128) return null;
  return trimmed;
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

function parseAdminRole(raw: unknown): AdminRole | null {
  if (raw === 'SUPER_ADMIN' || raw === 'ADMIN' || raw === 'PROFILE_REVIEW_ADMIN') {
    return raw;
  }
  return null;
}

// =============================================================================
// Blueprint-Exact Firestore Serializers (Matches firebase-blueprint.json & firestore.rules)
// =============================================================================

export function toFirestoreAdminRecordDoc(
  record: {
    uid: string;
    email: string;
    adminRole: AdminRole;
    status: 'ACTIVE' | 'REVOKED';
    grantedBy?: string | null;
    grantedAt: string;
    revokedBy?: string | null;
    revokedAt?: string | null;
    revokeReason?: string | null;
    updatedAt: string;
  },
  toTimestamp: FirestoreTimestampFactory = (iso) => new Date(iso)
): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    uid: record.uid,
    email: normalizeEmail(record.email),
    adminRole: record.adminRole,
    status: record.status,
    grantedAt: toTimestamp(record.grantedAt),
    updatedAt: toTimestamp(record.updatedAt),
  };
  const grantedBy = clampString(record.grantedBy, 128);
  if (grantedBy && VALID_ID_REGEX.test(grantedBy)) doc.grantedBy = grantedBy;

  if (record.status === 'REVOKED') {
    const revokedBy = clampString(record.revokedBy, 128);
    if (revokedBy && VALID_ID_REGEX.test(revokedBy)) doc.revokedBy = revokedBy;
    if (record.revokedAt) doc.revokedAt = toTimestamp(record.revokedAt);
    const revokeReason = clampString(record.revokeReason, 300);
    if (revokeReason) doc.revokeReason = revokeReason;
  }
  return doc;
}

export function toFirestoreAdminRoleHistoryDoc(
  entry: {
    id: string;
    action: 'ASSIGNED' | 'REVOKED';
    targetUserId: string;
    targetEmail: string;
    previousRole: AdminRole | 'NONE';
    newRole: AdminRole | 'NONE';
    actorId: string;
    actorRole: 'SUPER_ADMIN';
    reason: string;
    createdAt: string;
  },
  toTimestamp: FirestoreTimestampFactory = (iso) => new Date(iso)
): Record<string, unknown> {
  return {
    id: entry.id,
    action: entry.action,
    targetUserId: entry.targetUserId,
    targetEmail: normalizeEmail(entry.targetEmail),
    previousRole: entry.previousRole,
    newRole: entry.newRole,
    actorId: entry.actorId,
    actorRole: entry.actorRole,
    reason: entry.reason.trim().slice(0, 300),
    createdAt: toTimestamp(entry.createdAt),
  };
}

export function toFirestoreProfileReviewRecordDoc(
  rec: ProfileReviewRecord,
  toTimestamp: FirestoreTimestampFactory = (iso) => new Date(iso)
): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: rec.id,
    profileId: rec.profileId,
    profileOwnerId: rec.profileOwnerId,
    profileType: rec.profileType,
    reviewerId: rec.reviewerId,
    reviewerRole: rec.reviewerRole,
    previousStatus: rec.previousStatus,
    newStatus: rec.newStatus,
    decisionType: rec.decisionType,
    reviewRound: Math.max(1, Math.round(rec.reviewRound)),
    previousVersion: Math.max(1, Math.round(rec.previousVersion)),
    newVersion: Math.max(2, Math.round(rec.newVersion)),
    createdAt: toTimestamp(rec.createdAt),
  };
  const reason = clampString(rec.reason, 500);
  if (reason) doc.reason = reason;
  const internalNote = clampString(rec.internalNote, 1000);
  if (internalNote) doc.internalNote = internalNote;
  const parsedRequested = parseSanitizedRequestedFields(rec.requestedFields);
  if (parsedRequested.ok && parsedRequested.value) {
    doc.requestedFields = parsedRequested.value;
  }
  return doc;
}

export function toFirestoreProfileReviewNoteDoc(
  note: ProfileReviewNote,
  toTimestamp: FirestoreTimestampFactory = (iso) => new Date(iso)
): Record<string, unknown> {
  return {
    id: note.id,
    profileId: note.profileId,
    profileOwnerId: note.profileOwnerId,
    profileType: note.profileType,
    reviewerId: note.reviewerId,
    reviewerRole: note.reviewerRole,
    note: note.note.trim().slice(0, 1000),
    createdAt: toTimestamp(note.createdAt),
  };
}

export function toFirestoreAuditLogDoc(
  entry: {
    id: string;
    actorId: string;
    action: string;
    targetType: string;
    targetId: string;
    summary: string;
    createdAt: string;
  },
  toTimestamp: FirestoreTimestampFactory = (iso) => new Date(iso)
): Record<string, unknown> {
  return {
    id: entry.id,
    actorId: entry.actorId,
    action: entry.action.trim().slice(0, 80),
    targetType: entry.targetType.trim().slice(0, 60),
    targetId: entry.targetId.trim().slice(0, 128),
    summary: entry.summary.trim().slice(0, 400),
    createdAt: toTimestamp(entry.createdAt),
  };
}

// =============================================================================
// Deserializers
// =============================================================================

function fromFirestoreProfileReviewDoc(
  docId: string,
  data: Record<string, unknown>,
  fallbackIso: string
): ProfileReviewRecord {
  const decisionRaw = String(data.decisionType ?? 'APPROVED');
  const decisionType: ProfileReviewDecisionType =
    decisionRaw === 'REJECTED' || decisionRaw === 'CHANGES_REQUESTED'
      ? decisionRaw
      : 'APPROVED';
  const reviewerRole = parseAdminRole(data.reviewerRole) ?? 'PROFILE_REVIEW_ADMIN';
  const profileType: ProfileTargetType = data.profileType === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER';
  const reviewerId = String(data.reviewerId ?? '');

  const parsedRequested = parseSanitizedRequestedFields(data.requestedFields);

  return {
    id: typeof data.id === 'string' && data.id ? data.id : docId,
    profileId: String(data.profileId ?? ''),
    profileOwnerId: String(data.profileOwnerId ?? data.profileId ?? ''),
    profileType,
    reviewerId,
    reviewerName: reviewerId,
    reviewerRole,
    previousStatus: parseKycStatus(data.previousStatus, 'PENDING_REVIEW'),
    newStatus: parseKycStatus(data.newStatus, 'PENDING_REVIEW'),
    decisionType,
    reason: typeof data.reason === 'string' ? data.reason : null,
    internalNote: typeof data.internalNote === 'string' ? data.internalNote : null,
    ...(parsedRequested.ok && parsedRequested.value
      ? { requestedFields: parsedRequested.value }
      : {}),
    reviewRound: Number(data.reviewRound ?? 1),
    previousVersion: Number(data.previousVersion ?? 1),
    newVersion: Number(data.newVersion ?? 2),
    createdAt: toIsoString(data.createdAt, fallbackIso),
  };
}

function fromFirestoreProfileReviewNoteDoc(
  docId: string,
  data: Record<string, unknown>,
  fallbackIso: string
): ProfileReviewNote {
  const reviewerId = String(data.reviewerId ?? '');
  return {
    id: typeof data.id === 'string' && data.id ? data.id : docId,
    profileId: String(data.profileId ?? ''),
    profileOwnerId: String(data.profileOwnerId ?? data.profileId ?? ''),
    profileType: data.profileType === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER',
    reviewerId,
    reviewerName: reviewerId,
    reviewerRole: parseAdminRole(data.reviewerRole) ?? 'PROFILE_REVIEW_ADMIN',
    note: String(data.note ?? ''),
    createdAt: toIsoString(data.createdAt, fallbackIso),
  };
}

function fromFirestoreAdminRoleHistoryDoc(
  docId: string,
  data: Record<string, unknown>,
  fallbackIso: string
): AdminRoleHistoryEntry {
  const action = data.action === 'REVOKED' ? 'REVOKED' : 'ASSIGNED';
  const prevRole = parseAdminRole(data.previousRole) ?? 'NONE';
  const newRole = parseAdminRole(data.newRole) ?? 'NONE';
  const actorId = String(data.actorId ?? '');
  const targetEmail = String(data.targetEmail ?? '');
  return {
    id: typeof data.id === 'string' && data.id ? data.id : docId,
    action,
    targetUserId: String(data.targetUserId ?? ''),
    targetEmail,
    targetName: targetEmail,
    previousRole: prevRole,
    newRole,
    actorId,
    actorName: actorId,
    actorRole: 'SUPER_ADMIN',
    reason: String(data.reason ?? ''),
    createdAt: toIsoString(data.createdAt, fallbackIso),
  };
}

function fromFirestoreAdminRecordDoc(
  docId: string,
  data: Record<string, unknown>,
  userProfile?: Record<string, unknown>,
  fallbackIso: string = new Date().toISOString()
): AdminRoleAssignment {
  const uid = typeof data.uid === 'string' && data.uid ? data.uid : docId;
  const email = String(data.email ?? '');
  const displayName =
    typeof userProfile?.displayName === 'string' && userProfile.displayName.trim()
      ? userProfile.displayName.trim()
      : email || uid;
  const baseUserRole: 'CUSTOMER' | 'PROVIDER' =
    userProfile?.role === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER';
  const parsedRole = parseAdminRole(data.adminRole);
  const status: 'ACTIVE' | 'REVOKED' =
    data.status === 'ACTIVE' && parsedRole !== null ? 'ACTIVE' : 'REVOKED';
  const adminRole: AdminRole = parsedRole ?? 'PROFILE_REVIEW_ADMIN';
  const grantedBy = typeof data.grantedBy === 'string' ? data.grantedBy : 'super_admin';
  const revokedBy = typeof data.revokedBy === 'string' ? data.revokedBy : null;

  return {
    userId: uid,
    email,
    fullNameAr: displayName,
    fullNameEn: displayName,
    baseUserRole,
    adminRole,
    status,
    assignedById: grantedBy,
    assignedByName: grantedBy,
    assignedAt: toIsoString(data.grantedAt, fallbackIso),
    revokedById: revokedBy,
    revokedByName: revokedBy,
    revokedAt: data.revokedAt ? toIsoString(data.revokedAt, fallbackIso) : null,
    revokeReason: typeof data.revokeReason === 'string' ? data.revokeReason : null,
    updatedAt: toIsoString(data.updatedAt ?? data.grantedAt, fallbackIso),
  };
}

function buildReviewableProfileSummary(
  uid: string,
  userData: Record<string, unknown>,
  privateData: Record<string, unknown> | undefined,
  fallbackIso: string,
  openTask: KycReviewTask | null = null
): ReviewableProfileSummary {
  const profileType: ProfileTargetType = userData.role === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER';
  const displayName =
    typeof userData.displayName === 'string' && userData.displayName.trim()
      ? userData.displayName.trim()
      : uid;
  const accountStatus = normalizeAccountStatus(userData.accountStatus);
  const reviewRound = Math.max(1, Number(userData.reviewRound ?? 1));
  const reviewVersion = Math.max(1, Number(userData.reviewVersion ?? 1));
  const email = typeof privateData?.email === 'string' ? privateData.email : '';
  const phone = typeof privateData?.phone === 'string' ? privateData.phone : '';
  const address = typeof privateData?.baseAddress === 'string' ? privateData.baseAddress : null;
  const lat = typeof userData.lat === 'number' ? userData.lat : null;
  const lng = typeof userData.lng === 'number' ? userData.lng : null;
  const coordinates = lat !== null && lng !== null ? { lat, lng } : null;

  const normalizeReviewDocRef = (
    rawValue: unknown,
    docKey:
      | 'national_id_front_url'
      | 'national_id_back_url'
      | 'storefront_photo_url'
      | 'profile_photo_url'
      | 'verification_doc_url'
  ): string | null => {
    const resolved = resolveStoredKycDocumentReference({
      rawValue,
      ownerUid: uid,
      docKey,
    });
    return resolved.ok ? resolved.objectPath : null;
  };

  if (profileType === 'PROVIDER') {
    const providerType =
      typeof userData.providerType === 'string' ? userData.providerType : 'CRAFTSMAN';
    const requiresStorefront =
      providerType === 'SHOP_STORE' ||
      providerType === 'TRADER_MERCHANT' ||
      providerType === 'HYBRID';
    const storefrontUrl = normalizeReviewDocRef(
      privateData?.storefrontPhotoUrl,
      'storefront_photo_url'
    );

    return {
      profileId: uid,
      profileOwnerId: uid,
      profileType: 'PROVIDER',
      fullNameAr: displayName,
      fullNameEn: displayName,
      email,
      phone,
      accountStatus,
      verificationStatus: parseKycStatus(userData.kycStatus, 'PENDING_REVIEW'),
      rejectionReason:
        typeof userData.kycRejectionReason === 'string' ? userData.kycRejectionReason : null,
      delayReason: null,
      reviewRound,
      reviewVersion,
      documents: [
        {
          key: 'national_id_front_url',
          labelAr: 'وجه البطاقة المصرية',
          labelEn: 'National ID Front',
          url: normalizeReviewDocRef(privateData?.nationalIdFrontUrl, 'national_id_front_url'),
          required: true,
        },
        {
          key: 'national_id_back_url',
          labelAr: 'ظهر البطاقة المصرية',
          labelEn: 'National ID Back',
          url: normalizeReviewDocRef(privateData?.nationalIdBackUrl, 'national_id_back_url'),
          required: true,
        },
        ...(requiresStorefront || storefrontUrl
          ? [
              {
                key: 'storefront_photo_url',
                labelAr: 'صورة واجهة النشاط',
                labelEn: 'Storefront Photo',
                url: storefrontUrl,
                required: requiresStorefront,
              },
            ]
          : []),
      ],
      address,
      coordinates,
      providerType,
      activityType: typeof userData.activityType === 'string' ? userData.activityType : null,
      openTask,
      createdAt: toIsoString(userData.createdAt, fallbackIso),
    };
  }

  return {
    profileId: uid,
    profileOwnerId: uid,
    profileType: 'CUSTOMER',
    fullNameAr: displayName,
    fullNameEn: displayName,
    email,
    phone,
    accountStatus,
    verificationStatus: parseKycStatus(userData.profileReviewStatus, 'PENDING_REVIEW'),
    rejectionReason:
      typeof userData.kycRejectionReason === 'string' ? userData.kycRejectionReason : null,
    delayReason: null,
    reviewRound,
    reviewVersion,
    documents: [
      {
        key: 'profile_photo_url',
        labelAr: 'صورة الملف الشخصي',
        labelEn: 'Profile Photo',
        url: normalizeReviewDocRef(privateData?.profilePhotoUrl, 'profile_photo_url'),
        required: false,
      },
      {
        key: 'verification_doc_url',
        labelAr: 'مستند التحقق المرفق',
        labelEn: 'Verification Document',
        url: normalizeReviewDocRef(privateData?.verificationDocUrl, 'verification_doc_url'),
        required: false,
      },
    ],
    address,
    coordinates,
    providerType: null,
    activityType: null,
    openTask,
    createdAt: toIsoString(userData.createdAt, fallbackIso),
  };
}

// =============================================================================
// FirestoreProfileReviewPersistenceAdapter
// =============================================================================

export class FirestoreProfileReviewPersistenceAdapter implements ProfileReviewPersistenceBackend {
  private readonly db: ProfileReviewFirestoreClient;
  private readonly toTimestamp: FirestoreTimestampFactory;
  private readonly lookupTargetAuthUser?: TargetAuthStatusLookup;
  private readonly lookupTargetByEmail?: TargetEmailToUidLookup;
  private readonly adminOpsAdapter: FirestoreAdminOperationsAdapter;
  private readonly founderOwnershipService: FirestoreFounderOwnershipService;

  constructor(options: {
    db: ProfileReviewFirestoreClient;
    toTimestamp?: FirestoreTimestampFactory;
    bootstrapPolicy?: FounderBootstrapPolicy;
    lookupTargetAuthUser?: TargetAuthStatusLookup;
    lookupTargetByEmail?: TargetEmailToUidLookup;
    authClient?: { revokeRefreshTokens(uid: string): Promise<unknown> };
  }) {
    this.db = options.db;
    this.toTimestamp = options.toTimestamp ?? ((iso) => new Date(iso));
    this.lookupTargetAuthUser = options.lookupTargetAuthUser;
    this.lookupTargetByEmail = options.lookupTargetByEmail;
    this.adminOpsAdapter = new FirestoreAdminOperationsAdapter({
      db: this.db,
      toTimestamp: this.toTimestamp,
      authClient: options.authClient,
    });
    this.founderOwnershipService = new FirestoreFounderOwnershipService({
      db: this.db,
      bootstrapPolicy: options.bootstrapPolicy,
    });
  }

  getAdminOperationsAdapter(): FirestoreAdminOperationsAdapter {
    return this.adminOpsAdapter;
  }

  getFounderOwnershipService(): FirestoreFounderOwnershipService {
    return this.founderOwnershipService;
  }

  getDb(): ProfileReviewFirestoreClient {
    return this.db;
  }

  getToTimestamp(): FirestoreTimestampFactory {
    return this.toTimestamp;
  }

  /**
   * Computes the TRUE global pending-review queue count for the requested profile types
   * (independent of pagination pageSize/cursor). Uses Firestore server-side `.count()`
   * aggregation when available, falling back to an indexed pending-queue count query.
   */
  private async computeGlobalPendingCount(rolesToQuery: ProfileTargetType[]): Promise<number> {
    const counts = await Promise.all(
      rolesToQuery.map(async (role) => {
        const statusField = role === 'PROVIDER' ? 'kycStatus' : 'profileReviewStatus';
        const baseQuery = this.db
          .collection('users')
          .where('role', '==', role)
          .where(statusField, '==', 'PENDING_REVIEW');

        if (typeof baseQuery.count === 'function') {
          const agg = await baseQuery.count().get();
          const n = Number(agg.data().count ?? 0);
          return Number.isFinite(n) && n >= 0 ? n : 0;
        }

        const snap = await baseQuery
          .orderBy('createdAt', 'desc')
          .orderBy('__name__', 'desc')
          .limit(1000)
          .get();
        return snap.docs.length;
      })
    );
    return counts.reduce((sum, c) => sum + c, 0);
  }

  /**
   * Batches document reads into single RPC calls via `db.getAll(...refs)` (chunked at 100)
   * when supported by the Admin SDK client, eliminating N+1 RPC overhead.
   */
  private async batchGetDocs(
    refs: FirestoreDocRefLike[]
  ): Promise<FirestoreDocSnapshotLike[]> {
    if (refs.length === 0) return [];
    if (typeof this.db.getAll === 'function') {
      const results: FirestoreDocSnapshotLike[] = [];
      for (let i = 0; i < refs.length; i += GET_ALL_BATCH_SIZE) {
        const chunk = refs.slice(i, i + GET_ALL_BATCH_SIZE);
        const snaps = await this.db.getAll(...chunk);
        results.push(...snaps);
      }
      return results;
    }
    return Promise.all(refs.map((r) => r.get()));
  }

  /**
   * Authoritatively resolves an actor's role from pre-read `/platform_ownership/founder`,
   * `/admins/{uid}`, and `/users/{uid}` snapshots. Zero email-based bypasses.
   */
  private evaluateAdminActorFromSnapshot(
    actor: AdminActorIdentity | null | undefined,
    ownershipSnap: FirestoreDocSnapshotLike | null,
    adminSnap: FirestoreDocSnapshotLike | null,
    actorUserSnap: FirestoreDocSnapshotLike | null,
    permission: AdminPermission
  ): AdapterResult<ResolvedAdminActor & { isFounder: boolean; founderUid: string | null }> {
    if (!actor || !actor.uid || !VALID_ID_REGEX.test(actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required for this administrative action.',
        messageAr: 'يجب تسجيل الدخول للوصول إلى هذا الإجراء الإداري.',
      };
    }

    const authz = resolveAuthoritativeAdminRoleFromSnapshots({
      actor,
      ownershipSnap,
      actorAdminSnap: adminSnap,
      actorUserSnap,
      requiredPermission: permission,
    });
    if (!authz.ok) {
      return authz;
    }

    const adminEmail =
      adminSnap?.exists && typeof adminSnap.data()?.email === 'string'
        ? String(adminSnap.data()?.email)
        : '';
    const resolvedEmail = actor.email?.trim() || adminEmail;

    return {
      ok: true,
      httpStatus: 200,
      data: {
        role: authz.data.role,
        actorId: actor.uid,
        actorName: actor.displayName?.trim() || resolvedEmail || actor.uid,
        email: resolvedEmail,
        isFounder: authz.data.isFounder,
        founderUid: authz.data.founderUid,
      },
    };
  }

  async authorize(
    actor: AdminActorIdentity | null | undefined,
    permission: AdminPermission
  ): Promise<AdapterResult<ResolvedAdminActor>> {
    if (!actor || !actor.uid || !VALID_ID_REGEX.test(actor.uid)) {
      return this.evaluateAdminActorFromSnapshot(actor, null, null, null, permission);
    }
    const [ownershipSnap, adminSnap, userSnap] = await Promise.all([
      this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH).get(),
      this.db.doc(`admins/${actor.uid}`).get(),
      this.db.doc(`users/${actor.uid}`).get(),
    ]);
    return this.evaluateAdminActorFromSnapshot(
      actor,
      ownershipSnap,
      adminSnap,
      userSnap,
      permission
    );
  }

  async listProfiles(params: {
    actor: AdminActorIdentity | null | undefined;
    profileType?: 'ALL' | ProfileTargetType;
    status?: 'ALL' | KycStatus;
    search?: string;
    pageSize?: number;
    cursor?: string;
  }): Promise<
    AdapterResult<{
      profiles: ReviewableProfileSummary[];
      pendingCount: number;
      nextCursor?: string | null;
      hasMore?: boolean;
      pageSize?: number;
    }>
  > {
    const authz = await this.authorize(params.actor, 'profile:read');
    if (!authz.ok) return authz;

    const nowIso = new Date().toISOString();
    const typeFilter = params.profileType ?? 'ALL';
    const statusFilter = params.status ?? 'ALL';
    const safePageSize = clampFirestorePageSize(params.pageSize);
    const searchRaw = (params.search ?? '').trim();
    const search = searchRaw.toLowerCase();

    const rolesToQuery: ProfileTargetType[] =
      typeFilter === 'ALL' ? ['PROVIDER', 'CUSTOMER'] : [typeFilter];

    // Fast path 1: Exact UID or email search resolves in O(1) reads without scanning queues
    if (searchRaw && !params.cursor) {
      let directUid: string | null = null;
      let preloadedUserSnap: FirestoreDocSnapshotLike | null = null;
      if (searchRaw.includes('@')) {
        try {
          directUid = await this.resolveUidByEmailFastPath(search);
        } catch (err) {
          if (err instanceof DuplicateEmailConflictError) {
            return {
              ok: false,
              httpStatus: 409,
              code: err.code,
              messageEn: err.message,
              messageAr: 'يوجد أكثر من حساب مسجل بنفس البريد الإلكتروني. يرجى المراجعة الإدارية.',
            };
          }
          throw err;
        }
      } else if (VALID_ID_REGEX.test(searchRaw)) {
        const directSnap = await this.db.doc(`users/${searchRaw}`).get();
        if (directSnap.exists && directSnap.data()) {
          directUid = searchRaw;
          preloadedUserSnap = directSnap;
        }
      }

      if (directUid) {
        const [uSnap, pSnap] = preloadedUserSnap
          ? await Promise.all([
              Promise.resolve(preloadedUserSnap),
              this.db.doc(`users/${directUid}/private/info`).get(),
            ])
          : await this.batchGetDocs([
              this.db.doc(`users/${directUid}`),
              this.db.doc(`users/${directUid}/private/info`),
            ]);
        if (uSnap?.exists && uSnap.data()) {
          const uData = uSnap.data()!;
          if (uData.role === 'PROVIDER' || uData.role === 'CUSTOMER') {
            const summary = buildReviewableProfileSummary(
              uSnap.id,
              uData,
              pSnap?.exists ? pSnap.data() : undefined,
              nowIso
            );
            const matchesType = typeFilter === 'ALL' || summary.profileType === typeFilter;
            const matchesStatus =
              statusFilter === 'ALL' || summary.verificationStatus === statusFilter;
            const profiles = matchesType && matchesStatus ? [summary] : [];
            return {
              ok: true,
              httpStatus: 200,
              data: {
                profiles,
                pendingCount: profiles.filter((p) => p.verificationStatus === 'PENDING_REVIEW')
                  .length,
                nextCursor: null,
                hasMore: false,
                pageSize: safePageSize,
              },
            };
          }
        }
      }
    }

    const decodedCursor = decodeFirestoreCursor(params.cursor);
    const perRoleLimit = safePageSize + 1;

    // Parallel indexed queries matching composite indexes #16, #25, and #30 with __name__ tie-breaker,
    // alongside global pending-queue count across ALL pages (never page-local!).
    const [roleSnaps, globalPendingCount] = await Promise.all([
      Promise.all(
        rolesToQuery.map((role) => {
          let q = this.db.collection('users').where('role', '==', role);
          if (statusFilter !== 'ALL') {
            const statusField = role === 'PROVIDER' ? 'kycStatus' : 'profileReviewStatus';
            q = q.where(statusField, '==', statusFilter);
          }
          q = q.orderBy('createdAt', 'desc').orderBy('__name__', 'desc');
          if (decodedCursor && q.startAfter) {
            q = q.startAfter(this.toTimestamp(decodedCursor.createdAt), decodedCursor.id);
          }
          return q.limit(perRoleLimit).get();
        })
      ),
      this.computeGlobalPendingCount(rolesToQuery),
    ]);

    const combinedUserDocs: Array<{
      id: string;
      data: Record<string, unknown>;
      createdAtIso: string;
    }> = [];
    let anyRoleOverflowed = false;
    for (const snap of roleSnaps) {
      if (snap.docs.length > safePageSize) anyRoleOverflowed = true;
      for (const doc of snap.docs) {
        const data = doc.data();
        if (data) {
          combinedUserDocs.push({
            id: doc.id,
            data,
            createdAtIso: toIsoString(data.createdAt, nowIso),
          });
        }
      }
    }

    // Deterministic global sort (createdAt DESC, __name__ UTF-8 byte order DESC) before slicing page
    combinedUserDocs.sort((a, b) => {
      const diff = Date.parse(b.createdAtIso) - Date.parse(a.createdAtIso);
      if (diff !== 0) return diff;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });

    const hasMore = !search && (anyRoleOverflowed || combinedUserDocs.length > safePageSize);
    const pageUserDocs = search ? combinedUserDocs : combinedUserDocs.slice(0, safePageSize);

    // Batch-read private/info docs in a single getAll RPC instead of N individual RPCs
    const privateSnaps = await this.batchGetDocs(
      pageUserDocs.map((u) => this.db.doc(`users/${u.id}/private/info`))
    );

    const summaries = pageUserDocs.map((u, i) =>
      buildReviewableProfileSummary(
        u.id,
        u.data,
        privateSnaps[i]?.exists ? privateSnaps[i].data() : undefined,
        nowIso
      )
    );

    const filtered = search
      ? summaries.filter(
          (item) =>
            item.profileId.toLowerCase().includes(search) ||
            item.fullNameEn.toLowerCase().includes(search) ||
            item.email.toLowerCase().includes(search) ||
            item.phone.toLowerCase().includes(search)
        )
      : summaries;

    filtered.sort((a, b) => {
      const aPend = a.verificationStatus === 'PENDING_REVIEW' ? 0 : 1;
      const bPend = b.verificationStatus === 'PENDING_REVIEW' ? 0 : 1;
      if (aPend !== bPend) return aPend - bPend;
      const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      if (diff !== 0) return diff;
      return a.profileId < b.profileId ? 1 : a.profileId > b.profileId ? -1 : 0;
    });

    const lastPageDoc = pageUserDocs.length > 0 ? pageUserDocs[pageUserDocs.length - 1] : null;
    const nextCursor =
      hasMore && lastPageDoc
        ? encodeFirestoreCursor({ createdAt: lastPageDoc.createdAtIso, id: lastPageDoc.id })
        : null;

    return {
      ok: true,
      httpStatus: 200,
      data: {
        profiles: filtered,
        pendingCount: globalPendingCount,
        nextCursor,
        hasMore,
        pageSize: safePageSize,
      },
    };
  }

  async getProfileDetails(params: {
    actor: AdminActorIdentity | null | undefined;
    profileId: string;
    historyLimit?: number;
  }): Promise<
    AdapterResult<{
      profile: ReviewableProfileSummary;
      decisions: ProfileReviewRecord[];
      notes: ProfileReviewNote[];
      tasks: KycReviewTask[];
    }>
  > {
    const authz = await this.authorize(params.actor, 'profile:history');
    if (!authz.ok) return authz;

    if (!VALID_ID_REGEX.test(params.profileId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_INPUT',
        messageEn: 'Invalid profileId.',
        messageAr: 'معرف الملف غير صالح.',
      };
    }

    const nowIso = new Date().toISOString();
    const safeHistoryLimit = clampFirestorePageSize(params.historyLimit ?? 25);
    const [profileSnaps, reviewsSnap, notesSnap] = await Promise.all([
      this.batchGetDocs([
        this.db.doc(`users/${params.profileId}`),
        this.db.doc(`users/${params.profileId}/private/info`),
      ]),
      this.db
        .collection('profile_reviews')
        .where('profileId', '==', params.profileId)
        .orderBy('createdAt', 'desc')
        .orderBy('__name__', 'desc')
        .limit(safeHistoryLimit)
        .get(),
      this.db
        .collection('profile_review_notes')
        .where('profileId', '==', params.profileId)
        .orderBy('createdAt', 'desc')
        .orderBy('__name__', 'desc')
        .limit(safeHistoryLimit)
        .get(),
    ]);
    const [userSnap, privateSnap] = profileSnaps;

    if (!userSnap.exists || !userSnap.data()) {
      return {
        ok: false,
        httpStatus: 404,
        code: 'PROFILE_NOT_FOUND',
        messageEn: 'Profile not found.',
        messageAr: 'الملف المطلوب غير موجود.',
      };
    }

    const userData = userSnap.data()!;
    if (userData.role !== 'CUSTOMER' && userData.role !== 'PROVIDER') {
      return {
        ok: false,
        httpStatus: 404,
        code: 'PROFILE_NOT_FOUND',
        messageEn: 'Target account is not a reviewable customer or provider profile.',
        messageAr: 'الحساب المطلوب ليس ملف عميل أو مقدم خدمة.',
      };
    }

    const decisions = reviewsSnap.docs
      .filter((d) => Boolean(d.data()))
      .map((d) => fromFirestoreProfileReviewDoc(d.id, d.data()!, nowIso));
    const notes = notesSnap.docs
      .filter((d) => Boolean(d.data()))
      .map((d) => fromFirestoreProfileReviewNoteDoc(d.id, d.data()!, nowIso));

    const statusField = userData.role === 'PROVIDER' ? 'kycStatus' : 'profileReviewStatus';
    const currentReviewRound = Math.max(1, Math.round(Number(userData.reviewRound ?? 1)));
    const verificationStatus = parseKycStatus(userData[statusField], 'PENDING_REVIEW');
    const tasks = buildKycReviewTasksFromRecords({
      profileId: userSnap.id,
      currentReviewRound,
      verificationStatus,
      decisions,
      fallbackIso: nowIso,
    });
    const openTask = tasks.find((t) => t.status === 'OPEN') ?? null;

    const profile = buildReviewableProfileSummary(
      userSnap.id,
      userData,
      privateSnap.exists ? privateSnap.data() : undefined,
      nowIso,
      openTask
    );

    return {
      ok: true,
      httpStatus: 200,
      data: { profile, decisions, notes, tasks },
    };
  }

  /**
   * Atomically persists a profile review decision in a single Firestore transaction:
   * - Re-verifies active reviewer permissions from `/admins/{actorUid}` inside the transaction.
   * - Checks idempotency key (if supplied) so duplicate retries create zero extra records.
   * - Enforces optimistic concurrency (`expectedVersion === currentVersion`) -> 409 on conflict.
   * - Validates Blueprint §D.5 provider KYC documents before allowing `APPROVED`.
   * - Updates ONLY review-scoped fields on `/users/{profileId}` (preserving `role`, `accountStatus`, etc.).
   * - Appends immutable `/profile_reviews/{reviewId}` and `/audit_logs/{auditId}` atomically.
   */
  async submitReviewDecision(params: {
    actor: AdminActorIdentity | null | undefined;
    profileId: string;
    profileType: ProfileTargetType;
    decisionType: ProfileReviewDecisionType;
    reason?: string;
    internalNote?: string;
    requestedFields?: Partial<Record<CorrectionFieldKey, string>>;
    expectedVersion?: number;
    idempotencyKey?: string;
    nowIso?: string;
  }): Promise<
    AdapterResult<{
      reviewRecord: ProfileReviewRecord;
      newStatus: KycStatus;
      newVersion: number;
      duplicate?: boolean;
    }>
  > {
    if (!params.actor || !params.actor.uid || !VALID_ID_REGEX.test(params.actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required for this administrative action.',
        messageAr: 'يجب تسجيل الدخول للوصول إلى هذا الإجراء الإداري.',
      };
    }
    if (!VALID_ID_REGEX.test(params.profileId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_INPUT',
        messageEn: 'Invalid profileId.',
        messageAr: 'معرف الملف غير صالح.',
      };
    }
    // AUD-R1-03 (Fail-Fast): Segregation of Duties — block self-review before opening a transaction
    if (params.profileId === params.actor.uid) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'SELF_REVIEW_FORBIDDEN',
        messageEn: 'You cannot review or submit a decision on your own profile.',
        messageAr: 'لا يمكنك مراجعة ملفك الشخصي أو اتخاذ قرار بشأنه.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const reason = (params.reason ?? '').trim();
    const internalNote = (params.internalNote ?? '').trim() || null;

    if (
      (params.decisionType === 'REJECTED' || params.decisionType === 'CHANGES_REQUESTED') &&
      reason.length < 3
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'REASON_REQUIRED',
        messageEn:
          params.decisionType === 'REJECTED'
            ? 'A clear rejection reason (3+ chars) is mandatory.'
            : 'A clear change-request explanation (3+ chars) is mandatory.',
        messageAr:
          params.decisionType === 'REJECTED'
            ? 'يجب إدخال سبب واضح للرفض (3 أحرف على الأقل).'
            : 'يجب إدخال شرح واضح للتعديلات المطلوبة (3 أحرف على الأقل).',
      };
    }

    const parsedRequestedFields = parseSanitizedRequestedFields(params.requestedFields, {
      strict: true,
      fallbackNote: reason,
    });
    if (!parsedRequestedFields.ok) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_REQUESTED_FIELDS',
        messageEn: `Unsupported or invalid correction field key: "${parsedRequestedFields.invalidKey}".`,
        messageAr: `حقل التعديل المطلوب غير مدعوم أو غير صالح: "${parsedRequestedFields.invalidKey}".`,
      };
    }
    const sanitizedRequestedFields =
      params.decisionType === 'CHANGES_REQUESTED' ? parsedRequestedFields.value : undefined;

    const idemKey = normalizeIdempotencyKey(params.idempotencyKey);
    const reviewId = idemKey
      ? deterministicId('prev', `decision:${params.profileId}`, idemKey)
      : generateId('prev');
    const auditId = idemKey
      ? deterministicId('aud', `decision:${params.profileId}`, idemKey)
      : generateId('aud');

    const ownershipRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);
    const actorAdminRef = this.db.doc(`admins/${params.actor.uid}`);
    const actorUserRef = this.db.doc(`users/${params.actor.uid}`);
    const userRef = this.db.doc(`users/${params.profileId}`);
    const privateRef = this.db.doc(`users/${params.profileId}/private/info`);
    const reviewRef = this.db.doc(`profile_reviews/${reviewId}`);
    const auditRef = this.db.doc(`audit_logs/${auditId}`);
    const adminMsgId = `admmsg_prev_${reviewId}`;
    const adminMsgRef = this.db.doc(`admin_messages/${adminMsgId}`);

    const retryRes = await runWithContentionRetry<
      AdapterResult<{
        reviewRecord: ProfileReviewRecord;
        newStatus: KycStatus;
        newVersion: number;
        duplicate?: boolean;
      }>
    >(
      () =>
        this.db.runTransaction<
          AdapterResult<{
            reviewRecord: ProfileReviewRecord;
            newStatus: KycStatus;
            newVersion: number;
            duplicate?: boolean;
          }>
        >(async (tx) => {
          // Phase 1: ALL READS BEFORE ANY WRITES
      const [
        ownershipSnap,
        actorAdminSnap,
        actorUserSnap,
        userSnap,
        privateSnap,
        existingReviewSnap,
        existingAdminMsgSnap,
      ] = await Promise.all([
        tx.get(ownershipRef),
        tx.get(actorAdminRef),
        tx.get(actorUserRef),
        tx.get(userRef),
        tx.get(privateRef),
        idemKey ? tx.get(reviewRef) : Promise.resolve(null),
        tx.get(adminMsgRef),
      ]);

      // Phase 2: AUTHORIZATION & VALIDATION
      const authz = this.evaluateAdminActorFromSnapshot(
        params.actor,
        ownershipSnap,
        actorAdminSnap,
        actorUserSnap,
        'profile:review'
      );
      if (!authz.ok) return authz;

      // AUD-R1-03 (Defense-in-Depth inside transaction, strictly before any writes)
      if (params.profileId === authz.data.actorId) {
        return {
          ok: false,
          httpStatus: 403,
          code: 'SELF_REVIEW_FORBIDDEN',
          messageEn: 'You cannot review or submit a decision on your own profile.',
          messageAr: 'لا يمكنك مراجعة ملفك الشخصي أو اتخاذ قرار بشأنه.',
        };
      }

      if (existingReviewSnap?.exists && existingReviewSnap.data()) {
        const existingRec = fromFirestoreProfileReviewDoc(
          existingReviewSnap.id,
          existingReviewSnap.data()!,
          nowIso
        );
        if (
          existingRec.profileId !== params.profileId ||
          existingRec.decisionType !== params.decisionType
        ) {
          return {
            ok: false,
            httpStatus: 409,
            code: 'IDEMPOTENCY_KEY_CONFLICT',
            messageEn: 'Idempotency key was already used for a different review decision.',
            messageAr: 'مفتاح منع التكرار مستخدم مسبقاً لقرار مراجعة مختلف.',
          };
        }
        return {
          ok: true,
          httpStatus: 200,
          data: {
            reviewRecord: existingRec,
            newStatus: existingRec.newStatus,
            newVersion: existingRec.newVersion,
            duplicate: true,
          },
        };
      }

      if (!userSnap.exists || !userSnap.data()) {
        return {
          ok: false,
          httpStatus: 404,
          code: 'PROFILE_NOT_FOUND',
          messageEn:
            params.profileType === 'PROVIDER'
              ? 'Provider profile not found.'
              : 'Customer profile not found.',
          messageAr:
            params.profileType === 'PROVIDER'
              ? 'ملف مقدم الخدمة غير موجود.'
              : 'ملف العميل غير موجود.',
        };
      }

      const userData = userSnap.data()!;
      const privateData = privateSnap.exists ? privateSnap.data() ?? {} : {};
      if (userData.role !== params.profileType) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'PROFILE_TYPE_MISMATCH',
          messageEn: `Target profile role (${String(userData.role)}) does not match requested profileType (${params.profileType}).`,
          messageAr: 'نوع الملف المرسل لا يطابق نوع الحساب المخزن.',
        };
      }

      const currentAccountStatus = normalizeAccountStatus(userData.accountStatus);
      if (isDeletionLifecycleStatus(currentAccountStatus)) {
        return {
          ok: false,
          httpStatus: 409,
          code: 'ACCOUNT_DELETION_LOCKED',
          messageEn: `Cannot submit a profile review decision because account "${params.profileId}" is in deletion lifecycle state "${currentAccountStatus}".`,
          messageAr: `لا يمكن تنفيذ قرار مراجعة الملف لأن الحساب في حالة الحذف (${currentAccountStatus}).`,
        };
      }

      const currentVersion = Math.max(1, Math.round(Number(userData.reviewVersion ?? 1)));
      if (
        typeof params.expectedVersion === 'number' &&
        params.expectedVersion !== currentVersion
      ) {
        return {
          ok: false,
          httpStatus: 409,
          code: 'CONCURRENT_REVIEW_CONFLICT',
          messageEn: `Concurrent review conflict: expected version ${params.expectedVersion}, found version ${currentVersion}.`,
          messageAr:
            'تم تعديل حالة هذا الملف بواسطة مراجع آخر في نفس الوقت. يرجى تحديث الصفحة ومراجعة الحالة الحالية.',
        };
      }

      // Blueprint §D.5 document requirement for Provider approval
      if (params.profileType === 'PROVIDER' && params.decisionType === 'APPROVED') {
        const front =
          typeof privateData.nationalIdFrontUrl === 'string'
            ? privateData.nationalIdFrontUrl.trim()
            : '';
        const back =
          typeof privateData.nationalIdBackUrl === 'string'
            ? privateData.nationalIdBackUrl.trim()
            : '';
        const providerType = String(userData.providerType ?? 'CRAFTSMAN');
        const requiresStorefront =
          providerType === 'SHOP_STORE' ||
          providerType === 'TRADER_MERCHANT' ||
          providerType === 'HYBRID';
        const storefront =
          typeof privateData.storefrontPhotoUrl === 'string'
            ? privateData.storefrontPhotoUrl.trim()
            : '';

        if (!front || !back) {
          return {
            ok: false,
            httpStatus: 400,
            code: 'MISSING_REQUIRED_KYC_DOCUMENTS',
            messageEn: 'Cannot approve provider profile without National ID front and back.',
            messageAr: 'لا يمكن اعتماد الملف قبل استيفاء صورتي وجه وظهر البطاقة المصرية.',
          };
        }
        if (requiresStorefront && !storefront) {
          return {
            ok: false,
            httpStatus: 400,
            code: 'STOREFRONT_PHOTO_REQUIRED',
            messageEn: 'Storefront photo is required before approving this provider type.',
            messageAr: 'يتطلب هذا النوع من النشاط صورة واجهة المحل قبل الاعتماد.',
          };
        }
      }

      const statusField = params.profileType === 'PROVIDER' ? 'kycStatus' : 'profileReviewStatus';
      const previousStatus = parseKycStatus(userData[statusField], 'PENDING_REVIEW');
      const newStatus: KycStatus =
        params.decisionType === 'APPROVED'
          ? 'APPROVED'
          : params.decisionType === 'REJECTED'
          ? 'REJECTED'
          : 'PENDING_REVIEW';
      const reviewRound = Math.max(1, Math.round(Number(userData.reviewRound ?? 1)));
      const newVersion = currentVersion + 1;

      const reviewRecord: ProfileReviewRecord = {
        id: reviewId,
        profileId: params.profileId,
        profileOwnerId: params.profileId,
        profileType: params.profileType,
        reviewerId: authz.data.actorId,
        reviewerName: authz.data.actorName,
        reviewerRole: authz.data.role,
        previousStatus,
        newStatus,
        decisionType: params.decisionType,
        reason: reason || null,
        internalNote,
        ...(sanitizedRequestedFields ? { requestedFields: sanitizedRequestedFields } : {}),
        reviewRound,
        previousVersion: currentVersion,
        newVersion,
        createdAt: nowIso,
      };

      // Build sanitized UserProfile update preserving existing schema fields strictly
      // (NEVER writes internalNote, NEVER alters role or accountStatus)
      const nextUserDoc: Record<string, unknown> = {
        ...userData,
        [statusField]: newStatus,
        reviewRound,
        reviewVersion: newVersion,
        updatedAt: this.toTimestamp(nowIso),
      };
      if (params.decisionType === 'REJECTED' || params.decisionType === 'CHANGES_REQUESTED') {
        nextUserDoc.kycRejectionReason = reason.slice(0, 500);
      } else {
        delete nextUserDoc.kycRejectionReason;
      }
      if (params.profileType === 'PROVIDER' && newStatus !== 'APPROVED') {
        nextUserDoc.isAvailable = false;
      }

      // Phase 3: ATOMIC WRITES
      tx.set(userRef, nextUserDoc, { merge: false });
      tx.set(reviewRef, toFirestoreProfileReviewRecordDoc(reviewRecord, this.toTimestamp), {
        merge: false,
      });
      tx.set(
        auditRef,
        toFirestoreAuditLogDoc(
          {
            id: auditId,
            actorId: authz.data.actorId,
            action: `PROFILE_REVIEW_${params.decisionType}`,
            targetType: params.profileType,
            targetId: params.profileId,
            summary: `${params.profileType} profile review (${params.profileId}): ${params.decisionType} (${previousStatus} -> ${newStatus})`,
            createdAt: nowIso,
          },
          this.toTimestamp
        ),
        { merge: false }
      );
      if (!existingAdminMsgSnap?.exists) {
        const adminMsg: AdminMessageRecord = buildKycReviewAdminMessage({
          id: adminMsgId,
          recipientUid: params.profileId,
          decisionType: params.decisionType,
          profileType: params.profileType,
          reason: reason || null,
          relatedEntityId: reviewId,
          createdAt: nowIso,
        });
        tx.set(
          adminMsgRef,
          {
            ...adminMsg,
            createdAt: this.toTimestamp(adminMsg.createdAt),
          },
          { merge: false }
        );
      }

      return {
        ok: true,
        httpStatus: 200,
        data: { reviewRecord, newStatus, newVersion, duplicate: false },
      };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );
    return retryRes.value;
  }

  /**
   * Atomically persists an append-only internal reviewer note + audit log entry.
   * Never modifies user-readable profile documents.
   */
  async addInternalNote(params: {
    actor: AdminActorIdentity | null | undefined;
    profileId: string;
    profileType: ProfileTargetType;
    note: string;
    idempotencyKey?: string;
    nowIso?: string;
  }): Promise<AdapterResult<{ reviewNote: ProfileReviewNote; duplicate?: boolean }>> {
    if (!params.actor || !params.actor.uid || !VALID_ID_REGEX.test(params.actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required for this administrative action.',
        messageAr: 'يجب تسجيل الدخول للوصول إلى هذا الإجراء الإداري.',
      };
    }
    if (!VALID_ID_REGEX.test(params.profileId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_INPUT',
        messageEn: 'Invalid profileId.',
        messageAr: 'معرف الملف غير صالح.',
      };
    }
    // AUD-R1-03 (Fail-Fast): Segregation of Duties — block self-notes before opening a transaction
    if (params.profileId === params.actor.uid) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'SELF_REVIEW_FORBIDDEN',
        messageEn: 'You cannot add internal review notes to your own profile.',
        messageAr: 'لا يمكنك إضافة ملاحظات مراجعة داخلية على ملفك الشخصي.',
      };
    }

    const trimmed = params.note.trim();
    if (trimmed.length < 3 || trimmed.length > 1000) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_NOTE',
        messageEn: 'Internal review note must be between 3 and 1000 characters.',
        messageAr: 'يجب أن تكون الملاحظة الداخلية بين 3 و 1000 حرف.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const idemKey = normalizeIdempotencyKey(params.idempotencyKey);
    const noteId = idemKey
      ? deterministicId('pnote', `note:${params.profileId}`, idemKey)
      : generateId('pnote');
    const auditId = idemKey
      ? deterministicId('aud', `note:${params.profileId}`, idemKey)
      : generateId('aud');

    const ownershipRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);
    const actorAdminRef = this.db.doc(`admins/${params.actor.uid}`);
    const actorUserRef = this.db.doc(`users/${params.actor.uid}`);
    const userRef = this.db.doc(`users/${params.profileId}`);
    const noteRef = this.db.doc(`profile_review_notes/${noteId}`);
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry<
      AdapterResult<{ reviewNote: ProfileReviewNote; duplicate?: boolean }>
    >(
      () =>
        this.db.runTransaction<
          AdapterResult<{ reviewNote: ProfileReviewNote; duplicate?: boolean }>
        >(async (tx) => {
          // Phase 1: ALL READS FIRST
      const [ownershipSnap, actorAdminSnap, actorUserSnap, userSnap, existingNoteSnap] =
        await Promise.all([
          tx.get(ownershipRef),
          tx.get(actorAdminRef),
          tx.get(actorUserRef),
          tx.get(userRef),
          idemKey ? tx.get(noteRef) : Promise.resolve(null),
        ]);

      // Phase 2: AUTH & VALIDATION
      const authz = this.evaluateAdminActorFromSnapshot(
        params.actor,
        ownershipSnap,
        actorAdminSnap,
        actorUserSnap,
        'profile:note'
      );
      if (!authz.ok) return authz;

      // AUD-R1-03 (Defense-in-Depth inside transaction, strictly before any writes)
      if (params.profileId === authz.data.actorId) {
        return {
          ok: false,
          httpStatus: 403,
          code: 'SELF_REVIEW_FORBIDDEN',
          messageEn: 'You cannot add internal review notes to your own profile.',
          messageAr: 'لا يمكنك إضافة ملاحظات مراجعة داخلية على ملفك الشخصي.',
        };
      }

      if (existingNoteSnap?.exists && existingNoteSnap.data()) {
        const existingNote = fromFirestoreProfileReviewNoteDoc(
          existingNoteSnap.id,
          existingNoteSnap.data()!,
          nowIso
        );
        return {
          ok: true,
          httpStatus: 200,
          data: { reviewNote: existingNote, duplicate: true },
        };
      }

      if (!userSnap.exists || !userSnap.data()) {
        return {
          ok: false,
          httpStatus: 404,
          code: 'PROFILE_NOT_FOUND',
          messageEn: 'Target profile not found.',
          messageAr: 'الملف المطلوب غير موجود.',
        };
      }

      const reviewNote: ProfileReviewNote = {
        id: noteId,
        profileId: params.profileId,
        profileOwnerId: params.profileId,
        profileType: params.profileType,
        reviewerId: authz.data.actorId,
        reviewerName: authz.data.actorName,
        reviewerRole: authz.data.role,
        note: trimmed,
        createdAt: nowIso,
      };

      // Phase 3: ATOMIC WRITES
      tx.set(noteRef, toFirestoreProfileReviewNoteDoc(reviewNote, this.toTimestamp), {
        merge: false,
      });
      tx.set(
        auditRef,
        toFirestoreAuditLogDoc(
          {
            id: auditId,
            actorId: authz.data.actorId,
            action: 'PROFILE_REVIEW_NOTE_ADDED',
            targetType: params.profileType,
            targetId: params.profileId,
            summary: `Added internal review note on ${params.profileType.toLowerCase()} profile ${params.profileId}`,
            createdAt: nowIso,
          },
          this.toTimestamp
        ),
        { merge: false }
      );

      return { ok: true, httpStatus: 201, data: { reviewNote, duplicate: false } };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );
    return retryRes.value;
  }

  /**
   * O(1) email-to-UID resolution using Auth lookup (0 Firestore reads) or
   * the dedicated `private.email` COLLECTION_GROUP single-field index (<=2 docs).
   *
   * Security guarantees:
   * - Consistently normalizes email (`trim().toLowerCase()`).
   * - Validates Auth-resolved UID against `users/{uid}` before returning; falls back
   *   to Firestore `collectionGroup('private')` if Auth is unavailable or mismatched.
   * - Queries `.limit(2)` on `collectionGroup('private')` and FAILS CLOSED with
   *   `DuplicateEmailConflictError` (409) if two distinct UIDs share the same `private.email`,
   *   preventing cross-user account exposure or misdirected admin role assignment.
   */
  private async resolveUidByEmailFastPath(rawEmail: string): Promise<string | null> {
    const normalizedEmail = normalizeEmail(rawEmail);
    if (!normalizedEmail || !normalizedEmail.includes('@')) return null;

    if (this.lookupTargetByEmail) {
      try {
        const uid = await this.lookupTargetByEmail(normalizedEmail);
        if (uid && VALID_ID_REGEX.test(uid)) {
          const userSnap = await this.db.doc(`users/${uid}`).get();
          if (userSnap.exists) {
            return uid;
          }
        }
      } catch {
        // Fall through to Firestore collectionGroup lookup if Auth lookup is unavailable
      }
    }

    if (typeof this.db.collectionGroup === 'function') {
      const cgSnap = await this.db
        .collectionGroup('private')
        .where('email', '==', normalizedEmail)
        .limit(2)
        .get();
      if (cgSnap.docs.length > 0) {
        const matchedUids = new Set<string>();
        for (const doc of cgSnap.docs) {
          const data = doc.data();
          if (data && typeof data.uid === 'string' && VALID_ID_REGEX.test(data.uid)) {
            matchedUids.add(data.uid);
          }
        }
        if (matchedUids.size > 1) {
          throw new DuplicateEmailConflictError(normalizedEmail);
        }
        const [singleUid] = Array.from(matchedUids);
        if (singleUid) return singleUid;
      }
    }

    return null;
  }

  async searchAssignableAccounts(params: {
    actor: AdminActorIdentity | null | undefined;
    query: string;
    limit?: number;
  }): Promise<AdapterResult<{ accounts: AssignableAccountSummary[] }>> {
    const authz = await this.authorize(params.actor, 'roles:read');
    if (!authz.ok) return authz;

    const qRaw = params.query.trim();
    const q = qRaw.toLowerCase();
    const safeLimit = clampFirestorePageSize(params.limit ?? 25);

    // O(1) fast path for direct UID or exact email search
    if (qRaw) {
      let directUid: string | null = null;
      if (qRaw.includes('@')) {
        try {
          directUid = await this.resolveUidByEmailFastPath(q);
        } catch (err) {
          if (err instanceof DuplicateEmailConflictError) {
            return {
              ok: false,
              httpStatus: 409,
              code: err.code,
              messageEn: err.message,
              messageAr: 'يوجد أكثر من حساب مسجل بنفس البريد الإلكتروني. لا يمكن تعيين الدور قبل حل التعارض.',
            };
          }
          throw err;
        }
      } else if (VALID_ID_REGEX.test(qRaw)) {
        const snap = await this.db.doc(`users/${qRaw}`).get();
        if (snap.exists && snap.data()) directUid = qRaw;
      }

      if (directUid) {
        const [uSnap, pSnap, aSnap] = await this.batchGetDocs([
          this.db.doc(`users/${directUid}`),
          this.db.doc(`users/${directUid}/private/info`),
          this.db.doc(`admins/${directUid}`),
        ]);
        if (uSnap?.exists && uSnap.data()) {
          const u = uSnap.data()!;
          const p = pSnap?.exists ? pSnap.data() : undefined;
          const a = aSnap?.exists ? aSnap.data() : undefined;
          const parsedDirectRole = a ? parseAdminRole(a.adminRole) : null;
          const activeRole: AdminRole | 'NONE' =
            a && a.status === 'ACTIVE' && parsedDirectRole !== null ? parsedDirectRole : 'NONE';
          const name = typeof u.displayName === 'string' && u.displayName ? u.displayName : directUid;
          return {
            ok: true,
            httpStatus: 200,
            data: {
              accounts: [
                {
                  userId: directUid,
                  email: typeof p?.email === 'string' ? p.email : '',
                  emailVerified: u.emailVerified !== false,
                  fullNameAr: name,
                  fullNameEn: name,
                  baseUserRole: u.role === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER',
                  accountStatus: normalizeAccountStatus(u.accountStatus),
                  currentAdminRole: activeRole,
                },
              ],
            },
          };
        }
      }
    }

    const [providersSnap, customersSnap, adminsSnap] = await Promise.all([
      this.db
        .collection('users')
        .where('role', '==', 'PROVIDER')
        .orderBy('createdAt', 'desc')
        .orderBy('__name__', 'desc')
        .limit(safeLimit)
        .get(),
      this.db
        .collection('users')
        .where('role', '==', 'CUSTOMER')
        .orderBy('createdAt', 'desc')
        .orderBy('__name__', 'desc')
        .limit(safeLimit)
        .get(),
      this.db.collection('admins').limit(MAX_QUERY_LIMIT).get(),
    ]);

    const activeAdminMap = new Map<string, AdminRole>();
    for (const d of adminsSnap.docs) {
      const data = d.data();
      if (data && data.status === 'ACTIVE') {
        const role = parseAdminRole(data.adminRole);
        if (role !== null) {
          activeAdminMap.set(d.id, role);
        }
      }
    }

    const userDocs = [...providersSnap.docs, ...customersSnap.docs].filter((d) => Boolean(d.data()));
    const privateSnaps = await this.batchGetDocs(
      userDocs.map((d) => this.db.doc(`users/${d.id}/private/info`))
    );

    const accounts: AssignableAccountSummary[] = userDocs.map((d, idx) => {
      const u = d.data()!;
      const p = privateSnaps[idx]?.exists ? privateSnaps[idx].data() : undefined;
      const name = typeof u.displayName === 'string' && u.displayName ? u.displayName : d.id;
      return {
        userId: d.id,
        email: typeof p?.email === 'string' ? p.email : '',
        emailVerified: u.emailVerified !== false,
        fullNameAr: name,
        fullNameEn: name,
        baseUserRole: u.role === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER',
        accountStatus: normalizeAccountStatus(u.accountStatus),
        currentAdminRole: activeAdminMap.get(d.id) ?? 'NONE',
      };
    });

    const filtered = q
      ? accounts.filter(
          (a) =>
            a.userId.toLowerCase().includes(q) ||
            a.email.toLowerCase().includes(q) ||
            a.fullNameEn.toLowerCase().includes(q)
        )
      : accounts;

    return { ok: true, httpStatus: 200, data: { accounts: filtered } };
  }

  async listRoleAssignments(actor: AdminActorIdentity | null | undefined): Promise<
    AdapterResult<{
      activeAssignments: AdminRoleAssignment[];
      allAssignments: AdminRoleAssignment[];
      history: AdminRoleHistoryEntry[];
    }>
  > {
    const authz = await this.authorize(actor, 'roles:read');
    if (!authz.ok) return authz;

    const nowIso = new Date().toISOString();
    const [adminsSnap, historySnap] = await Promise.all([
      this.db.collection('admins').limit(MAX_QUERY_LIMIT).get(),
      this.db
        .collection('admin_role_history')
        .orderBy('createdAt', 'desc')
        .orderBy('__name__', 'desc')
        .limit(MAX_QUERY_LIMIT)
        .get(),
    ]);

    const adminDocs = adminsSnap.docs.filter((d) => Boolean(d.data()));
    const userSnaps = await this.batchGetDocs(adminDocs.map((d) => this.db.doc(`users/${d.id}`)));

    const allAssignments = adminDocs.map((d, idx) =>
      fromFirestoreAdminRecordDoc(
        d.id,
        d.data()!,
        userSnaps[idx]?.exists ? userSnaps[idx].data() : undefined,
        nowIso
      )
    );
    const activeAssignments = allAssignments.filter((a) => a.status === 'ACTIVE');
    const history = historySnap.docs
      .filter((d) => Boolean(d.data()))
      .map((d) => fromFirestoreAdminRoleHistoryDoc(d.id, d.data()!, nowIso));

    return {
      ok: true,
      httpStatus: 200,
      data: { activeAssignments, allAssignments, history },
    };
  }

  /**
   * Resolves a target user's UID in O(1) via direct UID get, Auth email lookup,
   * or `private.email` COLLECTION_GROUP index before entering the role-assignment transaction.
   * Falls back to a bounded indexed scan only for minimal test mocks lacking `collectionGroup`.
   */
  private async resolveTargetUid(targetIdentifier: string): Promise<string | null> {
    const trimmed = targetIdentifier.trim();
    if (!trimmed) return null;

    if (!trimmed.includes('@') && VALID_ID_REGEX.test(trimmed)) {
      const directSnap = await this.db.doc(`users/${trimmed}`).get();
      if (directSnap.exists) return trimmed;
    }

    const needle = trimmed.toLowerCase();
    const fastUid = await this.resolveUidByEmailFastPath(needle);
    if (fastUid) return fastUid;

    // Fallback for lightweight unit-test mocks without collectionGroup or Auth lookup
    const [providersSnap, customersSnap] = await Promise.all([
      this.db
        .collection('users')
        .where('role', '==', 'PROVIDER')
        .orderBy('createdAt', 'desc')
        .orderBy('__name__', 'desc')
        .limit(MAX_QUERY_LIMIT)
        .get(),
      this.db
        .collection('users')
        .where('role', '==', 'CUSTOMER')
        .orderBy('createdAt', 'desc')
        .orderBy('__name__', 'desc')
        .limit(MAX_QUERY_LIMIT)
        .get(),
    ]);
    const docs = [...providersSnap.docs, ...customersSnap.docs];
    const privates = await this.batchGetDocs(docs.map((d) => this.db.doc(`users/${d.id}/private/info`)));

    const matchedUids: string[] = [];
    for (let i = 0; i < docs.length; i += 1) {
      const uid = docs[i].id;
      const email =
        privates[i]?.exists && typeof privates[i].data()?.email === 'string'
          ? normalizeEmail(String(privates[i].data()?.email))
          : '';
      if (uid.toLowerCase() === needle || (email && email === needle)) {
        matchedUids.push(uid);
      }
    }
    if (matchedUids.length > 1) {
      throw new DuplicateEmailConflictError(needle);
    }
    return matchedUids[0] ?? null;
  }

  /**
   * Atomically assigns `PROFILE_REVIEW_ADMIN` in a single Firestore transaction:
   * - Strictly `SUPER_ADMIN` only (re-verified inside transaction).
   * - Blocks role escalation (`targetRole !== 'PROFILE_REVIEW_ADMIN'`), self-assignment,
   *   Founder modification, unverified targets, suspended targets, and duplicate active assignments.
   * - Atomically writes `/admins/{targetUid}`, append-only `/admin_role_history/{entryId}`,
   *   and append-only `/audit_logs/{auditId}`.
   */
  async assignProfileReviewAdmin(params: {
    actor: AdminActorIdentity | null | undefined;
    targetIdentifier: string;
    targetRole?: AdminRole;
    reason?: string;
    idempotencyKey?: string;
    nowIso?: string;
  }): Promise<
    AdapterResult<{
      assignment: AdminRoleAssignment;
      historyEntry: AdminRoleHistoryEntry;
      duplicate?: boolean;
    }>
  > {
    if (!params.actor || !params.actor.uid || !VALID_ID_REGEX.test(params.actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required for this administrative action.',
        messageAr: 'يجب تسجيل الدخول للوصول إلى هذا الإجراء الإداري.',
      };
    }

    // Preliminary authz check before querying users collection
    const preAuthz = await this.authorize(params.actor, 'roles:assign');
    if (!preAuthz.ok) return preAuthz;
    if (preAuthz.data.role !== 'SUPER_ADMIN') {
      return {
        ok: false,
        httpStatus: 403,
        code: 'SUPER_ADMIN_REQUIRED',
        messageEn: 'Assigning administrative roles is restricted to Super Admin only.',
        messageAr: 'تعيين الأدوار الإدارية مقصور على المؤسس / المشرف الأعلى فقط.',
      };
    }

    const desiredRole: AdminRole = params.targetRole ?? 'PROFILE_REVIEW_ADMIN';
    if (desiredRole !== 'PROFILE_REVIEW_ADMIN') {
      return {
        ok: false,
        httpStatus: 403,
        code: 'ROLE_ESCALATION_BLOCKED',
        messageEn: 'This workflow only permits assigning the restricted PROFILE_REVIEW_ADMIN role.',
        messageAr: 'هذا المسار مخصص فقط لتعيين دور مشرف مراجعة الملفات (PROFILE_REVIEW_ADMIN).',
      };
    }

    const needle = params.targetIdentifier.trim().toLowerCase();
    if (!needle) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'TARGET_REQUIRED',
        messageEn: 'Provide a verified email address or user ID.',
        messageAr: 'يرجى إدخال البريد الإلكتروني الموثق أو معرف الحساب.',
      };
    }

    if (
      needle === params.actor.uid.toLowerCase() ||
      (params.actor.email && needle === params.actor.email.trim().toLowerCase())
    ) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'SELF_OR_FOUNDER_ASSIGNMENT_FORBIDDEN',
        messageEn: 'Cannot self-assign or modify the Founder Super Admin role.',
        messageAr: 'لا يمكن تعيين أو تعديل صلاحيات حساب المؤسس أو التعيين الذاتي.',
      };
    }

    let targetUid: string | null;
    try {
      targetUid = await this.resolveTargetUid(params.targetIdentifier);
    } catch (err) {
      if (err instanceof DuplicateEmailConflictError) {
        return {
          ok: false,
          httpStatus: 409,
          code: err.code,
          messageEn: err.message,
          messageAr: 'يوجد أكثر من حساب مسجل بنفس البريد الإلكتروني. لا يمكن تعيين الدور قبل حل التعارض.',
        };
      }
      throw err;
    }
    if (!targetUid) {
      return {
        ok: false,
        httpStatus: 404,
        code: 'TARGET_ACCOUNT_NOT_FOUND',
        messageEn: 'No existing account matches that email or user ID.',
        messageAr: 'لم يتم العثور على حساب مطابق لهذا البريد الإلكتروني أو المعرف.',
      };
    }

    if (targetUid === params.actor.uid) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'SELF_OR_FOUNDER_ASSIGNMENT_FORBIDDEN',
        messageEn: 'Cannot self-assign an administrative role.',
        messageAr: 'لا يمكن التعيين الذاتي لصلاحية إدارية.',
      };
    }

    // Optional Firebase Auth verification hook when configured
    if (this.lookupTargetAuthUser) {
      const authStatus = await this.lookupTargetAuthUser(targetUid);
      if (!authStatus || !authStatus.emailVerified) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'TARGET_EMAIL_UNVERIFIED',
          messageEn: 'Target account must have a verified email address before role assignment.',
          messageAr: 'يجب أن يكون البريد الإلكتروني للحساب المستهدف موثقاً قبل تعيين الصلاحية.',
        };
      }
      if (authStatus.disabled) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'TARGET_ACCOUNT_SUSPENDED',
          messageEn: 'Cannot assign an administrative role to a disabled account.',
          messageAr: 'لا يمكن تعيين صلاحية إدارية لحساب معطل.',
        };
      }
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const reason = (params.reason ?? '').trim() || 'Assigned dedicated Profile Review Admin permissions';
    const idemKey = normalizeIdempotencyKey(params.idempotencyKey);
    const historyId = idemKey
      ? deterministicId('rolehist', `assign:${targetUid}`, idemKey)
      : generateId('rolehist');
    const auditId = idemKey
      ? deterministicId('aud', `assign:${targetUid}`, idemKey)
      : generateId('aud');

    const ownershipRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);
    const actorAdminRef = this.db.doc(`admins/${params.actor.uid}`);
    const actorUserRef = this.db.doc(`users/${params.actor.uid}`);
    const targetUserRef = this.db.doc(`users/${targetUid}`);
    const targetPrivateRef = this.db.doc(`users/${targetUid}/private/info`);
    const targetAdminRef = this.db.doc(`admins/${targetUid}`);
    const historyRef = this.db.doc(`admin_role_history/${historyId}`);
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry<
      AdapterResult<{
        assignment: AdminRoleAssignment;
        historyEntry: AdminRoleHistoryEntry;
        duplicate?: boolean;
      }>
    >(
      () =>
        this.db.runTransaction<
          AdapterResult<{
            assignment: AdminRoleAssignment;
            historyEntry: AdminRoleHistoryEntry;
            duplicate?: boolean;
          }>
        >(async (tx) => {
          // Phase 1: ALL READS BEFORE WRITES
      const [
        ownershipSnap,
        actorAdminSnap,
        actorUserSnap,
        targetUserSnap,
        targetPrivateSnap,
        targetAdminSnap,
        existingHistorySnap,
      ] = await Promise.all([
        tx.get(ownershipRef),
        tx.get(actorAdminRef),
        tx.get(actorUserRef),
        tx.get(targetUserRef),
        tx.get(targetPrivateRef),
        tx.get(targetAdminRef),
        idemKey ? tx.get(historyRef) : Promise.resolve(null),
      ]);

      // Phase 2: AUTHORIZATION & VALIDATION
      const authz = this.evaluateAdminActorFromSnapshot(
        params.actor,
        ownershipSnap,
        actorAdminSnap,
        actorUserSnap,
        'roles:assign'
      );
      if (!authz.ok) return authz;
      if (authz.data.role !== 'SUPER_ADMIN') {
        return {
          ok: false,
          httpStatus: 403,
          code: 'SUPER_ADMIN_REQUIRED',
          messageEn: 'Assigning administrative roles is restricted to Super Admin only.',
          messageAr: 'تعيين الأدوار الإدارية مقصور على المؤسس / المشرف الأعلى فقط.',
        };
      }

      if (existingHistorySnap?.exists && existingHistorySnap.data() && targetAdminSnap.exists && targetAdminSnap.data()) {
        return {
          ok: true,
          httpStatus: 200,
          data: {
            assignment: fromFirestoreAdminRecordDoc(
              targetAdminSnap.id,
              targetAdminSnap.data()!,
              targetUserSnap.data(),
              nowIso
            ),
            historyEntry: fromFirestoreAdminRoleHistoryDoc(
              existingHistorySnap.id,
              existingHistorySnap.data()!,
              nowIso
            ),
            duplicate: true,
          },
        };
      }

      if (!targetUserSnap.exists || !targetUserSnap.data()) {
        return {
          ok: false,
          httpStatus: 404,
          code: 'TARGET_ACCOUNT_NOT_FOUND',
          messageEn: 'Target account not found.',
          messageAr: 'لم يتم العثور على الحساب المستهدف.',
        };
      }

      const targetUser = targetUserSnap.data()!;
      const targetPrivate = targetPrivateSnap.exists ? targetPrivateSnap.data() ?? {} : {};
      const targetEmail = typeof targetPrivate.email === 'string' ? targetPrivate.email.trim() : '';

      if (authz.data.founderUid && targetUid === authz.data.founderUid) {
        return {
          ok: false,
          httpStatus: 403,
          code: 'SELF_OR_FOUNDER_ASSIGNMENT_FORBIDDEN',
          messageEn: 'Cannot modify the Founder Super Admin role.',
          messageAr: 'لا يمكن تعديل صلاحيات حساب المؤسس.',
        };
      }

      if (targetUser.emailVerified === false || !targetEmail) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'TARGET_EMAIL_UNVERIFIED',
          messageEn: 'Target account must have a verified email address before role assignment.',
          messageAr: 'يجب أن يكون البريد الإلكتروني للحساب المستهدف موثقاً قبل تعيين الصلاحية.',
        };
      }

      const targetAccountStatus = normalizeAccountStatus(targetUser.accountStatus);
      if (isDeletionLifecycleStatus(targetAccountStatus)) {
        return {
          ok: false,
          httpStatus: 409,
          code: 'ACCOUNT_DELETION_LOCKED',
          messageEn: `Cannot assign an administrative role because account "${targetUid}" is in deletion lifecycle state "${targetAccountStatus}".`,
          messageAr: `لا يمكن تعيين صلاحية إدارية لأن الحساب في حالة الحذف (${targetAccountStatus}).`,
        };
      }
      if (targetAccountStatus !== 'ACTIVE') {
        return {
          ok: false,
          httpStatus: 400,
          code: 'TARGET_ACCOUNT_SUSPENDED',
          messageEn: 'Cannot assign an administrative role to a suspended account.',
          messageAr: 'لا يمكن تعيين صلاحية إدارية لحساب موقوف.',
        };
      }

      const existingAdmin = targetAdminSnap.exists ? targetAdminSnap.data() : undefined;
      const existingStatus =
        existingAdmin && typeof existingAdmin.status === 'string' ? existingAdmin.status : null;
      const existingRole = existingAdmin ? parseAdminRole(existingAdmin.adminRole) : null;

      if (existingAdmin && existingStatus === 'ACTIVE' && existingRole !== null) {
        if (existingRole === 'PROFILE_REVIEW_ADMIN') {
          return {
            ok: false,
            httpStatus: 409,
            code: 'ROLE_ALREADY_ASSIGNED',
            messageEn: 'This account already holds the PROFILE_REVIEW_ADMIN role.',
            messageAr: 'هذا الحساب يملك بالفعل صلاحية مشرف مراجعة الملفات.',
          };
        }
        return {
          ok: false,
          httpStatus: 403,
          code: 'ROLE_ESCALATION_BLOCKED',
          messageEn: 'Cannot overwrite an existing higher administrative role through this workflow.',
          messageAr: 'لا يمكن تعديل دور إداري أعلى من خلال هذا المسار.',
        };
      }

      const grantedAtIso = existingAdmin?.grantedAt
        ? toIsoString(existingAdmin.grantedAt, nowIso)
        : nowIso;
      const targetName =
        typeof targetUser.displayName === 'string' && targetUser.displayName.trim()
          ? targetUser.displayName.trim()
          : targetEmail;

      const assignment: AdminRoleAssignment = {
        userId: targetUid,
        email: targetEmail,
        fullNameAr: targetName,
        fullNameEn: targetName,
        baseUserRole: targetUser.role === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER',
        adminRole: 'PROFILE_REVIEW_ADMIN',
        status: 'ACTIVE',
        assignedById: authz.data.actorId,
        assignedByName: authz.data.actorName,
        assignedAt: grantedAtIso,
        revokedById: null,
        revokedByName: null,
        revokedAt: null,
        revokeReason: null,
        updatedAt: nowIso,
      };

      const historyEntry: AdminRoleHistoryEntry = {
        id: historyId,
        action: 'ASSIGNED',
        targetUserId: targetUid,
        targetEmail,
        targetName,
        previousRole: 'NONE',
        newRole: 'PROFILE_REVIEW_ADMIN',
        actorId: authz.data.actorId,
        actorName: authz.data.actorName,
        actorRole: 'SUPER_ADMIN',
        reason,
        createdAt: nowIso,
      };

      // Phase 3: ATOMIC WRITES
      tx.set(
        targetAdminRef,
        toFirestoreAdminRecordDoc(
          {
            uid: targetUid,
            email: targetEmail,
            adminRole: 'PROFILE_REVIEW_ADMIN',
            status: 'ACTIVE',
            grantedBy: authz.data.actorId,
            grantedAt: grantedAtIso,
            updatedAt: nowIso,
          },
          this.toTimestamp
        ),
        { merge: false }
      );
      tx.set(
        historyRef,
        toFirestoreAdminRoleHistoryDoc(
          {
            id: historyId,
            action: 'ASSIGNED',
            targetUserId: targetUid,
            targetEmail,
            previousRole: 'NONE',
            newRole: 'PROFILE_REVIEW_ADMIN',
            actorId: authz.data.actorId,
            actorRole: 'SUPER_ADMIN',
            reason,
            createdAt: nowIso,
          },
          this.toTimestamp
        ),
        { merge: false }
      );
      tx.set(
        auditRef,
        toFirestoreAuditLogDoc(
          {
            id: auditId,
            actorId: authz.data.actorId,
            action: 'ADMIN_ROLE_ASSIGNED',
            targetType: 'ADMIN_ROLE',
            targetId: targetUid,
            summary: `Assigned PROFILE_REVIEW_ADMIN to ${targetEmail} (${targetUid})`,
            createdAt: nowIso,
          },
          this.toTimestamp
        ),
        { merge: false }
      );

      return {
        ok: true,
        httpStatus: 201,
        data: { assignment, historyEntry, duplicate: false },
      };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );
    return retryRes.value;
  }

  /**
   * Atomically revokes an active `PROFILE_REVIEW_ADMIN` role with immediate effect:
   * - Strictly `SUPER_ADMIN` only (re-verified inside transaction).
   * - Flips `/admins/{targetUserId}.status` to `'REVOKED'`, writes append-only
   *   `/admin_role_history/{entryId}`, and writes `/audit_logs/{auditId}` atomically.
   */
  async revokeProfileReviewAdmin(params: {
    actor: AdminActorIdentity | null | undefined;
    targetUserId: string;
    reason: string;
    idempotencyKey?: string;
    nowIso?: string;
  }): Promise<
    AdapterResult<{
      assignment: AdminRoleAssignment;
      historyEntry: AdminRoleHistoryEntry;
      duplicate?: boolean;
    }>
  > {
    if (!params.actor || !params.actor.uid || !VALID_ID_REGEX.test(params.actor.uid)) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required for this administrative action.',
        messageAr: 'يجب تسجيل الدخول للوصول إلى هذا الإجراء الإداري.',
      };
    }
    if (!VALID_ID_REGEX.test(params.targetUserId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_INPUT',
        messageEn: 'Invalid targetUserId.',
        messageAr: 'معرف الحساب غير صالح.',
      };
    }

    const reason = params.reason.trim();
    if (reason.length < 3) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'REASON_REQUIRED',
        messageEn: 'A revocation reason (3+ chars) is required.',
        messageAr: 'يرجى كتابة سبب سحب الصلاحية (3 أحرف على الأقل).',
      };
    }

    if (params.targetUserId === params.actor.uid) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'SELF_OR_FOUNDER_ASSIGNMENT_FORBIDDEN',
        messageEn: 'Cannot self-revoke the Founder Super Admin role.',
        messageAr: 'لا يمكن سحب صلاحيات المؤسس ذاتياً.',
      };
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const idemKey = normalizeIdempotencyKey(params.idempotencyKey);
    const historyId = idemKey
      ? deterministicId('rolehist', `revoke:${params.targetUserId}`, idemKey)
      : generateId('rolehist');
    const auditId = idemKey
      ? deterministicId('aud', `revoke:${params.targetUserId}`, idemKey)
      : generateId('aud');

    const ownershipRef = this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH);
    const actorAdminRef = this.db.doc(`admins/${params.actor.uid}`);
    const actorUserRef = this.db.doc(`users/${params.actor.uid}`);
    const targetAdminRef = this.db.doc(`admins/${params.targetUserId}`);
    const targetUserRef = this.db.doc(`users/${params.targetUserId}`);
    const historyRef = this.db.doc(`admin_role_history/${historyId}`);
    const auditRef = this.db.doc(`audit_logs/${auditId}`);

    const retryRes = await runWithContentionRetry<
      AdapterResult<{
        assignment: AdminRoleAssignment;
        historyEntry: AdminRoleHistoryEntry;
        duplicate?: boolean;
      }>
    >(
      () =>
        this.db.runTransaction<
          AdapterResult<{
            assignment: AdminRoleAssignment;
            historyEntry: AdminRoleHistoryEntry;
            duplicate?: boolean;
          }>
        >(async (tx) => {
          // Phase 1: ALL READS FIRST
      const [
        ownershipSnap,
        actorAdminSnap,
        actorUserSnap,
        targetAdminSnap,
        targetUserSnap,
        existingHistorySnap,
      ] = await Promise.all([
        tx.get(ownershipRef),
        tx.get(actorAdminRef),
        tx.get(actorUserRef),
        tx.get(targetAdminRef),
        tx.get(targetUserRef),
        idemKey ? tx.get(historyRef) : Promise.resolve(null),
      ]);

      // Phase 2: AUTH & VALIDATION
      const authz = this.evaluateAdminActorFromSnapshot(
        params.actor,
        ownershipSnap,
        actorAdminSnap,
        actorUserSnap,
        'roles:revoke'
      );
      if (!authz.ok) return authz;
      if (authz.data.role !== 'SUPER_ADMIN') {
        return {
          ok: false,
          httpStatus: 403,
          code: 'SUPER_ADMIN_REQUIRED',
          messageEn: 'Revoking administrative roles is restricted to Super Admin only.',
          messageAr: 'سحب الأدوار الإدارية مقصور على المؤسس / المشرف الأعلى فقط.',
        };
      }

      if (
        existingHistorySnap?.exists &&
        existingHistorySnap.data() &&
        targetAdminSnap.exists &&
        targetAdminSnap.data()
      ) {
        return {
          ok: true,
          httpStatus: 200,
          data: {
            assignment: fromFirestoreAdminRecordDoc(
              targetAdminSnap.id,
              targetAdminSnap.data()!,
              targetUserSnap.data(),
              nowIso
            ),
            historyEntry: fromFirestoreAdminRoleHistoryDoc(
              existingHistorySnap.id,
              existingHistorySnap.data()!,
              nowIso
            ),
            duplicate: true,
          },
        };
      }

      if (!targetAdminSnap.exists || !targetAdminSnap.data()) {
        return {
          ok: false,
          httpStatus: 404,
          code: 'ROLE_ASSIGNMENT_NOT_FOUND',
          messageEn: 'No active administrative role assignment found for this account.',
          messageAr: 'لا يوجد دور نشط لهذا الحساب لسحبه.',
        };
      }

      const existing = targetAdminSnap.data()!;
      const existingRole = parseAdminRole(existing.adminRole) ?? 'ADMIN';
      const existingStatus = typeof existing.status === 'string' ? existing.status : 'ACTIVE';

      if (existingStatus !== 'ACTIVE') {
        return {
          ok: false,
          httpStatus: 404,
          code: 'ROLE_ASSIGNMENT_NOT_FOUND',
          messageEn: 'No active administrative role assignment found for this account.',
          messageAr: 'لا يوجد دور نشط لهذا الحساب لسحبه.',
        };
      }

      if (existingRole !== 'PROFILE_REVIEW_ADMIN') {
        return {
          ok: false,
          httpStatus: 403,
          code: 'ROLE_ESCALATION_BLOCKED',
          messageEn: 'This workflow only revokes PROFILE_REVIEW_ADMIN assignments.',
          messageAr: 'هذا المسار مخصص لسحب صلاحية مشرف مراجعة الملفات فقط.',
        };
      }

      const email = String(existing.email ?? '');
      const grantedAtIso = toIsoString(existing.grantedAt, nowIso);
      const grantedBy =
        typeof existing.grantedBy === 'string' ? existing.grantedBy : authz.data.actorId;
      const targetName =
        typeof targetUserSnap.data()?.displayName === 'string'
          ? String(targetUserSnap.data()?.displayName)
          : email;

      const updatedAssignment: AdminRoleAssignment = {
        userId: params.targetUserId,
        email,
        fullNameAr: targetName,
        fullNameEn: targetName,
        baseUserRole: targetUserSnap.data()?.role === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER',
        adminRole: 'PROFILE_REVIEW_ADMIN',
        status: 'REVOKED',
        assignedById: grantedBy,
        assignedByName: grantedBy,
        assignedAt: grantedAtIso,
        revokedById: authz.data.actorId,
        revokedByName: authz.data.actorName,
        revokedAt: nowIso,
        revokeReason: reason,
        updatedAt: nowIso,
      };

      const historyEntry: AdminRoleHistoryEntry = {
        id: historyId,
        action: 'REVOKED',
        targetUserId: params.targetUserId,
        targetEmail: email,
        targetName,
        previousRole: 'PROFILE_REVIEW_ADMIN',
        newRole: 'NONE',
        actorId: authz.data.actorId,
        actorName: authz.data.actorName,
        actorRole: 'SUPER_ADMIN',
        reason,
        createdAt: nowIso,
      };

      // Phase 3: ATOMIC WRITES
      tx.set(
        targetAdminRef,
        toFirestoreAdminRecordDoc(
          {
            uid: params.targetUserId,
            email,
            adminRole: 'PROFILE_REVIEW_ADMIN',
            status: 'REVOKED',
            grantedBy,
            grantedAt: grantedAtIso,
            revokedBy: authz.data.actorId,
            revokedAt: nowIso,
            revokeReason: reason,
            updatedAt: nowIso,
          },
          this.toTimestamp
        ),
        { merge: false }
      );
      tx.set(
        historyRef,
        toFirestoreAdminRoleHistoryDoc(
          {
            id: historyId,
            action: 'REVOKED',
            targetUserId: params.targetUserId,
            targetEmail: email,
            previousRole: 'PROFILE_REVIEW_ADMIN',
            newRole: 'NONE',
            actorId: authz.data.actorId,
            actorRole: 'SUPER_ADMIN',
            reason,
            createdAt: nowIso,
          },
          this.toTimestamp
        ),
        { merge: false }
      );
      tx.set(
        auditRef,
        toFirestoreAuditLogDoc(
          {
            id: auditId,
            actorId: authz.data.actorId,
            action: 'ADMIN_ROLE_REVOKED',
            targetType: 'ADMIN_ROLE',
            targetId: params.targetUserId,
            summary: `Revoked PROFILE_REVIEW_ADMIN from ${email} (${params.targetUserId}): ${reason}`,
            createdAt: nowIso,
          },
          this.toTimestamp
        ),
        { merge: false }
      );

      return {
        ok: true,
        httpStatus: 200,
        data: { assignment: updatedAssignment, historyEntry, duplicate: false },
      };
        }),
      { maxAttempts: 5, baseDelayMs: 25, maxDelayMs: 600 }
    );
    return retryRes.value;
  }
}

/**
 * Lazily initializes `FirestoreProfileReviewPersistenceAdapter` via `firebase-admin` + ADC.
 * Remains inactive (`returns null`) unless `ENABLE_FIRESTORE_PERSISTENCE === 'true'`.
 */
export async function createLazyProfileReviewFirestoreAdapterFromEnv(
  env: Record<string, string | undefined> = process.env
): Promise<{
  adapter: FirestoreProfileReviewPersistenceAdapter;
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
      `ENABLE_FIRESTORE_PERSISTENCE=true requires the "firebase-admin" package: ${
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
  ) as ProfileReviewFirestoreClient;

  let lookupTargetByEmail: TargetEmailToUidLookup | undefined;
  try {
    const authModName = 'firebase-admin/auth';
    const authMod = (await import(authModName)) as {
      getAuth: (app: unknown) => {
        getUserByEmail: (email: string) => Promise<{ uid: string }>;
      };
    };
    const adminAuth = authMod.getAuth(app);
    lookupTargetByEmail = async (email: string) => {
      const rec = await adminAuth.getUserByEmail(email);
      return rec?.uid ?? null;
    };
  } catch {
    lookupTargetByEmail = undefined;
  }

  const bootstrapPolicy: FounderBootstrapPolicy = {
    enabled: (env.FOUNDER_BOOTSTRAP_ENABLED ?? 'false').trim().toLowerCase() === 'true',
    secret: env.FOUNDER_BOOTSTRAP_SECRET?.trim() || undefined,
    allowedUid: env.FOUNDER_BOOTSTRAP_UID?.trim() || undefined,
    allowedEmail: env.FOUNDER_BOOTSTRAP_EMAIL?.trim().toLowerCase() || undefined,
  };

  const adapter = new FirestoreProfileReviewPersistenceAdapter({
    db,
    toTimestamp: (iso) => fsMod.Timestamp.fromDate(new Date(iso)),
    bootstrapPolicy,
    lookupTargetByEmail,
  });

  return { adapter, target };
}
