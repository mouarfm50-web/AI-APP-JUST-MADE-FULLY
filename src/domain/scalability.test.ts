import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  calculateDistanceMeters,
  computeWalletSummary,
  findEligibleJobsForProvider,
  findEligibleProvidersForJob,
} from './eligibility';
import {
  backfillGeohashesInState,
  buildGeoSpatialJobIndex,
  buildGeoSpatialProviderIndex,
  chunkGeohashCells,
  computeGeoFields,
  decodeGeohashBounds,
  dedupeById,
  encodeGeohash,
  getGeohashCellsForRadius,
  getGeohashNeighbors,
  isValidGeohash,
} from './geohash';
import { BASE_NOW_ISO, createInitialMarketplaceState } from './seed';
import type { ProviderProfile } from './types';
import {
  aggregateProviderCounterShards,
  applyCounterShardDelta,
  pickShardId,
  runWithContentionRetry,
  type ProviderCounterShard,
} from '../lib/shardedCounters';
import {
  NormalizedMarketplaceStore,
  ScopedListenerManager,
} from '../lib/realtimeStore';
import {
  computePaymobHmac,
  executeTrustedFinancialMaintenance,
  executeTrustedFirstValidAccept,
  executeTrustedFreeMatchGiftGrant,
  executeTrustedKycOrAccountTransition,
  executeTrustedPaymobWebhookTopUp,
  verifyPaymobHmac,
  type PaymobTransactionWebhookPayload,
} from '../backend/trustedOperations';

const TEST_HMAC_SECRET = 'TEST_ONLY_SYNTHETIC_PAYMOB_HMAC_SECRET_9876543210';

function makePaymobPayload(overrides: Partial<PaymobTransactionWebhookPayload> = {}): PaymobTransactionWebhookPayload {
  return {
    id: 5510023,
    amount_cents: 25000, // 250 EGP
    created_at: '2026-12-11T12:00:00.000Z',
    currency: 'EGP',
    error_occured: false,
    has_parent_transaction: false,
    integration_id: 412345,
    is_3d_secure: true,
    is_auth: false,
    is_capture: true,
    is_refunded: false,
    is_standalone_payment: true,
    is_voided: false,
    order: { id: 889911, merchant_order_id: 'cust_nour_topup_1' },
    owner: 12345,
    pending: false,
    source_data: { pan: '2346', sub_type: 'MasterCard', type: 'card' },
    success: true,
    targetUserId: 'cust_nour',
    ...overrides,
  };
}

// =============================================================================
// 1. Geospatial Partitioning, Boundary Crossing, Deduplication & Backfill Tests
// =============================================================================

test('Geohash5 & Geohash6 encode/decode accuracy across Egyptian coordinates', () => {
  const points = [
    { name: 'Maadi', lat: 29.9602, lng: 31.2569 },
    { name: 'Nasr City', lat: 30.0511, lng: 31.3656 },
    { name: 'Sheikh Zayed', lat: 30.0444, lng: 30.9822 },
    { name: 'Alexandria', lat: 31.2001, lng: 29.9187 },
  ];

  for (const pt of points) {
    const { geohash5, geohash6 } = computeGeoFields(pt);
    assert.equal(isValidGeohash(geohash5, 5), true);
    assert.equal(isValidGeohash(geohash6, 6), true);
    assert.equal(geohash6.startsWith(geohash5), true);

    const b5 = decodeGeohashBounds(geohash5);
    assert.ok(pt.lat >= b5.minLat && pt.lat <= b5.maxLat, `${pt.name} lat inside geohash5 bounds`);
    assert.ok(pt.lng >= b5.minLng && pt.lng <= b5.maxLng, `${pt.name} lng inside geohash5 bounds`);

    const neighbors = getGeohashNeighbors(geohash5);
    assert.equal(neighbors.length, 9);
    assert.equal(new Set(neighbors).size, 9);
  }

  // Negative validation: Base32 geohash strictly forbids a, i, l, o
  assert.equal(isValidGeohash('stq4a', 5), false);
  assert.equal(isValidGeohash('stq4i', 5), false);
  assert.equal(isValidGeohash('stq4l', 5), false);
  assert.equal(isValidGeohash('stq4o', 5), false);
  assert.equal(isValidGeohash('STQ4S', 5), false);
  assert.equal(isValidGeohash('stq4', 5), false);
});

test('Geohash boundary crossing achieves 100% parity with exact Haversine at 300m, 2500m, and 4950m', () => {
  const state = createInitialMarketplaceState(BASE_NOW_ISO);
  const template = state.providers[0]; // APPROVED, ACTIVE, Maadi, plumbing

  // Place job just 20 meters inside the eastern edge of a geohash5 cell!
  const baseHash = encodeGeohash(29.9602, 31.2569, 5);
  const bounds = decodeGeohashBounds(baseHash);
  const jobLocation = {
    lat: (bounds.minLat + bounds.maxLat) / 2,
    lng: bounds.maxLng - 0.0002, // ~19m from eastern edge of cell
  };

  // Create providers across cell boundaries in all directions, including 4.95km east (2 cells east!)
  // and one outside 5km (5.15km east) that MUST be excluded by exact Haversine.
  const offsets: Array<{ id: string; dLat: number; dLng: number; radius: number }> = [
    { id: 'prov_edge_300m_east', dLat: 0, dLng: 0.0031, radius: 5000 }, // ~300m across eastern boundary
    { id: 'prov_edge_2500m_ne', dLat: 0.016, dLng: 0.018, radius: 5000 }, // ~2.5km across NE boundary
    { id: 'prov_edge_4900m_east', dLat: 0, dLng: 0.0505, radius: 5000 }, // ~4.87km across TWO east cells!
    { id: 'prov_edge_5200m_east_out', dLat: 0, dLng: 0.0545, radius: 5000 }, // ~5.25km -> MUST BE EXCLUDED
    { id: 'prov_edge_1500m_west_short_rad', dLat: 0, dLng: -0.015, radius: 1000 }, // ~1.45km > 1000m radius -> EXCLUDED
  ];

  const extraProviders: ProviderProfile[] = offsets.map((o) => {
    const loc = { lat: jobLocation.lat + o.dLat, lng: jobLocation.lng + o.dLng };
    return {
      ...template,
      id: o.id,
      baseLocation: loc,
      ...computeGeoFields(loc),
      customMatchRadiusMeters: o.radius,
      workRegionIds: ['reg_maadi'],
      isAvailable: true,
    };
  });

  const extraLedgers = extraProviders.map((p) => ({
    id: `ldg_${p.id}`,
    userId: p.id,
    entryType: 'TOP_UP' as const,
    amountEgp: 200,
    referenceId: null,
    idempotencyKey: `idem_${p.id}`,
    noteAr: 'شحن',
    noteEn: 'Top-up',
    createdAt: BASE_NOW_ISO,
  }));

  const providers = [...extraProviders];
  const ledgers = [...state.ledgers, ...extraLedgers];
  const job = {
    craftId: 'cat_plumbing',
    activityType: 'SERVICES' as const,
    regionId: 'reg_maadi',
    location: jobLocation,
  };

  // Sanity check actual Haversine distances
  const dist4900 = calculateDistanceMeters(extraProviders[2].baseLocation, jobLocation);
  const dist5200 = calculateDistanceMeters(extraProviders[3].baseLocation, jobLocation);
  assert.ok(dist4900 > 4500 && dist4900 < 5000, `Expected ~4870m, got ${dist4900}m`);
  assert.ok(dist5200 > 5000, `Expected >5000m, got ${dist5200}m`);

  const geoIndex = buildGeoSpatialProviderIndex(providers);
  const bruteForce = findEligibleProvidersForJob({
    job,
    providerGrossFeeEgp: 20,
    providers,
    ledgers,
    reservations: [],
    promotionCredits: [],
    broadcastFanoutLimit: 50,
    nowIso: BASE_NOW_ISO,
  });

  const geoMatched = findEligibleProvidersForJob({
    job,
    providerGrossFeeEgp: 20,
    providers,
    ledgers,
    reservations: [],
    promotionCredits: [],
    broadcastFanoutLimit: 50,
    nowIso: BASE_NOW_ISO,
    geoProviderIndex: geoIndex,
  });

  assert.deepEqual(
    geoMatched.map((m) => m.provider.id),
    bruteForce.map((m) => m.provider.id)
  );
  assert.deepEqual(
    geoMatched.map((m) => m.provider.id),
    ['prov_edge_300m_east', 'prov_edge_2500m_ne', 'prov_edge_4900m_east']
  );

  // Verify covering cells stay safely bounded for Firestore `in` query chunking
  const cells = getGeohashCellsForRadius(jobLocation, 5000, 5);
  assert.ok(cells.length >= 9 && cells.length <= 20, `Expected 9-20 covering cells, got ${cells.length}`);
  const chunks = chunkGeohashCells(cells, 10);
  assert.ok(chunks.length <= 2);
  assert.ok(chunks.every((c) => c.length <= 10));
});

test('Legacy records lacking geohash5/geohash6 still match safely and backfill idempotently', () => {
  const state = createInitialMarketplaceState(BASE_NOW_ISO);
  // Strip geohash fields to simulate pre-migration persisted state
  const legacyState = {
    ...state,
    providers: state.providers.map((p) => {
      const copy = { ...p };
      delete copy.geohash5;
      delete copy.geohash6;
      return copy;
    }),
    jobs: state.jobs.map((j) => {
      const copy = { ...j };
      delete copy.geohash5;
      delete copy.geohash6;
      return copy;
    }),
  };

  // Even before backfill, spatial provider & job indices must preserve 100% match parity
  const geoProvIdx = buildGeoSpatialProviderIndex(legacyState.providers);
  const geoJobIdx = buildGeoSpatialJobIndex(legacyState.jobs);
  const openJob = legacyState.jobs.find((j) => j.status === 'OPEN')!;
  const provMatches = findEligibleProvidersForJob({
    job: openJob,
    providerGrossFeeEgp: 20,
    providers: legacyState.providers,
    ledgers: legacyState.ledgers,
    reservations: legacyState.reservations,
    promotionCredits: legacyState.promotionCredits,
    broadcastFanoutLimit: 50,
    nowIso: BASE_NOW_ISO,
    geoProviderIndex: geoProvIdx,
  });
  assert.equal(provMatches.length, 1);
  assert.equal(provMatches[0].provider.id, 'prov_hassan');

  const feed = findEligibleJobsForProvider({
    provider: legacyState.providers[0],
    jobs: legacyState.jobs,
    ledgers: legacyState.ledgers,
    reservations: legacyState.reservations,
    promotionCredits: legacyState.promotionCredits,
    nowIso: BASE_NOW_ISO,
    geoJobIndex: geoJobIdx,
  });
  assert.equal(feed.length, 1);

  // Backfill populates all missing fields once, then becomes a no-op
  const firstPass = backfillGeohashesInState(legacyState);
  assert.equal(firstPass.updatedProviders, legacyState.providers.length);
  assert.equal(firstPass.updatedJobs, legacyState.jobs.length);

  const secondPass = backfillGeohashesInState(firstPass.state);
  assert.equal(secondPass.updatedProviders, 0);
  assert.equal(secondPass.updatedJobs, 0);

  // Deduplication helper preserves order and strips duplicates
  const deduped = dedupeById([{ id: 'a' }, { id: 'b' }, { id: 'a' }, { id: 'c' }, { id: 'b' }]);
  assert.deepEqual(
    deduped.map((x) => x.id),
    ['a', 'b', 'c']
  );
});

// =============================================================================
// 2. Sharded Counters & Contention Retry Tests
// =============================================================================

test('Distributed counter shards aggregate matches and weighted ratings identically across 10 shards', () => {
  const shards = new Map<string, ProviderCounterShard>();
  const ratings = [5, 4, 5, 3, 5, 5, 4, 5, 4, 5, 5, 2, 5, 4, 5];

  for (let i = 0; i < ratings.length; i += 1) {
    const shardId = pickShardId(10, `match_${i}`);
    const updated = applyCounterShardDelta(
      shards.get(shardId),
      shardId,
      { completedMatchesDelta: 1, ratingSumDelta: ratings[i], ratingCountDelta: 1 },
      BASE_NOW_ISO
    );
    shards.set(shardId, updated);
  }

  const agg = aggregateProviderCounterShards(Array.from(shards.values()));
  const expectedSum = ratings.reduce((s, r) => s + r, 0);
  const expectedAvg = Math.round((expectedSum / ratings.length) * 10) / 10;

  assert.equal(agg.completedMatchesCount, ratings.length);
  assert.equal(agg.ratingCount, ratings.length);
  assert.equal(agg.ratingSum, expectedSum);
  assert.equal(agg.ratingAverage, expectedAvg);
  assert.ok(agg.shardCount > 1, 'Writes should distribute across multiple shards');
});

test('runWithContentionRetry retries transient ABORTED errors and fails fast on domain errors', async () => {
  let attempts = 0;
  const delays: number[] = [];

  const res = await runWithContentionRetry(
    async () => {
      attempts += 1;
      if (attempts < 3) {
        const err = new Error('Too much contention on document') as Error & { code: string };
        err.code = 'aborted';
        throw err;
      }
      return 'COMMITTED';
    },
    {
      maxAttempts: 5,
      baseDelayMs: 20,
      maxDelayMs: 500,
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0.5,
    }
  );

  assert.equal(res.value, 'COMMITTED');
  assert.equal(res.attempts, 3);
  assert.equal(res.retries, 2);
  assert.equal(delays.length, 2);
  assert.ok(delays[1] >= delays[0], 'Exponential backoff cap should grow across retries');

  // Non-transient domain error MUST fail on attempt 1 with 0 retries
  let nonTransientAttempts = 0;
  await assert.rejects(
    async () =>
      runWithContentionRetry(
        async () => {
          nonTransientAttempts += 1;
          throw new Error('ALREADY_MATCHED');
        },
        {
          maxAttempts: 5,
          sleep: async () => undefined,
        }
      ),
    /ALREADY_MATCHED/
  );
  assert.equal(nonTransientAttempts, 1);
});

// =============================================================================
// 3. Normalized Entity Store & Scoped Listener Lifecycle Tests
// =============================================================================

test('NormalizedMarketplaceStore maintains O(1) balances, idempotency, and spatial job lookup parity', () => {
  const state = createInitialMarketplaceState(BASE_NOW_ISO);
  const store = NormalizedMarketplaceStore.fromMarketplaceState(state);

  const expectedNour = computeWalletSummary({
    userId: 'cust_nour',
    ledgers: state.ledgers,
    reservations: state.reservations,
    promotionCredits: state.promotionCredits,
    nowIso: BASE_NOW_ISO,
  });
  const fastNour = store.getWalletSummaryFast('cust_nour');
  assert.equal(fastNour.bookBalanceEgp, expectedNour.bookBalanceEgp);
  assert.equal(fastNour.reservedBalanceEgp, expectedNour.reservedBalanceEgp);
  assert.equal(fastNour.availableBalanceEgp, expectedNour.availableBalanceEgp);

  // Incremental top-up + duplicate idempotency rejection
  const inserted = store.upsertLedger({
    id: 'ldg_inc_1',
    userId: 'cust_nour',
    entryType: 'TOP_UP',
    amountEgp: 75,
    referenceId: 'tx_1',
    idempotencyKey: 'idem_inc_1',
    noteAr: 'شحن',
    noteEn: 'Top-up',
    createdAt: BASE_NOW_ISO,
  });
  assert.equal(inserted, true);

  const dupInserted = store.upsertLedger({
    id: 'ldg_inc_2_dup',
    userId: 'cust_nour',
    entryType: 'TOP_UP',
    amountEgp: 75,
    referenceId: 'tx_1',
    idempotencyKey: 'idem_inc_1',
    noteAr: 'شحن مكرر',
    noteEn: 'Duplicate top-up',
    createdAt: BASE_NOW_ISO,
  });
  assert.equal(dupInserted, false);
  assert.equal(store.getWalletSummaryFast('cust_nour').bookBalanceEgp, expectedNour.bookBalanceEgp + 75);

  // Spatial open jobs lookup & removal
  const nearby = store.queryOpenJobsNearby({ lat: 29.9611, lng: 31.2579 }, 3000);
  assert.equal(nearby.length, 1);
  assert.equal(nearby[0].id, 'job_open_plumbing_1');

  store.removeJob('job_open_plumbing_1');
  assert.equal(store.queryOpenJobsNearby({ lat: 29.9611, lng: 31.2579 }, 3000).length, 0);
});

test('ScopedListenerManager deduplicates subscriptions, ref-counts teardown, and tracks staleness', () => {
  const manager = new ScopedListenerManager();
  let sourceAttachCount = 0;
  let sourceDetachCount = 0;
  const emitter: { fn: ((payload: string[]) => void) | null } = { fn: null };

  const receivedA: string[][] = [];
  const receivedB: string[][] = [];

  const unsubA = manager.acquire<string[]>(
    'open_jobs:stq4s',
    (emit) => {
      sourceAttachCount += 1;
      emitter.fn = emit;
      return () => {
        sourceDetachCount += 1;
      };
    },
    (p) => receivedA.push(p),
    { ttlMs: 5000, maxLimit: 25 }
  );

  // Second subscriber on identical key reuses single source
  const unsubB = manager.acquire<string[]>(
    'open_jobs:stq4s',
    () => {
      sourceAttachCount += 1;
      return () => {
        sourceDetachCount += 1;
      };
    },
    (p) => receivedB.push(p),
    { ttlMs: 5000, maxLimit: 25 }
  );

  assert.equal(sourceAttachCount, 1);
  assert.equal(manager.activeCount(), 1);
  assert.equal(manager.isStale('open_jobs:stq4s'), true);

  emitter.fn?.(['job_1', 'job_2']);
  assert.deepEqual(receivedA, [['job_1', 'job_2']]);
  assert.deepEqual(receivedB, [['job_1', 'job_2']]);
  assert.equal(manager.isStale('open_jobs:stq4s', Date.now()), false);
  assert.equal(manager.isStale('open_jobs:stq4s', Date.now() + 10_000), true);

  // Unsubscribing first consumer must NOT detach underlying listener
  unsubA();
  assert.equal(sourceDetachCount, 0);
  assert.equal(manager.activeCount(), 1);

  // Unsubscribing last consumer detaches underlying listener cleanly
  unsubB();
  assert.equal(sourceDetachCount, 1);
  assert.equal(manager.activeCount(), 0);
});

// =============================================================================
// 4. Trusted Backend & Paymob Webhook Security Tests
// =============================================================================

test('Paymob HMAC-SHA512 webhook verification rejects tampered, failed, and replayed payloads', () => {
  const state = createInitialMarketplaceState(BASE_NOW_ISO);
  const payload = makePaymobPayload();
  const validHmac = computePaymobHmac(payload, TEST_HMAC_SECRET);

  assert.equal(verifyPaymobHmac(payload, validHmac, TEST_HMAC_SECRET), true);
  assert.equal(verifyPaymobHmac(payload, validHmac.replace(/^./, validHmac[0] === 'a' ? 'b' : 'a'), TEST_HMAC_SECRET), false);
  assert.equal(verifyPaymobHmac(payload, validHmac, 'WRONG_SECRET_KEY_12345'), false);

  // Tampered amount after signing MUST fail HMAC verification
  const tampered = { ...payload, amount_cents: 9999900 };
  const tamperedRes = executeTrustedPaymobWebhookTopUp(state, {
    payload: tampered,
    receivedHmac: validHmac,
    hmacSecret: TEST_HMAC_SECRET,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(tamperedRes.ok, false);
  if (!tamperedRes.ok) assert.equal(tamperedRes.code, 'INVALID_WEBHOOK_SIGNATURE');

  // Uncaptured payment (`success: false`) MUST fail even with valid HMAC
  const failedPayload = makePaymobPayload({ success: false });
  const failedHmac = computePaymobHmac(failedPayload, TEST_HMAC_SECRET);
  const failedRes = executeTrustedPaymobWebhookTopUp(state, {
    payload: failedPayload,
    receivedHmac: failedHmac,
    hmacSecret: TEST_HMAC_SECRET,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(failedRes.ok, false);
  if (!failedRes.ok) assert.equal(failedRes.code, 'PAYMENT_NOT_CAPTURED');

  // Valid signed webhook credits wallet and maintains book === reserved + available
  const okRes = executeTrustedPaymobWebhookTopUp(state, {
    payload,
    receivedHmac: validHmac,
    hmacSecret: TEST_HMAC_SECRET,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(okRes.ok, true);
  if (!okRes.ok) return;
  assert.equal(okRes.data.duplicate, false);
  assert.equal(okRes.data.amountEgp, 250);

  // Replay of exact same webhook transaction ID MUST be idempotent (0 extra credit)
  const replayRes = executeTrustedPaymobWebhookTopUp(okRes.state, {
    payload,
    receivedHmac: validHmac,
    hmacSecret: TEST_HMAC_SECRET,
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(replayRes.ok, true);
  if (!replayRes.ok) return;
  assert.equal(replayRes.data.duplicate, true);
  assert.equal(replayRes.state.ledgers.length, okRes.state.ledgers.length);
});

test('Trusted backend executors enforce RBAC, exposure caps, and contention retry with sharded counters', async () => {
  let state = createInitialMarketplaceState(BASE_NOW_ISO);
  const shards = new Map<string, ProviderCounterShard>();

  // Unverified provider rejected
  const unverifiedAccept = await executeTrustedFirstValidAccept({
    actor: { uid: 'prov_hassan', role: 'PROVIDER', emailVerified: false },
    jobId: 'job_open_plumbing_1',
    loadState: async () => state,
    commitState: async (next, shard) => {
      state = next;
      shards.set(shard.shardId, shard);
    },
    existingShards: shards,
    nowIso: BASE_NOW_ISO,
    sleep: async () => undefined,
  });
  assert.equal(unverifiedAccept.ok, false);
  if (!unverifiedAccept.ok) assert.equal(unverifiedAccept.code, 'UNAUTHORIZED_ACTOR');

  // Simulated transient Firestore ABORTED contention on attempt 1 -> succeeds on attempt 2
  let commitCalls = 0;
  const accepted = await executeTrustedFirstValidAccept({
    actor: { uid: 'prov_hassan', role: 'PROVIDER', emailVerified: true },
    jobId: 'job_open_plumbing_1',
    loadState: async () => state,
    commitState: async (next, shard) => {
      commitCalls += 1;
      if (commitCalls === 1) {
        const err = new Error('Cross-transaction contention') as Error & { code: string };
        err.code = 'aborted';
        throw err;
      }
      state = next;
      shards.set(shard.shardId, shard);
    },
    existingShards: shards,
    nowIso: BASE_NOW_ISO,
    sleep: async () => undefined,
  });
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  assert.equal(accepted.data.attempts, 2);
  assert.equal(aggregateProviderCounterShards(Array.from(shards.values())).completedMatchesCount, 1);

  // Non-admin rejected from maintenance, bulk promo, and KYC/account actions
  const custActor = { uid: 'cust_nour', role: 'CUSTOMER' as const, emailVerified: true };
  assert.equal(executeTrustedFinancialMaintenance(state, { actor: custActor, nowIso: BASE_NOW_ISO }).ok, false);
  assert.equal(
    executeTrustedKycOrAccountTransition(state, {
      kind: 'KYC',
      actor: custActor,
      providerId: 'prov_tarek',
      action: 'APPROVE',
      nowIso: BASE_NOW_ISO,
    }).ok,
    false
  );

  // Admin temporary free-match credit exceeding quantity cap (>20) is rejected before commit
  const adminActor = { uid: 'admin_ops', role: 'ADMIN' as const, emailVerified: true };
  const validToIso = new Date(Date.parse(BASE_NOW_ISO) + 7 * 86_400_000).toISOString();
  const overCap = executeTrustedFreeMatchGiftGrant(state, {
    actor: adminActor,
    targetUserId: 'cust_nour',
    audience: 'CUSTOMER',
    quantity: 25,
    validFrom: BASE_NOW_ISO,
    validTo: validToIso,
    note: 'Excessive quantity test',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(overCap.ok, false);
  if (!overCap.ok) assert.equal(overCap.code, 'INVALID_QUANTITY');

  // Admin temporary free-match credit within cap succeeds cleanly (BOTH grants customer + provider credits)
  const withinCap = executeTrustedFreeMatchGiftGrant(state, {
    actor: adminActor,
    targetUserId: 'cust_nour',
    audience: 'BOTH',
    quantity: 2,
    validFrom: BASE_NOW_ISO,
    validTo: validToIso,
    note: 'Approved goodwill gift',
    nowIso: BASE_NOW_ISO,
  });
  assert.equal(withinCap.ok, true);
  if (withinCap.ok) {
    assert.equal(withinCap.data.grantedCount, 4);
    assert.equal(withinCap.data.creditIds.length, 4);
  }
});

// =============================================================================
// 5. Firestore Indexes, Blueprint & Rules Structural Integrity Tests
// =============================================================================

test('firestore.indexes.json, firebase-blueprint.json, and firestore.rules stay strictly synchronized', () => {
  const root = resolve(process.cwd());
  const indexesJson = JSON.parse(readFileSync(resolve(root, 'firestore.indexes.json'), 'utf8')) as {
    indexes: Array<{
      collectionGroup: string;
      queryScope: string;
      fields: Array<{ fieldPath: string; order?: string }>;
    }>;
    fieldOverrides?: Array<{
      collectionGroup: string;
      fieldPath: string;
      indexes: Array<{ order?: string; queryScope: string }>;
    }>;
  };
  const blueprintJson = JSON.parse(readFileSync(resolve(root, 'firebase-blueprint.json'), 'utf8')) as {
    entities: Record<string, unknown>;
    firestore: Record<string, unknown>;
  };
  const rulesText = readFileSync(resolve(root, 'firestore.rules'), 'utf8');

  assert.equal(indexesJson.indexes.length, 35, 'Expected 34 composite indexes + 1 Enterprise private.email collection-group index');
  assert.ok(
    Array.isArray(indexesJson.fieldOverrides) && indexesJson.fieldOverrides.length === 0,
    'Expected empty fieldOverrides for Firestore Enterprise Edition compatibility'
  );
  const privateEmailIndex = indexesJson.indexes.find(
    (idx) =>
      idx.collectionGroup === 'private' &&
      idx.queryScope === 'COLLECTION_GROUP' &&
      idx.fields.length === 1 &&
      idx.fields[0].fieldPath === 'email' &&
      idx.fields[0].order === 'ASCENDING'
  );
  assert.ok(
    privateEmailIndex,
    'Expected Enterprise COLLECTION_GROUP index on collectionGroup "private" fieldPath "email" ASCENDING'
  );

  // Every composite index must end with __name__ whose order matches the preceding sort field (or ASCENDING)
  const uniqueSignatures = new Set<string>();
  for (const idx of indexesJson.indexes) {
    const sig = `${idx.collectionGroup}:${idx.queryScope}:${idx.fields.map((f) => `${f.fieldPath}:${f.order}`).join(',')}`;
    assert.equal(uniqueSignatures.has(sig), false, `Duplicate index detected: ${sig}`);
    uniqueSignatures.add(sig);
    if (
      idx.collectionGroup === 'private' &&
      idx.queryScope === 'COLLECTION_GROUP' &&
      idx.fields.length === 1 &&
      idx.fields[0].fieldPath === 'email'
    ) {
      continue;
    }
    assert.ok(idx.fields.length >= 2);
    const last = idx.fields[idx.fields.length - 1];
    assert.equal(last.fieldPath, '__name__', `Index on ${idx.collectionGroup} must end with __name__`);
    const prev = idx.fields[idx.fields.length - 2];
    if (prev.order === 'DESCENDING') {
      assert.equal(last.order, 'DESCENDING', `__name__ order must match preceding DESC field on ${idx.collectionGroup}`);
    }
  }

  // Verify geohash5 composite indexes exist for jobs and users
  assert.ok(
    indexesJson.indexes.some(
      (i) => i.collectionGroup === 'jobs' && i.fields.some((f) => f.fieldPath === 'geohash5')
    )
  );
  assert.ok(
    indexesJson.indexes.some(
      (i) => i.collectionGroup === 'users' && i.fields.some((f) => f.fieldPath === 'geohash5')
    )
  );

  // Blueprint and rules parity for scalability, payment, and profile review admin entities
  assert.ok('/users/{userId}/counter_shards/{shardId}' in blueprintJson.firestore);
  assert.ok('/payment_transactions/{paymentId}' in blueprintJson.firestore);
  assert.ok('/admin_role_history/{entryId}' in blueprintJson.firestore);
  assert.ok('/profile_reviews/{reviewId}' in blueprintJson.firestore);
  assert.ok('/profile_review_notes/{noteId}' in blueprintJson.firestore);
  assert.ok('/account_deletion_requests/{requestId}' in blueprintJson.firestore);
  assert.ok('/disputes/{disputeId}' in blueprintJson.firestore);
  assert.ok('/category_deletion_locks/{categoryId}' in blueprintJson.firestore);
  assert.ok(rulesText.includes('match /counter_shards/{shardId}'));
  assert.ok(rulesText.includes('match /payment_transactions/{paymentId}'));
  assert.ok(rulesText.includes('match /admin_role_history/{entryId}'));
  assert.ok(rulesText.includes('match /profile_reviews/{reviewId}'));
  assert.ok(rulesText.includes('match /profile_review_notes/{noteId}'));
  assert.ok(rulesText.includes('match /account_deletion_requests/{requestId}'));
  assert.ok(rulesText.includes('match /disputes/{disputeId}'));
  assert.ok(rulesText.includes('match /category_deletion_locks/{categoryId}'));
  assert.ok(rulesText.includes('function isSuperAdmin()'));
  assert.ok(rulesText.includes('function isFullAdmin()'));
  assert.ok(rulesText.includes('function isProfileReviewAdmin()'));
  assert.ok(rulesText.includes("d.geohash5.matches('^[0-9b-hjkmnp-z]{5}$')"));
  const walletsIdx = rulesText.indexOf('match /wallets/{userId}');
  const promotionsIdx = rulesText.indexOf('match /promotions/{promoId}');
  assert.ok(rulesText.slice(walletsIdx, promotionsIdx).includes('allow create, update, delete: if false;'));
  assert.ok(!rulesText.includes('allow read, write: if true'));
});
