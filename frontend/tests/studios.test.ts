import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHash, ROUTES } from "../src/lib/nav";
import { frame, hexToRgb, hsv, PRESETS } from "../src/lib/rgb";
import { glyph, timeCells, toCells } from "../src/lib/segments";

test("seven-segment glyphs", () => {
  assert.deepEqual([...glyph("8")].sort(), ["a", "b", "c", "d", "e", "f", "g"]);
  assert.deepEqual([...glyph("1")].sort(), ["b", "c"]);
  assert.deepEqual([...glyph("h")].sort(), [...glyph("H")].sort());
  assert.deepEqual([...glyph("@")], ["g"], "unsupported → dash");
});

test("time and text cells are always 4 wide", () => {
  const d = new Date(2026, 0, 1, 7, 5);
  assert.deepEqual(timeCells(d, false), ["0", "7", "0", "5"]);
  assert.deepEqual(timeCells(d, true), [" ", "7", "0", "5"]);
  assert.deepEqual(timeCells(new Date(2026, 0, 1, 0, 0), true), ["1", "2", "0", "0"]);
  assert.deepEqual(toCells("hi"), [" ", " ", "H", "I"]);
  assert.deepEqual(toCells("abcdef"), ["A", "B", "C", "D"]);
});

test("rgb frames are deterministic, sized and in range for every preset", () => {
  for (const p of PRESETS) {
    const a = frame({ preset: p.id, t: 1.234, ledCount: 16 });
    const b = frame({ preset: p.id, t: 1.234, ledCount: 16 });
    assert.equal(a.length, 16);
    assert.deepEqual(a, b);
    for (const c of a) for (const v of [c.r, c.g, c.b]) assert.ok(Number.isInteger(v) && v >= 0 && v <= 255);
  }
});

test("brightness 0 turns every LED off", () => {
  for (const p of PRESETS) {
    assert.ok(frame({ preset: p.id, t: 3, brightness: 0 }).every((c) => c.r + c.g + c.b === 0));
  }
});

test("colour helpers", () => {
  assert.deepEqual(hsv(0, 1, 1), { r: 255, g: 0, b: 0 });
  assert.deepEqual(hsv(120, 1, 1), { r: 0, g: 255, b: 0 });
  assert.deepEqual(hexToRgb("#22d3ee"), { r: 0x22, g: 0xd3, b: 0xee });
  assert.deepEqual(hexToRgb("nope"), { r: 139, g: 92, b: 246 });
});

test("hash routing falls back to the dashboard", () => {
  assert.equal(parseHash("#/rgb"), "rgb");
  assert.equal(parseHash("#/clock?x=1"), "clock");
  assert.equal(parseHash("#/does-not-exist"), "dashboard");
  assert.equal(parseHash(""), "dashboard");
  assert.equal(new Set(ROUTES.map((r) => r.id)).size, ROUTES.length);
});
