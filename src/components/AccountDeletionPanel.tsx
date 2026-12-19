import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Clock,
  Lock,
  LogOut,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import type {
  AccountDeletionStatusSnapshot,
  AccountStatus,
  Locale,
} from '../domain/types';
import { formatDateTime, formatEgp, labelAccountStatus } from '../i18n/translations';
import { reauthenticateWithGoogle } from '../lib/firebase';
import {
  cancelAccountDeletionViaServer,
  DELETION_CONFIRMATION_PHRASE_AR,
  DELETION_CONFIRMATION_PHRASE_EN,
  fetchAccountDeletionStatus,
  formatGraceCountdown,
  isConfirmationPhraseValid,
  requestAccountDeletionViaServer,
} from '../lib/accountDeletionClient';
import { isLatestRequest } from '../lib/batch3AsyncHelpers';

interface AccountDeletionPanelProps {
  locale: Locale;
  nowMs: number;
  signedInUser: {
    uid: string;
    email: string;
    displayName: string;
    emailVerified?: boolean;
  } | null;
  accountStatus?: AccountStatus;
  fullPageLock?: boolean;
  forcedDeletedNotice?: boolean;
  onAccountStatusChanged?: () => Promise<void> | void;
  onSignOut?: () => Promise<void> | void;
  onSignInRequested?: () => Promise<void> | void;
}

export const AccountDeletionPanel: React.FC<AccountDeletionPanelProps> = ({
  locale,
  nowMs,
  signedInUser,
  accountStatus,
  fullPageLock = false,
  forcedDeletedNotice = false,
  onAccountStatusChanged,
  onSignOut,
  onSignInRequested,
}) => {
  const isAr = locale === 'ar';

  const [snapshot, setSnapshot] = useState<AccountDeletionStatusSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [persistenceUnavailable, setPersistenceUnavailable] = useState<boolean>(false);

  const [confirmationPhrase, setConfirmationPhrase] = useState<string>('');
  const [acknowledgeForfeiture, setAcknowledgeForfeiture] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const isMountedRef = useRef(true);
  const statusReqSeqRef = useRef(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      statusReqSeqRef.current += 1;
    };
  }, []);

  const fetchAndApplyStatus = useCallback(
    async (isCancelled?: () => boolean) => {
      if (!signedInUser || forcedDeletedNotice) return;
      const reqSeq = ++statusReqSeqRef.current;
      setLoading(true);
      setLoadError(null);
      setPersistenceUnavailable(false);
      try {
        const res = await fetchAccountDeletionStatus();
        if (
          !isLatestRequest(
            statusReqSeqRef.current,
            reqSeq,
            Boolean(isCancelled?.()) || !isMountedRef.current
          )
        ) {
          return;
        }
        if (!res.ok) {
          if (res.persistenceUnavailable) {
            setPersistenceUnavailable(true);
          }
          setLoadError(isAr ? res.messageAr : res.messageEn);
          return;
        }
        setSnapshot(res.data);
      } catch {
        if (
          !isLatestRequest(
            statusReqSeqRef.current,
            reqSeq,
            Boolean(isCancelled?.()) || !isMountedRef.current
          )
        ) {
          return;
        }
        setLoadError(
          isAr
            ? 'تعذر تحميل حالة حذف الحساب. يرجى المحاولة مرة أخرى.'
            : 'Unable to load account deletion status. Please try again.'
        );
      } finally {
        if (
          isLatestRequest(
            statusReqSeqRef.current,
            reqSeq,
            Boolean(isCancelled?.()) || !isMountedRef.current
          )
        ) {
          setLoading(false);
        }
      }
    },
    [signedInUser, forcedDeletedNotice, isAr]
  );

  const loadStatus = useCallback(() => fetchAndApplyStatus(), [fetchAndApplyStatus]);

  useEffect(() => {
    let cancelled = false;
    if (!signedInUser || forcedDeletedNotice) {
      statusReqSeqRef.current += 1;
      setSnapshot(null);
      setLoadError(null);
      setLoading(false);
      return () => {
        cancelled = true;
        statusReqSeqRef.current += 1;
      };
    }
    setSnapshot(null);
    void fetchAndApplyStatus(() => cancelled);
    return () => {
      cancelled = true;
      statusReqSeqRef.current += 1;
    };
  }, [signedInUser?.uid, forcedDeletedNotice, fetchAndApplyStatus]);

  const effectiveStatus: AccountStatus = useMemo(() => {
    if (forcedDeletedNotice) return 'DELETED';
    return snapshot?.accountStatus ?? accountStatus ?? 'ACTIVE';
  }, [forcedDeletedNotice, snapshot?.accountStatus, accountStatus]);

  const liveRemainingMs = useMemo(() => {
    const endsAt = snapshot?.activeRequest?.gracePeriodEndsAt;
    if (endsAt) {
      const parsed = Date.parse(endsAt);
      if (Number.isFinite(parsed)) {
        return Math.max(0, parsed - nowMs);
      }
    }
    return snapshot?.remainingGracePeriodMs ?? null;
  }, [snapshot?.activeRequest?.gracePeriodEndsAt, snapshot?.remainingGracePeriodMs, nowMs]);

  const expectedPhrase = isAr
    ? snapshot?.confirmationPhrases.ar ?? DELETION_CONFIRMATION_PHRASE_AR
    : snapshot?.confirmationPhrases.en ?? DELETION_CONFIRMATION_PHRASE_EN;

  const requiresForfeiture = Boolean(snapshot?.requiresForfeitureAcknowledgment);
  const walletAvailable = snapshot?.wallet.availableBalance ?? 0;
  const walletBook = snapshot?.wallet.bookBalance ?? 0;
  const walletReserved = snapshot?.wallet.reservedBalance ?? 0;
  const hasPositiveBalance = walletBook > 0 || walletAvailable > 0;

  const phraseValid = isConfirmationPhraseValid(confirmationPhrase);
  const canSubmitDeletion =
    Boolean(signedInUser) &&
    Boolean(snapshot?.canRequestDeletion) &&
    phraseValid &&
    (!requiresForfeiture || acknowledgeForfeiture) &&
    !submitting;

  const handleRequestDeletion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!signedInUser) return;
    setActionError(null);
    setActionSuccess(null);

    if (!signedInUser.emailVerified) {
      setActionError(
        isAr
          ? 'يجب توثيق بريدك الإلكتروني أولاً قبل طلب حذف الحساب.'
          : 'You must have a verified email address before requesting account deletion.'
      );
      return;
    }
    if (!phraseValid) {
      setActionError(
        isAr
          ? `يرجى كتابة عبارة التأكيد بدقة: ${DELETION_CONFIRMATION_PHRASE_AR}`
          : `Please type the exact confirmation phrase: ${DELETION_CONFIRMATION_PHRASE_EN}`
      );
      return;
    }
    if (requiresForfeiture && !acknowledgeForfeiture) {
      setActionError(
        isAr
          ? 'يرجى تأكيد الإقرار بالتنازل عن الرصيد المتبقي في المحفظة عند تنفيذ الحذف النهائي.'
          : 'You must acknowledge forfeiture of any remaining wallet balance before confirming deletion.'
      );
      return;
    }

    setSubmitting(true);
    try {
      // Fresh re-authentication required (auth_time <= 5 minutes)
      const reauth = await reauthenticateWithGoogle();
      if (!reauth.ok || !reauth.idToken) {
        setActionError(
          isAr
            ? 'يتطلب طلب حذف الحساب إعادة المصادقة الحديثة بحساب Google. لم يتم إتمام التحقق.'
            : 'Fresh Google re-authentication is required before deleting your account.'
        );
        return;
      }

      const idempotencyKey = `delreq_${signedInUser.uid}_${Date.now()}`;
      const res = await requestAccountDeletionViaServer({
        confirmationPhrase: confirmationPhrase.trim(),
        acknowledgeForfeiture: requiresForfeiture ? acknowledgeForfeiture : false,
        idempotencyKey,
        idTokenOverride: reauth.idToken,
      });

      if (!res.ok) {
        setActionError(isAr ? res.messageAr : res.messageEn);
        return;
      }

      setSnapshot(res.data.status);
      setConfirmationPhrase('');
      setAcknowledgeForfeiture(false);
      setActionSuccess(
        isAr
          ? 'تم تسجيل طلب حذف الحساب وإيقاف العمليات فوراً. يمكنك إلغاء الطلب خلال فترة السماح (30 يوماً).'
          : 'Account deletion scheduled and operations immediately suspended. You may cancel within the 30-day grace period.'
      );
      await onAccountStatusChanged?.();
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelDeletion = async () => {
    if (!signedInUser) return;
    setActionError(null);
    setActionSuccess(null);
    setSubmitting(true);
    try {
      const reauth = await reauthenticateWithGoogle();
      if (!reauth.ok || !reauth.idToken) {
        setActionError(
          isAr
            ? 'يتطلب إلغاء طلب الحذف إعادة المصادقة الحديثة بحساب Google.'
            : 'Fresh Google re-authentication is required to cancel deletion and restore your account.'
        );
        return;
      }

      const res = await cancelAccountDeletionViaServer({
        idTokenOverride: reauth.idToken,
      });
      if (!res.ok) {
        setActionError(isAr ? res.messageAr : res.messageEn);
        return;
      }

      await loadStatus();
      setActionSuccess(
        isAr
          ? 'تم إلغاء طلب حذف الحساب واستعادة حسابك للعمل بشكل طبيعي.'
          : 'Account deletion cancelled. Your account has been restored to active status.'
      );
      await onAccountStatusChanged?.();
    } finally {
      setSubmitting(false);
    }
  };

  // Unauthenticated Demo Mode view
  if (!signedInUser) {
    return (
      <section
        data-testid="account-deletion-guest-notice"
        className="bg-white border border-stone-200 rounded-xl p-6 space-y-4 max-w-3xl"
      >
        <div className="flex items-start gap-3">
          <Lock className="w-5 h-5 text-[#0F766E] shrink-0 mt-0.5" />
          <div className="space-y-1.5">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? 'إدارة وحذف الحساب والاحتفاظ بالبيانات' : 'Account Deletion & Data Retention'}
            </h2>
            <p className="text-xs text-stone-600 leading-relaxed">
              {isAr
                ? 'أنت تتصفح حالياً وضع المعاينة التجريبية. سجّل الدخول بحسابك الحقيقي عبر Google للوصول إلى إعدادات حذف الحساب الدائم (بفترة سماح 30 يوماً) والتحقق من رصيد محفظتك الفعلي.'
                : 'You are currently in demo preview mode. Sign in with your real Google account to manage permanent account deletion (with a 30-day grace period) and view your authoritative wallet balance.'}
            </p>
          </div>
        </div>
        {onSignInRequested && (
          <button
            type="button"
            onClick={() => void onSignInRequested()}
            className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg"
          >
            {isAr ? 'تسجيل الدخول بحساب Google' : 'Sign in with Google'}
          </button>
        )}
      </section>
    );
  }

  // State 4: Permanently DELETED
  if (effectiveStatus === 'DELETED') {
    return (
      <section
        data-testid="account-deleted-locked-screen"
        className={`bg-white border border-stone-300 rounded-xl p-6 sm:p-8 space-y-5 ${
          fullPageLock ? 'max-w-2xl mx-auto my-6' : 'max-w-3xl'
        }`}
      >
        <div className="flex items-start gap-3">
          <Trash2 className="w-6 h-6 text-stone-700 shrink-0 mt-0.5" />
          <div className="space-y-2">
            <p className="text-xs font-semibold text-stone-500">
              {labelAccountStatus('DELETED', locale)}
            </p>
            <h2 className="text-lg font-bold text-[#14171A]">
              {isAr ? 'تم حذف هذا الحساب نهائياً' : 'This Account Has Been Permanently Deleted'}
            </h2>
            <p className="text-sm text-stone-600 leading-relaxed">
              {isAr
                ? 'تمت إزالة بياناتك الشخصية وإغلاق هذا الحساب بشكل نهائي ولا يمكن إعادة تفعيله. تم الاحتفاظ فقط بالسجلات المالية وسجلات المطابقات والتدقيق الإلزامية وفق سياسة الاحتفاظ بالبيانات.'
                : 'Your personal profile data has been scrubbed and this account is permanently closed and cannot be reactivated. Only mandatory financial, match, and audit records are retained under data retention policy.'}
            </p>
          </div>
        </div>
        {onSignOut && (
          <div className="pt-2 border-t border-stone-200 flex items-center justify-end">
            <button
              type="button"
              data-testid="deleted-account-signout-btn"
              onClick={() => void onSignOut()}
              className="min-h-[40px] px-4 py-2 text-xs font-semibold text-white bg-[#14171A] hover:bg-stone-800 rounded-lg inline-flex items-center gap-2"
            >
              <LogOut className="w-4 h-4" />
              <span>{isAr ? 'تسجيل الخروج' : 'Sign Out'}</span>
            </button>
          </div>
        )}
      </section>
    );
  }

  // State 2: PENDING_DELETION (30-Day Grace Period Locked Screen)
  if (effectiveStatus === 'PENDING_DELETION') {
    const endsAt = snapshot?.activeRequest?.gracePeriodEndsAt;
    return (
      <section
        data-testid="account-pending-deletion-screen"
        className={`bg-white border-2 border-amber-300 rounded-xl p-6 sm:p-8 space-y-5 ${
          fullPageLock ? 'max-w-2xl mx-auto my-6' : 'max-w-3xl'
        }`}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <Clock className="w-6 h-6 text-[#B45309] shrink-0 mt-0.5" />
            <div className="space-y-1.5">
              <p className="text-xs font-bold text-[#B45309]">
                {labelAccountStatus('PENDING_DELETION', locale)}
              </p>
              <h2 className="text-lg font-bold text-[#14171A]">
                {isAr
                  ? 'حسابك قيد الإلغاء وموقوف عن العمليات خلال فترة السماح'
                  : 'Your Account Is Scheduled for Deletion (30-Day Grace Period)'}
              </h2>
              <p className="text-sm text-stone-600 leading-relaxed">
                {isAr
                  ? 'تم إيقاف نشر الطلبات، وقبول المطابقات، وشحن المحفظة، وجميع العمليات العادية فوراً. إذا لم تقم بإلغاء الطلب قبل انتهاء فترة السماح، سيُنفّذ الحذف النهائي تلقائياً.'
                  : 'Job publishing, accepting matches, wallet top-ups, and normal workspace actions are immediately suspended. Permanent deletion will execute automatically once the grace period expires unless you cancel.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadStatus()}
            disabled={loading}
            className="min-h-[36px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-lg inline-flex items-center gap-1.5 shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{isAr ? 'تحديث' : 'Refresh'}</span>
          </button>
        </div>

        {/* Grace Period Timeline Summary */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-amber-50/70 border border-amber-200 rounded-lg p-4">
          <div className="space-y-0.5">
            <p className="text-[11px] font-semibold text-amber-900/75">
              {isAr ? 'موعد الحذف النهائي المجدول' : 'Scheduled Final Deletion Date'}
            </p>
            <p className="text-sm font-bold font-mono-num text-[#14171A]">
              {endsAt
                ? formatDateTime(endsAt, locale)
                : isAr
                  ? 'خلال 30 يوماً من الطلب'
                  : '30 days from request'}
            </p>
          </div>
          <div className="space-y-0.5">
            <p className="text-[11px] font-semibold text-amber-900/75">
              {isAr ? 'الوقت المتبقي لإلغاء الطلب' : 'Remaining Cancellation Window'}
            </p>
            <p className="text-sm font-bold font-mono-num text-[#B45309]">
              {formatGraceCountdown(liveRemainingMs, locale)}
            </p>
          </div>
        </div>

        {/* Wallet Forfeiture Notice */}
        {(snapshot?.activeRequest?.balanceAtRequest ?? 0) > 0 && (
          <div className="bg-stone-50 border border-stone-200 rounded-lg p-3.5 text-xs text-stone-700 leading-relaxed">
            {isAr
              ? `تم تسجيل رصيد محفظة بقيمة ${formatEgp(
                  snapshot!.activeRequest!.balanceAtRequest,
                  locale
                )} عند تقديم الطلب مع إقرارك بالتنازل عن أي رصيد متبقٍ عند التنفيذ النهائي.`
              : `Wallet balance at request was ${formatEgp(
                  snapshot!.activeRequest!.balanceAtRequest,
                  locale
                )} with forfeiture acknowledged if any balance remains at final execution.`}
          </div>
        )}

        {/* Active informational blockers if any */}
        {snapshot && snapshot.blockers.length > 0 && (
          <div className="space-y-2 border border-stone-200 rounded-lg p-4 bg-stone-50/80">
            <p className="text-xs font-bold text-[#14171A]">
              {isAr
                ? 'التزامات نشطة يجب تسويتها قبل الحذف النهائي:'
                : 'Active obligations that must clear before final deletion:'}
            </p>
            <ul className="space-y-2">
              {snapshot.blockers.map((b) => (
                <li
                  key={b.code}
                  className="text-xs text-stone-700 bg-white border border-stone-200 rounded-lg p-3 space-y-1"
                >
                  <p className="font-semibold text-[#14171A]">
                    {isAr ? b.messageAr : b.messageEn}
                  </p>
                  <p className="text-stone-500">
                    {isAr ? b.actionRequiredAr : b.actionRequiredEn}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        )}

        {actionError && (
          <div role="alert" className="bg-red-50 border border-red-200 text-[#B91C1C] rounded-lg p-3 text-xs font-semibold">
            {actionError}
          </div>
        )}
        {actionSuccess && (
          <div role="status" className="bg-emerald-50 border border-emerald-200 text-[#15803D] rounded-lg p-3 text-xs font-semibold">
            {actionSuccess}
          </div>
        )}

        <div className="pt-2 border-t border-stone-200 flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            data-testid="cancel-deletion-btn"
            disabled={submitting || (snapshot ? !snapshot.canCancelDeletion : false)}
            onClick={() => void handleCancelDeletion()}
            className="min-h-[42px] px-4 py-2 text-xs font-bold text-white bg-[#0F766E] hover:bg-[#115E59] disabled:opacity-50 rounded-lg inline-flex items-center gap-2"
          >
            <RotateCcw className="w-4 h-4" />
            <span>
              {submitting
                ? isAr
                  ? 'جاري التحقق واستعادة الحساب...'
                  : 'Verifying & Restoring...'
                : isAr
                  ? 'إلغاء طلب الحذف واستعادة الحساب'
                  : 'Cancel Deletion & Restore Account'}
            </span>
          </button>

          {onSignOut && (
            <button
              type="button"
              onClick={() => void onSignOut()}
              className="min-h-[40px] px-4 py-2 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-lg inline-flex items-center gap-1.5"
            >
              <LogOut className="w-4 h-4" />
              <span>{isAr ? 'تسجيل الخروج' : 'Sign Out'}</span>
            </button>
          )}
        </div>
      </section>
    );
  }

  // State 3: DELETION_PROCESSING or DELETION_BLOCKED
  if (effectiveStatus === 'DELETION_PROCESSING' || effectiveStatus === 'DELETION_BLOCKED') {
    const isProcessing = effectiveStatus === 'DELETION_PROCESSING';
    const blockers = snapshot?.blockers ?? snapshot?.activeRequest?.blockReasons ?? [];

    return (
      <section
        data-testid="account-deletion-blocked-screen"
        className={`bg-white border-2 ${
          isProcessing ? 'border-stone-300' : 'border-red-300'
        } rounded-xl p-6 sm:p-8 space-y-5 ${
          fullPageLock ? 'max-w-2xl mx-auto my-6' : 'max-w-3xl'
        }`}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <ShieldAlert
              className={`w-6 h-6 shrink-0 mt-0.5 ${
                isProcessing ? 'text-stone-600' : 'text-[#B91C1C]'
              }`}
            />
            <div className="space-y-1.5">
              <p
                className={`text-xs font-bold ${
                  isProcessing ? 'text-stone-600' : 'text-[#B91C1C]'
                }`}
              >
                {labelAccountStatus(effectiveStatus, locale)}
              </p>
              <h2 className="text-lg font-bold text-[#14171A]">
                {isProcessing
                  ? isAr
                    ? 'جاري تنفيذ الحذف النهائي لحسابك'
                    : 'Final Account Deletion Is In Progress'
                  : isAr
                    ? 'تعذر إتمام الحذف النهائي حالياً بسبب التزامات معلّقة'
                    : 'Final Account Deletion Is Temporarily Blocked'}
              </h2>
              <p className="text-sm text-stone-600 leading-relaxed">
                {isProcessing
                  ? isAr
                    ? 'يقوم النظام حالياً بإغلاق السجلات وإزالة البيانات الشخصية بشكل آمن. لا يمكن استخدام الحساب أو إلغاء العملية في هذه المرحلة.'
                    : 'The system is securely finalizing your account closure and personal data cleanup. Normal operations and cancellation are locked during final processing.'
                  : isAr
                    ? 'يظل حسابك مقفلاً عن العمليات العادية حتى تتم تسوية الموانع التالية. لن تُحذف بياناتك بشكل جزئي قبل استيفاء جميع المتطلبات.'
                    : 'Your account remains locked from normal operations until the items below are resolved. No partial personal data erasure occurs while blockers are active.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadStatus()}
            disabled={loading}
            className="min-h-[36px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-lg inline-flex items-center gap-1.5 shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{isAr ? 'تحديث الحالة' : 'Refresh Status'}</span>
          </button>
        </div>

        {blockers.length > 0 && (
          <div className="space-y-2.5">
            <h3 className="text-xs font-bold text-stone-700">
              {isAr ? 'أسباب الإيقاف المؤقت للحذف:' : 'Blocking Items:'}
            </h3>
            <ul className="space-y-2">
              {blockers.map((blocker) => (
                <li
                  key={blocker.code}
                  className="bg-red-50/50 border border-red-200 rounded-lg p-3.5 space-y-1"
                >
                  <p className="text-xs font-bold text-[#B91C1C]">
                    {isAr ? blocker.messageAr : blocker.messageEn}
                  </p>
                  <p className="text-xs text-stone-700">
                    {isAr ? blocker.actionRequiredAr : blocker.actionRequiredEn}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        )}

        {snapshot?.activeRequest?.nextRetryAt && (
          <p className="text-xs text-stone-500 font-mono-num">
            {isAr ? 'المحاولة التلقائية القادمة:' : 'Next automatic retry:'}{' '}
            {formatDateTime(snapshot.activeRequest.nextRetryAt, locale)}
          </p>
        )}

        {onSignOut && (
          <div className="pt-2 border-t border-stone-200 flex items-center justify-end">
            <button
              type="button"
              onClick={() => void onSignOut()}
              className="min-h-[40px] px-4 py-2 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-lg inline-flex items-center gap-1.5"
            >
              <LogOut className="w-4 h-4" />
              <span>{isAr ? 'تسجيل الخروج' : 'Sign Out'}</span>
            </button>
          </div>
        )}
      </section>
    );
  }

  // State 1: ACTIVE / SUSPENDED (Pre-Deletion Request Flow)
  return (
    <div className="space-y-5 max-w-3xl" data-testid="account-deletion-panel">
      {/* Header Card */}
      <section className="bg-white border border-stone-200 rounded-xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? 'حذف الحساب والاحتفاظ بالبيانات' : 'Account Deletion & Data Retention'}
            </h2>
            <p className="text-xs text-stone-600 leading-relaxed">
              {isAr
                ? 'يمكنك طلب حذف حسابك نهائياً مع فترة سماح لمدة 30 يوماً. فور تأكيد الطلب يتم إيقاف الحساب عن جميع العمليات وتسجيل خروج الجلسات الأخرى.'
                : 'You can request permanent deletion of your account with a 30-day grace period. Once confirmed, your account is immediately suspended from all operations and other sessions are signed out.'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadStatus()}
            disabled={loading}
            className="min-h-[36px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-lg inline-flex items-center gap-1.5 shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{isAr ? 'تحديث البيانات' : 'Refresh'}</span>
          </button>
        </div>

        {loadError && (
          <div
            role="alert"
            className={`rounded-lg p-3.5 text-xs font-semibold border ${
              persistenceUnavailable
                ? 'bg-amber-50 border-amber-200 text-amber-900'
                : 'bg-red-50 border-red-200 text-[#B91C1C]'
            }`}
          >
            {loadError}
          </div>
        )}

        {/* What Gets Deleted vs. What Is Retained */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
          <div className="bg-stone-50 border border-stone-200 rounded-lg p-4 space-y-1.5">
            <h3 className="text-xs font-bold text-[#14171A]">
              {isAr ? 'ما يتم إزالته عند الحذف النهائي' : 'What Is Deleted After 30 Days'}
            </h3>
            <ul className="text-xs text-stone-600 space-y-1 list-disc ps-4 leading-relaxed">
              <li>
                {isAr
                  ? 'بيانات الملف الشخصي (الاسم، البريد، الهاتف، العنوان والإحداثيات).'
                  : 'Personal profile details (name, email, phone, address, and location).'}
              </li>
              <li>
                {isAr
                  ? 'صور الملف الشخصي والهوية وواجهة المحل المملوكة لحسابك.'
                  : 'Your owned profile, verification (KYC), and storefront files.'}
              </li>
              <li>
                {isAr
                  ? 'إلغاء الطلبات المفتوحة غير المتطابقة والمسودات وحساب تسجيل الدخول.'
                  : 'Unmatched open/draft jobs are closed and your Firebase sign-in is removed.'}
              </li>
            </ul>
          </div>
          <div className="bg-stone-50 border border-stone-200 rounded-lg p-4 space-y-1.5">
            <h3 className="text-xs font-bold text-[#14171A]">
              {isAr ? 'ما يتم الاحتفاظ به التزاماً بالقانون والتدقيق' : 'Mandatory Retained Records'}
            </h3>
            <ul className="text-xs text-stone-600 space-y-1 list-disc ps-4 leading-relaxed">
              <li>
                {isAr
                  ? 'دفتر قيود المحفظة، معاملات الدفع (Paymob)، والمطابقات التاريخية.'
                  : 'Immutable wallet ledgers, Paymob payment records, and historical matches.'}
              </li>
              <li>
                {isAr
                  ? 'سجلات التدقيق الأمني، النزاعات، وسجل العروض والهدايا المستخدمة.'
                  : 'Audit logs, dispute records, and promotion/credit usage history.'}
              </li>
              <li>
                {isAr
                  ? 'تُستبدل هويتك الظاهرة بـ "Deleted Account" دون كشف بياناتك الشخصية.'
                  : 'Your display identity is scrubbed to "Deleted Account" with no personal PII exposed.'}
              </li>
            </ul>
          </div>
        </div>
      </section>

      {/* Authoritative Wallet Balance Card */}
      <section className="bg-white border border-stone-200 rounded-xl p-5 sm:p-6 space-y-3">
        <h3 className="text-sm font-bold text-[#14171A]">
          {isAr ? 'ملخص رصيد المحفظة المعتمد على الخادم' : 'Authoritative Server Wallet Balance'}
        </h3>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="bg-stone-50 border border-stone-200 rounded-lg p-3">
            <p className="text-[11px] font-semibold text-stone-500">
              {isAr ? 'الرصيد المتاح' : 'Available Balance'}
            </p>
            <p className="text-base font-bold font-mono-num text-[#14171A] mt-0.5">
              {formatEgp(walletAvailable, locale)}
            </p>
          </div>
          <div className="bg-stone-50 border border-stone-200 rounded-lg p-3">
            <p className="text-[11px] font-semibold text-stone-500">
              {isAr ? 'الرصيد المحجوز' : 'Reserved Hold'}
            </p>
            <p className="text-base font-bold font-mono-num text-stone-700 mt-0.5">
              {formatEgp(walletReserved, locale)}
            </p>
          </div>
          <div className="bg-stone-50 border border-stone-200 rounded-lg p-3">
            <p className="text-[11px] font-semibold text-stone-500">
              {isAr ? 'إجمالي الرصيد الدفتري' : 'Book Balance'}
            </p>
            <p className="text-base font-bold font-mono-num text-[#0F766E] mt-0.5">
              {formatEgp(walletBook, locale)}
            </p>
          </div>
        </div>

        {hasPositiveBalance ? (
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-3.5 flex items-start gap-2.5 text-xs text-amber-950">
            <AlertTriangle className="w-4 h-4 text-[#B45309] shrink-0 mt-0.5" />
            <p className="leading-relaxed">
              {isAr
                ? 'لديك رصيد إيجابي حالياً في المحفظة. الرصيد التشغيلي غير قابل للسحب النقدي؛ في حال إتمام الحذف النهائي بعد 30 يوماً سيتم التنازل عن أي رصيد متبقٍ وتسجيل قيد محاسبي نهائي بذلك.'
                : 'You currently hold a positive operational wallet balance. Operational wallet funds are non-withdrawable; if final deletion completes after 30 days, any remaining balance will be forfeited and recorded via an immutable ledger entry.'}
            </p>
          </div>
        ) : (
          <p className="text-xs text-stone-500">
            {isAr
              ? 'رصيد محفظتك الحالي صفر (0 ج.م) — لا يلزم إقرار بالتنازل عن رصيد.'
              : 'Your current wallet balance is 0 EGP — no balance forfeiture acknowledgment is required.'}
          </p>
        )}
      </section>

      {/* Informational Pre-Check Blockers */}
      {snapshot && snapshot.blockers.length > 0 && (
        <section
          data-testid="account-deletion-blockers-preview"
          className="bg-amber-50/70 border border-amber-300 rounded-xl p-5 space-y-2.5"
        >
          <h3 className="text-xs font-bold text-amber-950 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-[#B45309]" />
            <span>
              {isAr
                ? 'ملاحظات والتزامات حالية قد تؤخر الحذف النهائي بعد فترة السماح:'
                : 'Current obligations that will block final deletion unless resolved:'}
            </span>
          </h3>
          <ul className="space-y-2">
            {snapshot.blockers.map((b) => (
              <li
                key={b.code}
                className="bg-white border border-amber-200 rounded-lg p-3 text-xs space-y-1"
              >
                <p className="font-bold text-[#14171A]">{isAr ? b.messageAr : b.messageEn}</p>
                <p className="text-stone-600">{isAr ? b.actionRequiredAr : b.actionRequiredEn}</p>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Danger Zone Deletion Request Form */}
      <form
        onSubmit={(e) => void handleRequestDeletion(e)}
        className="bg-white border border-red-200 rounded-xl p-5 sm:p-6 space-y-4"
      >
        <div className="space-y-1">
          <h3 className="text-sm font-bold text-[#B91C1C]">
            {isAr ? 'طلب حذف الحساب (فترة سماح 30 يوماً)' : 'Request Account Deletion (30-Day Grace Period)'}
          </h3>
          <p className="text-xs text-stone-600 leading-relaxed">
            {isAr
              ? 'عند الضغط على زر التأكيد سيُطلب منك إعادة تسجيل الدخول بحساب Google للتحقق الأمني الحديث قبل تفعيل فترة السماح.'
              : 'Clicking confirm will prompt a fresh Google re-authentication check to verify your identity before scheduling deletion.'}
          </p>
        </div>

        {requiresForfeiture && (
          <label className="flex items-start gap-2.5 p-3.5 bg-red-50/60 border border-red-200 rounded-lg cursor-pointer">
            <input
              type="checkbox"
              data-testid="deletion-forfeiture-checkbox"
              checked={acknowledgeForfeiture}
              onChange={(e) => setAcknowledgeForfeiture(e.target.checked)}
              className="mt-0.5 rounded border-red-300 text-[#B91C1C] focus:ring-red-500"
            />
            <span className="text-xs font-semibold text-[#7F1D1D] leading-relaxed">
              {isAr
                ? `أُقرّ بأنني أفهم أن رصيد محفظتي الحالي (${formatEgp(
                    walletBook,
                    locale
                  )}) وأي رصيد يتبقى عند انتهاء فترة السماح (30 يوماً) سيتم التنازل عنه نهائياً عند تنفيذ حذف الحساب.`
                : `I acknowledge that my current wallet balance (${formatEgp(
                    walletBook,
                    locale
                  )}) and any balance remaining when the 30-day grace period ends will be permanently forfeited upon final deletion.`}
            </span>
          </label>
        )}

        <div className="space-y-1.5">
          <label
            htmlFor="deletion-confirmation-phrase"
            className="block text-xs font-semibold text-stone-700"
          >
            {isAr
              ? `اكتب عبارة التأكيد التالية بدقة: "${expectedPhrase}"`
              : `Type the exact confirmation phrase: "${expectedPhrase}"`}
          </label>
          <input
            id="deletion-confirmation-phrase"
            data-testid="deletion-confirmation-input"
            type="text"
            value={confirmationPhrase}
            onChange={(e) => setConfirmationPhrase(e.target.value)}
            placeholder={expectedPhrase}
            autoComplete="off"
            className="w-full min-h-[40px] px-3 py-2 text-sm border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-red-500/30 focus:border-[#B91C1C]"
          />
        </div>

        {actionError && (
          <div role="alert" className="bg-red-50 border border-red-200 text-[#B91C1C] rounded-lg p-3 text-xs font-semibold">
            {actionError}
          </div>
        )}
        {actionSuccess && (
          <div role="status" className="bg-emerald-50 border border-emerald-200 text-[#15803D] rounded-lg p-3 text-xs font-semibold">
            {actionSuccess}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <span className="text-[11px] text-stone-500">
            {isAr
              ? 'يتطلب إعادة مصادقة حديثة (خلال آخر 5 دقائق) وبريد إلكتروني موثق.'
              : 'Requires fresh re-authentication (within 5 minutes) and a verified email.'}
          </span>
          <button
            type="submit"
            data-testid="request-account-deletion-btn"
            disabled={!canSubmitDeletion}
            className="min-h-[40px] px-4 py-2 text-xs font-bold text-white bg-[#B91C1C] hover:bg-[#991B1B] disabled:opacity-45 disabled:cursor-not-allowed rounded-lg inline-flex items-center gap-2 whitespace-nowrap"
          >
            <Trash2 className="w-4 h-4" />
            <span>
              {submitting
                ? isAr
                  ? 'جاري التحقق وتأكيد الطلب...'
                  : 'Verifying & Submitting...'
                : isAr
                  ? 'تأكيد طلب حذف الحساب'
                  : 'Confirm Account Deletion'}
            </span>
          </button>
        </div>
      </form>
    </div>
  );
};
