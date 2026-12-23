/**
 * In-memory history of readings collected during this browser session, for
 * sparklines. Nothing is persisted or invented: a series only ever contains
 * values the backend actually returned, deduplicated by the backend's own
 * sample time (its cache can hand the same sample to several polls).
 */
export interface Point {
  at: number;
  value: number;
}

const LIMIT = 60;
const series = new Map<string, Point[]>();

export function record(key: string, at: number, value: number | null): void {
  if (value === null || !Number.isFinite(value) || at <= 0) return;
  const list = series.get(key) ?? [];
  if (list.length && list[list.length - 1]!.at >= at) return;
  list.push({ at, value });
  if (list.length > LIMIT) list.splice(0, list.length - LIMIT);
  series.set(key, list);
}

export function history(key: string): readonly Point[] {
  return series.get(key) ?? [];
}

export function clearHistory(): void {
  series.clear();
}

/** SVG path for a sparkline in a `width`×`height` box; null until there are two points. */
export function sparkPath(points: readonly Point[], width: number, height: number, min = 0, max?: number): string | null {
  if (points.length < 2) return null;
  const top = max ?? Math.max(...points.map((p) => p.value));
  const span = top - min || 1;
  const step = width / (points.length - 1);
  return points
    .map((p, i) => {
      const y = height - ((Math.min(Math.max(p.value, min), top) - min) / span) * height;
      return `${i ? "L" : "M"}${(i * step).toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");
}
