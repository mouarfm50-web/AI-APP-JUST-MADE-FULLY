# Isolated Cloud Run Staging Deployment Guide — Paymob Egypt Sandbox Webhook

This guide deploys **only** the isolated `WEBHOOK_ONLY_MODE=true` Paymob webhook listener (`POST /api/payments/paymob/webhook` + `GET /healthz`) to Google Cloud Run while keeping the main AI Studio application private and keeping **Sandbox Mode** strictly enforced.

- **Firebase / GCP Project ID**: `scenic-slate-d4cnq`
- **Named Firestore Database ID**: `ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0`
- **Active Paymob Sandbox Integration**: `5900404` (`VPC` / Card)
- **Preserved Inactive Integration**: `6104343` (`UIG` / Mobile Wallet — `PAYMOB_WALLET_ENABLED=false`)

> **Important**: Never create or download static JSON service-account keys. Cloud Run authenticates to Firestore and Secret Manager automatically via Application Default Credentials (ADC) attached to the dedicated runtime service account below.

---

## Step 1 — Confirm Project Ownership & Blaze Billing

1. Open Google Cloud Console → **IAM & Admin → Settings** for project `scenic-slate-d4cnq` (or https://console.cloud.google.com/welcome).
2. Confirm that `scenic-slate-d4cnq` is a **user-owned standard Google Cloud project with Blaze (Pay-as-you-go) billing attached**.
   - If it is still an AI Studio Starter Tier (Google-hosted) project, use the **Upgrade** option in Google Cloud Console first (see https://docs.cloud.google.com/docs/starter-tier). IAM and Cloud Run deployment require a user-owned Blaze project.
3. Enable required APIs once:
   ```bash
   gcloud config set project scenic-slate-d4cnq
   gcloud services enable run.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com cloudbuild.googleapis.com firestore.googleapis.com
   ```

---

## Step 2 — Create Dedicated Least-Privilege Cloud Run Service Account

Create a dedicated service account strictly for the webhook listener (never grant `Owner` or `Editor`):

```bash
gcloud iam service-accounts create sanayee-paymob-webhook \
  --display-name="Sanayee Paymob Webhook Listener (Staging)"

# Grant Firestore read/write ONLY (for payment_transactions, wallets, wallets/*/ledgers)
gcloud projects add-iam-policy-binding scenic-slate-d4cnq \
  --member="serviceAccount:sanayee-paymob-webhook@scenic-slate-d4cnq.iam.gserviceaccount.com" \
  --role="roles/datastore.user"
```

*(Optional — only if you also want the AI Studio preview backend itself to write initial `PENDING` `payment_transactions` documents directly to Firestore via ADC: grant `roles/datastore.user` to `ais-sandbox@ais-europe-west2-a0d43b1ccc364.iam.gserviceaccount.com` on `scenic-slate-d4cnq`. Note that the AI Studio preview service account is shared across your AI Studio preview apps and covers all Firestore databases in the project, and can be revoked anytime in IAM.)*

---

## Step 3 — Store Paymob Sandbox Secrets in Google Secret Manager

Store the three **Sandbox/Test** credentials in Secret Manager and scope access to the dedicated service account only:

```bash
printf '%s' '<YOUR_PAYMOB_SANDBOX_SECRET_KEY>' | gcloud secrets create paymob-sandbox-secret-key --data-file=-
printf '%s' '<YOUR_PAYMOB_SANDBOX_PUBLIC_KEY>' | gcloud secrets create paymob-sandbox-public-key --data-file=-
printf '%s' '<YOUR_PAYMOB_SANDBOX_HMAC_SECRET>' | gcloud secrets create paymob-sandbox-hmac-secret --data-file=-

for SECRET in paymob-sandbox-secret-key paymob-sandbox-public-key paymob-sandbox-hmac-secret; do
  gcloud secrets add-iam-policy-binding "$SECRET" \
    --member="serviceAccount:sanayee-paymob-webhook@scenic-slate-d4cnq.iam.gserviceaccount.com" \
    --role="roles/secretmanager.secretAccessor"
done
```

---

## Step 4 — Deploy Firestore Composite Indexes

Deploy the 30 verified composite indexes in `firestore.indexes.json` (including `payment_transactions`, `ledgers`, `users`, `profile_reviews`, `profile_review_notes`, and `admin_role_history`):

```bash
firebase use scenic-slate-d4cnq
firebase deploy --only firestore:indexes
```

---

## Step 5 — Build & Deploy the Isolated Webhook-Only Cloud Run Service

Build using `Dockerfile.webhook` (which strips all frontend/UI files and sets `WEBHOOK_ONLY_MODE=true`):

```bash
REGION="europe-west2"
REPO="sanayee-webhook"
IMAGE="${REGION}-docker.pkg.dev/scenic-slate-d4cnq/${REPO}/paymob-webhook:staging-1"

gcloud artifacts repositories create "${REPO}" \
  --repository-format=docker \
  --location="${REGION}" \
  --description="Sanayee Paymob Webhook-Only Images" || true

gcloud builds submit \
  --tag "${IMAGE}" \
  --file Dockerfile.webhook .

gcloud run deploy sanayee-paymob-webhook-staging \
  --image "${IMAGE}" \
  --region "${REGION}" \
  --platform managed \
  --service-account "sanayee-paymob-webhook@scenic-slate-d4cnq.iam.gserviceaccount.com" \
  --allow-unauthenticated \
  --concurrency 40 \
  --timeout 30 \
  --min-instances 0 \
  --max-instances 5 \
  --set-env-vars "NODE_ENV=production,WEBHOOK_ONLY_MODE=true,PAYMOB_SANDBOX_MODE=true,PAYMOB_BASE_URL=https://accept.paymob.com,PAYMOB_CARD_INTEGRATION_ID=5900404,PAYMOB_CARD_ENABLED=true,PAYMOB_WALLET_INTEGRATION_ID=6104343,PAYMOB_WALLET_ENABLED=false,ENABLE_FIRESTORE_PERSISTENCE=true,FIRESTORE_PROJECT_ID=scenic-slate-d4cnq,FIRESTORE_DATABASE_ID=ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0" \
  --set-secrets "PAYMOB_SECRET_KEY=paymob-sandbox-secret-key:latest,PAYMOB_PUBLIC_KEY=paymob-sandbox-public-key:latest,PAYMOB_HMAC_SECRET=paymob-sandbox-hmac-secret:latest"
```

> `--allow-unauthenticated` is required **only** on this isolated webhook service so Paymob's servers can deliver HTTPS POST callbacks without Google login cookies. Every POST request still requires a valid Paymob HMAC-SHA512 signature, and every other route returns `HTTP 404`.

---

## Step 6 — Verify Route Isolation & Readiness Before Connecting Paymob

Replace `<WEBHOOK_SERVICE_URL>` with the HTTPS URL printed by `gcloud run deploy`:

```bash
# 1. Must return HTTP 200 with {"ok":true,"mode":"SANDBOX","persistence":"firestore"}
curl -i "${WEBHOOK_SERVICE_URL}/healthz"

# 2. Must return HTTP 404 (confirms UI & non-webhook routes are NOT exposed)
curl -i "${WEBHOOK_SERVICE_URL}/"
curl -i "${WEBHOOK_SERVICE_URL}/api/payments/paymob/config"

# 3. Must return HTTP 401 INVALID_WEBHOOK_SIGNATURE (confirms mandatory HMAC check)
curl -i -X POST "${WEBHOOK_SERVICE_URL}/api/payments/paymob/webhook?hmac=invalid" \
  -H "Content-Type: application/json" \
  -d '{"type":"TRANSACTION","obj":{"id":1}}'
```

---

## Step 7 — Connect Paymob Sandbox Integration `5900404` & Preview Backend

**Only after Step 6 passes**:

1. In **Paymob Dashboard** (`eg.dashboard.paymob.com`, **Test Mode**, `MID: 1226185`) → **Settings → Payment Integrations → `5900404` (`expert first test`)**:
   - Set **Transaction Processed Callback** to: `<WEBHOOK_SERVICE_URL>/api/payments/paymob/webhook`.
2. In **AI Studio → Settings → Secrets**:
   - Add `PAYMOB_WEBHOOK_URL=<WEBHOOK_SERVICE_URL>/api/payments/paymob/webhook`.
   - *(Optional, only if using a dedicated least-privilege service account with `roles/datastore.user` — never grant broad IAM roles to the shared AI Studio sandbox service account)*: Add `ENABLE_FIRESTORE_PERSISTENCE=true`.

---

## Step 8 — Hardening & Container Readiness Notes (2026-12-13)

The following container, runtime, and reliability defects were resolved before staging qualification:

1. **Docker Build Context Fix (`Dockerfile.webhook`)**:
   - Added `COPY src/lib/shardedCounters.ts ./src/lib/shardedCounters.ts` because `src/backend/firestorePaymobAdapter.ts` imports `runWithContentionRetry` from `../lib/shardedCounters.ts`. Without this line, Cloud Run startup failed immediately with `ERR_MODULE_NOT_FOUND`.
   - Removed the redundant `npm install --no-save firebase-admin@^13.0.0` layer that previously downgraded `firebase-admin` away from `package-lock.json` (`^13.8.0`).
2. **Express 4 Async Error Safety & Sanitization (`server.ts`)**:
   - Both `/api/payments/paymob/webhook` and `/healthz` in `createWebhookOnlyApp` use `asyncRoute` + `sanitizedJsonErrorHandler`.
   - Transient Firestore failures (`unavailable`, `deadline-exceeded`, `aborted`, `resource-exhausted`) return HTTP `503 SERVICE_UNAVAILABLE` with zero stack-trace leakage, allowing Paymob to retry safely while idempotency prevents duplicate credits.
3. **Upstream Timeout & Post-Settlement Reversal Audit (`src/backend/paymob.ts`, `src/backend/firestorePaymobAdapter.ts`)**:
   - Paymob Intention API calls enforce a 15-second `AbortController` timeout (`fetchTimeoutMs`), returning `504 PAYMOB_UPSTREAM_ERROR` rather than hanging Cloud Run workers.
   - If Paymob delivers a `REFUNDED` or `VOIDED` webhook for an already-credited payment, `settleWebhookTransactionAtomic` preserves `bookBalance === reservedBalance + availableBalance` (no silent un-audited negative debit) and atomically appends an immutable `audit_logs/aud_payrev_*` (`PAYMOB_POST_SETTLEMENT_REVERSAL`) record for financial ops reconciliation.
   - `saveTransaction` runs inside a contention-retried Firestore transaction and refuses to downgrade an already-`PAID`/credited transaction back to `PENDING`.
4. **Least-Privilege IAM Discipline**:
   - Provision a dedicated service account (`paymob-webhook-staging@scenic-slate-d4cnq.iam.gserviceaccount.com`) scoped strictly to `roles/datastore.user` and `roles/secretmanager.secretAccessor` (never grant elevated IAM permissions to the shared AI Studio sandbox service account).

