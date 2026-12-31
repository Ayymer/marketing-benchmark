# syntax=docker/dockerfile:1.7

# =============================================================================
# Stage 1: Workspace build (@perca/core, @perca/api, @perca/web)
# =============================================================================
FROM node:22-bookworm-slim AS builder

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && corepack prepare pnpm@10.34.10 --activate

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/core/package.json ./packages/core/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json

RUN pnpm install --frozen-lockfile \
  --filter @perca/core... \
  --filter @perca/api... \
  --filter @perca/web...

COPY packages/core ./packages/core
COPY apps/api ./apps/api
COPY apps/web ./apps/web

RUN pnpm --filter @perca/core run build \
  && pnpm --filter @perca/api run build \
  && pnpm --filter @perca/web run build

# =============================================================================
# Stage 2: Pruned production dependencies for @perca/core + @perca/api
# (includes native better-sqlite3 build for optional SQLite cutover CLI)
# =============================================================================
FROM node:22-bookworm-slim AS prod-deps

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && corepack prepare pnpm@10.34.10 --activate

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/core/package.json ./packages/core/package.json
COPY apps/api/package.json ./apps/api/package.json

RUN pnpm install --frozen-lockfile --prod \
  --filter @perca/core... \
  --filter @perca/api...

# =============================================================================
# Stage 3: Minimal non-root runtime image (Node 22 + ffmpeg + ca-certificates)
# Note (P1-Sec.4): /app (code + static SPA bundle) stays root-owned (read-only
# to UID 1000 `node`), while only /var/lib/perca/storage is writable by `node`.
# =============================================================================
FROM node:22-bookworm-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /var/lib/perca/storage \
  && chown -R node:node /var/lib/perca

WORKDIR /app

COPY --from=prod-deps --chown=root:root /app/package.json ./package.json
COPY --from=prod-deps --chown=root:root /app/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=prod-deps --chown=root:root /app/node_modules ./node_modules
COPY --from=prod-deps --chown=root:root /app/packages/core/package.json ./packages/core/package.json
COPY --from=prod-deps --chown=root:root /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=prod-deps --chown=root:root /app/apps/api/package.json ./apps/api/package.json
COPY --from=prod-deps --chown=root:root /app/apps/api/node_modules ./apps/api/node_modules

COPY --from=builder --chown=root:root /app/packages/core/dist ./packages/core/dist
COPY --from=builder --chown=root:root /app/packages/core/drizzle ./packages/core/drizzle
COPY --from=builder --chown=root:root /app/packages/core/presets ./packages/core/presets
COPY --from=builder --chown=root:root /app/apps/api/dist ./apps/api/dist
COPY --from=builder --chown=root:root /app/apps/web/dist ./apps/web/dist

RUN chmod -R a-w /app/apps/web/dist

ENV NODE_ENV=production \
  HOST=0.0.0.0 \
  PORT=3001 \
  DATA_DIR=/var/lib/perca \
  PERCA_STORAGE_DIR=/var/lib/perca/storage \
  PERCA_WEB_DIST_DIR=/app/apps/web/dist

USER node

EXPOSE 3001

CMD ["node", "apps/api/dist/index.js"]
