import { useEffect, useMemo, useRef } from "react";

/**
 * The living mark of the Untitled series: ferrofluid brackets around an empty middle, in a 100 x 100 box.
 * The same tables live in _brand/tools/mark.py. A spike is [position along the outer contour, half width, length, tilt].
 */
type Spike = readonly [number, number, number, number];
type Point = readonly [number, number];
type Pulse = { time: number; pointer: Point; near: number; burst: number };

const mirror = (half: Spike[]) =>
  [...half].reverse().map(([s, w, l, t]): Spike => [104 - s, w, l, -t]);
const top: Spike[] = [
  [4.6, 2.6, 1.6, 0],
  [10, 2.8, 4.4, 4],
  [17, 3.6, 8.2, -4],
  [22, 4, 11.2, 0],
  [29, 3.2, 9.6, 10],
  [35.2, 2.7, 3, 0],
  [40.6, 3, 12.2, 3],
  [46.6, 2.6, 2.6, 0],
];
const bold: Spike[] = [
  [12, 4.4, 6.2, 0],
  [22, 5.4, 11.5, 0],
  [37.5, 5.2, 11, 0],
];
const FULL = [...top, [52, 2.6, 3.4, 0] as Spike, ...mirror(top)];
const COMPACT = [...bold, ...mirror(bold)];
const at = (s: number): Point =>
  s <= 22 ? [39 - s, 20] : s <= 82 ? [17, s - 2] : [s - 65, 80];
const normal = (s: number) =>
  s === 22 ? -135 : s === 82 ? 135 : s < 22 ? -90 : s < 82 ? 180 : 90;
const put = (list: number[]) => list.map((n) => n.toFixed(2)).join(" ");

export function brackets(table: Spike[], pulse?: Pulse) {
  let d = "";
  for (const right of [false, true]) {
    const flip = (p: Point): Point => (right ? [100 - p[0], p[1]] : p);
    d += right
      ? "M61 20H83V80H61V71.5H75V28.5H61Z"
      : "M39 20H17V80H39V71.5H25V28.5H39Z";
    table.forEach(([s, w, base, tilt], i) => {
      const a = flip(at(s - w)),
        c = flip(at(s)),
        b = flip(at(s + w));
      let k = 1;
      if (pulse) {
        const seed = i + (right ? 7.3 : 0),
          far = (c[0] - pulse.pointer[0]) ** 2 + (c[1] - pulse.pointer[1]) ** 2;
        k +=
          0.085 * Math.sin(pulse.time * 1.7 + seed * 1.9) +
          0.045 * Math.sin(pulse.time * 2.9 + seed * 4.1) +
          pulse.near * 0.62 * Math.exp(-far / 620) +
          pulse.burst * (0.55 + 0.3 * Math.sin(seed * 2.3 + pulse.time * 24));
      }
      const deg = normal(s) + tilt,
        t = ((right ? 180 - deg : deg) * Math.PI) / 180,
        dx = Math.cos(t),
        dy = Math.sin(t),
        l = base * k;
      let px = -dy,
        py = dx;
      if ((a[0] - b[0]) * px + (a[1] - b[1]) * py < 0) {
        px = -px;
        py = -py;
      }
      const knee = (p: Point) => [
        p[0] * 0.42 + c[0] * 0.58 + dx * l * 0.3,
        p[1] * 0.42 + c[1] * 0.58 + dy * l * 0.3,
      ];
      const x = c[0] + dx * l,
        y = c[1] + dy * l,
        r = Math.min(0.55, l * 0.18);
      d +=
        `M${put([...a])}Q${put([...knee(a), x + px * r - dx * r, y + py * r - dy * r])}` +
        `Q${put([x, y, x - px * r - dx * r, y - py * r - dy * r])}Q${put([...knee(b), ...b])}L${put([...c])}Z`;
    });
  }
  return d;
}

/** Spikes breathe while the mark is on screen, lean out toward the pointer and flare when pressed. */
export function BrandMark({
  size,
  glyph = false,
}: {
  size: number;
  glyph?: boolean;
}) {
  const svg = useRef<SVGSVGElement>(null),
    path = useRef<SVGPathElement>(null);
  const table = size < 44 ? COMPACT : FULL;
  const still = useMemo(() => brackets(table), [table]);
  useEffect(() => {
    const node = svg.current!,
      shape = path.current!;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const pulse = {
      time: 0,
      pointer: [50, 50] as Point,
      near: 0,
      burst: 0,
    };
    let raf = 0,
      last = 0,
      wanted = 0,
      awake = 0;
    const frame = (now: number) => {
      raf = 0;
      if (document.hidden) return;
      // breathes for a while after the last touch, then comes to rest: no frames, no CPU
      if (now < awake) raf = requestAnimationFrame(frame);
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      pulse.time += dt;
      pulse.near += (wanted - pulse.near) * (1 - Math.exp(-dt * 11));
      pulse.burst *= Math.exp(-dt * 5.2);
      shape.setAttribute("d", brackets(table, pulse));
    };
    const wake = () => {
      awake = performance.now() + 5000;
      if (raf || document.hidden) return;
      raf = requestAnimationFrame((now) => {
        last = now;
        frame(now);
      });
    };
    const move = (e: PointerEvent) => {
      wake();
      const box = node.getBoundingClientRect(),
        x = e.clientX - box.left - box.width / 2,
        y = e.clientY - box.top - box.height / 2,
        far = Math.hypot(x, y),
        k = 50 / Math.max(box.width / 2, far, 1);
      wanted = Math.max(0, 1 - far / Math.max(110, box.width * 2.4));
      pulse.pointer = [50 + x * k, 50 + y * k];
    };
    const press = () => {
      pulse.burst = 1;
      wake();
    };
    wake();
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pointermove", move, { passive: true });
    node.addEventListener("pointerdown", press);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", move);
      document.removeEventListener("visibilitychange", wake);
      node.removeEventListener("pointerdown", press);
    };
  }, [table]);
  return (
    <svg
      ref={svg}
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden="true"
      className="brand__mark"
    >
      <path ref={path} d={still} fill="currentColor" />
      {glyph && (
        <>
          <path
            d="M35 46.5v7M42.5 40.5v19M50 34v32M57.5 40.5v19M65 46.5v7"
            fill="none"
            stroke="currentColor"
            strokeWidth="4"
            strokeLinecap="round"
          />
        </>
      )}
    </svg>
  );
}
