import crypto from 'crypto';
import {
  getActivePlatformAdapter,
  type PersistentAdminAuditLogRecord,
  type PersistentPlatformAdapter,
  type PersistentReconciliationRunRecord,
} from './firestorePersistence.js';
import {
  deriveEntitlementLifecycleStatus,
  getActiveSubscriptionAdapter,
  isCanonicalRecordEntitled,
  saveVerifiedEntitlement,
  updateSubscriptionByPaymentReference,
  type CanonicalSubscriptionRecord,
  type PaymentTransactionLockRecord,
  type PersistentSubscriptionAdapter,
} from './subscriptionStore.js';
import {
  reconcilePayPalEntitlementFromApi,
  verifyPayPalIdentifier,
  type FetchLike,
  type PayPalCredentials,
  type PayPalVerificationResult,
} from './paypalService.js';
import {
  verifyRazorpayIdentifier,
  type RazorpayCredentials,
  type RazorpayVerificationResult,
} from './razorpayService.js';
import {
  isMicrosoftStoreIdentifier,
  verifyMicrosoftStorePurchase,
  type MicrosoftStoreCredentials,
  type MicrosoftStoreVerificationResult,
} from './microsoftStoreService.js';

export type ReconciliationFinding =
  | 'matched_active'
  | 'cancelled_but_still_paid'
  | 'missing_internal_record'
  | 'duplicate_records'
  | 'account_linkage_mismatch'
  | 'status_mismatch'
  | 'expired'
  | 'refunded'
  | 'reversed'
  | 'pending'
  | 'suspended'
  | 'provider_unavailable'
  | 'provider_not_configured'
  | 'not_found';

export interface AdminActor {
  userId: string;
  email: string;
}

export interface AdminReconciliationInspectInput {
  transactionId?: string;
  providerCustomerId?: string;
  provider?: 'auto' | 'paypal' | 'razorpay' | 'microsoft_store';
  storeIdKey?: string;
}

export interface AdminReconciliationInspectResult {
  ok: boolean;
  findings: ReconciliationFinding[];
  providerChecked: 'paypal' | 'razorpay' | 'microsoft_store' | 'none';
  providerStatus: string;
  providerVerified: boolean;
  providerUnavailable: boolean;
  providerRecord: Record<string, any> | null;
  internalRecord: CanonicalSubscriptionRecord | null;
  internalTransactionLocks: PaymentTransactionLockRecord[];
  internalDuplicateSubscriptions: CanonicalSubscriptionRecord[];
  linkedUser: { userId: string; email: string | null; username: string | null } | null;
  recommendedAction: string;
  auditId: string;
}

export interface AdminReconciliationRepairInput {
  transactionId: string;
  targetUserId: string;
  provider: 'paypal' | 'razorpay' | 'microsoft_store';
  reason: string;
  storeIdKey?: string;
}

export interface AdminReconciliationRepairResult {
  ok: boolean;
  code: string;
  message: string;
  record?: CanonicalSubscriptionRecord | null;
  auditId: string;
}

const DEFAULT_ADMIN_EMAILS = ['sulemanmalgave1@gmail.com'];

export function getAuthorizedAdminEmails(): Set<string> {
  const raw = (process.env.ADMIN_EMAILS || '').trim();
  const list = raw
    ? raw
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.includes('@'))
    : [];
  return new Set([...DEFAULT_ADMIN_EMAILS, ...list]);
}

export function verifyAdminAuthorization(params: {
  authenticated: boolean;
  userId?: string;
  userEmail?: string;
  adminSecretHeader?: string;
}): { authorized: boolean; actor?: AdminActor; reason?: string } {
  const configuredSecret = (process.env.ADMIN_RECONCILIATION_SECRET || '').trim();
  const providedSecret = (params.adminSecretHeader || '').trim();

  if (configuredSecret && providedSecret) {
    const a = Buffer.from(configuredSecret);
    const b = Buffer.from(providedSecret);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return {
        authorized: true,
        actor: {
          userId: params.userId || 'admin_secret_actor',
          email: (params.userEmail || 'admin@system').toLowerCase(),
        },
      };
    }
  }

  if (!params.authenticated || !params.userId) {
    return { authorized: false, reason: 'Authentication required for administrative reconciliation.' };
  }

  const normalizedEmail = (params.userEmail || '').trim().toLowerCase();
  const allowedEmails = getAuthorizedAdminEmails();
  if (!normalizedEmail || !allowedEmails.has(normalizedEmail)) {
    return { authorized: false, reason: 'Administrator privileges are required for this endpoint.' };
  }

  return {
    authorized: true,
    actor: {
      userId: params.userId,
      email: normalizedEmail,
    },
  };
}

function sanitizeProviderRecord(rec: Record<string, any> | null | undefined): Record<string, any> | null {
  if (!rec) return null;
  // Never leak any secrets or raw auth tokens; keep only reconciliation fields
  const allowedKeys = [
    'transactionId',
    'orderId',
    'captureId',
    'paypalSubscriptionId',
    'razorpaySubscriptionId',
    'subscriptionId',
    'billingPlanId',
    'providerCustomerId',
    'payerId',
    'payerEmail',
    'customUserId',
    'plan',
    'grossAmount',
    'currency',
    'paymentStatus',
    'subscriptionStatus',
    'purchaseDate',
    'startDate',
    'expiryDate',
    'nextBillingDate',
    'cancelledAt',
  ];
  const out: Record<string, any> = {};
  for (const key of allowedKeys) {
    if (rec[key] !== undefined) out[key] = rec[key];
  }
  return out;
}

export async function inspectCustomerReconciliation(
  input: AdminReconciliationInspectInput,
  actor: AdminActor,
  deps: {
    paypalCreds: PayPalCredentials;
    razorpayCreds: RazorpayCredentials;
    microsoftCreds: MicrosoftStoreCredentials;
    platformAdapter?: PersistentPlatformAdapter;
    subscriptionAdapter?: PersistentSubscriptionAdapter;
    fetchImpl?: FetchLike;
    nowMs?: number;
  }
): Promise<AdminReconciliationInspectResult> {
  const platform = deps.platformAdapter || getActivePlatformAdapter();
  const subAdapter = deps.subscriptionAdapter || getActiveSubscriptionAdapter();
  const nowMs = deps.nowMs ?? Date.now();
  const auditId = `aud_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

  const cleanTx = (input.transactionId || '').trim();
  const cleanCust = (input.providerCustomerId || '').trim();
  const requestedProvider = input.provider || 'auto';

  const findings = new Set<ReconciliationFinding>();
  let internalRecord: CanonicalSubscriptionRecord | null = null;
  const internalLocks: PaymentTransactionLockRecord[] = [];
  const duplicateSubs: CanonicalSubscriptionRecord[] = [];

  // 1. Inspect internal Firestore subscription & transaction lock records
  if (subAdapter.isConfigured) {
    if (cleanTx) {
      const lock = await subAdapter.findTransactionLock(cleanTx);
      if (lock) {
        internalLocks.push(lock);
        if (lock.userId) {
          internalRecord = await subAdapter.getSubscriptionByUserId(lock.userId);
        }
      }
      if (typeof subAdapter.listAllSubscriptions === 'function') {
        const allSubs = await subAdapter.listAllSubscriptions();
        const txLower = cleanTx.toLowerCase();
        const matchingSubs = allSubs.filter(
          (s) =>
            (s.transactionId || '').toLowerCase() === txLower ||
            (s.orderId || '').toLowerCase() === txLower ||
            (s.captureId || '').toLowerCase() === txLower ||
            (s.paypalSubscriptionId || '').toLowerCase() === txLower ||
            (s.razorpaySubscriptionId || '').toLowerCase() === txLower ||
            (s.subscriptionId || '').toLowerCase() === txLower
        );
        if (matchingSubs.length > 1) {
          findings.add('duplicate_records');
          duplicateSubs.push(...matchingSubs);
        }
        if (!internalRecord && matchingSubs[0]) {
          internalRecord = matchingSubs[0];
        }
      }
    }

    if (cleanCust && typeof subAdapter.findByProviderCustomerId === 'function') {
      const byCust = await subAdapter.findByProviderCustomerId(cleanCust);
      for (const l of byCust.locks) {
        if (!internalLocks.some((x) => x.transactionId === l.transactionId)) {
          internalLocks.push(l);
        }
      }
      if (byCust.subscriptions.length > 1) {
        findings.add('duplicate_records');
        duplicateSubs.push(...byCust.subscriptions);
      }
      if (!internalRecord && byCust.subscriptions[0]) {
        internalRecord = byCust.subscriptions[0];
      }
    }
  }

  let linkedUser: { userId: string; email: string | null; username: string | null } | null = null;
  const linkedUid = internalRecord?.userId || internalLocks[0]?.userId;
  if (linkedUid && platform.isConfigured) {
    const u = await platform.getUserById(linkedUid);
    if (u) {
      linkedUser = { userId: u.userId, email: u.email || null, username: u.username || u.name || null };
    } else {
      findings.add('account_linkage_mismatch');
    }
  }

  // 2. Query authoritative payment provider when a transaction/subscription ID is provided
  let providerChecked: 'paypal' | 'razorpay' | 'microsoft_store' | 'none' = 'none';
  let providerStatus = 'NOT_QUERIED';
  let providerVerified = false;
  let providerUnavailable = false;
  let providerRecord: Record<string, any> | null = null;

  if (cleanTx) {
    const detectedProvider: 'paypal' | 'razorpay' | 'microsoft_store' =
      requestedProvider !== 'auto'
        ? requestedProvider
        : isMicrosoftStoreIdentifier(cleanTx)
          ? 'microsoft_store'
          : /^(pay_|order_|sub_)/i.test(cleanTx)
            ? 'razorpay'
            : 'paypal';

    providerChecked = detectedProvider;

    if (detectedProvider === 'paypal') {
      const pp: PayPalVerificationResult = await verifyPayPalIdentifier(cleanTx, deps.paypalCreds, {
        fetchImpl: deps.fetchImpl,
        nowMs,
      });
      providerStatus = pp.ok ? pp.record?.paymentStatus || 'COMPLETED' : pp.code || 'UNKNOWN';
      providerVerified = Boolean(pp.ok && pp.record);
      providerUnavailable = Boolean(pp.apiUnavailable || pp.code === 'PAYPAL_CONFIG_MISSING');
      providerRecord = sanitizeProviderRecord(pp.record);
      classifyProviderOutcome(pp.code, pp.ok, pp.record?.subscriptionStatus, findings);
    } else if (detectedProvider === 'razorpay') {
      const rzp: RazorpayVerificationResult = await verifyRazorpayIdentifier(cleanTx, deps.razorpayCreds, {
        fetchImpl: deps.fetchImpl,
        nowMs,
      });
      providerStatus = rzp.ok ? rzp.record?.paymentStatus || 'CAPTURED' : rzp.code || 'UNKNOWN';
      providerVerified = Boolean(rzp.ok && rzp.record);
      providerUnavailable = Boolean(rzp.apiUnavailable || rzp.code === 'RAZORPAY_CONFIG_MISSING');
      providerRecord = sanitizeProviderRecord(rzp.record);
      classifyProviderOutcome(rzp.code, rzp.ok, rzp.record?.subscriptionStatus, findings);
    } else {
      const ms: MicrosoftStoreVerificationResult = await verifyMicrosoftStorePurchase(
        { identifier: cleanTx, storeIdKey: input.storeIdKey },
        deps.microsoftCreds,
        { fetchImpl: deps.fetchImpl, nowMs }
      );
      providerStatus = ms.ok ? ms.record?.paymentStatus || 'ACTIVE' : ms.code || 'UNKNOWN';
      providerVerified = Boolean(ms.ok && ms.record);
      providerUnavailable = Boolean(ms.apiUnavailable || ms.code === 'MICROSOFT_STORE_NOT_CONFIGURED');
      providerRecord = sanitizeProviderRecord(ms.record);
      classifyProviderOutcome(ms.code, ms.ok, ms.record?.subscriptionStatus, findings);
    }
  }

  // 3. Compare provider evidence against internal Firestore database
  if (providerVerified && providerRecord) {
    if (!internalRecord) {
      findings.add('missing_internal_record');
    } else {
      const internalEntitled = isCanonicalRecordEntitled(internalRecord, nowMs);
      const internalLifecycle = deriveEntitlementLifecycleStatus(internalRecord, nowMs);
      if (providerRecord.subscriptionStatus === 'cancelled' && internalLifecycle !== 'cancelled_but_still_paid') {
        findings.add('status_mismatch');
      } else if (providerRecord.subscriptionStatus === 'active' && !internalEntitled) {
        findings.add('status_mismatch');
      }
      if (providerRecord.customUserId && internalRecord.userId && providerRecord.customUserId !== internalRecord.userId) {
        findings.add('account_linkage_mismatch');
      }
      if (findings.size === 0) {
        findings.add(
          providerRecord.subscriptionStatus === 'cancelled' ? 'cancelled_but_still_paid' : 'matched_active'
        );
      }
    }
  } else if (internalRecord && !providerUnavailable && cleanTx === '') {
    const lifecycle = deriveEntitlementLifecycleStatus(internalRecord, nowMs);
    if (lifecycle === 'active') findings.add('matched_active');
    else if (lifecycle === 'cancelled_but_still_paid') findings.add('cancelled_but_still_paid');
    else if (lifecycle === 'expired') findings.add('expired');
    else if (lifecycle === 'refunded') findings.add('refunded');
    else if (lifecycle === 'reversed') findings.add('reversed');
    else if (lifecycle === 'pending') findings.add('pending');
    else if (lifecycle === 'suspended') findings.add('suspended');
  }

  const findingsList = Array.from(findings);
  const recommendedAction = buildRecommendation(findingsList);

  // 4. Record immutable inspection audit trail
  if (platform.isConfigured) {
    const auditLog: PersistentAdminAuditLogRecord = {
      auditId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: 'inspect',
      provider: providerChecked === 'none' ? 'unknown' : providerChecked,
      transactionId: cleanTx || null,
      providerCustomerId: cleanCust || null,
      targetUserId: linkedUid || null,
      reason: 'Administrative reconciliation inspection',
      outcome: findingsList.join(',') || 'no_findings',
      beforeState: internalRecord ? { subscriptionStatus: internalRecord.subscriptionStatus, expiryDate: internalRecord.expiryDate } : null,
      afterState: null,
      createdAt: new Date(nowMs).toISOString(),
    };
    await platform.saveAdminAuditLog(auditLog).catch(() => {});
  }

  return {
    ok: true,
    findings: findingsList,
    providerChecked,
    providerStatus,
    providerVerified,
    providerUnavailable,
    providerRecord,
    internalRecord,
    internalTransactionLocks: internalLocks,
    internalDuplicateSubscriptions: duplicateSubs,
    linkedUser,
    recommendedAction,
    auditId,
  };
}

function classifyProviderOutcome(
  code: string | undefined,
  ok: boolean,
  subStatus: string | undefined,
  findings: Set<ReconciliationFinding>
) {
  if (ok) {
    if (subStatus === 'cancelled') findings.add('cancelled_but_still_paid');
    return;
  }
  switch (code) {
    case 'PAYPAL_CONFIG_MISSING':
    case 'RAZORPAY_CONFIG_MISSING':
    case 'MICROSOFT_STORE_NOT_CONFIGURED':
      findings.add('provider_not_configured');
      break;
    case 'PAYPAL_UNAVAILABLE':
    case 'RAZORPAY_UNAVAILABLE':
    case 'MICROSOFT_STORE_UNAVAILABLE':
      findings.add('provider_unavailable');
      break;
    case 'PAYMENT_REFUNDED':
      findings.add('refunded');
      break;
    case 'PAYMENT_REVERSED':
      findings.add('reversed');
      break;
    case 'PAYMENT_PENDING':
    case 'PAYMENT_NOT_COMPLETED':
      findings.add('pending');
      break;
    case 'SUBSCRIPTION_SUSPENDED':
      findings.add('suspended');
      break;
    case 'SUBSCRIPTION_EXPIRED':
      findings.add('expired');
      break;
    case 'PAYMENT_NOT_FOUND':
      findings.add('not_found');
      break;
    default:
      break;
  }
}

function buildRecommendation(findings: ReconciliationFinding[]): string {
  if (findings.includes('provider_not_configured')) {
    return 'Configure server verification credentials for this payment provider before taking repair action.';
  }
  if (findings.includes('provider_unavailable')) {
    return 'Provider API is temporarily unavailable. Preserve existing entitlement and retry inspection shortly.';
  }
  if (findings.includes('refunded') || findings.includes('reversed')) {
    return 'Provider confirmed refund or reversal. Do not grant Premium; revoke internal entitlement if still active.';
  }
  if (findings.includes('missing_internal_record')) {
    return 'Provider verified a valid purchase with no internal record. Confirm target user ownership and run admin repair.';
  }
  if (findings.includes('account_linkage_mismatch')) {
    return 'Manual review required: provider payer/custom_id does not match the linked Study Planner account.';
  }
  if (findings.includes('duplicate_records')) {
    return 'Duplicate internal subscription records detected. Consolidate onto the customer permanent userId.';
  }
  if (findings.includes('status_mismatch')) {
    return 'Internal status lags behind provider status. Run admin repair to synchronize authoritative provider dates.';
  }
  if (findings.includes('cancelled_but_still_paid')) {
    return 'Cancelled subscription remains legitimately entitled through its paid-through expiryDate.';
  }
  if (findings.includes('matched_active')) {
    return 'Provider and internal subscription records match and are active.';
  }
  if (findings.includes('expired')) {
    return 'Subscription has expired according to provider dates.';
  }
  return 'No automated grant permitted without verified provider payment evidence.';
}

export async function repairCustomerSubscription(
  input: AdminReconciliationRepairInput,
  actor: AdminActor,
  deps: {
    paypalCreds: PayPalCredentials;
    razorpayCreds: RazorpayCredentials;
    microsoftCreds: MicrosoftStoreCredentials;
    platformAdapter?: PersistentPlatformAdapter;
    subscriptionAdapter?: PersistentSubscriptionAdapter;
    fetchImpl?: FetchLike;
    nowMs?: number;
  }
): Promise<AdminReconciliationRepairResult> {
  const platform = deps.platformAdapter || getActivePlatformAdapter();
  const subAdapter = deps.subscriptionAdapter || getActiveSubscriptionAdapter();
  const nowMs = deps.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const auditId = `aud_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

  const cleanTx = (input.transactionId || '').trim();
  const cleanTargetUserId = (input.targetUserId || '').trim();
  const cleanReason = (input.reason || '').trim();

  if (!cleanTx || !cleanTargetUserId || cleanReason.length < 5) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: 'transactionId, targetUserId, and a descriptive reason (>= 5 characters) are required.',
      auditId,
    };
  }

  if (!platform.isConfigured || !subAdapter.isConfigured) {
    return {
      ok: false,
      code: 'STORE_NOT_CONFIGURED',
      message: 'Persistent Firestore storage must be configured to perform administrative repairs.',
      auditId,
    };
  }

  // Confirm target user exists permanently in Firestore
  const targetUser = await platform.getUserById(cleanTargetUserId);
  if (!targetUser) {
    return {
      ok: false,
      code: 'TARGET_USER_NOT_FOUND',
      message: `Target permanent userId "${cleanTargetUserId}" does not exist in Firestore.`,
      auditId,
    };
  }

  const beforeSub = await subAdapter.getSubscriptionByUserId(cleanTargetUserId);

  // Verify authoritatively against the payment provider BEFORE writing anything
  let canonical: CanonicalSubscriptionRecord | null = null;
  let failureCode = 'VERIFICATION_FAILED';
  let failureMessage = 'Unable to verify payment with provider.';

  if (input.provider === 'paypal') {
    const pp = await verifyPayPalIdentifier(cleanTx, deps.paypalCreds, {
      fetchImpl: deps.fetchImpl,
      nowMs,
    });
    if (!pp.ok || !pp.record) {
      failureCode = pp.code || 'PAYPAL_VERIFICATION_FAILED';
      failureMessage = pp.message || 'PayPal did not verify an active or paid-through purchase for this ID.';
    } else {
      const rec = pp.record;
      canonical = {
        userId: targetUser.userId,
        userEmail: targetUser.email ? targetUser.email.trim().toLowerCase() : null,
        providerCustomerId: rec.payerId,
        payerId: rec.payerId,
        payerEmail: rec.payerEmail,
        transactionId: rec.transactionId,
        orderId: rec.orderId,
        captureId: rec.captureId,
        paypalSubscriptionId: rec.paypalSubscriptionId,
        subscriptionId: rec.paypalSubscriptionId,
        billingPlanId: rec.billingPlanId,
        paymentGateway: 'paypal',
        billingType: rec.paypalSubscriptionId ? 'recurring' : 'one_time',
        providerMode: deps.paypalCreds.mode,
        plan: rec.plan,
        grossAmount: rec.grossAmount,
        currency: rec.currency,
        paymentStatus: rec.paymentStatus,
        subscriptionStatus: rec.subscriptionStatus,
        purchaseDate: rec.purchaseDate,
        startDate: rec.startDate,
        expiryDate: rec.expiryDate,
        nextBillingDate: rec.nextBillingDate,
        cancelledAt: rec.cancelledAt,
        billingCountry: 'US',
        verifiedAt: nowIso,
        updatedAt: nowIso,
        source: `admin_repair:${actor.email}`,
        originalMetadata: {
          adminAuditId: auditId,
          adminActorEmail: actor.email,
          adminReason: cleanReason,
          providerMode: deps.paypalCreds.mode,
          providerRecord: sanitizeProviderRecord(rec),
        },
      };
    }
  } else if (input.provider === 'razorpay') {
    const rzp = await verifyRazorpayIdentifier(cleanTx, deps.razorpayCreds, {
      fetchImpl: deps.fetchImpl,
      nowMs,
    });
    if (!rzp.ok || !rzp.record) {
      failureCode = rzp.code || 'RAZORPAY_VERIFICATION_FAILED';
      failureMessage = rzp.message || 'Razorpay did not verify an active purchase for this ID.';
    } else {
      const rec = rzp.record;
      canonical = {
        userId: targetUser.userId,
        userEmail: targetUser.email ? targetUser.email.trim().toLowerCase() : null,
        providerCustomerId: rec.providerCustomerId,
        payerId: rec.providerCustomerId,
        payerEmail: rec.payerEmail,
        transactionId: rec.transactionId,
        orderId: rec.orderId,
        razorpaySubscriptionId: rec.razorpaySubscriptionId,
        subscriptionId: rec.razorpaySubscriptionId,
        billingPlanId: rec.billingPlanId,
        paymentGateway: 'razorpay',
        billingType: rec.razorpaySubscriptionId ? 'recurring' : 'one_time',
        plan: rec.plan,
        grossAmount: rec.grossAmount,
        currency: rec.currency,
        paymentStatus: rec.paymentStatus,
        subscriptionStatus: rec.subscriptionStatus,
        purchaseDate: rec.purchaseDate,
        startDate: rec.startDate,
        expiryDate: rec.expiryDate,
        nextBillingDate: rec.nextBillingDate,
        cancelledAt: rec.cancelledAt,
        billingCountry: 'IN',
        verifiedAt: nowIso,
        updatedAt: nowIso,
        source: `admin_repair:${actor.email}`,
        originalMetadata: {
          adminAuditId: auditId,
          adminActorEmail: actor.email,
          adminReason: cleanReason,
          providerRecord: sanitizeProviderRecord(rec),
        },
      };
    }
  } else {
    const ms = await verifyMicrosoftStorePurchase(
      { identifier: cleanTx, storeIdKey: input.storeIdKey },
      deps.microsoftCreds,
      { fetchImpl: deps.fetchImpl, nowMs }
    );
    if (!ms.ok || !ms.record) {
      failureCode = ms.code || 'MICROSOFT_STORE_VERIFICATION_FAILED';
      failureMessage = ms.message || 'Microsoft Store did not verify an active purchase for this ID.';
    } else {
      const rec = ms.record;
      canonical = {
        userId: targetUser.userId,
        userEmail: targetUser.email ? targetUser.email.trim().toLowerCase() : null,
        providerCustomerId: rec.providerCustomerId,
        transactionId: rec.transactionId,
        orderId: rec.orderId,
        microsoftStoreTransactionId: rec.transactionId,
        microsoftStoreOrderId: rec.orderId,
        subscriptionId: rec.subscriptionId,
        paymentGateway: 'microsoft_store',
        billingType: rec.subscriptionId ? 'recurring' : 'one_time',
        plan: rec.plan,
        grossAmount: rec.grossAmount,
        currency: rec.currency,
        paymentStatus: rec.paymentStatus,
        subscriptionStatus: rec.subscriptionStatus,
        purchaseDate: rec.purchaseDate,
        startDate: rec.startDate,
        expiryDate: rec.expiryDate,
        billingCountry: 'US',
        verifiedAt: nowIso,
        updatedAt: nowIso,
        source: `admin_repair:${actor.email}`,
        originalMetadata: {
          adminAuditId: auditId,
          adminActorEmail: actor.email,
          adminReason: cleanReason,
          providerRecord: sanitizeProviderRecord(rec),
        },
      };
    }
  }

  if (!canonical) {
    await platform.saveAdminAuditLog({
      auditId,
      actorUserId: actor.userId,
      actorEmail: actor.email,
      action: 'repair_subscription',
      provider: input.provider,
      transactionId: cleanTx,
      targetUserId: cleanTargetUserId,
      reason: cleanReason,
      outcome: `REJECTED:${failureCode}`,
      beforeState: beforeSub ? { subscriptionStatus: beforeSub.subscriptionStatus, expiryDate: beforeSub.expiryDate } : null,
      afterState: null,
      createdAt: nowIso,
    });
    return {
      ok: false,
      code: failureCode,
      message: failureMessage,
      auditId,
    };
  }

  const saved = await saveVerifiedEntitlement(canonical, { allowStatusTransition: true, nowMs });

  await platform.saveAdminAuditLog({
    auditId,
    actorUserId: actor.userId,
    actorEmail: actor.email,
    action: 'repair_subscription',
    provider: input.provider,
    transactionId: canonical.transactionId,
    providerCustomerId: canonical.providerCustomerId || null,
    targetUserId: cleanTargetUserId,
    reason: cleanReason,
    outcome: saved.ok ? 'REPAIRED_SUCCESS' : `FAILED:${saved.code || 'UNKNOWN'}`,
    beforeState: beforeSub
      ? {
          subscriptionRecordId: beforeSub.subscriptionRecordId || null,
          subscriptionStatus: beforeSub.subscriptionStatus,
          transactionId: beforeSub.transactionId,
          expiryDate: beforeSub.expiryDate,
        }
      : null,
    afterState: saved.record
      ? {
          subscriptionRecordId: saved.record.subscriptionRecordId || null,
          subscriptionStatus: saved.record.subscriptionStatus,
          entitlementStatus: saved.record.entitlementStatus,
          transactionId: saved.record.transactionId,
          expiryDate: saved.record.expiryDate,
        }
      : null,
    createdAt: nowIso,
  });

  if (!saved.ok || !saved.record) {
    return {
      ok: false,
      code: saved.code || 'REPAIR_FAILED',
      message: saved.message || 'Unable to save repaired subscription record.',
      auditId,
    };
  }

  return {
    ok: true,
    code: 'REPAIRED',
    message: `Subscription record ${saved.record.subscriptionRecordId} verified against ${input.provider} and safely repaired for ${targetUser.userId}.`,
    record: saved.record,
    auditId,
  };
}

export interface WebhookAndSyncHealthSummary {
  persistentStoreConfigured: boolean;
  databaseId: string;
  projectId: string;
  subscriptions: {
    total: number;
    active: number;
    cancelledButStillPaid: number;
    expired: number;
    refundedOrReversed: number;
  };
  webhooks: {
    totalEvents: number;
    last24hCount: number;
    last24hSignatureFailures: number;
    lastPaypalEventAt: string | null;
    lastRazorpayEventAt: string | null;
    recentEvents: Array<{
      eventKey: string;
      provider: 'paypal' | 'razorpay';
      eventType: string;
      resourceId: string | null;
      status: string;
      signatureValid: boolean;
      processedAt: string;
      outcome: string | null;
    }>;
  };
  supportQueue: {
    openCount: number;
    inReviewCount: number;
    resolvedCount: number;
    totalCount: number;
  };
  reconciliation: {
    lastRunAt: string | null;
    recentRuns: PersistentReconciliationRunRecord[];
  };
}

/**
 * Reconciles active, cancelled-paid-through, and recently expired PayPal & Razorpay subscriptions
 * directly against authoritative provider APIs to catch missed webhooks without ever downgrading on outages.
 */
export async function runBatchProviderReconciliation(
  params: {
    trigger: 'cron' | 'admin_manual';
    actor: AdminActor;
    maxRecords?: number;
  },
  deps: {
    paypalCreds: PayPalCredentials;
    razorpayCreds: RazorpayCredentials;
    platformAdapter?: PersistentPlatformAdapter;
    subscriptionAdapter?: PersistentSubscriptionAdapter;
    fetchImpl?: FetchLike;
    nowMs?: number;
  }
): Promise<PersistentReconciliationRunRecord> {
  const platform = deps.platformAdapter || getActivePlatformAdapter();
  const subAdapter = deps.subscriptionAdapter || getActiveSubscriptionAdapter();
  const nowMs = deps.nowMs ?? Date.now();
  const startedAt = new Date(nowMs).toISOString();
  const runId = `recon_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
  const maxRecords = Math.max(1, Math.min(params.maxRecords ?? 100, 250));

  const findingsSummary: PersistentReconciliationRunRecord['findingsSummary'] = [];
  let checkedCount = 0;
  let updatedCount = 0;
  let preservedOnOutageCount = 0;
  let mismatchesFound = 0;
  let providerErrorsCount = 0;

  if (subAdapter.isConfigured && typeof subAdapter.listAllSubscriptions === 'function') {
    const allSubs = await subAdapter.listAllSubscriptions();
    const thirtyDaysAgoMs = nowMs - 30 * 24 * 60 * 60 * 1000;

    // Prioritize active, cancelled-paid-through, and recently expired real subscriptions
    const candidates = allSubs
      .filter((s) => {
        if (s.paymentGateway !== 'paypal' && s.paymentGateway !== 'razorpay') return false;
        const lifecycle = deriveEntitlementLifecycleStatus(s, nowMs);
        if (lifecycle === 'active' || lifecycle === 'cancelled_but_still_paid') return true;
        const expMs = s.expiryDate ? new Date(s.expiryDate).getTime() : 0;
        return Number.isFinite(expMs) && expMs >= thirtyDaysAgoMs;
      })
      .slice(0, maxRecords);

    for (const sub of candidates) {
      const refId =
        sub.paypalSubscriptionId ||
        sub.razorpaySubscriptionId ||
        sub.transactionId ||
        sub.captureId ||
        sub.orderId ||
        '';
      if (!refId) continue;

      checkedCount += 1;
      const beforeLifecycle = deriveEntitlementLifecycleStatus(sub, nowMs);

      if (sub.paymentGateway === 'paypal') {
        const res = await reconcilePayPalEntitlementFromApi(refId, deps.paypalCreds, {
          fetchImpl: deps.fetchImpl,
          nowMs,
        });
        if (res.providerUnavailable) {
          preservedOnOutageCount += 1;
          providerErrorsCount += 1;
          findingsSummary.push({
            userId: sub.userId,
            provider: 'paypal',
            transactionId: refId,
            outcome: `preserved_on_outage:${res.code || 'PAYPAL_UNAVAILABLE'}`,
          });
        } else if (res.reconciled) {
          const afterLifecycle = res.record ? deriveEntitlementLifecycleStatus(res.record, nowMs) : beforeLifecycle;
          if (afterLifecycle !== beforeLifecycle) {
            mismatchesFound += 1;
          }
          updatedCount += 1;
          findingsSummary.push({
            userId: sub.userId,
            provider: 'paypal',
            transactionId: refId,
            outcome: res.code || 'reconciled',
          });
        } else {
          findingsSummary.push({
            userId: sub.userId,
            provider: 'paypal',
            transactionId: refId,
            outcome: res.code || 'unchanged',
          });
        }
      } else if (sub.paymentGateway === 'razorpay') {
        const rzp = await verifyRazorpayIdentifier(refId, deps.razorpayCreds, {
          fetchImpl: deps.fetchImpl,
          nowMs,
        });
        if (rzp.apiUnavailable || rzp.code === 'RAZORPAY_CONFIG_MISSING' || rzp.code === 'RAZORPAY_UNAVAILABLE') {
          preservedOnOutageCount += 1;
          providerErrorsCount += 1;
          findingsSummary.push({
            userId: sub.userId,
            provider: 'razorpay',
            transactionId: refId,
            outcome: `preserved_on_outage:${rzp.code || 'RAZORPAY_UNAVAILABLE'}`,
          });
        } else if (rzp.ok && rzp.record) {
          const rec = rzp.record;
          const upd = await updateSubscriptionByPaymentReference(
            refId,
            (existing, lock) => ({
              ...(existing || {}),
              userId: lock.userId,
              userEmail: existing?.userEmail || lock.userEmail || null,
              providerCustomerId: rec.providerCustomerId || existing?.providerCustomerId || null,
              payerEmail: rec.payerEmail || existing?.payerEmail || null,
              transactionId: existing?.transactionId || rec.transactionId,
              orderId: rec.orderId || existing?.orderId || null,
              razorpaySubscriptionId: rec.razorpaySubscriptionId || existing?.razorpaySubscriptionId || null,
              subscriptionId: rec.razorpaySubscriptionId || existing?.subscriptionId || null,
              paymentGateway: 'razorpay',
              billingType: rec.razorpaySubscriptionId ? 'recurring' : existing?.billingType || 'one_time',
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
              billingCountry: existing?.billingCountry || 'IN',
              verifiedAt: new Date(nowMs).toISOString(),
              updatedAt: new Date(nowMs).toISOString(),
              source: 'razorpay_api_reconcile',
            }),
            nowMs
          );
          if (upd.updated) {
            updatedCount += 1;
            const afterLifecycle = upd.record ? deriveEntitlementLifecycleStatus(upd.record, nowMs) : beforeLifecycle;
            if (afterLifecycle !== beforeLifecycle) mismatchesFound += 1;
          }
          findingsSummary.push({
            userId: sub.userId,
            provider: 'razorpay',
            transactionId: refId,
            outcome: upd.updated ? 'reconciled_active' : 'unchanged',
          });
        } else if (
          rzp.code === 'PAYMENT_REFUNDED' ||
          rzp.code === 'PAYMENT_REVERSED' ||
          rzp.code === 'SUBSCRIPTION_EXPIRED'
        ) {
          const mappedStatus: 'refunded' | 'revoked' | 'expired' =
            rzp.code === 'PAYMENT_REFUNDED'
              ? 'refunded'
              : rzp.code === 'PAYMENT_REVERSED'
                ? 'revoked'
                : 'expired';
          const mappedPaymentStatus =
            rzp.code === 'PAYMENT_REFUNDED'
              ? 'REFUNDED'
              : rzp.code === 'PAYMENT_REVERSED'
                ? 'REVERSED'
                : 'EXPIRED';
          const upd = await updateSubscriptionByPaymentReference(
            refId,
            (existing, lock) => ({
              ...(existing || {}),
              userId: lock.userId,
              userEmail: existing?.userEmail || lock.userEmail || null,
              transactionId: existing?.transactionId || lock.transactionId,
              paymentGateway: 'razorpay',
              plan: existing?.plan || lock.plan,
              paymentStatus: mappedPaymentStatus,
              subscriptionStatus: mappedStatus,
              purchaseDate: existing?.purchaseDate || lock.purchaseDate,
              startDate: existing?.startDate || lock.purchaseDate,
              expiryDate: existing?.expiryDate || new Date(nowMs).toISOString(),
              billingCountry: existing?.billingCountry || 'IN',
              verifiedAt: new Date(nowMs).toISOString(),
              updatedAt: new Date(nowMs).toISOString(),
              source: 'razorpay_api_reconcile',
            }),
            nowMs
          );
          if (upd.updated) {
            updatedCount += 1;
            if (beforeLifecycle === 'active' || beforeLifecycle === 'cancelled_but_still_paid') {
              mismatchesFound += 1;
            }
          }
          findingsSummary.push({
            userId: sub.userId,
            provider: 'razorpay',
            transactionId: refId,
            outcome: `reconciled_${mappedStatus}`,
          });
        } else {
          findingsSummary.push({
            userId: sub.userId,
            provider: 'razorpay',
            transactionId: refId,
            outcome: rzp.code || 'unchanged',
          });
        }
      }
    }
  }

  const completedAt = new Date().toISOString();
  const runRecord: PersistentReconciliationRunRecord = {
    runId,
    trigger: params.trigger,
    actorEmail: params.actor.email,
    startedAt,
    completedAt,
    checkedCount,
    updatedCount,
    preservedOnOutageCount,
    mismatchesFound,
    providerErrorsCount,
    findingsSummary: findingsSummary.slice(0, 100),
  };

  if (platform.isConfigured) {
    await platform.saveReconciliationRun(runRecord).catch(() => {});
    await platform
      .saveAdminAuditLog({
        auditId: `aud_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
        actorUserId: params.actor.userId,
        actorEmail: params.actor.email,
        action: 'batch_reconcile',
        provider: 'unknown',
        reason: `Batch reconciliation (${params.trigger})`,
        outcome: `checked=${checkedCount},updated=${updatedCount},mismatches=${mismatchesFound},preservedOnOutage=${preservedOnOutageCount}`,
        beforeState: null,
        afterState: { runId, checkedCount, updatedCount, mismatchesFound, providerErrorsCount },
        createdAt: completedAt,
      })
      .catch(() => {});
  }

  return runRecord;
}

/**
 * Computes real persisted webhook delivery health, subscription lifecycle distribution,
 * support escalation queue counts, and reconciliation run history.
 */
export async function getWebhookAndSyncHealth(deps?: {
  platformAdapter?: PersistentPlatformAdapter;
  subscriptionAdapter?: PersistentSubscriptionAdapter;
  nowMs?: number;
}): Promise<WebhookAndSyncHealthSummary> {
  const platform = deps?.platformAdapter || getActivePlatformAdapter();
  const subAdapter = deps?.subscriptionAdapter || getActiveSubscriptionAdapter();
  const nowMs = deps?.nowMs ?? Date.now();
  const last24hMs = nowMs - 24 * 60 * 60 * 1000;

  const [allSubs, allWebhooks, allTickets, recentRuns] = await Promise.all([
    subAdapter.isConfigured && typeof subAdapter.listAllSubscriptions === 'function'
      ? subAdapter.listAllSubscriptions()
      : Promise.resolve([]),
    platform.isConfigured ? platform.listWebhookEvents() : Promise.resolve([]),
    platform.isConfigured ? platform.listSupportRequests(200) : Promise.resolve([]),
    platform.isConfigured ? platform.listReconciliationRuns(20) : Promise.resolve([]),
  ]);

  let active = 0;
  let cancelledButStillPaid = 0;
  let expired = 0;
  let refundedOrReversed = 0;
  for (const s of allSubs) {
    const lifecycle = deriveEntitlementLifecycleStatus(s, nowMs);
    if (lifecycle === 'active') active += 1;
    else if (lifecycle === 'cancelled_but_still_paid') cancelledButStillPaid += 1;
    else if (lifecycle === 'refunded' || lifecycle === 'reversed') refundedOrReversed += 1;
    else expired += 1;
  }

  const sortedWebhooks = [...allWebhooks].sort((a, b) => (b.processedAt || '').localeCompare(a.processedAt || ''));
  let last24hCount = 0;
  let last24hSignatureFailures = 0;
  let lastPaypalEventAt: string | null = null;
  let lastRazorpayEventAt: string | null = null;

  for (const ev of sortedWebhooks) {
    const ts = ev.processedAt ? new Date(ev.processedAt).getTime() : ev.eventTimeMs || 0;
    if (ts >= last24hMs) {
      last24hCount += 1;
      if (ev.signatureValid === false || ev.status === 'failed') {
        last24hSignatureFailures += 1;
      }
    }
    if (ev.provider === 'paypal' && !lastPaypalEventAt && ev.signatureValid !== false) {
      lastPaypalEventAt = ev.processedAt || ev.eventTimeIso;
    }
    if (ev.provider === 'razorpay' && !lastRazorpayEventAt && ev.signatureValid !== false) {
      lastRazorpayEventAt = ev.processedAt || ev.eventTimeIso;
    }
  }

  let openCount = 0;
  let inReviewCount = 0;
  let resolvedCount = 0;
  for (const t of allTickets) {
    if (t.status === 'open') openCount += 1;
    else if (t.status === 'in_review') inReviewCount += 1;
    else if (t.status === 'resolved') resolvedCount += 1;
  }

  return {
    persistentStoreConfigured: Boolean(platform.isConfigured && subAdapter.isConfigured),
    databaseId: platform.databaseId,
    projectId: platform.projectId,
    subscriptions: {
      total: allSubs.length,
      active,
      cancelledButStillPaid,
      expired,
      refundedOrReversed,
    },
    webhooks: {
      totalEvents: allWebhooks.length,
      last24hCount,
      last24hSignatureFailures,
      lastPaypalEventAt,
      lastRazorpayEventAt,
      recentEvents: sortedWebhooks.slice(0, 25).map((ev) => ({
        eventKey: ev.eventKey,
        provider: ev.provider,
        eventType: ev.eventType,
        resourceId: ev.resourceId || null,
        status: ev.status,
        signatureValid: ev.signatureValid !== false,
        processedAt: ev.processedAt,
        outcome: ev.outcome || null,
      })),
    },
    supportQueue: {
      openCount,
      inReviewCount,
      resolvedCount,
      totalCount: allTickets.length,
    },
    reconciliation: {
      lastRunAt: recentRuns[0]?.completedAt || recentRuns[0]?.startedAt || null,
      recentRuns: recentRuns.slice(0, 15),
    },
  };
}

