import { auth } from './firebase';

/**
 * Client-side Paymob Egypt Sandbox API helper.
 * Talks ONLY to our own Express backend (`/api/payments/paymob/*`).
 * Zero Paymob secrets ever touch the browser.
 */

export type ClientPaymobStatus =
  | 'PENDING'
  | 'PAID'
  | 'FAILED'
  | 'VOIDED'
  | 'REFUNDED'
  | 'CANCELLED'
  | 'EXPIRED';

export interface ClientPaymobConfig {
  configured: boolean;
  sandboxMode: boolean;
  mode: 'SANDBOX' | 'LIVE';
  minTopUpEgp?: number;
  maxTopUpEgp?: number;
  sandboxNoticeEn?: string;
  sandboxNoticeAr?: string;
  missingVars: string[];
  webhookUrl: string;
  callbackUrl: string;
}

export interface ClientPaymobTransaction {
  id: string;
  userId: string;
  mode: 'SANDBOX' | 'LIVE';
  amountEgp: number;
  currency: 'EGP';
  status: ClientPaymobStatus;
  paymobTransactionId: string | null;
  idempotencyKey: string;
  credited: boolean;
  checkoutUrl?: string | null;
  failureReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateIntentionResponse {
  ok: true;
  paymentId: string;
  specialReference: string;
  intentionId: string | null;
  paymobOrderId: string | null;
  amountEgp: number;
  amountCents: number;
  currency: 'EGP';
  status: ClientPaymobStatus;
  sandboxMode: boolean;
  checkoutUrl: string;
  createdAt: string;
}

export interface PaymobApiError {
  ok: false;
  code: string;
  messageEn: string;
  messageAr?: string;
  details?: Record<string, unknown>;
}

async function buildPaymobAuthHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...extra,
  };
  try {
    const user = auth.currentUser;
    if (user) {
      const token = await user.getIdToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    }
  } catch {
    // Fall back gracefully in offline/demo Preview sessions
  }
  return headers;
}

async function parsePaymobJsonObject(res: Response): Promise<Record<string, unknown> | null> {
  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return null;
  }
  try {
    const raw: unknown = await res.json();
    return raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function fetchPaymobConfigStatus(): Promise<ClientPaymobConfig | null> {
  try {
    const res = await fetch('/api/payments/paymob/config', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const data = await parsePaymobJsonObject(res);
    return data ? (data as unknown as ClientPaymobConfig) : null;
  } catch {
    return null;
  }
}

export async function createPaymobTopUpIntention(params: {
  userId: string;
  amountEgp: number;
  fullName?: string;
  email?: string;
  phoneNumber?: string;
  city?: string;
}): Promise<CreateIntentionResponse | PaymobApiError> {
  const parts = (params.fullName ?? 'Sanayee User').trim().split(/\s+/);
  const firstName = parts[0] || 'Sanayee';
  const lastName = parts.slice(1).join(' ') || 'User';

  try {
    const headers = await buildPaymobAuthHeaders({ 'Content-Type': 'application/json' });
    const res = await fetch('/api/payments/paymob/intention', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        userId: params.userId,
        amountEgp: params.amountEgp,
        billing: {
          firstName,
          lastName,
          email: params.email,
          phoneNumber: params.phoneNumber,
          city: params.city ?? 'Cairo',
          country: 'EG',
        },
      }),
    });
    const data = await parsePaymobJsonObject(res);
    if (!data) {
      return {
        ok: false,
        code: 'INVALID_SERVER_RESPONSE',
        messageEn: `Payment server returned an unexpected non-JSON response (${res.status}).`,
        messageAr: `أعاد خادم الدفع استجابة غير صالحة (${res.status}).`,
      };
    }
    if (!res.ok && data.ok !== false) {
      return {
        ok: false,
        code: typeof data.code === 'string' ? data.code : `HTTP_${res.status}`,
        messageEn:
          typeof data.messageEn === 'string' ? data.messageEn : `Payment request failed (${res.status}).`,
        messageAr: typeof data.messageAr === 'string' ? data.messageAr : undefined,
      };
    }
    return data as unknown as CreateIntentionResponse | PaymobApiError;
  } catch {
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      messageEn: 'Could not connect to the payment server.',
      messageAr: 'تعذر الاتصال بخادم الدفع.',
    };
  }
}

export async function fetchPaymobPaymentStatus(paymentId: string): Promise<{
  ok: boolean;
  transaction?: ClientPaymobTransaction;
  error?: string;
}> {
  try {
    const headers = await buildPaymobAuthHeaders();
    const res = await fetch(`/api/payments/paymob/status/${encodeURIComponent(paymentId)}`, {
      method: 'GET',
      headers,
    });
    const data = await parsePaymobJsonObject(res);
    if (!res.ok || !data || data.ok !== true || !data.transaction) {
      return {
        ok: false,
        error:
          (data && typeof data.messageEn === 'string' ? data.messageEn : null) ??
          'Payment status unavailable',
      };
    }
    return { ok: true, transaction: data.transaction as ClientPaymobTransaction };
  } catch {
    return { ok: false, error: 'Network error while verifying payment status' };
  }
}

export async function fetchUserPaymobTransactions(
  userId: string
): Promise<ClientPaymobTransaction[]> {
  try {
    const headers = await buildPaymobAuthHeaders();
    const res = await fetch(`/api/payments/paymob/user/${encodeURIComponent(userId)}`, {
      method: 'GET',
      headers,
    });
    if (!res.ok) return [];
    const data = await parsePaymobJsonObject(res);
    return data && data.ok === true && Array.isArray(data.transactions)
      ? (data.transactions as ClientPaymobTransaction[])
      : [];
  } catch {
    return [];
  }
}
