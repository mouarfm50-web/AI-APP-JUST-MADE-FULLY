# Sanayee (`سوق الصنايعية`) — Critical Architecture Closure Report

**Date:** 2026-12-15  
**Repository:** `mouarfm50-web/AI-APP-JUST-MADE-FULLY`  
**Previous Baseline Commit:** `3ca9678a10f759fda38ab62c10a2af36450e4e09`  
**Firebase / GCP Project ID:** `scenic-slate-d4cnq`  
**Named Firestore Database ID:** `ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0`  
**Authoritative Founder Ownership Model:** `/platform_ownership/founder` (one-time locked bootstrap + atomic two-step transfer via `/founder_transfers/{transferId}`; **zero permanent email bypasses**)

> **Honest Verification Scope Notice:** All code, security rules, regression & qualification tests (`235/235` across `src/backend/*.test.ts`, `src/domain/*.test.ts`, and `src/lib/*.test.ts`, including `closureVerification.test.ts`, `overhaulEndToEnd.test.ts`, and `accountDeletion.test.ts`), synthetic stress & resilience scenarios (`14/14`), static builds (`vite build`), TypeScript (`tsc --noEmit`), Firestore rules ESLint checks, and local Playwright Chromium browser checks on port 3000 (including all 5 GPS states: granted, denied, unavailable, timeout, unsupported + manual fallback) are **IMPLEMENTED** and **LOCALLY TESTED**. Firebase Local Emulator runtime execution of `firestore.rules` is **EXPLICITLY UNVERIFIED / BLOCKED BY ENVIRONMENT** (`which java` absent, no `/usr/lib/jvm`, empty `/var/cache/apt/archives/` — Java JRE unavailable in container), live Cloud Firestore / Cloud Run / IAM / Scheduler staging deployment is **NOT EXECUTED** (Workspace Only scope; read-only `curl` probe against staging URLs showed `HTTP/2 404` on `ais-pre-...` and `HTTP/2 302` auth proxy on `ais-dev-...`, with `deploy/cloudrun-*.yaml` retaining placeholders), and GitHub commit/push is **NOT EXECUTED**. No deployments, billing changes, or remote rule/index pushes were executed.

---

## 1. Critical Architecture Closure Summary (Priorities 1–5 + Architecture Hardening Phases 1–7)

| Priority / Phase | Area | Architectural Defect Closed | Key Modules Changed | Verification Status |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Webhook Durable Persistence** | `WEBHOOK_ONLY_MODE` previously tolerated in-memory fallback if Firestore env flags were misconfigured or unavailable, risking silent loss of Paymob financial callbacks on Cloud Run restarts. | `src/backend/firestorePaymobAdapter.ts`, `src/backend/paymob.ts`, `server.ts`, `Dockerfile.webhook` | `IMPLEMENTED`, `LOCALLY TESTED` (12 tests + real Node 22 fail-closed boot tests) |
| **2** | **7 Legacy Admin Operations** | Seven full-admin financial, configuration, account-status, and maintenance routes in `profileReviewAdmin.ts` operated only on in-memory `MarketplaceState`. | `src/backend/firestoreAdminOperationsAdapter.ts`, `src/backend/profileReviewAdmin.ts`, `firestore.rules`, `firebase-blueprint.json` | `IMPLEMENTED`, `LOCALLY TESTED` (all 7 ops verified transactionally) |
| **3** | **Job Publishing & Match Fee Atomicity** | Clients could previously create `OPEN` jobs directly in Firestore without server-side Match Fee reservation, wallet solvency enforcement, or idempotency. | `src/backend/firestoreJobService.ts`, `server.ts`, `firestore.rules`, `firebase-blueprint.json` | `IMPLEMENTED`, `LOCALLY TESTED` (17 tests + `eslint firestore.rules`) |
| **4** | **Paymob Refund & Financial State Machine** | Post-settlement `REFUNDED`/`VOIDED` callbacks previously wrote an audit log without reversing wallet credit; partial refunds, `CANCELLED`/`EXPIRED` transitions, and order/ownership mismatches lacked deterministic enforcement. | `src/backend/paymob.ts`, `src/backend/firestorePaymobAdapter.ts`, `firebase-blueprint.json`, `firestore.rules` | `IMPLEMENTED`, `LOCALLY TESTED` (18 tests covering full 7-state matrix) |
| **5A–5E** | **Pagination, Harness Fencing, Archive Hygiene, Email & Indexes** | Global `pendingCount` across paginated queues; `AsyncLocalStorage`/`AbortSignal` worker timeout fencing; archived 47 static files from `public/assets/aistudio/` → `docs/archive/aistudio/`; normalized email + `409 DUPLICATE_EMAIL_CONFLICT`; full 30-index reconciliation. | `src/backend/firestoreProfileReviewAdapter.ts`, `scripts/firestoreStressSuite.ts`, `src/lib/firebase.ts`, `docs/archive/aistudio/*` | `IMPLEMENTED`, `LOCALLY TESTED` |
| **Phase 1** | **Authoritative Founder Ownership & Handover** | Permanent hardcoded Founder email bypass (`coolmou245@gmail.com`) persisted across backend adapters, client role check, `.env.example`, and `firestore.rules`, preventing safe ownership handover and allowing revoked Founder re-entry. | `src/backend/firestoreFounderOwnership.ts`, `src/backend/firestoreProfileReviewAdapter.ts`, `src/backend/firestoreAdminOperationsAdapter.ts`, `src/backend/firebaseAdminAuth.ts`, `src/backend/profileReviewAdmin.ts`, `src/lib/firebase.ts`, `.env.example`, `firestore.rules` | `IMPLEMENTED`, `LOCALLY TESTED` (`founderOwnership.test.ts` + rules parity) |
| **Phase 2 & 3** | **Strict Match Fee Reservation Release & Accept** | `Math.min()` silent balance truncation in reservation release masked ledger/wallet discrepancies as `RELEASED`; `acceptJobForMatch` lacked strict `job_reservations/{jobId}` integrity checks. | `src/backend/reservationRelease.ts`, `src/backend/firestoreAdminOperationsAdapter.ts`, `src/backend/firestoreJobService.ts`, `firestore.rules`, `firebase-blueprint.json` | `IMPLEMENTED`, `LOCALLY TESTED` (`reservationRelease.test.ts` + `jobPublishingAtomicity.test.ts`) |
| **Phase 4** | **Reversal Shortfall Lifecycle Reconciliation** | `reversal_shortfalls/{paymentId}` lacked exposed API reconciliation routes and canonical lifecycle tracking (`originalAmountEgp`, `reversedAmountEgp`, `outstandingAmountEgp`, `recoveryLedgerEntryIds`, `recoveryIds`, `closedAt`, `closedBy`). | `src/backend/firestorePaymobAdapter.ts`, `src/backend/firestoreAdminOperationsAdapter.ts`, `src/backend/profileReviewAdmin.ts`, `firestore.rules`, `firebase-blueprint.json` | `IMPLEMENTED`, `LOCALLY TESTED` (`shortfallLifecycle.test.ts` 10 scenarios) |
| **Phase 6 & 7** | **Cross-System Concurrency & Schema Parity** | Concurrent ownership accept races, simultaneous reservation cancel vs accept races, replay/tampered Paymob HMAC cases, and `firestore.rules` / `firebase-blueprint.json` sync for newly hardened collections. | `src/backend/concurrencyQualification.test.ts`, `firestore.rules`, `firebase-blueprint.json`, `FOUNDER_OWNERSHIP_TRANSFER_AND_APPLICATION_HANDOVER.md` | `IMPLEMENTED`, `LOCALLY TESTED` (`concurrencyQualification.test.ts` + `eslint firestore.rules`) |
| **Account Deletion v1.0** | **Account Deletion & Data Retention** | End-to-end 30-day grace lifecycle (`PENDING_DELETION` -> `DELETION_PROCESSING`/`DELETION_BLOCKED` -> `DELETED`), fresh re-auth (`auth_time <= 300s`), token revocation, wallet forfeiture ledger, open/draft & promo cleanup, Sole Founder/match/Paymob/dispute/`securityHold` blockers, 7-step checkpointed worker (`maintenance/run`), verified Storage cleanup, and bilingual AR/EN UX. | `src/backend/firestoreAccountDeletionService.ts`, `src/backend/firebaseAdminAuth.ts`, `server.ts`, `src/components/AccountDeletionPanel.tsx`, `src/lib/accountDeletionClient.ts`, `firestore.rules`, `firestore.indexes.json`, `docs/ACCOUNT_DELETION_AND_DATA_RETENTION.md` | `IMPLEMENTED`, `LOCALLY TESTED` (`src/backend/accountDeletion.test.ts`) |
| **Platform Overhaul & Closure Pass** | **Portal Separation, Dynamic Categories (`cat_plumbing=BOTH`), Race-Safe Category Deletion, Auto-GPS, Provider Sub-tabs & Global+Exceptions Pricing** | Separated sidebar Customer/Provider CTAs while keeping Admin Console strictly RBAC-gated; added `SERVICES`/`PRODUCTS_AND_GOODS`/`BOTH` category applicability (`cat_plumbing` aligned to `BOTH`), `SUPER_ADMIN`-only Category CRUD with `platform_settings/category_tombstones`, two-phase `category_deletion_locks/{categoryId}` concurrency guard + full paginated reference scan (eliminating 100/500 blind spots & failing closed `503`), auto-GPS location fill + guarded `!navigator.geolocation` fallback without manual lat/lng, 3-subtab Provider workflow + unified Review Hub, and Global Match Fee defaults + Custom Exceptions Reset-All. | `src/App.tsx`, `src/components/CustomerWorkspace.tsx`, `src/components/ProviderWorkspace.tsx`, `src/components/AdminWorkspace.tsx`, `src/components/ProfileReviewPanel.tsx`, `src/domain/categories.ts`, `src/domain/fees.ts`, `src/domain/seed.ts`, `src/domain/engine.ts`, `src/backend/firestoreAdminOperationsAdapter.ts`, `src/backend/firestoreJobService.ts`, `src/backend/firestoreAccountService.ts`, `src/backend/profileReviewAdmin.ts`, `firestore.rules`, `firebase-blueprint.json` | `IMPLEMENTED`, `LOCALLY TESTED` (`src/backend/closureVerification.test.ts`: 4/4; `src/backend/overhaulEndToEnd.test.ts`: 4/4; full suite: 235/235; Playwright Chromium 5-state GPS + Desktop/Mobile verified) |

---

## 2. Admin Operations Persistence Map (Priority 2)

All 7 legacy full-admin operations are now backed by `FirestoreAdminOperationsAdapter` (`src/backend/firestoreAdminOperationsAdapter.ts`) when `ENABLE_FIRESTORE_PERSISTENCE=true` (and fail closed with `503 PERSISTENCE_REQUIRED` in production if persistence is absent). Every mutation runs inside `runWithContentionRetry` + Firestore `runTransaction()` with **all-reads-before-writes**, **transaction-time RBAC verification against `/admins/{uid}`**, **integer piastres arithmetic** (`Math.round(amount * 100)`), and **immutable `/audit_logs/*`** writes.

| # | Route | Method | Required Permission | Firestore Collections Read / Written | Idempotency & Conflict Strategy | Audit Log Action | Error / Outage Contract |
| :---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `/api/admin/wallets/adjust` | `POST` | `ADJUST_WALLETS` (`ADMIN`, `SUPER_ADMIN`) | Reads: `admins/{uid}`, `wallets/{userId}`, `wallets/{userId}/ledgers/{idemId}`. Writes: `wallets/{userId}`, `wallets/{userId}/ledgers/{entryId}`, `audit_logs/{id}` | Deterministic ledger ID from `idempotencyKey` (`led_adj_idem_*`); identical replay returns `duplicate: true`; mismatched amount/type/user returns `409 IDEMPOTENCY_CONFLICT`. Negative `availableBalance` rejected (`400`). | `WALLET_ADJUSTED` | `403` revoked/unauthorized, `409` idem conflict, `503 SERVICE_UNAVAILABLE` on transient DB outage |
| 2 | `/api/admin/ledgers` | `POST` | `CREATE_LEDGER_ENTRY` (`ADMIN`, `SUPER_ADMIN`) | Reads: `admins/{uid}`, `wallets/{userId}`, `wallets/{userId}/ledgers/{idemId}`. Writes: `wallets/{userId}`, `wallets/{userId}/ledgers/{entryId}`, `audit_logs/{id}` | Deterministic ledger ID (`led_man_idem_*`); replay returns `duplicate: true`; mismatched payload returns `409 IDEMPOTENCY_CONFLICT`; enforces `bookBalance === reservedBalance + availableBalance`. | `LEDGER_ENTRY_CREATED` | `400` invalid entry/insufficient funds, `409` idem conflict, `503` transient DB error |
| 3 | `/api/admin/fees` | `PATCH` | `MANAGE_FEES` (`ADMIN`, `SUPER_ADMIN`) | Reads: `admins/{uid}`, `fee_configs/{id}`. Writes: `fee_configs/{id}`, `audit_logs/{id}` | Validates non-negative finite `feeAmount`, `feePercent`, `minFee`, `maxFee`, `effectiveFrom`; increments monotonic `version` on update. | `FEE_CONFIG_UPDATED` | `400` invalid fee bounds, `403` RBAC, `503` transient DB error |
| 4 | `/api/admin/settings` | `PATCH` | `MANAGE_PLATFORM_SETTINGS` (`ADMIN`, `SUPER_ADMIN`) | Reads: `admins/{uid}`, `platform_settings/global`. Writes: `platform_settings/global`, `audit_logs/{id}` | Whitelisted fields only (`matchFeeDefaultEgp`, `jobExpiryHours`, `maxActiveJobsPerCustomer`, `maintenanceMode`, `supportPhone`, `announcementBanner`); monotonic `version`. | `PLATFORM_SETTINGS_UPDATED` | `400` invalid bounds, `403` RBAC, `503` transient DB error |
| 5 | `/api/admin/payments/config` | `GET` / `PATCH` | `MANAGE_PAYMENT_CONFIG` (`ADMIN`, `SUPER_ADMIN`) | Reads: `admins/{uid}`, `payment_settings/paymob`. Writes: `payment_settings/paymob`, `audit_logs/{id}` | **Zero secrets stored in Firestore** (non-secret flags/integration IDs only). Empty no-op `PATCH {}` returns current config without writing redundant audit logs. | `PAYMENT_CONFIG_UPDATED` | `400` invalid integration/flag, `403` RBAC, `503` transient DB error |
| 6 | `/api/admin/accounts/:userId/status` | `PATCH` | `MANAGE_ACCOUNTS` (`ADMIN`, `SUPER_ADMIN`) | Reads: `admins/{uid}`, `users/{userId}`. Writes: `users/{userId}` (`accountStatus`, `accountStatusReason`, `isAvailable: false` when suspended/banned), `audit_logs/{id}` | `PROFILE_REVIEW_ADMIN` strictly denied (`403`). Blocks suspending/banning active `SUPER_ADMIN` accounts unless actor is `SUPER_ADMIN` (never self-lockout). | `ACCOUNT_STATUS_UPDATED` | `403` RBAC / self-suspend guard, `404` user missing, `503` transient DB error |
| 7 | `/api/admin/maintenance/run` | `POST` | `RUN_MAINTENANCE` (`ADMIN`, `SUPER_ADMIN`) | Reads: `admins/{uid}`, `jobs(status=='OPEN', updatedAt<=cutoff)`, `promotions(status=='ACTIVE', validTo<=now)`, `maintenance_runs/{idemId}`. Writes: expired `jobs`, released `wallets`/`ledgers`/`job_reservations`, expired `promotions`, `maintenance_runs/{runId}`, `audit_logs/{id}` | Bounded batch scan (`limit <= 100`), per-job atomic expiration + reservation release, idempotency key deduplication via `maintenance_runs/{idemId}`. | `MAINTENANCE_RUN_COMPLETED` | `403` RBAC, `503` transient DB error |

---

## 3. Job Publishing & Match Fee Transaction Specification (Priority 3)

### 3.1 Authoritative Backend Service (`src/backend/firestoreJobService.ts`)

1. **`publishJob(actor, input)` (`POST /api/jobs/publish`)**:
   - Enforces Firebase Bearer authentication and ownership (`actor.uid === customerId` unless elevated admin).
   - Executes inside a single `runWithContentionRetry` Firestore transaction:
     - Checks `job_publish_idempotency/{idempotencyKey}` first; identical replay returns existing job + reservation with `duplicate: true` and zero double-reservation. Mismatched customer/job payload returns `409 IDEMPOTENCY_CONFLICT`.
     - Reads `users/{customerId}` (`accountStatus === 'ACTIVE'`), `wallets/{customerId}` (finite `bookBalance`, `reservedBalance`, `availableBalance`), active `fee_configs`, and optional `promotions/{promoId}`.
     - Computes authoritative Match Fee in integer piastres (`Math.round(fee * 100)`), applying validated promotion discount if eligible (`targetUserId`, `status === 'ACTIVE'`, `validTo > now`).
     - Verifies `availableBalancePiastres >= netFeePiastres` (rejects with `400 INSUFFICIENT_BALANCE` otherwise).
     - Atomically creates `jobs/{jobId}` with `status: 'OPEN'`, server-computed `geohash5` (via `src/domain/geohash.ts`), authoritative `matchFeeAmount`, `reservedFeeAmount`, `promotionDiscountAmount`; updates `wallets/{customerId}` (`reservedBalance += netFee`, `availableBalance -= netFee`, `bookBalance` unchanged); writes `job_reservations/{jobId}`, `wallets/{customerId}/ledgers/led_hold_{jobId}`, `job_publish_idempotency/{idemKey}`, and `audit_logs/aud_jobpub_{jobId}`.
2. **`cancelJob(actor, jobId, reason)` (`POST /api/jobs/:jobId/cancel`)**:
   - Atomically transitions `OPEN -> CANCELLED` (rejecting already `MATCHED`/`COMPLETED`/`EXPIRED` jobs with `409`), releases active `job_reservations/{jobId}` back to `availableBalance` (preserving `bookBalance === reservedBalance + availableBalance`), appends `MATCH_FEE_RELEASE` ledger entry, and writes `audit_logs`. Repeated cancel returns idempotent no-op without double-refunding.
3. **`expireJob(jobId, nowIso)`**:
   - Atomically transitions `OPEN -> EXPIRED`, releases held Match Fee exactly once (`MATCH_FEE_RELEASE`), and marks `job_reservations/{jobId}` as `RELEASED`.
4. **`acceptJobForMatch(providerId, jobId)` (First-Valid-Accept)**:
   - Verifies provider `role === 'PROVIDER'`, `kycStatus === 'APPROVED'`, `accountStatus === 'ACTIVE'`, and job `status === 'OPEN'`.
   - Under concurrent provider race, exactly **one** provider commits `OPEN -> MATCHED`, consumes `job_reservations/{jobId}` (`bookBalance -= netFee`, `reservedBalance -= netFee`, `availableBalance` unchanged, `MATCH_FEE_CAPTURE` ledger), and creates `matches/{matchId}`. Competing providers fail cleanly with `409 JOB_ALREADY_MATCHED`.

### 3.2 Hardened `firestore.rules` & `firebase-blueprint.json`

- **Client-direct `jobs` creation restricted to `DRAFT` only**: Clients can only create `jobs/{jobId}` with `status == 'DRAFT'`, `customerId == request.auth.uid`, and zeroed fee/reservation fields (`matchFeeAmount == 0`, `reservedFeeAmount == 0`, `promotionDiscountAmount == 0`).
- **Direct client creation of `OPEN` jobs is DENIED**, and client updates attempting to transition `DRAFT -> OPEN`, tamper with `matchFeeAmount` / `reservedFeeAmount` / `promotionDiscountAmount`, or overwrite `MATCHED`/`COMPLETED` states are **DENIED**.
- **Protected backend-only collections** (`fee_configs`, `job_reservations`, `job_publish_idempotency`, `maintenance_runs`, `reversal_shortfalls`) deny all client writes (`allow write: if false`) and restrict reads to admins/owners as defined in `firestore.rules`.
- **Preview Mode Note**: In local Preview mode (`ENABLE_FIRESTORE_PERSISTENCE=false`), `POST /api/jobs/publish` is not mounted against Firestore (returns `404` locally) and activates automatically when `ENABLE_FIRESTORE_PERSISTENCE=true` initializes the Firestore backend adapters.

---

## 4. Paymob Financial State Machine & Refund Specification (Priority 4)

### 4.1 Complete 7-State Transition Matrix (`src/backend/paymob.ts` & `src/backend/firestorePaymobAdapter.ts`)

States: `PENDING`, `PAID`, `FAILED`, `CANCELLED`, `EXPIRED`, `VOIDED`, `REFUNDED`.

| Current Status | Incoming Webhook Event | Decision | Wallet / Ledger Effect | Audit / Shortfall Effect |
| :--- | :--- | :--- | :--- | :--- |
| `PENDING` | `PAID` (success) | `CREDIT` | `+amountPiastres` to `bookBalance` & `availableBalance`; writes `led_paymob_<paymentId>` | Sets `credited: true`, `paidAt` |
| `PENDING` | `FAILED` / `CANCELLED` / `EXPIRED` | `TRANSITION_ONLY` | None (`0` wallet change) | Updates status & `txnResponseCode` |
| `PENDING` | `VOIDED` / `REFUNDED` | `TRANSITION_ONLY` | None (was never credited) | Updates status |
| `PAID` (`credited: true`) | `PAID` (duplicate replay) | `NOOP_DUPLICATE` | None (exact-once credit guaranteed) | None |
| `PAID` (`credited: true`) | `REFUNDED` or `VOIDED` (full) | `REVERSE_CREDIT` | **Policy: `DEBIT_AVAILABLE_AND_RECORD_SHORTFALL`** — debits `min(availableBalance, refundPiastres)` from `availableBalance` & `bookBalance`; **`reservedBalance` is strictly untouched**; writes deterministic `led_payrev_<paymentId>` | Writes immutable `audit_logs/aud_payrev_<paymentId>`; if `refundPiastres > availableBalance`, writes `reversal_shortfalls/{paymentId}` (`shortfallAmountEgp`, `status: 'OPEN'`) |
| `PAID` (`credited: true`) | Partial `REFUNDED` (`refunded_amount_cents < amount_cents`) | `REJECT_422` (`PARTIAL_REFUND_UNSUPPORTED`) | None (no silent partial corruption) | Writes immutable `audit_logs/aud_payops_<paymentId>` ops alert |
| `REFUNDED` / `VOIDED` | Duplicate `REFUNDED` / `VOIDED` | `NOOP_DUPLICATE` | None (no double-debit) | None |
| `REFUNDED` / `VOIDED` | Late/out-of-order `PAID` or `PENDING` | `NOOP_STALE` | None (never re-credits reversed payment) | None |
| `FAILED` / `CANCELLED` / `EXPIRED` | Duplicate same terminal status | `NOOP_DUPLICATE` | None | None |
| Any | `order_id` mismatch (`ORDER_MISMATCH`) | `REJECT_409` | None | Writes ops mismatch audit record |
| Any | `merchant_order_id` / user ownership mismatch (`OWNERSHIP_MISMATCH`) | `REJECT_409` | None | Writes ops mismatch audit record |

### 4.2 Wallet Solvency Invariants (Integer Piastres Arithmetic)

All wallet additions, reservations, captures, releases, and refund reversals convert EGP values to integer piastres (`Math.round(v * 100)`), verify `Number.isFinite(...)`, and enforce on every commit:
- `bookBalancePiastres >= 0`, `reservedBalancePiastres >= 0`, `availableBalancePiastres >= 0`
- `bookBalancePiastres === reservedBalancePiastres + availableBalancePiastres`
- Active job Match Fee holds (`reservedBalance`) are never invaded by a post-settlement top-up reversal; any deficit is explicitly captured in `reversal_shortfalls/{paymentId}` for finance ops collection.

---

## 5. Regression Test & Verification Evidence Matrix (Priority 6 + Phases 1–7)

### 5.1 Automated Test Suites (`npx --yes tsx --test src/backend/*.test.ts src/domain/*.test.ts src/lib/*.test.ts`) — **235 / 235 PASSED, 0 FAILED, 0 SKIPPED**

| # | Test Suite File | Scope Covered | Result |
| :---: | :--- | :--- | :---: |
| 1 | `src/backend/founderOwnership.test.ts` | Phase 1: One-time Founder bootstrap lock (`409 FOUNDER_ALREADY_INITIALIZED`), two-step ownership transfer (`initiate`/`accept`/`cancel`), immediate revocation of outgoing Founder (zero email bypass), revoked/suspended denial | **PASS** (4 tests) |
| 2 | `src/backend/reservationRelease.test.ts` | Phase 2 & 3: Strict `releaseJobReservationStrictInTx` across `runMaintenance`, `cancelJob`, `expireJob`; zero `Math.min()` truncation; `RECONCILIATION_REQUIRED` discrepancy logging; `acceptJobForMatch` reservation checks | **PASS** (5 tests) |
| 3 | `src/backend/shortfallLifecycle.test.ts` | Phase 4: Initial shortfall creation parity (`firestorePaymobAdapter`), partial/full recovery (`WALLET_DEBIT` without invading `reservedBalance` & `EXTERNAL_SETTLEMENT`), anti-over-recovery, idempotency conflict, RBAC via `/api/admin/reversals/shortfalls/:paymentId/reconcile` | **PASS** (10-scenario E2E suite) |
| 4 | `src/backend/concurrencyQualification.test.ts` | Phase 5, 6 & 7: Concurrent accept races, cancel-vs-accept mutual exclusion, Paymob HMAC-SHA512 webhook replay/tamper/ordering edges, `firestore.rules` + `firebase-blueprint.json` parity | **PASS** (5 tests) |
| 5 | `src/backend/webhookPersistence.test.ts` | Priority 1: all 12 webhook persistence, strict startup fail-closed, `/healthz` vs `/readyz`, transient `503`, `Dockerfile.webhook` defaults | **PASS** |
| 6 | `src/backend/adminOperationsClosure.test.ts` | Priority 2: all 7 migrated Firestore admin ops, RBAC, integer piastres, idempotency, `409`, no-op audit suppression, audit logs | **PASS** |
| 7 | `src/backend/jobPublishingAtomicity.test.ts` | Priority 3: 17 scenarios (`publishJob`, `cancelJob`, `expireJob`, First-Valid-Accept concurrency race, promo discount, `firestore.rules` static assertions) | **PASS** |
| 8 | `src/backend/paymobStateMachine.test.ts` | Priority 4: 18 scenarios (all 7 states, full refund/void reversal, shortfall recording, reserved-balance protection, `422` partial refund, mismatch guards, stale late `PAID`) | **PASS** |
| 9 | `src/backend/edgeCasesClosure.test.ts` | Priority 5A–5D: global `pendingCount`, worker timeout fencing (`AsyncLocalStorage` + `AbortSignal`), `public/` clean + 47 archived files, email normalization + `409 DUPLICATE_EMAIL_CONFLICT` | **PASS** |
| 10 | `src/backend/hardening.test.ts` | Baseline hardening: Paymob Bearer auth & IDOR, `NaN` guard, non-clobbering `saveTransaction`, upstream timeout, Express 4 sanitization | **PASS** |
| 11 | `src/backend/firestoreProfileReviewAdapter.test.ts` | Profile review adapter, role assignment/revocation, O(1) 3-read UID & ≤4-read email lookups, optimistic concurrency | **PASS** |
| 12 | `src/backend/firestorePaymobAdapter.test.ts` | Atomic webhook settlement, duplicate idempotency, wallet ledger parity | **PASS** |
| 13 | `src/backend/paymob.test.ts` | Paymob HMAC-SHA512 verification, Sandbox/Card channel config (`5900404` active / `6104343` inactive) | **PASS** |
| 14 | `src/backend/profileReviewAdmin.test.ts` | Express `/api/admin/*` router, RBAC enforcement, local/firebase auth separation | **PASS** |
| 15 | `src/backend/scalability.test.ts` | 30-index synchronization, sharded counters, contention retries, geohash5 | **PASS** |
| 16 | `src/backend/trustedOperations.test.ts` | Core trusted match & fee domain operations | **PASS** |
| 17 | `src/domain/engine.test.ts` | Marketplace domain engine, wallet top-up idempotency, state invariants | **PASS** |

### 5.2 Stress, Static Analysis, Security, Build & Runtime Checks

| Check | Exact Command / Mechanism | Result |
| :--- | :--- | :--- |
| **Synthetic Stress & Resilience Suite** | `npx tsx scripts/firestoreStressSuite.ts --levels=10,50,100 --io-ms=0` | **PASS** — `14/14` scenarios (30 runs across conc 10/50/100/200), `allGatesPassed=true`, `totalUnexpectedErrors=0`, `totalMissingIndexErrors=0`, `verifiedIndexSignatures=21` |
| **Firestore Security Rules Linter** | `npx eslint firestore.rules` | **PASS** — Exit `0` (0 errors, 0 warnings) |
| **TypeScript Type Check** | `lint_applet` (`tsc --noEmit`) | **PASS** — 0 errors |
| **Production Bundle Build** | `compile_applet` (`vite build`) | **PASS** — 0 errors |
| **Dependency Vulnerability Audit** | `bun audit` | **PASS** — 0 vulnerabilities across 494 packages |
| **`dist/` Artifact & Secret Leak Scan** | Inspected `dist/` + `dist/assets/` | **PASS** — `dist/assets/aistudio` absent; 0 real API keys/secrets leaked |
| **Isolated Webhook Fail-Closed Boot (Case A)** | Node 22 `WEBHOOK_ONLY_MODE=true WEBHOOK_STRICT_PERSISTENCE=true ENABLE_FIRESTORE_PERSISTENCE=false` | **PASS** — Exited `1` (`PERSISTENCE_REQUIRED`); refused in-memory fallback |
| **Isolated Webhook Fail-Closed Boot (Case B)** | Node 22 `Dockerfile.webhook` defaults (`ENABLE_FIRESTORE_PERSISTENCE=true`, `scenic-slate-d4cnq`) | **PASS** — Probed real Firestore via `firebase-admin/firestore`, detected `7 PERMISSION_DENIED`, exited `1` (`FIRESTORE_PERMISSION_DENIED`) |
| **Preview Dev Server & Browser Check** | Port 3000 (`GET /`, `/api/health`, `/api/marketplace/config`, Playwright Chromium GPS + Desktop/Mobile) | **PASS** — Customer/Provider portal separation, hidden Admin Console for guests, dynamic `BOTH` (`cat_plumbing`) vs `SERVICES` category cards, Playwright Chromium verification across all 5 GPS states (granted, denied `code=1`, position unavailable `code=2`, timeout `code=3`, unsupported `!navigator.geolocation`) with form retention & optional-GPS draft submission, 0 overflow, 0 uncaught page/console errors |
| **Overhaul & Closure E2E Suites** | `src/backend/overhaulEndToEnd.test.ts` + `src/backend/closureVerification.test.ts` (included in 235/235 run) | **PASS (8/8)** — `SUPER_ADMIN`-only Category CRUD (`403`), two-phase lock race safety, >500-user / >100-job boundary pagination, `503 CATEGORY_REFERENCE_SCAN_FAILED` fail-closed + lock release, `platform_settings/category_tombstones` hard delete vs `409 CATEGORY_HAS_REFERENCES`, `cat_plumbing` `BOTH` activity/reclass acceptance, provider specialty & reclassification HTTP E2E + `409 REQUEST_ALREADY_DECIDED`, and full `PROFILE_REVIEW_ADMIN` endpoint RBAC matrix |
| **Firestore Rules Runtime Emulator & Cloud Run Live Probe** | Local Emulator (`firebase emulators:start`) & read-only `curl` on staging URLs | **UNVERIFIED / NOT DEPLOYED** — Emulator blocked by missing Java JRE (`which java` / `/usr/lib/jvm` absent, empty apt cache). Cloud Run `ais-pre-...` returned `HTTP/2 404`; `ais-dev-...` returned `HTTP/2 302` auth cookie proxy; `deploy/cloudrun-*.yaml` still contains placeholders. |

---

## 6. Remaining Cloud Staging Handoff (Founder Actions Required)

Because this container has no `.git` remote, no Java JRE for Firebase Local Emulator, and uses a shared sandbox SA without IAM access on `scenic-slate-d4cnq`, execute the following steps in order from a Founder workstation or Cloud Shell:

### Step 1 — Commit & Push Code to GitHub
```bash
# Sync workspace changes into your local clone of mouarfm50-web/AI-APP-JUST-MADE-FULLY
git status
git add -A
git commit -m "Close critical architecture items: fail-closed webhook, Firestore admin ops, atomic job publish, Paymob refunds, edge cases"
git push origin main
```

### Step 2 — Run Firebase Local Emulator Verification (Recommended Before Cloud Deploy)
```bash
# Requires Java JRE 17+ and firebase-tools
firebase use scenic-slate-d4cnq
firebase emulators:start --only firestore,auth
# Run rules & integration verification against localhost emulator
```

### Step 3 — Deploy Firestore Rules, Composite Indexes & Run One-Time Founder Bootstrap
```bash
firebase use scenic-slate-d4cnq
firebase deploy --only firestore:rules,firestore:indexes
# Confirm all 34 composite indexes reach READY state (fieldOverrides omitted for Enterprise Edition)
# Ensure full-app Cloud Run SA also has roles/firebaseauth.admin & roles/storage.objectAdmin and Cloud Scheduler triggers POST /api/internal/maintenance/run (see docs/ACCOUNT_DELETION_AND_DATA_RETENTION.md)
# Then run the one-time Founder bootstrap & immediately disable FOUNDER_BOOTSTRAP_ENABLED
# (see FOUNDER_OWNERSHIP_TRANSFER_AND_APPLICATION_HANDOVER.md).
```

### Step 4 — Verify Dedicated Least-Privilege Service Account & Secret Manager
```bash
gcloud config set project scenic-slate-d4cnq

gcloud iam service-accounts create sanayee-paymob-webhook \
  --display-name="Sanayee Paymob Webhook Listener (Staging)" || true

gcloud projects add-iam-policy-binding scenic-slate-d4cnq \
  --member="serviceAccount:sanayee-paymob-webhook@scenic-slate-d4cnq.iam.gserviceaccount.com" \
  --role="roles/datastore.user"
```
*(Store `PAYMOB_HMAC_SECRET` in Secret Manager and grant `roles/secretmanager.secretAccessor` to `sanayee-paymob-webhook@scenic-slate-d4cnq.iam.gserviceaccount.com`; `PAYMOB_SECRET_KEY` and `PAYMOB_PUBLIC_KEY` are mounted only on the full API backend — full commands in `docs/CLOUD_RUN_WEBHOOK_DEPLOYMENT.md`.)*

### Step 5 — Build & Deploy Isolated `Dockerfile.webhook` to Cloud Run Staging
```bash
REGION="europe-west2"
IMAGE="${REGION}-docker.pkg.dev/scenic-slate-d4cnq/sanayee-webhook/paymob-webhook:staging-2"

gcloud builds submit --tag "${IMAGE}" --file Dockerfile.webhook .

gcloud run deploy sanayee-paymob-webhook-staging \
  --image "${IMAGE}" \
  --region "${REGION}" \
  --platform managed \
  --service-account "sanayee-paymob-webhook@scenic-slate-d4cnq.iam.gserviceaccount.com" \
  --allow-unauthenticated \
  --set-env-vars "NODE_ENV=production,WEBHOOK_ONLY_MODE=true,WEBHOOK_STRICT_PERSISTENCE=true,ENABLE_FIRESTORE_PERSISTENCE=true,PAYMOB_SANDBOX_MODE=true,PAYMOB_CARD_INTEGRATION_ID=5900404,PAYMOB_CARD_ENABLED=true,PAYMOB_WALLET_INTEGRATION_ID=6104343,PAYMOB_WALLET_ENABLED=false,FIRESTORE_PROJECT_ID=scenic-slate-d4cnq,FIRESTORE_DATABASE_ID=ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0" \
  --set-secrets "PAYMOB_HMAC_SECRET=paymob-sandbox-hmac-secret:latest"
```

### Step 6 — Verify Live Staging Endpoints & Paymob Sandbox Lifecycle
```bash
curl -i "${WEBHOOK_SERVICE_URL}/healthz"   # Expect 200 process liveness
curl -i "${WEBHOOK_SERVICE_URL}/readyz"    # Expect 200 live Firestore readiness probe
curl -i "${WEBHOOK_SERVICE_URL}/"          # Expect 404 route isolation
# Then set Paymob Sandbox integration 5900404 callback URL -> ${WEBHOOK_SERVICE_URL}/api/payments/paymob/webhook
# Execute a real Sandbox card top-up + full refund/void test and inspect payment_transactions, wallets, ledgers, and audit_logs in Firestore Console.
```
