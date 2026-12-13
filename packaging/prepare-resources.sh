#!/usr/bin/env bash
# Prepare the files the Tauri bundle ships as resources.
#
# Layout produced (the contract desktop/src-tauri/tauri.conf.json and the
# shell code must match, see packaging/README.md):
#
#   desktop/resources/backend/    copy of backend/, minus runtime state
#   desktop/resources/web/dist/   copy of the built web/dist/
#
# No virtual environment is created or copied here. The desktop shell
# creates one per user on first local-mode launch and installs
# backend/requirements/full.txt into it, so installers stay free of
# platform-specific Python binaries.
#
# Run from anywhere; paths are resolved from this script's location.
# web/dist must already exist (CI builds it with `npm run build` in web/).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RESOURCES="$ROOT/desktop/resources"

if [ ! -f "$ROOT/web/dist/index.html" ]; then
  echo "error: web/dist/index.html not found." >&2
  echo "Build the web interface first:" >&2
  echo "  npm ci --prefix web --legacy-peer-deps" >&2
  echo "  npm run build --prefix web" >&2
  exit 1
fi

if [ ! -f "$ROOT/backend/pyproject.toml" ]; then
  echo "error: backend/pyproject.toml not found; run this from a full checkout." >&2
  exit 1
fi

rm -rf "$RESOURCES"
mkdir -p "$RESOURCES/backend" "$RESOURCES/web"

# Copy backend/ without runtime state or local secrets. tar is used
# instead of rsync so the same script runs on the Windows runner
# (Git Bash) and in the Arch container.
(
  cd "$ROOT/backend"
  tar \
    --exclude='./data' \
    --exclude='./.venv' \
    --exclude='./venv' \
    --exclude='./.git' \
    --exclude='./node_modules' \
    --exclude='./.pytest_cache' \
    --exclude='./.mypy_cache' \
    --exclude='./.ruff_cache' \
    --exclude='./.env' \
    --exclude='./.env.*' \
    --exclude='__pycache__' \
    --exclude='*/__pycache__' \
    --exclude='*.pyc' \
    --exclude='*.pyo' \
    -cf - .
) | (
  cd "$RESOURCES/backend"
  tar -xf -
)

# .env.example is a template, not a secret; the .env.* exclusion above
# dropped it, so put it back.
if [ -f "$ROOT/backend/.env.example" ]; then
  cp "$ROOT/backend/.env.example" "$RESOURCES/backend/.env.example"
fi

cp -R "$ROOT/web/dist" "$RESOURCES/web/dist"

# Fail loudly rather than shipping a bundle with state or a venv in it.
for forbidden in \
  "$RESOURCES/backend/data" \
  "$RESOURCES/backend/.venv" \
  "$RESOURCES/backend/venv" \
  "$RESOURCES/backend/.env"; do
  if [ -e "$forbidden" ]; then
    echo "error: $forbidden must not be bundled." >&2
    exit 1
  fi
done

if [ -n "$(find "$RESOURCES" -name __pycache__ -print -quit)" ]; then
  echo "error: __pycache__ found under $RESOURCES; it must not be bundled." >&2
  exit 1
fi

for required in \
  "$RESOURCES/backend/pyproject.toml" \
  "$RESOURCES/backend/requirements/full.txt" \
  "$RESOURCES/web/dist/index.html"; do
  if [ ! -f "$required" ]; then
    echo "error: expected bundled file is missing: $required" >&2
    exit 1
  fi
done

echo "Prepared desktop resources:"
du -sh "$RESOURCES/backend" "$RESOURCES/web/dist" 2>/dev/null || true
find "$RESOURCES" -type f | wc -l | xargs echo "files:"
