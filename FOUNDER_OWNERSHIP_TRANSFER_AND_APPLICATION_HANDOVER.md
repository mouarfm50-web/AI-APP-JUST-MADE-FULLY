# Sanayee (`سوق الصنايعية`) — Founder Ownership Transfer & Application Handover Runbook

**Target Firebase / GCP Project:** `scenic-slate-d4cnq`  
**Named Firestore Database:** `ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0`  
**Repository:** `mouarfm50-web/AI-APP-JUST-MADE-FULLY`  

This runbook documents how to initialize authoritative Founder ownership on live infrastructure, safely hand over ownership of the live Sanayee platform to a new Founder/Owner without email-based privilege bypasses, and reconcile protected financial/reservation exceptions.

---

## 1. Security Model Summary

All permanent email-based Founder authorization bypasses have been removed across:
- **Backend adapters & auth middleware:** `src/backend/firestoreFounderOwnership.ts`, `src/backend/firestoreProfileReviewAdapter.ts`, `src/backend/firestoreAdminOperationsAdapter.ts`, `src/backend/firebaseAdminAuth.ts`, `src/backend/profileReviewAdmin.ts`
- **Client role resolution:** `src/lib/firebase.ts` (`resolveVerifiedAdminRole`)
- **Firestore Security Rules:** `firestore.rules` (`isAuthoritativeFounder()`, `isSuperAdmin()`)
- **Environment templates:** `.env.example`

Runtime `SUPER_ADMIN` / Founder authority is granted **solely** when:
1. `/platform_ownership/founder` exists with `status == 'ACTIVE'` and `ownerUid == actor.uid`, **AND**
2. `/admins/{actor.uid}` has `status == 'ACTIVE'` and `adminRole == 'SUPER_ADMIN'`, **AND**
3. `/users/{actor.uid}` (if present) has `accountStatus == 'ACTIVE'` and `actor.emailVerified == true`.

Once ownership is transferred, the outgoing Founder's `/admins/{fromUid}` record is atomically marked `REVOKED`, and any login using the previous Founder email immediately receives HTTP `403 FORBIDDEN_ADMIN_ACCESS`.

---

## 2. Pre-Bootstrap Deployment (Rules & Indexes)

Before running the one-time bootstrap on live Firebase infrastructure, deploy the updated security rules and composite indexes from a workstation with Firebase CLI access:

```bash
firebase use scenic-slate-d4cnq
firebase deploy --only firestore:rules,firestore:indexes
```

Verify in Firebase Console → Firestore (`ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0`):
- All **34 composite indexes** reach `READY` (`fieldOverrides` omitted for Firestore Enterprise Edition; exact-email backend lookup prioritizes `firebase-admin/auth` `getUserByEmail`).
- Updated `firestore.rules` includes `/platform_ownership/{docId}`, `/founder_transfers/{transferId}`, `/reservation_reconciliations/{jobId}`, `/reversal_shortfalls/{shortfallId}/recoveries/{recoveryId}`, `/account_deletion_requests/{requestId}`, and `/deletion_locks/{uid}` (with `allow write: if false;` on all backend-only ledger, reservation, deletion, and ownership collections).

---

## 3. One-Time Authoritative Founder Bootstrap

One-time bootstrap initializes `/platform_ownership/founder` and permanently locks itself once created (any second call returns `409 FOUNDER_ALREADY_INITIALIZED`, even if environment variables remain set).

### Step 3.1 — Configure Temporary Bootstrap Environment Variables

Set these variables on the full-app Cloud Run / server runtime (`ENABLE_FIRESTORE_PERSISTENCE=true`, `NODE_ENV=production`, `ADMIN_AUTH_MODE=firebase`):

```env
FOUNDER_BOOTSTRAP_ENABLED="true"
FOUNDER_BOOTSTRAP_SECRET="<GENERATE_HIGH_ENTROPY_32_BYTE_SECRET>"
FOUNDER_BOOTSTRAP_UID="<INITIAL_FOUNDER_FIREBASE_AUTH_UID>"
FOUNDER_BOOTSTRAP_EMAIL="<INITIAL_FOUNDER_VERIFIED_EMAIL>"
```

*(Never commit `FOUNDER_BOOTSTRAP_SECRET` or store it in frontend code; supply it via Cloud Run Secret Manager or temporary runtime env. **Fail-Closed Allowlist (P1-11):** at least one of `FOUNDER_BOOTSTRAP_UID` or `FOUNDER_BOOTSTRAP_EMAIL` is mandatory whenever `FOUNDER_BOOTSTRAP_ENABLED="true"`; otherwise bootstrap fails closed with `HTTP 500 FOUNDER_BOOTSTRAP_MISCONFIGURED`.)*

### Step 3.2 — Execute One-Time Bootstrap Call

Authenticate in Firebase Auth as the intended initial Founder (`emailVerified === true`, matching `FOUNDER_BOOTSTRAP_UID` and `FOUNDER_BOOTSTRAP_EMAIL`), obtain their Firebase ID token, and call:

```bash
curl -sS -X POST "${APP_BASE_URL}/api/admin/ownership/founder/bootstrap" \
  -H "Authorization: Bearer ${FOUNDER_FIREBASE_ID_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"bootstrapSecret":"<GENERATE_HIGH_ENTROPY_32_BYTE_SECRET>"}'
```

Expected response: `HTTP 201` with `ownership.ownerUid`, `ownership.bootstrapCompleted: true`, `ownership.version: 1`.
Atomically created in Firestore:
- `/platform_ownership/founder`
- `/admins/{uid}` (`adminRole: 'SUPER_ADMIN'`, `status: 'ACTIVE'`)
- `/admin_role_history/rolehist_founder_bootstrap`
- `/audit_logs/aud_founder_bootstrap`

### Step 3.3 — Lock & Clear Bootstrap Configuration Immediately

Immediately after verifying `GET /api/admin/ownership/founder` returns `initialized: true`, update server runtime configuration:

```env
FOUNDER_BOOTSTRAP_ENABLED="false"
FOUNDER_BOOTSTRAP_SECRET=""
FOUNDER_BOOTSTRAP_UID=""
FOUNDER_BOOTSTRAP_EMAIL=""
```

Delete the temporary secret version from Secret Manager if created solely for bootstrap.

---

## 4. Two-Step Founder Ownership Transfer Workflow

Ownership transfer requires explicit initiation by the **current active Founder** and explicit authenticated acceptance by the **nominated recipient**, protecting against typos, hijacked single calls, or dual-founder states.

### Pre-Conditions for the Nominee (`targetUid`)
1. `/users/{targetUid}` exists and has `accountStatus === 'ACTIVE'`.
2. Nominee has a verified email (`emailVerified === true` and non-empty `/users/{targetUid}/private/info.email`).
3. `targetUid !== currentFounderUid`.
4. No competing unexpired `PENDING` transfer exists in `/platform_ownership/founder.pendingTransferId`.

### Step 4.1 — Inspect Current Ownership Status & Nominee Pending Visibility

```bash
curl -sS "${APP_BASE_URL}/api/admin/ownership/founder" \
  -H "Authorization: Bearer ${CURRENT_FOUNDER_ID_TOKEN}"
```

*(Readable by active `SUPER_ADMIN` or `ADMIN`; denied `403` to `PROFILE_REVIEW_ADMIN` and revoked admins. Any signed-in email-verified nominee — even a non-admin customer or provider — automatically receives their incoming pending transfer via `GET /api/me/state` (`incomingFounderTransfer`) and `GET /api/admin/ownership/founder/pending`, and sees a global Accept/Decline banner in the app header.)*

### Step 4.2 — Current Founder Initiates Transfer

```bash
curl -sS -X POST "${APP_BASE_URL}/api/admin/ownership/founder/transfer/initiate" \
  -H "Authorization: Bearer ${CURRENT_FOUNDER_ID_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "targetUid": "<NOMINEE_FIREBASE_UID>",
    "reason": "Scheduled platform ownership handover",
    "idempotencyKey": "handover-2026-12-15-01",
    "expiresInHours": 48
  }'
```

Expected: `HTTP 201` returning `transfer.id` (e.g., `fxf_...`), `status: "PENDING"`, and `expiresAt` (1–168 hours TTL; default 48h). Re-sending with the exact same `idempotencyKey` and `targetUid` returns `HTTP 200` (`duplicate: true`).

### Step 4.3 — Nominated Recipient Accepts Transfer

The nominee signs in with their own Firebase Auth credentials and calls:

```bash
curl -sS -X POST "${APP_BASE_URL}/api/admin/ownership/founder/transfer/accept" \
  -H "Authorization: Bearer ${NOMINEE_FIREBASE_ID_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"transferId": "<TRANSFER_ID>"}'
```

Inside one atomic Firestore transaction (`acceptFounderTransfer`):
1. `/platform_ownership/founder` updates `ownerUid`, `ownerEmail`, `previousOwnerUid`, `transferCount += 1`, `version += 1`, `pendingTransferId: null`, `lastTransferredAt`.
2. `/admins/{previousOwnerUid}` updates to `status: 'REVOKED'`, `revokedBy: nomineeUid`.
3. `/admins/{nomineeUid}` updates to `adminRole: 'SUPER_ADMIN'`, `status: 'ACTIVE'`.
4. `/founder_transfers/{transferId}` updates to `status: 'COMPLETED'`.
5. Two append-only `/admin_role_history/*` entries and `/audit_logs/aud_fxacc_{transferId}` are written.

**Verification Check Immediately After Acceptance:**
- Calling any admin route with `${CURRENT_FOUNDER_ID_TOKEN}` (the outgoing Founder) MUST return `HTTP 403`.
- Calling `GET /api/admin/ownership/founder` with `${NOMINEE_FIREBASE_ID_TOKEN}` MUST return `HTTP 200` showing the new `ownerUid`.

### Step 4.4 — Cancelling or Declining a Pending Transfer

Before acceptance, **either** the current Founder or the nominated `toUid` may cancel/decline:

```bash
curl -sS -X POST "${APP_BASE_URL}/api/admin/ownership/founder/transfer/cancel" \
  -H "Authorization: Bearer ${FOUNDER_OR_NOMINEE_ID_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"transferId": "<TRANSFER_ID>", "reason": "Nominee changed"}'
```

This atomically sets `/founder_transfers/{transferId}` to `status: 'CANCELLED'` and clears `pendingTransferId: null` on `/platform_ownership/founder`.

---

## 5. Financial & Reservation Discrepancy Operations

### 5.1 Reversal Shortfall Recovery (`POST /api/admin/reversals/shortfalls/:paymentId/reconcile`)

When a Paymob post-settlement `REFUNDED` or `VOIDED` webhook triggers after the customer has spent part of their `availableBalance`, `firestorePaymobAdapter.ts` preserves active `reservedBalance` holds and records the deficit in `/reversal_shortfalls/{paymentId}` (`OPEN_SHORTFALL`).

Full Admins (`ADMIN` or `SUPER_ADMIN`) recover shortfalls partially or fully via:

```bash
curl -sS -X POST "${APP_BASE_URL}/api/admin/reversals/shortfalls/${PAYMENT_ID}/reconcile" \
  -H "Authorization: Bearer ${FULL_ADMIN_ID_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "recoveryAmountEgp": 50,
    "recoverySource": "WALLET_DEBIT",
    "idempotencyKey": "sf-rec-001",
    "note": "Recovered from customer subsequent top-up"
  }'
```

- `recoverySource`: `"WALLET_DEBIT"` (debits strictly from `availableBalance`, never invading `reservedBalance`, and appends a `TECHNICAL_REFUND` ledger entry) or `"EXTERNAL_SETTLEMENT"` (records confirmed bank/cash recovery without mutating wallet balances).
- Status automatically transitions `OPEN_SHORTFALL` → `PARTIALLY_RECOVERED` → `RECOVERED` (setting `closedAt` and `closedBy` only when `outstandingAmountEgp === 0`).
- Rejects `recoveryAmountEgp > outstandingAmountEgp` (`400 OVER_RECOVERY_FORBIDDEN`) and replays with conflicting payloads (`409 IDEMPOTENCY_KEY_CONFLICT`).

### 5.2 Strict Reservation Release Reconciliations (`/reservation_reconciliations/{jobId}`)

If `cancelJob`, `expireJob`, or `POST /api/admin/maintenance/run` detects missing reservation records, ownership/amount mismatches, non-finite balances, or `wallet.reservedBalance < expectedReleaseAmount`, it **never** truncates with `Math.min()` and **never** marks `job_reservations/{jobId}` as `RELEASED`. Instead:
- `job_reservations/{jobId}` transitions to `status: 'RECONCILIATION_REQUIRED'`.
- Expired `jobs/{jobId}` transition to `status: 'EXPIRED'` with `reservationReconciliationRequired: true` so providers cannot match expired work.
- `/reservation_reconciliations/{jobId}` (`status: 'OPEN'`) and `/audit_logs/aud_resvrec_{jobId}` capture exact pre-failure balances for finance ops inspection.

### 5.3 Sole Founder Account Deletion Protection (`SOLE_FOUNDER_TRANSFER_REQUIRED`)

- The active authoritative Founder (`ownerUid` in `/platform_ownership/founder` with `status == 'ACTIVE'`) **cannot** complete permanent account deletion while holding sole ownership.
- `FirestoreAccountDeletionService` enforces hard blocker `SOLE_FOUNDER_TRANSFER_REQUIRED` (`DELETION_BLOCKED`, zero PII scrubbing, zero Auth deletion) until Step 4 (`initiate` -> `accept`) completes and moves `ownerUid` to the incoming Founder.
- See `docs/ACCOUNT_DELETION_AND_DATA_RETENTION.md` for full 30-day grace, wallet forfeiture ledger, Storage cleanup, and 7-step scheduled maintenance details.

### 5.4 Dynamic Category Lifecycle & Global Match Fee Governance (`SUPER_ADMIN` Only)

- **Category Catalog CRUD (`/api/admin/categories`):** Only active `SUPER_ADMIN` (authoritative Founder) can create, update, soft-deactivate, reactivate, or hard-delete marketplace categories (`SERVICES`, `PRODUCTS_AND_GOODS`, `BOTH`). Referenced categories return `HTTP 409 CATEGORY_HAS_REFERENCES` with reference counts and can be safely deactivated/reactivated instead; 0-reference deletes acquire a short-lived `category_deletion_locks/{categoryId}` lock, execute a full paginated reference scan (failing closed `503` on scan error), and record the deleted ID in `platform_settings/category_tombstones` so seeded defaults never reappear.
- **Global Default Fees & Custom Exceptions (`/api/admin/settings`, `/api/admin/fees`):** Global Customer, Provider, and Commercial default Match Fees reside in `/platform_settings/global` (`defaultCustomerFeeEgp`, `defaultProviderFeeEgp`, `defaultCommercialFeeEgp`). Custom fee overrides can be individually deleted (`DELETE /api/admin/fees/:id`) or cleared in bulk (`POST /api/admin/fees/reset-exceptions`), while seeded default fee records are protected (`400 CANNOT_DELETE_DEFAULT_FEE`).

---

## 6. External Infrastructure & Account Handover Checklist

When transferring operational custody of the full Sanayee application to the incoming Founder/Owner, complete the following external cloud tasks (none are automated by application code):

1. **GitHub Repository Custody:** Commit verified local workspace changes to `mouarfm50-web/AI-APP-JUST-MADE-FULLY` and transfer/grant repository Admin rights to the incoming Owner.
2. **Firebase / GCP Project Ownership (`scenic-slate-d4cnq`):**
   - Add incoming Owner with `roles/owner` (or project Owner via Cloud Console / Billing) on `scenic-slate-d4cnq`.
   - Verify Firebase Auth providers & authorized domains match staging/production origins.
   - Confirm dedicated runtime service accounts (`sanayee-paymob-webhook@...` with `roles/datastore.user` + `roles/secretmanager.secretAccessor`; full-app backend SA with `roles/datastore.user`, `roles/firebaseauth.admin`, and `roles/storage.objectAdmin` for token revocation, account deletion, and verified Storage cleanup) — never rely on shared sandbox service accounts in staging/production.
   - Remove outgoing Founder's personal GCP IAM roles after incoming Owner verifies access.
3. **Paymob Egypt Merchant Account (`MID: 1226185` / Integration `5900404` & `6104343`):**
   - Transfer merchant portal credentials / team ownership and rotate `PAYMOB_SECRET_KEY`, `PAYMOB_PUBLIC_KEY`, and `PAYMOB_HMAC_SECRET` in Google Secret Manager if personnel access changed.
   - Re-deploy Cloud Run revision (`gcloud run deploy ...`) after secret rotation so active containers pick up latest Secret Manager versions.
4. **Application-Layer Ownership Transfer:**
   - Execute Section 4 (`initiate` → `accept`) so `/platform_ownership/founder` and `/admins/*` point exclusively to the incoming Owner's verified Firebase UID.
5. **Post-Handover Verification:**
   - Confirm `GET /healthz` and `GET /readyz` on webhook service return `HTTP 200`.
   - Confirm incoming Owner can access `/api/admin/ownership/founder` (`200`) and outgoing Founder is rejected (`403`).
   - Run a Sandbox Paymob top-up + full refund cycle and verify `/payment_transactions`, `/wallets`, `/wallets/*/ledgers`, `/reversal_shortfalls`, and `/audit_logs` in Firestore Console.
