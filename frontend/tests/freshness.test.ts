import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Vitals, vitalsNote } from "../src/components/Vitals";
import { parseClock, type ClockData, type ClockOk } from "../src/lib/clock";
import { DEFAULT_DISPLAY } from "../src/lib/display";
import {
  EMPTY, freshness, freshnessLabel, maxAge, OFFLINE_AFTER_MS, onAnswer, onFailure, POLL, type LiveState,
} from "../src/lib/freshness";
import { parseMetrics, type Metrics } from "../src/lib/live";
import { DeviceActions, DeviceNow } from "../src/pages/ClockStudio";
import { DisplayReadout } from "../src/pages/Dashboard";

const T0 = 1_795_808_519_000;
const CLOCK = POLL.clock;

const REAL_CLOCK = {
  checked_at_ms: T0, state: "ok",
  display: {
    kind: "time", text: "0041", cells: ["0", "0", "4", "1"], segments: ["abcdef", "abcdef", "bcfg", "bc"],
    colon: true, minus: false, degree: false, brightness_raw: 15, brightness_max: 170,
  },
  controller: "quasar", light: 0.76, quasar: null, writes_enabled: true, session: null,
  restore_pending: false, restore_error: null, holds: [0, 60, 300, 900], capabilities: [],
};
const clockOk = (over: Record<string, unknown> = {}) => parseClock({ ...structuredClone(REAL_CLOCK), ...over }) as ClockOk;
const clockDown = parseClock({ state: "offline", message: "Колонка недоступна через существующее подключение ADB.", writes_enabled: true, capabilities: [] });
const metricsOk = parseMetrics({ state: "ok", checked_at_ms: T0, cpu_percent: 12, ram_used_bytes: 100 * 1024 ** 2, ram_total_bytes: 200 * 1024 ** 2 }) as Metrics;

function liveClock(at = T0): LiveState<ClockData> {
  return onAnswer(EMPTY as LiveState<ClockData>, clockOk(), at);
}

/* ---------- the model ---------- */

test("state transitions keep the last real reading and when it arrived", () => {
  let s = liveClock();
  assert.equal(s.okAt, T0);
  s = onFailure(s, "Нет связи с локальным бэкендом ANE.");
  assert.equal(s.lastOk?.state, "ok", "a backend failure keeps the cached reading");
  assert.equal(s.okAt, T0, "…and does not refresh its time");
  s = onAnswer(s, clockDown, T0 + 9000);
  assert.equal(s.value?.state, "offline");
  assert.equal(s.receivedAt, T0 + 9000);
  assert.equal(s.okAt, T0, "a device-side failure is not a new reading");
  assert.equal(s.error, null);
  s = onAnswer(s, clockOk(), T0 + 20_000);
  assert.equal(s.okAt, T0 + 20_000);
});

test("live, stale, offline and waiting are told apart", () => {
  assert.equal(freshness(EMPTY, T0, CLOCK).kind, "waiting");
  assert.equal(freshness(onFailure(EMPTY, "Нет связи."), T0, CLOCK).kind, "offline", "nothing cached and no backend");
  assert.equal(freshness(onAnswer(EMPTY as LiveState<ClockData>, clockDown, T0), T0, CLOCK).kind, "offline");

  const s = liveClock();
  assert.equal(freshness(s, T0 + 1000, CLOCK).kind, "live");
  assert.equal(freshness(s, T0 + maxAge(CLOCK), CLOCK).kind, "live");
  const late = freshness(s, T0 + maxAge(CLOCK) + 1, CLOCK);
  assert.equal(late.kind, "stale", "a reading not refreshed on schedule (hidden tab, hung poll) is stale");
  assert.match(late.reason!, /не обновлялись/);

  const failed = onFailure(s, "Истекло время ожидания ответа.");
  assert.equal(freshness(failed, T0 + 1000, CLOCK).kind, "stale", "the first failed refresh already marks it");
  assert.equal(freshness(failed, T0 + 1000, CLOCK).reason, "Истекло время ожидания ответа.");
  assert.equal(freshness(failed, T0 + OFFLINE_AFTER_MS + 1, CLOCK).kind, "offline");

  const gone = onAnswer(s, clockDown, T0 + 5000);
  const f = freshness(gone, T0 + 5000, CLOCK);
  assert.deepEqual([f.kind, f.okAt], ["offline", T0], "speaker gone: offline, with the cached reading's time");
  assert.match(f.reason!, /недоступна/);
  const thenBackendFails = freshness(onFailure(gone, "Нет связи с локальным бэкендом ANE."), T0 + 9000, CLOCK);
  assert.deepEqual([thenBackendFails.kind, thenBackendFails.reason], ["offline", "Нет связи с локальным бэкендом ANE."],
    "the most recent failure is the reason shown");
});

test("labels never present an old reading as current", () => {
  const now = T0 + 3 * 60_000;
  const stale = freshness(onFailure(liveClock(), "Нет связи."), now - 2 * 60_000 + 1, CLOCK);
  for (const f of [stale, { kind: "offline" as const, okAt: T0, reason: "x" }]) {
    const label = freshnessLabel(f, now);
    assert.doesNotMatch(label, /обновлено/);
    assert.match(label, /\d\d:\d\d:\d\d/, "the reading's time is shown");
    assert.match(label, /3 мин назад/);
  }
  assert.match(freshnessLabel({ kind: "live", okAt: T0, reason: null }, T0 + 1000), /^обновлено только что$/);
  assert.equal(freshnessLabel({ kind: "offline", okAt: null, reason: null }, T0), "нет связи");
});

/* ---------- Dashboard ---------- */

test("vitals mark every cached value and say when it was read", () => {
  const live = { ...freshness(onAnswer(EMPTY as LiveState<Metrics>, metricsOk, T0), T0 + 1000, POLL.metrics), now: T0 + 1000 };
  const fresh = renderToStaticMarkup(createElement(Vitals, { metrics: metricsOk, info: null, note: vitalsNote(live, "ok-note"), fresh: live }));
  assert.doesNotMatch(fresh, /устарело|stale-tag/);
  assert.match(fresh, /ok-note/);

  const failed = onFailure(onAnswer(EMPTY as LiveState<Metrics>, metricsOk, T0), "Нет связи с локальным бэкендом ANE.");
  const stale = { ...freshness(failed, T0 + 30_000, POLL.metrics), now: T0 + 30_000 };
  const html = renderToStaticMarkup(createElement(Vitals, { metrics: metricsOk, info: null, note: vitalsNote(stale, "ok-note"), fresh: stale }));
  assert.match(html, /vitals vitals--stale/);
  assert.equal((html.match(/class="stale-tag"/g) ?? []).length, 2, "CPU and RAM have values, both are tagged");
  assert.match(html, /Устарело\. Нет связи с локальным бэкендом ANE\. Показаны последние значения: данные \d\d:\d\d:\d\d, 30 с назад\./);
  assert.match(html, /data-freshness="stale"/);

  const offline = { kind: "offline" as const, okAt: T0, reason: "Колонка недоступна.", now: T0 + 120_000 };
  const off = renderToStaticMarkup(createElement(Vitals, { metrics: metricsOk, info: null, note: vitalsNote(offline, null), fresh: offline }));
  assert.match(off, /vitals--offline/);
  assert.match(off, /stale-tag--offline/);
  assert.match(off, /Нет связи\. Колонка недоступна\. Показаны последние значения: данные \d\d:\d\d:\d\d, 2 мин назад/);
});

test("dashboard display readout dates a cached reading instead of showing it as current", () => {
  const go = () => {};
  const device = clockOk();
  const live = renderToStaticMarkup(createElement(DisplayReadout, {
    go, device, wanted: true, fresh: { kind: "live", okAt: T0, reason: null },
  }));
  assert.match(live, /Дисплей колонки: 00:41 · яркость 9% · часы Quasar/);
  assert.match(live, /data-freshness="live"/);

  const stale = renderToStaticMarkup(createElement(DisplayReadout, {
    go, device, wanted: true, fresh: { kind: "stale", okAt: T0, reason: "Нет связи." },
  }));
  assert.match(stale, /hero__display--stale/);
  assert.match(stale, /Устарело · последнее чтение дисплея в \d\d:\d\d:\d\d: 00:41/);
  assert.doesNotMatch(stale, /Дисплей колонки:/);

  const offline = renderToStaticMarkup(createElement(DisplayReadout, {
    go, device, wanted: true, fresh: { kind: "offline", okAt: T0, reason: "Колонка недоступна." },
  }));
  assert.match(offline, /hero__display--offline/);
  assert.match(offline, /Нет связи с колонкой · последнее чтение/);
});

/* ---------- Clock Studio ---------- */

const studio = (state: LiveState<ClockData>, now: number) =>
  renderToStaticMarkup(createElement(DeviceNow, {
    state, fresh: { ...freshness(state, now, CLOCK), now }, live: true, demo: false, settings: DEFAULT_DISPLAY,
  }));

test("Clock Studio compares only a live reading with the request", () => {
  const live = studio(liveClock(), T0 + 1000);
  assert.match(live, /Совпадает с запрошенным/);
  assert.match(live, /прочитано только что/);
  assert.doesNotMatch(live, /station--stale|Устарело|устарело/);

  const stale = studio(onFailure(liveClock(), "Нет связи с локальным бэкендом ANE."), T0 + 8000);
  assert.doesNotMatch(stale, /Совпадает с запрошенным/, "an old reading never confirms a match");
  assert.match(stale, /Не проверено/);
  assert.match(stale, /Чтение устарело\. Нет связи с локальным бэкендом ANE\./);
  assert.match(stale, /devnow__age devnow__age--stale/);
  assert.match(stale, /station--stale/);
  assert.match(stale, /На дисплее в \d\d:\d\d:\d\d/);
  assert.doesNotMatch(stale, /Яркость сейчас/);

  const hidden = studio(liveClock(), T0 + maxAge(CLOCK) + 1000);
  assert.match(hidden, /Не проверено/, "an unrefreshed reading is stale even without an error");
});

test("Clock Studio keeps the last reading when the speaker goes offline, marked as such", () => {
  const html = studio(onAnswer(liveClock(), clockDown, T0 + 6000), T0 + 6000);
  assert.match(html, /Нет связи с колонкой\. Колонка недоступна/);
  assert.match(html, /devnow__notice--offline/);
  assert.match(html, /devnow__age--offline/);
  assert.match(html, /devnow__grid devnow__cached/);
  assert.match(html, /00:41/);
  const nothing = studio(onAnswer(EMPTY as LiveState<ClockData>, clockDown, T0), T0);
  assert.match(nothing, /devnow__error/);
  assert.doesNotMatch(nothing, /devnow__grid/);
});

test("restore state from the backend is parsed and offered for recovery", () => {
  const c = clockOk({ controller: "unknown", restore_pending: true, restore_error: "Колонка недоступна через существующее подключение ADB." });
  assert.equal(c.controller, "unknown");
  assert.equal(c.restorePending, true);
  assert.match(c.restoreError!, /недоступна/);
  assert.equal(clockOk({ controller: "evil" }).controller, "quasar");
  assert.equal(clockOk().restorePending, false);

  const text = { ...DEFAULT_DISPLAY, mode: "text" as const, text: "HI" };
  const render = (clock: ClockOk, current: boolean) => renderToStaticMarkup(createElement(DeviceActions, {
    clock, current, settings: text, refresh: () => {}, live: true,
  }));
  // The <button …> tag that wraps a given label.
  const button = (html: string, label: string) => {
    const at = html.indexOf(label);
    assert.ok(at > 0, `no "${label}" in ${html}`);
    return html.slice(html.lastIndexOf("<button", at), html.indexOf(">", html.lastIndexOf("<button", at)) + 1);
  };
  const html = render(c, true);
  assert.match(html, /Возврат штатных часов не подтверждён: Колонка недоступна/);
  assert.doesNotMatch(button(html, "Вернуть штатные часы"), /disabled/, "restore stays available while the snapshot is kept");

  const stale = render(clockOk({ restore_pending: true }), false);
  assert.match(stale, /Показ станет доступен после свежего чтения/);
  assert.match(button(stale, "Показать один раз"), /disabled=""/, "no write is started from a stale reading");
  assert.match(button(stale, "Временно, 5 мин"), /disabled=""/);
  assert.doesNotMatch(button(stale, "Вернуть штатные часы"), /disabled/);
  assert.match(button(render(clockOk(), true), "Вернуть штатные часы"), /disabled=""/, "nothing to restore without a snapshot");
});
