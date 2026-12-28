import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { DatabaseSchema } from '../types.js';
import type {
  PersistentMigrationRecord,
  PersistentPendingOrderRecord,
  PersistentPlatformAdapter,
  PersistentSessionRecord,
  PersistentUserRecord,
  PersistentWebhookEventRecord,
} from './firestorePersistence.js';
import {
  isSimulatedRecord,
  toClientSubscription,
  type CanonicalSubscriptionRecord,
  type PaymentTransactionLockRecord,
  type PersistentSubscriptionAdapter,
} from './subscriptionStore.js';

export interface LocalInventorySummary {
  baseDir: string;
  generatedAt: string;
  usersCount: number;
  sessionsCount: number;
  subscriptionsLedgerCount: number;
  realSubscriptionsCount: number;
  simulatedSubscriptionsCount: number;
  workspaceFilesCount: number;
  realUserWorkspaceFilesCount: number;
  guestWorkspaceFilesCount: number;
  pendingOrdersCount: number;
  backupDirectories: string[];
  fileChecksums: Record<string, string>;
}

export interface BackupSnapshot {
  snapshotId: string;
  createdAt: string;
  databaseId: string;
  projectId: string;
  counts: {
    users: number;
    sessions: number;
    workspaces: number;
    subscriptions: number;
    transactions: number;
    webhookEvents: number;
    pendingOrders: number;
  };
  checksum: string;
  data: {
    users: PersistentUserRecord[];
    sessions: PersistentSessionRecord[];
    workspaces: Array<{ userId: string; data: DatabaseSchema & { updatedAt?: string } }>;
    subscriptions: CanonicalSubscriptionRecord[];
    transactions: PaymentTransactionLockRecord[];
    webhookEvents: PersistentWebhookEventRecord[];
    pendingOrders: PersistentPendingOrderRecord[];
  };
}

export interface StagingRestoreVerificationResult {
  ok: boolean;
  verifiedCounts: BackupSnapshot['counts'];
  expectedCounts: BackupSnapshot['counts'];
  checksumMatches: boolean;
  ownershipPreserved: boolean;
  mismatches: string[];
}

export interface MigrationSourcePayload {
  users: PersistentUserRecord[];
  workspaces: Array<{ userId: string; data: DatabaseSchema & { updatedAt?: string } }>;
  subscriptions: CanonicalSubscriptionRecord[];
}

export interface SafeMigrationResult {
  ok: boolean;
  migrationId: string;
  dryRun: boolean;
  record: PersistentMigrationRecord;
  planSummary: string[];
}

function sha256Json(obj: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

function mergeByIdNonDestructive<T extends { id?: string; updatedAt?: string }>(
  existing: T[] = [],
  incoming: T[] = []
): T[] {
  const byId = new Map<string, T>();
  for (const item of existing) {
    const key = item?.id || sha256Json(item);
    byId.set(key, item);
  }
  for (const item of incoming) {
    const key = item?.id || sha256Json(item);
    const current = byId.get(key);
    if (!current) {
      byId.set(key, item);
      continue;
    }
    const existingUpdated = current.updatedAt ? new Date(current.updatedAt).getTime() : 0;
    const incomingUpdated = item.updatedAt ? new Date(item.updatedAt).getTime() : 0;
    // Never overwrite a newer record with an older record
    if (Number.isFinite(incomingUpdated) && incomingUpdated > existingUpdated) {
      byId.set(key, { ...current, ...item });
    }
  }
  return Array.from(byId.values());
}

/**
 * Non-destructive Phase Zero read-only inventory of local workspace files.
 * Never prints or exposes passwords or secrets.
 */
export function createLocalInventoryReport(baseDir: string = process.cwd()): LocalInventorySummary {
  const fileChecksums: Record<string, string> = {};
  const hashFile = (filename: string) => {
    const full = path.join(baseDir, filename);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      fileChecksums[filename] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };

  let usersCount = 0;
  let sessionsCount = 0;
  let subscriptionsLedgerCount = 0;
  let realSubscriptionsCount = 0;
  let simulatedSubscriptionsCount = 0;
  let pendingOrdersCount = 0;

  try {
    hashFile('users_db.json');
    const p = path.join(baseDir, 'users_db.json');
    if (fs.existsSync(p)) {
      const arr = JSON.parse(fs.readFileSync(p, 'utf-8'));
      if (Array.isArray(arr)) usersCount = arr.length;
    }
  } catch {}

  try {
    hashFile('sessions_db.json');
    const p = path.join(baseDir, 'sessions_db.json');
    if (fs.existsSync(p)) {
      const arr = JSON.parse(fs.readFileSync(p, 'utf-8'));
      if (Array.isArray(arr)) sessionsCount = arr.length;
    }
  } catch {}

  try {
    hashFile('subscriptions_ledger.json');
    const p = path.join(baseDir, 'subscriptions_ledger.json');
    if (fs.existsSync(p)) {
      const arr = JSON.parse(fs.readFileSync(p, 'utf-8'));
      if (Array.isArray(arr)) {
        subscriptionsLedgerCount = arr.length;
        for (const item of arr) {
          if (isSimulatedRecord(item)) simulatedSubscriptionsCount += 1;
          else realSubscriptionsCount += 1;
        }
      }
    }
  } catch {}

  try {
    hashFile('pending_orders.json');
    const p = path.join(baseDir, 'pending_orders.json');
    if (fs.existsSync(p)) {
      const obj = JSON.parse(fs.readFileSync(p, 'utf-8'));
      if (obj && typeof obj === 'object') pendingOrdersCount = Object.keys(obj).length;
    }
  } catch {}

  const entries = fs.existsSync(baseDir) ? fs.readdirSync(baseDir) : [];
  const workspaceFiles = entries.filter(
    (f) => f.startsWith('server_db_') && f.endsWith('.json') && !f.endsWith('_backup.json')
  );
  const guestWorkspaceFiles = workspaceFiles.filter(
    (f) => f.startsWith('server_db_anon_') || f.startsWith('server_db_default')
  );

  const backupDirPath = path.join(baseDir, 'repair_backups');
  const backupDirectories = fs.existsSync(backupDirPath) ? fs.readdirSync(backupDirPath) : [];

  return {
    baseDir,
    generatedAt: new Date().toISOString(),
    usersCount,
    sessionsCount,
    subscriptionsLedgerCount,
    realSubscriptionsCount,
    simulatedSubscriptionsCount,
    workspaceFilesCount: workspaceFiles.length,
    realUserWorkspaceFilesCount: workspaceFiles.length - guestWorkspaceFiles.length,
    guestWorkspaceFilesCount: guestWorkspaceFiles.length,
    pendingOrdersCount,
    backupDirectories,
    fileChecksums,
  };
}

/**
 * Exports a full, checksum-verified point-in-time backup snapshot from persistent platform + subscription stores.
 */
export async function exportBackupSnapshot(
  platformAdapter: PersistentPlatformAdapter,
  subscriptions: CanonicalSubscriptionRecord[] = [],
  transactions: PaymentTransactionLockRecord[] = []
): Promise<BackupSnapshot> {
  const [users, sessions, workspaces, webhookEvents, pendingOrders] = await Promise.all([
    platformAdapter.listUsers(),
    platformAdapter.listSessions(),
    platformAdapter.listWorkspaces(),
    platformAdapter.listWebhookEvents(),
    platformAdapter.listPendingOrders(),
  ]);

  const data = {
    users: [...users].sort((a, b) => a.userId.localeCompare(b.userId)),
    sessions: [...sessions].sort((a, b) => a.tokenHash.localeCompare(b.tokenHash)),
    workspaces: [...workspaces].sort((a, b) => a.userId.localeCompare(b.userId)),
    subscriptions: [...subscriptions].sort((a, b) => a.userId.localeCompare(b.userId)),
    transactions: [...transactions].sort((a, b) => a.transactionId.localeCompare(b.transactionId)),
    webhookEvents: [...webhookEvents].sort((a, b) => a.eventKey.localeCompare(b.eventKey)),
    pendingOrders: [...pendingOrders].sort((a, b) => a.orderId.localeCompare(b.orderId)),
  };

  const counts = {
    users: data.users.length,
    sessions: data.sessions.length,
    workspaces: data.workspaces.length,
    subscriptions: data.subscriptions.length,
    transactions: data.transactions.length,
    webhookEvents: data.webhookEvents.length,
    pendingOrders: data.pendingOrders.length,
  };

  return {
    snapshotId: `snap_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    createdAt: new Date().toISOString(),
    databaseId: platformAdapter.databaseId,
    projectId: platformAdapter.projectId,
    counts,
    checksum: sha256Json(data),
    data,
  };
}

/**
 * Restores a backup snapshot into an isolated staging environment and verifies 100% count,
 * ownership, and checksum integrity before authorizing any production migration or deployment.
 */
export async function verifyRestoreIntoStaging(
  snapshot: BackupSnapshot,
  stagingPlatform: PersistentPlatformAdapter,
  stagingSubscription: PersistentSubscriptionAdapter
): Promise<StagingRestoreVerificationResult> {
  const mismatches: string[] = [];

  for (const user of snapshot.data.users) {
    await stagingPlatform.saveUser(user);
  }
  for (const session of snapshot.data.sessions) {
    await stagingPlatform.saveSession(session);
  }
  for (const ws of snapshot.data.workspaces) {
    await stagingPlatform.saveWorkspace(ws.userId, ws.data);
  }
  for (const ev of snapshot.data.webhookEvents) {
    await stagingPlatform.saveWebhookEvent(ev);
  }
  for (const po of snapshot.data.pendingOrders) {
    await stagingPlatform.savePendingOrder(po);
  }
  for (const sub of snapshot.data.subscriptions) {
    await stagingSubscription.saveSubscription(sub);
  }
  for (const tx of snapshot.data.transactions) {
    await stagingSubscription.saveTransactionLock(tx);
  }

  const restoredUsers = (await stagingPlatform.listUsers()).sort((a, b) => a.userId.localeCompare(b.userId));
  const restoredSessions = (await stagingPlatform.listSessions()).sort((a, b) =>
    a.tokenHash.localeCompare(b.tokenHash)
  );
  const restoredWorkspaces = (await stagingPlatform.listWorkspaces()).sort((a, b) =>
    a.userId.localeCompare(b.userId)
  );
  const restoredWebhooks = (await stagingPlatform.listWebhookEvents()).sort((a, b) =>
    a.eventKey.localeCompare(b.eventKey)
  );
  const restoredPending = (await stagingPlatform.listPendingOrders()).sort((a, b) =>
    a.orderId.localeCompare(b.orderId)
  );

  let ownershipPreserved = true;
  const restoredSubs: CanonicalSubscriptionRecord[] = [];
  for (const expectedSub of snapshot.data.subscriptions) {
    const actualSub = await stagingSubscription.getSubscriptionByUserId(expectedSub.userId);
    if (!actualSub) {
      ownershipPreserved = false;
      mismatches.push(`Missing restored subscription for userId=${expectedSub.userId}`);
    } else {
      if (actualSub.userId !== expectedSub.userId || actualSub.transactionId !== expectedSub.transactionId) {
        ownershipPreserved = false;
        mismatches.push(`Subscription ownership mismatch for userId=${expectedSub.userId}`);
      }
      restoredSubs.push(actualSub);
    }
  }

  const restoredTxs: PaymentTransactionLockRecord[] = [];
  for (const expectedTx of snapshot.data.transactions) {
    const actualTx = await stagingSubscription.findTransactionLock(expectedTx.transactionId);
    if (!actualTx) {
      ownershipPreserved = false;
      mismatches.push(`Missing restored transaction lock ${expectedTx.transactionId}`);
    } else {
      if (actualTx.userId !== expectedTx.userId) {
        ownershipPreserved = false;
        mismatches.push(`Transaction lock ownership mismatch for ${expectedTx.transactionId}`);
      }
      restoredTxs.push(actualTx);
    }
  }

  const verifiedCounts = {
    users: restoredUsers.length,
    sessions: restoredSessions.length,
    workspaces: restoredWorkspaces.length,
    subscriptions: restoredSubs.length,
    transactions: restoredTxs.length,
    webhookEvents: restoredWebhooks.length,
    pendingOrders: restoredPending.length,
  };

  for (const key of Object.keys(snapshot.counts) as Array<keyof BackupSnapshot['counts']>) {
    if (verifiedCounts[key] !== snapshot.counts[key]) {
      mismatches.push(`Count mismatch for ${key}: expected ${snapshot.counts[key]}, got ${verifiedCounts[key]}`);
    }
  }

  const restoredChecksum = sha256Json({
    users: restoredUsers,
    sessions: restoredSessions,
    workspaces: restoredWorkspaces,
    subscriptions: restoredSubs.sort((a, b) => a.userId.localeCompare(b.userId)),
    transactions: restoredTxs.sort((a, b) => a.transactionId.localeCompare(b.transactionId)),
    webhookEvents: restoredWebhooks,
    pendingOrders: restoredPending,
  });
  const checksumMatches = restoredChecksum === snapshot.checksum;
  if (!checksumMatches) {
    mismatches.push('Restored dataset SHA-256 checksum does not match source snapshot.');
  }

  return {
    ok: mismatches.length === 0 && checksumMatches && ownershipPreserved,
    verifiedCounts,
    expectedCounts: snapshot.counts,
    checksumMatches,
    ownershipPreserved,
    mismatches,
  };
}

/**
 * Idempotent, non-destructive migration engine with Dry-Run support.
 * - Preserves original permanent userIds and bcrypt password hashes.
 * - Never merges different users' accounts or study records.
 * - Never overwrites newer records with older records.
 * - Rejects simulated/developer_simulation subscriptions.
 * - Persists retryable migration progress in `migrationRecords/{migrationId}`.
 */
export async function runSafeMigration(
  source: MigrationSourcePayload,
  targetPlatform: PersistentPlatformAdapter,
  targetSubscription: PersistentSubscriptionAdapter,
  options: { dryRun: boolean; migrationId?: string } = { dryRun: true }
): Promise<SafeMigrationResult> {
  const migrationId =
    options.migrationId || `mig_${options.dryRun ? 'dry' : 'live'}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const planSummary: string[] = [];
  const record: PersistentMigrationRecord = {
    migrationId,
    mode: options.dryRun ? 'dry_run' : 'live',
    status: 'running',
    startedAt: new Date().toISOString(),
    completedAt: null,
    counts: {
      usersProcessed: 0,
      usersCreated: 0,
      usersUpdated: 0,
      workspacesProcessed: 0,
      subscriptionsProcessed: 0,
      subscriptionsSkippedSimulated: 0,
      errorsCount: 0,
    },
    errors: [],
    checksum: sha256Json(source),
  };

  if (!options.dryRun) {
    await targetPlatform.saveMigrationRecord(record);
  }

  try {
    // 1. Migrate users (preserving exact userId and passwordHash; never overwriting newer updatedAt)
    for (const srcUser of source.users) {
      if (!srcUser?.userId) continue;
      record.counts.usersProcessed += 1;
      const existing = await targetPlatform.getUserById(srcUser.userId);
      if (!existing) {
        record.counts.usersCreated += 1;
        planSummary.push(`[CREATE user] ${srcUser.userId}`);
        if (!options.dryRun) {
          await targetPlatform.saveUser(srcUser);
        }
      } else {
        const existingTs = new Date(existing.updatedAt || 0).getTime();
        const incomingTs = new Date(srcUser.updatedAt || 0).getTime();
        const mergedUser: PersistentUserRecord = {
          ...srcUser,
          ...existing,
          // Preserve existing passwordHash if present; adopt incoming only if missing
          passwordHash: existing.passwordHash || srcUser.passwordHash,
          updatedAt:
            Number.isFinite(incomingTs) && incomingTs > existingTs
              ? srcUser.updatedAt
              : existing.updatedAt || srcUser.updatedAt,
        };
        record.counts.usersUpdated += 1;
        planSummary.push(`[MERGE user] ${srcUser.userId}`);
        if (!options.dryRun) {
          await targetPlatform.saveUser(mergedUser);
        }
      }
    }

    // 2. Migrate workspaces (non-destructive merge by entity ID; never cross-user merge)
    for (const ws of source.workspaces) {
      if (!ws?.userId || !ws?.data) continue;
      record.counts.workspacesProcessed += 1;
      const existingWs = await targetPlatform.getWorkspace(ws.userId);
      const mergedWorkspace: DatabaseSchema & { updatedAt?: string } = existingWs
        ? {
            profile: {
              ...ws.data.profile,
              ...existingWs.profile,
              userId: ws.userId,
            },
            courses: mergeByIdNonDestructive(existingWs.courses, ws.data.courses),
            timetable: mergeByIdNonDestructive(existingWs.timetable, ws.data.timetable),
            assignments: mergeByIdNonDestructive(existingWs.assignments, ws.data.assignments),
            exams: mergeByIdNonDestructive(existingWs.exams, ws.data.exams),
            notes: mergeByIdNonDestructive(existingWs.notes, ws.data.notes),
            studySessions: mergeByIdNonDestructive(existingWs.studySessions, ws.data.studySessions),
            audioLectures: mergeByIdNonDestructive(existingWs.audioLectures, ws.data.audioLectures),
            studyMaterials: mergeByIdNonDestructive(existingWs.studyMaterials, ws.data.studyMaterials),
            updatedAt: new Date().toISOString(),
          }
        : {
            ...ws.data,
            profile: { ...(ws.data.profile || ({} as any)), userId: ws.userId },
            courses: Array.isArray(ws.data.courses) ? ws.data.courses : [],
            timetable: Array.isArray(ws.data.timetable) ? ws.data.timetable : [],
            assignments: Array.isArray(ws.data.assignments) ? ws.data.assignments : [],
            exams: Array.isArray(ws.data.exams) ? ws.data.exams : [],
            notes: Array.isArray(ws.data.notes) ? ws.data.notes : [],
            studySessions: Array.isArray(ws.data.studySessions) ? ws.data.studySessions : [],
            audioLectures: Array.isArray(ws.data.audioLectures) ? ws.data.audioLectures : [],
            studyMaterials: Array.isArray(ws.data.studyMaterials) ? ws.data.studyMaterials : [],
            updatedAt: ws.data.updatedAt || new Date().toISOString(),
          };

      planSummary.push(`[MIGRATE workspace] ${ws.userId} (courses=${mergedWorkspace.courses.length}, notes=${mergedWorkspace.notes.length})`);
      if (!options.dryRun) {
        if (typeof targetPlatform.mergeAndSaveWorkspace === 'function') {
          await targetPlatform.mergeAndSaveWorkspace(ws.userId, mergedWorkspace, {
            authoritativeSubscription: mergedWorkspace.profile?.subscription || null,
          });
        } else {
          await targetPlatform.saveWorkspace(ws.userId, mergedWorkspace);
        }
      }
    }

    // 3. Migrate verified paid subscriptions (strictly rejecting simulated records & cross-user ownership hijacks)
    for (const sub of source.subscriptions) {
      if (!sub) continue;
      if (isSimulatedRecord(sub)) {
        record.counts.subscriptionsSkippedSimulated += 1;
        planSummary.push(`[SKIP simulated subscription] ${sub.transactionId || 'unknown'}`);
        continue;
      }
      if (!sub.userId || !sub.transactionId) continue;

      const existingLock = await targetSubscription.findTransactionLock(sub.transactionId);
      if (existingLock && existingLock.userId && existingLock.userId !== sub.userId) {
        record.counts.errorsCount += 1;
        record.errors.push(
          `Skipped transaction ${sub.transactionId}: already owned by ${existingLock.userId}, refused reassign to ${sub.userId}`
        );
        continue;
      }

      const existingSub = await targetSubscription.getSubscriptionByUserId(sub.userId);
      const existingUpdated = existingSub?.updatedAt ? new Date(existingSub.updatedAt).getTime() : 0;
      const incomingUpdated = sub.updatedAt ? new Date(sub.updatedAt).getTime() : 0;
      if (existingSub && Number.isFinite(existingUpdated) && existingUpdated > incomingUpdated) {
        planSummary.push(`[KEEP newer subscription] ${sub.userId}`);
        record.counts.subscriptionsProcessed += 1;
        continue;
      }

      record.counts.subscriptionsProcessed += 1;
      planSummary.push(`[MIGRATE subscription] ${sub.userId} (${sub.paymentGateway}/${sub.plan})`);
      if (!options.dryRun) {
        const nowIso = new Date().toISOString();
        const lockRecord = {
          transactionId: sub.transactionId,
          subscriptionRecordId: sub.subscriptionRecordId,
          orderId: sub.orderId || null,
          captureId: sub.captureId || null,
          paypalSubscriptionId: sub.paypalSubscriptionId || null,
          razorpaySubscriptionId: sub.razorpaySubscriptionId || null,
          microsoftStoreTransactionId: sub.microsoftStoreTransactionId || null,
          microsoftStoreOrderId: sub.microsoftStoreOrderId || null,
          subscriptionId: sub.paypalSubscriptionId || sub.razorpaySubscriptionId || sub.subscriptionId || null,
          userId: sub.userId,
          userEmail: sub.userEmail || null,
          providerCustomerId: sub.providerCustomerId || null,
          payerId: sub.payerId || null,
          payerEmail: sub.payerEmail || null,
          paymentGateway: sub.paymentGateway,
          providerMode: sub.providerMode || null,
          plan: sub.plan,
          grossAmount: sub.grossAmount ?? null,
          currency: sub.currency || null,
          paymentStatus: sub.paymentStatus || null,
          refundStatus: sub.refundStatus || 'none',
          subscriptionStatus: sub.subscriptionStatus,
          entitlementStatus: sub.entitlementStatus,
          purchaseDate: sub.purchaseDate,
          expiryDate: sub.expiryDate,
          linkedAt: existingLock?.linkedAt || nowIso,
          updatedAt: nowIso,
        };
        const clientSub = toClientSubscription(sub);
        const candidateIds = Array.from(
          new Set(
            [
              sub.transactionId,
              sub.captureId,
              sub.orderId,
              sub.paypalSubscriptionId,
              sub.razorpaySubscriptionId,
              sub.microsoftStoreTransactionId,
              sub.microsoftStoreOrderId,
              sub.subscriptionId,
            ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          )
        );
        if (typeof targetSubscription.saveEntitlementAtomically === 'function') {
          const atomicRes = await targetSubscription.saveEntitlementAtomically(
            lockRecord,
            sub,
            clientSub,
            candidateIds
          );
          if (!atomicRes.committed) {
            record.counts.errorsCount += 1;
            record.errors.push(
              `Skipped transaction ${sub.transactionId}: already owned by ${atomicRes.conflictOwnerUserId}, refused reassign to ${sub.userId}`
            );
            continue;
          }
        } else {
          await targetSubscription.saveSubscription(sub);
          await targetSubscription.saveTransactionLock(lockRecord);
          await targetSubscription.mergeWorkspaceSubscription(sub.userId, clientSub);
        }
      }
    }

    record.status = 'completed';
    record.completedAt = new Date().toISOString();
    if (!options.dryRun) {
      await targetPlatform.saveMigrationRecord(record);
    }

    return {
      ok: record.counts.errorsCount === 0,
      migrationId,
      dryRun: options.dryRun,
      record,
      planSummary,
    };
  } catch (err) {
    record.status = 'failed';
    record.counts.errorsCount += 1;
    record.errors.push((err as Error)?.message || 'Migration failed');
    record.completedAt = new Date().toISOString();
    if (!options.dryRun) {
      await targetPlatform.saveMigrationRecord(record).catch(() => {});
    }
    return {
      ok: false,
      migrationId,
      dryRun: options.dryRun,
      record,
      planSummary,
    };
  }
}
