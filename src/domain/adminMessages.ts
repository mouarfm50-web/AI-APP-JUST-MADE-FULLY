import type {
  AccountStatus,
  ActivityType,
  AdminMessageCategory,
  AdminMessageDecision,
  AdminMessageRecord,
  CategoryRequestType,
  ComplaintCategory,
  ComplaintStatus,
  ProviderType,
} from './types.ts';

export const COMPLAINT_CATEGORIES: readonly ComplaintCategory[] = [
  'WALLET_PAYMENT',
  'PARTY_COMPLAINT',
  'JOB_MATCH_ISSUE',
  'TECHNICAL_ISSUE',
  'SUGGESTION_OTHER',
] as const;

export const COMPLAINT_STATUSES: readonly ComplaintStatus[] = [
  'OPEN',
  'REPLIED',
  'CLOSED',
] as const;

export const COMPLAINT_SUBJECT_MIN = 4;
export const COMPLAINT_SUBJECT_MAX = 120;
export const COMPLAINT_MESSAGE_MIN = 10;
export const COMPLAINT_MESSAGE_MAX = 1500;
export const ADMIN_REPLY_MIN = 2;
export const ADMIN_REPLY_MAX = 2000;
export const MAX_COMPLAINTS_PER_DAY = 5;

export function getUtcDayString(iso: string): string {
  const parsed = Date.parse(iso);
  const d = Number.isFinite(parsed) ? new Date(parsed) : new Date();
  return d.toISOString().slice(0, 10);
}

export function getUtcDayCompact(iso: string): string {
  return getUtcDayString(iso).replace(/-/g, '');
}

export function formatRelatedJobSummary(params: {
  title?: string | null;
  categoryNameAr?: string | null;
  categoryNameEn?: string | null;
  craftId?: string | null;
}): string {
  const title = (params.title ?? '').trim() || 'طلب خدمة / Service Request';
  const catLabel =
    (params.categoryNameAr ?? '').trim() ||
    (params.categoryNameEn ?? '').trim() ||
    (params.craftId ?? '').trim();
  return catLabel ? `${title} — ${catLabel}` : title;
}

export function buildCategoryDecisionAdminMessage(params: {
  id: string;
  recipientUid: string;
  requestType: CategoryRequestType;
  approved: boolean;
  categoryNameAr?: string | null;
  categoryNameEn?: string | null;
  targetCategoryId?: string | null;
  adminNote?: string | null;
  createdAt: string;
}): AdminMessageRecord {
  const category: AdminMessageCategory =
    params.requestType === 'CHANGE_PRIMARY' ? 'TRADE_CHANGE' : 'SECONDARY_TRADE';
  const decision: AdminMessageDecision = params.approved ? 'APPROVED' : 'REJECTED';
  const catAr =
    (params.categoryNameAr ?? '').trim() || (params.targetCategoryId ?? '').trim() || 'الفئة المطلوبة';
  const catEn =
    (params.categoryNameEn ?? '').trim() || (params.targetCategoryId ?? '').trim() || 'requested category';

  let subjectAr = '';
  let subjectEn = '';
  if (params.requestType === 'CHANGE_PRIMARY') {
    subjectAr = params.approved
      ? `تمت الموافقة على تغيير الفئة الرئيسية إلى "${catAr}"`
      : `تم رفض طلب تغيير الفئة الرئيسية إلى "${catAr}"`;
    subjectEn = params.approved
      ? `Primary Category Change Approved: "${catEn}"`
      : `Primary Category Change Rejected: "${catEn}"`;
  } else if (params.requestType === 'REMOVE_SECONDARY') {
    subjectAr = params.approved
      ? `تمت الموافقة على إزالة الفئة الثانوية "${catAr}"`
      : `تم رفض طلب إزالة الفئة الثانوية "${catAr}"`;
    subjectEn = params.approved
      ? `Secondary Category Removal Approved: "${catEn}"`
      : `Secondary Category Removal Rejected: "${catEn}"`;
  } else {
    subjectAr = params.approved
      ? `تمت الموافقة على إضافة الفئة الثانوية "${catAr}"`
      : `تم رفض طلب إضافة الفئة الثانوية "${catAr}"`;
    subjectEn = params.approved
      ? `Secondary Category Addition Approved: "${catEn}"`
      : `Secondary Category Addition Rejected: "${catEn}"`;
  }

  const exactNote = (params.adminNote ?? '').trim();
  const body =
    exactNote ||
    (params.approved
      ? `تمت الموافقة على طلبك الخاص بفئة "${catAr}" وتحديث ملفك الشخصي. | Your request for "${catEn}" has been approved and your profile was updated.`
      : `تم رفض طلبك الخاص بفئة "${catAr}". | Your request for "${catEn}" was rejected.`);

  return {
    id: params.id,
    recipientUid: params.recipientUid,
    category,
    decision,
    subjectAr,
    subjectEn,
    body,
    relatedEntityId: params.id.replace(/^admmsg_catreq_/, '') || null,
    createdAt: params.createdAt,
    readAt: null,
  };
}

export function buildKycReviewAdminMessage(params: {
  id: string;
  recipientUid: string;
  decisionType: 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED';
  profileType?: 'CUSTOMER' | 'PROVIDER';
  reason?: string | null;
  relatedEntityId?: string | null;
  createdAt: string;
}): AdminMessageRecord {
  const decision: AdminMessageDecision =
    params.decisionType === 'APPROVED'
      ? 'APPROVED'
      : params.decisionType === 'REJECTED'
      ? 'REJECTED'
      : 'INFO';

  const subjectAr =
    params.decisionType === 'APPROVED'
      ? 'تم اعتماد ملفك الشخصي ومستندات التوثيق'
      : params.decisionType === 'REJECTED'
      ? 'نتيجة مراجعة التوثيق: تم رفض الملف'
      : 'مطلوب تعديل واستكمال بيانات التوثيق';

  const subjectEn =
    params.decisionType === 'APPROVED'
      ? 'Profile & KYC Verification Approved'
      : params.decisionType === 'REJECTED'
      ? 'KYC Verification Review: Rejected'
      : 'KYC Verification Review: Changes Requested';

  const exactReason = (params.reason ?? '').trim();
  const body =
    exactReason ||
    (params.decisionType === 'APPROVED'
      ? params.profileType === 'CUSTOMER'
        ? 'تمت مراجعة ملفك الشخصي واعتماده بنجاح. | Your customer profile has been reviewed and approved.'
        : 'تم اعتماد مستندات التوثيق الخاصة بك بنجاح ويمكنك استقبال الطلبات بعد تفعيل التوفر. | Your verification documents have been approved and you can start accepting requests once available.'
      : params.decisionType === 'REJECTED'
      ? 'تم رفض طلب التوثيق. يرجى مراجعة البيانات والمستندات. | Your verification review was rejected.'
      : 'مطلوب تعديل واستكمال بيانات التوثيق لإعادة المراجعة. | Please update and resubmit your verification details for review.');

  return {
    id: params.id,
    recipientUid: params.recipientUid,
    category: 'KYC_REVIEW',
    decision,
    subjectAr,
    subjectEn,
    body,
    relatedEntityId: params.relatedEntityId ?? null,
    createdAt: params.createdAt,
    readAt: null,
  };
}

export function buildReclassificationAdminMessage(params: {
  id: string;
  recipientUid: string;
  approved: boolean;
  targetProviderType: ProviderType;
  targetActivityType: ActivityType;
  adminNote?: string | null;
  relatedEntityId?: string | null;
  createdAt: string;
}): AdminMessageRecord {
  const decision: AdminMessageDecision = params.approved ? 'APPROVED' : 'REJECTED';
  const subjectAr = params.approved
    ? `تم اعتماد إعادة تصنيف حسابك (${params.targetProviderType})`
    : `تم رفض طلب إعادة تصنيف حسابك (${params.targetProviderType})`;
  const subjectEn = params.approved
    ? `Account Reclassification Approved (${params.targetProviderType})`
    : `Account Reclassification Rejected (${params.targetProviderType})`;

  const exactNote = (params.adminNote ?? '').trim();
  const body =
    exactNote ||
    (params.approved
      ? `تم اعتماد تحديث تصنيف النشاط إلى ${params.targetProviderType} (${params.targetActivityType}). | Your account classification was updated to ${params.targetProviderType} (${params.targetActivityType}).`
      : `لم يتم اعتماد طلب إعادة التصنيف إلى ${params.targetProviderType} (${params.targetActivityType}). | Your reclassification request to ${params.targetProviderType} (${params.targetActivityType}) was rejected.`);

  return {
    id: params.id,
    recipientUid: params.recipientUid,
    category: 'ACCOUNT_NOTICE',
    decision,
    subjectAr,
    subjectEn,
    body,
    relatedEntityId: params.relatedEntityId ?? null,
    createdAt: params.createdAt,
    readAt: null,
  };
}

export function buildAccountStatusAdminMessage(params: {
  id: string;
  recipientUid: string;
  nextStatus: AccountStatus;
  visibleReason?: string | null;
  createdAt: string;
}): AdminMessageRecord {
  const isSuspended = params.nextStatus === 'SUSPENDED';
  const subjectAr = isSuspended
    ? 'إشعار إداري: تم تعليق الحساب مؤقتاً'
    : 'إشعار إداري: تمت إعادة تفعيل حسابك';
  const subjectEn = isSuspended
    ? 'Account Notice: Your Account Has Been Suspended'
    : 'Account Notice: Your Account Has Been Reactivated';

  const reason = (params.visibleReason ?? '').trim();
  const body = isSuspended
    ? reason ||
      'تم تعليق الحساب مؤقتاً من إدارة المنصة. يمكنك الاطلاع على السجل والتواصل عبر الشكاوى والدعم. | Your account has been temporarily suspended. You retain read-only access and may contact Complaints & Support.'
    : reason ||
      'تمت إعادة تفعيل حسابك بنجاح ويمكنك استئناف استخدام المنصة بشكل كامل. | Your account has been reactivated with full platform access.';

  return {
    id: params.id,
    recipientUid: params.recipientUid,
    category: 'ACCOUNT_NOTICE',
    decision: 'INFO',
    subjectAr,
    subjectEn,
    body,
    relatedEntityId: params.recipientUid,
    createdAt: params.createdAt,
    readAt: null,
  };
}

export function buildComplaintReplyAdminMessage(params: {
  id: string;
  recipientUid: string;
  complaintId: string;
  complaintSubject: string;
  complaintCategory: ComplaintCategory;
  reply: string;
  createdAt: string;
}): AdminMessageRecord {
  const trimmedSubject = params.complaintSubject.trim();
  const trimmedReply = params.reply.trim();
  return {
    id: params.id,
    recipientUid: params.recipientUid,
    category: 'COMPLAINT_REPLY',
    decision: 'REPLIED',
    subjectAr: `رد الإدارة على شكواك: ${trimmedSubject}`,
    subjectEn: `Admin Reply to Your Complaint: ${trimmedSubject}`,
    body: trimmedReply,
    relatedEntityId: params.complaintId,
    createdAt: params.createdAt,
    readAt: null,
  };
}
