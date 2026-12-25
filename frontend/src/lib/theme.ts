import { useSyncExternalStore } from "react";

/** The two rooms of the series: Fog (light) and Obsidian (dark). Nothing in between. */
export type Tone = "fog" | "obsidian";

export const DEFAULT_TONE: Tone = "fog";
export const THEME_STORAGE_KEY = "echo.tone";

export const toneName = (tone: Tone) => (tone === "fog" ? "Туман" : "Обсидиан");
export const parseTone = (raw: unknown): Tone => (raw === "obsidian" || raw === "fog" ? raw : DEFAULT_TONE);

let current: Tone = DEFAULT_TONE;
let initialized = false;
const listeners = new Set<() => void>();

function apply(tone: Tone) {
  if (typeof document === "undefined" || !document.documentElement) return;
  document.documentElement.dataset.theme = tone;
  document.querySelector?.('meta[name="theme-color"]')?.setAttribute("content", tone === "fog" ? "#e9ecee" : "#0b0c0e");
}

function stored(): Tone {
  try {
    if (typeof localStorage !== "undefined") return parseTone(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    /* localStorage unavailable */
  }
  return DEFAULT_TONE;
}

function ensureInit() {
  if (initialized) return;
  initialized = true;
  current = stored();
  apply(current);
  if (typeof addEventListener === "function") {
    addEventListener("storage", (event: Event) => {
      const key = (event as StorageEvent).key;
      if (key && key !== THEME_STORAGE_KEY) return;
      const next = stored();
      if (next === current) return;
      current = next;
      apply(current);
      listeners.forEach((fn) => fn());
    });
  }
}

export function getTone(): Tone {
  ensureInit();
  return current;
}

export function setTone(next: Tone): void {
  ensureInit();
  current = parseTone(next);
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(THEME_STORAGE_KEY, current);
  } catch {
    /* the choice stays in memory only */
  }
  apply(current);
  listeners.forEach((fn) => fn());
}

function subscribe(listener: () => void): () => void {
  ensureInit();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTone(): Tone {
  return useSyncExternalStore(subscribe, getTone, () => DEFAULT_TONE);
}
