import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { EMPTY, freshness, onAnswer, onFailure, POLL, TIMEOUT_MS, type Freshness, type LiveState } from "./freshness";
import { record } from "./history";
import { fetchLive, percentOf, type LiveData } from "./live";
import { startPolling, type Poller } from "./poll";

type Resource = keyof LiveData;
export type { LiveState } from "./freshness";

export function describeFetchError(error: unknown): string {
  if (error instanceof DOMException && error.name === "TimeoutError") return "Истекло время ожидания ответа.";
  if (error instanceof TypeError) return "Нет связи с локальным бэкендом ANE.";
  return error instanceof Error && error.message ? error.message : "Не удалось получить данные от локального бэкенда.";
}

/** Session history for sparklines: only values the backend really returned. */
function remember(resource: Resource, value: LiveData[Resource]) {
  if (resource !== "metrics" || value.state !== "ok" || !("cpu_percent" in value)) return;
  const at = value.checked_at_ms;
  record("cpu", at, value.cpu_percent);
  record("ram", at, percentOf(value.ram_used_bytes, value.ram_total_bytes));
  record("temp", at, value.temperature_c);
}

/**
 * One poller per resource, shared by every component that shows it, so a page
 * with several Spotify/metrics widgets still sends one request per interval.
 */
interface Channel {
  state: LiveState<LiveData[Resource]>;
  listeners: Set<() => void>;
  poller: Poller | null;
}

const channels = new Map<Resource, Channel>();

function channel(resource: Resource): Channel {
  let ch = channels.get(resource);
  if (!ch) {
    ch = { state: EMPTY, listeners: new Set(), poller: null };
    channels.set(resource, ch);
  }
  return ch;
}

function publish(ch: Channel, next: LiveState<LiveData[Resource]>) {
  ch.state = next;
  ch.listeners.forEach((fn) => fn());
}

const visible = () => typeof document === "undefined" || document.visibilityState === "visible";

function onVisibility() {
  if (visible()) channels.forEach((ch) => ch.poller?.trigger());
}

function subscribe(resource: Resource, listener: () => void): () => void {
  const ch = channel(resource);
  ch.listeners.add(listener);
  if (!ch.poller) {
    if (channels.size && [...channels.values()].every((c) => !c.poller)) {
      document.addEventListener("visibilitychange", onVisibility);
    }
    ch.poller = startPolling(
      async (signal) => {
        try {
          const value = await fetchLive(resource, AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]));
          if (signal.aborted) return;
          remember(resource, value);
          publish(ch, onAnswer(ch.state, value, Date.now()));
        } catch (error) {
          // Keep the last reading (shown marked stale or offline) instead of blanking the panel.
          if (!signal.aborted) publish(ch, onFailure(ch.state, describeFetchError(error)));
        }
      },
      POLL[resource],
      { active: visible },
    );
  }
  return () => {
    ch.listeners.delete(listener);
    if (ch.listeners.size === 0) {
      ch.poller?.stop();
      ch.poller = null;
      if ([...channels.values()].every((c) => !c.poller)) document.removeEventListener("visibilitychange", onVisibility);
    }
  };
}

export function useLive<K extends Resource>(resource: K, enabled: boolean) {
  const sub = useCallback((fn: () => void) => (enabled ? subscribe(resource, fn) : () => {}), [resource, enabled]);
  const snapshot = useCallback(() => (enabled ? channel(resource).state : EMPTY), [resource, enabled]);
  const state = useSyncExternalStore(sub, snapshot, () => EMPTY) as LiveState<LiveData[K]>;
  const retry = useCallback(() => channel(resource).poller?.trigger(), [resource]);
  return { ...state, retry };
}

/** Freshness of a live resource, re-evaluated every second so a reading turns stale on screen on time. */
export function useFreshness<K extends Resource>(resource: K, state: LiveState<LiveData[K]>): Freshness & { now: number } {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return { ...freshness(state, now, POLL[resource]), now };
}
