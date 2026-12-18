import type { JobRequest, Locale, ServiceCategory, WalletLedgerEntry } from '../domain/types.ts';
import { labelLedgerType } from './translations.ts';

export interface LedgerTechnicalDetail {
  labelAr: string;
  labelEn: string;
  value: string;
  copyable?: boolean;
}

export interface FormattedLedgerDescription {
  title: string;
  subtitle?: string;
  details: LedgerTechnicalDetail[];
}

function findJobInfo(
  jobId: string,
  jobs?: ReadonlyArray<Pick<JobRequest, 'id' | 'title' | 'craftId'>>,
  categories?: ReadonlyArray<Pick<ServiceCategory, 'id' | 'nameAr' | 'nameEn'>>
): { title?: string; categoryNameAr?: string; categoryNameEn?: string } {
  if (!jobId || !jobs) return {};
  const job = jobs.find((j) => j.id === jobId);
  if (!job) return {};
  const cat = categories?.find((c) => c.id === job.craftId);
  return {
    title: job.title,
    categoryNameAr: cat?.nameAr,
    categoryNameEn: cat?.nameEn,
  };
}

function buildBaseDetails(
  entry: Pick<WalletLedgerEntry, 'id' | 'referenceId' | 'idempotencyKey'>
): LedgerTechnicalDetail[] {
  const details: LedgerTechnicalDetail[] = [];
  if (entry.id) {
    details.push({
      labelAr: 'رقم القيد',
      labelEn: 'Entry ID',
      value: entry.id,
      copyable: true,
    });
  }
  if (entry.referenceId) {
    details.push({
      labelAr: 'المرجع',
      labelEn: 'Reference ID',
      value: entry.referenceId,
      copyable: true,
    });
  }
  if (entry.idempotencyKey) {
    details.push({
      labelAr: 'مفتاح العملية',
      labelEn: 'Operation Key',
      value: entry.idempotencyKey,
      copyable: true,
    });
  }
  return details;
}

function dedupeDetails(items: LedgerTechnicalDetail[]): LedgerTechnicalDetail[] {
  const seen = new Set<string>();
  const out: LedgerTechnicalDetail[] = [];
  for (const item of items) {
    const key = `${item.labelEn}:${item.value}`;
    if (!item.value || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function formatCategorySubtitle(
  locale: Locale,
  info: { categoryNameAr?: string; categoryNameEn?: string }
): string | undefined {
  const name = locale === 'ar' ? info.categoryNameAr : info.categoryNameEn;
  return name && name.trim() ? name.trim() : undefined;
}

/**
 * Presentation-only formatter for wallet ledger entries.
 * Never mutates the underlying immutable `WalletLedgerEntry` record.
 * Maps known English/developer backend note templates to clean Arabic/English
 * user-facing descriptions and moves raw IDs into `details`.
 */
export function formatLedgerDescription(
  entry: WalletLedgerEntry,
  options: {
    locale: Locale;
    jobs?: ReadonlyArray<Pick<JobRequest, 'id' | 'title' | 'craftId'>>;
    categories?: ReadonlyArray<Pick<ServiceCategory, 'id' | 'nameAr' | 'nameEn'>>;
  }
): FormattedLedgerDescription {
  const { locale, jobs, categories } = options;
  const isAr = locale === 'ar';
  const rawEn = (entry.noteEn ?? '').trim();
  const rawAr = (entry.noteAr ?? '').trim();
  const primaryRaw = rawEn || rawAr;
  const extraDetails: LedgerTechnicalDetail[] = [];

  // 1. Customer Match Fee consumed on First-Valid-Accept for job <jobId>
  const custMatchFee = primaryRaw.match(
    /^Match Fee consumed on First-Valid-Accept for job\s+([a-zA-Z0-9_-]+)$/i
  );
  if (custMatchFee) {
    const jobId = custMatchFee[1];
    const info = findJobInfo(jobId, jobs, categories);
    extraDetails.push({ labelAr: 'رقم الطلب', labelEn: 'Request ID', value: jobId, copyable: true });
    return {
      title: info.title
        ? isAr
          ? `رسوم مطابقة للطلب: ${info.title}`
          : `Match fee for request: ${info.title}`
        : isAr
        ? 'رسوم مطابقة لطلب مقبول'
        : 'Match fee for accepted request',
      subtitle: formatCategorySubtitle(locale, info),
      details: dedupeDetails([...extraDetails, ...buildBaseDetails(entry)]),
    };
  }

  // 2. Provider Match Fee consumed on First-Valid-Accept for job <jobId>
  const provMatchFee = primaryRaw.match(
    /^Provider Match Fee consumed on First-Valid-Accept for job\s+([a-zA-Z0-9_-]+)$/i
  );
  if (provMatchFee) {
    const jobId = provMatchFee[1];
    const info = findJobInfo(jobId, jobs, categories);
    extraDetails.push({ labelAr: 'رقم الطلب', labelEn: 'Request ID', value: jobId, copyable: true });
    return {
      title: info.title
        ? isAr
          ? `رسوم قبول الطلب: ${info.title}`
          : `Match acceptance fee for request: ${info.title}`
        : isAr
        ? 'رسوم قبول طلب عميل'
        : 'Match acceptance fee for request',
      subtitle: formatCategorySubtitle(locale, info),
      details: dedupeDetails([...extraDetails, ...buildBaseDetails(entry)]),
    };
  }

  // 3. Temporary free-match gift credit (<promoId>) applied for job <jobId>
  const promoApplied = primaryRaw.match(
    /^Temporary free-match gift credit\s*\(([^)]+)\)\s*applied for job\s+([a-zA-Z0-9_-]+)$/i
  );
  if (promoApplied) {
    const promoId = promoApplied[1].trim();
    const jobId = promoApplied[2].trim();
    const info = findJobInfo(jobId, jobs, categories);
    extraDetails.push({ labelAr: 'رقم الهدية', labelEn: 'Gift ID', value: promoId, copyable: true });
    extraDetails.push({ labelAr: 'رقم الطلب', labelEn: 'Request ID', value: jobId, copyable: true });
    return {
      title: info.title
        ? isAr
          ? `تغطية هدية مطابقة مجانية للطلب: ${info.title}`
          : `Free-match gift coverage applied to request: ${info.title}`
        : isAr
        ? 'تغطية هدية مطابقة مجانية لطلب مقبول'
        : 'Free-match gift coverage applied to request',
      subtitle: formatCategorySubtitle(locale, info),
      details: dedupeDetails([...extraDetails, ...buildBaseDetails(entry)]),
    };
  }

  // 4. Paymob wallet top-up (<mode> · tx #<txId>) | Paymob wallet top-up (#<txId>) | Wallet top-up via Paymob (...)
  const paymobTopUpFull = primaryRaw.match(
    /^Paymob wallet top-up\s*\((SANDBOX|LIVE)\s*·\s*tx\s*#?([a-zA-Z0-9_-]+)\)$/i
  );
  if (paymobTopUpFull) {
    const mode = paymobTopUpFull[1].toUpperCase();
    const txId = paymobTopUpFull[2];
    extraDetails.push({
      labelAr: 'رقم عملية Paymob',
      labelEn: 'Paymob Tx ID',
      value: txId,
      copyable: true,
    });
    return {
      title:
        mode === 'SANDBOX'
          ? isAr
            ? 'شحن رصيد المحفظة عبر Paymob (تجريبي)'
            : 'Wallet top-up via Paymob (Sandbox)'
          : isAr
          ? 'شحن رصيد المحفظة عبر Paymob'
          : 'Wallet top-up via Paymob',
      details: dedupeDetails([...extraDetails, ...buildBaseDetails(entry)]),
    };
  }

  const paymobTopUpShort = primaryRaw.match(
    /^Paymob wallet top-up\s*\(#?([a-zA-Z0-9_-]+)\)$/i
  );
  if (paymobTopUpShort) {
    const txId = paymobTopUpShort[1];
    extraDetails.push({
      labelAr: 'رقم عملية Paymob',
      labelEn: 'Paymob Tx ID',
      value: txId,
      copyable: true,
    });
    return {
      title: isAr ? 'شحن رصيد المحفظة عبر Paymob' : 'Wallet top-up via Paymob',
      details: dedupeDetails([...extraDetails, ...buildBaseDetails(entry)]),
    };
  }

  const paymobTopUpVia = primaryRaw.match(/^Wallet top-up via Paymob\s*\(([^)]+)\)$/i);
  if (paymobTopUpVia) {
    return {
      title: isAr ? 'شحن رصيد المحفظة عبر Paymob' : 'Wallet top-up via Paymob',
      details: dedupeDetails([...buildBaseDetails(entry)]),
    };
  }

  // 5. Paymob post-settlement reversal / partial-recovery debit
  const paymobReversal = primaryRaw.match(
    /^Paymob\s+(REFUNDED|VOIDED)\s+(?:full wallet reversal|partial-recovery debit)\s*\(([^)]*tx\s*#?([a-zA-Z0-9_-]+))\)$/i
  );
  if (paymobReversal) {
    const kind = paymobReversal[1].toUpperCase();
    const txId = paymobReversal[3];
    extraDetails.push({
      labelAr: 'رقم عملية Paymob',
      labelEn: 'Paymob Tx ID',
      value: txId,
      copyable: true,
    });
    const kindAr = kind === 'REFUNDED' ? 'استرداد' : 'إلغاء';
    const kindEn = kind === 'REFUNDED' ? 'Refund' : 'Void';
    return {
      title: isAr
        ? `عكس عملية شحن Paymob (${kindAr})`
        : `Paymob top-up reversal (${kindEn})`,
      details: dedupeDetails([...extraDetails, ...buildBaseDetails(entry)]),
    };
  }

  // 6. Local simulated top-up rail
  if (
    /^Wallet top-up of [\d.,]+ EGP via payment rail$/i.test(primaryRaw) ||
    /^شحن محفظة بمبلغ [\d.,]+ ج\.م عبر بوابة الدفع$/i.test(rawAr)
  ) {
    return {
      title: isAr ? 'شحن رصيد المحفظة' : 'Wallet top-up',
      details: dedupeDetails([...buildBaseDetails(entry)]),
    };
  }

  // 7. Generic backend Top-up <amount> EGP fallback
  if (/^Top-up\s+[\d.,]+\s+EGP$/i.test(primaryRaw)) {
    return {
      title: isAr ? 'شحن رصيد المحفظة' : 'Wallet top-up',
      details: dedupeDetails([...buildBaseDetails(entry)]),
    };
  }

  // 8. Admin wallet adjustment (<signedAmount> EGP)
  const adminWalletAdj = primaryRaw.match(
    /^Admin wallet adjustment\s*\(([+-]?[\d.,]+\s*EGP)\)$/i
  );
  if (adminWalletAdj) {
    return {
      title: isAr ? 'تعديل إداري لرصيد المحفظة' : 'Admin wallet adjustment',
      details: dedupeDetails([...buildBaseDetails(entry)]),
    };
  }

  // 9. Admin TOP_UP / ADMIN_ADJUSTMENT / TECHNICAL_REFUND ledger entry (<signedAmount> EGP)
  const adminLedgerEntry = primaryRaw.match(
    /^Admin\s+(TOP_UP|ADMIN_ADJUSTMENT|TECHNICAL_REFUND)\s+ledger entry\s*\(([+-]?[\d.,]+\s*EGP)\)$/i
  );
  if (adminLedgerEntry) {
    const kind = adminLedgerEntry[1].toUpperCase();
    const title =
      kind === 'TOP_UP'
        ? isAr
          ? 'قيد شحن إداري للمحفظة'
          : 'Admin wallet top-up entry'
        : kind === 'TECHNICAL_REFUND'
        ? isAr
          ? 'استرداد تقني إداري للمحفظة'
          : 'Admin technical refund'
        : isAr
        ? 'تعديل إداري لرصيد المحفظة'
        : 'Admin wallet adjustment';
    return {
      title,
      details: dedupeDetails([...buildBaseDetails(entry)]),
    };
  }

  // 10. Account deletion forfeit (short or full backend template)
  if (
    /^Account deletion(?: balance)? forfeit$/i.test(primaryRaw) ||
    /^Final balance closure forfeit\s*\([\d.,]+\s*EGP\)\s*upon permanent account deletion$/i.test(
      primaryRaw
    )
  ) {
    return {
      title: isAr
        ? 'تسوية إغلاق الرصيد المتبقي عند حذف الحساب نهائياً'
        : 'Final balance closure settlement upon permanent account deletion',
      details: dedupeDetails([...buildBaseDetails(entry)]),
    };
  }

  // 11. Safe fallback: preserve unknown/custom notes verbatim (localized when available)
  const fallbackText = isAr ? rawAr || rawEn : rawEn || rawAr;
  return {
    title: fallbackText || labelLedgerType(entry.entryType, locale),
    details: dedupeDetails([...buildBaseDetails(entry)]),
  };
}
