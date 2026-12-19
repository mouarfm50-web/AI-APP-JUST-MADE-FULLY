import type {
  AccountStatus,
  ActivityType,
  AdminMessageCategory,
  AdminMessageDecision,
  CategoryRequestType,
  ComplaintCategory,
  ComplaintStatus,
  CorrectionFieldKey,
  FeeResolverScope,
  JobStatus,
  KycStatus,
  LedgerEntryType,
  Locale,
  PromotionCreditStatus,
  ProviderType,
  ReservationStatus,
  UserRole,
  WorkflowRequestStatus,
} from '../domain/types';

export function formatEgp(amount: number, locale: Locale): string {
  const formatted = new Intl.NumberFormat('en-EG', {
    minimumFractionDigits: amount % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(amount);
  return locale === 'ar' ? `${formatted} ج.م` : `${formatted} EGP`;
}

export function formatDateTime(iso: string | null, locale: Locale): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);
}

export function formatRemainingMinutes(expiresAt: string | null, nowMs: number, locale: Locale): string {
  if (!expiresAt) return '—';
  const diffMs = Date.parse(expiresAt) - nowMs;
  if (diffMs <= 0) return locale === 'ar' ? 'منتهي' : 'Expired';
  const totalSec = Math.floor(diffMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    return locale === 'ar' ? `${hrs} س ${remM} د` : `${hrs}h ${remM}m`;
  }
  return locale === 'ar'
    ? `${mins} د ${secs.toString().padStart(2, '0')} ث`
    : `${mins}m ${secs.toString().padStart(2, '0')}s`;
}

export function labelJobStatus(status: JobStatus, locale: Locale): string {
  const map: Record<JobStatus, { ar: string; en: string }> = {
    DRAFT: { ar: 'مسودة', en: 'Draft' },
    OPEN: { ar: 'مفتوح للعروض', en: 'Open' },
    MATCHED: { ar: 'تمت المطابقة', en: 'Matched' },
    EXPIRED: { ar: 'منتهي', en: 'Expired' },
  };
  return map[status][locale];
}

export function labelKycStatus(status: KycStatus, locale: Locale): string {
  const map: Record<KycStatus, { ar: string; en: string }> = {
    DRAFT: { ar: 'مسودة توثيق', en: 'KYC Draft' },
    PENDING_REVIEW: { ar: 'قيد المراجعة', en: 'Pending Review' },
    APPROVED: { ar: 'معتمد', en: 'Approved' },
    REJECTED: { ar: 'مرفوض', en: 'Rejected' },
    SUSPENDED: { ar: 'توثيق معلق', en: 'KYC Suspended' },
  };
  return map[status][locale];
}

export function labelAccountStatus(status: AccountStatus, locale: Locale): string {
  const map: Record<AccountStatus, { ar: string; en: string }> = {
    ACTIVE: { ar: 'نشط', en: 'Active' },
    SUSPENDED: { ar: 'معلق', en: 'Suspended' },
    PENDING_DELETION: { ar: 'قيد الحذف (فترة السماح)', en: 'Pending Deletion' },
    DELETION_PROCESSING: { ar: 'جارٍ تنفيذ الحذف', en: 'Deletion Processing' },
    DELETION_BLOCKED: { ar: 'الحذف معلّق بانتظار إنهاء التزامات', en: 'Deletion Blocked' },
    DELETED: { ar: 'حساب محذوف', en: 'Deleted Account' },
  };
  return (map[status] ?? map.SUSPENDED)[locale];
}

export function labelUserRole(role: UserRole, locale: Locale): string {
  const map: Record<UserRole, { ar: string; en: string }> = {
    CUSTOMER: { ar: 'عميل', en: 'Customer' },
    PROVIDER: { ar: 'مقدم خدمة', en: 'Provider' },
    ADMIN: { ar: 'مشرف', en: 'Admin' },
  };
  return map[role][locale];
}

export function labelActivityType(type: ActivityType, locale: Locale): string {
  const map: Record<ActivityType, { ar: string; en: string }> = {
    SERVICES: { ar: 'خدمة ومعاينة وإصلاح', en: 'Services' },
    PRODUCTS_AND_GOODS: { ar: 'شراء قطع ومنتجات', en: 'Products & Goods' },
    BOTH: { ar: 'الاثنين (صنايعية وبيع منتجات)', en: 'Services & Goods' },
  };
  return map[type][locale];
}

export function labelProviderType(type: ProviderType, locale: Locale): string {
  const map: Record<ProviderType, { ar: string; en: string }> = {
    CRAFTSMAN: { ar: 'صنايعي / فني', en: 'Craftsman' },
    SHOP_STORE: { ar: 'محل / متجر', en: 'Shop / Store' },
    TRADER_MERCHANT: { ar: 'تاجر / موزع', en: 'Trader / Merchant' },
    SERVICE_PROVIDER: { ar: 'مقدم خدمة', en: 'Service Provider' },
    HYBRID: { ar: 'محل وصنايعي مع بعض', en: 'Hybrid' },
  };
  return map[type][locale];
}

export function labelFeeScope(scope: FeeResolverScope, locale: Locale): string {
  const map: Record<FeeResolverScope, { ar: string; en: string }> = {
    CATEGORY_OVERRIDE: { ar: 'سعر خاص لتخصص محدد', en: 'Category exception' },
    PARENT_OVERRIDE: { ar: 'سعر خاص لقسم رئيسي', en: 'Parent category exception' },
    ACTIVITY_DEFAULT: { ar: 'سعر النشاط التجاري الافتراضي', en: 'Activity default' },
    GENERAL_DEFAULT: { ar: 'السعر العام الافتراضي', en: 'General default' },
  };
  return map[scope][locale];
}

export function labelLedgerType(type: LedgerEntryType, locale: Locale): string {
  const map: Record<LedgerEntryType, { ar: string; en: string }> = {
    TOP_UP: { ar: 'شحن رصيد', en: 'Top-Up' },
    MATCH_FEE: { ar: 'رسوم مطابقة', en: 'Match Fee' },
    PROMOTION_COVERAGE: { ar: 'تغطية ترويجية', en: 'Promo Coverage' },
    TECHNICAL_REFUND: { ar: 'استرداد تقني', en: 'Technical Refund' },
    ADMIN_ADJUSTMENT: { ar: 'تسوية إدارية', en: 'Admin Adjustment' },
    ACCOUNT_DELETION_FORFEIT: { ar: 'تسوية إغلاق رصيد عند حذف الحساب', en: 'Account Deletion Balance Forfeit' },
  };
  return map[type][locale];
}

export function labelPromoStatus(status: PromotionCreditStatus, locale: Locale): string {
  const map: Record<PromotionCreditStatus, { ar: string; en: string }> = {
    ACTIVE: { ar: 'نشط', en: 'Active' },
    USED: { ar: 'مستخدم', en: 'Used' },
    EXPIRED: { ar: 'منتهي الصلاحية', en: 'Expired' },
  };
  return map[status][locale];
}

export function labelReservationStatus(status: ReservationStatus, locale: Locale): string {
  const map: Record<ReservationStatus, { ar: string; en: string }> = {
    ACTIVE: { ar: 'محجوز', en: 'Active Hold' },
    CONSUMED: { ar: 'مُحصّل', en: 'Consumed' },
    RELEASED: { ar: 'مفكوك', en: 'Released' },
  };
  return map[status][locale];
}

export function labelWorkflowStatus(status: WorkflowRequestStatus, locale: Locale): string {
  const map: Record<WorkflowRequestStatus, { ar: string; en: string }> = {
    PENDING_REVIEW: { ar: 'قيد المراجعة', en: 'Pending Review' },
    AWAITING_PROVIDER_CONFIRMATION: { ar: 'بانتظار تأكيد مقدم الخدمة', en: 'Awaiting Provider' },
    APPROVED: { ar: 'معتمد', en: 'Approved' },
    REJECTED: { ar: 'مرفوض', en: 'Rejected' },
    DECLINED: { ar: 'مرفوض من مقدم الخدمة', en: 'Declined' },
  };
  return map[status][locale];
}

export function labelCategoryRequestType(type: CategoryRequestType, locale: Locale): string {
  const map: Record<CategoryRequestType, { ar: string; en: string }> = {
    ADD_SECONDARY: { ar: 'إضافة فئة ثانوية', en: 'Add Secondary' },
    REMOVE_SECONDARY: { ar: 'إزالة فئة ثانوية', en: 'Remove Secondary' },
    CHANGE_PRIMARY: { ar: 'تغيير الفئة الرئيسية', en: 'Change Primary' },
  };
  return map[type][locale];
}

export function labelCorrectionField(field: CorrectionFieldKey, locale: Locale): string {
  const map: Record<CorrectionFieldKey, { ar: string; en: string }> = {
    base_location: { ar: 'إحداثيات الموقع الأساسي', en: 'Base Location Coordinates' },
    base_location_address: { ar: 'عنوان المقر / السكن', en: 'Base Location Address' },
    national_id_front_url: { ar: 'صورة وجه البطاقة الشخصية', en: 'National ID Front' },
    national_id_back_url: { ar: 'صورة ظهر البطاقة الشخصية', en: 'National ID Back' },
    storefront_photo_url: { ar: 'صورة واجهة النشاط / المحل', en: 'Storefront Photo' },
    profile_photo_url: { ar: 'صورة الملف الشخصي', en: 'Profile Photo' },
    verification_doc_url: { ar: 'مستند التحقق المرفق', en: 'Verification Document' },
  };
  return map[field][locale];
}

export function labelAdminRole(
  role: 'SUPER_ADMIN' | 'ADMIN' | 'PROFILE_REVIEW_ADMIN' | 'NONE',
  locale: Locale
): string {
  const map: Record<'SUPER_ADMIN' | 'ADMIN' | 'PROFILE_REVIEW_ADMIN' | 'NONE', { ar: string; en: string }> = {
    SUPER_ADMIN: { ar: 'المشرف الأعلى (المؤسس)', en: 'Super Admin (Founder)' },
    ADMIN: { ar: 'مشرف عمليات', en: 'Operations Admin' },
    PROFILE_REVIEW_ADMIN: { ar: 'مشرف مراجعة الملفات', en: 'Profile Review Admin' },
    NONE: { ar: 'بدون صلاحية إدارية', en: 'No Admin Role' },
  };
  return map[role][locale];
}

export function labelProfileReviewDecision(
  decision: 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED',
  locale: Locale
): string {
  const map: Record<'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED', { ar: string; en: string }> = {
    APPROVED: { ar: 'اعتماد الملف', en: 'Approved' },
    REJECTED: { ar: 'رفض الملف', en: 'Rejected' },
    CHANGES_REQUESTED: { ar: 'طلب تعديلات', en: 'Changes Requested' },
  };
  return map[decision][locale];
}

export function labelAdminMessageCategory(category: AdminMessageCategory, locale: Locale): string {
  const map: Record<AdminMessageCategory, { ar: string; en: string }> = {
    TRADE_CHANGE: { ar: 'تغيير المهنة / الفئة الرئيسية', en: 'Primary Trade Change' },
    SECONDARY_TRADE: { ar: 'الفئات الثانوية', en: 'Secondary Categories' },
    KYC_REVIEW: { ar: 'مراجعة التوثيق', en: 'KYC Verification' },
    COMPLAINT_REPLY: { ar: 'رد على شكوى', en: 'Complaint Reply' },
    ACCOUNT_NOTICE: { ar: 'إشعار الحساب', en: 'Account Notice' },
  };
  return map[category][locale];
}

export function labelAdminMessageDecision(decision: AdminMessageDecision, locale: Locale): string {
  const map: Record<AdminMessageDecision, { ar: string; en: string }> = {
    APPROVED: { ar: 'تمت الموافقة', en: 'Approved' },
    REJECTED: { ar: 'مرفوض', en: 'Rejected' },
    REPLIED: { ar: 'تم الرد', en: 'Replied' },
    INFO: { ar: 'إشعار رسمي', en: 'Notice' },
  };
  return map[decision][locale];
}

export function labelComplaintCategory(category: ComplaintCategory, locale: Locale): string {
  const map: Record<ComplaintCategory, { ar: string; en: string }> = {
    WALLET_PAYMENT: { ar: 'المحفظة والمدفوعات', en: 'Wallet & Payments' },
    PARTY_COMPLAINT: { ar: 'شكوى على عميل / مقدم خدمة', en: 'Complaint Against User' },
    JOB_MATCH_ISSUE: { ar: 'مشكلة في طلب أو مطابقة', en: 'Job or Match Issue' },
    TECHNICAL_ISSUE: { ar: 'مشكلة تقنية في المنصة', en: 'Technical Issue' },
    SUGGESTION_OTHER: { ar: 'اقتراح أو استفسار آخر', en: 'Suggestion / Other' },
  };
  return map[category][locale];
}

export function labelComplaintStatus(status: ComplaintStatus, locale: Locale): string {
  const map: Record<ComplaintStatus, { ar: string; en: string }> = {
    OPEN: { ar: 'قيد المراجعة', en: 'Open' },
    REPLIED: { ar: 'تم الرد من الإدارة', en: 'Replied' },
    CLOSED: { ar: 'مغلقة', en: 'Closed' },
  };
  return map[status][locale];
}

export function complaintStatusChipClass(status: ComplaintStatus): string {
  switch (status) {
    case 'REPLIED':
      return 'border-emerald-200 bg-emerald-50 text-[#15803D]';
    case 'OPEN':
      return 'border-amber-200 bg-amber-50 text-[#B45309]';
    case 'CLOSED':
    default:
      return 'border-stone-200 bg-stone-100 text-stone-600';
  }
}

export function labelShortfallStatus(status: string, locale: Locale): string {
  const normalized = String(status || '').trim().toUpperCase();
  const map: Record<string, { ar: string; en: string }> = {
    OPEN_SHORTFALL: { ar: 'عجز مفتوح', en: 'Open Shortfall' },
    PARTIALLY_RECOVERED: { ar: 'مسترد جزئياً', en: 'Partially Recovered' },
    RECOVERED: { ar: 'تمت التسوية بالكامل', en: 'Recovered' },
  };
  const matched = map[normalized];
  if (matched) return matched[locale];
  return normalized
    ? normalized
        .toLowerCase()
        .split('_')
        .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
        .join(' ')
    : locale === 'ar'
      ? 'غير محدد'
      : 'Unknown';
}

const AUDIT_ACTION_LABELS: Record<string, { ar: string; en: string }> = {
  ACCOUNT_DELETION_REQUESTED: { ar: 'طلب حذف حساب', en: 'Account Deletion Requested' },
  ACCOUNT_DELETION_CANCELLED: { ar: 'إلغاء طلب حذف حساب', en: 'Account Deletion Cancelled' },
  ACCOUNT_DELETION_BLOCKED: { ar: 'تعليق تنفيذ حذف حساب', en: 'Account Deletion Blocked' },
  ACCOUNT_DELETION_COMPLETED: { ar: 'اكتمال حذف حساب', en: 'Account Deletion Completed' },
  PROVIDER_KYC_SUBMITTED: { ar: 'تقديم مستندات توثيق', en: 'Provider KYC Submitted' },
  PROVIDER_KYC_RESUBMITTED: { ar: 'إعادة تقديم مستندات توثيق', en: 'Provider KYC Resubmitted' },
  ADMIN_FEE_CONFIG_UPDATE: { ar: 'تحديث إعدادات الرسوم', en: 'Fee Config Updated' },
  ADMIN_FEE_EXCEPTION_DELETED: { ar: 'حذف استثناء رسوم', en: 'Fee Exception Deleted' },
  ADMIN_FEE_EXCEPTIONS_RESET: { ar: 'إعادة ضبط استثناءات الرسوم', en: 'Fee Exceptions Reset' },
  WALKING_DELIVERY_SETTINGS_UPDATED: { ar: 'تحديث إعدادات توصيل المشي', en: 'Walking Delivery Settings Updated' },
  ADMIN_PLATFORM_SETTINGS_UPDATE: { ar: 'تحديث إعدادات المنصة', en: 'Platform Settings Updated' },
  ADMIN_PAYMENT_CONFIG_UPDATE: { ar: 'تحديث إعدادات الدفع', en: 'Payment Config Updated' },
  ADMIN_WALLET_ADJUST: { ar: 'تعديل رصيد محفظة', en: 'Admin Wallet Adjustment' },
  ADMIN_LEDGER_ENTRY_CREATE: { ar: 'تسجيل قيد مالي مباشر', en: 'Direct Ledger Entry' },
  ADMIN_ACCOUNT_SUSPEND: { ar: 'إيقاف حساب', en: 'Account Suspended' },
  ADMIN_ACCOUNT_REACTIVATE: { ar: 'إعادة تفعيل حساب', en: 'Account Reactivated' },
  ADMIN_MAINTENANCE_RUN: { ar: 'تشغيل صيانة يدوي', en: 'Admin Maintenance Run' },
  SCHEDULED_MAINTENANCE_RUN: { ar: 'تشغيل صيانة مجدول', en: 'Scheduled Maintenance Run' },
  PROMOTION_GRANTED: { ar: 'منح رصيد ترويجي', en: 'Promotion Granted' },
  CATEGORY_CREATED: { ar: 'إنشاء فئة خدمة', en: 'Category Created' },
  CATEGORY_CONFIG_UPDATED: { ar: 'تحديث فئة خدمة', en: 'Category Updated' },
  CATEGORY_DEACTIVATED: { ar: 'تعطيل فئة خدمة', en: 'Category Deactivated' },
  CATEGORY_DELETED: { ar: 'حذف فئة خدمة', en: 'Category Deleted' },
  CATEGORY_REQUEST_APPROVED: { ar: 'اعتماد طلب تخصص', en: 'Category Request Approved' },
  CATEGORY_REQUEST_REJECTED: { ar: 'رفض طلب تخصص', en: 'Category Request Rejected' },
  RECLASSIFICATION_INITIATED: { ar: 'بدء إعادة تصنيف مقدم خدمة', en: 'Reclassification Initiated' },
  RECLASSIFICATION_APPROVED: { ar: 'اعتماد إعادة التصنيف', en: 'Reclassification Approved' },
  RECLASSIFICATION_REJECTED: { ar: 'رفض إعادة التصنيف', en: 'Reclassification Rejected' },
  RECLASSIFICATION_PROVIDER_ACCEPTED: { ar: 'موافقة مقدم الخدمة على إعادة التصنيف', en: 'Provider Accepted Reclassification' },
  RECLASSIFICATION_PROVIDER_DECLINED: { ar: 'رفض مقدم الخدمة لإعادة التصنيف', en: 'Provider Declined Reclassification' },
  FOUNDER_OWNERSHIP_BOOTSTRAPPED: { ar: 'تهيئة ملكية المؤسس', en: 'Founder Ownership Bootstrapped' },
  FOUNDER_TRANSFER_INITIATED: { ar: 'بدء نقل ملكية المؤسس', en: 'Founder Transfer Initiated' },
  FOUNDER_TRANSFER_COMPLETED: { ar: 'اكتمال نقل ملكية المؤسس', en: 'Founder Transfer Completed' },
  FOUNDER_TRANSFER_CANCELLED: { ar: 'إلغاء نقل ملكية المؤسس', en: 'Founder Transfer Cancelled' },
  JOB_PUBLISHED_ATOMIC: { ar: 'نشر طلب خدمة', en: 'Job Published' },
  JOB_CANCELLED_AND_RELEASED: { ar: 'إلغاء طلب وفك الحجز', en: 'Job Cancelled & Released' },
  JOB_MATCH_ACCEPTED: { ar: 'قبول مطابقة طلب', en: 'Job Match Accepted' },
  MATCH_REVIEW_SUBMITTED: { ar: 'إرسال تقييم مطابقة', en: 'Match Review Submitted' },
  REVIEW_HIDDEN: { ar: 'إخفاء تقييم', en: 'Review Hidden' },
  REVIEW_RESTORED: { ar: 'استعادة تقييم', en: 'Review Restored' },
  COMPLAINT_REPLIED: { ar: 'الرد على شكوى', en: 'Complaint Replied' },
  COMPLAINT_CLOSED: { ar: 'إغلاق شكوى', en: 'Complaint Closed' },
  PROFILE_REVIEW_APPROVED: { ar: 'اعتماد ملف التوثيق', en: 'Profile Review Approved' },
  PROFILE_REVIEW_REJECTED: { ar: 'رفض ملف التوثيق', en: 'Profile Review Rejected' },
  PROFILE_REVIEW_CHANGES_REQUESTED: { ar: 'طلب تعديلات على الملف', en: 'Profile Review Changes Requested' },
  PROFILE_REVIEW_NOTE_ADDED: { ar: 'إضافة ملاحظة مراجعة ملف', en: 'Profile Review Note Added' },
  ADMIN_ROLE_ASSIGNED: { ar: 'تعيين صلاحية إدارية', en: 'Admin Role Assigned' },
  ADMIN_ROLE_REVOKED: { ar: 'سحب صلاحية إدارية', en: 'Admin Role Revoked' },
  PAYMOB_PARTIAL_REFUND_REJECTED: { ar: 'رفض استرداد جزئي من Paymob', en: 'Paymob Partial Refund Rejected' },
  PAYMOB_POST_SETTLEMENT_REVERSAL: { ar: 'عكس دفعة Paymob بعد التسوية', en: 'Paymob Post-Settlement Reversal' },
  PAYMOB_REVERSAL_WITH_SHORTFALL: { ar: 'عكس دفعة Paymob بعجز رصيد', en: 'Paymob Reversal With Shortfall' },
  REVERSAL_SHORTFALL_RECOVERED: { ar: 'تسوية عجز الاسترداد بالكامل', en: 'Reversal Shortfall Recovered' },
  REVERSAL_SHORTFALL_PARTIALLY_RECOVERED: { ar: 'استرداد جزئي لعجز الرصيد', en: 'Reversal Shortfall Partially Recovered' },
  RESERVATION_RELEASE_RECONCILIATION_REQUIRED: { ar: 'مطلوب تسوية فك حجز مالي', en: 'Reservation Release Reconciliation Required' },
  KYC_APPROVED: { ar: 'اعتماد التوثيق', en: 'KYC Approved' },
  KYC_REJECTED: { ar: 'رفض التوثيق', en: 'KYC Rejected' },
  KYC_CORRECTION_REQUESTED: { ar: 'طلب تصحيح التوثيق', en: 'KYC Correction Requested' },
  FEE_CONFIG_UPDATE: { ar: 'تحديث رسوم المطابقة', en: 'Fee Config Updated' },
  CREDIT_GRANTED: { ar: 'منح رصيد ترويجي', en: 'Promotion Credit Granted' },
  ACCOUNT_STATUS_UPDATE: { ar: 'تحديث حالة الحساب', en: 'Account Status Updated' },
  CATEGORY_UPDATE: { ar: 'تحديث فئة', en: 'Category Updated' },
  MAINTENANCE_RUN: { ar: 'تشغيل صيانة', en: 'Maintenance Run' },
  PAYMENT_CONFIG_UPDATE: { ar: 'تحديث إعدادات الدفع', en: 'Payment Config Updated' },
  WALLET_LEDGER_ENTRY: { ar: 'قيد محفظة إداري', en: 'Wallet Ledger Entry' },
};

export function labelAuditAction(action: string, locale: Locale): string {
  const normalized = String(action || '').trim().toUpperCase();
  const matched = AUDIT_ACTION_LABELS[normalized];
  if (matched) return matched[locale];
  if (!normalized) return locale === 'ar' ? 'إجراء إداري' : 'Admin Action';
  const humanizedEn = normalized
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ');
  return locale === 'ar' ? `إجراء (${humanizedEn})` : humanizedEn;
}

export function statusColorClass(status: string): string {
  switch (status) {
    case 'ACTIVE':
    case 'APPROVED':
    case 'MATCHED':
    case 'CONSUMED':
    case 'OPEN':
    case 'REPLIED':
      return 'text-[#15803D]';
    case 'PENDING_REVIEW':
    case 'AWAITING_PROVIDER_CONFIRMATION':
    case 'DRAFT':
    case 'RELEASED':
    case 'USED':
    case 'CHANGES_REQUESTED':
    case 'INFO':
    case 'PENDING_DELETION':
      return 'text-[#B45309]';
    case 'DELETION_PROCESSING':
      return 'text-stone-700';
    case 'SUSPENDED':
    case 'REJECTED':
    case 'EXPIRED':
    case 'DECLINED':
    case 'REVOKED':
    case 'DELETION_BLOCKED':
      return 'text-[#B91C1C]';
    case 'DELETED':
      return 'text-stone-500';
    case 'CLOSED':
      return 'text-stone-600';
    default:
      return 'text-stone-600';
  }
}
