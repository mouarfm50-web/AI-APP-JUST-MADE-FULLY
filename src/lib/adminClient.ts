import { auth } from './firebase';
import type {
  AdminActorIdentity,
  AssignableAccountSummary,
  ReviewableProfileSummary,
} from '../domain/profileReview';
import type {
  AccountStatus,
  ActivityType,
  AdminMessageRecord,
  AdminRoleAssignment,
  AdminRoleHistoryEntry,
  CategoryChangeRequest,
  CategoryReferenceReport,
  ComplaintRecord,
  ComplaintStatus,
  CorrectionFieldKey,
  FeeResolverScope,
  FeeSide,
  JobActivityType,
  KycReviewTask,
  KycStatus,
  Locale,
  PlatformSettings,
  ProfileReviewNote,
  ProfileReviewRecord,
  ProfileTargetType,
  PromotionAudience,
  PromotionTargetRole,
  ProviderReclassificationRequest,
  ProviderType,
  ServiceCategory,
  UserRole,
  WalkingDeliverySettings,
} from '../domain/types';
import type { WalkingDeliverySettingsPatch } from '../domain/walkingDelivery';
import {
  isJsonContentType,
  isPersistenceUnavailableResponse,
  type ServerApiFailure,
} from './jobsClient';
import { isSessionActiveFor, type SessionGuardState } from './clientSessionGuard';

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
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    body?: unknown;
    idempotencyKey?: string;
    localDevActor?: AdminActorIdentity;
  } = {}
): Promise<AdminApiResult<T>> {
  try {
    const headers = await getAdminHeaders(options.localDevActor);
    if (options.idempotencyKey && options.idempotencyKey.trim()) {
      headers['X-Idempotency-Key'] = options.idempotencyKey.trim();
    }
    const res = await fetch(`/api/admin${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const contentType = res.headers.get('content-type');
    const hasJsonHeader = isJsonContentType(contentType);
    let parsed: Record<string, unknown> | null = null;
    if (hasJsonHeader) {
      try {
        const raw: unknown = await res.json();
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          parsed = raw as Record<string, unknown>;
        }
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
    // AUD-01: Fail closed if server returned non-JSON (e.g., HTML 200 SPA fallback) or malformed JSON
    if (!hasJsonHeader || !parsed) {
      return {
        ok: false,
        httpStatus: res.status,
        code: 'INVALID_SERVER_RESPONSE',
        messageEn: `Admin server returned a non-JSON response (${res.status}).`,
        messageAr: `أعاد خادم الإدارة استجابة غير صالحة (${res.status}).`,
        persistenceUnavailable: false,
      };
    }
    if (!res.ok || parsed.ok === false) {
      return {
        ok: false,
        httpStatus: res.status,
        code,
        messageEn:
          typeof parsed.messageEn === 'string'
            ? parsed.messageEn
            : `Admin request failed (${res.status}).`,
        messageAr:
          typeof parsed.messageAr === 'string'
            ? parsed.messageAr
            : `تعذر تنفيذ العملية الإدارية على الخادم (${res.status}).`,
        persistenceUnavailable: false,
        details: parsed.details,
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

export function deleteFeeConfigViaServer(
  feeId: string,
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ deleted: boolean; feeId: string }>> {
  return requestAdminJson(`/fees/${encodeURIComponent(feeId)}`, {
    method: 'DELETE',
    localDevActor,
  });
}

export function resetFeeExceptionsViaServer(
  payload: {
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
    defaultCommercialFeeEgp?: number;
  },
  localDevActor?: AdminActorIdentity
): Promise<
  AdminApiResult<{
    resetCount: number;
    settings: PlatformSettings;
    feeConfigs: ClientAdminFeeConfig[];
  }>
> {
  return requestAdminJson('/fees/reset-exceptions', {
    method: 'POST',
    localDevActor,
    body: payload,
  });
}

export function updatePlatformSettingsViaServer(
  payload: {
    jobOpenWindowMinutes?: number;
    maxOpenWindowMinutes?: number;
    communicationWindowHours?: number;
    minTopUpEgp?: number;
    defaultCustomerFeeEgp?: number;
    defaultProviderFeeEgp?: number;
    defaultCommercialFeeEgp?: number;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ settings?: Record<string, unknown> }>> {
  return requestAdminJson('/settings', {
    method: 'POST',
    localDevActor,
    body: payload,
  });
}

export function fetchWalkingDeliverySettingsFromServer(
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ settings: WalkingDeliverySettings }>> {
  return requestAdminJson('/walking-delivery-settings', {
    method: 'GET',
    localDevActor,
  });
}

export function updateWalkingDeliverySettingsViaServer(
  payload: WalkingDeliverySettingsPatch,
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ updated: boolean; settings: WalkingDeliverySettings }>> {
  return requestAdminJson('/walking-delivery-settings', {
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

export function fetchIncomingFounderTransferFromServer(
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ transfer: ClientFounderTransferRecord | null }>> {
  return requestAdminJson('/ownership/founder/pending', {
    method: 'GET',
    localDevActor,
  });
}

// =============================================================================
// AUD-03: Server-Authoritative Admin Roles & Assignable Account Search
// =============================================================================

export function fetchAdminRolesFromServer(
  localDevActor?: AdminActorIdentity
): Promise<
  AdminApiResult<{
    activeAssignments: AdminRoleAssignment[];
    allAssignments: AdminRoleAssignment[];
    history: AdminRoleHistoryEntry[];
  }>
> {
  return requestAdminJson('/roles', {
    method: 'GET',
    localDevActor,
  });
}

export function searchAssignableAdminAccountsFromServer(
  query: string,
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ accounts: AssignableAccountSummary[] }>> {
  return requestAdminJson(`/roles/search?q=${encodeURIComponent(query)}`, {
    method: 'GET',
    localDevActor,
  });
}

// =============================================================================
// AUD-02 & AUD-08: Server-Authoritative Admin READ & Financial/Ops Endpoints
// =============================================================================

export interface ClientAdminAccountSummary {
  uid: string;
  displayName: string;
  email: string;
  phone: string;
  role: 'CUSTOMER' | 'PROVIDER' | 'ADMIN';
  accountStatus: AccountStatus;
  kycStatus: string;
  profileReviewStatus: string;
  suspensionReasonVisible: string | null;
  providerType?: ProviderType;
  activityType?: ActivityType;
  primaryCategoryId?: string;
  secondaryCategoryIds?: string[];
  workRegionIds?: string[];
  isAvailable?: boolean;
  wallet: {
    bookBalance: number;
    reservedBalance: number;
    availableBalance: number;
  };
  createdAt: string;
  updatedAt: string;
}

export interface ClientAdminPaymentGatewayConfig {
  cardEnabled: boolean;
  walletEnabled: boolean;
  minTopUpEgp: number;
  maxTopUpEgp: number;
  sandboxNoticeEn: string;
  sandboxNoticeAr: string;
  updatedAt: string;
  updatedBy: string;
}

export interface ClientAdminOverview {
  settings: {
    jobOpenWindowMinutes: number;
    maxOpenWindowMinutes?: number;
    communicationWindowHours: number;
    minTopUpEgp: number;
    defaultCustomerFeeEgp: number;
    defaultProviderFeeEgp: number;
    defaultCommercialFeeEgp?: number;
    updatedAt: string;
    updatedBy: string;
  };
  paymentConfig: ClientAdminPaymentGatewayConfig;
  paymentRuntimeStatus: Record<string, unknown>;
  counts: {
    accounts: number;
    openJobs: number;
    completedMatches: number;
    suspendedAccounts: number;
    activePromotions: number;
    openShortfalls: number;
    pendingCategoryRequests: number;
    pendingReclassifications: number;
  };
}

export interface ClientAdminFeeConfig {
  id: string;
  side: FeeSide;
  scope: FeeResolverScope;
  categoryId: string | null;
  activityType: JobActivityType | null;
  amountEgp: number;
  updatedAt: string;
  updatedBy: string;
}

export interface ClientAdminAuditLog {
  id: string;
  actorId: string;
  action: string;
  targetType: string;
  targetId: string;
  summary: string;
  createdAt: string;
}

export interface ClientAdminShortfall {
  paymentId: string;
  userId: string;
  status: 'OPEN_SHORTFALL' | 'PARTIALLY_RECOVERED' | 'RECOVERED';
  originalAmountEgp: number;
  reversedAmountEgp: number;
  recoveredAmountEgp: number;
  outstandingAmountEgp: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface ClientAdminReview {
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

export function fetchAdminOverviewFromServer(
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<ClientAdminOverview>> {
  return requestAdminJson('/overview', { method: 'GET', localDevActor });
}

export function fetchAdminAccountsFromServer(
  params?: { role?: string; status?: string; search?: string; limit?: number },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ accounts: ClientAdminAccountSummary[] }>> {
  const qs = new URLSearchParams();
  if (params?.role) qs.set('role', params.role);
  if (params?.status) qs.set('status', params.status);
  if (params?.search) qs.set('search', params.search);
  if (params?.limit) qs.set('limit', String(params.limit));
  const queryStr = qs.toString();
  return requestAdminJson(`/accounts${queryStr ? `?${queryStr}` : ''}`, {
    method: 'GET',
    localDevActor,
  });
}

export function fetchAdminFeeConfigsFromServer(
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ feeConfigs: ClientAdminFeeConfig[] }>> {
  return requestAdminJson('/fees', { method: 'GET', localDevActor });
}

export function fetchAdminAuditLogsFromServer(
  limit = 60,
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ auditLogs: ClientAdminAuditLog[] }>> {
  return requestAdminJson(`/audit-logs?limit=${encodeURIComponent(String(limit))}`, {
    method: 'GET',
    localDevActor,
  });
}

export function fetchAdminPromotionsFromServer(
  params?: { targetUserId?: string; status?: string; limit?: number },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ promotions: ClientPersistedPromotion[] }>> {
  const qs = new URLSearchParams();
  if (params?.targetUserId) qs.set('targetUserId', params.targetUserId);
  if (params?.status) qs.set('status', params.status);
  if (params?.limit) qs.set('limit', String(params.limit));
  const queryStr = qs.toString();
  return requestAdminJson(`/promotions${queryStr ? `?${queryStr}` : ''}`, {
    method: 'GET',
    localDevActor,
  });
}

export function fetchAdminShortfallsFromServer(
  limit = 50,
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ shortfalls: ClientAdminShortfall[] }>> {
  return requestAdminJson(`/shortfalls?limit=${encodeURIComponent(String(limit))}`, {
    method: 'GET',
    localDevActor,
  });
}

export function fetchAdminCategoriesFromServer(
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ categories: ServiceCategory[] }>> {
  return requestAdminJson('/categories', { method: 'GET', localDevActor });
}

export function fetchAdminCategoryRequestsFromServer(
  limit = 50,
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ requests: CategoryChangeRequest[] }>> {
  return requestAdminJson(`/category-requests?limit=${encodeURIComponent(String(limit))}`, {
    method: 'GET',
    localDevActor,
  });
}

export function fetchAdminReclassificationsFromServer(
  limit = 50,
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ requests: ProviderReclassificationRequest[] }>> {
  return requestAdminJson(`/reclassifications?limit=${encodeURIComponent(String(limit))}`, {
    method: 'GET',
    localDevActor,
  });
}

export function fetchAdminReviewsFromServer(
  limit = 50,
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ reviews: ClientAdminReview[] }>> {
  return requestAdminJson(`/reviews?limit=${encodeURIComponent(String(limit))}`, {
    method: 'GET',
    localDevActor,
  });
}

export function createCategoryViaServer(
  payload: {
    id?: string;
    nameAr: string;
    nameEn?: string;
    parentId?: string | null;
    activityApplicability: ActivityType;
    openWindowMinutes?: number | null;
    noticeAr?: string | null;
    noticeEn?: string | null;
    isActive?: boolean;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ category: ServiceCategory }>> {
  return requestAdminJson('/categories', {
    method: 'POST',
    localDevActor,
    body: payload,
  });
}

export function updateCategoryConfigViaServer(
  payload: {
    categoryId: string;
    nameAr?: string;
    nameEn?: string;
    parentId?: string | null;
    activityApplicability?: ActivityType;
    isActive?: boolean;
    openWindowMinutes?: number | null;
    noticeAr?: string | null;
    noticeEn?: string | null;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ category: ServiceCategory }>> {
  return requestAdminJson(`/categories/${encodeURIComponent(payload.categoryId)}`, {
    method: 'PATCH',
    localDevActor,
    body: {
      nameAr: payload.nameAr,
      nameEn: payload.nameEn,
      parentId: payload.parentId,
      activityApplicability: payload.activityApplicability,
      isActive: payload.isActive,
      openWindowMinutes: payload.openWindowMinutes,
      noticeAr: payload.noticeAr,
      noticeEn: payload.noticeEn,
    },
  });
}

export function inspectCategoryReferencesViaServer(
  categoryId: string,
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ categoryId: string; references: CategoryReferenceReport }>> {
  return requestAdminJson(`/categories/${encodeURIComponent(categoryId)}/references`, {
    method: 'GET',
    localDevActor,
  });
}

export function deleteOrDeactivateCategoryViaServer(
  payload: { categoryId: string; mode?: 'DELETE' | 'DEACTIVATE' },
  localDevActor?: AdminActorIdentity
): Promise<
  AdminApiResult<{
    action: 'DELETED' | 'DEACTIVATED';
    categoryId: string;
    category?: ServiceCategory;
    references: CategoryReferenceReport;
  }>
> {
  const mode = payload.mode === 'DEACTIVATE' ? 'DEACTIVATE' : 'DELETE';
  return requestAdminJson(
    `/categories/${encodeURIComponent(payload.categoryId)}?mode=${mode}`,
    {
      method: 'DELETE',
      localDevActor,
      body: { mode },
    }
  );
}

export function reactivateCategoryViaServer(
  categoryId: string,
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ category: ServiceCategory }>> {
  return requestAdminJson(`/categories/${encodeURIComponent(categoryId)}/reactivate`, {
    method: 'POST',
    localDevActor,
    body: {},
  });
}

export function decideCategoryRequestViaServer(
  payload: { requestId: string; approve: boolean; adminNote?: string },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ request: CategoryChangeRequest }>> {
  return requestAdminJson(`/category-requests/${encodeURIComponent(payload.requestId)}/decision`, {
    method: 'POST',
    localDevActor,
    body: { approve: payload.approve, adminNote: payload.adminNote },
  });
}

export function initiateReclassificationViaServer(
  payload: {
    providerId: string;
    targetProviderType: ProviderType;
    targetActivityType: ActivityType;
    reason: string;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ request: ProviderReclassificationRequest }>> {
  return requestAdminJson('/reclassifications/initiate', {
    method: 'POST',
    localDevActor,
    body: payload,
  });
}

export function decideReclassificationViaServer(
  payload: { requestId: string; approve: boolean; adminNote?: string },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ request: ProviderReclassificationRequest }>> {
  return requestAdminJson(`/reclassifications/${encodeURIComponent(payload.requestId)}/decision`, {
    method: 'POST',
    localDevActor,
    body: { approve: payload.approve, adminNote: payload.adminNote },
  });
}

export function toggleReviewVisibilityViaServer(
  payload: { reviewId: string; hide: boolean; moderationNote?: string },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<{ review: ClientAdminReview }>> {
  return requestAdminJson(`/reviews/${encodeURIComponent(payload.reviewId)}/visibility`, {
    method: 'POST',
    localDevActor,
    body: { hide: payload.hide, moderationNote: payload.moderationNote },
  });
}

export function createLedgerEntryViaServer(
  payload: {
    userId: string;
    amountEgp: number;
    entryType: 'TOP_UP' | 'ADMIN_ADJUSTMENT' | 'TECHNICAL_REFUND';
    note?: string;
    idempotencyKey: string;
  },
  localDevActor?: AdminActorIdentity
): Promise<
  AdminApiResult<{
    ledgerEntryId: string;
    entryType: string;
    duplicate: boolean;
    bookBalance?: number;
    reservedBalance?: number;
    availableBalance?: number;
  }>
> {
  return requestAdminJson('/ledger/entry', {
    method: 'POST',
    idempotencyKey: payload.idempotencyKey,
    localDevActor,
    body: payload,
  });
}

export function fetchAdminPaymentConfigFromServer(
  localDevActor?: AdminActorIdentity
): Promise<
  AdminApiResult<{
    config: ClientAdminPaymentGatewayConfig;
    runtimeStatus: Record<string, unknown>;
  }>
> {
  return requestAdminJson('/payments/config', { method: 'GET', localDevActor });
}

export function updateAdminPaymentConfigViaServer(
  patch: Partial<{
    cardEnabled: boolean;
    walletEnabled: boolean;
    minTopUpEgp: number;
    maxTopUpEgp: number;
    sandboxNoticeEn: string;
    sandboxNoticeAr: string;
  }>,
  localDevActor?: AdminActorIdentity
): Promise<
  AdminApiResult<{
    allowed: boolean;
    config: ClientAdminPaymentGatewayConfig;
    runtimeStatus: Record<string, unknown>;
  }>
> {
  return requestAdminJson('/payments/config', {
    method: 'POST',
    localDevActor,
    body: patch,
  });
}

export function reconcileReversalShortfallViaServer(
  payload: {
    paymentId: string;
    recoveryAmountEgp: number;
    recoverySource: 'WALLET_DEBIT' | 'EXTERNAL_SETTLEMENT';
    note?: string;
    idempotencyKey: string;
  },
  localDevActor?: AdminActorIdentity
): Promise<AdminApiResult<Record<string, unknown>>> {
  return requestAdminJson(
    `/reversals/shortfalls/${encodeURIComponent(payload.paymentId)}/reconcile`,
    {
      method: 'POST',
      idempotencyKey: payload.idempotencyKey,
      localDevActor,
      body: {
        recoveryAmountEgp: payload.recoveryAmountEgp,
        recoverySource: payload.recoverySource,
        note: payload.note,
        idempotencyKey: payload.idempotencyKey,
      },
    }
  );
}

// =============================================================================
// Temporary Free-Match Gift Credits ONLY (Zero Coupon Codes, Zero FIXED_EGP)
// =============================================================================

export interface ClientPersistedPromotion {
  id: string;
  targetRole: PromotionTargetRole;
  targetUserId: string;
  discountType: 'FREE_MATCH';
  titleAr: string;
  titleEn: string;
  note: string | null;
  grantGroupId: string | null;
  status: 'ACTIVE' | 'USED' | 'EXPIRED';
  validFrom: string;
  validTo: string;
  usedAt: string | null;
  usedOnMatchId: string | null;
  createdAt: string;
  updatedAt: string;
}

export function grantAdminPromotion(
  payload: {
    targetUserId: string;
    audience: PromotionAudience;
    quantity?: number;
    validFrom?: string;
    validTo?: string;
    validDays?: number;
    note?: string;
    titleAr?: string;
    titleEn?: string;
    idempotencyKey?: string;
  },
  localDevActor?: AdminActorIdentity
): Promise<
  AdminApiResult<{
    duplicate: boolean;
    grantGroupId: string;
    grantedCount: number;
    promotions: ClientPersistedPromotion[];
    promotion: ClientPersistedPromotion;
  }>
> {
  const idemKey =
    payload.idempotencyKey && payload.idempotencyKey.trim().length >= 3
      ? payload.idempotencyKey.trim()
      : `promo_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return requestAdminJson('/promotions', {
    method: 'POST',
    idempotencyKey: idemKey,
    localDevActor,
    body: {
      targetUserId: payload.targetUserId,
      audience: payload.audience,
      quantity: payload.quantity ?? 1,
      validFrom: payload.validFrom,
      validTo: payload.validTo,
      validDays: payload.validDays,
      note: payload.note,
      titleAr: payload.titleAr,
      titleEn: payload.titleEn,
      idempotencyKey: idemKey,
    },
  });
}

export async function executeCloudSinglePromoGrant(params: {
  payload: {
    userId: string;
    audience: PromotionAudience;
    quantity?: number;
    validFrom?: string;
    validTo?: string;
    validDays?: number;
    note?: string;
    titleAr?: string;
    titleEn?: string;
    idempotencyKey?: string;
  };
  locale: Locale;
  sessionRefs: SessionGuardState;
  reqSessionGen: number;
  reqUid: string;
  grantFn?: typeof grantAdminPromotion;
  onSuccess: (srv: {
    duplicate: boolean;
    grantGroupId: string;
    grantedCount: number;
    promotions: ClientPersistedPromotion[];
    promotion: ClientPersistedPromotion;
  }) => void;
  onError: (message: string) => void;
}): Promise<boolean> {
  const isAr = params.locale === 'ar';
  const invoke = params.grantFn ?? grantAdminPromotion;
  const srv = await invoke({
    targetUserId: params.payload.userId,
    audience: params.payload.audience,
    quantity: params.payload.quantity ?? 1,
    validFrom: params.payload.validFrom,
    validTo: params.payload.validTo,
    validDays: params.payload.validDays,
    note: params.payload.note,
    titleAr: params.payload.titleAr,
    titleEn: params.payload.titleEn,
    idempotencyKey: params.payload.idempotencyKey,
  });
  if (!isSessionActiveFor(params.sessionRefs, params.reqSessionGen, params.reqUid)) {
    return false;
  }
  if (!srv.ok) {
    params.onError(isAr ? srv.messageAr : srv.messageEn);
    return false;
  }
  params.onSuccess({
    duplicate: srv.duplicate,
    grantGroupId: srv.grantGroupId,
    grantedCount: srv.grantedCount,
    promotions: srv.promotions,
    promotion: srv.promotion,
  });
  return true;
}

export function fetchAdminComplaintsFromServer(params?: {
  status?: ComplaintStatus | 'ALL';
  limit?: number;
}): Promise<
  AdminApiResult<{
    complaints: ComplaintRecord[];
    openCount: number;
    totalCount: number;
  }>
> {
  const qs = new URLSearchParams();
  if (params?.status) qs.set('status', params.status);
  if (typeof params?.limit === 'number') qs.set('limit', String(params.limit));
  const query = qs.toString();
  return requestAdminJson(`/complaints${query ? `?${query}` : ''}`, {
    method: 'GET',
  });
}

export function replyAdminComplaintViaServer(payload: {
  complaintId: string;
  reply?: string;
  status?: Exclude<ComplaintStatus, 'OPEN'>;
}): Promise<
  AdminApiResult<{
    complaint: ComplaintRecord;
    createdAdminMessage: AdminMessageRecord | null;
  }>
> {
  return requestAdminJson(`/complaints/${encodeURIComponent(payload.complaintId)}/reply`, {
    method: 'POST',
    body: {
      ...(payload.reply !== undefined ? { reply: payload.reply } : {}),
      ...(payload.status !== undefined ? { status: payload.status } : {}),
    },
  });
}

