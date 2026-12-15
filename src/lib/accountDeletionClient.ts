import type {
  AccountDeletionRequestRecord,
  AccountDeletionStatusSnapshot,
  AccountStatus,
  Locale,
} from '../domain/types';
import { auth } from './firebase';
import {
  isJsonContentType,
  isPersistenceUnavailableResponse,
  type ServerApiFailure,
} from './jobsClient';

export const DELETION_CONFIRMATION_PHRASE_EN = 'DELETE MY ACCOUNT';
export const DELETION_CONFIRMATION_PHRASE_AR = 'حذف حسابي';

export type AccountDeletionApiResult<T> = ({ ok: true; data: T }) | ServerApiFailure;

export interface RequestAccountDeletionResponse {
  idempotent: boolean;
  request: AccountDeletionRequestRecord;
  status: AccountDeletionStatusSnapshot;
}

export interface CancelAccountDeletionResponse {
  idempotent: boolean;
  accountStatus: AccountStatus;
  request: AccountDeletionRequestRecord | null;
}

export function isLockedDeletionStatus(status: AccountStatus | null | undefined): boolean {
  return (
    status === 'PENDING_DELETION' ||
    status === 'DELETION_PROCESSING' ||
    status === 'DELETION_BLOCKED' ||
    status === 'DELETED'
  );
}

export function isConfirmationPhraseValid(input: string): boolean {
  const normalized = input.trim().replace(/\s+/g, ' ');
  return (
    normalized === DELETION_CONFIRMATION_PHRASE_AR ||
    normalized.toUpperCase() === DELETION_CONFIRMATION_PHRASE_EN
  );
}

export function formatGraceCountdown(remainingMs: number | null, locale: Locale): string {
  if (remainingMs === null || !Number.isFinite(remainingMs) || remainingMs <= 0) {
    return locale === 'ar'
      ? 'انتهت فترة السماح (قيد التنفيذ النهائي)'
      : 'Grace period ended (queued for final deletion)';
  }
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;

  if (locale === 'ar') {
    if (days > 0) {
      return `${days} يوم و ${hours} ساعة`;
    }
    if (hours > 0) {
      return `${hours} ساعة و ${minutes} دقيقة`;
    }
    return `${minutes} دقيقة`;
  }
  if (days > 0) {
    return `${days}d ${hours}h remaining`;
  }
  if (hours > 0) {
    return `${hours}h ${minutes}m remaining`;
  }
  return `${minutes}m remaining`;
}

async function getBearerHeaders(options: { forceRefresh?: boolean; idTokenOverride?: string } = {}): Promise<
  Record<string, string>
> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (options.idTokenOverride) {
    headers.Authorization = `Bearer ${options.idTokenOverride}`;
    return headers;
  }
  const currentUser = auth.currentUser;
  if (currentUser) {
    try {
      const token = await currentUser.getIdToken(Boolean(options.forceRefresh));
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // Server returns authoritative 401
    }
  }
  return headers;
}

export async function parseAccountDeletionResponse<T>(
  res: Response
): Promise<AccountDeletionApiResult<T>> {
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
      messageEn: 'Server account deletion service is unavailable in local preview mode.',
      messageAr: 'خدمة حذف الحساب على الخادم غير مفعّلة في وضع المعاينة المحلية.',
      persistenceUnavailable: true,
    };
  }
  if (!hasJsonHeader || !parsed) {
    return {
      ok: false,
      httpStatus: res.status,
      code: 'INVALID_SERVER_RESPONSE',
      messageEn: `Account deletion server returned a non-JSON response (${res.status}).`,
      messageAr: `أعاد خادم حذف الحساب استجابة غير صالحة (${res.status}).`,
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
          : `Account deletion request failed (${res.status}).`,
      messageAr:
        typeof parsed.messageAr === 'string'
          ? parsed.messageAr
          : `تعذر تنفيذ عملية حذف الحساب (${res.status}).`,
      persistenceUnavailable: false,
    };
  }
  return {
    ok: true,
    data: parsed.data as T,
  };
}

async function requestDeletionJson<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST';
    body?: unknown;
    forceRefreshToken?: boolean;
    idTokenOverride?: string;
    idempotencyKey?: string;
  } = {}
): Promise<AccountDeletionApiResult<T>> {
  try {
    const headers = await getBearerHeaders({
      forceRefresh: options.forceRefreshToken,
      idTokenOverride: options.idTokenOverride,
    });
    if (options.idempotencyKey) {
      headers['x-idempotency-key'] = options.idempotencyKey;
    }
    const res = await fetch(`/api/account${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    return parseAccountDeletionResponse<T>(res);
  } catch {
    return {
      ok: false,
      httpStatus: 0,
      code: 'NETWORK_ERROR',
      messageEn: 'Unable to reach account deletion service. Please check your connection and try again.',
      messageAr: 'تعذر الاتصال بخادم حذف الحساب. يرجى التحقق من الاتصال والمحاولة مرة أخرى.',
      persistenceUnavailable: false,
    };
  }
}

export function fetchAccountDeletionStatus(options?: {
  forceRefreshToken?: boolean;
  idTokenOverride?: string;
}): Promise<AccountDeletionApiResult<AccountDeletionStatusSnapshot>> {
  return requestDeletionJson<AccountDeletionStatusSnapshot>('/deletion/status', {
    method: 'GET',
    forceRefreshToken: options?.forceRefreshToken,
    idTokenOverride: options?.idTokenOverride,
  });
}

export function requestAccountDeletionViaServer(payload: {
  confirmationPhrase: string;
  acknowledgeForfeiture: boolean;
  idempotencyKey?: string;
  idTokenOverride?: string;
}): Promise<AccountDeletionApiResult<RequestAccountDeletionResponse>> {
  return requestDeletionJson<RequestAccountDeletionResponse>('/deletion/request', {
    method: 'POST',
    body: {
      confirmationPhrase: payload.confirmationPhrase,
      acknowledgeForfeiture: payload.acknowledgeForfeiture,
      ...(payload.idempotencyKey ? { idempotencyKey: payload.idempotencyKey } : {}),
    },
    forceRefreshToken: !payload.idTokenOverride,
    idTokenOverride: payload.idTokenOverride,
    idempotencyKey: payload.idempotencyKey,
  });
}

export function cancelAccountDeletionViaServer(options?: {
  idTokenOverride?: string;
}): Promise<AccountDeletionApiResult<CancelAccountDeletionResponse>> {
  return requestDeletionJson<CancelAccountDeletionResponse>('/deletion/cancel', {
    method: 'POST',
    body: {},
    forceRefreshToken: !options?.idTokenOverride,
    idTokenOverride: options?.idTokenOverride,
  });
}
