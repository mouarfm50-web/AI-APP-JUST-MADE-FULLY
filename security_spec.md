# Craftsmen Marketplace — Firestore Security Specification (Phase 0)

## 1. Data Invariants
1. **Default Deny**: Every unmatched path is denied read and write access.
2. **Identity Integrity**: Users can only create or modify their own `/users/{userId}` document (`userId == request.auth.uid`), cannot self-escalate `role` to `ADMIN`, and cannot self-reactivate a `SUSPENDED` account.
3. **PII Isolation**: Sensitive user data (`email`, `phone`, `baseAddress`, KYC URLs) lives strictly in `/users/{userId}/private/{docId}` and is readable/writable ONLY by the owner or an authorized admin.
4. **Master Gate on Match Chat**: `/matches/{matchId}/messages/{messageId}` performs a parent `get()` on `/matches/{matchId}` to verify the caller is either `customerId` or `providerId`.
5. **Terminal State Locking**: Once a `/jobs/{jobId}` reaches `MATCHED` or `EXPIRED`, non-admin updates are strictly rejected.
6. **Immutability**: `/matches/{matchId}`, `/wallets/{userId}/ledgers/{entryId}`, and `/audit_logs/{logId}` are strictly append-only (no non-admin updates or deletes).
7. **Temporal Integrity**: All `createdAt` / `updatedAt` timestamps on write must equal `request.time`.
8. **Verified Identity**: All writes require `request.auth.token.email_verified == true`.

## 2. The Dirty Dozen Adversarial Payloads (Must Return PERMISSION_DENIED)
1. **Self-Admin Escalation**: Creating `/users/{uid}` with `{ "role": "ADMIN", ... }`.
2. **Shadow Field Injection**: Creating `/jobs/{id}` with an undocumented `"isVerified": true` ghost key.
3. **Spoofed Customer ID**: Creating `/jobs/{id}` where `customerId != request.auth.uid`.
4. **Unverified Email Admin Spoof**: Accessing `/audit_logs/{id}` with admin email but `email_verified: false`.
5. **Cross-User PII Read**: Reading `/users/{otherUid}/private/info` as a non-owner non-admin.
6. **ID Poisoning**: Writing `/jobs/{1.5KB-invalid-chars}` failing `isValidId()`.
7. **Terminal Job Tampering**: Updating a `MATCHED` job's `customerGrossFee` or `description`.
8. **Non-Participant Chat Injection**: Posting to `/matches/{matchId}/messages/{msgId}` when caller is neither `customerId` nor `providerId`.
9. **Ledger Mutation**: Updating or deleting an existing `/wallets/{uid}/ledgers/{entryId}` entry.
10. **Client Timestamp Forgery**: Creating a job with a backdated `createdAt != request.time`.
11. **Value Poisoning on Update**: Updating a `DRAFT` job's `status` to a 500-char string or boolean.
12. **Blanket Unscoped Query Scraping**: Listing `/matches` without filtering by `customerId` or `providerId` as a non-admin.
