import { performance } from 'node:perf_hooks';
import {
  buildFinancialIndex,
  calculateDistanceMeters,
  computeWalletSummary,
  findEligibleJobsForProvider,
  findEligibleProvidersForJob,
  formatDistanceBucketMeters,
  isActivityCompatible,
} from '../src/domain/eligibility';
import { selectBestPromotionCredit } from '../src/domain/fees';
import {
  acceptJobMatch,
  adminGrantPromotionCredit,
  createAndOptionallyPublishJob,
  customerCancelOpenJob,
  runFinancialMaintenance,
  topUpWallet,
} from '../src/domain/engine';
import { BASE_NOW_ISO, createInitialMarketplaceState } from '../src/domain/seed';
import {
  buildGeoSpatialProviderIndex,
  computeGeoFields,
} from '../src/domain/geohash';
import {
  aggregateProviderCounterShards,
  applyCounterShardDelta,
  pickShardId,
  runWithContentionRetry,
  type ProviderCounterShard,
} from '../src/lib/shardedCounters';
import { NormalizedMarketplaceStore } from '../src/lib/realtimeStore';
import type {
  CustomerProfile,
  CustomerReservation,
  JobRequest,
  MarketplaceState,
  PromotionCredit,
  ProviderProfile,
  WalletLedgerEntry,
} from '../src/domain/types';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(3));
}

function summarizeLatencies(samplesMs: number[]) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    avgMs: Number((sum / Math.max(1, sorted.length)).toFixed(3)),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(3)),
  };
}

function memMb() {
  const m = process.memoryUsage();
  return {
    rssMb: Number((m.rss / 1024 / 1024).toFixed(1)),
    heapUsedMb: Number((m.heapUsed / 1024 / 1024).toFixed(1)),
  };
}

/**
 * Legacy O(P * (L + R + C)) reference matcher reproduced purely inside the benchmark
 * harness to measure exact before-vs-after algorithmic speedup.
 */
function legacyFindEligibleProvidersForJob(params: {
  job: Pick<JobRequest, 'craftId' | 'activityType' | 'regionId' | 'location'>;
  providerGrossFeeEgp: number;
  providers: ProviderProfile[];
  ledgers: WalletLedgerEntry[];
  reservations: CustomerReservation[];
  promotionCredits: PromotionCredit[];
  broadcastFanoutLimit: number;
  nowIso: string;
}) {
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
  const eligible = [];
  const nowMs = Date.parse(nowIso);
  for (const provider of providers) {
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
    if (!provider.workRegionIds.includes(job.regionId)) continue;

    const distanceMeters = calculateDistanceMeters(provider.baseLocation, job.location);
    const radiusMeters = Math.max(300, Math.min(5000, provider.customMatchRadiusMeters));
    if (distanceMeters > radiusMeters) continue;

    // Legacy unindexed O(L + R + C) per provider
    const book = ledgers
      .filter((l) => l.userId === provider.id)
      .reduce((s, l) => s + l.amountEgp, 0);
    const reserved = reservations
      .filter((r) => r.customerId === provider.id && r.status === 'ACTIVE')
      .reduce((s, r) => s + r.reservedAmountEgp, 0);
    const avail = Math.max(0, Math.round((book - reserved) * 100) / 100);
    const userPromos = promotionCredits.filter(
      (c) =>
        c.userId === provider.id &&
        c.status === 'ACTIVE' &&
        c.targetRole === 'PROVIDER' &&
        Date.parse(c.expiresAt) > nowMs
    );
    const promo = selectBestPromotionCredit({
      credits: userPromos,
      userId: provider.id,
      side: 'PROVIDER',
      grossFeeEgp: providerGrossFeeEgp,
      nowIso,
    });
    if (avail < promo.netDueEgp) continue;
    eligible.push({
      provider,
      distanceMeters,
      distanceBucketMeters: formatDistanceBucketMeters(distanceMeters),
      grossFeeEgp: providerGrossFeeEgp,
      promotionCoverageEgp: promo.coverageEgp,
      netFeeEgp: promo.netDueEgp,
    });
  }
  eligible.sort((a, b) => a.distanceMeters - b.distanceMeters);
  return eligible.slice(0, Math.max(1, broadcastFanoutLimit));
}

function buildSyntheticState(opts: {
  customerCount: number;
  providerCount: number;
  ledgerMultiplier: number;
  openJobCount: number;
  activeReservationCount: number;
  promoCount: number;
}): MarketplaceState {
  const base = createInitialMarketplaceState(BASE_NOW_ISO);
  const custTpl = base.customers[0];
  const provTpl = base.providers[0];
  const jobTpl = base.jobs.find((j) => j.status === 'OPEN' && j.snapshot)!;
  const regions = base.regions;

  const customers: CustomerProfile[] = [...base.customers];
  const providers: ProviderProfile[] = [...base.providers];
  const ledgers: WalletLedgerEntry[] = [...base.ledgers];
  const reservations: CustomerReservation[] = [...base.reservations];
  const promotionCredits: PromotionCredit[] = [...base.promotionCredits];
  const jobs: JobRequest[] = [...base.jobs];

  for (let i = 0; i < opts.customerCount; i += 1) {
    const id = `bench_cust_${i}`;
    const reg = regions[i % regions.length];
    customers.push({
      ...custTpl,
      id,
      fullNameAr: `عميل ${i}`,
      fullNameEn: `Bench Customer ${i}`,
      email: `bcust${i}@bench.local`,
      phone: `+2011${String(i).padStart(8, '0')}`,
      regionId: reg.id,
    });
    for (let k = 0; k < opts.ledgerMultiplier; k += 1) {
      ledgers.push({
        id: `bled_c_${i}_${k}`,
        userId: id,
        entryType: 'TOP_UP',
        amountEgp: 250,
        referenceId: null,
        idempotencyKey: `bidem_c_${i}_${k}`,
        noteAr: 'شحن',
        noteEn: 'Top-up',
        createdAt: BASE_NOW_ISO,
      });
    }
  }

  for (let i = 0; i < opts.providerCount; i += 1) {
    const id = `bench_prov_${i}`;
    const reg = regions[i % regions.length];
    const jitterLat = ((i % 20) - 10) * 0.002;
    const jitterLng = (((i >> 4) % 20) - 10) * 0.002;
    providers.push({
      ...provTpl,
      id,
      fullNameAr: `فني ${i}`,
      fullNameEn: `Bench Provider ${i}`,
      email: `bprov${i}@bench.local`,
      phone: `+2012${String(i).padStart(8, '0')}`,
      workRegionIds: [reg.id],
      baseLocation: {
        lat: reg.center.lat + jitterLat,
        lng: reg.center.lng + jitterLng,
      },
      isAvailable: i % 5 !== 4,
    });
    for (let k = 0; k < opts.ledgerMultiplier; k += 1) {
      ledgers.push({
        id: `bled_p_${i}_${k}`,
        userId: id,
        entryType: 'TOP_UP',
        amountEgp: 250,
        referenceId: null,
        idempotencyKey: `bidem_p_${i}_${k}`,
        noteAr: 'شحن',
        noteEn: 'Top-up',
        createdAt: BASE_NOW_ISO,
      });
    }
  }

  for (let i = 0; i < opts.openJobCount; i += 1) {
    const reg = regions[i % regions.length];
    const custId = `bench_cust_${i % Math.max(1, opts.customerCount)}`;
    jobs.push({
      ...jobTpl,
      id: `bench_job_${i}`,
      customerId: custId,
      regionId: reg.id,
      location: { ...reg.center },
      status: 'OPEN',
      expiresAt: new Date(Date.parse(BASE_NOW_ISO) + 60 * 60_000).toISOString(),
    });
  }

  for (let i = 0; i < opts.activeReservationCount; i += 1) {
    const custId = `bench_cust_${i % Math.max(1, opts.customerCount)}`;
    reservations.push({
      id: `bres_${i}`,
      jobId: `bench_job_${i}`,
      customerId: custId,
      grossFeeEgp: 20,
      promotionCoverageEgp: 0,
      reservedAmountEgp: 20,
      promotionCreditId: null,
      status: 'ACTIVE',
      createdAt: BASE_NOW_ISO,
      resolvedAt: null,
    });
  }

  for (let i = 0; i < opts.promoCount; i += 1) {
    const isProv = i % 2 === 0;
    const userId = isProv
      ? `bench_prov_${i % Math.max(1, opts.providerCount)}`
      : `bench_cust_${i % Math.max(1, opts.customerCount)}`;
    promotionCredits.push({
      id: `bpromo_${i}`,
      userId,
      titleAr: 'هدية مطابقة مجانية مؤقتة',
      titleEn: 'Temporary Free-Match Gift Credit',
      targetRole: isProv ? 'PROVIDER' : 'CUSTOMER',
      discountType: 'FREE_MATCH',
      status: 'ACTIVE',
      validFrom: BASE_NOW_ISO,
      expiresAt: new Date(Date.parse(BASE_NOW_ISO) + 7 * 86_400_000).toISOString(),
      usedAt: null,
      matchId: null,
    });
  }

  return {
    ...base,
    customers,
    providers,
    ledgers,
    reservations,
    promotionCredits,
    jobs,
  };
}

async function runSuiteA() {
  console.log('\n=== SUITE A: ALGORITHMIC BEFORE VS AFTER BENCHMARK ===');
  const configs = [
    {
      label: 'Medium (1,000 providers / 10,000 ledgers / 250 jobs)',
      customerCount: 500,
      providerCount: 1000,
      ledgerMultiplier: 6, // 1500 * 6 = 9000 + base
      openJobCount: 250,
      activeReservationCount: 500,
      promoCount: 1000,
    },
    {
      label: 'Heavy (5,000 providers / 50,000 ledgers / 1,000 jobs)',
      customerCount: 2500,
      providerCount: 5000,
      ledgerMultiplier: 7, // 7500 * 7 = 52,500 ledgers
      openJobCount: 1000,
      activeReservationCount: 2500,
      promoCount: 5000,
    },
  ];

  for (const cfg of configs) {
    const state = buildSyntheticState(cfg);
    const targetJob = state.jobs.find((j) => j.id === 'bench_job_0')!;
    const targetProvider = state.providers.find((p) => p.id === 'bench_prov_0')!;
    const openJobs = state.jobs.filter((j) => j.status === 'OPEN' && j.snapshot);

    // 1. Broadcast matcher: findEligibleProvidersForJob (1 job across all providers)
    const t0 = performance.now();
    const legacyOut = legacyFindEligibleProvidersForJob({
      job: targetJob,
      providerGrossFeeEgp: targetJob.snapshot!.providerGrossFeeEgp,
      providers: state.providers,
      ledgers: state.ledgers,
      reservations: state.reservations,
      promotionCredits: state.promotionCredits,
      broadcastFanoutLimit: state.settings.broadcastFanoutLimit,
      nowIso: BASE_NOW_ISO,
    });
    const legacyMatchMs = performance.now() - t0;

    const t1 = performance.now();
    const fastOut = findEligibleProvidersForJob({
      job: targetJob,
      providerGrossFeeEgp: targetJob.snapshot!.providerGrossFeeEgp,
      providers: state.providers,
      ledgers: state.ledgers,
      reservations: state.reservations,
      promotionCredits: state.promotionCredits,
      broadcastFanoutLimit: state.settings.broadcastFanoutLimit,
      nowIso: BASE_NOW_ISO,
    });
    const fastMatchMs = performance.now() - t1;

    // Verify result parity
    if (legacyOut.length !== fastOut.length) {
      throw new Error(`Parity mismatch in Suite A (${cfg.label}): ${legacyOut.length} vs ${fastOut.length}`);
    }

    // 2. Provider Feed: Legacy per-job loop vs findEligibleJobsForProvider
    // For heavy config, sample 50 jobs for legacy to avoid hanging, extrapolate linearly or run exact on medium
    const feedSample = cfg.openJobCount <= 250 ? openJobs : openJobs.slice(0, 100);
    const t2 = performance.now();
    const legacyFeedCount = feedSample.filter(
      (job) =>
        legacyFindEligibleProvidersForJob({
          job,
          providerGrossFeeEgp: job.snapshot!.providerGrossFeeEgp,
          providers: [targetProvider],
          ledgers: state.ledgers,
          reservations: state.reservations,
          promotionCredits: state.promotionCredits,
          broadcastFanoutLimit: 50,
          nowIso: BASE_NOW_ISO,
        }).length > 0
    ).length;
    const legacyFeedSampleMs = performance.now() - t2;
    const legacyFeedScaledMs = (legacyFeedSampleMs / feedSample.length) * openJobs.length;

    const t3 = performance.now();
    const fastFeed = findEligibleJobsForProvider({
      provider: targetProvider,
      jobs: openJobs,
      ledgers: state.ledgers,
      reservations: state.reservations,
      promotionCredits: state.promotionCredits,
      nowIso: BASE_NOW_ISO,
    });
    const fastFeedMs = performance.now() - t3;

    console.log(`\n[${cfg.label}]`);
    console.log(
      `  ledgers=${state.ledgers.length}, providers=${state.providers.length}, openJobs=${openJobs.length}, mem=${JSON.stringify(memMb())}`
    );
    console.log(
      `  findEligibleProvidersForJob: Legacy=${legacyMatchMs.toFixed(2)}ms vs Optimized=${fastMatchMs.toFixed(2)}ms (Speedup ${(legacyMatchMs / Math.max(0.01, fastMatchMs)).toFixed(1)}x)`
    );
    console.log(
      `  Provider Feed (${openJobs.length} jobs): Legacy=${legacyFeedScaledMs.toFixed(2)}ms (${feedSample.length} measured=${legacyFeedSampleMs.toFixed(2)}ms, matches=${legacyFeedCount}) vs Optimized=${fastFeedMs.toFixed(2)}ms (matches=${fastFeed.length}, Speedup ${(legacyFeedScaledMs / Math.max(0.01, fastFeedMs)).toFixed(1)}x)`
    );
  }
}

async function runSuiteB() {
  console.log('\n=== SUITE B: PROGRESSIVE SCALE BENCHMARKS (INDEXED READS VS IMMUTABLE REDUCER WRITES) ===');
  const readScales = [100, 500, 1000, 5000, 10000, 25000, 50000, 100000];

  for (const n of readScales) {
    const startGen = performance.now();
    const state = buildSyntheticState({
      customerCount: Math.ceil(n / 2),
      providerCount: Math.floor(n / 2),
      ledgerMultiplier: 2,
      openJobCount: Math.min(n, 5000),
      activeReservationCount: Math.min(n, 5000),
      promoCount: Math.min(n, 10000),
    });
    const genMs = performance.now() - startGen;

    const tIdx = performance.now();
    const idx = buildFinancialIndex({
      ledgers: state.ledgers,
      reservations: state.reservations,
      promotionCredits: state.promotionCredits,
      nowIso: BASE_NOW_ISO,
    });
    const buildIdxMs = performance.now() - tIdx;

    // Evaluate N wallet summaries + verify invariant book === reserved + available
    const walletSamples: number[] = [];
    let invariantViolations = 0;
    const tW = performance.now();
    for (let i = 0; i < Math.ceil(n / 2); i += 1) {
      const s = performance.now();
      const w = computeWalletSummary({
        userId: `bench_cust_${i}`,
        ledgers: state.ledgers,
        reservations: state.reservations,
        promotionCredits: state.promotionCredits,
        nowIso: BASE_NOW_ISO,
        financialIndex: idx,
      });
      walletSamples.push(performance.now() - s);
      if (Math.round((w.reservedBalanceEgp + w.availableBalanceEgp) * 100) / 100 !== w.bookBalanceEgp) {
        invariantViolations += 1;
      }
    }
    const walletTotalMs = performance.now() - tW;
    const walletOpsPerSec = Math.round((walletSamples.length / Math.max(0.001, walletTotalMs)) * 1000);

    // Single-user temporary free-match gift grant benchmark at scale N
    const tBulk = performance.now();
    const bulkRes = adminGrantPromotionCredit(state, {
      userId: 'bench_cust_0',
      audience: 'BOTH',
      quantity: 2,
      validFrom: BASE_NOW_ISO,
      validTo: new Date(Date.parse(BASE_NOW_ISO) + 7 * 86_400_000).toISOString(),
      note: `Scale test ${n}`,
      nowIso: BASE_NOW_ISO,
    });
    const bulkMs = performance.now() - tBulk;

    // Sequential immutable reducer writes (up to 1,000 ops per tier to measure O(N) array copy curve)
    const writeOps = Math.min(n, 500);
    let writeState = state;
    const writeSamples: number[] = [];
    for (let i = 0; i < writeOps; i += 1) {
      const s = performance.now();
      const res = topUpWallet(writeState, {
        userId: `bench_cust_${i % Math.max(1, Math.ceil(n / 2))}`,
        amountEgp: 50,
        idempotencyKey: `scale_topup_${n}_${i}`,
        nowIso: BASE_NOW_ISO,
      });
      writeSamples.push(performance.now() - s);
      if (res.ok) writeState = res.state;
    }

    const wStats = summarizeLatencies(walletSamples);
    const wrStats = summarizeLatencies(writeSamples);
    console.log(
      `[N=${n.toLocaleString()}] gen=${genMs.toFixed(0)}ms, buildIndex(${state.ledgers.length} ledgers)=${buildIdxMs.toFixed(1)}ms, walletLookups=${walletOpsPerSec.toLocaleString()} ops/s (p95=${wStats.p95Ms}ms, violations=${invariantViolations}), bulkGrant(${bulkRes.ok ? bulkRes.data.grantedCount : 0} users)=${bulkMs.toFixed(1)}ms, immutableTopUp(${writeOps} ops on N-array): avg=${wrStats.avgMs}ms p95=${wrStats.p95Ms}ms, mem=${JSON.stringify(memMb())}`
    );
  }
}

async function runSuiteC() {
  console.log('\n=== SUITE C: CONCURRENCY CONTENTION, RACE CONDITIONS & IDEMPOTENCY ===');
  const stampedeSizes = [100, 500, 1000];
  for (const k of stampedeSizes) {
    let state = buildSyntheticState({
      customerCount: 10,
      providerCount: k,
      ledgerMultiplier: 1,
      openJobCount: 1,
      activeReservationCount: 1,
      promoCount: 0,
    });
    const jobId = 'bench_job_0';
    let winners = 0;
    let rejected = 0;
    const samples: number[] = [];

    for (let i = 0; i < k; i += 1) {
      const s = performance.now();
      const res = acceptJobMatch(state, {
        jobId,
        providerId: `bench_prov_${i}`,
        nowIso: BASE_NOW_ISO,
      });
      samples.push(performance.now() - s);
      if (res.ok) {
        winners += 1;
        state = res.state;
      } else {
        rejected += 1;
      }
    }

    const stats = summarizeLatencies(samples);
    console.log(
      `  Stampede (${k} providers -> 1 job): winners=${winners}, rejected=${rejected}, avg=${stats.avgMs}ms, p95=${stats.p95Ms}ms`
    );
  }

  // 500 duplicate idempotency replays
  let idemState = createInitialMarketplaceState(BASE_NOW_ISO);
  let dupCount = 0;
  for (let i = 0; i < 500; i += 1) {
    const res = topUpWallet(idemState, {
      userId: 'cust_nour',
      amountEgp: 100,
      idempotencyKey: 'stress_idem_key_1',
      nowIso: BASE_NOW_ISO,
    });
    if (res.ok) {
      idemState = res.state;
      if (res.data.duplicate) dupCount += 1;
    }
  }
  const nourWallet = computeWalletSummary({
    userId: 'cust_nour',
    ledgers: idemState.ledgers,
    reservations: idemState.reservations,
    promotionCredits: idemState.promotionCredits,
    nowIso: BASE_NOW_ISO,
  });
  console.log(
    `  Idempotency Replay (500 identical keys): duplicatesIgnored=${dupCount}/499, finalBookBalance=${nourWallet.bookBalanceEgp} EGP`
  );

  // Cancel vs Accept race
  const baseState = createInitialMarketplaceState(BASE_NOW_ISO);
  const pub = createAndOptionallyPublishJob(baseState, {
    customerId: 'cust_nour',
    craftId: 'cat_plumbing',
    activityType: 'SERVICES',
    regionId: 'reg_maadi',
    location: { lat: 29.961, lng: 31.258 },
    addressDetails: 'Maadi Race Test',
    title: 'طلب اختبار سباق الإلغاء',
    description: 'اختبار سباق بين الإلغاء والقبول على نفس الطلب.',
    publishImmediately: true,
    nowIso: BASE_NOW_ISO,
  });
  if (pub.ok) {
    const cancelFirst = customerCancelOpenJob(pub.state, {
      jobId: pub.data.job.id,
      customerId: 'cust_nour',
      nowIso: BASE_NOW_ISO,
    });
    const acceptAfterCancel = cancelFirst.ok
      ? acceptJobMatch(cancelFirst.state, {
          jobId: pub.data.job.id,
          providerId: 'prov_hassan',
          nowIso: BASE_NOW_ISO,
        })
      : null;

    const acceptFirst = acceptJobMatch(pub.state, {
      jobId: pub.data.job.id,
      providerId: 'prov_hassan',
      nowIso: BASE_NOW_ISO,
    });
    const cancelAfterAccept = acceptFirst.ok
      ? customerCancelOpenJob(acceptFirst.state, {
          jobId: pub.data.job.id,
          customerId: 'cust_nour',
          nowIso: BASE_NOW_ISO,
        })
      : null;

    const maint = runFinancialMaintenance(pub.state, {
      nowIso: new Date(Date.parse(BASE_NOW_ISO) + 60 * 60_000).toISOString(),
    });
    console.log(
      `  Cancel vs Accept Race: cancel->accept=${acceptAfterCancel && !acceptAfterCancel.ok ? acceptAfterCancel.code : 'ERR'}, accept->cancel=${cancelAfterAccept && !cancelAfterAccept.ok ? cancelAfterAccept.code : 'ERR'}, maintenanceReleased=${maint.ok ? maint.data.releasedReservationsCount : 0}`
    );
  }
}

async function runSuiteD() {
  console.log('\n=== SUITE D: LOCAL HTTP SERVER BURST TEST (http://localhost:3000) ===');
  try {
    const ping = await fetch('http://localhost:3000/');
    if (!ping.ok) {
      console.log(`  Local server returned status ${ping.status}; skipping HTTP burst.`);
      return;
    }
  } catch (err) {
    console.log(`  Local server unreachable (${(err as Error).message}); skipping HTTP burst.`);
    return;
  }

  const concurrencyLevels = [25, 100, 250, 500, 1000];
  for (const c of concurrencyLevels) {
    const samples: number[] = [];
    let okCount = 0;
    let errCount = 0;
    const tStart = performance.now();

    await Promise.all(
      Array.from({ length: c }, async () => {
        const s = performance.now();
        try {
          const resp = await fetch('http://localhost:3000/');
          await resp.arrayBuffer();
          samples.push(performance.now() - s);
          if (resp.ok) okCount += 1;
          else errCount += 1;
        } catch {
          samples.push(performance.now() - s);
          errCount += 1;
        }
      })
    );

    const totalMs = performance.now() - tStart;
    const rps = Math.round((c / Math.max(0.001, totalMs)) * 1000);
    const stats = summarizeLatencies(samples);
    console.log(
      `  HTTP Burst (${c} concurrent GET /): ok=${okCount}/${c}, err=${errCount}, total=${totalMs.toFixed(1)}ms, throughput=${rps} req/s, p50=${stats.p50Ms}ms, p95=${stats.p95Ms}ms, p99=${stats.p99Ms}ms`
    );
  }
}

async function runSuiteE() {
  console.log('\n=== SUITE E: GEOHASH5 SPATIAL PARTITIONING VS REGION SCAN (10K -> 100K PROVIDERS) ===');
  const scales = [10_000, 50_000, 100_000];
  const base = createInitialMarketplaceState(BASE_NOW_ISO);
  const provTpl = base.providers[0];

  // 60 realistic urban centers distributed across Greater Cairo, Giza, Delta, and Alexandria
  const urbanCenters = Array.from({ length: 60 }, (_, idx) => ({
    lat: 29.85 + (idx % 10) * 0.14,
    lng: 29.9 + Math.floor(idx / 10) * 0.32,
    regionId: base.regions[idx % base.regions.length].id,
  }));

  for (const n of scales) {
    const providers: ProviderProfile[] = [];
    const ledgers: WalletLedgerEntry[] = [];
    for (let i = 0; i < n; i += 1) {
      const hub = urbanCenters[i % urbanCenters.length];
      const lat = hub.lat + (((i % 15) - 7) * 0.0025);
      const lng = hub.lng + ((((i >> 4) % 15) - 7) * 0.0025);
      const id = `geo_prov_${i}`;
      providers.push({
        ...provTpl,
        id,
        workRegionIds: [hub.regionId],
        baseLocation: { lat, lng },
        ...computeGeoFields({ lat, lng }),
        customMatchRadiusMeters: 3500,
        isAvailable: true,
      });
      ledgers.push({
        id: `geo_ldg_${i}`,
        userId: id,
        entryType: 'TOP_UP',
        amountEgp: 200,
        referenceId: null,
        idempotencyKey: `geo_idem_${i}`,
        noteAr: 'شحن',
        noteEn: 'Top-up',
        createdAt: BASE_NOW_ISO,
      });
    }

    const finIdx = buildFinancialIndex({
      ledgers,
      reservations: [],
      promotionCredits: [],
      nowIso: BASE_NOW_ISO,
    });

    const tBuild = performance.now();
    const geoIdx = buildGeoSpatialProviderIndex(providers);
    const buildGeoMs = performance.now() - tBuild;

    const targetJob = {
      craftId: 'cat_plumbing',
      activityType: 'SERVICES' as const,
      regionId: urbanCenters[0].regionId,
      location: { lat: urbanCenters[0].lat, lng: urbanCenters[0].lng },
    };

    const runs = 25;
    const regionSamples: number[] = [];
    const geoSamples: number[] = [];
    let parityOk = true;

    for (let r = 0; r < runs; r += 1) {
      const t0 = performance.now();
      const regionRes = findEligibleProvidersForJob({
        job: targetJob,
        providerGrossFeeEgp: 20,
        providers,
        ledgers,
        reservations: [],
        promotionCredits: [],
        broadcastFanoutLimit: 50,
        nowIso: BASE_NOW_ISO,
        financialIndex: finIdx,
      });
      regionSamples.push(performance.now() - t0);

      const t1 = performance.now();
      const geoRes = findEligibleProvidersForJob({
        job: targetJob,
        providerGrossFeeEgp: 20,
        providers,
        ledgers,
        reservations: [],
        promotionCredits: [],
        broadcastFanoutLimit: 50,
        nowIso: BASE_NOW_ISO,
        financialIndex: finIdx,
        geoProviderIndex: geoIdx,
      });
      geoSamples.push(performance.now() - t1);

      if (
        regionRes.length !== geoRes.length ||
        regionRes.some((m, idx) => m.provider.id !== geoRes[idx]?.provider.id)
      ) {
        parityOk = false;
      }
    }

    const rStats = summarizeLatencies(regionSamples);
    const gStats = summarizeLatencies(geoSamples);
    console.log(
      `  [Providers=${n.toLocaleString()}] geoIndexBuild=${buildGeoMs.toFixed(1)}ms (cells=${geoIdx.byGeohash5.size}), Region+BBox avg=${rStats.avgMs}ms (p95=${rStats.p95Ms}ms) vs Geohash5 avg=${gStats.avgMs}ms (p95=${gStats.p95Ms}ms, Speedup ${(rStats.avgMs / Math.max(0.005, gStats.avgMs)).toFixed(1)}x), exactParity=${parityOk}, mem=${JSON.stringify(memMb())}`
    );
  }
}

async function runSuiteF() {
  console.log('\n=== SUITE F: NORMALIZED STORE O(1) WRITES, CONTENTION RETRY & SHARDED COUNTERS ===');
  const scales = [10_000, 50_000, 100_000];
  for (const n of scales) {
    const state = buildSyntheticState({
      customerCount: Math.ceil(n / 2),
      providerCount: Math.floor(n / 2),
      ledgerMultiplier: 1,
      openJobCount: 200,
      activeReservationCount: 200,
      promoCount: 0,
    });
    const normStore = NormalizedMarketplaceStore.fromMarketplaceState(state);

    const ops = 1000;
    const normSamples: number[] = [];
    for (let i = 0; i < ops; i += 1) {
      const s = performance.now();
      normStore.upsertLedger({
        id: `norm_ldg_${n}_${i}`,
        userId: `bench_cust_${i % Math.ceil(n / 2)}`,
        entryType: 'TOP_UP',
        amountEgp: 50,
        referenceId: null,
        idempotencyKey: `norm_idem_${n}_${i}`,
        noteAr: 'شحن',
        noteEn: 'Top-up',
        createdAt: BASE_NOW_ISO,
      });
      normSamples.push(performance.now() - s);
    }
    const nStats = summarizeLatencies(normSamples);
    const opsPerSec = Math.round((ops / Math.max(0.001, normSamples.reduce((a, b) => a + b, 0))) * 1000);
    console.log(
      `  [NormalizedStore N=${n.toLocaleString()}] 1,000 O(1) incremental ledger writes: avg=${nStats.avgMs}ms, p95=${nStats.p95Ms}ms, p99=${nStats.p99Ms}ms, throughput=${opsPerSec.toLocaleString()} ops/s`
    );
  }

  // Simulated Firestore ABORTED contention stampede + sharded counter write burst (1,000 updates)
  const shards = new Map<string, ProviderCounterShard>();
  let totalRetries = 0;
  let totalCommitted = 0;
  const burstSize = 1000;
  const tShard = performance.now();
  for (let i = 0; i < burstSize; i += 1) {
    const shardId = pickShardId(10, `burst_${i}`);
    let localAttempt = 0;
    const res = await runWithContentionRetry(
      async () => {
        localAttempt += 1;
        // Simulate 15% transient contention on attempt 1
        if (localAttempt === 1 && i % 7 === 0) {
          const err = new Error('aborted') as Error & { code: string };
          err.code = 'aborted';
          throw err;
        }
        const updated = applyCounterShardDelta(
          shards.get(shardId),
          shardId,
          { completedMatchesDelta: 1, ratingSumDelta: (i % 5) + 1, ratingCountDelta: 1 },
          BASE_NOW_ISO
        );
        shards.set(shardId, updated);
        return updated;
      },
      { maxAttempts: 4, baseDelayMs: 1, maxDelayMs: 5, sleep: async () => undefined }
    );
    totalRetries += res.retries;
    totalCommitted += 1;
  }
  const shardMs = performance.now() - tShard;
  const agg = aggregateProviderCounterShards(Array.from(shards.values()));
  console.log(
    `  [ShardedCounters + ContentionRetry] ${burstSize} writes across ${agg.shardCount} shards: committed=${totalCommitted}/${burstSize}, simulatedRetriesRecovered=${totalRetries}, aggMatches=${agg.completedMatchesCount}, aggAvgRating=${agg.ratingAverage}, total=${shardMs.toFixed(1)}ms`
  );
}

async function main() {
  console.log('Sanayee Database, Geospatial & Concurrency Scalability Benchmark');
  console.log(`Node ${process.version} | Start mem=${JSON.stringify(memMb())}`);
  await runSuiteA();
  await runSuiteB();
  await runSuiteC();
  await runSuiteD();
  await runSuiteE();
  await runSuiteF();
  console.log('\nBenchmark complete.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
