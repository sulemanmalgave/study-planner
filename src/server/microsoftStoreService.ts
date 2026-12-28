import type { CanonicalSubscriptionStatus } from './subscriptionStore.js';
import type { FetchLike } from './paypalService.js';

export interface MicrosoftStoreCredentials {
  tenantId?: string;
  clientId?: string;
  clientSecret?: string;
  storeProductId?: string;
}

export interface MicrosoftStoreVerificationResult {
  ok: boolean;
  code?:
    | 'MICROSOFT_STORE_NOT_CONFIGURED'
    | 'MICROSOFT_STORE_UNAVAILABLE'
    | 'PAYMENT_NOT_FOUND'
    | 'PAYMENT_REFUNDED'
    | 'SUBSCRIPTION_EXPIRED';
  message?: string;
  apiUnavailable?: boolean;
  isEntitled?: boolean;
  record?: {
    transactionId: string;
    orderId: string | null;
    subscriptionId: string | null;
    providerCustomerId: string | null;
    plan: 'monthly' | 'yearly';
    grossAmount: number | null;
    currency: string | null;
    paymentStatus: string;
    subscriptionStatus: CanonicalSubscriptionStatus;
    purchaseDate: string;
    startDate: string;
    expiryDate: string;
  };
}

/**
 * Detects identifiers that specifically represent Microsoft Store order numbers or store purchase tokens
 * so they are NEVER mistakenly sent to PayPal or Razorpay verification endpoints.
 */
export function isMicrosoftStoreIdentifier(identifier: string): boolean {
  const clean = (identifier || '').trim();
  if (!clean) return false;
  // Microsoft Store order numbers are strictly 10 numeric digits (e.g., 1234567890)
  // or explicit msstore: / Microsoft Store GUID purchase tokens
  if (/^\d{10}$/.test(clean)) return true;
  if (/^msstore:/i.test(clean)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clean)) return true;
  return false;
}

export function getMicrosoftStoreCredentials(): MicrosoftStoreCredentials {
  return {
    tenantId: (process.env.MICROSOFT_STORE_TENANT_ID || '').trim() || undefined,
    clientId: (process.env.MICROSOFT_STORE_CLIENT_ID || '').trim() || undefined,
    clientSecret: (process.env.MICROSOFT_STORE_CLIENT_SECRET || '').trim() || undefined,
    storeProductId: (process.env.MICROSOFT_STORE_PRODUCT_ID || '').trim() || undefined,
  };
}

/**
 * Verifies a Microsoft Store purchase/entitlement via Microsoft Store Collections API v9
 * ONLY when Microsoft Store server credentials are configured.
 * Never routes Microsoft Store IDs to PayPal or Razorpay.
 */
export async function verifyMicrosoftStorePurchase(
  params: {
    identifier: string;
    storeIdKey?: string;
  },
  creds: MicrosoftStoreCredentials,
  options: { fetchImpl?: FetchLike; nowMs?: number } = {}
): Promise<MicrosoftStoreVerificationResult> {
  const fetchImpl = options.fetchImpl || fetch;
  const nowMs = options.nowMs ?? Date.now();
  const cleanId = (params.identifier || '').trim().replace(/^msstore:/i, '');

  if (!creds.tenantId || !creds.clientId || !creds.clientSecret) {
    return {
      ok: false,
      code: 'MICROSOFT_STORE_NOT_CONFIGURED',
      apiUnavailable: false,
      message:
        'Microsoft Store direct billing verification is not configured on this server. Study Planner processes in-app Premium subscriptions via PayPal (International) and Razorpay (India). If you paid via PayPal or Razorpay inside the Microsoft Store app, select PayPal or Razorpay and enter your receipt Transaction/Order ID.',
    };
  }

  try {
    // 1. Obtain Azure AD OAuth2 token for Microsoft Store Collections API
    const tokenRes = await fetchImpl(
      `https://login.microsoftonline.com/${encodeURIComponent(creds.tenantId)}/oauth2/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: creds.clientId,
          client_secret: creds.clientSecret,
          resource: 'https://onestore.microsoft.com',
        }).toString(),
      }
    );

    if (!tokenRes.ok) {
      return {
        ok: false,
        code: 'MICROSOFT_STORE_UNAVAILABLE',
        apiUnavailable: true,
        message: 'Microsoft Store verification service is temporarily unavailable.',
      };
    }

    const tokenData = (await tokenRes.json()) as any;
    if (!tokenData?.access_token) {
      return {
        ok: false,
        code: 'MICROSOFT_STORE_UNAVAILABLE',
        apiUnavailable: true,
        message: 'Microsoft Store authentication token missing.',
      };
    }

    // 2. Query Microsoft Store Collections API v9
    const queryRes = await fetchImpl(
      'https://collections.mp.microsoft.com/v9.0/collections/consumer/query',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          beneficiaries: params.storeIdKey
            ? [{ identityType: 'b2b', identityValue: params.storeIdKey }]
            : [],
          transactionId: cleanId,
          productSkuIds: creds.storeProductId ? [{ productId: creds.storeProductId }] : undefined,
        }),
      }
    );

    if (queryRes.status === 404) {
      return {
        ok: false,
        code: 'PAYMENT_NOT_FOUND',
        message: 'Microsoft Store purchase ID not found.',
      };
    }
    if (!queryRes.ok) {
      return {
        ok: false,
        code: 'MICROSOFT_STORE_UNAVAILABLE',
        apiUnavailable: true,
        message: `Microsoft Store verification temporarily unavailable (HTTP ${queryRes.status}).`,
      };
    }

    const data = (await queryRes.json()) as any;
    const items: any[] = Array.isArray(data?.items) ? data.items : [];
    const match = items.find(
      (i) =>
        String(i?.transactionId || '').toLowerCase() === cleanId.toLowerCase() ||
        String(i?.id || '').toLowerCase() === cleanId.toLowerCase() ||
        String(i?.recurrenceId || '').toLowerCase() === cleanId.toLowerCase()
    );

    if (!match) {
      return {
        ok: false,
        code: 'PAYMENT_NOT_FOUND',
        message: 'Microsoft Store purchase not found for this identifier.',
      };
    }

    const status = String(match.status || '').toLowerCase();
    if (status === 'revoked' || status === 'refunded') {
      return {
        ok: false,
        code: 'PAYMENT_REFUNDED',
        isEntitled: false,
        message: 'Refund or revocation detected for this Microsoft Store purchase.',
      };
    }

    const purchaseDate = match.acquiredDate || match.startDate || new Date(nowMs).toISOString();
    const expiryDate = match.endDate || match.expirationDate;
    const expiryMs = expiryDate ? new Date(expiryDate).getTime() : NaN;

    if (!Number.isFinite(expiryMs) || expiryMs <= nowMs) {
      return {
        ok: false,
        code: 'SUBSCRIPTION_EXPIRED',
        isEntitled: false,
        message: 'This Microsoft Store subscription has expired.',
      };
    }

    const durationDays = (expiryMs - new Date(purchaseDate).getTime()) / 86400_000;
    const plan: 'monthly' | 'yearly' = durationDays > 60 ? 'yearly' : 'monthly';
    const isCancelled = status === 'cancelled' || match.autoRenew === false;

    return {
      ok: true,
      isEntitled: true,
      record: {
        transactionId: String(match.transactionId || match.id || cleanId),
        orderId: String(match.transactionId || cleanId),
        subscriptionId: match.recurrenceId ? String(match.recurrenceId) : null,
        providerCustomerId: match.beneficiaryId ? String(match.beneficiaryId) : null,
        plan,
        grossAmount: typeof match.price === 'number' ? match.price : null,
        currency: typeof match.currency === 'string' ? match.currency.toUpperCase() : 'USD',
        paymentStatus: status.toUpperCase() || 'ACTIVE',
        subscriptionStatus: isCancelled ? 'cancelled' : 'active',
        purchaseDate,
        startDate: match.startDate || purchaseDate,
        expiryDate: new Date(expiryMs).toISOString(),
      },
    };
  } catch (err) {
    return {
      ok: false,
      code: 'MICROSOFT_STORE_UNAVAILABLE',
      apiUnavailable: true,
      message: `Microsoft Store verification temporarily unavailable: ${(err as Error)?.message || 'network error'}`,
    };
  }
}
