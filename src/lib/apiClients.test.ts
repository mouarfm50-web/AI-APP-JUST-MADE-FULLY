import test from 'node:test';
import assert from 'node:assert/strict';
import { isPersistenceUnavailableResponse } from './jobsClient.ts';

test('isPersistenceUnavailableResponse detects unmounted preview HTML 404 and 503 PERSISTENCE_REQUIRED', () => {
  assert.equal(isPersistenceUnavailableResponse(404, 'text/html; charset=utf-8'), true);
  assert.equal(isPersistenceUnavailableResponse(503, 'application/json', 'PERSISTENCE_REQUIRED'), true);
  assert.equal(isPersistenceUnavailableResponse(409, 'application/json', 'JOB_NOT_OPEN'), false);
  assert.equal(isPersistenceUnavailableResponse(403, 'application/json', 'FORBIDDEN_ADMIN_ACCESS'), false);
  assert.equal(isPersistenceUnavailableResponse(401, 'application/json', 'UNAUTHENTICATED'), false);
  assert.equal(isPersistenceUnavailableResponse(400, 'application/json', 'INSUFFICIENT_BALANCE'), false);
});
