import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStorageObjectPath,
  inspectImageMagicBytes,
  isRenderableImageSrc,
  MAX_IMAGE_UPLOAD_BYTES,
  validateImageMagicBytes,
  validateImageUploadFile,
} from './storageUpload.ts';

test('validateImageUploadFile accepts valid JPG/PNG/WebP images within 5 MB limit', () => {
  const jpg = validateImageUploadFile({
    name: 'id-front.jpg',
    type: 'image/jpeg',
    size: 512_000,
  });
  assert.equal(jpg.ok, true);
  assert.equal(jpg.ext, 'jpg');

  const png = validateImageUploadFile({
    name: 'storefront.png',
    type: 'image/png',
    size: 1_024_000,
  });
  assert.equal(png.ok, true);
  assert.equal(png.ext, 'png');

  const webp = validateImageUploadFile({
    name: 'id-back.webp',
    type: 'image/webp',
    size: MAX_IMAGE_UPLOAD_BYTES,
  });
  assert.equal(webp.ok, true);
  assert.equal(webp.ext, 'webp');
});

test('validateImageUploadFile rejects non-images, empty files, and >5 MB uploads', () => {
  const pdf = validateImageUploadFile({
    name: 'doc.pdf',
    type: 'application/pdf',
    size: 20_000,
  });
  assert.equal(pdf.ok, false);
  assert.equal(pdf.code, 'UNSUPPORTED_IMAGE_TYPE');

  const empty = validateImageUploadFile({
    name: 'zero.jpg',
    type: 'image/jpeg',
    size: 0,
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'EMPTY_FILE');

  const tooBig = validateImageUploadFile({
    name: 'huge.png',
    type: 'image/png',
    size: MAX_IMAGE_UPLOAD_BYTES + 1,
  });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.code, 'FILE_TOO_LARGE');
});

test('inspectImageMagicBytes and validateImageMagicBytes accept genuine headers and reject spoofed or mismatched files', async () => {
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const webpBytes = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]);
  const htmlBytes = new TextEncoder().encode('<html><script>alert(1)</script></html>');
  const pdfBytes = new TextEncoder().encode('%PDF-1.7\n');

  assert.equal(inspectImageMagicBytes(jpegBytes), 'jpeg');
  assert.equal(inspectImageMagicBytes(pngBytes), 'png');
  assert.equal(inspectImageMagicBytes(webpBytes), 'webp');
  assert.equal(inspectImageMagicBytes(htmlBytes), null);
  assert.equal(inspectImageMagicBytes(pdfBytes), null);
  assert.equal(inspectImageMagicBytes(new Uint8Array([0xff, 0xd8])), null);

  const okJpeg = await validateImageMagicBytes(new Blob([jpegBytes], { type: 'image/jpeg' }));
  assert.equal(okJpeg.ok, true);
  if (okJpeg.ok) assert.equal(okJpeg.detected, 'jpeg');

  const okPng = await validateImageMagicBytes(new Blob([pngBytes], { type: 'image/png' }));
  assert.equal(okPng.ok, true);
  if (okPng.ok) assert.equal(okPng.detected, 'png');

  const okWebp = await validateImageMagicBytes(new Blob([webpBytes], { type: 'image/webp' }));
  assert.equal(okWebp.ok, true);
  if (okWebp.ok) assert.equal(okWebp.detected, 'webp');

  const spoofedHtml = await validateImageMagicBytes(new Blob([htmlBytes], { type: 'image/jpeg' }));
  assert.equal(spoofedHtml.ok, false);
  if (!spoofedHtml.ok) assert.equal(spoofedHtml.code, 'INVALID_IMAGE_MAGIC_BYTES');

  const spoofedPdf = await validateImageMagicBytes(new Blob([pdfBytes], { type: 'image/png' }));
  assert.equal(spoofedPdf.ok, false);
  if (!spoofedPdf.ok) assert.equal(spoofedPdf.code, 'INVALID_IMAGE_MAGIC_BYTES');

  const mismatchedMime = await validateImageMagicBytes(new Blob([pngBytes], { type: 'image/jpeg' }));
  assert.equal(mismatchedMime.ok, false);
  if (!mismatchedMime.ok) assert.equal(mismatchedMime.code, 'INVALID_IMAGE_MAGIC_BYTES');
});

test('buildStorageObjectPath produces storage.rules-compliant sanitized paths', () => {
  const path = buildStorageObjectPath({
    uid: 'user_abc-123',
    category: 'kyc',
    docKey: 'national_id_front',
    ext: 'jpg',
    nowMs: 1734120000000,
  });
  assert.equal(path, 'users/user_abc-123/kyc/national_id_front_1734120000000.jpg');

  const traversalSafe = buildStorageObjectPath({
    uid: '../evil/uid',
    category: 'storefront',
    docKey: '../../hack',
    ext: 'png',
    nowMs: 1734120000000,
  });
  assert.equal(traversalSafe.includes('..'), false);
  assert.equal(traversalSafe.startsWith('users/'), true);
});

test('isRenderableImageSrc safely filters previewable URLs vs placeholder strings', () => {
  assert.equal(isRenderableImageSrc('https://firebasestorage.googleapis.com/v0/b/test/o/x.jpg'), true);
  assert.equal(isRenderableImageSrc('data:image/png;base64,abc'), true);
  assert.equal(isRenderableImageSrc('kyc/storefront_photo.jpg'), false);
  assert.equal(isRenderableImageSrc(''), false);
  assert.equal(isRenderableImageSrc(null), false);
});
