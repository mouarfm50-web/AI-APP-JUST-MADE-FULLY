import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FOUNDER_SUPER_ADMIN_EMAIL,
  type AdminActorIdentity,
} from '../domain/profileReview.ts';
import {
  filterActiveCategoriesForSelection,
  MAX_CATEGORY_NOTICE_LENGTH,
  normalizeCategoryNotice,
  resolveCategoryNotice,
} from '../domain/categories.ts';
import { resolveMatchFee } from '../domain/fees.ts';
import {
  adminCreateCategory,
  adminDeleteOrDeactivateCategory,
  adminReactivateCategory,
  adminUpdateCategoryConfig,
} from '../domain/engine.ts';
import { ADOPTED_CATEGORIES, createInitialMarketplaceState } from '../domain/seed.ts';
import {
  buildSupportMailtoHref,
  DEFAULT_SUPPORT_EMAIL,
  resolveSupportEmail,
} from '../lib/supportContact.ts';
import { parseLegalRoute } from '../components/LegalPagesView.tsx';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { FirestoreAccountService } from './firestoreAccountService.ts';
import {
  ensureNearbyDeliveryCatalogSeeded,
  FirestoreAdminOperationsAdapter,
} from './firestoreAdminOperationsAdapter.ts';
import { ProfileReviewAdminService } from './profileReviewAdmin.ts';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';

const SUPER_ADMIN: AdminActorIdentity = {
  uid: 'admin_founder_1',
  email: FOUNDER_SUPER_ADMIN_EMAIL,
  emailVerified: true,
  displayName: 'Founder Admin',
};

const REVIEWER_ADMIN: AdminActorIdentity = {
  uid: 'admin_reviewer_1',
  email: 'reviewer@sanayee.test',
  emailVerified: true,
  displayName: 'Profile Reviewer',
};

const REGULAR_USER: AdminActorIdentity = {
  uid: 'cust_user_1',
  email: 'customer@sanayee.test',
  emailVerified: true,
  displayName: 'Customer One',
};

function createSeededAdminDb(): IndexValidatingFirestoreEngine {
  const db = new IndexValidatingFirestoreEngine();
  const ts = new Date('2026-12-17T00:00:00.000Z');

  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: 'admin_founder_1',
    ownerEmail: FOUNDER_SUPER_ADMIN_EMAIL,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    bootstrappedAt: ts,
    bootstrappedBy: 'admin_founder_1',
    version: 1,
    transferCount: 0,
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed('admins/admin_founder_1', {
    uid: 'admin_founder_1',
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    email: FOUNDER_SUPER_ADMIN_EMAIL,
    fullNameAr: 'المؤسس',
    fullNameEn: 'Founder Admin',
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed('admins/admin_reviewer_1', {
    uid: 'admin_reviewer_1',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    email: 'reviewer@sanayee.test',
    fullNameAr: 'مراجع',
    fullNameEn: 'Profile Reviewer',
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed('users/cust_user_1', {
    uid: 'cust_user_1',
    displayName: 'Customer One',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    createdAt: ts,
    updatedAt: ts,
  });

  return db;
}

test('Batch 3 Seed: cat_nearby_delivery and 5 EGP fee overrides are seeded cleanly without altering global defaults', () => {
  const nearby = ADOPTED_CATEGORIES.find((c) => c.id === 'cat_nearby_delivery');
  assert.ok(nearby, 'cat_nearby_delivery must exist in ADOPTED_CATEGORIES');
  assert.equal(nearby.nameAr, 'مشاوير وتوصيل قريب (محيط مشي)');
  assert.equal(nearby.nameEn, 'Nearby Errands & Walking Delivery');
  assert.equal(nearby.activityApplicability, 'SERVICES');
  assert.equal(nearby.isActive, true);
  assert.ok(nearby.noticeAr && nearby.noticeAr.includes('20 ج.م'));
  assert.ok(nearby.noticeEn && nearby.noticeEn.includes('20 EGP'));

  const state = createInitialMarketplaceState('2026-12-17T00:00:00.000Z');
  assert.equal(state.settings.defaultCustomerFeeEgp, 20);
  assert.equal(state.settings.defaultProviderFeeEgp, 20);
  assert.equal(state.settings.defaultCommercialFeeEgp, 25);

  const plumbing = ADOPTED_CATEGORIES.find((c) => c.id === 'cat_plumbing')!;
  const custNearbyFee = resolveMatchFee({
    side: 'CUSTOMER',
    category: nearby,
    parentCategory: null,
    activityType: 'SERVICES',
    feeConfigs: state.feeConfigs,
    settings: state.settings,
  });
  const provNearbyFee = resolveMatchFee({
    side: 'PROVIDER',
    category: nearby,
    parentCategory: null,
    activityType: 'SERVICES',
    feeConfigs: state.feeConfigs,
    settings: state.settings,
  });
  const custPlumbingFee = resolveMatchFee({
    side: 'CUSTOMER',
    category: plumbing,
    parentCategory: null,
    activityType: 'SERVICES',
    feeConfigs: state.feeConfigs,
    settings: state.settings,
  });

  assert.equal(custNearbyFee.amountEgp, 5);
  assert.equal(custNearbyFee.scope, 'CATEGORY_OVERRIDE');
  assert.equal(provNearbyFee.amountEgp, 5);
  assert.equal(provNearbyFee.scope, 'CATEGORY_OVERRIDE');
  assert.equal(custPlumbingFee.amountEgp, 20);
  assert.equal(custPlumbingFee.scope, 'GENERAL_DEFAULT');
});

test('Batch 3 Domain: notice normalization, localization fallback, and archived category filtering', () => {
  assert.deepEqual(normalizeCategoryNotice(undefined), { ok: true, value: null });
  assert.deepEqual(normalizeCategoryNotice(null), { ok: true, value: null });
  assert.deepEqual(normalizeCategoryNotice('   \n  '), { ok: true, value: null });
  assert.deepEqual(normalizeCategoryNotice('  خدمة سريعة  '), { ok: true, value: 'خدمة سريعة' });
  assert.equal(normalizeCategoryNotice('x'.repeat(MAX_CATEGORY_NOTICE_LENGTH + 1)).ok, false);

  assert.equal(
    resolveCategoryNotice({ noticeAr: 'توضيح عربي', noticeEn: 'English note' }, 'ar'),
    'توضيح عربي'
  );
  assert.equal(
    resolveCategoryNotice({ noticeAr: 'توضيح عربي', noticeEn: 'English note' }, 'en'),
    'English note'
  );
  // Fallback to available language if active locale notice is blank
  assert.equal(resolveCategoryNotice({ noticeAr: 'توضيح عربي فقط', noticeEn: null }, 'en'), 'توضيح عربي فقط');
  assert.equal(resolveCategoryNotice({ noticeAr: '', noticeEn: 'English only' }, 'ar'), 'English only');
  assert.equal(resolveCategoryNotice({ noticeAr: null, noticeEn: '   ' }, 'ar'), null);

  let state = createInitialMarketplaceState('2026-12-17T00:00:00.000Z');
  const created = adminCreateCategory(state, {
    nameAr: 'تركيب فلاتر مياه',
    nameEn: 'Water Filter Installation',
    parentId: null,
    activityApplicability: 'SERVICES',
    openWindowMinutes: null,
    noticeAr: '  تحقق من نوع الشمعة قبل الزيارة  ',
    noticeEn: 'Confirm filter stage count beforehand.',
  });
  assert.equal(created.ok, true);
  state = created.state;
  const createdId = created.data.category.id;
  assert.equal(created.data.category.noticeAr, 'تحقق من نوع الشمعة قبل الزيارة');
  assert.equal(created.data.category.noticeEn, 'Confirm filter stage count beforehand.');

  // Update notice and clear English notice to null
  const updated = adminUpdateCategoryConfig(state, {
    categoryId: createdId,
    activityApplicability: 'SERVICES',
    openWindowMinutes: null,
    isActive: true,
    noticeAr: 'توضيح محدث',
    noticeEn: '',
  });
  assert.equal(updated.ok, true);
  state = updated.state;
  const updatedCat = state.categories.find((c) => c.id === createdId);
  assert.equal(updatedCat?.noticeAr, 'توضيح محدث');
  assert.equal(updatedCat?.noticeEn, null);

  // Archive hides category from active pickers, Restore brings it back
  const archived = adminDeleteOrDeactivateCategory(state, {
    categoryId: createdId,
    mode: 'deactivate',
  });
  assert.equal(archived.ok, true);
  state = archived.state;
  assert.equal(filterActiveCategoriesForSelection(state.categories).some((c) => c.id === createdId), false);
  // Still preserved in full state.categories for historical records
  assert.equal(state.categories.find((c) => c.id === createdId)?.isActive, false);

  const restored = adminReactivateCategory(state, { categoryId: createdId });
  assert.equal(restored.ok, true);
  state = restored.state;
  assert.equal(filterActiveCategoriesForSelection(state.categories).some((c) => c.id === createdId), true);
});

test('Batch 3 Legal Routing & Configurable Support Email resolvers', () => {
  assert.equal(parseLegalRoute('/terms'), 'terms');
  assert.equal(parseLegalRoute('/terms/'), 'terms');
  assert.equal(parseLegalRoute('/privacy'), 'privacy');
  assert.equal(parseLegalRoute('/privacy/'), 'privacy');
  assert.equal(parseLegalRoute('/'), null);
  assert.equal(parseLegalRoute('/api/health'), null);

  assert.equal(resolveSupportEmail(''), DEFAULT_SUPPORT_EMAIL);
  assert.equal(resolveSupportEmail('not-an-email'), DEFAULT_SUPPORT_EMAIL);
  assert.equal(resolveSupportEmail('care@example.com'), 'care@example.com');
  assert.equal(buildSupportMailtoHref('care@example.com'), 'mailto:care@example.com');
});

test('Batch 3 Startup Seed: ensureNearbyDeliveryCatalogSeeded is idempotent and never overwrites admin edits, archives, or tombstones', async () => {
  const db = new IndexValidatingFirestoreEngine();
  const toTimestamp = (iso: string) => new Date(iso);

  // 1. Fresh DB -> seeds cat_nearby_delivery and both 5 EGP fee overrides + marker
  const firstRun = await ensureNearbyDeliveryCatalogSeeded({
    db,
    toTimestamp,
    nowIso: '2026-12-17T01:00:00.000Z',
  });
  assert.equal(firstRun.applied, true);
  assert.equal(db.readRaw('categories/cat_nearby_delivery')?.nameAr, 'مشاوير وتوصيل قريب (محيط مشي)');
  assert.equal(db.readRaw('fee_configs/fee_customer_category_override_cat_nearby_delivery_all')?.amountEgp, 5);
  assert.equal(db.readRaw('fee_configs/fee_provider_category_override_cat_nearby_delivery_all')?.amountEgp, 5);
  assert.equal(db.readRaw('platform_settings/nearby_delivery_seed_v1')?.seeded, true);

  // 2. Repeated startup -> idempotent no-op
  const secondRun = await ensureNearbyDeliveryCatalogSeeded({ db, toTimestamp });
  assert.equal(secondRun.applied, false);

  // 3. Existing DB where admin already edited/archived category & fee BEFORE marker existed -> preserved
  const dbExistingEdited = new IndexValidatingFirestoreEngine();
  dbExistingEdited.seed('categories/cat_nearby_delivery', {
    id: 'cat_nearby_delivery',
    slug: 'nearby-delivery',
    nameAr: 'اسم معدل من الإدارة',
    nameEn: 'Admin Edited Delivery',
    parentId: null,
    activityApplicability: 'SERVICES',
    isActive: false,
    openWindowMinutes: 25,
    noticeAr: null,
    noticeEn: null,
  });
  dbExistingEdited.seed('fee_configs/fee_customer_category_override_cat_nearby_delivery_all', {
    id: 'fee_customer_category_override_cat_nearby_delivery_all',
    side: 'CUSTOMER',
    scope: 'CATEGORY_OVERRIDE',
    categoryId: 'cat_nearby_delivery',
    activityType: null,
    amountEgp: 12,
  });
  dbExistingEdited.seed('fee_configs/fee_provider_category_override_cat_nearby_delivery_all', {
    id: 'fee_provider_category_override_cat_nearby_delivery_all',
    side: 'PROVIDER',
    scope: 'CATEGORY_OVERRIDE',
    categoryId: 'cat_nearby_delivery',
    activityType: null,
    amountEgp: 5,
    deleted: true,
  });

  await ensureNearbyDeliveryCatalogSeeded({ db: dbExistingEdited, toTimestamp });
  assert.equal(dbExistingEdited.readRaw('categories/cat_nearby_delivery')?.nameAr, 'اسم معدل من الإدارة');
  assert.equal(dbExistingEdited.readRaw('categories/cat_nearby_delivery')?.isActive, false);
  assert.equal(dbExistingEdited.readRaw('categories/cat_nearby_delivery')?.noticeAr, null);
  assert.equal(
    dbExistingEdited.readRaw('fee_configs/fee_customer_category_override_cat_nearby_delivery_all')?.amountEgp,
    12
  );
  assert.equal(
    dbExistingEdited.readRaw('fee_configs/fee_provider_category_override_cat_nearby_delivery_all')?.deleted,
    true
  );

  // 4. Tombstoned deletion BEFORE marker existed -> never resurrected
  const dbTombstoned = new IndexValidatingFirestoreEngine();
  dbTombstoned.seed('platform_settings/category_tombstones', {
    deletedIds: ['cat_nearby_delivery'],
  });
  const tombRun = await ensureNearbyDeliveryCatalogSeeded({ db: dbTombstoned, toTimestamp });
  assert.equal(tombRun.applied, false);
  assert.equal(dbTombstoned.readRaw('categories/cat_nearby_delivery'), undefined);
  assert.equal(
    dbTombstoned.readRaw('fee_configs/fee_customer_category_override_cat_nearby_delivery_all'),
    undefined
  );
});

test('Batch 3 Backend Admin & Public Config: category CRUD, guidance notice validation/clearing, archive/restore, safe delete 409, and RBAC', async () => {
  const db = createSeededAdminDb();
  const toTimestamp = (iso: string) => new Date(iso);
  const adapter = new FirestoreProfileReviewPersistenceAdapter({ db });
  const adminService = new ProfileReviewAdminService({ persistence: adapter });
  const adminOps = new FirestoreAdminOperationsAdapter({ db, toTimestamp });
  const accountService = new FirestoreAccountService({ db, toTimestamp });

  await ensureNearbyDeliveryCatalogSeeded({ db, toTimestamp });

  // 1. Non-SUPER_ADMIN denied with 403
  const reviewerCreate = await adminService.createCategory({
    actor: REVIEWER_ADMIN,
    nameAr: 'فئة ممنوعة',
    nameEn: 'Forbidden Trade',
    parentId: null,
    activityApplicability: 'SERVICES',
    openWindowMinutes: null,
    noticeAr: 'توضيح',
    noticeEn: 'Notice',
  });
  assert.equal(reviewerCreate.ok, false);
  assert.equal(reviewerCreate.httpStatus, 403);

  const userCreate = await adminService.createCategory({
    actor: REGULAR_USER,
    nameAr: 'فئة ممنوعة',
    nameEn: 'Forbidden Trade',
    parentId: null,
    activityApplicability: 'SERVICES',
    openWindowMinutes: null,
  });
  assert.equal(userCreate.ok, false);
  assert.equal(userCreate.httpStatus, 403);

  // 2. Notice > 500 chars rejected with 400
  const oversized = await adminService.createCategory({
    actor: SUPER_ADMIN,
    nameAr: 'تنجيد أثاث',
    nameEn: 'Upholstery',
    parentId: null,
    activityApplicability: 'SERVICES',
    openWindowMinutes: null,
    noticeAr: 'أ'.repeat(MAX_CATEGORY_NOTICE_LENGTH + 1),
    noticeEn: null,
  });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.httpStatus, 400);
  assert.equal(oversized.code, 'INVALID_CATEGORY_NOTICE');

  // 3. SUPER_ADMIN creates trade with guidance notices -> read back in listCategories & getPublicMarketplaceConfig
  const created = await adminService.createCategory({
    actor: SUPER_ADMIN,
    nameAr: 'تنجيد أثاث',
    nameEn: 'Upholstery',
    parentId: null,
    activityApplicability: 'SERVICES',
    openWindowMinutes: 20,
    noticeAr: '  اذكر عدد الكراسي في الطلب  ',
    noticeEn: '  Specify number of chairs in request  ',
  });
  assert.equal(created.ok, true);
  const createdCat = created.data.category;
  assert.equal(createdCat.noticeAr, 'اذكر عدد الكراسي في الطلب');
  assert.equal(createdCat.noticeEn, 'Specify number of chairs in request');

  const publicBefore = await accountService.getPublicMarketplaceConfig();
  const publicCreated = publicBefore.categories.find((c) => c.id === createdCat.id);
  assert.equal(publicCreated?.noticeAr, 'اذكر عدد الكراسي في الطلب');
  assert.equal(publicCreated?.noticeEn, 'Specify number of chairs in request');

  // 4. Clear notice on seeded cat_nearby_delivery via explicit null / empty string -> must NOT fall back to seed notice!
  const clearedNearby = await adminService.updateCategoryConfig({
    actor: SUPER_ADMIN,
    categoryId: 'cat_nearby_delivery',
    activityApplicability: 'SERVICES',
    openWindowMinutes: null,
    isActive: true,
    noticeAr: null,
    noticeEn: '   ',
  });
  assert.equal(clearedNearby.ok, true);
  assert.equal(clearedNearby.data.category.noticeAr, null);
  assert.equal(clearedNearby.data.category.noticeEn, null);

  const listAfterClear = await adminOps.listCategories({ actor: SUPER_ADMIN });
  assert.equal(listAfterClear.ok, true);
  const listedNearby = listAfterClear.data.categories.find((c) => c.id === 'cat_nearby_delivery');
  assert.equal(listedNearby?.noticeAr, null);
  assert.equal(listedNearby?.noticeEn, null);

  const publicAfterClear = await accountService.getPublicMarketplaceConfig();
  const pubNearby = publicAfterClear.categories.find((c) => c.id === 'cat_nearby_delivery');
  assert.equal(pubNearby?.noticeAr, null);
  assert.equal(pubNearby?.noticeEn, null);

  // 5. Archive & Restore category while keeping notices intact
  const archived = await adminService.deleteOrDeactivateCategory({
    actor: SUPER_ADMIN,
    categoryId: createdCat.id,
    mode: 'DEACTIVATE',
  });
  assert.equal(archived.ok, true);
  assert.equal(archived.data.action, 'DEACTIVATED');

  const publicArchived = await accountService.getPublicMarketplaceConfig();
  const pubArchivedCat = publicArchived.categories.find((c) => c.id === createdCat.id);
  assert.equal(pubArchivedCat?.isActive, false);
  assert.equal(pubArchivedCat?.noticeAr, 'اذكر عدد الكراسي في الطلب');

  const restored = await adminService.reactivateCategory({
    actor: SUPER_ADMIN,
    categoryId: createdCat.id,
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.data.category.isActive, true);

  // 6. Safe Delete: referenced trade returns 409 CATEGORY_HAS_REFERENCES; unreferenced deletes cleanly
  db.seed('jobs/job_ref_upholstery', {
    id: 'job_ref_upholstery',
    customerId: 'cust_user_1',
    craftId: createdCat.id,
    status: 'OPEN',
  });
  const deleteConflict = await adminService.deleteOrDeactivateCategory({
    actor: SUPER_ADMIN,
    categoryId: createdCat.id,
    mode: 'DELETE',
  });
  assert.equal(deleteConflict.ok, false);
  assert.equal(deleteConflict.httpStatus, 409);
  assert.equal(deleteConflict.code, 'CATEGORY_HAS_REFERENCES');

  // Unreferenced trade deletes permanently
  const unreferenced = await adminService.createCategory({
    actor: SUPER_ADMIN,
    nameAr: 'فئة مؤقتة للحذف',
    nameEn: 'Temp Delete Trade',
    parentId: null,
    activityApplicability: 'SERVICES',
    openWindowMinutes: null,
  });
  assert.equal(unreferenced.ok, true);
  const hardDeleted = await adminService.deleteOrDeactivateCategory({
    actor: SUPER_ADMIN,
    categoryId: unreferenced.data.category.id,
    mode: 'DELETE',
  });
  assert.equal(hardDeleted.ok, true);
  assert.equal(hardDeleted.data.action, 'DELETED');
  const tombRaw = db.readRaw('platform_settings/category_tombstones');
  assert.ok(
    Array.isArray(tombRaw?.deletedIds) &&
      tombRaw.deletedIds.includes(unreferenced.data.category.id)
  );
  const pubAfterDelete = await accountService.getPublicMarketplaceConfig();
  assert.equal(
    pubAfterDelete.categories.some((c) => c.id === unreferenced.data.category.id),
    false
  );

  // 7. Deleting the last seeded fee_configs override returns global default without resurrecting seed fees
  await ensureNearbyDeliveryCatalogSeeded({ db, toTimestamp });
  const delCustFee = await adminService.deleteFeeConfig({
    actor: SUPER_ADMIN,
    feeId: 'fee_customer_category_override_cat_nearby_delivery_all',
  });
  assert.equal(delCustFee.ok, true);
  const delProvFee = await adminService.deleteFeeConfig({
    actor: SUPER_ADMIN,
    feeId: 'fee_provider_category_override_cat_nearby_delivery_all',
  });
  assert.equal(delProvFee.ok, true);

  const pubAfterFeeDeletes = await accountService.getPublicMarketplaceConfig();
  assert.equal(
    pubAfterFeeDeletes.feeConfigs.some((f) => f.categoryId === 'cat_nearby_delivery'),
    false
  );
  // Global defaults remain materialized (not cleared back to seed overrides)
  assert.ok(pubAfterFeeDeletes.feeConfigs.some((f) => f.scope === 'GENERAL_DEFAULT'));
});

test('UX/CAT-01: Deleting unused category with orphaned CATEGORY_OVERRIDE fees succeeds and cleans fees atomically (backend + demo), while operational refs still return 409', async () => {
  // 1. Backend: unused seeded cat_nearby_delivery with 5 EGP fee overrides can be hard-deleted atomically
  const db = createSeededAdminDb();
  const toTimestamp = (iso: string) => new Date(iso);
  const adminOps = new FirestoreAdminOperationsAdapter({ db, toTimestamp });
  const accountService = new FirestoreAccountService({ db, toTimestamp });

  await ensureNearbyDeliveryCatalogSeeded({ db, toTimestamp });
  assert.ok(db.readRaw('fee_configs/fee_customer_category_override_cat_nearby_delivery_all'));
  assert.ok(db.readRaw('fee_configs/fee_provider_category_override_cat_nearby_delivery_all'));

  const refBefore = await adminOps.inspectCategoryReferences({
    actor: SUPER_ADMIN,
    categoryId: 'cat_nearby_delivery',
  });
  assert.equal(refBefore.ok, true);
  if (!refBefore.ok) return;
  assert.equal(refBefore.data.references.feeConfigs, 2, 'feeConfigs must remain visible in CategoryReferenceReport');

  const delUnused = await adminOps.deleteOrDeactivateCategory({
    actor: SUPER_ADMIN,
    categoryId: 'cat_nearby_delivery',
    mode: 'DELETE',
  });
  assert.equal(delUnused.ok, true);
  if (!delUnused.ok) return;
  assert.equal(delUnused.data.action, 'DELETED');
  assert.equal(delUnused.data.references.feeConfigs, 2);

  // Orphan fee_configs were atomically deleted (or soft-deleted on tx without delete) and did NOT resurrect from seed
  const custFeeAfter = db.readRaw('fee_configs/fee_customer_category_override_cat_nearby_delivery_all');
  const provFeeAfter = db.readRaw('fee_configs/fee_provider_category_override_cat_nearby_delivery_all');
  assert.ok(!custFeeAfter || custFeeAfter.deleted === true);
  assert.ok(!provFeeAfter || provFeeAfter.deleted === true);
  const pubAfter = await accountService.getPublicMarketplaceConfig();
  assert.equal(pubAfter.categories.some((c) => c.id === 'cat_nearby_delivery'), false);
  assert.equal(pubAfter.feeConfigs.some((f) => f.categoryId === 'cat_nearby_delivery'), false);
  assert.ok(pubAfter.feeConfigs.some((f) => f.scope === 'GENERAL_DEFAULT'));

  // 2. Backend: operational reference (e.g. a job referencing the category) still blocks with 409 and preserves fees
  const createdRes = await adminOps.createCategory({
    actor: SUPER_ADMIN,
    nameAr: 'صيانة أجهزة ذكية',
    nameEn: 'Smart Devices Repair',
    parentId: null,
    activityApplicability: 'SERVICES',
    openWindowMinutes: null,
  });
  assert.equal(createdRes.ok, true);
  if (!createdRes.ok) return;
  const customCatId = createdRes.data.category.id;
  await adminOps.updateFeeConfig({
    actor: SUPER_ADMIN,
    side: 'CUSTOMER',
    scope: 'CATEGORY_OVERRIDE',
    categoryId: customCatId,
    activityType: null,
    amountEgp: 12,
  });
  db.seed('jobs/job_ref_custom_1', {
    id: 'job_ref_custom_1',
    customerId: 'cust_ref_1',
    craftId: customCatId,
    status: 'OPEN',
    createdAt: new Date('2026-12-16T10:00:00.000Z'),
  });
  const blockedDel = await adminOps.deleteOrDeactivateCategory({
    actor: SUPER_ADMIN,
    categoryId: customCatId,
    mode: 'DELETE',
  });
  assert.equal(blockedDel.ok, false);
  assert.equal(blockedDel.httpStatus, 409);
  assert.equal(blockedDel.code, 'CATEGORY_HAS_REFERENCES');
  assert.ok(
    db.readRaw(`fee_configs/fee_customer_category_override_${customCatId}_all`),
    'Blocked delete must leave fee_configs untouched'
  );

  // 3. Demo engine parity: deleting unused cat_nearby_delivery removes orphaned feeConfigs too
  const demoState = createInitialMarketplaceState('2026-12-16T12:00:00.000Z');
  assert.ok(demoState.feeConfigs.some((f) => f.categoryId === 'cat_nearby_delivery'));
  const demoDel = adminDeleteOrDeactivateCategory(demoState, {
    categoryId: 'cat_nearby_delivery',
    mode: 'delete',
    nowIso: '2026-12-16T12:05:00.000Z',
  });
  assert.equal(demoDel.ok, true);
  if (!demoDel.ok) return;
  assert.equal(demoDel.data.action, 'DELETED');
  assert.equal(demoDel.data.references.feeConfigs, 2);
  assert.equal(demoDel.state.categories.some((c) => c.id === 'cat_nearby_delivery'), false);
  assert.equal(demoDel.state.feeConfigs.some((f) => f.categoryId === 'cat_nearby_delivery'), false);
});

test('LEGAL-01: LegalPagesView Terms, Privacy, and PlatformExplainerCard match actual platform implementation in AR & EN', () => {
  const legalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/LegalPagesView.tsx'),
    'utf8'
  );

  // 1. No false automatic shortfall recovery claim
  assert.equal(legalSrc.includes('يُحصَّل تلقائياً من الشحنات اللاحقة'), false);
  assert.equal(legalSrc.includes('automatic recovery on subsequent top-ups'), false);

  // 2. Non-refundable in cash except proven technical duplicate-charge / applicable law
  assert.ok(legalSrc.includes('غير قابل للاسترداد النقدي إلا في حالات الخطأ التقني المثبت'));
  assert.ok(
    legalSrc.includes('non-refundable in cash, except in proven technical duplicate-charge cases')
  );

  // 3. Match fees confirm request seriousness & cover platform operating costs and profit
  assert.ok(legalSrc.includes('لتأكيد جدية الطلب وتغطية تكاليف تشغيل المنصة وربحها'));
  assert.ok(legalSrc.includes('confirm request seriousness and cover platform operating costs and profit'));

  // 4. Nearby Errands & Walking Delivery advisory notice
  assert.ok(legalSrc.includes('تنويه خاص بتوصيل المشاوير والطلبات القريبة'));
  assert.ok(legalSrc.includes('Nearby Errands & Walking Delivery Notice'));
  assert.ok(legalSrc.includes('لا تتداول المنصة ولا تضمن أموال شراء الطلبات'));
  assert.ok(legalSrc.includes('does not handle, hold, or guarantee item-purchase funds'));

  // 5. Terms §4 reflects 24h default (never 48h)
  assert.ok(legalSrc.includes('24 ساعة افتراضياً ما لم تُعدّل إدارياً'));
  assert.ok(legalSrc.includes('24 hours by default unless adjusted by platform administration'));
  assert.equal(legalSrc.includes('48 ساعة افتراضياً'), false);
  assert.equal(legalSrc.includes('48 hours by default'), false);

  // 6. Privacy §4 reflects auto-cancel of unmatched requests, 30-day grace, and DELETION_BLOCKED
  assert.ok(legalSrc.includes('تُلغى تلقائياً طلباتك المفتوحة أو المسودات غير المتطابقة'));
  assert.ok(legalSrc.includes('unmatched open or draft requests are automatically canceled'));
  assert.ok(legalSrc.includes('DELETION_BLOCKED'));
});

