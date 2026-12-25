import { parseClock, type ClockOk } from "./clock";
import { TIMEOUT_MS } from "./freshness";
import { fetchLive, parseInfo, parseMetrics, parseSpotify, type Info, type Metrics, type Spotify, type Unavailable } from "./live";
import { parseRgb, type RgbOk } from "./rgb";
import { deviceLink, LINK_CODE, type Link } from "./link";
import type { ConnectionState, ServiceStatus } from "./types";

export const TERMINAL_COMMANDS = [
  ["help", "Список команд"],
  ["alicefetch", "Сведения о колонке"],
  ["status", "Состояние подключения к ANE"],
  ["clock status", "Текущее состояние дисплея"],
  ["rgb status", "Текущее состояние кольца"],
  ["spotify status", "Состояние Spotify Connect"],
  ["storage status", "Свободное место на /data и /"],
  ["services", "Сервисы колонки: сеть, Spotiya, владелец дисплея и кольца"],
  ["clear", "Очистить вывод"],
] as const;

export type TerminalCommand = typeof TERMINAL_COMMANDS[number][0];

export function parseTerminalCommand(input: string): TerminalCommand | undefined {
  const normalized = input.trim().toLowerCase().replace(/\s+/g, " ");
  return TERMINAL_COMMANDS.find(([command]) => command === normalized)?.[0];
}

/**
 * Tab completion over the fixed command list (nothing else can be completed).
 * One match → the full command; several → their longest common prefix and the candidates.
 */
export function completeTerminalCommand(input: string): { value: string; options: TerminalCommand[] } {
  const spaced = input.trimStart().toLowerCase().replace(/\s+/g, " ");
  const all = TERMINAL_COMMANDS.map(([c]) => c);
  // "clock status " (trailing space) still completes: fall back to the trimmed text.
  const typed = all.some((c) => c.startsWith(spaced)) ? spaced : spaced.trimEnd();
  const options = all.filter((c) => c.startsWith(typed));
  if (options.length === 0) return { value: input, options: [] };
  if (options.length === 1) return { value: options[0]!, options: [] };
  let prefix: string = options[0]!;
  for (const o of options) while (!o.startsWith(prefix)) prefix = prefix.slice(0, -1);
  return { value: prefix.length > typed.length ? prefix : input, options };
}

export type TerminalInput = { value: string; draft: string; offset: number };
export const EMPTY_TERMINAL_INPUT: TerminalInput = { value: "", draft: "", offset: 0 };

export function browseTerminalHistory(input: TerminalInput, history: readonly TerminalCommand[], step: 1 | -1): TerminalInput {
  const offset = Math.max(0, Math.min(history.length, input.offset + step));
  if (offset === input.offset) return input;
  const draft = input.offset === 0 ? input.value : input.draft;
  return { offset, draft, value: history[history.length - offset] ?? draft };
}

type TranscriptViewport = Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">;

/** Follow new output only when requested. Reading older entries leaves scrollTop alone. */
export function syncTerminalScroll(viewport: TranscriptViewport, follow: boolean): boolean {
  const bottom = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  if (follow) viewport.scrollTop = bottom;
  // scrollTop can be fractional while the two height properties are integers.
  return bottom - viewport.scrollTop <= 1;
}

export type TerminalResult =
  | { kind: "notice"; text: string }
  | { kind: "help" }
  | { kind: "status"; label: string; code: string; hint: string; host: string | null; readOnly: boolean | null; demo: boolean }
  | { kind: "storage"; metrics: Metrics | null; info: Info | null; demo: boolean }
  | { kind: "services"; probes: ServiceStatus[]; spotify: Spotify | null; clock: ClockOk | null; rgb: RgbOk | null; demo: boolean }
  | { kind: "alicefetch"; info: Info; metrics: Metrics | null; spotify: Spotify | null; demo: boolean }
  | { kind: "clock"; clock: ClockOk; demo: boolean }
  | { kind: "rgb"; rgb: RgbOk; demo: boolean }
  | { kind: "spotify"; spotify: Spotify; demo: boolean };

const DEVICE_ISSUES: Record<Unavailable["state"], string> = {
  unavailable: "Колонка не вернула данные.",
  unconfigured: "Адрес колонки не задан.",
  adb_unavailable: "Локальный сервер ADB недоступен.",
  offline: "Колонка недоступна.",
  invalid_data: "Ответ колонки не удалось распознать.",
};

const notice = (text: string): TerminalResult => ({ kind: "notice", text });

const DEMO_READINGS = {
  info: parseInfo({
    state: "ok", model: "Станция Мини 2", os: "Buildroot", cpu_cores: 4, cpu_max_mhz: 1200,
    processes: 120, packages: 48, rootfs_total_bytes: 64 * 1024 ** 2, rootfs_available_bytes: 16 * 1024 ** 2,
  }),
  metrics: parseMetrics({
    state: "ok", cpu_percent: 8, uptime_seconds: 3960, temperature_c: 42,
    ram_used_bytes: 128 * 1024 ** 2, ram_total_bytes: 256 * 1024 ** 2,
    storage_total_bytes: 88 * 1024 ** 2, storage_available_bytes: 30 * 1024 ** 2,
  }),
  spotify: parseSpotify({ state: "ok", playback: "idle", receiver: true, supervisor: true, connected: true }),
  clock: parseClock({
    state: "ok", controller: "quasar",
    display: { kind: "time", text: "1200", segments: ["bc", "abdeg", "abcdef", "abcdef"], colon: true,
      brightness_raw: 15, brightness_max: 170 },
  }),
  rgb: parseRgb({
    state: "ok", controller: "idle", triggers_free: true,
    ring: { kind: "off", leds: Array.from({ length: 6 }, () => "#000000"), brightness_raw: 0, brightness_max: 255 },
  }),
};

const DEMO_PROBES: ServiceStatus[] = [
  { id: "adb", label: "Network ADB", port: 5555, method: "tcp", state: "reachable", latency_ms: 3.1, detail: "[ДЕМО] порт открыт" },
  { id: "ssh", label: "Dropbear SSH", port: 2222, method: "banner", state: "reachable", latency_ms: 4.7, detail: "[ДЕМО] SSH-2.0-demo" },
  { id: "luna", label: "Luna Web", port: 8100, method: "http", state: "reachable", latency_ms: 12.4, detail: "[ДЕМО] HTTP 200" },
];

/** The console has no URL or payload derived from user input. */
export async function runTerminalCommand(
  command: Exclude<TerminalCommand, "clear">,
  connection: ConnectionState,
  demo: boolean,
  signal: AbortSignal,
  /** The app-wide link verdict, so the terminal says exactly what the top bar says. */
  shared?: Link,
): Promise<TerminalResult> {
  if (command === "help") return { kind: "help" };
  const status = connection.kind === "ok" ? connection.status : null;
  const synthetic = demo || status?.synthetic === true;
  if (command === "status") {
    const link = shared ?? deviceLink(connection, demo, null, Date.now());
    return {
      kind: "status", demo: synthetic, label: link.label, code: LINK_CODE[link.kind], hint: link.hint,
      host: synthetic ? null : status?.device.host ?? null,
      readOnly: synthetic ? null : status?.backend.read_only ?? null,
    };
  }
  if (!synthetic && status?.mode !== "live") {
    if (status?.mode === "unconfigured") return notice(DEVICE_ISSUES.unconfigured);
    return notice(connection.kind === "loading" ? "Проверяю подключение к ANE." : "Бэкенд ANE недоступен.");
  }
  if (signal.aborted) return notice("Запрос отменён.");
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const read = <K extends keyof typeof DEMO_READINGS>(key: K) =>
    synthetic ? Promise.resolve(DEMO_READINGS[key]) : fetchLive(key, requestSignal);
  try {
    switch (command) {
      case "alicefetch": {
        const [info, metrics, spotify] = await Promise.all([read("info"), read("metrics").catch(() => null), read("spotify").catch(() => null)]);
        return info.state === "ok"
          ? { kind: "alicefetch", info, metrics: metrics?.state === "ok" ? metrics : null,
              spotify: spotify?.state === "ok" ? spotify : null, demo: synthetic }
          : notice(DEVICE_ISSUES[info.state]);
      }
      case "clock status": {
        const clock = await read("clock");
        return clock.state === "ok" ? { kind: "clock", clock, demo: synthetic } : notice(DEVICE_ISSUES[clock.state]);
      }
      case "rgb status": {
        const rgb = await read("rgb");
        return rgb.state === "ok" ? { kind: "rgb", rgb, demo: synthetic } : notice(DEVICE_ISSUES[rgb.state]);
      }
      case "spotify status": {
        const spotify = await read("spotify");
        return spotify.state === "ok" ? { kind: "spotify", spotify, demo: synthetic } : notice(DEVICE_ISSUES[spotify.state]);
      }
      case "storage status": {
        const [metrics, info] = await Promise.all([read("metrics").catch(() => null), read("info").catch(() => null)]);
        if (metrics?.state !== "ok" && info?.state !== "ok") {
          return notice(metrics ? DEVICE_ISSUES[metrics.state as Unavailable["state"]] : "Не удалось прочитать хранилище через бэкенд ANE.");
        }
        return { kind: "storage", demo: synthetic, metrics: metrics?.state === "ok" ? metrics : null,
          info: info?.state === "ok" ? info : null };
      }
      case "services": {
        const [spotify, clock, rgb] = await Promise.all([
          read("spotify").catch(() => null), read("clock").catch(() => null), read("rgb").catch(() => null)]);
        return {
          kind: "services", demo: synthetic,
          probes: synthetic ? DEMO_PROBES : status?.services ?? [],
          spotify: spotify?.state === "ok" ? spotify : null,
          clock: clock?.state === "ok" ? clock : null,
          rgb: rgb?.state === "ok" ? rgb : null,
        };
      }
    }
  } catch {
    return notice(requestSignal.reason?.name === "TimeoutError"
      ? "Истекло время ожидания ответа."
      : "Не удалось прочитать состояние через бэкенд ANE.");
  }
}
