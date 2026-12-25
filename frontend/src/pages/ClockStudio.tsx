import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { PageProps } from "../App";
import { DryRunButton } from "../components/DryRun";
import { Icon } from "../components/Icon";
import { Station } from "../components/Station";
import { Badge, CapBadge, Dot, RangeField, Segmented, Switch } from "../components/ui";
import {
  VERIFIED_SCOPE, describePlan, deviceFace, deviceIndicators, describeDevice, percentOfMax, planClock, rawFor, sendClock, toPercent, validText,
  type ClockCap, type ClockData, type ClockOk,
} from "../lib/clock";
import { MODES, modeInfo, TEMP_MAX, TEMP_MIN, timerLeft, validTemp, type DisplayMode } from "../lib/clockModes";
import {
  BODY_COLORS, blinksColon, describePreview, displayFrame, modeFrame, setDisplay, setPreviewIndicator, useDisplay, type BodyColor, type DisplaySettings, type PreviewFrame,
} from "../lib/display";
import { describeIndicators, INDICATORS, PLACEMENT_SOURCE, sameIndicators } from "../lib/indicators";
import { glyph, SEGMENTS, SUPPORTED_CHARS, isSupported, toCells } from "../lib/segments";
import { clockTime, freshnessLabel, type Freshness } from "../lib/freshness";
import { formatAgo } from "../lib/status";
import { useFreshness, useLive, type LiveState } from "../lib/useLive";

// Segment polygons in a 60×100 cell.
const SEG_PATH: Record<(typeof SEGMENTS)[number], string> = {
  a: "M12 6 L48 6 L42 13 L18 13 Z",
  b: "M50 8 L50 46 L44 42 L44 14 Z",
  c: "M50 54 L50 92 L44 86 L44 58 Z",
  d: "M12 94 L48 94 L42 87 L18 87 Z",
  e: "M10 54 L10 92 L16 86 L16 58 Z",
  f: "M10 8 L10 46 L16 42 L16 14 Z",
  g: "M12 50 L18 45 L42 45 L48 50 L42 55 L18 55 Z",
};

function Digit({ ch, x }: { ch: string; x: number }) {
  const on = glyph(ch);
  return (
    <g transform={`translate(${x} 0) skewX(-6)`}>
      {SEGMENTS.map((s) => (
        <path key={s} d={SEG_PATH[s]} className={on.has(s) ? "seg seg--on" : "seg"} />
      ))}
    </g>
  );
}

const lit = (on: boolean) => (on ? "seg seg--on" : "seg");

/**
 * The display as LEDs: four digits, the colon dots (upper = PLUS2, lower = PLUS1), the minus
 * between them and the degree after the last digit. Unlit segments stay faintly visible, like the
 * diffuser of the real display.
 */
export function SegmentDisplay({ frame, brightness, label }: { frame: PreviewFrame; brightness: number; label: string }) {
  const { cells } = frame;
  return (
    <svg viewBox="-10 -8 318 116" className="segdisp" role="img" aria-label={`Дисплей: ${label}`}>
      <g opacity={0.3 + 0.7 * brightness}>
        <Digit ch={cells[0]!} x={0} />
        <Digit ch={cells[1]!} x={64} />
        <circle cx={140} cy={32} r={5} className={lit(frame.upper)} data-led="PLUS2" />
        <rect x={127} y={48} width={20} height={6} rx={3} className={lit(frame.minus)} data-led="MINUS" transform="skewX(-6)" />
        <circle cx={135} cy={70} r={5} className={lit(frame.lower)} data-led="PLUS1" />
        <Digit ch={cells[2]!} x={158} />
        <Digit ch={cells[3]!} x={222} />
        <circle cx={295} cy={10} r={5.5} className={frame.degree ? "seg-ring seg-ring--on" : "seg-ring"} data-led="DEGREE" />
      </g>
    </svg>
  );
}

const HOLD_LABEL: Record<number, string> = { 60: "1 мин", 300: "5 мин", 900: "15 мин" };

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });

/** Does the speaker show what the panel asks for? Only a read-back can say yes. */
export function compare(s: DisplaySettings, c: ClockOk, now = new Date()): { match: boolean | null; why: string } {
  const d = c.display;
  if (s.mode === "time") {
    if (c.controller === "ane" && d.kind === "time" && c.session?.mode !== "text") {
      const wantRaw = rawFor(toPercent(s.brightness), d.brightnessMax);
      return d.brightnessRaw === wantRaw
        ? { match: true, why: "Колонка подтвердила штатное время Quasar с выбранной яркостью." }
        : { match: false, why: `Время совпадает, яркость другая: на колонке ${d.brightnessRaw} из ${d.brightnessMax}, выбрано ${wantRaw} из ${d.brightnessMax}.` };
    }
    return c.controller === "quasar" && d.kind === "time"
      ? { match: true, why: "Колонка показывает штатные часы Quasar." }
      : { match: false, why: "На колонке не часы Quasar. Верните штатные часы, чтобы совпало." };
  }
  if (s.mode === "timer") return { match: null, why: "Таймер существует только в предпросмотре — на колонку он не отправляется." };
  const f = modeFrame(s, now);
  const want = toCells(f.text).join("");
  if (c.controller !== "ane" || d.text !== want) {
    return { match: false, why: `Запрошено «${want.trim()}», на колонке ${describeDevice(d)}.` };
  }
  if (!sameIndicators(deviceIndicators(d), f.indicators)) {
    const have = describeIndicators(deviceIndicators(d)) || "ни одного";
    return { match: false, why: `Символы совпадают, индикаторы нет: запрошено «${describeIndicators(f.indicators) || "ни одного"}», на колонке «${have}».` };
  }
  if (d.brightnessRaw !== rawFor(toPercent(s.brightness), d.brightnessMax)) {
    return { match: false, why: "Кадр совпадает, яркость другая: покажите его на колонке ещё раз." };
  }
  return { match: true, why: "Колонка подтвердила символы, индикаторы и яркость чтением сегментов." };
}

/* ---------- Left: what the speaker shows right now ---------- */

const WHO: Record<ClockOk["controller"], string> = {
  ane: "ANE", quasar: "Quasar (штатные часы)", unknown: "не определено: возврат штатных часов не подтверждён",
};

type Fresh = Freshness & { now: number };

/**
 * The speaker's display as last read. A reading that is not current stays visible (it is
 * the best knowledge there is) but is dimmed, dated and never compared with the request.
 */
export function DeviceNow({ state, fresh, live, demo, settings }: {
  state: LiveState<ClockData>; fresh: Fresh; live: boolean; demo: boolean; settings: DisplaySettings;
}) {
  const ids = useId();
  const reading = state.lastOk;
  const current = fresh.kind === "live";
  const down = state.value && state.value.state !== "ok" ? state.value : null;
  let body;
  if (demo) {
    body = <p className="subtle">В демо-режиме колонка не опрашивается: показан только предпросмотр.</p>;
  } else if (!live) {
    body = <p className="subtle">Адрес колонки не задан. Задайте ANE_DEVICE_HOST в ane.local.conf.</p>;
  } else if (!reading) {
    body = down
      ? <p className="devnow__error" role="alert"><Icon name="alert" size={15} /> {down.message}</p>
      : <p className="subtle">{state.error ?? "Читаю дисплей колонки…"}</p>;
  } else {
    const d = reading.display;
    const q = reading.quasar;
    const cmp: { match: boolean | null; why: string } = current
      ? compare(settings, reading)
      : { match: null, why: `Сравнение — только по свежему чтению. Последнее чтение было в ${clockTime(fresh.okAt!)}.` };
    body = (
      <>
        {!current && (
          <p className={`devnow__notice${fresh.kind === "offline" ? " devnow__notice--offline" : ""}`} role="status">
            <Icon name="alert" size={15} />
            <span>
              {fresh.kind === "offline" ? "Нет связи с колонкой." : "Чтение устарело."} {fresh.reason} Ниже — последнее
              чтение в {clockTime(fresh.okAt!)}, а не текущее состояние дисплея.
            </span>
          </p>
        )}
        <div className={`devnow__grid${current ? "" : " devnow__cached"}`} data-freshness={fresh.kind}>
          <div className="devnow__station">
            <Station mood="online" device={deviceFace(reading)} stale={current ? null : freshnessLabel(fresh, fresh.now)} />
          </div>
          <div className="devnow__facts">
            <dl className="devnow__list">
              <div>
                <dt>{current ? "На дисплее" : `На дисплее в ${clockTime(fresh.okAt!)}`}</dt>
                <dd className="devnow__big">{describeDevice(d)}</dd>
              </div>
              <div>
                <dt>{current ? "Яркость сейчас" : "Яркость тогда"}</dt>
                <dd>{d.brightnessRaw} из {d.brightnessMax} <span className="subtle">· {percentOfMax(d)}%</span></dd>
              </div>
              <div>
                <dt>Кто рисует</dt>
                <dd>
                  {reading.controller === "ane"
                    ? <>ANE{reading.session?.mode === "dim" ? " (время Quasar, своя яркость)" : ""}
                        {reading.session?.holdUntil ? `, удержание до ${hhmm(reading.session.holdUntil)}` : ", до смены минуты"}</>
                    : reading.session?.yielding
                      ? <>Quasar — ANE уступил Алисе и вернёт свой кадр, когда снова появится время
                          {reading.session.holdUntil ? ` (до ${hhmm(reading.session.holdUntil)})` : ""}</>
                      : WHO[reading.controller]}
                </dd>
              </div>
              {q && (
                <div>
                  <dt>Настройка Quasar</dt>
                  <dd>
                    {q.brightness !== null && <>яркость {Math.round(q.brightness * 100)}%</>}
                    {q.isClockOn !== null && <>{q.brightness !== null && ", "}часы {q.isClockOn ? "включены" : "выключены"}</>}
                    {q.showDuringDnd && <>, видны в «Не беспокоить»</>}
                  </dd>
                </div>
              )}
              {(reading.light !== null || reading.lightSensorEnabled !== null) && (
                <div>
                  <dt>Датчик света</dt>
                  <dd>
                    {reading.light !== null && reading.light.toLocaleString("ru-RU", { maximumFractionDigits: 2 })}
                    {reading.lightSensorEnabled !== null && (
                      <span className="subtle">
                        {reading.light !== null && " · "}
                        {reading.lightSensorEnabled ? "включён; автояркостью управляет Quasar" : "выключен"}
                      </span>
                    )}
                  </dd>
                </div>
              )}
            </dl>
            <div className={`cmp cmp--${cmp.match ? "ok" : "diff"}`} role="status" aria-labelledby={`${ids}-cmp`}>
              <span id={`${ids}-cmp`} className="cmp__head">
                <Dot tone={cmp.match ? "ok" : "warn"} />{" "}
                {cmp.match === null ? "Не проверено" : cmp.match ? "Совпадает с запрошенным" : "Отличается от запрошенного"}
              </span>
              <span className="cmp__why">{cmp.why}</span>
            </div>
          </div>
        </div>
      </>
    );
  }
  const caps = state.value?.capabilities ?? [];
  const tone = fresh.kind === "live" ? "ok" : fresh.kind === "stale" ? "warn" : "bad";
  return (
    <section className="devnow glass" aria-labelledby={`${ids}-title`}>
      <header className="devnow__head">
        <h2 id={`${ids}-title`}>Колонка сейчас</h2>
        {live && !demo && fresh.kind !== "waiting" && (reading || fresh.kind === "offline") && (
          <span className={`devnow__age${fresh.kind === "live" ? "" : ` devnow__age--${fresh.kind}`}`} data-freshness={fresh.kind}>
            <Dot tone={tone} />{" "}
            {fresh.kind === "live" ? `прочитано ${formatAgo(fresh.okAt!, fresh.now)}` : freshnessLabel(fresh, fresh.now)}
          </span>
        )}
      </header>
      {body}
      {caps.length > 0 && (
        <details className="devcaps">
          <summary>Возможности дисплея ({caps.filter((c) => c.status === "available").length} из {caps.length})</summary>
          <ClockCaps caps={caps} />
        </details>
      )}
    </section>
  );
}

/** The display's capability list. "Проверено на колонке" (verified) is shown next to the title
 *  whatever the write flag says; whether the function is offered now stays the status badge. */
export function ClockCaps({ caps }: { caps: ClockCap[] }) {
  return (
    <ul className="caps">
      {caps.map((c) => (
        <li key={c.id} className="caps__item">
          <div>
            <div className="caps__title">
              {c.title}
              {c.verified && (
                <span className="caps__verified">
                  <Icon name="check" size={11} />
                  Проверено на колонке
                </span>
              )}
            </div>
            <div className="caps__note">{c.note}</div>
            {c.verified && VERIFIED_SCOPE[c.id] && <div className="caps__note caps__scope">{VERIFIED_SCOPE[c.id]}</div>}
          </div>
          <CapBadge status={c.status} />
        </li>
      ))}
    </ul>
  );
}

/* ---------- Right: owner-enabled actions ---------- */

type Feedback = { tone: "ok" | "warn" | "bad"; text: string } | null;

export function DeviceActions({ clock, current, settings, refresh, live }: {
  clock: ClockData | null; current: boolean; settings: DisplaySettings; refresh: () => void; live: boolean;
}) {
  const [hold, setHold] = useState(300);
  const [pending, setPending] = useState<"once" | "hold" | "dim" | "restore" | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const ids = useId();
  const ok = clock?.state === "ok" ? clock : null;
  const enabled = !!clock?.writesEnabled;
  const showEnabled = !!clock?.showEnabled;
  const dimHold = showEnabled ? hold : 60;
  const info = modeInfo(settings.mode);
  const frame = modeFrame(settings, new Date());
  const frameOk = info.device === "ane" && validText(frame.text);
  const canShow = showEnabled && !!ok && current && frameOk && pending === null;
  // Quasar's own time at the chosen brightness: only while the speaker shows the time right now.
  const canDim = !!ok && current && info.device === "quasar" && ok.display.kind === "time" && pending === null;
  // Restore is the recovery path: offered while the backend keeps the snapshot, even on an older reading.
  const canRestore = !!ok && (ok.controller !== "quasar" || ok.session !== null || ok.restorePending) && pending === null;

  // The same request a show would send, checked by the backend without touching the speaker.
  const dryRun = frameOk
    ? () => {
        const f = modeFrame(settings, new Date());
        return planClock({ text: f.text, indicators: f.indicators, percent: toPercent(settings.brightness), hold: 0 }).then(describePlan);
      }
    : null;

  async function run(kind: "once" | "hold" | "dim" | "restore") {
    setPending(kind);
    setFeedback(null);
    try {
      const f = modeFrame(settings, new Date()); // the frame at the moment of the click (a date may have changed)
      const percent = toPercent(settings.brightness);
      const r = await sendClock(kind === "restore" ? "restore"
        : kind === "dim" ? { dim: { percent, hold: dimHold } }
        : { show: { text: f.text, indicators: f.indicators, percent, hold: kind === "hold" ? hold : 0 } });
      const extras = r.indicators ? describeIndicators(r.indicators) : "";
      const shown = `${r.text ? `«${r.text.trim() || " "}»` : "нераспознанный рисунок"}${extras ? ` + ${extras}` : ""}`;
      setFeedback(r.confirmed && kind === "restore" && !r.written
        ? { tone: "ok", text: "Управление уже у Quasar. Дополнительной записи не было." }
        : r.confirmed
        ? { tone: "ok", text: kind === "restore"
            ? `Колонка подтвердила: штатные часы ${r.text ? `${r.text.slice(0, 2).trimStart()}:${r.text.slice(2)}` : ""}, яркость ${r.brightnessRaw}. Дальше их ведёт Quasar.`
            : kind === "dim"
              ? `Колонка подтвердила яркость ${r.brightnessRaw} из 170. Штатную яркость можно вернуть кнопкой ниже.`
              : `Колонка подтвердила: ${shown}, яркость ${r.brightnessRaw} из 170${kind === "hold" ? `, удержание ${HOLD_LABEL[hold]}` : ""}.` }
        : { tone: "warn", text: `Запись отправлена, но чтение показало ${shown}. Возможно, Quasar перерисовал часы — проверьте блок «Колонка сейчас».` });
    } catch (error) {
      setFeedback({ tone: "bad", text: error instanceof Error ? error.message : "Не удалось выполнить операцию." });
    } finally {
      setPending(null);
      refresh();
    }
  }

  if (!live) {
    return <p className="subtle small">Запись на дисплей доступна только для настоящей колонки.</p>;
  }
  if (!enabled) {
    return (
      <div className="write-lock">
        <div className="row">
          <Badge tone="ok">Проверено на колонке</Badge>
          <CapBadge status="locked" />
        </div>
        <p className="write-lock__reason" id={`${ids}-lock`}>
          <Icon name="lock" size={14} />
          <span>
            Владелец разрешает временную яркость штатного времени через <code>CLOCK_DIM=1</code> в{" "}
            <code>launcher.conf</code>. Разрешение применяется после перезапуска ANE.
          </span>
        </p>
        <button className="btn" disabled aria-describedby={`${ids}-lock`}>Изменить яркость штатного времени</button>
        {dryRun
          ? <DryRunButton run={dryRun} />
          : <p className="field__help">{info.device === "quasar" ? "Этот режим рисует Quasar — ANE в него не пишет." : "Этот режим — только предпросмотр."}</p>}
      </div>
    );
  }
  const holdPicker = (
    <Segmented<string>
      wide
      label="Сколько держать"
      value={String(hold)}
      onChange={(v) => setHold(Number(v))}
      options={(ok?.holds ?? [60, 300, 900]).filter((h) => h > 0).map((h) => ({ value: String(h), label: HOLD_LABEL[h] ?? `${h} с` }))}
    />
  );
  return (
    <div className="devact">
      {info.device === "quasar" ? (
        <>
          <div className="row">
            <Badge tone="ok">Проверено на колонке</Badge>
            <CapBadge status="available" />
          </div>
          {!current && ok && <p className="field__help">Яркость времени станет доступна после свежего чтения дисплея.</p>}
          {current && ok && ok.display.kind !== "time" && (
            <p className="field__help">Сейчас на дисплее не время (возможно, анимация Алисы) — подождите, пока Quasar снова покажет часы.</p>
          )}
          <button className="btn btn--primary" onClick={() => void run("dim")} disabled={!canDim} aria-busy={pending === "dim"}
            aria-describedby={`${ids}-dim`}>
            <Icon name="sliders" size={15} className={pending === "dim" ? "spin" : ""} />
            {pending === "dim" ? "Отправляю…" : `Яркость времени ${toPercent(settings.brightness)}% ${showEnabled ? `на ${HOLD_LABEL[hold]}` : "до 1 мин"}`}
          </button>
          {showEnabled && holdPicker}
          <p className="field__help" id={`${ids}-dim`}>
            ANE один раз меняет яркость тех сегментов, на которых Quasar показывает время.
            {showEnabled ? " С удержанием яркость применяется и к новому штатному кадру." :
              " Для ручного возврата нажмите «Вернуть штатные часы». При перерисовке дисплей переходит к Quasar; предельное время — 1 минута."}
          </p>
        </>
      ) : !showEnabled ? (
        <>
          <CapBadge status="locked" />
          <p className="field__help">В этом режиме доступен предпросмотр. Чтобы изменить яркость штатных часов, откройте режим «Время».</p>
          {dryRun && <DryRunButton run={dryRun} />}
        </>
      ) : info.device !== "ane" ? (
        <p className="field__help">{info.note}</p>
      ) : (
        <>
          {!current && ok && <p className="field__help">Показ станет доступен после свежего чтения дисплея: последнее чтение устарело.</p>}
          <div className="devact__row">
            <button className="btn btn--primary" onClick={() => void run("once")} disabled={!canShow} aria-busy={pending === "once"}>
              <Icon name="send" size={15} className={pending === "once" ? "spin" : ""} />
              {pending === "once" ? "Отправляю…" : "Показать один раз"}
            </button>
            <button className="btn" onClick={() => void run("hold")} disabled={!canShow} aria-busy={pending === "hold"}
              aria-describedby={`${ids}-hold`}>
              <Icon name="clock" size={15} className={pending === "hold" ? "spin" : ""} />
              {pending === "hold" ? "Отправляю…" : `Временно, ${HOLD_LABEL[hold]}`}
            </button>
          </div>
          {holdPicker}
          {dryRun && <DryRunButton run={dryRun} />}
          <p className="field__help" id={`${ids}-hold`}>
            «Один раз» — до смены минуты, потом Quasar вернёт время. «Временно» — ANE раз в секунду проверяет дисплей,
            возвращает кадр после смены минуты, уступает анимациям Алисы и сам вернёт часы по истечении. Пустой текст
            гасит дисплей на это время. Постоянного показа нет: проверенного безопасного механизма для него не существует.
          </p>
        </>
      )}
      <button className="btn" onClick={() => void run("restore")} disabled={!canRestore} aria-busy={pending === "restore"}>
        <Icon name="refresh" size={15} className={pending === "restore" ? "spin" : ""} />
        {pending === "restore" ? "Возвращаю…" : "Вернуть штатные часы"}
      </button>
      {ok?.restoreError && ok.controller !== "ane" && (
        <p className="feedback feedback--warn" role="status">
          Возврат штатных часов не подтверждён: {ok.restoreError} Снимок часов сохранён — нажмите «Вернуть штатные
          часы» ещё раз. Quasar и сам перерисует время при смене минуты.
        </p>
      )}
      <div className="devact__feedback" aria-live="polite">
        {feedback && <p className={`feedback feedback--${feedback.tone}`}>{feedback.text}</p>}
      </div>
    </div>
  );
}

/* ---------- Editor: modes and indicators ---------- */

const DEVICE_BADGE = {
  ane: { tone: "ok" as const, text: "можно показать на колонке" },
  quasar: { tone: "idle" as const, text: "на колонке — часы Quasar" },
  preview: { tone: "muted" as const, text: "только предпросмотр" },
};

/** Tabs with a roving tab stop: arrows, Home and End move between modes. */
function ModeTabs({ value, onChange, id }: { value: DisplayMode; onChange: (m: DisplayMode) => void; id: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const key = (i: number) => (e: KeyboardEvent<HTMLButtonElement>) => {
    const n = MODES.length;
    const next = e.key === "ArrowRight" ? (i + 1) % n : e.key === "ArrowLeft" ? (i + n - 1) % n
      : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : null;
    if (next === null) return;
    e.preventDefault();
    onChange(MODES[next]!.id);
    refs.current[next]?.focus();
  };
  return (
    <div className="modetabs" role="tablist" aria-label="Что показывать на дисплее">
      {MODES.map((m, i) => (
        <button key={m.id} ref={(el) => { refs.current[i] = el; }} role="tab" type="button"
          id={`${id}-tab-${m.id}`} aria-controls={`${id}-panel`} aria-selected={value === m.id}
          tabIndex={value === m.id ? 0 : -1} className="modetabs__tab" onClick={() => onChange(m.id)} onKeyDown={key(i)}>
          {m.label}
          {m.device === "preview" && <span className="sr-only"> (только предпросмотр)</span>}
        </button>
      ))}
    </div>
  );
}

export function IndicatorChecks({ settings, frame }: { settings: DisplaySettings; frame: PreviewFrame }) {
  const id = useId();
  const blink = blinksColon(settings);
  return (
    <fieldset className="indicators" aria-describedby={`${id}-help`}>
      <legend className="indicators__legend">Индикаторы предпросмотра</legend>
      <div className="indicators__grid">
        {INDICATORS.map((ind) => {
          const automatic = blink && (ind.id === "upper" || ind.id === "lower");
          return (
            <label key={ind.id} className={`indicator${frame[ind.id] ? " is-on" : ""}${automatic ? " is-fixed" : ""}`}>
              <input type="checkbox" checked={frame[ind.id]} disabled={automatic}
                onChange={(e) => setPreviewIndicator(ind.id, e.target.checked)} />
              <svg className="indicator__glyph" viewBox="0 0 24 24" aria-hidden="true">
                {ind.id === "upper" && <><circle cx="12" cy="7" r="3" className="ig-on" /><circle cx="12" cy="17" r="3" className="ig-off" /></>}
                {ind.id === "lower" && <><circle cx="12" cy="7" r="3" className="ig-off" /><circle cx="12" cy="17" r="3" className="ig-on" /></>}
                {ind.id === "minus" && <rect x="5" y="10.5" width="14" height="3" rx="1.5" className="ig-on" />}
                {ind.id === "degree" && <circle cx="12" cy="12" r="5" className="ig-ring" />}
              </svg>
              <span className="indicator__text">
                <span className="indicator__label">{ind.label}</span>
                <span className="indicator__led">{ind.led}</span>
              </span>
            </label>
          );
        })}
      </div>
      <p className="field__help" id={`${id}-help`}>
        {blink ? "Мигание управляет обеими точками. Выключите его, чтобы вернуть сохранённые настройки точек. "
          : "Ручные настройки применяются во всех режимах. "}
        {PLACEMENT_SOURCE}
      </p>
    </fieldset>
  );
}

function TimerControls({ settings, now }: { settings: DisplaySettings; now: number }) {
  const id = useId();
  const left = timerLeft(settings.timerTotal, settings.timerStartedAt, now);
  const running = settings.timerStartedAt !== null && left > 0;
  const minutes = Math.floor(settings.timerTotal / 60);
  return (
    <div className="mode-fields">
      <div className="field">
        <div className="field__head">
          <label htmlFor={`${id}-min`}>Длительность, минут</label>
          <span className="field__value">{minutes}:{String(settings.timerTotal % 60).padStart(2, "0")}</span>
        </div>
        <input id={`${id}-min`} className="input input--num" type="number" min={1} max={99} value={minutes}
          disabled={running}
          onChange={(e) => {
            const m = Math.round(Number(e.target.value));
            if (m >= 1 && m <= 99) setDisplay({ timerTotal: m * 60, timerStartedAt: null });
          }} />
      </div>
      <div className="row">
        <button className="btn" onClick={() => setDisplay({ timerStartedAt: running ? null : now - (settings.timerTotal - left) * 1000 })}>
          <Icon name={running ? "pause" : "play"} size={14} /> {running ? "Остановить" : left === 0 ? "Запустить снова" : "Запустить"}
        </button>
        <button className="btn btn--ghost" onClick={() => setDisplay({ timerStartedAt: null })} disabled={settings.timerStartedAt === null}>
          Сбросить
        </button>
      </div>
    </div>
  );
}

export function ModeFields({ settings, now, socTemp }: { settings: DisplaySettings; now: number; socTemp: number | null }) {
  const id = useId();
  const unsupported = Array.from(settings.text).filter((c) => !isSupported(c));
  switch (settings.mode) {
    case "time":
      return (
        <div className="mode-fields">
          <Switch row checked={settings.hour12} onChange={(v) => setDisplay({ hour12: v })} label="12-часовой формат (предпросмотр)" />
          <Switch row checked={settings.blink} onChange={(v) => setDisplay({ blink: v })} label="Мигающее двоеточие (предпросмотр)" />
        </div>
      );
    case "text":
      return (
        <div className="mode-fields">
          <div className="field">
            <div className="field__head">
              <label htmlFor={`${id}-text`}>Текст, до 4 символов</label>
              <span className="field__value">{Array.from(settings.text).length}/4</span>
            </div>
            <input id={`${id}-text`} className="input input--display" maxLength={4} value={settings.text} spellCheck={false}
              autoComplete="off" onChange={(e) => setDisplay({ text: e.target.value })}
              aria-describedby={`${id}-help`} aria-invalid={unsupported.length > 0} />
            <span id={`${id}-help`} className="field__help">
              {unsupported.length > 0 && <>Символы «{unsupported.join("")}» не отображаются на 7-сегментном дисплее. </>}
              Доступны: <code>{SUPPORTED_CHARS.replace(" ", "")}</code>. «-» в тексте — средний сегмент цифры, не отдельный минус.
            </span>
          </div>
        </div>
      );
    case "date":
      return (
        <div className="mode-fields mode-fields--pair">
          <Segmented<DisplaySettings["dateOrder"]> wide label="Порядок" value={settings.dateOrder}
            onChange={(v) => setDisplay({ dateOrder: v })}
            options={[{ value: "dm", label: "День, месяц" }, { value: "md", label: "Месяц, день" }]} />
          <Segmented<DisplaySettings["dateSep"]> wide label="Разделитель" value={settings.dateSep}
            onChange={(v) =>
              setDisplay(
                settings.indicatorsManual
                  ? { dateSep: v, indicators: { ...settings.indicators, upper: v === "colon", lower: true } }
                  : { dateSep: v },
              )
            }
            options={[{ value: "dot", label: "Точка" }, { value: "colon", label: "Двоеточие" }]} />
        </div>
      );
    case "temp":
      return (
        <div className="mode-fields">
          <div className="field">
            <div className="field__head">
              <label htmlFor={`${id}-t`}>Температура, °</label>
              <span className="field__value">{TEMP_MIN}…{TEMP_MAX}</span>
            </div>
            <div className="row">
              <input id={`${id}-t`} className="input input--num" type="number" min={TEMP_MIN} max={TEMP_MAX} step={1}
                value={settings.temp}
                onChange={(e) => { const v = Math.round(Number(e.target.value)); if (validTemp(v)) setDisplay({ temp: v }); }} />
              {socTemp !== null && (
                <button className="btn btn--ghost" onClick={() => setDisplay({ temp: Math.round(socTemp) })}
                  title="Датчик процессора колонки — это не температура в комнате">
                  С процессора колонки: {Math.round(socTemp)}°
                </button>
              )}
            </div>
            <span className="field__help">Число вводится вручную. Погоду Quasar получает из облака — локально её не прочитать.</span>
          </div>
        </div>
      );
    case "timer":
      return <TimerControls settings={settings} now={now} />;
  }
}

/* ---------- Page ---------- */

export function ClockStudio({ status, demo }: PageProps) {
  const [now, setNow] = useState(() => new Date());
  const settings = useDisplay();
  const { mode, brightness, body, source } = settings;
  const ids = useId();
  const live = !demo && status?.mode === "live";
  const clock = useLive("clock", live);
  const clockFresh = useFreshness("clock", clock);
  const metrics = useLive("metrics", live && mode === "temp");
  const socTemp = metrics.value?.state === "ok" ? metrics.value.temperature_c : null;

  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 500);
    return () => window.clearInterval(id);
  }, []);

  const frame = displayFrame(settings, now);
  const info = modeInfo(mode);
  const badge = info.device === "ane" && !clock.value?.showEnabled ? DEVICE_BADGE.preview : DEVICE_BADGE[info.device];
  const percent = toPercent(brightness);
  const quasarRaw = clock.lastOk?.display.brightnessRaw ?? null;

  return (
    <div className="studio">
      <div className="studio__main">
        <section className="stage stage--clock" aria-label="Дисплей часов">
          <div className="stage__bar">
            <Icon name="eye" size={14} />
            <span>
              <strong>Предпросмотр в браузере.</strong> Здесь видно запрошенное. Что реально горит на колонке — в
              блоке «Колонка сейчас» ниже.
            </span>
          </div>
          <div className="stage__view stage__view--clock">
            <SegmentDisplay frame={frame} brightness={brightness} label={describePreview(settings, frame)} />
          </div>
          <div className="clock-editor">
            <ModeTabs value={mode} onChange={(m) => setDisplay({ mode: m })} id={ids} />
            <div className="clock-editor__panel" role="tabpanel" id={`${ids}-panel`} aria-labelledby={`${ids}-tab-${mode}`}>
              <p className="clock-editor__note">
                <Badge tone={badge.tone}>{badge.text}</Badge>
                <span>{info.note}</span>
              </p>
              <ModeFields settings={settings} now={now.getTime()} socTemp={socTemp} />
              <IndicatorChecks settings={settings} frame={frame} />
            </div>
          </div>
        </section>
        <DeviceNow state={clock} fresh={clockFresh} live={live} demo={!!demo} settings={settings} />
      </div>

      <div className="panel">
        <section className="panel__section" aria-labelledby={`${ids}-look`}>
          <h2 className="panel__section-title" id={`${ids}-look`}>Яркость</h2>
          <RangeField label="Яркость кадра" value={brightness} display={`${percent}% · ${rawFor(percent)}/170`}
            min={0.01} max={1} step={0.01} onChange={(v) => setDisplay({ brightness: v })} />
          <dl className="bright-split">
            <div><dt>Предпросмотр</dt><dd>{percent}% яркости рисунка</dd></div>
            <div><dt>Выбранная яркость кадра</dt><dd>{rawFor(percent)} из 170 (ШИМ)</dd></div>
            <div><dt>Штатные часы Quasar</dt><dd>{quasarRaw === null ? "нет чтения" : `${quasarRaw} из 170, своя настройка`}</dd></div>
          </dl>
        </section>

        <section className="panel__section" aria-labelledby={`${ids}-dev`}>
          <h2 className="panel__section-title" id={`${ids}-dev`}>Колонка</h2>
          <DeviceActions clock={clock.value} current={clockFresh.kind === "live"} settings={settings} refresh={clock.retry} live={live} />
          <Switch row checked={source === "device"} onChange={(v) => setDisplay({ source: v ? "device" : "preview" })}
            label="Станция на дашборде показывает колонку" />
        </section>

        <section className="panel__section" aria-labelledby={`${ids}-body`}>
          <h2 className="panel__section-title" id={`${ids}-body`}>Вид станции</h2>
          <div className="field">
            <div className="field__head" aria-hidden="true">
              <span>Цвет корпуса на дашборде</span>
              <Badge tone="muted">только вид</Badge>
            </div>
            <Segmented<BodyColor> wide label="Цвет корпуса на дашборде, только оформление" value={body}
              onChange={(v) => setDisplay({ body: v })} options={BODY_COLORS} />
            <p className="field__help">Оформление станции в ANE. На колонку не передаётся.</p>
          </div>
        </section>
      </div>
    </div>
  );
}
