"""Alice Terminal windows: emulator detection, the launcher-managed window and standalone windows.

* managed    — one per ANE session, a transient `<prefix>-terminal.service`; alice-off stops it.
* standalone — `alice-terminal`; its own `alice-terminal-*.scope`, so stopping the managed unit's
               cgroup can never reach it, even when it was opened from inside the managed window.
* inline     — `alice-terminal --inline`: the Alice Fish shell in the current terminal.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import time
import uuid
from pathlib import Path

from . import procs, systemd
from .common import (BIN, DEFAULT_PORT, FISH_INIT, KITTY_THEME, SAFETY_ENV, LauncherError, Settings, tail)

EMULATORS = ("kitty", "foot", "alacritty", "wezterm", "ghostty", "konsole", "xterm")
APP_ID = "ane-alice-terminal"
TITLE = "Alice Terminal"
GUI_ENV = ("WAYLAND_DISPLAY", "DISPLAY", "XDG_RUNTIME_DIR", "HYPRLAND_INSTANCE_SIGNATURE",
           "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "DBUS_SESSION_BUS_ADDRESS", "XDG_DATA_DIRS")
PASS_ENV = ("HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "PATH", "SHELL", "EDITOR", "VISUAL")


def detect(preference: str = "auto") -> tuple[str, str]:
    """(name, path) of the emulator to use. Explicit preference first, then kitty > foot > alacritty > …"""
    order = list(EMULATORS)
    if preference and preference != "auto":
        if not shutil.which(preference):
            raise LauncherError(f"configured terminal {preference!r} is not installed",
                                hint="set TERMINAL=auto in ~/.config/ane-launcher/launcher.conf")
        order = [preference] + [e for e in order if e != preference]
    for name in order:
        path = shutil.which(name)
        if path:
            return name, path
    raise LauncherError("no supported terminal emulator found",
                        hint="install kitty (recommended), foot or alacritty, or use: alice-terminal --inline")


def shell_argv() -> list[str]:
    fish = shutil.which("fish")
    if not fish:
        raise LauncherError("fish is not installed", hint="pacman -S fish")
    return [fish, "--init-command", f"source {FISH_INIT}"]


def emulator_argv(name: str, path: str, shell: list[str]) -> list[str]:
    if name == "kitty":
        argv = [path, "--class", APP_ID, "--name", APP_ID, "--title", TITLE]
        user_conf = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "kitty" / "kitty.conf"
        if user_conf.is_file():
            argv += ["--config", str(user_conf)]
        argv += ["--config", str(KITTY_THEME)]
        test_socket = os.environ.get("ANE_LAUNCHER_TEST_KITTY_SOCKET")
        if test_socket:  # test harness only: lets automated tests type into the window
            argv += ["-o", "allow_remote_control=socket-only", "--listen-on", f"unix:{test_socket}"]
        else:
            argv += ["-o", "allow_remote_control=no"]
        return argv + shell
    if name == "foot":
        return [path, "--app-id", APP_ID, "--title", TITLE,
                "-o", "colors.background=0b0c0e", "-o", "colors.foreground=e9ecee", "-o", "pad=14x12"] + shell
    if name == "alacritty":
        return [path, "--class", APP_ID, "--title", TITLE,
                "-o", 'colors.primary.background="#0b0c0e"', "-o", 'colors.primary.foreground="#e9ecee"',
                "-e"] + shell
    if name == "wezterm":
        return [path, "start", "--class", APP_ID, "--"] + shell
    if name == "ghostty":
        return [path, f"--class={APP_ID}", f"--title={TITLE}", "-e"] + shell
    if name == "konsole":
        return [path, "-e"] + shell
    return [path, "-class", APP_ID, "-T", TITLE, "-e"] + shell


def shell_env(settings: Settings, kind: str) -> dict[str, str]:
    env = dict(SAFETY_ENV)
    env.update({
        "ALICE_TERMINAL_KIND": kind,
        "ALICE_LAUNCHER_BIN": str(BIN.parent),
        "ALICE_RUNTIME_DIR": str(settings.runtime_dir),
        "ALICE_STATE_DIR": str(settings.state_dir),
        "ALICE_WEB_URL": settings.url,
    })
    if settings.instance:
        env["ANE_LAUNCHER_INSTANCE"] = settings.instance
    for key in ("ANE_LAUNCHER_PORT", "ANE_LAUNCHER_MODE", "ANE_LAUNCHER_PRIVACY"):
        if key in os.environ:
            env[key] = os.environ[key]
    return env


def has_display() -> bool:
    return bool(os.environ.get("WAYLAND_DISPLAY") or os.environ.get("DISPLAY"))


def launch_managed(settings: Settings) -> dict:
    """Start the one managed window as a systemd service. Returns its record."""
    name, path = detect(settings.terminal)
    argv = emulator_argv(name, path, shell_argv())
    env = {k: os.environ[k] for k in GUI_ENV + PASS_ENV if os.environ.get(k)}
    env.update(shell_env(settings, "managed"))
    settings.terminal_log.touch(mode=0o600, exist_ok=True)
    unit = settings.terminal_unit
    if systemd.show(unit).get("ActiveState") == "failed":
        systemd.reset_failed(unit)
    systemd.run_service(
        unit, argv, f"Alice Terminal (managed) {settings.marker}", env,
        {
            # SIGTERM only kitty; it hangs up its shells itself. Leftovers get SIGKILL after 5 s.
            "KillMode": "mixed",
            "TimeoutStopSec": "5",
            "StandardOutput": f"append:{settings.terminal_log}",
            "StandardError": f"append:{settings.terminal_log}",
        },
        workdir=Path.home(),
    )
    # The window must survive its first second: a missing display makes emulators exit at once.
    deadline = time.monotonic() + 1.2
    props = systemd.show(unit)
    while time.monotonic() < deadline:
        props = systemd.show(unit)
        if not systemd.is_running(props):
            break
        time.sleep(0.15)
    if not systemd.is_running(props):
        last = "\n    ".join(tail(settings.terminal_log, 6))
        raise LauncherError(f"{name} exited right after start", hint=f"terminal log:\n    {last}" if last else None)
    pid = int(props["MainPID"])
    return {"unit": unit, "invocation_id": props.get("InvocationID"), "pid": pid,
            "starttime": procs.starttime(pid), "emulator": name}


def launch_standalone(settings: Settings, cwd: str | None = None) -> int:
    """Open an independent Alice Terminal window. Not tracked, never closed by alice-off."""
    name, path = detect(settings.terminal)
    argv = emulator_argv(name, path, shell_argv())
    env = dict(os.environ)
    env.update(shell_env(settings, "standalone"))
    if systemd.available() and shutil.which("systemd-run"):
        scope = f"alice-terminal-{settings.instance + '-' if settings.instance else ''}{uuid.uuid4().hex[:8]}.scope"
        argv = ["systemd-run", "--user", "--scope", "--quiet", "--collect", f"--unit={scope}",
                "--description=Alice Terminal (standalone)", "--"] + argv
    proc = subprocess.Popen(argv, cwd=cwd or os.getcwd(), env=env, start_new_session=True,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(0.6)
    if proc.poll() not in (None, 0):
        raise LauncherError(f"{name} exited immediately (status {proc.returncode})",
                            hint="check that a graphical session is available, or use: alice-terminal --inline")
    return proc.pid


def exec_inline(settings: Settings) -> None:
    env = dict(os.environ)
    env.update(shell_env(settings, "inline"))
    argv = shell_argv()
    os.execvpe(argv[0], argv, env)


def open_browser(settings: Settings) -> None:
    """Open the web UI in the default browser, detached into its own scope (outside any ANE cgroup)."""
    override = os.environ.get("ANE_LAUNCHER_BROWSER_CMD")  # test harness / custom browser
    own = shutil.which("untitled-echo") if not override and not settings.instance and settings.port == DEFAULT_PORT else None
    argv = [own] if own else [override or "xdg-open", settings.url]
    if not override and not shutil.which("xdg-open"):
        raise LauncherError("xdg-open is not installed", hint=f"open {settings.url} manually")
    if systemd.available():
        argv = ["systemd-run", "--user", "--scope", "--quiet", "--collect",
                f"--unit=ane-launcher-browser-{uuid.uuid4().hex[:8]}.scope", "--"] + argv
    subprocess.Popen(argv, start_new_session=True, stdin=subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def focus(pid: int) -> None:
    """Best effort: raise the existing managed window on Hyprland instead of opening a second one."""
    if os.environ.get("HYPRLAND_INSTANCE_SIGNATURE") and shutil.which("hyprctl"):
        subprocess.run(["hyprctl", "dispatch", "focuswindow", f"pid:{pid}"], capture_output=True, timeout=5)
