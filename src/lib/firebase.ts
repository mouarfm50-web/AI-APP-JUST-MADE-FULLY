import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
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
  getDocFromServer,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  setDoc,
  startAfter,
  updateDoc,
  deleteDoc,
  where,
  writeBatch,
  serverTimestamp,
  Timestamp,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  type DocumentData,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { calculateDistanceMeters } from '../domain/eligibility';
import {
  chunkGeohashCells,
  computeGeoFields,
  dedupeById,
  getGeohashCellsForRadius,
  isValidCoordinate,
} from '../domain/geohash';
import {
  aggregateProviderCounterShards,
  runWithContentionRetry,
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

export async function testFirestoreConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
      return false;
    }
    // Permission denied on /test/connection still proves server reachability
    return true;
  }
}

export async function resolveVerifiedAdminRole(
  user: User | null
): Promise<'SUPER_ADMIN' | 'ADMIN' | 'PROFILE_REVIEW_ADMIN' | null> {
  if (!user || !user.emailVerified) return null;
  try {
    const snap = await getDoc(doc(db, 'admins', user.uid));
    if (!snap.exists()) return null;
    const data = snap.data();
    if (data.status && data.status !== 'ACTIVE') return null;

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
    // Legacy admin record without explicit adminRole defaults to ADMIN
    return 'ADMIN';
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
    const user = result.user;
    if (user && user.emailVerified) {
      await syncSignedInUserProfile(user);
    }
    return { user };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Google Sign-In failed';
    console.error('Google Sign-In failed:', error);
    return { user: null, error: message };
  }
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

export function subscribeToAuth(callback: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, callback);
}

/**
 * Syncs the authenticated user's own profile document using direct `getDoc`
 * (compatible with `allow get: if isOwner(userId)` without triggering `allow list`).
 */
export async function syncSignedInUserProfile(user: User): Promise<CloudSyncResult> {
  if (!user.emailVerified) {
    return { synced: false, reason: 'UNVERIFIED_EMAIL' };
  }
  const userPath = `users/${user.uid}`;
  const privatePath = `users/${user.uid}/private/info`;
  const displayName = (user.displayName || user.email?.split('@')[0] || 'Marketplace User').slice(0, 120);

  try {
    const userRef = doc(db, 'users', user.uid);
    const existingSnap = await getDoc(userRef);

    if (!existingSnap.exists()) {
      await setDoc(
        userRef,
        {
          uid: user.uid,
          displayName,
          role: 'CUSTOMER',
          accountStatus: 'ACTIVE',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        },
        { merge: false }
      );
    }

    const privateRef = doc(db, 'users', user.uid, 'private', 'info');
    const privateSnap = await getDoc(privateRef);
    const sanitizedEmail = (user.email || '').trim().toLowerCase().slice(0, 200);
    if (!privateSnap.exists()) {
      await setDoc(privateRef, {
        uid: user.uid,
        email: sanitizedEmail,
        updatedAt: serverTimestamp(),
      });
    } else if (privateSnap.data()?.email !== sanitizedEmail) {
      await updateDoc(privateRef, {
        email: sanitizedEmail,
        updatedAt: serverTimestamp(),
      });
    }
    return { synced: true };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.WRITE, userPath || privatePath);
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
}

export async function syncPublishedJobToFirestore(payload: {
  id: string;
  craftId: string;
  activityType: 'SERVICES' | 'PRODUCTS_AND_GOODS';
  regionId: string;
  lat?: number;
  lng?: number;
  title: string;
  description: string;
  budgetText?: string;
  status: 'DRAFT' | 'OPEN' | 'MATCHED' | 'EXPIRED';
  customerGrossFee: number;
  providerGrossFee: number;
  openWindowMinutes: number;
}): Promise<CloudSyncResult> {
  const user = auth.currentUser;
  if (!user) return { synced: false, reason: 'UNAUTHENTICATED' };
  if (!user.emailVerified) return { synced: false, reason: 'UNVERIFIED_EMAIL' };

  const jobPath = `jobs/${payload.id}`;
  const hasCoords =
    typeof payload.lat === 'number' &&
    typeof payload.lng === 'number' &&
    isValidCoordinate({ lat: payload.lat, lng: payload.lng });
  const geo = hasCoords
    ? computeGeoFields({ lat: payload.lat as number, lng: payload.lng as number })
    : null;

  try {
    await setDoc(doc(db, 'jobs', payload.id), {
      id: payload.id,
      customerId: user.uid,
      craftId: payload.craftId,
      activityType: payload.activityType,
      regionId: payload.regionId,
      ...(hasCoords && geo
        ? {
            lat: payload.lat,
            lng: payload.lng,
            geohash5: geo.geohash5,
            geohash6: geo.geohash6,
          }
        : {}),
      title: payload.title.slice(0, 140),
      description: payload.description.slice(0, 1500),
      ...(payload.budgetText ? { budgetText: payload.budgetText.slice(0, 80) } : {}),
      status: payload.status,
      customerGrossFee: payload.customerGrossFee,
      providerGrossFee: payload.providerGrossFee,
      openWindowMinutes: payload.openWindowMinutes,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return { synced: true, count: 1 };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.CREATE, jobPath);
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
}

export async function syncJobStatusToFirestore(
  jobId: string,
  status: 'OPEN' | 'MATCHED' | 'EXPIRED'
): Promise<CloudSyncResult> {
  const user = auth.currentUser;
  if (!user) return { synced: false, reason: 'UNAUTHENTICATED' };
  if (!user.emailVerified) return { synced: false, reason: 'UNVERIFIED_EMAIL' };

  const jobPath = `jobs/${jobId}`;
  try {
    const jobRef = doc(db, 'jobs', jobId);
    const snap = await getDoc(jobRef);
    if (!snap.exists()) return { synced: false, count: 0 };
    await updateDoc(jobRef, {
      status,
      updatedAt: serverTimestamp(),
    });
    return { synced: true, count: 1 };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.UPDATE, jobPath);
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
}

export async function deleteDraftJobFromFirestore(jobId: string): Promise<CloudSyncResult> {
  const user = auth.currentUser;
  if (!user) return { synced: false, reason: 'UNAUTHENTICATED' };
  if (!user.emailVerified) return { synced: false, reason: 'UNVERIFIED_EMAIL' };

  const jobPath = `jobs/${jobId}`;
  try {
    const jobRef = doc(db, 'jobs', jobId);
    const snap = await getDoc(jobRef);
    if (!snap.exists()) return { synced: false, count: 0 };
    if (snap.data()?.status !== 'DRAFT') {
      return { synced: false, reason: 'ERROR', errorMessage: 'Only DRAFT jobs may be deleted.' };
    }
    await deleteDoc(jobRef);
    return { synced: true, count: 1 };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.DELETE, jobPath);
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
}

/**
 * Operational wallet writes are intentionally restricted by Firestore rules to verified
 * admins or trusted server-side payment/settlement backends (anti-client-forgery).
 */
export async function syncWalletLedgerToFirestore(payload: {
  targetUserId: string;
  entryId: string;
  entryType: 'TOP_UP' | 'MATCH_FEE' | 'PROMOTION_COVERAGE' | 'TECHNICAL_REFUND' | 'ADMIN_ADJUSTMENT';
  amount: number;
  note: string;
  idempotencyKey?: string;
  bookBalance: number;
  reservedBalance: number;
  availableBalance: number;
}): Promise<CloudSyncResult> {
  const user = auth.currentUser;
  if (!user) return { synced: false, reason: 'UNAUTHENTICATED' };
  if (!user.emailVerified) return { synced: false, reason: 'UNVERIFIED_EMAIL' };

  const adminOk = await checkIsVerifiedAdmin(user);
  if (!adminOk) {
    return { synced: false, reason: 'REQUIRES_ADMIN_OR_BACKEND' };
  }

  const round2 = (n: number) => Math.round(n * 100) / 100;
  const book = round2(payload.bookBalance);
  const reserved = round2(payload.reservedBalance);
  const available = round2(payload.availableBalance);
  if (
    !Number.isFinite(book) ||
    !Number.isFinite(reserved) ||
    !Number.isFinite(available) ||
    !Number.isFinite(payload.amount) ||
    book < 0 ||
    reserved < 0 ||
    available < 0 ||
    Math.abs(book - round2(reserved + available)) > 0.001
  ) {
    return {
      synced: false,
      reason: 'ERROR',
      errorMessage: `Wallet accounting invariant violated: book(${book}) != reserved(${reserved}) + available(${available})`,
    };
  }
  const walletPath = `wallets/${payload.targetUserId}`;
  const ledgerPath = `wallets/${payload.targetUserId}/ledgers/${payload.entryId}`;
  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'wallets', payload.targetUserId), {
      ownerId: payload.targetUserId,
      currency: 'EGP',
      bookBalance: book,
      reservedBalance: reserved,
      availableBalance: available,
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'wallets', payload.targetUserId, 'ledgers', payload.entryId), {
      id: payload.entryId,
      ownerId: payload.targetUserId,
      entryType: payload.entryType,
      amount: payload.amount,
      ...(payload.idempotencyKey ? { idempotencyKey: payload.idempotencyKey.slice(0, 128) } : {}),
      note: payload.note.slice(0, 240),
      createdAt: serverTimestamp(),
    });
    await batch.commit();
    return { synced: true, count: 1 };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.WRITE, ledgerPath || walletPath);
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
}

export async function syncPromotionCreditsToFirestore(
  credits: {
    id: string;
    code: string;
    targetRole: 'CUSTOMER' | 'PROVIDER';
    targetUserId: string;
    discountType: 'FIXED_EGP' | 'FREE_MATCH';
    value: number;
    titleAr: string;
    titleEn: string;
    status: 'ACTIVE' | 'USED' | 'EXPIRED' | 'REVOKED';
    validFrom: string;
    validTo: string;
  }[]
): Promise<CloudSyncResult> {
  const user = auth.currentUser;
  if (!user) return { synced: false, reason: 'UNAUTHENTICATED' };
  if (!user.emailVerified) return { synced: false, reason: 'UNVERIFIED_EMAIL' };

  const adminOk = await checkIsVerifiedAdmin(user);
  if (!adminOk) {
    return { synced: false, reason: 'REQUIRES_ADMIN_OR_BACKEND' };
  }

  try {
    // Chunk to stay safely below Firestore's 500-op WriteBatch limit
    const CHUNK_SIZE = 400;
    for (let i = 0; i < credits.length; i += CHUNK_SIZE) {
      const chunk = credits.slice(i, i + CHUNK_SIZE);
      const batch = writeBatch(db);
      for (const c of chunk) {
        batch.set(doc(db, 'promotions', c.id), {
          id: c.id,
          code: c.code.slice(0, 32),
          targetRole: c.targetRole,
          targetUserId: c.targetUserId,
          discountType: c.discountType,
          value: c.value,
          titleAr: c.titleAr.slice(0, 140),
          titleEn: c.titleEn.slice(0, 140),
          status: c.status,
          validFrom: Timestamp.fromDate(new Date(c.validFrom)),
          validTo: Timestamp.fromDate(new Date(c.validTo)),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }
    return { synced: true, count: credits.length };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.CREATE, 'promotions');
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
}

export async function syncPlatformSettingsToFirestore(payload: {
  jobOpenWindowMinutes: number;
  maxOpenWindowMinutes: number;
  communicationWindowHours: number;
  minTopUpEgp: number;
  defaultCustomerFeeEgp: number;
  defaultProviderFeeEgp: number;
}): Promise<CloudSyncResult> {
  const user = auth.currentUser;
  if (!user) return { synced: false, reason: 'UNAUTHENTICATED' };
  if (!user.emailVerified) return { synced: false, reason: 'UNVERIFIED_EMAIL' };

  const adminOk = await checkIsVerifiedAdmin(user);
  if (!adminOk) return { synced: false, reason: 'REQUIRES_ADMIN_OR_BACKEND' };

  const settingsPath = 'platform_settings/global';
  try {
    await setDoc(doc(db, 'platform_settings', 'global'), {
      jobOpenWindowMinutes: payload.jobOpenWindowMinutes,
      maxOpenWindowMinutes: payload.maxOpenWindowMinutes,
      communicationWindowHours: payload.communicationWindowHours,
      minTopUpEgp: payload.minTopUpEgp,
      defaultCustomerFeeEgp: payload.defaultCustomerFeeEgp,
      defaultProviderFeeEgp: payload.defaultProviderFeeEgp,
      updatedAt: serverTimestamp(),
    });
    return { synced: true, count: 1 };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.WRITE, settingsPath);
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
}

export async function syncAuditLogToFirestore(payload: {
  id: string;
  action: string;
  targetType: string;
  targetId: string;
  summary: string;
}): Promise<CloudSyncResult> {
  const user = auth.currentUser;
  if (!user) return { synced: false, reason: 'UNAUTHENTICATED' };
  if (!user.emailVerified) return { synced: false, reason: 'UNVERIFIED_EMAIL' };

  const adminOk = await checkIsVerifiedAdmin(user);
  if (!adminOk) return { synced: false, reason: 'REQUIRES_ADMIN_OR_BACKEND' };

  const logPath = `audit_logs/${payload.id}`;
  try {
    await setDoc(doc(db, 'audit_logs', payload.id), {
      id: payload.id,
      actorId: user.uid,
      action: payload.action.slice(0, 80),
      targetType: payload.targetType.slice(0, 60),
      targetId: payload.targetId.slice(0, 128),
      summary: payload.summary.slice(0, 400),
      createdAt: serverTimestamp(),
    });
    return { synced: true, count: 1 };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.CREATE, logPath);
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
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
        orderBy('createdAt', 'asc'),
        orderBy(documentId(), 'asc'),
        limit(boundedLimit)
      );
      return onSnapshot(
        q,
        (snap) => {
          marketplaceListenerManager.setOnlineStatus(!snap.metadata.fromCache);
          emit(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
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

/**
 * Atomic First-Valid-Accept Firestore transaction matching `firestore.rules`
 * (`existsAfter(/matches/$(jobId))` & `getAfter(/jobs/$(jobId)).data.status == 'MATCHED'`),
 * hardened with full-jitter exponential backoff retry on transient contention (`aborted`).
 * Note: Wallet debit/settlement remains admin/backend-only per security rules.
 */
export async function acceptJobAtomicallyInFirestore(params: {
  jobId: string;
  customerCoverage?: number;
  providerCoverage?: number;
  communicationWindowHours?: number;
  maxRetries?: number;
}): Promise<CloudSyncResult & { attempts?: number }> {
  const user = auth.currentUser;
  if (!user) return { synced: false, reason: 'UNAUTHENTICATED' };
  if (!user.emailVerified) return { synced: false, reason: 'UNVERIFIED_EMAIL' };

  const jobRef = doc(db, 'jobs', params.jobId);
  const matchRef = doc(db, 'matches', params.jobId);

  try {
    const retryRes = await runWithContentionRetry(
      async () => {
        await runTransaction(db, async (tx) => {
          const [jobSnap, existingMatchSnap] = await Promise.all([
            tx.get(jobRef),
            tx.get(matchRef),
          ]);
          if (!jobSnap.exists()) {
            throw new Error('JOB_NOT_FOUND');
          }
          if (existingMatchSnap.exists()) {
            throw new Error('ALREADY_MATCHED');
          }
          const job = jobSnap.data();
          if (job.status !== 'OPEN') {
            throw new Error('ALREADY_MATCHED');
          }
          if (job.customerId === user.uid) {
            throw new Error('SELF_MATCH_FORBIDDEN');
          }

          tx.update(jobRef, {
            status: 'MATCHED',
            updatedAt: serverTimestamp(),
          });
          tx.set(matchRef, {
            id: params.jobId,
            jobId: params.jobId,
            customerId: job.customerId,
            providerId: user.uid,
            customerFee: Number(job.customerGrossFee ?? 0),
            providerFee: Number(job.providerGrossFee ?? 0),
            customerCoverage: Math.max(0, Number(params.customerCoverage ?? 0)),
            providerCoverage: Math.max(0, Number(params.providerCoverage ?? 0)),
            communicationWindowHours: Math.max(
              1,
              Math.min(720, Number(params.communicationWindowHours ?? 72))
            ),
            createdAt: serverTimestamp(),
          });
        });
      },
      { maxAttempts: params.maxRetries ?? 5, baseDelayMs: 40, maxDelayMs: 1200 }
    );
    return { synced: true, count: 1, attempts: retryRes.attempts };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.WRITE, `jobs/${params.jobId}`);
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
}

// =============================================================================
// Profile Review Administration & Founder Role Management Firestore Helpers
// =============================================================================

export async function assignProfileReviewAdminInFirestore(payload: {
  targetUserId: string;
  targetEmail: string;
  historyId: string;
  reason: string;
}): Promise<CloudSyncResult> {
  const user = auth.currentUser;
  if (!user) return { synced: false, reason: 'UNAUTHENTICATED' };
  if (!user.emailVerified) return { synced: false, reason: 'UNVERIFIED_EMAIL' };

  const role = await resolveVerifiedAdminRole(user);
  if (role !== 'SUPER_ADMIN') {
    return { synced: false, reason: 'REQUIRES_ADMIN_OR_BACKEND' };
  }

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'admins', payload.targetUserId), {
      uid: payload.targetUserId,
      email: payload.targetEmail.slice(0, 200),
      adminRole: 'PROFILE_REVIEW_ADMIN',
      status: 'ACTIVE',
      grantedBy: user.uid,
      grantedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'admin_role_history', payload.historyId), {
      id: payload.historyId,
      action: 'ASSIGNED',
      targetUserId: payload.targetUserId,
      targetEmail: payload.targetEmail.slice(0, 200),
      previousRole: 'NONE',
      newRole: 'PROFILE_REVIEW_ADMIN',
      actorId: user.uid,
      actorRole: 'SUPER_ADMIN',
      reason: payload.reason.slice(0, 300),
      createdAt: serverTimestamp(),
    });
    await batch.commit();
    return { synced: true, count: 2 };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.WRITE, `admins/${payload.targetUserId}`);
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
}

export async function revokeProfileReviewAdminInFirestore(payload: {
  targetUserId: string;
  targetEmail: string;
  historyId: string;
  reason: string;
}): Promise<CloudSyncResult> {
  const user = auth.currentUser;
  if (!user) return { synced: false, reason: 'UNAUTHENTICATED' };
  if (!user.emailVerified) return { synced: false, reason: 'UNVERIFIED_EMAIL' };

  const role = await resolveVerifiedAdminRole(user);
  if (role !== 'SUPER_ADMIN') {
    return { synced: false, reason: 'REQUIRES_ADMIN_OR_BACKEND' };
  }

  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'admins', payload.targetUserId), {
      status: 'REVOKED',
      revokedBy: user.uid,
      revokedAt: serverTimestamp(),
      revokeReason: payload.reason.slice(0, 300),
      updatedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'admin_role_history', payload.historyId), {
      id: payload.historyId,
      action: 'REVOKED',
      targetUserId: payload.targetUserId,
      targetEmail: payload.targetEmail.slice(0, 200),
      previousRole: 'PROFILE_REVIEW_ADMIN',
      newRole: 'NONE',
      actorId: user.uid,
      actorRole: 'SUPER_ADMIN',
      reason: payload.reason.slice(0, 300),
      createdAt: serverTimestamp(),
    });
    await batch.commit();
    return { synced: true, count: 2 };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.UPDATE, `admins/${payload.targetUserId}`);
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
}

export async function recordProfileReviewDecisionInFirestore(payload: {
  reviewId: string;
  profileId: string;
  profileOwnerId: string;
  profileType: 'CUSTOMER' | 'PROVIDER';
  previousStatus: 'DRAFT' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  newStatus: 'DRAFT' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  decisionType: 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED';
  reason?: string | null;
  internalNote?: string | null;
  reviewRound: number;
  previousVersion: number;
  newVersion: number;
}): Promise<CloudSyncResult> {
  const user = auth.currentUser;
  if (!user) return { synced: false, reason: 'UNAUTHENTICATED' };
  if (!user.emailVerified) return { synced: false, reason: 'UNVERIFIED_EMAIL' };

  const role = await resolveVerifiedAdminRole(user);
  if (!role) return { synced: false, reason: 'REQUIRES_ADMIN_OR_BACKEND' };

  try {
    await setDoc(doc(db, 'profile_reviews', payload.reviewId), {
      id: payload.reviewId,
      profileId: payload.profileId,
      profileOwnerId: payload.profileOwnerId,
      profileType: payload.profileType,
      reviewerId: user.uid,
      reviewerRole: role,
      previousStatus: payload.previousStatus,
      newStatus: payload.newStatus,
      decisionType: payload.decisionType,
      ...(payload.reason ? { reason: payload.reason.slice(0, 500) } : {}),
      ...(payload.internalNote ? { internalNote: payload.internalNote.slice(0, 1000) } : {}),
      reviewRound: payload.reviewRound,
      previousVersion: payload.previousVersion,
      newVersion: payload.newVersion,
      createdAt: serverTimestamp(),
    });
    return { synced: true, count: 1 };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.CREATE, `profile_reviews/${payload.reviewId}`);
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
}

export async function recordProfileReviewNoteInFirestore(payload: {
  noteId: string;
  profileId: string;
  profileOwnerId: string;
  profileType: 'CUSTOMER' | 'PROVIDER';
  note: string;
}): Promise<CloudSyncResult> {
  const user = auth.currentUser;
  if (!user) return { synced: false, reason: 'UNAUTHENTICATED' };
  if (!user.emailVerified) return { synced: false, reason: 'UNVERIFIED_EMAIL' };

  const role = await resolveVerifiedAdminRole(user);
  if (!role) return { synced: false, reason: 'REQUIRES_ADMIN_OR_BACKEND' };

  try {
    await setDoc(doc(db, 'profile_review_notes', payload.noteId), {
      id: payload.noteId,
      profileId: payload.profileId,
      profileOwnerId: payload.profileOwnerId,
      profileType: payload.profileType,
      reviewerId: user.uid,
      reviewerRole: role,
      note: payload.note.slice(0, 1000),
      createdAt: serverTimestamp(),
    });
    return { synced: true, count: 1 };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.CREATE, `profile_review_notes/${payload.noteId}`);
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
}

/**
 * Persists uploaded Firebase Storage image URLs onto the signed-in owner's
 * protected `users/{uid}/private/info` document (matches `firestore.rules`).
 */
export async function syncOwnerKycDocumentsToFirestore(payload: {
  ownerUid: string;
  nationalIdFrontUrl?: string;
  nationalIdBackUrl?: string;
  storefrontPhotoUrl?: string;
}): Promise<CloudSyncResult> {
  const user = auth.currentUser;
  if (!user) return { synced: false, reason: 'UNAUTHENTICATED' };
  if (!user.emailVerified) return { synced: false, reason: 'UNVERIFIED_EMAIL' };
  if (user.uid !== payload.ownerUid) {
    return { synced: false, reason: 'REQUIRES_ADMIN_OR_BACKEND' };
  }

  const privatePath = `users/${user.uid}/private/info`;
  const patch: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (payload.nationalIdFrontUrl) {
    patch.nationalIdFrontUrl = payload.nationalIdFrontUrl.slice(0, 1200);
  }
  if (payload.nationalIdBackUrl) {
    patch.nationalIdBackUrl = payload.nationalIdBackUrl.slice(0, 1200);
  }
  if (payload.storefrontPhotoUrl) {
    patch.storefrontPhotoUrl = payload.storefrontPhotoUrl.slice(0, 1200);
  }

  try {
    await setDoc(doc(db, 'users', user.uid, 'private', 'info'), patch, { merge: true });
    return { synced: true, count: 1 };
  } catch (error) {
    try {
      handleFirestoreError(error, OperationType.UPDATE, privatePath);
    } catch (wrapped) {
      return {
        synced: false,
        reason: 'ERROR',
        errorMessage: wrapped instanceof Error ? wrapped.message : String(error),
      };
    }
  }
}

