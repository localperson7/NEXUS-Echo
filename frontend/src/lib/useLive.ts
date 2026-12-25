import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { EMPTY, freshness, onAnswer, onFailure, POLL, TIMEOUT_MS, type Freshness, type LiveState } from "./freshness";
import { noteAnswer } from "./events";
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
  /** Listeners that need the resource polled. Passive watchers (the top bar) only read along. */
  users: number;
  /** Poll interval each active user asked for; the poller uses the shortest one. */
  intervals: number[];
  poller: Poller | null;
}

const channels = new Map<Resource, Channel>();

function channel(resource: Resource): Channel {
  let ch = channels.get(resource);
  if (!ch) {
    ch = { state: EMPTY, listeners: new Set(), users: 0, intervals: [], poller: null };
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

/** Exported for tests; components use useLive / useLiveWatch. */
export function subscribe(resource: Resource, listener: () => void, poll = true, intervalMs: number = POLL[resource]): () => void {
  const ch = channel(resource);
  ch.listeners.add(listener);
  if (!poll) return () => ch.listeners.delete(listener);
  ch.users += 1;
  ch.intervals.push(intervalMs);
  if (!ch.poller) {
    if (channels.size && [...channels.values()].every((c) => !c.poller)) {
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    }
    ch.poller = startPolling(
      async (signal) => {
        try {
          const value = await fetchLive(resource, AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]));
          if (signal.aborted) return;
          remember(resource, value);
          const prev = ch.state.value;
          publish(ch, onAnswer(ch.state, value, Date.now()));
          noteAnswer(resource, prev, value);
        } catch (error) {
          // Keep the last reading (shown marked stale or offline) instead of blanking the panel.
          if (!signal.aborted) publish(ch, onFailure(ch.state, describeFetchError(error)));
        }
      },
      () => Math.min(...(ch.intervals.length ? ch.intervals : [POLL[resource]])),
      { active: visible },
    );
  }
  return () => {
    ch.listeners.delete(listener);
    ch.users -= 1;
    const at = ch.intervals.indexOf(intervalMs);
    if (at >= 0) ch.intervals.splice(at, 1);
    if (ch.users === 0) {
      ch.poller?.stop();
      ch.poller = null;
      // Nobody reads it any more: forget the readings. A later visit starts from "waiting"
      // instead of judging (and diffing against) a reading from a previous visit.
      publish(ch, EMPTY);
      if ([...channels.values()].every((c) => !c.poller) && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    }
  };
}

/**
 * Read a resource only while some other component polls it: never starts requests of its own.
 * The top bar uses it so its connection badge agrees with the page without extra ADB calls.
 */
export function useLiveWatch<K extends Resource>(resource: K) {
  const sub = useCallback((fn: () => void) => subscribe(resource, fn, false), [resource]);
  const snapshot = useCallback(() => channel(resource).state, [resource]);
  return useSyncExternalStore(sub, snapshot, () => EMPTY) as LiveState<LiveData[K]>;
}

/** True while some component keeps this resource polled. */
export const isPolled = (resource: Resource) => channel(resource).poller !== null;

/** Current shared state of a resource (tests and passive readers). */
export const peekLive = (resource: Resource) => channel(resource).state;

/**
 * @param intervalMs how often this component needs fresh data (default: the resource's schedule).
 *   Overview panels ask for less; the shared poller follows the most demanding active user.
 */
export function useLive<K extends Resource>(resource: K, enabled: boolean, intervalMs: number = POLL[resource]) {
  const sub = useCallback((fn: () => void) => (enabled ? subscribe(resource, fn, true, intervalMs) : () => {}),
    [resource, enabled, intervalMs]);
  const snapshot = useCallback(() => (enabled ? channel(resource).state : EMPTY), [resource, enabled]);
  const state = useSyncExternalStore(sub, snapshot, () => EMPTY) as LiveState<LiveData[K]>;
  const retry = useCallback(() => channel(resource).poller?.trigger(), [resource]);
  return { ...state, retry };
}

/** Freshness of a live resource, re-evaluated every second so a reading turns stale on screen on time. */
export function useFreshness<K extends Resource>(resource: K, state: LiveState<LiveData[K]>,
  intervalMs: number = POLL[resource]): Freshness & { now: number } {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return { ...freshness(state, now, intervalMs), now };
}
