# Chiron desktop

Rust + Tauri 2 shell. First run asks for a mode: client mode connects to
your own Chiron server; full local mode starts the bundled Python backend
on 127.0.0.1 with data in your user app-data folder. Full local mode needs
Python 3.11 or newer on the machine; first start creates a virtual
environment and installs dependencies there.

Builds for Debian (.deb), Fedora (.rpm), Arch (.pkg.tar.zst), and Windows
(NSIS .exe, unsigned, so SmartScreen will warn) run in GitHub Actions:
.github/workflows/desktop.yml. Version is written without a v prefix,
for example 0.1.0.
