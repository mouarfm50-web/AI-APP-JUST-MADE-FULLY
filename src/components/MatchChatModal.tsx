import React, { useEffect, useState } from 'react';
import { MapPin, Phone, Send, Star, X } from 'lucide-react';
import type { AccountStatus, Locale, MarketplaceState, MatchRecord } from '../domain/types';
import { isMatchChatExpired } from '../domain/chatLifecycle';
import {
  WALKING_DELIVERY_COPY,
  formatPurchaseCashTier,
  isWalkingDeliveryCategory,
} from '../domain/walkingDelivery';
import { formatDateTime, formatEgp } from '../i18n/translations';

interface MatchChatModalProps {
  state: MarketplaceState;
  match: MatchRecord;
  viewerRole: 'CUSTOMER' | 'PROVIDER';
  viewerId: string;
  viewerAccountStatus: AccountStatus;
  locale: Locale;
  nowMs: number;
  onClose: () => void;
  onSendMessage: (matchId: string, body: string) => Promise<boolean | void> | boolean | void;
  onSubmitReview?: (matchId: string, rating: number, comment: string) => Promise<boolean | void> | boolean | void;
}

export const MatchChatModal: React.FC<MatchChatModalProps> = ({
  state,
  match,
  viewerRole,
  viewerId,
  viewerAccountStatus,
  locale,
  nowMs,
  onClose,
  onSendMessage,
  onSubmitReview,
}) => {
  const isAr = locale === 'ar';
  const [messageBody, setMessageBody] = useState('');
  const [isSendingMessage, setIsSendingMessage] = useState(false);
  const [rating, setRating] = useState<number>(5);
  const [comment, setComment] = useState('');
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [isSubmittingReview, setIsSubmittingReview] = useState(false);

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKey);
    };
  }, [onClose]);

  const job = state.jobs.find((j) => j.id === match.jobId);
  const customer = state.customers.find((c) => c.id === match.customerId);
  const provider = state.providers.find((p) => p.id === match.providerId);
  const messages = state.chatMessages.filter((m) => m.matchId === match.id);
  const existingReview = state.reviews.find((r) => r.matchId === match.id);
  const chatExpired = isMatchChatExpired(match.communicationWindowUntil, nowMs);
  const windowOpen = !chatExpired;
  const canSend = viewerAccountStatus === 'ACTIVE' && windowOpen;

  const counterpartName =
    (viewerRole === 'CUSTOMER'
      ? (isAr ? provider?.fullNameAr : provider?.fullNameEn) || match.providerDisplayName
      : (isAr ? customer?.fullNameAr : customer?.fullNameEn) || match.customerDisplayName) ||
    (viewerRole === 'CUSTOMER'
      ? isAr
        ? 'مقدم الخدمة'
        : 'Provider'
      : isAr
        ? 'العميل'
        : 'Customer');

  const counterpartPhone =
    (viewerRole === 'CUSTOMER' ? match.providerPhoneRevealed : match.customerPhoneRevealed) ||
    (isAr ? 'غير متوفر' : 'Unavailable');

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSendingMessage || !canSend || !messageBody.trim()) return;
    setIsSendingMessage(true);
    try {
      const result = await onSendMessage(match.id, messageBody);
      if (result !== false) {
        setMessageBody('');
      }
    } finally {
      setIsSendingMessage(false);
    }
  };

  const handleReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSubmitReview || isSubmittingReview) return;
    if (comment.trim().length > 600) {
      setReviewError(
        isAr ? 'الحد الأقصى للتعليق هو 600 حرف.' : 'Review comment must be 600 characters or less.'
      );
      return;
    }
    setReviewError(null);
    setIsSubmittingReview(true);
    try {
      const result = await onSubmitReview(match.id, rating, comment.trim());
      if (result !== false) {
        setComment('');
      }
    } finally {
      setIsSubmittingReview(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-stone-950/40 flex justify-end h-[100dvh] overscroll-contain"
      role="dialog"
      aria-modal="true"
      aria-label={isAr ? 'تفاصيل ومحادثة المطابقة' : 'Match Details & Chat'}
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl bg-white h-[100dvh] flex flex-col border-s border-stone-200 overscroll-contain"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-stone-200 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-xs text-stone-500 font-mono-num">
              {isAr ? 'مطابقة' : 'Match'} #{match.id.split('_').pop()?.toUpperCase() ?? match.id.slice(-4).toUpperCase()} · {formatDateTime(match.createdAt, locale)}
            </p>
            <h2 className="text-base font-bold text-[#14171A] truncate mt-0.5">
              {job?.title ?? match.jobTitle ?? (isAr ? 'مطابقة نشطة' : 'Active Match')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={isAr ? 'إغلاق المحادثة' : 'Close match drawer'}
            className="min-h-[36px] min-w-[36px] flex items-center justify-center p-2 text-stone-500 hover:text-[#14171A] rounded-lg hover:bg-stone-100 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Contact, Revealed Address & Commercial Breakdown */}
        <div className="px-5 py-4 bg-stone-50 border-b border-stone-200 space-y-3 shrink-0 max-h-[38dvh] sm:max-h-none overflow-y-auto overscroll-contain">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs text-stone-500">
                {viewerRole === 'CUSTOMER'
                  ? isAr
                    ? 'مقدم الخدمة المطابق'
                    : 'Matched Provider'
                  : isAr
                  ? 'العميل'
                  : 'Customer'}
              </p>
              <p className="text-sm font-bold text-[#14171A]">{counterpartName}</p>
            </div>
            <div className="flex items-center gap-2 text-sm font-mono-num font-semibold text-[#0F766E]">
              <Phone className="w-4 h-4" />
              <span dir="ltr">{counterpartPhone}</span>
            </div>
          </div>

          {job?.addressDetails && (
            <div className="flex items-start gap-2 text-xs text-stone-700 bg-white border border-stone-200 rounded-lg px-3 py-2">
              <MapPin className="w-3.5 h-3.5 text-[#0F766E] shrink-0 mt-0.5" />
              <div>
                <span className="font-semibold text-[#14171A]">
                  {isAr ? 'العنوان المكشوف للزيارة: ' : 'Revealed Service Address: '}
                </span>
                <span>{job.addressDetails}</span>
              </div>
            </div>
          )}

          {isWalkingDeliveryCategory(job?.craftId ?? match.craftId) && (
            <div className="space-y-2">
              {(typeof job?.deliveryFeeEgp === 'number' || job?.purchaseCashTier) && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs bg-white border border-stone-200 rounded-lg px-3 py-2 text-stone-700">
                  {typeof job?.deliveryFeeEgp === 'number' && (
                    <span>
                      {isAr ? 'أجر التوصيل المقترح:' : 'Suggested delivery fee:'}{' '}
                      <strong className="font-mono-num text-[#14171A]">
                        {formatEgp(job.deliveryFeeEgp, locale)}
                      </strong>
                    </span>
                  )}
                  {typeof job?.deliveryFeeEgp === 'number' && job?.purchaseCashTier && (
                    <span aria-hidden="true">·</span>
                  )}
                  {job?.purchaseCashTier && (
                    <span>
                      {isAr ? 'نقدية الشراء التقريبية:' : 'Approx. purchase cash:'}{' '}
                      <strong className="text-[#14171A]">
                        {formatPurchaseCashTier(job.purchaseCashTier, locale)}
                      </strong>
                    </span>
                  )}
                </div>
              )}

              {viewerRole === 'PROVIDER' && (
                <div
                  data-testid="match-chat-walking-invoice-tip"
                  className="bg-amber-50/80 border border-amber-200 rounded-lg px-3 py-2 text-xs text-amber-950 space-y-0.5"
                >
                  <p className="font-bold">
                    {isAr
                      ? WALKING_DELIVERY_COPY.invoiceTipTitleAr
                      : WALKING_DELIVERY_COPY.invoiceTipTitleEn}
                  </p>
                  <p className="text-amber-900 leading-relaxed">
                    {isAr
                      ? WALKING_DELIVERY_COPY.invoiceTipBodyAr
                      : WALKING_DELIVERY_COPY.invoiceTipBodyEn}
                  </p>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-stone-600 pt-2 border-t border-stone-200">
            <span>
              {isAr ? 'رسومك' : 'Your fee'}:{' '}
              <strong className="font-mono-num text-[#14171A]">
                {formatEgp(
                  viewerRole === 'CUSTOMER'
                    ? match.customerGrossFeeEgp
                    : match.providerGrossFeeEgp,
                  locale
                )}
              </strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {isAr ? 'التغطية الترويجية' : 'Promo coverage'}:{' '}
              <strong className="font-mono-num text-[#15803D]">
                {formatEgp(
                  viewerRole === 'CUSTOMER'
                    ? match.customerPromotionCoverageEgp
                    : match.providerPromotionCoverageEgp,
                  locale
                )}
              </strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {isAr ? 'الصافي المخصوم' : 'Net charged'}:{' '}
              <strong className="font-mono-num text-[#14171A]">
                {formatEgp(
                  viewerRole === 'CUSTOMER'
                    ? match.customerNetPaidEgp
                    : match.providerNetPaidEgp,
                  locale
                )}
              </strong>
            </span>
          </div>

          <p className="text-xs text-stone-500">
            {chatExpired
              ? isAr
                ? 'انتهت نافذة المحادثة في'
                : 'Chat window ended at'
              : isAr
              ? 'نافذة التواصل مفتوحة حتى'
              : 'Communication window open until'}
            :{' '}
            <span className="font-mono-num text-stone-700">
              {formatDateTime(match.communicationWindowUntil, locale)}
            </span>
          </p>
        </div>

        {/* Messages List */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 py-4 space-y-3">
          {messages.length === 0 ? (
            <p className="text-sm text-stone-500 text-center py-8">
              {isAr
                ? 'ابدأ التنسيق حول الموعد وتفاصيل التنفيذ هنا.'
                : 'Coordinate visit timing and execution details here.'}
            </p>
          ) : (
            messages.map((msg) => {
              const isMine = msg.senderId === viewerId;
              return (
                <div
                  key={msg.id}
                  className={`flex flex-col ${isMine ? 'items-end' : 'items-start'}`}
                >
                  <div
                    className={`max-w-[85%] rounded-xl px-3.5 py-2.5 text-sm ${
                      isMine
                        ? 'bg-[#0F766E] text-white'
                        : 'bg-stone-100 text-[#14171A] border border-stone-200'
                    }`}
                  >
                    <p className="whitespace-pre-wrap leading-relaxed">{msg.body}</p>
                  </div>
                  <span className="text-[11px] text-stone-400 font-mono-num mt-1">
                    {formatDateTime(msg.createdAt, locale)}
                  </span>
                </div>
              );
            })
          )}
        </div>

        {/* Chat Composer */}
        <form
          onSubmit={(e) => void handleSend(e)}
          className={`px-5 py-3 border-t border-stone-200 bg-white space-y-2 ${
            viewerRole === 'CUSTOMER' && onSubmitReview
              ? ''
              : 'pb-[max(0.75rem,env(safe-area-inset-bottom))]'
          }`}
        >
          {!canSend && (
            <div
              role="status"
              data-testid="match-chat-readonly-banner"
              className={
                viewerAccountStatus !== 'ACTIVE'
                  ? 'text-xs text-[#B91C1C] bg-red-50/80 border border-red-200 rounded-lg px-3 py-2'
                  : 'text-xs text-stone-800 bg-amber-50/80 border border-amber-200 rounded-lg px-3 py-2 font-medium'
              }
            >
              {viewerAccountStatus !== 'ACTIVE'
                ? isAr
                  ? 'الحساب معلق — المحادثة متاحة للقراءة فقط.'
                  : 'Account suspended — chat is read-only.'
                : isAr
                ? 'انتهت نافذة المحادثة — المحادثة متاحة للقراءة والتقييم فقط.'
                : 'The chat window has ended — this conversation is now read-only for review and rating.'}
            </div>
          )}
          <div className="flex items-center gap-2">
            <label htmlFor="match-chat-input" className="sr-only">
              {isAr ? 'اكتب رسالة' : 'Write a message'}
            </label>
            <input
              id="match-chat-input"
              type="text"
              value={messageBody}
              onChange={(e) => setMessageBody(e.target.value)}
              disabled={!canSend || isSendingMessage}
              placeholder={
                isAr ? 'اكتب رسالة للطرف الآخر...' : 'Write a message to coordinate...'
              }
              className="flex-1 min-h-[40px] px-3 py-2 text-sm border border-stone-300 rounded-lg disabled:bg-stone-100"
            />
            <button
              type="submit"
              data-testid="match-chat-send-btn"
              disabled={!canSend || !messageBody.trim() || isSendingMessage}
              className="min-h-[40px] px-4 py-2 text-sm font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg disabled:opacity-40 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Send className="w-4 h-4" />
              <span>
                {isSendingMessage
                  ? isAr
                    ? 'جاري الإرسال...'
                    : 'Sending...'
                  : isAr
                  ? 'إرسال'
                  : 'Send'}
              </span>
            </button>
          </div>
        </form>

        {/* Post-Match Review Section (Customer) */}
        {viewerRole === 'CUSTOMER' && onSubmitReview && (
          <div className="px-5 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] border-t border-stone-200 bg-stone-50 space-y-3">
            <h3 className="text-xs font-bold text-[#14171A]">
              {isAr ? 'تقييم الخدمة بعد المطابقة' : 'Post-Match Service Review'}
            </h3>
            {existingReview ? (
              <div className="text-xs text-stone-700 space-y-1">
                <div className="flex items-center gap-1 text-[#B45309] font-mono-num font-semibold">
                  <Star className="w-3.5 h-3.5 fill-current" />
                  <span>{existingReview.rating} / 5</span>
                  {existingReview.isHidden && (
                    <span className="text-[#B91C1C] ms-2">
                      ({isAr ? 'مخفي إدارياً' : 'Hidden by moderation'})
                    </span>
                  )}
                </div>
                <p className="text-stone-600">{existingReview.comment}</p>
              </div>
            ) : viewerAccountStatus !== 'ACTIVE' ? (
              <p className="text-xs text-[#B91C1C]">
                {isAr
                  ? 'الحساب معلق — لا يمكن إرسال تقييم جديد أثناء التعليق.'
                  : 'Account suspended — submitting new reviews is disabled.'}
              </p>
            ) : (
              <form onSubmit={(e) => void handleReview(e)} className="space-y-2.5">
                <div className="flex items-center gap-2">
                  <span className="text-xs text-stone-600">
                    {isAr ? 'التقييم:' : 'Rating:'}
                  </span>
                  <div className="flex items-center gap-1">
                    {[1, 2, 3, 4, 5].map((star) => (
                      <button
                        key={star}
                        type="button"
                        disabled={isSubmittingReview}
                        aria-label={`${star} ${isAr ? 'نجوم' : 'stars'}`}
                        onClick={() => setRating(star)}
                        className={`p-1.5 rounded ${
                          star <= rating ? 'text-[#B45309]' : 'text-stone-300'
                        }`}
                      >
                        <Star
                          className={`w-4 h-4 ${star <= rating ? 'fill-current' : ''}`}
                        />
                      </button>
                    ))}
                  </div>
                </div>
                {reviewError && (
                  <p className="text-xs text-[#B91C1C]" role="alert">
                    {reviewError}
                  </p>
                )}
                <div className="flex flex-col sm:flex-row gap-2">
                  <label htmlFor="review-comment-input" className="sr-only">
                    {isAr ? 'تعليق التقييم' : 'Review comment'}
                  </label>
                  <input
                    id="review-comment-input"
                    type="text"
                    value={comment}
                    disabled={isSubmittingReview}
                    onChange={(e) => setComment(e.target.value)}
                    placeholder={
                      isAr ? 'اكتب تقييمك لجودة الخدمة والالتزام...' : 'Share feedback on quality and punctuality...'
                    }
                    className="flex-1 min-h-[38px] px-3 py-1.5 text-xs bg-white border border-stone-300 rounded-lg disabled:bg-stone-100"
                  />
                  <button
                    type="submit"
                    data-testid="match-review-submit-btn"
                    disabled={isSubmittingReview}
                    className="min-h-[38px] px-3.5 py-1.5 text-xs font-semibold text-white bg-[#14171A] hover:bg-stone-800 rounded-lg whitespace-nowrap shrink-0 disabled:opacity-40"
                  >
                    {isSubmittingReview
                      ? isAr
                        ? 'جاري الإرسال...'
                        : 'Submitting...'
                      : isAr
                      ? 'إرسال التقييم'
                      : 'Submit Review'}
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
