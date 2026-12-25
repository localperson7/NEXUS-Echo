import assert from "node:assert/strict";
import { test } from "node:test";

// A fake localStorage and window events, installed before the display store first reads them.
const store = new Map<string, string>();
const events = new EventTarget();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
  addEventListener: events.addEventListener.bind(events),
  removeEventListener: events.removeEventListener.bind(events),
});

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { Station } = await import("../src/components/Station");
const { describeDevice, deviceFace, parseClock, sendClock, showQuery } = await import("../src/lib/clock");
const { dateFrame, MODES, tempFrame, timerFrame, timerLeft } = await import("../src/lib/clockModes");
const { DEFAULT_DISPLAY, describePreview, displayFrame, getDisplay, modeFrame, parseDisplay, setDisplay, setPreviewIndicator, subscribeDisplay } =
  await import("../src/lib/display");
const { describeIndicators, fromLeds, INDICATORS, NO_INDICATORS, toLeds } = await import("../src/lib/indicators");
const { compare, DeviceActions, IndicatorChecks, ModeFields, SegmentDisplay } = await import("../src/pages/ClockStudio");
type Indicators = import("../src/lib/indicators").Indicators;
type DisplaySettings = import("../src/lib/display").DisplaySettings;
type ClockOk = import("../src/lib/clock").ClockOk;

const AT = new Date(2026, 10, 28, 15, 7, 4);
const ALL: Indicators[] = Array.from({ length: 16 }, (_, n) => ({
  upper: !!(n & 1), lower: !!(n & 2), minus: !!(n & 4), degree: !!(n & 8),
}));
const text = (indicators: Indicators, t = "21"): DisplaySettings => ({ ...DEFAULT_DISPLAY, mode: "text", text: t, indicators });

/** The LEDs a rendering draws lit, by sysfs name (data-led), sorted. */
function litLeds(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<(?:circle|rect)[^>]*>/g)) {
    const tag = m[0];
    const led = /data-led="([A-Z0-9]+)"/.exec(tag)?.[1];
    if (led && /class="[^"]*(?:seg--on|seg-ring--on|st-colon--on|st-extra--on)/.test(tag)) out.push(led);
  }
  return out.sort();
}
const expectLeds = (i: Indicators) =>
  INDICATORS.filter(({ id }) => i[id]).map(({ led }) => led).sort();

test("every indicator independently, in the preview frame, both drawings and the request", () => {
  for (const ind of INDICATORS) {
    const only = { ...NO_INDICATORS, [ind.id]: true };
    const f = displayFrame(text(only), AT);
    assert.deepEqual([f.upper, f.lower, f.minus, f.degree], [only.upper, only.lower, only.minus, only.degree], ind.id);
    const studio = renderToStaticMarkup(createElement(SegmentDisplay, { frame: f, brightness: 1, label: "x" }));
    assert.deepEqual(litLeds(studio), [ind.led], `Clock Studio draws only ${ind.led}`);
    const station = renderToStaticMarkup(createElement(Station, {
      mood: "online", device: { segments: ["", "", "", ""], colon: f.colon, upper: f.upper, lower: f.lower, minus: f.minus, degree: f.degree, brightness: 1, label: "x" },
    }));
    assert.deepEqual(litLeds(station), [ind.led], `dashboard station draws only ${ind.led}`);
    const q = new URLSearchParams(showQuery({ text: "21", indicators: only, percent: 10, hold: 0 }));
    const sent = (["plus1", "plus2", "minus", "degree"] as const).filter((k) => q.get(k) === "1");
    assert.deepEqual(sent.map((k) => k.toUpperCase()), [ind.led], `the request lights only ${ind.led}`);
  }
});

test("all 16 combinations: mapping round-trips and Clock Studio and the dashboard agree", () => {
  for (const i of ALL) {
    assert.deepEqual(fromLeds(toLeds(i)), i);
    const l = toLeds(i);
    assert.equal(l.plus2, i.upper, "upper dot = PLUS2");
    assert.equal(l.plus1, i.lower, "lower dot = PLUS1");
    const f = displayFrame(text(i), AT);
    const studio = litLeds(renderToStaticMarkup(createElement(SegmentDisplay, { frame: f, brightness: 1, label: "x" })));
    const station = litLeds(renderToStaticMarkup(createElement(Station, {
      mood: "online", device: { segments: ["", "", "bc", "abdeg"], colon: f.colon, ...i, brightness: 1, label: "x" },
    })));
    assert.deepEqual(studio, expectLeds(i));
    assert.deepEqual(station, studio, JSON.stringify(i));
    assert.equal(f.colon, i.upper && i.lower);
  }
  assert.equal(describeIndicators({ upper: true, lower: true, minus: false, degree: true }), "двоеточие, градус");
  assert.equal(describeIndicators(NO_INDICATORS), "");
});

test("the backend's per-LED reading is shown by position and described honestly", () => {
  const raw = {
    checked_at_ms: 1, state: "ok", controller: "ane", light: null, quasar: null, writes_enabled: true, session: null,
    restore_pending: true, restore_error: null, holds: [0, 60, 300, 900], capabilities: [],
    display: { kind: "text", text: "  21", segments: ["", "", "abdeg", "bc"], colon: false, plus1: false, plus2: true,
      minus: false, degree: true, brightness_raw: 17, brightness_max: 170 },
  };
  const c = parseClock(raw) as ClockOk;
  assert.deepEqual([c.display.plus1, c.display.plus2], [false, true]);
  const face = deviceFace(c);
  assert.deepEqual([face.upper, face.lower, face.degree, face.minus], [true, false, true, false]);
  assert.equal(describeDevice(c.display), "«21» + верхняя точка, градус");
  // An older backend reports only `colon`: both dots follow it.
  const legacy = parseClock({ ...raw, display: { ...raw.display, plus1: undefined, plus2: undefined, colon: true } }) as ClockOk;
  assert.deepEqual([legacy.display.plus1, legacy.display.plus2], [true, true]);
  // Requested vs confirmed includes the indicators.
  const want = text({ ...NO_INDICATORS, upper: true, degree: true });
  assert.equal(compare({ ...want, brightness: 0.1 }, c).match, true);
  const r = compare({ ...want, brightness: 0.1, indicators: { ...NO_INDICATORS, degree: true } }, c);
  assert.equal(r.match, false);
  assert.match(r.why, /индикаторы нет/);
});

test("indicators stay editable in every mode except the two dots during automatic blinking", () => {
  const own = renderToStaticMarkup(createElement(IndicatorChecks, {
    settings: text({ ...NO_INDICATORS, minus: true }), frame: displayFrame(text({ ...NO_INDICATORS, minus: true }), AT),
  }));
  assert.equal((own.match(/type="checkbox"/g) ?? []).length, 4);
  assert.doesNotMatch(own, /disabled/);
  assert.equal((own.match(/checked=""/g) ?? []).length, 1);
  for (const led of ["PLUS2", "PLUS1", "MINUS", "DEGREE"]) assert.match(own, new RegExp(`>${led}<`));
  assert.match(own, /на колонке ANE его ещё не проверял/, "placement is never presented as confirmed");
  const date: DisplaySettings = { ...DEFAULT_DISPLAY, mode: "date", dateSep: "dot" };
  const fixed = renderToStaticMarkup(createElement(IndicatorChecks, { settings: date, frame: displayFrame(date, AT) }));
  assert.doesNotMatch(fixed, /disabled/);
  assert.equal((fixed.match(/checked=""/g) ?? []).length, 1, "the date separator is the lower dot");
  // Default time mode has blink=false (matching native Quasar clock where colon is always solid), so dots stay editable.
  assert.equal(DEFAULT_DISPLAY.blink, false);
  const defaultTime = renderToStaticMarkup(createElement(IndicatorChecks, {
    settings: DEFAULT_DISPLAY, frame: displayFrame(DEFAULT_DISPLAY, AT),
  }));
  assert.doesNotMatch(defaultTime, /disabled/);
  const blinkingSettings: DisplaySettings = { ...DEFAULT_DISPLAY, blink: true };
  const blinking = renderToStaticMarkup(createElement(IndicatorChecks, {
    settings: blinkingSettings, frame: displayFrame(blinkingSettings, AT),
  }));
  assert.equal((blinking.match(/disabled=""/g) ?? []).length, 2);
  assert.match(blinking, /Мигание управляет обеими точками/);
});

test("all combinations persist across modes and blinking preserves the manual dots", () => {
  for (const { id: mode } of MODES) {
    for (const indicators of ALL) {
      const settings = { ...DEFAULT_DISPLAY, mode, indicators, indicatorsManual: true, blink: false };
      assert.deepEqual(modeFrame(settings, AT).indicators, indicators, mode);
    }
  }
  const indicators = { upper: true, lower: false, minus: true, degree: true };
  setDisplay({ mode: "date", indicators, blink: true });
  for (const mode of ["temp", "timer", "text", "time"] as const) {
    setDisplay({ mode });
    assert.deepEqual(getDisplay().indicators, indicators);
  }
  const even = modeFrame(getDisplay(), AT).indicators;
  const odd = modeFrame(getDisplay(), new Date(AT.getTime() + 1000)).indicators;
  assert.deepEqual(even, { ...indicators, lower: true });
  assert.deepEqual(odd, { ...indicators, upper: false });
  setPreviewIndicator("upper", false, AT);
  setPreviewIndicator("minus", false, AT);
  setDisplay({ blink: false });
  assert.deepEqual(modeFrame(getDisplay(), AT).indicators, { ...indicators, minus: false });
  const saved = parseDisplay(JSON.parse(store.get("ane.display.v1")!));
  assert.ok(saved.indicatorsManual);
  assert.deepEqual(modeFrame(saved, AT).indicators, modeFrame(getDisplay(), AT).indicators);
  setDisplay(DEFAULT_DISPLAY);
});

test("settings survive a reload and old saved settings get no indicators", () => {
  const ind = { upper: true, lower: false, minus: true, degree: true };
  setDisplay({ mode: "text", text: "-5", indicators: ind });
  const saved = JSON.parse(store.get("ane.display.v1")!);
  assert.deepEqual(saved.indicators, ind);
  assert.deepEqual(parseDisplay(saved).indicators, ind, "a reload restores the same indicators");
  const legacy = parseDisplay({ mode: "text", text: "HI", brightness: 0.5, body: "red" });
  assert.deepEqual(legacy.indicators, NO_INDICATORS);
  assert.equal(legacy.body, "red", "everything else keeps loading as before");
  assert.deepEqual(parseDisplay({ indicators: { upper: "yes", lower: 1, minus: true } }).indicators,
    { ...NO_INDICATORS, minus: true }, "only real booleans count");
  assert.equal(parseDisplay({ mode: "weather" }).mode, "time");
});

test("another tab's change reaches this tab (storage event) and both pages read the same store", () => {
  let calls = 0;
  const off = subscribeDisplay(() => { calls++; });
  const other = { ...getDisplay(), mode: "text", text: "21", indicators: { upper: false, lower: false, minus: false, degree: true } };
  store.set("ane.display.v1", JSON.stringify(other));
  events.dispatchEvent(Object.assign(new Event("storage"), { key: "ane.display.v1" }));
  assert.equal(calls, 1);
  assert.deepEqual(getDisplay().indicators, other.indicators);
  events.dispatchEvent(Object.assign(new Event("storage"), { key: "something.else" }));
  assert.equal(calls, 1, "unrelated keys are ignored");
  off();
  // The dashboard station (Station → displayFrame) and Clock Studio (SegmentDisplay → displayFrame) use one frame.
  assert.equal(describePreview(getDisplay(), displayFrame(getDisplay(), AT)), "текст «21» + градус");
});

test("date, temperature and timer frames use only what the display has", () => {
  assert.deepEqual(dateFrame(AT, "dm", "dot"), { text: "2811", indicators: { ...NO_INDICATORS, lower: true } });
  assert.deepEqual(dateFrame(new Date(2026, 0, 5), "md", "colon"), { text: "0105", indicators: { ...NO_INDICATORS, upper: true, lower: true } });
  assert.deepEqual(tempFrame(-5), { text: "-5", indicators: { ...NO_INDICATORS, degree: true } });
  assert.deepEqual(tempFrame(123)?.text, "123");
  for (const bad of [1000, -100, 1.5, Number.NaN]) assert.equal(tempFrame(bad), null, String(bad));
  assert.equal(timerLeft(300, null, 0), 300);
  assert.equal(timerLeft(300, 1_000, 61_500), 240);
  assert.equal(timerLeft(300, 1_000, 999_000), 0);
  assert.deepEqual(timerFrame(299).text, "0459");
  const t: DisplaySettings = { ...DEFAULT_DISPLAY, mode: "temp", temp: -5 };
  assert.deepEqual(displayFrame(t, AT).cells, [" ", " ", "-", "5"]);
  assert.equal(displayFrame(t, AT).degree, true);
  assert.equal(describePreview(t, displayFrame(t, AT)), "-5°");
  // Date mode fields render both Order (День, месяц / Месяц, день) and Separator (Точка / Двоеточие) selectors.
  const dateFieldsHtml = renderToStaticMarkup(
    createElement(ModeFields, { settings: { ...DEFAULT_DISPLAY, mode: "date", dateOrder: "dm", dateSep: "dot" }, now: AT.getTime(), socTemp: null }),
  );
  assert.match(dateFieldsHtml, /Порядок/);
  assert.match(dateFieldsHtml, /День, месяц/);
  assert.match(dateFieldsHtml, /Месяц, день/);
  assert.match(dateFieldsHtml, /Разделитель/);
  assert.match(dateFieldsHtml, /Точка/);
  assert.match(dateFieldsHtml, /Двоеточие/);
  // Only modes that are one static frame can go to the speaker.
  assert.deepEqual(MODES.map((m) => [m.id, m.device]),
    [["time", "quasar"], ["text", "ane"], ["date", "ane"], ["temp", "ane"], ["timer", "preview"]]);
  assert.equal(modeFrame({ ...DEFAULT_DISPLAY, mode: "timer" }, AT).device, "preview");
});

test("actions: show once / temporarily only for writable frames; timer and time never write", async () => {
  const ok = parseClock({
    checked_at_ms: 1, state: "ok", controller: "quasar", light: null, quasar: null, writes_enabled: true, session: null,
    restore_pending: false, restore_error: null, holds: [0, 60, 300, 900], capabilities: [],
    display: { kind: "time", text: "1507", segments: ["bc", "acdfg", "abcdef", "abc"], colon: true, plus1: true, plus2: true,
      minus: false, degree: false, brightness_raw: 34, brightness_max: 170 },
  });
  const render = (s: DisplaySettings, current = true) => renderToStaticMarkup(createElement(DeviceActions, {
    clock: ok, current, settings: s, refresh: () => {}, live: true,
  }));
  const writable = render(text({ ...NO_INDICATORS, degree: true }));
  assert.match(writable, /Показать один раз/);
  assert.match(writable, /Временно, 5 мин/);
  assert.doesNotMatch(writable.slice(0, writable.indexOf("Показать один раз")), /disabled=""/);
  assert.doesNotMatch(writable, /Закрепить|навсегда/i, "no permanent override");
  for (const mode of ["timer", "time"] as const) {
    const html = render({ ...DEFAULT_DISPLAY, mode });
    assert.doesNotMatch(html, /Показать один раз|Временно,/, mode);
    assert.match(html, /Вернуть штатные часы/);
  }
  assert.match(render(text(NO_INDICATORS), false), /после свежего чтения/);
  assert.match(writable, /Проверить без записи/);
  assert.doesNotMatch(render({ ...DEFAULT_DISPLAY, mode: "time" }), /Проверить без записи/, "Quasar's time is never planned");
  const locked = renderToStaticMarkup(createElement(DeviceActions, {
    clock: { ...ok, writesEnabled: false }, current: true, settings: text(NO_INDICATORS), refresh: () => {}, live: true,
  }));
  assert.match(locked, /CLOCK_DIM=1/);
  assert.match(locked, /Проверить без записи/, "dry run works while writes are locked");

  // Quasar's time: no text of ANE's own, only its time at another brightness, bounded.
  const timeHtml = render({ ...DEFAULT_DISPLAY, mode: "time" });
  assert.match(timeHtml, /Яркость времени \d+% на 5 мин/);
  assert.doesNotMatch(button(timeHtml, "Яркость времени"), /disabled/);
  assert.match(button(render({ ...DEFAULT_DISPLAY, mode: "time" }, false), "Яркость времени"), /disabled/, "stale reading");
  const anim = parseClock({
    checked_at_ms: 1, state: "ok", controller: "quasar", light: null, quasar: null, writes_enabled: true, session: null,
    restore_pending: false, restore_error: null, holds: [0, 60, 300, 900], capabilities: [],
    display: { kind: "unknown", text: null, segments: ["a", "b", "c", "d"], colon: false, plus1: false, plus2: false,
      minus: false, degree: false, brightness_raw: 40, brightness_max: 170 },
  });
  const animHtml = renderToStaticMarkup(createElement(DeviceActions, {
    clock: anim, current: true, settings: { ...DEFAULT_DISPLAY, mode: "time" }, refresh: () => {}, live: true,
  }));
  assert.match(animHtml, /не время/);
  assert.match(button(animHtml, "Яркость времени"), /disabled/, "never over an Alice animation");

  const scoped = (settings: DisplaySettings) => renderToStaticMarkup(createElement(DeviceActions, {
    clock: { ...ok, showEnabled: false }, current: true, settings, refresh: () => {}, live: true,
  }));
  assert.doesNotMatch(scoped(text(NO_INDICATORS)), /Показать один раз|Временно, 5 мин/);
  const dimOnly = scoped({ ...DEFAULT_DISPLAY, mode: "time" });
  assert.match(dimOnly, /Проверено на колонке.*Доступно/);
  assert.match(dimOnly, /Яркость времени \d+% до 1 мин/);
  assert.doesNotMatch(button(dimOnly, "Яркость времени"), /disabled/);

  // The request carries the indicators of the current mode and the result reports them back.
  const seen: { url?: string } = {};
  const fake = (async (url: string) => {
    seen.url = url;
    return new Response(JSON.stringify({ confirmed: true, text: "  -5", brightness_raw: 17, plus1: false, plus2: false, minus: false, degree: true }));
  }) as unknown as typeof fetch;
  const f = modeFrame({ ...DEFAULT_DISPLAY, mode: "temp", temp: -5 }, AT);
  const r = await sendClock({ show: { text: f.text, indicators: f.indicators, percent: 10, hold: 300 } }, fake);
  assert.equal(seen.url, "/api/clock/show?text=-5&plus1=0&plus2=0&minus=0&degree=1&brightness=10&hold=300");
  assert.deepEqual(r.indicators, { ...NO_INDICATORS, degree: true });
});

function button(html: string, label: string) {
  const at = html.lastIndexOf(label);
  assert.ok(at > 0, `no "${label}" in ${html}`);
  const start = html.lastIndexOf("<button", at);
  return html.slice(start, html.indexOf(">", start) + 1);
}
