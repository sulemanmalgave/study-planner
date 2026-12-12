import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getApps, initializeApp, cert, applicationDefault, type App as FirebaseAdminApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import type { DatabaseSchema } from '../types.js';

export interface PersistentUserRecord {
  userId: string;
  username?: string;
  name: string;
  email: string;
  passwordHash?: string;
  emailVerified: boolean;
  createdAt: string;
  updatedAt: string;
  passwordResetToken?: string;
  passwordResetExpires?: number;
  verificationCode?: string;
  verificationCodeExpires?: number;
  verificationAttempts?: number;
}

export interface PersistentSessionRecord {
  tokenHash: string;
  userId: string;
  email: string;
  createdAt: number;
  expiresAt: number;
  revokedAt?: number | null;
  userAgent?: string | null;
}

export interface PersistentWebhookEventRecord {
  eventKey: string;
  provider: 'paypal' | 'razorpay';
  eventId: string;
  eventType: string;
  resourceId?: string | null;
  eventTimeIso: string;
  eventTimeMs: number;
  processedAt: string;
  signatureValid?: boolean;
  status: 'processed' | 'ignored_stale' | 'ignored_unlinked' | 'failed';
  outcome?: string | null;
}

export interface PersistentPendingOrderRecord {
  orderId: string;
  userId: string;
  userEmail?: string | null;
  planType: 'monthly' | 'quarterly' | 'yearly';
  provider: 'paypal' | 'razorpay';
  billingType?: 'one_time' | 'recurring';
  billingCountry: string;
  amount: number;
  currency: string;
  createdAt: string;
}

export interface PersistentMigrationRecord {
  migrationId: string;
  mode: 'dry_run' | 'live';
  status: 'running' | 'completed' | 'failed';
  startedAt: string;
  completedAt?: string | null;
  counts: {
    usersProcessed: number;
    usersCreated: number;
    usersUpdated: number;
    workspacesProcessed: number;
    subscriptionsProcessed: number;
    subscriptionsSkippedSimulated: number;
    errorsCount: number;
  };
  errors: string[];
  checksum?: string | null;
}

export interface PersistentAdminAuditLogRecord {
  auditId: string;
  actorUserId: string;
  actorEmail: string;
  action:
    | 'inspect'
    | 'repair_subscription'
    | 'link_transaction'
    | 'reconcile_provider'
    | 'batch_reconcile'
    | 'support_ticket_update'
    | 'backup_export';
  provider: 'paypal' | 'razorpay' | 'microsoft_store' | 'unknown';
  transactionId?: string | null;
  providerCustomerId?: string | null;
  targetUserId?: string | null;
  reason: string;
  outcome: string;
  beforeState?: Record<string, any> | null;
  afterState?: Record<string, any> | null;
  createdAt: string;
}

export type SupportRequestStatus = 'open' | 'in_review' | 'resolved' | 'declined';

export interface PersistentSupportRequestRecord {
  ticketId: string;
  referenceCode: string;
  userId: string;
  userEmail: string | null;
  provider: 'paypal' | 'razorpay' | 'microsoft_store' | 'auto';
  transactionId: string;
  note: string;
  restoreErrorCode?: string | null;
  status: SupportRequestStatus;
  resolutionNote?: string | null;
  resolvedBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PersistentReconciliationRunRecord {
  runId: string;
  trigger: 'cron' | 'admin_manual';
  actorEmail: string;
  startedAt: string;
  completedAt: string;
  checkedCount: number;
  updatedCount: number;
  preservedOnOutageCount: number;
  mismatchesFound: number;
  providerErrorsCount: number;
  findingsSummary: Array<{
    userId: string;
    provider: string;
    transactionId: string;
    outcome: string;
  }>;
}

export interface PersistentPlatformAdapter {
  readonly isConfigured: boolean;
  readonly databaseId: string;
  readonly projectId: string;
  readonly storageBucket: string;

  // Users
  getUserById(userId: string): Promise<PersistentUserRecord | null>;
  findUserByEmail(email: string): Promise<PersistentUserRecord | null>;
  findUserByUsername(identifier: string): Promise<PersistentUserRecord | null>;
  findUserByResetToken(tokenHash: string): Promise<PersistentUserRecord | null>;
  listUsers(): Promise<PersistentUserRecord[]>;
  saveUser(user: PersistentUserRecord): Promise<void>;

  // Sessions (revocable & cold-start durable)
  getSessionByTokenHash(tokenHash: string): Promise<PersistentSessionRecord | null>;
  saveSession(session: PersistentSessionRecord): Promise<void>;
  revokeSession(tokenHash: string): Promise<void>;
  isSessionRevoked(tokenHash: string): Promise<boolean>;
  listSessions(): Promise<PersistentSessionRecord[]>;

  // Workspaces (compatible with existing /workspaces/{userId} collection)
  getWorkspace(userId: string): Promise<(DatabaseSchema & { updatedAt?: string }) | null>;
  saveWorkspace(userId: string, data: DatabaseSchema & { updatedAt?: string }): Promise<void>;
  listWorkspaces(): Promise<Array<{ userId: string; data: DatabaseSchema & { updatedAt?: string } }>>;

  // Webhook idempotency & ordering guard
  getWebhookEvent(eventKey: string): Promise<PersistentWebhookEventRecord | null>;
  saveWebhookEvent(record: PersistentWebhookEventRecord): Promise<void>;
  getLatestWebhookTimeForResource(provider: 'paypal' | 'razorpay', resourceId: string): Promise<number | null>;
  listWebhookEvents(): Promise<PersistentWebhookEventRecord[]>;

  // Pending orders (survives Vercel cold starts between create-order and verify-payment)
  getPendingOrder(orderId: string): Promise<PersistentPendingOrderRecord | null>;
  savePendingOrder(record: PersistentPendingOrderRecord): Promise<void>;
  deletePendingOrder(orderId: string): Promise<void>;
  listPendingOrders(): Promise<PersistentPendingOrderRecord[]>;

  // Migration state tracking
  getMigrationRecord(migrationId: string): Promise<PersistentMigrationRecord | null>;
  saveMigrationRecord(record: PersistentMigrationRecord): Promise<void>;

  // Administrative reconciliation audit log (immutable trail)
  saveAdminAuditLog(record: PersistentAdminAuditLogRecord): Promise<void>;
  listAdminAuditLogs(limit?: number): Promise<PersistentAdminAuditLogRecord[]>;

  // Customer restore support escalation queue
  saveSupportRequest(record: PersistentSupportRequestRecord): Promise<void>;
  getSupportRequest(ticketId: string): Promise<PersistentSupportRequestRecord | null>;
  listSupportRequests(limit?: number): Promise<PersistentSupportRequestRecord[]>;

  // Daily & manual provider reconciliation runs
  saveReconciliationRun(record: PersistentReconciliationRunRecord): Promise<void>;
  listReconciliationRuns(limit?: number): Promise<PersistentReconciliationRunRecord[]>;
}

const DEFAULT_PROJECT_ID = 'gen-lang-client-0198820455';
const DEFAULT_DATABASE_ID = 'ai-studio-digitalstudyplan-a183b499-a52b-4e90-89a5-3675da533a46';
const DEFAULT_STORAGE_BUCKET = 'gen-lang-client-0198820455.firebasestorage.app';

const USERS_COLLECTION = 'users';
const SESSIONS_COLLECTION = 'sessions';
const WORKSPACES_COLLECTION = 'workspaces';
const WEBHOOK_EVENTS_COLLECTION = 'webhookEvents';
const PENDING_ORDERS_COLLECTION = 'pendingOrders';
const MIGRATION_RECORDS_COLLECTION = 'migrationRecords';
const ADMIN_AUDIT_LOGS_COLLECTION = 'adminAuditLogs';
const SUPPORT_REQUESTS_COLLECTION = 'supportRequests';
const RECONCILIATION_RUNS_COLLECTION = 'reconciliationRuns';

let cachedAppletConfig: {
  projectId?: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
} | null = null;
let cachedAdminApp: FirebaseAdminApp | null | undefined;
let cachedAdminDb: Firestore | null | undefined;
let overridePlatformAdapter: PersistentPlatformAdapter | null = null;

export function sanitizeDocId(id: string): string {
  return String(id || '').trim().replace(/[/\\#?[\]*]/g, '_');
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(String(rawToken || '').trim()).digest('hex');
}

export function readFirebaseConfigFile(): {
  projectId?: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
} {
  if (cachedAppletConfig) return cachedAppletConfig;
  try {
    const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      cachedAppletConfig = {
        projectId: typeof parsed.projectId === 'string' ? parsed.projectId.trim() : undefined,
        firestoreDatabaseId:
          typeof parsed.firestoreDatabaseId === 'string' ? parsed.firestoreDatabaseId.trim() : undefined,
        storageBucket: typeof parsed.storageBucket === 'string' ? parsed.storageBucket.trim() : undefined,
      };
      return cachedAppletConfig;
    }
  } catch {
    // Non-fatal fallback
  }
  cachedAppletConfig = {};
  return cachedAppletConfig;
}

export function getPlatformProjectId(): string {
  const fromEnv = (process.env.FIREBASE_PROJECT_ID || '').trim();
  if (fromEnv) return fromEnv;
  return readFirebaseConfigFile().projectId || DEFAULT_PROJECT_ID;
}

export function getPlatformDatabaseId(): string {
  const fromEnv = (process.env.FIREBASE_DATABASE_ID || '').trim();
  if (fromEnv) return fromEnv;
  return readFirebaseConfigFile().firestoreDatabaseId || DEFAULT_DATABASE_ID;
}

export function getPlatformStorageBucket(): string {
  const fromEnv = (process.env.FIREBASE_STORAGE_BUCKET || '').trim();
  if (fromEnv) return fromEnv;
  return readFirebaseConfigFile().storageBucket || DEFAULT_STORAGE_BUCKET;
}

export function parseServiceAccountEnv(): Record<string, any> | null {
  let raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) return null;
  // Strip accidental surrounding quotes from Vercel/shell environment paste
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    raw = raw.slice(1, -1).trim();
  }
  const normalizeServiceAccount = (parsed: Record<string, any> | null): Record<string, any> | null => {
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.private_key === 'string') {
      parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
    }
    return parsed;
  };
  try {
    if (raw.startsWith('{')) {
      return normalizeServiceAccount(JSON.parse(raw));
    }
    const decoded = Buffer.from(raw, 'base64').toString('utf-8').trim();
    if (decoded.startsWith('{')) {
      return normalizeServiceAccount(JSON.parse(decoded));
    }
  } catch (err) {
    console.error('[FirebasePlatform] Invalid FIREBASE_SERVICE_ACCOUNT format:', (err as Error)?.message);
  }
  return null;
}

export function getSharedAdminApp(): FirebaseAdminApp | null {
  if (cachedAdminApp !== undefined) {
    return cachedAdminApp;
  }

  const serviceAccount = parseServiceAccountEnv();
  const hasAdc = Boolean((process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim());

  if (!serviceAccount && !hasAdc) {
    cachedAdminApp = null;
    return null;
  }

  try {
    const existingApps = getApps();
    if (existingApps.length > 0) {
      cachedAdminApp = existingApps[0];
      return cachedAdminApp;
    }

    const projectId = serviceAccount?.project_id || getPlatformProjectId();
    const storageBucket = getPlatformStorageBucket();

    if (serviceAccount) {
      cachedAdminApp = initializeApp({
        credential: cert(serviceAccount as any),
        projectId,
        storageBucket,
      });
    } else {
      cachedAdminApp = initializeApp({
        credential: applicationDefault(),
        projectId,
        storageBucket,
      });
    }

    return cachedAdminApp;
  } catch (err) {
    console.error('[FirebasePlatform] Failed to initialize Firebase Admin App:', (err as Error)?.message);
    cachedAdminApp = null;
    return null;
  }
}

export function getSharedAdminFirestore(): Firestore | null {
  if (cachedAdminDb !== undefined) {
    return cachedAdminDb;
  }
  const app = getSharedAdminApp();
  if (!app) {
    cachedAdminDb = null;
    return null;
  }
  try {
    const databaseId = getPlatformDatabaseId();
    cachedAdminDb = getFirestore(app, databaseId);
    return cachedAdminDb;
  } catch (err) {
    console.error('[FirebasePlatform] Failed to initialize Admin Firestore:', (err as Error)?.message);
    cachedAdminDb = null;
    return null;
  }
}

/**
 * Cryptographically verifies a Firebase Auth ID token using Firebase Admin Auth.
 * Never accepts unverified RS256 payloads.
 */
export async function verifyFirebaseIdTokenWithAdmin(
  token: string
): Promise<{ valid: boolean; uid?: string; email?: string; name?: string; error?: string }> {
  const adminApp = getSharedAdminApp();
  if (!adminApp) {
    return { valid: false, error: 'Firebase Admin Auth not configured' };
  }
  try {
    const decoded = await getAuth(adminApp).verifyIdToken(token, false);
    return {
      valid: true,
      uid: decoded.uid,
      email: typeof decoded.email === 'string' ? decoded.email.trim().toLowerCase() : undefined,
      name: typeof decoded.name === 'string' ? decoded.name.trim() : undefined,
    };
  } catch (err) {
    return { valid: false, error: (err as Error)?.message || 'Invalid Firebase ID token' };
  }
}

export function stripUndefinedDeep<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  const clean: Record<string, any> = {};
  for (const [key, val] of Object.entries(value as Record<string, any>)) {
    if (val !== undefined) {
      clean[key] = stripUndefinedDeep(val);
    }
  }
  return clean as T;
}

function createFirestorePlatformAdapter(): PersistentPlatformAdapter {
  const db = getSharedAdminFirestore();
  const databaseId = getPlatformDatabaseId();
  const projectId = getPlatformProjectId();
  const storageBucket = getPlatformStorageBucket();

  if (!db) {
    return {
      isConfigured: false,
      databaseId,
      projectId,
      storageBucket,
      async getUserById() { return null; },
      async findUserByEmail() { return null; },
      async findUserByUsername() { return null; },
      async findUserByResetToken() { return null; },
      async listUsers() { return []; },
      async saveUser() {},
      async getSessionByTokenHash() { return null; },
      async saveSession() {},
      async revokeSession() {},
      async isSessionRevoked() { return false; },
      async listSessions() { return []; },
      async getWorkspace() { return null; },
      async saveWorkspace() {},
      async listWorkspaces() { return []; },
      async getWebhookEvent() { return null; },
      async saveWebhookEvent() {},
      async getLatestWebhookTimeForResource() { return null; },
      async listWebhookEvents() { return []; },
      async getPendingOrder() { return null; },
      async savePendingOrder() {},
      async deletePendingOrder() {},
      async listPendingOrders() { return []; },
      async getMigrationRecord() { return null; },
      async saveMigrationRecord() {},
      async saveAdminAuditLog() {},
      async listAdminAuditLogs() { return []; },
      async saveSupportRequest() {},
      async getSupportRequest() { return null; },
      async listSupportRequests() { return []; },
      async saveReconciliationRun() {},
      async listReconciliationRuns() { return []; },
    };
  }

  return {
    isConfigured: true,
    databaseId,
    projectId,
    storageBucket,

    async getUserById(userId: string) {
      const cleanId = sanitizeDocId(userId);
      if (!cleanId) return null;
      const snap = await db.collection(USERS_COLLECTION).doc(cleanId).get();
      return snap.exists ? (snap.data() as PersistentUserRecord) : null;
    },

    async findUserByEmail(email: string) {
      const clean = email.trim().toLowerCase();
      if (!clean) return null;
      const snap = await db.collection(USERS_COLLECTION).where('emailLower', '==', clean).limit(1).get();
      if (!snap.empty) return snap.docs[0].data() as PersistentUserRecord;
      const fallback = await db.collection(USERS_COLLECTION).where('email', '==', clean).limit(1).get();
      return !fallback.empty ? (fallback.docs[0].data() as PersistentUserRecord) : null;
    },

    async findUserByUsername(identifier: string) {
      const rawTrimmed = identifier.trim();
      const clean = rawTrimmed.toLowerCase();
      if (!clean) return null;
      const [byUsername, byEmail, byName] = await Promise.all([
        db.collection(USERS_COLLECTION).where('usernameLower', '==', clean).limit(1).get(),
        db.collection(USERS_COLLECTION).where('emailLower', '==', clean).limit(1).get(),
        db.collection(USERS_COLLECTION).where('nameLower', '==', clean).limit(1).get(),
      ]);
      if (!byUsername.empty) return byUsername.docs[0].data() as PersistentUserRecord;
      if (!byEmail.empty) return byEmail.docs[0].data() as PersistentUserRecord;
      if (!byName.empty) return byName.docs[0].data() as PersistentUserRecord;

      // Fallback for legacy Firestore user documents saved prior to *Lower index fields
      const [legacyUsername, legacyEmail, legacyName] = await Promise.all([
        db.collection(USERS_COLLECTION).where('username', '==', rawTrimmed).limit(1).get(),
        db.collection(USERS_COLLECTION).where('email', '==', clean).limit(1).get(),
        db.collection(USERS_COLLECTION).where('name', '==', rawTrimmed).limit(1).get(),
      ]);
      if (!legacyUsername.empty) return legacyUsername.docs[0].data() as PersistentUserRecord;
      if (!legacyEmail.empty) return legacyEmail.docs[0].data() as PersistentUserRecord;
      if (!legacyName.empty) return legacyName.docs[0].data() as PersistentUserRecord;
      return null;
    },

    async findUserByResetToken(tokenHash: string) {
      const clean = tokenHash.trim();
      if (!clean) return null;
      const snap = await db.collection(USERS_COLLECTION).where('passwordResetToken', '==', clean).limit(1).get();
      if (snap.empty) return null;
      return snap.docs[0].data() as PersistentUserRecord;
    },

    async listUsers() {
      const snap = await db.collection(USERS_COLLECTION).get();
      return snap.docs.map((d) => d.data() as PersistentUserRecord);
    },

    async saveUser(user: PersistentUserRecord) {
      const cleanId = sanitizeDocId(user.userId);
      const docPayload = stripUndefinedDeep({
        ...user,
        emailLower: (user.email || '').trim().toLowerCase(),
        usernameLower: (user.username || user.name || '').trim().toLowerCase(),
        nameLower: (user.name || user.username || '').trim().toLowerCase(),
      });
      await db.collection(USERS_COLLECTION).doc(cleanId).set(docPayload, { merge: true });
    },

    async getSessionByTokenHash(tokenHash: string) {
      const cleanHash = sanitizeDocId(tokenHash);
      if (!cleanHash) return null;
      const snap = await db.collection(SESSIONS_COLLECTION).doc(cleanHash).get();
      if (!snap.exists) return null;
      const record = snap.data() as PersistentSessionRecord;
      if (record.revokedAt || record.expiresAt <= Date.now()) {
        return null;
      }
      return record;
    },

    async saveSession(session: PersistentSessionRecord) {
      const cleanHash = sanitizeDocId(session.tokenHash);
      await db.collection(SESSIONS_COLLECTION).doc(cleanHash).set(stripUndefinedDeep(session), { merge: true });
    },

    async revokeSession(tokenHash: string) {
      const cleanHash = sanitizeDocId(tokenHash);
      await db.collection(SESSIONS_COLLECTION).doc(cleanHash).set(
        {
          tokenHash: cleanHash,
          revokedAt: Date.now(),
        },
        { merge: true }
      );
    },

    async isSessionRevoked(tokenHash: string) {
      const cleanHash = sanitizeDocId(tokenHash);
      if (!cleanHash) return false;
      const snap = await db.collection(SESSIONS_COLLECTION).doc(cleanHash).get();
      if (!snap.exists) return false;
      const record = snap.data() as PersistentSessionRecord;
      return Boolean(record.revokedAt);
    },

    async listSessions() {
      const snap = await db.collection(SESSIONS_COLLECTION).get();
      return snap.docs.map((d) => d.data() as PersistentSessionRecord);
    },

    async getWorkspace(userId: string) {
      const cleanId = sanitizeDocId(userId);
      if (!cleanId) return null;
      const snap = await db.collection(WORKSPACES_COLLECTION).doc(cleanId).get();
      return snap.exists ? (snap.data() as DatabaseSchema & { updatedAt?: string }) : null;
    },

    async saveWorkspace(userId: string, data: DatabaseSchema & { updatedAt?: string }) {
      const cleanId = sanitizeDocId(userId);
      const payload = stripUndefinedDeep({
        ...data,
        updatedAt: data.updatedAt || new Date().toISOString(),
      });
      await db.collection(WORKSPACES_COLLECTION).doc(cleanId).set(payload, { merge: true });
    },

    async listWorkspaces() {
      const snap = await db.collection(WORKSPACES_COLLECTION).get();
      return snap.docs.map((d) => ({
        userId: d.id,
        data: d.data() as DatabaseSchema & { updatedAt?: string },
      }));
    },

    async getWebhookEvent(eventKey: string) {
      const cleanKey = sanitizeDocId(eventKey);
      if (!cleanKey) return null;
      const snap = await db.collection(WEBHOOK_EVENTS_COLLECTION).doc(cleanKey).get();
      return snap.exists ? (snap.data() as PersistentWebhookEventRecord) : null;
    },

    async saveWebhookEvent(record: PersistentWebhookEventRecord) {
      const cleanKey = sanitizeDocId(record.eventKey);
      await db.collection(WEBHOOK_EVENTS_COLLECTION).doc(cleanKey).set(stripUndefinedDeep(record), { merge: true });
    },

    async getLatestWebhookTimeForResource(provider: 'paypal' | 'razorpay', resourceId: string) {
      if (!resourceId) return null;
      const snap = await db
        .collection(WEBHOOK_EVENTS_COLLECTION)
        .where('provider', '==', provider)
        .where('resourceId', '==', resourceId)
        .get();
      if (snap.empty) return null;
      let latest = 0;
      for (const docSnap of snap.docs) {
        const data = docSnap.data() as PersistentWebhookEventRecord;
        if (data.status === 'processed' && typeof data.eventTimeMs === 'number' && data.eventTimeMs > latest) {
          latest = data.eventTimeMs;
        }
      }
      return latest > 0 ? latest : null;
    },

    async listWebhookEvents() {
      const snap = await db.collection(WEBHOOK_EVENTS_COLLECTION).get();
      return snap.docs.map((d) => d.data() as PersistentWebhookEventRecord);
    },

    async getPendingOrder(orderId: string) {
      const cleanId = sanitizeDocId(orderId);
      if (!cleanId) return null;
      const snap = await db.collection(PENDING_ORDERS_COLLECTION).doc(cleanId).get();
      return snap.exists ? (snap.data() as PersistentPendingOrderRecord) : null;
    },

    async savePendingOrder(record: PersistentPendingOrderRecord) {
      const cleanId = sanitizeDocId(record.orderId);
      await db.collection(PENDING_ORDERS_COLLECTION).doc(cleanId).set(stripUndefinedDeep(record), { merge: true });
    },

    async deletePendingOrder(orderId: string) {
      const cleanId = sanitizeDocId(orderId);
      if (!cleanId) return;
      await db.collection(PENDING_ORDERS_COLLECTION).doc(cleanId).delete();
    },

    async listPendingOrders() {
      const snap = await db.collection(PENDING_ORDERS_COLLECTION).get();
      return snap.docs.map((d) => d.data() as PersistentPendingOrderRecord);
    },

    async getMigrationRecord(migrationId: string) {
      const cleanId = sanitizeDocId(migrationId);
      if (!cleanId) return null;
      const snap = await db.collection(MIGRATION_RECORDS_COLLECTION).doc(cleanId).get();
      return snap.exists ? (snap.data() as PersistentMigrationRecord) : null;
    },

    async saveMigrationRecord(record: PersistentMigrationRecord) {
      const cleanId = sanitizeDocId(record.migrationId);
      await db.collection(MIGRATION_RECORDS_COLLECTION).doc(cleanId).set(stripUndefinedDeep(record), { merge: true });
    },

    async saveAdminAuditLog(record: PersistentAdminAuditLogRecord) {
      const cleanId = sanitizeDocId(record.auditId);
      await db.collection(ADMIN_AUDIT_LOGS_COLLECTION).doc(cleanId).set(stripUndefinedDeep(record));
    },

    async listAdminAuditLogs(limitCount: number = 100) {
      const safeLimit = Math.max(1, Math.min(limitCount, 500));
      const snap = await db
        .collection(ADMIN_AUDIT_LOGS_COLLECTION)
        .orderBy('createdAt', 'desc')
        .limit(safeLimit)
        .get();
      return snap.docs.map((d) => d.data() as PersistentAdminAuditLogRecord);
    },

    async saveSupportRequest(record: PersistentSupportRequestRecord) {
      const cleanId = sanitizeDocId(record.ticketId);
      await db.collection(SUPPORT_REQUESTS_COLLECTION).doc(cleanId).set(stripUndefinedDeep(record), { merge: true });
    },

    async getSupportRequest(ticketId: string) {
      const cleanId = sanitizeDocId(ticketId);
      if (!cleanId) return null;
      const snap = await db.collection(SUPPORT_REQUESTS_COLLECTION).doc(cleanId).get();
      return snap.exists ? (snap.data() as PersistentSupportRequestRecord) : null;
    },

    async listSupportRequests(limitCount: number = 100) {
      const safeLimit = Math.max(1, Math.min(limitCount, 500));
      const snap = await db
        .collection(SUPPORT_REQUESTS_COLLECTION)
        .orderBy('createdAt', 'desc')
        .limit(safeLimit)
        .get();
      return snap.docs.map((d) => d.data() as PersistentSupportRequestRecord);
    },

    async saveReconciliationRun(record: PersistentReconciliationRunRecord) {
      const cleanId = sanitizeDocId(record.runId);
      await db.collection(RECONCILIATION_RUNS_COLLECTION).doc(cleanId).set(stripUndefinedDeep(record), { merge: true });
    },

    async listReconciliationRuns(limitCount: number = 50) {
      const safeLimit = Math.max(1, Math.min(limitCount, 200));
      const snap = await db
        .collection(RECONCILIATION_RUNS_COLLECTION)
        .orderBy('startedAt', 'desc')
        .limit(safeLimit)
        .get();
      return snap.docs.map((d) => d.data() as PersistentReconciliationRunRecord);
    },
  };
}

export function getActivePlatformAdapter(): PersistentPlatformAdapter {
  if (overridePlatformAdapter) return overridePlatformAdapter;
  return createFirestorePlatformAdapter();
}

export function setPersistentPlatformAdapter(adapter: PersistentPlatformAdapter | null): void {
  overridePlatformAdapter = adapter;
}

export interface MemoryPlatformAdapter extends PersistentPlatformAdapter {
  users: Map<string, PersistentUserRecord>;
  sessions: Map<string, PersistentSessionRecord>;
  workspaces: Map<string, DatabaseSchema & { updatedAt?: string }>;
  webhookEvents: Map<string, PersistentWebhookEventRecord>;
  pendingOrders: Map<string, PersistentPendingOrderRecord>;
  migrationRecords: Map<string, PersistentMigrationRecord>;
  adminAuditLogs: PersistentAdminAuditLogRecord[];
  supportRequests: Map<string, PersistentSupportRequestRecord>;
  reconciliationRuns: PersistentReconciliationRunRecord[];
  setUnavailable(flag: boolean): void;
}

/**
 * Isolated in-memory platform adapter for staging/automated verification without touching live Firestore or local production JSON files.
 */
export function createMemoryPlatformAdapter(
  options: { databaseId?: string; projectId?: string; storageBucket?: string } = {}
): MemoryPlatformAdapter {
  const users = new Map<string, PersistentUserRecord>();
  const sessions = new Map<string, PersistentSessionRecord>();
  const workspaces = new Map<string, DatabaseSchema & { updatedAt?: string }>();
  const webhookEvents = new Map<string, PersistentWebhookEventRecord>();
  const pendingOrders = new Map<string, PersistentPendingOrderRecord>();
  const migrationRecords = new Map<string, PersistentMigrationRecord>();
  const adminAuditLogs: PersistentAdminAuditLogRecord[] = [];
  const supportRequests = new Map<string, PersistentSupportRequestRecord>();
  const reconciliationRuns: PersistentReconciliationRunRecord[] = [];
  let unavailable = false;

  const ensureAvailable = () => {
    if (unavailable) {
      const err: any = new Error('Simulated temporary Firestore platform outage');
      err.code = 'unavailable';
      throw err;
    }
  };

  return {
    isConfigured: true,
    databaseId: options.databaseId || DEFAULT_DATABASE_ID,
    projectId: options.projectId || DEFAULT_PROJECT_ID,
    storageBucket: options.storageBucket || DEFAULT_STORAGE_BUCKET,
    users,
    sessions,
    workspaces,
    webhookEvents,
    pendingOrders,
    migrationRecords,
    adminAuditLogs,
    supportRequests,
    reconciliationRuns,
    setUnavailable(flag: boolean) {
      unavailable = flag;
    },

    async getUserById(userId: string) {
      ensureAvailable();
      const found = users.get(userId.trim());
      return found ? { ...found } : null;
    },
    async findUserByEmail(email: string) {
      ensureAvailable();
      const clean = email.trim().toLowerCase();
      for (const u of users.values()) {
        if ((u.email || '').trim().toLowerCase() === clean) return { ...u };
      }
      return null;
    },
    async findUserByUsername(identifier: string) {
      ensureAvailable();
      const clean = identifier.trim().toLowerCase();
      for (const u of users.values()) {
        if (
          (u.username || '').trim().toLowerCase() === clean ||
          (u.name || '').trim().toLowerCase() === clean ||
          (u.email || '').trim().toLowerCase() === clean ||
          u.userId === identifier.trim()
        ) {
          return { ...u };
        }
      }
      return null;
    },
    async findUserByResetToken(tokenHash: string) {
      ensureAvailable();
      const clean = tokenHash.trim();
      if (!clean) return null;
      for (const u of users.values()) {
        if (u.passwordResetToken === clean) return { ...u };
      }
      return null;
    },
    async listUsers() {
      ensureAvailable();
      return Array.from(users.values()).map((u) => ({ ...u }));
    },
    async saveUser(user: PersistentUserRecord) {
      ensureAvailable();
      const existing = users.get(user.userId.trim());
      users.set(user.userId.trim(), { ...(existing || {}), ...user });
    },

    async getSessionByTokenHash(tokenHash: string) {
      ensureAvailable();
      const found = sessions.get(tokenHash.trim());
      if (!found || found.revokedAt || found.expiresAt <= Date.now()) return null;
      return { ...found };
    },
    async saveSession(session: PersistentSessionRecord) {
      ensureAvailable();
      sessions.set(session.tokenHash.trim(), { ...session });
    },
    async revokeSession(tokenHash: string) {
      ensureAvailable();
      const key = tokenHash.trim();
      const existing = sessions.get(key);
      if (existing) {
        sessions.set(key, { ...existing, revokedAt: Date.now() });
      } else {
        sessions.set(key, {
          tokenHash: key,
          userId: '',
          email: '',
          createdAt: Date.now(),
          expiresAt: 0,
          revokedAt: Date.now(),
        });
      }
    },
    async isSessionRevoked(tokenHash: string) {
      ensureAvailable();
      const found = sessions.get(tokenHash.trim());
      return Boolean(found && found.revokedAt);
    },
    async listSessions() {
      ensureAvailable();
      return Array.from(sessions.values()).map((s) => ({ ...s }));
    },

    async getWorkspace(userId: string) {
      ensureAvailable();
      const found = workspaces.get(userId.trim());
      return found ? JSON.parse(JSON.stringify(found)) : null;
    },
    async saveWorkspace(userId: string, data: DatabaseSchema & { updatedAt?: string }) {
      ensureAvailable();
      workspaces.set(userId.trim(), JSON.parse(JSON.stringify({ ...data, updatedAt: data.updatedAt || new Date().toISOString() })));
    },
    async listWorkspaces() {
      ensureAvailable();
      return Array.from(workspaces.entries()).map(([userId, data]) => ({
        userId,
        data: JSON.parse(JSON.stringify(data)),
      }));
    },

    async getWebhookEvent(eventKey: string) {
      ensureAvailable();
      const found = webhookEvents.get(eventKey.trim());
      return found ? { ...found } : null;
    },
    async saveWebhookEvent(record: PersistentWebhookEventRecord) {
      ensureAvailable();
      webhookEvents.set(record.eventKey.trim(), { ...record });
    },
    async getLatestWebhookTimeForResource(provider: 'paypal' | 'razorpay', resourceId: string) {
      ensureAvailable();
      let latest = 0;
      for (const ev of webhookEvents.values()) {
        if (ev.provider === provider && ev.resourceId === resourceId && ev.status === 'processed' && ev.eventTimeMs > latest) {
          latest = ev.eventTimeMs;
        }
      }
      return latest > 0 ? latest : null;
    },
    async listWebhookEvents() {
      ensureAvailable();
      return Array.from(webhookEvents.values()).map((e) => ({ ...e }));
    },

    async getPendingOrder(orderId: string) {
      ensureAvailable();
      const found = pendingOrders.get(orderId.trim());
      return found ? { ...found } : null;
    },
    async savePendingOrder(record: PersistentPendingOrderRecord) {
      ensureAvailable();
      pendingOrders.set(record.orderId.trim(), { ...record });
    },
    async deletePendingOrder(orderId: string) {
      ensureAvailable();
      pendingOrders.delete(orderId.trim());
    },
    async listPendingOrders() {
      ensureAvailable();
      return Array.from(pendingOrders.values()).map((p) => ({ ...p }));
    },

    async getMigrationRecord(migrationId: string) {
      ensureAvailable();
      const found = migrationRecords.get(migrationId.trim());
      return found ? { ...found } : null;
    },
    async saveMigrationRecord(record: PersistentMigrationRecord) {
      ensureAvailable();
      migrationRecords.set(record.migrationId.trim(), { ...record });
    },
    async saveAdminAuditLog(record: PersistentAdminAuditLogRecord) {
      ensureAvailable();
      adminAuditLogs.unshift({ ...record });
    },
    async listAdminAuditLogs(limitCount: number = 100) {
      ensureAvailable();
      return adminAuditLogs.slice(0, Math.max(1, Math.min(limitCount, 500))).map((l) => ({ ...l }));
    },
    async saveSupportRequest(record: PersistentSupportRequestRecord) {
      ensureAvailable();
      supportRequests.set(record.ticketId.trim(), { ...record });
    },
    async getSupportRequest(ticketId: string) {
      ensureAvailable();
      const found = supportRequests.get(ticketId.trim());
      return found ? { ...found } : null;
    },
    async listSupportRequests(limitCount: number = 100) {
      ensureAvailable();
      const sorted = Array.from(supportRequests.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return sorted.slice(0, Math.max(1, Math.min(limitCount, 500))).map((r) => ({ ...r }));
    },
    async saveReconciliationRun(record: PersistentReconciliationRunRecord) {
      ensureAvailable();
      reconciliationRuns.unshift({ ...record });
    },
    async listReconciliationRuns(limitCount: number = 50) {
      ensureAvailable();
      return reconciliationRuns.slice(0, Math.max(1, Math.min(limitCount, 200))).map((r) => ({ ...r }));
    },
  };
}
