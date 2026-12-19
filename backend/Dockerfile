# syntax=docker/dockerfile:1.7

FROM node:22-alpine AS builder

ARG SERVICE_PATH
ARG PNPM_VERSION=12.3.4

WORKDIR /app

# openssl: Prisma query engine; protobuf: protoc for @orbit/proto; python3/make/g++: native bcrypt
RUN apk add --no-cache openssl protobuf python3 make g++ \
  && npm install -g "pnpm@${PNPM_VERSION}"

# Copy workspace manifests first for deterministic dependency caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY frontend/package.json ./frontend/package.json
COPY backend/gateway/package.json ./backend/gateway/package.json
COPY backend/packages/auth-middleware/package.json ./backend/packages/auth-middleware/package.json
COPY backend/packages/contracts/package.json ./backend/packages/contracts/package.json
COPY backend/packages/db/package.json ./backend/packages/db/package.json
COPY backend/packages/messaging/package.json ./backend/packages/messaging/package.json
COPY backend/packages/observability/package.json ./backend/packages/observability/package.json
COPY backend/packages/proto/package.json ./backend/packages/proto/package.json
COPY backend/packages/redis/package.json ./backend/packages/redis/package.json
COPY backend/services/auth-service/package.json ./backend/services/auth-service/package.json
COPY backend/services/dispatch-service/package.json ./backend/services/dispatch-service/package.json
COPY backend/services/incident-service/package.json ./backend/services/incident-service/package.json
COPY backend/services/intake-service/package.json ./backend/services/intake-service/package.json
COPY backend/services/location-service/package.json ./backend/services/location-service/package.json
COPY backend/services/realtime-gateway/package.json ./backend/services/realtime-gateway/package.json
COPY backend/workers/enrichment-worker/package.json ./backend/workers/enrichment-worker/package.json
COPY backend/workers/escalation-worker/package.json ./backend/workers/escalation-worker/package.json
COPY backend/workers/location-sink-worker/package.json ./backend/workers/location-sink-worker/package.json
COPY backend/workers/notification-worker/package.json ./backend/workers/notification-worker/package.json
COPY backend/workers/outbox-relay/package.json ./backend/workers/outbox-relay/package.json
COPY backend/workers/telephony-worker/package.json ./backend/workers/telephony-worker/package.json

RUN pnpm install --frozen-lockfile

COPY backend/ ./backend/

RUN test -n "${SERVICE_PATH}" \
  && test -f "${SERVICE_PATH}/package.json" \
  && pnpm --filter './backend/packages/*' build \
  && pnpm --dir "${SERVICE_PATH}" build

FROM node:22-alpine AS runtime

ARG SERVICE_PATH

ENV NODE_ENV=production
ENV SERVICE_PATH=${SERVICE_PATH}

WORKDIR /app

RUN apk add --no-cache openssl tini

# Preserve pnpm workspace symlink layout and generated Prisma client artifacts
COPY --from=builder --chown=node:node /app/package.json /app/pnpm-workspace.yaml /app/.npmrc ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/backend/packages ./backend/packages
COPY --from=builder --chown=node:node /app/${SERVICE_PATH}/package.json ./${SERVICE_PATH}/package.json
COPY --from=builder --chown=node:node /app/${SERVICE_PATH}/dist ./${SERVICE_PATH}/dist
COPY --from=builder --chown=node:node /app/${SERVICE_PATH}/node_modules ./${SERVICE_PATH}/node_modules

USER node

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["sh", "-c", "exec node \"${SERVICE_PATH}/dist/server.js\""]
