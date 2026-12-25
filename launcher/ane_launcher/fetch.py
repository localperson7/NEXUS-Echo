"""alicefetch — the Alice Nexus fetch screen.

Local facts only: no administrator rights and no network beyond loopback. The speaker line comes
from the managed backend's read-only API (the launcher itself never contacts the speaker), and it
says CONNECTED only when that backend reports real, non-synthetic probe results.

Every line is fitted to the real window width (never wider than columns - 1), so the terminal never
has to wrap one: a wrapped line is what used to leave stray characters at the far left of the logo.
"""

from __future__ import annotations

import math
import os
import platform
import re
import shutil
import subprocess
import sys
import time
import unicodedata
from pathlib import Path

from . import builds, device, probe, procs, runtime, speaker, systemd
from .common import BACKEND_DIR, REPO, Settings, health_problem, parse_kv, short_home

# Fog ramp along the mark's diagonal, light (top left) → graphite (bottom right).
RAMP = [(245, 247, 248), (233, 236, 238), (207, 211, 214), (180, 185, 189), (154, 160, 165), (131, 137, 143),
        (107, 114, 120)]
ACCENT = (233, 236, 238)
LABEL = (169, 176, 181)
MUTED = (125, 132, 138)
GOOD, WARN, BAD = (233, 236, 238), (201, 190, 160), (214, 143, 143)
SPEAKER_COLOR = {"CONNECTED": GOOD, "CONNECTING": WARN, "OFFLINE": BAD, "DEMO": MUTED, "UNKNOWN": WARN}


def _sd_triangle(px: float, py: float, r: float) -> float:
    """Signed distance to an upright equilateral triangle (y up), negative inside."""
    k = math.sqrt(3)
    px, py = abs(px) - r, py + r / k
    if px + k * py > 0:
        px, py = (px - k * py) / 2, (-k * px - py) / 2
    px -= max(-2 * r, min(px, 0))
    return -math.hypot(px, py) * (1 if py > 0 else -1)


# Shape of the mark, in units of the disc diameter.
TRI, ROUNDING, DROP = 0.245, 0.10, 0.045  # triangle size, corner rounding, offset below centre
DEFAULT_ASPECT = 1.1  # half-block pixel height / width for common fonts when the tty does not say


def mark_coverage(cols: int, aspect: float = 1.0) -> list[list[float]]:
    """Coverage (0..1) of each half-block pixel by the Alice mark: a round disc with a softly
    rounded, upright triangle cut out of its middle.

    `aspect` is the height/width ratio of one half-block pixel on screen. The pixel grid is sized
    so the disc is round in physical units, whatever the font's cell proportions.
    """
    height = max(2, round(cols / aspect))
    radius = 0.5 - 0.3 / cols

    def inside(x: float, y: float) -> bool:
        u = x / cols - 0.5
        v = (y - height / 2) * aspect / cols
        if math.hypot(u, v) > radius:
            return False
        return _sd_triangle(u, -v + DROP, TRI - ROUNDING) - ROUNDING > 0

    n = 4  # 4x4 supersampling per pixel
    return [[sum(inside(x + (i + 0.5) / n, y + (j + 0.5) / n) for i in range(n) for j in range(n)) / (n * n)
             for x in range(cols)] for y in range(height)]


def alice_mark(cols: int, aspect: float = 1.0) -> list[str]:
    """The mark as plain half-block text (a pixel is on at >= 50 % coverage)."""
    cov = mark_coverage(cols, aspect)
    if len(cov) % 2:
        cov.append([0.0] * cols)
    rows = []
    for r in range(0, len(cov), 2):
        line = ""
        for x in range(cols):
            top, bottom = cov[r][x] >= 0.5, cov[r + 1][x] >= 0.5
            line += "█" if top and bottom else "▀" if top else "▄" if bottom else " "
        rows.append(line.rstrip())
    return rows


def cell_aspect() -> float:
    """Half-block pixel height/width of this terminal, from the window's pixel size (kitty,
    foot, wezterm … report it). Falls back to a typical value."""
    try:
        import fcntl
        import struct
        import termios
        raw = fcntl.ioctl(1, termios.TIOCGWINSZ, b"\0" * 8)
        rows, cols, xpix, ypix = struct.unpack("HHHH", raw)
        if rows and cols and xpix and ypix:
            aspect = (ypix / rows / 2) / (xpix / cols)
            if 0.6 <= aspect <= 1.8:
                return aspect
    except (OSError, ImportError, ValueError):
        pass
    return DEFAULT_ASPECT


class Painter:
    def __init__(self, mode: str):
        self.mode = mode  # truecolor | 256 | none

    @staticmethod
    def detect(no_color: bool = False) -> "Painter":
        if (no_color or os.environ.get("NO_COLOR") or os.environ.get("TERM") in (None, "", "dumb")
                or not sys.stdout.isatty() and os.environ.get("ANE_LAUNCHER_COLOR") != "1"):
            return Painter("none")
        if os.environ.get("COLORTERM", "").lower() in {"truecolor", "24bit"} or "kitty" in os.environ.get("TERM", ""):
            return Painter("truecolor")
        return Painter("256")

    def _code(self, rgb, base: int) -> str:
        if self.mode == "truecolor":
            return f"{base + 8};2;{rgb[0]};{rgb[1]};{rgb[2]}"
        idx = 16 + 36 * round(rgb[0] / 255 * 5) + 6 * round(rgb[1] / 255 * 5) + round(rgb[2] / 255 * 5)
        return f"{base + 8};5;{idx}"

    def fg(self, rgb, text: str, bold: bool = False) -> str:
        if self.mode == "none" or not text or rgb is None:
            return text
        return f"\033[{'1;' if bold else ''}{self._code(rgb, 30)}m{text}\033[0m"

    def cell(self, ch: str, fg, bg=None) -> str:
        codes = [self._code(fg, 30)] + ([self._code(bg, 40)] if bg else [])
        return f"\033[{';'.join(codes)}m{ch}\033[0m"


# Edge pixels are blended towards the ink (the Alice Terminal background) by coverage.
EDGE_BG = (11, 12, 14)


def _ramp(t: float) -> tuple:
    pos = max(0.0, min(1.0, t)) * (len(RAMP) - 1)
    lo = int(pos)
    hi = min(lo + 1, len(RAMP) - 1)
    k = pos - lo
    return tuple(round(RAMP[lo][i] + (RAMP[hi][i] - RAMP[lo][i]) * k) for i in range(3))


def paint_mark(cols: int, aspect: float, p: Painter) -> list[str]:
    """The mark in colour: a diagonal fog gradient per pixel, with soft (anti-aliased) edges in
    truecolor. Each cell is one ▀/▄ glyph whose foreground and background are its two pixels;
    empty pixels keep the terminal's own background."""
    if p.mode == "none":
        return alice_mark(cols, aspect)
    cov = mark_coverage(cols, aspect)
    if len(cov) % 2:
        cov.append([0.0] * cols)
    height = len(cov)
    smooth = p.mode == "truecolor"
    floor = 0.2 if smooth else 0.5

    def colour(x: int, y: int):
        c = cov[y][x]
        if c < floor:
            return None
        base = _ramp(0.55 * x / max(1, cols - 1) + 0.45 * y / max(1, height - 1))
        if not smooth or c >= 0.95:
            return base
        return tuple(round(EDGE_BG[i] + (base[i] - EDGE_BG[i]) * c) for i in range(3))

    rows = []
    for r in range(0, height, 2):
        cells = []
        for x in range(cols):
            top, bottom = colour(x, r), colour(x, r + 1)
            if top and bottom:
                cells.append(p.cell("▀", top, bottom))
            elif top:
                cells.append(p.cell("▀", top))
            elif bottom:
                cells.append(p.cell("▄", bottom))
            else:
                cells.append(" ")
        while cells and cells[-1] == " ":
            cells.pop()
        rows.append("".join(cells))
    return rows


def visible_len(text: str) -> int:
    plain = re.sub(r"\033\[[0-9;]*m", "", text)
    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in plain)


# ---------------------------------------------------------------- facts


def _os_name() -> str:
    try:
        info = parse_kv(Path("/etc/os-release").read_text(encoding="utf-8"))
        pretty, name = info.get("PRETTY_NAME", ""), info.get("NAME", "")
        if pretty and name.startswith(pretty) and len(name) > len(pretty):
            return name  # "CachyOS" → "CachyOS Linux"
        return pretty or name or platform.system()
    except OSError:
        return platform.system()


def _uptime() -> str:
    try:
        secs = int(float(Path("/proc/uptime").read_text().split()[0]))
    except (OSError, ValueError):
        return "unknown"
    days, rem = divmod(secs, 86400)
    hours, mins = divmod(rem // 60, 60)
    return (f"{days}d " if days else "") + f"{hours}h {mins}m"


def _memory() -> str:
    try:
        info = {}
        for line in Path("/proc/meminfo").read_text().splitlines():
            key, value = line.split(":", 1)
            info[key] = int(value.split()[0])
        total, avail = info["MemTotal"], info["MemAvailable"]
        return f"{(total - avail) / 1048576:.1f} / {total / 1048576:.1f} GiB"
    except (OSError, KeyError, ValueError):
        return "unknown"


def _shell() -> str:
    if os.environ.get("ALICE_TERMINAL_KIND") or os.path.basename(os.environ.get("SHELL", "")) == "fish":
        fish = shutil.which("fish")
        if fish:
            try:
                v = subprocess.run([fish, "--version"], capture_output=True, text=True, timeout=2).stdout
                m = re.search(r"(\d+\.\d+[\w.]*)", v)
                return f"fish {m.group(1)}" if m else "fish"
            except (OSError, subprocess.SubprocessError):
                return "fish"
    return os.path.basename(os.environ.get("SHELL", "")) or "unknown"


def _desktop() -> str:
    if os.environ.get("HYPRLAND_INSTANCE_SIGNATURE"):
        return "Hyprland"
    return os.environ.get("XDG_CURRENT_DESKTOP") or ("Wayland" if os.environ.get("WAYLAND_DISPLAY") else "—")


def _terminal_name() -> str:
    kind = os.environ.get("ALICE_TERMINAL_KIND")
    emulator = "kitty" if os.environ.get("KITTY_WINDOW_ID") else os.environ.get("TERM_PROGRAM") or os.environ.get("TERM", "")
    labels = {"managed": "Alice Terminal · ANE session", "standalone": "Alice Terminal · standalone",
              "inline": "Alice shell · inline"}
    return f"{labels[kind]} ({emulator})" if kind in labels else emulator or "unknown"


def _git() -> str:
    head = REPO / ".git" / "HEAD"
    try:
        ref = head.read_text().strip()
    except OSError:
        return "not a git checkout"
    branch = ref.split("/", 2)[-1] if ref.startswith("ref:") else "detached"
    try:
        rev = subprocess.run(["git", "-C", str(REPO), "rev-parse", "--short", "HEAD"], capture_output=True,
                             text=True, timeout=2).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        rev = ""
    try:
        dirty = subprocess.run(["git", "-C", str(REPO), "status", "--porcelain", "--untracked-files=no"],
                               capture_output=True, text=True, timeout=3).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        dirty = ""
    return f"{branch} @ {rev or '?'}" + (" · modified" if dirty else "")


def _version() -> str:
    try:
        m = re.search(r'^version\s*=\s*"([^"]+)"', (BACKEND_DIR / "Cargo.toml").read_text(), re.M)
        return m.group(1) if m else "?"
    except OSError:
        return "?"


def ane_state(settings: Settings) -> dict:
    """Quick, loopback-only service state for the fetch screen. Never touches the speaker itself."""
    state = {"services": "OFFLINE", "backend": "stopped", "pid": None, "web": "offline", "note": None,
             "mode": None, "port": settings.port}
    if not systemd.available():
        state["note"] = "systemd --user unavailable"
        return state
    settings = runtime.attach(settings)
    state["port"] = settings.port
    props = systemd.show(settings.backend_unit)
    if systemd.is_running(props) and settings.marker in props.get("Description", ""):
        pid = int(props["MainPID"])
        state["pid"] = pid
        owners = {o for l in procs.listeners(settings.port) for o in l.owners}
        group = props.get("ControlGroup")
        if owners and all(procs.cgroup(o) == group for o in owners):
            health, why = probe.health(settings.port, timeout=0.8)
            if health and not health_problem(settings, health):
                state.update(services="RUNNING", backend="healthy", web="ready",
                             mode="live" if health.get("device_configured") else "demo")
            else:
                state.update(services="PARTIAL", backend="unhealthy", note=why)
        else:
            state.update(services="PARTIAL", backend="starting")
    else:
        busy = [l for l in procs.listeners(settings.port) if procs.blocks_loopback(l)]
        if busy:
            state["note"] = f"port {settings.port} is used by an unmanaged process"
    return state


def _speaker_row(settings: Settings, st: dict) -> tuple[str, tuple | None]:
    if st["backend"] == "healthy" and st["mode"] == "live":
        sp = speaker.check(st["port"], timeout=2.5)
        return sp.line, SPEAKER_COLOR.get(sp.state)
    if st["backend"] == "healthy":
        return "DEMO · no speaker configured", SPEAKER_COLOR["DEMO"]
    disc = device.discover(settings)
    try:
        wanted = device.target_mode(settings, disc)
    except Exception:  # live requested without a config: say so, do not fail the fetch screen
        wanted = "missing"
    if wanted == "live":
        return "not connected · ANE offline (approved config found)", MUTED
    if wanted == "missing":
        return "live requested, but no approved speaker config", WARN
    return "DEMO on start · no approved speaker config", MUTED


def facts(settings: Settings, privacy: bool, compact: bool) -> list[tuple[str, str, tuple | None]]:
    st = ane_state(settings)
    svc_color = {"RUNNING": GOOD, "PARTIAL": WARN, "OFFLINE": MUTED}[st["services"]]
    backend = {"healthy": f"healthy · PID {st['pid']}", "unhealthy": "running, unhealthy",
               "starting": "starting", "stopped": "stopped"}[st["backend"]]
    web = f"127.0.0.1:{st['port']} · {st['web']}"
    spk, spk_color = _speaker_row(settings, st)
    if st["mode"] == "live" and settings.audio:
        mode = "live · audio → station approved · other hardware writes disabled"
    else:
        mode = (f"{st['mode']} · read-only · hardware writes disabled" if st["mode"]
                else "read-only · hardware writes disabled")
    front = {"fresh": "built", "stale": "built · outdated", "missing": "not built"}[builds.frontend_state()]
    user = os.environ.get("USER", "user")
    host = platform.node() or "localhost"

    rows: list[tuple[str, str, tuple | None]] = []
    if not privacy:
        rows.append(("", f"{user}@{host}", None))
    rows.append(("OS", _os_name(), None))
    if not compact:
        rows.append(("Kernel", platform.release(), None))
        rows.append(("Desktop", _desktop(), None))
    rows.append(("Shell", _shell(), None))
    rows.append(("Terminal", _terminal_name(), None))
    rows.append(("ANE", f"v{_version()} · Untitled Echo", None))
    rows.append(("ANE services", st["services"], svc_color))
    rows.append(("Backend", backend, None))
    rows.append(("Web UI", web, None))
    if not compact:
        rows.append(("Frontend", front, None))
    rows.append(("Speaker", spk, spk_color))
    rows.append(("Mode", mode, None))
    if not compact:
        rows.append(("Git", _git() if not privacy else _git().split(" @ ")[0] + " · revision hidden", None))
        rows.append(("Uptime", _uptime(), None))
        rows.append(("Memory", _memory(), None))
        if not privacy:
            rows.append(("Project", short_home(REPO), None))
    if st["note"]:
        rows.append(("Note", st["note"], WARN))
    return rows


# ---------------------------------------------------------------- layout


def term_width(explicit: int | None = None) -> int:
    """The real width of the terminal this prints to. A stale exported COLUMNS is not trusted."""
    if explicit:
        return explicit
    for fd in (1, 2, 0):
        try:
            cols = os.get_terminal_size(fd).columns
        except OSError:
            continue
        if cols > 0:  # a pty nobody sized yet reports 0
            return cols
    return shutil.get_terminal_size((100, 30)).columns or 100


def settle(max_wait: float = 0.6, quiet: float = 0.12) -> None:
    """Wait until the window size stopped changing. A tiling compositor (Hyprland) resizes a new
    window right after it maps; drawing before that would draw for the wrong width."""
    if not sys.stdout.isatty():
        return
    try:
        last = os.get_terminal_size(1)
    except OSError:
        return
    start = stable = time.monotonic()
    while time.monotonic() - start < max_wait:
        time.sleep(0.03)
        try:
            now = os.get_terminal_size(1)
        except OSError:
            return
        if now != last:
            last, stable = now, time.monotonic()
        elif time.monotonic() - stable >= quiet:
            return


def fit(text: str, width: int) -> str:
    """Cut plain text to `width` display cells, marking a cut with an ellipsis."""
    if width <= 0:
        return ""
    if visible_len(text) <= width:
        return text
    out, used = "", 0
    for ch in text:
        w = 2 if unicodedata.east_asian_width(ch) in "WF" else 1
        if used + w > width - 1:
            break
        out += ch
        used += w
    return out + "…"


LEFT, GAP, MIN_INFO = 2, 4, 30
HINT = ("alice-help", " lists the Alice commands · everything else is ordinary Fish")


def _info_lines(rows, p: Painter, width: int) -> list[str]:
    label_w = max(len(r[0]) for r in rows) + 1
    title = fit("Untitled Echo", width)
    info = [p.fg(ACCENT, title, bold=True), p.fg(MUTED, "─" * min(34, width))]
    for label, value, color in rows:
        if not label:
            info.insert(1, p.fg(LABEL, fit(value, width), bold=True))
            continue
        if width < label_w + 8:  # too narrow for two columns: value only
            info.append(p.fg(color, fit(value, width), bold=bool(color)))
            continue
        val = fit(value, width - label_w - 1)
        info.append(p.fg(LABEL, label.ljust(label_w)) + " " + (p.fg(color, val, bold=True) if color else val))
    if p.mode != "none" and width >= 21:
        info += ["", "".join(p.fg(c, "███") for c in RAMP)]
    return info


def render(settings: Settings, privacy: bool = False, compact: bool = False, no_color: bool = False,
           width: int | None = None, greeting: bool = False) -> str:
    p = Painter.detect(no_color)
    rows = facts(settings, privacy, compact)
    if greeting and not width:
        settle()
    usable = term_width(width) - 1  # never fill the last column: no pending-wrap edge cases

    lines: list[str] = []
    sizes = (22,) if compact else (30, 22)
    # Largest mark that leaves room for the facts uncut; else the smallest that leaves MIN_INFO.
    natural = max(visible_len(line) for line in _info_lines(rows, Painter("none"), 10_000))
    side = next((n for n in sizes if LEFT + n + GAP + natural <= usable), None)
    if side is None:
        side = next((n for n in reversed(sizes) if LEFT + n + GAP + MIN_INFO <= usable), None)
    aspect = cell_aspect() if not width else DEFAULT_ASPECT
    if side:
        logo = paint_mark(side, aspect, p)
        info = _info_lines(rows, p, usable - LEFT - side - GAP)
        top = max(0, (len(logo) - len(info)) // 2)
        height = max(len(logo), len(info) + top)
        for i in range(height):
            left = logo[i] if i < len(logo) else ""
            right = info[i - top] if 0 <= i - top < len(info) else ""
            lines.append(" " * LEFT + left + " " * (side - visible_len(left) + GAP) + right)
    else:  # narrow window: stack the logo above the facts, or drop the logo when even that is too wide
        size = 22 if usable >= LEFT + 22 else 16 if usable >= LEFT + 16 else 0
        if size:
            lines += [" " * LEFT + row for row in paint_mark(size, aspect, p)] + [""]
        lines += [" " * LEFT + row for row in _info_lines(rows, p, max(8, usable - LEFT))]
    if greeting:
        hint_w = usable - LEFT
        cmd = fit(HINT[0], hint_w)
        rest = fit(HINT[1], hint_w - visible_len(cmd))
        lines += ["", " " * LEFT + p.fg(ACCENT, cmd) + p.fg(MUTED, rest), ""]
    return "\n".join(line.rstrip() for line in lines) + "\n"


def main(settings: Settings, argv: list[str]) -> int:
    privacy = settings.privacy or "--privacy" in argv or "-p" in argv
    compact = "--compact" in argv or "-c" in argv
    if compact:
        privacy = True  # the showcase mode never shows user, host, paths or revisions
    no_color = "--no-color" in argv
    if "--help" in argv or "-h" in argv:
        print("usage: alicefetch [--compact|-c] [--privacy|-p] [--no-color]\n"
              "  --compact   short, privacy-friendly showcase card\n"
              "  --privacy   hide user, host, project path and git revision\n"
              "  --no-color  plain text (also honoured: NO_COLOR=1)")
        return 0
    known = {"--privacy", "-p", "--compact", "-c", "--no-color", "--greeting"}
    unknown = [a for a in argv if a not in known]
    if unknown:
        print(f"alicefetch: unknown option {unknown[0]!r} (try --help)", file=sys.stderr)
        return 2
    text = render(settings, privacy=privacy, compact=compact, no_color=no_color, greeting="--greeting" in argv)
    sys.stdout.write(text)
    sys.stdout.flush()
    return 0
