import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialMarketplaceState } from '../domain/seed.ts';
import {
  applyCloudAccountProfileIntoMarketplace,
  buildCustomerProfileFromAuth,
  mergeCloudAccountStateIntoMarketplace,
  upsertSignedInUserInState,
} from './cloudStateSync.ts';

test('upsertSignedInUserInState inserts and updates authenticated customer without duplicating seed personas', () => {
  const initial = createInitialMarketplaceState();
  const uid = 'firebase_uid_123';

  const afterSignIn = upsertSignedInUserInState(initial, {
    uid,
    email: 'founder@sanayee.app',
    displayName: 'Mina Founder',
  });

  assert.equal(afterSignIn.customers[0].id, uid);
  assert.equal(afterSignIn.customers[0].email, 'founder@sanayee.app');
  assert.equal(afterSignIn.customers.filter((c) => c.id === uid).length, 1);

  // Demo personas remain intact after real user
  assert.ok(afterSignIn.customers.some((c) => c.id === 'cust_nour'));
});

test('mergeCloudAccountStateIntoMarketplace hydrates real wallet ledgers, reservations, jobs, and provider profile cleanly', () => {
  const initial = createInitialMarketplaceState();
  const uid = 'firebase_uid_999';

  const merged = mergeCloudAccountStateIntoMarketplace(initial, {
    account: {
      uid,
      email: 'karim@sanayee.app',
      displayName: 'Karim Electrical',
      phone: '01099887766',
      regionId: 'reg_maadi',
      role: 'PROVIDER',
      accountStatus: 'ACTIVE',
      suspensionReasonVisible: null,
      profileReviewStatus: 'APPROVED',
      kycStatus: 'PENDING_REVIEW',
      kycRejectionReason: null,
      reviewRound: 2,
      reviewVersion: 3,
      customerEnabled: true,
      providerEnabled: true,
      adminRole: 'SUPER_ADMIN',
      createdAt: '2026-12-14T10:00:00.000Z',
      updatedAt: '2026-12-14T10:05:00.000Z',
      providerProfile: {
        id: uid,
        displayName: 'Karim Electrical',
        phone: '01099887766',
        providerType: 'CRAFTSMAN',
        activityType: 'SERVICES',
        primaryCategoryId: 'cat_electricity',
        secondaryCategoryIds: [],
        workRegionIds: ['reg_maadi'],
        baseAddress: 'Maadi, Cairo',
        lat: 29.9602,
        lng: 31.2569,
        customMatchRadiusMeters: 3000,
        isAvailable: false,
        kycStatus: 'PENDING_REVIEW',
        kycRejectionReason: null,
        reviewRound: 2,
        reviewVersion: 3,
        nationalIdFrontUrl: 'https://storage.example/front.jpg',
        nationalIdBackUrl: 'https://storage.example/back.jpg',
        storefrontPhotoUrl: null,
      },
      wallet: {
        bookBalance: 100,
        reservedBalance: 25,
        availableBalance: 75,
      },
    },
    ledgers: [
      {
        id: 'led_paymob_1',
        userId: uid,
        entryType: 'TOP_UP',
        amountEgp: 100,
        noteAr: 'شحن Paymob',
        noteEn: 'Paymob Top-up',
        idempotencyKey: 'paymob_idem_1',
        createdAt: '2026-12-14T10:01:00.000Z',
      },
    ],
    reservations: [
      {
        id: 'res_cloud_1',
        jobId: 'job_cloud_1',
        customerId: uid,
        grossFeeEgp: 25,
        promotionCoverageEgp: 0,
        reservedAmountEgp: 25,
        status: 'ACTIVE',
        createdAt: '2026-12-14T10:02:00.000Z',
        updatedAt: '2026-12-14T10:02:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job_cloud_1',
        customerId: uid,
        craftId: 'cat_plumbing',
        activityType: 'SERVICES',
        regionId: 'reg_maadi',
        lat: 29.9602,
        lng: 31.2569,
        title: 'Cloud Sink Leak',
        description: 'Need sink repair',
        status: 'OPEN',
        customerGrossFee: 25,
        providerGrossFee: 35,
        openWindowMinutes: 30,
        createdAt: '2026-12-14T10:02:00.000Z',
        expiresAt: '2026-12-14T10:32:00.000Z',
        updatedAt: '2026-12-14T10:02:00.000Z',
      },
    ],
    matches: [],
    promotions: [],
  });

  assert.equal(merged.customers[0].id, uid);
  assert.equal(merged.providers[0].id, uid);
  assert.equal(merged.providers[0].kycStatus, 'PENDING_REVIEW');
  assert.ok(merged.ledgers.some((l) => l.userId === uid && l.amountEgp === 100));
  assert.ok(merged.reservations.some((r) => r.customerId === uid && r.reservedAmountEgp === 25));
  assert.ok(merged.jobs.some((j) => j.id === 'job_cloud_1' && j.customerId === uid));
  // Unrelated seed data still preserved
  assert.ok(merged.providers.some((p) => p.id === 'prov_hassan'));
});

test('applyCloudAccountProfileIntoMarketplace immediately updates provider isAvailable while preserving existing workspace state', () => {
  const initial = createInitialMarketplaceState();
  const uid = 'firebase_uid_avail_1';

  const baseProfile = {
    uid,
    email: 'pro@sanayee.app',
    displayName: 'Youssef AC Tech',
    phone: '01055443322',
    regionId: 'reg_maadi',
    role: 'PROVIDER' as const,
    accountStatus: 'ACTIVE' as const,
    suspensionReasonVisible: null,
    profileReviewStatus: 'APPROVED' as const,
    kycStatus: 'APPROVED' as const,
    kycRejectionReason: null,
    reviewRound: 1,
    reviewVersion: 2,
    customerEnabled: true,
    providerEnabled: true,
    adminRole: null,
    createdAt: '2026-12-14T10:00:00.000Z',
    updatedAt: '2026-12-14T10:10:00.000Z',
    providerProfile: {
      id: uid,
      displayName: 'Youssef AC Tech',
      phone: '01055443322',
      providerType: 'CRAFTSMAN' as const,
      activityType: 'SERVICES' as const,
      primaryCategoryId: 'cat_ac',
      secondaryCategoryIds: [],
      workRegionIds: ['reg_maadi'],
      baseAddress: 'Maadi, Cairo',
      lat: 29.9602,
      lng: 31.2569,
      customMatchRadiusMeters: 3000,
      isAvailable: true,
      availabilityStatus: 'ONLINE' as const,
      kycStatus: 'APPROVED' as const,
      kycRejectionReason: null,
      reviewRound: 1,
      reviewVersion: 2,
      nationalIdFrontUrl: 'https://storage.example/front.jpg',
      nationalIdBackUrl: 'https://storage.example/back.jpg',
      storefrontPhotoUrl: null,
    },
    wallet: {
      bookBalance: 250,
      reservedBalance: 0,
      availableBalance: 250,
    },
  };

  const onlineState = applyCloudAccountProfileIntoMarketplace(initial, baseProfile);
  assert.equal(onlineState.providers.find((p) => p.id === uid)?.isAvailable, true);
  assert.equal(onlineState.jobs.length, initial.jobs.length);

  const offlineState = applyCloudAccountProfileIntoMarketplace(onlineState, {
    ...baseProfile,
    providerProfile: {
      ...baseProfile.providerProfile,
      isAvailable: false,
      availabilityStatus: 'OFFLINE',
    },
  });
  assert.equal(offlineState.providers.find((p) => p.id === uid)?.isAvailable, false);
});

test('mergeCloudAccountStateIntoMarketplace hydrates kycTasks and buildCustomerProfileFromAuth respects preferServerDisplayName', () => {
  const initial = createInitialMarketplaceState();
  const uid = 'firebase_uid_kyc_tasks';

  const merged = mergeCloudAccountStateIntoMarketplace(initial, {
    account: {
      uid,
      email: 'prov@sanayee.app',
      displayName: 'Saved Server Name',
      phone: '01012345678',
      regionId: 'reg_maadi',
      role: 'PROVIDER',
      accountStatus: 'ACTIVE',
      suspensionReasonVisible: null,
      profileReviewStatus: 'APPROVED',
      kycStatus: 'PENDING_REVIEW',
      kycRejectionReason: 'Please re-upload National ID back',
      reviewRound: 2,
      reviewVersion: 3,
      customerEnabled: true,
      providerEnabled: true,
      adminRole: null,
      createdAt: '2026-12-14T10:00:00.000Z',
      updatedAt: '2026-12-14T10:05:00.000Z',
      providerProfile: {
        id: uid,
        displayName: 'Saved Server Name',
        phone: '01012345678',
        providerType: 'CRAFTSMAN',
        activityType: 'SERVICES',
        primaryCategoryId: 'cat_plumbing',
        secondaryCategoryIds: [],
        workRegionIds: ['reg_maadi'],
        baseAddress: 'Maadi',
        lat: 29.96,
        lng: 31.25,
        customMatchRadiusMeters: 2500,
        isAvailable: false,
        kycStatus: 'PENDING_REVIEW',
        kycRejectionReason: 'Please re-upload National ID back',
        reviewRound: 2,
        reviewVersion: 3,
        nationalIdFrontUrl: 'users/test/kyc/front.jpg',
        nationalIdBackUrl: 'users/test/kyc/back.jpg',
        storefrontPhotoUrl: null,
      },
      wallet: {
        bookBalance: 0,
        reservedBalance: 0,
        availableBalance: 0,
      },
    },
    ledgers: [],
    reservations: [],
    jobs: [],
    matches: [],
    promotions: [],
    kycTasks: [
      {
        id: 'kyc_task_cloud_1',
        providerId: uid,
        reviewRound: 2,
        status: 'OPEN',
        requestedFields: {
          national_id_back_url: 'National ID back is blurry',
        },
        adminNote: 'Please re-upload clearly',
        createdAt: '2026-12-14T10:05:00.000Z',
        resolvedAt: null,
      },
    ],
  });

  assert.ok(merged.kycTasks.some((t) => t.id === 'kyc_task_cloud_1' && t.providerId === uid));

  const existingCust = merged.customers.find((c) => c.id === uid);
  const preservedServerName = buildCustomerProfileFromAuth({
    uid,
    email: 'prov@sanayee.app',
    displayName: 'Saved Server Name',
    existing: existingCust
      ? { ...existingCust, fullNameAr: 'Old Auth Name', fullNameEn: 'Old Auth Name' }
      : undefined,
    preferServerDisplayName: true,
  });
  assert.equal(preservedServerName.fullNameEn, 'Saved Server Name');
  assert.equal(preservedServerName.fullNameAr, 'Saved Server Name');
});

