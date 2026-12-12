/**
 * Distributed Counter Shards & Transaction Contention Retry Engine
 *
 * Mitigates Firestore's ~1 write/sec single-document contention ceiling on hot
 * provider profile documents (`users/{providerId}`) during match acceptance bursts
 * and review submission waves by distributing increments across N shards under
 * `users/{providerId}/counter_shards/{shardId}`.
 */

export const DEFAULT_PROVIDER_SHARD_COUNT = 10;

export interface ProviderCounterShard {
  shardId: string;
  completedMatchesCount: number;
  ratingSum: number;
  ratingCount: number;
  updatedAt: string;
}

export interface AggregatedProviderCounters {
  completedMatchesCount: number;
  ratingSum: number;
  ratingCount: number;
  ratingAverage: number;
  shardCount: number;
}

export interface CounterShardDelta {
  completedMatchesDelta?: number;
  ratingSumDelta?: number;
  ratingCountDelta?: number;
}

export function formatShardId(index: number): string {
  const safeIdx = Math.max(0, Math.floor(index));
  return `shard_${String(safeIdx).padStart(2, '0')}`;
}

/**
 * Picks a counter shard ID uniformly at random (or deterministically via `seedKey`
 * for reproducible tests and partitioned writers).
 */
export function pickShardId(
  numShards: number = DEFAULT_PROVIDER_SHARD_COUNT,
  seedKey?: string
): string {
  const count = Math.max(1, Math.min(100, Math.floor(numShards)));
  if (typeof seedKey === 'string' && seedKey.length > 0) {
    let hash = 2166136261;
    for (let i = 0; i < seedKey.length; i += 1) {
      hash ^= seedKey.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return formatShardId(Math.abs(hash) % count);
  }
  return formatShardId(Math.floor(Math.random() * count));
}

export function createEmptyCounterShard(
  shardId: string,
  nowIso: string = new Date().toISOString()
): ProviderCounterShard {
  return {
    shardId,
    completedMatchesCount: 0,
    ratingSum: 0,
    ratingCount: 0,
    updatedAt: nowIso,
  };
}

export function applyCounterShardDelta(
  existing: ProviderCounterShard | undefined,
  shardId: string,
  delta: CounterShardDelta,
  nowIso: string = new Date().toISOString()
): ProviderCounterShard {
  const base = existing ?? createEmptyCounterShard(shardId, nowIso);
  return {
    shardId,
    completedMatchesCount: Math.max(
      0,
      Math.round(base.completedMatchesCount + (delta.completedMatchesDelta ?? 0))
    ),
    ratingSum: Math.max(
      0,
      Math.round((base.ratingSum + (delta.ratingSumDelta ?? 0)) * 100) / 100
    ),
    ratingCount: Math.max(0, Math.round(base.ratingCount + (delta.ratingCountDelta ?? 0))),
    updatedAt: nowIso,
  };
}

export function aggregateProviderCounterShards(
  shards: ProviderCounterShard[]
): AggregatedProviderCounters {
  let completedMatchesCount = 0;
  let ratingSum = 0;
  let ratingCount = 0;

  for (let i = 0; i < shards.length; i += 1) {
    const s = shards[i];
    completedMatchesCount += Number.isFinite(s.completedMatchesCount) ? s.completedMatchesCount : 0;
    ratingSum += Number.isFinite(s.ratingSum) ? s.ratingSum : 0;
    ratingCount += Number.isFinite(s.ratingCount) ? s.ratingCount : 0;
  }

  const ratingAverage =
    ratingCount > 0 ? Math.round((ratingSum / ratingCount) * 10) / 10 : 0;

  return {
    completedMatchesCount,
    ratingSum: Math.round(ratingSum * 100) / 100,
    ratingCount,
    ratingAverage,
    shardCount: shards.length,
  };
}

// =============================================================================
// Exponential Backoff + Full Jitter Contention Retry for Firestore Transactions
// =============================================================================

export interface ContentionRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface ContentionRetryResult<T> {
  value: T;
  attempts: number;
  retries: number;
  totalBackoffMs: number;
}

const TRANSIENT_CONTENTION_CODES = new Set([
  'aborted',
  'failed-precondition',
  'unavailable',
  'deadline-exceeded',
  'resource-exhausted',
  'contention',
]);

export function isTransientContentionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const errObj = error as { code?: unknown; message?: unknown };
  const code = typeof errObj.code === 'string' ? errObj.code.toLowerCase() : '';
  if (TRANSIENT_CONTENTION_CODES.has(code)) return true;
  // Firestore SDK prefixes codes like "firestore/aborted"
  const stripped = code.includes('/') ? code.split('/').pop() ?? '' : code;
  if (TRANSIENT_CONTENTION_CODES.has(stripped)) return true;

  const msg = typeof errObj.message === 'string' ? errObj.message.toLowerCase() : '';
  return (
    msg.includes('too much contention') ||
    msg.includes('cross-transaction contention') ||
    msg.includes('aborted') ||
    msg.includes('deadline exceeded')
  );
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Executes an async transactional operation with full-jitter exponential backoff
 * whenever Firestore reports transient contention (`aborted`, `unavailable`, etc.).
 * Non-transient domain errors (e.g., `ALREADY_MATCHED`, `PERMISSION_DENIED`) fail fast
 * on the first attempt without wasting retries.
 */
export async function runWithContentionRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: ContentionRetryOptions = {}
): Promise<ContentionRetryResult<T>> {
  const maxAttempts = Math.max(1, Math.min(10, Math.floor(options.maxAttempts ?? 5)));
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? 35);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 1200);
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  let attempts = 0;
  let totalBackoffMs = 0;

  while (attempts < maxAttempts) {
    attempts += 1;
    try {
      const value = await operation(attempts);
      return {
        value,
        attempts,
        retries: attempts - 1,
        totalBackoffMs,
      };
    } catch (error) {
      if (attempts >= maxAttempts || !isTransientContentionError(error)) {
        throw error;
      }
      // Full Jitter: sleep random(0, min(cap, base * 2^(attempt-1)))
      const expCap = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempts - 1));
      const jitterMs = Math.max(1, Math.round(random() * expCap));
      totalBackoffMs += jitterMs;
      await sleep(jitterMs);
    }
  }

  throw new Error('CONTENTION_RETRY_EXHAUSTED');
}
