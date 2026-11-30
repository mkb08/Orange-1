# syntax=docker/dockerfile:1
# NOTOUCH Syndicate — standalone, always-on server image (Cloud Run / any container host).
#
# Why this exists: on Vercel the Deriv WebSocket and the War Room loop live in function memory and are
# frozen when the instance idles. This image runs `server.ts` as one long-lived Node process
# (serves the Vite build, the JSON API and the real /ws WebSocket) so the session and the War Room stay up.
#
# Runtime requirements: Node >= 22.18 (native TypeScript type-stripping) and node:sqlite (>= 22.13).

ARG NODE_VERSION=22

# ----------------------------------------------------------------------------------------------
# 1. Build the React/Vite frontend
# ----------------------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /app
COPY package.json .npmrc ./
# No package-lock.json is committed (bun.lock is), so install exactly like Vercel does.
RUN npm install --legacy-peer-deps --no-audit --no-fund
COPY index.html vite.config.ts tsconfig.json ./
COPY public ./public
COPY src ./src
RUN npx vite build

# ----------------------------------------------------------------------------------------------
# 2. Production dependencies only (runtime deps: express, ws, dotenv, @google/genai)
# ----------------------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json .npmrc ./
RUN npm install --omit=dev --legacy-peer-deps --no-audit --no-fund

# ----------------------------------------------------------------------------------------------
# 3. Runtime image
# ----------------------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=8080 \
    # SQLite ledger directory. Mount a volume here (Cloud Run: --add-volume ... mount-path=/data and
    # set DATA_DIR=/data) to keep trade history across re-deploys. Left ephemeral otherwise.
    DATA_DIR=/app/data
WORKDIR /app

# CA certificates for outbound TLS (Deriv OAuth/WS, LLM providers).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json .npmrc server.ts ./
COPY --chown=node:node server ./server
COPY --from=build --chown=node:node /app/dist ./dist

# Writable ledger directory for the unprivileged runtime user (SQLite WAL needs directory write access).
RUN mkdir -p /app/data && chown node:node /app/data
USER node

EXPOSE 8080

# Used by plain Docker / Compose. Cloud Run ignores HEALTHCHECK (it probes $PORT with HTTP itself).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "server.ts"]
