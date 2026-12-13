# Chiron desktop packaging

Packaging for the Tauri 2 desktop shell in `desktop/`. This folder and
`.github/workflows/desktop.yml` only build and bundle the app; the
shell code itself (`desktop/src-tauri/src`, `desktop/ui`) is separate.

## What gets built

| Platform | Artifact | Built by |
| --- | --- | --- |
| Debian / Ubuntu | `.deb` | `ubuntu-22.04` runner, `cargo tauri build --bundles deb,rpm` |
| Fedora / RHEL | `.rpm` | same Linux job as the `.deb` |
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
```

The backend copy excludes `backend/data`, any `.venv` or `venv`,
`__pycache__`, `*.pyc`, `.env` files (`.env.example` is kept), and
`node_modules`. Everything else in `backend/` is copied verbatim, so
the installer is as large as the backend tree; pruning `backend/tests`
or `backend/web` out of the bundle is a backend-owner decision, not
something packaging does silently.

No Python virtual environment is bundled, on purpose: a venv contains
platform-specific binaries and absolute paths. In local mode the shell
creates a venv per user on first launch and installs
`backend/requirements/full.txt` into it. Client mode (connecting to an
existing Chiron server) needs no Python at all.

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
      "../resources/web": "resources/web"
    },
    "linux": {
      "deb": {
        "depends": [
          "libwebkit2gtk-4.1-0",
          "libgtk-3-0",
          "libayatana-appindicator3-1",
          "librsvg2-2",
          "python3 (>= 3.11) | python3.11",
          "python3 (<< 3.15)",
          "python3-venv | python3.11-venv"
        ]
      },
      "rpm": {
        "depends": [
          "webkit2gtk4.1",
          "gtk3",
          "libappindicator-gtk3",
          "librsvg2",
          "python3 >= 3.11",
          "python3 < 3.15"
        ]
      }
    },
    "windows": {
      "webviewInstallMode": { "type": "downloadBootstrapper" }
    }
  }
}
```

Notes on those dependencies:

- Python bounds come from `backend/pyproject.toml`
  (`requires-python = ">=3.11,<3.15"`).
- Debian/Ubuntu: `python3` plus `python3-venv`, because the shell
  creates a venv on first local-mode launch and Debian splits
  `ensurepip` into the `-venv` package. The `python3.11` alternatives
  keep the `.deb` installable on Ubuntu 22.04, whose default `python3`
  is 3.10. The supported floor is otherwise Debian 12 / Ubuntu 24.04.
- Fedora: there is no `python3-venv` package; `venv` is part of the
  standard library in the `python3` package. Do not add
  `python3-venv` to the RPM dependencies or `dnf` will refuse the
  package. Verify on a clean Fedora install that `python3 -m venv`
  also bootstraps pip (that part comes from `python3-pip-wheel`); if
  it does not, add that package to the RPM list.
- Arch: `packaging/arch/PKGBUILD` already declares `webkit2gtk-4.1`,
  `gtk3`, `python>=3.11`, `python<3.15` and `python-pip` (for venv
  pip bootstrapping). Keep the three lists in sync when they change.
- Windows: the NSIS installer bundles no Python. Local mode needs
  Python 3.11 or newer installed from python.org (with the `py`
  launcher). `webviewInstallMode: downloadBootstrapper` makes the
  installer fetch the WebView2 runtime on machines that lack it.

At runtime the shell must resolve resources in this order:

1. Tauri `resource_dir()` containing `resources/backend/` and
   `resources/web/dist/` (`.deb`, `.rpm` and NSIS installs).
2. `/usr/lib/chiron/` containing `resources/backend/` and
   `resources/web/dist/` (the Arch package layout; same internal
   layout, different root).
3. `desktop/` in the checkout, containing `resources/backend/` and
   `resources/web/dist/` (development).

Writable state never goes into the resource tree, which is read-only
in `/usr/lib` or in the NSIS install directory. The venv, `CHIRON_HOME` data and
settings belong in the per-user app data directory. The shell should
probe interpreters in the order `python3.13`, `python3.12`,
`python3.11`, then `python3` (on Windows: `py -3.13`, `py -3.12`,
`py -3.11`, then `python`), reject anything outside 3.11 to 3.14,
and enable auth on first local launch the way `tools/start.sh` does
for server installs.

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
package installs as
`/usr/share/applications/app.usechiron.desktop.desktop` (named after
the Tauri identifier so Wayland window matching works). The `.deb`
and `.rpm` get a Tauri-generated desktop entry instead; keep
`Exec=chiron-desktop` and the icon name consistent between the two.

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

What was verified when this packaging was written: the workflow YAML
parses, `bash -n` passes on `packaging/prepare-resources.sh` and
`packaging/arch/PKGBUILD`, and the resource preparation plus the Arch
source-tarball step were exercised locally against this checkout.

What was not verified, because the desktop shell was not in the repo
yet and there is no Windows or Arch runner on the authoring machine:

- An end-to-end `cargo tauri build` for any bundle format.
- That Tauri's generated `.deb`/`.rpm` dependency lists do not
  duplicate the explicit ones above (harmless if they do, but check
  `dpkg-deb -f` and `rpm -qp --requires` on the first build).
- `makepkg` completing in the Arch container, and the resulting
  package installing with `pacman -U`.
- The NSIS installer on a clean Windows machine, including the
  WebView2 bootstrapper and the SmartScreen flow.
- First local-mode launch: venv creation, `pip install -r
  requirements/full.txt`, and the backend serving `web/dist` from the
  bundled layout, on each platform.

The first `workflow_dispatch` run after the shell merges is the real
test. Inspect bundle contents before tagging a release:
`dpkg-deb -c` for the `.deb`, `rpm -qlp` for the `.rpm`,
`pacman -Qlp` for the Arch package, and a clean-VM install for the
NSIS setup. Confirm each one contains `backend/` and `web/dist/`
resources, and contains no `data/`, `.venv` or `__pycache__`.
