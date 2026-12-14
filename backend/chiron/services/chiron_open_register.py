"""Open registration switch (fork addition).

One admin decision per instance, stored in ``data/system/open-register.json``.
Default off: only an admin creates accounts. When on, any visitor may
register an ordinary (never admin) account from the sign-in screen.
"""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path

_lock = threading.Lock()


def _state_path() -> Path:
    override = os.environ.get("CHIRON_OPEN_REGISTER_STATE_FILE", "").strip()
    if override:
        return Path(override)
    from chiron.multi_user.paths import SYSTEM_ROOT

    return SYSTEM_ROOT / "open-register.json"


def open_register_enabled() -> bool:
    try:
        path = _state_path()
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return bool(data.get("enabled"))
    except Exception:
        pass
    return False


def set_open_register(enabled: bool) -> bool:
    with _lock:
        path = _state_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps({"enabled": bool(enabled)}, indent=2), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        tmp.replace(path)
    return bool(enabled)
