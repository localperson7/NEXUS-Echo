import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Station } from "../src/components/Station";
import {
  describePlan, deviceFace, describeDevice, dimQuery, parseClock, percentOfMax, planClock, rawFor, sendClock, showQuery, toPercent, validText,
  type ClockOk,
} from "../src/lib/clock";
import { DEFAULT_DISPLAY, parseDisplay } from "../src/lib/display";
import { NO_INDICATORS } from "../src/lib/indicators";
import { ClockCaps, compare } from "../src/pages/ClockStudio";

// Shape of GET /api/clock from the owner's speaker (00:41, brightness 15 of 170).
const REAL = {
  checked_at_ms: 1795808519607, state: "ok",
  display: {
    kind: "time", text: "0041", cells: ["0", "0", "4", "1"], segments: ["abcdef", "abcdef", "bcfg", "bc"],
    colon: true, minus: false, degree: false, brightness_raw: 15, brightness_max: 170,
  },
  controller: "quasar", light: 0.766666,
  quasar: { brightness: 0.058823529411764705, clock_enabled: true, is_clock_on: true, show_during_dnd: true },
  writes_enabled: false, session: null, max_brightness: 170, holds: [0, 60, 300, 900],
  capabilities: [
    { id: "read_display", title: "Чтение дисплея", status: "available", note: "…" },
    { id: "show_text", title: "Текст до 4 символов", status: "locked", note: "ANE_CLOCK_WRITES=1" },
    { id: "effects", title: "Эффекты", status: "unavailable", note: "нет API" },
    { id: "bogus", title: "x", status: "magic", note: "" },
  ],
};

const ok = () => parseClock(structuredClone(REAL)) as ClockOk;

test("real /api/clock reading is parsed and described", () => {
  const c = ok();
  assert.equal(c.state, "ok");
  assert.equal(describeDevice(c.display), "00:41");
  assert.equal(percentOfMax(c.display), 9);
  assert.equal(c.controller, "quasar");
  assert.equal(c.writesEnabled, false);
  assert.equal(c.quasar?.isClockOn, true);
  assert.deepEqual(c.capabilities.map((x) => x.status), ["available", "locked", "unavailable"]); // unknown status dropped
  const face = deviceFace(c);
  assert.deepEqual(face.segments, ["abcdef", "abcdef", "bcfg", "bc"]);
  assert.ok(Math.abs(face.brightness - 15 / 170) < 1e-9);
});

test("odd or failed payloads never become a confirmed display", () => {
  const bad = structuredClone(REAL) as Record<string, unknown>;
  (bad.display as Record<string, unknown>).segments = ["abc", "rm -rf", "", ""];
  assert.deepEqual((parseClock(bad) as ClockOk).display.segments, ["abc", "", "", ""]);
  assert.throws(() => parseClock({ ...REAL, display: { ...REAL.display, segments: ["a"] } }));
  const down = parseClock({ state: "offline", message: "Колонка недоступна.", writes_enabled: true, capabilities: [] });
  assert.equal(down.state, "offline");
  assert.throws(() => parseClock({ state: "hacked" }));
  assert.throws(() => parseClock([]));
});

test("show requests are validated before they leave the browser", () => {
  const none = NO_INDICATORS;
  assert.equal(showQuery({ text: "hi", indicators: none, percent: 40, hold: 0 }),
    "text=HI&plus1=0&plus2=0&minus=0&degree=0&brightness=40&hold=0");
  assert.equal(showQuery({ text: "1 2", indicators: { ...none, upper: true, lower: true }, percent: 1, hold: 900 }),
    "text=1%202&plus1=1&plus2=1&minus=0&degree=0&brightness=1&hold=900");
  for (const r of [
    { text: "HELLO", percent: 40, hold: 0 }, { text: "Ж", percent: 40, hold: 0 }, { text: "a;b", percent: 40, hold: 0 },
    { text: "HI", percent: 0, hold: 0 }, { text: "HI", percent: 101, hold: 0 }, { text: "HI", percent: 4.5, hold: 0 },
    { text: "HI", percent: 40, hold: 30 },
  ]) {
    assert.throws(() => showQuery({ indicators: NO_INDICATORS, ...r }), JSON.stringify(r));
  }
  assert.ok(validText("A-_1") && !validText("A:B"));
  assert.equal(toPercent(0), 1);
  assert.equal(toPercent(0.8), 80);
  assert.equal(rawFor(25), 43); // same rounding as clock.rs
  assert.equal(rawFor(1), 2);
  assert.equal(rawFor(100), 170);
});

function fakeFetch(status: number, body: unknown, seen: { url?: string; init?: RequestInit }) {
  return (async (url: string, init?: RequestInit) => {
    seen.url = url;
    seen.init = init;
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

test("a write is reported as applied only when the speaker confirmed it", async () => {
  const seen: { url?: string; init?: RequestInit } = {};
  const yes = await sendClock({ show: { text: "HI", indicators: NO_INDICATORS, percent: 25, hold: 60 } },
    fakeFetch(200, { confirmed: true, text: "  HI", brightness_raw: 43 }, seen));
  assert.deepEqual(yes, { confirmed: true, written: true, text: "  HI", brightnessRaw: 43, indicators: null });
  assert.equal(seen.url, "/api/clock/show?text=HI&plus1=0&plus2=0&minus=0&degree=0&brightness=25&hold=60");
  assert.equal(seen.init?.method, "POST");
  assert.deepEqual(seen.init?.headers, { "X-ANE-Action": "clock" });
  const no = await sendClock("restore", fakeFetch(200, { confirmed: false, text: "0041", brightness_raw: 15 }, seen));
  assert.equal(no.confirmed, false);
  assert.equal(seen.url, "/api/clock/restore");
  await assert.rejects(sendClock("restore", fakeFetch(200, { text: "0041" }, seen)), /не сообщил/);
  await assert.rejects(sendClock("restore", fakeFetch(403, { message: "Запись на дисплей выключена владельцем (ANE_CLOCK_WRITES)." }, seen)), /ANE_CLOCK_WRITES/);
  await assert.rejects(sendClock("restore", fakeFetch(409, { message: "Другая операция с дисплеем ещё выполняется." }, seen)), /Другая операция/);
  const offline = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
  await assert.rejects(sendClock("restore", offline), /Нет связи/);
});

test("requested vs confirmed: time mode matches Quasar's clock, text needs ANE's frame and brightness", () => {
  const c = ok();
  assert.equal(compare(DEFAULT_DISPLAY, c).match, true);
  // Temporary brightness adjustment (dim) in time mode: controller is ANE, session.mode is dim, display.kind is time.
  const dimmed: ClockOk = {
    ...c,
    controller: "ane",
    session: { text: "время", mode: "dim", holdUntil: 1_800_000_000_000, yielding: false },
    display: { ...c.display, kind: "time", brightnessRaw: rawFor(10) },
  };
  assert.equal(compare({ ...DEFAULT_DISPLAY, mode: "time", brightness: 0.1 }, dimmed).match, true);
  assert.match(compare({ ...DEFAULT_DISPLAY, mode: "time", brightness: 0.1 }, dimmed).why, /штатное время Quasar с выбранной яркостью/);
  assert.equal(compare({ ...DEFAULT_DISPLAY, mode: "time", brightness: 0.5 }, dimmed).match, false);
  assert.match(compare({ ...DEFAULT_DISPLAY, mode: "time", brightness: 0.5 }, dimmed).why, /Время совпадает, яркость другая/);
  // A text session that happens to look like 4 digits with colon in text mode does not count as Quasar time in time mode.
  const fakeTimeText: ClockOk = {
    ...dimmed,
    session: { text: "0041", mode: "text", holdUntil: null, yielding: false },
  };
  assert.equal(compare({ ...DEFAULT_DISPLAY, mode: "time", brightness: 0.1 }, fakeTimeText).match, false);

  const wantText = parseDisplay({ mode: "text", text: "HI", brightness: 0.25 });
  assert.equal(compare(wantText, c).match, false);
  const shown: ClockOk = {
    ...c, controller: "ane",
    display: { ...c.display, kind: "text", text: "  HI", segments: ["", "", "bcefg", "ef"], colon: false, plus1: false, plus2: false, brightnessRaw: 43 },
  };
  assert.equal(compare(wantText, shown).match, true);
  assert.equal(compare({ ...wantText, brightness: 0.5 }, shown).match, false);
  assert.equal(compare(DEFAULT_DISPLAY, shown).match, false);
});

test("station draws the segments read from the speaker, including service symbols", () => {
  const face = { ...deviceFace(ok()), minus: true, degree: true };
  const html = renderToStaticMarkup(createElement(Station, { mood: "online", device: face }));
  assert.match(html, /на дисплее 00:41 \(прочитано с колонки\)/);
  assert.equal((html.match(/class="st-seg st-seg--on"/g) ?? []).length, 6 + 6 + 4 + 2);
  assert.match(html, /st-extra--ring/);
  assert.doesNotMatch(html, /style=/);
});

test("hardware facts: light sensor and driver curve are read only and unknown when missing or odd", () => {
  assert.equal(ok().lightSensorEnabled, null, "older backend: unknown, not off");
  assert.equal(ok().brightnessCurve, null);
  const c = parseClock({ ...structuredClone(REAL), hardware: { light_sensor_enabled: true, brightness_curve: [[1, 1], [60, 50], [255, 130]] } }) as ClockOk;
  assert.equal(c.lightSensorEnabled, true);
  assert.deepEqual(c.brightnessCurve, [[1, 1], [60, 50], [255, 130]]);
  const odd = parseClock({ ...structuredClone(REAL), hardware: { light_sensor_enabled: "yes", brightness_curve: [[1, -1]] } }) as ClockOk;
  assert.equal(odd.lightSensorEnabled, null);
  assert.equal(odd.brightnessCurve, null);
});

test("dry run is a plain GET without the write header and only trusts an explicit no-write answer", async () => {
  const seen: { url?: string; init?: RequestInit } = {};
  const req = { text: "HI", indicators: NO_INDICATORS, percent: 10, hold: 0 };
  const plan = await planClock(req, fakeFetch(200, {
    dry_run: true, sent_to_device: false, writes_enabled: false, text: "  HI", brightness_raw: 17, brightness_max: 170, lit: 5,
  }, seen));
  assert.equal(seen.url, "/api/clock/plan?text=HI&plus1=0&plus2=0&minus=0&degree=0&brightness=10&hold=0");
  assert.equal(seen.init?.method, "GET");
  assert.equal((seen.init?.headers as Record<string, string> | undefined)?.["X-ANE-Action"], undefined, "a plan never carries the write header");
  assert.deepEqual(plan, { text: "  HI", brightnessRaw: 17, brightnessMax: 170, lit: 5, writesEnabled: false });
  assert.match(describePlan(plan), /«HI».*5 из 32.*17 из 170.*ничего не отправлено/);
  await assert.rejects(planClock(req, fakeFetch(200, { dry_run: true, text: "  HI" }, seen)), /не подтвердил/);
  await assert.rejects(planClock(req, fakeFetch(400, { message: "Недопустимый текст, яркость или время удержания." }, seen)), /Недопустимый/);
  await assert.rejects(planClock({ ...req, text: "WWW" }, fakeFetch(200, {}, seen)), /символы/, "validated before leaving the browser");
});

test("time brightness: bounded request, its own route, and the session reports dim and yielding", async () => {
  assert.equal(dimQuery({ percent: 30, hold: 300 }), "brightness=30&hold=300");
  assert.throws(() => dimQuery({ percent: 30, hold: 0 }), /1, 5 или 15/, "never unbounded");
  assert.throws(() => dimQuery({ percent: 0, hold: 60 }), /от 1 до 100/);
  assert.throws(() => dimQuery({ percent: 30, hold: 3600 }));
  const seen: { url?: string; init?: RequestInit } = {};
  const r = await sendClock({ dim: { percent: 30, hold: 60 } }, fakeFetch(200, { confirmed: true, text: "0041", brightness_raw: 51 }, seen));
  assert.equal(seen.url, "/api/clock/dim?brightness=30&hold=60");
  assert.equal(seen.init?.method, "POST");
  assert.equal(r.brightnessRaw, 51);
  await assert.rejects(sendClock({ dim: { percent: 30, hold: 60 } }, fakeFetch(409, { message: "На дисплее сейчас не время (возможно, анимация Алисы)." }, seen)), /не время/);

  const c = parseClock({ ...structuredClone(REAL), session: { text: "время", mode: "dim", hold_until_ms: 5, yielding: true } }) as ClockOk;
  assert.deepEqual(c.session, { text: "время", holdUntil: 5, mode: "dim", yielding: true });
  const old = parseClock({ ...structuredClone(REAL), session: { text: "HI", hold_until_ms: null } }) as ClockOk;
  assert.deepEqual(old.session, { text: "HI", holdUntil: null, mode: "text", yielding: false }, "older backend");
});

test("verified mark: from the API field only, shown even while locked, never confused with availability", () => {
  const LOCK = "Включается владельцем: ANE_CLOCK_WRITES=1 в ane.local.conf, панель только на localhost.";
  const c = parseClock({ ...structuredClone(REAL), capabilities: [
    { id: "dim_time", title: "Яркость штатного времени (временно)", status: "locked", note: LOCK, verified: true },
    { id: "hold", title: "Удержание до 15 минут", status: "locked", note: LOCK, verified: false },
    { id: "auto_brightness", title: "Автояркость часов", status: "unavailable", note: "нет API", verified: false },
    { id: "read_display", title: "Чтение дисплея", status: "available", note: "32 сегмента", verified: true },
    { id: "indicators", title: "Индикаторы", status: "locked", note: LOCK },
    { id: "spoof", title: "Поддельная отметка", status: "available", note: "", verified: "yes" },
  ] }) as ClockOk;
  assert.deepEqual(c.capabilities.map((x) => [x.id, x.verified]),
    [["dim_time", true], ["hold", false], ["auto_brightness", false], ["read_display", true], ["indicators", false], ["spoof", false]],
    "only a literal true counts; a missing field is unverified");

  const html = renderToStaticMarkup(createElement(ClockCaps, { caps: c.capabilities }));
  const item = (id: string) => {
    const title = c.capabilities.find((x) => x.id === id)!.title;
    const at = html.indexOf(title);
    return html.slice(at, html.indexOf("</li>", at));
  };
  assert.equal((html.match(/Проверено на колонке/g) ?? []).length, 2);
  assert.match(item("dim_time"), /Проверено на колонке/);
  assert.match(item("dim_time"), /Заблокировано/, "verified and locked at the same time: two separate marks");
  assert.match(item("dim_time"), /ANE_CLOCK_WRITES=1/, "the lock note stays");
  assert.match(item("dim_time"), /проверены изменение яркости \(5 %\) и ручной возврат.*Автовозврат по таймеру, смена минуты и анимации Алисы не проверены/);
  for (const id of ["hold", "auto_brightness", "indicators", "spoof"]) {
    assert.doesNotMatch(item(id), /Проверено на колонке|ручной возврат/, id);
  }
  assert.match(item("read_display"), /Проверено на колонке/);
  assert.doesNotMatch(item("read_display"), /ручной возврат/, "the dim_time scope belongs to dim_time only");
  assert.doesNotMatch(html, /style=/, "CSP: no inline styles");
});
