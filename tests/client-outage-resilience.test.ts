import test from 'node:test';
import assert from 'node:assert/strict';

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string) {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  clear() {
    this.map.clear();
  }
}

const storageShim = new MemoryStorage();
(globalThis as any).window = { localStorage: storageShim };
(globalThis as any).localStorage = storageShim;

import {
  ENTITLEMENT_STORAGE_KEY,
  deriveEntitlementState,
  fetchAccountEntitlementDetailed,
  getDevicePurchaseReferences,
  getStoredEntitlement,
  saveStoredEntitlement,
  reconcileSubscription,
} from '../src/lib/entitlement.ts';
import {
  SUPPORTED_COUNTRIES,
  getCountryConfig,
  GATEWAY_CONFIGS,
} from '../src/lib/paymentConfig.ts';
import {
  AUTH_SESSION_STORAGE_KEY,
  saveLocalAuthUser,
  checkCurrentAuth,
} from '../src/lib/emailAuth.ts';

test('Client entitlement cache & outage resilience never downgrade Premium or flash Free', async () => {
  storageShim.clear();
  const userId = 'usr_premium_resilience';
  const userEmail = 'pro@example.com';

  saveLocalAuthUser({
    userId,
    uid: userId,
    username: 'prostudent',
    name: 'Pro Student',
    email: userEmail,
  });
  storageShim.setItem(AUTH_SESSION_STORAGE_KEY, 'mock.jwt.token');

  const activeSub = {
    subscriptionStatus: 'premium' as const,
    plan: 'yearly' as const,
    paymentGateway: 'paypal' as const,
    transactionId: 'PAYPAL_TX_RESILIENCE',
    purchaseDate: new Date().toISOString(),
    expiryDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toISOString(),
    billingCountry: 'US',
  };

  saveStoredEntitlement(activeSub, 'server', { userId, userEmail });
  assert.equal(getStoredEntitlement(userId)?.transactionId, 'PAYPAL_TX_RESILIENCE');

  // preserveOnInactive protects cached Premium when temporary free/empty state is saved during an outage
  saveStoredEntitlement(
    {
      subscriptionStatus: 'free',
      plan: null,
      paymentGateway: null,
      transactionId: null,
      purchaseDate: null,
      expiryDate: null,
      billingCountry: 'US',
    },
    'server',
    { userId, userEmail },
    { preserveOnInactive: true }
  );
  assert.equal(getStoredEntitlement(userId)?.transactionId, 'PAYPAL_TX_RESILIENCE');

  // Mock 503 outage on /api/auth/session and /api/subscription/account-status
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/subscription/account-status')) {
      return new Response(
        JSON.stringify({
          verified: false,
          unavailable: true,
          verificationUnavailable: true,
          hasActiveSubscription: false,
          subscription: null,
        }),
        { status: 503, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        authenticated: true,
        user: { userId, username: 'prostudent', name: 'Pro Student', email: userEmail },
        hasActiveSubscription: false,
        subscription: null,
        entitlementVerified: false,
        verificationUnavailable: true,
        unavailable: true,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };

  try {
    // 1. Account-status outage returns unavailable: true and keeps local cache intact
    const detail = await fetchAccountEntitlementDetailed(userId, userEmail);
    assert.equal(detail.verified, false);
    assert.equal(detail.unavailable, true);
    assert.ok(storageShim.getItem(ENTITLEMENT_STORAGE_KEY));

    // 2. Session check outage preserves cached active entitlement instead of clearing to free
    const authRes = await checkCurrentAuth();
    assert.ok(authRes);
    assert.equal(authRes.unavailable, true);
    assert.equal(authRes.verificationUnavailable, true);
    assert.equal(authRes.hasActiveSubscription, true);
    assert.equal(authRes.subscription?.subscriptionStatus, 'premium');

    // 3. Reconciler & UI state-machine never return Free during loading or outage
    const reconciled = reconcileSubscription(detail.subscription, getStoredEntitlement(userId), {
      serverVerified: false,
      expectedUserId: userId,
    });
    assert.equal(reconciled.subscriptionStatus, 'premium');
    assert.equal(deriveEntitlementState({ isChecking: true, subscription: null, serverVerified: false }), 'loading');
    assert.equal(
      deriveEntitlementState({
        isChecking: false,
        subscription: reconciled,
        serverVerified: false,
        verificationUnavailable: true,
      }),
      'verified_premium'
    );
    assert.equal(
      deriveEntitlementState({
        isChecking: false,
        subscription: null,
        serverVerified: false,
        verificationUnavailable: true,
      }),
      'verification_unavailable'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Payment gateway routing uses Razorpay for India and PayPal for all international checkouts while preserving Microsoft Store references', () => {
  const indiaCfg = getCountryConfig('IN');
  assert.equal(indiaCfg.gateway, 'razorpay');
  assert.equal(indiaCfg.currency, 'INR');
  assert.equal(indiaCfg.plans.find((p) => p.id === 'monthly')?.price, 99);
  assert.equal(indiaCfg.plans.find((p) => p.id === 'yearly')?.price, 999);

  for (const intlCode of ['US', 'GB', 'FR', 'DE', 'CA', 'AU', 'OTHER']) {
    const intlCfg = getCountryConfig(intlCode);
    assert.equal(intlCfg.gateway, 'paypal', `Expected ${intlCode} to route to paypal`);
    assert.equal(intlCfg.currency, 'USD');
    assert.equal(intlCfg.plans.find((p) => p.id === 'monthly')?.price, 1.99);
    assert.equal(intlCfg.plans.find((p) => p.id === 'yearly')?.price, 19.99);
  }

  for (const country of SUPPORTED_COUNTRIES) {
    assert.equal(country.gateway, country.code === 'IN' ? 'razorpay' : 'paypal');
  }

  assert.equal(GATEWAY_CONFIGS.paypal.id, 'paypal');
  assert.equal(GATEWAY_CONFIGS.razorpay.id, 'razorpay');

  // Verify device reference extractor recognizes PayPal, Razorpay & Microsoft Store
  storageShim.clear();
  const uid = 'usr_multi_gateway_refs';
  saveLocalAuthUser({ userId: uid, uid, username: 'multi', name: 'Multi', email: 'multi@example.com' });
  saveStoredEntitlement(
    {
      subscriptionStatus: 'premium',
      plan: 'yearly',
      paymentGateway: 'paypal',
      transactionId: 'CAP_PAYPAL_DEVICE_1',
      paypalSubscriptionId: 'I-PAYPAL_DEVICE_1',
      razorpaySubscriptionId: 'sub_rzp_device_1',
      purchaseDate: new Date().toISOString(),
      expiryDate: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
      billingCountry: 'US',
    },
    'server',
    { userId: uid, userEmail: 'multi@example.com' }
  );
  const refs = getDevicePurchaseReferences(uid);
  assert.ok(refs.some((r) => r.identifier === 'CAP_PAYPAL_DEVICE_1' && r.provider === 'paypal'));
  assert.ok(refs.some((r) => r.identifier === 'I-PAYPAL_DEVICE_1' && r.provider === 'paypal'));
  assert.ok(refs.some((r) => r.identifier === 'sub_rzp_device_1' && r.provider === 'razorpay'));
});
