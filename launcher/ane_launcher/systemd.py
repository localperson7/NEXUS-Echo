"""Thin wrapper around `systemctl --user` / `systemd-run --user`. User units only, never system units."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

from .common import LauncherError

PROPS = (
    "LoadState", "ActiveState", "SubState", "MainPID", "InvocationID", "Description",
    "ControlGroup", "Result", "ExecMainStatus", "ActiveEnterTimestampMonotonic",
)


def available() -> bool:
    if not (shutil.which("systemctl") and shutil.which("systemd-run")):
        return False
    try:
        r = subprocess.run(["systemctl", "--user", "show", "--property=Version"],
                           capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return False
    return r.returncode == 0 and r.stdout.startswith("Version=")


def require() -> None:
    if not available():
        raise LauncherError(
            "systemd --user is not reachable from this session",
            hint="the launcher keeps services in user units; log in to a normal desktop session and retry",
        )


def show(unit: str) -> dict[str, str]:
    args = ["systemctl", "--user", "show", unit] + [f"--property={p}" for p in PROPS]
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError) as e:
        raise LauncherError(f"systemctl --user show {unit} failed: {e}") from e
    props: dict[str, str] = {}
    for line in r.stdout.splitlines():
        key, _, value = line.partition("=")
        props[key] = value
    return props


def is_running(props: dict[str, str]) -> bool:
    return props.get("ActiveState") in {"active", "activating", "reloading"} and int(props.get("MainPID") or 0) > 0


def reset_failed(unit: str) -> None:
    subprocess.run(["systemctl", "--user", "reset-failed", unit], capture_output=True, timeout=10)


def run_service(unit: str, argv: list[str], description: str, env: dict[str, str],
                properties: dict[str, str], workdir: Path | None = None) -> None:
    args = ["systemd-run", "--user", "--quiet", "--collect", f"--unit={unit}", f"--description={description}"]
    if workdir:
        args.append(f"--working-directory={workdir}")
    for key, value in properties.items():
        args.append(f"--property={key}={value}")
    for key, value in env.items():
        args.append(f"--setenv={key}={value}")
    args.append("--")
    args += argv
    r = subprocess.run(args, capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        raise LauncherError(f"systemd-run could not start {unit}: {r.stderr.strip() or r.returncode}")


def run_timer(unit: str, delay: str, argv: list[str], description: str, env: dict[str, str]) -> None:
    args = ["systemd-run", "--user", "--quiet", "--collect", f"--unit={unit}", f"--on-active={delay}",
            "--timer-property=AccuracySec=100ms", f"--description={description}"]
    for key, value in env.items():
        args.append(f"--setenv={key}={value}")
    args.append("--")
    args += argv
    r = subprocess.run(args, capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        raise LauncherError(f"systemd-run could not schedule {unit}: {r.stderr.strip() or r.returncode}")


def stop(unit: str, timeout: float = 30.0) -> None:
    """Stop exactly this unit. systemd signals only the processes inside the unit's own cgroup."""
    r = subprocess.run(["systemctl", "--user", "stop", unit], capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise LauncherError(f"systemctl --user stop {unit} failed: {r.stderr.strip() or r.returncode}")
