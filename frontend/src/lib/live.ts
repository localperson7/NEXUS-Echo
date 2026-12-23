import { parseClock, type ClockData } from "./clock";
import { parseRgb, type RgbData } from "./rgb";
export interface Unavailable {
  state: "unavailable" | "unconfigured" | "adb_unavailable" | "offline" | "invalid_data";
  message: string;
}

export interface Metrics {
  state: "ok";
  checked_at_ms: number;
  cpu_percent: number | null;
  ram_total_bytes: number | null;
  ram_used_bytes: number | null;
  storage_total_bytes: number | null;
  storage_available_bytes: number | null;
  uptime_seconds: number | null;
  /** Only present when the speaker exposes a plausible thermal zone. */
  temperature_c: number | null;
  temperature_sensor: string | null;
}

const PLAYBACK = ["idle", "loading", "playing", "paused", "external"] as const;
export interface Spotify {
  state: "ok";
  checked_at_ms: number;
  playback: typeof PLAYBACK[number];
  receiver: boolean;
  supervisor: boolean;
  connected: boolean;
  service_error: boolean;
  controls_enabled: boolean;
  can_control: boolean;
  has_session: boolean;
  title: string | null;
  artist: string | null;
  album: string | null;
  position_ms: number | null;
  duration_ms: number | null;
  volume: number | null;
}

/** Read-only identity of the speaker for the terminal view and the dashboard hero. */
export interface Info {
  state: "ok";
  checked_at_ms: number;
  hostname: string | null;
  model: string | null;
  os: string | null;
  kernel: string | null;
  arch: string | null;
  soc: string | null;
  firmware: string | null;
  shell: string | null;
  cpu_cores: number | null;
  cpu_max_mhz: number | null;
  packages: number | null;
  processes: number | null;
  ip: string | null;
  rootfs_total_bytes: number | null;
  rootfs_available_bytes: number | null;
}

type Resource = "metrics" | "spotify" | "info" | "clock" | "rgb";
export interface LiveData {
  metrics: Metrics | Unavailable;
  spotify: Spotify | Unavailable;
  info: Info | Unavailable;
  clock: ClockData;
  rgb: RgbData;
}

const PATH = { metrics: "/api/device/metrics", spotify: "/api/spotify", info: "/api/device/info", clock: "/api/clock", rgb: "/api/rgb" };
const MESSAGES = {
  unavailable: "Колонка не вернула данные.",
  unconfigured: "Задайте адрес колонки в локальной конфигурации ANE.",
  adb_unavailable: "Локальный сервер ADB недоступен.",
  offline: "Колонка недоступна через существующее подключение ADB.",
  invalid_data: "Ответ колонки не удалось распознать.",
};

function dataObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Некорректный ответ бэкенда.");
  return value as Record<string, unknown>;
}

function number(value: unknown, max = Number.MAX_SAFE_INTEGER) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
}

function unavailable(data: Record<string, unknown>): Unavailable | null {
  if (data.state === "ok") return null;
  if (typeof data.state === "string" && Object.hasOwn(MESSAGES, data.state)) {
    const state = data.state as Unavailable["state"];
    return { state, message: MESSAGES[state] };
  }
  throw new Error("Бэкенд вернул неизвестное состояние.");
}

export function parseMetrics(raw: unknown): LiveData["metrics"] {
  const data = dataObject(raw);
  const error = unavailable(data);
  if (error) return error;
  return {
    state: "ok",
    checked_at_ms: number(data.checked_at_ms) ?? 0,
    cpu_percent: number(data.cpu_percent, 100),
    ram_total_bytes: number(data.ram_total_bytes),
    ram_used_bytes: number(data.ram_used_bytes),
    storage_total_bytes: number(data.storage_total_bytes),
    storage_available_bytes: number(data.storage_available_bytes),
    uptime_seconds: number(data.uptime_seconds),
    temperature_c: typeof data.temperature_c === "number" && Number.isFinite(data.temperature_c)
      && data.temperature_c >= -40 && data.temperature_c <= 150 ? data.temperature_c : null,
    temperature_sensor: typeof data.temperature_sensor === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(data.temperature_sensor)
      ? data.temperature_sensor : null,
  };
}

export function parseSpotify(raw: unknown): LiveData["spotify"] {
  const data = dataObject(raw);
  const error = unavailable(data);
  if (error) return error;
  const playback = PLAYBACK.find((key) => data.playback === key);
  if (!playback) throw new Error("Неизвестное состояние воспроизведения.");
  const text = (key: string) => typeof data[key] === "string" ? data[key].slice(0, 220) : null;
  const connected = data.connected === true && data.receiver === true;
  const enabled = data.controls_enabled === true;
  return {
    state: "ok", playback, connected,
    checked_at_ms: number(data.checked_at_ms) ?? 0,
    receiver: data.receiver === true, supervisor: data.supervisor === true,
    service_error: data.service_error === true, controls_enabled: enabled,
    can_control: enabled && connected && playback !== "external" && data.service_error !== true && data.can_control === true,
    has_session: data.has_session === true,
    title: text("title"), artist: text("artist"), album: text("album"),
    duration_ms: number(data.duration_ms), position_ms: number(data.position_ms),
    volume: number(data.volume, 100),
  };
}

export function parseInfo(raw: unknown): LiveData["info"] {
  const data = dataObject(raw);
  const error = unavailable(data);
  if (error) return error;
  const text = (key: string, max = 80) =>
    typeof data[key] === "string" && data[key] !== "" ? (data[key] as string).slice(0, max) : null;
  const ip = text("ip", 15);
  return {
    state: "ok",
    checked_at_ms: number(data.checked_at_ms) ?? 0,
    hostname: text("hostname", 64), model: text("model"), os: text("os"), kernel: text("kernel", 64),
    arch: text("arch", 24), soc: text("soc", 48), firmware: text("firmware", 40), shell: text("shell", 48),
    cpu_cores: number(data.cpu_cores, 64), cpu_max_mhz: number(data.cpu_max_mhz, 10_000),
    packages: number(data.packages), processes: number(data.processes),
    ip: ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : null,
    rootfs_total_bytes: number(data.rootfs_total_bytes), rootfs_available_bytes: number(data.rootfs_available_bytes),
  };
}

/** "amlogic, axg" (last device-tree compatible) → "Amlogic AXG". */
export function socName(soc: string | null): string | null {
  if (!soc) return null;
  const [vendor, family] = soc.split(",").map((part) => part.trim());
  if (!family) return soc;
  return `${vendor!.charAt(0).toUpperCase()}${vendor!.slice(1)} ${family.toUpperCase()}`;
}

export async function fetchLive<K extends Resource>(resource: K, signal: AbortSignal): Promise<LiveData[K]> {
  const res = await fetch(PATH[resource], { cache: "no-store", signal });
  if (!res.ok) throw new Error(`Бэкенд ответил HTTP ${res.status}.`);
  const raw: unknown = await res.json();
  const parse = { metrics: parseMetrics, spotify: parseSpotify, info: parseInfo, clock: parseClock, rgb: parseRgb }[resource];
  return parse(raw) as LiveData[K];
}

export type SpotifyAction = "resume" | "pause" | "next" | "previous" | { volume: number };

export async function sendSpotify(action: SpotifyAction, request = fetch): Promise<void> {
  if (typeof action !== "string" && (!Number.isInteger(action.volume) || action.volume < 0 || action.volume > 100)) {
    throw new Error("Громкость должна быть целым числом от 0 до 100.");
  }
  const operation = typeof action === "string" ? action : `volume?value=${action.volume}`;
  try {
    const res = await request(`/api/spotify/${operation}`, {
      method: "POST", headers: { "X-ANE-Action": "spotify" }, signal: AbortSignal.timeout(8000),
    });
    if (res.status !== 202) {
      if (res.status === 403) throw new Error("Управление Spotify выключено или запрос заблокирован.");
      if (res.status === 409) throw new Error("Команда сейчас недоступна для сеанса Spotify.");
      throw new Error("Spotiya не подтвердила приём команды.");
    }
    const body = dataObject(await res.json());
    if (body.queued !== true) throw new Error("Бэкенд не подтвердил постановку команды в очередь.");
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new Error("Подтверждение не получено вовремя. Проверьте состояние перед повтором.");
    }
    if (error instanceof TypeError) throw new Error("Нет связи с локальным бэкендом.");
    throw error;
  }
}

export function formatClock(ms: number | null) {
  if (ms === null) return "—";
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * Track position "now". Spotiya computes position_ms when it writes its status,
 * and the backend stamps checked_at_ms when it reads it, so a playing track is
 * advanced from that moment. Never runs past the duration and never moves while
 * paused/loading. A clock that disagrees with the browser falls back to the
 * moment the response arrived.
 */
export function positionAt(spotify: Spotify, receivedAt: number, now: number): number | null {
  const { position_ms: position, duration_ms: duration } = spotify;
  if (position === null || duration === null) return position;
  if (spotify.playback !== "playing") return Math.min(position, duration);
  const anchor = spotify.checked_at_ms > 0 && spotify.checked_at_ms <= receivedAt && receivedAt - spotify.checked_at_ms < 10_000
    ? spotify.checked_at_ms : receivedAt;
  return Math.min(duration, position + Math.max(0, now - anchor));
}

export type UsageTone = "ok" | "warn" | "bad";
/** Share of a resource in use → tone. Thresholds match what hurts a 256 MB speaker. */
export function usageTone(percent: number): UsageTone {
  return percent >= 90 ? "bad" : percent >= 80 ? "warn" : "ok";
}

export function percentOf(part: number | null, total: number | null): number | null {
  return part === null || total === null || total <= 0 ? null : Math.min(100, Math.max(0, (part / total) * 100));
}

const numeric = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });
export function formatPercent(value: number) {
  return `${numeric.format(value)}%`;
}

/** Number and unit separately, for layouts that set the unit smaller. */
export function bytesParts(bytes: number): [string, string] {
  const gib = bytes >= 1024 ** 3;
  return [numeric.format(bytes / (gib ? 1024 ** 3 : 1024 ** 2)), gib ? "ГиБ" : "МиБ"];
}

export function formatBytes(bytes: number) {
  return bytesParts(bytes).join(" ");
}

export function formatUptime(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  return `${days ? `${days} д ` : ""}${hours} ч ${minutes % 60} мин`;
}

export function formatTemperature(celsius: number) {
  return `${numeric.format(celsius)} °C`;
}
