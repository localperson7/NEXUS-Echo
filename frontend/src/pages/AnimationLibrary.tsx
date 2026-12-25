import { useEffect, useReducer, useState } from "react";
import { Badge, Panel, RangeField, Segmented } from "../components/ui";
import {
  ANIMATIONS, animationFrame, animationInfo, animationReducer, DEFAULT_ANIMATION, DURATION_RANGE, ORIGIN_LABEL, searchAnimations,
  type AnimationCategory,
} from "../lib/animations";
import { SegmentDisplay } from "./ClockStudio";
import { RingTop } from "./RgbStudio";

const MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const CATEGORIES = [
  { value: "ring", label: "Кольцо" },
  { value: "clock", label: "Часы" },
] satisfies { value: AnimationCategory; label: string }[];

export function AnimationLibrary() {
  const [state, dispatch] = useReducer(animationReducer, DEFAULT_ANIMATION);
  const [reduceMotion, setReduceMotion] = useState(() =>
    typeof window !== "undefined" && window.matchMedia(MOTION_QUERY).matches,
  );
  const [query, setQuery] = useState("");
  const info = animationInfo(state.effect);
  const found = searchAnimations(query);
  const inCategory = found.effects.filter(({ category }) => category === info.category);
  // The selected effect stays visible even when the search would hide it.
  const shown = inCategory.some((e) => e.id === state.effect) ? inCategory : [info, ...inCategory];
  const options = shown.map(({ id, label }) => ({ value: id, label }));
  const frame = animationFrame(state.effect, state.elapsedMs, state.durationMs);
  const { run } = state;

  useEffect(() => {
    const query = window.matchMedia(MOTION_QUERY);
    function update() {
      setReduceMotion(query.matches);
      if (query.matches) dispatch({ type: "reset" });
    }
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (!run || reduceMotion) return;
    const timer = window.setInterval(() => dispatch({ type: "tick", id: run.id, now: performance.now() }), 50);
    return () => window.clearInterval(timer);
  }, [run, reduceMotion]);

  return (
    <div className="grid grid--split">
      <section className="stage" aria-labelledby="animation-preview-title">
        <div className="stage__bar">
          <h2 id="animation-preview-title">Предпросмотр · {info.label}</h2>
          <Badge tone="muted">{ORIGIN_LABEL.ane}</Badge>
        </div>
        <div className={`stage__view stage__view--${frame.category} animation-stage`}>
          {frame.category === "ring" ? (
            <RingTop colors={frame.colors} label="Демонстрационное кольцо" />
          ) : (
            <SegmentDisplay frame={frame.display} brightness={0.8} label={`демо, ${frame.display.cells.slice(0, 2).join("")}:${frame.display.cells.slice(2).join("")}`} />
          )}
        </div>
      </section>
      <div className="stack">
      <Panel title="Демо-эффекты">
        <div className="stack">
          <div className="field">
            <label className="field__head" htmlFor="animation-search">Поиск</label>
            <input id="animation-search" className="input" type="search" value={query} placeholder="радуга, часы, Quasar…"
              autoComplete="off" onChange={(e) => setQuery(e.currentTarget.value)} />
          </div>
          <div className="field">
            <span className="field__head">Категория</span>
            <Segmented label="Категория" value={info.category} options={CATEGORIES} wide
              onChange={(category) => {
                const effect = ANIMATIONS.find((item) => item.category === category);
                if (effect) dispatch({ type: "select", effect: effect.id });
              }} />
          </div>
          <div className="field">
            <span className="field__head">Эффект</span>
            <Segmented label="Демо-эффект" value={state.effect} options={options} wide
              onChange={(effect) => dispatch({ type: "select", effect })} />
          </div>
          <RangeField label="Длительность цикла" value={state.durationMs} display={`${(state.durationMs / 1000).toLocaleString("ru-RU")} с`}
            min={DURATION_RANGE.min} max={DURATION_RANGE.max} step={DURATION_RANGE.step}
            onChange={(ms) => dispatch({ type: "duration", ms })} />
          <p className="small subtle" role="status">
            {reduceMotion ? "Статичный кадр · включено снижение движения" : run ? "Идёт предпросмотр" : "Статичный кадр"}
          </p>
          <div className="row">
            <button
              className="btn btn--primary"
              type="button"
              disabled={reduceMotion}
              onClick={() => dispatch(run ? { type: "stop" } : { type: "start", now: performance.now() })}
            >
              {run ? "Остановить" : "Запустить"}
            </button>
            <button className="btn" type="button" disabled={!run && state.elapsedMs === 0}
              onClick={() => dispatch({ type: "reset" })}>
              Сбросить
            </button>
          </div>
        </div>
      </Panel>
      <Panel title="Каталог" desc="Что известно о колонке и что пока только идея">
        {found.catalog.length === 0 ? <p className="small subtle">Ничего не найдено.</p> : (
          <ul className="catalog">
            {found.catalog.map((c) => (
              <li key={c.id} className="catalog__item">
                <div className="catalog__head">
                  <strong>{c.label}</strong>
                  <Badge tone={c.origin === "native" ? "ok" : "warn"}>{ORIGIN_LABEL[c.origin]}</Badge>
                </div>
                <p className="small subtle">{c.note}</p>
              </li>
            ))}
          </ul>
        )}
        <p className="small subtle">Предпросмотр рисуется только в браузере. Ни один эффект не отправляется на колонку и не меняет Quasar.</p>
      </Panel>
      </div>
    </div>
  );
}
