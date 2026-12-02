# The calculation core is Rust (core/); Python serves the API and the page and calls it (app/core.py).
FROM rust:1.100.0-slim-bookworm AS core
WORKDIR /core
COPY core ./
RUN PYO3_NO_PYTHON=1 cargo build --release --locked -p diabetes-core-py

# The page (web/) built by Vite into dist/.
FROM node:22.23.5-bookworm-slim AS web
WORKDIR /web
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile
COPY vite.config.ts tsconfig.json ./
COPY scripts ./scripts
COPY web ./web
RUN pnpm build

FROM python:3.14-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    APP_HOST=0.0.0.0 APP_PORT=8765 APP_DB=/data/app.sqlite3
WORKDIR /srv/app
COPY --from=ghcr.io/astral-sh/uv:0.11.32 /uv /bin/uv
COPY pyproject.toml uv.lock ./
# The locked packages into /srv/app/.venv, with the image's Python (no download).
RUN UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=copy uv sync --locked --no-dev --no-cache
ENV PATH="/srv/app/.venv/bin:$PATH"
COPY app ./app
COPY --from=web /web/dist ./dist
COPY --from=core /core/target/release/libdiabetes_core.so ./app/diabetes_core.abi3.so
RUN groupadd --system app && useradd --system --gid app --home /srv/app app \
    && mkdir -p /data && chown app:app /data
USER app
EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8765/health', timeout=2)" || exit 1
CMD ["python", "-m", "app.server"]
