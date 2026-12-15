# Sanayee (`سوق الصنايعية`) — Account Deletion & Data Retention Architecture (v1.0)

**Status:** Implemented & Verified Locally (Workspace Only — Remote Cloud Activation Pending)  
**Target Firebase / GCP Project:** `scenic-slate-d4cnq`  
**Named Firestore Database:** `ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0`  
**Primary Modules:**  
- Backend Service & Router: `src/backend/firestoreAccountDeletionService.ts`  
- Auth Lifecycle & Fresh Re-Auth: `src/backend/firebaseAdminAuth.ts`, `src/lib/firebase.ts`  
- Server Integration: `server.ts`, `src/backend/firestoreJobService.ts`, `src/backend/firestoreAccountService.ts`, `src/backend/firestoreAdminOperationsAdapter.ts`, `src/backend/httpSecurity.ts`  
- Rules, Indexes & Schema: `firestore.rules`, `firestore.indexes.json` (34 composite indexes), `firebase-blueprint.json`  
- Frontend Workspace & Lock Experience: `src/lib/accountDeletionClient.ts`, `src/components/AccountDeletionPanel.tsx`, `src/components/CustomerWorkspace.tsx`, `src/components/ProviderWorkspace.tsx`, `src/App.tsx`, `src/i18n/translations.ts`  
- Automated Verification Suite: `src/backend/accountDeletion.test.ts` (28 tests)

---

## 1. Account Status Lifecycle (6 States)

`AccountStatus` supports six authoritative states across backend, domain types, and `firestore.rules`:

1. **`ACTIVE`** — Normal authenticated marketplace operations allowed.
2. **`SUSPENDED`** — Admin-suspended account (`403 ACCOUNT_SUSPENDED` on normal operations; cannot delete or mutate marketplace data).
3. **`PENDING_DELETION`** — User-initiated 30-day grace period (`requestedAt + 30 days`).
   - Firebase Auth refresh tokens are immediately revoked (`revokeRefreshTokens(uid)`).
   - Server-side `assertAccountActive` / `buildInactiveAccountRejection` immediately reject `403 ACCOUNT_PENDING_DELETION` on `/api/jobs/*`, `/api/me/*` mutations, `/api/payments/paymob/intention`, and `/api/admin/*`.
   - Read-only `/api/me/state` and `/api/account/deletion/*` remain reachable so the user can view their grace-period lock screen and cancel/restore during the 30-day window.
4. **`DELETION_PROCESSING`** — Claimed via lease-protected transaction (`deletion_locks/{uid}` / request `leaseExpiresAt`) by the scheduled maintenance worker after `gracePeriodEndsAt`. Non-cancellable once final cleanup starts (`409 DELETION_ALREADY_IN_PROGRESS`).
5. **`DELETION_BLOCKED`** — Automatic pre-execution blocker check found an unresolved obligation (active match, pending Paymob top-up, unresolved shortfall/reconciliation, open dispute, sole Founder ownership, or `securityHold`). Zero PII scrubbing or Auth deletion occurs; user sees safe redacted blocker categories and retry schedule.
6. **`DELETED`** — Terminal anonymized state after all 7 pipeline steps complete (`uid` Auth user removed; PII scrubbed; verified owned Storage media deleted; immutable financial/audit records retained). `/api/me/bootstrap` rejects re-creation (`403 ACCOUNT_DELETED`).

---

## 2. Fresh Re-Authentication & Request / Cancel API Contract

Mounted under `/api/account/deletion`:

| Endpoint | Method | Security Guards | Behavior |
| :--- | :---: | :--- | :--- |
| `/api/account/deletion/status` | `GET` | Firebase Bearer Auth | Returns current `accountStatus`, active/latest `AccountDeletionRequestRecord`, authoritative wallet `availableBalance`/`reservedBalance`/`bookBalance`, and safe redacted live blocker summary (for `ACTIVE`/`PENDING_DELETION`/`DELETION_BLOCKED`). Never echoes internal notes or `securityHold` investigation text. |
| `/api/account/deletion/request` | `POST` | Firebase Bearer Auth + `emailVerified === true` (`403 EMAIL_NOT_VERIFIED`) + fresh `auth_time <= 300s` (`403 REAUTH_REQUIRED`) + exact bilingual phrase match (`DELETE MY ACCOUNT` or `حذف حسابي نهائيا`) | Server ignores client-supplied timestamps or balances; derives `balanceAtRequest` strictly from Firestore `wallets/{uid}` in integer piastres (`extractValidWalletCents`). Requires `acknowledgeForfeiture: true` iff wallet balance > 0. Atomically sets `users/{uid}.accountStatus = 'PENDING_DELETION'`, `isAvailable = false`, creates `account_deletion_requests/{reqId}`, closes unmatched `OPEN`/`DRAFT` jobs, releases or expires earmarked Free-Match credits, revokes refresh tokens, and writes immutable audit log. Duplicate calls while `PENDING_DELETION` are safely idempotent. |
| `/api/account/deletion/cancel` | `POST` | Firebase Bearer Auth + `emailVerified === true` + fresh `auth_time <= 300s` (`403 REAUTH_REQUIRED`) | Only succeeds when in `PENDING_DELETION` or `DELETION_BLOCKED` before terminal processing (`DELETION_PROCESSING` returns `409`). Atomically restores `accountStatus = 'ACTIVE'`, marks request `CANCELLED`, clears stale locks if needed, and records immutable audit entry. Idempotent on duplicate cancel calls after `ACTIVE`? Rejects `409 NO_PENDING_DELETION` cleanly without duplicate audits. |

Frontend users re-authenticate in-place using `reauthenticateWithGoogle()` (`src/lib/firebase.ts`) which invokes Firebase `reauthenticateWithPopup` followed by `getIdToken(true)` to obtain a fresh `auth_time`.

---

## 3. Financial, Job, & Promotion Cleanup Rules

1. **Wallet & Ledger Forfeiture Invariant**:
   - Integer piastres (`Math.round(amount * 100)`) enforced everywhere (`extractValidWalletCents`).
   - If `availableBalance > 0` or `bookBalance > 0` at request time, explicit forfeiture confirmation checkbox is mandatory (`400 FORFEITURE_ACKNOWLEDGMENT_REQUIRED`).
   - On final execution, the service **recalculates** authoritative wallet balance inside the transaction (preventing stale request-time snapshots). If wallet invariant checks fail (`book !== reserved + available` or residual `reservedBalance > 0`), execution halts fail-closed without PII scrub or Auth deletion.
   - If final `availableBalance > 0`, zeroes wallet balances and writes **ONE deterministic** append-only ledger entry (`led_accforfeit_{requestId}`, `entryType: 'ACCOUNT_DELETION_FORFEIT'`) under `/wallets/{uid}/ledgers/`. Zero-balance accounts write zero forfeit ledger entries.
2. **Unmatched Jobs & Reservations Cleanup**:
   - All `OPEN` jobs created by the user transition to `EXPIRED` via strict `releaseJobReservationStrictInTx` (restoring `reservedBalance -> availableBalance`).
   - All `DRAFT` jobs close to `EXPIRED` (never hard-deleted, preserving audit trail).
   - `MATCHED` jobs are **never** touched or cancelled (`MATCHED` blocks final deletion until completed/resolved).
3. **Temporary Free-Match Credits (Promotions)**:
   - Unmatched earmarked credits whose `validTo > now` are released (`earmarkedJobId: null`, keeping `status: 'ACTIVE'` and **never** extending `validTo`).
   - Unmatched earmarked credits whose `validTo <= now` transition to `status: 'EXPIRED'` (`earmarkedJobId: null`), never revived as usable `ACTIVE`.
   - Zero coupon/promo codes exist; automatic platform-granted credit rules remain unchanged.

---

## 4. Hard Deletion Blockers (`DELETION_BLOCKED`) & Privacy Redaction

Before destructive execution proceeds, `evaluateAccountDeletionBlockers` verifies zero active blockers exist:
- **`SOLE_FOUNDER_TRANSFER_REQUIRED`**: `/platform_ownership/founder.status === 'ACTIVE' && ownerUid === uid` — Founder must first complete two-step Founder Ownership Transfer (`FOUNDER_OWNERSHIP_TRANSFER_AND_APPLICATION_HANDOVER.md`).
- **`ACTIVE_MATCHES`**: Any `matches` record where user is customer or provider in non-terminal active communication/execution state.
- **`PENDING_PAYMOB_PAYMENT`**: Any `payment_transactions` in `PENDING` / non-terminal settlement state.
- **`UNRESOLVED_FINANCIAL_OBLIGATION`**: Any open `reversal_shortfalls` (`OPEN_SHORTFALL` / `PARTIALLY_RECOVERED`) or open `reservation_reconciliations` (`status: 'OPEN'`).
- **`OPEN_DISPUTE`**: Active moderation/financial dispute.
- **`SECURITY_HOLD`**: `users/{uid}.securityHold === true` or `users/{uid}/private/info.securityHold === true`.
  - **Strict Redaction Rule**: Neither `/api/account/deletion/status` nor the worker response or UI ever exposes `securityHoldInternalNote`, `fraudInvestigationDetails`, or internal case notes — only the safe neutral blocker code `SECURITY_HOLD` and generic support contact guidance.

---

## 5. Resumable 7-Step Execution Pipeline & Verified Storage Cleanup

`POST /api/internal/maintenance/run` (authenticated via Google Cloud Scheduler OIDC Bearer token) runs `processDueDeletions` alongside existing job/promo maintenance.

Each due `PENDING_DELETION` or retryable `DELETION_BLOCKED` request executes under a lease-protected `deletion_locks/{uid}` lock:
1. **`blockers_cleared`**: Re-verify all hard blockers (transitions to `DELETION_BLOCKED` if any exist; zero PII changes).
2. **`wallet_forfeited`**: Recalculate balance in piastres, forfeit residual balance atomically with deterministic `led_accforfeit_{requestId}` if > 0.
3. **`admin_revoked`**: If user has an active non-Founder `admins/{uid}` record, atomically revoke to `REVOKED`.
4. **`storage_deleted`**: Inspect only verified object paths (`profilePhotoUrl`, `nationalIdFrontUrl`, `nationalIdBackUrl`, `storefrontPhotoUrl`) strictly matching `users/{uid}/(profile|kyc|storefront)/...` via `normalizeVerifiedUserOwnedObjectPath`. Cross-user paths, path traversal (`..`), and external URLs are unconditionally rejected. Transient GCS failures preserve prior checkpoints for clean retry.
5. **`pii_scrubbed`**: Scrub `users/{uid}` and `users/{uid}/private/info` (`displayName: 'Deleted Account'`, zeroed `email`, `phone`, `baseAddress`, `lat: null`, `lng: null`, `geohash5: null`, `geohash6: null`, `deviceTokens: []`, cleared photo/KYC paths) while preserving `uid`, `role`, `accountStatus: 'DELETED'`, `deletedAt`, and historical integrity keys.
6. **`auth_deleted`**: Call Firebase Admin `deleteUser(uid)` (safely treats `auth/user-not-found` as already completed for idempotent retries).
7. **`completed`**: Mark `account_deletion_requests/{requestId}.status = 'COMPLETED'`, release lease, and write immutable completion `audit_logs/*`.

---

## 6. Data Retention Policy Matrix

| Collection / Resource | Action on Final Deletion | Retention Rationale |
| :--- | :--- | :--- |
| Firebase Auth User (`uid`) | **Permanently Deleted** | Removes authentication identity & session refresh capability. |
| Storage `users/{uid}/(profile\|kyc\|storefront)/*` | **Permanently Deleted** | Eliminates personal photos, National ID images, and storefront photos. |
| `users/{uid}` & `users/{uid}/private/info` | **PII Scrubbed -> `DELETED`** | Preserves referential `uid` integrity & `DELETED` terminal tombstones without personal data. |
| `wallets/{uid}` & `wallets/{uid}/ledgers/*` | **Balance Zeroed + Forfeit Ledger Added; History Retained** | Immutable double-entry financial ledger & Egyptian accounting compliance. |
| `payment_transactions/*` & `reversal_shortfalls/*` | **Retained Immutable** | Payment gateway settlement & chargeback reconciliation audit trail. |
| `jobs/*`, `job_reservations/*`, `matches/*`, `audit_logs/*` | **Retained (`OPEN`/`DRAFT` -> `EXPIRED`)** | Financial match fee audit trail, counterparty transaction history, and security forensics. |
| `account_deletion_requests/*` & `deletion_locks/*` | **Terminal Record Retained / Lease Released** | Proof of verified deletion request, grace timeline, checkpoint completion, and compliance audit. |

### Open Legal / Compliance Review Items (Non-Blocking Product Policy)
- Confirm exact statutory financial ledger retention window (e.g., 5–7 years under Egyptian commercial/tax law) before scheduling automated archive purge of aged immutable ledger/audit records.
- Confirm whether `match_messages` body text involving a deleted counterparty requires time-delayed anonymization after communication windows close.

---

## 7. Unexecuted External Activation Prerequisites (Action Required Outside Workspace)

Per Local Workspace Only boundaries, the following external cloud actions have **NOT** been executed yet and must be run during staging/production rollout:

1. **Deploy Updated `firestore.rules` & `firestore.indexes.json` (34 composite indexes)**:
   ```bash
   firebase use scenic-slate-d4cnq
   firebase deploy --only firestore:rules,firestore:indexes
   ```
   Wait until all **34 composite indexes** (including `account_deletion_requests`: `status+gracePeriodEndsAt` and `uid+requestedAt`) reach `READY`.
2. **Grant IAM Permissions to Full-App Cloud Run Service Account**:
   - `roles/datastore.user` (Firestore read/write)
   - `roles/firebaseauth.admin` (required for `revokeRefreshTokens` & `deleteUser`)
   - `roles/storage.objectAdmin` (or scoped delete permission on the bucket for `users/{uid}/(profile|kyc|storefront)/*` cleanup)
3. **Configure Storage Bucket & Full-App Cloud Run Service Env Vars**:
   - Set `FIREBASE_STORAGE_BUCKET` / `VITE_FIREBASE_STORAGE_BUCKET` and `ENABLE_FIRESTORE_PERSISTENCE=true` on the full-app Cloud Run service; redeploy container revision.
4. **Configure Cloud Scheduler OIDC Job**:
   - Trigger `POST https://<APP_BASE_URL>/api/internal/maintenance/run` every 15–60 minutes with an OIDC token whose audience matches `MAINTENANCE_OIDC_AUDIENCE` and service account email matches `MAINTENANCE_OIDC_SERVICE_ACCOUNT_EMAIL`.
