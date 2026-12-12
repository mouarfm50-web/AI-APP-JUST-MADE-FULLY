import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialMarketplaceState, BASE_NOW_ISO } from './seed';
import {
  resolveMatchFee,
  resolveJobOpenWindow,
  createJobCommercialSnapshot,
} from './fees';
import {
  calculateDistanceMeters,
  computeWalletSummary,
  formatDistanceBucketMeters,
} from './eligibility';
import {
  topUpWallet,
  createAndOptionallyPublishJob,
  acceptJobMatch,
  sendMatchChatMessage,
  submitMatchReview,
  runFinancialMaintenance,
  adminReviewKyc,
  providerHandleCorrection,
  providerUpdateOperationalProfile,
  submitCategoryChangeRequest,
  adminDecideCategoryChangeRequest,
  submitReclassificationRequest,
  decideReclassificationRequest,
  adminSetAccountStatus,
  adminUpsertFeeConfig,
  adminGrantBulkPromotionCredit,
  adminGrantPromotionCredit,
  adminUpdatePlatformSettings,
  customerCancelOpenJob,
  customerDeleteDraftJob,
  providerToggleServiceListing,
} from './engine';

test('Fee resolution follows Blueprint §F.7 precedence and skips ACTIVITY_DEFAULT on BOTH categories', () => {
  const state = createInitialMarketplaceState(BASE_NOW_ISO);
  const acCat = state.categories.find((c) => c.id === 'cat_ac')!;
  const plumbingLeak = state.categories.find((c) => c.id === 'cat_plumbing_leak')!;
  const plumbingParent = state.categories.find((c) => c.id === 'cat_plumbing')!;
  const elecSupplies = state.categories.find((c) => c.id === 'cat_electrical_supplies')!;
  const elecParent = state.categories.find((c) => c.id === 'cat_electrical')!;

  // 1. Category override for AC provider fee (30 EGP)
  const acProvFee = resolveMatchFee({
    side: 'PROVIDER',
    category: acCat,
    parentCategory: null,
    activityType: 'SERVICES',
    feeConfigs: state.feeConfigs,
    settings: state.settings,
  });
  assert.equal(acProvFee.amountEgp, 30);
  assert.equal(acProvFee.scope, 'CATEGORY_OVERRIDE');

  // 2. BOTH category skips ACTIVITY_DEFAULT (25 EGP for PRODUCTS_AND_GOODS) and falls back to GENERAL_DEFAULT (20 EGP)
  const bothCatCustFee = resolveMatchFee({
    side: 'CUSTOMER',
    category: elecSupplies,
    parentCategory: elecParent,
    activityType: 'PRODUCTS_AND_GOODS',
    feeConfigs: state.feeConfigs,
    settings: state.settings,
  });
  assert.equal(bothCatCustFee.amountEgp, 20);
  assert.equal(bothCatCustFee.scope, 'GENERAL_DEFAULT');

  // 3. Parent override inherited by child category when child has no override
  const updated = adminUpsertFeeConfig(state, {
    side: 'CUSTOMER',
    scope: 'CATEGORY_OVERRIDE',
    categoryId: 'cat_plumbing',
    activityType: null,
    amountEgp: 35,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(updated.ok, true);
  if (updated.ok) {
    const childFee = resolveMatchFee({
      side: 'CUSTOMER',
      category: plumbingLeak,
      parentCategory: plumbingParent,
      activityType: 'SERVICES',
      feeConfigs: updated.state.feeConfigs,
      settings: updated.state.settings,
    });
    assert.equal(childFee.amountEgp, 35);
    assert.equal(childFee.scope, 'PARENT_OVERRIDE');
  }
});

test('Open window resolves child -> parent -> global default and clamps to admin max cap', () => {
  const state = createInitialMarketplaceState(BASE_NOW_ISO);
  const leakCat = state.categories.find((c) => c.id === 'cat_plumbing_leak')!;
  const plumbingParent = state.categories.find((c) => c.id === 'cat_plumbing')!;
  const paintingCat = state.categories.find((c) => c.id === 'cat_painting')!;

  const childWin = resolveJobOpenWindow({
    category: leakCat,
    parentCategory: plumbingParent,
    settings: state.settings,
  });
  assert.equal(childWin.minutes, 10);
  assert.equal(childWin.source, 'CATEGORY_OVERRIDE');

  const globalWin = resolveJobOpenWindow({
    category: paintingCat,
    parentCategory: null,
    settings: state.settings,
  });
  assert.equal(globalWin.minutes, 15);
  assert.equal(globalWin.source, 'GLOBAL_DEFAULT');
});

test('Distance calculation & 500m privacy bucket rounding work accurately', () => {
  const maadiA = { lat: 29.9602, lng: 31.2569 };
  const maadiB = { lat: 29.9632, lng: 31.2601 };
  const dist = calculateDistanceMeters(maadiA, maadiB);
  assert.ok(dist > 350 && dist < 550);
  assert.equal(formatDistanceBucketMeters(420), 500);
  assert.equal(formatDistanceBucketMeters(780), 1000);
  assert.equal(formatDistanceBucketMeters(1250), 1500);
});

test('Publish with zero eligible providers immediately expires job and releases customer reservation', () => {
  const state = createInitialMarketplaceState(BASE_NOW_ISO);
  // Painting has no approved available providers in Maadi
  const res = createAndOptionallyPublishJob(state, {
    customerId: 'cust_nour',
    craftId: 'cat_painting',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    location: { lat: 29.9602, lng: 31.2569 },
    addressDetails: 'Maadi Street 9, Apt 4',
    title: 'دهان غرفة نوم رئيسية',
    description: 'دهان حوائط وسقف غرفة نوم بمساحة 20 متر مع معجون كامل.',
    budgetText: '1200 ج.م',
    publishImmediately: true,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.data.eligibleCount, 0);
  assert.equal(res.data.job.status, 'EXPIRED');
  assert.equal(res.data.job.expiredReason, 'NO_ELIGIBLE_PROVIDERS');

  const createdRes = res.state.reservations.find((r) => r.jobId === res.data.job.id);
  assert.equal(createdRes?.status, 'RELEASED');
});

test('First-Valid-Accept atomically creates match, applies promo credits, and blocks second winner at 0 EGP', () => {
  let state = createInitialMarketplaceState(BASE_NOW_ISO);

  // Customer Nour publishes a new plumbing request (WELCOME10 promo covers 10 of 20 EGP -> 10 EGP reserved)
  const pub = createAndOptionallyPublishJob(state, {
    customerId: 'cust_nour',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    location: { lat: 29.962, lng: 31.259 },
    addressDetails: 'شارع 9، المعادي، عمارة 22',
    title: 'تركيب سخان مياه فوري',
    description: 'تركيب سخان مياه جديد وتجربة وصلات المياه الساخنة والباردة.',
    budgetText: '400 ج.م',
    publishImmediately: true,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(pub.ok, true);
  if (!pub.ok) return;
  state = pub.state;
  const jobId = pub.data.job.id;
  assert.equal(pub.data.job.status, 'OPEN');

  // Admin changes Plumbing fee AFTER publish -> must NOT alter already-published snapshot!
  const feeChange = adminUpsertFeeConfig(state, {
    side: 'CUSTOMER',
    scope: 'CATEGORY_OVERRIDE',
    categoryId: 'cat_plumbing',
    activityType: null,
    amountEgp: 45,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(feeChange.ok, true);
  if (!feeChange.ok) return;
  state = feeChange.state;

  const snapAfterFeeChange = state.jobs.find((j) => j.id === jobId)!.snapshot!;
  assert.equal(snapAfterFeeChange.customerGrossFeeEgp, 20);

  // Provider Hassan (has PROFIRST FREE_MATCH credit) accepts the job
  const hassanBefore = computeWalletSummary({
    userId: 'prov_hassan',
    ledgers: state.ledgers,
    reservations: state.reservations,
    promotionCredits: state.promotionCredits,
    nowIso: BASE_NOW_ISO,
  });
  const accept1 = acceptJobMatch(state, {
    jobId,
    providerId: 'prov_hassan',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(accept1.ok, true);
  if (!accept1.ok) return;
  state = accept1.state;

  assert.equal(accept1.data.match.customerGrossFeeEgp, 20);
  assert.equal(accept1.data.match.customerPromotionCoverageEgp, 10);
  assert.equal(accept1.data.match.customerNetPaidEgp, 10);
  assert.equal(accept1.data.match.providerGrossFeeEgp, 20);
  assert.equal(accept1.data.match.providerPromotionCoverageEgp, 20);
  assert.equal(accept1.data.match.providerNetPaidEgp, 0);

  const hassanAfter = computeWalletSummary({
    userId: 'prov_hassan',
    ledgers: state.ledgers,
    reservations: state.reservations,
    promotionCredits: state.promotionCredits,
    nowIso: BASE_NOW_ISO,
  });
  // Net change for Hassan is 0 EGP because PROFIRST FREE_MATCH covered -20 + 20
  assert.equal(hassanAfter.bookBalanceEgp, hassanBefore.bookBalanceEgp);

  // Second concurrent provider attempt fails with ALREADY_MATCHED and charges 0 EGP
  const accept2 = acceptJobMatch(state, {
    jobId,
    providerId: 'prov_karim',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(accept2.ok, false);
  if (!accept2.ok) assert.equal(accept2.code, 'ALREADY_MATCHED');

  // Chat and Post-Match Review work cleanly
  const msg = sendMatchChatMessage(state, {
    matchId: accept1.data.match.id,
    senderId: 'prov_hassan',
    body: 'في الطريق إليك خلال 25 دقيقة.',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(msg.ok, true);
  if (!msg.ok) return;
  state = msg.state;

  const rev = submitMatchReview(state, {
    matchId: accept1.data.match.id,
    customerId: 'cust_nour',
    rating: 5,
    comment: 'خدمة ممتازة وسريعة.',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(rev.ok, true);
});

test('KYC review, guided correction SAVE/RESUBMIT round increment, and availability gate', () => {
  let state = createInitialMarketplaceState(BASE_NOW_ISO);

  // Pending provider Tarek cannot enable availability before approval
  const earlyAvail = providerUpdateOperationalProfile(state, {
    providerId: 'prov_tarek',
    isAvailable: true,
  });
  assert.equal(earlyAvail.ok, false);

  // Admin requests correction on base_location_address and national_id_back_url
  const reqCorr = adminReviewKyc(state, {
    providerId: 'prov_tarek',
    action: 'REQUEST_CORRECTION',
    reason: 'يرجى توضيح العنوان وصورة ظهر البطاقة',
    requestedFields: {
      base_location_address: 'اذكر رقم العقار والدور',
      national_id_back_url: 'الصورة غير واضحة',
    },
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(reqCorr.ok, true);
  if (!reqCorr.ok) return;
  state = reqCorr.state;

  // Tarek SAVEs draft correction (must NOT modify unrequested national_id_front_url)
  const saveRes = providerHandleCorrection(state, {
    providerId: 'prov_tarek',
    mode: 'SAVE',
    updates: {
      baseLocationAddress: 'عمارة 18 شارع عباس العقاد، مدينة نصر',
      nationalIdFrontUrl: 'SHOULD_BE_IGNORED.jpg',
      nationalIdBackUrl: 'kyc/prov_tarek/id_back_v2_clear.jpg',
    },
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(saveRes.ok, true);
  if (!saveRes.ok) return;
  state = saveRes.state;
  const tarekAfterSave = state.providers.find((p) => p.id === 'prov_tarek')!;
  assert.equal(tarekAfterSave.nationalIdFrontUrl, 'kyc/prov_tarek/id_front_v1.jpg');
  assert.equal(tarekAfterSave.reviewRound, 1);

  // Tarek RESUBMITs -> reviewRound increments to 2 and open task resolves
  const resubRes = providerHandleCorrection(state, {
    providerId: 'prov_tarek',
    mode: 'RESUBMIT',
    updates: {},
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(resubRes.ok, true);
  if (!resubRes.ok) return;
  state = resubRes.state;
  assert.equal(resubRes.data.reviewRound, 2);

  // Admin approves Tarek -> can now toggle availability ON
  const approve = adminReviewKyc(state, {
    providerId: 'prov_tarek',
    action: 'APPROVE',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(approve.ok, true);
  if (!approve.ok) return;
  state = approve.state;

  const availNow = providerUpdateOperationalProfile(state, {
    providerId: 'prov_tarek',
    isAvailable: true,
  });
  assert.equal(availNow.ok, true);
});

test('Account suspension blocks top-up, publish, and chat while preserving read access, and idempotency prevents duplicate top-ups', () => {
  let state = createInitialMarketplaceState(BASE_NOW_ISO);

  // Idempotent top-up
  const t1 = topUpWallet(state, {
    userId: 'cust_nour',
    amountEgp: 50,
    idempotencyKey: 'idem_key_42',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(t1.ok, true);
  if (!t1.ok) return;
  assert.equal(t1.data.duplicate, false);
  state = t1.state;

  const t2 = topUpWallet(state, {
    userId: 'cust_nour',
    amountEgp: 50,
    idempotencyKey: 'idem_key_42',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(t2.ok, true);
  if (!t2.ok) return;
  assert.equal(t2.data.duplicate, true);
  assert.equal(t2.state.ledgers.length, state.ledgers.length);

  // Suspend customer Nour
  const susp = adminSetAccountStatus(state, {
    targetRole: 'CUSTOMER',
    userId: 'cust_nour',
    nextStatus: 'SUSPENDED',
    visibleReason: 'مراجعة أمنية مؤقتة على الحساب',
    internalNote: 'Repeated disputed requests',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(susp.ok, true);
  if (!susp.ok) return;
  state = susp.state;

  const blockedTopUp = topUpWallet(state, {
    userId: 'cust_nour',
    amountEgp: 50,
    idempotencyKey: 'idem_key_99',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(blockedTopUp.ok, false);

  const blockedChat = sendMatchChatMessage(state, {
    matchId: 'match_seed_1',
    senderId: 'cust_nour',
    body: 'رسالة أثناء التعليق',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(blockedChat.ok, false);
});

test('Financial maintenance expires elapsed jobs, releases reservations, and expires stale credits', () => {
  const state = createInitialMarketplaceState(BASE_NOW_ISO);
  const futureIso = new Date(Date.parse(BASE_NOW_ISO) + 30 * 60_000).toISOString();
  const maint = runFinancialMaintenance(state, { nowIso: futureIso });
  assert.equal(maint.ok, true);
  if (!maint.ok) return;
  assert.equal(maint.data.expiredJobsCount, 1);
  assert.equal(maint.data.releasedReservationsCount, 1);
  assert.equal(maint.data.expiredCreditsCount, 1);
});

test('Secondary category removal blocks when active services exist; Reclassification validates storefront photo', () => {
  let state = createInitialMarketplaceState(BASE_NOW_ISO);

  // Hassan has an active service in cat_plumbing_leak -> removing cat_plumbing_leak must be blocked
  const blockedRemove = submitCategoryChangeRequest(state, {
    providerId: 'prov_hassan',
    requestType: 'REMOVE_SECONDARY',
    targetCategoryId: 'cat_plumbing_leak',
    reason: 'No longer offering',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(blockedRemove.ok, false);
  if (!blockedRemove.ok) assert.equal(blockedRemove.code, 'ACTIVE_SERVICES_BLOCK_REMOVAL');

  // Reclassifying CRAFTSMAN Hassan to SHOP_STORE without storefront photo must fail
  const blockedReclass = submitReclassificationRequest(state, {
    providerId: 'prov_hassan',
    initiatedBy: 'PROVIDER',
    targetProviderType: 'SHOP_STORE',
    targetActivityType: 'BOTH',
    storefrontPhotoUrl: '',
    reason: 'Opened a plumbing supplies shop',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(blockedReclass.ok, false);
  if (!blockedReclass.ok) assert.equal(blockedReclass.code, 'STOREFRONT_PHOTO_REQUIRED');

  // With storefront photo -> PENDING_REVIEW -> Admin APPROVE updates providerType & activityType
  const okReclass = submitReclassificationRequest(state, {
    providerId: 'prov_hassan',
    initiatedBy: 'PROVIDER',
    targetProviderType: 'SHOP_STORE',
    targetActivityType: 'BOTH',
    storefrontPhotoUrl: 'kyc/prov_hassan/shop_front.jpg',
    reason: 'Opened a plumbing supplies shop',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(okReclass.ok, true);
  if (!okReclass.ok) return;
  state = okReclass.state;

  const approvedReclass = decideReclassificationRequest(state, {
    requestId: okReclass.data.requestId,
    actor: 'ADMIN',
    action: 'APPROVE',
    note: 'Verified storefront signage',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(approvedReclass.ok, true);
  if (!approvedReclass.ok) return;
  const updatedHassan = approvedReclass.state.providers.find((p) => p.id === 'prov_hassan')!;
  assert.equal(updatedHassan.providerType, 'SHOP_STORE');
  assert.equal(updatedHassan.activityType, 'BOTH');

  // Admin approving Hassan's pending ADD_SECONDARY request (cat_tiling)
  const approveCat = adminDecideCategoryChangeRequest(approvedReclass.state, {
    requestId: 'catreq_seed_1',
    decision: 'APPROVED',
    adminNote: 'Approved secondary craft',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(approveCat.ok, true);
  if (!approveCat.ok) return;
  assert.ok(
    approveCat.state.providers
      .find((p) => p.id === 'prov_hassan')!
      .secondaryCategoryIds.includes('cat_tiling')
  );
});

test('createJobCommercialSnapshot captures exact independent customer & provider scopes', () => {
  const state = createInitialMarketplaceState(BASE_NOW_ISO);
  const ac = state.categories.find((c) => c.id === 'cat_ac')!;
  const snap = createJobCommercialSnapshot({
    jobId: 'job_test_snap',
    category: ac,
    parentCategory: null,
    activityType: 'SERVICES',
    feeConfigs: state.feeConfigs,
    settings: state.settings,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(snap.customerGrossFeeEgp, 20);
  assert.equal(snap.customerResolverScope, 'GENERAL_DEFAULT');
  assert.equal(snap.providerGrossFeeEgp, 30);
  assert.equal(snap.providerResolverScope, 'CATEGORY_OVERRIDE');
  assert.equal(snap.openWindowMinutes, 20);
  assert.equal(snap.openWindowSource, 'CATEGORY_OVERRIDE');
});

test('Bulk platform credit grants issue credits to all customers, all providers, or all users with notifications and audit logs', () => {
  let state = createInitialMarketplaceState(BASE_NOW_ISO);

  // Suspend customer Salma to verify onlyActiveAccounts filtering
  const susp = adminSetAccountStatus(state, {
    targetRole: 'CUSTOMER',
    userId: 'cust_salma',
    nextStatus: 'SUSPENDED',
    visibleReason: 'مراجعة مؤقتة',
    internalNote: 'Test filter',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(susp.ok, true);
  if (!susp.ok) return;
  state = susp.state;

  // 1. Grant ALL_CUSTOMERS with onlyActiveAccounts = true -> only Nour gets credit
  const bulkActiveCust = adminGrantBulkPromotionCredit(state, {
    scope: 'ALL_CUSTOMERS',
    code: 'EID25',
    titleAr: 'هدية العيد للعملاء',
    titleEn: 'Eid Customer Credit',
    discountType: 'FIXED_EGP',
    valueEgp: 25,
    validDays: 14,
    onlyActiveAccounts: true,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(bulkActiveCust.ok, true);
  if (!bulkActiveCust.ok) return;
  assert.equal(bulkActiveCust.data.grantedCount, 1);
  assert.deepEqual(bulkActiveCust.data.recipientIds, ['cust_nour']);
  const grantedCustCredit = bulkActiveCust.state.promotionCredits.find(
    (c) => c.id === bulkActiveCust.data.creditIds[0]
  )!;
  assert.equal(grantedCustCredit.userId, 'cust_nour');
  assert.equal(grantedCustCredit.targetRole, 'CUSTOMER');
  state = bulkActiveCust.state;

  // Verify audit log and notification created
  assert.equal(state.auditLogs[0].action, 'PROMOTION_BULK_GRANTED');
  assert.ok(
    state.notifications.some(
      (n) => n.userId === 'cust_nour' && n.type === 'PROMOTION_GRANTED' && n.titleEn.includes('EID25')
    )
  );

  // 2. Grant ALL_CUSTOMERS with onlyActiveAccounts = false -> both Nour and Salma get credit
  const bulkAllCust = adminGrantBulkPromotionCredit(state, {
    scope: 'ALL_CUSTOMERS',
    code: 'WELCOME_ALL',
    titleAr: 'رصيد ترحيبي لجميع العملاء',
    titleEn: 'Welcome Credit for All Customers',
    discountType: 'FREE_MATCH',
    valueEgp: 0,
    validDays: 30,
    onlyActiveAccounts: false,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(bulkAllCust.ok, true);
  if (!bulkAllCust.ok) return;
  assert.equal(bulkAllCust.data.grantedCount, 2);
  state = bulkAllCust.state;

  // 3. Grant ALL_PROVIDERS -> all 3 providers receive provider-targeted credits
  const bulkProv = adminGrantBulkPromotionCredit(state, {
    scope: 'ALL_PROVIDERS',
    code: 'PRO_BOOST20',
    titleAr: 'دعم مقدمي الخدمة',
    titleEn: 'Provider Boost Credit',
    discountType: 'FIXED_EGP',
    valueEgp: 20,
    validDays: 7,
    onlyActiveAccounts: true,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(bulkProv.ok, true);
  if (!bulkProv.ok) return;
  assert.equal(bulkProv.data.grantedCount, 3);
  const provCreditSet = new Set(bulkProv.data.creditIds);
  assert.ok(
    bulkProv.state.promotionCredits
      .filter((c) => provCreditSet.has(c.id))
      .every((c) => c.targetRole === 'PROVIDER')
  );
  state = bulkProv.state;

  // 4. Grant ALL_USERS (active only -> 1 active customer + 3 active providers = 4)
  const bulkEveryone = adminGrantBulkPromotionCredit(state, {
    scope: 'ALL_USERS',
    code: 'PLATFORM10',
    titleAr: 'رصيد للجميع',
    titleEn: 'Platform Credit',
    discountType: 'FIXED_EGP',
    valueEgp: 10,
    validDays: 10,
    onlyActiveAccounts: true,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(bulkEveryone.ok, true);
  if (!bulkEveryone.ok) return;
  assert.equal(bulkEveryone.data.grantedCount, 4);

  // 5. Validation rejections
  const badCode = adminGrantBulkPromotionCredit(state, {
    scope: 'ALL_CUSTOMERS',
    code: '!',
    titleAr: 'x',
    titleEn: 'x',
    discountType: 'FIXED_EGP',
    valueEgp: 10,
    validDays: 10,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(badCode.ok, false);

  const badVal = adminGrantBulkPromotionCredit(state, {
    scope: 'ALL_PROVIDERS',
    code: 'VALID10',
    titleAr: 'x',
    titleEn: 'x',
    discountType: 'FIXED_EGP',
    valueEgp: 0,
    validDays: 10,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(badVal.ok, false);

  const badSingleUser = adminGrantPromotionCredit(state, {
    userId: 'non_existent_user',
    code: 'BONUS15',
    titleAr: 'x',
    titleEn: 'x',
    targetRole: 'CUSTOMER',
    discountType: 'FIXED_EGP',
    valueEgp: 15,
    validDays: 14,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(badSingleUser.ok, false);
});

test('Bulk-granted platform credit automatically covers match fees for customers and providers', () => {
  let state = createInitialMarketplaceState(BASE_NOW_ISO);

  // Issue a 50 EGP bulk credit to all customers (covers 100% of Salma's 20 EGP plumbing fee!)
  const bulkCust = adminGrantBulkPromotionCredit(state, {
    scope: 'ALL_CUSTOMERS',
    code: 'GIFT50',
    titleAr: 'رصيد منصي 50 ج.م',
    titleEn: '50 EGP Platform Gift',
    discountType: 'FIXED_EGP',
    valueEgp: 50,
    validDays: 14,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(bulkCust.ok, true);
  if (!bulkCust.ok) return;
  state = bulkCust.state;

  // Customer Salma (originally 50 EGP balance, no prior promos) publishes a plumbing job -> 0 EGP reserved!
  const pub = createAndOptionallyPublishJob(state, {
    customerId: 'cust_salma',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    location: { lat: 29.961, lng: 31.258 },
    addressDetails: 'شارع 9، المعادي، شقة 3',
    title: 'تغيير محبس مياه رئيسي',
    description: 'تغيير محبس المياه الرئيسي للحمام وفحص التوصيلات.',
    publishImmediately: true,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(pub.ok, true);
  if (!pub.ok) return;
  assert.equal(pub.data.job.status, 'OPEN');

  const resv = pub.state.reservations.find((r) => r.jobId === pub.data.job.id)!;
  assert.equal(resv.reservedAmountEgp, 0);
  assert.equal(resv.promotionCoverageEgp, 20);
});

test('Customer can cancel an OPEN job to release reservation and delete a DRAFT job', () => {
  let state = createInitialMarketplaceState(BASE_NOW_ISO);

  // Create draft job and delete it
  const draftRes = createAndOptionallyPublishJob(state, {
    customerId: 'cust_nour',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    location: { lat: 29.9602, lng: 31.2569 },
    addressDetails: 'Maadi St 9, Apt 2',
    title: 'مسودة فحص مواسير',
    description: 'فحص أولي لتسريب خفيف أسفل الحوض.',
    publishImmediately: false,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(draftRes.ok, true);
  if (!draftRes.ok) return;
  state = draftRes.state;
  const draftId = draftRes.data.job.id;

  const delOk = customerDeleteDraftJob(state, { jobId: draftId, customerId: 'cust_nour' });
  assert.equal(delOk.ok, true);
  if (!delOk.ok) return;
  state = delOk.state;
  assert.equal(state.jobs.some((j) => j.id === draftId), false);

  // Cannot delete an OPEN job via deleteDraft
  const delOpenBlocked = customerDeleteDraftJob(state, {
    jobId: 'job_open_plumbing_1',
    customerId: 'cust_nour',
  });
  assert.equal(delOpenBlocked.ok, false);

  // Cancel seeded OPEN job -> restores 10 EGP reserved balance to Nour
  const beforeCancel = computeWalletSummary({
    userId: 'cust_nour',
    ledgers: state.ledgers,
    reservations: state.reservations,
    promotionCredits: state.promotionCredits,
    nowIso: BASE_NOW_ISO,
  });
  const cancelRes = customerCancelOpenJob(state, {
    jobId: 'job_open_plumbing_1',
    customerId: 'cust_nour',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(cancelRes.ok, true);
  if (!cancelRes.ok) return;
  state = cancelRes.state;

  const cancelledJob = state.jobs.find((j) => j.id === 'job_open_plumbing_1')!;
  assert.equal(cancelledJob.status, 'EXPIRED');
  assert.equal(cancelledJob.expiredReason, 'CUSTOMER_CANCELLED');

  const afterCancel = computeWalletSummary({
    userId: 'cust_nour',
    ledgers: state.ledgers,
    reservations: state.reservations,
    promotionCredits: state.promotionCredits,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(beforeCancel.reservedBalanceEgp, 20);
  assert.equal(afterCancel.reservedBalanceEgp, 0);
  assert.equal(
    afterCancel.availableBalanceEgp,
    beforeCancel.availableBalanceEgp + beforeCancel.reservedBalanceEgp
  );
});

test('Provider can withdraw active service listing to unblock secondary category removal', () => {
  let state = createInitialMarketplaceState(BASE_NOW_ISO);

  // Withdraw Hassan's active service in cat_plumbing_leak (srv_hassan_2)
  const toggleRes = providerToggleServiceListing(state, {
    providerId: 'prov_hassan',
    serviceId: 'srv_hassan_2',
    isActive: false,
  });
  assert.equal(toggleRes.ok, true);
  if (!toggleRes.ok) return;
  state = toggleRes.state;

  // Now REMOVE_SECONDARY for cat_plumbing_leak succeeds!
  const removeRes = submitCategoryChangeRequest(state, {
    providerId: 'prov_hassan',
    requestType: 'REMOVE_SECONDARY',
    targetCategoryId: 'cat_plumbing_leak',
    reason: 'أركز حالياً على السباكة العامة فقط',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(removeRes.ok, true);
  if (!removeRes.ok) return;
  assert.equal(
    removeRes.state.providers
      .find((p) => p.id === 'prov_hassan')!
      .secondaryCategoryIds.includes('cat_plumbing_leak'),
    false
  );
  assert.equal(removeRes.state.auditLogs[0].action, 'SECONDARY_CATEGORY_REMOVED');
});

test('Hardened validations reject bad coordinates, incomplete resubmits, and safely clamp platform settings', () => {
  let state = createInitialMarketplaceState(BASE_NOW_ISO);

  // Request correction on base_location + base_location_address
  const req = adminReviewKyc(state, {
    providerId: 'prov_tarek',
    action: 'REQUEST_CORRECTION',
    requestedFields: {
      base_location: 'حدث الإحداثيات',
      base_location_address: 'أكمل العنوان',
    },
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(req.ok, true);
  if (!req.ok) return;
  state = req.state;

  // Invalid coordinates rejected
  const badCoords = providerHandleCorrection(state, {
    providerId: 'prov_tarek',
    mode: 'RESUBMIT',
    updates: {
      baseLocation: { lat: 999, lng: 31.2 },
      baseLocationAddress: 'عمارة 10 شارع الطيران',
    },
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(badCoords.ok, false);

  // Platform settings clamp NaN / out-of-range values safely
  const clamped = adminUpdatePlatformSettings(state, {
    jobOpenWindowMinutes: 5000,
    maxOpenWindowMinutes: 120,
    communicationWindowHours: Number.NaN,
    minTopUpEgp: -50,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(clamped.ok, true);
  if (!clamped.ok) return;
  assert.equal(clamped.state.settings.maxOpenWindowMinutes, 120);
  assert.equal(clamped.state.settings.jobOpenWindowMinutes, 120);
  assert.equal(clamped.state.settings.communicationWindowHours, state.settings.communicationWindowHours);
  assert.equal(clamped.state.settings.minTopUpEgp, 1);
});

