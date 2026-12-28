import React, { useState, useEffect } from 'react';
import { motion } from 'motion/react';
import { 
  Search, 
  Plus, 
  Bell, 
  Sparkles, 
  AlertCircle, 
  Loader2, 
  RefreshCw,
  Menu,
  LayoutDashboard,
  Calendar,
  CheckSquare,
  Clock,
  Globe,
  ShieldCheck
} from 'lucide-react';
import { useTranslation, Language } from './lib/i18n';

import Sidebar from './components/Sidebar';
import DashboardView from './components/DashboardView';
import SubjectsView from './components/SubjectsView';
import CalendarView from './components/CalendarView';
import TimetableView from './components/TimetableView';
import AssignmentsView from './components/AssignmentsView';
import ExamsView from './components/ExamsView';
import NotesView from './components/NotesView';
import StudyTimerView from './components/StudyTimerView';
import { StudyErrorBoundary } from './components/StudyErrorBoundary';
import AudioLecturesView from './components/AudioLecturesView';
import ProgressView from './components/ProgressView';
import SettingsView from './components/SettingsView';
import PrivacyPolicyView from './components/PrivacyPolicyView';
import MobileCompanionView from './components/MobileCompanionView';
import MobilePairingPage from './components/MobilePairingPage';
import MobileHomeView from './components/MobileHomeView';
import AdminOperationsView from './components/AdminOperationsView';

import UpgradeModal from './components/UpgradeModal';
import QuickAddModal from './components/QuickAddModal';
import LimitReachedDialog from './components/LimitReachedDialog';
import RestoreSubscriptionModal from './components/RestoreSubscriptionModal';

import { 
  DatabaseSchema, 
  UserProfile, 
  Course, 
  TimetablePeriod, 
  Assignment, 
  Exam, 
  Note, 
  StudySession, 
  AudioLecture,
  StudyMaterial,
  Subscription,
  FREE_PLAN_LIMITS
} from './types';
import { getInitialClientState } from './defaultState';
import { auth, db, canSyncToFirestore } from './lib/firebase';
import { 
  AuthUserProfile,
  getLocalAuthUser, 
  clearLocalAuthUser, 
  associateLocalDataWithEmailAccount,
  checkCurrentAuth,
  getAuthHeaders,
  getOrCreateAnonymousDeviceId,
  handleSignOut as performSignOut,
  AUTH_SESSION_STORAGE_KEY
} from './lib/emailAuth';
import {
  loadClientState,
  saveClientState,
  mergeDatabaseStates,
  hasMeaningfulData,
  sanitizeSchema,
} from './lib/storage';
import EmailAuthModal from './components/EmailAuthModal';
import ProtectPlannerMigrationModal from './components/ProtectPlannerMigrationModal';
import AuthScreen from './components/AuthScreen';
import { 
  detectExistingUserData, 
  ExistingUserDataSummary, 
  MIGRATION_DISMISSED_KEY 
} from './lib/migration';
import { doc, getDoc } from 'firebase/firestore';
import {
  getStoredEntitlement,
  isEntitlementActive,
  saveStoredEntitlement,
  clearStoredEntitlement,
  reconcileSubscription,
  syncEntitlementToBackend,
  fetchAccountEntitlementFromBackend,
  fetchAccountEntitlementDetailed,
  isRealUserId,
  createFreeSubscription,
  EntitlementResolutionState,
  deriveEntitlementState,
} from './lib/entitlement';
import { getSavedBillingCountry } from './lib/paymentConfig';

export default function App() {
  const { t, language, setLanguage } = useTranslation();
  const [activeTab, setActiveTab] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const urlParams = new URLSearchParams(window.location.search);
      const token = urlParams.get('token') || urlParams.get('pairToken');
      if (token || window.location.pathname.includes('/mobile-pair')) {
        return 'mobile-pair';
      }
      if (window.location.pathname === '/privacy') {
        return 'privacy';
      }
    }
    return 'dashboard';
  });

  const [pairingToken, setPairingToken] = useState<string | null>(() => {
    if (typeof window !== 'undefined') {
      const urlParams = new URLSearchParams(window.location.search);
      const token = urlParams.get('token') || urlParams.get('pairToken');
      if (token || window.location.pathname.includes('/mobile-pair')) {
        return token || '';
      }
    }
    return null;
  });
  // Initialize state synchronously from resilient dual-key local storage so data is immediately available
  const [dbState, setDbState] = useState<DatabaseSchema | null>(() => loadClientState());
  const [isLoading, setIsLoading] = useState<boolean>(() => !loadClientState());
  const [dataReady, setDataReady] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [authUser, setAuthUser] = useState<AuthUserProfile | null>(() => getLocalAuthUser());
  const [isAdmin, setIsAdmin] = useState<boolean>(false);
  const [isCheckingSession, setIsCheckingSession] = useState<boolean>(true);
  const [entitlementState, setEntitlementState] = useState<EntitlementResolutionState>('loading');
  const [isEmailAuthOpen, setIsEmailAuthOpen] = useState<boolean>(false);
  const [migrationSummary, setMigrationSummary] = useState<ExistingUserDataSummary | null>(null);
  const [isMigrationModalOpen, setIsMigrationModalOpen] = useState<boolean>(false);

  // Check server-authoritative admin privileges for the signed-in user (never exposes admin UI to students)
  useEffect(() => {
    let active = true;
    if (!authUser) {
      setIsAdmin(false);
      setActiveTab((prev) => (prev === 'admin-ops' ? 'dashboard' : prev));
      return;
    }

    fetch('/api/admin/me', {
      credentials: 'include',
      headers: getAuthHeaders(),
    })
      .then((res) => (res.ok ? res.json() : { isAdmin: false }))
      .then((data) => {
        if (!active) return;
        const allowed = Boolean(data?.isAdmin);
        setIsAdmin(allowed);
        if (!allowed) {
          setActiveTab((prev) => (prev === 'admin-ops' ? 'dashboard' : prev));
        }
      })
      .catch(() => {
        if (active) setIsAdmin(false);
      });

    return () => {
      active = false;
    };
  }, [authUser?.userId, authUser?.uid, authUser?.email]);

  // Complete returning PayPal hosted checkout redirects (?paypal_checkout=success&token=ORDER_ID or ?paypal_subscription=success&subscription_id=I-...)
  useEffect(() => {
    if (!authUser || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const ppOrderStatus = params.get('paypal_checkout');
    const ppSubStatus = params.get('paypal_subscription');
    if (!ppOrderStatus && !ppSubStatus) return;

    const cleanPayPalReturnUrl = () => {
      const nextUrl = new URL(window.location.href);
      for (const k of ['paypal_checkout', 'paypal_subscription', 'token', 'PayerID', 'subscription_id', 'ba_token', 'plan']) {
        nextUrl.searchParams.delete(k);
      }
      window.history.replaceState({}, '', `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`);
    };

    if (ppOrderStatus === 'cancelled' || ppSubStatus === 'cancelled') {
      cleanPayPalReturnUrl();
      return;
    }

    const uid = authUser.userId || authUser.uid;
    if (!isRealUserId(uid)) return;

    const headers: Record<string, string> = {
      ...getAuthHeaders(),
      'Content-Type': 'application/json',
    };
    if (uid) headers['x-user-id'] = uid;
    if (authUser.email) headers['x-user-email'] = authUser.email;

    const finalizeVerifiedSubscription = async (verifiedSub?: Subscription | null) => {
      const detailed = await fetchAccountEntitlementDetailed(uid, authUser.email || undefined);
      const effectiveSub =
        (detailed.hasActiveSubscription && detailed.subscription && isEntitlementActive(detailed.subscription))
          ? detailed.subscription
          : verifiedSub;

      if (effectiveSub && isEntitlementActive(effectiveSub)) {
        saveStoredEntitlement(effectiveSub, 'server', {
          userId: uid,
          userEmail: authUser.email || undefined,
        });
        setDbState((prev) => {
          if (!prev) return prev;
          const next: DatabaseSchema = {
            ...prev,
            profile: {
              ...prev.profile,
              subscription: effectiveSub,
            },
          };
          saveClientState(next);
          return next;
        });
        setEntitlementState('verified_premium');
      }
    };

    if (ppOrderStatus === 'success') {
      const orderToken = (params.get('token') || params.get('orderId') || '').trim();
      const planParam = (params.get('plan') || 'monthly').trim();
      if (!orderToken) {
        cleanPayPalReturnUrl();
        return;
      }
      fetch('/api/subscription/verify-payment', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          orderId: orderToken,
          provider: 'paypal',
          planType: planParam === 'yearly' || planParam === 'quarterly' ? planParam : 'monthly',
          billingCountry: getSavedBillingCountry() || 'US',
          userId: uid,
          userEmail: authUser.email,
        }),
      })
        .then(async (res) => {
          const text = await res.text();
          try { return res.ok ? JSON.parse(text) : null; } catch { return null; }
        })
        .then(async (data) => {
          if (data?.subscription) {
            await finalizeVerifiedSubscription(data.subscription);
          }
        })
        .catch(() => {})
        .finally(cleanPayPalReturnUrl);
      return;
    }

    if (ppSubStatus === 'success') {
      const subId = (params.get('subscription_id') || params.get('subscriptionId') || '').trim();
      if (!subId) {
        cleanPayPalReturnUrl();
        return;
      }
      fetch('/api/subscription/paypal/activate-subscription', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({ subscriptionId: subId }),
      })
        .then(async (res) => {
          const text = await res.text();
          try { return res.ok ? JSON.parse(text) : null; } catch { return null; }
        })
        .then(async (data) => {
          if (data?.subscription) {
            await finalizeVerifiedSubscription(data.subscription);
          }
        })
        .catch(() => {})
        .finally(cleanPayPalReturnUrl);
    }
  }, [authUser?.userId, authUser?.uid, authUser?.email]);

  // Check on mount if existing unmigrated data exists and needs account protection
  useEffect(() => {
    try {
      const summary = detectExistingUserData();
      if (summary.hasExistingData && !summary.isMigrated && !getLocalAuthUser()) {
        setMigrationSummary(summary);
        const isDismissed = typeof window !== 'undefined' ? sessionStorage.getItem(MIGRATION_DISMISSED_KEY) : null;
        if (!isDismissed) {
          setIsMigrationModalOpen(true);
        }
      }
    } catch (e) {
      console.warn('[Migration Check] Notice:', e);
    }
  }, []);

  // Check and query active session and subscription linked to authenticated Study Planner account
  useEffect(() => {
    let isMounted = true;
    setIsCheckingSession(true);
    setEntitlementState('loading');

    checkCurrentAuth()
      .then(async (authResult) => {
        if (!isMounted) return;
        if (authResult?.user) {
          const authUid = authResult.user.userId || authResult.user.uid;
          const authServerVerified = Boolean(
            authResult.entitlementVerified !== false &&
            !authResult.verificationUnavailable &&
            !authResult.unavailable
          );
          const cachedUserEntitlement = getStoredEntitlement(authUid);
          setAuthUser(authResult.user);

          const reconciledAuthSub = reconcileSubscription(
            authResult.subscription || null,
            cachedUserEntitlement,
            { serverVerified: authServerVerified, expectedUserId: authUid }
          );
          // Only overwrite/clear cached entitlement when server verification actually succeeded (never wipe on outage)
          if (authServerVerified) {
            saveStoredEntitlement(reconciledAuthSub, 'server', {
              userId: authUid,
              userEmail: authResult.user.email || undefined,
            });
          } else if (isEntitlementActive(reconciledAuthSub)) {
            saveStoredEntitlement(
              reconciledAuthSub,
              'server',
              { userId: authUid, userEmail: authResult.user.email || undefined },
              { preserveOnInactive: true }
            );
          }

          // Resolve BOTH /api/state AND /api/subscription/account-status before unlocking workspace/plan UI (zero Free Plan flash)
          try {
            const [stateResult, accountEntitlementResult] = await Promise.all([
              fetch('/api/state', {
                credentials: 'include',
                headers: getAuthHeaders(),
              }).catch(() => null),
              fetchAccountEntitlementDetailed(authUid, authResult.user.email || undefined).catch(() => ({
                subscription: null,
                verified: false,
                unavailable: true,
              })),
            ]);

            if (!isMounted) return;

            const accountVerified = Boolean(
              accountEntitlementResult.verified && !accountEntitlementResult.unavailable
            );
            const accountUnavailable = Boolean(accountEntitlementResult.unavailable);

            if (stateResult && stateResult.ok) {
              const serverState = (await stateResult.json()) as DatabaseSchema;
              const localState = loadClientState();
              const isSameRegisteredUser =
                !localState?.profile?.userId ||
                localState.profile.userId === authUid ||
                localState.profile.userId.startsWith('anon_');

              const merged =
                isSameRegisteredUser && hasMeaningfulData(localState) && !hasMeaningfulData(serverState)
                  ? mergeDatabaseStates(localState, serverState)
                  : sanitizeSchema(serverState);

              let effectiveSub = accountEntitlementResult.subscription || null;
              let effectiveVerified = accountVerified;
              let effectiveUnavailable = accountUnavailable;

              if (!isEntitlementActive(effectiveSub)) {
                if (accountVerified) {
                  // Authoritative account-status succeeded; only defer to session/workspace if they also verified active
                  effectiveSub = isEntitlementActive(authResult.subscription)
                    ? authResult.subscription
                    : isEntitlementActive(serverState.profile?.subscription)
                      ? serverState.profile.subscription
                      : effectiveSub;
                } else {
                  // Outage on account-status: preserve active subscription from authResult, serverState, or local cache
                  effectiveSub = isEntitlementActive(authResult.subscription)
                    ? authResult.subscription
                    : isEntitlementActive(serverState.profile?.subscription)
                      ? serverState.profile.subscription
                      : null;
                  effectiveVerified = effectiveVerified || (authServerVerified && isEntitlementActive(effectiveSub));
                }
              }

              merged.profile.subscription = reconcileSubscription(
                effectiveSub,
                getStoredEntitlement(authUid),
                { serverVerified: effectiveVerified, expectedUserId: authUid }
              );

              if (effectiveVerified && !effectiveUnavailable) {
                saveStoredEntitlement(merged.profile.subscription, 'server', {
                  userId: authUid,
                  userEmail: authResult.user.email || undefined,
                });
              } else {
                saveStoredEntitlement(
                  merged.profile.subscription,
                  'server',
                  { userId: authUid, userEmail: authResult.user.email || undefined },
                  { preserveOnInactive: true }
                );
              }

              merged.profile.userId = authUid;
              merged.profile.name =
                authResult.user.username || authResult.user.name || authResult.user.displayName || merged.profile.name;
              merged.profile.email = authResult.user.email || merged.profile.email;
              setDbState(merged);
              saveClientState(merged, { preserveEntitlementCache: effectiveUnavailable || !effectiveVerified });
              setEntitlementState(
                deriveEntitlementState({
                  isChecking: false,
                  subscription: merged.profile.subscription,
                  serverVerified: effectiveVerified,
                  verificationUnavailable: effectiveUnavailable,
                })
              );
            } else {
              // Temporary /api/state outage (503 / network error): keep cached workspace & active Premium cache untouched
              const fallbackBase = loadClientState() || getInitialClientState();
              fallbackBase.profile.userId = authUid;
              const bestSubSource = accountVerified
                ? accountEntitlementResult.subscription
                : (authResult.subscription || fallbackBase.profile.subscription);
              fallbackBase.profile.subscription = reconcileSubscription(
                bestSubSource,
                getStoredEntitlement(authUid),
                { serverVerified: accountVerified, expectedUserId: authUid }
              );
              setDbState(fallbackBase);
              saveClientState(fallbackBase, { preserveEntitlementCache: !accountVerified || accountUnavailable });
              setEntitlementState(
                deriveEntitlementState({
                  isChecking: false,
                  subscription: fallbackBase.profile.subscription,
                  serverVerified: accountVerified,
                  verificationUnavailable: !accountVerified || true,
                })
              );
            }
          } catch (fetchErr) {
            console.warn('[Auth] Server state fetch warning:', fetchErr);
            const fallbackBase = loadClientState() || getInitialClientState();
            fallbackBase.profile.userId = authUid;
            fallbackBase.profile.subscription = reconcileSubscription(
              authResult.subscription || fallbackBase.profile.subscription,
              getStoredEntitlement(authUid),
              { serverVerified: false, expectedUserId: authUid }
            );
            setDbState(fallbackBase);
            saveClientState(fallbackBase, { preserveEntitlementCache: true });
            setEntitlementState(
              deriveEntitlementState({
                isChecking: false,
                subscription: fallbackBase.profile.subscription,
                serverVerified: false,
                verificationUnavailable: true,
              })
            );
          }
        } else {
          setAuthUser(null);
          clearLocalAuthUser();
          clearStoredEntitlement();
          setDbState((prev) => prev || getInitialClientState());
          setEntitlementState('verified_free');
        }
      })
      .catch((err) => {
        console.warn('[Auth] Initial session check notice:', err);
        if (isMounted) {
          const cached = getLocalAuthUser();
          if (cached) {
            const cachedUid = cached.userId || cached.uid;
            setAuthUser(cached);
            const localCached = loadClientState() || getInitialClientState();
            localCached.profile.subscription = reconcileSubscription(
              localCached.profile.subscription,
              getStoredEntitlement(cachedUid),
              { serverVerified: false, expectedUserId: cachedUid }
            );
            setDbState(localCached);
            saveClientState(localCached, { preserveEntitlementCache: true });
            setEntitlementState(
              deriveEntitlementState({
                isChecking: false,
                subscription: localCached.profile.subscription,
                serverVerified: false,
                verificationUnavailable: true,
              })
            );
          } else {
            setAuthUser(null);
            clearLocalAuthUser();
            clearStoredEntitlement();
            setDbState((prev) => prev || getInitialClientState());
            setEntitlementState('verified_free');
          }
        }
      })
      .finally(() => {
        if (isMounted) {
          setIsCheckingSession(false);
          setDataReady(true);
          setIsLoading(false);
        }
      });

    return () => {
      isMounted = false;
    };
  }, []);

  // Sync route and document title
  useEffect(() => {
    const handlePopState = () => {
      if (window.location.pathname === '/privacy') {
        setActiveTab('privacy');
      } else {
        setActiveTab('dashboard');
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Automatically re-verify Premium entitlement when Microsoft Store PWA resumes from background or regains network
  useEffect(() => {
    const activeUid = authUser?.userId || authUser?.uid;
    if (!isRealUserId(activeUid)) return;

    let inFlight = false;
    const refreshEntitlement = async () => {
      if (inFlight || document.visibilityState === 'hidden') return;
      inFlight = true;
      try {
        const detailed = await fetchAccountEntitlementDetailed(activeUid, authUser?.email || undefined);
        if (!detailed.verified || detailed.unavailable) {
          setEntitlementState((prev) => (prev === 'verified_premium' ? prev : 'verification_unavailable'));
          return;
        }
        const nextSub = reconcileSubscription(
          detailed.subscription,
          getStoredEntitlement(activeUid),
          { serverVerified: true, expectedUserId: activeUid }
        );
        setDbState((prev) => {
          if (!prev) return prev;
          const updated: DatabaseSchema = {
            ...prev,
            profile: {
              ...prev.profile,
              subscription: nextSub,
            },
          };
          saveClientState(updated);
          return updated;
        });
        setEntitlementState(
          deriveEntitlementState({
            isChecking: false,
            subscription: nextSub,
            serverVerified: true,
            verificationUnavailable: false,
          })
        );
      } catch {
        // Preserve current state on transient outage
      } finally {
        inFlight = false;
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        refreshEntitlement();
      }
    };
    const handleOnline = () => {
      refreshEntitlement();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
    };
  }, [authUser?.userId, authUser?.uid, authUser?.email]);

  const handleAuthSuccess = async (user: AuthUserProfile, hasActiveSubscription?: boolean, subscription?: any) => {
    const authUid = user.userId || user.uid;
    // Keep loading gate active while workspace & authoritative subscription load (prevents Free Plan flash)
    setIsCheckingSession(true);
    setEntitlementState('loading');

    try {
      // Inspect current local workspace before clearing/associating
      const currentLocal = loadClientState();
      const localUid = currentLocal?.profile?.userId || currentLocal?.profile?.id;
      const belongsToDifferentRegisteredUser = Boolean(
        isRealUserId(localUid) && localUid !== authUid
      );

      if (belongsToDifferentRegisteredUser) {
        clearStoredEntitlement();
      }

      const reconciledIncomingSub = reconcileSubscription(
        subscription || null,
        null,
        { serverVerified: true, expectedUserId: authUid }
      );

      if (isEntitlementActive(reconciledIncomingSub)) {
        saveStoredEntitlement(reconciledIncomingSub, 'server', {
          userId: authUid,
          userEmail: user.email || undefined,
        });
      } else {
        const existingForUser = getStoredEntitlement(authUid);
        if (!existingForUser) {
          clearStoredEntitlement();
        }
      }

      const isAnonymousWorkspace = !localUid || String(localUid).startsWith('anon_') || localUid === 'default';
      const hasGuestWork = !belongsToDifferentRegisteredUser && isAnonymousWorkspace && hasMeaningfulData(currentLocal);

      try {
        // Authoritatively fetch user's database state from server using authenticated headers
        const res = await fetch('/api/state', {
          credentials: 'include',
          headers: {
            ...getAuthHeaders(),
            'Content-Type': 'application/json',
            ...(authUid ? { 'x-user-id': authUid } : {}),
            ...(user.email ? { 'x-user-email': user.email } : {}),
          },
        });

        if (res.ok) {
          const serverData = (await res.json()) as DatabaseSchema;
          let finalState: DatabaseSchema;

          if (hasGuestWork) {
            // First-time signup from anonymous workspace: safely merge guest tasks/notes only (subscription remains server-derived)
            finalState = mergeDatabaseStates(currentLocal, serverData);
            await associateLocalDataWithEmailAccount(user, finalState);
          } else {
            // Existing account login: load user's own isolated data from server
            finalState = sanitizeSchema(serverData);
          }

          let verifiedForSave = true;
          let isUnavailable = false;
          if (isEntitlementActive(reconciledIncomingSub)) {
            finalState.profile.subscription = reconciledIncomingSub;
          } else if (isEntitlementActive(serverData.profile?.subscription)) {
            finalState.profile.subscription = reconcileSubscription(
              serverData.profile.subscription,
              getStoredEntitlement(authUid),
              { serverVerified: true, expectedUserId: authUid }
            );
          } else {
            const detailed = await fetchAccountEntitlementDetailed(authUid, user.email || undefined);
            verifiedForSave = Boolean(detailed.verified && !detailed.unavailable);
            isUnavailable = Boolean(detailed.unavailable);
            finalState.profile.subscription = reconcileSubscription(
              detailed.subscription || serverData.profile?.subscription,
              getStoredEntitlement(authUid),
              { serverVerified: verifiedForSave, expectedUserId: authUid }
            );
          }

          if (verifiedForSave && !isUnavailable) {
            saveStoredEntitlement(finalState.profile.subscription, 'server', {
              userId: authUid,
              userEmail: user.email || undefined,
            });
          } else {
            saveStoredEntitlement(
              finalState.profile.subscription,
              'server',
              { userId: authUid, userEmail: user.email || undefined },
              { preserveOnInactive: true }
            );
          }

          finalState.profile.name = user.displayName || user.name || finalState.profile.name;
          finalState.profile.userId = authUid;
          setDbState(finalState);
          saveClientState(finalState, { preserveEntitlementCache: !verifiedForSave || isUnavailable });
          setAuthUser(user);
          setIsLoading(false);
          setDataReady(true);
          setEntitlementState(
            deriveEntitlementState({
              isChecking: false,
              subscription: finalState.profile.subscription,
              serverVerified: verifiedForSave,
              verificationUnavailable: isUnavailable,
            })
          );
          return;
        }
      } catch (err) {
        console.warn('[Auth Success] Error loading user workspace state from server:', err);
      }

      // Fallback ONLY if server is temporarily unreachable
      const baseState = belongsToDifferentRegisteredUser ? getInitialClientState() : (dbState || getInitialClientState());
      const next: DatabaseSchema = {
        ...baseState,
        profile: {
          ...baseState.profile,
          name: user.displayName || user.name || baseState.profile.name,
          userId: authUid,
          subscription: reconcileSubscription(
            subscription,
            getStoredEntitlement(authUid),
            { serverVerified: false, expectedUserId: authUid }
          ),
        },
      };
      setDbState(next);
      saveClientState(next, { preserveEntitlementCache: true });
      setAuthUser(user);
      setIsLoading(false);
      setDataReady(true);
      setEntitlementState(
        deriveEntitlementState({
          isChecking: false,
          subscription: next.profile.subscription,
          serverVerified: false,
          verificationUnavailable: true,
        })
      );
    } finally {
      setIsCheckingSession(false);
    }
  };

  const handleMigrationSuccess = (user: AuthUserProfile, migratedState: DatabaseSchema) => {
    setAuthUser(user);
    setDbState(migratedState);
    saveClientState(migratedState);
    setIsMigrationModalOpen(false);
    setMigrationSummary((prev) => prev ? { ...prev, isMigrated: true, hasExistingData: false } : null);
  };

  const handleDismissMigration = () => {
    try {
      sessionStorage.setItem(MIGRATION_DISMISSED_KEY, 'true');
    } catch (e) {}
    setIsMigrationModalOpen(false);
  };

  const handleSignOut = async () => {
    try {
      await performSignOut();
    } catch (e) {}
    clearLocalAuthUser();
    clearStoredEntitlement();
    setAuthUser(null);

    // Cross-account isolation: Reset active workspace to clean initial state
    // so that signing out does not leave private tasks/exams exposed or cause them
    // to leak into the next user's account.
    const cleanGuestState = getInitialClientState();
    setDbState(cleanGuestState);
    saveClientState(cleanGuestState);
  };

  const handleNavigateToPrivacy = () => {
    if (window.location.pathname !== '/privacy') {
      window.history.pushState({}, '', '/privacy');
    }
    setActiveTab('privacy');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleNavigateToHome = () => {
    if (window.location.pathname !== '/') {
      window.history.pushState({}, '', '/');
    }
    setActiveTab('dashboard');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Global search query
  const [globalSearchQuery, setGlobalSearchQuery] = useState<string>('');

  // Modals & Navigation state
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState<boolean>(false);
  const [isUpgradeOpen, setIsUpgradeOpen] = useState<boolean>(false);
  const [isRestoreOpen, setIsRestoreOpen] = useState<boolean>(false);
  const [isQuickAddOpen, setIsQuickAddOpen] = useState<boolean>(false);
  const [quickAddDefaultType, setQuickAddDefaultType] = useState<'task' | 'class' | 'note' | 'exam'>('task');
  const [isLimitDialogOpen, setIsLimitDialogOpen] = useState<boolean>(false);
  const [limitType, setLimitType] = useState<'assignments' | 'exams' | 'notes' | 'courses' | 'timetables' | 'audioLectures' | 'studyMaterials'>('assignments');

  // Helper to persist state to LocalStorage (both primary & backup keys) and guarded Firestore
  const persistState = async (
    newState: DatabaseSchema,
    options?: { preserveEntitlementCache?: boolean }
  ) => {
    if (!newState) return;
    const preserveCache =
      options?.preserveEntitlementCache !== undefined
        ? Boolean(options.preserveEntitlementCache)
        : entitlementState !== 'verified_free';
    saveClientState(newState, { preserveEntitlementCache: preserveCache });

    const uid = newState?.profile?.userId || authUser?.userId || authUser?.uid;
    const email = newState?.profile?.email || authUser?.email || undefined;
    if (newState?.profile?.subscription && isRealUserId(uid)) {
      saveStoredEntitlement(
        newState.profile.subscription,
        'server',
        {
          userId: uid,
          userEmail: email,
        },
        { preserveOnInactive: preserveCache }
      );
    }
  };

  // Keep a reference to current dbState for visibilitychange and beforeunload flushing
  const dbStateRef = React.useRef(dbState);
  useEffect(() => {
    dbStateRef.current = dbState;
  }, [dbState]);

  // Page lifecycle persistence: flush state on unload or when tab/browser goes into background
  useEffect(() => {
    const handleFlush = () => {
      if (dbStateRef.current) {
        saveClientState(dbStateRef.current);
      }
    };
    window.addEventListener('beforeunload', handleFlush);
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handleFlush();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('beforeunload', handleFlush);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  // Manual / retry state refresh with server-authoritative subscription reconciliation
  const fetchState = async () => {
    const localUser = getLocalAuthUser();
    const currentUid = localUser?.userId || localUser?.uid || authUser?.userId || authUser?.uid;
    const initialLocal = loadClientState();
    if (!initialLocal) {
      setIsLoading(true);
    }
    setError(null);
    try {
      const localEntitlement = isRealUserId(currentUid) ? getStoredEntitlement(currentUid) : null;
      const localCached = loadClientState();

      // 1. Try Express Backend API
      const response = await fetch('/api/state', {
        credentials: 'include',
        headers: getAuthHeaders(),
      }).catch(() => null);

      if (response && response.ok) {
        const serverData = (await response.json()) as DatabaseSchema;
        const detailed = isRealUserId(currentUid)
          ? await fetchAccountEntitlementDetailed(currentUid, localUser?.email || authUser?.email || undefined)
          : { subscription: serverData.profile?.subscription || null, verified: true, unavailable: false };

        const verifiedNow = Boolean(detailed.verified && !detailed.unavailable);
        const unavailableNow = Boolean(detailed.unavailable);

        serverData.profile.subscription = reconcileSubscription(
          detailed.subscription || serverData?.profile?.subscription,
          localEntitlement,
          { serverVerified: verifiedNow, expectedUserId: currentUid }
        );

        const localHas = hasMeaningfulData(localCached);
        const serverHas = hasMeaningfulData(serverData);

        let finalState: DatabaseSchema;
        if (localHas && !serverHas) {
          finalState = mergeDatabaseStates(localCached, serverData);
          fetch('/api/state/sync', {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              ...getAuthHeaders(),
            },
            body: JSON.stringify({ state: finalState }),
          }).catch((err) => console.warn('[Sync] Non-blocking server hydration notice:', err));
        } else if (localHas && serverHas) {
          finalState = mergeDatabaseStates(localCached, serverData);
        } else if (!localHas && serverHas) {
          finalState = sanitizeSchema(serverData);
        } else {
          finalState = sanitizeSchema(localCached || serverData);
        }

        finalState.profile.subscription = serverData.profile.subscription;
        if (isRealUserId(currentUid)) {
          finalState.profile.userId = currentUid;
        }
        setDbState(finalState);
        persistState(finalState, { preserveEntitlementCache: unavailableNow || !verifiedNow });
        setEntitlementState(
          deriveEntitlementState({
            isChecking: false,
            subscription: finalState.profile.subscription,
            serverVerified: verifiedNow,
            verificationUnavailable: unavailableNow,
          })
        );
        return;
      }

      // 2. Try Firestore only when Firebase Auth session is active and online
      if (canSyncToFirestore() && db && auth?.currentUser?.uid) {
        try {
          const docRef = doc(db, 'workspaces', auth.currentUser.uid);
          const docSnap = await getDoc(docRef);
          if (docSnap.exists()) {
            const firestoreData = docSnap.data() as DatabaseSchema;
            firestoreData.profile.subscription = reconcileSubscription(
              firestoreData?.profile?.subscription,
              localEntitlement,
              { serverVerified: false, expectedUserId: currentUid }
            );
            const finalState = localCached ? mergeDatabaseStates(localCached, firestoreData) : sanitizeSchema(firestoreData);
            setDbState(finalState);
            persistState(finalState, { preserveEntitlementCache: true });
            setEntitlementState(
              deriveEntitlementState({
                isChecking: false,
                subscription: finalState.profile.subscription,
                serverVerified: false,
                verificationUnavailable: true,
              })
            );
            return;
          }
        } catch (fErr) {
          console.warn('[Firebase] Error reading Firestore document:', fErr);
        }
      }

      // 3. Try LocalStorage (both primary and backup stores) on transient backend unavailability
      if (localCached) {
        localCached.profile.subscription = reconcileSubscription(
          localCached?.profile?.subscription,
          localEntitlement,
          { serverVerified: false, expectedUserId: currentUid }
        );
        setDbState(localCached);
        persistState(localCached, { preserveEntitlementCache: true });
        setEntitlementState(
          deriveEntitlementState({
            isChecking: false,
            subscription: localCached.profile.subscription,
            serverVerified: false,
            verificationUnavailable: true,
          })
        );
        return;
      }

      // 4. Default Initial Client State fallback
      const initialState = getInitialClientState();
      initialState.profile.subscription = reconcileSubscription(
        initialState?.profile?.subscription,
        localEntitlement,
        { serverVerified: false, expectedUserId: currentUid }
      );
      setDbState(initialState);
      persistState(initialState, { preserveEntitlementCache: true });
      setEntitlementState(
        deriveEntitlementState({
          isChecking: false,
          subscription: initialState.profile.subscription,
          serverVerified: false,
          verificationUnavailable: true,
        })
      );
    } catch (err: any) {
      console.warn('Using initial fallback state:', err);
      const localEntitlement = isRealUserId(currentUid) ? getStoredEntitlement(currentUid) : null;
      const localCached = loadClientState();
      const fallback = localCached || getInitialClientState();
      fallback.profile.subscription = reconcileSubscription(
        fallback?.profile?.subscription,
        localEntitlement,
        { serverVerified: false, expectedUserId: currentUid }
      );
      setDbState(fallback);
      persistState(fallback, { preserveEntitlementCache: true });
      setEntitlementState(
        deriveEntitlementState({
          isChecking: false,
          subscription: fallback.profile.subscription,
          serverVerified: false,
          verificationUnavailable: true,
        })
      );
    } finally {
      setIsLoading(false);
      setDataReady(true);
    }
  };

  // Sync language with profile setting
  useEffect(() => {
    if (dbState?.profile?.language) {
      let explicitUserSelected: string | null = null;
      try {
        explicitUserSelected = typeof window !== 'undefined' ? localStorage.getItem('studyflow_user_selected_language') : null;
      } catch {}
      if (explicitUserSelected === 'fr-FR') {
        if (language !== 'fr-FR') {
          setLanguage('fr-FR');
        }
      } else if (explicitUserSelected === 'en') {
        if (language !== 'en') {
          setLanguage('en');
        }
      } else {
        // No manual language selection was made.
        // Guarantee English default: if profile has old legacy 'fr-FR', sanitize it to 'en' without switching UI to French
        if (dbState.profile.language === 'fr-FR') {
          handleUpdateProfile({ language: 'en' });
        }
      }
    }
  }, [dbState?.profile?.language]);

  // 1. Session & workspace/entitlement loading gate: hold initial workspace/plan render until resolved
  if (isCheckingSession || isLoading) {
    return (
      <div className="min-h-screen bg-[#FDF7FF] flex flex-col items-center justify-center p-6 text-slate-800" id="study-planner-loading-screen">
        <div className="flex flex-col items-center gap-4 text-center">
          <img
            src={`${(import.meta.env.BASE_URL || '/').replace(/\/$/, '')}/logo.png`}
            alt="Study Planner"
            className="w-14 h-14 rounded-2xl shadow-md border border-slate-200 object-cover"
            onError={(e) => {
              const target = e.currentTarget;
              const base = (import.meta.env.BASE_URL || '/').replace(/\/$/, '');
              if (!target.dataset.triedFallback) {
                target.dataset.triedFallback = '1';
                target.src = `${base}/logo.jpg`;
              }
            }}
          />
          <div className="flex items-center gap-2 text-slate-600 text-xs sm:text-sm font-semibold">
            <Loader2 className="w-4 h-4 animate-spin text-[#6750A4]" />
            <span>{language === 'fr-FR' ? 'Vérification de session Study Planner...' : 'Loading Study Planner...'}</span>
          </div>
        </div>
      </div>
    );
  }

  // 2. Mandatory Authentication Gate: Every user must create an account or log in before accessing the app
  if (!authUser) {
    return (
      <AuthScreen
        onAuthSuccess={handleAuthSuccess}
        initialMode={migrationSummary?.hasExistingData ? 'protect' : 'signup'}
      />
    );
  }

  if (error || !dbState) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen bg-[#0a0f1d] text-white p-6 space-y-5" id="app-error-panel">
        <div className="p-4 bg-rose-950/40 border border-rose-800 rounded-2xl flex items-center gap-3 max-w-md">
          <AlertCircle className="w-8 h-8 text-rose-500 shrink-0" />
          <div>
            <h3 className="text-sm font-bold text-white uppercase tracking-wider">{t('app.connectionLost')}</h3>
            <p className="text-[11px] text-rose-200 mt-1 leading-relaxed">{error}</p>
          </div>
        </div>
        <button
          onClick={fetchState}
          className="flex items-center gap-1.5 px-5 py-2.5 bg-blue-600 hover:bg-blue-500 text-xs font-bold rounded-xl transition-all shadow cursor-pointer"
        >
          <RefreshCw className="w-4 h-4" />
          <span>{t('app.retryConnecting')}</span>
        </button>
      </div>
    );
  }

  const { profile, courses, timetable, assignments, exams, notes, studySessions } = dbState;
  const audioLectures = dbState.audioLectures || [];
  const studyMaterials = dbState.studyMaterials || [];
  
  // Single authoritative Premium check strictly determined by a non-null, validly active expiryDate
  // check and payment verification entitlement rather than a boolean toggle.
  const isSubscriptionValid = (): boolean => {
    const sub = profile?.subscription;
    if (!sub || typeof sub.expiryDate !== 'string' || !sub.expiryDate.trim()) {
      return false;
    }
    const expiryTime = new Date(sub.expiryDate).getTime();
    if (!Number.isFinite(expiryTime) || expiryTime <= Date.now()) {
      return false;
    }
    return isEntitlementActive(sub);
  };

  const isPremium = isSubscriptionValid();

  // Unified, resilient authenticated fetch helper: Automatically attaches auth headers, credentials: 'include',
  // captures refreshed x-session-token, and auto-heals / retries seamlessly if an expired token or cold-start 401 occurs.
  const authenticatedFetch = async (url: string, options: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(options.headers || {});
    const authHeaders = getAuthHeaders();
    for (const [key, value] of Object.entries(authHeaders)) {
      if (!headers.has(key)) {
        headers.set(key, value);
      }
    }

    let response = await fetch(url, {
      ...options,
      credentials: 'include',
      headers,
    });

    const freshToken = response.headers.get('x-session-token');
    if (freshToken) {
      try { localStorage.setItem(AUTH_SESSION_STORAGE_KEY, freshToken); } catch (e) {}
    }

    if (response.status === 401) {
      await checkCurrentAuth().catch(() => null);
      const retryHeaders = new Headers(options.headers || {});
      const refreshedAuthHeaders = getAuthHeaders();
      for (const [key, value] of Object.entries(refreshedAuthHeaders)) {
        retryHeaders.set(key, value);
      }
      response = await fetch(url, {
        ...options,
        credentials: 'include',
        headers: retryHeaders,
      });
      const retryToken = response.headers.get('x-session-token');
      if (retryToken) {
        try { localStorage.setItem(AUTH_SESSION_STORAGE_KEY, retryToken); } catch (e) {}
      }
    }

    return response;
  };

  // API Call Handlers (With direct UI state sync updates on success)
  const handleUpdateProfile = async (updatedProfile: Partial<UserProfile>) => {
    try {
      const response = await authenticatedFetch('/api/profile', {
        method: 'PUT',
        body: JSON.stringify(updatedProfile),
      }).catch(() => null);

      let data: UserProfile;
      if (response && response.ok) {
        data = await response.json();
      } else {
        data = { ...profile, ...updatedProfile };
      }

      setDbState(prev => {
        if (!prev) return null;
        const next = { ...prev, profile: data };
        persistState(next);
        return next;
      });
    } catch (e) {
      console.error(e);
      const nextProfile = { ...profile, ...updatedProfile };
      setDbState(prev => {
        if (!prev) return null;
        const next = { ...prev, profile: nextProfile };
        persistState(next);
        return next;
      });
    }
  };

  const handleAddCourse = async (course: Omit<Course, 'id'>) => {
    if (!isPremium && courses.length >= 3) {
      setLimitType('courses');
      setIsLimitDialogOpen(true);
      return { success: false, error: 'LIMIT_REACHED' };
    }
    try {
      const response = await authenticatedFetch('/api/courses', {
        method: 'POST',
        body: JSON.stringify(course),
      });

      const data = await response.json();
      if (!response.ok) {
        return { success: false, error: data.error || 'Failed to add course.' };
      }
      setDbState(prev => {
        if (!prev) return null;
        const exists = prev.courses.some(c => c.id === data.id || c.name.toLowerCase() === data.name.toLowerCase());
        if (exists) {
          return {
            ...prev,
            courses: prev.courses.map(c => (c.id === data.id || c.name.toLowerCase() === data.name.toLowerCase()) ? data : c),
          };
        }
        return { ...prev, courses: [...prev.courses, data] };
      });
      return { success: true };
    } catch (e: any) {
      return { success: false, error: e.message };
    }
  };

  const handleUpdateCourse = async (id: string, course: Partial<Course>) => {
    try {
      const response = await authenticatedFetch(`/api/courses/${id}`, {
        method: 'PUT',
        body: JSON.stringify(course),
      });
      const data = await response.json();
      if (response.ok) {
        setDbState(prev => {
          if (!prev) return null;
          return {
            ...prev,
            courses: prev.courses.map(c => c.id === id ? data : c)
          };
        });
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleDeleteCourse = async (id: string) => {
    try {
      setDbState(prev => {
        if (!prev) return null;
        const nextState: DatabaseSchema = {
          ...prev,
          courses: prev.courses.filter(c => c.id !== id),
          timetable: prev.timetable.filter(t => t.courseId !== id),
          profile: {
            ...prev.profile,
            subscription: { ...prev.profile.subscription },
          },
        };
        persistState(nextState);
        return nextState;
      });

      await authenticatedFetch(`/api/courses/${id}`, { method: 'DELETE' }).catch(err => {
        console.warn('Backend course deletion warning:', err);
      });
    } catch (e) {
      console.error('Error deleting course:', e);
    }
  };

  const handleAddTimetable = async (period: Omit<TimetablePeriod, 'id'>) => {
    if (!isPremium && timetable.length >= FREE_PLAN_LIMITS.timetables) {
      setLimitType('timetables');
      setIsLimitDialogOpen(true);
      return { success: false, error: 'LIMIT_REACHED' };
    }
    try {
      const response = await authenticatedFetch('/api/timetable', {
        method: 'POST',
        body: JSON.stringify(period),
      });
      const data = await response.json();
      if (!response.ok) {
        return { success: false, error: data.error || 'Failed to add timetable entry.' };
      }
      setDbState(prev => prev ? { ...prev, timetable: [...prev.timetable, data] } : null);
      return { success: true };
    } catch (e: any) {
      return { success: false, error: e.message };
    }
  };

  const handleUpdateTimetable = async (id: string, period: Partial<TimetablePeriod>) => {
    try {
      const response = await authenticatedFetch(`/api/timetable/${id}`, {
        method: 'PUT',
        body: JSON.stringify(period),
      });
      const data = await response.json();
      if (response.ok) {
        setDbState(prev => {
          if (!prev) return null;
          return {
            ...prev,
            timetable: prev.timetable.map(t => t.id === id ? data : t)
          };
        });
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleDeleteTimetable = async (id: string) => {
    try {
      const response = await authenticatedFetch(`/api/timetable/${id}`, { method: 'DELETE' });
      if (response.ok) {
        setDbState(prev => prev ? { ...prev, timetable: prev.timetable.filter(t => t.id !== id) } : null);
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleAddAssignment = async (assignment: Omit<Assignment, 'id'>) => {
    const activeTasksCount = assignments.filter(a => a.status === 'pending').length;
    if (!isPremium && (assignments.length >= FREE_PLAN_LIMITS.assignments || activeTasksCount >= FREE_PLAN_LIMITS.tasks)) {
      setLimitType('assignments');
      setIsLimitDialogOpen(true);
      return { success: false, error: 'LIMIT_REACHED' };
    }
    try {
      const response = await authenticatedFetch('/api/assignments', {
        method: 'POST',
        body: JSON.stringify(assignment),
      });
      const data = await response.json();
      if (!response.ok) {
        return { success: false, error: data.error || 'Failed to add assignment.' };
      }
      setDbState(prev => prev ? { ...prev, assignments: [...prev.assignments, data] } : null);
      return { success: true };
    } catch (e: any) {
      return { success: false, error: e.message };
    }
  };

  const handleUpdateAssignment = async (id: string, assignment: Partial<Assignment>) => {
    try {
      const response = await authenticatedFetch(`/api/assignments/${id}`, {
        method: 'PUT',
        body: JSON.stringify(assignment),
      });
      const data = await response.json();
      if (response.ok) {
        setDbState(prev => {
          if (!prev) return null;
          return {
            ...prev,
            assignments: prev.assignments.map(a => a.id === id ? data : a)
          };
        });
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleDeleteAssignment = async (id: string) => {
    try {
      const response = await authenticatedFetch(`/api/assignments/${id}`, { method: 'DELETE' });
      if (response.ok) {
        setDbState(prev => prev ? { ...prev, assignments: prev.assignments.filter(a => a.id !== id) } : null);
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleAddExam = async (exam: Omit<Exam, 'id'>) => {
    if (!isPremium && exams.length >= 5) {
      setLimitType('exams');
      setIsLimitDialogOpen(true);
      return { success: false, error: 'LIMIT_REACHED' };
    }
    try {
      const response = await authenticatedFetch('/api/exams', {
        method: 'POST',
        body: JSON.stringify(exam),
      });
      const data = await response.json();
      if (!response.ok) {
        return { success: false, error: data.error || 'Failed to add exam.' };
      }
      setDbState(prev => prev ? { ...prev, exams: [...prev.exams, data] } : null);
      return { success: true };
    } catch (e: any) {
      return { success: false, error: e.message };
    }
  };

  const handleUpdateExam = async (id: string, exam: Partial<Exam>) => {
    try {
      const response = await authenticatedFetch(`/api/exams/${id}`, {
        method: 'PUT',
        body: JSON.stringify(exam),
      });
      const data = await response.json();
      if (response.ok) {
        setDbState(prev => {
          if (!prev) return null;
          return {
            ...prev,
            exams: prev.exams.map(e => e.id === id ? data : e)
          };
        });
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleDeleteExam = async (id: string) => {
    try {
      const response = await authenticatedFetch(`/api/exams/${id}`, { method: 'DELETE' });
      if (response.ok) {
        setDbState(prev => prev ? { ...prev, exams: prev.exams.filter(e => e.id !== id) } : null);
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleAddNote = async (note: Omit<Note, 'id' | 'updatedAt'>) => {
    if (!isPremium && notes.length >= FREE_PLAN_LIMITS.notes) {
      setLimitType('notes');
      setIsLimitDialogOpen(true);
      return { success: false, error: 'LIMIT_REACHED' };
    }
    try {
      const response = await authenticatedFetch('/api/notes', {
        method: 'POST',
        body: JSON.stringify(note),
      });
      const data = await response.json();
      if (!response.ok) {
        return { success: false, error: data.error || 'Failed to add note page.' };
      }
      setDbState(prev => prev ? { ...prev, notes: [...prev.notes, data] } : null);
      return { success: true };
    } catch (e: any) {
      return { success: false, error: e.message };
    }
  };

  const handleUpdateNote = async (id: string, note: Partial<Note>) => {
    try {
      const response = await authenticatedFetch(`/api/notes/${id}`, {
        method: 'PUT',
        body: JSON.stringify(note),
      });
      const data = await response.json();
      if (response.ok) {
        setDbState(prev => {
          if (!prev) return null;
          return {
            ...prev,
            notes: prev.notes.map(n => n.id === id ? data : n)
          };
        });
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleDeleteNote = async (id: string) => {
    try {
      const response = await authenticatedFetch(`/api/notes/${id}`, { method: 'DELETE' });
      if (response.ok) {
        setDbState(prev => prev ? { ...prev, notes: prev.notes.filter(n => n.id !== id) } : null);
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleLogStudySession = async (session: Omit<StudySession, 'id' | 'date'>) => {
    try {
      const response = await authenticatedFetch('/api/sessions', {
        method: 'POST',
        body: JSON.stringify(session),
      });
      const data = await response.json();
      if (response.ok) {
        setDbState(prev => prev ? { ...prev, studySessions: [...prev.studySessions, data] } : null);
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleAddAudioLecture = async (lectureData: Omit<AudioLecture, 'id' | 'createdAt' | 'updatedAt'>) => {
    if (!isPremium && (audioLectures || []).length >= FREE_PLAN_LIMITS.audioLectures) {
      setLimitType('audioLectures');
      setIsLimitDialogOpen(true);
      throw new Error("You've reached the Free plan limit of 2 Audio Lectures. Upgrade to Pro to add more.");
    }
    try {
      const response = await fetch('/api/audio-lectures', {
        method: 'POST',
        credentials: 'include',
        headers: getAuthHeaders(),
        body: JSON.stringify(lectureData),
      });

      if (!response.ok) {
        const errJson = await response.json().catch(() => ({}));
        if (errJson.error === 'LIMIT_REACHED' || errJson.error === 'PREMIUM_REQUIRED') {
          setLimitType('audioLectures');
          setIsLimitDialogOpen(true);
        }
        throw new Error(errJson.message || 'Failed to add audio lecture');
      }

      const data: AudioLecture = await response.json();

      setDbState(prev => {
        if (!prev) return null;
        const current = prev.audioLectures || [];
        const nextState = { ...prev, audioLectures: [...current, data] };
        persistState(nextState);
        return nextState;
      });

      return data;
    } catch (e: any) {
      console.error('Error adding audio lecture:', e);
      throw e;
    }
  };

  const handleUpdateAudioLecture = async (id: string, updates: Partial<AudioLecture>) => {
    try {
      await fetch(`/api/audio-lectures/${id}`, {
        method: 'PUT',
        credentials: 'include',
        headers: getAuthHeaders(),
        body: JSON.stringify(updates),
      }).catch(() => null);

      setDbState(prev => {
        if (!prev) return null;
        const current = prev.audioLectures || [];
        const nextLectures = current.map(al =>
          al.id === id ? { ...al, ...updates, updatedAt: new Date().toISOString() } : al
        );
        const nextState = { ...prev, audioLectures: nextLectures };
        persistState(nextState);
        return nextState;
      });
    } catch (e) {
      console.error('Error updating audio lecture:', e);
    }
  };

  const handleDeleteAudioLecture = async (id: string) => {
    try {
      await fetch(`/api/audio-lectures/${id}`, { method: 'DELETE', credentials: 'include', headers: getAuthHeaders() }).catch(() => null);

      setDbState(prev => {
        if (!prev) return null;
        const current = prev.audioLectures || [];
        const nextLectures = current.filter(al => al.id !== id);
        const nextState = { ...prev, audioLectures: nextLectures };
        persistState(nextState);
        return nextState;
      });
    } catch (e) {
      console.error('Error deleting audio lecture:', e);
    }
  };

  const handleUploadStudyMaterial = (material: StudyMaterial) => {
    setDbState(prev => {
      if (!prev) return null;
      const current = prev.studyMaterials || [];
      const nextMaterials = [material, ...current.filter(m => m.id !== material.id)];
      const nextState = { ...prev, studyMaterials: nextMaterials };
      persistState(nextState);
      return nextState;
    });
  };

  const handleUpdateStudyMaterial = async (id: string, updates: Partial<StudyMaterial>) => {
    try {
      await fetch(`/api/study-materials/${id}`, {
        method: 'PUT',
        credentials: 'include',
        headers: getAuthHeaders(),
        body: JSON.stringify(updates),
      }).catch(() => null);

      setDbState(prev => {
        if (!prev) return null;
        const current = prev.studyMaterials || [];
        const nextMaterials = current.map(m =>
          m.id === id ? { ...m, ...updates, updatedAt: new Date().toISOString() } : m
        );
        const nextState = { ...prev, studyMaterials: nextMaterials };
        persistState(nextState);
        return nextState;
      });
    } catch (e) {
      console.error('Error updating study material:', e);
    }
  };

  const handleDeleteStudyMaterial = async (id: string) => {
    try {
      await fetch(`/api/study-materials/${id}`, { method: 'DELETE', credentials: 'include', headers: getAuthHeaders() }).catch(() => null);

      setDbState(prev => {
        if (!prev) return null;
        const current = prev.studyMaterials || [];
        const nextMaterials = current.filter(m => m.id !== id);
        const nextState = { ...prev, studyMaterials: nextMaterials };
        persistState(nextState);
        return nextState;
      });
    } catch (e) {
      console.error('Error deleting study material:', e);
    }
  };

  const handleResetDatabase = async () => {
    const currentUid = authUser?.userId || authUser?.uid;
    try {
      const activeEntitlement = isRealUserId(currentUid) ? getStoredEntitlement(currentUid) : null;

      const response = await fetch('/api/reset', { method: 'POST', headers: getAuthHeaders() }).catch(() => null);
      if (response && response.ok) {
        const data = await response.json();
        const resetState = data.state as DatabaseSchema;
        resetState.profile.subscription = reconcileSubscription(
          resetState.profile?.subscription,
          activeEntitlement,
          { serverVerified: true, expectedUserId: currentUid }
        );
        setDbState(resetState);
        persistState(resetState);
      } else {
        const initialState = getInitialClientState();
        initialState.profile.subscription = reconcileSubscription(
          initialState.profile?.subscription,
          activeEntitlement,
          { serverVerified: false, expectedUserId: currentUid }
        );
        setDbState(initialState);
        persistState(initialState);
      }
      setActiveTab('dashboard');
    } catch (e) {
      const activeEntitlement = isRealUserId(currentUid) ? getStoredEntitlement(currentUid) : null;
      const initialState = getInitialClientState();
      initialState.profile.subscription = reconcileSubscription(
        initialState.profile?.subscription,
        activeEntitlement,
        { serverVerified: false, expectedUserId: currentUid }
      );
      setDbState(initialState);
      persistState(initialState);
      setActiveTab('dashboard');
    }
  };

  // Quick action helper callbacks
  const handleQuickAddClick = (type: 'task' | 'class' | 'note' | 'exam') => {
    setQuickAddDefaultType(type);
    setIsQuickAddOpen(true);
  };

  const handleUpgradeSuccess = (updatedSubscription: Subscription) => {
    const resolvedUid = authUser?.userId || authUser?.uid;
    const userDetails = resolvedUid ? {
      userId: resolvedUid,
      userEmail: authUser?.email || undefined,
    } : undefined;

    // 1. Immediately store in dedicated independent entitlement ledger
    saveStoredEntitlement(updatedSubscription, 'payment', userDetails);
    // 2. Sync to authoritative server store
    syncEntitlementToBackend(updatedSubscription, userDetails);
    // 3. Update active workspace state
    setDbState(prev => {
      if (!prev) return null;
      const nextState = {
        ...prev,
        profile: {
          ...prev.profile,
          subscription: updatedSubscription
        }
      };
      persistState(nextState);
      return nextState;
    });
    if (isEntitlementActive(updatedSubscription)) {
      setEntitlementState('verified_premium');
    }
  };

  // Global search filtering mechanism
  const globalFilterAssignments = () => {
    if (!globalSearchQuery) return assignments;
    const query = globalSearchQuery.toLowerCase();
    return assignments.filter(as => {
      const matchedTitle = as.title.toLowerCase().includes(query);
      const matchedDesc = as.description?.toLowerCase().includes(query) || false;
      const matchedCourse = courses.find(c => c.id === as.courseId)?.name.toLowerCase().includes(query) || false;
      return matchedTitle || matchedDesc || matchedCourse;
    });
  };

  // Mobile pairing route handler (session & auth already verified above)
  if (pairingToken !== null || activeTab === 'mobile-pair') {
    return (
      <MobilePairingPage
        token={pairingToken || ''}
        onPairingComplete={() => {
          setPairingToken(null);
          if (window.location.search || window.location.pathname !== '/') {
            window.history.pushState({}, '', '/');
          }
          fetchState();
          setActiveTab('mobile-companion');
        }}
        onCancel={() => {
          setPairingToken(null);
          if (window.location.search || window.location.pathname !== '/') {
            window.history.pushState({}, '', '/');
          }
          setActiveTab('dashboard');
        }}
      />
    );
  }

  return (
    <div className="flex h-screen bg-[#F7F9FC] overflow-hidden text-[#1D1B20]" id="study-planner-workspace">
      
      {/* 1. Left Navigation Sidebar */}
      <Sidebar 
        activeTab={activeTab} 
        setActiveTab={setActiveTab} 
        profile={profile} 
        isPremium={isPremium}
        entitlementState={isCheckingSession ? 'loading' : entitlementState}
        onUpgradeClick={() => setIsUpgradeOpen(true)} 
        isOpen={isMobileMenuOpen}
        onClose={() => setIsMobileMenuOpen(false)}
        authUser={authUser}
        isAdmin={isAdmin}
        onSignIn={() => setIsEmailAuthOpen(true)}
        onSignOut={handleSignOut}
      />

      {/* 2. Main Workspace (Right Panel) */}
      <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden" id="workspace-main-panel">
        
        {/* Top Header Bar */}
        <header className="h-16 border-b border-[#E1E3E1] bg-white px-3 sm:px-6 flex items-center justify-between shrink-0 z-10 gap-2 min-w-0" id="main-header">
          <div className="flex items-center gap-2.5 min-w-0">
            {/* Mobile/Tablet Menu Hamburger Button */}
            <button
              onClick={() => setIsMobileMenuOpen(true)}
              className="p-2 lg:hidden text-[#49454F] hover:text-[#1D1B20] hover:bg-[#F3EDF7] rounded-xl transition-colors cursor-pointer shrink-0 min-w-[40px] min-h-[40px] flex items-center justify-center"
              aria-label="Open navigation menu"
              id="mobile-menu-hamburger-btn"
            >
              <Menu className="w-5 h-5" />
            </button>

            {/* Mobile Brand Logo & Title on smaller screens */}
            <div className="flex items-center gap-2 lg:hidden min-w-0">
              <img 
                src={`${(import.meta.env.BASE_URL || '/').replace(/\/$/, '')}/logo.png`}
                alt="Study Planner Logo" 
                className="w-7 h-7 rounded-lg object-cover shadow-xs border border-slate-200 shrink-0" 
                referrerPolicy="no-referrer"
                onError={(e) => {
                  const target = e.currentTarget;
                  const base = (import.meta.env.BASE_URL || '/').replace(/\/$/, '');
                  if (!target.dataset.triedFallback) {
                    target.dataset.triedFallback = '1';
                    target.src = `${base}/logo.jpg`;
                  } else if (target.dataset.triedFallback === '1') {
                    target.dataset.triedFallback = '2';
                    target.src = `${base}/icon-512.png`;
                  }
                }}
              />
              <span className="text-xs font-black tracking-tight text-[#1D1B20] truncate">{t('app.name')}</span>
            </div>

            {/* Global search input */}
            <div className="relative hidden md:block w-full max-w-xs lg:max-w-sm" id="header-global-search">
              <Search className="absolute left-3.5 top-3 w-4 h-4 text-[#49454F]" />
              <input
                type="text"
                value={globalSearchQuery}
                onChange={(e) => setGlobalSearchQuery(e.target.value)}
                placeholder={t('header.searchPlaceholder')}
                className="w-full bg-[#F3EDF7] border-none rounded-full pl-10 pr-4 py-2 text-xs text-[#1D1B20] placeholder:text-[#49454F] focus:ring-2 focus:ring-[#6750A4] focus:outline-none"
              />
            </div>
          </div>

          {/* Right Header Quick Controls */}
          <div className="flex items-center gap-2 sm:gap-3 shrink-0" id="header-quick-actions">
            {/* Language Selector in Header */}
            <div className="flex items-center bg-[#F3EDF7] border border-[#E1E3E1] rounded-full p-0.5 text-[10px] font-bold" id="header-language-toggle" title="Switch language / Changer de langue">
              <button
                type="button"
                onClick={() => {
                  setLanguage('en');
                  if (profile?.language !== 'en') {
                    handleUpdateProfile({ language: 'en' });
                  }
                }}
                className={`px-2 py-1 rounded-full transition-all cursor-pointer flex items-center gap-1 ${
                  language === 'en'
                    ? 'bg-[#6750A4] text-white shadow-xs'
                    : 'text-[#49454F] hover:text-[#1D1B20]'
                }`}
                title="English (US)"
              >
                <span>EN</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setLanguage('fr-FR');
                  if (profile?.language !== 'fr-FR') {
                    handleUpdateProfile({ language: 'fr-FR' });
                  }
                }}
                className={`px-2 py-1 rounded-full transition-all cursor-pointer flex items-center gap-1 ${
                  language === 'fr-FR'
                    ? 'bg-[#6750A4] text-white shadow-xs'
                    : 'text-[#49454F] hover:text-[#1D1B20]'
                }`}
                title="Français (France)"
              >
                <span>FR</span>
              </button>
            </div>

            <button
              onClick={() => handleQuickAddClick('task')}
              className="flex items-center gap-1 px-2.5 sm:px-3 py-1.5 bg-[#EADDFF] hover:bg-[#D0BCFF] text-[10px] font-black text-[#21005D] rounded-full border border-[#E1E3E1] transition-colors cursor-pointer"
              id="header-quick-add-btn"
            >
              <Plus className="w-3.5 h-3.5" />
              <span className="hidden xs:inline">{t('header.quickAdd')}</span>
            </button>

            {/* Notification bell alert triggers */}
            <button className="p-2 bg-[#F3EDF7] hover:bg-[#EADDFF] rounded-full text-[#49454F] border border-[#E1E3E1] transition-colors relative cursor-pointer" title={t('header.notifications')}>
              <Bell className="w-4 h-4" />
              <span className="absolute top-1.5 right-1.5 w-1.5 h-1.5 bg-rose-500 rounded-full" />
            </button>

            {/* Account Status Badge */}
            <div className="flex items-center gap-2 border-l border-[#E1E3E1] pl-2 sm:pl-3">
              <div 
                onClick={() => setActiveTab('settings')}
                className="w-8 h-8 rounded-full bg-[#6750A4] hover:bg-[#503E84] flex items-center justify-center text-xs font-bold text-white shadow cursor-pointer transition-all shrink-0"
              >
                {profile.initials}
              </div>
            </div>
          </div>
        </header>

        {/* Dynamic Workspace Container */}
        <main className="flex-1 overflow-y-auto p-3 sm:p-4 md:p-6 pb-20 md:pb-6 bg-[#F7F9FC] min-w-0" id="workspace-viewports">
          
          {/* Unmigrated Data Protection Notice Banner */}
          {migrationSummary?.hasExistingData && !authUser && (
            <div className="mb-4 p-3.5 sm:p-4 bg-gradient-to-r from-[#F3EDF7] to-[#EADDFF] border border-[#D0BCFF] rounded-2xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 shadow-xs">
              <div className="flex items-center gap-3">
                <div className="p-2.5 bg-[#6750A4] text-white rounded-xl shrink-0 shadow-xs">
                  <ShieldCheck className="w-5 h-5" />
                </div>
                <div>
                  <h4 className="text-xs sm:text-sm font-bold text-[#1D1B20]">
                    {language === 'fr-FR' ? 'Protégez votre Study Planner' : 'Protect your Study Planner'}
                  </h4>
                  <p className="text-[11px] sm:text-xs text-[#49454F] mt-0.5">
                    {language === 'fr-FR' 
                      ? "Créez un compte pour sauvegarder en toute sécurité votre emploi du temps, vos notes, votre historique d'étude et votre accès Premium."
                      : 'Create an account to securely save your timetable, notes, study history and Premium access.'}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setIsMigrationModalOpen(true)}
                className="px-4 py-2 bg-[#6750A4] hover:bg-[#503E84] text-white text-xs font-bold rounded-xl transition-all shadow-xs cursor-pointer shrink-0 self-end sm:self-center"
              >
                {language === 'fr-FR' ? 'Sécuriser mes données →' : 'Secure my data →'}
              </button>
            </div>
          )}

          {/* Active Tab Dispatcher */}
          {activeTab === 'dashboard' && (
            <DashboardView 
              courses={courses}
              timetable={timetable}
              assignments={globalFilterAssignments()}
              exams={exams}
              studySessions={studySessions}
              onQuickAddClick={handleQuickAddClick}
              onFocusNowClick={() => setActiveTab('study-timer')}
              onNavigateToTab={setActiveTab}
            />
          )}

          {activeTab === 'subjects' && (
            <SubjectsView 
              courses={courses}
              assignments={assignments}
              timetable={timetable}
              exams={exams}
              notes={notes}
              onAddCourse={handleAddCourse}
              onUpdateCourse={handleUpdateCourse}
              onDeleteCourse={handleDeleteCourse}
            />
          )}

          {activeTab === 'calendar' && (
            <CalendarView 
              courses={courses}
              timetable={timetable}
              assignments={globalFilterAssignments()}
              exams={exams}
            />
          )}

          {activeTab === 'timetable' && (
            <TimetableView 
              courses={courses}
              timetable={timetable}
              isPremium={isPremium}
              onAddCourse={handleAddCourse}
              onAddPeriod={handleAddTimetable}
              onUpdatePeriod={handleUpdateTimetable}
              onDeletePeriod={handleDeleteTimetable}
              onTriggerUpgrade={() => setIsUpgradeOpen(true)}
            />
          )}

          {activeTab === 'assignments' && (
            <AssignmentsView 
              courses={courses}
              assignments={globalFilterAssignments()}
              isPremium={isPremium}
              onAddCourse={handleAddCourse}
              onAddAssignment={handleAddAssignment}
              onUpdateAssignment={handleUpdateAssignment}
              onDeleteAssignment={handleDeleteAssignment}
              onTriggerUpgrade={() => setIsUpgradeOpen(true)}
            />
          )}

          {activeTab === 'exams' && (
            <ExamsView 
              courses={courses}
              exams={exams}
              isPremium={isPremium}
              onAddCourse={handleAddCourse}
              onAddExam={handleAddExam}
              onUpdateExam={handleUpdateExam}
              onDeleteExam={handleDeleteExam}
              onTriggerUpgrade={() => setIsUpgradeOpen(true)}
            />
          )}

          {activeTab === 'study-timer' && (
            <StudyErrorBoundary>
              <StudyTimerView 
                courses={courses}
                studySessions={studySessions}
                onLogSession={handleLogStudySession}
                onAddCourse={handleAddCourse}
                onNavigateToTab={(tab) => setActiveTab(tab)}
              />
            </StudyErrorBoundary>
          )}

          {activeTab === 'audio-lectures' && (
            <AudioLecturesView 
              courses={courses}
              audioLectures={audioLectures}
              isPremium={isPremium}
              authUser={authUser}
              userEmail={authUser?.email || profile?.email}
              onUpgradeClick={() => setIsUpgradeOpen(true)}
              onAddLecture={handleAddAudioLecture}
              onUpdateLecture={handleUpdateAudioLecture}
              onDeleteLecture={handleDeleteAudioLecture}
              onAddCourse={handleAddCourse}
            />
          )}

          {activeTab === 'notes' && (
            <NotesView 
              courses={courses}
              notes={notes}
              studyMaterials={studyMaterials}
              isPremium={isPremium}
              onAddCourse={handleAddCourse}
              onAddNote={handleAddNote}
              onUpdateNote={handleUpdateNote}
              onDeleteNote={handleDeleteNote}
              onTriggerUpgrade={() => setIsUpgradeOpen(true)}
              onUploadStudyMaterial={handleUploadStudyMaterial}
              onUpdateStudyMaterial={handleUpdateStudyMaterial}
              onDeleteStudyMaterial={handleDeleteStudyMaterial}
            />
          )}

          {activeTab === 'progress' && (
            <ProgressView 
              courses={courses}
              timetable={timetable}
              assignments={assignments}
              exams={exams}
              studySessions={studySessions}
              isPremium={isPremium}
              onTriggerUpgrade={() => setIsUpgradeOpen(true)}
            />
          )}

          {activeTab === 'mobile-companion' && (
            <MobileCompanionView 
              profile={profile}
              isPremium={isPremium}
              onUpgradeClick={() => setIsUpgradeOpen(true)}
              dbState={dbState}
              onRefreshState={fetchState}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsView 
              profile={profile}
              isPremium={isPremium}
              coursesCount={courses.length}
              assignmentsCount={assignments.length}
              timetableCount={timetable.length}
              notesCount={notes.length}
              examsCount={exams.length}
              onUpdateProfile={handleUpdateProfile}
              onResetDatabase={handleResetDatabase}
              onTriggerUpgrade={() => setIsUpgradeOpen(true)}
              onRefreshState={fetchState}
              onOpenRestore={() => setIsRestoreOpen(true)}
              authUser={authUser}
              onAuthSuccess={handleAuthSuccess}
              onSignOut={handleSignOut}
            />
          )}

          {activeTab === 'privacy' && (
            <PrivacyPolicyView onBackToHome={handleNavigateToHome} />
          )}

          {activeTab === 'admin-ops' && isAdmin && (
            <AdminOperationsView />
          )}

          {/* Application Footer */}
          <footer className="mt-12 pt-6 border-t border-[#E1E3E1] flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-[#49454F] font-medium px-2 pb-6" id="app-footer">
            <div className="flex items-center gap-2">
              <span className="font-bold text-[#1D1B20]">{t('app.name')}</span>
              <span>• {language === 'fr-FR' ? 'Emploi du temps, Chronomètre d\'étude & Fiches' : 'Timetable, Study Timer & Notes'}</span>
              <span className="text-[10px] bg-[#EADDFF] text-[#21005D] font-bold px-2 py-0.5 rounded-full border border-[#D0BCFF]/60">v1.2</span>
            </div>
            <div className="flex items-center gap-6">
              <button 
                onClick={handleNavigateToPrivacy}
                className="text-[#6750A4] hover:text-[#503E84] font-bold hover:underline cursor-pointer transition-colors"
                id="footer-link-privacy"
              >
                {language === 'fr-FR' ? 'Politique de confidentialité' : 'Privacy Policy'}
              </button>
              <span className="text-slate-400">
                © 2026 {language === 'fr-FR' ? 'Tous droits réservés' : 'All rights reserved'}
              </span>
            </div>
          </footer>

        </main>
      </div>

      {/* 3. Global Action Modal Overlays */}
      {migrationSummary && (
        <ProtectPlannerMigrationModal
          isOpen={isMigrationModalOpen}
          onClose={handleDismissMigration}
          dataSummary={migrationSummary}
          onMigrationSuccess={handleMigrationSuccess}
        />
      )}

      <EmailAuthModal
        isOpen={isEmailAuthOpen}
        onClose={() => setIsEmailAuthOpen(false)}
        authUser={authUser}
        onAuthSuccess={handleAuthSuccess}
        onSignOut={handleSignOut}
      />

      <UpgradeModal 
        isOpen={isUpgradeOpen} 
        onClose={() => setIsUpgradeOpen(false)} 
        onSuccess={handleUpgradeSuccess}
        onOpenRestore={() => setIsRestoreOpen(true)}
        authUser={authUser}
        onAuthSuccess={handleAuthSuccess}
        onSignOut={handleSignOut}
        isPremium={isPremium}
        entitlementState={isCheckingSession ? 'loading' : entitlementState}
        subscription={profile?.subscription}
        profile={profile}
      />

      <RestoreSubscriptionModal
        isOpen={isRestoreOpen}
        onClose={() => setIsRestoreOpen(false)}
        onSuccess={handleUpgradeSuccess}
        authUser={authUser}
        onAuthSuccess={handleAuthSuccess}
        onSignOut={handleSignOut}
      />

      <QuickAddModal 
        isOpen={isQuickAddOpen}
        onClose={() => setIsQuickAddOpen(false)}
        courses={courses}
        defaultType={quickAddDefaultType}
        onAddCourse={handleAddCourse}
        onAddAssignment={handleAddAssignment}
        onAddTimetable={handleAddTimetable}
        onAddNote={handleAddNote}
        onAddExam={handleAddExam}
        onTriggerUpgrade={() => setIsUpgradeOpen(true)}
      />

      <LimitReachedDialog 
        isOpen={isLimitDialogOpen}
        onClose={() => setIsLimitDialogOpen(false)}
        onUpgradeClick={() => setIsUpgradeOpen(true)}
        limitType={limitType}
      />

      {/* 4. Mobile Bottom Navigation Bar (< 768px) with Smooth Sliding Active Indicator */}
      <nav className="md:hidden fixed bottom-0 left-0 right-0 bg-white/95 backdrop-blur-md border-t border-[#E1E3E1] z-40 px-2 py-1 flex items-center justify-around shadow-lg" id="mobile-bottom-nav">
        {[
          { id: 'dashboard', label: t('nav.home'), icon: LayoutDashboard, onClick: () => setActiveTab('dashboard'), isActive: activeTab === 'dashboard', elementId: 'bottom-nav-home' },
          { id: 'calendar', label: t('nav.calendar'), icon: Calendar, onClick: () => setActiveTab('calendar'), isActive: activeTab === 'calendar', elementId: 'bottom-nav-calendar' },
          { id: 'assignments', label: t('nav.tasks'), icon: CheckSquare, onClick: () => setActiveTab('assignments'), isActive: activeTab === 'assignments', elementId: 'bottom-nav-tasks' },
          { id: 'study-timer', label: t('nav.timer'), icon: Clock, onClick: () => setActiveTab('study-timer'), isActive: activeTab === 'study-timer', elementId: 'bottom-nav-timer' },
          { 
            id: 'more', 
            label: t('nav.more'), 
            icon: Menu, 
            onClick: () => setIsMobileMenuOpen(true), 
            isActive: ['subjects', 'timetable', 'exams', 'notes', 'progress', 'mobile-companion', 'settings'].includes(activeTab), 
            elementId: 'bottom-nav-more' 
          },
        ].map((item) => (
          <button
            key={item.id}
            onClick={item.onClick}
            className={`relative flex flex-col items-center justify-center py-1.5 px-2 rounded-2xl transition-colors cursor-pointer flex-1 max-w-[68px] z-10 btn-press ${
              item.isActive ? 'text-[#21005D] font-bold' : 'text-[#49454F] hover:text-[#1D1B20]'
            }`}
            id={item.elementId}
          >
            {item.isActive && (
              <motion.div
                layoutId="bottomNavActiveIndicator"
                className="absolute inset-0 bg-[#EADDFF] rounded-2xl z-0 shadow-2xs"
                transition={{
                  type: 'spring',
                  stiffness: 420,
                  damping: 32,
                  mass: 0.8
                }}
              >
                {/* Top sliding indicator accent bar */}
                <div className="absolute top-0 left-1/2 -translate-x-1/2 w-6 h-0.5 bg-[#6750A4] rounded-full" />
              </motion.div>
            )}
            <div className="relative z-10 flex flex-col items-center">
              <item.icon className={`w-5 h-5 transition-transform duration-200 ${item.isActive ? 'scale-105 text-[#21005D]' : 'text-[#49454F]'}`} />
              <span className="text-[10px] tracking-tight font-medium mt-0.5">{item.label}</span>
            </div>
          </button>
        ))}
      </nav>

    </div>
  );
}
