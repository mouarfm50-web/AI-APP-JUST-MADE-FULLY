import { auth } from './firebase';
import type {
  AccountStatus,
  ActivityType,
  AdminMessageRecord,
  AdminRegion,
  AdminRole,
  CategoryChangeRequest,
  CategoryRequestType,
  ComplaintCategory,
  ComplaintRecord,
  ComplaintUserRoleContext,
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
} from '../domain/types';
import {
  isJsonContentType,
  isPersistenceUnavailableResponse,
  type ServerApiFailure,
} from './jobsClient';

export type AccountApiResult<T> = ({ ok: true; data: T }) | ServerApiFailure;

export interface ClientPublicMarketplaceConfig {
  settings: PlatformSettings;
  walkingDeliverySettings?: WalkingDeliverySettings;
  feeConfigs: MatchFeeConfig[];
  categories: ServiceCategory[];
  regions: AdminRegion[];
}

export interface ClientIncomingFounderTransfer {
  id: string;
  fromUid: string;
  fromEmail: string;
  toUid: string;
  toEmail: string;
  toDisplayName?: string;
  status: 'PENDING' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED';
  reason: string;
  initiatedAt?: string;
  createdAt?: string;
  expiresAt: string;
}

export interface ClientCloudProviderProfile {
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
  availabilityStatus?: 'ONLINE' | 'OFFLINE';
  kycStatus: KycStatus;
  kycRejectionReason: string | null;
  reviewRound: number;
  reviewVersion: number;
  nationalIdFrontUrl: string;
  nationalIdBackUrl: string;
  storefrontPhotoUrl: string | null;
  completedMatchesCount?: number;
  ratingCount?: number;
  ratingAverage?: number;
}

export interface ClientCloudAccountProfile {
  uid: string;
  email: string;
  displayName: string;
  phone: string;
  regionId: string;
  defaultAddress?: string | null;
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
  canBootstrapFounder?: boolean;
  createdAt: string;
  updatedAt: string;
  providerProfile: ClientCloudProviderProfile | null;
  wallet: {
    bookBalance: number;
    reservedBalance: number;
    availableBalance: number;
  };
}

export interface ClientCloudLedgerEntry {
  id: string;
  userId: string;
  entryType: LedgerEntryType;
  amountEgp: number;
  noteAr: string;
  noteEn: string;
  idempotencyKey?: string;
  createdAt: string;
}

export interface ClientCloudAccountState {
  account: ClientCloudAccountProfile;
  ledgers: ClientCloudLedgerEntry[];
  reservations: Array<Record<string, unknown> & { id: string }>;
  jobs: Array<Record<string, unknown> & { id: string }>;
  matches: Array<Record<string, unknown> & { id: string }>;
  chatMessages?: Array<Record<string, unknown> & { id: string }>;
  promotions: Array<Record<string, unknown> & { id: string }>;
  incomingFounderTransfer?: ClientIncomingFounderTransfer | null;
  marketplaceConfig?: ClientPublicMarketplaceConfig;
  categoryRequests?: CategoryChangeRequest[];
  reclassificationRequests?: ProviderReclassificationRequest[];
  providerServices?: ProviderServiceListing[];
  reviews?: Array<Record<string, unknown> & { id: string }>;
  kycTasks?: KycReviewTask[];
}

async function getBearerHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const currentUser = auth.currentUser;
  if (currentUser) {
    try {
      const token = await currentUser.getIdToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // Server returns authoritative 401
    }
  }
  return headers;
}

async function requestMeJson<T>(
  path: string,
  options: { method?: 'GET' | 'POST' | 'PATCH'; body?: unknown } = {}
): Promise<AccountApiResult<T>> {
  try {
    const headers = await getBearerHeaders();
    const res = await fetch(`/api/me${path}`, {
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
        messageEn: 'Server account persistence is disabled in local preview mode.',
        messageAr: 'خدمة الحسابات السحابية غير مفعّلة في وضع المعاينة المحلية.',
        persistenceUnavailable: true,
      };
    }
    // AUD-01: Fail closed on HTML 200 SPA fallback or malformed non-JSON responses
    if (!hasJsonHeader || !parsed) {
      return {
        ok: false,
        httpStatus: res.status,
        code: 'INVALID_SERVER_RESPONSE',
        messageEn: `Account server returned a non-JSON response (${res.status}).`,
        messageAr: `أعاد خادم الحسابات استجابة غير صالحة (${res.status}).`,
        persistenceUnavailable: false,
      };
    }
    if (!res.ok || parsed.ok === false || !parsed.data) {
      return {
        ok: false,
        httpStatus: res.status,
        code,
        messageEn:
          typeof parsed.messageEn === 'string'
            ? parsed.messageEn
            : `Account request failed (${res.status}).`,
        messageAr:
          typeof parsed.messageAr === 'string'
            ? parsed.messageAr
            : `تعذر تنفيذ العملية على الخادم (${res.status}).`,
        persistenceUnavailable: false,
      };
    }
    return {
      ok: true,
      data: parsed.data as T,
    };
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to reach account service. Please check your connection and try again.',
      messageAr: 'تعذر الاتصال بالخادم لحفظ التغييرات. يرجى التحقق من الاتصال والمحاولة مرة أخرى.',
      persistenceUnavailable: false,
    };
  }
}

export function bootstrapMeViaServer(
  displayName?: string
): Promise<AccountApiResult<ClientCloudAccountProfile>> {
  return requestMeJson('/bootstrap', {
    method: 'POST',
    body: displayName ? { displayName } : {},
  });
}

export function fetchMeStateFromServer(): Promise<AccountApiResult<ClientCloudAccountState>> {
  return requestMeJson('/state', { method: 'GET' });
}

export function updateCustomerProfileViaServer(payload: {
  displayName?: string;
  phone?: string;
  regionId?: string;
  defaultAddress?: string | null;
}): Promise<AccountApiResult<ClientCloudAccountProfile>> {
  return requestMeJson('/profile', {
    method: 'PATCH',
    body: payload,
  });
}

export function activateProviderViaServer(payload: {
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
}): Promise<AccountApiResult<ClientCloudAccountProfile>> {
  return requestMeJson('/provider/activate', {
    method: 'POST',
    body: payload,
  });
}

export function updateProviderAvailabilityViaServer(
  isAvailable: boolean
): Promise<AccountApiResult<ClientCloudAccountProfile>> {
  return requestMeJson('/provider/availability', {
    method: 'PATCH',
    body: { isAvailable },
  });
}

export function updateProviderProfileViaServer(payload: {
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
}): Promise<AccountApiResult<ClientCloudAccountProfile>> {
  return requestMeJson('/provider/profile', {
    method: 'POST',
    body: payload,
  });
}

export interface ClientSignedKycDocumentUrl {
  profileId: string;
  docKey: string;
  objectPath: string;
  signedUrl: string;
  expiresAt: string;
  ttlSeconds: number;
  legacyUrlResolved?: boolean;
}

export function getMyKycDocumentSignedUrlViaServer(
  docKey: string
): Promise<AccountApiResult<ClientSignedKycDocumentUrl>> {
  return requestMeJson(`/kyc-documents/${encodeURIComponent(docKey)}/signed-url`, {
    method: 'GET',
  });
}

export async function fetchPublicMarketplaceConfig(): Promise<
  AccountApiResult<ClientPublicMarketplaceConfig>
> {
  try {
    const res = await fetch('/api/marketplace/config', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    const contentType = res.headers.get('content-type');
    if (!isJsonContentType(contentType)) {
      return {
        ok: false,
        httpStatus: res.status,
        code: 'INVALID_SERVER_RESPONSE',
        messageEn: 'Marketplace config endpoint returned non-JSON response.',
        messageAr: 'أعاد خادم إعدادات المنصة استجابة غير صالحة.',
        persistenceUnavailable: false,
      };
    }
    const parsed = (await res.json()) as Record<string, unknown>;
    if (!res.ok || parsed.ok === false || !parsed.data) {
      return {
        ok: false,
        httpStatus: res.status,
        code: typeof parsed.code === 'string' ? parsed.code : `HTTP_${res.status}`,
        messageEn:
          typeof parsed.messageEn === 'string'
            ? parsed.messageEn
            : 'Unable to load marketplace config.',
        messageAr:
          typeof parsed.messageAr === 'string'
            ? parsed.messageAr
            : 'تعذر تحميل إعدادات المنصة.',
        persistenceUnavailable: false,
      };
    }
    return {
      ok: true,
      data: parsed.data as ClientPublicMarketplaceConfig,
    };
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to reach marketplace config endpoint.',
      messageAr: 'تعذر الاتصال بخادم إعدادات المنصة.',
      persistenceUnavailable: false,
    };
  }
}

export function submitCategoryRequestViaServer(payload: {
  requestType: CategoryRequestType;
  targetCategoryId: string;
  retainOldPrimaryAsSecondary?: boolean;
  reconciliationPlan?: Array<{
    serviceId: string;
    action: 'REMAP' | 'WITHDRAW';
    newCategoryId?: string;
  }>;
  reason: string;
}): Promise<AccountApiResult<{ request: CategoryChangeRequest }>> {
  return requestMeJson('/category-requests', {
    method: 'POST',
    body: payload,
  });
}

export function toggleServiceListingViaServer(payload: {
  serviceId: string;
  isActive: boolean;
  titleAr?: string;
  titleEn?: string;
  categoryId?: string;
  activityType?: 'SERVICES' | 'PRODUCTS_AND_GOODS';
}): Promise<AccountApiResult<{ service: ProviderServiceListing }>> {
  return requestMeJson(`/services/${encodeURIComponent(payload.serviceId)}`, {
    method: 'PATCH',
    body: {
      isActive: payload.isActive,
      titleAr: payload.titleAr,
      titleEn: payload.titleEn,
      categoryId: payload.categoryId,
      activityType: payload.activityType,
    },
  });
}

export function submitReclassificationViaServer(payload: {
  targetProviderType: ProviderType;
  targetActivityType: ActivityType;
  reason: string;
  storefrontPhotoUrl?: string;
}): Promise<AccountApiResult<{ request: ProviderReclassificationRequest }>> {
  return requestMeJson('/reclassifications', {
    method: 'POST',
    body: payload,
  });
}

export function respondReclassificationViaServer(payload: {
  requestId: string;
  accept: boolean;
  storefrontPhotoUrl?: string;
}): Promise<AccountApiResult<{ request: ProviderReclassificationRequest }>> {
  return requestMeJson(`/reclassifications/${encodeURIComponent(payload.requestId)}/respond`, {
    method: 'POST',
    body: {
      accept: payload.accept,
      storefrontPhotoUrl: payload.storefrontPhotoUrl,
    },
  });
}

export function fetchMyAdminMessagesFromServer(): Promise<
  AccountApiResult<{ messages: AdminMessageRecord[]; unreadCount: number }>
> {
  return requestMeJson('/admin-messages', { method: 'GET' });
}

export function markAdminMessageReadViaServer(
  messageId: string
): Promise<AccountApiResult<{ message: AdminMessageRecord }>> {
  return requestMeJson(`/admin-messages/${encodeURIComponent(messageId)}/read`, {
    method: 'POST',
  });
}

export function markAllAdminMessagesReadViaServer(): Promise<
  AccountApiResult<{ updatedCount: number }>
> {
  return requestMeJson('/admin-messages/mark-all-read', {
    method: 'POST',
  });
}

export function fetchMyComplaintsFromServer(): Promise<
  AccountApiResult<{ complaints: ComplaintRecord[] }>
> {
  return requestMeJson('/complaints', { method: 'GET' });
}

export function submitComplaintViaServer(payload: {
  category: ComplaintCategory;
  relatedJobId?: string | null;
  subject: string;
  message: string;
  userRoleContext?: ComplaintUserRoleContext;
}): Promise<AccountApiResult<{ complaint: ComplaintRecord }>> {
  return requestMeJson('/complaints', {
    method: 'POST',
    body: payload,
  });
}
