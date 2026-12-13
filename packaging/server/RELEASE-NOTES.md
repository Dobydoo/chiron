# Chiron 0.1.0

First public release of Chiron, the self-hosted AI learning and workspace that runs on your own server, or your desktop. Bring your own AI provider key; your books, notes, calendar, and email stay on your machine.

## 🔧 Fixes in this rebuild

The 0.1.0 server and Docker packages were rebuilt with the fixes from the first days of public use. The app shows its build next to the version, for example Chiron 0.1.0 (a1b2c3d) in the footer and Settings > About, so rebuilds of the same version can be told apart. Server installs can update in place from Settings > About; the updater checks the app version and build, shows the version changelog and the fix-build changelog from commits, and backs up your data first. If the app does not come back within a minute after updating from the previous build, start it once with `~/chiron/tools/start.sh`; the restart fix is in this build.

- Library uploads show skeleton rows with a progress bar, percentage, and uploaded size out of the total; failed uploads can be retried.
- Book downloads run in the Library downloader, not inside the agent. The agent searches, starts the download, and reports a compact status; progress shows in the Library. If Gutendex is unreachable, downloads fall back to Project Gutenberg directly, then to a copy of the same title on Open Library / Internet Archive.
- Browser spellcheck no longer underlines every Indonesian word in the composer.
- Chat shows the progress panel and Thinking immediately when you send, your message shows Sending / Sent / Failed with retry, and agent narration appears live in the bubble, replaced by the next narration and finally by the clean answer. Earlier narration stays available as process notes in the progress panel.
- The EPUB reader validates the file before opening, shows download progress, times out with an error and retry instead of a blank white page, and follows the app theme.
- The reader follows the window size on maximize, restore, and resize, shows one or two pages by window width with the cover on the right of the spine, and turns pages with a paper fold that follows the first point you drag, with the mirrored text on the flap and the next page revealed underneath. Previous and next arrows sit below, flanking the progress indicator, and the left and right arrow keys turn pages while the reader window is active.

Build changelog (commits since the previous 0.1.0 build, be1ef2c):

- 58b8e22 Library: upload skeleton rows with progress
- a8088a2 Library: run book downloads in the Library downloader
- 6524187 Composer: disable browser spellcheck
- 0ccb865 Chat: keep agent narration in the progress panel, final answer only in the bubble
- 00a811c Chat: instant progress panel and send status
- d52de01 Chat: live narration in the bubble, replaced by the next segment
- 6cd3048 Library: Gutenberg download fallback when Gutendex is unreachable
- 476a1a8 Reader: EPUB loading validation, timeout, dark theme, side arrows
- f8eb116 Reader: EPUB follows window size, page-curl drag, arrow keys
- 74cdf36 Reader: one or two pages by window width
- c0635f6 Reader: arrow keys anywhere in active window, bottom nav, natural page fold
- b8f6de9 Desktop: offline replica for connect mode with two-way sync
- a3d0a26 Reader: Apple Books page curl with mirrored flap and reveal
- c666172 Updater: restart via detached start.sh after apply

Desktop installers attached to this release are from the previous build (268784f). Fixes after that build, including the desktop offline replica for connect mode, reach the desktop app with 0.1.1, so the desktop packages are not rebuilt for every server fix.

## 🖥️ Install (Linux server)

```bash
curl -fsSL https://usechiron.app/download/install.sh | bash
~/chiron/tools/start.sh
# open http://127.0.0.1:8001
```

- The installer downloads `chiron-0.1.0.tar.gz` and verifies its SHA256 checksum against `SHA256SUMS` before installing.
- It creates a Python virtual environment and installs the dependencies for you.
- Requirements: Python 3.11 or newer, and curl.

## 🐳 Docker

```bash
docker run -d --name chiron --restart unless-stopped \
  -p 8001:8001 -v chiron-data:/app/backend/data \
  ghcr.io/dobydoo/chiron:0.1.0
```

- Then open http://127.0.0.1:8001 and finish the setup wizard.
- Your data stays in the `chiron-data` volume, so updating the image never touches it.

## 💻 Desktop app

Installers for five platforms are attached to this release:

- **Debian / Ubuntu** — `.deb` package, install with your software center or `sudo apt install ./chiron-0.1.0-debian-ubuntu-amd64.deb`.
- **Fedora** — `.rpm` package, install with `sudo dnf install ./chiron-0.1.0-fedora-x86_64.rpm`.
- **Arch Linux** — `.pkg.tar.zst` package, install with `sudo pacman -U chiron-0.1.0-arch-x86_64.pkg.tar.zst`.
- **AppImage** — `chiron-0.1.0-appimage-x86_64.AppImage` for other Linux distributions; make it executable, then run it. It still needs WebKitGTK 4.1 and GTK 3 on the system.
- **Windows** — `chiron-0.1.0-windows-x64-setup.exe`, run it and follow the setup steps.

Good to know before you start:

- First launch asks one question: connect to your own Chiron server, or run everything locally on this machine.
- Local mode needs Python 3.11 or newer; the app creates its own virtual environment on first launch, which can take a few minutes. Client mode needs no Python.
- The Windows installer is not code signed yet, so SmartScreen may warn on first run; choose **More info**, then **Run anyway**.

## 🔐 First account

Auth is on by default in every version. The first account you create in the setup wizard becomes the admin, so finish the wizard before sharing the address with anyone. Connect your own AI provider during setup, or skip that step and add it later in Settings.

## Honest notes

- Chiron is BYOK: there is no bundled model quota, and your key is only ever sent to the provider you choose.
- Put a reverse proxy with HTTPS in front of a server install before exposing it to the internet.
- This is the first public release; expect rough edges and please report them in the repository issues.

## Checksums

SHA256 checksums for the server assets are in `SHA256SUMS`, and for the desktop installers in `SHA256SUMS-desktop.txt`, both attached to this release.

## License

Apache 2.0. See `backend/LICENSE` and `backend/NOTICE` in the package.
