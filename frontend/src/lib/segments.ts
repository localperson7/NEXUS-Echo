// Seven-segment encoding for the LOCAL Clock Studio preview.
// Bit order: a b c d e f g  (a = top, then clockwise, g = middle).
// This is a rendering helper only — nothing here talks to the speaker.

export const SEGMENTS = ["a", "b", "c", "d", "e", "f", "g"] as const;
export type Segment = (typeof SEGMENTS)[number];

const GLYPHS: Record<string, string> = {
  "0": "abcdef",
  "1": "bc",
  "2": "abdeg",
  "3": "abcdg",
  "4": "bcfg",
  "5": "acdfg",
  "6": "acdefg",
  "7": "abc",
  "8": "abcdefg",
  "9": "abcdfg",
  A: "abcefg",
  B: "cdefg",
  C: "adef",
  D: "bcdeg",
  E: "adefg",
  F: "aefg",
  H: "bcefg",
  I: "ef",
  J: "bcde",
  L: "def",
  N: "ceg",
  O: "abcdef",
  P: "abefg",
  R: "eg",
  S: "acdfg",
  T: "defg",
  U: "bcdef",
  Y: "bcdfg",
  "-": "g",
  _: "d",
  " ": "",
};

export const SUPPORTED_CHARS = Object.keys(GLYPHS).join("");

export function glyph(ch: string): Set<Segment> {
  const key = ch.toUpperCase();
  const segs = GLYPHS[key];
  if (segs === undefined) return new Set(["g"]); // unknown → dash
  return new Set(segs.split("") as Segment[]);
}

export function isSupported(ch: string): boolean {
  return GLYPHS[ch.toUpperCase()] !== undefined;
}

/** Normalize arbitrary text to exactly 4 display cells (right-aligned). */
export function toCells(text: string): string[] {
  const clean = Array.from(text.toUpperCase()).slice(0, 4);
  while (clean.length < 4) clean.unshift(" ");
  return clean;
}

export function timeCells(d: Date, hour12: boolean): string[] {
  let h = d.getHours();
  if (hour12) h = h % 12 === 0 ? 12 : h % 12;
  const hh = hour12 ? String(h).padStart(2, " ") : String(h).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return [hh[0]!, hh[1]!, mm[0]!, mm[1]!];
}
