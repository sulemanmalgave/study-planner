import {
  saveVerifiedEntitlement,
  updateSubscriptionByPaymentReference,
  type CanonicalSubscriptionRecord,
  type CanonicalSubscriptionStatus,
} from './subscriptionStore.js';
import {
  getActivePlatformAdapter,
  type PersistentPlatformAdapter,
} from './firestorePersistence.js';

export interface PayPalCredentials {
  clientId?: string;
  clientSecret?: string;
  apiBase: string;
  mode: 'live' | 'sandbox';
  webhookId?: string;
  monthlyPlanId?: string;
  yearlyPlanId?: string;
}

export interface PayPalVerifiedRecord {
  transactionId: string;
  orderId: string | null;
  captureId: string | null;
  paypalSubscriptionId: string | null;
  billingPlanId: string | null;
  payerId: string | null;
  payerEmail: string | null;
  customUserId: string | null;
  plan: 'monthly' | 'yearly';
  grossAmount: number;
  currency: string;
  paymentStatus: string;
  subscriptionStatus: CanonicalSubscriptionStatus;
  purchaseDate: string;
  startDate: string;
  expiryDate: string;
  nextBillingDate: string | null;
  cancelledAt: string | null;
}

export interface PayPalVerificationResult {
  ok: boolean;
  code?:
    | 'PAYPAL_CONFIG_MISSING'
    | 'PAYPAL_UNAVAILABLE'
    | 'PAYMENT_NOT_FOUND'
    | 'PAYMENT_PENDING'
    | 'PAYMENT_REFUNDED'
    | 'PAYMENT_REVERSED'
    | 'PAYMENT_NOT_COMPLETED'
    | 'SUBSCRIPTION_SUSPENDED'
    | 'SUBSCRIPTION_EXPIRED'
    | 'INVALID_CURRENCY'
    | 'UNRECOGNIZED_PLAN_AMOUNT';
  message?: string;
  apiUnavailable?: boolean;
  isEntitled?: boolean;
  record?: PayPalVerifiedRecord;
}

export type FetchLike = typeof fetch;

const MONTHLY_PRICE_USD = 1.99;
const YEARLY_PRICE_USD = 19.99;

export function buildPayPalInvoiceId(userId: string): string {
  const cleanUid = String(userId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  const rand = Math.random().toString(16).slice(2, 8);
  return `sp_${cleanUid}_${Date.now()}_${rand}`;
}

export function extractPayPalUserIdFromInvoiceId(invoiceId?: string | null): string | null {
  if (!invoiceId || typeof invoiceId !== 'string') return null;
  const clean = invoiceId.trim();
  if (!clean) return null;
  const m = /^sp_(usr_[a-zA-Z0-9-]+?|[a-zA-Z0-9_-]{4,}?)(?:_\d{10,}(?:_[a-f0-9]+)?)?$/i.exec(clean);
  return m?.[1] || null;
}

export function addPlanDuration(startIso: string, plan: 'monthly' | 'yearly'): string {
  const start = new Date(startIso);
  const baseMs = Number.isFinite(start.getTime()) ? start.getTime() : Date.now();
  const expiry = new Date(baseMs);
  if (plan === 'monthly') {
    expiry.setMonth(expiry.getMonth() + 1);
  } else {
    expiry.setFullYear(expiry.getFullYear() + 1);
  }
  return expiry.toISOString();
}

/**
 * Classifies Study Planner international PayPal plans strictly using PayPal billing plan ID
 * or verified GROSS transaction amount in USD ($1.99 = Monthly, $19.99 = Yearly).
 * Never uses net amount after PayPal fees.
 */
export function classifyPayPalPlan(params: {
  grossAmount?: number | null;
  currency?: string | null;
  billingPlanId?: string | null;
  monthlyPlanId?: string;
  yearlyPlanId?: string;
}): { plan: 'monthly' | 'yearly' | null; reason?: string } {
  const planId = (params.billingPlanId || '').trim();
  if (planId) {
    if (params.monthlyPlanId && planId === params.monthlyPlanId.trim()) {
      return { plan: 'monthly' };
    }
    if (params.yearlyPlanId && planId === params.yearlyPlanId.trim()) {
      return { plan: 'yearly' };
    }
  }

  const currency = (params.currency || 'USD').trim().toUpperCase();
  if (currency !== 'USD') {
    return { plan: null, reason: `Unsupported PayPal currency: ${currency}` };
  }

  const amount = typeof params.grossAmount === 'number' ? params.grossAmount : NaN;
  if (!Number.isFinite(amount) || amount <= 0) {
    return { plan: null, reason: 'Missing gross transaction amount' };
  }

  // Exact Study Planner international pricing with minimal rounding tolerance
  if (Math.abs(amount - MONTHLY_PRICE_USD) <= 0.05) {
    return { plan: 'monthly' };
  }
  if (Math.abs(amount - YEARLY_PRICE_USD) <= 0.05) {
    return { plan: 'yearly' };
  }

  return {
    plan: null,
    reason: `Unrecognized PayPal gross amount $${amount.toFixed(2)} ${currency} (expected $1.99 Monthly or $19.99 Yearly)`,
  };
}

export function cleanPayPalEnvValue(val?: string | null): string | undefined {
  if (typeof val !== 'string') return undefined;
  let clean = val.trim().replace(/(\\r|\\n|\\t|[\r\n\t])+/g, '').trim();
  clean = clean.replace(/^["']+|["']+$/g, '').trim();
  clean = clean.replace(/(\\r|\\n|\\t|[\r\n\t])+/g, '').trim();
  return clean || undefined;
}

export function resolvePayPalApiConfig(raw: {
  clientId?: string | null;
  clientSecret?: string | null;
  apiBase?: string | null;
  mode?: string | null;
  webhookId?: string | null;
  monthlyPlanId?: string | null;
  yearlyPlanId?: string | null;
  nodeEnv?: string | null;
}): PayPalCredentials {
  const clientId = cleanPayPalEnvValue(raw.clientId);
  const clientSecret = cleanPayPalEnvValue(raw.clientSecret);
  const webhookId = cleanPayPalEnvValue(raw.webhookId);
  const monthlyPlanId = cleanPayPalEnvValue(raw.monthlyPlanId);
  const yearlyPlanId = cleanPayPalEnvValue(raw.yearlyPlanId);
  const envMode = (cleanPayPalEnvValue(raw.mode) || '').toLowerCase();
  let apiBase = cleanPayPalEnvValue(raw.apiBase);

  const explicitLive = envMode === 'live' || envMode === 'production';
  const explicitSandbox = envMode === 'sandbox' || envMode === 'test';

  if (explicitLive) {
    // Enforce live PayPal endpoint whenever apiBase is unset, missing api-m., or accidentally pointing to sandbox
    if (!apiBase || !apiBase.includes('api-m.') || apiBase.includes('sandbox.paypal.com')) {
      apiBase = 'https://api-m.paypal.com';
    }
  } else if (explicitSandbox) {
    if (!apiBase || !apiBase.includes('api-m.') || !apiBase.includes('sandbox.paypal.com')) {
      apiBase = 'https://api-m.sandbox.paypal.com';
    }
  } else if (!apiBase) {
    apiBase =
      cleanPayPalEnvValue(raw.nodeEnv)?.toLowerCase() === 'production'
        ? 'https://api-m.paypal.com'
        : 'https://api-m.sandbox.paypal.com';
  }

  apiBase = apiBase.replace(/\/+$/, '');
  if (apiBase === 'https://api.paypal.com' || apiBase === 'http://api-m.paypal.com' || apiBase === 'http://api.paypal.com') {
    apiBase = 'https://api-m.paypal.com';
  } else if (
    apiBase === 'https://api.sandbox.paypal.com' ||
    apiBase === 'http://api-m.sandbox.paypal.com' ||
    apiBase === 'http://api.sandbox.paypal.com'
  ) {
    apiBase = 'https://api-m.sandbox.paypal.com';
  }

  const isLive = explicitLive || (!explicitSandbox && apiBase.includes('api-m.paypal.com') && !apiBase.includes('sandbox'));
  const mode: 'live' | 'sandbox' = isLive ? 'live' : 'sandbox';

  return {
    clientId,
    clientSecret,
    apiBase,
    mode,
    webhookId,
    monthlyPlanId,
    yearlyPlanId,
  };
}

export async function getPayPalAccessToken(
  creds: PayPalCredentials,
  fetchImpl: FetchLike = fetch
): Promise<
  | { ok: true; accessToken: string }
  | {
      ok: false;
      apiUnavailable: boolean;
      message: string;
      status?: number;
      errorCode?: string;
      errorDescription?: string;
    }
> {
  const normalized = resolvePayPalApiConfig({
    clientId: creds.clientId,
    clientSecret: creds.clientSecret,
    apiBase: creds.apiBase,
    mode: creds.mode,
    webhookId: creds.webhookId,
    monthlyPlanId: creds.monthlyPlanId,
    yearlyPlanId: creds.yearlyPlanId,
    nodeEnv: process.env.NODE_ENV,
  });

  if (!normalized.clientId || !normalized.clientSecret) {
    return {
      ok: false,
      apiUnavailable: true,
      errorCode: 'PAYPAL_CONFIG_MISSING',
      errorDescription: 'PayPal API credentials are not configured on the server.',
      message: 'PayPal API credentials are not configured on the server.',
    };
  }

  try {
    const auth = Buffer.from(`${normalized.clientId}:${normalized.clientSecret}`).toString('base64');
    const res = await fetchImpl(`${normalized.apiBase}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });

    if (!res.ok) {
      let errorCode: string | undefined;
      let errorDescription: string | undefined;
      try {
        const rawErr = await res.text();
        if (rawErr) {
          try {
            const parsed = JSON.parse(rawErr) as any;
            errorCode = typeof parsed?.error === 'string' ? parsed.error : undefined;
            errorDescription =
              typeof parsed?.error_description === 'string'
                ? parsed.error_description
                : typeof parsed?.message === 'string'
                  ? parsed.message
                  : rawErr;
          } catch {
            errorDescription = rawErr.slice(0, 300);
          }
        }
      } catch {
        // Ignore error body read failure
      }
      const detail = errorDescription || errorCode;
      return {
        ok: false,
        apiUnavailable: res.status >= 500 || res.status === 429 || res.status === 401,
        status: res.status,
        errorCode,
        errorDescription,
        message: detail
          ? `PayPal OAuth failed with HTTP ${res.status}${errorCode ? ` (${errorCode})` : ''}: ${errorDescription || detail}`
          : `PayPal OAuth failed with HTTP ${res.status}`,
      };
    }

    const data = (await res.json()) as any;
    if (!data?.access_token) {
      return { ok: false, apiUnavailable: true, message: 'PayPal OAuth response missing access_token' };
    }
    return { ok: true, accessToken: data.access_token };
  } catch (err) {
    return {
      ok: false,
      apiUnavailable: true,
      message: `Unable to reach PayPal API: ${(err as Error)?.message || 'network error'}`,
    };
  }
}

async function verifyPayPalSubscriptionId(
  subscriptionId: string,
  accessToken: string,
  creds: PayPalCredentials,
  fetchImpl: FetchLike,
  nowMs: number
): Promise<PayPalVerificationResult> {
  try {
    const res = await fetchImpl(`${creds.apiBase}/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
    });

    if (res.status === 404) {
      return { ok: false, code: 'PAYMENT_NOT_FOUND', message: 'PayPal subscription ID not found.' };
    }
    if (!res.ok) {
      return {
        ok: false,
        code: 'PAYPAL_UNAVAILABLE',
        apiUnavailable: true,
        message: `PayPal Subscriptions API temporarily unavailable (HTTP ${res.status}).`,
      };
    }

    const sub = (await res.json()) as any;
    const rawStatus = String(sub.status || '').toUpperCase().trim();
    const billingPlanId = typeof sub.plan_id === 'string' ? sub.plan_id.trim() : null;
    const lastPaymentAmount = parseFloat(sub.billing_info?.last_payment?.amount?.value || '0');
    const lastPaymentCurrency = sub.billing_info?.last_payment?.amount?.currency_code || 'USD';
    const lastPaymentTime = sub.billing_info?.last_payment?.time || sub.start_time || sub.create_time;
    const startTime = sub.start_time || sub.create_time || new Date(nowMs).toISOString();

    const classified = classifyPayPalPlan({
      grossAmount: lastPaymentAmount,
      currency: lastPaymentCurrency,
      billingPlanId,
      monthlyPlanId: creds.monthlyPlanId,
      yearlyPlanId: creds.yearlyPlanId,
    });

    if (!classified.plan) {
      return {
        ok: false,
        code: 'UNRECOGNIZED_PLAN_AMOUNT',
        message: classified.reason || 'Unable to classify PayPal subscription plan.',
      };
    }

    const nextBillingTime =
      typeof sub.billing_info?.next_billing_time === 'string' && sub.billing_info.next_billing_time.trim()
        ? sub.billing_info.next_billing_time.trim()
        : null;

    // Paid-through date: use next_billing_time if valid; otherwise compute from latest successful payment time + billing period
    const paidThroughDate =
      nextBillingTime && Number.isFinite(new Date(nextBillingTime).getTime())
        ? nextBillingTime
        : addPlanDuration(lastPaymentTime || startTime, classified.plan);

    const paidThroughMs = new Date(paidThroughDate).getTime();
    const payerEmail =
      typeof sub.subscriber?.email_address === 'string'
        ? sub.subscriber.email_address.trim().toLowerCase()
        : null;
    const payerId =
      typeof sub.subscriber?.payer_id === 'string' ? sub.subscriber.payer_id.trim() : null;
    const customUserId = typeof sub.custom_id === 'string' ? sub.custom_id.trim() : null;

    if (rawStatus === 'SUSPENDED') {
      return {
        ok: false,
        code: 'SUBSCRIPTION_SUSPENDED',
        isEntitled: false,
        message: 'This PayPal subscription is currently suspended. Please update your payment method in PayPal.',
        record: {
          transactionId: sub.id || subscriptionId,
          orderId: null,
          captureId: null,
          paypalSubscriptionId: sub.id || subscriptionId,
          billingPlanId,
          payerId,
          payerEmail,
          customUserId,
          plan: classified.plan,
          grossAmount: Number.isFinite(lastPaymentAmount) && lastPaymentAmount > 0
            ? lastPaymentAmount
            : classified.plan === 'monthly'
              ? MONTHLY_PRICE_USD
              : YEARLY_PRICE_USD,
          currency: lastPaymentCurrency,
          paymentStatus: rawStatus,
          subscriptionStatus: 'suspended',
          purchaseDate: lastPaymentTime || startTime,
          startDate: startTime,
          expiryDate: paidThroughDate,
          nextBillingDate: nextBillingTime,
          cancelledAt: sub.status_update_time || null,
        },
      };
    }

    if (rawStatus === 'EXPIRED' || (rawStatus !== 'ACTIVE' && rawStatus !== 'CANCELLED')) {
      return {
        ok: false,
        code: rawStatus === 'EXPIRED' ? 'SUBSCRIPTION_EXPIRED' : 'PAYMENT_NOT_COMPLETED',
        isEntitled: false,
        message: `PayPal subscription status is ${rawStatus || 'UNKNOWN'}.`,
      };
    }

    const subscriptionStatus: CanonicalSubscriptionStatus =
      rawStatus === 'CANCELLED' ? 'cancelled' : 'active';
    const isEntitled = Number.isFinite(paidThroughMs) && paidThroughMs > nowMs;

    if (!isEntitled) {
      return {
        ok: false,
        code: 'SUBSCRIPTION_EXPIRED',
        isEntitled: false,
        message: `This PayPal subscription (${classified.plan}) expired on ${new Date(paidThroughDate).toLocaleDateString()}.`,
        record: {
          transactionId: sub.id || subscriptionId,
          orderId: null,
          captureId: null,
          paypalSubscriptionId: sub.id || subscriptionId,
          billingPlanId,
          payerId,
          payerEmail,
          customUserId,
          plan: classified.plan,
          grossAmount: Number.isFinite(lastPaymentAmount) && lastPaymentAmount > 0
            ? lastPaymentAmount
            : classified.plan === 'monthly'
              ? MONTHLY_PRICE_USD
              : YEARLY_PRICE_USD,
          currency: lastPaymentCurrency,
          paymentStatus: rawStatus,
          subscriptionStatus: 'expired',
          purchaseDate: lastPaymentTime || startTime,
          startDate: startTime,
          expiryDate: paidThroughDate,
          nextBillingDate: null,
          cancelledAt: rawStatus === 'CANCELLED' ? sub.status_update_time || null : null,
        },
      };
    }

    return {
      ok: true,
      isEntitled: true,
      record: {
        transactionId: sub.id || subscriptionId,
        orderId: null,
        captureId: null,
        paypalSubscriptionId: sub.id || subscriptionId,
        billingPlanId,
        payerId,
        payerEmail,
        customUserId,
        plan: classified.plan,
        grossAmount:
          Number.isFinite(lastPaymentAmount) && lastPaymentAmount > 0
            ? lastPaymentAmount
            : classified.plan === 'monthly'
              ? MONTHLY_PRICE_USD
              : YEARLY_PRICE_USD,
        currency: lastPaymentCurrency,
        paymentStatus: rawStatus,
        subscriptionStatus,
        purchaseDate: lastPaymentTime || startTime,
        startDate: startTime,
        expiryDate: paidThroughDate,
        nextBillingDate: rawStatus === 'ACTIVE' ? nextBillingTime : null,
        cancelledAt: rawStatus === 'CANCELLED' ? sub.status_update_time || new Date(nowMs).toISOString() : null,
      },
    };
  } catch (err) {
    return {
      ok: false,
      code: 'PAYPAL_UNAVAILABLE',
      apiUnavailable: true,
      message: `PayPal Subscriptions API unreachable: ${(err as Error)?.message || 'network error'}`,
    };
  }
}

/**
 * Verifies a PayPal Transaction/Capture ID (e.g., 30C21591C7280032W), Order ID,
 * or Recurring Subscription ID (I-...) directly against PayPal REST APIs.
 */
export async function verifyPayPalIdentifier(
  identifier: string,
  creds: PayPalCredentials,
  options: { fetchImpl?: FetchLike; nowMs?: number } = {}
): Promise<PayPalVerificationResult> {
  const cleanId = (identifier || '').trim();
  const fetchImpl = options.fetchImpl || fetch;
  const nowMs = options.nowMs ?? Date.now();

  if (!cleanId) {
    return { ok: false, code: 'PAYMENT_NOT_FOUND', message: 'PayPal identifier is required.' };
  }

  if (!creds.clientId || !creds.clientSecret) {
    return {
      ok: false,
      code: 'PAYPAL_CONFIG_MISSING',
      apiUnavailable: true,
      message: 'PayPal verification is temporarily unavailable because server PayPal credentials are not configured.',
    };
  }

  const tokenResult = await getPayPalAccessToken(creds, fetchImpl);
  if (!tokenResult.ok) {
    return {
      ok: false,
      code: 'PAYPAL_UNAVAILABLE',
      apiUnavailable: true,
      message: 'PayPal verification service is temporarily unavailable. Please try again shortly.',
    };
  }

  const accessToken = tokenResult.accessToken;

  // 1. Recurring Billing Subscription ID (e.g., I-BW452GLLEP1G)
  if (/^I-[A-Z0-9-]+$/i.test(cleanId)) {
    return verifyPayPalSubscriptionId(cleanId, accessToken, creds, fetchImpl, nowMs);
  }

  let sawUpstreamFailure = false;

  // 2. Try PayPal Payments v2 Capture Lookup first (handles 17-char PayPal transaction/capture IDs like 30C21591C7280032W)
  try {
    const captureRes = await fetchImpl(
      `${creds.apiBase}/v2/payments/captures/${encodeURIComponent(cleanId)}`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
      }
    );

    if (captureRes.status >= 500 || captureRes.status === 429) {
      sawUpstreamFailure = true;
    } else if (captureRes.ok) {
      const captureData = (await captureRes.json()) as any;
      const captureStatus = String(captureData.status || '').toUpperCase().trim();

      if (captureStatus === 'REFUNDED' || captureStatus === 'PARTIALLY_REFUNDED') {
        return {
          ok: false,
          code: 'PAYMENT_REFUNDED',
          isEntitled: false,
          message: 'This PayPal payment has been refunded and is not eligible for Premium access.',
        };
      }
      if (captureStatus === 'REVERSED') {
        return {
          ok: false,
          code: 'PAYMENT_REVERSED',
          isEntitled: false,
          message: 'This PayPal payment was reversed and is not eligible for Premium access.',
        };
      }
      if (captureStatus === 'PENDING') {
        return {
          ok: false,
          code: 'PAYMENT_PENDING',
          isEntitled: false,
          message: 'Payment found, but it is still pending completion in PayPal. Please try again once it clears.',
        };
      }
      if (captureStatus !== 'COMPLETED') {
        return {
          ok: false,
          code: 'PAYMENT_NOT_COMPLETED',
          isEntitled: false,
          message: `Payment found, but PayPal status is ${captureStatus || 'INCOMPLETE'}. Only completed payments can activate Premium.`,
        };
      }

      // Extract GROSS amount (never net amount after PayPal fees)
      const grossAmount = parseFloat(captureData.amount?.value || '0');
      const currency = String(captureData.amount?.currency_code || 'USD').toUpperCase();
      const classified = classifyPayPalPlan({ grossAmount, currency });

      if (!classified.plan) {
        return {
          ok: false,
          code: currency !== 'USD' ? 'INVALID_CURRENCY' : 'UNRECOGNIZED_PLAN_AMOUNT',
          message: classified.reason || 'Unable to verify plan from PayPal gross amount.',
        };
      }

      const relatedOrderId =
        typeof captureData.supplementary_data?.related_ids?.order_id === 'string'
          ? captureData.supplementary_data.related_ids.order_id.trim()
          : null;

      // Best-effort parent order lookup to obtain payer email, payer ID, and custom_id / invoice_id
      let payerEmail: string | null = null;
      let payerId: string | null = null;
      let customUserId: string | null =
        (typeof captureData.custom_id === 'string' && captureData.custom_id.trim()) ||
        extractPayPalUserIdFromInvoiceId(captureData.invoice_id) ||
        null;

      if (relatedOrderId) {
        try {
          const parentOrderRes = await fetchImpl(
            `${creds.apiBase}/v2/checkout/orders/${encodeURIComponent(relatedOrderId)}`,
            {
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
              },
            }
          );
          if (parentOrderRes.ok) {
            const parentOrder = (await parentOrderRes.json()) as any;
            if (typeof parentOrder.payer?.email_address === 'string') {
              payerEmail = parentOrder.payer.email_address.trim().toLowerCase();
            }
            if (typeof parentOrder.payer?.payer_id === 'string') {
              payerId = parentOrder.payer.payer_id.trim();
            }
            if (!customUserId) {
              const unitCustom =
                typeof parentOrder.purchase_units?.[0]?.custom_id === 'string'
                  ? parentOrder.purchase_units[0].custom_id.trim()
                  : '';
              const unitInvoiceUid = extractPayPalUserIdFromInvoiceId(
                parentOrder.purchase_units?.[0]?.invoice_id
              );
              customUserId = unitCustom || unitInvoiceUid || null;
            }
          }
        } catch {
          // Non-fatal: continue with verified capture metadata
        }
      }

      const purchaseDate = captureData.create_time || new Date(nowMs).toISOString();
      const expiryDate = addPlanDuration(purchaseDate, classified.plan);
      const isEntitled = new Date(expiryDate).getTime() > nowMs;

      if (!isEntitled) {
        return {
          ok: false,
          code: 'SUBSCRIPTION_EXPIRED',
          isEntitled: false,
          message: `This PayPal ${classified.plan} purchase expired on ${new Date(expiryDate).toLocaleDateString()}.`,
          record: {
            transactionId: captureData.id || cleanId,
            orderId: relatedOrderId,
            captureId: captureData.id || cleanId,
            paypalSubscriptionId: null,
            billingPlanId: null,
            payerId,
            payerEmail,
            customUserId,
            plan: classified.plan,
            grossAmount,
            currency,
            paymentStatus: captureStatus,
            subscriptionStatus: 'expired',
            purchaseDate,
            startDate: purchaseDate,
            expiryDate,
            nextBillingDate: null,
            cancelledAt: null,
          },
        };
      }

      return {
        ok: true,
        isEntitled: true,
        record: {
          transactionId: captureData.id || cleanId,
          orderId: relatedOrderId,
          captureId: captureData.id || cleanId,
          paypalSubscriptionId: null,
          billingPlanId: null,
          payerId,
          payerEmail,
          customUserId,
          plan: classified.plan,
          grossAmount,
          currency,
          paymentStatus: captureStatus,
          subscriptionStatus: 'active',
          purchaseDate,
          startDate: purchaseDate,
          expiryDate,
          nextBillingDate: null,
          cancelledAt: null,
        },
      };
    }
  } catch {
    sawUpstreamFailure = true;
  }

  // 3. Fallback: PayPal Checkout Orders v2 Lookup
  try {
    const orderRes = await fetchImpl(
      `${creds.apiBase}/v2/checkout/orders/${encodeURIComponent(cleanId)}`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
      }
    );

    if (orderRes.status >= 500 || orderRes.status === 429) {
      sawUpstreamFailure = true;
    } else if (orderRes.ok) {
      const orderData = (await orderRes.json()) as any;
      const orderStatus = String(orderData.status || '').toUpperCase().trim();
      const unit = orderData.purchase_units?.[0];
      const captures: any[] = Array.isArray(unit?.payments?.captures) ? unit.payments.captures : [];
      const refunds: any[] = Array.isArray(unit?.payments?.refunds) ? unit.payments.refunds : [];

      // Check for completed refunds on the order even when orderData.status still reports COMPLETED
      const hasCompletedRefund = refunds.some(
        (r) => String(r?.status || '').toUpperCase().trim() === 'COMPLETED'
      );
      const refundedCapture = captures.find((c) => {
        const s = String(c?.status || '').toUpperCase().trim();
        return s === 'REFUNDED' || s === 'PARTIALLY_REFUNDED';
      });
      const reversedCapture = captures.find(
        (c) => String(c?.status || '').toUpperCase().trim() === 'REVERSED'
      );

      if (hasCompletedRefund || refundedCapture) {
        return {
          ok: false,
          code: 'PAYMENT_REFUNDED',
          isEntitled: false,
          message: 'Refund or reversal detected for this PayPal order. Refunded purchases are not eligible for Premium access.',
        };
      }
      if (reversedCapture) {
        return {
          ok: false,
          code: 'PAYMENT_REVERSED',
          isEntitled: false,
          message: 'Refund or reversal detected for this PayPal order. Reversed purchases are not eligible for Premium access.',
        };
      }

      const capture =
        captures.find((c) => String(c?.status || '').toUpperCase().trim() === 'COMPLETED') ||
        captures[0];
      const captureStatus = String(capture?.status || orderStatus).toUpperCase().trim();

      if (captureStatus === 'PENDING' || orderStatus === 'APPROVED' || orderStatus === 'PAYER_ACTION_REQUIRED') {
        return {
          ok: false,
          code: 'PAYMENT_PENDING',
          isEntitled: false,
          message: `Payment found, but PayPal order status is ${captureStatus || orderStatus}. Please complete or wait for the payment to clear.`,
        };
      }
      if (orderStatus !== 'COMPLETED' || captureStatus !== 'COMPLETED') {
        return {
          ok: false,
          code: 'PAYMENT_NOT_COMPLETED',
          isEntitled: false,
          message: `Payment found, but PayPal order status is ${captureStatus || orderStatus}. Only completed payments can activate Premium.`,
        };
      }

      const grossAmount = parseFloat(capture?.amount?.value || unit?.amount?.value || '0');
      const currency = String(
        capture?.amount?.currency_code || unit?.amount?.currency_code || 'USD'
      ).toUpperCase();
      const classified = classifyPayPalPlan({ grossAmount, currency });

      if (!classified.plan) {
        return {
          ok: false,
          code: currency !== 'USD' ? 'INVALID_CURRENCY' : 'UNRECOGNIZED_PLAN_AMOUNT',
          message: classified.reason || 'Unable to verify plan from PayPal order gross amount.',
        };
      }

      const purchaseDate = capture?.create_time || orderData.create_time || new Date(nowMs).toISOString();
      const expiryDate = addPlanDuration(purchaseDate, classified.plan);
      const isEntitled = new Date(expiryDate).getTime() > nowMs;
      const payerEmail =
        typeof orderData.payer?.email_address === 'string'
          ? orderData.payer.email_address.trim().toLowerCase()
          : null;
      const payerId =
        typeof orderData.payer?.payer_id === 'string' ? orderData.payer.payer_id.trim() : null;
      const customUserId =
        (typeof unit?.custom_id === 'string' && unit.custom_id.trim()) ||
        (typeof capture?.custom_id === 'string' && capture.custom_id.trim()) ||
        extractPayPalUserIdFromInvoiceId(capture?.invoice_id || unit?.invoice_id) ||
        null;
      const txId = capture?.id || orderData.id;

      if (!isEntitled) {
        return {
          ok: false,
          code: 'SUBSCRIPTION_EXPIRED',
          isEntitled: false,
          message: `This PayPal ${classified.plan} purchase expired on ${new Date(expiryDate).toLocaleDateString()}.`,
        };
      }

      return {
        ok: true,
        isEntitled: true,
        record: {
          transactionId: txId,
          orderId: orderData.id,
          captureId: capture?.id || null,
          paypalSubscriptionId: null,
          billingPlanId: null,
          payerId,
          payerEmail,
          customUserId,
          plan: classified.plan,
          grossAmount,
          currency,
          paymentStatus: 'COMPLETED',
          subscriptionStatus: 'active',
          purchaseDate,
          startDate: purchaseDate,
          expiryDate,
          nextBillingDate: null,
          cancelledAt: null,
        },
      };
    }
  } catch {
    sawUpstreamFailure = true;
  }

  if (sawUpstreamFailure) {
    return {
      ok: false,
      code: 'PAYPAL_UNAVAILABLE',
      apiUnavailable: true,
      message: 'PayPal verification service is temporarily unavailable. Please try again in a moment.',
    };
  }

  return {
    ok: false,
    code: 'PAYMENT_NOT_FOUND',
    message: 'Unable to locate a completed PayPal transaction, order, or subscription for this ID.',
  };
}

/**
 * Verifies an incoming PayPal Webhook signature using PayPal's official
 * POST /v1/notifications/verify-webhook-signature endpoint.
 */
export async function verifyPayPalWebhookSignature(
  headers: Record<string, string | string[] | undefined>,
  webhookEvent: Record<string, any>,
  creds: PayPalCredentials,
  fetchImpl: FetchLike = fetch
): Promise<{
  verified: boolean;
  verificationMethod?: 'cryptographic_signature' | 'direct_event_api' | 'direct_resource_api';
  verifiedEvent?: Record<string, any>;
  code?: string;
  message?: string;
}> {
  const tokenResult = await getPayPalAccessToken(creds, fetchImpl);
  if (!tokenResult.ok) {
    return {
      verified: false,
      code: 'PAYPAL_UNAVAILABLE',
      message: 'message' in tokenResult ? tokenResult.message : 'PayPal OAuth unavailable.',
    };
  }

  const webhookId = (creds.webhookId || '').trim();
  const eventId = String(webhookEvent?.id || '').trim();
  const incomingType = String(webhookEvent?.event_type || '').toUpperCase().trim();

  // Path A: Cryptographic webhook signature verification when PAYPAL_WEBHOOK_ID is configured
  if (webhookId) {
    const getHeader = (name: string): string => {
      const val = headers[name] ?? headers[name.toLowerCase()];
      if (Array.isArray(val)) return (val[0] || '').trim();
      return typeof val === 'string' ? val.trim() : '';
    };

    const transmissionId = getHeader('paypal-transmission-id');
    const transmissionTime = getHeader('paypal-transmission-time');
    const certUrl = getHeader('paypal-cert-url');
    const authAlgo = getHeader('paypal-auth-algo');
    const transmissionSig = getHeader('paypal-transmission-sig');

    if (!transmissionId || !transmissionTime || !certUrl || !authAlgo || !transmissionSig) {
      return {
        verified: false,
        code: 'MISSING_SIGNATURE_HEADERS',
        message: 'Missing required PayPal webhook signature headers.',
      };
    }

    try {
      const verifyRes = await fetchImpl(`${creds.apiBase}/v1/notifications/verify-webhook-signature`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenResult.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          auth_algo: authAlgo,
          cert_url: certUrl,
          transmission_id: transmissionId,
          transmission_sig: transmissionSig,
          transmission_time: transmissionTime,
          webhook_id: webhookId,
          webhook_event: webhookEvent,
        }),
      });

      if (!verifyRes.ok) {
        return {
          verified: false,
          code: verifyRes.status >= 500 || verifyRes.status === 429 ? 'PAYPAL_UNAVAILABLE' : 'WEBHOOK_VERIFICATION_HTTP_ERROR',
          message: `PayPal webhook verification returned HTTP ${verifyRes.status}.`,
        };
      }

      const verifyData = (await verifyRes.json()) as any;
      if (verifyData?.verification_status === 'SUCCESS') {
        return { verified: true, verificationMethod: 'cryptographic_signature' };
      }

      return {
        verified: false,
        code: 'INVALID_WEBHOOK_SIGNATURE',
        message: `Webhook signature verification status: ${verifyData?.verification_status || 'FAILURE'}`,
      };
    } catch (err) {
      return {
        verified: false,
        code: 'PAYPAL_UNAVAILABLE',
        message: `PayPal webhook verification failed: ${(err as Error)?.message || 'network error'}`,
      };
    }
  }

  // Path B: PAYPAL_WEBHOOK_ID not yet configured in environment -> log warning & verify directly via PayPal REST API
  console.warn(
    `[PayPal Webhook Warning] PAYPAL_WEBHOOK_ID is not set in environment variables — falling back to direct PayPal REST API verification for event "${eventId || 'unknown'}" (${incomingType || 'UNKNOWN'}).`
  );

  // 1. Authoritative lookup against /v1/notifications/webhook-events/{id}
  if (eventId) {
    try {
      const eventRes = await fetchImpl(
        `${creds.apiBase}/v1/notifications/webhook-events/${encodeURIComponent(eventId)}`,
        {
          headers: {
            Authorization: `Bearer ${tokenResult.accessToken}`,
            'Content-Type': 'application/json',
          },
        }
      );

      if (eventRes.ok) {
        const verifiedEvent = (await eventRes.json()) as Record<string, any>;
        const fetchedType = String(verifiedEvent?.event_type || '').toUpperCase().trim();
        if (!incomingType || !fetchedType || fetchedType === incomingType) {
          return {
            verified: true,
            verificationMethod: 'direct_event_api',
            verifiedEvent,
          };
        }
        return {
          verified: false,
          code: 'INVALID_WEBHOOK_SIGNATURE',
          message: `PayPal webhook event type mismatch (${incomingType} vs ${fetchedType}).`,
        };
      }
      if (eventRes.status >= 500 || eventRes.status === 429) {
        return {
          verified: false,
          code: 'PAYPAL_UNAVAILABLE',
          message: `PayPal webhook-events API returned HTTP ${eventRes.status}.`,
        };
      }
    } catch (err) {
      return {
        verified: false,
        code: 'PAYPAL_UNAVAILABLE',
        message: `Direct PayPal webhook event verification failed: ${(err as Error)?.message || 'network error'}`,
      };
    }
  }

  // 2. Fallback direct resource verification (capture / order / subscription) against PayPal REST API
  const resource = webhookEvent?.resource || {};
  const subOrCaptureId = String(
    resource?.billing_agreement_id ||
      resource?.id ||
      resource?.supplementary_data?.related_ids?.order_id ||
      ''
  ).trim();

  if (subOrCaptureId) {
    const directRes = await verifyPayPalIdentifier(subOrCaptureId, creds, { fetchImpl });
    if (directRes.apiUnavailable) {
      return {
        verified: false,
        code: 'PAYPAL_UNAVAILABLE',
        message: directRes.message || 'PayPal REST API temporarily unavailable during webhook verification.',
      };
    }
    if (
      directRes.record ||
      directRes.code === 'PAYMENT_REFUNDED' ||
      directRes.code === 'PAYMENT_REVERSED'
    ) {
      // Confirm PayPal's live status supports the claimed lifecycle event before trusting any update
      const liveStatus =
        directRes.record?.subscriptionStatus ||
        (directRes.code === 'PAYMENT_REFUNDED'
          ? 'refunded'
          : directRes.code === 'PAYMENT_REVERSED'
            ? 'revoked'
            : undefined);
      const isValidLifecycle =
        ((incomingType === 'PAYMENT.CAPTURE.COMPLETED' ||
          incomingType === 'PAYMENT.SALE.COMPLETED' ||
          incomingType === 'BILLING.SUBSCRIPTION.ACTIVATED' ||
          incomingType === 'BILLING.SUBSCRIPTION.RENEWED' ||
          incomingType === 'BILLING.SUBSCRIPTION.UPDATED') &&
          liveStatus === 'active') ||
        (incomingType === 'BILLING.SUBSCRIPTION.CANCELLED' && liveStatus === 'cancelled') ||
        (incomingType === 'BILLING.SUBSCRIPTION.SUSPENDED' && liveStatus === 'suspended') ||
        (incomingType === 'BILLING.SUBSCRIPTION.EXPIRED' && liveStatus === 'expired') ||
        (incomingType === 'PAYMENT.CAPTURE.REFUNDED' && liveStatus === 'refunded') ||
        (incomingType === 'PAYMENT.CAPTURE.REVERSED' && liveStatus === 'revoked');

      if (isValidLifecycle) {
        // Hydrate resource custom_id / amounts from the authoritative live PayPal API record
        return {
          verified: true,
          verificationMethod: 'direct_resource_api',
          verifiedEvent: {
            ...webhookEvent,
            resource: {
              ...resource,
              custom_id: directRes.record?.customUserId || resource?.custom_id,
              billing_info: {
                ...(resource?.billing_info || {}),
                ...(directRes.record?.nextBillingDate
                  ? { next_billing_time: directRes.record.nextBillingDate }
                  : {}),
              },
            },
          },
        };
      }
    }
  }

  return {
    verified: false,
    code: 'INVALID_WEBHOOK_SIGNATURE',
    message: 'Unable to verify PayPal webhook event via PAYPAL_WEBHOOK_ID or direct PayPal REST API lookup.',
  };
}

/**
 * Best-effort PayPal Transaction Search API lookup by verified payer email (requires Transaction Search permission on the PayPal app).
 * Never fabricates records; gracefully returns PAYMENT_NOT_FOUND if the PayPal app lacks reporting scope.
 */
export async function searchPayPalTransactionByEmail(
  verifiedEmail: string,
  creds: PayPalCredentials,
  options: { fetchImpl?: FetchLike; nowMs?: number } = {}
): Promise<PayPalVerificationResult> {
  const cleanEmail = (verifiedEmail || '').trim().toLowerCase();
  const fetchImpl = options.fetchImpl || fetch;
  const nowMs = options.nowMs ?? Date.now();

  if (!cleanEmail || !cleanEmail.includes('@')) {
    return { ok: false, code: 'PAYMENT_NOT_FOUND', message: 'A verified email address is required.' };
  }
  if (!creds.clientId || !creds.clientSecret) {
    return {
      ok: false,
      code: 'PAYPAL_CONFIG_MISSING',
      apiUnavailable: true,
      message: 'Server verification credentials for PayPal are missing.',
    };
  }

  const tokenResult = await getPayPalAccessToken(creds, fetchImpl);
  if (!tokenResult.ok) {
    return {
      ok: false,
      code: 'PAYPAL_UNAVAILABLE',
      apiUnavailable: true,
      message: 'PayPal verification service is temporarily unavailable.',
    };
  }

  try {
    // PayPal Reporting API supports up to 31-day windows per query; check most recent 31 days
    const endDate = new Date(nowMs).toISOString();
    const startDate = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
    const url = `${creds.apiBase}/v1/reporting/transactions?start_date=${encodeURIComponent(startDate)}&end_date=${encodeURIComponent(endDate)}&fields=transaction_info,payer_info&page_size=100`;

    const res = await fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${tokenResult.accessToken}`,
        'Content-Type': 'application/json',
      },
    });

    if (res.status === 401 || res.status === 403) {
      // PayPal app does not have Transaction Search reporting scope enabled — do not treat as fatal outage
      return { ok: false, code: 'PAYMENT_NOT_FOUND', message: 'PayPal email search scope not enabled.' };
    }
    if (!res.ok) {
      return {
        ok: false,
        code: 'PAYPAL_UNAVAILABLE',
        apiUnavailable: true,
        message: `PayPal reporting search unavailable (HTTP ${res.status}).`,
      };
    }

    const data = (await res.json()) as any;
    const details: any[] = Array.isArray(data?.transaction_details) ? data.transaction_details : [];
    const matched = details
      .filter((item) => {
        const payerEmail = String(item?.payer_info?.email_address || '').trim().toLowerCase();
        return payerEmail === cleanEmail;
      })
      .sort(
        (a, b) =>
          new Date(b?.transaction_info?.transaction_initiation_date || 0).getTime() -
          new Date(a?.transaction_info?.transaction_initiation_date || 0).getTime()
      );

    for (const item of matched) {
      const txId = String(item?.transaction_info?.transaction_id || '').trim();
      if (!txId) continue;
      // Re-verify the discovered transaction ID directly via Captures/Orders v2 for authoritative status & refund checks
      const verified = await verifyPayPalIdentifier(txId, creds, { fetchImpl, nowMs });
      if (verified.ok && verified.isEntitled) {
        return verified;
      }
      if (verified.code && verified.code !== 'PAYMENT_NOT_FOUND') {
        return verified;
      }
    }

    return { ok: false, code: 'PAYMENT_NOT_FOUND', message: 'No PayPal transactions found for this email.' };
  } catch (err) {
    return {
      ok: false,
      code: 'PAYPAL_UNAVAILABLE',
      apiUnavailable: true,
      message: `PayPal email search unavailable: ${(err as Error)?.message || 'network error'}`,
    };
  }
}

export interface CreatePayPalSubscriptionResult {
  ok: boolean;
  code?: string;
  message?: string;
  subscriptionId?: string;
  approveUrl?: string;
  planId?: string;
  status?: string;
}

/**
 * Creates a new recurring PayPal Subscription via PayPal Subscriptions API v1
 * (`POST /v1/billing/subscriptions`) for international Monthly ($1.99) or Yearly ($19.99) plans.
 * Never alters historical one-time PayPal Orders v2 purchases.
 */
export async function createPayPalSubscription(
  params: {
    planType: 'monthly' | 'yearly';
    userId: string;
    userEmail?: string;
    returnUrl?: string;
    cancelUrl?: string;
  },
  creds: PayPalCredentials,
  fetchImpl: FetchLike = fetch
): Promise<CreatePayPalSubscriptionResult> {
  const planId =
    params.planType === 'monthly'
      ? (creds.monthlyPlanId || '').trim()
      : (creds.yearlyPlanId || '').trim();

  if (!planId) {
    return {
      ok: false,
      code: 'PAYPAL_PLAN_ID_MISSING',
      message: `PayPal recurring billing plan ID is not configured for ${params.planType} plan (set ${params.planType === 'monthly' ? 'PAYPAL_MONTHLY_PLAN_ID' : 'PAYPAL_YEARLY_PLAN_ID'}).`,
    };
  }

  const tokenRes = await getPayPalAccessToken(creds, fetchImpl);
  if (!tokenRes.ok) {
    return {
      ok: false,
      code: 'PAYPAL_UNAVAILABLE',
      message: 'message' in tokenRes ? tokenRes.message : 'Unable to authenticate with PayPal.',
    };
  }

  try {
    const body: Record<string, any> = {
      plan_id: planId,
      custom_id: params.userId,
      application_context: {
        brand_name: 'Study Planner',
        user_action: 'SUBSCRIBE_NOW',
        shipping_preference: 'NO_SHIPPING',
        ...(params.returnUrl ? { return_url: params.returnUrl } : {}),
        ...(params.cancelUrl ? { cancel_url: params.cancelUrl } : {}),
      },
    };
    if (params.userEmail && !params.userEmail.endsWith('@studyplanner.internal')) {
      body.subscriber = { email_address: params.userEmail };
    }

    const res = await fetchImpl(`${creds.apiBase}/v1/billing/subscriptions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenRes.accessToken}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify(body),
    });

    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok || !data?.id) {
      return {
        ok: false,
        code: 'PAYPAL_CREATE_SUBSCRIPTION_FAILED',
        message: data?.message || `PayPal create subscription failed (HTTP ${res.status}).`,
      };
    }

    const approveLink = Array.isArray(data.links)
      ? data.links.find((l: any) => l?.rel === 'approve')?.href
      : undefined;

    return {
      ok: true,
      subscriptionId: String(data.id),
      approveUrl: approveLink,
      planId,
      status: String(data.status || 'APPROVAL_PENDING'),
    };
  } catch (err) {
    return {
      ok: false,
      code: 'PAYPAL_UNAVAILABLE',
      message: `PayPal Subscriptions API request failed: ${(err as Error)?.message || 'network error'}`,
    };
  }
}

/**
 * Helper to provision official Study Planner Premium PayPal Catalog Product and
 * Monthly ($1.99/mo) + Yearly ($19.99/yr) Billing Plans in PayPal Subscriptions API.
 */
export async function ensurePayPalCatalogAndPlans(
  creds: PayPalCredentials,
  fetchImpl: FetchLike = fetch
): Promise<{
  ok: boolean;
  productId?: string;
  monthlyPlanId?: string;
  yearlyPlanId?: string;
  message?: string;
}> {
  if (creds.monthlyPlanId && creds.yearlyPlanId) {
    return {
      ok: true,
      monthlyPlanId: creds.monthlyPlanId,
      yearlyPlanId: creds.yearlyPlanId,
    };
  }

  const tokenRes = await getPayPalAccessToken(creds, fetchImpl);
  if (!tokenRes.ok) {
    return { ok: false, message: 'message' in tokenRes ? tokenRes.message : 'PayPal OAuth failed.' };
  }

  try {
    const productRes = await fetchImpl(`${creds.apiBase}/v1/catalogs/products`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenRes.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Study Planner Premium',
        description: 'Unlimited subjects, notes, exams, timetable, study materials, audio lectures, and mobile companion.',
        type: 'SERVICE',
        category: 'SOFTWARE',
      }),
    });
    const productData = (await productRes.json().catch(() => ({}))) as any;
    if (!productRes.ok || !productData?.id) {
      return { ok: false, message: productData?.message || 'Failed to create PayPal product.' };
    }

    const createPlan = async (name: string, intervalUnit: 'MONTH' | 'YEAR', priceUsd: string) => {
      const planRes = await fetchImpl(`${creds.apiBase}/v1/billing/plans`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenRes.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          product_id: productData.id,
          name,
          description: `${name} recurring subscription`,
          status: 'ACTIVE',
          billing_cycles: [
            {
              frequency: { interval_unit: intervalUnit, interval_count: 1 },
              tenure_type: 'REGULAR',
              sequence: 1,
              total_cycles: 0,
              pricing_scheme: {
                fixed_price: { value: priceUsd, currency_code: 'USD' },
              },
            },
          ],
          payment_preferences: {
            auto_bill_outstanding: true,
            payment_failure_threshold: 2,
          },
        }),
      });
      const planData = (await planRes.json().catch(() => ({}))) as any;
      if (!planRes.ok || !planData?.id) {
        throw new Error(planData?.message || `Failed to create ${name}`);
      }
      return String(planData.id);
    };

    const monthlyPlanId = creds.monthlyPlanId || (await createPlan('Study Planner Premium Monthly', 'MONTH', '1.99'));
    const yearlyPlanId = creds.yearlyPlanId || (await createPlan('Study Planner Premium Yearly', 'YEAR', '19.99'));

    return {
      ok: true,
      productId: String(productData.id),
      monthlyPlanId,
      yearlyPlanId,
    };
  } catch (err) {
    return { ok: false, message: (err as Error)?.message || 'Failed provisioning PayPal plans.' };
  }
}

export interface WebhookProcessingResult {
  ok: boolean;
  duplicate?: boolean;
  ignoredStale?: boolean;
  updated?: boolean;
  eventId: string;
  eventType: string;
  outcome: string;
  record?: CanonicalSubscriptionRecord;
}

/**
 * Idempotent, out-of-order-safe PayPal webhook processor supporting all required
 * one-time and recurring lifecycle events.
 */
export async function processPayPalWebhookEvent(
  event: Record<string, any>,
  creds: PayPalCredentials,
  options: {
    platformAdapter?: PersistentPlatformAdapter;
    nowMs?: number;
    fetchImpl?: FetchLike;
  } = {}
): Promise<WebhookProcessingResult> {
  const platform = options.platformAdapter || getActivePlatformAdapter();
  const fetchImpl = options.fetchImpl || fetch;
  const nowMs = options.nowMs ?? Date.now();
  const eventId = String(event?.id || '').trim() || `pp_${Date.now()}`;
  const eventType = String(event?.event_type || '').toUpperCase().trim();
  const resource = event?.resource || {};
  const eventTimeIso = String(event?.create_time || new Date(nowMs).toISOString());
  const eventTimeMs = Number.isFinite(new Date(eventTimeIso).getTime())
    ? new Date(eventTimeIso).getTime()
    : nowMs;

  const eventKey = `paypal_${eventId}`;

  // 1. Idempotency check: duplicate webhook deliveries are acknowledged cleanly without double-applying
  if (platform.isConfigured) {
    const existingEvent = await platform.getWebhookEvent(eventKey);
    if (existingEvent) {
      return {
        ok: true,
        duplicate: true,
        updated: false,
        eventId,
        eventType,
        outcome: `Duplicate PayPal webhook ${eventId} ignored idempotently.`,
      };
    }
  }

  const relatedOrderId = resource?.supplementary_data?.related_ids?.order_id || null;
  const billingAgreementId = resource?.billing_agreement_id || null;
  const resourceId = String(
    billingAgreementId || resource?.id || relatedOrderId || ''
  ).trim();

  // 2. Out-of-order stale event guard: older event timestamps must not overwrite newer state
  if (platform.isConfigured && resourceId) {
    const latestProcessedMs = await platform.getLatestWebhookTimeForResource('paypal', resourceId);
    if (latestProcessedMs !== null && eventTimeMs < latestProcessedMs) {
      await platform.saveWebhookEvent({
        eventKey,
        provider: 'paypal',
        eventId,
        eventType,
        resourceId,
        eventTimeIso,
        eventTimeMs,
        processedAt: new Date(nowMs).toISOString(),
        status: 'ignored_stale',
        outcome: `Ignored stale out-of-order event (${eventTimeIso} < ${new Date(latestProcessedMs).toISOString()})`,
      });
      return {
        ok: true,
        ignoredStale: true,
        updated: false,
        eventId,
        eventType,
        outcome: 'Ignored stale out-of-order webhook event.',
      };
    }
  }

  const candidateIds = Array.from(
    new Set([resource?.id, billingAgreementId, relatedOrderId].filter((v): v is string => typeof v === 'string' && v.trim().length > 0))
  );

  let updated = false;
  let updatedRecord: CanonicalSubscriptionRecord | undefined;
  let outcome = `Event ${eventType} acknowledged.`;

  const applyByReference = async (
    updater: (existing: CanonicalSubscriptionRecord | null, lock: any) => CanonicalSubscriptionRecord
  ) => {
    for (const refId of candidateIds) {
      const res = await updateSubscriptionByPaymentReference(refId, updater, nowMs);
      if (res.updated && res.record) {
        updated = true;
        updatedRecord = res.record;
        return true;
      }
    }
    return false;
  };

  if (eventType === 'PAYMENT.CAPTURE.REFUNDED' || eventType === 'PAYMENT.CAPTURE.REVERSED') {
    const isRefund = eventType === 'PAYMENT.CAPTURE.REFUNDED';
    await applyByReference((existing, lock) => ({
      ...(existing || {}),
      userId: lock.userId,
      userEmail: existing?.userEmail || lock.userEmail || null,
      transactionId: existing?.transactionId || lock.transactionId,
      orderId: existing?.orderId || lock.orderId || relatedOrderId,
      captureId: existing?.captureId || lock.captureId || resource?.id || null,
      paypalSubscriptionId: existing?.paypalSubscriptionId || lock.paypalSubscriptionId || null,
      paymentGateway: 'paypal',
      billingType: existing?.billingType || (existing?.paypalSubscriptionId ? 'recurring' : 'one_time'),
      plan: existing?.plan || lock.plan,
      grossAmount: existing?.grossAmount ?? lock.grossAmount ?? null,
      currency: existing?.currency || lock.currency || 'USD',
      paymentStatus: isRefund ? 'REFUNDED' : 'REVERSED',
      subscriptionStatus: isRefund ? 'refunded' : 'revoked',
      purchaseDate: existing?.purchaseDate || lock.purchaseDate,
      expiryDate: existing?.expiryDate || lock.expiryDate,
      cancelledAt: new Date(nowMs).toISOString(),
      billingCountry: existing?.billingCountry || 'US',
      verifiedAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      source: `paypal_webhook:${eventType}`,
    }));
    outcome = updated ? `Revoked entitlement for ${eventType}` : `No linked user found for ${eventType}`;
  } else if (eventType === 'PAYMENT.CAPTURE.DENIED' || eventType === 'PAYMENT.SALE.DENIED') {
    await applyByReference((existing, lock) => ({
      ...(existing || {}),
      userId: lock.userId,
      userEmail: existing?.userEmail || lock.userEmail || null,
      transactionId: existing?.transactionId || lock.transactionId,
      orderId: existing?.orderId || lock.orderId || relatedOrderId,
      captureId: existing?.captureId || lock.captureId || null,
      paypalSubscriptionId: existing?.paypalSubscriptionId || lock.paypalSubscriptionId || billingAgreementId,
      paymentGateway: 'paypal',
      billingType: existing?.billingType || (billingAgreementId ? 'recurring' : 'one_time'),
      plan: existing?.plan || lock.plan,
      grossAmount: existing?.grossAmount ?? lock.grossAmount ?? null,
      currency: existing?.currency || lock.currency || 'USD',
      paymentStatus: 'DECLINED',
      subscriptionStatus: 'suspended',
      purchaseDate: existing?.purchaseDate || lock.purchaseDate,
      expiryDate: existing?.expiryDate || lock.expiryDate,
      billingCountry: existing?.billingCountry || 'US',
      verifiedAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      source: `paypal_webhook:${eventType}`,
    }));
    outcome = updated ? `Marked payment declined/suspended for ${eventType}` : `Unlinked denied payment ${eventType}`;
  } else if (eventType === 'PAYMENT.CAPTURE.COMPLETED') {
    const grossAmount = parseFloat(resource?.amount?.value || '0');
    const currency = String(resource?.amount?.currency_code || 'USD').toUpperCase();
    const classified = classifyPayPalPlan({ grossAmount, currency });
    const purchaseDate = String(resource?.create_time || eventTimeIso);
    let customUserId =
      (typeof resource?.custom_id === 'string' && resource.custom_id.trim()) ||
      extractPayPalUserIdFromInvoiceId(resource?.invoice_id) ||
      '';

    if (!customUserId && relatedOrderId && platform.isConfigured) {
      const pending = await platform.getPendingOrder(relatedOrderId).catch(() => null);
      if (pending?.userId) {
        customUserId = pending.userId.trim();
      }
    }

    const didUpdate = await applyByReference((existing, lock) => {
      const plan = classified.plan || existing?.plan || lock.plan || 'monthly';
      const newDurationEnd = addPlanDuration(purchaseDate, plan === 'yearly' ? 'yearly' : 'monthly');
      const existingExpMs = existing?.expiryDate ? new Date(existing.expiryDate).getTime() : 0;
      const newExpMs = new Date(newDurationEnd).getTime();
      const finalExpiry =
        Number.isFinite(existingExpMs) && existingExpMs > newExpMs ? existing!.expiryDate : newDurationEnd;
      return {
        ...(existing || {}),
        userId: lock.userId,
        userEmail: existing?.userEmail || lock.userEmail || null,
        transactionId: String(resource?.id || existing?.transactionId || lock.transactionId),
        orderId: relatedOrderId || existing?.orderId || lock.orderId || null,
        captureId: String(resource?.id || existing?.captureId || lock.captureId || ''),
        paymentGateway: 'paypal',
        billingType: 'one_time',
        plan,
        grossAmount: Number.isFinite(grossAmount) && grossAmount > 0 ? grossAmount : existing?.grossAmount ?? lock.grossAmount ?? null,
        currency,
        paymentStatus: 'COMPLETED',
        subscriptionStatus: 'active',
        purchaseDate: existing?.purchaseDate || purchaseDate,
        expiryDate: finalExpiry,
        billingCountry: existing?.billingCountry || 'US',
        verifiedAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
        source: 'paypal_webhook:PAYMENT.CAPTURE.COMPLETED',
      };
    });

    if (!didUpdate && customUserId && classified.plan && resource?.id) {
      const saved = await saveVerifiedEntitlement(
        {
          userId: customUserId,
          transactionId: String(resource.id),
          orderId: relatedOrderId,
          captureId: String(resource.id),
          paymentGateway: 'paypal',
          billingType: 'one_time',
          plan: classified.plan,
          grossAmount,
          currency,
          paymentStatus: 'COMPLETED',
          subscriptionStatus: 'active',
          purchaseDate,
          startDate: purchaseDate,
          expiryDate: addPlanDuration(purchaseDate, classified.plan),
          billingCountry: 'US',
          verifiedAt: new Date(nowMs).toISOString(),
          updatedAt: new Date(nowMs).toISOString(),
          source: 'paypal_webhook:PAYMENT.CAPTURE.COMPLETED',
        },
        { allowStatusTransition: true, nowMs }
      );
      if (saved.ok && saved.record) {
        updated = true;
        updatedRecord = saved.record;
      }
    }
    outcome = updated ? 'Activated/confirmed one-time PayPal capture.' : 'Capture completed event unlinked.';
  } else if (
    eventType === 'BILLING.SUBSCRIPTION.CREATED' ||
    eventType === 'BILLING.SUBSCRIPTION.ACTIVATED' ||
    eventType === 'BILLING.SUBSCRIPTION.UPDATED' ||
    eventType === 'BILLING.SUBSCRIPTION.RENEWED' ||
    eventType === 'PAYMENT.SALE.COMPLETED'
  ) {
    const subId = String(billingAgreementId || resource?.id || '').trim();
    const billingPlanId = typeof resource?.plan_id === 'string' ? resource.plan_id.trim() : null;
    const rawAmount = parseFloat(
      resource?.amount?.total ||
        resource?.amount?.value ||
        resource?.billing_info?.last_payment?.amount?.value ||
        '0'
    );
    const rawCurrency = String(
      resource?.amount?.currency ||
        resource?.amount?.currency_code ||
        resource?.billing_info?.last_payment?.amount?.currency_code ||
        'USD'
    ).toUpperCase();
    let classified = classifyPayPalPlan({
      grossAmount: rawAmount,
      currency: rawCurrency,
      billingPlanId,
      monthlyPlanId: creds.monthlyPlanId,
      yearlyPlanId: creds.yearlyPlanId,
    });
    let nextBilling =
      typeof resource?.billing_info?.next_billing_time === 'string'
        ? resource.billing_info.next_billing_time
        : null;
    let customUserId =
      (typeof resource?.custom_id === 'string' && resource.custom_id.trim()) ||
      (typeof resource?.custom === 'string' && resource.custom.trim()) ||
      extractPayPalUserIdFromInvoiceId(resource?.invoice_number || resource?.invoice_id) ||
      '';
    let resolvedPayerEmail =
      typeof resource?.subscriber?.email_address === 'string'
        ? resource.subscriber.email_address.trim().toLowerCase()
        : null;
    let resolvedPayerId =
      typeof resource?.subscriber?.payer_id === 'string' ? resource.subscriber.payer_id.trim() : null;

    if (!customUserId && subId && platform.isConfigured) {
      const pending = await platform.getPendingOrder(subId).catch(() => null);
      if (pending?.userId) {
        customUserId = pending.userId.trim();
      }
    }

    // Enrich missing plan, custom_id, or next_billing_time from live PayPal Subscription API on renewals/sales
    if (
      eventType !== 'BILLING.SUBSCRIPTION.CREATED' &&
      subId &&
      creds.clientId &&
      creds.clientSecret &&
      (!nextBilling || !classified.plan || !customUserId)
    ) {
      try {
        const liveSub = await verifyPayPalIdentifier(subId, creds, { fetchImpl, nowMs });
        if (liveSub.ok && liveSub.record) {
          if (!classified.plan && (liveSub.record.plan === 'monthly' || liveSub.record.plan === 'yearly')) {
            classified = { plan: liveSub.record.plan };
          }
          if (!nextBilling && liveSub.record.nextBillingDate) {
            nextBilling = liveSub.record.nextBillingDate;
          }
          if (!customUserId && liveSub.record.customUserId) {
            customUserId = liveSub.record.customUserId;
          }
          if (!resolvedPayerEmail && liveSub.record.payerEmail) {
            resolvedPayerEmail = liveSub.record.payerEmail;
          }
          if (!resolvedPayerId && liveSub.record.payerId) {
            resolvedPayerId = liveSub.record.payerId;
          }
        }
      } catch {
        // Non-fatal: proceed with webhook fields & existing lock
      }
    }

    // BILLING.SUBSCRIPTION.CREATED before activation is pending — never activate prematurely!
    if (eventType === 'BILLING.SUBSCRIPTION.CREATED' && String(resource?.status || '').toUpperCase() !== 'ACTIVE') {
      outcome = `Recorded pending PayPal subscription creation (${subId}).`;
    } else {
      const didUpdate = await applyByReference((existing, lock) => {
        const plan =
          classified.plan ||
          (existing?.plan === 'yearly'
            ? 'yearly'
            : existing?.plan === 'monthly'
              ? 'monthly'
              : lock.plan === 'yearly'
                ? 'yearly'
                : 'monthly');
        const existingExpiryMs = new Date(existing?.expiryDate || 0).getTime();
        const isRenewalEvent =
          eventType === 'BILLING.SUBSCRIPTION.RENEWED' || eventType === 'PAYMENT.SALE.COMPLETED';
        const renewalBaseIso =
          isRenewalEvent && Number.isFinite(existingExpiryMs) && existingExpiryMs > nowMs
            ? new Date(existingExpiryMs).toISOString()
            : eventTimeIso;
        const computedExpiry =
          nextBilling && Number.isFinite(new Date(nextBilling).getTime())
            ? nextBilling
            : addPlanDuration(renewalBaseIso, plan);
        const computedExpiryMs = new Date(computedExpiry).getTime();
        const finalExpiry =
          Number.isFinite(existingExpiryMs) && existingExpiryMs > computedExpiryMs
            ? existing!.expiryDate
            : computedExpiry;

        return {
          ...(existing || {}),
          userId: lock.userId,
          userEmail: existing?.userEmail || lock.userEmail || null,
          transactionId: existing?.transactionId || lock.transactionId || subId,
          paypalSubscriptionId: subId || existing?.paypalSubscriptionId || lock.paypalSubscriptionId || null,
          subscriptionId: subId || existing?.subscriptionId || lock.subscriptionId || null,
          billingPlanId: billingPlanId || existing?.billingPlanId || null,
          paymentGateway: 'paypal',
          billingType: 'recurring',
          plan,
          grossAmount: Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : existing?.grossAmount ?? lock.grossAmount ?? null,
          currency: rawCurrency,
          paymentStatus: 'COMPLETED',
          subscriptionStatus: 'active',
          purchaseDate: existing?.purchaseDate || lock.purchaseDate || eventTimeIso,
          expiryDate: finalExpiry,
          nextBillingDate: nextBilling || finalExpiry,
          cancelledAt: null,
          billingCountry: existing?.billingCountry || 'US',
          verifiedAt: new Date(nowMs).toISOString(),
          updatedAt: new Date(nowMs).toISOString(),
          source: `paypal_webhook:${eventType}`,
        };
      });

      if (!didUpdate && customUserId && classified.plan && subId) {
        const expiryDate =
          nextBilling && Number.isFinite(new Date(nextBilling).getTime())
            ? nextBilling
            : addPlanDuration(eventTimeIso, classified.plan);
        const saved = await saveVerifiedEntitlement(
          {
            userId: customUserId,
            userEmail: resolvedPayerEmail,
            payerEmail: resolvedPayerEmail,
            payerId: resolvedPayerId,
            transactionId: subId,
            paypalSubscriptionId: subId,
            subscriptionId: subId,
            billingPlanId,
            paymentGateway: 'paypal',
            billingType: 'recurring',
            plan: classified.plan,
            grossAmount: Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : classified.plan === 'monthly' ? MONTHLY_PRICE_USD : YEARLY_PRICE_USD,
            currency: rawCurrency,
            paymentStatus: 'COMPLETED',
            subscriptionStatus: 'active',
            purchaseDate: eventTimeIso,
            startDate: eventTimeIso,
            expiryDate,
            nextBillingDate: nextBilling || expiryDate,
            billingCountry: 'US',
            verifiedAt: new Date(nowMs).toISOString(),
            updatedAt: new Date(nowMs).toISOString(),
            source: `paypal_webhook:${eventType}`,
          },
          { allowStatusTransition: true, nowMs }
        );
        if (saved.ok && saved.record) {
          updated = true;
          updatedRecord = saved.record;
        }
      }
      outcome = updated ? `Processed recurring event ${eventType}` : `No linked subscription found for ${eventType}`;
    }
  } else if (
    eventType === 'BILLING.SUBSCRIPTION.CANCELLED' ||
    eventType === 'BILLING.SUBSCRIPTION.SUSPENDED' ||
    eventType === 'BILLING.SUBSCRIPTION.EXPIRED'
  ) {
    const newStatus: CanonicalSubscriptionStatus =
      eventType === 'BILLING.SUBSCRIPTION.CANCELLED'
        ? 'cancelled'
        : eventType === 'BILLING.SUBSCRIPTION.SUSPENDED'
          ? 'suspended'
          : 'expired';

    await applyByReference((existing, lock) => ({
      ...(existing || {}),
      userId: lock.userId,
      userEmail: existing?.userEmail || lock.userEmail || null,
      transactionId: existing?.transactionId || lock.transactionId,
      paypalSubscriptionId: existing?.paypalSubscriptionId || lock.paypalSubscriptionId || resource?.id || null,
      subscriptionId: existing?.subscriptionId || lock.subscriptionId || resource?.id || null,
      paymentGateway: 'paypal',
      billingType: existing?.billingType || 'recurring',
      plan: existing?.plan || lock.plan,
      grossAmount: existing?.grossAmount ?? lock.grossAmount ?? null,
      currency: existing?.currency || lock.currency || 'USD',
      paymentStatus: newStatus.toUpperCase(),
      subscriptionStatus: newStatus,
      purchaseDate: existing?.purchaseDate || lock.purchaseDate,
      // IMPORTANT: Cancelled subscriptions preserve paid-through expiryDate until term ends!
      expiryDate:
        newStatus === 'expired'
          ? new Date(Math.min(nowMs - 1000, new Date(existing?.expiryDate || lock.expiryDate || nowMs).getTime())).toISOString()
          : existing?.expiryDate || lock.expiryDate,
      nextBillingDate: null,
      cancelledAt: newStatus === 'cancelled' ? new Date(nowMs).toISOString() : existing?.cancelledAt || null,
      billingCountry: existing?.billingCountry || 'US',
      verifiedAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      source: `paypal_webhook:${eventType}`,
    }));
    outcome = updated ? `Updated subscription to ${newStatus}` : `Unlinked lifecycle event ${eventType}`;
  }

  if (platform.isConfigured) {
    await platform.saveWebhookEvent({
      eventKey,
      provider: 'paypal',
      eventId,
      eventType,
      resourceId: resourceId || null,
      eventTimeIso,
      eventTimeMs,
      processedAt: new Date(nowMs).toISOString(),
      status: updated ? 'processed' : 'ignored_unlinked',
      outcome,
    });
  }

  return {
    ok: true,
    duplicate: false,
    updated,
    eventId,
    eventType,
    outcome,
    record: updatedRecord,
  };
}

export interface PayPalReconciliationResult {
  ok: boolean;
  reconciled: boolean;
  providerUnavailable?: boolean;
  code?: string;
  message: string;
  record?: CanonicalSubscriptionRecord | null;
}

/**
 * Reconciles an existing PayPal subscription or transaction directly against the PayPal API
 * to catch missed webhooks (renewals, cancellations, refunds, reversals, expirations).
 * NEVER downgrades or overwrites a previously verified entitlement if PayPal is temporarily unavailable.
 */
export async function reconcilePayPalEntitlementFromApi(
  referenceId: string,
  creds: PayPalCredentials,
  options: { fetchImpl?: FetchLike; nowMs?: number } = {}
): Promise<PayPalReconciliationResult> {
  const cleanRef = (referenceId || '').trim();
  const nowMs = options.nowMs ?? Date.now();
  if (!cleanRef) {
    return { ok: false, reconciled: false, code: 'REFERENCE_REQUIRED', message: 'A PayPal reference ID is required.' };
  }

  const verifyRes = await verifyPayPalIdentifier(cleanRef, creds, options);

  // CRITICAL: Never treat a temporary PayPal outage or missing config as a cancellation or downgrade
  if (verifyRes.apiUnavailable || verifyRes.code === 'PAYPAL_CONFIG_MISSING' || verifyRes.code === 'PAYPAL_UNAVAILABLE') {
    return {
      ok: false,
      reconciled: false,
      providerUnavailable: true,
      code: verifyRes.code || 'PAYPAL_UNAVAILABLE',
      message: verifyRes.message || 'PayPal API is temporarily unavailable; existing verified entitlement preserved.',
    };
  }

  if (verifyRes.ok && verifyRes.record) {
    const rec = verifyRes.record;
    const upd = await updateSubscriptionByPaymentReference(
      cleanRef,
      (existing, lock) => ({
        ...(existing || {}),
        userId: lock.userId,
        userEmail: existing?.userEmail || lock.userEmail || null,
        providerCustomerId: rec.payerId || existing?.providerCustomerId || lock.providerCustomerId || null,
        payerId: rec.payerId || existing?.payerId || lock.payerId || null,
        payerEmail: rec.payerEmail || existing?.payerEmail || lock.payerEmail || null,
        transactionId: existing?.transactionId || rec.transactionId,
        orderId: rec.orderId || existing?.orderId || lock.orderId || null,
        captureId: rec.captureId || existing?.captureId || lock.captureId || null,
        paypalSubscriptionId: rec.paypalSubscriptionId || existing?.paypalSubscriptionId || lock.paypalSubscriptionId || null,
        subscriptionId: rec.paypalSubscriptionId || existing?.subscriptionId || lock.subscriptionId || null,
        billingPlanId: rec.billingPlanId || existing?.billingPlanId || null,
        paymentGateway: 'paypal',
        billingType: rec.paypalSubscriptionId ? 'recurring' : existing?.billingType || 'one_time',
        providerMode: creds.mode,
        plan: rec.plan,
        grossAmount: rec.grossAmount,
        currency: rec.currency,
        paymentStatus: rec.paymentStatus,
        subscriptionStatus: rec.subscriptionStatus,
        purchaseDate: rec.purchaseDate || existing?.purchaseDate || lock.purchaseDate,
        startDate: rec.startDate || existing?.startDate || rec.purchaseDate,
        expiryDate: rec.expiryDate,
        nextBillingDate: rec.nextBillingDate,
        cancelledAt: rec.cancelledAt || existing?.cancelledAt || null,
        billingCountry: existing?.billingCountry || 'US',
        verifiedAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
        source: 'paypal_api_reconcile',
        originalMetadata: {
          ...(existing?.originalMetadata || {}),
          lastReconciledAt: new Date(nowMs).toISOString(),
          providerStatus: rec.paymentStatus,
          providerMode: creds.mode,
        },
      }),
      nowMs
    );

    return {
      ok: true,
      reconciled: upd.updated,
      code: upd.updated ? 'RECONCILED_ACTIVE' : upd.reason || 'NOT_LINKED',
      message: upd.updated
        ? `Reconciled PayPal record (${rec.subscriptionStatus}) against live PayPal API.`
        : 'PayPal record verified, but not yet linked to an internal user account.',
      record: upd.record || null,
    };
  }

  // Confirmed provider-side revocation/refund/reversal/expiration/suspension
  if (
    verifyRes.code === 'PAYMENT_REFUNDED' ||
    verifyRes.code === 'PAYMENT_REVERSED' ||
    verifyRes.code === 'SUBSCRIPTION_SUSPENDED' ||
    verifyRes.code === 'SUBSCRIPTION_EXPIRED'
  ) {
    const mappedStatus: CanonicalSubscriptionStatus =
      verifyRes.code === 'PAYMENT_REFUNDED'
        ? 'refunded'
        : verifyRes.code === 'PAYMENT_REVERSED'
          ? 'revoked'
          : verifyRes.code === 'SUBSCRIPTION_SUSPENDED'
            ? 'suspended'
            : 'expired';
    const mappedPayStatus =
      verifyRes.code === 'PAYMENT_REFUNDED'
        ? 'REFUNDED'
        : verifyRes.code === 'PAYMENT_REVERSED'
          ? 'REVERSED'
          : verifyRes.code === 'SUBSCRIPTION_SUSPENDED'
            ? 'SUSPENDED'
            : 'EXPIRED';

    const upd = await updateSubscriptionByPaymentReference(
      cleanRef,
      (existing, lock) => ({
        ...(existing || {}),
        userId: lock.userId,
        userEmail: existing?.userEmail || lock.userEmail || null,
        transactionId: existing?.transactionId || lock.transactionId,
        orderId: existing?.orderId || lock.orderId || null,
        captureId: existing?.captureId || lock.captureId || null,
        paypalSubscriptionId: existing?.paypalSubscriptionId || lock.paypalSubscriptionId || null,
        subscriptionId: existing?.subscriptionId || lock.subscriptionId || null,
        paymentGateway: 'paypal',
        providerMode: creds.mode,
        plan: existing?.plan || lock.plan,
        grossAmount: existing?.grossAmount ?? lock.grossAmount ?? null,
        currency: existing?.currency || lock.currency || 'USD',
        paymentStatus: mappedPayStatus,
        subscriptionStatus: mappedStatus,
        purchaseDate: existing?.purchaseDate || lock.purchaseDate,
        expiryDate:
          mappedStatus === 'refunded' || mappedStatus === 'revoked'
            ? new Date(nowMs - 1000).toISOString()
            : existing?.expiryDate || lock.expiryDate,
        nextBillingDate: null,
        billingCountry: existing?.billingCountry || 'US',
        verifiedAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
        source: `paypal_api_reconcile:${verifyRes.code}`,
      }),
      nowMs
    );

    return {
      ok: true,
      reconciled: upd.updated,
      code: verifyRes.code,
      message: verifyRes.message || `Reconciled confirmed provider status: ${mappedStatus}.`,
      record: upd.record || null,
    };
  }

  return {
    ok: false,
    reconciled: false,
    code: verifyRes.code || 'PAYMENT_NOT_FOUND',
    message: verifyRes.message || 'PayPal transaction could not be located.',
  };
}

