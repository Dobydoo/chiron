<p align="center">
  <img src="docs/images/chiron-logo.png" alt="Chiron" width="120" />
</p>

<h1 align="center">Chiron</h1>

<p align="center">
  <strong>The AI Learning &amp; Workspace that runs on your server, or your desktop.</strong>
</p>

<p align="center">
  <a href="https://usechiron.app">🌐 usechiron.app</a> ·
  <a href="https://usechiron.app/download">⬇️ Download</a> ·
  <a href="https://github.com/Dobydoo/chiron/releases">📦 Releases</a> ·
  <a href="https://ko-fi.com/widodo">☕ Support on Ko-fi</a>
</p>

![Chiron in light and dark mode](docs/images/chiron-light-dark.jpg)

Chiron keeps your books, papers, notes, calendar and email in one
workspace, and its AI answers from your own collection. You run it on
your own machine. Your data never has to live on someone else's cloud.

## ✨ What is inside

- 📚 **Library** for books, papers and journals, with search, covers and a
  reader that your AI can actually read from.
- 🎯 **Tasks & Practice** with casual and professional practice, a study
  plan, scheduled review, and honest analysis of how you learn.
- 💬 **Chat** grounded in your own material, with tools for your calendar,
  notes, tasks, email and finding books.
- 🗂️ **Workspace basics** done properly: calendar, notes, email, gallery,
  reminders, light and dark themes.

## 🔑 Bring your own key

Chiron is BYOK. You connect the AI provider you already pay for, or a
local model, during setup. Your key stays in your own install and is
only ever sent to the provider you chose. There is no bundled model
quota and no middleman.

## 🚀 Ways to run it

- 🖥️ **Server, via curl.** One command on your Linux server or VPS
  (Python 3.11+ required), then a browser setup wizard:

  ```bash
  curl -fsSL https://usechiron.app/download/install.sh | bash
  ~/chiron/tools/start.sh
  ```

- 🐳 **Server, via Docker.** No Python setup on the host:

  ```bash
  docker run -d --name chiron --restart unless-stopped \
    -p 8001:8001 -v chiron-data:/app/backend/data \
    ghcr.io/dobydoo/chiron:0.1.0
  ```

  Either way, open http://127.0.0.1:8001 and finish the setup wizard.
  Auth is on by default; the first account you create becomes the
  admin. Put a reverse proxy with HTTPS in front of it before exposing
  it to the internet.

- 💻 **Desktop app.** A light native app for five platforms.
  Download the installer for your system from the
  [**Releases page**](https://github.com/Dobydoo/chiron/releases):

  | Platform | Package |
  | --- | --- |
  | 🐧 Debian / Ubuntu | `chiron-0.1.0-debian-ubuntu-amd64.deb` |
  | 🎩 Fedora | `chiron-0.1.0-fedora-x86_64.rpm` |
  | 🏹 Arch Linux | `chiron-0.1.0-arch-x86_64.pkg.tar.zst` |
  | 🐧 Other Linux | `chiron-0.1.0-appimage-x86_64.AppImage` |
  | 🪟 Windows | `chiron-0.1.0-windows-x64-setup.exe` |

  First launch asks one question: connect to your server, or run
  everything locally. From 0.1.1 the desktop installers bundle
  Python with everything it needs, so local mode runs without
  installing Python; the AppImage still needs WebKitGTK 4.1 and
  GTK 3 on the system. The
  Windows installer is not code signed yet, so SmartScreen may warn
  on first run; choose **More info**, then **Run anyway**, and verify
  the SHA256 checksum published with the release.

## 🛠️ Building from source

The source in this repository is open to read and build: `backend/`
holds the Python engine, `web/` the React interface, `desktop/` the
Tauri shell, and `tools/start.sh` starts a release install with auth
on and the first-run wizard waiting for its first admin.

## ☕ Support

Chiron is free to run. If it earns a place in your day, a donation on
[Ko-fi](https://ko-fi.com/widodo) helps development continue.

## 🔏 Code signing policy

Windows desktop installers, once released, will be code signed so
Windows can verify the publisher and that the installer was not
changed after the build.

Free code signing provided by SignPath.io, certificate by SignPath
Foundation.

- **Authors:** Widodo, the maintainer, writes and commits the code.
- **Reviewers:** Widodo reviews every change that goes into a release.
- **Approvers:** Widodo approves each release manually before it is
  signed and published. No release is signed automatically without
  that approval.
- Builds that are signed run in public CI from this repository, so
  anyone can verify what was built from which source.
- Team members use multi-factor authentication on GitHub and on
  SignPath.

## 📄 License

Apache License 2.0. See [backend/LICENSE](backend/LICENSE).
