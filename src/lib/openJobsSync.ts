import { isValidPurchaseCashTier } from '../domain/walkingDelivery';
import { computeGeoFields } from '../domain/geohash';
import type { JobRequest } from '../domain/types';

export interface OpenJobsPollGuardInput {
  isSessionActive: boolean;
  syncSeqAtStart: number;
  currentSyncSeq: number;
  pollSeqAtStart: number;
  currentPollSeq: number;
  ok: boolean;
  jobs: unknown;
}

/**
 * Pure staleness and integrity guard for lightweight `/api/jobs/open` polling.
 * Rejects responses if:
 * - the user session changed or signed out,
 * - a newer full cloud sync (`cloudSyncSeqRef`) began after this poll started,
 * - a newer open-jobs poll superseded this request, or
 * - the server response failed or returned a malformed jobs payload.
 */
export function shouldApplyOpenJobsPollResult(input: OpenJobsPollGuardInput): boolean {
  if (!input.isSessionActive) return false;
  if (input.syncSeqAtStart !== input.currentSyncSeq) return false;
  if (input.pollSeqAtStart !== input.currentPollSeq) return false;
  if (!input.ok || !Array.isArray(input.jobs)) return false;
  return true;
}

/**
 * Normalizes and merges `/api/jobs/open` server payloads into the client job list
 * without disturbing non-OPEN jobs or the current signed-in user's own OPEN jobs.
 */
export function mergeOpenJobsIntoList(
  prevJobs: JobRequest[],
  openServerJobs: Array<Record<string, unknown> & { id: string }>,
  currentUserUid: string,
  nowIso: string = new Date().toISOString()
): JobRequest[] {
  const keptNonOpen = prevJobs.filter(
    (j) => j.status !== 'OPEN' || j.customerId === currentUserUid
  );
  const mergedMap = new Map<string, JobRequest>(keptNonOpen.map((j) => [j.id, j]));

  for (const rawJob of openServerJobs) {
    if (!rawJob || typeof rawJob.id !== 'string' || !rawJob.id.trim()) continue;
    const hasExactCoords =
      typeof rawJob.lat === 'number' &&
      Number.isFinite(rawJob.lat) &&
      typeof rawJob.lng === 'number' &&
      Number.isFinite(rawJob.lng);
    const geo = hasExactCoords
      ? computeGeoFields({ lat: rawJob.lat as number, lng: rawJob.lng as number })
      : null;
    const createdAt = typeof rawJob.createdAt === 'string' ? rawJob.createdAt : nowIso;
    const expiresAt = typeof rawJob.expiresAt === 'string' ? rawJob.expiresAt : createdAt;

    mergedMap.set(rawJob.id, {
      id: rawJob.id,
      customerId: typeof rawJob.customerId === 'string' ? rawJob.customerId : '',
      craftId: typeof rawJob.craftId === 'string' ? rawJob.craftId : 'cat_plumbing',
      activityType:
        rawJob.activityType === 'PRODUCTS_AND_GOODS' ? 'PRODUCTS_AND_GOODS' : 'SERVICES',
      regionId: typeof rawJob.regionId === 'string' ? rawJob.regionId : 'reg_maadi',
      location: hasExactCoords
        ? { lat: rawJob.lat as number, lng: rawJob.lng as number }
        : { lat: 0, lng: 0 },
      geohash5: typeof rawJob.geohash5 === 'string' ? rawJob.geohash5 : geo?.geohash5,
      geohash6: typeof rawJob.geohash6 === 'string' ? rawJob.geohash6 : geo?.geohash6,
      coordinatesRedacted: !hasExactCoords,
      addressDetails: '',
      title: typeof rawJob.title === 'string' ? rawJob.title : '',
      description: typeof rawJob.description === 'string' ? rawJob.description : '',
      budgetText: typeof rawJob.budgetText === 'string' ? rawJob.budgetText : '',
      deliveryFeeEgp:
        typeof rawJob.deliveryFeeEgp === 'number' && Number.isFinite(rawJob.deliveryFeeEgp)
          ? rawJob.deliveryFeeEgp
          : null,
      purchaseCashTier: isValidPurchaseCashTier(rawJob.purchaseCashTier)
        ? rawJob.purchaseCashTier
        : null,
      approximateDistanceMeters:
        typeof rawJob.approximateDistanceMeters === 'number' &&
        Number.isFinite(rawJob.approximateDistanceMeters)
          ? rawJob.approximateDistanceMeters
          : null,
      status: 'OPEN',
      expiredReason: null,
      eligibleProviderCountAtPublish: Number(rawJob.eligibleProviderCountAtPublish ?? 0),
      snapshot: {
        jobId: rawJob.id,
        currency: 'EGP',
        customerGrossFeeEgp: Number(rawJob.customerGrossFee ?? 20),
        providerGrossFeeEgp: Number(rawJob.providerGrossFee ?? 20),
        customerResolverScope: 'GENERAL_DEFAULT',
        providerResolverScope: 'GENERAL_DEFAULT',
        openWindowMinutes: Number(rawJob.openWindowMinutes ?? 15),
        openWindowSource: 'GLOBAL_DEFAULT',
        capturedAt: createdAt,
      },
      publishedAt: createdAt,
      expiresAt,
      createdAt,
      updatedAt: typeof rawJob.updatedAt === 'string' ? rawJob.updatedAt : createdAt,
    });
  }

  return Array.from(mergedMap.values());
}
