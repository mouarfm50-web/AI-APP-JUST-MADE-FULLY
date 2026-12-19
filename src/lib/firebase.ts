import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  reauthenticateWithPopup,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  type User,
} from 'firebase/auth';
import { getStorage } from 'firebase/storage';
import {
  getFirestore,
  collection,
  doc,
  documentId,
  getCountFromServer,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  startAfter,
  where,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  type DocumentData,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };
import { calculateDistanceMeters } from '../domain/eligibility';
import {
  chunkGeohashCells,
  dedupeById,
  getGeohashCellsForRadius,
  isValidCoordinate,
} from '../domain/geohash';
import {
  aggregateProviderCounterShards,
  type AggregatedProviderCounters,
  type ProviderCounterShard,
} from './shardedCounters';
import { marketplaceListenerManager } from './realtimeStore';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const storage = getStorage(app);
const googleProvider = new GoogleAuthProvider();

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export interface CloudSyncResult {
  synced: boolean;
  count?: number;
  reason?: 'UNAUTHENTICATED' | 'UNVERIFIED_EMAIL' | 'REQUIRES_ADMIN_OR_BACKEND' | 'ERROR';
  errorMessage?: string;
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function resolveVerifiedAdminRole(
  user: User | null
): Promise<'SUPER_ADMIN' | 'ADMIN' | 'PROFILE_REVIEW_ADMIN' | null> {
  if (!user || !user.emailVerified) return null;
  try {
    const [snap, userSnap] = await Promise.all([
      getDoc(doc(db, 'admins', user.uid)),
      getDoc(doc(db, 'users', user.uid)),
    ]);
    if (!snap.exists()) return null;
    if (userSnap.exists() && userSnap.data()?.accountStatus !== 'ACTIVE') return null;

    const data = snap.data();
    // Fail closed (P0-03): explicit ACTIVE status and explicit valid adminRole are mandatory
    if (data.status !== 'ACTIVE') return null;

    if (data.adminRole === 'SUPER_ADMIN') {
      const founderSnap = await getDoc(doc(db, 'platform_ownership', 'founder'));
      if (!founderSnap.exists()) return null;
      const founderData = founderSnap.data();
      if (founderData.status !== 'ACTIVE' || founderData.ownerUid !== user.uid) {
        return null;
      }
      return 'SUPER_ADMIN';
    }

    if (data.adminRole === 'ADMIN' || data.adminRole === 'PROFILE_REVIEW_ADMIN') {
      return data.adminRole;
    }
    return null;
  } catch {
    return null;
  }
}

export async function checkIsVerifiedAdmin(user: User | null): Promise<boolean> {
  const role = await resolveVerifiedAdminRole(user);
  return role === 'SUPER_ADMIN' || role === 'ADMIN';
}

export async function signInWithGoogle(): Promise<{ user: User | null; error?: string }> {
  try {
    const result = await signInWithPopup(auth, googleProvider);
    return { user: result.user };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Google Sign-In failed';
    console.error('Google Sign-In failed:', error);
    return { user: null, error: message };
  }
}

export async function reauthenticateWithGoogle(): Promise<{
  ok: boolean;
  user: User | null;
  idToken?: string;
  error?: string;
}> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    return { ok: false, user: null, error: 'UNAUTHENTICATED' };
  }
  try {
    const result = await reauthenticateWithPopup(currentUser, googleProvider);
    const idToken = await result.user.getIdToken(true);
    return { ok: true, user: result.user, idToken };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Google re-authentication failed';
    console.error('Google re-authentication failed:', error);
    return { ok: false, user: null, error: message };
  }
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

export function subscribeToAuth(callback: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, callback);
}

// =============================================================================
// Scalable Bounded & Cursor-Paginated Firestore Query Layer (Enterprise-Safe)
// =============================================================================

export interface CursorPage<T> {
  items: T[];
  nextCursor: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
}

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 50;

function clampPageSize(pageSize?: number): number {
  if (!pageSize || !Number.isFinite(pageSize)) return DEFAULT_PAGE_SIZE;
  return Math.max(1, Math.min(MAX_PAGE_SIZE, Math.round(pageSize)));
}

async function runBoundedCursorQuery<T>(params: {
  path: string;
  baseConstraints: QueryConstraint[];
  orderField: string;
  orderDirection?: 'asc' | 'desc';
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
}): Promise<CursorPage<T>> {
  const safeLimit = clampPageSize(params.pageSize);
  const dir = params.orderDirection ?? 'desc';
  const constraints: QueryConstraint[] = [
    ...params.baseConstraints,
    orderBy(params.orderField, dir),
    orderBy(documentId(), dir),
    ...(params.cursor ? [startAfter(params.cursor)] : []),
    limit(safeLimit + 1),
  ];

  try {
    const snap = await getDocs(query(collection(db, params.path), ...constraints));
    const hasMore = snap.docs.length > safeLimit;
    const pageDocs = hasMore ? snap.docs.slice(0, safeLimit) : snap.docs;
    const items = pageDocs.map((d) => ({ id: d.id, ...d.data() }) as T);
    return {
      items,
      nextCursor: pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null,
      hasMore,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, params.path);
  }
}

export async function fetchOpenJobsFeedPage(params: {
  regionId: string;
  craftId?: string;
  activityType?: 'SERVICES' | 'PRODUCTS_AND_GOODS';
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
}): Promise<CursorPage<Record<string, unknown>>> {
  if (!auth.currentUser) return { items: [], nextCursor: null, hasMore: false };
  const baseConstraints: QueryConstraint[] = [
    where('status', '==', 'OPEN'),
    where('regionId', '==', params.regionId),
  ];
  if (params.craftId) {
    baseConstraints.push(where('craftId', '==', params.craftId));
    if (params.activityType) {
      baseConstraints.push(where('activityType', '==', params.activityType));
    }
  }
  return runBoundedCursorQuery({
    path: 'jobs',
    baseConstraints,
    orderField: 'createdAt',
    orderDirection: 'desc',
    pageSize: params.pageSize,
    cursor: params.cursor,
  });
}

export async function fetchCustomerJobsPage(params: {
  customerId: string;
  status?: 'DRAFT' | 'OPEN' | 'MATCHED' | 'EXPIRED';
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
}): Promise<CursorPage<Record<string, unknown>>> {
  if (!auth.currentUser) return { items: [], nextCursor: null, hasMore: false };
  const baseConstraints: QueryConstraint[] = [where('customerId', '==', params.customerId)];
  if (params.status) {
    baseConstraints.push(where('status', '==', params.status));
  }
  return runBoundedCursorQuery({
    path: 'jobs',
    baseConstraints,
    orderField: 'createdAt',
    orderDirection: 'desc',
    pageSize: params.pageSize,
    cursor: params.cursor,
  });
}

export async function fetchUserMatchesPage(params: {
  userId: string;
  role: 'CUSTOMER' | 'PROVIDER';
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
}): Promise<CursorPage<Record<string, unknown>>> {
  if (!auth.currentUser) return { items: [], nextCursor: null, hasMore: false };
  const field = params.role === 'CUSTOMER' ? 'customerId' : 'providerId';
  return runBoundedCursorQuery({
    path: 'matches',
    baseConstraints: [where(field, '==', params.userId)],
    orderField: 'createdAt',
    orderDirection: 'desc',
    pageSize: params.pageSize,
    cursor: params.cursor,
  });
}

export async function fetchMatchMessagesPage(params: {
  matchId: string;
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
}): Promise<CursorPage<Record<string, unknown>>> {
  if (!auth.currentUser) return { items: [], nextCursor: null, hasMore: false };
  return runBoundedCursorQuery({
    path: `matches/${params.matchId}/messages`,
    baseConstraints: [],
    orderField: 'createdAt',
    orderDirection: 'asc',
    pageSize: params.pageSize,
    cursor: params.cursor,
  });
}

export async function fetchWalletLedgersPage(params: {
  userId: string;
  entryType?: 'TOP_UP' | 'MATCH_FEE' | 'PROMOTION_COVERAGE' | 'TECHNICAL_REFUND' | 'ADMIN_ADJUSTMENT';
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
}): Promise<CursorPage<Record<string, unknown>>> {
  if (!auth.currentUser) return { items: [], nextCursor: null, hasMore: false };
  const baseConstraints: QueryConstraint[] = params.entryType
    ? [where('entryType', '==', params.entryType)]
    : [];
  return runBoundedCursorQuery({
    path: `wallets/${params.userId}/ledgers`,
    baseConstraints,
    orderField: 'createdAt',
    orderDirection: 'desc',
    pageSize: params.pageSize,
    cursor: params.cursor,
  });
}

export async function fetchActiveUserPromotionsPage(params: {
  userId: string;
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
}): Promise<CursorPage<Record<string, unknown>>> {
  if (!auth.currentUser) return { items: [], nextCursor: null, hasMore: false };
  return runBoundedCursorQuery({
    path: 'promotions',
    baseConstraints: [where('targetUserId', '==', params.userId), where('status', '==', 'ACTIVE')],
    orderField: 'validTo',
    orderDirection: 'asc',
    pageSize: params.pageSize,
    cursor: params.cursor,
  });
}

export async function fetchProviderReviewsPage(params: {
  providerId: string;
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
}): Promise<CursorPage<Record<string, unknown>>> {
  if (!auth.currentUser) return { items: [], nextCursor: null, hasMore: false };
  return runBoundedCursorQuery({
    path: 'reviews',
    baseConstraints: [where('providerId', '==', params.providerId), where('isHidden', '==', false)],
    orderField: 'createdAt',
    orderDirection: 'desc',
    pageSize: params.pageSize,
    cursor: params.cursor,
  });
}

export async function fetchAuditLogsPage(params: {
  action?: string;
  targetType?: string;
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
}): Promise<CursorPage<Record<string, unknown>>> {
  const user = auth.currentUser;
  if (!user || !(await checkIsVerifiedAdmin(user))) {
    return { items: [], nextCursor: null, hasMore: false };
  }
  const baseConstraints: QueryConstraint[] = [];
  if (params.action) {
    baseConstraints.push(where('action', '==', params.action));
  } else if (params.targetType) {
    baseConstraints.push(where('targetType', '==', params.targetType));
  }
  return runBoundedCursorQuery({
    path: 'audit_logs',
    baseConstraints,
    orderField: 'createdAt',
    orderDirection: 'desc',
    pageSize: params.pageSize,
    cursor: params.cursor,
  });
}

export async function fetchAdminDashboardCounts(): Promise<{
  openJobs: number;
  matchedJobs: number;
  pendingKyc: number;
  suspendedAccounts: number;
} | null> {
  const user = auth.currentUser;
  if (!user || !(await checkIsVerifiedAdmin(user))) return null;
  try {
    const [openSnap, matchedSnap, pendingKycSnap, suspendedSnap] = await Promise.all([
      getCountFromServer(query(collection(db, 'jobs'), where('status', '==', 'OPEN'))),
      getCountFromServer(collection(db, 'matches')),
      getCountFromServer(
        query(collection(db, 'users'), where('role', '==', 'PROVIDER'), where('kycStatus', '==', 'PENDING_REVIEW'))
      ),
      getCountFromServer(query(collection(db, 'users'), where('accountStatus', '==', 'SUSPENDED'))),
    ]);
    return {
      openJobs: openSnap.data().count,
      matchedJobs: matchedSnap.data().count,
      pendingKyc: pendingKycSnap.data().count,
      suspendedAccounts: suspendedSnap.data().count,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'admin_kpis');
  }
}

/**
 * Spatial geohash5 open-job discovery replacing broad region scans at scale.
 * Queries only the covering geohash5 cells (chunked <=10 values per `in` query),
 * deduplicates across cells, and ALWAYS enforces exact Haversine radius validation.
 * Optional `includeLegacyFallback` merges pre-migration docs lacking `geohash5`.
 */
export async function fetchOpenJobsByGeohashPage(params: {
  center: { lat: number; lng: number };
  radiusMeters: number;
  regionId?: string;
  craftId?: string;
  activityType?: 'SERVICES' | 'PRODUCTS_AND_GOODS';
  pageSize?: number;
  includeLegacyFallback?: boolean;
}): Promise<{
  items: Array<Record<string, unknown> & { id: string; distanceMeters?: number }>;
  queriedCells: string[];
  queryChunks: number;
}> {
  if (!auth.currentUser) return { items: [], queriedCells: [], queryChunks: 0 };
  const safeRadius = Math.max(300, Math.min(5000, params.radiusMeters));
  const safeLimit = clampPageSize(params.pageSize);
  const cells = getGeohashCellsForRadius(params.center, safeRadius, 5);
  const chunks = chunkGeohashCells(cells, 10);

  try {
    const chunkPromises = chunks.map((cellChunk) => {
      const constraints: QueryConstraint[] = [
        where('status', '==', 'OPEN'),
        where('geohash5', 'in', cellChunk),
      ];
      if (params.craftId) {
        constraints.push(where('craftId', '==', params.craftId));
        if (params.activityType) {
          constraints.push(where('activityType', '==', params.activityType));
        }
      }
      constraints.push(orderBy('createdAt', 'desc'), orderBy(documentId(), 'desc'), limit(safeLimit));
      return getDocs(query(collection(db, 'jobs'), ...constraints));
    });

    const snaps = await Promise.all(chunkPromises);
    const rawDocs: Array<Record<string, unknown> & { id: string }> = [];
    for (const snap of snaps) {
      for (const d of snap.docs) {
        rawDocs.push({ id: d.id, ...d.data() });
      }
    }

    if (params.includeLegacyFallback && params.regionId && rawDocs.length < safeLimit) {
      const legacyPage = await fetchOpenJobsFeedPage({
        regionId: params.regionId,
        craftId: params.craftId,
        activityType: params.activityType,
        pageSize: safeLimit - rawDocs.length,
      });
      for (const item of legacyPage.items) {
        if (!item.geohash5 && typeof item.id === 'string') {
          rawDocs.push(item as Record<string, unknown> & { id: string });
        }
      }
    }

    const deduped = dedupeById(rawDocs);
    const verified: Array<Record<string, unknown> & { id: string; distanceMeters?: number }> = [];

    for (const item of deduped) {
      const lat = typeof item.lat === 'number' ? item.lat : null;
      const lng = typeof item.lng === 'number' ? item.lng : null;
      if (lat !== null && lng !== null && isValidCoordinate({ lat, lng })) {
        const dist = calculateDistanceMeters(params.center, { lat, lng });
        if (dist > safeRadius) continue;
        verified.push({ ...item, distanceMeters: dist });
      } else if (params.includeLegacyFallback) {
        verified.push(item);
      }
    }

    verified.sort((a, b) => {
      const da = a.distanceMeters ?? Number.MAX_SAFE_INTEGER;
      const dbDist = b.distanceMeters ?? Number.MAX_SAFE_INTEGER;
      if (da !== dbDist) return da - dbDist;
      return a.id.localeCompare(b.id);
    });

    return {
      items: verified.slice(0, safeLimit),
      queriedCells: cells,
      queryChunks: chunks.length,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'jobs');
  }
}

/**
 * Reads distributed counter shards under `users/{providerId}/counter_shards`
 * and returns exact aggregated match & rating totals without single-doc hot-spotting.
 */
export async function fetchProviderCounterShards(
  providerId: string
): Promise<AggregatedProviderCounters | null> {
  if (!auth.currentUser) return null;
  const path = `users/${providerId}/counter_shards`;
  try {
    const snap = await getDocs(query(collection(db, path), limit(25)));
    const shards: ProviderCounterShard[] = snap.docs.map((d) => {
      const data = d.data();
      return {
        shardId: d.id,
        completedMatchesCount: Number(data.completedMatchesCount ?? 0),
        ratingSum: Number(data.ratingSum ?? 0),
        ratingCount: Number(data.ratingCount ?? 0),
        updatedAt:
          data.updatedAt && typeof data.updatedAt.toDate === 'function'
            ? data.updatedAt.toDate().toISOString()
            : new Date().toISOString(),
      };
    });
    return aggregateProviderCounterShards(shards);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

/**
 * Scoped, deduplicated, ref-counted real-time listener for match chat messages.
 * Automatically unsubscribes from Firestore when the last consumer unmounts.
 */
export function subscribeScopedMatchMessages(
  matchId: string,
  onMessages: (messages: Array<Record<string, unknown> & { id: string }>) => void,
  maxLimit: number = 50
): () => void {
  if (!auth.currentUser) return () => undefined;
  const path = `matches/${matchId}/messages`;
  return marketplaceListenerManager.acquire<Array<Record<string, unknown> & { id: string }>>(
    `match_messages:${matchId}:${maxLimit}`,
    (emit, boundedLimit) => {
      const q = query(
        collection(db, path),
        orderBy('createdAt', 'desc'),
        limit(boundedLimit)
      );
      return onSnapshot(
        q,
        (snap) => {
          marketplaceListenerManager.setOnlineStatus(!snap.metadata.fromCache);
          emit(
            snap.docs
              .map((d) => ({ id: d.id, ...d.data() }))
              .reverse()
          );
        },
        (err) => {
          console.error('Scoped match messages listener error:', err);
        }
      );
    },
    onMessages,
    { maxLimit, ttlMs: 15_000 }
  );
}

/**
 * Scoped, deduplicated, ref-counted real-time listener for nearby OPEN jobs in a geohash5 cell set.
 */
export function subscribeScopedOpenJobsByGeohash(
  params: {
    geohash5Cells: string[];
    craftId?: string;
    maxLimit?: number;
  },
  onJobs: (jobs: Array<Record<string, unknown> & { id: string }>) => void
): () => void {
  if (!auth.currentUser || params.geohash5Cells.length === 0) return () => undefined;
  const boundedCells = Array.from(new Set(params.geohash5Cells)).sort().slice(0, 10);
  const maxLimit = clampPageSize(params.maxLimit ?? 25);
  const key = `open_jobs_geo:${boundedCells.join(',')}:${params.craftId ?? 'ALL'}:${maxLimit}`;

  return marketplaceListenerManager.acquire<Array<Record<string, unknown> & { id: string }>>(
    key,
    (emit, boundedLimit) => {
      const constraints: QueryConstraint[] = [
        where('status', '==', 'OPEN'),
        where('geohash5', 'in', boundedCells),
      ];
      if (params.craftId) {
        constraints.push(where('craftId', '==', params.craftId));
      }
      constraints.push(
        orderBy('createdAt', 'desc'),
        orderBy(documentId(), 'desc'),
        limit(boundedLimit)
      );
      return onSnapshot(
        query(collection(db, 'jobs'), ...constraints),
        (snap) => {
          marketplaceListenerManager.setOnlineStatus(!snap.metadata.fromCache);
          emit(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
        },
        (err) => {
          console.error('Scoped geohash jobs listener error:', err);
        }
      );
    },
    onJobs,
    { maxLimit, ttlMs: 20_000 }
  );
}

// SECURITY (P0-01 / AUD-07): Job acceptance, match creation, profile review decisions,
// admin role assignments, and KYC document updates are strictly server-only via backend APIs.

