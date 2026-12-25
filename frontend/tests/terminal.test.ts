import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  browseTerminalHistory, completeTerminalCommand, EMPTY_TERMINAL_INPUT, parseTerminalCommand, runTerminalCommand, syncTerminalScroll,
  TERMINAL_COMMANDS,
} from "../src/lib/terminal";
import { deviceLink } from "../src/lib/link";
import type { ConnectionState, StatusPayload } from "../src/lib/types";
import { TerminalInfo, TerminalOutput } from "../src/pages/TerminalInfo";

const status: StatusPayload = {
  schema: 1, mode: "live", synthetic: false, checked_at_ms: Date.now(),
  backend: { version: "1", bind: "127.0.0.1:8794", read_only: true, config_file_found: true, probe_timeout_ms: 250 },
  device: { host: "private-address.invalid", configured: true, overall: "online" },
  services: [], capabilities: [],
};
const live: ConnectionState = { kind: "ok", status };
const signal = new AbortController().signal;

const responses: Record<string, unknown> = {
  "/api/device/info": { state: "ok", hostname: "private-host", ip: "192.0.2.44", model: "private-model" },
  "/api/device/metrics": { state: "ok", temperature_c: 42, temperature_sensor: "private_sensor" },
  "/api/clock": {
    state: "ok", controller: "quasar", restore_error: "private-restore",
    display: { kind: "text", text: "SECR", segments: ["acdfg", "adefg", "adef", "abcefg"], brightness_raw: 15, brightness_max: 170 },
    session: { text: "HIDE" },
  },
  "/api/rgb": {
    state: "ok", controller: "idle", ring: { kind: "off", leds: Array.from({ length: 6 }, () => "#000000") },
  },
  "/api/spotify": {
    state: "ok", playback: "playing", receiver: true, connected: true, title: "private-track", artist: "private-artist", album: "private-album",
  },
};

test("terminal parser accepts only the exact normalized command vocabulary", () => {
  assert.deepEqual(TERMINAL_COMMANDS.map(([command]) => parseTerminalCommand(command)),
    ["help", "alicefetch", "status", "clock status", "rgb status", "spotify status", "storage status", "services", "clear"]);
  assert.equal(parseTerminalCommand("  ClOCK \t STATUS  "), "clock status");
  for (const rejected of ["", "adb shell", "/api/clock", "clock status --raw", "help | clear", "clear; status",
    "clock status &", "status%20", "help\nclear", "spotify pause", "constructor", "__proto__"]) {
    assert.equal(parseTerminalCommand(rejected), undefined, rejected);
  }
});

test("history walks accepted commands and restores the unfinished draft", () => {
  const history = ["alicefetch", "clock status"] as const;
  const draft = { ...EMPTY_TERMINAL_INPUT, value: "rgb stat" };
  const newest = browseTerminalHistory(draft, history, 1);
  assert.equal(newest.value, "clock status");
  const oldest = browseTerminalHistory(newest, history, 1);
  assert.equal(oldest.value, "alicefetch");
  assert.strictEqual(browseTerminalHistory(oldest, history, 1), oldest);
  assert.equal(browseTerminalHistory(oldest, history, -1).value, "clock status");
  assert.deepEqual(browseTerminalHistory(newest, history, -1), { value: "rgb stat", draft: "rgb stat", offset: 0 });
  assert.strictEqual(browseTerminalHistory(draft, [], 1), draft);
});

test("terminal follows the bottom, keeps scrollback while reading, and resumes on jump", () => {
  const viewport = { scrollTop: 0, scrollHeight: 200, clientHeight: 300 };
  let following = syncTerminalScroll(viewport, false);
  assert.equal(following, true, "a transcript shorter than the viewport is already at the bottom");

  viewport.scrollHeight = 600;
  following = syncTerminalScroll(viewport, following);
  assert.equal(viewport.scrollTop, 300, "new output stays visible when following");
  assert.equal(following, true);

  viewport.scrollTop = 100;
  following = syncTerminalScroll(viewport, false);
  assert.equal(following, false);
  viewport.scrollHeight += 50;
  following = syncTerminalScroll(viewport, following);
  assert.equal(viewport.scrollTop, 100, "a command finishing cannot move a user reading older output");
  assert.equal(following, false);

  following = syncTerminalScroll(viewport, true);
  assert.equal(viewport.scrollTop, 350, "jump reaches the last line and resumes following");
  assert.equal(following, true);
  viewport.clientHeight = 220;
  assert.equal(syncTerminalScroll(viewport, following), true);
  assert.equal(viewport.scrollTop, 430, "changing viewport height preserves following");
  viewport.scrollTop = 429.5;
  assert.equal(syncTerminalScroll(viewport, false), true, "fractional scroll offsets count as reaching the bottom");
});

test("commands call only their fixed GET routes and redact the same transcript when privacy changes", async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    requests.push(url);
    assert.ok(Object.hasOwn(responses, url));
    assert.equal(options?.method ?? "GET", "GET");
    assert.equal(options?.body, undefined);
    assert.ok(options?.signal instanceof AbortSignal);
    return Response.json(responses[url]);
  });

  const fetchInfo = await runTerminalCommand("alicefetch", live, false, signal);
  const clock = await runTerminalCommand("clock status", live, false, signal);
  const rgb = await runTerminalCommand("rgb status", live, false, signal);
  const spotify = await runTerminalCommand("spotify status", live, false, signal);
  const connection = await runTerminalCommand("status", live, false, signal);
  const help = await runTerminalCommand("help", live, false, signal);
  assert.deepEqual([fetchInfo.kind, clock.kind, rgb.kind, spotify.kind, connection.kind, help.kind],
    ["alicefetch", "clock", "rgb", "spotify", "status", "help"]);
  assert.deepEqual(requests, ["/api/device/info", "/api/device/metrics", "/api/spotify", "/api/clock", "/api/rgb", "/api/spotify"]);

  const render = (privacy: boolean) => [fetchInfo, clock, rgb, spotify, connection, help]
    .map((result) => renderToStaticMarkup(createElement(TerminalOutput, { result, privacy }))).join("\n");
  const standard = render(false);
  assert.match(standard, /private-host/);
  assert.match(standard, /private-address\.invalid/);
  assert.match(standard, /192\.0\.2\.44/);
  assert.match(standard, /private-(track|artist|album)/);
  assert.match(standard, /SECR/);
  const showcase = render(true);
  assert.doesNotMatch(showcase, /private[-_]|192\.0\.2\.44|SECR|HIDE|127\.0\.0\.1/);
  assert.match(showcase, /42°C/);
  assert.match(showcase, /15\/170/);
  assert.match(showcase, /кольцо погашено/);
  assert.match(showcase, /CONNECTED · Подключено/);
  assert.match(showcase, /clear/);
});

test("demo uses fixtures even when App has a stale live status", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected device request");
  });
  for (const [cmd] of TERMINAL_COMMANDS) {
    if (cmd === "clear" || cmd === "help") continue;
    const result = await runTerminalCommand(cmd, live, true, signal);
    assert.match(renderToStaticMarkup(createElement(TerminalOutput, { result, privacy: false })), /вымышленные данные/);
  }
  assert.equal(request.mock.callCount(), 0);
});

test("down, unconfigured and aborted commands never expose transport details", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ state: "offline", message: "hidden error for 192.0.2.44" }));
  const disabled: ConnectionState = { kind: "ok", status: { ...status, mode: "unconfigured" } };
  const stopped = new AbortController();
  stopped.abort();
  assert.deepEqual(await runTerminalCommand("clock status", disabled, false, signal),
    { kind: "notice", text: "Адрес колонки не задан." });
  assert.deepEqual(await runTerminalCommand("clock status", live, false, stopped.signal),
    { kind: "notice", text: "Запрос отменён." });
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual(await runTerminalCommand("clock status", live, false, signal),
    { kind: "notice", text: "Колонка недоступна." });
});

test("terminal exposes a labeled input, privacy switch, and a scrollable log", () => {
  const html = renderToStaticMarkup(createElement(TerminalInfo, { conn: live, demo: false, privacy: true, onPrivacyChange() {} }));
  assert.match(html, /role="log" aria-label="Вывод команд" tabindex="0"/);
  assert.match(html, /aria-label="Команда терминала"/);
  assert.match(html, /role="switch"[^>]*checked/);
  assert.match(html, /afetch__logo/);
  assert.doesNotMatch(html, /private-address|root@|adb shell/);
});

test("tab completion only ever offers the fixed vocabulary", () => {
  assert.deepEqual(completeTerminalCommand("cl"), { value: "cl", options: ["clock status", "clear"] });
  assert.deepEqual(completeTerminalCommand("clo"), { value: "clock status", options: [] });
  assert.deepEqual(completeTerminalCommand("s"), { value: "s", options: ["status", "spotify status", "storage status", "services"] });
  assert.deepEqual(completeTerminalCommand("st"), { value: "st", options: ["status", "storage status"] });
  assert.deepEqual(completeTerminalCommand("sto"), { value: "storage status", options: [] });
  assert.deepEqual(completeTerminalCommand("adb sh"), { value: "adb sh", options: [] }, "nothing outside the list");
});

test("storage and services read only through the backend and never print the address", async (t) => {
  const withData = {
    ...responses,
    "/api/device/metrics": { state: "ok", storage_total_bytes: 91_717_632, storage_available_bytes: 6_914_048 },
    "/api/device/info": { state: "ok", ip: "192.0.2.44", rootfs_total_bytes: 67_993_600, rootfs_available_bytes: 12_009_472 },
  };
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    urls.push(url);
    assert.equal(options?.method ?? "GET", "GET");
    return Response.json(withData[url as keyof typeof withData]);
  });
  const probes = [{ id: "adb", label: "Network ADB", port: 5555, method: "tcp", state: "reachable", latency_ms: 9.4, detail: null }];
  const conn: ConnectionState = { kind: "ok", status: { ...status, services: probes as StatusPayload["services"] } };
  const storage = await runTerminalCommand("storage status", conn, false, signal);
  const services = await runTerminalCommand("services", conn, false, signal);
  assert.equal(storage.kind, "storage");
  assert.equal(services.kind, "services");
  assert.ok(urls.every((u) => u.startsWith("/api/")), "only fixed backend endpoints");
  const html = [storage, services].map((r) => renderToStaticMarkup(createElement(TerminalOutput, { result: r, privacy: false }))).join("");
  assert.match(html, /\/data занято/);
  assert.match(html, /меньше 10/, "92 % used on /data is flagged");
  assert.match(html, /Network ADB/);
  assert.match(html, /Spotiya \(приёмник\)/);
  assert.match(html, /процесс напрямую не проверяется/);
  assert.doesNotMatch(html, /192\.0\.2\.44|private-address/);
});

test("status says exactly what the shared link says", async () => {
  const link = deviceLink(live, false, "stale", Date.now());
  const result = await runTerminalCommand("status", live, false, signal, link);
  assert.equal(result.kind, "status");
  if (result.kind !== "status") return;
  assert.equal(result.code, "STALE");
  assert.equal(result.label, link.label);
  const demo = await runTerminalCommand("status", live, true, signal);
  assert.equal(demo.kind === "status" && demo.code, "DEMO");
});

test("tab completion tolerates a trailing space", () => {
  assert.deepEqual(completeTerminalCommand("clock status "), { value: "clock status", options: [] });
  assert.deepEqual(completeTerminalCommand("storage  "), { value: "storage status", options: [] });
});

test("storage status still answers from /api/device/info when metrics fail", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/api/device/metrics") throw new TypeError("network");
    return Response.json({ state: "ok", rootfs_total_bytes: 67_993_600, rootfs_available_bytes: 12_009_472 });
  });
  const result = await runTerminalCommand("storage status", live, false, signal);
  assert.equal(result.kind, "storage");
});
