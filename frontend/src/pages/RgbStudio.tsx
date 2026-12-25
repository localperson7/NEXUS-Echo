import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { PageProps } from "../App";
import { DryRunButton } from "../components/DryRun";
import { Icon } from "../components/Icon";
import { RingMotion } from "../components/RingMotion";
import { Badge, CapBadge, Dot, RangeField, Segmented } from "../components/ui";
import { clockTime, freshnessLabel, type Freshness } from "../lib/freshness";
import {
  compareRing, describeRing, describeRgbPlan, DISCOVERED_CAPS, expectedRing, isHex, ledLook, POSITIONS, planRgb, PRESETS, RING_DURATIONS, scaleRgb, sendRgb,
  SUPPORT_LABEL, toHex, VERIFIED_RING, type PresetId, type Rgb, type RgbCap, type RgbData, type RgbOk, type ShowRing, type Support,
} from "../lib/rgb";
import { getRingPreview, previewColors, setRingPreview, useRingPreview, type RingMode } from "../lib/ringPreview";
import { formatAgo } from "../lib/status";
import { useFreshness, useLive, type LiveState } from "../lib/useLive";

/* ---------- The ring, seen from above ---------- */

/*
 * Top panel of the Station Mini 2 in a 300×300 view: housing r 122, top panel r 108.
 * The RGB ring is the small ring around the Alice button in the CENTRE of the top
 * panel (r 36 here), not the outer edge: the edge is only the housing. Six positions,
 * as the speaker exposes them (sysfs mini2:*:ring1–6).
 */
export const RING_R = 36; // radius of the light ring
const R = RING_R;
const GAP = 12; // degrees between positions

function arc(i: number, n: number, r = R) {
  const span = 360 / n;
  // Position 1 at the top, clockwise. The physical order on the speaker is not verified.
  const a0 = ((-90 + i * span - span / 2 + GAP / 2) * Math.PI) / 180;
  const a1 = ((-90 + i * span + span / 2 - GAP / 2) * Math.PI) / 180;
  const p = (a: number) => `${(Math.cos(a) * r).toFixed(2)} ${(Math.sin(a) * r).toFixed(2)}`;
  return `M ${p(a0)} A ${r} ${r} 0 0 1 ${p(a1)}`;
}

function labelAt(i: number, n: number, r: number) {
  const a = ((-90 + (i * 360) / n) * Math.PI) / 180;
  return { x: Math.round(Math.cos(a) * r * 10) / 10, y: Math.round(Math.sin(a) * r * 10) / 10 };
}

/** The average light the ring throws on the table: brighter and more saturated rings spill more. */
function spill(colors: Rgb[]) {
  const lit = colors.map(ledLook).filter((l) => l.alpha > 0);
  if (!lit.length) return { color: "transparent", alpha: 0 };
  const avg = colors.reduce((s, c) => ({ r: s.r + c.r, g: s.g + c.g, b: s.b + c.b }), { r: 0, g: 0, b: 0 });
  const n = colors.length;
  const look = ledLook({ r: avg.r / n, g: avg.g / n, b: avg.b / n });
  return { color: look.color, alpha: Math.min(0.55, (lit.length / n) * look.alpha * 0.6) };
}

export function RingTop({ colors, label, selected = null, onSelect, size = "lg", dim = false }: {
  colors: Rgb[];
  label: string;
  selected?: number | null;
  onSelect?: (i: number) => void;
  size?: "lg" | "sm";
  /** A reading that is not current: drawn faded. */
  dim?: boolean;
}) {
  const id = useId().replace(/:/g, "");
  const n = colors.length;
  const s = spill(colors);
  const key = (i: number) => (e: KeyboardEvent<SVGGElement>) => {
    if (!onSelect) return;
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(i); }
    if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); onSelect((i + 1) % n); }
    if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); onSelect((i + n - 1) % n); }
  };
  return (
    <svg viewBox="-150 -150 300 300" className={`ringtop ringtop--${size}${dim ? " ringtop--dim" : ""}`}
      role={onSelect ? "group" : "img"} aria-label={label}>
      <defs>
        <radialGradient id={`${id}-spill`}>
          <stop offset="0.3" stopColor={s.color} stopOpacity={s.alpha} />
          <stop offset="1" stopColor={s.color} stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}-top`} cx="0.42" cy="0.36" r="0.75">
          <stop offset="0" className="rt-top-0" />
          <stop offset="1" className="rt-top-1" />
        </radialGradient>
        <filter id={`${id}-glow`} x="-60%" y="-60%" width="220%" height="220%">
          <feGaussianBlur stdDeviation="5" />
        </filter>
      </defs>
      <circle r="122" className="rt-housing" />
      <circle r="112" className="rt-rim" />
      <circle r="108" fill={`url(#${id}-top)`} />
      {/* light the ring throws on the top panel, centred on the Alice button */}
      <circle r="96" fill={`url(#${id}-spill)`} />
      {/* volume −, Alice, volume +, microphone — the real buttons on the top panel */}
      <g className="rt-keys" aria-hidden="true">
        <rect x="-84" y="-1.6" width="16" height="3.2" rx="1.6" />
        <circle className="rt-alice" r="17" fill="none" strokeWidth="3" />
        <rect x="68" y="-1.6" width="16" height="3.2" rx="1.6" />
        <rect x="74.4" y="-8" width="3.2" height="16" rx="1.6" />
        <circle cy="-78" r="2.4" />
      </g>
      <g filter={`url(#${id}-glow)`} aria-hidden="true">
        {colors.map((c, i) => {
          const l = ledLook(c);
          return <path key={i} d={arc(i, n)} stroke={l.color} strokeOpacity={l.alpha} strokeWidth="12" fill="none" strokeLinecap="round" />;
        })}
      </g>
      {colors.map((c, i) => {
        const l = ledLook(c);
        const hex = toHex(c);
        const pos = labelAt(i, n, R + 22);
        const body = (
          <>
            <path d={arc(i, n)} className="rt-slot" />
            {l.alpha > 0 && <path d={arc(i, n)} className="rt-led" stroke={l.color} strokeOpacity={l.alpha} />}
            {selected === i && <path d={arc(i, n, R + 11)} className="rt-sel" />}
            <text x={pos.x} y={pos.y} className={`rt-num${selected === i ? " is-sel" : ""}`} aria-hidden="true">{i + 1}</text>
          </>
        );
        return onSelect ? (
          <g key={i} role="button" tabIndex={selected === i || (selected === null && i === 0) ? 0 : -1}
            className="rt-pos" aria-pressed={selected === i} aria-label={`Позиция ${i + 1}: ${l.alpha ? hex : "погашена"}`}
            onClick={() => onSelect(i)} onKeyDown={key(i)}>
            <path d={arc(i, n)} className="rt-hit" />
            {body}
          </g>
        ) : <g key={i}>{body}</g>;
      })}
    </svg>
  );
}

/* ---------- Requested frame ---------- */

type Mode = RingMode;
const EFFECTS = PRESETS.filter((p) => p.id !== "static");
const SWATCHES: { hex: string; name: string }[] = [
  { hex: "#8b5cf6", name: "Фиолетовый Алисы" },
  { hex: "#ff9548", name: "Тёплый янтарный" },
  { hex: "#ffffff", name: "Белый" },
  { hex: "#ff2d3f", name: "Красный" },
  { hex: "#2cff7a", name: "Зелёный" },
  { hex: "#1fc8ff", name: "Голубой" },
  { hex: "#2f54ff", name: "Синий" },
  { hex: "#ff3ea5", name: "Розовый" },
];

function useAnimationTime(running: boolean) {
  const [t, setT] = useState(0);
  const start = useRef(0);
  useEffect(() => {
    if (!running) return;
    start.current = performance.now() - t * 1000;
    let raf = 0;
    const tick = (now: number) => {
      setT((now - start.current) / 1000);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [running]);
  return t;
}

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

function ColorPicker({ value, onChange, label }: { value: string; onChange: (hex: string) => void; label: string }) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <div className="field">
      <div className="field__head">
        <label htmlFor={`${id}-hex`}>{label}</label>
      </div>
      <div className="swatches" role="radiogroup" aria-label={`${label}: готовые цвета`}>
        {SWATCHES.map((s) => (
          <button key={s.hex} type="button" role="radio" aria-checked={value.toLowerCase() === s.hex} title={s.name}
            aria-label={s.name} className="swatch" onClick={() => onChange(s.hex)}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" fill={s.hex} /></svg>
          </button>
        ))}
      </div>
      <div className="color-field">
        <input type="color" value={value} onChange={(e) => onChange(e.target.value)} aria-label={`${label}: палитра`} />
        <input id={`${id}-hex`} className="input input--hex" value={draft} spellCheck={false} maxLength={7}
          aria-invalid={!isHex(draft)}
          onChange={(e) => {
            const v = e.target.value.startsWith("#") ? e.target.value : `#${e.target.value}`;
            setDraft(v);
            if (isHex(v)) onChange(v.toLowerCase());
          }} />
      </div>
    </div>
  );
}

/* ---------- What the speaker shows ---------- */

type Fresh = Freshness & { now: number };

const WHO: Record<RgbOk["controller"], string> = {
  ane: "ANE",
  idle: "никто: Quasar держит кольцо погашенным",
  quasar: "Quasar или эквалайзер Spotiya (не ANE)",
  unknown: "не определено: возврат подсветки не подтверждён",
};

export function RingNow({ state, fresh, live, demo, request }: {
  state: LiveState<RgbData>; fresh: Fresh; live: boolean; demo: boolean; request: ShowRing | null;
}) {
  const ids = useId();
  const reading = state.lastOk;
  const current = fresh.kind === "live";
  const down = state.value && state.value.state !== "ok" ? state.value : null;
  let body;
  if (demo) {
    body = <p className="subtle">В демо-режиме колонка не опрашивается: работает только предпросмотр.</p>;
  } else if (!live) {
    body = <p className="subtle">Адрес колонки не задан. Задайте ANE_DEVICE_HOST в ane.local.conf — до этого работает только предпросмотр.</p>;
  } else if (!reading) {
    body = down
      ? <p className="devnow__error" role="alert"><Icon name="alert" size={15} /> {down.message}</p>
      : <p className="subtle">{state.error ?? "Читаю кольцо колонки…"}</p>;
  } else {
    const r = reading.ring;
    const isVerifiedRequest =
      !!request &&
      request.percent === VERIFIED_RING.percent &&
      expectedRing(request).every((c, i) => toHex(c) === toHex(expectedRing(VERIFIED_RING)[i]!));
    const notSent =
      (!reading.writesEnabled && reading.controller !== "ane") ||
      (reading.presetOnly && reading.controller !== "ane");
    const cmp: { match: boolean | null; why: string } = !request
      ? { match: null, why: "Эффекты существуют только в предпросмотре — сравнивать с колонкой нечего." }
      : !reading.writesEnabled && reading.controller !== "ane"
      ? { match: null, why: "Запись выключена: запрошенное существует только в предпросмотре и на колонку не отправлялось." }
      : !current
      ? { match: null, why: `Сравнение — только по свежему чтению. Последнее чтение было в ${clockTime(fresh.okAt!)}.` }
      : reading.presetOnly && reading.controller !== "ane"
      ? {
          match: null,
          why: isVerifiedRequest
            ? "Проверенный синий кадр #2f54ff · 10 % готов к отправке; сейчас кольцо в штатном состоянии."
            : "В этом режиме редактор работает как предпросмотр: на колонке разрешён только проверенный синий кадр #2f54ff · 10 % · 10 с.",
        }
      : compareRing(reading.presetOnly ? VERIFIED_RING : request, reading);
    body = (
      <>
        {!current && (
          <p className={`devnow__notice${fresh.kind === "offline" ? " devnow__notice--offline" : ""}`} role="status">
            <Icon name="alert" size={15} />
            <span>
              {fresh.kind === "offline" ? "Нет связи с колонкой." : "Чтение устарело."} {fresh.reason} Ниже — последнее
              чтение в {clockTime(fresh.okAt!)}, а не текущее состояние кольца.
            </span>
          </p>
        )}
        <div className={`ringnow${current ? "" : " devnow__cached"}`} data-freshness={fresh.kind}>
          <RingTop size="sm" colors={r.leds} dim={!current}
            label={`Кольцо колонки${current ? "" : ` (${freshnessLabel(fresh, fresh.now)})`}: ${describeRing(r)}`} />
          <div className="devnow__facts">
            <dl className="devnow__list">
              <div>
                <dt>{current ? "На кольце" : `На кольце в ${clockTime(fresh.okAt!)}`}</dt>
                <dd className="devnow__big">{describeRing(r)}</dd>
              </div>
              <div>
                <dt>Самый яркий канал</dt>
                <dd>{r.brightnessRaw} из {r.brightnessMax}</dd>
              </div>
              <div>
                <dt>Кто управляет</dt>
                <dd>
                  {WHO[reading.controller]}
                  {reading.expiresAt !== null && (
                    <span className="subtle"> · ANE вернёт кольцо в {clockTime(reading.expiresAt)}</span>
                  )}
                </dd>
              </div>
              <div>
                <dt>Триггеры ядра</dt>
                <dd>{reading.triggersFree ? "нет, каналы свободны" : "есть — ANE кольцо не трогает"}</dd>
              </div>
              {reading.stockPatterns !== null && (
                <div>
                  <dt>Анимаций Quasar</dt>
                  <dd>{reading.stockPatterns} в прошивке</dd>
                </div>
              )}
            </dl>
            <div className={cmp.match === null ? "cmp" : `cmp cmp--${cmp.match ? "ok" : "diff"}`} role="status" aria-labelledby={`${ids}-cmp`}>
              <span id={`${ids}-cmp`} className="cmp__head">
                <Dot tone={cmp.match === null ? (current ? "idle" : "warn") : cmp.match ? "ok" : "warn"} />{" "}
                {cmp.match === null
                  ? (!request || !current ? "Не проверено" : notSent ? "Не отправлялось" : "Не проверено")
                  : cmp.match ? "Совпадает с запрошенным" : "Отличается от запрошенного"}
              </span>
              <span className="cmp__why">{cmp.why}</span>
            </div>
          </div>
        </div>
      </>
    );
  }
  const tone = fresh.kind === "live" ? "ok" : fresh.kind === "stale" ? "warn" : "bad";
  return (
    <section className="devnow glass" aria-labelledby={`${ids}-title`}>
      <header className="devnow__head">
        <h2 id={`${ids}-title`}>Кольцо сейчас</h2>
        {live && !demo && fresh.kind !== "waiting" && (reading || fresh.kind === "offline") && (
          <span className={`devnow__age${fresh.kind === "live" ? "" : ` devnow__age--${fresh.kind}`}`} data-freshness={fresh.kind}>
            <Dot tone={tone} />{" "}
            {fresh.kind === "live" ? `прочитано ${formatAgo(fresh.okAt!, fresh.now)}` : freshnessLabel(fresh, fresh.now)}
          </span>
        )}
      </header>
      {body}
    </section>
  );
}

/* ---------- Capability matrix ---------- */

const SUPPORT_TONE: Record<Support, "ok" | "warn" | "bad" | "muted"> = {
  confirmed: "ok", potential: "warn", unsupported: "bad", unknown: "muted",
};

export function CapabilityMatrix({ caps, fromDevice }: { caps: RgbCap[]; fromDevice: boolean }) {
  const ids = useId();
  return (
    <section className="capmatrix glass" aria-labelledby={`${ids}-t`}>
      <header className="capmatrix__head">
        <h2 id={`${ids}-t`}>Что умеет кольцо</h2>
        <p className="subtle small">
          {fromDevice ? "Ответ бэкенда для этой колонки." : "По исследованию ANE-06; колонка сейчас не опрашивается."}{" "}
          «Проверено на колонке» описывает результат проверки. Доступность показана отдельно.
        </p>
      </header>
      <table className="capmatrix__table">
        <thead>
          <tr>
            <th scope="col">Возможность</th>
            <th scope="col">Оборудование</th>
            <th scope="col">В ANE сейчас</th>
          </tr>
        </thead>
        <tbody>
          {caps.map((c) => (
            <tr key={c.id} data-support={c.support}>
              <th scope="row">
                <span className="capmatrix__title">{c.title}</span>
                <span className="capmatrix__note">{c.note}</span>
              </th>
              <td data-label="Оборудование"><Badge tone={SUPPORT_TONE[c.support]}>{SUPPORT_LABEL[c.support]}</Badge></td>
              <td data-label="В ANE сейчас"><CapBadge status={c.status} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/* ---------- Owner-enabled actions ---------- */

const DURATION_LABEL: Record<number, string> = { 10: "10 с", 60: "1 мин", 300: "5 мин", 900: "15 мин" };

type Feedback = { tone: "ok" | "warn" | "bad"; text: string } | null;

export const ringPlanTarget = (request: ShowRing | null, presetOnly: boolean, duration: number): ShowRing | null =>
  request && (presetOnly ? request : { ...request, duration });

export function RingActions({ rgb, current, request, live, refresh }: {
  rgb: RgbData | null; current: boolean; request: ShowRing | null; live: boolean; refresh: () => void;
}) {
  const ids = useId();
  const [duration, setDuration] = useState(300);
  const [pending, setPending] = useState<"show" | "restore" | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const ok = rgb?.state === "ok" ? rgb : null;
  const presetOnly = rgb?.presetOnly ?? true;
  const selected = presetOnly ? VERIFIED_RING : request && { ...request, duration };
  const planRequest = ringPlanTarget(request, presetOnly, duration);
  const seconds = presetOnly ? VERIFIED_RING.duration : duration;
  const busyQuasar = ok?.controller === "quasar";
  const canShow = !!ok && current && !!selected && !busyQuasar && ok.triggersFree && pending === null
    && (!presetOnly || (ok.controller === "idle" && !ok.restorePending));
  const canRestore = !!ok && ok.restorePending && pending === null;

  async function run(kind: "show" | "restore") {
    setPending(kind);
    setFeedback(null);
    try {
      const r = await sendRgb(kind === "restore" ? "restore" : { show: selected! });
      setFeedback(!r.written && r.confirmed
        ? { tone: "ok", text: "Кольцо уже вернулось к штатному состоянию или управляется Quasar." }
        : r.confirmed
          ? { tone: "ok", text: kind === "restore" ? "Колонка подтвердила: кольцо возвращено к состоянию до ANE."
              : `Колонка подтвердила все шесть позиций. Таймер возврата — ${DURATION_LABEL[seconds]}.` }
          : { tone: "warn", text: "Состояние кольца не подтверждено. Проверьте блок «Кольцо сейчас»." });
    } catch (error) {
      setFeedback({ tone: "bad", text: error instanceof Error ? error.message : "Не удалось выполнить операцию." });
    } finally {
      setPending(null);
      refresh();
    }
  }

  if (!live) return <p className="subtle small">Запись на кольцо возможна только для настоящей колонки.</p>;
  if (!rgb?.writesEnabled) {
    return (
      <div className="write-lock">
        <div className="row">
          <Badge tone="ok">Проверено на колонке</Badge>
          <CapBadge status="locked" />
        </div>
        <p className="write-lock__reason" id={`${ids}-lock`}>
          <Icon name="lock" size={14} />
          <span>
            Владелец разрешает проверенный синий кадр через <code>RGB_PRESET=1</code> в{" "}
            <code>launcher.conf</code>. Разрешение применяется после перезапуска ANE.
          </span>
        </p>
        <button className="btn" disabled aria-describedby={`${ids}-lock`}>Синий #2f54ff · 10 % · 10 с</button>
        {request
          ? <DryRunButton run={() => planRgb(request).then(describeRgbPlan)} />
          : <p className="field__help">Эффекты — только предпросмотр: проверять нечего, на колонку они не пишутся.</p>}
      </div>
    );
  }
  return (
    <div className="devact">
      {presetOnly && (
        <>
          <div className="row"><Badge tone="ok">Проверено на колонке</Badge><CapBadge status="available" /></div>
          <p className="field__help">Проверенный кадр на колонке: синий #2f54ff при 10% на 10 секунд. Редактор выше управляет предпросмотром.</p>
        </>
      )}
      {!presetOnly && !request && <p className="field__help">Эффекты — только предпросмотр.</p>}
      {selected && !current && ok && <p className="field__help">Запись станет доступна после свежего чтения кольца.</p>}
      {busyQuasar && <p className="field__help">Сейчас кольцом управляет Quasar. ANE не рисует поверх его анимаций.</p>}
      {presetOnly && ok?.restorePending && <p className="field__help">Дождитесь возврата текущего кадра или верните подсветку кнопкой ниже.</p>}
      <button className="btn btn--primary" onClick={() => void run("show")} disabled={!canShow} aria-busy={pending === "show"}>
        <Icon name="send" size={15} className={pending === "show" ? "spin" : ""} />
        {pending === "show" ? "Отправляю…" : presetOnly ? "Зажечь синий на 10 с" : `Зажечь на колонке, ${DURATION_LABEL[duration]}`}
      </button>
      {!presetOnly && <Segmented<string>
        wide
        label="Сколько держать цвет"
        value={String(duration)}
        onChange={(v) => setDuration(Number(v))}
        options={(ok?.durations.length ? ok.durations : RING_DURATIONS).map((d) => ({ value: String(d), label: DURATION_LABEL[d] ?? `${d} с` }))}
      />}
      <p className="field__help">
        Одна запись, без цикла. Любая анимация Алисы, громкости или эквалайзер Spotiya заменяют цвет — ANE не рисует
        поверх них и по истечении не трогает чужое кольцо.
      </p>
      {planRequest
        ? <DryRunButton run={() => planRgb(planRequest).then(describeRgbPlan)} />
        : presetOnly && <p className="field__help">Эффекты — только предпросмотр: проверять нечего, на колонку они не пишутся.</p>}
      {ok?.restoreError && (
        <p className="feedback feedback--warn" role="status">
          Возврат не подтверждён: {ok.restoreError} Снимок сохранён — нажмите «Вернуть подсветку» ещё раз.
        </p>
      )}
      <button className="btn" onClick={() => void run("restore")} disabled={!canRestore} aria-busy={pending === "restore"}>
        <Icon name="refresh" size={15} className={pending === "restore" ? "spin" : ""} />
        {pending === "restore" ? "Возвращаю…" : "Вернуть подсветку"}
      </button>
      <div className="devact__feedback" aria-live="polite">
        {feedback && <p className={`feedback feedback--${feedback.tone}`}>{feedback.text}</p>}
      </div>
    </div>
  );
}

/* ---------- Page ---------- */

const MODE_HELP: Record<Mode, string> = {
  solid: "Все шесть позиций одним цветом.",
  positions: "Выберите позицию на кольце и задайте ей цвет. Порядок позиций на корпусе ещё не сверен с колонкой.",
  gradient: "Плавный переход по кругу: первый цвет у позиции 1, второй — напротив.",
  effect: "Анимация считается в браузере. На колонку эффекты не отправляются.",
};

export function RgbStudio({ status, demo }: PageProps) {
  // The preview request lives in a shared store (lib/ringPreview.ts) so the Dashboard's 3D station
  // can show it too — labelled as a preview. It never reaches the speaker from there.
  const preview = useRingPreview();
  const { mode, solid, positions, gradA, gradB, effect, speed, percent } = preview;
  const setMode = (v: Mode) => setRingPreview({ mode: v });
  const setSolid = (v: string) => setRingPreview({ solid: v });
  const setPositions = (f: (p: string[]) => string[]) => setRingPreview({ positions: f(getRingPreview().positions) });
  const setGradA = (v: string) => setRingPreview({ gradA: v });
  const setGradB = (v: string) => setRingPreview({ gradB: v });
  const setEffect = (v: PresetId) => setRingPreview({ effect: v });
  const setSpeed = (v: number) => setRingPreview({ speed: v });
  const setPercent = (v: number) => setRingPreview({ percent: v });
  const [selected, setSelected] = useState(0);
  const [running, setRunning] = useState(() => !reducedMotion());
  const ids = useId();

  const live = !demo && status?.mode === "live";
  const rgb = useLive("rgb", live);
  const fresh = useFreshness("rgb", rgb);
  const t = useAnimationTime(mode === "effect" && running);

  const colors = previewColors(preview, t);
  const request: ShowRing | null = mode === "effect" ? null : { colors, percent };
  // Exactly the PWM values the backend would write (integers, same rounding as rgb.rs).
  const shown = colors.map((c) => scaleRgb(c, percent));
  const caps = rgb.value?.capabilities.length ? rgb.value.capabilities : DISCOVERED_CAPS;

  return (
    <div className="studio">
      <div className="studio__main">
        <section className="stage" aria-label="Предпросмотр подсветки">
          <div className="stage__bar">
            <Icon name="eye" size={14} />
            <span>
              <strong>Предпросмотр в браузере.</strong> Здесь видно запрошенное. Что реально горит на колонке — в блоке
              «Кольцо сейчас» ниже.
            </span>
          </div>
          <div className="stage__view stage__view--ring">
            <RingTop colors={shown} selected={mode === "positions" ? selected : null}
              onSelect={mode === "positions" ? setSelected : undefined}
              label={mode === "positions" ? "Кольцо: выберите позицию" : "Предпросмотр кольца из шести позиций"} />
          </div>
          <div className="stage__foot">
            {mode === "effect" && (
              <button className="btn" onClick={() => setRunning((r) => !r)}>
                <Icon name={running ? "pause" : "play"} size={14} />
                {running ? "Пауза" : "Воспроизвести"}
              </button>
            )}
            <div className="stage__readout" aria-hidden="true">
              <span>позиций <b>6</b></span>
              <span>яркость <b>{percent}%</b></span>
              {mode === "positions" && <span>выбрана <b>{selected + 1}</b></span>}
            </div>
          </div>
        </section>
        <RingNow state={rgb} fresh={fresh} live={live} demo={!!demo} request={request} />
        <CapabilityMatrix caps={caps} fromDevice={!!rgb.value?.capabilities.length} />
      </div>

      <div className="panel">
        <section className="panel__section" aria-labelledby={`${ids}-what`}>
          <h2 className="panel__section-title" id={`${ids}-what`}>Что зажечь</h2>
          <Segmented<Mode>
            wide
            label="Режим подсветки"
            value={mode}
            onChange={setMode}
            options={[
              { value: "solid", label: "Цвет" },
              { value: "positions", label: "Позиции" },
              { value: "gradient", label: "Градиент" },
              { value: "effect", label: "Эффект" },
            ]}
          />
          <p className="field__help">{MODE_HELP[mode]}</p>
          {mode === "solid" && <ColorPicker label="Цвет кольца" value={solid} onChange={setSolid} />}
          {mode === "positions" && (
            <ColorPicker label={`Цвет позиции ${selected + 1}`} value={positions[selected]!}
              onChange={(hex) => setPositions((p) => p.map((v, i) => (i === selected ? hex : v)))} />
          )}
          {mode === "gradient" && (
            <>
              <ColorPicker label="Первый цвет" value={gradA} onChange={setGradA} />
              <ColorPicker label="Второй цвет" value={gradB} onChange={setGradB} />
            </>
          )}
          {mode === "effect" && (
            <>
              <fieldset className="presets">
                <legend className="sr-only">Эффект</legend>
                {EFFECTS.map((p) => (
                  <label key={p.id} className="preset">
                    <input type="radio" name={`${ids}-fx`} value={p.id} checked={effect === p.id} onChange={() => setEffect(p.id)} />
                    <span className={`preset__swatch preset__swatch--${p.id}`} aria-hidden="true" />
                    <span className="preset__name">{p.name}</span>
                    <span className="preset__desc">{p.description}</span>
                  </label>
                ))}
              </fieldset>
              <RangeField label="Скорость" value={speed} display={`${speed.toFixed(2)}×`} min={0.25} max={4} step={0.05} onChange={setSpeed} />
              {(effect === "breathe" || effect === "comet") && <ColorPicker label="Цвет эффекта" value={solid} onChange={setSolid} />}
            </>
          )}
        </section>

        <section className="panel__section" aria-labelledby={`${ids}-look`}>
          <h2 className="panel__section-title" id={`${ids}-look`}>Яркость</h2>
          <RangeField label="Яркость кольца" value={percent} display={`${percent}%`} min={1} max={100} step={1} onChange={(v) => setPercent(Math.round(v))} />
          <p className="field__help">
            Каждый канал умножается на {percent}% (ШИМ 0–255). Цвета пишутся без цветокоррекции Quasar, поэтому оттенок на
            колонке может отличаться от экрана.
          </p>
        </section>

        <section className="panel__section" aria-labelledby={`${ids}-dev`}>
          <h2 className="panel__section-title" id={`${ids}-dev`}>Колонка</h2>
          <RingActions rgb={rgb.value} current={fresh.kind === "live"} request={request} live={live} refresh={rgb.retry} />
          {live && rgb.value?.writesEnabled && !(rgb.value.state === "ok" && rgb.value.presetOnly) && (
            <RingMotion color={solid} percent={percent} refresh={rgb.retry} />
          )}
        </section>
      </div>
    </div>
  );
}
