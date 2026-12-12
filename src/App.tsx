/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Bell,
  Briefcase,
  Globe,
  LogIn,
  LogOut,
  Menu,
  RotateCcw,
  Shield,
  User as UserIcon,
  Wrench,
  X,
} from 'lucide-react';
import {
  acceptJobMatch,
  adminDecideCategoryChangeRequest,
  adminGrantPromotionCredit,
  adminReviewKyc,
  adminSetAccountStatus,
  adminToggleReviewVisibility,
  adminUpdateCategoryConfig,
  adminUpdatePlatformSettings,
  adminUpsertFeeConfig,
  createAndOptionallyPublishJob,
  decideReclassificationRequest,
  providerHandleCorrection,
  providerUpdateOperationalProfile,
  publishDraftJob,
  runFinancialMaintenance,
  sendMatchChatMessage,
  submitCategoryChangeRequest,
  submitMatchReview,
  submitReclassificationRequest,
  topUpWallet,
  type EngineResult,
} from './domain/engine';
import { createInitialMarketplaceState } from './domain/seed';
import type { Locale, MarketplaceState, MatchRecord, UserRole } from './domain/types';
import {
  signInWithGoogle,
  signOutUser,
  subscribeToAuth,
  syncPublishedJobToFirestore,
  syncWalletLedgerToFirestore,
  testFirestoreConnection,
} from './lib/firebase';
import { computeWalletSummary } from './domain/eligibility';
import { CustomerWorkspace, type CustomerTab } from './components/CustomerWorkspace';
import { ProviderWorkspace, type ProviderTab } from './components/ProviderWorkspace';
import { AdminWorkspace, type AdminTab } from './components/AdminWorkspace';
import { MatchChatModal } from './components/MatchChatModal';
import { NotificationsPanel } from './components/NotificationsPanel';

const STORAGE_KEY = 'sanayee_marketplace_state_v1';

interface ToastMessage {
  kind: 'success' | 'error';
  text: string;
}

function loadPersistedState(): MarketplaceState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as MarketplaceState;
      if (parsed && Array.isArray(parsed.categories) && Array.isArray(parsed.providers)) {
        return parsed;
      }
    }
  } catch {
    // Fallback to clean seed state
  }
  return createInitialMarketplaceState();
}

export default function App() {
  const [state, setState] = useState<MarketplaceState>(() => loadPersistedState());
  const [locale, setLocale] = useState<Locale>('ar');
  const [activeRole, setActiveRole] = useState<UserRole>('CUSTOMER');
  const [activeCustomerId, setActiveCustomerId] = useState<string>('cust_nour');
  const [activeProviderId, setActiveProviderId] = useState<string>('prov_hassan');

  const [customerTab, setCustomerTab] = useState<CustomerTab>('request');
  const [providerTab, setProviderTab] = useState<ProviderTab>('feed');
  const [adminTab, setAdminTab] = useState<AdminTab>('kyc');

  const [openMatchId, setOpenMatchId] = useState<string | null>(null);
  const [showNotifications, setShowNotifications] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);

  const isAr = locale === 'ar';

  // Sync HTML dir/lang with active locale
  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
  }, [locale]);

  // Persist marketplace state locally
  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Ignore storage quota errors
    }
  }, [state]);

  // Live countdown ticker (every 10 seconds to keep UI light and deterministic)
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  // Firebase Auth listener + startup Firestore reachability check
  useEffect(() => {
    void testFirestoreConnection();
    const unsub = subscribeToAuth((user) => {
      setFirebaseUser(user);
    });
    return unsub;
  }, []);

  // Auto-dismiss toast
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 4500);
    return () => window.clearTimeout(t);
  }, [toast]);

  const activeCustomer =
    state.customers.find((c) => c.id === activeCustomerId) ?? state.customers[0];
  const activeProvider =
    state.providers.find((p) => p.id === activeProviderId) ?? state.providers[0];

  const activeActorId =
    activeRole === 'CUSTOMER'
      ? activeCustomer.id
      : activeRole === 'PROVIDER'
      ? activeProvider.id
      : state.admin.id;

  const actorNotifications = useMemo(
    () => state.notifications.filter((n) => n.userId === activeActorId),
    [state.notifications, activeActorId]
  );
  const unreadCount = useMemo(
    () => actorNotifications.filter((n) => !n.read).length,
    [actorNotifications]
  );

  const openMatch: MatchRecord | null = useMemo(
    () => (openMatchId ? state.matches.find((m) => m.id === openMatchId) ?? null : null),
    [openMatchId, state.matches]
  );

  function applyResult<T>(
    result: EngineResult<T>,
    successMsgAr: string,
    successMsgEn: string
  ): T | null {
    if (!result.ok) {
      setToast({
        kind: 'error',
        text: isAr ? result.messageAr : result.messageEn,
      });
      return null;
    }
    setState(result.state);
    setToast({
      kind: 'success',
      text: isAr ? successMsgAr : successMsgEn,
    });
    return result.data;
  }

  const handleMarkNotificationsRead = () => {
    setState((prev) => ({
      ...prev,
      notifications: prev.notifications.map((n) =>
        n.userId === activeActorId ? { ...n, read: true } : n
      ),
    }));
  };

  const handleResetDemo = () => {
    const fresh = createInitialMarketplaceState();
    setState(fresh);
    setOpenMatchId(null);
    setToast({
      kind: 'success',
      text: isAr ? 'تمت إعادة ضبط بيانات المنصة بنجاح.' : 'Marketplace workspace reset to defaults.',
    });
  };

  const handleTopUp = (userId: string, amountEgp: number, idempotencyKey: string) => {
    const res = topUpWallet(state, { userId, amountEgp, idempotencyKey });
    const data = applyResult(
      res,
      `تم شحن المحفظة بمبلغ ${amountEgp} ج.م بنجاح.`,
      `Wallet topped up with ${amountEgp} EGP.`
    );
    if (data && res.ok && firebaseUser?.emailVerified) {
      const summary = computeWalletSummary({
        userId,
        ledgers: res.state.ledgers,
        reservations: res.state.reservations,
        promotionCredits: res.state.promotionCredits,
        nowIso: new Date().toISOString(),
      });
      void syncWalletLedgerToFirestore({
        entryId: data.ledgerEntryId,
        entryType: 'TOP_UP',
        amount: amountEgp,
        note: `Top-up ${amountEgp} EGP`,
        bookBalance: summary.bookBalanceEgp,
        reservedBalance: summary.reservedBalanceEgp,
        availableBalance: summary.availableBalanceEgp,
      }).catch(() => {});
    }
  };

  const topBarTitle =
    activeRole === 'CUSTOMER'
      ? isAr
        ? 'بوابة العميل'
        : 'Customer Workspace'
      : activeRole === 'PROVIDER'
      ? isAr
        ? 'بوابة مقدم الخدمة'
        : 'Provider Workspace'
      : isAr
      ? 'لوحة عمليات الإدارة'
      : 'Admin Operations Console';

  const sidebarContent = (
    <div className="h-full flex flex-col bg-white border-e border-stone-200">
      {/* Brand Lockup */}
      <div className="h-14 px-5 flex items-center justify-between border-b border-stone-200 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-[#0F766E] text-white flex items-center justify-center shrink-0">
            <Wrench className="w-4 h-4" />
          </div>
          <span className="text-base font-bold tracking-tight text-[#14171A] whitespace-nowrap">
            {isAr ? 'سوق الصنايعية' : 'Sanayee'}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          aria-label={isAr ? 'إغلاق القائمة' : 'Close menu'}
          className="lg:hidden p-1.5 text-stone-500 hover:text-[#14171A] rounded-lg"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Role & Persona Switcher */}
      <div className="flex-1 overflow-y-auto p-4 space-y-6">
        <div className="space-y-1.5">
          <p className="px-2 text-[11px] font-semibold text-stone-400">
            {isAr ? 'اختر مساحة العمل' : 'Workspace Role'}
          </p>
          <nav aria-label={isAr ? 'التنقل بين الأدوار' : 'Role navigation'} className="space-y-1">
            <button
              type="button"
              onClick={() => {
                setActiveRole('CUSTOMER');
                setMobileMenuOpen(false);
              }}
              className={`w-full px-3 py-2 text-sm font-semibold rounded-lg flex items-center gap-2.5 whitespace-nowrap ${
                activeRole === 'CUSTOMER'
                  ? 'bg-[#0F766E] text-white'
                  : 'text-stone-700 hover:bg-stone-100'
              }`}
            >
              <UserIcon className="w-4 h-4 shrink-0" />
              <span>{isAr ? 'العميل (Customer)' : 'Customer Portal'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setActiveRole('PROVIDER');
                setMobileMenuOpen(false);
              }}
              className={`w-full px-3 py-2 text-sm font-semibold rounded-lg flex items-center gap-2.5 whitespace-nowrap ${
                activeRole === 'PROVIDER'
                  ? 'bg-[#0F766E] text-white'
                  : 'text-stone-700 hover:bg-stone-100'
              }`}
            >
              <Briefcase className="w-4 h-4 shrink-0" />
              <span>{isAr ? 'مقدم الخدمة (Provider)' : 'Provider Portal'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setActiveRole('ADMIN');
                setMobileMenuOpen(false);
              }}
              className={`w-full px-3 py-2 text-sm font-semibold rounded-lg flex items-center gap-2.5 whitespace-nowrap ${
                activeRole === 'ADMIN'
                  ? 'bg-[#0F766E] text-white'
                  : 'text-stone-700 hover:bg-stone-100'
              }`}
            >
              <Shield className="w-4 h-4 shrink-0" />
              <span>{isAr ? 'إدارة المنصة (Admin)' : 'Admin Console'}</span>
            </button>
          </nav>
        </div>

        {/* Active Account Selector */}
        {activeRole === 'CUSTOMER' && (
          <div className="space-y-1.5 pt-4 border-t border-stone-100">
            <label
              htmlFor="active-customer-select"
              className="block px-2 text-[11px] font-semibold text-stone-400"
            >
              {isAr ? 'حساب العميل النشط' : 'Active Customer Account'}
            </label>
            <select
              id="active-customer-select"
              value={activeCustomer.id}
              onChange={(e) => setActiveCustomerId(e.target.value)}
              className="w-full px-3 py-2 text-xs font-semibold bg-stone-50 border border-stone-200 rounded-lg text-[#14171A]"
            >
              {state.customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {isAr ? c.fullNameAr : c.fullNameEn}
                  {c.accountStatus === 'SUSPENDED'
                    ? isAr
                      ? ' (معلق)'
                      : ' (Suspended)'
                    : ''}
                </option>
              ))}
            </select>
          </div>
        )}

        {activeRole === 'PROVIDER' && (
          <div className="space-y-1.5 pt-4 border-t border-stone-100">
            <label
              htmlFor="active-provider-select"
              className="block px-2 text-[11px] font-semibold text-stone-400"
            >
              {isAr ? 'حساب مقدم الخدمة النشط' : 'Active Provider Account'}
            </label>
            <select
              id="active-provider-select"
              value={activeProvider.id}
              onChange={(e) => setActiveProviderId(e.target.value)}
              className="w-full px-3 py-2 text-xs font-semibold bg-stone-50 border border-stone-200 rounded-lg text-[#14171A]"
            >
              {state.providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {isAr ? p.fullNameAr : p.fullNameEn} — {p.kycStatus}
                </option>
              ))}
            </select>
          </div>
        )}

        {activeRole === 'ADMIN' && (
          <div className="pt-4 border-t border-stone-100 px-2 space-y-0.5">
            <p className="text-[11px] font-semibold text-stone-400">
              {isAr ? 'هوية المشرف' : 'Admin Identity'}
            </p>
            <p className="text-xs font-bold text-[#14171A]">
              {isAr ? state.admin.fullNameAr : state.admin.fullNameEn}
            </p>
            <p className="text-[11px] text-stone-500">
              {isAr ? state.admin.titleAr : state.admin.titleEn}
            </p>
          </div>
        )}

        {/* Language & Cloud Sync Controls */}
        <div className="pt-4 border-t border-stone-100 space-y-2">
          <p className="px-2 text-[11px] font-semibold text-stone-400">
            {isAr ? 'التفضيلات والمزامنة' : 'Preferences & Sync'}
          </p>

          <button
            type="button"
            onClick={() => setLocale((prev) => (prev === 'ar' ? 'en' : 'ar'))}
            className="w-full px-3 py-2 text-xs font-semibold text-stone-700 bg-stone-50 hover:bg-stone-100 border border-stone-200 rounded-lg flex items-center justify-between"
          >
            <span className="inline-flex items-center gap-2">
              <Globe className="w-3.5 h-3.5" />
              <span>{isAr ? 'اللغة' : 'Language'}</span>
            </span>
            <span className="font-mono-num text-[#0F766E]">
              {isAr ? 'English' : 'العربية'}
            </span>
          </button>

          {firebaseUser ? (
            <button
              type="button"
              onClick={() => void signOutUser()}
              className="w-full px-3 py-2 text-xs font-semibold text-stone-700 bg-stone-50 hover:bg-stone-100 border border-stone-200 rounded-lg flex items-center justify-between"
            >
              <span className="inline-flex items-center gap-2 truncate">
                <LogOut className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{firebaseUser.displayName || firebaseUser.email}</span>
              </span>
              <span className="text-[#15803D] shrink-0">{isAr ? 'متصل' : 'Synced'}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void signInWithGoogle()}
              className="w-full px-3 py-2 text-xs font-semibold text-stone-700 bg-stone-50 hover:bg-stone-100 border border-stone-200 rounded-lg flex items-center gap-2"
            >
              <LogIn className="w-3.5 h-3.5 shrink-0 text-[#0F766E]" />
              <span className="truncate">
                {isAr ? 'تسجيل الدخول بحساب Google' : 'Sign in with Google'}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={handleResetDemo}
            className="w-full px-3 py-2 text-xs font-medium text-stone-500 hover:text-[#14171A] hover:bg-stone-100 rounded-lg flex items-center gap-2"
          >
            <RotateCcw className="w-3.5 h-3.5 shrink-0" />
            <span>{isAr ? 'إعادة ضبط البيانات التجريبية' : 'Reset Demo Data'}</span>
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#F6F5F2] text-[#14171A] flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-64 shrink-0 sticky top-0 h-screen">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="w-72 max-w-[85vw] h-full">{sidebarContent}</div>
          <button
            type="button"
            aria-label={isAr ? 'إغلاق القائمة الجانبية' : 'Close sidebar overlay'}
            onClick={() => setMobileMenuOpen(false)}
            className="flex-1 bg-stone-950/40"
          />
        </div>
      )}

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col overflow-x-hidden">
        {/* Strict 3-Zone Top Bar (<= 56px height) */}
        <header className="h-14 sticky top-0 z-30 bg-white border-b border-stone-200 px-4 lg:px-8 flex items-center justify-between gap-3">
          {/* Zone 1: Brand / Breadcrumb */}
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label={isAr ? 'فتح القائمة' : 'Open navigation menu'}
              className="lg:hidden p-1.5 text-stone-600 hover:text-[#14171A] rounded-lg shrink-0"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h1 className="text-sm sm:text-base font-bold text-[#14171A] whitespace-nowrap truncate">
              {topBarTitle}
            </h1>
          </div>

          {/* Zone 2: Concise Role Quick-Nav Links */}
          <nav
            aria-label={isAr ? 'روابط سريعة' : 'Quick workspace navigation'}
            className="hidden md:flex items-center gap-6 text-sm font-medium text-stone-600"
          >
            <button
              type="button"
              onClick={() => setActiveRole('CUSTOMER')}
              className={`whitespace-nowrap shrink-0 hover:text-[#14171A] ${
                activeRole === 'CUSTOMER'
                  ? 'text-[#0F766E] font-bold underline underline-offset-8 decoration-2'
                  : ''
              }`}
            >
              {isAr ? 'العميل' : 'Customer'}
            </button>
            <button
              type="button"
              onClick={() => setActiveRole('PROVIDER')}
              className={`whitespace-nowrap shrink-0 hover:text-[#14171A] ${
                activeRole === 'PROVIDER'
                  ? 'text-[#0F766E] font-bold underline underline-offset-8 decoration-2'
                  : ''
              }`}
            >
              {isAr ? 'مقدم الخدمة' : 'Provider'}
            </button>
            <button
              type="button"
              onClick={() => setActiveRole('ADMIN')}
              className={`whitespace-nowrap shrink-0 hover:text-[#14171A] ${
                activeRole === 'ADMIN'
                  ? 'text-[#0F766E] font-bold underline underline-offset-8 decoration-2'
                  : ''
              }`}
            >
              {isAr ? 'الإدارة' : 'Admin'}
            </button>
          </nav>

          {/* Zone 3: Single Primary Utility Action (Notifications) */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={() => setShowNotifications(true)}
              aria-label={isAr ? 'الإشعارات' : 'Notifications'}
              className="px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Bell className="w-4 h-4 text-[#0F766E]" />
              <span className="hidden sm:inline">{isAr ? 'الإشعارات' : 'Notifications'}</span>
              {unreadCount > 0 && (
                <span className="font-mono-num text-[#0F766E] font-bold">({unreadCount})</span>
              )}
            </button>
          </div>
        </header>

        {/* Inline Toast Feedback */}
        {toast && (
          <div className="px-4 lg:px-8 pt-4">
            <div
              role="status"
              data-testid="app-toast"
              className={`max-w-6xl mx-auto px-4 py-3 rounded-xl border text-xs font-semibold flex items-center justify-between gap-3 ${
                toast.kind === 'success'
                  ? 'bg-emerald-50/90 border-emerald-200 text-[#15803D]'
                  : 'bg-red-50/90 border-red-200 text-[#B91C1C]'
              }`}
            >
              <span>{toast.text}</span>
              <button
                type="button"
                onClick={() => setToast(null)}
                aria-label={isAr ? 'إخفاء التنبيه' : 'Dismiss notification'}
                className="p-1 hover:opacity-70"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Active Workspace Viewport */}
        <main className="flex-1 p-4 lg:p-8 max-w-6xl w-full mx-auto">
          {activeRole === 'CUSTOMER' && (
            <CustomerWorkspace
              state={state}
              customer={activeCustomer}
              activeTab={customerTab}
              onTabChange={setCustomerTab}
              locale={locale}
              nowMs={nowMs}
              onCreateJob={(payload) => {
                const res = createAndOptionallyPublishJob(state, {
                  customerId: activeCustomer.id,
                  craftId: payload.craftId,
                  activityType: payload.activityType,
                  regionId: payload.regionId,
                  location: { lat: payload.lat, lng: payload.lng },
                  addressDetails: payload.addressDetails,
                  title: payload.title,
                  description: payload.description,
                  budgetText: payload.budgetText,
                  publishImmediately: payload.publishImmediately,
                });
                const data = applyResult(
                  res,
                  payload.publishImmediately
                    ? res.ok && res.data.eligibleCount === 0
                      ? 'لم يتوفر مقدمو خدمة مؤهلون — تم فك الحجز المالي تلقائياً.'
                      : 'تم نشر الطلب وتثبيت اللقطة التجارية وحجز الرسوم.'
                    : 'تم حفظ الطلب كمسودة بنجاح.',
                  payload.publishImmediately
                    ? res.ok && res.data.eligibleCount === 0
                      ? 'No eligible providers found — job expired and hold released.'
                      : 'Job published with immutable commercial snapshot & reservation.'
                    : 'Job request saved as draft.'
                );
                if (data && data.job.snapshot && firebaseUser?.emailVerified) {
                  void syncPublishedJobToFirestore({
                    id: data.job.id,
                    craftId: data.job.craftId,
                    activityType: data.job.activityType,
                    regionId: data.job.regionId,
                    title: data.job.title,
                    description: data.job.description,
                    budgetText: data.job.budgetText,
                    status: data.job.status,
                    customerGrossFee: data.job.snapshot.customerGrossFeeEgp,
                    providerGrossFee: data.job.snapshot.providerGrossFeeEgp,
                    openWindowMinutes: data.job.snapshot.openWindowMinutes,
                  }).catch(() => {});
                }
              }}
              onPublishDraft={(jobId) => {
                const res = publishDraftJob(state, {
                  jobId,
                  customerId: activeCustomer.id,
                });
                applyResult(
                  res,
                  'تم نشر المسودة وحجز رسوم المطابقة بنجاح.',
                  'Draft published and fee reserved.'
                );
              }}
              onTopUp={(amount, idemKey) => handleTopUp(activeCustomer.id, amount, idemKey)}
              onOpenMatch={(match) => setOpenMatchId(match.id)}
            />
          )}

          {activeRole === 'PROVIDER' && (
            <ProviderWorkspace
              state={state}
              provider={activeProvider}
              activeTab={providerTab}
              onTabChange={setProviderTab}
              locale={locale}
              nowMs={nowMs}
              onAcceptJob={(jobId) => {
                const res = acceptJobMatch(state, {
                  jobId,
                  providerId: activeProvider.id,
                });
                const data = applyResult(
                  res,
                  'تم قبول الطلب بنجاح وإنشاء المطابقة وكشف بيانات التواصل.',
                  'Job accepted atomically! Match created and contacts revealed.'
                );
                if (data) {
                  setOpenMatchId(data.match.id);
                }
              }}
              onUpdateProfile={(payload) => {
                const res = providerUpdateOperationalProfile(state, {
                  providerId: activeProvider.id,
                  ...payload,
                });
                applyResult(
                  res,
                  'تم تحديث إعدادات التشغيل بنجاح.',
                  'Operational settings updated.'
                );
              }}
              onHandleCorrection={(mode, updates) => {
                const res = providerHandleCorrection(state, {
                  providerId: activeProvider.id,
                  mode,
                  updates,
                });
                applyResult(
                  res,
                  mode === 'SAVE'
                    ? 'تم حفظ تعديلات التصحيح كمسودة.'
                    : 'تمت إعادة إرسال الملف للمراجعة (ارتفعت جولة المراجعة).',
                  mode === 'SAVE'
                    ? 'Correction draft saved.'
                    : 'Corrections resubmitted for Admin review.'
                );
              }}
              onSubmitCategoryRequest={(payload) => {
                const res = submitCategoryChangeRequest(state, {
                  providerId: activeProvider.id,
                  ...payload,
                });
                applyResult(
                  res,
                  'تم تسجيل طلب تعديل الفئة بنجاح.',
                  'Category change request submitted.'
                );
              }}
              onSubmitReclassification={(payload) => {
                const res = submitReclassificationRequest(state, {
                  providerId: activeProvider.id,
                  initiatedBy: 'PROVIDER',
                  ...payload,
                });
                applyResult(
                  res,
                  'تم تقديم طلب إعادة التصنيف للمراجعة الإدارية.',
                  'Reclassification request submitted for review.'
                );
              }}
              onRespondReclassification={(requestId, action, storefrontPhotoUrl) => {
                const res = decideReclassificationRequest(state, {
                  requestId,
                  actor: 'PROVIDER',
                  action,
                  storefrontPhotoUrl,
                });
                applyResult(
                  res,
                  action === 'CONFIRM'
                    ? 'تم تأكيد إعادة التصنيف وإرسالها للاعتماد النهائي.'
                    : 'تم رفض مقترح إعادة التصنيف.',
                  action === 'CONFIRM'
                    ? 'Reclassification confirmed and sent for final approval.'
                    : 'Reclassification proposal declined.'
                );
              }}
              onTopUp={(amount, idemKey) => handleTopUp(activeProvider.id, amount, idemKey)}
              onOpenMatch={(match) => setOpenMatchId(match.id)}
            />
          )}

          {activeRole === 'ADMIN' && (
            <AdminWorkspace
              state={state}
              activeTab={adminTab}
              onTabChange={setAdminTab}
              locale={locale}
              onReviewKyc={(payload) => {
                const res = adminReviewKyc(state, payload);
                applyResult(
                  res,
                  'تم تنفيذ قرار مراجعة التوثيق وتسجيله في سجل التدقيق.',
                  'KYC review decision recorded and audited.'
                );
              }}
              onSetAccountStatus={(payload) => {
                const res = adminSetAccountStatus(state, payload);
                applyResult(
                  res,
                  payload.nextStatus === 'SUSPENDED'
                    ? 'تم تعليق الحساب وإخطار المستخدم.'
                    : 'تمت إعادة تفعيل الحساب بنجاح.',
                  payload.nextStatus === 'SUSPENDED'
                    ? 'Account suspended and user notified.'
                    : 'Account reactivated successfully.'
                );
              }}
              onUpsertFeeConfig={(payload) => {
                const res = adminUpsertFeeConfig(state, payload);
                applyResult(
                  res,
                  'تم تحديث قاعدة التسعير (تُطبق على الطلبات الجديدة فقط).',
                  'Match fee rule saved (applies to future jobs only).'
                );
              }}
              onUpdateCategory={(payload) => {
                const res = adminUpdateCategoryConfig(state, payload);
                applyResult(
                  res,
                  'تم تحديث إعدادات الفئة بنجاح.',
                  'Category configuration updated.'
                );
              }}
              onUpdateSettings={(payload) => {
                const res = adminUpdatePlatformSettings(state, payload);
                applyResult(
                  res,
                  'تم تحديث إعدادات المنصة العالمية.',
                  'Global platform settings updated.'
                );
              }}
              onDecideCategoryRequest={(requestId, decision, adminNote) => {
                const res = adminDecideCategoryChangeRequest(state, {
                  requestId,
                  decision,
                  adminNote,
                });
                applyResult(
                  res,
                  'تم تنفيذ قرار طلب الفئة وتحديث ملف مقدم الخدمة.',
                  'Category request decision applied.'
                );
              }}
              onDecideReclassification={(requestId, action, note) => {
                const res = decideReclassificationRequest(state, {
                  requestId,
                  actor: 'ADMIN',
                  action,
                  note,
                });
                applyResult(
                  res,
                  'تم تنفيذ قرار إعادة التصنيف بنجاح.',
                  'Reclassification decision applied.'
                );
              }}
              onAdminInitiateReclassification={(payload) => {
                const res = submitReclassificationRequest(state, {
                  ...payload,
                  initiatedBy: 'ADMIN',
                });
                applyResult(
                  res,
                  'تم إرسال مقترح إعادة التصنيف بانتظار تأكيد مقدم الخدمة.',
                  'Reclassification proposed — awaiting provider confirmation.'
                );
              }}
              onGrantPromo={(payload) => {
                const res = adminGrantPromotionCredit(state, payload);
                applyResult(
                  res,
                  'تم منح الرصيد الترويجي بنجاح.',
                  'Promotion credit issued.'
                );
              }}
              onToggleReviewVisibility={(reviewId, hide, note) => {
                const res = adminToggleReviewVisibility(state, { reviewId, hide, note });
                applyResult(
                  res,
                  hide ? 'تم إخفاء التقييم.' : 'تمت استعادة التقييم.',
                  hide ? 'Review hidden.' : 'Review restored.'
                );
              }}
              onRunMaintenance={() => {
                const res = runFinancialMaintenance(state);
                if (res.ok) {
                  applyResult(
                    res,
                    `اكتملت الصيانة المالية: إنهاء ${res.data.expiredJobsCount} طلبات، فك ${res.data.releasedReservationsCount} حجوزات، وإنهاء ${res.data.expiredCreditsCount} أرصدة منتهية.`,
                    `Maintenance completed: ${res.data.expiredJobsCount} jobs expired, ${res.data.releasedReservationsCount} holds released, ${res.data.expiredCreditsCount} credits expired.`
                  );
                }
              }}
            />
          )}
        </main>
      </div>

      {/* Match Chat & Post-Match Review Drawer */}
      {openMatch && (activeRole === 'CUSTOMER' || activeRole === 'PROVIDER') && (
        <MatchChatModal
          state={state}
          match={openMatch}
          viewerRole={activeRole}
          viewerId={activeRole === 'CUSTOMER' ? activeCustomer.id : activeProvider.id}
          viewerAccountStatus={
            activeRole === 'CUSTOMER'
              ? activeCustomer.accountStatus
              : activeProvider.accountStatus
          }
          locale={locale}
          onClose={() => setOpenMatchId(null)}
          onSendMessage={(matchId, body) => {
            const res = sendMatchChatMessage(state, {
              matchId,
              senderId: activeRole === 'CUSTOMER' ? activeCustomer.id : activeProvider.id,
              body,
            });
            applyResult(res, 'تم إرسال الرسالة.', 'Message sent.');
          }}
          onSubmitReview={
            activeRole === 'CUSTOMER'
              ? (matchId, rating, comment) => {
                  const res = submitMatchReview(state, {
                    matchId,
                    customerId: activeCustomer.id,
                    rating,
                    comment,
                  });
                  applyResult(res, 'تم إرسال التقييم بنجاح.', 'Review submitted.');
                }
              : undefined
          }
        />
      )}

      {/* Notifications Drawer */}
      {showNotifications && (
        <NotificationsPanel
          notifications={actorNotifications}
          locale={locale}
          onClose={() => setShowNotifications(false)}
          onMarkAllRead={handleMarkNotificationsRead}
        />
      )}
    </div>
  );
}
