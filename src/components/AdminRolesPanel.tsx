import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Crown, History, KeyRound, RefreshCw, Search, ShieldAlert, ShieldCheck, UserMinus, UserPlus } from 'lucide-react';
import {
  searchAssignableAccounts,
  type AdminActorIdentity,
  type AssignableAccountSummary,
} from '../domain/profileReview';
import {
  isLatestRequest,
  resolveRoleAssignTargetIdentifier,
  settleBooleanMutation,
  shouldClearBusyToken,
} from '../lib/batch3AsyncHelpers';
import type {
  AdminRole,
  AdminRoleAssignment,
  AdminRoleHistoryEntry,
  Locale,
  MarketplaceState,
} from '../domain/types';
import {
  acceptFounderTransferViaServer,
  bootstrapFounderViaServer,
  cancelFounderTransferViaServer,
  fetchAdminRolesFromServer,
  fetchFounderOwnershipFromServer,
  fetchIncomingFounderTransferFromServer,
  initiateFounderTransferViaServer,
  searchAssignableAdminAccountsFromServer,
  type ClientFounderOwnershipRecord,
  type ClientFounderTransferRecord,
} from '../lib/adminClient';
import {
  formatDateTime,
  labelAccountStatus,
  labelAdminRole,
  labelUserRole,
  statusColorClass,
} from '../i18n/translations';
import { ConfirmDialog } from './ConfirmDialog';

interface CloudAccountInfo {
  uid: string;
  email: string;
  emailVerified: boolean;
  adminRole: AdminRole | null;
  canBootstrapFounder?: boolean;
}

interface AdminRolesPanelProps {
  state: MarketplaceState;
  actor: AdminActorIdentity;
  locale: Locale;
  cloudAccount?: CloudAccountInfo | null;
  cloudProfileRefreshNonce?: number;
  onRefreshCloudRole?: () => Promise<void> | void;
  onNotify?: (kind: 'success' | 'error', text: string) => void;
  onAssignProfileReviewAdmin: (payload: {
    targetIdentifier: string;
    reason?: string;
  }) => Promise<boolean>;
  onRevokeProfileReviewAdmin: (payload: {
    targetUserId: string;
    reason: string;
  }) => Promise<boolean>;
}

export const AdminRolesPanel: React.FC<AdminRolesPanelProps> = ({
  state,
  actor,
  locale,
  cloudAccount,
  cloudProfileRefreshNonce = 0,
  onRefreshCloudRole,
  onNotify,
  onAssignProfileReviewAdmin,
  onRevokeProfileReviewAdmin,
}) => {
  const isAr = locale === 'ar';

  const [searchQuery, setSearchQuery] = useState('');
  const [assignNote, setAssignNote] = useState('');
  const [revokeReasonByUser, setRevokeReasonByUser] = useState<Record<string, string>>({});
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<{
    assignment: AdminRoleAssignment;
    reason: string;
  } | null>(null);
  const [assigningUserId, setAssigningUserId] = useState<string | null>(null);
  const [isRevokingRole, setIsRevokingRole] = useState(false);
  const assignTokenRef = useRef(0);
  const revokeTokenRef = useRef(0);
  const rolesFetchSeqRef = useRef(0);
  const searchFetchSeqRef = useRef(0);

  const [founderBusy, setFounderBusy] = useState(false);
  const [founderInitialized, setFounderInitialized] = useState<boolean | null>(null);
  const [founderRecord, setFounderRecord] = useState<ClientFounderOwnershipRecord | null>(null);
  const [pendingTransfer, setPendingTransfer] = useState<ClientFounderTransferRecord | null>(null);
  const [incomingTransfer, setIncomingTransfer] = useState<ClientFounderTransferRecord | null>(null);
  const [founderNotice, setFounderNotice] = useState<string | null>(null);
  const [founderError, setFounderError] = useState<string | null>(null);
  const [transferTargetUid, setTransferTargetUid] = useState('');
  const [transferReason, setTransferReason] = useState('');

  // AUD-03: Real Cloud roles & assignable accounts state
  const isCloudSuperAdmin = Boolean(cloudAccount?.emailVerified && cloudAccount.adminRole === 'SUPER_ADMIN');
  const [cloudAssignments, setCloudAssignments] = useState<AdminRoleAssignment[] | null>(null);
  const [cloudRoleHistory, setCloudRoleHistory] = useState<AdminRoleHistoryEntry[] | null>(null);
  const [cloudSearchResults, setCloudSearchResults] = useState<AssignableAccountSummary[] | null>(null);
  const [rolesBusy, setRolesBusy] = useState(false);
  const [rolesError, setRolesError] = useState<string | null>(null);

  const refreshCloudRoles = useCallback(async () => {
    if (!isCloudSuperAdmin) return;
    const reqSeq = ++rolesFetchSeqRef.current;
    setRolesBusy(true);
    setRolesError(null);
    try {
      const res = await fetchAdminRolesFromServer();
      if (!isLatestRequest(rolesFetchSeqRef.current, reqSeq)) return;
      if (res.ok) {
        setCloudAssignments(res.allAssignments);
        setCloudRoleHistory(res.history);
      } else if (!res.persistenceUnavailable) {
        setRolesError(isAr ? res.messageAr : res.messageEn);
      }
    } catch {
      if (!isLatestRequest(rolesFetchSeqRef.current, reqSeq)) return;
      setRolesError(
        isAr
          ? 'تعذر تحميل قائمة المشرفين من الخادم.'
          : 'Unable to load admin roles from the server.'
      );
    } finally {
      if (isLatestRequest(rolesFetchSeqRef.current, reqSeq)) {
        setRolesBusy(false);
      }
    }
  }, [isCloudSuperAdmin, isAr]);

  const refreshCloudSearch = useCallback(
    async (queryText: string) => {
      if (!isCloudSuperAdmin) return;
      const reqSeq = ++searchFetchSeqRef.current;
      try {
        const res = await searchAssignableAdminAccountsFromServer(queryText);
        if (!isLatestRequest(searchFetchSeqRef.current, reqSeq)) return;
        if (res.ok) {
          setCloudSearchResults(res.accounts);
        } else if (!res.persistenceUnavailable) {
          setRolesError(isAr ? res.messageAr : res.messageEn);
        }
      } catch {
        if (!isLatestRequest(searchFetchSeqRef.current, reqSeq)) return;
        setRolesError(
          isAr
            ? 'تعذر البحث في الحسابات القابلة للتعيين.'
            : 'Unable to search assignable accounts.'
        );
      }
    },
    [isCloudSuperAdmin, isAr]
  );

  const refreshFounderOwnership = useCallback(async () => {
    setFounderError(null);
    setFounderBusy(true);
    try {
      const incomingRes = await fetchIncomingFounderTransferFromServer();
      if (incomingRes.ok) {
        setIncomingTransfer(incomingRes.transfer);
      }
      if (!cloudAccount?.adminRole) {
        return;
      }
      const res = await fetchFounderOwnershipFromServer();
      if (res.ok) {
        setFounderInitialized(res.initialized);
        setFounderRecord(res.ownership);
        setPendingTransfer(res.pendingTransfer);
        return;
      }
      if (res.persistenceUnavailable && !cloudAccount) {
        setFounderInitialized(null);
        return;
      }
      setFounderError(isAr ? res.messageAr : res.messageEn);
    } finally {
      setFounderBusy(false);
    }
  }, [isAr, cloudAccount]);

  useEffect(() => {
    if (cloudAccount?.emailVerified) {
      void refreshFounderOwnership();
    }
  }, [cloudAccount?.emailVerified, cloudAccount?.adminRole, refreshFounderOwnership]);

  useEffect(() => {
    if (isCloudSuperAdmin) {
      void refreshCloudRoles();
    } else {
      rolesFetchSeqRef.current += 1;
      searchFetchSeqRef.current += 1;
      setCloudAssignments(null);
      setCloudRoleHistory(null);
      setCloudSearchResults(null);
    }
    return () => {
      rolesFetchSeqRef.current += 1;
    };
  }, [isCloudSuperAdmin, cloudProfileRefreshNonce, refreshCloudRoles]);

  useEffect(() => {
    if (!isCloudSuperAdmin) return;
    const timer = window.setTimeout(() => {
      void refreshCloudSearch(searchQuery);
    }, 200);
    return () => {
      window.clearTimeout(timer);
      searchFetchSeqRef.current += 1;
    };
  }, [isCloudSuperAdmin, searchQuery, cloudProfileRefreshNonce, refreshCloudSearch]);

  const handleBootstrapFounder = async () => {
    setFounderError(null);
    setFounderNotice(null);
    setFounderBusy(true);
    try {
      const res = await bootstrapFounderViaServer();
      if (!res.ok) {
        const msg = isAr ? res.messageAr : res.messageEn;
        setFounderError(msg);
        onNotify?.('error', msg);
        return;
      }
      setFounderInitialized(true);
      setFounderRecord(res.ownership);
      const okMsg = isAr
        ? 'تمت تهيئة حساب المؤسس (Super Admin) وإغلاق التهيئة الأولية نهائياً.'
        : 'Founder (SUPER_ADMIN) ownership initialized and bootstrap permanently locked.';
      setFounderNotice(okMsg);
      onNotify?.('success', okMsg);
      await onRefreshCloudRole?.();
    } finally {
      setFounderBusy(false);
    }
  };

  const handleInitiateTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetUid = transferTargetUid.trim();
    if (!targetUid) {
      setFounderError(isAr ? 'أدخل معرف الحساب المرشح (UID).' : 'Enter the nominee Firebase UID.');
      return;
    }
    setFounderError(null);
    setFounderNotice(null);
    setFounderBusy(true);
    try {
      const res = await initiateFounderTransferViaServer({
        targetUid,
        reason: transferReason.trim() || undefined,
        idempotencyKey: `ui_fx_${Date.now()}`,
      });
      if (!res.ok) {
        const msg = isAr ? res.messageAr : res.messageEn;
        setFounderError(msg);
        onNotify?.('error', msg);
        return;
      }
      setPendingTransfer(res.transfer);
      setTransferTargetUid('');
      setTransferReason('');
      const okMsg = isAr
        ? 'تم إنشاء طلب نقل ملكية المؤسس بانتظار قبول المرشح.'
        : 'Founder ownership transfer initiated and awaiting nominee acceptance.';
      setFounderNotice(okMsg);
      onNotify?.('success', okMsg);
    } finally {
      setFounderBusy(false);
    }
  };

  const handleCancelTransfer = async (transferId: string) => {
    setFounderError(null);
    setFounderNotice(null);
    setFounderBusy(true);
    try {
      const res = await cancelFounderTransferViaServer({
        transferId,
        reason: 'Cancelled from Founder ownership console',
      });
      if (!res.ok) {
        const msg = isAr ? res.messageAr : res.messageEn;
        setFounderError(msg);
        onNotify?.('error', msg);
        return;
      }
      setPendingTransfer(null);
      const okMsg = isAr ? 'تم إلغاء طلب نقل الملكية.' : 'Pending ownership transfer cancelled.';
      setFounderNotice(okMsg);
      onNotify?.('success', okMsg);
    } finally {
      setFounderBusy(false);
    }
  };

  const handleAcceptIncomingTransfer = async (transferId: string) => {
    setFounderError(null);
    setFounderNotice(null);
    setFounderBusy(true);
    try {
      const res = await acceptFounderTransferViaServer({ transferId });
      if (!res.ok) {
        const msg = isAr ? res.messageAr : res.messageEn;
        setFounderError(msg);
        onNotify?.('error', msg);
        return;
      }
      setIncomingTransfer(null);
      setFounderInitialized(true);
      setFounderRecord(res.ownership);
      const okMsg = isAr
        ? 'تم قبول نقل ملكية المؤسس بنجاح وأصبح حسابك الآن SUPER_ADMIN.'
        : 'Founder ownership transfer accepted. Your account is now SUPER_ADMIN.';
      setFounderNotice(okMsg);
      onNotify?.('success', okMsg);
      await onRefreshCloudRole?.();
      await refreshFounderOwnership();
    } finally {
      setFounderBusy(false);
    }
  };

  const handleDeclineIncomingTransfer = async (transferId: string) => {
    setFounderError(null);
    setFounderNotice(null);
    setFounderBusy(true);
    try {
      const res = await cancelFounderTransferViaServer({
        transferId,
        reason: 'Declined by nominated recipient',
      });
      if (!res.ok) {
        const msg = isAr ? res.messageAr : res.messageEn;
        setFounderError(msg);
        onNotify?.('error', msg);
        return;
      }
      setIncomingTransfer(null);
      const okMsg = isAr ? 'تم رفض طلب نقل ملكية المؤسس.' : 'Incoming founder transfer declined.';
      setFounderNotice(okMsg);
      onNotify?.('success', okMsg);
    } finally {
      setFounderBusy(false);
    }
  };

  const searchResults = useMemo(() => {
    if (isCloudSuperAdmin && cloudSearchResults !== null) {
      return cloudSearchResults;
    }
    const res = searchAssignableAccounts(state, { actor, query: searchQuery });
    return res.ok ? res.data : [];
  }, [isCloudSuperAdmin, cloudSearchResults, state, actor, searchQuery]);

  const activeAssignments = useMemo(() => {
    const source = isCloudSuperAdmin && cloudAssignments !== null
      ? cloudAssignments
      : state.adminRoleAssignments ?? [];
    return source.filter((a) => a.status === 'ACTIVE');
  }, [isCloudSuperAdmin, cloudAssignments, state.adminRoleAssignments]);

  const roleHistory = useMemo(
    () =>
      isCloudSuperAdmin && cloudRoleHistory !== null
        ? cloudRoleHistory
        : state.adminRoleHistory ?? [],
    [isCloudSuperAdmin, cloudRoleHistory, state.adminRoleHistory]
  );

  const handleTriggerRevoke = (assignment: AdminRoleAssignment) => {
    const reason = (revokeReasonByUser[assignment.userId] ?? '').trim();
    if (reason.length < 3) {
      setRevokeError(
        isAr
          ? 'يرجى كتابة سبب واضح لسحب الصلاحية (3 أحرف على الأقل).'
          : 'Please provide a revocation reason (3+ chars) before revoking this role.'
      );
      return;
    }
    setRevokeError(null);
    setPendingRevoke({ assignment, reason });
  };

  const handleAssignRole = async (acc: AssignableAccountSummary) => {
    if (assigningUserId) return;
    const targetIdentifier = resolveRoleAssignTargetIdentifier(acc);
    if (!targetIdentifier) return;
    const token = ++assignTokenRef.current;
    setAssigningUserId(acc.userId);
    try {
      const ok = await settleBooleanMutation(() =>
        onAssignProfileReviewAdmin({
          targetIdentifier,
          reason: assignNote.trim() || undefined,
        })
      );
      if (ok) {
        setAssignNote('');
        if (isCloudSuperAdmin) {
          await Promise.all([refreshCloudRoles(), refreshCloudSearch(searchQuery)]);
        }
      }
    } finally {
      if (shouldClearBusyToken(assignTokenRef.current, token)) {
        setAssigningUserId(null);
      }
    }
  };

  const handleConfirmRevoke = async () => {
    if (!pendingRevoke || isRevokingRole) return;
    const targetRevoke = pendingRevoke;
    const token = ++revokeTokenRef.current;
    setIsRevokingRole(true);
    try {
      const ok = await settleBooleanMutation(() =>
        onRevokeProfileReviewAdmin({
          targetUserId: targetRevoke.assignment.userId,
          reason: targetRevoke.reason,
        })
      );
      if (ok) {
        setRevokeReasonByUser((prev) => ({
          ...prev,
          [targetRevoke.assignment.userId]: '',
        }));
        setPendingRevoke(null);
        if (isCloudSuperAdmin) {
          await Promise.all([refreshCloudRoles(), refreshCloudSearch(searchQuery)]);
        }
      }
    } finally {
      if (shouldClearBusyToken(revokeTokenRef.current, token)) {
        setIsRevokingRole(false);
      }
    }
  };

  return (
    <div className="space-y-6" data-testid="admin-roles-panel">
      {/* Authoritative Founder Ownership & One-Time Bootstrap */}
      <section
        className="bg-white border border-stone-200 rounded-xl p-5 space-y-4"
        data-testid="founder-ownership-section"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1 max-w-3xl">
            <h2 className="text-sm font-bold text-[#14171A] flex items-center gap-2">
              <Crown className="w-4 h-4 text-[#0F766E]" />
              <span>
                {isAr
                  ? 'ملكية المؤسس والصلاحيات العليا (SUPER_ADMIN)'
                  : 'Authoritative Founder Ownership (SUPER_ADMIN)'}
              </span>
            </h2>
            <p className="text-xs text-stone-600 leading-relaxed">
              {isAr
                ? 'تُحسم صلاحية المؤسس من سجل الخادم المحمي (/platform_ownership/founder) وليس بالبريد الإلكتروني فقط. بعد التهيئة الأولى تُغلق عملية التهيئة نهائياً ولا يمكن تغيير المؤسس إلا بنقل رسمي بخطوتين.'
                : 'Founder authority is resolved exclusively from the server-controlled /platform_ownership/founder record. One-time bootstrap locks permanently once initialized, and changes only via two-step handover.'}
            </p>
          </div>

          {cloudAccount?.emailVerified && (
            <button
              type="button"
              disabled={founderBusy}
              onClick={() => void refreshFounderOwnership()}
              className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-stone-50 hover:bg-stone-100 border border-stone-200 rounded-lg inline-flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${founderBusy ? 'animate-spin' : ''}`} />
              <span>{isAr ? 'تحديث الحالة' : 'Refresh'}</span>
            </button>
          )}
        </div>

        {!cloudAccount ? (
          <p className="text-xs text-stone-600 bg-stone-50 border border-stone-200 rounded-lg px-3.5 py-2.5">
            {isAr
              ? 'سجّل الدخول بحساب Google من القائمة الجانبية للتحقق من حساب المؤسس أو تنفيذ التهيئة الأولى على الخادم.'
              : 'Sign in with Google from the sidebar to check server Founder ownership or execute one-time bootstrap.'}
          </p>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs bg-stone-50 border border-stone-200 rounded-lg p-3.5">
              <div>
                <p className="text-stone-500">{isAr ? 'الحساب المسجّل' : 'Signed-In Account'}</p>
                <p className="font-semibold text-[#14171A] mt-0.5 break-all">{cloudAccount.email}</p>
              </div>
              <div>
                <p className="text-stone-500">{isAr ? 'معرّف Firebase (UID)' : 'Firebase UID'}</p>
                <p className="font-mono-num text-[#14171A] mt-0.5 break-all">{cloudAccount.uid}</p>
              </div>
              <div>
                <p className="text-stone-500">{isAr ? 'الصلاحية السحابية' : 'Cloud Role'}</p>
                <p className="font-semibold text-[#0F766E] mt-0.5">
                  {cloudAccount.adminRole
                    ? labelAdminRole(cloudAccount.adminRole, locale)
                    : isAr
                    ? 'غير مفعّل كمشرف بعد'
                    : 'Not initialized yet'}
                </p>
              </div>
            </div>

            {cloudAccount.emailVerified &&
              !cloudAccount.adminRole &&
              (founderInitialized === false || cloudAccount.canBootstrapFounder === true) && (
              <div className="flex flex-wrap items-center justify-between gap-3 bg-teal-50/70 border border-teal-200 rounded-lg p-3.5">
                <div className="space-y-0.5 max-w-xl">
                  <p className="text-xs font-bold text-[#14171A] flex items-center gap-1.5">
                    <KeyRound className="w-3.5 h-3.5 text-[#0F766E]" />
                    <span>
                      {isAr
                        ? 'التهيئة الأولية لحساب المؤسس (مرة واحدة فقط)'
                        : 'One-Time Founder Ownership Bootstrap'}
                    </span>
                  </p>
                  <p className="text-[11px] text-stone-600">
                    {isAr
                      ? 'بعد تفعيل متغيرات التهيئة على خادم Cloud Run، اضغط الزر لربط هذا الحساب كالمؤسس الوحيد للمنصة.'
                      : 'Once Cloud Run bootstrap policy is enabled for this UID/email, click to initialize this account as the sole SUPER_ADMIN Founder.'}
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="btn-bootstrap-founder"
                  disabled={founderBusy}
                  onClick={() => void handleBootstrapFounder()}
                  className="min-h-[38px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-50 whitespace-nowrap"
                >
                  {founderBusy
                    ? isAr
                      ? 'جاري التهيئة...'
                      : 'Bootstrapping...'
                    : isAr
                    ? 'تهيئة حساب المؤسس الآن'
                    : 'Bootstrap Founder Account'}
                </button>
              </div>
            )}

            {founderInitialized && founderRecord && (
              <div className="space-y-3 border-t border-stone-100 pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-[#15803D]">
                    {isAr
                      ? `المؤسس المعتمد: ${founderRecord.ownerEmail} (${founderRecord.ownerUid})`
                      : `Active Founder: ${founderRecord.ownerEmail} (${founderRecord.ownerUid})`}
                  </span>
                  <span className="font-mono-num text-stone-500">
                    v{founderRecord.version} · {isAr ? 'مرات النقل:' : 'Transfers:'}{' '}
                    {founderRecord.transferCount}
                  </span>
                </div>

                {pendingTransfer ? (
                  <div className="bg-amber-50/70 border border-amber-200 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div className="space-y-0.5">
                      <p className="font-bold text-[#14171A]">
                        {isAr ? 'طلب نقل ملكية قيد الانتظار' : 'Pending Founder Transfer'}
                      </p>
                      <p className="font-mono-num text-stone-600">
                        {pendingTransfer.toEmail} ({pendingTransfer.toUid}) ·{' '}
                        {formatDateTime(pendingTransfer.expiresAt, locale)}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={founderBusy}
                      onClick={() => void handleCancelTransfer(pendingTransfer.id)}
                      className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-[#B91C1C] bg-white border border-red-200 hover:bg-red-50 rounded-lg"
                    >
                      {isAr ? 'إلغاء طلب النقل' : 'Cancel Transfer'}
                    </button>
                  </div>
                ) : (
                  cloudAccount.adminRole === 'SUPER_ADMIN' && (
                    <form
                      onSubmit={(e) => void handleInitiateTransfer(e)}
                      className="grid grid-cols-1 md:grid-cols-12 gap-2.5 pt-1"
                    >
                      <input
                        type="text"
                        value={transferTargetUid}
                        onChange={(e) => setTransferTargetUid(e.target.value)}
                        placeholder={
                          isAr
                            ? 'معرّف المرشح لنقل الملكية (Firebase UID)...'
                            : 'Nominee Firebase UID for ownership transfer...'
                        }
                        aria-label={isAr ? 'معرّف المرشح' : 'Nominee Firebase UID'}
                        className="md:col-span-5 min-h-[36px] px-3 py-1.5 text-xs border border-stone-300 rounded-lg"
                      />
                      <input
                        type="text"
                        value={transferReason}
                        onChange={(e) => setTransferReason(e.target.value)}
                        placeholder={isAr ? 'سبب النقل (اختياري)...' : 'Transfer reason (optional)...'}
                        aria-label={isAr ? 'سبب النقل' : 'Transfer reason'}
                        className="md:col-span-4 min-h-[36px] px-3 py-1.5 text-xs border border-stone-300 rounded-lg"
                      />
                      <button
                        type="submit"
                        disabled={founderBusy}
                        className="md:col-span-3 min-h-[36px] px-3 py-1.5 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 border border-stone-300 rounded-lg whitespace-nowrap"
                      >
                        {isAr ? 'بدء نقل الملكية' : 'Initiate Transfer'}
                      </button>
                    </form>
                  )
                )}
              </div>
            )}

            {incomingTransfer && (
              <div
                data-testid="incoming-founder-transfer-card"
                className="bg-amber-50/90 border border-amber-300 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3 text-xs"
              >
                <div className="space-y-1">
                  <p className="font-bold text-[#14171A]">
                    {isAr
                      ? 'تم ترشيح حسابك لاستلام ملكية المؤسس (SUPER_ADMIN)'
                      : 'You Have Been Nominated to Receive Founder Ownership (SUPER_ADMIN)'}
                  </p>
                  <p className="text-stone-700">
                    {isAr
                      ? `من: ${incomingTransfer.fromEmail} · ينتهي في ${formatDateTime(incomingTransfer.expiresAt, locale)}`
                      : `From: ${incomingTransfer.fromEmail} · Expires ${formatDateTime(incomingTransfer.expiresAt, locale)}`}
                  </p>
                  {incomingTransfer.reason && (
                    <p className="text-stone-600">{incomingTransfer.reason}</p>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    data-testid="btn-accept-founder-transfer"
                    disabled={founderBusy}
                    onClick={() => void handleAcceptIncomingTransfer(incomingTransfer.id)}
                    className="min-h-[34px] px-3.5 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-50"
                  >
                    {isAr ? 'قبول نقل الملكية' : 'Accept Ownership'}
                  </button>
                  <button
                    type="button"
                    data-testid="btn-decline-founder-transfer"
                    disabled={founderBusy}
                    onClick={() => void handleDeclineIncomingTransfer(incomingTransfer.id)}
                    className="min-h-[34px] px-3 py-1.5 text-xs font-semibold text-[#B91C1C] bg-white border border-red-200 hover:bg-red-50 rounded-lg disabled:opacity-50"
                  >
                    {isAr ? 'رفض' : 'Decline'}
                  </button>
                </div>
              </div>
            )}

            {founderNotice && (
              <p role="status" className="text-xs font-semibold text-[#15803D] bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
                {founderNotice}
              </p>
            )}
            {founderError && (
              <p role="alert" className="text-xs font-semibold text-[#B91C1C] bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                {founderError}
              </p>
            )}
          </div>
        )}
      </section>

      {/* Super Admin Governance Notice */}
      <div className="bg-white border border-stone-200 rounded-xl p-5 flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1 max-w-3xl">
          <h2 className="text-sm font-bold text-[#14171A] flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[#0F766E]" />
            <span>
              {isAr
                ? 'إدارة مشرفي مراجعة الملفات (المؤسس / المشرف الأعلى فقط)'
                : 'Profile Review Administrators (Founder / Super Admin Only)'}
            </span>
          </h2>
          <p className="text-xs text-stone-600 leading-relaxed">
            {isAr
              ? 'يمكن للمؤسس فقط تعيين دور مشرف مراجعة الملفات (PROFILE_REVIEW_ADMIN) لحسابات موثقة قائمة أو سحبه فوراً. هذا الدور محصور تماماً في مراجعة ملفات العملاء ومقدمي الخدمة ولا يملك أي صلاحية على المحافظ أو القيود المالية أو الرسوم أو Paymob أو إعدادات النظام.'
              : 'Only the Founder / Super Admin can assign or immediately revoke the restricted PROFILE_REVIEW_ADMIN role for existing verified accounts. This role is strictly isolated to profile reviews with zero access to wallets, ledgers, match fees, Paymob, or system settings.'}
          </p>
        </div>
        <div className="text-end shrink-0">
          <p className="text-[11px] text-stone-500">
            {isAr ? 'المشرفون النشطون' : 'Active Reviewers'}
          </p>
          <p className="text-2xl font-bold font-mono-num text-[#0F766E]" data-testid="active-reviewers-count">
            {activeAssignments.length}
          </p>
        </div>
      </div>

      {/* Assign New Profile Review Admin */}
      <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-[#14171A] flex items-center gap-1.5">
              <UserPlus className="w-4 h-4 text-[#0F766E]" />
              <span>{isAr ? 'تعيين مشرف مراجعة ملفات جديد' : 'Assign Profile Review Admin'}</span>
            </h3>
            <p className="text-xs text-stone-500">
              {isAr
                ? 'ابحث بالبريد الإلكتروني الموثق أو معرف الحساب (User ID) لتعيين دور PROFILE_REVIEW_ADMIN.'
                : 'Search an existing verified account by email or user ID to grant PROFILE_REVIEW_ADMIN.'}
            </p>
          </div>
          {isCloudSuperAdmin && (
            <button
              type="button"
              disabled={rolesBusy}
              onClick={() => void Promise.all([refreshCloudRoles(), refreshCloudSearch(searchQuery)])}
              className="min-h-[32px] px-2.5 py-1 text-xs font-semibold text-stone-700 bg-stone-50 hover:bg-stone-100 border border-stone-200 rounded-lg inline-flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${rolesBusy ? 'animate-spin' : ''}`} />
              <span>{isAr ? 'تحديث القائمة' : 'Refresh'}</span>
            </button>
          )}
        </div>
        {rolesError && (
          <p role="alert" className="text-xs font-semibold text-[#B91C1C] bg-red-50 border border-red-200 rounded-lg px-3 py-2">
            {rolesError}
          </p>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-stone-400 absolute start-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              data-testid="role-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={
                isAr ? 'ابحث بالبريد الإلكتروني أو معرف الحساب...' : 'Search by verified email or user ID...'
              }
              aria-label={isAr ? 'بحث في الحسابات الموثقة' : 'Search verified accounts'}
              className="w-full min-h-[38px] ps-9 pe-3 py-1.5 text-xs border border-stone-300 rounded-lg"
            />
          </div>
          <input
            type="text"
            data-testid="role-assign-note-input"
            value={assignNote}
            onChange={(e) => setAssignNote(e.target.value)}
            placeholder={
              isAr ? 'ملاحظة التعيين (اختياري)...' : 'Optional assignment note for audit log...'
            }
            aria-label={isAr ? 'ملاحظة التعيين' : 'Assignment note'}
            className="w-full min-h-[38px] px-3 py-1.5 text-xs border border-stone-300 rounded-lg"
          />
        </div>

        <div className="border border-stone-200 rounded-lg divide-y divide-stone-100 overflow-hidden">
          {searchResults.length === 0 ? (
            <div className="p-6 text-center text-xs text-stone-500">
              {isAr ? 'لا توجد حسابات مطابقة للبحث.' : 'No matching accounts found.'}
            </div>
          ) : (
            searchResults.map((acc) => {
              const alreadyAssigned = acc.currentAdminRole === 'PROFILE_REVIEW_ADMIN';
              const disabled =
                alreadyAssigned || !acc.emailVerified || acc.accountStatus !== 'ACTIVE';
              return (
                <div
                  key={acc.userId}
                  data-testid={`assignable-account-${acc.userId}`}
                  className="p-3.5 flex flex-wrap items-center justify-between gap-3 bg-white hover:bg-stone-50/70"
                >
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-xs font-bold text-[#14171A]">
                        {isAr ? acc.fullNameAr : acc.fullNameEn}
                      </p>
                      <span className="px-2 py-0.5 text-[11px] font-semibold bg-stone-100 text-stone-700 rounded border border-stone-200">
                        {labelUserRole(acc.baseUserRole, locale)}
                      </span>
                      <span
                        className={`px-2 py-0.5 text-[11px] font-semibold rounded border ${statusColorClass(
                          acc.accountStatus
                        )}`}
                      >
                        {labelAccountStatus(acc.accountStatus, locale)}
                      </span>
                    </div>
                    <p className="text-[11px] font-mono-num text-stone-500">
                      {acc.email} · {acc.userId}
                      {!acc.emailVerified && (
                        <span className="text-[#B91C1C] ms-2 font-semibold">
                          ({isAr ? 'البريد غير موثق' : 'Unverified email'})
                        </span>
                      )}
                    </p>
                  </div>

                  <button
                    type="button"
                    disabled={
                      disabled ||
                      Boolean(assigningUserId) ||
                      !resolveRoleAssignTargetIdentifier(acc)
                    }
                    data-testid={`btn-assign-role-${acc.userId}`}
                    onClick={() => void handleAssignRole(acc)}
                    className={`min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-lg whitespace-nowrap ${
                      alreadyAssigned
                        ? 'bg-emerald-50 text-[#15803D] border border-emerald-200 cursor-default'
                        : disabled || Boolean(assigningUserId) || !resolveRoleAssignTargetIdentifier(acc)
                        ? 'bg-stone-100 text-stone-400 border border-stone-200 cursor-not-allowed'
                        : 'bg-[#0F766E] hover:bg-[#0D655E] text-white'
                    }`}
                  >
                    {assigningUserId === acc.userId
                      ? isAr
                        ? 'جارٍ التعيين...'
                        : 'Assigning...'
                      : alreadyAssigned
                      ? isAr
                        ? 'مُعيّن بالفعل'
                        : 'Already Assigned'
                      : acc.accountStatus === 'PENDING_DELETION' ||
                        acc.accountStatus === 'DELETION_PROCESSING' ||
                        acc.accountStatus === 'DELETION_BLOCKED' ||
                        acc.accountStatus === 'DELETED'
                      ? isAr
                        ? 'مقفل للحذف'
                        : 'Deletion Locked'
                      : isAr
                      ? 'تعيين كمشرف مراجعة'
                      : 'Assign Review Role'}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Active Profile Review Admins List & Immediate Revocation */}
      <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-4">
        <h3 className="text-sm font-bold text-[#14171A] flex items-center gap-1.5">
          <ShieldAlert className="w-4 h-4 text-[#0F766E]" />
          <span>{isAr ? 'مشرفو مراجعة الملفات النشطون حالياً' : 'Currently Assigned Profile Review Admins'}</span>
        </h3>

        {revokeError && (
          <p
            role="alert"
            className="text-xs font-semibold text-[#B91C1C] bg-red-50 border border-red-200 rounded-lg px-3 py-2"
          >
            {revokeError}
          </p>
        )}

        {activeAssignments.length === 0 ? (
          <p className="text-xs text-stone-500">
            {isAr
              ? 'لا يوجد مشرفو مراجعة ملفات مُعيّنون حالياً. يمكنك تعيين حساب موثق من القسم أعلاه.'
              : 'No Profile Review Admins are currently assigned. Assign a verified account above.'}
          </p>
        ) : (
          <div className="space-y-3" data-testid="active-role-assignments-list">
            {activeAssignments.map((assignment) => (
              <div
                key={assignment.userId}
                data-testid={`active-assignment-${assignment.userId}`}
                className="p-4 rounded-xl border border-stone-200 bg-stone-50/50 space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-xs font-bold text-[#14171A]">
                        {isAr ? assignment.fullNameAr : assignment.fullNameEn}
                      </p>
                      <span className="px-2 py-0.5 text-[11px] font-semibold bg-teal-50 text-[#0F766E] border border-teal-200 rounded">
                        {labelAdminRole(assignment.adminRole, locale)}
                      </span>
                    </div>
                    <p className="text-[11px] font-mono-num text-stone-500">
                      {assignment.email} · {assignment.userId}
                    </p>
                    <p className="text-[11px] text-stone-500">
                      {isAr
                        ? `تم التعيين بواسطة ${assignment.assignedByName} في ${formatDateTime(
                            assignment.assignedAt,
                            locale
                          )}`
                        : `Assigned by ${assignment.assignedByName} on ${formatDateTime(
                            assignment.assignedAt,
                            locale
                          )}`}
                    </p>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    data-testid={`revoke-reason-${assignment.userId}`}
                    value={revokeReasonByUser[assignment.userId] ?? ''}
                    onChange={(e) => {
                      setRevokeReasonByUser((prev) => ({
                        ...prev,
                        [assignment.userId]: e.target.value,
                      }));
                      if (revokeError) setRevokeError(null);
                    }}
                    placeholder={
                      isAr
                        ? 'اكتب سبب سحب الصلاحية (إلزامي)...'
                        : 'Enter revocation reason (mandatory)...'
                    }
                    className="flex-1 min-h-[36px] px-3 py-1.5 text-xs bg-white border border-stone-300 rounded-lg"
                  />
                  <button
                    type="button"
                    data-testid={`btn-revoke-role-${assignment.userId}`}
                    onClick={() => handleTriggerRevoke(assignment)}
                    className="min-h-[36px] px-3.5 py-1.5 text-xs font-semibold text-white bg-[#B91C1C] hover:bg-[#991B1B] rounded-lg inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
                  >
                    <UserMinus className="w-3.5 h-3.5" />
                    <span>{isAr ? 'سحب الصلاحية فوراً' : 'Revoke Immediately'}</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Append-Only Role Assignment & Revocation History */}
      <section className="bg-white border border-stone-200 rounded-xl p-5 space-y-3.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-[#14171A] flex items-center gap-1.5">
            <History className="w-4 h-4 text-[#0F766E]" />
            <span>
              {isAr ? 'سجل تعيين وسحب الأدوار الإدارية' : 'Admin Role Assignment & Revocation History'}
            </span>
          </h3>
          <span className="text-xs font-mono-num text-stone-500">{roleHistory.length}</span>
        </div>

        {roleHistory.length === 0 ? (
          <p className="text-xs text-stone-500">
            {isAr
              ? 'لا توجد عمليات تعيين أو سحب مسجلة حتى الآن.'
              : 'No role assignment or revocation events recorded yet.'}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse" data-testid="role-history-table">
              <thead>
                <tr className="border-b border-stone-200 text-stone-500 text-start">
                  <th className="py-2 pe-3 font-semibold text-start">{isAr ? 'الإجراء' : 'Action'}</th>
                  <th className="py-2 pe-3 font-semibold text-start">{isAr ? 'الحساب المستهدف' : 'Target Account'}</th>
                  <th className="py-2 pe-3 font-semibold text-start">{isAr ? 'التحول' : 'Transition'}</th>
                  <th className="py-2 pe-3 font-semibold text-start">{isAr ? 'السبب' : 'Reason'}</th>
                  <th className="py-2 font-semibold text-start">{isAr ? 'التوقيت' : 'Timestamp'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {roleHistory.map((h) => (
                  <tr key={h.id}>
                    <td className="py-2.5 pe-3 whitespace-nowrap">
                      <span
                        className={`px-2 py-0.5 text-[11px] font-semibold rounded border ${
                          h.action === 'ASSIGNED'
                            ? 'bg-emerald-50 text-[#15803D] border-emerald-200'
                            : 'bg-red-50 text-[#B91C1C] border-red-200'
                        }`}
                      >
                        {h.action === 'ASSIGNED'
                          ? isAr
                            ? 'تعيين'
                            : 'Assigned'
                          : isAr
                          ? 'سحب'
                          : 'Revoked'}
                      </span>
                    </td>
                    <td className="py-2.5 pe-3">
                      <p className="font-semibold text-[#14171A]">{h.targetName}</p>
                      <p className="text-[11px] font-mono-num text-stone-500">{h.targetEmail}</p>
                    </td>
                    <td className="py-2.5 pe-3 whitespace-nowrap text-stone-600">
                      {labelAdminRole(h.previousRole, locale)} {isAr ? '←' : '→'}{' '}
                      {labelAdminRole(h.newRole, locale)}
                    </td>
                    <td className="py-2.5 pe-3 text-stone-700 max-w-xs">{h.reason}</td>
                    <td className="py-2.5 font-mono-num whitespace-nowrap text-stone-500">
                      {formatDateTime(h.createdAt, locale)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={Boolean(pendingRevoke)}
        locale={locale}
        tone="danger"
        title={isAr ? 'تأكيد سحب صلاحية مشرف المراجعة' : 'Confirm Immediate Role Revocation'}
        description={
          pendingRevoke
            ? isAr
              ? `سيتم سحب دور PROFILE_REVIEW_ADMIN من الحساب "${pendingRevoke.assignment.fullNameAr}" (${pendingRevoke.assignment.email}) بأثر فوري. السبب: "${pendingRevoke.reason}".`
              : `This will immediately revoke PROFILE_REVIEW_ADMIN from "${pendingRevoke.assignment.fullNameEn}" (${pendingRevoke.assignment.email}). Reason: "${pendingRevoke.reason}".`
            : ''
        }
        confirmLabel={
          isRevokingRole
            ? isAr
              ? 'جارٍ السحب...'
              : 'Revoking...'
            : isAr
            ? 'تأكيد السحب الفوري'
            : 'Confirm Revocation'
        }
        busy={isRevokingRole}
        onCancel={() => {
          if (!isRevokingRole) setPendingRevoke(null);
        }}
        onConfirm={() => void handleConfirmRevoke()}
      />
    </div>
  );
};
