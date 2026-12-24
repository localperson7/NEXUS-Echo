import { parseClock, type ClockOk } from "./clock";
import { TIMEOUT_MS } from "./freshness";
import { fetchLive, parseInfo, parseMetrics, parseSpotify, type Info, type Metrics, type Spotify, type Unavailable } from "./live";
import { parseRgb, type RgbOk } from "./rgb";
import { connectionView } from "./status";
import type { ConnectionState } from "./types";

export const TERMINAL_COMMANDS = [
  ["help", "Список команд"],
  ["alicefetch", "Сведения о колонке"],
  ["status", "Состояние подключения к ANE"],
  ["clock status", "Текущее состояние дисплея"],
  ["rgb status", "Текущее состояние кольца"],
  ["spotify status", "Состояние Spotify Connect"],
  ["clear", "Очистить вывод"],
] as const;

export type TerminalCommand = typeof TERMINAL_COMMANDS[number][0];

export function parseTerminalCommand(input: string): TerminalCommand | undefined {
  const normalized = input.trim().toLowerCase().replace(/\s+/g, " ");
  return TERMINAL_COMMANDS.find(([command]) => command === normalized)?.[0];
}

export type TerminalInput = { value: string; draft: string; offset: number };
export const EMPTY_TERMINAL_INPUT: TerminalInput = { value: "", draft: "", offset: 0 };

export function browseTerminalHistory(input: TerminalInput, history: readonly TerminalCommand[], step: 1 | -1): TerminalInput {
  const offset = Math.max(0, Math.min(history.length, input.offset + step));
  if (offset === input.offset) return input;
  const draft = input.offset === 0 ? input.value : input.draft;
  return { offset, draft, value: history[history.length - offset] ?? draft };
}

export type TerminalResult =
  | { kind: "notice"; text: string }
  | { kind: "help" }
  | { kind: "status"; label: string; host: string | null; readOnly: boolean | null; demo: boolean }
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

/** The console has no URL or payload derived from user input. */
export async function runTerminalCommand(
  command: Exclude<TerminalCommand, "clear">,
  connection: ConnectionState,
  demo: boolean,
  signal: AbortSignal,
): Promise<TerminalResult> {
  if (command === "help") return { kind: "help" };
  const status = connection.kind === "ok" ? connection.status : null;
  const synthetic = demo || status?.synthetic === true;
  if (command === "status") {
    return {
      kind: "status", demo: synthetic, label: synthetic ? "Демо" : connectionView(connection).label,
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
    }
  } catch {
    return notice(requestSignal.reason?.name === "TimeoutError"
      ? "Истекло время ожидания ответа."
      : "Не удалось прочитать состояние через бэкенд ANE.");
  }
}
