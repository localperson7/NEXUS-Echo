import { useEffect, useMemo, useRef, useState } from "react";
import type { DeviceFace } from "../lib/clock";
import { describePreview, displayFrame, useDisplay } from "../lib/display";
import type { FreshnessKind } from "../lib/freshness";
import type { Rgb } from "../lib/rgb";
import { previewShown, useRingPreview } from "../lib/ringPreview";
import {
  DEFAULT_PRESET, FACE_NOTE, faceFromDevice, faceFromPreview, PRESETS, ringView, UNAVAILABLE_FACE,
  type PresetId, type RingSource,
} from "../lib/station3d";
import { Icon } from "./Icon";
import { Station, type StationMood } from "./Station";
import type { StationScene } from "./Station3DScene";

function useReducedMotion() {
  const query = "(prefers-reduced-motion: reduce)";
  const [reduced, setReduced] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.(query).matches);
  useEffect(() => {
    const m = window.matchMedia?.(query);
    if (!m) return;
    const on = () => setReduced(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return reduced;
}

/** Ticks while the preview depends on time (clock, timer, date), once a second. */
function usePreviewClock(active: boolean) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!active) return;
    let id = 0;
    const sync = () => {
      window.clearInterval(id);
      if (document.hidden) return;
      setNow(new Date());
      id = window.setInterval(() => setNow(new Date()), 1000);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [active]);
  return now;
}

type Phase = "loading" | "ready" | "fallback";

export function Station3D({ mood, device = null, stale = null, ring = null, ringFresh = null, live, demo }: {
  mood: StationMood;
  device?: DeviceFace | null;
  stale?: string | null;
  ring?: Rgb[] | null;
  ringFresh?: FreshnessKind | null;
  live: boolean;
  demo: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const scene = useRef<StationScene | null>(null);
  const visible = useRef(true);
  const [onScreen, setOnScreen] = useState(true);
  const [phase, setPhase] = useState<Phase>("loading");
  const [why, setWhy] = useState<string | null>(null);
  const [view, setView] = useState<PresetId | null>(DEFAULT_PRESET);
  const [ringSource, setRingSource] = useState<RingSource>("device");
  const [generation, setGeneration] = useState(0);
  const reduced = useReducedMotion();
  const reducedRef = useRef(reduced);
  const fallback = phase === "fallback";

  const settings = useDisplay();
  const wantsPreview = !live || settings.source === "preview";
  const now = usePreviewClock(!fallback && onScreen && wantsPreview && settings.mode !== "text" && settings.mode !== "temp");
  const face = useMemo(() => {
    if (!wantsPreview) return device && live ? faceFromDevice(device, !!stale) : UNAVAILABLE_FACE;
    const frame = displayFrame(settings, now);
    return faceFromPreview(frame, settings.brightness, describePreview(settings, frame));
  }, [device, stale, settings, now, wantsPreview, live]);
  const preview = useRingPreview();
  const rv = useMemo(() => ringView({
    source: ringSource, live, demo, device: ring, fresh: ringFresh, preview: previewShown(preview),
  }), [ringSource, live, demo, ring, ringFresh, preview]);

  useEffect(() => {
    if (fallback || !canvas.current) return;
    let cancelled = false;
    let instance: StationScene | null = null;
    const failed = (reason: string) => {
      if (cancelled) return;
      setWhy(reason);
      setPhase("fallback");
    };
    import("./Station3DScene").then(({ StationScene }) => {
      if (cancelled || !canvas.current) return;
      instance = new StationScene(canvas.current, {
        onReady: () => setPhase("ready"),
        onError: (message) => failed(`Ошибка 3D: ${message}`),
        onContextLost: () => failed("Видеокарта сбросила 3D-контекст."),
        onView: setView,
      }, reducedRef.current);
      scene.current = instance;
      instance.setVisible(visible.current && !document.hidden);
      const r = wrap.current?.getBoundingClientRect();
      if (r) instance.resize(r.width, r.height);
    }, () => failed("Не удалось загрузить 3D-модуль.")).catch(() =>
      failed("Не удалось запустить 3D. Для работы нужен WebGL 2."));
    return () => {
      cancelled = true;
      instance?.dispose();
      scene.current = null;
    };
  }, [generation, fallback]);

  useEffect(() => {
    reducedRef.current = reduced;
    scene.current?.setReducedMotion(reduced);
  }, [reduced]);
  useEffect(() => { scene.current?.setFace(face); }, [face, phase]);
  useEffect(() => { scene.current?.setBody(settings.body); }, [settings.body, phase]);
  useEffect(() => {
    const animate = ringSource === "preview" && preview.mode === "effect" ? (t: number) => previewShown(preview, t) : null;
    scene.current?.setRing(rv.kind, rv.colors, animate);
  }, [rv, ringSource, preview, phase]);

  useEffect(() => {
    const el = wrap.current;
    if (!el || fallback) return;
    const ro = new ResizeObserver(([e]) => scene.current?.resize(e!.contentRect.width, e!.contentRect.height));
    ro.observe(el);
    const apply = () => scene.current?.setVisible(visible.current && !document.hidden);
    const io = new IntersectionObserver(([e]) => {
      visible.current = !!e?.isIntersecting;
      setOnScreen(visible.current);
      apply();
    });
    io.observe(el);
    document.addEventListener("visibilitychange", apply);
    return () => { ro.disconnect(); io.disconnect(); document.removeEventListener("visibilitychange", apply); };
  }, [fallback]);

  const label = `Станция Мини 2 с часами, 3D-модель. ${FACE_NOTE[face.source]}. ${face.label}. ${rv.label}.`;

  return (
    <div className={`station3d station3d--${phase}`} data-ring={rv.kind} data-face={face.source}>
      <div className="station3d__viewport" ref={wrap}>
        {phase !== "fallback" && (
          <canvas ref={canvas} className="station3d__canvas" role="img" aria-label={label}
            tabIndex={-1} key={generation} />
        )}
        {phase !== "ready" && (
          <div className="station3d__fallback">
            <Station mood={mood} device={wantsPreview || !live ? null : device} stale={stale}
              unavailable={face.source === "unavailable"} ring={rv.colors} ringLabel={rv.label}
              ringStale={rv.kind === "device-stale"} />
          </div>
        )}
        {phase === "loading" && <p className="station3d__status" role="status">Загружаю 3D-модель…</p>}
      </div>

      <div className="station3d__bar">
        {phase === "ready" ? (
          <div className="station3d__views" role="group" aria-label="Ракурс">
            {(Object.keys(PRESETS) as PresetId[]).map((id) => (
              <button key={id} type="button" className={`chip-btn${view === id ? " is-on" : ""}`} aria-pressed={view === id}
                onClick={() => scene.current?.goTo(id)}>
                {PRESETS[id].label}
              </button>
            ))}
            <button type="button" className="chip-btn" onClick={() => scene.current?.reset()} title="Вернуть исходный ракурс" aria-label="Сбросить ракурс">
              <Icon name="rotate-ccw" size={12} /> Сбросить
            </button>
          </div>
        ) : phase === "fallback" ? (
          <p className="station3d__note">
            2D-вид. {why}{" "}
            <button type="button" className="link-btn" onClick={() => {
              setWhy(null);
              setView(DEFAULT_PRESET);
              setPhase("loading");
              setGeneration((g) => g + 1);
            }}>Повторить 3D</button>
          </p>
        ) : null}
        <div className="station3d__views" role="group" aria-label="Что показывает кольцо">
          <button type="button" className={`chip-btn${ringSource === "device" ? " is-on" : ""}`} aria-pressed={ringSource === "device"}
            onClick={() => setRingSource("device")}>
            <Icon name="speaker" size={12} /> Кольцо колонки
          </button>
          <button type="button" className={`chip-btn${ringSource === "preview" ? " is-on" : ""}`} aria-pressed={ringSource === "preview"}
            onClick={() => setRingSource("preview")}>
            <Icon name="palette" size={12} /> Предпросмотр RGB
          </button>
        </div>
      </div>
      <p className={`station3d__legend${ringSource === "preview" ? " is-preview" : ""}`} aria-live="polite">
        <span>{rv.label}</span>
        {face.source !== "device" && <span>{FACE_NOTE[face.source]}</span>}
      </p>
    </div>
  );
}
