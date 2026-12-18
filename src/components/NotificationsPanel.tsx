import React, { useEffect, useState } from 'react';
import { Bell, Check, Headphones, MailCheck, ShieldCheck, X } from 'lucide-react';
import type { AdminMessageRecord, AppNotification, Locale } from '../domain/types';
import {
  formatDateTime,
  labelAdminMessageCategory,
  labelAdminMessageDecision,
} from '../i18n/translations';

export type NotificationsDrawerTab = 'alerts' | 'admin_messages';

interface NotificationsPanelProps {
  notifications: AppNotification[];
  adminMessages: AdminMessageRecord[];
  locale: Locale;
  initialTab?: NotificationsDrawerTab;
  onClose: () => void;
  onMarkAllRead: () => void;
  onMarkAdminMessageRead: (messageId: string) => void;
  onMarkAllAdminMessagesRead: () => void;
  onOpenSupport?: () => void;
}

function decisionChipClass(decision: AdminMessageRecord['decision']): string {
  switch (decision) {
    case 'APPROVED':
      return 'border-emerald-200 bg-emerald-50 text-[#15803D]';
    case 'REJECTED':
      return 'border-rose-200 bg-rose-50 text-[#B91C1C]';
    case 'REPLIED':
      return 'border-teal-200 bg-teal-50 text-[#0F766E]';
    case 'INFO':
    default:
      return 'border-amber-200 bg-amber-50 text-[#B45309]';
  }
}

export const NotificationsPanel: React.FC<NotificationsPanelProps> = ({
  notifications,
  adminMessages,
  locale,
  initialTab = 'alerts',
  onClose,
  onMarkAllRead,
  onMarkAdminMessageRead,
  onMarkAllAdminMessagesRead,
  onOpenSupport,
}) => {
  const isAr = locale === 'ar';
  const [activeTab, setActiveTab] = useState<NotificationsDrawerTab>(initialTab);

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

  const unreadAlertsCount = notifications.filter((n) => !n.read).length;
  const unreadAdminCount = adminMessages.filter((m) => !m.readAt).length;

  return (
    <div
      className="fixed inset-0 z-50 bg-stone-950/35 flex justify-end h-[100dvh] overscroll-contain"
      role="dialog"
      aria-modal="true"
      aria-label={isAr ? 'الإشعارات' : 'Notifications'}
      onClick={onClose}
    >
      <div
        className="w-full max-w-md bg-white h-[100dvh] flex flex-col border-s border-stone-200 overscroll-contain"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-stone-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Bell className="w-4 h-4 text-[#0F766E] shrink-0" />
            <h2 className="text-base font-bold text-[#14171A] truncate">
              {isAr ? 'مركز الإشعارات' : 'Notifications'}
            </h2>
          </div>
          <div className="flex items-center gap-2">
            {activeTab === 'alerts' && unreadAlertsCount > 0 && (
              <button
                type="button"
                data-testid="notif-mark-all-alerts-btn"
                onClick={onMarkAllRead}
                className="min-h-[34px] px-2.5 py-1 text-xs font-semibold text-[#0F766E] hover:bg-stone-100 rounded-md inline-flex items-center gap-1 whitespace-nowrap"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{isAr ? 'تحديد الكل كمقروء' : 'Mark all read'}</span>
              </button>
            )}
            {activeTab === 'admin_messages' && unreadAdminCount > 0 && (
              <button
                type="button"
                data-testid="notif-mark-all-admin-btn"
                onClick={onMarkAllAdminMessagesRead}
                className="min-h-[34px] px-2.5 py-1 text-xs font-semibold text-[#0F766E] hover:bg-stone-100 rounded-md inline-flex items-center gap-1 whitespace-nowrap"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{isAr ? 'تحديد الكل كمقروء' : 'Mark all read'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label={isAr ? 'إغلاق الإشعارات' : 'Close notifications'}
              className="min-h-[34px] min-w-[34px] flex items-center justify-center p-1.5 text-stone-500 hover:text-[#14171A] rounded-lg hover:bg-stone-100"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Drawer Sub-Tabs */}
        <div
          role="tablist"
          aria-label={isAr ? 'أقسام الإشعارات' : 'Notification sections'}
          className="px-5 py-2.5 bg-stone-50 border-b border-stone-200 grid grid-cols-2 gap-1.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'alerts'}
            data-testid="notif-tab-alerts"
            onClick={() => setActiveTab('alerts')}
            className={`min-h-[36px] px-3 py-1.5 text-xs font-semibold rounded-md inline-flex items-center justify-center gap-1.5 transition-colors ${
              activeTab === 'alerts'
                ? 'bg-white text-[#14171A] border border-stone-200 shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            <span>{isAr ? 'التنبيهات' : 'Alerts'}</span>
            {unreadAlertsCount > 0 && (
              <span className="px-1.5 py-0.5 text-[11px] font-bold bg-[#0F766E] text-white rounded-md font-mono-num">
                {unreadAlertsCount}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'admin_messages'}
            data-testid="notif-tab-admin-messages"
            onClick={() => setActiveTab('admin_messages')}
            className={`min-h-[36px] px-3 py-1.5 text-xs font-semibold rounded-md inline-flex items-center justify-center gap-1.5 transition-colors ${
              activeTab === 'admin_messages'
                ? 'bg-white text-[#14171A] border border-stone-200 shadow-xs'
                : 'text-stone-600 hover:text-[#14171A]'
            }`}
          >
            <span>{isAr ? 'رسائل الإدارة' : 'Admin Messages'}</span>
            {unreadAdminCount > 0 && (
              <span
                data-testid="notif-admin-unread-badge"
                className="px-1.5 py-0.5 text-[11px] font-bold bg-[#B45309] text-white rounded-md font-mono-num"
              >
                {unreadAdminCount}
              </span>
            )}
          </button>
        </div>

        {/* Tab Body */}
        <div className="flex-1 overflow-y-auto pb-[max(1rem,env(safe-area-inset-bottom))]">
          {activeTab === 'alerts' ? (
            <div className="divide-y divide-stone-100">
              {notifications.length === 0 ? (
                <p className="py-12 px-5 text-center text-sm text-stone-500">
                  {isAr ? 'لا توجد تنبيهات تشغيلية لهذا الحساب بعد.' : 'No operational alerts for this account yet.'}
                </p>
              ) : (
                notifications.map((item) => (
                  <div
                    key={item.id}
                    className={`px-5 py-4 space-y-1 ${!item.read ? 'bg-teal-50/40' : 'bg-white'}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p className="text-sm font-semibold text-[#14171A]">
                        {isAr ? item.titleAr : item.titleEn}
                      </p>
                      <span className="text-[11px] text-stone-400 font-mono-num shrink-0">
                        {formatDateTime(item.createdAt, locale)}
                      </span>
                    </div>
                    <p className="text-xs text-stone-600 leading-relaxed whitespace-pre-wrap break-words">
                      {isAr ? item.bodyAr : item.bodyEn}
                    </p>
                  </div>
                ))
              )}
            </div>
          ) : (
            <div className="p-4 space-y-3" data-testid="admin-messages-inbox">
              <div className="px-3.5 py-2.5 rounded-lg bg-stone-50 border border-stone-200 flex items-center gap-2 text-xs text-stone-700">
                <ShieldCheck className="w-4 h-4 text-[#0F766E] shrink-0" />
                <span className="font-medium">
                  {isAr
                    ? 'للقراءة فقط — رسائل رسمية من إدارة المنصة'
                    : 'Read-only — Official messages from Platform Admin'}
                </span>
              </div>

              {adminMessages.length === 0 ? (
                <div className="py-10 px-4 text-center space-y-1.5 border border-dashed border-stone-200 rounded-xl bg-stone-50/50">
                  <MailCheck className="w-6 h-6 text-stone-400 mx-auto" />
                  <p className="text-sm font-semibold text-[#14171A]">
                    {isAr ? 'لا توجد رسائل رسمية من الإدارة بعد' : 'No official admin messages yet'}
                  </p>
                  <p className="text-xs text-stone-500">
                    {isAr
                      ? 'تظهر هنا قرارات مراجعة التوثيق وطلبات تغيير الفئات والردود الرسمية على الشكاوى.'
                      : 'Profile review decisions, trade change outcomes, and official complaint replies appear here.'}
                  </p>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {adminMessages.map((msg) => {
                    const isUnread = !msg.readAt;
                    return (
                      <article
                        key={msg.id}
                        data-testid={`admin-message-card-${msg.id}`}
                        className={`rounded-xl border p-3.5 space-y-2 transition-colors ${
                          isUnread
                            ? 'border-teal-300 bg-teal-50/35'
                            : 'border-stone-200 bg-white'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`px-2 py-0.5 text-[11px] font-bold rounded-md border ${decisionChipClass(
                                msg.decision
                              )}`}
                            >
                              {labelAdminMessageDecision(msg.decision, locale)}
                            </span>
                            <span className="px-2 py-0.5 text-[11px] font-medium rounded-md border border-stone-200 bg-stone-50 text-stone-700">
                              {labelAdminMessageCategory(msg.category, locale)}
                            </span>
                            {isUnread && (
                              <span className="px-1.5 py-0.5 text-[10px] font-bold rounded-md bg-[#0F766E] text-white">
                                {isAr ? 'جديد' : 'New'}
                              </span>
                            )}
                          </div>
                          <span className="text-[11px] text-stone-400 font-mono-num shrink-0">
                            {formatDateTime(msg.createdAt, locale)}
                          </span>
                        </div>

                        <h3 className="text-sm font-bold text-[#14171A] leading-snug break-words">
                          {isAr ? msg.subjectAr : msg.subjectEn}
                        </h3>

                        <p className="text-xs text-stone-700 leading-relaxed whitespace-pre-wrap break-words bg-stone-50/80 border border-stone-100 rounded-lg p-2.5">
                          {msg.body}
                        </p>

                        {isUnread && (
                          <div className="flex justify-end pt-0.5">
                            <button
                              type="button"
                              data-testid={`mark-admin-msg-read-${msg.id}`}
                              onClick={() => onMarkAdminMessageRead(msg.id)}
                              className="min-h-[30px] px-2.5 py-1 text-[11px] font-semibold text-[#0F766E] hover:bg-teal-50 border border-teal-200 rounded-md inline-flex items-center gap-1"
                            >
                              <Check className="w-3 h-3" />
                              <span>{isAr ? 'تحديد كمقروء' : 'Mark as read'}</span>
                            </button>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Bottom Support CTA Footer */}
        {onOpenSupport && (
          <div className="px-5 py-3.5 border-t border-stone-200 bg-stone-50 pb-[max(0.875rem,env(safe-area-inset-bottom))]">
            <button
              type="button"
              data-testid="notif-open-support-cta"
              onClick={() => {
                onClose();
                onOpenSupport();
              }}
              className="w-full min-h-[40px] px-3.5 py-2 text-xs font-semibold text-[#0F766E] bg-white hover:bg-teal-50/60 border border-teal-200 rounded-lg inline-flex items-center justify-center gap-2 transition-colors"
            >
              <Headphones className="w-4 h-4 shrink-0" />
              <span>
                {isAr
                  ? 'لديك استفسار؟ تواصل عبر الشكاوى والدعم'
                  : 'Need help? Open Complaints & Support'}
              </span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
