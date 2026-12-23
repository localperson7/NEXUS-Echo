import { useEffect, useId, useRef, useState } from "react";
import type { DeviceFace } from "../lib/clock";
import { describePreview, displayFrame, useDisplay } from "../lib/display";
import { glyph, SEGMENTS, type Segment } from "../lib/segments";

/*
 * Yandex Station Mini 2 with clock (YNDX-00020), drawn in code.
 *
 * Proportions follow the official spec: Ø 97 mm × 54 mm, seen from ~18° above.
 * Fabric sides, a matte top panel with the light ring along its edge and the
 * volume / Alice / microphone buttons, and the front display: four
 * seven-segment digits of white LEDs behind the fabric. The display shows
 * exactly what Clock Studio has selected; the ring only lights for states the
 * real ring has (red blink — no connection, green arc — volume change).
 */

export type StationMood = "online" | "playing" | "offline" | "idle";

// Seven-segment polygons in a 60×100 cell (same geometry as Clock Studio).
const SEG_PATH: Record<Segment, string> = {
  a: "M12 6 L48 6 L42 13 L18 13 Z",
  b: "M50 8 L50 46 L44 42 L44 14 Z",
  c: "M50 54 L50 92 L44 86 L44 58 Z",
  d: "M12 94 L48 94 L42 87 L18 87 Z",
  e: "M10 54 L10 92 L16 86 L16 58 Z",
  f: "M10 8 L10 46 L16 42 L16 14 Z",
  g: "M12 50 L18 45 L42 45 L48 50 L42 55 L18 55 Z",
};

// Geometry in the 400×340 viewBox.
const CX = 200;
const RX = 150; // radius of the housing
const RY = 46; // ≈ RX · sin 18°
const TOP = 96; // centre of the top ellipse
const BOTTOM = 250; // centre of the bottom ellipse (54/97 of the diameter, foreshortened)
const SIDE = `M${CX - RX} ${TOP} V${BOTTOM} A${RX} ${RY} 0 0 0 ${CX + RX} ${BOTTOM} V${TOP} Z`;

// Digits sit on a curved surface: the outer ones are a touch narrower and higher.
const CELLS = [
  { x: -80, dy: -2.6, sx: 0.93 },
  { x: -45, dy: -0.6, sx: 0.985 },
  { x: 17, dy: -0.6, sx: 0.985 },
  { x: 52, dy: -2.6, sx: 0.93 },
];
const CELL_SCALE = 0.47; // 60×100 → ~28×47

function Digit({ lit, x, dy, sx }: { lit: Set<Segment>; x: number; dy: number; sx: number }) {
  const w = 60 * CELL_SCALE;
  return (
    <g transform={`translate(${x + (w * (1 - sx)) / 2} ${dy}) scale(${CELL_SCALE * sx} ${CELL_SCALE})`}>
      {SEGMENTS.map((s) => (
        <path key={s} d={SEG_PATH[s]} className={lit.has(s) ? "st-seg st-seg--on" : "st-seg"} />
      ))}
    </g>
  );
}

/** Ticks every second while the display shows time (for the colon), never otherwise. */
function useClock(active: boolean) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!active) return;
    let id: ReturnType<typeof setTimeout>;
    const tick = () => {
      const d = new Date();
      setNow(d);
      id = setTimeout(tick, 1000 - d.getMilliseconds() + 5);
    };
    tick();
    return () => clearTimeout(id);
  }, [active]);
  return now;
}

/** True for 2.5 s after the reported volume changes, like the real ring. */
function useVolumeFlash(volume: number | null) {
  const prev = useRef(volume);
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    const before = prev.current;
    prev.current = volume;
    if (volume === null || before === null || before === volume) return;
    setFlash(true);
    const id = setTimeout(() => setFlash(false), 2500);
    return () => clearTimeout(id);
  }, [volume]);
  return flash;
}

const MOOD_LABEL: Record<StationMood, string> = {
  online: "колонка в сети",
  playing: "играет музыка",
  offline: "колонка не отвечает, кольцо мигает красным",
  idle: "нет данных о колонке",
};

export function Station({ mood, volume = null, device = null, stale = null }: {
  mood: StationMood;
  volume?: number | null;
  /** When given, the display shows exactly these segments (confirmed device state), not the preview. */
  device?: DeviceFace | null;
  /** The device reading is not current: drawn dimmed and labelled with its time. */
  stale?: string | null;
}) {
  const id = useId().replace(/:/g, "");
  const u = (name: string) => `url(#${id}-${name})`;
  const settings = useDisplay();
  // Re-render each second while the preview changes with time (clock, timer, date at midnight).
  const now = useClock(!device && settings.mode !== "text" && settings.mode !== "temp");
  const preview = displayFrame(settings, now);
  const lit: Set<Segment>[] = device
    ? device.segments.map((s) => new Set(Array.from(s).filter((c): c is Segment => (SEGMENTS as readonly string[]).includes(c))))
    : preview.cells.map((ch) => glyph(ch));
  // Upper colon dot = PLUS2, lower = PLUS1 (see lib/indicators.ts for where that comes from).
  const ind = device
    ? { upper: device.upper, lower: device.lower, minus: device.minus, degree: device.degree }
    : { upper: preview.upper, lower: preview.lower, minus: preview.minus, degree: preview.degree };
  const brightness = device ? device.brightness : settings.brightness;
  const shown = device ? device.label : describePreview(settings, preview);
  const flash = useVolumeFlash(volume);
  const ring = flash ? "volume" : mood === "offline" ? "alert" : "off";
  const level = Math.max(4, Math.min(100, volume ?? 0));
  const ledOpacity = (0.28 + 0.72 * brightness) * (mood === "idle" ? 0.85 : 1);

  return (
    <svg
      className={`station station--${mood} station--${settings.body} station--ring-${ring}${device && stale ? " station--stale" : ""}`}
      viewBox="28 36 344 300"
      role="img"
      aria-label={`Станция Мини 2 с часами: на дисплее ${shown}${device ? (stale ? ` (${stale})` : " (прочитано с колонки)") : ""}, ${MOOD_LABEL[mood]}`}
    >
      <defs>
        {/* side: key light from the upper left, rim light on the right */}
        <linearGradient id={`${id}-side`} x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" className="st-side-0" />
          <stop offset="0.16" className="st-side-1" />
          <stop offset="0.36" className="st-side-2" />
          <stop offset="0.68" className="st-side-3" />
          <stop offset="0.95" className="st-side-4" />
          <stop offset="1" className="st-side-5" />
        </linearGradient>
        {/* contact shadow under the rounded shoulder and near the desk */}
        <linearGradient id={`${id}-ao`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" className="st-ao st-ao--top" />
          <stop offset="0.3" className="st-ao st-ao--clear" />
          <stop offset="0.8" className="st-ao st-ao--clear" />
          <stop offset="1" className="st-ao st-ao--bottom" />
        </linearGradient>
        <radialGradient id={`${id}-lid`} cx="0.38" cy="0.3" r="0.8">
          <stop offset="0" className="st-lid-0" />
          <stop offset="0.6" className="st-lid-1" />
          <stop offset="1" className="st-lid-2" />
        </radialGradient>
        <linearGradient id={`${id}-shoulder`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" className="st-shoulder-0" />
          <stop offset="1" className="st-shoulder-1" />
        </linearGradient>
        <radialGradient id={`${id}-shadow`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" className="st-shadow-0" />
          <stop offset="1" className="st-shadow-1" />
        </radialGradient>
        <radialGradient id={`${id}-spill`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0.55" className="st-spill-0" />
          <stop offset="0.86" className="st-spill-1" />
          <stop offset="1" className="st-spill-2" />
        </radialGradient>
        {/* knitted fabric: offset rows of tiny loops */}
        <pattern id={`${id}-knit`} width="4" height="3.4" patternUnits="userSpaceOnUse">
          <rect className="st-knit" x="0.3" y="0.3" width="1.5" height="1.2" rx="0.6" />
          <rect className="st-knit" x="2.3" y="2" width="1.5" height="1.2" rx="0.6" />
          {/* lit top edge of each loop: makes the weave read as fabric, not a dot grid */}
          <rect className="st-knit-hi" x="0.5" y="0.1" width="1.1" height="0.45" rx="0.22" />
          <rect className="st-knit-hi" x="2.5" y="1.8" width="1.1" height="0.45" rx="0.22" />
        </pattern>
        <filter id={`${id}-grain`} x="0" y="0" width="100%" height="100%">
          <feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" seed="7" />
          <feColorMatrix type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0.5 0 0 0 -0.12" />
        </filter>
        {/* LEDs seen through the fabric: a soft core and a wide halo */}
        <filter id={`${id}-led`} x="-30%" y="-40%" width="160%" height="180%">
          <feGaussianBlur in="SourceGraphic" stdDeviation="0.6" result="core" />
          <feGaussianBlur in="SourceGraphic" stdDeviation="5.5" result="halo" />
          <feMerge>
            <feMergeNode in="halo" />
            <feMergeNode in="core" />
          </feMerge>
        </filter>
        <filter id={`${id}-glow`} x="-20%" y="-60%" width="140%" height="220%">
          <feGaussianBlur stdDeviation="3" result="b" />
          <feMerge>
            <feMergeNode in="b" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
        <filter id={`${id}-soft`} x="-20%" y="-50%" width="140%" height="200%">
          <feGaussianBlur stdDeviation="9" />
        </filter>
        <clipPath id={`${id}-sideclip`}>
          <path d={SIDE} />
        </clipPath>
      </defs>

      {/* desk: soft contact shadow and, while music plays, sound rings */}
      <ellipse cx={CX} cy={BOTTOM + 30} rx={RX + 40} ry={RY + 6} fill={u("shadow")} />
      <ellipse className="st-ripple" cx={CX} cy={BOTTOM + 4} rx={RX + 14} ry={RY + 5} />
      <ellipse className="st-ripple st-ripple--2" cx={CX} cy={BOTTOM + 4} rx={RX + 14} ry={RY + 5} />

      {/* fabric side */}
      <path d={SIDE} fill={u("side")} />
      <g clipPath={u("sideclip")}>
        {/* front display */}
        <g className="st-display" transform={`translate(${CX} 186)`} opacity={ledOpacity} filter={u("led")}>
          {lit.map((segs, n) => <Digit key={n} lit={segs} {...CELLS[n]!} />)}
          <circle className={ind.upper ? "st-colon st-colon--on" : "st-colon"} data-led="PLUS2" cx="0" cy="14.5" r="2.7" />
          <circle className={ind.lower ? "st-colon st-colon--on" : "st-colon"} data-led="PLUS1" cx="0" cy="32" r="2.7" />
          {/* minus between the dots (Quasar builds '+' from both dots and it), degree after the last digit */}
          <rect className={ind.minus ? "st-extra st-extra--on" : "st-extra"} data-led="MINUS" x="-5" y="21.9" width="10" height="2.8" rx="1.4" />
          <circle className={ind.degree ? "st-extra st-extra--ring st-extra--on" : "st-extra st-extra--ring"} data-led="DEGREE" cx="88" cy="5" r="3" />
        </g>
        <rect x={CX - RX} y={TOP} width={RX * 2} height={BOTTOM - TOP + RY} fill={u("knit")} />
        <rect x={CX - RX} y={TOP} width={RX * 2} height={BOTTOM - TOP + RY} filter={u("grain")} />
        <rect x={CX - RX} y={TOP} width={RX * 2} height={BOTTOM - TOP + RY} fill={u("ao")} />
      </g>
      <path className="st-hem" d={`M${CX - RX} ${BOTTOM} A${RX} ${RY} 0 0 0 ${CX + RX} ${BOTTOM}`} />

      {/* rounded shoulder and the top panel */}
      <ellipse cx={CX} cy={TOP} rx={RX} ry={RY} fill={u("shoulder")} />
      <ellipse cx={CX} cy={TOP - 1.5} rx={RX - 7} ry={RY - 2.4} fill={u("lid")} />
      <path className="st-lip" d={`M${CX - RX + 7} ${TOP - 1.5} A${RX - 7} ${RY - 2.4} 0 0 0 ${CX + RX - 7} ${TOP - 1.5}`} />

      {/* light ring along the edge of the top panel */}
      <ellipse className="st-ring-spill" cx={CX} cy={TOP - 2} rx={RX - 14} ry={RY - 5} fill={u("spill")} />
      <ellipse className="st-ring-groove" cx={CX} cy={TOP - 2} rx={RX - 19} ry={RY - 6.2} />
      <g className="st-ring" filter={u("glow")}>
        <ellipse className="st-ring__arc" cx={CX} cy={TOP - 2} rx={RX - 19} ry={RY - 6.2} pathLength={100}
          strokeDasharray={ring === "volume" ? `${level} 100` : undefined} />
      </g>
      <ellipse className="st-ring-halo" cx={CX} cy={TOP - 12} rx={RX - 10} ry={RY - 2} filter={u("soft")} />

      {/* buttons printed on the top panel, drawn top-down and foreshortened */}
      <g className="st-keys" transform={`translate(${CX} ${TOP - 2}) scale(1 ${RY / RX})`}>
        <rect x="-82" y="-2" width="20" height="4" rx="2" />
        <rect x="62" y="-2" width="20" height="4" rx="2" />
        <rect x="70" y="-12" width="4" height="24" rx="2" />
        <circle className="st-keys__alice" cx="0" cy="0" r="10" />
        <g transform="translate(0 -64)">
          <rect x="-4" y="-10" width="8" height="14" rx="4" />
          <path className="st-keys__line" d="M-8 0 a8 8 0 0 0 16 0 M0 8 v5" />
        </g>
      </g>
    </svg>
  );
}
