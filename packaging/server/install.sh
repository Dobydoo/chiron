#!/usr/bin/env bash
# Chiron server installer.
# Usage: curl -fsSL https://usechiron.app/download/install.sh | bash
# Env overrides: CHIRON_DOWNLOAD_BASE, CHIRON_INSTALL_DIR, CHIRON_PORT
set -euo pipefail

VERSION="0.1.0"
BASE="${CHIRON_DOWNLOAD_BASE:-https://usechiron.app/download}"
INSTALL_DIR="${CHIRON_INSTALL_DIR:-$HOME/chiron}"
PORT="${CHIRON_PORT:-8001}"
TARBALL="chiron-${VERSION}.tar.gz"

command -v python3 >/dev/null || { echo "Python 3.11+ is required." >&2; exit 1; }
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' \
  || { echo "Python 3.11+ is required." >&2; exit 1; }
command -v curl >/dev/null || { echo "curl is required." >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "Downloading Chiron ${VERSION}..."
curl -fsSL "${BASE}/${TARBALL}" -o "${TMP}/${TARBALL}"
curl -fsSL "${BASE}/SHA256SUMS" -o "${TMP}/SHA256SUMS"
echo "Verifying checksum..."
(cd "$TMP" && grep " ${TARBALL}\$" SHA256SUMS | sha256sum -c -)

mkdir -p "$INSTALL_DIR"
tar xzf "${TMP}/${TARBALL}" -C "$TMP"
cp -a "${TMP}/chiron-${VERSION}/." "$INSTALL_DIR/"

echo "Creating virtual environment..."
python3 -m venv "$INSTALL_DIR/.venv"
"$INSTALL_DIR/.venv/bin/pip" install --upgrade pip -q
echo "Installing dependencies (this can take a few minutes)..."
"$INSTALL_DIR/.venv/bin/pip" install -r "$INSTALL_DIR/backend/requirements/full.txt" -q
"$INSTALL_DIR/.venv/bin/pip" install -e "$INSTALL_DIR/backend" --no-deps -q

cat <<EOF

Chiron ${VERSION} installed in ${INSTALL_DIR}

Start it with:
  CHIRON_PORT=${PORT} ${INSTALL_DIR}/tools/start.sh

Then open http://127.0.0.1:${PORT} and finish the setup wizard.
Auth is on by default; the first account you create becomes the admin.
EOF
