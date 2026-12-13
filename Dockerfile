# Chiron server image.
#
# Build:  docker build -t chiron:local .
# Run:    docker run -d --name chiron -p 8001:8001 \
#           -v chiron-data:/app/backend/data ghcr.io/dobydoo/chiron:0.1.0
#
# Then open http://127.0.0.1:8001 and finish the setup wizard.
# Auth is on by default; the first account created becomes the admin.

# Stage 1: build the web interface (static assets, platform independent).
FROM --platform=$BUILDPLATFORM node:24-slim AS frontend
WORKDIR /build/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --legacy-peer-deps --no-audit --no-fund
ARG CHIRON_BUILD_HASH=
ENV CHIRON_BUILD_HASH=$CHIRON_BUILD_HASH
COPY web/ ./
RUN npm run build

# Stage 2: Python dependencies into a venv.
FROM python:3.11-slim AS deps
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential libffi-dev libssl-dev pkg-config git \
    && rm -rf /var/lib/apt/lists/*
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
COPY backend/requirements/ /tmp/requirements/
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --upgrade pip \
    && pip install -r /tmp/requirements/full.txt

# Stage 3: runtime.
FROM python:3.11-slim AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONIOENCODING=utf-8 \
    PATH="/opt/venv/bin:$PATH" \
    CHIRON_HOME=/app/backend \
    CHIRON_HOST=0.0.0.0 \
    CHIRON_PORT=8001 \
    CHIRON_PYTHON=/opt/venv/bin/python \
    HOME=/home/chiron
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl bash git ffmpeg \
      libgl1 libglib2.0-0 libsm6 libxext6 libxrender1 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 1000 chiron \
    && useradd --system --uid 1000 --gid 1000 --create-home \
         --home-dir /home/chiron --shell /usr/sbin/nologin chiron
WORKDIR /app
COPY --from=deps /opt/venv /opt/venv
COPY backend/ ./backend/
COPY tools/start.sh ./tools/start.sh
COPY --from=frontend /build/web/dist ./web/dist
RUN rm -rf backend/data \
    && mkdir -p backend/data \
    && chown -R chiron:chiron /app/backend/data /home/chiron \
    && chmod +x tools/start.sh
USER chiron
VOLUME ["/app/backend/data"]
EXPOSE 8001
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8001/health/ready || exit 1
ENTRYPOINT ["/app/tools/start.sh"]
