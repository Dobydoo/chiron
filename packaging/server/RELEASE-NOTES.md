# Chiron 0.1.0

First public release of Chiron, the self-hosted AI learning and
workspace that runs on your own server, or your desktop. Bring your
own AI provider key; your books, notes, calendar, and email stay on
your machine.

## 🖥️ Install (Linux server)

```bash
curl -fsSL https://usechiron.app/download/install.sh | bash
~/chiron/tools/start.sh
# open http://127.0.0.1:8001
```

The installer downloads `chiron-0.1.0.tar.gz`, verifies its SHA256
checksum against `SHA256SUMS`, creates a Python virtual environment,
and installs dependencies. Python 3.11+ and curl are required.

## 🐳 Docker

```bash
docker run -d --name chiron --restart unless-stopped \
  -p 8001:8001 -v chiron-data:/app/backend/data \
  ghcr.io/dobydoo/chiron:0.1.0
```

## 💻 Desktop app

Installers for five platforms are attached to this release:
Debian/Ubuntu (`.deb`), Fedora (`.rpm`), Arch Linux
(`.pkg.tar.zst`), AppImage for other Linux distributions, and
Windows (NSIS installer). First launch asks whether to connect to
your server or run everything locally. Local mode needs Python 3.11
or newer. The Windows installer is not code signed yet, so
SmartScreen may warn on first run; choose **More info**, then
**Run anyway**.

Auth is on by default. The first account you create in the wizard
becomes the admin. Connect your own AI provider during setup, or skip
and add it later in Settings.

## Honest notes

- Chiron is BYOK: no bundled model quota, your key is only sent to the
  provider you choose.
- Put a reverse proxy with HTTPS in front of a server install before
  exposing it to the internet.

## Checksums

SHA256 checksums for the server assets are in `SHA256SUMS`, and for
the desktop installers in `SHA256SUMS-desktop.txt`, both attached to
this release.

## License

Apache 2.0. See `backend/LICENSE` and `backend/NOTICE` in the package.
