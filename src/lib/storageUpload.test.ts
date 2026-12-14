import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStorageObjectPath,
  isRenderableImageSrc,
  MAX_IMAGE_UPLOAD_BYTES,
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
