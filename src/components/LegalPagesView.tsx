import React from 'react';
import {
  ArrowLeft,
  ArrowRight,
  FileText,
  HelpCircle,
  Lock,
  Mail,
  MessageSquareWarning,
  ShieldCheck,
} from 'lucide-react';
import type { Locale } from '../domain/types';
import { buildSupportMailtoHref, resolveSupportEmail } from '../lib/supportContact';

export type LegalRoute = 'terms' | 'privacy';

export function parseLegalRoute(pathname: string): LegalRoute | null {
  const clean = pathname.trim().replace(/\/+$/, '').toLowerCase();
  if (clean === '/terms') return 'terms';
  if (clean === '/privacy') return 'privacy';
  return null;
}

export interface PlatformExplainerCardProps {
  locale: Locale;
  onNavigateLegal: (route: LegalRoute) => void;
  onOpenSupport?: () => void;
  compact?: boolean;
}

export const PlatformExplainerCard: React.FC<PlatformExplainerCardProps> = ({
  locale,
  onNavigateLegal,
  onOpenSupport,
  compact = false,
}) => {
  const isAr = locale === 'ar';
  const supportEmail = resolveSupportEmail();

  return (
    <section
      data-testid="platform-explainer-card"
      className={`bg-white border border-stone-200 rounded-xl ${
        compact ? 'p-4 space-y-2.5' : 'p-4 sm:p-5 space-y-3'
      }`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <HelpCircle className="w-4 h-4 text-[#0F766E] shrink-0" aria-hidden="true" />
          <h2 className="text-xs sm:text-sm font-bold text-[#14171A]">
            {isAr ? 'عن المنصة ورسوم المطابقة' : 'About the Platform & Match Fees'}
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <button
            type="button"
            data-testid="explainer-terms-link"
            onClick={() => onNavigateLegal('terms')}
            className="font-semibold text-[#0F766E] hover:underline"
          >
            {isAr ? 'الشروط والأحكام' : 'Terms & Conditions'}
          </button>
          <span className="text-stone-300" aria-hidden="true">·</span>
          <button
            type="button"
            data-testid="explainer-privacy-link"
            onClick={() => onNavigateLegal('privacy')}
            className="font-semibold text-[#0F766E] hover:underline"
          >
            {isAr ? 'سياسة الخصوصية' : 'Privacy Policy'}
          </button>
          {onOpenSupport && (
            <>
              <span className="text-stone-300" aria-hidden="true">·</span>
              <button
                type="button"
                data-testid="explainer-support-link"
                onClick={onOpenSupport}
                className="font-semibold text-stone-700 hover:text-[#14171A] hover:underline"
              >
                {isAr ? 'الشكاوى والدعم' : 'Complaints & Support'}
              </button>
            </>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 text-xs text-stone-600 leading-relaxed">
        <div className="bg-stone-50 border border-stone-200/80 rounded-lg p-2.5">
          <p className="font-semibold text-[#14171A] mb-0.5">
            {isAr ? 'منصة وساطة وربط فقط' : 'Intermediary Matching Only'}
          </p>
          <p>
            {isAr
              ? 'تربط المنصة العملاء بمقدمي الخدمة والمندوبين المستقلين. الاتفاق على قيمة التنفيذ أو توصيل المشاوير القريبة وثمن المشتريات والدفع عند الاستلام يتم مباشرة بين الطرفين.'
              : 'Sanayee connects customers with independent technicians, shops, and couriers. Service pricing, nearby delivery fees, item purchases, and cash-on-delivery settlement are agreed directly between both parties.'}
          </p>
        </div>

        <div className="bg-stone-50 border border-stone-200/80 rounded-lg p-2.5">
          <p className="font-semibold text-[#14171A] mb-0.5">
            {isAr ? 'رسوم المطابقة والمحفظة التشغيلية' : 'Match Fees & Operational Wallet'}
          </p>
          <p>
            {isAr
              ? 'يُحجز رسم المطابقة لتأكيد جدية الطلب وتغطية تكاليف تشغيل المنصة وربحها عند النشر ولا يُخصم إلا عند قبول أول مقدم خدمة مؤهل. رصيد المحفظة تشغيلي غير قابل للسحب النقدي.'
              : 'Match fees confirm request seriousness and cover platform operating costs and profit; they are reserved on publish and charged only when a qualified provider accepts first. Wallet credits are non-withdrawable operational funds.'}
          </p>
        </div>

        <div className="bg-stone-50 border border-stone-200/80 rounded-lg p-2.5">
          <p className="font-semibold text-[#14171A] mb-0.5">
            {isAr ? 'التواصل والبيانات والدعم' : 'Communication, Privacy & Support'}
          </p>
          <p>
            {isAr ? 'يظهر رقم الموبايل وتُفتح المحادثة للمطابقة لفترة محددة ثم تصبح للقراءة فقط. للاستفسار: ' : 'Phone numbers reveal on match with a timed chat window that turns read-only upon expiry. Support: '}
            <a
              href={buildSupportMailtoHref(supportEmail)}
              className="font-mono-num text-[#0F766E] font-semibold hover:underline"
            >
              {supportEmail}
            </a>
          </p>
        </div>
      </div>
    </section>
  );
};

export interface LegalPagesViewProps {
  route: LegalRoute;
  locale: Locale;
  isAuthenticated: boolean;
  onSelectRoute: (route: LegalRoute) => void;
  onBackToApp: () => void;
  onOpenSupport?: () => void;
}

export const LegalPagesView: React.FC<LegalPagesViewProps> = ({
  route,
  locale,
  isAuthenticated,
  onSelectRoute,
  onBackToApp,
  onOpenSupport,
}) => {
  const isAr = locale === 'ar';
  const BackIcon = isAr ? ArrowRight : ArrowLeft;
  const supportEmail = resolveSupportEmail();

  return (
    <div data-testid={`legal-page-${route}`} className="space-y-6 max-w-4xl mx-auto">
      {/* Top Action & Route Switcher */}
      <div className="bg-white border border-stone-200 rounded-xl p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="legal-back-btn"
            onClick={onBackToApp}
            className="min-h-[38px] px-3.5 py-2 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-lg inline-flex items-center gap-2"
          >
            <BackIcon className="w-4 h-4" />
            <span>{isAr ? 'العودة إلى المنصة' : 'Back to Platform'}</span>
          </button>

          <div role="group" aria-label={isAr ? 'الصفحات القانونية' : 'Legal Documents'} className="inline-flex p-1 bg-stone-100 rounded-lg gap-1">
            <button
              type="button"
              data-testid="legal-switch-terms"
              onClick={() => onSelectRoute('terms')}
              className={`min-h-[34px] px-3 py-1.5 text-xs font-semibold rounded-md inline-flex items-center gap-1.5 ${
                route === 'terms'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-stone-600 hover:text-[#14171A]'
              }`}
            >
              <FileText className="w-3.5 h-3.5" />
              <span>{isAr ? 'الشروط والأحكام' : 'Terms & Conditions'}</span>
            </button>
            <button
              type="button"
              data-testid="legal-switch-privacy"
              onClick={() => onSelectRoute('privacy')}
              className={`min-h-[34px] px-3 py-1.5 text-xs font-semibold rounded-md inline-flex items-center gap-1.5 ${
                route === 'privacy'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-stone-600 hover:text-[#14171A]'
              }`}
            >
              <Lock className="w-3.5 h-3.5" />
              <span>{isAr ? 'سياسة الخصوصية' : 'Privacy Policy'}</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isAuthenticated && onOpenSupport && (
            <button
              type="button"
              data-testid="legal-open-support-btn"
              onClick={onOpenSupport}
              className="min-h-[36px] px-3 py-1.5 text-xs font-semibold text-white bg-[#0F766E] hover:bg-[#115E59] rounded-lg inline-flex items-center gap-1.5"
            >
              <MessageSquareWarning className="w-3.5 h-3.5" />
              <span>{isAr ? 'الشكاوى والدعم' : 'Complaints & Support'}</span>
            </button>
          )}
          <a
            href={buildSupportMailtoHref(supportEmail)}
            data-testid="legal-support-mailto"
            className="min-h-[36px] px-3 py-1.5 text-xs font-semibold text-[#0F766E] bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg inline-flex items-center gap-1.5"
          >
            <Mail className="w-3.5 h-3.5" />
            <span className="font-mono-num">{supportEmail}</span>
          </a>
        </div>
      </div>

      {route === 'terms' ? (
        <article className="bg-white border border-stone-200 rounded-xl p-5 sm:p-7 space-y-6">
          <header className="border-b border-stone-200 pb-4 space-y-1.5">
            <div className="inline-flex items-center gap-2 text-xs font-semibold text-[#0F766E]">
              <ShieldCheck className="w-4 h-4" />
              <span>{isAr ? 'سوق الصنايعية · الوثيقة القانونية' : 'Sanayee Marketplace · Legal Terms'}</span>
            </div>
            <h1 className="text-xl sm:text-2xl font-bold text-[#14171A]">
              {isAr ? 'الشروط والأحكام' : 'Terms & Conditions'}
            </h1>
            <p className="text-xs text-stone-500">
              {isAr
                ? 'توضح هذه الشروط طبيعة دور المنصة، آلية رسوم المطابقة، المحفظة التشغيلية، والتزامات الأطراف.'
                : 'These terms explain Sanayee’s intermediary role, match fees, operational wallet, and user responsibilities.'}
            </p>
          </header>

          <section className="space-y-2 text-sm text-stone-700 leading-relaxed">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? '1. طبيعة المنصة (وسيط ربط فقط)' : '1. Intermediary Platform Role'}
            </h2>
            <p>
              {isAr
                ? 'تعمل منصة «سوق الصنايعية» كوسيط تقني يربط بين العملاء الباحثين عن خدمات أو قطع غيار أو توصيل مشاوير قريبة وبين مقدمي الخدمة والمحال والمندوبين المستقلين. لا توظف المنصة مقدمي الخدمة ولا تنفذ الأعمال بنفسها ولا تتدخل في تسعير التنفيذ أو ثمن المشتريات، كما يُتفق على التنفيذ والدفع مباشرة بين العميل ومقدم الخدمة.'
                : 'Sanayee operates strictly as a technology intermediary connecting customers seeking repairs, spare parts, or nearby errands with independent technicians, shops, and couriers. Sanayee does not employ providers, execute work directly, or process service payments; service pricing, item costs, and settlement are agreed directly between the customer and independent provider.'}
            </p>
            <p>
              {isAr
                ? 'تنويه خاص بتوصيل المشاوير والطلبات القريبة (توصيل المشي): تقتصر هذه الخدمة تقنياً وتشغيلياً على شراء وتوصيل الطلبات اليومية من المحلات القريبة سيراً على الأقدام داخل النطاق الجغرافي المحدد في التطبيق فقط، ولا تُعد خدمة شحن مركبات أو مسافات طويلة، ولا تشمل نقل الطرود المغلقة أو المتعلقات الشخصية أو المفاتيح أو المستندات أو التحويلات النقدية بين الأفراد. يتم الاتفاق على أجر التوصيل وتكلفة شراء المشتريات وتفاصيل الاستلام والتسليم مباشرة بين العميل ومقدم الخدمة دون أي تسعير إجباري أو تدخل مالي من المنصة؛ كما لا تتداول المنصة ولا تضمن أموال شراء الطلبات أو السلع، ويُفضّل شراء الطلبات من محل يُصدر فاتورة أو إيصال وتسليمها للعميل عند الاستلام.'
                : 'Nearby Errands & Walking Delivery Notice: This category is technically and operationally restricted strictly to purchasing and delivering everyday items from nearby shops on foot within the geographic radius configured in the app only. It is not a vehicle or long-distance shipping service, and excludes sealed parcels, personal belongings, keys, documents, or cash transfers between individuals. Delivery fees, item purchase costs, and pickup/delivery details are agreed directly between the customer and independent provider with no mandatory platform pricing or financial intervention. Sanayee does not handle, hold, or guarantee item-purchase funds; buying from a shop that issues a receipt and paying cash on delivery is strongly recommended.'}
            </p>
          </section>

          <section className="space-y-2 text-sm text-stone-700 leading-relaxed">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? '2. رسوم المطابقة وآلية الحجز والخصم' : '2. Match Fees, Reservations & Settlement'}
            </h2>
            <p>
              {isAr
                ? 'تفرض المنصة رسوم مطابقة تشغيلية لتأكيد جدية الطلب وتغطية تكاليف تشغيل المنصة وربحها، وتُحدَّد قيمتها حسب التخصص أو الإعدادات العامة وقت نشر الطلب. عند نشر العميل لطلبه، يُحجز صافي رسوم المطابقة مؤقتاً من محفظته ولا يُخصم نهائياً إلا عند قبول أول مقدم خدمة مؤهل. إذا أُلغي الطلب قبل المطابقة أو انتهت نافذته دون قبول، يُفك الحجز المالي تلقائياً بالكامل بدون خصم. كما قد تُطبَّق هدايا المطابقة المجانية المؤقتة الممنوحة من الإدارة تلقائياً متى كانت سارية.'
                : 'Sanayee charges operational match fees to confirm request seriousness and cover platform operating costs and profit, locked transparently from the active category or default fee rule at publish time. Publishing reserves the customer’s net fee temporarily and charges it only when the first qualified provider accepts. Canceling an open request before matching or expiring unmatched releases the full hold at 0 EGP cost. Valid admin-granted free-match gift credits apply automatically when available.'}
            </p>
          </section>

          <section className="space-y-2 text-sm text-stone-700 leading-relaxed">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? '3. المحفظة التشغيلية والشحن عبر Paymob والاسترداد' : '3. Operational Wallet, Paymob Top-Ups & Reversals'}
            </h2>
            <p>
              {isAr
                ? 'رصيد المحفظة التشغيلية مخصص حصرياً لتغطية رسوم المطابقة داخل المنصة، وهو رصيد تشغيلي غير قابل للسحب النقدي وغير قابل للاسترداد النقدي إلا في حالات الخطأ التقني المثبت (مثل الخصم المكرر) أو متى استوجب القانون الساري ذلك. يتم الشحن الإلكتروني عبر بوابة Paymob المستضافة، ولا يُضاف الرصيد إلا بعد التحقق الرسمي من الخادم. في حال حدوث استرجاع بنكي أو إلغاء عملية شحن ناجحة (Refund/Reversal)، يخصم الخادم القيمة المسترجعة من الرصيد المتاح فقط دون المساس بالرصيد المحجوز للطلبات القائمة، ويُسجل أي عجز غير مغطى كسجل عجز مفتوح تتم تسويته إدارياً عبر خصم من الرصيد المتاح لاحقاً أو عبر تسوية خارجية موثقة.'
                : 'Wallet credits are operational funds usable strictly for platform match fees and are non-withdrawable and non-refundable in cash, except in proven technical duplicate-charge cases or where required by applicable law. Electronic top-ups execute through Paymob’s hosted checkout and are credited only after authoritative server verification. If a settled payment is reversed or refunded by the gateway, the server debits strictly from the user’s available balance without invading reserved funds, and records any uncovered deficit as an open shortfall reconciled administratively via wallet debit from available balance or documented external settlement.'}
            </p>
          </section>

          <section className="space-y-2 text-sm text-stone-700 leading-relaxed">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? '4. التواصل بعد المطابقة ونافذة المحادثة' : '4. Post-Match Contact & Chat Window'}
            </h2>
            <p>
              {isAr
                ? 'عند إتمام المطابقة يُكشف رقم الهاتف للطرفين المتطابقين فقط وتُفتح محادثة مباشرة لفترة محددة وفق إعدادات المنصة (24 ساعة افتراضياً ما لم تُعدّل إدارياً). بعد انتهاء هذه النافذة تُغلق المحادثة وتتحول إلى سجل للقراءة فقط حفاظاً على الخصوصية.'
                : 'Once matched, participant mobile numbers are disclosed exclusively to the matched parties and in-app chat opens for the configured communication window (24 hours by default unless adjusted by platform administration). Once expired, messaging closes and chat remains read-only.'}
            </p>
          </section>

          <section className="space-y-2 text-sm text-stone-700 leading-relaxed">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? '5. التوثيق، السلوك، التعليق والشكاوى' : '5. Verification, Conduct, Suspension & Support'}
            </h2>
            <p>
              {isAr
                ? 'يلتزم مقدمو الخدمة برفع مستندات حقيقية (صورة البطاقة الشخصية وصورة واجهة المحل متى كان ذلك مطلوباً) ومعلومات موقع صحيحة، وتخضع الحسابات لمراجعة الإدارة. يحق للإدارة رفض طلبات التوثيق أو طلب تصحيحها أو تعليق الحسابات المخالفة (مع إتاحة الاطلاع على السجلات السابقة للقراءة فقط). ويمكن رفع الشكاوى من تبويب «الشكاوى والدعم» داخل الحساب أو مراسلتنا عبر البريد المعتمد.'
                : 'Providers must submit authentic identification and storefront/location details (when required) for admin KYC review. Administration may request corrections, reject applications, or suspend accounts for policy violations (preserving read-only access to prior history). Users can submit complaints anytime via the in-app Complaints & Support section or via our support email.'}
            </p>
          </section>
        </article>
      ) : (
        <article className="bg-white border border-stone-200 rounded-xl p-5 sm:p-7 space-y-6">
          <header className="border-b border-stone-200 pb-4 space-y-1.5">
            <div className="inline-flex items-center gap-2 text-xs font-semibold text-[#0F766E]">
              <Lock className="w-4 h-4" />
              <span>{isAr ? 'سوق الصنايعية · حماية البيانات' : 'Sanayee Marketplace · Data Protection'}</span>
            </div>
            <h1 className="text-xl sm:text-2xl font-bold text-[#14171A]">
              {isAr ? 'سياسة الخصوصية' : 'Privacy Policy'}
            </h1>
            <p className="text-xs text-stone-500">
              {isAr
                ? 'توضح هذه السياسة البيانات التي نجمعها، وكيفية استخدامها، وضوابط الاحتفاظ بالسجلات وحذف الحساب.'
                : 'This policy details the data we collect, how it is used, financial record retention, and self-service account deletion.'}
            </p>
          </header>

          <section className="space-y-2 text-sm text-stone-700 leading-relaxed">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? '1. البيانات التي يتم جمعها' : '1. Data Collected'}
            </h2>
            <p>
              {isAr
                ? 'عند التسجيل واستخدام المنصة نجمع بيانات حساب Google (المعرّف الفريد والاسم والبريد الإلكتروني الموثق)، ورقم الهاتف، والعنوان والمحافظة أو المنطقة، وإحداثيات الموقع الجغرافي (GPS) عند مشاركتها لحساب نطاق المطابقة، إضافةً إلى تفاصيل الطلبات، رسائل المحادثات، التقييمات، الشكاوى، ومستندات التوثيق لمقدمي الخدمة (وجه وظهر البطاقة وصورة المحل).'
                : 'When registering and using Sanayee, we collect Google Sign-In account identity (UID, display name, verified email), mobile phone number, street address and administrative region, optional GPS coordinates used for distance matching, plus job requests, match chats, reviews, support complaints, and provider KYC media (National ID front/back and storefront photo where applicable).'}
            </p>
          </section>

          <section className="space-y-2 text-sm text-stone-700 leading-relaxed">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? '2. كيفية استخدام البيانات ومشاركتها' : '2. How Data Is Used & Shared'}
            </h2>
            <p>
              {isAr
                ? 'تُستخدم بياناتك لتشغيل المطابقة الجغرافية، وحساب رسوم المحفظة، والتحقق من هوية مقدمي الخدمة، ومعالجة الشكاوى والدعم. لا يُكشف رقم الهاتف إلا بين الطرفين المتطابقين بعد قبول الطلب. وتُحفظ صور التوثيق في مسار خاص ولا تُعرض للمراجعين المعتمدين إلا عبر روابط موقعة مؤقتاً. وتتم معالجة الشحن الإلكتروني عبر Paymob دون حفظ بيانات البطاقات البنكية داخل المنصة.'
                : 'Your data powers proximity matching, wallet fee reservations and settlements, provider KYC verification, and dispute support. Mobile phone numbers are disclosed solely between matched parties upon job acceptance. KYC documents are stored privately and accessed by authorized reviewers via time-limited signed URLs. Card and wallet top-up checkouts execute on Paymob without storing payment card credentials on Sanayee.'}
            </p>
          </section>

          <section className="space-y-2 text-sm text-stone-700 leading-relaxed">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? '3. الاحتفاظ بالسجلات المالية والرقابية' : '3. Financial & Audit Record Retention'}
            </h2>
            <p>
              {isAr
                ? 'للامتثال المحاسبي ومنع التلاعب، تبقى سجلات المحفظة، قيود الدفتر المالي غير القابلة للتعديل، معاملات الشحن والاسترجاع، وسجلات التدقيق الإدارية محفوظة كقيود تشغيلية مرجعية حتى بعد إغلاق الطلبات أو حذف الحساب، بينما تُعزل أو تُزال البيانات التعريفية الشخصية وفق سياسة حذف الحساب.'
                : 'For accounting integrity and dispute traceability, immutable wallet ledger entries, top-up and reversal records, and administrative audit logs are retained as system compliance records even after requests close or an account is deleted, while personal identity fields and KYC media are purged/anonymized.'}
            </p>
          </section>

          <section className="space-y-2 text-sm text-stone-700 leading-relaxed">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? '4. حذف الحساب داخل التطبيق وفترة السماح (30 يوماً)' : '4. Self-Service Account Deletion & 30-Day Grace Period'}
            </h2>
            <p>
              {isAr
                ? 'يمكنك طلب حذف حسابك في أي وقت من تبويب «إدارة وحذف الحساب» بعد إعادة التحقق الفوري من هويتك عبر Google. عند تقديم الطلب تُلغى تلقائياً طلباتك المفتوحة أو المسودات غير المتطابقة ويُفك حجز رسومها تلقائياً، ويدخل الحساب فترة سماح وانتظار لمدة 30 يوماً يمكنك خلالها استعادته قبل التنفيذ النهائي. وإذا بقيت التزامات متطابقة نشطة أو نوافذ محادثة مفتوحة، أو معاملات Paymob معلّقة، أو سجلات عجز/مطابقة مالية مفتوحة، أو نزاعات/شكاوى مفتوحة، أو ملكية المؤسس الوحيد دون نقلها، يتوقف التنفيذ النهائي مؤقتاً في حالة محجوزة (DELETION_BLOCKED) حتى زوال هذه العوائق، ثم تُحذف بيانات المصادقة وصور التوثيق والمعرّفات الشخصية نهائياً مع الاحتفاظ بسجلات الدفتر المالي والرقابة.'
                : 'You can request account deletion anytime from the "Account & Deletion" tab after fresh Google re-authentication. Upon request, unmatched open or draft requests are automatically canceled and their fee holds released, and the account enters a 30-day pending grace period during which you may reactivate it. Final execution pauses in a blocked state (DELETION_BLOCKED) if active matched obligations or open chat windows, pending Paymob transactions, open shortfalls or wallet reconciliations, open disputes, or sole Founder ownership remain unresolved; once cleared, permanent execution removes your auth profile, KYC media, and personal identifiers while preserving financial and audit records.'}
            </p>
          </section>

          <section className="space-y-2 text-sm text-stone-700 leading-relaxed">
            <h2 className="text-base font-bold text-[#14171A]">
              {isAr ? '5. التواصل وطلبات الخصوصية' : '5. Contact & Privacy Inquiries'}
            </h2>
            <p>
              {isAr ? 'لأي استفسار يخص الخصوصية أو البيانات يمكنك مراسلتنا على: ' : 'For privacy or data inquiries, contact us at: '}
              <a
                href={buildSupportMailtoHref(supportEmail)}
                className="font-mono-num text-[#0F766E] font-semibold hover:underline"
              >
                {supportEmail}
              </a>
              {isAuthenticated && onOpenSupport
                ? isAr
                  ? ' أو فتح تذكرة عبر «الشكاوى والدعم» داخل حسابك.'
                  : ' or submit an in-app ticket via "Complaints & Support".'
                : '.'}
            </p>
          </section>
        </article>
      )}
    </div>
  );
};
