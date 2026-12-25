import assert from "node:assert/strict";
import { test } from "node:test";
import { clearEvents, currentEvents, describeChange, describeLinkChange, logEvent, noteAnswer } from "../src/lib/events";
import { deviceLink, STATUS_MAX_AGE_MS } from "../src/lib/link";
import { parseClock } from "../src/lib/clock";
import { parseRgb } from "../src/lib/rgb";
import { parseSpotify } from "../src/lib/live";
import type { ConnectionState, StatusPayload } from "../src/lib/types";

const NOW = 1_800_000_000_000;

function status(over: Partial<StatusPayload> = {}, overall: StatusPayload["device"]["overall"] = "online"): ConnectionState {
  const s = {
    schema: 1, mode: "live", synthetic: false, checked_at_ms: NOW - 1000,
    backend: { version: "0.1.0", bind: "127.0.0.1:8787", read_only: true, config_file_found: true, probe_timeout_ms: 900 },
    device: { host: "192.0.2.10", configured: true, overall },
    services: [
      { id: "adb", label: "ADB", port: 5555, state: overall === "offline" ? "timeout" : "reachable", latency_ms: 3, detail: null },
      { id: "ssh", label: "SSH", port: 2222, state: overall === "online" ? "reachable" : "timeout", latency_ms: 3, detail: null },
    ],
    capabilities: [],
    ...over,
  } as unknown as StatusPayload;
  return { kind: "ok", status: s };
}

test("link: the five states", () => {
  assert.equal(deviceLink(status(), false, "live", NOW).kind, "connected");
  assert.equal(deviceLink(status(), false, null, NOW).kind, "connected", "probe alone decides when no telemetry is read");
  assert.equal(deviceLink({ kind: "loading" }, false, null, NOW).kind, "connecting");
  assert.equal(deviceLink(status(), false, "waiting", NOW).kind, "connected", "first telemetry pending: the probe decides");
  assert.equal(deviceLink(status({}, "unknown"), false, null, NOW).kind, "connecting");
  assert.equal(deviceLink(status(), false, "stale", NOW).kind, "stale");
  assert.equal(deviceLink(status(), false, "offline", NOW).kind, "stale", "probe answers, ADB telemetry does not");
  assert.equal(deviceLink(status({}, "offline"), false, "live", NOW).kind, "offline");
  assert.equal(deviceLink({ kind: "backend-error", message: "x", lastGood: null }, false, null, NOW).kind, "offline");
  assert.equal(deviceLink(status({ mode: "unconfigured" }), false, null, NOW).kind, "offline");
  assert.equal(deviceLink(status(), true, "live", NOW).kind, "demo", "the demo switch always wins");
  assert.equal(deviceLink(status({ synthetic: true, mode: "demo" }), false, "live", NOW).kind, "demo");
});

test("link: an old probe result is not shown as connected", () => {
  const old = status({ checked_at_ms: NOW - STATUS_MAX_AGE_MS - 1 });
  assert.equal(deviceLink(old, false, "live", NOW).kind, "stale");
});

test("link: partial service answers are reported, the address is never part of the hint", () => {
  const l = deviceLink(status({}, "partial"), false, "live", NOW);
  assert.equal(l.kind, "connected");
  assert.match(l.hint, /1 из 2/);
  for (const kind of [status(), status({}, "offline"), status({ mode: "unconfigured" })]) {
    assert.doesNotMatch(deviceLink(kind, false, null, NOW).hint, /192\.0\.2\.10/);
  }
});

test("change log: only real transitions between two readings", () => {
  const clockA = parseClock({ state: "ok", controller: "quasar", display: { kind: "time", text: "1200", segments: ["bc", "abdeg", "abcdef", "abcdef"], colon: true, brightness_raw: 27, brightness_max: 170 } });
  const clockB = parseClock({ state: "ok", controller: "quasar", display: { kind: "time", text: "1201", segments: ["bc", "abdeg", "abcdef", "bc"], colon: true, brightness_raw: 40, brightness_max: 170 } });
  assert.deepEqual(describeChange("clock", null, clockA), [], "a first reading is not a change");
  assert.deepEqual(describeChange("clock", clockA, clockA), []);
  assert.deepEqual(describeChange("clock", clockA, clockB).map((c) => c.text), ["Дисплей: яркость 27 → 40 из 170"], "minute ticks are not logged");
  const down = parseClock({ state: "offline", message: "Колонка недоступна." });
  assert.match(describeChange("clock", clockA, down)[0]!.text, /нет данных/);
  assert.match(describeChange("clock", down, clockA)[0]!.text, /снова поступают/);

  const off = parseRgb({ state: "ok", controller: "idle", triggers_free: true, ring: { kind: "off", leds: Array(6).fill("#000000"), brightness_raw: 0, brightness_max: 255 } });
  const lit = parseRgb({ state: "ok", controller: "quasar", triggers_free: true, ring: { kind: "solid", leds: Array(6).fill("#6b0fff"), brightness_raw: 255, brightness_max: 255 } });
  assert.deepEqual(describeChange("rgb", off, lit).map((c) => c.text), ["Кольцо: управляет анимация Quasar"]);

  const idle = parseSpotify({ state: "ok", playback: "idle", receiver: true, supervisor: true, connected: true });
  const playing = parseSpotify({ state: "ok", playback: "playing", receiver: true, supervisor: true, connected: true });
  assert.deepEqual(describeChange("spotify", idle, playing).map((c) => c.text), ["Spotify: играет"]);

  assert.equal(describeLinkChange(null, "connected"), null);
  assert.match(describeLinkChange("connected", "offline")!.text, /подключено → не в сети/);
});

test("change log store: bounded, no repeated lines", () => {
  clearEvents();
  logEvent("link", "a", "ok", 1);
  logEvent("link", "a", "ok", 2);
  assert.equal(currentEvents().length, 1);
  for (let i = 0; i < 60; i++) logEvent("metrics", `m${i}`, "idle", i);
  assert.equal(currentEvents().length, 40);
  const idle = parseSpotify({ state: "ok", playback: "idle", receiver: true, supervisor: true, connected: true });
  const paused = parseSpotify({ state: "ok", playback: "paused", receiver: true, supervisor: true, connected: true });
  noteAnswer("spotify", idle, paused, 99);
  assert.equal(currentEvents().at(-1)!.text, "Spotify: пауза");
  clearEvents();
});

test("link: the station answering without ADB is never green", () => {
  const conn = status();
  if (conn.kind !== "ok") throw new Error("fixture");
  const noAdb: ConnectionState = { kind: "ok", status: { ...conn.status, device: { ...conn.status.device, overall: "partial" },
    services: conn.status.services.map((s) => (s.id === "adb" ? { ...s, state: "refused" } : s)) } };
  const l = deviceLink(noAdb, false, null, NOW);
  assert.equal(l.kind, "stale");
  assert.notEqual(l.tone, "ok");
  assert.match(l.hint, /ADB недоступен/);
});
