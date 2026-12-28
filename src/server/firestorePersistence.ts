import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getApps, initializeApp, cert, applicationDefault, type App as FirebaseAdminApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import type { DatabaseSchema, Subscription, UserProfile } from '../types.js';

export function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
}

export interface PersistentUserRecord {
  userId: string;
  username?: string;
  name: string;
  email: string;
  passwordHash?: string;
  googleId?: string;
  authProvider?: 'native' | 'google' | 'firebase';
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

export interface PersistentPairingSessionRecord {
  token: string;
  userId?: string;
  userEmail?: string;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'paired' | 'cancelled' | 'expired';
  deviceName?: string;
  pairedAt?: string;
  deviceToken?: string;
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
  mergeAndSaveWorkspace(
    userId: string,
    incoming: Partial<DatabaseSchema> & { updatedAt?: string },
    options?: { authoritativeSubscription?: Subscription | null }
  ): Promise<DatabaseSchema & { updatedAt?: string }>;
  mutateWorkspaceAtomically<T>(
    userId: string,
    mutator: (
      current: DatabaseSchema & { updatedAt?: string },
      subscriptionDoc: Record<string, any> | null
    ) => Promise<{ state: DatabaseSchema & { updatedAt?: string }; result: T; skipWrite?: boolean }> | { state: DatabaseSchema & { updatedAt?: string }; result: T; skipWrite?: boolean }
  ): Promise<T>;
  listWorkspaces(): Promise<Array<{ userId: string; data: DatabaseSchema & { updatedAt?: string } }>>;

  // Mobile companion pairing sessions (survives Vercel cold starts)
  getPairingSession(token: string): Promise<PersistentPairingSessionRecord | null>;
  savePairingSession(record: PersistentPairingSessionRecord): Promise<void>;
  deletePairingSession(token: string): Promise<void>;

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
const SUBSCRIPTIONS_COLLECTION = 'subscriptions';
const PAIRING_SESSIONS_COLLECTION = 'pairingSessions';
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
let cachedServiceAccountRaw: string | undefined;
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

export function validateServiceAccountConfig(): {
  valid: boolean;
  projectId?: string;
  clientEmail?: string;
  reason?: string;
} {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) {
    return { valid: false, reason: 'FIREBASE_SERVICE_ACCOUNT environment variable is missing.' };
  }
  const parsed = parseServiceAccountEnv();
  if (!parsed) {
    return { valid: false, reason: 'FIREBASE_SERVICE_ACCOUNT is not valid JSON or base64-encoded JSON.' };
  }
  const projectId = typeof parsed.project_id === 'string' ? parsed.project_id.trim() : '';
  const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
  const privateKey = typeof parsed.private_key === 'string' ? parsed.private_key.trim() : '';
  if (!projectId || !clientEmail || !clientEmail.includes('@') || !privateKey.includes('-----BEGIN')) {
    return {
      valid: false,
      reason: 'FIREBASE_SERVICE_ACCOUNT must include valid project_id, client_email, and PEM private_key fields.',
    };
  }
  return { valid: true, projectId, clientEmail };
}

export function getSharedAdminApp(): FirebaseAdminApp | null {
  const currentRaw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (cachedAdminApp !== undefined && cachedServiceAccountRaw === currentRaw) {
    if (cachedAdminApp) return cachedAdminApp;
  }
  if (cachedServiceAccountRaw !== currentRaw) {
    cachedAdminApp = undefined;
    cachedAdminDb = undefined;
  }
  cachedServiceAccountRaw = currentRaw;

  const serviceAccount = parseServiceAccountEnv();
  // If FIREBASE_SERVICE_ACCOUNT is explicitly set but invalid, never silently fall back
  if (currentRaw && !serviceAccount) {
    cachedAdminApp = null;
    return null;
  }

  const validation = currentRaw ? validateServiceAccountConfig() : null;
  if (validation && !validation.valid) {
    console.error('[FirebasePlatform] Invalid FIREBASE_SERVICE_ACCOUNT:', validation.reason);
    cachedAdminApp = null;
    return null;
  }

  const hasAdc = !isProductionRuntime() && Boolean((process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim());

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
  const currentRaw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (cachedAdminDb !== undefined && cachedServiceAccountRaw === currentRaw) {
    if (cachedAdminDb) return cachedAdminDb;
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

export function assertFirestoreProductionConfigured(): {
  projectId: string;
  databaseId: string;
  storageBucket: string;
} {
  if (overridePlatformAdapter?.isConfigured) {
    return {
      projectId: overridePlatformAdapter.projectId,
      databaseId: overridePlatformAdapter.databaseId,
      storageBucket: overridePlatformAdapter.storageBucket,
    };
  }
  const validation = validateServiceAccountConfig();
  if (!validation.valid) {
    throw new Error(`[FATAL STARTUP ERROR] ${validation.reason}`);
  }
  const db = getSharedAdminFirestore();
  if (!db) {
    throw new Error(
      `[FATAL STARTUP ERROR] Cloud Firestore Admin SDK could not initialize for database "${getPlatformDatabaseId()}".`
    );
  }
  return {
    projectId: validation.projectId || getPlatformProjectId(),
    databaseId: getPlatformDatabaseId(),
    storageBucket: getPlatformStorageBucket(),
  };
}

let cachedSecureTokenCerts: { certs: Record<string, string>; expiresAtMs: number } | null = null;

async function fetchFirebaseSecureTokenCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedSecureTokenCerts && now < cachedSecureTokenCerts.expiresAtMs) {
    return cachedSecureTokenCerts.certs;
  }
  const certUrl = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
  const res = await fetch(certUrl);
  if (!res.ok) {
    throw new Error(`Failed to fetch Google securetoken certificates (HTTP ${res.status})`);
  }
  const certs = (await res.json()) as Record<string, string>;
  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Math.max(60, Math.min(Number(maxAgeMatch[1]), 86400)) : 3600;
  cachedSecureTokenCerts = {
    certs,
    expiresAtMs: now + maxAgeSec * 1000,
  };
  return certs;
}

async function verifyFirebaseIdTokenWithPublicCerts(
  token: string,
  expectedProjectId: string
): Promise<{ valid: boolean; uid?: string; email?: string; name?: string; error?: string }> {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) {
    return { valid: false, error: 'Malformed Firebase ID token' };
  }
  const [headerB64, payloadB64, sigB64] = parts;
  let header: any;
  let payload: any;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, error: 'Invalid Firebase ID token encoding' };
  }

  if (header?.alg !== 'RS256' || typeof header?.kid !== 'string' || !header.kid.trim()) {
    return { valid: false, error: 'Unsupported Firebase ID token algorithm or missing key id' };
  }

  const certs = await fetchFirebaseSecureTokenCerts();
  const pem = certs[header.kid];
  if (!pem) {
    return { valid: false, error: 'Unknown Firebase signing key id' };
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const signatureOk = verifier.verify(pem, Buffer.from(sigB64, 'base64url'));
  if (!signatureOk) {
    return { valid: false, error: 'Invalid Firebase ID token signature' };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload?.exp !== 'number' || payload.exp <= nowSec) {
    return { valid: false, error: 'Firebase ID token expired' };
  }
  if (typeof payload?.iat !== 'number' || payload.iat > nowSec + 300) {
    return { valid: false, error: 'Firebase ID token issued in the future' };
  }
  if (typeof payload?.auth_time !== 'number' || payload.auth_time > nowSec + 300) {
    return { valid: false, error: 'Firebase ID token auth_time invalid' };
  }
  if (payload?.aud !== expectedProjectId) {
    return { valid: false, error: 'Firebase ID token audience mismatch' };
  }
  if (payload?.iss !== `https://securetoken.google.com/${expectedProjectId}`) {
    return { valid: false, error: 'Firebase ID token issuer mismatch' };
  }
  if (typeof payload?.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 128) {
    return { valid: false, error: 'Firebase ID token subject missing' };
  }

  return {
    valid: true,
    uid: payload.sub.trim(),
    email: typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : undefined,
    name: typeof payload.name === 'string' ? payload.name.trim() : undefined,
  };
}

/**
 * Cryptographically verifies a Firebase Auth ID token using Firebase Admin Auth
 * (lazy-imported to avoid loading jwks-rsa at serverless startup, with an X.509 RS256 fallback
 * if firebase-admin/auth module loading hits an ESM loader mismatch).
 * Never accepts unverified RS256 payloads.
 */
export async function verifyFirebaseIdTokenWithAdmin(
  token: string
): Promise<{ valid: boolean; uid?: string; email?: string; name?: string; error?: string }> {
  const adminApp = getSharedAdminApp();
  if (!adminApp) {
    return { valid: false, error: 'Firebase Admin Auth not configured' };
  }

  let getAuthFn: ((app?: FirebaseAdminApp) => any) | null = null;
  try {
    const authMod = await import('firebase-admin/auth');
    getAuthFn = authMod.getAuth;
  } catch (importErr: any) {
    const errMsg = String(importErr?.message || importErr || '');
    if (importErr?.code === 'ERR_REQUIRE_ESM' || /ERR_REQUIRE_ESM|ES Module|not supported/i.test(errMsg)) {
      try {
        const expectedProjectId = String((adminApp.options as any)?.projectId || getPlatformProjectId()).trim();
        return await verifyFirebaseIdTokenWithPublicCerts(token, expectedProjectId);
      } catch (fallbackErr: any) {
        return { valid: false, error: fallbackErr?.message || 'Invalid Firebase ID token' };
      }
    }
    return { valid: false, error: errMsg || 'Failed to load Firebase Auth verifier' };
  }

  try {
    const decoded = await getAuthFn(adminApp).verifyIdToken(token, false);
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

export function createDefaultWorkspaceState(userId?: string, userEmail?: string): DatabaseSchema & { updatedAt?: string } {
  return {
    profile: {
      ...(userId ? { userId } : {}),
      name: 'Student',
      email: userEmail || '',
      initials: 'ST',
      language: 'en',
      subscription: {
        subscriptionStatus: 'free',
        plan: null,
        paymentGateway: null,
        transactionId: null,
        purchaseDate: null,
        expiryDate: null,
        billingCountry: 'US',
        paymentProvider: null,
        paymentId: null,
      },
      aiUsage: {
        operationsCount: 0,
        maxMonthlyOperations: 60,
        minutesTranscribed: 0,
        maxMonthlyMinutes: 300,
        periodStart: new Date().toISOString(),
      },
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
}

export function isValidUserAudioLectureRecord(lecture: any): boolean {
  if (!lecture || typeof lecture !== 'object') return false;
  const id = String(lecture.id || '');
  if (id === 'test-lecture-1' || id.startsWith('test-') || id.startsWith('demo-')) {
    return false;
  }
  const title = String(lecture.title || '').trim().toLowerCase();
  const subject = String(lecture.subjectName || '').trim().toLowerCase();
  const section = String(lecture.section || '').trim().toLowerCase();
  if (title === 'introduction to biology' && (subject.includes('biology') || section.includes('cellular respiration'))) {
    return false;
  }
  return true;
}

const PRESERVE_NON_EMPTY_FIELDS = [
  'storageKey',
  'storageUrl',
  'downloadUrl',
  'audioUrl',
  'storagePath',
  'transcript',
  'transcriptGeneratedAt',
  'summary',
  'summaryGeneratedAt',
  'studyNotes',
  'studyNotesGeneratedAt',
  'keyPoints',
  'keyPointsGeneratedAt',
  'extractedText',
  'createdAt',
] as const;

function mergeEntityArrayById<T extends Record<string, any>>(
  existingList: T[] = [],
  incomingList: T[] = [],
  options: { preferTimestamp?: boolean; preserveMediaFields?: boolean } = {}
): T[] {
  const byId = new Map<string, T>();
  for (const item of Array.isArray(existingList) ? existingList : []) {
    if (item && item.id) {
      byId.set(String(item.id), item);
    }
  }

  for (const rawIncoming of Array.isArray(incomingList) ? incomingList : []) {
    if (!rawIncoming || !rawIncoming.id) continue;
    const id = String(rawIncoming.id);
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, stripUndefinedDeep(rawIncoming));
      continue;
    }

    const cleanIncoming = stripUndefinedDeep(rawIncoming);
    let merged: Record<string, any>;
    if (options.preferTimestamp) {
      const existingTs = new Date(existing.updatedAt || 0).getTime();
      const incomingTs = new Date(cleanIncoming.updatedAt || 0).getTime();
      merged =
        Number.isFinite(incomingTs) && (!Number.isFinite(existingTs) || incomingTs >= existingTs)
          ? { ...existing, ...cleanIncoming }
          : { ...cleanIncoming, ...existing };
    } else {
      merged = { ...existing, ...cleanIncoming };
    }

    if (options.preserveMediaFields) {
      for (const field of PRESERVE_NON_EMPTY_FIELDS) {
        if (existing[field] && !merged[field]) {
          merged[field] = existing[field];
        }
      }
    }
    if (existing.userId && !merged.userId) {
      merged.userId = existing.userId;
    }
    byId.set(id, merged as T);
  }

  return Array.from(byId.values());
}

/**
 * Authoritative non-destructive union merge for student workspaces.
 * Guarantees partial updates, empty offline arrays, or stale client state
 * can never overwrite existing study data or elevate/downgrade subscriptions.
 */
export function mergeWorkspaceStateNonDestructive(
  primary: (Partial<DatabaseSchema> & { updatedAt?: string }) | null | undefined,
  secondary: (Partial<DatabaseSchema> & { updatedAt?: string }) | null | undefined,
  options: { authoritativeSubscription?: Subscription | null } = {}
): DatabaseSchema & { updatedAt?: string } {
  const defaults = createDefaultWorkspaceState();
  const basePrimary = primary ? primary : defaults;
  const baseSecondary = secondary ? secondary : null;

  const pProfile: Partial<UserProfile> = basePrimary.profile || {};
  const sProfile: Partial<UserProfile> = baseSecondary?.profile || {};

  const profileName =
    sProfile.name && sProfile.name !== 'Student'
      ? sProfile.name
      : pProfile.name && pProfile.name !== 'Student'
        ? pProfile.name
        : sProfile.name || pProfile.name || 'Student';
  const profileEmail = pProfile.email || sProfile.email || '';
  const profileInitials =
    sProfile.initials && sProfile.initials !== 'ST'
      ? sProfile.initials
      : pProfile.initials || sProfile.initials || 'ST';
  const profileLanguage =
    sProfile.language === 'fr-FR' || pProfile.language === 'fr-FR'
      ? 'fr-FR'
      : sProfile.language || pProfile.language || 'en';

  const authoritativeSub =
    options.authoritativeSubscription !== undefined && options.authoritativeSubscription !== null
      ? options.authoritativeSubscription
      : pProfile.subscription || defaults.profile.subscription;

  return {
    profile: {
      ...defaults.profile,
      ...pProfile,
      ...(sProfile.userId && !pProfile.userId ? { userId: sProfile.userId } : {}),
      ...(sProfile.photoURL && !pProfile.photoURL ? { photoURL: sProfile.photoURL } : {}),
      name: profileName,
      email: profileEmail,
      initials: profileInitials,
      language: profileLanguage,
      aiUsage: pProfile.aiUsage || sProfile.aiUsage || defaults.profile.aiUsage,
      mobileDevice: pProfile.mobileDevice || sProfile.mobileDevice || null,
      subscription: authoritativeSub,
    },
    courses: mergeEntityArrayById(basePrimary.courses, baseSecondary?.courses),
    timetable: mergeEntityArrayById(basePrimary.timetable, baseSecondary?.timetable),
    assignments: mergeEntityArrayById(basePrimary.assignments, baseSecondary?.assignments),
    exams: mergeEntityArrayById(basePrimary.exams, baseSecondary?.exams),
    notes: mergeEntityArrayById(basePrimary.notes, baseSecondary?.notes, { preferTimestamp: true }),
    studySessions: mergeEntityArrayById(basePrimary.studySessions, baseSecondary?.studySessions),
    audioLectures: mergeEntityArrayById(basePrimary.audioLectures, baseSecondary?.audioLectures, {
      preferTimestamp: true,
      preserveMediaFields: true,
    }).filter(isValidUserAudioLectureRecord),
    studyMaterials: mergeEntityArrayById(basePrimary.studyMaterials, baseSecondary?.studyMaterials, {
      preferTimestamp: true,
      preserveMediaFields: true,
    }),
    updatedAt: new Date().toISOString(),
  };
}

function createFirestorePlatformAdapter(): PersistentPlatformAdapter {
  const db = getSharedAdminFirestore();
  const databaseId = getPlatformDatabaseId();
  const projectId = getPlatformProjectId();
  const storageBucket = getPlatformStorageBucket();

  if (!db) {
    const failInProd = () => {
      if (isProductionRuntime()) {
        const err: any = new Error(
          'Cloud Firestore is not configured in production. Refusing silent fallback to temporary storage.'
        );
        err.code = 'PERSISTENT_STORE_NOT_CONFIGURED';
        throw err;
      }
    };
    return {
      isConfigured: false,
      databaseId,
      projectId,
      storageBucket,
      async getUserById() { failInProd(); return null; },
      async findUserByEmail() { failInProd(); return null; },
      async findUserByUsername() { failInProd(); return null; },
      async findUserByResetToken() { failInProd(); return null; },
      async listUsers() { failInProd(); return []; },
      async saveUser() { failInProd(); },
      async getSessionByTokenHash() { failInProd(); return null; },
      async saveSession() { failInProd(); },
      async revokeSession() { failInProd(); },
      async isSessionRevoked() { failInProd(); return false; },
      async listSessions() { failInProd(); return []; },
      async getWorkspace() { failInProd(); return null; },
      async saveWorkspace() { failInProd(); },
      async mergeAndSaveWorkspace(_userId, incoming) {
        failInProd();
        return mergeWorkspaceStateNonDestructive(null, incoming);
      },
      async mutateWorkspaceAtomically(_userId, mutator) {
        failInProd();
        const { result } = await mutator(createDefaultWorkspaceState(), null);
        return result;
      },
      async listWorkspaces() { failInProd(); return []; },
      async getPairingSession() { failInProd(); return null; },
      async savePairingSession() { failInProd(); },
      async deletePairingSession() { failInProd(); },
      async getWebhookEvent() { failInProd(); return null; },
      async saveWebhookEvent() { failInProd(); },
      async getLatestWebhookTimeForResource() { failInProd(); return null; },
      async listWebhookEvents() { failInProd(); return []; },
      async getPendingOrder() { failInProd(); return null; },
      async savePendingOrder() { failInProd(); },
      async deletePendingOrder() { failInProd(); },
      async listPendingOrders() { failInProd(); return []; },
      async getMigrationRecord() { failInProd(); return null; },
      async saveMigrationRecord() { failInProd(); },
      async saveAdminAuditLog() { failInProd(); },
      async listAdminAuditLogs() { failInProd(); return []; },
      async saveSupportRequest() { failInProd(); },
      async getSupportRequest() { failInProd(); return null; },
      async listSupportRequests() { failInProd(); return []; },
      async saveReconciliationRun() { failInProd(); },
      async listReconciliationRuns() { failInProd(); return []; },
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

    async mergeAndSaveWorkspace(
      userId: string,
      incoming: Partial<DatabaseSchema> & { updatedAt?: string },
      options: { authoritativeSubscription?: Subscription | null } = {}
    ) {
      const cleanId = sanitizeDocId(userId);
      const wsRef = db.collection(WORKSPACES_COLLECTION).doc(cleanId);
      const subRef = db.collection(SUBSCRIPTIONS_COLLECTION).doc(cleanId);

      return await db.runTransaction(async (tx) => {
        const [wsSnap, subSnap] = await Promise.all([tx.get(wsRef), tx.get(subRef)]);
        const existing = wsSnap.exists ? (wsSnap.data() as DatabaseSchema & { updatedAt?: string }) : null;

        // Protect authoritative profile.subscription against accidental downgrades
        let safeSub: Subscription | null = options.authoritativeSubscription ?? existing?.profile?.subscription ?? null;
        if (!options.authoritativeSubscription && subSnap.exists) {
          const subDoc = subSnap.data() as Record<string, any> | undefined;
          const existingIsPremium =
            String(existing?.profile?.subscription?.subscriptionStatus || '').toLowerCase() === 'premium' &&
            Boolean(existing?.profile?.subscription?.expiryDate) &&
            new Date(existing!.profile!.subscription!.expiryDate!).getTime() > Date.now();
          if (existingIsPremium) {
            safeSub = existing!.profile!.subscription;
          } else if (subDoc) {
            const docStatus = String(subDoc.subscriptionStatus || '').toLowerCase().trim();
            const docPayStatus = String(subDoc.paymentStatus || '').toUpperCase().trim();
            const docGateway = String(subDoc.paymentGateway || '').toLowerCase().trim();
            const docExpMs = subDoc.expiryDate ? new Date(subDoc.expiryDate).getTime() : NaN;
            const docRef = String(
              subDoc.transactionId ||
                subDoc.captureId ||
                subDoc.orderId ||
                subDoc.paypalSubscriptionId ||
                subDoc.razorpaySubscriptionId ||
                subDoc.microsoftStoreTransactionId ||
                subDoc.microsoftStoreOrderId ||
                subDoc.subscriptionId ||
                ''
            ).trim();
            const docEntitled =
              docGateway !== 'developer_simulation' &&
              docGateway !== 'simulation' &&
              (docStatus === 'active' || docStatus === 'cancelled') &&
              !['REFUNDED', 'PARTIALLY_REFUNDED', 'REVERSED', 'DECLINED', 'VOIDED'].includes(docPayStatus) &&
              docRef.length >= 3 &&
              Number.isFinite(docExpMs) &&
              docExpMs > Date.now();
            if (docEntitled) {
              safeSub = {
                subscriptionRecordId: subDoc.subscriptionRecordId || null,
                subscriptionStatus: 'premium',
                status: docStatus === 'cancelled' ? 'cancelled' : 'active',
                plan: subDoc.plan,
                type: subDoc.plan,
                paymentGateway: subDoc.paymentGateway,
                paymentProvider: subDoc.paymentGateway,
                billingType: subDoc.billingType || (subDoc.paypalSubscriptionId || subDoc.razorpaySubscriptionId ? 'recurring' : 'one_time'),
                providerMode: subDoc.providerMode || null,
                transactionId: subDoc.transactionId || docRef,
                paymentId: subDoc.transactionId || docRef,
                subscriptionId: subDoc.paypalSubscriptionId || subDoc.razorpaySubscriptionId || subDoc.subscriptionId || null,
                paypalSubscriptionId: subDoc.paypalSubscriptionId || null,
                razorpaySubscriptionId: subDoc.razorpaySubscriptionId || null,
                microsoftStoreTransactionId: subDoc.microsoftStoreTransactionId || null,
                microsoftStoreOrderId: subDoc.microsoftStoreOrderId || null,
                orderId: subDoc.orderId || null,
                captureId: subDoc.captureId || null,
                billingPlanId: subDoc.billingPlanId || null,
                payerId: subDoc.payerId || subDoc.providerCustomerId || null,
                payerEmail: subDoc.payerEmail || null,
                grossAmount: typeof subDoc.grossAmount === 'number' ? subDoc.grossAmount : null,
                currency: subDoc.currency || null,
                paymentStatus: subDoc.paymentStatus || null,
                purchaseDate: subDoc.purchaseDate || null,
                startDate: subDoc.startDate || subDoc.purchaseDate || null,
                expiryDate: subDoc.expiryDate,
                nextBillingDate: subDoc.nextBillingDate || null,
                cancelledAt: subDoc.cancelledAt || null,
                billingCountry: subDoc.billingCountry || 'US',
              };
            }
          }
        }

        const merged = mergeWorkspaceStateNonDestructive(existing, incoming, {
          authoritativeSubscription: safeSub,
        });
        if (cleanId && !merged.profile.userId) {
          merged.profile.userId = cleanId;
        }
        tx.set(wsRef, stripUndefinedDeep(merged), { merge: true });
        return merged;
      });
    },

    async mutateWorkspaceAtomically<T>(
      userId: string,
      mutator: (
        current: DatabaseSchema & { updatedAt?: string },
        subscriptionDoc: Record<string, any> | null
      ) =>
        | Promise<{ state: DatabaseSchema & { updatedAt?: string }; result: T; skipWrite?: boolean }>
        | { state: DatabaseSchema & { updatedAt?: string }; result: T; skipWrite?: boolean }
    ): Promise<T> {
      const cleanId = sanitizeDocId(userId);
      const wsRef = db.collection(WORKSPACES_COLLECTION).doc(cleanId);
      const subRef = db.collection(SUBSCRIPTIONS_COLLECTION).doc(cleanId);

      return await db.runTransaction(async (tx) => {
        const [wsSnap, subSnap] = await Promise.all([tx.get(wsRef), tx.get(subRef)]);
        const rawExisting = wsSnap.exists ? (wsSnap.data() as DatabaseSchema & { updatedAt?: string }) : null;
        const normalized = mergeWorkspaceStateNonDestructive(rawExisting, null);
        if (cleanId && !normalized.profile.userId) {
          normalized.profile.userId = cleanId;
        }
        const subDoc = subSnap.exists ? (subSnap.data() as Record<string, any>) : null;
        const outcome = await mutator(normalized, subDoc);
        if (!outcome.skipWrite) {
          const toWrite = stripUndefinedDeep({
            ...outcome.state,
            updatedAt: new Date().toISOString(),
          });
          tx.set(wsRef, toWrite, { merge: true });
        }
        return outcome.result;
      });
    },

    async listWorkspaces() {
      const snap = await db.collection(WORKSPACES_COLLECTION).get();
      return snap.docs.map((d) => ({
        userId: d.id,
        data: d.data() as DatabaseSchema & { updatedAt?: string },
      }));
    },

    async getPairingSession(token: string) {
      const cleanToken = sanitizeDocId(token);
      if (!cleanToken) return null;
      const snap = await db.collection(PAIRING_SESSIONS_COLLECTION).doc(cleanToken).get();
      return snap.exists ? (snap.data() as PersistentPairingSessionRecord) : null;
    },

    async savePairingSession(record: PersistentPairingSessionRecord) {
      const cleanToken = sanitizeDocId(record.token);
      await db.collection(PAIRING_SESSIONS_COLLECTION).doc(cleanToken).set(stripUndefinedDeep(record), { merge: true });
    },

    async deletePairingSession(token: string) {
      const cleanToken = sanitizeDocId(token);
      if (!cleanToken) return;
      await db.collection(PAIRING_SESSIONS_COLLECTION).doc(cleanToken).delete();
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
      // Single-field equality query avoids needing a composite Firestore index across provider + resourceId
      const snap = await db
        .collection(WEBHOOK_EVENTS_COLLECTION)
        .where('resourceId', '==', resourceId)
        .get();
      if (snap.empty) return null;
      let latest = 0;
      for (const docSnap of snap.docs) {
        const data = docSnap.data() as PersistentWebhookEventRecord;
        if (
          data.provider === provider &&
          data.status === 'processed' &&
          typeof data.eventTimeMs === 'number' &&
          data.eventTimeMs > latest
        ) {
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
  pairingSessions: Map<string, PersistentPairingSessionRecord>;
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
  options: {
    databaseId?: string;
    projectId?: string;
    storageBucket?: string;
    sharedSubscriptions?: Map<string, Record<string, any>>;
    sharedWorkspaces?: Map<string, DatabaseSchema & { updatedAt?: string }>;
  } = {}
): MemoryPlatformAdapter {
  const users = new Map<string, PersistentUserRecord>();
  const sessions = new Map<string, PersistentSessionRecord>();
  const workspaces = options.sharedWorkspaces || new Map<string, DatabaseSchema & { updatedAt?: string }>();
  const pairingSessions = new Map<string, PersistentPairingSessionRecord>();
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
    pairingSessions,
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
    async mergeAndSaveWorkspace(
      userId: string,
      incoming: Partial<DatabaseSchema> & { updatedAt?: string },
      mergeOptions: { authoritativeSubscription?: Subscription | null } = {}
    ) {
      ensureAvailable();
      const key = userId.trim();
      const existing = workspaces.get(key) ? JSON.parse(JSON.stringify(workspaces.get(key))) : null;
      const merged = mergeWorkspaceStateNonDestructive(existing, incoming, mergeOptions);
      if (key && !merged.profile.userId) {
        merged.profile.userId = key;
      }
      workspaces.set(key, JSON.parse(JSON.stringify(merged)));
      return merged;
    },
    async mutateWorkspaceAtomically<T>(
      userId: string,
      mutator: (
        current: DatabaseSchema & { updatedAt?: string },
        subscriptionDoc: Record<string, any> | null
      ) =>
        | Promise<{ state: DatabaseSchema & { updatedAt?: string }; result: T; skipWrite?: boolean }>
        | { state: DatabaseSchema & { updatedAt?: string }; result: T; skipWrite?: boolean }
    ): Promise<T> {
      ensureAvailable();
      const key = userId.trim();
      const rawExisting = workspaces.get(key) ? JSON.parse(JSON.stringify(workspaces.get(key))) : null;
      const normalized = mergeWorkspaceStateNonDestructive(rawExisting, null);
      if (key && !normalized.profile.userId) {
        normalized.profile.userId = key;
      }
      const subscriptionDoc = options.sharedSubscriptions?.get(key) || null;
      const outcome = await mutator(normalized, subscriptionDoc);
      if (!outcome.skipWrite) {
        const toWrite = JSON.parse(
          JSON.stringify({
            ...outcome.state,
            updatedAt: new Date().toISOString(),
          })
        );
        workspaces.set(key, toWrite);
      }
      return outcome.result;
    },
    async listWorkspaces() {
      ensureAvailable();
      return Array.from(workspaces.entries()).map(([userId, data]) => ({
        userId,
        data: JSON.parse(JSON.stringify(data)),
      }));
    },

    async getPairingSession(token: string) {
      ensureAvailable();
      const found = pairingSessions.get(token.trim());
      return found ? { ...found } : null;
    },
    async savePairingSession(record: PersistentPairingSessionRecord) {
      ensureAvailable();
      pairingSessions.set(record.token.trim(), { ...record });
    },
    async deletePairingSession(token: string) {
      ensureAvailable();
      pairingSessions.delete(token.trim());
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
