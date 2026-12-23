// How current a live reading is. Pure functions, so the rules are testable without a DOM.
//
// live    — the latest refresh returned a real reading, recently enough.
// stale   — a real reading exists, but the latest refresh failed or it is older than the poll
//           schedule allows (e.g. the tab was hidden). It may still be right; it is not current.
// offline — the backend says the speaker is unreachable, or the backend itself has not
//           answered for a long time. A cached reading may be shown, marked with its time.
// waiting — nothing has arrived yet.

import { formatAgo } from "./status";

export const POLL = { spotify: 5000, metrics: 10000, info: 60000, clock: 5000, rgb: 5000 } as const;
/** Below the backend's ADB budget (2 commands × 2.5 s) plus margin, above the poll interval of Spotify. */
export const TIMEOUT_MS = 6500;
/** Backend failures for this long (and at least 3 intervals) turn a stale reading into "offline". */
export const OFFLINE_AFTER_MS = 60_000;

export type Resource = keyof typeof POLL;
export type OkOf<T> = Extract<T, { state: "ok" }>;

export interface LiveState<T> {
  /** Last answer from the backend. A device-side failure (offline, unconfigured…) is a value too. */
  value: T | null;
  /** Browser time when `value` arrived. */
  receivedAt: number | null;
  /** Why the latest refresh failed to reach the local backend. */
  error: string | null;
  /** The last real reading, kept when later answers are failures, so it can be shown marked. */
  lastOk: OkOf<T> | null;
  /** Browser time when `lastOk` arrived. */
  okAt: number | null;
}

export const EMPTY: LiveState<never> = { value: null, receivedAt: null, error: null, lastOk: null, okAt: null };

type Answer = { state: string; message?: string };

/** The backend answered (with a reading or with a device-side failure). */
export function onAnswer<T extends Answer>(prev: LiveState<T>, value: T, now: number): LiveState<T> {
  const ok = value.state === "ok";
  return {
    value, receivedAt: now, error: null,
    lastOk: ok ? (value as OkOf<T>) : prev.lastOk,
    okAt: ok ? now : prev.okAt,
  };
}

/** The backend could not be reached. Everything already known is kept as it was. */
export function onFailure<T>(prev: LiveState<T>, message: string): LiveState<T> {
  return { ...prev, error: message };
}

export type FreshnessKind = "live" | "stale" | "offline" | "waiting";

export interface Freshness {
  kind: FreshnessKind;
  /** When the reading that may be shown arrived. */
  okAt: number | null;
  /** Why it is not live, for people. */
  reason: string | null;
}

/** A reading older than this was not refreshed on schedule: two missed polls plus one timeout. */
export const maxAge = (intervalMs: number) => intervalMs * 2 + TIMEOUT_MS;

export function freshness<T extends Answer>(s: LiveState<T>, now: number, intervalMs: number): Freshness {
  const down = s.value !== null && s.value.state !== "ok" ? s.value.message ?? "Колонка не вернула данные." : null;
  if (s.okAt === null) {
    if (s.error || down) return { kind: "offline", okAt: null, reason: s.error ?? down };
    return { kind: "waiting", okAt: null, reason: null };
  }
  // The latest answer is newer than the reading: the backend says the speaker is gone now.
  if (down) return { kind: "offline", okAt: s.okAt, reason: s.error ?? down };
  const age = now - s.okAt;
  if (s.error) {
    return { kind: age > Math.max(OFFLINE_AFTER_MS, intervalMs * 3) ? "offline" : "stale", okAt: s.okAt, reason: s.error };
  }
  if (age > maxAge(intervalMs)) return { kind: "stale", okAt: s.okAt, reason: "Данные не обновлялись по расписанию." };
  return { kind: "live", okAt: s.okAt, reason: null };
}

export const clockTime = (ms: number) =>
  new Date(ms).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** "данные 14:02:11, 3 мин назад" — the moment a shown reading is from. */
export function readingAge(okAt: number, now: number): string {
  return `данные ${clockTime(okAt)}, ${formatAgo(okAt, now)}`;
}

/** Short status line: never lets an old reading read as current. */
export function freshnessLabel(f: Freshness, now: number): string {
  switch (f.kind) {
    case "live":
      return `обновлено ${formatAgo(f.okAt!, now)}`;
    case "stale":
      return `устарело · ${readingAge(f.okAt!, now)}`;
    case "offline":
      return f.okAt === null ? "нет связи" : `нет связи · последние ${readingAge(f.okAt, now)}`;
    case "waiting":
      return "ожидаю данные";
  }
}

