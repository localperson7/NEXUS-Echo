// Copied from Untitled-Web/src/field/field.ts: the matter of the series. Change it there first.
import type { FormId } from './forms';

/** What a section asks of the matter while it is on screen. */
export interface Cue {
  form: FormId;
  x?: number; y?: number; z?: number;
  s?: number;
  rx?: number; ry?: number; rz?: number;
  /** Radians turned while the section scrolls past. */
  spin?: number;
  spike?: number;
  dark?: boolean;
  /** Overrides how condensed the body is; used to show the stage of a project. */
  solid?: number;
  /** Text for the `word` form. */
  word?: string;
  /** Scroll choreography owned by the engine. */
  drive?: 'through' | 'screens';
  /** Overrides for narrow screens. */
  m?: Partial<Omit<Cue, 'm'>>;
}

/** Live wishes from the interactive parts of a page. They win over the cue until cleared. */
export interface Wish {
  form?: FormId;
  spike?: number;
  dark?: boolean;
  /** How dark the room is right now, 0 to 1, for a page that runs the change of light itself. */
  fade?: number;
  calm?: number;
  /** Keeps the frames coming, e.g. while music plays. */
  awake?: boolean;
  bars?: number[] | null;
  plate?: { n: number; m: number; hum: number };
  tune?: Partial<Tuning>;
  screen?: number;
  turn?: number;
}

export interface Tuning { spike: number; iris: number; lamp: number; flow: number; magnet: number }
export const DEFAULT_TUNING: Tuning = { spike: 1, iris: .14, lamp: 0, flow: 1, magnet: 1 };

export interface ScreenItem { src: string; ratio: number }

export type SoundName = 'pour' | 'poke' | 'land' | 'tick' | 'lang' | 'on' | 'off' | 'open' | 'reply' | 'step' | 'sketch-ok' | 'sketch-no';

export interface Engine {
  dispose(): void;
  rescan(): void;
  pulse(x?: number, y?: number): void;
  replay(): void;
  drag(dx: number, dy: number): void;
  leaving(): void;
}

type Listener = () => void;

/**
 * The page-wide handle on the matter. It is safe to import during prerendering and in tests: the WebGL engine is only
 * fetched by `attach`, and everything here is a no-op until then.
 */
class Field {
  engine: Engine | null = null;
  wish: Wish = {};
  tuning: Tuning = { ...DEFAULT_TUNING };
  screens: ScreenItem[] = [];
  /** Position in the screen reel, published by the engine for captions. */
  reel = 0;
  stats = { fps: 0, form: 'none' as FormId, scale: 1, grains: 0 };
  live = false;
  muted = true;
  sound: ((name: SoundName, amount?: number) => void) | null = null;
  private listeners = new Set<Listener>();

  subscribe = (listener: Listener) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  emit() { for (const listener of this.listeners) listener(); }

  ask(wish: Wish) { Object.assign(this.wish, wish); }
  release(...keys: (keyof Wish)[]) { for (const key of keys) delete this.wish[key]; }
  tune(part: Partial<Tuning>) { Object.assign(this.tuning, part); }
  pulse(x?: number, y?: number) { this.engine?.pulse(x, y); }
}

export const field = new Field();

export const canAnimate = () => typeof window !== 'undefined' && typeof Element !== 'undefined' && 'animate' in Element.prototype
  && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
