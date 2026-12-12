# Craftsmen Marketplace — Firestore Security Specification (Hardened v2)

## 1. Data Invariants
1. **Default Deny**: Every unmatched path is denied read and write access.
2. **Identity & KYC Integrity**: Users can only create or modify their own `/users/{userId}` document (`userId == request.auth.uid`), cannot self-escalate `role` to `ADMIN`, cannot self-reactivate a `SUSPENDED` account, cannot self-approve `kycStatus` on registration (must be `DRAFT` or `PENDING_REVIEW` if present), and cannot toggle `isAvailable` to `true` unless `existing().kycStatus == 'APPROVED'` and `existing().accountStatus == 'ACTIVE'`.
3. **Financial Ledger Authority (No Client Wallet Forgery)**: Ordinary users can ONLY read (`get`/`list`) their own `/wallets/{userId}` and `/wallets/{userId}/ledgers/{entryId}`. All writes to `/wallets` and `/wallets/*/ledgers` are restricted to verified admins (`isAdmin()`) or trusted server-side payment/settlement backends (Admin SDK). Wallet accounting invariant `bookBalance == reservedBalance + availableBalance` is enforced on every write.
4. **Admin-Controlled Promotional Credits**: `/promotions/{promoId}` is readable only by its `targetUserId` or an admin, and writable exclusively by verified admins (`isAdmin()`).
5. **PII Isolation**: Sensitive user data (`email`, `phone`, `baseAddress`, KYC URLs) lives strictly in `/users/{userId}/private/{docId}` and is readable/writable ONLY by the owner or an authorized admin.
6. **Master Gate on Match Chat**: `/matches/{matchId}/messages/{messageId}` performs a parent `get()` on `/matches/{matchId}` to verify the caller is either `customerId` or `providerId`.
7. **Atomic Match Integrity**: Creating `/matches/{matchId}` verifies the parent `/jobs/{jobId}` is currently `OPEN`, matches `customerId`, `customerGrossFee`, and `providerGrossFee`, enforces `coverage <= fee`, and requires `getAfter(.../jobs/{jobId}).data.status == 'MATCHED'` in the same atomic transaction/batch.
8. **Review Authenticity & Uniqueness**: Creating `/reviews/{reviewId}` requires `reviewId == incoming().matchId` (at most one review per match) and verifies via parent `get()` on `/matches/{matchId}` that `customerId == request.auth.uid` and `providerId == match.providerId`.
9. **Terminal State Locking**: Once a `/jobs/{jobId}` reaches `MATCHED` or `EXPIRED`, non-admin updates are strictly rejected.
10. **Immutability**: `/matches/{matchId}`, `/wallets/{userId}/ledgers/{entryId}`, and `/audit_logs/{logId}` are strictly append-only (no updates or deletes).
11. **Temporal & Verified Identity**: All writes require `request.auth.token.email_verified == true` and `createdAt` / `updatedAt == request.time`.

## 2. Adversarial Payloads Blocked (Must Return PERMISSION_DENIED)
1. **Self-Admin Escalation**: Creating `/users/{uid}` with `{ "role": "ADMIN", ... }`.
2. **Client Wallet Balance Forgery**: Non-admin writing `/wallets/{uid}` with inflated `availableBalance` or appending a fake `TOP_UP` entry to `/wallets/{uid}/ledgers/{id}`.
3. **Provider KYC Self-Approval**: Creating `/users/{uid}` with `{ "role": "PROVIDER", "kycStatus": "APPROVED", "isAvailable": true }`.
4. **Shadow Field Injection**: Creating `/jobs/{id}` or `/promotions/{id}` with an undocumented ghost key.
5. **Spoofed Match / Fee Tampering**: Creating `/matches/{id}` referencing a `DRAFT`/`EXPIRED` job, mismatched `customerId`/`customerFee`, or without atomically transitioning the job to `MATCHED`.
6. **Review Forgery / Duplicate Review**: Creating `/reviews/randomId` where `reviewId != matchId` or where caller is not the matched customer.
7. **Unverified Email Admin Spoof**: Accessing `/audit_logs/{id}` or `/promotions/{id}` with admin email but `email_verified: false`.
8. **Cross-User PII Read**: Reading `/users/{otherUid}/private/info` as a non-owner non-admin.
9. **ID Poisoning**: Writing `/jobs/{1.5KB-invalid-chars}` failing `isValidId()`.
10. **Terminal Job Tampering**: Updating a `MATCHED` job's `customerGrossFee` or `description`.
11. **Non-Participant Chat Injection**: Posting to `/matches/{matchId}/messages/{msgId}` when caller is neither `customerId` nor `providerId`.
12. **Client Timestamp Forgery**: Creating a document with a backdated `createdAt != request.time`.
