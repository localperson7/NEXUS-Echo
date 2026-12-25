import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { formatClock, parseMetrics, parseSpotify, sendSpotify } from "../src/lib/live";
import { SpotifyPanel, SpotifyPlayer } from "../src/pages/LivePanels";

const playing = {
  state: "ok", playback: "playing", connected: true, receiver: true, supervisor: true,
  checked_at_ms: 100, title: "Sample Track", artist: "Sample Artist", album: "Album",
  duration_ms: 210_000, position_ms: 31_000, volume: 34,
  controls_enabled: true, can_control: true, has_session: true,
};

test("metrics preserve missing, zero and out-of-range readings", () => {
  const raw = parseMetrics({ state: "ok", cpu_percent: 101, ram_used_bytes: 0, storage_available_bytes: -1 });
  assert.equal(raw.state, "ok");
  if (raw.state !== "ok") return;
  assert.equal(raw.cpu_percent, null);
  assert.equal(raw.ram_used_bytes, 0);
  assert.equal(raw.storage_available_bytes, null);
  assert.equal(raw.uptime_seconds, null);
});

test("player flags require a running connected receiver and owner opt-in", () => {
  for (const overrides of [
    { receiver: false }, { connected: false }, { controls_enabled: false },
    { playback: "external" }, { service_error: true },
  ]) {
    const state = parseSpotify({ ...playing, ...overrides });
    assert.equal(state.state, "ok");
    if (state.state === "ok") assert.equal(state.can_control, false);
  }
  assert.equal(parseSpotify({ state: "offline" }).state, "offline");
  assert.equal(formatClock(31_000), "0:31");
  assert.equal(formatClock(null), "—");
});

test("Spotify player renders track, progress and safe disabled controls", () => {
  const state = parseSpotify({ ...playing, controls_enabled: false, title: "<script>Sample</script>" });
  if (state.state !== "ok") throw new Error("invalid fixture");
  const html = renderToStaticMarkup(createElement(SpotifyPlayer, { spotify: state, refresh: () => {} }));
  assert.match(html, /&lt;script&gt;Sample&lt;\/script&gt;/);
  assert.match(html, /0:31/);
  assert.match(html, /3:30/);
  assert.match(html, /Управление выключено/);
  assert.match(html, /disabled=""/);
  assert.doesNotMatch(html, /<script>/);
  const demo = renderToStaticMarkup(createElement(SpotifyPanel, { demo: true }));
  assert.match(demo, /Spotify отключён в демо-режиме/);
  assert.doesNotMatch(demo, /Следующий трек/);
});

test("commands use the fixed post path and acknowledge only a queued response", async () => {
  const seen: Array<{ url: string; method?: string; header: string | null }> = [];
  const stub: typeof fetch = async (url, options) => {
    seen.push({ url: String(url), method: options?.method, header: new Headers(options?.headers).get("X-ANE-Action") });
    return Response.json({ queued: true }, { status: 202 });
  };
  await sendSpotify("pause", stub);
  await sendSpotify({ volume: 35 }, stub);
  assert.deepEqual(seen, [
    { url: "/api/spotify/pause", method: "POST", header: "spotify" },
    { url: "/api/spotify/volume?value=35", method: "POST", header: "spotify" },
  ]);
  await assert.rejects(sendSpotify({ volume: 101 }, stub), /от 0 до 100/);
  await assert.rejects(sendSpotify("next", async () => Response.json({ queued: false }, { status: 202 })), /не подтвердил/);
  await assert.rejects(sendSpotify("next", async () => new Response(null, { status: 409 })), /недоступна/);
});

import { formatBytes, formatUptime, percentOf, positionAt, usageTone } from "../src/lib/live";
import { describeFetchError } from "../src/lib/useLive";
import { SpotifyPage } from "../src/pages/LivePanels";
import { Vitals } from "../src/components/Vitals";

const metricsOk = {
  state: "ok", checked_at_ms: 1, cpu_percent: 12.5, ram_total_bytes: 249_851_904, ram_used_bytes: 152_780_800,
  storage_total_bytes: 91_717_632, storage_available_bytes: 13_963_264, uptime_seconds: 12_828.1,
  temperature_c: 55, temperature_sensor: "soc_thermal",
};

test("temperature is accepted only as a plausible reading from a named sensor", () => {
  const ok = parseMetrics(metricsOk);
  assert.equal(ok.state === "ok" && ok.temperature_c, 55);
  for (const bad of [{ temperature_c: 400 }, { temperature_c: "55" }, { temperature_c: Number.NaN }]) {
    const m = parseMetrics({ ...metricsOk, ...bad });
    assert.equal(m.state === "ok" && m.temperature_c, null);
  }
  const hostile = parseMetrics({ ...metricsOk, temperature_sensor: "<img src=x>" });
  assert.equal(hostile.state === "ok" && hostile.temperature_sensor, null);
  // Missing in an older backend → null, not 0.
  const legacy = parseMetrics({ state: "ok", uptime_seconds: 5 });
  assert.equal(legacy.state === "ok" && legacy.temperature_c, null);
});

test("vitals show real readings, flag low storage and admit a missing sensor", () => {
  const full = parseMetrics(metricsOk);
  if (full.state !== "ok") throw new Error("fixture");
  const html = renderToStaticMarkup(createElement(Vitals, { metrics: full, info: null, note: null }));
  assert.match(html, />55<span class="vital__unit">°C/);
  assert.match(html, /датчик soc_thermal/);
  assert.match(html, /13,3<span class="vital__unit">МиБ/);
  // /data is ~85 % used on the real speaker: the card must warn.
  assert.match(html, /занято 85%/);
  assert.match(html, /vital glass vital--warn/);
  assert.equal((html.match(/<meter/g) ?? []).length, 1);

  const bare = parseMetrics({ ...metricsOk, cpu_percent: null, temperature_c: null, temperature_sensor: null });
  if (bare.state !== "ok") throw new Error("fixture");
  const noSensor = renderToStaticMarkup(createElement(Vitals, { metrics: bare, info: null, note: null }));
  assert.match(noSensor, /датчик не найден/);
  assert.match(noSensor, /нужен второй замер/);
  assert.doesNotMatch(noSensor, />0<span class="vital__unit">°C/);
  // No metrics at all (demo/offline): dashes, never zeros.
  const empty = renderToStaticMarkup(createElement(Vitals, { metrics: null, info: null, note: "демо" }));
  assert.equal((empty.match(/class="vital__value">—/g) ?? []).length, 4);
});

test("usage helpers and formatting", () => {
  assert.equal(usageTone(79.9), "ok");
  assert.equal(usageTone(80), "warn");
  assert.equal(usageTone(90), "bad");
  assert.equal(percentOf(null, 10), null);
  assert.equal(percentOf(5, 0), null);
  assert.equal(percentOf(15, 10), 100);
  assert.equal(formatBytes(1024 ** 3 * 1.5), "1,5 ГиБ");
  assert.equal(formatUptime(90_061), "1 д 1 ч 1 мин");
});

test("track position advances only while playing and never past the end", () => {
  const base = parseSpotify({ ...playing, checked_at_ms: 10_000, position_ms: 31_000 });
  if (base.state !== "ok") throw new Error("fixture");
  assert.equal(positionAt(base, 11_000, 15_000), 36_000);
  assert.equal(positionAt(base, 11_000, 10_000_000), 210_000);
  assert.equal(positionAt({ ...base, playback: "paused" }, 11_000, 60_000), 31_000);
  // A backend clock far from the browser's falls back to arrival time.
  assert.equal(positionAt({ ...base, checked_at_ms: 999_999_999 }, 11_000, 12_000), 32_000);
  assert.equal(positionAt({ ...base, position_ms: null }, 11_000, 12_000), null);
});

test("fetch errors become readable messages", () => {
  assert.match(describeFetchError(new DOMException("t", "TimeoutError")), /Истекло время/);
  assert.match(describeFetchError(new TypeError("Failed to fetch")), /Нет связи/);
  assert.equal(describeFetchError(new Error("Бэкенд ответил HTTP 500.")), "Бэкенд ответил HTTP 500.");
});

test("Spotify page in demo mode never renders controls", () => {
  const props = { demo: true, conn: { kind: "loading" }, status: null, setDemo() {}, refresh() {}, busy: false, go() {} } as const;
  const html = renderToStaticMarkup(createElement(SpotifyPage, props as never));
  assert.match(html, /демо-режиме/);
  assert.doesNotMatch(html, /<button/);
});

test("disabled-by-default controls explain how the owner enables them", () => {
  const state = parseSpotify({ ...playing, controls_enabled: false, can_control: false });
  if (state.state !== "ok") throw new Error("fixture");
  const html = renderToStaticMarkup(createElement(SpotifyPlayer, { spotify: state, refresh: () => {} }));
  const buttons = html.match(/<button[^>]*>/g) ?? [];
  assert.equal(buttons.length, 4);
  for (const button of buttons) assert.match(button, /disabled=""/);
  assert.match(html, /<input[^>]*disabled=""/);
});

test("a channel forgets its readings when its last active user leaves", async (t) => {
  const { subscribe, peekLive, isPolled } = await import("../src/lib/useLive");
  t.mock.method(globalThis, "fetch", async () => Response.json({ state: "ok", cpu_percent: 5, ram_total_bytes: 1, ram_used_bytes: 1 }));
  const passive = subscribe("metrics", () => {}, false);
  assert.equal(isPolled("metrics"), false, "a passive watcher never starts polling");
  const stop = subscribe("metrics", () => {});
  assert.equal(isPolled("metrics"), true);
  for (let i = 0; i < 20 && !peekLive("metrics").value; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(peekLive("metrics").value?.state, "ok");
  stop();
  assert.equal(isPolled("metrics"), false);
  assert.equal(peekLive("metrics").value, null, "the next visit starts from 'waiting', not from an old reading");
  passive();
});
