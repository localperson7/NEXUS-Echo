import type { PreviewFrame } from "./display";
import { NO_INDICATORS } from "./indicators";
import { frame as ringFrame, type Rgb } from "./rgb";
import { toCells } from "./segments";

/** Effects ANE can draw in the browser preview. None of them is sent to the speaker. */
export const ANIMATIONS = [
  { id: "breathe", category: "ring", label: "Дыхание", tags: "пульс мягкий фиолетовый" },
  { id: "rotate", category: "ring", label: "Вращение", tags: "комета бег по кругу" },
  { id: "rainbow", category: "ring", label: "Радуга", tags: "цвета спектр" },
  { id: "aurora", category: "ring", label: "Аврора", tags: "сияние переливы" },
  { id: "digits", category: "clock", label: "Смена цифр", tags: "часы счётчик" },
] as const;

/**
 * Where an animation comes from. Only "ane" effects have a preview here.
 *  native — exists on the speaker (Quasar), not drawn by ANE;
 *  ane    — an ANE-created visual effect, browser preview only;
 *  idea   — not verified on the hardware.
 */
export type AnimationOrigin = "native" | "ane" | "idea";

export const ORIGIN_LABEL: Record<AnimationOrigin, string> = {
  native: "Штатная (Quasar)", ane: "Эффект ANE · предпросмотр", idea: "Идея · не проверено",
};

/** Catalog entries without a preview: what is known to exist, and what is only an idea. */
export const CATALOG: { id: string; category: AnimationCategory; label: string; origin: Exclude<AnimationOrigin, "ane">; note: string }[] = [
  { id: "quasar-led", category: "ring", label: "Штатные анимации кольца Quasar", origin: "native",
    note: "Файлы *.led в /system/vendor/quasar/ledpatterns/oknix. Их число бэкенд считает при чтении кольца (RGB Studio, «Анимаций Quasar»); имена и кадры ANE не читал и не воспроизводит." },
  { id: "quasar-clock", category: "clock", label: "Штатные часы Quasar", origin: "native",
    note: "Время, двоеточие и яркость рисует Quasar по настройкам владельца. ANE их только читает (Clock Studio)." },
  { id: "music", category: "ring", label: "Цветомузыка", origin: "idea",
    note: "Бэкенд отмечает как не поддерживаемое: доступа к аудиопотоку для кольца нет." },
  { id: "notify", category: "ring", label: "Вспышка уведомления", origin: "idea",
    note: "Потребует записи в кольцо (ANE_RGB_WRITES) и отдельного физического теста с одобрения владельца." },
  { id: "ticker", category: "clock", label: "Бегущая строка", origin: "idea",
    note: "Бэкенд держит только неподвижный кадр; новый кадр каждую долю секунды не проверялся." },
];

export const DEFAULT_DURATION_MS = 3000;
export const DURATION_RANGE = { min: 1000, max: 10000, step: 500 } as const;

/** Search over labels and tags of previewable effects and catalog entries (case-insensitive). */
export function searchAnimations(query: string) {
  const q = query.trim().toLowerCase();
  const hit = (...fields: string[]) => !q || fields.some((f) => f.toLowerCase().includes(q));
  return {
    effects: ANIMATIONS.filter((a) => hit(a.label, a.tags)),
    catalog: CATALOG.filter((c) => hit(c.label, c.note)),
  };
}

export type DemoEffect = typeof ANIMATIONS[number]["id"];
export type AnimationCategory = typeof ANIMATIONS[number]["category"];
export const animationInfo = (id: DemoEffect) => ANIMATIONS.find((effect) => effect.id === id)!;

type AnimationFrame = { category: "ring"; colors: Rgb[] } | { category: "clock"; display: PreviewFrame };

export function animationFrame(effect: DemoEffect, elapsedMs: number, durationMs = DEFAULT_DURATION_MS): AnimationFrame {
  // The cycle duration stretches or compresses time; the default keeps the original speed.
  const t = (elapsedMs * DEFAULT_DURATION_MS) / durationMs;
  if (effect === "digits") {
    const second = Math.floor(t / 1000) % 10;
    return {
      category: "clock",
      display: { ...NO_INDICATORS, cells: toCells(`120${second}`), colon: true, upper: true, lower: true },
    };
  }
  const preset = effect === "rotate" ? "comet" : effect;
  return { category: "ring", colors: ringFrame({ preset, t: t / 1000 }) };
}

interface AnimationState {
  effect: DemoEffect;
  durationMs: number;
  elapsedMs: number;
  run: { id: number; origin: number } | null;
  runCount: number;
}

type Action =
  | { type: "select"; effect: DemoEffect }
  | { type: "start"; now: number }
  | { type: "tick"; id: number; now: number }
  | { type: "stop" }
  | { type: "reset" }
  | { type: "duration"; ms: number };

export const DEFAULT_ANIMATION: AnimationState = { effect: "breathe", durationMs: DEFAULT_DURATION_MS, elapsedMs: 0, run: null, runCount: 0 };

export function animationReducer(state: AnimationState, action: Action): AnimationState {
  switch (action.type) {
    case "select":
      return state.effect === action.effect ? state : { ...state, effect: action.effect, elapsedMs: 0, run: null };
    case "start": {
      if (state.run) return state;
      const id = state.runCount + 1;
      return { ...state, runCount: id, run: { id, origin: action.now - state.elapsedMs } };
    }
    case "tick":
      return state.run?.id === action.id
        ? { ...state, elapsedMs: Math.max(state.elapsedMs, action.now - state.run.origin) }
        : state;
    case "stop":
      return { ...state, run: null };
    case "reset":
      return { ...state, elapsedMs: 0, run: null };
    case "duration": {
      const ms = Math.min(DURATION_RANGE.max, Math.max(DURATION_RANGE.min, Math.round(action.ms / DURATION_RANGE.step) * DURATION_RANGE.step));
      return Number.isFinite(ms) ? { ...state, durationMs: ms } : state;
    }
  }
}
