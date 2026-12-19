import { computeGeoFields } from '../domain/geohash';
import type {
  AccountStatus,
  CustomerProfile,
  CustomerReservation,
  JobRequest,
  JobStatus,
  MarketplaceState,
  MatchChatMessage,
  MatchRecord,
  MatchReview,
  PromotionCredit,
  ProviderProfile,
  WalletLedgerEntry,
} from '../domain/types';
import {
  isValidPurchaseCashTier,
  normalizeWalkingDeliverySettings,
} from '../domain/walkingDelivery';
import type {
  ClientCloudAccountProfile,
  ClientCloudAccountState,
  ClientPublicMarketplaceConfig,
} from './accountClient';

export function applyPublicMarketplaceConfigIntoMarketplace(
  prev: MarketplaceState,
  config: ClientPublicMarketplaceConfig
): MarketplaceState {
  return {
    ...prev,
    settings: config.settings ?? prev.settings,
    walkingDeliverySettings: normalizeWalkingDeliverySettings(
      (config.walkingDeliverySettings ?? prev.walkingDeliverySettings) as unknown as
        | Record<string, unknown>
        | undefined
    ),
    feeConfigs: Array.isArray(config.feeConfigs) ? config.feeConfigs : prev.feeConfigs,
    categories:
      Array.isArray(config.categories) && config.categories.length > 0
        ? config.categories
        : prev.categories,
    regions:
      Array.isArray(config.regions) && config.regions.length > 0 ? config.regions : prev.regions,
  };
}

export function buildCustomerProfileFromAuth(params: {
  uid: string;
  email: string;
  displayName: string;
  phone?: string;
  regionId?: string;
  defaultAddress?: string | null;
  accountStatus?: AccountStatus;
  suspensionReasonVisible?: string | null;
  profileReviewStatus?: CustomerProfile['profileReviewStatus'];
  reviewRound?: number;
  reviewVersion?: number;
  createdAt?: string;
  preferServerDisplayName?: boolean;
  existing?: CustomerProfile | null;
}): CustomerProfile {
  const existing = params.existing ?? null;
  const cleanName =
    params.displayName.trim() ||
    existing?.fullNameEn ||
    params.email.split('@')[0] ||
    'حسابي المسجل';

  return {
    id: params.uid,
    role: 'CUSTOMER',
    fullNameAr: params.preferServerDisplayName ? cleanName : existing?.fullNameAr || cleanName,
    fullNameEn: cleanName,
    phone: params.phone || existing?.phone || '',
    email: params.email || existing?.email || '',
    regionId: params.regionId || existing?.regionId || 'reg_maadi',
    defaultAddress: params.defaultAddress ?? existing?.defaultAddress ?? null,
    accountStatus: params.accountStatus ?? existing?.accountStatus ?? 'ACTIVE',
    suspensionReasonVisible:
      params.suspensionReasonVisible ?? existing?.suspensionReasonVisible ?? null,
    suspensionNoteInternal: existing?.suspensionNoteInternal ?? null,
    profileReviewStatus:
      params.profileReviewStatus ?? existing?.profileReviewStatus ?? 'APPROVED',
    profileReviewReason: existing?.profileReviewReason ?? null,
    profileReviewRound: params.reviewRound ?? existing?.profileReviewRound ?? 1,
    reviewVersion: params.reviewVersion ?? existing?.reviewVersion ?? 1,
    createdAt: params.createdAt ?? existing?.createdAt ?? new Date().toISOString(),
  };
}

export function buildProviderProfileFromCloud(
  account: ClientCloudAccountProfile,
  existing?: ProviderProfile | null
): ProviderProfile | null {
  const p = account.providerProfile;
  if (!p) return null;
  const coords = { lat: p.lat, lng: p.lng };
  const geo = computeGeoFields(coords);
  return {
    id: account.uid,
    role: 'PROVIDER',
    fullNameAr: p.displayName || account.displayName,
    fullNameEn: p.displayName || account.displayName,
    phone: p.phone || account.phone || '',
    email: account.email || existing?.email || '',
    providerType: p.providerType,
    activityType: p.activityType,
    primaryCategoryId: p.primaryCategoryId,
    secondaryCategoryIds: p.secondaryCategoryIds,
    workRegionIds: p.workRegionIds.length > 0 ? p.workRegionIds : ['reg_maadi'],
    baseLocation: coords,
    geohash5: geo.geohash5,
    geohash6: geo.geohash6,
    baseLocationAddress: p.baseAddress,
    customMatchRadiusMeters: p.customMatchRadiusMeters,
    isAvailable: p.isAvailable,
    kycStatus: p.kycStatus,
    accountStatus: account.accountStatus,
    suspensionReasonVisible: account.suspensionReasonVisible ?? null,
    suspensionNoteInternal: existing?.suspensionNoteInternal ?? null,
    kycRejectionReason: p.kycRejectionReason ?? null,
    kycDelayReason: existing?.kycDelayReason ?? null,
    nationalIdFrontUrl: p.nationalIdFrontUrl,
    nationalIdBackUrl: p.nationalIdBackUrl,
    storefrontPhotoUrl: p.storefrontPhotoUrl ?? null,
    reviewRound: p.reviewRound,
    reviewVersion: p.reviewVersion,
    ratingAverage:
      typeof p.ratingAverage === 'number' && Number.isFinite(p.ratingAverage)
        ? Math.max(0, p.ratingAverage)
        : existing?.ratingAverage ?? 0,
    ratingCount:
      typeof p.ratingCount === 'number' && Number.isFinite(p.ratingCount)
        ? Math.max(0, Math.round(p.ratingCount))
        : existing?.ratingCount ?? 0,
    completedMatchesCount:
      typeof p.completedMatchesCount === 'number' && Number.isFinite(p.completedMatchesCount)
        ? Math.max(0, Math.round(p.completedMatchesCount))
        : existing?.completedMatchesCount ?? 0,
    createdAt: account.createdAt,
  };
}

export function upsertSignedInUserInState(
  prev: MarketplaceState,
  authInfo: {
    uid: string;
    email: string;
    displayName: string;
  }
): MarketplaceState {
  const existingCust = prev.customers.find((c) => c.id === authInfo.uid) ?? null;
  const nextCust = buildCustomerProfileFromAuth({
    uid: authInfo.uid,
    email: authInfo.email,
    displayName: authInfo.displayName,
    existing: existingCust,
  });

  return {
    ...prev,
    customers: [nextCust, ...prev.customers.filter((c) => c.id !== authInfo.uid)],
  };
}

export function applyCloudAccountProfileIntoMarketplace(
  prev: MarketplaceState,
  account: ClientCloudAccountProfile
): MarketplaceState {
  const uid = account.uid;
  const existingCust = prev.customers.find((c) => c.id === uid) ?? null;
  const existingProv = prev.providers.find((p) => p.id === uid) ?? null;

  const nextCust = buildCustomerProfileFromAuth({
    uid,
    email: account.email,
    displayName: account.displayName,
    phone: account.phone,
    regionId: account.regionId,
    defaultAddress: account.defaultAddress ?? null,
    accountStatus: account.accountStatus,
    suspensionReasonVisible: account.suspensionReasonVisible,
    profileReviewStatus: account.profileReviewStatus,
    reviewRound: account.reviewRound,
    reviewVersion: account.reviewVersion,
    createdAt: account.createdAt,
    preferServerDisplayName: Boolean(account.displayName && account.displayName.trim()),
    existing: existingCust,
  });

  const nextProv = buildProviderProfileFromCloud(account, existingProv);

  const nextCustomers = [nextCust, ...prev.customers.filter((c) => c.id !== uid)];
  const nextProviders = nextProv
    ? [nextProv, ...prev.providers.filter((p) => p.id !== uid)]
    : prev.providers.filter((p) => p.id !== uid);

  return {
    ...prev,
    customers: nextCustomers,
    providers: nextProviders,
  };
}

export function mergeCloudAccountStateIntoMarketplace(
  prev: MarketplaceState,
  cloud: ClientCloudAccountState
): MarketplaceState {
  const { account } = cloud;
  const uid = account.uid;
  const existingCust = prev.customers.find((c) => c.id === uid) ?? null;
  const existingProv = prev.providers.find((p) => p.id === uid) ?? null;

  const nextCust = buildCustomerProfileFromAuth({
    uid,
    email: account.email,
    displayName: account.displayName,
    phone: account.phone,
    regionId: account.regionId,
    defaultAddress: account.defaultAddress ?? null,
    accountStatus: account.accountStatus,
    suspensionReasonVisible: account.suspensionReasonVisible,
    profileReviewStatus: account.profileReviewStatus,
    reviewRound: account.reviewRound,
    reviewVersion: account.reviewVersion,
    createdAt: account.createdAt,
    preferServerDisplayName: Boolean(account.displayName && account.displayName.trim()),
    existing: existingCust,
  });

  const nextProv = buildProviderProfileFromCloud(account, existingProv);

  const nextCustomers = [nextCust, ...prev.customers.filter((c) => c.id !== uid)];
  const nextProviders = nextProv
    ? [nextProv, ...prev.providers.filter((p) => p.id !== uid)]
    : prev.providers.filter((p) => p.id !== uid);

  // Merge authoritative ledgers for this uid (replace stale entries for uid cleanly)
  const serverLedgers: WalletLedgerEntry[] = cloud.ledgers.map((l) => ({
    id: l.id,
    userId: uid,
    entryType: l.entryType,
    amountEgp: l.amountEgp,
    referenceId: null,
    idempotencyKey: l.idempotencyKey ?? null,
    noteAr: l.noteAr,
    noteEn: l.noteEn,
    createdAt: l.createdAt,
  }));
  const nextLedgers = [
    ...serverLedgers,
    ...prev.ledgers.filter((l) => l.userId !== uid),
  ];

  // Merge authoritative reservations for this uid
  const serverReservations: CustomerReservation[] = cloud.reservations.map((r) => ({
    id: r.id,
    jobId: typeof r.jobId === 'string' ? r.jobId : r.id,
    customerId: uid,
    grossFeeEgp: Number(r.grossFeeEgp ?? 0),
    promotionCoverageEgp: Number(r.promotionCoverageEgp ?? 0),
    promotionCreditId:
      typeof r.promotionCreditId === 'string' ? r.promotionCreditId : null,
    reservedAmountEgp: Number(r.reservedAmountEgp ?? 0),
    status:
      r.status === 'CONSUMED' || r.status === 'RELEASED'
        ? r.status
        : 'ACTIVE',
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : account.createdAt,
    resolvedAt: typeof r.resolvedAt === 'string' ? r.resolvedAt : null,
  }));
  const nextReservations = [
    ...serverReservations,
    ...prev.reservations.filter((r) => r.customerId !== uid),
  ];

  // Merge authoritative jobs for this uid
  const serverJobs: JobRequest[] = cloud.jobs.map((j) => {
    const lat = typeof j.lat === 'number' ? j.lat : 29.9602;
    const lng = typeof j.lng === 'number' ? j.lng : 31.2569;
    const geo = computeGeoFields({ lat, lng });
    const status: JobStatus =
      j.status === 'MATCHED' || j.status === 'EXPIRED' || j.status === 'DRAFT'
        ? j.status
        : 'OPEN';
    const createdAt = typeof j.createdAt === 'string' ? j.createdAt : account.createdAt;
    const expiresAt = typeof j.expiresAt === 'string' ? j.expiresAt : account.createdAt;
    return {
      id: j.id,
      customerId: typeof j.customerId === 'string' ? j.customerId : uid,
      craftId: typeof j.craftId === 'string' ? j.craftId : 'cat_plumbing',
      activityType:
        j.activityType === 'PRODUCTS_AND_GOODS' ? 'PRODUCTS_AND_GOODS' : 'SERVICES',
      regionId: typeof j.regionId === 'string' ? j.regionId : 'reg_maadi',
      location: { lat, lng },
      geohash5: typeof j.geohash5 === 'string' ? j.geohash5 : geo.geohash5,
      geohash6: typeof j.geohash6 === 'string' ? j.geohash6 : geo.geohash6,
      addressDetails: typeof j.addressDetails === 'string' ? j.addressDetails : '',
      title: typeof j.title === 'string' ? j.title : '',
      description: typeof j.description === 'string' ? j.description : '',
      budgetText: typeof j.budgetText === 'string' ? j.budgetText : '',
      deliveryFeeEgp:
        typeof j.deliveryFeeEgp === 'number' && Number.isFinite(j.deliveryFeeEgp)
          ? j.deliveryFeeEgp
          : null,
      purchaseCashTier: isValidPurchaseCashTier(j.purchaseCashTier)
        ? j.purchaseCashTier
        : null,
      approximateDistanceMeters:
        typeof j.approximateDistanceMeters === 'number' &&
        Number.isFinite(j.approximateDistanceMeters)
          ? j.approximateDistanceMeters
          : null,
      status,
      expiredReason: typeof j.expiredReason === 'string' ? j.expiredReason : null,
      eligibleProviderCountAtPublish: Number(j.eligibleProviderCountAtPublish ?? 0),
      snapshot: {
        jobId: j.id,
        currency: 'EGP',
        customerGrossFeeEgp: Number(j.customerGrossFee ?? 20),
        providerGrossFeeEgp: Number(j.providerGrossFee ?? 20),
        customerResolverScope: 'GENERAL_DEFAULT',
        providerResolverScope: 'GENERAL_DEFAULT',
        openWindowMinutes: Number(j.openWindowMinutes ?? 15),
        openWindowSource: 'GLOBAL_DEFAULT',
        capturedAt: createdAt,
      },
      publishedAt: createdAt,
      expiresAt,
      createdAt,
      updatedAt: typeof j.updatedAt === 'string' ? j.updatedAt : createdAt,
    };
  });
  const serverJobIdSet = new Set(serverJobs.map((j) => j.id));
  const nextJobs = [
    ...serverJobs,
    ...prev.jobs.filter((j) => j.customerId !== uid && !serverJobIdSet.has(j.id)),
  ];

  // Merge authoritative matches involving uid
  const serverMatches: MatchRecord[] = cloud.matches.map((m) => {
    const createdAt = typeof m.createdAt === 'string' ? m.createdAt : account.createdAt;
    const customerGrossRaw = Number(m.customerGrossFee ?? m.customerFee ?? 0);
    const providerGrossRaw = Number(m.providerGrossFee ?? m.providerFee ?? 0);
    const customerGrossFeeEgp = Number.isFinite(customerGrossRaw) ? Math.max(0, customerGrossRaw) : 0;
    const providerGrossFeeEgp = Number.isFinite(providerGrossRaw) ? Math.max(0, providerGrossRaw) : 0;

    const customerCoverageRaw = Number(m.customerCoverage ?? m.customerPromoCoverage ?? 0);
    const providerCoverageRaw = Number(m.providerCoverage ?? m.providerPromoCoverage ?? 0);
    const customerPromotionCoverageEgp = Number.isFinite(customerCoverageRaw)
      ? Math.max(0, customerCoverageRaw)
      : 0;
    const providerPromotionCoverageEgp = Number.isFinite(providerCoverageRaw)
      ? Math.max(0, providerCoverageRaw)
      : 0;

    const customerNetRaw =
      m.customerNetFee !== undefined && m.customerNetFee !== null
        ? Number(m.customerNetFee)
        : Math.max(0, customerGrossFeeEgp - customerPromotionCoverageEgp);
    const providerNetRaw =
      m.providerNetFee !== undefined && m.providerNetFee !== null
        ? Number(m.providerNetFee)
        : Math.max(0, providerGrossFeeEgp - providerPromotionCoverageEgp);
    const customerNetPaidEgp = Number.isFinite(customerNetRaw)
      ? Math.max(0, customerNetRaw)
      : Math.max(0, customerGrossFeeEgp - customerPromotionCoverageEgp);
    const providerNetPaidEgp = Number.isFinite(providerNetRaw)
      ? Math.max(0, providerNetRaw)
      : Math.max(0, providerGrossFeeEgp - providerPromotionCoverageEgp);

    const hoursRaw = Number(m.communicationWindowHours);
    const commHours =
      Number.isFinite(hoursRaw) && hoursRaw >= 1 && hoursRaw <= 720
        ? Math.round(hoursRaw)
        : cloud.marketplaceConfig?.settings.communicationWindowHours ?? 24;
    const explicitExpires =
      typeof m.communicationExpiresAt === 'string' ? m.communicationExpiresAt : '';
    const createdMs = Date.parse(createdAt);
    const explicitMs = explicitExpires ? Date.parse(explicitExpires) : NaN;
    const communicationWindowUntil =
      explicitExpires &&
      Number.isFinite(explicitMs) &&
      (!Number.isFinite(createdMs) || explicitMs > createdMs)
        ? explicitExpires
        : new Date(
            (Number.isFinite(createdMs) ? createdMs : Date.now()) + commHours * 3_600_000
          ).toISOString();

    return {
      id: m.id,
      jobId: typeof m.jobId === 'string' ? m.jobId : m.id,
      customerId: typeof m.customerId === 'string' ? m.customerId : '',
      providerId: typeof m.providerId === 'string' ? m.providerId : '',
      craftId: typeof m.craftId === 'string' ? m.craftId : 'cat_plumbing',
      activityType:
        m.activityType === 'PRODUCTS_AND_GOODS' ? 'PRODUCTS_AND_GOODS' : 'SERVICES',
      customerGrossFeeEgp,
      customerPromotionCoverageEgp,
      customerNetPaidEgp,
      providerGrossFeeEgp,
      providerPromotionCoverageEgp,
      providerNetPaidEgp,
      customerPhoneRevealed:
        typeof m.customerPhoneRevealed === 'string' ? m.customerPhoneRevealed : '',
      providerPhoneRevealed:
        typeof m.providerPhoneRevealed === 'string' ? m.providerPhoneRevealed : '',
      customerDisplayName:
        typeof m.customerDisplayName === 'string' ? m.customerDisplayName : undefined,
      providerDisplayName:
        typeof m.providerDisplayName === 'string' ? m.providerDisplayName : undefined,
      jobTitle: typeof m.jobTitle === 'string' ? m.jobTitle : undefined,
      communicationWindowUntil,
      createdAt,
    };
  });
  const serverMatchIdSet = new Set(serverMatches.map((m) => m.id));
  const nextMatches = [
    ...serverMatches,
    ...prev.matches.filter(
      (m) =>
        m.customerId !== uid &&
        m.providerId !== uid &&
        !serverMatchIdSet.has(m.id)
    ),
  ];

  // Merge hydrated chat messages for cloud matches without dropping unrelated local demo messages
  const cloudMessages: MatchChatMessage[] = (cloud.chatMessages ?? []).map((msg) => ({
    id: msg.id,
    matchId: typeof msg.matchId === 'string' ? msg.matchId : '',
    senderId: typeof msg.senderId === 'string' ? msg.senderId : '',
    senderRole: msg.senderRole === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER',
    body: typeof msg.body === 'string' ? msg.body : '',
    createdAt: typeof msg.createdAt === 'string' ? msg.createdAt : account.createdAt,
  }));
  const cloudMsgById = new Map<string, MatchChatMessage>(cloudMessages.map((m) => [m.id, m]));
  for (const localMsg of prev.chatMessages) {
    if (!cloudMsgById.has(localMsg.id)) {
      cloudMsgById.set(localMsg.id, localMsg);
    }
  }
  const nextChatMessages = Array.from(cloudMsgById.values()).sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt)
  );

  // Merge Temporary Free-Match Gift Credits (ACTIVE, USED, EXPIRED history — ZERO coupon codes)
  const serverPromos: PromotionCredit[] = cloud.promotions
    .filter((p) => !p.discountType || p.discountType === 'FREE_MATCH')
    .map((p) => ({
      id: p.id,
      userId: uid,
      targetRole: p.targetRole === 'PROVIDER' ? 'PROVIDER' : 'CUSTOMER',
      discountType: 'FREE_MATCH',
      titleAr:
        typeof p.titleAr === 'string' && p.titleAr
          ? p.titleAr
          : 'هدية مطابقة مجانية مؤقتة',
      titleEn:
        typeof p.titleEn === 'string' && p.titleEn
          ? p.titleEn
          : 'Temporary Free-Match Gift Credit',
      note: typeof p.note === 'string' ? p.note : null,
      grantGroupId: typeof p.grantGroupId === 'string' ? p.grantGroupId : null,
      status: p.status === 'USED' || p.status === 'EXPIRED' ? p.status : 'ACTIVE',
      validFrom:
        typeof p.validFrom === 'string'
          ? p.validFrom
          : typeof p.createdAt === 'string'
            ? p.createdAt
            : account.createdAt,
      expiresAt: typeof p.validTo === 'string' ? p.validTo : account.createdAt,
      usedAt: typeof p.usedAt === 'string' ? p.usedAt : null,
      matchId:
        typeof p.usedOnMatchId === 'string'
          ? p.usedOnMatchId
          : typeof p.matchId === 'string'
            ? p.matchId
            : null,
      earmarkedJobId: typeof p.earmarkedJobId === 'string' ? p.earmarkedJobId : null,
      createdAt: typeof p.createdAt === 'string' ? p.createdAt : account.createdAt,
    }));
  const nextPromos = [
    ...serverPromos,
    ...prev.promotionCredits.filter((c) => c.userId !== uid),
  ];

  // Merge provider category requests, reclassification requests, service listings, and reviews
  const nextCategoryRequests = Array.isArray(cloud.categoryRequests)
    ? [
        ...cloud.categoryRequests,
        ...prev.categoryRequests.filter((r) => r.providerId !== uid),
      ]
    : prev.categoryRequests;

  const nextReclassifications = Array.isArray(cloud.reclassificationRequests)
    ? [
        ...cloud.reclassificationRequests,
        ...prev.reclassificationRequests.filter((r) => r.providerId !== uid),
      ]
    : prev.reclassificationRequests;

  const nextServices = Array.isArray(cloud.providerServices)
    ? [
        ...cloud.providerServices,
        ...prev.providerServices.filter((s) => s.providerId !== uid),
      ]
    : prev.providerServices;

  const serverReviews: MatchReview[] = Array.isArray(cloud.reviews)
    ? cloud.reviews.map((r) => ({
        id: r.id,
        matchId: typeof r.matchId === 'string' ? r.matchId : r.id,
        jobId: typeof r.jobId === 'string' ? r.jobId : r.id,
        customerId: typeof r.customerId === 'string' ? r.customerId : '',
        providerId: typeof r.providerId === 'string' ? r.providerId : '',
        rating: Number(r.rating ?? 5),
        comment: typeof r.comment === 'string' ? r.comment : '',
        isHidden: Boolean(r.isHidden),
        moderationNote: typeof r.moderationNote === 'string' ? r.moderationNote : null,
        createdAt: typeof r.createdAt === 'string' ? r.createdAt : account.createdAt,
      }))
    : [];
  const serverReviewIds = new Set(serverReviews.map((r) => r.id));
  const nextReviews =
    serverReviews.length > 0
      ? [
          ...serverReviews,
          ...prev.reviews.filter((r) => !serverReviewIds.has(r.id)),
        ]
      : prev.reviews;

  const nextKycTasks = Array.isArray(cloud.kycTasks)
    ? [
        ...cloud.kycTasks,
        ...prev.kycTasks.filter((t) => t.providerId !== uid),
      ]
    : prev.kycTasks;

  const baseState = cloud.marketplaceConfig
    ? applyPublicMarketplaceConfigIntoMarketplace(prev, cloud.marketplaceConfig)
    : prev;

  return {
    ...baseState,
    customers: nextCustomers,
    providers: nextProviders,
    ledgers: nextLedgers,
    reservations: nextReservations,
    jobs: nextJobs,
    matches: nextMatches,
    chatMessages: nextChatMessages,
    promotionCredits: nextPromos,
    categoryRequests: nextCategoryRequests,
    reclassificationRequests: nextReclassifications,
    providerServices: nextServices,
    reviews: nextReviews,
    kycTasks: nextKycTasks,
  };
}
