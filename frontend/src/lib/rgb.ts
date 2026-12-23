// RGB Studio. The light ring of the Mini 2 with clock has six RGB positions
// (18 sysfs channels mini2:{red,green,blue}:ring1–6, PWM 0–255), confirmed by
// reading the speaker in ANE-06. Effects below are a browser preview only;
// nothing here claims a write succeeded unless the backend read it back.

import type { CapStatus } from "./types";

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export type PresetId = "alice" | "rainbow" | "breathe" | "comet" | "aurora" | "static";

export interface Preset {
  id: PresetId;
  name: string;
  description: string;
}

export const PRESETS: Preset[] = [
  { id: "alice", name: "Alice Pulse", description: "Фиолетовая пульсация, как у Алисы при ответе" },
  { id: "rainbow", name: "Rainbow Flow", description: "Плавная радуга по кругу" },
  { id: "breathe", name: "Breathing", description: "Мягкое «дыхание» выбранным цветом" },
  { id: "comet", name: "Comet", description: "Комета с затухающим хвостом" },
  { id: "aurora", name: "Aurora", description: "Переливы бирюзового и фиолетового" },
  { id: "static", name: "Static", description: "Ровный выбранный цвет" },
];

/** Positions on the real ring (confirmed read-only). */
export const POSITIONS = 6;
export const DEFAULT_LED_COUNT = POSITIONS;

const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));

export function scale(c: Rgb, k: number): Rgb {
  const f = Math.max(0, Math.min(1, k));
  return { r: clamp(c.r * f), g: clamp(c.g * f), b: clamp(c.b * f) };
}

export function hsv(h: number, s: number, v: number): Rgb {
  const hh = (((h % 360) + 360) % 360) / 60;
  const c = v * s;
  const x = c * (1 - Math.abs((hh % 2) - 1));
  const m = v - c;
  const [r, g, b] =
    hh < 1 ? [c, x, 0] : hh < 2 ? [x, c, 0] : hh < 3 ? [0, c, x] : hh < 4 ? [0, x, c] : hh < 5 ? [x, 0, c] : [c, 0, x];
  return { r: clamp((r + m) * 255), g: clamp((g + m) * 255), b: clamp((b + m) * 255) };
}

export function hexToRgb(hex: string): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return { r: 139, g: 92, b: 246 };
  const n = parseInt(m[1]!, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function rgbCss(c: Rgb): string {
  return `rgb(${c.r}, ${c.g}, ${c.b})`;
}

export interface FrameParams {
  preset: PresetId;
  /** seconds */
  t: number;
  ledCount?: number;
  /** 0..1 */
  brightness?: number;
  /** 0.25..4 */
  speed?: number;
  color?: Rgb;
}

/** Pure function: same params → same frame. Easy to test and to port to the
 *  device-side renderer later. */
export function frame(p: FrameParams): Rgb[] {
  const n = Math.max(1, Math.floor(p.ledCount ?? DEFAULT_LED_COUNT));
  const bright = p.brightness ?? 1;
  const t = p.t * (p.speed ?? 1);
  const base = p.color ?? { r: 139, g: 92, b: 246 };
  const out: Rgb[] = [];
  for (let i = 0; i < n; i++) {
    const pos = i / n;
    let c: Rgb;
    switch (p.preset) {
      case "alice": {
        const wave = 0.55 + 0.45 * Math.sin(t * 3 - pos * Math.PI * 2);
        c = scale(hsv(268 + 18 * Math.sin(t + pos * 6), 0.75, 1), wave);
        break;
      }
      case "rainbow":
        c = hsv(pos * 360 + t * 90, 1, 1);
        break;
      case "breathe":
        c = scale(base, 0.15 + 0.85 * (0.5 + 0.5 * Math.sin(t * 1.6)));
        break;
      case "comet": {
        const head = (t * 0.6) % 1;
        const dist = (head - pos + 1) % 1; // 0 at head, grows behind it
        c = scale(base, Math.max(0, 1 - dist * 2.2) ** 2);
        break;
      }
      case "aurora": {
        const mix = 0.5 + 0.5 * Math.sin(t * 1.2 + pos * Math.PI * 4);
        c = hsv(180 + mix * 90, 0.8, 0.55 + 0.45 * mix);
        break;
      }
      case "static":
      default:
        c = base;
    }
    out.push(scale(c, bright));
  }
  return out;
}

/* ---------- colours ---------- */

export const toHex = (c: Rgb) => `#${[c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;

export const isHex = (v: string) => /^#[0-9a-f]{6}$/i.test(v);

/** A seamless two-colour gradient around the ring: a at position 1, b opposite, back to a. */
export function ringGradient(a: Rgb, b: Rgb, n = POSITIONS): Rgb[] {
  return Array.from({ length: n }, (_, i) => {
    const t = (1 - Math.cos((2 * Math.PI * i) / n)) / 2;
    return { r: Math.round(a.r + (b.r - a.r) * t), g: Math.round(a.g + (b.g - a.g) * t), b: Math.round(a.b + (b.b - a.b) * t) };
  });
}

/** PWM value the backend writes for channel `v` at `percent` (same rounding as rgb.rs). */
export const scaleRaw = (v: number, percent: number) => (v === 0 ? 0 : Math.max(1, Math.floor((v * percent + 50) / 100)));

export const scaleRgb = (c: Rgb, percent: number): Rgb => ({ r: scaleRaw(c.r, percent), g: scaleRaw(c.g, percent), b: scaleRaw(c.b, percent) });

/**
 * How to draw a LED: its hue at full value plus an opacity for its intensity. A dim LED is
 * still clearly that colour on a real ring, while a scaled-down RGB would look black on screen.
 */
export function ledLook(c: Rgb): { color: string; alpha: number } {
  const max = Math.max(c.r, c.g, c.b);
  if (max === 0) return { color: "transparent", alpha: 0 };
  const k = 255 / max;
  return { color: rgbCss(scale({ r: c.r * k, g: c.g * k, b: c.b * k }, 1)), alpha: 0.3 + 0.7 * (max / 255) };
}

/* ---------- backend state ---------- */

export type Support = "confirmed" | "potential" | "unsupported" | "unknown";
export const SUPPORT_LABEL: Record<Support, string> = {
  confirmed: "Подтверждено",
  potential: "Возможно, не проверено",
  unsupported: "Не поддерживается",
  unknown: "Неизвестно",
};

export interface RgbCap {
  id: string;
  title: string;
  /** What the hardware is known to do. */
  support: Support;
  /** Whether ANE offers it right now. */
  status: CapStatus;
  note: string;
}

export interface RingState {
  kind: "off" | "solid" | "mixed";
  leds: Rgb[];
  brightnessRaw: number;
  brightnessMax: number;
}

export interface RgbOk {
  state: "ok";
  checkedAt: number;
  ring: RingState;
  /** idle: dark ring (Quasar's resting state); quasar: lit by an animation ANE did not draw. */
  controller: "ane" | "quasar" | "idle" | "unknown";
  triggersFree: boolean;
  stockPatterns: number | null;
  writesEnabled: boolean;
  restorePending: boolean;
  restoreError: string | null;
  capabilities: RgbCap[];
}

export interface RgbDown {
  state: "unconfigured" | "adb_unavailable" | "offline" | "unavailable" | "invalid_data";
  message: string;
  writesEnabled: boolean;
  capabilities: RgbCap[];
}

export type RgbData = RgbOk | RgbDown;

const DOWN = ["unconfigured", "adb_unavailable", "offline", "unavailable", "invalid_data"] as const;
const SUPPORTS: Support[] = ["confirmed", "potential", "unsupported", "unknown"];
const STATUSES: CapStatus[] = ["available", "unavailable", "locked", "planned"];

function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Некорректный ответ бэкенда о подсветке.");
  return value as Record<string, unknown>;
}
const text = (v: unknown, max = 300) => (typeof v === "string" ? v.slice(0, max) : "");
const count = (v: unknown, max: number) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max ? v : null);

function rgbCaps(raw: unknown): RgbCap[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const c = obj(item);
    const support = SUPPORTS.find((s) => s === c.support);
    const status = STATUSES.find((s) => s === c.status);
    return support && status && typeof c.id === "string"
      ? [{ id: c.id, title: text(c.title, 80), support, status, note: text(c.note, 400) }] : [];
  });
}

export function parseRgb(raw: unknown): RgbData {
  const data = obj(raw);
  const writesEnabled = data.writes_enabled === true;
  const capabilities = rgbCaps(data.capabilities);
  if (data.state !== "ok") {
    const state = DOWN.find((s) => s === data.state);
    if (!state) throw new Error("Бэкенд вернул неизвестное состояние подсветки.");
    return { state, message: text(data.message) || "Подсветка недоступна.", writesEnabled, capabilities };
  }
  const ring = obj(data.ring);
  const kind = (["off", "solid", "mixed"] as const).find((k) => k === ring.kind);
  const leds = Array.isArray(ring.leds) && ring.leds.length === POSITIONS && ring.leds.every((l) => typeof l === "string" && isHex(l))
    ? (ring.leds as string[]).map(hexToRgb) : null;
  if (!kind || !leds) throw new Error("Бэкенд вернул неполное состояние кольца.");
  const controllers = ["ane", "quasar", "idle", "unknown"] as const;
  return {
    state: "ok",
    checkedAt: count(data.checked_at_ms, Number.MAX_SAFE_INTEGER) ?? 0,
    ring: { kind, leds, brightnessRaw: count(ring.brightness_raw, 255) ?? 0, brightnessMax: count(ring.brightness_max, 255) || 255 },
    controller: controllers.find((c) => c === data.controller) ?? "unknown",
    triggersFree: data.triggers_free === true,
    stockPatterns: count(data.stock_patterns, 1000),
    writesEnabled,
    restorePending: data.restore_pending === true,
    restoreError: typeof data.restore_error === "string" && data.restore_error ? text(data.restore_error, 200) : null,
    capabilities,
  };
}

/** What the ring shows, for people. */
export function describeRing(r: RingState): string {
  if (r.kind === "off") return "кольцо погашено";
  if (r.kind === "solid") return `ровный цвет ${toHex(r.leds[0]!)}`;
  return "разные цвета по позициям";
}

/* ---------- requests ---------- */

export interface ShowRing {
  /** Six colours before brightness. */
  colors: Rgb[];
  /** 1..100 % of each channel. */
  percent: number;
}

export function rgbQuery(r: ShowRing): string {
  if (r.colors.length !== POSITIONS) throw new Error("Нужно ровно шесть цветов — по числу позиций кольца.");
  if (!r.colors.every((c) => [c.r, c.g, c.b].every((v) => Number.isInteger(v) && v >= 0 && v <= 255))) {
    throw new Error("Каналы цвета должны быть целыми числами 0–255.");
  }
  if (!Number.isInteger(r.percent) || r.percent < 1 || r.percent > 100) throw new Error("Яркость должна быть от 1 до 100 %.");
  const hex = r.colors.map((c) => toHex(c).slice(1));
  const target = hex.every((h) => h === hex[0]) ? `color=${hex[0]}` : `leds=${hex.join(",")}`;
  return `${target}&brightness=${r.percent}`;
}

/** The PWM values the speaker should hold after `show` — what a read-back must match. */
export const expectedRing = (r: ShowRing): Rgb[] => r.colors.map((c) => scaleRgb(c, r.percent));

/** Does the speaker show what the panel asks for? Only a live read-back can say yes. */
export function compareRing(r: ShowRing, c: RgbOk): { match: boolean; why: string } {
  const want = expectedRing(r).map(toHex);
  const have = c.ring.leds.map(toHex);
  if (want.every((h, i) => h === have[i])) {
    return { match: true, why: "Колонка подтвердила все шесть позиций чтением каналов." };
  }
  if (c.controller === "quasar") return { match: false, why: "Сейчас кольцом управляет Quasar." };
  const diff = want.filter((h, i) => h !== have[i]).length;
  return { match: false, why: `${diff} из 6 позиций отличаются: на колонке ${describeRing(c.ring)}.` };
}

export interface RgbResult {
  confirmed: boolean;
  written: boolean;
  leds: Rgb[] | null;
}

export async function sendRgb(action: { show: ShowRing } | "restore", request = fetch): Promise<RgbResult> {
  const path = action === "restore" ? "/api/rgb/restore" : `/api/rgb/show?${rgbQuery(action.show)}`;
  try {
    const res = await request(path, { method: "POST", headers: { "X-ANE-Action": "rgb" }, signal: AbortSignal.timeout(10_000) });
    const body = obj(await res.json().catch(() => ({})));
    if (res.status !== 200) {
      if (typeof body.message === "string" && body.message) throw new Error(body.message.slice(0, 200));
      throw new Error(res.status === 403 ? "Запись на подсветку выключена или запрос заблокирован." : `Бэкенд ответил HTTP ${res.status}.`);
    }
    if (typeof body.confirmed !== "boolean") throw new Error("Бэкенд не сообщил, подтвердила ли колонка запись.");
    const leds = Array.isArray(body.leds) && body.leds.length === POSITIONS && body.leds.every((l) => typeof l === "string" && isHex(l))
      ? (body.leds as string[]).map(hexToRgb) : null;
    return { confirmed: body.confirmed, written: body.written !== false, leds };
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new Error("Колонка не ответила за 10 с. Состояние кольца неизвестно — посмотрите блок «Кольцо сейчас».");
    }
    if (error instanceof TypeError) throw new Error("Нет связи с локальным бэкендом ANE.");
    throw error;
  }
}

/**
 * The capability matrix as found in ANE-06, shown when no speaker answers (demo, no address).
 * The live matrix from GET /api/rgb replaces it whenever the backend reads the ring.
 */
export const DISCOVERED_CAPS: RgbCap[] = [
  ["read_state", "Чтение состояния кольца", "confirmed", "18 каналов sysfs (IS31FL3236, ШИМ 0–255) и их триггеры."],
  ["static_color", "Статичный цвет", "confirmed", "Физический тест ANE: #FF0000 при 10 % подтверждён чтением всех 18 каналов и глазами владельца."],
  ["brightness", "Яркость", "potential", "Программное масштабирование каждого канала 1–100 %. На колонке проверен только уровень 10 %."],
  ["individual_leds", "Отдельные светодиоды (6 позиций)", "potential", "У каждой позиции свои три канала. Порядок позиций на корпусе не проверен."],
  ["gradient", "Градиент и радуга (неподвижный кадр)", "potential", "Один кадр из шести разных цветов."],
  ["animations", "Дыхание, пульс, вращение", "potential", "Прошивка умеет, но запускает только Quasar. В ANE — только предпросмотр."],
  ["music_reactive", "Подсветка под музыку", "unsupported", "Внутренняя SpectrogramAnimation Quasar без локального API."],
  ["custom_effects", "Свои временные эффекты через led_util", "unknown", "Нужен файл на колонке; поведение led_util на этой прошивке не проверено."],
  ["restore", "Возврат штатной подсветки", "confirmed", "Физический тест ANE: 18 нулей подтверждены чтением, анимация громкости Quasar после него работает."],
  ["quasar_settings", "Яркость кольца и ночной режим Quasar", "unsupported", "Внутренние настройки Quasar, локального API нет."],
].map(([id, title, support, note]) => ({ id: id!, title: title!, support: support as Support, status: "unavailable" as CapStatus, note: note! }));
