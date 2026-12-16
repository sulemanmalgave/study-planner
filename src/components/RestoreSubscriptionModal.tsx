import React, { useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { X, RotateCcw, ShieldCheck, Check, AlertCircle, Loader2, Receipt, LifeBuoy, Copy } from 'lucide-react';
import { Subscription } from '../types';
import { modalBackdropVariants, modalPanelVariants } from '../lib/animations';
import {
  getDevicePurchaseReferences,
  getStoredEntitlement,
  isEntitlementActive,
  saveStoredEntitlement,
} from '../lib/entitlement';
import { AuthUserProfile, getAuthHeaders } from '../lib/emailAuth';
import EmailAuthCard from './EmailAuthCard';
import { useTranslation } from '../lib/i18n';

type RestoreProviderOption = 'auto' | 'paypal' | 'razorpay';

interface RestoreSubscriptionModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (restoredSubscription: Subscription) => void;
  authUser?: AuthUserProfile | null;
  onAuthSuccess?: (user: AuthUserProfile, hasActiveSubscription?: boolean, subscription?: any) => void;
  onSignOut?: () => void;
}

export default function RestoreSubscriptionModal({
  isOpen,
  onClose,
  onSuccess,
  authUser,
  onAuthSuccess,
  onSignOut,
}: RestoreSubscriptionModalProps) {
  const { language } = useTranslation();
  const [identifier, setIdentifier] = useState('');
  const [provider, setProvider] = useState<RestoreProviderOption>('auto');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastErrorCode, setLastErrorCode] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [manualReviewNeeded, setManualReviewNeeded] = useState(false);
  const [verificationUnavailable, setVerificationUnavailable] = useState(false);

  // Support escalation form state
  const [showEscalationForm, setShowEscalationForm] = useState(false);
  const [escalationTxId, setEscalationTxId] = useState('');
  const [escalationNote, setEscalationNote] = useState('');
  const [isSubmittingTicket, setIsSubmittingTicket] = useState(false);
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [submittedRefCode, setSubmittedRefCode] = useState<string | null>(null);
  const [copiedRef, setCopiedRef] = useState(false);

  const completeRestoration = (
    subscription: Subscription,
    message: string,
    uid?: string,
    email?: string | null
  ) => {
    saveStoredEntitlement(subscription, 'restored', {
      userId: uid,
      userEmail: email || undefined,
    });
    setSuccessMessage(message);
    onSuccess(subscription);
    setTimeout(() => {
      setIsLoading(false);
      onClose();
    }, 1200);
  };

  // Check purchases by signed-in verified account & email across Firestore, ledger, and configured providers
  const handleAccountRestore = async (targetUser?: AuthUserProfile | null) => {
    const activeUser = targetUser || authUser;
    if (isLoading || !activeUser) return;
    setIsLoading(true);
    setError(null);
    setSuccessMessage(null);

    try {
      const authHeaders = getAuthHeaders();
      const uid = activeUser.uid || activeUser.userId;
      const email = activeUser.email || undefined;
      const reqHeaders: Record<string, string> = {
        ...authHeaders,
        ...(uid ? { 'x-user-id': uid } : {}),
        ...(email ? { 'x-user-email': email } : {}),
      };

      const res = await fetch('/api/subscription/account-status', {
        credentials: 'include',
        headers: reqHeaders,
      });

      let accountStatusUnavailable = !res.ok;
      if (res.ok) {
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        const data = (contentType.includes('application/json') || contentType.includes('+json'))
          ? await res.json().catch(() => null)
          : null;
        if (!data || typeof data !== 'object' || data?.verificationUnavailable) {
          accountStatusUnavailable = true;
        } else if (data.hasActiveSubscription && data.subscription && isEntitlementActive(data.subscription)) {
          completeRestoration(
            data.subscription,
            language === 'fr-FR'
              ? `Abonnement ${data.subscription.plan || 'Premium'} restauré pour ${email || activeUser.displayName || 'votre compte'} !`
              : `Restored active ${data.subscription.plan || 'Premium'} subscription linked to ${email || activeUser.displayName || 'your account'}!`,
            uid,
            email
          );
          return;
        }
      }

      if (accountStatusUnavailable) {
        setError(
          language === 'fr-FR'
            ? 'Le service de vérification d\'abonnement est temporairement indisponible. Veuillez réessayer dans quelques instants.'
            : 'Payment verification service is temporarily unavailable. Your existing status is preserved — please try again shortly.'
        );
        return;
      }

      // Dedicated verified-email purchase search across persistent DB (userEmail + payerEmail) & configured providers
      const restoreRes = await fetch('/api/subscription/restore-by-email', {
        method: 'POST',
        credentials: 'include',
        headers: {
          ...reqHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ email }),
      });

      const restoreData = await restoreRes.json().catch(() => ({}));
      if (restoreRes.ok && restoreData.success && restoreData.subscription && isEntitlementActive(restoreData.subscription)) {
        completeRestoration(
          restoreData.subscription,
          restoreData.message ||
            (language === 'fr-FR'
              ? `Abonnement restauré pour ${email || activeUser.displayName || 'votre compte'} !`
              : `Restored subscription linked to ${email || activeUser.displayName || 'your account'}!`),
          uid,
          email
        );
        return;
      }

      setError(
        restoreData?.message ||
          (language === 'fr-FR'
            ? `Aucun achat Premium actif trouvé pour ${email || activeUser.displayName || 'ce compte'}. Si vous avez payé avec un autre email ou disposez de votre référence PayPal/Razorpay, saisissez-la ci-dessous.`
            : `No active Premium purchase found for ${email || activeUser.displayName || 'this account'}. If you paid with another email or have your PayPal/Razorpay receipt ID, enter it below.`)
      );
    } catch (err: any) {
      console.error('[Account Restore Error]', err);
      setError(
        err?.message ||
          (language === 'fr-FR'
            ? 'Impossible de vérifier les achats par email pour le moment. Veuillez réessayer ou saisir votre référence de paiement.'
            : 'Unable to check purchases by email right now. Please try again or enter your Payment ID below.')
      );
    } finally {
      setIsLoading(false);
    }
  };

  // Device Entitlement Recovery:
  // 1. Check authoritative server account-status
  // 2. If online and not yet linked, extract legitimate local purchase references and re-verify them with the server/provider
  // 3. Never trust an editable localStorage boolean alone; only preserve previously server-verified cache during transient outage
  const handleDeviceCheck = async () => {
    setIsLoading(true);
    setError(null);
    setSuccessMessage(null);

    const uid = authUser?.userId || authUser?.uid;
    const email = authUser?.email || undefined;
    if (!uid) {
      setError(
        language === 'fr-FR'
          ? 'Veuillez vous connecter à votre compte avant de vérifier votre abonnement.'
          : 'Please sign in to your account before checking device entitlement.'
      );
      setIsLoading(false);
      return;
    }

    const reqHeaders: Record<string, string> = {
      ...getAuthHeaders(),
      'x-user-id': uid,
      ...(email ? { 'x-user-email': email } : {}),
    };

    let serverUnavailable = false;
    let lastSpecificError: string | null = null;

    try {
      const res = await fetch('/api/subscription/account-status', {
        credentials: 'include',
        headers: reqHeaders,
      });

      if (!res.ok) {
        serverUnavailable = true;
      } else {
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        const data = (contentType.includes('application/json') || contentType.includes('+json'))
          ? await res.json().catch(() => null)
          : null;
        if (!data || typeof data !== 'object' || data.verificationUnavailable) {
          serverUnavailable = true;
        } else if (data.hasActiveSubscription && data.subscription && isEntitlementActive(data.subscription)) {
          completeRestoration(
            data.subscription,
            language === 'fr-FR'
              ? `Abonnement ${data.subscription.plan || 'Premium'} actif vérifié et restauré !`
              : `Verified active ${data.subscription.plan || 'Premium'} subscription restored!`,
            uid,
            email
          );
          return;
        } else {
          // Account status is online & free/unlinked: check for legitimate stored payment references on this device
          // and re-verify them authoritatively with the backend + payment provider.
          const deviceRefs = getDevicePurchaseReferences(uid);
          for (const ref of deviceRefs) {
            try {
              const verifyRes = await fetch('/api/subscription/restore', {
                method: 'POST',
                credentials: 'include',
                headers: {
                  ...reqHeaders,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  identifier: ref.identifier,
                  provider: ref.provider || 'auto',
                }),
              });
              const verifyData = await verifyRes.json().catch(() => ({}));
              if (verifyRes.ok && verifyData.success && verifyData.subscription && isEntitlementActive(verifyData.subscription)) {
                completeRestoration(
                  verifyData.subscription,
                  verifyData.message ||
                    (language === 'fr-FR'
                      ? 'Référence d\'achat de l\'appareil revérifiée et liée définitivement à votre compte !'
                      : 'Device purchase reference re-verified and permanently linked to your account!'),
                  uid,
                  email
                );
                return;
              }
              if (verifyRes.status === 503) {
                serverUnavailable = true;
                lastSpecificError = verifyData?.message || null;
                break;
              }
              if (verifyData?.message) {
                lastSpecificError = verifyData.message;
              }
            } catch {
              serverUnavailable = true;
              break;
            }
          }

          if (!serverUnavailable) {
            setError(
              lastSpecificError ||
                (language === 'fr-FR'
                  ? 'Aucun achat vérifié trouvé sur cet appareil pour ce compte. Saisissez votre ID PayPal ou Razorpay ci-dessous pour le lier définitivement.'
                  : 'No active verified purchase reference was found on this device for your account. Enter your PayPal or Razorpay Payment/Order/Subscription ID below to verify and permanently link it.')
            );
            setIsLoading(false);
            return;
          }
        }
      }
    } catch {
      serverUnavailable = true;
    }

    // Transient server/network outage fallback ONLY: preserve a previously server-verified entitlement scoped strictly to this user
    if (serverUnavailable) {
      const stored = getStoredEntitlement(uid);
      if (stored && isEntitlementActive(stored)) {
        setSuccessMessage(
          language === 'fr-FR'
            ? `Abonnement ${stored.plan || 'Premium'} précédemment vérifié conservé (serveur temporairement indisponible).`
            : `Preserved previously verified ${stored.plan || 'Premium'} subscription while verification server is temporarily unreachable.`
        );
        onSuccess(stored);
        setTimeout(() => {
          setIsLoading(false);
          onClose();
        }, 1100);
        return;
      }

      setError(
        lastSpecificError ||
          (language === 'fr-FR'
            ? 'Le service de vérification est temporairement indisponible. Veuillez réessayer dans quelques instants.'
            : 'Subscription verification service is temporarily unavailable. Please try again in a moment.')
      );
      setIsLoading(false);
    }
  };

  // Restore via Payment ID / Order ID / Transaction ID / Subscription ID
  const handleRestoreWithId = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!identifier.trim()) {
      setError(
        language === 'fr-FR'
          ? 'Veuillez saisir votre référence de paiement ou numéro de commande.'
          : 'Please enter your Payment ID, Order ID, Transaction ID, or Subscription ID.'
      );
      return;
    }

    setIsLoading(true);
    setError(null);
    setSuccessMessage(null);
    setManualReviewNeeded(false);
    setVerificationUnavailable(false);

    try {
      const uid = authUser?.uid || authUser?.userId;
      const headers: Record<string, string> = {
        ...getAuthHeaders(),
        'Content-Type': 'application/json',
      };
      if (uid) headers['x-user-id'] = uid;
      if (authUser?.email) headers['x-user-email'] = authUser.email;

      const res = await fetch('/api/subscription/restore', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          identifier: identifier.trim(),
          provider,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLastErrorCode(data?.error || data?.code || `HTTP_${res.status}`);
        if (
          data?.requiresManualVerification ||
          data?.entitlementStatus === 'requires_manual_review' ||
          data?.error === 'ACCOUNT_LINKING_REQUIRED' ||
          data?.error === 'OWNERSHIP_MISMATCH' ||
          data?.error === 'MICROSOFT_STORE_NOT_CONFIGURED'
        ) {
          setManualReviewNeeded(true);
        }
        if (
          res.status === 503 ||
          data?.verificationUnavailable ||
          data?.entitlementStatus === 'verification_unavailable' ||
          data?.error === 'PROVIDER_UNAVAILABLE' ||
          data?.error === 'STORE_UNAVAILABLE' ||
          data?.error === 'SERVER_CREDENTIALS_MISSING'
        ) {
          setVerificationUnavailable(true);
        }
        setEscalationTxId(identifier.trim());
        throw new Error(
          data.message ||
            data.error ||
            (language === 'fr-FR'
              ? 'Impossible de vérifier l\'abonnement avec cet identifiant pour le moment.'
              : 'Unable to verify subscription with this identifier right now.')
        );
      }

      if (data.subscription && isEntitlementActive(data.subscription)) {
        completeRestoration(
          data.subscription,
          data.message ||
            (language === 'fr-FR'
              ? 'Abonnement vérifié et restauré avec succès !'
              : 'Subscription successfully verified and restored!'),
          uid,
          authUser?.email
        );
        return;
      }

      setError(
        data.message ||
          (language === 'fr-FR'
            ? 'Le paiement a été trouvé mais aucun abonnement actif n\'a pu être activé.'
            : 'Purchase was located, but no active Premium entitlement could be activated.')
      );
      setIsLoading(false);
    } catch (err: any) {
      setError(
        err.message ||
          (language === 'fr-FR'
            ? 'Impossible de vérifier l\'abonnement. Veuillez vérifier votre identifiant ou réessayer.'
            : 'Unable to verify subscription. Please check your receipt ID or try again shortly.')
      );
      setIsLoading(false);
    }
  };

  const handleSubmitSupportRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    const txToSubmit = (escalationTxId || identifier).trim();
    if (!txToSubmit || txToSubmit.length < 4) {
      setTicketError(
        language === 'fr-FR'
          ? 'Veuillez saisir votre identifiant de reçu ou de commande (au moins 4 caractères).'
          : 'Please enter your receipt, transaction, order, or subscription ID (at least 4 characters).'
      );
      return;
    }

    setIsSubmittingTicket(true);
    setTicketError(null);
    try {
      const uid = authUser?.uid || authUser?.userId;
      const headers: Record<string, string> = {
        ...getAuthHeaders(),
        'Content-Type': 'application/json',
      };
      if (uid) headers['x-user-id'] = uid;
      if (authUser?.email) headers['x-user-email'] = authUser.email;

      const res = await fetch('/api/subscription/support-request', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          transactionId: txToSubmit,
          provider,
          note: escalationNote.trim(),
          restoreErrorCode: lastErrorCode,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.referenceCode) {
        throw new Error(
          data.message ||
            (language === 'fr-FR'
              ? 'Impossible d\'enregistrer la demande de vérification pour le moment.'
              : 'Unable to log your verification request right now.')
        );
      }

      setSubmittedRefCode(data.referenceCode);
      setShowEscalationForm(false);
    } catch (err: any) {
      setTicketError(
        err?.message ||
          (language === 'fr-FR'
            ? 'Erreur lors de l\'envoi de la demande.'
            : 'Error submitting verification request.')
      );
    } finally {
      setIsSubmittingTicket(false);
    }
  };

  const handleCopyRef = () => {
    if (!submittedRefCode) return;
    navigator.clipboard?.writeText(submittedRefCode).catch(() => {});
    setCopiedRef(true);
    setTimeout(() => setCopiedRef(false), 1800);
  };

  const getPlaceholder = () => {
    if (provider === 'paypal') {
      return language === 'fr-FR'
        ? 'ex. ID de capture (30C2...), ID commande, ou I-...'
        : 'e.g. PayPal Capture ID (30C2...), Order ID, or I-...';
    }
    if (provider === 'razorpay') {
      return language === 'fr-FR'
        ? 'ex. pay_..., order_..., ou sub_...'
        : 'e.g. pay_..., order_..., or sub_...';
    }
    return language === 'fr-FR'
      ? 'ex. ID PayPal (30C2.../I-...) ou Razorpay (pay_...)'
      : 'e.g. PayPal ID (30C2.../I-...) or Razorpay (pay_...)';
  };

  const providerOptions: Array<{ value: RestoreProviderOption; label: string }> = [
    { value: 'auto', label: language === 'fr-FR' ? 'Auto' : 'Auto' },
    { value: 'paypal', label: 'PayPal' },
    { value: 'razorpay', label: 'Razorpay' },
  ];

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-y-auto" id="restore-subscription-modal">
          <motion.div
            variants={modalBackdropVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="fixed inset-0 bg-black/40 backdrop-blur-xs"
            onClick={onClose}
          />

          <motion.div
            variants={modalPanelVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="relative w-full max-w-md bg-white rounded-3xl p-6 border border-[#E1E3E1] shadow-2xl z-10 space-y-5"
          >
            {/* Header */}
            <div className="flex items-center justify-between border-b border-[#E1E3E1] pb-3">
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-[#F3EDF7] rounded-xl text-[#6750A4]">
                  <RotateCcw className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-extrabold text-[#1D1B20] tracking-tight">
                    {language === 'fr-FR' ? 'Restaurer l\'abonnement Premium' : 'Restore Premium Subscription'}
                  </h3>
                  <p className="text-[11px] text-[#49454F]">
                    {language === 'fr-FR'
                      ? 'Vérifiez vos achats antérieurs en toute sécurité par email ou reçu'
                      : 'Verify past purchase securely via email or receipt'}
                  </p>
                </div>
              </div>
              <button
                onClick={onClose}
                className="p-1.5 text-[#49454F] hover:bg-[#F3EDF7] rounded-xl transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {error && (
              <div
                className={`p-3 rounded-xl text-xs flex items-start gap-2 border ${
                  verificationUnavailable || manualReviewNeeded
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : 'bg-red-50 border-red-200 text-red-700'
                }`}
              >
                <AlertCircle
                  className={`w-4 h-4 shrink-0 mt-0.5 ${
                    verificationUnavailable || manualReviewNeeded ? 'text-amber-600' : 'text-red-600'
                  }`}
                />
                <div className="space-y-1.5 flex-1 min-w-0">
                  <div className="font-semibold">
                    {verificationUnavailable
                      ? language === 'fr-FR'
                        ? 'Vérification temporairement indisponible'
                        : 'Unable to verify right now'
                      : manualReviewNeeded
                        ? language === 'fr-FR'
                          ? 'Vérification manuelle requise'
                          : 'Manual review required'
                        : null}
                  </div>
                  <p>{error}</p>
                  {authUser && !submittedRefCode && (
                    <div className="pt-1.5 border-t border-current/15 flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-[11px] opacity-90 font-mono tabular-nums">
                        {language === 'fr-FR' ? 'ID Compte : ' : 'Account ID: '}
                        {authUser.userId || authUser.uid}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setEscalationTxId((prev) => prev || identifier.trim());
                          setShowEscalationForm((v) => !v);
                          setTicketError(null);
                        }}
                        className="inline-flex items-center gap-1 text-[11px] font-bold underline cursor-pointer whitespace-nowrap"
                      >
                        <LifeBuoy className="w-3.5 h-3.5" />
                        <span>
                          {language === 'fr-FR'
                            ? 'Demander une vérification manuelle'
                            : 'Submit Verification Request'}
                        </span>
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}

            {submittedRefCode && (
              <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-900 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-bold">
                    <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span>
                      {language === 'fr-FR'
                        ? 'Demande de vérification enregistrée'
                        : 'Verification Request Logged'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={handleCopyRef}
                    className="inline-flex items-center gap-1 px-2 py-0.5 bg-white border border-emerald-200 rounded-md font-mono tabular-nums font-bold text-[11px] text-emerald-800 hover:bg-emerald-100/50 cursor-pointer"
                  >
                    <span>{submittedRefCode}</span>
                    <Copy className="w-3 h-3" />
                    {copiedRef && <span className="text-[10px]">{language === 'fr-FR' ? 'Copié' : 'Copied'}</span>}
                  </button>
                </div>
                <p className="text-[11px] text-emerald-800 leading-relaxed">
                  {language === 'fr-FR'
                    ? 'Votre identifiant de compte et votre reçu ont été transmis en toute sécurité à notre file d\'assistance. Vos données d\'étude restent entièrement protégées pendant la vérification.'
                    : 'Your permanent Account ID and receipt have been securely logged for administrator verification. Your study data remains completely safe while we review it.'}
                </p>
              </div>
            )}

            {showEscalationForm && authUser && !submittedRefCode && (
              <form
                onSubmit={handleSubmitSupportRequest}
                className="p-3.5 bg-[#F7F9FC] border border-[#E1E3E1] rounded-2xl space-y-2.5"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-[#1D1B20]">
                    {language === 'fr-FR'
                      ? 'Envoyer au support pour vérification'
                      : 'Log Verification Request with Support'}
                  </span>
                  <span className="text-[10px] font-mono tabular-nums text-[#49454F]">
                    {authUser.userId || authUser.uid}
                  </span>
                </div>
                {ticketError && (
                  <p className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-1.5">
                    {ticketError}
                  </p>
                )}
                <input
                  type="text"
                  value={escalationTxId}
                  onChange={(e) => setEscalationTxId(e.target.value)}
                  placeholder={
                    language === 'fr-FR'
                      ? 'ID de reçu PayPal ou Razorpay'
                      : 'PayPal or Razorpay Receipt / Order ID'
                  }
                  className="w-full px-3 py-2 bg-white border border-[#E1E3E1] rounded-xl text-xs font-mono text-[#1D1B20] focus:outline-none focus:border-[#6750A4]"
                />
                <textarea
                  rows={2}
                  value={escalationNote}
                  onChange={(e) => setEscalationNote(e.target.value)}
                  placeholder={
                    language === 'fr-FR'
                      ? 'Détails utiles (email PayPal différent, date d\'achat, Microsoft Store...)'
                      : 'Optional details (different PayPal email, purchase date, Microsoft Store app...)'
                  }
                  className="w-full px-3 py-2 bg-white border border-[#E1E3E1] rounded-xl text-xs text-[#1D1B20] focus:outline-none focus:border-[#6750A4] resize-none"
                />
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowEscalationForm(false)}
                    className="px-3 py-1.5 text-xs font-semibold text-[#49454F] hover:text-[#1D1B20] cursor-pointer"
                  >
                    {language === 'fr-FR' ? 'Annuler' : 'Cancel'}
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmittingTicket}
                    className="px-3.5 py-1.5 bg-[#6750A4] hover:bg-[#523d8c] text-white text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {isSubmittingTicket && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    <span>{language === 'fr-FR' ? 'Envoyer la demande' : 'Submit Request'}</span>
                  </button>
                </div>
              </form>
            )}

            {successMessage && (
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-800 flex items-start gap-2">
                <Check className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                <span>{successMessage}</span>
              </div>
            )}

            {/* Email Account Verification & Restoration */}
            {authUser ? (
              <div className="p-4 bg-emerald-50/80 border border-emerald-200/90 rounded-2xl space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-bold text-emerald-950 min-w-0">
                    <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span className="truncate">
                      {language === 'fr-FR'
                        ? `Connecté : ${authUser.email || authUser.displayName || authUser.name || 'Étudiant'}`
                        : `Signed in as ${authUser.email || authUser.displayName || authUser.name || 'Student'}`}
                    </span>
                  </div>
                  <span className="text-[10px] font-bold text-emerald-700 bg-emerald-100/80 px-2 py-0.5 rounded-full shrink-0">
                    {language === 'fr-FR' ? 'Vérifié' : 'Verified'}
                  </span>
                </div>
                <button
                  onClick={() => handleAccountRestore(authUser)}
                  disabled={isLoading}
                  type="button"
                  className="w-full py-2.5 bg-[#6750A4] hover:bg-[#523d8c] text-white text-xs font-bold rounded-xl flex items-center justify-center gap-2 transition-all cursor-pointer shadow-xs disabled:opacity-50"
                  id="restore-with-account-btn"
                >
                  {isLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
                  <span className="truncate">
                    {language === 'fr-FR'
                      ? `Vérifier les achats pour ${authUser.email || authUser.displayName || 'ce compte'}`
                      : `Check Purchases for ${authUser.email || authUser.displayName || 'this account'}`}
                  </span>
                </button>
              </div>
            ) : (
              <EmailAuthCard
                authUser={authUser}
                title={language === 'fr-FR' ? 'Connexion au compte pour restaurer les achats' : 'Sign in to Restore Purchases'}
                onAuthSuccess={(user, hasActiveSubscription, sub) => {
                  if (onAuthSuccess) {
                    onAuthSuccess(user, hasActiveSubscription, sub);
                  }
                  if (hasActiveSubscription && sub && isEntitlementActive(sub)) {
                    completeRestoration(
                      sub,
                      language === 'fr-FR'
                        ? `Abonnement ${sub.plan || 'Premium'} actif restauré pour ${user.email || user.displayName || 'votre compte'} !`
                        : `Restored active ${sub.plan || 'Premium'} subscription linked to ${user.email || user.displayName || 'your account'}!`,
                      user.uid || user.userId,
                      user.email
                    );
                  } else {
                    handleAccountRestore(user);
                  }
                }}
                onSignOut={onSignOut}
              />
            )}

            {/* Device Quick Check Button */}
            <div className="p-4 bg-[#F7F9FC] border border-[#E1E3E1] rounded-2xl space-y-2">
              <div className="flex items-center gap-2 text-xs font-bold text-[#1D1B20]">
                <ShieldCheck className="w-4 h-4 text-[#6750A4]" />
                <span>{language === 'fr-FR' ? 'Vérification rapide de l\'appareil' : 'Quick Device Check'}</span>
              </div>
              <p className="text-[11px] text-[#49454F] leading-relaxed">
                {language === 'fr-FR'
                  ? 'Si vous avez précédemment acheté Premium sur ce navigateur ou cet appareil, cliquez ci-dessous pour revérifier votre référence d\'achat avec le serveur.'
                  : 'If you previously purchased Premium on this browser or device, click below to re-verify your purchase reference with the server.'}
              </p>
              <button
                onClick={handleDeviceCheck}
                disabled={isLoading}
                type="button"
                className="w-full py-2 bg-white hover:bg-slate-50 border border-[#E1E3E1] text-[#1D1B20] text-xs font-bold rounded-xl flex items-center justify-center gap-2 transition-all cursor-pointer shadow-xs disabled:opacity-50"
              >
                {isLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5 text-[#6750A4]" />}
                <span>{language === 'fr-FR' ? 'Vérifier l\'abonnement sur l\'appareil' : 'Check Device Entitlement'}</span>
              </button>
            </div>

            <div className="relative flex items-center justify-center my-2">
              <div className="border-t border-[#E1E3E1] w-full" />
              <span className="bg-white px-3 text-[10px] text-[#79747E] uppercase font-bold tracking-wider absolute">
                {language === 'fr-FR' ? 'OU' : 'OR'}
              </span>
            </div>

            {/* Restore with Receipt / Payment ID Form */}
            <form onSubmit={handleRestoreWithId} className="space-y-3">
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[#1D1B20] flex items-center gap-1.5">
                  <Receipt className="w-3.5 h-3.5 text-[#6750A4]" />
                  <span>
                    {language === 'fr-FR'
                      ? 'Restaurer via ID de paiement, commande ou abonnement'
                      : 'Restore via Payment ID, Order ID, or Subscription ID'}
                  </span>
                </label>

                <div className="grid grid-cols-3 gap-1 bg-[#F7F9FC] p-1 rounded-xl border border-[#E1E3E1]">
                  {providerOptions.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => {
                        setProvider(opt.value);
                        setError(null);
                      }}
                      className={`py-1.5 px-2 text-[11px] font-bold rounded-lg transition-colors cursor-pointer truncate ${
                        provider === opt.value
                          ? 'bg-[#6750A4] text-white shadow-xs'
                          : 'text-[#49454F] hover:bg-white'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <input
                  type="text"
                  placeholder={getPlaceholder()}
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  className="w-full px-3 py-2 border border-[#E1E3E1] rounded-xl text-xs font-mono text-[#1D1B20] focus:outline-none focus:border-[#6750A4]"
                />
                <p className="text-[11px] text-[#49454F] leading-snug">
                  {language === 'fr-FR'
                    ? 'PayPal (International), Razorpay (Inde) et Microsoft Store pris en charge.'
                    : 'Supports PayPal (International), Razorpay (India), and Microsoft Store purchases.'}{' '}
                  <a
                    href="mailto:sulemanmalgave1@gmail.com?subject=Study%20Planner%20Restore%20Support"
                    className="text-[#6750A4] hover:underline font-semibold"
                  >
                    sulemanmalgave1@gmail.com
                  </a>
                </p>
              </div>

              <button
                type="submit"
                disabled={isLoading || !identifier.trim()}
                className="w-full py-2.5 bg-[#6750A4] hover:bg-[#523d8c] text-white text-xs font-bold rounded-xl flex items-center justify-center gap-2 transition-colors cursor-pointer shadow-xs disabled:opacity-50"
              >
                {isLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                <span>
                  {language === 'fr-FR' ? 'Vérifier et lier l\'abonnement' : 'Verify & Permanently Link Purchase'}
                </span>
              </button>
            </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}

