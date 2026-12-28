import { DatabaseSchema, UserProfile, Course, TimetablePeriod, Assignment, Exam, Note, StudySession, AudioLecture, StudyMaterial } from '../types';
import { getInitialClientState } from '../defaultState';
import { getStoredEntitlement, saveStoredEntitlement, reconcileSubscription, isEntitlementActive, isSimulatedSubscription, isRealUserId } from './entitlement';
import { auth, db, canSyncToFirestore } from './firebase';
import { doc, setDoc } from 'firebase/firestore';
import { getAuthHeaders, getLocalAuthUser, getOrCreateAnonymousDeviceId } from './emailAuth';

export const PRIMARY_STORAGE_KEY = 'studyflow_db_state';
export const BACKUP_STORAGE_KEY = 'studyflow_db_state_backup';
export const UPDATED_AT_KEY = 'studyflow_db_state_updated_at';

/**
 * Checks whether a database schema contains any meaningful user-authored data
 * (as opposed to an empty, default-initialized state).
 */
export function hasMeaningfulData(state: DatabaseSchema | null | undefined): boolean {
  if (!state) return false;
  const courseCount = state.courses?.length || 0;
  const taskCount = state.assignments?.length || 0;
  const noteCount = state.notes?.length || 0;
  const examCount = state.exams?.length || 0;
  const timetableCount = state.timetable?.length || 0;
  const sessionCount = state.studySessions?.length || 0;
  const lectureCount = state.audioLectures?.length || 0;
  const materialCount = state.studyMaterials?.length || 0;

  if (
    courseCount +
    taskCount +
    noteCount +
    examCount +
    timetableCount +
    sessionCount +
    lectureCount +
    materialCount > 0
  ) {
    return true;
  }

  // Also consider non-default student profile names meaningful
  if (state.profile?.name && state.profile.name.trim() !== '' && state.profile.name.trim() !== 'Student') {
    return true;
  }
  if (state.profile?.email && state.profile.email.trim() !== '') {
    return true;
  }

  return false;
}

/**
 * Validates that an audio lecture is authentic user-uploaded data,
 * and not demo, fake, test, or placeholder content.
 */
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

/**
 * Safely sanitizes a database schema to ensure all collection arrays are initialized.
 */
export function sanitizeSchema(state: any): DatabaseSchema {
  const fallback = getInitialClientState();
  if (!state || typeof state !== 'object') return fallback;

  let sub = state.profile?.subscription || fallback.profile.subscription;
  if (sub && isSimulatedSubscription(sub)) {
    sub = fallback.profile.subscription;
  }

  return {
    profile: {
      ...(state.profile?.userId ? { userId: state.profile.userId } : {}),
      ...(state.profile?.id ? { id: state.profile.id } : {}),
      name: state.profile?.name || fallback.profile.name,
      email: state.profile?.email || fallback.profile.email,
      initials: state.profile?.initials || fallback.profile.initials,
      photoURL: state.profile?.photoURL || null,
      subscription: sub,
      aiUsage: state.profile?.aiUsage || fallback.profile.aiUsage,
      language: (() => {
        try {
          if (
            typeof window !== 'undefined' && (
              window.localStorage.getItem('studyflow_user_selected_language') === 'fr-FR' ||
              window.localStorage.getItem('studyflow_language') === 'fr-FR'
            )
          ) {
            return 'fr-FR';
          }
        } catch {
          // Ignore storage access errors in private browsing or restricted WebViews.
        }
        return state.profile?.language === 'fr-FR' ? 'fr-FR' : (state.profile?.language || 'en');
      })(),
    },
    courses: Array.isArray(state.courses) ? state.courses : [],
    timetable: Array.isArray(state.timetable) ? state.timetable : [],
    assignments: Array.isArray(state.assignments) ? state.assignments : [],
    exams: Array.isArray(state.exams) ? state.exams : [],
    notes: Array.isArray(state.notes) ? state.notes : [],
    studySessions: Array.isArray(state.studySessions) ? state.studySessions : [],
    audioLectures: Array.isArray(state.audioLectures) ? state.audioLectures.filter(isRealUserAudioLecture) : [],
    studyMaterials: Array.isArray(state.studyMaterials) ? state.studyMaterials : [],
  };
}

/**
 * Loads the client database state synchronously from browser storage.
 * Enforces cross-account isolation so another registered user's local cache is never returned.
 */
export function loadClientState(): DatabaseSchema | null {
  if (typeof window === 'undefined') return null;

  const currentUser = getLocalAuthUser();
  const currentUid = currentUser?.userId || currentUser?.uid;
  const localEntitlement = isRealUserId(currentUid) ? getStoredEntitlement(currentUid) : null;

  const isForeignRegisteredState = (parsed: any): boolean => {
    const stateUid = parsed?.profile?.userId || parsed?.profile?.id;
    if (!stateUid || stateUid === 'default' || String(stateUid).startsWith('anon_')) {
      return false;
    }
    return Boolean(currentUid && stateUid !== currentUid);
  };

  // 1. Try primary storage key
  try {
    const rawPrimary = localStorage.getItem(PRIMARY_STORAGE_KEY);
    if (rawPrimary) {
      const parsed = JSON.parse(rawPrimary);
      if (isForeignRegisteredState(parsed)) {
        return null;
      }
      const clean = sanitizeSchema(parsed);
      if (isRealUserId(currentUid) && !isEntitlementActive(clean.profile?.subscription) && clean.profile?.subscription?.subscriptionStatus !== 'free' && clean.profile?.subscription?.subscriptionStatus !== 'expired' && localEntitlement) {
        clean.profile.subscription = reconcileSubscription(clean.profile?.subscription, localEntitlement, { expectedUserId: currentUid });
      }
      // If legacy demo/fake audio lectures were pruned, save clean state back to storage immediately
      if (Array.isArray(parsed.audioLectures) && parsed.audioLectures.length !== clean.audioLectures.length) {
        try {
          localStorage.setItem(PRIMARY_STORAGE_KEY, JSON.stringify(clean));
          localStorage.setItem(BACKUP_STORAGE_KEY, JSON.stringify(clean));
        } catch (e) {}
      }
      return clean;
    }
  } catch (e) {
    console.warn('[Storage] Warning reading primary state from localStorage:', e);
  }

  // 2. Try backup storage key
  try {
    const rawBackup = localStorage.getItem(BACKUP_STORAGE_KEY);
    if (rawBackup) {
      const parsed = JSON.parse(rawBackup);
      if (isForeignRegisteredState(parsed)) {
        return null;
      }
      const clean = sanitizeSchema(parsed);
      if (isRealUserId(currentUid) && !isEntitlementActive(clean.profile?.subscription) && clean.profile?.subscription?.subscriptionStatus !== 'free' && clean.profile?.subscription?.subscriptionStatus !== 'expired' && localEntitlement) {
        clean.profile.subscription = reconcileSubscription(clean.profile?.subscription, localEntitlement, { expectedUserId: currentUid });
      }
      // Restore primary and backup keys from cleaned backup
      try {
        localStorage.setItem(PRIMARY_STORAGE_KEY, JSON.stringify(clean));
        localStorage.setItem(BACKUP_STORAGE_KEY, JSON.stringify(clean));
      } catch (err) {}
      return clean;
    }
  } catch (e) {
    console.warn('[Storage] Warning reading backup state from localStorage:', e);
  }

  return null;
}

/**
 * Persists the client database state to durable browser storage (Primary + Backup).
 */
export function saveClientState(
  state: DatabaseSchema,
  options?: { preserveEntitlementCache?: boolean }
): void {
  if (typeof window === 'undefined' || !state) return;

  const currentUser = getLocalAuthUser();
  const resolvedUid = state.profile?.userId || state.profile?.id || currentUser?.userId || currentUser?.uid;
  const resolvedEmail = state.profile?.email || currentUser?.email || undefined;

  const clean = sanitizeSchema(state);
  if (resolvedUid && !clean.profile.userId) {
    clean.profile.userId = resolvedUid;
  }

  const jsonStr = JSON.stringify(clean);

  // 1. Primary local storage write
  try {
    localStorage.setItem(PRIMARY_STORAGE_KEY, jsonStr);
  } catch (e) {
    console.warn('[Storage] Failed to save primary state to localStorage:', e);
  }

  // 2. Secondary redundant backup write
  try {
    localStorage.setItem(BACKUP_STORAGE_KEY, jsonStr);
    localStorage.setItem(UPDATED_AT_KEY, new Date().toISOString());
  } catch (e) {
    console.warn('[Storage] Failed to save backup state to localStorage:', e);
  }

  // 3. Dedicated entitlement persistence only when tied to a real authenticated userId
  if (clean.profile?.subscription && isRealUserId(resolvedUid)) {
    try {
      const preserveOnInactive = Boolean(
        options?.preserveEntitlementCache || (clean.profile.subscription as any).source === 'cache'
      );
      saveStoredEntitlement(
        clean.profile.subscription,
        'server',
        {
          userId: resolvedUid,
          userEmail: resolvedEmail,
        },
        { preserveOnInactive }
      );
    } catch (e) {
      console.warn('[Storage] Failed to save entitlement:', e);
    }
  }

  // 4. Firestore persistence only when Firebase Auth session is active and online
  if (canSyncToFirestore() && db && auth?.currentUser?.uid) {
    try {
      setDoc(doc(db, 'workspaces', auth.currentUser.uid), clean, { merge: true }).catch((err) => {
        console.warn('[Firestore] Non-blocking background save notice:', err);
      });
    } catch (fErr) {
      // Non-blocking
    }
  }
}

/**
 * Performs a comprehensive, non-destructive union merge between two database states.
 * Uses remote (server) subscription truth when present instead of blind local promotion.
 */
export function mergeDatabaseStates(
  local: DatabaseSchema | null | undefined,
  remote: DatabaseSchema | null | undefined
): DatabaseSchema {
  if (!local && !remote) return getInitialClientState();
  if (!local) return sanitizeSchema(remote);
  if (!remote) return sanitizeSchema(local);

  const cleanLocal = sanitizeSchema(local);
  const cleanRemote = sanitizeSchema(remote);

  // 1. Profile Merge
  const profileName = (cleanLocal.profile?.name && cleanLocal.profile.name !== 'Student')
    ? cleanLocal.profile.name
    : (cleanRemote.profile?.name || 'Student');

  const profileEmail = cleanRemote.profile?.email || cleanLocal.profile?.email || '';
  const profileInitials = cleanLocal.profile?.initials || cleanRemote.profile?.initials || 'ST';

  // Server (`remote`) subscription entitlement is authoritative over unverified local cache
  const sub = cleanRemote.profile?.subscription
    ? cleanRemote.profile.subscription
    : cleanLocal.profile?.subscription;

  // 2. Courses (Union by id)
  const courseMap = new Map<string, Course>();
  cleanRemote.courses.forEach((c) => {
    if (c && c.id) courseMap.set(c.id, c);
  });
  cleanLocal.courses.forEach((c) => {
    if (c && c.id) {
      if (!courseMap.has(c.id)) {
        courseMap.set(c.id, c);
      } else {
        courseMap.set(c.id, { ...courseMap.get(c.id)!, ...c });
      }
    }
  });

  // 3. Timetable (Union by id)
  const timetableMap = new Map<string, TimetablePeriod>();
  cleanRemote.timetable.forEach((t) => {
    if (t && t.id) timetableMap.set(t.id, t);
  });
  cleanLocal.timetable.forEach((t) => {
    if (t && t.id) {
      if (!timetableMap.has(t.id)) {
        timetableMap.set(t.id, t);
      } else {
        timetableMap.set(t.id, { ...timetableMap.get(t.id)!, ...t });
      }
    }
  });

  // 4. Assignments / Tasks (Union by id)
  const assignmentMap = new Map<string, Assignment>();
  cleanRemote.assignments.forEach((a) => {
    if (a && a.id) assignmentMap.set(a.id, a);
  });
  cleanLocal.assignments.forEach((a) => {
    if (a && a.id) {
      if (!assignmentMap.has(a.id)) {
        assignmentMap.set(a.id, a);
      } else {
        // Merge fields, local overrides status if changed
        assignmentMap.set(a.id, { ...assignmentMap.get(a.id)!, ...a });
      }
    }
  });

  // 5. Exams (Union by id)
  const examMap = new Map<string, Exam>();
  cleanRemote.exams.forEach((e) => {
    if (e && e.id) examMap.set(e.id, e);
  });
  cleanLocal.exams.forEach((e) => {
    if (e && e.id) {
      if (!examMap.has(e.id)) {
        examMap.set(e.id, e);
      } else {
        examMap.set(e.id, { ...examMap.get(e.id)!, ...e });
      }
    }
  });

  // 6. Notes (Union by id, preserving latest updatedAt)
  const notesMap = new Map<string, Note>();
  cleanRemote.notes.forEach((n) => {
    if (n && n.id) notesMap.set(n.id, n);
  });
  cleanLocal.notes.forEach((n) => {
    if (n && n.id) {
      const existing = notesMap.get(n.id);
      if (!existing) {
        notesMap.set(n.id, n);
      } else {
        const existingTs = new Date(existing.updatedAt || 0).getTime();
        const localTs = new Date(n.updatedAt || 0).getTime();
        notesMap.set(n.id, localTs >= existingTs ? { ...existing, ...n } : { ...n, ...existing });
      }
    }
  });

  // 7. Study Sessions (Union by id)
  const sessionMap = new Map<string, StudySession>();
  cleanRemote.studySessions.forEach((s) => {
    if (s && s.id) sessionMap.set(s.id, s);
  });
  cleanLocal.studySessions.forEach((s) => {
    if (s && s.id && !sessionMap.has(s.id)) {
      sessionMap.set(s.id, s);
    }
  });

  // 8. Audio Lectures (Union by id)
  const audioMap = new Map<string, AudioLecture>();
  cleanRemote.audioLectures.forEach((al) => {
    if (al && al.id) audioMap.set(al.id, al);
  });
  cleanLocal.audioLectures.forEach((al) => {
    if (al && al.id) {
      if (!audioMap.has(al.id)) {
        audioMap.set(al.id, al);
      } else {
        audioMap.set(al.id, { ...audioMap.get(al.id)!, ...al });
      }
    }
  });

  // 9. Study Materials (Union by id)
  const materialsMap = new Map<string, StudyMaterial>();
  cleanRemote.studyMaterials.forEach((sm) => {
    if (sm && sm.id) materialsMap.set(sm.id, sm);
  });
  cleanLocal.studyMaterials.forEach((sm) => {
    if (sm && sm.id) {
      if (!materialsMap.has(sm.id)) {
        materialsMap.set(sm.id, sm);
      } else {
        materialsMap.set(sm.id, { ...materialsMap.get(sm.id)!, ...sm });
      }
    }
  });

  const profileLanguage = (cleanLocal.profile?.language === 'fr-FR' || cleanRemote.profile?.language === 'fr-FR')
    ? 'fr-FR'
    : (cleanLocal.profile?.language || cleanRemote.profile?.language || 'en');

  return {
    profile: {
      ...cleanRemote.profile,
      ...cleanLocal.profile,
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

/**
 * Synchronizes client workspace state with the server.
 * Uses a non-destructive merge to guarantee that neither client nor server data is destroyed.
 */
export async function syncStateWithServer(state: DatabaseSchema): Promise<DatabaseSchema> {
  try {
    const authHeaders = getAuthHeaders();
    const res = await fetch('/api/state/sync', {
      method: 'POST',
      credentials: 'include',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ state }),
    });

    if (res.ok) {
      const serverState = (await res.json()) as DatabaseSchema;
      const merged = mergeDatabaseStates(state, serverState);
      saveClientState(merged, { preserveEntitlementCache: true });
      return merged;
    }
  } catch (err) {
    console.warn('[Sync] Non-fatal background sync warning:', err);
  }

  // Return saved client state if server is temporarily unreachable
  saveClientState(state, { preserveEntitlementCache: true });
  return state;
}
