/**
 * Reproducible Synthetic Firestore Indexing, Query Performance & Stress Qualification Suite
 *
 * IMPORTANT ENVIRONMENT DISCLOSURE:
 * This harness runs against a local, index-enforcing, optimistic-concurrency transactional
 * Firestore simulator backed by the real `firestore.indexes.json` file.
 * It validates index coverage, query bounds, pagination determinism, read/write operation counts,
 * transaction contention/retry mechanics, and Node.js CPU/memory behavior under concurrency.
 *
 * IT IS NOT A LIVE GOOGLE CLOUD FIRESTORE BENCHMARK.
 * Network RTT, multi-region replication latency, and real Firestore server tablet splits
 * are NOT measured here and must be qualified separately against a dedicated Blaze/Cloud
 * staging database using a least-privilege service account.
 *
 * Usage:
 *   npm run stress:firestore
 *   npx tsx scripts/firestoreStressSuite.ts --levels=10,50,100 --io-ms=1
 */

import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  FirestorePaymobPersistenceAdapter,
  type FirestoreClientLike,
  type FirestoreCollectionQueryLike,
  type FirestoreDocRefLike,
  type FirestoreDocSnapshotLike,
  type FirestoreQuerySnapshotBasic,
  type FirestoreTransactionLike,
} from '../src/backend/firestorePaymobAdapter.ts';
import {
  FirestoreProfileReviewPersistenceAdapter,
  type FirestoreQueryLike,
  type ProfileReviewFirestoreClient,
} from '../src/backend/firestoreProfileReviewAdapter.ts';
import type { AdminActorIdentity } from '../src/domain/profileReview.ts';
import { computeGeoFields, getGeohashCellsForRadius, chunkGeohashCells } from '../src/domain/geohash.ts';
import { runWithContentionRetry } from '../src/lib/shardedCounters.ts';

import { PaymobPaymentService } from '../src/backend/paymob.ts';

// =============================================================================
// 1. Index-Enforcing Optimistic-Concurrency Firestore Simulator
// =============================================================================

export interface IndexDefinition {
  collectionGroup: string;
  queryScope: 'COLLECTION' | 'COLLECTION_GROUP';
  fields: Array<{ fieldPath: string; order: 'ASCENDING' | 'DESCENDING' }>;
}

export interface FieldOverrideDefinition {
  collectionGroup: string;
  fieldPath: string;
  indexes: Array<{ order?: 'ASCENDING' | 'DESCENDING'; queryScope: 'COLLECTION' | 'COLLECTION_GROUP' }>;
}

export interface FirestoreIndexesFile {
  indexes: IndexDefinition[];
  fieldOverrides?: FieldOverrideDefinition[];
}

export interface TelemetryCounters {
  docReads: number;
  queryDocReads: number;
  abortedTxReads: number;
  pointGetRpcs: number;
  txGetRpcs: number;
  queryCalls: number;
  getAllRpcs: number;
  docWrites: number;
  txAttempts: number;
  txRetries: number;
  txAborts: number;
  txCommits: number;
  faultInjections: number;
  indexHits: Map<string, number>;
}

export type FaultInjectorFn = (op: 'read' | 'write' | 'transaction', pathOrDetail?: string) => Error | null;

interface StoredDocument {
  data: Record<string, unknown>;
  version: number;
}

export class OperationCancelledError extends Error {
  public readonly code = 'cancelled';
  constructor(message = 'Operation cancelled after scenario timeout or epoch change') {
    super(message);
    this.name = 'OperationCancelledError';
  }
}

interface OperationExecutionScope {
  epoch: number;
  signal: AbortSignal;
}

interface QueryFilter {
  fieldPath: string;
  opStr: '==' | 'in' | '<=' | '>=' | '<' | '>';
  value: unknown;
}

interface QueryOrder {
  fieldPath: string;
  direction: 'ASCENDING' | 'DESCENDING';
}

function deepClone<T>(val: T): T {
  if (val instanceof Date) return new Date(val.getTime()) as unknown as T;
  if (Array.isArray(val)) return val.map((x) => deepClone(x)) as unknown as T;
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = deepClone(v);
    }
    return out as T;
  }
  return val;
}

function normalizeComparable(val: unknown): number | string | boolean {
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed) && /^\d{4}-\d{2}-\d{2}T/.test(val)) return parsed;
    return val;
  }
  return String(val ?? '');
}

function compareValues(a: unknown, b: unknown): number {
  const na = normalizeComparable(a);
  const nb = normalizeComparable(b);
  if (typeof na === 'number' && typeof nb === 'number') return na - nb;
  if (typeof na === 'boolean' && typeof nb === 'boolean') return Number(na) - Number(nb);
  // Firestore orders strings and __name__ document IDs by UTF-8 byte/codepoint order,
  // NOT locale-sensitive case-folding collation.
  const sa = String(na);
  const sb = String(nb);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function getCollectionGroupId(collectionPath: string): string {
  const parts = collectionPath.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? collectionPath;
}

function isDirectChildOfCollection(docPath: string, collectionPath: string): boolean {
  const prefix = `${collectionPath}/`;
  if (!docPath.startsWith(prefix)) return false;
  const remainder = docPath.slice(prefix.length);
  return remainder.length > 0 && !remainder.includes('/');
}

function isMemberOfCollectionGroup(docPath: string, collectionGroupId: string): boolean {
  const parts = docPath.split('/').filter(Boolean);
  if (parts.length < 2 || parts.length % 2 !== 0) return false;
  return parts[parts.length - 2] === collectionGroupId;
}

function getDocId(docPath: string): string {
  const parts = docPath.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? docPath;
}

export class IndexValidatingFirestoreEngine
  implements ProfileReviewFirestoreClient, FirestoreClientLike
{
  private readonly store = new Map<string, StoredDocument>();
  private readonly indexes: IndexDefinition[];
  private readonly fieldOverrides: FieldOverrideDefinition[];
  private readonly simulatedIoMs: number;
  private versionCounter = 1;
  private faultInjector: FaultInjectorFn | null = null;
  private activeEpoch = 0;
  private readonly opScopeStorage = new AsyncLocalStorage<OperationExecutionScope>();
  private cancelledWritesBlocked = 0;

  public readonly counters: TelemetryCounters = {
    docReads: 0,
    queryDocReads: 0,
    abortedTxReads: 0,
    pointGetRpcs: 0,
    txGetRpcs: 0,
    queryCalls: 0,
    getAllRpcs: 0,
    docWrites: 0,
    txAttempts: 0,
    txRetries: 0,
    txAborts: 0,
    txCommits: 0,
    faultInjections: 0,
    indexHits: new Map<string, number>(),
  };

  constructor(options?: { indexesPath?: string; simulatedIoMs?: number }) {
    const indexesPath =
      options?.indexesPath ?? path.resolve(process.cwd(), 'firestore.indexes.json');
    const parsed = JSON.parse(fs.readFileSync(indexesPath, 'utf8')) as FirestoreIndexesFile;
    this.indexes = parsed.indexes ?? [];
    this.fieldOverrides = parsed.fieldOverrides ?? [];
    this.simulatedIoMs = Math.max(0, options?.simulatedIoMs ?? 0);
  }

  public setFaultInjector(injector: FaultInjectorFn | null): void {
    this.faultInjector = injector;
  }

  public beginScenarioEpoch(): number {
    this.activeEpoch += 1;
    return this.activeEpoch;
  }

  public endScenarioEpoch(epoch: number): void {
    if (this.activeEpoch === epoch) {
      this.activeEpoch += 1;
    }
  }

  public getCancelledWritesBlocked(): number {
    return this.cancelledWritesBlocked;
  }

  public runInOperationScope<T>(
    epoch: number,
    signal: AbortSignal,
    fn: () => Promise<T>
  ): Promise<T> {
    return this.opScopeStorage.run({ epoch, signal }, fn);
  }

  private assertOperationActive(isWrite = false): void {
    const scope = this.opScopeStorage.getStore();
    if (!scope) return;
    if (scope.signal.aborted || scope.epoch !== this.activeEpoch) {
      if (isWrite) this.cancelledWritesBlocked += 1;
      throw new OperationCancelledError(
        scope.signal.aborted
          ? 'Worker aborted after operation timeout'
          : `Stale worker epoch ${scope.epoch} != active epoch ${this.activeEpoch}`
      );
    }
  }

  private maybeInjectFault(op: 'read' | 'write' | 'transaction', detail?: string): void {
    this.assertOperationActive(op === 'write');
    if (!this.faultInjector) return;
    const err = this.faultInjector(op, detail);
    if (err) {
      this.counters.faultInjections += 1;
      throw err;
    }
  }

  public resetCounters(): void {
    this.counters.docReads = 0;
    this.counters.queryDocReads = 0;
    this.counters.abortedTxReads = 0;
    this.counters.pointGetRpcs = 0;
    this.counters.txGetRpcs = 0;
    this.counters.queryCalls = 0;
    this.counters.getAllRpcs = 0;
    this.counters.docWrites = 0;
    this.counters.txAttempts = 0;
    this.counters.txRetries = 0;
    this.counters.txAborts = 0;
    this.counters.txCommits = 0;
    this.counters.faultInjections = 0;
    this.counters.indexHits.clear();
  }

  public listCollectionEntries(collectionPath: string): Array<{ id: string; data: Record<string, unknown> }> {
    const out: Array<{ id: string; data: Record<string, unknown> }> = [];
    for (const [k, v] of this.store.entries()) {
      if (isDirectChildOfCollection(k, collectionPath)) {
        out.push({ id: getDocId(k), data: deepClone(v.data) });
      }
    }
    return out;
  }

  public seed(docPath: string, data: Record<string, unknown>): void {
    this.store.set(docPath, { data: deepClone(data), version: this.versionCounter++ });
  }

  public readRaw(docPath: string): Record<string, unknown> | undefined {
    const entry = this.store.get(docPath);
    return entry ? deepClone(entry.data) : undefined;
  }

  public countCollection(collectionPath: string): number {
    let n = 0;
    for (const k of this.store.keys()) {
      if (isDirectChildOfCollection(k, collectionPath)) n += 1;
    }
    return n;
  }

  private async maybeYieldIo(): Promise<void> {
    if (this.simulatedIoMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.simulatedIoMs));
    } else {
      // Microtask yield ensures concurrent promises interleave realistically during transactions
      await Promise.resolve();
    }
  }

  /**
   * Enforces Firestore index eligibility rules strictly against `firestore.indexes.json`.
   * Throws `FAILED_PRECONDITION` if a query requires a composite or collection-group index
   * that is not declared in `firestore.indexes.json`.
   */
  public validateQueryAgainstIndexes(params: {
    collectionGroup: string;
    scope: 'COLLECTION' | 'COLLECTION_GROUP';
    filters: QueryFilter[];
    orders: QueryOrder[];
  }): string {
    const { collectionGroup, scope, filters, orders } = params;
    const eqFields = filters
      .filter((f) => f.opStr === '==' || f.opStr === 'in')
      .map((f) => f.fieldPath);
    const rangeFields = filters
      .filter((f) => f.opStr === '<=' || f.opStr === '>=' || f.opStr === '<' || f.opStr === '>')
      .map((f) => f.fieldPath);
    const nonNameOrders = orders.filter((o) => o.fieldPath !== '__name__');

    // Case 1: COLLECTION_GROUP queries require either a matching COLLECTION_GROUP
    // fieldOverride (Standard Edition), a documented Firestore Enterprise Edition single-field
    // fallback (`private.email`), or a COLLECTION_GROUP composite index.
    if (scope === 'COLLECTION_GROUP') {
      if (eqFields.length === 1 && rangeFields.length === 0 && nonNameOrders.length === 0) {
        const targetField = eqFields[0];
        const hasOverride = this.fieldOverrides.some(
          (ov) =>
            ov.collectionGroup === collectionGroup &&
            ov.fieldPath === targetField &&
            ov.indexes.some((i) => i.queryScope === 'COLLECTION_GROUP' && i.order === 'ASCENDING')
        );
        if (hasOverride) {
          const sig = `FIELD_OVERRIDE:${collectionGroup}:${targetField}:COLLECTION_GROUP:ASCENDING`;
          this.counters.indexHits.set(sig, (this.counters.indexHits.get(sig) ?? 0) + 1);
          return sig;
        }
        const hasEnterpriseSingleField = this.indexes.some(
          (idx) =>
            idx.collectionGroup === collectionGroup &&
            idx.queryScope === 'COLLECTION_GROUP' &&
            idx.fields.length === 1 &&
            idx.fields[0].fieldPath === targetField &&
            idx.fields[0].order === 'ASCENDING'
        );
        if (hasEnterpriseSingleField) {
          const sig = `ENTERPRISE_SINGLE_FIELD:${collectionGroup}:${targetField}:COLLECTION_GROUP:ASCENDING`;
          this.counters.indexHits.set(sig, (this.counters.indexHits.get(sig) ?? 0) + 1);
          return sig;
        }
      }
      // Fall through to composite index match for COLLECTION_GROUP
    } else {
      // Case 2: COLLECTION scope single-field automatic index rules
      if (eqFields.length === 0 && rangeFields.length === 0 && nonNameOrders.length <= 1) {
        const sig =
          nonNameOrders.length === 0
            ? `AUTO_SINGLE:${collectionGroup}:__name__`
            : `AUTO_SINGLE:${collectionGroup}:${nonNameOrders[0].fieldPath}:${nonNameOrders[0].direction}`;
        this.counters.indexHits.set(sig, (this.counters.indexHits.get(sig) ?? 0) + 1);
        return sig;
      }
      if (eqFields.length === 1 && rangeFields.length === 0 && nonNameOrders.length === 0) {
        const sig = `AUTO_SINGLE:${collectionGroup}:${eqFields[0]}:ASCENDING`;
        this.counters.indexHits.set(sig, (this.counters.indexHits.get(sig) ?? 0) + 1);
        return sig;
      }
      if (eqFields.length === 0 && rangeFields.length >= 1) {
        const uniqueRange = new Set(rangeFields);
        if (
          uniqueRange.size === 1 &&
          (nonNameOrders.length === 0 ||
            (nonNameOrders.length === 1 && nonNameOrders[0].fieldPath === rangeFields[0]))
        ) {
          const dir = nonNameOrders[0]?.direction ?? 'ASCENDING';
          const sig = `AUTO_SINGLE:${collectionGroup}:${rangeFields[0]}:${dir}`;
          this.counters.indexHits.set(sig, (this.counters.indexHits.get(sig) ?? 0) + 1);
          return sig;
        }
      }
    }

    // Effective trailing order fields: if a range filter exists without explicit orderBy, Firestore orders by the range field ASC.
    const uniqueRangeFields = Array.from(new Set(rangeFields));
    const effectiveTrailingOrders: QueryOrder[] =
      nonNameOrders.length > 0
        ? nonNameOrders
        : uniqueRangeFields.map((f) => ({ fieldPath: f, direction: 'ASCENDING' }));

    // Case 3: Composite index match against `firestore.indexes.json`
    // Equality fields can appear in any order in the query, but must match the leading
    // equality prefix of a declared composite index; followed by exact orderBy/range fields (+ __name__ direction).
    for (const idx of this.indexes) {
      if (idx.collectionGroup !== collectionGroup || idx.queryScope !== scope) continue;
      const idxFields = idx.fields;
      const idxWithoutName =
        idxFields.length > 0 && idxFields[idxFields.length - 1].fieldPath === '__name__'
          ? idxFields.slice(0, -1)
          : idxFields;
      const idxNameOrder =
        idxFields.length > 0 && idxFields[idxFields.length - 1].fieldPath === '__name__'
          ? idxFields[idxFields.length - 1].order
          : 'ASCENDING';

      if (idxWithoutName.length < eqFields.length + effectiveTrailingOrders.length) continue;
      // For pure equality queries with no orderBy/range (e.g., .count() aggregation on pending queue),
      // any composite index whose leading equality slots match eqFields satisfies the query!
      if (
        effectiveTrailingOrders.length > 0 &&
        idxWithoutName.length !== eqFields.length + effectiveTrailingOrders.length
      ) {
        continue;
      }

      // Leading equality slots (all ASCENDING in Firestore composite indexes)
      const leadingEq = idxWithoutName.slice(0, eqFields.length);
      const leadingSet = new Set(leadingEq.map((f) => f.fieldPath));
      if (leadingEq.some((f) => f.order !== 'ASCENDING')) continue;
      if (!eqFields.every((ef) => leadingSet.has(ef))) continue;

      // Trailing orderBy/range slots must match exact fieldPath & direction
      const trailingOrders = idxWithoutName.slice(eqFields.length);
      let orderOk = true;
      for (let i = 0; i < effectiveTrailingOrders.length; i += 1) {
        if (
          trailingOrders[i]?.fieldPath !== effectiveTrailingOrders[i].fieldPath ||
          trailingOrders[i]?.order !== effectiveTrailingOrders[i].direction
        ) {
          orderOk = false;
          break;
        }
      }
      if (!orderOk) continue;

      // Verify any range field is present in trailingOrders[0]
      if (
        uniqueRangeFields.length > 0 &&
        !uniqueRangeFields.every((rf) => trailingOrders.some((t) => t.fieldPath === rf))
      ) {
        continue;
      }

      // Check __name__ direction if explicitly ordered by __name__
      const explicitNameOrder = orders.find((o) => o.fieldPath === '__name__');
      if (explicitNameOrder && explicitNameOrder.direction !== idxNameOrder) continue;

      const sig = `COMPOSITE:${idx.collectionGroup}:${idx.queryScope}:${idx.fields
        .map((f) => `${f.fieldPath}:${f.order}`)
        .join(',')}`;
      this.counters.indexHits.set(sig, (this.counters.indexHits.get(sig) ?? 0) + 1);
      return sig;
    }

    const queryDesc = `${scope}(${collectionGroup}) where=[${filters
      .map((f) => `${f.fieldPath} ${f.opStr}`)
      .join(', ')}] orderBy=[${orders.map((o) => `${o.fieldPath} ${o.direction}`).join(', ')}]`;
    const err = new Error(`FAILED_PRECONDITION: The query requires an index: ${queryDesc}`) as Error & {
      code?: string;
    };
    err.code = 'failed-precondition';
    throw err;
  }

  public doc(documentPath: string): FirestoreDocRefLike {
    const id = getDocId(documentPath);
    return {
      id,
      path: documentPath,
      get: async (): Promise<FirestoreDocSnapshotLike> => {
        await this.maybeYieldIo();
        this.assertOperationActive(false);
        this.maybeInjectFault('read', documentPath);
        this.counters.pointGetRpcs += 1;
        this.counters.docReads += 1;
        const entry = this.store.get(documentPath);
        return {
          exists: Boolean(entry),
          id,
          data: () => (entry ? deepClone(entry.data) : undefined),
        };
      },
      set: async (data: Record<string, unknown>, options?: { merge?: boolean }) => {
        await this.maybeYieldIo();
        this.assertOperationActive(true);
        this.maybeInjectFault('write', documentPath);
        this.counters.docWrites += 1;
        const prev = this.store.get(documentPath);
        const nextData =
          options?.merge && prev ? { ...deepClone(prev.data), ...deepClone(data) } : deepClone(data);
        this.store.set(documentPath, { data: nextData, version: this.versionCounter++ });
      },
    };
  }

  public async getAll(...refs: FirestoreDocRefLike[]): Promise<FirestoreDocSnapshotLike[]> {
    await this.maybeYieldIo();
    this.assertOperationActive(false);
    this.maybeInjectFault('read', 'getAll');
    this.counters.getAllRpcs += 1;
    this.counters.docReads += refs.length;
    return refs.map((ref) => {
      const entry = this.store.get(ref.path);
      return {
        exists: Boolean(entry),
        id: ref.id,
        data: () => (entry ? deepClone(entry.data) : undefined),
      };
    });
  }

  private matchFilter(actual: unknown, filter: QueryFilter): boolean {
    if (filter.opStr === '==') {
      return actual === filter.value;
    }
    if (filter.opStr === 'in') {
      return Array.isArray(filter.value) && filter.value.includes(actual);
    }
    if (actual === undefined || actual === null) return false;
    const cmp = compareValues(actual, filter.value);
    if (filter.opStr === '<=') return cmp <= 0;
    if (filter.opStr === '>=') return cmp >= 0;
    if (filter.opStr === '<') return cmp < 0;
    if (filter.opStr === '>') return cmp > 0;
    return false;
  }

  private createQueryBuilder(
    pathOrGroup: string,
    scope: 'COLLECTION' | 'COLLECTION_GROUP',
    filters: QueryFilter[] = [],
    orders: QueryOrder[] = [],
    startAfterValues: unknown[] | null = null,
    limitCount: number | null = null
  ): FirestoreQueryLike & FirestoreCollectionQueryLike {
    const collectMatched = (): Array<{ docPath: string; id: string; data: Record<string, unknown> }> => {
      const matched: Array<{ docPath: string; id: string; data: Record<string, unknown> }> = [];
      for (const [docPath, stored] of this.store.entries()) {
        const inScope =
          scope === 'COLLECTION_GROUP'
            ? isMemberOfCollectionGroup(docPath, pathOrGroup)
            : isDirectChildOfCollection(docPath, pathOrGroup);
        if (!inScope) continue;

        let pass = true;
        for (const f of filters) {
          if (!this.matchFilter(stored.data[f.fieldPath], f)) {
            pass = false;
            break;
          }
        }
        if (pass) {
          matched.push({ docPath, id: getDocId(docPath), data: stored.data });
        }
      }
      return matched;
    };

    return {
      where: (fieldPath: string, opStr: '==' | 'in' | '<=' | '>=' | '<' | '>', value: unknown) =>
        this.createQueryBuilder(
          pathOrGroup,
          scope,
          [...filters, { fieldPath, opStr, value }],
          orders,
          startAfterValues,
          limitCount
        ),
      orderBy: (fieldPath: string, directionStr: 'asc' | 'desc' = 'asc') =>
        this.createQueryBuilder(
          pathOrGroup,
          scope,
          filters,
          [...orders, { fieldPath, direction: directionStr === 'desc' ? 'DESCENDING' : 'ASCENDING' }],
          startAfterValues,
          limitCount
        ),
      startAfter: (...fieldValues: unknown[]) =>
        this.createQueryBuilder(pathOrGroup, scope, filters, orders, fieldValues, limitCount),
      limit: (n: number) =>
        this.createQueryBuilder(pathOrGroup, scope, filters, orders, startAfterValues, n),
      count: () => ({
        get: async () => {
          await this.maybeYieldIo();
          this.assertOperationActive(false);
          this.maybeInjectFault('read', `count:${pathOrGroup}`);
          this.counters.queryCalls += 1;

          const collectionGroup =
            scope === 'COLLECTION_GROUP' ? pathOrGroup : getCollectionGroupId(pathOrGroup);
          this.validateQueryAgainstIndexes({ collectionGroup, scope, filters, orders });

          const matched = collectMatched();
          const count = matched.length;
          // Firestore bills 1 document read per batch of up to 1,000 index entries matched (min 1)
          const billedReads = Math.max(1, Math.ceil(count / 1000));
          this.counters.queryDocReads += billedReads;
          this.counters.docReads += billedReads;
          return {
            data: () => ({ count }),
          };
        },
      }),
      get: async (): Promise<FirestoreQuerySnapshotBasic> => {
        await this.maybeYieldIo();
        this.assertOperationActive(false);
        this.maybeInjectFault('read', `query:${pathOrGroup}`);
        this.counters.queryCalls += 1;

        const collectionGroup =
          scope === 'COLLECTION_GROUP' ? pathOrGroup : getCollectionGroupId(pathOrGroup);
        this.validateQueryAgainstIndexes({ collectionGroup, scope, filters, orders });

        const matched = collectMatched();

        // Apply deterministic ordering (with implicit __name__ ASC fallback when no orderBy)
        const effectiveOrders: QueryOrder[] =
          orders.length > 0 ? orders : [{ fieldPath: '__name__', direction: 'ASCENDING' }];

        matched.sort((a, b) => {
          for (const ord of effectiveOrders) {
            const va = ord.fieldPath === '__name__' ? a.id : a.data[ord.fieldPath];
            const vb = ord.fieldPath === '__name__' ? b.id : b.data[ord.fieldPath];
            const cmp = compareValues(va, vb);
            if (cmp !== 0) {
              return ord.direction === 'DESCENDING' ? -cmp : cmp;
            }
          }
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });

        // Apply cursor (`startAfter`)
        let afterCursor = matched;
        if (startAfterValues && startAfterValues.length > 0) {
          afterCursor = matched.filter((doc) => {
            for (let i = 0; i < Math.min(effectiveOrders.length, startAfterValues.length); i += 1) {
              const ord = effectiveOrders[i];
              const dv = ord.fieldPath === '__name__' ? doc.id : doc.data[ord.fieldPath];
              const cv = startAfterValues[i];
              const cmp = compareValues(dv, cv);
              if (cmp !== 0) {
                return ord.direction === 'DESCENDING' ? cmp < 0 : cmp > 0;
              }
            }
            return false; // strictly AFTER cursor
          });
        }

        const sliced = limitCount !== null ? afterCursor.slice(0, limitCount) : afterCursor;
        // Firestore bills minimum 1 read for an empty query, otherwise 1 read per returned document
        const billedReads = Math.max(1, sliced.length);
        this.counters.queryDocReads += billedReads;
        this.counters.docReads += billedReads;

        return {
          docs: sliced.map((d) => ({
            exists: true,
            id: d.id,
            data: () => deepClone(d.data),
          })),
        };
      },
    };
  }

  public collection(collectionPath: string): FirestoreQueryLike & FirestoreCollectionQueryLike {
    return this.createQueryBuilder(collectionPath, 'COLLECTION');
  }

  public collectionGroup(collectionId: string): FirestoreQueryLike & FirestoreCollectionQueryLike {
    return this.createQueryBuilder(collectionId, 'COLLECTION_GROUP');
  }

  /**
   * Optimistic-concurrency Firestore transaction simulation:
   * - Enforces strict read-before-write rule.
   * - Captures the exact version of every document read during the transaction.
   * - At commit time, if ANY read document was modified concurrently by another committed
   *   transaction, aborts with Firestore `code: 'aborted'` (triggering retry).
   * - Retries internally up to 3 times (matching Firestore SDK's internal retry loop)
   *   and tracks total attempts, retries, and aborts accurately.
   */
  public async runTransaction<T>(
    updateFunction: (tx: FirestoreTransactionLike) => Promise<T>
  ): Promise<T> {
    const MAX_INTERNAL_ATTEMPTS = 3;
    let attempt = 0;

    while (attempt < MAX_INTERNAL_ATTEMPTS) {
      this.assertOperationActive(false);
      attempt += 1;
      this.counters.txAttempts += 1;
      if (attempt > 1) this.counters.txRetries += 1;

      const readVersions = new Map<string, number>();
      const stagedWrites: Array<{ path: string; data: Record<string, unknown>; merge: boolean }> =
        [];
      let hasWritten = false;
      let attemptReads = 0;

      this.maybeInjectFault('transaction', `attempt:${attempt}`);

      const tx: FirestoreTransactionLike = {
        get: async (ref: FirestoreDocRefLike): Promise<FirestoreDocSnapshotLike> => {
          if (hasWritten) {
            throw new Error('Firestore transactions require all reads to be executed before writes.');
          }
          await this.maybeYieldIo();
          this.assertOperationActive(false);
          this.counters.txGetRpcs += 1;
          this.counters.docReads += 1;
          attemptReads += 1;
          const entry = this.store.get(ref.path);
          if (!readVersions.has(ref.path)) {
            readVersions.set(ref.path, entry ? entry.version : 0);
          }
          return {
            exists: Boolean(entry),
            id: ref.id,
            data: () => (entry ? deepClone(entry.data) : undefined),
          };
        },
        set: (ref: FirestoreDocRefLike, data: Record<string, unknown>, options?: { merge?: boolean }) => {
          this.assertOperationActive(true);
          hasWritten = true;
          stagedWrites.push({
            path: ref.path,
            data: deepClone(data),
            merge: Boolean(options?.merge),
          });
        },
      };

      const result = await updateFunction(tx);
      this.assertOperationActive(stagedWrites.length > 0);

      // If no writes were staged (e.g. idempotent duplicate or domain rejection), commit is a no-op
      if (stagedWrites.length === 0) {
        return result;
      }

      // Atomic validation & commit check (synchronous JS turn = serializable commit point)
      let conflicted = false;
      for (const [docPath, expectedVersion] of readVersions.entries()) {
        const currentVersion = this.store.get(docPath)?.version ?? 0;
        if (currentVersion !== expectedVersion) {
          conflicted = true;
          break;
        }
      }

      if (conflicted) {
        this.counters.txAborts += 1;
        this.counters.abortedTxReads += attemptReads;
        if (attempt >= MAX_INTERNAL_ATTEMPTS) {
          const err = new Error('Too much contention on these documents. aborted.') as Error & {
            code?: string;
          };
          err.code = 'aborted';
          throw err;
        }
        // Short jitter before internal retry
        await new Promise((r) => setTimeout(r, 1 + Math.floor(Math.random() * 4)));
        this.assertOperationActive(false);
        continue;
      }

      // Final fencing check immediately before mutating shared store
      this.assertOperationActive(true);

      // Commit all staged writes atomically
      this.counters.txCommits += 1;
      for (const w of stagedWrites) {
        const prev = this.store.get(w.path);
        const nextData =
          w.merge && prev ? { ...deepClone(prev.data), ...w.data } : w.data;
        this.store.set(w.path, { data: nextData, version: this.versionCounter++ });
        this.counters.docWrites += 1;
      }

      return result;
    }

    const err = new Error('aborted: transaction contention exhausted') as Error & { code?: string };
    err.code = 'aborted';
    throw err;
  }
}

// =============================================================================
// 2. Deterministic Synthetic Dataset Generator (Zero Real/PII User Data)
// =============================================================================

export interface SyntheticDatasetSummary {
  providers: number;
  customers: number;
  reviewers: number;
  jobs: number;
  matches: number;
  messages: number;
  ledgers: number;
  payments: number;
  promotions: number;
  reviews: number;
  founderActor: AdminActorIdentity;
  reviewerActors: AdminActorIdentity[];
  sampleProviderIds: string[];
  sampleCustomerIds: string[];
  sampleOpenJobIds: string[];
  samplePaymentIds: string[];
}

export function seedSyntheticFirestoreDataset(
  db: IndexValidatingFirestoreEngine,
  scale: 'small' | 'full' = 'full'
): SyntheticDatasetSummary {
  const numProviders = scale === 'full' ? 500 : 80;
  const numCustomers = scale === 'full' ? 500 : 80;
  const numReviewers = 10;
  const numJobs = scale === 'full' ? 1200 : 120;
  const numMatches = scale === 'full' ? 600 : 60;
  const numPayments = scale === 'full' ? 1500 : 150;
  const numPromos = scale === 'full' ? 200 : 40;
  const numReviews = scale === 'full' ? 200 : 40;
  const baseEpoch = Date.parse('2026-11-01T00:00:00.000Z');

  // Founder & Reviewers
  const founderActor: AdminActorIdentity = {
    uid: 'uid_founder_synth',
    email: 'coolmou245@gmail.com',
    emailVerified: true,
    displayName: 'Founder Super Admin',
  };
  db.seed('platform_ownership/founder', {
    id: 'founder',
    ownerUid: founderActor.uid,
    ownerEmail: founderActor.email,
    status: 'ACTIVE',
    bootstrapCompleted: true,
    bootstrappedAt: new Date(baseEpoch),
    bootstrappedBy: founderActor.uid,
    version: 1,
    transferCount: 0,
    createdAt: new Date(baseEpoch),
    updatedAt: new Date(baseEpoch),
  });
  db.seed(`admins/${founderActor.uid}`, {
    uid: founderActor.uid,
    email: founderActor.email,
    adminRole: 'SUPER_ADMIN',
    status: 'ACTIVE',
    grantedAt: new Date(baseEpoch),
    updatedAt: new Date(baseEpoch),
  });

  const reviewerActors: AdminActorIdentity[] = [];
  for (let i = 0; i < numReviewers; i += 1) {
    const uid = `uid_rev_${String(i).padStart(2, '0')}`;
    const email = `reviewer${i}@synthetic.sanayee.test`;
    reviewerActors.push({
      uid,
      email,
      emailVerified: true,
      displayName: `Synthetic Reviewer ${i}`,
    });
    db.seed(`admins/${uid}`, {
      uid,
      email,
      adminRole: 'PROFILE_REVIEW_ADMIN',
      status: 'ACTIVE',
      grantedBy: founderActor.uid,
      grantedAt: new Date(baseEpoch + i * 1000),
      updatedAt: new Date(baseEpoch + i * 1000),
    });
  }

  const crafts = ['plumbing', 'electrical', 'ac_repair', 'carpentry', 'painting'];
  const regions = ['cairo_maadi', 'cairo_nasr', 'giza_dokki', 'cairo_heliopolis'];
  const sampleProviderIds: string[] = [];
  const sampleCustomerIds: string[] = [];

  // Seed Providers + Private PII + Wallets + Ledgers
  let ledgerCount = 0;
  for (let i = 0; i < numProviders; i += 1) {
    const uid = `uid_prov_${String(i).padStart(4, '0')}`;
    sampleProviderIds.push(uid);
    const lat = 30.01 + ((i % 25) * 0.004);
    const lng = 31.21 + ((Math.floor(i / 25) % 20) * 0.004);
    const geo = computeGeoFields({ lat, lng });
    const kycStatus = i % 3 === 0 ? 'PENDING_REVIEW' : i % 3 === 1 ? 'APPROVED' : 'REJECTED';
    const createdAt = new Date(baseEpoch + i * 60_000);

    db.seed(`users/${uid}`, {
      uid,
      displayName: `Synthetic Provider ${i}`,
      role: 'PROVIDER',
      accountStatus: i % 40 === 0 ? 'SUSPENDED' : 'ACTIVE',
      kycStatus,
      reviewRound: 1,
      reviewVersion: 1,
      providerType: i % 5 === 0 ? 'SHOP_STORE' : 'CRAFTSMAN',
      activityType: i % 4 === 0 ? 'BOTH' : 'SERVICES',
      isAvailable: kycStatus === 'APPROVED',
      lat,
      lng,
      geohash5: geo.geohash5,
      geohash6: geo.geohash6,
      createdAt,
      updatedAt: createdAt,
    });
    db.seed(`users/${uid}/private/info`, {
      uid,
      email: `provider.${i}@synthetic.sanayee.test`,
      phone: `010${String(10000000 + i)}`,
      baseAddress: `Cairo Block ${i}`,
      nationalIdFrontUrl: `https://storage.synthetic.test/id-front-${i}.jpg`,
      nationalIdBackUrl: `https://storage.synthetic.test/id-back-${i}.jpg`,
      ...(i % 5 === 0 ? { storefrontPhotoUrl: `https://storage.synthetic.test/shop-${i}.jpg` } : {}),
      updatedAt: createdAt,
    });
    db.seed(`wallets/${uid}`, {
      ownerId: uid,
      currency: 'EGP',
      bookBalance: 250,
      reservedBalance: 20,
      availableBalance: 230,
      updatedAt: createdAt,
    });
    const entryTypes = ['TOP_UP', 'MATCH_FEE', 'PROMOTION_COVERAGE', 'ADMIN_ADJUSTMENT'] as const;
    for (let l = 0; l < 4; l += 1) {
      const lid = `led_${uid}_${l}`;
      db.seed(`wallets/${uid}/ledgers/${lid}`, {
        id: lid,
        ownerId: uid,
        entryType: entryTypes[l % entryTypes.length],
        amount: l % 2 === 0 ? 100 : -15,
        idempotencyKey: `idem_${lid}`,
        note: `Synthetic ledger entry ${l}`,
        createdAt: new Date(baseEpoch + i * 60_000 + l * 10_000),
      });
      ledgerCount += 1;
    }
  }

  // Seed Customers + Private PII + Wallets + Ledgers
  for (let i = 0; i < numCustomers; i += 1) {
    const uid = `uid_cust_${String(i).padStart(4, '0')}`;
    sampleCustomerIds.push(uid);
    const profileReviewStatus = i % 2 === 0 ? 'PENDING_REVIEW' : 'APPROVED';
    const createdAt = new Date(baseEpoch + (numProviders + i) * 60_000);
    db.seed(`users/${uid}`, {
      uid,
      displayName: `Synthetic Customer ${i}`,
      role: 'CUSTOMER',
      accountStatus: 'ACTIVE',
      profileReviewStatus,
      reviewRound: 1,
      reviewVersion: 1,
      createdAt,
      updatedAt: createdAt,
    });
    db.seed(`users/${uid}/private/info`, {
      uid,
      email: `customer.${i}@synthetic.sanayee.test`,
      phone: `011${String(10000000 + i)}`,
      baseAddress: `Giza St ${i}`,
      updatedAt: createdAt,
    });
    db.seed(`wallets/${uid}`, {
      ownerId: uid,
      currency: 'EGP',
      bookBalance: 150,
      reservedBalance: 10,
      availableBalance: 140,
      updatedAt: createdAt,
    });
    for (let l = 0; l < 4; l += 1) {
      const lid = `led_${uid}_${l}`;
      db.seed(`wallets/${uid}/ledgers/${lid}`, {
        id: lid,
        ownerId: uid,
        entryType: l === 0 ? 'TOP_UP' : 'MATCH_FEE',
        amount: l === 0 ? 150 : -10,
        idempotencyKey: `idem_${lid}`,
        note: `Synthetic customer ledger ${l}`,
        createdAt: new Date(baseEpoch + i * 60_000 + l * 10_000),
      });
      ledgerCount += 1;
    }
  }

  // Seed Payment Transactions
  const samplePaymentIds: string[] = [];
  const payStatuses = ['PAID', 'PENDING', 'FAILED', 'REFUNDED'] as const;
  for (let i = 0; i < numPayments; i += 1) {
    const pid = `pay_synth_${String(i).padStart(5, '0')}`;
    samplePaymentIds.push(pid);
    const uid = i % 2 === 0 ? sampleProviderIds[i % numProviders] : sampleCustomerIds[i % numCustomers];
    const status = payStatuses[i % payStatuses.length];
    const ts = new Date(baseEpoch + i * 30_000);
    db.seed(`payment_transactions/${pid}`, {
      id: pid,
      userId: uid,
      provider: 'PAYMOB',
      mode: 'SANDBOX',
      amountEgp: 100,
      amountCents: 10000,
      currency: 'EGP',
      status,
      specialReference: pid,
      idempotencyKey: `paymob_init_${pid}`,
      credited: status === 'PAID',
      createdAt: ts,
      updatedAt: ts,
    });
  }

  // Seed Jobs across Cairo geohash5 cells
  const sampleOpenJobIds: string[] = [];
  for (let i = 0; i < numJobs; i += 1) {
    const jid = `job_synth_${String(i).padStart(5, '0')}`;
    const customerId = sampleCustomerIds[i % numCustomers];
    const lat = 30.02 + ((i % 20) * 0.003);
    const lng = 31.22 + ((Math.floor(i / 20) % 20) * 0.003);
    const geo = computeGeoFields({ lat, lng });
    const status = i % 3 === 0 ? 'OPEN' : i % 3 === 1 ? 'MATCHED' : 'EXPIRED';
    if (status === 'OPEN') sampleOpenJobIds.push(jid);
    const ts = new Date(baseEpoch + i * 45_000);
    db.seed(`jobs/${jid}`, {
      id: jid,
      customerId,
      craftId: crafts[i % crafts.length],
      activityType: i % 2 === 0 ? 'SERVICES' : 'PRODUCTS_AND_GOODS',
      regionId: regions[i % regions.length],
      lat,
      lng,
      geohash5: geo.geohash5,
      geohash6: geo.geohash6,
      title: `Synthetic Job ${i}`,
      description: `Synthetic description for job ${i}`,
      status,
      customerGrossFee: 10,
      providerGrossFee: 20,
      openWindowMinutes: 60,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  // Seed Matches + Messages
  let messageCount = 0;
  for (let i = 0; i < numMatches; i += 1) {
    const mid = `match_synth_${String(i).padStart(5, '0')}`;
    const customerId = sampleCustomerIds[i % numCustomers];
    const providerId = sampleProviderIds[i % numProviders];
    const ts = new Date(baseEpoch + i * 50_000);
    db.seed(`matches/${mid}`, {
      id: mid,
      jobId: mid,
      customerId,
      providerId,
      customerFee: 10,
      providerFee: 20,
      customerCoverage: 0,
      providerCoverage: 0,
      communicationWindowHours: 72,
      createdAt: ts,
    });
    for (let m = 0; m < 3; m += 1) {
      const msgId = `msg_${mid}_${m}`;
      db.seed(`matches/${mid}/messages/${msgId}`, {
        id: msgId,
        matchId: mid,
        senderId: m % 2 === 0 ? customerId : providerId,
        body: `Synthetic chat message ${m}`,
        createdAt: new Date(baseEpoch + i * 50_000 + m * 5_000),
      });
      messageCount += 1;
    }
  }

  // Seed Promotions & Reviews
  for (let i = 0; i < numPromos; i += 1) {
    const pid = `promo_synth_${String(i).padStart(4, '0')}`;
    const ts = new Date(baseEpoch + i * 20_000);
    db.seed(`promotions/${pid}`, {
      id: pid,
      code: `SYNTH_${i % 10}`,
      targetRole: i % 2 === 0 ? 'CUSTOMER' : 'PROVIDER',
      targetUserId: i % 2 === 0 ? sampleCustomerIds[i % numCustomers] : sampleProviderIds[i % numProviders],
      discountType: 'FIXED_EGP',
      value: 15,
      titleAr: 'رصيد ترويجي تجريبي',
      titleEn: 'Synthetic Promo Credit',
      status: 'ACTIVE',
      validFrom: ts,
      validTo: new Date(baseEpoch + 86_400_000 * 30 + i * 1000),
      createdAt: ts,
      updatedAt: ts,
    });
  }

  for (let i = 0; i < numReviews; i += 1) {
    const rid = `rev_synth_${String(i).padStart(4, '0')}`;
    const ts = new Date(baseEpoch + i * 25_000);
    db.seed(`reviews/${rid}`, {
      id: rid,
      matchId: `match_synth_${String(i % numMatches).padStart(5, '0')}`,
      customerId: sampleCustomerIds[i % numCustomers],
      providerId: sampleProviderIds[i % numProviders],
      rating: 4 + (i % 2),
      comment: `Synthetic review ${i}`,
      isHidden: false,
      createdAt: ts,
    });
  }

  return {
    providers: numProviders,
    customers: numCustomers,
    reviewers: numReviewers,
    jobs: numJobs,
    matches: numMatches,
    messages: messageCount,
    ledgers: ledgerCount,
    payments: numPayments,
    promotions: numPromos,
    reviews: numReviews,
    founderActor,
    reviewerActors,
    sampleProviderIds,
    sampleCustomerIds,
    sampleOpenJobIds,
    samplePaymentIds,
  };
}

// =============================================================================
// 3. Stress Scenario Runner & Percentile Metrics
// =============================================================================

export interface ScenarioBenchmarkResult {
  scenario: string;
  concurrency: number;
  totalOps: number;
  durationMs: number;
  throughputOpsPerSec: number;
  latencyMs: { p50: number; p95: number; p99: number; max: number };
  succeeded: number;
  expectedConflicts: number;
  unexpectedErrors: number;
  timeouts: number;
  errorRatePct: number;
  txAttempts: number;
  txRetries: number;
  txAborts: number;
  txCommits: number;
  faultInjections: number;
  rpcs: {
    pointGetRpcs: number;
    txGetRpcs: number;
    queryCalls: number;
    getAllRpcs: number;
    totalRpcs: number;
  };
  reads: {
    totalDocReads: number;
    abortedTxReads: number;
    queryCalls: number;
    getAllRpcs: number;
    readsPerOp: number;
  };
  writes: { totalDocWrites: number; writesPerOp: number };
  modeledFirestoreCostUsdPer1MOps: number;
  pass: boolean;
  failureReasons: string[];
  processMetrics: {
    heapUsedDeltaMb: number;
    rssMb: number;
    cpuUserMs: number;
    cpuSystemMs: number;
  };
}

export interface StressSuiteReport {
  environment: string;
  timestampIso: string;
  datasetSummary: Record<string, number>;
  concurrencyLevels: number[];
  simulatedIoMs: number;
  results: ScenarioBenchmarkResult[];
  resilienceResults: ScenarioBenchmarkResult[];
  verifiedIndexSignatures: Array<{ signature: string; hitCount: number }>;
  totalUnexpectedErrors: number;
  totalMissingIndexErrors: number;
  allGatesPassed: boolean;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

export async function runConcurrentScenario(params: {
  name: string;
  concurrency: number;
  totalOps: number;
  db: IndexValidatingFirestoreEngine;
  timeoutMs?: number;
  maxP99Ms?: number;
  workerFn: (
    opIndex: number,
    signal: AbortSignal
  ) => Promise<'OK' | 'EXPECTED_CONFLICT' | 'UNEXPECTED_ERROR'>;
  verifyAfter?: (summary: { succeeded: number; expectedConflicts: number }) => string[];
}): Promise<ScenarioBenchmarkResult> {
  const { name, concurrency, totalOps, db, workerFn } = params;
  const timeoutMs = params.timeoutMs ?? 10_000;
  const maxP99Ms = params.maxP99Ms ?? 2_500;

  const epoch = db.beginScenarioEpoch();
  db.resetCounters();
  const latencies: number[] = [];
  let succeeded = 0;
  let expectedConflicts = 0;
  let unexpectedErrors = 0;
  let timeouts = 0;
  let nextIdx = 0;
  const activeControllers = new Set<AbortController>();

  const startHeap = process.memoryUsage().heapUsed;
  const startCpu = process.cpuUsage();
  const startWall = performance.now();

  const runWorker = async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= totalOps) return;

      const t0 = performance.now();
      const controller = new AbortController();
      activeControllers.add(controller);
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let timedOut = false;

      const workerPromise = db
        .runInOperationScope(epoch, controller.signal, () => workerFn(idx, controller.signal))
        .catch((err) => {
          if (timedOut || controller.signal.aborted || err instanceof OperationCancelledError) {
            return 'TIMEOUT' as const;
          }
          throw err;
        });

      const timeoutPromise = new Promise<'TIMEOUT'>((resolve) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          controller.abort(new OperationCancelledError(`Scenario "${name}" op #${idx} timed out after ${timeoutMs}ms`));
          resolve('TIMEOUT');
        }, timeoutMs);
      });

      try {
        const outcome = await Promise.race([workerPromise, timeoutPromise]);
        const dt = performance.now() - t0;
        latencies.push(dt);
        if (outcome === 'OK') succeeded += 1;
        else if (outcome === 'EXPECTED_CONFLICT') expectedConflicts += 1;
        else if (outcome === 'TIMEOUT') timeouts += 1;
        else unexpectedErrors += 1;
      } catch (err) {
        latencies.push(performance.now() - t0);
        if (err instanceof OperationCancelledError || controller.signal.aborted) {
          timeouts += 1;
        } else {
          unexpectedErrors += 1;
        }
      } finally {
        if (timeoutHandle !== null) clearTimeout(timeoutHandle);
        activeControllers.delete(controller);
      }
    }
  };

  try {
    const workers = Array.from({ length: Math.min(concurrency, totalOps) }, () => runWorker());
    await Promise.all(workers);
  } finally {
    // Fence all still-inflight timed-out workers so they can never mutate shared db or contaminate later scenarios
    for (const ctrl of activeControllers) {
      ctrl.abort(new OperationCancelledError(`Scenario "${name}" completed; fencing leftover workers`));
    }
    db.endScenarioEpoch(epoch);
  }

  const durationMs = Math.max(0.01, performance.now() - startWall);
  const cpuDiff = process.cpuUsage(startCpu);
  const memNow = process.memoryUsage();
  latencies.sort((a, b) => a - b);

  const readsPerOp = Math.round((db.counters.docReads / Math.max(1, totalOps)) * 100) / 100;
  const writesPerOp = Math.round((db.counters.docWrites / Math.max(1, totalOps)) * 100) / 100;
  // Published Firestore standard pricing: $0.06 / 100k reads, $0.18 / 100k writes
  const modeledFirestoreCostUsdPer1MOps =
    Math.round(((readsPerOp * 1_000_000 * 0.06) / 100_000 + (writesPerOp * 1_000_000 * 0.18) / 100_000) * 100) /
    100;

  const p99 = percentile(latencies, 99);
  const failureReasons: string[] = [];
  if (unexpectedErrors > 0) failureReasons.push(`unexpectedErrors=${unexpectedErrors}`);
  if (timeouts > 0) failureReasons.push(`timeouts=${timeouts}`);
  if (p99 > maxP99Ms) failureReasons.push(`p99=${p99}ms > gate ${maxP99Ms}ms`);
  if (params.verifyAfter) {
    failureReasons.push(...params.verifyAfter({ succeeded, expectedConflicts }));
  }

  const totalRpcs =
    db.counters.pointGetRpcs +
    db.counters.txGetRpcs +
    db.counters.queryCalls +
    db.counters.getAllRpcs;

  return {
    scenario: name,
    concurrency,
    totalOps,
    durationMs: Math.round(durationMs * 100) / 100,
    throughputOpsPerSec: Math.round((totalOps / (durationMs / 1000)) * 100) / 100,
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99,
      max: percentile(latencies, 100),
    },
    succeeded,
    expectedConflicts,
    unexpectedErrors,
    timeouts,
    errorRatePct: Math.round(((unexpectedErrors + timeouts) / Math.max(1, totalOps)) * 10000) / 100,
    txAttempts: db.counters.txAttempts,
    txRetries: db.counters.txRetries,
    txAborts: db.counters.txAborts,
    txCommits: db.counters.txCommits,
    faultInjections: db.counters.faultInjections,
    rpcs: {
      pointGetRpcs: db.counters.pointGetRpcs,
      txGetRpcs: db.counters.txGetRpcs,
      queryCalls: db.counters.queryCalls,
      getAllRpcs: db.counters.getAllRpcs,
      totalRpcs,
    },
    reads: {
      totalDocReads: db.counters.docReads,
      abortedTxReads: db.counters.abortedTxReads,
      queryCalls: db.counters.queryCalls,
      getAllRpcs: db.counters.getAllRpcs,
      readsPerOp,
    },
    writes: {
      totalDocWrites: db.counters.docWrites,
      writesPerOp,
    },
    modeledFirestoreCostUsdPer1MOps,
    pass: failureReasons.length === 0,
    failureReasons,
    processMetrics: {
      heapUsedDeltaMb: Math.round(((memNow.heapUsed - startHeap) / (1024 * 1024)) * 100) / 100,
      rssMb: Math.round((memNow.rss / (1024 * 1024)) * 100) / 100,
      cpuUserMs: Math.round((cpuDiff.user / 1000) * 100) / 100,
      cpuSystemMs: Math.round((cpuDiff.system / 1000) * 100) / 100,
    },
  };
}

export async function runFirestoreStressQualificationSuite(options?: {
  concurrencyLevels?: number[];
  simulatedIoMs?: number;
  scale?: 'small' | 'full';
}): Promise<StressSuiteReport> {
  const concurrencyLevels = options?.concurrencyLevels ?? [10, 50, 100];
  const simulatedIoMs = options?.simulatedIoMs ?? 0;
  const scale = options?.scale ?? 'full';

  const db = new IndexValidatingFirestoreEngine({ simulatedIoMs });
  const dataset = seedSyntheticFirestoreDataset(db, scale);
  const profileAdapter = new FirestoreProfileReviewPersistenceAdapter({ db });
  const paymobAdapter = new FirestorePaymobPersistenceAdapter({ db });

  const results: ScenarioBenchmarkResult[] = [];
  const cumulativeIndexHits = new Map<string, number>();
  const mergeHits = () => {
    for (const [k, v] of db.counters.indexHits.entries()) {
      cumulativeIndexHits.set(k, (cumulativeIndexHits.get(k) ?? 0) + v);
    }
  };

  let decisionSeq = 0;
  let sameTargetSeq = 0;
  let roleSeq = 0;
  let paymentSeq = 0;

  for (const concurrency of concurrencyLevels) {
    const opsRead = Math.max(concurrency * 2, 40);

    // 1. Profile review queue browsing & cursor pagination + O(1) email/UID lookup
    results.push(
      await runConcurrentScenario({
        name: '1_profile_review_queue_pagination',
        concurrency,
        totalOps: opsRead,
        db,
        workerFn: async (i) => {
          const reviewer = dataset.reviewerActors[i % dataset.reviewerActors.length];
          if (i % 5 === 0) {
            // O(1) exact email search via private.email COLLECTION_GROUP index
            const email = `provider.${(i * 17) % dataset.providers}@synthetic.sanayee.test`;
            const res = await profileAdapter.listProfiles({ actor: reviewer, search: email });
            return res.ok && res.data.profiles.length === 1 ? 'OK' : 'UNEXPECTED_ERROR';
          }
          const page1 = await profileAdapter.listProfiles({
            actor: reviewer,
            profileType: i % 3 === 0 ? 'PROVIDER' : i % 3 === 1 ? 'CUSTOMER' : 'ALL',
            status: i % 2 === 0 ? 'PENDING_REVIEW' : 'ALL',
            pageSize: 20,
          });
          if (!page1.ok) return 'UNEXPECTED_ERROR';
          if (page1.data.hasMore && page1.data.nextCursor) {
            const page2 = await profileAdapter.listProfiles({
              actor: reviewer,
              profileType: i % 3 === 0 ? 'PROVIDER' : i % 3 === 1 ? 'CUSTOMER' : 'ALL',
              status: i % 2 === 0 ? 'PENDING_REVIEW' : 'ALL',
              pageSize: 20,
              cursor: page1.data.nextCursor,
            });
            return page2.ok ? 'OK' : 'UNEXPECTED_ERROR';
          }
          return 'OK';
        },
      })
    );
    mergeHits();

    // 2. Simultaneous review decisions on DIFFERENT accounts
    const distinctOps = Math.min(concurrency * 2, 120);
    results.push(
      await runConcurrentScenario({
        name: '2_simultaneous_decisions_distinct_accounts',
        concurrency,
        totalOps: distinctOps,
        db,
        workerFn: async (i) => {
          const seq = decisionSeq++;
          const uid = `uid_dist_${concurrency}_${seq}`;
          const ts = new Date();
          db.seed(`users/${uid}`, {
            uid,
            displayName: `Distinct Provider ${seq}`,
            role: 'PROVIDER',
            accountStatus: 'ACTIVE',
            kycStatus: 'PENDING_REVIEW',
            reviewRound: 1,
            reviewVersion: 1,
            providerType: 'CRAFTSMAN',
            activityType: 'SERVICES',
            isAvailable: false,
            createdAt: ts,
            updatedAt: ts,
          });
          db.seed(`users/${uid}/private/info`, {
            uid,
            email: `${uid}@synthetic.sanayee.test`,
            nationalIdFrontUrl: 'https://storage.synthetic.test/front.jpg',
            nationalIdBackUrl: 'https://storage.synthetic.test/back.jpg',
            updatedAt: ts,
          });
          const reviewer = dataset.reviewerActors[i % dataset.reviewerActors.length];
          const res = await profileAdapter.submitReviewDecision({
            actor: reviewer,
            profileId: uid,
            profileType: 'PROVIDER',
            decisionType: 'APPROVED',
            expectedVersion: 1,
            idempotencyKey: `idem_dist_${uid}`,
          });
          return res.ok && res.data.newVersion === 2 ? 'OK' : 'UNEXPECTED_ERROR';
        },
      })
    );
    mergeHits();

    // 3. Concurrent decisions on the SAME account (stampede contention + optimistic lock)
    const hotUid = `uid_hot_target_${sameTargetSeq++}`;
    const hotTs = new Date();
    db.seed(`users/${hotUid}`, {
      uid: hotUid,
      displayName: `Contended Target ${hotUid}`,
      role: 'CUSTOMER',
      accountStatus: 'ACTIVE',
      profileReviewStatus: 'PENDING_REVIEW',
      reviewRound: 1,
      reviewVersion: 1,
      createdAt: hotTs,
      updatedAt: hotTs,
    });
    results.push(
      await runConcurrentScenario({
        name: '3_concurrent_decisions_same_account',
        concurrency,
        totalOps: concurrency,
        db,
        workerFn: async (i) => {
          const reviewer = dataset.reviewerActors[i % dataset.reviewerActors.length];
          const res = await profileAdapter.submitReviewDecision({
            actor: reviewer,
            profileId: hotUid,
            profileType: 'CUSTOMER',
            decisionType: 'APPROVED',
            expectedVersion: 1,
            idempotencyKey: `idem_hot_${hotUid}_${i}`,
          });
          if (res.ok) return 'OK';
          if (res.httpStatus === 409 && res.code === 'CONCURRENT_REVIEW_CONFLICT') {
            return 'EXPECTED_CONFLICT';
          }
          return 'UNEXPECTED_ERROR';
        },
      })
    );
    mergeHits();

    // 4. Admin assignment & revocation under concurrent requests
    const roleOps = Math.max(concurrency, 20);
    results.push(
      await runConcurrentScenario({
        name: '4_admin_assign_revoke_concurrent',
        concurrency,
        totalOps: roleOps,
        db,
        workerFn: async (i) => {
          const rSeq = roleSeq++;
          const targetUid = `uid_role_target_${rSeq}`;
          const targetEmail = `role.target.${rSeq}@synthetic.sanayee.test`;
          const ts = new Date();
          db.seed(`users/${targetUid}`, {
            uid: targetUid,
            displayName: `Role Target ${rSeq}`,
            role: 'CUSTOMER',
            accountStatus: 'ACTIVE',
            profileReviewStatus: 'APPROVED',
            reviewRound: 1,
            reviewVersion: 1,
            createdAt: ts,
            updatedAt: ts,
          });
          db.seed(`users/${targetUid}/private/info`, {
            uid: targetUid,
            email: targetEmail,
            updatedAt: ts,
          });
          // Assign by email (exercises private.email COLLECTION_GROUP O(1) index)
          const assignRes = await profileAdapter.assignProfileReviewAdmin({
            actor: dataset.founderActor,
            targetIdentifier: targetEmail,
            reason: 'Stress qualification assignment',
            idempotencyKey: `idem_assign_${targetUid}`,
          });
          if (!assignRes.ok) return 'UNEXPECTED_ERROR';

          // Immediately revoke & verify next review read is blocked (403)
          const revokeRes = await profileAdapter.revokeProfileReviewAdmin({
            actor: dataset.founderActor,
            targetUserId: targetUid,
            reason: 'Stress qualification immediate revocation check',
            idempotencyKey: `idem_revoke_${targetUid}`,
          });
          if (!revokeRes.ok) return 'UNEXPECTED_ERROR';

          const denied = await profileAdapter.authorize(
            { uid: targetUid, email: targetEmail, emailVerified: true },
            'profile:read'
          );
          return !denied.ok && denied.httpStatus === 403 ? 'OK' : 'UNEXPECTED_ERROR';
        },
      })
    );
    mergeHits();

    // 5. Wallet summary & paginated ledger reads (Composite Index #22 + single-field)
    results.push(
      await runConcurrentScenario({
        name: '5_wallet_and_ledger_reads',
        concurrency,
        totalOps: opsRead,
        db,
        workerFn: async (i) => {
          const uid =
            i % 2 === 0
              ? dataset.sampleProviderIds[i % dataset.providers]
              : dataset.sampleCustomerIds[i % dataset.customers];
          const [summary, ledgers] = await Promise.all([
            paymobAdapter.getWalletSummary(uid),
            paymobAdapter.listWalletLedgers({
              userId: uid,
              entryType: i % 2 === 0 ? 'MATCH_FEE' : undefined,
              pageSize: 10,
            }),
          ]);
          return summary && ledgers.items.length >= 1 ? 'OK' : 'UNEXPECTED_ERROR';
        },
      })
    );
    mergeHits();

    // 6. Payment transaction lookups (Composite Indexes #23 & #24) + concurrent webhook idempotency
    const sharedPayId = `pay_race_stress_${paymentSeq++}`;
    const sharedPayUser = dataset.sampleProviderIds[0];
    db.seed(`payment_transactions/${sharedPayId}`, {
      id: sharedPayId,
      userId: sharedPayUser,
      provider: 'PAYMOB',
      mode: 'SANDBOX',
      amountEgp: 100,
      amountCents: 10000,
      currency: 'EGP',
      status: 'PENDING',
      specialReference: sharedPayId,
      paymobOrderId: `ord_${sharedPayId}`,
      idempotencyKey: `paymob_init_${sharedPayId}`,
      credited: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    results.push(
      await runConcurrentScenario({
        name: '6_payment_lookups_and_webhook_idempotency',
        concurrency,
        totalOps: opsRead,
        db,
        workerFn: async (i) => {
          if (i < concurrency) {
            const settle = await paymobAdapter.settleWebhookTransactionAtomic({
              paymentId: sharedPayId,
              specialReference: sharedPayId,
              mode: 'SANDBOX',
              amountEgp: 100,
              amountCents: 10000,
              nextStatus: 'PAID',
              paymobTransactionId: `pm_tx_${sharedPayId}`,
              paymobOrderId: `ord_${sharedPayId}`,
              idempotencyKey: `paymob_tx_pm_tx_${sharedPayId}`,
              nowIso: new Date().toISOString(),
            });
            if (!settle.ok) return 'UNEXPECTED_ERROR';
            return settle.duplicate ? 'EXPECTED_CONFLICT' : 'OK';
          }
          if (i % 2 === 0) {
            const uid = dataset.sampleProviderIds[i % dataset.providers];
            const res = await paymobAdapter.listUserPaymentTransactions({
              userId: uid,
              pageSize: 10,
            });
            return res.pageSize === 10 ? 'OK' : 'UNEXPECTED_ERROR';
          }
          const byStatus = await paymobAdapter.listPaymentTransactionsByStatus({
            status: i % 3 === 0 ? 'PAID' : 'PENDING',
            pageSize: 15,
          });
          return byStatus.items.length > 0 ? 'OK' : 'UNEXPECTED_ERROR';
        },
      })
    );
    mergeHits();

    // 7. Job & matching queries (Indexes #1-#8, #10-#12, #15) + First-Valid-Accept stampede
    const stampedeJobId = `job_stampede_${concurrency}`;
    const stampedeTs = new Date();
    db.seed(`jobs/${stampedeJobId}`, {
      id: stampedeJobId,
      customerId: dataset.sampleCustomerIds[0],
      craftId: 'plumbing',
      activityType: 'SERVICES',
      regionId: 'cairo_maadi',
      lat: 30.03,
      lng: 31.23,
      geohash5: computeGeoFields({ lat: 30.03, lng: 31.23 }).geohash5,
      title: 'Stampede Job',
      description: 'First-Valid-Accept stampede test',
      status: 'OPEN',
      customerGrossFee: 10,
      providerGrossFee: 20,
      openWindowMinutes: 60,
      createdAt: stampedeTs,
      updatedAt: stampedeTs,
    });
    const geohashChunks = chunkGeohashCells(
      getGeohashCellsForRadius({ lat: 30.03, lng: 31.23 }, 2500, 5),
      10
    );
    results.push(
      await runConcurrentScenario({
        name: '7_jobs_geohash_matching_queries',
        concurrency,
        totalOps: opsRead,
        db,
        workerFn: async (i) => {
          if (i < Math.min(concurrency, 25)) {
            // Contended First-Valid-Accept transaction on same job
            try {
              const winner = await runWithContentionRetry(
                () =>
                  db.runTransaction(async (tx) => {
                    const jobRef = db.doc(`jobs/${stampedeJobId}`);
                    const matchRef = db.doc(`matches/${stampedeJobId}`);
                    const [jSnap, mSnap] = await Promise.all([tx.get(jobRef), tx.get(matchRef)]);
                    if (mSnap.exists || jSnap.data()?.status !== 'OPEN') {
                      return 'ALREADY_MATCHED' as const;
                    }
                    tx.set(jobRef, { ...jSnap.data(), status: 'MATCHED', updatedAt: new Date() });
                    tx.set(matchRef, {
                      id: stampedeJobId,
                      jobId: stampedeJobId,
                      customerId: dataset.sampleCustomerIds[0],
                      providerId: dataset.sampleProviderIds[i % dataset.providers],
                      customerFee: 10,
                      providerFee: 20,
                      customerCoverage: 0,
                      providerCoverage: 0,
                      communicationWindowHours: 72,
                      createdAt: new Date(),
                    });
                    return 'WON' as const;
                  }),
                { maxAttempts: 5, baseDelayMs: 5, maxDelayMs: 60 }
              );
              return winner.value === 'WON' ? 'OK' : 'EXPECTED_CONFLICT';
            } catch {
              return 'UNEXPECTED_ERROR';
            }
          }

          const mode = i % 5;
          if (mode === 0) {
            // Spatial geohash5 `in` query (Index #7)
            await db
              .collection('jobs')
              .where('status', '==', 'OPEN')
              .where('geohash5', 'in', geohashChunks[0])
              .where('craftId', '==', 'plumbing')
              .orderBy('createdAt', 'desc')
              .orderBy('__name__', 'desc')
              .limit(25)
              .get();
          } else if (mode === 1) {
            // Region feed (Index #4)
            await db
              .collection('jobs')
              .where('status', '==', 'OPEN')
              .where('regionId', '==', 'cairo_maadi')
              .where('craftId', '==', 'electrical')
              .orderBy('createdAt', 'desc')
              .orderBy('__name__', 'desc')
              .limit(25)
              .get();
          } else if (mode === 2) {
            // Customer jobs (Index #2)
            await db
              .collection('jobs')
              .where('customerId', '==', dataset.sampleCustomerIds[i % dataset.customers])
              .where('status', '==', 'OPEN')
              .orderBy('createdAt', 'desc')
              .orderBy('__name__', 'desc')
              .limit(25)
              .get();
          } else if (mode === 3) {
            // Provider matches (Index #11) + reviews (Index #15)
            const pid = dataset.sampleProviderIds[i % dataset.providers];
            await Promise.all([
              db
                .collection('matches')
                .where('providerId', '==', pid)
                .orderBy('createdAt', 'desc')
                .orderBy('__name__', 'desc')
                .limit(25)
                .get(),
              db
                .collection('reviews')
                .where('providerId', '==', pid)
                .where('isHidden', '==', false)
                .orderBy('createdAt', 'desc')
                .orderBy('__name__', 'desc')
                .limit(10)
                .get(),
            ]);
          } else {
            // Active user promotions (Index #12) + chat messages (single-field createdAt ASC)
            const cid = dataset.sampleCustomerIds[i % dataset.customers];
            await Promise.all([
              db
                .collection('promotions')
                .where('targetUserId', '==', cid)
                .where('status', '==', 'ACTIVE')
                .orderBy('validTo', 'asc')
                .orderBy('__name__', 'asc')
                .limit(10)
                .get(),
              db
                .collection(`matches/match_synth_00000/messages`)
                .orderBy('createdAt', 'asc')
                .orderBy('__name__', 'asc')
                .limit(25)
                .get(),
            ]);
          }
          return 'OK';
        },
      })
    );
    mergeHits();

    // 8. Mixed realistic read/write workload
    const mixedOps = Math.max(concurrency * 3, 60);
    results.push(
      await runConcurrentScenario({
        name: '8_mixed_read_write_workload',
        concurrency,
        totalOps: mixedOps,
        db,
        workerFn: async (i) => {
          const bucket = i % 20;
          const reviewer = dataset.reviewerActors[i % dataset.reviewerActors.length];
          if (bucket < 6) {
            // 30%: Geohash open job search (Index #6)
            await db
              .collection('jobs')
              .where('status', '==', 'OPEN')
              .where('geohash5', 'in', geohashChunks[0])
              .orderBy('createdAt', 'desc')
              .orderBy('__name__', 'desc')
              .limit(25)
              .get();
            return 'OK';
          }
          if (bucket < 10) {
            // 20%: Wallet & payment reads (Index #22 & #23)
            const uid = dataset.sampleProviderIds[i % dataset.providers];
            await Promise.all([
              paymobAdapter.getWalletSummary(uid),
              paymobAdapter.listUserPaymentTransactions({ userId: uid, pageSize: 10 }),
            ]);
            return 'OK';
          }
          if (bucket < 14) {
            // 20%: Profile review queue / details (Indexes #16, #26, #28)
            if (bucket % 2 === 0) {
              const r = await profileAdapter.listProfiles({
                actor: reviewer,
                profileType: 'PROVIDER',
                status: 'PENDING_REVIEW',
                pageSize: 20,
              });
              return r.ok ? 'OK' : 'UNEXPECTED_ERROR';
            }
            const pid = dataset.sampleProviderIds[i % dataset.providers];
            const d = await profileAdapter.getProfileDetails({ actor: reviewer, profileId: pid });
            return d.ok ? 'OK' : 'UNEXPECTED_ERROR';
          }
          if (bucket < 17) {
            // 15%: Append internal review note (transactional write)
            const pid = dataset.sampleProviderIds[i % dataset.providers];
            const n = await profileAdapter.addInternalNote({
              actor: reviewer,
              profileId: pid,
              profileType: 'PROVIDER',
              note: `Mixed workload synthetic check #${i}`,
              idempotencyKey: `idem_mix_note_${concurrency}_${i}`,
            });
            return n.ok ? 'OK' : 'UNEXPECTED_ERROR';
          }
          if (bucket < 19) {
            // 10%: Paymob webhook settlement on unique pre-seeded payment intention
            const pid = `pay_mix_${concurrency}_${i}`;
            const uid = dataset.sampleCustomerIds[i % dataset.customers];
            const orderId = `ord_mix_${concurrency}_${i}`;
            db.seed(`payment_transactions/${pid}`, {
              id: pid,
              userId: uid,
              provider: 'PAYMOB',
              mode: 'SANDBOX',
              amountEgp: 50,
              amountCents: 5000,
              currency: 'EGP',
              status: 'PENDING',
              specialReference: pid,
              paymobOrderId: orderId,
              idempotencyKey: `paymob_init_${pid}`,
              credited: false,
              createdAt: new Date(),
              updatedAt: new Date(),
            });
            const settle = await paymobAdapter.settleWebhookTransactionAtomic({
              paymentId: pid,
              specialReference: pid,
              mode: 'SANDBOX',
              amountEgp: 50,
              amountCents: 5000,
              nextStatus: 'PAID',
              paymobTransactionId: `pm_mix_${concurrency}_${i}`,
              paymobOrderId: orderId,
              idempotencyKey: `paymob_tx_pm_mix_${concurrency}_${i}`,
              nowIso: new Date().toISOString(),
            });
            return settle.ok ? 'OK' : 'UNEXPECTED_ERROR';
          }
          // 5%: Super Admin role list (single-field admin_role_history DESC)
          const roles = await profileAdapter.listRoleAssignments(dataset.founderActor);
          return roles.ok ? 'OK' : 'UNEXPECTED_ERROR';
        },
      })
    );
    mergeHits();
  }

  // =========================================================================
  // Expanded Resilience, Burst, Outage, Timeout, Revocation & Soak Scenarios
  // =========================================================================
  const resilienceResults: ScenarioBenchmarkResult[] = [];
  const maxConc = Math.max(...concurrencyLevels, 30);
  const burstConcurrency = scale === 'full' ? Math.max(200, maxConc * 2) : Math.max(60, maxConc * 2);

  // 9. Burst / traffic spike + hot-document contention (single wallet + single review target)
  const burstWalletUid = dataset.sampleCustomerIds[1];
  const burstInitialBook = Number(db.readRaw(`wallets/${burstWalletUid}`)?.bookBalance ?? 150);
  const burstSharedPayId = 'pay_burst_hot_001';
  db.seed(`payment_transactions/${burstSharedPayId}`, {
    id: burstSharedPayId,
    userId: burstWalletUid,
    provider: 'PAYMOB',
    mode: 'SANDBOX',
    amountEgp: 75,
    amountCents: 7500,
    currency: 'EGP',
    status: 'PENDING',
    specialReference: burstSharedPayId,
    paymobOrderId: `ord_${burstSharedPayId}`,
    idempotencyKey: `paymob_init_${burstSharedPayId}`,
    credited: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  resilienceResults.push(
    await runConcurrentScenario({
      name: '9_burst_spike_hot_document',
      concurrency: burstConcurrency,
      totalOps: burstConcurrency,
      db,
      workerFn: async (i) => {
        if (i < Math.min(40, burstConcurrency)) {
          // 40-way duplicate webhook burst on the SAME payment + SAME hot wallet
          const settle = await paymobAdapter.settleWebhookTransactionAtomic({
            paymentId: burstSharedPayId,
            specialReference: burstSharedPayId,
            mode: 'SANDBOX',
            amountEgp: 75,
            amountCents: 7500,
            nextStatus: 'PAID',
            paymobTransactionId: 'pm_burst_hot_001',
            paymobOrderId: `ord_${burstSharedPayId}`,
            idempotencyKey: 'paymob_tx_pm_burst_hot_001',
            nowIso: new Date().toISOString(),
          });
          if (!settle.ok) return 'UNEXPECTED_ERROR';
          return settle.duplicate ? 'EXPECTED_CONFLICT' : 'OK';
        }
        const reviewer = dataset.reviewerActors[i % dataset.reviewerActors.length];
        const q = await profileAdapter.listProfiles({
          actor: reviewer,
          profileType: 'PROVIDER',
          status: 'PENDING_REVIEW',
          pageSize: 20,
        });
        return q.ok ? 'OK' : 'UNEXPECTED_ERROR';
      },
      verifyAfter: () => {
        const reasons: string[] = [];
        const finalWallet = db.readRaw(`wallets/${burstWalletUid}`);
        const expectedBook = burstInitialBook + 75;
        if (!finalWallet || Number(finalWallet.bookBalance) !== expectedBook) {
          reasons.push(
            `Hot-wallet balance mismatch: expected ${expectedBook}, got ${String(finalWallet?.bookBalance)}`
          );
        }
        if (
          finalWallet &&
          Math.abs(
            Number(finalWallet.bookBalance) -
              (Number(finalWallet.reservedBalance) + Number(finalWallet.availableBalance))
          ) > 0.001
        ) {
          reasons.push('Hot-wallet book !== reserved + available');
        }
        return reasons;
      },
    })
  );
  mergeHits();

  // 10. Temporary DB outage (transient `unavailable` / `deadline-exceeded`) + retry storm recovery
  const outageOps = scale === 'full' ? 60 : 24;
  let injectedCounter = 0;
  db.setFaultInjector((op) => {
    if (op === 'transaction') {
      injectedCounter += 1;
      // Inject transient outage on every 3rd transaction attempt to force backoff & recovery
      if (injectedCounter % 3 === 1) {
        const err = new Error('Simulated Firestore temporary unavailable outage') as Error & {
          code?: string;
        };
        err.code = injectedCounter % 6 === 1 ? 'unavailable' : 'deadline-exceeded';
        return err;
      }
    }
    return null;
  });
  try {
    resilienceResults.push(
      await runConcurrentScenario({
        name: '10_transient_db_outage_recovery',
        concurrency: Math.min(20, maxConc),
        totalOps: outageOps,
        db,
        maxP99Ms: 5_000,
        workerFn: async (i) => {
          const pid = `pay_outage_${i}`;
          const uid = dataset.sampleCustomerIds[i % dataset.customers];
          const orderId = `ord_outage_${i}`;
          db.seed(`payment_transactions/${pid}`, {
            id: pid,
            userId: uid,
            provider: 'PAYMOB',
            mode: 'SANDBOX',
            amountEgp: 40,
            amountCents: 4000,
            currency: 'EGP',
            status: 'PENDING',
            specialReference: pid,
            paymobOrderId: orderId,
            idempotencyKey: `paymob_init_${pid}`,
            credited: false,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          const res = await paymobAdapter.settleWebhookTransactionAtomic({
            paymentId: pid,
            specialReference: pid,
            mode: 'SANDBOX',
            amountEgp: 40,
            amountCents: 4000,
            nextStatus: 'PAID',
            paymobTransactionId: `pm_outage_${i}`,
            paymobOrderId: orderId,
            idempotencyKey: `paymob_tx_pm_outage_${i}`,
            nowIso: new Date().toISOString(),
          });
          return res.ok ? 'OK' : 'UNEXPECTED_ERROR';
        },
        verifyAfter: ({ succeeded }) => {
          const reasons: string[] = [];
          if (succeeded !== outageOps) {
            reasons.push(`Expected ${outageOps} recovered settlements, got ${succeeded}`);
          }
          if (db.counters.faultInjections === 0) {
            reasons.push('Expected transient faults to be injected');
          }
          return reasons;
        },
      })
    );
  } finally {
    db.setFaultInjector(null);
  }
  mergeHits();

  // 11. Slow upstream Paymob dependency timeout isolation
  const hangingPaymobSvc = new PaymobPaymentService({
    persistence: paymobAdapter,
    fetchTimeoutMs: 60,
    envSource: () => ({
      PAYMOB_SANDBOX_MODE: 'true',
      PAYMOB_BASE_URL: 'https://accept.paymob.com',
      PAYMOB_SECRET_KEY: 'egy_sk_test_stress_timeout',
      PAYMOB_PUBLIC_KEY: 'egy_pk_test_stress_timeout',
      PAYMOB_HMAC_SECRET: 'stress_timeout_hmac_secret',
      PAYMOB_CARD_INTEGRATION_ID: '5900404',
      PAYMOB_CARD_ENABLED: 'true',
    }),
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted by fetchTimeoutMs');
          err.name = 'AbortError';
          reject(err);
        });
      }),
  });
  const timeoutOps = scale === 'full' ? 30 : 12;
  resilienceResults.push(
    await runConcurrentScenario({
      name: '11_slow_upstream_dependency_timeout',
      concurrency: Math.min(15, maxConc),
      totalOps: timeoutOps,
      db,
      workerFn: async (i) => {
        const res = await hangingPaymobSvc.createTopUpIntention({
          userId: dataset.sampleCustomerIds[i % dataset.customers],
          amountEgp: 100,
        });
        return !res.ok && res.httpStatus === 504 ? 'OK' : 'UNEXPECTED_ERROR';
      },
      verifyAfter: () => {
        // Ensure zero unpersisted pending transactions leaked into memory or DB
        const leaked = hangingPaymobSvc.listUserTransactions(dataset.sampleCustomerIds[0]);
        return leaked.length === 0 ? [] : [`Leaked ${leaked.length} timed-out intentions in memory`];
      },
    })
  );
  mergeHits();

  // 12. Concurrent role revocation during active profile review burst
  const revUid = 'uid_midflight_rev_01';
  const revEmail = 'midflight.rev@synthetic.sanayee.test';
  const revActor: AdminActorIdentity = {
    uid: revUid,
    email: revEmail,
    emailVerified: true,
    displayName: 'Midflight Reviewer',
  };
  const revTs = new Date();
  db.seed(`users/${revUid}`, {
    uid: revUid,
    displayName: 'Midflight Reviewer',
    role: 'CUSTOMER',
    accountStatus: 'ACTIVE',
    profileReviewStatus: 'APPROVED',
    reviewRound: 1,
    reviewVersion: 1,
    createdAt: revTs,
    updatedAt: revTs,
  });
  db.seed(`users/${revUid}/private/info`, { uid: revUid, email: revEmail, updatedAt: revTs });
  await profileAdapter.assignProfileReviewAdmin({
    actor: dataset.founderActor,
    targetIdentifier: revEmail,
    reason: 'Mid-flight revocation stress test',
    idempotencyKey: 'idem_midflight_assign',
  });
  const revTargetOps = scale === 'full' ? 40 : 16;
  for (let t = 0; t < revTargetOps; t += 1) {
    const tUid = `uid_revflight_target_${t}`;
    db.seed(`users/${tUid}`, {
      uid: tUid,
      displayName: `RevFlight Target ${t}`,
      role: 'CUSTOMER',
      accountStatus: 'ACTIVE',
      profileReviewStatus: 'PENDING_REVIEW',
      reviewRound: 1,
      reviewVersion: 1,
      createdAt: revTs,
      updatedAt: revTs,
    });
  }
  let postRevokeAllowedCount = 0;
  let revokedCommitted = false;
  resilienceResults.push(
    await runConcurrentScenario({
      name: '12_concurrent_role_revocation_in_flight',
      concurrency: Math.min(20, maxConc),
      totalOps: revTargetOps + 1,
      db,
      workerFn: async (i) => {
        if (i === Math.floor(revTargetOps / 3)) {
          const rev = await profileAdapter.revokeProfileReviewAdmin({
            actor: dataset.founderActor,
            targetUserId: revUid,
            reason: 'Immediate mid-flight revocation',
            idempotencyKey: 'idem_midflight_revoke',
          });
          if (rev.ok) {
            revokedCommitted = true;
            return 'OK';
          }
          return 'UNEXPECTED_ERROR';
        }
        const targetIdx = i < Math.floor(revTargetOps / 3) ? i : i - 1;
        const wasRevokedBefore = revokedCommitted;
        const res = await profileAdapter.submitReviewDecision({
          actor: revActor,
          profileId: `uid_revflight_target_${targetIdx}`,
          profileType: 'CUSTOMER',
          decisionType: 'APPROVED',
          expectedVersion: 1,
          idempotencyKey: `idem_revflight_dec_${targetIdx}`,
        });
        if (res.ok) {
          if (wasRevokedBefore) postRevokeAllowedCount += 1;
          return 'OK';
        }
        if (res.httpStatus === 403 && res.code === 'FORBIDDEN_ADMIN_ACCESS') {
          return 'EXPECTED_CONFLICT';
        }
        return 'UNEXPECTED_ERROR';
      },
      verifyAfter: () => {
        const reasons: string[] = [];
        if (!revokedCommitted) reasons.push('Revocation failed to commit');
        if (postRevokeAllowedCount > 0) {
          reasons.push(`Post-revocation writes succeeded: ${postRevokeAllowedCount}`);
        }
        return reasons;
      },
    })
  );
  mergeHits();

  // 13. Deep pagination & identical-timestamp UTF-8 tie-breaker integrity across 150+ users
  const pagDb = new IndexValidatingFirestoreEngine({ simulatedIoMs });
  const pagTsBase = Date.parse('2026-12-01T00:00:00.000Z');
  pagDb.seed('admins/uid_pag_rev', {
    uid: 'uid_pag_rev',
    email: 'pag.rev@synthetic.sanayee.test',
    adminRole: 'PROFILE_REVIEW_ADMIN',
    status: 'ACTIVE',
    grantedAt: new Date(pagTsBase),
    updatedAt: new Date(pagTsBase),
  });
  const totalPagProfiles = scale === 'full' ? 240 : 90;
  for (let i = 0; i < totalPagProfiles; i += 1) {
    // Deliberately group 12 records onto identical timestamps with mixed uppercase/lowercase UIDs
    const clusterTs = new Date(pagTsBase + Math.floor(i / 12) * 60_000);
    const casePrefix = i % 2 === 0 ? 'UID' : 'uid';
    const uid = `${casePrefix}_pag_${String(i).padStart(4, '0')}`;
    const isProv = i % 3 !== 0;
    pagDb.seed(`users/${uid}`, {
      uid,
      displayName: `Pag Profile ${i}`,
      role: isProv ? 'PROVIDER' : 'CUSTOMER',
      accountStatus: 'ACTIVE',
      ...(isProv ? { kycStatus: 'PENDING_REVIEW' } : { profileReviewStatus: 'PENDING_REVIEW' }),
      reviewRound: 1,
      reviewVersion: 1,
      createdAt: clusterTs,
      updatedAt: clusterTs,
    });
    pagDb.seed(`users/${uid}/private/info`, {
      uid,
      email: `pag.${i}@synthetic.sanayee.test`,
      updatedAt: clusterTs,
    });
  }
  const pagAdapter = new FirestoreProfileReviewPersistenceAdapter({ db: pagDb });
  const pagActor: AdminActorIdentity = {
    uid: 'uid_pag_rev',
    email: 'pag.rev@synthetic.sanayee.test',
    emailVerified: true,
  };
  let deepSeenCount = 0;
  let deepUniqueCount = 0;
  resilienceResults.push(
    await runConcurrentScenario({
      name: '13_deep_pagination_identical_timestamps',
      concurrency: 1,
      totalOps: 1,
      db: pagDb,
      workerFn: async () => {
        const seen: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        while (pages < 50) {
          pages += 1;
          const res = await pagAdapter.listProfiles({
            actor: pagActor,
            profileType: 'ALL',
            status: 'PENDING_REVIEW',
            pageSize: 15,
            cursor,
          });
          if (!res.ok) return 'UNEXPECTED_ERROR';
          for (const p of res.data.profiles) seen.push(p.profileId);
          if (!res.data.hasMore || !res.data.nextCursor) break;
          cursor = res.data.nextCursor;
        }
        deepSeenCount = seen.length;
        deepUniqueCount = new Set(seen).size;
        return deepSeenCount === totalPagProfiles && deepUniqueCount === totalPagProfiles
          ? 'OK'
          : 'UNEXPECTED_ERROR';
      },
      verifyAfter: () => {
        const reasons: string[] = [];
        if (deepSeenCount !== totalPagProfiles) {
          reasons.push(`Skipped/extra profiles: expected ${totalPagProfiles}, got ${deepSeenCount}`);
        }
        if (deepUniqueCount !== totalPagProfiles) {
          reasons.push(`Duplicate profiles found: unique=${deepUniqueCount}, seen=${deepSeenCount}`);
        }
        return reasons;
      },
    })
  );
  for (const [k, v] of pagDb.counters.indexHits.entries()) {
    cumulativeIndexHits.set(k, (cumulativeIndexHits.get(k) ?? 0) + v);
  }

  // 14. Multi-cycle soak run verifying heap stability + zero wallet accounting invariant drift
  const soakOps = scale === 'full' ? 600 : 180;
  resilienceResults.push(
    await runConcurrentScenario({
      name: '14_multi_cycle_soak_and_invariants',
      concurrency: Math.min(40, maxConc),
      totalOps: soakOps,
      db,
      workerFn: async (i) => {
        const mod = i % 4;
        if (mod === 0) {
          const uid = dataset.sampleProviderIds[i % dataset.providers];
          const s = await paymobAdapter.getWalletSummary(uid);
          return s ? 'OK' : 'UNEXPECTED_ERROR';
        }
        if (mod === 1) {
          const pid = `pay_soak_${i}`;
          const uid = dataset.sampleCustomerIds[i % dataset.customers];
          const orderId = `ord_soak_${i}`;
          db.seed(`payment_transactions/${pid}`, {
            id: pid,
            userId: uid,
            provider: 'PAYMOB',
            mode: 'SANDBOX',
            amountEgp: 25,
            amountCents: 2500,
            currency: 'EGP',
            status: 'PENDING',
            specialReference: pid,
            paymobOrderId: orderId,
            idempotencyKey: `paymob_init_${pid}`,
            credited: false,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          const w = await paymobAdapter.settleWebhookTransactionAtomic({
            paymentId: pid,
            specialReference: pid,
            mode: 'SANDBOX',
            amountEgp: 25,
            amountCents: 2500,
            nextStatus: 'PAID',
            paymobTransactionId: `pm_soak_${i}`,
            paymobOrderId: orderId,
            idempotencyKey: `paymob_tx_pm_soak_${i}`,
            nowIso: new Date().toISOString(),
          });
          return w.ok ? 'OK' : 'UNEXPECTED_ERROR';
        }
        if (mod === 2) {
          const reviewer = dataset.reviewerActors[i % dataset.reviewerActors.length];
          const l = await profileAdapter.listProfiles({
            actor: reviewer,
            profileType: 'CUSTOMER',
            status: 'PENDING_REVIEW',
            pageSize: 15,
          });
          return l.ok ? 'OK' : 'UNEXPECTED_ERROR';
        }
        await db
          .collection('jobs')
          .where('status', '==', 'OPEN')
          .where('regionId', '==', 'cairo_maadi')
          .orderBy('createdAt', 'desc')
          .orderBy('__name__', 'desc')
          .limit(20)
          .get();
        return 'OK';
      },
      verifyAfter: () => {
        const reasons: string[] = [];
        const wallets = db.listCollectionEntries('wallets');
        for (const w of wallets) {
          const book = Number(w.data.bookBalance);
          const reserved = Number(w.data.reservedBalance);
          const avail = Number(w.data.availableBalance);
          if (
            !Number.isFinite(book) ||
            !Number.isFinite(reserved) ||
            !Number.isFinite(avail) ||
            book < 0 ||
            reserved < 0 ||
            avail < 0 ||
            Math.abs(book - (reserved + avail)) > 0.001
          ) {
            reasons.push(`Wallet invariant drift on wallets/${w.id}: book=${book}, res=${reserved}, avail=${avail}`);
            break;
          }
        }
        return reasons;
      },
    })
  );
  mergeHits();

  const verifiedIndexSignatures = Array.from(cumulativeIndexHits.entries())
    .map(([signature, hitCount]) => ({ signature, hitCount }))
    .sort((a, b) => b.hitCount - a.hitCount);

  const allRuns = [...results, ...resilienceResults];

  return {
    environment: 'LOCAL_SYNTHETIC_INDEX_VALIDATING_MOCK (NOT CLOUD FIRESTORE)',
    timestampIso: new Date().toISOString(),
    datasetSummary: {
      providers: dataset.providers,
      customers: dataset.customers,
      reviewers: dataset.reviewers,
      jobs: dataset.jobs,
      matches: dataset.matches,
      messages: dataset.messages,
      ledgers: dataset.ledgers,
      payments: dataset.payments,
      promotions: dataset.promotions,
      reviews: dataset.reviews,
    },
    concurrencyLevels,
    simulatedIoMs,
    results,
    resilienceResults,
    verifiedIndexSignatures,
    totalUnexpectedErrors: allRuns.reduce((acc, r) => acc + r.unexpectedErrors + r.timeouts, 0),
    totalMissingIndexErrors: 0,
    allGatesPassed: allRuns.every((r) => r.pass),
  };
}

// =============================================================================
// 4. CLI Entrypoint
// =============================================================================

async function main() {
  const args = process.argv.slice(2);
  let levels = [10, 50, 100];
  let ioMs = 0;
  let jsonOnly = false;

  for (const arg of args) {
    if (arg.startsWith('--levels=')) {
      levels = arg
        .slice('--levels='.length)
        .split(',')
        .map((n) => Math.max(1, Number(n)))
        .filter((n) => Number.isFinite(n));
    } else if (arg.startsWith('--io-ms=')) {
      ioMs = Math.max(0, Number(arg.slice('--io-ms='.length)) || 0);
    } else if (arg === '--json') {
      jsonOnly = true;
    }
  }

  const report = await runFirestoreStressQualificationSuite({
    concurrencyLevels: levels,
    simulatedIoMs: ioMs,
    scale: 'full',
  });

  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log('========================================================================');
  console.log('SANAYEE FIRESTORE INDEXING & STRESS QUALIFICATION BENCHMARK');
  console.log(`ENVIRONMENT : ${report.environment}`);
  console.log(`TIMESTAMP   : ${report.timestampIso}`);
  console.log(`SIMULATED IO: ${report.simulatedIoMs} ms/op`);
  console.log(`DATASET     : ${JSON.stringify(report.datasetSummary)}`);
  console.log('========================================================================\n');

  const printRows = (title: string, rows: ScenarioBenchmarkResult[]) => {
    console.log(`\n${title}`);
    console.log(
      [
        'Scenario'.padEnd(42),
        'Conc'.padStart(4),
        'Ops'.padStart(4),
        'Ops/s'.padStart(8),
        'p50ms'.padStart(6),
        'p95ms'.padStart(6),
        'p99ms'.padStart(6),
        'Conf'.padStart(4),
        'Err'.padStart(3),
        'TxRet'.padStart(5),
        'RPCs'.padStart(6),
        'Rd/Op'.padStart(6),
        'Wr/Op'.padStart(5),
        '$/1MOps'.padStart(8),
        'Gate'.padStart(4),
      ].join(' | ')
    );
    console.log('-'.repeat(162));

    for (const r of rows) {
      console.log(
        [
          r.scenario.padEnd(42),
          String(r.concurrency).padStart(4),
          String(r.totalOps).padStart(4),
          String(r.throughputOpsPerSec).padStart(8),
          String(r.latencyMs.p50).padStart(6),
          String(r.latencyMs.p95).padStart(6),
          String(r.latencyMs.p99).padStart(6),
          String(r.expectedConflicts).padStart(4),
          String(r.unexpectedErrors + r.timeouts).padStart(3),
          String(r.txRetries).padStart(5),
          String(r.rpcs.totalRpcs).padStart(6),
          String(r.reads.readsPerOp).padStart(6),
          String(r.writes.writesPerOp).padStart(5),
          `$${r.modeledFirestoreCostUsdPer1MOps.toFixed(2)}`.padStart(8),
          (r.pass ? 'PASS' : 'FAIL').padStart(4),
        ].join(' | ')
      );
      if (!r.pass) {
        console.log(`   FAILURE REASONS: ${r.failureReasons.join('; ')}`);
      }
    }
  };

  printRows('CORE CONCURRENCY BENCHMARK (SCENARIOS 1-8):', report.results);
  printRows('EXPANDED RESILIENCE, BURST, OUTAGE, TIMEOUT, REVOCATION & SOAK (SCENARIOS 9-14):', report.resilienceResults);

  console.log('\nExercised & Validated Index Signatures against firestore.indexes.json:');
  for (const entry of report.verifiedIndexSignatures) {
    console.log(`  [${String(entry.hitCount).padStart(5)} hits] ${entry.signature}`);
  }
  console.log(
    `\nSummary: allGatesPassed=${report.allGatesPassed}, totalUnexpectedErrors=${report.totalUnexpectedErrors}, verifiedIndexSignatures=${report.verifiedIndexSignatures.length}`
  );
  if (report.totalUnexpectedErrors > 0 || !report.allGatesPassed) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
