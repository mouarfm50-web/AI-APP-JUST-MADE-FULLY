import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CreditCard, ExternalLink, RefreshCw } from 'lucide-react';
import { computeWalletSummary } from '../domain/eligibility';
import type { AccountStatus, LedgerEntryType, Locale, MarketplaceState } from '../domain/types';
import {
  formatDateTime,
  formatEgp,
  labelLedgerType,
  labelPromoStatus,
  labelReservationStatus,
  statusColorClass,
} from '../i18n/translations';
import {
  createPaymobTopUpIntention,
  fetchPaymobConfigStatus,
  fetchPaymobPaymentStatus,
  fetchUserPaymobTransactions,
  type ClientPaymobConfig,
  type ClientPaymobStatus,
  type ClientPaymobTransaction,
} from '../lib/paymobClient';

interface WalletPanelProps {
  state: MarketplaceState;
  userId: string;
  accountStatus: AccountStatus;
  locale: Locale;
  nowMs?: number;
  userFullName?: string;
  userEmail?: string;
  userPhone?: string;
  signedInUid?: string | null;
  signedInDisplayName?: string | null;
  cloudWalletBalance?: {
    bookBalance: number;
    reservedBalance: number;
    availableBalance: number;
  } | null;
  onSwitchToSignedInCustomer?: () => void;
  onRefreshCloudState?: () => Promise<void> | void;
  onTopUp: (amountEgp: number, idempotencyKey: string) => void;
}

function labelPaymobStatus(status: ClientPaymobStatus, locale: Locale): string {
  const isAr = locale === 'ar';
  switch (status) {
    case 'PENDING':
      return isAr ? 'قيد الانتظار' : 'Pending';
    case 'PAID':
      return isAr ? 'تم الدفع' : 'Paid';
    case 'FAILED':
      return isAr ? 'فشل الدفع' : 'Failed';
    case 'VOIDED':
      return isAr ? 'ملغي' : 'Voided';
    case 'REFUNDED':
      return isAr ? 'مسترد' : 'Refunded';
    case 'CANCELLED':
      return isAr ? 'ملغي' : 'Cancelled';
    case 'EXPIRED':
      return isAr ? 'منتهي الصلاحية' : 'Expired';
  }
}

function paymobStatusColor(status: ClientPaymobStatus): string {
  switch (status) {
    case 'PAID':
      return 'text-[#15803D]';
    case 'PENDING':
      return 'text-[#B45309]';
    case 'CANCELLED':
      return 'text-stone-600';
    case 'FAILED':
    case 'VOIDED':
    case 'REFUNDED':
    case 'EXPIRED':
      return 'text-[#B91C1C]';
  }
}

export const WalletPanel: React.FC<WalletPanelProps> = React.memo(({
  state,
  userId,
  accountStatus,
  locale,
  nowMs,
  userFullName,
  userEmail,
  userPhone,
  signedInUid,
  signedInDisplayName,
  cloudWalletBalance,
  onSwitchToSignedInCustomer,
  onRefreshCloudState,
  onTopUp,
}) => {
  const isAr = locale === 'ar';
  const isCloudSession = Boolean(signedInUid);
  const isViewingSignedInCloudWallet = Boolean(signedInUid && userId === signedInUid);
  const isViewingDemoPersonaWhileSignedIn = Boolean(signedInUid && userId !== signedInUid);
  const [amountInput, setAmountInput] = useState<string>('100');
  const [paymentRail, setPaymentRail] = useState<'PAYMOB_SANDBOX' | 'LOCAL_SIM'>('PAYMOB_SANDBOX');
  const [formError, setFormError] = useState<string | null>(null);
  const [paymobConfig, setPaymobConfig] = useState<ClientPaymobConfig | null>(null);
  const isLiveMode = paymobConfig
    ? paymobConfig.mode === 'LIVE' || paymobConfig.sandboxMode === false
    : false;
  const [paymobBusy, setPaymobBusy] = useState(false);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [activeCheckout, setActiveCheckout] = useState<{
    paymentId: string;
    amountEgp: number;
    checkoutUrl: string;
    status: ClientPaymobStatus;
    sandboxMode: boolean;
  } | null>(null);
  const [paymobNotice, setPaymobNotice] = useState<string | null>(null);
  const [paymobTransactions, setPaymobTransactions] = useState<ClientPaymobTransaction[]>([]);
  const [ledgerFilter, setLedgerFilter] = useState<'ALL' | LedgerEntryType>('ALL');
  const [ledgerPageSize, setLedgerPageSize] = useState(25);
  const [creditPageSize, setCreditPageSize] = useState(25);
  const lastSubmitMsRef = useRef<number>(0);

  const refreshPaymobTransactions = useCallback(async () => {
    const txs = await fetchUserPaymobTransactions(userId);
    setPaymobTransactions(txs);
  }, [userId]);

  useEffect(() => {
    if (isCloudSession) {
      setPaymentRail('PAYMOB_SANDBOX');
    }
  }, [isCloudSession]);

  useEffect(() => {
    setLedgerPageSize(25);
    setCreditPageSize(25);
    setActiveCheckout(null);
    setPaymobNotice(null);
    setFormError(null);
    void fetchPaymobConfigStatus().then((cfg) => {
      if (cfg) setPaymobConfig(cfg);
    });
    void refreshPaymobTransactions();
  }, [userId, refreshPaymobTransactions]);

  const minuteBucketMs = Math.floor((nowMs ?? 0) / 60_000) * 60_000;
  const nowIso = useMemo(
    () => new Date(minuteBucketMs > 0 ? minuteBucketMs : Date.now()).toISOString(),
    [minuteBucketMs]
  );
  const summary = useMemo(
    () =>
      computeWalletSummary({
        userId,
        ledgers: state.ledgers,
        reservations: state.reservations,
        promotionCredits: state.promotionCredits,
        nowIso,
      }),
    [userId, state.ledgers, state.reservations, state.promotionCredits, nowIso]
  );

  const displayedAvailableEgp =
    isViewingSignedInCloudWallet && cloudWalletBalance
      ? cloudWalletBalance.availableBalance
      : summary.availableBalanceEgp;
  const displayedBookEgp =
    isViewingSignedInCloudWallet && cloudWalletBalance
      ? cloudWalletBalance.bookBalance
      : summary.bookBalanceEgp;
  const displayedReservedEgp =
    isViewingSignedInCloudWallet && cloudWalletBalance
      ? cloudWalletBalance.reservedBalance
      : summary.reservedBalanceEgp;

  const userLedgers = useMemo(() => {
    const res = [];
    for (const l of state.ledgers) {
      if (l.userId !== userId) continue;
      if (ledgerFilter !== 'ALL' && l.entryType !== ledgerFilter) continue;
      res.push(l);
    }
    return res;
  }, [state.ledgers, userId, ledgerFilter]);

  const visibleLedgers = useMemo(
    () => userLedgers.slice(0, ledgerPageSize),
    [userLedgers, ledgerPageSize]
  );

  const userReservations = useMemo(
    () => state.reservations.filter((r) => r.customerId === userId),
    [state.reservations, userId]
  );
  const userCredits = useMemo(
    () => state.promotionCredits.filter((c) => c.userId === userId),
    [state.promotionCredits, userId]
  );
  const visibleCredits = useMemo(
    () => userCredits.slice(0, creditPageSize),
    [userCredits, creditPageSize]
  );

  const handleVerifyPayment = async (paymentId: string) => {
    setVerifyingId(paymentId);
    setFormError(null);
    setPaymobNotice(null);
    try {
      const res = await fetchPaymobPaymentStatus(paymentId);
      if (!res.ok || !res.transaction) {
        setFormError(
          isAr ? 'تعذر التحقق من حالة الدفع حالياً.' : res.error || 'Could not verify payment status.'
        );
        return;
      }
      const tx = res.transaction;
      if (activeCheckout && activeCheckout.paymentId === tx.id) {
        setActiveCheckout((prev) => (prev ? { ...prev, status: tx.status } : null));
      }
      await refreshPaymobTransactions();

      if (tx.status === 'PAID' && tx.credited) {
        if (isViewingSignedInCloudWallet && onRefreshCloudState) {
          await onRefreshCloudState();
          setPaymobNotice(
            isAr
              ? `تم تأكيد الدفع وإضافة ${tx.amountEgp} ج.م إلى محفظتك الحقيقية.`
              : `Payment confirmed and ${tx.amountEgp} EGP credited to your wallet.`
          );
        } else {
          const alreadyCreditedLocally = state.ledgers.some(
            (l) => l.userId === userId && l.idempotencyKey === tx.idempotencyKey
          );
          if (!alreadyCreditedLocally) {
            onTopUp(tx.amountEgp, tx.idempotencyKey);
          } else {
            setPaymobNotice(
              isAr
                ? 'تم تأكيد الدفع وإضافة الرصيد إلى محفظتك مسبقاً.'
                : 'Payment confirmed and already credited to your wallet.'
            );
          }
        }
      } else if (tx.status === 'PENDING') {
        setPaymobNotice(
          isAr
            ? 'المعاملة لا تزال قيد الانتظار — أتمم الدفع عبر رابط Paymob ثم تحقق مجدداً.'
            : 'Transaction is still pending — complete checkout via Paymob, then verify again.'
        );
      } else {
        setFormError(
          isAr
            ? `لم تكتمل عملية الدفع (${labelPaymobStatus(tx.status, locale)}).`
            : `Payment did not succeed (${labelPaymobStatus(tx.status, locale)}).`
        );
      }
    } finally {
      setVerifyingId(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setPaymobNotice(null);

    const now = Date.now();
    if (now - lastSubmitMsRef.current < 400) {
      return;
    }

    const parsed = Number(amountInput);
    if (!Number.isFinite(parsed) || parsed < state.settings.minTopUpEgp) {
      setFormError(
        isAr
          ? `الحد الأدنى للشحن هو ${state.settings.minTopUpEgp} ج.م.`
          : `Minimum top-up is ${state.settings.minTopUpEgp} EGP.`
      );
      return;
    }
    if (parsed > 50000) {
      setFormError(
        isAr
          ? 'الحد الأقصى للعملية الواحدة هو 50,000 ج.م.'
          : 'Maximum single top-up is 50,000 EGP.'
      );
      return;
    }
    lastSubmitMsRef.current = now;

    if (paymentRail === 'LOCAL_SIM' && !isCloudSession) {
      const idempotencyKey = `topup_${userId}_${now}`;
      onTopUp(parsed, idempotencyKey);
      return;
    }

    if (isViewingDemoPersonaWhileSignedIn) {
      setFormError(
        isAr
          ? 'لا يمكن إنشاء عملية شحن عبر Paymob لحساب تجريبي أثناء تسجيل الدخول. انتقل لحسابك المسجل أولاً.'
          : 'Paymob top-ups are restricted to your signed-in account. Switch to your signed-in account first.'
      );
      return;
    }

    setPaymobBusy(true);
    try {
      const result = await createPaymobTopUpIntention({
        userId,
        amountEgp: parsed,
        fullName: userFullName,
        email: userEmail,
        phoneNumber: userPhone,
      });

      if (!result.ok) {
        setFormError(isAr ? result.messageAr || result.messageEn : result.messageEn);
        return;
      }

      setActiveCheckout({
        paymentId: result.paymentId,
        amountEgp: result.amountEgp,
        checkoutUrl: result.checkoutUrl,
        status: result.status,
        sandboxMode: result.sandboxMode,
      });
      await refreshPaymobTransactions();
    } finally {
      setPaymobBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Balance Summary Strip */}
      <div className="bg-white border border-stone-200 rounded-xl grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x rtl:md:divide-x-reverse divide-stone-200">
        <div className="p-5">
          <p className="text-xs text-stone-500">
            {isAr ? 'الرصيد المتاح للاستخدام' : 'Available Balance'}
          </p>
          <p
            data-testid="wallet-available-balance"
            className="mt-1.5 text-2xl font-bold text-[#14171A] font-mono-num"
          >
            {formatEgp(displayedAvailableEgp, locale)}
          </p>
          <p className="mt-1 text-xs text-stone-500">
            {isAr
              ? 'متاح لحجز أو قبول طلبات المطابقة فوراً'
              : 'Ready for job reservations and match fees'}
          </p>
        </div>

        <div className="p-5">
          <p className="text-xs text-stone-500">
            {isAr ? 'الرصيد الدفتري (الإجمالي)' : 'Book Balance'}
          </p>
          <p
            data-testid="wallet-book-balance"
            className="mt-1.5 text-2xl font-bold text-[#14171A] font-mono-num"
          >
            {formatEgp(displayedBookEgp, locale)}
          </p>
          <p className="mt-1 text-xs text-stone-500">
            {isAr
              ? 'مجموع قيود السجل المالي (بدون سحب أو تحويل)'
              : 'Sum of append-only ledger entries (non-withdrawable)'}
          </p>
        </div>

        <div className="p-5">
          <p className="text-xs text-stone-500">
            {isAr ? 'الرصيد المحجوز حالياً' : 'Reserved Balance'}
          </p>
          <p
            data-testid="wallet-reserved-balance"
            className="mt-1.5 text-2xl font-bold text-[#B45309] font-mono-num"
          >
            {formatEgp(displayedReservedEgp, locale)}
          </p>
          <p className="mt-1 text-xs text-stone-500">
            {isAr
              ? `${summary.activeReservationsCount} حجز نشط · ${summary.activePromotionCreditsCount} رصيد ترويجي نشط`
              : `${summary.activeReservationsCount} active hold(s) · ${summary.activePromotionCreditsCount} active promo credit(s)`}
          </p>
        </div>
      </div>

      {/* Top-Up Rail + Active Promotion Credits */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-5 bg-white border border-stone-200 rounded-xl p-5 space-y-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h2 className="text-base font-bold text-[#14171A]">
                {isAr ? 'شحن المحفظة التشغيلية' : 'Operational Wallet Top-Up'}
              </h2>
              <p className="text-xs text-stone-500 mt-1 leading-relaxed">
                {paymentRail === 'PAYMOB_SANDBOX'
                  ? isAr
                    ? `بوابة Paymob مصر (${isLiveMode ? 'الوضع المباشر' : 'وضع التجربة'} · الحد الأدنى ${state.settings.minTopUpEgp} ج.م). يُعتمد الشحن بعد التحقق من توقيع Webhook.`
                    : `Paymob Egypt Intention API (${isLiveMode ? 'Live' : 'Sandbox'} · min ${state.settings.minTopUpEgp} EGP). Credited strictly after HMAC-SHA512 webhook confirmation.`
                  : isAr
                  ? `محاكاة شحن محلي بمفتاح منع التكرار (الحد الأدنى ${state.settings.minTopUpEgp} ج.م) لاختبار تدفق المطابقات.`
                  : `Local simulated top-up with idempotency key (min ${state.settings.minTopUpEgp} EGP) for offline workflow testing.`}
              </p>
            </div>
          </div>

          {/* Payment Rail Switcher (Demo mode only; Cloud sessions use Paymob exclusively) */}
          {!isCloudSession && (
            <div className="grid grid-cols-2 gap-1.5 p-1 bg-stone-100 rounded-lg">
              <button
                type="button"
                data-testid="wallet-rail-paymob"
                onClick={() => {
                  setPaymentRail('PAYMOB_SANDBOX');
                  setFormError(null);
                }}
                className={`min-h-[34px] px-2.5 py-1.5 text-xs font-semibold rounded-md inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${
                  paymentRail === 'PAYMOB_SANDBOX'
                    ? 'bg-white text-[#14171A] shadow-xs'
                    : 'text-stone-600 hover:text-[#14171A]'
                }`}
              >
                <CreditCard className="w-3.5 h-3.5 text-[#0F766E] shrink-0" />
                <span>
                  {isLiveMode
                    ? isAr
                      ? 'Paymob (مباشر)'
                      : 'Paymob (Live)'
                    : isAr
                    ? 'Paymob (تجريبي)'
                    : 'Paymob (Sandbox)'}
                </span>
              </button>
              <button
                type="button"
                data-testid="wallet-rail-local"
                onClick={() => {
                  setPaymentRail('LOCAL_SIM');
                  setFormError(null);
                }}
                className={`min-h-[34px] px-2.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap ${
                  paymentRail === 'LOCAL_SIM'
                    ? 'bg-white text-[#14171A] shadow-xs'
                    : 'text-stone-600 hover:text-[#14171A]'
                }`}
              >
                {isAr ? 'شحن محلي تجريبي' : 'Local Demo Top-Up'}
              </button>
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div>
              <label
                htmlFor={`topup-amount-${userId}`}
                className="block text-xs font-semibold text-stone-700 mb-1.5"
              >
                {isAr ? 'مبلغ الشحن (ج.م)' : 'Top-Up Amount (EGP)'}
              </label>
              <input
                id={`topup-amount-${userId}`}
                type="number"
                inputMode="decimal"
                min={state.settings.minTopUpEgp}
                max={50000}
                step="5"
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                disabled={accountStatus !== 'ACTIVE' || paymobBusy}
                className="w-full min-h-[40px] px-3 py-2 text-sm font-mono-num bg-white border border-stone-300 rounded-lg disabled:bg-stone-100 disabled:text-stone-400"
              />
            </div>

            <div className="flex flex-wrap gap-2">
              {[50, 100, 200, 500].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={accountStatus !== 'ACTIVE' || paymobBusy}
                  onClick={() => {
                    setAmountInput(String(preset));
                    setFormError(null);
                  }}
                  className={`min-h-[36px] px-3 py-1.5 text-xs font-mono-num font-semibold border rounded-lg disabled:opacity-40 whitespace-nowrap shrink-0 ${
                    amountInput === String(preset)
                      ? 'border-[#0F766E] bg-teal-50/70 text-[#0F766E]'
                      : 'border-stone-200 text-stone-700 hover:border-[#0F766E] hover:text-[#0F766E]'
                  }`}
                >
                  +{preset} {isAr ? 'ج.م' : 'EGP'}
                </button>
              ))}
            </div>

            {paymentRail === 'PAYMOB_SANDBOX' && isViewingDemoPersonaWhileSignedIn && (
              <div
                data-testid="wallet-demo-mismatch-warning"
                className="text-xs text-[#B45309] bg-amber-50/90 border border-amber-200 rounded-lg p-3 space-y-2"
              >
                <p className="font-medium leading-relaxed">
                  {isAr
                    ? `أنت تعرض حالياً حساباً تجريبياً، بينما جلسة Paymob مربوطة بحسابك المسجل (${signedInDisplayName || signedInUid}).`
                    : `You are currently viewing a demo persona while Paymob billing is bound to your signed-in account (${signedInDisplayName || signedInUid}).`}
                </p>
                {onSwitchToSignedInCustomer && (
                  <button
                    type="button"
                    data-testid="wallet-switch-to-signed-in"
                    onClick={onSwitchToSignedInCustomer}
                    className="min-h-[32px] px-3 py-1 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-md"
                  >
                    {isAr ? 'الانتقال إلى محفظة حسابي الحقيقي' : 'Switch to My Real Account Wallet'}
                  </button>
                )}
              </div>
            )}

            {paymentRail === 'PAYMOB_SANDBOX' && paymobConfig && !paymobConfig.configured && (
              <p className="text-xs text-[#B45309] bg-amber-50/80 border border-amber-200 rounded-lg px-3 py-2">
                {isAr
                  ? isLiveMode
                    ? 'لم يتم ضبط مفاتيح Paymob المباشرة في أسرار الخادم بعد. أضف PAYMOB_SECRET_KEY و PAYMOB_PUBLIC_KEY و PAYMOB_HMAC_SECRET و PAYMOB_INTEGRATION_ID لتفعيل الدفع المباشر، أو استخدم الشحن المحلي.'
                    : 'لم يتم ضبط مفاتيح Paymob التجريبية في أسرار الخادم بعد. أضف PAYMOB_SECRET_KEY و PAYMOB_PUBLIC_KEY و PAYMOB_HMAC_SECRET و PAYMOB_INTEGRATION_ID لتفعيل الدفع التجريبي، أو استخدم الشحن المحلي.'
                  : isLiveMode
                  ? 'Paymob Live credentials are not set in server secrets yet. Configure PAYMOB_SECRET_KEY, PAYMOB_PUBLIC_KEY, PAYMOB_HMAC_SECRET, and PAYMOB_INTEGRATION_ID, or switch to Local Demo Top-Up.'
                  : 'Paymob Sandbox credentials are not set in server secrets yet. Configure PAYMOB_SECRET_KEY, PAYMOB_PUBLIC_KEY, PAYMOB_HMAC_SECRET, and PAYMOB_INTEGRATION_ID, or switch to Local Demo Top-Up.'}
              </p>
            )}

            {formError && (
              <p className="text-xs text-[#B91C1C]" role="alert">
                {formError}
              </p>
            )}

            {paymobNotice && (
              <p className="text-xs text-[#0F766E]" role="status">
                {paymobNotice}
              </p>
            )}

            {accountStatus !== 'ACTIVE' && (
              <p className="text-xs text-[#B91C1C]">
                {isAr
                  ? 'الشحن غير متاح أثناء تعليق الحساب.'
                  : 'Top-up initiation is disabled while this account is suspended.'}
              </p>
            )}

            <button
              type="submit"
              data-testid="wallet-topup-submit"
              disabled={
                accountStatus !== 'ACTIVE' ||
                paymobBusy ||
                (paymentRail === 'PAYMOB_SANDBOX' && isViewingDemoPersonaWhileSignedIn)
              }
              className="w-full min-h-[42px] py-2.5 px-4 text-sm font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
            >
              {paymobBusy
                ? isAr
                  ? 'جاري تجهيز صفحة Paymob...'
                  : 'Preparing Paymob Checkout...'
                : paymentRail === 'PAYMOB_SANDBOX'
                ? isLiveMode
                  ? isAr
                    ? 'المتابعة للدفع عبر Paymob'
                    : 'Proceed to Paymob Checkout'
                  : isAr
                  ? 'المتابعة للدفع عبر Paymob (تجريبي)'
                  : 'Proceed to Paymob Checkout (Sandbox)'
                : isAr
                ? 'تأكيد الشحن المحلي'
                : 'Confirm Local Top-Up'}
            </button>
          </form>

          {/* Active Paymob Unified Checkout Card */}
          {activeCheckout && (
            <div
              data-testid="paymob-active-checkout"
              className="pt-3 border-t border-stone-200 space-y-2.5"
            >
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-[#14171A]">
                  {isAr ? 'طلب دفع Paymob جاهز' : 'Paymob Checkout Ready'}
                </span>
                <span className={`font-semibold ${paymobStatusColor(activeCheckout.status)}`}>
                  {labelPaymobStatus(activeCheckout.status, locale)}
                </span>
              </div>
              <div className="text-xs text-stone-500 flex items-center justify-between gap-2 font-mono-num">
                <span className="truncate">{activeCheckout.paymentId}</span>
                <span className="font-semibold text-[#14171A] shrink-0">
                  {formatEgp(activeCheckout.amountEgp, locale)}
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                {activeCheckout.status === 'PENDING' && (
                  <a
                    href={activeCheckout.checkoutUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="paymob-checkout-link"
                    className="flex-1 min-h-[38px] px-3 py-2 text-xs font-semibold text-white bg-[#14171A] hover:bg-stone-800 rounded-lg inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
                  >
                    <span>{isAr ? 'فتح صفحة الدفع الآمنة' : 'Open Paymob Checkout'}</span>
                    <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                  </a>
                )}
                <button
                  type="button"
                  disabled={verifyingId === activeCheckout.paymentId}
                  onClick={() => void handleVerifyPayment(activeCheckout.paymentId)}
                  className="min-h-[38px] px-3 py-2 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-lg inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-50"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 shrink-0 ${
                      verifyingId === activeCheckout.paymentId ? 'animate-spin' : ''
                    }`}
                  />
                  <span>{isAr ? 'التحقق من الحالة' : 'Verify Status'}</span>
                </button>
              </div>
            </div>
          )}

          {/* Recent Paymob Attempts */}
          {paymobTransactions.length > 0 && (
            <div className="pt-3 border-t border-stone-200 space-y-2">
              <h3 className="text-xs font-semibold text-stone-600">
                {isAr ? 'آخر معاملات Paymob' : 'Recent Paymob Transactions'}
              </h3>
              <div className="divide-y divide-stone-100 max-h-40 overflow-y-auto">
                {paymobTransactions.slice(0, 5).map((tx) => (
                  <div
                    key={tx.id}
                    className="py-2 flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-mono-num text-[#14171A] font-medium truncate">
                        {formatEgp(tx.amountEgp, locale)} · {tx.id}
                      </p>
                      <p className="text-[11px] text-stone-500">
                        {formatDateTime(tx.createdAt, locale)}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className={`font-semibold ${paymobStatusColor(tx.status)}`}>
                        {labelPaymobStatus(tx.status, locale)}
                      </span>
                      {tx.status === 'PENDING' && (
                        <button
                          type="button"
                          disabled={verifyingId === tx.id}
                          onClick={() => void handleVerifyPayment(tx.id)}
                          className="px-2 py-1 text-[11px] font-semibold text-[#0F766E] border border-teal-200 hover:bg-teal-50 rounded-md"
                        >
                          {isAr ? 'تحقق' : 'Check'}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>

        <section className="lg:col-span-7 bg-white border border-stone-200 rounded-xl p-5 space-y-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h2 className="text-base font-bold text-[#14171A]">
                {isAr ? 'هدايا الطلبات المجانية المؤقتة' : 'Temporary Free-Match Gift Credits'}
              </h2>
              <p className="text-xs text-stone-500 mt-0.5">
                {isAr
                  ? 'رصيد مجاني مؤقت منفصل عن رصيد محفظتك النقدي ويُستخدم تلقائياً لتغطية رسوم المطابقة خلال فترة صلاحيته.'
                  : 'Temporary free-match credits separate from your cash wallet balance; applied automatically during their active validity window.'}
              </p>
            </div>
            <span className="text-xs text-stone-500 font-mono-num shrink-0">
              {userCredits.length}
            </span>
          </div>

          {userCredits.length === 0 ? (
            <p className="text-sm text-stone-500 py-6 text-center">
              {isAr
                ? 'لا توجد هدايا طلبات مجانية مضافة لهذا الحساب حالياً.'
                : 'No temporary free-match gift credits are assigned to this account yet.'}
            </p>
          ) : (
            <div className="divide-y divide-stone-100 max-h-72 overflow-y-auto">
              {visibleCredits.map((credit) => (
                <div
                  key={credit.id}
                  data-testid={`promo-credit-${credit.id}`}
                  className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-[#14171A]">
                      {isAr ? credit.titleAr : credit.titleEn}
                    </p>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
                      <span className="font-semibold text-[#0F766E]">
                        {credit.targetRole === 'CUSTOMER'
                          ? isAr
                            ? 'طلب مجاني للعميل'
                            : 'Customer Free Request'
                          : isAr
                          ? 'استقبال مجاني لمقدم الخدمة'
                          : 'Provider Free Acceptance'}
                      </span>
                      {credit.validFrom && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>
                            {isAr ? 'يبدأ' : 'Starts'} {formatDateTime(credit.validFrom, locale)}
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>
                        {isAr ? 'ينتهي' : 'Ends'} {formatDateTime(credit.expiresAt, locale)}
                      </span>
                    </div>
                    {credit.note && (
                      <p className="text-xs text-stone-600">{credit.note}</p>
                    )}
                    {credit.status === 'ACTIVE' && credit.earmarkedJobId && (
                      <p className="text-[11px] font-medium text-[#B45309]">
                        {isAr
                          ? 'محجوز حالياً لطلب مفتوح'
                          : 'Currently earmarked for an open request'}
                      </p>
                    )}
                  </div>
                  <span
                    className={`text-xs font-semibold whitespace-nowrap ${statusColorClass(
                      credit.status
                    )}`}
                  >
                    {labelPromoStatus(credit.status, locale)}
                  </span>
                </div>
              ))}
              {userCredits.length > visibleCredits.length && (
                <div className="pt-2.5 flex justify-center">
                  <button
                    type="button"
                    data-testid="wallet-credits-load-more"
                    onClick={() => setCreditPageSize((n) => n + 25)}
                    className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
                  >
                    {isAr
                      ? `عرض المزيد (${visibleCredits.length} / ${userCredits.length})`
                      : `Load More (${visibleCredits.length} / ${userCredits.length})`}
                  </button>
                </div>
              )}
            </div>
          )}

          {userReservations.length > 0 && (
            <div className="pt-4 border-t border-stone-200 space-y-2">
              <h3 className="text-xs font-semibold text-stone-600">
                {isAr ? 'حجوزات رسوم الطلبات' : 'Job Fee Reservations'}
              </h3>
              <div className="divide-y divide-stone-100">
                {userReservations.slice(0, 5).map((res) => (
                  <div
                    key={res.id}
                    className="py-2 flex flex-wrap items-center justify-between text-xs gap-2"
                  >
                    <div className="text-stone-600 truncate">
                      <span className="font-mono-num">{res.jobId}</span>
                      <span className="mx-1.5 text-stone-400">·</span>
                      <span>
                        {isAr ? 'الرسوم' : 'Gross'}:{' '}
                        <span className="font-mono-num">
                          {formatEgp(res.grossFeeEgp, locale)}
                        </span>
                      </span>
                      {res.promotionCoverageEgp > 0 && (
                        <>
                          <span className="mx-1.5 text-stone-400">·</span>
                          <span className="text-[#15803D]">
                            {isAr ? 'تغطية' : 'Promo'}:{' '}
                            {formatEgp(res.promotionCoverageEgp, locale)}
                          </span>
                        </>
                      )}
                    </div>
                    <div className="flex items-center gap-3 shrink-0 font-mono-num">
                      <span className="font-semibold text-[#14171A]">
                        {formatEgp(res.reservedAmountEgp, locale)}
                      </span>
                      <span className={`font-semibold ${statusColorClass(res.status)}`}>
                        {labelReservationStatus(res.status, locale)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      </div>

      {/* Append-Only Ledger Table */}
      <section className="bg-white border border-stone-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-stone-200 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? 'دفتر حركات المحفظة (غير قابل للتعديل)' : 'Append-Only Wallet Ledger'}
            </h2>
            <p className="text-xs text-stone-500 mt-0.5">
              {isAr
                ? 'كل قيد مالي يُسجّل بشكل دائم ولا يمكن حذفه أو تعديله'
                : 'Every credit and match deduction is permanently recorded'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 p-1 bg-stone-200/70 rounded-lg max-w-full overflow-x-auto">
              {(['ALL', 'TOP_UP', 'MATCH_FEE', 'PROMOTION_COVERAGE'] as const).map((ft) => (
                <button
                  key={ft}
                  type="button"
                  onClick={() => {
                    setLedgerFilter(ft);
                    setLedgerPageSize(25);
                  }}
                  className={`px-2.5 py-1 text-xs font-semibold rounded-md whitespace-nowrap ${
                    ledgerFilter === ft
                      ? 'bg-white text-[#14171A] shadow-xs'
                      : 'text-stone-600 hover:text-[#14171A]'
                  }`}
                >
                  {ft === 'ALL' ? (isAr ? 'الكل' : 'All') : labelLedgerType(ft, locale)}
                </button>
              ))}
            </div>
            <span className="text-xs text-stone-500 font-mono-num">
              {userLedgers.length} {isAr ? 'قيد' : 'entries'}
            </span>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-stone-200 bg-stone-50/70 text-xs text-stone-500">
                <th className="py-2.5 px-4 text-start font-semibold">
                  {isAr ? 'النوع' : 'Type'}
                </th>
                <th className="py-2.5 px-4 text-start font-semibold">
                  {isAr ? 'البيان' : 'Description'}
                </th>
                <th className="py-2.5 px-4 text-start font-semibold">
                  {isAr ? 'الوقت' : 'Timestamp'}
                </th>
                <th className="py-2.5 px-4 text-end font-semibold">
                  {isAr ? 'المبلغ' : 'Amount'}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100">
              {userLedgers.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-8 text-center text-stone-500 text-sm">
                    {isAr ? 'لا توجد حركات مطابقة للتصفية.' : 'No matching ledger entries.'}
                  </td>
                </tr>
              ) : (
                visibleLedgers.map((entry) => (
                  <tr key={entry.id} className="hover:bg-stone-50/60">
                    <td className="py-2.5 px-4 whitespace-nowrap font-medium text-[#14171A]">
                      {labelLedgerType(entry.entryType, locale)}
                    </td>
                    <td className="py-2.5 px-4 text-stone-600">
                      {isAr ? entry.noteAr : entry.noteEn}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap text-xs text-stone-500 font-mono-num">
                      {formatDateTime(entry.createdAt, locale)}
                    </td>
                    <td
                      className={`py-2.5 px-4 whitespace-nowrap text-end font-semibold font-mono-num ${
                        entry.amountEgp >= 0 ? 'text-[#15803D]' : 'text-[#B91C1C]'
                      }`}
                    >
                      {entry.amountEgp >= 0 ? '+' : ''}
                      {formatEgp(entry.amountEgp, locale)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {userLedgers.length > visibleLedgers.length && (
          <div className="px-5 py-3 border-t border-stone-100 flex justify-center">
            <button
              type="button"
              data-testid="wallet-ledgers-load-more"
              onClick={() => setLedgerPageSize((n) => n + 25)}
              className="min-h-[36px] px-4 py-1.5 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
            >
              {isAr
                ? `عرض المزيد (${visibleLedgers.length} / ${userLedgers.length})`
                : `Load More (${visibleLedgers.length} / ${userLedgers.length})`}
            </button>
          </div>
        )}
      </section>
    </div>
  );
});
WalletPanel.displayName = 'WalletPanel';
