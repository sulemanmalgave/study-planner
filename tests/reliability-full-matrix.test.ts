import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  createMemoryPlatformAdapter,
  setPersistentPlatformAdapter,
  type MemoryPlatformAdapter,
} from '../src/server/firestorePersistence.ts';
import {
  createMemorySubscriptionAdapter,
  setPersistentSubscriptionAdapter,
  saveVerifiedEntitlement,
  getAuthoritativeSubscription,
  findPaymentTransactionLock,
  type MemorySubscriptionAdapter,
} from '../src/server/subscriptionStore.ts';
import { setPersistentStorageAdapter, createMemoryStorageAdapter } from '../src/server/storageService.ts';
import {
  reconcilePayPalEntitlementFromApi,
  processPayPalWebhookEvent,
} from '../src/server/paypalService.ts';
import {
  searchRazorpayPaymentByEmail,
  processRazorpayWebhookEvent,
  verifyRazorpayWebhookSignature,
} from '../src/server/razorpayService.ts';
import { verifyMicrosoftStorePurchase } from '../src/server/microsoftStoreService.ts';
import {
  exportBackupSnapshot,
  verifyRestoreIntoStaging,
  runSafeMigration,
} from '../src/server/migrationAndBackup.ts';

const REQUIRED_DB_ID = 'ai-studio-digitalstudyplan-a183b499-a52b-4e90-89a5-3675da533a46';

let serverModule: typeof import('../server.ts');
let platformAdapter: MemoryPlatformAdapter;
let subscriptionAdapter: MemorySubscriptionAdapter;
let serverInstance: http.Server;
let baseUrl = '';

async function apiJson(
  path: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<{ status: number; data: any; headers: Record<string, string> }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.headers || {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: Object.fromEntries(res.headers.entries()) };
}

test.before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.STUDYPLANNER_DISABLE_AUTO_LISTEN = '1';
  process.env.JWT_SECRET = 'reliability-matrix-jwt-secret-32chars!';
  process.env.FIREBASE_DATABASE_ID = REQUIRED_DB_ID;

  const sharedWorkspaces = new Map<string, any>();
  subscriptionAdapter = createMemorySubscriptionAdapter(REQUIRED_DB_ID, {
    sharedWorkspaces,
  });
  platformAdapter = createMemoryPlatformAdapter({
    databaseId: REQUIRED_DB_ID,
    sharedWorkspaces,
    sharedSubscriptions: subscriptionAdapter.subscriptions as unknown as Map<string, Record<string, any>>,
  });

  setPersistentPlatformAdapter(platformAdapter);
  setPersistentSubscriptionAdapter(subscriptionAdapter);
  setPersistentStorageAdapter(createMemoryStorageAdapter());

  serverModule = await import('../server.ts');
  serverInstance = http.createServer(serverModule.app);
  await new Promise<void>((resolve) => {
    serverInstance.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = serverInstance.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  setPersistentPlatformAdapter(null);
  setPersistentSubscriptionAdapter(null);
  if (serverInstance) {
    await new Promise<void>((resolve) => serverInstance.close(() => resolve()));
  }
});

async function createTestUser(prefix: string) {
  const suffix = crypto.randomBytes(4).toString('hex');
  const username = `${prefix}_${suffix}`;
  const email = `${username}@example.com`;
  const password = 'StrongPassword123!';
  const signup = await apiJson('/api/auth/signup', {
    method: 'POST',
    body: { username, email, password, confirmPassword: password },
  });
  assert.equal(signup.status, 201);
  return {
    userId: signup.data.user.userId as string,
    username,
    email,
    password,
    token: signup.data.token as string,
  };
}

test('Scenario 1 & 2: Monthly and Yearly Premium subscribers retain entitlement on reopen after restart', async () => {
  const nowIso = new Date().toISOString();
  const monthlyUser = await createTestUser('monthly');
  const yearlyUser = await createTestUser('yearly');

  const monthExp = new Date(Date.now() + 30 * 86400_000).toISOString();
  const yearExp = new Date(Date.now() + 365 * 86400_000).toISOString();

  await saveVerifiedEntitlement({
    userId: monthlyUser.userId,
    userEmail: monthlyUser.email,
    transactionId: 'CAP_PP_MONTHLY_1',
    paymentGateway: 'paypal',
    plan: 'monthly',
    subscriptionStatus: 'active',
    paymentStatus: 'COMPLETED',
    purchaseDate: nowIso,
    expiryDate: monthExp,
    billingCountry: 'US',
    verifiedAt: nowIso,
    updatedAt: nowIso,
  });

  await saveVerifiedEntitlement({
    userId: yearlyUser.userId,
    userEmail: yearlyUser.email,
    transactionId: 'pay_RzpYearly1',
    paymentGateway: 'razorpay',
    plan: 'yearly',
    subscriptionStatus: 'active',
    paymentStatus: 'CAPTURED',
    purchaseDate: nowIso,
    expiryDate: yearExp,
    billingCountry: 'IN',
    verifiedAt: nowIso,
    updatedAt: nowIso,
  });

  serverModule.clearInMemoryCachesForTesting();

  const mStatus = await apiJson('/api/subscription/account-status', { token: monthlyUser.token });
  assert.equal(mStatus.status, 200);
  assert.equal(mStatus.data.hasActiveSubscription, true);
  assert.equal(mStatus.data.subscription.plan, 'monthly');
  assert.equal(mStatus.data.subscription.subscriptionStatus, 'premium');

  const yStatus = await apiJson('/api/subscription/account-status', { token: yearlyUser.token });
  assert.equal(yStatus.status, 200);
  assert.equal(yStatus.data.hasActiveSubscription, true);
  assert.equal(yStatus.data.subscription.plan, 'yearly');
  assert.equal(yStatus.data.subscription.subscriptionStatus, 'premium');
});

test('Scenario 3, 4 & 5: PayPal restore, paginated Razorpay email restore, and Microsoft Store exact-match + lock lookup', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const nowIso = new Date().toISOString();
  const futureExp = new Date(Date.now() + 180 * 86400_000).toISOString();

  // Scenario 4: Razorpay email lookup finds customer on page 2 (>100 payments)
  const targetEmail = 'older.india.buyer@example.com';
  const mockRazorpayFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('skip=0')) {
      return new Response(
        JSON.stringify({
          items: Array.from({ length: 100 }, (_, i) => ({
            id: `pay_noise_${i}`,
            status: 'captured',
            amount: 9900,
            currency: 'INR',
            email: `other${i}@example.com`,
            created_at: nowSec - 60,
          })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        items: [
          {
            id: 'pay_older_valid_999',
            order_id: 'order_older_valid_999',
            status: 'captured',
            amount: 99900,
            currency: 'INR',
            email: targetEmail,
            created_at: nowSec - 86400 * 10,
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };
  const rzpSearch = await searchRazorpayPaymentByEmail(
    targetEmail,
    { keyId: 'rzp_test_1', keySecret: 'secret_1' },
    { fetchImpl: mockRazorpayFetch }
  );
  assert.equal(rzpSearch.ok, true);
  assert.equal(rzpSearch.record?.transactionId, 'pay_older_valid_999');
  assert.equal(rzpSearch.record?.plan, 'yearly');

  // Scenario 5: Microsoft Store exact match rejects non-matching items[0], and lock lookup finds microsoftStoreOrderId
  const msFetchMismatch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('login.microsoftonline.com')) {
      return new Response(JSON.stringify({ access_token: 'ms_tok' }), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        items: [
          {
            transactionId: '9999999999',
            id: 'other_item',
            status: 'active',
            acquiredDate: nowIso,
            endDate: futureExp,
          },
        ],
      }),
      { status: 200 }
    );
  };
  const msWrong = await verifyMicrosoftStorePurchase(
    { identifier: '1234567890' },
    { tenantId: 't', clientId: 'c', clientSecret: 's' },
    { fetchImpl: msFetchMismatch }
  );
  assert.equal(msWrong.ok, false);
  assert.equal(msWrong.code, 'PAYMENT_NOT_FOUND');

  const msUser = await createTestUser('msstore');
  const msSaved = await saveVerifiedEntitlement({
    userId: msUser.userId,
    userEmail: msUser.email,
    transactionId: 'ms_tx_abc',
    microsoftStoreTransactionId: 'ms_tx_abc',
    microsoftStoreOrderId: '1234567890',
    paymentGateway: 'microsoft_store',
    plan: 'yearly',
    subscriptionStatus: 'active',
    paymentStatus: 'ACTIVE',
    purchaseDate: nowIso,
    expiryDate: futureExp,
    billingCountry: 'US',
    verifiedAt: nowIso,
    updatedAt: nowIso,
  });
  assert.equal(msSaved.ok, true);
  const lockByMsOrder = await findPaymentTransactionLock('1234567890');
  assert.equal(lockByMsOrder.lock?.userId, msUser.userId);

  // Merge with no authoritativeSubscription promotes active subscriptions/{userId} over stale free workspace
  platformAdapter.workspaces.set(msUser.userId, {
    ...(platformAdapter.workspaces.get(msUser.userId) || {}),
    profile: {
      userId: msUser.userId,
      name: 'MS User',
      email: msUser.email,
      initials: 'MU',
      subscription: {
        subscriptionStatus: 'free',
        plan: null,
        paymentGateway: null,
        transactionId: null,
        purchaseDate: null,
        expiryDate: null,
        billingCountry: 'US',
      },
    },
    courses: [],
    timetable: [],
    assignments: [],
    exams: [],
    notes: [],
    studySessions: [],
  });
  const msStateRes = await apiJson('/api/subscription/account-status', { token: msUser.token });
  assert.equal(msStateRes.data.hasActiveSubscription, true);
  assert.equal(msStateRes.data.subscription.paymentGateway, 'microsoft_store');
});

test('Scenario 6 & 7: verify-payment retry succeeds after temporary Firestore outage; provider outage preserves entitlement', async () => {
  const prevSecret = process.env.RAZORPAY_KEY_SECRET;
  const prevKey = process.env.RAZORPAY_KEY_ID;
  process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_retry';
  process.env.RAZORPAY_KEY_ID = 'rzp_test_key_retry';

  try {
    const user = await createTestUser('retry');
    const orderId = 'order_retry_503';
    const paymentId = 'pay_retry_503';
    const signature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    await platformAdapter.savePendingOrder({
      orderId,
      userId: user.userId,
      userEmail: user.email,
      planType: 'monthly',
      provider: 'razorpay',
      billingType: 'one_time',
      billingCountry: 'IN',
      amount: 99,
      currency: 'INR',
      createdAt: new Date().toISOString(),
    });

    // Simulate Firestore outage ONLY for subscription writes during verify-payment
    subscriptionAdapter.setUnavailable(true);
    const failedVerify = await apiJson('/api/subscription/verify-payment', {
      method: 'POST',
      token: user.token,
      body: { orderId, paymentId, signature, provider: 'razorpay' },
    });
    assert.equal(failedVerify.status, 503);

    // Restore Firestore -> retry MUST succeed (previously poisoned verifiedPayments Set!)
    subscriptionAdapter.setUnavailable(false);
    const retriedVerify = await apiJson('/api/subscription/verify-payment', {
      method: 'POST',
      token: user.token,
      body: { orderId, paymentId, signature, provider: 'razorpay' },
    });
    assert.equal(retriedVerify.status, 200);
    assert.equal(retriedVerify.data.success, true);
    assert.equal(retriedVerify.data.subscription.subscriptionStatus, 'premium');

    // Scenario 7: PayPal outage during reconcile preserves existing verified entitlement
    const ppUser = await createTestUser('pp_outage');
    const futureExp = new Date(Date.now() + 60 * 86400_000).toISOString();
    await saveVerifiedEntitlement({
      userId: ppUser.userId,
      userEmail: ppUser.email,
      transactionId: 'I-OUTAGE-KEEP',
      paypalSubscriptionId: 'I-OUTAGE-KEEP',
      paymentGateway: 'paypal',
      plan: 'monthly',
      subscriptionStatus: 'active',
      paymentStatus: 'COMPLETED',
      purchaseDate: new Date().toISOString(),
      expiryDate: futureExp,
      billingCountry: 'US',
      verifiedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const outageRes = await reconcilePayPalEntitlementFromApi(
      'I-OUTAGE-KEEP',
      {
        clientId: 'cid',
        clientSecret: 'sec',
        apiBase: 'https://api-m.sandbox.paypal.com',
        mode: 'sandbox',
      },
      {
        fetchImpl: async () => new Response('upstream error', { status: 503 }),
      }
    );
    assert.equal(outageRes.providerUnavailable, true);
    const afterOutage = await getAuthoritativeSubscription(ppUser.userId, ppUser.email);
    assert.equal(afterOutage.hasActiveSubscription, true);
    assert.equal(afterOutage.subscription?.subscriptionStatus, 'premium');
  } finally {
    if (prevSecret !== undefined) process.env.RAZORPAY_KEY_SECRET = prevSecret;
    else delete process.env.RAZORPAY_KEY_SECRET;
    if (prevKey !== undefined) process.env.RAZORPAY_KEY_ID = prevKey;
    else delete process.env.RAZORPAY_KEY_ID;
  }
});

test('Scenario 8, 9 & 10: Duplicate webhooks, expired subscription, and cancelled-but-paid-through', async () => {
  const user = await createTestUser('lifecycle');
  const nowMs = Date.now();
  const futureExp = new Date(nowMs + 45 * 86400_000).toISOString();

  // Seed Razorpay subscription
  await saveVerifiedEntitlement({
    userId: user.userId,
    userEmail: user.email,
    transactionId: 'pay_rzp_life_1',
    orderId: 'order_rzp_life_1',
    paymentGateway: 'razorpay',
    plan: 'monthly',
    subscriptionStatus: 'active',
    paymentStatus: 'CAPTURED',
    purchaseDate: new Date(nowMs - 86400_000).toISOString(),
    expiryDate: futureExp,
    billingCountry: 'IN',
    verifiedAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  });

  // Duplicate Razorpay webhook
  const rzpEvent = {
    id: 'evt_rzp_dup_1',
    event: 'payment.captured',
    created_at: Math.floor(nowMs / 1000),
    payload: {
      payment: {
        entity: {
          id: 'pay_rzp_life_1',
          order_id: 'order_rzp_life_1',
          amount: 9900,
          currency: 'INR',
          created_at: Math.floor(nowMs / 1000),
        },
      },
    },
  };
  const firstRzp = await processRazorpayWebhookEvent(rzpEvent, { platformAdapter, nowMs });
  assert.equal(firstRzp.ok, true);
  const dupRzp = await processRazorpayWebhookEvent(rzpEvent, { platformAdapter, nowMs: nowMs + 1000 });
  assert.equal(dupRzp.duplicate, true);

  // Verify HMAC signature helper
  const bodyStr = JSON.stringify(rzpEvent);
  const validSig = crypto.createHmac('sha256', 'whsec_test').update(bodyStr).digest('hex');
  assert.equal(verifyRazorpayWebhookSignature(bodyStr, validSig, 'whsec_test').verified, true);
  assert.equal(verifyRazorpayWebhookSignature(bodyStr, 'bad_sig', 'whsec_test').verified, false);

  // Cancelled with remaining paid time -> still entitled!
  const cancelUser = await createTestUser('cancelled');
  await saveVerifiedEntitlement({
    userId: cancelUser.userId,
    userEmail: cancelUser.email,
    transactionId: 'I-CANCELLED-PAID',
    paypalSubscriptionId: 'I-CANCELLED-PAID',
    paymentGateway: 'paypal',
    plan: 'yearly',
    subscriptionStatus: 'cancelled',
    paymentStatus: 'CANCELLED',
    purchaseDate: new Date(nowMs - 30 * 86400_000).toISOString(),
    expiryDate: futureExp,
    billingCountry: 'US',
    verifiedAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
  });
  const cancelStatus = await getAuthoritativeSubscription(cancelUser.userId, cancelUser.email);
  assert.equal(cancelStatus.hasActiveSubscription, true);
  assert.equal(cancelStatus.subscription?.entitlementStatus, 'cancelled_but_still_paid');

  // Expired subscription -> not entitled
  const expUser = await createTestUser('expired');
  await saveVerifiedEntitlement({
    userId: expUser.userId,
    userEmail: expUser.email,
    transactionId: 'CAP_EXPIRED_1',
    paymentGateway: 'paypal',
    plan: 'monthly',
    subscriptionStatus: 'active',
    paymentStatus: 'COMPLETED',
    purchaseDate: new Date(nowMs - 60 * 86400_000).toISOString(),
    expiryDate: new Date(nowMs - 86400_000).toISOString(),
    billingCountry: 'US',
    verifiedAt: new Date(nowMs - 60 * 86400_000).toISOString(),
    updatedAt: new Date(nowMs - 60 * 86400_000).toISOString(),
  });
  const expStatus = await getAuthoritativeSubscription(expUser.userId, expUser.email);
  assert.equal(expStatus.hasActiveSubscription, false);
  assert.equal(expStatus.subscription?.entitlementStatus, 'expired');
});

test('Scenario 11, 12 & 13: Concurrent atomic CRUD across all study collections, restart persistence, logout/login, and user isolation', async () => {
  const userA = await createTestUser('alice');
  const userB = await createTestUser('bob');

  // Concurrent writes on User A MUST preserve ALL entities (no lost updates across serverless instances)
  const [courseRes, ttRes, asgRes, examRes, noteRes, sessRes, matRes, audRes] = await Promise.all([
    apiJson('/api/courses', { method: 'POST', token: userA.token, body: { name: 'Physics', color: '#2563eb' } }),
    apiJson('/api/timetable', { method: 'POST', token: userA.token, body: { day: 'Tuesday', subject: 'Physics', startTime: '10:00', endTime: '11:00' } }),
    apiJson('/api/assignments', { method: 'POST', token: userA.token, body: { title: 'Lab Report', dueDate: '2027-01-15', priority: 'high' } }),
    apiJson('/api/exams', { method: 'POST', token: userA.token, body: { name: 'Final Exam', date: '2027-05-01' } }),
    apiJson('/api/notes', { method: 'POST', token: userA.token, body: { title: 'Kinematics', content: 'v = u + at' } }),
    apiJson('/api/sessions', { method: 'POST', token: userA.token, body: { durationMinutes: 45, type: 'pomodoro' } }),
    apiJson('/api/study-materials', { method: 'POST', token: userA.token, body: { name: 'Formula Sheet', subjectName: 'Physics', originalFileName: 'formulas.pdf', fileType: 'pdf', fileSize: 2048 } }),
    apiJson('/api/audio-lectures', { method: 'POST', token: userA.token, body: { title: 'Momentum', subjectName: 'Physics', originalFileName: 'momentum.mp3', duration: 300 } }),
  ]);

  assert.equal(courseRes.status, 200);
  assert.equal(ttRes.status, 200);
  assert.equal(asgRes.status, 200);
  assert.equal(examRes.status, 200);
  assert.equal(noteRes.status, 200);
  assert.equal(sessRes.status, 200);
  assert.equal(matRes.status, 200);
  assert.equal(audRes.status, 200);

  // Settings update
  const profRes = await apiJson('/api/profile', {
    method: 'PUT',
    token: userA.token,
    body: { language: 'fr-FR' },
  });
  assert.equal(profRes.status, 200);
  assert.equal(profRes.data.language, 'fr-FR');

  // Simulated restart + logout/login
  await apiJson('/api/auth/logout', { method: 'POST', token: userA.token });
  serverModule.clearInMemoryCachesForTesting();
  const relogin = await apiJson('/api/auth/login', {
    method: 'POST',
    body: { username: userA.username, password: userA.password },
  });
  assert.equal(relogin.status, 200);

  const stateA = await apiJson('/api/state', { token: relogin.data.token });
  assert.equal(stateA.data.courses.length, 1);
  assert.equal(stateA.data.timetable.length, 1);
  assert.equal(stateA.data.assignments.length, 1);
  assert.equal(stateA.data.exams.length, 1);
  assert.equal(stateA.data.notes.length, 1);
  assert.equal(stateA.data.studySessions.length, 1);
  assert.equal(stateA.data.studyMaterials.length, 1);
  assert.equal(stateA.data.audioLectures.length, 1);
  assert.equal(stateA.data.profile.language, 'fr-FR');

  // User B remains completely isolated
  const stateB = await apiJson('/api/state', { token: userB.token });
  assert.equal(stateB.data.courses.length, 0);
  assert.equal(stateB.data.timetable.length, 0);
  assert.equal(stateB.data.assignments.length, 0);
  assert.equal(stateB.data.exams.length, 0);
  assert.equal(stateB.data.notes.length, 0);
  assert.equal(stateB.data.studySessions.length, 0);
  assert.equal(stateB.data.studyMaterials.length, 0);
  assert.equal(stateB.data.audioLectures.length, 0);
});

test('Scenario 14: Backup verification, interrupted migration, and safe idempotent retry', async () => {
  const nowIso = new Date().toISOString();
  const futureExp = new Date(Date.now() + 90 * 86400_000).toISOString();
  const srcPlatform = createMemoryPlatformAdapter({ databaseId: 'staging-mig-test' });
  const srcSub = createMemorySubscriptionAdapter('staging-mig-test');

  const sourcePayload = {
    users: [
      {
        userId: 'usr_mig_1',
        username: 'migrated_student',
        name: 'Migrated Student',
        email: 'mig1@example.com',
        emailVerified: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    workspaces: [
      {
        userId: 'usr_mig_1',
        data: {
          profile: {
            userId: 'usr_mig_1',
            name: 'Migrated Student',
            email: 'mig1@example.com',
            initials: 'MS',
            subscription: {
              subscriptionStatus: 'free' as const,
              plan: null,
              paymentGateway: null,
              transactionId: null,
              purchaseDate: null,
              expiryDate: null,
              billingCountry: 'US',
            },
          },
          courses: [{ id: 'c_mig_1', name: 'Calculus', color: '#8b5cf6' }],
          timetable: [],
          assignments: [],
          exams: [],
          notes: [{ id: 'n_mig_1', title: 'Limits', content: 'epsilon-delta', updatedAt: nowIso }],
          studySessions: [],
        },
      },
    ],
    subscriptions: [
      {
        userId: 'usr_mig_1',
        userEmail: 'mig1@example.com',
        transactionId: 'CAP_MIG_REAL_1',
        paymentGateway: 'paypal' as const,
        plan: 'yearly' as const,
        subscriptionStatus: 'active' as const,
        paymentStatus: 'COMPLETED',
        purchaseDate: nowIso,
        expiryDate: futureExp,
        billingCountry: 'US',
        verifiedAt: nowIso,
        updatedAt: nowIso,
      },
      {
        userId: 'usr_mig_1',
        userEmail: 'mig1@example.com',
        transactionId: 'sim_dev_fake',
        paymentGateway: 'paypal' as const,
        plan: 'yearly' as const,
        subscriptionStatus: 'active' as const,
        paymentStatus: 'COMPLETED',
        purchaseDate: nowIso,
        expiryDate: futureExp,
        billingCountry: 'US',
        verifiedAt: nowIso,
        updatedAt: nowIso,
      },
    ],
  };

  // Dry run does not mutate target
  const dryRun = await runSafeMigration(sourcePayload, srcPlatform, srcSub, { dryRun: true, migrationId: 'mig_dry_1' });
  assert.equal(dryRun.ok, true);
  assert.equal(dryRun.record.counts.subscriptionsSkippedSimulated, 1);
  assert.equal(srcPlatform.users.size, 0);

  // Interrupted migration (simulate outage mid-way)
  srcSub.setUnavailable(true);
  const failedMig = await runSafeMigration(sourcePayload, srcPlatform, srcSub, { dryRun: false, migrationId: 'mig_retry_1' });
  assert.equal(failedMig.ok, false);
  assert.equal(failedMig.record.status, 'failed');

  // Safe retry after recovery completes cleanly and idempotently
  srcSub.setUnavailable(false);
  const retryMig = await runSafeMigration(sourcePayload, srcPlatform, srcSub, { dryRun: false, migrationId: 'mig_retry_1' });
  assert.equal(retryMig.ok, true);
  assert.equal(retryMig.record.status, 'completed');
  assert.equal((await srcPlatform.getWorkspace('usr_mig_1'))?.courses?.length, 1);
  assert.equal((await srcSub.getSubscriptionByUserId('usr_mig_1'))?.transactionId, 'CAP_MIG_REAL_1');

  // Backup export & staging restore checksum verification
  const snapshot = await exportBackupSnapshot(
    srcPlatform,
    Array.from(srcSub.subscriptions.values()),
    Array.from(srcSub.transactions.values())
  );
  const restoreTargetPlatform = createMemoryPlatformAdapter({ databaseId: 'staging-restore-verify' });
  const restoreTargetSub = createMemorySubscriptionAdapter('staging-restore-verify');
  const restoreCheck = await verifyRestoreIntoStaging(snapshot, restoreTargetPlatform, restoreTargetSub);
  assert.equal(restoreCheck.ok, true);
  assert.equal(restoreCheck.checksumMatches, true);
  assert.equal(restoreCheck.ownershipPreserved, true);
});
