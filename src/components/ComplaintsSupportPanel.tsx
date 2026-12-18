import React, { useMemo, useState } from 'react';
import { CheckCircle2, Headphones, MessageSquareText, Send } from 'lucide-react';
import {
  COMPLAINT_CATEGORIES,
  COMPLAINT_MESSAGE_MAX,
  COMPLAINT_MESSAGE_MIN,
  COMPLAINT_SUBJECT_MAX,
  COMPLAINT_SUBJECT_MIN,
} from '../domain/adminMessages';
import type {
  ComplaintCategory,
  ComplaintRecord,
  ComplaintUserRoleContext,
  Locale,
  MarketplaceState,
} from '../domain/types';
import {
  formatDateTime,
  labelComplaintCategory,
  labelComplaintStatus,
  statusColorClass,
} from '../i18n/translations';

interface ComplaintsSupportPanelProps {
  state: MarketplaceState;
  actorUid: string;
  roleContext: ComplaintUserRoleContext;
  complaints: ComplaintRecord[];
  locale: Locale;
  isSubmitting?: boolean;
  onSubmitComplaint: (payload: {
    category: ComplaintCategory;
    relatedJobId: string | null;
    subject: string;
    message: string;
    userRoleContext: ComplaintUserRoleContext;
  }) => Promise<{ ok: boolean; errorMessage?: string }>;
}

type SupportSubTab = 'submit' | 'history';

function statusChipClass(status: ComplaintRecord['status']): string {
  switch (status) {
    case 'REPLIED':
      return 'border-emerald-200 bg-emerald-50';
    case 'OPEN':
      return 'border-amber-200 bg-amber-50';
    case 'CLOSED':
    default:
      return 'border-stone-200 bg-stone-100';
  }
}

export const ComplaintsSupportPanel: React.FC<ComplaintsSupportPanelProps> = ({
  state,
  actorUid,
  roleContext,
  complaints,
  locale,
  isSubmitting = false,
  onSubmitComplaint,
}) => {
  const isAr = locale === 'ar';
  const [subTab, setSubTab] = useState<SupportSubTab>('submit');
  const [category, setCategory] = useState<ComplaintCategory>('JOB_MATCH_ISSUE');
  const [relatedJobId, setRelatedJobId] = useState<string>('');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);
  const [localBusy, setLocalBusy] = useState(false);

  const busy = isSubmitting || localBusy;

  // Build caller-owned job choices cleanly with friendly labels ONLY (zero raw IDs shown to user)
  const relatedJobOptions = useMemo(() => {
    const categoryNameById = new Map(
      state.categories.map((c) => [c.id, isAr ? c.nameAr : c.nameEn])
    );
    const seen = new Set<string>();
    const options: Array<{ jobId: string; label: string; createdAt: string }> = [];

    for (const job of state.jobs) {
      if (job.customerId !== actorUid || seen.has(job.id)) continue;
      seen.add(job.id);
      const catName = categoryNameById.get(job.craftId) ?? '';
      const label = catName ? `${job.title} — ${catName}` : job.title;
      options.push({ jobId: job.id, label, createdAt: job.createdAt });
    }

    for (const match of state.matches) {
      if (match.customerId !== actorUid && match.providerId !== actorUid) continue;
      if (seen.has(match.jobId)) continue;
      seen.add(match.jobId);
      const matchedJob = state.jobs.find((j) => j.id === match.jobId);
      const title = matchedJob?.title || match.jobTitle || (isAr ? 'طلب خدمة' : 'Service Request');
      const catName = categoryNameById.get(matchedJob?.craftId || match.craftId) ?? '';
      const label = catName ? `${title} — ${catName}` : title;
      options.push({
        jobId: match.jobId,
        label,
        createdAt: matchedJob?.createdAt || match.createdAt,
      });
    }

    return options.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [state.jobs, state.matches, state.categories, actorUid, isAr]);

  const myComplaints = useMemo(
    () =>
      [...complaints]
        .filter((c) => c.uid === actorUid)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    [complaints, actorUid]
  );

  const trimmedSubject = subject.trim();
  const trimmedMessage = message.trim();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFormError(null);
    setFormSuccess(null);

    if (
      trimmedSubject.length < COMPLAINT_SUBJECT_MIN ||
      trimmedSubject.length > COMPLAINT_SUBJECT_MAX
    ) {
      setFormError(
        isAr
          ? `يجب أن يتراوح عنوان الشكوى بين ${COMPLAINT_SUBJECT_MIN} و${COMPLAINT_SUBJECT_MAX} حرفاً.`
          : `Subject must be between ${COMPLAINT_SUBJECT_MIN} and ${COMPLAINT_SUBJECT_MAX} characters.`
      );
      return;
    }

    if (
      trimmedMessage.length < COMPLAINT_MESSAGE_MIN ||
      trimmedMessage.length > COMPLAINT_MESSAGE_MAX
    ) {
      setFormError(
        isAr
          ? `يجب أن تتراوح تفاصيل الشكوى بين ${COMPLAINT_MESSAGE_MIN} و${COMPLAINT_MESSAGE_MAX} حرفاً.`
          : `Details must be between ${COMPLAINT_MESSAGE_MIN} and ${COMPLAINT_MESSAGE_MAX} characters.`
      );
      return;
    }

    setLocalBusy(true);
    try {
      const res = await onSubmitComplaint({
        category,
        relatedJobId: relatedJobId.trim() || null,
        subject: trimmedSubject,
        message: trimmedMessage,
        userRoleContext: roleContext,
      });
      if (!res.ok) {
        setFormError(
          res.errorMessage ||
            (isAr ? 'تعذر إرسال الشكوى. يرجى المحاولة مرة أخرى.' : 'Unable to submit complaint.')
        );
        return;
      }
      setSubject('');
      setMessage('');
      setRelatedJobId('');
      setFormSuccess(
        isAr
          ? 'تم إرسال شكواك لإدارة المنصة بنجاح، وسنبلغك بالرد في رسائل الإدارة.'
          : 'Your complaint was submitted to Platform Admin. Replies will appear in Admin Messages.'
      );
      setSubTab('history');
    } finally {
      setLocalBusy(false);
    }
  };

  return (
    <section
      className="bg-white border border-stone-200 rounded-xl p-5 sm:p-6 space-y-5"
      data-testid="complaints-support-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-stone-100 pb-4">
        <div className="flex items-start gap-2.5">
          <Headphones className="w-5 h-5 text-[#0F766E] mt-0.5 shrink-0" />
          <div className="space-y-0.5">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? 'الشكاوى والدعم' : 'Complaints & Support'}
            </h2>
            <p className="text-xs text-stone-600">
              {isAr
                ? 'أرسل شكوى أو استفساراً مباشراً إلى إدارة المنصة وتابع حالة الردود هنا وفي رسائل الإدارة.'
                : 'Send a complaint or inquiry directly to Platform Admin and track official replies here and in Admin Messages.'}
            </p>
          </div>
        </div>

        <div
          role="tablist"
          aria-label={isAr ? 'أقسام الشكاوى والدعم' : 'Complaints & Support sections'}
          className="flex flex-wrap items-center gap-1 p-1 bg-stone-100 rounded-lg"
        >
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'submit'}
            data-testid="support-subtab-submit"
            onClick={() => setSubTab('submit')}
            className={`min-h-[34px] px-3 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap ${
              subTab === 'submit'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? 'إرسال شكوى' : 'Submit Complaint'}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'history'}
            data-testid="support-subtab-history"
            onClick={() => setSubTab('history')}
            className={`min-h-[34px] px-3 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap ${
              subTab === 'history'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            {isAr ? 'شكاواي السابقة' : 'My Past Complaints'} (
            <span className="font-mono-num">{myComplaints.length}</span>)
          </button>
        </div>
      </div>

      {formSuccess && (
        <div
          data-testid="complaint-submit-success"
          className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-[#15803D] font-medium flex items-center gap-2"
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{formSuccess}</span>
        </div>
      )}

      {subTab === 'submit' ? (
        <form onSubmit={handleSubmit} className="space-y-4 max-w-2xl" noValidate>
          {formError && (
            <div
              data-testid="complaint-submit-error"
              className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-[#B91C1C] font-medium"
            >
              {formError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label
                htmlFor="complaint-category-select"
                className="block text-xs font-semibold text-[#14171A]"
              >
                {isAr ? 'تصنيف الشكوى / الاستفسار' : 'Category'}
              </label>
              <select
                id="complaint-category-select"
                data-testid="complaint-category-select"
                value={category}
                disabled={busy}
                onChange={(e) => setCategory(e.target.value as ComplaintCategory)}
                className="w-full min-h-[40px] px-3 py-2 text-xs text-[#14171A] bg-white border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0F766E]/30 focus:border-[#0F766E]"
              >
                {COMPLAINT_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {labelComplaintCategory(cat, locale)}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="complaint-related-job-select"
                className="block text-xs font-semibold text-[#14171A]"
              >
                {isAr ? 'الطلب المرتبط (اختياري)' : 'Related Job (Optional)'}
              </label>
              <select
                id="complaint-related-job-select"
                data-testid="complaint-related-job-select"
                value={relatedJobId}
                disabled={busy}
                onChange={(e) => setRelatedJobId(e.target.value)}
                className="w-full min-h-[40px] px-3 py-2 text-xs text-[#14171A] bg-white border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0F766E]/30 focus:border-[#0F766E]"
              >
                <option value="">
                  {isAr ? 'غير مرتبط بطلب محدد' : 'Not linked to a specific job'}
                </option>
                {relatedJobOptions.map((opt) => (
                  <option key={opt.jobId} value={opt.jobId}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="complaint-subject-input"
                className="block text-xs font-semibold text-[#14171A]"
              >
                {isAr ? 'عنوان الشكوى' : 'Subject'}
              </label>
              <span className="text-[11px] text-stone-500 font-mono-num">
                {trimmedSubject.length}/{COMPLAINT_SUBJECT_MAX}
              </span>
            </div>
            <input
              id="complaint-subject-input"
              data-testid="complaint-subject-input"
              type="text"
              value={subject}
              disabled={busy}
              maxLength={COMPLAINT_SUBJECT_MAX}
              onChange={(e) => {
                setSubject(e.target.value);
                if (formError) setFormError(null);
              }}
              placeholder={
                isAr
                  ? 'مثال: تأخر تحديث رصيد المحفظة بعد عملية الشحن'
                  : 'e.g., Wallet top-up balance confirmation delay'
              }
              className="w-full min-h-[40px] px-3 py-2 text-xs text-[#14171A] bg-white border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0F766E]/30 focus:border-[#0F766E]"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="complaint-message-textarea"
                className="block text-xs font-semibold text-[#14171A]"
              >
                {isAr ? 'تفاصيل الشكوى أو الاستفسار' : 'Details'}
              </label>
              <span className="text-[11px] text-stone-500 font-mono-num">
                {trimmedMessage.length}/{COMPLAINT_MESSAGE_MAX}
              </span>
            </div>
            <textarea
              id="complaint-message-textarea"
              data-testid="complaint-message-textarea"
              rows={5}
              value={message}
              disabled={busy}
              maxLength={COMPLAINT_MESSAGE_MAX}
              onChange={(e) => {
                setMessage(e.target.value);
                if (formError) setFormError(null);
              }}
              placeholder={
                isAr
                  ? 'اكتب وصفاً واضحاً للمشكلة أو الاستفسار ليتمكن فريق الإدارة من مساعدتك بسرعة...'
                  : 'Describe the issue or request clearly so Platform Admin can review and reply...'
              }
              className="w-full px-3 py-2.5 text-xs text-[#14171A] bg-white border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0F766E]/30 focus:border-[#0F766E]"
            />
            <p className="text-[11px] text-stone-500">
              {isAr
                ? `الحد الأدنى ${COMPLAINT_MESSAGE_MIN} أحرف • بحد أقصى 5 شكاوى يومياً.`
                : `Minimum ${COMPLAINT_MESSAGE_MIN} characters • Up to 5 submissions per UTC day.`}
            </p>
          </div>

          <div className="flex items-center justify-end pt-1">
            <button
              type="submit"
              data-testid="complaint-submit-btn"
              disabled={busy}
              className="min-h-[40px] px-4 py-2 text-xs font-semibold text-white bg-[#0F766E] hover:bg-teal-800 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg inline-flex items-center gap-2"
            >
              <Send className="w-3.5 h-3.5" />
              <span>
                {busy
                  ? isAr
                    ? 'جاري الإرسال...'
                    : 'Submitting...'
                  : isAr
                  ? 'إرسال الشكوى'
                  : 'Submit Complaint'}
              </span>
            </button>
          </div>
        </form>
      ) : (
        <div className="space-y-3" data-testid="my-complaints-history">
          {myComplaints.length === 0 ? (
            <div className="py-10 px-4 text-center space-y-1.5 border border-dashed border-stone-200 rounded-xl bg-stone-50/50">
              <MessageSquareText className="w-6 h-6 text-stone-400 mx-auto" />
              <p className="text-sm font-semibold text-[#14171A]">
                {isAr ? 'لم ترسل أي شكاوى بعد' : 'No submitted complaints yet'}
              </p>
              <p className="text-xs text-stone-500">
                {isAr
                  ? 'عند وجود أي مشكلة في الطلبات أو المحفظة يمكنك إرسال شكوى من تبويب إرسال شكوى.'
                  : 'Use Submit Complaint whenever you need assistance from Platform Admin.'}
              </p>
            </div>
          ) : (
            myComplaints.map((cmp) => (
              <article
                key={cmp.id}
                data-testid={`my-complaint-card-${cmp.id}`}
                className="border border-stone-200 rounded-xl p-4 space-y-3 bg-white"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`px-2 py-0.5 text-[11px] font-bold rounded-md border ${statusChipClass(
                        cmp.status
                      )} ${statusColorClass(cmp.status)}`}
                    >
                      {labelComplaintStatus(cmp.status, locale)}
                    </span>
                    <span className="px-2 py-0.5 text-[11px] font-medium rounded-md border border-stone-200 bg-stone-50 text-stone-700">
                      {labelComplaintCategory(cmp.category, locale)}
                    </span>
                  </div>
                  <span className="text-[11px] text-stone-400 font-mono-num">
                    {formatDateTime(cmp.createdAt, locale)}
                  </span>
                </div>

                <div className="space-y-1">
                  <h3 className="text-sm font-bold text-[#14171A] break-words">{cmp.subject}</h3>
                  {cmp.relatedJobSummary && (
                    <p className="text-xs text-[#0F766E] font-medium">
                      {isAr ? 'الطلب المرتبط:' : 'Related Job:'} {cmp.relatedJobSummary}
                    </p>
                  )}
                </div>

                <p className="text-xs text-stone-700 leading-relaxed whitespace-pre-wrap break-words">
                  {cmp.message}
                </p>

                {cmp.adminReply && (
                  <div className="rounded-lg bg-teal-50/60 border border-teal-200 p-3 space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-bold text-[#0F766E]">
                        {isAr ? 'رد الإدارة الرسمي' : 'Official Admin Reply'}
                      </span>
                      {cmp.repliedAt && (
                        <span className="text-[11px] text-stone-500 font-mono-num">
                          {formatDateTime(cmp.repliedAt, locale)}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-[#14171A] leading-relaxed whitespace-pre-wrap break-words">
                      {cmp.adminReply}
                    </p>
                  </div>
                )}
              </article>
            ))
          )}
        </div>
      )}
    </section>
  );
};
