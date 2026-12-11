export interface Subscription {
  subscriptionRecordId?: string | null;
  subscriptionStatus: 'free' | 'premium' | 'expired';
  status?: 'active' | 'cancelled' | 'expired' | 'refunded' | 'revoked' | 'suspended' | string | null;
  entitlementStatus?:
    | 'active'
    | 'cancelled_but_still_paid'
    | 'cancelled_paid_through'
    | 'expired'
    | 'refunded'
    | 'reversed'
    | 'pending'
    | 'suspended'
    | 'verification_unavailable'
    | 'requires_manual_review'
    | string
    | null;
  plan: 'free' | 'premium' | 'monthly' | 'yearly' | 'quarterly' | string | null;
  paymentGateway: 'razorpay' | 'paypal' | 'microsoft_store' | string | null;
  billingType?: 'one_time' | 'recurring' | null;
  providerMode?: 'live' | 'sandbox' | null;
  transactionId: string | null;
  subscriptionId?: string | null;
  paypalSubscriptionId?: string | null;
  razorpaySubscriptionId?: string | null;
  microsoftStoreTransactionId?: string | null;
  microsoftStoreOrderId?: string | null;
  productId?: string | null;
  orderId?: string | null;
  captureId?: string | null;
  billingPlanId?: string | null;
  payerId?: string | null;
  payerEmail?: string | null;
  grossAmount?: number | null;
  currency?: string | null;
  paymentStatus?: string | null;
  refundStatus?: 'none' | 'partial' | 'refunded' | 'reversed' | string | null;
  purchaseDate: string | null;
  startDate?: string | null;
  expiryDate: string | null;
  nextBillingDate?: string | null;
  cancelledAt?: string | null;
  billingCountry: string;
  type?: 'monthly' | 'yearly' | 'quarterly' | string | null; // For legacy compatibility
  paymentProvider?: string | null;
  paymentId?: string | null;
}

export interface MobileDevice {
  id: string;
  name: string;
  pairedAt: string;
  lastSyncedAt: string;
  status: 'connected' | 'disconnected';
  deviceToken: string;
}

export interface AiUsage {
  operationsCount: number;
  maxMonthlyOperations: number;
  minutesTranscribed: number;
  maxMonthlyMinutes: number;
  periodStart: string;
}

export interface UserProfile {
  name: string;
  email: string;
  initials: string;
  subscription: Subscription;
  id?: string;
  userId?: string;
  googleUid?: string;
  microsoftUid?: string;
  photoURL?: string | null;
  isGoogleLinked?: boolean;
  isMicrosoftLinked?: boolean;
  mobileDevice?: MobileDevice | null;
  aiUsage?: AiUsage;
  geminiApiKey?: string;
  language?: 'en' | 'fr-FR' | string;
}

export interface Course {
  id: string;
  name: string;
  color: string; // Tailwind bg color or hex
  code?: string;
  userId?: string;
  createdAt?: string;
  updatedAt?: string;
}

export type DayOfWeek = 'Monday' | 'Tuesday' | 'Wednesday' | 'Thursday' | 'Friday' | 'Saturday' | 'Sunday';

export interface TimetablePeriod {
  id: string;
  day: DayOfWeek;
  subject: string;
  startTime: string; // e.g. "09:00"
  endTime: string; // e.g. "10:30"
  courseId: string;
}

export interface Assignment {
  id: string;
  title: string;
  courseId: string;
  dueDate: string; // YYYY-MM-DD
  status: 'pending' | 'completed';
  priority: 'low' | 'medium' | 'high';
  description?: string;
}

export interface Exam {
  id: string;
  name: string;
  courseId: string;
  date: string; // YYYY-MM-DD HH:MM or YYYY-MM-DD
  status: 'upcoming' | 'completed';
  description?: string;
}

export interface Note {
  id: string;
  title: string;
  content: string;
  courseId?: string;
  updatedAt: string; // ISO string
}

export interface StudySession {
  id: string;
  durationMinutes: number;
  type: 'pomodoro' | 'custom' | 'break';
  date: string; // ISO date YYYY-MM-DD
  // Focus Mode & Subject Tracking fields (additive & backward-compatible):
  sessionId?: string;
  userId?: string;
  courseId?: string;
  subjectName?: string;
  startTime?: string;
  endTime?: string;
  plannedDurationMinutes?: number;
  actualFocusedDurationSeconds?: number;
  pausedDurationSeconds?: number;
  status?: 'completed' | 'cancelled' | 'interrupted';
  completed?: boolean;
  createdAt?: string;
}

export interface AudioLecture {
  id: string;
  userId?: string;
  courseId?: string;
  subjectName: string;
  section?: string; // Section / Chapter
  title: string; // Topic / Lecture Title
  audioDataUrl?: string; // Base64 or IndexedDB audio storage reference
  storageKey?: string; // Permanent cloud storage object key
  storageUrl?: string; // Permanent cloud storage URL / stream path
  audioUrl?: string; // Authenticated playback URL
  originalFileName: string;
  fileSize?: number; // bytes
  fileType?: string; // e.g., "audio/mp3", "audio/m4a"
  duration: number; // duration in seconds
  createdAt: string; // ISO timestamp
  updatedAt: string; // ISO timestamp

  // AI-generated fields (stored separately from original audio)
  transcript?: string;
  transcriptGeneratedAt?: string;
  studyNotes?: string;
  notes?: string;
  studyNotesGeneratedAt?: string;
  summary?: string;
  summaryGeneratedAt?: string;
  keyPoints?: string;
  keyPointsGeneratedAt?: string;
}

export interface StudyMaterial {
  id: string;
  materialId?: string; // Identifier alias
  userId?: string;
  subjectId?: string; // Course ID
  subjectName: string;
  topic?: string; // Chapter / Module / Unit
  name: string; // Document title / display name
  documentTitle?: string; // Title alias
  fileName?: string; // File name alias
  originalFileName: string;
  fileType: 'pdf' | 'doc' | 'docx' | 'jpg' | 'jpeg' | 'png' | 'webp' | 'txt' | 'csv' | string;
  mimeType: string;
  fileSize: number; // In bytes
  storagePath: string; // Cloud storage URL or permanent identifier
  storageKey?: string; // Permanent blob pathname/key
  storageUrl?: string; // Permanent public cloud storage URL
  downloadUrl?: string; // Direct download URL
  fileDataUrl?: string; // Offline/local preview cache
  uploadedAt: string; // ISO string
  createdAt: string; // ISO string
  updatedAt: string; // ISO string
  lastOpenedAt?: string;
  lastViewedPosition?: number;

  // Optional AI metadata - only generated upon explicit user button click
  summary?: string;
  summaryGeneratedAt?: string;
  studyNotes?: string;
  studyNotesGeneratedAt?: string;
  keyPoints?: string;
  keyPointsGeneratedAt?: string;
  extractedText?: string;
}

export interface DatabaseSchema {
  profile: UserProfile;
  courses: Course[];
  timetable: TimetablePeriod[];
  assignments: Assignment[];
  exams: Exam[];
  notes: Note[];
  studySessions: StudySession[];
  audioLectures?: AudioLecture[];
  studyMaterials?: StudyMaterial[];
}

export interface PlanLimits {
  tasks: number;
  courses: number;
  timetables: number; // Maximum 10 timetable entries
  assignments: number; // Maximum 10 assignments
  notes: number; // Maximum 10 notes
  exams: number; // Maximum 5 exams
  statsDays: number; // 7 days history limit for free plan
  studyMaterials: number; // Free allowance for study materials
  audioLectures: number; // Maximum 2 audio lectures for free plan
}

export const FREE_PLAN_LIMITS: PlanLimits = {
  tasks: 20,
  courses: 5,
  timetables: 10,
  assignments: 10,
  notes: 10,
  exams: 5,
  statsDays: 7,
  studyMaterials: 5,
  audioLectures: 2,
};
