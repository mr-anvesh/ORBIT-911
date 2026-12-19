# syntax=docker/dockerfile:1.7

FROM node:22-alpine AS builder

ARG PNPM_VERSION=12.3.4
ARG VITE_API_BASE_URL=""
ARG VITE_WS_BASE_URL=""
ARG VITE_VAPI_PUBLIC_KEY=""
ARG VITE_VAPI_ASSISTANT_ID=""
ARG VITE_GOOGLE_MAPS_API_KEY=""
ARG VITE_GOOGLE_MAPS_MAP_ID="ORBIT_TACTICAL_MAP"

ENV VITE_API_BASE_URL=${VITE_API_BASE_URL}
ENV VITE_WS_BASE_URL=${VITE_WS_BASE_URL}
ENV VITE_VAPI_PUBLIC_KEY=${VITE_VAPI_PUBLIC_KEY}
ENV VITE_VAPI_ASSISTANT_ID=${VITE_VAPI_ASSISTANT_ID}
ENV VITE_GOOGLE_MAPS_API_KEY=${VITE_GOOGLE_MAPS_API_KEY}
ENV VITE_GOOGLE_MAPS_MAP_ID=${VITE_GOOGLE_MAPS_MAP_ID}

WORKDIR /app

RUN npm install -g "pnpm@${PNPM_VERSION}"

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY frontend/package.json ./frontend/package.json

RUN pnpm install --filter '@orbit/frontend...' --frozen-lockfile

COPY frontend/ ./frontend/

RUN pnpm --filter '@orbit/frontend' build

FROM nginxinc/nginx-unprivileged:1.27-alpine AS runtime

COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/frontend/dist /usr/share/nginx/html

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
