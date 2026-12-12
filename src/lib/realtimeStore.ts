import { computeGeoFields, getGeohashCellsForRadius, isValidCoordinate, isValidGeohash } from '../domain/geohash';
import type {
  AppNotification,
  AuditLogEntry,
  CustomerProfile,
  CustomerReservation,
  GeoPoint,
  JobRequest,
  MarketplaceState,
  MatchChatMessage,
  MatchRecord,
  MatchReview,
  PromotionCredit,
  ProviderProfile,
  WalletLedgerEntry,
  WalletSummary,
} from '../domain/types';

/**
 * Normalized Entity Store (O(1) Incremental Updates)
 *
 * Replaces O(N) array cloning on every single-document change with Map-keyed
 * entity tables and maintained secondary indices (geohash5 buckets, per-user
 * ledger sums, active reservations, and per-match chat streams).
 */
export class NormalizedMarketplaceStore {
  public readonly customers = new Map<string, CustomerProfile>();
  public readonly providers = new Map<string, ProviderProfile>();
  public readonly jobs = new Map<string, JobRequest>();
  public readonly matches = new Map<string, MatchRecord>();
  public readonly ledgers = new Map<string, WalletLedgerEntry>();
  public readonly reservations = new Map<string, CustomerReservation>();
  public readonly promotionCredits = new Map<string, PromotionCredit>();
  public readonly chatMessages = new Map<string, MatchChatMessage>();
  public readonly reviews = new Map<string, MatchReview>();
  public readonly notifications = new Map<string, AppNotification>();
  public readonly auditLogs = new Map<string, AuditLogEntry>();

  // Secondary O(1) indices
  private readonly openJobsByGeohash5 = new Map<string, Set<string>>();
  private readonly jobGeohashBucket = new Map<string, string>();
  private readonly bookBalanceByUser = new Map<string, number>();
  private readonly reservedBalanceByUser = new Map<string, number>();
  private readonly activeResCountByUser = new Map<string, number>();
  private readonly messagesByMatch = new Map<string, string[]>();
  private readonly idempotencyKeysByUser = new Map<string, Set<string>>();

  public static fromMarketplaceState(state: MarketplaceState): NormalizedMarketplaceStore {
    const store = new NormalizedMarketplaceStore();
    for (let i = 0; i < state.customers.length; i += 1) {
      store.customers.set(state.customers[i].id, state.customers[i]);
    }
    for (let i = 0; i < state.providers.length; i += 1) {
      store.upsertProvider(state.providers[i]);
    }
    for (let i = 0; i < state.jobs.length; i += 1) {
      store.upsertJob(state.jobs[i]);
    }
    for (let i = 0; i < state.matches.length; i += 1) {
      store.matches.set(state.matches[i].id, state.matches[i]);
    }
    for (let i = 0; i < state.ledgers.length; i += 1) {
      store.upsertLedger(state.ledgers[i]);
    }
    for (let i = 0; i < state.reservations.length; i += 1) {
      store.upsertReservation(state.reservations[i]);
    }
    for (let i = 0; i < state.promotionCredits.length; i += 1) {
      store.promotionCredits.set(state.promotionCredits[i].id, state.promotionCredits[i]);
    }
    for (let i = 0; i < state.chatMessages.length; i += 1) {
      store.upsertChatMessage(state.chatMessages[i]);
    }
    for (let i = 0; i < state.reviews.length; i += 1) {
      store.reviews.set(state.reviews[i].id, state.reviews[i]);
    }
    for (let i = 0; i < state.notifications.length; i += 1) {
      store.notifications.set(state.notifications[i].id, state.notifications[i]);
    }
    for (let i = 0; i < state.auditLogs.length; i += 1) {
      store.auditLogs.set(state.auditLogs[i].id, state.auditLogs[i]);
    }
    return store;
  }

  public upsertProvider(provider: ProviderProfile): void {
    const enriched =
      isValidGeohash(provider.geohash5, 5) && isValidGeohash(provider.geohash6, 6)
        ? provider
        : isValidCoordinate(provider.baseLocation)
        ? { ...provider, ...computeGeoFields(provider.baseLocation) }
        : provider;
    this.providers.set(enriched.id, enriched);
  }

  public upsertJob(job: JobRequest): void {
    const enriched =
      isValidGeohash(job.geohash5, 5) && isValidGeohash(job.geohash6, 6)
        ? job
        : isValidCoordinate(job.location)
        ? { ...job, ...computeGeoFields(job.location) }
        : job;

    const prevBucket = this.jobGeohashBucket.get(enriched.id);
    if (prevBucket) {
      const set = this.openJobsByGeohash5.get(prevBucket);
      if (set) {
        set.delete(enriched.id);
        if (set.size === 0) this.openJobsByGeohash5.delete(prevBucket);
      }
      this.jobGeohashBucket.delete(enriched.id);
    }

    this.jobs.set(enriched.id, enriched);

    if (enriched.status === 'OPEN' && enriched.geohash5) {
      let set = this.openJobsByGeohash5.get(enriched.geohash5);
      if (!set) {
        set = new Set<string>();
        this.openJobsByGeohash5.set(enriched.geohash5, set);
      }
      set.add(enriched.id);
      this.jobGeohashBucket.set(enriched.id, enriched.geohash5);
    }
  }

  public removeJob(jobId: string): boolean {
    const prevBucket = this.jobGeohashBucket.get(jobId);
    if (prevBucket) {
      const set = this.openJobsByGeohash5.get(prevBucket);
      if (set) {
        set.delete(jobId);
        if (set.size === 0) this.openJobsByGeohash5.delete(prevBucket);
      }
      this.jobGeohashBucket.delete(jobId);
    }
    return this.jobs.delete(jobId);
  }

  /**
   * O(1) incremental append/update to user ledger maintaining exact running bookBalance
   * and idempotency key set.
   */
  public upsertLedger(entry: WalletLedgerEntry): boolean {
    const existing = this.ledgers.get(entry.id);
    if (!existing && entry.idempotencyKey) {
      const keys = this.idempotencyKeysByUser.get(entry.userId);
      if (keys?.has(entry.idempotencyKey)) {
        return false; // Duplicate idempotency key rejected in O(1)
      }
    }

    const prevAmount = existing ? existing.amountEgp : 0;
    const delta = entry.amountEgp - prevAmount;
    const prevBook = this.bookBalanceByUser.get(entry.userId) ?? 0;
    this.bookBalanceByUser.set(entry.userId, Math.round((prevBook + delta) * 100) / 100);
    this.ledgers.set(entry.id, entry);

    if (entry.idempotencyKey) {
      let keys = this.idempotencyKeysByUser.get(entry.userId);
      if (!keys) {
        keys = new Set<string>();
        this.idempotencyKeysByUser.set(entry.userId, keys);
      }
      keys.add(entry.idempotencyKey);
    }
    return true;
  }

  public upsertReservation(res: CustomerReservation): void {
    const existing = this.reservations.get(res.id);
    if (existing && existing.status === 'ACTIVE') {
      const prevRes = this.reservedBalanceByUser.get(existing.customerId) ?? 0;
      const prevCnt = this.activeResCountByUser.get(existing.customerId) ?? 0;
      this.reservedBalanceByUser.set(
        existing.customerId,
        Math.max(0, Math.round((prevRes - existing.reservedAmountEgp) * 100) / 100)
      );
      this.activeResCountByUser.set(existing.customerId, Math.max(0, prevCnt - 1));
    }

    this.reservations.set(res.id, res);

    if (res.status === 'ACTIVE') {
      const prevRes = this.reservedBalanceByUser.get(res.customerId) ?? 0;
      const prevCnt = this.activeResCountByUser.get(res.customerId) ?? 0;
      this.reservedBalanceByUser.set(
        res.customerId,
        Math.round((prevRes + res.reservedAmountEgp) * 100) / 100
      );
      this.activeResCountByUser.set(res.customerId, prevCnt + 1);
    }
  }

  public upsertChatMessage(message: MatchChatMessage): void {
    const isNew = !this.chatMessages.has(message.id);
    this.chatMessages.set(message.id, message);
    if (isNew) {
      const list = this.messagesByMatch.get(message.matchId);
      if (list) {
        list.push(message.id);
      } else {
        this.messagesByMatch.set(message.matchId, [message.id]);
      }
    }
  }

  public getWalletSummaryFast(userId: string): WalletSummary {
    const bookBalanceEgp = Math.round((this.bookBalanceByUser.get(userId) ?? 0) * 100) / 100;
    const reservedBalanceEgp = Math.round((this.reservedBalanceByUser.get(userId) ?? 0) * 100) / 100;
    const availableBalanceEgp = Math.max(
      0,
      Math.round((bookBalanceEgp - reservedBalanceEgp) * 100) / 100
    );
    return {
      bookBalanceEgp,
      reservedBalanceEgp,
      availableBalanceEgp,
      activeReservationsCount: this.activeResCountByUser.get(userId) ?? 0,
      activePromotionCreditsCount: 0,
    };
  }

  public queryOpenJobsNearby(center: GeoPoint, radiusMeters: number): JobRequest[] {
    const cells = getGeohashCellsForRadius(center, radiusMeters, 5);
    const seen = new Set<string>();
    const results: JobRequest[] = [];
    for (let i = 0; i < cells.length; i += 1) {
      const ids = this.openJobsByGeohash5.get(cells[i]);
      if (!ids) continue;
      for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        const job = this.jobs.get(id);
        if (job && job.status === 'OPEN') {
          results.push(job);
        }
      }
    }
    return results;
  }

  public getMatchMessages(matchId: string): MatchChatMessage[] {
    const ids = this.messagesByMatch.get(matchId);
    if (!ids) return [];
    const out: MatchChatMessage[] = [];
    for (let i = 0; i < ids.length; i += 1) {
      const m = this.chatMessages.get(ids[i]);
      if (m) out.push(m);
    }
    return out;
  }
}

// =============================================================================
// Scoped Listener Lifecycle Registry (Deduplication, Ref-Counting, Cache TTL)
// =============================================================================

export interface ScopedSubscriptionOptions {
  ttlMs?: number;
  maxLimit?: number;
}

export interface ListenerEntryStats {
  key: string;
  refCount: number;
  lastSyncedAtMs: number;
  updateCount: number;
  ttlMs: number;
  maxLimit: number;
}

interface InternalListenerEntry<T> {
  key: string;
  refCount: number;
  unsubscribeSource: () => void;
  callbacks: Set<(data: T) => void>;
  lastPayload?: T;
  hasPayload: boolean;
  lastSyncedAtMs: number;
  updateCount: number;
  ttlMs: number;
  maxLimit: number;
}

/**
 * Manages scoped real-time subscriptions (`onSnapshot`) across screens:
 * - Deduplicates identical subscription keys across multiple mounted components
 * - Ref-counts active consumers and automatically unsubscribes on unmount
 * - Enforces bounded `maxLimit` caps and tracks cache freshness (`ttlMs`)
 * - Tracks online/reconnection status so views can degrade gracefully offline
 */
export class ScopedListenerManager {
  private readonly entries = new Map<string, InternalListenerEntry<unknown>>();
  private isOnlineState = true;
  private reconnectCount = 0;
  private readonly statusListeners = new Set<(online: boolean) => void>();

  public acquire<T>(
    key: string,
    attachSource: (emit: (payload: T) => void, maxLimit: number) => () => void,
    onData: (payload: T) => void,
    options: ScopedSubscriptionOptions = {}
  ): () => void {
    const ttlMs = Math.max(1_000, options.ttlMs ?? 30_000);
    const maxLimit = Math.max(1, Math.min(100, options.maxLimit ?? 25));

    let entry = this.entries.get(key) as InternalListenerEntry<T> | undefined;

    if (!entry) {
      const callbacks = new Set<(data: T) => void>();
      const newEntry: InternalListenerEntry<T> = {
        key,
        refCount: 0,
        unsubscribeSource: () => undefined,
        callbacks,
        hasPayload: false,
        lastSyncedAtMs: 0,
        updateCount: 0,
        ttlMs,
        maxLimit,
      };
      this.entries.set(key, newEntry as InternalListenerEntry<unknown>);

      const emit = (payload: T) => {
        newEntry.lastPayload = payload;
        newEntry.hasPayload = true;
        newEntry.lastSyncedAtMs = Date.now();
        newEntry.updateCount += 1;
        for (const cb of newEntry.callbacks) {
          cb(payload);
        }
      };

      newEntry.unsubscribeSource = attachSource(emit, maxLimit);
      entry = newEntry;
    }

    entry.refCount += 1;
    entry.callbacks.add(onData);
    if (entry.hasPayload && entry.lastPayload !== undefined) {
      onData(entry.lastPayload);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.entries.get(key) as InternalListenerEntry<T> | undefined;
      if (!current) return;
      current.callbacks.delete(onData);
      current.refCount = Math.max(0, current.refCount - 1);
      if (current.refCount === 0) {
        try {
          current.unsubscribeSource();
        } finally {
          this.entries.delete(key);
        }
      }
    };
  }

  public isStale(key: string, nowMs: number = Date.now()): boolean {
    const entry = this.entries.get(key);
    if (!entry || !entry.hasPayload) return true;
    return nowMs - entry.lastSyncedAtMs > entry.ttlMs;
  }

  public activeCount(): number {
    return this.entries.size;
  }

  public getStats(): ListenerEntryStats[] {
    return Array.from(this.entries.values()).map((e) => ({
      key: e.key,
      refCount: e.refCount,
      lastSyncedAtMs: e.lastSyncedAtMs,
      updateCount: e.updateCount,
      ttlMs: e.ttlMs,
      maxLimit: e.maxLimit,
    }));
  }

  public setOnlineStatus(online: boolean): void {
    if (!this.isOnlineState && online) {
      this.reconnectCount += 1;
    }
    this.isOnlineState = online;
    for (const listener of this.statusListeners) {
      listener(online);
    }
  }

  public getConnectivity(): { isOnline: boolean; reconnectCount: number } {
    return {
      isOnline: this.isOnlineState,
      reconnectCount: this.reconnectCount,
    };
  }

  public subscribeConnectivity(listener: (online: boolean) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public cleanupAll(): void {
    for (const entry of this.entries.values()) {
      try {
        entry.unsubscribeSource();
      } catch {
        // Ignore teardown errors during global cleanup
      }
    }
    this.entries.clear();
  }
}

export const marketplaceListenerManager = new ScopedListenerManager();
