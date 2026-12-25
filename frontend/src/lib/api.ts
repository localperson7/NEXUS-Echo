import { parseStatus, PayloadError } from "./status";
import type { StatusPayload } from "./types";

export interface FetchOptions {
  demo?: boolean;
  refresh?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/** GET /api/status — the only call the UI makes in ANE-00. Read-only. */
export async function fetchStatus(opts: FetchOptions = {}): Promise<StatusPayload> {
  const params = new URLSearchParams();
  if (opts.demo) params.set("demo", "1");
  if (opts.refresh) params.set("refresh", "1");
  const url = `/api/status${params.size ? `?${params}` : ""}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 8000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, ctrl.signal]) : ctrl.signal;
  const doFetch = opts.fetchImpl ?? fetch;
  try {
    signal.throwIfAborted();
    const res = await doFetch(url, { method: "GET", signal, cache: "no-store" });
    if (!res.ok) throw new Error(`Бэкенд ответил HTTP ${res.status}`);
    const raw: unknown = await res.json();
    signal.throwIfAborted();
    return parseStatus(raw);
  } catch (e) {
    if (opts.signal?.aborted) throw opts.signal.reason;
    if (e instanceof PayloadError) throw new Error(`Некорректный ответ бэкенда: ${e.message}`);
    if (e instanceof DOMException && e.name === "AbortError") throw new Error("Бэкенд не ответил вовремя");
    if (e instanceof TypeError) throw new Error("Нет связи с бэкендом ANE (запущен ли ane-backend?)");
    throw e instanceof Error ? e : new Error(String(e));
  } finally {
    clearTimeout(timer);
  }
}
