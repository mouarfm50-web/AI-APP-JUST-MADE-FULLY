import { auth } from './firebase';
import type { JobActivityType, PurchaseCashTier } from '../domain/types';

export interface ServerApiFailure {
  ok: false;
  httpStatus: number;
  code: string;
  messageEn: string;
  messageAr: string;
  persistenceUnavailable: boolean;
  details?: unknown;
}

export type ServerJobResult<T> = ({ ok: true } & T) | ServerApiFailure;

async function getBearerHeaders(): Promise<Record<string, string>> {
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
      // Let backend return authoritative 401 when token acquisition fails
    }
  }
  return headers;
}

export function isJsonContentType(contentType: string | null): boolean {
  return typeof contentType === 'string' && contentType.toLowerCase().includes('application/json');
}

export function isPersistenceUnavailableResponse(
  status: number,
  contentType: string | null,
  code?: string
): boolean {
  if (status === 404 && !isJsonContentType(contentType)) {
    return true;
  }
  if (status === 503 && code === 'PERSISTENCE_REQUIRED') {
    return true;
  }
  return false;
}

export async function parseStrictJsonResponse<T>(res: Response): Promise<ServerJobResult<T>> {
  const contentType = res.headers.get('content-type');
  const hasJsonHeader = isJsonContentType(contentType);
  let body: Record<string, unknown> | null = null;
  if (hasJsonHeader) {
    try {
      const parsed: unknown = await res.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = null;
    }
  }

  const code = typeof body?.code === 'string' ? body.code : `HTTP_${res.status}`;
  if (isPersistenceUnavailableResponse(res.status, contentType, code)) {
    return {
      ok: false,
      httpStatus: res.status,
      code: 'PERSISTENCE_REQUIRED',
      messageEn: 'Server Firestore persistence is disabled in local preview mode.',
      messageAr: 'التخزين الدائم غير مفعّل في وضع المعاينة المحلية.',
      persistenceUnavailable: true,
    };
  }

  // AUD-01: Fail closed if server returned non-JSON (e.g. HTML 200 SPA fallback) or malformed JSON
  if (!hasJsonHeader || !body) {
    return {
      ok: false,
      httpStatus: res.status,
      code: 'INVALID_SERVER_RESPONSE',
      messageEn: `Server returned an unexpected non-JSON response (${res.status}).`,
      messageAr: `أعاد الخادم استجابة غير صالحة غير متوقعة (${res.status}).`,
      persistenceUnavailable: false,
    };
  }

  if (!res.ok || body.ok === false) {
    return {
      ok: false,
      httpStatus: res.status,
      code,
      messageEn:
        typeof body.messageEn === 'string'
          ? body.messageEn
          : `Request failed (${res.status}).`,
      messageAr:
        typeof body.messageAr === 'string'
          ? body.messageAr
          : `تعذر تنفيذ العملية على الخادم (${res.status}).`,
      persistenceUnavailable: false,
      details: body.details,
    };
  }

  return {
    ok: true,
    ...(body as T),
  };
}

export async function saveDraftJobViaServer(payload: {
  draftJobId?: string;
  craftId: string;
  activityType: JobActivityType;
  regionId: string;
  title: string;
  description: string;
  budgetText?: string;
  deliveryFeeEgp?: number | null;
  purchaseCashTier?: PurchaseCashTier | null;
  addressDetails?: string;
  lat?: number;
  lng?: number;
}): Promise<
  ServerJobResult<{
    job: Record<string, unknown> & { id: string; status: 'DRAFT' };
  }>
> {
  try {
    const headers = await getBearerHeaders();
    const res = await fetch('/api/jobs/drafts', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    return await parseStrictJsonResponse(res);
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to reach draft job endpoint. Please check your connection and try again.',
      messageAr: 'تعذر الاتصال بالخادم لحفظ المسودة. يرجى المحاولة مرة أخرى.',
      persistenceUnavailable: false,
    };
  }
}

export async function deleteDraftJobViaServer(
  jobId: string
): Promise<ServerJobResult<{ jobId: string; deleted: boolean }>> {
  try {
    const headers = await getBearerHeaders();
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/draft`, {
      method: 'DELETE',
      headers,
    });
    return await parseStrictJsonResponse(res);
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to reach draft deletion endpoint. Please check your connection and try again.',
      messageAr: 'تعذر الاتصال بالخادم لحذف المسودة. يرجى المحاولة مرة أخرى.',
      persistenceUnavailable: false,
    };
  }
}

export function getCloudPublishFeedback(params: {
  status: string | undefined;
  isAr: boolean;
  isDraft: boolean;
}): { kind: 'success' | 'warning'; text: string } {
  if (params.status === 'EXPIRED') {
    return {
      kind: 'warning',
      text: params.isAr
        ? 'لم يتوفر مقدمو خدمة مؤهلون — انتهى الطلب وفُك الحجز المالي تلقائياً.'
        : params.isDraft
          ? 'No eligible providers found — draft expired and fee hold released automatically.'
          : 'No eligible providers found — job expired and fee hold released automatically.',
    };
  }
  return {
    kind: 'success',
    text: params.isDraft
      ? params.isAr
        ? 'تم نشر المسودة وحجز الرسوم على الخادم بنجاح.'
        : 'Draft published and fee reserved on the server.'
      : params.isAr
        ? 'تم نشر الطلب وحجز الرسوم وتأكيدهما عبر الخادم بنجاح.'
        : 'Job published and Match Fee reserved authoritatively on the server.',
  };
}

export async function publishJobViaServer(payload: {
  draftJobId?: string;
  craftId: string;
  activityType: JobActivityType;
  regionId: string;
  title: string;
  description: string;
  budgetText?: string;
  deliveryFeeEgp?: number | null;
  purchaseCashTier?: PurchaseCashTier | null;
  addressDetails?: string;
  lat?: number;
  lng?: number;
  idempotencyKey: string;
}): Promise<
  ServerJobResult<{
    job: {
      id: string;
      customerId: string;
      craftId: string;
      activityType: JobActivityType;
      regionId: string;
      title: string;
      description: string;
      budgetText?: string;
      deliveryFeeEgp?: number;
      purchaseCashTier?: PurchaseCashTier;
      approximateDistanceMeters?: number;
      lat?: number;
      lng?: number;
      geohash5?: string;
      geohash6?: string;
      status: 'OPEN' | 'MATCHED' | 'EXPIRED';
      customerGrossFee: number;
      providerGrossFee: number;
      openWindowMinutes: number;
      expiresAt: string;
      createdAt: string;
      updatedAt: string;
    };
    duplicate?: boolean;
  }>
> {
  try {
    const headers = await getBearerHeaders();
    const res = await fetch('/api/jobs/publish', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    return await parseStrictJsonResponse(res);
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to reach job publishing server. Please check your connection and try again.',
      messageAr: 'تعذر الاتصال بخادم نشر الطلبات. يرجى التحقق من الاتصال والمحاولة مرة أخرى.',
      persistenceUnavailable: false,
    };
  }
}

export async function cancelJobViaServer(jobId: string): Promise<
  ServerJobResult<{
    jobId: string;
    status: 'EXPIRED';
    releasedAmountEgp: number;
  }>
> {
  try {
    const headers = await getBearerHeaders();
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      headers,
    });
    return await parseStrictJsonResponse(res);
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to reach job cancellation endpoint. Please check your connection and try again.',
      messageAr: 'تعذر الاتصال بخدمة إلغاء الطلب. يرجى التحقق من الاتصال والمحاولة مرة أخرى.',
      persistenceUnavailable: false,
    };
  }
}

export async function acceptJobViaServer(
  jobId: string,
  liveLocation?: { lat: number; lng: number; capturedAtMs?: number } | null
): Promise<
  ServerJobResult<{
    matchId: string;
    jobId: string;
    customerId: string;
    providerId: string;
    customerFee: number;
    providerFee: number;
    communicationWindowHours?: number;
    communicationExpiresAt?: string;
    customerPhoneRevealed?: string;
    providerPhoneRevealed?: string;
  }>
> {
  try {
    const headers = await getBearerHeaders();
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/accept`, {
      method: 'POST',
      headers,
      body: liveLocation
        ? JSON.stringify({
            liveLat: liveLocation.lat,
            liveLng: liveLocation.lng,
            ...(typeof liveLocation.capturedAtMs === 'number' &&
            Number.isFinite(liveLocation.capturedAtMs)
              ? { liveGpsCapturedAtMs: liveLocation.capturedAtMs }
              : {}),
          })
        : undefined,
    });
    return await parseStrictJsonResponse(res);
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to reach job matching endpoint. Please check your connection and try again.',
      messageAr: 'تعذر الاتصال بخدمة قبول الطلب. يرجى التحقق من الاتصال والمحاولة مرة أخرى.',
      persistenceUnavailable: false,
    };
  }
}

export async function fetchMatchMessagesFromServer(
  matchId: string,
  limit = 50
): Promise<
  ServerJobResult<{
    messages: Array<{
      id: string;
      matchId: string;
      senderId: string;
      senderRole: 'CUSTOMER' | 'PROVIDER';
      body: string;
      createdAt: string;
    }>;
    communicationExpiresAt?: string;
  }>
> {
  try {
    const headers = await getBearerHeaders();
    const res = await fetch(
      `/api/jobs/matches/${encodeURIComponent(matchId)}/messages?limit=${encodeURIComponent(String(limit))}`,
      { headers }
    );
    return await parseStrictJsonResponse(res);
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to reach match chat server. Please check your connection and try again.',
      messageAr: 'تعذر الاتصال بخدمة رسائل المحادثة. يرجى التحقق من الاتصال والمحاولة مرة أخرى.',
      persistenceUnavailable: false,
    };
  }
}

export async function sendMatchMessageViaServer(
  matchId: string,
  body: string
): Promise<
  ServerJobResult<{
    message: {
      id: string;
      matchId: string;
      senderId: string;
      senderRole: 'CUSTOMER' | 'PROVIDER';
      body: string;
      createdAt: string;
    };
    communicationExpiresAt?: string;
  }>
> {
  try {
    const headers = await getBearerHeaders();
    const res = await fetch(`/api/jobs/matches/${encodeURIComponent(matchId)}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ body }),
    });
    return await parseStrictJsonResponse(res);
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to send chat message to server. Please check your connection and try again.',
      messageAr: 'تعذر إرسال الرسالة إلى الخادم. يرجى التحقق من الاتصال والمحاولة مرة أخرى.',
      persistenceUnavailable: false,
    };
  }
}

export async function fetchMyJobsFromServer(limit = 25): Promise<
  ServerJobResult<{ jobs: Array<Record<string, unknown> & { id: string }> }>
> {
  try {
    const headers = await getBearerHeaders();
    const res = await fetch(`/api/jobs/mine?limit=${encodeURIComponent(String(limit))}`, {
      headers,
    });
    return await parseStrictJsonResponse(res);
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to reach jobs server. Please check your connection and try again.',
      messageAr: 'تعذر الاتصال بخادم الطلبات. يرجى التحقق من الاتصال والمحاولة مرة أخرى.',
      persistenceUnavailable: false,
    };
  }
}

export async function fetchOpenJobsFromServer(params?: {
  regionId?: string;
  craftId?: string;
  lat?: number;
  lng?: number;
  limit?: number;
}): Promise<
  ServerJobResult<{ jobs: Array<Record<string, unknown> & { id: string }> }>
> {
  try {
    const headers = await getBearerHeaders();
    const qs = new URLSearchParams();
    if (params?.regionId) qs.set('regionId', params.regionId);
    if (params?.craftId) qs.set('craftId', params.craftId);
    if (typeof params?.lat === 'number' && Number.isFinite(params.lat)) {
      qs.set('lat', String(params.lat));
    }
    if (typeof params?.lng === 'number' && Number.isFinite(params.lng)) {
      qs.set('lng', String(params.lng));
    }
    if (params?.limit) qs.set('limit', String(params.limit));
    const queryStr = qs.toString();
    const res = await fetch(`/api/jobs/open${queryStr ? `?${queryStr}` : ''}`, {
      headers,
    });
    return await parseStrictJsonResponse(res);
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to reach open jobs server. Please check your connection and try again.',
      messageAr: 'تعذر الاتصال بخدمة الطلبات المفتوحة. يرجى التحقق من الاتصال والمحاولة مرة أخرى.',
      persistenceUnavailable: false,
    };
  }
}

export async function submitMatchReviewViaServer(payload: {
  matchId: string;
  rating: number;
  comment: string;
}): Promise<
  ServerJobResult<{
    review: {
      id: string;
      matchId: string;
      jobId: string;
      customerId: string;
      providerId: string;
      rating: number;
      comment: string;
      isHidden: boolean;
      createdAt: string;
    };
  }>
> {
  try {
    const headers = await getBearerHeaders();
    const res = await fetch(
      `/api/jobs/matches/${encodeURIComponent(payload.matchId)}/review`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          rating: payload.rating,
          comment: payload.comment,
        }),
      }
    );
    return await parseStrictJsonResponse(res);
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to submit review to server. Please check your connection and try again.',
      messageAr: 'تعذر إرسال التقييم إلى الخادم. يرجى المحاولة مرة أخرى.',
      persistenceUnavailable: false,
    };
  }
}
