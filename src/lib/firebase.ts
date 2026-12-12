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
  getDocFromServer,
  setDoc,
  serverTimestamp,
  collection,
  query,
  where,
  limit,
  getDocs,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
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

export async function signInWithGoogle(): Promise<User | null> {
  try {
    const result = await signInWithPopup(auth, googleProvider);
    const user = result.user;
    if (user && user.emailVerified) {
      await syncSignedInUserProfile(user);
    }
    return user;
  } catch (error) {
    console.error('Google Sign-In failed:', error);
    return null;
  }
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

export function subscribeToAuth(callback: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, callback);
}

async function syncSignedInUserProfile(user: User): Promise<void> {
  const userPath = `users/${user.uid}`;
  const privatePath = `users/${user.uid}/private/info`;
  const displayName = (user.displayName || user.email?.split('@')[0] || 'Marketplace User').slice(0, 120);
  try {
    const existingSnap = await getDocs(
      query(collection(db, 'users'), where('uid', '==', user.uid), limit(1))
    ).catch(() => null);

    if (!existingSnap || existingSnap.empty) {
      await setDoc(
        doc(db, 'users', user.uid),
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
    await setDoc(
      doc(db, 'users', user.uid, 'private', 'info'),
      {
        uid: user.uid,
        email: (user.email || '').slice(0, 200),
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
  } catch (error) {
    // Non-fatal on sign-in if doc already exists with stricter update keys; report structured error
    if (error instanceof Error && error.message.includes('Missing or insufficient permissions')) {
      try {
        handleFirestoreError(error, OperationType.WRITE, userPath || privatePath);
      } catch {
        // Keep session usable if profile already exists
      }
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
}): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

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
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, jobPath);
  }
}

export async function syncWalletLedgerToFirestore(payload: {
  entryId: string;
  entryType: 'TOP_UP' | 'MATCH_FEE' | 'PROMOTION_COVERAGE' | 'TECHNICAL_REFUND' | 'ADMIN_ADJUSTMENT';
  amount: number;
  note: string;
  bookBalance: number;
  reservedBalance: number;
  availableBalance: number;
}): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const walletPath = `wallets/${user.uid}`;
  const ledgerPath = `wallets/${user.uid}/ledgers/${payload.entryId}`;
  try {
    await setDoc(doc(db, 'wallets', user.uid), {
      ownerId: user.uid,
      currency: 'EGP',
      bookBalance: Math.max(0, payload.bookBalance),
      reservedBalance: Math.max(0, payload.reservedBalance),
      availableBalance: Math.max(0, payload.availableBalance),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'wallets', user.uid, 'ledgers', payload.entryId), {
      id: payload.entryId,
      ownerId: user.uid,
      entryType: payload.entryType,
      amount: payload.amount,
      note: payload.note.slice(0, 240),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, ledgerPath || walletPath);
  }
}
