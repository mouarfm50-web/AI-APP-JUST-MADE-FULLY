import { auth } from './firebase';
import type {
  ActivityType,
  AdminRole,
  KycStatus,
  LedgerEntryType,
  ProviderType,
} from '../domain/types';
import { isPersistenceUnavailableResponse, type ServerApiFailure } from './jobsClient';

export type AccountApiResult<T> = ({ ok: true; data: T }) | ServerApiFailure;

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
}

export interface ClientCloudAccountProfile {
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
        messageEn: 'Server account persistence is disabled in local preview mode.',
        messageAr: 'خدمة الحسابات السحابية غير مفعّلة في وضع المعاينة المحلية.',
        persistenceUnavailable: true,
      };
    }
    if (!res.ok || parsed?.ok === false || !parsed?.data) {
      return {
        ok: false,
        httpStatus: res.status,
        code,
        messageEn:
          typeof parsed?.messageEn === 'string'
            ? parsed.messageEn
            : `Account request failed (${res.status}).`,
        messageAr:
          typeof parsed?.messageAr === 'string'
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
