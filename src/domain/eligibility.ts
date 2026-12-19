import { selectBestPromotionCredit } from './fees.ts';
import {
  queryGeoSpatialJobIndex,
  queryGeoSpatialProviderIndex,
  type GeoSpatialJobIndex,
  type GeoSpatialProviderIndex,
} from './geohash.ts';
import type {
  ActivityType,
  CustomerReservation,
  GeoPoint,
  JobActivityType,
  JobRequest,
  PromotionCredit,
  ProviderProfile,
  WalkingDeliverySettings,
  WalletLedgerEntry,
  WalletSummary,
} from './types.ts';
import {
  isWalkingDeliveryCategory,
  roundDistanceToNearest50m,
} from './walkingDelivery.ts';

const EARTH_RADIUS_METERS = 6_371_000;
const MAX_MATCH_RADIUS_METERS = 5000;
// Conservative WGS84 bounding-box margin for 5 km (covers latitudes up to ~60 deg without false negatives)
const BOUNDING_BOX_LAT_DEG = 0.055;
const BOUNDING_BOX_LNG_DEG = 0.09;

/**
 * Pure Haversine geodesic distance in meters between two WGS84 coordinates.
 */
export function calculateDistanceMeters(a: GeoPoint, b: GeoPoint): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
  return Math.round(EARTH_RADIUS_METERS * c);
}

/**
 * Rounds raw distance into privacy-preserving 500m display buckets (e.g. 500m, 1000m, 1500m)
 * for broadcast job cards prior to match acceptance.
 */
export function formatDistanceBucketMeters(distanceMeters: number): number {
  if (distanceMeters <= 500) return 500;
  return Math.ceil(distanceMeters / 500) * 500;
}

export function isActivityCompatible(
  providerActivity: ActivityType,
  jobActivity: JobActivityType
): boolean {
  if (providerActivity === 'BOTH') return true;
  return providerActivity === jobActivity;
}

/**
 * Single-pass O(L + R + C) financial index keyed by userId.
 * Eliminates O(P * (L + R + C)) quadratic scans during matching, broadcasts, and UI feeds.
 */
export interface FinancialIndex {
  bookByUser: Map<string, number>;
  reservedByUser: Map<string, number>;
  activeResCountByUser: Map<string, number>;
  activeCreditsByUser: Map<string, PromotionCredit[]>;
  nowMs: number;
}

export function buildFinancialIndex(params: {
  ledgers: WalletLedgerEntry[];
  reservations: CustomerReservation[];
  promotionCredits: PromotionCredit[];
  nowIso: string;
  targetUserIds?: Set<string>;
}): FinancialIndex {
  const { ledgers, reservations, promotionCredits, nowIso, targetUserIds } = params;
  const nowMs = Date.parse(nowIso);
  const bookByUser = new Map<string, number>();
  const reservedByUser = new Map<string, number>();
  const activeResCountByUser = new Map<string, number>();
  const activeCreditsByUser = new Map<string, PromotionCredit[]>();

  for (let i = 0; i < ledgers.length; i += 1) {
    const l = ledgers[i];
    if (targetUserIds && !targetUserIds.has(l.userId)) continue;
    bookByUser.set(l.userId, (bookByUser.get(l.userId) ?? 0) + l.amountEgp);
  }

  for (let i = 0; i < reservations.length; i += 1) {
    const r = reservations[i];
    if (r.status !== 'ACTIVE') continue;
    if (targetUserIds && !targetUserIds.has(r.customerId)) continue;
    reservedByUser.set(r.customerId, (reservedByUser.get(r.customerId) ?? 0) + r.reservedAmountEgp);
    activeResCountByUser.set(r.customerId, (activeResCountByUser.get(r.customerId) ?? 0) + 1);
  }

  for (let i = 0; i < promotionCredits.length; i += 1) {
    const c = promotionCredits[i];
    if (c.status !== 'ACTIVE' || c.discountType !== 'FREE_MATCH') continue;
    if (targetUserIds && !targetUserIds.has(c.userId)) continue;
    if (c.validFrom && !(Date.parse(c.validFrom) <= nowMs)) continue;
    if (!(Date.parse(c.expiresAt) > nowMs)) continue;
    const list = activeCreditsByUser.get(c.userId);
    if (list) {
      list.push(c);
    } else {
      activeCreditsByUser.set(c.userId, [c]);
    }
  }

  return {
    bookByUser,
    reservedByUser,
    activeResCountByUser,
    activeCreditsByUser,
    nowMs,
  };
}

export function computeWalletSummary(params: {
  userId: string;
  ledgers: WalletLedgerEntry[];
  reservations: CustomerReservation[];
  promotionCredits: PromotionCredit[];
  nowIso: string;
  financialIndex?: FinancialIndex;
}): WalletSummary {
  const { userId, ledgers, reservations, promotionCredits, nowIso, financialIndex } = params;

  if (financialIndex) {
    const bookBalanceEgp = financialIndex.bookByUser.get(userId) ?? 0;
    const reservedBalanceEgp = financialIndex.reservedByUser.get(userId) ?? 0;
    const activeReservationsCount = financialIndex.activeResCountByUser.get(userId) ?? 0;
    const activePromotionCreditsCount = financialIndex.activeCreditsByUser.get(userId)?.length ?? 0;

    return {
      bookBalanceEgp: Math.round(bookBalanceEgp * 100) / 100,
      reservedBalanceEgp: Math.round(reservedBalanceEgp * 100) / 100,
      availableBalanceEgp: Math.max(0, Math.round((bookBalanceEgp - reservedBalanceEgp) * 100) / 100),
      activeReservationsCount,
      activePromotionCreditsCount,
    };
  }

  let bookBalanceEgp = 0;
  for (let i = 0; i < ledgers.length; i += 1) {
    if (ledgers[i].userId === userId) {
      bookBalanceEgp += ledgers[i].amountEgp;
    }
  }

  let reservedBalanceEgp = 0;
  let activeReservationsCount = 0;
  for (let i = 0; i < reservations.length; i += 1) {
    const r = reservations[i];
    if (r.customerId === userId && r.status === 'ACTIVE') {
      reservedBalanceEgp += r.reservedAmountEgp;
      activeReservationsCount += 1;
    }
  }

  const nowMs = Date.parse(nowIso);
  let activePromotionCreditsCount = 0;
  for (let i = 0; i < promotionCredits.length; i += 1) {
    const c = promotionCredits[i];
    if (
      c.userId === userId &&
      c.status === 'ACTIVE' &&
      c.discountType === 'FREE_MATCH' &&
      (!c.validFrom || Date.parse(c.validFrom) <= nowMs) &&
      Date.parse(c.expiresAt) > nowMs
    ) {
      activePromotionCreditsCount += 1;
    }
  }

  return {
    bookBalanceEgp: Math.round(bookBalanceEgp * 100) / 100,
    reservedBalanceEgp: Math.round(reservedBalanceEgp * 100) / 100,
    availableBalanceEgp: Math.max(0, Math.round((bookBalanceEgp - reservedBalanceEgp) * 100) / 100),
    activeReservationsCount,
    activePromotionCreditsCount,
  };
}

export interface EligibleProviderMatch {
  provider: ProviderProfile;
  distanceMeters: number;
  distanceBucketMeters: number;
  grossFeeEgp: number;
  promotionCoverageEgp: number;
  netFeeEgp: number;
  promotionCreditId: string | null;
}

/**
 * Evaluates canonical provider eligibility for a job card in O(P + L + R + C)
 * using two-stage filtering:
 *   Stage 1: Cheap status/category/activity/region/bounding-box/Haversine filters
 *   Stage 2: Single-pass financial index over geo-eligible providers ONLY (0 scans if none qualify)
 * Returned sorted nearest-first, capped at broadcastFanoutLimit.
 */
export function findEligibleProvidersForJob(params: {
  job: Pick<JobRequest, 'craftId' | 'activityType' | 'regionId' | 'location'>;
  providerGrossFeeEgp: number;
  providers: ProviderProfile[];
  ledgers: WalletLedgerEntry[];
  reservations: CustomerReservation[];
  promotionCredits: PromotionCredit[];
  broadcastFanoutLimit: number;
  nowIso: string;
  financialIndex?: FinancialIndex;
  geoProviderIndex?: GeoSpatialProviderIndex;
  walkingDeliverySettings?: WalkingDeliverySettings | null;
}): EligibleProviderMatch[] {
  const {
    job,
    providerGrossFeeEgp,
    providers,
    ledgers,
    reservations,
    promotionCredits,
    broadcastFanoutLimit,
    nowIso,
    financialIndex,
    geoProviderIndex,
    walkingDeliverySettings,
  } = params;
  const isWalkingJob = isWalkingDeliveryCategory(job.craftId);
  const walkingMaxRadius =
    isWalkingJob && walkingDeliverySettings ? walkingDeliverySettings.maxRadiusMeters : MAX_MATCH_RADIUS_METERS;

  const candidatePool = geoProviderIndex
    ? queryGeoSpatialProviderIndex(geoProviderIndex, job.location, MAX_MATCH_RADIUS_METERS)
    : providers;

  const geoCandidates: Array<{ provider: ProviderProfile; distanceMeters: number }> = [];
  const candidateIds = new Set<string>();

  for (let i = 0; i < candidatePool.length; i += 1) {
    const provider = candidatePool[i];
    if (provider.accountStatus !== 'ACTIVE') continue;
    if (provider.kycStatus !== 'APPROVED') continue;
    if (!provider.isAvailable) continue;

    if (
      provider.primaryCategoryId !== job.craftId &&
      !provider.secondaryCategoryIds.includes(job.craftId)
    ) {
      continue;
    }

    if (!isActivityCompatible(provider.activityType, job.activityType)) continue;
    if (!isWalkingJob && !provider.workRegionIds.includes(job.regionId)) continue;

    // Fast lat/lng bounding box pre-reject before trig Haversine
    if (
      Math.abs(provider.baseLocation.lat - job.location.lat) > BOUNDING_BOX_LAT_DEG ||
      Math.abs(provider.baseLocation.lng - job.location.lng) > BOUNDING_BOX_LNG_DEG
    ) {
      continue;
    }

    const distanceMeters = calculateDistanceMeters(provider.baseLocation, job.location);
    const radiusMeters = Math.min(
      walkingMaxRadius,
      Math.max(300, Math.min(MAX_MATCH_RADIUS_METERS, provider.customMatchRadiusMeters))
    );
    if (distanceMeters > radiusMeters) continue;

    geoCandidates.push({ provider, distanceMeters });
    candidateIds.add(provider.id);
  }

  if (geoCandidates.length === 0) {
    return [];
  }

  const index =
    financialIndex ??
    buildFinancialIndex({
      ledgers,
      reservations,
      promotionCredits,
      nowIso,
      targetUserIds: candidateIds,
    });

  const eligible: EligibleProviderMatch[] = [];

  for (let i = 0; i < geoCandidates.length; i += 1) {
    const { provider, distanceMeters } = geoCandidates[i];
    const wallet = computeWalletSummary({
      userId: provider.id,
      ledgers,
      reservations,
      promotionCredits,
      nowIso,
      financialIndex: index,
    });

    const userCredits = index.activeCreditsByUser.get(provider.id) ?? [];
    const promo = selectBestPromotionCredit({
      credits: promotionCredits,
      userId: provider.id,
      side: 'PROVIDER',
      grossFeeEgp: providerGrossFeeEgp,
      nowIso,
      userCredits,
      nowMs: index.nowMs,
    });

    if (wallet.availableBalanceEgp < promo.netDueEgp) continue;

    eligible.push({
      provider,
      distanceMeters,
      distanceBucketMeters: formatDistanceBucketMeters(distanceMeters),
      grossFeeEgp: providerGrossFeeEgp,
      promotionCoverageEgp: promo.coverageEgp,
      netFeeEgp: promo.netDueEgp,
      promotionCreditId: promo.credit ? promo.credit.id : null,
    });
  }

  eligible.sort((a, b) =>
    a.distanceMeters !== b.distanceMeters
      ? a.distanceMeters - b.distanceMeters
      : a.provider.id.localeCompare(b.provider.id)
  );
  return eligible.slice(0, Math.max(1, broadcastFanoutLimit));
}

export interface EligibleJobFeedItem {
  job: JobRequest;
  distanceBucketMeters: number;
  approximateDistanceMeters: number;
  grossFeeEgp: number;
  promotionCoverageEgp: number;
  netFeeEgp: number;
}

/**
 * Single-pass O(J + L + R + C) provider feed resolver replacing per-job
 * findEligibleProvidersForJob calls in ProviderWorkspace.
 */
export function findEligibleJobsForProvider(params: {
  provider: ProviderProfile;
  jobs: JobRequest[];
  ledgers: WalletLedgerEntry[];
  reservations: CustomerReservation[];
  promotionCredits: PromotionCredit[];
  nowIso: string;
  nowMs?: number;
  walletSummary?: WalletSummary;
  geoJobIndex?: GeoSpatialJobIndex;
  liveLocation?: GeoPoint | null;
  walkingDeliverySettings?: WalkingDeliverySettings | null;
}): EligibleJobFeedItem[] {
  const {
    provider,
    jobs,
    ledgers,
    reservations,
    promotionCredits,
    nowIso,
    geoJobIndex,
    liveLocation,
    walkingDeliverySettings,
  } = params;
  if (
    provider.accountStatus !== 'ACTIVE' ||
    provider.kycStatus !== 'APPROVED' ||
    !provider.isAvailable
  ) {
    return [];
  }

  const nowMs = params.nowMs ?? Date.parse(nowIso);
  const wallet =
    params.walletSummary ??
    computeWalletSummary({
      userId: provider.id,
      ledgers,
      reservations,
      promotionCredits,
      nowIso,
    });

  const approvedCats = new Set([provider.primaryCategoryId, ...provider.secondaryCategoryIds]);
  const workRegions = new Set(provider.workRegionIds);
  const radiusMeters = Math.max(300, Math.min(MAX_MATCH_RADIUS_METERS, provider.customMatchRadiusMeters));
  const originLocation = liveLocation ?? provider.baseLocation;

  let candidateJobs = geoJobIndex
    ? queryGeoSpatialJobIndex(geoJobIndex, originLocation, radiusMeters)
    : jobs;

  // Include server-filtered privacy-redacted open jobs (their exact lat/lng/geohash were stripped
  // before matching; server already verified geodesic proximity).
  if (geoJobIndex) {
    const indexedIds = new Set(candidateJobs.map((j) => j.id));
    const redactedExtras = jobs.filter(
      (j) => j.status === 'OPEN' && j.coordinatesRedacted === true && !indexedIds.has(j.id)
    );
    if (redactedExtras.length > 0) {
      candidateJobs = [...candidateJobs, ...redactedExtras];
    }
  }

  const providerActiveCredits = promotionCredits.filter(
    (c) =>
      c.userId === provider.id &&
      c.status === 'ACTIVE' &&
      c.discountType === 'FREE_MATCH' &&
      c.targetRole === 'PROVIDER' &&
      (!c.validFrom || Date.parse(c.validFrom) <= nowMs) &&
      Date.parse(c.expiresAt) > nowMs
  );

  const feePromoCache = new Map<
    number,
    { coverageEgp: number; netDueEgp: number }
  >();

  const items: EligibleJobFeedItem[] = [];

  for (let i = 0; i < candidateJobs.length; i += 1) {
    const job = candidateJobs[i];
    if (job.status !== 'OPEN' || !job.snapshot) continue;
    if (job.expiresAt && !(Date.parse(job.expiresAt) > nowMs)) continue;
    if (!approvedCats.has(job.craftId)) continue;
    if (!isActivityCompatible(provider.activityType, job.activityType)) continue;
    const isWalkingJob = isWalkingDeliveryCategory(job.craftId);
    if (!isWalkingJob && !workRegions.has(job.regionId)) continue;

    let distanceMeters: number;
    let approximateDistanceMeters: number;
    if (job.coordinatesRedacted) {
      const serverApprox =
        typeof job.approximateDistanceMeters === 'number' &&
        Number.isFinite(job.approximateDistanceMeters)
          ? roundDistanceToNearest50m(job.approximateDistanceMeters)
          : 0;
      distanceMeters = serverApprox;
      approximateDistanceMeters = serverApprox;
    } else {
      if (
        Math.abs(originLocation.lat - job.location.lat) > BOUNDING_BOX_LAT_DEG ||
        Math.abs(originLocation.lng - job.location.lng) > BOUNDING_BOX_LNG_DEG
      ) {
        continue;
      }

      distanceMeters = calculateDistanceMeters(originLocation, job.location);
      const effectiveRadius =
        isWalkingJob && walkingDeliverySettings
          ? Math.min(radiusMeters, walkingDeliverySettings.maxRadiusMeters)
          : radiusMeters;
      if (distanceMeters > effectiveRadius) continue;

      approximateDistanceMeters =
        typeof job.approximateDistanceMeters === 'number' &&
        Number.isFinite(job.approximateDistanceMeters) &&
        !liveLocation
          ? roundDistanceToNearest50m(job.approximateDistanceMeters)
          : roundDistanceToNearest50m(distanceMeters);
    }

    const grossFee = job.snapshot.providerGrossFeeEgp;
    let cachedPromo = feePromoCache.get(grossFee);
    if (!cachedPromo) {
      const promo = selectBestPromotionCredit({
        credits: promotionCredits,
        userId: provider.id,
        side: 'PROVIDER',
        grossFeeEgp: grossFee,
        nowIso,
        userCredits: providerActiveCredits,
        nowMs,
      });
      cachedPromo = { coverageEgp: promo.coverageEgp, netDueEgp: promo.netDueEgp };
      feePromoCache.set(grossFee, cachedPromo);
    }

    if (wallet.availableBalanceEgp < cachedPromo.netDueEgp) continue;

    items.push({
      job,
      distanceBucketMeters: formatDistanceBucketMeters(distanceMeters),
      approximateDistanceMeters,
      grossFeeEgp: grossFee,
      promotionCoverageEgp: cachedPromo.coverageEgp,
      netFeeEgp: cachedPromo.netDueEgp,
    });
  }

  return items;
}
