"""Speaker connection state, read through the MANAGED backend's read-only API on loopback.

    CONNECTED   live mode, and the speaker answered the backend's read-only probes
                (TCP to ADB, the SSH banner, GET / on Luna) — real, non-synthetic data
    CONNECTING  live mode, and a bounded check is still running
    OFFLINE     live mode, and no speaker service answered
    DEMO        the backend has no speaker configured; nothing is probed, and any device data
                the web UI shows comes from its explicit, synthetic demo switch
    UNKNOWN     the managed backend itself did not answer

The launcher never talks to the speaker itself and never sends anything that changes it. The
address never appears in this module's output.
"""

from __future__ import annotations

import http.client
import time
from dataclasses import dataclass

from . import probe

STATES = ("CONNECTED", "CONNECTING", "OFFLINE", "DEMO", "UNKNOWN")


@dataclass
class Speaker:
    state: str
    detail: str
    services_up: int | None = None
    services_total: int | None = None
    telemetry: str | None = None  # "ok", or the backend's error id (adb_unavailable, offline, …)

    @property
    def line(self) -> str:
        return f"{self.state} · {self.detail}" if self.detail else self.state


TELEMETRY_TEXT = {
    "ok": "live telemetry ok",
    "adb_unavailable": "telemetry: local ADB server not running",
    "offline": "telemetry: speaker not attached to the local ADB server",
    "unavailable": "telemetry: no confirmed answer",
    "invalid_data": "telemetry: unreadable answer",
    "unconfigured": "telemetry: no speaker configured",
}


def check(port: int, refresh: bool = False, timeout: float = 3.0) -> Speaker:
    """One read-only check. Never raises; a slow answer is reported as CONNECTING."""
    started = time.monotonic()
    try:
        reply = probe.get(port, "/api/status?refresh=1" if refresh else "/api/status", timeout=timeout)
    except TimeoutError:
        return Speaker("CONNECTING", "read-only check still running")
    except (OSError, http.client.HTTPException) as e:
        return Speaker("UNKNOWN", f"ANE backend did not answer ({e.__class__.__name__})")
    data = reply.json()
    if reply.status != 200 or not isinstance(data, dict):
        return Speaker("UNKNOWN", f"/api/status returned HTTP {reply.status}")
    if data.get("synthetic") is not False or data.get("mode") == "demo":
        return Speaker("DEMO", "synthetic data only — the speaker is not contacted")
    if data.get("mode") == "unconfigured":
        return Speaker("DEMO", "no speaker configured — the speaker is not contacted")
    if data.get("mode") != "live":
        return Speaker("UNKNOWN", "unexpected status payload")
    services = [s for s in data.get("services") or [] if isinstance(s, dict)]
    up = sum(1 for s in services if s.get("state") == "reachable")
    overall = (data.get("device") or {}).get("overall")
    if overall == "offline":
        return Speaker("OFFLINE", f"speaker not answering (0/{len(services)} services)", 0, len(services))
    if overall not in ("online", "partial"):
        return Speaker("CONNECTING", "no probe result yet", up, len(services))
    sp = Speaker("CONNECTED", f"read-only · {up}/{len(services)} services", up, len(services))
    remaining = timeout - (time.monotonic() - started)
    if remaining > 0.3:
        try:
            metrics = probe.get(port, "/api/device/metrics", timeout=remaining).json() or {}
            sp.telemetry = str(metrics.get("state") or "unavailable")
        except TimeoutError:
            sp.telemetry = None
        except (OSError, http.client.HTTPException):
            sp.telemetry = "unavailable"
    if sp.telemetry:
        sp.detail += " · " + TELEMETRY_TEXT.get(sp.telemetry, f"telemetry: {sp.telemetry}")
    return sp


def connect(port: int, attempts: int = 3, first_delay: float = 1.5, on_attempt=None) -> Speaker:
    """Bounded connection attempt with backoff (1.5 s, 3 s). Never restarts anything."""
    delay = first_delay
    result = Speaker("CONNECTING", "not checked yet")
    for i in range(attempts):
        if on_attempt:
            on_attempt(i + 1, attempts)
        result = check(port, refresh=True, timeout=4.0)
        if result.state in ("CONNECTED", "DEMO"):
            return result
        if i + 1 < attempts:
            time.sleep(delay)
            delay *= 2
    return result
