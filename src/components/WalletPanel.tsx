import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  CreditCard,
  ExternalLink,
  Gift,
  History,
  RefreshCw,
  Wallet,
} from 'lucide-react';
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
  formatLedgerDescription,
  type LedgerTechnicalDetail,
} from '../i18n/walletFormatting';
import {
  createPaymobTopUpIntention,
  fetchPaymobConfigStatus,
  fetchPaymobPaymentStatus,
  fetchUserPaymobTransactions,
  type ClientPaymobConfig,
  type ClientPaymobStatus,
  type ClientPaymobTransaction,
} from '../lib/paymobClient';
import { isLatestRequest } from '../lib/batch3AsyncHelpers';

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

type WalletSection = 'main' | 'records';
type RecordsTab = 'ledger' | 'topups' | 'reservations_gifts';

const QUICK_TOPUP_PRESETS_EGP = [5, 10, 20, 50] as const;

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

interface TechnicalDetailsDrawerProps {
  details: LedgerTechnicalDetail[];
  locale: Locale;
  isExpanded: boolean;
  onToggle: () => void;
  copiedKey: string | null;
  onCopy: (key: string, value: string) => void;
  rowKey: string;
}

const TechnicalDetailsToggle: React.FC<{
  isExpanded: boolean;
  onToggle: () => void;
  locale: Locale;
  testId?: string;
}> = ({ isExpanded, onToggle, locale, testId }) => {
  const isAr = locale === 'ar';
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onToggle}
      aria-expanded={isExpanded}
      className="min-h-[28px] px-2 py-1 text-[11px] font-medium text-stone-600 hover:text-[#14171A] bg-stone-100 hover:bg-stone-200/70 border border-stone-200 rounded-md inline-flex items-center gap-1 whitespace-nowrap"
    >
      <span>{isAr ? 'تفاصيل' : 'Details'}</span>
      {isExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
    </button>
  );
};

const TechnicalDetailsBox: React.FC<Omit<TechnicalDetailsDrawerProps, 'isExpanded' | 'onToggle'>> = ({
  details,
  locale,
  copiedKey,
  onCopy,
  rowKey,
}) => {
  const isAr = locale === 'ar';
  if (details.length === 0) return null;
  return (
    <div
      data-testid={`details-box-${rowKey}`}
      className="mt-2 p-2.5 bg-stone-50 border border-stone-200 rounded-lg space-y-1.5 text-[11px]"
    >
      {details.map((d, idx) => {
        const copyId = `${rowKey}:${idx}`;
        const isCopied = copiedKey === copyId;
        return (
          <div
            key={copyId}
            className="flex flex-wrap items-center justify-between gap-2 text-stone-600"
          >
            <span className="font-medium text-stone-500">
              {isAr ? d.labelAr : d.labelEn}:
            </span>
            <div className="flex items-center gap-1.5 min-w-0 max-w-full">
              <code
                dir="ltr"
                className="font-mono-num text-[#14171A] break-all bg-white px-1.5 py-0.5 rounded border border-stone-200"
              >
                {d.value}
              </code>
              {d.copyable && (
                <button
                  type="button"
                  onClick={() => onCopy(copyId, d.value)}
                  aria-label={isAr ? 'نسخ المعرف' : 'Copy reference'}
                  className="p-1 text-stone-500 hover:text-[#0F766E] rounded hover:bg-white shrink-0"
                >
                  {isCopied ? (
                    <Check className="w-3 h-3 text-[#15803D]" />
                  ) : (
                    <Copy className="w-3 h-3" />
                  )}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
};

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

  const [walletSection, setWalletSection] = useState<WalletSection>('main');
  const [recordsTab, setRecordsTab] = useState<RecordsTab>('ledger');
  const [expandedDetailKeys, setExpandedDetailKeys] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [amountInput, setAmountInput] = useState<string>('20');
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

  const toggleDetailKey = useCallback((key: string) => {
    setExpandedDetailKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleCopy = useCallback((key: string, value: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value).catch(() => {});
    }
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr));
    }, 1500);
  }, []);

  const isMountedRef = useRef(true);
  const paymobTxSeqRef = useRef(0);
  const paymobConfigSeqRef = useRef(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      paymobTxSeqRef.current += 1;
      paymobConfigSeqRef.current += 1;
    };
  }, []);

  const refreshPaymobTransactions = useCallback(async () => {
    const reqSeq = ++paymobTxSeqRef.current;
    try {
      const txs = await fetchUserPaymobTransactions(userId);
      if (!isLatestRequest(paymobTxSeqRef.current, reqSeq, !isMountedRef.current)) return;
      setPaymobTransactions(txs);
    } catch {
      if (!isLatestRequest(paymobTxSeqRef.current, reqSeq, !isMountedRef.current)) return;
    }
  }, [userId]);

  useEffect(() => {
    if (isCloudSession) {
      setPaymentRail('PAYMOB_SANDBOX');
    }
  }, [isCloudSession]);

  useEffect(() => {
    let cancelled = false;
    const cfgSeq = ++paymobConfigSeqRef.current;
    setLedgerPageSize(25);
    setCreditPageSize(25);
    setActiveCheckout(null);
    setPaymobNotice(null);
    setFormError(null);
    setExpandedDetailKeys({});
    setPaymobTransactions([]);
    void fetchPaymobConfigStatus()
      .then((cfg) => {
        if (!isLatestRequest(paymobConfigSeqRef.current, cfgSeq, cancelled || !isMountedRef.current)) {
          return;
        }
        if (cfg) setPaymobConfig(cfg);
      })
      .catch(() => {
        if (!isLatestRequest(paymobConfigSeqRef.current, cfgSeq, cancelled || !isMountedRef.current)) {
          return;
        }
      });
    void refreshPaymobTransactions();
    return () => {
      cancelled = true;
      paymobConfigSeqRef.current += 1;
      paymobTxSeqRef.current += 1;
    };
  }, [userId, refreshPaymobTransactions]);

  const effectiveNowMs = nowMs ?? Date.now();
  const minuteBucketMs = Math.floor(effectiveNowMs / 60_000) * 60_000;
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
  const displayedReservedEgp =
    isViewingSignedInCloudWallet && cloudWalletBalance
      ? cloudWalletBalance.reservedBalance
      : summary.reservedBalanceEgp;

  const effectiveMinTopUpEgp =
    paymentRail === 'PAYMOB_SANDBOX' && typeof paymobConfig?.minTopUpEgp === 'number'
      ? paymobConfig.minTopUpEgp
      : state.settings.minTopUpEgp;
  const effectiveMaxTopUpEgp =
    paymentRail === 'PAYMOB_SANDBOX' && typeof paymobConfig?.maxTopUpEgp === 'number'
      ? paymobConfig.maxTopUpEgp
      : 50000;

  useEffect(() => {
    setAmountInput((prev) => {
      const parsed = Number(prev);
      if (!Number.isFinite(parsed) || parsed < effectiveMinTopUpEgp) {
        return String(effectiveMinTopUpEgp);
      }
      if (parsed > effectiveMaxTopUpEgp) {
        return String(effectiveMaxTopUpEgp);
      }
      return prev;
    });
  }, [effectiveMinTopUpEgp, effectiveMaxTopUpEgp]);

  const eligibleTopUpPresets = useMemo(
    () =>
      QUICK_TOPUP_PRESETS_EGP.filter(
        (preset) => preset >= effectiveMinTopUpEgp && preset <= effectiveMaxTopUpEgp
      ),
    [effectiveMinTopUpEgp, effectiveMaxTopUpEgp]
  );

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
  const activePromoCredits = useMemo(() => {
    const currentMs = Date.parse(nowIso);
    return userCredits.filter((c) => {
      if (c.status !== 'ACTIVE' || c.discountType !== 'FREE_MATCH') return false;
      if (c.validFrom && !(Date.parse(c.validFrom) <= currentMs)) return false;
      return Date.parse(c.expiresAt) > currentMs;
    });
  }, [userCredits, nowIso]);

  const visibleCredits = useMemo(
    () => userCredits.slice(0, creditPageSize),
    [userCredits, creditPageSize]
  );

  const pendingPaymobTxs = useMemo(
    () => paymobTransactions.filter((tx) => tx.status === 'PENDING'),
    [paymobTransactions]
  );

  const jobsById = useMemo(
    () => new Map(state.jobs.map((j) => [j.id, j])),
    [state.jobs]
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
            ? 'المعاملة لا تزال قيد الانتظار — أتمم الدفع عبر صفحة Paymob ثم تحقق مجدداً.'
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
    if (!Number.isFinite(parsed) || parsed < effectiveMinTopUpEgp) {
      setFormError(
        isAr
          ? `الحد الأدنى للشحن هو ${effectiveMinTopUpEgp} ج.م.`
          : `Minimum top-up is ${effectiveMinTopUpEgp} EGP.`
      );
      return;
    }
    if (parsed > effectiveMaxTopUpEgp) {
      setFormError(
        isAr
          ? `الحد الأقصى للعملية الواحدة هو ${effectiveMaxTopUpEgp.toLocaleString('en-EG')} ج.م.`
          : `Maximum single top-up is ${effectiveMaxTopUpEgp.toLocaleString('en-EG')} EGP.`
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
    <div className="space-y-5">
      {/* Sub-navigation between Main Wallet View & Records View */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label={isAr ? 'أقسام المحفظة' : 'Wallet sections'}
          className="inline-flex items-center gap-1 p-1 bg-stone-200/70 rounded-lg max-w-full"
        >
          <button
            type="button"
            role="tab"
            aria-selected={walletSection === 'main'}
            data-testid="wallet-tab-main"
            onClick={() => setWalletSection('main')}
            className={`min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-md inline-flex items-center gap-1.5 whitespace-nowrap ${
              walletSection === 'main'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            <Wallet className="w-3.5 h-3.5 shrink-0" />
            <span>{isAr ? 'المحفظة والشحن' : 'Wallet & Top-Up'}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={walletSection === 'records'}
            data-testid="wallet-tab-records"
            onClick={() => setWalletSection('records')}
            className={`min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-md inline-flex items-center gap-1.5 whitespace-nowrap ${
              walletSection === 'records'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            <History className="w-3.5 h-3.5 shrink-0" />
            <span>{isAr ? 'سجل المعاملات' : 'Records'}</span>
            {pendingPaymobTxs.length > 0 && (
              <span className="px-1.5 py-0.5 text-[10px] font-mono-num font-bold bg-amber-100 text-[#B45309] rounded">
                {pendingPaymobTxs.length}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* MAIN VIEW: Wallet & Top-Up */}
      {walletSection === 'main' && (
        <div className="space-y-5">
          {/* Clean Balance Header (Reserved Balance shown ONLY when > 0) */}
          <div
            className={`bg-white border border-stone-200 rounded-xl grid grid-cols-1 ${
              displayedReservedEgp > 0
                ? 'sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x rtl:sm:divide-x-reverse divide-stone-200'
                : ''
            }`}
          >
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
                  ? 'جاهز لحجز وقبول الطلبات فوراً'
                  : 'Ready for job reservations and match fees'}
              </p>
            </div>

            {displayedReservedEgp > 0 && (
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
                    ? `${summary.activeReservationsCount} حجز نشط لطلبات مفتوحة`
                    : `${summary.activeReservationsCount} active hold(s) for open requests`}
                </p>
              </div>
            )}
          </div>

          {/* Pending Payment Inline Notice (shown only when PENDING Paymob transactions exist) */}
          {pendingPaymobTxs.length > 0 && (
            <div
              role="status"
              data-testid="wallet-pending-payments-notice"
              className="bg-amber-50/80 border border-amber-200 rounded-xl p-4 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Clock className="w-4 h-4 text-[#B45309] shrink-0" />
                  <p className="text-xs font-bold text-[#14171A]">
                    {isAr
                      ? pendingPaymobTxs.length === 1
                        ? 'لديك عملية شحن قيد الانتظار'
                        : `لديك ${pendingPaymobTxs.length} عمليات شحن قيد الانتظار`
                      : pendingPaymobTxs.length === 1
                      ? 'You have a pending top-up payment'
                      : `You have ${pendingPaymobTxs.length} pending top-up payments`}
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="wallet-jump-topup-history"
                  onClick={() => {
                    setWalletSection('records');
                    setRecordsTab('topups');
                  }}
                  className="text-xs font-semibold text-[#0F766E] hover:underline whitespace-nowrap"
                >
                  {isAr ? 'عرض سجل الشحن' : 'View Top-Up History'}
                </button>
              </div>

              <div className="divide-y divide-amber-200/70 bg-white/80 border border-amber-200/70 rounded-lg px-3">
                {pendingPaymobTxs.map((tx) => {
                  const rowKey = `pending_${tx.id}`;
                  const isExpanded = Boolean(expandedDetailKeys[rowKey]);
                  return (
                    <div key={tx.id} data-testid={`pending-tx-row-${tx.id}`} className="py-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="font-mono-num font-bold text-[#14171A]">
                              {formatEgp(tx.amountEgp, locale)}
                            </span>
                            <span className="text-stone-400" aria-hidden="true">·</span>
                            <span className="font-semibold text-[#B45309]">
                              {labelPaymobStatus(tx.status, locale)}
                            </span>
                          </div>
                          <p className="text-[11px] text-stone-500 font-mono-num">
                            {formatDateTime(tx.createdAt, locale)}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <TechnicalDetailsToggle
                            isExpanded={isExpanded}
                            onToggle={() => toggleDetailKey(rowKey)}
                            locale={locale}
                            testId={`pending-details-toggle-${tx.id}`}
                          />
                          <button
                            type="button"
                            data-testid={`pending-verify-${tx.id}`}
                            disabled={verifyingId === tx.id}
                            onClick={() => void handleVerifyPayment(tx.id)}
                            className="min-h-[32px] px-3 py-1 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-md inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
                          >
                            <RefreshCw
                              className={`w-3.5 h-3.5 shrink-0 ${
                                verifyingId === tx.id ? 'animate-spin' : ''
                              }`}
                            />
                            <span>{isAr ? 'تحقق' : 'Verify'}</span>
                          </button>
                        </div>
                      </div>
                      {isExpanded && (
                        <TechnicalDetailsBox
                          rowKey={rowKey}
                          locale={locale}
                          copiedKey={copiedKey}
                          onCopy={handleCopy}
                          details={[
                            {
                              labelAr: 'مرجع العملية',
                              labelEn: 'Payment Ref',
                              value: tx.id,
                              copyable: true,
                            },
                            ...(tx.paymobTransactionId
                              ? [
                                  {
                                    labelAr: 'رقم معاملة Paymob',
                                    labelEn: 'Paymob Tx ID',
                                    value: tx.paymobTransactionId,
                                    copyable: true,
                                  },
                                ]
                              : []),
                          ]}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Top-Up Card + Active Promo Gifts */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            <section className="lg:col-span-6 bg-white border border-stone-200 rounded-xl p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold text-[#14171A]">
                    {isAr ? 'شحن المحفظة' : 'Wallet Top-Up'}
                  </h2>
                  <p className="text-xs text-stone-500 mt-1 leading-relaxed">
                    {paymentRail === 'PAYMOB_SANDBOX'
                      ? isAr
                        ? `يُضاف الرصيد تلقائياً فور تأكيد الدفع. (الحد الأدنى ${effectiveMinTopUpEgp} ج.م)`
                        : `Balance is credited automatically once payment is confirmed. (min ${effectiveMinTopUpEgp} EGP)`
                      : isAr
                      ? `شحن محلي تجريبي لاختبار تدفق الطلبات (الحد الأدنى ${effectiveMinTopUpEgp} ج.م).`
                      : `Local simulated top-up for offline workflow testing (min ${effectiveMinTopUpEgp} EGP).`}
                  </p>
                </div>
                {paymentRail === 'PAYMOB_SANDBOX' && !isLiveMode && (
                  <span
                    data-testid="wallet-sandbox-badge"
                    className="px-2 py-1 text-[11px] font-semibold text-[#B45309] bg-amber-50 border border-amber-200 rounded-md whitespace-nowrap shrink-0"
                  >
                    {isAr ? 'وضع تجريبي (Sandbox)' : 'Sandbox Mode'}
                  </span>
                )}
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
                          ? 'Paymob'
                          : 'Paymob'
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

              <form noValidate onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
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
                    min={effectiveMinTopUpEgp}
                    max={effectiveMaxTopUpEgp}
                    step="5"
                    value={amountInput}
                    onChange={(e) => setAmountInput(e.target.value)}
                    disabled={accountStatus !== 'ACTIVE' || paymobBusy}
                    className="w-full min-h-[40px] px-3 py-2 text-sm font-mono-num bg-white border border-stone-300 rounded-lg disabled:bg-stone-100 disabled:text-stone-400"
                  />
                </div>

                {eligibleTopUpPresets.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {eligibleTopUpPresets.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        data-testid={`topup-preset-${preset}`}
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
                )}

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
                        ? 'بوابة الدفع الإلكتروني قيد التهيئة على الخادم حالياً.'
                        : 'بوابة الدفع التجريبية قيد التهيئة على الخادم حالياً، ويمكنك تجربة الشحن المحلي.'
                      : isLiveMode
                      ? 'Online payment gateway configuration is not complete on the server yet.'
                      : 'Sandbox payment gateway credentials are not configured on the server yet; you can use Local Demo Top-Up.'}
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
                      ? 'جاري تجهيز صفحة الدفع...'
                      : 'Preparing Checkout...'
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
                  <div className="flex items-center justify-between text-xs gap-2">
                    <span className="font-semibold text-[#14171A]">
                      {isAr ? 'طلب الدفع جاهز' : 'Paymob Checkout Ready'}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="font-mono-num font-bold text-[#14171A]">
                        {formatEgp(activeCheckout.amountEgp, locale)}
                      </span>
                      <span className={`font-semibold ${paymobStatusColor(activeCheckout.status)}`}>
                        {labelPaymobStatus(activeCheckout.status, locale)}
                      </span>
                    </div>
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
                    <TechnicalDetailsToggle
                      isExpanded={Boolean(expandedDetailKeys[`active_${activeCheckout.paymentId}`])}
                      onToggle={() => toggleDetailKey(`active_${activeCheckout.paymentId}`)}
                      locale={locale}
                    />
                  </div>
                  {expandedDetailKeys[`active_${activeCheckout.paymentId}`] && (
                    <TechnicalDetailsBox
                      rowKey={`active_${activeCheckout.paymentId}`}
                      locale={locale}
                      copiedKey={copiedKey}
                      onCopy={handleCopy}
                      details={[
                        {
                          labelAr: 'مرجع الدفع',
                          labelEn: 'Payment Ref',
                          value: activeCheckout.paymentId,
                          copyable: true,
                        },
                      ]}
                    />
                  )}
                </div>
              )}
            </section>

            {/* Active Unused & Unexpired Promo Gifts Only */}
            <section className="lg:col-span-6 bg-white border border-stone-200 rounded-xl p-5 space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2.5">
                  <Gift className="w-4 h-4 text-[#0F766E] shrink-0 mt-0.5" />
                  <div>
                    <h2 className="text-base font-bold text-[#14171A]">
                      {isAr ? 'الهدايا النشطة المتاحة' : 'Active Free-Match Gifts'}
                    </h2>
                    <p className="text-xs text-stone-500 mt-0.5">
                      {isAr
                        ? 'تُستخدم تلقائياً لتغطية رسوم المطابقة خلال فترة صلاحيتها.'
                        : 'Applied automatically to cover match fees while active.'}
                    </p>
                  </div>
                </div>
                <span className="text-xs text-stone-500 font-mono-num shrink-0">
                  {activePromoCredits.length}
                </span>
              </div>

              {activePromoCredits.length === 0 ? (
                <div className="py-6 text-center space-y-2">
                  <p className="text-sm text-stone-500">
                    {isAr
                      ? 'لا توجد هدايا نشطة متاحة حالياً.'
                      : 'No active free-match gifts available right now.'}
                  </p>
                  {userCredits.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setWalletSection('records');
                        setRecordsTab('reservations_gifts');
                      }}
                      className="text-xs font-semibold text-[#0F766E] hover:underline"
                    >
                      {isAr ? 'عرض سجل الهدايا السابقة' : 'View past gifts in Records'}
                    </button>
                  )}
                </div>
              ) : (
                <div className="divide-y divide-stone-100">
                  {activePromoCredits.map((credit) => {
                    const rowKey = `main_gift_${credit.id}`;
                    const isExpanded = Boolean(expandedDetailKeys[rowKey]);
                    const earmarkedJob = credit.earmarkedJobId
                      ? jobsById.get(credit.earmarkedJobId)
                      : undefined;
                    return (
                      <div
                        key={credit.id}
                        data-testid={`promo-credit-${credit.id}`}
                        className="py-3 space-y-1.5"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="space-y-1 min-w-0">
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
                              <span aria-hidden="true">·</span>
                              <span>
                                {isAr ? 'صالح حتى' : 'Valid until'}{' '}
                                {formatDateTime(credit.expiresAt, locale)}
                              </span>
                            </div>
                            {credit.note && (
                              <p className="text-xs text-stone-600">{credit.note}</p>
                            )}
                            {credit.earmarkedJobId && (
                              <p className="text-[11px] font-medium text-[#B45309]">
                                {earmarkedJob
                                  ? isAr
                                    ? `مخصصة حالياً للطلب: ${earmarkedJob.title}`
                                    : `Earmarked for request: ${earmarkedJob.title}`
                                  : isAr
                                  ? 'محجوزة حالياً لطلب مفتوح'
                                  : 'Currently earmarked for an open request'}
                              </p>
                            )}
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span
                              className={`text-xs font-semibold whitespace-nowrap ${statusColorClass(
                                credit.status
                              )}`}
                            >
                              {labelPromoStatus(credit.status, locale)}
                            </span>
                            <TechnicalDetailsToggle
                              isExpanded={isExpanded}
                              onToggle={() => toggleDetailKey(rowKey)}
                              locale={locale}
                            />
                          </div>
                        </div>
                        {isExpanded && (
                          <TechnicalDetailsBox
                            rowKey={rowKey}
                            locale={locale}
                            copiedKey={copiedKey}
                            onCopy={handleCopy}
                            details={[
                              {
                                labelAr: 'رقم الهدية',
                                labelEn: 'Gift ID',
                                value: credit.id,
                                copyable: true,
                              },
                              ...(credit.earmarkedJobId
                                ? [
                                    {
                                      labelAr: 'رقم الطلب المحجوز له',
                                      labelEn: 'Earmarked Request ID',
                                      value: credit.earmarkedJobId,
                                      copyable: true,
                                    },
                                  ]
                                : []),
                            ]}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      {/* RECORDS SUB-VIEW: سجل المعاملات / Records */}
      {walletSection === 'records' && (
        <div className="space-y-4">
          {/* Records 3 Sub-Tabs */}
          <div className="flex flex-wrap items-center gap-1.5 p-1 bg-stone-100 border border-stone-200 rounded-lg w-fit max-w-full overflow-x-auto">
            <button
              type="button"
              data-testid="wallet-records-tab-ledger"
              onClick={() => setRecordsTab('ledger')}
              className={`min-h-[34px] px-3 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap ${
                recordsTab === 'ledger'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-stone-600 hover:text-[#14171A]'
              }`}
            >
              {isAr ? 'حركات الرصيد' : 'Balance Movements'}
            </button>
            <button
              type="button"
              data-testid="wallet-records-tab-topups"
              onClick={() => setRecordsTab('topups')}
              className={`min-h-[34px] px-3 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap inline-flex items-center gap-1.5 ${
                recordsTab === 'topups'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-stone-600 hover:text-[#14171A]'
              }`}
            >
              <span>{isAr ? 'عمليات الشحن' : 'Top-Up History'}</span>
              {pendingPaymobTxs.length > 0 && (
                <span className="px-1.5 py-0.5 text-[10px] font-mono-num font-bold bg-amber-100 text-[#B45309] rounded">
                  {pendingPaymobTxs.length}
                </span>
              )}
            </button>
            <button
              type="button"
              data-testid="wallet-records-tab-reservations-gifts"
              onClick={() => setRecordsTab('reservations_gifts')}
              className={`min-h-[34px] px-3 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap ${
                recordsTab === 'reservations_gifts'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-stone-600 hover:text-[#14171A]'
              }`}
            >
              {isAr ? 'الحجوزات والهدايا' : 'Reservations & Gifts'}
            </button>
          </div>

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

          {/* Sub-Tab 1: Balance Movements (Ledger) */}
          {recordsTab === 'ledger' && (
            <section className="bg-white border border-stone-200 rounded-xl overflow-hidden">
              <div className="px-5 py-4 border-b border-stone-200 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-bold text-[#14171A]">
                    {isAr ? 'حركات الرصيد' : 'Balance Movements'}
                  </h2>
                  <p className="text-xs text-stone-500 mt-0.5">
                    {isAr
                      ? 'سجل مالي دائم غير قابل للتعديل لكل عملية شحن أو خصم أو تغطية'
                      : 'Permanent append-only record of every credit, fee, and promo coverage'}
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

              {userLedgers.length === 0 ? (
                <p className="py-10 text-center text-stone-500 text-sm">
                  {isAr ? 'لا توجد حركات مطابقة للتصفية.' : 'No matching ledger entries.'}
                </p>
              ) : (
                <div className="divide-y divide-stone-100">
                  {visibleLedgers.map((entry) => {
                    const formatted = formatLedgerDescription(entry, {
                      locale,
                      jobs: state.jobs,
                      categories: state.categories,
                    });
                    const rowKey = `ledger_${entry.id}`;
                    const isExpanded = Boolean(expandedDetailKeys[rowKey]);
                    return (
                      <div
                        key={entry.id}
                        data-testid={`ledger-row-${entry.id}`}
                        className="px-4 sm:px-5 py-3.5 hover:bg-stone-50/60"
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-xs font-semibold px-2 py-0.5 bg-stone-100 text-[#14171A] rounded-md whitespace-nowrap">
                                {labelLedgerType(entry.entryType, locale)}
                              </span>
                              <span className="text-xs text-stone-500 font-mono-num">
                                {formatDateTime(entry.createdAt, locale)}
                              </span>
                            </div>
                            <p className="text-sm font-medium text-[#14171A] leading-snug">
                              {formatted.title}
                            </p>
                            {formatted.subtitle && (
                              <p className="text-xs text-stone-500">{formatted.subtitle}</p>
                            )}
                          </div>
                          <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                            <span
                              className={`text-sm font-bold font-mono-num whitespace-nowrap ${
                                entry.amountEgp >= 0 ? 'text-[#15803D]' : 'text-[#B91C1C]'
                              }`}
                            >
                              {entry.amountEgp >= 0 ? '+' : ''}
                              {formatEgp(entry.amountEgp, locale)}
                            </span>
                            {formatted.details.length > 0 && (
                              <TechnicalDetailsToggle
                                isExpanded={isExpanded}
                                onToggle={() => toggleDetailKey(rowKey)}
                                locale={locale}
                                testId={`ledger-details-toggle-${entry.id}`}
                              />
                            )}
                          </div>
                        </div>
                        {isExpanded && (
                          <TechnicalDetailsBox
                            rowKey={rowKey}
                            locale={locale}
                            copiedKey={copiedKey}
                            onCopy={handleCopy}
                            details={formatted.details}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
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
          )}

          {/* Sub-Tab 2: Top-Up History */}
          {recordsTab === 'topups' && (
            <section className="bg-white border border-stone-200 rounded-xl overflow-hidden">
              <div className="px-5 py-4 border-b border-stone-200 flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-bold text-[#14171A]">
                    {isAr ? 'سجل عمليات الشحن' : 'Top-Up History'}
                  </h2>
                  <p className="text-xs text-stone-500 mt-0.5">
                    {isAr
                      ? 'محاولات الشحن عبر Paymob وحالتها الحالية'
                      : 'Paymob top-up attempts and current settlement status'}
                  </p>
                </div>
                <span className="text-xs text-stone-500 font-mono-num">
                  {paymobTransactions.length}
                </span>
              </div>

              {paymobTransactions.length === 0 ? (
                <p className="py-10 text-center text-sm text-stone-500">
                  {isAr ? 'لا توجد عمليات شحن عبر Paymob بعد.' : 'No Paymob top-up attempts yet.'}
                </p>
              ) : (
                <div className="divide-y divide-stone-100">
                  {paymobTransactions.map((tx) => {
                    const rowKey = `topup_${tx.id}`;
                    const isExpanded = Boolean(expandedDetailKeys[rowKey]);
                    return (
                      <div
                        key={tx.id}
                        data-testid={`topup-history-row-${tx.id}`}
                        className="px-4 sm:px-5 py-3.5 hover:bg-stone-50/60"
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-bold font-mono-num text-[#14171A]">
                                {formatEgp(tx.amountEgp, locale)}
                              </span>
                              <span
                                className={`text-xs font-semibold ${paymobStatusColor(tx.status)}`}
                              >
                                {labelPaymobStatus(tx.status, locale)}
                              </span>
                              {tx.mode === 'SANDBOX' && (
                                <span className="text-[11px] font-medium px-1.5 py-0.5 bg-amber-50 text-[#B45309] border border-amber-200 rounded">
                                  {isAr ? 'تجريبي' : 'Sandbox'}
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-stone-500 font-mono-num">
                              {formatDateTime(tx.createdAt, locale)}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            {tx.status === 'PENDING' && (
                              <button
                                type="button"
                                data-testid={`topup-history-verify-${tx.id}`}
                                disabled={verifyingId === tx.id}
                                onClick={() => void handleVerifyPayment(tx.id)}
                                className="min-h-[32px] px-3 py-1 text-xs font-semibold text-[#0F766E] border border-teal-200 hover:bg-teal-50 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
                              >
                                <RefreshCw
                                  className={`w-3 h-3 shrink-0 ${
                                    verifyingId === tx.id ? 'animate-spin' : ''
                                  }`}
                                />
                                <span>{isAr ? 'تحقق' : 'Verify'}</span>
                              </button>
                            )}
                            <TechnicalDetailsToggle
                              isExpanded={isExpanded}
                              onToggle={() => toggleDetailKey(rowKey)}
                              locale={locale}
                              testId={`topup-details-toggle-${tx.id}`}
                            />
                          </div>
                        </div>

                        {isExpanded && (
                          <TechnicalDetailsBox
                            rowKey={rowKey}
                            locale={locale}
                            copiedKey={copiedKey}
                            onCopy={handleCopy}
                            details={[
                              {
                                labelAr: 'مرجع الدفع',
                                labelEn: 'Payment Ref',
                                value: tx.id,
                                copyable: true,
                              },
                              ...(tx.paymobTransactionId
                                ? [
                                    {
                                      labelAr: 'رقم معاملة Paymob',
                                      labelEn: 'Paymob Tx ID',
                                      value: tx.paymobTransactionId,
                                      copyable: true,
                                    },
                                  ]
                                : []),
                              {
                                labelAr: 'مفتاح منع التكرار',
                                labelEn: 'Idempotency Key',
                                value: tx.idempotencyKey,
                                copyable: true,
                              },
                              ...(tx.failureReason
                                ? [
                                    {
                                      labelAr: 'سبب الفشل',
                                      labelEn: 'Reason',
                                      value: tx.failureReason,
                                    },
                                  ]
                                : []),
                            ]}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* Sub-Tab 3: Reservations & Gifts */}
          {recordsTab === 'reservations_gifts' && (
            <div className="space-y-5">
              {/* Job Fee Reservations */}
              <section className="bg-white border border-stone-200 rounded-xl overflow-hidden">
                <div className="px-5 py-4 border-b border-stone-200 flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-base font-bold text-[#14171A]">
                      {isAr ? 'حجوزات رسوم الطلبات' : 'Job Fee Reservations'}
                    </h2>
                    <p className="text-xs text-stone-500 mt-0.5">
                      {isAr
                        ? 'مبالغ رسوم المطابقة المحجوزة أو المحصّلة أو المفكوكة'
                        : 'Match fee holds across open, matched, and released requests'}
                    </p>
                  </div>
                  <span className="text-xs text-stone-500 font-mono-num">
                    {userReservations.length}
                  </span>
                </div>

                {userReservations.length === 0 ? (
                  <p className="py-8 text-center text-sm text-stone-500">
                    {isAr ? 'لا توجد حجوزات رسوم مسجلة.' : 'No fee reservations recorded.'}
                  </p>
                ) : (
                  <div className="divide-y divide-stone-100">
                    {userReservations.map((res) => {
                      const job = jobsById.get(res.jobId);
                      const rowKey = `resv_${res.id}`;
                      const isExpanded = Boolean(expandedDetailKeys[rowKey]);
                      return (
                        <div key={res.id} className="px-4 sm:px-5 py-3.5 hover:bg-stone-50/60">
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                            <div className="min-w-0 space-y-1">
                              <p className="text-sm font-semibold text-[#14171A] truncate">
                                {job?.title ??
                                  (isAr ? 'حجز رسوم طلب خدمة' : 'Service request fee hold')}
                              </p>
                              <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500">
                                <span>
                                  {isAr ? 'إجمالي الرسوم' : 'Gross'}:{' '}
                                  <span className="font-mono-num">
                                    {formatEgp(res.grossFeeEgp, locale)}
                                  </span>
                                </span>
                                {res.promotionCoverageEgp > 0 && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="text-[#15803D]">
                                      {isAr ? 'تغطية ترويجية' : 'Promo'}:{' '}
                                      <span className="font-mono-num">
                                        {formatEgp(res.promotionCoverageEgp, locale)}
                                      </span>
                                    </span>
                                  </>
                                )}
                                <span aria-hidden="true">·</span>
                                <span className="font-mono-num">
                                  {formatDateTime(res.createdAt, locale)}
                                </span>
                              </div>
                            </div>

                            <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                              <span className="text-sm font-bold font-mono-num text-[#14171A]">
                                {formatEgp(res.reservedAmountEgp, locale)}
                              </span>
                              <span
                                className={`text-xs font-semibold whitespace-nowrap ${statusColorClass(
                                  res.status
                                )}`}
                              >
                                {labelReservationStatus(res.status, locale)}
                              </span>
                              <TechnicalDetailsToggle
                                isExpanded={isExpanded}
                                onToggle={() => toggleDetailKey(rowKey)}
                                locale={locale}
                              />
                            </div>
                          </div>

                          {isExpanded && (
                            <TechnicalDetailsBox
                              rowKey={rowKey}
                              locale={locale}
                              copiedKey={copiedKey}
                              onCopy={handleCopy}
                              details={[
                                {
                                  labelAr: 'رقم الحجز',
                                  labelEn: 'Reservation ID',
                                  value: res.id,
                                  copyable: true,
                                },
                                {
                                  labelAr: 'رقم الطلب',
                                  labelEn: 'Request ID',
                                  value: res.jobId,
                                  copyable: true,
                                },
                                ...(res.promotionCreditId
                                  ? [
                                      {
                                        labelAr: 'رقم الهدية',
                                        labelEn: 'Gift ID',
                                        value: res.promotionCreditId,
                                        copyable: true,
                                      },
                                    ]
                                  : []),
                              ]}
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Past & Active Promo Gifts History */}
              <section className="bg-white border border-stone-200 rounded-xl overflow-hidden">
                <div className="px-5 py-4 border-b border-stone-200 flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-base font-bold text-[#14171A]">
                      {isAr ? 'سجل الهدايا والمكافآت' : 'Promo Gifts History'}
                    </h2>
                    <p className="text-xs text-stone-500 mt-0.5">
                      {isAr
                        ? 'جميع هدايا المطابقات المجانية النشطة والمستخدمة والمنتهية'
                        : 'Active, used, and expired temporary free-match gifts'}
                    </p>
                  </div>
                  <span className="text-xs text-stone-500 font-mono-num">
                    {userCredits.length}
                  </span>
                </div>

                {userCredits.length === 0 ? (
                  <p className="py-8 text-center text-sm text-stone-500">
                    {isAr
                      ? 'لا توجد هدايا مضافة لهذا الحساب.'
                      : 'No free-match gift credits recorded for this account.'}
                  </p>
                ) : (
                  <div className="divide-y divide-stone-100">
                    {visibleCredits.map((credit) => {
                      const rowKey = `rec_gift_${credit.id}`;
                      const isExpanded = Boolean(expandedDetailKeys[rowKey]);
                      return (
                        <div
                          key={credit.id}
                          data-testid={`records-promo-credit-${credit.id}`}
                          className="px-4 sm:px-5 py-3.5 hover:bg-stone-50/60"
                        >
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                            <div className="space-y-1 min-w-0">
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
                                      {isAr ? 'يبدأ' : 'Starts'}{' '}
                                      {formatDateTime(credit.validFrom, locale)}
                                    </span>
                                  </>
                                )}
                                <span aria-hidden="true">·</span>
                                <span>
                                  {isAr ? 'ينتهي' : 'Ends'}{' '}
                                  {formatDateTime(credit.expiresAt, locale)}
                                </span>
                              </div>
                              {credit.note && (
                                <p className="text-xs text-stone-600">{credit.note}</p>
                              )}
                            </div>

                            <div className="flex items-center justify-between sm:justify-end gap-2.5 shrink-0">
                              <span
                                className={`text-xs font-semibold whitespace-nowrap ${statusColorClass(
                                  credit.status
                                )}`}
                              >
                                {labelPromoStatus(credit.status, locale)}
                              </span>
                              <TechnicalDetailsToggle
                                isExpanded={isExpanded}
                                onToggle={() => toggleDetailKey(rowKey)}
                                locale={locale}
                              />
                            </div>
                          </div>

                          {isExpanded && (
                            <TechnicalDetailsBox
                              rowKey={rowKey}
                              locale={locale}
                              copiedKey={copiedKey}
                              onCopy={handleCopy}
                              details={[
                                {
                                  labelAr: 'رقم الهدية',
                                  labelEn: 'Gift ID',
                                  value: credit.id,
                                  copyable: true,
                                },
                                ...(credit.earmarkedJobId
                                  ? [
                                      {
                                        labelAr: 'رقم الطلب المحجوز له',
                                        labelEn: 'Earmarked Request ID',
                                        value: credit.earmarkedJobId,
                                        copyable: true,
                                      },
                                    ]
                                  : []),
                                ...(credit.matchId
                                  ? [
                                      {
                                        labelAr: 'رقم المطابقة المستخدمة',
                                        labelEn: 'Used Match ID',
                                        value: credit.matchId,
                                        copyable: true,
                                      },
                                    ]
                                  : []),
                              ]}
                            />
                          )}
                        </div>
                      );
                    })}
                    {userCredits.length > visibleCredits.length && (
                      <div className="py-3 flex justify-center">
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
              </section>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
WalletPanel.displayName = 'WalletPanel';
