import React, { useId, useRef, useState } from 'react';
import { Image as ImageIcon, Loader2, Upload } from 'lucide-react';
import type { Locale } from '../domain/types';
import {
  isRenderableImageSrc,
  uploadVerificationImage,
  type StorageUploadCategory,
} from '../lib/storageUpload';

interface ImageUploadFieldProps {
  id?: string;
  label: string;
  value: string;
  onChange: (nextUrl: string) => void;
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
  placeholder,
}) => {
  const isAr = locale === 'ar';
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [uploadMode, setUploadMode] = useState<'firebase_storage' | 'local_preview' | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [imgFailed, setImgFailed] = useState(false);

  const hasValue = Boolean(value && value.trim().length > 0);
  const showPreview = isRenderableImageSrc(value) && !imgFailed;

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

    setUploadMode(res.mode);
    onChange(res.url);
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={inputId} className="block text-xs font-semibold text-stone-700">
          {label}
        </label>
        <input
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

      {showPreview && (
        <div className="border border-stone-200 rounded-lg p-2 bg-stone-50 flex items-center gap-3">
          <img
            src={value}
            alt={label}
            onError={() => setImgFailed(true)}
            className="w-16 h-12 object-cover rounded border border-stone-200 bg-white shrink-0"
          />
          <div className="min-w-0 flex-1 text-[11px] space-y-0.5">
            <p className="font-semibold text-[#15803D]">
              {uploadMode === 'firebase_storage'
                ? isAr
                  ? 'مرفوعة على السحابة (Firebase Storage)'
                  : 'Uploaded to Firebase Storage'
                : uploadMode === 'local_preview'
                ? isAr
                  ? 'معاينة محلية (سجّل الدخول بحساب Google للرفع السحابي)'
                  : 'Local preview (sign in with Google for cloud upload)'
                : isAr
                ? 'معاينة الصورة المرفقة'
                : 'Attached photo preview'}
            </p>
            <p className="font-mono-num text-stone-500 truncate">
              {value.startsWith('data:image/')
                ? isAr
                  ? 'صورة محفوظة محلياً'
                  : 'Embedded local preview image'
                : value}
            </p>
          </div>
        </div>
      )}

      <div className="flex items-center gap-2">
        <ImageIcon className="w-3.5 h-3.5 text-stone-400 shrink-0" />
        <input
          id={inputId}
          type="text"
          disabled={disabled || uploading}
          value={value.startsWith('data:image/') ? '' : value}
          onChange={(e) => {
            setImgFailed(false);
            setUploadMode(null);
            onChange(e.target.value);
          }}
          placeholder={
            value.startsWith('data:image/')
              ? isAr
                ? 'تم اختيار صورة من الجهاز بنجاح'
                : 'Local photo selected'
              : placeholder ?? 'kyc/photo.jpg'
          }
          className="w-full min-h-[36px] px-2.5 py-1 text-xs font-mono-num border border-stone-300 rounded-lg bg-white"
        />
      </div>

      {errorText && (
        <p className="text-[11px] text-[#B91C1C]" role="alert">
          {errorText}
        </p>
      )}
    </div>
  );
};
