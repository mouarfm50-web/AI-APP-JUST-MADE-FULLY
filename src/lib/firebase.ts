import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  type User,
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  updateDoc,
  writeBatch,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
const googleProvider = new GoogleAuthProvider();

const BOOTSTRAP_ADMIN_EMAIL = 'coolmou245@gmail.com';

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

export async function checkIsVerifiedAdmin(user: User | null): Promise<boolean> {
  if (!user || !user.emailVerified) return false;
  if (user.email === BOOTSTRAP_ADMIN_EMAIL) return true;
  try {
    const snap = await getDoc(doc(db, 'admins', user.uid));
    return snap.exists();
  } catch {
    return false;
  }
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
    const sanitizedEmail = (user.email || '').slice(0, 200);
    if (!privateSnap.exists()) {
      await setDoc(privateRef, {
        uid: user.uid,
        email: sanitizedEmail,
        updatedAt: serverTimestamp(),
      });
    } else {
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
  try {
    await setDoc(doc(db, 'jobs', payload.id), {
      id: payload.id,
      customerId: user.uid,
      craftId: payload.craftId,
      activityType: payload.activityType,
      regionId: payload.regionId,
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

  const reserved = Math.max(0, payload.reservedBalance);
  const available = Math.max(0, payload.availableBalance);
  const book = reserved + available;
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
