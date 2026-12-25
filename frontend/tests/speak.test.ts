import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../src/App";
import { parseHash, routeById } from "../src/lib/nav";
import {
  SPEAK_TEXT_LIMIT, normalizeSpeakText, parseSpeakStatus, sendSpeak, speakFeedback, speakTextLength, validateSpeakText,
  fetchSpeakStatus, type SpeakStatus,
} from "../src/lib/speak";
import { SpeakOnSpeaker, SpeakStatusPanel } from "../src/pages/SpeakOnSpeaker";

// No test here reaches a backend: every request goes to a recording fake.
function recorder(status: number, body: unknown) {
  const calls: [string, RequestInit | undefined][] = [];
  const request = (async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { calls, request };
}

const STATUS: SpeakStatus = { enabled: true, limit: 240, job: 3, state: "completed", busy: false, message: null };

test("text rules mirror the backend: collapsed whitespace, length in characters, no controls or markup", () => {
  assert.equal(normalizeSpeakText("  Привет,\n\tмир  "), "Привет, мир");
  assert.equal(speakTextLength("  🟢  "), 1);
  assert.match(validateSpeakText("  \n ") ?? "", /Введите текст/);
  assert.equal(validateSpeakText("Я".repeat(SPEAK_TEXT_LIMIT)), undefined);
  assert.match(validateSpeakText("Я".repeat(SPEAK_TEXT_LIMIT + 1)) ?? "", /Сократите текст до 240/);
  assert.match(validateSpeakText("a\u0007b") ?? "", /управляющие/);
  assert.match(validateSpeakText("a‮b") ?? "", /управляющие/);
  assert.match(validateSpeakText("<speak>Да</speak>") ?? "", /Разметка/);
});

test("speak sends one same-origin JSON POST with the normalised phrase and never retries", async () => {
  const ok = recorder(202, { accepted: true, job: 4 });
  assert.deepEqual(await sendSpeak("  Доброе   утро ", ok.request), { job: 4 });
  assert.equal(ok.calls.length, 1);
  const [url, init] = ok.calls[0]!;
  assert.equal(url, "/api/speak");
  assert.equal(init?.method, "POST");
  assert.deepEqual(init?.headers, { "X-ANE-Action": "speak", "Content-Type": "application/json" });
  assert.equal(init?.body, JSON.stringify({ text: "Доброе утро" }));

  const busy = recorder(409, { error: "busy", message: "Алиса уже озвучивает предыдущую фразу." });
  await assert.rejects(sendSpeak("Ещё", busy.request), /уже озвучивает/);
  assert.equal(busy.calls.length, 1, "a refused request is not repeated");
  const locked = recorder(403, {});
  await assert.rejects(sendSpeak("Ещё", locked.request), /выключена/);

  const none = recorder(202, { accepted: true, job: 1 });
  await assert.rejects(sendSpeak("<b>x</b>", none.request), /Разметка/);
  await assert.rejects(sendSpeak("   ", none.request), /Введите текст/);
  assert.equal(none.calls.length, 0, "invalid text never leaves the page");

  const offline = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  await assert.rejects(sendSpeak("Привет", offline), /Нет связи с локальным бэкендом/);
});

test("status is parsed strictly and every state has honest feedback", async () => {
  assert.equal(parseSpeakStatus(null), null);
  assert.equal(parseSpeakStatus({ ...STATUS, state: "playing" }), null);
  assert.equal(parseSpeakStatus({ ...STATUS, job: -1 }), null);
  assert.equal(parseSpeakStatus({ ...STATUS, enabled: "yes" }), null);
  assert.deepEqual(parseSpeakStatus({ ...STATUS, message: "ignored unless failed" }), STATUS);
  const failed = parseSpeakStatus({ ...STATUS, state: "failed", error: "offline", message: "Колонка недоступна." });
  assert.equal(failed?.message, "Колонка недоступна.");
  assert.equal(speakFeedback(failed!).tone, "bad");
  assert.equal(speakFeedback({ ...STATUS, state: "unconfirmed" }).tone, "warn");
  assert.equal(speakFeedback(STATUS).label, "Озвучено");
  const get = recorder(200, STATUS);
  assert.deepEqual(await fetchSpeakStatus(get.request), STATUS);
  assert.equal(get.calls[0]![1]?.method, undefined, "status is a plain GET");
});

test("the status panel shows the job state and offers no stop button", () => {
  const done = renderToStaticMarkup(createElement(SpeakStatusPanel, { status: STATUS, error: null }));
  assert.match(done, /Озвучено/);
  assert.match(done, /Остановки нет/);
  const failed = renderToStaticMarkup(createElement(SpeakStatusPanel, {
    status: { ...STATUS, state: "failed", message: "<img src=x>" }, error: null,
  }));
  assert.doesNotMatch(failed, /<img\b/);
  assert.doesNotMatch(done + failed, /Остановить|Отменить/);
});

test("speak is a live studio page; demo mode disables the button and never contacts the station", (t) => {
  const route = routeById(parseHash("#/speak"));
  assert.deepEqual([route.id, route.group, route.stage], ["speak", "studio", "live"]);
  const demo = renderToStaticMarkup(createElement(SpeakOnSpeaker, { demo: true }));
  assert.match(demo, /В демо озвучка недоступна/);
  assert.match(demo, /<button[^>]*disabled=""[^>]*>.*Произнести/s);

  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    location: { hash: "#/speak" }, matchMedia: () => ({ matches: false }),
  } });
  t.after(() => {
    if (priorWindow) Object.defineProperty(globalThis, "window", priorWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const markup = renderToStaticMarkup(createElement(App));
  assert.match(markup, /<h1[^>]*>Speak on Speaker<\/h1>/);
  assert.match(markup, /<textarea\b/);
  assert.match(markup, /Произнести/);
  assert.doesNotMatch(markup, /Смоделировать|Демо-голос|<(audio|video)\b/);
});
