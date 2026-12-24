import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { PageProps } from "../App";
import { Switch } from "../components/ui";
import { describeDevice } from "../lib/clock";
import { percentOf, socName, type Info, type Metrics, type Spotify } from "../lib/live";
import { describeRing } from "../lib/rgb";
import {
  browseTerminalHistory, EMPTY_TERMINAL_INPUT, parseTerminalCommand, runTerminalCommand, TERMINAL_COMMANDS,
  type TerminalCommand, type TerminalResult,
} from "../lib/terminal";

/* ---------- Alice logo in block characters (left column of the fetch) ---------- */

/** The Alice mark — a rounded, upward-pointing ring with a heavy base — 20 columns wide. */
export const ALICE_LOGO = [
  "        ████",
  "       ██████",
  "      ████████",
  "     ████  ████",
  "    ████    ████",
  "   ████      ████",
  "   ████      ████",
  "  ████        ████",
  "  ████        ████",
  " ████          ████",
  " ████          ████",
  "████            ████",
  "████            ████",
  "████████████████████",
  "████████████████████",
  "████████████████████",
  " ██████████████████",
];

/* ---------- Facts ---------- */

const en = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const mib = (bytes: number) => `${en.format(bytes / 1024 ** 2)} MiB`;

function uptimeEn(seconds: number) {
  const m = Math.floor(seconds / 60);
  const d = Math.floor(m / 1440);
  const h = Math.floor(m / 60) % 24;
  const parts = [d && `${d} day${d === 1 ? "" : "s"}`, h && `${h} hour${h === 1 ? "" : "s"}`, `${m % 60} min${m % 60 === 1 ? "" : "s"}`];
  return parts.filter(Boolean).join(", ");
}

function usage(used: number | null, total: number | null) {
  if (used === null || total === null) return null;
  return `${mib(used)} / ${mib(total)} (${Math.round(percentOf(used, total) ?? 0)}%)`;
}

const SPOTIFY_STATE: Record<Spotify["playback"], string> = {
  playing: "playing", paused: "paused", loading: "loading", idle: "idle", external: "AirPlay/YouTube active",
};

type FactRow = [string, string | null];
type VisibleRow = [string, string];

function populatedRows(rows: FactRow[]): VisibleRow[] {
  return rows.filter((row): row is VisibleRow => row[1] !== null && row[1] !== "");
}

function playbackFact(spotify: Spotify) {
  return spotify.connected ? SPOTIFY_STATE[spotify.playback] : "receiver not connected";
}

/** fastfetch-style rows; a line the speaker did not report is not printed at all. */
export function factRows(info: Info, metrics: Metrics | null, spotify: Spotify | null, privacy = false) {
  const m = metrics;
  const soc = socName(info.soc);
  const cpu = soc && [soc, info.cpu_cores && `(${info.cpu_cores})`, info.cpu_max_mhz && `@ ${en.format(info.cpu_max_mhz / 1000)} GHz`]
    .filter(Boolean).join(" ");
  const rootUsed = info.rootfs_total_bytes !== null && info.rootfs_available_bytes !== null
    ? info.rootfs_total_bytes - info.rootfs_available_bytes : null;
  const dataUsed = m && m.storage_total_bytes !== null && m.storage_available_bytes !== null
    ? m.storage_total_bytes - m.storage_available_bytes : null;
  const track = spotify && !privacy && spotify.title
    ? `${SPOTIFY_STATE[spotify.playback]}: ${spotify.title}${spotify.artist ? ` — ${spotify.artist}` : ""}`
    : spotify ? playbackFact(spotify) : null;
  return populatedRows([
    ["OS", !privacy && info.os ? [info.os, info.arch].filter(Boolean).join(" ") : null],
    ["Host", privacy ? null : info.model],
    ["Kernel", !privacy && info.kernel ? `Linux ${info.kernel}` : null],
    ["Uptime", m?.uptime_seconds == null ? null : uptimeEn(m.uptime_seconds)],
    ["Packages", info.packages === null ? null : `${info.packages} (opkg)`],
    ["Shell", privacy ? null : info.shell],
    ["Firmware", privacy ? null : info.firmware],
    ["CPU", privacy ? null : cpu || null],
    ["CPU Usage", m?.cpu_percent == null ? null : `${en.format(m.cpu_percent)}%`],
    ["Temperature", m?.temperature_c == null ? null : `${en.format(m.temperature_c)}°C${!privacy && m.temperature_sensor ? ` (${m.temperature_sensor})` : ""}`],
    ["Memory", m ? usage(m.ram_used_bytes, m.ram_total_bytes) : null],
    ["Disk (/)", usage(rootUsed, info.rootfs_total_bytes)],
    ["Disk (/data)", m ? usage(dataUsed, m.storage_total_bytes) : null],
    ["Local IP (wlan0)", privacy ? null : info.ip],
    ["Processes", info.processes === null ? null : String(info.processes)],
    ["Spotify", track],
  ]);
}

/* ---------- Page ---------- */

function Prompt() {
  return <span className="aterm__prompt" aria-hidden="true">alice&gt;</span>;
}

function Rows({ rows }: { rows: readonly (readonly [string, string])[] }) {
  return (
    <dl className="afetch__list">
      {rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
  );
}

function AliceFetch({ children }: { children: ReactNode }) {
  return (
    <div className="afetch">
      <pre className="afetch__logo" aria-hidden="true">
        {ALICE_LOGO.map((row, n) => (
          <span key={n} className={`lg-${Math.floor((n * 6) / ALICE_LOGO.length)}`}>{row}</span>
        ))}
      </pre>
      <div className="afetch__facts">{children}</div>
    </div>
  );
}

const yesNo = (value: boolean) => value ? "да" : "нет";
const CLOCK_KIND = { time: "часы", text: "текст", blank: "погашен", unknown: "не распознан" };

export function TerminalOutput({ result, privacy }: { result: TerminalResult; privacy: boolean }) {
  if (result.kind === "notice") return <p className="aterm__line aterm__warn">{result.text}</p>;
  if (result.kind === "help") return <Rows rows={TERMINAL_COMMANDS} />;

  const demo = result.demo && <p className="aterm__line aterm__dim">Демо · вымышленные данные</p>;
  if (result.kind === "alicefetch") {
    const { info, metrics, spotify } = result;
    const rows = factRows(info, metrics, spotify, privacy);
    return (
      <AliceFetch>
        {demo}
        {!privacy && info.hostname && <p className="aterm__line aterm__key">{info.hostname}</p>}
        {rows.length ? <Rows rows={rows} /> : <p className="aterm__line aterm__dim">Сведений для показа нет.</p>}
      </AliceFetch>
    );
  }

  let rows: FactRow[];
  switch (result.kind) {
    case "status":
      rows = [
        ["Подключение", result.label],
        ["Адрес колонки", privacy ? null : result.host],
        ["Бэкенд только для чтения", result.readOnly === null ? null : yesNo(result.readOnly)],
      ];
      break;
    case "clock": {
      const { clock } = result;
      rows = [
        ["Дисплей", privacy ? CLOCK_KIND[clock.display.kind] : describeDevice(clock.display)],
        ["Яркость", `${clock.display.brightnessRaw}/${clock.display.brightnessMax}`],
        ["Управление", clock.controller],
        ["Ожидает восстановления", yesNo(clock.restorePending)],
      ];
      break;
    }
    case "rgb": {
      const { rgb } = result;
      rows = [
        ["Кольцо", describeRing(rgb.ring)],
        ["Яркость", `${rgb.ring.brightnessRaw}/${rgb.ring.brightnessMax}`],
        ["Управление", rgb.controller],
        ["Ожидает восстановления", yesNo(rgb.restorePending)],
      ];
      break;
    }
    case "spotify": {
      const { spotify } = result;
      rows = [
        ["Spotify Connect", playbackFact(spotify)],
        ["Приёмник подключён", yesNo(spotify.connected)],
        ["Ошибка сервиса", yesNo(spotify.service_error)],
        ["Трек", privacy ? null : spotify.title],
        ["Исполнитель", privacy ? null : spotify.artist],
        ["Альбом", privacy ? null : spotify.album],
      ];
      break;
    }
  }
  return <>{demo}<Rows rows={populatedRows(rows)} /></>;
}

/** Night ridge behind the terminal window, like a desktop wallpaper; purely decorative. */
function Backdrop() {
  return (
    <svg className="aterm__backdrop" viewBox="0 0 1200 600" preserveAspectRatio="xMidYMax slice" aria-hidden="true">
      <path className="aterm__ridge aterm__ridge--far"
        d="M0 330 L90 300 L170 318 L260 262 L340 290 L430 236 L520 280 L600 250 L690 296 L780 240 L880 286 L960 254 L1060 300 L1130 276 L1200 296 V600 H0 Z" />
      <path className="aterm__ridge aterm__ridge--mid"
        d="M0 410 L120 360 L210 384 L330 330 L420 372 L540 344 L640 392 L760 350 L860 380 L980 338 L1090 384 L1200 360 V600 H0 Z" />
      <path className="aterm__ridge aterm__ridge--near"
        d="M0 500 C160 450 280 470 400 452 C540 430 640 478 780 462 C920 446 1040 470 1200 448 V600 H0 Z" />
    </svg>
  );
}

type TerminalProps = Pick<PageProps, "conn" | "demo"> & {
  privacy: boolean;
  onPrivacyChange: (value: boolean) => void;
};

type TranscriptEntry = { id: number; command?: TerminalCommand; result: TerminalResult };
const HISTORY_LIMIT = 50;
const TRANSCRIPT_LIMIT = 60;

export function TerminalInfo({ conn, demo, privacy, onPrivacyChange }: TerminalProps) {
  const [input, setInput] = useState(EMPTY_TERMINAL_INPUT);
  const [history, setHistory] = useState<TerminalCommand[]>([]);
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [intro, setIntro] = useState(true);
  const [pending, setPending] = useState<TerminalCommand | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const sequence = useRef(0);

  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [entries, pending]);

  function append(result: TerminalResult, command?: TerminalCommand) {
    const entry: TranscriptEntry = { result, command, id: ++sequence.current };
    setEntries((previous) => [...previous, entry].slice(-TRANSCRIPT_LIMIT));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!input.value.trim()) return;
    const command = parseTerminalCommand(input.value);
    if (active.current && command !== "clear") return;
    setInput(EMPTY_TERMINAL_INPUT);
    field.current?.focus();
    if (!command) {
      append({ kind: "notice", text: "Неизвестная команда. Введите help." });
      return;
    }
    setHistory((previous) => [...previous, command].slice(-HISTORY_LIMIT));
    if (command === "clear") {
      active.current?.abort();
      active.current = null;
      setPending(null);
      setEntries([]);
      setIntro(false);
      return;
    }

    const controller = new AbortController();
    active.current = controller;
    setPending(command);
    try {
      const result = await runTerminalCommand(command, conn, demo, controller.signal);
      if (!controller.signal.aborted) append(result, command);
    } finally {
      if (active.current === controller && !controller.signal.aborted) {
        active.current = null;
        setPending(null);
      }
    }
  }

  return (
    <div className="terminal-page">
      <div className="aterm__desk">
        <Backdrop />
        <section className="aterm" aria-label="Консоль Алисы">
          <header className="aterm__bar">
            <span className="aterm__lights" aria-hidden="true"><i /><i /><i /></span>
            <span className="aterm__title">Alice Terminal<small>только чтение</small></span>
            <Switch checked={privacy} onChange={onPrivacyChange} label="Приватность" />
          </header>
          <div className="aterm__screen" ref={log} role="log" aria-label="Вывод команд" tabIndex={0}>
            {intro && (
              <AliceFetch>
                <p className="aterm__line">Введите <code>help</code> для списка команд.</p>
                <p className="aterm__line aterm__dim"><code>alicefetch</code> покажет сведения о колонке.</p>
              </AliceFetch>
            )}
            {entries.map(({ id, command, result }) => (
              <div className="aterm__entry" key={id}>
                {command && <p className="aterm__line"><Prompt /> {command}</p>}
                <TerminalOutput result={result} privacy={privacy} />
              </div>
            ))}
            {pending && <p className="aterm__line aterm__dim"><Prompt /> {pending} · выполняю…</p>}
          </div>
          <form className="aterm__form" aria-label="Ввод команды" onSubmit={submit}>
            <Prompt />
            <input
              ref={field}
              aria-label="Команда терминала"
              placeholder="help"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={input.value}
              onChange={(event) => setInput({ ...EMPTY_TERMINAL_INPUT, value: event.currentTarget.value })}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
                event.preventDefault();
                const step = event.key === "ArrowUp" ? 1 : -1;
                setInput((previous) => browseTerminalHistory(previous, history, step));
              }}
            />
            <button type="submit" className="btn btn--sm" disabled={!input.value.trim() || (pending !== null && parseTerminalCommand(input.value) !== "clear")}>
              Выполнить
            </button>
          </form>
        </section>
      </div>
    </div>
  );
}
