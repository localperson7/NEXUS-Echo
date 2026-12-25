"""Build artifacts only when they are missing or older than their sources."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

from .common import BACKEND_BIN, BACKEND_DIR, DIST_DIR, FRONTEND_DIR, LauncherError, Settings

STAMP = DIST_DIR / ".ane-launcher-build.json"
FRONTEND_INPUTS = ("index.html", "favicon.svg", "build.mjs", "package.json", "package-lock.json")
BACKEND_INPUTS = ("Cargo.toml", "Cargo.lock", "build.rs")


def _walk(root: Path):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if not d.startswith(".")]
        for name in filenames:
            yield Path(dirpath) / name


def frontend_fingerprint() -> str:
    h = hashlib.sha256()
    files = ([FRONTEND_DIR / n for n in FRONTEND_INPUTS] + sorted(_walk(FRONTEND_DIR / "src"))
             + sorted(_walk(FRONTEND_DIR / "assets")))  # the 3D station model is copied into dist
    for path in files:
        try:
            st = path.stat()
        except FileNotFoundError:
            continue
        h.update(f"{path.relative_to(FRONTEND_DIR)}\0{st.st_size}\0{st.st_mtime_ns}\n".encode())
    return h.hexdigest()


def frontend_state() -> str:
    """missing | stale | fresh. A dist without our stamp (built by hand) counts as stale once."""
    required = [DIST_DIR / "index.html", DIST_DIR / "assets" / "app.js", DIST_DIR / "assets" / "app.css"]
    if not all(p.is_file() for p in required):
        return "missing"
    try:
        stamp = json.loads(STAMP.read_text())
    except (OSError, ValueError):
        return "stale"
    return "fresh" if stamp.get("fingerprint") == frontend_fingerprint() else "stale"


def frontend_built_at() -> float | None:
    try:
        return float(json.loads(STAMP.read_text()).get("built_at"))
    except (OSError, ValueError, TypeError):
        return None


def build_frontend(settings: Settings) -> None:
    if not (FRONTEND_DIR / "node_modules" / "esbuild").is_dir():
        raise LauncherError(
            "frontend dependencies are not installed",
            hint=f"run once: cd {FRONTEND_DIR} && npm install   (the launcher never downloads packages itself)",
        )
    node = shutil.which("node")
    if not node:
        raise LauncherError("node is not installed", hint="install Node.js (pacman -S nodejs)")
    fingerprint = frontend_fingerprint()  # sources as they are when the build starts
    with open(settings.state_dir / "build.log", "a", encoding="utf-8") as logf:
        logf.write(f"\n=== frontend build {time.strftime('%Y-%m-%d %H:%M:%S')} ===\n")
        logf.flush()
        r = subprocess.run([node, "build.mjs"], cwd=FRONTEND_DIR, stdout=logf, stderr=subprocess.STDOUT,
                           stdin=subprocess.DEVNULL, timeout=300)
    if r.returncode != 0 or frontend_state() == "missing":
        raise LauncherError("frontend build failed", hint=f"see {settings.state_dir / 'build.log'}")
    STAMP.write_text(json.dumps({"fingerprint": fingerprint, "built_at": time.time()}) + "\n")


def backend_state() -> str:
    """missing | stale | fresh, by comparing the release binary with every backend source."""
    try:
        built = BACKEND_BIN.stat().st_mtime_ns
    except FileNotFoundError:
        return "missing"
    inputs = [BACKEND_DIR / n for n in BACKEND_INPUTS] + list(_walk(BACKEND_DIR / "src"))
    newest = max((p.stat().st_mtime_ns for p in inputs if p.exists()), default=0)
    return "stale" if newest > built else "fresh"


def build_backend(settings: Settings) -> None:
    cargo = shutil.which("cargo")
    if not cargo:
        raise LauncherError("cargo is not installed", hint="install Rust (pacman -S rust)")
    with open(settings.state_dir / "build.log", "a", encoding="utf-8") as logf:
        logf.write(f"\n=== backend build {time.strftime('%Y-%m-%d %H:%M:%S')} ===\n")
        logf.flush()
        r = subprocess.run([cargo, "build", "--release", "--offline", "--locked", "--quiet"], cwd=BACKEND_DIR,
                           stdout=logf, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, timeout=900)
    if r.returncode != 0 or not BACKEND_BIN.is_file():
        raise LauncherError(
            "backend build failed",
            hint=f"see {settings.state_dir / 'build.log'} (the build runs --offline; fetch crates once with cargo fetch)",
        )
    if backend_state() == "stale":
        # cargo decided nothing needed relinking (e.g. a touched but unchanged file).
        os.utime(BACKEND_BIN)
