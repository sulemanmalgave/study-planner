import crypto from 'crypto';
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
import type { FetchLike, WebhookProcessingResult } from './paypalService.js';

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
    const emailMatches: any[] = [];
    const pageSize = 100;
    const maxPages = 5;

    for (let page = 0; page < maxPages; page++) {
      const skip = page * pageSize;
      const res = await fetchImpl(`https://api.razorpay.com/v1/payments?count=${pageSize}&skip=${skip}`, {
        headers: { Authorization: authHeader },
      });

      if (!res.ok) {
        if (page === 0) {
          return {
            ok: false,
            code: 'RAZORPAY_UNAVAILABLE',
            apiUnavailable: true,
            message: `Razorpay payment search temporarily unavailable (HTTP ${res.status}).`,
          };
        }
        // Preserve matches collected from earlier pages if a deeper page fails transiently
        break;
      }

      const payload = (await res.json()) as any;
      const items: any[] = Array.isArray(payload?.items) ? payload.items : [];
      for (const p of items) {
        const pEmail = typeof p?.email === 'string' ? p.email.trim().toLowerCase() : '';
        const noteEmail = typeof p?.notes?.userEmail === 'string' ? p.notes.userEmail.trim().toLowerCase() : '';
        if (pEmail === cleanEmail || noteEmail === cleanEmail) {
          emailMatches.push(p);
        }
      }
      if (items.length < pageSize) {
        break;
      }
    }

    emailMatches.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));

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

/**
 * Verifies an incoming Razorpay Webhook signature (`x-razorpay-signature`) using timing-safe HMAC-SHA256
 * over the exact raw request body string and `RAZORPAY_WEBHOOK_SECRET`.
 */
export function verifyRazorpayWebhookSignature(
  rawBody: string | Buffer,
  signatureHeader: string | string[] | undefined,
  webhookSecret?: string
): { verified: boolean; code?: string; message?: string } {
  const secret = (webhookSecret || '').trim();
  if (!secret) {
    return {
      verified: false,
      code: 'WEBHOOK_NOT_CONFIGURED',
      message: 'RAZORPAY_WEBHOOK_SECRET is not configured on the server.',
    };
  }

  const sig = Array.isArray(signatureHeader)
    ? (signatureHeader[0] || '').trim()
    : typeof signatureHeader === 'string'
      ? signatureHeader.trim()
      : '';
  if (!sig) {
    return {
      verified: false,
      code: 'MISSING_SIGNATURE_HEADER',
      message: 'Missing x-razorpay-signature header.',
    };
  }

  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return {
      verified: false,
      code: 'INVALID_WEBHOOK_SIGNATURE',
      message: 'Invalid Razorpay webhook signature.',
    };
  }
  return { verified: true };
}

/**
 * Idempotent, out-of-order-safe Razorpay webhook processor supporting India INR plans
 * (`₹99` Monthly / `₹999` Yearly) and recurring subscription lifecycle events.
 */
export async function processRazorpayWebhookEvent(
  event: Record<string, any>,
  options: {
    eventIdHeader?: string;
    platformAdapter?: PersistentPlatformAdapter;
    nowMs?: number;
  } = {}
): Promise<WebhookProcessingResult> {
  const platform = options.platformAdapter || getActivePlatformAdapter();
  const nowMs = options.nowMs ?? Date.now();
  const eventType = String(event?.event || '').toLowerCase().trim();
  const createdSec = Number(event?.created_at || 0);
  const eventTimeMs = Number.isFinite(createdSec) && createdSec > 0 ? createdSec * 1000 : nowMs;
  const eventTimeIso = new Date(eventTimeMs).toISOString();

  const paymentEntity = event?.payload?.payment?.entity || null;
  const refundEntity = event?.payload?.refund?.entity || null;
  const subEntity = event?.payload?.subscription?.entity || null;

  const resourceId = String(
    subEntity?.id || paymentEntity?.id || refundEntity?.payment_id || refundEntity?.id || ''
  ).trim();

  const eventId =
    (options.eventIdHeader || '').trim() ||
    String(event?.id || '').trim() ||
    `${eventType}_${resourceId}_${createdSec || nowMs}`;
  const eventKey = `razorpay_${eventId}`;

  // 1. Idempotency check
  if (platform.isConfigured) {
    const existing = await platform.getWebhookEvent(eventKey);
    if (existing) {
      return {
        ok: true,
        duplicate: true,
        updated: false,
        eventId,
        eventType,
        outcome: `Duplicate Razorpay webhook ${eventId} ignored idempotently.`,
      };
    }
  }

  // 2. Out-of-order stale event guard
  if (platform.isConfigured && resourceId) {
    const latestMs = await platform.getLatestWebhookTimeForResource('razorpay', resourceId);
    if (latestMs !== null && eventTimeMs < latestMs) {
      await platform.saveWebhookEvent({
        eventKey,
        provider: 'razorpay',
        eventId,
        eventType,
        resourceId,
        eventTimeIso,
        eventTimeMs,
        processedAt: new Date(nowMs).toISOString(),
        status: 'ignored_stale',
        outcome: 'Ignored stale out-of-order Razorpay webhook event.',
      });
      return {
        ok: true,
        ignoredStale: true,
        updated: false,
        eventId,
        eventType,
        outcome: 'Ignored stale out-of-order Razorpay webhook event.',
      };
    }
  }

  const candidateIds = Array.from(
    new Set(
      [
        subEntity?.id,
        paymentEntity?.id,
        paymentEntity?.order_id,
        refundEntity?.payment_id,
      ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    )
  );

  let updated = false;
  let updatedRecord: CanonicalSubscriptionRecord | undefined;
  let outcome = `Razorpay event ${eventType} acknowledged.`;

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

  if (eventType === 'refund.created' || eventType === 'refund.processed') {
    await applyByReference((existing, lock) => ({
      ...(existing || {}),
      userId: lock.userId,
      userEmail: existing?.userEmail || lock.userEmail || null,
      transactionId: existing?.transactionId || lock.transactionId,
      orderId: existing?.orderId || lock.orderId || null,
      captureId: existing?.captureId || lock.captureId || refundEntity?.payment_id || null,
      razorpaySubscriptionId: existing?.razorpaySubscriptionId || lock.razorpaySubscriptionId || null,
      paymentGateway: 'razorpay',
      billingType: existing?.billingType || (existing?.razorpaySubscriptionId ? 'recurring' : 'one_time'),
      plan: existing?.plan || lock.plan,
      grossAmount: existing?.grossAmount ?? lock.grossAmount ?? null,
      currency: existing?.currency || lock.currency || 'INR',
      paymentStatus: 'REFUNDED',
      subscriptionStatus: 'refunded',
      purchaseDate: existing?.purchaseDate || lock.purchaseDate,
      expiryDate: existing?.expiryDate || lock.expiryDate,
      cancelledAt: new Date(nowMs).toISOString(),
      billingCountry: existing?.billingCountry || 'IN',
      verifiedAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      source: `razorpay_webhook:${eventType}`,
    }));
    outcome = updated ? `Revoked entitlement for Razorpay ${eventType}` : `Unlinked Razorpay ${eventType}`;
  } else if (eventType === 'payment.failed') {
    await applyByReference((existing, lock) => ({
      ...(existing || {}),
      userId: lock.userId,
      userEmail: existing?.userEmail || lock.userEmail || null,
      transactionId: existing?.transactionId || lock.transactionId,
      orderId: existing?.orderId || lock.orderId || paymentEntity?.order_id || null,
      paymentGateway: 'razorpay',
      billingType: existing?.billingType || 'one_time',
      plan: existing?.plan || lock.plan,
      grossAmount: existing?.grossAmount ?? lock.grossAmount ?? null,
      currency: existing?.currency || lock.currency || 'INR',
      paymentStatus: 'DECLINED',
      subscriptionStatus: 'suspended',
      purchaseDate: existing?.purchaseDate || lock.purchaseDate,
      expiryDate: existing?.expiryDate || lock.expiryDate,
      billingCountry: existing?.billingCountry || 'IN',
      verifiedAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      source: 'razorpay_webhook:payment.failed',
    }));
    outcome = updated ? 'Recorded Razorpay payment failure.' : 'Unlinked payment.failed event.';
  } else if (eventType === 'payment.captured' && paymentEntity) {
    const classified = classifyRazorpayPlan({
      amountPaise: Number(paymentEntity.amount || 0),
      currency: paymentEntity.currency || 'INR',
    });
    const customUserId =
      typeof paymentEntity?.notes?.userId === 'string' ? paymentEntity.notes.userId.trim() : '';
    const userEmail =
      typeof paymentEntity?.notes?.userEmail === 'string'
        ? paymentEntity.notes.userEmail.trim().toLowerCase()
        : typeof paymentEntity?.email === 'string'
          ? paymentEntity.email.trim().toLowerCase()
          : null;
    const purchaseDate =
      Number(paymentEntity.created_at) > 0
        ? new Date(Number(paymentEntity.created_at) * 1000).toISOString()
        : eventTimeIso;

    const didUpdate = await applyByReference((existing, lock) => {
      const plan = classified.plan || (existing?.plan === 'yearly' ? 'yearly' : existing?.plan === 'monthly' ? 'monthly' : lock.plan === 'yearly' ? 'yearly' : 'monthly');
      return {
        ...(existing || {}),
        userId: lock.userId,
        userEmail: existing?.userEmail || userEmail || lock.userEmail || null,
        payerEmail: userEmail || existing?.payerEmail || null,
        transactionId: String(paymentEntity.id || existing?.transactionId || lock.transactionId),
        orderId: paymentEntity.order_id || existing?.orderId || lock.orderId || null,
        captureId: String(paymentEntity.id || existing?.captureId || ''),
        paymentGateway: 'razorpay',
        billingType: existing?.billingType || 'one_time',
        plan,
        grossAmount: classified.amountInr > 0 ? classified.amountInr : existing?.grossAmount ?? lock.grossAmount ?? null,
        currency: 'INR',
        paymentStatus: 'CAPTURED',
        subscriptionStatus: 'active',
        purchaseDate: existing?.purchaseDate || purchaseDate,
        expiryDate: existing?.expiryDate || addRazorpayPlanDuration(purchaseDate, plan),
        billingCountry: 'IN',
        verifiedAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
        source: 'razorpay_webhook:payment.captured',
      };
    });

    if (!didUpdate && customUserId && classified.plan && paymentEntity.id) {
      const saved = await saveVerifiedEntitlement(
        {
          userId: customUserId,
          userEmail,
          payerEmail: userEmail,
          transactionId: String(paymentEntity.id),
          orderId: paymentEntity.order_id || null,
          captureId: String(paymentEntity.id),
          paymentGateway: 'razorpay',
          billingType: 'one_time',
          plan: classified.plan,
          grossAmount: classified.amountInr,
          currency: 'INR',
          paymentStatus: 'CAPTURED',
          subscriptionStatus: 'active',
          purchaseDate,
          startDate: purchaseDate,
          expiryDate: addRazorpayPlanDuration(purchaseDate, classified.plan),
          billingCountry: 'IN',
          verifiedAt: new Date(nowMs).toISOString(),
          updatedAt: new Date(nowMs).toISOString(),
          source: 'razorpay_webhook:payment.captured',
        },
        { allowStatusTransition: true, nowMs }
      );
      if (saved.ok && saved.record) {
        updated = true;
        updatedRecord = saved.record;
      }
    }
    outcome = updated ? 'Activated/confirmed Razorpay captured payment.' : 'Unlinked payment.captured event.';
  } else if (
    (eventType === 'subscription.activated' ||
      eventType === 'subscription.charged' ||
      eventType === 'subscription.cancelled' ||
      eventType === 'subscription.halted' ||
      eventType === 'subscription.completed') &&
    subEntity
  ) {
    const currentStartSec = Number(subEntity.current_start || subEntity.start_at || createdSec || 0);
    const currentEndSec = Number(subEntity.current_end || subEntity.end_at || 0);
    const startIso = currentStartSec > 0 ? new Date(currentStartSec * 1000).toISOString() : eventTimeIso;
    const durationDays =
      currentStartSec > 0 && currentEndSec > currentStartSec ? (currentEndSec - currentStartSec) / 86400 : 0;
    const planFromNotes = String(subEntity.notes?.planType || subEntity.notes?.plan || '').toLowerCase();
    const plan: 'monthly' | 'yearly' =
      planFromNotes === 'monthly' || (durationDays > 0 && durationDays <= 45) ? 'monthly' : 'yearly';
    const expiryIso =
      currentEndSec > 0 ? new Date(currentEndSec * 1000).toISOString() : addRazorpayPlanDuration(startIso, plan);
    const customUserId =
      typeof subEntity?.notes?.userId === 'string' ? subEntity.notes.userId.trim() : '';
    const userEmail =
      typeof subEntity?.notes?.userEmail === 'string'
        ? subEntity.notes.userEmail.trim().toLowerCase()
        : null;

    const mappedStatus: CanonicalSubscriptionStatus =
      eventType === 'subscription.cancelled'
        ? 'cancelled'
        : eventType === 'subscription.halted'
          ? 'suspended'
          : eventType === 'subscription.completed'
            ? new Date(expiryIso).getTime() > nowMs
              ? 'cancelled'
              : 'expired'
            : 'active';

    const didUpdate = await applyByReference((existing, lock) => ({
      ...(existing || {}),
      userId: lock.userId,
      userEmail: existing?.userEmail || userEmail || lock.userEmail || null,
      transactionId: existing?.transactionId || lock.transactionId || String(subEntity.id),
      razorpaySubscriptionId: String(subEntity.id),
      subscriptionId: String(subEntity.id),
      billingPlanId: typeof subEntity.plan_id === 'string' ? subEntity.plan_id : existing?.billingPlanId || null,
      paymentGateway: 'razorpay',
      billingType: 'recurring',
      plan,
      grossAmount: plan === 'monthly' ? MONTHLY_PRICE_INR : YEARLY_PRICE_INR,
      currency: 'INR',
      paymentStatus: mappedStatus.toUpperCase(),
      subscriptionStatus: mappedStatus,
      purchaseDate: existing?.purchaseDate || startIso,
      expiryDate:
        mappedStatus === 'cancelled' || mappedStatus === 'suspended'
          ? existing?.expiryDate || expiryIso
          : expiryIso,
      nextBillingDate:
        mappedStatus === 'active' && Number(subEntity.charge_at) > 0
          ? new Date(Number(subEntity.charge_at) * 1000).toISOString()
          : null,
      cancelledAt: mappedStatus === 'cancelled' ? new Date(nowMs).toISOString() : existing?.cancelledAt || null,
      billingCountry: 'IN',
      verifiedAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      source: `razorpay_webhook:${eventType}`,
    }));

    if (!didUpdate && customUserId && (eventType === 'subscription.activated' || eventType === 'subscription.charged')) {
      const saved = await saveVerifiedEntitlement(
        {
          userId: customUserId,
          userEmail,
          transactionId: String(subEntity.id),
          razorpaySubscriptionId: String(subEntity.id),
          subscriptionId: String(subEntity.id),
          billingPlanId: typeof subEntity.plan_id === 'string' ? subEntity.plan_id : null,
          paymentGateway: 'razorpay',
          billingType: 'recurring',
          plan,
          grossAmount: plan === 'monthly' ? MONTHLY_PRICE_INR : YEARLY_PRICE_INR,
          currency: 'INR',
          paymentStatus: 'ACTIVE',
          subscriptionStatus: 'active',
          purchaseDate: startIso,
          startDate: startIso,
          expiryDate: expiryIso,
          nextBillingDate:
            Number(subEntity.charge_at) > 0 ? new Date(Number(subEntity.charge_at) * 1000).toISOString() : expiryIso,
          billingCountry: 'IN',
          verifiedAt: new Date(nowMs).toISOString(),
          updatedAt: new Date(nowMs).toISOString(),
          source: `razorpay_webhook:${eventType}`,
        },
        { allowStatusTransition: true, nowMs }
      );
      if (saved.ok && saved.record) {
        updated = true;
        updatedRecord = saved.record;
      }
    }
    outcome = updated ? `Processed Razorpay ${eventType}` : `Unlinked Razorpay ${eventType}`;
  }

  if (platform.isConfigured) {
    await platform.saveWebhookEvent({
      eventKey,
      provider: 'razorpay',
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
