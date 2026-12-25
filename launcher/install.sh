#!/usr/bin/env bash
# Install the ANE launcher commands for the current user.
#   launcher/install.sh             install (symlinks in ~/.local/bin + one desktop entry)
#   launcher/install.sh --check     show what is installed / conflicting, change nothing
#   launcher/install.sh --uninstall remove only what this script installed
#
# Never overwrites an existing file it did not create: a conflicting name is reported and skipped.
set -euo pipefail

HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
BIN_DIR="${HOME}/.local/bin"
APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
DESKTOP="${APP_DIR}/alice-terminal.desktop"
COMMANDS=(alice alice-on alice-off alice-status alice-restart alice-terminal alicefetch alice-help alice-web
          echo-on echo-off echo-status echo-terminal untitled-echo)
MODE="${1:-install}"
conflicts=0

ours() { [ -L "$1" ] && case "$(readlink -f "$1")" in "$HERE"/bin/*) true ;; *) false ;; esac; }

case "$MODE" in
  install|--check)
    [ "$MODE" = install ] && mkdir -p "$BIN_DIR" "$APP_DIR"
    for name in "${COMMANDS[@]}"; do
      target="$BIN_DIR/$name"
      if ours "$target"; then
        echo "✓ $name already installed"
      elif [ -e "$target" ] || [ -L "$target" ]; then
        echo "✗ $name: $target already exists and is not this launcher — left untouched" >&2
        conflicts=$((conflicts + 1))
      elif command -v "$name" >/dev/null 2>&1; then
        echo "✗ $name: another '$name' is on PATH at $(command -v "$name") — not shadowing it" >&2
        conflicts=$((conflicts + 1))
      elif [ "$MODE" = install ]; then
        ln -s "$HERE/bin/$name" "$target"
        echo "✓ $name → $target"
      else
        echo "· $name not installed"
      fi
    done
    if [ -e "$DESKTOP" ] && ! grep -q '^X-ANE-Launcher=1$' "$DESKTOP"; then
      echo "✗ $DESKTOP exists and is not ours — left untouched" >&2
      conflicts=$((conflicts + 1))
    elif [ "$MODE" = install ]; then
      cat >"$DESKTOP" <<EOF
[Desktop Entry]
Type=Application
Name=Untitled Echo Terminal
GenericName=Terminal
Comment=Untitled Echo terminal (works while ANE is stopped)
Exec=$HERE/bin/alice-terminal
Icon=$HOME/.local/share/icons/untitled/untitled-echo.svg
Terminal=false
Categories=System;TerminalEmulator;
StartupWMClass=ane-alice-terminal
X-ANE-Launcher=1
EOF
      echo "✓ desktop entry → $DESKTOP"
    fi
    case ":$PATH:" in *":$BIN_DIR:"*) ;; *) echo "! $BIN_DIR is not on PATH (fish: fish_add_path ~/.local/bin)";; esac
    ;;
  --uninstall)
    for name in "${COMMANDS[@]}"; do
      if ours "$BIN_DIR/$name"; then rm "$BIN_DIR/$name"; echo "✓ removed $name"; fi
    done
    if [ -e "$DESKTOP" ] && grep -q '^X-ANE-Launcher=1$' "$DESKTOP"; then rm "$DESKTOP"; echo "✓ removed desktop entry"; fi
    ;;
  *) echo "usage: $0 [--check|--uninstall]" >&2; exit 2 ;;
esac
[ "$conflicts" -eq 0 ] || { echo "$conflicts conflict(s) — nothing was overwritten" >&2; exit 1; }
