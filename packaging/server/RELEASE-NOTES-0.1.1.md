# Chiron 0.1.1

Chiron is your own AI learning and workspace. It runs on your server
or your computer, your books, notes, calendar, and email stay with
you, and you bring your own AI account or key.

Here is everything new in this version, in plain words.

## New in 0.1.1

- **The desktop app just works.** The Windows and Linux installers
  now carry everything Chiron needs inside them. Install, open,
  choose how to connect, and you are in. No Python to install first,
  no extra downloads on first start. The installer file is bigger
  because of this. The AppImage still needs WebKitGTK 4.1 and GTK 3
  on the system.
- **Sign in with ChatGPT.** In Settings, under Connection, you can
  now connect your ChatGPT account with the official sign-in and use
  the models from your plan. This needs a ChatGPT Plus or Pro plan.
  Free accounts cannot use it, OpenAI blocks them at the sign-in
  screen, so Free users should keep using an API key. On the desktop
  app the sign-in finishes by itself; on a server you paste one link
  back into Chiron to finish. Claude still connects with an API key.
- **Let people create their own account, if you want.** The admin
  can turn on one switch in Settings, under Users, and visitors can
  then register from the login screen. It is off unless the admin
  turns it on. New accounts are always regular users with their own
  workspace, never admins, and sign-ups are limited so the door
  cannot be flooded.
- **The first screen matches the rest of Chiron.** The desktop
  Welcome screen now uses the same colors as the app and follows
  your device's light or dark theme, so opening the app no longer
  jumps from a dark screen into a light setup. The setup follows
  your device theme too.
- **Starting up shows it is working.** While Chiron starts on your
  computer, or connects and syncs your local copy, you now see a
  moving progress bar, a spinner, and how many seconds it has been.
  No more wondering whether it is stuck.
- **The reader follows your theme.** Switching between light and
  dark while reading now recolors the whole book right away,
  including the page that lifts when you turn it and the page
  underneath. Your reading position stays exactly where it was, and
  you do not need to reopen the book.
- **The app remembers how you connect.** Set the desktop app up once and it opens straight into your choice every time, no Welcome screen on every launch. Want to switch between running on this computer and connecting to your own Chiron server later? Change it in Settings inside Chiron, then reopen the app.
- **Updating from inside the app works, and shows it working.**
  The desktop app downloads the right installer for your computer
  with a live progress bar, how much has downloaded, the speed,
  and the time left, then installs it for real through your
  system's own installer, asking for your password the normal way
  when one is needed. It only says the update is done once the new
  version is actually installed, and then offers to restart the
  app for you. If anything fails along the way, the downloaded
  update is kept, so trying again does not download it again. It
  also clears out a leftover backend from an older version instead
  of quietly talking to it, which was the real cause of the
  permission error some people saw when pressing Update now.
- **Updates tell you which build you will get.** When a fix build
  is available, the Updates dialog now spells out the build you
  have and the build you will have after updating, so you can
  check the build at the bottom of the sidebar after reopening
  and know the update really landed.
- **Notes are nicer to write in.** A formatting bar for bold, italic, headings, quotes, code, and links, bullet, numbered, and task lists that indent properly with Tab and continue when you press Enter, and a preview that shows the finished note. Tick tasks off right in the preview. Your existing notes open exactly as before.
- **Software centers know Chiron now.** Every Linux installer
  carries the app details, name, description, icon, and screenshot,
  that GNOME Software, KDE Discover, and other software centers
  show on the app page. No more blank loading screen while the
  store digs through the installer to find out what Chiron is.
- **Finding books feels alive.** Book search now shows results as
  soon as each catalog answers, one batch at a time, instead of
  waiting for the slowest one. While it searches you see how many
  books it has found so far, up to 20 per search, and you can load
  more when you want. No more long loading bar with no sign of life.

- **Reading feels like a real book.** Page turns no longer flash
  old and new text over each other, and every page keeps the same
  margins instead of drifting with the book's own styling. A new
  text button in the reader lets you change font size, serif or
  sans, line spacing, page margins, and theme, and a full screen
  button makes reading on a phone or small window much nicer. Your
  choices are remembered and your place in the book stays put.
- **Finished downloads open with one click.** In the Downloads
  panel, the title of a book that has finished downloading now
  opens it straight in the reader. Books still downloading or
  processing stay plain until they are ready.
- **The desktop app shows its real name and icon.** In your dock,
  task switcher, and window title it now appears as Chiron Desktop
  with the Chiron logo, instead of a raw program name and a generic
  icon.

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
everything on this computer. The Windows installer is not code
signed yet, so SmartScreen may warn on first run; choose **More
info**, then **Run anyway**, and check the SHA256 checksum published
with the release.

## Server

```bash
curl -fsSL https://usechiron.app/download/install.sh | bash
~/chiron/tools/start.sh
# open http://127.0.0.1:8001
```

Server installs still need Python 3.11 or newer on the machine; the
installer sets up the rest for you. With Docker you need no Python
on the host:

```bash
docker run -d --name chiron --restart unless-stopped \
  -p 8001:8001 -v chiron-data:/app/backend/data \
  ghcr.io/dobydoo/chiron:0.1.1
```

Already running Chiron? Update in place from Settings, under About.
Your data is backed up first, automatically.
