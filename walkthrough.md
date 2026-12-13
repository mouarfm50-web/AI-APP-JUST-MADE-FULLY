# Sanayee Engineering Hardening Walkthrough

# Security Summary

During this full-system engineering hardening review, we audited authentication, access control, financial transactions, webhook validation, Firestore security rules, container packaging, and error handling across the entire application and resolved the following risks:

1. **Payment Endpoint Authentication & Ownership Protection**: In Firebase-authenticated production mode (`ADMIN_AUTH_MODE=firebase`), `/api/payments/paymob/intention`, `/api/payments/paymob/status/:paymentId`, and `/api/payments/paymob/user/:userId` now require a verified Firebase Bearer ID token and enforce strict owner-or-full-admin access. Previously, any unauthenticated caller could initiate an intention for another user ID or inspect another user's payment history and status.
2. **Financial Accounting Integrity (`NaN` Guard, Non-Clobbering Writes, Reversal Audit Logs & Idempotency Normalization)**:
   - Added `Number.isFinite(...)` checks across `FirestorePaymobPersistenceAdapter` and `syncWalletLedgerToFirestore` so malformed non-numeric balance values can never bypass `< 0` or balance-equality checks.
   - Converted `saveTransaction` to a non-clobbering transaction so a slow initial `PENDING` write can never overwrite a faster `PAID` Paymob webhook settlement.
   - Added atomic immutable `audit_logs` reconciliation entries (`PAYMOB_POST_SETTLEMENT_REVERSAL`) whenever a `REFUNDED` or `VOIDED` webhook arrives for an already-credited payment, preserving wallet solvency invariants.
   - Normalized `topUpWallet` to persist trimmed idempotency keys so whitespace-padded retries cannot trigger duplicate credits.
3. **Webhook & Upstream Hardening**:
   - Rejected missing/empty `integration_id` webhook payloads whenever active payment channels are configured.
   - Added configurable `AbortController` timeouts (`fetchTimeoutMs`, default 15s -> HTTP `504`) on Paymob Intention API calls so hung upstream connections cannot exhaust server workers.
   - Wrapped all Express 4 async payment and webhook routes in `asyncRoute` with a sanitized JSON error handler (`503 SERVICE_UNAVAILABLE` on transient database outages, zero stack-trace leaks).
4. **Firestore Rules & Container Hardening**:
   - Updated `firestore.rules` so `PROFILE_REVIEW_ADMIN` can set `isAvailable: false` (never `true`) on provider rejections/change requests, matching backend adapter behavior cleanly (`npx eslint firestore.rules` passes with 0 errors).
   - Fixed `Dockerfile.webhook` to include `src/lib/shardedCounters.ts` and removed the `firebase-admin@^13.0.0` downgrade.
   - Removed `'failed-precondition'` from `runWithContentionRetry` so missing-index errors fail fast instead of retrying 5 times.
5. **Documented Remaining Boundaries**:
   - Static files under `public/assets/aistudio/` are copied into `dist/` by Vite and should be relocated outside `public/` before public production deployment.
   - Client-direct `jobs` creation in `firestore.rules` and the 7 legacy in-memory full-admin routes in `profileReviewAdmin.ts` are explicitly documented for backend migration prior to production launch.

## PoC Verification

All hardening controls were verified through automated proof-of-concept regression tests (`src/backend/hardening.test.ts` and `scripts/firestoreStressSuite.ts`):

- **Unauthenticated & Cross-User Payment Access Blocked**: Verified that calling `/api/payments/paymob/intention`, `/status/:paymentId`, and `/user/:userId` without a token returns `HTTP 401`, and calling them with another user's token returns `HTTP 403`, while the legitimate owner and full admins succeed (`HTTP 200`) even across a fresh cold server instance reading from Firestore.
- **Corrupted `NaN` Wallet Balance Rejected**: Seeded a corrupted wallet document (`bookBalance: "not_a_number"`) and verified `settleWebhookTransactionAtomic`, `saveWalletCredit`, and `getWalletSummary` all reject before committing any writes.
- **Out-of-Order `saveTransaction(PENDING)` Race Blocked**: Settled a transaction to `PAID` first, then executed `saveTransaction(PENDING)` for the same ID and verified the stored status remained `PAID` with `credited: true`.
- **Post-Settlement Reversal Audited**: Replayed a `REFUNDED` webhook after `PAID` settlement and verified `audit_logs/aud_payrev_*` was written atomically while `bookBalance === reservedBalance + availableBalance` held.
- **Empty `integration_id`, Upstream Hang Timeout & 503 Sanitization**: Verified empty `integration_id` returns `HTTP 400 INTEGRATION_MISMATCH`, hanging Paymob API calls abort cleanly at `fetchTimeoutMs` with `HTTP 504`, and simulated Firestore `unavailable` errors inside `createWebhookOnlyApp` return sanitized `HTTP 503 SERVICE_UNAVAILABLE` JSON with zero stack trace leakage.
- **Mid-Flight Admin Role Revocation**: Under 20-way concurrent review traffic, revoking a `PROFILE_REVIEW_ADMIN` mid-burst immediately blocked all subsequent decisions (`HTTP 403 FORBIDDEN_ADMIN_ACCESS`) with zero post-revocation writes.
- **Dependency Audit**: Executed `bun audit` across 494 packages (`0` vulnerabilities found).
