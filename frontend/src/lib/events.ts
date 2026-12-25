// Session log of connectivity and telemetry changes: what the station did while this tab watched.
// Only real transitions between two readings are logged — never a value nobody read.

import { useSyncExternalStore } from "react";
import { describeDevice, type ClockData } from "./clock";
import type { LinkKind } from "./link";
import { LINK_LABEL } from "./link";
import type { LiveData } from "./live";
import { describeRing, type RgbData } from "./rgb";
import type { Tone } from "./status";

export type EventSource = "link" | "metrics" | "clock" | "rgb" | "spotify";

export interface ChangeEvent {
  id: number;
  at: number;
  source: EventSource;
  text: string;
  tone: Tone;
}

export const EVENT_LIMIT = 40;

let events: readonly ChangeEvent[] = [];
let sequence = 0;
const listeners = new Set<() => void>();

export function logEvent(source: EventSource, text: string, tone: Tone, at = Date.now()): void {
  const last = events[events.length - 1];
  if (last && last.source === source && last.text === text) return; // no repeated lines
  events = [...events, { id: ++sequence, at, source, text, tone }].slice(-EVENT_LIMIT);
  listeners.forEach((fn) => fn());
}

export function clearEvents(): void {
  events = [];
  listeners.forEach((fn) => fn());
}

export const currentEvents = () => events;

export function useEvents(): readonly ChangeEvent[] {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    currentEvents,
    currentEvents,
  );
}

type Change = { text: string; tone: Tone };

const LINK_TONE: Record<LinkKind, Tone> = { connected: "ok", connecting: "idle", stale: "warn", offline: "bad", demo: "demo" };

export function describeLinkChange(prev: LinkKind | null, next: LinkKind): Change | null {
  if (prev === next || prev === null) return null;
  return { text: `Связь: ${LINK_LABEL[prev].toLowerCase()} → ${LINK_LABEL[next].toLowerCase()}`, tone: LINK_TONE[next] };
}

const NAME = { metrics: "Телеметрия", clock: "Дисплей", rgb: "Кольцо", spotify: "Spotify", info: "Сведения" } as const;
const CLOCK_OWNER = { ane: "ANE", quasar: "Quasar", unknown: "не подтверждён" } as const;
const RING_OWNER = { ane: "ANE", quasar: "анимация Quasar", idle: "никто (покой)", unknown: "не определён" } as const;
const PLAYBACK = { idle: "ожидание", loading: "загрузка", playing: "играет", paused: "пауза", external: "другой источник" } as const;

/** What changed between two answers of the same resource (both from the backend), or nothing. */
export function describeChange<K extends keyof LiveData>(resource: K, prev: LiveData[K] | null, next: LiveData[K]): Change[] {
  if (resource === "info" || prev === null) return [];
  const name = NAME[resource];
  if (prev.state === "ok" && next.state !== "ok") {
    return [{ text: `${name}: нет данных — ${"message" in next ? next.message : "колонка не ответила"}`, tone: "bad" }];
  }
  if (prev.state !== "ok" && next.state === "ok") return [{ text: `${name}: данные снова поступают`, tone: "ok" }];
  if (prev.state !== "ok" || next.state !== "ok") return [];
  const out: Change[] = [];
  if (resource === "clock") {
    const a = prev as Extract<ClockData, { state: "ok" }>;
    const b = next as Extract<ClockData, { state: "ok" }>;
    if (a.controller !== b.controller) out.push({ text: `Дисплей: управляет ${CLOCK_OWNER[b.controller]}`, tone: "idle" });
    if (a.display.kind !== b.display.kind) out.push({ text: `Дисплей: ${describeDevice(b.display)}`, tone: "idle" });
    if (a.display.brightnessRaw !== b.display.brightnessRaw) {
      out.push({ text: `Дисплей: яркость ${a.display.brightnessRaw} → ${b.display.brightnessRaw} из ${b.display.brightnessMax}`, tone: "idle" });
    }
  } else if (resource === "rgb") {
    const a = prev as Extract<RgbData, { state: "ok" }>;
    const b = next as Extract<RgbData, { state: "ok" }>;
    const look = (r: typeof a) => r.ring.leds.map((c) => `${c.r},${c.g},${c.b}`).join("|");
    if (a.controller !== b.controller) out.push({ text: `Кольцо: управляет ${RING_OWNER[b.controller]}`, tone: "idle" });
    else if (a.ring.kind !== b.ring.kind || look(a) !== look(b)) out.push({ text: `Кольцо: ${describeRing(b.ring)}`, tone: "idle" });
  } else if (resource === "spotify") {
    const a = prev as Extract<LiveData["spotify"], { state: "ok" }>;
    const b = next as Extract<LiveData["spotify"], { state: "ok" }>;
    if (a.connected !== b.connected) out.push({ text: `Spotify: приёмник ${b.connected ? "подключён" : "отключён"}`, tone: b.connected ? "ok" : "warn" });
    if (a.playback !== b.playback) out.push({ text: `Spotify: ${PLAYBACK[b.playback]}`, tone: "idle" });
  }
  return out;
}

/** Called by the shared telemetry layer for every answer. */
export function noteAnswer<K extends keyof LiveData>(resource: K, prev: LiveData[K] | null, next: LiveData[K], at = Date.now()): void {
  for (const c of describeChange(resource, prev, next)) logEvent(resource === "info" ? "metrics" : resource, c.text, c.tone, at);
}
