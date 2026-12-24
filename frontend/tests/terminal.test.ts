import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  browseTerminalHistory, EMPTY_TERMINAL_INPUT, parseTerminalCommand, runTerminalCommand, TERMINAL_COMMANDS,
} from "../src/lib/terminal";
import type { ConnectionState, StatusPayload } from "../src/lib/types";
import { TerminalInfo, TerminalOutput } from "../src/pages/TerminalInfo";

const status: StatusPayload = {
  schema: 1, mode: "live", synthetic: false, checked_at_ms: 1,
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
    ["help", "alicefetch", "status", "clock status", "rgb status", "spotify status", "clear"]);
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
  assert.match(showcase, /В сети/);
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
