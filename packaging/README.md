# Chiron desktop packaging

Packaging for the Tauri 2 desktop shell in `desktop/`. This folder and
`.github/workflows/desktop.yml` only build and bundle the app; the
shell code itself (`desktop/src-tauri/src`, `desktop/ui`) is separate.

## What gets built

| Platform | Artifact | Built by |
| --- | --- | --- |
| Debian / Ubuntu | `.deb` | `ubuntu-22.04` runner, `cargo tauri build --bundles deb,rpm,appimage` |
| Fedora / RHEL | `.rpm` | same Linux job as the `.deb` |
| Other Linux | `.AppImage` | same Linux job, `packaging/build-appimage.sh` (appimagetool) |
| Windows | NSIS `-setup.exe` | `windows-latest` runner, `cargo tauri build --bundles nsis` |
| Arch | `.pkg.tar.zst` | `archlinux` container running `makepkg` on `packaging/arch/PKGBUILD` |

The workflow runs on manual dispatch (`workflow_dispatch`, artifacts
only) and on version tags without a `v` prefix, for example `0.1.0`.
On a tag, a final job with `permissions: contents: write` attaches all
installers plus `SHA256SUMS.txt` to the GitHub Release for that tag,
using the workflow `GITHUB_TOKEN`. It creates the release if it does
not exist yet and replaces same-named assets on a rerun (`--clobber`).

macOS is not covered here yet.

## Resource layout contract

Before every bundle build, CI builds the web interface
(`npm ci --prefix web --legacy-peer-deps`, then `npm run build`) and
runs `packaging/prepare-resources.sh`, which produces:

```
desktop/resources/
  backend/          copy of backend/
  web/dist/         copy of the built web/dist/
  python/           bundled Python interpreter with the backend
                    dependencies installed
```

The backend copy excludes `backend/data`, any `.venv` or `venv`,
`__pycache__`, `*.pyc`, `.env` files (`.env.example` is kept), and
`node_modules`. Everything else in `backend/` is copied verbatim, so
the installer is as large as the backend tree; pruning `backend/tests`
or `backend/web` out of the bundle is a backend-owner decision, not
something packaging does silently.

Python is bundled, since 0.1.1: `packaging/bundle-python.sh` (called
by prepare-resources) downloads a pinned standalone CPython, verifies
its sha256, and installs `backend/requirements/full.txt` into it at
build time. Linux uses python-build-standalone
(`install_only_stripped`, relocatable, `resources/python/bin/python3`);
Windows uses the python.org embeddable zip with site-packages enabled
in `python313._pth` and pip bootstrapped from a pinned wheel
(`resources/python/python.exe`). Full local mode and the client-mode
offline replica both start that interpreter directly: no Python on
the user's machine, no venv, no first-run download. The backend
itself is not pip-installed; the shell runs it from
`resources/backend` via `PYTHONPATH`. Downloads are cached in
`desktop/.cache-python/` (gitignored, cached by CI). Set
`CHIRON_SKIP_BUNDLED_PYTHON=1` for a quick local shell build without
it; the shell then falls back to creating a venv from a system
Python 3.11 to 3.14, which is a development path, not a release one.
Installers are correspondingly larger: the interpreter plus
dependencies is the bulk of every package.

The relative layout mirrors the repo (`backend/` next to `web/dist/`),
so backend code that locates the web build relative to itself keeps
working inside the bundle.

`desktop/resources/` is generated. It must be gitignored by the shell
(`desktop/.gitignore`), along with `desktop/src-tauri/target/`.

## What the shell must provide

Packaging assumes all of the following. The workflow fails early with
a named error when the first group is missing.

- `desktop/src-tauri/tauri.conf.json` with `productName: "Chiron"`,
  `identifier: "app.usechiron.desktop"`, and a `version` equal to the
  release tag (no `v`). The workflow checks all three on tag builds.
- `desktop/src-tauri/Cargo.toml` and a committed `Cargo.lock`
  (builds use `--locked`). The binary target must be named
  `chiron-desktop`; the Arch package installs
  `desktop/src-tauri/target/release/chiron-desktop` as
  `/usr/bin/chiron-desktop`, and `packaging/linux/chiron.desktop`
  runs `Exec=chiron-desktop`.
- `desktop/ui` as committed static files. The Arch build is a plain
  `cargo build`, which does not run Tauri's `beforeBuildCommand`, so
  the frontend must not need a build step to exist. For the same
  reason `beforeBuildCommand` must not delete or regenerate
  `desktop/resources/`; CI has already prepared it.
- Bundle icons listed in `tauri.conf.json` (the Arch package uses
  `docs/images/chiron-logo.png`, 512x512, as
  `/usr/share/icons/hicolor/512x512/apps/chiron.png`).
- If `desktop/package.json` exists, CI runs `npm ci` in `desktop/`
  (or `npm install` when there is no lockfile) before building.

The bundle section of `tauri.conf.json` needs the resource mapping
and the Linux runtime dependencies below. Paths are relative to
`desktop/src-tauri/`:

```json
{
  "bundle": {
    "active": true,
    "targets": ["deb", "rpm", "nsis"],
    "resources": {
      "../resources/backend": "resources/backend",
      "../resources/web/dist": "resources/web/dist",
      "../resources/python": "resources/python"
    },
    "linux": {
      "deb": {
        "depends": [
          "libwebkit2gtk-4.1-0",
          "libgtk-3-0",
          "libayatana-appindicator3-1",
          "librsvg2-2"
        ]
      },
      "rpm": {
        "depends": [
          "webkit2gtk4.1",
          "gtk3",
          "libappindicator-gtk3",
          "librsvg2"
        ]
      }
    },
    "windows": {
      "nsis": { "installMode": "currentUser" }
    }
  }
}
```

Notes on those dependencies:

- No package depends on a system Python anymore. The interpreter is
  bundled (above), so the `.deb`, `.rpm` and Arch package declare no
  `python3`/`python` dependency, and the NSIS installer needs no
  python.org install or `py` launcher.
- What remains is the webview stack: WebKitGTK 4.1, GTK 3,
  libayatana-appindicator and librsvg. The AppImage cannot declare
  dependencies, so it still needs WebKitGTK 4.1 and GTK 3 present on
  the system; the download copy says so. It is built by
  `packaging/build-appimage.sh` with appimagetool, not Tauri's
  linuxdeploy bundler: linuxdeploy scans every ELF file in the
  bundled Python and fails on hashed wheel libraries
  (`faiss_cpu.libs/libgfortran` needs `libquadmath-<hash>.so`). The
  manual AppImage bundles no system libraries and mirrors the Tauri
  layout (`usr/bin/chiron-desktop`,
  `usr/lib/Chiron/resources/...`) so resource resolution is the
  same. `appimage` is therefore not in `tauri.conf.json` targets.
- Arch: `packaging/arch/PKGBUILD` declares the same webview stack
  (`webkit2gtk-4.1`, `gtk3`, `librsvg`, `libappindicator-gtk3`).
  Building it needs network access, because bundle-python.sh
  downloads the pinned interpreter and pip installs the backend
  dependencies into it; `curl` is a makedepend for that.
- Windows: the NSIS installer is per-user (`currentUser`), so the
  bundled interpreter lands in a writable folder. SmartScreen still
  warns because the installer is unsigned (below).

At runtime the shell must resolve resources in this order:

1. Tauri `resource_dir()` containing `resources/backend/` and
   `resources/web/dist/` (`.deb`, `.rpm` and NSIS installs).
2. `/usr/lib/chiron/` containing `resources/backend/` and
   `resources/web/dist/` (the Arch package layout; same internal
   layout, different root).
3. `desktop/` in the checkout, containing `resources/backend/` and
   `resources/web/dist/` (development).

Writable state never goes into the resource tree, which is read-only
in `/usr/lib`. `CHIRON_HOME` data, settings and `backend.log` belong
in the per-user app data directory. The shell starts
`resources/python/bin/python3` (Windows: `resources/python/python.exe`)
with `PYTHONPATH` pointing at `resources/backend`,
`PYTHONDONTWRITEBYTECODE=1`, and `PYTHONUSERBASE` in the app-data
folder so optional one-click package installs from Settings land
somewhere writable. Only a development build without prepared
resources falls back to probing system interpreters and creating a
venv. Auth is enabled before first local launch the way
`tools/start.sh` does for server installs.

## Windows SmartScreen warning

The NSIS installer is not code-signed. Windows SmartScreen will warn
on first run ("Windows protected your PC"). Users need to choose
"More info", then "Run anyway". The release notes generated by the
workflow say this, and `SHA256SUMS.txt` lets users verify the download
matches what CI built. Removing the warning needs an Authenticode
certificate (or Azure Trusted Signing) wired into the Tauri Windows
bundle config; until then, expect the warning and do not promise
otherwise in download copy.

## Arch package by hand

```
cd packaging/arch
makepkg -si
```

The PKGBUILD downloads the GitHub archive for the `pkgver` tag. Its
`sha256sums` is `SKIP` for now because the checksum can only be
pinned once that tag exists, and CI builds from a local tarball of
the checkout placed next to the PKGBUILD (makepkg prefers the local
file over downloading). After tagging a release, pin the real
checksum and regenerate `.SRCINFO`:

```
makepkg --printsrcinfo > .SRCINFO
```

`.SRCINFO` in this repo is written to match the PKGBUILD by hand;
regenerate it with the command above whenever the PKGBUILD changes.
The package is not published to the AUR; the PKGBUILD lives in-repo
and CI builds the `.pkg.tar.zst` for each release. On a tag build, CI
rewrites `pkgver` to the tag for that run and warns if the committed
value differs.

`packaging/linux/chiron.desktop` is the desktop entry the Arch
package and the AppImage install as
`/usr/share/applications/Chiron.desktop`. The `.deb` and `.rpm`
get a Tauri-generated desktop entry from
`packaging/linux/chiron.desktop.template` under the same
`Chiron.desktop` name (Tauri names it after the product), so every
package carries the same desktop file name, `Exec=chiron-desktop`,
and icon name. Every Linux package also carries the AppStream
metainfo `packaging/linux/app.usechiron.desktop.metainfo.xml` at
`/usr/share/metainfo/` (inside the AppDir for the AppImage), whose
launchable points at `Chiron.desktop`, so GNOME Software, KDE
Discover, and other software centers can show the app details.
CI validates the metainfo and checks it landed inside the deb,
rpm, and Arch packages.

## Version bump checklist

Versions carry no `v` prefix anywhere.

1. `desktop/src-tauri/tauri.conf.json` `version`.
2. `desktop/src-tauri/Cargo.toml` package version (and `Cargo.lock`
   via a local build).
3. `packaging/arch/PKGBUILD` `pkgver` (reset `pkgrel` to 1), then
   regenerate `packaging/arch/.SRCINFO`.
4. Tag the release commit with the bare version, for example `0.1.0`.
   The same tag also triggers the Docker image workflow.

## Testing limits

CI is the build test: every push touching `desktop/`, `packaging/` or
the workflow builds all five packages, smoke-tests the bundled
interpreter importing the backend, and uploads the installers as
artifacts. What CI cannot prove, and what still needs a real machine
before a release is called verified:

- The NSIS installer on a clean Windows machine with no Python
  installed: install, first local-mode launch, wizard, SmartScreen
  flow.
- The `.deb` on a clean Debian/Ubuntu, the `.rpm` on a clean Fedora,
  and the Arch package with `pacman -U`, each with no Python
  installed, first local-mode launch included.
- The AppImage on a distribution other than the build runner, with
  WebKitGTK 4.1 and GTK 3 present.

Inspect bundle contents before tagging a release: `dpkg-deb -c` for
the `.deb`, `rpm -qlp` for the `.rpm`, `pacman -Qlp` for the Arch
package. Confirm each one contains `backend/`, `web/dist/` and
`python/` resources, and contains no `data/`, `.venv` or
`__pycache__`.
