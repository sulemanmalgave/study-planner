import { Subscription } from '../types';
import { getAuthHeaders, getLocalAuthUser } from './emailAuth';

export const ENTITLEMENT_STORAGE_KEY = 'studyflow_premium_entitlement';
export const DB_STATE_STORAGE_KEY = 'studyflow_db_state';

export interface EntitlementRecord extends Subscription {
  lastVerifiedAt?: string;
  source?: 'payment' | 'restored' | 'cache' | 'server';
  userId?: string;
  userEmail?: string;
}

/**
 * Checks whether a subscription object comes from developer simulation / sandbox testing
 * rather than a real payment provider (Razorpay or PayPal).
 * Matches server-side ledger validation in server.ts.
 */
export function isSimulatedSubscription(sub?: Subscription | null): boolean {
  if (!sub) return false;
  const gateway = (sub.paymentGateway || sub.paymentProvider || '').toLowerCase().trim();
  if (gateway === 'developer_simulation' || gateway === 'simulation') {
    return true;
  }
  const refId = (sub.transactionId || sub.paymentId || sub.subscriptionId || '').trim();
  if (refId && (refId.startsWith('sim_e71b') || refId.startsWith('sim_dev') || refId === 'sim_6dd654f9-91b')) {
    return true;
  }
  // If no authentic gateway is recorded and refId has a sim_ prefix, treat as simulation
  if (refId && refId.startsWith('sim_') && gateway !== 'razorpay' && gateway !== 'paypal') {
    return true;
  }
  return false;
}

export function isRealUserId(userId?: string | null): boolean {
  if (!userId || typeof userId !== 'string') return false;
  const trimmed = userId.trim();
  return Boolean(
    trimmed &&
    trimmed !== 'default' &&
    !trimmed.startsWith('anon_') &&
    !trimmed.startsWith('dev_')
  );
}

/**
 * Returns a clean, explicit 'free' subscription record with all payment fields cleared.
 */
export function createFreeSubscription(billingCountry: string = 'US'): Subscription {
  return {
    subscriptionStatus: 'free',
    plan: null,
    paymentGateway: null,
    transactionId: null,
    subscriptionId: null,
    purchaseDate: null,
    expiryDate: null,
    billingCountry: billingCountry || 'US',
  };
}

/**
 * Checks whether a subscription object carries a non-placeholder payment verification reference
 * such as a transactionId, paymentId, or valid subscriptionId from a real payment provider.
 */
export function hasPaymentVerificationReference(sub?: Subscription | null): boolean {
  if (!sub || isSimulatedSubscription(sub)) {
    return false;
  }

  const candidates = [
    sub.transactionId,
    sub.subscriptionId,
    sub.paymentId,
    (sub as any).razorpaySubscriptionId,
    (sub as any).paypalSubscriptionId,
    (sub as any).orderId,
  ];

  return candidates.some((val) => {
    if (typeof val !== 'string') return false;
    const trimmed = val.trim();
    if (!trimmed || trimmed.length < 3) return false;
    const lower = trimmed.toLowerCase();
    return (
      lower !== 'null' &&
      lower !== 'undefined' &&
      lower !== 'none' &&
      lower !== 'free' &&
      lower !== 'false' &&
      lower !== 'n/a' &&
      lower !== 'fake' &&
      lower !== 'placeholder'
    );
  });
}

/**
 * Parses `expiryDate` into a finite epoch timestamp, or returns `null` if missing/invalid.
 */
export function getValidExpiryTimestamp(sub?: Subscription | null): number | null {
  if (!sub || typeof sub.expiryDate !== 'string' || !sub.expiryDate.trim()) {
    return null;
  }
  const expiryTime = new Date(sub.expiryDate).getTime();
  if (!Number.isFinite(expiryTime)) {
    return null;
  }
  return expiryTime;
}

/**
 * Validates whether a given subscription/entitlement object is currently active and unexpired.
 * Strictly requires a verified payment reference AND a non-null, validly active future expiryDate.
 * Supports "cancelled but paid through" until expiryDate, while immediately rejecting
 * refunded, revoked, suspended, expired, simulated, or free records.
 */
export function isEntitlementActive(sub?: Subscription | null): boolean {
  if (!sub) return false;

  // DEVELOPER_SIMULATION must never grant Premium in production or UI
  if (isSimulatedSubscription(sub)) {
    return false;
  }

  const rawStatus = (sub.subscriptionStatus || '').toLowerCase().trim();
  const altStatus = ((sub as any).status || '').toLowerCase().trim();
  const paymentStatus = ((sub as any).paymentStatus || '').toUpperCase().trim();

  // Explicitly free, expired, refunded, revoked, or suspended statuses must NEVER appear active
  if (
    rawStatus === 'free' ||
    rawStatus === 'expired' ||
    rawStatus === 'refunded' ||
    rawStatus === 'revoked' ||
    rawStatus === 'suspended' ||
    altStatus === 'expired' ||
    altStatus === 'refunded' ||
    altStatus === 'revoked' ||
    altStatus === 'suspended' ||
    paymentStatus === 'REFUNDED' ||
    paymentStatus === 'PARTIALLY_REFUNDED' ||
    paymentStatus === 'REVERSED' ||
    paymentStatus === 'DECLINED' ||
    paymentStatus === 'VOIDED'
  ) {
    return false;
  }

  // Must carry an explicit active, premium, or cancelled-paid-through status
  const isStatusEntitled =
    rawStatus === 'premium' ||
    rawStatus === 'active' ||
    rawStatus === 'cancelled' ||
    altStatus === 'active' ||
    altStatus === 'cancelled';

  if (!isStatusEntitled) return false;

  // Must carry a real payment verification reference (transactionId, paymentId, or subscriptionId)
  if (!hasPaymentVerificationReference(sub)) {
    return false;
  }

  // Strictly determined by a non-null, validly formatted future expiryDate check
  const expiryTime = getValidExpiryTimestamp(sub);
  if (expiryTime === null) {
    return false;
  }

  return expiryTime > Date.now();
}

/**
 * Clears the cached device entitlement record (used on explicit sign-out or account switch).
 */
export function clearStoredEntitlement(): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return;
  }
  try {
    localStorage.removeItem(ENTITLEMENT_STORAGE_KEY);
  } catch (err) {
    console.warn('[Entitlement] Error clearing stored entitlement:', err);
  }
}

/**
 * Retrieves the independent entitlement record from browser storage.
 * Strictly user-scoped: NEVER returns untagged records, unverified 'cache' records,
 * or records belonging to another user.
 */
export function getStoredEntitlement(expectedUserId?: string): EntitlementRecord | null {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return null;
  }
  try {
    const currentUser = getLocalAuthUser();
    const currentUid = expectedUserId || currentUser?.userId || currentUser?.uid;

    // Guest / anonymous sessions never inherit stored Premium entitlements
    if (!isRealUserId(currentUid)) {
      return null;
    }

    const stored = localStorage.getItem(ENTITLEMENT_STORAGE_KEY);
    if (!stored) {
      return null;
    }

    const parsed = JSON.parse(stored) as EntitlementRecord;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }

    // Must be explicitly tagged with the exact same authenticated userId
    if (!parsed.userId || parsed.userId !== currentUid) {
      return null;
    }

    // Never trust unverified self-migrated cache records
    if (parsed.source === 'cache') {
      return null;
    }

    if (!isEntitlementActive(parsed)) {
      return null;
    }

    return parsed;
  } catch (err) {
    console.warn('[Entitlement] Error reading stored entitlement:', err);
  }

  return null;
}

/**
 * Durably saves an independent entitlement record to dedicated storage ONLY for
 * an active, server/payment-verified subscription owned by a real authenticated user.
 * When a user's authoritative status is free or expired, clears stale active cache.
 */
export function saveStoredEntitlement(
  subscription: Subscription,
  source: 'payment' | 'restored' | 'cache' | 'server' = 'server',
  userDetails?: { userId?: string; userEmail?: string }
): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return;
  }

  try {
    const currentUser = getLocalAuthUser();
    const resolvedUid = userDetails?.userId || currentUser?.userId || currentUser?.uid;
    const resolvedEmail = userDetails?.userEmail || currentUser?.email || undefined;

    if (!isRealUserId(resolvedUid)) {
      return;
    }

    // Never persist simulated or inactive entitlements as active
    if (isSimulatedSubscription(subscription) || !isEntitlementActive(subscription) || source === 'cache') {
      const existingRaw = localStorage.getItem(ENTITLEMENT_STORAGE_KEY);
      if (existingRaw) {
        try {
          const existingParsed = JSON.parse(existingRaw) as EntitlementRecord;
          if (!existingParsed?.userId || existingParsed.userId === resolvedUid) {
            localStorage.removeItem(ENTITLEMENT_STORAGE_KEY);
          }
        } catch {
          localStorage.removeItem(ENTITLEMENT_STORAGE_KEY);
        }
      }
      return;
    }

    const record: EntitlementRecord = {
      ...subscription,
      source,
      lastVerifiedAt: new Date().toISOString(),
      userId: resolvedUid,
      ...(resolvedEmail ? { userEmail: resolvedEmail } : {}),
    };

    localStorage.setItem(ENTITLEMENT_STORAGE_KEY, JSON.stringify(record));

    // Keep legacy dbState profile subscription synchronized only if it belongs to this same user
    const currentDbStateRaw = localStorage.getItem(DB_STATE_STORAGE_KEY);
    if (currentDbStateRaw) {
      try {
        const currentDbState = JSON.parse(currentDbStateRaw);
        const stateUid = currentDbState?.profile?.userId || currentDbState?.profile?.id;
        if (currentDbState && currentDbState.profile && (!stateUid || stateUid === resolvedUid)) {
          currentDbState.profile.subscription = { ...subscription };
          localStorage.setItem(DB_STATE_STORAGE_KEY, JSON.stringify(currentDbState));
        }
      } catch {
        // Ignore JSON parse warning
      }
    }
  } catch (err) {
    console.warn('[Entitlement] Error saving stored entitlement:', err);
  }
}

export interface ReconcileOptions {
  serverVerified?: boolean;
  expectedUserId?: string;
}

/**
 * Reconciles incoming subscription state with locally cached verified entitlement.
 * - Explicitly defaults to 'free' status if no valid payment verification reference
 *   (e.g., transactionId, paymentId, or valid subscriptionId) is present in fetched user data.
 * - When `serverVerified` is true (authoritative backend check), server truth wins
 *   so genuine Free or Expired accounts can NEVER be elevated by stale cache.
 * - When backend verification is unavailable (`serverVerified === false`), preserves an active
 *   verified local entitlement only when it strictly matches `expectedUserId`, carries a valid
 *   payment verification reference, and passes a non-null future expiryDate check.
 */
export function reconcileSubscription(
  incomingSub: Subscription | null | undefined,
  localEntitlement: EntitlementRecord | null,
  options: ReconcileOptions = {}
): Subscription {
  const { serverVerified = false, expectedUserId } = options;
  const billingCountry = incomingSub?.billingCountry || localEntitlement?.billingCountry || 'US';

  const incomingHasPaymentRef = hasPaymentVerificationReference(incomingSub);
  const incomingExpiryTime = getValidExpiryTimestamp(incomingSub);

  // 1. Validate fetched user subscription data if it carries a payment verification reference
  if (incomingSub && !isSimulatedSubscription(incomingSub) && incomingHasPaymentRef) {
    if (isEntitlementActive(incomingSub)) {
      const altStatus = ((incomingSub as any).status || '').toLowerCase().trim();
      return {
        ...incomingSub,
        subscriptionStatus: 'premium',
        status: altStatus === 'cancelled' ? 'cancelled' : 'active',
      };
    }

    // Valid payment verification reference whose expiryDate has validly elapsed -> mark expired
    if (incomingExpiryTime !== null && incomingExpiryTime <= Date.now()) {
      return {
        ...incomingSub,
        subscriptionStatus: 'expired',
        status: 'expired',
      };
    }

    const rawStatus = (incomingSub.subscriptionStatus || '').toLowerCase().trim();
    const altStatus = ((incomingSub as any).status || '').toLowerCase().trim();
    if (
      rawStatus === 'expired' ||
      rawStatus === 'refunded' ||
      rawStatus === 'revoked' ||
      rawStatus === 'suspended' ||
      altStatus === 'expired' ||
      altStatus === 'refunded' ||
      altStatus === 'revoked' ||
      altStatus === 'suspended'
    ) {
      return {
        ...incomingSub,
        subscriptionStatus: 'expired',
        status: altStatus || rawStatus,
      };
    }

    // Payment reference without a valid non-null expiryDate cannot be considered active
    return createFreeSubscription(billingCountry);
  }

  // 2. Authoritative server response with no payment verification reference explicitly defaults to 'free'
  if (serverVerified) {
    return createFreeSubscription(billingCountry);
  }

  // 3. Transient offline/unavailable fallback ONLY for strictly verified matching subscriber
  const currentUid = expectedUserId || getLocalAuthUser()?.userId || getLocalAuthUser()?.uid;
  const localMatchesUser = Boolean(
    localEntitlement &&
    isRealUserId(currentUid) &&
    localEntitlement.userId === currentUid &&
    localEntitlement.source !== 'cache' &&
    hasPaymentVerificationReference(localEntitlement) &&
    isEntitlementActive(localEntitlement)
  );

  if (localMatchesUser && localEntitlement) {
    return { ...localEntitlement };
  }

  // Explicitly default to 'free' when no valid payment verification reference is found
  return createFreeSubscription(billingCountry);
}

/**
 * Asynchronously synchronizes the verified entitlement to the backend server
 * so server endpoints stay authoritatively informed.
 */
export async function syncEntitlementToBackend(
  entitlement: Subscription,
  userDetails?: { userId?: string; userEmail?: string }
): Promise<boolean> {
  if (!isEntitlementActive(entitlement)) return false;
  try {
    const authHeaders = getAuthHeaders();
    const res = await fetch('/api/subscription/sync-entitlement', {
      method: 'POST',
      credentials: 'include',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        ...(userDetails?.userId ? { 'x-user-id': userDetails.userId } : {}),
        ...(userDetails?.userEmail ? { 'x-user-email': userDetails.userEmail } : {}),
      },
      body: JSON.stringify({
        subscription: entitlement,
        userId: userDetails?.userId,
        userEmail: userDetails?.userEmail,
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface BackendEntitlementResult {
  subscription: Subscription | null;
  verified: boolean;
  unavailable?: boolean;
}

/**
 * Queries the backend ledger for the authenticated user's entitlement with full status clarity
 * (distinguishing an authoritative free/expired account from a transient network/gateway outage).
 */
export async function fetchAccountEntitlementDetailed(
  userId?: string,
  userEmail?: string
): Promise<BackendEntitlementResult> {
  if (!isRealUserId(userId)) {
    return { subscription: null, verified: true };
  }
  try {
    const query = new URLSearchParams();
    if (userId) query.set('userId', userId);
    if (userEmail) query.set('userEmail', userEmail);

    const authHeaders = getAuthHeaders();
    const res = await fetch(`/api/subscription/account-status${query.toString() ? `?${query.toString()}` : ''}`, {
      credentials: 'include',
      headers: {
        ...authHeaders,
        ...(userId ? { 'x-user-id': userId } : {}),
        ...(userEmail ? { 'x-user-email': userEmail } : {}),
      },
    });
    if (!res.ok) {
      return { subscription: null, verified: false, unavailable: true };
    }
    const data = await res.json();
    if (data.verificationUnavailable) {
      return { subscription: null, verified: false, unavailable: true };
    }
    const reconciledSub = reconcileSubscription(
      data.subscription || null,
      null,
      { serverVerified: true, expectedUserId: userId }
    );

    if (isEntitlementActive(reconciledSub)) {
      saveStoredEntitlement(reconciledSub, 'server', { userId, userEmail });
      return { subscription: reconciledSub, verified: true };
    }

    // Authoritative server response says user is free or expired: clear any stale active cache for this user
    saveStoredEntitlement(reconciledSub, 'server', { userId, userEmail });
    return { subscription: reconciledSub, verified: true };
  } catch (err) {
    console.warn('[Entitlement] Error querying account status from backend:', err);
    return { subscription: null, verified: false, unavailable: true };
  }
}

/**
 * Checks the backend ledger for an active subscription associated with the authenticated user account.
 */
export async function fetchAccountEntitlementFromBackend(
  userId?: string,
  userEmail?: string
): Promise<Subscription | null> {
  const result = await fetchAccountEntitlementDetailed(userId, userEmail);
  return result.subscription && isEntitlementActive(result.subscription) ? result.subscription : null;
}
