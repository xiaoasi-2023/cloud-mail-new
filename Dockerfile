FROM node:22-bookworm-slim AS build

ENV COREPACK_INTEGRITY_KEYS=0
WORKDIR /src

RUN corepack enable \
    && corepack prepare pnpm@11.8.0 --activate \
    && apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY mail-vue/package.json mail-vue/pnpm-lock.yaml mail-vue/pnpm-workspace.yaml ./mail-vue/
COPY mail-worker/package.json mail-worker/pnpm-lock.yaml mail-worker/pnpm-workspace.yaml ./mail-worker/

RUN pnpm --dir mail-vue install --frozen-lockfile \
    && pnpm --dir mail-worker install --frozen-lockfile

COPY mail-vue ./mail-vue
COPY mail-worker ./mail-worker

RUN pnpm --dir mail-vue run build \
    && pnpm --dir mail-worker run build:node


FROM node:22-bookworm-slim

LABEL org.opencontainers.image.title="Cloud Mail Self-Hosted" \
    org.opencontainers.image.description="Self-hosted Cloud Mail with SQLite and Email Routing relay" \
    org.opencontainers.image.source="https://github.com/xiaoasi-2023/cloud-mail-new"

ENV NODE_ENV=production \
    WORKER_ROOT=/app/mail-worker \
    DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=8787 \
    COREPACK_INTEGRITY_KEYS=0

WORKDIR /app/mail-worker

RUN corepack enable \
    && corepack prepare pnpm@11.8.0 --activate \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates gosu \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 cloudmail \
    && useradd --system --uid 10001 --gid cloudmail --no-create-home cloudmail \
    && mkdir -p /data

COPY mail-worker/package.json mail-worker/pnpm-lock.yaml mail-worker/pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile \
    && pnpm store prune

COPY --from=build /src/mail-worker/dist ./dist
COPY --from=build /src/mail-worker/dist-server ./dist-server
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
    && chown -R cloudmail:cloudmail /app/mail-worker /data

EXPOSE 8787
VOLUME ["/data"]

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist-server/node-entry.cjs"]
