# Sanayee (`سوق الصنايعية`) — Firestore Indexing, Query Performance & Stress Qualification Report

**Date:** 2026-12-13  
**Baseline Commit:** `3ca9678a10f759fda38ab62c10a2af36450e4e09`  
**Target Firebase / GCP Project:** `scenic-slate-d4cnq`  
**Target Named Firestore Database:** `ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0`  
**Bootstrap Founder Super Admin:** `coolmou245@gmail.com`  
**Deployment Status:** NOT deployed to Firebase or Cloud Run (local codebase & synthetic verification only)

---

## Executive Summary

A full-codebase Firestore query inventory, composite-index audit, backend performance optimization pass, and reproducible 8-scenario synthetic stress qualification were executed across all client and server modules.

- **All 30 existing composite indexes in `firestore.indexes.json` are justified and retained** (zero duplicates, zero speculative removals).
- **1 targeted `fieldOverrides` entry was added** (`collectionGroup: "private"`, `fieldPath: "email"`, `ASCENDING` on both `COLLECTION` and `COLLECTION_GROUP`) to replace an O(N) 200-read queue scan (previously capped at 50 providers + 50 customers) with an O(1) 1-read exact email-to-UID lookup on the trusted backend while keeping client `list` access completely denied (`allow list: if false` in `firestore.rules`).
- **8 concrete scalability and contention bottlenecks were fixed in code**:
  1. Cursor pagination (`pageSize`, `cursor`, `nextCursor`, `hasMore`) with deterministic `(createdAt DESC, __name__ DESC)` ordering on `listProfiles`, `getProfileDetails`, and `listRoleAssignments`.
  2. Batched `db.getAll()` (`batchGetDocs`, chunked at 100) replacing N+1 individual `users/{uid}/private/info` and `users/{uid}` RPCs across Profile Review Admin routes.
  3. O(1) exact UID and email resolution (`firebase-admin/auth` `getUserByEmail` → `collectionGroup('private').where('email', '==', email)` → bounded fallback) in `listProfiles`, `searchAssignableAccounts`, and `resolveTargetUid`.
  4. Eliminated duplicate `admins/{uid}` reads on read-only Express admin endpoints (50% fewer authorization reads per request while preserving authoritative `authorize()` inside every service method).
  5. Replaced monotonic timestamp-prefixed document IDs (`pay_*`, `prev_*`, `pnote_*`, `rolehist_*`, `aud_*`) with high-entropy non-sequential hex IDs (`crypto.randomBytes(10)`) to avoid Firestore `__name__` tablet write hotspots.
  6. Added full-jitter exponential backoff (`runWithContentionRetry`) on Firestore transactions in both `FirestorePaymobPersistenceAdapter` and `FirestoreProfileReviewPersistenceAdapter`.
  7. Added bounded cursor-paginated wallet/ledger/payment query methods matching composite indexes #22, #23, and #24 (`getWalletSummary`, `listWalletLedgers`, `listUserPaymentTransactions`, `listPaymentTransactionsByStatus`).
  8. Eliminated no-op `users/{uid}/private/info` writes during repeated sign-in sync and skipped redundant legacy region fallback queries in `fetchOpenJobsByGeohashPage` when the primary geohash query already satisfied `safeLimit`.
- **Important Qualification Boundary:** All latency, throughput, and contention stress metrics in this report were measured against **`LOCAL_SYNTHETIC_INDEX_VALIDATING_MOCK (NOT CLOUD FIRESTORE)`**. Live Cloud Firestore testing against `scenic-slate-d4cnq` remains blocked by IAM permissions (`7 PERMISSION_DENIED`), the Firebase Local Emulator is unavailable due to missing Java JRE in this container, and GitHub push is blocked because `.git` is absent from the container workspace.

---

## 1. Complete Firestore Query Inventory (Actual Codebase)

Every Firestore query and point read/write across the entire repository (`src/lib/firebase.ts`, `src/backend/firestoreProfileReviewAdapter.ts`, `src/backend/firestorePaymobAdapter.ts`, `src/backend/profileReviewAdmin.ts`, `src/backend/trustedOperations.ts`, `src/lib/shardedCounters.ts`) is enumerated below.

### 1.1 Client-Side Queries (`src/lib/firebase.ts`)

| ID | Function | Collection / Path | Filters & Operators | Ordering | Pagination / Bound | Expected Index | Unbounded Risk |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Q-C1** | `syncSignedInUserProfile` | `users/{uid}` & `users/{uid}/private/info` | Point `getDoc` / `setDoc` / conditional `updateDoc` | None | 1 doc each | Primary key (`__name__`) | None (no-op write skipped when email unchanged) |
| **Q-C2** | `fetchCustomerJobsPage` | `jobs` (`COLLECTION`) | `customerId == uid`, optional `status == s` | `createdAt DESC`, `__name__ DESC` | `limit(1..100)` + `startAfter(cursor)` | Index **#1** (no status) or **#2** (with status) | Low (bounded) |
| **Q-C3** | `fetchOpenJobsByRegionPage` | `jobs` (`COLLECTION`) | `status == 'OPEN'`, `regionId == r`, opt `craftId == c`, opt `activityType == a` | `createdAt DESC`, `__name__ DESC` | `limit(1..100)` + `startAfter(cursor)` | Index **#3**, **#4**, or **#5** | Low (bounded) |
| **Q-C4** | `fetchOpenJobsByGeohashPage` | `jobs` (`COLLECTION`) | `status == 'OPEN'`, `geohash5 in [<=9 cells]`, opt `craftId == c`, opt `activityType == a` | `createdAt DESC`, `__name__ DESC` | `limit(1..100)` + optional legacy `regionId` remainder only if `< safeLimit` | Index **#6**, **#7**, or **#8** (plus #3/#4/#5 if legacy remainder needed) | Low (bounded; legacy fallback skipped when full) |
| **Q-C5** | `fetchUserMatchesPage` | `matches` (`COLLECTION`) | `customerId == uid` OR `providerId == uid` | `createdAt DESC`, `__name__ DESC` | `limit(1..100)` + `startAfter(cursor)` | Index **#10** (customer) or **#11** (provider) | Low (bounded) |
| **Q-C6** | `fetchMatchMessagesPage` | `matches/{matchId}/messages` (`COLLECTION`) | None (subcollection scoped to match) | `createdAt ASC` | `limit(1..100)` + `startAfter(cursor)` | Auto single-field (`messages.createdAt ASC`) | Low (bounded) |
| **Q-C7** | `fetchProviderReviewsPage` | `reviews` (`COLLECTION`) | `providerId == pid`, `isHidden == false` | `createdAt DESC`, `__name__ DESC` | `limit(1..100)` + `startAfter(cursor)` | Index **#15** | Low (bounded) |
| **Q-C8** | `fetchUserPromotionsPage` | `promotions` (`COLLECTION`) | `targetUserId == uid`, `status == 'ACTIVE'` | `validTo ASC`, `__name__ ASC` | `limit(1..100)` + `startAfter(cursor)` | Index **#12** | Low (bounded) |
| **Q-C9** | `fetchUserWalletAndLedgersPage` | `wallets/{uid}` + `wallets/{uid}/ledgers` | Optional `entryType == t` | `createdAt DESC`, `__name__ DESC` | `limit(1..100)` + `startAfter(cursor)` | Auto single-field (no type) or Index **#22** (with `entryType`) | Low (bounded) |
| **Q-C10** | `fetchAdminKycQueuePage` | `users` (`COLLECTION`) | `role == 'PROVIDER'`, `kycStatus == s` | `createdAt DESC`, `__name__ DESC` | `limit(1..100)` + `startAfter(cursor)` | Index **#16** | Low (bounded) |
| **Q-C11** | `fetchAdminSuspendedUsersPage` | `users` (`COLLECTION`) | `accountStatus == 'SUSPENDED'` | `createdAt DESC`, `__name__ DESC` | `limit(1..100)` + `startAfter(cursor)` | Index **#17** | Low (bounded) |
| **Q-C12** | `fetchAdminAuditLogsPage` | `audit_logs` (`COLLECTION`) | Optional `action == a` OR `targetType == t` | `createdAt DESC`, `__name__ DESC` | `limit(1..100)` + `startAfter(cursor)` | Auto single-field (unfiltered), Index **#20** (`action`), or Index **#21** (`targetType`) | Low (bounded) |
| **Q-C13** | `fetchAdminPaymentTransactionsPage` | `payment_transactions` (`COLLECTION`) | Optional `userId == uid` OR `status == s` | `createdAt DESC`, `__name__ DESC` | `limit(1..100)` + `startAfter(cursor)` | Auto single-field (unfiltered), Index **#23** (`userId`), or Index **#24** (`status`) | Low (bounded) |
| **Q-C14** | `fetchPublicStatsShardTotals` | `public_stats/global/shards` | `getDocs` on fixed 10-shard subcollection | None | Fixed `<= 10` docs (`SHARD_COUNT = 10`) | Primary key | None (constant 10 docs) |

### 1.2 Backend Queries — Profile Review Admin (`src/backend/firestoreProfileReviewAdapter.ts`)

| ID | Method | Collection / Group | Filters & Operators | Ordering | Pagination / Bound | Expected Index | Unbounded Risk |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Q-A1** | `authorize` / `getSession` | `admins/{uid}` | Point `get()` | None | 1 doc | Primary key | None (duplicate route reads removed) |
| **Q-A2** | `resolveUidByEmailFastPath` | `private` (`COLLECTION_GROUP`) | `email == normalizedEmail` (only if `lookupTargetByEmail` absent) | None | `limit(1)` | **Field Override** `private.email` (`COLLECTION_GROUP` `ASCENDING`) | None (O(1), 1 doc read) |
| **Q-A3** | `listProfiles` (exact UID/email search) | `private` (`COLLECTION_GROUP`) + `batchGetDocs([users/{uid}, users/{uid}/private/info])` | Exact UID or `email == lower` | None | `limit(1)` + 2 batched point gets | Field Override `private.email` + Primary keys | None (3–4 reads total) |
| **Q-A4** | `listProfiles` (queue listing) | `users` (`COLLECTION`) + `batchGetDocs(users/{id}/private/info)` | `role == 'PROVIDER' \| 'CUSTOMER'`, opt `kycStatus == s` / `profileReviewStatus == s` | `createdAt DESC`, `__name__ DESC` | `limit(pageSize + 1)` + `startAfter(createdAt, id)` (`pageSize` clamped 1..50, default 25) | Index **#30** (all), **#16** (provider status), **#25** (customer status) | Low (bounded, cursor-paginated, single `getAll` RPC) |
| **Q-A5** | `getProfileDetails` | `users/{id}`, `users/{id}/private/info`, `profile_reviews`, `profile_review_notes` | `profileId == id` on reviews & notes | `createdAt DESC`, `__name__ DESC` | Batched 2-doc `getAll` + `limit(25..50)` on reviews & notes | Index **#26** (`profile_reviews`), Index **#28** (`profile_review_notes`) | Low (bounded) |
| **Q-A6** | `submitReviewDecision` (Tx) | `admins/{actor}`, `users/{id}`, `profile_reviews/{id}`, `audit_logs/{id}` | Point tx reads + atomic writes | None | 3–4 tx reads, 3 tx writes | Primary keys | None (wrapped in `runWithContentionRetry`) |
| **Q-A7** | `addInternalNote` (Tx) | `admins/{actor}`, `users/{id}`, `profile_review_notes/{id}`, `audit_logs/{id}` | Point tx reads + atomic writes | None | 2–3 tx reads, 2 tx writes | Primary keys | None (wrapped in `runWithContentionRetry`) |
| **Q-A8** | `listRoleAssignments` | `admins` (`COLLECTION`), `admin_role_history` (`COLLECTION`), `batchGetDocs(users/{uid})` | None | `admin_role_history`: `createdAt DESC`, `__name__ DESC` | `admins`: `limit(100)`; `history`: `limit(50)` | Auto single-field (`admin_role_history.createdAt DESC`) | Low (admin roster small & bounded) |
| **Q-A9** | `searchAssignableAccounts` | Fast path (Q-A2/UID) OR `users` (`COLLECTION`) + `batchGetDocs` | `role == 'PROVIDER' \| 'CUSTOMER'` | `createdAt DESC`, `__name__ DESC` | Fast path: 1–3 reads; fallback: `limit(25)` per role + `getAll` | Field Override `private.email` + Index **#30** | Low (bounded; exact email works at any user scale) |
| **Q-A10** | `assignProfileReviewAdmin` / `revokeProfileReviewAdmin` (Tx) | `admins/{actor}`, `admins/{target}`, `users/{target}`, `users/{target}/private/info`, `admin_role_history/{id}`, `audit_logs/{id}` | Point tx reads + atomic writes | None | 5–6 tx reads, 3 tx writes | Primary keys | None (wrapped in `runWithContentionRetry`) |

### 1.3 Backend Queries — Paymob Payments & Financial Ledger (`src/backend/firestorePaymobAdapter.ts`)

| ID | Method | Collection / Path | Filters & Operators | Ordering | Pagination / Bound | Expected Index | Unbounded Risk |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Q-P1** | `saveTransaction` / `getTransactionByMerchantOrderId` | `payment_transactions/{merchantOrderId}` | Point `set()` / `get()` | None | 1 doc | Primary key | None |
| **Q-P2** | `saveWalletCredit` (Tx) | `wallets/{uid}`, `wallets/{uid}/ledgers/{idemKey}` | Point tx reads + atomic writes | None | 2 tx reads, 2 tx writes | Primary key | None (`runWithContentionRetry`) |
| **Q-P3** | `settleWebhookTransactionAtomic` (Tx) | `payment_transactions/{orderId}`, `wallets/{uid}`, `wallets/{uid}/ledgers/{idemKey}`, `audit_logs/{id}` | Point tx reads + atomic writes | None | 2–3 tx reads, 1–3 tx writes (idempotent on replay) | Primary key | None (`runWithContentionRetry`) |
| **Q-P4** | `getWalletSummary` | `wallets/{uid}` | Point `get()` | None | 1 doc | Primary key | None |
| **Q-P5** | `listWalletLedgers` | `wallets/{uid}/ledgers` (`COLLECTION`) | Optional `entryType == t` | `createdAt DESC`, `__name__ DESC` | `limit(pageSize + 1)` + `startAfter(createdAt, id)` (`1..100`) | Auto single-field (no type) or Index **#22** (`entryType`) | Low (bounded, cursor-paginated) |
| **Q-P6** | `listUserPaymentTransactions` | `payment_transactions` (`COLLECTION`) | `userId == uid` | `createdAt DESC`, `__name__ DESC` | `limit(pageSize + 1)` + `startAfter(createdAt, id)` (`1..100`) | Index **#23** | Low (bounded, cursor-paginated) |
| **Q-P7** | `listPaymentTransactionsByStatus` | `payment_transactions` (`COLLECTION`) | `status == s` | `createdAt DESC`, `__name__ DESC` | `limit(pageSize + 1)` + `startAfter(createdAt, id)` (`1..100`) | Index **#24** | Low (bounded, cursor-paginated) |

---

## 2. Index-to-Query Coverage Matrix (30 Composite Indexes + 1 Field Override)

| # | Collection Group | Scope | Fields & Directions | Mapped Query / Use Case | Status | Stress Verified |
| :-: | :--- | :--- | :--- | :--- | :--- | :-: |
| 1 | `jobs` | `COLLECTION` | `customerId ASC, createdAt DESC, __name__ DESC` | `fetchCustomerJobsPage` (no status) | Active | Yes |
| 2 | `jobs` | `COLLECTION` | `customerId ASC, status ASC, createdAt DESC, __name__ DESC` | `fetchCustomerJobsPage` (with status) | Active | Yes (56 hits) |
| 3 | `jobs` | `COLLECTION` | `status ASC, regionId ASC, createdAt DESC, __name__ DESC` | `fetchOpenJobsByRegionPage` (all crafts) | Active | Yes |
| 4 | `jobs` | `COLLECTION` | `status ASC, regionId ASC, craftId ASC, createdAt DESC, __name__ DESC` | `fetchOpenJobsByRegionPage` (+craft) & legacy fallback | Active | Yes (56 hits) |
| 5 | `jobs` | `COLLECTION` | `status ASC, regionId ASC, craftId ASC, activityType ASC, createdAt DESC, __name__ DESC` | `fetchOpenJobsByRegionPage` (+craft +activity) | Active | Yes |
| 6 | `jobs` | `COLLECTION` | `status ASC, geohash5 ASC, createdAt DESC, __name__ DESC` | `fetchOpenJobsByGeohashPage` (spatial 9-cell) | Active | Yes (156 hits) |
| 7 | `jobs` | `COLLECTION` | `status ASC, geohash5 ASC, craftId ASC, createdAt DESC, __name__ DESC` | `fetchOpenJobsByGeohashPage` (+craft) | Active | Yes (56 hits) |
| 8 | `jobs` | `COLLECTION` | `status ASC, geohash5 ASC, craftId ASC, activityType ASC, createdAt DESC, __name__ DESC` | `fetchOpenJobsByGeohashPage` (+craft +activity) | Active | Yes |
| 9 | `jobs` | `COLLECTION` | `status ASC, updatedAt ASC, __name__ ASC` | Scheduled `OPEN` job expiry sweep (`runFinancialMaintenance`) | Planned / Reserved | Structural |
| 10 | `matches` | `COLLECTION` | `customerId ASC, createdAt DESC, __name__ DESC` | `fetchUserMatchesPage` (customer) | Active | Yes |
| 11 | `matches` | `COLLECTION` | `providerId ASC, createdAt DESC, __name__ DESC` | `fetchUserMatchesPage` (provider) | Active | Yes (56 hits) |
| 12 | `promotions` | `COLLECTION` | `targetUserId ASC, status ASC, validTo ASC, __name__ ASC` | `fetchUserPromotionsPage` | Active | Yes (56 hits) |
| 13 | `promotions` | `COLLECTION` | `status ASC, validTo ASC, __name__ ASC` | Scheduled promo expiry sweep (`runFinancialMaintenance`) | Planned / Reserved | Structural |
| 14 | `promotions` | `COLLECTION` | `code ASC, status ASC, targetUserId ASC, __name__ ASC` | Bulk promo duplicate-grant guard (`issueBulkPlatformCredit`) | Planned / Reserved | Structural |
| 15 | `reviews` | `COLLECTION` | `providerId ASC, isHidden ASC, createdAt DESC, __name__ DESC` | `fetchProviderReviewsPage` | Active | Yes (56 hits) |
| 16 | `users` | `COLLECTION` | `role ASC, kycStatus ASC, createdAt DESC, __name__ DESC` | `listProfiles` (provider status) & `fetchAdminKycQueuePage` | Active | Yes (234 hits) |
| 17 | `users` | `COLLECTION` | `accountStatus ASC, createdAt DESC, __name__ DESC` | `fetchAdminSuspendedUsersPage` | Active | Structural |
| 18 | `users` | `COLLECTION` | `role ASC, kycStatus ASC, accountStatus ASC, isAvailable ASC, __name__ ASC` | Server-side eligible provider broadcast lookup | Planned / Reserved | Structural |
| 19 | `users` | `COLLECTION` | `role ASC, kycStatus ASC, accountStatus ASC, isAvailable ASC, geohash5 ASC, __name__ ASC` | Server-side spatial eligible provider lookup | Planned / Reserved | Structural |
| 20 | `audit_logs` | `COLLECTION` | `action ASC, createdAt DESC, __name__ DESC` | `fetchAdminAuditLogsPage` (by action) | Active | Structural |
| 21 | `audit_logs` | `COLLECTION` | `targetType ASC, createdAt DESC, __name__ DESC` | `fetchAdminAuditLogsPage` (by targetType) | Active | Structural |
| 22 | `ledgers` | `COLLECTION` | `entryType ASC, createdAt DESC, __name__ DESC` | `fetchUserWalletAndLedgersPage` & `listWalletLedgers` | Active | Yes (170 hits) |
| 23 | `payment_transactions` | `COLLECTION` | `userId ASC, createdAt DESC, __name__ DESC` | `fetchAdminPaymentTransactionsPage` & `listUserPaymentTransactions` | Active | Yes (194 hits) |
| 24 | `payment_transactions` | `COLLECTION` | `status ASC, createdAt DESC, __name__ DESC` | `fetchAdminPaymentTransactionsPage` & `listPaymentTransactionsByStatus` | Active | Yes (90 hits) |
| 25 | `users` | `COLLECTION` | `role ASC, profileReviewStatus ASC, createdAt DESC, __name__ DESC` | `listProfiles` (customer status) | Active | Yes (182 hits) |
| 26 | `profile_reviews` | `COLLECTION` | `profileId ASC, createdAt DESC, __name__ DESC` | `getProfileDetails` (review history) | Active | Yes (50 hits) |
| 27 | `profile_reviews` | `COLLECTION` | `decisionType ASC, createdAt DESC, __name__ DESC` | Admin review analytics / decision-type filtering | Planned / Reserved | Structural |
| 28 | `profile_review_notes` | `COLLECTION` | `profileId ASC, createdAt DESC, __name__ DESC` | `getProfileDetails` (internal notes) | Active | Yes (50 hits) |
| 29 | `admin_role_history` | `COLLECTION` | `targetUserId ASC, createdAt DESC, __name__ DESC` | Per-user admin role history audit lookup | Planned / Reserved | Structural |
| 30 | `users` | `COLLECTION` | `role ASC, createdAt DESC, __name__ DESC` | `listProfiles` (unfiltered by status) & `searchAssignableAccounts` | Active | Yes (356 hits) |
| **FO-1** | `private` *(fieldOverride)* | `COLLECTION` + `COLLECTION_GROUP` | `email ASC` | Trusted backend `resolveUidByEmailFastPath` (`collectionGroup('private').where('email','==',e).limit(1)`) | **Added & Active** | Yes (238 hits) |

---

## 3. Composite Index Audit Findings

1. **Field Order & Direction Alignment:** Every active query's equality predicates (`==` / `in`) precede its sort keys (`orderBy`), and `__name__` tie-breaker direction matches the primary `orderBy` direction (`DESC` with `DESC`, `ASC` with `ASC`).
2. **Collection vs. Collection Group Scope:**
   - All 30 composite indexes correctly use `queryScope: "COLLECTION"` (including subcollection `ledgers`, which is always queried under `wallets/{uid}/ledgers`).
   - Only `private.email` requires `COLLECTION_GROUP` scope (via `fieldOverrides`, NOT a composite index), and ONLY for Admin SDK server-side email-to-UID resolution. `firestore.rules` explicitly enforces `allow list: if false;` on `/users/{userId}/private/{docId}`, so client SDKs can never query or enumerate `private` docs.
3. **Duplicates & Redundancies:** Zero duplicate indexes found. All 8 planned/reserved indexes (#9, #13, #14, #18, #19, #27, #29) map to documented Blueprint maintenance sweeps, spatial matching, or audit analytics and are kept intentionally (no speculative removals).
4. **Index Write-Amplification Trade-Off:**
   - `users` carries 6 composite indexes (indices #16, #17, #18, #19, #25, #30). Writes to `users/{uid}` are infrequent (profile edits, KYC decisions, availability toggles), so ~6 composite index entry updates per write is negligible compared to read volume.
   - `jobs` carries 9 composite indexes (#1–#9). Each job creation/status transition writes ~9 composite index entries; acceptable because job publish/match volume is far lower than spatial browse reads.
   - `ledgers` and `payment_transactions` carry minimal indexes (1 and 2 respectively), keeping financial write amplification minimal.

---

## 4. Reproducible Synthetic Stress-Test Suite & Commands

### Execution Commands
```bash
# 1. Default synthetic stress run (concurrency 10, 50, 100; 0ms simulated I/O)
npm run stress:firestore

# 2. Contention-interleaving run (1ms simulated I/O per Firestore RPC to force async transaction overlap)
npx tsx scripts/firestoreStressSuite.ts --levels=10,50,100 --io-ms=1

# 3. Machine-readable JSON report
npx tsx scripts/firestoreStressSuite.ts --levels=10,50,100 --json

# 4. Automated index-enforcement, pagination, batching, and stress invariant tests
npx tsx --test src/backend/firestoreStressQualification.test.ts
```

### Synthetic Dataset & Index Enforcement Engine (`scripts/firestoreStressSuite.ts`)
- **Dataset:** 500 providers, 500 customers (1,000 users + 1,000 `private/info` docs), 10 active `PROFILE_REVIEW_ADMIN`s + 1 Founder `SUPER_ADMIN`, 1,000 wallets, 4,000 ledgers, 1,500 payment transactions, 1,200 jobs across Cairo geohash5 cells, 600 matches, 1,800 chat messages, 200 promotions, 200 reviews.
- **Strict Index Validator (`IndexValidatingFirestoreEngine`):** Parses the real `firestore.indexes.json` file and throws `FAILED_PRECONDITION` on any query whose composite index or `COLLECTION_GROUP` fieldOverride is missing or has mismatched field order/direction.
- **Optimistic-Concurrency Transaction Simulator:** Tracks per-document mutation versions; concurrent transactions modifying the same document fail commit with `ABORTED` and are retried by `runWithContentionRetry` up to the retry budget.

---

## 5. Measured Benchmark Results

> **EXPLICIT TEST ENVIRONMENT LABEL:** `LOCAL_SYNTHETIC_INDEX_VALIDATING_MOCK (NOT CLOUD FIRESTORE)`  
> Executed on Node.js v22.23.5 in the local workspace container on 2026-12-13.  
> **What this proves:** Index validity against `firestore.indexes.json`, exact read/write counts per operation, cursor pagination determinism, `getAll` RPC batching, O(1) email lookup, transaction retry/abort handling, optimistic concurrency (`409`), webhook idempotency, and zero unexpected errors under 10/50/100 concurrent callers.  
> **What this does NOT prove:** Real Google Cloud Firestore network RTT, multi-region replication latency, backend tablet-split behavior, or GCP quota/billing behavior.

### 5.1 Run A — Pure CPU / In-Process Contention (`--io-ms=0`, Concurrency 10 / 50 / 100)

| Scenario | Conc | Ops | Ops/s | p50 (ms) | p95 (ms) | p99 (ms) | Expected Conflicts | Unexp. Err | Tx Retries | Reads/Op | Writes/Op |
| :--- | :-: | :-: | --: | --: | --: | --: | :-: | :-: | :-: | --: | --: |
| 1. Profile Review Queue & Pagination | 10 | 40 | 49.74 | 204.24 | 309.74 | 309.75 | 0 | 0 | 0 | 78.50 | 0.00 |
| 1. Profile Review Queue & Pagination | 50 | 100 | 138.55 | 297.97 | 423.60 | 423.63 | 0 | 0 | 0 | 78.92 | 0.00 |
| 1. Profile Review Queue & Pagination | 100 | 200 | 161.90 | 497.24 | 737.92 | 738.15 | 0 | 0 | 0 | 79.13 | 0.00 |
| 2. Simultaneous Decisions (Distinct Accounts) | 10 | 20 | 2,730.10 | 1.76 | 4.80 | 5.53 | 0 | 0 | 0 | 4.00 | 3.00 |
| 2. Simultaneous Decisions (Distinct Accounts) | 50 | 100 | 6,805.75 | 5.08 | 9.31 | 9.51 | 0 | 0 | 0 | 4.00 | 3.00 |
| 2. Simultaneous Decisions (Distinct Accounts) | 100 | 120 | 11,653.64 | 7.02 | 8.54 | 8.56 | 0 | 0 | 0 | 4.00 | 3.00 |
| 3. Concurrent Decisions (Same Account — 409 Race) | 10 | 10 | 901.53 | 8.65 | 9.97 | 9.97 | 9 | 0 | 9 | 7.60 | 0.30 |
| 3. Concurrent Decisions (Same Account — 409 Race) | 50 | 50 | 6,366.74 | 4.60 | 6.86 | 6.93 | 49 | 0 | 49 | 7.92 | 0.06 |
| 3. Concurrent Decisions (Same Account — 409 Race) | 100 | 100 | 5,301.03 | 10.57 | 15.73 | 15.95 | 99 | 0 | 99 | 7.96 | 0.03 |
| 4. Admin Assign + Revoke Concurrent Pairs | 10 | 20 | 55.68 | 167.91 | 190.41 | 191.15 | 0 | 0 | 0 | 12.00 | 6.00 |
| 4. Admin Assign + Revoke Concurrent Pairs | 50 | 50 | 119.56 | 417.88 | 418.12 | 418.17 | 0 | 0 | 0 | 12.00 | 6.00 |
| 4. Admin Assign + Revoke Concurrent Pairs | 100 | 100 | 157.10 | 635.97 | 636.38 | 636.42 | 0 | 0 | 0 | 12.00 | 6.00 |
| 5. Wallet & Ledger Cursor Reads | 10 | 40 | 119.89 | 86.78 | 110.62 | 111.03 | 0 | 0 | 0 | 3.50 | 0.00 |
| 5. Wallet & Ledger Cursor Reads | 50 | 100 | 261.75 | 169.46 | 212.38 | 212.51 | 0 | 0 | 0 | 3.53 | 0.00 |
| 5. Wallet & Ledger Cursor Reads | 100 | 200 | 465.58 | 207.10 | 222.40 | 222.56 | 0 | 0 | 0 | 3.55 | 0.00 |
| 6. Payment Lookups & Duplicate Webhook Storm | 10 | 40 | 187.71 | 4.22 | 211.20 | 211.30 | 9 | 0 | 9 | 8.55 | 0.08 |
| 6. Payment Lookups & Duplicate Webhook Storm | 50 | 100 | 696.63 | 5.23 | 142.75 | 142.81 | 49 | 0 | 49 | 7.72 | 0.03 |
| 6. Payment Lookups & Duplicate Webhook Storm | 100 | 200 | 792.42 | 4.80 | 251.47 | 251.50 | 99 | 0 | 99 | 7.74 | 0.02 |
| 7. Jobs Geohash Matching & First-Valid-Accept Race | 10 | 40 | 148.00 | 2.78 | 269.65 | 269.74 | 9 | 0 | 9 | 8.90 | 0.05 |
| 7. Jobs Geohash Matching & First-Valid-Accept Race | 50 | 100 | 477.05 | 84.96 | 209.37 | 209.39 | 24 | 0 | 24 | 8.93 | 0.02 |
| 7. Jobs Geohash Matching & First-Valid-Accept Race | 100 | 200 | 623.07 | 137.71 | 320.71 | 320.81 | 24 | 0 | 24 | 9.66 | 0.01 |
| 8. Mixed Read/Write Production-Like Workload | 10 | 60 | 336.63 | 20.95 | 55.89 | 71.30 | 0 | 0 | 0 | 18.70 | 0.60 |
| 8. Mixed Read/Write Production-Like Workload | 50 | 150 | 416.90 | 100.87 | 225.51 | 230.25 | 0 | 0 | 0 | 20.77 | 0.56 |
| 8. Mixed Read/Write Production-Like Workload | 100 | 300 | 504.63 | 174.33 | 333.61 | 347.61 | 0 | 0 | 0 | 21.10 | 0.60 |

- **Process Metrics at Concurrency 100 (`--json` capture):** RSS stayed flat between `207.7 MB` and `224.5 MB` (no memory leak), peak per-scenario heap delta `+14.89 MB`, zero timeouts, zero unexpected errors, `360` batched `getAll` RPCs in Scenario 1 (replacing ~5,000 individual N+1 RPCs).
- **Invariants Verified:**
  - Scenario 3 (100 concurrent decisions on same account): **1 succeeded, 99 returned `409 CONCURRENT_REVIEW_CONFLICT`, 3 total doc writes, 0 corruption.**
  - Scenario 6 (100 concurrent duplicate webhooks for same order): **1 settled & credited wallet once, 99 returned `duplicate: true`, 3 total doc writes, exact single credit.**
  - Scenario 7 (25 concurrent First-Valid-Accept races on same job): **1 winner, 24 expected conflicts, 2 total doc writes, 0 double-matches.**

### 5.2 Run B — Interleaved Async I/O (`--io-ms=1`, Concurrency 100 Summary)

| Scenario (Conc = 100, `--io-ms=1`) | Ops | Ops/s | p50 (ms) | p95 (ms) | p99 (ms) | Expected Conflicts | Unexp. Err | Reads/Op | Writes/Op |
| :--- | :-: | --: | --: | --: | --: | :-: | :-: | --: | --: |
| 1. Profile Review Queue & Pagination | 200 | 159.29 | 544.73 | 714.17 | 715.13 | 0 | 0 | 79.13 | 0.00 |
| 2. Simultaneous Decisions (Distinct) | 120 | 13,319.35 | 4.53 | 4.60 | 4.61 | 0 | 0 | 4.00 | 3.00 |
| 3. Concurrent Decisions (Same Account) | 100 | 11,735.63 | 6.06 | 6.17 | 6.18 | 99 | 0 | 4.00 | 0.03 |
| 4. Admin Assign + Revoke Concurrent | 100 | 160.14 | 623.51 | 623.56 | 623.56 | 0 | 0 | 12.00 | 6.00 |
| 5. Wallet & Ledger Cursor Reads | 200 | 411.43 | 238.21 | 253.44 | 254.51 | 0 | 0 | 3.55 | 0.00 |
| 6. Payment Lookups & Webhook Storm | 200 | 702.67 | 11.26 | 249.45 | 267.42 | 99 | 0 | 6.25 | 0.02 |
| 7. Jobs Geohash & First-Valid-Accept | 200 | 642.14 | 138.69 | 180.62 | 181.59 | 24 | 0 | 9.43 | 0.01 |
| 8. Mixed Read/Write Workload | 300 | 478.91 | 143.66 | 386.72 | 439.14 | 0 | 0 | 21.10 | 0.60 |

---

## 6. Bottleneck Analysis, Prioritized Fixes & Firestore Cost Model

### 6.1 Implemented Fixes (High Impact — Completed in This Turn)

| Priority | Bottleneck Found | Fix Implemented | Measured Read / Contention Reduction |
| :---: | :--- | :--- | :--- |
| **P0** | Email lookup scanned up to 50 providers + 50 customers + 100 `private/info` docs (`~200` reads) and silently missed users past position 50 | Added `private.email` `COLLECTION_GROUP` `ASCENDING` fieldOverride + `resolveUidByEmailFastPath` (`getUserByEmail` → `collectionGroup('private')`) | `~200` reads → **`1–4` reads** (98% reduction; works at any user count) |
| **P0** | N+1 individual RPCs hydrating `users/{uid}/private/info` in `listProfiles`, `listRoleAssignments`, `searchAssignableAccounts` | Added `batchGetDocs()` using Admin SDK `db.getAll(...refs)` (chunked at 100) | `25–50` sequential/fanout RPCs → **1 `getAll` RPC** |
| **P0** | Unpaginated `listProfiles` without `__name__` tie-breaker | Added `(createdAt DESC, __name__ DESC)` cursor pagination (`pageSize`, `cursor`, `nextCursor`, `hasMore`) + parallel role queries | Deterministic O(pageSize) paging |
| **P1** | Missing contention retry on Firestore transactions in Paymob & Profile Review adapters | Wrapped all 6 Firestore transaction paths with `runWithContentionRetry` (full-jitter exponential backoff) | Transient `ABORTED` conflicts auto-recover cleanly |
| **P1** | Monotonic timestamp-prefixed IDs (`pay_*`, `prev_*`, `pnote_*`, `rolehist_*`, `aud_*`) risk Firestore `__name__` tablet write hotspots at high TPS | Replaced with high-entropy non-sequential `crypto.randomBytes(10).toString('hex')` IDs | Even tablet key distribution under sustained write load |
| **P1** | Duplicate `admins/{uid}` read per request on read-only Express admin routes | Removed redundant route-level check on GET routes; authoritative `authorize()` remains line 1 of every service method | 50% fewer auth reads on admin GETs |
| **P2** | `fetchOpenJobsByGeohashPage` always executed legacy `regionId` fallback query even when geohash filled `safeLimit` | Skipped legacy fallback when `rawDocs.length >= safeLimit`, bounded remainder otherwise | Eliminates redundant query on modern geohashed jobs |
| **P2** | `syncSignedInUserProfile` issued `updateDoc` on `private/info` on every sign-in | Skip write when stored `email` already equals current email | Eliminates no-op login writes |

### 6.2 Remaining Cloud-Stage Recommendations (Execute Only When Scaling / On Live Cloud)

1. **Pending-Count Aggregation (`count()`):** `listProfiles` currently computes `pendingCount` over the fetched page. When total pending queue counts are needed across >1,000 pending users, add a dedicated Firestore `count()` aggregation query (billed at 1 read per 1,000 index entries matched) cached for 15–30s per admin instance.
2. **Short-TTL Admin Cache (Optional, Read-Only Routes Only):** Keep `admins/{uid}` live-read inside every mutating transaction (mandatory so revocations take immediate effect), and optionally cache read-only `GET` authorization for 5–10s only if admin QPS exceeds hundreds/sec.
3. **Live Cloud Load Validation:** Re-run `scripts/firestoreStressSuite.ts` (adapted to real `Firestore` client) against a dedicated staging/named database once a least-privilege service account is provisioned, checking Cloud Monitoring for index build status, tail latency, and transaction abort rate.

### 6.3 Modeled Firestore Operation & Cost Estimates (Stated Assumptions Only)

> **DISCLAIMER:** These are **modeled projections** derived from measured reads/writes per operation in our local adapter + **stated public Google Cloud Firestore Standard Edition list pricing** (`$0.06 / 100,000 reads`, `$0.18 / 100,000 writes`, `$0.02 / 100,000 deletes`, excluding free tier, storage `$0.18/GiB-mo`, and network egress). These are **NOT** actual GCP billing figures for `scenic-slate-d4cnq`.

#### Measured Per-Operation Firestore Footprint

| Operation | Document Reads | Document Writes | Notes |
| :--- | :-: | :-: | :--- |
| Profile Review Queue page (`pageSize=25`, single role) | 52 | 0 | `1` admin + `26` users + `25` `private/info` (`1` `getAll` RPC) |
| Profile Review Queue page (`pageSize=25`, `ALL` roles) | 78 | 0 | `1` admin + `26` providers + `26` customers + `25` `private/info` |
| Exact Email / UID Profile Lookup | 4 | 0 | `1` admin + `1` `private.email` group lookup + `2` batched docs |
| Profile Details (`getProfileDetails`, 25 history + 25 notes) | 53 (max) | 0 | `1` admin + `2` batched docs + up to `25` reviews + `25` notes |
| Profile Review Decision (`submitReviewDecision`) | 4 | 3 | `1` admin + `1` user + `1` idem check + `1` private; writes user + review + audit |
| Admin Role Assign or Revoke | 6 | 3 | Includes O(1) email resolution + atomic `admins` + `admin_role_history` + `audit_logs` |
| Wallet + 20 Ledger Entries Read | 22 | 0 | `1` wallet + `21` ledger page |
| Paymob Webhook Settlement (new) | 3 | 3 | `payment_transactions` + `wallets` + `ledgers` (+ `audit_logs`) |
| Paymob Duplicate Webhook Replay | 1–2 | 0 | Short-circuits idempotently inside tx with zero writes |
| Open Jobs Spatial Browse (`geohash5`, 20 results) | 21 | 0 | 9-cell `in` query bounded by `limit(21)` |

#### Monthly Modeled Cost Projections (Standard Edition List Rates, Zero Free-Tier Deduction)

Assumed monthly traffic per Monthly Active User (MAU): `80` job/browse/wallet/chat reads (`~8` paginated queries × `10` docs), `4` transactional writes (job/match/top-up/review), plus `15` admin review operations per 100 MAU.

| Scale Tier | Est. Monthly Reads | Est. Monthly Writes | Est. Read Cost | Est. Write Cost | Est. Total Ops Cost / Month |
| :--- | --: | --: | --: | --: | --: |
| **1,000 MAU** (Early Pilot) | ~0.10M | ~0.01M | ~$0.06 | ~$0.02 | **~$0.08 / mo** |
| **10,000 MAU** (City Launch) | ~1.00M | ~0.12M | ~$0.60 | ~$0.22 | **~$0.82 / mo** |
| **100,000 MAU** (Multi-City Scale) | ~10.00M | ~1.20M | ~$6.00 | ~$2.16 | **~$8.16 / mo** |
| **1,000,000 MAU** (National Scale) | ~100.00M | ~12.00M | ~$60.00 | ~$21.60 | **~$81.60 / mo** |

*Before our fixes*, an admin searching 500 emails/day across an unindexed 200-read scan cost `3,000,000` reads/month (~$1.80/mo wasted on a single search box and broken past 50 users). After the `private.email` fieldOverride, the same 500 searches/day consume `60,000` reads/month (~$0.04/mo) with exact resolution at arbitrary scale.

---

## 7. Security, Architecture Preservation & Continuity Handoff Notes

### Preserved Invariants
- **Auth & RBAC:** Real Firebase Bearer ID Token verification (`ADMIN_AUTH_MODE=firebase`), fail-closed startup in production, zero client header trust, immediate revocation inside Firestore transactions.
- **Financial & Webhook Isolation:** `WEBHOOK_ONLY_MODE=true` remains 100% isolated from `/api/admin/*`. All Paymob HMAC-SHA512, Match Fee reservation, First-Valid-Accept, and ledger idempotency rules remain untouched.
- **Firestore Rules (`firestore.rules`):** Unchanged default-deny posture; `/users/{userId}/private/{docId}` keeps `allow list: if false` so the new `private.email` `COLLECTION_GROUP` fieldOverride is strictly server-only via Admin SDK.

### Infrastructure Blockers (Honest Status)
1. **Live Cloud Firestore (`scenic-slate-d4cnq`):** Container runtime lacks IAM permissions (`7 PERMISSION_DENIED`). **Do NOT** grant broad roles to the shared AI Studio sandbox service account (`ais-sandbox@...`). Instead, provision a **dedicated least-privilege service account** (e.g., `sanayee-backend-sa@scenic-slate-d4cnq.iam.gserviceaccount.com`) with `roles/datastore.user` (and optionally `roles/firebaseauth.viewer` for `getUserByEmail`) attached to Cloud Run via ADC.
2. **Firebase Local Emulator:** Container lacks a Java JRE (`/usr/lib/jvm` absent), so Emulator integration tests could not be executed here.
3. **GitHub Push:** Workspace container has no `.git` directory or remote credentials (`fatal: not a git repository`), so commits cannot be pushed from inside this container.

### Continuity / Handoff Steps (When Founder Authorizes)
1. Sync modified files from workspace to your local Git clone (starting from `3ca9678a10f759fda38ab62c10a2af36450e4e09`), review `git diff`, commit, and push.
2. Deploy updated `firestore.indexes.json` (30 composite indexes + 1 `private.email` fieldOverride) to database `ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0` in `scenic-slate-d4cnq` once explicitly authorized.
3. Attach a dedicated least-privilege Cloud Run service account (`roles/datastore.user`, `roles/firebaseauth.viewer`) and run live staging Cloud Firestore latency & concurrency verification before production traffic.
