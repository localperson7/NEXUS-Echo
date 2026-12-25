import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Station } from "../src/components/Station";
import { CoverArt } from "../src/components/Visuals";
import { DEFAULT_DISPLAY, describePreview, displayFrame, getDisplay, parseDisplay, setDisplay } from "../src/lib/display";
import { clearHistory, history, record, sparkPath } from "../src/lib/history";
import { parseInfo, parseMetrics, parseSpotify, socName } from "../src/lib/live";
import { ALICE_LOGO, factRows } from "../src/pages/TerminalInfo";
import { RING_R, RingTop } from "../src/pages/RgbStudio";
import { BUILT_ROUTES, HEADER_ROUTES, ToneToggle } from "../src/components/Chrome";
import { Icon, type IconId } from "../src/components/Icon";
import { ROUTES } from "../src/lib/nav";
import { DEFAULT_TONE, getTone, parseTone, setTone, THEME_STORAGE_KEY } from "../src/lib/theme";

const realInfo = {
  state: "ok", checked_at_ms: 1, hostname: "yandex-mini2-KAVK", model: "Yandex Station Mini 2", os: "Buildroot 2020.02.1",
  kernel: "4.9.68", arch: "aarch64", soc: "amlogic, axg", firmware: "3.21", shell: "BusyBox v1.31.1", cpu_cores: 4,
  cpu_max_mhz: 1200, packages: 51, processes: 219, ip: "192.168.1.50", rootfs_total_bytes: 67_993_600, rootfs_available_bytes: 12_009_472,
};

test("device info is parsed field by field and odd values are dropped", () => {
  const info = parseInfo(realInfo);
  assert.equal(info.state, "ok");
  if (info.state !== "ok") return;
  assert.equal(info.hostname, "yandex-mini2-KAVK");
  assert.equal(socName(info.soc), "Amlogic AXG");
  const odd = parseInfo({ ...realInfo, ip: "192.168.1.50; rm", cpu_cores: 500, hostname: "" });
  assert.equal(odd.state === "ok" && odd.ip, null);
  assert.equal(odd.state === "ok" && odd.cpu_cores, null);
  assert.equal(odd.state === "ok" && odd.hostname, null);
  assert.equal(parseInfo({ state: "offline" }).state, "offline");
  assert.equal(socName(null), null);
  assert.equal(socName("sunxi"), "sunxi");
});

test("Alice logo: half blocks, symmetric, round disc with an upright triangular cutout", () => {
  const width = Math.max(...ALICE_LOGO.map((r) => r.length));
  assert.equal(width, 22);
  for (const row of ALICE_LOGO) {
    assert.match(row, /^[ █▀▄]+$/);
    const padded = row.padEnd(width);
    assert.equal(padded, [...padded].reverse().join(""), `asymmetric row: "${row}"`);
  }
  // Round outline (narrow top and bottom rows) and a central cutout (spaces between blocks).
  assert.ok(ALICE_LOGO[0]!.trim().length < width * 0.6 && ALICE_LOGO.at(-1)!.trim().length < width * 0.6);
  const holes = ALICE_LOGO.filter((r) => /█ +█/.test(r));
  assert.ok(holes.length >= 4, "triangle cutout");
  const holeWidths = holes.map((r) => r.match(/█( +)█/)![1]!.length);
  assert.ok(holeWidths[0]! < holeWidths.at(-1)!, "upright: narrow apex, wide base");
});

test("terminal facts print only what the device reported", () => {
  const info = parseInfo(realInfo);
  const metrics = parseMetrics({ state: "ok", uptime_seconds: 90_061, ram_total_bytes: 249_851_904, ram_used_bytes: 152_780_800 });
  const spotify = parseSpotify({ state: "ok", playback: "paused", connected: true, receiver: true, title: "Track", artist: "Artist" });
  if (info.state !== "ok" || metrics.state !== "ok" || spotify.state !== "ok") throw new Error("fixture");
  const rows = Object.fromEntries(factRows(info, metrics, spotify));
  assert.equal(rows.Host, "Yandex Station Mini 2");
  assert.equal(rows.CPU, "Amlogic AXG (4) @ 1.2 GHz");
  assert.equal(rows.Uptime, "1 day, 1 hour, 1 min");
  assert.equal(rows.Memory, "145.7 MiB / 238.3 MiB (61%)");
  // The terminal is Alice's: no panel line.
  assert.equal(rows.Panel, undefined);
  assert.equal(rows.Spotify, "paused: Track — Artist");
  // No temperature and no /data reading → those lines are absent, not "0".
  assert.equal(rows.Temperature, undefined);
  assert.equal(rows["Disk (/data)"], undefined);
  const bare = parseInfo({ state: "ok", hostname: "h" });
  if (bare.state !== "ok") throw new Error("fixture");
  assert.deepEqual(factRows(bare, null, null), []);
});

test("session history keeps real samples only, once each, and draws a path", () => {
  clearHistory();
  record("cpu", 1000, 10);
  record("cpu", 1000, 99); // same backend sample served twice by the cache
  record("cpu", 2000, null); // missing reading
  record("cpu", 3000, 30);
  assert.deepEqual(history("cpu").map((p) => p.value), [10, 30]);
  assert.equal(sparkPath(history("cpu").slice(0, 1), 120, 32), null);
  assert.equal(sparkPath(history("cpu"), 120, 32, 0, 100), "M0.0 28.8 L120.0 22.4");
  for (let i = 0; i < 100; i++) record("ram", 10_000 + i, i);
  assert.equal(history("ram").length, 60);
  clearHistory();
});

test("display settings are validated field by field and drive the frame", () => {
  assert.deepEqual(parseDisplay(null), DEFAULT_DISPLAY);
  const odd = parseDisplay({ mode: "weather", brightness: 7, text: "HELLO", body: "gold", hour12: true });
  assert.equal(odd.mode, "time");
  assert.equal(odd.brightness, DEFAULT_DISPLAY.brightness);
  assert.equal(odd.text, "HELL");
  assert.equal(odd.body, "black");
  assert.equal(odd.hour12, true);
  const at = new Date(2026, 10, 28, 13, 7, 3);
  assert.equal(DEFAULT_DISPLAY.blink, false, "native Quasar clock colon is solid by default");
  assert.deepEqual(displayFrame({ ...DEFAULT_DISPLAY, hour12: true }, at),
    { cells: [" ", "1", "0", "7"], colon: true, upper: true, lower: true, minus: false, degree: false });
  assert.deepEqual(displayFrame({ ...DEFAULT_DISPLAY, hour12: true, blink: true }, at),
    { cells: [" ", "1", "0", "7"], colon: false, upper: false, lower: false, minus: false, degree: false });
  assert.deepEqual(displayFrame({ ...DEFAULT_DISPLAY, blink: false }, at).colon, true);
  const text = displayFrame({ ...DEFAULT_DISPLAY, mode: "text", text: "hi" }, at);
  assert.deepEqual(text, { cells: [" ", " ", "H", "I"], colon: false, upper: false, lower: false, minus: false, degree: false });
  assert.equal(describePreview({ ...DEFAULT_DISPLAY, mode: "text" }, text), "текст «HI»");
});

test("station body: black by default, one shared setting for Clock Studio and the dashboard", () => {
  assert.equal(DEFAULT_DISPLAY.body, "black");
  assert.equal(parseDisplay({}).body, "black"); // nothing saved → black
  assert.equal(parseDisplay({ body: "white" }).body, "white"); // a saved choice is respected
  assert.equal(getDisplay().body, "black");
  setDisplay({ body: "blue" }); // what Clock Studio calls; the dashboard reads the same store
  assert.equal(getDisplay().body, "blue");
  setDisplay({ body: "black" });
  assert.equal(getDisplay().body, "black");
  // Without a client store (server render) the station falls back to the black default.
  assert.match(renderToStaticMarkup(createElement(Station, { mood: "online" })), /station--black/);
});

test("station and cover render accessible, deterministic SVG", () => {
  const station = renderToStaticMarkup(createElement(Station, { mood: "offline" }));
  assert.match(station, /role="img"/);
  assert.match(station, /aria-label="Станция Мини 2 с часами: на дисплее \d\d:\d\d, состояние кольца не прочитано, колонка не отвечает"/);
  assert.match(station, /station--offline/);
  assert.doesNotMatch(station, /st-ring__led/); // no reading: the ring is never lit for effect
  assert.match(station, /data-ring="unknown"/);
  assert.match(station, /station--black/);
  assert.equal((station.match(/class="st-seg( st-seg--on)?"/g) ?? []).length, 28); // 4 seven-segment digits
  assert.doesNotMatch(station, /<image|href="data:|\.png|\.jpe?g/); // drawn in code, no bitmaps
  assert.doesNotMatch(station, /style=/); // CSP: style-src 'self'
  const dark = renderToStaticMarkup(createElement(Station, { mood: "online", ring: Array.from({ length: 6 }, () => ({ r: 0, g: 0, b: 0 })) }));
  assert.match(dark, /кольцо погашено/); // a dark real ring stays dark
  assert.doesNotMatch(dark, /st-ring__led/);
  const a = renderToStaticMarkup(createElement(CoverArt, { seed: "Track|Artist" }));
  const strip = (html: string) => html.replace(/id="[^"]*"|url\(#[^)]*\)/g, "");
  assert.equal(strip(a), strip(renderToStaticMarkup(createElement(CoverArt, { seed: "Track|Artist" }))));
  assert.notEqual(strip(a), strip(renderToStaticMarkup(createElement(CoverArt, { seed: "Other|Artist" }))));
  assert.match(a, /aria-hidden="true"/);
  assert.doesNotMatch(a, /style=/);
});

/** Points of every arc path ("M x y A r r 0 0 1 x y") in the given markup, filtered by class. */
function arcPoints(html: string, cls: string): number[][] {
  const out: number[][] = [];
  for (const m of html.matchAll(new RegExp(`<path[^>]*class="${cls}"[^>]*d="([^"]+)"|<path[^>]*d="([^"]+)"[^>]*class="${cls}"`, "g"))) {
    const d = m[1] ?? m[2] ?? "";
    const nums = d.match(/-?\d+(\.\d+)?/g)!.map(Number);
    out.push([nums[0]!, nums[1]!], [nums[nums.length - 2]!, nums[nums.length - 1]!]);
  }
  return out;
}

test("station: the RGB ring is the small ring around the Alice button, not the rim", () => {
  const colors = [{ r: 255, g: 0, b: 0 }, { r: 0, g: 0, b: 0 }, { r: 0, g: 255, b: 0 }, { r: 0, g: 0, b: 0 }, { r: 0, g: 0, b: 255 }, { r: 0, g: 0, b: 0 }];
  const html = renderToStaticMarkup(createElement(Station, { mood: "online", ring: colors }));
  // Exactly six positions, three of them lit, all drawn inside the top-down group of the Alice key.
  assert.equal((html.match(/class="st-ring__slot"/g) ?? []).length, 6);
  assert.equal((html.match(/class="st-ring__led"/g) ?? []).length, 3);
  assert.match(html, /кольцо горит \(3 из 6 позиций\)/);
  const keys = html.slice(html.indexOf('class="st-keys"'));
  assert.ok(keys.includes("st-ring__slot"), "ring is drawn in the top-panel key group, centred on the Alice button");
  for (const [x, y] of arcPoints(html, "st-ring__slot")) {
    const r = Math.hypot(x!, y!);
    assert.ok(r > 10 && r < 25, `ring point at radius ${r}: around the Alice key (r 10), far from the rim (r 150)`);
  }
});

test("RGB Studio top view: the ring surrounds the central Alice button", () => {
  const leds = Array.from({ length: 6 }, () => ({ r: 120, g: 60, b: 255 }));
  const html = renderToStaticMarkup(createElement(RingTop, { colors: leds, label: "кольцо" }));
  const points = arcPoints(html, "rt-slot");
  assert.equal(points.length, 12);
  for (const [x, y] of points) {
    const r = Math.hypot(x!, y!);
    assert.ok(r > 17 && r < 0.45 * 108, `ring point at radius ${r}: outside the Alice button (r 17), well inside the top panel (r 108)`);
  }
  assert.equal(RING_R < 108 / 2, true);
  // A dark ring is drawn dark.
  const off = renderToStaticMarkup(createElement(RingTop, { colors: Array.from({ length: 6 }, () => ({ r: 0, g: 0, b: 0 })), label: "кольцо" }));
  assert.doesNotMatch(off, /class="rt-led"/);
});

test("Lucide icon system renders accessible SVGs with zero inline styles for every route and control", () => {
  const sampleIcons: IconId[] = [
    ...ROUTES.map((r) => r.icon),
    "play", "stop", "pause", "bluetooth", "headphones", "speaker", "search",
    "refresh", "bell", "alert", "wifi", "settings", "cpu", "memory", "thermometer", "hard-drive",
  ];
  for (const name of sampleIcons) {
    const html = renderToStaticMarkup(createElement(Icon, { name, size: 16 }));
    assert.match(html, /^<svg\b[^>]*aria-hidden="true"/, `icon ${name} must be an aria-hidden SVG`);
    assert.doesNotMatch(html, /style=/, `icon ${name} must not emit inline styles (CSP style-src 'self')`);
  }
});

test("two rooms only: Fog by default, Obsidian remembered, no inline styles", () => {
  assert.equal(DEFAULT_TONE, "fog");
  assert.equal(parseTone(null), "fog");
  assert.equal(parseTone("violet"), "fog"); // an old accent choice is not a room
  assert.equal(THEME_STORAGE_KEY, "echo.tone");
  setTone("obsidian");
  assert.equal(getTone(), "obsidian");
  const toggle = renderToStaticMarkup(createElement(ToneToggle, { tone: "obsidian" }));
  assert.match(toggle, /aria-label="Тема: Обсидиан. Переключить на «Туман»"/);
  assert.doesNotMatch(toggle, /style=/);
  setTone("fog");
});

test("the header offers only sections that exist and work", () => {
  const built = new Set(BUILT_ROUTES.map((r) => r.id));
  for (const [id] of HEADER_ROUTES) assert.ok(built.has(id), id);
  assert.ok(BUILT_ROUTES.every((r) => r.stage !== "placeholder"));
});
