"""Speaker configuration discovery. Read-only towards every source file.

The owner already approved a speaker configuration for the original project
(~/Projects/Alice-Nexus-Edition/ane.local.conf). The launcher reads it — never writes it — keeps
only the non-secret device settings below, validates each value with the backend's own rules, and
writes them to a launcher-owned file in its private runtime directory. The backend is pointed at
that file. Write flags, the bind address and anything else in the source are ignored: the launcher
forces those itself.
"""

from __future__ import annotations

import ipaddress
import os
import re
import shutil
import stat
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

from .common import LOCAL_CONF, LauncherError, Settings, _atomic_write, backend_flags, parse_kv, short_home

# The original, owner-approved project. Read only.
ORIGINAL_CONF = Path.home() / "Projects" / "Alice-Nexus-Edition" / "ane.local.conf"

DEVICE_KEYS = ("ANE_DEVICE_HOST", "ANE_ADB_PORT", "ANE_SSH_PORT", "ANE_LUNA_PORT", "ANE_PROBE_TIMEOUT_MS")
DEFAULTS = {"ANE_ADB_PORT": "5555", "ANE_SSH_PORT": "2222", "ANE_LUNA_PORT": "8100", "ANE_PROBE_TIMEOUT_MS": "900"}
WRITE_KEYS = ("ANE_CLOCK_WRITES", "ANE_RGB_WRITES", "ANE_SPOTIFY_CONTROLS", "ANE_ALLOW_LAN",
              "ANE_CLOCK_DIM", "ANE_RGB_PRESET")
MAX_SIZE = 64 * 1024
_LABEL = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$")


@dataclass
class Discovery:
    found: bool = False
    source: Path | None = None
    values: dict = field(default_factory=dict)
    problem: str | None = None
    ignored: list = field(default_factory=list)  # keys in the source the launcher deliberately ignores
    searched: list = field(default_factory=list)

    @property
    def source_label(self) -> str:
        if not self.source:
            return "none"
        if self.source == ORIGINAL_CONF:
            return "Alice-Nexus-Edition/ane.local.conf (original project, read-only)"
        if self.source == LOCAL_CONF:
            return "ane.local.conf in this checkout"
        return short_home(self.source)


def valid_host(host: str) -> bool:
    """Same rule as the backend's is_valid_host: bare hostname or IP literal, nothing else."""
    if not host or len(host) > 253:
        return False
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        pass
    return all(_LABEL.match(label) for label in host.split("."))


def _valid_value(key: str, value: str) -> bool:
    if key == "ANE_DEVICE_HOST":
        return valid_host(value)
    if not value.isdigit():
        return False
    n = int(value)
    if key == "ANE_PROBE_TIMEOUT_MS":
        return 100 <= n <= 10_000
    return 1 <= n <= 65535


def candidates(settings: Settings) -> list[Path]:
    if settings.device_config:
        return [settings.device_config]
    return [LOCAL_CONF, ORIGINAL_CONF]


def _check_file(path: Path) -> str | None:
    """None when the file is safe to read as configuration; otherwise why not."""
    try:
        st = path.stat()  # follows a symlink: the target is what gets read
    except FileNotFoundError:
        return "missing"
    except OSError as e:
        return f"unreadable ({e.__class__.__name__})"
    if not stat.S_ISREG(st.st_mode):
        return "not a regular file"
    if st.st_uid != os.getuid():
        return "owned by another user"
    if st.st_mode & 0o022:
        return "writable by group or others"
    if st.st_size > MAX_SIZE:
        return "too large for a configuration file"
    if not os.access(path, os.R_OK):
        return "not readable"
    return None


def discover(settings: Settings) -> Discovery:
    """Find the first approved configuration that names a speaker. Reads files, changes nothing."""
    d = Discovery()
    for path in candidates(settings):
        d.searched.append(path)
        why = _check_file(path)
        if why == "missing":
            continue
        if why:
            d.source, d.problem = path, f"{short_home(path)} is {why}; it was not used"
            return d
        try:
            raw = parse_kv(path.read_text(encoding="utf-8", errors="replace"))
        except OSError as e:
            d.source, d.problem = path, f"{short_home(path)} could not be read ({e.__class__.__name__})"
            return d
        host = raw.get("ANE_DEVICE_HOST", "").strip()
        if not host:
            continue  # a config without a speaker address (e.g. a copy of ane.example.conf)
        values = {}
        for key in DEVICE_KEYS:
            value = raw.get(key, DEFAULTS.get(key, "")).strip()
            if not _valid_value(key, value):
                # Never echo the value: it may be an address.
                d.source, d.problem = path, f"{key} in {short_home(path)} is not valid; the file was not used"
                return d
            values[key] = value
        d.found, d.source, d.values = True, path, values
        d.ignored = sorted(k for k in raw if k.startswith("ANE_") and k not in DEVICE_KEYS)
        return d
    if settings.device_config:
        d.problem = f"{short_home(settings.device_config)} (DEVICE_CONFIG) does not exist"
    return d


def write_runtime_config(settings: Settings, disc: Discovery) -> Path:
    """The launcher-owned file the live backend reads: device settings only, writes forced off."""
    if not disc.found:
        raise LauncherError("no approved speaker configuration to write")
    path = settings.runtime_dir / "device.conf"
    lines = [
        "# Generated by ane-launcher on every live start. Do not edit: the source is read-only.",
        f"# Source: {disc.source_label}",
        "# Only device settings are copied. Hardware writes are off; audio playback follows the",
        "# owner's approval in launcher.conf.",
    ]
    lines += [f"{k}={disc.values[k]}" for k in DEVICE_KEYS]
    lines += [f"{k}={v}" for k, v in backend_flags(settings, "live").items()]
    _atomic_write(path, "\n".join(lines) + "\n")
    os.chmod(path, 0o600)
    return path


def adb_connect(settings: Settings, disc: Discovery) -> bool | None:
    """`adb connect` to the configured speaker, which starts the local ADB server if needed.
    True when connected, False when not, None when there is nothing to do. The address is never printed.
    Test instances never reach the real adb unless they name a stand-in."""
    stand_in = os.environ.get("ANE_LAUNCHER_ADB")
    adb = stand_in or (None if settings.instance else shutil.which("adb"))
    if not adb or not disc.found:
        return None
    host = disc.values["ANE_DEVICE_HOST"]
    address = f"[{host}]" if ":" in host else host
    try:
        done = subprocess.run([adb, "connect", f"{address}:{disc.values['ANE_ADB_PORT']}"],
                              capture_output=True, text=True, timeout=10, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return done.returncode == 0 and "connected to" in done.stdout


def target_mode(settings: Settings, disc: Discovery) -> str:
    """The mode a new backend starts in: an explicit --demo/--live wins; auto follows the config."""
    if settings.mode == "demo":
        return "demo"
    if settings.mode == "live":
        if not disc.found:
            raise LauncherError(
                "live mode needs an approved speaker configuration" + (f": {disc.problem}" if disc.problem else ""),
                hint="searched: " + ", ".join(short_home(p) for p in disc.searched or candidates(settings)),
            )
        return "live"
    return "live" if disc.found else "demo"
