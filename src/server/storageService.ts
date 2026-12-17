import fs from 'fs';
import path from 'path';
import type { App as FirebaseAdminApp } from 'firebase-admin/app';
import { getSharedAdminApp, getPlatformStorageBucket, sanitizeDocId } from './firestorePersistence.js';

async function getFirebaseStorageBucket(adminApp: FirebaseAdminApp, bucketName: string) {
  const { getStorage } = await import('firebase-admin/storage');
  return getStorage(adminApp).bucket(bucketName);
}

async function getVercelBlobClient() {
  return import('@vercel/blob');
}

export type StorageBackendType = 'firebase_storage' | 'vercel_blob' | 'local_disk' | 'memory' | 'unconfigured';

export interface StoredFileUploadInput {
  userId: string;
  category: 'materials' | 'audioLectures';
  entityId: string;
  originalFileName: string;
  mimeType: string;
  buffer: Buffer;
}

export interface StoredFileUploadResult {
  ok: boolean;
  backend: StorageBackendType;
  storageKey?: string;
  storagePath?: string;
  storageUrl?: string;
  downloadUrl?: string;
  sizeBytes?: number;
  error?: string;
  code?: string;
}

export interface StoredFileReadResult {
  ok: boolean;
  buffer?: Buffer;
  mimeType?: string;
  redirectUrl?: string;
  error?: string;
}

export interface PersistentStorageAdapter {
  readonly backend: StorageBackendType;
  readonly isPersistentCloud: boolean;
  upload(input: StoredFileUploadInput): Promise<StoredFileUploadResult>;
  read(storageKey: string, fallbackUrl?: string | null): Promise<StoredFileReadResult>;
  remove(storageKey?: string | null, storageUrl?: string | null): Promise<void>;
}

let overrideStorageAdapter: PersistentStorageAdapter | null = null;

export function isServerlessRuntime(): boolean {
  return Boolean(
    process.env.VERCEL ||
      process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.NETLIFY ||
      process.env.NOW_REGION ||
      process.cwd().startsWith('/var/task')
  );
}

export function sanitizeUploadFilename(originalName: string): string {
  const base = path.basename(String(originalName || 'file')).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base.length > 120 ? base.slice(-120) : base || 'upload.bin';
}

export function buildObjectStorageKey(
  userId: string,
  category: 'materials' | 'audioLectures',
  entityId: string,
  originalFileName: string
): string {
  const safeUser = sanitizeDocId(userId || 'unknown');
  const safeEntity = sanitizeDocId(entityId || `${Date.now()}`);
  const safeName = sanitizeUploadFilename(originalFileName);
  return `users/${safeUser}/${category}/${safeEntity}_${safeName}`;
}

export function getStorageCapabilityStatus(): {
  persistentCloudAvailable: boolean;
  primaryBackend: StorageBackendType;
  firebaseStorageConfigured: boolean;
  vercelBlobConfigured: boolean;
  serverless: boolean;
  bucketName: string;
} {
  if (overrideStorageAdapter) {
    return {
      persistentCloudAvailable: overrideStorageAdapter.isPersistentCloud,
      primaryBackend: overrideStorageAdapter.backend,
      firebaseStorageConfigured: overrideStorageAdapter.backend === 'firebase_storage',
      vercelBlobConfigured: overrideStorageAdapter.backend === 'vercel_blob',
      serverless: isServerlessRuntime(),
      bucketName: getPlatformStorageBucket(),
    };
  }

  const adminApp = getSharedAdminApp();
  const firebaseStorageConfigured = Boolean(adminApp && getPlatformStorageBucket());
  const vercelBlobConfigured = Boolean((process.env.BLOB_READ_WRITE_TOKEN || '').trim());
  const serverless = isServerlessRuntime();

  const primaryBackend: StorageBackendType = firebaseStorageConfigured
    ? 'firebase_storage'
    : vercelBlobConfigured
      ? 'vercel_blob'
      : serverless
        ? 'unconfigured'
        : 'local_disk';

  return {
    persistentCloudAvailable: firebaseStorageConfigured || vercelBlobConfigured,
    primaryBackend,
    firebaseStorageConfigured,
    vercelBlobConfigured,
    serverless,
    bucketName: getPlatformStorageBucket(),
  };
}

export function setPersistentStorageAdapter(adapter: PersistentStorageAdapter | null): void {
  overrideStorageAdapter = adapter;
}

function getDefaultStorageAdapter(): PersistentStorageAdapter {
  if (overrideStorageAdapter) return overrideStorageAdapter;

  const adminApp = getSharedAdminApp();
  const bucketName = getPlatformStorageBucket();
  const blobToken = (process.env.BLOB_READ_WRITE_TOKEN || '').trim();
  const serverless = isServerlessRuntime();

  // Priority 1: Firebase Storage (permanent, user-owned bucket paths, zero /var/task writes)
  if (adminApp && bucketName) {
    return {
      backend: 'firebase_storage',
      isPersistentCloud: true,
      async upload(input: StoredFileUploadInput): Promise<StoredFileUploadResult> {
        try {
          const storageKey = buildObjectStorageKey(
            input.userId,
            input.category,
            input.entityId,
            input.originalFileName
          );
          const bucket = await getFirebaseStorageBucket(adminApp, bucketName);
          const fileRef = bucket.file(storageKey);
          await fileRef.save(input.buffer, {
            resumable: false,
            contentType: input.mimeType || 'application/octet-stream',
            metadata: {
              metadata: {
                ownerUserId: input.userId,
                entityId: input.entityId,
                category: input.category,
                originalFileName: input.originalFileName,
              },
            },
          });

          const apiPath =
            input.category === 'materials'
              ? `/api/study-materials/${encodeURIComponent(input.entityId)}/view`
              : `/api/audio-lectures/${encodeURIComponent(input.entityId)}/audio`;
          const apiDownloadPath =
            input.category === 'materials'
              ? `/api/study-materials/${encodeURIComponent(input.entityId)}/download`
              : `/api/audio-lectures/${encodeURIComponent(input.entityId)}/audio`;

          return {
            ok: true,
            backend: 'firebase_storage',
            storageKey,
            storagePath: apiPath,
            storageUrl: apiPath,
            downloadUrl: apiDownloadPath,
            sizeBytes: input.buffer.length,
          };
        } catch (err) {
          // If Firebase Storage fails transiently and Vercel Blob is configured, fail over cleanly
          if (blobToken) {
            try {
              const storageKey = buildObjectStorageKey(
                input.userId,
                input.category,
                input.entityId,
                input.originalFileName
              );
              const { put: putVercelBlob } = await getVercelBlobClient();
              const blob = await putVercelBlob(storageKey, input.buffer, {
                access: 'public',
                contentType: input.mimeType || 'application/octet-stream',
                token: blobToken,
                addRandomSuffix: true,
              });
              return {
                ok: true,
                backend: 'vercel_blob',
                storageKey: blob.pathname,
                storagePath: blob.url,
                storageUrl: blob.url,
                downloadUrl: blob.downloadUrl || blob.url,
                sizeBytes: input.buffer.length,
              };
            } catch (blobErr) {
              return {
                ok: false,
                backend: 'firebase_storage',
                code: 'CLOUD_STORAGE_UPLOAD_FAILED',
                error: (blobErr as Error)?.message || (err as Error)?.message || 'Cloud storage upload failed.',
              };
            }
          }
          return {
            ok: false,
            backend: 'firebase_storage',
            code: 'FIREBASE_STORAGE_UPLOAD_FAILED',
            error: (err as Error)?.message || 'Firebase Storage upload failed.',
          };
        }
      },

      async read(storageKey: string, fallbackUrl?: string | null): Promise<StoredFileReadResult> {
        if (storageKey && !storageKey.startsWith('http')) {
          try {
            const bucket = await getFirebaseStorageBucket(adminApp, bucketName);
            const fileRef = bucket.file(storageKey);
            const [exists] = await fileRef.exists();
            if (exists) {
              const [buffer] = await fileRef.download();
              const [meta] = await fileRef.getMetadata().catch(() => [{} as any]);
              return {
                ok: true,
                buffer,
                mimeType: meta?.contentType || 'application/octet-stream',
              };
            }
          } catch (err) {
            console.warn('[StorageService] Firebase Storage read warning:', (err as Error)?.message);
          }
        }
        if (fallbackUrl && fallbackUrl.startsWith('http')) {
          return { ok: true, redirectUrl: fallbackUrl };
        }
        return { ok: false, error: 'File not found in cloud storage.' };
      },

      async remove(storageKey?: string | null, storageUrl?: string | null): Promise<void> {
        if (storageKey && !storageKey.startsWith('http')) {
          try {
            const bucket = await getFirebaseStorageBucket(adminApp, bucketName);
            await bucket.file(storageKey).delete({ ignoreNotFound: true });
          } catch (err) {
            console.warn('[StorageService] Firebase Storage delete warning:', (err as Error)?.message);
          }
        }
        if (blobToken && storageUrl && storageUrl.startsWith('http')) {
          try {
            const { del: deleteVercelBlob } = await getVercelBlobClient();
            await deleteVercelBlob(storageUrl, { token: blobToken });
          } catch {
            // Non-fatal
          }
        }
      },
    };
  }

  // Priority 2: Vercel Blob
  if (blobToken) {
    return {
      backend: 'vercel_blob',
      isPersistentCloud: true,
      async upload(input: StoredFileUploadInput): Promise<StoredFileUploadResult> {
        try {
          const storageKey = buildObjectStorageKey(
            input.userId,
            input.category,
            input.entityId,
            input.originalFileName
          );
          const { put: putVercelBlob } = await getVercelBlobClient();
          const blob = await putVercelBlob(storageKey, input.buffer, {
            access: 'public',
            contentType: input.mimeType || 'application/octet-stream',
            token: blobToken,
            addRandomSuffix: true,
          });
          return {
            ok: true,
            backend: 'vercel_blob',
            storageKey: blob.pathname,
            storagePath: blob.url,
            storageUrl: blob.url,
            downloadUrl: blob.downloadUrl || blob.url,
            sizeBytes: input.buffer.length,
          };
        } catch (err) {
          return {
            ok: false,
            backend: 'vercel_blob',
            code: 'VERCEL_BLOB_UPLOAD_FAILED',
            error: (err as Error)?.message || 'Vercel Blob upload failed.',
          };
        }
      },

      async read(_storageKey: string, fallbackUrl?: string | null): Promise<StoredFileReadResult> {
        if (fallbackUrl && fallbackUrl.startsWith('http')) {
          return { ok: true, redirectUrl: fallbackUrl };
        }
        return { ok: false, error: 'Blob URL not available.' };
      },

      async remove(_storageKey?: string | null, storageUrl?: string | null): Promise<void> {
        if (storageUrl && storageUrl.startsWith('http')) {
          try {
            const { del: deleteVercelBlob } = await getVercelBlobClient();
            await deleteVercelBlob(storageUrl, { token: blobToken });
          } catch {
            // Non-fatal
          }
        }
      },
    };
  }

  // Priority 3: Serverless with NO persistent object storage configured -> NEVER attempt mkdirSync('/var/task/uploads/materials')!
  if (serverless) {
    return {
      backend: 'unconfigured',
      isPersistentCloud: false,
      async upload(): Promise<StoredFileUploadResult> {
        return {
          ok: false,
          backend: 'unconfigured',
          code: 'PERSISTENT_STORAGE_NOT_CONFIGURED',
          error:
            'Permanent cloud storage (Firebase Storage or Vercel Blob) is not configured in this serverless deployment. Local /var/task disk writes are disabled to prevent data loss.',
        };
      },
      async read(_storageKey: string, fallbackUrl?: string | null): Promise<StoredFileReadResult> {
        if (fallbackUrl && fallbackUrl.startsWith('http')) {
          return { ok: true, redirectUrl: fallbackUrl };
        }
        return { ok: false, error: 'Persistent cloud storage is not configured.' };
      },
      async remove(): Promise<void> {
        // No-op on read-only serverless filesystem
      },
    };
  }

  // Priority 4: Local development disk fallback (strictly non-serverless)
  const localBaseDir = path.join(process.cwd(), 'uploads');
  return {
    backend: 'local_disk',
    isPersistentCloud: false,
    async upload(input: StoredFileUploadInput): Promise<StoredFileUploadResult> {
      try {
        const subDir = input.category === 'materials' ? 'materials' : 'audio_lectures';
        const targetDir = path.join(localBaseDir, subDir);
        if (!fs.existsSync(targetDir)) {
          fs.mkdirSync(targetDir, { recursive: true });
        }
        const safeName = `${sanitizeDocId(input.entityId)}_${sanitizeUploadFilename(input.originalFileName)}`;
        const fullPath = path.join(targetDir, safeName);
        fs.writeFileSync(fullPath, input.buffer);

        const apiPath =
          input.category === 'materials'
            ? `/api/study-materials/${encodeURIComponent(input.entityId)}/view`
            : `/api/audio-lectures/${encodeURIComponent(input.entityId)}/audio`;
        const apiDownloadPath =
          input.category === 'materials'
            ? `/api/study-materials/${encodeURIComponent(input.entityId)}/download`
            : `/api/audio-lectures/${encodeURIComponent(input.entityId)}/audio`;

        return {
          ok: true,
          backend: 'local_disk',
          storageKey: `${subDir}/${safeName}`,
          storagePath: apiPath,
          storageUrl: apiPath,
          downloadUrl: apiDownloadPath,
          sizeBytes: input.buffer.length,
        };
      } catch (err) {
        return {
          ok: false,
          backend: 'local_disk',
          code: 'LOCAL_DISK_UPLOAD_FAILED',
          error: (err as Error)?.message || 'Local storage write failed.',
        };
      }
    },

    async read(storageKey: string, fallbackUrl?: string | null): Promise<StoredFileReadResult> {
      if (fallbackUrl && fallbackUrl.startsWith('http')) {
        return { ok: true, redirectUrl: fallbackUrl };
      }
      if (storageKey) {
        const safeRelative = storageKey.replace(/^\/+/, '').replace(/\.\./g, '');
        const candidatePaths = [
          path.join(localBaseDir, safeRelative),
          path.join(localBaseDir, 'materials', path.basename(safeRelative)),
        ];
        for (const candidate of candidatePaths) {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return { ok: true, buffer: fs.readFileSync(candidate) };
          }
        }
      }
      return { ok: false, error: 'File not found in local storage.' };
    },

    async remove(storageKey?: string | null): Promise<void> {
      if (!storageKey) return;
      const safeRelative = storageKey.replace(/^\/+/, '').replace(/\.\./g, '');
      const candidate = path.join(localBaseDir, safeRelative);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        try {
          fs.unlinkSync(candidate);
        } catch {
          // Non-fatal
        }
      }
    },
  };
}

export async function uploadPersistentFile(input: StoredFileUploadInput): Promise<StoredFileUploadResult> {
  return getDefaultStorageAdapter().upload(input);
}

export async function readPersistentFile(
  storageKey: string,
  fallbackUrl?: string | null
): Promise<StoredFileReadResult> {
  return getDefaultStorageAdapter().read(storageKey, fallbackUrl);
}

export async function deletePersistentFile(
  storageKey?: string | null,
  storageUrl?: string | null
): Promise<void> {
  return getDefaultStorageAdapter().remove(storageKey, storageUrl);
}

export interface MemoryStorageAdapter extends PersistentStorageAdapter {
  files: Map<string, { buffer: Buffer; mimeType: string; ownerUserId: string }>;
}

/**
 * Isolated in-memory cloud storage adapter for automated staging tests.
 */
export function createMemoryStorageAdapter(): MemoryStorageAdapter {
  const files = new Map<string, { buffer: Buffer; mimeType: string; ownerUserId: string }>();

  return {
    backend: 'memory',
    isPersistentCloud: true,
    files,
    async upload(input: StoredFileUploadInput): Promise<StoredFileUploadResult> {
      const storageKey = buildObjectStorageKey(
        input.userId,
        input.category,
        input.entityId,
        input.originalFileName
      );
      files.set(storageKey, {
        buffer: Buffer.from(input.buffer),
        mimeType: input.mimeType || 'application/octet-stream',
        ownerUserId: input.userId,
      });
      const apiPath =
        input.category === 'materials'
          ? `/api/study-materials/${encodeURIComponent(input.entityId)}/view`
          : `/api/audio-lectures/${encodeURIComponent(input.entityId)}/audio`;
      const apiDownloadPath =
        input.category === 'materials'
          ? `/api/study-materials/${encodeURIComponent(input.entityId)}/download`
          : `/api/audio-lectures/${encodeURIComponent(input.entityId)}/audio`;
      return {
        ok: true,
        backend: 'memory',
        storageKey,
        storagePath: apiPath,
        storageUrl: apiPath,
        downloadUrl: apiDownloadPath,
        sizeBytes: input.buffer.length,
      };
    },
    async read(storageKey: string, fallbackUrl?: string | null): Promise<StoredFileReadResult> {
      const found = files.get(storageKey);
      if (found) {
        return { ok: true, buffer: Buffer.from(found.buffer), mimeType: found.mimeType };
      }
      if (fallbackUrl && fallbackUrl.startsWith('http')) {
        return { ok: true, redirectUrl: fallbackUrl };
      }
      return { ok: false, error: 'File not found in memory storage.' };
    },
    async remove(storageKey?: string | null): Promise<void> {
      if (storageKey) files.delete(storageKey);
    },
  };
}
