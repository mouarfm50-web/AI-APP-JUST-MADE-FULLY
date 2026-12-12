import React, { useEffect, useMemo, useRef, useState } from 'react';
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

interface WalletPanelProps {
  state: MarketplaceState;
  userId: string;
  accountStatus: AccountStatus;
  locale: Locale;
  nowMs?: number;
  onTopUp: (amountEgp: number, idempotencyKey: string) => void;
}

export const WalletPanel: React.FC<WalletPanelProps> = React.memo(({
  state,
  userId,
  accountStatus,
  locale,
  nowMs,
  onTopUp,
}) => {
  const isAr = locale === 'ar';
  const [amountInput, setAmountInput] = useState<string>('100');
  const [formError, setFormError] = useState<string | null>(null);
  const [ledgerFilter, setLedgerFilter] = useState<'ALL' | LedgerEntryType>('ALL');
  const [ledgerPageSize, setLedgerPageSize] = useState(25);
  const [creditPageSize, setCreditPageSize] = useState(25);
  const lastSubmitMsRef = useRef<number>(0);

  useEffect(() => {
    setLedgerPageSize(25);
    setCreditPageSize(25);
  }, [userId]);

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

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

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
    const idempotencyKey = `topup_${userId}_${now}`;
    onTopUp(parsed, idempotencyKey);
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
            {formatEgp(summary.availableBalanceEgp, locale)}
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
            {formatEgp(summary.bookBalanceEgp, locale)}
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
            {formatEgp(summary.reservedBalanceEgp, locale)}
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
          <div>
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? 'شحن المحفظة التشغيلية' : 'Operational Wallet Top-Up'}
            </h2>
            <p className="text-xs text-stone-500 mt-1 leading-relaxed">
              {isAr
                ? `محاكاة شحن محلي بمفتاح منع التكرار (الحد الأدنى ${state.settings.minTopUpEgp} ج.م). الشحن الحقيقي بـ Paymob يتطلب خادم webhooks معتمد.`
                : `Simulated local top-up with idempotency key (min ${state.settings.minTopUpEgp} EGP). Live Paymob settlement requires a trusted server webhook.`}
            </p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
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
                disabled={accountStatus !== 'ACTIVE'}
                className="w-full min-h-[40px] px-3 py-2 text-sm font-mono-num bg-white border border-stone-300 rounded-lg disabled:bg-stone-100 disabled:text-stone-400"
              />
            </div>

            <div className="flex flex-wrap gap-2">
              {[50, 100, 200, 500].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={accountStatus !== 'ACTIVE'}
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

            {formError && (
              <p className="text-xs text-[#B91C1C]" role="alert">
                {formError}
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
              disabled={accountStatus !== 'ACTIVE'}
              className="w-full min-h-[42px] py-2.5 px-4 text-sm font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
            >
              {isAr ? 'تأكيد شحن المحفظة' : 'Confirm Wallet Top-Up'}
            </button>
          </form>
        </section>

        <section className="lg:col-span-7 bg-white border border-stone-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? 'الأرصدة الترويجية والمنصية' : 'Platform & Promotion Credits'}
            </h2>
            <span className="text-xs text-stone-500 font-mono-num">
              {userCredits.length}
            </span>
          </div>

          {userCredits.length === 0 ? (
            <p className="text-sm text-stone-500 py-6 text-center">
              {isAr
                ? 'لا توجد أرصدة ترويجية مضافة لهذا الحساب حالياً.'
                : 'No promotion credits are assigned to this account yet.'}
            </p>
          ) : (
            <div className="divide-y divide-stone-100 max-h-72 overflow-y-auto">
              {visibleCredits.map((credit) => (
                <div
                  key={credit.id}
                  data-testid={`promo-credit-${credit.code}`}
                  className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div>
                    <p className="text-sm font-semibold text-[#14171A]">
                      {isAr ? credit.titleAr : credit.titleEn}
                    </p>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-stone-500 mt-0.5">
                      <span className="font-mono-num font-medium text-stone-700">
                        {credit.code}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {credit.discountType === 'FREE_MATCH'
                          ? isAr
                            ? 'تغطية كاملة لرسوم المطابقة'
                            : 'Full match fee coverage'
                          : formatEgp(credit.valueEgp, locale)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {isAr ? 'ينتهي' : 'Expires'} {formatDateTime(credit.expiresAt, locale)}
                      </span>
                    </div>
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
