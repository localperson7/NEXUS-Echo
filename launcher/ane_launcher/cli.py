"""Entry point. The command name (argv[0] basename, as installed in ~/.local/bin) picks the action.

    alice-on, alice-off, …      one command per name (symlinks to bin/ane-launcher)
    alice <sub> [args]          the dispatcher: alice web, alice on, alice status, alice clock status, …
    ane-launcher <sub> [args]   the same, for scripts
"""

from __future__ import annotations

import os
import sys

from . import __version__, fetch, runtime, terminal
from .common import EXIT_USAGE, LauncherError, Out, load_settings, short_home, tail

COMMANDS = ("alice-on", "alice-off", "alice-status", "alice-restart", "alice-terminal", "alicefetch",
            "alice-help", "alice-web")

# `alice <sub>` → command name. Read-only API helpers map to ("api", <name>).
SUBCOMMANDS = {
    "on": "alice-on", "off": "alice-off", "status": "alice-status", "restart": "alice-restart",
    "terminal": "alice-terminal", "fetch": "alicefetch", "alicefetch": "alicefetch", "help": "alice-help",
    "web": "alice-web", "open": "alice-web", "logs": "_logs",
}
API_HELPERS = ("health", "clock", "rgb", "spotify", "info", "metrics")
LOGS = ("backend", "terminal", "launcher", "build")

USAGE = {
    "alice-on": "alice-on [--no-terminal] [--no-browser] [--demo|--live]\n"
                "  Start only the missing ANE components, reuse healthy ones, open the web UI once and\n"
                "  one managed Alice Terminal per session. Live (read-only) when an approved speaker\n"
                "  configuration exists, demo otherwise.",
    "alice-off": "alice-off\n  Stop launcher-managed ANE services and the managed Alice Terminal. Nothing else.",
    "alice-status": "alice-status [--json] [--device]\n"
                    "  Exit codes: 0 RUNNING, 1 PARTIAL, 3 STOPPED, 4 CONFLICT.\n"
                    "  --device forces a fresh read-only speaker check through the managed backend.",
    "alice-restart": "alice-restart [--no-terminal] [--no-browser] [--demo|--live]\n"
                     "  Rebuild what is outdated, then restart the managed backend. Performs alice-on when stopped.",
    "alice-terminal": "alice-terminal [--inline]\n"
                      "  Open an independent Alice Terminal window (works while ANE is stopped).\n"
                      "  --inline runs the Alice shell in the current terminal instead.",
    "alice-web": "alice web [--no-terminal]\n"
                 "  Open the web panel of the running ANE session in the default browser (again, even\n"
                 "  after the tab was closed). Uses the session's real port. Starts ANE like alice-on\n"
                 "  when it is not running; never restarts a running backend.",
}

HELP = """\
{title}

  Services (safe to repeat)
    alice-on            start what is missing, reuse what is healthy
    alice-off           stop launcher-managed services and the managed window
    alice-restart       rebuild outdated parts and restart the managed backend
    alice-status        RUNNING / PARTIAL / STOPPED / CONFLICT, speaker state, details
    alice web           open the web panel (starts ANE first when it is stopped)

  Alice Terminal
    alice-terminal      open an independent Alice Terminal window
    alicefetch          the fetch screen  (--compact, --privacy, --no-color)
    alice-help          this help  (also: alice help)

  alice <command> works from any shell:  alice on · alice off · alice status · alice restart
    alice web · alice terminal · alice fetch · alice help        (alice-web is the same as alice web)

  Read-only helpers (same names as the web terminal)
    alice health        backend /api/health
    alice clock status  display state      alice rgb status      light-ring state
    alice spotify status                   alice info · alice metrics
    alice logs [backend|terminal|launcher|build]

  The web terminal at {url}#/terminal offers the same read-only commands
  (help, alicefetch, status, clock status, rgb status, spotify status). It has no system shell.

  Speaker: live when an approved configuration exists (default: the original
  project's ane.local.conf, read but never modified); demo otherwise. --demo / --live override it.
  Safety: every process the launcher starts runs with ANE_CLOCK_WRITES=0, ANE_RGB_WRITES=0
  (unless launcher.conf has RGB_WRITES=1: any ring colour and animations),
  ANE_SPOTIFY_CONTROLS=0 and ANE_ALLOW_LAN=0, whatever the shell or a config file says.
  Clock/RGB: CLOCK_DIM=1 and RGB_PRESET=1 in the private launcher.conf grant separate actions
  on the main live panel: temporary native clock brightness and the verified blue 10% / 10 s frame.
  Audio: Sound Studio plays on the station only when the config file approves it with
  AUDIO_PLAYBACK=1 and AUDIO_BT_SINK=bluez_output.XX_XX_XX_XX_XX_XX.1 (optional
  AUDIO_STREAM_VOLUME=1-100). Live mode only; never another output; environment cannot grant it.
  Speech: Speak on Speaker uses Alice's own voice only when the config file has ALICE_SPEECH=1.
  Live mode only; it reaches the station's local speech service through ADB; env cannot grant it.
  Config: {config}
"""


def _opts(argv: list[str], allowed: set[str]) -> dict:
    opts: dict = {}
    for arg in argv:
        if arg not in allowed:
            raise LauncherError(f"unknown option {arg!r}", EXIT_USAGE)
        if arg == "--no-terminal":
            opts["terminal"] = False
        elif arg == "--no-browser":
            opts["browser"] = False
        elif arg in ("--json", "--device", "--inline"):
            opts[arg[2:]] = True
        elif arg in ("--demo", "--live"):
            opts["mode"] = arg[2:]
    return opts


def _dispatch(sub: str, args: list[str]) -> tuple[str, list[str]]:
    """Resolve `alice <sub> …` / `ane-launcher <sub> …` to an internal command name."""
    if sub in SUBCOMMANDS:
        return SUBCOMMANDS[sub], args
    if sub in API_HELPERS:
        # `alice clock status` mirrors the web terminal; the trailing word is optional.
        if args not in ([], ["status"]):
            raise LauncherError(f"usage: alice {sub} [status]", EXIT_USAGE)
        return "api", [sub]
    if sub.startswith("_") or sub == "api":
        return sub, args
    if f"alice-{sub}" in COMMANDS:
        return f"alice-{sub}", args
    if sub in COMMANDS:
        return sub, args
    raise LauncherError(f"unknown command 'alice {sub}'", EXIT_USAGE, hint="alice help lists the commands")


def _logs(settings, args: list[str]) -> int:
    which = args[0] if args else "backend"
    if which not in LOGS or len(args) > 1:
        raise LauncherError("alice logs: choose backend, terminal, launcher or build", EXIT_USAGE)
    path = settings.state_dir / f"{which}.log"
    lines = tail(path, 40)
    if not lines:
        print(f"(no {which} log yet: {short_home(path)})")
    for line in lines:
        print(line)
    return 0


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv if argv is None else argv)
    name = os.path.basename(argv[0])
    if name.startswith("echo-"):  # the series names for the same commands
        name = "alice-" + name[len("echo-"):]
    args = argv[1:]
    out = Out()
    try:
        if name in ("alice", "ane-launcher", "__main__.py", "cli.py"):
            if not args:
                if name == "alice":
                    name = "alice-help"
                else:
                    print("usage: ane-launcher <on|off|status|restart|terminal|fetch|help|web|…> …")
                    return EXIT_USAGE
            else:
                name, args = _dispatch(args[0], args[1:])
        if any(a in ("-h", "--help") for a in args) and name in USAGE:
            print("usage: " + USAGE[name])
            return 0
        if "--version" in args:
            print(f"ane-launcher {__version__}")
            return 0
        if "--demo" in args or "--live" in args:
            os.environ["ANE_LAUNCHER_MODE"] = "live" if "--live" in args else "demo"
        settings = load_settings()
        if name == "alice-on":
            return runtime.cmd_on(settings, out, _opts(args, {"--no-terminal", "--no-browser", "--demo", "--live"}))
        if name == "alice-off":
            _opts(args, set())
            return runtime.cmd_off(settings, out, {})
        if name == "alice-restart":
            return runtime.cmd_restart(settings, out, _opts(args, {"--no-terminal", "--no-browser", "--demo", "--live"}))
        if name == "alice-status":
            return runtime.cmd_status(settings, out, _opts(args, {"--json", "--device"}))
        if name == "alice-web":
            return runtime.cmd_web(settings, out, _opts(args, {"--no-terminal"}))
        if name == "alice-terminal":
            opts = _opts(args, {"--inline"})
            if opts.get("inline") or not terminal.has_display():
                if not opts.get("inline"):
                    if not sys.stdin.isatty():
                        raise LauncherError("no graphical session and no terminal to run in",
                                            hint="run alice-terminal from a desktop session or a TTY")
                    out.info("no graphical session — starting the Alice shell in this terminal")
                terminal.exec_inline(settings)
            pid = terminal.launch_standalone(settings)
            out.ok(f"Alice Terminal opened  {out.dim('standalone · PID ' + str(pid) + ' · not closed by alice-off')}")
            return 0
        if name == "alicefetch":
            return fetch.main(settings, args)
        if name == "alice-help":
            title = out.bold("Untitled Echo") + out.dim(" — commands")
            url = runtime.attach(settings).url if runtime.systemd.available() else settings.url
            print(HELP.format(title=title, url=url, config=short_home(settings.config_file)), end="")
            return 0
        if name == "api":
            if len(args) != 1:
                raise LauncherError("usage: ane-launcher api <name>", EXIT_USAGE)
            return runtime.cmd_api(settings, out, args[0])
        if name == "_logs":
            return _logs(settings, args)
        if name == "_close-terminal":
            return runtime.cmd_close_terminal(settings, out, args[0] if args else "")
        if name == "_open-ui":  # kept for old Alice Terminal sessions; alice web replaces it
            return runtime.cmd_web(settings, out, {"terminal": False})
        raise LauncherError(f"unknown command {name!r}", EXIT_USAGE)
    except LauncherError as e:
        out.err(str(e))
        if e.hint:
            print(f"  {e.hint}", file=sys.stderr)
        return e.code
    except KeyboardInterrupt:
        out.err("interrupted")
        return 130
