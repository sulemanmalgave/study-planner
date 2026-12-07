import React, { useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { X, RotateCcw, ShieldCheck, Check, AlertCircle, Loader2, Sparkles, Receipt, HelpCircle, Mail } from 'lucide-react';
import { Subscription } from '../types';
import { modalBackdropVariants, modalPanelVariants } from '../lib/animations';
import { getStoredEntitlement, isEntitlementActive, saveStoredEntitlement } from '../lib/entitlement';
import { AuthUserProfile, getAuthHeaders } from '../lib/emailAuth';
import EmailAuthCard from './EmailAuthCard';
import { useTranslation } from '../lib/i18n';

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
  const { t, language } = useTranslation();
  const [identifier, setIdentifier] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Check account purchases if user is already signed in
  const handleAccountRestore = async () => {
    if (isLoading || !authUser) return;
    setIsLoading(true);
    setError(null);
    setSuccessMessage(null);

    try {
      const authHeaders = getAuthHeaders();
      const uid = authUser.uid || authUser.userId;
      const res = await fetch('/api/subscription/account-status', {
        credentials: 'include',
        headers: {
          ...authHeaders,
          ...(uid ? { 'x-user-id': uid } : {}),
          ...(authUser.email ? { 'x-user-email': authUser.email } : {}),
        },
      });

      const data = await res.json();
      if (data?.verificationUnavailable) {
        setError(
          language === 'fr-FR'
            ? 'Le service de vérification d\'abonnement est temporairement indisponible. Veuillez réessayer dans quelques instants.'
            : 'Subscription verification service is temporarily unavailable. Please try again in a moment.'
        );
        return;
      }

      if (res.ok && data.hasActiveSubscription && data.subscription) {
        saveStoredEntitlement(data.subscription, 'restored', {
          userId: uid,
          userEmail: authUser.email || undefined,
        });
        setSuccessMessage(
          language === 'fr-FR'
            ? `Abonnement ${data.subscription.plan || 'Premium'} restauré pour ${authUser.displayName || authUser.name || 'votre compte'} !`
            : `Restored active ${data.subscription.plan || 'Premium'} subscription linked to ${authUser.displayName || authUser.name || 'your account'}!`
        );
        onSuccess(data.subscription);
        setTimeout(() => {
          setIsLoading(false);
          onClose();
        }, 1200);
        return;
      }

      // Check restore endpoint with authenticated headers
      const restoreRes = await fetch('/api/subscription/restore', {
        method: 'POST',
        credentials: 'include',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          ...(uid ? { 'x-user-id': uid } : {}),
          ...(authUser.email ? { 'x-user-email': authUser.email } : {}),
        },
        body: JSON.stringify({
          identifier: uid || authUser.displayName || authUser.name || authUser.email,
        }),
      });

      const restoreData = await restoreRes.json();
      if (restoreRes.ok && restoreData.success && restoreData.subscription) {
        saveStoredEntitlement(restoreData.subscription, 'restored', {
          userId: uid,
          userEmail: authUser.email || undefined,
        });
        setSuccessMessage(
          language === 'fr-FR'
            ? `Abonnement restauré pour ${authUser.displayName || authUser.name || 'votre compte'} !`
            : `Restored subscription linked to ${authUser.displayName || authUser.name || 'your account'}!`
        );
        onSuccess(restoreData.subscription);
        setTimeout(() => {
          setIsLoading(false);
          onClose();
        }, 1200);
        return;
      }

      setError(
        restoreData?.message ||
          (language === 'fr-FR'
            ? `Aucun abonnement actif trouvé pour ${authUser.displayName || authUser.name || 'ce compte'}. Si vous disposez de votre référence de paiement, saisissez-la ci-dessous.`
            : `No active Premium subscription found for ${authUser.displayName || authUser.name || 'this account'}. If you have your Razorpay/PayPal Payment ID, enter it below.`)
      );
    } catch (err: any) {
      console.error('[Account Restore Error]', err);
      setError(
        err?.message ||
          (language === 'fr-FR'
            ? 'Impossible de restaurer avec ce compte. Veuillez essayer avec votre référence de paiement.'
            : 'Unable to restore with account. Please try entering your Payment ID.')
      );
    } finally {
      setIsLoading(false);
    }
  };

  // Verify server-backed entitlement first; only fall back to verified local cache when offline/unavailable
  const handleDeviceCheck = async () => {
    setIsLoading(true);
    setError(null);
    setSuccessMessage(null);

    const uid = authUser?.userId || authUser?.uid;
    if (!uid) {
      setError(
        language === 'fr-FR'
          ? 'Veuillez vous connecter à votre compte avant de vérifier votre abonnement.'
          : 'Please sign in to your account before checking your subscription.'
      );
      setIsLoading(false);
      return;
    }

    try {
      const authHeaders = getAuthHeaders();
      const res = await fetch('/api/subscription/account-status', {
        credentials: 'include',
        headers: {
          ...authHeaders,
          'x-user-id': uid,
          ...(authUser?.email ? { 'x-user-email': authUser.email } : {}),
        },
      });

      if (res.ok) {
        const data = await res.json();
        if (data.hasActiveSubscription && data.subscription && isEntitlementActive(data.subscription)) {
          saveStoredEntitlement(data.subscription, 'restored', {
            userId: uid,
            userEmail: authUser?.email || undefined,
          });
          setSuccessMessage(
            language === 'fr-FR'
              ? `Abonnement ${data.subscription.plan || 'Premium'} actif vérifié et restauré !`
              : `Verified active ${data.subscription.plan || 'Premium'} subscription restored!`
          );
          onSuccess(data.subscription);
          setTimeout(() => {
            setIsLoading(false);
            onClose();
          }, 1000);
          return;
        }
        if (data.verified && !data.verificationUnavailable) {
          setError(
            language === 'fr-FR'
              ? 'Aucun abonnement Premium actif trouvé pour ce compte. Saisissez votre identifiant de transaction PayPal ou Razorpay ci-dessous pour le lier définitivement.'
              : 'No active Premium subscription found for this account yet. Enter your PayPal Transaction ID, Subscription ID, or Razorpay Payment ID below to verify and permanently link it.'
          );
          setIsLoading(false);
          return;
        }
      }
    } catch {
      // Network/outage fallback below
    }

    // Offline/outage fallback strictly scoped to verified matching user entitlement
    const stored = getStoredEntitlement(uid);
    if (stored && isEntitlementActive(stored)) {
      setSuccessMessage(
        language === 'fr-FR'
          ? `Abonnement ${stored.plan || 'Premium'} actif récupéré (mode hors ligne) !`
          : `Recovered verified ${stored.plan || 'Premium'} subscription while offline!`
      );
      onSuccess(stored);
      setTimeout(() => {
        setIsLoading(false);
        onClose();
      }, 1000);
    } else {
      setError(
        language === 'fr-FR'
          ? 'Impossible de vérifier votre abonnement pour le moment. Veuillez réessayer ou saisir votre référence de paiement.'
          : 'Unable to verify your subscription right now. Please try again or enter your Payment ID below.'
      );
      setIsLoading(false);
    }
  };

  // Restore via Transaction / Order ID
  const handleRestoreWithId = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!identifier.trim()) {
      setError(
        language === 'fr-FR'
          ? 'Veuillez saisir votre référence de paiement ou numéro de commande.'
          : 'Please enter your Payment ID, Order ID, or Transaction ID.'
      );
      return;
    }

    setIsLoading(true);
    setError(null);
    setSuccessMessage(null);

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
        body: JSON.stringify({ identifier: identifier.trim() }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(
          data.message ||
            data.error ||
            (language === 'fr-FR'
              ? 'Impossible de restaurer l\'abonnement avec cet identifiant.'
              : 'Unable to restore subscription with this identifier.')
        );
      }

      if (data.subscription) {
        saveStoredEntitlement(data.subscription, 'restored', {
          userId: uid || authUser?.uid || authUser?.userId,
          userEmail: authUser?.email || undefined,
        });
        setSuccessMessage(
          data.message ||
            (language === 'fr-FR'
              ? 'Abonnement vérifié et restauré avec succès !'
              : 'Subscription successfully verified and restored!')
        );
        onSuccess(data.subscription);
      }

      setTimeout(() => {
        setIsLoading(false);
        onClose();
      }, 1500);
    } catch (err: any) {
      setError(
        err.message ||
          (language === 'fr-FR'
            ? 'Échec de la restauration de l\'abonnement. Veuillez vérifier votre identifiant.'
            : 'Failed to restore subscription. Please verify your ID.')
      );
      setIsLoading(false);
    }
  };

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
              <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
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
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-bold text-emerald-950">
                    <ShieldCheck className="w-4 h-4 text-emerald-600" />
                    <span>
                      {language === 'fr-FR' 
                        ? `Connecté en tant que ${authUser.displayName || authUser.name || 'Étudiant'}` 
                        : `Signed in as ${authUser.displayName || authUser.name || 'Student'}`}
                    </span>
                  </div>
                  <span className="text-[10px] font-bold text-emerald-700 bg-emerald-100/80 px-2 py-0.5 rounded-full">
                    {language === 'fr-FR' ? 'Vérifié' : 'Verified'}
                  </span>
                </div>
                <button
                  onClick={handleAccountRestore}
                  disabled={isLoading}
                  type="button"
                  className="w-full py-2.5 bg-[#6750A4] hover:bg-[#523d8c] text-white text-xs font-bold rounded-xl flex items-center justify-center gap-2 transition-all cursor-pointer shadow-xs disabled:opacity-50"
                  id="restore-with-account-btn"
                >
                  {isLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
                  <span>
                    {language === 'fr-FR' 
                      ? `Vérifier les achats pour ${authUser.displayName || authUser.name || 'ce compte'}` 
                      : `Check Purchases for ${authUser.displayName || authUser.name || 'this account'}`}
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
                  if (hasActiveSubscription && sub) {
                    saveStoredEntitlement(sub, 'restored', {
                      userId: user.uid,
                      userEmail: user.email || undefined,
                    });
                    setSuccessMessage(
                      language === 'fr-FR'
                        ? `Abonnement ${sub.plan || 'Premium'} actif restauré pour ${user.displayName || user.name || 'votre compte'} !`
                        : `Restored active ${sub.plan || 'Premium'} subscription linked to ${user.displayName || user.name || 'your account'}!`
                    );
                    onSuccess(sub);
                    setTimeout(() => {
                      onClose();
                    }, 1200);
                  } else {
                    handleAccountRestore();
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
                  ? 'Si vous avez précédemment acheté Premium sur ce navigateur ou cet appareil, cliquez ci-dessous pour récupérer automatiquement votre abonnement.'
                  : 'If you previously purchased Premium on this browser or device, click below to automatically recover your entitlement.'}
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
              <div className="space-y-1">
                <label className="text-xs font-bold text-[#1D1B20] flex items-center gap-1.5">
                  <Receipt className="w-3.5 h-3.5 text-[#6750A4]" />
                  <span>
                    {language === 'fr-FR'
                      ? 'Restaurer via ID de transaction PayPal, ID d\'abonnement ou référence Razorpay'
                      : 'Restore via PayPal Transaction ID, Subscription ID, or Payment ID'}
                  </span>
                </label>
                <input
                  type="text"
                  placeholder={language === 'fr-FR' ? 'ex. 30C21591..., I-..., ou pay_...' : 'e.g. PayPal Transaction ID, I-..., or pay_...'}
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  className="w-full px-3 py-2 border border-[#E1E3E1] rounded-xl text-xs text-[#1D1B20] focus:outline-none focus:border-[#6750A4]"
                />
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
