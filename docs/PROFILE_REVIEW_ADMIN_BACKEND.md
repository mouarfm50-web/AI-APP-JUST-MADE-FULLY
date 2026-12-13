# Profile Review Admin Backend — Firestore Persistence & Firebase Auth Architecture

**Status:** Implemented & locally verified (NOT deployed to Cloud Run or Firebase)  
**Target Firebase / GCP Project:** `scenic-slate-d4cnq`  
**Target Named Firestore Database:** `ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0`  
**Bootstrap Founder Super Admin Email:** `coolmou245@gmail.com`

---

## 1. Architecture Overview

The `/api/admin/*` backend follows the same clean separation and lazy Firebase Admin SDK initialization pattern established by `FirestorePaymobPersistenceAdapter`:

| Layer | Module | Responsibility |
| :--- | :--- | :--- |
| **Pure Domain Engine** | `src/domain/profileReview.ts` | Role/permission matrix (`SUPER_ADMIN`, `ADMIN`, `PROFILE_REVIEW_ADMIN`), review validation rules, Blueprint §D.5 KYC document requirements, in-memory state transitions. |
| **Firebase Auth Middleware** | `src/backend/firebaseAdminAuth.ts` | Verifies `Authorization: Bearer <Firebase ID Token>` via `firebase-admin/auth` `verifyIdToken()`, maps missing/invalid/expired/revoked tokens to HTTP `401`, ignores client-supplied UID/role headers, enforces fail-closed Production/Local separation. |
| **Firestore Persistence Adapter** | `src/backend/firestoreProfileReviewAdapter.ts` | Transactional Firestore adapter persisting role assignments, append-only role history, review decisions, internal notes, profile status/version updates, and audit logs without introducing duplicate collections. |
| **Express Admin Service & Router** | `src/backend/profileReviewAdmin.ts` | Delegates to `FirestoreProfileReviewPersistenceAdapter` when `ENABLE_FIRESTORE_PERSISTENCE=true` or in-memory domain state in local Preview; enforces RBAC middleware across profile review, role management, and restricted financial/account routes. |
| **Server Entry Point** | `server.ts` | Validates startup security config, wires auth & persistence adapters in full-app mode, and keeps `WEBHOOK_ONLY_MODE=true` (`Dockerfile.webhook`) 100% isolated from all `/api/admin/*` code and routes. |

---

## 2. Authoritative Firestore Schema & Collections (Zero Duplicates)

Every read and write maps directly to existing entities in `firebase-blueprint.json` and `firestore.rules`:

- `/admins/{adminId}` (`AdminRecord`) — Authoritative admin role and `ACTIVE` / `REVOKED` status. Checked inside transactions so revocation takes effect immediately on the very next request.
- `/admin_role_history/{entryId}` (`AdminRoleHistoryEntry`, append-only) — Immutable `ASSIGNED` / `REVOKED` log written atomically with `/admins/{adminId}`.
- `/users/{userId}` (`UserProfile`) — Only review-scoped fields (`kycStatus` or `profileReviewStatus`, `kycRejectionReason`, `reviewRound`, `reviewVersion`, and `isAvailable: false` when a provider is no longer `APPROVED`) are updated on review decisions. `role` and `accountStatus` are never modified by profile reviews; `internalNote` is never written here.
- `/users/{userId}/private/info` (`UserPrivateInfo`) — Read-only during review to inspect submitted KYC documents (`nationalIdFrontUrl`, `nationalIdBackUrl`, `storefrontPhotoUrl`, `profilePhotoUrl`, `verificationDocUrl`) and email/phone details.
- `/profile_reviews/{reviewId}` (`ProfileReviewRecord`, append-only) — Immutable review decision audit trail with `previousVersion` and `newVersion == previousVersion + 1`.
- `/profile_review_notes/{noteId}` (`ProfileReviewNote`, append-only) — Strictly internal reviewer notes, never exposed to end users.
- `/audit_logs/{logId}` (`AuditLog`, append-only) — Immutable operational audit trail written atomically alongside every role or review mutation.

### Concurrency, Pagination & Performance Guarantees
- Every mutation (`assignProfileReviewAdmin`, `revokeProfileReviewAdmin`, `submitReviewDecision`, `addInternalNote`) executes inside a single Firestore `runTransaction()` with strict **all-reads-before-writes** ordering and is wrapped in `runWithContentionRetry` (full-jitter exponential backoff on transient `ABORTED` conflicts).
- `submitReviewDecision` enforces optimistic concurrency (`expectedVersion === currentVersion`), returning HTTP `409 CONCURRENT_REVIEW_CONFLICT` with zero writes on stale or competing updates.
- Optional `idempotencyKey` (JSON body field or `x-idempotency-key` header) derives deterministic document IDs (`prev_idem_*`, `pnote_idem_*`, `rolehist_idem_*`) checked inside the transaction so retries return `duplicate: true` with zero duplicate writes. Generated non-idempotent IDs use high-entropy random hex (`crypto.randomBytes(10)`) to avoid Firestore `__name__` tablet write hotspots.
- `GET /api/admin/profiles` supports deterministic `(createdAt DESC, __name__ DESC)` cursor pagination (`pageSize`, `cursor`, `nextCursor`, `hasMore`), parallel `PROVIDER`/`CUSTOMER` queries, batched `db.getAll()` hydration of `users/{uid}/private/info`, and O(1) exact UID/email lookup (`firebase-admin/auth` `getUserByEmail` → `collectionGroup('private').where('email', '==', email).limit(1)`).
- Read-only `GET` admin routes authorize once inside the service method (eliminating redundant duplicate `admins/{uid}` reads).

---

## 3. Production / Local Authentication Separation

| Environment Variables | Active Auth Mode | Persistence | Startup Behavior |
| :--- | :--- | :--- | :--- |
| `NODE_ENV=development` (default preview) | `local_dev` | In-memory seed state | Local Preview works out of the box; client role headers still ignored. |
| `NODE_ENV=development` + `ADMIN_AUTH_MODE=firebase` | `firebase` | In-memory or Firestore | Requires real Firebase Bearer ID tokens on `/api/admin/*`. |
| `NODE_ENV=development` + `ENABLE_FIRESTORE_PERSISTENCE=true` | `firebase` (forced) | Firestore (`firebase-admin`) | Automatically switches to fail-closed Firebase Bearer auth. |
| `NODE_ENV=production` + `ENABLE_FIRESTORE_PERSISTENCE=true` | `firebase` (mandatory) | Firestore (`firebase-admin`) | Production hosted mode (ADC, zero JSON keys). |
| `NODE_ENV=production` + `ADMIN_AUTH_MODE=local_dev` | **BLOCKED** | N/A | **Fails closed at startup** (`INSECURE_AUTH_CONFIG`). |
| `NODE_ENV=production` + `ENABLE_FIRESTORE_PERSISTENCE=false` | **BLOCKED** | N/A | **Fails closed at startup** (`INCOMPLETE_PERSISTENCE_CONFIG`). |
| `WEBHOOK_ONLY_MODE=true` | Isolated webhook only | Paymob adapter only | Admin modules are never imported; all `/api/admin/*` return `404`. |

---

## 4. Schema, Indexing & Verification References

1. **Composite Indexes & Field Override (`firestore.indexes.json` — 30 composite indexes + 1 `fieldOverride`)**:
   - Retains all 30 composite indexes, including `users (role ASC, createdAt DESC, __name__ DESC)` alongside `(role, kycStatus, createdAt)` and `(role, profileReviewStatus, createdAt)`.
   - Adds a `fieldOverrides` entry for `collectionGroup: "private", fieldPath: "email"` (`ASCENDING` on `COLLECTION` and `COLLECTION_GROUP`) for O(1) trusted backend email resolution while `firestore.rules` keeps `allow list: if false` for clients.
2. **Legacy `/users/{userId}` Compatibility**:
   - Existing user documents lacking `reviewVersion` or `reviewRound` default safely to `1` and increment to `2` on their first review decision (matching `firestore.rules`).
3. **Legacy `/admins/{adminId}` Compatibility**:
   - Existing admin documents without `status` default to `'ACTIVE'`; without `adminRole` default to `'ADMIN'` (matching `firestore.rules`).
   - Seeding `/admins/{founderUid}` with `{ uid, email: "coolmou245@gmail.com", adminRole: "SUPER_ADMIN", status: "ACTIVE", grantedAt }` is recommended once live Firestore rules are deployed, alongside the existing `coolmou245@gmail.com` bootstrap parity.
4. **Zero Static Service-Account Keys**:
   - Backend uses Application Default Credentials (ADC) exclusively via a dedicated least-privilege Cloud Run service account (`roles/datastore.user`, optionally `roles/firebaseauth.viewer`). No JSON key files are used, committed, or accepted.
5. **Security & Pagination Hardening Updates**:
   - `firestore.rules` aligns with `FirestoreProfileReviewPersistenceAdapter` by allowing `PROFILE_REVIEW_ADMIN` to set `isAvailable: false` (never `true`) alongside review-scoped fields on `users/{userId}`.
   - `listProfiles` uses Firestore-exact UTF-8 code-unit tie-breaker ordering (preventing cursor skips on identical timestamps with mixed-case UIDs) and reuses preloaded user snapshots on exact UID search (3 total reads).
   - When `ADMIN_AUTH_MODE=firebase`, `server.ts` also enables Firebase Bearer authentication and strict owner-or-full-admin access control on `/api/payments/paymob/intention`, `/status/:paymentId`, and `/user/:userId`, backed by Firestore reads across multi-instance deployments.
   - **7 Full-Admin Operations Now Durably Persisted (`FirestoreAdminOperationsAdapter`)**: All 7 previously in-memory full-admin operations (`adjustWallet`, `createLedgerEntry`, `updateFeeConfig`, `updatePlatformSettings`, `getPaymentConfig`/`updatePaymentConfig`, `updateAccountStatus`, `runMaintenance`) are now implemented in `src/backend/firestoreAdminOperationsAdapter.ts` using transactional Firestore persistence, transaction-time RBAC verification against `/admins/{uid}`, integer piastres arithmetic, idempotency conflict detection (`409`), and immutable `/audit_logs/*` writes. Empty no-op `PATCH /api/admin/payments/config` (`{}`) returns current config without writing redundant audit entries. Full mapping is in `docs/CRITICAL_ARCHITECTURE_CLOSURE_REPORT.md` §2.
   - **Global `pendingCount` Across Paginated Queue (Priority 5A)**: Paginated `listProfiles` queries compute `pendingCount` across the full queue (`computeGlobalPendingCount` using `.count()` aggregation when available with safe fallback) while preserving the 3-read exact-UID and ≤4-read exact-email O(1) fast paths.
   - **Email Normalization & Fail-Closed Duplicate-Email Detection (Priority 5D)**: Both client writes (`src/lib/firebase.ts`) and backend lookups (`src/backend/firestoreProfileReviewAdapter.ts`) normalize `private.email` via `trim().toLowerCase()`. Exact-email lookup verifies `firebase-admin/auth` `getUserByEmail` against `users/{uid}` with fallback to `collectionGroup('private')` (`limit(2)`), failing closed with HTTP `409 DUPLICATE_EMAIL_CONFLICT` if two distinct UIDs share the same normalized `private.email`.
6. **Indexing Audit & Synthetic Stress Suite**:
   - Full query inventory, 6-category 30-index + 1-fieldOverride reconciliation matrix, reconciled cost model, worker-fenced stress harness, and 14-scenario synthetic stress/resilience benchmark results (`npm run stress:firestore`) are documented in `docs/FIRESTORE_INDEXING_PERFORMANCE_AND_STRESS_QUALIFICATION.md` and `docs/CRITICAL_ARCHITECTURE_CLOSURE_REPORT.md`.


