#!/usr/bin/env bash
# Alice Nexus Edition — READ-ONLY discovery (ANE-01 prep), revision 2
#
# Collects facts about the speaker and the existing YAPanel source so the
# next milestone can be built on verified APIs instead of guesses.
#
# SPEAKER
#   * Only commands from a fixed allow-list are run (getprop of named keys,
#     uname, ls, cat/head of /proc and /sys files, ps with process NAMES only).
#     No user-controlled command strings. No opkg/yam/pm/setprop/echo >.
#   * Entware package list is read from /opt/lib/opkg/status with grep —
#     `opkg` itself is never executed (it would create a lock file).
#   * Nothing is written, restarted, installed or removed by the script.
#     Side effects outside its control: adbd/dropbear/Luna may log the
#     connection; an SSH login (only with --ssh) is recorded in login logs.
#
# YOUR PC
#   * Writes only ./discovery/report-<time>.txt (mode 600) and a temp file in
#     /tmp that is deleted on exit.
#   * adb: if the adb server was not running, it is stopped again at the end;
#     if the speaker was not connected before, it is disconnected at the end.
#     First-ever adb use creates ~/.android/adbkey (adb does this itself);
#     the report says whether that happened.
#   * ssh (only with --ssh): StrictHostKeyChecking=yes and UpdateHostKeys=no,
#     so ~/.ssh/known_hosts is never modified; agent/X11/port forwarding and
#     connection multiplexing are forced off.
#   * Nothing listens on the network. Outbound connections go only to --host.
#
# USAGE (works from fish too — it always runs under bash):
#   bash scripts/probe-readonly.sh --plan                      # show actions, touch nothing
#   bash scripts/probe-readonly.sh --host 192.168.1.50
#   bash scripts/probe-readonly.sh --host 192.168.1.50 --no-adb
#   bash scripts/probe-readonly.sh --host 192.168.1.50 --ssh [--ssh-user root]
#   bash scripts/probe-readonly.sh --yapanel ~/Projects/yapanel-web --no-device
#
# Review the report before sharing — it contains your LAN address.

set -u
set -o pipefail

HOST=""
ADB_PORT=5555
SSH_PORT=2222
LUNA_PORT=8100
GLAGOL_PORT=1961
YAPANEL="${HOME}/Projects/yapanel-web"
DO_ADB=1
DO_DEVICE=1
DO_SSH=0
SSH_USER=root
PLAN=0

usage() { sed -n '2,38p' "$0"; exit "${1:-0}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST="${2:-}"; shift 2 ;;
    --adb-port) ADB_PORT="${2:-}"; shift 2 ;;
    --ssh-port) SSH_PORT="${2:-}"; shift 2 ;;
    --luna-port) LUNA_PORT="${2:-}"; shift 2 ;;
    --yapanel) YAPANEL="${2:-}"; shift 2 ;;
    --no-adb) DO_ADB=0; shift ;;
    --ssh) DO_SSH=1; shift ;;
    --ssh-user) SSH_USER="${2:-}"; shift 2 ;;
    --no-device) DO_DEVICE=0; shift ;;
    --plan) PLAN=1; shift ;;
    -h|--help) usage 0 ;;
    *) echo "unknown option: $1" >&2; usage 2 ;;
  esac
done

# ------------------------------------------------------------ allow-lists ---
# The ONLY commands ever sent to the speaker. Never built from user input.
READ_ONLY_CMDS=(
  "getprop ro.product.model"
  "getprop ro.product.device"
  "getprop ro.product.manufacturer"
  "getprop ro.build.display.id"
  "getprop ro.build.version.release"
  "getprop ro.build.version.incremental"
  "uname -a"
  "cat /proc/uptime"
  "cat /proc/loadavg"
  "head -5 /proc/meminfo"
  "head -20 /proc/cpuinfo"
  "df -h"
  "ls /sys/class/leds"
  "ls /sys/class/thermal"
  "cat /sys/class/thermal/thermal_zone0/type /sys/class/thermal/thermal_zone0/temp"
  "ls /sys/class/backlight"
  "ls /sys/bus/i2c/devices"
  "ls /dev"
  "ls /opt /opt/bin"
)
# Process NAMES only (no command-line arguments, which may contain secrets).
PS_NAMES='ps -A -o PID,NAME 2>/dev/null || ps -o pid,comm 2>/dev/null || echo "ps: name-only listing not supported, skipped"'
LED_READS='for d in /sys/class/leds/*; do echo "== $d"; for f in brightness max_brightness trigger multi_index multi_intensity; do [ -r "$d/$f" ] && echo "$f: $(head -c 300 "$d/$f" 2>/dev/null)"; done; done'
OPKG_READ='if [ -r /opt/lib/opkg/status ]; then grep -E "^(Package|Version):" /opt/lib/opkg/status; else echo "/opt/lib/opkg/status not found"; fi'
SSH_CMDS=("uname -a" "cat /proc/loadavg" "ls /sys/class/leds")
SSH_OPTS=(
  -T                                   # no terminal
  -o BatchMode=yes                     # never prompt for a password
  -o ConnectTimeout=5
  -o StrictHostKeyChecking=yes         # unknown/changed host key → refuse
  -o UpdateHostKeys=no                 # never rewrite known_hosts
  -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes
  -o ControlMaster=no -o ControlPath=none
)

if [ "$PLAN" = 1 ]; then
  cat <<EOF
План действий probe-readonly.sh (ничего не выполняется):

Локально:
  - чтение исходников: ${YAPANEL} (find, rg/grep, head)
  - запись отчёта: ./discovery/report-<время>.txt (права 600)

Сеть (только к --host):
  - TCP connect/close: ${ADB_PORT} (adb), ${SSH_PORT} (ssh), ${LUNA_PORT} (luna), ${GLAGOL_PORT} (glagol)
  - чтение SSH-баннера на ${SSH_PORT}
  - HTTP GET / на ${LUNA_PORT} (без редиректов)

ADB (если порт открыт и не указан --no-adb):
  - adb connect <host>:${ADB_PORT}; в конце — disconnect/kill-server, если до запуска их не было
  - adb shell, по одной команде:
$(printf '      %s\n' "${READ_ONLY_CMDS[@]}")
      ${PS_NAMES}
      ${LED_READS}
      ${OPKG_READ}

SSH (только с --ssh): ssh ${SSH_OPTS[*]} -p ${SSH_PORT} ${SSH_USER}@<host> <команда>
$(printf '      %s\n' "${SSH_CMDS[@]}")
EOF
  exit 0
fi

# Fall back to ane.local.conf for the host.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -z "$HOST" ] && [ -f "$SCRIPT_DIR/../ane.local.conf" ]; then
  HOST="$(grep -E '^\s*ANE_DEVICE_HOST\s*=' "$SCRIPT_DIR/../ane.local.conf" | tail -1 | cut -d= -f2- | tr -d ' "'"'")"
fi

# Strict validation: bare hostname/IPv4 only (no scheme, user@, port, path).
if [ "$DO_DEVICE" = 1 ]; then
  if [ -z "$HOST" ]; then
    echo "Нужен --host <IP колонки> (или ANE_DEVICE_HOST в ane.local.conf), либо --no-device." >&2
    exit 2
  fi
  if ! printf '%s' "$HOST" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$'; then
    echo "Недопустимый адрес хоста: $HOST" >&2
    exit 2
  fi
fi
for p in "$ADB_PORT" "$SSH_PORT" "$LUNA_PORT"; do
  case "$p" in ''|*[!0-9]*) echo "Недопустимый порт: $p" >&2; exit 2 ;; esac
  [ "$p" -ge 1 ] && [ "$p" -le 65535 ] || { echo "Недопустимый порт: $p" >&2; exit 2; }
done
case "$SSH_USER" in ''|*[!A-Za-z0-9_.-]*) echo "Недопустимое имя пользователя SSH" >&2; exit 2 ;; esac

OUT_DIR="$(pwd)/discovery"
mkdir -p "$OUT_DIR"
REPORT="$OUT_DIR/report-$(date +%Y%m%d-%H%M%S).txt"
( umask 077; : > "$REPORT" )

TMP_FILES=()
ADB_CLEANUP=""
cleanup() {
  [ ${#TMP_FILES[@]} -gt 0 ] && rm -f "${TMP_FILES[@]}"
  case "$ADB_CLEANUP" in
    kill-server) adb kill-server >/dev/null 2>&1 ;;
    disconnect) adb disconnect "$HOST:$ADB_PORT" >/dev/null 2>&1 ;;
  esac
}
trap cleanup EXIT
trap 'exit 130' INT TERM

redact() {
  # Hide anything that looks like a credential. Order matters: token-shaped
  # values first, then CLI flags, then generic key=value / key: value pairs.
  sed -E \
    -e 's/(Bearer|OAuth|Basic)[[:space:]]+[A-Za-z0-9._~+\/=-]{6,}/\1 [REDACTED]/g' \
    -e 's/-----BEGIN [A-Z ]*PRIVATE KEY-----.*/[REDACTED PRIVATE KEY]/' \
    -e 's/(--?(password|passwd|pass|token|access-token|refresh-token|client-secret|secret|api-key|apikey|auth)[[:space:]=]+)[^[:space:]]+/\1[REDACTED]/Ig' \
    -e 's/([?&](token|key|access_token|sig|signature|password)=)[^&[:space:]"'"'"'`]+/\1[REDACTED]/Ig' \
    -e 's/((pass(word)?|passwd|secret|token|api[_-]?key|private[_-]?key|cookie|session[_-]?id)[A-Za-z_]*["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"'`]?)[^[:space:],;"'"'"'`]+/\1[REDACTED]/Ig'
}

log() { printf '%s\n' "$*" | redact | tee -a "$REPORT"; }
section() { log ""; log "=== $* ==="; }
have() { command -v "$1" >/dev/null 2>&1; }
relpath() { while IFS= read -r l; do printf '%s\n' "${l/#"$YAPANEL"/.}"; done; }

tcp_check() { # host port → open/closed (connect, then close immediately)
  timeout 2 bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$1" "$2" 2>/dev/null && echo open || echo closed
}

section "ANE read-only discovery (rev 2)"
log "date:   $(date -Iseconds)"
log "host:   ${HOST:-(skipped)}"
log "client: $(uname -srm)"
for t in adb ssh curl rg git cargo node; do log "tool $t: $(have "$t" && echo yes || echo no)"; done

# ---------------------------------------------------------------- YAPanel ---
section "YAPanel source: $YAPANEL"
if [ -d "$YAPANEL" ]; then
  log "-- tree (depth 3, без node_modules/.git/dist/build/target):"
  find "$YAPANEL" -maxdepth 3 \( -name node_modules -o -name .git -o -name dist -o -name build -o -name target \) -prune -o -print 2>/dev/null \
    | relpath | sort | head -200 | while IFS= read -r l; do log "  $l"; done
  for f in package.json Cargo.toml README.md README; do
    [ -f "$YAPANEL/$f" ] && { log "-- $f (first 60 lines):"; head -60 "$YAPANEL/$f" | while IFS= read -r l; do log "  $l"; done; }
  done
  log "-- API-like references (fetch/axios/WebSocket/ports/paths); .env* files are never read:"
  PATTERN='fetch\(|axios|new WebSocket|ws://|wss://|http://|https://|/api/|:8100|:5555|:2222|:1961|glagol|luna|adb |ssh |/sys/class|/dev/|led|rgb|brightness|display|segment|volume|spotify|soloist|spotiya|yam|opkg|entware'
  if have rg; then
    rg -n -i --no-heading -g '!node_modules' -g '!dist' -g '!build' -g '!.env*' -g '!*.lock' -g '!package-lock.json' -g '!*.min.*' -g '!*.map' -g '!*.pem' -g '!*.key' \
      -e "$PATTERN" "$YAPANEL" 2>/dev/null | cut -c1-220 | head -400
  else
    grep -RniE --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.git --exclude='.env*' --exclude='*.lock' --exclude='*.min.*' --exclude='*.map' --exclude='*.pem' --exclude='*.key' \
      "$PATTERN" "$YAPANEL" 2>/dev/null | cut -c1-220 | head -400
  fi | relpath | while IFS= read -r l; do log "  $l"; done
else
  log "не найдено (укажите --yapanel <путь>)"
fi

[ "$DO_DEVICE" = 1 ] || { section "device checks skipped (--no-device)"; log "report: $REPORT"; exit 0; }

# ------------------------------------------------------------------ Ports ---
section "TCP ports on $HOST"
for pair in "adb:$ADB_PORT" "ssh:$SSH_PORT" "luna:$LUNA_PORT" "glagol:$GLAGOL_PORT"; do
  name="${pair%%:*}"; port="${pair##*:}"
  log "  $name ($port): $(tcp_check "$HOST" "$port")"
done

# ------------------------------------------------------------------- SSH ----
section "SSH banner ($SSH_PORT)"
if [ "$(tcp_check "$HOST" "$SSH_PORT")" = open ]; then
  banner="$(timeout 3 bash -c 'exec 3<>"/dev/tcp/$0/$1"; head -c 200 <&3' "$HOST" "$SSH_PORT" 2>/dev/null | head -1 | tr -cd '[:print:]')"
  log "  banner: ${banner:-(none)}"
else
  log "  closed"
fi

# ------------------------------------------------------------------- Luna ---
section "Luna web UI (GET / only)"
if have curl; then
  luna_tmp="$(mktemp)"; TMP_FILES+=("$luna_tmp")
  # -sS quiet but show errors; -m 5 timeout; no -L, so redirects are not followed
  code="$(curl -sS -m 5 -o "$luna_tmp" -w '%{http_code}' "http://$HOST:$LUNA_PORT/" 2>/dev/null)" || true
  [ -n "$code" ] && [ "$code" != 000 ] || code="нет ответа"
  log "  HTTP status: $code"
  if [ -s "$luna_tmp" ]; then
    log "  title: $(grep -io '<title>[^<]*' "$luna_tmp" | head -1 | sed 's/<title>//I')"
    log "  script/link assets referenced by the page:"
    grep -oE '(src|href)="[^"]+"' "$luna_tmp" | head -40 | while IFS= read -r l; do log "    $l"; done
    log "  API-like strings inside the HTML:"
    grep -oE '["'"'"'](/api/[^"'"'"' ]+|/[a-z_]+\.(cgi|php|json))["'"'"']' "$luna_tmp" | sort -u | head -60 | while IFS= read -r l; do log "    $l"; done
  fi
  log "  (JS-бандл Luna не скачивается. Для изучения API откройте http://$HOST:$LUNA_PORT/ в браузере,"
  log "   вкладка Network. НЕ нажимайте кнопки, меняющие настройки.)"
else
  log "  curl not installed"
fi

# -------------------------------------------------------------------- ADB ---
adb_shell() { timeout 10 adb -s "$SERIAL" shell "$1" 2>&1 | tr -d '\r'; }

section "ADB ($ADB_PORT) — read-only allow-list"
if [ "$DO_ADB" = 0 ]; then
  log "  skipped (--no-adb)"
elif ! have adb; then
  log "  adb not installed (sudo pacman -S android-tools)"
elif [ "$(tcp_check "$HOST" "$ADB_PORT")" != open ]; then
  log "  port closed"
else
  SERIAL="$HOST:$ADB_PORT"
  [ -e "$HOME/.android/adbkey" ] && had_key=yes || had_key=no
  pgrep -x adb >/dev/null 2>&1 && server_before=yes || server_before=no
  if [ "$server_before" = yes ] && adb devices 2>/dev/null | grep -q "^$SERIAL[[:space:]]"; then
    connected_before=yes
  else
    connected_before=no
  fi
  if [ "$server_before" = no ]; then ADB_CLEANUP=kill-server
  elif [ "$connected_before" = no ]; then ADB_CLEANUP=disconnect
  fi
  log "  host state before: adb server running=$server_before, $SERIAL connected=$connected_before, ~/.android/adbkey existed=$had_key"
  log "  adb connect: $(timeout 8 adb connect "$SERIAL" 2>&1 | tr -d '\r')"
  state="$(timeout 5 adb -s "$SERIAL" get-state 2>&1 | tr -d '\r')"
  log "  state: $state"
  [ "$had_key" = no ] && [ -e "$HOME/.android/adbkey" ] && log "  note: adb created ~/.android/adbkey (first use of adb on this PC)"
  if [ "$state" = device ]; then
    for cmd in "${READ_ONLY_CMDS[@]}"; do
      log "-- \$ $cmd"
      adb_shell "$cmd" | head -120 | while IFS= read -r l; do log "   $l"; done
    done
    log "-- LED attributes (read-only)"
    adb_shell "$LED_READS" | head -200 | while IFS= read -r l; do log "   $l"; done
    log "-- process names (no arguments)"
    adb_shell "$PS_NAMES" | head -400 | while IFS= read -r l; do log "   $l"; done
    log "-- processes of interest"
    adb_shell "$PS_NAMES" \
      | grep -iE 'luna|yam|spot|soloist|librespot|quasar|alice|glagol|led|display|clock|dropbear|entware|opkg' \
      | while IFS= read -r l; do log "   $l"; done
    log "-- Entware packages (from /opt/lib/opkg/status; opkg is NOT executed)"
    adb_shell "$OPKG_READ" | head -600 | while IFS= read -r l; do log "   $l"; done
  else
    log "  device not in 'device' state — nothing was run (unauthorized/offline?)"
  fi
  log "  cleanup at exit: ${ADB_CLEANUP:-none (state left as it was before the script)}"
fi

# ------------------------------------------------------- SSH (opt-in) -------
section "SSH commands (opt-in, --ssh)"
if [ "$DO_SSH" = 1 ] && have ssh; then
  log "  existing keys/agent are used for auth only; known_hosts is not modified."
  log "  if the host key is unknown, ssh refuses — add it yourself after verifying the fingerprint."
  for cmd in "${SSH_CMDS[@]}"; do
    log "-- \$ $cmd"
    timeout 10 ssh "${SSH_OPTS[@]}" -p "$SSH_PORT" "$SSH_USER@$HOST" "$cmd" 2>&1 \
      | head -60 | while IFS= read -r l; do log "   $l"; done
  done
else
  log "  skipped"
fi

section "done"
log "report: $REPORT"
log "Проверьте отчёт перед отправкой: в нём есть IP-адрес вашей колонки."
