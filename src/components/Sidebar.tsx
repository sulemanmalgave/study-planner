import React from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { 
  LayoutDashboard, 
  BookOpen,
  Calendar, 
  Clock, 
  FileText, 
  GraduationCap, 
  CalendarDays, 
  CheckSquare, 
  BarChart3,
  Settings, 
  Sparkles,
  Smartphone,
  Mic,
  ShieldCheck,
  X
} from 'lucide-react';
import { UserProfile } from '../types';
import { drawerVariants, modalBackdropVariants } from '../lib/animations';
import { AuthUserProfile } from '../lib/emailAuth';
import { useTranslation } from '../lib/i18n';
import { isEntitlementActive, EntitlementResolutionState } from '../lib/entitlement';

interface SidebarProps {
  activeTab: string;
  setActiveTab: (tab: string) => void;
  profile: UserProfile;
  isPremium?: boolean;
  entitlementState?: EntitlementResolutionState;
  onUpgradeClick: () => void;
  isOpen?: boolean;
  onClose?: () => void;
  authUser?: AuthUserProfile | null;
  isAdmin?: boolean;
  onSignIn?: () => void;
  onSignOut?: () => void;
}

export default function Sidebar({ 
  activeTab, 
  setActiveTab, 
  profile, 
  isPremium: isPremiumProp,
  entitlementState,
  onUpgradeClick, 
  isOpen, 
  onClose,
  authUser,
  isAdmin,
  onSignIn,
  onSignOut,
}: SidebarProps) {
  const isCheckingPlan = entitlementState === 'loading';
  const isPremium = typeof isPremiumProp === 'boolean' ? isPremiumProp : isEntitlementActive(profile.subscription);
  const { t, language } = useTranslation();

  const menuItems = [
    { id: 'dashboard', label: t('nav.dashboard'), icon: LayoutDashboard },
    { id: 'subjects', label: t('nav.subjects'), icon: BookOpen },
    { id: 'calendar', label: t('nav.calendar'), icon: Calendar },
    { id: 'timetable', label: t('nav.timetable'), icon: CalendarDays },
    { id: 'assignments', label: t('nav.assignments'), icon: CheckSquare },
    { id: 'exams', label: t('nav.exams'), icon: GraduationCap },
    { id: 'study-timer', label: t('nav.studySessions'), icon: Clock },
    { id: 'audio-lectures', label: t('nav.audioLectures'), icon: Mic, isPremiumFeature: true },
    { id: 'notes', label: t('nav.notes'), icon: FileText },
    { id: 'progress', label: t('nav.progress'), icon: BarChart3 },
    { id: 'mobile-companion', label: t('nav.mobileCompanion'), icon: Smartphone, isPremiumFeature: true },
    { id: 'settings', label: t('nav.settings'), icon: Settings },
    ...(isAdmin
      ? [{ id: 'admin-ops', label: language === 'fr-FR' ? 'Opérations Admin' : 'Subscription Ops', icon: ShieldCheck }]
      : []),
  ];

  const handleItemClick = (id: string) => {
    setActiveTab(id);
    if (onClose) {
      onClose();
    }
  };

  const renderContent = (isDrawer: boolean = false) => (
    <>
      <div>
        {/* Brand Header */}
        <div className="flex items-center justify-between px-3 mb-4 mt-1" id={isDrawer ? "drawer-header" : "sidebar-header"}>
          <div className="flex items-center gap-2.5 min-w-0">
            <img 
              src={`${(import.meta.env.BASE_URL || '/').replace(/\/$/, '')}/logo.png`}
              alt="Study Planner Logo" 
              className="w-9 h-9 rounded-xl object-cover shadow-sm border border-slate-200/60 shrink-0 transition-transform duration-200 hover:scale-105" 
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
            <div className="min-w-0">
              <h1 className="text-sm font-extrabold tracking-tight text-[#1D1B20] leading-none truncate">Study Planner</h1>
              <span className="text-[8px] font-mono font-bold tracking-wider text-[#6750A4] uppercase mt-0.5 block truncate">{t('app.subtitle')}</span>
            </div>
          </div>
          {isDrawer && (
            <button
              onClick={onClose}
              className="p-1.5 text-[#49454F] hover:text-[#1D1B20] hover:bg-[#F3EDF7] rounded-full transition-colors cursor-pointer shrink-0 ml-1 btn-press"
              aria-label="Close navigation drawer"
              id="close-drawer-btn"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* Navigation Links */}
        <nav className="space-y-0.5 relative" id={isDrawer ? "drawer-nav" : "sidebar-nav"}>
          {menuItems.map((item) => {
            const IconComponent = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => handleItemClick(item.id)}
                className={`relative w-full flex items-center justify-between px-3.5 py-2 lg:py-1.5 rounded-full text-xs font-semibold tracking-wide transition-colors duration-150 cursor-pointer group btn-press ${
                  isActive
                    ? 'text-[#21005D] font-bold shadow-xs'
                    : 'text-[#49454F] hover:bg-[#F3EDF7]/70 hover:text-[#1D1B20]'
                }`}
                id={`${isDrawer ? 'drawer' : 'nav'}-link-${item.id}`}
              >
                {isActive && (
                  <motion.div
                    layoutId={isDrawer ? "drawerActiveNavPill" : "sidebarActiveNavPill"}
                    className="absolute inset-0 bg-[#EADDFF] rounded-full z-0 overflow-hidden shadow-2xs"
                    transition={{
                      type: 'spring',
                      stiffness: 420,
                      damping: 32,
                      mass: 0.8
                    }}
                  >
                    <div className="absolute left-1.5 top-2 bottom-2 w-1 bg-[#6750A4] rounded-full" />
                  </motion.div>
                )}
                <div className="relative z-10 flex items-center gap-3 min-w-0">
                  <IconComponent className={`w-4 h-4 shrink-0 transition-transform duration-200 group-hover:scale-110 ${isActive ? 'text-[#21005D]' : 'text-[#49454F]'}`} />
                  <span className="truncate">{item.label}</span>
                </div>
                {item.isPremiumFeature && !isPremium && !isCheckingPlan && (
                  <span className="relative z-10 px-1.5 py-0.5 text-[8px] font-black bg-[#6750A4] text-white rounded uppercase tracking-wider shrink-0 shadow-2xs">
                    PRO
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Bottom section with Premium Card and Profile */}
      <div className="pt-3 border-t border-[#E1E3E1] flex flex-col gap-3 mt-4" id={isDrawer ? "drawer-bottom-section" : "sidebar-bottom-section"}>
        {/* Premium Upgrade, Verifying, or Premium Active Card */}
        {isCheckingPlan ? (
          <div
            className="p-3 bg-slate-50 border border-slate-200/80 rounded-2xl flex items-center gap-2 text-slate-600"
            id={isDrawer ? "drawer-plan-checking-card" : "sidebar-plan-checking-card"}
          >
            <div className="w-3.5 h-3.5 rounded-full border-2 border-[#6750A4]/30 border-t-[#6750A4] animate-spin shrink-0" />
            <span className="text-xs font-semibold">Checking plan...</span>
          </div>
        ) : isPremium ? (
          <div 
            onClick={() => {
              onUpgradeClick();
              if (onClose) onClose();
            }}
            className="p-3 bg-emerald-50 border border-emerald-200/60 rounded-2xl flex items-center justify-between gap-2 text-emerald-800 transition-all card-interactive cursor-pointer hover:bg-emerald-100/70" 
            id={isDrawer ? "drawer-premium-active-card" : "sidebar-premium-active-card"}
            title={t('settings.viewSubscriptionDetails')}
          >
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-emerald-600 shrink-0 animate-pulse" />
              <span className="text-xs font-bold">{t('settings.premiumActive')} ✓</span>
            </div>
            <span className="text-[10px] text-emerald-700 font-semibold underline">{t('action.details')}</span>
          </div>
        ) : (
          <div className="p-3 bg-[#EADDFF]/30 border border-[#D0BCFF]/40 rounded-2xl transition-all card-interactive" id={isDrawer ? "drawer-premium-card" : "sidebar-premium-card"}>
            <div className="flex items-center gap-1.5 text-xs font-bold text-[#21005D]">
              <Sparkles className="w-3.5 h-3.5 text-[#6750A4]" />
              <span>Study Planner Premium</span>
            </div>
            <p className="text-[10px] text-[#49454F] font-medium mt-1 leading-snug">
              {t('premium.upgradeSubtitle')}
            </p>
            <ul className="mt-2 space-y-1 text-[9px] text-[#49454F] font-medium">
              <li className="flex items-center gap-1.5">
                <span className="text-[#6750A4] font-bold">✓</span> {t('premium.unlimitedNotes')}
              </li>
              <li className="flex items-center gap-1.5">
                <span className="text-[#6750A4] font-bold">✓</span> {t('premium.analytics')}
              </li>
              <li className="flex items-center gap-1.5">
                <span className="text-[#6750A4] font-bold">✓</span> {t('premium.unlimitedTasks')}
              </li>
            </ul>
            <button
              onClick={() => {
                onUpgradeClick();
                if (onClose) onClose();
              }}
              className="w-full mt-3 py-1.5 bg-[#6750A4] hover:bg-[#503E84] text-white font-bold text-[10px] rounded-full uppercase tracking-wider transition-colors shadow-sm cursor-pointer btn-press"
              id={isDrawer ? "drawer-upgrade-button" : "sidebar-upgrade-button"}
            >
              {t('action.upgrade')}
            </button>
          </div>
        )}

        {/* Compact Profile Detail Card */}
        <div className="flex items-center gap-2.5 px-2 py-1.5 rounded-xl transition-colors hover:bg-slate-50" id={isDrawer ? "drawer-profile-card" : "sidebar-profile-card"}>
          {authUser?.photoURL ? (
            <img 
              src={authUser.photoURL} 
              alt={authUser.displayName || 'Student'} 
              className="w-8 h-8 rounded-full border border-purple-200 shadow-xs shrink-0 object-cover" 
              referrerPolicy="no-referrer" 
            />
          ) : (
            <div className="w-8 h-8 rounded-full bg-[#6750A4] flex items-center justify-center text-xs font-bold text-white shadow-xs shrink-0 transition-transform duration-200 hover:scale-105">
              {authUser?.displayName ? authUser.displayName[0].toUpperCase() : profile.initials}
            </div>
          )}
          <div className="min-w-0 flex-1">
            <h4 className="text-xs font-bold text-[#1D1B20] truncate leading-tight">
              {authUser?.displayName || profile.name}
            </h4>
            <div className="mt-1 flex items-center justify-between gap-1">
              {isCheckingPlan ? (
                <span className="inline-flex items-center px-1.5 py-0.5 rounded-md text-[8px] font-semibold bg-slate-100 text-slate-500 border border-slate-200 uppercase tracking-wider">
                  Checking...
                </span>
              ) : isPremium ? (
                <span className="inline-flex items-center px-1.5 py-0.5 rounded-md text-[8px] font-black bg-[#EADDFF] text-[#21005D] border border-[#D0BCFF] uppercase tracking-wider" id={isDrawer ? "drawer-badge-premium" : "sidebar-badge-premium"}>
                  Premium
                </span>
              ) : (
                <span className="inline-flex items-center px-1.5 py-0.5 rounded-md text-[8px] font-bold bg-[#79747E]/10 text-[#49454F] border border-[#79747E]/20 uppercase tracking-wider" id={isDrawer ? "drawer-badge-free" : "sidebar-badge-free"}>
                  {language === 'fr-FR' ? 'Gratuit' : 'Free Plan'}
                </span>
              )}

              {authUser ? (
                <button
                  type="button"
                  onClick={onSignOut}
                  title={t('action.signOut')}
                  className="text-[10px] text-slate-400 hover:text-rose-600 transition-colors cursor-pointer"
                >
                  {t('action.signOut')}
                </button>
              ) : onSignIn ? (
                <button
                  type="button"
                  onClick={onSignIn}
                  title={t('action.signIn')}
                  className="text-[10px] text-[#6750A4] hover:underline font-semibold cursor-pointer"
                >
                  {t('action.signIn')}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </>
  );

  return (
    <>
      {/* 1. Desktop Sidebar (always visible on lg: screens and above) */}
      <aside className="hidden lg:flex w-64 bg-white border-r border-[#E1E3E1] flex-col justify-between h-screen shrink-0 text-[#49454F] p-4 lg:p-4" id="main-sidebar">
        {renderContent(false)}
      </aside>

      {/* 2. Mobile/Tablet Overlay Drawer (rendered when isOpen is true on screens < 1024px) */}
      <AnimatePresence>
        {isOpen && (
          <div className="lg:hidden fixed inset-0 z-50 flex" id="mobile-sidebar-container">
            {/* Backdrop overlay */}
            <motion.div 
              variants={modalBackdropVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              className="fixed inset-0 bg-black/60 backdrop-blur-xs" 
              onClick={onClose} 
              id="mobile-drawer-backdrop"
            />

            {/* Slide-out drawer panel */}
            <motion.aside 
              variants={drawerVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              className="relative w-72 max-w-[85vw] bg-white h-full flex flex-col justify-between p-4 overflow-y-auto shadow-2xl z-10 text-[#49454F]" 
              id="mobile-sidebar-drawer"
            >
              {renderContent(true)}
            </motion.aside>
          </div>
        )}
      </AnimatePresence>
    </>
  );
}

