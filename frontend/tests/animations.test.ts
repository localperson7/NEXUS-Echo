import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../src/App";
import { animationFrame, animationReducer, DEFAULT_ANIMATION } from "../src/lib/animations";
import { parseHash, routeById } from "../src/lib/nav";

test("preview effects produce only ring or clock frames", () => {
  const breath = animationFrame("breathe", 0);
  assert.equal(breath.category, "ring");
  if (breath.category !== "ring") return;
  assert.equal(breath.colors.length, 6);
  assert.notDeepEqual(animationFrame("breathe", 1000), breath);

  const rotate = animationFrame("rotate", 0);
  assert.equal(rotate.category, "ring");
  assert.notDeepEqual(animationFrame("rotate", 400), rotate);
  assert.notDeepEqual(rotate, breath);

  const clock = animationFrame("digits", 1000);
  assert.equal(clock.category, "clock");
  if (clock.category !== "clock") return;
  assert.deepEqual(clock.display.cells, ["1", "2", "0", "1"]);
  assert.equal(clock.display.colon, true);
  assert.deepEqual(animationFrame("digits", 10000), animationFrame("digits", 0));
});

test("stop freezes the frame, restart resumes, and selection or reset invalidates stale ticks", () => {
  let state = animationReducer(DEFAULT_ANIMATION, { type: "start", now: 1000 });
  const first = state.run!.id;
  state = animationReducer(state, { type: "tick", id: first, now: 1600 });
  assert.equal(state.elapsedMs, 600);

  state = animationReducer(state, { type: "stop" });
  assert.equal(state.run, null);
  assert.equal(state.elapsedMs, 600);
  assert.strictEqual(animationReducer(state, { type: "tick", id: first, now: 1900 }), state);

  state = animationReducer(state, { type: "start", now: 2200 });
  const second = state.run!.id;
  assert.strictEqual(animationReducer(state, { type: "tick", id: first, now: 2300 }), state);
  state = animationReducer(state, { type: "tick", id: second, now: 2600 });
  assert.equal(state.elapsedMs, 1000);

  state = animationReducer(state, { type: "select", effect: "digits" });
  assert.equal(state.effect, "digits");
  assert.equal(state.elapsedMs, 0);
  assert.equal(state.run, null);
  assert.strictEqual(animationReducer(state, { type: "tick", id: second, now: 2700 }), state);

  state = animationReducer(state, { type: "start", now: 3200 });
  const third = state.run!.id;
  state = animationReducer(state, { type: "reset" });
  assert.equal(state.run, null);
  assert.equal(state.elapsedMs, 0);
  assert.equal(state.effect, "digits");
  assert.strictEqual(animationReducer(state, { type: "tick", id: third, now: 4200 }), state);
});

test("Animation Library renders a static mock frame and honors reduced motion", (t) => {
  const route = routeById(parseHash("#/animations"));
  assert.deepEqual([route.id, route.group, route.stage], ["animations", "studio", "preview"]);
  let reduced = false;
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    location: { hash: "#/animations" },
    matchMedia: (query: string) => ({ matches: query.includes("prefers-reduced-motion") && reduced }),
  } });
  t.after(() => {
    if (priorWindow) Object.defineProperty(globalThis, "window", priorWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const normal = renderToStaticMarkup(createElement(App));
  assert.match(normal, /Локальный предпросмотр/);
  assert.match(normal, /Предпросмотр · Дыхание/);
  assert.match(normal, /role="img" aria-label="Демонстрационное кольцо"/);
  assert.match(normal, /role="status">Статичный кадр/);
  assert.match(normal, /type="button">Запустить<\/button>/);
  assert.doesNotMatch(normal, /Обновить статус|class="device-card"|class="segdisp"/);

  reduced = true;
  const noMotion = renderToStaticMarkup(createElement(App));
  assert.match(noMotion, /Статичный кадр · включено снижение движения/);
  assert.match(noMotion, /type="button" disabled="">Запустить<\/button>/);
});

test("catalog separates ANE effects, native Quasar animations and unverified ideas", async () => {
  const { ANIMATIONS, CATALOG, searchAnimations } = await import("../src/lib/animations");
  assert.ok(ANIMATIONS.length >= 4);
  assert.ok(CATALOG.some((c) => c.origin === "native" && c.category === "ring"));
  assert.ok(CATALOG.some((c) => c.origin === "idea"));
  assert.ok(CATALOG.every((c) => c.origin !== ("ane" as string)), "only ANE effects are previewable");
  assert.deepEqual(searchAnimations("радуг").effects.map((e) => e.id), ["rainbow"]);
  assert.deepEqual(searchAnimations("QUASAR").catalog.map((c) => c.origin), ["native", "native"]);
  assert.equal(searchAnimations("").effects.length, ANIMATIONS.length);
});

test("cycle duration stretches time and is clamped", () => {
  let state = animationReducer(DEFAULT_ANIMATION, { type: "duration", ms: 6000 });
  assert.equal(state.durationMs, 6000);
  assert.equal(animationReducer(state, { type: "duration", ms: 50 }).durationMs, 1000);
  assert.equal(animationReducer(state, { type: "duration", ms: 1e9 }).durationMs, 10000);
  // Twice the duration: the frame at 2 s equals the default-speed frame at 1 s.
  assert.deepEqual(animationFrame("breathe", 2000, 6000), animationFrame("breathe", 1000));
  state = animationReducer(state, { type: "reset" });
  assert.equal(state.durationMs, 6000, "reset keeps the chosen duration");
});
