# Production Full-Stack Cloud Run Image — Sanayee (سوق الصنايعية)
# Serves:
#   - Compiled Vite React SPA (`dist/`)
#   - Authoritative Job Marketplace API (`/api/jobs/*`)
#   - Profile Review, Governance & Founder Ownership API (`/api/admin/*`)
#   - Paymob Egypt Intention & Callback API (`/api/payments/paymob/*`)
#   - Health & Readiness Probes (`/healthz`, `/readyz`, `/api/health`)

FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY index.html vite.config.ts tsconfig.json firebase-applet-config.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim AS runtime

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
  && npm cache clean --force

COPY server.ts firebase-applet-config.json ./
COPY --from=builder /app/dist ./dist
COPY src/backend ./src/backend
COPY src/domain ./src/domain
COPY src/lib/shardedCounters.ts ./src/lib/shardedCounters.ts

ENV NODE_ENV=production
ENV PORT=8080
ENV WEBHOOK_ONLY_MODE=false
ENV ENABLE_FIRESTORE_PERSISTENCE=true
ENV ADMIN_AUTH_MODE=firebase
ENV PAYMOB_SANDBOX_MODE=true

USER node

EXPOSE 8080

CMD ["node", "server.ts"]
