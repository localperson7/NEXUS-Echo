import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../src/App";
import { ASSISTANT_JOURNAL_LIMIT, ASSISTANT_TEXT_LIMIT, parseAssistantInput, recordAssistantReply } from "../src/lib/assistants";
import { parseHash, routeById } from "../src/lib/nav";
import { AssistantLog } from "../src/pages/AssistantPreview";

test("explicit leading wake words route case-insensitively across Unicode punctuation and spacing", () => {
  assert.deepEqual(parseAssistantInput("  аЛиСа— подскажи время  "),
    { request: { assistant: "alice", text: "подскажи время" } });
  assert.deepEqual(parseAssistantInput("МАКС。предложи игру"), { request: { assistant: "max", text: "предложи игру" } });
  assert.deepEqual(parseAssistantInput("макс\u00a0повтори"), { request: { assistant: "max", text: "повтори" } });
  assert.deepEqual(parseAssistantInput('Алиса, «на улице −5?»'), { request: { assistant: "alice", text: "«на улице −5?»" } });
  assert.deepEqual(parseAssistantInput("Алиса, -5 градусов?"), { request: { assistant: "alice", text: "-5 градусов?" } });
});

test("missing, unknown, ambiguous and oversized addresses are separate local errors", () => {
  for (const value of ["", "Макс", "Алиса, …"]) assert.deepEqual(parseAssistantInput(value), { error: "missing" });
  for (const value of ["Привет, Алиса", "Максим, привет", "АлисаМакс", "Max, hello"]) {
    assert.deepEqual(parseAssistantInput(value), { error: "unknown" });
  }
  for (const value of [
    "Алиса, Макс, привет", "МАКС — АЛИСА привет", "Алиса Алиса, привет", "Алиса и Макс, привет",
    "Алиса или Макс, привет", "Алиса + Макс, привет", "Макс+Алиса, привет",
  ]) {
    assert.deepEqual(parseAssistantInput(value), { error: "ambiguous" });
  }
  assert.deepEqual(parseAssistantInput(`Алиса, ${"я".repeat(ASSISTANT_TEXT_LIMIT)}`), { error: "tooLong" });
  assert.deepEqual(parseAssistantInput("Алиса, скажи, где Макс"), { request: { assistant: "alice", text: "скажи, где Макс" } });
  assert.deepEqual(parseAssistantInput("Алиса, спроси Макса"), { request: { assistant: "alice", text: "спроси Макса" } });
});

test("each assistant has a fixed reply, with only recent exchanges kept", () => {
  const first = recordAssistantReply([], { assistant: "alice", text: "Раз" });
  const latest = recordAssistantReply(first, { assistant: "max", text: "<img src=x>" });
  assert.notEqual(first[0]?.reply, latest[0]?.reply);
  assert.equal(recordAssistantReply([], { assistant: "alice", text: "Другой вопрос" })[0]?.reply, first[0]?.reply);
  let journal = latest;
  for (let i = 0; i < ASSISTANT_JOURNAL_LIMIT + 1; i++) {
    journal = recordAssistantReply(journal, { assistant: "max", text: String(i) });
  }
  assert.equal(journal.length, ASSISTANT_JOURNAL_LIMIT);
  assert.ok(journal.every(({ assistant }) => assistant === "max"));
  const markup = renderToStaticMarkup(createElement(AssistantLog, { journal: latest, clear() {} }));
  assert.match(markup, /Очистить журнал/);
  assert.match(markup, /&lt;img src=x&gt;/);
  assert.doesNotMatch(markup, /<img\b/);
});

test("assistants preview route mounts a fresh journal and examples without live controls", (t) => {
  const route = routeById(parseHash("#/assistants"));
  assert.deepEqual([route.id, route.group, route.stage], ["assistants", "studio", "preview"]);
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    location: { hash: "#/assistants" }, matchMedia: () => ({ matches: false }),
  } });
  t.after(() => {
    if (priorWindow) Object.defineProperty(globalThis, "window", priorWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const markup = renderToStaticMarkup(createElement(App));
  assert.match(markup, /<h1[^>]*>Alice \+ Max<\/h1>/);
  assert.match(markup, /Локальный предпросмотр/);
  assert.match(markup, /Алиса, подскажи время/);
  assert.match(markup, /Макс, предложи игру/);
  assert.match(markup, /Обращений пока нет/);
  assert.doesNotMatch(markup, /Очистить журнал|Обновить статус|class="device-card"|<(audio|video)\b/);
});

test("routing: Alice stays on the station, Max goes to the provider with timeout and cancel", async () => {
  const { demoProvider, routeRequest } = await import("../src/lib/assistantProvider");
  const alice = await routeRequest({ assistant: "alice", text: "время" }, demoProvider(0));
  assert.equal(alice.kind, "station");
  const ok = await routeRequest({ assistant: "max", text: "игра" }, demoProvider(1));
  assert.equal(ok.kind, "ok");
  assert.ok(ok.kind === "ok" && ok.demo && ok.reply.startsWith("[ДЕМО]"), "synthetic replies are marked");
  assert.equal((await routeRequest({ assistant: "max", text: "x" }, demoProvider(200), { timeoutMs: 20 })).kind, "timeout");
  const ctrl = new AbortController();
  const pending = routeRequest({ assistant: "max", text: "x" }, demoProvider(200), { signal: ctrl.signal });
  ctrl.abort();
  assert.equal((await pending).kind, "cancelled");
  const failing = { id: "f", label: "f", demo: false, ask: async () => { throw new Error("сеть недоступна"); } };
  assert.deepEqual(await routeRequest({ assistant: "max", text: "x" }, failing), { kind: "error", message: "сеть недоступна" });
});
