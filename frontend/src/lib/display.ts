// What the panel has chosen for the speaker's front display, shared by the
// Clock Studio (where it is edited) and the dashboard station (which shows it).
// Kept in this browser only: nothing here is ever sent to the speaker.

import { useSyncExternalStore } from "react";
import {
  dateFrame, modeInfo, MODES, tempFrame, timerFrame, timerLeft, TIMER_MAX, validTemp,
  type DateOrder, type DateSep, type DisplayMode, type ModeDevice, type ModeFrame,
} from "./clockModes";
import { describeIndicators, NO_INDICATORS, parseIndicators, type Indicators } from "./indicators";
import { timeCells, toCells } from "./segments";

export type { DisplayMode } from "./clockModes";
export type BodyColor = "black" | "white" | "red" | "blue";

export interface DisplaySettings {
  mode: DisplayMode;
  hour12: boolean;
  blink: boolean;
  /** 0..1 */
  brightness: number;
  /** Up to 4 characters, shown right-aligned. */
  text: string;
  /** Manual settings shared by all five modes. */
  indicators: Indicators;
  indicatorsManual: boolean;
  dateOrder: DateOrder;
  dateSep: DateSep;
  /** Whole degrees, −99..999. */
  temp: number;
  /** Timer length in seconds, 1..5999. */
  timerTotal: number;
  /** Browser time the preview timer started, or null when it is stopped. */
  timerStartedAt: number | null;
  /** Fabric colour of the speaker drawn on the dashboard (the four Mini 2 colours). Visual only. */
  body: BodyColor;
  /** What the dashboard station shows: the display read from the speaker, or this browser's preview. */
  source: "device" | "preview";
}

export const BODY_COLORS: { value: BodyColor; label: string }[] = [
  { value: "black", label: "Чёрный" },
  { value: "white", label: "Белый" },
  { value: "red", label: "Красный" },
  { value: "blue", label: "Синий" },
];

export const DEFAULT_DISPLAY: DisplaySettings = {
  mode: "time", hour12: false, blink: false, brightness: 0.8, text: "HI", indicators: NO_INDICATORS, indicatorsManual: false,
  dateOrder: "dm", dateSep: "dot", temp: 21, timerTotal: 300, timerStartedAt: null,
  body: "black", source: "device",
};

const KEY = "ane.display.v1";

/** Accept only well-formed values; anything odd falls back to the default field by field. */
export function parseDisplay(raw: unknown): DisplaySettings {
  const d = DEFAULT_DISPLAY;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return d;
  const r = raw as Record<string, unknown>;
  const bool = (v: unknown, fb: boolean) => (typeof v === "boolean" ? v : fb);
  const indicators = parseIndicators(r.indicators);
  return {
    mode: MODES.some((m) => m.id === r.mode) ? (r.mode as DisplayMode) : d.mode,
    hour12: bool(r.hour12, d.hour12),
    blink: bool(r.blink, d.blink),
    brightness: typeof r.brightness === "number" && r.brightness >= 0 && r.brightness <= 1 ? r.brightness : d.brightness,
    text: typeof r.text === "string" ? Array.from(r.text).slice(0, 4).join("") : d.text,
    // Settings saved before ANE-05.2 have no indicators: all off, as they were drawn then.
    indicators,
    indicatorsManual: bool(r.indicatorsManual, Object.values(indicators).some(Boolean)),
    dateOrder: r.dateOrder === "dm" || r.dateOrder === "md" ? r.dateOrder : d.dateOrder,
    dateSep: r.dateSep === "dot" || r.dateSep === "colon" ? r.dateSep : d.dateSep,
    temp: typeof r.temp === "number" && validTemp(r.temp) ? r.temp : d.temp,
    timerTotal: typeof r.timerTotal === "number" && Number.isInteger(r.timerTotal) && r.timerTotal >= 1 && r.timerTotal <= TIMER_MAX
      ? r.timerTotal : d.timerTotal,
    timerStartedAt: typeof r.timerStartedAt === "number" && Number.isFinite(r.timerStartedAt) && r.timerStartedAt > 0
      ? r.timerStartedAt : null,
    body: BODY_COLORS.some((c) => c.value === r.body) ? (r.body as BodyColor) : d.body,
    source: r.source === "device" || r.source === "preview" ? r.source : d.source,
  };
}

function load(): DisplaySettings {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    return raw ? parseDisplay(JSON.parse(raw)) : DEFAULT_DISPLAY;
  } catch {
    return DEFAULT_DISPLAY;
  }
}

let current: DisplaySettings | null = null;
const listeners = new Set<() => void>();

function snapshot(): DisplaySettings {
  return (current ??= load());
}

/** Current settings outside React (tests, non-component code). */
export function getDisplay(): DisplaySettings {
  return snapshot();
}

export function setDisplay(patch: Partial<DisplaySettings>) {
  current = parseDisplay({ ...snapshot(), ...(patch.indicators && { indicatorsManual: true }), ...patch });
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(current));
  } catch {
    /* private mode / quota: the setting still applies for this tab */
  }
  listeners.forEach((l) => l());
}

/** Change notifications, including changes made in another tab. Exported for tests. */
export function subscribeDisplay(l: () => void) {
  listeners.add(l);
  // Another tab changed the setting (e.g. Clock Studio open next to the dashboard).
  const onStorage = (e: StorageEvent) => {
    if (e.key !== KEY) return;
    current = null;
    l();
  };
  globalThis.addEventListener?.("storage", onStorage);
  return () => {
    listeners.delete(l);
    globalThis.removeEventListener?.("storage", onStorage);
  };
}

export function useDisplay(): DisplaySettings {
  return useSyncExternalStore(subscribeDisplay, snapshot, () => DEFAULT_DISPLAY);
}

export interface PreviewFrame extends Indicators {
  cells: string[];
  /** Both dots lit. */
  colon: boolean;
}

/**
 * The frame the current mode asks for at `now`: text and indicators. For "ane" modes this is
 * exactly what Show sends to the speaker; time and timer are drawn here only.
 */
function formattedFrame(s: DisplaySettings, now: Date): ModeFrame {
  switch (s.mode) {
    case "text": return { text: s.text, indicators: s.indicators };
    case "date": return dateFrame(now, s.dateOrder, s.dateSep);
    case "temp": return tempFrame(s.temp) ?? tempFrame(21)!;
    case "timer": return timerFrame(timerLeft(s.timerTotal, s.timerStartedAt, now.getTime()));
    case "time": return { text: timeCells(now, s.hour12).join(""), indicators: { ...NO_INDICATORS, upper: true, lower: true } };
  }
}

export const blinksColon = (s: DisplaySettings) => s.mode === "time" && s.blink;

export function modeFrame(s: DisplaySettings, now: Date): ModeFrame & { device: ModeDevice } {
  const frame = formattedFrame(s, now);
  const manual = s.indicatorsManual ? s.indicators : frame.indicators;
  const on = now.getSeconds() % 2 === 0;
  const indicators = blinksColon(s) ? { ...manual, upper: on, lower: on } : manual;
  return { text: frame.text, indicators, device: modeInfo(s.mode).device };
}

export function setPreviewIndicator(id: keyof Indicators, enabled: boolean, now = new Date()) {
  const settings = snapshot();
  if (blinksColon(settings) && (id === "upper" || id === "lower")) return;
  const manual = modeFrame({ ...settings, blink: false }, now).indicators;
  setDisplay({ indicators: { ...manual, [id]: enabled } });
}

/**
 * What the display shows at `now` in this browser's preview — the single source for the
 * Clock Studio display and the dashboard station.
 */
export function displayFrame(s: DisplaySettings, now: Date): PreviewFrame {
  const f = modeFrame(s, now);
  const cells = s.mode === "time" ? timeCells(now, s.hour12) : toCells(f.text);
  return { cells, ...f.indicators, colon: f.indicators.upper && f.indicators.lower };
}

/** For people and screen readers: "14:05", "текст «21» + градус", "дата 28.11", "таймер 04:59". */
export function describePreview(s: DisplaySettings, f: PreviewFrame): string {
  const text = f.cells.join("");
  const extras = describeIndicators(f);
  switch (s.mode) {
    case "time": {
      const time = `${f.cells[0]}${f.cells[1]}:${f.cells[2]}${f.cells[3]}`.trim();
      const other = blinksColon(s) || f.colon ? describeIndicators({ ...f, upper: false, lower: false }) : extras;
      return other ? `${time} + ${other}` : time;
    }
    case "date": {
      const separator = f.colon ? ":" : f.lower ? "." : f.upper ? "·" : " ";
      const other = describeIndicators({ ...f, upper: false, lower: false });
      return `дата ${text.slice(0, 2)}${separator}${text.slice(2)}${other ? ` + ${other}` : ""}`;
    }
    case "temp": {
      const other = describeIndicators({ ...f, degree: false });
      return `${text.trim()}${f.degree ? "°" : ""}${other ? ` + ${other}` : ""}`;
    }
    case "timer": {
      const other = f.colon ? describeIndicators({ ...f, upper: false, lower: false }) : extras;
      return `таймер ${text.slice(0, 2)}:${text.slice(2)}${other ? ` + ${other}` : ""}`;
    }
    case "text": {
      const t = text.trim() ? `текст «${text.trim()}»` : "пустой текст";
      return extras ? `${t} + ${extras}` : t;
    }
  }
}
