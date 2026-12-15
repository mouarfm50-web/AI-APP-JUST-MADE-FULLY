# Profile Review Admin Backend — Firestore Persistence & Firebase Auth Architecture

**Status:** Implemented & locally verified (NOT deployed to Cloud Run or Firebase)  
**Target Firebase / GCP Project:** `scenic-slate-d4cnq`  
**Target Named Firestore Database:** `ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0`  
**Authoritative Founder Ownership:** `/platform_ownership/founder` (one-time locked bootstrap + two-step transfer; **zero email-based privilege bypasses**)

---

## 1. Architecture Overview

The `/api/admin/*` backend follows the same clean separation and lazy Firebase Admin SDK initialization pattern established by `FirestorePaymobPersistenceAdapter`:

| Layer | Module | Responsibility |
| :--- | :--- | :--- |
| **Pure Domain Engine** | `src/domain/profileReview.ts` | Role/permission matrix (`SUPER_ADMIN`, `ADMIN`, `PROFILE_REVIEW_ADMIN`), review validation rules, Blueprint §D.5 KYC document requirements, in-memory state transitions. |
| **Firebase Auth Middleware** | `src/backend/firebaseAdminAuth.ts` | Verifies `Authorization: Bearer <Firebase ID Token>` via `firebase-admin/auth` `verifyIdToken()`, maps missing/invalid/expired/revoked tokens to HTTP `401`, ignores client-supplied UID/role headers, enforces fail-closed Production/Local separation. |
| **Founder Ownership Service** | `src/backend/firestoreFounderOwnership.ts` | Authoritative `/platform_ownership/founder` lookup (no email bypass), one-time permanently locked bootstrap (`FOUNDER_BOOTSTRAP_*`), and atomic two-step ownership transfer (`initiate` → `accept` / `cancel`) via `/founder_transfers/{transferId}`. |
| **Firestore Persistence Adapter** | `src/backend/firestoreProfileReviewAdapter.ts` | Transactional Firestore adapter persisting role assignments, append-only role history, review decisions, internal notes, profile status/version updates, and audit logs without introducing duplicate collections. |
| **Admin Operations Adapter** | `src/backend/firestoreAdminOperationsAdapter.ts` | Transactional Firestore persistence for wallet adjustments, ledger entries, fee configs, platform settings, payment gateway config, account status, bounded maintenance (with strict reservation release), and reversal shortfall reconciliation. |
| **Express Admin Service & Router** | `src/backend/profileReviewAdmin.ts` | Delegates to Firestore adapters when `ENABLE_FIRESTORE_PERSISTENCE=true` (returning `503 PERSISTENCE_REQUIRED` for ownership/shortfall endpoints if persistence is absent); enforces RBAC middleware across profile review, role management, ownership transfer, shortfall recovery, and restricted financial/account routes. |
| **Server Entry Point** | `server.ts` | Validates startup security config, wires auth & persistence adapters in full-app mode, and keeps `WEBHOOK_ONLY_MODE=true` (`Dockerfile.webhook`) 100% isolated from all `/api/admin/*` code and routes. |

---

## 2. Authoritative Firestore Schema & Collections (Zero Duplicates)

Every read and write maps directly to existing entities in `firebase-blueprint.json` and `firestore.rules`:

- `/platform_ownership/founder` (`PlatformOwnership`) — Single authoritative Founder record (`ownerUid`, `ownerEmail`, `status: 'ACTIVE'`, `bootstrapCompleted: true`, `transferCount`, `pendingTransferId`, `version`). Checked inside transactions and `firestore.rules` alongside `/admins/{uid}`; `SUPER_ADMIN` privileges are denied to any account that is not the active `/platform_ownership/founder` owner or is `REVOKED` / suspended.
- `/founder_transfers/{transferId}` (`FounderTransfer`) — Two-step ownership transfer state (`PENDING`, `COMPLETED`, `CANCELLED`, `EXPIRED`) initiated by the current Founder and finalized only upon authenticated acceptance by `toUid`, atomically revoking the outgoing Founder and promoting the incoming Founder.
- `/admins/{adminId}` (`AdminRecord`) — Authoritative admin role and `ACTIVE` / `REVOKED` status. Checked inside transactions so revocation takes effect immediately on the very next request.
- `/admin_role_history/{entryId}` (`AdminRoleHistoryEntry`, append-only) — Immutable `ASSIGNED` / `REVOKED` log written atomically with `/admins/{adminId}` and ownership transfers.
- `/users/{userId}` (`UserProfile`) — Only review-scoped fields (`kycStatus` or `profileReviewStatus`, `kycRejectionReason`, `reviewRound`, `reviewVersion`, and `isAvailable: false` when a provider is no longer `APPROVED`) are updated on review decisions. `role` and `accountStatus` are never modified by profile reviews; `internalNote` is never written here.
- `/users/{userId}/private/info` (`UserPrivateInfo`) — Read-only during review to inspect submitted KYC documents (`nationalIdFrontUrl`, `nationalIdBackUrl`, `storefrontPhotoUrl`, `profilePhotoUrl`, `verificationDocUrl`) and email/phone details.
- `/profile_reviews/{reviewId}` (`ProfileReviewRecord`, append-only) — Immutable review decision audit trail with `previousVersion` and `newVersion == previousVersion + 1`.
- `/profile_review_notes/{noteId}` (`ProfileReviewNote`, append-only) — Strictly internal reviewer notes, never exposed to end users.
- `/reservation_reconciliations/{jobId}` (`ReservationReconciliation`) — Created atomically whenever `releaseJobReservationStrictInTx` detects a wallet/reservation discrepancy (no silent `Math.min()` truncation).
- `/reversal_shortfalls/{paymentId}` & `/reversal_shortfalls/{paymentId}/recoveries/{recoveryId}` — Tracks Paymob post-settlement refund/void deficits (`OPEN_SHORTFALL` → `PARTIALLY_RECOVERED` → `RECOVERED`) and itemized recovery operations via `POST /api/admin/reversals/shortfalls/:paymentId/reconcile`.
- `/audit_logs/{logId}` (`AuditLog`, append-only) — Immutable operational audit trail written atomically alongside every role, ownership, review, financial, or reconciliation mutation.

### Concurrency, Pagination & Performance Guarantees
- Every mutation executes inside a single Firestore `runTransaction()` with strict **all-reads-before-writes** ordering and is wrapped in `runWithContentionRetry` (full-jitter exponential backoff on transient `ABORTED` conflicts).
- `submitReviewDecision` enforces optimistic concurrency (`expectedVersion === currentVersion`), returning HTTP `409 CONCURRENT_REVIEW_CONFLICT` with zero writes on stale or competing updates.
- Optional/required `idempotencyKey` derives deterministic document IDs (`prev_idem_*`, `pnote_idem_*`, `rolehist_idem_*`, `fxf_*`, `sfrec_*`) checked inside the transaction so retries return `duplicate: true` with zero duplicate writes.
- `GET /api/admin/profiles` supports deterministic `(createdAt DESC, __name__ DESC)` cursor pagination (`pageSize`, `cursor`, `nextCursor`, `hasMore`), parallel `PROVIDER`/`CUSTOMER` queries, batched `db.getAll()` hydration of `users/{uid}/private/info`, and O(1) exact UID/email lookup (`firebase-admin/auth` `getUserByEmail` → `collectionGroup('private').where('email', '==', email).limit(1)`).
- Read-only `GET` admin routes authorize once inside the service method (eliminating redundant duplicate `admins/{uid}` reads).

---

## 3. Production / Local Authentication Separation

| Environment Variables | Active Auth Mode | Persistence | Startup Behavior |
| :--- | :--- | :--- | :--- |
| `NODE_ENV=development` (default preview) | `local_dev` | In-memory seed state | Local Preview works out of the box; client role headers still ignored. Ownership/shortfall routes return `503 PERSISTENCE_REQUIRED`. |
| `NODE_ENV=development` + `ADMIN_AUTH_MODE=firebase` | `firebase` | In-memory or Firestore | Requires real Firebase Bearer ID tokens on `/api/admin/*`. |
| `NODE_ENV=development` + `ENABLE_FIRESTORE_PERSISTENCE=true` | `firebase` (forced) | Firestore (`firebase-admin`) | Automatically switches to fail-closed Firebase Bearer auth. |
| `NODE_ENV=production` + `ENABLE_FIRESTORE_PERSISTENCE=true` | `firebase` (mandatory) | Firestore (`firebase-admin`) | Production hosted mode (ADC, zero JSON keys). |
| `NODE_ENV=production` + `ADMIN_AUTH_MODE=local_dev` | **BLOCKED** | N/A | **Fails closed at startup** (`INSECURE_AUTH_CONFIG`). |
| `NODE_ENV=production` + `ENABLE_FIRESTORE_PERSISTENCE=false` | **BLOCKED** | N/A | Serves SPA + `/api/health`; fails closed (`503 PERSISTENCE_REQUIRED`) on `/api/admin/*`, `/api/jobs/*`, and payment mutations. |
| `WEBHOOK_ONLY_MODE=true` | Isolated webhook only | Paymob adapter only | Admin modules are never imported; all `/api/admin/*` return `404`. |

---

## 4. Schema, Indexing, Ownership Handover & Verification References

1. **Composite Indexes (`firestore.indexes.json` — 30 composite indexes, Enterprise Edition)**:
   - Retains all 30 composite indexes, including `users (role ASC, createdAt DESC, __name__ DESC)` alongside `(role, kycStatus, createdAt)` and `(role, profileReviewStatus, createdAt)`.
   - `fieldOverrides` is omitted because the target database runs Firestore Enterprise Edition; exact-email admin resolution prioritizes `firebase-admin/auth` `getUserByEmail` before falling back to `collectionGroup('private')` while `firestore.rules` keeps `allow list: if false` for clients.
2. **Legacy `/users/{userId}` Compatibility**:
   - Existing user documents lacking `reviewVersion` or `reviewRound` default safely to `1` and increment to `2` on their first review decision (matching `firestore.rules`).
3. **One-Time Authoritative Founder Bootstrap & Handover (Zero Hardcoded Email — P1-11)**:
   - Email-based runtime privilege elevation has been completely removed from client (`src/lib/firebase.ts`), backend (`firestoreFounderOwnership.ts`, `firestoreProfileReviewAdapter.ts`, `firestoreAdminOperationsAdapter.ts`, `firebaseAdminAuth.ts`), `.env.example`, and `firestore.rules`.
   - Initial live deployment runs a one-time locked bootstrap (`POST /api/admin/ownership/founder/bootstrap` controlled by `FOUNDER_BOOTSTRAP_ENABLED`, optional `FOUNDER_BOOTSTRAP_SECRET`, and a **mandatory** allowlist of `FOUNDER_BOOTSTRAP_UID` and/or `FOUNDER_BOOTSTRAP_EMAIL` — fails closed with `500 FOUNDER_BOOTSTRAP_MISCONFIGURED` if neither is configured), then immediately disables bootstrap env vars. Full runbook: `FOUNDER_OWNERSHIP_TRANSFER_AND_APPLICATION_HANDOVER.md`.
4. **Zero Static Service-Account Keys**:
   - Backend uses Application Default Credentials (ADC) exclusively via a dedicated least-privilege Cloud Run service account (`roles/datastore.user`, optionally `roles/firebaseauth.viewer`). No JSON key files are used, committed, or accepted.
5. **Security, Operational Closure & Financial Integrity Hardening Updates**:
   - `firestore.rules` aligns with `FirestoreProfileReviewPersistenceAdapter` by allowing `PROFILE_REVIEW_ADMIN` to set `isAvailable: false` (never `true`) alongside review-scoped fields on `users/{userId}`.
   - Authoritative routes added under `/api/admin`:
     - `GET /overview`, `GET /accounts`, `GET /fees`, `GET /audit-logs`, `GET /promotions`, `GET /shortfalls`, `GET /categories`, `GET /category-requests`, `GET /reclassifications`, `GET /reviews`, `GET /roles`, `GET /roles/search` (all RBAC-gated).
     - `POST /promotions` — Temporary Free-Match Gift Credits ONLY (`targetUserId`, `audience: CUSTOMER|PROVIDER|BOTH`, `quantity: 1..20`, `validFrom < validTo`, optional note; zero coupon codes, zero fixed-amount discounts, zero bulk grants, zero post-grant revocation).
     - `POST /categories/:categoryId`, `POST /category-requests/:requestId/decision`, `POST /reclassifications/initiate`, `POST /reclassifications/:requestId/decision`, `POST /reviews/:reviewId/visibility`.
     - `GET /ownership/founder/pending` (callable by any signed-in email-verified nominee), `GET /ownership/founder`, `POST /ownership/founder/bootstrap`, `POST /ownership/founder/transfer/initiate`, `POST /ownership/founder/transfer/accept`, `POST /ownership/founder/transfer/cancel`.
     - `POST /reversals/shortfalls/:paymentId/reconcile` (alias: `POST /payments/shortfalls/:paymentId/reconcile`).
   - Authoritative scheduled maintenance trigger: `POST /api/internal/maintenance/run` verified via Google Cloud OIDC RS256 JWKS (`MAINTENANCE_OIDC_AUDIENCE`, `MAINTENANCE_OIDC_SERVICE_ACCOUNT_EMAIL`) with durable cursor pagination (`deploy/cloudscheduler-maintenance.yaml`).
   - All full-admin operations (`adjustWallet`, `createLedgerEntry`, `updateFeeConfig`, `updatePlatformSettings`, `getPaymentConfig`/`updatePaymentConfig`, `updateAccountStatus`, `runMaintenance`) and `reconcileReversalShortfall` run transactionally via `FirestoreAdminOperationsAdapter` with strict integer piastres accounting and `releaseJobReservationStrictInTx` discrepancy detection.
6. **Indexing Audit & Synthetic Stress Suite**:
   - Full query inventory, 6-category 30-index reconciliation matrix, reconciled cost model, worker-fenced stress harness, and 14-scenario synthetic stress/resilience benchmark results (`npm run stress:firestore`) are documented in `docs/FIRESTORE_INDEXING_PERFORMANCE_AND_STRESS_QUALIFICATION.md` and `docs/CRITICAL_ARCHITECTURE_CLOSURE_REPORT.md`.



