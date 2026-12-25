"""ANE launcher: idempotent local start/stop for Untitled Echo plus the Alice Terminal.

Standard library only. Every service it starts runs in a transient systemd --user unit whose
name and description carry a launcher marker; shutdown acts on those units and nothing else.
"""

__version__ = "0.2.0"
