// Clock Studio Live: what the speaker's display really shows, and the few
// operations the backend allows on it. Nothing here claims a write succeeded
// unless the backend read the segments back and they matched.

import { fromLeds, toLeds, describeIndicators, type Indicators } from "./indicators";
import { isSupported } from "./segments";
import type { CapStatus } from "./types";

export interface ClockDisplay {
  kind: "time" | "text" | "blank" | "unknown";
  /** Recognised characters, or null when some digit is not a known glyph. */
  text: string | null;
  /** Lit segments per digit, letters a–g. */
  segments: string[];
  /** Both colon dots lit. */
  colon: boolean;
  /** PLUS1 / PLUS2 separately (older backends report only `colon`). */
  plus1: boolean;
  plus2: boolean;
  minus: boolean;
  degree: boolean;
  brightnessRaw: number;
  brightnessMax: number;
}

export interface QuasarClock {
  /** 0..1, the owner's setting from the Yandex app. */
  brightness: number | null;
  clockEnabled: boolean | null;
  isClockOn: boolean | null;
  showDuringDnd: boolean | null;
}

export interface ClockCap {
  id: string;
  title: string;
  status: CapStatus;
  note: string;
  /** ANE saw this work on the owner's speaker (physical test). Says nothing about whether it
   *  is offered right now — that is `status` (a verified function can be locked). */
  verified: boolean;
}

/** What exactly the physical test covered, where it covered less than the whole function. */
export const VERIFIED_SCOPE: Record<string, string> = {
  dim_time: "На колонке проверены изменение яркости (5 %) и ручной возврат. Автовозврат по таймеру, смена минуты и анимации Алисы не проверены.",
};

export interface ClockOk {
  state: "ok";
  checkedAt: number;
  display: ClockDisplay;
  /** "unknown": a write failed part-way and the real clock has not been confirmed back yet. */
  controller: "ane" | "quasar" | "unknown";
  light: number | null;
  /** The light sensor Quasar's automatic brightness reads is switched on; null when unknown. */
  lightSensorEnabled: boolean | null;
  /** The display driver's own value → PWM mapping (`brightness_scale`), read-only; null when unknown. */
  brightnessCurve: [number, number][] | null;
  quasar: QuasarClock | null;
  writesEnabled: boolean;
  showEnabled: boolean;
  /** mode "dim": ANE re-lights Quasar's own time at another brightness. yielding: ANE is
   *  letting an Alice animation play and takes the display back when the time returns. */
  session: { text: string; holdUntil: number | null; mode: "text" | "dim"; yielding: boolean } | null;
  /** The backend still keeps the snapshot of the real clock: a restore is possible and not yet confirmed. */
  restorePending: boolean;
  /** Why the last restore did not confirm the real clock. */
  restoreError: string | null;
  holds: number[];
  capabilities: ClockCap[];
}

export interface ClockDown {
  state: "unconfigured" | "adb_unavailable" | "offline" | "unavailable" | "invalid_data";
  message: string;
  writesEnabled: boolean;
  showEnabled: boolean;
  capabilities: ClockCap[];
}

export type ClockData = ClockOk | ClockDown;

const DOWN_STATES = ["unconfigured", "adb_unavailable", "offline", "unavailable", "invalid_data"] as const;
const CAP_STATUSES: CapStatus[] = ["available", "unavailable", "locked", "planned"];

function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Некорректный ответ бэкенда о дисплее.");
  return value as Record<string, unknown>;
}

const num = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? v : null);
const bool = (v: unknown) => (typeof v === "boolean" ? v : null);
const str = (v: unknown, max = 300) => (typeof v === "string" ? v.slice(0, max) : "");

function caps(raw: unknown): ClockCap[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const c = obj(item);
    const status = CAP_STATUSES.find((s) => s === c.status);
    return status && typeof c.id === "string"
      ? [{ id: c.id, title: str(c.title, 80), status, note: str(c.note), verified: c.verified === true }]
      : [];
  });
}

function display(raw: unknown): ClockDisplay {
  const d = obj(raw);
  const kinds = ["time", "text", "blank", "unknown"] as const;
  const kind = kinds.find((k) => k === d.kind);
  const segments = Array.isArray(d.segments) ? d.segments.map((s) => (typeof s === "string" && /^[a-g]{0,7}$/.test(s) ? s : "")) : [];
  const max = num(d.brightness_max, 255) || 170;
  if (!kind || segments.length !== 4) throw new Error("Бэкенд вернул неполное состояние дисплея.");
  return {
    kind, segments,
    text: typeof d.text === "string" && d.text.length === 4 ? d.text : null,
    colon: d.colon === true,
    plus1: typeof d.plus1 === "boolean" ? d.plus1 : d.colon === true,
    plus2: typeof d.plus2 === "boolean" ? d.plus2 : d.colon === true,
    minus: d.minus === true, degree: d.degree === true,
    brightnessRaw: num(d.brightness_raw, max) ?? 0,
    brightnessMax: max,
  };
}

function curve(raw: unknown): [number, number][] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16) return null;
  const pairs = raw.map((p) => (Array.isArray(p) && p.length === 2 ? [num(p[0], 1023), num(p[1], 1023)] : [null, null]));
  return pairs.every(([a, b]) => a !== null && b !== null) ? (pairs as [number, number][]) : null;
}

export function parseClock(raw: unknown): ClockData {
  const data = obj(raw);
  const writesEnabled = data.writes_enabled === true;
  const showEnabled = writesEnabled && (data.show_enabled === true || data.show_enabled === undefined);
  const capabilities = caps(data.capabilities);
  if (data.state !== "ok") {
    const state = DOWN_STATES.find((s) => s === data.state);
    if (!state) throw new Error("Бэкенд вернул неизвестное состояние дисплея.");
    return { state, message: str(data.message) || "Дисплей недоступен.", writesEnabled, showEnabled, capabilities };
  }
  const q = data.quasar && typeof data.quasar === "object" ? obj(data.quasar) : null;
  const hw = data.hardware && typeof data.hardware === "object" && !Array.isArray(data.hardware) ? obj(data.hardware) : null;
  const s = data.session && typeof data.session === "object" ? obj(data.session) : null;
  return {
    state: "ok",
    checkedAt: num(data.checked_at_ms, Number.MAX_SAFE_INTEGER) ?? 0,
    display: display(data.display),
    controller: data.controller === "ane" ? "ane" : data.controller === "unknown" ? "unknown" : "quasar",
    light: num(data.light, 1e6),
    lightSensorEnabled: hw ? bool(hw.light_sensor_enabled) : null,
    brightnessCurve: hw ? curve(hw.brightness_curve) : null,
    quasar: q && {
      brightness: num(q.brightness, 1), clockEnabled: bool(q.clock_enabled),
      isClockOn: bool(q.is_clock_on), showDuringDnd: bool(q.show_during_dnd),
    },
    writesEnabled,
    showEnabled,
    session: s && {
      text: str(s.text, 8), holdUntil: num(s.hold_until_ms, Number.MAX_SAFE_INTEGER),
      mode: s.mode === "dim" ? "dim" : "text", yielding: s.yielding === true,
    },
    restorePending: data.restore_pending === true,
    restoreError: typeof data.restore_error === "string" && data.restore_error ? str(data.restore_error, 200) : null,
    holds: Array.isArray(data.holds) ? data.holds.filter((h): h is number => typeof h === "number" && h >= 0 && h <= 3600) : [0],
    capabilities,
  };
}

/** The indicators a reading has lit, by position (upper = PLUS2, lower = PLUS1). */
export const deviceIndicators = (d: ClockDisplay): Indicators => fromLeds(d);

/** What the display shows, for people: "00:41", "«HI»", "«21» + градус", "погашен". */
export function describeDevice(d: ClockDisplay): string {
  if (d.kind === "blank") return "дисплей погашен";
  if (d.kind === "time" && d.text) {
    const rest = describeIndicators({ ...deviceIndicators(d), upper: false, lower: false });
    return `${d.text.slice(0, 2).trimStart()}:${d.text.slice(2)}${rest ? ` + ${rest}` : ""}`;
  }
  const extras = describeIndicators(deviceIndicators(d));
  const text = d.text?.trim() ? `«${d.text.trim()}»` : d.text ? "" : "нераспознанный рисунок";
  return [text, extras].filter(Boolean).join(" + ") || "нераспознанный рисунок";
}

/** The display as read back from the speaker, ready for the Station drawing. */
export interface DeviceFace {
  segments: string[];
  colon: boolean;
  /** Colon dots separately: upper = PLUS2, lower = PLUS1. */
  upper: boolean;
  lower: boolean;
  degree: boolean;
  minus: boolean;
  /** 0..1 of the hardware maximum. */
  brightness: number;
  /** Accessible description, e.g. "00:41". */
  label: string;
}

export function deviceFace(c: ClockOk): DeviceFace {
  const d = c.display;
  return {
    segments: d.segments, colon: d.colon, upper: d.plus2, lower: d.plus1, degree: d.degree, minus: d.minus,
    brightness: d.brightnessMax ? d.brightnessRaw / d.brightnessMax : 0,
    label: describeDevice(d),
  };
}

/** Raw LED value the backend will write for `percent` (same rounding as clock.rs). */
export const rawFor = (percent: number, max = 170) => Math.max(1, Math.floor((percent * max + 50) / 100));

export const percentOfMax = (d: ClockDisplay) => Math.round((d.brightnessRaw / d.brightnessMax) * 100);

/** Browser brightness 0..1 → the 1..100 % the backend accepts. */
export const toPercent = (brightness: number) => Math.min(100, Math.max(1, Math.round(brightness * 100)));

export function validText(text: string): boolean {
  return Array.from(text).length <= 4 && Array.from(text).every((c) => isSupported(c));
}

export interface ShowRequest {
  text: string;
  /** Colon dots, minus and degree, sent as the LED flags plus1/plus2/minus/degree. */
  indicators: Indicators;
  /** 1..100 % of the hardware maximum. */
  percent: number;
  hold: number;
}

export interface ClockResult {
  confirmed: boolean;
  written: boolean;
  text: string | null;
  brightnessRaw: number;
  /** Indicators read back after the write; null from an older backend. */
  indicators: Indicators | null;
}

export function showQuery(r: ShowRequest): string {
  if (!validText(r.text)) throw new Error("Текст содержит символы, которых нет на 7-сегментном дисплее.");
  if (!Number.isInteger(r.percent) || r.percent < 1 || r.percent > 100) throw new Error("Яркость должна быть от 1 до 100 %.");
  if (![0, 60, 300, 900].includes(r.hold)) throw new Error("Недопустимое время удержания.");
  const text = encodeURIComponent(r.text.toUpperCase());
  const l = toLeds(r.indicators);
  const flags = `plus1=${+l.plus1}&plus2=${+l.plus2}&minus=${+l.minus}&degree=${+l.degree}`;
  return `text=${text}&${flags}&brightness=${r.percent}&hold=${r.hold}`;
}

/** Quasar's own time at another brightness for a bounded time: 1..100 % and one of the holds. */
export interface DimRequest {
  percent: number;
  hold: number;
}

export function dimQuery(r: DimRequest): string {
  if (!Number.isInteger(r.percent) || r.percent < 1 || r.percent > 100) throw new Error("Яркость должна быть от 1 до 100 %.");
  if (![60, 300, 900].includes(r.hold)) throw new Error("Яркость времени меняется только на 1, 5 или 15 минут.");
  return `brightness=${r.percent}&hold=${r.hold}`;
}

export async function sendClock(action: { show: ShowRequest } | { dim: DimRequest } | "restore", request = fetch): Promise<ClockResult> {
  const path = action === "restore" ? "/api/clock/restore"
    : "dim" in action ? `/api/clock/dim?${dimQuery(action.dim)}`
    : `/api/clock/show?${showQuery(action.show)}`;
  try {
    const res = await request(path, { method: "POST", headers: { "X-ANE-Action": "clock" }, signal: AbortSignal.timeout(10_000) });
    const body = obj(await res.json().catch(() => ({})));
    if (res.status !== 200) {
      if (typeof body.message === "string" && body.message) throw new Error(body.message.slice(0, 200));
      throw new Error(res.status === 403 ? "Запись на дисплей выключена или запрос заблокирован." : `Бэкенд ответил HTTP ${res.status}.`);
    }
    if (typeof body.confirmed !== "boolean") throw new Error("Бэкенд не сообщил, подтвердила ли колонка запись.");
    return {
      confirmed: body.confirmed,
      written: body.written !== false,
      text: typeof body.text === "string" ? body.text : null,
      brightnessRaw: num(body.brightness_raw, 255) ?? 0,
      indicators: ["plus1", "plus2", "minus", "degree"].every((k) => typeof body[k] === "boolean")
        ? fromLeds({ plus1: body.plus1 === true, plus2: body.plus2 === true, minus: body.minus === true, degree: body.degree === true })
        : null,
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new Error("Колонка не ответила за 10 с. Состояние дисплея неизвестно — посмотрите блок «Колонка сейчас».");
    }
    if (error instanceof TypeError) throw new Error("Нет связи с локальным бэкендом ANE.");
    throw error;
  }
}

export interface ClockPlan {
  text: string | null;
  brightnessRaw: number;
  brightnessMax: number;
  /** How many of the 32 LEDs the frame lights. */
  lit: number;
  writesEnabled: boolean;
}

/** Dry run: ask the backend which frame a show would write. GET, no write header: it never reaches the speaker. */
export async function planClock(r: ShowRequest, request = fetch): Promise<ClockPlan> {
  const path = `/api/clock/plan?${showQuery(r)}`;
  try {
    const res = await request(path, { method: "GET", signal: AbortSignal.timeout(5_000) });
    const body = obj(await res.json().catch(() => ({})));
    if (res.status !== 200) {
      throw new Error(typeof body.message === "string" && body.message ? body.message.slice(0, 200) : `Бэкенд ответил HTTP ${res.status}.`);
    }
    if (body.dry_run !== true || body.sent_to_device !== false) throw new Error("Бэкенд не подтвердил, что это проверка без записи.");
    const max = num(body.brightness_max, 255) || 170;
    return {
      text: typeof body.text === "string" ? body.text.slice(0, 4) : null,
      brightnessRaw: num(body.brightness_raw, max) ?? 0,
      brightnessMax: max,
      lit: num(body.lit, 32) ?? 0,
      writesEnabled: body.writes_enabled === true,
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") throw new Error("Бэкенд не ответил за 5 с.");
    if (error instanceof TypeError) throw new Error("Нет связи с локальным бэкендом ANE.");
    throw error;
  }
}

export function describePlan(p: ClockPlan): string {
  const shown = p.text === null ? "нераспознанный рисунок" : `«${p.text.trim() || " "}»`;
  return `Проверка без записи: ANE записал бы ${shown} — ${p.lit} из 32 светодиодов, яркость ${p.brightnessRaw} из ${p.brightnessMax}. На колонку ничего не отправлено.`;
}
