import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import {
  DEFAULT_WALKING_DELIVERY_SETTINGS,
  PURCHASE_CASH_TIERS,
  WALKING_DELIVERY_CATEGORY_ID,
  WALKING_DELIVERY_GPS_LIMITS,
  WALKING_DELIVERY_LIMITS,
  WALKING_DELIVERY_SETTINGS_DOC_PATH,
  clampProviderRadiusForWalkingDelivery,
  formatApproxDistanceLabel,
  formatPurchaseCashTier,
  normalizeWalkingDeliverySettings,
  roundDistanceToNearest50m,
  validateWalkingDeliveryJobFields,
  validateWalkingDeliverySettingsPatch,
} from '../domain/walkingDelivery.ts';
import {
  FOUNDER_SUPER_ADMIN_EMAIL,
  type AdminActorIdentity,
} from '../domain/profileReview.ts';
import {
  acceptJobMatch,
  adminUpdateWalkingDeliverySettings,
  createAndOptionallyPublishJob,
  providerUpdateOperationalProfile,
} from '../domain/engine.ts';
import { createInitialMarketplaceState } from '../domain/seed.ts';
import { computeGeoFields, encodeGeohash, getGeohashNeighbors } from '../domain/geohash.ts';
import { calculateDistanceMeters } from '../domain/eligibility.ts';
import { FirestoreProfileReviewPersistenceAdapter } from './firestoreProfileReviewAdapter.ts';
import { FirestoreAdminOperationsAdapter } from './firestoreAdminOperationsAdapter.ts';
import { ProfileReviewAdminService } from './profileReviewAdmin.ts';
import { FirestoreAccountService } from './firestoreAccountService.ts';
import { FirestoreJobService, createJobsRouter } from './firestoreJobService.ts';
import { IndexValidatingFirestoreEngine } from '../../scripts/firestoreStressSuite.ts';
import { createApiApp } from '../../server.ts';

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

const CUSTOMER_ACTOR = {
  uid: 'cust_walk_1',
  email: 'customer@sanayee.test',
  emailVerified: true,
  displayName: 'Customer Walking',
};

const COURIER_ACTOR = {
  uid: 'prov_walk_1',
  email: 'courier@sanayee.test',
  emailVerified: true,
  displayName: 'Courier Ahmed',
};

const NEW_COURIER_ACTOR = {
  uid: 'user_new_courier',
  email: 'newcourier@sanayee.test',
  emailVerified: true,
  displayName: 'New Courier',
};

// Base point in Maadi, Cairo
const MAADI_BASE = { lat: 29.9602, lng: 31.2569 };
// ~640m north of MAADI_BASE (1 deg lat ≈ 111,139m -> +0.00576 deg ≈ 640m)
const MAADI_640M_NORTH = { lat: 29.96596, lng: 31.2569 };
// ~2,300m north of MAADI_BASE (+0.0207 deg ≈ 2300m — outside 1500m default walking cap!)
const MAADI_2300M_NORTH = { lat: 29.9809, lng: 31.2569 };

function createWalkingTestHarness() {
  const db = new IndexValidatingFirestoreEngine();
  const ts = new Date('2026-12-18T10:00:00.000Z');
  const baseGeo = computeGeoFields(MAADI_BASE);

  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: SUPER_ADMIN.uid,
    ownerEmail: SUPER_ADMIN.email,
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
    createdAt: ts,
    updatedAt: ts,
  });

  db.seed(`admins/${REVIEWER_ADMIN.uid}`, {
    uid: REVIEWER_ADMIN.uid,
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    email: REVIEWER_ADMIN.email,
    createdAt: ts,
    updatedAt: ts,
  });

  // Customer
  db.seed('users/cust_walk_1', {
    uid: 'cust_walk_1',
    displayName: 'Customer Walking',
    role: 'CUSTOMER',
    customerEnabled: true,
    providerEnabled: false,
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    regionId: 'reg_maadi',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/cust_walk_1/private/info', {
    email: 'customer@sanayee.test',
    phone: '01011112222',
    updatedAt: ts,
  });
  db.seed('wallets/cust_walk_1', {
    userId: 'cust_walk_1',
    bookBalance: 200,
    reservedBalance: 0,
    availableBalance: 200,
    currency: 'EGP',
    updatedAt: ts,
  });

  // Approved Walking Delivery Provider at MAADI_BASE (radius 1500m)
  db.seed('users/prov_walk_1', {
    uid: 'prov_walk_1',
    displayName: 'Courier Ahmed',
    role: 'PROVIDER',
    customerEnabled: true,
    providerEnabled: true,
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    kycStatus: 'APPROVED',
    isAvailable: true,
    primaryCategoryId: WALKING_DELIVERY_CATEGORY_ID,
    secondaryCategoryIds: [],
    providerType: 'SERVICE_PROVIDER',
    activityType: 'SERVICES',
    workRegionIds: ['reg_maadi'],
    lat: MAADI_BASE.lat,
    lng: MAADI_BASE.lng,
    geohash5: baseGeo.geohash5,
    geohash6: baseGeo.geohash6,
    customMatchRadiusMeters: 1500,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/prov_walk_1/private/info', {
    email: 'courier@sanayee.test',
    phone: '01033334444',
    baseLocationAddress: 'Street 9, Maadi',
    updatedAt: ts,
  });
  db.seed('wallets/prov_walk_1', {
    userId: 'prov_walk_1',
    bookBalance: 100,
    reservedBalance: 0,
    availableBalance: 100,
    currency: 'EGP',
    updatedAt: ts,
  });

  // Approved Plumbing Provider at MAADI_BASE (to prove other trades remain untouched)
  db.seed('users/prov_plumb_1', {
    uid: 'prov_plumb_1',
    displayName: 'Plumber Hassan',
    role: 'PROVIDER',
    customerEnabled: true,
    providerEnabled: true,
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    kycStatus: 'APPROVED',
    isAvailable: true,
    primaryCategoryId: 'cat_plumbing',
    secondaryCategoryIds: [],
    providerType: 'CRAFTSMAN',
    activityType: 'SERVICES',
    workRegionIds: ['reg_maadi'],
    lat: MAADI_BASE.lat,
    lng: MAADI_BASE.lng,
    geohash5: baseGeo.geohash5,
    geohash6: baseGeo.geohash6,
    customMatchRadiusMeters: 3000,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/prov_plumb_1/private/info', {
    email: 'plumber@sanayee.test',
    phone: '01055556666',
    baseLocationAddress: 'Maadi',
    updatedAt: ts,
  });
  db.seed('wallets/prov_plumb_1', {
    userId: 'prov_plumb_1',
    bookBalance: 100,
    reservedBalance: 0,
    availableBalance: 100,
    currency: 'EGP',
    updatedAt: ts,
  });

  // New customer intending to activate as Walking Delivery provider
  db.seed('users/user_new_courier', {
    uid: 'user_new_courier',
    displayName: 'New Courier',
    role: 'CUSTOMER',
    customerEnabled: true,
    providerEnabled: false,
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/user_new_courier/private/info', {
    email: 'newcourier@sanayee.test',
    phone: '01077778888',
    updatedAt: ts,
  });

  const profileAdapter = new FirestoreProfileReviewPersistenceAdapter({ db: db as any });
  const adminOpsAdapter = new FirestoreAdminOperationsAdapter({ db: db as any });
  const adminService = new ProfileReviewAdminService({
    persistence: profileAdapter,
    adminOps: adminOpsAdapter,
  });
  const accountService = new FirestoreAccountService({ db: db as any });
  const jobService = new FirestoreJobService({ db: db as any });

  return { db, adminService, accountService, jobService };
}

test('WD-01: Domain helpers enforce 50m distance rounding/formatting, 4 purchase cash tiers, and settings validation', () => {
  assert.equal(PURCHASE_CASH_TIERS.length, 4);
  assert.deepEqual(
    PURCHASE_CASH_TIERS.map((t) => t.id),
    ['UNDER_100', '100_TO_250', '250_TO_500', 'OVER_500']
  );
  assert.equal(formatPurchaseCashTier('100_TO_250', 'ar'), '100 – 250 ج.م');
  assert.equal(formatPurchaseCashTier('OVER_500', 'en'), 'Over 500 EGP');

  assert.equal(roundDistanceToNearest50m(634), 650);
  assert.equal(roundDistanceToNearest50m(612), 600);
  assert.equal(roundDistanceToNearest50m(12), 50);
  assert.equal(formatApproxDistanceLabel(634, 'ar'), 'يبعد ~650 متر');
  assert.equal(formatApproxDistanceLabel(634, 'en'), '~650 m away');
  assert.equal(formatApproxDistanceLabel(1220, 'ar'), 'يبعد ~1.2 كم');
  assert.equal(formatApproxDistanceLabel(1220, 'en'), '~1.2 km away');

  // Job field validation rejects missing/below-minimum fee and invalid cash tier
  const belowMin = validateWalkingDeliveryJobFields({
    deliveryFeeEgp: 5,
    purchaseCashTier: 'UNDER_100',
    settings: DEFAULT_WALKING_DELIVERY_SETTINGS,
  });
  assert.equal(belowMin.ok, false);

  const missingTier = validateWalkingDeliveryJobFields({
    deliveryFeeEgp: 20,
    purchaseCashTier: 'PARCEL_ONLY',
    settings: DEFAULT_WALKING_DELIVERY_SETTINGS,
  });
  assert.equal(missingTier.ok, false);

  const validFields = validateWalkingDeliveryJobFields({
    deliveryFeeEgp: 25,
    purchaseCashTier: '250_TO_500',
    settings: DEFAULT_WALKING_DELIVERY_SETTINGS,
  });
  assert.equal(validFields.ok, true);

  // Settings patch validation rejects quick chip smaller than minDeliveryFee
  const badPatch = validateWalkingDeliverySettingsPatch(DEFAULT_WALKING_DELIVERY_SETTINGS, {
    minDeliveryFee: 20,
    quickFeeOptions: [15, 25],
  });
  assert.equal(badPatch.ok, false);

  // Radius clamp applies only to Walking Delivery
  assert.equal(
    clampProviderRadiusForWalkingDelivery({
      radiusMeters: 4500,
      primaryCategoryId: WALKING_DELIVERY_CATEGORY_ID,
      walkingSettings: { ...DEFAULT_WALKING_DELIVERY_SETTINGS, maxRadiusMeters: 1200 },
    }),
    1200
  );
  assert.equal(
    clampProviderRadiusForWalkingDelivery({
      radiusMeters: 4500,
      primaryCategoryId: 'cat_plumbing',
      walkingSettings: { ...DEFAULT_WALKING_DELIVERY_SETTINGS, maxRadiusMeters: 1200 },
    }),
    4500
  );
});

test('WD-02: Admin Walking Delivery settings persist to platform_settings/walking_delivery with strict RBAC and audit log', async () => {
  const { db, adminService, accountService } = createWalkingTestHarness();

  // Default read returns seeded defaults
  const initial = await adminService.getWalkingDeliverySettings({ actor: SUPER_ADMIN });
  assert.equal(initial.ok, true);
  if (initial.ok) {
    const s = initial.data.settings as typeof DEFAULT_WALKING_DELIVERY_SETTINGS;
    assert.equal(s.enabled, true);
    assert.equal(s.maxRadiusMeters, 1500);
    assert.equal(s.matchFee, 5);
    assert.deepEqual(s.quickFeeOptions, [15, 20, 25, 30]);
    assert.equal(s.minDeliveryFee, 10);
    assert.equal(s.autoExpireMinutes, 45);
  }

  // PROFILE_REVIEW_ADMIN and regular user are strictly forbidden
  const reviewerDenied = await adminService.updateWalkingDeliverySettings({
    actor: REVIEWER_ADMIN,
    patch: { maxRadiusMeters: 1200 },
  });
  assert.equal(reviewerDenied.ok, false);
  if (!reviewerDenied.ok) assert.equal(reviewerDenied.httpStatus, 403);

  const userDenied = await adminService.updateWalkingDeliverySettings({
    actor: CUSTOMER_ACTOR,
    patch: { enabled: false },
  });
  assert.equal(userDenied.ok, false);
  if (!userDenied.ok) assert.equal(userDenied.httpStatus, 403);

  // SUPER_ADMIN updates all 6 settings atomically
  const updated = await adminService.updateWalkingDeliverySettings({
    actor: SUPER_ADMIN,
    patch: {
      enabled: true,
      maxRadiusMeters: 1200,
      matchFee: 7,
      quickFeeOptions: [15, 25, 35],
      minDeliveryFee: 12,
      autoExpireMinutes: 60,
    },
  });
  assert.equal(updated.ok, true);

  const storedDoc = db.readRaw(WALKING_DELIVERY_SETTINGS_DOC_PATH);
  assert.ok(storedDoc, 'Expected platform_settings/walking_delivery doc to be persisted');
  assert.equal(storedDoc?.maxRadiusMeters, 1200);
  assert.equal(storedDoc?.matchFee, 7);
  assert.deepEqual(storedDoc?.quickFeeOptions, [15, 25, 35]);
  assert.equal(storedDoc?.minDeliveryFee, 12);
  assert.equal(storedDoc?.autoExpireMinutes, 60);

  // Public marketplace config exposes the updated settings
  const pubCfg = await accountService.getPublicMarketplaceConfig();
  assert.equal(pubCfg.walkingDeliverySettings.matchFee, 7);
  assert.equal(pubCfg.walkingDeliverySettings.maxRadiusMeters, 1200);
  assert.equal(pubCfg.walkingDeliverySettings.autoExpireMinutes, 60);
});

test('WD-03: Independent matchFee & autoExpireMinutes apply exclusively to Walking Delivery without altering other trades', async () => {
  const { adminService, jobService } = createWalkingTestHarness();

  await adminService.updateWalkingDeliverySettings({
    actor: SUPER_ADMIN,
    patch: {
      matchFee: 8,
      autoExpireMinutes: 50,
      minDeliveryFee: 15,
    },
  });

  // 1. Walking Delivery job rejects missing or below-min deliveryFee / invalid cash tier
  const badWalking = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'شراء لبن وعيش من السوبرماركت',
    description: 'شراء 2 لتر لبن وعيش بلدي من أقرب سوبرماركت',
    addressDetails: 'شارع 9 المعادي شقة 4',
    lat: MAADI_640M_NORTH.lat,
    lng: MAADI_640M_NORTH.lng,
    deliveryFeeEgp: 10, // below minDeliveryFee (15)
    purchaseCashTier: 'UNDER_100',
    idempotencyKey: 'wd_bad_fee_1',
  });
  assert.equal(badWalking.ok, false);
  if (!badWalking.ok) assert.equal(badWalking.code, 'INVALID_WALKING_DELIVERY_FEE');

  // 2. Valid Walking Delivery job locks 8 EGP matchFee & 50 min openWindowMinutes
  const walkPub = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'شراء أدوية من الصيدلية القريبة',
    description: 'شراء بانادول وفيتامين سي من الصيدلية القريبة مع الفاتورة',
    addressDetails: 'شارع 9 المعادي برج النيل الدور 3',
    lat: MAADI_640M_NORTH.lat,
    lng: MAADI_640M_NORTH.lng,
    deliveryFeeEgp: 25,
    purchaseCashTier: '100_TO_250',
    idempotencyKey: 'wd_ok_1',
  });
  assert.equal(walkPub.ok, true);
  if (walkPub.ok) {
    assert.equal(walkPub.data.job.customerGrossFee, 8);
    assert.equal(walkPub.data.job.providerGrossFee, 8);
    assert.equal(walkPub.data.job.openWindowMinutes, 50);
    assert.equal(walkPub.data.job.deliveryFeeEgp, 25);
    assert.equal(walkPub.data.job.purchaseCashTier, '100_TO_250');
  }

  // 3. Regular plumbing job remains completely untouched (20 EGP, 15 min)
  const plumbPub = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'إصلاح تسريب حوض المطبخ',
    description: 'يوجد تسريب مياه أسفل حوض المطبخ يحتاج فني سباكة',
    addressDetails: 'شارع 9 المعادي',
    lat: MAADI_640M_NORTH.lat,
    lng: MAADI_640M_NORTH.lng,
    budgetText: '300 ج.م',
    idempotencyKey: 'plumb_ok_1',
  });
  assert.equal(plumbPub.ok, true);
  if (plumbPub.ok) {
    assert.equal(plumbPub.data.job.customerGrossFee, 20);
    assert.equal(plumbPub.data.job.providerGrossFee, 20);
    assert.equal(plumbPub.data.job.openWindowMinutes, 15);
  }
});

test('WD-04: 4-Layer Walking Radius Lock — profile clamp, server Haversine feed filtering with 50m approx distance (no addressDetails), and Pay-on-Match guard with ZERO wallet debit', async () => {
  const { db, accountService, jobService } = createWalkingTestHarness();

  // Layer 1: Provider activation & operational radius updates clamp to maxRadiusMeters (1500m)
  const activated = await accountService.activateProviderProfile({
    actor: NEW_COURIER_ACTOR,
    displayName: 'New Courier',
    phone: '01077778888',
    providerType: 'SERVICE_PROVIDER',
    activityType: 'SERVICES',
    primaryCategoryId: WALKING_DELIVERY_CATEGORY_ID,
    secondaryCategoryIds: [],
    workRegionIds: ['reg_maadi'],
    baseAddress: 'Maadi',
    lat: MAADI_BASE.lat,
    lng: MAADI_BASE.lng,
    customMatchRadiusMeters: 4800, // attempted 4800m -> must clamp to 1500m
    nationalIdFrontUrl: 'users/user_new_courier/kyc/national_id_front_1.jpg',
    nationalIdBackUrl: 'users/user_new_courier/kyc/national_id_back_1.jpg',
  });
  assert.equal(activated.ok, true);
  assert.equal(db.readRaw('users/user_new_courier')?.customMatchRadiusMeters, 1500);

  const updatedRadius = await accountService.updateProviderOperationalProfile({
    actor: COURIER_ACTOR,
    customMatchRadiusMeters: 5000, // attempted 5000m -> must clamp to 1500m
  });
  assert.equal(updatedRadius.ok, true);
  assert.equal(db.readRaw('users/prov_walk_1')?.customMatchRadiusMeters, 1500);

  // Publish one near walking job (~640m) and one far walking job (~2300m)
  const nearPub = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'طلب قريب من البقالة',
    description: 'شراء مياه وعصير من البقالة القريبة',
    addressDetails: 'عنوان سري لا يظهر قبل المطابقة - شارع 9',
    lat: MAADI_640M_NORTH.lat,
    lng: MAADI_640M_NORTH.lng,
    deliveryFeeEgp: 20,
    purchaseCashTier: 'UNDER_100',
    idempotencyKey: 'wd_near_1',
  });
  assert.equal(nearPub.ok, true);
  const nearJobId = nearPub.ok ? nearPub.data.job.id : '';

  const farPub = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'طلب بعيد خارج نطاق المشي',
    description: 'شراء مستلزمات من مكان يبعد 2.3 كم',
    addressDetails: 'عنوان بعيد 2.3 كم',
    lat: MAADI_2300M_NORTH.lat,
    lng: MAADI_2300M_NORTH.lng,
    deliveryFeeEgp: 30,
    purchaseCashTier: '250_TO_500',
    idempotencyKey: 'wd_far_1',
  });
  assert.equal(farPub.ok, true);
  const farJobId = farPub.ok ? farPub.data.job.id : '';

  // Layer 3: Server Haversine open-jobs feed drops far walking job, returns near job with 50m rounded distance & NO addressDetails
  const feedRes = await jobService.listOpenJobs({
    actor: COURIER_ACTOR,
    liveLat: MAADI_BASE.lat,
    liveLng: MAADI_BASE.lng,
    limit: 20,
  });
  assert.equal(feedRes.ok, true);
  if (feedRes.ok) {
    const ids = feedRes.data.jobs.map((j) => j.id);
    assert.ok(ids.includes(nearJobId), 'Near walking job (~640m) must appear in feed');
    assert.equal(ids.includes(farJobId), false, 'Far walking job (~2300m) must be dropped on server');
    const nearItem = feedRes.data.jobs.find((j) => j.id === nearJobId)!;
    assert.equal(nearItem.approximateDistanceMeters, 650);
    assert.equal(nearItem.addressDetails, undefined);
    assert.equal(nearItem.deliveryFeeEgp, 20);
    assert.equal(nearItem.purchaseCashTier, 'UNDER_100');
  }

  // Layer 4: Pay-on-Match guard rejects far live GPS BEFORE any wallet debit or match creation!
  const provWalletBefore = { ...(db.readRaw('wallets/prov_walk_1') as any) };
  const custWalletBefore = { ...(db.readRaw('wallets/cust_walk_1') as any) };

  const rejectedAccept = await jobService.acceptJobForMatch({
    provider: COURIER_ACTOR,
    jobId: nearJobId,
    liveLat: MAADI_2300M_NORTH.lat,
    liveLng: MAADI_2300M_NORTH.lng,
    liveGpsCapturedAtMs: Date.now() - 5_000,
  });
  assert.equal(rejectedAccept.ok, false);
  if (!rejectedAccept.ok) {
    assert.equal(rejectedAccept.httpStatus, 403);
    assert.equal(rejectedAccept.code, 'WALKING_OUTSIDE_MAX_RADIUS');
    assert.ok(rejectedAccept.messageAr.includes('الطلب خارج نطاق المشي المسموح حالياً'));
  }

  // Verify ZERO debit on both provider and customer wallets & job remains OPEN
  const provWalletAfterReject = db.readRaw('wallets/prov_walk_1') as any;
  const custWalletAfterReject = db.readRaw('wallets/cust_walk_1') as any;
  assert.equal(provWalletAfterReject.bookBalance, provWalletBefore.bookBalance);
  assert.equal(provWalletAfterReject.availableBalance, provWalletBefore.availableBalance);
  assert.equal(custWalletAfterReject.bookBalance, custWalletBefore.bookBalance);
  assert.equal(custWalletAfterReject.reservedBalance, custWalletBefore.reservedBalance);
  assert.equal(db.readRaw(`jobs/${nearJobId}`)?.status, 'OPEN');

  // Accepting with live GPS inside walking radius succeeds cleanly and charges 5 EGP
  const okAccept = await jobService.acceptJobForMatch({
    provider: COURIER_ACTOR,
    jobId: nearJobId,
    liveLat: MAADI_BASE.lat,
    liveLng: MAADI_BASE.lng,
    liveGpsCapturedAtMs: Date.now() - 5_000,
  });
  assert.equal(okAccept.ok, true);
  assert.equal((db.readRaw('wallets/prov_walk_1') as any).bookBalance, 95);
});

test('WD-05: Master Toggle (enabled: false) blocks new walking jobs & new courier registration while preserving existing active jobs', async () => {
  const { adminService, accountService, jobService } = createWalkingTestHarness();

  // Publish an OPEN walking job BEFORE disabling
  const preDisablePub = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'طلب قائم قبل الإيقاف المؤقت',
    description: 'شراء فاكهة من المحل المجاور',
    addressDetails: 'شارع 9 المعادي',
    lat: MAADI_640M_NORTH.lat,
    lng: MAADI_640M_NORTH.lng,
    deliveryFeeEgp: 20,
    purchaseCashTier: '100_TO_250',
    idempotencyKey: 'wd_pre_disable_1',
  });
  assert.equal(preDisablePub.ok, true);
  const existingJobId = preDisablePub.ok ? preDisablePub.data.job.id : '';

  // Admin disables Walking Delivery via Master Toggle
  const toggleOff = await adminService.updateWalkingDeliverySettings({
    actor: SUPER_ADMIN,
    patch: { enabled: false },
  });
  assert.equal(toggleOff.ok, true);

  // 1. New walking job publish is blocked
  const blockedPub = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'طلب جديد بعد الإيقاف',
    description: 'يجب رفض هذا الطلب لأن الخدمة موقوفة مؤقتاً',
    addressDetails: 'شارع 9 المعادي',
    lat: MAADI_640M_NORTH.lat,
    lng: MAADI_640M_NORTH.lng,
    deliveryFeeEgp: 20,
    purchaseCashTier: 'UNDER_100',
    idempotencyKey: 'wd_post_disable_1',
  });
  assert.equal(blockedPub.ok, false);
  if (!blockedPub.ok) assert.equal(blockedPub.code, 'WALKING_DELIVERY_DISABLED');

  // 2. New walking provider onboarding is blocked
  const blockedOnb = await accountService.activateProviderProfile({
    actor: NEW_COURIER_ACTOR,
    displayName: 'Blocked Courier',
    phone: '01077778888',
    providerType: 'SERVICE_PROVIDER',
    activityType: 'SERVICES',
    primaryCategoryId: WALKING_DELIVERY_CATEGORY_ID,
    secondaryCategoryIds: [],
    workRegionIds: ['reg_maadi'],
    baseAddress: 'Maadi',
    lat: MAADI_BASE.lat,
    lng: MAADI_BASE.lng,
    customMatchRadiusMeters: 1000,
    nationalIdFrontUrl: 'users/user_new_courier/kyc/national_id_front_1.jpg',
    nationalIdBackUrl: 'users/user_new_courier/kyc/national_id_back_1.jpg',
  });
  assert.equal(blockedOnb.ok, false);
  if (!blockedOnb.ok) assert.equal(blockedOnb.code, 'WALKING_DELIVERY_DISABLED');

  // 3. Existing OPEN walking job continues normally and can still be accepted
  const acceptExisting = await jobService.acceptJobForMatch({
    provider: COURIER_ACTOR,
    jobId: existingJobId,
    liveLat: MAADI_BASE.lat,
    liveLng: MAADI_BASE.lng,
    liveGpsCapturedAtMs: Date.now() - 5_000,
  });
  assert.equal(acceptExisting.ok, true);
});

test('WD-06: Demo engine parity, Terms of Service wording, and Firestore Enterprise indexes alignment', () => {
  // Demo engine parity for admin settings + walking job creation + radius guard
  let state = createInitialMarketplaceState();
  const upd = adminUpdateWalkingDeliverySettings(state, {
    maxRadiusMeters: 1200,
    matchFee: 6,
    autoExpireMinutes: 40,
  });
  assert.equal(upd.ok, true);
  if (upd.ok) state = upd.state;

  // Give prov_hassan walking delivery capability & clamp radius
  state = {
    ...state,
    providers: state.providers.map((p) =>
      p.id === 'prov_hassan'
        ? {
            ...p,
            primaryCategoryId: WALKING_DELIVERY_CATEGORY_ID,
            customMatchRadiusMeters: 2500,
            baseLocation: MAADI_BASE,
          }
        : p
    ),
  };
  const clampedProf = providerUpdateOperationalProfile(state, {
    providerId: 'prov_hassan',
    customMatchRadiusMeters: 4000,
  });
  assert.equal(clampedProf.ok, true);
  if (clampedProf.ok) {
    state = clampedProf.state;
    const p = state.providers.find((x) => x.id === 'prov_hassan')!;
    assert.equal(p.customMatchRadiusMeters, 1200);
  }

  const created = createAndOptionallyPublishJob(state, {
    customerId: 'cust_salma',
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    location: MAADI_640M_NORTH,
    addressDetails: 'شارع 9 المعادي',
    title: 'شراء خبز وحليب',
    description: 'شراء خبز وحليب من السوبرماركت القريب',
    budgetText: '',
    deliveryFeeEgp: 20,
    purchaseCashTier: 'UNDER_100',
    publishImmediately: true,
  });
  assert.equal(created.ok, true);
  if (created.ok) {
    state = created.state;
    assert.ok(created.data.job.snapshot);
    assert.equal(created.data.job.snapshot.customerGrossFeeEgp, 6);
    assert.equal(created.data.job.snapshot.openWindowMinutes, 40);

    // Reject far live location with zero match
    const farAttempt = acceptJobMatch(state, {
      jobId: created.data.job.id,
      providerId: 'prov_hassan',
      liveLocation: MAADI_2300M_NORTH,
    });
    assert.equal(farAttempt.ok, false);
    if (!farAttempt.ok) {
      assert.ok(farAttempt.messageAr.includes('الطلب خارج نطاق المشي المسموح حالياً'));
    }
  }

  // Terms of Service check (Requirement #5)
  const legalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/LegalPagesView.tsx'),
    'utf8'
  );
  assert.ok(legalSrc.includes('تقتصر هذه الخدمة تقنياً وتشغيلياً على شراء وتوصيل الطلبات اليومية'));
  assert.ok(legalSrc.includes('ولا تشمل نقل الطرود المغلقة أو المتعلقات الشخصية'));
  assert.ok(legalSrc.includes('دون أي تسعير إجباري أو تدخل مالي من المنصة'));
  assert.ok(legalSrc.includes('excludes sealed parcels, personal belongings, keys, documents, or cash transfers'));

  // Firestore Enterprise Edition indexes check (Requirement #6)
  const indexesJson = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'firestore.indexes.json'), 'utf8')
  ) as { indexes: Array<{ collectionGroup: string; queryScope: string; fields: Array<{ fieldPath: string; order?: string }> }>; fieldOverrides: unknown[] };
  assert.deepEqual(indexesJson.fieldOverrides, []);
  assert.ok(
    indexesJson.indexes.some(
      (idx) =>
        idx.collectionGroup === 'private' &&
        idx.queryScope === 'COLLECTION_GROUP' &&
        idx.fields.length === 1 &&
        idx.fields[0].fieldPath === 'email' &&
        idx.fields[0].order === 'ASCENDING'
    )
  );
});

// =============================================================================
// REGRESSION SUITE — CRITICAL AUDIT FIXES (WD-07 .. WD-14)
// =============================================================================

const PLUMBER_ACTOR = {
  uid: 'prov_plumb_1',
  email: 'plumber@sanayee.test',
  emailVerified: true,
  displayName: 'Plumber Hassan',
};

test('WD-07: Walking Delivery publishJob strictly requires real GPS (no region-center fallback) while regular trades keep region fallback', async () => {
  const { db, jobService } = createWalkingTestHarness();
  const nowIso = '2026-12-18T11:00:00.000Z';

  // 1. Missing lat/lng on Walking Delivery MUST fail with 400 WALKING_LOCATION_REQUIRED (zero writes, zero wallet reserve)
  const missingCoords = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'طلب بدون موقع فعلي',
    description: 'شراء مستلزمات يومية بدون إرسال إحداثيات GPS',
    addressDetails: 'شارع 9 المعادي',
    deliveryFeeEgp: 20,
    purchaseCashTier: 'UNDER_100',
    idempotencyKey: 'wd_no_gps_1',
    nowIso,
  });
  assert.equal(missingCoords.ok, false);
  if (!missingCoords.ok) {
    assert.equal(missingCoords.httpStatus, 400);
    assert.equal(missingCoords.code, 'WALKING_LOCATION_REQUIRED');
  }
  assert.equal(db.countCollection('jobs'), 0, 'No job doc may be written when GPS is missing');
  assert.equal((db.readRaw('wallets/cust_walk_1') as any).reservedBalance, 0);

  // 2. Out-of-range / invalid GPS coordinates MUST fail with 400 INVALID_COORDINATES
  const badCoords = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'طلب بإحداثيات غير صالحة',
    description: 'شراء خبز بإحداثيات خارج النطاق الجغرافي',
    addressDetails: 'شارع 9 المعادي',
    lat: 95.5,
    lng: 31.25,
    deliveryFeeEgp: 20,
    purchaseCashTier: 'UNDER_100',
    idempotencyKey: 'wd_bad_gps_1',
    nowIso,
  });
  assert.equal(badCoords.ok, false);
  if (!badCoords.ok) {
    assert.equal(badCoords.httpStatus, 400);
    assert.equal(badCoords.code, 'INVALID_COORDINATES');
  }

  // 3. Regular trade (cat_plumbing) without lat/lng STILL uses reg_maadi center fallback cleanly
  const regularPlumb = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'إصلاح حنفية المطبخ',
    description: 'تغيير قلب حنفية المطبخ بدون إرسال GPS مباشر',
    addressDetails: 'شارع 9 المعادي',
    idempotencyKey: 'plumb_fallback_1',
    nowIso,
  });
  assert.equal(regularPlumb.ok, true);
  if (regularPlumb.ok) {
    assert.equal(typeof regularPlumb.data.job.lat, 'number');
    assert.equal(typeof regularPlumb.data.job.lng, 'number');
    assert.equal(regularPlumb.data.job.customerGrossFee, 20);
  }
});

test('WD-08: Walking Delivery acceptJobForMatch requires live GPS + fresh timestamp (<=120s old, <=30s future) with ZERO wallet debit on rejection', async () => {
  const { db, jobService } = createWalkingTestHarness();
  const nowIso = '2026-12-18T11:00:00.000Z';
  const nowMs = Date.parse(nowIso);

  const pub = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'شراء عصير وخبز',
    description: 'شراء عصير وخبز من المحل المجاور',
    addressDetails: 'شارع 9 المعادي',
    lat: MAADI_640M_NORTH.lat,
    lng: MAADI_640M_NORTH.lng,
    deliveryFeeEgp: 20,
    purchaseCashTier: 'UNDER_100',
    idempotencyKey: 'wd_gps_fresh_job_1',
    nowIso,
  });
  assert.equal(pub.ok, true);
  const jobId = pub.ok ? pub.data.job.id : '';

  const custBefore = { ...(db.readRaw('wallets/cust_walk_1') as any) };
  const provBefore = { ...(db.readRaw('wallets/prov_walk_1') as any) };

  // 1. Missing liveLat/liveLng -> 400 WALKING_LIVE_GPS_REQUIRED (NEVER falls back to provider baseLocation!)
  const noLiveGps = await jobService.acceptJobForMatch({
    provider: COURIER_ACTOR,
    jobId,
    nowIso,
  });
  assert.equal(noLiveGps.ok, false);
  if (!noLiveGps.ok) {
    assert.equal(noLiveGps.httpStatus, 400);
    assert.equal(noLiveGps.code, 'WALKING_LIVE_GPS_REQUIRED');
  }

  // 2. Out-of-range live coords -> 400 INVALID_LIVE_COORDINATES
  const badLiveCoords = await jobService.acceptJobForMatch({
    provider: COURIER_ACTOR,
    jobId,
    liveLat: -95,
    liveLng: 200,
    liveGpsCapturedAtMs: nowMs - 2_000,
    nowIso,
  });
  assert.equal(badLiveCoords.ok, false);
  if (!badLiveCoords.ok) {
    assert.equal(badLiveCoords.httpStatus, 400);
    assert.equal(badLiveCoords.code, 'INVALID_LIVE_COORDINATES');
  }

  // 3. Stale timestamp (>120s old) -> 400 WALKING_GPS_STALE
  const staleRes = await jobService.acceptJobForMatch({
    provider: COURIER_ACTOR,
    jobId,
    liveLat: MAADI_BASE.lat,
    liveLng: MAADI_BASE.lng,
    liveGpsCapturedAtMs: nowMs - (WALKING_DELIVERY_GPS_LIMITS.maxAgeMs + 5_000),
    nowIso,
  });
  assert.equal(staleRes.ok, false);
  if (!staleRes.ok) {
    assert.equal(staleRes.httpStatus, 400);
    assert.equal(staleRes.code, 'WALKING_GPS_STALE');
  }

  // 4. Future timestamp (>30s ahead) -> 400 WALKING_GPS_STALE
  const futureRes = await jobService.acceptJobForMatch({
    provider: COURIER_ACTOR,
    jobId,
    liveLat: MAADI_BASE.lat,
    liveLng: MAADI_BASE.lng,
    liveGpsCapturedAtMs: nowMs + (WALKING_DELIVERY_GPS_LIMITS.maxFutureSkewMs + 10_000),
    nowIso,
  });
  assert.equal(futureRes.ok, false);
  if (!futureRes.ok) {
    assert.equal(futureRes.httpStatus, 400);
    assert.equal(futureRes.code, 'WALKING_GPS_STALE');
  }

  // 5. Missing / non-numeric timestamp -> 400 WALKING_GPS_STALE
  for (const invalidTs of [undefined, null, '1700000000000', NaN, false]) {
    const invalidTsRes = await jobService.acceptJobForMatch({
      provider: COURIER_ACTOR,
      jobId,
      liveLat: MAADI_BASE.lat,
      liveLng: MAADI_BASE.lng,
      liveGpsCapturedAtMs: invalidTs,
      nowIso,
    });
    assert.equal(invalidTsRes.ok, false);
    if (!invalidTsRes.ok) {
      assert.equal(invalidTsRes.httpStatus, 400);
      assert.equal(invalidTsRes.code, 'WALKING_GPS_STALE');
    }
  }

  // Verify ZERO wallet debit, ZERO ledger, ZERO match, job still OPEN
  assert.deepEqual(db.readRaw('wallets/cust_walk_1'), custBefore);
  assert.deepEqual(db.readRaw('wallets/prov_walk_1'), provBefore);
  assert.equal(db.countCollection('wallet_ledger'), 0);
  assert.equal(db.countCollection('matches'), 0);
  assert.equal(db.readRaw(`jobs/${jobId}`)?.status, 'OPEN');

  // 6. Fresh live GPS timestamp succeeds cleanly
  const freshRes = await jobService.acceptJobForMatch({
    provider: COURIER_ACTOR,
    jobId,
    liveLat: MAADI_BASE.lat,
    liveLng: MAADI_BASE.lng,
    liveGpsCapturedAtMs: nowMs - 15_000,
    nowIso,
  });
  assert.equal(freshRes.ok, true);
  assert.equal(db.readRaw(`jobs/${jobId}`)?.status, 'MATCHED');
  assert.equal((db.readRaw('wallets/prov_walk_1') as any).bookBalance, 95);
});

test('WD-09: listOpenJobs strictly strips lat, lng, geohash5, geohash6, and addressDetails while preserving 50m approximateDistanceMeters', async () => {
  const { jobService } = createWalkingTestHarness();
  const nowIso = '2026-12-18T11:00:00.000Z';

  await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'شراء أدوية سري العنوان',
    description: 'شراء مسكن من الصيدلية المجاورة',
    addressDetails: 'برج 12 شقة 8 الدور الرابع',
    lat: MAADI_640M_NORTH.lat,
    lng: MAADI_640M_NORTH.lng,
    deliveryFeeEgp: 20,
    purchaseCashTier: 'UNDER_100',
    idempotencyKey: 'wd_priv_walk_1',
    nowIso,
  });

  await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'سباكة سري العنوان',
    description: 'إصلاح تسريب مياه في الحمام',
    addressDetails: 'عمارة 5 شقة 2 المعادي',
    lat: MAADI_640M_NORTH.lat,
    lng: MAADI_640M_NORTH.lng,
    idempotencyKey: 'wd_priv_plumb_1',
    nowIso,
  });

  for (const actor of [COURIER_ACTOR, PLUMBER_ACTOR, SUPER_ADMIN]) {
    const res = await jobService.listOpenJobs({
      actor,
      liveLat: MAADI_BASE.lat,
      liveLng: MAADI_BASE.lng,
      nowIso,
    });
    assert.equal(res.ok, true);
    if (!res.ok) continue;
    assert.ok(res.data.jobs.length >= 1);
    for (const j of res.data.jobs) {
      assert.equal('lat' in j, false, `lat must be stripped from open job ${j.id}`);
      assert.equal('lng' in j, false, `lng must be stripped from open job ${j.id}`);
      assert.equal('geohash5' in j, false, `geohash5 must be stripped from open job ${j.id}`);
      assert.equal('geohash6' in j, false, `geohash6 must be stripped from open job ${j.id}`);
      assert.equal('addressDetails' in j, false, `addressDetails must be stripped from open job ${j.id}`);
      if (actor !== SUPER_ADMIN) {
        assert.equal(j.approximateDistanceMeters, 650);
      }
    }
  }
});

test('WD-10: Cross-region & cross-geohash5-cell Walking Delivery discovery/matching via 9-cell neighbor query with zero duplicates and preserved regular-trade region lock', async () => {
  const { db, jobService } = createWalkingTestHarness();
  const nowIso = '2026-12-18T11:00:00.000Z';
  const nowMs = Date.parse(nowIso);

  // Find a real geohash5 cell boundary near Maadi where two points <= 700m apart sit in DIFFERENT geohash5 cells
  let pointA = { lat: 29.9602, lng: 31.2569 };
  let pointB = { lat: 29.9602, lng: 31.2569 };
  const baseHash5 = encodeGeohash(pointA.lat, pointA.lng, 5);
  for (let step = 1; step <= 200; step += 1) {
    const candidate = { lat: Number((29.9602 + step * 0.0005).toFixed(6)), lng: 31.2569 };
    const candidateHash5 = encodeGeohash(candidate.lat, candidate.lng, 5);
    if (candidateHash5 !== baseHash5) {
      // pointA just south of boundary, pointB just north of boundary (~330m apart!)
      pointA = { lat: Number((candidate.lat - 0.0015).toFixed(6)), lng: 31.2569 };
      pointB = { lat: Number((candidate.lat + 0.0015).toFixed(6)), lng: 31.2569 };
      break;
    }
  }
  const hashA = encodeGeohash(pointA.lat, pointA.lng, 5);
  const hashB = encodeGeohash(pointB.lat, pointB.lng, 5);
  const crossCellDist = calculateDistanceMeters(pointA, pointB);
  assert.notEqual(hashA, hashB, 'Test points must sit across a real geohash5 cell boundary');
  assert.ok(getGeohashNeighbors(hashA).includes(hashB), 'Target cell must be in 9-cell neighborhood');
  assert.ok(crossCellDist > 100 && crossCellDist < 800, `Expected ~330m cross-cell distance, got ${crossCellDist}m`);

  // Publish Walking Delivery job in ADJACENT administrative region (reg_nasr_city) & NEIGHBOR geohash5 cell (hashB)
  // Courier prov_walk_1 only has workRegionIds: ['reg_maadi']!
  const crossRegionWalk = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_nasr_city',
    title: 'طلب مشي عبر حدود المنطقة والخلية',
    description: 'شراء قهوة ومياه من شارع مجاور في منطقة إدارية ملاصقة',
    addressDetails: 'شارع متفرع على حدود المنطقة',
    lat: pointB.lat,
    lng: pointB.lng,
    deliveryFeeEgp: 25,
    purchaseCashTier: '100_TO_250',
    idempotencyKey: 'wd_cross_region_cell_1',
    nowIso,
  });
  assert.equal(crossRegionWalk.ok, true);
  const crossWalkJobId = crossRegionWalk.ok ? crossRegionWalk.data.job.id : '';

  // Also seed 35 regular plumbing jobs in other regions so naive non-indexed scans would starve walking jobs
  const ts = new Date(nowIso);
  const expTs = new Date(nowMs + 45 * 60_000);
  for (let i = 0; i < 35; i += 1) {
    db.seed(`jobs/noise_plumb_${String(i).padStart(2, '0')}`, {
      id: `noise_plumb_${String(i).padStart(2, '0')}`,
      customerId: 'cust_walk_1',
      craftId: 'cat_plumbing',
      activityType: 'SERVICES',
      regionId: 'reg_dokki',
      title: `Noise plumbing ${i}`,
      description: 'Background noise job',
      status: 'OPEN',
      lat: 30.0385,
      lng: 31.2122,
      geohash5: encodeGeohash(30.0385, 31.2122, 5),
      geohash6: encodeGeohash(30.0385, 31.2122, 6),
      customerGrossFee: 20,
      providerGrossFee: 20,
      openWindowMinutes: 15,
      expiresAt: expTs,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  // Also seed a Walking Delivery job in neighbor cell hashB that is FAR (>1500m) -> must be dropped by Haversine!
  const farWalk = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_nasr_city',
    title: 'طلب مشي بعيد داخل خلية مجاورة',
    description: 'طلب بعيد أكثر من 2 كم',
    addressDetails: 'عنوان بعيد',
    lat: Number((pointA.lat + 0.022).toFixed(6)),
    lng: pointA.lng,
    deliveryFeeEgp: 30,
    purchaseCashTier: '250_TO_500',
    idempotencyKey: 'wd_far_neighbor_1',
    nowIso,
  });
  assert.equal(farWalk.ok, true);
  const farWalkJobId = farWalk.ok ? farWalk.data.job.id : '';

  // Query open jobs from pointA (hashA): must discover crossWalkJobId in hashB + reg_nasr_city, drop farWalkJobId, zero duplicates
  const feedRes = await jobService.listOpenJobs({
    actor: COURIER_ACTOR,
    regionId: 'reg_maadi',
    liveLat: pointA.lat,
    liveLng: pointA.lng,
    limit: 20,
    nowIso,
  });
  assert.equal(feedRes.ok, true);
  if (feedRes.ok) {
    const ids = feedRes.data.jobs.map((j) => j.id);
    assert.equal(new Set(ids).size, ids.length, 'Returned job IDs must have zero duplicates');
    assert.ok(ids.includes(crossWalkJobId), 'Cross-region & cross-geohash5 walking job must be discovered');
    assert.equal(ids.includes(farWalkJobId), false, 'Far walking job (>1500m) must be excluded by Haversine');
  }

  // Courier with workRegionIds: ['reg_maadi'] CAN accept cross-region walking job in reg_nasr_city when live GPS is within radius!
  const crossAccept = await jobService.acceptJobForMatch({
    provider: COURIER_ACTOR,
    jobId: crossWalkJobId,
    liveLat: pointA.lat,
    liveLng: pointA.lng,
    liveGpsCapturedAtMs: nowMs - 3_000,
    nowIso,
  });
  assert.equal(crossAccept.ok, true, JSON.stringify(crossAccept));

  // Regular cat_plumbing job in reg_nasr_city STILL enforces PROVIDER_REGION_MISMATCH (403) for reg_maadi plumber!
  const crossPlumb = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_nasr_city',
    title: 'سباكة في مدينة نصر',
    description: 'إصلاح تسريب سباكة في مدينة نصر',
    addressDetails: 'مدينة نصر',
    lat: MAADI_640M_NORTH.lat,
    lng: MAADI_640M_NORTH.lng,
    idempotencyKey: 'plumb_cross_region_block_1',
    nowIso,
  });
  assert.equal(crossPlumb.ok, true);
  if (crossPlumb.ok) {
    const blockedPlumb = await jobService.acceptJobForMatch({
      provider: PLUMBER_ACTOR,
      jobId: crossPlumb.data.job.id,
      nowIso,
    });
    assert.equal(blockedPlumb.ok, false);
    if (!blockedPlumb.ok) {
      assert.equal(blockedPlumb.httpStatus, 403);
      assert.equal(blockedPlumb.code, 'PROVIDER_REGION_MISMATCH');
    }
  }
});

test('WD-11: Strict numeric validation rejects null/""/boolean/string coercion in settings patch & normalization preserves valid fields', async () => {
  const { adminService } = createWalkingTestHarness();

  // Admin settings patch MUST reject JS type coercion traps and unified maxAutoExpireMinutes (>240)
  assert.equal(WALKING_DELIVERY_LIMITS.maxAutoExpireMinutes, 240);
  const badPatches: Array<Record<string, unknown>> = [
    { matchFee: null },
    { matchFee: '' },
    { matchFee: false },
    { matchFee: '5' },
    { minDeliveryFee: true },
    { maxRadiusMeters: '1500' },
    { autoExpireMinutes: 241 },
    { autoExpireMinutes: '' },
    { quickFeeOptions: ['20'] },
    { quickFeeOptions: [null] },
  ];
  for (const patch of badPatches) {
    const res = await adminService.updateWalkingDeliverySettings({
      actor: SUPER_ADMIN,
      patch,
    });
    assert.equal(res.ok, false, `Expected patch ${JSON.stringify(patch)} to be rejected`);
    if (!res.ok) assert.equal(res.httpStatus, 400);
  }

  // normalizeWalkingDeliverySettings must NEVER turn null or "" into 0, must warn on corrupt fields,
  // must stay silent on cold start, and must keep quickFeeOptions >= minDeliveryFee
  const warnCalls: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnCalls.push(args);
  };
  try {
    const coldStart = normalizeWalkingDeliverySettings(undefined);
    assert.equal(warnCalls.length, 0, 'Cold start (undefined) must not log warnings');
    assert.equal(coldStart.matchFee, DEFAULT_WALKING_DELIVERY_SETTINGS.matchFee);

    const corruptNull = normalizeWalkingDeliverySettings({
      matchFee: null,
      maxRadiusMeters: 1200,
      minDeliveryFee: 40,
      quickFeeOptions: [15, 20], // all below minDeliveryFee=40
    });
    assert.equal(corruptNull.matchFee, 5, 'matchFee: null must fall back to default 5, never 0');
    assert.equal(corruptNull.maxRadiusMeters, 1200, 'Valid sibling fields must be preserved');
    assert.equal(corruptNull.minDeliveryFee, 40);
    assert.ok(
      corruptNull.quickFeeOptions.length > 0 &&
        corruptNull.quickFeeOptions.every((opt) => opt >= 40),
      `Fallback quickFeeOptions must all be >= minDeliveryFee (40), got ${JSON.stringify(corruptNull.quickFeeOptions)}`
    );
    assert.ok(warnCalls.length >= 2, 'Corrupt matchFee and quickFeeOptions must emit console.warn');

    const corruptEmpty = normalizeWalkingDeliverySettings({ matchFee: '' });
    assert.equal(corruptEmpty.matchFee, 5, 'matchFee: "" must fall back to default 5, never 0');
  } finally {
    console.warn = origWarn;
  }
});

test('WD-12: updateWalkingDeliverySettings writes canonical audit_logs schema readable via listAuditLogs', async () => {
  const { adminService } = createWalkingTestHarness();

  const upd = await adminService.updateWalkingDeliverySettings({
    actor: SUPER_ADMIN,
    patch: { matchFee: 9, maxRadiusMeters: 1400, autoExpireMinutes: 90 },
    nowIso: '2026-12-18T12:00:00.000Z',
  });
  assert.equal(upd.ok, true);

  const logsRes = await adminService.listAuditLogs({ actor: SUPER_ADMIN, limit: 20 });
  assert.equal(logsRes.ok, true);
  if (logsRes.ok) {
    const entry = logsRes.data.auditLogs.find(
      (l) => l.action === 'WALKING_DELIVERY_SETTINGS_UPDATED'
    );
    assert.ok(entry, 'Expected WALKING_DELIVERY_SETTINGS_UPDATED entry in listAuditLogs()');
    assert.equal(entry!.targetType, 'PLATFORM_SETTINGS');
    assert.equal(entry!.targetId, WALKING_DELIVERY_SETTINGS_DOC_PATH);
    assert.ok(entry!.summary.includes('matchFee=9 EGP'));
    assert.ok(entry!.summary.includes('maxRadiusMeters=1400'));
    assert.ok(entry!.summary.includes('autoExpireMinutes=90m'));
  }
});

test('WD-13: Master Toggle (enabled: false) blocks submitCategoryRequest and decideCategoryRequest approval for Walking Delivery while keeping rejection & active jobs intact', async () => {
  const { adminService, accountService, jobService } = createWalkingTestHarness();
  const nowIso = '2026-12-18T12:30:00.000Z';
  const nowMs = Date.parse(nowIso);

  // While enabled=true, plumber submits a category request to add Walking Delivery as secondary
  const pendingReq = await accountService.submitCategoryRequest({
    actor: PLUMBER_ACTOR,
    requestType: 'ADD_SECONDARY',
    targetCategoryId: WALKING_DELIVERY_CATEGORY_ID,
    reason: 'أرغب في إضافة خدمة التوصيل سيراً في نطاق المعادي',
    nowIso,
  });
  assert.equal(pendingReq.ok, true, JSON.stringify(pendingReq));
  const pendingReqId = pendingReq.ok ? pendingReq.data.request.id : '';

  // Also publish an OPEN walking job while enabled=true
  const openWalk = await jobService.publishJob({
    actor: CUSTOMER_ACTOR,
    craftId: WALKING_DELIVERY_CATEGORY_ID,
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    title: 'طلب قائم قبل التعطيل',
    description: 'شراء مستلزمات من الصيدلية',
    addressDetails: 'شارع 9 المعادي',
    lat: MAADI_640M_NORTH.lat,
    lng: MAADI_640M_NORTH.lng,
    deliveryFeeEgp: 20,
    purchaseCashTier: 'UNDER_100',
    idempotencyKey: 'wd_toggle_open_1',
    nowIso,
  });
  assert.equal(openWalk.ok, true);
  const openWalkJobId = openWalk.ok ? openWalk.data.job.id : '';

  // Disable Walking Delivery via Master Toggle
  const offRes = await adminService.updateWalkingDeliverySettings({
    actor: SUPER_ADMIN,
    patch: { enabled: false },
    nowIso,
  });
  assert.equal(offRes.ok, true);

  // 1. Admin CANNOT approve pending Walking Delivery category request while enabled=false -> 403 WALKING_DELIVERY_DISABLED
  const approveBlocked = await adminService.decideCategoryRequest({
    actor: SUPER_ADMIN,
    requestId: pendingReqId,
    approve: true,
    adminNote: 'Attempt approve while paused',
    nowIso,
  });
  assert.equal(approveBlocked.ok, false);
  if (!approveBlocked.ok) {
    assert.equal(approveBlocked.httpStatus, 403);
    assert.equal(approveBlocked.code, 'WALKING_DELIVERY_DISABLED');
  }

  // 2. Admin CAN reject the pending request cleanly
  const rejectOk = await adminService.decideCategoryRequest({
    actor: SUPER_ADMIN,
    requestId: pendingReqId,
    approve: false,
    adminNote: 'Service temporarily paused',
    nowIso,
  });
  assert.equal(rejectOk.ok, true);

  // 3. New submitCategoryRequest targeting cat_nearby_delivery (ADD_SECONDARY and CHANGE_PRIMARY) is blocked with 403 WALKING_DELIVERY_DISABLED
  for (const requestType of ['ADD_SECONDARY', 'CHANGE_PRIMARY'] as const) {
    const blockedReq = await accountService.submitCategoryRequest({
      actor: PLUMBER_ACTOR,
      requestType,
      targetCategoryId: WALKING_DELIVERY_CATEGORY_ID,
      reason: 'محاولة إضافة خدمة التوصيل وهي متوقفة',
      nowIso,
    });
    assert.equal(blockedReq.ok, false);
    if (!blockedReq.ok) {
      assert.equal(blockedReq.httpStatus, 403);
      assert.equal(blockedReq.code, 'WALKING_DELIVERY_DISABLED');
    }
  }

  // 4. Existing OPEN Walking Delivery job can STILL be accepted and matched cleanly
  const acceptOpen = await jobService.acceptJobForMatch({
    provider: COURIER_ACTOR,
    jobId: openWalkJobId,
    liveLat: MAADI_BASE.lat,
    liveLng: MAADI_BASE.lng,
    liveGpsCapturedAtMs: nowMs - 2_000,
    nowIso,
  });
  assert.equal(acceptOpen.ok, true);
});

test('WD-14: HTTP router rejects non-numeric deliveryFeeEgp on drafts/publish, enforces concurrent single-winner accept (zero double-debit), and fallback /api/marketplace/config includes walkingDeliverySettings', async () => {
  const { db, jobService } = createWalkingTestHarness();
  const ts = new Date('2026-12-18T10:00:00.000Z');
  const baseGeo = computeGeoFields(MAADI_BASE);

  // Seed a second approved Walking Delivery courier for concurrent race testing
  db.seed('users/prov_walk_2', {
    uid: 'prov_walk_2',
    displayName: 'Courier Karim',
    role: 'PROVIDER',
    customerEnabled: true,
    providerEnabled: true,
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    kycStatus: 'APPROVED',
    isAvailable: true,
    primaryCategoryId: WALKING_DELIVERY_CATEGORY_ID,
    secondaryCategoryIds: [],
    providerType: 'SERVICE_PROVIDER',
    activityType: 'SERVICES',
    workRegionIds: ['reg_maadi'],
    lat: MAADI_BASE.lat,
    lng: MAADI_BASE.lng,
    geohash5: baseGeo.geohash5,
    geohash6: baseGeo.geohash6,
    customMatchRadiusMeters: 1500,
    createdAt: ts,
    updatedAt: ts,
  });
  db.seed('users/prov_walk_2/private/info', {
    email: 'courier2@sanayee.test',
    phone: '01099998888',
    baseLocationAddress: 'Maadi',
    updatedAt: ts,
  });
  db.seed('wallets/prov_walk_2', {
    userId: 'prov_walk_2',
    bookBalance: 100,
    reservedBalance: 0,
    availableBalance: 100,
    currency: 'EGP',
    updatedAt: ts,
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/jobs',
    createJobsRouter(jobService, {
      resolveActor: (req) => {
        const uid = typeof req.headers['x-test-uid'] === 'string' ? req.headers['x-test-uid'] : '';
        if (uid === CUSTOMER_ACTOR.uid) return CUSTOMER_ACTOR;
        if (uid === COURIER_ACTOR.uid) return COURIER_ACTOR;
        if (uid === 'prov_walk_2') {
          return { uid: 'prov_walk_2', email: 'courier2@sanayee.test', emailVerified: true };
        }
        return null;
      },
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1. POST /api/jobs/drafts with non-numeric deliveryFeeEgp ("abc", null) -> HTTP 400 INVALID_WALKING_DELIVERY_FEE
    for (const badFee of ['abc', null]) {
      const badDraftRes = await fetch(`${baseUrl}/api/jobs/drafts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': CUSTOMER_ACTOR.uid },
        body: JSON.stringify({
          craftId: WALKING_DELIVERY_CATEGORY_ID,
          activityType: 'SERVICES',
          regionId: 'reg_maadi',
          title: 'مسودة بأجر غير رقمي',
          description: 'اختبار رفض القيم غير الرقمية',
          deliveryFeeEgp: badFee,
          purchaseCashTier: 'UNDER_100',
          lat: MAADI_640M_NORTH.lat,
          lng: MAADI_640M_NORTH.lng,
        }),
      });
      assert.equal(badDraftRes.status, 400);
      const badDraftJson = (await badDraftRes.json()) as { code?: string };
      assert.equal(badDraftJson.code, 'INVALID_WALKING_DELIVERY_FEE');
    }

    // 2. Save a valid Walking Delivery draft, then attempt POST /api/jobs/publish with deliveryFeeEgp: "abc" / null
    const validDraftRes = await fetch(`${baseUrl}/api/jobs/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': CUSTOMER_ACTOR.uid },
      body: JSON.stringify({
        craftId: WALKING_DELIVERY_CATEGORY_ID,
        activityType: 'SERVICES',
        regionId: 'reg_maadi',
        title: 'مسودة توصيل مشي صالحة',
        description: 'شراء مستلزمات يومية من السوبرماركت',
        deliveryFeeEgp: 25,
        purchaseCashTier: '100_TO_250',
        lat: MAADI_640M_NORTH.lat,
        lng: MAADI_640M_NORTH.lng,
      }),
    });
    assert.equal(validDraftRes.status, 201);
    const draftJson = (await validDraftRes.json()) as { job: { id: string } };
    const draftId = draftJson.job.id;

    for (const badFee of ['abc', null]) {
      const badPubRes = await fetch(`${baseUrl}/api/jobs/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': CUSTOMER_ACTOR.uid },
        body: JSON.stringify({
          draftJobId: draftId,
          craftId: WALKING_DELIVERY_CATEGORY_ID,
          activityType: 'SERVICES',
          regionId: 'reg_maadi',
          title: 'مسودة توصيل مشي صالحة',
          description: 'شراء مستلزمات يومية من السوبرماركت',
          deliveryFeeEgp: badFee,
          purchaseCashTier: '100_TO_250',
          lat: MAADI_640M_NORTH.lat,
          lng: MAADI_640M_NORTH.lng,
          idempotencyKey: `wd_bad_pub_${String(badFee)}`,
        }),
      });
      assert.equal(badPubRes.status, 400);
      const badPubJson = (await badPubRes.json()) as { code?: string };
      assert.equal(badPubJson.code, 'INVALID_WALKING_DELIVERY_FEE');
    }

    // 3. Publish the valid draft cleanly -> 201
    const okPubRes = await fetch(`${baseUrl}/api/jobs/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': CUSTOMER_ACTOR.uid },
      body: JSON.stringify({
        draftJobId: draftId,
        craftId: WALKING_DELIVERY_CATEGORY_ID,
        activityType: 'SERVICES',
        regionId: 'reg_maadi',
        title: 'مسودة توصيل مشي صالحة',
        description: 'شراء مستلزمات يومية من السوبرماركت',
        deliveryFeeEgp: 25,
        purchaseCashTier: '100_TO_250',
        lat: MAADI_640M_NORTH.lat,
        lng: MAADI_640M_NORTH.lng,
        idempotencyKey: 'wd_ok_draft_pub_1',
      }),
    });
    assert.equal(okPubRes.status, 201);

    // 4. GET /api/jobs/open strips coordinates over HTTP
    const openHttpRes = await fetch(
      `${baseUrl}/api/jobs/open?lat=${MAADI_BASE.lat}&lng=${MAADI_BASE.lng}`,
      { headers: { 'x-test-uid': COURIER_ACTOR.uid } }
    );
    assert.equal(openHttpRes.status, 200);
    const openHttpJson = (await openHttpRes.json()) as { jobs: Array<Record<string, unknown>> };
    const httpJob = openHttpJson.jobs.find((j) => j.id === draftId);
    assert.ok(httpJob);
    assert.equal('lat' in httpJob!, false);
    assert.equal('lng' in httpJob!, false);
    assert.equal('geohash5' in httpJob!, false);
    assert.equal('geohash6' in httpJob!, false);
    assert.equal('addressDetails' in httpJob!, false);
    assert.equal(httpJob!.approximateDistanceMeters, 650);

    // 5. Concurrent accept race via HTTP POST /:jobId/accept — strictly 1 winner, 0 double-debit!
    const freshTs = Date.now() - 2_000;
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/jobs/${draftId}/accept`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': COURIER_ACTOR.uid },
        body: JSON.stringify({
          liveLat: MAADI_BASE.lat,
          liveLng: MAADI_BASE.lng,
          liveGpsCapturedAtMs: freshTs,
        }),
      }),
      fetch(`${baseUrl}/api/jobs/${draftId}/accept`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-uid': 'prov_walk_2' },
        body: JSON.stringify({
          liveLat: MAADI_BASE.lat,
          liveLng: MAADI_BASE.lng,
          liveGpsCapturedAtMs: freshTs,
        }),
      }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 409], 'Exactly one courier must win (201) and the other get 409');
    const w1 = (db.readRaw('wallets/prov_walk_1') as any).bookBalance;
    const w2 = (db.readRaw('wallets/prov_walk_2') as any).bookBalance;
    assert.equal(w1 + w2, 195, 'Total debited across both couriers must be strictly 5 EGP (zero double-debit)');
    assert.equal((db.readRaw('wallets/cust_walk_1') as any).bookBalance, 195);
    assert.equal((db.readRaw('wallets/cust_walk_1') as any).reservedBalance, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 6. Verify fallback /api/marketplace/config in server.ts includes walkingDeliverySettings
  const fallbackApp = createApiApp();
  const fallbackServer = http.createServer(fallbackApp);
  await new Promise<void>((resolve) => fallbackServer.listen(0, '127.0.0.1', () => resolve()));
  const fbAddr = fallbackServer.address();
  assert.ok(fbAddr && typeof fbAddr === 'object');
  try {
    const cfgRes = await fetch(`http://127.0.0.1:${fbAddr.port}/api/marketplace/config`);
    assert.equal(cfgRes.status, 200);
    const cfgJson = (await cfgRes.json()) as {
      ok: boolean;
      data?: { walkingDeliverySettings?: Record<string, unknown> };
    };
    assert.equal(cfgJson.ok, true);
    assert.ok(cfgJson.data?.walkingDeliverySettings, 'Fallback /api/marketplace/config must include walkingDeliverySettings');
    assert.equal(cfgJson.data!.walkingDeliverySettings!.enabled, true);
    assert.equal(cfgJson.data!.walkingDeliverySettings!.matchFee, 5);
  } finally {
    await new Promise<void>((resolve) => fallbackServer.close(() => resolve()));
  }
});

