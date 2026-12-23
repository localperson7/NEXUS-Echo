import type { ReactNode } from "react";
import type { PageProps } from "../App";
import { Icon } from "../components/Icon";
import { percentOf, socName, type Info, type Metrics, type Spotify } from "../lib/live";
import { useLive } from "../lib/useLive";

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

/** fastfetch-style rows; a line the speaker did not report is not printed at all. */
export function factRows(info: Info, metrics: Metrics | null, spotify: Spotify | null) {
  const m = metrics;
  const soc = socName(info.soc);
  const cpu = soc && [soc, info.cpu_cores && `(${info.cpu_cores})`, info.cpu_max_mhz && `@ ${en.format(info.cpu_max_mhz / 1000)} GHz`]
    .filter(Boolean).join(" ");
  const rootUsed = info.rootfs_total_bytes !== null && info.rootfs_available_bytes !== null
    ? info.rootfs_total_bytes - info.rootfs_available_bytes : null;
  const dataUsed = m && m.storage_total_bytes !== null && m.storage_available_bytes !== null
    ? m.storage_total_bytes - m.storage_available_bytes : null;
  const track = spotify && spotify.title
    ? `${SPOTIFY_STATE[spotify.playback]}: ${spotify.title}${spotify.artist ? ` — ${spotify.artist}` : ""}`
    : spotify ? (spotify.connected ? SPOTIFY_STATE[spotify.playback] : "receiver not connected") : null;
  const rows: [string, string | null][] = [
    ["OS", info.os && [info.os, info.arch].filter(Boolean).join(" ")],
    ["Host", info.model],
    ["Kernel", info.kernel && `Linux ${info.kernel}`],
    ["Uptime", m?.uptime_seconds == null ? null : uptimeEn(m.uptime_seconds)],
    ["Packages", info.packages === null ? null : `${info.packages} (opkg)`],
    ["Shell", info.shell],
    ["Firmware", info.firmware],
    ["CPU", cpu || null],
    ["CPU Usage", m?.cpu_percent == null ? null : `${en.format(m.cpu_percent)}%`],
    ["Temperature", m?.temperature_c == null ? null : `${en.format(m.temperature_c)}°C${m.temperature_sensor ? ` (${m.temperature_sensor})` : ""}`],
    ["Memory", m ? usage(m.ram_used_bytes, m.ram_total_bytes) : null],
    ["Disk (/)", usage(rootUsed, info.rootfs_total_bytes)],
    ["Disk (/data)", m ? usage(dataUsed, m.storage_total_bytes) : null],
    ["Local IP (wlan0)", info.ip],
    ["Processes", info.processes === null ? null : String(info.processes)],
    ["Spotify", track],
  ];
  return rows.filter((r): r is [string, string] => r[1] !== null && r[1] !== "");
}

/* ---------- Page ---------- */

function Prompt({ host, children }: { host: string; children?: ReactNode }) {
  return (
    <p className="aterm__line">
      <span className="aterm__user">root</span>
      <span className="aterm__at">@</span>
      <span className="aterm__host">{host}</span>
      <span className="aterm__dim">:~# </span>
      {children}
    </p>
  );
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

export function TerminalInfo({ status, demo, setDemo, go }: PageProps) {
  const live = status?.mode === "live";
  const info = useLive("info", live);
  const metrics = useLive("metrics", live);
  const spotify = useLive("spotify", live);
  const i = info.value?.state === "ok" ? info.value : null;
  const host = i?.hostname ?? "station";
  const address = i?.ip ?? status?.device.host ?? null;

  // Without confirmed data the right column carries only the reason; the logo stays.
  let facts: ReactNode;
  if (demo || status?.synthetic) {
    facts = <p className="aterm__line aterm__warn">alicefetch: демо-режим. Терминал показывает только настоящую колонку.</p>;
  } else if (status && !live) {
    facts = <p className="aterm__line aterm__warn">alicefetch: адрес колонки не задан (ANE_DEVICE_HOST в ane.local.conf).</p>;
  } else if (info.value && info.value.state !== "ok") {
    facts = <p className="aterm__line aterm__err">alicefetch: {info.value.message}</p>;
  } else if (!i) {
    facts = <p className="aterm__line aterm__dim">{info.error ? `alicefetch: ${info.error}` : "собираю сведения о колонке…"}</p>;
  } else {
    const rows = factRows(i, metrics.value?.state === "ok" ? metrics.value : null,
      spotify.value?.state === "ok" ? spotify.value : null);
    const title = `root@${host}`;
    facts = (
      <>
        <p className="aterm__line">
          <span className="aterm__key">root</span>
          <span className="aterm__at">@</span>
          <span className="aterm__key">{host}</span>
        </p>
        <p className="aterm__line aterm__rule" aria-hidden="true">{"-".repeat(title.length)}</p>
        <dl className="afetch__list">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </>
    );
  }
  const output = (
    <div className="afetch">
      <pre className="afetch__logo" aria-hidden="true">
        {ALICE_LOGO.map((row, n) => (
          // six tones from violet at the tip to Alice blue at the base
          <span key={n} className={`lg-${Math.floor((n * 6) / ALICE_LOGO.length)}`}>{row}</span>
        ))}
      </pre>
      <div className="afetch__facts">{facts}</div>
    </div>
  );

  return (
    <div className="terminal-page">
      <div className="aterm__desk">
        <Backdrop />
        <section className="aterm" aria-label={`Терминал Алисы: колонка ${host}`}>
          <header className="aterm__bar">
            <span className="aterm__lights" aria-hidden="true"><i /><i /><i /></span>
            <span className="aterm__title">adb shell · root@{address ?? host}</span>
            <span className="aterm__tag">только чтение</span>
          </header>
          <div className="aterm__screen">
            <Prompt host={host}>alicefetch</Prompt>
            {output}
            <Prompt host={host}><span className="aterm__cursor" aria-hidden="true" /></Prompt>
          </div>
        </section>
      </div>

      <div className="terminal-page__foot">
        <p className="subtle">
          Вывод в стиле fastfetch собирается командами чтения через уже подключённый ADB: <code>uname</code>,{" "}
          <code>/proc</code>, <code>/etc/os-release</code>, <code>df</code>. Строки без подтверждённых данных не
          показываются. Команды вводить нельзя.
        </p>
        <div className="row">
          {(demo || status?.synthetic) ? (
            <button className="btn btn--sm" onClick={() => setDemo(false)}>Выключить демо</button>
          ) : status && !live ? (
            <button className="btn btn--sm" onClick={() => go("connection")}>Настроить подключение</button>
          ) : (
            <button className="btn btn--sm" onClick={() => { info.retry(); metrics.retry(); spotify.retry(); }}>
              <Icon name="refresh" size={14} /> Обновить
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
