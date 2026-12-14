import React, { useEffect, useId, useRef, useState } from 'react';
import { Image as ImageIcon, Loader2, Lock, RefreshCw, Upload } from 'lucide-react';
import { isCanonicalKycObjectPath } from '../domain/kycMedia';
import type { Locale } from '../domain/types';
import { getMyKycDocumentSignedUrlViaServer } from '../lib/accountClient';
import { auth } from '../lib/firebase';
import {
  uploadVerificationImage,
  type StorageUploadCategory,
} from '../lib/storageUpload';

interface ImageUploadFieldProps {
  id?: string;
  label: string;
  value: string;
  onChange: (nextObjectPath: string) => void;
  category: StorageUploadCategory;
  docKey: string;
  locale: Locale;
  disabled?: boolean;
  placeholder?: string;
}

export const ImageUploadField: React.FC<ImageUploadFieldProps> = ({
  id,
  label,
  value,
  onChange,
  category,
  docKey,
  locale,
  disabled = false,
}) => {
  const isAr = locale === 'ar';
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const blobUrlRef = useRef<string | null>(null);

  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [uploadMode, setUploadMode] = useState<'firebase_storage' | 'local_preview' | null>(null);
  const [localPreviewSrc, setLocalPreviewSrc] = useState<string | null>(null);
  const [signedPreviewSrc, setSignedPreviewSrc] = useState<string | null>(null);
  const [loadingSignedPreview, setLoadingSignedPreview] = useState(false);
  const [signedRefreshTick, setSignedRefreshTick] = useState(0);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [imgFailed, setImgFailed] = useState(false);

  const trimmedValue = (value ?? '').trim();
  const hasValue = trimmedValue.length > 0;
  const isCanonicalPath = isCanonicalKycObjectPath(trimmedValue);
  const isLocalDataPreview = trimmedValue.startsWith('data:image/');

  // Clean up any transient blob URL when component unmounts
  useEffect(() => {
    return () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, []);

  // Fetch short-lived owner Signed URL when viewing an already-saved private Storage objectPath
  useEffect(() => {
    if (!isCanonicalPath || localPreviewSrc || !auth.currentUser) {
      setSignedPreviewSrc(null);
      return;
    }
    let cancelled = false;
    setLoadingSignedPreview(true);
    setImgFailed(false);
    void getMyKycDocumentSignedUrlViaServer(docKey).then((res) => {
      if (cancelled) return;
      setLoadingSignedPreview(false);
      if (res.ok && res.data.objectPath === trimmedValue) {
        setSignedPreviewSrc(res.data.signedUrl);
      } else {
        setSignedPreviewSrc(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isCanonicalPath, localPreviewSrc, docKey, trimmedValue, signedRefreshTick]);

  const effectivePreviewSrc =
    localPreviewSrc ?? (isLocalDataPreview ? trimmedValue : signedPreviewSrc);
  const showPreview = Boolean(effectivePreviewSrc && !imgFailed);

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setErrorText(null);
    setUploading(true);
    setProgress(5);
    setImgFailed(false);

    const res = await uploadVerificationImage({
      file,
      category,
      docKey,
      onProgress: (pct) => setProgress(pct),
    });

    setUploading(false);
    if (!res.ok) {
      setErrorText(isAr ? res.messageAr : res.messageEn);
      setProgress(0);
      return;
    }

    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
    if (res.localPreviewUrl && res.localPreviewUrl.startsWith('blob:')) {
      blobUrlRef.current = res.localPreviewUrl;
      setLocalPreviewSrc(res.localPreviewUrl);
    } else if (res.mode === 'local_preview') {
      setLocalPreviewSrc(res.url);
    } else {
      setLocalPreviewSrc(null);
    }

    setSignedPreviewSrc(null);
    setUploadMode(res.mode);
    onChange(res.objectPath ?? res.url);
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={inputId} className="block text-xs font-semibold text-stone-700">
          {label}
        </label>
        <input
          id={inputId}
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          disabled={disabled || uploading}
          onChange={(e) => void handleFileSelected(e)}
          className="sr-only"
          aria-label={label}
        />
        <button
          type="button"
          disabled={disabled || uploading}
          onClick={() => fileInputRef.current?.click()}
          className="min-h-[36px] px-3 py-1.5 text-xs font-semibold text-[#0F766E] bg-emerald-50/70 hover:bg-emerald-100/80 border border-emerald-200 rounded-lg inline-flex items-center gap-1.5 disabled:opacity-40 whitespace-nowrap"
        >
          {uploading ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
          ) : (
            <Upload className="w-3.5 h-3.5 shrink-0" />
          )}
          <span>
            {uploading
              ? isAr
                ? `جاري الرفع (${progress}%)`
                : `Uploading (${progress}%)`
              : hasValue
              ? isAr
                ? 'رفع صورة جديدة'
                : 'Upload New Photo'
              : isAr
              ? 'اختيار ورفع صورة'
              : 'Choose & Upload Photo'}
          </span>
        </button>
      </div>

      {uploading && (
        <div className="w-full h-1.5 bg-stone-200 rounded-sm overflow-hidden">
          <div
            className="h-full bg-[#0F766E] transition-all duration-150"
            style={{ width: `${Math.max(8, progress)}%` }}
          />
        </div>
      )}

      {showPreview ? (
        <div className="border border-stone-200 rounded-lg p-2 bg-stone-50 flex items-center gap-3">
          <img
            src={effectivePreviewSrc ?? ''}
            alt={label}
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
            className="w-16 h-12 object-cover rounded border border-stone-200 bg-white shrink-0"
          />
          <div className="min-w-0 flex-1 text-[11px] space-y-0.5">
            <p className="font-semibold text-[#15803D] flex items-center gap-1">
              <Lock className="w-3 h-3 shrink-0" />
              <span>
                {uploadMode === 'firebase_storage' || isCanonicalPath
                  ? isAr
                    ? 'محفوظة في التخزين السحابي الخاص (رابط مؤقت آمن)'
                    : 'Stored privately in Firebase Storage (short-lived link)'
                  : isAr
                  ? 'معاينة محلية (سجّل الدخول بحساب Google للرفع السحابي)'
                  : 'Local preview (sign in with Google for cloud upload)'}
              </span>
            </p>
            <p className="font-mono-num text-stone-500 truncate">
              {isLocalDataPreview
                ? isAr
                  ? 'صورة محفوظة محلياً'
                  : 'Embedded local preview image'
                : trimmedValue}
            </p>
          </div>
          {isCanonicalPath && !localPreviewSrc && (
            <button
              type="button"
              onClick={() => setSignedRefreshTick((n) => n + 1)}
              className="p-1.5 text-stone-500 hover:text-[#0F766E] rounded border border-stone-200 bg-white"
              title={isAr ? 'تحديث رابط المعاينة المؤقت' : 'Refresh temporary preview link'}
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      ) : hasValue ? (
        <div className="border border-stone-200 rounded-lg px-2.5 py-2 bg-stone-50 flex items-center justify-between gap-2 text-[11px] text-stone-600">
          <div className="flex items-center gap-2 min-w-0">
            {loadingSignedPreview ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0F766E] shrink-0" />
            ) : (
              <ImageIcon className="w-3.5 h-3.5 text-stone-400 shrink-0" />
            )}
            <span className="font-mono-num truncate">
              {isCanonicalPath
                ? trimmedValue
                : isAr
                ? 'مرجع صورة يتطلب إعادة الرفع مباشرة عبر التطبيق'
                : 'Image reference requires direct upload via app'}
            </span>
          </div>
          {isCanonicalPath && auth.currentUser && (
            <button
              type="button"
              onClick={() => setSignedRefreshTick((n) => n + 1)}
              className="text-[11px] font-semibold text-[#0F766E] hover:underline whitespace-nowrap"
            >
              {isAr ? 'تحميل المعاينة' : 'Load Preview'}
            </button>
          )}
        </div>
      ) : (
        <p className="text-[11px] text-stone-500 flex items-center gap-1.5">
          <Lock className="w-3 h-3 text-stone-400 shrink-0" />
          <span>
            {isAr
              ? 'الرفع المباشر فقط (JPG أو PNG أو WebP بحد أقصى 5 ميجابايت) — لا يُقبل إدخال روابط خارجية.'
              : 'Direct upload only (JPG, PNG, or WebP up to 5 MB) — external URLs are not accepted.'}
          </span>
        </p>
      )}

      {errorText && (
        <p className="text-[11px] text-[#B91C1C]" role="alert">
          {errorText}
        </p>
      )}
    </div>
  );
};
