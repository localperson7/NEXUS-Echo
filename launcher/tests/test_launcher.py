"""ANE launcher tests.  python3 -m unittest discover -s launcher/tests -v

* Unit tests: always run, no side effects.
* Integration tests: real systemd --user units on an isolated instance (ANE_LAUNCHER_INSTANCE=it,
  port 18797, demo mode, no device configured, browser replaced by a counter script). They never
  touch the default instance, port 8787, port 8796, other users' processes or the speaker.
* GUI tests: opt-in with ANE_LAUNCHER_GUI_TESTS=1. They open real kitty windows on the desktop and
  type into them through a private kitty remote-control socket.
"""

from __future__ import annotations

import json
import os
import pty
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
LAUNCHER = HERE.parent
REPO = LAUNCHER.parent
BIN = LAUNCHER / "bin"
sys.path.insert(0, str(LAUNCHER))

import hashlib  # noqa: E402
import http.server  # noqa: E402
import threading  # noqa: E402

from ane_launcher import cli, common, device, fetch, probe, procs, runtime, speaker, systemd, terminal  # noqa: E402

PORT = 18797
INSTANCE = "it"
SAFE = {"ANE_CLOCK_WRITES": "0", "ANE_RGB_WRITES": "0", "ANE_SPOTIFY_CONTROLS": "0",
        "ANE_AUDIO_PLAYBACK": "0", "ANE_ALICE_SPEECH": "0", "ANE_ALLOW_LAN": "0",
        "ANE_CLOCK_DIM": "0", "ANE_RGB_PRESET": "0"}


# ====================================================================== unit tests


class SeriesNameTests(unittest.TestCase):
    def test_adb_connect_uses_only_a_stand_in_in_tests_and_reports_the_answer(self):
        from ane_launcher import device
        found = device.Discovery(found=True, values={"ANE_DEVICE_HOST": "192.0.2.7", "ANE_ADB_PORT": "5555"})
        test_instance = mock.Mock(instance="unit")
        self.assertIsNone(device.adb_connect(test_instance, found), "a test instance never reaches the real adb")
        self.assertIsNone(device.adb_connect(mock.Mock(instance=""), device.Discovery()), "no speaker, nothing to do")
        with tempfile.TemporaryDirectory() as d:
            stand_in = Path(d) / "adb"
            for answer, expected in (("connected to x", True), ("failed to connect to x", False)):
                stand_in.write_text(f"#!/bin/sh\necho '{answer}'\n")
                stand_in.chmod(0o755)
                with mock.patch.dict(os.environ, {"ANE_LAUNCHER_ADB": str(stand_in)}):
                    self.assertIs(device.adb_connect(test_instance, found), expected)

    def test_both_backend_names_are_healthy_and_echo_names_are_aliases(self):
        self.assertEqual(common.HEALTH_NAMES, ("Untitled Echo backend", "Alice Nexus Edition backend"))
        for name in ("echo-on", "echo-off", "echo-status", "echo-terminal"):
            r = subprocess.run([str(BIN / name), "--help"], capture_output=True, text=True, timeout=30)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("usage:", r.stdout)


class SettingsTests(unittest.TestCase):
    def test_defaults(self):
        s = common.load_settings({"HOME": str(Path.home())})
        self.assertEqual(s.port, 8787)
        self.assertEqual(s.mode, "auto")
        self.assertFalse(s.port_explicit)
        self.assertEqual(s.backend_unit, "ane-launcher-backend.service")
        self.assertTrue(common.load_settings({"ANE_LAUNCHER_PORT": "8788"}).port_explicit)
        with self.assertRaises(common.LauncherError):
            common.load_settings({"ANE_LAUNCHER_DEVICE_CONFIG": "relative/path.conf"})

    def test_forbidden_port_8796(self):
        with self.assertRaises(common.LauncherError):
            common.load_settings({"ANE_LAUNCHER_PORT": "8796"})

    def test_rejects_bad_values(self):
        for env in ({"ANE_LAUNCHER_PORT": "80"}, {"ANE_LAUNCHER_PORT": "x"}, {"ANE_LAUNCHER_MODE": "write"},
                    {"ANE_LAUNCHER_INSTANCE": "../evil"}):
            with self.assertRaises(common.LauncherError, msg=env):
                common.load_settings(env)

    def test_instance_isolates_units_and_dirs(self):
        a = common.load_settings({"ANE_LAUNCHER_INSTANCE": "a"})
        b = common.load_settings({})
        self.assertNotEqual(a.backend_unit, b.backend_unit)
        self.assertNotEqual(a.marker, b.marker)
        self.assertNotEqual(a.runtime_dir, b.runtime_dir)

    def test_parse_kv(self):
        self.assertEqual(common.parse_kv("# c\nport = '9000'\n\nmode=live\n"), {"PORT": "9000", "MODE": "live"})


class ProcTests(unittest.TestCase):
    def test_identity_and_ancestry(self):
        me = os.getpid()
        self.assertTrue(procs.alive(me, procs.starttime(me)))
        self.assertFalse(procs.alive(me, (procs.starttime(me) or 0) + 1), "a different start time is another process")
        parent = os.getppid()
        self.assertTrue(procs.has_ancestor(me, parent, procs.starttime(parent)))
        self.assertFalse(procs.has_ancestor(me, parent, (procs.starttime(parent) or 0) + 1))

    def test_listener_owner(self):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        sock.listen()
        try:
            port = sock.getsockname()[1]
            found = procs.listeners(port)
            self.assertEqual(len(found), 1)
            self.assertEqual(found[0].owners, [os.getpid()])
            self.assertTrue(procs.blocks_loopback(found[0]))
        finally:
            sock.close()

    def test_env_values_only_returns_requested_keys(self):
        values = procs.env_values(os.getpid(), {"PATH"})
        self.assertEqual(set(values), {"PATH"})

    def test_safe_cmd_masks_secrets(self):
        proc = subprocess.Popen(["python3", "-c", "import time; time.sleep(30)", "--token=abc"])
        try:
            time.sleep(0.2)
            text = procs.safe_cmd(proc.pid)
            self.assertNotIn("abc", text)
            self.assertIn("‹hidden›", text)
        finally:
            proc.kill()
            proc.wait()


def _pixels(rows: list[str]) -> list[list[bool]]:
    """Half-block rows → a pixel grid (two pixels per cell, top and bottom)."""
    width = max(len(r) for r in rows)
    grid = []
    for row in rows:
        row = row.ljust(width)
        grid.append([c in "█▀" for c in row])
        grid.append([c in "█▄" for c in row])
    return grid


class FetchTests(unittest.TestCase):
    def test_mark_is_a_round_disc(self):
        for size in (30, 22, 16):
            rows = fetch.alice_mark(size)
            self.assertEqual(len(rows), size // 2)
            self.assertEqual(max(len(r) for r in rows), size)
            mirror = {"▀": "▀", "▄": "▄", "█": "█", " ": " "}
            for row in rows:  # left/right mirror image
                padded = row.ljust(size)
                self.assertEqual(padded, "".join(mirror[c] for c in reversed(padded)), (size, row))
            grid = _pixels(rows)
            c = (size - 1) / 2
            for y, line in enumerate(grid):  # every lit pixel lies inside the circle: no pointed corners
                for x, on in enumerate(line):
                    if on:
                        self.assertLessEqual(((x - c) ** 2 + (y - c) ** 2) ** 0.5, size / 2 + 0.2, (size, x, y))
            # The outline is round: widest at the middle rows, narrowing towards top and bottom.
            spans = [sum(line) and (max(i for i, v in enumerate(line) if v) - min(i for i, v in enumerate(line) if v) + 1)
                     for line in grid]
            mid = len(spans) // 2
            self.assertGreaterEqual(min(spans[mid - 2: mid + 2]), size - 2)
            self.assertLess(spans[0], size * 0.6)
            self.assertLess(spans[-1], size * 0.6)

    def test_mark_has_a_rounded_upright_triangle_cutout(self):
        size = 30
        grid = _pixels(fetch.alice_mark(size))
        cx = size // 2
        hole_rows = [y for y, line in enumerate(grid) if not line[cx] and not line[cx - 1]
                     and any(line[:cx - 1]) and any(line[cx + 1:])]
        self.assertGreaterEqual(len(hole_rows), size * 0.3, "a central cutout must exist")
        widths = []
        for y in hole_rows:
            line = grid[y]
            left = max(i for i in range(cx) if line[i])
            right = min(i for i in range(cx, size) if line[i])
            widths.append(right - left - 1)
        # Upright triangle: the hole widens from top to bottom (apex up, base down) …
        self.assertLess(widths[0], widths[-1])
        peak = len(widths) - 1 - widths[::-1].index(max(widths))
        self.assertTrue(all(b >= a for a, b in zip(widths[:peak], widths[1:peak + 1])), widths)
        self.assertGreaterEqual(peak, len(widths) - 4, "only the rounded base corners may narrow it")
        # … with a soft apex (no single-pixel spike) and no horizontal bar across it.
        self.assertGreaterEqual(widths[0], 2)
        self.assertEqual(len(hole_rows), hole_rows[-1] - hole_rows[0] + 1, "the cutout is one piece")
        # The disc stays closed around the cutout: ring below the base and above the apex.
        self.assertTrue(any(grid[hole_rows[-1] + 1]) and grid[hole_rows[-1] + 2][cx])
        self.assertTrue(grid[hole_rows[0] - 1][cx])

    def test_no_line_is_wider_than_the_window(self):
        """The stray-character bug: lines wider than the window were wrapped by the terminal."""
        s = common.load_settings({"ANE_LAUNCHER_INSTANCE": "unit-fetch", "ANE_LAUNCHER_PORT": "18799",
                                  "ANE_LAUNCHER_MODE": "demo"})
        for width in (200, 140, 120, 108, 100, 90, 85, 80, 72, 64, 60, 50, 40, 34, 26, 20, 16, 12):
            for compact in (False, True):
                for color in (False, True):
                    text = fetch.render(s, compact=compact, no_color=not color, width=width, greeting=True)
                    for line in text.splitlines():
                        self.assertLess(fetch.visible_len(line), width, (width, compact, line))
                    # Nothing may ever start in column 0 (that is where wrapped tails used to appear).
                    for line in text.splitlines():
                        plain = __import__("re").sub(r"\033\[[0-9;]*m", "", line)
                        self.assertTrue(plain == "" or plain.startswith("  "), (width, plain))

    def test_wide_window_is_side_by_side_and_narrow_stacks(self):
        s = common.load_settings({"ANE_LAUNCHER_INSTANCE": "unit-fetch", "ANE_LAUNCHER_PORT": "18799",
                                  "ANE_LAUNCHER_MODE": "demo"})
        wide = fetch.render(s, no_color=True, width=120).splitlines()
        self.assertTrue(any("█" in l and "ANE services" in l for l in wide))
        narrow = fetch.render(s, no_color=True, width=40).splitlines()
        self.assertFalse(any("█" in l and "ANE services" in l for l in narrow))
        self.assertTrue(any("ANE services" in l for l in narrow))

    def test_fit_respects_display_width(self):
        self.assertEqual(fetch.fit("abcdef", 10), "abcdef")
        self.assertEqual(fetch.fit("abcdef", 4), "abc…")
        self.assertEqual(fetch.visible_len(fetch.fit("日本語テキスト", 5)), 5)

    def test_render_offline_plain_and_private(self):
        s = common.load_settings({"ANE_LAUNCHER_INSTANCE": "unit-fetch", "ANE_LAUNCHER_PORT": "18799",
                                  "ANE_LAUNCHER_MODE": "demo"})
        text = fetch.render(s, privacy=True, no_color=True, width=120)
        self.assertIn("ANE services  OFFLINE", text)
        self.assertIn("DEMO", text)
        self.assertNotIn("\033[", text)
        self.assertNotIn(f"{os.environ.get('USER', 'nobody')}@", text)
        self.assertNotIn(str(Path.home()), text)

    def test_narrow_window_stacks(self):
        s = common.load_settings({"ANE_LAUNCHER_INSTANCE": "unit-fetch", "ANE_LAUNCHER_PORT": "18799",
                                  "ANE_LAUNCHER_MODE": "demo"})
        text = fetch.render(s, compact=True, privacy=True, no_color=True, width=50)
        self.assertTrue(all(fetch.visible_len(line) <= 50 for line in text.splitlines()))


class TerminalTests(unittest.TestCase):
    def test_kitty_argv(self):
        argv = terminal.emulator_argv("kitty", "/usr/bin/kitty", ["fish"])
        self.assertIn("ane-alice-terminal", argv)
        self.assertEqual(argv[-1], "fish")
        if not os.environ.get("ANE_LAUNCHER_TEST_KITTY_SOCKET"):
            self.assertIn("allow_remote_control=no", argv)

    def test_fallback_order(self):
        with tempfile.TemporaryDirectory() as d:
            fake = Path(d) / "foot"
            fake.write_text("#!/bin/sh\n")
            fake.chmod(0o755)
            old = os.environ["PATH"]
            os.environ["PATH"] = d
            try:
                self.assertEqual(terminal.detect("auto")[0], "foot")
                with self.assertRaises(common.LauncherError):
                    terminal.detect("kitty")
            finally:
                os.environ["PATH"] = old

    def test_shell_env_forces_safety(self):
        s = common.load_settings({})
        env = terminal.shell_env(s, "standalone")
        for k, v in SAFE.items():
            self.assertEqual(env[k], v)


class RedactTests(unittest.TestCase):
    def test_redact(self):
        data = {"device": {"host": "192.168.1.5", "overall": "online"}, "list": [{"serial": "X"}]}
        self.assertEqual(runtime._redact(data),
                         {"device": {"host": "‹hidden›", "overall": "online"}, "list": [{"serial": "‹hidden›"}]})


def _settings(tmp: str, **env) -> common.Settings:
    base = {"ANE_LAUNCHER_INSTANCE": "unit-dev", "ANE_LAUNCHER_PORT": "18793", "XDG_RUNTIME_DIR": tmp,
            "XDG_STATE_HOME": tmp, "XDG_CONFIG_HOME": tmp}
    base.update(env)
    return common.load_settings(base)


def _conf(path: Path, text: str, mode: int = 0o600) -> Path:
    path.write_text(text)
    path.chmod(mode)
    return path


class DeviceConfigTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def discover(self, text: str | None, mode: int = 0o600, name: str = "approved.conf"):
        path = self.dir / name
        if text is not None:
            _conf(path, text, mode)
        s = _settings(self.tmp.name, ANE_LAUNCHER_DEVICE_CONFIG=str(path))
        return s, device.discover(s)

    def test_valid_config_keeps_only_device_settings(self):
        s, d = self.discover("ANE_DEVICE_HOST=192.0.2.10\nANE_ADB_PORT=5555\nANE_CLOCK_WRITES=1\n"
                             "ANE_RGB_WRITES=1\nANE_SPOTIFY_CONTROLS=1\nANE_AUDIO_PLAYBACK=1\nANE_ALLOW_LAN=1\nANE_BIND=0.0.0.0:80\n")
        self.assertTrue(d.found, d.problem)
        self.assertEqual(set(d.values), set(device.DEVICE_KEYS))
        self.assertEqual(d.values["ANE_SSH_PORT"], "2222", "missing ports take the backend defaults")
        self.assertEqual(d.ignored, ["ANE_ALLOW_LAN", "ANE_AUDIO_PLAYBACK", "ANE_BIND", "ANE_CLOCK_WRITES", "ANE_RGB_WRITES",
                                     "ANE_SPOTIFY_CONTROLS"])
        self.assertEqual(device.target_mode(s, d), "live")
        common.ensure_dirs(s)
        out = device.write_runtime_config(s, d)
        self.assertEqual(out.stat().st_mode & 0o777, 0o600)
        written = common.parse_kv(out.read_text())
        for key, value in SAFE.items():
            self.assertEqual(written[key], value)
        self.assertNotIn("ANE_BIND", written)
        self.assertEqual(written["ANE_DEVICE_HOST"], "192.0.2.10")

    def test_source_is_never_modified(self):
        path = _conf(self.dir / "approved.conf", "ANE_DEVICE_HOST=192.0.2.10\nANE_CLOCK_WRITES=1\n")
        before = (hashlib.sha256(path.read_bytes()).hexdigest(), path.stat().st_mtime_ns)
        s = _settings(self.tmp.name, ANE_LAUNCHER_DEVICE_CONFIG=str(path))
        common.ensure_dirs(s)
        device.write_runtime_config(s, device.discover(s))
        self.assertEqual((hashlib.sha256(path.read_bytes()).hexdigest(), path.stat().st_mtime_ns), before)

    def test_invalid_values_are_rejected_without_echoing_them(self):
        for text in ("ANE_DEVICE_HOST=root@192.0.2.1\n", "ANE_DEVICE_HOST=http://x\n",
                     "ANE_DEVICE_HOST=192.0.2.1\nANE_ADB_PORT=0\n", "ANE_DEVICE_HOST=a b\n",
                     "ANE_DEVICE_HOST=192.0.2.1\nANE_PROBE_TIMEOUT_MS=5\n"):
            s, d = self.discover(text)
            self.assertFalse(d.found, text)
            self.assertIn("not valid", d.problem)
            self.assertNotIn("192.0.2.1", d.problem)
            self.assertEqual(device.target_mode(s, d), "demo", "auto falls back to demo")
            with self.assertRaises(common.LauncherError):
                device.target_mode(common.load_settings({"ANE_LAUNCHER_MODE": "live",
                                                         "ANE_LAUNCHER_DEVICE_CONFIG": str(self.dir / "approved.conf")}), d)

    def test_unsafe_files_are_not_used(self):
        s, d = self.discover("ANE_DEVICE_HOST=192.0.2.10\n", mode=0o666)
        self.assertFalse(d.found)
        self.assertIn("writable by group or others", d.problem)

    def test_missing_or_empty_config_means_demo(self):
        s, d = self.discover(None)
        self.assertFalse(d.found)
        self.assertIn("does not exist", d.problem)
        self.assertEqual(device.target_mode(s, d), "demo")
        s, d = self.discover("ANE_DEVICE_HOST=\n")  # a copy of ane.example.conf
        self.assertFalse(d.found)
        self.assertEqual(device.target_mode(s, d), "demo")

    def test_explicit_demo_wins(self):
        path = _conf(self.dir / "approved.conf", "ANE_DEVICE_HOST=192.0.2.10\n")
        s = _settings(self.tmp.name, ANE_LAUNCHER_DEVICE_CONFIG=str(path), ANE_LAUNCHER_MODE="demo")
        self.assertEqual(device.target_mode(s, device.discover(s)), "demo")

    def test_default_search_reads_the_original_project(self):
        s = common.load_settings({})
        self.assertEqual(device.candidates(s), [common.LOCAL_CONF, device.ORIGINAL_CONF])

    def test_live_backend_env_points_at_the_launcher_copy(self):
        path = _conf(self.dir / "approved.conf", "ANE_DEVICE_HOST=192.0.2.10\n")
        s = _settings(self.tmp.name, ANE_LAUNCHER_DEVICE_CONFIG=str(path))
        common.ensure_dirs(s)
        env, props = runtime._backend_env(s, "live", device.discover(s))
        self.assertEqual(env["ANE_CONFIG"], str(s.runtime_dir / "device.conf"))
        self.assertNotIn("ANE_DEVICE_HOST", env, "the address never goes on a command line")
        self.assertIn("ANE_DEVICE_HOST", props["UnsetEnvironment"])
        for k, v in SAFE.items():
            self.assertEqual(env[k], v)
        env, _ = runtime._backend_env(s, "demo")
        self.assertEqual(env["ANE_DEVICE_HOST"], "")

    def test_host_validation_matches_backend(self):
        for good in ("192.168.1.5", "station.local", "::1", "fe80::1", "a-b.c"):
            self.assertTrue(device.valid_host(good), good)
        for bad in ("", "-a.b", "a..b", "user@h", "h:5555", "h/x", "a" * 64 + ".b"):
            self.assertFalse(device.valid_host(bad), bad)


SINK = "bluez_output.AA_BB_CC_DD_EE_FF.1"


class StudioApprovalTests(unittest.TestCase):
    def test_grants_come_from_the_private_file_and_apply_only_on_main_live(self):
        with tempfile.TemporaryDirectory() as tmp:
            main = {"ANE_LAUNCHER_INSTANCE": "", "ANE_LAUNCHER_PORT": "8787"}
            fake_env = {"ANE_LAUNCHER_CLOCK_DIM": "1", "ANE_LAUNCHER_RGB_PRESET": "1",
                        "ANE_CLOCK_DIM": "1", "ANE_RGB_PRESET": "1", "ANE_CLOCK_WRITES": "1"}
            off = _settings(tmp, **main, **fake_env)
            self.assertFalse(off.clock_dim or off.rgb_preset)
            self.assertEqual(common.backend_flags(off, "live")["ANE_CLOCK_DIM"], "0")
            off.config_file.parent.mkdir()
            _conf(off.config_file, "CLOCK_DIM=1\nRGB_PRESET=0\n")
            on = _settings(tmp, **main, **fake_env)
            flags = common.backend_flags(on, "live")
            self.assertEqual(flags["ANE_CLOCK_DIM"], "1")
            self.assertEqual(flags["ANE_RGB_PRESET"], "0")
            for key in ("ANE_CLOCK_WRITES", "ANE_RGB_WRITES", "ANE_SPOTIFY_CONTROLS", "ANE_ALLOW_LAN"):
                self.assertEqual(flags[key], "0")
            self.assertEqual(common.backend_flags(on, "demo")["ANE_CLOCK_DIM"], "0")
            self.assertEqual(common.backend_flags(_settings(tmp), "live")["ANE_CLOCK_DIM"], "0")
            status = {"device_configured": True, "hardware_writes": True, "clock_dim": True, "rgb_preset": False,
                      "clock_writes": False, "rgb_writes": False, "spotify_controls": False, "allow_lan": False}
            self.assertIsNone(common.health_problem(on, status))
            self.assertIsNotNone(common.health_problem(off, status))
            self.assertIsNotNone(common.health_problem(on, {**status, "clock_writes": True}))
            self.assertIsNotNone(common.health_problem(on, {"hardware_writes": True}))
            _conf(off.config_file, "CLOCK_DIM=0\nRGB_PRESET=1\n")
            rgb_only = common.backend_flags(_settings(tmp, **main), "live")
            self.assertEqual((rgb_only["ANE_CLOCK_DIM"], rgb_only["ANE_RGB_PRESET"]), ("0", "1"))
            off.config_file.chmod(0o666)
            with self.assertRaises(common.LauncherError):
                _settings(tmp, **main)

    def test_stop_refuses_to_continue_after_unconfirmed_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings = _settings(tmp)
            common.ensure_dirs(settings)
            settings.backend_log.write_text("ane-backend: stopping; clock released=true, ring released=true\n")
            with patch.object(runtime.procs, "env_values", return_value={"ANE_RGB_PRESET": "1"}), \
                    patch.object(runtime.procs, "alive", return_value=False), patch.object(runtime.systemd, "stop"):
                with self.assertRaisesRegex(common.LauncherError, "without confirming release"):
                    runtime._stop_unit(settings, settings.backend_unit, 123, 456)


class AudioApprovalTests(unittest.TestCase):
    """The owner's persistent approval for Sound Studio playback on the station."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        (self.dir / "ane-launcher").mkdir()
        self.device = _conf(self.dir / "device.conf", "ANE_DEVICE_HOST=192.0.2.10\n")

    def tearDown(self):
        self.tmp.cleanup()

    def settings(self, text: str | None, mode: int = 0o600, **env) -> common.Settings:
        if text is not None:
            _conf(self.dir / "ane-launcher" / "launcher.conf", text, mode)
        return _settings(self.tmp.name, ANE_LAUNCHER_DEVICE_CONFIG=str(self.device), **env)

    def test_off_unless_the_config_file_approves_an_exact_sink(self):
        self.assertIsNone(self.settings(None).audio)
        self.assertIsNone(self.settings("AUDIO_PLAYBACK=0\nAUDIO_BT_SINK=" + SINK).audio)
        # The environment can never grant it, even with a valid sink.
        s = self.settings(None, ANE_LAUNCHER_AUDIO_PLAYBACK="1", ANE_LAUNCHER_AUDIO_BT_SINK=SINK)
        self.assertIsNone(s.audio)
        s = self.settings(f"AUDIO_PLAYBACK=1\nAUDIO_BT_SINK={SINK}\nAUDIO_STREAM_VOLUME=30\n")
        self.assertEqual(s.audio, common.AudioApproval(SINK, 30))
        self.assertEqual(s.audio.address, "AA:BB:CC:DD:EE:FF")
        # ...and the environment cannot swap the approved sink for another device.
        s = self.settings(None, ANE_LAUNCHER_AUDIO_BT_SINK="bluez_output.11_22_33_44_55_66.1")
        self.assertEqual(s.audio.sink, SINK)

    def test_half_written_or_unsafe_approvals_are_refused(self):
        for bad in ("AUDIO_PLAYBACK=1\n", "AUDIO_PLAYBACK=1\nAUDIO_BT_SINK=auto\n",
                    "AUDIO_PLAYBACK=1\nAUDIO_BT_SINK=alsa_output.pci-0000_00_1f.3.analog-stereo\n",
                    "AUDIO_PLAYBACK=1\nAUDIO_BT_SINK=bluez_output.AA_BB_CC_DD_EE_FF;rm\n",
                    f"AUDIO_PLAYBACK=1\nAUDIO_BT_SINK={SINK}\nAUDIO_STREAM_VOLUME=0\n",
                    f"AUDIO_PLAYBACK=1\nAUDIO_BT_SINK={SINK}\nAUDIO_STREAM_VOLUME=150\n"):
            with self.assertRaises(common.LauncherError, msg=bad):
                self.settings(bad)
        with self.assertRaises(common.LauncherError):
            self.settings(f"AUDIO_PLAYBACK=1\nAUDIO_BT_SINK={SINK}\n", mode=0o666)

    def test_backend_env_enables_only_audio_and_only_in_live_mode(self):
        s = self.settings(f"AUDIO_PLAYBACK=1\nAUDIO_BT_SINK={SINK}\nAUDIO_STREAM_VOLUME=25\n")
        common.ensure_dirs(s)
        env, _ = runtime._backend_env(s, "live", device.discover(s))
        for key in ("ANE_CLOCK_WRITES", "ANE_RGB_WRITES", "ANE_SPOTIFY_CONTROLS", "ANE_ALLOW_LAN"):
            self.assertEqual(env[key], "0", key)
        self.assertEqual((env["ANE_AUDIO_PLAYBACK"], env["ANE_AUDIO_BT_SINK"], env["ANE_AUDIO_STREAM_VOLUME"]),
                         ("1", SINK, "25"))
        written = common.parse_kv(Path(env["ANE_CONFIG"]).read_text())
        self.assertEqual((written["ANE_AUDIO_PLAYBACK"], written["ANE_CLOCK_WRITES"]), ("1", "0"))
        demo, _ = runtime._backend_env(s, "demo")
        self.assertEqual(demo["ANE_AUDIO_PLAYBACK"], "0")
        self.assertNotIn("ANE_AUDIO_BT_SINK", demo)
        # Without an approval nothing changes: the old fully read-only environment.
        plain = self.settings("")
        env, _ = runtime._backend_env(plain, "live", device.discover(plain))
        self.assertEqual({k: env[k] for k in SAFE}, SAFE)

    def test_running_backend_is_checked_against_the_approval(self):
        approved = self.settings(f"AUDIO_PLAYBACK=1\nAUDIO_BT_SINK={SINK}\n")
        plain = self.settings("")
        live = common.backend_flags(approved, "live")
        self.assertEqual(common.flag_problems(approved, live), [])
        self.assertEqual(common.flag_problems(plain, SAFE), [])
        self.assertEqual(common.flag_problems(approved, SAFE), [], "approved but in demo mode is fine")
        self.assertTrue(common.flag_problems(plain, live), "playback without an approval")
        swapped = dict(live, ANE_AUDIO_BT_SINK="bluez_output.11_22_33_44_55_66.1")
        self.assertTrue(common.flag_problems(approved, swapped))
        self.assertEqual(common.flag_problems(approved, dict(live, ANE_RGB_WRITES="1")),
                         ["ANE_RGB_WRITES (not approved for this launcher in launcher.conf)"])
        ring = self.settings("RGB_WRITES=1\n")
        self.assertEqual(common.flag_problems(ring, common.backend_flags(ring, "live")), [])
        self.assertEqual(common.backend_flags(ring, "demo")["ANE_RGB_WRITES"], "0")

        ok = {"read_only": False, "hardware_writes": False, "audio_playback": True}
        self.assertIsNone(common.health_problem(approved, ok))
        self.assertIn("not approved", common.health_problem(plain, ok))
        self.assertIn("hardware writes", common.health_problem(approved, dict(ok, hardware_writes=True)))
        self.assertIsNone(common.health_problem(plain, {"read_only": True}))
        self.assertIn("hardware writes", common.health_problem(plain, {"read_only": False}))

    def test_status_names_audio_apart_from_the_disabled_writes(self):
        approved = self.settings(f"AUDIO_PLAYBACK=1\nAUDIO_BT_SINK={SINK}\nAUDIO_STREAM_VOLUME=25\n")
        b = runtime.Backend(managed=True, mode="live", env_flags=common.backend_flags(approved, "live"))
        self.assertTrue(runtime._audio_text(approved, b).startswith("AUTHORIZED · station Bluetooth AA:BB:CC:DD:EE:FF"))
        self.assertIn("no fallback", runtime._audio_text(approved, b))
        self.assertNotIn("read-only", runtime._access(approved, "live"))
        self.assertEqual(runtime._access(approved, "demo"), "read-only")
        plain = self.settings("")
        self.assertTrue(runtime._audio_text(plain, runtime.Backend(managed=True, mode="live", env_flags=SAFE))
                        .startswith("OFF"))
        stale = runtime.Backend(managed=True, mode="live", env_flags=SAFE)
        self.assertIn("alice-restart", runtime._audio_text(approved, stale))


class SpeechApprovalTests(unittest.TestCase):
    """ALICE_SPEECH: one narrow grant, from launcher.conf only, live mode only."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        (self.dir / "ane-launcher").mkdir()
        self.device = _conf(self.dir / "device.conf", "ANE_DEVICE_HOST=192.0.2.10\n")

    def tearDown(self):
        self.tmp.cleanup()

    def settings(self, text: str | None, mode: int = 0o600, **env) -> common.Settings:
        if text is not None:
            _conf(self.dir / "ane-launcher" / "launcher.conf", text, mode)
        return _settings(self.tmp.name, ANE_LAUNCHER_DEVICE_CONFIG=str(self.device), **env)

    def test_only_the_private_config_file_grants_speech(self):
        self.assertFalse(self.settings(None).speech)
        self.assertFalse(self.settings("ALICE_SPEECH=0\n").speech)
        self.assertFalse(self.settings(None, ANE_LAUNCHER_ALICE_SPEECH="1").speech)
        self.assertTrue(self.settings("ALICE_SPEECH=1\n").speech)
        with self.assertRaises(common.LauncherError):
            self.settings("ALICE_SPEECH=1\n", mode=0o666)

    def test_speech_flag_is_live_only_and_checked_on_the_running_backend(self):
        approved = self.settings("ALICE_SPEECH=1\n")
        plain = self.settings("")
        live = common.backend_flags(approved, "live")
        self.assertEqual(live["ANE_ALICE_SPEECH"], "1")
        for key in ("ANE_CLOCK_WRITES", "ANE_RGB_WRITES", "ANE_SPOTIFY_CONTROLS", "ANE_ALLOW_LAN",
                    "ANE_AUDIO_PLAYBACK"):
            self.assertEqual(live[key], "0", key)
        self.assertEqual(common.backend_flags(approved, "demo")["ANE_ALICE_SPEECH"], "0")
        self.assertEqual(common.flag_problems(approved, live), [])
        self.assertEqual(common.flag_problems(approved, SAFE), [])
        self.assertTrue(common.flag_problems(plain, live))
        self.assertTrue(common.flag_problems(plain, dict(SAFE, ANE_ALICE_SPEECH="yes")))
        common.ensure_dirs(approved)
        env, _ = runtime._backend_env(approved, "live", device.discover(approved))
        self.assertEqual(env["ANE_ALICE_SPEECH"], "1")
        written = common.parse_kv(Path(env["ANE_CONFIG"]).read_text())
        self.assertEqual((written["ANE_ALICE_SPEECH"], written["ANE_RGB_WRITES"]), ("1", "0"))

        ok = {"read_only": False, "hardware_writes": False, "audio_playback": False, "alice_speech": True}
        self.assertIsNone(common.health_problem(approved, ok))
        self.assertIn("Alice speech", common.health_problem(plain, ok))
        b = runtime.Backend(managed=True, mode="live", env_flags=live)
        self.assertTrue(runtime._speech_text(approved, b).startswith("AUTHORIZED"))
        self.assertTrue(runtime._speech_text(plain, runtime.Backend(managed=True, mode="live", env_flags=SAFE))
                        .startswith("OFF"))


class FakeBackend:
    """A loopback HTTP server that answers /api/status and /api/device/metrics with canned JSON."""

    def __init__(self, status: dict, metrics: dict | None = None, delay: float = 0.0):
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                time.sleep(owner.delay)
                body = owner.status if self.path.startswith("/api/status") else owner.metrics
                data = json.dumps(body).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *a):
                pass

        self.status, self.metrics, self.delay = status, metrics or {"state": "ok"}, delay
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def _live(overall: str, up: int) -> dict:
    services = [{"id": k, "state": "reachable" if i < up else "timeout"} for i, k in enumerate(("adb", "ssh", "luna"))]
    return {"mode": "live", "synthetic": False, "device": {"host": "192.0.2.10", "overall": overall},
            "services": services}


class SpeakerStateTests(unittest.TestCase):
    def check(self, status, metrics=None, delay=0.0, timeout=3.0):
        fb = FakeBackend(status, metrics, delay)
        try:
            return speaker.check(fb.port, timeout=timeout)
        finally:
            fb.close()

    def test_connected_with_telemetry(self):
        sp = self.check(_live("online", 3))
        self.assertEqual(sp.state, "CONNECTED")
        self.assertEqual((sp.services_up, sp.services_total, sp.telemetry), (3, 3, "ok"))
        self.assertNotIn("192.0.2.10", sp.line, "the address is never shown")

    def test_connected_without_adb_telemetry(self):
        sp = self.check(_live("partial", 2), {"state": "offline"})
        self.assertEqual(sp.state, "CONNECTED")
        self.assertIn("not attached to the local ADB server", sp.detail)

    def test_offline(self):
        self.assertEqual(self.check(_live("offline", 0)).state, "OFFLINE")

    def test_demo_is_never_live(self):
        demo = {"mode": "demo", "synthetic": True, "device": {"overall": "online"}, "services": []}
        self.assertEqual(self.check(demo).state, "DEMO")
        fake_live = dict(_live("online", 3), synthetic=True)
        self.assertEqual(self.check(fake_live).state, "DEMO", "synthetic data is never CONNECTED")
        self.assertEqual(self.check({"mode": "unconfigured", "synthetic": False, "services": []}).state, "DEMO")

    def test_slow_backend_is_connecting(self):
        self.assertEqual(self.check(_live("online", 3), delay=1.0, timeout=0.3).state, "CONNECTING")

    def test_backend_down_is_unknown(self):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        self.assertEqual(speaker.check(port, timeout=1).state, "UNKNOWN")


class DispatcherTests(unittest.TestCase):
    def test_two_word_commands(self):
        self.assertEqual(cli._dispatch("web", []), ("alice-web", []))
        self.assertEqual(cli._dispatch("open", []), ("alice-web", []))
        self.assertEqual(cli._dispatch("on", ["--no-browser"]), ("alice-on", ["--no-browser"]))
        self.assertEqual(cli._dispatch("status", ["--json"]), ("alice-status", ["--json"]))
        self.assertEqual(cli._dispatch("help", []), ("alice-help", []))
        self.assertEqual(cli._dispatch("clock", ["status"]), ("api", ["clock"]))
        self.assertEqual(cli._dispatch("metrics", []), ("api", ["metrics"]))
        with self.assertRaises(common.LauncherError):
            cli._dispatch("clock", ["show"])
        with self.assertRaises(common.LauncherError):
            cli._dispatch("rm", ["-rf"])

    def test_installed_names(self):
        for name in ("alice", "alice-web", *cli.COMMANDS):
            self.assertTrue((BIN / name).is_symlink(), name)
            self.assertEqual(os.readlink(BIN / name), "ane-launcher")
        installer = (LAUNCHER / "install.sh").read_text()
        for name in ("alice", "alice-web", *cli.COMMANDS):
            self.assertIn(f" {name}", installer.split("COMMANDS=(")[1].split(")")[0].join("  "))

    def test_help_documents_alice_web(self):
        r = subprocess.run([str(BIN / "alice"), "help"], capture_output=True, text=True,
                           env=dict(os.environ, ANE_LAUNCHER_INSTANCE="unit-help"))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("alice web", r.stdout)
        r = subprocess.run([str(BIN / "alice"), "web", "--help"], capture_output=True, text=True)
        self.assertIn("never restarts a running backend", r.stdout)


def _set_size(fd: int, rows: int, cols: int) -> None:
    import fcntl
    import struct
    import termios
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


@unittest.skipUnless(shutil.which("fish"), "fish not installed")
class FishTests(unittest.TestCase):
    def test_syntax(self):
        r = subprocess.run(["fish", "--no-execute", str(common.FISH_INIT)], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_interactive_shell_in_a_pty(self):
        """Real interactive Fish with the Alice init: fetch on start, ordinary commands, exit status, Ctrl+D."""
        env = dict(os.environ, ANE_LAUNCHER_INSTANCE="unit-pty", ANE_LAUNCHER_PORT="18798", TERM="xterm-256color",
                   ALICE_TERMINAL_KIND="inline", ALICE_LAUNCHER_BIN=str(BIN), NO_COLOR="1")
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir("/")
            os.execvpe("fish", ["fish", "--init-command", f"source {common.FISH_INIT}"], env)
        _set_size(fd, 30, 110)
        out = b""

        def read_until(token: bytes, timeout: float = 15) -> None:
            nonlocal out
            deadline = time.monotonic() + timeout
            while token not in out and time.monotonic() < deadline:
                r, _, _ = select.select([fd], [], [], 0.2)
                if r:
                    try:
                        out += os.read(fd, 65536)
                    except OSError:
                        return

        try:
            read_until(b"alice-help")
            self.assertIn(b"ANE services", out)
            self.assertIn(b"OFFLINE", out)
            os.write(fd, b"cd /tmp; false; echo \"rc=$status pwd=$PWD\"\r")
            read_until(b"rc=1 pwd=/tmp")
            self.assertIn(b"rc=1 pwd=/tmp", out)
            os.write(fd, b"type -q alice; and echo helper-ok\r")
            read_until(b"helper-ok")
            self.assertIn(b"helper-ok", out)
            os.write(fd, b"\x04")  # Ctrl+D ends the shell like any Fish
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                done, status = os.waitpid(pid, os.WNOHANG)
                if done:
                    break
                read_until(b"\0", 0.2)
            else:
                self.fail("fish did not exit on Ctrl+D")
        finally:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.close(fd)


@unittest.skipUnless(shutil.which("fish"), "fish not installed")
class FishResizeTests(unittest.TestCase):
    """Resizing the window while only the greeting is on screen redraws it for the new width
    (instead of the terminal re-wrapping it); once a command ran, resizing leaves the screen alone."""

    def test_resize_redraws_pristine_greeting_only(self):
        import re
        env = dict(os.environ, ANE_LAUNCHER_INSTANCE="unit-pty", ANE_LAUNCHER_PORT="18798", TERM="xterm-256color",
                   ALICE_TERMINAL_KIND="inline", ALICE_LAUNCHER_BIN=str(BIN), NO_COLOR="1",
                   ANE_LAUNCHER_MODE="demo")
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir("/")
            os.execvpe("fish", ["fish", "--init-command", f"source {common.FISH_INIT}"], env)
        _set_size(fd, 40, 120)
        out = b""

        def pump(until: bytes, timeout: float = 20, start: int = 0) -> bool:
            nonlocal out
            deadline = time.monotonic() + timeout
            while until not in out[start:] and time.monotonic() < deadline:
                r, _, _ = select.select([fd], [], [], 0.1)
                if r:
                    try:
                        chunk = os.read(fd, 65536)
                    except OSError:
                        return False
                    out += chunk
                    if b"\x1b[0c" in chunk or b"\x1b[c" in chunk:
                        os.write(fd, b"\x1b[?62;22c")  # answer fish's device-attributes query
            return until in out[start:]

        def screens() -> int:
            return out.count(b"Untitled Echo") - out.count(b"Untitled Echo Terminal")  # not the window title

        try:
            self.assertTrue(pump(b"alice-help"))
            self.assertTrue(pump(b"\xe2\x9d\xaf"))  # the prompt
            first = screens()
            mark = len(out)
            _set_size(fd, 40, 60)  # the kernel sends SIGWINCH to fish
            self.assertTrue(pump(b"alice-help", start=mark), "greeting redrawn after resize")
            self.assertGreater(screens(), first)
            redrawn = out[mark:].decode("utf-8", "replace")
            plain = re.sub(r"\x1b\[[0-9;?>]*[A-Za-z]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)", "", redrawn)
            body = plain.split("alice-help")[0]
            for line in body.replace("\r", "").split("\n"):
                self.assertLess(fetch.visible_len(line), 60, line)
            os.write(fd, b"echo ran-a-command\r")
            self.assertTrue(pump(b"ran-a-command\r\n"))
            pump(b"\xe2\x9d\xaf", start=len(out) - 200)
            time.sleep(0.5)
            before = screens()
            _set_size(fd, 40, 100)
            pump(b"never-appears", timeout=2.5)
            self.assertEqual(screens(), before, "after a command the screen belongs to the user")
        finally:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.close(fd)


# ====================================================================== integration tests


def run(cmd: str, *args: str, env: dict | None = None, timeout: float = 300,
        unset: tuple = ()) -> subprocess.CompletedProcess:
    full = dict(os.environ)
    full.update(ENV)
    if env:
        full.update(env)
    for key in unset:
        full.pop(key, None)
    return subprocess.run([str(BIN / cmd), *args], capture_output=True, text=True, env=full, cwd="/", timeout=timeout)


class FakeSpeaker:
    """Stand-ins for the three services the backend probes, on IPv6 loopback (::1) — so the
    'speaker address' is distinctive and can be searched for in logs. Nothing here is a device."""

    def __init__(self, answering: bool = True):
        self.socks: list[socket.socket] = []
        self.ports = {}
        for key, reply in (("ANE_ADB_PORT", b""), ("ANE_SSH_PORT", b"SSH-2.0-dropbear_test\r\n"),
                           ("ANE_LUNA_PORT", b"HTTP/1.0 200 OK\r\nServer: fake\r\n\r\n<title>Luna</title>")):
            sock = socket.socket(socket.AF_INET6)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("::1", 0))
            self.ports[key] = sock.getsockname()[1]
            if answering:
                sock.listen(16)
                threading.Thread(target=self._serve, args=(sock, reply), daemon=True).start()
                self.socks.append(sock)
            else:
                sock.close()  # a closed port: connection refused, like a switched-off speaker

    @staticmethod
    def _serve(sock: socket.socket, reply: bytes) -> None:
        while True:
            try:
                conn, _ = sock.accept()
            except OSError:
                return
            with conn:
                try:
                    if reply.startswith(b"HTTP"):
                        conn.settimeout(1)
                        conn.recv(4096)
                    if reply:
                        conn.sendall(reply)
                except OSError:
                    pass

    def config(self, path: Path, extra: str = "") -> Path:
        lines = ["ANE_DEVICE_HOST=::1"] + [f"{k}={v}" for k, v in self.ports.items()] + ["ANE_PROBE_TIMEOUT_MS=600"]
        return _conf(path, "\n".join(lines) + "\n" + extra)

    def close(self) -> None:
        for sock in self.socks:
            sock.close()


ENV: dict = {}


def unit_props(unit: str) -> dict:
    return systemd.show(unit)


@unittest.skipUnless(systemd.available(), "systemd --user not reachable")
class IntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.browser_log = Path(cls.tmp.name) / "browser.log"
        browser = Path(cls.tmp.name) / "browser"
        browser.write_text(f"#!/bin/sh\necho \"$1\" >> {cls.browser_log}\n")
        browser.chmod(0o755)
        ENV.update({
            "ANE_LAUNCHER_INSTANCE": INSTANCE, "ANE_LAUNCHER_PORT": str(PORT),
            "ANE_LAUNCHER_OPEN_TERMINAL": "0", "ANE_LAUNCHER_BROWSER_CMD": str(browser),
            "ANE_LAUNCHER_MODE": "demo",
            # Never the owner's launcher.conf: its audio approval must not reach a test backend.
            "XDG_CONFIG_HOME": str(Path(cls.tmp.name) / "config"),
        })
        cls.settings = common.load_settings(dict(os.environ, **ENV))
        assert cls.settings.audio is None
        run("alice-off")

    @classmethod
    def tearDownClass(cls):
        run("alice-off")
        cls.tmp.cleanup()

    def setUp(self):
        r = run("alice-off")
        self.assertEqual(r.returncode, 0, r.stderr)

    def browser_opens(self) -> int:
        try:
            return len(self.browser_log.read_text().splitlines())
        except FileNotFoundError:
            return 0

    def backend_pid(self) -> int:
        return int(unit_props(self.settings.backend_unit).get("MainPID") or 0)

    def status(self) -> dict:
        r = run("alice-status", "--json")
        return json.loads(r.stdout)

    # -------------------------------------------------------------- idempotency

    def test_on_twice_off_twice(self):
        opens = self.browser_opens()
        r1 = run("alice-on")
        self.assertEqual(r1.returncode, 0, r1.stdout + r1.stderr)
        self.assertIn("Backend started", r1.stdout)
        pid = self.backend_pid()
        r2 = run("alice-on")
        self.assertEqual(r2.returncode, 0)
        self.assertIn("ANE is already running", r2.stdout)
        self.assertEqual(self.backend_pid(), pid, "second alice-on must not restart the backend")
        self.assertEqual(self.browser_opens(), opens + 1, "browser opened exactly once")
        st = self.status()
        self.assertEqual(st["overall"], "RUNNING")
        self.assertEqual(st["backend"]["record"], "verified")
        self.assertTrue(st["frontend"]["served"])
        self.assertEqual(st["backend"]["env_flags"], SAFE)
        self.assertEqual(st["backend"]["health"]["read_only"], True)
        self.assertEqual(st["backend"]["health"]["device_configured"], False)
        off1 = run("alice-off")
        self.assertIn("ANE services stopped.", off1.stdout)
        self.assertFalse(procs.alive(pid))
        off2 = run("alice-off")
        self.assertEqual(off2.returncode, 0)
        self.assertIn("ANE is already stopped", off2.stdout)
        self.assertEqual(run("alice-status").returncode, 3)

    def test_concurrent_on_creates_one_backend(self):
        full = dict(os.environ, **ENV)
        procs_ = [subprocess.Popen([str(BIN / "alice-on")], env=full, cwd="/", stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True) for _ in range(4)]
        results = [p.communicate(timeout=300) for p in procs_]
        self.assertTrue(all(p.returncode == 0 for p in procs_), results)
        started = sum("Backend started" in out for out, _ in results)
        self.assertEqual(started, 1, results)
        owners = {o for l in procs.listeners(PORT) for o in l.owners}
        self.assertEqual(owners, {self.backend_pid()})

    # -------------------------------------------------------------- partial states

    def test_backend_missing_starts_only_backend(self):
        run("alice-on")
        opens = self.browser_opens()
        systemd.stop(self.settings.backend_unit)
        r = run("alice-on")
        self.assertIn("Backend started", r.stdout)
        self.assertNotIn("Frontend built", r.stdout, "fresh frontend must not be rebuilt")
        self.assertEqual(self.browser_opens(), opens, "same launcher session: no second tab")

    def test_restart_replaces_only_managed_backend(self):
        r = run("alice-restart")
        self.assertIn("normal alice-on", r.stdout)
        pid = self.backend_pid()
        r = run("alice-restart")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotEqual(self.backend_pid(), pid)
        self.assertEqual(self.status()["overall"], "RUNNING")

    def test_stale_record_is_not_trusted(self):
        run("alice-on")
        session = json.loads(self.settings.session_file.read_text())
        session["backend"]["starttime"] = 1
        self.settings.session_file.write_text(json.dumps(session))
        self.assertEqual(self.status()["backend"]["record"], "recovered")
        pid = self.backend_pid()
        r = run("alice-on")
        self.assertEqual(r.returncode, 0)
        self.assertEqual(self.backend_pid(), pid)
        self.assertEqual(self.status()["backend"]["record"], "verified")

    def test_stale_record_without_unit(self):
        self.settings.runtime_dir.mkdir(parents=True, exist_ok=True)
        self.settings.session_file.write_text(json.dumps({"backend": {"pid": os.getpid(), "starttime": 1}}))
        r = run("alice-off")
        self.assertIn("ANE is already stopped", r.stdout)
        self.assertTrue(procs.alive(os.getpid()), "a stale record must never lead to a signal")
        self.assertFalse(self.settings.session_file.exists())

    # -------------------------------------------------------------- safety

    def test_unsafe_parent_environment_is_overridden(self):
        r = run("alice-on", env={"ANE_CLOCK_WRITES": "1", "ANE_RGB_WRITES": "1", "ANE_SPOTIFY_CONTROLS": "1",
                                 "ANE_ALLOW_LAN": "1", "ANE_DEVICE_HOST": "192.0.2.1"})
        self.assertEqual(r.returncode, 0, r.stderr)
        env = procs.env_values(self.backend_pid(), set(SAFE) | {"ANE_DEVICE_HOST"})
        self.assertEqual({k: env[k] for k in SAFE}, SAFE)
        self.assertEqual(env["ANE_DEVICE_HOST"], "")
        health = self.status()["backend"]["health"]
        self.assertTrue(health["read_only"])
        self.assertFalse(health["device_configured"])

    def test_backend_has_no_outbound_connections(self):
        run("alice-on")
        pid = self.backend_pid()
        r = subprocess.run(["ss", "-Htnp", "state", "established"], capture_output=True, text=True)
        self.assertNotIn(f"pid={pid},", r.stdout, "demo backend must not connect anywhere")

    def test_occupied_port_is_reported_not_killed(self):
        squatter = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
                                    cwd=tempfile.gettempdir(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            time.sleep(0.8)
            r = run("alice-on")
            self.assertEqual(r.returncode, common.EXIT_CONFLICT, r.stdout + r.stderr)
            self.assertIn("Conflict", r.stderr)
            self.assertIsNone(squatter.poll(), "unrelated listener must survive")
            self.assertEqual(self.status()["overall"], "CONFLICT")
            off = run("alice-off")
            self.assertIn("already stopped", off.stdout)
            self.assertIsNone(squatter.poll())
            self.assertFalse(systemd.is_running(unit_props(self.settings.backend_unit)))
        finally:
            squatter.terminate()
            squatter.wait()

    def test_foreign_unit_with_launcher_name_is_left_alone(self):
        unit = self.settings.backend_unit
        subprocess.run(["systemd-run", "--user", "--quiet", "--collect", f"--unit={unit}",
                        "--description=someone else", "sleep", "60"], check=True)
        try:
            self.assertEqual(self.status()["overall"], "CONFLICT")
            r = run("alice-off")
            self.assertIn("already stopped", r.stdout)
            self.assertTrue(systemd.is_running(unit_props(unit)), "unit without our marker must not be stopped")
            self.assertEqual(run("alice-on").returncode, common.EXIT_CONFLICT)
        finally:
            subprocess.run(["systemctl", "--user", "stop", unit])

    def test_managed_but_unhealthy_is_diagnosed_not_restarted(self):
        unit = self.settings.backend_unit
        subprocess.run(["systemd-run", "--user", "--quiet", "--collect", f"--unit={unit}",
                        f"--description=Untitled Echo backend {self.settings.marker}",
                        sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"], check=True)
        time.sleep(1.0)
        pid = self.backend_pid()
        r = run("alice-on")
        self.assertEqual(r.returncode, common.EXIT_UNHEALTHY, r.stdout + r.stderr)
        self.assertIn("unhealthy", r.stderr + r.stdout)
        self.assertEqual(self.backend_pid(), pid, "alice-on must not blindly restart")
        r = run("alice-restart")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotEqual(self.backend_pid(), pid)
        self.assertEqual(self.status()["overall"], "RUNNING")

    def test_interrupted_start_leaves_nothing_half_running(self):
        full = dict(os.environ, **ENV)
        for delay in (0.15, 0.3, 0.5):
            run("alice-off")
            p = subprocess.Popen([str(BIN / "alice-on")], env=full, cwd="/", stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, text=True)
            time.sleep(delay)
            p.send_signal(signal.SIGINT)
            p.communicate(timeout=60)
            st = self.status()
            self.assertIn(st["overall"], {"RUNNING", "STOPPED"}, (delay, st["overall"], st["backend"]))

    # -------------------------------------------------------------- live mode (loopback stand-ins only)

    def _live_env(self, cfg: Path) -> dict:
        return {"ANE_LAUNCHER_MODE": "auto", "ANE_LAUNCHER_DEVICE_CONFIG": str(cfg)}

    def test_auto_mode_connects_read_only(self):
        fake = FakeSpeaker()
        cfg = fake.config(Path(self.tmp.name) / "approved.conf",
                          "ANE_CLOCK_WRITES=1\nANE_RGB_WRITES=1\nANE_SPOTIFY_CONTROLS=1\nANE_ALLOW_LAN=1\n"
                          "ANE_BIND=0.0.0.0:9\n")
        before = (hashlib.sha256(cfg.read_bytes()).hexdigest(), cfg.stat().st_mtime_ns)
        try:
            r = run("alice-on", env=dict(self._live_env(cfg), ANE_CLOCK_WRITES="1", ANE_RGB_WRITES="1",
                                         ANE_SPOTIFY_CONTROLS="1", ANE_DEVICE_HOST="192.0.2.1"))
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertIn("Speaker configuration found", r.stdout)
            self.assertIn("live mode", r.stdout)
            self.assertIn("Speaker CONNECTED", r.stdout)
            self.assertIn("ignored from that file", r.stdout)
            st = json.loads(run("alice-status", "--json", env=self._live_env(cfg)).stdout)
            self.assertEqual(st["overall"], "RUNNING")
            self.assertEqual(st["backend"]["mode"], "live")
            self.assertEqual(st["speaker"]["state"], "CONNECTED")
            self.assertEqual(st["speaker"]["services_up"], 3)
            self.assertEqual(st["backend"]["env_flags"], SAFE)
            self.assertIs(st["backend"]["health"]["read_only"], True)
            self.assertIs(st["backend"]["health"]["device_configured"], True)
            # The backend's own effective configuration: writes off, loopback bind, launcher config used.
            status = probe.get(PORT, "/api/status").json()
            self.assertIs(status["synthetic"], False)
            self.assertEqual(status["backend"]["bind"], f"127.0.0.1:{PORT}")
            self.assertIs(status["backend"]["read_only"], True)
            self.assertIs(status["backend"]["config_file_found"], True)
            caps = {c["id"]: c["status"] for c in status["capabilities"]}
            self.assertEqual((caps["clock_write"], caps["rgb_write"]), ("locked", "locked"))
            for path in ("/api/clock/show", "/api/rgb/show", "/api/spotify/pause"):
                reply = probe_post(PORT, path)
                self.assertGreaterEqual(reply, 400, path)
            # The generated file holds device settings only; the source is untouched.
            dc = self.settings.runtime_dir / "device.conf"
            self.assertEqual(dc.stat().st_mode & 0o777, 0o600)
            written = common.parse_kv(dc.read_text())
            self.assertEqual({k: written[k] for k in SAFE}, SAFE)
            self.assertNotIn("ANE_BIND", written)
            self.assertEqual((hashlib.sha256(cfg.read_bytes()).hexdigest(), cfg.stat().st_mtime_ns), before)
            # The address stays out of the environment, the logs and the launcher output.
            env = procs.env_values(self.backend_pid(), {"ANE_DEVICE_HOST", "ANE_CONFIG"})
            self.assertIsNone(env.get("ANE_DEVICE_HOST"), "the address is not in the unit environment")
            self.assertEqual(env["ANE_CONFIG"], str(dc))
            for log in (self.settings.backend_log, self.settings.launcher_log):
                self.assertNotIn("::1", log.read_text(), log)
            self.assertNotIn("::1", r.stdout + r.stderr)
            fetch_out = run("alicefetch", "--no-color", env=self._live_env(cfg)).stdout
            self.assertIn("CONNECTED", fetch_out)
            self.assertNotIn("::1", fetch_out)
            # alice-on again: no restart, no second tab.
            pid, opens = self.backend_pid(), self.browser_opens()
            r = run("alice-on", env=self._live_env(cfg))
            self.assertIn("ANE is already running", r.stdout)
            self.assertEqual((self.backend_pid(), self.browser_opens()), (pid, opens))
        finally:
            fake.close()

    def test_offline_speaker_keeps_everything_running(self):
        fake = FakeSpeaker(answering=False)
        cfg = fake.config(Path(self.tmp.name) / "approved-off.conf")
        r = run("alice-on", env=self._live_env(cfg))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("Speaker OFFLINE", r.stdout)
        st = json.loads(run("alice-status", "--json", env=self._live_env(cfg)).stdout)
        self.assertEqual(st["overall"], "RUNNING", "an offline speaker is not an unhealthy backend")
        self.assertEqual(st["speaker"]["state"], "OFFLINE")
        self.assertTrue(st["frontend"]["served"])
        pid = self.backend_pid()
        for _ in range(2):
            self.assertEqual(run("alice-on", env=self._live_env(cfg)).returncode, 0)
        self.assertEqual(self.backend_pid(), pid, "an offline speaker never causes a backend restart")
        self.assertIsNone(probe.frontend_served(PORT))

    def test_missing_config_falls_back_to_demo(self):
        r = run("alice-on", env=self._live_env(Path(self.tmp.name) / "does-not-exist.conf"))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("starting in demo mode", r.stdout)
        st = self.status()
        self.assertEqual(st["backend"]["mode"], "demo")
        self.assertEqual(st["speaker"]["state"], "DEMO")
        r = run("alice-restart", "--live", env=self._live_env(Path(self.tmp.name) / "does-not-exist.conf"))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("live mode needs an approved speaker configuration", r.stderr)
        self.assertEqual(self.status()["overall"], "RUNNING", "a refused --live leaves the running backend alone")

    # -------------------------------------------------------------- alice web

    def test_web_when_stopped_starts_once_then_only_reopens(self):
        opens = self.browser_opens()
        r = run("alice", "web")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("not running — starting it", r.stdout)
        self.assertIn("Backend started", r.stdout)
        self.assertIn(f"Opening http://127.0.0.1:{PORT}/", r.stdout)
        self.assertEqual(self.browser_opens(), opens + 1, "one tab, not two")
        pid = self.backend_pid()
        for i in range(3):
            r = run("alice", "web")
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("ANE is running", r.stdout)
            self.assertNotIn("Backend started", r.stdout)
            self.assertNotIn("Frontend built", r.stdout)
        r = run("alice-web")  # the optional alias behaves the same
        self.assertIn("ANE is running", r.stdout)
        self.assertEqual(self.browser_opens(), opens + 5, "every manual alice web reopens the panel")
        self.assertEqual(self.backend_pid(), pid, "alice web never restarts the backend")
        self.assertEqual({o for l in procs.listeners(PORT) for o in l.owners}, {pid}, "no duplicate services")
        self.assertEqual(self.browser_log.read_text().splitlines()[-1], f"http://127.0.0.1:{PORT}/")
        self.assertEqual(self.status()["backend"]["record"], "verified")

    def test_web_uses_the_sessions_real_port(self):
        alt = 18794
        r = run("alice-on", env={"ANE_LAUNCHER_PORT": str(alt)})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        pid = self.backend_pid()
        # A shell that does not know about the alternate port (requests the default 8787):
        r = run("alice", "web", unset=("ANE_LAUNCHER_PORT",))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn(f"Opening http://127.0.0.1:{alt}/", r.stdout)
        self.assertNotIn(":8787", r.stdout)
        self.assertEqual(self.browser_log.read_text().splitlines()[-1], f"http://127.0.0.1:{alt}/")
        st = json.loads(run("alice-status", "--json", unset=("ANE_LAUNCHER_PORT",)).stdout)
        self.assertEqual((st["overall"], st["url"]), ("RUNNING", f"http://127.0.0.1:{alt}/"))
        r = run("alice-on", unset=("ANE_LAUNCHER_PORT",))
        self.assertIn("ANE is already running", r.stdout)
        # An explicit different port is only a warning for alice-on / alice web …
        r = run("alice", "web", env={"ANE_LAUNCHER_PORT": str(PORT)})
        self.assertIn(f"runs on port {alt}", r.stdout)
        self.assertEqual(self.backend_pid(), pid)
        # … and alice-restart moves the session there.
        r = run("alice-restart", env={"ANE_LAUNCHER_PORT": str(PORT)})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(procs.listeners(alt), [])
        r = run("alice", "web", unset=("ANE_LAUNCHER_PORT",))
        self.assertIn(f"Opening http://127.0.0.1:{PORT}/", r.stdout)

    def test_web_with_unhealthy_backend_does_not_restart_or_open(self):
        unit = self.settings.backend_unit
        subprocess.run(["systemd-run", "--user", "--quiet", "--collect", f"--unit={unit}",
                        f"--description=Untitled Echo backend {self.settings.marker}",
                        "--setenv=ANE_BIND=127.0.0.1:" + str(PORT),
                        sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"], check=True)
        time.sleep(1.0)
        pid, opens = self.backend_pid(), self.browser_opens()
        r = run("alice", "web")
        self.assertEqual(r.returncode, common.EXIT_UNHEALTHY, r.stdout + r.stderr)
        self.assertEqual((self.backend_pid(), self.browser_opens()), (pid, opens))

    def test_web_with_frontend_unavailable_reports_and_opens_nothing(self):
        self.assertEqual(run("alice-on").returncode, 0)
        pid, opens = self.backend_pid(), self.browser_opens()
        saved_env = dict(os.environ)
        saved = (runtime.probe.frontend_served, runtime.builds.frontend_state)
        os.environ.update(ENV)
        runtime.probe.frontend_served = lambda port: "/ returned HTTP 503 (frontend not built)"
        runtime.builds.frontend_state = lambda: "fresh"
        try:
            with self.assertRaises(common.LauncherError) as ctx:
                runtime.cmd_web(common.load_settings(), common.Out(quiet=True), {})
            self.assertEqual(ctx.exception.code, common.EXIT_UNHEALTHY)
        finally:
            runtime.probe.frontend_served, runtime.builds.frontend_state = saved
            os.environ.clear()
            os.environ.update(saved_env)
        self.assertEqual((self.backend_pid(), self.browser_opens()), (pid, opens))

    def test_web_refuses_a_foreign_listener(self):
        squatter = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
                                    cwd=tempfile.gettempdir(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            time.sleep(0.8)
            opens = self.browser_opens()
            r = run("alice", "web")
            self.assertEqual(r.returncode, common.EXIT_CONFLICT, r.stdout + r.stderr)
            self.assertEqual(self.browser_opens(), opens, "never open a panel that is not ours")
            self.assertIsNone(squatter.poll())
        finally:
            squatter.terminate()
            squatter.wait()

    def test_frontend_and_api_endpoints(self):
        run("alice-on")
        from ane_launcher import probe
        self.assertIsNone(probe.frontend_served(PORT))
        self.assertIsNone(probe.api_routing(PORT))
        missing = probe.get(PORT, "/api/does-not-exist")
        self.assertEqual(missing.status, 404)
        self.assertEqual(missing.json()["error"], "not_found")
        self.assertEqual(probe.get(PORT, "/api/health").json()["name"], "Untitled Echo backend")


def probe_post(port: int, path: str) -> int:
    """POST with the panel's own Origin: the backend must still refuse every write."""
    import http.client
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request("POST", path, body=b"", headers={"Origin": f"http://127.0.0.1:{port}",
                                                     "Content-Type": "application/x-www-form-urlencoded"})
        return conn.getresponse().status
    finally:
        conn.close()


# ====================================================================== GUI tests (opt-in)


@unittest.skipUnless(os.environ.get("ANE_LAUNCHER_GUI_TESTS") == "1" and shutil.which("kitty")
                     and systemd.available(), "set ANE_LAUNCHER_GUI_TESTS=1 to open real windows")
class GuiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        rt = os.environ.get("XDG_RUNTIME_DIR", self.tmp.name)
        self.sock = f"{rt}/ane-gui-test-{os.getpid()}.sock"
        self.sock_b = f"{rt}/ane-gui-test-b-{os.getpid()}.sock"
        self.browser_log = Path(self.tmp.name) / "browser.log"
        browser = Path(self.tmp.name) / "browser"
        browser.write_text(f"#!/bin/sh\necho \"$1\" >> {self.browser_log}\n")
        browser.chmod(0o755)
        ENV.clear()
        ENV.update({"ANE_LAUNCHER_INSTANCE": "gui", "ANE_LAUNCHER_PORT": "18796", "ANE_LAUNCHER_MODE": "demo",
                    "ANE_LAUNCHER_BROWSER_CMD": str(browser), "ANE_LAUNCHER_TEST_KITTY_SOCKET": self.sock})
        self.settings = common.load_settings(dict(os.environ, **ENV))
        run("alice-off")
        self.scopes_before = self._scopes()

    def tearDown(self):
        run("alice-off")
        for scope in self._scopes() - self.scopes_before:  # only the windows this test opened
            subprocess.run(["systemctl", "--user", "stop", scope])
        self.tmp.cleanup()

    def _scopes(self) -> set[str]:
        r = subprocess.run(["systemctl", "--user", "list-units", "--plain", "--no-legend", "alice-terminal-gui-*"],
                           capture_output=True, text=True)
        return {line.split()[0] for line in r.stdout.splitlines() if line.strip()}

    def kitty(self, sock, *args) -> str:
        return subprocess.run(["kitty", "@", "--to", f"unix:{sock}", *args], capture_output=True, text=True).stdout

    def wait_for(self, sock, text, timeout=10.0) -> str:
        deadline = time.monotonic() + timeout
        screen = ""
        while time.monotonic() < deadline:
            screen = self.kitty(sock, "get-text")
            if text in screen:
                return screen
            time.sleep(0.3)
        self.fail(f"{text!r} not on screen:\n{screen}")

    def opens(self) -> int:
        try:
            return len(self.browser_log.read_text().splitlines())
        except FileNotFoundError:
            return 0

    def assert_clean_greeting(self, screen: str) -> None:
        """No stray characters: every greeting line is empty or starts with the 2-column margin,
        and nothing reaches the last column (which would make kitty wrap it)."""
        lines = screen.split("alice-help")[0].splitlines()
        self.assertGreater(len(lines), 10, screen)
        for line in lines:
            self.assertTrue(line == "" or line.startswith("  "), f"stray text in column 0: {line!r}")

    def test_managed_and_standalone_lifecycle(self):
        r = run("alice-on")
        self.assertIn("Alice Terminal opened", r.stdout)
        tprops = unit_props(self.settings.terminal_unit)
        kitty_pid = int(tprops["MainPID"])
        screen = self.wait_for(self.sock, "alice-help")
        self.assertIn("ANE services  RUNNING", screen)
        self.assert_clean_greeting(screen)
        shot = os.environ.get("ANE_LAUNCHER_GUI_SCREENSHOT")
        if shot and shutil.which("grim") and shutil.which("hyprctl"):
            time.sleep(0.5)
            clients = json.loads(subprocess.run(["hyprctl", "clients", "-j"], capture_output=True, text=True).stdout)
            win = next((c for c in clients if c.get("pid") == kitty_pid), None)
            if win:
                (x, y), (w, h) = win["at"], win["size"]
                subprocess.run(["grim", "-g", f"{x},{y} {w}x{h}", shot], check=False)
        r = run("alice-on")
        self.assertIn("ANE is already running", r.stdout)
        self.assertEqual(int(unit_props(self.settings.terminal_unit)["MainPID"]), kitty_pid, "no duplicate window")

        r = run("alice-terminal", env={"ANE_LAUNCHER_TEST_KITTY_SOCKET": self.sock_b})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assert_clean_greeting(self.wait_for(self.sock_b, "alice-help"))

        # alice web from the standalone window: reopens the panel, starts nothing, opens no window.
        backend_pid = int(unit_props(self.settings.backend_unit)["MainPID"])
        opens = self.opens()
        self.kitty(self.sock_b, "send-text", "alice web\r")
        self.wait_for(self.sock_b, "Opening http://127.0.0.1:18796/")
        self.assertEqual(self.opens(), opens + 1)
        self.assertEqual(int(unit_props(self.settings.backend_unit)["MainPID"]), backend_pid)
        self.assertEqual(int(unit_props(self.settings.terminal_unit)["MainPID"]), kitty_pid)

        self.kitty(self.sock, "send-text", "alice-off\r")
        screen = self.wait_for(self.sock, "ANE services stopped.")
        self.assertIn("will close in a moment", screen)
        deadline = time.monotonic() + 8
        while procs.alive(kitty_pid) and time.monotonic() < deadline:
            time.sleep(0.2)
        self.assertFalse(procs.alive(kitty_pid), "managed window must close after alice-off inside it")
        self.assertFalse(systemd.is_running(unit_props(self.settings.backend_unit)))

        self.kitty(self.sock_b, "send-text", "echo standalone-$ALICE_TERMINAL_KIND-alive\r")
        self.wait_for(self.sock_b, "standalone-standalone-alive")


if __name__ == "__main__":
    unittest.main()
