# Full Server Deployment, Founder Bootstrap & Paymob Sandbox Activation Guide

- **Firebase / GCP Project:** `scenic-slate-d4cnq`
- **Firestore Enterprise DB:** `ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0`
- **Region:** `europe-west2`
- **Founder Email:** `coolmou245@gmail.com`

---

## 1. Enable Cloud APIs & Create Least-Privilege Service Accounts

Run in Google Cloud Shell (`https://shell.cloud.google.com`):

```bash
gcloud config set project scenic-slate-d4cnq

gcloud services enable \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  cloudbuild.googleapis.com \
  firestore.googleapis.com

# 1) Full application backend service account
gcloud iam service-accounts create sanayee-app-backend \
  --display-name="Sanayee Full App Backend" || true

gcloud projects add-iam-policy-binding scenic-slate-d4cnq \
  --member="serviceAccount:sanayee-app-backend@scenic-slate-d4cnq.iam.gserviceaccount.com" \
  --role="roles/datastore.user"

gcloud projects add-iam-policy-binding scenic-slate-d4cnq \
  --member="serviceAccount:sanayee-app-backend@scenic-slate-d4cnq.iam.gserviceaccount.com" \
  --role="roles/firebaseauth.admin"

gcloud projects add-iam-policy-binding scenic-slate-d4cnq \
  --member="serviceAccount:sanayee-app-backend@scenic-slate-d4cnq.iam.gserviceaccount.com" \
  --role="roles/storage.objectAdmin"

gcloud iam service-accounts add-iam-policy-binding \
  "sanayee-app-backend@scenic-slate-d4cnq.iam.gserviceaccount.com" \
  --member="serviceAccount:sanayee-app-backend@scenic-slate-d4cnq.iam.gserviceaccount.com" \
  --role="roles/iam.serviceAccountTokenCreator"

# 2) Isolated Paymob webhook listener service account
gcloud iam service-accounts create sanayee-paymob-webhook \
  --display-name="Sanayee Paymob Webhook Listener" || true

gcloud projects add-iam-policy-binding scenic-slate-d4cnq \
  --member="serviceAccount:sanayee-paymob-webhook@scenic-slate-d4cnq.iam.gserviceaccount.com" \
  --role="roles/datastore.user"
```

---

## 2. Store Paymob Sandbox Credentials in Secret Manager

Get the 3 Sandbox keys from **Paymob Dashboard (`eg.dashboard.paymob.com` -> Test Mode -> Settings -> Account Info)**:

```bash
printf '%s' '<YOUR_PAYMOB_SANDBOX_SECRET_KEY>' | gcloud secrets create paymob-sandbox-secret-key --data-file=-
printf '%s' '<YOUR_PAYMOB_SANDBOX_PUBLIC_KEY>' | gcloud secrets create paymob-sandbox-public-key --data-file=-
printf '%s' '<YOUR_PAYMOB_SANDBOX_HMAC_SECRET>' | gcloud secrets create paymob-sandbox-hmac-secret --data-file=-

for SECRET in paymob-sandbox-secret-key paymob-sandbox-public-key paymob-sandbox-hmac-secret; do
  gcloud secrets add-iam-policy-binding "$SECRET" \
    --member="serviceAccount:sanayee-app-backend@scenic-slate-d4cnq.iam.gserviceaccount.com" \
    --role="roles/secretmanager.secretAccessor"
done

# Webhook listener receives ONLY PAYMOB_HMAC_SECRET (secret minimization)
gcloud secrets add-iam-policy-binding "paymob-sandbox-hmac-secret" \
  --member="serviceAccount:sanayee-paymob-webhook@scenic-slate-d4cnq.iam.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor"
```

---

## 3. Deploy Isolated Paymob Webhook Service (`Dockerfile.webhook`)

```bash
REGION="europe-west2"
gcloud artifacts repositories create sanayee-webhook \
  --repository-format=docker \
  --location="${REGION}" || true

gcloud builds submit \
  --config deploy/cloudbuild.webhook.yaml .

gcloud run deploy sanayee-paymob-webhook-staging \
  --image "${REGION}-docker.pkg.dev/scenic-slate-d4cnq/sanayee-webhook/paymob-webhook:staging-1" \
  --region "${REGION}" \
  --platform managed \
  --service-account "sanayee-paymob-webhook@scenic-slate-d4cnq.iam.gserviceaccount.com" \
  --allow-unauthenticated \
  --concurrency 40 \
  --timeout 30 \
  --min-instances 0 \
  --max-instances 5 \
  --set-env-vars "NODE_ENV=production,WEBHOOK_ONLY_MODE=true,WEBHOOK_STRICT_PERSISTENCE=true,PAYMOB_SANDBOX_MODE=true,PAYMOB_CARD_INTEGRATION_ID=5900404,PAYMOB_CARD_ENABLED=true,PAYMOB_WALLET_INTEGRATION_ID=6104343,PAYMOB_WALLET_ENABLED=false,ENABLE_FIRESTORE_PERSISTENCE=true,FIRESTORE_PROJECT_ID=scenic-slate-d4cnq,FIRESTORE_DATABASE_ID=ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0" \
  --set-secrets "PAYMOB_HMAC_SECRET=paymob-sandbox-hmac-secret:latest"
```

Verify readiness:

```bash
WEBHOOK_URL=$(gcloud run services describe sanayee-paymob-webhook-staging --region europe-west2 --format='value(status.url)')
curl -i "${WEBHOOK_URL}/readyz"
```

---

## 4. Deploy Full Sanayee Server (`Dockerfile`) with One-Time Founder Bootstrap Enabled

```bash
REGION="europe-west2"
WEBHOOK_URL=$(gcloud run services describe sanayee-paymob-webhook-staging --region "${REGION}" --format='value(status.url)')

gcloud artifacts repositories create sanayee-app \
  --repository-format=docker \
  --location="${REGION}" || true

gcloud builds submit \
  --tag "${REGION}-docker.pkg.dev/scenic-slate-d4cnq/sanayee-app/server:staging-1" .

gcloud run deploy sanayee-app-staging \
  --image "${REGION}-docker.pkg.dev/scenic-slate-d4cnq/sanayee-app/server:staging-1" \
  --region "${REGION}" \
  --platform managed \
  --service-account "sanayee-app-backend@scenic-slate-d4cnq.iam.gserviceaccount.com" \
  --allow-unauthenticated \
  --memory 1Gi \
  --concurrency 40 \
  --timeout 30 \
  --min-instances 0 \
  --max-instances 5 \
  --set-env-vars "NODE_ENV=production,WEBHOOK_ONLY_MODE=false,ADMIN_AUTH_MODE=firebase,FIREBASE_AUTH_CHECK_REVOKED=true,ENABLE_FIRESTORE_PERSISTENCE=true,FIRESTORE_PROJECT_ID=scenic-slate-d4cnq,FIRESTORE_DATABASE_ID=ai-studio-remixsanayeecraf-80c59a5b-b59d-4fbd-8780-44e112b992d0,PAYMOB_SANDBOX_MODE=true,PAYMOB_BASE_URL=https://accept.paymob.com,PAYMOB_CARD_INTEGRATION_ID=5900404,PAYMOB_CARD_ENABLED=true,PAYMOB_WALLET_INTEGRATION_ID=6104343,PAYMOB_WALLET_ENABLED=false,PAYMOB_WEBHOOK_URL=${WEBHOOK_URL}/api/payments/paymob/webhook,FOUNDER_BOOTSTRAP_ENABLED=true,FOUNDER_BOOTSTRAP_EMAIL=coolmou245@gmail.com" \
  --set-secrets "PAYMOB_SECRET_KEY=paymob-sandbox-secret-key:latest,PAYMOB_PUBLIC_KEY=paymob-sandbox-public-key:latest,PAYMOB_HMAC_SECRET=paymob-sandbox-hmac-secret:latest"
```

After deploy, get `APP_URL` and set it on `sanayee-app-staging` + authorize its domain in Firebase Auth:

```bash
APP_URL=$(gcloud run services describe sanayee-app-staging --region europe-west2 --format='value(status.url)')
gcloud run services update sanayee-app-staging --region europe-west2 --update-env-vars "APP_URL=${APP_URL}"
curl -i "${APP_URL}/readyz"
```

1. Add the hostname of `APP_URL` (without `https://`) under **Firebase Console -> Authentication -> Settings -> Authorized domains**.
2. Open `${APP_URL}`, sign in with Google (`coolmou245@gmail.com`), go to **Admin Console -> Review Admins**, and click **"تهيئة حساب المؤسس الآن"**.
3. Immediately lock bootstrap afterward:

```bash
gcloud run services update sanayee-app-staging --region europe-west2 \
  --update-env-vars "FOUNDER_BOOTSTRAP_ENABLED=false,FOUNDER_BOOTSTRAP_EMAIL="
```

---

## 5. Connect Paymob Dashboard (Sandbox Integration `5900404`)

In **Paymob Dashboard (`eg.dashboard.paymob.com`) -> Test Mode -> Developers / Payment Integrations -> `5900404`**:
- **Transaction Processed Callback (Webhook):** `${WEBHOOK_URL}/api/payments/paymob/webhook`
- **Transaction Response Callback (Redirect):** `${APP_URL}/api/payments/paymob/callback`

---

## 6. Configure Cloud Scheduler OIDC Maintenance Trigger (P1-10)

Automated expiration of elapsed open jobs, reservation release, and expiration of stale Temporary Free-Match Gift Credits runs via `POST ${APP_URL}/api/internal/maintenance/run` authenticated with Google Cloud Scheduler OIDC RS256 JWTs (reference manifest: `deploy/cloudscheduler-maintenance.yaml`):

1. Configure runtime env vars on the full-app Cloud Run service:
   - `MAINTENANCE_OIDC_AUDIENCE="${APP_URL}/api/internal/maintenance/run"`
   - `MAINTENANCE_OIDC_SERVICE_ACCOUNT_EMAIL="<SCHEDULER_SA_EMAIL>"`
2. Configure the Cloud Scheduler HTTP job (`*/5 * * * *`) using `--oidc-service-account-email` and `--oidc-token-audience="${APP_URL}/api/internal/maintenance/run"`.
3. If either env var is omitted, the endpoint fails closed (`503 MAINTENANCE_OIDC_MISCONFIGURED`).

