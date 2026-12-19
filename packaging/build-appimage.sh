#!/usr/bin/env bash
# Build the AppImage by hand with appimagetool, instead of Tauri's
# linuxdeploy bundler.
#
# Why: linuxdeploy scans every ELF file in the AppDir and deploys
# its dependencies. With the bundled Python in resources/python that
# means hundreds of site-packages .so files, and it fails outright
# on hashed wheel libraries (faiss_cpu.libs/libgfortran needs
# libquadmath-<hash>.so, which linuxdeploy cannot resolve). The
# bundled interpreter is self-contained and must not be rewritten.
# This AppImage therefore bundles no system libraries at all: it
# needs WebKitGTK 4.1 and GTK 3 on the host, which the download
# copy already states.
#
# Layout mirrors the Tauri bundles so the shell finds its resources
# the same way (resource_dir() = usr/lib/Chiron next to usr/bin):
#
#   Chiron.AppDir/usr/bin/chiron-desktop
#   Chiron.AppDir/usr/lib/Chiron/resources/{backend,web/dist,python}
#
# Run after `cargo tauri build --bundles deb,rpm` (or any release
# build) and packaging/prepare-resources.sh. Output lands where the
# workflow's rename step expects it:
#   desktop/src-tauri/target/release/bundle/appimage/*.AppImage
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RESOURCES="$ROOT/desktop/resources"
BIN="${CHIRON_DESKTOP_BIN:-$ROOT/desktop/src-tauri/target/release/chiron-desktop}"
BUNDLE_DIR="$ROOT/desktop/src-tauri/target/release/bundle/appimage"
APPDIR="$BUNDLE_DIR/Chiron.AppDir"
CACHE="${CHIRON_TOOLS_CACHE:-$ROOT/desktop/.cache-tools}"

APPIMAGETOOL_VERSION="1.9.1"
APPIMAGETOOL_URL="https://github.com/AppImage/appimagetool/releases/download/${APPIMAGETOOL_VERSION}/appimagetool-x86_64.AppImage"
APPIMAGETOOL_SHA256="ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0"

VERSION="${CHIRON_VERSION:-$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$ROOT/desktop/src-tauri/tauri.conf.json" | head -n 1)}"
OUT="$BUNDLE_DIR/Chiron_${VERSION}_amd64.AppImage"

for required in "$BIN" "$RESOURCES/python/bin/python3" \
  "$RESOURCES/backend/pyproject.toml" "$RESOURCES/web/dist/index.html"; do
  if [ ! -e "$required" ]; then
    echo "error: missing $required; build the shell and run packaging/prepare-resources.sh first." >&2
    exit 1
  fi
done

mkdir -p "$CACHE"
TOOL="$CACHE/appimagetool-x86_64.AppImage"
if [ ! -f "$TOOL" ]; then
  echo "Downloading appimagetool $APPIMAGETOOL_VERSION"
  curl -fsSL --retry 3 -o "$TOOL.part" "$APPIMAGETOOL_URL"
  mv "$TOOL.part" "$TOOL"
fi
echo "$APPIMAGETOOL_SHA256  $TOOL" | sha256sum -c - >/dev/null
chmod +x "$TOOL"

rm -rf "$APPDIR"
mkdir -p \
  "$APPDIR/usr/bin" \
  "$APPDIR/usr/lib/Chiron/resources/web" \
  "$APPDIR/usr/share/applications" \
  "$APPDIR/usr/share/icons/hicolor/512x512/apps"

install -Dm755 "$BIN" "$APPDIR/usr/bin/chiron-desktop"
cp -a "$RESOURCES/backend" "$APPDIR/usr/lib/Chiron/resources/backend"
cp -a "$RESOURCES/python" "$APPDIR/usr/lib/Chiron/resources/python"
cp -a "$RESOURCES/web/dist" "$APPDIR/usr/lib/Chiron/resources/web/dist"
install -Dm644 "$ROOT/packaging/linux/chiron.desktop" \
  "$APPDIR/usr/share/applications/app.usechiron.desktop.desktop"
install -Dm644 "$ROOT/docs/images/chiron-logo.png" \
  "$APPDIR/usr/share/icons/hicolor/512x512/apps/chiron.png"
# AppStream metainfo inside the AppDir, same file the deb, rpm and
# Arch packages carry, so software centers and AppImage tools can
# show the app details.
install -Dm644 "$ROOT/packaging/linux/app.usechiron.desktop.metainfo.xml" \
  "$APPDIR/usr/share/metainfo/app.usechiron.desktop.metainfo.xml"
test -f "$APPDIR/usr/share/metainfo/app.usechiron.desktop.metainfo.xml"

# appimagetool wants the desktop file and icon at the AppDir root.
cp "$APPDIR/usr/share/applications/app.usechiron.desktop.desktop" \
  "$APPDIR/app.usechiron.desktop.desktop"
cp "$ROOT/docs/images/chiron-logo.png" "$APPDIR/chiron.png"

cat > "$APPDIR/AppRun" <<'APPRUN'
#!/bin/sh
# No library bundling: WebKitGTK 4.1 and GTK 3 come from the host.
# The bundled Python under usr/lib/Chiron/resources is
# self-contained; keep the host's Python variables out of it.
unset PYTHONHOME
APPDIR="$(dirname "$(readlink -f "$0")")"
exec "$APPDIR/usr/bin/chiron-desktop" "$@"
APPRUN
chmod +x "$APPDIR/AppRun"

find "$APPDIR" -name __pycache__ -type d -prune -exec rm -rf {} + 2>/dev/null || true

mkdir -p "$BUNDLE_DIR"
# --appimage-extract-and-run: CI runners have no FUSE.
ARCH=x86_64 "$TOOL" --appimage-extract-and-run "$APPDIR" "$OUT"
ls -lh "$OUT"
