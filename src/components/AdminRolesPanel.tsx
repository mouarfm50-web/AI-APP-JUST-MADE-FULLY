import React, { useMemo, useState } from 'react';
import { History, Search, ShieldAlert, ShieldCheck, UserMinus, UserPlus } from 'lucide-react';
import {
  searchAssignableAccounts,
  type AdminActorIdentity,
} from '../domain/profileReview';
import type { AdminRoleAssignment, Locale, MarketplaceState } from '../domain/types';
import {
  formatDateTime,
  labelAccountStatus,
  labelAdminRole,
  labelUserRole,
  statusColorClass,
} from '../i18n/translations';
import { ConfirmDialog } from './ConfirmDialog';

interface AdminRolesPanelProps {
  state: MarketplaceState;
  actor: AdminActorIdentity;
  locale: Locale;
  onAssignProfileReviewAdmin: (payload: {
    targetIdentifier: string;
    reason?: string;
  }) => void;
  onRevokeProfileReviewAdmin: (payload: {
    targetUserId: string;
    reason: string;
  }) => void;
}

export const AdminRolesPanel: React.FC<AdminRolesPanelProps> = ({
  state,
  actor,
  locale,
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

  const searchResults = useMemo(() => {
    const res = searchAssignableAccounts(state, { actor, query: searchQuery });
    return res.ok ? res.data : [];
  }, [state, actor, searchQuery]);

  const activeAssignments = useMemo(
    () => (state.adminRoleAssignments ?? []).filter((a) => a.status === 'ACTIVE'),
    [state.adminRoleAssignments]
  );

  const roleHistory = state.adminRoleHistory ?? [];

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

  const handleConfirmRevoke = () => {
    if (!pendingRevoke) return;
    onRevokeProfileReviewAdmin({
      targetUserId: pendingRevoke.assignment.userId,
      reason: pendingRevoke.reason,
    });
    setRevokeReasonByUser((prev) => ({
      ...prev,
      [pendingRevoke.assignment.userId]: '',
    }));
    setPendingRevoke(null);
  };

  return (
    <div className="space-y-6" data-testid="admin-roles-panel">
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
                    disabled={disabled}
                    data-testid={`btn-assign-role-${acc.userId}`}
                    onClick={() => {
                      onAssignProfileReviewAdmin({
                        targetIdentifier: acc.email,
                        reason: assignNote.trim() || undefined,
                      });
                      setAssignNote('');
                    }}
                    className={`min-h-[36px] px-3.5 py-1.5 text-xs font-semibold rounded-lg whitespace-nowrap ${
                      alreadyAssigned
                        ? 'bg-emerald-50 text-[#15803D] border border-emerald-200 cursor-default'
                        : disabled
                        ? 'bg-stone-100 text-stone-400 border border-stone-200 cursor-not-allowed'
                        : 'bg-[#0F766E] hover:bg-[#0D655E] text-white'
                    }`}
                  >
                    {alreadyAssigned
                      ? isAr
                        ? 'مُعيّن بالفعل'
                        : 'Already Assigned'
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
                    <td className="py-2.5 pe-3 font-mono-num whitespace-nowrap text-stone-600">
                      {h.previousRole} → {h.newRole}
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
        confirmLabel={isAr ? 'تأكيد السحب الفوري' : 'Confirm Revocation'}
        onCancel={() => setPendingRevoke(null)}
        onConfirm={handleConfirmRevoke}
      />
    </div>
  );
};
