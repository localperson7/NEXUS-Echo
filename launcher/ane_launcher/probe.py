"""Loopback-only HTTP checks of the ANE backend. Never talks to the speaker.

An open port is not health: a backend counts as ANE only when /api/health names it, the API
router answers unknown endpoints with the ANE JSON 404, and the page and bundle are served.
"""

from __future__ import annotations

import http.client
import json
from dataclasses import dataclass

from .common import HEALTH_NAMES


@dataclass
class Reply:
    status: int
    content_type: str
    body: bytes

    def json(self):
        try:
            return json.loads(self.body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return None


def get(port: int, path: str, timeout: float = 1.5) -> Reply:
    """GET http://127.0.0.1:<port><path>. Raises OSError / http.client.HTTPException on failure."""
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("GET", path, headers={"Accept": "*/*", "User-Agent": "ane-launcher"})
        resp = conn.getresponse()
        body = resp.read(2_000_000)
        return Reply(resp.status, resp.getheader("Content-Type", ""), body)
    finally:
        conn.close()


def health(port: int, timeout: float = 1.5) -> tuple[dict | None, str | None]:
    """(health JSON, None) when the listener is an ANE backend; (None, reason) otherwise."""
    try:
        reply = get(port, "/api/health", timeout)
    except (OSError, http.client.HTTPException) as e:
        return None, f"no HTTP answer ({e.__class__.__name__})"
    if reply.status != 200:
        return None, f"/api/health returned HTTP {reply.status}"
    data = reply.json()
    if not isinstance(data, dict) or data.get("name") not in HEALTH_NAMES or data.get("ok") is not True:
        return None, "/api/health did not identify an ANE backend"
    return data, None


def api_routing(port: int) -> str | None:
    """None when the ANE API router is answering; otherwise the reason."""
    try:
        missing = get(port, "/api/__ane_launcher_probe__")
        demo = get(port, "/api/status?demo=1")
    except (OSError, http.client.HTTPException) as e:
        return f"API request failed ({e.__class__.__name__})"
    body = missing.json()
    if missing.status != 404 or not isinstance(body, dict) or body.get("error") != "not_found":
        return f"unknown /api/ path returned HTTP {missing.status} instead of the ANE JSON 404"
    status = demo.json()
    if demo.status != 200 or not isinstance(status, dict) or status.get("mode") != "demo":
        return f"/api/status?demo=1 returned HTTP {demo.status} without demo data"
    return None


def frontend_served(port: int) -> str | None:
    """None when index.html and the JS/CSS bundle are served; otherwise the reason."""
    try:
        page = get(port, "/")
        script = get(port, "/assets/app.js")
        style = get(port, "/assets/app.css")
    except (OSError, http.client.HTTPException) as e:
        return f"page request failed ({e.__class__.__name__})"
    if page.status != 200 or "text/html" not in page.content_type:
        return f"/ returned HTTP {page.status}" + (" (frontend not built)" if page.status == 503 else "")
    if b"<title>Untitled Echo</title>" not in page.body or b"/assets/app.js" not in page.body:
        return "/ is not the ANE page"
    if script.status != 200 or len(script.body) < 1000:
        return f"/assets/app.js returned HTTP {script.status}"
    if style.status != 200:
        return f"/assets/app.css returned HTTP {style.status}"
    return None
