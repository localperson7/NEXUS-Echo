import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EMPTY, freshness, maxAge, onAnswer, onFailure, POLL, type LiveState } from "../src/lib/freshness";
import {
  compareRing, DISCOVERED_CAPS, expectedRing, hexToRgb, ledLook, parseRgb, POSITIONS, rgbQuery, ringGradient, scaleRaw,
  describeRgbPlan, planRgb, sendRgb, toHex, VERIFIED_RING, type RgbData, type RgbOk,
} from "../src/lib/rgb";
import { CapabilityMatrix, RingActions, RingNow, ringPlanTarget, RingTop } from "../src/pages/RgbStudio";

const T0 = 1_795_860_079_000;

// GET /api/rgb as read from the owner's speaker in ANE-06 (idle ring, writes off), capabilities trimmed.
const REAL = {
  checked_at_ms: T0, state: "ok",
  ring: { kind: "off", leds: Array(6).fill("#000000"), brightness_raw: 0, brightness_max: 255 },
  controller: "idle", triggers_free: true, stock_patterns: 31, writes_enabled: false,
  restore_pending: false, restore_error: null, positions: 6, max_brightness: 255,
  capabilities: [
    { id: "read_state", title: "Чтение состояния кольца", support: "confirmed", status: "available", note: "sysfs" },
    { id: "static_color", title: "Статичный цвет", support: "potential", status: "locked", note: "ANE_RGB_WRITES=1" },
    { id: "music_reactive", title: "Под музыку", support: "unsupported", status: "unavailable", note: "нет API" },
    { id: "custom_effects", title: "led_util", support: "unknown", status: "unavailable", note: "не проверено" },
    { id: "bogus", title: "x", support: "works-great", status: "available", note: "" },
  ],
};
const ok = (over: Record<string, unknown> = {}) => parseRgb({ ...structuredClone(REAL), ...over }) as RgbOk;
const RED6 = Array.from({ length: POSITIONS }, () => hexToRgb("#ff0000"));

test("the real /api/rgb reading is parsed; unknown support levels are dropped, never upgraded", () => {
  const c = ok();
  assert.equal(c.ring.kind, "off");
  assert.equal(c.ring.leds.length, 6);
  assert.equal(c.controller, "idle");
  assert.equal(c.stockPatterns, 31);
  assert.deepEqual(c.capabilities.map((x) => x.support), ["confirmed", "potential", "unsupported", "unknown"]);
  assert.equal(ok({ controller: "root" }).controller, "unknown");
  assert.throws(() => parseRgb({ ...REAL, ring: { ...REAL.ring, leds: ["#000000"] } }));
  assert.throws(() => parseRgb({ ...REAL, ring: { ...REAL.ring, leds: Array(6).fill("red") } }));
  assert.throws(() => parseRgb({ state: "pwned" }));
  const down = parseRgb({ state: "offline", message: "Колонка недоступна.", writes_enabled: false, capabilities: [] });
  assert.equal(down.state, "offline");
});

test("requests are validated before they leave the browser and match the backend's scaling", () => {
  assert.equal(rgbQuery({ colors: RED6, percent: 40 }), "color=ff0000&brightness=40");
  const mixed = ringGradient(hexToRgb("#ff0000"), hexToRgb("#0000ff"));
  assert.match(rgbQuery({ colors: mixed, percent: 1 }), /^leds=ff0000,(?:[0-9a-f]{6},){4}[0-9a-f]{6}&brightness=1$/);
  for (const bad of [
    { colors: RED6.slice(0, 5), percent: 40 }, { colors: RED6, percent: 0 }, { colors: RED6, percent: 101 },
    { colors: RED6, percent: 4.5 }, { colors: [...RED6.slice(1), { r: 256, g: 0, b: 0 }], percent: 40 },
  ]) {
    assert.throws(() => rgbQuery(bad), JSON.stringify(bad));
  }
  // Same rounding as Ring::from_colors in rgb.rs: [255,128,1] at 10 % → [26,13,1].
  assert.deepEqual([255, 128, 1].map((v) => scaleRaw(v, 10)), [26, 13, 1]);
  assert.equal(scaleRaw(0, 100), 0);
  assert.equal(toHex(expectedRing({ colors: RED6, percent: 20 })[5]!), "#330000");
});

test("the ring gradient is seamless and the drawing keeps hue at low brightness", () => {
  const g = ringGradient(hexToRgb("#ff0000"), hexToRgb("#0000ff"));
  assert.equal(g.length, 6);
  assert.deepEqual(g[0], { r: 255, g: 0, b: 0 });
  assert.deepEqual(g[3], { r: 0, g: 0, b: 255 }, "the second colour sits opposite position 1");
  assert.deepEqual(g[1], g[5], "symmetric, so the ring closes without a seam");
  const dim = ledLook({ r: 26, g: 0, b: 0 });
  assert.equal(dim.color, "rgb(255, 0, 0)");
  assert.ok(dim.alpha > 0.3 && dim.alpha < 0.4);
  assert.equal(ledLook({ r: 0, g: 0, b: 0 }).alpha, 0);
});

test("requested vs confirmed compares all six PWM positions", () => {
  const req = { colors: RED6, percent: 20 };
  assert.equal(compareRing(req, ok()).match, false);
  const shown = ok({ controller: "ane", ring: { kind: "solid", leds: Array(6).fill("#330000"), brightness_raw: 51, brightness_max: 255 } });
  assert.equal(compareRing(req, shown).match, true);
  const one = ok({ ring: { kind: "mixed", leds: ["#330000", "#330000", "#330000", "#330000", "#330000", "#000000"], brightness_raw: 51, brightness_max: 255 } });
  assert.match(compareRing(req, one).why, /1 из 6/);
  assert.match(compareRing(req, ok({ controller: "quasar", ring: { ...REAL.ring, kind: "solid", leds: Array(6).fill("#6b0fff") } })).why, /Quasar/);
});

function fakeFetch(status: number, body: unknown, seen: { url?: string; init?: RequestInit }) {
  return (async (url: string, init?: RequestInit) => {
    seen.url = url;
    seen.init = init;
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

test("a ring write is reported as applied only when the speaker confirmed it (simulated)", async () => {
  const seen: { url?: string; init?: RequestInit } = {};
  const yes = await sendRgb({ show: { colors: RED6, percent: 20 } },
    fakeFetch(200, { confirmed: true, written: true, leds: Array(6).fill("#330000") }, seen));
  assert.equal(yes.confirmed, true);
  assert.equal(seen.url, "/api/rgb/show?color=ff0000&brightness=20");
  assert.equal(seen.init?.method, "POST");
  assert.deepEqual(seen.init?.headers, { "X-ANE-Action": "rgb" });
  const quasar = await sendRgb("restore", fakeFetch(200, { confirmed: true, written: false, leds: Array(6).fill("#6b0fff") }, seen));
  assert.equal(quasar.written, false);
  assert.equal(seen.url, "/api/rgb/restore");
  await assert.rejects(sendRgb("restore", fakeFetch(200, { written: true }, seen)), /не сообщил/);
  await assert.rejects(sendRgb("restore", fakeFetch(403, { message: "Запись на подсветку выключена владельцем (ANE_RGB_WRITES)." }, seen)), /ANE_RGB_WRITES/);
  await assert.rejects(sendRgb({ show: { colors: RED6, percent: 20 } }, fakeFetch(409, { message: "Сейчас кольцом управляет Quasar" }, seen)), /Quasar/);
  const offline = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
  await assert.rejects(sendRgb("restore", offline), /Нет связи/);
});

/* ---------- rendering ---------- */

const live = (at = T0, over: Record<string, unknown> = {}): LiveState<RgbData> => onAnswer(EMPTY as LiveState<RgbData>, ok(over), at);
const W = { writes_enabled: true };
const ringNow = (state: LiveState<RgbData>, now: number, request = { colors: RED6, percent: 20 } as const) =>
  renderToStaticMarkup(createElement(RingNow, {
    state, fresh: { ...freshness(state, now, POLL.rgb), now }, live: true, demo: false, request: { ...request, colors: [...request.colors] },
  }));

test("Ring now: a live reading is compared, a stale one is dated and never compared", () => {
  const fresh = ringNow(live(), T0 + 1000);
  assert.match(fresh, /кольцо погашено/);
  assert.match(fresh, /Не отправлялось/, "writes off: the request was never sent");
  assert.doesNotMatch(fresh, /Отличается|Совпадает/);
  const openLive = onAnswer(EMPTY as LiveState<RgbData>, ok({ writes_enabled: true }), T0);
  assert.match(ringNow(openLive, T0 + 1000), /Отличается от запрошенного/);
  assert.match(fresh, /прочитано только что/);
  assert.match(fresh, /никто: Quasar держит кольцо погашенным/);
  assert.doesNotMatch(fresh, /ringtop--dim/);

  const stale = ringNow(onFailure(live(T0, W), "Нет связи с локальным бэкендом ANE."), T0 + 8000);
  assert.match(stale, /Не проверено/);
  assert.doesNotMatch(stale, /Совпадает|Отличается/);
  assert.match(stale, /ringtop--dim/);
  assert.match(stale, /Чтение устарело\. Нет связи с локальным бэкендом ANE\./);
  assert.match(stale, /На кольце в \d\d:\d\d:\d\d/);
  assert.match(ringNow(live(T0, W), T0 + maxAge(POLL.rgb) + 1), /Не проверено/);

  const offline = ringNow(onAnswer(live(), parseRgb({ state: "offline", message: "Колонка недоступна.", writes_enabled: false, capabilities: [] }), T0 + 5000), T0 + 5000);
  assert.match(offline, /devnow__notice--offline/);
  assert.match(offline, /кольцо погашено/, "the last reading stays, marked");

  // Scoped preset_only mode (RGB_PRESET=1): editor preview colours are not flagged as a false mismatch while idle.
  const presetIdle = onAnswer(EMPTY as LiveState<RgbData>, ok({ writes_enabled: true, preset_only: true, durations: [10] }), T0);
  const presetIdleHtml = ringNow(presetIdle, T0 + 1000);
  assert.match(presetIdleHtml, /Не отправлялось/);
  assert.doesNotMatch(presetIdleHtml, /Отличается от запрошенного|cmp--diff/);
  assert.match(presetIdleHtml, /разрешён только проверенный синий кадр #2f54ff/);
  // When the verified blue preset is actively lit on the speaker (controller === "ane"), RingNow confirms the match.
  const presetLit = onAnswer(EMPTY as LiveState<RgbData>, ok({
    writes_enabled: true,
    preset_only: true,
    controller: "ane",
    ring: { kind: "solid", leds: Array(6).fill("#05081a"), brightness_raw: 26, brightness_max: 255 },
  }), T0);
  const presetLitHtml = ringNow(presetLit, T0 + 1000);
  assert.match(presetLitHtml, /Совпадает с запрошенным/);
  assert.match(presetLitHtml, /подтвердила все шесть позиций/);
});

test("ring drawing: interactive positions are buttons, the device ring is an image", () => {
  const colors = ringGradient(hexToRgb("#ff0000"), hexToRgb("#0000ff"));
  const html = renderToStaticMarkup(createElement(RingTop, { colors, label: "Кольцо", selected: 2, onSelect: () => {} }));
  assert.equal((html.match(/role="button"/g) ?? []).length, 6);
  assert.match(html, /aria-pressed="true" aria-label="Позиция 3: #[0-9a-f]{6}"/);
  assert.equal((html.match(/aria-label="Позиция \d: #[0-9a-f]{6}"/g) ?? []).length, 6, "labels are real hex colours");
  assert.equal((html.match(/tabindex="0"/g) ?? []).length, 1, "one tab stop, arrows move between positions");
  assert.doesNotMatch(html, /style=/, "CSP: no inline styles");
  const img = renderToStaticMarkup(createElement(RingTop, { colors: Array(6).fill({ r: 0, g: 0, b: 0 }), label: "Колонка" }));
  assert.match(img, /role="img"/);
  assert.doesNotMatch(img, /role="button"|class="rt-led"/, "a dark ring draws no lit LEDs");
});

test("capability matrix: only what ANE proved is confirmed; nothing unknown is advertised as working", () => {
  const html = renderToStaticMarkup(createElement(CapabilityMatrix, { caps: DISCOVERED_CAPS, fromDevice: false }));
  assert.equal((html.match(/>Проверено на колонке</g) ?? []).length, 4);
  assert.deepEqual(DISCOVERED_CAPS.filter((c) => c.support === "confirmed").map((c) => c.id), ["read_state", "blue_preset", "static_color", "restore"]);
  assert.match(html, /Не поддерживается/);
  assert.match(html, /Неизвестно/);
  assert.doesNotMatch(html, />Доступно</, "offline matrix offers nothing");
  assert.equal(DISCOVERED_CAPS.find((c) => c.id === "music_reactive")?.support, "unsupported");
  assert.equal(DISCOVERED_CAPS.find((c) => c.id === "animations")?.support, "potential");
});

test("actions: locked by default; effects and stale readings never write; restore offered while a snapshot is kept", () => {
  const render = (rgb: RgbData | null, current: boolean, request: { colors: typeof RED6; percent: number } | null) =>
    renderToStaticMarkup(createElement(RingActions, { rgb, current, request, live: true, refresh: () => {} }));
  const button = (html: string, label: string) => {
    const at = html.lastIndexOf(label); // the button label comes after any help text quoting it
    assert.ok(at > 0, `no "${label}" in ${html}`);
    const start = html.lastIndexOf("<button", at);
    return html.slice(start, html.indexOf(">", start) + 1);
  };
  const locked = render(ok(), true, { colors: RED6, percent: 20 });
  assert.match(locked, /RGB_PRESET=1/);
  assert.match(button(locked, "Синий #2f54ff"), /disabled/);

  const open = ok({ writes_enabled: true });
  assert.doesNotMatch(button(render(open, true, { colors: RED6, percent: 20 }), "Зажечь на колонке"), /disabled/);
  assert.match(button(render(open, false, { colors: RED6, percent: 20 }), "Зажечь на колонке"), /disabled/, "stale reading");
  const effect = render(open, true, null);
  assert.match(effect, /Эффекты — только предпросмотр/);
  assert.match(button(effect, "Зажечь на колонке"), /disabled/);
  const quasar = ok({ writes_enabled: true, controller: "quasar", ring: { ...REAL.ring, kind: "solid", leds: Array(6).fill("#6b0fff") } });
  assert.match(button(render(quasar, true, { colors: RED6, percent: 20 }), "Зажечь на колонке"), /disabled/, "never over Quasar");
  assert.match(button(render(open, true, null), "Вернуть подсветку"), /disabled/, "nothing to restore");
  const pending = render(ok({ writes_enabled: true, restore_pending: true, restore_error: "Колонка недоступна." }), false, null);
  assert.doesNotMatch(button(pending, "Вернуть подсветку"), /disabled/);
  assert.match(pending, /Возврат не подтверждён: Колонка недоступна/);
  assert.match(render(null, true, null), /Заблокировано/, "no reading yet: locked");

  const scoped = ok({ writes_enabled: true, preset_only: true, durations: [10] });
  const blue = render(scoped, true, { colors: RED6, percent: 20 });
  assert.match(blue, /Проверено на колонке.*Доступно/);
  assert.doesNotMatch(button(blue, "Зажечь синий на 10 с"), /disabled/);
  assert.doesNotMatch(blue, /Сколько держать цвет|Зажечь на колонке/);
  assert.match(blue, /Проверить без записи/);
  assert.equal(rgbQuery(VERIFIED_RING), "color=2f54ff&brightness=10&duration=10");
  // In presetOnly mode, dry-run checks the selected editor frame (request), never the fixed blue preset.
  const editorReq = { colors: RED6, percent: 20 };
  const target = ringPlanTarget(editorReq, true, 300);
  assert.deepEqual(target, editorReq);
  assert.equal(rgbQuery(target!), "color=ff0000&brightness=20");
  assert.equal(ringPlanTarget(null, true, 300), null, "effects have no dry-run plan even in presetOnly mode");
  const scopedEffect = render(scoped, true, null);
  assert.doesNotMatch(scopedEffect, /Проверить без записи/);
  assert.match(scopedEffect, /Эффекты — только предпросмотр/);
  assert.match(button(render({ ...scoped, restorePending: true }, true, null), "Зажечь синий на 10 с"), /disabled/);
});

test("ring dry run is a GET without the write header and states nothing was sent", async () => {
  const seen: { url?: string; init?: RequestInit } = {};
  const plan = await planRgb({ colors: RED6, percent: 10 }, fakeFetch(200, {
    dry_run: true, sent_to_device: false, writes_enabled: false, leds: Array(6).fill("#1a0000"), brightness_raw: 26, brightness_max: 255,
  }, seen));
  assert.equal(seen.url, "/api/rgb/plan?color=ff0000&brightness=10");
  assert.equal(seen.init?.method, "GET");
  assert.equal((seen.init?.headers as Record<string, string> | undefined)?.["X-ANE-Action"], undefined);
  assert.equal(plan.brightnessRaw, 26);
  assert.match(describeRgbPlan(plan), /все 6 позиций #1a0000.*26 из 255.*ничего не отправлено/);
  await assert.rejects(planRgb({ colors: RED6, percent: 10 }, fakeFetch(200, { dry_run: true, leds: [] }, seen)), /не подтвердил/);
  await assert.rejects(planRgb({ colors: RED6, percent: 0 }, fakeFetch(200, {}, seen)), /от 1 до 100/);
});

test("locked ring actions still offer the dry run, effects do not", () => {
  const html = (request: { colors: typeof RED6; percent: number } | null) =>
    renderToStaticMarkup(createElement(RingActions, { rgb: ok(), current: true, request, live: true, refresh: () => {} }));
  assert.match(html({ colors: RED6, percent: 20 }), /Проверить без записи/);
  assert.doesNotMatch(html(null), /Проверить без записи/);
});

test("ring colours are bounded: duration travels with the request and the expiry is shown", () => {
  assert.equal(rgbQuery({ colors: RED6, percent: 20, duration: 60 }), "color=ff0000&brightness=20&duration=60");
  assert.equal(rgbQuery({ colors: RED6, percent: 20 }), "color=ff0000&brightness=20", "backend default (5 min)");
  assert.throws(() => rgbQuery({ colors: RED6, percent: 20, duration: 86400 }), /1, 5 или 15/);
  const held = ok({ writes_enabled: true, restore_pending: true, expires_at_ms: 1_800_000_000_000, durations: [60, 300, 900, 7200] });
  assert.equal(held.expiresAt, 1_800_000_000_000);
  assert.deepEqual(held.durations, [60, 300, 900], "only bounded durations are offered");
  assert.equal(ok().expiresAt, null);
  const html = renderToStaticMarkup(createElement(RingActions, { rgb: held, current: true, request: { colors: RED6, percent: 20 }, live: true, refresh: () => {} }));
  assert.match(html, /Зажечь на колонке, 5 мин/);
  assert.match(html, /Сколько держать цвет/);
  assert.match(html, /эквалайзер Spotiya/);
});
