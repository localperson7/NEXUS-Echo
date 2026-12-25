import { useEffect, useLayoutEffect, useRef } from "react";
import { field, type Cue } from "../field/field";
import { Matter } from "../field/Matter";
import type { LinkKind } from "../lib/link";
import { ROUTES, routeById, type RouteId } from "../lib/nav";
import { changeTone } from "../lib/tone";
import { setTone, toneName, type Tone } from "../lib/theme";
import { useLiveWatch } from "../lib/useLive";
import { Icon } from "./Icon";

/** The sections that live in the header; the rest are one press away in the menu. */
export const HEADER_ROUTES: readonly [RouteId, string][] = [
  ["dashboard", "Обзор"],
  ["clock", "Часы"],
  ["rgb", "Свет"],
  ["void", "Void"],
  ["audio", "Музыка"],
  ["monitor", "Монитор"],
  ["connection", "Связь"],
  ["terminal", "Терминал"],
];

/** A capsule of links with one marker that flows to the section you are in. */
export function HeaderNav({ route }: { route: RouteId }) {
  const nav = useRef<HTMLElement>(null);
  const marker = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const move = () => {
      const active = nav.current?.querySelector<HTMLElement>('[aria-current="page"]');
      const dot = marker.current;
      if (!dot) return;
      // Set through the CSSOM, which the strict style-src 'self' policy allows.
      dot.style.opacity = active ? "1" : "0";
      if (!active) return;
      dot.style.width = `${active.offsetWidth}px`;
      dot.style.transform = `translateX(${active.offsetLeft}px)`;
      active.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    move();
    document.fonts?.ready.then(move);
    window.addEventListener("resize", move);
    return () => window.removeEventListener("resize", move);
  }, [route]);

  return (
    <nav className="capsule" aria-label="Основные разделы" ref={nav}>
      <span className="capsule__marker" aria-hidden="true" ref={marker} />
      {HEADER_ROUTES.map(([id, label]) => (
        <a key={id} href={`#/${id}`} aria-current={route === id ? "page" : undefined} title={routeById(id).title}>
          {label}
        </a>
      ))}
    </nav>
  );
}

export function ToneToggle({ tone }: { tone: Tone }) {
  const next: Tone = tone === "fog" ? "obsidian" : "fog";
  const label = `Тема: ${toneName(tone)}. Переключить на «${toneName(next)}»`;
  return (
    <button type="button" className="icon-btn tone-toggle" aria-label={label} title={label}
      onClick={(event) => changeTone(event.currentTarget, () => setTone(next))}>
      <span className={`tone-toggle__dot tone-toggle__dot--${tone}`} aria-hidden="true" />
    </button>
  );
}

/**
 * The speaker's acoustic matter. It shows the link and the music: swollen and pulsing while a track
 * plays, drawn in when it is quiet, loose grains when the speaker cannot be reached.
 */
export function EchoMatter({ route, link, tone }: { route: RouteId; link: LinkKind; tone: Tone }) {
  const spotify = useLiveWatch("spotify").value;
  const playing = spotify?.state === "ok" && spotify.playback === "playing";
  const offline = link === "offline";
  const home = route === "dashboard";

  useEffect(() => {
    if (!playing || offline || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    field.ask({ awake: true });
    const beat = window.setInterval(() => !document.hidden && field.pulse(), 640);
    return () => {
      window.clearInterval(beat);
      field.release("awake");
    };
  }, [playing, offline]);

  const spike = offline ? 0.15 : playing ? 2.1 : link === "connecting" || link === "stale" ? 1.5 : 0.8;
  const cue: Cue = home
    ? { form: "echo", x: 2.1, y: 1.32, s: playing ? 0.48 : 0.4, spike, m: { x: 0.6, y: 1.16, s: 0.16 } }
    : { form: "brackets", x: 2.3, y: 1.32, s: 0.18, spike, m: { x: 0.74, y: 1.16, s: 0.085 } };

  return <Matter cue={cue} dark={tone === "obsidian"} />;
}

/** Sections offered anywhere in the interface: nothing that is not built yet. */
export const BUILT_ROUTES = ROUTES.filter((r) => r.stage !== "placeholder");
