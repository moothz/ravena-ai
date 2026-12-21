# ─────────────────────────────────────────────────────────────
# ravena-ai Dockerfile
# Node.js bot — no Chromium, no Puppeteer
# ─────────────────────────────────────────────────────────────
# syntax=docker/dockerfile:1

# ── Etapa 1: instala node_modules. O toolchain e as libs -dev só existem aqui,
#    caso algum pacote nativo precise compilar (sem binário pré-compilado).
FROM node:22-slim AS deps

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    libcairo2-dev \
    libpango1.0-dev \
    libjpeg-dev \
    libgif-dev \
    librsvg2-dev

WORKDIR /app
COPY package.json package-lock.json ./
ARG YOUTUBE_DL_SKIP_DOWNLOAD=""
RUN --mount=type=cache,target=/root/.npm \
    YOUTUBE_DL_SKIP_DOWNLOAD="${YOUTUBE_DL_SKIP_DOWNLOAD}" \
    npm ci --omit=dev --include=optional \
    && (node -e "require('sharp')" || npm install --no-save --os=linux --cpu=x64 --libc=glibc sharp) \
    && node -e "require('sharp'); require('canvas'); require('better-sqlite3')"

# ── Etapa 2: imagem final só com o necessário em runtime
#    (canvas, sharp e better-sqlite3 trazem suas libs nativas dentro de node_modules)
FROM node:22-slim

# python3: yt-dlp (e helpers python chamados pela API de management)
# fontes: as mesmas que a imagem antiga recebia como dependência das libs -dev
#         (Arial → Nimbus Sans, Impact → D050000L, usadas pelo canvas)
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
    tzdata \
    ffmpeg \
    imagemagick \
    curl \
    ca-certificates \
    jq \
    python3 \
    fonts-dejavu-core \
    fonts-urw-base35 \
    fonts-droid-fallback \
    fonts-noto-mono

ENV TZ=America/Sao_Paulo
# YouTube passou a enviar headers >16KB (ex.: connection-allowlist-report-only ~13KB), causando HPE_HEADER_OVERFLOW na busca (!yt)
ENV NODE_OPTIONS="--max-http-header-size=65536"

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
RUN node -e "require('sharp'); require('canvas'); require('better-sqlite3')"

# Copy application source
COPY . .

# Persistent data directories (mapped as volumes in docker-compose)
RUN mkdir -p /app/data /app/public /app/downloads

EXPOSE 5000

# --require do bootstrap OpenTelemetry: no-op se OTEL_EXPORTER_OTLP_ENDPOINT não estiver definido (ver OBSERVABILITY.md)
CMD ["node", "--dns-result-order=ipv4first", "--max-http-header-size=65536", "--require", "./src/telemetry/otel.js", "index.js"]
