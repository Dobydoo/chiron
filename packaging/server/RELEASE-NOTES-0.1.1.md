# Chiron 0.1.1

Draft release notes. At freeze, this replaces
`packaging/server/RELEASE-NOTES.md` before the dev tag is cut.

Chiron is the self-hosted AI learning and workspace that runs on your
own server, or your desktop. Bring your own AI provider key; your
books, notes, calendar, and email stay on your machine.

## What is new

- **Desktop installers bundle Python.** All five packages (Windows,
  Debian/Ubuntu, Fedora, Arch, AppImage) now ship a Python
  interpreter with everything Chiron needs already installed. Full
  local mode and the client-mode offline replica start right away,
  with no Python to install first and no first-run download. The
  installers are larger because of it. The AppImage still needs
  WebKitGTK 4.1 and GTK 3 on the system.
- **Sign in with ChatGPT.** Settings > Connection can connect your
  ChatGPT account through the official open-source sign-in path and
  use your plan's models. This needs a Plus or Pro plan; Free
  accounts are blocked by OpenAI at the consent screen and should
  keep using an API key. On a remote server the sign-in finishes by
  pasting the callback URL back into Chiron; the desktop app
  completes it directly. Claude stays API key only.
- **Optional open registration.** Admins can turn on a switch in
  Settings > Users that lets visitors create their own account from
  the login screen. It is off by default. New accounts are always
  regular users with their own workspace, never admins, and
  registration is rate limited.

## Desktop

Download the installer for your system from the release assets:

| Platform | Package |
| --- | --- |
| Debian / Ubuntu | `chiron-0.1.1-debian-ubuntu-amd64.deb` |
| Fedora | `chiron-0.1.1-fedora-x86_64.rpm` |
| Arch Linux | `chiron-0.1.1-arch-x86_64.pkg.tar.zst` |
| Other Linux | `chiron-0.1.1-appimage-x86_64.AppImage` |
| Windows | `chiron-0.1.1-windows-x64-setup.exe` |

First launch asks one question: connect to your server, or run
everything locally. The Windows installer is not code signed yet, so
SmartScreen may warn on first run; choose **More info**, then **Run
anyway**, and verify the SHA256 checksum published with the release.

## Server

```bash
curl -fsSL https://usechiron.app/download/install.sh | bash
~/chiron/tools/start.sh
# open http://127.0.0.1:8001
```

Server installs still need Python 3.11 or newer on the machine; the
installer creates a virtual environment and installs the
dependencies for you. Docker needs no Python on the host:

```bash
docker run -d --name chiron --restart unless-stopped \
  -p 8001:8001 -v chiron-data:/app/backend/data \
  ghcr.io/dobydoo/chiron:0.1.1
```

Existing installs can update in place from Settings > About; the
updater backs up your data first.
