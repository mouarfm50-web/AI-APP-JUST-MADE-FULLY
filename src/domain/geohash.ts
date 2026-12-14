import type { GeoPoint, JobRequest, MarketplaceState, ProviderProfile } from './types.ts';

const BASE32_ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';
const BASE32_MAP = new Map<string, number>(
  BASE32_ALPHABET.split('').map((ch, idx) => [ch, idx])
);

const GEOHASH_REGEX_BY_PRECISION: Record<number, RegExp> = {
  5: /^[0-9b-hjkmnp-z]{5}$/,
  6: /^[0-9b-hjkmnp-z]{6}$/,
};

export interface GeohashBounds {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
  centerLat: number;
  centerLng: number;
}

export interface GeoFields {
  geohash5: string;
  geohash6: string;
}

export function isValidCoordinate(point: GeoPoint | null | undefined): point is GeoPoint {
  if (!point) return false;
  return (
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lng) &&
    point.lat >= -90 &&
    point.lat <= 90 &&
    point.lng >= -180 &&
    point.lng <= 180
  );
}

export function isValidGeohash(hash: unknown, precision: 5 | 6): hash is string {
  if (typeof hash !== 'string') return false;
  return GEOHASH_REGEX_BY_PRECISION[precision].test(hash);
}

/**
 * Pure WGS84 Base32 geohash encoder (zero external dependencies).
 * Precision 5 ~= 4.89 km x 4.24 km at 30 deg N (Egypt).
 * Precision 6 ~= 0.61 km x 1.06 km at 30 deg N.
 */
export function encodeGeohash(lat: number, lng: number, precision: number = 5): string {
  const clampedLat = Math.max(-90, Math.min(90, lat));
  const clampedLng = Math.max(-180, Math.min(180, lng));
  const len = Math.max(1, Math.min(12, Math.floor(precision)));

  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let isLngBit = true;
  let bit = 0;
  let ch = 0;
  let hash = '';

  while (hash.length < len) {
    if (isLngBit) {
      const mid = (lngMin + lngMax) / 2;
      if (clampedLng >= mid) {
        ch = (ch << 1) | 1;
        lngMin = mid;
      } else {
        ch = ch << 1;
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (clampedLat >= mid) {
        ch = (ch << 1) | 1;
        latMin = mid;
      } else {
        ch = ch << 1;
        latMax = mid;
      }
    }
    isLngBit = !isLngBit;
    bit += 1;

    if (bit === 5) {
      hash += BASE32_ALPHABET[ch];
      bit = 0;
      ch = 0;
    }
  }

  return hash;
}

/**
 * Decodes a Base32 geohash into its exact WGS84 bounding box and center point.
 */
export function decodeGeohashBounds(hash: string): GeohashBounds {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let isLngBit = true;

  for (let i = 0; i < hash.length; i += 1) {
    const val = BASE32_MAP.get(hash[i]);
    if (val === undefined) {
      throw new Error(`Invalid geohash character "${hash[i]}" in "${hash}"`);
    }
    for (let mask = 16; mask >= 1; mask >>= 1) {
      if (isLngBit) {
        const mid = (lngMin + lngMax) / 2;
        if ((val & mask) !== 0) {
          lngMin = mid;
        } else {
          lngMax = mid;
        }
      } else {
        const mid = (latMin + latMax) / 2;
        if ((val & mask) !== 0) {
          latMin = mid;
        } else {
          latMax = mid;
        }
      }
      isLngBit = !isLngBit;
    }
  }

  return {
    minLat: latMin,
    maxLat: latMax,
    minLng: lngMin,
    maxLng: lngMax,
    centerLat: (latMin + latMax) / 2,
    centerLng: (lngMin + lngMax) / 2,
  };
}

/**
 * Computes canonical geohash5 and geohash6 fields for any WGS84 point.
 */
export function computeGeoFields(point: GeoPoint): GeoFields {
  return {
    geohash5: encodeGeohash(point.lat, point.lng, 5),
    geohash6: encodeGeohash(point.lat, point.lng, 6),
  };
}

/**
 * Returns the center cell plus all 8 surrounding neighbor cells (up to 9 unique hashes).
 */
export function getGeohashNeighbors(hash: string): string[] {
  const b = decodeGeohashBounds(hash);
  const precision = hash.length;
  const dLat = b.maxLat - b.minLat;
  const dLng = b.maxLng - b.minLng;
  const cells = new Set<string>([hash]);

  for (let latStep = -1; latStep <= 1; latStep += 1) {
    for (let lngStep = -1; lngStep <= 1; lngStep += 1) {
      if (latStep === 0 && lngStep === 0) continue;
      const sampleLat = Math.max(-89.999999, Math.min(89.999999, b.centerLat + latStep * dLat));
      let sampleLng = b.centerLng + lngStep * dLng;
      if (sampleLng > 180) sampleLng -= 360;
      if (sampleLng < -180) sampleLng += 360;
      cells.add(encodeGeohash(sampleLat, sampleLng, precision));
    }
  }

  return Array.from(cells);
}

/**
 * Returns the complete, mathematically guaranteed zero-false-negative set of geohash cells
 * covering the circle `(center, radiusMeters)` at the requested precision (default 5).
 *
 * At 30 deg N (Egypt), a geohash5 cell is ~4.89 km (lat) x ~4.24 km (lng), so a 5 km radius
 * near a cell edge can cross into 2-step longitude neighbors. Walking the exact bounding box
 * at the cell's exact degree stride guarantees 100% recall with ~9-16 unique cells.
 */
export function getGeohashCellsForRadius(
  center: GeoPoint,
  radiusMeters: number,
  precision: 5 | 6 = 5
): string[] {
  const safeRadius = Math.max(100, Math.min(25_000, radiusMeters));
  const centerHash = encodeGeohash(center.lat, center.lng, precision);
  const cellBounds = decodeGeohashBounds(centerHash);
  const cellLatStep = Math.max(1e-6, cellBounds.maxLat - cellBounds.minLat);
  const cellLngStep = Math.max(1e-6, cellBounds.maxLng - cellBounds.minLng);

  // 3% conservative margin avoids floating-point boundary misses
  const deltaLat = (safeRadius / 110_574) * 1.03;
  const cosLat = Math.max(0.1, Math.cos((center.lat * Math.PI) / 180));
  const deltaLng = (safeRadius / (111_320 * cosLat)) * 1.03;

  const minLat = Math.max(-89.999999, center.lat - deltaLat);
  const maxLat = Math.min(89.999999, center.lat + deltaLat);
  const minLng = center.lng - deltaLng;
  const maxLng = center.lng + deltaLng;

  const cells = new Set<string>([centerHash]);

  // Half-cell step + explicit min/max boundary samples guarantee every intersected cell is included
  const latStride = cellLatStep * 0.5;
  const lngStride = cellLngStep * 0.5;

  const latSamples: number[] = [];
  for (let lat = minLat; lat < maxLat; lat += latStride) {
    latSamples.push(lat);
  }
  latSamples.push(maxLat);

  const lngSamples: number[] = [];
  for (let lng = minLng; lng < maxLng; lng += lngStride) {
    lngSamples.push(lng);
  }
  lngSamples.push(maxLng);

  for (let i = 0; i < latSamples.length; i += 1) {
    const sampleLat = latSamples[i];
    for (let j = 0; j < lngSamples.length; j += 1) {
      let sampleLng = lngSamples[j];
      if (sampleLng > 180) sampleLng -= 360;
      if (sampleLng < -180) sampleLng += 360;
      cells.add(encodeGeohash(sampleLat, sampleLng, precision));
    }
  }

  return Array.from(cells);
}

/**
 * Splits a cell list into Firestore-compatible `in` filter chunks (default 10 per query,
 * safely compatible with all Firestore SDK limits and well below the 30-clause ceiling).
 */
export function chunkGeohashCells(cells: string[], chunkSize: number = 10): string[][] {
  const safeSize = Math.max(1, Math.min(30, Math.floor(chunkSize)));
  const unique = Array.from(new Set(cells));
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += safeSize) {
    chunks.push(unique.slice(i, i + safeSize));
  }
  return chunks;
}

/**
 * Deduplicates entities returned across multiple spatial cell queries while preserving
 * first-seen order.
 */
export function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/**
 * In-memory spatial partition index for providers keyed by geohash5.
 * Preserves a `legacyUnindexed` bucket so records persisted before geospatial migration
 * (missing geohash5) are NEVER silently dropped during matching.
 */
export interface GeoSpatialProviderIndex {
  byGeohash5: Map<string, ProviderProfile[]>;
  legacyUnindexed: ProviderProfile[];
  totalIndexed: number;
}

export function buildGeoSpatialProviderIndex(
  providers: ProviderProfile[]
): GeoSpatialProviderIndex {
  const byGeohash5 = new Map<string, ProviderProfile[]>();
  const legacyUnindexed: ProviderProfile[] = [];

  for (let i = 0; i < providers.length; i += 1) {
    const p = providers[i];
    const hash = isValidGeohash(p.geohash5, 5)
      ? p.geohash5
      : isValidCoordinate(p.baseLocation)
      ? encodeGeohash(p.baseLocation.lat, p.baseLocation.lng, 5)
      : null;

    if (!hash) {
      legacyUnindexed.push(p);
      continue;
    }

    const bucket = byGeohash5.get(hash);
    if (bucket) {
      bucket.push(p);
    } else {
      byGeohash5.set(hash, [p]);
    }
  }

  return {
    byGeohash5,
    legacyUnindexed,
    totalIndexed: providers.length,
  };
}

/**
 * Queries the spatial index for all candidate providers within the covering geohash5 cells
 * for `(center, maxRadiusMeters)`, deduplicated by provider ID, plus legacy fallback records.
 */
export function queryGeoSpatialProviderIndex(
  index: GeoSpatialProviderIndex,
  center: GeoPoint,
  maxRadiusMeters: number = 5000
): ProviderProfile[] {
  const cells = getGeohashCellsForRadius(center, maxRadiusMeters, 5);
  const seen = new Set<string>();
  const candidates: ProviderProfile[] = [];

  for (let i = 0; i < cells.length; i += 1) {
    const bucket = index.byGeohash5.get(cells[i]);
    if (!bucket) continue;
    for (let j = 0; j < bucket.length; j += 1) {
      const p = bucket[j];
      if (!seen.has(p.id)) {
        seen.add(p.id);
        candidates.push(p);
      }
    }
  }

  for (let i = 0; i < index.legacyUnindexed.length; i += 1) {
    const p = index.legacyUnindexed[i];
    if (!seen.has(p.id)) {
      seen.add(p.id);
      candidates.push(p);
    }
  }

  return candidates;
}

/**
 * In-memory spatial partition index for open jobs keyed by geohash5.
 */
export interface GeoSpatialJobIndex {
  byGeohash5: Map<string, JobRequest[]>;
  legacyUnindexed: JobRequest[];
  totalIndexed: number;
}

export function buildGeoSpatialJobIndex(jobs: JobRequest[]): GeoSpatialJobIndex {
  const byGeohash5 = new Map<string, JobRequest[]>();
  const legacyUnindexed: JobRequest[] = [];

  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i];
    if (job.status !== 'OPEN' || !job.snapshot) continue;
    const hash = isValidGeohash(job.geohash5, 5)
      ? job.geohash5
      : isValidCoordinate(job.location)
      ? encodeGeohash(job.location.lat, job.location.lng, 5)
      : null;

    if (!hash) {
      legacyUnindexed.push(job);
      continue;
    }

    const bucket = byGeohash5.get(hash);
    if (bucket) {
      bucket.push(job);
    } else {
      byGeohash5.set(hash, [job]);
    }
  }

  return {
    byGeohash5,
    legacyUnindexed,
    totalIndexed: jobs.length,
  };
}

export function queryGeoSpatialJobIndex(
  index: GeoSpatialJobIndex,
  center: GeoPoint,
  radiusMeters: number
): JobRequest[] {
  const cells = getGeohashCellsForRadius(center, radiusMeters, 5);
  const seen = new Set<string>();
  const candidates: JobRequest[] = [];

  for (let i = 0; i < cells.length; i += 1) {
    const bucket = index.byGeohash5.get(cells[i]);
    if (!bucket) continue;
    for (let j = 0; j < bucket.length; j += 1) {
      const job = bucket[j];
      if (!seen.has(job.id)) {
        seen.add(job.id);
        candidates.push(job);
      }
    }
  }

  for (let i = 0; i < index.legacyUnindexed.length; i += 1) {
    const job = index.legacyUnindexed[i];
    if (!seen.has(job.id)) {
      seen.add(job.id);
      candidates.push(job);
    }
  }

  return candidates;
}

/**
 * Idempotent, safe backfill helper for migrating persisted MarketplaceState records
 * that predate geohash5/geohash6 fields.
 */
export function backfillGeohashesInState(state: MarketplaceState): {
  state: MarketplaceState;
  updatedProviders: number;
  updatedJobs: number;
} {
  let updatedProviders = 0;
  let updatedJobs = 0;

  const providers = state.providers.map((p) => {
    if (isValidGeohash(p.geohash5, 5) && isValidGeohash(p.geohash6, 6)) {
      return p;
    }
    if (!isValidCoordinate(p.baseLocation)) return p;
    updatedProviders += 1;
    const geo = computeGeoFields(p.baseLocation);
    return {
      ...p,
      geohash5: geo.geohash5,
      geohash6: geo.geohash6,
    };
  });

  const jobs = state.jobs.map((j) => {
    if (isValidGeohash(j.geohash5, 5) && isValidGeohash(j.geohash6, 6)) {
      return j;
    }
    if (!isValidCoordinate(j.location)) return j;
    updatedJobs += 1;
    const geo = computeGeoFields(j.location);
    return {
      ...j,
      geohash5: geo.geohash5,
      geohash6: geo.geohash6,
    };
  });

  if (updatedProviders === 0 && updatedJobs === 0) {
    return { state, updatedProviders: 0, updatedJobs: 0 };
  }

  return {
    state: {
      ...state,
      providers,
      jobs,
    },
    updatedProviders,
    updatedJobs,
  };
}
