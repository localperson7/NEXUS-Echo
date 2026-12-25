// The four indicator LEDs beside the digits of the Mini 2 clock display.
//
// Sysfs names are confirmed (mini2:white:clock{PLUS1,PLUS2,MINUS,DEGREE}). Where each one sits
// comes from two sources ANE has not yet checked on the speaker itself:
//  - Quasar's leds.clock.frameBuilder: ':' = PLUS1+PLUS2, '+' = PLUS1+PLUS2+MINUS at the colon
//    slot, degree after the last digit;
//  - YAPanel's MINI2_CLOCK: upper colon dot (DH) = PLUS2, lower (DL) = PLUS1, MINUS in the middle.

export type IndicatorId = "upper" | "lower" | "minus" | "degree";
export type Indicators = Record<IndicatorId, boolean>;
export type LedName = "PLUS1" | "PLUS2" | "MINUS" | "DEGREE";

export const NO_INDICATORS: Indicators = { upper: false, lower: false, minus: false, degree: false };

export const INDICATORS: { id: IndicatorId; led: LedName; label: string; short: string }[] = [
  { id: "upper", led: "PLUS2", label: "Верхняя точка двоеточия", short: "верхняя точка" },
  { id: "lower", led: "PLUS1", label: "Нижняя точка двоеточия", short: "нижняя точка" },
  { id: "minus", led: "MINUS", label: "Минус между цифрами", short: "минус" },
  { id: "degree", led: "DEGREE", label: "Знак градуса", short: "градус" },
];

/** Where the placement comes from — shown next to the controls, never as a confirmed fact. */
export const PLACEMENT_SOURCE =
  "Имена светодиодов подтверждены чтением колонки. Расположение — по конфигурации Quasar и раскладке YAPanel " +
  "(верхняя точка PLUS2, нижняя PLUS1); на колонке ANE его ещё не проверял. Физическое положение MINUS " +
  "по-прежнему не подтверждено.";

/** Backend wire format: flags by LED name. */
export interface LedFlags {
  plus1: boolean;
  plus2: boolean;
  minus: boolean;
  degree: boolean;
}

export const toLeds = (i: Indicators): LedFlags => ({ plus1: i.lower, plus2: i.upper, minus: i.minus, degree: i.degree });
export const fromLeds = (l: LedFlags): Indicators => ({ upper: l.plus2, lower: l.plus1, minus: l.minus, degree: l.degree });

export function parseIndicators(raw: unknown): Indicators {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return NO_INDICATORS;
  const r = raw as Record<string, unknown>;
  return { upper: r.upper === true, lower: r.lower === true, minus: r.minus === true, degree: r.degree === true };
}

export const sameIndicators = (a: Indicators, b: Indicators) => INDICATORS.every(({ id }) => a[id] === b[id]);

/** "верхняя точка, градус" — empty when none is lit. Both dots read as a colon. */
export function describeIndicators(i: Indicators): string {
  const parts: string[] = [];
  if (i.upper && i.lower) parts.push("двоеточие");
  else if (i.upper) parts.push("верхняя точка");
  else if (i.lower) parts.push("нижняя точка");
  if (i.minus) parts.push("минус");
  if (i.degree) parts.push("градус");
  return parts.join(", ");
}
