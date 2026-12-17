import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_ALLOWED_STORAGE_BUCKETS,
  getKycDocumentFieldSpec,
  resolveStoredKycDocumentReference,
  type KycDocumentKey,
} from '../domain/kycMedia.ts';
import type { AdminActorIdentity } from '../domain/profileReview.ts';
import {
  FOUNDER_OWNERSHIP_DOC_PATH,
  resolveAuthoritativeAdminRoleFromSnapshots,
} from './firestoreFounderOwnership.ts';
import type { ProfileReviewFirestoreClient } from './firestoreProfileReviewAdapter.ts';

function readFirebaseAppletConfigFile(
  configPath: string = path.resolve(process.cwd(), 'firebase-applet-config.json')
): { projectId?: string; storageBucket?: string } {
  if (!fs.existsSync(configPath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    return {
      projectId: typeof parsed.projectId === 'string' ? parsed.projectId.trim() : undefined,
      storageBucket:
        typeof parsed.storageBucket === 'string' ? parsed.storageBucket.trim() : undefined,
    };
  } catch {
    return {};
  }
}

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export const DEFAULT_KYC_SIGNED_URL_TTL_SECONDS = 120;
export const MIN_KYC_SIGNED_URL_TTL_SECONDS = 30;
export const MAX_KYC_SIGNED_URL_TTL_SECONDS = 300;

export interface SignedMediaUrlPayload {
  profileId: string;
  docKey: KycDocumentKey;
  objectPath: string;
  signedUrl: string;
  expiresAt: string;
  ttlSeconds: number;
  legacyUrlResolved: boolean;
}

export type KycMediaServiceResult<T> =
  | { ok: true; httpStatus: number; data: T }
  | { ok: false; httpStatus: number; code: string; messageEn: string; messageAr: string };

export interface KycMediaSignerResult {
  signedUrl: string;
  expiresAt: string;
}

export interface KycMediaSigner {
  signReadUrl(params: {
    objectPath: string;
    ttlSeconds: number;
    nowMs: number;
  }): Promise<KycMediaSignerResult>;
}

export class KycMediaSigningError extends Error {
  readonly httpStatus: number;
  readonly code: string;
  readonly messageEn: string;
  readonly messageAr: string;

  constructor(params: {
    httpStatus: number;
    code: string;
    messageEn: string;
    messageAr: string;
  }) {
    super(params.messageEn);
    this.name = 'KycMediaSigningError';
    this.httpStatus = params.httpStatus;
    this.code = params.code;
    this.messageEn = params.messageEn;
    this.messageAr = params.messageAr;
  }
}

export function clampKycSignedUrlTtlSeconds(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_KYC_SIGNED_URL_TTL_SECONDS;
  }
  return Math.max(
    MIN_KYC_SIGNED_URL_TTL_SECONDS,
    Math.min(MAX_KYC_SIGNED_URL_TTL_SECONDS, Math.round(raw))
  );
}

export function resolveConfiguredStorageBucket(
  env: Record<string, string | undefined> = process.env,
  configPath?: string
): string {
  const fromEnv = (env.FIREBASE_STORAGE_BUCKET ?? env.STORAGE_BUCKET ?? '').trim();
  if (fromEnv) return fromEnv;
  const firebaseConfig = readFirebaseAppletConfigFile(configPath);
  if (firebaseConfig.storageBucket) {
    return firebaseConfig.storageBucket;
  }
  const projectId = (
    env.FIREBASE_PROJECT_ID ??
    env.GOOGLE_CLOUD_PROJECT ??
    firebaseConfig.projectId ??
    ''
  ).trim();
  return projectId ? `${projectId}.firebasestorage.app` : '';
}

/**
 * Production GCS V4 Signed URL signer backed by `firebase-admin/storage`.
 * On Cloud Run (ADC without static JSON private key), GCS V4 signing uses the
 * IAM Credentials API (`iamcredentials.googleapis.com` `signBlob`), which requires
 * the Cloud Run Service Account to hold `roles/iam.serviceAccountTokenCreator`
 * on itself and `roles/storage.objectViewer` on the Firebase Storage bucket.
 */
function hasSupportedImageMagicBytes(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return true;
  }
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return true;
  }
  return false;
}

export async function createFirebaseAdminStorageSigner(options: {
  projectId: string;
  storageBucket?: string;
}): Promise<KycMediaSigner> {
  const bucketName = (options.storageBucket ?? resolveConfiguredStorageBucket()).trim();
  if (!bucketName) {
    throw new Error('FIREBASE_STORAGE_BUCKET is required to initialize KYC media signer.');
  }

  const [{ getApps, initializeApp }, { getStorage }] = await Promise.all([
    import('firebase-admin/app'),
    import('firebase-admin/storage'),
  ]);

  const appName = `sanayee-kyc-storage-${options.projectId}`;
  const existing = getApps().find((a) => a.name === appName);
  const app =
    existing ??
    initializeApp(
      {
        projectId: options.projectId,
        storageBucket: bucketName,
      },
      appName
    );
  const bucket = getStorage(app).bucket(bucketName);

  return {
    async signReadUrl({ objectPath, ttlSeconds, nowMs }): Promise<KycMediaSignerResult> {
      const file = bucket.file(objectPath);
      try {
        const [exists] = await file.exists();
        if (!exists) {
          throw new KycMediaSigningError({
            httpStatus: 404,
            code: 'KYC_DOCUMENT_OBJECT_NOT_FOUND',
            messageEn: 'KYC document file was not found in private cloud storage.',
            messageAr: 'ملف مستند التوثيق غير موجود في التخزين السحابي.',
          });
        }
        if (typeof (file as { download?: unknown }).download === 'function') {
          const [headBytes] = await file.download({ start: 0, end: 15 });
          if (Buffer.isBuffer(headBytes) && !hasSupportedImageMagicBytes(headBytes)) {
            throw new KycMediaSigningError({
              httpStatus: 415,
              code: 'UNSUPPORTED_MEDIA_TYPE',
              messageEn:
                'KYC file content does not match an allowed image format (JPEG, PNG, or WebP).',
              messageAr:
                'محتوى ملف التوثيق لا يطابق صيغة صورة مسموحاً بها (JPEG أو PNG أو WebP).',
            });
          }
        }
        const expiresAtMs = nowMs + ttlSeconds * 1000;
        const [signedUrl] = await file.getSignedUrl({
          version: 'v4',
          action: 'read',
          expires: expiresAtMs,
          responseDisposition: 'inline',
        });
        return {
          signedUrl,
          expiresAt: new Date(expiresAtMs).toISOString(),
        };
      } catch (err) {
        if (err instanceof KycMediaSigningError) {
          throw err;
        }
        const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
        if (
          msg.includes('signblob') ||
          msg.includes('iamcredentials') ||
          msg.includes('permission') ||
          msg.includes('serviceaccounttokencreator') ||
          msg.includes('could not refresh access token')
        ) {
          throw new KycMediaSigningError({
            httpStatus: 503,
            code: 'KYC_MEDIA_SIGNING_UNAVAILABLE',
            messageEn:
              'Private document URL signing is temporarily unavailable (check Storage/IAM signBlob permissions).',
            messageAr:
              'تعذر إصدار رابط العرض المؤقت للمستند حالياً. يرجى مراجعة صلاحيات التوقيع السحابي.',
          });
        }
        throw new KycMediaSigningError({
          httpStatus: 503,
          code: 'KYC_MEDIA_SIGNING_FAILED',
          messageEn: 'Unable to generate short-lived signed URL for KYC document.',
          messageAr: 'تعذر إنشاء رابط مؤقت آمن لعرض مستند التوثيق.',
        });
      }
    },
  };
}

export class FirestoreKycMediaService {
  private readonly db: ProfileReviewFirestoreClient;
  private readonly signer: KycMediaSigner;
  private readonly allowedBuckets: ReadonlyArray<string>;
  private readonly defaultTtlSeconds: number;

  constructor(options: {
    db: ProfileReviewFirestoreClient;
    signer: KycMediaSigner;
    allowedBuckets?: ReadonlyArray<string>;
    defaultTtlSeconds?: number;
  }) {
    this.db = options.db;
    this.signer = options.signer;
    this.allowedBuckets =
      options.allowedBuckets && options.allowedBuckets.length > 0
        ? options.allowedBuckets
        : DEFAULT_ALLOWED_STORAGE_BUCKETS;
    this.defaultTtlSeconds = clampKycSignedUrlTtlSeconds(options.defaultTtlSeconds);
  }

  /**
   * Issues a short-lived read Signed URL for an active Profile Reviewer / Admin / Founder.
   * Performs LIVE authorization against Firestore (`/platform_ownership/founder`,
   * `/admins/{actor.uid}`, and `/users/{actor.uid}`) on EVERY request so revoked or
   * suspended reviewers are denied immediately.
   */
  async issueReviewerSignedUrl(params: {
    actor: AdminActorIdentity | null | undefined;
    profileId: string;
    docKey: string;
    ttlSeconds?: number;
    nowMs?: number;
  }): Promise<KycMediaServiceResult<SignedMediaUrlPayload>> {
    const actor = params.actor ?? null;
    if (!actor || !actor.uid || !VALID_ID_REGEX.test(actor.uid.trim())) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required.',
        messageAr: 'يجب تسجيل الدخول للمتابعة.',
      };
    }

    const profileId = (params.profileId ?? '').trim();
    if (!VALID_ID_REGEX.test(profileId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_PROFILE_ID',
        messageEn: 'Invalid profileId.',
        messageAr: 'معرف الملف غير صالح.',
      };
    }

    const spec = getKycDocumentFieldSpec(params.docKey);
    if (!spec) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_KYC_DOCUMENT_KEY',
        messageEn: 'Unsupported KYC document key.',
        messageAr: 'نوع مستند التوثيق غير مدعوم.',
      };
    }

    const actorUid = actor.uid.trim();
    const [ownershipSnap, actorAdminSnap, actorUserSnap] = await Promise.all([
      this.db.doc(FOUNDER_OWNERSHIP_DOC_PATH).get(),
      this.db.doc(`admins/${actorUid}`).get(),
      this.db.doc(`users/${actorUid}`).get(),
    ]);

    const authz = resolveAuthoritativeAdminRoleFromSnapshots({
      actor,
      ownershipSnap,
      actorAdminSnap,
      actorUserSnap,
      requiredPermission: 'profile:read',
    });
    if (!authz.ok) {
      return authz;
    }

    return this.resolveAndSignForOwner({
      ownerUid: profileId,
      docKey: spec.key,
      privateField: spec.privateField,
      ttlSeconds: params.ttlSeconds,
      nowMs: params.nowMs,
    });
  }

  /**
   * Issues a short-lived read Signed URL strictly for the authenticated document owner
   * (`actor.uid`) so providers/customers can preview their own private KYC documents
   * without storing permanent download tokens.
   */
  async issueOwnerSignedUrl(params: {
    actor: { uid: string; emailVerified: boolean } | null | undefined;
    docKey: string;
    ttlSeconds?: number;
    nowMs?: number;
  }): Promise<KycMediaServiceResult<SignedMediaUrlPayload>> {
    const actor = params.actor ?? null;
    if (!actor || !actor.uid || !VALID_ID_REGEX.test(actor.uid.trim())) {
      return {
        ok: false,
        httpStatus: 401,
        code: 'UNAUTHENTICATED',
        messageEn: 'Authentication is required.',
        messageAr: 'يجب تسجيل الدخول للمتابعة.',
      };
    }
    if (!actor.emailVerified) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'EMAIL_NOT_VERIFIED',
        messageEn: 'Verified email authentication is required.',
        messageAr: 'يجب توثيق البريد الإلكتروني أولاً.',
      };
    }

    const spec = getKycDocumentFieldSpec(params.docKey);
    if (!spec) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_KYC_DOCUMENT_KEY',
        messageEn: 'Unsupported KYC document key.',
        messageAr: 'نوع مستند التوثيق غير مدعوم.',
      };
    }

    const ownerUid = actor.uid.trim();
    const userSnap = await this.db.doc(`users/${ownerUid}`).get();
    if (userSnap.exists && userSnap.data() && userSnap.data()!.accountStatus !== 'ACTIVE') {
      return {
        ok: false,
        httpStatus: 403,
        code: 'ACCOUNT_SUSPENDED',
        messageEn: 'Suspended accounts cannot access private KYC documents.',
        messageAr: 'الحساب معلق ولا يمكن عرض مستندات التوثيق.',
      };
    }

    return this.resolveAndSignForOwner({
      ownerUid,
      docKey: spec.key,
      privateField: spec.privateField,
      ttlSeconds: params.ttlSeconds,
      nowMs: params.nowMs,
    });
  }

  private async resolveAndSignForOwner(params: {
    ownerUid: string;
    docKey: KycDocumentKey;
    privateField: string;
    ttlSeconds?: number;
    nowMs?: number;
  }): Promise<KycMediaServiceResult<SignedMediaUrlPayload>> {
    const [targetUserSnap, privateSnap] = await Promise.all([
      this.db.doc(`users/${params.ownerUid}`).get(),
      this.db.doc(`users/${params.ownerUid}/private/info`).get(),
    ]);

    if (!targetUserSnap.exists) {
      return {
        ok: false,
        httpStatus: 404,
        code: 'PROFILE_NOT_FOUND',
        messageEn: 'Target profile was not found.',
        messageAr: 'الملف المطلوب غير موجود.',
      };
    }

    const privateData = privateSnap.exists && privateSnap.data() ? privateSnap.data()! : null;
    const rawValue = privateData ? privateData[params.privateField] : undefined;

    const resolved = resolveStoredKycDocumentReference({
      rawValue,
      ownerUid: params.ownerUid,
      docKey: params.docKey,
      allowedBuckets: this.allowedBuckets,
    });
    if (!resolved.ok) {
      return {
        ok: false,
        httpStatus: resolved.code === 'MISSING_KYC_DOCUMENT' ? 404 : 400,
        code: resolved.code,
        messageEn: resolved.messageEn,
        messageAr: resolved.messageAr,
      };
    }

    const ttlSeconds = clampKycSignedUrlTtlSeconds(params.ttlSeconds ?? this.defaultTtlSeconds);
    const nowMs = params.nowMs ?? Date.now();

    try {
      const signed = await this.signer.signReadUrl({
        objectPath: resolved.objectPath,
        ttlSeconds,
        nowMs,
      });
      return {
        ok: true,
        httpStatus: 200,
        data: {
          profileId: params.ownerUid,
          docKey: params.docKey,
          objectPath: resolved.objectPath,
          signedUrl: signed.signedUrl,
          expiresAt: signed.expiresAt,
          ttlSeconds,
          legacyUrlResolved: resolved.source === 'legacy_firebase_url',
        },
      };
    } catch (err) {
      if (err instanceof KycMediaSigningError) {
        return {
          ok: false,
          httpStatus: err.httpStatus,
          code: err.code,
          messageEn: err.messageEn,
          messageAr: err.messageAr,
        };
      }
      return {
        ok: false,
        httpStatus: 503,
        code: 'KYC_MEDIA_SIGNING_FAILED',
        messageEn: 'Failed to issue short-lived signed URL for KYC document.',
        messageAr: 'تعذر إصدار رابط مؤقت لعرض المستند.',
      };
    }
  }
}
