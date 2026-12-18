import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Express } from 'express';
import { createApiApp } from '../../server.ts';
import { PaymobPaymentService } from './paymob.ts';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { FirestoreAccountService, createMeRouter } from './firestoreAccountService.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { ProfileReviewAdminService, createAdminRouter } from './profileReviewAdmin.ts';
import { FOUNDER_SUPER_ADMIN_EMAIL, type AdminActorIdentity, decideProfileReview } from '../domain/profileReview.ts';
import {
  adminDecideCategoryChangeRequest,
  adminReviewKyc,
  adminSetAccountStatus,
  decideReclassificationRequest,
  markAdminMessageReadInState,
  markAllAdminMessagesReadInState,
  replyComplaintInState,
  submitComplaintInState,
} from '../domain/engine.ts';
import { MAX_COMPLAINTS_PER_DAY } from '../domain/adminMessages.ts';
import { createInitialMarketplaceState } from '../domain/seed.ts';
import { sanitizeMarketplaceStateForAuthenticatedUser } from '../lib/clientSessionGuard.ts';

const SUPER_ADMIN: AdminActorIdentity = {
  uid: 'admin_founder_b2',
  email: FOUNDER_SUPER_ADMIN_EMAIL,
  emailVerified: true,
  displayName: 'Founder Admin',
};

const FULL_ADMIN: AdminActorIdentity = {
  uid: 'admin_full_b2',
  email: 'admin@sanayee.test',
  emailVerified: true,
  displayName: 'Operations Admin',
};

const REVIEWER_ADMIN: AdminActorIdentity = {
  uid: 'admin_reviewer_b2',
  email: 'reviewer@sanayee.test',
  emailVerified: true,
  displayName: 'Profile Reviewer',
};

const CUSTOMER_ACTOR = {
  uid: 'cust_b2_1',
  email: 'cust1@sanayee.test',
  emailVerified: true,
  displayName: 'Nour Hassan',
};

const PROVIDER_ACTOR = {
  uid: 'prov_b2_1',
  email: 'prov1@sanayee.test',
  emailVerified: true,
  displayName: 'Hassan Electrician',
};

const OTHER_CUSTOMER_ACTOR = {
  uid: 'cust_b2_other',
  email: 'other@sanayee.test',
  emailVerified: true,
  displayName: 'Other Customer',
};

const SUSPENDED_CUSTOMER_ACTOR = {
  uid: 'cust_b2_suspended',
  email: 'suspended@sanayee.test',
  emailVerified: true,
  displayName: 'Suspended Customer',
};

const UNVERIFIED_ACTOR = {
  uid: 'cust_b2_unverified',
  email: 'unverified@sanayee.test',
  emailVerified: false,
  displayName: 'Unverified User',
};

async function withServer(app: Express, fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function createBatch2Db(): IndexValidatingFirestoreEngine {
  const db = new IndexValidatingFirestoreEngine();
  const ts = new Date('2026-12-16T08:00:00.000Z');

  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: SUPER_ADMIN.uid,
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    bootstrappedAt: ts,
    bootstrappedBy: SUPER_ADMIN.uid,
    version: 1,
    transferCount: 0,
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed(`admins/${SUPER_ADMIN.uid}`, {
    uid: SUPER_ADMIN.uid,
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    email: SUPER_ADMIN.email,
    fullNameAr: 'المؤسس',
    fullNameEn: 'Founder Admin',
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed(`admins/${FULL_ADMIN.uid}`, {
    uid: FULL_ADMIN.uid,
    adminRole: 'ADMIN',
    status: 'ACTIVE',
    email: FULL_ADMIN.email,
    fullNameAr: 'مسؤول العمليات',
    fullNameEn: 'Operations Admin',
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed(`admins/${REVIEWER_ADMIN.uid}`, {
    uid: REVIEWER_ADMIN.uid,
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    email: REVIEWER_ADMIN.email,
    fullNameAr: 'مراجع الملفات',
    fullNameEn: 'Profile Reviewer',
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed(`users/${CUSTOMER_ACTOR.uid}`, {
    uid: CUSTOMER_ACTOR.uid,
    displayName: 'نور حسن',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'PENDING_REVIEW',
    reviewVersion: 1,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed(`users/${CUSTOMER_ACTOR.uid}/private/info`, {
    uid: CUSTOMER_ACTOR.uid,
    email: CUSTOMER_ACTOR.email,
    phone: '+201001234567',
    customerEnabled: true,
  });

  db.seed(`users/${OTHER_CUSTOMER_ACTOR.uid}`, {
    uid: OTHER_CUSTOMER_ACTOR.uid,
    displayName: 'عميل آخر',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    reviewVersion: 1,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed(`users/${OTHER_CUSTOMER_ACTOR.uid}/private/info`, {
    uid: OTHER_CUSTOMER_ACTOR.uid,
    email: OTHER_CUSTOMER_ACTOR.email,
    phone: '+201009998877',
    customerEnabled: true,
  });

  db.seed(`users/${SUSPENDED_CUSTOMER_ACTOR.uid}`, {
    uid: SUSPENDED_CUSTOMER_ACTOR.uid,
    displayName: 'حساب موقوف',
    role: 'CUSTOMER',
    accountStatus: 'SUSPENDED',
    suspensionReasonVisible: 'مخالفة شروط التواصل',
    profileReviewStatus: 'APPROVED',
    reviewVersion: 1,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed(`users/${SUSPENDED_CUSTOMER_ACTOR.uid}/private/info`, {
    uid: SUSPENDED_CUSTOMER_ACTOR.uid,
    email: SUSPENDED_CUSTOMER_ACTOR.email,
    phone: '+201007776655',
    customerEnabled: true,
  });

  db.seed(`users/${UNVERIFIED_ACTOR.uid}`, {
    uid: UNVERIFIED_ACTOR.uid,
    displayName: 'مستخدم غير موثق',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    reviewVersion: 1,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed(`users/${UNVERIFIED_ACTOR.uid}/private/info`, {
    uid: UNVERIFIED_ACTOR.uid,
    email: UNVERIFIED_ACTOR.email,
    phone: '+201005554433',
    customerEnabled: true,
  });

  db.seed(`users/${PROVIDER_ACTOR.uid}`, {
    uid: PROVIDER_ACTOR.uid,
    displayName: 'الأسطى حسن للكهرباء',
    role: 'PROVIDER',
    accountStatus: 'ACTIVE',
    kycStatus: 'PENDING_REVIEW',
    profileReviewStatus: 'PENDING_REVIEW',
    reviewVersion: 1,
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    primaryCategoryId: 'cat_electrical',
    secondaryCategoryIds: [],
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed(`users/${PROVIDER_ACTOR.uid}/private/info`, {
    uid: PROVIDER_ACTOR.uid,
    email: PROVIDER_ACTOR.email,
    phone: '+201112223344',
    customerEnabled: true,
    providerEnabled: true,
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    primaryCategoryId: 'cat_electrical',
    secondaryCategoryIds: [],
    nationalIdFrontUrl: 'kyc/prov_b2_1/front.jpg',
    nationalIdBackUrl: 'kyc/prov_b2_1/back.jpg',
  });

  db.seed('jobs/job_b2_owned', {
    id: 'job_b2_owned',
    customerId: CUSTOMER_ACTOR.uid,
    providerId: PROVIDER_ACTOR.uid,
    craftId: 'cat_electrical',
    title: 'تصليح لوحة مفاتيح كهرباء',
    status: 'MATCHED',
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed('matches/match_b2_owned', {
    id: 'match_b2_owned',
    jobId: 'job_b2_owned',
    customerId: CUSTOMER_ACTOR.uid,
    providerId: PROVIDER_ACTOR.uid,
    createdAt: ts,
  });

  db.seed('jobs/job_b2_foreign', {
    id: 'job_b2_foreign',
    customerId: OTHER_CUSTOMER_ACTOR.uid,
    providerId: null,
    craftId: 'cat_plumbing',
    title: 'إصلاح تسريب مياه',
    status: 'OPEN',
    createdAt: ts,
    updatedAt: ts,
  });

  return db;
}

function buildApiApp(db: IndexValidatingFirestoreEngine) {
  const persistence = new FirestoreProfileReviewPersistenceAdapter({ db });
  const adminService = new ProfileReviewAdminService({ persistence });
  const accountService = new FirestoreAccountService({ db });

  const actorMap = new Map<string, AdminActorIdentity>([
    [SUPER_ADMIN.uid, SUPER_ADMIN],
    [FULL_ADMIN.uid, FULL_ADMIN],
    [REVIEWER_ADMIN.uid, REVIEWER_ADMIN],
    [CUSTOMER_ACTOR.uid, CUSTOMER_ACTOR],
    [PROVIDER_ACTOR.uid, PROVIDER_ACTOR],
    [OTHER_CUSTOMER_ACTOR.uid, OTHER_CUSTOMER_ACTOR],
    [SUSPENDED_CUSTOMER_ACTOR.uid, SUSPENDED_CUSTOMER_ACTOR],
    [UNVERIFIED_ACTOR.uid, UNVERIFIED_ACTOR],
  ]);

  const resolveActor = (req: { header: (name: string) => string | undefined }) => {
    const uid = req.header('x-test-uid');
    if (!uid) return null;
    return actorMap.get(uid) ?? null;
  };

  const app = createApiApp(new PaymobPaymentService(), {
    meRouter: createMeRouter(accountService, { resolveActor }),
    adminRouter: createAdminRouter(adminService, { resolveActor }),
  });

  return { app, adminService, accountService };
}

test('Batch 2 Security Rules: admin_messages, complaints, and complaint_rate_limits lock client writes and restrict admin reads to full admins', () => {
  const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

  const admMsgIdx = rules.indexOf('match /admin_messages/{messageId}');
  const cmpIdx = rules.indexOf('match /complaints/{complaintId}');
  const rateIdx = rules.indexOf('match /complaint_rate_limits/{limitId}');
  assert.ok(admMsgIdx > 0, 'firestore.rules must declare /admin_messages/{messageId}');
  assert.ok(cmpIdx > admMsgIdx, 'firestore.rules must declare /complaints/{complaintId}');
  assert.ok(rateIdx > cmpIdx, 'firestore.rules must declare /complaint_rate_limits/{limitId}');

  const admMsgBlock = rules.slice(admMsgIdx, cmpIdx);
  assert.match(admMsgBlock, /resource\.data\.recipientUid == request\.auth\.uid/);
  assert.match(admMsgBlock, /allow create, update, delete:\s*if false;/);

  const cmpBlock = rules.slice(cmpIdx, rateIdx);
  assert.match(cmpBlock, /resource\.data\.uid == request\.auth\.uid \|\|\s*isFullAdmin\(\)/);
  assert.match(cmpBlock, /allow create, update, delete:\s*if false;/);
  assert.equal(cmpBlock.includes('isAnyActiveAdmin'), false);

  const rateBlock = rules.slice(rateIdx, rateIdx + 260);
  assert.match(rateBlock, /allow read, write:\s*if false;/);
});

test('Batch 2 Admin Decision Hooks: all 5 admin workflows emit idempotent, exact-copy AdminMessageRecords atomically', async () => {
  const db = createBatch2Db();
  const { adminService } = buildApiApp(db);

  // Seed pending category request + pending reclassification request
  const ts = new Date('2026-12-16T08:00:00.000Z');
  db.seed('category_requests/catreq_b2_1', {
    id: 'catreq_b2_1',
    providerId: PROVIDER_ACTOR.uid,
    requestType: 'ADD_SECONDARY',
    currentPrimaryCategoryId: 'cat_electrical',
    targetCategoryId: 'cat_plumbing',
    retainOldPrimaryAsSecondary: false,
    reconciliationPlan: [],
    reason: 'أعمل في السباكة أيضاً',
    status: 'PENDING_REVIEW',
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed('reclassification_requests/reclass_b2_1', {
    id: 'reclass_b2_1',
    providerId: PROVIDER_ACTOR.uid,
    targetProviderType: 'WORKSHOP',
    targetActivityType: 'SERVICES',
    storefrontPhotoUrl: 'kyc/prov_b2_1/storefront.jpg',
    reason: 'تطوير النشاط إلى ورشة معتمدة',
    status: 'PENDING_REVIEW',
    initiatedBy: 'PROVIDER',
    createdAt: ts,
    updatedAt: ts,
  });

  // 1. KYC / Profile Review decision (submitReviewDecision)
  const exactReviewReason = 'برجاء توضيح صورة البطاقة الخلفية وإعادة الإرسال.';
  const reviewRes = await adminService.submitReviewDecision({
    actor: REVIEWER_ADMIN,
    profileId: PROVIDER_ACTOR.uid,
    profileType: 'PROVIDER',
    decisionType: 'CHANGES_REQUESTED',
    reason: exactReviewReason,
    expectedVersion: 1,
    idempotencyKey: 'idem_prev_b2_1',
    nowIso: '2026-12-16T09:00:00.000Z',
  });
  assert.equal(reviewRes.ok, true);
  if (!reviewRes.ok) return;
  const kycMsg = db.readRaw(`admin_messages/admmsg_prev_${reviewRes.data.reviewRecord.id}`);
  assert.ok(kycMsg);
  assert.equal(kycMsg.recipientUid, PROVIDER_ACTOR.uid);
  assert.equal(kycMsg.category, 'KYC_REVIEW');
  assert.equal(kycMsg.decision, 'INFO');
  assert.equal(kycMsg.body, exactReviewReason);

  // Idempotent retry on same review key must not duplicate message
  const reviewRetry = await adminService.submitReviewDecision({
    actor: REVIEWER_ADMIN,
    profileId: PROVIDER_ACTOR.uid,
    profileType: 'PROVIDER',
    decisionType: 'CHANGES_REQUESTED',
    reason: exactReviewReason,
    expectedVersion: 1,
    idempotencyKey: 'idem_prev_b2_1',
    nowIso: '2026-12-16T09:00:00.000Z',
  });
  assert.equal(reviewRetry.ok, true);
  const afterRetryMsgs = (await db.collection('admin_messages').get()).docs;
  assert.equal(
    afterRetryMsgs.filter((d) => d.data()?.category === 'KYC_REVIEW').length,
    1
  );

  // 2. Category Change Request (decideCategoryRequest)
  const exactCatNote = 'تمت إضافة سباكة ومياه كفئة ثانوية بنجاح.';
  const catRes = await adminService.decideCategoryRequest({
    actor: FULL_ADMIN,
    requestId: 'catreq_b2_1',
    approve: true,
    adminNote: exactCatNote,
    nowIso: '2026-12-16T09:05:00.000Z',
  });
  assert.equal(catRes.ok, true);
  const catMsg = db.readRaw('admin_messages/admmsg_catreq_catreq_b2_1');
  assert.ok(catMsg);
  assert.equal(catMsg.recipientUid, PROVIDER_ACTOR.uid);
  assert.equal(catMsg.category, 'SECONDARY_TRADE');
  assert.equal(catMsg.decision, 'APPROVED');
  assert.equal(catMsg.body, exactCatNote);

  // 3. Reclassification Request (decideReclassification)
  const reclassRes = await adminService.decideReclassification({
    actor: FULL_ADMIN,
    requestId: 'reclass_b2_1',
    approve: false,
    adminNote: 'يرجى إرفاق صورة أوضح لواجهة الورشة.',
    nowIso: '2026-12-16T09:10:00.000Z',
  });
  assert.equal(reclassRes.ok, true);
  const reclassMsg = db.readRaw('admin_messages/admmsg_reclass_reclass_b2_1');
  assert.ok(reclassMsg);
  assert.equal(reclassMsg.recipientUid, PROVIDER_ACTOR.uid);
  assert.equal(reclassMsg.category, 'ACCOUNT_NOTICE');
  assert.equal(reclassMsg.decision, 'REJECTED');
  assert.equal(reclassMsg.body, 'يرجى إرفاق صورة أوضح لواجهة الورشة.');

  // 4. Account Status Notice (updateAccountStatus)
  const statusRes = await adminService.updateAccountStatus({
    actor: FULL_ADMIN,
    userId: CUSTOMER_ACTOR.uid,
    targetRole: 'CUSTOMER',
    nextStatus: 'SUSPENDED',
    visibleReason: 'تجاوز عدد الإلغاءات المتكررة خلال اليوم',
    internalNote: 'Review again in 48h',
    nowIso: '2026-12-16T09:15:00.000Z',
  });
  assert.equal(statusRes.ok, true);
  const allMsgsSnap = await db.collection('admin_messages').get();
  const acctMsgs = allMsgsSnap.docs.filter(
    (d) =>
      d.data()?.recipientUid === CUSTOMER_ACTOR.uid &&
      d.data()?.category === 'ACCOUNT_NOTICE'
  );
  assert.equal(acctMsgs.length, 1);
  assert.equal(acctMsgs[0].data()?.decision, 'INFO');
  assert.equal(acctMsgs[0].data()?.body, 'تجاوز عدد الإلغاءات المتكررة خلال اليوم');
});

test('Batch 2 User Admin Messages & Complaints APIs: auth, cross-user isolation, job ownership, suspended allowance, rate limit burst (5/UTC day), and Admin RBAC', async () => {
  const db = createBatch2Db();
  const { app, adminService } = buildApiApp(db);

  // Pre-seed two unread admin messages for CUSTOMER_ACTOR and one for OTHER_CUSTOMER_ACTOR
  const t1 = new Date('2026-12-16T09:00:00.000Z');
  const t2 = new Date('2026-12-16T10:00:00.000Z');
  db.seed('admin_messages/adm_c1_old', {
    id: 'adm_c1_old',
    recipientUid: CUSTOMER_ACTOR.uid,
    category: 'KYC_REVIEW',
    decision: 'APPROVED',
    subjectAr: 'اعتماد الملف',
    subjectEn: 'Profile Approved',
    body: 'تم اعتماد حسابك',
    relatedEntityId: 'prev_1',
    createdAt: t1,
    readAt: null,
  });
  db.seed('admin_messages/adm_c1_new', {
    id: 'adm_c1_new',
    recipientUid: CUSTOMER_ACTOR.uid,
    category: 'ACCOUNT_NOTICE',
    decision: 'INFO',
    subjectAr: 'إشعار إداري',
    subjectEn: 'Account Notice',
    body: 'تنبيه إداري جديد',
    relatedEntityId: CUSTOMER_ACTOR.uid,
    createdAt: t2,
    readAt: null,
  });
  db.seed('admin_messages/adm_other_1', {
    id: 'adm_other_1',
    recipientUid: OTHER_CUSTOMER_ACTOR.uid,
    category: 'ACCOUNT_NOTICE',
    decision: 'INFO',
    subjectAr: 'رسالة تخص مستخدم آخر',
    subjectEn: 'Foreign Message',
    body: 'محتوى خاص',
    relatedEntityId: OTHER_CUSTOMER_ACTOR.uid,
    createdAt: t2,
    readAt: null,
  });

  await withServer(app, async (baseUrl) => {
    // 1. GET /api/me/admin-messages returns newest-first + accurate unreadCount and never leaks other users
    const listMsgsRes = await fetch(`${baseUrl}/api/me/admin-messages`, {
      headers: { 'x-test-uid': CUSTOMER_ACTOR.uid },
    });
    assert.equal(listMsgsRes.status, 200);
    const listMsgsJson = await listMsgsRes.json();
    assert.equal(listMsgsJson.ok, true);
    assert.equal(listMsgsJson.data.unreadCount, 2);
    assert.deepEqual(
      listMsgsJson.data.messages.map((m: { id: string }) => m.id),
      ['adm_c1_new', 'adm_c1_old']
    );

    // 2. Cross-user mark-read blocked with 403
    const crossReadRes = await fetch(`${baseUrl}/api/me/admin-messages/adm_other_1/read`, {
      method: 'POST',
      headers: { 'x-test-uid': CUSTOMER_ACTOR.uid },
    });
    assert.equal(crossReadRes.status, 403);

    // 3. Own mark-read succeeds and reduces unreadCount
    const ownReadRes = await fetch(`${baseUrl}/api/me/admin-messages/adm_c1_new/read`, {
      method: 'POST',
      headers: { 'x-test-uid': CUSTOMER_ACTOR.uid },
    });
    assert.equal(ownReadRes.status, 200);
    const ownReadJson = await ownReadRes.json();
    assert.ok(ownReadJson.data.message.readAt);

    // 4. Mark-all-read marks remaining caller unread message without touching OTHER_CUSTOMER_ACTOR
    const markAllRes = await fetch(`${baseUrl}/api/me/admin-messages/mark-all-read`, {
      method: 'POST',
      headers: { 'x-test-uid': CUSTOMER_ACTOR.uid },
    });
    assert.equal(markAllRes.status, 200);
    const markAllJson = await markAllRes.json();
    assert.equal(markAllJson.data.updatedCount, 1);
    assert.equal(db.readRaw('admin_messages/adm_other_1')?.readAt, null);

    // 5. Complaints strict allowlist rejects unexpected fields (400 UNEXPECTED_FIELDS)
    const badFieldsRes = await fetch(`${baseUrl}/api/me/complaints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': CUSTOMER_ACTOR.uid },
      body: JSON.stringify({
        category: 'TECHNICAL_ISSUE',
        subject: 'مشكلة في التطبيق',
        message: 'تواجهني مشكلة عند فتح صفحة الطلبات الخاصة بي.',
        status: 'CLOSED',
      }),
    });
    assert.equal(badFieldsRes.status, 400);
    const badFieldsJson = await badFieldsRes.json();
    assert.equal(badFieldsJson.code, 'UNEXPECTED_FIELDS');

    // 6. Unverified user rejected (403)
    const unverifiedRes = await fetch(`${baseUrl}/api/me/complaints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': UNVERIFIED_ACTOR.uid },
      body: JSON.stringify({
        category: 'TECHNICAL_ISSUE',
        subject: 'مشكلة حساب',
        message: 'أحتاج المساعدة في تفعيل الحساب وتوثيق البيانات.',
      }),
    });
    assert.equal(unverifiedRes.status, 403);

    // 7. Missing relatedJobId -> 404; Foreign relatedJobId -> 403
    const missingJobRes = await fetch(`${baseUrl}/api/me/complaints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': CUSTOMER_ACTOR.uid },
      body: JSON.stringify({
        category: 'JOB_MATCH_ISSUE',
        relatedJobId: 'job_does_not_exist',
        subject: 'طلب غير موجود',
        message: 'رسالة طويلة لاختبار عدم وجود الطلب المرتبط.',
      }),
    });
    assert.equal(missingJobRes.status, 404);

    const foreignJobRes = await fetch(`${baseUrl}/api/me/complaints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': CUSTOMER_ACTOR.uid },
      body: JSON.stringify({
        category: 'JOB_MATCH_ISSUE',
        relatedJobId: 'job_b2_foreign',
        subject: 'طلب يخص مستخدماً آخر',
        message: 'رسالة طويلة لاختبار منع ربط طلب غير مملوك للمستخدم.',
      }),
    });
    assert.equal(foreignJobRes.status, 403);

    // 8. Suspended user IS ALLOWED to submit Support complaint (201)
    const suspendedRes = await fetch(`${baseUrl}/api/me/complaints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': SUSPENDED_CUSTOMER_ACTOR.uid },
      body: JSON.stringify({
        category: 'PARTY_COMPLAINT',
        subject: 'استفسار عن سبب تعليق الحساب',
        message: 'أرجو مراجعة سبب إيقاف حسابي وتوضيح الخطوات المطلوبة لإعادة التفعيل.',
        userRoleContext: 'CUSTOMER',
      }),
    });
    assert.equal(suspendedRes.status, 201);
    const suspendedJson = await suspendedRes.json();
    assert.equal(suspendedJson.data.complaint.status, 'OPEN');
    assert.equal(suspendedJson.data.complaint.userName, 'حساب موقوف');
    assert.equal(suspendedJson.data.complaint.userPhone, '+201007776655');

    // 9. Valid complaint with owned relatedJobId snapshots summary & author fields
    const validCmpRes = await fetch(`${baseUrl}/api/me/complaints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': CUSTOMER_ACTOR.uid },
      body: JSON.stringify({
        category: 'JOB_MATCH_ISSUE',
        relatedJobId: 'job_b2_owned',
        subject: 'تأخر في تنفيذ طلب الكهرباء',
        message: 'تمت المطابقة ولكن لم يبدأ التنفيذ في الموعد المتفق عليه.',
        userRoleContext: 'CUSTOMER',
      }),
    });
    assert.equal(validCmpRes.status, 201);
    const validCmpJson = await validCmpRes.json();
    const createdComplaintId = validCmpJson.data.complaint.id as string;
    assert.equal(validCmpJson.data.complaint.relatedJobId, 'job_b2_owned');
    assert.ok(validCmpJson.data.complaint.relatedJobSummary.includes('تصليح لوحة مفاتيح كهرباء'));
    assert.equal(validCmpJson.data.complaint.userName, 'نور حسن');
    assert.equal(validCmpJson.data.complaint.userPhone, '+201001234567');

    // 10. Concurrency-safe daily rate limit: 8 parallel submissions for PROVIDER_ACTOR -> max 5 succeed, 3 get 429
    const burstResponses = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        fetch(`${baseUrl}/api/me/complaints`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-uid': PROVIDER_ACTOR.uid },
          body: JSON.stringify({
            category: 'WALLET_PAYMENT',
            relatedJobId: 'job_b2_owned',
            subject: `مراجعة رصيد رقم ${idx + 1}`,
            message: `تفاصيل استفسار المحفظة والمطابقة للطلب رقم ${idx + 1} بشكل واضح.`,
            userRoleContext: 'PROVIDER',
          }),
        })
      )
    );
    const burstStatuses = burstResponses.map((r) => r.status);
    assert.equal(
      burstStatuses.filter((s) => s === 201).length,
      MAX_COMPLAINTS_PER_DAY,
      `Expected exactly ${MAX_COMPLAINTS_PER_DAY} complaints accepted under parallel burst, got ${JSON.stringify(burstStatuses)}`
    );
    assert.equal(burstStatuses.filter((s) => s === 429).length, 8 - MAX_COMPLAINTS_PER_DAY);

    // 11. Admin Complaints RBAC: unauthenticated 401, regular user 403, PROFILE_REVIEW_ADMIN 403
    assert.equal((await fetch(`${baseUrl}/api/admin/complaints`)).status, 401);
    assert.equal(
      (
        await fetch(`${baseUrl}/api/admin/complaints`, {
          headers: { 'x-test-uid': CUSTOMER_ACTOR.uid },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/admin/complaints`, {
          headers: { 'x-test-uid': REVIEWER_ADMIN.uid },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/admin/complaints/${createdComplaintId}/reply`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-uid': REVIEWER_ADMIN.uid },
          body: JSON.stringify({ reply: 'محاولة غير مصرح بها', status: 'REPLIED' }),
        })
      ).status,
      403
    );

    // 12. Full ADMIN / SUPER_ADMIN can list complaints & reply (delivering COMPLAINT_REPLY AdminMessage)
    const adminListRes = await fetch(`${baseUrl}/api/admin/complaints`, {
      headers: { 'x-test-uid': FULL_ADMIN.uid },
    });
    assert.equal(adminListRes.status, 200);
    const adminListJson = await adminListRes.json();
    assert.ok(adminListJson.openCount >= 7);

    // Unexpected field on reply -> 400 UNEXPECTED_FIELDS
    const badReplyFieldRes = await fetch(
      `${baseUrl}/api/admin/complaints/${createdComplaintId}/reply`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': FULL_ADMIN.uid },
        body: JSON.stringify({ reply: 'تمت المتابعة', uid: 'spoofed' }),
      }
    );
    assert.equal(badReplyFieldRes.status, 400);

    const exactAdminReply = 'تم التواصل مع الفني وحل التأخير وإعادة جدولة الزيارة.';
    const replyRes = await fetch(`${baseUrl}/api/admin/complaints/${createdComplaintId}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': FULL_ADMIN.uid },
      body: JSON.stringify({ reply: exactAdminReply, status: 'REPLIED' }),
    });
    assert.equal(replyRes.status, 200);
    const replyJson = await replyRes.json();
    assert.equal(replyJson.complaint.status, 'REPLIED');
    assert.equal(replyJson.complaint.adminReply, exactAdminReply);
    assert.ok(replyJson.createdAdminMessage);
    assert.equal(replyJson.createdAdminMessage.category, 'COMPLAINT_REPLY');
    assert.equal(replyJson.createdAdminMessage.decision, 'REPLIED');
    assert.equal(replyJson.createdAdminMessage.body, exactAdminReply);

    // Re-submitting identical reply OR closing without new reply must NOT create duplicate AdminMessage
    const repeatReplyRes = await adminService.replyComplaint({
      actor: FULL_ADMIN,
      complaintId: createdComplaintId,
      reply: exactAdminReply,
      status: 'REPLIED',
    });
    assert.equal(repeatReplyRes.ok, true);
    if (repeatReplyRes.ok) {
      assert.equal(repeatReplyRes.data.createdAdminMessage, null);
    }

    const closeOnlyRes = await adminService.replyComplaint({
      actor: FULL_ADMIN,
      complaintId: createdComplaintId,
      status: 'CLOSED',
    });
    assert.equal(closeOnlyRes.ok, true);
    if (closeOnlyRes.ok) {
      assert.equal(closeOnlyRes.data.complaint.status, 'CLOSED');
      assert.equal(closeOnlyRes.data.createdAdminMessage, null);
    }

    // Customer now sees both the closed complaint with reply AND the unread COMPLAINT_REPLY in Admin Messages
    const myCmpAfter = await fetch(`${baseUrl}/api/me/complaints`, {
      headers: { 'x-test-uid': CUSTOMER_ACTOR.uid },
    });
    const myCmpJson = await myCmpAfter.json();
    assert.equal(myCmpJson.data.complaints.length, 1);
    assert.equal(myCmpJson.data.complaints[0].status, 'CLOSED');
    assert.equal(myCmpJson.data.complaints[0].adminReply, exactAdminReply);

    const myMsgsAfter = await fetch(`${baseUrl}/api/me/admin-messages`, {
      headers: { 'x-test-uid': CUSTOMER_ACTOR.uid },
    });
    const myMsgsJson = await myMsgsAfter.json();
    assert.equal(myMsgsJson.data.unreadCount, 1);
    const replyMsgs = myMsgsJson.data.messages.filter(
      (m: { category: string }) => m.category === 'COMPLAINT_REPLY'
    );
    assert.equal(replyMsgs.length, 1);
    assert.equal(replyMsgs[0].body, exactAdminReply);
  });
});

test('Batch 2 Domain Demo Parity & Client Session Guard: all demo hooks + complaint lifecycle + auth sanitization', () => {
  let state = createInitialMarketplaceState('2026-12-16T08:00:00.000Z');
  const demoAdmin: AdminActorIdentity = {
    uid: 'admin_ops',
    email: 'ops@sanayee.local',
    emailVerified: true,
    displayName: 'Operations Admin',
  };

  // 1. Demo Profile Review emits AdminMessage
  const prevRes = decideProfileReview(state, {
    actor: demoAdmin,
    profileId: 'prov_karim',
    profileType: 'PROVIDER',
    decisionType: 'APPROVED',
    reason: 'تم اعتماد أوراقك في المعاينة.',
    nowIso: '2026-12-16T08:05:00.000Z',
  });
  assert.equal(prevRes.ok, true);
  if (!prevRes.ok) return;
  state = prevRes.state;
  assert.ok(
    (state.adminMessages ?? []).some(
      (m) => m.recipientUid === 'prov_karim' && m.category === 'KYC_REVIEW' && m.decision === 'APPROVED'
    )
  );

  // 2. Demo KYC direct review emits AdminMessage
  const kycRes = adminReviewKyc(state, {
    providerId: 'prov_hassan',
    action: 'REQUEST_CORRECTION',
    reason: 'يرجى تحديث صورة البطاقة.',
    requestedFields: { national_id_front_url: 'صورة أوضح للبطاقة' },
    nowIso: '2026-12-16T08:10:00.000Z',
  });
  assert.equal(kycRes.ok, true);
  if (!kycRes.ok) return;
  state = kycRes.state;

  // 3. Demo Account Status emits AdminMessage
  const suspRes = adminSetAccountStatus(state, {
    userId: 'cust_nour',
    targetRole: 'CUSTOMER',
    nextStatus: 'SUSPENDED',
    visibleReason: 'تعليق تجريبي',
    internalNote: 'note',
    nowIso: '2026-12-16T08:12:00.000Z',
  });
  assert.equal(suspRes.ok, true);
  if (!suspRes.ok) return;
  state = suspRes.state;
  assert.ok(
    (state.adminMessages ?? []).some(
      (m) => m.recipientUid === 'cust_nour' && m.category === 'ACCOUNT_NOTICE' && m.body === 'تعليق تجريبي'
    )
  );

  // 4. Demo Submit Complaint + Admin Reply + Mark All Read
  const cmpRes = submitComplaintInState(state, {
    uid: 'cust_nour',
    userRoleContext: 'CUSTOMER',
    category: 'TECHNICAL_ISSUE',
    relatedJobId: null,
    subject: 'اختبار شكوى تجريبية',
    message: 'محتوى شكوى تجريبية لاختبار تدفق الشكاوى والدعم بالكامل.',
    nowIso: '2026-12-16T08:15:00.000Z',
  });
  assert.equal(cmpRes.ok, true);
  if (!cmpRes.ok) return;
  state = cmpRes.state;

  const cmpId = cmpRes.data.complaint.id;
  const replyRes = replyComplaintInState(state, {
    complaintId: cmpId,
    adminUid: 'admin_ops',
    adminName: 'Operations Admin',
    reply: 'تم استلام الشكوى التجريبية والرد عليها بنجاح.',
    status: 'REPLIED',
    nowIso: '2026-12-16T08:20:00.000Z',
  });
  assert.equal(replyRes.ok, true);
  if (!replyRes.ok) return;
  state = replyRes.state;
  assert.ok(replyRes.data.createdAdminMessage);

  const readOne = markAdminMessageReadInState(state, {
    uid: 'cust_nour',
    messageId: replyRes.data.createdAdminMessage!.id,
  });
  assert.equal(readOne.ok, true);
  if (!readOne.ok) return;
  state = readOne.state;

  const readAll = markAllAdminMessagesReadInState(state, { uid: 'cust_nour' });
  assert.equal(readAll.ok, true);
  if (!readAll.ok) return;
  state = readAll.state;
  assert.equal(
    (state.adminMessages ?? []).filter((m) => m.recipientUid === 'cust_nour' && !m.readAt).length,
    0
  );

  // 5. Demo Category & Reclassification helpers remain exported & valid
  assert.equal(typeof adminDecideCategoryChangeRequest, 'function');
  assert.equal(typeof decideReclassificationRequest, 'function');

  // 6. ClientSessionGuard strips synthetic Demo adminMessages & complaints when signing into a cloud UID
  const sanitized = sanitizeMarketplaceStateForAuthenticatedUser(state, 'real_cloud_uid_99');
  assert.equal((sanitized.adminMessages ?? []).length, 0);
  assert.equal((sanitized.complaints ?? []).length, 0);
});

test('EDGE-01: updateAccountStatus is idempotent no-op when status already matches nextStatus (zero duplicate admin_messages, audit_logs, or token revocations)', async () => {
  const db = createBatch2Db();
  let revokeCalls = 0;
  const adminOps = new FirestoreAdminOperationsAdapter({
    db,
    authClient: {
      revokeRefreshTokens: async () => {
        revokeCalls += 1;
      },
    },
  });

  // 1. First suspend on ACTIVE customer transitions status, creates 1 admin_message, 1 audit_log, and revokes tokens once
  const firstSuspend = await adminOps.updateAccountStatus({
    actor: SUPER_ADMIN,
    userId: CUSTOMER_ACTOR.uid,
    targetRole: 'CUSTOMER',
    nextStatus: 'SUSPENDED',
    visibleReason: 'مخالفة شروط الاستخدام المتكررة',
    internalNote: 'Confirmed policy breach',
    nowIso: '2026-12-16T11:00:00.000Z',
  });
  assert.equal(firstSuspend.ok, true);
  assert.equal(firstSuspend.httpStatus, 200);
  assert.equal(revokeCalls, 1);

  const msgsAfterFirst = db.countCollection('admin_messages');
  const auditsAfterFirst = db.countCollection('audit_logs');
  assert.equal(msgsAfterFirst, 1);
  assert.equal(auditsAfterFirst, 1);

  // 2. Repeated suspend with different timestamp is an idempotent 200 no-op
  const repeatSuspend = await adminOps.updateAccountStatus({
    actor: SUPER_ADMIN,
    userId: CUSTOMER_ACTOR.uid,
    targetRole: 'CUSTOMER',
    nextStatus: 'SUSPENDED',
    visibleReason: 'مخالفة شروط الاستخدام المتكررة',
    internalNote: 'Duplicate button click',
    nowIso: '2026-12-16T11:05:00.000Z',
  });
  assert.equal(repeatSuspend.ok, true);
  assert.equal(repeatSuspend.httpStatus, 200);
  assert.equal(db.countCollection('admin_messages'), msgsAfterFirst);
  assert.equal(db.countCollection('audit_logs'), auditsAfterFirst);
  assert.equal(revokeCalls, 1, 'No-op repeated suspend must not redundantly revoke tokens');

  // 3. Reactivating transitions SUSPENDED -> ACTIVE and writes 1 new admin_message + 1 new audit_log
  const firstReactivate = await adminOps.updateAccountStatus({
    actor: SUPER_ADMIN,
    userId: CUSTOMER_ACTOR.uid,
    targetRole: 'CUSTOMER',
    nextStatus: 'ACTIVE',
    visibleReason: '',
    internalNote: 'Appeal accepted',
    nowIso: '2026-12-16T11:10:00.000Z',
  });
  assert.equal(firstReactivate.ok, true);
  assert.equal(db.countCollection('admin_messages'), msgsAfterFirst + 1);
  assert.equal(db.countCollection('audit_logs'), auditsAfterFirst + 1);

  // 4. Repeated reactivate on already ACTIVE account is an idempotent 200 no-op
  const repeatReactivate = await adminOps.updateAccountStatus({
    actor: SUPER_ADMIN,
    userId: CUSTOMER_ACTOR.uid,
    targetRole: 'CUSTOMER',
    nextStatus: 'ACTIVE',
    visibleReason: '',
    internalNote: 'Duplicate reactivate click',
    nowIso: '2026-12-16T11:15:00.000Z',
  });
  assert.equal(repeatReactivate.ok, true);
  assert.equal(repeatReactivate.httpStatus, 200);
  assert.equal(db.countCollection('admin_messages'), msgsAfterFirst + 1);
  assert.equal(db.countCollection('audit_logs'), auditsAfterFirst + 1);
});

