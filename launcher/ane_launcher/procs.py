"""Read-only /proc helpers: PID identity, cgroups, TCP listeners and their owners.

Nothing here sends signals. Identity is (pid, starttime): a PID whose start time differs from
the recorded one is a different process, even if the number was reused.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path

PROC = Path("/proc")


def starttime(pid: int) -> int | None:
    """Field 22 of /proc/<pid>/stat (clock ticks since boot)."""
    try:
        data = (PROC / str(pid) / "stat").read_text()
    except OSError:
        return None
    try:
        rest = data[data.rindex(")") + 2:].split()
        return int(rest[19])
    except (ValueError, IndexError):
        return None


def alive(pid: int | None, expected_start: int | None = None) -> bool:
    if not pid or pid <= 0:
        return False
    st = starttime(pid)
    if st is None:
        return False
    return expected_start is None or st == expected_start


def ppid(pid: int) -> int | None:
    try:
        data = (PROC / str(pid) / "stat").read_text()
        return int(data[data.rindex(")") + 2:].split()[1])
    except (OSError, ValueError, IndexError):
        return None


def has_ancestor(pid: int, ancestor: int, ancestor_start: int | None) -> bool:
    """True when `ancestor` (with that start time) is a parent, grandparent, … of `pid`."""
    seen = 0
    current = ppid(pid)
    while current and current > 1 and seen < 64:
        if current == ancestor and (ancestor_start is None or starttime(current) == ancestor_start):
            return True
        current = ppid(current)
        seen += 1
    return False


def exe(pid: int) -> str | None:
    try:
        return os.readlink(PROC / str(pid) / "exe")
    except OSError:
        return None


def cwd(pid: int) -> str | None:
    try:
        return os.readlink(PROC / str(pid) / "cwd")
    except OSError:
        return None


def cmdline(pid: int) -> list[str]:
    try:
        raw = (PROC / str(pid) / "cmdline").read_bytes()
    except OSError:
        return []
    return [part.decode("utf-8", errors="replace") for part in raw.split(b"\0") if part]


def cgroup(pid: int) -> str | None:
    try:
        for line in (PROC / str(pid) / "cgroup").read_text().splitlines():
            if line.startswith("0::"):
                return line[3:]
    except OSError:
        pass
    return None


def uid(pid: int) -> int | None:
    try:
        return (PROC / str(pid)).stat().st_uid
    except OSError:
        return None


def env_values(pid: int, keys: set[str]) -> dict[str, str | None]:
    """Only the requested keys are returned. The rest of the environment is never kept."""
    found: dict[str, str | None] = {k: None for k in keys}
    try:
        raw = (PROC / str(pid) / "environ").read_bytes()
    except OSError:
        return found
    for entry in raw.split(b"\0"):
        key, _, value = entry.partition(b"=")
        name = key.decode("utf-8", errors="replace")
        if name in keys:
            found[name] = value.decode("utf-8", errors="replace")
    return found


def all_pids() -> list[int]:
    return sorted(int(p.name) for p in PROC.iterdir() if p.name.isdigit())


def exe_path(pid: int) -> str | None:
    """exe without the ' (deleted)' suffix the kernel adds after the binary was replaced."""
    path = exe(pid)
    return path[: -len(" (deleted)")] if path and path.endswith(" (deleted)") else path


# ---------------------------------------------------------------- listeners


@dataclass
class Listener:
    address: str
    port: int
    inode: int
    family: str
    owners: list[int] = field(default_factory=list)


def _decode_v4(hexaddr: str) -> str:
    raw = bytes.fromhex(hexaddr)
    return ".".join(str(b) for b in raw[::-1])


def _decode_v6(hexaddr: str) -> str:
    raw = bytes.fromhex(hexaddr)
    words = [raw[i:i + 4][::-1] for i in range(0, 16, 4)]
    full = b"".join(words)
    import ipaddress

    return str(ipaddress.IPv6Address(full))


def listeners(port: int) -> list[Listener]:
    """Every LISTEN socket on `port`, IPv4 and IPv6, with the PIDs (of any user we can see) owning it."""
    found: list[Listener] = []
    for name, decode in (("tcp", _decode_v4), ("tcp6", _decode_v6)):
        try:
            lines = (PROC / "net" / name).read_text().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            parts = line.split()
            if len(parts) < 10 or parts[3] != "0A":  # 0A = TCP_LISTEN
                continue
            addr_hex, port_hex = parts[1].split(":")
            if int(port_hex, 16) != port:
                continue
            found.append(Listener(decode(addr_hex), port, int(parts[9]), name))
    if found:
        owners = socket_owners({l.inode for l in found})
        for l in found:
            l.owners = sorted(owners.get(l.inode, []))
    return found


_SOCKET_RE = re.compile(r"^socket:\[(\d+)\]$")


def socket_owners(inodes: set[int]) -> dict[int, list[int]]:
    result: dict[int, list[int]] = {}
    for pid in all_pids():
        fd_dir = PROC / str(pid) / "fd"
        try:
            fds = os.listdir(fd_dir)
        except OSError:
            continue  # another user's process: owner stays unknown
        for fd in fds:
            try:
                target = os.readlink(fd_dir / fd)
            except OSError:
                continue
            m = _SOCKET_RE.match(target)
            if m and int(m.group(1)) in inodes:
                result.setdefault(int(m.group(1)), []).append(pid)
    return result


def blocks_loopback(listener: Listener) -> bool:
    """Would this listener stop us from binding 127.0.0.1:<port>?"""
    return listener.address in {"127.0.0.1", "0.0.0.0", "::", "::ffff:127.0.0.1"}


# ---------------------------------------------------------------- descriptions

_SECRET_ARG = re.compile(r"(token|secret|pass|auth|key|cookie|bearer)", re.IGNORECASE)


def safe_cmd(pid: int, max_args: int = 4) -> str:
    """argv for display: secret-looking and very long arguments are masked."""
    argv = cmdline(pid)
    if not argv:
        return "?"
    shown = [os.path.basename(argv[0])]
    for arg in argv[1:max_args + 1]:
        if _SECRET_ARG.search(arg) or len(arg) > 48:
            shown.append("‹hidden›")
        else:
            shown.append(arg)
    if len(argv) > max_args + 1:
        shown.append("…")
    return " ".join(shown)


def describe(pid: int) -> dict:
    return {
        "pid": pid,
        "exe": exe(pid),
        "cmd": safe_cmd(pid),
        "cwd": cwd(pid),
        "uid": uid(pid),
        "cgroup": cgroup(pid),
        "starttime": starttime(pid),
    }


ANE_TREE_MARKERS = ("/Untitled-Echo", "/Alice-Nexus-Edition", "/ANE-Recovery/", "/ANE-")


def _in_ane_tree(path: str | None) -> bool:
    return bool(path) and any(marker in path for marker in ANE_TREE_MARKERS)


def ane_like_processes(exclude_cgroups: set[str]) -> list[dict]:
    """ANE-looking processes of this user that the launcher does NOT manage. Reported, never touched."""
    me = os.getuid()
    found = []
    for pid in all_pids():
        if uid(pid) != me:
            continue
        group = cgroup(pid)
        if group and group in exclude_cgroups:
            continue
        argv = cmdline(pid)
        if not argv:
            continue
        base = os.path.basename(exe_path(pid) or argv[0])
        workdir = cwd(pid)
        kind = None
        if base == "ane-backend" or os.path.basename(argv[0]) == "ane-backend":
            kind = "ane-backend"
        elif any(a.endswith("build.mjs") for a in argv) and _in_ane_tree(workdir) and "--watch" in argv:
            kind = "frontend watcher"
        elif base.startswith("python") and "http.server" in argv and _in_ane_tree(workdir):
            kind = "python static server"
        elif any(a.endswith("dev.sh") for a in argv) and _in_ane_tree(workdir):
            kind = "dev.sh"
        elif base == "cargo" and "run" in argv and _in_ane_tree(workdir):
            kind = "cargo run"
        if kind:
            entry = describe(pid)
            entry["kind"] = kind
            found.append(entry)
    return found
