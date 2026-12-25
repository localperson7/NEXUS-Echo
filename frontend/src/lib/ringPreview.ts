// RGB Studio's preview request, shared (ANE-3D-02): the studio edits it, the 3D station on the
// Dashboard can show it — clearly labelled as a preview. It is a local browser setting only:
// nothing here is ever sent to the speaker (sending stays in RgbStudio behind the write gate).

import { useSyncExternalStore } from "react";
import { frame, hexToRgb, isHex, POSITIONS, PRESETS, ringGradient, scaleRgb, toHex, type PresetId, type Rgb } from "./rgb";

export type RingMode = "solid" | "positions" | "gradient" | "effect";

export interface RingPreview {
  mode: RingMode;
  solid: string;
  positions: string[];
  gradA: string;
  gradB: string;
  effect: PresetId;
  /** 0.25..4 */
  speed: number;
  /** 1..100 — the brightness RGB Studio would request. */
  percent: number;
}

export const DEFAULT_RING_PREVIEW: RingPreview = {
  mode: "solid",
  solid: "#8b5cf6",
  positions: ringGradient(hexToRgb("#8b5cf6"), hexToRgb("#1fc8ff")).map(toHex),
  gradA: "#ff3ea5",
  gradB: "#2f54ff",
  effect: "alice",
  speed: 1,
  percent: 60,
};

const KEY = "ane.rgbPreview";
const MODES: RingMode[] = ["solid", "positions", "gradient", "effect"];

export function parseRingPreview(raw: unknown): RingPreview {
  const d = DEFAULT_RING_PREVIEW;
  if (!raw || typeof raw !== "object") return d;
  const r = raw as Record<string, unknown>;
  const hex = (v: unknown, fallback: string) => (typeof v === "string" && isHex(v) ? v.toLowerCase() : fallback);
  const num = (v: unknown, lo: number, hi: number, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
  return {
    mode: MODES.find((m) => m === r.mode) ?? d.mode,
    solid: hex(r.solid, d.solid),
    positions: Array.isArray(r.positions) && r.positions.length === POSITIONS
      ? Array.from(r.positions, (p, i) => hex(p, d.positions[i]!)) : d.positions,
    gradA: hex(r.gradA, d.gradA),
    gradB: hex(r.gradB, d.gradB),
    effect: PRESETS.find((p) => p.id === r.effect)?.id ?? d.effect,
    speed: num(r.speed, 0.25, 4, d.speed),
    percent: Math.round(num(r.percent, 1, 100, d.percent)),
  };
}

let current: RingPreview | null = null;
const listeners = new Set<() => void>();

function load(): RingPreview {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    return raw ? parseRingPreview(JSON.parse(raw)) : DEFAULT_RING_PREVIEW;
  } catch {
    return DEFAULT_RING_PREVIEW;
  }
}

export const getRingPreview = (): RingPreview => (current ??= load());

export function setRingPreview(patch: Partial<RingPreview>): void {
  current = parseRingPreview({ ...getRingPreview(), ...patch });
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(current));
  } catch {
    /* private mode: still applies in this tab */
  }
  listeners.forEach((l) => l());
}

export function subscribeRingPreview(l: () => void): () => void {
  listeners.add(l);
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

export function useRingPreview(): RingPreview {
  return useSyncExternalStore(subscribeRingPreview, getRingPreview, () => DEFAULT_RING_PREVIEW);
}

/** The six colours before brightness, at animation time `t` (seconds) for effects. */
export function previewColors(p: RingPreview, t = 0): Rgb[] {
  switch (p.mode) {
    case "solid":
      return Array.from({ length: POSITIONS }, () => hexToRgb(p.solid));
    case "positions":
      return p.positions.map(hexToRgb);
    case "gradient":
      return ringGradient(hexToRgb(p.gradA), hexToRgb(p.gradB));
    case "effect":
      return frame({ preset: p.effect, t, speed: p.speed, color: hexToRgb(p.solid), ledCount: POSITIONS });
  }
}

/** Exactly the PWM values RGB Studio shows for the request (same rounding as the backend). */
export const previewShown = (p: RingPreview, t = 0): Rgb[] => previewColors(p, t).map((c) => scaleRgb(c, p.percent));
