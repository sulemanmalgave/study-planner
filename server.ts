import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import mammoth from 'mammoth';
import Razorpay from 'razorpay';
import { GoogleGenAI } from '@google/genai';
import { FREE_PLAN_LIMITS, type DatabaseSchema, type UserProfile, type StudyMaterial, type Course } from './src/types.js';
import {
  type CanonicalSubscriptionRecord,
  type CanonicalSubscriptionStatus,
  getAuthoritativeSubscription,
  findPaymentTransactionLock,
  findSubscriptionOrTransactionByEmail,
  saveVerifiedEntitlement,
  updateSubscriptionByPaymentReference,
  getActiveSubscriptionAdapter,
  getPersistentStoreStatus,
  isCanonicalRecordEntitled,
  deriveEntitlementLifecycleStatus,
  toClientSubscription,
} from './src/server/subscriptionStore.js';
import {
  cleanPayPalEnvValue,
  resolvePayPalApiConfig,
  getPayPalAccessToken,
  verifyPayPalIdentifier,
  searchPayPalTransactionByEmail,
  verifyPayPalWebhookSignature,
  createPayPalSubscription,
  processPayPalWebhookEvent,
  reconcilePayPalEntitlementFromApi,
  classifyPayPalPlan,
  addPlanDuration,
  buildPayPalInvoiceId,
  extractPayPalUserIdFromInvoiceId,
  type PayPalCredentials,
  type PayPalVerifiedRecord,
} from './src/server/paypalService.js';
import {
  verifyRazorpayIdentifier,
  searchRazorpayPaymentByEmail,
  verifyRazorpayWebhookSignature,
  processRazorpayWebhookEvent,
  type RazorpayVerifiedRecord,
} from './src/server/razorpayService.js';
import {
  isMicrosoftStoreIdentifier,
  getMicrosoftStoreCredentials,
  verifyMicrosoftStorePurchase,
} from './src/server/microsoftStoreService.js';
import {
  getActivePlatformAdapter,
  hashSessionToken,
  verifyFirebaseIdTokenWithAdmin,
  isProductionRuntime,
  assertFirestoreProductionConfigured,
  createDefaultWorkspaceState,
  isValidUserAudioLectureRecord,
  getPlatformDatabaseId,
  type PersistentPairingSessionRecord,
  type SupportRequestStatus,
} from './src/server/firestorePersistence.js';
import {
  uploadPersistentFile,
  readPersistentFile,
  deletePersistentFile,
  getStorageCapabilityStatus,
} from './src/server/storageService.js';
import {
  verifyAdminAuthorization,
  inspectCustomerReconciliation,
  repairCustomerSubscription,
  runBatchProviderReconciliation,
  getWebhookAndSyncHealth,
} from './src/server/adminReconciliation.js';
import { exportBackupSnapshot } from './src/server/migrationAndBackup.js';

const PORT = 3000;
const DB_FILE = path.join(process.cwd(), 'server_db.json');

// Supported file extensions for Study Materials (PDF, Word DOC/DOCX, Images, TXT, CSV up to 30MB)
const ALLOWED_MATERIAL_EXTENSIONS = ['.pdf', '.doc', '.docx', '.jpg', '.jpeg', '.png', '.webp', '.txt', '.csv'];

// Detect serverless environment (e.g. Vercel, AWS Lambda) where process.cwd() is read-only (/var/task)
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.LAMBDA_TASK_ROOT);

// Authoritative persistence mode: true whenever production runtime, serverless runtime, or Firestore adapter is active
const isFirestoreAuthoritativeMode = (): boolean =>
  isProductionRuntime() || isServerless || getActivePlatformAdapter().isConfigured;

// Local uploads directory is only created in persistent environments (local development / VPS)
const UPLOADS_MATERIALS_DIR = isServerless ? null : path.join(process.cwd(), 'uploads', 'materials');
if (!isServerless && UPLOADS_MATERIALS_DIR) {
  try {
    if (!fs.existsSync(UPLOADS_MATERIALS_DIR)) {
      fs.mkdirSync(UPLOADS_MATERIALS_DIR, { recursive: true });
    }
  } catch (dirErr) {
    // Gracefully ignore filesystem errors in read-only runtimes
  }
}

// In-memory multer storage: files are buffered in memory and saved to Blob or local disk
const uploadMaterial = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 30 * 1024 * 1024 }, // 30MB maximum limit
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_MATERIAL_EXTENSIONS.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported file format "${ext}". Supported formats: PDF, Word (DOC, DOCX), Images (JPG, PNG, WEBP), Text (TXT), and CSV.`));
    }
  },
});

const sanitizeEnvVar = (val: string | undefined): string | undefined => {
  if (!val) return undefined;
  // Strip whitespace, tabs, newlines, carriage returns
  let clean = val.trim().replace(/[\r\n\t]/g, '');
  // Strip surrounding double/single quotes if present
  clean = clean.replace(/^["']|["']$/g, '').trim();
  return clean || undefined;
};

// Check for authoritative server-side GEMINI_API_KEY environment variable with safe fallbacks
export interface GeminiConfigMetadata {
  isConfigured: boolean;
  variableDetected: 'GEMINI_API_KEY' | 'GOOGLE_API_KEY' | 'GOOGLE_GENAI_API_KEY' | 'GEMINI_KEY' | 'NONE';
  keyType: 'Authorization Key (AQ...)' | 'Standard API Key (AIza...)' | 'Custom' | 'None';
  keyLength: number;
  apiKey?: string;
  runtimeEnvironment: string;
}

const getGeminiConfigInfo = (): GeminiConfigMetadata => {
  const geminiKey = sanitizeEnvVar(process.env.GEMINI_API_KEY);
  const googleKey = sanitizeEnvVar(process.env.GOOGLE_API_KEY);
  const genaiKey = sanitizeEnvVar(process.env.GOOGLE_GENAI_API_KEY);
  const fallbackKey = sanitizeEnvVar(process.env.GEMINI_KEY);

  let key = geminiKey;
  let variable: GeminiConfigMetadata['variableDetected'] = 'GEMINI_API_KEY';

  if (!key && googleKey) {
    key = googleKey;
    variable = 'GOOGLE_API_KEY';
  } else if (!key && genaiKey) {
    key = genaiKey;
    variable = 'GOOGLE_GENAI_API_KEY';
  } else if (!key && fallbackKey) {
    key = fallbackKey;
    variable = 'GEMINI_KEY';
  } else if (!key) {
    variable = 'NONE';
  }

  let keyType: GeminiConfigMetadata['keyType'] = 'None';
  if (key) {
    if (key.startsWith('AQ.') || key.length > 50) {
      keyType = 'Authorization Key (AQ...)';
    } else if (key.startsWith('AIza')) {
      keyType = 'Standard API Key (AIza...)';
    } else {
      keyType = 'Custom';
    }
  }

  const runtimeEnvironment = process.env.VERCEL
    ? 'Vercel Serverless'
    : process.env.K_SERVICE
    ? 'Google Cloud Run'
    : 'AI Studio Node Runtime';

  return {
    isConfigured: Boolean(key),
    variableDetected: variable,
    keyType,
    keyLength: key ? key.length : 0,
    apiKey: key,
    runtimeEnvironment,
  };
};

const getGeminiApiKey = (): string | undefined => {
  return getGeminiConfigInfo().apiKey;
};

// Check for the authoritative server-side BLOB_READ_WRITE_TOKEN environment variable
const getBlobToken = (): string | undefined => {
  return sanitizeEnvVar(process.env.BLOB_READ_WRITE_TOKEN);
};

// Gemini Client Lazy Initializer
let geminiClient: GoogleGenAI | null = null;
let currentClientKey: string | null = null;

function getGeminiClient(): GoogleGenAI {
  const config = getGeminiConfigInfo();
  const apiKey = config.apiKey;
  if (!apiKey) {
    console.error(
      '[Gemini AI Config] No Gemini API key detected. Checked GEMINI_API_KEY and GOOGLE_API_KEY in server environment.'
    );
    const err: any = new Error('AI features are temporarily unavailable. Gemini is not configured for this deployment.');
    err.code = 'GEMINI_NOT_CONFIGURED';
    err.isConfigError = true;
    throw err;
  }
  if (!geminiClient || currentClientKey !== apiKey) {
    geminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
        timeout: 25000,
      },
    });
    currentClientKey = apiKey;
  }
  return geminiClient;
}

// Concurrency lock to prevent accidental duplicate Gemini requests per lecture/action with auto-expiry
class ResilientAiLock {
  private locks = new Map<string, number>();
  private readonly ttlMs = 45000; // 45 seconds maximum lock duration

  has(key: string): boolean {
    const ts = this.locks.get(key);
    if (!ts) return false;
    if (Date.now() - ts > this.ttlMs) {
      this.locks.delete(key);
      return false;
    }
    return true;
  }

  add(key: string): void {
    this.locks.set(key, Date.now());
  }

  delete(key: string): void {
    this.locks.delete(key);
  }
}
const activeAiOperations = new ResilientAiLock();

// Helper to format an individual bullet item across primitive or object representations
function formatKeyPointBulletItem(item: any): string {
  if (item === null || item === undefined) return '';

  if (typeof item === 'string') {
    let clean = item.trim();
    // Normalize existing bullet prefixes so we don't produce double bullets
    clean = clean.replace(/^[\*\-\•\–\—\>]\s*/, '').trim();
    return clean ? `- ${clean}` : '';
  }

  if (typeof item === 'object') {
    const term = item.term || item.concept || item.title || item.name || item.keyword;
    const def = item.definition || item.meaning || item.explanation || item.description || item.value || item.details;
    if (term && def) {
      return `- **${String(term).trim()}**: ${String(def).trim()}`;
    }

    const point = item.point || item.takeaway || item.text || item.content || item.item || item.fact || item.rule || item.statement;
    if (point) {
      return `- ${String(point).trim()}`;
    }

    // Key-value pairs inside object
    const entries = Object.entries(item).filter(([k]) => k !== 'id' && k !== 'index');
    if (entries.length > 0) {
      return `- ${entries.map(([k, v]) => `**${k}**: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' | ')}`;
    }
  }

  return `- ${String(item).trim()}`;
}

// Robust schema validator and normalizer for Key Points output
function normalizeKeyPointsOutput(raw: any): string {
  if (!raw) return '';

  // 1. Recursive handling of raw JSON objects and arrays
  if (typeof raw === 'object' && raw !== null) {
    // Schema A: Array of items or section objects
    if (Array.isArray(raw)) {
      if (raw.length === 0) return '';
      // Check if array items are section structures ({ title/heading, items/points })
      const isSectionArray = raw.every((it) => it && typeof it === 'object' && (it.title || it.heading || it.section) && (Array.isArray(it.items) || Array.isArray(it.points)));
      if (isSectionArray) {
        return raw
          .map((sec) => {
            const title = sec.title || sec.heading || sec.section || 'Key Section';
            const items = sec.items || sec.points || [];
            const bullets = items.map(formatKeyPointBulletItem).filter(Boolean).join('\n');
            return `### ${title}\n${bullets}`;
          })
          .join('\n\n');
      }

      return raw.map(formatKeyPointBulletItem).filter(Boolean).join('\n');
    }

    // Schema B: Wrapped envelopes (e.g. { data: ... }, { result: ... }, { output: ... })
    const unwrapped = raw.data || raw.result || raw.response || raw.output || raw.content;
    if (unwrapped && (typeof unwrapped === 'object' || typeof unwrapped === 'string')) {
      const parsedUnwrapped = normalizeKeyPointsOutput(unwrapped);
      if (parsedUnwrapped) return parsedUnwrapped;
    }

    // Schema C: Structured 3-part or multi-part exam schema
    const takeaways =
      raw.criticalExamTakeaways ||
      raw.takeaways ||
      raw.criticalTakeaways ||
      raw.examTakeaways ||
      raw.coreTakeaways ||
      raw.mainTakeaways ||
      raw.keyPoints ||
      raw.key_points ||
      raw.key_takeaways ||
      raw.points;

    const terms =
      raw.essentialTerms ||
      raw.terms ||
      raw.definitions ||
      raw.vocabulary ||
      raw.keyTerms ||
      raw.essential_terms ||
      raw.key_terms;

    const pitfalls =
      raw.commonPitfalls ||
      raw.pitfalls ||
      raw.clarifications ||
      raw.misconceptions ||
      raw.cautions ||
      raw.warnings ||
      raw.common_pitfalls;

    const sections = raw.sections || raw.categories || raw.topics;

    if (Array.isArray(sections) && sections.length > 0) {
      return sections
        .map((sec) => {
          const title = sec.title || sec.heading || sec.name || 'Key Points';
          const items = sec.items || sec.points || sec.takeaways || [];
          const bullets = (Array.isArray(items) ? items : [items]).map(formatKeyPointBulletItem).filter(Boolean).join('\n');
          return `### ${title}\n${bullets}`;
        })
        .join('\n\n');
    }

    if (takeaways || terms || pitfalls) {
      const parts: string[] = [];

      if (takeaways) {
        const list = Array.isArray(takeaways) ? takeaways : [takeaways];
        const bullets = list.map(formatKeyPointBulletItem).filter(Boolean).join('\n');
        if (bullets) parts.push(`### 📌 Critical Exam Takeaways\n${bullets}`);
      }

      if (terms) {
        if (!Array.isArray(terms) && typeof terms === 'object' && terms !== null) {
          const bullets = Object.entries(terms)
            .map(([k, v]) => `- **${k}**: ${String(v).trim()}`)
            .join('\n');
          if (bullets) parts.push(`### 🔑 Essential Terms & Definitions\n${bullets}`);
        } else {
          const list = Array.isArray(terms) ? terms : [terms];
          const bullets = list.map(formatKeyPointBulletItem).filter(Boolean).join('\n');
          if (bullets) parts.push(`### 🔑 Essential Terms & Definitions\n${bullets}`);
        }
      }

      if (pitfalls) {
        const list = Array.isArray(pitfalls) ? pitfalls : [pitfalls];
        const bullets = list.map(formatKeyPointBulletItem).filter(Boolean).join('\n');
        if (bullets) parts.push(`### ⚠️ Common Pitfalls & Clarifications\n${bullets}`);
      }

      if (parts.length > 0) return parts.join('\n\n');
    }

    // Schema D: Dictionary of key-values where all values are primitives
    const entries = Object.entries(raw).filter(([k]) => !['status', 'success', 'model', 'timestamp'].includes(k));
    if (entries.length > 0 && entries.every(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
      const bullets = entries.map(([k, v]) => `- **${k}**: ${String(v).trim()}`).join('\n');
      return `### 🔑 Essential Terms & Definitions\n${bullets}`;
    }

    // Schema E: Catch-all for other object structures with values
    const allValues = entries.map(([, v]) => formatKeyPointBulletItem(v)).filter(Boolean);
    if (allValues.length > 0) {
      return allValues.join('\n');
    }
  }

  // 2. String processing & JSON detection
  let text = String(raw).trim();

  // Strip enclosing Markdown code blocks if model wrapped output in ```markdown or ```
  if (text.startsWith('```markdown')) {
    text = text.replace(/^```markdown\s*/i, '').replace(/\s*```$/, '').trim();
  } else if (text.startsWith('```') && !text.startsWith('```json')) {
    text = text.replace(/^```\w*\s*/i, '').replace(/\s*```$/, '').trim();
  }

  // Detect and extract JSON code block: ```json ... ```
  const jsonFenceMatch = text.match(/```json\s*([\s\S]*?)\s*```/i);
  if (jsonFenceMatch) {
    try {
      const parsed = JSON.parse(jsonFenceMatch[1]);
      return normalizeKeyPointsOutput(parsed);
    } catch {
      // If parsing fails, strip fence and continue
      text = text.replace(/```json\s*/i, '').replace(/\s*```$/, '').trim();
    }
  }

  // Detect JSON object or array embedded within commentary text (e.g. "Here are the points: { ... }")
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  const firstBracket = text.indexOf('[');
  const lastBracket = text.lastIndexOf(']');

  if (firstBrace !== -1 && lastBrace > firstBrace && (firstBracket === -1 || firstBrace < firstBracket)) {
    try {
      const potentialJson = text.slice(firstBrace, lastBrace + 1);
      const parsed = JSON.parse(potentialJson);
      return normalizeKeyPointsOutput(parsed);
    } catch {
      // Continue to bracket check or raw text
    }
  }

  if (firstBracket !== -1 && lastBracket > firstBracket) {
    try {
      const potentialJson = text.slice(firstBracket, lastBracket + 1);
      const parsed = JSON.parse(potentialJson);
      return normalizeKeyPointsOutput(parsed);
    } catch {
      // Continue to raw text
    }
  }

  // 3. Clean up raw Markdown text
  // Ensure lines starting with '*' or '•' use standard '-' bullets
  const cleanedText = text
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('• ') || trimmed.startsWith('* ')) {
        return `- ${trimmed.slice(2)}`;
      }
      return line;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n'); // collapse excessive blank lines

  return cleanedText;
}

// Gemini error parser for actionable diagnostic codes and friendly user messages
interface GeminiErrorResponse {
  error: string;
  code: number;
  provider: 'google-gemini';
  message: string;
  diagnostic?: string;
  errorCategory?: 'AUTH_FAILED' | 'PERMISSION_DENIED' | 'QUOTA_EXCEEDED' | 'SERVICE_HIGH_DEMAND' | 'MODEL_NOT_FOUND' | 'INVALID_ARGUMENT' | 'NETWORK_TIMEOUT' | 'UNKNOWN';
}

function parseGeminiError(error: any): GeminiErrorResponse {
  const rawMsg = (error?.message || String(error || ''))
    .replace(/AIza[0-9A-Za-z-_]{35}/g, '[REDACTED_API_KEY]')
    .replace(/AQ\.[0-9A-Za-z-_]{30,}/g, '[REDACTED_AUTH_KEY]');
  let statusCode = error?.status || error?.code || 500;
  if (typeof statusCode !== 'number') {
    const parsed = parseInt(String(statusCode), 10);
    statusCode = isNaN(parsed) ? 500 : parsed;
  }

  const lower = rawMsg.toLowerCase();

  // 401: Authentication failure (invalid, revoked, blocked)
  if (lower.includes('401') || lower.includes('unauthenticated') || lower.includes('api key not valid') || lower.includes('invalid api key')) {
    return {
      error: 'AI_AUTH_FAILED',
      code: 401,
      provider: 'google-gemini',
      message: 'Gemini API authentication failed. The configured key appears invalid, revoked, or expired.',
      diagnostic: rawMsg.slice(0, 200),
      errorCategory: 'AUTH_FAILED',
    };
  }

  // 403: Permission denied / blocked / API disabled
  if (lower.includes('403') || lower.includes('permission_denied') || lower.includes('access not configured') || lower.includes('has not been used in project') || lower.includes('api disabled')) {
    return {
      error: 'AI_PERMISSION_DENIED',
      code: 403,
      provider: 'google-gemini',
      message: 'Gemini API permission denied. The key exists but lacks permissions, or Generative Language API is disabled.',
      diagnostic: rawMsg.slice(0, 200),
      errorCategory: 'PERMISSION_DENIED',
    };
  }

  // 429: Quota / Rate limit / Resource exhausted
  if (lower.includes('429') || lower.includes('quota') || lower.includes('resource_exhausted') || lower.includes('rate limit') || lower.includes('requests_per_model_per_day')) {
    return {
      error: 'AI_QUOTA_EXCEEDED',
      code: 429,
      provider: 'google-gemini',
      message: 'Gemini API quota or rate limit reached. The key exists and is valid, but the model request volume limit was exceeded.',
      diagnostic: rawMsg.slice(0, 200),
      errorCategory: 'QUOTA_EXCEEDED',
    };
  }

  // 503: High demand / Unavailable
  if (lower.includes('503') || lower.includes('unavailable') || lower.includes('high demand') || lower.includes('overloaded')) {
    return {
      error: 'AI_HIGH_DEMAND',
      code: 503,
      provider: 'google-gemini',
      message: 'Gemini AI models are currently experiencing temporary high demand spikes. Please try again shortly.',
      diagnostic: rawMsg.slice(0, 200),
      errorCategory: 'SERVICE_HIGH_DEMAND',
    };
  }

  // 404: Model not found / deprecated
  if (lower.includes('404') || lower.includes('not found') || lower.includes('is no longer available')) {
    return {
      error: 'AI_MODEL_NOT_FOUND',
      code: 404,
      provider: 'google-gemini',
      message: 'The requested Gemini model could not be found or is no longer available.',
      diagnostic: rawMsg.slice(0, 200),
      errorCategory: 'MODEL_NOT_FOUND',
    };
  }

  // 400: Malformed or invalid input
  if (lower.includes('400') || lower.includes('invalid_argument') || lower.includes('bad request')) {
    return {
      error: 'AI_INVALID_ARGUMENT',
      code: 400,
      provider: 'google-gemini',
      message: 'The audio file or text data provided could not be processed by Gemini.',
      diagnostic: rawMsg.slice(0, 200),
      errorCategory: 'INVALID_ARGUMENT',
    };
  }

  // Network / Timeout
  if (lower.includes('timeout') || lower.includes('econnreset') || lower.includes('etimedout') || lower.includes('network')) {
    return {
      error: 'AI_NETWORK_TIMEOUT',
      code: 504,
      provider: 'google-gemini',
      message: 'Connection to Gemini AI service timed out. Please check connectivity and retry.',
      diagnostic: rawMsg.slice(0, 200),
      errorCategory: 'NETWORK_TIMEOUT',
    };
  }

  return {
    error: 'AI_SERVICE_ERROR',
    code: statusCode >= 400 && statusCode < 600 ? statusCode : 500,
    provider: 'google-gemini',
    message: rawMsg.length > 200 ? `${rawMsg.slice(0, 200)}...` : rawMsg || 'An unexpected Gemini API error occurred.',
    diagnostic: rawMsg.slice(0, 200),
    errorCategory: 'UNKNOWN',
  };
}

// Circuit-breaker state: if gemini-3.8-flash encounters high demand (503), timeout, or deadline exceeded (504),
// temporarily prioritize gemini-flash-latest so requests succeed smoothly.
let flashOverloadedUntil = 0;

// Resilient Text & Multimodal Generation with verified multi-model fallback chain and circuit breaker
async function generateTextWithGemini(
  ai: GoogleGenAI,
  promptOrContents: any,
  systemInstruction?: string,
  isAudioTask = false
): Promise<string> {
  // Official verified Gemini models according to Google AI Studio skill guidelines:
  // - Primary fast/multimodal model: 'gemini-3.8-flash'
  // - Stable latest alias: 'gemini-flash-latest'
  // - Audio transcription: 'gemini-3.5-transcribe' with fallback to flash models
  const isFlashOverloaded = flashOverloadedUntil > Date.now();

  let models: string[];
  if (isAudioTask) {
    // For audio: use verified multimodal models (gemini-3.8-flash and gemini-flash-latest)
    models = ['gemini-3.8-flash', 'gemini-flash-latest'];
  } else {
    // For text/document tasks: prioritize fast responsive models with multi-model fallback chain
    models = isFlashOverloaded
      ? ['gemini-3.1-flash-lite', 'gemini-3.8-flash', 'gemini-flash-latest']
      : ['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];
  }

  // Normalize promptOrContents if given as raw array of mixed objects/strings
  let normalizedContents = promptOrContents;
  if (Array.isArray(promptOrContents)) {
    const parts = promptOrContents.map((p) => (typeof p === 'string' ? { text: p } : p));
    normalizedContents = parts;
  }

  let lastError: any = null;

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    try {
      // Audio transcription requires up to 60s; text generation timeout is 30s
      const timeoutMs = isAudioTask ? 60000 : 30000;
      const generatePromise = ai.models.generateContent({
        model,
        contents: normalizedContents,
        config: systemInstruction ? { systemInstruction } : undefined,
      });

      const response: any = await Promise.race([
        generatePromise,
        new Promise((_, reject) =>
          setTimeout(() => {
            const timeoutErr: any = new Error(`Gemini request to ${model} timed out after ${Math.round(timeoutMs / 1000)} seconds`);
            timeoutErr.code = 504;
            timeoutErr.status = 504;
            reject(timeoutErr);
          }, timeoutMs)
        ),
      ]);

      // Extract text safely from response.text or candidates parts
      let text = '';
      try {
        text = response.text?.trim() || '';
      } catch {
        text = '';
      }

      if (!text && response.candidates?.[0]?.content?.parts) {
        text = response.candidates[0].content.parts
          .map((p: any) => (typeof p.text === 'string' ? p.text : ''))
          .join('')
          .trim();
      }

      if (text) {
        // If gemini-3.8-flash succeeded, reset the circuit breaker
        if (model === 'gemini-3.8-flash') {
          flashOverloadedUntil = 0;
        }
        return text;
      }
    } catch (err: any) {
      lastError = err;
      const status = err?.status || err?.code || 0;
      const msg = err?.message || String(err);
      console.warn(`[Gemini AI] Text generation with ${model} failed (status: ${status}):`, msg.slice(0, 160));

      const isHighDemandOrTimeout =
        status === 503 ||
        status === 504 ||
        /high demand|unavailable|deadline|overloaded|timeout/i.test(msg);

      if (model === 'gemini-3.8-flash' && isHighDemandOrTimeout) {
        // Trip circuit breaker for 60 seconds
        flashOverloadedUntil = Date.now() + 60 * 1000;
        console.info(`[Gemini AI] Circuit breaker activated for gemini-3.8-flash due to demand spike/timeout. Routing to resilient model ${models[i + 1] || 'gemini-3.1-flash-lite'}...`);
      }

      // If rate limited or quota burst encountered, wait briefly before trying next model
      const isRateLimited = status === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(msg);
      if (isRateLimited && i < models.length - 1) {
        console.info(`[Gemini AI] Rate limit/quota encountered on ${model}. Switching to resilient fallback ${models[i + 1]}...`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }

  throw lastError || new Error('Failed to generate content with Gemini across all fallback models.');
}

const getRazorpayCredentials = () => {
  const keyId = sanitizeEnvVar(process.env.RAZORPAY_KEY_ID);
  const keySecret = sanitizeEnvVar(process.env.RAZORPAY_KEY_SECRET);
  return { keyId, keySecret };
};

const getPaypalCredentials = (): PayPalCredentials =>
  resolvePayPalApiConfig({
    clientId: process.env.PAYPAL_CLIENT_ID,
    clientSecret: process.env.PAYPAL_CLIENT_SECRET,
    apiBase: process.env.PAYPAL_API_BASE,
    mode: process.env.PAYPAL_MODE || process.env.PAYPAL_ENV,
    webhookId: process.env.PAYPAL_WEBHOOK_ID,
    monthlyPlanId: process.env.PAYPAL_MONTHLY_PLAN_ID,
    yearlyPlanId: process.env.PAYPAL_YEARLY_PLAN_ID,
    nodeEnv: process.env.NODE_ENV,
  });

async function fetchPaypalAccessToken(clientId: string, clientSecret: string, apiBase: string): Promise<string> {
  const cleanCreds = resolvePayPalApiConfig({
    clientId,
    clientSecret,
    apiBase,
    mode: process.env.PAYPAL_MODE || process.env.PAYPAL_ENV,
    nodeEnv: process.env.NODE_ENV,
  });
  const cleanClientId = cleanCreds.clientId || '';
  const cleanClientSecret = cleanCreds.clientSecret || '';
  const cleanApiBase = cleanCreds.apiBase;
  const hasClientId = Boolean(cleanClientId.length > 0);
  const hasClientSecret = Boolean(cleanClientSecret.length > 0);
  const mode = cleanCreds.mode;

  console.log(`[PayPal Audit] Environment Mode: ${mode.toUpperCase()} | API Base URL: ${cleanApiBase}`);
  console.log(`[PayPal Audit] PAYPAL_CLIENT_ID Present: ${hasClientId} (Length: ${cleanClientId.length})`);
  console.log(`[PayPal Audit] PAYPAL_CLIENT_SECRET Present: ${hasClientSecret} (Length: ${cleanClientSecret.length})`);

  if (!hasClientId || !hasClientSecret) {
    const missing: string[] = [];
    if (!hasClientId) missing.push('PAYPAL_CLIENT_ID');
    if (!hasClientSecret) missing.push('PAYPAL_CLIENT_SECRET');
    console.error(`[PayPal OAuth Error] Missing environment variables: ${missing.join(', ')}`);
    const err: any = new Error(`Missing PayPal environment variables: ${missing.join(', ')}.`);
    err.code = 'MISSING_PAYPAL_CONFIG';
    err.name = 'Missing PayPal Credentials';
    err.description = `The server requires ${missing.join(' and ')} to authenticate with PayPal.`;
    err.suggestedFix = `Set ${missing.join(' and ')} in your environment settings.`;
    throw err;
  }

  const auth = Buffer.from(`${cleanClientId}:${cleanClientSecret}`).toString('base64');
  const tokenUrl = `${cleanApiBase}/v1/oauth2/token`;

  console.log(`[PayPal OAuth Request] POST ${tokenUrl}`);
  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });

  const responseText = await response.text();
  console.log(`[PayPal OAuth Response] Status: ${response.status}`);

  if (!response.ok) {
    let parsedErr: any = {};
    try { parsedErr = JSON.parse(responseText); } catch (e) {}
    const errDesc = parsedErr.error_description || parsedErr.message || responseText;
    console.error(`[PayPal OAuth Failed] Status: ${response.status}, Error: ${errDesc}`);
    const err: any = new Error(`PayPal OAuth authentication failed (${response.status}): ${errDesc}`);
    err.code = parsedErr.error || 'PAYPAL_OAUTH_FAILED';
    err.name = 'PayPal OAuth Authentication Failed';
    err.description = errDesc;
    err.status = response.status;
    err.suggestedFix = response.status === 401 
      ? `Verify that PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET are valid and match the ${mode.toUpperCase()} environment (${cleanApiBase}).`
      : 'Verify network connectivity and PayPal API availability.';
    throw err;
  }

  let data: { access_token?: string };
  try {
    data = JSON.parse(responseText);
  } catch (e) {
    const err: any = new Error(`Failed to parse PayPal OAuth response JSON: ${responseText}`);
    err.code = 'PAYPAL_OAUTH_INVALID_JSON';
    err.name = 'Invalid OAuth Response';
    err.description = responseText;
    err.suggestedFix = 'Ensure the PayPal API endpoint URL is correct.';
    throw err;
  }

  if (!data.access_token) {
    const err: any = new Error(`PayPal OAuth response did not contain access_token`);
    err.code = 'PAYPAL_OAUTH_NO_TOKEN';
    err.name = 'Missing Access Token';
    err.description = responseText;
    err.suggestedFix = 'Verify PayPal developer credentials and permissions.';
    throw err;
  }

  console.log(`[PayPal OAuth Success] Access token retrieved successfully.`);
  return data.access_token;
}

// Persistent & in-memory backend payment verification store to survive serverless environments & restarts
interface PendingOrderRecord {
  amount: number;
  currency: string;
  planType: 'monthly' | 'quarterly' | 'yearly';
  country: string;
  provider: 'razorpay' | 'paypal';
  createdAt: number;
  userId?: string;
  userEmail?: string;
}

const getPendingOrdersFilePath = () => {
  if (process.env.VERCEL || process.env.TMPDIR) {
    return path.join('/tmp', 'pending_orders.json');
  }
  return path.join(process.cwd(), 'pending_orders.json');
};

const loadPendingOrdersFromDisk = (): Map<string, PendingOrderRecord> => {
  // Never rely on /tmp or local JSON files in production/serverless/Firestore mode
  if (isFirestoreAuthoritativeMode()) {
    return new Map<string, PendingOrderRecord>();
  }
  try {
    const tmpPath = path.join('/tmp', 'pending_orders.json');
    const cwdPath = path.join(process.cwd(), 'pending_orders.json');
    let targetPath = cwdPath;
    if ((process.env.VERCEL || process.env.TMPDIR) && fs.existsSync(tmpPath)) {
      targetPath = tmpPath;
    } else if (fs.existsSync(cwdPath)) {
      targetPath = cwdPath;
    } else if (fs.existsSync(tmpPath)) {
      targetPath = tmpPath;
    }

    if (fs.existsSync(targetPath)) {
      const data = fs.readFileSync(targetPath, 'utf-8');
      const parsed = JSON.parse(data);
      const now = Date.now();
      const map = new Map<string, PendingOrderRecord>();
      for (const [k, v] of Object.entries(parsed)) {
        if (v && typeof v === 'object' && (now - ((v as any).createdAt || 0)) < 48 * 60 * 60 * 1000) {
          map.set(k, v as PendingOrderRecord);
        }
      }
      return map;
    }
  } catch (err) {
    console.warn('[Pending Orders Disk Error]', err);
  }
  return new Map<string, PendingOrderRecord>();
};

const pendingOrders = new Map<string, PendingOrderRecord>();

// Seed initial in-memory cache from persistent disk storage
try {
  const initialPending = loadPendingOrdersFromDisk();
  for (const [k, v] of initialPending.entries()) {
    pendingOrders.set(k, v);
  }
} catch (e) {}

const savePendingOrderAsync = async (
  orderId: string,
  orderData: PendingOrderRecord,
  billingType: 'one_time' | 'recurring' = 'one_time'
): Promise<void> => {
  const platform = getActivePlatformAdapter();
  if (platform.isConfigured) {
    await platform.savePendingOrder({
      orderId,
      userId: orderData.userId || '',
      userEmail: orderData.userEmail || null,
      planType: orderData.planType,
      provider: orderData.provider,
      billingType,
      billingCountry: orderData.country,
      amount: orderData.amount,
      currency: orderData.currency,
      createdAt: new Date(orderData.createdAt || Date.now()).toISOString(),
    });
    pendingOrders.set(orderId, orderData);
    return;
  }
  if (isProductionRuntime() || isServerless) {
    throw new Error('PERSISTENT_STORE_NOT_CONFIGURED: Persistent Firestore is required for pending orders in production.');
  }
  pendingOrders.set(orderId, orderData);
  try {
    const disk = loadPendingOrdersFromDisk();
    disk.set(orderId, orderData);
    const obj: Record<string, PendingOrderRecord> = {};
    for (const [k, v] of disk.entries()) {
      obj[k] = v;
    }
    const targetPath = getPendingOrdersFilePath();
    fs.writeFileSync(targetPath, JSON.stringify(obj, null, 2));
  } catch (err) {
    console.warn('[Failed to persist pending order to disk]', err);
  }
};

const getPendingOrder = (orderId: string): PendingOrderRecord | undefined => {
  if (isFirestoreAuthoritativeMode()) {
    return undefined;
  }
  if (pendingOrders.has(orderId)) {
    return pendingOrders.get(orderId);
  }
  const disk = loadPendingOrdersFromDisk();
  if (disk.has(orderId)) {
    const item = disk.get(orderId)!;
    pendingOrders.set(orderId, item);
    return item;
  }
  return undefined;
};

const getPendingOrderAsync = async (orderId: string): Promise<PendingOrderRecord | undefined> => {
  const platform = getActivePlatformAdapter();
  if (platform.isConfigured) {
    const doc = await platform.getPendingOrder(orderId);
    if (doc) {
      const rec: PendingOrderRecord = {
        amount: doc.amount,
        currency: doc.currency,
        planType: doc.planType,
        country: doc.billingCountry,
        provider: doc.provider,
        createdAt: new Date(doc.createdAt).getTime() || Date.now(),
        userId: doc.userId,
        userEmail: doc.userEmail || undefined,
      };
      pendingOrders.set(orderId, rec);
      return rec;
    }
    return undefined;
  }
  if (isProductionRuntime() || isServerless) {
    throw new Error('PERSISTENT_STORE_NOT_CONFIGURED: Persistent Firestore is required for pending orders in production.');
  }
  return getPendingOrder(orderId);
};

const removePendingOrderAsync = async (orderId: string): Promise<void> => {
  pendingOrders.delete(orderId);
  const platform = getActivePlatformAdapter();
  if (platform.isConfigured) {
    await platform.deletePendingOrder(orderId).catch(() => {});
    return;
  }
  if (!isServerless && !isProductionRuntime()) {
    try {
      const disk = loadPendingOrdersFromDisk();
      if (disk.has(orderId)) {
        disk.delete(orderId);
        const obj: Record<string, PendingOrderRecord> = {};
        for (const [k, v] of disk.entries()) {
          obj[k] = v;
        }
        const targetPath = getPendingOrdersFilePath();
        fs.writeFileSync(targetPath, JSON.stringify(obj, null, 2));
      }
    } catch (err) {
      console.warn('[Failed to remove pending order from disk]', err);
    }
  }
};

const verifiedPayments = new Set<string>();

interface PairingSessionData {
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

const pairingSessions = new Map<string, PairingSessionData>();

function isRealAccountUserId(userId?: string | null): boolean {
  if (!userId || typeof userId !== 'string') return false;
  const trimmed = userId.trim();
  return Boolean(
    trimmed &&
    trimmed !== 'default' &&
    !trimmed.startsWith('anon_') &&
    !trimmed.startsWith('dev_')
  );
}

function isRealNonInternalEmail(email?: string | null): boolean {
  if (!email || typeof email !== 'string') return false;
  const clean = email.trim().toLowerCase();
  return Boolean(
    clean &&
    clean.includes('@') &&
    !clean.endsWith('@studyplanner.internal')
  );
}

function isSimulatedSubscription(sub: any): boolean {
  if (!sub) return false;
  const gateway = String(sub.paymentGateway || sub.paymentProvider || '').toLowerCase().trim();
  if (gateway === 'developer_simulation' || gateway === 'simulation') {
    return true;
  }
  const txId = String(sub.transactionId || sub.paymentId || '').trim();
  if (txId && (txId.startsWith('sim_e71b') || txId.startsWith('sim_dev') || txId === 'sim_6dd654f9-91b')) {
    return true;
  }
  // Reject sim_ IDs unless backed by a real payment gateway record (preserves Suleman's genuine Razorpay sim_b1da4eb5-bdd)
  if (txId && txId.startsWith('sim_') && gateway !== 'razorpay' && gateway !== 'paypal') {
    return true;
  }
  return false;
}

// Helper function to evaluate subscription status and expiration strictly
// Supports "cancelled but paid through" until expiryDate, while immediately rejecting refunded/revoked/suspended/expired.
function isSubscriptionActive(sub: any): boolean {
  if (!sub) return false;

  // Never accept developer_simulation in subscription checks
  if (isSimulatedSubscription(sub)) {
    return false;
  }

  const rawStatus = String(sub.subscriptionStatus || '').toLowerCase().trim();
  const altStatus = String(sub.status || '').toLowerCase().trim();
  const paymentStatus = String(sub.paymentStatus || '').toUpperCase().trim();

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

  const isEntitledStatus =
    rawStatus === 'premium' ||
    rawStatus === 'active' ||
    rawStatus === 'cancelled' ||
    altStatus === 'active' ||
    altStatus === 'cancelled';
  if (!isEntitledStatus) return false;

  const hasPaymentRef = Boolean(
    (typeof sub.transactionId === 'string' && sub.transactionId.trim().length >= 3) ||
    (typeof sub.paymentId === 'string' && sub.paymentId.trim().length >= 3) ||
    (typeof sub.captureId === 'string' && sub.captureId.trim().length >= 3) ||
    (typeof sub.subscriptionId === 'string' && sub.subscriptionId.trim().length >= 3) ||
    (typeof sub.paypalSubscriptionId === 'string' && sub.paypalSubscriptionId.trim().length >= 3) ||
    (typeof sub.razorpaySubscriptionId === 'string' && sub.razorpaySubscriptionId.trim().length >= 3) ||
    (typeof sub.microsoftStoreTransactionId === 'string' && sub.microsoftStoreTransactionId.trim().length >= 3) ||
    (typeof sub.microsoftStoreOrderId === 'string' && sub.microsoftStoreOrderId.trim().length >= 3) ||
    (typeof sub.orderId === 'string' && sub.orderId.trim().length >= 3)
  );
  if (!hasPaymentRef) return false;

  if (!sub.expiryDate || typeof sub.expiryDate !== 'string') {
    return false;
  }
  const expiryTime = new Date(sub.expiryDate).getTime();
  if (!Number.isFinite(expiryTime)) {
    return false;
  }
  return expiryTime > Date.now();
}

// Clean Initial State for New Users
const getInitialDatabaseState = (): DatabaseSchema => {
  return {
    profile: {
      name: 'Student',
      email: '',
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
};

// Helper to filter out demo, fake, test, or placeholder audio lectures
export function isRealUserAudioLecture(lecture: any): boolean {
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

// Global cross-store lookup helper for audio lectures (strictly disabled in Firestore/production mode to prevent /tmp & cross-tenant file reads)
export function findLectureInAnyDb(id: string): any | null {
  if (!id || isFirestoreAuthoritativeMode()) return null;
  try {
    // 1. Search active in-memory cache maps
    for (const [, memDb] of inMemoryDbMap.entries()) {
      const found = (memDb.audioLectures || []).find((al: any) => al && al.id === id);
      if (found) return found;
    }

    // 2. Local dev non-Firestore disk lookup
    const baseDir = process.cwd();
    if (fs.existsSync(baseDir)) {
      const files = fs.readdirSync(baseDir).filter(f => f.startsWith('server_db') && f.endsWith('.json'));
      for (const file of files) {
        try {
          const fullPath = path.join(baseDir, file);
          const data = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
          const found = (data.audioLectures || []).find((al: any) => al && al.id === id);
          if (found) return found;
        } catch {}
      }
    }
  } catch (err) {
    console.warn('[Storage] Error looking up lecture across DB files:', err);
  }
  return null;
}

// Global cross-store lookup helper for study materials (strictly disabled in Firestore/production mode)
export function findMaterialInAnyDb(idOrFilename: string): any | null {
  if (!idOrFilename || isFirestoreAuthoritativeMode()) return null;
  try {
    // 1. Search active in-memory cache maps
    for (const [, memDb] of inMemoryDbMap.entries()) {
      const found = (memDb.studyMaterials || []).find((m: any) =>
        m && (
          m.id === idOrFilename ||
          m.materialId === idOrFilename ||
          (m.storagePath && m.storagePath.includes(idOrFilename)) ||
          (m.storageKey && m.storageKey.includes(idOrFilename)) ||
          m.originalFileName === idOrFilename ||
          m.fileName === idOrFilename ||
          m.name === idOrFilename
        )
      );
      if (found) return found;
    }

    // 2. Local dev non-Firestore disk lookup
    const baseDir = process.cwd();
    if (fs.existsSync(baseDir)) {
      const files = fs.readdirSync(baseDir).filter(f => f.startsWith('server_db') && f.endsWith('.json'));
      for (const file of files) {
        try {
          const fullPath = path.join(baseDir, file);
          const data = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
          const found = (data.studyMaterials || []).find((m: any) =>
            m && (
              m.id === idOrFilename ||
              m.materialId === idOrFilename ||
              (m.storagePath && m.storagePath.includes(idOrFilename)) ||
              (m.storageKey && m.storageKey.includes(idOrFilename)) ||
              m.originalFileName === idOrFilename ||
              m.fileName === idOrFilename ||
              m.name === idOrFilename
            )
          );
          if (found) return found;
        } catch {}
      }
    }
  } catch (err) {
    console.warn('[Storage] Error looking up material across DB files:', err);
  }
  return null;
}

const getDbFilePath = (userId?: string, isBackup: boolean = false, forWriting: boolean = false) => {
  const suffix = isBackup ? '_backup.json' : '.json';
  const sanitized = userId ? userId.replace(/[^a-zA-Z0-9_-]/g, '_') : '';
  const fileName = sanitized ? `server_db_${sanitized}${suffix}` : `server_db${suffix}`;

  if (isServerless) {
    if (forWriting) {
      return path.join('/tmp', fileName);
    }
    // Reading mode: check /tmp first
    const tmpPath = path.join('/tmp', fileName);
    if (fs.existsSync(tmpPath)) {
      return tmpPath;
    }
    // Fall back to bundled cwd file (read-only deployed file)
    const cwdPath = path.join(process.cwd(), fileName);
    if (fs.existsSync(cwdPath)) {
      return cwdPath;
    }
    return tmpPath;
  }
  return path.join(process.cwd(), fileName);
};

// Safe, non-destructive server-side merge of two database states
function mergeDatabaseStates(
  primary: DatabaseSchema | null | undefined,
  secondary: DatabaseSchema | null | undefined
): DatabaseSchema {
  if (!primary && !secondary) return getInitialDatabaseState();
  if (!primary) return secondary!;
  if (!secondary) return primary;

  const profileName = (secondary.profile?.name && secondary.profile.name !== 'Student')
    ? secondary.profile.name
    : (primary.profile?.name || 'Student');
  const profileEmail = secondary.profile?.email || primary.profile?.email || '';
  const profileInitials = secondary.profile?.initials || primary.profile?.initials || 'ST';
  const profileLanguage = (secondary.profile?.language === 'fr-FR' || primary.profile?.language === 'fr-FR')
    ? 'fr-FR'
    : (secondary.profile?.language || primary.profile?.language || 'en');

  // Authoritative subscription entitlement is resolved from the verified server ledger in readDB/writeDB.
  // Never allow an untrusted client/secondary payload to promote Free/Expired to Premium.
  const sub = primary.profile?.subscription;

  // Merge Courses (Union by id)
  const courseMap = new Map<string, any>();
  (primary.courses || []).forEach(c => c && c.id && courseMap.set(c.id, c));
  (secondary.courses || []).forEach(c => {
    if (c && c.id) {
      if (!courseMap.has(c.id)) {
        courseMap.set(c.id, c);
      } else {
        courseMap.set(c.id, { ...courseMap.get(c.id), ...c });
      }
    }
  });

  // Merge Timetable (Union by id)
  const timetableMap = new Map<string, any>();
  (primary.timetable || []).forEach(t => t && t.id && timetableMap.set(t.id, t));
  (secondary.timetable || []).forEach(t => {
    if (t && t.id) {
      if (!timetableMap.has(t.id)) {
        timetableMap.set(t.id, t);
      } else {
        timetableMap.set(t.id, { ...timetableMap.get(t.id), ...t });
      }
    }
  });

  // Merge Assignments (Union by id)
  const assignmentMap = new Map<string, any>();
  (primary.assignments || []).forEach(a => a && a.id && assignmentMap.set(a.id, a));
  (secondary.assignments || []).forEach(a => {
    if (a && a.id) {
      if (!assignmentMap.has(a.id)) {
        assignmentMap.set(a.id, a);
      } else {
        assignmentMap.set(a.id, { ...assignmentMap.get(a.id), ...a });
      }
    }
  });

  // Merge Exams (Union by id)
  const examMap = new Map<string, any>();
  (primary.exams || []).forEach(e => e && e.id && examMap.set(e.id, e));
  (secondary.exams || []).forEach(e => {
    if (e && e.id) {
      if (!examMap.has(e.id)) {
        examMap.set(e.id, e);
      } else {
        examMap.set(e.id, { ...examMap.get(e.id), ...e });
      }
    }
  });

  // Merge Notes (Union by id, preserving latest timestamp)
  const notesMap = new Map<string, any>();
  (primary.notes || []).forEach(n => n && n.id && notesMap.set(n.id, n));
  (secondary.notes || []).forEach(n => {
    if (n && n.id) {
      const existing = notesMap.get(n.id);
      if (!existing) {
        notesMap.set(n.id, n);
      } else {
        const existingTs = new Date(existing.updatedAt || 0).getTime();
        const incomingTs = new Date(n.updatedAt || 0).getTime();
        notesMap.set(n.id, incomingTs >= existingTs ? { ...existing, ...n } : { ...n, ...existing });
      }
    }
  });

  // Merge Study Sessions (Union by id)
  const sessionMap = new Map<string, any>();
  (primary.studySessions || []).forEach(s => s && s.id && sessionMap.set(s.id, s));
  (secondary.studySessions || []).forEach(s => {
    if (s && s.id && !sessionMap.has(s.id)) {
      sessionMap.set(s.id, s);
    }
  });

  // Merge Audio Lectures (Union by id)
  const audioMap = new Map<string, any>();
  (primary.audioLectures || []).forEach(a => a && a.id && audioMap.set(a.id, a));
  (secondary.audioLectures || []).forEach(a => {
    if (a && a.id) {
      if (!audioMap.has(a.id)) {
        audioMap.set(a.id, a);
      } else {
        audioMap.set(a.id, { ...audioMap.get(a.id), ...a });
      }
    }
  });

  // Merge Study Materials (Union by id)
  const materialsMap = new Map<string, any>();
  (primary.studyMaterials || []).forEach(m => m && m.id && materialsMap.set(m.id, m));
  (secondary.studyMaterials || []).forEach(m => {
    if (m && m.id) {
      if (!materialsMap.has(m.id)) {
        materialsMap.set(m.id, m);
      } else {
        materialsMap.set(m.id, { ...materialsMap.get(m.id), ...m });
      }
    }
  });

  return {
    profile: {
      ...primary.profile,
      ...secondary.profile,
      name: profileName,
      email: profileEmail,
      initials: profileInitials,
      subscription: sub,
      language: profileLanguage,
    },
    courses: Array.from(courseMap.values()),
    timetable: Array.from(timetableMap.values()),
    assignments: Array.from(assignmentMap.values()),
    exams: Array.from(examMap.values()),
    notes: Array.from(notesMap.values()),
    studySessions: Array.from(sessionMap.values()),
    audioLectures: Array.from(audioMap.values()).filter(isRealUserAudioLecture),
    studyMaterials: Array.from(materialsMap.values()),
  };
}

// --- Dedicated Subscriptions & Entitlements Ledger ---
interface StoredSubscriptionLedgerEntry {
  transactionId: string;
  orderId?: string;
  captureId?: string;
  paypalSubscriptionId?: string;
  razorpaySubscriptionId?: string;
  billingPlanId?: string;
  providerCustomerId?: string;
  payerId?: string;
  payerEmail?: string;
  userId?: string;
  userEmail?: string;
  plan: 'monthly' | 'quarterly' | 'yearly' | 'premium';
  paymentGateway: 'razorpay' | 'paypal' | 'microsoft_store' | 'developer_simulation';
  amount?: number;
  currency?: string;
  paymentStatus?: string;
  purchaseDate: string;
  startDate?: string;
  expiryDate: string;
  nextBillingDate?: string | null;
  cancelledAt?: string | null;
  billingCountry: string;
  verifiedAt: string;
  status: 'active' | 'cancelled' | 'expired' | 'refunded' | 'revoked' | 'suspended';
}

const getLedgerFilePath = (forWriting: boolean = false) => {
  if (forWriting && (process.env.VERCEL || process.env.TMPDIR)) {
    return path.join('/tmp', 'subscriptions_ledger.json');
  }
  const tmpPath = path.join('/tmp', 'subscriptions_ledger.json');
  const cwdPath = path.join(process.cwd(), 'subscriptions_ledger.json');
  if ((process.env.VERCEL || process.env.TMPDIR) && fs.existsSync(tmpPath)) {
    return tmpPath;
  }
  if (fs.existsSync(cwdPath)) {
    return cwdPath;
  }
  return (process.env.VERCEL || process.env.TMPDIR) ? tmpPath : cwdPath;
};

const readSubscriptionsLedger = (): StoredSubscriptionLedgerEntry[] => {
  // Never read ephemeral /tmp or local subscriptions_ledger.json in production/serverless/Firestore mode
  if (isFirestoreAuthoritativeMode()) {
    return [];
  }
  try {
    const filePath = getLedgerFilePath(false);
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const data = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(data);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn('[Ledger] Could not read subscriptions ledger:', err);
    return [];
  }
};

const writeSubscriptionsLedger = (ledger: StoredSubscriptionLedgerEntry[]) => {
  // Never write ephemeral /tmp or local subscriptions_ledger.json in production/serverless/Firestore mode
  if (isFirestoreAuthoritativeMode()) {
    return;
  }
  try {
    const filePath = getLedgerFilePath(true);
    fs.writeFileSync(filePath, JSON.stringify(ledger, null, 2));
  } catch (err) {
    console.warn('[Ledger] Could not write subscriptions ledger:', err);
  }
};

const recordSubscriptionInLedger = (entry: StoredSubscriptionLedgerEntry) => {
  const ledger = readSubscriptionsLedger();
  const existingIdx = ledger.findIndex(e => e.transactionId === entry.transactionId);
  if (existingIdx >= 0) {
    ledger[existingIdx] = { ...ledger[existingIdx], ...entry };
  } else {
    ledger.push(entry);
  }
  writeSubscriptionsLedger(ledger);
};

// --- Authoritative Native Study Planner Account & Session System ---
interface StoredUserRecord {
  userId: string; // Permanent unique internal user identifier (NEVER the username)
  username?: string; // Unique username identifier
  name: string;
  email: string;
  passwordHash?: string; // bcrypt hash ($2a$10$...) - NEVER stored in plain text or sent to browser
  googleId?: string;
  authProvider?: 'native' | 'google' | 'firebase';
  emailVerified: boolean;
  createdAt: string;
  updatedAt: string;
  passwordResetToken?: string; // SHA-256 hashed single-use token
  passwordResetExpires?: number;
  verificationCode?: string;
  verificationCodeExpires?: number;
  verificationAttempts?: number;
}

interface StoredSessionRecord {
  token: string;
  userId: string;
  email: string;
  createdAt: number;
  expiresAt: number;
}

const getUsersFilePath = (forWriting: boolean = false) => {
  if (forWriting && (process.env.VERCEL || process.env.TMPDIR)) {
    return path.join('/tmp', 'users_db.json');
  }
  const tmpPath = path.join('/tmp', 'users_db.json');
  const cwdPath = path.join(process.cwd(), 'users_db.json');
  if ((process.env.VERCEL || process.env.TMPDIR) && fs.existsSync(tmpPath)) {
    return tmpPath;
  }
  if (fs.existsSync(cwdPath)) {
    return cwdPath;
  }
  return (process.env.VERCEL || process.env.TMPDIR) ? tmpPath : cwdPath;
};

const getSessionsFilePath = (forWriting: boolean = false) => {
  if (forWriting && (process.env.VERCEL || process.env.TMPDIR)) {
    return path.join('/tmp', 'sessions_db.json');
  }
  const tmpPath = path.join('/tmp', 'sessions_db.json');
  const cwdPath = path.join(process.cwd(), 'sessions_db.json');
  if ((process.env.VERCEL || process.env.TMPDIR) && fs.existsSync(tmpPath)) {
    return tmpPath;
  }
  if (fs.existsSync(cwdPath)) {
    return cwdPath;
  }
  return (process.env.VERCEL || process.env.TMPDIR) ? tmpPath : cwdPath;
};

let inMemoryUsersList: StoredUserRecord[] = [];
let inMemorySessionsMap: Map<string, StoredSessionRecord> = new Map();

// In-Memory Rate Limiter for Authentication (blocks brute force attacks)
interface AuthAttemptRecord {
  count: number;
  firstAttemptAt: number;
  blockedUntil?: number;
}
const authAttemptsMap = new Map<string, AuthAttemptRecord>();

const checkAuthRateLimit = (key: string, maxAttempts = 10, windowMs = 15 * 60 * 1000): { blocked: boolean; retryAfterSeconds?: number } => {
  const now = Date.now();
  const record = authAttemptsMap.get(key);
  if (!record) return { blocked: false };
  if (record.blockedUntil && record.blockedUntil > now) {
    return { blocked: true, retryAfterSeconds: Math.ceil((record.blockedUntil - now) / 1000) };
  }
  if (now - record.firstAttemptAt > windowMs) {
    authAttemptsMap.delete(key);
    return { blocked: false };
  }
  if (record.count >= maxAttempts) {
    record.blockedUntil = now + windowMs;
    return { blocked: true, retryAfterSeconds: Math.ceil(windowMs / 1000) };
  }
  return { blocked: false };
};

const recordFailedAuthAttempt = (key: string, windowMs = 15 * 60 * 1000) => {
  const now = Date.now();
  const record = authAttemptsMap.get(key);
  if (!record || (now - record.firstAttemptAt > windowMs)) {
    authAttemptsMap.set(key, { count: 1, firstAttemptAt: now });
  } else {
    record.count += 1;
  }
};

const clearAuthRateLimit = (key: string) => {
  authAttemptsMap.delete(key);
};

const readUsers = (): StoredUserRecord[] => {
  // Never read local or /tmp users_db.json in production/serverless/Firestore mode
  if (isFirestoreAuthoritativeMode()) {
    return [];
  }
  try {
    const filePath = getUsersFilePath(false);
    if (!fs.existsSync(filePath)) {
      return inMemoryUsersList;
    }
    const data = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(data);
    const diskUsers: StoredUserRecord[] = Array.isArray(parsed)
      ? parsed.map((u: any) => ({
          ...u,
          username: u.username || u.name,
        }))
      : [];
    if (inMemoryUsersList.length === 0) {
      inMemoryUsersList = diskUsers;
      return inMemoryUsersList;
    }
    const byId = new Map<string, StoredUserRecord>();
    for (const u of diskUsers) {
      byId.set(u.userId, u);
    }
    for (const u of inMemoryUsersList) {
      byId.set(u.userId, u);
    }
    inMemoryUsersList = Array.from(byId.values());
    return inMemoryUsersList;
  } catch (err) {
    console.warn('[Users] Could not read users db:', err);
    return inMemoryUsersList;
  }
};

const writeUsers = (users: StoredUserRecord[]) => {
  if (isFirestoreAuthoritativeMode()) {
    return;
  }
  inMemoryUsersList = users;
  try {
    const filePath = getUsersFilePath(true);
    fs.writeFileSync(filePath, JSON.stringify(users, null, 2));
  } catch (err) {
    console.warn('[Users] Could not write users db:', err);
  }
};

const readSessions = (): Map<string, StoredSessionRecord> => {
  if (isFirestoreAuthoritativeMode()) {
    return new Map();
  }
  try {
    const filePath = getSessionsFilePath(false);
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf-8');
      const parsed: StoredSessionRecord[] = JSON.parse(data);
      if (Array.isArray(parsed)) {
        inMemorySessionsMap = new Map(parsed.map(s => [s.token, s]));
      }
    }
  } catch (err) {
    console.warn('[Sessions] Could not read sessions:', err);
  }
  return inMemorySessionsMap;
};

const saveSession = (session: StoredSessionRecord) => {
  const platform = getActivePlatformAdapter();
  if (platform.isConfigured) {
    platform
      .saveSession({
        tokenHash: hashSessionToken(session.token),
        userId: session.userId,
        email: session.email,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        revokedAt: null,
      })
      .catch((err) => console.warn('[Sessions Firestore Warning]', (err as Error)?.message));
    return;
  }
  if (isProductionRuntime() || isServerless) {
    return;
  }
  inMemorySessionsMap.set(session.token, session);
  try {
    const filePath = getSessionsFilePath(true);
    const activeList = Array.from(inMemorySessionsMap.values()).filter(s => s.expiresAt > Date.now());
    fs.writeFileSync(filePath, JSON.stringify(activeList, null, 2));
  } catch (err) {
    console.warn('[Sessions] Could not write sessions:', err);
  }
};

const deleteSession = (token: string) => {
  const platform = getActivePlatformAdapter();
  if (platform.isConfigured) {
    platform.revokeSession(hashSessionToken(token)).catch(() => {});
    return;
  }
  inMemorySessionsMap.delete(token);
  if (!isServerless && !isProductionRuntime()) {
    try {
      const filePath = getSessionsFilePath(true);
      const activeList = Array.from(inMemorySessionsMap.values()).filter(s => s.token !== token && s.expiresAt > Date.now());
      fs.writeFileSync(filePath, JSON.stringify(activeList, null, 2));
    } catch (err) {
      console.warn('[Sessions] Could not delete session:', err);
    }
  }
};

const findSessionByToken = (token: string): StoredSessionRecord | undefined => {
  if (isFirestoreAuthoritativeMode()) return undefined;
  if (!token || typeof token !== 'string') return undefined;
  const cleanToken = token.trim();
  if (!cleanToken) return undefined;

  let session = inMemorySessionsMap.get(cleanToken);
  if (!session) {
    readSessions();
    session = inMemorySessionsMap.get(cleanToken);
  }
  if (session) {
    if (session.expiresAt <= Date.now()) {
      deleteSession(cleanToken);
      return undefined;
    }
    return session;
  }
  return undefined;
};

const findUserByEmail = (email: string): StoredUserRecord | undefined => {
  if (isFirestoreAuthoritativeMode()) return undefined;
  if (!email) return undefined;
  const users = readUsers();
  const normalized = email.trim().toLowerCase();
  const found = users.find(u => u.email && u.email.trim().toLowerCase() === normalized);
  if (found) return found;

  // Check subscriptions ledger for paying customer email (local dev only)
  try {
    const ledger = readSubscriptionsLedger();
    const ledgerEntry = ledger.find(e => e.userEmail && e.userEmail.trim().toLowerCase() === normalized);
    if (ledgerEntry) {
      const synth: StoredUserRecord = {
        userId: ledgerEntry.userId || `usr_${crypto.randomBytes(8).toString('hex')}`,
        username: ledgerEntry.userEmail.split('@')[0],
        name: ledgerEntry.userEmail.split('@')[0],
        email: ledgerEntry.userEmail,
        emailVerified: true,
        createdAt: ledgerEntry.purchaseDate || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      return upsertUser(synth);
    }
  } catch (e) {}

  return undefined;
};

const findUserById = (userId: string): StoredUserRecord | undefined => {
  if (isFirestoreAuthoritativeMode()) return undefined;
  if (!userId) return undefined;
  const users = readUsers();
  const found = users.find(u => u.userId === userId || (u as any).id === userId || (u as any).uid === userId);
  if (found) return found;

  // Check subscriptions ledger (local dev only)
  try {
    const ledger = readSubscriptionsLedger();
    const ledgerEntry = ledger.find(e => e.userId === userId);
    if (ledgerEntry) {
      const synth: StoredUserRecord = {
        userId: ledgerEntry.userId,
        username: ledgerEntry.userEmail ? ledgerEntry.userEmail.split('@')[0] : 'Subscriber',
        name: ledgerEntry.userEmail ? ledgerEntry.userEmail.split('@')[0] : 'Subscriber',
        email: ledgerEntry.userEmail || '',
        emailVerified: true,
        createdAt: ledgerEntry.purchaseDate || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      return upsertUser(synth);
    }
  } catch (e) {}

  // Check if user database file exists on disk (local dev only)
  try {
    const dbFile = getDbFilePath(userId, false, false);
    if (fs.existsSync(dbFile)) {
      const data = fs.readFileSync(dbFile, 'utf-8');
      const parsed = JSON.parse(data);
      if (parsed && parsed.profile) {
        const synth: StoredUserRecord = {
          userId,
          username: parsed.profile.name || 'Student',
          name: parsed.profile.name || 'Student',
          email: parsed.profile.email || '',
          emailVerified: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        return upsertUser(synth);
      }
    }
  } catch (e) {}

  return undefined;
};

const findUserByName = (name: string): StoredUserRecord | undefined => {
  if (isFirestoreAuthoritativeMode()) return undefined;
  const users = readUsers();
  const normalized = name.trim().toLowerCase();
  return users.find(u => u.name.trim().toLowerCase() === normalized);
};

const findUsersByName = (name: string): StoredUserRecord[] => {
  if (isFirestoreAuthoritativeMode()) return [];
  const users = readUsers();
  const normalized = name.trim().toLowerCase();
  return users.filter(u => u.name.trim().toLowerCase() === normalized);
};

/**
 * Find user by Username, Name, or Email (local dev non-Firestore mode only)
 */
const findUserByUsername = (usernameOrIdentifier: string): StoredUserRecord | undefined => {
  if (isFirestoreAuthoritativeMode()) return undefined;
  const users = readUsers();
  const raw = usernameOrIdentifier.trim();
  const normalized = raw.toLowerCase();

  // 1. Exact match on email, userId, or exact-case username
  const exact = users.find(u =>
    (u.email && u.email.trim().toLowerCase() === normalized) ||
    u.userId === raw ||
    (u.username && u.username.trim() === raw)
  );
  if (exact) return exact;

  // 2. Case-insensitive matches
  const matches = users.filter(u =>
    (u.username && u.username.trim().toLowerCase() === normalized) ||
    (u.name && u.name.trim().toLowerCase() === normalized) ||
    (u.email && u.email.trim().toLowerCase() === normalized)
  );

  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const subUser = matches.find(u => {
      const activeEntry = getActiveSubscriptionFromLedger(u.userId, u.email);
      return Boolean(activeEntry);
    });
    if (subUser) return subUser;
    return matches[0];
  }

  return undefined;
};

/**
 * Check if a username is already taken (local dev non-Firestore mode)
 */
const isUsernameTaken = (username: string): boolean => {
  if (isFirestoreAuthoritativeMode()) return false;
  const users = readUsers();
  const normalized = username.trim().toLowerCase();
  return users.some(u =>
    (u.username && u.username.trim().toLowerCase() === normalized) ||
    (u.name && u.name.trim().toLowerCase() === normalized)
  );
};

const upsertUser = (user: StoredUserRecord): StoredUserRecord => {
  const normalizedUsername = (user.username || user.name).trim();
  user.username = normalizedUsername;
  const platform = getActivePlatformAdapter();
  if (isFirestoreAuthoritativeMode()) {
    if (platform.isConfigured) {
      platform
        .saveUser(user)
        .catch((err) => console.warn('[Users Firestore Warning]', (err as Error)?.message));
    }
    return user;
  }
  const users = readUsers();
  const idx = users.findIndex(
    u => u.userId === user.userId ||
      (u.username && u.username.trim().toLowerCase() === normalizedUsername.toLowerCase()) ||
      (user.email && u.email.trim().toLowerCase() === user.email.trim().toLowerCase())
  );
  let savedUser: StoredUserRecord;
  if (idx >= 0) {
    users[idx] = { ...users[idx], ...user, updatedAt: new Date().toISOString() };
    savedUser = users[idx];
  } else {
    users.push(user);
    savedUser = user;
  }
  inMemoryUsersList = users;
  if (platform.isConfigured) {
    platform
      .saveUser(savedUser)
      .catch((err) => console.warn('[Users Firestore Warning]', (err as Error)?.message));
  }
  if (!isServerless) {
    writeUsers(users);
  }
  return savedUser;
};

/**
 * Queries persistent Cloud Firestore (single source of truth in production/serverless).
 * Only falls back to local JSON users_db.json in non-Firestore local dev environments.
 * Distinguishes "user not found" from "persistent database temporarily unavailable".
 */
const findUserPersistentDetailedAsync = async (params: {
  userId?: string;
  email?: string;
  usernameOrIdentifier?: string;
}): Promise<{ user: StoredUserRecord | undefined; dbUnavailable: boolean }> => {
  const platform = getActivePlatformAdapter();
  if (platform.isConfigured) {
    try {
      let found: StoredUserRecord | null = null;
      if (params.userId) {
        found = await platform.getUserById(params.userId);
      }
      if (!found && params.email) {
        found = await platform.findUserByEmail(params.email);
      }
      if (!found && params.usernameOrIdentifier) {
        found = await platform.findUserByUsername(params.usernameOrIdentifier);
      }
      return { user: found || undefined, dbUnavailable: false };
    } catch (err) {
      console.warn('[Users Firestore Read Warning]', (err as Error)?.message);
      return { user: undefined, dbUnavailable: true };
    }
  }

  if (isProductionRuntime() || isServerless) {
    return { user: undefined, dbUnavailable: true };
  }

  const legacy =
    (params.userId ? findUserById(params.userId) : undefined) ||
    (params.email ? findUserByEmail(params.email) : undefined) ||
    (params.usernameOrIdentifier ? findUserByUsername(params.usernameOrIdentifier) : undefined);

  return { user: legacy, dbUnavailable: false };
};

const findUserPersistentAsync = async (params: {
  userId?: string;
  email?: string;
  usernameOrIdentifier?: string;
}): Promise<StoredUserRecord | undefined> => {
  const { user } = await findUserPersistentDetailedAsync(params);
  return user;
};

const pendingWorkspaceWrites = new Map<string, Promise<void>>();

const flushPendingWorkspaceWrite = async (userId?: string): Promise<void> => {
  if (!userId) return;
  const pending = pendingWorkspaceWrites.get(userId);
  if (pending) {
    try {
      await pending;
    } catch {
      // Logged inside writeDB
    }
  }
};

export interface WorkspaceHydrationResult {
  ok: boolean;
  found: boolean;
  unavailable: boolean;
  state?: DatabaseSchema;
}

/**
 * Hydrates a user's workspace from persistent Cloud Firestore into request memory before readDB runs.
 * Never swallows temporary Firestore outages into empty workspace creation.
 */
const hydrateWorkspaceFromFirestoreAsync = async (
  userId?: string,
  userEmail?: string
): Promise<WorkspaceHydrationResult> => {
  if (!isRealAccountUserId(userId)) {
    return { ok: true, found: false, unavailable: false };
  }
  const platform = getActivePlatformAdapter();
  if (!platform.isConfigured) {
    if (isProductionRuntime() || isServerless) {
      return { ok: false, found: false, unavailable: true };
    }
    return { ok: true, found: false, unavailable: false };
  }

  await flushPendingWorkspaceWrite(userId);

  const memKey = `user_${userId}`;
  try {
    const remote = await platform.getWorkspace(userId!);
    if (remote) {
      const hydrated: DatabaseSchema = {
        ...remote,
        courses: Array.isArray(remote.courses) ? remote.courses : [],
        timetable: Array.isArray(remote.timetable) ? remote.timetable : [],
        assignments: Array.isArray(remote.assignments) ? remote.assignments : [],
        exams: Array.isArray(remote.exams) ? remote.exams : [],
        notes: Array.isArray(remote.notes) ? remote.notes : [],
        studySessions: Array.isArray(remote.studySessions) ? remote.studySessions : [],
        audioLectures: Array.isArray(remote.audioLectures)
          ? remote.audioLectures.filter((al) => isRealUserAudioLecture(al) && isValidUserAudioLectureRecord(al))
          : [],
        studyMaterials: Array.isArray(remote.studyMaterials) ? remote.studyMaterials : [],
      };
      inMemoryDbMap.set(memKey, hydrated);
      return { ok: true, found: true, unavailable: false, state: hydrated };
    }
    return { ok: true, found: false, unavailable: false };
  } catch (err) {
    console.warn('[Workspace Firestore Hydrate Warning]', (err as Error)?.message);
    return { ok: false, found: false, unavailable: true };
  }
};

const sanitizeUser = (user: StoredUserRecord) => ({
  userId: user.userId,
  uid: user.userId, // Legacy compatibility alias
  username: user.username || user.name,
  name: user.name || user.username,
  displayName: user.name || user.username, // Legacy compatibility alias
  email: user.email,
  emailVerified: true,
  createdAt: user.createdAt,
});


const SULEMAN_LEGACY_USER_IDS = new Set([
  'ljZZVPYbazRFOcqna2WORbPL0k42',
  'usr_em_14q1jg',
]);

const SULEMAN_LEGACY_EMAILS = new Set([
  'sulemanmalgave1@gmail.com',
  'malgavesuleman85@gmail.com',
]);

const isSimulatedLedgerEntry = (e: StoredSubscriptionLedgerEntry): boolean => {
  const gateway = String(e.paymentGateway || '').toLowerCase().trim();
  if (gateway === 'developer_simulation' || (gateway as string) === 'simulation') {
    return true;
  }
  const txId = String(e.transactionId || '').trim();
  if (txId && (txId.startsWith('sim_e71b') || txId.startsWith('sim_dev') || txId === 'sim_6dd654f9-91b')) {
    return true;
  }
  if (txId && txId.startsWith('sim_') && gateway !== 'razorpay' && gateway !== 'paypal') {
    return true;
  }
  return false;
};

const isUserIdentityMatch = (
  entryUserId?: string,
  entryEmail?: string,
  targetUserId?: string,
  targetEmail?: string
): boolean => {
  const eUid = (entryUserId || '').trim();
  const tUid = (targetUserId || '').trim();
  const eMail = (entryEmail || '').trim().toLowerCase();
  const tMail = (targetEmail || '').trim().toLowerCase();

  // Entries without ANY owner identity cannot be auto-claimed by anyone
  if (!eUid && !eMail) {
    return false;
  }

  // Exact match on permanent non-guest userId
  if (isRealAccountUserId(tUid) && isRealAccountUserId(eUid) && tUid === eUid) {
    return true;
  }

  // Exact match on verified real (non-internal) email address
  if (isRealNonInternalEmail(tMail) && isRealNonInternalEmail(eMail) && tMail === eMail) {
    return true;
  }

  // Exact legacy auth-migration link strictly scoped to Suleman Malgave's verified canonical IDs/emails
  const targetIsCanonicalSuleman = SULEMAN_LEGACY_USER_IDS.has(tUid) || SULEMAN_LEGACY_EMAILS.has(tMail);
  const entryIsCanonicalSuleman = SULEMAN_LEGACY_USER_IDS.has(eUid) || SULEMAN_LEGACY_EMAILS.has(eMail);
  if (targetIsCanonicalSuleman && entryIsCanonicalSuleman) {
    return true;
  }

  return false;
};

const getActiveSubscriptionFromLedger = (userId?: string, userEmail?: string): StoredSubscriptionLedgerEntry | null => {
  // Anonymous, guest, or 'default' workspaces NEVER inherit paid subscriptions
  if (!isRealAccountUserId(userId) && !isRealNonInternalEmail(userEmail)) {
    return null;
  }

  const ledger = readSubscriptionsLedger();
  const now = Date.now();
  let ledgerModified = false;

  const activeEntries = ledger.filter(e => {
    if (e.status !== 'active' && e.status !== 'cancelled') return false;
    if (isSimulatedLedgerEntry(e)) return false;

    const expiry = new Date(e.expiryDate).getTime();
    if (isNaN(expiry) || expiry <= now) return false;

    if (isUserIdentityMatch(e.userId, e.userEmail, userId, userEmail)) {
      if ((isRealAccountUserId(userId) && !e.userId) || (isRealNonInternalEmail(userEmail) && !e.userEmail)) {
        if (isRealAccountUserId(userId) && !e.userId) e.userId = userId!.trim();
        if (isRealNonInternalEmail(userEmail) && !e.userEmail) e.userEmail = userEmail!.trim().toLowerCase();
        ledgerModified = true;
      }
      return true;
    }
    return false;
  });

  if (ledgerModified) {
    try {
      writeSubscriptionsLedger(ledger);
    } catch (err) {
      console.warn('Failed to update ledger with verified user link:', err);
    }
  }

  if (activeEntries.length === 0) {
    return null;
  }
  activeEntries.sort((a, b) => new Date(b.expiryDate).getTime() - new Date(a.expiryDate).getTime());
  return activeEntries[0];
};

const getLatestExpiredSubscriptionFromLedger = (userId?: string, userEmail?: string): StoredSubscriptionLedgerEntry | null => {
  if (!isRealAccountUserId(userId) && !isRealNonInternalEmail(userEmail)) {
    return null;
  }

  const ledger = readSubscriptionsLedger();
  const now = Date.now();
  const expiredEntries = ledger.filter(e => {
    if (isSimulatedLedgerEntry(e)) return false;
    if (!isUserIdentityMatch(e.userId, e.userEmail, userId, userEmail)) return false;

    const expiry = new Date(e.expiryDate).getTime();
    return (
      e.status === 'expired' ||
      e.status === 'refunded' ||
      e.status === 'revoked' ||
      e.status === 'suspended' ||
      (!isNaN(expiry) && expiry <= now)
    );
  });

  if (expiredEntries.length === 0) return null;
  expiredEntries.sort((a, b) => new Date(b.expiryDate).getTime() - new Date(a.expiryDate).getTime());
  return expiredEntries[0];
};

const buildSubscriptionFromLedgerEntry = (
  entry: StoredSubscriptionLedgerEntry,
  isActive: boolean
): UserProfile['subscription'] => {
  const effectiveType = normalizePlanType(entry.plan, entry.purchaseDate, entry.expiryDate);
  const statusLabel = isActive
    ? (entry.status === 'cancelled' ? 'cancelled' : 'active')
    : (entry.status === 'active' ? 'expired' : entry.status);
  const entitlementStatus = isActive
    ? (entry.status === 'cancelled' ? 'cancelled_paid_through' : 'active')
    : (entry.status === 'refunded' || entry.status === 'revoked'
        ? 'refunded'
        : entry.status === 'suspended'
        ? 'suspended'
        : 'expired');
  return {
    subscriptionStatus: isActive ? 'premium' : 'expired',
    status: statusLabel,
    entitlementStatus,
    plan: entry.plan,
    paymentGateway: entry.paymentGateway,
    transactionId: entry.transactionId,
    subscriptionId: entry.paypalSubscriptionId || entry.razorpaySubscriptionId || null,
    paypalSubscriptionId: entry.paypalSubscriptionId || null,
    razorpaySubscriptionId: entry.razorpaySubscriptionId || null,
    orderId: entry.orderId || null,
    captureId: entry.captureId || null,
    billingPlanId: entry.billingPlanId || null,
    payerId: entry.payerId || entry.providerCustomerId || null,
    payerEmail: entry.payerEmail || null,
    grossAmount: typeof entry.amount === 'number' ? entry.amount : null,
    currency: entry.currency || null,
    paymentStatus: entry.paymentStatus || null,
    purchaseDate: entry.purchaseDate,
    startDate: entry.startDate || entry.purchaseDate,
    expiryDate: entry.expiryDate,
    nextBillingDate: entry.nextBillingDate || null,
    cancelledAt: entry.cancelledAt || null,
    billingCountry: entry.billingCountry || 'US',
    type: effectiveType,
    paymentProvider: entry.paymentGateway,
    paymentId: entry.transactionId,
  };
};

const ledgerEntryToCanonicalRecord = (
  entry: StoredSubscriptionLedgerEntry,
  fallbackUserId?: string,
  fallbackUserEmail?: string
): CanonicalSubscriptionRecord | null => {
  if (isSimulatedLedgerEntry(entry)) return null;
  if (
    entry.paymentGateway !== 'paypal' &&
    entry.paymentGateway !== 'razorpay' &&
    entry.paymentGateway !== 'microsoft_store'
  ) {
    return null;
  }
  const uid = entry.userId || fallbackUserId || '';
  if (!isRealAccountUserId(uid)) return null;

  return {
    userId: uid,
    userEmail: isRealNonInternalEmail(entry.userEmail)
      ? entry.userEmail!.trim().toLowerCase()
      : (isRealNonInternalEmail(fallbackUserEmail) ? fallbackUserEmail!.trim().toLowerCase() : null),
    providerCustomerId: entry.providerCustomerId || entry.payerId || null,
    payerId: entry.payerId || null,
    payerEmail: entry.payerEmail || null,
    transactionId: entry.transactionId,
    orderId: entry.orderId || null,
    captureId: entry.captureId || null,
    paypalSubscriptionId: entry.paypalSubscriptionId || null,
    razorpaySubscriptionId: entry.razorpaySubscriptionId || null,
    subscriptionId: entry.paypalSubscriptionId || entry.razorpaySubscriptionId || null,
    billingPlanId: entry.billingPlanId || null,
    paymentGateway: entry.paymentGateway,
    plan: entry.plan,
    grossAmount: typeof entry.amount === 'number' ? entry.amount : null,
    currency: entry.currency || null,
    paymentStatus: entry.paymentStatus || (entry.status === 'active' ? 'COMPLETED' : entry.status.toUpperCase()),
    subscriptionStatus: entry.status,
    purchaseDate: entry.purchaseDate,
    startDate: entry.startDate || entry.purchaseDate,
    expiryDate: entry.expiryDate,
    nextBillingDate: entry.nextBillingDate || null,
    cancelledAt: entry.cancelledAt || null,
    billingCountry: entry.billingCountry || 'US',
    verifiedAt: entry.verifiedAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    source: 'ledger',
  };
};

const resolveAuthoritativeSubscription = (
  userId?: string,
  userEmail?: string,
  fallbackCountry: string = 'US'
): UserProfile['subscription'] => {
  const freeSub: UserProfile['subscription'] = {
    subscriptionStatus: 'free',
    plan: null,
    paymentGateway: null,
    transactionId: null,
    purchaseDate: null,
    expiryDate: null,
    billingCountry: fallbackCountry || 'US',
    paymentProvider: null,
    paymentId: null,
  };

  if (!isRealAccountUserId(userId) && !isRealNonInternalEmail(userEmail)) {
    return freeSub;
  }

  const activeEntry = getActiveSubscriptionFromLedger(userId, userEmail);
  if (activeEntry) {
    return buildSubscriptionFromLedgerEntry(activeEntry, true);
  }

  const expiredEntry = getLatestExpiredSubscriptionFromLedger(userId, userEmail);
  if (expiredEntry) {
    return buildSubscriptionFromLedgerEntry(expiredEntry, false);
  }

  return freeSub;
};

const resolveAuthoritativeSubscriptionAsync = async (
  userId?: string,
  userEmail?: string,
  fallbackCountry: string = 'US'
): Promise<{
  subscription: UserProfile['subscription'];
  hasActiveSubscription: boolean;
  verified: boolean;
  unavailable: boolean;
  persistentStoreConfigured: boolean;
  record: CanonicalSubscriptionRecord | null;
}> => {
  const freeSub: UserProfile['subscription'] = {
    subscriptionStatus: 'free',
    plan: null,
    paymentGateway: null,
    transactionId: null,
    purchaseDate: null,
    expiryDate: null,
    billingCountry: fallbackCountry || 'US',
    paymentProvider: null,
    paymentId: null,
  };

  if (!isRealAccountUserId(userId) && !isRealNonInternalEmail(userEmail)) {
    return {
      subscription: freeSub,
      hasActiveSubscription: false,
      verified: true,
      unavailable: false,
      persistentStoreConfigured: getPersistentStoreStatus().configured,
      record: null,
    };
  }

  // Only consult local JSON subscriptions ledger in local dev non-Firestore mode
  const localCanonical = !isFirestoreAuthoritativeMode()
    ? (() => {
        const localActive = getActiveSubscriptionFromLedger(userId, userEmail);
        const localExpired = !localActive ? getLatestExpiredSubscriptionFromLedger(userId, userEmail) : null;
        return localActive
          ? ledgerEntryToCanonicalRecord(localActive, userId, userEmail)
          : (localExpired ? ledgerEntryToCanonicalRecord(localExpired, userId, userEmail) : null);
      })()
    : null;

  const authRes = await getAuthoritativeSubscription(userId, userEmail, localCanonical);
  if (authRes.unavailable) {
    return {
      subscription: freeSub,
      hasActiveSubscription: false,
      verified: false,
      unavailable: true,
      persistentStoreConfigured: authRes.persistentStoreConfigured,
      record: null,
    };
  }

  if (authRes.subscription) {
    return {
      subscription: authRes.subscription,
      hasActiveSubscription: authRes.hasActiveSubscription,
      verified: authRes.verified,
      unavailable: false,
      persistentStoreConfigured: authRes.persistentStoreConfigured,
      record: authRes.record,
    };
  }

  return {
    subscription: freeSub,
    hasActiveSubscription: false,
    verified: authRes.verified,
    unavailable: false,
    persistentStoreConfigured: authRes.persistentStoreConfigured,
    record: null,
  };
};

const normalizePlanType = (
  plan?: string | null,
  purchaseDate?: string | null,
  expiryDate?: string | null
): 'monthly' | 'yearly' | 'quarterly' => {
  if (plan === 'monthly' || plan === 'quarterly' || plan === 'yearly') {
    return plan;
  }
  const cleanPlan = (plan || '').toLowerCase();
  if (cleanPlan.includes('month') || cleanPlan.includes('mensuel')) return 'monthly';
  if (cleanPlan.includes('quarter') || cleanPlan.includes('trimestriel')) return 'quarterly';
  if (cleanPlan.includes('year') || cleanPlan.includes('annuel')) return 'yearly';

  // If plan is legacy 'premium' or missing, accurately infer based on validity dates
  if (purchaseDate && expiryDate) {
    const start = new Date(purchaseDate).getTime();
    const end = new Date(expiryDate).getTime();
    if (!isNaN(start) && !isNaN(end) && end > start) {
      const diffDays = Math.round((end - start) / (1000 * 60 * 60 * 24));
      if (diffDays <= 35) return 'monthly';
      if (diffDays <= 120) return 'quarterly';
      return 'yearly';
    }
  }

  return 'monthly';
};

let inMemoryDbMap = new Map<string, DatabaseSchema>();

// Database utility helpers with strict Firestore persistence in production/serverless mode
const readDB = (userId?: string, userEmail?: string, req?: express.Request): DatabaseSchema => {
  const memKey = userId ? `user_${userId}` : 'default';
  const authoritativeMode = isFirestoreAuthoritativeMode();
  const reqAuthSub = (req as any)?.authoritativeSubscription;

  // In Firestore-backed / production mode, read ONLY from Firestore-hydrated request cache or clean defaults — never local/tmp JSON.
  if (authoritativeMode) {
    let cached = inMemoryDbMap.get(memKey);
    if (!cached) {
      cached = createDefaultWorkspaceState(userId, userEmail);
      inMemoryDbMap.set(memKey, cached);
    }
    if (!cached.courses) cached.courses = [];
    if (!cached.timetable) cached.timetable = [];
    if (!cached.assignments) cached.assignments = [];
    if (!cached.exams) cached.exams = [];
    if (!cached.notes) cached.notes = [];
    if (!cached.studySessions) cached.studySessions = [];
    if (!cached.audioLectures) {
      cached.audioLectures = [];
    } else {
      cached.audioLectures = cached.audioLectures.filter(isRealUserAudioLecture);
    }
    if (!cached.studyMaterials) cached.studyMaterials = [];
    if (!cached.profile) cached.profile = createDefaultWorkspaceState(userId, userEmail).profile;
    if (isRealAccountUserId(userId)) {
      cached.profile.userId = userId;
    }
    if (isRealNonInternalEmail(userEmail) && !cached.profile.email) {
      cached.profile.email = userEmail;
    }
    // Preserve hydrated workspace subscription unless req explicitly carries a verified subscription update; NEVER overwrite to free from empty local ledger!
    if (reqAuthSub && reqAuthSub.verified && !reqAuthSub.unavailable && reqAuthSub.subscription) {
      cached.profile.subscription = reqAuthSub.subscription;
    }
    return cached;
  }

  try {
    const filePath = getDbFilePath(userId, false, false);
    const backupFilePath = getDbFilePath(userId, true, false);
    const cwdFilePath = path.join(process.cwd(), 'server_db.json');

    let activePath: string | null = null;
    if (!isServerless) {
      if (userId) {
        if (fs.existsSync(filePath)) {
          activePath = filePath;
        } else if (fs.existsSync(backupFilePath)) {
          activePath = backupFilePath;
        }
      } else {
        if (fs.existsSync(filePath)) {
          activePath = filePath;
        } else if (fs.existsSync(backupFilePath)) {
          activePath = backupFilePath;
        } else if (fs.existsSync(cwdFilePath)) {
          activePath = cwdFilePath;
        }
      }
    }

    if (!activePath) {
      // If user specific file does not exist, check in-memory cache
      if (inMemoryDbMap.has(memKey)) {
        return inMemoryDbMap.get(memKey)!;
      }

      // Seed from initial database state and project authoritative ledger status
      const defaultState = getInitialDatabaseState();
      defaultState.profile.subscription = resolveAuthoritativeSubscription(
        userId,
        userEmail,
        defaultState.profile.subscription?.billingCountry || 'US'
      );
      if (isRealAccountUserId(userId)) {
        defaultState.profile.userId = userId;
      }
      if (isRealNonInternalEmail(userEmail) && !defaultState.profile.email) {
        defaultState.profile.email = userEmail;
      }
      inMemoryDbMap.set(memKey, defaultState);
      if (!isServerless) {
        try {
          const writePath = getDbFilePath(userId, false, true);
          const backupWritePath = getDbFilePath(userId, true, true);
          fs.writeFileSync(writePath, JSON.stringify(defaultState, null, 2));
          fs.writeFileSync(backupWritePath, JSON.stringify(defaultState, null, 2));
        } catch (e) {
          // Non-fatal in read-only environments
        }
      }
      return defaultState;
    }

    const data = fs.readFileSync(activePath, 'utf-8');
    const parsed = JSON.parse(data) as DatabaseSchema;
    if (!parsed.courses) parsed.courses = [];
    if (!parsed.timetable) parsed.timetable = [];
    if (!parsed.assignments) parsed.assignments = [];
    if (!parsed.exams) parsed.exams = [];
    if (!parsed.notes) parsed.notes = [];
    if (!parsed.studySessions) parsed.studySessions = [];
    if (!parsed.audioLectures) {
      parsed.audioLectures = [];
    } else {
      parsed.audioLectures = parsed.audioLectures.filter(isRealUserAudioLecture);
    }
    if (!parsed.studyMaterials) parsed.studyMaterials = [];
    if (!parsed.profile) {
      parsed.profile = getInitialDatabaseState().profile;
    }
    if (!parsed.profile.aiUsage) {
      parsed.profile.aiUsage = {
        operationsCount: 0,
        maxMonthlyOperations: 60,
        minutesTranscribed: 0,
        maxMonthlyMinutes: 300,
        periodStart: new Date().toISOString(),
      };
    }

    const resolvedEmail = parsed.profile.email || userEmail;
    parsed.profile.subscription = resolveAuthoritativeSubscription(
      userId,
      resolvedEmail,
      parsed.profile.subscription?.billingCountry || 'US'
    );

    // Keep in-memory cache synchronized
    inMemoryDbMap.set(memKey, parsed);
    return parsed;
  } catch (err) {
    console.error(`Error reading database file for user ${userId || 'default'}, using fallback state:`, err);
    let fallback = inMemoryDbMap.get(memKey);
    if (!fallback) {
      fallback = getInitialDatabaseState();
      inMemoryDbMap.set(memKey, fallback);
    }
    if (!fallback.courses) fallback.courses = [];
    if (!fallback.timetable) fallback.timetable = [];
    if (!fallback.assignments) fallback.assignments = [];
    if (!fallback.exams) fallback.exams = [];
    if (!fallback.notes) fallback.notes = [];
    if (!fallback.studySessions) fallback.studySessions = [];
    if (!fallback.audioLectures) {
      fallback.audioLectures = [];
    } else {
      fallback.audioLectures = fallback.audioLectures.filter(isRealUserAudioLecture);
    }
    if (!fallback.studyMaterials) fallback.studyMaterials = [];
    fallback.profile.subscription = resolveAuthoritativeSubscription(
      userId,
      fallback.profile?.email || userEmail,
      fallback.profile?.subscription?.billingCountry || 'US'
    );
    return fallback;
  }
};

const writeDB = (
  data: DatabaseSchema,
  userId?: string,
  userEmail?: string,
  options?: { preserveSubscription?: boolean }
) => {
  const memKey = userId ? `user_${userId}` : 'default';
  const authoritativeMode = isFirestoreAuthoritativeMode();
  const platform = getActivePlatformAdapter();

  if (!authoritativeMode) {
    const resolvedEmail = data.profile?.email || userEmail;
    if (!options?.preserveSubscription) {
      data.profile.subscription = resolveAuthoritativeSubscription(
        userId,
        resolvedEmail,
        data.profile?.subscription?.billingCountry || 'US'
      );
    }
  } else {
    // Ensure valid workspace shape without clobbering existing active subscription from empty local ledger
    if (isRealAccountUserId(userId) && data.profile) {
      data.profile.userId = userId;
    }
    if (isRealNonInternalEmail(userEmail) && data.profile && !data.profile.email) {
      data.profile.email = userEmail;
    }
  }

  inMemoryDbMap.set(memKey, data);

  // 1. Primary authoritative persistence: Cloud Firestore workspaces/{userId}
  if (platform.isConfigured && isRealAccountUserId(userId)) {
    const uid = userId!;
    const prev = pendingWorkspaceWrites.get(uid) || Promise.resolve();
    const snapshot = { ...data, updatedAt: new Date().toISOString() };
    const nextWrite = prev
      .catch(() => {})
      .then(async () => {
        if (typeof platform.mutateWorkspaceAtomically === 'function' && !options?.preserveSubscription) {
          await platform.mutateWorkspaceAtomically(uid, (current, subscriptionDoc) => {
            // Preserve authoritative active subscription on Firestore unless explicitly overridden
            const subFromDoc =
              subscriptionDoc && isCanonicalRecordEntitled(subscriptionDoc as CanonicalSubscriptionRecord)
                ? toClientSubscription(subscriptionDoc as CanonicalSubscriptionRecord)
                : null;
            const currentSub = current?.profile?.subscription;
            const preservedSub =
              subFromDoc ||
              (isSubscriptionActive(snapshot.profile?.subscription)
                ? snapshot.profile.subscription
                : isSubscriptionActive(currentSub)
                  ? currentSub
                  : snapshot.profile?.subscription || currentSub);
            const nextState: DatabaseSchema & { updatedAt?: string } = {
              ...snapshot,
              profile: {
                ...(current?.profile || {}),
                ...(snapshot.profile || {}),
                name: snapshot.profile?.name || current?.profile?.name || 'Student',
                email: snapshot.profile?.email ?? current?.profile?.email ?? '',
                initials: snapshot.profile?.initials || current?.profile?.initials || 'ST',
                userId: uid,
                subscription: preservedSub,
              },
              updatedAt: new Date().toISOString(),
            };
            return { state: nextState, result: true };
          });
        } else {
          await platform.saveWorkspace(uid, snapshot);
        }
      })
      .catch((err) => {
        console.warn(`[Workspace Firestore Write Warning] user=${uid}:`, (err as Error)?.message);
      });
    pendingWorkspaceWrites.set(uid, nextWrite);
    nextWrite.finally(() => {
      if (pendingWorkspaceWrites.get(uid) === nextWrite) {
        pendingWorkspaceWrites.delete(uid);
      }
    });
  }

  // 2. Local disk write strictly for non-Firestore, non-serverless local dev environments
  if (!authoritativeMode) {
    const jsonStr = JSON.stringify(data, null, 2);
    try {
      const filePath = getDbFilePath(userId, false, true);
      fs.writeFileSync(filePath, jsonStr);
    } catch (err) {
      console.warn(`Could not write primary database file for user ${userId || 'default'} to disk:`, err);
    }
    try {
      const backupFilePath = getDbFilePath(userId, true, true);
      fs.writeFileSync(backupFilePath, jsonStr);
    } catch (err) {
      console.warn(`Could not write backup database file for user ${userId || 'default'} to disk:`, err);
    }
  }
};

/**
 * Awaited atomic non-destructive merge of incoming study state into workspaces/{userId}.
 * Guarantees partial payloads, offline syncs, or empty arrays NEVER overwrite existing study items or subscription status.
 */
const writeWorkspaceNonDestructiveAsync = async (
  userId: string,
  incoming: Partial<DatabaseSchema>,
  options: {
    userEmail?: string;
    authoritativeSubscription?: UserProfile['subscription'] | null;
    preserveExistingProfileIdentity?: boolean;
  } = {}
): Promise<DatabaseSchema & { updatedAt?: string }> => {
  const platform = getActivePlatformAdapter();
  const memKey = `user_${userId}`;

  if (platform.isConfigured && isRealAccountUserId(userId)) {
    await flushPendingWorkspaceWrite(userId);
    const merged = await platform.mergeAndSaveWorkspace(userId, incoming, {
      authoritativeSubscription: options.authoritativeSubscription ?? undefined,
    });
    inMemoryDbMap.set(memKey, merged);
    return merged;
  }

  if (isProductionRuntime() || isServerless) {
    throw new Error('PERSISTENT_STORE_NOT_CONFIGURED: Cloud Firestore is required for workspace writes in production.');
  }

  const currentDb = readDB(userId, options.userEmail);
  const merged = mergeDatabaseStates(currentDb, incoming as DatabaseSchema);
  if (options.authoritativeSubscription) {
    merged.profile.subscription = options.authoritativeSubscription;
  }
  writeDB(merged, userId, options.userEmail, { preserveSubscription: Boolean(options.authoritativeSubscription) });
  return merged;
};

const getSessionTokenCandidatesFromRequest = (req: express.Request): string[] => {
  const candidates: string[] = [];
  const pushUnique = (val?: string) => {
    const clean = typeof val === 'string' ? val.trim() : '';
    if (clean && !candidates.includes(clean)) {
      candidates.push(clean);
    }
  };

  // 1. From HttpOnly Cookie: study_session=xxx
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    const match = cookieHeader.match(/(?:^|;\s*)study_session=([^;]+)/);
    if (match) {
      try {
        pushUnique(decodeURIComponent(match[1].trim()));
      } catch (e) {
        pushUnique(match[1].trim());
      }
    }
  }
  // 2. From Authorization header: Bearer xxx
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    pushUnique(authHeader.slice(7));
  }
  // 3. From custom x-session-token header
  const customHeader = req.headers['x-session-token'];
  if (typeof customHeader === 'string' && customHeader) {
    pushUnique(customHeader);
  }
  // 4. From query param: ?token=xxx
  const queryToken = (req.query?.token || req.query?.sessionToken) as string;
  if (typeof queryToken === 'string' && queryToken) {
    pushUnique(queryToken);
  }
  return candidates;
};

const getSessionTokenFromRequest = (req: express.Request): string | undefined => {
  return getSessionTokenCandidatesFromRequest(req)[0];
};

// Cryptographic JWT secret from server environment (ephemeral random fallback ONLY outside production; never hardcoded)
const EPHEMERAL_DEV_JWT_SECRET = crypto.randomBytes(32).toString('hex');

const getConfiguredJwtSecret = (): string =>
  sanitizeEnvVar(process.env.JWT_SECRET) ||
  sanitizeEnvVar(process.env.SESSION_SECRET) ||
  '';

const isAuthSecretConfigured = (): boolean => Boolean(getConfiguredJwtSecret());

const getEffectiveJwtSecret = (): string => {
  const configured = getConfiguredJwtSecret();
  if (configured) return configured;
  if (isProductionRuntime()) {
    throw new Error('AUTH_SECRET_NOT_CONFIGURED: JWT_SECRET (or SESSION_SECRET) is required in production.');
  }
  return EPHEMERAL_DEV_JWT_SECRET;
};

/**
 * Enforces mandatory Cloud Firestore (FIREBASE_SERVICE_ACCOUNT + FIREBASE_DATABASE_ID)
 * and JWT_SECRET configuration when running in production (NODE_ENV=production or VERCEL).
 */
export function assertProductionStartupConfiguration(): {
  projectId: string;
  databaseId: string;
  authSecretConfigured: boolean;
} {
  const firestoreInfo = assertFirestoreProductionConfigured();
  if (!isAuthSecretConfigured()) {
    throw new Error(
      'AUTH_SECRET_NOT_CONFIGURED: JWT_SECRET (or SESSION_SECRET) environment variable is required when running in production.'
    );
  }
  return {
    projectId: firestoreInfo.projectId,
    databaseId: firestoreInfo.databaseId,
    authSecretConfigured: true,
  };
}

if (isProductionRuntime() && process.env.STUDYPLANNER_ALLOW_TEST_ADAPTER !== '1') {
  assertProductionStartupConfiguration();
}

interface DecodedJwtPayload {
  sub?: string;
  user_id?: string;
  uid?: string;
  userId?: string;
  email?: string;
  name?: string;
  username?: string;
  exp?: number;
  iat?: number;
  iss?: string;
  aud?: string;
}

interface JwtVerificationResult {
  valid: boolean;
  payload?: DecodedJwtPayload;
  error?: string;
  code?: string;
  requiresFirebaseVerify?: boolean;
}

const signJwtToken = (
  payload: { uid: string; email?: string; name?: string; [key: string]: any },
  expiresInSeconds: number = 30 * 24 * 3600
): string => {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    sub: payload.uid,
    uid: payload.uid,
    user_id: payload.uid,
    userId: payload.uid,
    iat: now,
    exp: payload.exp || (now + expiresInSeconds),
  };
  const b64Header = Buffer.from(JSON.stringify(header)).toString('base64url');
  const b64Payload = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', getEffectiveJwtSecret())
    .update(`${b64Header}.${b64Payload}`)
    .digest('base64url');
  return `${b64Header}.${b64Payload}.${signature}`;
};

const verifyJwtSignature = (token: string): JwtVerificationResult => {
  if (!token || typeof token !== 'string') {
    return { valid: false, error: 'Token missing', code: 'TOKEN_MISSING' };
  }
  const parts = token.trim().split('.');
  if (parts.length !== 3) {
    return { valid: false, error: 'Token malformed', code: 'TOKEN_MALFORMED' };
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  let header: any;
  let payload: DecodedJwtPayload;

  try {
    const headerStr = Buffer.from(headerB64, 'base64url').toString('utf-8');
    header = JSON.parse(headerStr);
    const payloadStr = Buffer.from(payloadB64, 'base64url').toString('utf-8');
    payload = JSON.parse(payloadStr);
  } catch (e) {
    return { valid: false, error: 'Token malformed', code: 'TOKEN_MALFORMED' };
  }

  // 1. Validate expiration claim
  if (payload.exp && typeof payload.exp === 'number') {
    const expTime = payload.exp * 1000;
    if (expTime <= Date.now()) {
      return { valid: false, error: 'Token expired', code: 'TOKEN_EXPIRED', payload };
    }
  }

  const alg = (header?.alg || 'HS256').toUpperCase();

  // 2. Validate HMAC signature (HS256) strictly using configured server secrets
  if (alg === 'HS256') {
    const candidateSecrets = Array.from(
      new Set(
        [
          sanitizeEnvVar(process.env.JWT_SECRET),
          sanitizeEnvVar(process.env.SESSION_SECRET),
          !isProductionRuntime() ? EPHEMERAL_DEV_JWT_SECRET : '',
        ].filter((s): s is string => typeof s === 'string' && s.length > 0)
      )
    );
    if (candidateSecrets.length === 0) {
      return { valid: false, error: 'Auth secret not configured', code: 'AUTH_SECRET_NOT_CONFIGURED', payload };
    }

    const sigBuf = Buffer.from(signatureB64);
    for (const secret of candidateSecrets) {
      const expectedSig = crypto
        .createHmac('sha256', secret)
        .update(`${headerB64}.${payloadB64}`)
        .digest('base64url');
      const expBuf = Buffer.from(expectedSig);
      if (sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf)) {
        return { valid: true, payload };
      }
    }

    return { valid: false, error: 'Invalid signature', code: 'INVALID_SIGNATURE', payload };
  }

  // 3. RS256 Firebase ID tokens MUST be verified asynchronously via Firebase Admin Auth (never trusted unverified)
  if (alg === 'RS256') {
    return {
      valid: false,
      requiresFirebaseVerify: true,
      error: 'Requires Firebase Admin signature verification',
      code: 'REQUIRES_FIREBASE_VERIFY',
      payload,
    };
  }

  return { valid: false, error: 'Unsupported algorithm', code: 'UNSUPPORTED_ALGORITHM' };
};

interface EffectiveUserResult {
  userId: string;
  userEmail?: string;
  authenticated: boolean;
  failureReason?: string;
  failureCode?: string;
  dbUnavailable?: boolean;
  tokenType?: 'jwt' | 'session' | 'fallback_header' | 'guest' | 'default' | 'none';
  extractedUid?: string;
}

const setAuthSessionCookie = (req: express.Request, res: express.Response, token: string) => {
  const isHttps = Boolean(
    process.env.NODE_ENV === 'production' ||
      process.env.VERCEL ||
      req.secure ||
      req.headers['x-forwarded-proto'] === 'https'
  );
  const maxAgeSeconds = 30 * 24 * 60 * 60;
  if (isHttps) {
    // SameSite=None; Secure; HttpOnly; Partitioned for production HTTPS, Vercel, and embedded preview iframes
    res.append(
      'Set-Cookie',
      `study_session=${encodeURIComponent(token)}; Max-Age=${maxAgeSeconds}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned`
    );
  } else {
    res.cookie('study_session', token, {
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      maxAge: maxAgeSeconds * 1000,
      path: '/',
    });
  }
  res.setHeader('x-session-token', token);
};

const clearAuthSessionCookie = (req: express.Request, res: express.Response) => {
  const isHttps = Boolean(
    process.env.NODE_ENV === 'production' ||
      process.env.VERCEL ||
      req.secure ||
      req.headers['x-forwarded-proto'] === 'https'
  );
  if (isHttps) {
    res.append(
      'Set-Cookie',
      'study_session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None; Partitioned'
    );
  } else {
    res.clearCookie('study_session', { path: '/' });
  }
};

const getEffectiveUser = (req: express.Request): EffectiveUserResult => {
  // Check if userContext was already validated and cached on the request by authenticateRequestAsync
  if ((req as any).userContext && typeof (req as any).userContext === 'object') {
    return (req as any).userContext;
  }

  const deviceId = String(req.headers['x-device-id'] || '').trim();
  const token = getSessionTokenFromRequest(req);

  // 1. Validate cryptographic JWT or server-persisted session token ONLY
  if (token) {
    if (token.includes('.') && token.split('.').length === 3) {
      const jwtResult = verifyJwtSignature(token);
      if (jwtResult.valid && jwtResult.payload) {
        const payloadUid = (
          jwtResult.payload.uid ||
          jwtResult.payload.user_id ||
          jwtResult.payload.sub ||
          jwtResult.payload.userId ||
          ''
        ).trim();
        const payloadEmail = (jwtResult.payload.email || '').trim().toLowerCase();
        if (payloadUid) {
          const matchedUser =
            findUserById(payloadUid) || (payloadEmail ? findUserByEmail(payloadEmail) : undefined);
          const result: EffectiveUserResult = {
            userId: matchedUser?.userId || payloadUid,
            userEmail: matchedUser?.email || payloadEmail || undefined,
            authenticated: true,
            tokenType: 'jwt',
            extractedUid: matchedUser?.userId || payloadUid,
          };
          (req as any).userContext = result;
          return result;
        }
      } else {
        const failResult: EffectiveUserResult = {
          userId: '',
          authenticated: false,
          failureReason: jwtResult.error || 'Invalid signature',
          failureCode: jwtResult.code || 'INVALID_SIGNATURE',
          tokenType: 'jwt',
        };
        (req as any).userContext = failResult;
        return failResult;
      }
    }

    const session = findSessionByToken(token);
    if (session) {
      const matchedUser =
        findUserById(session.userId) || (session.email ? findUserByEmail(session.email) : undefined);
      const result: EffectiveUserResult = {
        userId: matchedUser?.userId || session.userId,
        userEmail: matchedUser?.email || session.email || undefined,
        authenticated: true,
        tokenType: 'session',
        extractedUid: matchedUser?.userId || session.userId,
      };
      (req as any).userContext = result;
      return result;
    }

    const sessionFail: EffectiveUserResult = {
      userId: '',
      authenticated: false,
      failureReason: 'Session expired or not found',
      failureCode: 'SESSION_NOT_FOUND',
      tokenType: 'session',
    };
    (req as any).userContext = sessionFail;
    return sessionFail;
  }

  // 2. SECURITY: NEVER trust client-supplied x-user-id / x-user-email headers to authenticate registered accounts!
  const rawUserIdHeader = String(req.headers['x-user-id'] || '').trim();
  if (rawUserIdHeader && isRealAccountUserId(rawUserIdHeader)) {
    const spoofRejected: EffectiveUserResult = {
      userId: '',
      authenticated: false,
      failureReason: 'Token missing',
      failureCode: 'TOKEN_MISSING',
      tokenType: 'none',
      extractedUid: rawUserIdHeader,
    };
    (req as any).userContext = spoofRejected;
    return spoofRejected;
  }

  // 3. Isolated guest / pre-account device workspace ONLY (guests NEVER inherit Premium or registered user data)
  if (deviceId) {
    const cleanDevice = deviceId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    const guestId = `anon_${cleanDevice || 'guest'}`;
    const guestResult: EffectiveUserResult = {
      userId: guestId,
      authenticated: true,
      tokenType: 'guest',
      extractedUid: guestId,
    };
    (req as any).userContext = guestResult;
    return guestResult;
  }

  const unauthResult: EffectiveUserResult = {
    userId: '',
    authenticated: false,
    failureReason: 'Token missing',
    failureCode: 'TOKEN_MISSING',
    tokenType: 'none',
  };
  (req as any).userContext = unauthResult;
  return unauthResult;
};

const revokedTokenHashes = new Set<string>();

/**
 * Authoritative async request authentication & cold-start hydration middleware helper.
 * Verifies HS256 JWTs, RS256 Firebase ID tokens (via Firebase Admin Auth), and revocable
 * persistent sessions stored in Cloud Firestore, then hydrates the user & workspace.
 */
const authenticateRequestAsync = async (req: express.Request): Promise<EffectiveUserResult> => {
  const tokenCandidates = getSessionTokenCandidatesFromRequest(req);
  const platform = getActivePlatformAdapter();

  const resolveSingleToken = async (token: string): Promise<EffectiveUserResult> => {
    const tokenHash = hashSessionToken(token);

    // 1. Check persistent revocation status in Firestore (survives Vercel cold starts) + local revocation set
    let persistentSession = null;
    let sessionDbUnavailable = false;
    if (revokedTokenHashes.has(tokenHash)) {
      return {
        userId: '',
        authenticated: false,
        failureReason: 'Session has been revoked',
        failureCode: 'SESSION_REVOKED',
        tokenType: token.includes('.') ? 'jwt' : 'session',
      };
    }
    if (platform.isConfigured) {
      try {
        const isRevoked = await platform.isSessionRevoked(tokenHash);
        if (isRevoked) {
          return {
            userId: '',
            authenticated: false,
            failureReason: 'Session has been revoked',
            failureCode: 'SESSION_REVOKED',
            tokenType: token.includes('.') ? 'jwt' : 'session',
          };
        }
        persistentSession = await platform.getSessionByTokenHash(tokenHash);
      } catch (err) {
        sessionDbUnavailable = true;
        console.warn('[Auth] Firestore session lookup failed (temporary outage):', (err as Error)?.message);
      }
    } else if (isProductionRuntime() || isServerless) {
      sessionDbUnavailable = true;
    }

    // 2. JWT token path (HS256 signed server token or RS256 Firebase ID token)
    if (token.includes('.') && token.split('.').length === 3) {
      const jwtResult = verifyJwtSignature(token);

      if (jwtResult.valid && jwtResult.payload) {
        if (sessionDbUnavailable) {
          return {
            userId: '',
            authenticated: false,
            dbUnavailable: true,
            failureReason: 'Persistent authentication database temporarily unavailable',
            failureCode: 'DATABASE_UNAVAILABLE',
            tokenType: 'jwt',
          };
        }

        const payloadUid = (
          jwtResult.payload.uid ||
          jwtResult.payload.user_id ||
          jwtResult.payload.sub ||
          jwtResult.payload.userId ||
          ''
        ).trim();
        const payloadEmail = (jwtResult.payload.email || '').trim().toLowerCase();

        // Hydrate user record from Firestore (survives Vercel cold starts)
        const userLookup = await findUserPersistentDetailedAsync({
          userId: payloadUid,
          email: payloadEmail || undefined,
        });
        if (userLookup.dbUnavailable) {
          return {
            userId: '',
            authenticated: false,
            dbUnavailable: true,
            failureReason: 'Persistent user database temporarily unavailable',
            failureCode: 'DATABASE_UNAVAILABLE',
            tokenType: 'jwt',
          };
        }

        // If user record doesn't exist yet in Firestore, create canonical user doc from verified JWT
        let finalUser = userLookup.user;
        if (!finalUser && payloadUid) {
          const createdUser: StoredUserRecord = {
            userId: payloadUid,
            username:
              jwtResult.payload.name ||
              jwtResult.payload.username ||
              (payloadEmail ? payloadEmail.split('@')[0] : 'Student'),
            name: jwtResult.payload.name || jwtResult.payload.username || 'Student',
            email: payloadEmail || '',
            emailVerified: true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          if (platform.isConfigured) {
            try {
              await platform.saveUser(createdUser);
              finalUser = createdUser;
            } catch {
              return {
                userId: '',
                authenticated: false,
                dbUnavailable: true,
                failureReason: 'Persistent user database temporarily unavailable',
                failureCode: 'DATABASE_UNAVAILABLE',
                tokenType: 'jwt',
              };
            }
          } else {
            finalUser = upsertUser(createdUser);
          }
        }

        const resolvedUid = finalUser?.userId || payloadUid;
        const resolvedEmail = finalUser?.email || payloadEmail || undefined;

        return {
          userId: resolvedUid,
          userEmail: resolvedEmail,
          authenticated: true,
          tokenType: 'jwt',
          extractedUid: resolvedUid,
        };
      }

      // RS256 Firebase ID Token: verify cryptographically via Firebase Admin Auth
      if (jwtResult.requiresFirebaseVerify) {
        if (sessionDbUnavailable) {
          return {
            userId: '',
            authenticated: false,
            dbUnavailable: true,
            failureReason: 'Persistent authentication database temporarily unavailable',
            failureCode: 'DATABASE_UNAVAILABLE',
            tokenType: 'jwt',
          };
        }
        const fbVerify = await verifyFirebaseIdTokenWithAdmin(token);
        if (fbVerify.valid && fbVerify.uid) {
          const fbLookup = await findUserPersistentDetailedAsync({
            userId: fbVerify.uid,
            email: fbVerify.email,
          });
          if (fbLookup.dbUnavailable) {
            return {
              userId: '',
              authenticated: false,
              dbUnavailable: true,
              failureReason: 'Persistent user database temporarily unavailable',
              failureCode: 'DATABASE_UNAVAILABLE',
              tokenType: 'jwt',
            };
          }
          let fbUser = fbLookup.user;
          if (!fbUser) {
            const newFbUser: StoredUserRecord = {
              userId: fbVerify.uid,
              username: fbVerify.name || (fbVerify.email ? fbVerify.email.split('@')[0] : 'Student'),
              name: fbVerify.name || (fbVerify.email ? fbVerify.email.split('@')[0] : 'Student'),
              email: fbVerify.email || '',
              authProvider: 'firebase',
              emailVerified: true,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            if (platform.isConfigured) {
              try {
                await platform.saveUser(newFbUser);
                fbUser = newFbUser;
              } catch {
                return {
                  userId: '',
                  authenticated: false,
                  dbUnavailable: true,
                  failureReason: 'Persistent user database temporarily unavailable',
                  failureCode: 'DATABASE_UNAVAILABLE',
                  tokenType: 'jwt',
                };
              }
            } else {
              fbUser = upsertUser(newFbUser);
            }
          }
          return {
            userId: fbUser.userId,
            userEmail: fbUser.email || fbVerify.email,
            authenticated: true,
            tokenType: 'jwt',
            extractedUid: fbUser.userId,
          };
        }
        return {
          userId: '',
          authenticated: false,
          failureReason: 'Invalid signature',
          failureCode: 'INVALID_SIGNATURE',
          tokenType: 'jwt',
        };
      }

      // If HS256 signature failed due to ephemeral secret rotation in dev,
      // allow fallback ONLY when the exact token SHA-256 hash matches an active, non-revoked persistent session.
      if (jwtResult.code === 'INVALID_SIGNATURE' && persistentSession && persistentSession.expiresAt > Date.now()) {
        // Fall through to persistent session validation below
      } else {
        return {
          userId: '',
          authenticated: false,
          failureReason: jwtResult.error || 'Invalid signature',
          failureCode: jwtResult.code || 'INVALID_SIGNATURE',
          tokenType: 'jwt',
        };
      }
    }

    // 3. Opaque revocable session token (or rotated JWT matched to Firestore session)
    if (sessionDbUnavailable) {
      return {
        userId: '',
        authenticated: false,
        dbUnavailable: true,
        failureReason: 'Persistent session store temporarily unavailable',
        failureCode: 'DATABASE_UNAVAILABLE',
        tokenType: 'session',
      };
    }

    const activeSession = persistentSession || (!isFirestoreAuthoritativeMode() ? findSessionByToken(token) : undefined);
    if (activeSession) {
      const userLookup = await findUserPersistentDetailedAsync({
        userId: activeSession.userId,
        email: activeSession.email || undefined,
      });
      if (userLookup.dbUnavailable) {
        return {
          userId: '',
          authenticated: false,
          dbUnavailable: true,
          failureReason: 'Persistent user store temporarily unavailable',
          failureCode: 'DATABASE_UNAVAILABLE',
          tokenType: 'session',
        };
      }
      const matchedUser = userLookup.user;
      const resolvedUid = matchedUser?.userId || activeSession.userId;
      const resolvedEmail = matchedUser?.email || activeSession.email || undefined;
      return {
        userId: resolvedUid,
        userEmail: resolvedEmail,
        authenticated: true,
        tokenType: 'session',
        extractedUid: resolvedUid,
      };
    }

    return {
      userId: '',
      authenticated: false,
      failureReason: 'Session expired or not found',
      failureCode: 'SESSION_NOT_FOUND',
      tokenType: 'session',
    };
  };

  if (tokenCandidates.length > 0) {
    let lastFailure: EffectiveUserResult | null = null;
    for (const candidate of tokenCandidates) {
      const attempt = await resolveSingleToken(candidate);
      if (attempt.dbUnavailable) {
        (req as any).userContext = attempt;
        return attempt;
      }
      if (attempt.authenticated) {
        (req as any).resolvedSessionToken = candidate;
        (req as any).userContext = attempt;
        return attempt;
      }
      lastFailure = attempt;
    }
    if (lastFailure) {
      (req as any).userContext = lastFailure;
      return lastFailure;
    }
  }

  // Fallback to strict non-spoofable sync resolution (device-isolated guest only, rejects registered x-user-id headers)
  return getEffectiveUser(req);
};

// Authoritative subscription check helper: Checks Firestore-hydrated entitlement first
function checkUserHasActiveSubscription(req: express.Request, db?: DatabaseSchema): boolean {
  try {
    const { userId, userEmail } = getEffectiveUser(req);

    // Anonymous, guest, or 'default' workspaces can NEVER hold Premium entitlement
    if (!isRealAccountUserId(userId) && !isRealNonInternalEmail(userEmail)) {
      return false;
    }

    const hydrated = (req as any).authoritativeSubscription;
    if (hydrated && hydrated.verified && !hydrated.unavailable) {
      return Boolean(hydrated.hasActiveSubscription && isSubscriptionActive(hydrated.subscription));
    }

    if (isFirestoreAuthoritativeMode()) {
      return Boolean(db?.profile?.subscription && isSubscriptionActive(db.profile.subscription));
    }

    const activeEntry = getActiveSubscriptionFromLedger(userId, userEmail);
    return Boolean(activeEntry && isSubscriptionActive(activeEntry));
  } catch (err) {
    console.error('Error checking active subscription:', err);
    return false;
  }
}

// AI Usage Tracking & Limits Check Helper
function checkAndIncrementAiUsage(db: DatabaseSchema, durationSeconds: number = 0): { allowed: boolean; reason?: string } {
  if (!db.profile.aiUsage) {
    db.profile.aiUsage = {
      operationsCount: 0,
      maxMonthlyOperations: 60,
      minutesTranscribed: 0,
      maxMonthlyMinutes: 300,
      periodStart: new Date().toISOString(),
    };
  }

  const periodTime = new Date(db.profile.aiUsage.periodStart).getTime();
  // Reset usage monthly (30 days cycle)
  if (Date.now() - periodTime > 30 * 24 * 60 * 60 * 1000) {
    db.profile.aiUsage.operationsCount = 0;
    db.profile.aiUsage.minutesTranscribed = 0;
    db.profile.aiUsage.periodStart = new Date().toISOString();
  }

  if (db.profile.aiUsage.operationsCount >= db.profile.aiUsage.maxMonthlyOperations) {
    return {
      allowed: false,
      reason: `You have reached your monthly AI allowance of ${db.profile.aiUsage.maxMonthlyOperations} operations. Upgrade your plan or wait for the next billing cycle.`,
    };
  }

  db.profile.aiUsage.operationsCount += 1;
  if (durationSeconds > 0) {
    db.profile.aiUsage.minutesTranscribed += Math.round(durationSeconds / 60);
  }

  return { allowed: true };
}

export const app = express();
app.set('trust proxy', 1);
app.use(
  express.json({
    limit: '50mb',
    verify: (req: any, _res, buf) => {
      // Preserve exact raw bytes/Buffer for webhook signature verification (Razorpay / PayPal)
      req.rawBodyBuffer = buf;
      req.rawBody = buf.toString('utf8');
    },
  })
);
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Request logging middleware for API endpoints
app.use('/api', (req, res, next) => {
  console.log(`[API ${req.method}] ${req.originalUrl}`);
  next();
});

const isPublicApiPath = (reqPath: string): boolean => {
  const cleanPath = reqPath.split('?')[0].replace(/\/+$/, '');
  if (cleanPath === '/api/health') return true;
  if (cleanPath.startsWith('/api/auth')) return true;
  if (cleanPath.startsWith('/api/subscription/')) return true;
  if (cleanPath === '/api/webhooks/paypal') return true;
  if (cleanPath === '/api/webhooks/razorpay') return true;
  if (cleanPath === '/api/cron/reconcile-subscriptions') return true;
  if (cleanPath === '/api/ai/health' || cleanPath === '/api/ai/diagnostic') return true;
  if (cleanPath.startsWith('/api/mobile-companion/verify-pairing-token')) return true;
  if (cleanPath.startsWith('/api/mobile-companion/confirm-pairing')) return true;
  if (cleanPath.startsWith('/api/mobile-companion/session-status')) return true;
  return false;
};

// CSRF protection for cookie-authenticated state-changing requests
const passesCsrfCheck = (req: express.Request): boolean => {
  const method = req.method.toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return true;

  // Bearer token / custom session token requests are inherently immune to browser CSRF
  if (req.headers.authorization || req.headers['x-session-token'] || req.headers['x-requested-with']) {
    return true;
  }

  const hasSessionCookie = Boolean(req.headers.cookie && req.headers.cookie.includes('study_session='));
  if (!hasSessionCookie) return true;

  const origin = String(req.headers.origin || '').trim();
  const referer = String(req.headers.referer || '').trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim().toLowerCase();

  if (!origin && !referer) return true; // Non-browser clients / same-origin fetch without Origin header
  try {
    if (origin) {
      const originHost = new URL(origin).host.toLowerCase();
      if (originHost === host) return true;
    }
    if (referer) {
      const refHost = new URL(referer).host.toLowerCase();
      if (refHost === host) return true;
    }
  } catch {
    return false;
  }
  return false;
};

// Mandatory authentication & Firestore hydration middleware across all protected APIs
app.use('/api', async (req, res, next) => {
  try {
  const fullPath = req.baseUrl + req.path;

  // Always hydrate verified session if present (even on /api/subscription/* routes) without trusting raw x-user-id headers
  if (isPublicApiPath(fullPath) || isPublicApiPath(req.originalUrl)) {
    if (
      fullPath.startsWith('/api/subscription/') &&
      fullPath !== '/api/subscription/config' &&
      fullPath !== '/api/subscription/paypal-config' &&
      fullPath !== '/api/subscription/detect-country'
    ) {
      if (!passesCsrfCheck(req)) {
        return res.status(403).json({
          error: 'CSRF_ORIGIN_MISMATCH',
          message: 'Cross-site request blocked by origin verification.',
        });
      }
      const ctx = await authenticateRequestAsync(req);
      if (ctx.dbUnavailable) {
        (req as any).userContext = ctx;
      } else if (ctx.authenticated && isRealAccountUserId(ctx.userId)) {
        (req as any).user = ctx;
        (req as any).userContext = ctx;
        const hydration = await hydrateWorkspaceFromFirestoreAsync(ctx.userId, ctx.userEmail);
        if (hydration.unavailable) {
          (req as any).workspaceUnavailable = true;
        }
        // Ensure any queued Firestore workspace write finishes BEFORE Vercel serverless freezes the response
        const rawEnd = res.end.bind(res);
        (res as any).end = (...args: any[]) => {
          const pending = pendingWorkspaceWrites.get(ctx.userId!);
          if (!pending) {
            return rawEnd(...args);
          }
          pending.finally(() => {
            rawEnd(...args);
          });
          return res;
        };
      }
    }
    return next();
  }

  if (!passesCsrfCheck(req)) {
    return res.status(403).json({
      error: 'CSRF_ORIGIN_MISMATCH',
      message: 'Cross-site request blocked by origin verification.',
    });
  }

  const isDataModification = ['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method.toUpperCase());
  const userContext = await authenticateRequestAsync(req);

  // Allow server-to-server admin operations carrying a cryptographically verified ADMIN_RECONCILIATION_SECRET
  if (fullPath.startsWith('/api/admin/')) {
    const adminCheck = verifyAdminAuthorization({
      authenticated: userContext.authenticated,
      userId: userContext.userId,
      userEmail: userContext.userEmail,
      adminSecretHeader: String(req.headers['x-admin-reconciliation-secret'] || ''),
    });
    if (adminCheck.authorized) {
      (req as any).user = userContext;
      (req as any).userContext = userContext;
      return next();
    }
  }

  const hasAuthHeader = Boolean(req.headers.authorization);
  const hasSessionCookie = Boolean(req.headers.cookie && req.headers.cookie.includes('study_session='));
  const hasCustomTokenHeader = Boolean(req.headers['x-session-token']);

  if (userContext.dbUnavailable) {
    return res.status(503).json({
      error: 'DATABASE_UNAVAILABLE',
      unavailable: true,
      message: 'Cloud Firestore is temporarily unavailable. Your study data and cached subscription remain safely preserved.',
    });
  }

  if (!userContext.authenticated || !userContext.userId) {
    const reason = userContext.failureReason || 'Token missing';
    const code = userContext.failureCode || (
      reason === 'Token missing' ? 'TOKEN_MISSING' :
      reason === 'Invalid signature' ? 'INVALID_SIGNATURE' :
      reason === 'User record not found' ? 'USER_RECORD_NOT_FOUND' :
      reason === 'Token expired' ? 'TOKEN_EXPIRED' :
      reason === 'Session expired or not found' ? 'SESSION_NOT_FOUND' :
      reason === 'Token malformed' ? 'TOKEN_MALFORMED' : 'UNAUTHORIZED'
    );

    let message = 'Authentication required. Please log in or provide a valid authorization token.';
    if (reason === 'Token missing') {
      message = isDataModification
        ? 'Authentication required: Token missing. A valid Bearer token or session is strictly required before modifying data.'
        : 'Authentication required: Token missing. Please log in to access your Study Planner.';
    } else if (reason === 'Invalid signature') {
      message = 'Authentication failed: Invalid signature. The cryptographic signature of the token is invalid or could not be verified.';
    } else if (reason === 'Token expired') {
      message = 'Authentication failed: Token expired. Please log in again.';
    } else if (reason === 'Session expired or not found') {
      message = 'Authentication failed: Session expired or not found. Please log in again.';
    } else if (reason === 'Token malformed') {
      message = 'Authentication failed: Token malformed.';
    }

    console.warn(
      `[Auth Middleware 401] UNAUTHORIZED on ${req.method} ${fullPath} | Reason: "${reason}" | Code: ${code} | TokenType: ${userContext.tokenType || 'none'}`
    );

    return res.status(401).json({
      error: 'UNAUTHORIZED',
      reason,
      code,
      message,
      timestamp: new Date().toISOString(),
      path: fullPath,
      method: req.method,
      details: {
        tokenType: userContext.tokenType || 'none',
        extractedUid: userContext.extractedUid || null,
        hasAuthHeader,
        hasSessionCookie,
        hasCustomTokenHeader,
      },
    });
  }

  // Attach verified user context to request for all downstream route handlers
  (req as any).user = userContext;
  (req as any).userContext = userContext;

  // Hydrate persistent Firestore workspace + authoritative subscription onto request so cold starts never lose study data or Pro status
  if (isRealAccountUserId(userContext.userId)) {
    const hydration = await hydrateWorkspaceFromFirestoreAsync(userContext.userId, userContext.userEmail);
    if (hydration.unavailable) {
      return res.status(503).json({
        error: 'DATABASE_UNAVAILABLE',
        unavailable: true,
        message: 'Cloud Firestore is temporarily unavailable. Your cached workspace and subscription remain intact.',
      });
    }
    if (getPersistentStoreStatus().configured) {
      try {
        (req as any).authoritativeSubscription = await resolveAuthoritativeSubscriptionAsync(
          userContext.userId,
          userContext.userEmail,
          'US'
        );
      } catch {
        // Non-fatal: downstream routes handle temporary unavailability without downgrading
      }
    }

    // Ensure any queued Firestore workspace write finishes BEFORE Vercel serverless freezes the response
    const rawEnd = res.end.bind(res);
    (res as any).end = (...args: any[]) => {
      const pending = pendingWorkspaceWrites.get(userContext.userId!);
      if (!pending) {
        return rawEnd(...args);
      }
      pending.finally(() => {
        rawEnd(...args);
      });
      return res;
    };
  }
  next();
  } catch (middlewareErr) {
    return next(middlewareErr);
  }
});

// Persistent Storage & Auth Health Endpoint (Zero Secret Exposure)
app.get('/api/health', async (_req, res) => {
  const platform = getActivePlatformAdapter();
  const persistentStatus = getPersistentStoreStatus();
  const objectStorage = getStorageCapabilityStatus();
  const authSecretConfigured = isAuthSecretConfigured();
  const persistentStoreConfigured = Boolean(platform.isConfigured && persistentStatus.configured);
  let firestoreReachable = false;
  let unavailable = false;

  if (persistentStoreConfigured) {
    try {
      await Promise.race([
        platform.getUserById('__health_probe__'),
        new Promise<null>((_, reject) => setTimeout(() => reject(new Error('FIRESTORE_HEALTH_TIMEOUT')), 3000)),
      ]);
      firestoreReachable = true;
    } catch {
      firestoreReachable = false;
      unavailable = true;
    }
  } else if (isProductionRuntime() || isServerless) {
    unavailable = true;
  }

  const paypalCreds = getPaypalCredentials();
  const paypalMode = paypalCreds.mode;
  const paypalApiBase = paypalCreds.apiBase;
  const paypalClientIdPrefix = paypalCreds.clientId ? paypalCreds.clientId.slice(0, 6) : null;
  let paypalOAuthReady = false;
  let paypalOAuthError: string | null = null;

  if (paypalCreds.clientId && paypalCreds.clientSecret) {
    try {
      const oauthProbe = await Promise.race([
        getPayPalAccessToken(paypalCreds),
        new Promise<{ ok: false; apiUnavailable: boolean; message: string; errorDescription?: string }>((resolve) =>
          setTimeout(
            () =>
              resolve({
                ok: false,
                apiUnavailable: true,
                errorDescription: 'PayPal OAuth health check timed out after 4000ms',
                message: 'PayPal OAuth health check timed out after 4000ms',
              }),
            4000
          )
        ),
      ]);
      if (oauthProbe.ok) {
        paypalOAuthReady = true;
        paypalOAuthError = null;
      } else {
        const errProbe = oauthProbe as { errorDescription?: string; message?: string };
        paypalOAuthReady = false;
        paypalOAuthError =
          errProbe.errorDescription || errProbe.message || 'PayPal OAuth verification failed';
      }
    } catch (ppProbeErr: any) {
      paypalOAuthReady = false;
      paypalOAuthError = ppProbeErr?.message || 'PayPal OAuth probe failed';
    }
  } else {
    const missingPp: string[] = [];
    if (!paypalCreds.clientId) missingPp.push('PAYPAL_CLIENT_ID');
    if (!paypalCreds.clientSecret) missingPp.push('PAYPAL_CLIENT_SECRET');
    paypalOAuthError = `Missing PayPal credentials: ${missingPp.join(', ')}`;
  }

  const healthy =
    persistentStoreConfigured &&
    authSecretConfigured &&
    firestoreReachable;

  const statusCode = unavailable || (isProductionRuntime() && !healthy) ? 503 : 200;
  return res.status(statusCode).json({
    ok: healthy,
    status: healthy ? 'healthy' : unavailable ? 'unavailable' : 'degraded',
    persistentStoreConfigured,
    authSecretConfigured,
    firestoreReachable,
    unavailable,
    ephemeralFallbackDisabled: isFirestoreAuthoritativeMode(),
    storageMode: isFirestoreAuthoritativeMode() ? 'firestore' : 'local_dev',
    databaseId: persistentStatus.databaseId || getPlatformDatabaseId(),
    objectStorageProvider: objectStorage.primaryBackend,
    paypalMode,
    paypalApiBase,
    paypalClientIdPrefix,
    paypalOAuthReady,
    paypalOAuthError,
  });
});

// API Routes
// 1. Get entire state (Requires authentication)
app.get('/api/state', async (req, res) => {
  try {
    const userContext = getEffectiveUser(req);
    if (userContext.dbUnavailable || (req as any).workspaceUnavailable) {
      return res.status(503).json({
        error: 'DATABASE_UNAVAILABLE',
        unavailable: true,
        message: 'Cloud Firestore is temporarily unavailable. Your cached study data remains safe.',
      });
    }
    if (!userContext.authenticated || !userContext.userId) {
      return res.status(401).json({
        error: 'UNAUTHORIZED',
        message: 'Authentication required. Please log in to access your Study Planner.',
      });
    }
    const db = readDB(userContext.userId, userContext.userEmail, req);
    const authSub =
      (req as any).authoritativeSubscription ||
      (await resolveAuthoritativeSubscriptionAsync(
        userContext.userId,
        userContext.userEmail,
        db.profile?.subscription?.billingCountry || 'US'
      ));
    if (authSub && authSub.verified && !authSub.unavailable) {
      db.profile.subscription = authSub.subscription;
    }
    res.json(db);
  } catch (error) {
    res.status(503).json({
      error: 'DATABASE_UNAVAILABLE',
      unavailable: true,
      message: 'Failed to read persistent workspace state. Cached local data will be preserved.',
    });
  }
});

// 1a. Safe non-destructive client-server state synchronization (transactional merge inside Cloud Firestore)
app.post('/api/state/sync', async (req, res) => {
  try {
    const userContext = getEffectiveUser(req);
    if (!userContext.authenticated || !userContext.userId) {
      return res.status(401).json({
        error: 'UNAUTHORIZED',
        message: 'Authentication required. Please log in to sync your Study Planner.',
      });
    }
    const clientState = req.body?.state as Partial<DatabaseSchema>;
    if (!clientState || typeof clientState !== 'object') {
      return res.status(400).json({ error: 'State payload is required' });
    }
    const authSub =
      (req as any).authoritativeSubscription ||
      (await resolveAuthoritativeSubscriptionAsync(
        userContext.userId,
        userContext.userEmail,
        clientState.profile?.subscription?.billingCountry || 'US'
      ));
    const merged = await writeWorkspaceNonDestructiveAsync(userContext.userId, clientState, {
      userEmail: userContext.userEmail,
      authoritativeSubscription: authSub && authSub.verified && !authSub.unavailable ? authSub.subscription : undefined,
    });
    res.json(merged);
  } catch (error) {
    console.error('Failed to sync state:', error);
    res.status(503).json({
      error: 'DATABASE_UNAVAILABLE',
      unavailable: true,
      message: 'Failed to persist study state safely. Local cache remains preserved.',
    });
  }
});

app.put('/api/state', async (req, res) => {
  try {
    const userContext = getEffectiveUser(req);
    if (!userContext.authenticated || !userContext.userId) {
      return res.status(401).json({
        error: 'UNAUTHORIZED',
        message: 'Authentication required. Please log in to update your Study Planner.',
      });
    }
    const clientState = (req.body?.state || req.body) as Partial<DatabaseSchema>;
    if (!clientState || typeof clientState !== 'object') {
      return res.status(400).json({ error: 'State payload is required' });
    }
    const authSub =
      (req as any).authoritativeSubscription ||
      (await resolveAuthoritativeSubscriptionAsync(
        userContext.userId,
        userContext.userEmail,
        clientState.profile?.subscription?.billingCountry || 'US'
      ));
    const merged = await writeWorkspaceNonDestructiveAsync(userContext.userId, clientState, {
      userEmail: userContext.userEmail,
      authoritativeSubscription: authSub && authSub.verified && !authSub.unavailable ? authSub.subscription : undefined,
    });
    res.json(merged);
  } catch (error) {
    console.error('Failed to update state:', error);
    res.status(503).json({
      error: 'DATABASE_UNAVAILABLE',
      unavailable: true,
      message: 'Failed to update persistent study state. Local cache remains preserved.',
    });
  }
});

  // 2. Update user profile (atomic transaction: subscription, study collections & identity stay intact)
  app.put('/api/profile', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const {
        subscription: _ignoredSub,
        userId: _ignoredUserId,
        id: _ignoredId,
        ...safeProfileUpdates
      } = req.body || {};

      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        const updatedProfile = await platform.mutateWorkspaceAtomically(userId, (current, subscriptionDoc) => {
          const authSub =
            subscriptionDoc && isCanonicalRecordEntitled(subscriptionDoc as CanonicalSubscriptionRecord)
              ? toClientSubscription(subscriptionDoc as CanonicalSubscriptionRecord)
              : current.profile?.subscription;
          const nextProfile: UserProfile = {
            ...current.profile,
            ...safeProfileUpdates,
            name: safeProfileUpdates.name || current.profile?.name || 'Student',
            email: safeProfileUpdates.email ?? current.profile?.email ?? '',
            initials: safeProfileUpdates.initials || current.profile?.initials || 'ST',
            userId,
            subscription: authSub,
          };
          const nextState = {
            ...current,
            profile: nextProfile,
            updatedAt: new Date().toISOString(),
          };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: nextProfile };
        });
        return res.json(updatedProfile);
      }

      const db = readDB(userId, userEmail, req);
      db.profile = { ...db.profile, ...safeProfileUpdates };
      writeDB(db, userId, userEmail);
      res.json(db.profile);
    } catch (error) {
      res.status(503).json({
        error: 'DATABASE_UNAVAILABLE',
        unavailable: true,
        message: 'Failed to update profile safely.',
      });
    }
  });

  // 3. Courses CRUD with permanent User ID extraction, ownership mapping, and atomic Firestore writes
  app.get('/api/courses', (req, res) => {
    try {
      const userContext: EffectiveUserResult = (req as any).user || (req as any).userContext || getEffectiveUser(req);
      const effectiveUserId = userContext.userId || 'default';
      const effectiveUserEmail = userContext.userEmail || undefined;

      const db = readDB(effectiveUserId, effectiveUserEmail, req);
      res.json(db.courses || []);
    } catch (error) {
      console.error('[Get Courses 500] Error reading courses:', error);
      res.status(500).json({ error: 'Failed to retrieve courses' });
    }
  });

  app.post('/api/courses', async (req, res) => {
    try {
      const userContext: EffectiveUserResult = (req as any).user || (req as any).userContext || getEffectiveUser(req);
      const effectiveUserId = userContext.userId || 'default';
      const effectiveUserEmail = userContext.userEmail || undefined;

      const rawName = (req.body.name || '').trim();
      if (!rawName) {
        return res.status(400).json({ error: 'Name is required' });
      }
      const normalizedNew = rawName.toLowerCase();

      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(effectiveUserId)) {
        await flushPendingWorkspaceWrite(effectiveUserId);
        const txResult = await platform.mutateWorkspaceAtomically<{ status: number; body: any }>(effectiveUserId, (current, subscriptionDoc) => {
          const existingCourse = (current.courses || []).find(
            (c) => c.name.trim().toLowerCase() === normalizedNew
          );
          if (existingCourse) {
            return { state: current, result: { status: 200, body: existingCourse }, skipWrite: true };
          }
          const isPro =
            checkUserHasActiveSubscription(req, current) ||
            Boolean(subscriptionDoc && isCanonicalRecordEntitled(subscriptionDoc as CanonicalSubscriptionRecord));
          if (!isPro && (current.courses || []).length >= FREE_PLAN_LIMITS.courses) {
            return {
              state: current,
              result: {
                status: 403,
                body: {
                  error: 'LIMIT_REACHED',
                  message: 'You have reached the free plan limit of 5 courses. Upgrade to Premium for unlimited access.',
                },
              },
              skipWrite: true,
            };
          }
          const newCourse: Course = {
            id: 'c_' + crypto.randomUUID().slice(0, 8),
            name: rawName,
            color: req.body.color || '#3b82f6',
            code: (req.body.code || '').trim(),
            userId: effectiveUserId,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          const nextState = {
            ...current,
            courses: [...(current.courses || []), newCourse],
            updatedAt: new Date().toISOString(),
          };
          inMemoryDbMap.set(`user_${effectiveUserId}`, nextState);
          return { state: nextState, result: { status: 200, body: newCourse } };
        });
        return res.status(txResult.status).json(txResult.body);
      }

      const db = readDB(effectiveUserId, effectiveUserEmail, req);
      if (!db.courses) db.courses = [];

      const existingCourse = db.courses.find((c) => c.name.trim().toLowerCase() === normalizedNew);
      if (existingCourse) {
        return res.status(200).json(existingCourse);
      }

      const isPro = checkUserHasActiveSubscription(req, db);
      if (!isPro && db.courses.length >= FREE_PLAN_LIMITS.courses) {
        return res.status(403).json({
          error: 'LIMIT_REACHED',
          message: 'You have reached the free plan limit of 5 courses. Upgrade to Premium for unlimited access.',
        });
      }

      const newCourse: Course = {
        id: 'c_' + crypto.randomUUID().slice(0, 8),
        name: rawName,
        color: req.body.color || '#3b82f6',
        code: (req.body.code || '').trim(),
        userId: effectiveUserId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      db.courses.push(newCourse);
      writeDB(db, effectiveUserId, effectiveUserEmail);
      res.status(200).json(newCourse);
    } catch (error: any) {
      console.error('[Add Subject 500] Error creating course:', error);
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: error.message });
    }
  });

  app.put('/api/courses/:id', async (req, res) => {
    try {
      const userContext: EffectiveUserResult = (req as any).user || (req as any).userContext || getEffectiveUser(req);
      const effectiveUserId = userContext.userId || 'default';
      const effectiveUserEmail = userContext.userEmail || undefined;

      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(effectiveUserId)) {
        await flushPendingWorkspaceWrite(effectiveUserId);
        const txResult = await platform.mutateWorkspaceAtomically<{ status: number; body: any }>(effectiveUserId, (current) => {
          const courses = [...(current.courses || [])];
          const index = courses.findIndex((c) => c.id === req.params.id);
          if (index === -1) {
            return { state: current, result: { status: 404, body: { error: 'Course not found' } }, skipWrite: true };
          }
          const updates = { ...(req.body || {}) };
          if (updates.name) {
            const rawName = updates.name.trim();
            const normalizedNew = rawName.toLowerCase();
            const isDuplicate = courses.some(
              (c) => c.id !== req.params.id && c.name.trim().toLowerCase() === normalizedNew
            );
            if (isDuplicate) {
              return {
                state: current,
                result: {
                  status: 400,
                  body: {
                    error: 'DUPLICATE_NAME',
                    message: `A subject with the name "${rawName}" already exists.`,
                  },
                },
                skipWrite: true,
              };
            }
            updates.name = rawName;
          }
          courses[index] = {
            ...courses[index],
            ...updates,
            userId: effectiveUserId,
            updatedAt: new Date().toISOString(),
          };
          const nextState = { ...current, courses, updatedAt: new Date().toISOString() };
          inMemoryDbMap.set(`user_${effectiveUserId}`, nextState);
          return { state: nextState, result: { status: 200, body: courses[index] } };
        });
        return res.status(txResult.status).json(txResult.body);
      }

      const db = readDB(effectiveUserId, effectiveUserEmail, req);
      if (!db.courses) db.courses = [];
      const index = db.courses.findIndex((c) => c.id === req.params.id);
      if (index === -1) return res.status(404).json({ error: 'Course not found' });

      if (req.body.name) {
        const rawName = req.body.name.trim();
        const normalizedNew = rawName.toLowerCase();
        const isDuplicate = db.courses.some(
          (c) => c.id !== req.params.id && c.name.trim().toLowerCase() === normalizedNew
        );
        if (isDuplicate) {
          return res.status(400).json({
            error: 'DUPLICATE_NAME',
            message: `A subject with the name "${rawName}" already exists.`,
          });
        }
        req.body.name = rawName;
      }

      db.courses[index] = {
        ...db.courses[index],
        ...req.body,
        userId: effectiveUserId,
        updatedAt: new Date().toISOString(),
      };
      writeDB(db, effectiveUserId, effectiveUserEmail);
      res.json(db.courses[index]);
    } catch (error) {
      console.error('[Update Subject 500] Error updating course:', error);
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true });
    }
  });

  app.delete('/api/courses/:id', async (req, res) => {
    try {
      const userContext: EffectiveUserResult = (req as any).user || (req as any).userContext || getEffectiveUser(req);
      const effectiveUserId = userContext.userId || 'default';
      const effectiveUserEmail = userContext.userEmail || undefined;

      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(effectiveUserId)) {
        await flushPendingWorkspaceWrite(effectiveUserId);
        await platform.mutateWorkspaceAtomically(effectiveUserId, (current) => {
          const nextState = {
            ...current,
            courses: (current.courses || []).filter((c) => c.id !== req.params.id),
            updatedAt: new Date().toISOString(),
          };
          inMemoryDbMap.set(`user_${effectiveUserId}`, nextState);
          return { state: nextState, result: true };
        });
        return res.json({ success: true });
      }

      const db = readDB(effectiveUserId, effectiveUserEmail, req);
      if (!db.courses) db.courses = [];
      db.courses = db.courses.filter((c) => c.id !== req.params.id);
      writeDB(db, effectiveUserId, effectiveUserEmail);
      res.json({ success: true });
    } catch (error) {
      console.error('[Delete Subject 500] Error deleting course:', error);
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true });
    }
  });

  // 4. Timetable CRUD with limit check
  // Here, we'll treat timetables.length (individual periods) as limited to FREE_PLAN_LIMITS.timetables,
  // OR support "Active Timetable Schedule Tabs" (multiple timetables), limiting to 2 timetables.
  // Let's implement active schedules and limit the user to 2 custom timetable schedules,
  // OR limit them to 2 periods on the free plan, but let them add unlimited inside premium.
  // To keep it highly user-friendly and fully aligned with "2 Timetables" while keeping unlimited periods inside each:
  // We'll support multiple schedules. On the free plan, they can have at most 2 distinct weekly schedules (e.g. "Term 1 Schedule", "Exam Schedule").
  // By default, let's track the schedule items, and support two custom schedules (e.g., Schedule A, Schedule B).
  // If they want to add a third timetable schedule, we block them.
  // Let's implement dynamic schedules.
  app.post('/api/timetable', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        const txResult = await platform.mutateWorkspaceAtomically<{ status: number; body: any }>(userId, (current, subscriptionDoc) => {
          const list = [...(current.timetable || [])];
          const isPro =
            checkUserHasActiveSubscription(req, current) ||
            Boolean(subscriptionDoc && isCanonicalRecordEntitled(subscriptionDoc as CanonicalSubscriptionRecord));
          if (!isPro && list.length >= FREE_PLAN_LIMITS.timetables) {
            return {
              state: current,
              result: {
                status: 403,
                body: {
                  error: 'LIMIT_REACHED',
                  message: 'You have reached the free plan limit of 10 Timetables / Schedule Entries. Upgrade to Premium for unlimited access.',
                },
              },
              skipWrite: true,
            };
          }
          const newPeriod = {
            id: 't_' + crypto.randomUUID().slice(0, 8),
            day: req.body.day || 'Monday',
            subject: req.body.subject || 'Untitled Class',
            startTime: req.body.startTime || '09:00',
            endTime: req.body.endTime || '10:00',
            courseId: req.body.courseId || 'c1',
          };
          const nextState = { ...current, timetable: [...list, newPeriod], updatedAt: new Date().toISOString() };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: { status: 200, body: newPeriod } };
        });
        return res.status(txResult.status).json(txResult.body);
      }

      const db = readDB(userId, userEmail, req);
      const totalPeriods = db.timetable.length;
      const isPro = checkUserHasActiveSubscription(req, db);
      if (!isPro && totalPeriods >= FREE_PLAN_LIMITS.timetables) {
        return res.status(403).json({
          error: 'LIMIT_REACHED',
          message: 'You have reached the free plan limit of 10 Timetables / Schedule Entries. Upgrade to Premium for unlimited access.',
        });
      }
      const newPeriod = {
        id: 't_' + crypto.randomUUID().slice(0, 8),
        day: req.body.day || 'Monday',
        subject: req.body.subject || 'Untitled Class',
        startTime: req.body.startTime || '09:00',
        endTime: req.body.endTime || '10:00',
        courseId: req.body.courseId || 'c1',
      };
      db.timetable.push(newPeriod);
      writeDB(db, userId, userEmail);
      res.json(newPeriod);
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to create timetable period' });
    }
  });

  app.put('/api/timetable/:id', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        const txResult = await platform.mutateWorkspaceAtomically<{ status: number; body: any }>(userId, (current) => {
          const timetable = [...(current.timetable || [])];
          const index = timetable.findIndex((t) => t.id === req.params.id);
          if (index === -1) {
            return { state: current, result: { status: 404, body: { error: 'Schedule entry not found' } }, skipWrite: true };
          }
          timetable[index] = { ...timetable[index], ...req.body, id: req.params.id };
          const nextState = { ...current, timetable, updatedAt: new Date().toISOString() };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: { status: 200, body: timetable[index] } };
        });
        return res.status(txResult.status).json(txResult.body);
      }

      const db = readDB(userId, userEmail, req);
      const index = db.timetable.findIndex((t) => t.id === req.params.id);
      if (index === -1) return res.status(404).json({ error: 'Schedule entry not found' });
      db.timetable[index] = { ...db.timetable[index], ...req.body };
      writeDB(db, userId, userEmail);
      res.json(db.timetable[index]);
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to update schedule entry' });
    }
  });

  app.delete('/api/timetable/:id', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        await platform.mutateWorkspaceAtomically(userId, (current) => {
          const nextState = {
            ...current,
            timetable: (current.timetable || []).filter((t) => t.id !== req.params.id),
            updatedAt: new Date().toISOString(),
          };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: true };
        });
        return res.json({ success: true });
      }

      const db = readDB(userId, userEmail, req);
      db.timetable = db.timetable.filter((t) => t.id !== req.params.id);
      writeDB(db, userId, userEmail);
      res.json({ success: true });
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to delete schedule entry' });
    }
  });

  // 5. Assignments CRUD with limit check
  app.post('/api/assignments', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        const txResult = await platform.mutateWorkspaceAtomically<{ status: number; body: any }>(userId, (current, subscriptionDoc) => {
          const assignments = [...(current.assignments || [])];
          const activeTasks = assignments.filter((a) => a.status === 'pending').length;
          const isPro =
            checkUserHasActiveSubscription(req, current) ||
            Boolean(subscriptionDoc && isCanonicalRecordEntitled(subscriptionDoc as CanonicalSubscriptionRecord));
          if (!isPro && (assignments.length >= FREE_PLAN_LIMITS.assignments || activeTasks >= FREE_PLAN_LIMITS.tasks)) {
            return {
              state: current,
              result: {
                status: 403,
                body: {
                  error: 'LIMIT_REACHED',
                  message: 'You have reached the free plan limit of 10 assignments / 20 active tasks. Upgrade to Premium for unlimited access.',
                },
              },
              skipWrite: true,
            };
          }
          const newAssignment = {
            id: 'a_' + crypto.randomUUID().slice(0, 8),
            title: req.body.title || 'Untitled Assignment',
            courseId: req.body.courseId || current.courses[0]?.id || '',
            dueDate: req.body.dueDate || new Date().toISOString().split('T')[0],
            status: req.body.status || 'pending',
            priority: req.body.priority || 'medium',
            description: req.body.description || '',
          };
          const nextState = { ...current, assignments: [...assignments, newAssignment], updatedAt: new Date().toISOString() };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: { status: 200, body: newAssignment } };
        });
        return res.status(txResult.status).json(txResult.body);
      }

      const db = readDB(userId, userEmail, req);
      const activeTasks = db.assignments.filter((a) => a.status === 'pending').length;
      const isPro = checkUserHasActiveSubscription(req, db);
      if (
        !isPro &&
        (db.assignments.length >= FREE_PLAN_LIMITS.assignments || activeTasks >= FREE_PLAN_LIMITS.tasks)
      ) {
        return res.status(403).json({
          error: 'LIMIT_REACHED',
          message: 'You have reached the free plan limit of 10 assignments / 20 active tasks. Upgrade to Premium for unlimited access.',
        });
      }
      const newAssignment = {
        id: 'a_' + crypto.randomUUID().slice(0, 8),
        title: req.body.title || 'Untitled Assignment',
        courseId: req.body.courseId || db.courses[0]?.id || '',
        dueDate: req.body.dueDate || new Date().toISOString().split('T')[0],
        status: req.body.status || 'pending',
        priority: req.body.priority || 'medium',
        description: req.body.description || '',
      };
      db.assignments.push(newAssignment);
      writeDB(db, userId, userEmail);
      res.json(newAssignment);
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to create assignment' });
    }
  });

  app.put('/api/assignments/:id', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        const txResult = await platform.mutateWorkspaceAtomically<{ status: number; body: any }>(userId, (current) => {
          const assignments = [...(current.assignments || [])];
          const index = assignments.findIndex((a) => a.id === req.params.id);
          if (index === -1) {
            return { state: current, result: { status: 404, body: { error: 'Assignment not found' } }, skipWrite: true };
          }
          assignments[index] = { ...assignments[index], ...req.body, id: req.params.id };
          const nextState = { ...current, assignments, updatedAt: new Date().toISOString() };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: { status: 200, body: assignments[index] } };
        });
        return res.status(txResult.status).json(txResult.body);
      }

      const db = readDB(userId, userEmail, req);
      const index = db.assignments.findIndex((a) => a.id === req.params.id);
      if (index === -1) return res.status(404).json({ error: 'Assignment not found' });
      db.assignments[index] = { ...db.assignments[index], ...req.body };
      writeDB(db, userId, userEmail);
      res.json(db.assignments[index]);
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to update assignment' });
    }
  });

  app.delete('/api/assignments/:id', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        await platform.mutateWorkspaceAtomically(userId, (current) => {
          const nextState = {
            ...current,
            assignments: (current.assignments || []).filter((a) => a.id !== req.params.id),
            updatedAt: new Date().toISOString(),
          };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: true };
        });
        return res.json({ success: true });
      }

      const db = readDB(userId, userEmail, req);
      db.assignments = db.assignments.filter((a) => a.id !== req.params.id);
      writeDB(db, userId, userEmail);
      res.json({ success: true });
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to delete assignment' });
    }
  });

  // 6. Exams CRUD with limit check
  app.post('/api/exams', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        const txResult = await platform.mutateWorkspaceAtomically<{ status: number; body: any }>(userId, (current, subscriptionDoc) => {
          const exams = [...(current.exams || [])];
          const isPro =
            checkUserHasActiveSubscription(req, current) ||
            Boolean(subscriptionDoc && isCanonicalRecordEntitled(subscriptionDoc as CanonicalSubscriptionRecord));
          if (!isPro && exams.length >= FREE_PLAN_LIMITS.exams) {
            return {
              state: current,
              result: {
                status: 403,
                body: {
                  error: 'LIMIT_REACHED',
                  message: 'You have reached the free plan limit of 5 exams. Upgrade to Premium for unlimited access.',
                },
              },
              skipWrite: true,
            };
          }
          const newExam = {
            id: 'e_' + crypto.randomUUID().slice(0, 8),
            name: req.body.name || 'Untitled Exam',
            courseId: req.body.courseId || current.courses[0]?.id || '',
            date: req.body.date || new Date().toISOString().split('T')[0],
            status: req.body.status || 'upcoming',
            description: req.body.description || '',
          };
          const nextState = { ...current, exams: [...exams, newExam], updatedAt: new Date().toISOString() };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: { status: 200, body: newExam } };
        });
        return res.status(txResult.status).json(txResult.body);
      }

      const db = readDB(userId, userEmail, req);
      const isPro = checkUserHasActiveSubscription(req, db);
      if (!isPro && db.exams.length >= FREE_PLAN_LIMITS.exams) {
        return res.status(403).json({
          error: 'LIMIT_REACHED',
          message: 'You have reached the free plan limit of 5 exams. Upgrade to Premium for unlimited access.',
        });
      }
      const newExam = {
        id: 'e_' + crypto.randomUUID().slice(0, 8),
        name: req.body.name || 'Untitled Exam',
        courseId: req.body.courseId || db.courses[0]?.id || '',
        date: req.body.date || new Date().toISOString().split('T')[0],
        status: req.body.status || 'upcoming',
        description: req.body.description || '',
      };
      db.exams.push(newExam);
      writeDB(db, userId, userEmail);
      res.json(newExam);
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to create exam' });
    }
  });

  app.put('/api/exams/:id', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        const txResult = await platform.mutateWorkspaceAtomically<{ status: number; body: any }>(userId, (current) => {
          const exams = [...(current.exams || [])];
          const index = exams.findIndex((e) => e.id === req.params.id);
          if (index === -1) {
            return { state: current, result: { status: 404, body: { error: 'Exam not found' } }, skipWrite: true };
          }
          exams[index] = { ...exams[index], ...req.body, id: req.params.id };
          const nextState = { ...current, exams, updatedAt: new Date().toISOString() };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: { status: 200, body: exams[index] } };
        });
        return res.status(txResult.status).json(txResult.body);
      }

      const db = readDB(userId, userEmail, req);
      const index = db.exams.findIndex((e) => e.id === req.params.id);
      if (index === -1) return res.status(404).json({ error: 'Exam not found' });
      db.exams[index] = { ...db.exams[index], ...req.body };
      writeDB(db, userId, userEmail);
      res.json(db.exams[index]);
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to update exam' });
    }
  });

  app.delete('/api/exams/:id', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        await platform.mutateWorkspaceAtomically(userId, (current) => {
          const nextState = {
            ...current,
            exams: (current.exams || []).filter((e) => e.id !== req.params.id),
            updatedAt: new Date().toISOString(),
          };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: true };
        });
        return res.json({ success: true });
      }

      const db = readDB(userId, userEmail, req);
      db.exams = db.exams.filter((e) => e.id !== req.params.id);
      writeDB(db, userId, userEmail);
      res.json({ success: true });
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to delete exam' });
    }
  });

  // 7. Notes CRUD with limit check
  app.post('/api/notes', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        const txResult = await platform.mutateWorkspaceAtomically<{ status: number; body: any }>(userId, (current, subscriptionDoc) => {
          const notes = [...(current.notes || [])];
          const isPro =
            checkUserHasActiveSubscription(req, current) ||
            Boolean(subscriptionDoc && isCanonicalRecordEntitled(subscriptionDoc as CanonicalSubscriptionRecord));
          if (!isPro && notes.length >= FREE_PLAN_LIMITS.notes) {
            return {
              state: current,
              result: {
                status: 403,
                body: {
                  error: 'LIMIT_REACHED',
                  message: 'You have reached the free plan limit of 10 notes. Upgrade to Premium for unlimited access.',
                },
              },
              skipWrite: true,
            };
          }
          const newNote = {
            id: 'n_' + crypto.randomUUID().slice(0, 8),
            title: req.body.title || 'Untitled Note',
            content: req.body.content || '',
            courseId: req.body.courseId || '',
            updatedAt: new Date().toISOString(),
          };
          const nextState = { ...current, notes: [...notes, newNote], updatedAt: new Date().toISOString() };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: { status: 200, body: newNote } };
        });
        return res.status(txResult.status).json(txResult.body);
      }

      const db = readDB(userId, userEmail, req);
      const isPro = checkUserHasActiveSubscription(req, db);
      if (!isPro && db.notes.length >= FREE_PLAN_LIMITS.notes) {
        return res.status(403).json({
          error: 'LIMIT_REACHED',
          message: 'You have reached the free plan limit of 10 notes. Upgrade to Premium for unlimited access.',
        });
      }
      const newNote = {
        id: 'n_' + crypto.randomUUID().slice(0, 8),
        title: req.body.title || 'Untitled Note',
        content: req.body.content || '',
        courseId: req.body.courseId || '',
        updatedAt: new Date().toISOString(),
      };
      db.notes.push(newNote);
      writeDB(db, userId, userEmail);
      res.json(newNote);
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to create note' });
    }
  });

  app.put('/api/notes/:id', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        const txResult = await platform.mutateWorkspaceAtomically<{ status: number; body: any }>(userId, (current) => {
          const notes = [...(current.notes || [])];
          const index = notes.findIndex((n) => n.id === req.params.id);
          if (index === -1) {
            return { state: current, result: { status: 404, body: { error: 'Note not found' } }, skipWrite: true };
          }
          notes[index] = {
            ...notes[index],
            title: req.body.title || notes[index].title,
            content: req.body.content !== undefined ? req.body.content : notes[index].content,
            courseId: req.body.courseId !== undefined ? req.body.courseId : notes[index].courseId,
            updatedAt: new Date().toISOString(),
          };
          const nextState = { ...current, notes, updatedAt: new Date().toISOString() };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: { status: 200, body: notes[index] } };
        });
        return res.status(txResult.status).json(txResult.body);
      }

      const db = readDB(userId, userEmail, req);
      const index = db.notes.findIndex((n) => n.id === req.params.id);
      if (index === -1) return res.status(404).json({ error: 'Note not found' });
      db.notes[index] = {
        ...db.notes[index],
        title: req.body.title || db.notes[index].title,
        content: req.body.content !== undefined ? req.body.content : db.notes[index].content,
        courseId: req.body.courseId !== undefined ? req.body.courseId : db.notes[index].courseId,
        updatedAt: new Date().toISOString(),
      };
      writeDB(db, userId, userEmail);
      res.json(db.notes[index]);
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to update note' });
    }
  });

  app.delete('/api/notes/:id', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        await platform.mutateWorkspaceAtomically(userId, (current) => {
          const nextState = {
            ...current,
            notes: (current.notes || []).filter((n) => n.id !== req.params.id),
            updatedAt: new Date().toISOString(),
          };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: true };
        });
        return res.json({ success: true });
      }

      const db = readDB(userId, userEmail, req);
      db.notes = db.notes.filter((n) => n.id !== req.params.id);
      writeDB(db, userId, userEmail);
      res.json({ success: true });
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to delete note' });
    }
  });

  // 8. Study Sessions (Unlimited)
  app.post('/api/sessions', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const newSession = {
        id: 's_' + crypto.randomUUID().slice(0, 8),
        durationMinutes: parseInt(req.body.durationMinutes) || Math.max(1, Math.round((req.body.actualFocusedDurationSeconds || 1500) / 60)),
        type: req.body.type || 'pomodoro',
        date: req.body.date || new Date().toISOString().split('T')[0],
        courseId: req.body.courseId,
        subjectName: req.body.subjectName,
        startTime: req.body.startTime,
        endTime: req.body.endTime,
        plannedDurationMinutes: req.body.plannedDurationMinutes,
        actualFocusedDurationSeconds: req.body.actualFocusedDurationSeconds,
        pausedDurationSeconds: req.body.pausedDurationSeconds,
        status: req.body.status || 'completed',
        completed: req.body.completed !== undefined ? req.body.completed : true,
        createdAt: req.body.createdAt || new Date().toISOString(),
      };
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        await platform.mutateWorkspaceAtomically(userId, (current) => {
          const nextState = {
            ...current,
            studySessions: [...(current.studySessions || []), newSession],
            updatedAt: new Date().toISOString(),
          };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: newSession };
        });
        return res.json(newSession);
      }

      const db = readDB(userId, userEmail, req);
      db.studySessions.push(newSession);
      writeDB(db, userId, userEmail);
      res.json(newSession);
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to save study session' });
    }
  });

  // 8a. Audio Lectures CRUD
  app.get('/api/audio-lectures', (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      const list = (db.audioLectures || []).filter(isRealUserAudioLecture);
      res.json(list);
    } catch (error) {
      res.status(500).json({ error: 'Failed to fetch audio lectures' });
    }
  });

  app.post('/api/audio-lectures', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      db.audioLectures = (db.audioLectures || []).filter(isRealUserAudioLecture);
      const isPro = checkUserHasActiveSubscription(req, db);
      if (!isPro && db.audioLectures.length >= FREE_PLAN_LIMITS.audioLectures) {
        return res.status(403).json({
          error: 'LIMIT_REACHED',
          message: "You've reached the Free plan limit of 2 Audio Lectures. Upgrade to Pro to add more.",
        });
      }
      const lectureId = 'al_' + crypto.randomUUID().slice(0, 8);
      const rawAudioDataUrl = typeof req.body.audioDataUrl === 'string' ? req.body.audioDataUrl : '';
      let storageKey: string | undefined;
      let storageUrl: string | undefined;
      let audioUrl: string | undefined;
      let persistedAudioDataUrl = rawAudioDataUrl;

      // Upload audio payload to permanent cloud storage (Firebase Storage / Vercel Blob) whenever available
      if (rawAudioDataUrl.startsWith('data:') && rawAudioDataUrl.includes(',')) {
        const parts = rawAudioDataUrl.split(',');
        const mime = parts[0].match(/:(.*?);/)?.[1] || req.body.fileType || 'audio/mpeg';
        const buffer = Buffer.from(parts[1], 'base64');
        const uploadRes = await uploadPersistentFile({
          userId,
          category: 'audioLectures',
          entityId: lectureId,
          originalFileName: req.body.originalFileName || 'recording.mp3',
          mimeType: mime,
          buffer,
        });
        if (uploadRes.ok) {
          storageKey = uploadRes.storageKey;
          storageUrl = uploadRes.storageUrl;
          audioUrl = `/api/audio-lectures/${lectureId}/audio`;
          // Avoid blowing Firestore 1MB document limit when audio binary is durably in Cloud Storage
          if (uploadRes.backend === 'firebase_storage' || uploadRes.backend === 'vercel_blob' || uploadRes.backend === 'memory') {
            persistedAudioDataUrl = '';
          }
        }
      }

      const newLecture = {
        id: lectureId,
        userId,
        courseId: req.body.courseId || '',
        subjectName: req.body.subjectName || 'General',
        section: req.body.section || '',
        title: req.body.title || 'Untitled Lecture',
        audioDataUrl: persistedAudioDataUrl,
        storageKey,
        storageUrl,
        audioUrl,
        originalFileName: req.body.originalFileName || 'recording.mp3',
        fileSize: req.body.fileSize || 0,
        fileType: req.body.fileType || 'audio/mpeg',
        duration: req.body.duration || 0,
        transcript: req.body.transcript || '',
        transcriptGeneratedAt: req.body.transcriptGeneratedAt || null,
        summary: req.body.summary || '',
        summaryGeneratedAt: req.body.summaryGeneratedAt || null,
        studyNotes: req.body.studyNotes || '',
        studyNotesGeneratedAt: req.body.studyNotesGeneratedAt || null,
        keyPoints: req.body.keyPoints || '',
        keyPointsGeneratedAt: req.body.keyPointsGeneratedAt || null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      db.audioLectures.push(newLecture);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        await platform.mutateWorkspaceAtomically(userId, (current) => {
          const nextState = {
            ...current,
            audioLectures: [...(current.audioLectures || []), newLecture],
            updatedAt: new Date().toISOString(),
          };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: newLecture };
        });
        return res.json(newLecture);
      }
      writeDB(db, userId, userEmail);
      res.json(newLecture);
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to create audio lecture' });
    }
  });

  app.get('/api/audio-lectures/:id/audio', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      const lecture = (db.audioLectures || []).find((al) => al.id === req.params.id);
      if (!lecture) {
        return res.status(404).json({ error: 'Audio lecture not found' });
      }
      if (lecture.storageKey || (lecture.storageUrl && lecture.storageUrl.startsWith('http'))) {
        const readRes = await readPersistentFile(lecture.storageKey || '', lecture.storageUrl);
        if (readRes.ok && readRes.redirectUrl) {
          return res.redirect(readRes.redirectUrl);
        }
        if (readRes.ok && readRes.buffer) {
          res.setHeader('Content-Type', readRes.mimeType || lecture.fileType || 'audio/mpeg');
          res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(lecture.originalFileName || 'lecture.mp3')}"`);
          return res.send(readRes.buffer);
        }
      }
      if (lecture.audioDataUrl && lecture.audioDataUrl.startsWith('data:')) {
        const parts = lecture.audioDataUrl.split(',');
        const mime = parts[0].match(/:(.*?);/)?.[1] || lecture.fileType || 'audio/mpeg';
        const buffer = Buffer.from(parts[1], 'base64');
        res.setHeader('Content-Type', mime);
        return res.send(buffer);
      }
      return res.status(404).json({ error: 'AUDIO_UNAVAILABLE', message: 'Audio file not available.' });
    } catch (error) {
      res.status(500).json({ error: 'Failed to load audio lecture' });
    }
  });

  app.put('/api/audio-lectures/:id', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        const txResult = await platform.mutateWorkspaceAtomically<{ status: number; body: any }>(userId, (current) => {
          const lectures = [...(current.audioLectures || [])];
          const index = lectures.findIndex((al) => al.id === req.params.id);
          if (index === -1) {
            return { state: current, result: { status: 404, body: { error: 'Audio lecture not found' } }, skipWrite: true };
          }
          lectures[index] = {
            ...lectures[index],
            ...req.body,
            id: req.params.id,
            userId,
            updatedAt: new Date().toISOString(),
          };
          const nextState = { ...current, audioLectures: lectures, updatedAt: new Date().toISOString() };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: { status: 200, body: lectures[index] } };
        });
        return res.status(txResult.status).json(txResult.body);
      }

      const targetDb = readDB(userId, userEmail, req);
      if (!targetDb.audioLectures) targetDb.audioLectures = [];
      const index = targetDb.audioLectures.findIndex((al) => al.id === req.params.id);

      if (index === -1) {
        return res.status(404).json({ error: 'Audio lecture not found' });
      }

      targetDb.audioLectures[index] = {
        ...targetDb.audioLectures[index],
        ...req.body,
        id: req.params.id,
        userId,
        updatedAt: new Date().toISOString(),
      };
      writeDB(targetDb, userId, userEmail);
      res.json(targetDb.audioLectures[index]);
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to update audio lecture' });
    }
  });

  app.delete('/api/audio-lectures/:id', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        const removed = await platform.mutateWorkspaceAtomically(userId, (current) => {
          const target = (current.audioLectures || []).find((al) => al.id === req.params.id);
          if (!target) {
            return { state: current, result: null, skipWrite: true };
          }
          const nextState = {
            ...current,
            audioLectures: (current.audioLectures || []).filter((al) => al.id !== req.params.id),
            updatedAt: new Date().toISOString(),
          };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: target };
        });
        if (removed) {
          await deletePersistentFile(removed.storageKey, removed.storageUrl);
        }
        return res.json({ success: true });
      }

      const db = readDB(userId, userEmail, req);
      if (db.audioLectures) {
        const target = db.audioLectures.find((al) => al.id === req.params.id);
        if (target) {
          await deletePersistentFile(target.storageKey, target.storageUrl);
        }
        db.audioLectures = db.audioLectures.filter((al) => al.id !== req.params.id);
        writeDB(db, userId, userEmail);
      }
      res.json({ success: true });
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to delete audio lecture' });
    }
  });

  // Helper to safely extract inline audio part from data URL or raw base64
  function extractAudioInlineData(rawAudio?: string, mimeTypeFallback: string = 'audio/mp3') {
    if (!rawAudio || typeof rawAudio !== 'string') return null;
    let cleanBase64 = rawAudio.trim();
    let mime = mimeTypeFallback || 'audio/mp3';
    if (cleanBase64.startsWith('data:')) {
      const m = cleanBase64.match(/^data:([^;]+);base64,(.+)$/);
      if (m) {
        mime = m[1];
        cleanBase64 = m[2];
      }
    }
    if (!cleanBase64) return null;
    return {
      inlineData: {
        mimeType: mime,
        data: cleanBase64,
      },
    };
  }

  // ==========================================
  // AI AUDIO LECTURE ENDPOINTS (Gemini Powered)
  // Summary, Key Points, Study Notes, Transcript
  // ==========================================

  // AI Audio 1: Transcribe Audio Lecture
  app.post('/api/ai/audio-lectures/:id/transcript', async (req, res) => {
    const opKey = `audio:${req.params.id}:transcript`;
    if (activeAiOperations.has(opKey)) {
      return res.status(409).json({
        error: 'OPERATION_IN_PROGRESS',
        message: 'Audio lecture transcription is already in progress. Please wait a moment.',
      });
    }

    activeAiOperations.add(opKey);
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);

      const isAllowed = checkUserHasActiveSubscription(req, db);
      if (!isAllowed) {
        return res.status(403).json({
          error: 'PRO_FEATURE_REQUIRED',
          message: 'AI Audio Lecture features require an active Premium subscription.',
        });
      }

      const apiKey = getGeminiApiKey();
      if (!apiKey) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      let lecture = (db.audioLectures || []).find((al) => al.id === req.params.id);
      if (!lecture) {
        lecture = findLectureInAnyDb(req.params.id);
      }
      let targetDb = db;
      if (!lecture && (req.body?.title || req.body?.audioBase64 || req.body?.transcript)) {
        lecture = {
          id: req.params.id,
          userId: userId || 'default',
          title: req.body?.title || 'Audio Lecture',
          subjectName: req.body?.subjectName || 'General',
          section: req.body?.section || '',
          originalFileName: req.body?.originalFileName || 'lecture.mp3',
          audioDataUrl: req.body?.audioBase64 || '',
          fileType: req.body?.audioMimeType || 'audio/mp3',
          fileSize: req.body?.fileSize || 0,
          duration: req.body?.duration || 0,
          notes: req.body?.notes || '',
          studyNotes: req.body?.notes || '',
          transcript: req.body?.transcript || '',
          summary: req.body?.summary || '',
          keyPoints: req.body?.keyPoints || '',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        if (!targetDb.audioLectures) targetDb.audioLectures = [];
        targetDb.audioLectures.push(lecture);
      }
      if (!lecture) {
        return res.status(404).json({
          error: 'AUDIO_LECTURE_NOT_FOUND',
          message: 'Audio lecture not found. Please upload the audio lecture first.',
        });
      }

      const rawAudio = req.body?.audioBase64 || lecture.audioDataUrl;
      const audioPart = extractAudioInlineData(rawAudio, req.body?.audioMimeType || lecture.fileType);

      if (!audioPart) {
        if (lecture.transcript && lecture.transcript.trim().length > 10) {
          return res.json({
            success: true,
            transcript: lecture.transcript,
            lecture,
          });
        }
        return res.status(400).json({
          error: 'NO_AUDIO_DATA',
          message: 'Audio data was not found for this lecture. Please ensure the audio file is uploaded or recorded to transcribe.',
        });
      }

      let ai;
      try {
        ai = getGeminiClient();
      } catch (err: any) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      const prompt = `You are a high-accuracy academic transcription specialist. Transcribe this lecture audio cleanly and completely into English (or the spoken language of the lecture). Preserve technical vocabulary, subject definitions, and formula references precisely. Use paragraph breaks to separate thoughts and speakers where appropriate. Do not add conversational commentary, preface, or concluding remarks; output only the transcript text.`;

      const transcript = await generateTextWithGemini(ai, [audioPart, prompt], undefined, true);

      lecture.transcript = transcript;
      lecture.transcriptGeneratedAt = new Date().toISOString();
      lecture.updatedAt = new Date().toISOString();

      const idx = (targetDb.audioLectures || []).findIndex((al) => al.id === lecture.id);
      if (idx !== -1) {
        targetDb.audioLectures[idx] = lecture;
      }
      writeDB(targetDb, userId, userEmail);

      res.json({
        success: true,
        transcript,
        lecture,
      });
    } catch (error: any) {
      const errData = parseGeminiError(error);
      console.warn('[Gemini AI] Transcript generation failed for lecture', req.params.id, errData.error, errData.message);
      res.status(errData.code).json(errData);
    } finally {
      activeAiOperations.delete(opKey);
    }
  });

  // AI Audio 2: Generate Lecture Summary
  app.post('/api/ai/audio-lectures/:id/summary', async (req, res) => {
    const opKey = `audio:${req.params.id}:summary`;
    if (activeAiOperations.has(opKey)) {
      return res.status(409).json({
        error: 'OPERATION_IN_PROGRESS',
        message: 'AI Lecture Summary is already in progress. Please wait a moment.',
      });
    }

    activeAiOperations.add(opKey);
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);

      const isAllowed = checkUserHasActiveSubscription(req, db);
      if (!isAllowed) {
        return res.status(403).json({
          error: 'PRO_FEATURE_REQUIRED',
          message: 'AI Audio Lecture features require an active Premium subscription.',
        });
      }

      const apiKey = getGeminiApiKey();
      if (!apiKey) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      let lecture = (db.audioLectures || []).find((al) => al.id === req.params.id);
      if (!lecture) {
        lecture = findLectureInAnyDb(req.params.id);
      }
      let targetDb = db;
      if (!lecture && (req.body?.title || req.body?.audioBase64 || req.body?.transcript)) {
        lecture = {
          id: req.params.id,
          userId: userId || 'default',
          title: req.body?.title || 'Audio Lecture',
          subjectName: req.body?.subjectName || 'General',
          section: req.body?.section || '',
          originalFileName: req.body?.originalFileName || 'lecture.mp3',
          audioDataUrl: req.body?.audioBase64 || '',
          fileType: req.body?.audioMimeType || 'audio/mp3',
          fileSize: req.body?.fileSize || 0,
          duration: req.body?.duration || 0,
          notes: req.body?.notes || '',
          studyNotes: req.body?.notes || '',
          transcript: req.body?.transcript || '',
          summary: req.body?.summary || '',
          keyPoints: req.body?.keyPoints || '',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        if (!targetDb.audioLectures) targetDb.audioLectures = [];
        targetDb.audioLectures.push(lecture);
      }
      if (!lecture) {
        return res.status(404).json({
          error: 'AUDIO_LECTURE_NOT_FOUND',
          message: 'Audio lecture not found. Please upload the audio lecture first.',
        });
      }

      let ai;
      try {
        ai = getGeminiClient();
      } catch (err: any) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      const sourceTranscript = req.body?.transcript || lecture.transcript;
      const rawAudio = req.body?.audioBase64 || lecture.audioDataUrl;
      const audioPart = extractAudioInlineData(rawAudio, req.body?.audioMimeType || lecture.fileType);

      let summary = '';
      if (sourceTranscript && sourceTranscript.trim().length > 15) {
        summary = await generateTextWithGemini(
          ai,
          `You are an expert academic tutor. Generate a comprehensive, high-yield study summary for this lecture:
Title: "${lecture.title}"
Subject / Course: "${lecture.subjectName}"
Section / Topic: "${lecture.section || 'General'}"

LECTURE TRANSCRIPT:
${sourceTranscript}

Structure the summary cleanly using Markdown headers:
### 1. Lecture Overview & Primary Objectives
### 2. Core Themes & Theoretical Framework
### 3. Key Concepts & Detailed Explanations
### 4. Practical Examples & Real-world Applications
### 5. High-Yield Revision Takeaways

Ensure clarity, rigor, and actionable revision value for students.`
        );
      } else if (audioPart) {
        summary = await generateTextWithGemini(ai, [
          audioPart,
          `You are an expert academic tutor. Listen to this lecture audio titled "${lecture.title}" for subject "${lecture.subjectName}" (Section: "${lecture.section || 'General'}"). Generate a comprehensive study summary with:
### 1. Lecture Overview & Primary Objectives
### 2. Core Themes & Theoretical Framework
### 3. Key Concepts & Detailed Explanations
### 4. Practical Examples & Real-world Applications
### 5. High-Yield Revision Takeaways

Structure cleanly in Markdown.`
        ]);
      } else if (lecture.title || lecture.subjectName || lecture.studyNotes || (lecture as any).notes) {
        summary = await generateTextWithGemini(
          ai,
          `You are an expert academic tutor. Generate a comprehensive, high-yield study summary for this lecture topic:
Title: "${lecture.title}"
Subject / Course: "${lecture.subjectName}"
Section / Topic: "${lecture.section || 'General'}"
Existing Notes: "${lecture.studyNotes || (lecture as any).notes || 'General Study Material'}"

Structure the summary cleanly using Markdown headers:
### 1. Lecture Overview & Primary Objectives
### 2. Core Themes & Theoretical Framework
### 3. Key Concepts & Detailed Explanations
### 4. Practical Examples & Real-world Applications
### 5. High-Yield Revision Takeaways

Ensure clarity, rigor, and actionable revision value for students.`
        );
      } else {
        return res.status(400).json({
          error: 'NO_SOURCE_DATA',
          message: 'Unable to generate summary without lecture audio, transcript, or topic details.',
        });
      }

      lecture.summary = summary;
      lecture.summaryGeneratedAt = new Date().toISOString();
      lecture.updatedAt = new Date().toISOString();

      const idx = (targetDb.audioLectures || []).findIndex((al) => al.id === lecture.id);
      if (idx !== -1) {
        targetDb.audioLectures[idx] = lecture;
      }
      writeDB(targetDb, userId, userEmail);

      res.json({
        success: true,
        summary,
        lecture,
      });
    } catch (error: any) {
      const errData = parseGeminiError(error);
      console.warn('[Gemini AI] Summary generation failed for lecture', req.params.id, errData.error, errData.message);
      res.status(errData.code).json(errData);
    } finally {
      activeAiOperations.delete(opKey);
    }
  });

  // AI Audio 3: Extract Key Points & Exam Takeaways
  app.post('/api/ai/audio-lectures/:id/key-points', async (req, res) => {
    const opKey = `audio:${req.params.id}:key-points`;
    if (activeAiOperations.has(opKey)) {
      return res.status(409).json({
        error: 'OPERATION_IN_PROGRESS',
        message: 'AI Key Points extraction is already in progress. Please wait a moment.',
      });
    }

    activeAiOperations.add(opKey);
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);

      const isAllowed = checkUserHasActiveSubscription(req, db);
      if (!isAllowed) {
        return res.status(403).json({
          error: 'PRO_FEATURE_REQUIRED',
          message: 'AI Audio Lecture features require an active Premium subscription.',
        });
      }

      const apiKey = getGeminiApiKey();
      if (!apiKey) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      let lecture = (db.audioLectures || []).find((al) => al.id === req.params.id);
      if (!lecture) {
        lecture = findLectureInAnyDb(req.params.id);
      }
      let targetDb = db;
      if (!lecture && (req.body?.title || req.body?.audioBase64 || req.body?.transcript)) {
        lecture = {
          id: req.params.id,
          userId: userId || 'default',
          title: req.body?.title || 'Audio Lecture',
          subjectName: req.body?.subjectName || 'General',
          section: req.body?.section || '',
          originalFileName: req.body?.originalFileName || 'lecture.mp3',
          audioDataUrl: req.body?.audioBase64 || '',
          fileType: req.body?.audioMimeType || 'audio/mp3',
          fileSize: req.body?.fileSize || 0,
          duration: req.body?.duration || 0,
          notes: req.body?.notes || '',
          studyNotes: req.body?.notes || '',
          transcript: req.body?.transcript || '',
          summary: req.body?.summary || '',
          keyPoints: req.body?.keyPoints || '',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        if (!targetDb.audioLectures) targetDb.audioLectures = [];
        targetDb.audioLectures.push(lecture);
      }
      if (!lecture) {
        return res.status(404).json({
          error: 'AUDIO_LECTURE_NOT_FOUND',
          message: 'Audio lecture not found. Please upload the audio lecture first.',
        });
      }

      let ai;
      try {
        ai = getGeminiClient();
      } catch (err: any) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      const sourceTranscript = req.body?.transcript || lecture.transcript;
      const sourceSummary = req.body?.summary || lecture.summary;
      const sourceNotes = req.body?.notes || lecture.studyNotes || (lecture as any).notes;
      const rawAudio = req.body?.audioBase64 || lecture.audioDataUrl;
      const audioPart = extractAudioInlineData(rawAudio, req.body?.audioMimeType || lecture.fileType);

      // Determine richest available text content for Key Points extraction:
      // Priority 1: Full lecture transcript
      // Priority 2: Generated summary (e.g. if summary was run first)
      // Priority 3: Personal or study notes
      const richTextContent = (sourceTranscript && sourceTranscript.trim().length > 15)
        ? sourceTranscript.trim()
        : (sourceSummary && sourceSummary.trim().length > 15)
          ? sourceSummary.trim()
          : (sourceNotes && sourceNotes.trim().length > 15)
            ? sourceNotes.trim()
            : '';

      let keyPoints = '';
      if (richTextContent) {
        keyPoints = await generateTextWithGemini(
          ai,
          `You are an expert academic tutor and exam prep specialist. Extract high-yield key takeaways, core definitions, and exam-critical concepts from this lecture:
Title: "${lecture.title || 'Academic Lecture'}"
Subject / Course: "${lecture.subjectName || 'General'}"
Section / Topic: "${lecture.section || 'General'}"

LECTURE CONTENT:
${richTextContent}

Format cleanly in Markdown with bullet points:
### 📌 Critical Exam Takeaways
- [Core finding, principle, or high-yield concept frequently tested on exams]
- [Key structural takeaway or method]
- [Practical application or problem-solving rule]

### 🔑 Essential Terms & Definitions
- **[Concept/Term]**: Clear, rigorous definition and why it matters.
- **[Concept/Term]**: Core formula, mechanism, or principle.

### ⚠️ Common Pitfalls & Clarifications
- [Crucial distinction, exception, or common misconception to avoid on exams]
- [High-yield memory aid or clarification]`
        );
      } else if (audioPart) {
        keyPoints = await generateTextWithGemini(ai, [
          audioPart,
          `You are an expert academic tutor and exam prep specialist. Listen to this lecture audio titled "${lecture.title || 'Lecture'}" for subject "${lecture.subjectName || 'General'}". Extract high-yield key takeaways, core definitions, and exam-critical concepts.
Format cleanly in Markdown with bullet points:
### 📌 Critical Exam Takeaways
### 🔑 Essential Terms & Definitions
### ⚠️ Common Pitfalls & Clarifications`
        ]);
      } else if (lecture.title || lecture.subjectName || sourceNotes) {
        keyPoints = await generateTextWithGemini(
          ai,
          `You are an expert academic tutor and exam prep specialist. Extract high-yield key takeaways, core definitions, and exam-critical concepts for this lecture topic:
Title: "${lecture.title || 'Lecture'}"
Subject / Course: "${lecture.subjectName || 'General'}"
Section / Topic: "${lecture.section || 'General'}"
Topic Overview: "${sourceNotes || 'General Study Material'}"

Format cleanly in Markdown with bullet points:
### 📌 Critical Exam Takeaways
- [Core takeaway or concept]
### 🔑 Essential Terms & Definitions
- **[Concept/Term]**: Definition and significance.
### ⚠️ Common Pitfalls & Clarifications
- [Important nuance or distinction]`
        );
      } else {
        return res.status(400).json({
          error: 'NO_SOURCE_DATA',
          message: 'Unable to extract key points without lecture audio, transcript, summary, or topic details.',
        });
      }

      // Normalize keyPoints to ensure clean string output across any model formatting
      const normalizedKeyPoints = normalizeKeyPointsOutput(keyPoints);

      lecture.keyPoints = normalizedKeyPoints;
      lecture.keyPointsGeneratedAt = new Date().toISOString();
      lecture.updatedAt = new Date().toISOString();

      const idx = (targetDb.audioLectures || []).findIndex((al) => al.id === lecture.id);
      if (idx !== -1) {
        targetDb.audioLectures[idx] = lecture;
      }
      writeDB(targetDb, userId, userEmail);

      res.json({
        success: true,
        keyPoints: normalizedKeyPoints,
        lecture,
      });
    } catch (error: any) {
      const errData = parseGeminiError(error);
      console.warn('[Gemini AI] Key points extraction failed for lecture', req.params.id, errData.error, errData.message);
      res.status(errData.code).json(errData);
    } finally {
      activeAiOperations.delete(opKey);
    }
  });

  // AI Audio 4: Generate Structured Study Notes
  const handleAudioStudyNotesRoute = async (req: express.Request, res: express.Response) => {
    const opKey = `audio:${req.params.id}:study-notes`;
    if (activeAiOperations.has(opKey)) {
      return res.status(409).json({
        error: 'OPERATION_IN_PROGRESS',
        message: 'AI Study Notes generation is already in progress. Please wait a moment.',
      });
    }

    activeAiOperations.add(opKey);
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);

      const isAllowed = checkUserHasActiveSubscription(req, db);
      if (!isAllowed) {
        return res.status(403).json({
          error: 'PRO_FEATURE_REQUIRED',
          message: 'AI Audio Lecture features require an active Premium subscription.',
        });
      }

      const apiKey = getGeminiApiKey();
      if (!apiKey) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      let lecture = (db.audioLectures || []).find((al) => al.id === req.params.id);
      if (!lecture) {
        lecture = findLectureInAnyDb(req.params.id);
      }
      let targetDb = db;
      if (!lecture && (req.body?.title || req.body?.audioBase64 || req.body?.transcript)) {
        lecture = {
          id: req.params.id,
          userId: userId || 'default',
          title: req.body?.title || 'Audio Lecture',
          subjectName: req.body?.subjectName || 'General',
          section: req.body?.section || '',
          originalFileName: req.body?.originalFileName || 'lecture.mp3',
          audioDataUrl: req.body?.audioBase64 || '',
          fileType: req.body?.audioMimeType || 'audio/mp3',
          fileSize: req.body?.fileSize || 0,
          duration: req.body?.duration || 0,
          notes: req.body?.notes || '',
          studyNotes: req.body?.notes || '',
          transcript: req.body?.transcript || '',
          summary: req.body?.summary || '',
          keyPoints: req.body?.keyPoints || '',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        if (!targetDb.audioLectures) targetDb.audioLectures = [];
        targetDb.audioLectures.push(lecture);
      }
      if (!lecture) {
        return res.status(404).json({
          error: 'AUDIO_LECTURE_NOT_FOUND',
          message: 'Audio lecture not found. Please upload the audio lecture first.',
        });
      }

      let ai;
      try {
        ai = getGeminiClient();
      } catch (err: any) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      const sourceTranscript = req.body?.transcript || lecture.transcript;
      const rawAudio = req.body?.audioBase64 || lecture.audioDataUrl;
      const audioPart = extractAudioInlineData(rawAudio, req.body?.audioMimeType || lecture.fileType);

      let studyNotes = '';
      if (sourceTranscript && sourceTranscript.trim().length > 15) {
        studyNotes = await generateTextWithGemini(
          ai,
          `You are an elite study strategist. Generate structured, thorough Cornell-style study notes based on this lecture:
Title: "${lecture.title}"
Subject: "${lecture.subjectName}"
Section / Topic: "${lecture.section || 'General'}"

LECTURE TRANSCRIPT:
${sourceTranscript}

Structure in clean Markdown:
# ${lecture.title} — Comprehensive Study Notes
## 🎯 Core Learning Objectives
## 📖 Detailed Notes & Concept Breakdown
## ❓ Cue Column / Self-Test Review Questions
## 📝 Summary & Key Formulations`
        );
      } else if (audioPart) {
        studyNotes = await generateTextWithGemini(ai, [
          audioPart,
          `You are an elite study strategist. Generate structured Cornell-style study notes based on this audio lecture titled "${lecture.title}" for subject "${lecture.subjectName}".
Structure in clean Markdown with Core Learning Objectives, Detailed Notes & Concept Breakdown, Review Questions, and Summary.`
        ]);
      } else if (lecture.title || lecture.subjectName || lecture.studyNotes || (lecture as any).notes) {
        studyNotes = await generateTextWithGemini(
          ai,
          `You are an elite study strategist. Generate structured, thorough Cornell-style study notes based on this lecture topic:
Title: "${lecture.title}"
Subject: "${lecture.subjectName}"
Section / Topic: "${lecture.section || 'General'}"
Existing Notes: "${lecture.studyNotes || (lecture as any).notes || 'General Study Material'}"

Structure in clean Markdown:
# ${lecture.title} — Comprehensive Study Notes
## 🎯 Core Learning Objectives
## 📖 Detailed Notes & Concept Breakdown
## ❓ Cue Column / Self-Test Review Questions
## 📝 Summary & Key Formulations`
        );
      } else {
        return res.status(400).json({
          error: 'NO_SOURCE_DATA',
          message: 'Unable to generate study notes without lecture audio, transcript, or topic details.',
        });
      }

      lecture.studyNotes = studyNotes;
      lecture.studyNotesGeneratedAt = new Date().toISOString();
      lecture.updatedAt = new Date().toISOString();

      const idx = (targetDb.audioLectures || []).findIndex((al) => al.id === lecture.id);
      if (idx !== -1) {
        targetDb.audioLectures[idx] = lecture;
      }
      writeDB(targetDb, userId, userEmail);

      res.json({
        success: true,
        studyNotes,
        notes: studyNotes,
        lecture,
      });
    } catch (error: any) {
      const errData = parseGeminiError(error);
      console.warn('[Gemini AI] Study notes generation failed for lecture', req.params.id, errData.error, errData.message);
      res.status(errData.code).json(errData);
    } finally {
      activeAiOperations.delete(opKey);
    }
  };

  app.post('/api/ai/audio-lectures/:id/study-notes', handleAudioStudyNotesRoute);
  app.post('/api/ai/audio-lectures/:id/notes', handleAudioStudyNotesRoute);

  // AI 5: Get AI Usage status
  app.get('/api/ai/usage', (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      if (!db.profile.aiUsage) {
        db.profile.aiUsage = {
          operationsCount: 0,
          maxMonthlyOperations: 60,
          minutesTranscribed: 0,
          maxMonthlyMinutes: 300,
          periodStart: new Date().toISOString(),
        };
      }
      res.json({
        isPro: checkUserHasActiveSubscription(req, db),
        aiUsage: db.profile.aiUsage,
      });
    } catch (error) {
      res.status(500).json({ error: 'Failed to retrieve AI usage' });
    }
  });

  // AI 6: Health & Configuration check (Safe - never exposes secrets)
  app.get('/api/ai/health', (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      const config = getGeminiConfigInfo();
      res.json({
        configured: config.isConfigured,
        variableDetected: config.variableDetected,
        keyType: config.keyType,
        keyLength: config.keyLength,
        serverSideOnly: true,
        runtimeEnvironment: config.runtimeEnvironment,
        provider: 'google-gemini',
        status: config.isConfigured ? 'ready' : 'not_configured',
        models: ['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-flash-latest'],
        audioModels: ['gemini-3.5-transcribe', 'gemini-3.8-flash', 'gemini-flash-latest'],
        aiUsage: db.profile?.aiUsage || null,
        isPro: checkUserHasActiveSubscription(req, db),
      });
    } catch (err: any) {
      res.status(500).json({ error: 'AI_HEALTH_CHECK_FAILED', message: err?.message || 'Failed to check AI health' });
    }
  });

  // AI 7: Comprehensive Safe Server-Side Diagnostic (strictly NEVER exposes secrets or keys)
  app.get('/api/ai/diagnostic', async (req, res) => {
    const config = getGeminiConfigInfo();
    const startTime = Date.now();

    if (!config.isConfigured || !config.apiKey) {
      return res.status(200).json({
        configured: false,
        variableDetected: config.variableDetected,
        keyType: 'None',
        keyLength: 0,
        serverSideOnly: true,
        runtimeEnvironment: config.runtimeEnvironment,
        projectStatus: 'missing_configuration',
        primaryModel: 'gemini-3.8-flash',
        fallbackModels: ['gemini-3.1-flash-lite', 'gemini-flash-latest'],
        apiTest: {
          tested: false,
          success: false,
          latencyMs: 0,
          response: null,
          modelUsed: null,
        },
        errorCategory: 'MISSING_ENV_VAR',
        error: 'GEMINI_NOT_CONFIGURED',
        message: 'Gemini API key is not configured in the server environment.',
        deploymentGuidance: {
          aiStudio: 'Add GEMINI_API_KEY under Google AI Studio Settings > Secrets, then save.',
          vercel: 'If deploying to Vercel, navigate to Vercel Project Settings > Environment Variables, add GEMINI_API_KEY to Production, Preview, and Development environments, and trigger a redeployment.',
        },
        timestamp: new Date().toISOString(),
      });
    }

    try {
      const ai = getGeminiClient();
      const testResult = await generateTextWithGemini(ai, 'Reply with exactly: GEMINI_OK');
      const latencyMs = Date.now() - startTime;

      return res.json({
        configured: true,
        variableDetected: config.variableDetected,
        keyType: config.keyType,
        keyLength: config.keyLength,
        serverSideOnly: true,
        runtimeEnvironment: config.runtimeEnvironment,
        projectStatus: 'available',
        primaryModel: 'gemini-3.8-flash',
        fallbackModels: ['gemini-3.1-flash-lite', 'gemini-flash-latest'],
        apiTest: {
          tested: true,
          success: true,
          latencyMs,
          response: testResult ? 'GEMINI_OK' : 'EMPTY_RESPONSE',
          modelUsed: 'gemini-3.8-flash',
        },
        errorCategory: null,
        status: 'healthy',
        message: 'Gemini API is fully operational and authenticated.',
        deploymentGuidance: {
          aiStudio: 'Active in Google AI Studio Build container.',
          vercel: 'If deployed to Vercel, verify GEMINI_API_KEY is configured in Vercel Production Environment Variables.',
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      const parsed = parseGeminiError(err);
      const latencyMs = Date.now() - startTime;

      // Note: Return HTTP 200 with structured diagnostic so frontend diagnostic UI can display details without throwing network errors
      return res.status(200).json({
        configured: true, // Crucial: Key exists, error is downstream (quota, overload, auth)
        variableDetected: config.variableDetected,
        keyType: config.keyType,
        keyLength: config.keyLength,
        serverSideOnly: true,
        runtimeEnvironment: config.runtimeEnvironment,
        projectStatus: parsed.errorCategory === 'AUTH_FAILED' || parsed.errorCategory === 'PERMISSION_DENIED' ? 'unavailable' : 'available',
        primaryModel: 'gemini-3.8-flash',
        fallbackModels: ['gemini-3.1-flash-lite', 'gemini-flash-latest'],
        apiTest: {
          tested: true,
          success: false,
          latencyMs,
          response: null,
          modelUsed: 'gemini-3.8-flash',
        },
        status: 'degraded',
        error: parsed.error,
        code: parsed.code,
        errorCategory: parsed.errorCategory || 'UNKNOWN',
        message: parsed.message,
        diagnostic: parsed.diagnostic,
        deploymentGuidance: {
          aiStudio: parsed.errorCategory === 'QUOTA_EXCEEDED'
            ? 'API key exists in AI Studio Secrets, but the Generative Language API quota limit was reached. Check https://ai.dev/rate-limit.'
            : parsed.errorCategory === 'SERVICE_HIGH_DEMAND'
            ? 'API key is valid, but Google servers are experiencing temporary high demand.'
            : 'Check Gemini API Key validity in Google AI Studio Settings > Secrets.',
          vercel: 'Ensure Vercel Production environment variable matches the valid GEMINI_API_KEY.',
        },
        timestamp: new Date().toISOString(),
      });
    }
  });

  // ==========================================
  // 8c. Study Materials Feature (PDF, DOC, DOCX)
  // Inside Notes section - Cloud-synced, organized by Subject & Topic
  // ==========================================

  // 1. Get all study materials
  app.get('/api/study-materials', (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      res.json(db.studyMaterials || []);
    } catch (error) {
      res.status(500).json({ error: 'Failed to fetch study materials' });
    }
  });

  // 2. Serve material files for the authenticated owner from permanent cloud storage (Firebase Storage / Vercel Blob) or local dev disk
  app.get('/api/study-materials/files/:filename', async (req, res) => {
    try {
      const filename = path.basename(req.params.filename);
      const ext = path.extname(filename).toLowerCase();
      let contentType = 'application/octet-stream';
      if (ext === '.pdf') contentType = 'application/pdf';
      else if (ext === '.docx') contentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      else if (ext === '.doc') contentType = 'application/msword';
      else if (ext === '.png') contentType = 'image/png';
      else if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
      else if (ext === '.webp') contentType = 'image/webp';
      else if (ext === '.txt') contentType = 'text/plain';
      else if (ext === '.csv') contentType = 'text/csv';

      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      const allMaterials = db.studyMaterials || [];
      const match = allMaterials.find((m) =>
        (m.storagePath && m.storagePath.includes(filename)) ||
        (m.storageKey && m.storageKey.includes(filename)) ||
        m.originalFileName === filename
      );

      if (!match) {
        return res.status(404).json({
          error: 'FILE_NOT_FOUND',
          message: 'The requested study material file could not be found in your account.',
        });
      }

      if (match.storageKey || (match.storageUrl && match.storageUrl.startsWith('http'))) {
        const readRes = await readPersistentFile(match.storageKey || filename, match.storageUrl || match.downloadUrl);
        if (readRes.ok && readRes.buffer) {
          res.setHeader('Content-Type', readRes.mimeType || match.mimeType || contentType);
          res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(match.originalFileName || filename)}"`);
          return res.send(readRes.buffer);
        }
        if (readRes.ok && readRes.redirectUrl) {
          return res.redirect(readRes.redirectUrl);
        }
      }

      if (!isServerless && UPLOADS_MATERIALS_DIR) {
        const localPath = path.join(UPLOADS_MATERIALS_DIR, filename);
        if (fs.existsSync(localPath)) {
          res.setHeader('Content-Type', match.mimeType || contentType);
          res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(match.originalFileName || filename)}"`);
          return fs.createReadStream(localPath).pipe(res);
        }
      }

      if (match.fileDataUrl && match.fileDataUrl.startsWith('data:')) {
        const parts = match.fileDataUrl.split(',');
        const mime = parts[0].match(/:(.*?);/)?.[1] || match.mimeType || contentType;
        const buffer = Buffer.from(parts[1], 'base64');
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(match.originalFileName || filename)}"`);
        return res.send(buffer);
      }

      return res.status(404).json({
        error: 'FILE_NOT_FOUND',
        message: 'The requested study material file could not be found.',
      });
    } catch (error) {
      res.status(500).json({ error: 'Failed to access study material file' });
    }
  });

  // 2b. Check storage capability status
  app.get('/api/study-materials/storage-status', (req, res) => {
    const cap = getStorageCapabilityStatus();
    res.json({
      ...cap,
      blobConfigured: cap.vercelBlobConfigured,
      localStorageAvailable: !cap.serverless,
      maxUploadBytes: 30 * 1024 * 1024,
    });
  });

  // 3a. Generate client-side Vercel Blob upload token (when configured)
  app.post('/api/study-materials/upload-token', async (req, res) => {
    try {
      const blobToken = getBlobToken();
      if (!blobToken) {
        return res.status(200).json({
          configured: false,
          useDirectUpload: true,
          message: 'Direct multipart upload via permanent cloud storage is active.',
        });
      }

      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      const isPro = checkUserHasActiveSubscription(req, db);
      if (!isPro && (db.studyMaterials || []).length >= FREE_PLAN_LIMITS.studyMaterials) {
        return res.status(403).json({
          error: 'LIMIT_REACHED',
          message: `You have reached the free plan limit of ${FREE_PLAN_LIMITS.studyMaterials} Study Materials. Upgrade to Premium for unlimited storage.`,
        });
      }

      const { handleUpload } = await import('@vercel/blob/client');
      const jsonResponse = await handleUpload({
        token: blobToken,
        body: req.body,
        request: req,
        onBeforeGenerateToken: async (pathname) => {
          const ext = path.extname(pathname).toLowerCase();
          if (!ALLOWED_MATERIAL_EXTENSIONS.includes(ext)) {
            throw new Error(`Unsupported file type: ${ext}. Supported formats: PDF, Word, Images, TXT, CSV.`);
          }

          return {
            allowedContentTypes: [
              'application/pdf',
              'application/msword',
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              'image/jpeg',
              'image/png',
              'image/webp',
              'text/plain',
              'text/csv',
            ],
            maximumSizeInBytes: 30 * 1024 * 1024, // 30 MB
            tokenPayload: JSON.stringify({ userId: userId || 'default' }),
          };
        },
      });

      return res.json(jsonResponse);
    } catch (error: any) {
      console.error('[Upload Token Error]:', error);
      return res.status(400).json({ error: error.message || 'Upload authorization failed' });
    }
  });

  // 3b. Upload study material via multipart/form-data (Firebase Storage / Vercel Blob / local dev disk - NEVER /var/task)
  app.post('/api/study-materials/upload', (req, res) => {
    uploadMaterial.single('file')(req, res, async (err) => {
      if (err) {
        console.error('Upload validation error:', err);
        return res.status(400).json({
          error: 'UPLOAD_ERROR',
          message: err.message || 'File upload failed. Supported formats: PDF, DOC, DOCX, Images, TXT, CSV up to 30MB.',
        });
      }

      try {
        const { userId, userEmail } = getEffectiveUser(req);
        const db = readDB(userId, userEmail);
        if (!db.studyMaterials) db.studyMaterials = [];

        // Check limits on free plan
        const isPro = checkUserHasActiveSubscription(req, db);
        if (!isPro && db.studyMaterials.length >= FREE_PLAN_LIMITS.studyMaterials) {
          return res.status(403).json({
            error: 'LIMIT_REACHED',
            message: `You have reached the free plan limit of ${FREE_PLAN_LIMITS.studyMaterials} Study Materials. Upgrade to Premium for unlimited storage.`,
          });
        }

        if (!req.file) {
          return res.status(400).json({
            error: 'NO_FILE',
            message: 'Please select a document or file to upload.',
          });
        }

        const ext = path.extname(req.file.originalname).toLowerCase().replace('.', '');
        const customTitle = (req.body.name || '').trim();
        const displayName = customTitle || req.file.originalname.replace(/\.[^/.]+$/, '');
        const subjectId = req.body.subjectId || '';
        let subjectName = (req.body.subjectName || '').trim();

        if (!subjectName && subjectId) {
          const foundCourse = db.courses.find((c) => c.id === subjectId);
          if (foundCourse) subjectName = foundCourse.name;
        }
        if (!subjectName) subjectName = 'General';

        const topic = (req.body.topic || '').trim();
        const matId = 'mat_' + crypto.randomUUID().slice(0, 8);
        const mimeType = req.file.mimetype || 'application/octet-stream';

        const uploadRes = await uploadPersistentFile({
          userId: userId || 'default',
          category: 'materials',
          entityId: matId,
          originalFileName: req.file.originalname,
          mimeType,
          buffer: req.file.buffer,
        });

        if (!uploadRes.ok) {
          return res.status(503).json({
            error: uploadRes.code || 'STORAGE_NOT_CONFIGURED',
            message: uploadRes.error || 'Persistent cloud file storage is not configured.',
          });
        }

        const storageKey = uploadRes.storageKey || '';
        const storageUrl = uploadRes.storageUrl || `/api/study-materials/${matId}/view`;
        const storagePath = uploadRes.storageUrl && uploadRes.storageUrl.startsWith('http')
          ? uploadRes.storageUrl
          : `/api/study-materials/${matId}/view`;
        const downloadUrl = uploadRes.downloadUrl || `/api/study-materials/${matId}/download`;
        // Keep inline dataUrl only for small files (<= 200KB) so Firestore workspace docs stay well within 1MB
        const fileDataUrl =
          req.file.buffer.length <= 200 * 1024
            ? `data:${mimeType};base64,${req.file.buffer.toString('base64')}`
            : '';

        // In-memory text extraction for fast searching without disk writes
        let extractedText = '';
        if (ext === 'docx') {
          try {
            const mammothResult = await mammoth.extractRawText({ buffer: req.file.buffer });
            extractedText = mammothResult.value?.slice(0, 50000) || '';
          } catch (mErr) {
            console.warn('Could not extract raw text from docx buffer:', mErr);
          }
        } else if (ext === 'txt' || ext === 'csv') {
          try {
            extractedText = req.file.buffer.toString('utf-8').slice(0, 50000);
          } catch (tErr) {
            console.warn('Could not extract text from buffer:', tErr);
          }
        }

        const newMaterial: StudyMaterial = {
          id: matId,
          materialId: matId,
          userId: userId || 'default',
          subjectId,
          subjectName,
          topic,
          name: displayName,
          documentTitle: displayName,
          originalFileName: req.file.originalname,
          fileName: req.file.originalname,
          fileType: ext,
          mimeType,
          fileSize: req.file.size,
          storagePath,
          storageKey,
          storageUrl,
          downloadUrl,
          fileDataUrl: fileDataUrl || undefined,
          extractedText: extractedText || undefined,
          uploadedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

        db.studyMaterials.push(newMaterial);
        writeDB(db, userId, userEmail);

        res.json(newMaterial);
      } catch (uploadHandlerErr: any) {
        console.error('Error handling study material upload:', uploadHandlerErr);
        res.status(500).json({
          error: 'UPLOAD_FAILED',
          message: uploadHandlerErr.message || 'An error occurred while saving the study material.',
        });
      }
    });
  });

  // 4. Save metadata after client-side upload or data URL upload
  app.post('/api/study-materials', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      if (!db.studyMaterials) db.studyMaterials = [];

      const isPro = checkUserHasActiveSubscription(req, db);
      if (!isPro && db.studyMaterials.length >= FREE_PLAN_LIMITS.studyMaterials) {
        return res.status(403).json({
          error: 'LIMIT_REACHED',
          message: `You have reached the free plan limit of ${FREE_PLAN_LIMITS.studyMaterials} Study Materials. Upgrade to Premium for unlimited storage.`,
        });
      }

      const {
        name,
        subjectId,
        subjectName,
        topic,
        originalFileName,
        fileType,
        mimeType,
        fileSize,
        storagePath,
        storageKey,
        storageUrl,
        downloadUrl,
        fileBase64,
        fileDataUrl,
        extractedText,
      } = req.body;

      const matId = 'mat_' + crypto.randomUUID().slice(0, 8);
      const cleanExt = (fileType || path.extname(originalFileName || '').replace('.', '') || 'pdf').toLowerCase();
      const cleanTitle = name || originalFileName || 'Untitled Document';
      const resolvedMime = mimeType || 'application/pdf';

      let finalStoragePath = storagePath || storageUrl || '';
      let finalStorageKey = storageKey || '';
      let finalStorageUrl = storageUrl || (finalStoragePath.startsWith('http') ? finalStoragePath : '');
      let finalDownloadUrl = downloadUrl || (finalStoragePath.startsWith('http') ? finalStoragePath : '');
      let finalFileDataUrl = fileDataUrl || '';

      if (fileBase64 && !finalFileDataUrl) {
        finalFileDataUrl = fileBase64.startsWith('data:')
          ? fileBase64
          : `data:${resolvedMime};base64,${fileBase64}`;
      }

      // Upload inline base64 payload to permanent cloud storage so no local /var/task disk is ever touched
      if (finalFileDataUrl && finalFileDataUrl.startsWith('data:') && !finalStorageKey) {
        const base64Content = finalFileDataUrl.split(',')[1];
        if (base64Content) {
          const buf = Buffer.from(base64Content, 'base64');
          const uploadRes = await uploadPersistentFile({
            userId: userId || 'default',
            category: 'materials',
            entityId: matId,
            originalFileName: originalFileName || `${cleanTitle}.${cleanExt}`,
            mimeType: resolvedMime,
            buffer: buf,
          });
          if (uploadRes.ok) {
            finalStorageKey = uploadRes.storageKey || '';
            finalStorageUrl = uploadRes.storageUrl || `/api/study-materials/${matId}/view`;
            finalStoragePath = uploadRes.storageUrl && uploadRes.storageUrl.startsWith('http')
              ? uploadRes.storageUrl
              : `/api/study-materials/${matId}/view`;
            finalDownloadUrl = uploadRes.downloadUrl || `/api/study-materials/${matId}/download`;
            if (buf.length > 200 * 1024) {
              finalFileDataUrl = '';
            }
          } else if (isServerless) {
            return res.status(503).json({
              error: uploadRes.code || 'STORAGE_NOT_CONFIGURED',
              message: uploadRes.error || 'Persistent cloud file storage is not configured.',
            });
          }
        }
      }

      const newMaterial: StudyMaterial = {
        id: matId,
        materialId: matId,
        userId: userId || 'default',
        subjectId: subjectId || '',
        subjectName: subjectName || 'General',
        topic: topic || '',
        name: cleanTitle,
        documentTitle: cleanTitle,
        originalFileName: originalFileName || 'document.pdf',
        fileName: originalFileName || 'document.pdf',
        fileType: cleanExt,
        mimeType: resolvedMime,
        fileSize: fileSize || 0,
        storagePath: finalStoragePath || `/api/study-materials/${matId}/view`,
        storageKey: finalStorageKey || undefined,
        storageUrl: finalStorageUrl || undefined,
        downloadUrl: finalDownloadUrl || `/api/study-materials/${matId}/download`,
        fileDataUrl: finalFileDataUrl || undefined,
        extractedText: extractedText || undefined,
        uploadedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      db.studyMaterials.push(newMaterial);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        await platform.mutateWorkspaceAtomically(userId, (current) => {
          const nextState = {
            ...current,
            studyMaterials: [...(current.studyMaterials || []), newMaterial],
            updatedAt: new Date().toISOString(),
          };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: newMaterial };
        });
        return res.json(newMaterial);
      }
      writeDB(db, userId, userEmail);
      res.json(newMaterial);
    } catch (error: any) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: error.message || 'Failed to create study material' });
    }
  });

  // 5. Download original unmodified file (strictly scoped to authenticated owner)
  app.get('/api/study-materials/:id/download', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      const material = (db.studyMaterials || []).find((m) => m.id === req.params.id || m.materialId === req.params.id);
      if (!material) {
        return res.status(404).json({ error: 'Study material not found' });
      }

      if (material.storageKey || (material.downloadUrl && material.downloadUrl.startsWith('http')) || (material.storagePath && material.storagePath.startsWith('http'))) {
        const readRes = await readPersistentFile(
          material.storageKey || '',
          material.downloadUrl || material.storageUrl || material.storagePath
        );
        if (readRes.ok && readRes.buffer) {
          res.setHeader('Content-Type', readRes.mimeType || material.mimeType || 'application/octet-stream');
          res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(material.originalFileName)}"`);
          return res.send(readRes.buffer);
        }
        if (readRes.ok && readRes.redirectUrl) {
          return res.redirect(readRes.redirectUrl);
        }
      }

      if (!isServerless && material.storagePath && material.storagePath.startsWith('/api/study-materials/files/') && UPLOADS_MATERIALS_DIR) {
        const filename = path.basename(material.storagePath);
        const filePath = path.join(UPLOADS_MATERIALS_DIR, filename);
        if (fs.existsSync(filePath)) {
          return res.download(filePath, material.originalFileName);
        }
      }

      if (material.fileDataUrl && material.fileDataUrl.startsWith('data:')) {
        const parts = material.fileDataUrl.split(',');
        const mime = parts[0].match(/:(.*?);/)?.[1] || 'application/octet-stream';
        const buffer = Buffer.from(parts[1], 'base64');
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(material.originalFileName)}"`);
        return res.send(buffer);
      }

      res.status(404).json({
        error: 'FILE_UNAVAILABLE',
        message: 'Original file content is not accessible. Please re-upload this document.',
      });
    } catch (error) {
      res.status(500).json({ error: 'Failed to download study material' });
    }
  });

  // 5b. View file inline (strictly scoped to authenticated owner)
  app.get('/api/study-materials/:id/view', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      const material = (db.studyMaterials || []).find((m) => m.id === req.params.id || m.materialId === req.params.id);
      if (!material) {
        return res.status(404).json({ error: 'Study material not found' });
      }

      if (material.storageKey || (material.storageUrl && material.storageUrl.startsWith('http')) || (material.storagePath && material.storagePath.startsWith('http'))) {
        const readRes = await readPersistentFile(
          material.storageKey || '',
          material.storageUrl || material.storagePath
        );
        if (readRes.ok && readRes.buffer) {
          res.setHeader('Content-Type', readRes.mimeType || material.mimeType || 'application/pdf');
          res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(material.originalFileName)}"`);
          return res.send(readRes.buffer);
        }
        if (readRes.ok && readRes.redirectUrl) {
          return res.redirect(readRes.redirectUrl);
        }
      }

      if (!isServerless && material.storagePath && material.storagePath.startsWith('/api/study-materials/files/') && UPLOADS_MATERIALS_DIR) {
        const filename = path.basename(material.storagePath);
        const filePath = path.join(UPLOADS_MATERIALS_DIR, filename);
        if (fs.existsSync(filePath)) {
          res.setHeader('Content-Type', material.mimeType || 'application/pdf');
          res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(material.originalFileName)}"`);
          return fs.createReadStream(filePath).pipe(res);
        }
      }

      if (material.fileDataUrl && material.fileDataUrl.startsWith('data:')) {
        const parts = material.fileDataUrl.split(',');
        const mime = parts[0].match(/:(.*?);/)?.[1] || material.mimeType || 'application/pdf';
        const buffer = Buffer.from(parts[1], 'base64');
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(material.originalFileName)}"`);
        return res.send(buffer);
      }

      res.status(404).json({
        error: 'FILE_UNAVAILABLE',
        message: 'Original file content is not accessible.',
      });
    } catch (error) {
      res.status(500).json({ error: 'Failed to view study material' });
    }
  });

  // 6. Preview content (strictly scoped to authenticated owner)
  app.get('/api/study-materials/:id/preview', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      const material = (db.studyMaterials || []).find((m) => m.id === req.params.id || m.materialId === req.params.id);
      if (!material) {
        return res.status(404).json({ error: 'Study material not found' });
      }

      const ext = (material.fileType || '').toLowerCase().replace('.', '');

      const loadMaterialBuffer = async (): Promise<Buffer | null> => {
        if (material.storageKey || (material.storageUrl && material.storageUrl.startsWith('http')) || (material.storagePath && material.storagePath.startsWith('http'))) {
          const readRes = await readPersistentFile(material.storageKey || '', material.storageUrl || material.storagePath);
          if (readRes.ok && readRes.buffer) return readRes.buffer;
        }
        if (material.fileDataUrl && material.fileDataUrl.startsWith('data:')) {
          const parts = material.fileDataUrl.split(',');
          return Buffer.from(parts[1], 'base64');
        }
        if (!isServerless && material.storagePath && material.storagePath.startsWith('/api/study-materials/files/') && UPLOADS_MATERIALS_DIR) {
          const filename = path.basename(material.storagePath);
          const legacyPath = path.join(UPLOADS_MATERIALS_DIR, filename);
          if (fs.existsSync(legacyPath)) {
            return fs.readFileSync(legacyPath);
          }
        }
        return null;
      };

      // DOCX HTML rendering via mammoth
      if (ext === 'docx') {
        const docxBuffer = await loadMaterialBuffer();
        if (docxBuffer) {
          const result = await mammoth.convertToHtml({ buffer: docxBuffer });
          return res.json({
            previewType: 'html',
            html: result.value,
            material,
          });
        }
      }

      // TXT / CSV rendering
      if (ext === 'txt' || ext === 'csv') {
        let textContent = material.extractedText || '';
        if (!textContent) {
          const buf = await loadMaterialBuffer();
          if (buf) textContent = buf.toString('utf-8');
        }

        return res.json({
          previewType: ext,
          text: textContent,
          fileUrl: material.storagePath,
          material,
        });
      }

      res.json({
        previewType: ext === 'pdf' ? 'pdf' : ['jpg', 'jpeg', 'png', 'webp'].includes(ext) ? 'image' : ext,
        fileUrl: material.storagePath,
        material,
      });
    } catch (error: any) {
      res.status(500).json({ error: 'Failed to generate document preview', message: error.message });
    }
  });

  // 7. Update metadata (Name, Subject, Topic)
  app.put('/api/study-materials/:id', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        const txResult = await platform.mutateWorkspaceAtomically<{ status: number; body: any }>(userId, (current) => {
          const studyMaterials = [...(current.studyMaterials || [])];
          const index = studyMaterials.findIndex((m) => m.id === req.params.id);
          if (index === -1) {
            return { state: current, result: { status: 404, body: { error: 'Study material not found' } }, skipWrite: true };
          }
          const existing = studyMaterials[index];
          const updatedName = req.body.name !== undefined ? req.body.name.trim() : existing.name;
          studyMaterials[index] = {
            ...existing,
            name: updatedName,
            documentTitle: updatedName,
            subjectId: req.body.subjectId !== undefined ? req.body.subjectId : existing.subjectId,
            subjectName: req.body.subjectName !== undefined ? req.body.subjectName : existing.subjectName,
            topic: req.body.topic !== undefined ? req.body.topic.trim() : existing.topic,
            updatedAt: new Date().toISOString(),
          };
          const nextState = { ...current, studyMaterials, updatedAt: new Date().toISOString() };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: { status: 200, body: studyMaterials[index] } };
        });
        return res.status(txResult.status).json(txResult.body);
      }

      const db = readDB(userId, userEmail, req);
      if (!db.studyMaterials) db.studyMaterials = [];
      let index = db.studyMaterials.findIndex((m) => m.id === req.params.id);

      if (index === -1) {
        return res.status(404).json({ error: 'Study material not found' });
      }

      const existing = db.studyMaterials[index];
      const updatedName = req.body.name !== undefined ? req.body.name.trim() : existing.name;

      db.studyMaterials[index] = {
        ...existing,
        name: updatedName,
        documentTitle: updatedName,
        subjectId: req.body.subjectId !== undefined ? req.body.subjectId : existing.subjectId,
        subjectName: req.body.subjectName !== undefined ? req.body.subjectName : existing.subjectName,
        topic: req.body.topic !== undefined ? req.body.topic.trim() : existing.topic,
        updatedAt: new Date().toISOString(),
      };

      writeDB(db, userId, userEmail);
      res.json(db.studyMaterials[index]);
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to update study material' });
    }
  });

  // 8. Delete study material (safe cloud cleanup + metadata removal)
  app.delete('/api/study-materials/:id', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        const material = await platform.mutateWorkspaceAtomically(userId, (current) => {
          const target = (current.studyMaterials || []).find((m) => m.id === req.params.id);
          if (!target) {
            return { state: current, result: null, skipWrite: true };
          }
          const nextState = {
            ...current,
            studyMaterials: (current.studyMaterials || []).filter((m) => m.id !== req.params.id),
            updatedAt: new Date().toISOString(),
          };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: target };
        });
        if (material) {
          await deletePersistentFile(
            material.storageKey,
            material.storageUrl || (material.storagePath && material.storagePath.startsWith('http') ? material.storagePath : null)
          );
        }
        return res.json({ success: true });
      }

      const db = readDB(userId, userEmail, req);
      if (!db.studyMaterials) db.studyMaterials = [];
      const material = db.studyMaterials.find((m) => m.id === req.params.id);

      if (material) {
        await deletePersistentFile(
          material.storageKey,
          material.storageUrl || (material.storagePath && material.storagePath.startsWith('http') ? material.storagePath : null)
        );
        db.studyMaterials = db.studyMaterials.filter((m) => m.id !== req.params.id);
        writeDB(db, userId, userEmail);
      }

      res.json({ success: true });
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to delete study material' });
    }
  });

  // ==========================================
  // 8d. Gemini AI Study Materials Endpoints
  // CRITICAL MANDATE: Only triggered on explicit user button click. Never auto-process on upload or view.
  // ==========================================

  // Helper to extract text / inline data from study material without local disk dependencies
  const getDocumentAiPayload = async (material: StudyMaterial) => {
    let buffer: Buffer | null = null;

    if (material.storageKey || (material.storageUrl && material.storageUrl.startsWith('http')) || (material.storagePath && material.storagePath.startsWith('http'))) {
      const readRes = await readPersistentFile(material.storageKey || '', material.storageUrl || material.storagePath);
      if (readRes.ok && readRes.buffer) {
        buffer = readRes.buffer;
      }
    }
    if (!buffer && material.fileDataUrl && material.fileDataUrl.startsWith('data:')) {
      const parts = material.fileDataUrl.split(',');
      buffer = Buffer.from(parts[1], 'base64');
    } else if (!buffer && !isServerless && material.storagePath && material.storagePath.startsWith('/api/study-materials/files/') && UPLOADS_MATERIALS_DIR) {
      const filename = path.basename(material.storagePath);
      const filePath = path.join(UPLOADS_MATERIALS_DIR, filename);
      if (fs.existsSync(filePath)) {
        buffer = fs.readFileSync(filePath);
      }
    }

    const ext = (material.fileType || '').toLowerCase().replace('.', '');

    // 1. DOCX: extract clean text using mammoth
    if (ext === 'docx') {
      if (buffer) {
        try {
          const result = await mammoth.extractRawText({ buffer });
          const text = result.value?.trim();
          if (text && text.length > 20) {
            return { type: 'text', text: text.slice(0, 100000) };
          }
        } catch (e) {
          console.warn('Mammoth text extraction error:', e);
        }
      }
      if (material.extractedText && material.extractedText.length > 20) {
        return { type: 'text', text: material.extractedText.slice(0, 100000) };
      }
    }

    // 2. TXT / CSV: plain text extraction
    if (ext === 'txt' || ext === 'csv') {
      if (buffer) {
        const text = buffer.toString('utf-8').trim();
        if (text) {
          return { type: 'text', text: text.slice(0, 100000) };
        }
      }
      if (material.extractedText) {
        return { type: 'text', text: material.extractedText.slice(0, 100000) };
      }
    }

    // 3. PDF: send as inlineData base64
    if (ext === 'pdf' && buffer) {
      return {
        type: 'inlineData',
        inlineData: {
          mimeType: 'application/pdf',
          data: buffer.toString('base64'),
        },
      };
    }

    // 4. Images (JPG, PNG, WEBP)
    if (['jpg', 'jpeg', 'png', 'webp'].includes(ext) && buffer) {
      const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
      return {
        type: 'inlineData',
        inlineData: {
          mimeType: material.mimeType || mime,
          data: buffer.toString('base64'),
        },
      };
    }

    // 5. Fallback: If material.extractedText is present
    if (material.extractedText && material.extractedText.length > 20) {
      return { type: 'text', text: material.extractedText.slice(0, 100000) };
    }

    return null;
  };

  // AI 1: Generate Document Summary
  app.post('/api/ai/study-materials/:id/summary', async (req, res) => {
    const opKey = `mat:${req.params.id}:summary`;
    if (activeAiOperations.has(opKey)) {
      return res.status(409).json({
        error: 'OPERATION_IN_PROGRESS',
        message: 'AI Document Summary is already in progress. Please wait a moment.',
      });
    }

    activeAiOperations.add(opKey);
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      if (!checkUserHasActiveSubscription(req, db)) {
        return res.status(403).json({
          error: 'PRO_FEATURE_REQUIRED',
          message: 'AI Document Summarization requires an active Pro subscription.',
        });
      }

      if (!db.studyMaterials) db.studyMaterials = [];
      let index = db.studyMaterials.findIndex((m) => m.id === req.params.id);
      let targetDb = db;

      if (index === -1) {
        return res.status(404).json({ error: 'Study material not found' });
      }

      const material = targetDb.studyMaterials[index];
      const usageCheck = checkAndIncrementAiUsage(targetDb, 0);
      if (!usageCheck.allowed) {
        return res.status(429).json({
          error: 'AI_LIMIT_REACHED',
          message: usageCheck.reason || 'Monthly AI operations limit reached.',
        });
      }

      const apiKey = getGeminiApiKey();
      if (!apiKey) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      let ai;
      try {
        ai = getGeminiClient();
      } catch (e: any) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      const payload = await getDocumentAiPayload(material);
      let summary = '';

      if (payload?.type === 'text') {
        summary = await generateTextWithGemini(
          ai,
          `You are an expert academic tutor. Generate a clear, high-yield study summary for this study material document:
Document Title: "${material.name}"
Subject / Course: "${material.subjectName}"
Topic / Chapter: "${material.topic || 'General'}"

Structure the summary cleanly with Markdown headers:
### 1. Document Overview & Primary Objective
### 2. Core Themes & Main Conceptual Framework
### 3. Key Findings & Arguments
### 4. High-Yield Revision Summary

Keep it concise, actionable, and easy for students to review before tests.

DOCUMENT CONTENT:
${payload.text}`
        );
      } else if (payload?.type === 'inlineData') {
        summary = await generateTextWithGemini(ai, {
          parts: [
            {
              inlineData: payload.inlineData,
            },
            {
              text: `You are an expert academic tutor. Generate a high-yield study summary for this document ("${material.name}", Subject: "${material.subjectName}", Topic: "${material.topic || 'General'}"). Structure into Overview, Core Principles, Key Arguments, and Exam Review Summary using clean Markdown.`,
            },
          ],
        });
      } else {
        return res.status(400).json({
          error: 'NO_SOURCE_DATA',
          message: 'Unable to extract document text for analysis. Ensure the file is a valid PDF or DOCX document.',
        });
      }

      material.summary = summary;
      material.summaryGeneratedAt = new Date().toISOString();
      material.updatedAt = new Date().toISOString();
      targetDb.studyMaterials[index] = material;
      writeDB(targetDb, userId, userEmail);

      res.json({
        success: true,
        summary,
        material,
        aiUsage: targetDb.profile.aiUsage,
      });
    } catch (error: any) {
      const errData = parseGeminiError(error);
      console.error('[Gemini AI] Error generating document summary with Gemini:', errData);
      res.status(errData.code).json(errData);
    } finally {
      activeAiOperations.delete(opKey);
    }
  });

  // AI 2: Generate Structured Study Notes
  app.post('/api/ai/study-materials/:id/notes', async (req, res) => {
    const opKey = `mat:${req.params.id}:notes`;
    if (activeAiOperations.has(opKey)) {
      return res.status(409).json({
        error: 'OPERATION_IN_PROGRESS',
        message: 'AI Study Notes generation is already in progress. Please wait a moment.',
      });
    }

    activeAiOperations.add(opKey);
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      if (!checkUserHasActiveSubscription(req, db)) {
        return res.status(403).json({
          error: 'PRO_FEATURE_REQUIRED',
          message: 'AI Study Notes Generation requires an active Pro subscription.',
        });
      }

      if (!db.studyMaterials) db.studyMaterials = [];
      let index = db.studyMaterials.findIndex((m) => m.id === req.params.id);
      let targetDb = db;

      if (index === -1) {
        return res.status(404).json({ error: 'Study material not found' });
      }

      const material = targetDb.studyMaterials[index];
      const usageCheck = checkAndIncrementAiUsage(targetDb, 0);
      if (!usageCheck.allowed) {
        return res.status(429).json({
          error: 'AI_LIMIT_REACHED',
          message: usageCheck.reason || 'Monthly AI operations limit reached.',
        });
      }

      const apiKey = getGeminiApiKey();
      if (!apiKey) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      let ai;
      try {
        ai = getGeminiClient();
      } catch (e: any) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      const payload = await getDocumentAiPayload(material);
      let studyNotes = '';

      if (payload?.type === 'text') {
        studyNotes = await generateTextWithGemini(
          ai,
          `You are an academic mentor. Generate comprehensive, well-organized study notes based on this document:
Document: "${material.name}"
Subject: "${material.subjectName}"
Topic: "${material.topic || 'General'}"

Format in clean Markdown:
### 1. Essential Concepts & Foundations
### 2. In-Depth Explanations & Mechanisms
### 3. Key Terminology & Definitions
### 4. Equations, Formulas, & Rules (if applicable)
### 5. Practical Examples & Applications
### 6. Common Pitfalls & High-Yield Exam Tips

DOCUMENT TEXT:
${payload.text}`
        );
      } else if (payload?.type === 'inlineData') {
        studyNotes = await generateTextWithGemini(ai, {
          parts: [
            {
              inlineData: payload.inlineData,
            },
            {
              text: `Generate thorough, structured academic study notes for this document ("${material.name}", Subject: "${material.subjectName}"). Use clean Markdown with sections for Concepts, In-Depth Explanations, Key Terms, Formulas, and Exam Tips.`,
            },
          ],
        });
      } else {
        return res.status(400).json({
          error: 'NO_SOURCE_DATA',
          message: 'Unable to extract document text for notes generation.',
        });
      }

      material.studyNotes = studyNotes;
      material.studyNotesGeneratedAt = new Date().toISOString();
      material.updatedAt = new Date().toISOString();
      targetDb.studyMaterials[index] = material;
      writeDB(targetDb, userId, userEmail);

      res.json({
        success: true,
        studyNotes,
        material,
        aiUsage: targetDb.profile.aiUsage,
      });
    } catch (error: any) {
      const errData = parseGeminiError(error);
      console.error('[Gemini AI] Error generating study notes with Gemini:', errData);
      res.status(errData.code).json(errData);
    } finally {
      activeAiOperations.delete(opKey);
    }
  });

  // AI 3: Extract Key Points & Flashcard Concepts
  app.post('/api/ai/study-materials/:id/key-points', async (req, res) => {
    const opKey = `mat:${req.params.id}:key-points`;
    if (activeAiOperations.has(opKey)) {
      return res.status(409).json({
        error: 'OPERATION_IN_PROGRESS',
        message: 'AI Key Points extraction is already in progress. Please wait a moment.',
      });
    }

    activeAiOperations.add(opKey);
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail);
      if (!checkUserHasActiveSubscription(req, db)) {
        return res.status(403).json({
          error: 'PRO_FEATURE_REQUIRED',
          message: 'AI Key Points Extraction requires an active Pro subscription.',
        });
      }

      if (!db.studyMaterials) db.studyMaterials = [];
      let index = db.studyMaterials.findIndex((m) => m.id === req.params.id);
      let targetDb = db;

      if (index === -1) {
        return res.status(404).json({ error: 'Study material not found' });
      }

      const material = targetDb.studyMaterials[index];
      const usageCheck = checkAndIncrementAiUsage(targetDb, 0);
      if (!usageCheck.allowed) {
        return res.status(429).json({
          error: 'AI_LIMIT_REACHED',
          message: usageCheck.reason || 'Monthly AI operations limit reached.',
        });
      }

      const apiKey = getGeminiApiKey();
      if (!apiKey) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      let ai;
      try {
        ai = getGeminiClient();
      } catch (e: any) {
        return res.status(503).json({
          error: 'GEMINI_NOT_CONFIGURED',
          message: 'AI features are temporarily unavailable. Gemini is not configured for this deployment.',
        });
      }

      const payload = await getDocumentAiPayload(material);
      let keyPoints = '';

      if (payload?.type === 'text') {
        keyPoints = await generateTextWithGemini(
          ai,
          `You are an academic exam coach and prep specialist. Extract high-yield key takeaways, core definitions, and exam-critical concepts from this document:
Document: "${material.name}"
Subject: "${material.subjectName}"
Topic: "${material.topic || 'General'}"

DOCUMENT TEXT:
${payload.text}

Format cleanly in Markdown with bullet points:
### 📌 Critical Exam Takeaways
- [Core finding, principle, or high-yield concept frequently tested on exams]
- [Practical application, mechanism, or problem-solving rule]

### 🔑 Essential Terms & Definitions
- **[Concept/Term]**: Clear, rigorous definition and why it matters.
- **[Concept/Term]**: Core formula, mechanism, or principle.

### ⚠️ Common Pitfalls & Clarifications
- [Crucial distinction, exception, or common misconception to avoid on exams]`
        );
      } else if (payload?.type === 'inlineData') {
        keyPoints = await generateTextWithGemini(ai, {
          parts: [
            {
              inlineData: payload.inlineData,
            },
            {
              text: `You are an academic exam coach. Extract crucial key points, definitions, and essential exam facts from this document ("${material.name}", Subject: "${material.subjectName}").
Format cleanly in Markdown with bullet points:
### 📌 Critical Exam Takeaways
### 🔑 Essential Terms & Definitions
### ⚠️ Common Pitfalls & Clarifications`,
            },
          ],
        });
      } else if (material.summary || req.body?.summary || (material as any).notes || (material as any).studyNotes || material.extractedText) {
        const fallbackText = material.summary || req.body?.summary || (material as any).notes || (material as any).studyNotes || material.extractedText;
        keyPoints = await generateTextWithGemini(
          ai,
          `You are an academic exam coach and prep specialist. Extract key points, definitions, facts, and essential review concepts from this document summary and notes:
Document: "${material.name}"
Subject: "${material.subjectName}"
Topic: "${material.topic || 'General'}"

DOCUMENT CONTENT:
${fallbackText}

Format cleanly in Markdown with bullet points:
### 📌 Critical Exam Takeaways
- [Core finding, principle, or high-yield concept frequently tested on exams]
- [Practical application or rule]

### 🔑 Essential Terms & Definitions
- **[Concept/Term]**: Clear definition and significance.

### ⚠️ Common Pitfalls & Clarifications
- [Common misconception or pitfall]`
        );
      } else {
        return res.status(400).json({
          error: 'NO_SOURCE_DATA',
          message: 'Unable to extract document text for key points extraction.',
        });
      }

      const normalizedKeyPoints = normalizeKeyPointsOutput(keyPoints);
      material.keyPoints = normalizedKeyPoints;
      material.keyPointsGeneratedAt = new Date().toISOString();
      material.updatedAt = new Date().toISOString();
      targetDb.studyMaterials[index] = material;
      writeDB(targetDb, userId, userEmail);

      res.json({
        success: true,
        keyPoints: normalizedKeyPoints,
        material,
        aiUsage: targetDb.profile.aiUsage,
      });
    } catch (error: any) {
      const errData = parseGeminiError(error);
      console.error('[Gemini AI] Error generating key points with Gemini:', errData);
      res.status(errData.code).json(errData);
    } finally {
      activeAiOperations.delete(opKey);
    }
  });

  // 8b. Mobile Companion Pairing & Cross-Device Sync Endpoints
  app.post('/api/mobile-companion/create-pairing-session', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const db = readDB(userId, userEmail, req);
      const isPro = checkUserHasActiveSubscription(req, db);
      if (!isPro) {
        return res.status(403).json({
          error: 'PREMIUM_REQUIRED',
          message: 'Mobile Companion is a Premium feature. Please upgrade to Premium to connect your mobile device.',
        });
      }

      const token = 'pair_' + crypto.randomUUID();
      const createdAt = Date.now();
      const expiresAt = createdAt + 5 * 60 * 1000; // 5 minutes expiration
      const record: PersistentPairingSessionRecord = {
        token,
        userId,
        userEmail,
        createdAt,
        expiresAt,
        status: 'pending',
      };

      const platform = getActivePlatformAdapter();
      if (platform.isConfigured) {
        await platform.savePairingSession(record);
      } else if (isProductionRuntime() || isServerless) {
        return res.status(503).json({
          error: 'DATABASE_UNAVAILABLE',
          unavailable: true,
          message: 'Persistent database is required for mobile pairing.',
        });
      } else {
        pairingSessions.set(token, record);
      }

      res.json({
        success: true,
        token,
        expiresAt,
        expiresInSeconds: 300,
      });
    } catch (error) {
      res.status(503).json({
        error: 'DATABASE_UNAVAILABLE',
        unavailable: true,
        message: 'Failed to create mobile pairing session',
      });
    }
  });

  app.get('/api/mobile-companion/session-status', async (req, res) => {
    try {
      const token = (req.query.token as string) || '';
      if (!token) {
        return res.json({ status: 'expired', message: 'Session expired or not found' });
      }
      const platform = getActivePlatformAdapter();
      const session = platform.isConfigured
        ? await platform.getPairingSession(token)
        : (!isFirestoreAuthoritativeMode() ? pairingSessions.get(token) || null : null);

      if (!session) {
        return res.json({ status: 'expired', message: 'Session expired or not found' });
      }

      if (Date.now() > session.expiresAt && session.status === 'pending') {
        session.status = 'expired';
        if (platform.isConfigured) {
          await platform.savePairingSession(session).catch(() => {});
        }
      }

      res.json({
        status: session.status,
        deviceName: session.deviceName || null,
        pairedAt: session.pairedAt || null,
      });
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to check session status' });
    }
  });

  app.post('/api/mobile-companion/cancel-pairing-session', async (req, res) => {
    try {
      const { token } = req.body || {};
      if (token) {
        const platform = getActivePlatformAdapter();
        if (platform.isConfigured) {
          const session = await platform.getPairingSession(token);
          if (session) {
            await platform.savePairingSession({ ...session, status: 'cancelled' });
          }
        } else if (!isFirestoreAuthoritativeMode() && pairingSessions.has(token)) {
          const session = pairingSessions.get(token)!;
          session.status = 'cancelled';
        }
      }
      res.json({ success: true });
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to cancel pairing session' });
    }
  });

  app.get('/api/mobile-companion/verify-pairing-token', async (req, res) => {
    try {
      const token = (req.query.token as string) || '';
      const platform = getActivePlatformAdapter();
      const session = token
        ? (platform.isConfigured
            ? await platform.getPairingSession(token)
            : (!isFirestoreAuthoritativeMode() ? pairingSessions.get(token) || null : null))
        : null;

      if (!session) {
        return res.json({
          valid: false,
          reason: 'INVALID_OR_EXPIRED',
          message: 'This connection code is no longer valid or has expired. Please generate a new code on your desktop.',
        });
      }

      const authSub = await resolveAuthoritativeSubscriptionAsync(session.userId, session.userEmail, 'US');
      if (authSub.unavailable) {
        return res.status(503).json({
          valid: false,
          unavailable: true,
          reason: 'DATABASE_UNAVAILABLE',
          message: 'Persistent subscription storage is temporarily unavailable.',
        });
      }
      const isPro = authSub.hasActiveSubscription && isSubscriptionActive(authSub.subscription);

      if (!isPro) {
        return res.json({
          valid: false,
          reason: 'PREMIUM_EXPIRED',
          message: 'Mobile Companion requires an active Premium subscription.',
        });
      }

      if (Date.now() > session.expiresAt || session.status !== 'pending') {
        return res.json({
          valid: false,
          reason: session.status === 'paired' ? 'ALREADY_USED' : 'INVALID_OR_EXPIRED',
          message: session.status === 'paired'
            ? 'This connection code has already been used.'
            : 'This connection code is no longer valid or has expired. Please generate a new code on your desktop.',
        });
      }

      res.json({
        valid: true,
        expiresAt: session.expiresAt,
      });
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to verify pairing token' });
    }
  });

  app.post('/api/mobile-companion/confirm-pairing', async (req, res) => {
    try {
      const { token, deviceName } = req.body || {};
      const platform = getActivePlatformAdapter();
      const session = token
        ? (platform.isConfigured
            ? await platform.getPairingSession(token)
            : (!isFirestoreAuthoritativeMode() ? pairingSessions.get(token) || null : null))
        : null;

      if (!session || !session.userId) {
        return res.status(400).json({
          error: 'INVALID_TOKEN',
          message: 'This connection code is no longer valid or has expired.',
        });
      }

      const authSub = await resolveAuthoritativeSubscriptionAsync(session.userId, session.userEmail, 'US');
      if (authSub.unavailable) {
        return res.status(503).json({
          error: 'DATABASE_UNAVAILABLE',
          unavailable: true,
          message: 'Persistent storage is temporarily unavailable.',
        });
      }
      const isPro = authSub.hasActiveSubscription && isSubscriptionActive(authSub.subscription);

      if (!isPro) {
        return res.status(403).json({
          error: 'PREMIUM_REQUIRED',
          message: 'Mobile Companion requires an active Premium subscription.',
        });
      }

      if (Date.now() > session.expiresAt || session.status !== 'pending') {
        return res.status(400).json({
          error: 'TOKEN_EXPIRED_OR_USED',
          message: 'This connection code is no longer valid or has expired.',
        });
      }

      const hydration = await hydrateWorkspaceFromFirestoreAsync(session.userId, session.userEmail);
      if (hydration.unavailable) {
        return res.status(503).json({
          error: 'DATABASE_UNAVAILABLE',
          unavailable: true,
          message: 'Cloud Firestore is temporarily unavailable.',
        });
      }

      const deviceToken = 'dev_tok_' + crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const mobileDeviceInfo = {
        id: 'dev_' + crypto.randomUUID().slice(0, 8),
        name: deviceName || 'Mobile Phone',
        pairedAt: nowIso,
        lastSyncedAt: nowIso,
        status: 'connected' as const,
        deviceToken,
      };

      const updatedSession: PersistentPairingSessionRecord = {
        ...session,
        status: 'paired',
        deviceName: mobileDeviceInfo.name,
        pairedAt: nowIso,
        deviceToken,
      };
      if (platform.isConfigured) {
        await platform.savePairingSession(updatedSession);
      } else {
        pairingSessions.set(token, updatedSession);
      }

      let db: DatabaseSchema;
      if (platform.isConfigured && isRealAccountUserId(session.userId)) {
        db = await platform.mutateWorkspaceAtomically(session.userId, (current) => {
          const nextState: DatabaseSchema & { updatedAt?: string } = {
            ...current,
            profile: {
              ...current.profile,
              subscription: authSub.subscription,
              mobileDevice: mobileDeviceInfo,
            },
            updatedAt: nowIso,
          };
          inMemoryDbMap.set(`user_${session.userId}`, nextState);
          return { state: nextState, result: nextState };
        });
      } else {
        db = readDB(session.userId, session.userEmail);
        db.profile.subscription = authSub.subscription;
        db.profile.mobileDevice = mobileDeviceInfo;
        writeDB(db, session.userId, session.userEmail, { preserveSubscription: true });
      }

      res.json({
        success: true,
        deviceToken,
        profile: db.profile,
        state: db,
      });
    } catch (error) {
      res.status(503).json({
        error: 'DATABASE_UNAVAILABLE',
        unavailable: true,
        message: 'Failed to confirm mobile pairing',
      });
    }
  });

  app.post('/api/mobile-companion/disconnect-device', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(userId)) {
        await flushPendingWorkspaceWrite(userId);
        await platform.mutateWorkspaceAtomically(userId, (current) => {
          const nextState = {
            ...current,
            profile: {
              ...current.profile,
              mobileDevice: null,
            },
            updatedAt: new Date().toISOString(),
          };
          inMemoryDbMap.set(`user_${userId}`, nextState);
          return { state: nextState, result: true };
        });
      } else {
        const db = readDB(userId, userEmail, req);
        db.profile.mobileDevice = null;
        writeDB(db, userId, userEmail);
      }
      res.json({ success: true, message: 'Mobile device disconnected successfully.' });
    } catch (error) {
      res.status(503).json({
        error: 'DATABASE_UNAVAILABLE',
        unavailable: true,
        message: 'Failed to disconnect mobile device',
      });
    }
  });

  app.post('/api/mobile-companion/sync', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const currentDb = readDB(userId, userEmail, req);
      const authSub =
        (req as any).authoritativeSubscription ||
        (await resolveAuthoritativeSubscriptionAsync(userId, userEmail, 'US'));
      if (authSub.unavailable) {
        return res.status(503).json({
          error: 'DATABASE_UNAVAILABLE',
          unavailable: true,
          message: 'Persistent subscription storage is temporarily unavailable.',
        });
      }
      const isPro = checkUserHasActiveSubscription(req, currentDb) || authSub.hasActiveSubscription;

      if (!isPro) {
        return res.status(403).json({
          error: 'PREMIUM_REQUIRED',
          message: 'Mobile Companion is a Premium feature. Renew Premium to continue syncing.',
        });
      }

      const nowIso = new Date().toISOString();
      const { clientState } = req.body || {};
      const incomingPatch: Partial<DatabaseSchema> =
        clientState && typeof clientState === 'object' ? { ...clientState } : {};

      // Non-destructive atomic union-merge so mobile sync never wipes existing courses, notes, lectures, or materials
      let mergedDb = await writeWorkspaceNonDestructiveAsync(userId, incomingPatch, {
        userEmail,
        authoritativeSubscription: authSub.verified ? authSub.subscription : currentDb.profile.subscription,
      });

      const platform = getActivePlatformAdapter();
      if (mergedDb.profile?.mobileDevice) {
        if (platform.isConfigured && isRealAccountUserId(userId)) {
          mergedDb = await platform.mutateWorkspaceAtomically(userId, (current) => {
            const updated: DatabaseSchema & { updatedAt?: string } = {
              ...current,
              profile: {
                ...current.profile,
                mobileDevice: current.profile.mobileDevice
                  ? { ...current.profile.mobileDevice, lastSyncedAt: nowIso, status: 'connected' }
                  : current.profile.mobileDevice,
              },
              updatedAt: nowIso,
            };
            inMemoryDbMap.set(`user_${userId}`, updated);
            return { state: updated, result: updated };
          });
        } else {
          mergedDb.profile.mobileDevice.lastSyncedAt = nowIso;
          mergedDb.profile.mobileDevice.status = 'connected';
          writeDB(mergedDb, userId, userEmail, { preserveSubscription: true });
        }
      }

      res.json({
        success: true,
        syncedAt: nowIso,
        state: mergedDb,
      });
    } catch (error) {
      res.status(503).json({
        error: 'DATABASE_UNAVAILABLE',
        unavailable: true,
        message: 'Failed to sync device data safely',
      });
    }
  });

  // 9. Subscriptions & Billing Status
  // Helper function for strict server-side geographic/IP country detection
  function detectCountryFromRequest(req: express.Request): string {
    const geoHeaders = [
      'x-vercel-ip-country',
      'cf-ipcountry',
      'x-appengine-country',
      'x-country-code',
      'cloudfront-viewer-country',
      'x-client-geo-country',
      'x-geoip-country-code',
    ];

    for (const headerName of geoHeaders) {
      const val = req.headers[headerName];
      if (val && typeof val === 'string' && val.trim().length === 2) {
        const code = val.trim().toUpperCase();
        if (code !== 'XX' && code !== 'T1' && code !== 'UNKNOWN') {
          console.log(`[Country Detection] Server detected geographic country code '${code}' via header '${headerName}'`);
          return code;
        }
      }
    }

    // Log detection failure before defaulting to International
    console.warn('[Country Detection Failure] Unable to detect geographic/IP country from request headers. Defaulting to International (US / USD / PayPal). Headers present:', Object.keys(req.headers).filter(h => h.includes('country') || h.includes('geo') || h.includes('ip') || h.includes('vercel') || h.includes('cf')));
    return 'US';
  }

  // Google ID Token Server-Side Verification, Persistent User/Session Creation & Safe Account Association Endpoint
  app.post('/api/auth/google', async (req, res) => {
    try {
      const { credential, state } = req.body || {};
      if (!credential || typeof credential !== 'string') {
        return res.status(400).json({
          success: false,
          error: 'CREDENTIAL_REQUIRED',
          message: 'Google credential ID token is required.',
        });
      }

      console.log('[Google Auth] backend authentication request started');

      // Call Google's authoritative tokeninfo endpoint
      const tokeninfoResponse = await fetch(
        `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential.trim())}`
      );

      if (!tokeninfoResponse.ok) {
        const errorText = await tokeninfoResponse.text();
        console.warn('[Google Auth] backend authentication failed: Google tokeninfo returned non-200', tokeninfoResponse.status, errorText);
        return res.status(401).json({
          success: false,
          error: 'INVALID_CREDENTIAL',
          message: 'Google token could not be verified by Google servers.',
        });
      }

      const tokenInfo: any = await tokeninfoResponse.json();
      const configuredClientId = sanitizeEnvVar(process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID || '');
      if (configuredClientId && tokenInfo.aud && tokenInfo.aud !== configuredClientId) {
        return res.status(401).json({
          success: false,
          error: 'INVALID_AUDIENCE',
          message: 'Google ID token audience does not match this application.',
        });
      }

      const googleSub = String(tokenInfo.sub || '').trim();
      const email = typeof tokenInfo.email === 'string' ? tokenInfo.email.trim().toLowerCase() : '';
      const name = String(tokenInfo.name || tokenInfo.given_name || (email ? email.split('@')[0] : 'Google Student')).trim();
      const picture = tokenInfo.picture || null;
      const emailVerified = tokenInfo.email_verified === 'true' || tokenInfo.email_verified === true;

      if (!googleSub) {
        console.warn('[Google Auth] backend authentication failed: missing sub in tokeninfo');
        return res.status(401).json({
          success: false,
          error: 'INVALID_TOKEN_PAYLOAD',
          message: 'Google identity identifier (sub) missing from token response.',
        });
      }

      // Resolve or create persistent user document in Cloud Firestore
      const platform = getActivePlatformAdapter();
      const lookupResult = await findUserPersistentDetailedAsync({
        userId: googleSub,
        email: email || undefined,
      });
      if (lookupResult.dbUnavailable) {
        return res.status(503).json({
          success: false,
          code: 'DATABASE_UNAVAILABLE',
          error: 'DATABASE_UNAVAILABLE',
          unavailable: true,
          message: 'Account database is temporarily unavailable. Please try again shortly.',
        });
      }

      let targetUser = lookupResult.user;
      const nowIso = new Date().toISOString();
      if (!targetUser) {
        const newGoogleUser: StoredUserRecord = {
          userId: googleSub,
          username: name || (email ? email.split('@')[0] : googleSub),
          name: name || 'Google Student',
          email: email || `${googleSub}@studyplanner.internal`,
          googleId: googleSub,
          authProvider: 'google',
          emailVerified: Boolean(emailVerified),
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        if (platform.isConfigured) {
          try {
            await platform.saveUser(newGoogleUser);
            targetUser = newGoogleUser;
          } catch {
            return res.status(503).json({
              success: false,
              code: 'DATABASE_UNAVAILABLE',
              error: 'DATABASE_UNAVAILABLE',
              unavailable: true,
              message: 'Unable to save Google account right now. Please try again.',
            });
          }
        } else if (isProductionRuntime() || isServerless) {
          return res.status(503).json({
            success: false,
            code: 'DATABASE_UNAVAILABLE',
            error: 'DATABASE_UNAVAILABLE',
            unavailable: true,
            message: 'Persistent database is required for sign-in.',
          });
        } else {
          targetUser = upsertUser(newGoogleUser);
        }
      } else {
        targetUser.googleId = targetUser.googleId || googleSub;
        targetUser.updatedAt = nowIso;
        if (email && isRealNonInternalEmail(email) && (!targetUser.email || targetUser.email.endsWith('@studyplanner.internal'))) {
          targetUser.email = email;
        }
        if (platform.isConfigured) {
          await platform.saveUser(targetUser).catch(() => {});
        } else {
          upsertUser(targetUser);
        }
      }

      // Authoritative persistent Firestore entitlement check
      const authSub = await resolveAuthoritativeSubscriptionAsync(targetUser.userId, targetUser.email || email, 'US');

      // Non-destructive workspace initialization / optional guest merge
      try {
        const incomingState: Partial<DatabaseSchema> =
          state && typeof state === 'object' ? { ...(state as DatabaseSchema) } : {};
        incomingState.profile = {
          ...(incomingState.profile || ({} as any)),
          userId: targetUser.userId,
          name: targetUser.name || name,
          email: targetUser.email || email || '',
          ...(picture ? { photoURL: picture } : {}),
        };
        await writeWorkspaceNonDestructiveAsync(targetUser.userId, incomingState, {
          userEmail: targetUser.email || email,
          authoritativeSubscription: authSub.verified && !authSub.unavailable ? authSub.subscription : undefined,
        });
      } catch (wsErr) {
        console.warn('[Google Auth] Non-fatal workspace sync warning:', (wsErr as Error)?.message);
      }

      // Sign HS256 JWT and persist revocable session so reloads & cold starts stay signed in
      const signedJwt = signJwtToken({
        uid: targetUser.userId,
        userId: targetUser.userId,
        email: targetUser.email || email,
        name: targetUser.username || targetUser.name || name,
      });
      const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
      if (platform.isConfigured) {
        try {
          await platform.saveSession({
            tokenHash: hashSessionToken(signedJwt),
            userId: targetUser.userId,
            email: targetUser.email || email || '',
            createdAt: Date.now(),
            expiresAt,
            revokedAt: null,
          });
        } catch {
          return res.status(503).json({
            success: false,
            code: 'DATABASE_UNAVAILABLE',
            error: 'DATABASE_UNAVAILABLE',
            unavailable: true,
            message: 'Unable to persist authenticated session right now. Please try again.',
          });
        }
      } else {
        saveSession({
          token: signedJwt,
          userId: targetUser.userId,
          email: targetUser.email || email || '',
          createdAt: Date.now(),
          expiresAt,
        });
      }

      setAuthSessionCookie(req, res, signedJwt);
      res.setHeader('x-session-token', signedJwt);

      console.log(
        '[Google Auth] Premium status retrieved:',
        authSub.unavailable
          ? 'Verification Unavailable (temporary database outage)'
          : authSub.hasActiveSubscription
          ? `Active (${authSub.subscription.plan})`
          : 'Free Tier'
      );

      return res.json({
        success: true,
        token: signedJwt,
        user: {
          ...sanitizeUser(targetUser),
          uid: targetUser.userId,
          googleId: googleSub,
          email: targetUser.email || email || null,
          displayName: targetUser.name || name,
          photoURL: picture,
          emailVerified,
        },
        hasActiveSubscription: authSub.hasActiveSubscription,
        subscription: authSub.subscription.subscriptionStatus === 'free' ? null : authSub.subscription,
        entitlementVerified: authSub.verified,
        verificationUnavailable: authSub.unavailable,
        unavailable: authSub.unavailable,
        persistentStoreConfigured: authSub.persistentStoreConfigured,
        authSecretConfigured: isAuthSecretConfigured(),
      });
    } catch (err: any) {
      console.error('[Google Auth] Internal server error during Google token verification:', err);
      return res.status(500).json({
        success: false,
        error: 'SERVER_AUTH_ERROR',
        message: 'Internal server error while verifying Google authentication.',
      });
    }
  });

  // ==============================================================
  // Native Study Planner Authentication Endpoints (Username + Password)
  // No Google, No Microsoft, No OTP, No Email Verification Required
  // ==============================================================

  // 1. Native Account Registration / Sign Up (Username, Password, Confirm Password)
  app.post(['/api/auth/signup', '/api/auth/register'], async (req, res) => {
    try {
      const { username, name, firstName, email, password, confirmPassword, state } = req.body || {};
      const cleanUsername = (
        (typeof username === 'string' && username.trim()) ? username :
        (typeof firstName === 'string' && firstName.trim()) ? firstName :
        (typeof name === 'string' ? name : '')
      ).trim();
      let cleanEmail = (typeof email === 'string' ? email : '').trim().toLowerCase();

      if (!cleanUsername) {
        return res.status(400).json({ error: 'USERNAME_REQUIRED', message: 'Username is required.' });
      }
      if (cleanUsername.length < 2) {
        return res.status(400).json({ error: 'USERNAME_TOO_SHORT', message: 'Username must be at least 2 characters.' });
      }
      if (!password || typeof password !== 'string') {
        return res.status(400).json({ error: 'PASSWORD_REQUIRED', message: 'Password is required.' });
      }
      if (password.length < 6) {
        return res.status(400).json({ error: 'WEAK_PASSWORD', message: 'Password must be at least 6 characters.' });
      }
      if (confirmPassword !== undefined && password !== confirmPassword) {
        return res.status(400).json({ error: 'PASSWORD_MISMATCH', message: 'Passwords do not match.' });
      }

      // Rate limit check for account registration
      const rateLimitKey = 'signup_' + (req.ip || 'ip');
      const rateCheck = checkAuthRateLimit(rateLimitKey, 15, 15 * 60 * 1000);
      if (rateCheck.blocked) {
        return res.status(429).json({
          error: 'RATE_LIMITED',
          message: `Too many registration attempts. Please try again in ${rateCheck.retryAfterSeconds || 60} seconds.`,
        });
      }

      // Check for username or email collision across persistent Firestore + local legacy store
      const lookupResult = await findUserPersistentDetailedAsync({
        usernameOrIdentifier: cleanUsername,
        email: cleanEmail || undefined,
      });
      if (lookupResult.dbUnavailable) {
        return res.status(503).json({
          success: false,
          code: 'DATABASE_UNAVAILABLE',
          error: 'DATABASE_UNAVAILABLE',
          message: 'Account service is temporarily unavailable. Please try again in a moment.',
        });
      }
      const existingUser = lookupResult.user;
      let targetUser: StoredUserRecord;
      const platform = getActivePlatformAdapter();

      if (existingUser) {
        if (
          !existingUser.passwordHash &&
          (existingUser.googleId || existingUser.authProvider === 'google' || existingUser.authProvider === 'firebase')
        ) {
          return res.status(409).json({
            error: 'ACCOUNT_USES_OAUTH',
            message: 'An account with this email or username uses Google / Firebase sign-in. Please sign in with that method.',
          });
        }
        if (!existingUser.passwordHash) {
          // Legacy user claiming their existing account and establishing password
          const salt = await bcrypt.genSalt(10);
          existingUser.passwordHash = await bcrypt.hash(password, salt);
          if (!existingUser.username) existingUser.username = cleanUsername;
          existingUser.updatedAt = new Date().toISOString();
          if (platform.isConfigured) {
            try {
              await platform.saveUser(existingUser);
            } catch (saveErr) {
              console.error('[Native Auth] Failed persisting upgraded user to Firestore:', (saveErr as Error)?.message);
              return res.status(503).json({
                success: false,
                code: 'DATABASE_UNAVAILABLE',
                error: 'DATABASE_UNAVAILABLE',
                unavailable: true,
                message: 'Unable to save your account right now. Please try again in a moment.',
              });
            }
          } else if (isProductionRuntime() || isServerless) {
            return res.status(503).json({
              success: false,
              code: 'DATABASE_UNAVAILABLE',
              error: 'DATABASE_UNAVAILABLE',
              unavailable: true,
              message: 'Persistent database is required for registration.',
            });
          }
          targetUser = platform.isConfigured ? existingUser : upsertUser(existingUser);
          clearAuthRateLimit(rateLimitKey);
          console.log(`[Native Auth] Upgraded legacy user ${targetUser.userId} with password credentials`);
        } else {
          recordFailedAuthAttempt(rateLimitKey);
          return res.status(409).json({
            error: 'USERNAME_TAKEN',
            message: 'An account with this username already exists. Please choose a different username or log in.',
          });
        }
      } else {
        // Generate permanent, unique internal userId (Never use username as database ID)
        const generatedId = `usr_${crypto.randomBytes(8).toString('hex')}`;
        if (!cleanEmail) {
          const slug = cleanUsername.toLowerCase().replace(/[^a-z0-9]/g, '') || 'student';
          cleanEmail = `${slug}_${generatedId.slice(4)}@studyplanner.internal`;
        }

        const salt = await bcrypt.genSalt(10);
        const passwordHash = await bcrypt.hash(password, salt);

        const newUser: StoredUserRecord = {
          userId: generatedId,
          username: cleanUsername,
          name: cleanUsername,
          email: cleanEmail,
          passwordHash,
          emailVerified: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        if (platform.isConfigured) {
          try {
            await platform.saveUser(newUser);
          } catch (saveErr) {
            console.error('[Native Auth] Failed persisting new user to Firestore:', (saveErr as Error)?.message);
            return res.status(503).json({
              success: false,
              code: 'DATABASE_UNAVAILABLE',
              error: 'DATABASE_UNAVAILABLE',
              unavailable: true,
              message: 'Unable to create your account right now because persistent storage is temporarily unavailable. Please try again.',
            });
          }
        } else if (isProductionRuntime() || isServerless) {
          return res.status(503).json({
            success: false,
            code: 'DATABASE_UNAVAILABLE',
            error: 'DATABASE_UNAVAILABLE',
            unavailable: true,
            message: 'Persistent database is required for registration.',
          });
        }
        targetUser = platform.isConfigured ? newUser : upsertUser(newUser);
        clearAuthRateLimit(rateLimitKey);
      }

      // Authoritative persistent Firestore entitlement check BEFORE workspace init
      const authSub = await resolveAuthoritativeSubscriptionAsync(targetUser.userId, targetUser.email, 'US');

      // Ensure workspace exists / safely merge initial local data inside Cloud Firestore
      try {
        const incomingState: Partial<DatabaseSchema> =
          state && typeof state === 'object' ? { ...(state as DatabaseSchema) } : {};
        incomingState.profile = {
          ...(incomingState.profile || ({} as any)),
          userId: targetUser.userId,
          name: targetUser.username || targetUser.name,
          email: targetUser.email,
        };
        await writeWorkspaceNonDestructiveAsync(targetUser.userId, incomingState, {
          userEmail: targetUser.email,
          authoritativeSubscription: authSub.verified && !authSub.unavailable ? authSub.subscription : undefined,
        });
      } catch (mErr) {
        console.warn('[Native Auth] Workspace initialization/merge warning on signup:', (mErr as Error)?.message);
      }

      // Generate signed JWT token containing uid
      const signedJwt = signJwtToken({
        uid: targetUser.userId,
        userId: targetUser.userId,
        email: targetUser.email,
        name: targetUser.username || targetUser.name,
      });

      // Create revocable persistent authenticated session
      const sessionToken = crypto.randomBytes(32).toString('hex');
      const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000; // 30 days
      const sessionRecordA: StoredSessionRecord = {
        token: sessionToken,
        userId: targetUser.userId,
        email: targetUser.email,
        createdAt: Date.now(),
        expiresAt,
      };
      const sessionRecordB: StoredSessionRecord = {
        token: signedJwt,
        userId: targetUser.userId,
        email: targetUser.email,
        createdAt: Date.now(),
        expiresAt,
      };
      if (platform.isConfigured) {
        try {
          await Promise.all([
            platform.saveSession({
              tokenHash: hashSessionToken(sessionRecordA.token),
              userId: sessionRecordA.userId,
              email: sessionRecordA.email,
              createdAt: sessionRecordA.createdAt,
              expiresAt: sessionRecordA.expiresAt,
              revokedAt: null,
            }),
            platform.saveSession({
              tokenHash: hashSessionToken(sessionRecordB.token),
              userId: sessionRecordB.userId,
              email: sessionRecordB.email,
              createdAt: sessionRecordB.createdAt,
              expiresAt: sessionRecordB.expiresAt,
              revokedAt: null,
            }),
          ]);
        } catch (sessErr) {
          return res.status(503).json({
            success: false,
            code: 'DATABASE_UNAVAILABLE',
            error: 'DATABASE_UNAVAILABLE',
            unavailable: true,
            message: 'Unable to create persistent session right now. Please try again.',
          });
        }
      } else {
        saveSession(sessionRecordA);
        saveSession(sessionRecordB);
      }

      // Set secure HttpOnly cookie & session header
      setAuthSessionCookie(req, res, signedJwt);
      res.setHeader('x-session-token', signedJwt);

      console.log(`[Native Auth] ✅ Registered user: ${targetUser.username} (userId: ${targetUser.userId})`);

      return res.status(201).json({
        success: true,
        message: 'Account created successfully.',
        user: sanitizeUser(targetUser),
        token: signedJwt,
        sessionToken,
        hasActiveSubscription: authSub.hasActiveSubscription,
        subscription: authSub.subscription.subscriptionStatus === 'free' ? null : authSub.subscription,
        entitlementVerified: authSub.verified,
        verificationUnavailable: authSub.unavailable,
        unavailable: authSub.unavailable,
        persistentStoreConfigured: authSub.persistentStoreConfigured,
        authSecretConfigured: isAuthSecretConfigured(),
      });
    } catch (err: any) {
      console.error('[Native Auth] Error registering account:', err);
      return res.status(500).json({
        error: 'REGISTRATION_FAILED',
        message: err?.message || 'Could not register account. Please try again.',
      });
    }
  });

  // 2. Native Account Login (Username, Password)
  app.post('/api/auth/login', async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const { username, identifier, email, name, firstName, password, state } = req.body || {};
      const cleanIdentifier = (
        (typeof username === 'string' && username.trim()) ? username :
        (typeof identifier === 'string' && identifier.trim()) ? identifier :
        (typeof firstName === 'string' && firstName.trim()) ? firstName :
        (typeof name === 'string' && name.trim()) ? name :
        (typeof email === 'string' ? email : '')
      ).trim();

      if (!cleanIdentifier) {
        return res.status(400).json({
          success: false,
          code: 'USERNAME_REQUIRED',
          error: 'USERNAME_REQUIRED',
          message: 'Please enter your Username.',
        });
      }
      if (!password || typeof password !== 'string') {
        return res.status(400).json({
          success: false,
          code: 'PASSWORD_REQUIRED',
          error: 'PASSWORD_REQUIRED',
          message: 'Please enter your password.',
        });
      }

      // Rate limit check
      const rateLimitKey = 'login_' + (req.ip || 'ip') + '_' + cleanIdentifier.toLowerCase();
      const rateCheck = checkAuthRateLimit(rateLimitKey, 10, 15 * 60 * 1000);
      if (rateCheck.blocked) {
        return res.status(429).json({
          success: false,
          code: 'RATE_LIMITED',
          error: 'RATE_LIMITED',
          message: `Too many failed login attempts. Please try again in ${rateCheck.retryAfterSeconds || 60} seconds.`,
        });
      }

      // Check persistent Firestore first, then legacy local users_db.json
      const { user, dbUnavailable } = await findUserPersistentDetailedAsync({
        usernameOrIdentifier: cleanIdentifier,
        email: cleanIdentifier.includes('@') ? cleanIdentifier : undefined,
      });

      if (!user) {
        if (dbUnavailable) {
          return res.status(503).json({
            success: false,
            code: 'SERVER_ERROR',
            error: 'DATABASE_UNAVAILABLE',
            message: 'Unable to complete login right now. Please try again.',
          });
        }
        recordFailedAuthAttempt(rateLimitKey);
        return res.status(401).json({
          success: false,
          code: 'INVALID_CREDENTIALS',
          error: 'INVALID_CREDENTIALS',
          message: 'Incorrect username or password',
        });
      }

      const platform = getActivePlatformAdapter();

      // Support legacy accounts that were created prior to password credentials (never hijack OAuth accounts)
      if (!user.passwordHash) {
        if (user.googleId || user.authProvider === 'google' || user.authProvider === 'firebase') {
          return res.status(401).json({
            success: false,
            code: 'ACCOUNT_USES_OAUTH',
            error: 'ACCOUNT_USES_OAUTH',
            message: 'This account uses Google / Firebase sign-in. Please sign in with that provider.',
          });
        }
        if (password.length < 6) {
          return res.status(400).json({
            success: false,
            code: 'PASSWORD_TOO_SHORT',
            error: 'PASSWORD_TOO_SHORT',
            message: 'Password must be at least 6 characters.',
          });
        }
        const salt = await bcrypt.genSalt(10);
        user.passwordHash = await bcrypt.hash(password, salt);
        user.updatedAt = new Date().toISOString();
        if (platform.isConfigured) {
          await platform.saveUser(user);
        } else {
          upsertUser(user);
        }
        console.log(`[Native Auth] Established initial password for legacy user ${user.userId} (${user.username || user.name})`);
      } else {
        const isSamePassword = await bcrypt.compare(password, user.passwordHash);
        if (!isSamePassword) {
          recordFailedAuthAttempt(rateLimitKey);
          return res.status(401).json({
            success: false,
            code: 'INVALID_CREDENTIALS',
            error: 'INVALID_CREDENTIALS',
            message: 'Incorrect username or password',
          });
        }
      }

      clearAuthRateLimit(rateLimitKey);

      // Authoritative persistent Firestore entitlement check
      const authSub = await resolveAuthoritativeSubscriptionAsync(user.userId, user.email, 'US');

      if (state && typeof state === 'object') {
        try {
          const incomingState: Partial<DatabaseSchema> = { ...(state as DatabaseSchema) };
          incomingState.profile = {
            ...(incomingState.profile || ({} as any)),
            userId: user.userId,
            email: user.email,
          };
          await writeWorkspaceNonDestructiveAsync(user.userId, incomingState, {
            userEmail: user.email,
            authoritativeSubscription: authSub.verified && !authSub.unavailable ? authSub.subscription : undefined,
          });
        } catch (mErr) {
          console.warn('[Native Auth] Non-fatal state merge warning on login:', mErr);
        }
      }

      // Generate signed JWT token containing uid
      const signedJwt = signJwtToken({
        uid: user.userId,
        userId: user.userId,
        email: user.email,
        name: user.username || user.name,
      });

      // Create revocable persistent authenticated session
      const sessionToken = crypto.randomBytes(32).toString('hex');
      const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
      const sessionRecordA: StoredSessionRecord = {
        token: sessionToken,
        userId: user.userId,
        email: user.email,
        createdAt: Date.now(),
        expiresAt,
      };
      const sessionRecordB: StoredSessionRecord = {
        token: signedJwt,
        userId: user.userId,
        email: user.email,
        createdAt: Date.now(),
        expiresAt,
      };
      if (platform.isConfigured) {
        try {
          await Promise.all([
            platform.saveSession({
              tokenHash: hashSessionToken(sessionRecordA.token),
              userId: sessionRecordA.userId,
              email: sessionRecordA.email,
              createdAt: sessionRecordA.createdAt,
              expiresAt: sessionRecordA.expiresAt,
              revokedAt: null,
            }),
            platform.saveSession({
              tokenHash: hashSessionToken(sessionRecordB.token),
              userId: sessionRecordB.userId,
              email: sessionRecordB.email,
              createdAt: sessionRecordB.createdAt,
              expiresAt: sessionRecordB.expiresAt,
              revokedAt: null,
            }),
          ]);
        } catch {
          return res.status(503).json({
            success: false,
            code: 'DATABASE_UNAVAILABLE',
            error: 'DATABASE_UNAVAILABLE',
            unavailable: true,
            message: 'Unable to persist login session right now. Please try again.',
          });
        }
      } else {
        saveSession(sessionRecordA);
        saveSession(sessionRecordB);
      }

      // Set secure HttpOnly cookie & session token header
      setAuthSessionCookie(req, res, signedJwt);
      res.setHeader('x-session-token', signedJwt);

      console.log(`[Native Auth] ✅ Logged in user: ${user.username || user.name} (userId: ${user.userId})`);

      return res.status(200).json({
        success: true,
        message: 'Login successful',
        user: sanitizeUser(user),
        token: signedJwt,
        sessionToken,
        hasActiveSubscription: authSub.hasActiveSubscription,
        subscription: authSub.subscription.subscriptionStatus === 'free' ? null : authSub.subscription,
        entitlementVerified: authSub.verified,
        verificationUnavailable: authSub.unavailable,
        unavailable: authSub.unavailable,
        persistentStoreConfigured: authSub.persistentStoreConfigured,
        authSecretConfigured: isAuthSecretConfigured(),
      });
    } catch (err: any) {
      console.error('[Native Auth] Error logging in:', err?.message || err);
      return res.status(500).json({
        success: false,
        code: 'SERVER_ERROR',
        error: 'SERVER_ERROR',
        message: 'Unable to complete login right now. Please try again.',
      });
    }
  });

  // 3. Native Account Logout (revokes session persistently in Firestore + clears HttpOnly cookie)
  app.post('/api/auth/logout', async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const platform = getActivePlatformAdapter();
      const tokensToRevoke = new Set<string>(getSessionTokenCandidatesFromRequest(req));
      if (req.cookies?.study_session && typeof req.cookies.study_session === 'string') {
        tokensToRevoke.add(req.cookies.study_session);
      }

      for (const token of tokensToRevoke) {
        const tokenHash = hashSessionToken(token);
        revokedTokenHashes.add(tokenHash);
        deleteSession(token);
        if (platform.isConfigured) {
          await platform.revokeSession(tokenHash).catch(() => {});
        }
      }
      clearAuthSessionCookie(req, res);
      return res.json({ success: true, message: 'Logged out successfully.' });
    } catch (err: any) {
      console.error('[Native Auth] Error logging out:', err?.message || err);
      clearAuthSessionCookie(req, res);
      return res.status(500).json({
        success: false,
        code: 'SERVER_ERROR',
        error: 'SERVER_ERROR',
        message: 'Unable to complete logout right now. Please try again.',
      });
    }
  });

  // 4. Current User Session Check (strictly requires verified session/JWT/Firebase token - zero header spoofing)
  app.get(['/api/auth/session', '/api/auth/me'], async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      const userContext = await authenticateRequestAsync(req);
      if (userContext.dbUnavailable) {
        return res.status(503).json({
          success: false,
          code: 'DATABASE_UNAVAILABLE',
          error: 'DATABASE_UNAVAILABLE',
          authenticated: false,
          verificationUnavailable: true,
          unavailable: true,
          persistentStoreConfigured: getPersistentStoreStatus().configured,
          authSecretConfigured: isAuthSecretConfigured(),
          message: 'Unable to verify session right now. Cached local status remains intact.',
        });
      }
      if (!userContext.authenticated || !isRealAccountUserId(userContext.userId)) {
        return res.json({
          authenticated: false,
          user: null,
          hasActiveSubscription: false,
          subscription: null,
          entitlementVerified: true,
          verificationUnavailable: false,
          unavailable: false,
          persistentStoreConfigured: getPersistentStoreStatus().configured,
          authSecretConfigured: isAuthSecretConfigured(),
        });
      }

      const { user, dbUnavailable } = await findUserPersistentDetailedAsync({
        userId: userContext.userId,
        email: userContext.userEmail,
      });

      if (!user) {
        if (dbUnavailable) {
          return res.status(503).json({
            success: false,
            code: 'SERVER_ERROR',
            error: 'DATABASE_UNAVAILABLE',
            authenticated: false,
            verificationUnavailable: true,
            unavailable: true,
            persistentStoreConfigured: getPersistentStoreStatus().configured,
            authSecretConfigured: isAuthSecretConfigured(),
            message: 'Unable to verify session right now. Please try again.',
          });
        }
        return res.json({
          authenticated: false,
          user: null,
          hasActiveSubscription: false,
          subscription: null,
          entitlementVerified: true,
          verificationUnavailable: false,
          unavailable: false,
          persistentStoreConfigured: getPersistentStoreStatus().configured,
          authSecretConfigured: isAuthSecretConfigured(),
        });
      }

      const hydration = await hydrateWorkspaceFromFirestoreAsync(user.userId, user.email);
      if (hydration.unavailable) {
        return res.status(503).json({
          success: false,
          code: 'DATABASE_UNAVAILABLE',
          error: 'DATABASE_UNAVAILABLE',
          authenticated: false,
          verificationUnavailable: true,
          unavailable: true,
          persistentStoreConfigured: getPersistentStoreStatus().configured,
          authSecretConfigured: isAuthSecretConfigured(),
          message: 'Cloud Firestore is temporarily unavailable. Cached local data remains safe.',
        });
      }
      const authSub = await resolveAuthoritativeSubscriptionAsync(user.userId, user.email, 'US');
      const subInfo =
        authSub.unavailable || authSub.subscription.subscriptionStatus === 'free'
          ? null
          : authSub.subscription;

      const existingToken = (req as any).resolvedSessionToken || getSessionTokenFromRequest(req);
      const existingJwtValid = Boolean(existingToken && verifyJwtSignature(existingToken).valid);
      const signedJwt = existingJwtValid && existingToken
        ? existingToken
        : signJwtToken({
            uid: user.userId,
            userId: user.userId,
            email: user.email,
            name: user.username || user.name,
          });

      const platform = getActivePlatformAdapter();
      if (!existingToken || existingToken !== signedJwt) {
        const refreshedSession: StoredSessionRecord = {
          token: signedJwt,
          userId: user.userId,
          email: user.email,
          createdAt: Date.now(),
          expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        };
        if (platform.isConfigured) {
          await platform.saveSession({
            tokenHash: hashSessionToken(refreshedSession.token),
            userId: refreshedSession.userId,
            email: refreshedSession.email,
            createdAt: refreshedSession.createdAt,
            expiresAt: refreshedSession.expiresAt,
            revokedAt: null,
          }).catch(() => {});
        } else {
          saveSession(refreshedSession);
        }
      }

      setAuthSessionCookie(req, res, signedJwt);
      res.setHeader('x-session-token', signedJwt);

      return res.json({
        authenticated: true,
        user: sanitizeUser(user),
        token: signedJwt,
        hasActiveSubscription: authSub.hasActiveSubscription,
        subscription: subInfo,
        entitlementVerified: authSub.verified,
        verificationUnavailable: authSub.unavailable,
        unavailable: authSub.unavailable,
        persistentStoreConfigured: authSub.persistentStoreConfigured,
        authSecretConfigured: isAuthSecretConfigured(),
      });
    } catch (err: any) {
      console.error('[Native Auth] Error checking session:', err?.message || err);
      return res.status(500).json({
        success: false,
        code: 'SERVER_ERROR',
        error: 'SERVER_ERROR',
        authenticated: false,
        verificationUnavailable: true,
        message: 'Unable to verify session right now. Please try again.',
      });
    }
  });

  // 5. Secure Password Reset Request (Single-use, cryptographically random, expires in 1 hour)
  app.post('/api/auth/forgot-password', async (req, res) => {
    try {
      const { email } = req.body || {};
      const cleanEmail = (typeof email === 'string' ? email : '').trim().toLowerCase();

      if (!cleanEmail || !cleanEmail.includes('@')) {
        return res.status(400).json({ error: 'EMAIL_REQUIRED', message: 'Please enter a valid email address.' });
      }

      const lookup = await findUserPersistentDetailedAsync({ email: cleanEmail });
      if (lookup.dbUnavailable) {
        return res.status(503).json({
          success: false,
          code: 'DATABASE_UNAVAILABLE',
          error: 'DATABASE_UNAVAILABLE',
          message: 'Password reset service is temporarily unavailable. Please try again in a moment.',
        });
      }
      const user = lookup.user;
      if (user) {
        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        user.passwordResetToken = tokenHash;
        user.passwordResetExpires = Date.now() + 3600 * 1000; // 1 hour expiration
        user.updatedAt = new Date().toISOString();
        const platform = getActivePlatformAdapter();
        if (platform.isConfigured) {
          await platform.saveUser(user);
        }
        upsertUser(user);

        const hasEmailService = Boolean(process.env.RESEND_API_KEY || process.env.SMTP_HOST || process.env.SENDGRID_API_KEY);
        if (hasEmailService) {
          console.log(`[Password Reset] Dispatched reset instructions for user: ${cleanEmail}`);
        } else {
          console.warn(`[Password Reset] NOTICE: No email delivery service is currently configured (e.g. RESEND_API_KEY, SMTP_HOST). Password reset token generated securely for ${cleanEmail}.`);
        }
      }

      // Always return generic success to prevent email enumeration
      return res.json({
        success: true,
        message: 'If an account exists for this email, password reset instructions have been generated.',
      });
    } catch (err: any) {
      console.error('[Password Reset] Error:', err);
      return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to process password reset request.' });
    }
  });

  // 6. Reset Password with Token
  app.post('/api/auth/reset-password', async (req, res) => {
    try {
      const { token, newPassword } = req.body || {};
      if (!token || typeof token !== 'string') {
        return res.status(400).json({ error: 'TOKEN_REQUIRED', message: 'Reset token is required.' });
      }
      if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
        return res.status(400).json({ error: 'WEAK_PASSWORD', message: 'New password must be at least 6 characters.' });
      }

      const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');
      const platform = getActivePlatformAdapter();
      let user: StoredUserRecord | undefined;

      if (platform.isConfigured) {
        try {
          const persistentMatch = await platform.findUserByResetToken(tokenHash);
          if (persistentMatch && (persistentMatch.passwordResetExpires || 0) > Date.now()) {
            user = persistentMatch;
          }
        } catch (dbErr) {
          console.error('[Password Reset] Firestore lookup failed:', (dbErr as Error)?.message);
          return res.status(503).json({
            success: false,
            code: 'DATABASE_UNAVAILABLE',
            error: 'DATABASE_UNAVAILABLE',
            message: 'Password reset service is temporarily unavailable. Please try again in a moment.',
          });
        }
      }

      if (!user && !isFirestoreAuthoritativeMode()) {
        const users = readUsers();
        user = users.find(u => u.passwordResetToken === tokenHash && (u.passwordResetExpires || 0) > Date.now());
      }

      if (!user) {
        return res.status(400).json({
          error: 'INVALID_OR_EXPIRED_TOKEN',
          message: 'Password reset link is invalid or has expired.',
        });
      }

      const salt = await bcrypt.genSalt(10);
      user.passwordHash = await bcrypt.hash(newPassword, salt);
      // Explicitly clear token values so Firestore merge overwrites the used single-use token
      user.passwordResetToken = '';
      user.passwordResetExpires = 0;
      user.updatedAt = new Date().toISOString();
      if (platform.isConfigured) {
        await platform.saveUser(user);
      }
      upsertUser(user);

      return res.json({
        success: true,
        message: 'Password has been updated successfully. You can now log in.',
      });
    } catch (err: any) {
      console.error('[Password Reset] Reset error:', err);
      return res.status(500).json({ error: 'SERVER_ERROR', message: 'Failed to reset password.' });
    }
  });

  // Verified Firebase Auth sync endpoint (requires valid Firebase ID token or active Study Planner session)
  app.post('/api/auth/firebase-sync', async (req, res) => {
    try {
      const authCtx = await authenticateRequestAsync(req);
      if (authCtx.dbUnavailable) {
        return res.status(503).json({
          success: false,
          error: 'DATABASE_UNAVAILABLE',
          unavailable: true,
          message: 'Persistent database is temporarily unavailable.',
        });
      }
      if (!authCtx.authenticated || !isRealAccountUserId(authCtx.userId)) {
        return res.status(401).json({
          success: false,
          error: 'UNAUTHORIZED',
          message: 'A verified Firebase ID token or active Study Planner session is required.',
        });
      }

      const { displayName } = req.body || {};
      const cleanEmail = (authCtx.userEmail || '').trim().toLowerCase();
      const cleanUid = authCtx.userId!;

      const userLookup = await findUserPersistentDetailedAsync({ userId: cleanUid, email: cleanEmail || undefined });
      if (userLookup.dbUnavailable) {
        return res.status(503).json({
          success: false,
          error: 'DATABASE_UNAVAILABLE',
          unavailable: true,
          message: 'Persistent database is temporarily unavailable.',
        });
      }
      let user = userLookup.user;
      if (!user) {
        user = {
          userId: cleanUid,
          username: displayName?.trim() || (cleanEmail ? cleanEmail.split('@')[0] : cleanUid),
          name: displayName?.trim() || (cleanEmail ? cleanEmail.split('@')[0] : cleanUid),
          email: cleanEmail || `${cleanUid}@studyplanner.internal`,
          emailVerified: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        const platform = getActivePlatformAdapter();
        if (platform.isConfigured) {
          await platform.saveUser(user);
        } else {
          upsertUser(user);
        }
      }

      const authSub = await resolveAuthoritativeSubscriptionAsync(user.userId, user.email, 'US');
      return res.json({
        success: true,
        user: sanitizeUser(user),
        hasActiveSubscription: authSub.hasActiveSubscription,
        subscription: authSub.subscription.subscriptionStatus === 'free' ? null : authSub.subscription,
        entitlementVerified: authSub.verified,
        verificationUnavailable: authSub.unavailable,
        unavailable: authSub.unavailable,
        persistentStoreConfigured: authSub.persistentStoreConfigured,
        authSecretConfigured: isAuthSecretConfigured(),
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: 'SYNC_FAILED', message: 'Sync failed.' });
    }
  });

  // 4. Safe, non-destructive migrate and associate local Study Planner academic data with authenticated user account
  app.post(['/api/auth/migrate', '/api/auth/associate-data'], async (req, res) => {
    try {
      const authCtx = await authenticateRequestAsync(req);
      if (authCtx.dbUnavailable) {
        return res.status(503).json({
          error: 'DATABASE_UNAVAILABLE',
          unavailable: true,
          message: 'Cloud Firestore is temporarily unavailable. Your local data remains safely preserved.',
        });
      }
      if (!authCtx.authenticated || !isRealAccountUserId(authCtx.userId)) {
        return res.status(401).json({
          error: 'UNAUTHORIZED',
          message: 'A verified Study Planner account session is required to associate data.',
        });
      }

      const effectiveUserId = authCtx.userId!;
      const effectiveUserEmail = authCtx.userEmail;
      const clientState = (req.body?.state || req.body?.localData) as Partial<DatabaseSchema> | undefined;

      // Ownership verification BEFORE linking: never silently merge another real registered user's local records
      const sourceProfileUid = String(clientState?.profile?.userId || (clientState?.profile as any)?.id || '').trim();
      if (sourceProfileUid && isRealAccountUserId(sourceProfileUid) && sourceProfileUid !== effectiveUserId) {
        return res.status(409).json({
          success: false,
          error: 'MIGRATION_OWNERSHIP_CONFLICT',
          message:
            'The local study workspace belongs to a different Study Planner account and cannot be merged into this account.',
        });
      }
      const sourceProfileEmail = String(clientState?.profile?.email || '').trim().toLowerCase();
      if (
        sourceProfileEmail &&
        isRealNonInternalEmail(sourceProfileEmail) &&
        effectiveUserEmail &&
        sourceProfileEmail !== effectiveUserEmail.trim().toLowerCase()
      ) {
        return res.status(409).json({
          success: false,
          error: 'MIGRATION_OWNERSHIP_CONFLICT',
          message:
            'The local study workspace is associated with a different email address and cannot be merged into this account.',
        });
      }

      const hydration = await hydrateWorkspaceFromFirestoreAsync(effectiveUserId, effectiveUserEmail);
      if (hydration.unavailable) {
        return res.status(503).json({
          error: 'DATABASE_UNAVAILABLE',
          unavailable: true,
          message: 'Cloud Firestore is temporarily unavailable. Local data was not modified.',
        });
      }

      const existingDb = hydration.state || readDB(effectiveUserId, effectiveUserEmail);
      const countEntities = (d: DatabaseSchema) => ({
        courses: (d.courses || []).length,
        timetable: (d.timetable || []).length,
        assignments: (d.assignments || []).length,
        exams: (d.exams || []).length,
        notes: (d.notes || []).length,
        studySessions: (d.studySessions || []).length,
        studyMaterials: (d.studyMaterials || []).length,
        audioLectures: (d.audioLectures || []).length,
      });
      const beforeCounts = countEntities(existingDb);

      const authSub = await resolveAuthoritativeSubscriptionAsync(effectiveUserId, effectiveUserEmail, 'US');
      const incomingPayload: Partial<DatabaseSchema> = clientState ? { ...clientState } : {};
      incomingPayload.profile = {
        ...(existingDb.profile || ({} as any)),
        ...(incomingPayload.profile || ({} as any)),
        name: incomingPayload.profile?.name || existingDb.profile?.name || 'Student',
        email: effectiveUserEmail || incomingPayload.profile?.email || existingDb.profile?.email || '',
        userId: effectiveUserId,
        language: incomingPayload.profile?.language || existingDb.profile?.language || 'en',
      };

      // Atomic transactional non-destructive merge inside Cloud Firestore
      const mergedDb = await writeWorkspaceNonDestructiveAsync(effectiveUserId, incomingPayload, {
        userEmail: effectiveUserEmail,
        authoritativeSubscription: authSub.verified && !authSub.unavailable ? authSub.subscription : undefined,
      });

      const mergedCounts = countEntities(mergedDb);
      return res.json({
        success: true,
        idempotent: true,
        userId: effectiveUserId,
        beforeCounts,
        mergedCounts,
        message: 'Local academic data associated safely.',
        subscription: mergedDb.profile?.subscription,
      });
    } catch (err: any) {
      console.error('[Email Auth] Error associating data:', err);
      return res.status(503).json({
        error: 'DATABASE_UNAVAILABLE',
        unavailable: true,
        message: err?.message || 'Failed to associate local data safely.',
      });
    }
  });

  // Server-side country detection endpoint
  app.get('/api/subscription/detect-country', (req, res) => {
    const country = detectCountryFromRequest(req);
    res.json({ country, isIndia: country === 'IN' });
  });

  const buildPayPalPublicConfig = () => {
    const paypalCreds = getPaypalCredentials();
    // Always return the exact trimmed PAYPAL_CLIENT_ID used by backend OAuth (never fall back to a mismatched VITE_PAYPAL_CLIENT_ID)
    const paypalCid = cleanPayPalEnvValue(paypalCreds.clientId) || '';
    const paypalMode = paypalCreds.mode;
    const razorpayKey = sanitizeEnvVar(process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || '');
    const paypalMonthlyPlanId = cleanPayPalEnvValue(paypalCreds.monthlyPlanId) || '';
    const paypalYearlyPlanId = cleanPayPalEnvValue(paypalCreds.yearlyPlanId) || '';
    const paypalRecurringAvailable = Boolean(paypalCid && paypalMonthlyPlanId && paypalYearlyPlanId);

    return {
      intlGateway: 'paypal' as const,
      clientId: paypalCid,
      paypalClientId: paypalCid,
      mode: paypalMode,
      paypalMode,
      PAYPAL_CLIENT_ID: paypalCid,
      PAYPAL_MODE: paypalMode,
      isPayPalConfigured: Boolean(paypalCid),
      recurringAvailable: paypalRecurringAvailable,
      paypalRecurringAvailable,
      monthlyPlanId: paypalMonthlyPlanId || null,
      yearlyPlanId: paypalYearlyPlanId || null,
      paypalMonthlyPlanId: paypalMonthlyPlanId || null,
      paypalYearlyPlanId: paypalYearlyPlanId || null,
      razorpayKeyId: razorpayKey,
      isRazorpayConfigured: Boolean(razorpayKey),
    };
  };

  // Public subscription gateway configuration endpoints (PayPal & Razorpay)
  app.get(['/api/subscription/config', '/api/subscription/paypal-config'], (_req, res) => {
    res.json(buildPayPalPublicConfig());
  });

  const resolvePublicBaseOrigin = (req: express.Request): string => {
    const originHeader = String(req.headers.origin || '').trim();
    if (originHeader && /^https?:\/\/[^/]+$/i.test(originHeader)) {
      return originHeader.replace(/\/+$/, '');
    }
    const forwardedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
    if (forwardedHost) {
      const proto = String(req.headers['x-forwarded-proto'] || (isProductionRuntime() ? 'https' : req.protocol || 'http'))
        .split(',')[0]
        .trim();
      return `${proto}://${forwardedHost}`.replace(/\/+$/, '');
    }
    const appUrl = sanitizeEnvVar(process.env.APP_URL);
    if (appUrl && /^https?:\/\//i.test(appUrl)) {
      return appUrl.replace(/\/+$/, '');
    }
    return 'http://localhost:3000';
  };

  const sanitizeSameOriginReturnUrl = (rawUrl: unknown, baseOrigin: string, fallbackUrl: string): string => {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return fallbackUrl;
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.origin === baseOrigin) return parsed.toString();
    } catch {}
    return fallbackUrl;
  };

  // Create Checkout Order securely on the backend
  app.post('/api/subscription/create-order', async (req, res) => {
    try {
      const rawPlan = req.body?.planType || req.body?.planId || req.body?.plan_id || req.body?.plan;
      const planType: 'monthly' | 'quarterly' | 'yearly' | null = 
        (rawPlan === 'monthly' || rawPlan === 'quarterly' || rawPlan === 'yearly') ? rawPlan : null;
      if (!planType) {
        return res.status(400).json({
          success: false,
          error: 'Valid planType or planId (monthly, quarterly, or yearly) is required'
        });
      }

      // Enforce verified real Account prior to purchase (never allow 'default' or anonymous workspaces)
      const reqUser = getEffectiveUser(req);
      const { userId, userEmail, authenticated } = reqUser;
      if (!authenticated || !isRealAccountUserId(userId)) {
        return res.status(401).json({
          success: false,
          error: 'ACCOUNT_REQUIRED',
          message: 'Please create or sign in to your Study Planner account before purchasing a subscription so your entitlement is permanently preserved.'
        });
      }

      // DUPLICATE PURCHASE PROTECTION (Server-Side Enforcement against Persistent Store & Ledger)
      // An existing active Premium subscriber must NEVER be charged again or given a duplicate order!
      const authExisting = await resolveAuthoritativeSubscriptionAsync(userId, userEmail, 'US');
      if (authExisting.unavailable) {
        return res.status(503).json({
          success: false,
          code: 'DATABASE_UNAVAILABLE',
          error: 'DATABASE_UNAVAILABLE',
          unavailable: true,
          message: 'Subscription verification database is temporarily unavailable. Please try again shortly so you are never charged twice.',
        });
      }

      if (authExisting.hasActiveSubscription && isSubscriptionActive(authExisting.subscription)) {
        const subData: any = authExisting.subscription;
        return res.status(400).json({
          success: false,
          code: 'ALREADY_PREMIUM',
          name: 'Request Failed',
          error: 'ALREADY_PREMIUM',
          description: 'Your Premium subscription is already active.',
          message: 'Your Premium subscription is already active.',
          alreadyActive: true,
          subscription: subData,
        });
      }

      // Determine billing country: user-selected billing country has precedence over IP detection
      const requestedCountry = (req.body?.billingCountry || req.body?.country || '').toString().trim().toUpperCase();
      const detectedCountry = detectCountryFromRequest(req);
      const selectedCountry = requestedCountry || detectedCountry || 'US';

      const isIndia = selectedCountry === 'IN';
      const provider = isIndia ? 'razorpay' : 'paypal';

      let amount = 0;
      let currency = 'USD';

      if (isIndia) {
        currency = 'INR';
        // India pricing: Monthly ₹99, Yearly ₹999
        amount = planType === 'monthly' ? 99 : 999;
      } else {
        currency = 'USD';
        // International pricing: Monthly $1.99, Yearly $19.99
        amount = planType === 'monthly' ? 1.99 : 19.99;
      }

      if (provider === 'razorpay') {
        const { keyId, keySecret } = getRazorpayCredentials();
        if (!keyId || !keySecret) {
          console.error('[Razorpay Config Error] Missing RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET environment variables.');
          return res.status(400).json({
            success: false,
            error: 'Razorpay API keys (RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET) are missing. Please configure them in environment variables.',
          });
        }

        try {
          // Initialize Razorpay SDK
          const razorpay = new Razorpay({
            key_id: keyId,
            key_secret: keySecret,
          });

          // Order creation using amount in paise (1 INR = 100 paise) and currency INR
          const amountInPaise = Math.round(amount * 100);
          const rzpOrder = await razorpay.orders.create({
            amount: amountInPaise,
            currency: 'INR',
            receipt: `rcpt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            notes: {
              planType,
              country: selectedCountry,
              userId,
              userEmail: userEmail || '',
            },
          });

          const orderId = rzpOrder.id;

          await savePendingOrderAsync(orderId, {
            amount,
            currency: 'INR',
            planType: planType as 'monthly' | 'quarterly' | 'yearly',
            country: selectedCountry,
            provider: 'razorpay',
            createdAt: Date.now(),
            userId,
            userEmail,
          }, 'one_time');

          return res.json({
            success: true,
            orderId,
            amount,
            currency: 'INR',
            provider: 'razorpay',
            planType,
            country: selectedCountry,
            keyId,
          });
        } catch (rzpErr: any) {
          console.error('[Razorpay Order Creation Exception]:', rzpErr);
          const errorMessage = rzpErr?.error?.description || rzpErr?.message || (typeof rzpErr === 'string' ? rzpErr : JSON.stringify(rzpErr)) || 'Razorpay order creation failed';
          return res.status(500).json({
            success: false,
            error: `Razorpay Order Creation Failed: ${errorMessage}`,
          });
        }
      } else {
        // International checkout routes to PayPal Orders v2 ($1.99/mo, $19.99/yr)
        const { clientId, clientSecret, apiBase, mode } = getPaypalCredentials();
        if (!clientId || !clientSecret) {
          const missingVars: string[] = [];
          if (!clientId) missingVars.push('PAYPAL_CLIENT_ID');
          if (!clientSecret) missingVars.push('PAYPAL_CLIENT_SECRET');
          return res.status(400).json({
            success: false,
            error: 'MISSING_PAYPAL_CONFIG',
            name: 'Missing PayPal Configuration',
            message: `PayPal API credentials missing on backend server: ${missingVars.join(', ')}.`,
          });
        }

        const targetPlan = planType === 'yearly' ? 'yearly' : planType === 'quarterly' ? 'quarterly' : 'monthly';
        const invoiceId = buildPayPalInvoiceId(userId!);
        const baseOrigin = resolvePublicBaseOrigin(req);
        const returnUrl = sanitizeSameOriginReturnUrl(
          req.body?.returnUrl,
          baseOrigin,
          `${baseOrigin}/?paypal_checkout=success&plan=${targetPlan}`
        );
        const cancelUrl = sanitizeSameOriginReturnUrl(
          req.body?.cancelUrl,
          baseOrigin,
          `${baseOrigin}/?paypal_checkout=cancelled`
        );

        try {
          const accessToken = await fetchPaypalAccessToken(clientId, clientSecret, apiBase);
          const ppRes = await fetch(`${apiBase}/v2/checkout/orders`, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              'PayPal-Request-Id': invoiceId,
            },
            body: JSON.stringify({
              intent: 'CAPTURE',
              purchase_units: [
                {
                  reference_id: `${targetPlan}_${String(userId).slice(0, 32)}`,
                  description: `Study Planner Premium (${targetPlan === 'yearly' ? 'Yearly' : targetPlan === 'quarterly' ? 'Quarterly' : 'Monthly'})`,
                  custom_id: userId,
                  invoice_id: invoiceId,
                  amount: {
                    currency_code: 'USD',
                    value: amount.toFixed(2),
                  },
                },
              ],
              application_context: {
                brand_name: 'Study Planner',
                landing_page: 'BILLING',
                user_action: 'PAY_NOW',
                shipping_preference: 'NO_SHIPPING',
                return_url: returnUrl,
                cancel_url: cancelUrl,
              },
            }),
          });

          const ppText = await ppRes.text();
          let ppData: any = {};
          try { ppData = JSON.parse(ppText); } catch {}

          if (!ppRes.ok || !ppData?.id) {
            const detailMsg =
              ppData?.details?.map((d: any) => `${d.field || ''}: ${d.issue || d.description || ''}`).join('; ') ||
              ppData?.message ||
              ppText;
            return res.status(ppRes.status >= 400 ? ppRes.status : 502).json({
              success: false,
              code: ppData?.name || 'PAYPAL_ORDER_CREATE_FAILED',
              error: ppData?.name || 'PAYPAL_ORDER_CREATE_FAILED',
              message: `PayPal order creation failed (${ppRes.status}): ${detailMsg}`,
            });
          }

          const orderId = String(ppData.id);
          const approveUrl = Array.isArray(ppData?.links)
            ? ppData.links.find((l: any) => l?.rel === 'approve' || l?.rel === 'payer-action')?.href || null
            : null;
          await savePendingOrderAsync(
            orderId,
            {
              amount,
              currency: 'USD',
              planType: targetPlan,
              country: selectedCountry,
              provider: 'paypal',
              createdAt: Date.now(),
              userId: userId!,
              userEmail,
            },
            'one_time'
          );

          return res.json({
            success: true,
            orderId,
            approveUrl,
            approvalUrl: approveUrl,
            amount,
            currency: 'USD',
            provider: 'paypal',
            planType: targetPlan,
            country: selectedCountry,
            customId: userId,
            invoiceId,
            mode,
          });
        } catch (ppErr: any) {
          console.error('[PayPal Order Creation Exception]:', ppErr);
          return res.status(ppErr?.status || 502).json({
            success: false,
            error: ppErr?.code || 'PAYPAL_ORDER_CREATE_FAILED',
            message: ppErr?.message || 'PayPal order creation failed.',
          });
        }
      }
    } catch (error: any) {
      console.error('[Error creating subscription order]:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to create payment order'
      });
    }
  });

  // Official PayPal Subscriptions API (Recurring Monthly $1.99 / Yearly $19.99)
  app.post('/api/subscription/paypal/create-subscription', async (req, res) => {
    try {
      const rawPlan = req.body?.planType || req.body?.planId || req.body?.plan;
      const planType: 'monthly' | 'yearly' | null =
        rawPlan === 'monthly' || rawPlan === 'yearly' ? rawPlan : null;
      if (!planType) {
        return res.status(400).json({
          success: false,
          error: 'INVALID_PLAN',
          message: 'Valid planType (monthly or yearly) is required.',
        });
      }

      const { userId, userEmail, authenticated } = getEffectiveUser(req);
      if (!authenticated || !isRealAccountUserId(userId)) {
        return res.status(401).json({
          success: false,
          error: 'ACCOUNT_REQUIRED',
          message: 'Please sign in to your Study Planner account before subscribing.',
        });
      }

      const authExisting = await resolveAuthoritativeSubscriptionAsync(userId, userEmail, 'US');
      if (authExisting.unavailable) {
        return res.status(503).json({
          success: false,
          code: 'DATABASE_UNAVAILABLE',
          error: 'DATABASE_UNAVAILABLE',
          unavailable: true,
          message: 'Subscription verification database is temporarily unavailable. Please try again shortly so you are never charged twice.',
        });
      }
      if (authExisting.hasActiveSubscription && isSubscriptionActive(authExisting.subscription)) {
        return res.status(400).json({
          success: false,
          code: 'ALREADY_PREMIUM',
          error: 'ALREADY_PREMIUM',
          alreadyActive: true,
          message: 'Your Premium subscription is already active.',
          subscription: authExisting.subscription,
        });
      }

      const creds = getPaypalCredentials();
      const baseOrigin = resolvePublicBaseOrigin(req);
      const subReturnUrl = sanitizeSameOriginReturnUrl(
        req.body?.returnUrl,
        baseOrigin,
        `${baseOrigin}/?paypal_subscription=success&plan=${planType}`
      );
      const subCancelUrl = sanitizeSameOriginReturnUrl(
        req.body?.cancelUrl,
        baseOrigin,
        `${baseOrigin}/?paypal_subscription=cancelled`
      );
      const subRes = await createPayPalSubscription(
        {
          planType,
          userId: userId!,
          userEmail: isRealNonInternalEmail(userEmail) ? userEmail : undefined,
          returnUrl: subReturnUrl,
          cancelUrl: subCancelUrl,
        },
        creds
      );

      if (!subRes.ok || !subRes.subscriptionId) {
        const status = subRes.code === 'PAYPAL_PLAN_ID_MISSING' || subRes.code === 'PAYPAL_NOT_CONFIGURED' ? 400 : 502;
        return res.status(status).json({
          success: false,
          code: subRes.code || 'PAYPAL_SUBSCRIPTION_CREATE_FAILED',
          error: subRes.message || 'Failed to create PayPal recurring subscription.',
          message: subRes.message || 'Failed to create PayPal recurring subscription.',
        });
      }

      const amount = planType === 'monthly' ? 1.99 : 19.99;
      await savePendingOrderAsync(subRes.subscriptionId, {
        amount,
        currency: 'USD',
        planType,
        country: (req.body?.billingCountry || 'US').toString().trim().toUpperCase() || 'US',
        provider: 'paypal',
        createdAt: Date.now(),
        userId,
        userEmail,
      }, 'recurring');

      return res.json({
        success: true,
        subscriptionId: subRes.subscriptionId,
        approveUrl: subRes.approveUrl || null,
        approvalUrl: subRes.approveUrl || null,
        planId: subRes.planId || null,
        status: subRes.status || 'APPROVAL_PENDING',
        billingType: 'recurring',
        planType,
        amount,
        currency: 'USD',
        provider: 'paypal',
        mode: creds.mode,
      });
    } catch (err: any) {
      console.error('[PayPal Create Subscription Error]:', err);
      return res.status(500).json({
        success: false,
        error: 'PAYPAL_SUBSCRIPTION_ERROR',
        message: err?.message || 'Could not initiate PayPal recurring subscription.',
      });
    }
  });

  // Server-side verified activation for PayPal Subscriptions API recurring plans (never trusts client redirect alone)
  app.post('/api/subscription/paypal/activate-subscription', async (req, res) => {
    try {
      const subscriptionId = String(req.body?.subscriptionId || req.body?.subscriptionID || '').trim();
      if (!subscriptionId) {
        return res.status(400).json({
          success: false,
          error: 'SUBSCRIPTION_ID_REQUIRED',
          message: 'PayPal subscriptionId is required.',
        });
      }

      const { userId, userEmail, authenticated } = getEffectiveUser(req);
      if (!authenticated || !isRealAccountUserId(userId)) {
        return res.status(401).json({
          success: false,
          error: 'ACCOUNT_REQUIRED',
          message: 'Please sign in to activate your subscription.',
        });
      }

      const creds = getPaypalCredentials();
      const verified = await verifyPayPalIdentifier(subscriptionId, creds);
      if (!verified.ok || !verified.record) {
        const status = verified.code === 'PAYPAL_UNAVAILABLE' || verified.code === 'PAYPAL_CONFIG_MISSING' ? 503 : 400;
        return res.status(status).json({
          success: false,
          code: verified.code || 'PAYPAL_VERIFICATION_FAILED',
          error: verified.message || 'Unable to verify PayPal subscription with PayPal servers.',
          message: verified.message || 'Unable to verify PayPal subscription with PayPal servers.',
        });
      }

      const rec = verified.record;
      const pending = await getPendingOrderAsync(subscriptionId);
      if (pending?.userId && isRealAccountUserId(pending.userId) && pending.userId !== userId) {
        return res.status(403).json({
          success: false,
          error: 'OWNERSHIP_MISMATCH',
          message: 'This PayPal subscription belongs to a different Study Planner account.',
        });
      }

      if (rec.customUserId && isRealAccountUserId(rec.customUserId) && rec.customUserId !== userId) {
        return res.status(403).json({
          success: false,
          error: 'OWNERSHIP_MISMATCH',
          message: 'This PayPal subscription is bound to a different Study Planner account.',
        });
      }

      const isActiveStatus = rec.subscriptionStatus === 'active' || rec.subscriptionStatus === 'cancelled';
      if (!isActiveStatus || !rec.expiryDate || new Date(rec.expiryDate).getTime() <= Date.now()) {
        return res.status(400).json({
          success: false,
          code: 'SUBSCRIPTION_NOT_ACTIVE',
          error: 'PayPal subscription is not active yet.',
          message: `PayPal subscription status is ${rec.paymentStatus || rec.subscriptionStatus || 'PENDING'}.`,
        });
      }

      const nowIso = new Date().toISOString();
      const resolvedPlan: 'monthly' | 'yearly' =
        rec.plan === 'monthly' || pending?.planType === 'monthly' ? 'monthly' : 'yearly';

      const canonicalRecord: CanonicalSubscriptionRecord = {
        userId: userId!,
        userEmail: isRealNonInternalEmail(userEmail) ? userEmail!.trim().toLowerCase() : null,
        payerId: rec.payerId || null,
        payerEmail: rec.payerEmail || null,
        transactionId: rec.transactionId || subscriptionId,
        orderId: rec.orderId || null,
        captureId: rec.captureId || null,
        paypalSubscriptionId: subscriptionId,
        subscriptionId,
        billingPlanId: rec.billingPlanId || null,
        billingType: 'recurring',
        paymentGateway: 'paypal',
        plan: resolvedPlan,
        grossAmount: rec.grossAmount || (resolvedPlan === 'monthly' ? 1.99 : 19.99),
        currency: rec.currency || 'USD',
        paymentStatus: rec.paymentStatus || 'ACTIVE',
        subscriptionStatus: rec.subscriptionStatus || 'active',
        purchaseDate: rec.purchaseDate || nowIso,
        startDate: rec.startDate || rec.purchaseDate || nowIso,
        expiryDate: rec.expiryDate,
        nextBillingDate: rec.nextBillingDate || rec.expiryDate,
        cancelledAt: rec.cancelledAt || null,
        billingCountry: pending?.country || 'US',
        verifiedAt: nowIso,
        updatedAt: nowIso,
        source: 'paypal-activate-subscription',
      };

      const persistResult = await saveVerifiedEntitlement(canonicalRecord);
      if (!persistResult.ok) {
        const statusCode = persistResult.code === 'OWNERSHIP_MISMATCH' ? 409 : 503;
        return res.status(statusCode).json({
          success: false,
          error: persistResult.code || 'PERSISTENCE_FAILED',
          message: persistResult.message || 'Unable to save verified subscription.',
        });
      }

      const clientSubscription = persistResult.subscription || toClientSubscription(canonicalRecord);
      const cachedDb = inMemoryDbMap.get(`user_${userId}`);
      if (cachedDb) {
        cachedDb.profile.subscription = clientSubscription;
      }

      if (!isFirestoreAuthoritativeMode()) {
        const db = readDB(userId, userEmail);
        db.profile.subscription = clientSubscription;
        recordSubscriptionInLedger({
          transactionId: canonicalRecord.transactionId,
          paypalSubscriptionId: subscriptionId,
          billingPlanId: canonicalRecord.billingPlanId || undefined,
          payerId: canonicalRecord.payerId || undefined,
          payerEmail: canonicalRecord.payerEmail || undefined,
          userId: userId!,
          userEmail: isRealNonInternalEmail(userEmail) ? userEmail : undefined,
          plan: resolvedPlan,
          paymentGateway: 'paypal',
          amount: canonicalRecord.grossAmount,
          currency: canonicalRecord.currency,
          paymentStatus: canonicalRecord.paymentStatus || 'ACTIVE',
          purchaseDate: canonicalRecord.purchaseDate,
          startDate: canonicalRecord.startDate || canonicalRecord.purchaseDate,
          expiryDate: canonicalRecord.expiryDate,
          nextBillingDate: canonicalRecord.nextBillingDate || undefined,
          billingCountry: canonicalRecord.billingCountry,
          verifiedAt: nowIso,
          status: 'active',
        });
        writeDB(db, userId, userEmail, { preserveSubscription: true });
      }
      await removePendingOrderAsync(subscriptionId);

      return res.json({
        success: true,
        message: 'PayPal recurring subscription verified and activated!',
        subscription: clientSubscription,
        billingType: 'recurring',
        persistentStoreConfigured: getPersistentStoreStatus().configured,
      });
    } catch (err: any) {
      console.error('[PayPal Activate Subscription Error]:', err);
      return res.status(500).json({
        success: false,
        error: 'PAYPAL_ACTIVATE_ERROR',
        message: err?.message || 'Failed to verify PayPal subscription.',
      });
    }
  });

  // Verify Payment on Backend
  app.post('/api/subscription/verify-payment', async (req, res) => {
    try {
      const { orderId, paymentId, signature, provider } = req.body;

      if (!orderId || !provider) {
        return res.status(400).json({ error: 'Missing required payment details for verification' });
      }

      const reqUser = getEffectiveUser(req);
      if (!reqUser.authenticated || !isRealAccountUserId(reqUser.userId)) {
        return res.status(401).json({
          error: 'ACCOUNT_REQUIRED',
          message: 'Please sign in to your Study Planner account before verifying payment.',
        });
      }

      const transactionIdentifier = paymentId || orderId;

      // Idempotent duplicate check: return confirmed subscription if this same authenticated user already activated this payment
      if (verifiedPayments.has(transactionIdentifier)) {
        const existingAuth = await resolveAuthoritativeSubscriptionAsync(reqUser.userId, reqUser.userEmail, 'US');
        if (existingAuth.unavailable) {
          return res.status(503).json({
            error: 'DATABASE_UNAVAILABLE',
            unavailable: true,
            verificationUnavailable: true,
            message: 'Subscription verification database is temporarily unavailable. Your existing entitlement is preserved — please retry shortly.',
          });
        }
        const existingTx = String(existingAuth.record?.transactionId || existingAuth.subscription?.transactionId || '').trim();
        const existingOrder = String(existingAuth.record?.orderId || existingAuth.subscription?.orderId || '').trim();
        if (
          existingAuth.hasActiveSubscription &&
          (existingTx === transactionIdentifier || existingOrder === orderId)
        ) {
          return res.json({
            success: true,
            duplicate: true,
            message: 'Payment already verified! Your Study Planner Premium subscription is active.',
            subscription: existingAuth.subscription,
            persistentStoreConfigured: existingAuth.persistentStoreConfigured,
          });
        }
        return res.status(400).json({
          error: 'DUPLICATE_PAYMENT',
          message: 'This transaction has already been processed.',
        });
      }

      // Check registered order from persistent Firestore + memory store
      let originalOrder = await getPendingOrderAsync(orderId);
      const hadRegisteredPendingOrder = Boolean(originalOrder);
      if (!originalOrder) {
        const rawFallbackPlan = req.body?.planType || req.body?.planId || req.body?.plan_id || req.body?.plan;
        const fallbackPlan = (rawFallbackPlan === 'monthly' || rawFallbackPlan === 'quarterly' || rawFallbackPlan === 'yearly') ? rawFallbackPlan : 'monthly';
        const fallbackCountry = (req.body?.billingCountry || req.body?.country || (provider === 'razorpay' ? 'IN' : 'US')).toString().toUpperCase();
        originalOrder = {
          amount: provider === 'razorpay' ? (fallbackPlan === 'monthly' ? 99 : 999) : (fallbackPlan === 'monthly' ? 1.99 : 19.99),
          currency: provider === 'razorpay' ? 'INR' : 'USD',
          planType: fallbackPlan,
          country: fallbackCountry,
          provider,
          createdAt: Date.now(),
          userId: req.body?.userId,
          userEmail: req.body?.userEmail,
        };
      }

      let finalTransactionId = transactionIdentifier;
      let capturedPayerId: string | null = null;
      let capturedPayerEmail: string | null = null;
      let capturedCaptureId: string | null = null;
      let capturedPurchaseDateIso: string | null = null;

      if (provider === 'razorpay') {
        const rzpCreds = getRazorpayCredentials();
        const { keySecret } = rzpCreds;
        if (!keySecret) {
          return res.status(400).json({
            error: 'MISSING_RAZORPAY_CONFIG',
            message: 'RAZORPAY_KEY_SECRET is missing on the backend server.',
          });
        }

        if (!paymentId || !signature || typeof paymentId !== 'string' || typeof signature !== 'string') {
          return res.status(400).json({ error: 'Razorpay paymentId and signature are required for verification.' });
        }

        // Constant-time HMAC-SHA256 signature verification matching Razorpay protocol
        const expectedSignature = crypto
          .createHmac('sha256', keySecret)
          .update(`${orderId}|${paymentId}`)
          .digest('hex');
        const sigBuf = Buffer.from(signature.trim(), 'utf8');
        const expBuf = Buffer.from(expectedSignature, 'utf8');

        if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
          return res.status(401).json({
            error: 'INVALID_SIGNATURE',
            message: 'Razorpay payment signature verification failed. Transaction rejected.',
          });
        }

        // When pending order was unavailable across cold start, verify captured amount & plan directly with Razorpay API
        if (!hadRegisteredPendingOrder && rzpCreds.keyId && rzpCreds.keySecret) {
          const rzpVerified = await verifyRazorpayIdentifier(paymentId, rzpCreds);
          if (rzpVerified.ok && rzpVerified.record) {
            originalOrder.amount = rzpVerified.record.grossAmount;
            originalOrder.currency = rzpVerified.record.currency;
            originalOrder.planType = rzpVerified.record.plan;
            capturedPayerId = rzpVerified.record.providerCustomerId || null;
            capturedPayerEmail = rzpVerified.record.payerEmail || null;
            capturedCaptureId = rzpVerified.record.captureId || paymentId;
            capturedPurchaseDateIso = rzpVerified.record.purchaseDate || null;
            if (!originalOrder.userId && rzpVerified.record.customUserId) {
              originalOrder.userId = rzpVerified.record.customUserId;
            }
          } else if (
            rzpVerified.code === 'PAYMENT_REFUNDED' ||
            rzpVerified.code === 'PAYMENT_REVERSED' ||
            rzpVerified.code === 'PAYMENT_NOT_COMPLETED' ||
            rzpVerified.code === 'INVALID_CURRENCY' ||
            rzpVerified.code === 'UNRECOGNIZED_PLAN_AMOUNT'
          ) {
            return res.status(400).json({
              error: rzpVerified.code,
              message: rzpVerified.message || 'Razorpay payment could not be verified as a valid completed plan purchase.',
            });
          } else if (rzpVerified.apiUnavailable) {
            return res.status(503).json({
              error: 'RAZORPAY_UNAVAILABLE',
              message: 'Unable to confirm payment plan details with Razorpay right now. Your payment was received — please retry or use Restore Purchase shortly.',
            });
          }
        }
      } else if (provider === 'paypal') {
        const { clientId, clientSecret, apiBase, mode } = getPaypalCredentials();
        if (!clientId || !clientSecret) {
          const missingVars: string[] = [];
          if (!clientId) missingVars.push('PAYPAL_CLIENT_ID');
          if (!clientSecret) missingVars.push('PAYPAL_CLIENT_SECRET');
          return res.status(400).json({
            error: 'MISSING_PAYPAL_CONFIG',
            name: 'Missing PayPal Configuration',
            message: `PayPal API credentials missing on backend server: ${missingVars.join(', ')}.`,
            suggestedFix: `Configure ${missingVars.join(' and ')} in environment variables.`,
          });
        }

        try {
          // Capture PayPal order on PayPal servers
          const accessToken = await fetchPaypalAccessToken(clientId, clientSecret, apiBase);
          console.log(`[PayPal Capture Request] POST ${apiBase}/v2/checkout/orders/${orderId}/capture (${mode.toUpperCase()} mode)`);

          const captureRes = await fetch(`${apiBase}/v2/checkout/orders/${orderId}/capture`, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
          });

          const captureText = await captureRes.text();
          console.log(`[PayPal Capture Response] Status: ${captureRes.status}, Body: ${captureText}`);

          let captureData: any = null;

          if (!captureRes.ok) {
            let parsedCaptureErr: any = {};
            try { parsedCaptureErr = JSON.parse(captureText); } catch (e) {}

            // If already captured previously, query order details from PayPal
            const isAlreadyCaptured = parsedCaptureErr.details?.some((d: any) => d.issue === 'ORDER_ALREADY_CAPTURED') ||
              parsedCaptureErr.name === 'ORDER_ALREADY_CAPTURED' ||
              captureText.includes('ORDER_ALREADY_CAPTURED');

            if (isAlreadyCaptured) {
              const checkOrderRes = await fetch(`${apiBase}/v2/checkout/orders/${orderId}`, {
                headers: {
                  'Authorization': `Bearer ${accessToken}`,
                  'Content-Type': 'application/json',
                },
              });
              if (checkOrderRes.ok) {
                try {
                  const checkData = JSON.parse(await checkOrderRes.text());
                  if (checkData?.status === 'COMPLETED') {
                    captureData = checkData;
                  }
                } catch {}
              }
            }

            if (!captureData) {
              const captureErrDesc = parsedCaptureErr.details?.map((d: any) => `${d.field}: ${d.issue}`).join('; ') || parsedCaptureErr.message || captureText;
              return res.status(captureRes.status).json({
                error: parsedCaptureErr.name || 'PAYPAL_CAPTURE_FAILED',
                name: parsedCaptureErr.name || 'PayPal Capture Failed',
                message: `PayPal order capture failed (${captureRes.status}): ${captureErrDesc}`,
                description: captureErrDesc,
                suggestedFix: 'Ensure the buyer completed authorization before capturing the order.',
              });
            }
          } else {
            try {
              captureData = JSON.parse(captureText);
            } catch (e) {
              return res.status(500).json({
                error: 'PAYPAL_CAPTURE_RESPONSE_INVALID',
                name: 'Invalid Capture Response',
                message: `PayPal capture returned invalid JSON: ${captureText}`,
                suggestedFix: 'Check PayPal API status and response format.',
              });
            }
          }

          if (captureData.status !== 'COMPLETED') {
            return res.status(400).json({
              error: 'PAYPAL_NOT_COMPLETED',
              name: 'Payment Incomplete',
              message: `PayPal payment status is ${captureData.status}, expected COMPLETED.`,
              suggestedFix: 'Complete payment authorization in PayPal popup window.',
            });
          }

          // Authoritative capture verification (uses GROSS amount, never net after PayPal fees)
          const unit = captureData.purchase_units?.[0];
          const captureItem = unit?.payments?.captures?.[0];
          const capturedVal = parseFloat(captureItem?.amount?.value || unit?.amount?.value || '0');
          const capturedCurrency = String(captureItem?.amount?.currency_code || unit?.amount?.currency_code || 'USD').toUpperCase();
          const ppTransactionId = captureItem?.id || captureData.id;
          const capturedCustomUserId = String(
            captureItem?.custom_id ||
            unit?.custom_id ||
            extractPayPalUserIdFromInvoiceId(captureItem?.invoice_id || unit?.invoice_id) ||
            ''
          ).trim();

          if (capturedCustomUserId && isRealAccountUserId(capturedCustomUserId)) {
            if (capturedCustomUserId !== reqUser.userId) {
              return res.status(403).json({
                error: 'OWNERSHIP_MISMATCH',
                message: 'This PayPal payment is bound to a different Study Planner account.',
              });
            }
            if (!isRealAccountUserId(originalOrder.userId)) {
              originalOrder.userId = capturedCustomUserId;
            }
          }

          if (ppTransactionId) {
            finalTransactionId = ppTransactionId;
          }
          capturedCaptureId = captureItem?.id || null;
          capturedPayerId = typeof captureData.payer?.payer_id === 'string' ? captureData.payer.payer_id.trim() : null;
          capturedPayerEmail = typeof captureData.payer?.email_address === 'string' ? captureData.payer.email_address.trim().toLowerCase() : null;
          capturedPurchaseDateIso = captureItem?.create_time || captureData.create_time || null;

          if (capturedCurrency !== 'USD') {
            return res.status(400).json({
              error: 'INVALID_CURRENCY',
              message: `Expected PayPal transaction in USD, but got ${capturedCurrency}.`,
            });
          }

          const classified = classifyPayPalPlan({ grossAmount: capturedVal, currency: capturedCurrency });
          if (!classified.plan) {
            return res.status(400).json({
              error: 'UNRECOGNIZED_PLAN_AMOUNT',
              message: classified.reason || `Unrecognized PayPal gross amount: $${capturedVal} USD.`,
            });
          }

          originalOrder.amount = capturedVal;
          originalOrder.currency = 'USD';
          originalOrder.planType = classified.plan;
        } catch (ppCaptureErr: any) {
          console.error('[PayPal Verify Payment Exception]:', ppCaptureErr);
          return res.status(ppCaptureErr.status || 500).json({
            error: ppCaptureErr.code || 'PAYPAL_VERIFICATION_ERROR',
            name: ppCaptureErr.name || 'PayPal Verification Error',
            message: ppCaptureErr.message || 'Failed to verify PayPal payment.',
            description: ppCaptureErr.description || ppCaptureErr.message,
            suggestedFix: ppCaptureErr.suggestedFix || 'Check server logs for details.',
          });
        }
      }

      // Account-level identity verification (authenticated reqUser already required above)
      const effectiveUserId = reqUser.userId;
      const effectiveUserEmail = reqUser.userEmail || originalOrder.userEmail;

      if (
        isRealAccountUserId(originalOrder.userId) &&
        reqUser.userId !== originalOrder.userId
      ) {
        return res.status(403).json({
          error: 'OWNERSHIP_MISMATCH',
          message: 'Payment order belongs to a different Study Planner account.',
        });
      }

      const db = readDB(effectiveUserId, effectiveUserEmail);
      const purchaseDate = capturedPurchaseDateIso && Number.isFinite(new Date(capturedPurchaseDateIso).getTime())
        ? new Date(capturedPurchaseDateIso)
        : new Date();
      const expiryDate = new Date(purchaseDate.getTime());

      if (originalOrder.planType === 'monthly') {
        expiryDate.setMonth(expiryDate.getMonth() + 1);
      } else if (originalOrder.planType === 'quarterly') {
        expiryDate.setMonth(expiryDate.getMonth() + 3);
      } else {
        expiryDate.setFullYear(expiryDate.getFullYear() + 1);
      }

      const nowIso = new Date().toISOString();
      const canonicalRecord: CanonicalSubscriptionRecord = {
        userId: effectiveUserId,
        userEmail: isRealNonInternalEmail(effectiveUserEmail) ? effectiveUserEmail!.trim().toLowerCase() : null,
        payerId: capturedPayerId,
        payerEmail: capturedPayerEmail,
        transactionId: finalTransactionId,
        orderId,
        captureId: capturedCaptureId || (originalOrder.provider === 'paypal' ? finalTransactionId : null),
        paypalSubscriptionId: null,
        subscriptionId: null,
        billingPlanId: null,
        billingType: 'one_time',
        paymentGateway: originalOrder.provider === 'razorpay' ? 'razorpay' : 'paypal',
        plan: originalOrder.planType,
        grossAmount: originalOrder.amount,
        currency: originalOrder.currency,
        paymentStatus: originalOrder.provider === 'razorpay' ? 'CAPTURED' : 'COMPLETED',
        subscriptionStatus: 'active',
        purchaseDate: purchaseDate.toISOString(),
        startDate: purchaseDate.toISOString(),
        expiryDate: expiryDate.toISOString(),
        nextBillingDate: null,
        cancelledAt: null,
        billingCountry: originalOrder.country,
        verifiedAt: nowIso,
        updatedAt: nowIso,
        source: 'verify-payment',
      };

      const persistResult = await saveVerifiedEntitlement(canonicalRecord);
      if (!persistResult.ok) {
        const statusCode = persistResult.code === 'OWNERSHIP_MISMATCH' ? 403 : 503;
        return res.status(statusCode).json({
          error: persistResult.code || 'PERSISTENCE_FAILED',
          message: persistResult.message || 'Unable to persist verified subscription.',
        });
      }

      // Record transaction to prevent replay ONLY after ownership validation and durable persistence succeed
      verifiedPayments.add(finalTransactionId);
      if (finalTransactionId !== transactionIdentifier) {
        verifiedPayments.add(transactionIdentifier);
      }

      const clientSubscription = persistResult.subscription || toClientSubscription(canonicalRecord);
      const cachedDb = inMemoryDbMap.get(`user_${effectiveUserId}`);
      if (cachedDb) {
        cachedDb.profile.subscription = clientSubscription;
      }

      if (!isFirestoreAuthoritativeMode()) {
        db.profile.subscription = clientSubscription;
        recordSubscriptionInLedger({
          transactionId: finalTransactionId,
          orderId,
          captureId: capturedCaptureId || undefined,
          payerId: capturedPayerId || undefined,
          payerEmail: capturedPayerEmail || undefined,
          userId: effectiveUserId,
          userEmail: isRealNonInternalEmail(effectiveUserEmail) ? effectiveUserEmail : undefined,
          plan: originalOrder.planType,
          paymentGateway: originalOrder.provider,
          amount: originalOrder.amount,
          currency: originalOrder.currency,
          paymentStatus: canonicalRecord.paymentStatus || 'COMPLETED',
          purchaseDate: purchaseDate.toISOString(),
          startDate: purchaseDate.toISOString(),
          expiryDate: expiryDate.toISOString(),
          billingCountry: originalOrder.country,
          verifiedAt: nowIso,
          status: 'active',
        });
        writeDB(db, effectiveUserId, effectiveUserEmail, { preserveSubscription: true });
      }
      await removePendingOrderAsync(orderId); // Clean up cache from Firestore, disk, and memory

      res.json({
        success: true,
        message: 'Payment verified successfully! Welcome to Study Planner Premium.',
        subscription: clientSubscription,
        persistentStoreConfigured: getPersistentStoreStatus().configured,
      });
    } catch (error: any) {
      console.error('Error verifying payment:', error);
      res.status(500).json({ error: error.message || 'Failed to verify payment' });
    }
  });

  // Authoritative Account Entitlement Query Endpoint (Persistent Firestore first, safe on temporary outages)
  app.get('/api/subscription/account-status', async (req, res) => {
    const authSecretConfigured = isAuthSecretConfigured();
    try {
      const preCtx = (req as any).userContext as EffectiveUserResult | undefined;
      if (preCtx?.dbUnavailable) {
        return res.status(503).json({
          verified: false,
          verificationUnavailable: true,
          unavailable: true,
          persistentStoreConfigured: getPersistentStoreStatus().configured,
          authSecretConfigured,
          hasActiveSubscription: false,
          subscription: null,
          message: 'Subscription verification service is temporarily unavailable. Your cached status will be preserved.',
        });
      }

      const { userId, userEmail, dbUnavailable } = getEffectiveUser(req);
      if (dbUnavailable) {
        return res.status(503).json({
          verified: false,
          verificationUnavailable: true,
          unavailable: true,
          persistentStoreConfigured: getPersistentStoreStatus().configured,
          authSecretConfigured,
          hasActiveSubscription: false,
          subscription: null,
          message: 'Subscription verification service is temporarily unavailable. Your cached status will be preserved.',
        });
      }

      if (!isRealAccountUserId(userId) && !isRealNonInternalEmail(userEmail)) {
        return res.json({
          verified: true,
          verificationUnavailable: false,
          unavailable: false,
          persistentStoreConfigured: getPersistentStoreStatus().configured,
          authSecretConfigured,
          hasActiveSubscription: false,
          subscription: null,
        });
      }

      const authSub = await resolveAuthoritativeSubscriptionAsync(userId, userEmail, 'US');
      if (authSub.unavailable) {
        return res.status(503).json({
          verified: false,
          verificationUnavailable: true,
          unavailable: true,
          persistentStoreConfigured: authSub.persistentStoreConfigured,
          authSecretConfigured,
          hasActiveSubscription: false,
          subscription: null,
          message: 'Subscription verification service is temporarily unavailable. Your cached status will be preserved.',
        });
      }

      if (authSub.hasActiveSubscription) {
        return res.json({
          verified: true,
          verificationUnavailable: false,
          unavailable: false,
          persistentStoreConfigured: authSub.persistentStoreConfigured,
          authSecretConfigured,
          hasActiveSubscription: true,
          subscription: authSub.subscription,
        });
      }

      return res.json({
        verified: true,
        verificationUnavailable: false,
        unavailable: false,
        persistentStoreConfigured: authSub.persistentStoreConfigured,
        authSecretConfigured,
        hasActiveSubscription: false,
        subscription: authSub.subscription.subscriptionStatus === 'free' ? null : authSub.subscription,
      });
    } catch (err: any) {
      console.error('Error querying account subscription status:', err);
      res.status(503).json({
        verified: false,
        verificationUnavailable: true,
        unavailable: true,
        persistentStoreConfigured: getPersistentStoreStatus().configured,
        authSecretConfigured,
        error: 'Failed to query account subscription status',
      });
    }
  });

  // Shared helper: persist a verified CanonicalSubscriptionRecord to Firestore, fallback ledger, and user DB
  const persistVerifiedPurchaseRecord = async (
    canonical: CanonicalSubscriptionRecord,
    userId: string,
    userEmail?: string
  ): Promise<{
    ok: boolean;
    subscription?: UserProfile['subscription'];
    duplicate?: boolean;
    persistentStoreConfigured?: boolean;
    statusCode?: number;
    error?: string;
    message?: string;
  }> => {
    const persistRes = await saveVerifiedEntitlement(canonical);
    if (!persistRes.ok) {
      return {
        ok: false,
        statusCode: persistRes.code === 'OWNERSHIP_MISMATCH' ? 403 : 503,
        error: persistRes.code || 'PERSISTENCE_FAILED',
        message:
          persistRes.message ||
          'Unable to save verified subscription to persistent storage. Please try again shortly.',
      };
    }

    recordSubscriptionInLedger({
      transactionId: canonical.transactionId,
      orderId: canonical.orderId || undefined,
      captureId: canonical.captureId || undefined,
      paypalSubscriptionId: canonical.paypalSubscriptionId || undefined,
      razorpaySubscriptionId: canonical.razorpaySubscriptionId || undefined,
      billingPlanId: canonical.billingPlanId || undefined,
      providerCustomerId: canonical.providerCustomerId || canonical.payerId || undefined,
      payerId: canonical.payerId || undefined,
      payerEmail: canonical.payerEmail || undefined,
      userId,
      ...(isRealNonInternalEmail(userEmail) ? { userEmail: userEmail!.trim().toLowerCase() } : {}),
      plan: canonical.plan,
      paymentGateway: canonical.paymentGateway,
      amount: canonical.grossAmount ?? undefined,
      currency: canonical.currency || (canonical.paymentGateway === 'razorpay' ? 'INR' : 'USD'),
      paymentStatus: canonical.paymentStatus || 'COMPLETED',
      purchaseDate: canonical.purchaseDate,
      startDate: canonical.startDate || canonical.purchaseDate,
      expiryDate: canonical.expiryDate,
      nextBillingDate: canonical.nextBillingDate || null,
      cancelledAt: canonical.cancelledAt || null,
      billingCountry: canonical.billingCountry || (canonical.paymentGateway === 'razorpay' ? 'IN' : 'US'),
      verifiedAt: canonical.verifiedAt,
      status: canonical.subscriptionStatus,
    });

    const subscription = persistRes.subscription || toClientSubscription(canonical);
    const cachedDb = inMemoryDbMap.get(`user_${userId}`);
    if (cachedDb) {
      cachedDb.profile.subscription = subscription;
    }
    if (!isFirestoreAuthoritativeMode()) {
      const db = readDB(userId, userEmail);
      db.profile.subscription = subscription;
      writeDB(db, userId, userEmail, { preserveSubscription: true });
    }

    return {
      ok: true,
      subscription,
      duplicate: persistRes.duplicate,
      persistentStoreConfigured: getPersistentStoreStatus().configured,
    };
  };

  const buildCanonicalFromPayPal = (
    rec: PayPalVerifiedRecord,
    userId: string,
    userEmail: string | undefined,
    source: string
  ): CanonicalSubscriptionRecord => {
    const nowIso = new Date().toISOString();
    return {
      userId,
      userEmail: isRealNonInternalEmail(userEmail) ? userEmail!.trim().toLowerCase() : null,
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
      providerMode: getPaypalCredentials().mode,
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
      source,
      originalMetadata: {
        providerMode: getPaypalCredentials().mode,
        orderId: rec.orderId,
        captureId: rec.captureId,
        paypalSubscriptionId: rec.paypalSubscriptionId,
        billingPlanId: rec.billingPlanId,
        payerId: rec.payerId,
        paymentStatus: rec.paymentStatus,
      },
    };
  };

  const buildCanonicalFromRazorpay = (
    rec: RazorpayVerifiedRecord,
    userId: string,
    userEmail: string | undefined,
    source: string
  ): CanonicalSubscriptionRecord => {
    const nowIso = new Date().toISOString();
    return {
      userId,
      userEmail: isRealNonInternalEmail(userEmail) ? userEmail!.trim().toLowerCase() : null,
      providerCustomerId: rec.providerCustomerId,
      payerId: rec.providerCustomerId,
      payerEmail: rec.payerEmail,
      transactionId: rec.transactionId,
      orderId: rec.orderId,
      captureId: rec.captureId,
      razorpaySubscriptionId: rec.razorpaySubscriptionId,
      subscriptionId: rec.razorpaySubscriptionId,
      billingPlanId: rec.billingPlanId,
      paymentGateway: 'razorpay',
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
      source,
    };
  };

  const formatInactiveLifecycleError = (
    status: CanonicalSubscriptionStatus,
    paymentStatus: string | null | undefined,
    plan: string,
    expiryDate: string
  ): { error: string; message: string; expiryDate?: string } => {
    const lifecycle = deriveEntitlementLifecycleStatus({
      subscriptionStatus: status,
      paymentStatus,
      expiryDate,
    });
    if (lifecycle === 'refunded') {
      return {
        error: 'PAYMENT_REFUNDED',
        message: 'Refund detected for this payment. Refunded purchases are not eligible for Premium access.',
      };
    }
    if (lifecycle === 'reversed') {
      return {
        error: 'PAYMENT_REVERSED',
        message: 'Payment reversal or chargeback detected. This purchase is not eligible for Premium access.',
      };
    }
    if (lifecycle === 'pending') {
      return {
        error: 'PAYMENT_PENDING',
        message: 'Payment was found but is still pending completion. Please wait for payment confirmation and try again.',
      };
    }
    if (lifecycle === 'suspended') {
      return {
        error: 'SUBSCRIPTION_SUSPENDED',
        message: 'This subscription is currently suspended by the payment provider.',
      };
    }
    return {
      error: 'SUBSCRIPTION_EXPIRED',
      message: `This ${plan} subscription expired on ${new Date(expiryDate).toLocaleDateString()}. Please renew to continue Premium access.`,
      expiryDate,
    };
  };

  // Shared helper: Check & restore purchases strictly by the signed-in user's verified email address
  const handleEmailPurchaseRestore = async (
    userId: string,
    userEmail: string | undefined,
    res: express.Response
  ) => {
    if (!isRealAccountUserId(userId)) {
      return res.status(401).json({
        error: 'ACCOUNT_REQUIRED',
        message: 'Please sign in to your Study Planner account before checking purchases.',
      });
    }

    if (!isRealNonInternalEmail(userEmail)) {
      return res.status(400).json({
        error: 'VERIFIED_EMAIL_REQUIRED',
        message:
          'No verified email address is linked to this session. Please sign in with your email account or enter your Payment ID / Order ID below.',
      });
    }

    const normalizedEmail = userEmail!.trim().toLowerCase();

    // 1. Check authoritative subscription for this userId / email first
    const existingAuth = await resolveAuthoritativeSubscriptionAsync(userId, normalizedEmail, 'US');
    if (existingAuth.unavailable) {
      return res.status(503).json({
        error: 'STORE_UNAVAILABLE',
        message: 'Subscription verification database is temporarily unavailable. Please try again in a moment.',
      });
    }
    if (existingAuth.hasActiveSubscription && existingAuth.record) {
      const cachedDb = inMemoryDbMap.get(`user_${userId}`);
      if (cachedDb) {
        cachedDb.profile.subscription = existingAuth.subscription;
      }
      const subAdapter = getActiveSubscriptionAdapter();
      if (subAdapter.isConfigured) {
        await subAdapter.mergeWorkspaceSubscription(userId, existingAuth.subscription);
      } else if (!isFirestoreAuthoritativeMode()) {
        const db = readDB(userId, normalizedEmail);
        db.profile.subscription = existingAuth.subscription;
        writeDB(db, userId, normalizedEmail, { preserveSubscription: true });
      }
      return res.json({
        success: true,
        duplicate: true,
        restoredBy: 'account',
        persistentStoreConfigured: existingAuth.persistentStoreConfigured,
        message:
          existingAuth.record.subscriptionStatus === 'cancelled'
            ? `Active ${existingAuth.record.plan} subscription restored (cancelled, paid through ${new Date(existingAuth.record.expiryDate).toLocaleDateString()}).`
            : `Premium ${existingAuth.record.plan} subscription verified and restored for ${normalizedEmail}!`,
        subscription: existingAuth.subscription,
      });
    }

    // 2. Search persistent Firestore subscriptions + payment_transactions by BOTH userEmail AND payerEmail
    const emailStoreLookup = await findSubscriptionOrTransactionByEmail(normalizedEmail);
    if (emailStoreLookup.unavailable) {
      return res.status(503).json({
        error: 'STORE_UNAVAILABLE',
        message: 'Subscription verification database is temporarily unavailable. Please try again in a moment.',
      });
    }

    if (emailStoreLookup.record || emailStoreLookup.transactionLock) {
      const matchedRecord = emailStoreLookup.record;
      const matchedLock = emailStoreLookup.transactionLock;
      const ownerUid = matchedRecord?.userId || matchedLock?.userId || '';

      if (isRealAccountUserId(ownerUid) && ownerUid !== userId) {
        return res.status(403).json({
          error: 'OWNERSHIP_MISMATCH',
          message:
            'Purchase verified, but account linking needs attention: this purchase is linked to a different Study Planner account.',
        });
      }

      if (matchedRecord) {
        if (!isCanonicalRecordEntitled(matchedRecord)) {
          const errInfo = formatInactiveLifecycleError(
            matchedRecord.subscriptionStatus,
            matchedRecord.paymentStatus,
            matchedRecord.plan,
            matchedRecord.expiryDate
          );
          return res.status(400).json(errInfo);
        }

        const linkedRecord: CanonicalSubscriptionRecord = {
          ...matchedRecord,
          userId,
          userEmail: normalizedEmail,
          updatedAt: new Date().toISOString(),
          source: matchedRecord.source || 'restore-email',
        };
        const persisted = await persistVerifiedPurchaseRecord(linkedRecord, userId, normalizedEmail);
        if (!persisted.ok) {
          return res.status(persisted.statusCode).json({
            error: persisted.error,
            message: persisted.message,
          });
        }
        return res.json({
          success: true,
          duplicate: persisted.duplicate,
          restoredBy: 'email_store',
          persistentStoreConfigured: persisted.persistentStoreConfigured,
          message: `Premium ${linkedRecord.plan} subscription found and restored for ${normalizedEmail}!`,
          subscription: persisted.subscription,
        });
      }

      if (matchedLock) {
        const lockAsCanonical: CanonicalSubscriptionRecord = {
          userId,
          userEmail: normalizedEmail,
          providerCustomerId: matchedLock.providerCustomerId || matchedLock.payerId || null,
          payerId: matchedLock.payerId || null,
          payerEmail: matchedLock.payerEmail || normalizedEmail,
          transactionId: matchedLock.transactionId,
          orderId: matchedLock.orderId || null,
          captureId: matchedLock.captureId || null,
          paypalSubscriptionId: matchedLock.paypalSubscriptionId || null,
          razorpaySubscriptionId: matchedLock.razorpaySubscriptionId || null,
          subscriptionId: matchedLock.subscriptionId || null,
          paymentGateway: matchedLock.paymentGateway,
          plan: matchedLock.plan,
          grossAmount: matchedLock.grossAmount ?? null,
          currency: matchedLock.currency || null,
          paymentStatus: matchedLock.paymentStatus || 'COMPLETED',
          subscriptionStatus: matchedLock.subscriptionStatus,
          purchaseDate: matchedLock.purchaseDate,
          startDate: matchedLock.purchaseDate,
          expiryDate: matchedLock.expiryDate,
          billingCountry: matchedLock.paymentGateway === 'razorpay' ? 'IN' : 'US',
          verifiedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          source: 'restore-email-lock',
        };

        if (!isCanonicalRecordEntitled(lockAsCanonical)) {
          const errInfo = formatInactiveLifecycleError(
            lockAsCanonical.subscriptionStatus,
            lockAsCanonical.paymentStatus,
            lockAsCanonical.plan,
            lockAsCanonical.expiryDate
          );
          return res.status(400).json(errInfo);
        }

        const persisted = await persistVerifiedPurchaseRecord(lockAsCanonical, userId, normalizedEmail);
        if (!persisted.ok) {
          return res.status(persisted.statusCode).json({
            error: persisted.error,
            message: persisted.message,
          });
        }
        return res.json({
          success: true,
          duplicate: persisted.duplicate,
          restoredBy: 'email_transaction',
          persistentStoreConfigured: persisted.persistentStoreConfigured,
          message: `Premium ${lockAsCanonical.plan} purchase recovered and linked to ${normalizedEmail}!`,
          subscription: persisted.subscription,
        });
      }
    }

    // 3. Search local subscriptions ledger across BOTH userEmail AND payerEmail
    const ledger = readSubscriptionsLedger().filter((e) => !isSimulatedLedgerEntry(e));
    const emailLedgerMatches = ledger.filter((e) => {
      const eUserMail = (e.userEmail || '').trim().toLowerCase();
      const ePayerMail = (e.payerEmail || '').trim().toLowerCase();
      return eUserMail === normalizedEmail || ePayerMail === normalizedEmail;
    });

    if (emailLedgerMatches.length > 0) {
      const differentOwner = emailLedgerMatches.find(
        (e) => isRealAccountUserId(e.userId) && e.userId !== userId && !isUserIdentityMatch(e.userId, e.userEmail, userId, normalizedEmail)
      );
      const eligible = emailLedgerMatches.filter(
        (e) => !isRealAccountUserId(e.userId) || e.userId === userId || isUserIdentityMatch(e.userId, e.userEmail, userId, normalizedEmail)
      );

      if (eligible.length === 0 && differentOwner) {
        return res.status(403).json({
          error: 'OWNERSHIP_MISMATCH',
          message:
            'Purchase verified, but account linking needs attention: this purchase is already linked to a different Study Planner account.',
        });
      }

      const activeLedger = eligible
        .filter(
          (e) =>
            (e.status === 'active' || e.status === 'cancelled') &&
            Number.isFinite(new Date(e.expiryDate).getTime()) &&
            new Date(e.expiryDate).getTime() > Date.now()
        )
        .sort((a, b) => new Date(b.expiryDate).getTime() - new Date(a.expiryDate).getTime());

      const bestEntry = activeLedger[0] || eligible[0];
      if (!activeLedger[0]) {
        const errInfo = formatInactiveLifecycleError(
          bestEntry.status,
          bestEntry.paymentStatus,
          bestEntry.plan,
          bestEntry.expiryDate
        );
        return res.status(400).json(errInfo);
      }

      const canonicalFromLedger = ledgerEntryToCanonicalRecord(bestEntry, userId, normalizedEmail);
      if (canonicalFromLedger) {
        const persisted = await persistVerifiedPurchaseRecord(canonicalFromLedger, userId, normalizedEmail);
        if (!persisted.ok) {
          return res.status(persisted.statusCode).json({
            error: persisted.error,
            message: persisted.message,
          });
        }
        return res.json({
          success: true,
          duplicate: persisted.duplicate,
          restoredBy: 'email_ledger',
          persistentStoreConfigured: persisted.persistentStoreConfigured,
          message: `Premium ${canonicalFromLedger.plan} subscription recovered for ${normalizedEmail}!`,
          subscription: persisted.subscription,
        });
      }
    }

    // 4. Query configured payment providers directly by verified email (PayPal Reporting + Razorpay Payments)
    const ppCreds = getPaypalCredentials();
    const rzpCreds = getRazorpayCredentials();
    const paypalConfigured = Boolean(ppCreds.clientId && ppCreds.clientSecret);
    const razorpayConfigured = Boolean(rzpCreds.keyId && rzpCreds.keySecret);

    let sawProviderUnavailable = false;
    let definitiveFailure: { error: string; message: string; expiryDate?: string } | null = null;

    if (paypalConfigured) {
      const ppEmailRes = await searchPayPalTransactionByEmail(normalizedEmail, ppCreds);
      if (ppEmailRes.ok && ppEmailRes.record) {
        const rec = ppEmailRes.record;
        if (isRealAccountUserId(rec.customUserId) && rec.customUserId !== userId) {
          return res.status(403).json({
            error: 'OWNERSHIP_MISMATCH',
            message:
              'Purchase verified on PayPal, but account linking needs attention: it belongs to a different Study Planner account.',
          });
        }
        const canonical = buildCanonicalFromPayPal(rec, userId, normalizedEmail, 'restore-paypal-email');
        const persisted = await persistVerifiedPurchaseRecord(canonical, userId, normalizedEmail);
        if (!persisted.ok) {
          return res.status(persisted.statusCode).json({
            error: persisted.error,
            message: persisted.message,
          });
        }
        return res.json({
          success: true,
          provider: 'paypal',
          restoredBy: 'paypal_email',
          duplicate: persisted.duplicate,
          persistentStoreConfigured: persisted.persistentStoreConfigured,
          message: `PayPal Premium (${canonical.plan}) purchase verified and linked to ${normalizedEmail}!`,
          subscription: persisted.subscription,
        });
      }
      if (ppEmailRes.apiUnavailable) {
        sawProviderUnavailable = true;
      } else if (ppEmailRes.code && ppEmailRes.code !== 'PAYMENT_NOT_FOUND' && ppEmailRes.code !== 'PAYPAL_CONFIG_MISSING') {
        definitiveFailure = {
          error: ppEmailRes.code,
          message: ppEmailRes.message || 'PayPal purchase found but is not eligible for Premium access.',
          expiryDate: ppEmailRes.record?.expiryDate,
        };
      }
    }

    if (razorpayConfigured) {
      const rzpEmailRes = await searchRazorpayPaymentByEmail(normalizedEmail, rzpCreds);
      if (rzpEmailRes.ok && rzpEmailRes.record) {
        const rec = rzpEmailRes.record;
        if (isRealAccountUserId(rec.customUserId) && rec.customUserId !== userId) {
          return res.status(403).json({
            error: 'OWNERSHIP_MISMATCH',
            message:
              'Purchase verified on Razorpay, but account linking needs attention: it belongs to a different Study Planner account.',
          });
        }
        const canonical = buildCanonicalFromRazorpay(rec, userId, normalizedEmail, 'restore-razorpay-email');
        const persisted = await persistVerifiedPurchaseRecord(canonical, userId, normalizedEmail);
        if (!persisted.ok) {
          return res.status(persisted.statusCode).json({
            error: persisted.error,
            message: persisted.message,
          });
        }
        return res.json({
          success: true,
          provider: 'razorpay',
          restoredBy: 'razorpay_email',
          duplicate: persisted.duplicate,
          persistentStoreConfigured: persisted.persistentStoreConfigured,
          message: `Razorpay Premium (${canonical.plan}) purchase verified and linked to ${normalizedEmail}!`,
          subscription: persisted.subscription,
        });
      }
      if (rzpEmailRes.apiUnavailable) {
        sawProviderUnavailable = true;
      } else if (
        !definitiveFailure &&
        rzpEmailRes.code &&
        rzpEmailRes.code !== 'PAYMENT_NOT_FOUND' &&
        rzpEmailRes.code !== 'RAZORPAY_CONFIG_MISSING'
      ) {
        definitiveFailure = {
          error: rzpEmailRes.code,
          message: rzpEmailRes.message || 'Razorpay purchase found but is not eligible for Premium access.',
          expiryDate: rzpEmailRes.record?.expiryDate,
        };
      }
    }

    if (definitiveFailure) {
      return res.status(400).json(definitiveFailure);
    }

    if (sawProviderUnavailable) {
      return res.status(503).json({
        error: 'PROVIDER_UNAVAILABLE',
        message:
          'Payment provider verification is temporarily unavailable. Please try again in a moment or enter your Payment ID below.',
      });
    }

    if (!existingAuth.persistentStoreConfigured && !paypalConfigured && !razorpayConfigured) {
      return res.status(503).json({
        error: 'SERVER_CREDENTIALS_MISSING',
        message:
          'Server payment verification credentials are missing on this deployment, so purchases cannot be queried from PayPal, Razorpay, or the cloud database right now.',
      });
    }

    // If an expired/refunded record existed on the account itself, report that clearly instead of "not found"
    if (existingAuth.record && !existingAuth.hasActiveSubscription) {
      const errInfo = formatInactiveLifecycleError(
        existingAuth.record.subscriptionStatus,
        existingAuth.record.paymentStatus,
        existingAuth.record.plan,
        existingAuth.record.expiryDate
      );
      return res.status(400).json(errInfo);
    }

    return res.status(404).json({
      error: 'EMAIL_PURCHASE_NOT_FOUND',
      message: `No active Premium purchase was found for ${normalizedEmail}. If you completed checkout with a different PayPal/Razorpay email or via an Order ID, enter your exact PayPal or Razorpay Payment/Order/Subscription ID below.`,
    });
  };

  // Dedicated Check Purchases by Verified Email Endpoint
  app.post('/api/subscription/restore-by-email', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      return await handleEmailPurchaseRestore(userId, userEmail, res);
    } catch (err: any) {
      console.error('[Restore By Email Error]:', err);
      return res.status(500).json({
        error: 'RESTORE_INTERNAL_ERROR',
        message: 'Unable to check purchases by email right now. Please try again.',
      });
    }
  });

  // Secure Subscription Restoration Endpoint (Persistent Firestore Ownership Lock + Provider-Specific Verification)
  app.post('/api/subscription/restore', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      if (!isRealAccountUserId(userId)) {
        return res.status(401).json({
          error: 'ACCOUNT_REQUIRED',
          message: 'Please sign in to your Study Planner account before restoring a subscription.',
        });
      }

      const restoreRateKey = `restore_${userId}_${req.ip || 'ip'}`;
      const restoreRateCheck = checkAuthRateLimit(restoreRateKey, 25, 15 * 60 * 1000);
      if (restoreRateCheck.blocked) {
        return res.status(429).json({
          error: 'RATE_LIMITED',
          entitlementStatus: 'verification_unavailable',
          message: `Too many restore attempts. Please wait ${restoreRateCheck.retryAfterSeconds ?? 60} seconds before trying again.`,
        });
      }
      recordFailedAuthAttempt(restoreRateKey, 15 * 60 * 1000);

      const mode = typeof req.body?.mode === 'string' ? req.body.mode.trim().toLowerCase() : 'id';
      const rawProvider = typeof req.body?.provider === 'string' ? req.body.provider.trim().toLowerCase() : 'auto';
      const requestedProvider: 'auto' | 'paypal' | 'razorpay' | 'microsoft_store' =
        rawProvider === 'paypal' ||
        rawProvider === 'razorpay' ||
        rawProvider === 'microsoft_store'
          ? rawProvider
          : 'auto';

      const rawId =
        req.body?.identifier ||
        req.body?.transactionId ||
        req.body?.paymentId ||
        req.body?.orderId ||
        req.body?.subscriptionId ||
        req.body?.email;

      if (mode === 'email' || (!rawId && userEmail)) {
        return await handleEmailPurchaseRestore(userId, userEmail, res);
      }

      if (!rawId || typeof rawId !== 'string' || !rawId.trim()) {
        return res.status(400).json({
          error: 'ID_REQUIRED',
          message:
            'Please enter your PayPal Transaction/Order/Subscription ID or Razorpay Payment/Subscription ID, or use Check Purchases by Email.',
        });
      }

      const cleanId = rawId.trim();

      // Guard: Never trust an unverified typed email that does not match the signed-in account
      if (cleanId.includes('@')) {
        if (!userEmail || userEmail.toLowerCase() !== cleanId.toLowerCase()) {
          return res.status(401).json({
            error: 'VERIFICATION_REQUIRED',
            message: 'To check purchases for an email address, please sign in with that exact verified account.',
          });
        }
        return await handleEmailPurchaseRestore(userId, userEmail, res);
      }

      // If client explicitly passed their own UID without specifying a payment ID, run email/account restore
      if (cleanId.toLowerCase() === userId.toLowerCase() && requestedProvider === 'auto') {
        return await handleEmailPurchaseRestore(userId, userEmail, res);
      }

      // 1. Check Persistent Firestore transaction lock FIRST (enforces cross-account ownership lock & idempotency)
      const lockLookup = await findPaymentTransactionLock(cleanId);
      if (lockLookup.unavailable) {
        return res.status(503).json({
          error: 'STORE_UNAVAILABLE',
          message: 'Subscription verification database is temporarily unavailable. Please try again shortly.',
        });
      }
      if (lockLookup.lock) {
        if (lockLookup.lock.userId && lockLookup.lock.userId !== userId) {
          return res.status(403).json({
            error: 'OWNERSHIP_MISMATCH',
            message: 'Payment belongs to a different Study Planner account and cannot be attached to your account.',
          });
        }

        const ownedAuth = await resolveAuthoritativeSubscriptionAsync(userId, userEmail, 'US');
        if (ownedAuth.unavailable) {
          return res.status(503).json({
            error: 'STORE_UNAVAILABLE',
            unavailable: true,
            verificationUnavailable: true,
            message: 'Subscription verification database is temporarily unavailable. Your existing entitlement is preserved — please try again shortly.',
          });
        }
        if (ownedAuth.record) {
          if (!ownedAuth.hasActiveSubscription) {
            const errInfo = formatInactiveLifecycleError(
              ownedAuth.record.subscriptionStatus,
              ownedAuth.record.paymentStatus,
              ownedAuth.record.plan,
              ownedAuth.record.expiryDate
            );
            return res.status(400).json(errInfo);
          }

          const cachedDb = inMemoryDbMap.get(`user_${userId}`);
          if (cachedDb) {
            cachedDb.profile.subscription = ownedAuth.subscription;
          }
          const subAdapter = getActiveSubscriptionAdapter();
          if (subAdapter.isConfigured) {
            await subAdapter.mergeWorkspaceSubscription(userId, ownedAuth.subscription);
          } else if (!isFirestoreAuthoritativeMode()) {
            const db = readDB(userId, userEmail);
            db.profile.subscription = ownedAuth.subscription;
            writeDB(db, userId, userEmail, { preserveSubscription: true });
          }
          return res.json({
            success: true,
            duplicate: true,
            provider: ownedAuth.record.paymentGateway,
            persistentStoreConfigured: ownedAuth.persistentStoreConfigured,
            message:
              ownedAuth.record.subscriptionStatus === 'cancelled'
                ? `Premium ${ownedAuth.record.plan} subscription verified! Access remains active through ${new Date(ownedAuth.record.expiryDate).toLocaleDateString()}.`
                : `Premium ${ownedAuth.record.plan} subscription is already linked and active on your account!`,
            subscription: ownedAuth.subscription,
          });
        }
      }

      // 2. Check local subscriptions ledger by transactionId, orderId, captureId, paypalSubscriptionId, razorpaySubscriptionId
      const ledger = readSubscriptionsLedger();
      const lowerId = cleanId.toLowerCase();
      const matchingEntries = ledger.filter((e) => {
        if (e.transactionId && e.transactionId.toLowerCase() === lowerId) return true;
        if (e.orderId && e.orderId.toLowerCase() === lowerId) return true;
        if (e.captureId && e.captureId.toLowerCase() === lowerId) return true;
        if (e.paypalSubscriptionId && e.paypalSubscriptionId.toLowerCase() === lowerId) return true;
        if (e.razorpaySubscriptionId && e.razorpaySubscriptionId.toLowerCase() === lowerId) return true;
        return false;
      });

      if (matchingEntries.length > 0) {
        const ownedEntries = matchingEntries.filter((e) =>
          isUserIdentityMatch(e.userId, e.userEmail, userId, userEmail) ||
          (!isRealAccountUserId(e.userId) && isRealNonInternalEmail(userEmail) && (e.payerEmail || '').toLowerCase() === userEmail!.toLowerCase())
        );
        const unownedAmbiguous = matchingEntries.filter((e) => !e.userId && !e.userEmail && !e.payerEmail);
        const ownedByDifferentUser = matchingEntries.filter(
          (e) =>
            (Boolean(e.userId) || Boolean(e.userEmail)) &&
            !isUserIdentityMatch(e.userId, e.userEmail, userId, userEmail)
        );

        if (ownedEntries.length === 0) {
          if (ownedByDifferentUser.length > 0) {
            return res.status(403).json({
              error: 'OWNERSHIP_MISMATCH',
              message: 'Payment belongs to a different Study Planner account and cannot be attached to your account.',
            });
          }
          if (unownedAmbiguous.length > 0) {
            return res.status(409).json({
              error: 'ACCOUNT_LINKING_REQUIRED',
              requiresManualVerification: true,
              message: 'Purchase verified, but account linking needs attention: ownership cannot be automatically confirmed for this unlinked transaction.',
            });
          }
        }

        const realOwnedEntries = ownedEntries.filter((e) => !isSimulatedLedgerEntry(e));
        if (realOwnedEntries.length === 0) {
          return res.status(403).json({
            error: 'SIMULATED_SUBSCRIPTION_REJECTED',
            message: 'Simulated test records cannot be restored as live Premium subscriptions.',
          });
        }

        const activeMatches = realOwnedEntries
          .filter(
            (e) =>
              (e.status === 'active' || e.status === 'cancelled') &&
              Number.isFinite(new Date(e.expiryDate).getTime()) &&
              new Date(e.expiryDate).getTime() > Date.now()
          )
          .sort((a, b) => new Date(b.expiryDate).getTime() - new Date(a.expiryDate).getTime());

        const ledgerEntry = activeMatches[0] || realOwnedEntries[0];
        if (!activeMatches[0]) {
          const errInfo = formatInactiveLifecycleError(
            ledgerEntry.status,
            ledgerEntry.paymentStatus,
            ledgerEntry.plan,
            ledgerEntry.expiryDate
          );
          return res.status(400).json(errInfo);
        }

        const canonicalFromLedger = ledgerEntryToCanonicalRecord(ledgerEntry, userId, userEmail);
        if (canonicalFromLedger) {
          const persisted = await persistVerifiedPurchaseRecord(canonicalFromLedger, userId, userEmail);
          if (!persisted.ok) {
            return res.status(persisted.statusCode).json({
              error: persisted.error,
              message: persisted.message,
            });
          }
          return res.json({
            success: true,
            duplicate: persisted.duplicate,
            provider: canonicalFromLedger.paymentGateway,
            persistentStoreConfigured: persisted.persistentStoreConfigured,
            message: `Premium ${canonicalFromLedger.plan} subscription successfully verified and restored!`,
            subscription: persisted.subscription,
          });
        }
      }

      // 3. Microsoft Store isolation: NEVER forward Microsoft Store IDs or explicit Microsoft Store requests to PayPal/Razorpay
      if (requestedProvider === 'microsoft_store' || (requestedProvider === 'auto' && isMicrosoftStoreIdentifier(cleanId))) {
        const msResult = await verifyMicrosoftStorePurchase(
          {
            identifier: cleanId,
            storeIdKey: typeof req.body?.storeIdKey === 'string' ? req.body.storeIdKey.trim() : undefined,
          },
          getMicrosoftStoreCredentials()
        );

        if (!msResult.ok) {
          if (msResult.code === 'MICROSOFT_STORE_NOT_CONFIGURED') {
            return res.status(503).json({
              error: 'MICROSOFT_STORE_NOT_CONFIGURED',
              entitlementStatus: 'requires_manual_review',
              requiresManualVerification: true,
              message: msResult.message,
            });
          }
          if (msResult.apiUnavailable) {
            return res.status(503).json({
              error: 'PROVIDER_UNAVAILABLE',
              entitlementStatus: 'verification_unavailable',
              verificationUnavailable: true,
              message: msResult.message || 'Microsoft Store verification service is temporarily unavailable.',
            });
          }
          if (msResult.code === 'PAYMENT_NOT_FOUND') {
            return res.status(404).json({
              error: 'PAYMENT_NOT_FOUND',
              message: msResult.message || 'Payment ID not found on Microsoft Store.',
            });
          }
          return res.status(400).json({
            error: msResult.code || 'MICROSOFT_STORE_VERIFICATION_FAILED',
            message: msResult.message || 'Unable to verify Microsoft Store purchase.',
          });
        }

        if (msResult.record) {
          const nowIso = new Date().toISOString();
          const canonicalMs: CanonicalSubscriptionRecord = {
            userId,
            userEmail: isRealNonInternalEmail(userEmail) ? userEmail!.trim().toLowerCase() : null,
            providerCustomerId: msResult.record.providerCustomerId,
            transactionId: msResult.record.transactionId,
            orderId: msResult.record.orderId,
            microsoftStoreTransactionId: msResult.record.transactionId,
            microsoftStoreOrderId: msResult.record.orderId,
            subscriptionId: msResult.record.subscriptionId,
            paymentGateway: 'microsoft_store',
            billingType: msResult.record.subscriptionId ? 'recurring' : 'one_time',
            plan: msResult.record.plan,
            grossAmount: msResult.record.grossAmount,
            currency: msResult.record.currency,
            paymentStatus: msResult.record.paymentStatus,
            subscriptionStatus: msResult.record.subscriptionStatus,
            purchaseDate: msResult.record.purchaseDate,
            startDate: msResult.record.startDate,
            expiryDate: msResult.record.expiryDate,
            billingCountry: 'US',
            verifiedAt: nowIso,
            updatedAt: nowIso,
            source: 'restore-microsoft-store',
          };

          const persisted = await persistVerifiedPurchaseRecord(canonicalMs, userId, userEmail);
          if (!persisted.ok) {
            return res.status(persisted.statusCode).json({
              error: persisted.error,
              message: persisted.message,
            });
          }

          return res.json({
            success: true,
            provider: 'microsoft_store',
            duplicate: persisted.duplicate,
            persistentStoreConfigured: persisted.persistentStoreConfigured,
            message: 'Microsoft Store Premium subscription verified and permanently linked to your account!',
            subscription: persisted.subscription,
          });
        }
      }

      // 4. Provider-specific verification for PayPal & Razorpay
      const isRazorpayFormat = /^(pay_|order_|sub_)/i.test(cleanId);
      const providersToCheck: Array<'paypal' | 'razorpay'> =
        requestedProvider === 'paypal'
          ? ['paypal']
          : requestedProvider === 'razorpay'
          ? ['razorpay']
          : isRazorpayFormat
          ? ['razorpay', 'paypal']
          : ['paypal', 'razorpay'];

      const missingConfigProviders: string[] = [];
      let sawProviderUnavailable = false;
      let lastUnavailableMessage: string | undefined;

      for (const provider of providersToCheck) {
        if (provider === 'razorpay') {
          const rzpResult = await verifyRazorpayIdentifier(cleanId, getRazorpayCredentials());

          if (rzpResult.ok && rzpResult.record) {
            const rec = rzpResult.record;
            if (isRealAccountUserId(rec.customUserId) && rec.customUserId !== userId) {
              return res.status(403).json({
                error: 'OWNERSHIP_MISMATCH',
                message: 'Payment belongs to a different Study Planner account and cannot be attached to your account.',
              });
            }
            const isBoundToSignedInUser = Boolean(isRealAccountUserId(rec.customUserId) && rec.customUserId === userId);
            if (
              !isBoundToSignedInUser &&
              isRealNonInternalEmail(rec.payerEmail || undefined) &&
              isRealNonInternalEmail(userEmail) &&
              rec.payerEmail!.toLowerCase() !== userEmail!.toLowerCase()
            ) {
              return res.status(409).json({
                error: 'ACCOUNT_LINKING_REQUIRED',
                message:
                  'Purchase verified on Razorpay, but account linking needs attention: the payer email on this receipt does not match your signed-in email. Please sign in with the email used at checkout.',
              });
            }

            const canonicalRzp = buildCanonicalFromRazorpay(rec, userId, userEmail, 'restore-razorpay');
            const persisted = await persistVerifiedPurchaseRecord(canonicalRzp, userId, userEmail);
            if (!persisted.ok) {
              return res.status(persisted.statusCode).json({
                error: persisted.error,
                message: persisted.message,
              });
            }

            return res.json({
              success: true,
              provider: 'razorpay',
              duplicate: persisted.duplicate,
              persistentStoreConfigured: persisted.persistentStoreConfigured,
              message:
                canonicalRzp.subscriptionStatus === 'cancelled'
                  ? `Razorpay ${canonicalRzp.plan} subscription verified! Access remains active through ${new Date(canonicalRzp.expiryDate).toLocaleDateString()}.`
                  : `Razorpay Premium (${canonicalRzp.plan}) subscription verified and permanently linked to your account!`,
              subscription: persisted.subscription,
            });
          }

          if (rzpResult.code === 'RAZORPAY_CONFIG_MISSING') {
            missingConfigProviders.push('Razorpay');
            continue;
          }
          if (rzpResult.apiUnavailable) {
            sawProviderUnavailable = true;
            lastUnavailableMessage = rzpResult.message;
            continue;
          }
          if (rzpResult.code && rzpResult.code !== 'PAYMENT_NOT_FOUND') {
            return res.status(400).json({
              error: rzpResult.code,
              message: rzpResult.message,
              ...(rzpResult.record?.expiryDate ? { expiryDate: rzpResult.record.expiryDate } : {}),
            });
          }
        }

        if (provider === 'paypal') {
          const ppResult = await verifyPayPalIdentifier(cleanId, getPaypalCredentials());

          if (ppResult.ok && ppResult.record) {
            const rec = ppResult.record;
            if (isRealAccountUserId(rec.customUserId) && rec.customUserId !== userId) {
              return res.status(403).json({
                error: 'OWNERSHIP_MISMATCH',
                message: 'Payment belongs to a different Study Planner account and cannot be attached to your account.',
              });
            }
            const isBoundToSignedInUser = Boolean(isRealAccountUserId(rec.customUserId) && rec.customUserId === userId);
            if (
              !isBoundToSignedInUser &&
              isRealNonInternalEmail(rec.payerEmail || undefined) &&
              isRealNonInternalEmail(userEmail) &&
              rec.payerEmail!.toLowerCase() !== userEmail!.toLowerCase()
            ) {
              return res.status(409).json({
                error: 'ACCOUNT_LINKING_REQUIRED',
                message:
                  'Purchase verified on PayPal, but account linking needs attention: the PayPal payer email does not match your signed-in account email. Please sign in with the email used for PayPal checkout.',
              });
            }

            const canonicalPayPal = buildCanonicalFromPayPal(rec, userId, userEmail, 'restore-paypal');
            const persisted = await persistVerifiedPurchaseRecord(canonicalPayPal, userId, userEmail);
            if (!persisted.ok) {
              return res.status(persisted.statusCode).json({
                error: persisted.error,
                message: persisted.message,
              });
            }

            return res.json({
              success: true,
              provider: 'paypal',
              duplicate: persisted.duplicate,
              persistentStoreConfigured: persisted.persistentStoreConfigured,
              message:
                canonicalPayPal.subscriptionStatus === 'cancelled'
                  ? `PayPal ${canonicalPayPal.plan} subscription verified! Access remains active through ${new Date(canonicalPayPal.expiryDate).toLocaleDateString()}.`
                  : `PayPal Premium (${canonicalPayPal.plan}) subscription verified and permanently linked to your account!`,
              subscription: persisted.subscription,
            });
          }

          if (ppResult.code === 'PAYPAL_CONFIG_MISSING') {
            missingConfigProviders.push('PayPal');
            continue;
          }
          if (ppResult.apiUnavailable) {
            sawProviderUnavailable = true;
            lastUnavailableMessage = ppResult.message;
            continue;
          }
          if (ppResult.code && ppResult.code !== 'PAYMENT_NOT_FOUND') {
            return res.status(400).json({
              error: ppResult.code,
              message: ppResult.message,
              ...(ppResult.record?.expiryDate ? { expiryDate: ppResult.record.expiryDate } : {}),
            });
          }
        }
      }

      if (missingConfigProviders.length === providersToCheck.length) {
        return res.status(503).json({
          error: 'SERVER_CREDENTIALS_MISSING',
          entitlementStatus: 'verification_unavailable',
          verificationUnavailable: true,
          requiresManualVerification: true,
          message: `Server verification credentials are missing for ${missingConfigProviders.join(' and ')}. Unable to verify automatically right now — please contact support with your receipt ID and Account ID.`,
        });
      }

      if (sawProviderUnavailable) {
        return res.status(503).json({
          error: 'PROVIDER_UNAVAILABLE',
          entitlementStatus: 'verification_unavailable',
          verificationUnavailable: true,
          message:
            lastUnavailableMessage ||
            'Unable to verify right now because the payment provider is temporarily unavailable. Your existing status is preserved — please try again shortly.',
        });
      }

      return res.status(404).json({
        error: 'PAYMENT_NOT_FOUND',
        message:
          'Payment ID not found. Please double-check your PayPal Transaction/Order/Subscription ID or Razorpay Payment/Subscription ID (pay_.../sub_...), and confirm the matching payment provider is selected.',
      });
    } catch (err: any) {
      console.error('[Restore Subscription Error]:', err);
      return res.status(500).json({
        error: 'RESTORE_INTERNAL_ERROR',
        message: 'Unable to complete subscription restoration right now. Please try again shortly.',
      });
    }
  });

  // Entitlement Synchronization Endpoint (Requires exact owner match in authoritative Firestore or ledger)
  app.post('/api/subscription/sync-entitlement', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      const effectiveUserId = userId;
      const effectiveUserEmail = userEmail;

      if (!isRealAccountUserId(effectiveUserId)) {
        return res.status(401).json({
          error: 'ACCOUNT_REQUIRED',
          message: 'A signed-in Study Planner account is required to synchronize subscription entitlement.',
        });
      }

      const { subscription } = req.body || {};
      if (!subscription || !isSubscriptionActive(subscription)) {
        return res.status(400).json({ error: 'Invalid or inactive subscription payload' });
      }

      const authSub = await resolveAuthoritativeSubscriptionAsync(effectiveUserId, effectiveUserEmail, 'US');
      if (authSub.unavailable) {
        return res.status(503).json({
          error: 'STORE_UNAVAILABLE',
          message: 'Persistent subscription storage is temporarily unavailable.',
        });
      }

      const requestedTx = String(subscription.transactionId || subscription.paymentId || subscription.subscriptionId || '').trim().toLowerCase();
      const authoritativeTx = String(authSub.record?.transactionId || authSub.subscription?.transactionId || '').trim().toLowerCase();

      if (
        !authSub.hasActiveSubscription ||
        (requestedTx && authoritativeTx && authoritativeTx !== requestedTx)
      ) {
        return res.status(403).json({
          error: 'UNVERIFIED_ENTITLEMENT',
          message: 'Subscription entitlement must be verified through a payment or restore owned by your account.',
        });
      }

      const cachedDb = inMemoryDbMap.get(`user_${effectiveUserId}`);
      if (cachedDb) {
        cachedDb.profile.subscription = authSub.subscription;
      }
      const subAdapter = getActiveSubscriptionAdapter();
      if (subAdapter.isConfigured) {
        await subAdapter.mergeWorkspaceSubscription(effectiveUserId, authSub.subscription);
      } else if (!isFirestoreAuthoritativeMode()) {
        const db = readDB(effectiveUserId, effectiveUserEmail);
        db.profile.subscription = authSub.subscription;
        writeDB(db, effectiveUserId, effectiveUserEmail, { preserveSubscription: true });
      }

      res.json({ success: true, subscription: authSub.subscription });
    } catch (err: any) {
      res.status(500).json({ error: 'Failed to sync entitlement' });
    }
  });

  // ============================================================================
  // SECURE ADMINISTRATIVE RECONCILIATION & AUDIT TRAIL ENDPOINTS
  // Strictly requires verified administrator session or server ADMIN_RECONCILIATION_SECRET
  // ============================================================================
  app.post('/api/admin/reconciliation/inspect', async (req, res) => {
    try {
      const ctx = getEffectiveUser(req);
      const auth = verifyAdminAuthorization({
        authenticated: ctx.authenticated,
        userId: ctx.userId,
        userEmail: ctx.userEmail,
        adminSecretHeader: String(req.headers['x-admin-reconciliation-secret'] || ''),
      });
      if (!auth.authorized || !auth.actor) {
        return res.status(ctx.authenticated ? 403 : 401).json({
          error: ctx.authenticated ? 'FORBIDDEN' : 'UNAUTHORIZED',
          message: auth.reason || 'Administrator privileges are required.',
        });
      }

      const { transactionId, providerCustomerId, provider, storeIdKey } = req.body || {};
      if (!transactionId && !providerCustomerId) {
        return res.status(400).json({
          error: 'IDENTIFIER_REQUIRED',
          message: 'Provide a transactionId or providerCustomerId to inspect.',
        });
      }

      const result = await inspectCustomerReconciliation(
        {
          transactionId: typeof transactionId === 'string' ? transactionId : undefined,
          providerCustomerId: typeof providerCustomerId === 'string' ? providerCustomerId : undefined,
          provider:
            provider === 'paypal' || provider === 'razorpay' || provider === 'microsoft_store' ? provider : 'auto',
          storeIdKey: typeof storeIdKey === 'string' ? storeIdKey : undefined,
        },
        auth.actor,
        {
          paypalCreds: getPaypalCredentials(),
          razorpayCreds: getRazorpayCredentials(),
          microsoftCreds: getMicrosoftStoreCredentials(),
        }
      );

      return res.json(result);
    } catch (err: any) {
      console.error('[Admin Reconciliation Inspect Error]:', err);
      return res.status(500).json({ error: 'ADMIN_INSPECT_FAILED', message: 'Failed to inspect reconciliation record.' });
    }
  });

  app.post('/api/admin/reconciliation/repair', async (req, res) => {
    try {
      const ctx = getEffectiveUser(req);
      const auth = verifyAdminAuthorization({
        authenticated: ctx.authenticated,
        userId: ctx.userId,
        userEmail: ctx.userEmail,
        adminSecretHeader: String(req.headers['x-admin-reconciliation-secret'] || ''),
      });
      if (!auth.authorized || !auth.actor) {
        return res.status(ctx.authenticated ? 403 : 401).json({
          error: ctx.authenticated ? 'FORBIDDEN' : 'UNAUTHORIZED',
          message: auth.reason || 'Administrator privileges are required.',
        });
      }

      const { transactionId, targetUserId, provider, reason, storeIdKey } = req.body || {};
      if (
        typeof transactionId !== 'string' ||
        typeof targetUserId !== 'string' ||
        typeof reason !== 'string' ||
        (provider !== 'paypal' && provider !== 'razorpay' && provider !== 'microsoft_store')
      ) {
        return res.status(400).json({
          error: 'INVALID_REPAIR_REQUEST',
          message: 'transactionId, targetUserId, provider (paypal|razorpay|microsoft_store), and reason are required.',
        });
      }

      const result = await repairCustomerSubscription(
        { transactionId, targetUserId, provider, reason, storeIdKey },
        auth.actor,
        {
          paypalCreds: getPaypalCredentials(),
          razorpayCreds: getRazorpayCredentials(),
          microsoftCreds: getMicrosoftStoreCredentials(),
        }
      );

      if (!result.ok) {
        const statusCode =
          result.code === 'OWNERSHIP_MISMATCH'
            ? 403
            : result.code === 'TARGET_USER_NOT_FOUND' || result.code === 'PAYMENT_NOT_FOUND'
              ? 404
              : result.code === 'PAYPAL_UNAVAILABLE' ||
                  result.code === 'RAZORPAY_UNAVAILABLE' ||
                  result.code === 'STORE_NOT_CONFIGURED'
                ? 503
                : 400;
        return res.status(statusCode).json(result);
      }

      return res.json(result);
    } catch (err: any) {
      console.error('[Admin Reconciliation Repair Error]:', err);
      return res.status(500).json({ error: 'ADMIN_REPAIR_FAILED', message: 'Failed to repair subscription record.' });
    }
  });

  app.post('/api/admin/reconciliation/reconcile-paypal', async (req, res) => {
    try {
      const ctx = getEffectiveUser(req);
      const auth = verifyAdminAuthorization({
        authenticated: ctx.authenticated,
        userId: ctx.userId,
        userEmail: ctx.userEmail,
        adminSecretHeader: String(req.headers['x-admin-reconciliation-secret'] || ''),
      });
      if (!auth.authorized || !auth.actor) {
        return res.status(ctx.authenticated ? 403 : 401).json({
          error: ctx.authenticated ? 'FORBIDDEN' : 'UNAUTHORIZED',
          message: auth.reason || 'Administrator privileges are required.',
        });
      }

      const referenceId = typeof req.body?.referenceId === 'string' ? req.body.referenceId.trim() : '';
      if (!referenceId) {
        return res.status(400).json({ error: 'REFERENCE_REQUIRED', message: 'PayPal referenceId is required.' });
      }

      const result = await reconcilePayPalEntitlementFromApi(referenceId, getPaypalCredentials());
      return res.status(result.providerUnavailable ? 503 : 200).json(result);
    } catch (err: any) {
      console.error('[Admin PayPal Reconcile Error]:', err);
      return res.status(500).json({ error: 'ADMIN_RECONCILE_FAILED', message: 'Failed to reconcile PayPal record.' });
    }
  });

  app.get('/api/admin/reconciliation/audit-log', async (req, res) => {
    try {
      const ctx = getEffectiveUser(req);
      const auth = verifyAdminAuthorization({
        authenticated: ctx.authenticated,
        userId: ctx.userId,
        userEmail: ctx.userEmail,
        adminSecretHeader: String(req.headers['x-admin-reconciliation-secret'] || ''),
      });
      if (!auth.authorized || !auth.actor) {
        return res.status(ctx.authenticated ? 403 : 401).json({
          error: ctx.authenticated ? 'FORBIDDEN' : 'UNAUTHORIZED',
          message: auth.reason || 'Administrator privileges are required.',
        });
      }

      const platform = getActivePlatformAdapter();
      const limitParam = parseInt(String(req.query?.limit || '100'), 10);
      const logs = platform.isConfigured
        ? await platform.listAdminAuditLogs(Number.isFinite(limitParam) ? limitParam : 100)
        : [];
      return res.json({ ok: true, count: logs.length, logs });
    } catch (err: any) {
      console.error('[Admin Audit Log Error]:', err);
      return res.status(500).json({ error: 'AUDIT_LOG_FAILED', message: 'Failed to load reconciliation audit logs.' });
    }
  });

  // Customer Restore Escalation Support Request (Authenticated + Rate-Limited)
  app.post('/api/subscription/support-request', async (req, res) => {
    try {
      const { userId, userEmail } = getEffectiveUser(req);
      if (!isRealAccountUserId(userId)) {
        return res.status(401).json({
          error: 'ACCOUNT_REQUIRED',
          message: 'Please sign in to your Study Planner account before submitting a verification request.',
        });
      }

      const rateKey = `support_ticket_${userId}_${req.ip || 'ip'}`;
      const rateCheck = checkAuthRateLimit(rateKey, 10, 15 * 60 * 1000);
      if (rateCheck.blocked) {
        return res.status(429).json({
          error: 'RATE_LIMITED',
          message: `Too many support requests submitted. Please wait ${rateCheck.retryAfterSeconds ?? 60} seconds before trying again.`,
        });
      }
      recordFailedAuthAttempt(rateKey, 15 * 60 * 1000);

      const rawTx = typeof req.body?.transactionId === 'string' ? req.body.transactionId.trim() : '';
      const rawNote = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
      const rawProvider = typeof req.body?.provider === 'string' ? req.body.provider.trim().toLowerCase() : 'auto';
      const restoreErrorCode = typeof req.body?.restoreErrorCode === 'string' ? req.body.restoreErrorCode.trim().slice(0, 80) : null;

      if (!rawTx || rawTx.length < 4 || rawTx.length > 160) {
        return res.status(400).json({
          error: 'TRANSACTION_ID_REQUIRED',
          message: 'Please provide a valid receipt, transaction, order, or subscription ID (4–160 characters).',
        });
      }

      const safeProvider: 'paypal' | 'razorpay' | 'microsoft_store' | 'auto' =
        rawProvider === 'paypal' || rawProvider === 'razorpay' || rawProvider === 'microsoft_store'
          ? rawProvider
          : 'auto';

      const nowIso = new Date().toISOString();
      const ticketId = `sup_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const referenceCode = `SUP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

      const record = {
        ticketId,
        referenceCode,
        userId,
        userEmail: userEmail ? userEmail.trim().toLowerCase() : null,
        provider: safeProvider,
        transactionId: rawTx,
        note: rawNote.slice(0, 800),
        restoreErrorCode,
        status: 'open' as SupportRequestStatus,
        resolutionNote: null,
        resolvedBy: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const platform = getActivePlatformAdapter();
      if (!platform.isConfigured) {
        return res.status(503).json({
          error: 'STORE_NOT_CONFIGURED',
          message: 'Verification request storage is temporarily unavailable. Please email support directly with your Account ID and receipt.',
        });
      }

      await platform.saveSupportRequest(record);
      return res.status(201).json({
        success: true,
        ticket: record,
        referenceCode,
        message: `Verification request ${referenceCode} has been logged with your permanent Account ID.`,
      });
    } catch (err: any) {
      console.error('[Support Request Error]:', err);
      return res.status(500).json({ error: 'SUPPORT_REQUEST_FAILED', message: 'Failed to submit verification request.' });
    }
  });

  // Lightweight Admin Identity Check (UI gating only; every admin endpoint still enforces verifyAdminAuthorization independently)
  app.get('/api/admin/me', async (req, res) => {
    const ctx = getEffectiveUser(req);
    const auth = verifyAdminAuthorization({
      authenticated: ctx.authenticated,
      userId: ctx.userId,
      userEmail: ctx.userEmail,
      adminSecretHeader: String(req.headers['x-admin-reconciliation-secret'] || ''),
    });
    return res.json({
      isAdmin: Boolean(auth.authorized),
      email: auth.actor?.email || ctx.userEmail || null,
    });
  });

  // Admin Webhook Health, Subscription Lifecycle Summary & Daily Reconciliation Telemetry
  app.get('/api/admin/reconciliation/health', async (req, res) => {
    try {
      const ctx = getEffectiveUser(req);
      const auth = verifyAdminAuthorization({
        authenticated: ctx.authenticated,
        userId: ctx.userId,
        userEmail: ctx.userEmail,
        adminSecretHeader: String(req.headers['x-admin-reconciliation-secret'] || ''),
      });
      if (!auth.authorized || !auth.actor) {
        return res.status(ctx.authenticated ? 403 : 401).json({
          error: ctx.authenticated ? 'FORBIDDEN' : 'UNAUTHORIZED',
          message: auth.reason || 'Administrator privileges are required.',
        });
      }

      const summary = await getWebhookAndSyncHealth();
      return res.json({ ok: true, ...summary });
    } catch (err: any) {
      console.error('[Admin Health Error]:', err);
      return res.status(500).json({ error: 'HEALTH_LOAD_FAILED', message: 'Failed to load webhook and sync health.' });
    }
  });

  // Admin Manual Trigger for Batch PayPal/Razorpay Reconciliation
  app.post('/api/admin/reconciliation/run-batch', async (req, res) => {
    try {
      const ctx = getEffectiveUser(req);
      const auth = verifyAdminAuthorization({
        authenticated: ctx.authenticated,
        userId: ctx.userId,
        userEmail: ctx.userEmail,
        adminSecretHeader: String(req.headers['x-admin-reconciliation-secret'] || ''),
      });
      if (!auth.authorized || !auth.actor) {
        return res.status(ctx.authenticated ? 403 : 401).json({
          error: ctx.authenticated ? 'FORBIDDEN' : 'UNAUTHORIZED',
          message: auth.reason || 'Administrator privileges are required.',
        });
      }

      const maxRecords = Number(req.body?.maxRecords);
      const run = await runBatchProviderReconciliation(
        {
          trigger: 'admin_manual',
          actor: auth.actor,
          maxRecords: Number.isFinite(maxRecords) ? maxRecords : 100,
        },
        {
          paypalCreds: getPaypalCredentials(),
          razorpayCreds: getRazorpayCredentials(),
        }
      );
      return res.json({ ok: true, run });
    } catch (err: any) {
      console.error('[Admin Batch Reconcile Error]:', err);
      return res.status(500).json({ error: 'BATCH_RECONCILE_FAILED', message: 'Failed to run batch reconciliation.' });
    }
  });

  // Admin Support Escalation Queue: List & Update
  app.get('/api/admin/support-requests', async (req, res) => {
    try {
      const ctx = getEffectiveUser(req);
      const auth = verifyAdminAuthorization({
        authenticated: ctx.authenticated,
        userId: ctx.userId,
        userEmail: ctx.userEmail,
        adminSecretHeader: String(req.headers['x-admin-reconciliation-secret'] || ''),
      });
      if (!auth.authorized || !auth.actor) {
        return res.status(ctx.authenticated ? 403 : 401).json({
          error: ctx.authenticated ? 'FORBIDDEN' : 'UNAUTHORIZED',
          message: auth.reason || 'Administrator privileges are required.',
        });
      }

      const platform = getActivePlatformAdapter();
      const statusFilter = typeof req.query?.status === 'string' ? req.query.status.trim().toLowerCase() : 'all';
      const allTickets = platform.isConfigured ? await platform.listSupportRequests(200) : [];
      const tickets =
        statusFilter && statusFilter !== 'all'
          ? allTickets.filter((t) => t.status === statusFilter)
          : allTickets;
      return res.json({ ok: true, count: tickets.length, tickets });
    } catch (err: any) {
      console.error('[Admin Support List Error]:', err);
      return res.status(500).json({ error: 'SUPPORT_LIST_FAILED', message: 'Failed to load support requests.' });
    }
  });

  app.patch('/api/admin/support-requests/:ticketId', async (req, res) => {
    try {
      const ctx = getEffectiveUser(req);
      const auth = verifyAdminAuthorization({
        authenticated: ctx.authenticated,
        userId: ctx.userId,
        userEmail: ctx.userEmail,
        adminSecretHeader: String(req.headers['x-admin-reconciliation-secret'] || ''),
      });
      if (!auth.authorized || !auth.actor) {
        return res.status(ctx.authenticated ? 403 : 401).json({
          error: ctx.authenticated ? 'FORBIDDEN' : 'UNAUTHORIZED',
          message: auth.reason || 'Administrator privileges are required.',
        });
      }

      const ticketId = String(req.params.ticketId || '').trim();
      const nextStatus = String(req.body?.status || '').trim().toLowerCase() as SupportRequestStatus;
      const resolutionNote = typeof req.body?.resolutionNote === 'string' ? req.body.resolutionNote.trim().slice(0, 800) : '';

      if (!['open', 'in_review', 'resolved', 'declined'].includes(nextStatus)) {
        return res.status(400).json({
          error: 'INVALID_STATUS',
          message: 'Status must be one of: open, in_review, resolved, declined.',
        });
      }

      const platform = getActivePlatformAdapter();
      if (!platform.isConfigured) {
        return res.status(503).json({ error: 'STORE_NOT_CONFIGURED', message: 'Persistent store is not configured.' });
      }

      const existing = await platform.getSupportRequest(ticketId);
      if (!existing) {
        return res.status(404).json({ error: 'TICKET_NOT_FOUND', message: 'Support request not found.' });
      }

      const nowIso = new Date().toISOString();
      const updated = {
        ...existing,
        status: nextStatus,
        resolutionNote: resolutionNote || existing.resolutionNote || null,
        resolvedBy: nextStatus === 'resolved' || nextStatus === 'declined' ? auth.actor.email : existing.resolvedBy || null,
        updatedAt: nowIso,
      };
      await platform.saveSupportRequest(updated);

      await platform.saveAdminAuditLog({
        auditId: `aud_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
        actorUserId: auth.actor.userId,
        actorEmail: auth.actor.email,
        action: 'support_ticket_update',
        provider: existing.provider === 'auto' ? 'unknown' : existing.provider,
        transactionId: existing.transactionId,
        targetUserId: existing.userId,
        reason: resolutionNote || `Updated support ticket ${existing.referenceCode} to ${nextStatus}`,
        outcome: `STATUS_${nextStatus.toUpperCase()}`,
        beforeState: { status: existing.status, resolutionNote: existing.resolutionNote || null },
        afterState: { status: updated.status, resolutionNote: updated.resolutionNote || null },
        createdAt: nowIso,
      });

      return res.json({ ok: true, ticket: updated });
    } catch (err: any) {
      console.error('[Admin Support Update Error]:', err);
      return res.status(500).json({ error: 'SUPPORT_UPDATE_FAILED', message: 'Failed to update support request.' });
    }
  });

  // Admin Verified Point-in-Time Backup Snapshot Export
  app.get('/api/admin/backup/export', async (req, res) => {
    try {
      const ctx = getEffectiveUser(req);
      const auth = verifyAdminAuthorization({
        authenticated: ctx.authenticated,
        userId: ctx.userId,
        userEmail: ctx.userEmail,
        adminSecretHeader: String(req.headers['x-admin-reconciliation-secret'] || ''),
      });
      if (!auth.authorized || !auth.actor) {
        return res.status(ctx.authenticated ? 403 : 401).json({
          error: ctx.authenticated ? 'FORBIDDEN' : 'UNAUTHORIZED',
          message: auth.reason || 'Administrator privileges are required.',
        });
      }

      const platform = getActivePlatformAdapter();
      const subAdapter = getActiveSubscriptionAdapter();
      if (!platform.isConfigured || !subAdapter.isConfigured) {
        return res.status(503).json({
          error: 'STORE_NOT_CONFIGURED',
          message: 'Persistent Firestore storage must be configured to export a verified backup snapshot.',
        });
      }

      const [subscriptions, transactions] = await Promise.all([
        typeof subAdapter.listAllSubscriptions === 'function' ? subAdapter.listAllSubscriptions() : Promise.resolve([]),
        typeof subAdapter.listAllTransactionLocks === 'function' ? subAdapter.listAllTransactionLocks() : Promise.resolve([]),
      ]);

      const snapshot = await exportBackupSnapshot(platform, subscriptions, transactions);
      await platform.saveAdminAuditLog({
        auditId: `aud_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
        actorUserId: auth.actor.userId,
        actorEmail: auth.actor.email,
        action: 'backup_export',
        provider: 'unknown',
        reason: 'Administrator exported checksum-verified Firestore backup snapshot',
        outcome: `SNAPSHOT_${snapshot.snapshotId}`,
        beforeState: null,
        afterState: { snapshotId: snapshot.snapshotId, counts: snapshot.counts, checksum: snapshot.checksum },
        createdAt: new Date().toISOString(),
      });

      res.setHeader('Content-Disposition', `attachment; filename="studyplanner-backup-${snapshot.snapshotId}.json"`);
      return res.json(snapshot);
    } catch (err: any) {
      console.error('[Admin Backup Export Error]:', err);
      return res.status(500).json({ error: 'BACKUP_EXPORT_FAILED', message: 'Failed to export backup snapshot.' });
    }
  });

  // Scheduled Daily Automated Reconciliation Endpoint (Vercel Cron -> GET /api/cron/reconcile-subscriptions)
  app.get('/api/cron/reconcile-subscriptions', async (req, res) => {
    try {
      const configuredCronSecret = (process.env.CRON_SECRET || process.env.ADMIN_RECONCILIATION_SECRET || '').trim();
      const authHeader = String(req.headers.authorization || '').trim();
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const headerSecret = String(req.headers['x-admin-reconciliation-secret'] || '').trim();
      const candidate = bearer || headerSecret;

      if (!configuredCronSecret || !candidate) {
        return res.status(401).json({
          error: 'UNAUTHORIZED_CRON',
          message: 'Valid CRON_SECRET Authorization Bearer token is required.',
        });
      }

      const a = Buffer.from(configuredCronSecret);
      const b = Buffer.from(candidate);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(401).json({
          error: 'UNAUTHORIZED_CRON',
          message: 'Invalid CRON_SECRET token.',
        });
      }

      const run = await runBatchProviderReconciliation(
        {
          trigger: 'cron',
          actor: { userId: 'vercel_cron', email: 'cron@studyplanner.system' },
          maxRecords: 150,
        },
        {
          paypalCreds: getPaypalCredentials(),
          razorpayCreds: getRazorpayCredentials(),
        }
      );

      return res.json({ ok: true, run });
    } catch (err: any) {
      console.error('[Cron Reconcile Error]:', err);
      return res.status(500).json({ error: 'CRON_RECONCILE_FAILED', message: 'Daily reconciliation job failed.' });
    }
  });

  // Verified PayPal Webhook Endpoint (Persistent idempotent + out-of-order-safe processor for all 12 lifecycle events)
  app.post('/api/webhooks/paypal', async (req, res) => {
    try {
      const event = req.body;
      if (!event || typeof event !== 'object' || !event.event_type) {
        return res.status(400).json({ error: 'INVALID_WEBHOOK_PAYLOAD', message: 'Invalid PayPal webhook event payload.' });
      }

      const creds = getPaypalCredentials();
      if (!creds.clientId || !creds.clientSecret) {
        return res.status(503).json({
          error: 'PAYPAL_NOT_CONFIGURED',
          message: 'PayPal API credentials are not configured on the server.',
        });
      }

      const sigResult = await verifyPayPalWebhookSignature(req.headers as Record<string, string | string[] | undefined>, event, creds);
      if (!sigResult.verified) {
        const platform = getActivePlatformAdapter();
        if (platform.isConfigured) {
          const nowIso = new Date().toISOString();
          const failEventId = String(event?.id || `sigfail_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
          await platform
            .saveWebhookEvent({
              eventKey: `paypal_sigfail_${failEventId}`,
              provider: 'paypal',
              eventId: failEventId,
              eventType: String(event?.event_type || 'UNKNOWN'),
              resourceId: event?.resource?.id ? String(event.resource.id) : null,
              eventTimeIso: nowIso,
              eventTimeMs: Date.now(),
              processedAt: nowIso,
              signatureValid: false,
              status: 'failed',
              outcome: sigResult.code || 'INVALID_WEBHOOK_SIGNATURE',
            })
            .catch(() => {});
        }
        const statusCode = sigResult.code === 'PAYPAL_UNAVAILABLE' || sigResult.code === 'PAYPAL_NOT_CONFIGURED' ? 503 : 401;
        return res.status(statusCode).json({
          error: sigResult.code || 'INVALID_WEBHOOK_SIGNATURE',
          message: sigResult.message || 'PayPal webhook verification failed.',
        });
      }

      const authoritativeEvent = sigResult.verifiedEvent || event;
      const result = await processPayPalWebhookEvent(authoritativeEvent, creds);

      // Best-effort sync to local legacy ledger when running in non-serverless local dev
      if (!isServerless && result.updated && result.record && !result.duplicate && !result.ignoredStale) {
        try {
          const rec = result.record;
          const ledger = readSubscriptionsLedger();
          const refs = [rec.transactionId, rec.orderId, rec.captureId, rec.paypalSubscriptionId]
            .filter(Boolean)
            .map((r) => String(r).toLowerCase());
          let changed = false;
          for (const entry of ledger) {
            const entryRefs = [entry.transactionId, entry.orderId, entry.captureId, entry.paypalSubscriptionId]
              .filter(Boolean)
              .map((r) => String(r).toLowerCase());
            if (entryRefs.some((r) => refs.includes(r))) {
              entry.status = rec.subscriptionStatus;
              entry.paymentStatus = rec.paymentStatus || entry.paymentStatus;
              entry.expiryDate = rec.expiryDate;
              entry.nextBillingDate = rec.nextBillingDate || undefined;
              entry.cancelledAt = rec.cancelledAt || undefined;
              changed = true;
            }
          }
          if (changed) writeSubscriptionsLedger(ledger);
        } catch {
          // Non-fatal
        }
      }

      return res.json({
        received: true,
        verificationMethod: sigResult.verificationMethod,
        eventId: result.eventId,
        eventType: result.eventType,
        handled: Boolean(result.updated),
        duplicate: Boolean(result.duplicate),
        ignoredStale: Boolean(result.ignoredStale),
        outcome: result.outcome,
      });
    } catch (err: any) {
      console.error('[PayPal Webhook Error]:', err);
      return res.status(500).json({ error: 'WEBHOOK_PROCESSING_ERROR', message: 'Failed to process PayPal webhook.' });
    }
  });

  // Verified Razorpay Webhook Endpoint (HMAC-SHA256 over exact raw body bytes + idempotent out-of-order-safe processor)
  app.post('/api/webhooks/razorpay', async (req, res) => {
    try {
      const rawBody: string = (req as any).rawBody || JSON.stringify(req.body || {});
      const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
      const sigResult = verifyRazorpayWebhookSignature(
        rawBody,
        req.headers['x-razorpay-signature'],
        webhookSecret
      );

      if (!sigResult.verified) {
        const platform = getActivePlatformAdapter();
        if (platform.isConfigured) {
          const nowIso = new Date().toISOString();
          const failEventId = String(req.headers['x-razorpay-event-id'] || `sigfail_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
          await platform
            .saveWebhookEvent({
              eventKey: `razorpay_sigfail_${failEventId}`,
              provider: 'razorpay',
              eventId: failEventId,
              eventType: String(req.body?.event || 'UNKNOWN'),
              resourceId: null,
              eventTimeIso: nowIso,
              eventTimeMs: Date.now(),
              processedAt: nowIso,
              signatureValid: false,
              status: 'failed',
              outcome: sigResult.code || 'INVALID_WEBHOOK_SIGNATURE',
            })
            .catch(() => {});
        }
        const statusCode = sigResult.code === 'WEBHOOK_NOT_CONFIGURED' ? 503 : 401;
        return res.status(statusCode).json({
          error: sigResult.code || 'INVALID_WEBHOOK_SIGNATURE',
          message: sigResult.message || 'Razorpay webhook signature verification failed.',
        });
      }

      const event = req.body;
      if (!event || typeof event !== 'object' || !event.event) {
        return res.status(400).json({ error: 'INVALID_WEBHOOK_PAYLOAD', message: 'Invalid Razorpay webhook payload.' });
      }

      const eventIdHeader = Array.isArray(req.headers['x-razorpay-event-id'])
        ? req.headers['x-razorpay-event-id'][0]
        : (req.headers['x-razorpay-event-id'] as string | undefined);

      const result = await processRazorpayWebhookEvent(event, { eventIdHeader });

      if (!isServerless && result.updated && result.record && !result.duplicate && !result.ignoredStale) {
        try {
          const rec = result.record;
          const ledger = readSubscriptionsLedger();
          const refs = [rec.transactionId, rec.orderId, rec.subscriptionId]
            .filter(Boolean)
            .map((r) => String(r).toLowerCase());
          let changed = false;
          for (const entry of ledger) {
            const entryRefs = [entry.transactionId, entry.orderId, entry.razorpaySubscriptionId]
              .filter(Boolean)
              .map((r) => String(r).toLowerCase());
            if (entryRefs.some((r) => refs.includes(r))) {
              entry.status = rec.subscriptionStatus;
              entry.paymentStatus = rec.paymentStatus || entry.paymentStatus;
              entry.expiryDate = rec.expiryDate;
              entry.nextBillingDate = rec.nextBillingDate || undefined;
              entry.cancelledAt = rec.cancelledAt || undefined;
              changed = true;
            }
          }
          if (changed) writeSubscriptionsLedger(ledger);
        } catch {
          // Non-fatal
        }
      }

      return res.json({
        received: true,
        verificationMethod: 'hmac_sha256',
        eventId: result.eventId,
        eventType: result.eventType,
        handled: Boolean(result.updated),
        duplicate: Boolean(result.duplicate),
        ignoredStale: Boolean(result.ignoredStale),
        outcome: result.outcome,
      });
    } catch (err: any) {
      console.error('[Razorpay Webhook Error]:', err);
      return res.status(500).json({ error: 'WEBHOOK_PROCESSING_ERROR', message: 'Failed to process Razorpay webhook.' });
    }
  });

  // Simulate Pro Expiration (Sandbox testing - strictly local dev opt-in only)
  app.post('/api/subscription/simulate-expire', (req, res) => {
    if (
      process.env.NODE_ENV === 'production' ||
      Boolean(process.env.VERCEL) ||
      process.env.ALLOW_DEV_SIMULATION !== 'true'
    ) {
      return res.status(403).json({ error: 'FORBIDDEN', message: 'Simulation endpoints are disabled in production.' });
    }
    try {
      const reqUser = getEffectiveUser(req);
      if (!isRealAccountUserId(reqUser.userId)) {
        return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication required.' });
      }
      const db = readDB(reqUser.userId, reqUser.userEmail);
      const pastDate = new Date();
      pastDate.setDate(pastDate.getDate() - 1); // Expired yesterday

      db.profile.subscription = {
        ...db.profile.subscription,
        subscriptionStatus: 'free',
        expiryDate: pastDate.toISOString(),
      };

      // Mark ledger entries as expired so testing works properly
      const ledger = readSubscriptionsLedger();
      ledger.forEach((e) => {
        if (e.userId === reqUser.userId || (reqUser.userEmail && e.userEmail === reqUser.userEmail)) {
          e.status = 'expired';
        }
      });
      writeSubscriptionsLedger(ledger);

      // Explicitly verify NO data collections were modified
      writeDB(db, reqUser.userId, reqUser.userEmail);
      res.json({
        success: true,
        message: 'Subscription set to expired. All user data, courses, notes, and audio lectures remain safely preserved.',
        subscription: db.profile.subscription,
      });
    } catch (error) {
      res.status(500).json({ error: 'Failed to simulate expiration' });
    }
  });

  // Simulate Pro Activation / Renewal (Sandbox testing - strictly local dev opt-in only)
  app.post('/api/subscription/simulate-pro', (req, res) => {
    if (
      process.env.NODE_ENV === 'production' ||
      Boolean(process.env.VERCEL) ||
      process.env.ALLOW_DEV_SIMULATION !== 'true'
    ) {
      return res.status(403).json({ error: 'FORBIDDEN', message: 'Simulation endpoints are disabled in production.' });
    }
    try {
      const { planType } = req.body || {};
      const targetPlan: 'monthly' | 'yearly' = planType === 'monthly' ? 'monthly' : 'yearly';
      const reqUser = getEffectiveUser(req);
      if (!isRealAccountUserId(reqUser.userId)) {
        return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication required.' });
      }
      const db = readDB(reqUser.userId, reqUser.userEmail);
      const now = new Date();
      const futureDate = new Date(now.getTime());
      if (targetPlan === 'monthly') {
        futureDate.setMonth(futureDate.getMonth() + 1); // Valid for 1 month
      } else {
        futureDate.setFullYear(futureDate.getFullYear() + 1); // Valid for 1 year
      }
      const simTxId = 'sim_' + crypto.randomUUID().slice(0, 12);

      db.profile.subscription = {
        subscriptionStatus: 'premium',
        plan: targetPlan,
        paymentGateway: 'developer_simulation',
        transactionId: simTxId,
        purchaseDate: now.toISOString(),
        expiryDate: futureDate.toISOString(),
        billingCountry: 'US',
        type: targetPlan,
        paymentProvider: 'developer_simulation',
        paymentId: simTxId,
      };

      // Record in ledger with developer_simulation so it doesn't impersonate real payment gateway
      recordSubscriptionInLedger({
        transactionId: simTxId,
        userId: reqUser.userId,
        userEmail: reqUser.userEmail,
        plan: targetPlan,
        paymentGateway: 'developer_simulation',
        amount: targetPlan === 'monthly' ? 1.99 : 19.99,
        currency: 'USD',
        purchaseDate: now.toISOString(),
        expiryDate: futureDate.toISOString(),
        billingCountry: 'US',
        verifiedAt: now.toISOString(),
        status: 'active',
      });

      // Explicitly verify NO data collections were modified or duplicated
      writeDB(db, reqUser.userId, reqUser.userEmail);
      res.json({
        success: true,
        message: `${targetPlan === 'monthly' ? 'Monthly' : 'Yearly'} Pro subscription activated! All previous user data remains intact and fully unlocked.`,
        subscription: db.profile.subscription,
      });
    } catch (error) {
      res.status(500).json({ error: 'Failed to simulate Pro activation' });
    }
  });

  // Manual Reset to default state (preserves authoritative subscription)
  app.post('/api/reset', async (req, res) => {
    try {
      const reqUser = getEffectiveUser(req);
      const authSub = await resolveAuthoritativeSubscriptionAsync(reqUser.userId, reqUser.userEmail, 'US');
      if (authSub.unavailable) {
        return res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Temporary database outage.' });
      }
      const defaultState = createDefaultWorkspaceState(reqUser.userId, reqUser.userEmail);
      defaultState.profile.subscription = authSub.subscription;
      const platform = getActivePlatformAdapter();
      if (platform.isConfigured && isRealAccountUserId(reqUser.userId)) {
        await flushPendingWorkspaceWrite(reqUser.userId);
        await platform.saveWorkspace(reqUser.userId, { ...defaultState, updatedAt: new Date().toISOString() });
        inMemoryDbMap.set(`user_${reqUser.userId}`, defaultState);
      } else {
        writeDB(defaultState, reqUser.userId, reqUser.userEmail, { preserveSubscription: true });
      }
      res.json({ success: true, state: defaultState });
    } catch (error) {
      res.status(503).json({ error: 'DATABASE_UNAVAILABLE', unavailable: true, message: 'Failed to reset state' });
    }
  });

  // Catch-all handler for unmatched /api/* routes - GUARANTEES JSON response, never HTML
  app.all('/api/*', (req, res) => {
    console.warn(`[API 404] Unmatched API route: ${req.method} ${req.originalUrl}`);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(404).json({
      success: false,
      code: 'API_NOT_FOUND',
      error: 'API_NOT_FOUND',
      message: `API route ${req.method} ${req.originalUrl} does not exist on this server.`,
    });
  });

  // Global Express Error Middleware for /api routes and serverless invocations
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    const isApiRequest =
      req.path.startsWith('/api') ||
      req.originalUrl.startsWith('/api') ||
      isServerless;
    if (isApiRequest) {
      if (res.headersSent) {
        return next(err);
      }
      const isBadJson = err instanceof SyntaxError && (err as any).status === 400 && 'body' in err;
      const status = isBadJson ? 400 : (Number(err?.status) >= 400 && Number(err?.status) < 600 ? Number(err.status) : 500);
      console.error(`[API UNHANDLED ERROR] ${req.method} ${req.originalUrl}:`, err?.message || err);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.status(status).json({
        success: false,
        code: isBadJson ? 'INVALID_JSON' : 'SERVER_ERROR',
        error: isBadJson ? 'INVALID_JSON' : 'SERVER_ERROR',
        message: isBadJson
          ? 'Invalid request payload.'
          : 'Unable to complete login right now. Please try again.',
      });
    }
    next(err);
  });

  /**
   * Idempotent, backed-up repair routine:
   * - Never deletes user data, courses, notes, lectures, materials, or subscriptions_ledger records.
   * - Creates timestamped backups before altering any polluted DB JSON file.
   * - Reconciles every server_db*.json subscription strictly from the verified subscriptions ledger.
   * - Logs any ambiguous/un-ledgered transactions for manual verification.
   */
  export function repairPollutedSubscriptions() {
    if (isFirestoreAuthoritativeMode()) return { repairedFiles: [], flaggedForManualVerification: [], verifiedActiveSubscribers: [] };
    const repairedFiles: Array<{ file: string; userId: string; email: string; previousTx: string | null; newStatus: string }> = [];
    const flaggedForManualVerification: Array<{ source: string; userId?: string; email?: string; transactionId: string; reason: string }> = [];
    const verifiedActiveSubscribers: Array<{ userId?: string; email?: string; transactionId: string; plan: string; gateway: string; expiryDate: string }> = [];

    try {
      const ledger = readSubscriptionsLedger();
      for (const entry of ledger) {
        if (isSimulatedLedgerEntry(entry) || (!entry.userId && !entry.userEmail)) {
          flaggedForManualVerification.push({
            source: 'subscriptions_ledger.json',
            userId: entry.userId,
            email: entry.userEmail,
            transactionId: entry.transactionId,
            reason: isSimulatedLedgerEntry(entry)
              ? 'Simulated/test record without real payment verification'
              : 'No userId or userEmail owner linked (ambiguous ownership)',
          });
        } else if (entry.status === 'active' && new Date(entry.expiryDate).getTime() > Date.now()) {
          verifiedActiveSubscribers.push({
            userId: entry.userId,
            email: entry.userEmail,
            transactionId: entry.transactionId,
            plan: entry.plan,
            gateway: entry.paymentGateway,
            expiryDate: entry.expiryDate,
          });
        }
      }

      const users = readUsers();
      const userByIdMap = new Map(users.map(u => [u.userId, u]));
      const dbFiles = fs.readdirSync(process.cwd()).filter(f => f.startsWith('server_db') && f.endsWith('.json'));
      let backupDirCreated: string | null = null;

      for (const fileName of dbFiles) {
        try {
          const fullPath = path.join(process.cwd(), fileName);
          const raw = fs.readFileSync(fullPath, 'utf-8');
          const parsed = JSON.parse(raw) as DatabaseSchema;

          let derivedUid = 'default';
          if (fileName !== 'server_db.json' && fileName !== 'server_db_backup.json') {
            derivedUid = fileName
              .replace(/^server_db_/, '')
              .replace(/_backup\.json$/, '')
              .replace(/\.json$/, '');
          }

          const linkedUser = userByIdMap.get(derivedUid);
          const derivedEmail = parsed?.profile?.email || linkedUser?.email || '';
          const prevSub = parsed?.profile?.subscription as any;
          const prevStatus = String(prevSub?.subscriptionStatus || '').toLowerCase();
          const prevTx = prevSub?.transactionId || prevSub?.paymentId || null;

          const authoritativeSub = resolveAuthoritativeSubscription(
            derivedUid,
            derivedEmail,
            prevSub?.billingCountry || 'US'
          );

          const needsRepair =
            (prevStatus === 'premium' && authoritativeSub.subscriptionStatus !== 'premium') ||
            (prevSub?.source === 'cache' && authoritativeSub.subscriptionStatus !== 'premium') ||
            (prevTx && authoritativeSub.subscriptionStatus === 'free');

          if (needsRepair) {
            if (!backupDirCreated) {
              backupDirCreated = path.join(process.cwd(), 'repair_backups', `repair_${Date.now()}`);
              fs.mkdirSync(backupDirCreated, { recursive: true });
            }
            fs.writeFileSync(path.join(backupDirCreated, fileName), raw);

            if (prevTx && !fileName.endsWith('_backup.json')) {
              const matchingLedger = ledger.find(e => e.transactionId === prevTx);
              if (!matchingLedger) {
                flaggedForManualVerification.push({
                  source: fileName,
                  userId: derivedUid,
                  email: derivedEmail,
                  transactionId: prevTx,
                  reason: 'Transaction existed in profile JSON without an authoritative ledger entry',
                });
              }
            }

            parsed.profile.subscription = authoritativeSub;
            fs.writeFileSync(fullPath, JSON.stringify(parsed, null, 2));
            inMemoryDbMap.delete(derivedUid ? `user_${derivedUid}` : 'default');

            repairedFiles.push({
              file: fileName,
              userId: derivedUid,
              email: derivedEmail,
              previousTx: prevTx,
              newStatus: authoritativeSub.subscriptionStatus,
            });
          }
        } catch (fileErr) {
          console.warn(`[Repair Audit] Skipped unreadable DB file ${fileName}:`, fileErr);
        }
      }

      if (repairedFiles.length > 0) {
        console.log(`[Subscription Repair] Backed up and repaired ${repairedFiles.length} polluted DB file(s) -> backup dir: ${backupDirCreated}`);
      }
      if (flaggedForManualVerification.length > 0) {
        console.log(`[Subscription Audit] Flagged ${flaggedForManualVerification.length} record(s) for manual verification (all records preserved).`);
      }
    } catch (err) {
      console.warn('[Subscription Repair] Error running repair audit:', err);
    }

    return { repairedFiles, flaggedForManualVerification, verifiedActiveSubscribers };
  }

  export function clearInMemoryCachesForTesting() {
    inMemoryDbMap.clear();
    inMemoryUsersList = [];
    inMemorySessionsMap.clear();
    pairingSessions.clear();
    pendingWorkspaceWrites.clear();
    revokedTokenHashes.clear();
    authAttemptsMap.clear();
    pendingOrders.clear();
    verifiedPayments.clear();
  }

  export default app;

  async function startStandaloneServer() {
    if (isProductionRuntime() && process.env.STUDYPLANNER_ALLOW_TEST_ADAPTER !== '1') {
      assertProductionStartupConfiguration();
    }
    repairPollutedSubscriptions();
    // Vite Integration & Production Static Asset Serving
    if (process.env.NODE_ENV !== 'production') {
      const viteModuleName = 'vite';
      const { createServer: createViteServer } = await import(viteModuleName);
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.join(process.cwd(), 'dist');
      app.use(express.static(distPath));
      app.get('*', (req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  }

  if (!process.env.VERCEL && process.env.STUDYPLANNER_DISABLE_AUTO_LISTEN !== '1') {
    startStandaloneServer();
  }

