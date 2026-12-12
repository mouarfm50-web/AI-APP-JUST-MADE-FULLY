import React, { useEffect } from 'react';
import { Check, X } from 'lucide-react';
import type { AppNotification, Locale } from '../domain/types';
import { formatDateTime } from '../i18n/translations';

interface NotificationsPanelProps {
  notifications: AppNotification[];
  locale: Locale;
  onClose: () => void;
  onMarkAllRead: () => void;
}

export const NotificationsPanel: React.FC<NotificationsPanelProps> = ({
  notifications,
  locale,
  onClose,
  onMarkAllRead,
}) => {
  const isAr = locale === 'ar';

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
          <h2 className="text-base font-bold text-[#14171A]">
            {isAr ? 'مركز الإشعارات' : 'Notifications'}
          </h2>
          <div className="flex items-center gap-2">
            {notifications.some((n) => !n.read) && (
              <button
                type="button"
                onClick={onMarkAllRead}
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

        <div className="flex-1 overflow-y-auto divide-y divide-stone-100 pb-[max(1rem,env(safe-area-inset-bottom))]">
          {notifications.length === 0 ? (
            <p className="py-12 text-center text-sm text-stone-500">
              {isAr ? 'لا توجد إشعارات لهذا الحساب بعد.' : 'No notifications for this account yet.'}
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
                <p className="text-xs text-stone-600 leading-relaxed">
                  {isAr ? item.bodyAr : item.bodyEn}
                </p>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
