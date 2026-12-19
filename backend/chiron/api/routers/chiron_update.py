"""In-app updater: check GitHub releases, show changelogs, apply updates.

Compares the installed app version + build hash (sent by the frontend,
which has both injected at build time) with the latest stable GitHub
release of Dobydoo/chiron. The release tag is the app version; the tag's
commit is the build. Daily fixes are rebuilds of the running version, so
a same-version release with a different build hash is an update too.

Apply paths, admin only, explicit confirmation required:
- server: download the release tarball, verify SHA256 against the
  release SHA256SUMS, back up the data directory, snapshot the current
  code, copy the new code over (data and .venv untouched), install
  dependencies, then restart this process in place. Any failure before
  the restart restores the code snapshot and reports honestly.
- desktop: download the platform installer, verify it against
  SHA256SUMS-desktop.txt when present, and open it.
- docker: a container cannot replace itself, so the endpoint returns
  the pull/restart commands instead of pretending.

Manual data backup lives here too: an admin can create a tar.gz of the
data directory and download it; the last backup time is reported.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel

from chiron.api.routers.auth import TokenPayload, require_admin

router = APIRouter(prefix="/api/chiron/update", tags=["chiron"])

GITHUB_REPO = os.environ.get("CHIRON_UPDATE_REPO", "Dobydoo/chiron").strip()
API = f"https://api.github.com/repos/{GITHUB_REPO}"
HEADERS = {"Accept": "application/vnd.github+json",
           "User-Agent": "chiron-updater"}

_state: dict = {"running": False, "step": "", "progress": 0,
                "error": "", "error_code": "", "done": False, "mode": "",
                "downloaded": 0, "total": 0, "speed": 0, "eta": None,
                "cached": False, "restart_ready": False,
                "installer_opened": False, "started_at": None,
                "target_version": "", "target_build": ""}
_lock = threading.Lock()


def _root() -> Path:

    return Path(__file__).resolve().parents[4]


def _inside(child: Path, parent: Path) -> bool:
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except Exception:
        return False


def _appdata_home() -> Path:
    if platform.system() == "Windows":
        base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
        return Path(base) / "app.usechiron.desktop"
    if platform.system() == "Darwin":
        return Path.home() / "Library" / "Application Support" / "app.usechiron.desktop"
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "app.usechiron.desktop"


def _writable_home() -> Path:
    """First writable runtime home that is NOT the install/code tree.

    Layered on purpose: a stale backend, a missing env var, or a
    CHIRON_HOME accidentally pointing into the install tree must never
    send backups into a root-owned folder such as /usr/lib again.
    """
    candidates = []
    env_home = os.environ.get("CHIRON_HOME", "").strip()
    if env_home:
        candidates.append(Path(env_home))
    if _mode() == "server":
        candidates.append(_root() / "backend")
    candidates.append(_appdata_home())
    root = _root()
    for cand in candidates:
        # The install/code tree is off limits for desktop backups.
        # A server's own backend folder is its data home and stays
        # allowed, subject to the writable probe below.
        if _mode() != "server" and _inside(cand, root):
            continue
        try:
            cand.mkdir(parents=True, exist_ok=True)
            probe = cand / ".chiron-write-probe"
            probe.write_text("ok")
            probe.unlink()
            return cand
        except Exception:
            continue
    raise RuntimeError("no writable data folder")


def _data_dir() -> Path:
    env_home = os.environ.get("CHIRON_HOME", "").strip()
    if env_home and not _inside(Path(env_home), _root()):
        return Path(env_home) / "data"
    if _mode() == "desktop":
        return _appdata_home() / "data"
    return _root() / "backend" / "data"


def _backup_dir() -> Path:
    d = _writable_home() / "backups-updater"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _backup_dirs() -> list[Path]:
    dirs = [_backup_dir()]
    legacy = _root() / "backups-updater"
    if legacy not in dirs and legacy.is_dir():
        dirs.append(legacy)
    return dirs


def _cache_dir() -> Path:
    d = _writable_home() / "update-cache"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _pending_path() -> Path:
    return _writable_home() / "update-pending.json"


def _read_pending() -> dict | None:
    try:
        data = json.loads(_pending_path().read_text())
        return data if isinstance(data, dict) and data.get("build") else None
    except Exception:
        return None


def _write_pending(version: str, build: str, installer: Path) -> None:
    try:
        _pending_path().write_text(json.dumps(
            {"version": version, "build": build,
             "installer": installer.name}))
    except Exception:
        pass


def _clear_pending() -> None:
    try:
        _pending_path().unlink(missing_ok=True)
    except Exception:
        pass


def _prune_cache(keep: Path) -> None:
    """Keep only the newest cached installer; they are ~416 MB each."""
    try:
        for f in _cache_dir().iterdir():
            if f.is_file() and f.resolve() != keep.resolve():
                f.unlink(missing_ok=True)
    except Exception:
        pass


def _mode() -> str:
    if os.environ.get("CHIRON_DESKTOP") == "1" or \
            os.environ.get("CHIRON_MODE", "").strip().lower() == "desktop" or \
            "CHIRON_DESKTOP_REPLICA" in os.environ or \
            os.environ.get("APPIMAGE"):
        return "desktop"
    # No env at all (stale or hand-started backend): the install
    # location itself is a desktop sign. A packaged desktop backend
    # runs from a system install tree or the bundled interpreter,
    # and its data home is the per-user app-data folder.
    root = str(_root()).replace("\\", "/").lower()
    exe = str(Path(sys.executable)).replace("\\", "/").lower()
    home = os.environ.get("CHIRON_HOME", "").replace("\\", "/").lower()
    if "/usr/lib/chiron" in root or "/program files/" in root or \
            "resources/python" in exe or "app.usechiron.desktop" in home:
        return "desktop"
    if Path("/.dockerenv").exists() or os.environ.get("CHIRON_DOCKER") == "1":
        return "docker"
    return "server"


def _last_backup() -> dict | None:
    try:
        files = sorted(
            (f for d in _backup_dirs()
             for f in d.glob("chiron-data-*.tar.gz")),
            key=lambda p: p.stat().st_mtime, reverse=True)
    except Exception:
        return None
    if not files:
        return None
    f = files[0]
    return {"name": f.name, "size": f.stat().st_size,
            "at": datetime.fromtimestamp(
                f.stat().st_mtime, timezone.utc).isoformat()}


def _make_backup() -> dict:
    data = _data_dir()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    dest = _backup_dir() / f"chiron-data-{stamp}.tar.gz"
    with tarfile.open(dest, "w:gz") as tar:
        if data.exists():
            tar.add(data, arcname="data")
    return {"name": dest.name, "size": dest.stat().st_size,
            "at": datetime.fromtimestamp(
                dest.stat().st_mtime, timezone.utc).isoformat()}


def _ver_tuple(v: str) -> tuple:
    return tuple(int(x) for x in re.findall(r"\d+", v or "")[:3]) or (0,)


def _version_changelog(body: str) -> str:
    """Release notes without any rebuild section; builds use commits."""
    return re.sub(r"(?ms)^##[^\n]*[Rr]ebuild[^\n]*\n.*?(?=^## |\Z)",
                  "", body or "").strip()


def _commit_entry(c: dict) -> dict:
    msg = ((c.get("commit") or {}).get("message") or "").strip()
    return {"sha": (c.get("sha") or "")[:7],
            "title": msg.splitlines()[0] if msg else "",
            "url": c.get("html_url") or ""}


async def _build_commits(client: httpx.AsyncClient, current: str,
                         latest_sha: str) -> list[dict]:
    """Commits between the installed build and the latest build.

    Same or unknown installed build: the latest commit alone, as
    context. A failed lookup yields no list rather than invented text.
    """
    if not latest_sha:
        return []
    current = (current or "").strip().lower()
    try:
        if re.fullmatch(r"[0-9a-f]{7,40}", current) and \
                not latest_sha.startswith(current):
            r = await client.get(
                f"{API}/compare/{current}...{latest_sha}",
                headers=HEADERS)
            r.raise_for_status()
            commits = r.json().get("commits") or []
            return [_commit_entry(c) for c in reversed(commits[-100:])]
        r = await client.get(f"{API}/commits/{latest_sha}",
                             headers=HEADERS)
        r.raise_for_status()
        return [_commit_entry(r.json())]
    except Exception:
        return []


async def _latest(client: httpx.AsyncClient) -> dict:
    r = await client.get(f"{API}/releases?per_page=10", headers=HEADERS)
    r.raise_for_status()
    rel = next((x for x in r.json() if not x.get("prerelease")), None)
    if not rel:
        raise HTTPException(502, "No stable release found")
    tag = rel.get("tag_name") or ""
    build = ""
    build_sha = ""
    try:
        ref = await client.get(f"{API}/git/ref/tags/{tag}",
                               headers=HEADERS)
        ref.raise_for_status()
        obj = ref.json().get("object") or {}
        sha = obj.get("sha") or ""
        if obj.get("type") == "tag" and sha:
            ann = await client.get(f"{API}/git/tags/{sha}",
                                   headers=HEADERS)
            ann.raise_for_status()
            sha = (ann.json().get("object") or {}).get("sha") or sha
        build_sha = sha
        build = sha[:7]
    except Exception:
        pass
    return {
        "version": tag.lstrip("v"),
        "build": build,
        "build_sha": build_sha,
        "name": rel.get("name"),
        "published_at": rel.get("published_at"),
        "url": rel.get("html_url"),
        "changelog_version": _version_changelog(rel.get("body") or ""),
        "changelog_commits": [],
        "assets": [{"name": a.get("name"),
                    "url": a.get("browser_download_url"),
                    "size": a.get("size") or 0}
                   for a in rel.get("assets") or []],
    }


@router.get("/check")
async def check(version: str = "", build: str = "",
                _: TokenPayload = Depends(require_admin)):
    async with httpx.AsyncClient(timeout=20, follow_redirects=True, trust_env=False) as c:
        try:
            latest = await _latest(c)
            latest["changelog_commits"] = await _build_commits(
                c, build, latest.pop("build_sha", ""))
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(502, f"Update check failed: {e}")
    newer_version = _ver_tuple(latest["version"]) > _ver_tuple(version)
    newer_build = bool(latest["build"] and build
                       and latest["build"] != build
                       and not newer_version)
    # A pending marker from an earlier attempt: if the running build
    # is the pending one, the update landed and the marker clears.
    # If it is still the old build, the installer never finished and
    # the UI must say so instead of pretending the restart updated.
    pending = _read_pending()
    pending_not_installed = False
    if pending:
        if build and pending.get("build") == build:
            _clear_pending()
            pending = None
        elif newer_version or newer_build:
            pending_not_installed = True
    return {
        "pending_not_installed": pending_not_installed,
        "mode": _mode(),
        "current": {"version": version, "build": build},
        "latest": latest,
        "update_available": newer_version or newer_build,
        "update_kind": ("version" if newer_version
                        else "rebuild" if newer_build else None),
        "last_backup": _last_backup(),
        "state": dict(_state),
    }


@router.get("/status")
async def status(_: TokenPayload = Depends(require_admin)):
    return {"state": dict(_state), "last_backup": _last_backup(),
            "mode": _mode()}


@router.post("/backup")
async def backup(_: TokenPayload = Depends(require_admin)):
    try:
        info = await asyncio.to_thread(_make_backup)
    except Exception as e:
        _, message = _friendly_error(e)
        raise HTTPException(500, message)
    return {"ok": True, "backup": info,
            "download": f"/api/chiron/update/backup/{info['name']}"}


@router.get("/backup/{name}")
async def download_backup(name: str,
                          _: TokenPayload = Depends(require_admin)):
    if not re.fullmatch(r"chiron-data-[\d-]+\.tar\.gz", name):
        raise HTTPException(404, "Not found")
    path = next((d / name for d in _backup_dirs()
                 if (d / name).is_file()), None)
    if path is None:
        raise HTTPException(404, "Not found")
    return FileResponse(path, media_type="application/gzip",
                        filename=name)


class ApplyBody(BaseModel):
    confirm: bool = False
    version: str = ""
    build: str = ""


def _friendly_error(e: Exception) -> tuple[str, str]:
    """Plain-language (code, message); never raw errno or system paths."""
    if isinstance(e, PermissionError):
        return ("permission",
                "Chiron could not write where it needed to. "
                "Your data is unchanged; try installing the update "
                "manually from the download page.")
    if isinstance(e, httpx.HTTPError):
        return ("network",
                "The update could not be downloaded. Check the "
                "internet connection and try again.")
    msg = str(e)
    if "Checksum" in msg or "checksums" in msg:
        return ("checksum",
                "The downloaded update did not pass its safety check, "
                "so nothing was installed. Please try again.")
    if "cancelled" in msg:
        return ("cancelled",
                "The install was cancelled, so nothing changed. "
                "The downloaded update is kept, so trying again "
                "will not download it again.")
    if "installer failed" in msg:
        return ("install",
                "The system installer could not finish. The "
                "downloaded update is kept, so trying again will "
                "not download it again.")
    if "not found" in msg.lower() or "No macOS" in msg:
        return ("missing",
                "No installer for this computer was found in the "
                "latest release. Your data is unchanged.")
    return ("generic",
            "Something went wrong and the update was not installed. "
            "Your data is unchanged; please try again.")


def _set(step: str, progress: int, error: str = "",
         done: bool = False, error_code: str = "", **extra) -> None:
    with _lock:
        _state.update(step=step, progress=progress, error=error,
                      error_code=error_code,
                      done=done, running=not done and not error, **extra)


def _fail(e: Exception) -> None:
    code, message = _friendly_error(e)
    _set("failed", 100, error=message, done=True, error_code=code)


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _expected_sha(name: str, sums_text: str) -> str | None:
    for line in sums_text.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[-1].lstrip("*") == name:
            return parts[0].lower()
    return None


def _verify(path: Path, sums_text: str) -> None:
    expected = _expected_sha(path.name, sums_text)
    if expected is None:
        raise RuntimeError(f"{path.name} not listed in checksums")
    if _sha256(path) != expected:
        raise RuntimeError(f"Checksum mismatch for {path.name}")


def _download(url: str, dest: Path, total_hint: int = 0,
              progress_from: int = 15, progress_to: int = 70) -> None:
    """Stream to a .part file, reporting real bytes, speed and ETA.

    The old code set a fixed 35% for the whole 416 MB download, so
    the bar looked stuck for minutes. Progress now follows bytes.
    """
    part = dest.with_suffix(dest.suffix + ".part")
    downloaded = 0
    started = time.monotonic()
    last_report = 0.0
    with httpx.stream("GET", url, follow_redirects=True,
                      timeout=600, trust_env=False) as r:
        r.raise_for_status()
        total = int(r.headers.get("content-length") or 0) or total_hint
        with open(part, "wb") as fh:
            for chunk in r.iter_bytes(1 << 20):
                fh.write(chunk)
                downloaded += len(chunk)
                now = time.monotonic()
                if now - last_report < 0.5 and downloaded < total:
                    continue
                last_report = now
                elapsed = max(now - started, 0.001)
                speed = downloaded / elapsed
                eta = int((total - downloaded) / speed) \
                    if total and speed > 0 else None
                frac = downloaded / total if total else 0
                progress = int(progress_from
                               + frac * (progress_to - progress_from))
                _set("download", min(progress, progress_to),
                     downloaded=downloaded, total=total,
                     speed=int(speed), eta=eta)
    part.replace(dest)


def _asset(latest: dict, name: str) -> dict:
    a = next((x for x in latest["assets"] if x["name"] == name), None)
    if not a:
        raise RuntimeError(f"Release asset {name} not found")
    return a


def _desktop_asset_name(version: str) -> str:
    system = platform.system().lower()
    if system == "windows":
        return f"chiron-{version}-windows-x64-setup.exe"
    if system == "darwin":
        raise RuntimeError("No macOS installer is published yet")
    # Match the package family of the running distro so a Fedora rpm
    # install updates with the rpm, not a stray AppImage.
    try:
        os_release = Path("/etc/os-release").read_text().lower()
    except Exception:
        os_release = ""
    if any(k in os_release for k in ("fedora", "rhel", "centos", "suse")):
        return f"chiron-{version}-fedora-x86_64.rpm"
    if any(k in os_release for k in ("debian", "ubuntu", "mint")):
        return f"chiron-{version}-debian-ubuntu-amd64.deb"
    if "arch" in os_release:
        return f"chiron-{version}-arch-x86_64.pkg.tar.zst"
    return f"chiron-{version}-appimage-x86_64.AppImage"


def _install_desktop(dest: Path) -> bool:
    """Install the downloaded package for real; True when installed.

    The old flow only xdg-opened the rpm and declared success, so a
    restart before GNOME Software finished came back on the old
    build. Now the system package manager installs it, with the
    user's own polkit password prompt where one is needed. Returns
    False only when no install path exists and the installer was
    merely opened for the user to finish by hand.
    """
    system = platform.system()
    if system == "Windows":
        # NSIS current-user installer, silent, waited on.
        result = subprocess.run([str(dest), "/S"], timeout=1800)
        if result.returncode != 0:
            raise RuntimeError("installer failed")
        return True
    if system == "Darwin":
        subprocess.Popen(["open", str(dest)])
        return False
    if dest.suffix == ".AppImage":
        current = os.environ.get("APPIMAGE", "")
        if current and Path(current).is_file() and os.access(current, os.W_OK):
            tmp = Path(current).with_suffix(".AppImage.new")
            shutil.copy2(dest, tmp)
            tmp.chmod(0o755)
            tmp.replace(current)
            return True
        subprocess.Popen(["xdg-open", str(dest)])
        return False
    if shutil.which("pkexec"):
        if dest.suffix == ".rpm":
            cmd = ["pkexec", "dnf", "install", "-y", str(dest)]
        elif dest.suffix == ".deb":
            cmd = ["pkexec", "apt-get", "install", "-y", str(dest)]
        elif dest.name.endswith(".pkg.tar.zst"):
            cmd = ["pkexec", "pacman", "-U", "--noconfirm", str(dest)]
        else:
            cmd = None
        if cmd:
            result = subprocess.run(cmd, timeout=1800)
            if result.returncode == 0:
                return True
            if result.returncode in (126, 127):
                raise RuntimeError("install cancelled")
            raise RuntimeError("installer failed")
    subprocess.Popen(["xdg-open", str(dest)])
    return False


def _apply_desktop(latest: dict) -> None:
    version, build = latest["version"], latest.get("build", "")
    _set("prepare", 5, target_version=version, target_build=build,
         cached=False, restart_ready=False, installer_opened=False,
         downloaded=0, total=0, speed=0, eta=None)
    _make_backup()
    name = _desktop_asset_name(version)
    asset = _asset(latest, name)
    cache_name = f"{version}-{build or 'latest'}-{name}"
    dest = _cache_dir() / cache_name
    # The checksum file names the plain asset, so verification runs
    # against the asset name, not the cache file name.
    sums = ""
    try:
        sums = httpx.get(_asset(latest, "SHA256SUMS-desktop.txt")["url"],
                         follow_redirects=True, timeout=60,
                         trust_env=False).text
    except Exception:
        sums = ""
    expected = _expected_sha(name, sums) if sums else None
    cached = False
    if dest.is_file() and expected and _sha256(dest) == expected:
        cached = True
        _set("cached", 70, cached=True, downloaded=dest.stat().st_size,
             total=dest.stat().st_size, speed=0, eta=0)
    else:
        if dest.is_file():
            dest.unlink(missing_ok=True)
        _set("download", 15, downloaded=0,
             total=int(asset.get("size") or 0))
        _download(asset["url"], dest,
                  total_hint=int(asset.get("size") or 0))
        _set("verify", 72, speed=0, eta=None)
        if expected and _sha256(dest) != expected:
            dest.unlink(missing_ok=True)
            raise RuntimeError(f"Checksum mismatch for {name}")
    _prune_cache(dest)
    _write_pending(version, build, dest)
    _set("install", 80, cached=cached, speed=0, eta=None)
    installed = _install_desktop(dest)
    if installed:
        _set("done", 100, done=True, restart_ready=True,
             installer_opened=False)
    else:
        # Installer merely opened: not done, no restart offer yet.
        # The pending marker makes the next check say plainly that
        # the update is not installed if the build is still old.
        _set("installer_opened", 90, done=True, restart_ready=False,
             installer_opened=True)


def _snapshot_code() -> Path:
    root = _root()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    dest = _backup_dir() / f"chiron-code-{stamp}.tar.gz"
    with tarfile.open(dest, "w:gz") as tar:
        for rel in ("backend", "web/dist", "tools"):
            p = root / rel
            if p.exists():
                tar.add(p, arcname=rel,
                        filter=lambda ti: None
                        if "/data/" in ti.name or ti.name.endswith("/data")
                        or "__pycache__" in ti.name else ti)
    return dest


def _restore_code(snapshot: Path) -> None:
    root = _root()
    for rel in ("backend", "web/dist", "tools"):
        p = root / rel
        if rel == "backend":
            for child in p.iterdir():
                if child.name not in ("data", "backups-updater"):
                    shutil.rmtree(child, ignore_errors=True) \
                        if child.is_dir() else child.unlink(missing_ok=True)
        elif p.exists():
            shutil.rmtree(p, ignore_errors=True)
    with tarfile.open(snapshot) as tar:
        tar.extractall(root, filter="data")


def _apply_server(latest: dict) -> None:
    root = _root()
    version = latest["version"]
    _set("backup", 8)
    _make_backup()
    snapshot = _snapshot_code()
    tmp = _backup_dir() / f"update-{int(time.time())}"
    tmp.mkdir(parents=True, exist_ok=True)
    try:
        tarball = tmp / f"chiron-{version}.tar.gz"
        _set("download", 25)
        _download(_asset(latest, tarball.name)["url"], tarball, total_hint=int(_asset(latest, tarball.name).get("size") or 0), progress_from=25, progress_to=45)
        _set("verify", 45)
        sums = httpx.get(_asset(latest, "SHA256SUMS")["url"],
                         follow_redirects=True, timeout=60, trust_env=False).text
        _verify(tarball, sums)
        _set("extract", 55)
        with tarfile.open(tarball) as tar:
            tar.extractall(tmp, filter="data")
        src = tmp / f"chiron-{version}"
        if not src.is_dir():
            raise RuntimeError("Release package layout unexpected")
        _set("install", 70)
        for rel in ("backend", "web/dist", "tools"):
            s, d = src / rel, root / rel
            if not s.exists():
                continue
            if rel == "backend":
                for child in s.iterdir():
                    if child.name == "data":
                        continue
                    target = d / child.name
                    if target.is_dir():
                        shutil.rmtree(target, ignore_errors=True)
                    if child.is_dir():
                        shutil.copytree(child, target)
                    else:
                        shutil.copy2(child, target)
            else:
                shutil.rmtree(d, ignore_errors=True)
                shutil.copytree(s, d)
        req = root / "backend" / "requirements" / "full.txt"
        if req.exists():
            _set("dependencies", 85)
            subprocess.run(
                [sys.executable, "-m", "pip", "install", "-q",
                 "-r", str(req)], check=True, timeout=1800)
            subprocess.run(
                [sys.executable, "-m", "pip", "install", "-q", "-e",
                 str(root / "backend"), "--no-deps"],
                check=True, timeout=600)
    except Exception as e:
        _set("rollback", 95)
        try:
            _restore_code(snapshot)
        except Exception:
            pass
        _fail(e)
        return
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    _set("restart", 100, done=True, restart_ready=True)

    def restart() -> None:
        # Spawn the replacement detached via start.sh, then exit. An
        # in-place execv from this worker thread left the dev instance
        # dead after a successful apply (verified 14 Dec 2026), and a
        # detached spawn also survives the old process exiting.
        time.sleep(1.5)
        env = dict(os.environ)
        env.setdefault("CHIRON_HOST", "127.0.0.1")
        env.setdefault("CHIRON_PORT", "8001")
        start = root / "tools" / "start.sh"
        if start.exists():
            log = open(_backup_dir() / "updater-restart.log", "ab")
            subprocess.Popen(
                ["/bin/sh", "-c", 'sleep 2; exec "$1"', "sh", str(start)],
                env=env, cwd=str(root), stdin=subprocess.DEVNULL,
                stdout=log, stderr=subprocess.STDOUT,
                start_new_session=True)
            time.sleep(0.5)
            os._exit(0)
        os.chdir(root / "backend")
        os.execv(sys.executable,
                 [sys.executable, "-m", "chiron", "serve",
                  "--host", env["CHIRON_HOST"],
                  "--port", env["CHIRON_PORT"]])

    threading.Thread(target=restart, daemon=True).start()


@router.post("/apply")
async def apply(body: ApplyBody,
                _: TokenPayload = Depends(require_admin)):
    if not body.confirm:
        raise HTTPException(400, "Confirmation required")
    mode = _mode()
    if mode == "docker":
        return {"ok": True, "mode": mode, "manual": True,
                "commands": [
                    "docker pull ghcr.io/dobydoo/chiron:latest",
                    "docker restart chiron",
                ],
                "note": "A container cannot replace itself; pull the "
                        "new image and restart. Your data volume is "
                        "untouched."}
    with _lock:
        if _state["running"]:
            raise HTTPException(409, "An update is already running")
        _state.update(running=True, step="check", progress=2,
                      error="", error_code="", done=False, mode=mode,
                      downloaded=0, total=0, speed=0, eta=None,
                      cached=False, restart_ready=False,
                      installer_opened=False,
                      started_at=datetime.now(timezone.utc).isoformat())
    async with httpx.AsyncClient(timeout=20, follow_redirects=True, trust_env=False) as c:
        latest = await _latest(c)
    latest.pop("build_sha", None)

    def run() -> None:
        try:
            if mode == "desktop":
                _apply_desktop(latest)
            else:
                _apply_server(latest)
        except Exception as e:
            _fail(e)

    threading.Thread(target=run, daemon=True).start()
    return {"ok": True, "mode": mode, "manual": False,
            "version": latest["version"], "build": latest["build"]}
