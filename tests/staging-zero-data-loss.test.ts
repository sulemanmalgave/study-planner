import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  createMemoryPlatformAdapter,
  setPersistentPlatformAdapter,
  assertFirestoreProductionConfigured,
  validateServiceAccountConfig,
  type MemoryPlatformAdapter,
} from '../src/server/firestorePersistence.ts';
import {
  createMemorySubscriptionAdapter,
  setPersistentSubscriptionAdapter,
  saveVerifiedEntitlement,
  getAuthoritativeSubscription,
  type MemorySubscriptionAdapter,
} from '../src/server/subscriptionStore.ts';
import { setPersistentStorageAdapter, createMemoryStorageAdapter } from '../src/server/storageService.ts';
import {
  buildPayPalInvoiceId,
  extractPayPalUserIdFromInvoiceId,
  verifyPayPalWebhookSignature,
  processPayPalWebhookEvent,
  verifyPayPalIdentifier,
} from '../src/server/paypalService.ts';

const REQUIRED_DB_ID = 'ai-studio-digitalstudyplan-a183b499-a52b-4e90-89a5-3675da533a46';

let serverModule: typeof import('../server.ts');
let platformAdapter: MemoryPlatformAdapter;
let subscriptionAdapter: MemorySubscriptionAdapter;
let serverInstance: http.Server;
let baseUrl = '';

const TEST_RSA_PRIVATE_KEY = crypto
  .generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

const VALID_TEST_SA = JSON.stringify({
  type: 'service_account',
  project_id: 'staging-study-planner',
  private_key_id: 'key-1',
  private_key: TEST_RSA_PRIVATE_KEY,
  client_email: 'firebase-adminsdk@staging-study-planner.iam.gserviceaccount.com',
});

async function apiJson(
  path: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<{ status: number; data: any; headers: http.IncomingHttpHeaders }> {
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
  process.env.JWT_SECRET = 'staging-test-jwt-secret-32-chars-minimum!';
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

test('1. Production startup enforcement requires valid FIREBASE_SERVICE_ACCOUNT and JWT_SECRET', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevVercel = process.env.VERCEL;
  const prevSa = process.env.FIREBASE_SERVICE_ACCOUNT;
  const prevJwt = process.env.JWT_SECRET;
  const prevSess = process.env.SESSION_SECRET;
  const prevDbId = process.env.FIREBASE_DATABASE_ID;

  try {
    setPersistentPlatformAdapter(null);
    process.env.NODE_ENV = 'production';
    delete process.env.VERCEL;

    // Missing service account
    delete process.env.FIREBASE_SERVICE_ACCOUNT;
    process.env.JWT_SECRET = 'valid-secret';
    assert.equal(validateServiceAccountConfig().valid, false);
    assert.throws(() => assertFirestoreProductionConfigured(), /PERSISTENT_STORE_NOT_CONFIGURED|missing/i);

    // Invalid JSON service account
    process.env.FIREBASE_SERVICE_ACCOUNT = '{bad-json';
    assert.throws(() => assertFirestoreProductionConfigured(), /PERSISTENT_STORE_NOT_CONFIGURED|not valid JSON/i);

    // Valid service account, missing JWT_SECRET
    process.env.FIREBASE_SERVICE_ACCOUNT = VALID_TEST_SA;
    delete process.env.JWT_SECRET;
    delete process.env.SESSION_SECRET;
    assert.throws(() => serverModule.assertProductionStartupConfiguration(), /AUTH_SECRET_NOT_CONFIGURED/);

    // Both valid -> succeeds cleanly with authoritative DB ID
    process.env.JWT_SECRET = 'prod-jwt-secret-ok';
    process.env.FIREBASE_DATABASE_ID = REQUIRED_DB_ID;
    const cfg = serverModule.assertProductionStartupConfiguration();
    assert.equal(cfg.authSecretConfigured, true);
    assert.equal(cfg.databaseId, REQUIRED_DB_ID);
    assert.equal(cfg.projectId, 'staging-study-planner');
  } finally {
    setPersistentPlatformAdapter(platformAdapter);
    process.env.NODE_ENV = prevNodeEnv;
    if (prevVercel !== undefined) process.env.VERCEL = prevVercel;
    else delete process.env.VERCEL;
    if (prevSa !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT = prevSa;
    else delete process.env.FIREBASE_SERVICE_ACCOUNT;
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
    else delete process.env.JWT_SECRET;
    if (prevSess !== undefined) process.env.SESSION_SECRET = prevSess;
    else delete process.env.SESSION_SECRET;
    if (prevDbId !== undefined) process.env.FIREBASE_DATABASE_ID = prevDbId;
    else delete process.env.FIREBASE_DATABASE_ID;
  }
});

test('2. /api/health & /api/subscription/account-status report persistentStoreConfigured & authSecretConfigured', async () => {
  const health = await apiJson('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);
  assert.equal(health.data.persistentStoreConfigured, true);
  assert.equal(health.data.authSecretConfigured, true);
  assert.equal(health.data.firestoreReachable, true);
  assert.equal(health.data.ephemeralFallbackDisabled, true);
  assert.equal(health.data.storageMode, 'firestore');
  assert.equal(health.data.databaseId, REQUIRED_DB_ID);
  assert.ok(['live', 'sandbox'].includes(health.data.paypalMode));
  assert.equal(typeof health.data.paypalApiBase, 'string');
  assert.equal(typeof health.data.paypalOAuthReady, 'boolean');
  assert.ok('paypalClientIdPrefix' in health.data);
  assert.ok('paypalOAuthError' in health.data);
});

test('3. Zero data loss across Vercel cold starts, non-destructive empty syncs, logout/login, and multi-device sync', async () => {
  const username = `student_${crypto.randomBytes(4).toString('hex')}`;
  const email = `${username}@example.com`;
  const password = 'StrongPassword123!';

  // A. Device 1 Signup
  const signup = await apiJson('/api/auth/signup', {
    method: 'POST',
    body: {
      username,
      email,
      password,
      confirmPassword: password,
    },
  });
  assert.equal(signup.status, 201);
  assert.equal(signup.data.success, true);
  assert.equal(signup.data.persistentStoreConfigured, true);
  assert.equal(signup.data.authSecretConfigured, true);

  const userId: string = signup.data.user.userId;
  const tokenDevice1: string = signup.data.token;

  // B. Create rich study workspace across ALL 8 collections via POST /api/courses + POST /api/state/sync
  const addCourse = await apiJson('/api/courses', {
    method: 'POST',
    token: tokenDevice1,
    body: { name: 'Organic Chemistry', color: '#10b981', code: 'CHEM201' },
  });
  assert.equal(addCourse.status, 200);
  const courseId = addCourse.data.id;

  const fullWorkspaceSync = await apiJson('/api/state/sync', {
    method: 'POST',
    token: tokenDevice1,
    body: {
      state: {
        courses: [{ id: courseId, name: 'Organic Chemistry', color: '#10b981', code: 'CHEM201' }],
        timetable: [{ id: 'tt_1', courseId, day: 'Monday', startTime: '09:00', endTime: '10:30' }],
        assignments: [{ id: 'asg_1', courseId, title: 'Stereochemistry Lab', dueDate: '2027-02-01', status: 'pending', priority: 'high' }],
        exams: [{ id: 'exm_1', courseId, title: 'Midterm 1', date: '2027-03-10' }],
        notes: [{ id: 'note_1', courseId, title: 'SN1 vs SN2', content: 'Carbocation stability rules', updatedAt: new Date().toISOString() }],
        studySessions: [{ id: 'sess_1', courseId, durationMinutes: 50, date: '2027-01-10T10:00:00.000Z' }],
        audioLectures: [{ id: 'aud_1', courseId, title: 'Lecture 1', transcript: 'Chirality basics', duration: 600, createdAt: new Date().toISOString() }],
        studyMaterials: [{ id: 'mat_1', courseId, title: 'Syllabus.pdf', fileName: 'Syllabus.pdf', fileType: 'pdf', fileSize: 1024, uploadedAt: new Date().toISOString() }],
      },
    },
  });
  assert.equal(fullWorkspaceSync.status, 200);

  // C. Persist verified Razorpay Premium subscription atomically across transactions + subscriptions + workspace
  const futureIso = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
  const subSave = await saveVerifiedEntitlement({
    userId,
    userEmail: email,
    transactionId: 'pay_RzpReal999111',
    orderId: 'order_Rzp999111',
    paymentGateway: 'razorpay',
    plan: 'yearly',
    subscriptionStatus: 'active',
    paymentStatus: 'CAPTURED',
    purchaseDate: new Date().toISOString(),
    expiryDate: futureIso,
    billingCountry: 'IN',
    verifiedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  assert.equal(subSave.ok, true);
  assert.equal(platformAdapter.workspaces.get(userId)?.profile?.subscription?.subscriptionStatus, 'premium');
  assert.equal(subscriptionAdapter.subscriptions.get(userId)?.paymentGateway, 'razorpay');

  // Verify PayPal and Microsoft Store records on separate users also resolve intact
  const msSave = await saveVerifiedEntitlement({
    userId: 'usr_msstore_1',
    userEmail: 'msuser@example.com',
    transactionId: 'ms_order_777',
    microsoftStoreOrderId: 'ms_order_777',
    paymentGateway: 'microsoft_store',
    plan: 'yearly',
    subscriptionStatus: 'active',
    purchaseDate: new Date().toISOString(),
    expiryDate: futureIso,
    billingCountry: 'US',
    verifiedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  assert.equal(msSave.ok, true);
  const msAuth = await getAuthoritativeSubscription('usr_msstore_1', 'msuser@example.com');
  assert.equal(msAuth.hasActiveSubscription, true);
  assert.equal(msAuth.subscription?.paymentGateway, 'microsoft_store');

  // D. Simulate complete Vercel serverless cold start (clear ALL in-memory caches)
  serverModule.clearInMemoryCachesForTesting();

  // Verify account-status & full workspace survive cold start
  const accountStatus = await apiJson('/api/subscription/account-status', { token: tokenDevice1 });
  assert.equal(accountStatus.status, 200);
  assert.equal(accountStatus.data.persistentStoreConfigured, true);
  assert.equal(accountStatus.data.authSecretConfigured, true);
  assert.equal(accountStatus.data.hasActiveSubscription, true);
  assert.equal(accountStatus.data.subscription?.subscriptionStatus, 'premium');

  const stateAfterColdStart = await apiJson('/api/state', { token: tokenDevice1 });
  assert.equal(stateAfterColdStart.status, 200);
  assert.equal(stateAfterColdStart.data.courses.length, 1);
  assert.equal(stateAfterColdStart.data.timetable.length, 1);
  assert.equal(stateAfterColdStart.data.assignments.length, 1);
  assert.equal(stateAfterColdStart.data.exams.length, 1);
  assert.equal(stateAfterColdStart.data.notes.length, 1);
  assert.equal(stateAfterColdStart.data.studySessions.length, 1);
  assert.equal(stateAfterColdStart.data.audioLectures.length, 1);
  assert.equal(stateAfterColdStart.data.studyMaterials.length, 1);
  assert.equal(stateAfterColdStart.data.profile.subscription.subscriptionStatus, 'premium');

  // E. Partial / empty syncs and forged free subscription payload MUST NOT wipe any existing data
  const emptyPayload = {
    profile: {
      subscription: { subscriptionStatus: 'free', plan: null, paymentGateway: null },
    },
    courses: [],
    timetable: [],
    assignments: [],
    exams: [],
    notes: [],
    studySessions: [],
    audioLectures: [],
    studyMaterials: [],
  };
  for (const endpoint of ['/api/state/sync', '/api/auth/migrate', '/api/auth/associate-data']) {
    const res = await apiJson(endpoint, { method: 'POST', token: tokenDevice1, body: { state: emptyPayload } });
    assert.equal(res.status, 200, `${endpoint} should succeed`);
  }
  const putRes = await apiJson('/api/state', { method: 'PUT', token: tokenDevice1, body: { state: emptyPayload } });
  assert.equal(putRes.status, 200);
  const mobileRes = await apiJson('/api/mobile-companion/sync', {
    method: 'POST',
    token: tokenDevice1,
    body: { clientState: emptyPayload },
  });
  assert.equal(mobileRes.status, 200);

  serverModule.clearInMemoryCachesForTesting();
  const verifyNonDestructive = await apiJson('/api/state', { token: tokenDevice1 });
  assert.equal(verifyNonDestructive.data.courses.length, 1);
  assert.equal(verifyNonDestructive.data.timetable.length, 1);
  assert.equal(verifyNonDestructive.data.assignments.length, 1);
  assert.equal(verifyNonDestructive.data.exams.length, 1);
  assert.equal(verifyNonDestructive.data.notes.length, 1);
  assert.equal(verifyNonDestructive.data.studySessions.length, 1);
  assert.equal(verifyNonDestructive.data.audioLectures.length, 1);
  assert.equal(verifyNonDestructive.data.studyMaterials.length, 1);
  assert.equal(verifyNonDestructive.data.profile.subscription.subscriptionStatus, 'premium');

  // F. Logout revokes old token across cold start; subsequent login restores all study data + Pro plan
  const logout = await apiJson('/api/auth/logout', { method: 'POST', token: tokenDevice1 });
  assert.equal(logout.status, 200);

  serverModule.clearInMemoryCachesForTesting();
  const rejectedAfterLogout = await apiJson('/api/state', { token: tokenDevice1 });
  assert.equal(rejectedAfterLogout.status, 401);

  const loginDeviceA = await apiJson('/api/auth/login', {
    method: 'POST',
    body: { identifier: username, password },
  });
  assert.equal(loginDeviceA.status, 200);
  assert.equal(loginDeviceA.data.hasActiveSubscription, true);
  const tokenDeviceA: string = loginDeviceA.data.token;

  // G. Multi-device sign-in & concurrent additions merge cleanly without overwriting either device
  const loginDeviceB = await apiJson('/api/auth/login', {
    method: 'POST',
    body: { identifier: email, password },
  });
  assert.equal(loginDeviceB.status, 200);
  const tokenDeviceB: string = loginDeviceB.data.token;

  // Mobile pairing created on Device A survives cold start and confirms from Device B
  const pairCreate = await apiJson('/api/mobile-companion/create-pairing-session', {
    method: 'POST',
    token: tokenDeviceA,
  });
  assert.equal(pairCreate.status, 200);
  serverModule.clearInMemoryCachesForTesting();
  const pairConfirm = await apiJson('/api/mobile-companion/confirm-pairing', {
    method: 'POST',
    body: { token: pairCreate.data.token, deviceName: 'Pixel Staging Device' },
  });
  assert.equal(pairConfirm.status, 200);

  // Concurrent updates from Device A (note_2) and Device B (c_2 + asg_2)
  const [syncA, syncB] = await Promise.all([
    apiJson('/api/state/sync', {
      method: 'POST',
      token: tokenDeviceA,
      body: { state: { notes: [{ id: 'note_2', courseId, title: 'Device A Note', content: 'A' }] } },
    }),
    apiJson('/api/state/sync', {
      method: 'POST',
      token: tokenDeviceB,
      body: {
        state: {
          courses: [{ id: 'c_2', name: 'Linear Algebra', color: '#6366f1' }],
          assignments: [{ id: 'asg_2', courseId: 'c_2', title: 'Eigenvalues Sheet', dueDate: '2027-02-14', status: 'pending' }],
        },
      },
    }),
  ]);
  assert.equal(syncA.status, 200);
  assert.equal(syncB.status, 200);

  serverModule.clearInMemoryCachesForTesting();
  const finalMultiDeviceState = await apiJson('/api/state', { token: tokenDeviceB });
  assert.equal(finalMultiDeviceState.status, 200);
  assert.equal(finalMultiDeviceState.data.courses.length, 2);
  assert.equal(finalMultiDeviceState.data.notes.length, 2);
  assert.equal(finalMultiDeviceState.data.assignments.length, 2);
  assert.equal(finalMultiDeviceState.data.profile.subscription.subscriptionStatus, 'premium');

  // H. Temporary Firestore outage returns unavailable: true (503) and preserves data & Premium plan
  platformAdapter.setUnavailable(true);
  subscriptionAdapter.setUnavailable(true);
  serverModule.clearInMemoryCachesForTesting();

  const outageHealth = await apiJson('/api/health');
  assert.equal(outageHealth.status, 503);
  assert.equal(outageHealth.data.unavailable, true);

  const outageSession = await apiJson('/api/auth/session', { token: tokenDeviceA });
  assert.equal(outageSession.status, 503);
  assert.equal(outageSession.data.unavailable, true);
  assert.equal(outageSession.data.verificationUnavailable, true);

  const outageAccount = await apiJson('/api/subscription/account-status', { token: tokenDeviceA });
  assert.equal(outageAccount.status, 503);
  assert.equal(outageAccount.data.unavailable, true);
  assert.equal(outageAccount.data.verificationUnavailable, true);
  assert.equal(outageAccount.data.verified, false);

  const outageState = await apiJson('/api/state', { token: tokenDeviceA });
  assert.equal(outageState.status, 503);
  assert.equal(outageState.data.unavailable, true);

  // Restore Firestore availability -> zero data loss, zero plan downgrade
  platformAdapter.setUnavailable(false);
  subscriptionAdapter.setUnavailable(false);

  const recoveredState = await apiJson('/api/state', { token: tokenDeviceA });
  assert.equal(recoveredState.status, 200);
  assert.equal(recoveredState.data.courses.length, 2);
  assert.equal(recoveredState.data.notes.length, 2);
  assert.equal(recoveredState.data.profile.subscription.subscriptionStatus, 'premium');
});

test('4. Hardened PayPal checkout (custom_id/invoice_id), resilient webhook REST fallback, REST restore & atomic Firestore persistence', async () => {
  const prevClientId = process.env.PAYPAL_CLIENT_ID;
  const prevClientSecret = process.env.PAYPAL_CLIENT_SECRET;
  const prevWebhookId = process.env.PAYPAL_WEBHOOK_ID;
  const prevMode = process.env.PAYPAL_MODE;
  const prevViteClientId = process.env.VITE_PAYPAL_CLIENT_ID;
  const origFetch = globalThis.fetch;

  process.env.PAYPAL_CLIENT_ID = '  paypal_test_client_id \n ';
  process.env.PAYPAL_CLIENT_SECRET = ' paypal_test_client_secret\r\n ';
  process.env.PAYPAL_MODE = ' sandbox ';
  process.env.VITE_PAYPAL_CLIENT_ID = 'mismatched_vite_client_id';
  delete process.env.PAYPAL_WEBHOOK_ID;

  try {
    // 0. /api/subscription/config & /api/subscription/paypal-config expose trimmed PAYPAL_CLIENT_ID (never VITE_PAYPAL_CLIENT_ID)
    const cfgRes = await apiJson('/api/subscription/config');
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.data.intlGateway, 'paypal');
    assert.equal(cfgRes.data.isPayPalConfigured, true);
    assert.equal(cfgRes.data.paypalClientId, 'paypal_test_client_id');

    const ppCfgRes = await apiJson('/api/subscription/paypal-config');
    assert.equal(ppCfgRes.status, 200);
    assert.equal(ppCfgRes.data.clientId, 'paypal_test_client_id');
    assert.equal(ppCfgRes.data.PAYPAL_CLIENT_ID, 'paypal_test_client_id');
    assert.notEqual(ppCfgRes.data.clientId, 'mismatched_vite_client_id');
    assert.equal(ppCfgRes.data.mode, 'sandbox');
    assert.equal(ppCfgRes.data.PAYPAL_MODE, 'sandbox');

    // 1. Authentication enforced across all PayPal order/subscription & verification routes
    for (const ep of [
      '/api/subscription/create-order',
      '/api/subscription/paypal/create-subscription',
      '/api/subscription/verify-payment',
      '/api/subscription/paypal/activate-subscription',
    ]) {
      const r = await apiJson(ep, {
        method: 'POST',
        body: { planType: 'monthly', orderId: 'ORD_UNAUTH', provider: 'paypal', subscriptionId: 'I-UNAUTH' },
      });
      assert.equal(r.status, 401, `Expected 401 on unauthenticated ${ep}`);
    }

    // 2. Create two authenticated users & seed study workspace data
    const ppSignup = await apiJson('/api/auth/signup', {
      method: 'POST',
      body: {
        username: `paypal_buyer_${crypto.randomBytes(4).toString('hex')}`,
        email: `ppbuyer_${crypto.randomBytes(4).toString('hex')}@example.com`,
        password: 'Password123!',
      },
    });
    assert.equal(ppSignup.status, 201);
    const ppUid: string = ppSignup.data.user.userId;
    const ppEmail: string = ppSignup.data.user.email;
    const ppToken: string = ppSignup.data.token;

    const otherSignup = await apiJson('/api/auth/signup', {
      method: 'POST',
      body: {
        username: `paypal_other_${crypto.randomBytes(4).toString('hex')}`,
        email: `ppother_${crypto.randomBytes(4).toString('hex')}@example.com`,
        password: 'Password123!',
      },
    });
    assert.equal(otherSignup.status, 201);
    const otherToken: string = otherSignup.data.token;

    await apiJson('/api/state/sync', {
      method: 'POST',
      token: ppToken,
      body: {
        state: {
          courses: [{ id: 'c_pp_1', name: 'Linear Algebra', color: '#0ea5e9' }],
          notes: [{ id: 'n_pp_1', courseId: 'c_pp_1', title: 'Eigenvalues', content: 'Av = lambda v' }],
        },
      },
    });

    // Verify helper round-trip for buildPayPalInvoiceId / extractPayPalUserIdFromInvoiceId
    const builtInv = buildPayPalInvoiceId(ppUid);
    assert.equal(extractPayPalUserIdFromInvoiceId(builtInv), ppUid);

    // 3. Intercept PayPal REST calls cleanly while letting loopback requests pass through
    let createdPayPalPayload: any = null;
    let createdPayPalUnit: any = null;
    const orderIdMock = 'ORD_PP_STAGE_100';
    const captureIdMock = 'CAP_PP_STAGE_100';
    const subIdMock = 'I-PPSTAGE001';
    const nowIso = new Date().toISOString();
    const initialSubExpiry = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();

    const makeJsonResponse = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    let allowWebhookLookup = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes('paypal.com')) {
        return origFetch(input, init);
      }
      if (url.endsWith('/v1/oauth2/token')) {
        return makeJsonResponse(200, { access_token: 'pp_mock_token', expires_in: 3600 });
      }
      if (url.endsWith('/v2/checkout/orders') && init?.method === 'POST') {
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
        createdPayPalPayload = parsedBody;
        createdPayPalUnit = parsedBody?.purchase_units?.[0];
        return makeJsonResponse(201, {
          id: orderIdMock,
          status: 'CREATED',
          links: [
            {
              rel: 'approve',
              href: `https://www.sandbox.paypal.com/checkoutnow?token=${orderIdMock}`,
              method: 'GET',
            },
          ],
        });
      }
      if (url.endsWith(`/v2/checkout/orders/${orderIdMock}/capture`)) {
        return makeJsonResponse(201, {
          id: orderIdMock,
          status: 'COMPLETED',
          payer: { payer_id: 'PAYER_PP_100', email_address: 'buyer.paypal@example.com' },
          purchase_units: [
            {
              custom_id: createdPayPalUnit?.custom_id || ppUid,
              invoice_id: createdPayPalUnit?.invoice_id || builtInv,
              payments: {
                captures: [
                  {
                    id: captureIdMock,
                    status: 'COMPLETED',
                    amount: { value: '19.99', currency_code: 'USD' },
                    custom_id: createdPayPalUnit?.custom_id || ppUid,
                    invoice_id: createdPayPalUnit?.invoice_id || builtInv,
                    create_time: nowIso,
                  },
                ],
              },
            },
          ],
        });
      }
      if (url.includes('/v1/notifications/webhook-events/WH_VALID_NO_ID')) {
        if (!allowWebhookLookup) return makeJsonResponse(404, { name: 'RESOURCE_NOT_FOUND' });
        return makeJsonResponse(200, {
          id: 'WH_VALID_NO_ID',
          event_type: 'PAYMENT.CAPTURE.COMPLETED',
          create_time: nowIso,
          resource: {
            id: captureIdMock,
            status: 'COMPLETED',
            custom_id: ppUid,
            invoice_id: builtInv,
            amount: { value: '19.99', currency_code: 'USD' },
            create_time: nowIso,
          },
        });
      }
      if (url.includes('/v1/notifications/webhook-events/WH_FORGED_FAKE')) {
        return makeJsonResponse(404, { name: 'RESOURCE_NOT_FOUND' });
      }
      if (url.endsWith('/v1/notifications/verify-webhook-signature')) {
        const parsed = init?.body ? JSON.parse(String(init.body)) : {};
        const ok = parsed?.webhook_id === 'WH_CONFIGURED_ID_999' && parsed?.transmission_id === 'tx-sig-valid';
        return makeJsonResponse(200, { verification_status: ok ? 'SUCCESS' : 'FAILURE' });
      }
      if (url.endsWith(`/v1/billing/subscriptions/${subIdMock}`)) {
        return makeJsonResponse(200, {
          id: subIdMock,
          plan_id: 'P-YEARLY_STAGE',
          status: 'ACTIVE',
          custom_id: ppUid,
          start_time: nowIso,
          subscriber: { payer_id: 'PAYER_SUB_1', email_address: 'buyer.paypal@example.com' },
          billing_info: {
            next_billing_time: initialSubExpiry,
            last_payment: { amount: { value: '19.99', currency_code: 'USD' }, time: nowIso },
          },
        });
      }
      return makeJsonResponse(404, { error: 'UNMOCKED_PAYPAL_ROUTE', url });
    }) as typeof fetch;

    // 4. Create PayPal order embeds authenticated userId in BOTH custom_id and invoice_id
    const createOrderRes = await apiJson('/api/subscription/create-order', {
      method: 'POST',
      token: ppToken,
      body: { planType: 'yearly', billingCountry: 'US' },
    });
    assert.equal(createOrderRes.status, 200);
    assert.equal(createOrderRes.data.provider, 'paypal');
    assert.equal(createOrderRes.data.orderId, orderIdMock);
    assert.ok(String(createOrderRes.data.approveUrl || '').includes(orderIdMock));
    assert.equal(createdPayPalUnit?.custom_id, ppUid);
    assert.equal(extractPayPalUserIdFromInvoiceId(createdPayPalUnit?.invoice_id), ppUid);
    assert.ok(String(createdPayPalPayload?.application_context?.return_url || '').includes('paypal_checkout=success'));
    assert.ok(String(createdPayPalPayload?.application_context?.cancel_url || '').includes('paypal_checkout=cancelled'));

    // Cross-account verify-payment rejected with 403 OWNERSHIP_MISMATCH before activation
    const hijackVerify = await apiJson('/api/subscription/verify-payment', {
      method: 'POST',
      token: otherToken,
      body: { orderId: orderIdMock, provider: 'paypal' },
    });
    assert.equal(hijackVerify.status, 403);
    assert.equal(hijackVerify.data.error, 'OWNERSHIP_MISMATCH');

    // Authorized buyer verify-payment activates atomically and account-status reflects Premium immediately
    const verifyRes = await apiJson('/api/subscription/verify-payment', {
      method: 'POST',
      token: ppToken,
      body: { orderId: orderIdMock, provider: 'paypal', billingCountry: 'US', planType: 'yearly' },
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.data.subscription?.subscriptionStatus, 'premium');
    assert.equal(verifyRes.data.subscription?.paymentGateway, 'paypal');

    const immediateStatusRes = await apiJson('/api/subscription/account-status', { token: ppToken });
    assert.equal(immediateStatusRes.status, 200);
    assert.equal(immediateStatusRes.data.hasActiveSubscription, true);
    assert.equal(immediateStatusRes.data.subscription?.transactionId, captureIdMock);
    assert.equal(platformAdapter.workspaces.get(ppUid)?.courses?.length, 1);
    assert.equal(platformAdapter.workspaces.get(ppUid)?.notes?.length, 1);

    // 5. Resilient Webhook Verification WITHOUT PAYPAL_WEBHOOK_ID:
    // Forged event rejected 401; real PayPal REST API confirmed event accepted with verificationMethod
    const forgedWebhook = await apiJson('/api/webhooks/paypal', {
      method: 'POST',
      body: {
        id: 'WH_FORGED_FAKE',
        event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
        resource: { id: 'I-UNKNOWN_FAKE', status: 'ACTIVE', custom_id: ppUid },
      },
    });
    assert.equal(forgedWebhook.status, 401);

    const noWebhookIdRes = await apiJson('/api/webhooks/paypal', {
      method: 'POST',
      body: {
        id: 'WH_VALID_NO_ID',
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        resource: { id: captureIdMock, status: 'COMPLETED' },
      },
    });
    assert.equal(noWebhookIdRes.status, 200);
    assert.equal(noWebhookIdRes.data.verificationMethod, 'direct_event_api');

    // 6. When PAYPAL_WEBHOOK_ID IS set: cryptographic verification header enforced
    process.env.PAYPAL_WEBHOOK_ID = 'WH_CONFIGURED_ID_999';
    const sigInvalidRes = await verifyPayPalWebhookSignature(
      { 'paypal-transmission-id': 'bad-id' },
      { id: 'WH_SIG_1', event_type: 'BILLING.SUBSCRIPTION.RENEWED' },
      { clientId: 'paypal_test_client_id', clientSecret: 'paypal_test_client_secret', mode: 'sandbox', apiBase: 'https://api-m.sandbox.paypal.com' }
    );
    assert.equal(sigInvalidRes.verified, false);

    const sigValidRes = await verifyPayPalWebhookSignature(
      {
        'paypal-transmission-id': 'tx-sig-valid',
        'paypal-transmission-time': nowIso,
        'paypal-cert-url': 'https://api.sandbox.paypal.com/cert.pem',
        'paypal-auth-algo': 'SHA256withRSA',
        'paypal-transmission-sig': 'valid_sig_blob',
      },
      { id: 'WH_SIG_2', event_type: 'BILLING.SUBSCRIPTION.RENEWED' },
      {
        clientId: 'paypal_test_client_id',
        clientSecret: 'paypal_test_client_secret',
        mode: 'sandbox',
        apiBase: 'https://api-m.sandbox.paypal.com',
        webhookId: 'WH_CONFIGURED_ID_999',
      }
    );
    assert.equal(sigValidRes.verified, true);
    assert.equal(sigValidRes.verificationMethod, 'cryptographic_signature');

    // 7. Full PayPal webhook lifecycle idempotency (ACTIVATED -> RENEWED -> CANCELLED -> SUSPENDED -> EXPIRED)
    const creds = {
      clientId: 'paypal_test_client_id',
      clientSecret: 'paypal_test_client_secret',
      mode: 'sandbox' as const,
      apiBase: 'https://api-m.sandbox.paypal.com',
      yearlyPlanId: 'P-YEARLY_STAGE',
    };
    const t0 = Date.now();
    const actEvt = await processPayPalWebhookEvent(
      {
        id: 'EVT_PP_ACT_1',
        event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
        create_time: new Date(t0).toISOString(),
        resource: { id: subIdMock, plan_id: 'P-YEARLY_STAGE', status: 'ACTIVE', custom_id: ppUid },
      },
      creds,
      { platformAdapter, nowMs: t0 }
    );
    assert.equal(actEvt.ok, true);
    assert.equal(subscriptionAdapter.subscriptions.get(ppUid)?.subscriptionStatus, 'active');

    const tRenew = t0 + 10_000;
    const renewEvt = await processPayPalWebhookEvent(
      {
        id: 'EVT_PP_REN_1',
        event_type: 'BILLING.SUBSCRIPTION.RENEWED',
        create_time: new Date(tRenew).toISOString(),
        resource: { id: subIdMock, plan_id: 'P-YEARLY_STAGE', status: 'ACTIVE', custom_id: ppUid },
      },
      creds,
      { platformAdapter, nowMs: tRenew }
    );
    assert.equal(renewEvt.ok, true);
    const replayRenew = await processPayPalWebhookEvent(
      {
        id: 'EVT_PP_REN_1',
        event_type: 'BILLING.SUBSCRIPTION.RENEWED',
        create_time: new Date(tRenew).toISOString(),
        resource: { id: subIdMock, plan_id: 'P-YEARLY_STAGE', status: 'ACTIVE', custom_id: ppUid },
      },
      creds,
      { platformAdapter, nowMs: tRenew + 1000 }
    );
    assert.equal(replayRenew.duplicate, true);

    const cancelEvt = await processPayPalWebhookEvent(
      {
        id: 'EVT_PP_CAN_1',
        event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
        create_time: new Date(tRenew + 5000).toISOString(),
        resource: { id: subIdMock, status: 'CANCELLED', custom_id: ppUid },
      },
      creds,
      { platformAdapter, nowMs: tRenew + 5000 }
    );
    assert.equal(cancelEvt.ok, true);
    assert.equal(subscriptionAdapter.subscriptions.get(ppUid)?.subscriptionStatus, 'cancelled');
    assert.equal(platformAdapter.workspaces.get(ppUid)?.profile?.subscription?.subscriptionStatus, 'premium');

    const suspEvt = await processPayPalWebhookEvent(
      {
        id: 'EVT_PP_SUSP_1',
        event_type: 'BILLING.SUBSCRIPTION.SUSPENDED',
        create_time: new Date(tRenew + 10_000).toISOString(),
        resource: { id: subIdMock, status: 'SUSPENDED', custom_id: ppUid },
      },
      creds,
      { platformAdapter, nowMs: tRenew + 10_000 }
    );
    assert.equal(suspEvt.ok, true);
    assert.equal(subscriptionAdapter.subscriptions.get(ppUid)?.subscriptionStatus, 'suspended');
    const ppAuthAfterSuspend = await getAuthoritativeSubscription(ppUid);
    assert.equal(ppAuthAfterSuspend.hasActiveSubscription, false);

    const saleEvt = await processPayPalWebhookEvent(
      {
        id: 'EVT_PP_SALE_1',
        event_type: 'PAYMENT.SALE.COMPLETED',
        create_time: new Date(tRenew + 20_000).toISOString(),
        resource: {
          id: 'SALE_PP_999',
          billing_agreement_id: subIdMock,
          state: 'completed',
          amount: { total: '19.99', currency: 'USD' },
          custom: ppUid,
        },
      },
      creds,
      { platformAdapter, nowMs: tRenew + 20_000 }
    );
    assert.equal(saleEvt.ok, true);
    assert.equal(subscriptionAdapter.subscriptions.get(ppUid)?.subscriptionStatus, 'active');

    const expEvt = await processPayPalWebhookEvent(
      {
        id: 'EVT_PP_EXP_1',
        event_type: 'BILLING.SUBSCRIPTION.EXPIRED',
        create_time: new Date(tRenew + 30_000).toISOString(),
        resource: { id: subIdMock, status: 'EXPIRED', custom_id: ppUid },
      },
      creds,
      { platformAdapter, nowMs: tRenew + 30_000 }
    );
    assert.equal(expEvt.ok, true);
    assert.equal(subscriptionAdapter.subscriptions.get(ppUid)?.subscriptionStatus, 'expired');

    // Study workspace data remains 100% preserved through every payment/renewal/cancellation/expiration transition
    const finalPpState = await apiJson('/api/state', { token: ppToken });
    assert.equal(finalPpState.status, 200);
    assert.equal(finalPpState.data.courses.length, 1);
    assert.equal(finalPpState.data.notes.length, 1);

    const verifiedLookup = await verifyPayPalIdentifier(subIdMock, creds);
    assert.equal(verifiedLookup.ok, true);
    assert.equal(verifiedLookup.record?.customUserId, ppUid);

    // 8. POST /api/subscription/restore verifies directly via PayPal REST API and persists atomically
    subscriptionAdapter.transactions.clear();
    const restorePpRes = await apiJson('/api/subscription/restore', {
      method: 'POST',
      token: ppToken,
      body: { identifier: subIdMock, provider: 'paypal' },
    });
    assert.equal(restorePpRes.status, 200);
    assert.equal(restorePpRes.data.provider, 'paypal');
    assert.equal(restorePpRes.data.subscription?.subscriptionStatus, 'premium');
    assert.equal(subscriptionAdapter.subscriptions.get(ppUid)?.paypalSubscriptionId, subIdMock);
    assert.equal(platformAdapter.workspaces.get(ppUid)?.profile?.subscription?.subscriptionStatus, 'premium');
  } finally {
    globalThis.fetch = origFetch;
    if (prevClientId !== undefined) process.env.PAYPAL_CLIENT_ID = prevClientId;
    else delete process.env.PAYPAL_CLIENT_ID;
    if (prevClientSecret !== undefined) process.env.PAYPAL_CLIENT_SECRET = prevClientSecret;
    else delete process.env.PAYPAL_CLIENT_SECRET;
    if (prevWebhookId !== undefined) process.env.PAYPAL_WEBHOOK_ID = prevWebhookId;
    else delete process.env.PAYPAL_WEBHOOK_ID;
    if (prevMode !== undefined) process.env.PAYPAL_MODE = prevMode;
    else delete process.env.PAYPAL_MODE;
    if (prevViteClientId !== undefined) process.env.VITE_PAYPAL_CLIENT_ID = prevViteClientId;
    else delete process.env.VITE_PAYPAL_CLIENT_ID;
  }
});

test('5. Google sign-in persistence across cold starts, stale-cookie Bearer fallback & OAuth account protection', async () => {
  const origFetch = globalThis.fetch;
  const googleSub = `google_sub_${crypto.randomBytes(4).toString('hex')}`;
  const googleEmail = `guser_${crypto.randomBytes(4).toString('hex')}@example.com`;

  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://oauth2.googleapis.com/tokeninfo')) {
        return new Response(
          JSON.stringify({
            sub: googleSub,
            email: googleEmail,
            name: 'Google Scholar',
            email_verified: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const gLogin = await apiJson('/api/auth/google', {
      method: 'POST',
      body: {
        credential: 'mock_google_id_token',
        state: { courses: [{ id: 'c_g_1', name: 'Biochemistry', color: '#14b8a6' }] },
      },
    });
    assert.equal(gLogin.status, 200);
    assert.equal(gLogin.data.success, true);
    assert.ok(typeof gLogin.data.token === 'string' && gLogin.data.token.includes('.'));
    assert.equal(platformAdapter.users.get(googleSub)?.email, googleEmail);

    // Cold-start reload preserves Google session & workspace
    serverModule.clearInMemoryCachesForTesting();
    const gSession = await apiJson('/api/auth/session', { token: gLogin.data.token });
    assert.equal(gSession.status, 200);
    assert.equal(gSession.data.authenticated, true);
    assert.equal(gSession.data.user.userId, googleSub);

    const gState = await apiJson('/api/state', { token: gLogin.data.token });
    assert.equal(gState.status, 200);
    assert.equal(gState.data.courses.length, 1);

    // Unauthenticated /api/auth/register or /api/auth/login cannot hijack passwordless OAuth account
    const hijackReg = await apiJson('/api/auth/register', {
      method: 'POST',
      body: {
        username: 'attacker_alias',
        email: googleEmail,
        password: 'NewPassword123!',
        confirmPassword: 'NewPassword123!',
      },
    });
    assert.equal(hijackReg.status, 409);
    assert.equal(hijackReg.data.error, 'ACCOUNT_USES_OAUTH');

    // Stale revoked cookie alongside valid fresh Bearer token falls back to valid Bearer token cleanly
    const freshLogin = await apiJson('/api/auth/register', {
      method: 'POST',
      body: {
        username: `reg_${crypto.randomBytes(4).toString('hex')}`,
        password: 'Password123!',
        confirmPassword: 'Password123!',
      },
    });
    assert.equal(freshLogin.status, 201);
    await apiJson('/api/auth/logout', { method: 'POST', token: gLogin.data.token });

    const fallbackRes = await apiJson('/api/auth/session', {
      token: freshLogin.data.token,
      headers: {
        Cookie: `study_session=${encodeURIComponent(gLogin.data.token)}`,
      },
    });
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.data.authenticated, true);
    assert.equal(fallbackRes.data.user.userId, freshLogin.data.user.userId);
  } finally {
    globalThis.fetch = origFetch;
  }
});
