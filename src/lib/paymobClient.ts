/**
 * Client-side Paymob Egypt Sandbox API helper.
 * Talks ONLY to our own Express backend (`/api/payments/paymob/*`).
 * Zero Paymob secrets ever touch the browser.
 */

export type ClientPaymobStatus = 'PENDING' | 'PAID' | 'FAILED' | 'VOIDED' | 'REFUNDED';

export interface ClientPaymobConfig {
  configured: boolean;
  sandboxMode: boolean;
  mode: 'SANDBOX' | 'LIVE';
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

export async function fetchPaymobConfigStatus(): Promise<ClientPaymobConfig | null> {
  try {
    const res = await fetch('/api/payments/paymob/config', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    return (await res.json()) as ClientPaymobConfig;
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
    const res = await fetch('/api/payments/paymob/intention', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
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
    const data = (await res.json()) as CreateIntentionResponse | PaymobApiError;
    return data;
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
    const res = await fetch(`/api/payments/paymob/status/${encodeURIComponent(paymentId)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    const data = (await res.json()) as {
      ok: boolean;
      transaction?: ClientPaymobTransaction;
      messageEn?: string;
    };
    if (!res.ok || !data.ok || !data.transaction) {
      return { ok: false, error: data.messageEn ?? 'Payment not found' };
    }
    return { ok: true, transaction: data.transaction };
  } catch {
    return { ok: false, error: 'Network error while verifying payment status' };
  }
}

export async function fetchUserPaymobTransactions(
  userId: string
): Promise<ClientPaymobTransaction[]> {
  try {
    const res = await fetch(`/api/payments/paymob/user/${encodeURIComponent(userId)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      ok: boolean;
      transactions?: ClientPaymobTransaction[];
    };
    return data.ok && Array.isArray(data.transactions) ? data.transactions : [];
  } catch {
    return [];
  }
}
