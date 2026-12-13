#!/usr/bin/env bash
# Chiron release start script.
#
# Auth is ON by default for release installs: a fresh install must show
# the first-run setup wizard, never an open workspace where everyone is
# admin. This script enables auth in the runtime settings before the
# backend starts (existing settings are preserved, only "enabled" is
# forced to true).
#
# Env:
#   CHIRON_HOME  runtime home (default: the backend/ folder)
#   CHIRON_HOST     bind host (default 127.0.0.1)
#   CHIRON_PORT     bind port (default 8001)
#   CHIRON_PYTHON   python interpreter (default: ../.venv/bin/python if
#                   present, else python3)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export CHIRON_HOME="${CHIRON_HOME:-$ROOT/backend}"
HOST="${CHIRON_HOST:-127.0.0.1}"
PORT="${CHIRON_PORT:-8001}"

if [ -n "${CHIRON_PYTHON:-}" ]; then
  PY="$CHIRON_PYTHON"
elif [ -x "$ROOT/.venv/bin/python" ]; then
  PY="$ROOT/.venv/bin/python"
else
  PY="python3"
fi

"$PY" - << 'PYEOF'
import json, os
from pathlib import Path
settings = Path(os.environ["CHIRON_HOME"]) / "data" / "user" / "settings"
settings.mkdir(parents=True, exist_ok=True)
auth_file = settings / "auth.json"
data = {}
if auth_file.exists():
    try:
        data = json.loads(auth_file.read_text())
    except Exception:
        data = {}
data.setdefault("version", 1)
data["enabled"] = True
data.setdefault("username", "")
data.setdefault("password_hash", "")
data.setdefault("token_expire_hours", 24)
data.setdefault("cookie_secure", False)
data.setdefault("private_login_hosts", [])
auth_file.write_text(json.dumps(data, indent=2) + "\n")
print(f"Chiron: auth enabled in {auth_file}")
PYEOF

cd "$ROOT/backend"
exec "$PY" -m chiron serve --host "$HOST" --port "$PORT"
