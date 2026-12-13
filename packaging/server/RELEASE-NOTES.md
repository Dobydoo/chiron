# Chiron 0.1.0

First public release of Chiron, the self-hosted AI learning and workspace that runs on your own server, or your desktop. Bring your own AI provider key; your books, notes, calendar, and email stay on your machine.

## 🔧 Fixes in this rebuild

The 0.1.0 packages were rebuilt with the fixes from the first day of public use. The app now shows its build next to the version, for example Chiron 0.1.0 (a1b2c3d) in the footer and Settings > About, so rebuilds of the same version can be told apart.

- The setup wizard is a wide landscape card on desktop with aligned fields and helper text; the first tour step points at Settings.
- Dialogs no longer overflow floating windows; they scroll inside and keep their buttons reachable.
- Chat progress follows the active step, Thinking sits below the progress bar with a capped auto-scrolling height, and panel scrollbars stay hidden without arrow buttons.
- Glass clarity and UI opacity now apply to the whole window body, not only the top bar.
- Stacked buttons keep their normal height instead of squashing.
- The Memory map is a 3D fact graph you can rotate, zoom, and search.
- An in-app updater checks the app version and build, shows the version changelog and the fix-build changelog from commits, and updates the server in place with a data backup first. The build version in the footer is clickable to check for updates, and Settings > About has a Check update button.
- The duplicate Conversations list under Reminder is gone; chat history lives in the Chat accordion.

Build changelog (commits since the previous 0.1.0 build, 268784f):

- a89d873 In-app updater with manual backup, compact code comments
- 4db123d Sidebar: drop duplicate conversations, clickable build version
- 13807ce Updater: fix-build changelog from commits

Desktop installers attached to this release are from the previous build (268784f). Fixes after that build reach the desktop app with 0.1.1, so the desktop packages are not rebuilt for every server fix.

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
