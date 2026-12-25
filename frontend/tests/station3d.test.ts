import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Box3, Mesh, PerspectiveCamera, Vector3 } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { Station3D } from "../src/components/Station3D";
import { DEFAULT_DISPLAY, displayFrame } from "../src/lib/display";
import { DEFAULT_RING_PREVIEW, parseRingPreview, previewShown } from "../src/lib/ringPreview";
import {
  blendViews, cameraFov, cameraPosition, DEFAULT_PRESET, drawClock, faceFromDevice, faceFromPreview,
  isDark, LANDMARKS, LIMITS, PRESETS, ringStops, ringView, TARGET_Y,
} from "../src/lib/station3d";

const off = Array.from({ length: 6 }, () => ({ r: 0, g: 0, b: 0 }));
const preview = previewShown(DEFAULT_RING_PREVIEW);

test("device RGB follows six readback values and remains black when switched off", () => {
  const base = { source: "device", fresh: "live", live: true, demo: false, device: off, preview } as const;
  const reading = ringView(base);
  assert.equal(reading.kind, "device");
  assert.ok(isDark(reading.colors));
  assert.match(reading.label, /погашено/);
  assert.ok(ringStops(off).every((p) => p.alpha === 0));
  assert.equal(ringView({ ...base, fresh: "stale", device: preview }).kind, "device-stale");
  assert.equal(ringView({ ...base, fresh: "offline", device: preview }).colors, null);
  assert.equal(ringView({ ...base, device: off.slice(0, 5) }).colors, null);
  assert.equal(ringView({ ...base, source: "preview" }).colors, preview);
  assert.equal(ringView({ ...base, demo: true, live: false, device: preview }).colors, null);
  const demo = ringView({ ...base, demo: true, live: false, source: "preview" });
  assert.equal(demo.kind, "demo");
  assert.equal(demo.colors, preview);
  const stops = ringStops(preview);
  assert.equal(stops.length, 7);
  assert.equal(stops.at(-1)?.offset, 1);
  assert.equal(stops[0]?.color, stops.at(-1)?.color);
});

test("the RGB Studio request keeps position order and brightness when read by the Dashboard", () => {
  const p = parseRingPreview({
    mode: "positions", percent: 50,
    positions: ["#ff0000", "#00ff00", "#0000ff", "#000000", "#cccccc", "#ffffff"],
  });
  assert.deepEqual(previewShown(p), [
    { r: 128, g: 0, b: 0 }, { r: 0, g: 128, b: 0 }, { r: 0, g: 0, b: 128 },
    { r: 0, g: 0, b: 0 }, { r: 102, g: 102, b: 102 }, { r: 128, g: 128, b: 128 },
  ]);
});

test("clock maps four digits, independent colon dots, minus, degree and zero brightness", () => {
  const face = faceFromDevice({
    label: "12.35", segments: ["bc", "abdeg", "abcdg", "acdfg"], brightness: 0.8,
    colon: false, upper: true, lower: false, minus: true, degree: true,
  }, true);
  assert.deepEqual(face.segments.map((s) => [...s].join("")), ["bc", "abdeg", "abcdg", "acdfg"]);
  assert.equal(face.source, "device-stale");
  const settings = { ...DEFAULT_DISPLAY, mode: "text", text: "1235", brightness: 0,
    indicators: { upper: false, lower: true, minus: false, degree: false } } as const;
  const local = faceFromPreview(displayFrame(settings, new Date()), settings.brightness, "предпросмотр");
  assert.equal(local.lower, true);
  assert.equal(local.upper, false);
  assert.equal(local.source, "preview");
  const circles: number[] = [];
  const alpha: number[] = [];
  let minus = 0;
  let degree = 0;
  const ctx = {
    clearRect() {}, save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {},
    globalAlpha: 0, fill() { alpha.push(this.globalAlpha); }, arc(_x: number, y: number) { circles.push(y); },
    fillRect() { minus++; }, stroke() { degree++; },
  };
  drawClock(ctx as unknown as CanvasRenderingContext2D, face);
  assert.equal(new Set(circles).size, 2); // upper dot and degree only
  assert.equal(minus, 2); // halo and core
  assert.equal(degree, 2);
  assert.ok(alpha.every((value) => value > 0 && value <= 0.8 * 0.35));
  alpha.length = circles.length = 0;
  drawClock(ctx as unknown as CanvasRenderingContext2D, local);
  assert.ok(alpha.every((value) => value === 0));
  assert.equal(new Set(circles).size, 1);
});

test("camera presets face the clock and top and transitions wrap the short way", () => {
  assert.equal(DEFAULT_PRESET, "threeQuarter");
  const front = cameraPosition(PRESETS.front);
  assert.equal(front[0], 0);
  assert.ok(Math.abs(front[1] - TARGET_Y) < 1e-10 && front[2] > 0);
  const top = cameraPosition(PRESETS.top);
  assert.ok(top[1] - TARGET_Y > 10 * top[2]);
  const quarter = cameraPosition(PRESETS.threeQuarter);
  assert.ok(quarter[0] > 0 && quarter[1] > TARGET_Y && quarter[2] > 0);
  const a = { ...PRESETS.front, azimuth: Math.PI - 0.05 };
  const b = { ...PRESETS.top, azimuth: -Math.PI + 0.05 };
  assert.ok(Math.abs(blendViews(a, b, 0.5).azimuth - Math.PI) < 1e-10);
  const bounded = cameraPosition({ azimuth: 0, polar: Math.PI, distance: 99 });
  assert.ok(Math.abs(bounded[2] - LIMITS.maxDistance) < 1e-10);
  assert.ok(Math.abs(bounded[1] - TARGET_Y) < 1e-10);
});

test("3D clock receives the same manual indicator frame as Clock Studio in non-text modes", () => {
  const settings = { ...DEFAULT_DISPLAY, mode: "date", indicatorsManual: true,
    indicators: { upper: true, lower: false, minus: true, degree: true } } as const;
  const frame = displayFrame(settings, new Date(2026, 10, 28, 12, 35, 1));
  const face = faceFromPreview(frame, settings.brightness, "дата");
  assert.deepEqual(frame.cells, ["2", "8", "1", "1"]);
  assert.deepEqual({ upper: face.upper, lower: face.lower, minus: face.minus, degree: face.degree }, settings.indicators);
});

test("the SVG placeholder distinguishes unavailable device telemetry from local demo", () => {
  const unavailable = renderToStaticMarkup(createElement(Station3D, { mood: "offline", live: true, demo: false }));
  assert.match(unavailable, /<svg/);
  assert.match(unavailable, /data-face="unavailable"/);
  assert.doesNotMatch(unavailable, /st-seg--on|st-ring__led/);
  const demo = renderToStaticMarkup(createElement(Station3D, { mood: "idle", live: false, demo: true }));
  assert.match(demo, /data-face="preview"/);
  assert.match(demo, /data-ring="demo"/);
  assert.match(demo, /нет телеметрии/);
});

test("camera framing fits the shell for narrow mobile and wide desktop cards", () => {
  for (const aspect of [0.7, 1, 1.6]) {
    const camera = new PerspectiveCamera(cameraFov(aspect), aspect, 0.01, 2);
    for (const view of Object.values(PRESETS)) {
      camera.position.set(...cameraPosition(view));
      camera.lookAt(0, TARGET_Y, 0);
      camera.updateMatrixWorld();
      for (let i = 0; i < 48; i++) {
        const angle = i * Math.PI / 24;
        for (const y of [0, LANDMARKS.height]) {
          const radius = LANDMARKS.diameter / 2;
          const point = new Vector3(radius * Math.sin(angle), y, radius * Math.cos(angle)).project(camera);
          assert.ok(Math.abs(point.x) < 1 && Math.abs(point.y) < 1);
        }
      }
    }
  }
});

const MODEL = new URL("../assets/models/station-mini2.glb", import.meta.url);

test("Three.js parses the quantized GLB with valid indices and nominal proportions", { skip: !existsSync(MODEL) && "the model is not in this copy" }, async () => {
  const bytes = await readFile(MODEL);
  assert.equal(bytes.toString("ascii", 0, 4), "glTF");
  assert.equal(bytes.readUInt32LE(4), 2);
  assert.equal(bytes.readUInt32LE(8), bytes.length);
  const array = Uint8Array.from(bytes).buffer;
  const { scene } = await new GLTFLoader().parseAsync(array, "");
  const counts: Record<string, number> = {};
  scene.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    const geometry = object.geometry;
    const index = geometry.index!;
    const { position, normal } = geometry.attributes;
    assert.equal(normal!.count, position!.count);
    assert.ok(index.array.every((value: number) => value < position!.count));
    assert.equal(index.count % 3, 0);
    counts[object.name] = index.count / 3;
    if (object.name === "fabric") assert.equal(geometry.attributes.uv?.count, position!.count);
  });
  assert.deepEqual(Object.keys(counts).sort(), ["bottom", "fabric", "recess", "seal", "tag", "top"]);
  assert.ok(Object.values(counts).reduce((sum, count) => sum + count, 0) < 90_000);
  const size = new Box3().setFromObject(scene).getSize(new Vector3());
  assert.ok(Math.abs(size.y - 0.054) < 0.00001);
  assert.ok(Math.abs(size.x - 0.097) < 0.001);
  assert.ok(size.z > 0.095 && size.z < 0.100);
});
