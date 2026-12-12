# Craftsmen Marketplace — Firestore Security Specification (Hardened v3)

## 1. Data Invariants
1. **Default Deny**: Every unmatched path is denied read and write access.
2. **Identity, Suspension & KYC Integrity**: Users can only create or modify their own `/users/{userId}` document (`userId == request.auth.uid`), cannot self-escalate `role` to `ADMIN`, cannot self-reactivate a `SUSPENDED` account, cannot self-approve `kycStatus` on registration (`DRAFT` or `PENDING_REVIEW` only), and cannot toggle `isAvailable` to `true` unless `existing().kycStatus == 'APPROVED'` and `existing().accountStatus == 'ACTIVE'`. Active-account checks (`accountStatus == 'ACTIVE'`) are enforced on job creation/updates, draft deletion, chat messages, and reviews.
3. **Financial Ledger Authority (No Client Wallet Forgery)**: Ordinary users can ONLY read (`get`/`list`) their own `/wallets/{userId}` and `/wallets/{userId}/ledgers/{entryId}`. All writes to `/wallets` and `/wallets/*/ledgers` are restricted to verified admins (`isAdmin()`) or trusted server-side payment/settlement backends (Admin SDK). Wallet accounting invariant `bookBalance == reservedBalance + availableBalance` and ledger amount bounds (`-100000..100000`) are enforced on every write.
4. **Admin-Controlled Promotional Credits**: `/promotions/{promoId}` is readable only by its `targetUserId` or an admin, writable exclusively by verified admins (`isAdmin()`), and enforces `validTo > validFrom` plus `value > 0` for `FIXED_EGP`.
5. **PII Isolation**: Sensitive user data (`email`, `phone`, `baseAddress`, KYC URLs) lives strictly in `/users/{userId}/private/{docId}` and is readable/writable ONLY by the owner or an authorized admin.
6. **Master Gate on Match Chat**: `/matches/{matchId}/messages/{messageId}` performs a parent `get()` on `/matches/{matchId}` to verify the caller is either `customerId` or `providerId`, and enforces an active account on write.
7. **Atomic 1:1 Match Integrity & Approved-Provider Gate**: Transitioning `/jobs/{jobId}` from `OPEN` to `MATCHED` requires `isApprovedProvider()` (`role == 'PROVIDER'`, `kycStatus == 'APPROVED'`, `accountStatus == 'ACTIVE'`) AND `existsAfter(/databases/.../matches/$(jobId))` in the same atomic transaction/batch. Creating `/matches/{matchId}` requires `matchId == jobId` (at most one match per job), `isApprovedProvider()`, verified `OPEN` parent job matching `customerId`/`customerGrossFee`/`providerGrossFee`, `coverage <= fee`, and `getAfter(.../jobs/{jobId}).data.status == 'MATCHED'`.
8. **Review Authenticity & Uniqueness**: Creating `/reviews/{reviewId}` requires `reviewId == incoming().matchId` (at most one review per match), integer rating `1..5`, active account, and parent `get()` on `/matches/{matchId}` verifying `customerId == request.auth.uid` and `providerId == match.providerId`.
9. **Terminal State Locking & Draft Deletion**: Only unpublished `DRAFT` jobs may be deleted by their active owner or admin. Once a `/jobs/{jobId}` reaches `MATCHED` or `EXPIRED`, non-admin updates and all deletes are strictly rejected.
10. **Immutability**: `/matches/{matchId}`, `/wallets/{userId}/ledgers/{entryId}`, and `/audit_logs/{logId}` are strictly append-only (no updates or deletes).
11. **Temporal & Verified Identity**: All writes require `request.auth.token.email_verified == true` and `createdAt` / `updatedAt == request.time`.

## 2. Adversarial Payloads Blocked (Must Return PERMISSION_DENIED)
1. **Self-Admin Escalation**: Creating `/users/{uid}` with `{ "role": "ADMIN", ... }`.
2. **Client Wallet Balance Forgery**: Non-admin writing `/wallets/{uid}` with inflated `availableBalance` or appending a fake `TOP_UP` entry to `/wallets/{uid}/ledgers/{id}`.
3. **Provider KYC Self-Approval**: Creating `/users/{uid}` with `{ "role": "PROVIDER", "kycStatus": "APPROVED", "isAvailable": true }`.
4. **Shadow Field Injection**: Creating `/jobs/{id}` or `/promotions/{id}` with an undocumented ghost key.
5. **Orphan Job Griefing / Unapproved Match Spoof**: Flipping `/jobs/{jobId}` to `MATCHED` without atomically creating `/matches/{jobId}`, or attempting to accept a job as a customer, suspended user, or unapproved provider.
6. **Duplicate Match Race**: Creating a second `/matches/{otherId}` for an already-matched job (`matchId != jobId` or job no longer `OPEN`).
7. **Review Forgery / Duplicate / Fractional Rating**: Creating `/reviews/randomId` (`reviewId != matchId`), submitting `rating: 4.5`, submitting as a suspended user, or reviewing another user's match.
8. **Suspended Account Mutations**: Creating jobs, deleting drafts, sending match chat messages, or posting reviews while `users/{uid}.accountStatus == 'SUSPENDED'`.
9. **Unverified Email Admin Spoof**: Accessing `/audit_logs/{id}` or `/promotions/{id}` with admin email but `email_verified: false`.
10. **Cross-User PII Read**: Reading `/users/{otherUid}/private/info` as a non-owner non-admin.
11. **ID Poisoning**: Writing `/jobs/{1.5KB-invalid-chars}` failing `isValidId()`.
12. **Terminal Job Tampering or Deletion**: Updating or deleting an `OPEN`, `MATCHED`, or `EXPIRED` job.
13. **Non-Participant Chat Injection**: Posting to `/matches/{matchId}/messages/{msgId}` when caller is neither `customerId` nor `providerId`.
14. **Client Timestamp Forgery**: Creating a document with a backdated `createdAt != request.time` or promo with `validTo <= validFrom`.
