import { ref, uploadBytesResumable } from 'firebase/storage';
import { auth, storage } from './firebase';

export type StorageUploadCategory = 'kyc' | 'storefront' | 'profile';

export const MAX_IMAGE_UPLOAD_BYTES = 5 * 1024 * 1024;

export const ALLOWED_IMAGE_MIME_TYPES = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export interface FileValidationResult {
  ok: boolean;
  ext: 'jpg' | 'png' | 'webp';
  code?: 'EMPTY_FILE' | 'FILE_TOO_LARGE' | 'UNSUPPORTED_IMAGE_TYPE';
  messageEn?: string;
  messageAr?: string;
}

export function validateImageUploadFile(file: {
  name: string;
  type: string;
  size: number;
}): FileValidationResult {
  const mime = (file.type || '').trim().toLowerCase();
  const extFromMime =
    mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : mime === 'image/jpeg' ? 'jpg' : null;

  if (!extFromMime || !ALLOWED_IMAGE_MIME_TYPES.has(mime)) {
    return {
      ok: false,
      ext: 'jpg',
      code: 'UNSUPPORTED_IMAGE_TYPE',
      messageEn: 'Unsupported image format. Please choose a JPG, PNG, or WebP photo.',
      messageAr: 'صيغة الصورة غير مدعومة. يرجى اختيار صورة بصيغة JPG أو PNG أو WebP.',
    };
  }

  if (!Number.isFinite(file.size) || file.size <= 0) {
    return {
      ok: false,
      ext: extFromMime,
      code: 'EMPTY_FILE',
      messageEn: 'Selected image file is empty.',
      messageAr: 'ملف الصورة المختار فارغ.',
    };
  }

  if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
    return {
      ok: false,
      ext: extFromMime,
      code: 'FILE_TOO_LARGE',
      messageEn: 'Image exceeds the 5 MB upload limit. Please compress or choose a smaller photo.',
      messageAr: 'حجم الصورة يتجاوز الحد الأقصى (5 ميجابايت). يرجى اختيار صورة أصغر.',
    };
  }

  return { ok: true, ext: extFromMime };
}

export type ImageSignatureKind = 'jpeg' | 'png' | 'webp';

/**
 * Inspects the leading file header bytes to verify genuine JPEG, PNG, or WebP encoding
 * regardless of file extension or browser-supplied MIME label.
 */
export function inspectImageMagicBytes(bytes: Uint8Array): ImageSignatureKind | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'png';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'webp';
  }
  return null;
}

export async function validateImageMagicBytes(
  file: Blob & { type?: string }
): Promise<
  | { ok: true; detected: ImageSignatureKind }
  | {
      ok: false;
      code: 'INVALID_IMAGE_MAGIC_BYTES';
      messageEn: string;
      messageAr: string;
    }
> {
  try {
    const headerBuffer = await file.slice(0, 12).arrayBuffer();
    const detected = inspectImageMagicBytes(new Uint8Array(headerBuffer));
    if (!detected) {
      return {
        ok: false,
        code: 'INVALID_IMAGE_MAGIC_BYTES',
        messageEn:
          'File contents do not match a valid JPG, PNG, or WebP image signature.',
        messageAr:
          'محتوى الملف لا يطابق توقيع صورة صالحة بصيغة JPG أو PNG أو WebP.',
      };
    }

    const mime = (file.type || '').trim().toLowerCase();
    if (mime) {
      const expectedFromMime: ImageSignatureKind | null =
        mime === 'image/jpeg'
          ? 'jpeg'
          : mime === 'image/png'
          ? 'png'
          : mime === 'image/webp'
          ? 'webp'
          : null;
      if (!expectedFromMime || expectedFromMime !== detected) {
        return {
          ok: false,
          code: 'INVALID_IMAGE_MAGIC_BYTES',
          messageEn:
            'Image file signature does not match its declared image format.',
          messageAr:
            'توقيع ملف الصورة لا يتطابق مع صيغة الصورة المعلنة.',
        };
      }
    }

    return { ok: true, detected };
  } catch {
    return {
      ok: false,
      code: 'INVALID_IMAGE_MAGIC_BYTES',
      messageEn: 'Could not verify image file signature.',
      messageAr: 'تعذر التحقق من توقيع ملف الصورة.',
    };
  }
}

export function buildStorageObjectPath(params: {
  uid: string;
  category: StorageUploadCategory;
  docKey: string;
  ext: 'jpg' | 'png' | 'webp';
  nowMs?: number;
}): string {
  const safeUid = params.uid.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128) || 'user';
  const safeKey = params.docKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'photo';
  const ts = Math.floor(params.nowMs ?? Date.now());
  return `users/${safeUid}/${params.category}/${safeKey}_${ts}.${params.ext}`;
}

export function isRenderableImageSrc(url: string | null | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  return (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('data:image/') ||
    trimmed.startsWith('blob:')
  );
}

export type ImageUploadResult =
  | {
      ok: true;
      mode: 'firebase_storage' | 'local_preview';
      /**
       * In `firebase_storage` mode this is strictly the canonical private Storage `objectPath`
       * (NEVER a permanent download token URL).
       */
      url: string;
      objectPath?: string;
      /**
       * Transient browser-local object URL (`blob:...`) used ONLY for immediate in-page preview
       * after a cloud upload; must NEVER be persisted to Firestore.
       */
      localPreviewUrl?: string;
    }
  | {
      ok: false;
      code: string;
      messageEn: string;
      messageAr: string;
    };

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read image preview.'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('File read error.'));
    reader.readAsDataURL(file);
  });
}

/**
 * Uploads a verification/storefront/profile photo to private Firebase Storage when signed in
 * (`storage.rules` enforces MIME, 5 MB limit, valid filename, and `auth.uid == userId`).
 *
 * SECURITY (P0-02):
 * - NEVER calls `getDownloadURL()` and NEVER creates or stores permanent download tokens.
 * - Returns ONLY the canonical `objectPath` (`users/{uid}/{category}/{file}.{ext}`) to persist.
 * - Rejects unverified signed-in Firebase accounts instead of silently falling back to `data:`.
 * - Local `data:` preview fallback is restricted strictly to unauthenticated offline demo mode.
 */
export async function uploadVerificationImage(params: {
  file: File;
  category: StorageUploadCategory;
  docKey: string;
  onProgress?: (percent: number) => void;
}): Promise<ImageUploadResult> {
  const validation = validateImageUploadFile(params.file);
  if (!validation.ok) {
    return {
      ok: false,
      code: validation.code ?? 'INVALID_IMAGE',
      messageEn: validation.messageEn ?? 'Invalid image file.',
      messageAr: validation.messageAr ?? 'ملف الصورة غير صالح.',
    };
  }

  const magicValidation = await validateImageMagicBytes(params.file);
  if (!magicValidation.ok) {
    return magicValidation;
  }

  const user = auth.currentUser;
  if (!user) {
    try {
      const dataUrl = await readFileAsDataUrl(params.file);
      params.onProgress?.(100);
      return {
        ok: true,
        mode: 'local_preview',
        url: dataUrl,
        localPreviewUrl: dataUrl,
      };
    } catch {
      return {
        ok: false,
        code: 'PREVIEW_READ_FAILED',
        messageEn: 'Could not read image file for local preview.',
        messageAr: 'تعذر قراءة ملف الصورة للمعاينة المحلية.',
      };
    }
  }

  if (!user.emailVerified) {
    return {
      ok: false,
      code: 'EMAIL_NOT_VERIFIED',
      messageEn: 'Please verify your email address before uploading private verification documents.',
      messageAr: 'يجب توثيق البريد الإلكتروني قبل رفع مستندات التحقق إلى التخزين السحابي.',
    };
  }

  const objectPath = buildStorageObjectPath({
    uid: user.uid,
    category: params.category,
    docKey: params.docKey,
    ext: validation.ext,
  });

  try {
    const storageRef = ref(storage, objectPath);
    const task = uploadBytesResumable(storageRef, params.file, {
      contentType: params.file.type,
    });

    await new Promise<void>((resolve, reject) => {
      task.on(
        'state_changed',
        (snapshot) => {
          if (snapshot.totalBytes > 0) {
            const pct = Math.min(
              99,
              Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100)
            );
            params.onProgress?.(pct);
          }
        },
        (err) => reject(err),
        () => resolve()
      );
    });

    const localPreviewUrl =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(params.file)
        : undefined;

    params.onProgress?.(100);
    return {
      ok: true,
      mode: 'firebase_storage',
      url: objectPath,
      objectPath,
      localPreviewUrl,
    };
  } catch (err) {
    const rawCode =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code ?? 'STORAGE_UPLOAD_FAILED')
        : 'STORAGE_UPLOAD_FAILED';
    if (rawCode === 'storage/unauthorized') {
      return {
        ok: false,
        code: rawCode,
        messageEn: 'Firebase Storage rejected this upload (check verified account and Storage rules).',
        messageAr: 'رفضت خدمة التخزين رفع الصورة (تأكد من تفعيل البريد ونشر قواعد Storage).',
      };
    }
    return {
      ok: false,
      code: rawCode,
      messageEn:
        err instanceof Error
          ? err.message
          : 'Failed to upload image to Firebase Storage. Please retry.',
      messageAr: 'تعذر رفع الصورة إلى Firebase Storage. تأكد من تفعيل Storage وحاول مرة أخرى.',
    };
  }
}
