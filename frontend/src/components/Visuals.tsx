import { useId } from "react";
import { sparkPath, type Point } from "../lib/history";

/* ---------- Sparkline: session history only ---------- */

export function Sparkline({ points, max, min = 0, label }: { points: readonly Point[]; max?: number; min?: number; label: string }) {
  const id = useId().replace(/:/g, "");
  const line = sparkPath(points, 120, 32, min, max);
  if (!line) return <span className="spark spark--empty" aria-hidden="true" />;
  return (
    <svg className="spark" viewBox="0 0 120 34" preserveAspectRatio="none" role="img" aria-label={label}>
      <defs>
        <linearGradient id={`${id}-fill`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" className="spark__fill-top" />
          <stop offset="1" className="spark__fill-bottom" />
        </linearGradient>
      </defs>
      <path d={`${line} L120 34 L0 34 Z`} fill={`url(#${id}-fill)`} />
      <path className="spark__line" d={line} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/* ---------- Cover placeholder: Spotiya 0.10.1 exposes no artwork ---------- */

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/**
 * Abstract, deterministic artwork derived from the track name — decoration that
 * makes tracks distinguishable, never a guess at the real cover.
 */
export function CoverArt({ seed, className = "" }: { seed: string; className?: string }) {
  const id = useId().replace(/:/g, "");
  const h = hash(seed || "ane");
  const palette = h % 4;
  const cx = 30 + (h >> 3) % 40;
  const cy = 30 + (h >> 9) % 40;
  const r = 26 + (h >> 15) % 18;
  return (
    <svg className={`cover cover--p${palette} ${className}`} viewBox="0 0 100 100" aria-hidden="true">
      <defs>
        <radialGradient id={`${id}-a`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" className="cover__a" />
          <stop offset="1" className="cover__a cover__fade" />
        </radialGradient>
        <radialGradient id={`${id}-b`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" className="cover__b" />
          <stop offset="1" className="cover__b cover__fade" />
        </radialGradient>
      </defs>
      <rect className="cover__base" width="100" height="100" />
      <circle cx={cx} cy={cy} r={r + 22} fill={`url(#${id}-a)`} />
      <circle cx={100 - cy} cy={100 - cx / 2} r={r + 10} fill={`url(#${id}-b)`} />
      {[44, 34, 24, 14].map((ring) => (
        <circle key={ring} className="cover__groove" cx="50" cy="50" r={ring} />
      ))}
      <circle className="cover__label" cx="50" cy="50" r="7" />
    </svg>
  );
}
