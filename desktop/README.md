# Chiron desktop

Rust + Tauri 2 shell. First run asks for a mode: client mode pairs with
your own Chiron server (address, username, password once) and runs the
bundled backend as an offline replica of your account in the app-data
folder; full local mode starts the same backend with its own data.
Client mode keeps library, notes, tasks, study plan, practice, and chat
history working when the server is down, queues changes locally, and
syncs both ways automatically when the server returns (conflicts keep
the newer copy and preserve the older one as a .conflict- copy; SQLite
databases merge row by row). Sync status shows in the sidebar; logging
out revokes the device sync token and wipes the local copy. Provider
API keys and email credentials never sync, so offline AI chat needs a
provider configured locally in the replica. Python is bundled in
every installer, with the backend dependencies already installed, so
neither mode needs Python on the machine and first start downloads
nothing. Backend output is logged to backend.log in the app-data
folder.

Builds for Debian (.deb), Fedora (.rpm), Arch (.pkg.tar.zst), AppImage,
and Windows (NSIS .exe, unsigned, so SmartScreen will warn) run in
GitHub Actions:
.github/workflows/desktop.yml. Version is written without a v prefix,
for example 0.1.0.
