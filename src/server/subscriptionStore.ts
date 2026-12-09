import fs from 'fs';
import path from 'path';
import { getApps, initializeApp, cert, applicationDefault, App as FirebaseAdminApp } from 'firebase-admin/app';
import { getFirestore, Firestore } from 'firebase-admin/firestore';
import type { Subscription } from '../types.js';

export type CanonicalSubscriptionStatus =
  | 'active'
  | 'cancelled'
  | 'expired'
  | 'refunded'
  | 'revoked'
  | 'suspended';

export type EntitlementLifecycleStatus =
  | 'active'
  | 'cancelled_paid_through'
  | 'expired'
  | 'refunded'
  | 'reversed'
  | 'pending'
  | 'suspended';

export interface CanonicalSubscriptionRecord {
  userId: string;
  userEmail?: string | null;
  providerCustomerId?: string | null;
  payerId?: string | null;
  payerEmail?: string | null;
  transactionId: string;
  orderId?: string | null;
  captureId?: string | null;
  paypalSubscriptionId?: string | null;
  razorpaySubscriptionId?: string | null;
  subscriptionId?: string | null;
  billingPlanId?: string | null;
  paymentGateway: 'paypal' | 'razorpay' | 'microsoft_store';
  plan: 'monthly' | 'quarterly' | 'yearly' | 'premium';
  grossAmount?: number | null;
  currency?: string | null;
  paymentStatus?: string | null;
  subscriptionStatus: CanonicalSubscriptionStatus;
  entitlementStatus?: EntitlementLifecycleStatus;
  purchaseDate: string;
  startDate?: string | null;
  expiryDate: string;
  nextBillingDate?: string | null;
  cancelledAt?: string | null;
  billingCountry: string;
  verifiedAt: string;
  updatedAt: string;
  source?: string | null;
}

export interface PaymentTransactionLockRecord {
  transactionId: string;
  orderId?: string | null;
  captureId?: string | null;
  paypalSubscriptionId?: string | null;
  razorpaySubscriptionId?: string | null;
  subscriptionId?: string | null;
  userId: string;
  userEmail?: string | null;
  providerCustomerId?: string | null;
  payerId?: string | null;
  payerEmail?: string | null;
  paymentGateway: 'paypal' | 'razorpay' | 'microsoft_store';
  plan: 'monthly' | 'quarterly' | 'yearly' | 'premium';
  grossAmount?: number | null;
  currency?: string | null;
  paymentStatus?: string | null;
  subscriptionStatus: CanonicalSubscriptionStatus;
  entitlementStatus?: EntitlementLifecycleStatus;
  purchaseDate: string;
  expiryDate: string;
  linkedAt: string;
  updatedAt: string;
}

export interface PersistentSubscriptionAdapter {
  readonly isConfigured: boolean;
  readonly databaseId: string;
  getSubscriptionByUserId(userId: string): Promise<CanonicalSubscriptionRecord | null>;
  findSubscriptionByEmail(email: string): Promise<CanonicalSubscriptionRecord | null>;
  findTransactionLock(identifier: string): Promise<PaymentTransactionLockRecord | null>;
  findTransactionLockByEmail(email: string): Promise<PaymentTransactionLockRecord | null>;
  saveSubscription(record: CanonicalSubscriptionRecord): Promise<void>;
  saveTransactionLock(lock: PaymentTransactionLockRecord): Promise<void>;
  mergeWorkspaceSubscription(userId: string, clientSub: Subscription): Promise<void>;
}

export interface AuthoritativeSubscriptionResult {
  record: CanonicalSubscriptionRecord | null;
  subscription: Subscription | null;
  hasActiveSubscription: boolean;
  verified: boolean;
  unavailable: boolean;
  persistentStoreConfigured: boolean;
}

export interface SaveEntitlementResult {
  ok: boolean;
  code?: 'OWNERSHIP_MISMATCH' | 'SIMULATED_REJECTED' | 'STORE_UNAVAILABLE';
  message?: string;
  ownerUserId?: string;
  record?: CanonicalSubscriptionRecord;
  subscription?: Subscription;
  duplicate?: boolean;
}

const DEFAULT_DATABASE_ID = 'ai-studio-digitalstudyplan-a183b499-a52b-4e90-89a5-3675da533a46';
const SUBSCRIPTIONS_COLLECTION = 'subscriptions';
const TRANSACTIONS_COLLECTION = 'payment_transactions';
const WORKSPACES_COLLECTION = 'workspaces';

let cachedFirestore: Firestore | null | undefined;
let cachedFirebaseConfig: { projectId?: string; firestoreDatabaseId?: string } | null = null;
let overrideAdapter: PersistentSubscriptionAdapter | null = null;

function sanitizeIdForDoc(id: string): string {
  return id.trim().replace(/[/\\#?[\]*]/g, '_');
}

function readFirebaseAppletConfig(): { projectId?: string; firestoreDatabaseId?: string } {
  if (cachedFirebaseConfig) return cachedFirebaseConfig;
  try {
    const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      cachedFirebaseConfig = {
        projectId: typeof parsed.projectId === 'string' ? parsed.projectId.trim() : undefined,
        firestoreDatabaseId:
          typeof parsed.firestoreDatabaseId === 'string' ? parsed.firestoreDatabaseId.trim() : undefined,
      };
      return cachedFirebaseConfig;
    }
  } catch {
    // Non-fatal fallback
  }
  cachedFirebaseConfig = {};
  return cachedFirebaseConfig;
}

export function getConfiguredDatabaseId(): string {
  const fromEnv = (process.env.FIREBASE_DATABASE_ID || '').trim();
  if (fromEnv) return fromEnv;
  const fromConfig = readFirebaseAppletConfig().firestoreDatabaseId;
  return fromConfig || DEFAULT_DATABASE_ID;
}

function parseServiceAccountFromEnv(): Record<string, any> | null {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) return null;
  try {
    if (raw.startsWith('{')) {
      return JSON.parse(raw);
    }
    const decoded = Buffer.from(raw, 'base64').toString('utf-8').trim();
    if (decoded.startsWith('{')) {
      return JSON.parse(decoded);
    }
  } catch (err) {
    console.error('[SubscriptionStore] Invalid FIREBASE_SERVICE_ACCOUNT format:', (err as Error)?.message);
  }
  return null;
}

function getAdminFirestore(): Firestore | null {
  if (cachedFirestore !== undefined) {
    return cachedFirestore;
  }

  const serviceAccount = parseServiceAccountFromEnv();
  const hasAdc = Boolean((process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim());

  if (!serviceAccount && !hasAdc) {
    cachedFirestore = null;
    return null;
  }

  try {
    const appletConfig = readFirebaseAppletConfig();
    const projectId =
      serviceAccount?.project_id ||
      (process.env.FIREBASE_PROJECT_ID || '').trim() ||
      appletConfig.projectId;
    const databaseId = getConfiguredDatabaseId();

    let adminApp: FirebaseAdminApp;
    const existingApps = getApps();
    if (existingApps.length > 0) {
      adminApp = existingApps[0];
    } else if (serviceAccount) {
      adminApp = initializeApp({
        credential: cert(serviceAccount as any),
        ...(projectId ? { projectId } : {}),
      });
    } else {
      adminApp = initializeApp({
        credential: applicationDefault(),
        ...(projectId ? { projectId } : {}),
      });
    }

    cachedFirestore = getFirestore(adminApp, databaseId);
    console.log(
      `[SubscriptionStore] Firebase Admin Firestore initialized (project=${projectId || 'default'}, database=${databaseId})`
    );
    return cachedFirestore;
  } catch (err) {
    console.error('[SubscriptionStore] Failed to initialize Firebase Admin Firestore:', (err as Error)?.message);
    cachedFirestore = null;
    return null;
  }
}

function createFirestoreAdapter(): PersistentSubscriptionAdapter {
  const db = getAdminFirestore();
  const databaseId = getConfiguredDatabaseId();

  if (!db) {
    return {
      isConfigured: false,
      databaseId,
      async getSubscriptionByUserId() {
        return null;
      },
      async findSubscriptionByEmail() {
        return null;
      },
      async findTransactionLock() {
        return null;
      },
      async findTransactionLockByEmail() {
        return null;
      },
      async saveSubscription() {
        // Not configured
      },
      async saveTransactionLock() {
        // Not configured
      },
      async mergeWorkspaceSubscription() {
        // Not configured
      },
    };
  }

  return {
    isConfigured: true,
    databaseId,
    async getSubscriptionByUserId(userId: string): Promise<CanonicalSubscriptionRecord | null> {
      const docSnap = await db.collection(SUBSCRIPTIONS_COLLECTION).doc(sanitizeIdForDoc(userId)).get();
      if (!docSnap.exists) return null;
      return docSnap.data() as CanonicalSubscriptionRecord;
    },
    async findSubscriptionByEmail(email: string): Promise<CanonicalSubscriptionRecord | null> {
      const normalized = email.trim().toLowerCase();
      if (!normalized) return null;
      const [byUserEmail, byPayerEmail] = await Promise.all([
        db.collection(SUBSCRIPTIONS_COLLECTION).where('userEmail', '==', normalized).limit(5).get(),
        db.collection(SUBSCRIPTIONS_COLLECTION).where('payerEmail', '==', normalized).limit(5).get(),
      ]);
      const seen = new Map<string, CanonicalSubscriptionRecord>();
      for (const docSnap of [...byUserEmail.docs, ...byPayerEmail.docs]) {
        seen.set(docSnap.id, docSnap.data() as CanonicalSubscriptionRecord);
      }
      const records = Array.from(seen.values());
      if (records.length === 0) return null;
      records.sort((a, b) => new Date(b.expiryDate || 0).getTime() - new Date(a.expiryDate || 0).getTime());
      return records[0] || null;
    },
    async findTransactionLock(identifier: string): Promise<PaymentTransactionLockRecord | null> {
      const clean = identifier.trim();
      if (!clean) return null;
      const direct = await db.collection(TRANSACTIONS_COLLECTION).doc(sanitizeIdForDoc(clean)).get();
      if (direct.exists) {
        return direct.data() as PaymentTransactionLockRecord;
      }

      const fields: Array<'orderId' | 'captureId' | 'paypalSubscriptionId' | 'razorpaySubscriptionId' | 'subscriptionId'> = [
        'orderId',
        'captureId',
        'paypalSubscriptionId',
        'razorpaySubscriptionId',
        'subscriptionId',
      ];
      for (const field of fields) {
        const querySnap = await db
          .collection(TRANSACTIONS_COLLECTION)
          .where(field, '==', clean)
          .limit(1)
          .get();
        if (!querySnap.empty) {
          return querySnap.docs[0].data() as PaymentTransactionLockRecord;
        }
      }
      return null;
    },
    async findTransactionLockByEmail(email: string): Promise<PaymentTransactionLockRecord | null> {
      const normalized = email.trim().toLowerCase();
      if (!normalized) return null;
      const [byUserEmail, byPayerEmail] = await Promise.all([
        db.collection(TRANSACTIONS_COLLECTION).where('userEmail', '==', normalized).limit(5).get(),
        db.collection(TRANSACTIONS_COLLECTION).where('payerEmail', '==', normalized).limit(5).get(),
      ]);
      const seen = new Map<string, PaymentTransactionLockRecord>();
      for (const docSnap of [...byUserEmail.docs, ...byPayerEmail.docs]) {
        seen.set(docSnap.id, docSnap.data() as PaymentTransactionLockRecord);
      }
      const records = Array.from(seen.values());
      if (records.length === 0) return null;
      records.sort((a, b) => new Date(b.expiryDate || 0).getTime() - new Date(a.expiryDate || 0).getTime());
      return records[0] || null;
    },
    async saveSubscription(record: CanonicalSubscriptionRecord): Promise<void> {
      await db
        .collection(SUBSCRIPTIONS_COLLECTION)
        .doc(sanitizeIdForDoc(record.userId))
        .set(record, { merge: true });
    },
    async saveTransactionLock(lock: PaymentTransactionLockRecord): Promise<void> {
      await db
        .collection(TRANSACTIONS_COLLECTION)
        .doc(sanitizeIdForDoc(lock.transactionId))
        .set(lock, { merge: true });
    },
    async mergeWorkspaceSubscription(userId: string, clientSub: Subscription): Promise<void> {
      // Strictly non-destructive merge: ONLY updates profile.subscription without touching any study collections.
      await db
        .collection(WORKSPACES_COLLECTION)
        .doc(sanitizeIdForDoc(userId))
        .set(
          {
            profile: {
              subscription: clientSub,
            },
          },
          { merge: true }
        );
    },
  };
}

export function getActiveSubscriptionAdapter(): PersistentSubscriptionAdapter {
  if (overrideAdapter) return overrideAdapter;
  return createFirestoreAdapter();
}

export function setPersistentSubscriptionAdapter(adapter: PersistentSubscriptionAdapter | null): void {
  overrideAdapter = adapter;
}

export function getPersistentStoreStatus(): {
  configured: boolean;
  databaseId: string;
} {
  const adapter = getActiveSubscriptionAdapter();
  return {
    configured: adapter.isConfigured,
    databaseId: adapter.databaseId,
  };
}

export interface MemorySubscriptionAdapter extends PersistentSubscriptionAdapter {
  subscriptions: Map<string, CanonicalSubscriptionRecord>;
  transactions: Map<string, PaymentTransactionLockRecord>;
  workspaces: Map<string, Record<string, any>>;
  setUnavailable(flag: boolean): void;
}

/**
 * In-memory staging adapter for automated verification without touching live Firebase or production JSON files.
 */
export function createMemorySubscriptionAdapter(
  databaseId: string = DEFAULT_DATABASE_ID
): MemorySubscriptionAdapter {
  const subscriptions = new Map<string, CanonicalSubscriptionRecord>();
  const transactions = new Map<string, PaymentTransactionLockRecord>();
  const workspaces = new Map<string, Record<string, any>>();
  let unavailable = false;

  const ensureAvailable = () => {
    if (unavailable) {
      const err: any = new Error('Simulated temporary Firestore outage');
      err.code = 'unavailable';
      throw err;
    }
  };

  return {
    isConfigured: true,
    databaseId,
    subscriptions,
    transactions,
    workspaces,
    setUnavailable(flag: boolean) {
      unavailable = flag;
    },
    async getSubscriptionByUserId(userId: string) {
      ensureAvailable();
      return subscriptions.get(userId.trim()) ? { ...subscriptions.get(userId.trim())! } : null;
    },
    async findSubscriptionByEmail(email: string) {
      ensureAvailable();
      const normalized = email.trim().toLowerCase();
      const matches = Array.from(subscriptions.values()).filter(
        (r) =>
          (r.userEmail || '').toLowerCase() === normalized ||
          (r.payerEmail || '').toLowerCase() === normalized
      );
      if (matches.length === 0) return null;
      matches.sort((a, b) => new Date(b.expiryDate).getTime() - new Date(a.expiryDate).getTime());
      return { ...matches[0] };
    },
    async findTransactionLock(identifier: string) {
      ensureAvailable();
      const clean = identifier.trim();
      const direct = transactions.get(clean);
      if (direct) return { ...direct };
      const lower = clean.toLowerCase();
      for (const lock of transactions.values()) {
        if (
          lock.transactionId.toLowerCase() === lower ||
          (lock.orderId && lock.orderId.toLowerCase() === lower) ||
          (lock.captureId && lock.captureId.toLowerCase() === lower) ||
          (lock.paypalSubscriptionId && lock.paypalSubscriptionId.toLowerCase() === lower) ||
          (lock.razorpaySubscriptionId && lock.razorpaySubscriptionId.toLowerCase() === lower) ||
          (lock.subscriptionId && lock.subscriptionId.toLowerCase() === lower)
        ) {
          return { ...lock };
        }
      }
      return null;
    },
    async findTransactionLockByEmail(email: string) {
      ensureAvailable();
      const normalized = email.trim().toLowerCase();
      const matches = Array.from(transactions.values()).filter(
        (t) =>
          (t.userEmail || '').toLowerCase() === normalized ||
          (t.payerEmail || '').toLowerCase() === normalized
      );
      if (matches.length === 0) return null;
      matches.sort((a, b) => new Date(b.expiryDate).getTime() - new Date(a.expiryDate).getTime());
      return { ...matches[0] };
    },
    async saveSubscription(record: CanonicalSubscriptionRecord) {
      ensureAvailable();
      subscriptions.set(record.userId.trim(), { ...record });
    },
    async saveTransactionLock(lock: PaymentTransactionLockRecord) {
      ensureAvailable();
      transactions.set(lock.transactionId.trim(), { ...lock });
    },
    async mergeWorkspaceSubscription(userId: string, clientSub: Subscription) {
      ensureAvailable();
      const key = userId.trim();
      const existing = workspaces.get(key) || {};
      workspaces.set(key, {
        ...existing,
        profile: {
          ...(existing.profile || {}),
          subscription: { ...clientSub },
        },
      });
    },
  };
}

export function isSimulatedRecord(record?: Partial<CanonicalSubscriptionRecord> | null): boolean {
  if (!record) return false;
  const gateway = String(record.paymentGateway || '').toLowerCase().trim();
  if (gateway === 'developer_simulation' || gateway === 'simulation') return true;
  const txId = String(record.transactionId || record.captureId || '').trim();
  if (txId && (txId.startsWith('sim_e71b') || txId.startsWith('sim_dev') || txId === 'sim_6dd654f9-91b')) {
    return true;
  }
  if (txId && txId.startsWith('sim_') && gateway !== 'razorpay' && gateway !== 'paypal') {
    return true;
  }
  return false;
}

export function isCanonicalRecordEntitled(
  record?: CanonicalSubscriptionRecord | null,
  nowMs: number = Date.now()
): boolean {
  if (!record || isSimulatedRecord(record)) return false;

  const status = String(record.subscriptionStatus || '').toLowerCase().trim();
  const paymentStatus = String(record.paymentStatus || '').toUpperCase().trim();

  if (
    status === 'refunded' ||
    status === 'revoked' ||
    status === 'suspended' ||
    status === 'expired'
  ) {
    return false;
  }

  if (
    paymentStatus === 'REFUNDED' ||
    paymentStatus === 'PARTIALLY_REFUNDED' ||
    paymentStatus === 'REVERSED' ||
    paymentStatus === 'DECLINED' ||
    paymentStatus === 'VOIDED'
  ) {
    return false;
  }

  // Only 'active' or 'cancelled' (cancelled-but-paid-through) may grant access before expiryDate
  if (status !== 'active' && status !== 'cancelled') {
    return false;
  }

  // Must carry a real non-empty payment verification reference
  const ref = (
    record.transactionId ||
    record.captureId ||
    record.orderId ||
    record.paypalSubscriptionId ||
    record.subscriptionId ||
    ''
  ).trim();
  if (!ref || ref.length < 3) return false;

  // Strictly determined by a valid, non-null future expiryDate
  if (!record.expiryDate || typeof record.expiryDate !== 'string') return false;
  const expiryMs = new Date(record.expiryDate).getTime();
  if (!Number.isFinite(expiryMs)) return false;

  return expiryMs > nowMs;
}

export function deriveEntitlementLifecycleStatus(
  record: Pick<CanonicalSubscriptionRecord, 'subscriptionStatus' | 'paymentStatus' | 'expiryDate'>,
  nowMs: number = Date.now()
): EntitlementLifecycleStatus {
  const status = String(record.subscriptionStatus || '').toLowerCase().trim();
  const payStatus = String(record.paymentStatus || '').toUpperCase().trim();
  if (status === 'refunded' || payStatus === 'REFUNDED' || payStatus === 'PARTIALLY_REFUNDED') {
    return 'refunded';
  }
  if (status === 'revoked' || payStatus === 'REVERSED') {
    return 'reversed';
  }
  if (status === 'suspended') {
    return 'suspended';
  }
  if (payStatus === 'PENDING') {
    return 'pending';
  }
  const expiryMs = new Date(record.expiryDate || 0).getTime();
  if (!Number.isFinite(expiryMs) || expiryMs <= nowMs) {
    return 'expired';
  }
  if (status === 'cancelled') {
    return 'cancelled_paid_through';
  }
  return 'active';
}

export function toClientSubscription(
  record: CanonicalSubscriptionRecord,
  nowMs: number = Date.now()
): Subscription {
  const entitled = isCanonicalRecordEntitled(record, nowMs);
  const lifecycleStatus = deriveEntitlementLifecycleStatus(record, nowMs);
  const statusLabel = entitled
    ? record.subscriptionStatus === 'cancelled'
      ? 'cancelled'
      : 'active'
    : record.subscriptionStatus === 'active'
      ? 'expired'
      : record.subscriptionStatus;

  return {
    subscriptionStatus: entitled ? 'premium' : 'expired',
    status: statusLabel,
    entitlementStatus: lifecycleStatus,
    plan: record.plan,
    type: record.plan,
    paymentGateway: record.paymentGateway,
    paymentProvider: record.paymentGateway,
    transactionId: record.transactionId,
    paymentId: record.transactionId,
    subscriptionId: record.paypalSubscriptionId || record.razorpaySubscriptionId || record.subscriptionId || null,
    paypalSubscriptionId: record.paypalSubscriptionId || null,
    orderId: record.orderId || null,
    captureId: record.captureId || null,
    billingPlanId: record.billingPlanId || null,
    payerId: record.payerId || record.providerCustomerId || null,
    payerEmail: record.payerEmail || null,
    grossAmount: typeof record.grossAmount === 'number' ? record.grossAmount : null,
    currency: record.currency || null,
    paymentStatus: record.paymentStatus || null,
    purchaseDate: record.purchaseDate,
    startDate: record.startDate || record.purchaseDate,
    expiryDate: record.expiryDate,
    nextBillingDate: record.nextBillingDate || null,
    cancelledAt: record.cancelledAt || null,
    billingCountry: record.billingCountry || 'US',
  };
}

export async function getAuthoritativeSubscription(
  userId?: string,
  userEmail?: string,
  localFallbackRecord?: CanonicalSubscriptionRecord | null,
  nowMs: number = Date.now()
): Promise<AuthoritativeSubscriptionResult> {
  const adapter = getActiveSubscriptionAdapter();
  const cleanUserId = (userId || '').trim();
  const cleanEmail = (userEmail || '').trim().toLowerCase();
  const isRealEmail =
    Boolean(cleanEmail) && cleanEmail.includes('@') && !cleanEmail.endsWith('@studyplanner.internal');

  if (!cleanUserId && !isRealEmail) {
    return {
      record: null,
      subscription: null,
      hasActiveSubscription: false,
      verified: true,
      unavailable: false,
      persistentStoreConfigured: adapter.isConfigured,
    };
  }

  if (adapter.isConfigured) {
    try {
      let record = cleanUserId ? await adapter.getSubscriptionByUserId(cleanUserId) : null;
      if (!record && isRealEmail) {
        const byEmail = await adapter.findSubscriptionByEmail(cleanEmail);
        // Only adopt email match if it has the same userId or has no userId yet
        if (byEmail && (!byEmail.userId || !cleanUserId || byEmail.userId === cleanUserId)) {
          record = byEmail;
        }
      }

      if (record) {
        const sub = toClientSubscription(record, nowMs);
        const entitled = isCanonicalRecordEntitled(record, nowMs);
        return {
          record,
          subscription: sub,
          hasActiveSubscription: entitled,
          verified: true,
          unavailable: false,
          persistentStoreConfigured: true,
        };
      }

      // If Firestore has no record yet, check verified local fallback strictly scoped to this user
      if (localFallbackRecord && !isSimulatedRecord(localFallbackRecord)) {
        const fallbackMatches =
          (cleanUserId && localFallbackRecord.userId === cleanUserId) ||
          (isRealEmail && (localFallbackRecord.userEmail || '').toLowerCase() === cleanEmail);
        if (fallbackMatches) {
          const sub = toClientSubscription(localFallbackRecord, nowMs);
          return {
            record: localFallbackRecord,
            subscription: sub,
            hasActiveSubscription: isCanonicalRecordEntitled(localFallbackRecord, nowMs),
            verified: true,
            unavailable: false,
            persistentStoreConfigured: true,
          };
        }
      }

      return {
        record: null,
        subscription: null,
        hasActiveSubscription: false,
        verified: true,
        unavailable: false,
        persistentStoreConfigured: true,
      };
    } catch (err) {
      console.warn('[SubscriptionStore] Temporary persistent store read failure:', (err as Error)?.message);
      return {
        record: null,
        subscription: null,
        hasActiveSubscription: false,
        verified: false,
        unavailable: true,
        persistentStoreConfigured: true,
      };
    }
  }

  // Persistent Firestore not configured in this environment (e.g., local dev without service account)
  if (localFallbackRecord && !isSimulatedRecord(localFallbackRecord)) {
    const sub = toClientSubscription(localFallbackRecord, nowMs);
    return {
      record: localFallbackRecord,
      subscription: sub,
      hasActiveSubscription: isCanonicalRecordEntitled(localFallbackRecord, nowMs),
      verified: true,
      unavailable: false,
      persistentStoreConfigured: false,
    };
  }

  return {
    record: null,
    subscription: null,
    hasActiveSubscription: false,
    verified: true,
    unavailable: false,
    persistentStoreConfigured: false,
  };
}

export async function findPaymentTransactionLock(
  identifier: string
): Promise<{ lock: PaymentTransactionLockRecord | null; unavailable: boolean }> {
  const adapter = getActiveSubscriptionAdapter();
  if (!adapter.isConfigured) {
    return { lock: null, unavailable: false };
  }
  try {
    const lock = await adapter.findTransactionLock(identifier);
    return { lock, unavailable: false };
  } catch (err) {
    console.warn('[SubscriptionStore] Transaction lock lookup failed:', (err as Error)?.message);
    return { lock: null, unavailable: true };
  }
}

export async function findSubscriptionOrTransactionByEmail(email: string): Promise<{
  record: CanonicalSubscriptionRecord | null;
  transactionLock: PaymentTransactionLockRecord | null;
  unavailable: boolean;
}> {
  const adapter = getActiveSubscriptionAdapter();
  const cleanEmail = (email || '').trim().toLowerCase();
  if (!adapter.isConfigured || !cleanEmail || !cleanEmail.includes('@')) {
    return { record: null, transactionLock: null, unavailable: false };
  }
  try {
    const [record, transactionLock] = await Promise.all([
      adapter.findSubscriptionByEmail(cleanEmail),
      adapter.findTransactionLockByEmail(cleanEmail),
    ]);
    return { record, transactionLock, unavailable: false };
  } catch (err) {
    console.warn('[SubscriptionStore] Email lookup failed:', (err as Error)?.message);
    return { record: null, transactionLock: null, unavailable: true };
  }
}

export async function saveVerifiedEntitlement(
  incomingRecord: CanonicalSubscriptionRecord,
  options: { allowStatusTransition?: boolean; nowMs?: number } = {}
): Promise<SaveEntitlementResult> {
  if (isSimulatedRecord(incomingRecord)) {
    return {
      ok: false,
      code: 'SIMULATED_REJECTED',
      message: 'Simulated subscriptions cannot be persisted as verified entitlements.',
    };
  }

  const adapter = getActiveSubscriptionAdapter();
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (!adapter.isConfigured) {
    const clientSub = toClientSubscription(incomingRecord, nowMs);
    return {
      ok: true,
      record: {
        ...incomingRecord,
        entitlementStatus: deriveEntitlementLifecycleStatus(incomingRecord, nowMs),
      },
      subscription: clientSub,
      duplicate: false,
    };
  }

  try {
    // Check ownership lock across all payment identifiers (transactionId, orderId, captureId, paypal/razorpay subscriptionId)
    const candidateIds = Array.from(
      new Set(
        [
          incomingRecord.transactionId,
          incomingRecord.captureId,
          incomingRecord.orderId,
          incomingRecord.paypalSubscriptionId,
          incomingRecord.razorpaySubscriptionId,
          incomingRecord.subscriptionId,
        ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      )
    );

    let existingLock: PaymentTransactionLockRecord | null = null;
    for (const id of candidateIds) {
      const found = await adapter.findTransactionLock(id);
      if (found) {
        existingLock = found;
        break;
      }
    }

    if (existingLock && existingLock.userId && existingLock.userId !== incomingRecord.userId) {
      return {
        ok: false,
        code: 'OWNERSHIP_MISMATCH',
        ownerUserId: existingLock.userId,
        message:
          'This payment belongs to a different Study Planner account and cannot be attached to another user.',
      };
    }

    const existingSub = await adapter.getSubscriptionByUserId(incomingRecord.userId);
    const isDuplicateSameTx = Boolean(
      existingLock &&
        existingLock.userId === incomingRecord.userId &&
        existingLock.transactionId.toLowerCase() === incomingRecord.transactionId.toLowerCase()
    );

    // Idempotency: duplicate restore for the same user & same transaction preserves original purchaseDate & expiryDate
    // unless a status transition (renewal/cancellation/refund) explicitly updates them.
    const mergedRecord: CanonicalSubscriptionRecord = {
      ...(existingSub || {}),
      ...incomingRecord,
      userEmail: incomingRecord.userEmail
        ? incomingRecord.userEmail.trim().toLowerCase()
        : existingSub?.userEmail || null,
      purchaseDate:
        isDuplicateSameTx && !options.allowStatusTransition && existingLock?.purchaseDate
          ? existingLock.purchaseDate
          : incomingRecord.purchaseDate,
      expiryDate:
        isDuplicateSameTx && !options.allowStatusTransition && existingLock?.expiryDate
          ? existingLock.expiryDate
          : incomingRecord.expiryDate,
      verifiedAt: incomingRecord.verifiedAt || nowIso,
      updatedAt: nowIso,
    };
    mergedRecord.entitlementStatus = deriveEntitlementLifecycleStatus(mergedRecord, nowMs);

    const lockRecord: PaymentTransactionLockRecord = {
      transactionId: mergedRecord.transactionId,
      orderId: mergedRecord.orderId || null,
      captureId: mergedRecord.captureId || null,
      paypalSubscriptionId: mergedRecord.paypalSubscriptionId || null,
      razorpaySubscriptionId: mergedRecord.razorpaySubscriptionId || null,
      subscriptionId:
        mergedRecord.paypalSubscriptionId ||
        mergedRecord.razorpaySubscriptionId ||
        mergedRecord.subscriptionId ||
        null,
      userId: mergedRecord.userId,
      userEmail: mergedRecord.userEmail || null,
      providerCustomerId: mergedRecord.providerCustomerId || null,
      payerId: mergedRecord.payerId || null,
      payerEmail: mergedRecord.payerEmail || null,
      paymentGateway: mergedRecord.paymentGateway,
      plan: mergedRecord.plan,
      grossAmount: mergedRecord.grossAmount ?? null,
      currency: mergedRecord.currency || null,
      paymentStatus: mergedRecord.paymentStatus || null,
      subscriptionStatus: mergedRecord.subscriptionStatus,
      entitlementStatus: mergedRecord.entitlementStatus,
      purchaseDate: mergedRecord.purchaseDate,
      expiryDate: mergedRecord.expiryDate,
      linkedAt: existingLock?.linkedAt || nowIso,
      updatedAt: nowIso,
    };

    const clientSub = toClientSubscription(mergedRecord, nowMs);

    await adapter.saveTransactionLock(lockRecord);
    await adapter.saveSubscription(mergedRecord);
    await adapter.mergeWorkspaceSubscription(mergedRecord.userId, clientSub);

    return {
      ok: true,
      record: mergedRecord,
      subscription: clientSub,
      duplicate: isDuplicateSameTx,
    };
  } catch (err) {
    console.error('[SubscriptionStore] Error persisting verified entitlement:', (err as Error)?.message);
    return {
      ok: false,
      code: 'STORE_UNAVAILABLE',
      message: 'Persistent subscription storage is temporarily unavailable. Please try again shortly.',
    };
  }
}

export async function updateSubscriptionByPaymentReference(
  referenceId: string,
  updater: (
    existing: CanonicalSubscriptionRecord | null,
    lock: PaymentTransactionLockRecord
  ) => CanonicalSubscriptionRecord,
  nowMs: number = Date.now()
): Promise<{ updated: boolean; record?: CanonicalSubscriptionRecord; reason?: string }> {
  const adapter = getActiveSubscriptionAdapter();
  if (!adapter.isConfigured) {
    return { updated: false, reason: 'PERSISTENT_STORE_NOT_CONFIGURED' };
  }

  try {
    const lock = await adapter.findTransactionLock(referenceId);
    if (!lock || !lock.userId) {
      return { updated: false, reason: 'PAYMENT_NOT_LINKED' };
    }

    const existingSub = await adapter.getSubscriptionByUserId(lock.userId);
    const updatedRecord = updater(existingSub, lock);
    const result = await saveVerifiedEntitlement(updatedRecord, {
      allowStatusTransition: true,
      nowMs,
    });

    if (!result.ok || !result.record) {
      return { updated: false, reason: result.code || 'UPDATE_FAILED' };
    }
    return { updated: true, record: result.record };
  } catch (err) {
    console.error('[SubscriptionStore] Webhook/reference update error:', (err as Error)?.message);
    return { updated: false, reason: 'STORE_UNAVAILABLE' };
  }
}
