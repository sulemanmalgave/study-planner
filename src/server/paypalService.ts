import type { CanonicalSubscriptionStatus } from './subscriptionStore.js';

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

export async function getPayPalAccessToken(
  creds: PayPalCredentials,
  fetchImpl: FetchLike = fetch
): Promise<{ ok: true; accessToken: string } | { ok: false; apiUnavailable: boolean; message: string }> {
  if (!creds.clientId || !creds.clientSecret) {
    return {
      ok: false,
      apiUnavailable: true,
      message: 'PayPal API credentials are not configured on the server.',
    };
  }

  try {
    const auth = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64');
    const res = await fetchImpl(`${creds.apiBase}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });

    if (!res.ok) {
      return {
        ok: false,
        apiUnavailable: res.status >= 500 || res.status === 429 || res.status === 401,
        message: `PayPal OAuth failed with HTTP ${res.status}`,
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

      // Best-effort parent order lookup to obtain payer email, payer ID, and custom_id
      let payerEmail: string | null = null;
      let payerId: string | null = null;
      let customUserId: string | null =
        typeof captureData.custom_id === 'string' ? captureData.custom_id.trim() : null;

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
            if (!customUserId && typeof parentOrder.purchase_units?.[0]?.custom_id === 'string') {
              customUserId = parentOrder.purchase_units[0].custom_id.trim();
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
      const customUserId = typeof unit?.custom_id === 'string' ? unit.custom_id.trim() : null;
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
): Promise<{ verified: boolean; code?: string; message?: string }> {
  const webhookId = (creds.webhookId || '').trim();
  if (!webhookId) {
    return {
      verified: false,
      code: 'WEBHOOK_NOT_CONFIGURED',
      message: 'PAYPAL_WEBHOOK_ID is not configured on the server.',
    };
  }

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

  const tokenResult = await getPayPalAccessToken(creds, fetchImpl);
  if (!tokenResult.ok) {
    return {
      verified: false,
      code: 'PAYPAL_UNAVAILABLE',
      message: 'message' in tokenResult ? tokenResult.message : 'PayPal OAuth unavailable.',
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
        code: 'WEBHOOK_VERIFICATION_HTTP_ERROR',
        message: `PayPal webhook verification returned HTTP ${verifyRes.status}.`,
      };
    }

    const verifyData = (await verifyRes.json()) as any;
    if (verifyData?.verification_status === 'SUCCESS') {
      return { verified: true };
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
