# Production Full-Stack Cloud Run Image — Sanayee (سوق الصنايعية)
# Serves:
#   - Compiled Vite React SPA (`dist/`)
#   - Authoritative Job Marketplace API (`/api/jobs/*`)
#   - Profile Review, Governance & Founder Ownership API (`/api/admin/*`)
#   - Account State & Deletion Lifecycle API (`/api/me/*`, `/api/account/*`)
#   - Paymob Egypt Intention & Callback API (`/api/payments/paymob/*`)
#   - Health & Readiness Probes (`/healthz`, `/readyz`, `/api/health`)
# Uses Node.js 22 native TypeScript execution (`node server.ts`) with non-root user.
# Lockfile-aware installs support both repositories with package-lock.json (`npm ci`)
# and repositories without a committed npm lockfile (`npm install`).

FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then \
      npm ci --no-audit --no-fund; \
    else \
      npm install --no-audit --no-fund; \
    fi

COPY index.html vite.config.ts tsconfig.json firebase-applet-config.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim AS runtime

WORKDIR /app

COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then \
      npm ci --omit=dev --no-audit --no-fund; \
    else \
      npm install --omit=dev --no-audit --no-fund; \
    fi \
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

USER node

EXPOSE 8080

CMD ["node", "server.ts"]
