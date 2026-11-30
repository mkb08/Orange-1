# syntax=docker/dockerfile:1
# NOTOUCH Syndicate — standalone, always-on backend image (Render / any container host).
#
# Why this exists: on Vercel the Deriv WebSocket and the War Room loop live in function memory and are
# frozen when the instance idles. This image runs `server.ts` as one long-lived Node process (JSON API,
# the War Room council loop, the Deriv WebSocket and the browser WebSocket feed) while Vercel keeps
# serving the React UI and proxies /api/* here. The trade ledger lives in Neon Postgres (DATABASE_URL).
#
# Runtime requirements: Node >= 22.18 (native TypeScript type-stripping).

ARG NODE_VERSION=22

# ----------------------------------------------------------------------------------------------
# 1. Build the React/Vite frontend
# ----------------------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
# Same pinned versions as CI and Vercel (npm ci fails loudly if the lockfile is out of sync).
RUN npm ci --legacy-peer-deps --no-audit --no-fund
COPY index.html vite.config.ts tsconfig.json ./
COPY public ./public
COPY src ./src
RUN npx vite build

# ----------------------------------------------------------------------------------------------
# 2. Production dependencies only (runtime deps: express, ws, dotenv, @google/genai, pg).
#    The embedded Postgres used for local development (@electric-sql/pglite) is a devDependency on
#    purpose: without DATABASE_URL the server must fail fast instead of trading on an ephemeral ledger.
# ----------------------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --legacy-peer-deps --no-audit --no-fund

# ----------------------------------------------------------------------------------------------
# 3. Runtime image
# ----------------------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
# DATABASE_URL (Neon Postgres) is injected by the host (see render.yaml). Ledger writes are batched
# in memory and committed on a cadence; SIGTERM triggers a final flush.
ENV NODE_ENV=production \
    PORT=8080
WORKDIR /app

# CA certificates for outbound TLS (Deriv OAuth/WS, LLM providers).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json .npmrc server.ts ./
COPY --chown=node:node server ./server
COPY --from=build --chown=node:node /app/dist ./dist

# Writable scratch directory for the unprivileged runtime user (embedded Postgres fallback for local docker runs).
RUN mkdir -p /app/data && chown node:node /app/data
USER node

EXPOSE 8080

# Used by plain Docker / Compose. Render probes healthCheckPath (/api/health) over HTTP itself.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "server.ts"]
