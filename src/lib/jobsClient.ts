import { auth } from './firebase';
import type { JobActivityType } from '../domain/types';

export interface ServerApiFailure {
  ok: false;
  httpStatus: number;
  code: string;
  messageEn: string;
  messageAr: string;
  persistenceUnavailable: boolean;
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

export function isPersistenceUnavailableResponse(
  status: number,
  contentType: string | null,
  code?: string
): boolean {
  if (status === 404 && (!contentType || !contentType.includes('application/json'))) {
    // Express/Vite preview fallback returned SPA HTML when /api/jobs router is not mounted
    return true;
  }
  if (status === 503 && code === 'PERSISTENCE_REQUIRED') {
    return true;
  }
  return false;
}

async function parseJsonApiResponse<T>(res: Response): Promise<ServerJobResult<T>> {
  const contentType = res.headers.get('content-type');
  let body: Record<string, unknown> | null = null;
  if (contentType && contentType.includes('application/json')) {
    try {
      body = (await res.json()) as Record<string, unknown>;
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

  if (!res.ok || body?.ok === false) {
    return {
      ok: false,
      httpStatus: res.status,
      code,
      messageEn:
        typeof body?.messageEn === 'string'
          ? body.messageEn
          : `Request failed (${res.status}).`,
      messageAr:
        typeof body?.messageAr === 'string'
          ? body.messageAr
          : `تعذر تنفيذ العملية على الخادم (${res.status}).`,
      persistenceUnavailable: false,
    };
  }

  return {
    ok: true,
    ...(body as T),
  };
}

export async function publishJobViaServer(payload: {
  craftId: string;
  activityType: JobActivityType;
  regionId: string;
  title: string;
  description: string;
  budgetText?: string;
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
    return await parseJsonApiResponse(res);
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
    return await parseJsonApiResponse(res);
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

export async function acceptJobViaServer(jobId: string): Promise<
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
    });
    return await parseJsonApiResponse(res);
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
    return await parseJsonApiResponse(res);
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
    return await parseJsonApiResponse(res);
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
    return await parseJsonApiResponse(res);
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
  limit?: number;
}): Promise<
  ServerJobResult<{ jobs: Array<Record<string, unknown> & { id: string }> }>
> {
  try {
    const headers = await getBearerHeaders();
    const qs = new URLSearchParams();
    if (params?.regionId) qs.set('regionId', params.regionId);
    if (params?.craftId) qs.set('craftId', params.craftId);
    if (params?.limit) qs.set('limit', String(params.limit));
    const queryStr = qs.toString();
    const res = await fetch(`/api/jobs/open${queryStr ? `?${queryStr}` : ''}`, {
      headers,
    });
    return await parseJsonApiResponse(res);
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
