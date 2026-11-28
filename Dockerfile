# DriveSend — one process, no build step.
FROM node:22-alpine

WORKDIR /app
COPY package.json ./
# sharp powers server-side share thumbnails; it is optional, so a failed install
# still leaves a working image.
RUN npm install --no-audit --no-fund || true

COPY src ./src
COPY web ./web

ENV PORT=8787 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    QUOTA_BYTES=16106127360

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:8787/health >/dev/null 2>&1 || exit 1

CMD ["node", "src/server.ts"]
