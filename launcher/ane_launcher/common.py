"""Settings, XDG paths, locking, the session record and terminal output helpers."""

from __future__ import annotations

import errno
import fcntl
import hashlib
import json
import os
import re
import sys
import time
from dataclasses import dataclass
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
LAUNCHER_DIR = REPO / "launcher"
BIN = LAUNCHER_DIR / "bin" / "ane-launcher"
FISH_INIT = LAUNCHER_DIR / "terminal" / "alice-terminal.fish"
KITTY_THEME = LAUNCHER_DIR / "terminal" / "kitty-alice.conf"
BACKEND_DIR = REPO / "backend"
BACKEND_BIN = BACKEND_DIR / "target" / "release" / "ane-backend"
FRONTEND_DIR = REPO / "frontend"
DIST_DIR = FRONTEND_DIR / "dist"
LOCAL_CONF = REPO / "ane.local.conf"

DEFAULT_PORT = 8787
# 8796 belongs to an unidentified, possibly write-enabled test backend. Never bind or adopt it.
FORBIDDEN_PORTS = frozenset({8796})
HEALTH_NAME = "Untitled Echo backend"
# A backend built before the rename still answers to the old name.
HEALTH_NAMES = (HEALTH_NAME, "Alice Nexus Edition backend")

# Forced into every process the launcher starts, whatever the parent shell or the config says.
SAFETY_ENV = {
    "ANE_CLOCK_WRITES": "0",
    "ANE_RGB_WRITES": "0",
    "ANE_CLOCK_DIM": "0",
    "ANE_RGB_PRESET": "0",
    "ANE_SPOTIFY_CONTROLS": "0",
    "ANE_AUDIO_PLAYBACK": "0",
    "ANE_ALICE_SPEECH": "0",
    "ANE_ALLOW_LAN": "0",
}
# The flags only launcher.conf can turn on, each for one narrow action. Everything else in
# SAFETY_ENV stays forced off.
STUDIO_GRANTS = {"CLOCK_DIM": "clock_dim", "RGB_PRESET": "rgb_preset", "RGB_WRITES": "rgb_writes"}
OWNER_GRANTS = ("ANE_AUDIO_PLAYBACK", "ANE_ALICE_SPEECH", *(f"ANE_{key}" for key in STUDIO_GRANTS))

# The one write the owner may approve: sound from Sound Studio to their own station over
# Bluetooth. Only launcher.conf can grant it (never the environment), and only for an exact
# bluez_output sink: the backend re-checks that address and the A2DP profile before each stream.
AUDIO_KEYS = ("ANE_AUDIO_PLAYBACK", "ANE_AUDIO_BT_SINK", "ANE_AUDIO_STREAM_VOLUME")
_SINK_RE = re.compile(r"^bluez_output\.[0-9A-Fa-f]{2}(?:_[0-9A-Fa-f]{2}){5}(?:\.[A-Za-z0-9_-]{0,24})?$")
DEFAULT_AUDIO_VOLUME = 50


@dataclass(frozen=True)
class AudioApproval:
    sink: str
    volume: int = DEFAULT_AUDIO_VOLUME

    @property
    def address(self) -> str:
        return self.sink.split(".")[1].replace("_", ":").upper()


def valid_sink(value: str) -> bool:
    """Same rule as the backend's valid_target: one exact Bluetooth sink, never a default."""
    return bool(_SINK_RE.match(value))


def _private_file(path: Path) -> bool:
    try:
        st = path.stat()
    except OSError:
        return False
    return st.st_uid == os.getuid() and not st.st_mode & 0o022


def audio_approval(file_values: dict[str, str], config_file: Path) -> AudioApproval | None:
    """The owner's approval from launcher.conf, or None. A half-written approval is an error,
    so a typo never silently leaves the owner with a different output than they chose."""
    if not _truthy(file_values.get("AUDIO_PLAYBACK", "0")):
        return None
    if not _private_file(config_file):
        raise LauncherError(f"{config_file} must belong to you and not be writable by others "
                            "before it can approve audio playback", EXIT_USAGE,
                            hint=f"chmod go-w {config_file}")
    sink = file_values.get("AUDIO_BT_SINK", "").strip()
    if not valid_sink(sink):
        raise LauncherError("AUDIO_PLAYBACK=1 needs AUDIO_BT_SINK=bluez_output.XX_XX_XX_XX_XX_XX.1 "
                            "(the exact Bluetooth sink of your station)", EXIT_USAGE)
    raw = file_values.get("AUDIO_STREAM_VOLUME", str(DEFAULT_AUDIO_VOLUME)).strip()
    if not raw.isdigit() or not 1 <= int(raw) <= 100:
        raise LauncherError("AUDIO_STREAM_VOLUME must be 1-100", EXIT_USAGE)
    return AudioApproval(sink, int(raw))


def speech_approval(file_values: dict[str, str], config_file: Path) -> bool:
    """ALICE_SPEECH=1 in launcher.conf: Speak on Speaker in the station's own Alice voice. It
    opens only the station's local speech service through the existing ADB link; nothing else."""
    if not _truthy(file_values.get("ALICE_SPEECH", "0")):
        return False
    if not _private_file(config_file):
        raise LauncherError(f"{config_file} must belong to you and not be writable by others "
                            "before it can approve Alice speech", EXIT_USAGE,
                            hint=f"chmod go-w {config_file}")
    return True


def backend_flags(settings: "Settings", mode: str) -> dict[str, str]:
    """Only explicit owner grants can enable the corresponding live actions."""
    flags = dict(SAFETY_ENV)
    if mode == "live" and settings.audio:
        flags.update({"ANE_AUDIO_PLAYBACK": "1", "ANE_AUDIO_BT_SINK": settings.audio.sink,
                      "ANE_AUDIO_STREAM_VOLUME": str(settings.audio.volume)})
    if mode == "live" and settings.speech:
        flags["ANE_ALICE_SPEECH"] = "1"
    for key in STUDIO_GRANTS:
        if studio_allowed(settings, mode, key):
            flags[f"ANE_{key}"] = "1"
    return flags


def studio_allowed(settings: "Settings", mode: str | None, key: str) -> bool:
    return mode == "live" and not settings.instance and settings.port == DEFAULT_PORT and getattr(settings, STUDIO_GRANTS[key])


def flag_problems(settings: "Settings", flags: dict[str, str | None]) -> list[str]:
    """What is wrong with a running backend's safety environment (empty when it is as approved)."""
    problems = sorted(k for k in SAFETY_ENV if k not in OWNER_GRANTS and flags.get(k) != SAFETY_ENV[k])
    if flags.get("ANE_AUDIO_PLAYBACK") == "1":
        if not settings.audio:
            problems.append("ANE_AUDIO_PLAYBACK (not approved in launcher.conf)")
        elif flags.get("ANE_AUDIO_BT_SINK") != settings.audio.sink:
            problems.append("ANE_AUDIO_BT_SINK (differs from the approved sink)")
    elif flags.get("ANE_AUDIO_PLAYBACK") != "0":
        problems.append("ANE_AUDIO_PLAYBACK")
    if flags.get("ANE_ALICE_SPEECH") == "1":
        if not settings.speech:
            problems.append("ANE_ALICE_SPEECH (not approved in launcher.conf)")
    elif flags.get("ANE_ALICE_SPEECH") not in ("0", None):
        problems.append("ANE_ALICE_SPEECH")
    for key in STUDIO_GRANTS:
        label = f"ANE_{key}"
        value = flags.get(label)
        if value == "1" and not studio_allowed(settings, "live", key):
            problems.append(f"{label} (not approved for this launcher in launcher.conf)")
        elif value not in (None, "0", "1"):
            problems.append(label)
    return problems


def health_problem(settings: "Settings", health: dict) -> str | None:
    """Reject live rights outside the owner's grants, including on older backends."""
    writes = health.get("hardware_writes")
    if writes is None:  # an older backend: only the combined flag exists
        writes = health.get("read_only") is not True and not settings.audio
    restricted = ("clock_writes", "rgb_writes", "spotify_controls", "allow_lan")
    if settings.rgb_writes:  # free ring colours, granted in launcher.conf
        restricted = tuple(k for k in restricted if k != "rgb_writes")
    if any(health.get(key) for key in restricted):
        return "backend reports unrestricted writes or LAN access"
    scopes = [key for key, field in STUDIO_GRANTS.items() if health.get(field) is True]
    if bool(scopes) != bool(writes):
        return "backend reports hardware writes without matching scoped grants"
    if scopes and any(health.get(key) is not False for key in restricted):
        return "backend did not confirm that unrestricted writes and LAN are disabled"
    if any(not studio_allowed(settings, "live" if health.get("device_configured") else "demo", key)
           for key in scopes):
        return "backend reports clock or RGB access that the owner has not approved"
    if health.get("audio_playback") and not settings.audio:
        return "backend reports audio playback that the owner has not approved"
    if health.get("alice_speech") and not settings.speech:
        return "backend reports Alice speech that the owner has not approved"
    return None


# Exit codes shared by all commands.
EXIT_OK, EXIT_FAIL, EXIT_USAGE, EXIT_CONFLICT, EXIT_UNHEALTHY, EXIT_START_FAILED = 0, 1, 2, 3, 4, 5


class LauncherError(Exception):
    """A failure with a clear message, an exit code and an optional hint for the owner."""

    def __init__(self, message: str, code: int = EXIT_FAIL, hint: str | None = None):
        super().__init__(message)
        self.code = code
        self.hint = hint


# ---------------------------------------------------------------- output


def _color_enabled(stream) -> bool:
    if os.environ.get("NO_COLOR") or os.environ.get("TERM") == "dumb":
        return False
    if os.environ.get("ANE_LAUNCHER_COLOR") == "1":
        return True
    return hasattr(stream, "isatty") and stream.isatty()


class Out:
    """Consistent ✓ / ! / ✗ lines. Falls back to plain text when colour is unavailable."""

    def __init__(self, stream=None, quiet: bool = False):
        self.stream = stream or sys.stdout
        self.color = _color_enabled(self.stream)
        self.quiet = quiet

    def paint(self, text: str, code: str) -> str:
        return f"\033[{code}m{text}\033[0m" if self.color else text

    def violet(self, text: str) -> str:
        return self.paint(text, "38;2;233;236;238")

    def dim(self, text: str) -> str:
        return self.paint(text, "2")

    def bold(self, text: str) -> str:
        return self.paint(text, "1")

    def line(self, text: str = "") -> None:
        if not self.quiet:
            print(text, file=self.stream, flush=True)

    def ok(self, text: str) -> None:
        self.line(f"{self.paint('✓', '38;2;233;236;238')} {text}")

    def warn(self, text: str) -> None:
        self.line(f"{self.paint('!', '38;2;201;190;160')} {text}")

    def err(self, text: str) -> None:
        print(f"{self.paint('✗', '38;2;214;143;143')} {text}", file=sys.stderr, flush=True)

    def info(self, text: str) -> None:
        self.line(f"{self.dim('·')} {text}")

    def step(self, text: str) -> None:
        self.line(f"{self.violet('→')} {text}")


# ---------------------------------------------------------------- settings


def _home_path(env_var: str, default: str) -> Path:
    value = os.environ.get(env_var, "")
    return Path(value) if value and os.path.isabs(value) else Path.home() / default


def parse_kv(text: str) -> dict[str, str]:
    """KEY=value lines, '#' comments, surrounding quotes stripped. Keys are upper-cased."""
    out: dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        out[key.strip().upper()] = value.strip().strip('"').strip("'")
    return out


def _truthy(value: str) -> bool:
    return value.strip().lower() in {"1", "yes", "true", "on"}


@dataclass(frozen=True)
class Settings:
    instance: str
    port: int
    mode: str  # requested: "auto" (live when an approved speaker config exists), "demo" or "live"
    terminal: str  # "auto" or an emulator name
    open_browser: bool
    open_terminal: bool
    privacy: bool
    runtime_dir: Path
    state_dir: Path
    config_file: Path
    # The port this command asked for, and whether the owner chose it (env/config) or it is the
    # default. `port` itself is replaced by the running session's real port (runtime.attach).
    requested_port: int = DEFAULT_PORT
    port_explicit: bool = False
    device_config: Path | None = None  # DEVICE_CONFIG: an explicit approved speaker config
    audio: AudioApproval | None = None  # AUDIO_*: owner-approved playback to the station
    speech: bool = False  # ALICE_SPEECH: owner-approved Speak on Speaker in Alice's voice
    clock_dim: bool = False
    rgb_preset: bool = False
    rgb_writes: bool = False

    @property
    def prefix(self) -> str:
        return f"ane-launcher-{self.instance}" if self.instance else "ane-launcher"

    @property
    def backend_unit(self) -> str:
        return f"{self.prefix}-backend.service"

    @property
    def terminal_unit(self) -> str:
        return f"{self.prefix}-terminal.service"

    @property
    def marker(self) -> str:
        """Ownership tag embedded in every unit description. Binds a unit to this checkout."""
        repo_key = hashlib.sha256(str(REPO).encode()).hexdigest()[:10]
        return f"[ane-launcher:{self.instance or 'default'}:{repo_key}]"

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/"

    @property
    def session_file(self) -> Path:
        return self.runtime_dir / "session.json"

    @property
    def prompt_file(self) -> Path:
        return self.runtime_dir / "prompt-state"

    @property
    def lock_file(self) -> Path:
        return self.runtime_dir / "lock"

    @property
    def backend_log(self) -> Path:
        return self.state_dir / "backend.log"

    @property
    def terminal_log(self) -> Path:
        return self.state_dir / "terminal.log"

    @property
    def launcher_log(self) -> Path:
        return self.state_dir / "launcher.log"


INSTANCE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,15}$")


def _runtime_base() -> Path:
    xdg = os.environ.get("XDG_RUNTIME_DIR", "")
    if xdg and os.path.isabs(xdg) and os.path.isdir(xdg):
        return Path(xdg)
    return Path("/tmp") / f"ane-launcher-{os.getuid()}"


def _private_dir(path: Path) -> Path:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = path.stat()
    if st.st_uid != os.getuid():
        raise LauncherError(f"{path} belongs to another user; refusing to use it")
    if st.st_mode & 0o077:
        os.chmod(path, 0o700)
    return path


def load_settings(env: dict[str, str] | None = None) -> Settings:
    env = dict(os.environ if env is None else env)
    instance = env.get("ANE_LAUNCHER_INSTANCE", "").strip()
    if instance and not INSTANCE_RE.match(instance):
        raise LauncherError("ANE_LAUNCHER_INSTANCE must match [a-z0-9][a-z0-9-]{0,15}", EXIT_USAGE)

    config_home = Path(env["XDG_CONFIG_HOME"]) if os.path.isabs(env.get("XDG_CONFIG_HOME", "")) else Path.home() / ".config"
    config_file = config_home / "ane-launcher" / "launcher.conf"
    values: dict[str, str] = {}
    if config_file.is_file():
        values.update(parse_kv(config_file.read_text(encoding="utf-8", errors="replace")))
    # Owner grants are read before environment overrides and are never read from the shell.
    audio = audio_approval(dict(values), config_file)
    speech = speech_approval(dict(values), config_file)
    studios = {field: values.get(key) == "1" for key, field in STUDIO_GRANTS.items()}
    if any(studios.values()) and not _private_file(config_file):
        raise LauncherError(f"{config_file} must belong to you and not be writable by others "
                            "before it can approve clock or RGB operations", EXIT_USAGE,
                            hint=f"chmod go-w {config_file}")
    for key, value in env.items():
        if key.startswith("ANE_LAUNCHER_") and not key.startswith(
            ("ANE_LAUNCHER_AUDIO_", "ANE_LAUNCHER_ALICE_", "ANE_LAUNCHER_CLOCK_", "ANE_LAUNCHER_RGB_")
        ):
            values[key[len("ANE_LAUNCHER_"):]] = value

    raw_port = values.get("PORT", str(DEFAULT_PORT)).strip()
    if not raw_port.isdigit() or not (1024 <= int(raw_port) <= 65535):
        raise LauncherError(f"invalid launcher port {raw_port!r} (expected 1024-65535)", EXIT_USAGE)
    port = int(raw_port)
    if port in FORBIDDEN_PORTS:
        raise LauncherError(
            f"port {port} is reserved for the unidentified test backend and is never used by the launcher",
            EXIT_USAGE,
        )
    mode = values.get("MODE", "auto").strip().lower() or "auto"
    if mode not in {"auto", "demo", "live"}:
        raise LauncherError(f"invalid mode {mode!r} (expected auto, demo or live)", EXIT_USAGE)
    device_config = None
    raw_dc = values.get("DEVICE_CONFIG", "").strip()
    if raw_dc:
        expanded = os.path.expanduser(raw_dc)
        if not os.path.isabs(expanded):
            raise LauncherError("DEVICE_CONFIG must be an absolute path", EXIT_USAGE)
        device_config = Path(expanded)

    suffix = f"-{instance}" if instance else ""
    state_base = Path(env["XDG_STATE_HOME"]) if os.path.isabs(env.get("XDG_STATE_HOME", "")) else Path.home() / ".local" / "state"
    return Settings(
        instance=instance,
        port=port,
        mode=mode,
        terminal=values.get("TERMINAL", "auto").strip().lower() or "auto",
        open_browser=_truthy(values.get("OPEN_BROWSER", "1")),
        open_terminal=_truthy(values.get("OPEN_TERMINAL", "1")),
        privacy=_truthy(values.get("PRIVACY", "0")),
        runtime_dir=_runtime_base() / f"ane-launcher{suffix}",
        state_dir=state_base / f"ane-launcher{suffix}",
        config_file=config_file,
        requested_port=port,
        port_explicit="PORT" in values,
        device_config=device_config,
        audio=audio,
        speech=speech,
        **studios,
    )


def ensure_dirs(settings: Settings) -> None:
    _private_dir(settings.runtime_dir)
    _private_dir(settings.state_dir)


# ---------------------------------------------------------------- lock


class Lock:
    """Exclusive flock on the runtime lock file so concurrent on/off/restart never interleave."""

    def __init__(self, settings: Settings, out: Out, timeout: float = 300.0):
        self.path = settings.lock_file
        self.out = out
        self.timeout = timeout
        self.fd: int | None = None

    def __enter__(self) -> "Lock":
        self.fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
        deadline = time.monotonic() + self.timeout
        announced = False
        while True:
            try:
                fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as e:
                if e.errno not in (errno.EAGAIN, errno.EACCES):
                    raise
                if not announced:
                    self.out.info("another launcher command is running — waiting for it to finish…")
                    announced = True
                if time.monotonic() > deadline:
                    os.close(self.fd)
                    raise LauncherError("timed out waiting for the launcher lock", EXIT_FAIL)
                time.sleep(0.2)
        os.ftruncate(self.fd, 0)
        os.write(self.fd, f"{os.getpid()}\n".encode())
        return self

    def __exit__(self, *exc) -> None:
        if self.fd is not None:
            fcntl.flock(self.fd, fcntl.LOCK_UN)
            os.close(self.fd)
            self.fd = None


# ---------------------------------------------------------------- session record


def load_session(settings: Settings) -> dict:
    try:
        data = json.loads(settings.session_file.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        return {}


def _atomic_write(path: Path, text: str) -> None:
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_CLOEXEC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.replace(tmp, path)


def save_session(settings: Settings, data: dict) -> None:
    data = {k: v for k, v in data.items() if v not in (None, {}, "")}
    if not data:
        clear_session(settings)
        return
    data["schema"] = 1
    _atomic_write(settings.session_file, json.dumps(data, indent=2, sort_keys=True) + "\n")
    backend = data.get("backend") or {}
    if backend.get("pid"):
        _atomic_write(settings.prompt_file, f"pid={backend['pid']}\nport={backend.get('port', settings.port)}\nmode={backend.get('mode', '?')}\n")
    else:
        settings.prompt_file.unlink(missing_ok=True)


def clear_session(settings: Settings) -> None:
    settings.session_file.unlink(missing_ok=True)
    settings.prompt_file.unlink(missing_ok=True)


def log(settings: Settings, message: str) -> None:
    """Append one line to launcher.log. Never contains secrets: callers pass fixed text and ids."""
    try:
        settings.state_dir.mkdir(parents=True, exist_ok=True)
        with open(settings.launcher_log, "a", encoding="utf-8") as fh:
            fh.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} [{os.getpid()}] {message}\n")
    except OSError:
        pass


def tail(path: Path, lines: int = 12) -> list[str]:
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            fh.seek(max(0, size - 16384))
            data = fh.read().decode("utf-8", errors="replace")
    except OSError:
        return []
    return data.splitlines()[-lines:]


def short_home(path: Path | str) -> str:
    text = str(path)
    home = str(Path.home())
    return "~" + text[len(home):] if text == home or text.startswith(home + "/") else text
