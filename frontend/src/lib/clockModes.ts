// Display modes of Clock Studio and what each one can really be on the Mini 2.
//
// The display has four 7-segment digits (no decimal points), two colon dots, a minus and a degree
// sign. Quasar draws the time itself; anything else on the speaker is a static frame written by ANE
// (one-shot until the next minute, or held by the backend). A frame that must change every second
// (a running timer) is beyond what the backend writes, so it stays a browser preview.

import { NO_INDICATORS, type Indicators } from "./indicators";

export type DisplayMode = "time" | "text" | "date" | "temp" | "timer";

/** quasar: the speaker draws it itself; ane: ANE can write it as a frame; preview: browser only. */
export type ModeDevice = "quasar" | "ane" | "preview";

export const MODES: { id: DisplayMode; label: string; device: ModeDevice; note: string }[] = [
  { id: "time", label: "Время", device: "quasar",
    note: "На колонке время рисует Quasar по своим настройкам. ANE может только вернуть штатные часы; 12/24 ч и мигание — предпросмотр." },
  { id: "text", label: "Текст", device: "ane",
    note: "Кадр ANE: до четырёх символов и любые индикаторы. Quasar заменит его временем при смене минуты, если не выбрано удержание." },
  { id: "date", label: "Дата", device: "ane",
    note: "Кадр ANE из четырёх цифр. Своих точек у цифр нет, поэтому разделитель — нижняя точка или двоеточие. Quasar дат не показывает." },
  { id: "temp", label: "Температура", device: "ane",
    note: "Кадр ANE: число от −99 до 999 и светодиод градуса. Минус числа — средний сегмент цифры; отдельный минус-светодиод стоит между цифрами и сюда не подходит." },
  { id: "timer", label: "Таймер", device: "preview",
    note: "Только предпросмотр: таймеру нужен новый кадр каждую секунду, а бэкенд держит лишь неподвижный кадр. Таймер Алисы этим не запускается." },
];

export const modeInfo = (m: DisplayMode) => MODES.find((x) => x.id === m)!;

export type DateOrder = "dm" | "md";
export type DateSep = "dot" | "colon";

export interface ModeFrame {
  /** Up to four characters, right-aligned by the display. */
  text: string;
  indicators: Indicators;
}

const two = (n: number) => String(n).padStart(2, "0");

/** 28 November → "2811" with the lower dot ("28.11") or the colon ("28:11"). */
export function dateFrame(now: Date, order: DateOrder, sep: DateSep): ModeFrame {
  const [d, m] = [two(now.getDate()), two(now.getMonth() + 1)];
  return {
    text: order === "dm" ? d + m : m + d,
    indicators: sep === "dot" ? { ...NO_INDICATORS, lower: true } : { ...NO_INDICATORS, upper: true, lower: true },
  };
}

export const TEMP_MIN = -99;
export const TEMP_MAX = 999;
export const validTemp = (v: number) => Number.isInteger(v) && v >= TEMP_MIN && v <= TEMP_MAX;

/** −5 → "-5" + degree; the sign is the middle segment of a digit. */
export function tempFrame(value: number): ModeFrame | null {
  if (!validTemp(value)) return null;
  return { text: String(value), indicators: { ...NO_INDICATORS, degree: true } };
}

export const TIMER_MAX = 99 * 60 + 59;

/** Seconds left at `now` for a timer of `total` s started at `startedAt` (ms), or not started. */
export function timerLeft(total: number, startedAt: number | null, now: number): number {
  if (startedAt === null) return total;
  return Math.max(0, total - Math.floor((now - startedAt) / 1000));
}

/** 7:05 left → "0705" with the colon. */
export function timerFrame(seconds: number): ModeFrame {
  const s = Math.max(0, Math.min(TIMER_MAX, Math.floor(seconds)));
  return { text: two(Math.floor(s / 60)) + two(s % 60), indicators: { ...NO_INDICATORS, upper: true, lower: true } };
}
