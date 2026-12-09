import type { CanonicalSubscriptionStatus } from './subscriptionStore.js';
import type { FetchLike } from './paypalService.js';

export interface RazorpayCredentials {
  keyId?: string;
  keySecret?: string;
}

export interface RazorpayVerifiedRecord {
  transactionId: string;
  orderId: string | null;
  captureId: string | null;
  razorpaySubscriptionId: string | null;
  billingPlanId: string | null;
  providerCustomerId: string | null;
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

export interface RazorpayVerificationResult {
  ok: boolean;
  code?:
    | 'RAZORPAY_CONFIG_MISSING'
    | 'RAZORPAY_UNAVAILABLE'
    | 'PAYMENT_NOT_FOUND'
    | 'PAYMENT_PENDING'
    | 'PAYMENT_NOT_COMPLETED'
    | 'PAYMENT_REFUNDED'
    | 'PAYMENT_REVERSED'
    | 'SUBSCRIPTION_SUSPENDED'
    | 'SUBSCRIPTION_EXPIRED'
    | 'INVALID_CURRENCY'
    | 'UNRECOGNIZED_PLAN_AMOUNT';
  message?: string;
  apiUnavailable?: boolean;
  isEntitled?: boolean;
  record?: RazorpayVerifiedRecord;
}

// India pricing: Monthly ₹99 (9900 paise), Yearly ₹999 (99900 paise)
const MONTHLY_PRICE_INR = 99;
const YEARLY_PRICE_INR = 999;

export function addRazorpayPlanDuration(startIso: string, plan: 'monthly' | 'yearly'): string {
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

export function classifyRazorpayPlan(params: {
  amountPaise?: number | null;
  currency?: string | null;
  planId?: string | null;
  monthlyPlanId?: string;
  yearlyPlanId?: string;
}): { plan: 'monthly' | 'yearly' | null; amountInr: number; reason?: string } {
  const currency = String(params.currency || 'INR').trim().toUpperCase();
  const amountPaise = typeof params.amountPaise === 'number' ? params.amountPaise : NaN;
  const amountInr = Number.isFinite(amountPaise) ? amountPaise / 100 : NaN;

  const planId = (params.planId || '').trim();
  if (planId) {
    if (params.monthlyPlanId && planId === params.monthlyPlanId.trim()) {
      return { plan: 'monthly', amountInr: Number.isFinite(amountInr) ? amountInr : MONTHLY_PRICE_INR };
    }
    if (params.yearlyPlanId && planId === params.yearlyPlanId.trim()) {
      return { plan: 'yearly', amountInr: Number.isFinite(amountInr) ? amountInr : YEARLY_PRICE_INR };
    }
  }

  if (currency !== 'INR') {
    return { plan: null, amountInr: 0, reason: `Expected Razorpay payment in INR, got ${currency}.` };
  }

  if (!Number.isFinite(amountInr) || amountInr <= 0) {
    return { plan: null, amountInr: 0, reason: 'Missing Razorpay payment amount.' };
  }

  if (Math.abs(amountInr - MONTHLY_PRICE_INR) <= 1) {
    return { plan: 'monthly', amountInr };
  }
  if (Math.abs(amountInr - YEARLY_PRICE_INR) <= 5) {
    return { plan: 'yearly', amountInr };
  }

  return {
    plan: null,
    amountInr,
    reason: `Unrecognized Razorpay amount ₹${amountInr.toFixed(2)} INR (expected ₹99 Monthly or ₹999 Yearly).`,
  };
}

function buildAuthHeader(creds: RazorpayCredentials): string {
  return 'Basic ' + Buffer.from(`${creds.keyId}:${creds.keySecret}`).toString('base64');
}

function evaluateRazorpayPaymentObject(
  paymentData: any,
  nowMs: number
): RazorpayVerificationResult {
  const status = String(paymentData?.status || '').toLowerCase().trim();
  const refundStatus = String(paymentData?.refund_status || '').toLowerCase().trim();
  const amountRefunded = Number(paymentData?.amount_refunded || 0);

  if (status === 'refunded' || refundStatus === 'full' || refundStatus === 'partial' || amountRefunded > 0) {
    return {
      ok: false,
      code: 'PAYMENT_REFUNDED',
      isEntitled: false,
      message: 'Refund or reversal detected for this Razorpay payment. Refunded purchases are not eligible for Premium access.',
    };
  }

  if (status === 'created') {
    return {
      ok: false,
      code: 'PAYMENT_PENDING',
      isEntitled: false,
      message: 'Payment found, but it is still pending completion. Please wait for the payment to clear.',
    };
  }

  if (status !== 'captured' && status !== 'authorized') {
    return {
      ok: false,
      code: 'PAYMENT_NOT_COMPLETED',
      isEntitled: false,
      message: `Payment found, but its status is "${status || 'unknown'}". Only completed payments can activate Premium.`,
    };
  }

  const classified = classifyRazorpayPlan({
    amountPaise: Number(paymentData.amount || 0),
    currency: paymentData.currency || 'INR',
  });

  if (!classified.plan) {
    return {
      ok: false,
      code: String(paymentData.currency || 'INR').toUpperCase() !== 'INR' ? 'INVALID_CURRENCY' : 'UNRECOGNIZED_PLAN_AMOUNT',
      isEntitled: false,
      message: classified.reason || 'Unable to verify Study Planner plan from Razorpay payment amount.',
    };
  }

  const createdSec = Number(paymentData.created_at);
  const createdMs = Number.isFinite(createdSec) && createdSec > 0 ? createdSec * 1000 : nowMs;
  const purchaseDate = new Date(createdMs).toISOString();
  const expiryDate = addRazorpayPlanDuration(purchaseDate, classified.plan);
  const expiryMs = new Date(expiryDate).getTime();

  const payerEmail =
    typeof paymentData.email === 'string' && paymentData.email.trim()
      ? paymentData.email.trim().toLowerCase()
      : null;
  const customUserId =
    typeof paymentData.notes?.userId === 'string' && paymentData.notes.userId.trim()
      ? paymentData.notes.userId.trim()
      : null;
  const providerCustomerId =
    typeof paymentData.customer_id === 'string' && paymentData.customer_id.trim()
      ? paymentData.customer_id.trim()
      : null;

  const baseRecord: RazorpayVerifiedRecord = {
    transactionId: String(paymentData.id),
    orderId: typeof paymentData.order_id === 'string' ? paymentData.order_id.trim() : null,
    captureId: String(paymentData.id),
    razorpaySubscriptionId: null,
    billingPlanId: null,
    providerCustomerId,
    payerEmail,
    customUserId,
    plan: classified.plan,
    grossAmount: classified.amountInr,
    currency: String(paymentData.currency || 'INR').toUpperCase(),
    paymentStatus: status.toUpperCase(),
    subscriptionStatus: expiryMs > nowMs ? 'active' : 'expired',
    purchaseDate,
    startDate: purchaseDate,
    expiryDate,
    nextBillingDate: null,
    cancelledAt: null,
  };

  if (expiryMs <= nowMs) {
    return {
      ok: false,
      code: 'SUBSCRIPTION_EXPIRED',
      isEntitled: false,
      message: `Subscription expired on ${new Date(expiryDate).toLocaleDateString()}. Please renew to restore Premium access.`,
      record: baseRecord,
    };
  }

  return {
    ok: true,
    isEntitled: true,
    record: baseRecord,
  };
}

async function verifyRazorpayPaymentById(
  paymentId: string,
  authHeader: string,
  fetchImpl: FetchLike,
  nowMs: number
): Promise<RazorpayVerificationResult> {
  try {
    const res = await fetchImpl(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`,
      { headers: { Authorization: authHeader } }
    );
    if (res.status === 404 || res.status === 400) {
      return { ok: false, code: 'PAYMENT_NOT_FOUND', message: 'Razorpay Payment ID not found.' };
    }
    if (!res.ok) {
      return {
        ok: false,
        code: 'RAZORPAY_UNAVAILABLE',
        apiUnavailable: true,
        message: `Razorpay verification is temporarily unavailable (HTTP ${res.status}).`,
      };
    }
    const paymentData = (await res.json()) as any;
    return evaluateRazorpayPaymentObject(paymentData, nowMs);
  } catch (err) {
    return {
      ok: false,
      code: 'RAZORPAY_UNAVAILABLE',
      apiUnavailable: true,
      message: `Razorpay API temporarily unavailable: ${(err as Error)?.message || 'network error'}`,
    };
  }
}

async function verifyRazorpayOrderById(
  orderId: string,
  authHeader: string,
  fetchImpl: FetchLike,
  nowMs: number
): Promise<RazorpayVerificationResult> {
  try {
    const orderRes = await fetchImpl(
      `https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}`,
      { headers: { Authorization: authHeader } }
    );
    if (orderRes.status === 404 || orderRes.status === 400) {
      return { ok: false, code: 'PAYMENT_NOT_FOUND', message: 'Razorpay Order ID not found.' };
    }
    if (!orderRes.ok) {
      return {
        ok: false,
        code: 'RAZORPAY_UNAVAILABLE',
        apiUnavailable: true,
        message: `Razorpay Orders API temporarily unavailable (HTTP ${orderRes.status}).`,
      };
    }

    const orderData = (await orderRes.json()) as any;
    const paymentsRes = await fetchImpl(
      `https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}/payments`,
      { headers: { Authorization: authHeader } }
    );

    if (!paymentsRes.ok) {
      if (paymentsRes.status >= 500 || paymentsRes.status === 429) {
        return {
          ok: false,
          code: 'RAZORPAY_UNAVAILABLE',
          apiUnavailable: true,
          message: 'Razorpay Orders API temporarily unavailable.',
        };
      }
      return {
        ok: false,
        code: 'PAYMENT_NOT_COMPLETED',
        message: 'Razorpay order found, but no completed payment was recorded for it.',
      };
    }

    const paymentsPayload = (await paymentsRes.json()) as any;
    const items: any[] = Array.isArray(paymentsPayload?.items) ? paymentsPayload.items : [];
    if (items.length === 0) {
      const orderStatus = String(orderData?.status || '').toLowerCase();
      return {
        ok: false,
        code: orderStatus === 'created' || orderStatus === 'attempted' ? 'PAYMENT_PENDING' : 'PAYMENT_NOT_COMPLETED',
        message: 'Order found, but payment was not completed.',
      };
    }

    // Prefer captured/authorized payment; otherwise inspect refunded/latest payment to give exact reason
    const sorted = [...items].sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
    const refunded = sorted.find(
      (p) =>
        String(p.status || '').toLowerCase() === 'refunded' ||
        Number(p.amount_refunded || 0) > 0 ||
        Boolean(p.refund_status)
    );
    if (refunded) {
      return evaluateRazorpayPaymentObject(refunded, nowMs);
    }

    const captured = sorted.find(
      (p) => String(p.status || '').toLowerCase() === 'captured' || String(p.status || '').toLowerCase() === 'authorized'
    );
    const chosen = captured || sorted[0];
    // Preserve order notes userId if payment notes omit it
    if (!chosen.notes?.userId && orderData?.notes?.userId) {
      chosen.notes = { ...(chosen.notes || {}), userId: orderData.notes.userId };
    }
    if (!chosen.order_id) {
      chosen.order_id = orderData.id || orderId;
    }
    return evaluateRazorpayPaymentObject(chosen, nowMs);
  } catch (err) {
    return {
      ok: false,
      code: 'RAZORPAY_UNAVAILABLE',
      apiUnavailable: true,
      message: `Razorpay API temporarily unavailable: ${(err as Error)?.message || 'network error'}`,
    };
  }
}

async function verifyRazorpaySubscriptionById(
  subscriptionId: string,
  authHeader: string,
  fetchImpl: FetchLike,
  nowMs: number
): Promise<RazorpayVerificationResult> {
  try {
    const res = await fetchImpl(
      `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
      { headers: { Authorization: authHeader } }
    );
    if (res.status === 404 || res.status === 400) {
      return { ok: false, code: 'PAYMENT_NOT_FOUND', message: 'Razorpay Subscription ID not found.' };
    }
    if (!res.ok) {
      return {
        ok: false,
        code: 'RAZORPAY_UNAVAILABLE',
        apiUnavailable: true,
        message: `Razorpay Subscriptions API temporarily unavailable (HTTP ${res.status}).`,
      };
    }

    const sub = (await res.json()) as any;
    const rawStatus = String(sub.status || '').toLowerCase().trim();
    const currentStartSec = Number(sub.current_start || sub.start_at || sub.created_at || 0);
    const currentEndSec = Number(sub.current_end || sub.end_at || 0);
    const startIso = currentStartSec > 0 ? new Date(currentStartSec * 1000).toISOString() : new Date(nowMs).toISOString();

    // Determine plan from billing period or notes (never invent invalid plans)
    const durationDays =
      currentStartSec > 0 && currentEndSec > currentStartSec
        ? (currentEndSec - currentStartSec) / 86400
        : 0;
    const planFromNotes = String(sub.notes?.planType || sub.notes?.plan || '').toLowerCase();
    const plan: 'monthly' | 'yearly' =
      planFromNotes === 'monthly' || (durationDays > 0 && durationDays <= 45)
        ? 'monthly'
        : 'yearly';

    const expiryIso =
      currentEndSec > 0
        ? new Date(currentEndSec * 1000).toISOString()
        : addRazorpayPlanDuration(startIso, plan);
    const expiryMs = new Date(expiryIso).getTime();

    const payerEmail =
      typeof sub.notes?.userEmail === 'string' && sub.notes.userEmail.trim()
        ? sub.notes.userEmail.trim().toLowerCase()
        : null;
    const customUserId =
      typeof sub.notes?.userId === 'string' && sub.notes.userId.trim()
        ? sub.notes.userId.trim()
        : null;
    const providerCustomerId =
      typeof sub.customer_id === 'string' && sub.customer_id.trim() ? sub.customer_id.trim() : null;

    if (rawStatus === 'created' || rawStatus === 'pending' || rawStatus === 'authenticated') {
      return {
        ok: false,
        code: 'PAYMENT_PENDING',
        isEntitled: false,
        message: `Razorpay subscription is currently "${rawStatus}" and payment has not completed yet.`,
      };
    }

    if (rawStatus === 'halted' || rawStatus === 'paused') {
      return {
        ok: false,
        code: 'SUBSCRIPTION_SUSPENDED',
        isEntitled: false,
        message: `Razorpay subscription is currently ${rawStatus}. Please update your payment method to resume Premium.`,
      };
    }

    if (rawStatus !== 'active' && rawStatus !== 'cancelled' && rawStatus !== 'completed') {
      return {
        ok: false,
        code: rawStatus === 'expired' ? 'SUBSCRIPTION_EXPIRED' : 'PAYMENT_NOT_COMPLETED',
        isEntitled: false,
        message: `Razorpay subscription status is "${rawStatus || 'unknown'}".`,
      };
    }

    const canonicalStatus: CanonicalSubscriptionStatus =
      rawStatus === 'cancelled'
        ? expiryMs > nowMs
          ? 'cancelled'
          : 'expired'
        : expiryMs > nowMs
          ? 'active'
          : 'expired';

    const record: RazorpayVerifiedRecord = {
      transactionId: String(sub.id || subscriptionId),
      orderId: null,
      captureId: null,
      razorpaySubscriptionId: String(sub.id || subscriptionId),
      billingPlanId: typeof sub.plan_id === 'string' ? sub.plan_id.trim() : null,
      providerCustomerId,
      payerEmail,
      customUserId,
      plan,
      grossAmount: plan === 'monthly' ? MONTHLY_PRICE_INR : YEARLY_PRICE_INR,
      currency: 'INR',
      paymentStatus: rawStatus.toUpperCase(),
      subscriptionStatus: canonicalStatus,
      purchaseDate: startIso,
      startDate: startIso,
      expiryDate: expiryIso,
      nextBillingDate: rawStatus === 'active' && Number(sub.charge_at) > 0 ? new Date(Number(sub.charge_at) * 1000).toISOString() : null,
      cancelledAt: rawStatus === 'cancelled' && Number(sub.ended_at) > 0 ? new Date(Number(sub.ended_at) * 1000).toISOString() : null,
    };

    if (expiryMs <= nowMs) {
      return {
        ok: false,
        code: 'SUBSCRIPTION_EXPIRED',
        isEntitled: false,
        message: `Subscription expired on ${new Date(expiryIso).toLocaleDateString()}. Please renew to restore Premium access.`,
        record,
      };
    }

    return {
      ok: true,
      isEntitled: true,
      record,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'RAZORPAY_UNAVAILABLE',
      apiUnavailable: true,
      message: `Razorpay Subscriptions API temporarily unavailable: ${(err as Error)?.message || 'network error'}`,
    };
  }
}

/**
 * Verifies any Razorpay identifier (Payment ID `pay_...`, Order ID `order_...`,
 * or Subscription ID `sub_...`) without rejecting non-prefixed inputs blindly.
 */
export async function verifyRazorpayIdentifier(
  identifier: string,
  creds: RazorpayCredentials,
  options: { fetchImpl?: FetchLike; nowMs?: number } = {}
): Promise<RazorpayVerificationResult> {
  const cleanId = (identifier || '').trim();
  const fetchImpl = options.fetchImpl || fetch;
  const nowMs = options.nowMs ?? Date.now();

  if (!cleanId) {
    return { ok: false, code: 'PAYMENT_NOT_FOUND', message: 'Razorpay identifier is required.' };
  }

  if (!creds.keyId || !creds.keySecret) {
    return {
      ok: false,
      code: 'RAZORPAY_CONFIG_MISSING',
      apiUnavailable: true,
      message: 'Server verification credentials for Razorpay are missing.',
    };
  }

  const authHeader = buildAuthHeader(creds);

  // Order attempts by identifier type, falling back across official Razorpay endpoints when ambiguous
  const attempts: Array<() => Promise<RazorpayVerificationResult>> = [];
  if (cleanId.startsWith('pay_')) {
    attempts.push(() => verifyRazorpayPaymentById(cleanId, authHeader, fetchImpl, nowMs));
  } else if (cleanId.startsWith('order_')) {
    attempts.push(() => verifyRazorpayOrderById(cleanId, authHeader, fetchImpl, nowMs));
  } else if (cleanId.startsWith('sub_')) {
    attempts.push(() => verifyRazorpaySubscriptionById(cleanId, authHeader, fetchImpl, nowMs));
  } else {
    attempts.push(
      () => verifyRazorpayPaymentById(cleanId, authHeader, fetchImpl, nowMs),
      () => verifyRazorpayOrderById(cleanId, authHeader, fetchImpl, nowMs),
      () => verifyRazorpaySubscriptionById(cleanId, authHeader, fetchImpl, nowMs)
    );
  }

  let sawUnavailable = false;
  for (const run of attempts) {
    const result = await run();
    if (result.ok) return result;
    if (result.apiUnavailable) {
      sawUnavailable = true;
      continue;
    }
    if (result.code && result.code !== 'PAYMENT_NOT_FOUND') {
      return result;
    }
  }

  if (sawUnavailable) {
    return {
      ok: false,
      code: 'RAZORPAY_UNAVAILABLE',
      apiUnavailable: true,
      message: 'Razorpay verification service is temporarily unavailable. Please try again shortly.',
    };
  }

  return {
    ok: false,
    code: 'PAYMENT_NOT_FOUND',
    message: 'Payment ID not found on Razorpay. Please check the Payment ID, Order ID, or Subscription ID from your receipt.',
  };
}

/**
 * Searches recent Razorpay payments for a verified user email address.
 * Only considers captured, non-refunded, INR payments matching Study Planner's ₹99/₹999 pricing.
 */
export async function searchRazorpayPaymentByEmail(
  verifiedEmail: string,
  creds: RazorpayCredentials,
  options: { fetchImpl?: FetchLike; nowMs?: number } = {}
): Promise<RazorpayVerificationResult> {
  const cleanEmail = (verifiedEmail || '').trim().toLowerCase();
  const fetchImpl = options.fetchImpl || fetch;
  const nowMs = options.nowMs ?? Date.now();

  if (!cleanEmail || !cleanEmail.includes('@')) {
    return { ok: false, code: 'PAYMENT_NOT_FOUND', message: 'A verified email address is required.' };
  }
  if (!creds.keyId || !creds.keySecret) {
    return {
      ok: false,
      code: 'RAZORPAY_CONFIG_MISSING',
      apiUnavailable: true,
      message: 'Server verification credentials for Razorpay are missing.',
    };
  }

  try {
    const authHeader = buildAuthHeader(creds);
    const res = await fetchImpl('https://api.razorpay.com/v1/payments?count=100', {
      headers: { Authorization: authHeader },
    });

    if (!res.ok) {
      return {
        ok: false,
        code: 'RAZORPAY_UNAVAILABLE',
        apiUnavailable: true,
        message: `Razorpay payment search temporarily unavailable (HTTP ${res.status}).`,
      };
    }

    const payload = (await res.json()) as any;
    const items: any[] = Array.isArray(payload?.items) ? payload.items : [];
    const emailMatches = items
      .filter((p) => {
        const pEmail = typeof p?.email === 'string' ? p.email.trim().toLowerCase() : '';
        const noteEmail = typeof p?.notes?.userEmail === 'string' ? p.notes.userEmail.trim().toLowerCase() : '';
        return pEmail === cleanEmail || noteEmail === cleanEmail;
      })
      .sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));

    if (emailMatches.length === 0) {
      return { ok: false, code: 'PAYMENT_NOT_FOUND', message: 'No Razorpay payments found for this email.' };
    }

    // Prefer an active/entitled payment; otherwise return the most informative failure (expired/refunded/pending)
    let fallbackFailure: RazorpayVerificationResult | null = null;
    for (const item of emailMatches) {
      const evaluated = evaluateRazorpayPaymentObject(item, nowMs);
      if (evaluated.ok && evaluated.isEntitled) {
        return evaluated;
      }
      if (!fallbackFailure) {
        fallbackFailure = evaluated;
      }
    }

    return fallbackFailure || { ok: false, code: 'PAYMENT_NOT_FOUND', message: 'No active Razorpay payments found for this email.' };
  } catch (err) {
    return {
      ok: false,
      code: 'RAZORPAY_UNAVAILABLE',
      apiUnavailable: true,
      message: `Razorpay search temporarily unavailable: ${(err as Error)?.message || 'network error'}`,
    };
  }
}
