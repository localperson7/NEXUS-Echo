#!/usr/bin/env bash
# Build the frontend and run the backend on http://127.0.0.1:8787/
#   ./scripts/dev.sh            — build once, run backend
#   ./scripts/dev.sh --watch    — also rebuild the frontend on change
#   ./scripts/dev.sh --release  — optimized backend build
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WATCH=0; PROFILE=()
for a in "$@"; do
  case "$a" in
    --watch) WATCH=1 ;;
    --release) PROFILE=(--release) ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

cd "$ROOT/frontend"
if [ ! -d node_modules ]; then
  echo "→ installing frontend dependencies (npm install)…"
  npm install --no-audit --no-fund
fi
echo "→ building frontend"
node build.mjs

WATCH_PID=""
if [ "$WATCH" = 1 ]; then
  node build.mjs --watch & WATCH_PID=$!
  trap '[ -n "$WATCH_PID" ] && kill "$WATCH_PID" 2>/dev/null' EXIT
fi

cd "$ROOT/backend"
export ANE_STATIC_DIR="$ROOT/frontend/dist"
[ -f "$ROOT/ane.local.conf" ] && export ANE_CONFIG="$ROOT/ane.local.conf"
echo "→ starting backend (Ctrl+C to stop)"
cargo run "${PROFILE[@]}" --quiet
