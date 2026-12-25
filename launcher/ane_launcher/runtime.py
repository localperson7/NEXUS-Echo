"""Inspection and the four service commands: on, off, restart, status.

Ownership rule: a process is managed only when it runs inside a transient user unit whose name is
this launcher's and whose description carries this checkout's marker. Shutdown stops those units
by name (systemd then signals only their own cgroups). Nothing is ever matched by process name.
"""

from __future__ import annotations

import json
import os
import signal
import sys
import time
import uuid
from dataclasses import asdict, dataclass, field, replace

from . import builds, device, probe, procs, speaker, systemd, terminal
from .common import (BACKEND_BIN, BIN, DIST_DIR, EXIT_CONFLICT, EXIT_OK, EXIT_START_FAILED,
                     EXIT_UNHEALTHY, REPO, SAFETY_ENV, AUDIO_KEYS, OWNER_GRANTS, LauncherError, Lock, Out, Settings,
                     STUDIO_GRANTS, backend_flags, flag_problems, health_problem, studio_allowed,
                     clear_session, ensure_dirs, load_session, log, save_session, short_home, tail)

WATCHED_PORTS = (8787, 8796, 5173)
EMULATOR_NAMES = set(terminal.EMULATORS)


@dataclass
class Backend:
    state: str = "stopped"  # running | starting | unhealthy | stopped | conflict
    managed: bool = False
    pid: int | None = None
    starttime: int | None = None
    invocation_id: str | None = None
    cgroup: str | None = None
    exe: str | None = None
    exe_replaced: bool = False
    record: str = "none"  # verified | recovered | none
    health: dict | None = None
    env_flags: dict = field(default_factory=dict)
    listeners: list = field(default_factory=list)
    problems: list = field(default_factory=list)
    conflict: str | None = None
    last_result: str | None = None
    binary: str = "fresh"  # missing | stale | fresh
    mode: str | None = None  # demo | live — what the running backend really does


@dataclass
class Frontend:
    build: str = "missing"  # missing | stale | fresh
    built_at: float | None = None
    served: bool | None = None
    problem: str | None = None


@dataclass
class Term:
    state: str = "closed"  # open | closed | foreign
    pid: int | None = None
    starttime: int | None = None
    invocation_id: str | None = None
    cgroup: str | None = None
    emulator: str | None = None
    record: str = "none"


@dataclass
class Snapshot:
    overall: str = "STOPPED"
    mode: str = "demo"
    url: str = ""
    backend: Backend = field(default_factory=Backend)
    frontend: Frontend = field(default_factory=Frontend)
    terminal: Term = field(default_factory=Term)
    unmanaged: list = field(default_factory=list)
    ports: dict = field(default_factory=dict)


# ---------------------------------------------------------------- inspection


def _monotonic_us() -> int:
    return int(time.clock_gettime(time.CLOCK_MONOTONIC) * 1_000_000)


def _owner_text(pid: int) -> str:
    d = procs.describe(pid)
    where = f", cwd {short_home(d['cwd'])}" if d.get("cwd") else ""
    return f"PID {pid} ({d['cmd']}{where})"


def _describe_listeners(listeners) -> list[str]:
    out = []
    for l in listeners:
        owners = ", ".join(_owner_text(p) for p in l.owners) if l.owners else "owner not visible (another user or root)"
        out.append(f"{l.address}:{l.port} ← {owners}")
    return out


def running_port(settings: Settings) -> int | None:
    """The real port of the running managed backend, read from its own environment (ANE_BIND).
    None when no managed backend runs. Works whatever port the calling shell would choose."""
    props = systemd.show(settings.backend_unit)
    if not systemd.is_running(props) or settings.marker not in props.get("Description", ""):
        return None
    bind = procs.env_values(int(props["MainPID"]), {"ANE_BIND"}).get("ANE_BIND") or ""
    host, _, port = bind.rpartition(":")
    return int(port) if host == "127.0.0.1" and port.isdigit() else None


def attach(settings: Settings) -> Settings:
    """Settings that point at the running session: a backend started on 8788 stays on 8788 for
    every later command, even from a shell that does not set ANE_LAUNCHER_PORT."""
    port = running_port(settings)
    if port and port != settings.port:
        return replace(settings, port=port)
    return settings


def inspect(settings: Settings, session: dict | None = None, deep: bool = True) -> Snapshot:
    session = load_session(settings) if session is None else session
    snap = Snapshot(mode=settings.mode, url=settings.url)
    ours: set[str] = set()

    # -- backend
    b = snap.backend
    b.binary = builds.backend_state()
    props = systemd.show(settings.backend_unit)
    blocking = [l for l in procs.listeners(settings.port) if procs.blocks_loopback(l)]
    b.listeners = _describe_listeners(blocking)
    if props.get("ActiveState") == "failed":
        b.last_result = props.get("Result") or "failed"
    if systemd.is_running(props):
        if settings.marker not in props.get("Description", ""):
            b.state = "conflict"
            b.conflict = (f"unit {settings.backend_unit} exists but was not started by this launcher checkout "
                          f"(description: {props.get('Description')!r})")
        else:
            b.managed = True
            b.pid = int(props["MainPID"])
            b.starttime = procs.starttime(b.pid)
            b.invocation_id = props.get("InvocationID")
            b.cgroup = props.get("ControlGroup") or procs.cgroup(b.pid)
            if b.cgroup:
                ours.add(b.cgroup)
            rec = session.get("backend") or {}
            verified = rec.get("invocation_id") == b.invocation_id and rec.get("starttime") == b.starttime
            b.record = "verified" if verified else "recovered"
            raw_exe = procs.exe(b.pid) or ""
            b.exe = procs.exe_path(b.pid)
            b.exe_replaced = raw_exe.endswith(" (deleted)")
            if b.exe != str(BACKEND_BIN):
                b.problems.append(f"main process runs {b.exe}, expected {BACKEND_BIN}")
            # The sink and volume appear only when the owner approved audio playback.
            b.env_flags = {k: v for k, v in procs.env_values(b.pid, set(SAFETY_ENV) | set(AUDIO_KEYS)).items()
                           if v is not None or k in SAFETY_ENV}
            unsafe = flag_problems(settings, b.env_flags)
            if unsafe:
                b.problems.append("unexpected authorization flags: " + ", ".join(unsafe))
            owners = {o for l in blocking for o in l.owners}
            foreign = sorted(o for o in owners if procs.cgroup(o) != b.cgroup)
            if foreign or any(not l.owners for l in blocking):
                b.state = "conflict"
                b.conflict = f"port {settings.port} is held by a process outside the managed unit"
            elif not blocking:
                started = int(props.get("ActiveEnterTimestampMonotonic") or 0)
                young = started and _monotonic_us() - started < 20_000_000
                b.state = "starting" if young else "unhealthy"
                b.problems.append(f"not listening on 127.0.0.1:{settings.port}")
            elif deep:
                health, why = probe.health(settings.port)
                if health is None:
                    b.problems.append(why)
                else:
                    b.health = health
                    problem = health_problem(settings, health)
                    if problem:
                        b.problems.append(problem)
                    b.mode = "live" if health.get("device_configured") else "demo"
                    recorded = rec.get("mode") if verified else None
                    if recorded and recorded != b.mode:
                        b.problems.append(f"started in {recorded} mode, but the backend reports {b.mode} mode")
                    routing = probe.api_routing(settings.port)
                    if routing:
                        b.problems.append(routing)
                b.state = "unhealthy" if b.problems else "running"
            else:
                b.state = "unhealthy" if b.problems else "running"
            if b.mode is None and verified:
                b.mode = rec.get("mode")
    else:
        b.state = "stopped"
        if blocking:
            b.state = "conflict"
            kinds = []
            for l in blocking:
                for p in l.owners:
                    base = os.path.basename(procs.exe_path(p) or "")
                    kinds.append("an unmanaged ANE backend" if base == "ane-backend" else "an unrelated program")
            if deep and not kinds:
                health, _ = probe.health(settings.port, timeout=1.0)
                kinds.append("an ANE backend of unknown origin" if health else "an unidentified listener")
            what = kinds[0] if kinds else "an unidentified listener"
            b.conflict = f"port {settings.port} is already in use by {what}; the launcher will not adopt or stop it"

    # -- frontend
    f = snap.frontend
    f.build = builds.frontend_state()
    f.built_at = builds.frontend_built_at()
    if b.state == "running" and deep:
        f.problem = probe.frontend_served(settings.port)
        f.served = f.problem is None

    # -- managed terminal
    t = snap.terminal
    tprops = systemd.show(settings.terminal_unit)
    if systemd.is_running(tprops):
        if settings.marker not in tprops.get("Description", ""):
            t.state = "foreign"
        else:
            t.state = "open"
            t.pid = int(tprops["MainPID"])
            t.starttime = procs.starttime(t.pid)
            t.invocation_id = tprops.get("InvocationID")
            t.cgroup = tprops.get("ControlGroup") or procs.cgroup(t.pid)
            if t.cgroup:
                ours.add(t.cgroup)
            t.emulator = os.path.basename(procs.exe_path(t.pid) or "") or None
            rec = session.get("terminal") or {}
            ok = rec.get("invocation_id") == t.invocation_id and rec.get("starttime") == t.starttime
            t.record = "verified" if ok else "recovered"

    # -- everything else that looks like ANE (reported, never touched)
    snap.unmanaged = procs.ane_like_processes(ours)
    for port in sorted(set(WATCHED_PORTS) | {settings.port}):
        found = [l for l in procs.listeners(port) if procs.blocks_loopback(l) or port != settings.port]
        if found:
            snap.ports[str(port)] = _describe_listeners(found)

    # -- overall
    snap.mode = b.mode or settings.mode
    if b.state == "conflict" or t.state == "foreign":
        snap.overall = "CONFLICT"
    elif b.state == "running" and (f.served or not deep):
        snap.overall = "RUNNING"
    elif b.state == "stopped" and t.state == "closed":
        snap.overall = "STOPPED"
    else:
        snap.overall = "PARTIAL"
    return snap


def _caller_inside(t: Term) -> bool:
    """Is this command running inside the managed window? kitty moves each shell it spawns into its
    own systemd scope, so the cgroup alone cannot tell; the process ancestry (PID + start time) can."""
    mine = procs.cgroup(os.getpid())
    if t.cgroup and mine and (mine == t.cgroup or mine.startswith(t.cgroup + "/")):
        return True
    return bool(t.pid) and procs.has_ancestor(os.getpid(), t.pid, t.starttime)


def _record(snap: Snapshot) -> dict:
    """Session record rebuilt from verified live state (drops stale entries)."""
    data: dict = {}
    b, t = snap.backend, snap.terminal
    if b.managed and b.pid:
        data["backend"] = {"invocation_id": b.invocation_id, "pid": b.pid, "starttime": b.starttime}
    if t.state == "open":
        data["terminal"] = {"invocation_id": t.invocation_id, "pid": t.pid, "starttime": t.starttime,
                            "emulator": t.emulator}
    return data


# ---------------------------------------------------------------- start helpers


def _backend_env(settings: Settings, mode: str = "demo",
                 disc: device.Discovery | None = None) -> tuple[dict[str, str], dict[str, str]]:
    env = backend_flags(settings, mode)
    env.update({
        "ANE_BIND": f"127.0.0.1:{settings.port}",
        "ANE_STATIC_DIR": str(DIST_DIR),
        "ANE_LAUNCHER_MANAGED": "1",
    })
    props = {
        "Restart": "no",
        "KillMode": "control-group",
        "TimeoutStopSec": "25",
        "NoNewPrivileges": "yes",
        "StandardOutput": f"append:{settings.backend_log}",
        "StandardError": f"append:{settings.backend_log}",
    }
    if mode == "live":
        if disc is None or not disc.found:
            raise LauncherError("live mode needs an approved speaker configuration")
        # A launcher-owned copy with the device settings only (see device.py). The address is
        # never put on a command line or into the unit's environment.
        env["ANE_CONFIG"] = str(device.write_runtime_config(settings, disc))
        # The file decides where the speaker is; stray manager variables must not override it.
        props["UnsetEnvironment"] = " ".join(device.DEVICE_KEYS)
    else:
        env["ANE_CONFIG"] = str(settings.runtime_dir / "demo-mode.no-config")  # deliberately absent
        env["ANE_DEVICE_HOST"] = ""  # no speaker: nothing is probed
    return env, props


def _rotate(path) -> None:
    try:
        if path.stat().st_size > 5_000_000:
            os.replace(path, path.with_suffix(path.suffix + ".1"))
    except FileNotFoundError:
        pass


def _start_backend(settings: Settings, mode: str, disc: device.Discovery | None) -> None:
    env, props = _backend_env(settings, mode, disc)
    _rotate(settings.backend_log)
    fd = os.open(settings.backend_log, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_CLOEXEC, 0o600)
    with os.fdopen(fd, "a", encoding="utf-8") as fh:
        fh.write(f"\n=== ane-launcher start {time.strftime('%Y-%m-%d %H:%M:%S')} mode={mode} "
                 f"port={settings.port} ===\n")
    unit = settings.backend_unit
    if systemd.show(unit).get("ActiveState") == "failed":
        systemd.reset_failed(unit)
    systemd.run_service(unit, [str(BACKEND_BIN)], f"Untitled Echo backend {settings.marker}",
                        env, props, workdir=REPO / "backend")
    log(settings, f"started {unit} mode={mode} port={settings.port}")


def _wait_ready(settings: Settings, timeout: float = 20.0) -> Snapshot:
    deadline = time.monotonic() + timeout
    while True:
        snap = inspect(settings, deep=True)
        b = snap.backend
        if b.state == "running":
            for key, field in STUDIO_GRANTS.items():
                if studio_allowed(settings, b.mode, key) and (
                    b.env_flags.get(f"ANE_{key}") != "1" or (b.health or {}).get(field) is not True
                ):
                    raise LauncherError(f"backend did not apply scoped grant {key}", EXIT_START_FAILED)
            return snap
        if b.state in {"stopped", "conflict"} or time.monotonic() > deadline:
            last = tail(settings.backend_log, 8)
            detail = b.conflict or "; ".join(b.problems) or (f"unit ended ({b.last_result})" if b.last_result else "not ready")
            raise LauncherError(f"backend did not become ready: {detail}", EXIT_START_FAILED,
                                hint="backend log:\n    " + "\n    ".join(last) if last else None)
        time.sleep(0.25)


def _stop_unit(settings: Settings, unit: str, pid: int | None, start: int | None) -> None:
    offset = None
    if unit == settings.backend_unit and pid:
        keys = {f"ANE_{key}" for key in STUDIO_GRANTS}
        if "1" in procs.env_values(pid, keys).values():
            try:
                offset = settings.backend_log.stat().st_size
            except FileNotFoundError:
                offset = 0
    systemd.stop(unit)
    deadline = time.monotonic() + 5
    while pid and procs.alive(pid, start) and time.monotonic() < deadline:
        time.sleep(0.1)
    if pid and procs.alive(pid, start):
        raise LauncherError(f"{unit} reported stopped but PID {pid} is still alive")
    log(settings, f"stopped {unit} pid={pid}")
    if offset is not None:
        try:
            with settings.backend_log.open("rb") as backend_log:
                backend_log.seek(offset)
                released = b"ane-backend: stopping; clock released=true, ring released=true" in backend_log.read()
        except OSError:
            released = False
        if not released:
            raise LauncherError("backend stopped without confirming release of the clock and ring",
                                hint="check the speaker and alice logs backend before starting it again")


def _report_conflict(settings: Settings, snap: Snapshot, out: Out) -> None:
    b = snap.backend
    out.err(f"Conflict: {b.conflict or 'a unit with the launcher name belongs to someone else'}")
    for line in b.listeners:
        out.line(f"    listener  {line}")
    if snap.terminal.state == "foreign":
        out.line(f"    unit {settings.terminal_unit} is not owned by this launcher checkout")
    out.line("")
    out.line("  Nothing was stopped or adopted. To resolve it manually:")
    out.line(f"    • stop that program yourself (for a dev.sh session: press Ctrl+C in its terminal), or")
    out.line(f"    • run the launcher on another port: ANE_LAUNCHER_PORT=8788 alice-on")
    out.line(f"      (or PORT=8788 in {short_home(settings.config_file)})")


class _Interrupted(Exception):
    pass


def _raise_interrupt(signum, frame):
    raise _Interrupted()


# ---------------------------------------------------------------- the shared "make it so" path


def _speaker_report(out: Out, sp: speaker.Speaker) -> None:
    if sp.state == "CONNECTED":
        out.ok(f"Speaker CONNECTED  {out.dim(sp.detail)}")
    elif sp.state == "DEMO":
        out.info(f"Speaker DEMO — {sp.detail}")
    else:
        out.warn(f"Speaker {sp.state} — {sp.detail}")
        out.line("    " + out.dim("the web UI and Alice Terminal keep running; the panel re-checks every 15 s"))


def _open_browser(settings: Settings, out: Out, session: dict, announce: str = "Browser opened") -> bool:
    if not (terminal.has_display() or os.environ.get("ANE_LAUNCHER_BROWSER_CMD")):
        out.warn(f"no graphical session — open {settings.url} yourself")
        return False
    try:
        terminal.open_browser(settings)
    except LauncherError as e:
        out.warn(f"browser not opened: {e}" + (f" ({e.hint})" if e.hint else ""))
        return False
    session["browser_opened_at"] = time.time()
    out.ok(announce)
    return True


@dataclass
class Result:
    changes: int
    settings: Settings
    speaker: speaker.Speaker | None = None


def _converge(settings: Settings, out: Out, snap: Snapshot, opts: dict, restart: bool = False) -> Result:
    """Start only what is missing. Returns the number of changes and the settings it ended on."""
    session = load_session(settings)
    changes = 0
    b = snap.backend
    disc = device.discover(settings)

    if b.state == "starting":
        out.step("backend is still starting — waiting for it")
        snap = _wait_ready(settings)
        b = snap.backend
    if b.state == "unhealthy" and not restart:
        out.err("The managed backend is running but unhealthy:")
        for p in b.problems:
            out.line(f"    • {p}")
        for line in tail(settings.backend_log, 6):
            out.line(f"    log: {line}")
        out.line("  It was left as it is. Inspect with alice-status; replace it with alice-restart.")
        raise LauncherError("backend unhealthy", EXIT_UNHEALTHY)

    # Which mode a (re)started backend gets: --demo/--live, else live when an approved config exists.
    will_start = b.state == "stopped" or restart
    mode = device.target_mode(settings, disc) if will_start else (b.mode or "demo")
    if will_start:
        if mode == "live":
            out.ok(f"Speaker configuration found  {out.dim(disc.source_label)}")
            if disc.ignored:
                out.info(out.dim("ignored from that file (the launcher decides these): " + ", ".join(disc.ignored)))
        elif settings.mode == "auto":
            out.info("no approved speaker configuration — starting in demo mode"
                     + (f" ({disc.problem})" if disc.problem else ""))
    else:
        try:
            wanted = device.target_mode(settings, disc)
        except LauncherError:
            wanted = None
        if b.mode and wanted and b.mode != wanted:
            out.warn(f"the backend is running in {b.mode} mode, not {wanted} — alice-restart switches it"
                     + (" (an approved speaker configuration is available)" if wanted == "live" else ""))

    # A session keeps its port. Only alice-restart with an explicitly chosen port moves it.
    new_port = settings.port
    if settings.port_explicit and settings.requested_port != settings.port and b.managed:
        if restart:
            new_port = settings.requested_port
            if any(procs.blocks_loopback(l) for l in procs.listeners(new_port)):
                moved = replace(settings, port=new_port)
                _report_conflict(moved, inspect(moved, deep=True), out)
                raise LauncherError(f"port {new_port} is in use — the running backend was left on {settings.port}",
                                    EXIT_CONFLICT)
        else:
            out.warn(f"ANE already runs on port {settings.port}, not {settings.requested_port} — "
                     f"alice-restart moves it")

    # Build what is outdated before touching a running process, so a failed build changes nothing.
    if snap.frontend.build != "fresh":
        out.step(f"building frontend ({snap.frontend.build})")
        builds.build_frontend(settings)
        out.ok("Frontend built")
        snap.frontend.served = None  # re-verify against the new dist below
        changes += 1
    if b.binary != "fresh" and will_start:
        out.step(f"building backend ({b.binary}, release, offline)")
        builds.build_backend(settings)
        out.ok("Backend built")
        changes += 1
    elif b.binary != "fresh":
        out.warn("backend sources changed since this backend started — run alice-restart to apply them")

    started = False
    if restart and b.managed and b.state != "stopped":
        _stop_unit(settings, settings.backend_unit, b.pid, b.starttime)
        out.ok("Backend stopped")
        b.state = "stopped"
        if new_port != settings.port:
            settings = replace(settings, port=new_port)
            snap.frontend.served = None
    if b.state == "stopped":
        if any(procs.blocks_loopback(l) for l in procs.listeners(settings.port)):
            fresh = inspect(settings, deep=True)
            _report_conflict(settings, fresh, out)
            raise LauncherError("port conflict", EXIT_CONFLICT)
        old_int = signal.signal(signal.SIGINT, _raise_interrupt)
        old_term = signal.signal(signal.SIGTERM, _raise_interrupt)
        try:
            _start_backend(settings, mode, disc)
            started = True
            snap = _wait_ready(settings)
            if snap.backend.mode != mode:
                raise LauncherError(f"backend started, but reports {snap.backend.mode} mode instead of {mode}",
                                    EXIT_START_FAILED)
        except (_Interrupted, LauncherError) as e:
            if started:
                props = systemd.show(settings.backend_unit)
                if systemd.is_running(props) and settings.marker in props.get("Description", ""):
                    pid = int(props["MainPID"])
                    _stop_unit(settings, settings.backend_unit, pid, procs.starttime(pid))
                    out.warn("stopped the half-started backend")
            if isinstance(e, _Interrupted):
                raise LauncherError("interrupted — nothing is left half-running", 130) from None
            raise
        finally:
            signal.signal(signal.SIGINT, old_int)
            signal.signal(signal.SIGTERM, old_term)
        b = snap.backend
        session["backend"] = {"invocation_id": b.invocation_id, "pid": b.pid, "starttime": b.starttime,
                              "unit": settings.backend_unit, "port": settings.port, "mode": mode,
                              "started_at": time.time()}
        save_session(settings, session)
        out.ok(f"Backend {'restarted' if restart else 'started'}  "
               + out.dim(f"PID {b.pid} · 127.0.0.1:{settings.port} · {mode} mode · {_access(settings, mode)}"))
        changes += 1
    if snap.frontend.served is None:
        snap = inspect(settings, deep=True)
    if not snap.frontend.served:
        raise LauncherError(f"frontend is not served correctly: {snap.frontend.problem}", EXIT_UNHEALTHY,
                            hint="run alice-status for details")
    if started or changes:
        out.ok("Frontend ready  " + out.dim("index, bundle and API routing verified"))

    # -- speaker: a bounded, read-only attempt through the backend. Never restarts anything.
    sp = None
    if snap.backend.mode == "live":
        if started:
            out.step("connecting to the speaker (read-only)…")
            sp = speaker.connect(settings.port)
        else:
            sp = speaker.check(settings.port, timeout=3.0)
        _speaker_report(out, sp)

    # -- browser: once per launcher session (alice-on … alice-off), or whenever alice web asks.
    if opts.get("force_browser"):
        if _open_browser(settings, out, session, announce=f"Opening {settings.url}"):
            changes += 1
    elif opts.get("browser", settings.open_browser) and not session.get("browser_opened_at"):
        if _open_browser(settings, out, session):
            changes += 1

    # -- managed terminal: exactly one per session
    t = snap.terminal
    if opts.get("terminal", settings.open_terminal):
        if t.state == "open":
            terminal.focus(t.pid)
        elif t.state == "foreign":
            out.warn(f"{settings.terminal_unit} belongs to someone else — no managed terminal opened")
        elif not terminal.has_display():
            out.warn("no graphical session — Alice Terminal not opened (use alice-terminal --inline)")
        else:
            try:
                rec = terminal.launch_managed(settings)
                session["terminal"] = rec
                out.ok(f"Alice Terminal opened  {out.dim(rec['emulator'] + ' · PID ' + str(rec['pid']))}")
                changes += 1
            except LauncherError as e:
                out.warn(f"Alice Terminal not opened: {e}" + (f"\n    {e.hint}" if e.hint else ""))

    final = inspect(settings, deep=False)
    record = _record(final)
    if "backend" in record:
        prev = session.get("backend") or {}
        same = prev.get("invocation_id") == record["backend"]["invocation_id"]
        record["backend"].update({
            "unit": settings.backend_unit, "port": settings.port,
            "mode": prev.get("mode") if same and prev.get("mode") else (snap.backend.mode or mode),
            "started_at": prev.get("started_at") if same and prev.get("started_at") else time.time(),
        })
    if session.get("browser_opened_at"):
        record["browser_opened_at"] = session["browser_opened_at"]
    save_session(settings, record)
    return Result(changes, settings, sp)


# ---------------------------------------------------------------- commands


def cmd_on(settings: Settings, out: Out, opts: dict) -> int:
    systemd.require()
    ensure_dirs(settings)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)  # closing the launching shell must not abort a start
    with Lock(settings, out):
        settings = attach(settings)
        snap = inspect(settings, deep=True)
        if snap.overall == "CONFLICT":
            _report_conflict(settings, snap, out)
            return EXIT_CONFLICT
        disc = device.discover(settings)
        if device.target_mode(settings, disc) == "live":
            connected = device.adb_connect(settings, disc)
            if connected:
                out.ok("Speaker connected over ADB")
            elif connected is False:
                out.warn("adb connect did not reach the speaker; the panel starts without telemetry")
        res = _converge(settings, out, snap, opts)
    if res.changes == 0:
        out.ok("ANE is already running  " + out.dim(res.settings.url))
    else:
        out.ok(f"Untitled Echo is ready  {out.violet(res.settings.url)}")
    _notes(snap, out, res.settings)
    return EXIT_OK


def cmd_restart(settings: Settings, out: Out, opts: dict) -> int:
    systemd.require()
    ensure_dirs(settings)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    with Lock(settings, out):
        settings = attach(settings)
        snap = inspect(settings, deep=True)
        if snap.overall == "CONFLICT":
            _report_conflict(settings, snap, out)
            return EXIT_CONFLICT
        if snap.overall == "STOPPED":
            out.info("ANE is not running — alice-restart performs a normal alice-on")
            res = _converge(settings, out, snap, opts)
        else:
            res = _converge(settings, out, snap, opts, restart=True)
    out.ok(f"Untitled Echo restarted  {out.violet(res.settings.url)}")
    return EXIT_OK


def cmd_web(settings: Settings, out: Out, opts: dict) -> int:
    """Open (or reopen) the web panel of the managed session. Starts ANE only when it is not running."""
    systemd.require()
    ensure_dirs(settings)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    with Lock(settings, out):
        settings = attach(settings)
        snap = inspect(settings, deep=True)
        if snap.overall == "CONFLICT":
            _report_conflict(settings, snap, out)
            return EXIT_CONFLICT
        if snap.overall == "RUNNING":
            # Healthy: backend identity, API routing, page and bundle were all just verified.
            out.ok("ANE is running  " + out.dim(f"{snap.backend.mode or '?'} mode · PID {snap.backend.pid}"))
            if settings.port_explicit and settings.requested_port != settings.port:
                out.info(f"this session runs on port {settings.port} (not {settings.requested_port})")
            session = load_session(settings)
            if not _open_browser(settings, out, session, announce=f"Opening {settings.url}"):
                out.line(f"  {settings.url}")
                return EXIT_OK
            record = _record(inspect(settings, deep=False))
            prev = session.get("backend") or {}
            if "backend" in record and prev.get("invocation_id") == record["backend"]["invocation_id"]:
                record["backend"] = {**prev, **record["backend"]}
            record["browser_opened_at"] = session["browser_opened_at"]
            save_session(settings, record)
            return EXIT_OK
        out.info("ANE is not running — starting it (same as alice-on)" if snap.overall == "STOPPED"
                 else "ANE is partially running — starting what is missing")
        res = _converge(settings, out, snap, dict(opts, force_browser=True))
    out.ok(f"Untitled Echo is ready  {out.violet(res.settings.url)}")
    return EXIT_OK


def cmd_off(settings: Settings, out: Out, opts: dict) -> int:
    systemd.require()
    ensure_dirs(settings)
    with Lock(settings, out):
        settings = attach(settings)
        snap = inspect(settings, deep=False)
        b, t = snap.backend, snap.terminal
        stop_backend = b.managed
        close_terminal = t.state == "open"
        if not stop_backend and not close_terminal:
            clear_session(settings)
            out.ok("ANE is already stopped")
            _notes(snap, out, settings)
            return EXIT_OK
        out.line("Stopping Untitled Echo...")
        if stop_backend:
            _stop_unit(settings, settings.backend_unit, b.pid, b.starttime)
            out.ok("Backend stopped")
        if close_terminal:
            if _caller_inside(t):
                # We are running inside that window. Closing it now would kill this very command,
                # so a short-lived timer outside the window's cgroup closes it once we have returned.
                env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}
                if settings.instance:
                    env["ANE_LAUNCHER_INSTANCE"] = settings.instance
                systemd.run_timer(f"{settings.prefix}-close-{uuid.uuid4().hex[:8]}", "1500ms",
                                  [sys.executable, str(BIN), "_close-terminal", t.invocation_id or ""],
                                  f"Close managed Alice Terminal {settings.marker}", env)
                out.ok("Managed Alice Terminal will close in a moment")
            else:
                _stop_unit(settings, settings.terminal_unit, t.pid, t.starttime)
                out.ok("Managed Alice Terminal closed")
        clear_session(settings)
    out.ok("ANE services stopped.")
    _notes(snap, out, settings)
    return EXIT_OK


def cmd_close_terminal(settings: Settings, out: Out, invocation_id: str) -> int:
    """Timer target used by alice-off inside the managed window. Closes that window only."""
    with Lock(settings, out, timeout=60):
        props = systemd.show(settings.terminal_unit)
        if (systemd.is_running(props) and props.get("InvocationID") == invocation_id
                and settings.marker in props.get("Description", "")):
            pid = int(props["MainPID"])
            _stop_unit(settings, settings.terminal_unit, pid, procs.starttime(pid))
    return EXIT_OK


def _notes(snap: Snapshot, out: Out, settings: Settings) -> None:
    if snap.unmanaged:
        out.info(f"{len(snap.unmanaged)} unmanaged ANE-like process(es) left untouched — see alice-status")


# ---------------------------------------------------------------- status


STATE_WORD = {"running": "HEALTHY", "starting": "STARTING", "unhealthy": "UNHEALTHY",
              "stopped": "STOPPED", "conflict": "CONFLICT"}


def _access(settings: Settings, mode: str | None) -> str:
    scopes = [label for key, label in (("CLOCK_DIM", "clock brightness"), ("RGB_PRESET", "RGB preset"), ("RGB_WRITES", "ring colours"))
              if studio_allowed(settings, mode, key)]
    if scopes:
        return "scoped writes · " + ", ".join(scopes)
    if mode == "live" and settings.audio:
        return "audio playback to the station approved · other hardware writes off"
    return "read-only"


def _audio_text(settings: Settings, b: Backend) -> str:
    """The audio permission as the owner approved it and as the running backend has it."""
    if not settings.audio:
        return "OFF · not approved in launcher.conf (AUDIO_PLAYBACK=1, AUDIO_BT_SINK=…)"
    approved = (f"station Bluetooth {settings.audio.address} · stream volume {settings.audio.volume}% · "
                "no fallback to other outputs")
    if not b.managed:
        return f"APPROVED in launcher.conf · {approved}"
    if b.env_flags.get("ANE_AUDIO_PLAYBACK") == "1":
        return f"AUTHORIZED · {approved}"
    if b.mode != "live":
        return f"OFF in {b.mode or 'this'} mode · approved for live mode · {approved}"
    return f"APPROVED, not active · alice-restart applies it · {approved}"


def _speech_text(settings: Settings, b: Backend) -> str:
    """Speak on Speaker in the station's own voice, as approved and as the backend has it."""
    if not settings.speech:
        return "OFF · not approved in launcher.conf (ALICE_SPEECH=1)"
    scope = "station's own speech service over ADB · nothing exposed on the LAN"
    if not b.managed:
        return f"APPROVED in launcher.conf · {scope}"
    if b.env_flags.get("ANE_ALICE_SPEECH") == "1":
        return f"AUTHORIZED · {scope}"
    if b.mode != "live":
        return f"OFF in {b.mode or 'this'} mode · approved for live mode"
    return "APPROVED, not active · alice-restart applies it"


def _mode_text(settings: Settings, b: Backend, disc: device.Discovery) -> str:
    if b.managed and b.mode:
        if b.mode == "live":
            return f"live ({_access(settings, 'live')}) — speaker from " + disc.source_label
        text = "demo — no speaker configured, the speaker is never contacted"
        if settings.mode == "auto" and disc.found:
            text += " · approved config found: alice-restart switches to live"
        return text
    try:
        wanted = device.target_mode(settings, disc)
    except LauncherError as e:
        return f"live requested, but: {e}"
    if wanted == "live":
        return f"{settings.mode} → live on next start ({_access(settings, 'live')}) — {disc.source_label}"
    return f"{settings.mode} → demo on next start" + (f" — {disc.problem}" if disc.problem else
                                                     " — no approved speaker configuration found")


def cmd_status(settings: Settings, out: Out, opts: dict) -> int:
    systemd.require()
    settings = attach(settings)
    snap = inspect(settings, deep=True)
    disc = device.discover(settings)
    sp = None
    if snap.backend.state == "running" and snap.backend.mode == "live":
        sp = speaker.check(settings.port, refresh=bool(opts.get("device")), timeout=4.0)
    if opts.get("json"):
        data = asdict(snap)
        data["speaker"] = asdict(sp) if sp else {
            "state": "DEMO" if snap.backend.mode == "demo" else "UNKNOWN",
            "detail": "no speaker configured" if snap.backend.mode == "demo" else "ANE backend not running"}
        data["device_config"] = {"found": disc.found, "source": disc.source_label, "problem": disc.problem,
                                 "ignored": disc.ignored}
        data["requested_mode"] = settings.mode
        data["audio_playback"] = {
            "approved": bool(settings.audio), "sink": settings.audio.sink if settings.audio else None,
            "volume": settings.audio.volume if settings.audio else None,
            "active": snap.backend.env_flags.get("ANE_AUDIO_PLAYBACK") == "1"}
        data["alice_speech"] = {"approved": settings.speech,
                                "active": snap.backend.env_flags.get("ANE_ALICE_SPEECH") == "1"}
        print(json.dumps(data, indent=2, default=str))
        return _status_code(snap)
    b, f, t = snap.backend, snap.frontend, snap.terminal
    tone = {"RUNNING": "38;2;126;224;181", "PARTIAL": "38;2;255;210;122", "STOPPED": "2",
            "CONFLICT": "38;2;255;107;139"}[snap.overall]

    def row(label: str, value: str) -> None:
        out.line(f"  {out.violet(label.ljust(16))} {value}")

    out.line(out.bold("Untitled Echo") + out.dim(" — launcher status"))
    row("ANE", out.paint(snap.overall, "1;" + tone))
    row("Mode", _mode_text(settings, snap.backend, disc))

    bline = STATE_WORD[b.state]
    if b.managed:
        bline += f"  PID {b.pid} · {settings.backend_unit} · record {b.record}"
    row("Backend", bline)
    if b.health:
        row("API health", f"ok · v{b.health.get('version')} · read_only={str(b.health.get('read_only')).lower()}"
                          f" · hardware_writes={str(b.health.get('hardware_writes')).lower()}"
                          f" · audio_playback={str(b.health.get('audio_playback')).lower()}"
                          " · routing ok" if b.state == "running" else "answering, but see problems")
    elif b.managed:
        row("API health", "no valid answer")
    else:
        row("API health", "—")
    for p in b.problems:
        row("", out.paint(f"problem: {p}", "38;2;255;210;122"))
    if b.conflict:
        row("", out.paint(f"conflict: {b.conflict}", "38;2;255;107;139"))
    if b.exe_replaced:
        row("", out.dim("binary was rebuilt after start — alice-restart applies the new build"))
    if b.last_result and not b.managed:
        row("", out.dim(f"previous managed run ended: {b.last_result}"))

    fb = {"fresh": "build fresh", "stale": "build outdated", "missing": "not built"}[f.build]
    if f.built_at and f.build != "missing":
        fb += time.strftime(" (%Y-%m-%d %H:%M)", time.localtime(f.built_at))
    if f.served:
        row("Frontend", f"READY · {fb} · served by the backend")
    elif b.state == "running":
        row("Frontend", f"NOT SERVED · {fb} · {f.problem}")
    else:
        row("Frontend", f"OFFLINE · {fb}")
    row("Web UI", settings.url + ("" if snap.overall == "RUNNING" else out.dim("  (not served by the launcher)")))
    if b.listeners:
        for line in b.listeners:
            row("Listener", line)
    else:
        row("Listener", out.dim(f"nothing on 127.0.0.1:{settings.port}"))
    if t.state == "open":
        row("Alice Terminal", f"OPEN · managed · {t.emulator} PID {t.pid} · record {t.record}")
    elif t.state == "foreign":
        row("Alice Terminal", out.paint(f"{settings.terminal_unit} belongs to someone else", "38;2;255;107;139"))
    else:
        row("Alice Terminal", "CLOSED (managed window)" + out.dim(" · standalone windows are not tracked"))
    flags = b.env_flags
    others = sorted(k for k in SAFETY_ENV if k not in OWNER_GRANTS)
    if b.managed:
        safe = all(flags.get(k) == SAFETY_ENV[k] for k in others)
        scoped = any(flags.get(f"ANE_{key}") == "1" for key in STUDIO_GRANTS)
        row("Hardware writes", (("SCOPED · " if scoped else "DISABLED · ") if safe else "NOT FORCED OFF · ") +
            " ".join(f"{k.removeprefix('ANE_')}={flags.get(k)}" for k in others))
    else:
        row("Hardware writes", "DISABLED by the launcher for every process it starts · "
            + " ".join(f"{k.removeprefix('ANE_')}=0" for k in others))
    for key, label in (("CLOCK_DIM", "Clock brightness"), ("RGB_PRESET", "RGB preset"), ("RGB_WRITES", "Ring colours")):
        if not studio_allowed(settings, "live", key):
            access = f"OFF · {key}=1 in launcher.conf applies to the main live panel"
        elif flags.get(f"ANE_{key}") == "1":
            access = "AUTHORIZED"
        else:
            access = "APPROVED, not active · alice-restart applies it in live mode"
        row(label, access)
    row("Audio playback", _audio_text(settings, b))
    row("Alice speech", _speech_text(settings, b))
    if sp:
        tone = {"CONNECTED": "38;2;126;224;181", "OFFLINE": "38;2;255;107;139"}.get(sp.state, "38;2;255;210;122")
        row("Speaker", out.paint(sp.state, "1;" + tone) + " · " + sp.detail)
    elif b.managed and b.mode == "demo":
        row("Speaker", out.paint("DEMO", "1") + " · no speaker configured; the speaker is not contacted")
    else:
        row("Speaker", "not checked — ANE backend not running")
    if snap.unmanaged:
        for p in snap.unmanaged:
            where = f" · cwd {short_home(p['cwd'])}" if p.get("cwd") else ""
            row("Unmanaged", f"{p['kind']} PID {p['pid']} ({p['cmd']}){where} — not managed, left untouched")
    else:
        row("Unmanaged", out.dim("no other ANE-like processes"))
    for port, lines in snap.ports.items():
        if int(port) != settings.port:
            for line in lines:
                row(f"Port {port}", line + out.dim(" — never used by the launcher"))
    row("Logs", f"{short_home(settings.backend_log)} · {short_home(settings.terminal_log.name)} · "
                f"{short_home(settings.launcher_log.name)}")
    row("Runtime", short_home(settings.runtime_dir))
    return _status_code(snap)


def _status_code(snap: Snapshot) -> int:
    return {"RUNNING": 0, "PARTIAL": 1, "STOPPED": 3, "CONFLICT": 4}[snap.overall]


# ---------------------------------------------------------------- read-only API helpers


API_ALLOWLIST = {
    "health": "/api/health", "status": "/api/status", "clock": "/api/clock", "rgb": "/api/rgb",
    "spotify": "/api/spotify", "info": "/api/device/info", "metrics": "/api/device/metrics",
}
PRIVATE_KEYS = {"host", "ip", "address", "addr", "serial", "mac", "ssid", "bssid", "hostname", "profile"}


def _redact(value):
    if isinstance(value, dict):
        return {k: ("‹hidden›" if k.lower() in PRIVATE_KEYS else _redact(v)) for k, v in value.items()}
    if isinstance(value, list):
        return [_redact(v) for v in value]
    return value


def cmd_api(settings: Settings, out: Out, name: str) -> int:
    """GET one allowlisted read-only endpoint of the MANAGED backend (never another listener)."""
    path = API_ALLOWLIST.get(name)
    if not path:
        out.err(f"unknown helper {name!r}; available: {', '.join(API_ALLOWLIST)}")
        return 2
    settings = attach(settings)
    snap = inspect(settings, deep=True)
    if snap.backend.state != "running":
        out.warn("ANE services: OFFLINE — start them with alice-on (this helper never contacts other backends)")
        return 3
    try:
        reply = probe.get(settings.port, path, timeout=10)
    except OSError as e:
        out.err(f"request failed: {e.__class__.__name__}")
        return 1
    data = reply.json()
    if snap.backend.mode != "live":
        out.info(out.dim("demo mode: no speaker is configured, values below are not from a device"))
    if data is None:
        out.line(reply.body.decode("utf-8", errors="replace")[:2000])
    else:
        print(json.dumps(_redact(data), indent=2, ensure_ascii=False))
    return 0 if reply.status < 400 else 1
