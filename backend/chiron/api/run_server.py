
"""
Uvicorn Server Startup Script
Uses Python API instead of command line to avoid Windows path parsing issues.
"""

import asyncio
import os
from pathlib import Path
import sys

from chiron.runtime.home import get_runtime_home


if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())

import uvicorn


os.environ["PYTHONUNBUFFERED"] = "1"
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(line_buffering=True, encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(line_buffering=True, encoding="utf-8", errors="replace")


def main() -> None:

    project_root = get_runtime_home()
    os.chdir(str(project_root))


    from chiron.logging import configure_logging
    from chiron.runtime.mode import RunMode, set_mode
    from chiron.services.config import (
        HTTP_KEEP_ALIVE_TIMEOUT,
        get_ws_max_size,
        load_system_settings,
    )
    from chiron.services.setup import get_backend_port

    set_mode(RunMode.SERVER)
    configure_logging()
    backend_port = get_backend_port(project_root)


    reload_excludes = [
        str(project_root / "venv"),
        str(project_root / ".venv"),
        str(project_root / "data"),
        str(project_root / "node_modules"),
        str(project_root / "web" / "node_modules"),
        str(project_root / "web" / ".next"),
        str(project_root / ".git"),
        str(project_root / "scripts"),
    ]

    # Filter out non-existent directories to avoid warnings
    reload_excludes = [d for d in reload_excludes if Path(d).exists()]


    dev_reload = os.environ.get("CHIRON_DEV_RELOAD", "").strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }
    backend_workers = max(1, int(load_system_settings().get("backend_workers") or 1))
    if dev_reload and backend_workers > 1:
        raise SystemExit(
            "Development reload and backend_workers > 1 are mutually exclusive. "
            "Set backend_workers=1 or disable CHIRON_DEV_RELOAD."
        )
    uvicorn.run(
        "chiron.api.main:app",
        host="0.0.0.0",
        port=backend_port,
        reload=dev_reload,
        workers=backend_workers,
        reload_excludes=reload_excludes if dev_reload else None,
        log_level="info",
        access_log=False,


        proxy_headers=False,
        ws_max_size=get_ws_max_size(),
        timeout_keep_alive=HTTP_KEEP_ALIVE_TIMEOUT,
        timeout_graceful_shutdown=1,
    )


if __name__ == "__main__":
    main()
