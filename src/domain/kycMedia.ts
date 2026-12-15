import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };

export type KycStorageCategory = 'kyc' | 'storefront' | 'profile';

export type KycDocumentKey =
  | 'national_id_front_url'
  | 'national_id_back_url'
  | 'storefront_photo_url'
  | 'profile_photo_url'
  | 'verification_doc_url';

export type KycDocumentPrivateField =
  | 'nationalIdFrontUrl'
  | 'nationalIdBackUrl'
  | 'storefrontPhotoUrl'
  | 'profilePhotoUrl'
  | 'verificationDocUrl';

export interface KycDocumentFieldSpec {
  key: KycDocumentKey;
  privateField: KycDocumentPrivateField;
  allowedCategories: ReadonlyArray<KycStorageCategory>;
}

const KYC_DOC_FIELD_SPECS: Record<KycDocumentKey, KycDocumentFieldSpec> = {
  national_id_front_url: {
    key: 'national_id_front_url',
    privateField: 'nationalIdFrontUrl',
    allowedCategories: ['kyc'],
  },
  national_id_back_url: {
    key: 'national_id_back_url',
    privateField: 'nationalIdBackUrl',
    allowedCategories: ['kyc'],
  },
  storefront_photo_url: {
    key: 'storefront_photo_url',
    privateField: 'storefrontPhotoUrl',
    allowedCategories: ['storefront'],
  },
  profile_photo_url: {
    key: 'profile_photo_url',
    privateField: 'profilePhotoUrl',
    allowedCategories: ['profile'],
  },
  verification_doc_url: {
    key: 'verification_doc_url',
    privateField: 'verificationDocUrl',
    allowedCategories: ['kyc', 'profile'],
  },
};

const DOC_KEY_ALIASES: Record<string, KycDocumentKey> = {
  national_id_front_url: 'national_id_front_url',
  national_id_front: 'national_id_front_url',
  nationalIdFrontUrl: 'national_id_front_url',
  national_id_back_url: 'national_id_back_url',
  national_id_back: 'national_id_back_url',
  nationalIdBackUrl: 'national_id_back_url',
  storefront_photo_url: 'storefront_photo_url',
  storefront_photo: 'storefront_photo_url',
  storefrontPhotoUrl: 'storefront_photo_url',
  profile_photo_url: 'profile_photo_url',
  profile_photo: 'profile_photo_url',
  profilePhotoUrl: 'profile_photo_url',
  verification_doc_url: 'verification_doc_url',
  verification_doc: 'verification_doc_url',
  verificationDocUrl: 'verification_doc_url',
};

const VALID_OWNER_UID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const VALID_FILENAME_REGEX = /^[a-zA-Z0-9_-]{1,120}\.(jpg|jpeg|png|webp)$/i;
const CANONICAL_KYC_PATH_REGEX =
  /^users\/([a-zA-Z0-9_-]{1,128})\/(kyc|storefront|profile)\/([a-zA-Z0-9_-]{1,120}\.(?:jpg|jpeg|png|webp))$/i;

export const DEFAULT_ALLOWED_STORAGE_BUCKETS: ReadonlyArray<string> = Array.from(
  new Set(
    [
      typeof firebaseConfig.storageBucket === 'string' ? firebaseConfig.storageBucket.trim() : '',
      typeof firebaseConfig.projectId === 'string' && firebaseConfig.projectId.trim()
        ? `${firebaseConfig.projectId.trim()}.firebasestorage.app`
        : '',
      typeof firebaseConfig.projectId === 'string' && firebaseConfig.projectId.trim()
        ? `${firebaseConfig.projectId.trim()}.appspot.com`
        : '',
    ].filter(Boolean)
  )
);

export function getKycDocumentFieldSpec(rawKey: string | null | undefined): KycDocumentFieldSpec | null {
  if (typeof rawKey !== 'string') return null;
  const canonical = DOC_KEY_ALIASES[rawKey.trim()];
  if (!canonical) return null;
  return KYC_DOC_FIELD_SPECS[canonical];
}

export function isCanonicalKycObjectPath(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 320) return false;
  if (
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('%')
  ) {
    return false;
  }
  return CANONICAL_KYC_PATH_REGEX.test(trimmed);
}

export type KycPathValidationResult =
  | {
      ok: true;
      objectPath: string;
      ownerUid: string;
      category: KycStorageCategory;
      fileName: string;
    }
  | {
      ok: false;
      code: 'INVALID_KYC_OBJECT_PATH' | 'FORBIDDEN_KYC_OBJECT_OWNER' | 'INVALID_KYC_DOCUMENT_KEY';
      messageEn: string;
      messageAr: string;
    };

/**
 * Strictly validates a NEWLY submitted KYC/storefront/profile objectPath.
 * Rejects external HTTP(S) URLs, `data:`/`blob:`/`javascript:`/`gs:` URIs,
 * path traversal, wrong category, and paths belonging to a different user.
 */
export function validateSubmittedKycObjectPath(params: {
  rawValue: unknown;
  ownerUid: string;
  docKey: string;
}): KycPathValidationResult {
  const spec = getKycDocumentFieldSpec(params.docKey);
  if (!spec) {
    return {
      ok: false,
      code: 'INVALID_KYC_DOCUMENT_KEY',
      messageEn: 'Unsupported KYC document field key.',
      messageAr: 'نوع مستند التوثيق غير صالح.',
    };
  }

  if (!VALID_OWNER_UID_REGEX.test(params.ownerUid)) {
    return {
      ok: false,
      code: 'INVALID_KYC_OBJECT_PATH',
      messageEn: 'Invalid owner identifier for KYC document.',
      messageAr: 'معرف صاحب المستند غير صالح.',
    };
  }

  if (typeof params.rawValue !== 'string') {
    return {
      ok: false,
      code: 'INVALID_KYC_OBJECT_PATH',
      messageEn: 'KYC document must be an uploaded private Firebase Storage object path.',
      messageAr: 'يجب رفع مستند التوثيق مباشرة عبر التخزين السحابي الخاص بالمنصة.',
    };
  }

  const trimmed = params.rawValue.trim();
  if (!trimmed || trimmed.length > 320) {
    return {
      ok: false,
      code: 'INVALID_KYC_OBJECT_PATH',
      messageEn: 'KYC document object path is empty or exceeds maximum length.',
      messageAr: 'مسار مستند التوثيق فارغ أو يتجاوز الحد المسموح.',
    };
  }

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('data:') ||
    lower.startsWith('blob:') ||
    lower.startsWith('javascript:') ||
    lower.startsWith('gs://') ||
    trimmed.startsWith('/') ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('%')
  ) {
    return {
      ok: false,
      code: 'INVALID_KYC_OBJECT_PATH',
      messageEn:
        'External URLs and inline data URIs are not accepted for KYC documents. Upload the image directly to private Storage.',
      messageAr:
        'الروابط الخارجية أو الصور المضمنة غير مقبولة لمستندات التوثيق. يرجى رفع الصورة مباشرة عبر التطبيق.',
    };
  }

  const match = CANONICAL_KYC_PATH_REGEX.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      code: 'INVALID_KYC_OBJECT_PATH',
      messageEn:
        'KYC document path must match users/{uid}/{category}/{file}.{jpg|jpeg|png|webp}.',
      messageAr: 'مسار مستند التوثيق غير مطابق لصيغة التخزين المعتمدة.',
    };
  }

  const [, pathOwnerUid, rawCategory, fileName] = match;
  const category = rawCategory.toLowerCase() as KycStorageCategory;

  if (pathOwnerUid !== params.ownerUid) {
    return {
      ok: false,
      code: 'FORBIDDEN_KYC_OBJECT_OWNER',
      messageEn: 'KYC document path must belong to the authenticated user.',
      messageAr: 'مسار مستند التوثيق لا يطابق صاحب الحساب المسجل.',
    };
  }

  if (!spec.allowedCategories.includes(category)) {
    return {
      ok: false,
      code: 'INVALID_KYC_OBJECT_PATH',
      messageEn: `KYC document category (${category}) is not valid for ${spec.key}.`,
      messageAr: 'تصنيف مجلد الصورة لا يطابق نوع مستند التوثيق المطلوب.',
    };
  }

  if (!VALID_FILENAME_REGEX.test(fileName)) {
    return {
      ok: false,
      code: 'INVALID_KYC_OBJECT_PATH',
      messageEn: 'KYC document file name or extension is invalid.',
      messageAr: 'اسم ملف الصورة أو امتداده غير صالح.',
    };
  }

  return {
    ok: true,
    objectPath: `users/${pathOwnerUid}/${category}/${fileName}`,
    ownerUid: pathOwnerUid,
    category,
    fileName,
  };
}

/**
 * Transitional reader helper ONLY for EXISTING legacy Firestore documents that still
 * hold a Firebase Storage download URL for THIS project's own Storage bucket.
 *
 * Extracts and strictly validates the underlying canonical `objectPath` so permanent
 * `?token=...` URLs are never returned to clients and external URLs are still rejected.
 */
export function extractLegacyFirebaseStorageObjectPath(params: {
  rawValue: unknown;
  ownerUid: string;
  docKey: string;
  allowedBuckets?: ReadonlyArray<string>;
}): KycPathValidationResult {
  if (typeof params.rawValue !== 'string' || !params.rawValue.trim()) {
    return {
      ok: false,
      code: 'INVALID_KYC_OBJECT_PATH',
      messageEn: 'Legacy storage reference is empty.',
      messageAr: 'مرجع المستند المخزن فارغ.',
    };
  }

  const trimmed = params.rawValue.trim();
  const buckets = new Set(
    (params.allowedBuckets && params.allowedBuckets.length > 0
      ? params.allowedBuckets
      : DEFAULT_ALLOWED_STORAGE_BUCKETS
    ).map((b) => b.trim().toLowerCase())
  );

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: 'INVALID_KYC_OBJECT_PATH',
      messageEn: 'Invalid URL format in legacy storage reference.',
      messageAr: 'صيغة رابط المستند المخزن غير صالحة.',
    };
  }

  if (parsedUrl.protocol !== 'https:') {
    return {
      ok: false,
      code: 'INVALID_KYC_OBJECT_PATH',
      messageEn: 'Only HTTPS Firebase Storage URLs from this project bucket are recognized.',
      messageAr: 'يُقبل فقط التخزين السحابي المعتمد للمنصة.',
    };
  }

  const host = parsedUrl.hostname.toLowerCase();
  let bucket = '';
  let decodedPath = '';

  if (host === 'firebasestorage.googleapis.com') {
    // Format: /v0/b/{bucket}/o/{encodedObjectPath}
    const m = /^\/v0\/b\/([^/]+)\/o\/(.+)$/.exec(parsedUrl.pathname);
    if (!m) {
      return {
        ok: false,
        code: 'INVALID_KYC_OBJECT_PATH',
        messageEn: 'Unrecognized Firebase Storage URL path.',
        messageAr: 'صيغة مسار Firebase Storage غير صالحة.',
      };
    }
    bucket = decodeURIComponent(m[1]).toLowerCase();
    try {
      decodedPath = decodeURIComponent(m[2]);
    } catch {
      return {
        ok: false,
        code: 'INVALID_KYC_OBJECT_PATH',
        messageEn: 'Malformed percent-encoding in legacy Firebase Storage URL.',
        messageAr: 'ترميز مسار المستند غير صالح.',
      };
    }
  } else if (host === 'storage.googleapis.com') {
    // Format: /{bucket}/{objectPath}
    const m = /^\/([^/]+)\/(.+)$/.exec(parsedUrl.pathname);
    if (!m) {
      return {
        ok: false,
        code: 'INVALID_KYC_OBJECT_PATH',
        messageEn: 'Unrecognized GCS URL path.',
        messageAr: 'صيغة مسار التخزين السحابي غير صالحة.',
      };
    }
    bucket = decodeURIComponent(m[1]).toLowerCase();
    try {
      decodedPath = decodeURIComponent(m[2]);
    } catch {
      return {
        ok: false,
        code: 'INVALID_KYC_OBJECT_PATH',
        messageEn: 'Malformed percent-encoding in legacy GCS URL.',
        messageAr: 'ترميز مسار المستند غير صالح.',
      };
    }
  } else {
    return {
      ok: false,
      code: 'INVALID_KYC_OBJECT_PATH',
      messageEn: 'External hosts are not trusted for KYC document storage.',
      messageAr: 'الروابط الخارجية غير موثوقة ولا يُسمح بعرضها كمستندات توثيق.',
    };
  }

  if (!buckets.has(bucket)) {
    return {
      ok: false,
      code: 'INVALID_KYC_OBJECT_PATH',
      messageEn: 'Storage bucket does not belong to this Sanayee project.',
      messageAr: 'حاوية التخزين لا تتبع هذا المشروع.',
    };
  }

  return validateSubmittedKycObjectPath({
    rawValue: decodedPath,
    ownerUid: params.ownerUid,
    docKey: params.docKey,
  });
}

export type StoredKycReferenceResolution =
  | {
      ok: true;
      objectPath: string;
      source: 'canonical_path' | 'legacy_firebase_url';
      ownerUid: string;
      category: KycStorageCategory;
    }
  | {
      ok: false;
      code: 'MISSING_KYC_DOCUMENT' | 'INVALID_KYC_OBJECT_PATH' | 'FORBIDDEN_KYC_OBJECT_OWNER' | 'INVALID_KYC_DOCUMENT_KEY';
      messageEn: string;
      messageAr: string;
    };

/**
 * Resolves a stored KYC reference from Firestore `users/{uid}/private/info`:
 * 1. Canonical `objectPath` (`users/{uid}/{category}/{file}.{ext}`) -> returns directly.
 * 2. Legacy Firebase Storage download URL pointing to THIS project's own bucket -> extracts
 *    and validates the canonical `objectPath` (stripping any permanent `?token=...`).
 * 3. Anything else (arbitrary external URL, `data:`, foreign path) -> strictly rejected.
 */
export function resolveStoredKycDocumentReference(params: {
  rawValue: unknown;
  ownerUid: string;
  docKey: string;
  allowedBuckets?: ReadonlyArray<string>;
}): StoredKycReferenceResolution {
  if (typeof params.rawValue !== 'string' || !params.rawValue.trim()) {
    return {
      ok: false,
      code: 'MISSING_KYC_DOCUMENT',
      messageEn: 'Requested KYC document is not attached to this profile.',
      messageAr: 'مستند التوثيق المطلوب غير مرفق في هذا الملف.',
    };
  }

  const trimmed = params.rawValue.trim();
  if (!trimmed.toLowerCase().startsWith('https://')) {
    const direct = validateSubmittedKycObjectPath({
      rawValue: trimmed,
      ownerUid: params.ownerUid,
      docKey: params.docKey,
    });
    if (!direct.ok) return direct;
    return {
      ok: true,
      objectPath: direct.objectPath,
      source: 'canonical_path',
      ownerUid: direct.ownerUid,
      category: direct.category,
    };
  }

  const legacy = extractLegacyFirebaseStorageObjectPath({
    rawValue: trimmed,
    ownerUid: params.ownerUid,
    docKey: params.docKey,
    allowedBuckets: params.allowedBuckets,
  });
  if (!legacy.ok) return legacy;
  return {
    ok: true,
    objectPath: legacy.objectPath,
    source: 'legacy_firebase_url',
    ownerUid: legacy.ownerUid,
    category: legacy.category,
  };
}
