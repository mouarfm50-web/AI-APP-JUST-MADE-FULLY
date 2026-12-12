import { selectBestPromotionCredit } from './fees';
import type {
  ActivityType,
  CustomerReservation,
  GeoPoint,
  JobActivityType,
  JobRequest,
  PromotionCredit,
  ProviderProfile,
  WalletLedgerEntry,
  WalletSummary,
} from './types';

const EARTH_RADIUS_METERS = 6_371_000;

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

export function computeWalletSummary(params: {
  userId: string;
  ledgers: WalletLedgerEntry[];
  reservations: CustomerReservation[];
  promotionCredits: PromotionCredit[];
  nowIso: string;
}): WalletSummary {
  const { userId, ledgers, reservations, promotionCredits, nowIso } = params;
  const bookBalanceEgp = ledgers
    .filter((l) => l.userId === userId)
    .reduce((sum, entry) => sum + entry.amountEgp, 0);

  const activeReservations = reservations.filter(
    (r) => r.customerId === userId && r.status === 'ACTIVE'
  );
  const reservedBalanceEgp = activeReservations.reduce(
    (sum, r) => sum + r.reservedAmountEgp,
    0
  );

  const nowMs = Date.parse(nowIso);
  const activePromotionCreditsCount = promotionCredits.filter(
    (c) =>
      c.userId === userId &&
      c.status === 'ACTIVE' &&
      Date.parse(c.expiresAt) > nowMs
  ).length;

  return {
    bookBalanceEgp: Math.round(bookBalanceEgp * 100) / 100,
    reservedBalanceEgp: Math.round(reservedBalanceEgp * 100) / 100,
    availableBalanceEgp: Math.max(0, Math.round((bookBalanceEgp - reservedBalanceEgp) * 100) / 100),
    activeReservationsCount: activeReservations.length,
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
 * Evaluates canonical provider eligibility for a job card:
 * - ACTIVE account (not suspended)
 * - KYC APPROVED
 * - isAvailable == true
 * - Approved primary or secondary category matches job.craftId
 * - Activity compatibility (provider.activityType covers job.activityType)
 * - Work area includes job.regionId
 * - Distance <= provider.customMatchRadiusMeters (clamped 300..5000m)
 * - Financial eligibility: available_balance + best-fit provider credit >= providerGrossFee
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
  } = params;

  const eligible: EligibleProviderMatch[] = [];

  for (const provider of providers) {
    if (provider.accountStatus !== 'ACTIVE') continue;
    if (provider.kycStatus !== 'APPROVED') continue;
    if (!provider.isAvailable) continue;

    const approvedCategories = [provider.primaryCategoryId, ...provider.secondaryCategoryIds];
    if (!approvedCategories.includes(job.craftId)) continue;

    if (!isActivityCompatible(provider.activityType, job.activityType)) continue;
    if (!provider.workRegionIds.includes(job.regionId)) continue;

    const distanceMeters = calculateDistanceMeters(provider.baseLocation, job.location);
    const radiusMeters = Math.max(300, Math.min(5000, provider.customMatchRadiusMeters));
    if (distanceMeters > radiusMeters) continue;

    const wallet = computeWalletSummary({
      userId: provider.id,
      ledgers,
      reservations,
      promotionCredits,
      nowIso,
    });

    const promo = selectBestPromotionCredit({
      credits: promotionCredits,
      userId: provider.id,
      side: 'PROVIDER',
      grossFeeEgp: providerGrossFeeEgp,
      nowIso,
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

  eligible.sort((a, b) => a.distanceMeters - b.distanceMeters);
  return eligible.slice(0, Math.max(1, broadcastFanoutLimit));
}
