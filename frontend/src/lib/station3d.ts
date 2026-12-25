// ANE-3D-02 — pure logic and data of the 3D station: camera presets and limits, model landmarks,
// what the clock and the ring should show (and how it is labelled), and the canvas drawings used
// as emissive textures. No three.js here, so everything is testable without WebGL.

import type { DeviceFace } from "./clock";
import type { PreviewFrame } from "./display";
import type { FreshnessKind } from "./freshness";
import { POSITIONS, type Rgb } from "./rgb";
import { glyph, SEGMENTS, type Segment } from "./segments";

/**
 * Landmarks measured from the owner's STL by frontend/tools/build-station-model.py (metres,
 * Y up, front +Z). The GLB carries the same values in scene extras; these are the fallback.
 */
export const LANDMARKS = {
  diameter: 0.097,
  height: 0.054,
  topPanelY: 0.05276,
  ringOuter: 0.00781,
  logoTopY: 0.05276,
};
export type Landmarks = typeof LANDMARKS;

export function landmarksFrom(extras: Record<string, unknown> | undefined): Landmarks {
  const n = (k: string, fallback: number) => (typeof extras?.[k] === "number" ? (extras[k] as number) : fallback);
  return {
    diameter: n("diameter_m", LANDMARKS.diameter),
    height: n("height_m", LANDMARKS.height),
    topPanelY: n("top_panel_y_m", LANDMARKS.topPanelY),
    ringOuter: n("ring_groove_outer_m", LANDMARKS.ringOuter),
    logoTopY: n("logo_top_y_m", LANDMARKS.logoTopY),
  };
}

/**
 * The LED clock window on the front. The STL has no display geometry (the LEDs sit behind the
 * fabric), so its size and place follow the real Mini 2: four 7-segment digits, centred, a little
 * below the middle of the fabric. Approximate — documented in docs/ANE-3D-02.md.
 */
export const DISPLAY = { centerY: 0.026, height: 0.020, angle: 0.060 / 0.04765 };

/* ---------- camera ---------- */

export type PresetId = "front" | "threeQuarter" | "top";
export interface Spherical { azimuth: number; polar: number; distance: number }

const deg = (d: number) => (d * Math.PI) / 180;
/** Orbit target: the middle of the speaker, slightly raised so the top ring stays in view. */
export const TARGET_Y = 0.027;
export const PRESETS: Record<PresetId, Spherical & { label: string }> = {
  front: { azimuth: 0, polar: deg(90), distance: 0.202, label: "Спереди" },
  threeQuarter: { azimuth: deg(12), polar: deg(65), distance: 0.205, label: "Три четверти" },
  top: { azimuth: 0, polar: deg(5), distance: 0.218, label: "Сверху" },
};
/** Default view: both the clock (front) and the small ring around the top Alice logo. */
export const DEFAULT_PRESET: PresetId = "threeQuarter";
/** Never below the table or past the zenith (no upside-down speaker). */
export const LIMITS = { minPolar: deg(5), maxPolar: deg(90), minDistance: 0.17, maxDistance: 0.32 };

/** Keep the full diameter in view when the card is narrower than it is tall. */
export function cameraFov(aspect: number): number {
  return (360 / Math.PI) * Math.atan(Math.tan(deg(16.25)) / Math.min(1, aspect));
}

export function clampSpherical(s: Spherical): Spherical {
  return {
    azimuth: s.azimuth,
    polar: Math.min(LIMITS.maxPolar, Math.max(LIMITS.minPolar, s.polar)),
    distance: Math.min(LIMITS.maxDistance, Math.max(LIMITS.minDistance, s.distance)),
  };
}

/** Camera position for a spherical view around the orbit target (three.js convention, +Z front). */
export function cameraPosition(s: Spherical): [number, number, number] {
  const c = clampSpherical(s);
  return [
    c.distance * Math.sin(c.polar) * Math.sin(c.azimuth),
    TARGET_Y + c.distance * Math.cos(c.polar),
    c.distance * Math.sin(c.polar) * Math.cos(c.azimuth),
  ];
}

/** Shortest-way interpolation between two views (azimuth wraps), eased. */
export function blendViews(a: Spherical, b: Spherical, t: number): Spherical {
  const k = t <= 0 ? 0 : t >= 1 ? 1 : t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2; // easeInOutCubic
  let dAz = (b.azimuth - a.azimuth) % (2 * Math.PI);
  if (dAz > Math.PI) dAz -= 2 * Math.PI;
  if (dAz < -Math.PI) dAz += 2 * Math.PI;
  return { azimuth: a.azimuth + dAz * k, polar: a.polar + (b.polar - a.polar) * k, distance: a.distance + (b.distance - a.distance) * k };
}

/* ---------- what the clock shows ---------- */

export type FaceSource = "device" | "device-stale" | "preview" | "unavailable";
export interface Face3D {
  segments: Set<Segment>[];
  upper: boolean;
  lower: boolean;
  minus: boolean;
  degree: boolean;
  /** 0..1 */
  brightness: number;
  source: FaceSource;
  label: string;
}

const segSet = (s: string) => new Set(Array.from(s).filter((c): c is Segment => (SEGMENTS as readonly string[]).includes(c)));

export function faceFromDevice(d: DeviceFace, stale: boolean): Face3D {
  return {
    segments: d.segments.slice(0, 4).map(segSet), upper: d.upper, lower: d.lower, minus: d.minus, degree: d.degree,
    brightness: d.brightness, source: stale ? "device-stale" : "device", label: d.label,
  };
}

export function faceFromPreview(f: PreviewFrame, brightness: number, label: string): Face3D {
  return {
    segments: f.cells.slice(0, 4).map((c) => glyph(c)), upper: f.upper, lower: f.lower, minus: f.minus, degree: f.degree,
    brightness, source: "preview", label,
  };
}

export const UNAVAILABLE_FACE: Face3D = {
  segments: [], upper: false, lower: false, minus: false, degree: false,
  brightness: 0, source: "unavailable", label: "нет чтения",
};

export const FACE_NOTE: Record<FaceSource, string> = {
  device: "Дисплей: прочитано с колонки",
  "device-stale": "Дисплей: последнее чтение, не текущее",
  preview: "Дисплей: предпросмотр Clock Studio",
  unavailable: "Дисплей: нет чтения с колонки",
};

/* ---------- what the ring shows ---------- */

export type RingSource = "device" | "preview";
export type RingKind = "device" | "device-stale" | "preview" | "demo" | "unknown";
export interface RingView { kind: RingKind; colors: Rgb[] | null; label: string }

/**
 * The ring never shows an invented state: in device mode only a real readback lights it (dimmed
 * when not current, unlit and "unknown" when there is none); preview mode shows RGB Studio's request
 * and says so.
 */
export function ringView(o: {
  source: RingSource; live: boolean; demo: boolean; device: Rgb[] | null; fresh: FreshnessKind | null; preview: Rgb[];
}): RingView {
  if (o.source === "preview") {
    return { kind: o.demo ? "demo" : "preview", colors: o.preview,
      label: o.demo ? "Кольцо: демо · предпросмотр RGB Studio" : "Кольцо: предпросмотр RGB Studio" };
  }
  if (o.demo) return { kind: "demo", colors: null, label: "Кольцо: демо · нет телеметрии" };
  if (!o.live) return { kind: "unknown", colors: null, label: "Кольцо: нет подключения" };
  if (o.device?.length !== POSITIONS || o.fresh === "offline" || o.fresh === "waiting" || o.fresh === null) {
    return { kind: "unknown", colors: null, label: o.fresh === "waiting" ? "Кольцо: жду чтение с колонки" : "Кольцо: нет текущего чтения" };
  }
  const lit = o.device.filter((c) => Math.max(c.r, c.g, c.b) > 0).length;
  const what = lit === 0 ? "погашено" : `горит (${lit} из ${o.device.length} позиций)`;
  return o.fresh === "stale"
    ? { kind: "device-stale", colors: o.device, label: `Кольцо колонки: ${what} · чтение устарело` }
    : { kind: "device", colors: o.device, label: `Кольцо колонки: ${what}` };
}

/* ---------- textures ---------- */

/**
 * Knit normal map (RGBA, tangent space): rows of slightly slanted loops, like the speaker's
 * fabric. Deterministic, tiles seamlessly. `cells` loops per row and column.
 */
export function knitTextureData(size = 256, cells = 16) {
  const normal = new Uint8Array(size * size * 4);
  const color = new Uint8Array(normal.length);
  const h = new Float32Array(size * size);
  const cell = size / cells;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const row = Math.floor(y / cell);
      const shift = (row % 2) * cell * 0.5; // brick offset between rows
      const u = (((x + shift) % cell) / cell) - 0.5;
      const v = ((y % cell) / cell) - 0.5;
      const slant = u + v * 0.35; // knit loops lean a little
      const d = Math.sqrt((slant * 1.6) ** 2 + (v * 1.15) ** 2);
      h[y * size + x] = Math.max(0, 1 - d * 1.7) ** 1.3;
    }
  }
  const at = (x: number, y: number) => h[((y + size) % size) * size + ((x + size) % size)]!;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * 2.2;
      const dy = (at(x, y + 1) - at(x, y - 1)) * 2.2;
      const len = Math.hypot(dx, dy, 1);
      const i = (y * size + x) * 4;
      normal[i] = Math.round(((-dx / len) * 0.5 + 0.5) * 255);
      normal[i + 1] = Math.round(((-dy / len) * 0.5 + 0.5) * 255);
      normal[i + 2] = Math.round(((1 / len) * 0.5 + 0.5) * 255);
      normal[i + 3] = 255;
      const yarn = Math.round(125 + 115 * h[y * size + x]!);
      color[i] = color[i + 1] = color[i + 2] = yarn;
      color[i + 3] = 255;
    }
  }
  return { normal, color };
}

// Seven-segment polygons in a 60×100 cell (same geometry as the 2D station and Clock Studio).
export const SEG_POLY: Record<Segment, [number, number][]> = {
  a: [[12, 6], [48, 6], [42, 13], [18, 13]],
  b: [[50, 8], [50, 46], [44, 42], [44, 14]],
  c: [[50, 54], [50, 92], [44, 86], [44, 58]],
  d: [[12, 94], [48, 94], [42, 87], [18, 87]],
  e: [[10, 54], [10, 92], [16, 86], [16, 58]],
  f: [[10, 8], [10, 46], [16, 42], [16, 14]],
  g: [[12, 50], [18, 45], [42, 45], [48, 50], [42, 55], [18, 55]],
};

/** Digit cells in a 1024×320 display texture: two pairs around the colon, degree after the last. */
export const CLOCK_TEX = { w: 1024, h: 320 };
export const DIGIT_X = [54, 250, 553, 749];
export const DIGIT_SCALE = 2.6; // 60×100 → 156×260
export const DIGIT_Y = 30;
export const COLON = { x: 480, upperY: 116, lowerY: 200, r: 15, minus: { x: 456, y: 153, w: 48, h: 14 } };
export const DEGREE = { x: 960, y: 52, r: 16 };

/**
 * Draw the LED display: white segments with a soft halo (light diffused through fabric).
 * Off segments are not drawn at all — behind the fabric an unlit LED is invisible.
 */
export function drawClock(ctx: CanvasRenderingContext2D, face: Face3D): void {
  ctx.clearRect(0, 0, CLOCK_TEX.w, CLOCK_TEX.h);
  const level = face.source === "device-stale" ? 0.35 : 1;
  const alpha = Math.max(0, Math.min(1, face.brightness)) * level;
  const shapes = () => {
    face.segments.forEach((lit, n) => {
      for (const s of SEGMENTS) {
        if (!lit.has(s)) continue;
        ctx.beginPath();
        SEG_POLY[s].forEach(([x, y], i) => {
          const px = DIGIT_X[n]! + x * DIGIT_SCALE;
          const py = DIGIT_Y + y * DIGIT_SCALE;
          if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        });
        ctx.closePath();
        ctx.fill();
      }
    });
    const dot = (y: number) => { ctx.beginPath(); ctx.arc(COLON.x, y, COLON.r, 0, Math.PI * 2); ctx.fill(); };
    if (face.upper) dot(COLON.upperY);
    if (face.lower) dot(COLON.lowerY);
    if (face.minus) ctx.fillRect(COLON.minus.x, COLON.minus.y, COLON.minus.w, COLON.minus.h);
    if (face.degree) {
      ctx.beginPath(); ctx.arc(DEGREE.x, DEGREE.y, DEGREE.r, 0, Math.PI * 2);
      ctx.lineWidth = 9; ctx.strokeStyle = "rgb(255,255,255)"; ctx.stroke();
    }
  };
  ctx.save();
  ctx.fillStyle = "rgb(225,232,255)";
  // Halo: the light spreading through the fabric.
  ctx.globalAlpha = alpha * 0.46;
  ctx.filter = "blur(8px)";
  shapes();
  // Core: the LED itself, slightly soft.
  ctx.globalAlpha = alpha;
  ctx.filter = "blur(2px)";
  ctx.fillStyle = "rgb(246,248,255)";
  shapes();
  ctx.restore();
}

/** Ring texture: square, centre = Alice logo; `extent` metres from centre to texture edge. */
export const RING_TEX = { size: 512 };

/**
 * The six positions as a smooth band in the groove around the logo (colours blend between
 * neighbouring positions, like light in a diffuser), plus a restrained glow on the panel.
 * Position 1 at the back (−Z), clockwise seen from above — the physical order is not verified.
 */
export function ringStops(colors: Rgb[]): { offset: number; color: string; alpha: number }[] {
  const stops = [];
  for (let i = 0; i <= POSITIONS; i++) {
    const c = colors[i % POSITIONS]!;
    const max = Math.max(c.r, c.g, c.b);
    const k = max ? 255 / max : 0;
    stops.push({
      offset: i / POSITIONS,
      color: `rgb(${Math.round(c.r * k)},${Math.round(c.g * k)},${Math.round(c.b * k)})`,
      alpha: (max / 255) * 0.88,
    });
  }
  return stops;
}

export const isDark = (colors: Rgb[] | null) => !colors || colors.every((c) => Math.max(c.r, c.g, c.b) === 0);
