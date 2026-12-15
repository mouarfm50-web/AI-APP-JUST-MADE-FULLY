import { auth } from './firebase';
import type { AdminActorIdentity, ReviewableProfileSummary } from '../domain/profileReview';
import type {
  AccountStatus,
  CorrectionFieldKey,
  FeeResolverScope,
  FeeSide,
  JobActivityType,
  KycReviewTask,
  KycStatus,
  ProfileReviewNote,
  ProfileReviewRecord,
  ProfileTargetType,
  UserRole,
} from '../domain/types';
import { isPersistenceUnavailableResponse, type ServerApiFailure } from './jobsClient';

export type AdminApiResult<T> = ({ ok: true } & T) | ServerApiFailure;

async function getAdminHeaders(localDevActor?: AdminActorIdentity): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const currentUser = auth.currentUser;
  if (currentUser) {
    try {
      const idToken = await currentUser.getIdToken();
      if (idToken) {
        headers.Authorization = `Bearer ${idToken}`;
      }
    } catch {
      // Server returns authoritative 401 when Bearer token is missing/invalid
    }
  } else if (localDevActor) {
    // Only respected by backend when ADMIN_AUTH_MODE=local_dev (blocked in NODE_ENV=production)
    headers['x-actor-uid'] = localDevActor.uid;
    if (localDevActor.email) headers['x-actor-email'] = localDevActor.email;
    if (localDevActor.displayName) headers['x-actor-name'] = localDevActor.displayName;
    headers['x-actor-email-verified'] = String(Boolean(localDevActor.emailVerified));
  }
  return headers;
}

async function requestAdminJson<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'DELETE';
    body?: unknown;
    localDevActor?: AdminActorIdentity;
  } = {}
): Promise<AdminApiResult<T>> {
  try {
    const headers = await getAdminHeaders(options.localDevActor);
    const res = await fetch(`/api/admin${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const contentType = res.headers.get('content-type');
    let parsed: Record<string, unknown> | null = null;
    if (contentType && contentType.includes('application/json')) {
      try {
        parsed = (await res.json()) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }
    const code = typeof parsed?.code === 'string' ? parsed.code : `HTTP_${res.status}`;
    if (isPersistenceUnavailableResponse(res.status, contentType, code)) {
      return {
        ok: false,
        httpStatus: res.status,
        code: 'PERSISTENCE_REQUIRED',
        messageEn: 'Admin Firestore persistence is not enabled in local preview mode.',
        messageAr: 'قاعدة البيانات الإدارية الدائمة غير مفعلة في وضع المعاينة المحلية.',
        persistenceUnavailable: true,
      };
    }
    if (!res.ok || parsed?.ok === false) {
      return {
        ok: false,
        httpStatus: res.status,
        code,
        messageEn:
          typeof parsed?.messageEn === 'string'
            ? parsed.messageEn
            : `Admin request failed (${res.status}).`,
        messageAr:
          typeof parsed?.messageAr === 'string'
            ? parsed.messageAr
            : `تعذر تنفيذ العملية الإدارية على الخادم (${res.status}).`,
        persistenceUnavailable: false,
      };
    }
    return {
      ok: true,
      ...(parsed as T),
    };
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to reach admin backend server. Please check your connection and try again.',
      messageAr: 'تعذر الاتصال بخادم الإدارة. يرجى التحقق من الاتصال والمحاولة مرة أخرى.',
      persistenceUnavailable: false,
    };
  }
}

export interface ClientFounderOwnershipRecord {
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

export interface ClientFounderTransferRecord {
  id: string;
  fromUid: string;
  fromEmail: string;
  toUid: string;
  toEmail: string;
  status: 'PENDING' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED';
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

export function listProfilesForReviewViaServer(
  params?: {
    type?: 'ALL' | ProfileTargetType;
    status?: 'ALL' | KycStatus;
    search?: string;
    pageSize?: number;
    cursor?: string;
  },
  localDevActor?: AdminActorIdentity
): Promise<
  AdminApiResult<{
    profiles: ReviewableProfileSummary[];
    pendingCount: number;
    nextCursor: string | null;
    hasMore: boolean;
    pageSize: number;
  }>
> {
  const qs = new URLSearchParams();
  if (params?.type) qs.set('type', params.type);
  if (params?.status) qs.set('status', params.status);
  if (params?.search) qs.set('search', params.search);
  if (params?.pageSize) qs.set('pageSize', String(params.pageSize));
  if (params?.cursor) qs.set('cursor', params.cursor);
  const queryStr = qs.toString();
  return requestAdminJson(`/profiles${queryStr ? `?${queryStr}` : ''}`, {
    method: 'GET',
    localDevActor,
  });
}

export function getProfileDetailsViaServer(
  profileId: string,
  localDevActor?: AdminActorIdentity
): Promise<
  AdminApiResult<{
    profile: ReviewableProfileSummary;
    decisions: ProfileReviewRecord[];
    notes: ProfileReviewNote[];
    tasks: KycReviewTask[];
  }>
> {
  return requestAdminJson(`/profiles/${encodeURIComponent(profileId)}`, {
    method: 'GET',
    localDevActor,
  });
}

export interface SignedProfileDocumentUrlResponse {
  profileId: string;
  docKey: string;
  objectPath: string;
  signedUrl: string;
  expiresAt: string;
  ttlSeconds: number;
  legacyUrlResolved?: boolean;
}

export function getProfileDocumentSignedUrlViaServer(
  profileId: string,
  docKey: string,
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<SignedProfileDocumentUrlResponse>> {
  return requestAdminJson(
    `/profiles/${encodeURIComponent(profileId)}/documents/${encodeURIComponent(docKey)}/signed-url`,
    {
      method: 'GET',
      localDevActor,
    }
  );
}

export function decideProfileReviewViaServer(
  payload: {
    profileId: string;
    profileType: 'CUSTOMER' | 'PROVIDER';
    decisionType: 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED';
    reason?: string;
    internalNote?: string;
    requestedFields?: Partial<Record<CorrectionFieldKey, string>>;
    expectedVersion?: number;
    idempotencyKey?: string;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ reviewRecord?: Record<string, unknown>; duplicate?: boolean }>> {
  return requestAdminJson(`/profiles/${encodeURIComponent(payload.profileId)}/decision`, {
    method: 'POST',
    localDevActor,
    body: {
      profileType: payload.profileType,
      decisionType: payload.decisionType,
      reason: payload.reason,
      internalNote: payload.internalNote,
      requestedFields: payload.requestedFields,
      expectedVersion: payload.expectedVersion,
      idempotencyKey: payload.idempotencyKey,
    },
  });
}

export function addProfileNoteViaServer(
  payload: {
    profileId: string;
    profileType: 'CUSTOMER' | 'PROVIDER';
    note: string;
    idempotencyKey?: string;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ reviewNote?: Record<string, unknown>; duplicate?: boolean }>> {
  return requestAdminJson(`/profiles/${encodeURIComponent(payload.profileId)}/notes`, {
    method: 'POST',
    localDevActor,
    body: {
      profileType: payload.profileType,
      note: payload.note,
      idempotencyKey: payload.idempotencyKey,
    },
  });
}

export function assignProfileReviewAdminViaServer(
  payload: {
    targetIdentifier: string;
    reason?: string;
    idempotencyKey?: string;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ assignment?: Record<string, unknown> }>> {
  return requestAdminJson('/roles/assign', {
    method: 'POST',
    localDevActor,
    body: payload,
  });
}

export function revokeProfileReviewAdminViaServer(
  payload: {
    targetUserId: string;
    reason: string;
    idempotencyKey?: string;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ assignment?: Record<string, unknown> }>> {
  return requestAdminJson('/roles/revoke', {
    method: 'POST',
    localDevActor,
    body: {
      targetUserId: payload.targetUserId,
      reason: payload.reason,
      idempotencyKey: payload.idempotencyKey,
    },
  });
}

export function updateAccountStatusViaServer(
  payload: {
    userId: string;
    targetRole: Exclude<UserRole, 'ADMIN'>;
    nextStatus: AccountStatus;
    visibleReason: string;
    internalNote?: string;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ userId: string; accountStatus: AccountStatus }>> {
  return requestAdminJson('/accounts/status', {
    method: 'POST',
    localDevActor,
    body: payload,
  });
}

export function upsertFeeConfigViaServer(
  payload: {
    side: FeeSide;
    scope: FeeResolverScope;
    categoryId?: string | null;
    activityType?: JobActivityType | null;
    amountEgp: number;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ feeConfig?: Record<string, unknown> }>> {
  return requestAdminJson('/fees', {
    method: 'POST',
    localDevActor,
    body: payload,
  });
}

export function updatePlatformSettingsViaServer(
  payload: {
    jobOpenWindowMinutes?: number;
    communicationWindowHours?: number;
    minTopUpEgp?: number;
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ settings?: Record<string, unknown> }>> {
  return requestAdminJson('/settings', {
    method: 'POST',
    localDevActor,
    body: payload,
  });
}

export function adjustWalletViaServer(
  payload: {
    userId: string;
    amountEgp: number;
    reason?: string;
    idempotencyKey: string;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ balance?: Record<string, unknown> }>> {
  return requestAdminJson('/wallet/adjust', {
    method: 'POST',
    localDevActor,
    body: payload,
  });
}

export function runMaintenanceViaServer(
  localDevActor?: AdminActorIdentity
): Promise<
  AdminApiResult<{
    expiredJobsCount: number;
    releasedReservationsCount: number;
    expiredCreditsCount: number;
    reconciliationRequiredCount?: number;
  }>
> {
  return requestAdminJson('/maintenance/run', {
    method: 'POST',
    localDevActor,
    body: {},
  });
}

export function fetchFounderOwnershipFromServer(
  localDevActor?: AdminActorIdentity
): Promise<
  AdminApiResult<{
    initialized: boolean;
    ownership: ClientFounderOwnershipRecord | null;
    pendingTransfer: ClientFounderTransferRecord | null;
  }>
> {
  return requestAdminJson('/ownership/founder', {
    method: 'GET',
    localDevActor,
  });
}

export function bootstrapFounderViaServer(
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ ownership: ClientFounderOwnershipRecord }>> {
  return requestAdminJson('/ownership/founder/bootstrap', {
    method: 'POST',
    localDevActor,
    body: {},
  });
}

export function initiateFounderTransferViaServer(
  payload: {
    targetUid: string;
    reason?: string;
    idempotencyKey: string;
    expiresInHours?: number;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ transfer: ClientFounderTransferRecord; duplicate: boolean }>> {
  return requestAdminJson('/ownership/founder/transfer/initiate', {
    method: 'POST',
    localDevActor,
    body: payload,
  });
}

export function acceptFounderTransferViaServer(
  payload: { transferId: string },
  localDevActor?: AdminActorIdentity
): Promise<
  AdminApiResult<{
    ownership: ClientFounderOwnershipRecord;
    transfer: ClientFounderTransferRecord;
  }>
> {
  return requestAdminJson('/ownership/founder/transfer/accept', {
    method: 'POST',
    localDevActor,
    body: payload,
  });
}

export function cancelFounderTransferViaServer(
  payload: { transferId: string; reason?: string },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ transfer: ClientFounderTransferRecord }>> {
  return requestAdminJson('/ownership/founder/transfer/cancel', {
    method: 'POST',
    localDevActor,
    body: payload,
  });
}
