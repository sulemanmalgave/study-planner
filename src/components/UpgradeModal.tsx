import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { 
  X, 
  Check, 
  Sparkles, 
  ShieldCheck, 
  Zap, 
  CreditCard, 
  ArrowRight, 
  Loader2, 
  AlertCircle, 
  CheckCircle2, 
  Calendar, 
  Hash, 
  Globe,
  Mail,
  RefreshCw
} from 'lucide-react';
import { Subscription, UserProfile } from '../types';
import { 
  getCountryConfig, 
  GATEWAY_CONFIGS, 
  detectUserCountry, 
  SUPPORTED_COUNTRIES,
  getSavedBillingCountry,
  saveBillingCountry,
  PlanOption,
  getPlanDisplayName,
  inferPlanInterval
} from '../lib/paymentConfig';
import { modalBackdropVariants, modalPanelVariants } from '../lib/animations';
import { AuthUserProfile, getAuthHeaders } from '../lib/emailAuth';
import { getStoredEntitlement, isEntitlementActive, saveStoredEntitlement, isRealUserId, EntitlementResolutionState } from '../lib/entitlement';
import EmailAuthCard from './EmailAuthCard';
import { useTranslation, formatFrDate } from '../lib/i18n';

interface UpgradeModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (updatedSubscription: Subscription) => void;
  currentCountry?: string;
  limitReason?: string;
  onOpenRestore?: () => void;
  authUser?: AuthUserProfile | null;
  onAuthSuccess?: (user: AuthUserProfile, hasActiveSubscription?: boolean, subscription?: any) => void;
  onSignOut?: () => void;
  isPremium?: boolean;
  entitlementState?: EntitlementResolutionState;
  subscription?: Subscription | null;
  profile?: UserProfile | null;
}

declare global {
  interface Window {
    Razorpay?: any;
    paypal?: any;
  }
}

const SUPPORT_EMAIL = 'sulemanmalgave1@gmail.com';

const buildSupportMailto = (userId?: string, userEmail?: string) => {
  const subject = encodeURIComponent('Study Planner Premium Support');
  const lines = [
    'Hello Study Planner Support,',
    '',
    userId ? `Account ID: ${userId}` : 'Account ID: (not signed in)',
    userEmail ? `Account Email: ${userEmail}` : '',
    'Issue / Question:',
  ].filter(Boolean);
  return `mailto:${SUPPORT_EMAIL}?subject=${subject}&body=${encodeURIComponent(lines.join('\n'))}`;
};

// Helper function to safely fetch API JSON responses
const safeFetchJson = async (url: string, options?: RequestInit) => {
  let response: Response;
  try {
    response = await fetch(url, options);
  } catch (netErr: any) {
    throw new Error(`Connection error: ${netErr.message || 'Unable to reach backend server'}`);
  }

  const contentType = response.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');

  let data: any = null;
  if (isJson) {
    try {
      data = await response.json();
    } catch (parseErr) {
      throw new Error('Server response could not be parsed as JSON.');
    }
  } else {
    const rawText = await response.text();
    console.error(`[API Non-JSON Response] ${url} returned HTTP ${response.status}:`, rawText.slice(0, 300));
    if (response.status === 404) {
      throw new Error('Payment API endpoint not found (HTTP 404). Please verify backend server route.');
    }
    throw new Error(`Server returned HTTP ${response.status} (${response.statusText}) instead of JSON.`);
  }

  if (!response.ok) {
    const code = data?.code || data?.error || `HTTP_${response.status}`;
    const name = data?.name || 'Request Failed';
    const desc = data?.description || data?.message || data?.error || `Server request failed with status ${response.status}`;
    const fix = data?.suggestedFix || '';
    
    const formattedMsg = `[${name} (${code})]: ${desc}${fix ? ` — Fix: ${fix}` : ''}`;
    const formattedError: any = new Error(formattedMsg);
    formattedError.code = code;
    formattedError.name = name;
    formattedError.description = desc;
    formattedError.suggestedFix = fix;
    formattedError.data = data;
    formattedError.status = response.status;
    throw formattedError;
  }

  return data;
};

const formatDate = (isoString?: string) => {
  if (!isoString) return 'Lifetime / Recurring';
  return formatFrDate(isoString);
};

export default function UpgradeModal({ 
  isOpen, 
  onClose, 
  onSuccess, 
  limitReason,
  onOpenRestore,
  authUser,
  onAuthSuccess,
  onSignOut,
  isPremium,
  entitlementState,
  subscription,
  profile,
}: UpgradeModalProps) {
  const { t, language } = useTranslation();
  const [billingCountry, setBillingCountry] = useState<string>(() => {
    return getSavedBillingCountry() || 'US';
  });
  const [selectedPlanId, setSelectedPlanId] = useState<'monthly' | 'quarterly' | 'yearly'>('yearly');
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [paymentSuccessMessage, setPaymentSuccessMessage] = useState<string | null>(null);
  const envFallbackPayPalClientId =
    typeof import.meta !== 'undefined' && import.meta.env?.VITE_PAYPAL_CLIENT_ID
      ? String(import.meta.env.VITE_PAYPAL_CLIENT_ID).trim()
      : '';
  const [serverSubscription, setServerSubscription] = useState<Subscription | null>(null);
  const [paypalClientId, setPaypalClientId] = useState<string>(envFallbackPayPalClientId);
  const [paypalMode, setPaypalMode] = useState<string>('live');
  const [paypalRecurringAvailable, setPaypalRecurringAvailable] = useState<boolean>(false);
  const [isPayPalConfigLoading, setIsPayPalConfigLoading] = useState<boolean>(false);
  const [paypalConfigError, setPaypalConfigError] = useState<string | null>(null);
  const [paypalRetryNonce, setPaypalRetryNonce] = useState<number>(0);
  const [isPayPalSdkReady, setIsPayPalSdkReady] = useState<boolean>(false);
  const [paypalSdkError, setPaypalSdkError] = useState<string | null>(null);
  const paypalContainerRef = useRef<HTMLDivElement | null>(null);

  const activeUid = authUser?.userId || authUser?.uid;
  // Strictly user-scoped entitlement evaluation (never reads another user's local entitlement)
  const localEntitlement = isRealUserId(activeUid) ? getStoredEntitlement(activeUid) : null;
  const effectiveSubscription: Subscription | null = 
    serverSubscription ||
    (isEntitlementActive(subscription) ? subscription! : null) ||
    (isEntitlementActive(profile?.subscription) ? profile!.subscription : null) ||
    (isEntitlementActive(localEntitlement) ? localEntitlement! : null);

  const isUserPremium = Boolean(
    isPremium ||
    isEntitlementActive(serverSubscription) ||
    isEntitlementActive(subscription) ||
    isEntitlementActive(profile?.subscription) ||
    isEntitlementActive(localEntitlement)
  );

  // Handle user-selected billing country change
  const handleCountryChange = (newCountryCode: string) => {
    setBillingCountry(newCountryCode);
    saveBillingCountry(newCountryCode);
    setError(null);
  };

  // Clear cached modal serverSubscription whenever signed-in user changes or modal closes
  useEffect(() => {
    setServerSubscription(null);
  }, [activeUid, isOpen]);

  // Refresh authoritative status and country detection on mount / open
  useEffect(() => {
    if (isOpen) {
      setError(null);
      setPaymentSuccessMessage(null);

      // Sync selected plan with active subscription if present
      const currentPlan = effectiveSubscription?.plan || (effectiveSubscription as any)?.type;
      if (currentPlan) {
        const interval = inferPlanInterval(currentPlan, effectiveSubscription?.purchaseDate, effectiveSubscription?.expiryDate);
        if (interval === 'monthly' || interval === 'quarterly' || interval === 'yearly') {
          setSelectedPlanId(interval);
        }
      }
      
      const savedCountry = getSavedBillingCountry();
      if (savedCountry) {
        setBillingCountry(savedCountry);
      } else {
        detectUserCountry().then((detected) => {
          setBillingCountry(detected);
        });
      }

      // Query authoritative server-side subscription state only for signed-in real users
      const uid = authUser?.uid || authUser?.userId;
      if (!isRealUserId(uid)) {
        setServerSubscription(null);
        return;
      }
      const headers: Record<string, string> = {
        ...getAuthHeaders(),
      };
      if (uid) headers['x-user-id'] = uid;
      if (authUser?.email) headers['x-user-email'] = authUser.email;

      fetch('/api/subscription/account-status', {
        credentials: 'include',
        headers,
      })
        .then(async (res) => {
          if (!res.ok) return null;
          const contentType = (res.headers.get('content-type') || '').toLowerCase();
          if (!contentType.includes('application/json') && !contentType.includes('+json')) return null;
          return res.json().catch(() => null);
        })
        .then(data => {
          if (data && data.hasActiveSubscription && data.subscription && isEntitlementActive(data.subscription)) {
            setServerSubscription(data.subscription);
            saveStoredEntitlement(data.subscription, 'server', {
              userId: uid,
              userEmail: authUser?.email || undefined,
            });
            if (onSuccess) {
              onSuccess(data.subscription);
            }
          } else if (
            data &&
            data.verified === true &&
            !data.verificationUnavailable &&
            !data.unavailable
          ) {
            setServerSubscription(null);
            saveStoredEntitlement(
              data?.subscription || {
                subscriptionStatus: 'free',
                plan: null,
                paymentGateway: null,
                transactionId: null,
                purchaseDate: null,
                expiryDate: null,
                billingCountry: 'US',
              },
              'server',
              { userId: uid, userEmail: authUser?.email || undefined }
            );
          }
        })
        .catch(err => {
          console.warn('Could not query account subscription status:', err);
        });
    }
  }, [isOpen, authUser]);

  // Derive current country config and gateway config dynamically
  const countryConfig = getCountryConfig(billingCountry);
  const isIndia = countryConfig.code === 'IN';
  const activeGateway = GATEWAY_CONFIGS[countryConfig.gateway];
  const plans = countryConfig.plans;

  // Selected plan & billing refs for PayPal JS SDK callbacks
  const activePlan = plans.find(p => p.id === selectedPlanId) || plans[0];
  const activePlanRef = useRef(activePlan);
  activePlanRef.current = activePlan;
  const billingCountryRef = useRef(billingCountry);
  billingCountryRef.current = billingCountry;

  // Refresh authoritative entitlement from /api/subscription/account-status immediately after checkout
  const refreshAuthoritativeAccountStatus = async (
    uid?: string,
    userEmail?: string | null,
    fallbackSub?: Subscription | null
  ): Promise<Subscription | null> => {
    if (isRealUserId(uid)) {
      try {
        const headers: Record<string, string> = { ...getAuthHeaders() };
        if (uid) headers['x-user-id'] = uid;
        if (userEmail) headers['x-user-email'] = userEmail;
        const statusRes = await fetch('/api/subscription/account-status', {
          credentials: 'include',
          headers,
        });
        if (statusRes.ok) {
          const statusData = await statusRes.json();
          if (
            statusData?.hasActiveSubscription &&
            statusData?.subscription &&
            isEntitlementActive(statusData.subscription)
          ) {
            setServerSubscription(statusData.subscription);
            saveStoredEntitlement(statusData.subscription, 'server', {
              userId: uid,
              userEmail: userEmail || undefined,
            });
            if (onSuccess) {
              onSuccess(statusData.subscription);
            }
            return statusData.subscription as Subscription;
          }
        }
      } catch (refreshErr) {
        console.warn('[UpgradeModal] Post-payment account-status refresh failed:', refreshErr);
      }
    }

    if (fallbackSub && isEntitlementActive(fallbackSub) && isRealUserId(uid)) {
      setServerSubscription(fallbackSub);
      saveStoredEntitlement(fallbackSub, 'server', {
        userId: uid,
        userEmail: userEmail || undefined,
      });
      if (onSuccess) {
        onSuccess(fallbackSub);
      }
      return fallbackSub;
    }

    return null;
  };

  // Fetch public PayPal configuration from backend (/api/subscription/paypal-config -> /api/subscription/config -> VITE_PAYPAL_CLIENT_ID)
  useEffect(() => {
    if (!isOpen) return;

    let cancelled = false;
    setIsPayPalConfigLoading(true);
    setPaypalConfigError(null);

    const loadPayPalConfig = async () => {
      const fetchJsonWithTimeout = async (url: string, ms: number) => {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? window.setTimeout(() => controller.abort(), ms) : null;
        try {
          const r = await fetch(url, controller ? { signal: controller.signal } : undefined);
          if (!r.ok) return null;
          return await r.json();
        } finally {
          if (timer !== null) window.clearTimeout(timer);
        }
      };

      try {
        let cfg: any = null;
        try {
          cfg = await fetchJsonWithTimeout('/api/subscription/paypal-config', 6000);
        } catch {
          // Fall back cleanly below
        }

        if (!cfg) {
          cfg = await fetchJsonWithTimeout('/api/subscription/config', 6000);
        }

        if (cancelled) return;

        const resolvedClientId = cfg
          ? String(cfg?.clientId || cfg?.paypalClientId || cfg?.PAYPAL_CLIENT_ID || '').trim()
          : String(envFallbackPayPalClientId || '').trim();
        const resolvedMode = String(cfg?.mode || cfg?.paypalMode || cfg?.PAYPAL_MODE || 'live').trim() || 'live';
        const resolvedRecurring = Boolean(cfg?.recurringAvailable ?? cfg?.paypalRecurringAvailable);

        setPaypalClientId(resolvedClientId);
        setPaypalMode(resolvedMode);
        setPaypalRecurringAvailable(resolvedRecurring);
        if (!resolvedClientId) {
          setPaypalConfigError(
            language === 'fr-FR'
              ? 'Identifiant client PayPal introuvable sur le serveur. Veuillez réessayer ou contacter le support.'
              : 'PayPal Client ID is not configured on the server yet. Please retry or contact support.'
          );
        }
      } catch (err) {
        if (cancelled) return;
        console.warn('[PayPal Config Fetch Error]', err);
        if (envFallbackPayPalClientId) {
          setPaypalClientId(envFallbackPayPalClientId);
        } else {
          setPaypalConfigError(
            language === 'fr-FR'
              ? 'Impossible de récupérer la configuration PayPal. Vérifiez votre connexion et réessayez.'
              : 'Unable to load PayPal configuration from server. Please check your connection and retry.'
          );
        }
      } finally {
        if (!cancelled) {
          setIsPayPalConfigLoading(false);
        }
      }
    };

    loadPayPalConfig();

    return () => {
      cancelled = true;
    };
  }, [isOpen, paypalRetryNonce, envFallbackPayPalClientId, language]);

  // Load PayPal JS SDK dynamically for international users (with pending-script attachment, timeout guard & retry)
  useEffect(() => {
    if (!isOpen || isUserPremium || isIndia || isPayPalConfigLoading || !paypalClientId) {
      setIsPayPalSdkReady(false);
      return;
    }

    let cancelled = false;
    setPaypalSdkError(null);
    const desiredRecurring = paypalRecurringAvailable ? 'true' : 'false';
    const scriptId = 'paypal-sdk-js';
    let targetScript = document.getElementById(scriptId) as HTMLScriptElement | null;

    if (
      targetScript &&
      targetScript.dataset.clientId === paypalClientId &&
      targetScript.dataset.recurring === desiredRecurring &&
      targetScript.dataset.retryNonce === String(paypalRetryNonce) &&
      targetScript.dataset.status !== 'error' &&
      window.paypal?.Buttons
    ) {
      setIsPayPalSdkReady(true);
      return;
    }

    const failMsg =
      language === 'fr-FR'
        ? 'Les boutons intégrés PayPal sont indisponibles sur ce navigateur. Cliquez sur « Continuer vers le paiement » ci-dessous pour payer directement sur PayPal.'
        : 'Embedded PayPal buttons are unavailable in this browser. Click "Continue to Payment" below to pay directly on PayPal\'s checkout page.';

    const timeoutMs = 6000;
    let loadTimeoutId: number | null = null;

    const clearLoadTimeout = () => {
      if (loadTimeoutId !== null) {
        window.clearTimeout(loadTimeoutId);
        loadTimeoutId = null;
      }
    };

    const handleLoadSuccess = () => {
      clearLoadTimeout();
      if (cancelled) return;
      if (window.paypal?.Buttons) {
        if (targetScript) targetScript.dataset.status = 'ready';
        setPaypalSdkError(null);
        setIsPayPalSdkReady(true);
      } else {
        if (targetScript) targetScript.dataset.status = 'error';
        setIsPayPalSdkReady(false);
        setPaypalSdkError(failMsg);
      }
    };

    const handleLoadFailure = () => {
      clearLoadTimeout();
      if (cancelled) return;
      if (targetScript) targetScript.dataset.status = 'error';
      setIsPayPalSdkReady(false);
      setPaypalSdkError(failMsg);
    };

    if (
      targetScript &&
      (targetScript.dataset.clientId !== paypalClientId ||
        targetScript.dataset.recurring !== desiredRecurring ||
        targetScript.dataset.retryNonce !== String(paypalRetryNonce) ||
        targetScript.dataset.status === 'error')
    ) {
      targetScript.remove();
      targetScript = null;
      try {
        delete (window as any).paypal;
      } catch {}
    }

    loadTimeoutId = window.setTimeout(() => {
      if (!cancelled && !window.paypal?.Buttons) {
        handleLoadFailure();
      }
    }, timeoutMs);

    if (targetScript) {
      // Attach to already-pending script tag so quick modal reopens never spin forever
      targetScript.addEventListener('load', handleLoadSuccess);
      targetScript.addEventListener('error', handleLoadFailure);
      return () => {
        cancelled = true;
        clearLoadTimeout();
        targetScript?.removeEventListener('load', handleLoadSuccess);
        targetScript?.removeEventListener('error', handleLoadFailure);
      };
    }

    const script = document.createElement('script');
    targetScript = script;
    script.id = scriptId;
    script.dataset.clientId = paypalClientId;
    script.dataset.recurring = desiredRecurring;
    script.dataset.retryNonce = String(paypalRetryNonce);
    script.dataset.status = 'loading';
    script.async = true;
    script.src = paypalRecurringAvailable
      ? `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(paypalClientId)}&currency=USD&intent=subscription&vault=true`
      : `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(paypalClientId)}&currency=USD&intent=capture`;

    script.addEventListener('load', handleLoadSuccess);
    script.addEventListener('error', handleLoadFailure);
    document.body.appendChild(script);

    return () => {
      cancelled = true;
      clearLoadTimeout();
      script.removeEventListener('load', handleLoadSuccess);
      script.removeEventListener('error', handleLoadFailure);
    };
  }, [isOpen, isUserPremium, isIndia, isPayPalConfigLoading, paypalClientId, paypalRecurringAvailable, paypalRetryNonce, language]);

  // Helper to load Razorpay SDK dynamically
  const loadRazorpayScript = (): Promise<boolean> => {
    return new Promise((resolve) => {
      if (window.Razorpay) {
        resolve(true);
        return;
      }
      const existingScript = document.getElementById('razorpay-checkout-js');
      if (existingScript) {
        existingScript.addEventListener('load', () => resolve(true));
        existingScript.addEventListener('error', () => resolve(false));
        return;
      }
      const script = document.createElement('script');
      script.id = 'razorpay-checkout-js';
      script.src = 'https://checkout.razorpay.com/v1/checkout.js';
      script.onload = () => resolve(true);
      script.onerror = () => resolve(false);
      document.body.appendChild(script);
    });
  };

  // Verify Razorpay or PayPal Orders v2 transaction on backend and refresh account-status
  const handleVerifyPaymentOnBackend = async (payload: {
    orderId: string;
    paymentId?: string;
    signature?: string;
    provider: 'razorpay' | 'paypal';
  }) => {
    try {
      const uid = authUser?.uid || authUser?.userId;
      const planSnapshot = activePlanRef.current;
      const countrySnapshot = billingCountryRef.current;
      const headers: Record<string, string> = {
        ...getAuthHeaders(),
        'Content-Type': 'application/json',
      };
      if (uid) {
        headers['x-user-id'] = uid;
      }
      if (authUser?.email) {
        headers['x-user-email'] = authUser.email;
      }

      const data = await safeFetchJson('/api/subscription/verify-payment', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          ...payload,
          billingCountry: countrySnapshot,
          planType: planSnapshot.id,
          planId: planSnapshot.id,
          plan: planSnapshot.id,
          userId: uid,
          userEmail: authUser?.email,
        }),
      });

      await refreshAuthoritativeAccountStatus(uid, authUser?.email, data.subscription);

      setPaymentSuccessMessage(
        language === 'fr-FR'
          ? 'Paiement vérifié avec succès ! Bienvenue dans Study Planner Premium.'
          : 'Payment verified successfully! Welcome to Study Planner Premium.'
      );

      setTimeout(() => {
        setIsLoading(false);
        onClose();
      }, 1500);
    } catch (err: any) {
      const displayErr = err?.message || `Payment verification failed. Please contact ${SUPPORT_EMAIL}.`;
      console.error('[Verify Payment Error]', err);
      setError(displayErr);
      setIsLoading(false);
    }
  };

  // Verify PayPal Subscriptions API recurring purchase on backend and refresh account-status
  const handleActivatePayPalSubscription = async (subscriptionId: string) => {
    try {
      const uid = authUser?.uid || authUser?.userId;
      const headers: Record<string, string> = {
        ...getAuthHeaders(),
        'Content-Type': 'application/json',
      };
      if (uid) headers['x-user-id'] = uid;
      if (authUser?.email) headers['x-user-email'] = authUser.email;

      const actData = await safeFetchJson('/api/subscription/paypal/activate-subscription', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({ subscriptionId }),
      });

      await refreshAuthoritativeAccountStatus(uid, authUser?.email, actData.subscription);

      setPaymentSuccessMessage(
        language === 'fr-FR'
          ? 'Abonnement PayPal activé avec succès ! Bienvenue dans Study Planner Premium.'
          : 'PayPal subscription verified and activated! Welcome to Study Planner Premium.'
      );

      setTimeout(() => {
        setIsLoading(false);
        onClose();
      }, 1500);
    } catch (err: any) {
      console.error('[PayPal Subscription Activate Error]', err);
      setError(err?.message || `PayPal activation failed. Please contact ${SUPPORT_EMAIL}.`);
      setIsLoading(false);
    }
  };

  // Render interactive PayPal Buttons when international PayPal SDK is ready and user is signed in
  useEffect(() => {
    if (
      !isOpen ||
      isUserPremium ||
      isIndia ||
      !isPayPalSdkReady ||
      !window.paypal?.Buttons ||
      !paypalContainerRef.current ||
      !authUser ||
      !isRealUserId(authUser.uid || authUser.userId)
    ) {
      return;
    }

    const container = paypalContainerRef.current;
    container.innerHTML = '';
    let disposed = false;

    const uid = authUser.uid || authUser.userId;
    const buildHeaders = (): Record<string, string> => {
      const headers: Record<string, string> = {
        ...getAuthHeaders(),
        'Content-Type': 'application/json',
      };
      if (uid) headers['x-user-id'] = uid;
      if (authUser.email) headers['x-user-email'] = authUser.email;
      return headers;
    };

    const buttonConfig: Record<string, any> = {
      style: {
        layout: 'vertical',
        color: 'gold',
        shape: 'pill',
        label: paypalRecurringAvailable ? 'subscribe' : 'paypal',
        height: 44,
      },
      onCancel: () => {
        setIsLoading(false);
      },
      onError: (ppErr: any) => {
        if (disposed) return;
        console.error('[PayPal Buttons Error]', ppErr);
        setIsLoading(false);
        setError(
          (typeof ppErr?.message === 'string' && ppErr.message) ||
            (language === 'fr-FR'
              ? `Erreur PayPal lors du paiement. Contactez ${SUPPORT_EMAIL} si besoin.`
              : `PayPal checkout encountered an issue. Please try again or contact ${SUPPORT_EMAIL}.`)
        );
      },
    };

    if (paypalRecurringAvailable) {
      buttonConfig.createSubscription = async () => {
        setIsLoading(true);
        setError(null);
        setPaymentSuccessMessage(null);
        const plan = activePlanRef.current;
        const subData = await safeFetchJson('/api/subscription/paypal/create-subscription', {
          method: 'POST',
          credentials: 'include',
          headers: buildHeaders(),
          body: JSON.stringify({
            planType: plan.id === 'yearly' ? 'yearly' : 'monthly',
            billingCountry: billingCountryRef.current,
          }),
        });
        if (!subData?.subscriptionId) {
          throw new Error('Server did not return a PayPal subscriptionId.');
        }
        return subData.subscriptionId;
      };
      buttonConfig.onApprove = async (data: any) => {
        if (!data?.subscriptionID) {
          throw new Error('Missing PayPal subscriptionID from approval callback.');
        }
        await handleActivatePayPalSubscription(String(data.subscriptionID));
      };
    } else {
      buttonConfig.createOrder = async () => {
        setIsLoading(true);
        setError(null);
        setPaymentSuccessMessage(null);
        const plan = activePlanRef.current;
        const orderData = await safeFetchJson('/api/subscription/create-order', {
          method: 'POST',
          credentials: 'include',
          headers: buildHeaders(),
          body: JSON.stringify({
            planType: plan.id,
            planId: plan.id,
            plan: plan.id,
            billingCountry: billingCountryRef.current,
            country: billingCountryRef.current,
          }),
        });
        if (orderData?.alreadyActive && isEntitlementActive(orderData.subscription)) {
          await refreshAuthoritativeAccountStatus(uid, authUser.email, orderData.subscription);
          throw new Error('ALREADY_PREMIUM');
        }
        if (!orderData?.orderId) {
          throw new Error('Server did not return a valid PayPal orderId.');
        }
        return orderData.orderId;
      };
      buttonConfig.onApprove = async (data: any) => {
        if (!data?.orderID) {
          throw new Error('Missing PayPal orderID from approval callback.');
        }
        await handleVerifyPaymentOnBackend({
          orderId: String(data.orderID),
          provider: 'paypal',
        });
      };
    }

    try {
      const buttons = window.paypal.Buttons(buttonConfig);
      if (buttons && typeof buttons.render === 'function') {
        buttons.render(container).catch((renderErr: any) => {
          if (!disposed) {
            console.warn('[PayPal Buttons Render Warning]', renderErr);
            setPaypalSdkError(
              language === 'fr-FR'
                ? 'Impossible d\'afficher les boutons PayPal. Cliquez sur Réessayer.'
                : 'PayPal buttons failed to render cleanly. Click Retry below to reload PayPal.'
            );
          }
        });
      }
    } catch (renderEx: any) {
      console.warn('[PayPal Buttons Exception]', renderEx);
      if (!disposed) {
        setPaypalSdkError(
          language === 'fr-FR'
            ? 'Erreur lors de l\'initialisation de PayPal Checkout. Cliquez sur Réessayer.'
            : 'PayPal initialization failed. Click Retry below to reload PayPal.'
        );
      }
    }

    return () => {
      disposed = true;
      if (container) {
        container.innerHTML = '';
      }
    };
  }, [isOpen, isUserPremium, isIndia, isPayPalConfigLoading, paypalConfigError, paypalSdkError, isPayPalSdkReady, paypalRecurringAvailable, activeUid, language]);

  // Execute checkout with duplicate purchase protection (Razorpay for India, PayPal hosted redirect for International)
  const handleCheckout = async () => {
    // Client-side guard: Never allow an already active premium subscriber to start checkout
    if (isUserPremium) {
      setError(
        language === 'fr-FR'
          ? 'Votre abonnement Premium est déjà actif. Aucun débit supplémentaire ne sera effectué.'
          : 'Your Premium subscription is already active. You will not be charged again.'
      );
      return;
    }

    if (!authUser || !authUser.uid) {
      setError(
        language === 'fr-FR'
          ? 'Veuillez d\'abord créer un compte ou vous connecter pour continuer vers le paiement.'
          : 'Please create an account or sign in first to continue to payment.'
      );
      const authElem = document.getElementById('email-account-auth-container');
      if (authElem) {
        authElem.scrollIntoView({ behavior: 'smooth' });
      }
      return;
    }

    setIsLoading(true);
    setError(null);
    setPaymentSuccessMessage(null);

    try {
      const uid = authUser.uid || authUser.userId;
      const headers: Record<string, string> = {
        ...getAuthHeaders(),
        'Content-Type': 'application/json',
      };
      if (uid) {
        headers['x-user-id'] = uid;
      }
      if (authUser.email) {
        headers['x-user-email'] = authUser.email;
      }

      if (!isIndia) {
        const origin = typeof window !== 'undefined' ? window.location.origin : '';
        const targetPlan = activePlan.id === 'yearly' ? 'yearly' : activePlan.id === 'quarterly' ? 'quarterly' : 'monthly';

        if (paypalRecurringAvailable && (targetPlan === 'monthly' || targetPlan === 'yearly')) {
          const subData = await safeFetchJson('/api/subscription/paypal/create-subscription', {
            method: 'POST',
            credentials: 'include',
            headers,
            body: JSON.stringify({
              planType: targetPlan,
              billingCountry,
              ...(origin ? {
                returnUrl: `${origin}/?paypal_subscription=success&plan=${targetPlan}`,
                cancelUrl: `${origin}/?paypal_subscription=cancelled`,
              } : {}),
            }),
          });
          if (subData?.alreadyActive && isEntitlementActive(subData.subscription)) {
            await refreshAuthoritativeAccountStatus(uid, authUser.email, subData.subscription);
            setIsLoading(false);
            return;
          }
          const subRedirect = subData?.approveUrl || subData?.approvalUrl;
          if (subRedirect && typeof subRedirect === 'string') {
            window.location.assign(subRedirect);
            return;
          }
          throw new Error('PayPal subscription approval URL was not returned by server.');
        }

        const orderData = await safeFetchJson('/api/subscription/create-order', {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify({
            planType: targetPlan,
            planId: targetPlan,
            plan: targetPlan,
            billingCountry,
            country: billingCountry,
            ...(origin ? {
              returnUrl: `${origin}/?paypal_checkout=success&plan=${targetPlan}`,
              cancelUrl: `${origin}/?paypal_checkout=cancelled`,
            } : {}),
          }),
        });

        if (orderData.alreadyActive && isEntitlementActive(orderData.subscription) && isRealUserId(uid)) {
          await refreshAuthoritativeAccountStatus(uid, authUser.email, orderData.subscription);
          setIsLoading(false);
          return;
        }

        const approveRedirect = orderData?.approveUrl || orderData?.approvalUrl;
        if (approveRedirect && typeof approveRedirect === 'string') {
          window.location.assign(approveRedirect);
          return;
        }
        throw new Error('PayPal checkout approval URL was not returned by server.');
      }

      // 1. India Checkout: Create Razorpay order on secure backend (Backend enforces duplicate protection)
      const orderData = await safeFetchJson('/api/subscription/create-order', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          planType: activePlan.id,
          planId: activePlan.id,
          plan: activePlan.id,
          billingCountry: billingCountry,
          country: billingCountry,
          userId: uid,
          userEmail: authUser.email,
        }),
      });

      // If backend reports subscription is already active, acknowledge without charging
      if (orderData.alreadyActive && isEntitlementActive(orderData.subscription) && isRealUserId(uid)) {
        setError(null);
        setPaymentSuccessMessage(
          language === 'fr-FR'
            ? 'Votre abonnement Premium est déjà actif.'
            : 'Your Premium subscription is already active.'
        );
        setServerSubscription(orderData.subscription);
        saveStoredEntitlement(orderData.subscription, 'server', {
          userId: uid,
          userEmail: authUser.email || undefined,
        });
        if (onSuccess) {
          onSuccess(orderData.subscription);
        }
        setIsLoading(false);
        return;
      }

      const { orderId, provider, keyId, amount, currency } = orderData;

      if (provider === 'razorpay') {
        const isScriptLoaded = await loadRazorpayScript();

        if (isScriptLoaded && window.Razorpay) {
          const options = {
            key: keyId,
            amount: Math.round(amount * 100), // in paise
            currency: currency,
            name: 'Study Planner Premium',
            description: `${activePlan.title} (${activePlan.formattedPrice})`,
            order_id: orderId,
            prefill: {
              name: authUser.displayName || 'Student',
              email: authUser.email || '',
            },
            theme: {
              color: '#6750A4',
            },
            handler: async (response: any) => {
              await handleVerifyPaymentOnBackend({
                orderId: response.razorpay_order_id || orderId,
                paymentId: response.razorpay_payment_id,
                signature: response.razorpay_signature,
                provider: 'razorpay',
              });
            },
            modal: {
              ondismiss: () => {
                setIsLoading(false);
              },
            },
          };

          const rzp = new window.Razorpay(options);
          rzp.open();
        } else {
          throw new Error('Razorpay Checkout SDK failed to load. Please check your network connection.');
        }
      } else {
        throw new Error('Unsupported payment provider');
      }
    } catch (err: any) {
      console.error('Checkout error:', err);
      // If error indicates already premium, verify payload before syncing authoritative subscription
      const uid = authUser?.uid || authUser?.userId;
      const existingSub = err?.data?.subscription;
      if (
        (err?.code === 'ALREADY_PREMIUM' || err?.data?.alreadyActive || err?.message?.includes('ALREADY_PREMIUM')) &&
        isEntitlementActive(existingSub) &&
        isRealUserId(uid)
      ) {
        setError(null);
        setPaymentSuccessMessage(
          language === 'fr-FR'
            ? 'Votre abonnement Premium est déjà actif.'
            : 'Your Premium subscription is already active.'
        );
        setServerSubscription(existingSub);
        saveStoredEntitlement(existingSub, 'server', {
          userId: uid,
          userEmail: authUser?.email || undefined,
        });
        if (onSuccess) {
          onSuccess(existingSub);
        }
        setIsLoading(false);
        return;
      }
      const displayErr = err?.message || 'Payment initiation failed. Please try again.';
      setError(displayErr);
      setIsLoading(false);
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" id="upgrade-modal-backdrop">
          <motion.div
            variants={modalBackdropVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="fixed inset-0 bg-slate-900/80 backdrop-blur-md"
            onClick={onClose}
          />
          <motion.div 
            variants={modalPanelVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="relative w-full max-w-lg bg-white rounded-3xl shadow-2xl border border-slate-100 flex flex-col max-h-[92vh] overflow-hidden text-slate-800 z-10" 
            id="upgrade-modal-card"
          >
            
            {/* Modal Header */}
            <div className="flex items-center justify-between p-5 border-b border-slate-100 bg-slate-50/70 shrink-0">
              <div className="flex items-center gap-2.5">
                <img 
                  src={`${(import.meta.env.BASE_URL || '/').replace(/\/$/, '')}/logo.png`}
                  alt="Study Planner Logo" 
                  className="w-9 h-9 rounded-xl object-cover shadow-sm border border-slate-200/80 shrink-0" 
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
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-base font-bold text-[#1D1B20] tracking-tight">
                      Study Planner Premium
                    </h3>
                    {isUserPremium && (
                      <span className="text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300 px-2 py-0.5 rounded-full flex items-center gap-1">
                        <Sparkles className="w-3 h-3 text-emerald-600" />
                        <span>{language === 'fr-FR' ? 'Actif' : 'Active'}</span>
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-[#49454F]">
                    {isUserPremium ? (language === 'fr-FR' ? 'Votre abonnement Premium est actif.' : 'Your Premium subscription is active.') : t('premium.upgradeSubtitle')}
                  </p>
                </div>
              </div>
              <button 
                onClick={onClose}
                className="w-8 h-8 rounded-full bg-white border border-slate-200/70 flex items-center justify-center text-slate-500 hover:text-slate-800 hover:bg-slate-100 transition-colors cursor-pointer"
                id="close-upgrade-modal-btn"
                title={t('action.cancel')}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Scrollable Content Body */}
            <div className="p-6 overflow-y-auto space-y-6 flex-1">

              {/* ========================================================================= */}
              {/* CASE 1: USER IS ALREADY ACTIVE PREMIUM -> SHOW STATUS, NEVER SHOW PURCHASE */}
              {/* ========================================================================= */}
              {isUserPremium ? (
                <div className="space-y-5" id="premium-active-view">
                  
                  {/* Premium Active Hero Card */}
                  <div className="p-5 bg-gradient-to-br from-emerald-50 via-teal-50/50 to-emerald-50 border border-emerald-200/80 rounded-2xl space-y-3" id="premium-active-hero-banner">
                    <div className="flex items-center gap-2.5">
                      <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shadow-md shadow-emerald-600/20 shrink-0">
                        <Sparkles className="w-5 h-5 text-white animate-pulse" />
                      </div>
                      <div>
                        <div className="text-xs font-extrabold text-emerald-900 uppercase tracking-wider flex items-center gap-1.5">
                          <span>{language === 'fr-FR' ? 'PREMIUM ACTIF ✓' : 'PREMIUM ACTIVE ✓'}</span>
                        </div>
                        <h4 className="text-sm font-bold text-slate-900 mt-0.5">
                          {language === 'fr-FR' ? 'Votre abonnement Premium est actif.' : 'Your Premium subscription is active.'}
                        </h4>
                      </div>
                    </div>
                    <p className="text-xs text-emerald-950/80 leading-relaxed">
                      {language === 'fr-FR' ? 'Vous disposez d\'un accès illimité et complet à l\'ensemble des fonctionnalités de Study Planner. Votre abonnement est relié en toute sécurité à votre espace de travail.' : 'You have complete, unlimited access to all Study Planner features. Your active subscription is securely linked to your workspace.'}
                    </p>
                  </div>

                  {/* Authoritative Subscription Details Breakdown */}
                  <div className="p-4.5 bg-slate-50/90 rounded-2xl border border-slate-200/80 space-y-3" id="subscription-details-breakdown">
                    <div className="text-[11px] font-bold text-slate-700 uppercase tracking-wider flex items-center justify-between">
                      <span>{t('settings.subscriptionStatus')}</span>
                      <span className="text-[10px] text-emerald-700 font-bold bg-emerald-100/80 px-2 py-0.5 rounded-full">
                        {language === 'fr-FR' ? 'Statut certifié' : 'Authoritative Status'}
                      </span>
                    </div>

                    <div className="space-y-2 text-xs divide-y divide-slate-200/60">
                      <div className="flex items-center justify-between pt-1">
                        <span className="text-slate-500 font-medium flex items-center gap-1.5">
                          <Zap className="w-3.5 h-3.5 text-[#6750A4]" />
                          {t('settings.planLabel')}
                        </span>
                        <span className="font-bold text-slate-900">
                          {getPlanDisplayName(effectiveSubscription, language)}
                        </span>
                      </div>

                      <div className="flex items-center justify-between pt-2">
                        <span className="text-slate-500 font-medium flex items-center gap-1.5">
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                          {language === 'fr-FR' ? 'Statut' : 'Status'}
                        </span>
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800">
                          {language === 'fr-FR' ? 'Actif ✓' : 'Active ✓'}
                        </span>
                      </div>

                      <div className="flex items-center justify-between pt-2">
                        <span className="text-slate-500 font-medium flex items-center gap-1.5">
                          <CreditCard className="w-3.5 h-3.5 text-slate-500" />
                          {t('settings.gatewayLabel')}
                        </span>
                        <span className="font-bold text-slate-900 uppercase">
                          {effectiveSubscription?.paymentGateway || (effectiveSubscription as any)?.paymentProvider || 'Razorpay'}
                        </span>
                      </div>

                      {effectiveSubscription?.expiryDate && (
                        <div className="flex items-center justify-between pt-2">
                          <span className="text-slate-500 font-medium flex items-center gap-1.5">
                            <Calendar className="w-3.5 h-3.5 text-slate-500" />
                            {t('settings.validUntil')}
                          </span>
                          <span className="font-bold text-slate-900">
                            {formatDate(effectiveSubscription.expiryDate)}
                          </span>
                        </div>
                      )}

                      {(effectiveSubscription?.transactionId || (effectiveSubscription as any)?.paymentId) && (
                        <div className="flex items-center justify-between pt-2">
                          <span className="text-slate-500 font-medium flex items-center gap-1.5">
                            <Hash className="w-3.5 h-3.5 text-slate-500" />
                            {t('settings.refLabel')}
                          </span>
                          <span className="font-mono text-[11px] text-slate-700 bg-slate-200/60 px-2 py-0.5 rounded-md truncate max-w-[180px]">
                            {effectiveSubscription?.transactionId || (effectiveSubscription as any)?.paymentId}
                          </span>
                        </div>
                      )}

                      <div className="flex items-center justify-between pt-2">
                        <span className="text-slate-500 font-medium flex items-center gap-1.5">
                          <Globe className="w-3.5 h-3.5 text-slate-500" />
                          {language === 'fr-FR' ? 'Compte' : 'Account'}
                        </span>
                        <span className="font-medium text-slate-800 truncate max-w-[200px]">
                          {authUser?.displayName || authUser?.name || (authUser?.email && !authUser.email.endsWith('@studyplanner.internal') ? authUser.email : null) || profile?.name || (language === 'fr-FR' ? 'Utilisateur actif' : 'Active Workspace User')}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Account & Entitlement Association Card */}
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-bold text-slate-700 uppercase tracking-wider flex items-center justify-between">
                      <span>{language === 'fr-FR' ? 'Gestion du compte' : 'Account Management'}</span>
                      <span className="text-[10px] text-slate-400 font-medium">{language === 'fr-FR' ? 'Identité vérifiée' : 'Verified Identity'}</span>
                    </div>

                    <EmailAuthCard
                      authUser={authUser}
                      onAuthSuccess={(user, hasActiveSubscription, sub) => {
                        if (onAuthSuccess) {
                          onAuthSuccess(user, hasActiveSubscription, sub);
                        }
                        if (hasActiveSubscription && sub && onSuccess) {
                          onSuccess(sub);
                        }
                      }}
                      onSignOut={onSignOut}
                    />
                  </div>

                  {/* All Unlimited Features Active Banner */}
                  <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200/80 space-y-2.5">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-[#1D1B20] uppercase tracking-wider">
                      <Zap className="w-4 h-4 text-[#6750A4]" />
                      <span>{language === 'fr-FR' ? 'Tous les privilèges Premium activés :' : 'All Premium Privileges Active:'}</span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-xs text-[#1D1B20] font-medium">
                      <div className="flex items-center gap-2">
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>{language === 'fr-FR' ? 'Matières & Cours illimités' : 'Unlimited Subjects & Courses'}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>{t('premium.unlimitedTimetable')}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>{language === 'fr-FR' ? 'Devoirs & Tâches illimités' : 'Unlimited Assignments & Tasks'}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>{t('premium.unlimitedNotes')}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>{language === 'fr-FR' ? 'Examens & Rappels illimités' : 'Unlimited Exams & Reminders'}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>{t('premium.analytics')}</span>
                      </div>
                    </div>
                  </div>

                  {/* Anti-Duplicate Payment Assurance */}
                  <div className="p-3 bg-emerald-50/70 border border-emerald-200/60 rounded-xl text-xs text-emerald-800 flex items-start gap-2">
                    <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    <span>
                      <strong>{language === 'fr-FR' ? 'Abonnement protégé :' : 'Protected Subscription:'}</strong> {language === 'fr-FR' ? 'Votre compte Premium est actif. Aucun paiement supplémentaire ne vous sera demandé pour cette période.' : 'Your Premium account is active. You will never be asked to pay again for this active period.'}
                    </span>
                  </div>

                </div>
              ) : (
                /* ========================================================================= */
                /* CASE 2: FREE / EXPIRED USER -> SHOW UPGRADE SELECTION & CHECKOUT FLOW     */
                /* ========================================================================= */
                <div className="space-y-6" id="free-plan-upgrade-view">

                  {/* Limit Context Notification (if triggered by user hitting a free cap) */}
                  {limitReason && (
                    <div className="p-3.5 bg-amber-50 border border-amber-200/90 rounded-2xl flex items-start gap-2.5 text-xs text-amber-900" id="limit-reason-banner">
                      <Zap className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                      <div>
                        <span className="font-bold">{language === 'fr-FR' ? 'Limite du forfait gratuit atteinte : ' : 'Free Plan Limit Reached: '}</span>
                        <span>{limitReason}</span>
                      </div>
                    </div>
                  )}

                  {/* Billing Country Selection & Currency Routing */}
                  <div className="p-3.5 bg-slate-50/90 rounded-2xl border border-slate-200/80 space-y-2.5" id="billing-country-card">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-700 uppercase tracking-wider">
                        <Globe className="w-3.5 h-3.5 text-[#6750A4]" />
                        <span>{t('premium.billingCountry')}</span>
                      </div>
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-white border border-slate-200 text-slate-700 flex items-center gap-1">
                        <span>{countryConfig.flag}</span>
                        <span>{countryConfig.currency} • {isIndia ? 'Razorpay' : 'PayPal'}</span>
                      </span>
                    </div>

                    <div className="relative">
                      <select
                        id="billing-country-select"
                        value={billingCountry}
                        onChange={(e) => handleCountryChange(e.target.value)}
                        className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-800 appearance-none focus:outline-none focus:ring-2 focus:ring-[#6750A4]/30 focus:border-[#6750A4] cursor-pointer"
                      >
                        {SUPPORTED_COUNTRIES.map((c) => (
                          <option key={c.code} value={c.code}>
                            {c.flag} {c.name} ({c.currency} • {c.gateway === 'razorpay' ? 'Razorpay' : 'PayPal'})
                          </option>
                        ))}
                      </select>
                      <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-3 text-slate-500">
                        <ArrowRight className="w-3.5 h-3.5 rotate-90" />
                      </div>
                    </div>

                    <p className="text-[10px] text-slate-500 leading-tight">
                      {isIndia ? t('premium.indiaGatewayNotice') : t('premium.intlGatewayNotice')}
                    </p>
                  </div>

                  {/* Pricing Cards Selection */}
                  <div className="space-y-2">
                    <div className="text-[11px] font-bold text-slate-700 uppercase tracking-wider flex items-center justify-between">
                      <span>{language === 'fr-FR' ? 'Sélectionnez votre formule' : 'Select Subscription Plan'}</span>
                      <span className="text-[10px] text-slate-400 font-medium">{language === 'fr-FR' ? `Facturé en ${countryConfig.currency}` : `Billed in ${countryConfig.currency}`}</span>
                    </div>

                    <div className="grid grid-cols-1 gap-2.5">
                      {plans.map((plan: PlanOption) => {
                        const isSelected = selectedPlanId === plan.id;
                        return (
                          <div
                            key={plan.id}
                            onClick={() => setSelectedPlanId(plan.id)}
                            className={`p-4 rounded-2xl border-2 transition-all cursor-pointer flex items-center justify-between ${
                              isSelected
                                ? 'border-[#6750A4] bg-[#6750A4]/5 shadow-sm'
                                : 'border-slate-200/80 bg-white hover:border-slate-300'
                            }`}
                            id={`plan-card-${plan.id}`}
                          >
                            <div className="space-y-0.5">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-bold text-[#1D1B20]">{plan.title}</span>
                                {plan.badge && (
                                  <span className="text-[9px] font-bold bg-[#6750A4] text-white px-2 py-0.5 rounded-full uppercase tracking-wider">
                                    {plan.badge}
                                  </span>
                                )}
                              </div>
                              <p className="text-[11px] text-[#49454F]">{plan.savingsText || plan.billingText || (language === 'fr-FR' ? 'Accès complet sans interruption' : 'Full uninterrupted access')}</p>
                            </div>

                            <div className="text-right">
                              <div className="text-sm font-extrabold text-[#1D1B20]">
                                {plan.formattedPrice}
                              </div>
                              {plan.monthlyEquivalent && (
                                <div className="text-[10px] text-[#6750A4] font-medium">
                                  {language === 'fr-FR' ? `Équivalent ${plan.monthlyEquivalent}` : `${plan.monthlyEquivalent} equivalent`}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Simple Account & Verification Section */}
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-bold text-slate-700 uppercase tracking-wider flex items-center justify-between">
                      <span>{t('settings.accountProtection')}</span>
                      <span className="text-[10px] text-slate-400 font-medium">{language === 'fr-FR' ? 'Compte vérifié' : 'Verified Account'}</span>
                    </div>

                    <EmailAuthCard
                      authUser={authUser}
                      onAuthSuccess={(user, hasActiveSubscription, sub) => {
                        if (onAuthSuccess) {
                          onAuthSuccess(user, hasActiveSubscription, sub);
                        }
                        if (hasActiveSubscription && sub && onSuccess) {
                          onSuccess(sub);
                        }
                      }}
                      onSignOut={onSignOut}
                    />
                  </div>

                  {/* Premium Features Included */}
                  <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200/80 space-y-2.5">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-[#1D1B20] uppercase tracking-wider">
                      <Zap className="w-4 h-4 text-[#6750A4]" />
                      <span>{language === 'fr-FR' ? 'Inclus dans l\'abonnement Premium :' : 'Everything Included in Premium:'}</span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-xs text-[#1D1B20] font-medium">
                      <div className="flex items-center gap-2">
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>{t('premium.unlimitedTasks')}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>{t('premium.unlimitedTimetable')}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>{language === 'fr-FR' ? 'Devoirs illimités' : 'Unlimited Assignments'}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>{t('premium.unlimitedNotes')}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>{language === 'fr-FR' ? 'Examens illimités' : 'Unlimited Exams'}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>{t('premium.analytics')}</span>
                      </div>
                    </div>
                  </div>

                  {/* International PayPal Checkout Container */}
                  {!isIndia && (
                    <div className="p-4 bg-slate-50/90 rounded-2xl border border-slate-200/90 space-y-3" id="paypal-checkout-section">
                      <div className="flex items-center justify-between text-xs font-bold text-slate-800">
                        <div className="flex items-center gap-2">
                          <CreditCard className="w-4 h-4 text-[#6750A4]" />
                          <span>
                            {language === 'fr-FR'
                              ? 'Paiement international sécurisé via PayPal'
                              : 'Secure International Checkout with PayPal'}
                          </span>
                        </div>
                        <span className="text-[10px] font-bold text-indigo-700 bg-indigo-100/80 px-2 py-0.5 rounded-full">
                          USD ($) • {activeGateway.name}{paypalMode === 'sandbox' ? ' (Sandbox)' : ''}
                        </span>
                      </div>

                      <p className="text-[11px] text-slate-500">
                        {language === 'fr-FR'
                          ? 'Payez avec PayPal ou carte bancaire : votre accès Premium s\'active immédiatement et se synchronise automatiquement.'
                          : activeGateway.description}
                      </p>

                      {isPayPalConfigLoading ? (
                        <div className="flex items-center justify-center gap-2 py-3 text-xs text-slate-600" id="paypal-config-loading">
                          <Loader2 className="w-4 h-4 animate-spin text-[#6750A4]" />
                          <span>{t('premium.paypalLoading')}</span>
                        </div>
                      ) : paypalConfigError || !paypalClientId ? (
                        <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl space-y-2" id="paypal-config-error">
                          <p className="text-[11px] text-amber-800 font-semibold">
                            {paypalConfigError ||
                              (language === 'fr-FR'
                                ? 'PayPal Checkout est en attente de configuration serveur.'
                                : 'PayPal Checkout is awaiting live server key configuration.')}
                          </p>
                          <button
                            type="button"
                            onClick={() => setPaypalRetryNonce((n) => n + 1)}
                            id="retry-paypal-config-btn"
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white hover:bg-amber-100/70 border border-amber-300 text-amber-900 rounded-lg text-[11px] font-bold transition-colors cursor-pointer"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                            <span>{language === 'fr-FR' ? 'Réessayer' : 'Retry PayPal'}</span>
                          </button>
                        </div>
                      ) : !authUser || !isRealUserId(activeUid) ? (
                        <button
                          type="button"
                          onClick={() => {
                            const authElem = document.getElementById('email-account-auth-container');
                            if (authElem) authElem.scrollIntoView({ behavior: 'smooth' });
                          }}
                          className="w-full py-2.5 px-3 bg-white border border-indigo-200 hover:border-indigo-400 text-[#6750A4] text-xs font-bold rounded-xl transition-colors cursor-pointer"
                        >
                          {language === 'fr-FR'
                            ? 'Connectez-vous ou créez un compte ci-dessus pour payer via PayPal'
                            : 'Sign in or create an account above to pay with PayPal'}
                        </button>
                      ) : (
                        <div className="space-y-2">
                          {paypalSdkError ? (
                            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl space-y-2" id="paypal-sdk-error">
                              <p className="text-[11px] text-rose-700 font-semibold">{paypalSdkError}</p>
                              <button
                                type="button"
                                onClick={() => setPaypalRetryNonce((n) => n + 1)}
                                id="retry-paypal-sdk-btn"
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white hover:bg-rose-100/60 border border-rose-300 text-rose-800 rounded-lg text-[11px] font-bold transition-colors cursor-pointer"
                              >
                                <RefreshCw className="w-3.5 h-3.5" />
                                <span>{language === 'fr-FR' ? 'Recharger PayPal' : 'Retry PayPal'}</span>
                              </button>
                            </div>
                          ) : !isPayPalSdkReady ? (
                            <div className="flex items-center justify-center gap-2 py-3 text-xs text-slate-600" id="paypal-sdk-loading">
                              <Loader2 className="w-4 h-4 animate-spin text-[#6750A4]" />
                              <span>{t('premium.paypalLoading')}</span>
                            </div>
                          ) : null}
                          <div
                            id="paypal-button-container"
                            ref={paypalContainerRef}
                            className={isPayPalSdkReady && !paypalSdkError ? 'min-h-[46px]' : 'hidden'}
                          />
                        </div>
                      )}
                    </div>
                  )}

                  {/* Error Message */}
                  {error && (
                    <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-700 font-medium flex items-center gap-2">
                      <AlertCircle className="w-4 h-4 text-rose-500 shrink-0" />
                      <span>{error}</span>
                    </div>
                  )}

                  {/* Success Message */}
                  {paymentSuccessMessage && (
                    <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-800 font-bold flex items-center gap-2">
                      <ShieldCheck className="w-5 h-5 text-emerald-600 shrink-0" />
                      <span>{paymentSuccessMessage}</span>
                    </div>
                  )}

                </div>
              )}

            </div>

            {/* Modal Footer */}
            <div className="p-5 border-t border-slate-100 bg-slate-50/70 shrink-0 space-y-2">
              {isUserPremium ? (
                /* ========================================================================= */
                /* ACTIVE PREMIUM SUBSCRIBER FOOTER: NO CHECKOUT BUTTON                      */
                /* ========================================================================= */
                <div className="space-y-2.5">
                  <button
                    onClick={onClose}
                    className="w-full py-3.5 px-4 text-xs font-bold rounded-2xl shadow-md flex items-center justify-center gap-2 transition-all cursor-pointer text-white bg-emerald-700 hover:bg-emerald-800"
                    id="premium-active-done-btn"
                  >
                    <Check className="w-4 h-4" />
                    <span>{language === 'fr-FR' ? 'Premium actif — Retourner à l\'application' : 'Premium Active — Return to App'}</span>
                  </button>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 px-1">
                    <div className="flex items-center gap-1.5">
                      <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                      <span>{language === 'fr-FR' ? 'Abonnement actif en règle' : 'Active Subscription in Good Standing'}</span>
                    </div>
                    <div className="flex items-center gap-3">
                      <a
                        href={buildSupportMailto(activeUid, authUser?.email)}
                        className="inline-flex items-center gap-1 text-[#6750A4] hover:underline font-semibold"
                        id="upgrade-active-support-link"
                      >
                        <Mail className="w-3 h-3" />
                        <span>{language === 'fr-FR' ? 'Support' : 'Contact Support'}</span>
                      </a>
                      {onOpenRestore && (
                        <button
                          type="button"
                          onClick={onOpenRestore}
                          className="text-[#6750A4] hover:underline font-semibold cursor-pointer"
                        >
                          {t('settings.restorePurchase')}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                /* ========================================================================= */
                /* FREE / EXPIRED USER FOOTER: PURCHASE BUTTON & SUPPORT LINKS               */
                /* ========================================================================= */
                <div className="space-y-2">
                  <button
                    onClick={handleCheckout}
                    disabled={isLoading || !!paymentSuccessMessage}
                    className={`w-full py-3.5 px-4 text-xs font-bold rounded-2xl shadow-lg flex items-center justify-center gap-2 transition-all disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer text-white bg-[#6750A4] hover:bg-[#503E84] shadow-[#6750A4]/20`}
                    id="pay-now-btn"
                  >
                    {isLoading ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>
                          {language === 'fr-FR'
                            ? 'Redirection sécurisée vers le paiement...'
                            : 'Opening Secure Checkout...'}
                        </span>
                      </>
                    ) : (
                      <span>
                        {isIndia
                          ? (language === 'fr-FR'
                              ? `Continuer vers Razorpay — ${activePlan.formattedPrice} →`
                              : `Continue with Razorpay — ${activePlan.formattedPrice} →`)
                          : (language === 'fr-FR'
                              ? `Continuer vers le paiement — ${activePlan.formattedPrice} →`
                              : `Continue to Payment — ${activePlan.formattedPrice} →`)}
                      </span>
                    )}
                  </button>

                  <div className="flex flex-wrap items-center justify-center gap-2 text-[10px] text-[#49454F]">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                    <span>{language === 'fr-FR' ? 'Transaction chiffrée 256 bits conforme aux normes bancaires' : 'Encrypted 256-bit bank grade transaction'}</span>
                    {onOpenRestore && (
                      <>
                        <span>•</span>
                        <button
                          type="button"
                          onClick={onOpenRestore}
                          id="upgrade-restore-existing-btn"
                          className="text-[#6750A4] hover:underline font-semibold cursor-pointer"
                        >
                          {language === 'fr-FR' ? 'Restaurer un compte existant' : 'Restore Existing Account'}
                        </button>
                      </>
                    )}
                    <span>•</span>
                    <a
                      href={buildSupportMailto(activeUid, authUser?.email)}
                      id="upgrade-support-email-link"
                      className="inline-flex items-center gap-1 text-[#6750A4] hover:underline font-semibold"
                    >
                      <Mail className="w-3 h-3" />
                      <span>{SUPPORT_EMAIL}</span>
                    </a>
                  </div>
                </div>
              )}
            </div>

          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
