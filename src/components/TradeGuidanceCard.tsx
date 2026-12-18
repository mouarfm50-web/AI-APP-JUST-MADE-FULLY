import React from 'react';
import { Info } from 'lucide-react';
import { resolveCategoryNotice } from '../domain/categories';
import type { Locale, ServiceCategory } from '../domain/types';

export interface TradeGuidanceCardProps {
  category: Pick<ServiceCategory, 'id' | 'nameAr' | 'nameEn' | 'noticeAr' | 'noticeEn'> | null | undefined;
  locale: Locale;
  testId?: string;
  compact?: boolean;
}

/**
 * Generic optional per-trade guidance card (`بطاقة توضيح`).
 * - Driven strictly by `category.noticeAr` / `category.noticeEn` (zero hardcoded trade IDs).
 * - Returns `null` cleanly when the trade has no guidance notice configured.
 * - Renders plain text only (XSS-safe; never uses `dangerouslySetInnerHTML`).
 */
export const TradeGuidanceCard: React.FC<TradeGuidanceCardProps> = ({
  category,
  locale,
  testId,
  compact = false,
}) => {
  const noticeText = resolveCategoryNotice(category, locale);
  if (!noticeText) return null;

  const isAr = locale === 'ar';
  const tradeTitle = category ? (isAr ? category.nameAr : category.nameEn) : '';

  return (
    <div
      role="note"
      data-testid={testId ?? `trade-guidance-card-${category?.id ?? 'unknown'}`}
      className={`rounded-xl border border-teal-200 bg-teal-50/70 flex items-start gap-2.5 text-stone-700 leading-relaxed ${
        compact ? 'p-3 text-xs' : 'p-3.5 text-xs sm:text-sm'
      }`}
    >
      <Info className="w-4 h-4 text-[#0F766E] shrink-0 mt-0.5" aria-hidden="true" />
      <div className="min-w-0 space-y-1">
        <p className="font-bold text-[#14171A] text-xs">
          {isAr
            ? `بطاقة توضيح${tradeTitle ? ` · ${tradeTitle}` : ''}`
            : `Trade Guidance${tradeTitle ? ` · ${tradeTitle}` : ''}`}
        </p>
        <p className="whitespace-pre-line break-words text-stone-700 text-xs leading-relaxed">
          {noticeText}
        </p>
      </div>
    </div>
  );
};
