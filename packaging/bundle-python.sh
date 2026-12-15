#!/usr/bin/env bash
# Bundle a standalone Python interpreter plus the backend dependencies
# into desktop/resources/python/, so the desktop app runs full local
# mode (and the client-mode offline replica) without the user
# installing Python and without a first-run pip install.
#
#   Linux   python-build-standalone (astral-sh), install_only_stripped,
#           relocatable: resources/python/bin/python3
#   Windows python.org embeddable zip, with site-packages enabled in
#           python313._pth and pip bootstrapped from a pinned wheel:
#           resources/python/python.exe
#
# The backend itself is not pip-installed: the shell runs it from
# resources/backend via PYTHONPATH, the same layout as the repo.
# Downloads are pinned by version and sha256 and cached in
# desktop/.cache-python/ (override with CHIRON_PYTHON_CACHE), so CI
# can cache that folder between runs. Called by
# packaging/prepare-resources.sh; can also run on its own after it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RESOURCES="$ROOT/desktop/resources"
DEST="$RESOURCES/python"
CACHE="${CHIRON_PYTHON_CACHE:-$ROOT/desktop/.cache-python}"

# Pinned interpreters. Windows embeddable builds lag the Linux
# standalone builds by a patch release or two; both are 3.13 and the
# backend supports >=3.11,<3.15 (backend/pyproject.toml). Bump all
# four values together and re-verify the hashes from the downloads.
LINUX_PYTHON_VERSION="3.13.18"
LINUX_PBS_TAG="20261211"
LINUX_ARCHIVE="cpython-${LINUX_PYTHON_VERSION}+${LINUX_PBS_TAG}-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz"
LINUX_URL="https://github.com/astral-sh/python-build-standalone/releases/download/${LINUX_PBS_TAG}/${LINUX_ARCHIVE/+/%2B}"
LINUX_SHA256="611aa9224aa2888f72cb561e68938a16fd6fdfef92a2bbdaee439adf54b61dca"

WINDOWS_PYTHON_VERSION="3.13.17"
WINDOWS_ARCHIVE="python-${WINDOWS_PYTHON_VERSION}-embed-amd64.zip"
WINDOWS_URL="https://www.python.org/ftp/python/${WINDOWS_PYTHON_VERSION}/${WINDOWS_ARCHIVE}"
WINDOWS_SHA256="9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38"

# The embeddable zip ships no pip. Unpacking the pinned pip wheel
# into Lib/site-packages is enough for `python -m pip`.
PIP_WHEEL="pip-26.3.1-py3-none-any.whl"
PIP_URL="https://files.pythonhosted.org/packages/81/58/267b69da183283de67d6f1567dca30b7725f556a5a96451a096e426097e4/${PIP_WHEEL}"
PIP_SHA256="5a08f47025d7d2502ca1434017098ba9ad26ab253cbfde8065aa4accc0d22afb"

case "$(uname -s)" in
  Linux*) PLATFORM="linux" ;;
  MINGW*|MSYS*|CYGWIN*) PLATFORM="windows" ;;
  *)
    echo "error: bundled Python is only prepared for Linux and Windows, not $(uname -s)." >&2
    exit 1
    ;;
esac

mkdir -p "$CACHE" "$RESOURCES"

# download <url> <sha256> <filename>: fetch into the cache (or reuse
# it) and verify the hash either way, so a poisoned cache fails here
# instead of shipping.
download() {
  local url="$1" sha="$2" file="$3"
  if [ ! -f "$CACHE/$file" ]; then
    echo "Downloading $file"
    if ! curl -fsSL --retry 3 -o "$CACHE/$file.part" "$url"; then
      # Git Bash curl on the Windows runner fails against
      # python.org; PowerShell's downloader does not.
      if command -v powershell.exe >/dev/null 2>&1; then
        echo "curl failed; retrying with PowerShell"
        powershell.exe -NoProfile -Command \
          "Invoke-WebRequest -Uri '$url' -OutFile '$(cygpath -w "$CACHE/$file.part")'"
      else
        echo "error: downloading $url failed" >&2
        return 1
      fi
    fi
    mv "$CACHE/$file.part" "$CACHE/$file"
  fi
  echo "$sha  $CACHE/$file" | sha256sum -c - >/dev/null
  echo "Verified $file (sha256 ok)"
}

# extract_zip <archive> <destdir>: Git Bash has no unzip guarantee,
# so fall back to PowerShell on Windows.
extract_zip() {
  local archive="$1" dest="$2"
  mkdir -p "$dest"
  if command -v unzip >/dev/null 2>&1; then
    unzip -q -o "$archive" -d "$dest"
  else
    # Expand-Archive only accepts a .zip extension; the pip wheel
    # is a zip with a .whl name, so extract a renamed copy.
    local zip="$archive"
    if [ "${archive##*.}" != "zip" ]; then
      zip="$dest/.extract.zip"
      cp "$archive" "$zip"
    fi
    powershell.exe -NoProfile -Command \
      "Expand-Archive -Force -LiteralPath '$(cygpath -w "$zip")' -DestinationPath '$(cygpath -w "$dest")'"
    [ "$zip" = "$archive" ] || rm -f "$zip"
  fi
}

rm -rf "$DEST"
mkdir -p "$DEST"

if [ "$PLATFORM" = "linux" ]; then
  download "$LINUX_URL" "$LINUX_SHA256" "$LINUX_ARCHIVE"
  # The tarball has a single top-level python/ directory.
  tar -xzf "$CACHE/$LINUX_ARCHIVE" -C "$DEST" --strip-components=1
  PYBIN="$DEST/bin/python3"
else
  download "$WINDOWS_URL" "$WINDOWS_SHA256" "$WINDOWS_ARCHIVE"
  download "$PIP_URL" "$PIP_SHA256" "$PIP_WHEEL"
  extract_zip "$CACHE/$WINDOWS_ARCHIVE" "$DEST"
  # Enable site-packages in the embeddable interpreter. Without the
  # Lib\site-packages line and `import site`, pip-installed packages
  # are invisible to it.
  cat > "$DEST/python313._pth" <<'PTH'
python313.zip
.
Lib\site-packages

import site
PTH
  mkdir -p "$DEST/Lib/site-packages"
  extract_zip "$CACHE/$PIP_WHEEL" "$DEST/Lib/site-packages"
  PYBIN="$DEST/python.exe"
fi

"$PYBIN" --version
"$PYBIN" -m pip --version

# Install the same dependency set the first-run venv used to install.
# --no-cache-dir keeps the bundle free of the pip download cache.
"$PYBIN" -m pip install \
  --no-cache-dir \
  --disable-pip-version-check \
  --no-warn-script-location \
  -r "$ROOT/backend/requirements/full.txt"

# Prune what a shipped interpreter does not need: bytecode (the
# install tree may be read-only; the shell sets
# PYTHONDONTWRITEBYTECODE), headers, man pages and the stdlib test
# suite. pip stays: Settings offers one-click installs of optional
# parser engines into the user site-packages.
find "$DEST" -name __pycache__ -type d -prune -exec rm -rf {} + 2>/dev/null || true
find "$DEST" -name '*.pyc' -delete 2>/dev/null || true
if [ "$PLATFORM" = "linux" ]; then
  rm -rf \
    "$DEST/include" \
    "$DEST/share/man" \
    "$DEST/lib/python3.13/test" \
    "$DEST/lib/python3.13/idlelib" \
    "$DEST/lib/python3.13/turtledemo"
fi

# Register the backend package with the interpreter. The Windows
# embeddable build ignores PYTHONPATH entirely because python313._pth
# defines sys.path, so an environment variable cannot do this; a .pth
# file in site-packages with a path relative to site-packages works
# on both platforms and survives the install folder moving.
if [ "$PLATFORM" = "windows" ]; then
  # Lib/site-packages -> resources/backend
  printf '..\\..\\..\\backend\n' > "$DEST/Lib/site-packages/chiron-backend.pth"
else
  # lib/python3.13/site-packages -> resources/backend
  printf '../../../../backend\n' > "$DEST/lib/python3.13/site-packages/chiron-backend.pth"
fi

# Smoke test the exact way the shell will run it: no PYTHONPATH, no
# venv, no system Python involved.
PYTHONDONTWRITEBYTECODE=1 "$PYBIN" -c \
  "import sys, chiron, fastapi, uvicorn; print('bundled python ok:', sys.version.split()[0])"

echo "Bundled Python ($PLATFORM):"
du -sh "$DEST" 2>/dev/null || true
