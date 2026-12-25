import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchStatus } from "../src/lib/api";
import { connectionView, formatAgo, formatLatency, parseStatus } from "../src/lib/status";

// Mirrors backend/src/api.rs output (schema 1).
function payload(over: Record<string, unknown> = {}) {
  return {
    schema: 1,
    mode: "live",
    synthetic: false,
    checked_at_ms: 1_700_000_000_000,
    backend: { version: "0.1.0", bind: "127.0.0.1:8787", read_only: true, config_file_found: true, probe_timeout_ms: 900 },
    device: { host: "192.168.1.50", configured: true, overall: "partial" },
    services: [
      { id: "adb", label: "Network ADB", port: 5555, method: "tcp-connect", state: "reachable", latency_ms: 2.5, detail: "ok" },
      { id: "ssh", label: "Dropbear SSH", port: 2222, method: "ssh-banner", state: "timeout", latency_ms: null, detail: null },
    ],
    capabilities: [{ id: "rgb_write", title: "RGB", status: "locked", note: "n" }],
    ...over,
  };
}

test("parseStatus accepts a valid backend payload", () => {
  const s = parseStatus(payload());
  assert.equal(s.mode, "live");
  assert.equal(s.services.length, 2);
  assert.equal(s.services[1]!.latency_ms, null);
  assert.equal(s.capabilities[0]!.status, "locked");
});

test("parseStatus rejects unknown enum values instead of guessing", () => {
  assert.throws(() => parseStatus(payload({ mode: "turbo" })));
  assert.throws(() => parseStatus(payload({ schema: 2 })));
  assert.throws(() => parseStatus(null));
  const bad = payload();
  (bad.services[0] as Record<string, unknown>).state = "maybe";
  assert.throws(() => parseStatus(bad));
});

test("demo and synthetic flags must agree — mock data can never look real", () => {
  assert.throws(() => parseStatus(payload({ mode: "demo", synthetic: false })));
  assert.throws(() => parseStatus(payload({ mode: "live", synthetic: true })));
  const demo = parseStatus(payload({ mode: "demo", synthetic: true }));
  assert.equal(connectionView({ kind: "ok", status: demo }).label, "Демо");
});

test("connectionView covers every state", () => {
  assert.equal(connectionView({ kind: "loading" }).tone, "idle");
  assert.equal(connectionView({ kind: "backend-error", message: "x", lastGood: null }).label, "Бэкенд недоступен");
  const mk = (overall: string, mode = "live") =>
    connectionView({ kind: "ok", status: parseStatus(payload({ mode, device: { host: "h", configured: true, overall } })) });
  assert.equal(mk("online").tone, "ok");
  assert.equal(mk("partial").tone, "warn");
  assert.equal(mk("offline").tone, "bad");
  assert.equal(mk("unknown", "unconfigured").label, "Не настроено");
});

test("formatting helpers", () => {
  assert.equal(formatLatency(null), "—");
  assert.equal(formatLatency(0.4), "<1 мс");
  assert.equal(formatLatency(3.14), "3.1 мс");
  assert.equal(formatLatency(42.7), "43 мс");
  assert.equal(formatAgo(0, 2000), "только что");
  assert.equal(formatAgo(0, 30_000), "30 с назад");
  assert.equal(formatAgo(0, 5 * 60_000), "5 мин назад");
});

test("fetchStatus uses GET only and maps failures to readable errors", async () => {
  const calls: { url: string; method?: string }[] = [];
  const ok: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    return new Response(JSON.stringify(payload()), { status: 200 });
  };
  await fetchStatus({ demo: true, refresh: true, fetchImpl: ok });
  assert.deepEqual(calls, [{ url: "/api/status?demo=1&refresh=1", method: "GET" }]);

  const down: typeof fetch = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(fetchStatus({ fetchImpl: down }), /Нет связи с бэкендом/);

  const http500: typeof fetch = async () => new Response("x", { status: 500 });
  await assert.rejects(fetchStatus({ fetchImpl: http500 }), /HTTP 500/);

  const garbage: typeof fetch = async () => new Response(JSON.stringify({ schema: 1 }), { status: 200 });
  await assert.rejects(fetchStatus({ fetchImpl: garbage }), /Некорректный ответ/);
});

test("cancelling a status poll prevents an already cancelled or late result from reaching the caller", async () => {
  const controller = new AbortController();
  let observed: AbortSignal | undefined;
  let resolveRequest: (response: Response) => void = () => { throw new Error("request did not start"); };
  const fetchImpl: typeof fetch = async (_url, request) => {
    observed = request?.signal ?? undefined;
    return new Promise((resolve) => { resolveRequest = resolve; });
  };
  const pending = fetchStatus({ signal: controller.signal, fetchImpl });
  assert.ok(observed);
  controller.abort();
  assert.equal(observed.aborted, true);
  resolveRequest(Response.json(payload()));
  await assert.rejects(pending, { name: "AbortError" });

  const unexpected: typeof fetch = async () => { throw new Error("unnecessary fetch"); };
  await assert.rejects(fetchStatus({ signal: controller.signal, fetchImpl: unexpected }), { name: "AbortError" });
});
