import type { ReactNode } from "react";
import { describeDevice, percentOfMax, type ClockOk } from "../lib/clock";
import { clockTime, freshnessLabel, type Freshness } from "../lib/freshness";
import { useEvents } from "../lib/events";
import type { Link } from "../lib/link";
import type { Spotify } from "../lib/live";
import { describeRing, type RgbOk } from "../lib/rgb";
import type { Tone } from "../lib/status";
import { useFreshness, useLive } from "../lib/useLive";
import { Badge, Dot, EmptyState, Panel } from "./ui";

/*
 * "What the station is doing right now", from the same shared telemetry channels the studios
 * and the terminal use. Each row shows its own freshness; a reading that is not current is
 * labelled with its time instead of being shown as live.
 */

/** Overview cadence for the display and the ring: the studios read them every 5 s, the overview
 *  does not need to (fewer ADB requests on the default page). */
export const OVERVIEW_MS = 15_000;

const RANK = { live: 0, waiting: 1, stale: 2, offline: 3 } as const;
/** The less current of two freshness values. */
function worse(a: Freshness & { now: number }, b: Freshness & { now: number }) {
  return RANK[b.kind] > RANK[a.kind] ? b : a;
}

const CLOCK_OWNER = { ane: "ANE (временный показ)", quasar: "Quasar — штатные часы", unknown: "возврат часов не подтверждён" } as const;
const RING_OWNER = { ane: "ANE (временный показ)", quasar: "анимация Quasar", idle: "покой — никто не рисует", unknown: "не определён" } as const;
const PLAYBACK = { idle: "ожидание", loading: "загрузка", playing: "играет", paused: "пауза", external: "другой источник (AirPlay/YouTube)" } as const;

function Row({ label, tone, value, note, fresh }: {
  label: string; tone: Tone; value: ReactNode; note?: ReactNode; fresh: (Freshness & { now: number }) | null;
}) {
  const old = fresh && fresh.kind !== "live" ? fresh.kind : null;
  return (
    <li className={`now__row${old ? " now__row--old" : ""}`} data-freshness={fresh?.kind ?? "none"}>
      <span className="now__label"><Dot tone={old === "offline" ? "bad" : old ? "warn" : tone} /> {label}</span>
      <span className="now__value">{value}</span>
      <span className={`now__fresh${old ? " now__fresh--old" : ""}`}>{fresh ? freshnessLabel(fresh, fresh.now) : ""}</span>
      {note && <span className="now__note">{note}</span>}
    </li>
  );
}

/** What can honestly be said about Quasar from the two readings that involve it. */
export function quasarSummary(clock: ClockOk | null, rgb: RgbOk | null): { tone: Tone; text: string } {
  if (!clock && !rgb) return { tone: "idle", text: "нет данных" };
  const parts: string[] = [];
  if (clock) {
    if (clock.controller === "quasar") parts.push("рисует часы на дисплее");
    else if (clock.controller === "ane") parts.push("часы временно заменены ANE");
    if (clock.quasar?.clockEnabled === false) parts.push("часы выключены в настройках");
  }
  if (rgb) parts.push(rgb.controller === "quasar" ? "показывает анимацию на кольце" : rgb.controller === "idle" ? "кольцо в покое" : "");
  const text = parts.filter(Boolean).join(", ");
  return { tone: clock?.controller === "quasar" || rgb?.controller === "quasar" ? "ok" : "idle", text: text || "владелец дисплея и кольца не определён" };
}

export function playbackSummary(s: Spotify): string {
  if (!s.receiver) return "приёмник Spotiya не запущен";
  if (!s.connected) return "приёмник запущен, не подключён к Spotify";
  return PLAYBACK[s.playback];
}

export function StationNow({ live, link }: { live: boolean; link: Link }) {
  const clock = useLive("clock", live, OVERVIEW_MS);
  const rgb = useLive("rgb", live, OVERVIEW_MS);
  const spotify = useLive("spotify", live);
  const clockF = useFreshness("clock", clock, OVERVIEW_MS);
  const rgbF = useFreshness("rgb", rgb, OVERVIEW_MS);
  const spotifyF = useFreshness("spotify", spotify);
  const c = clock.lastOk;
  const r = rgb.lastOk;
  const s = spotify.lastOk;
  const q = quasarSummary(c, r);

  return (
    <Panel title="Станция сейчас" desc="Только чтение · каждое значение со своей отметкой времени" className="glass">
      {!live ? (
        <EmptyState icon="link" title={link.kind === "demo" ? "Демо-режим" : "Колонка не опрашивается"}>
          <p>{link.hint}</p>
        </EmptyState>
      ) : (
        <ul className="now">
          <Row label="Связь" tone={link.tone} value={<Badge tone={link.tone}>{link.label}</Badge>} note={link.hint} fresh={null} />
          <Row label="Quasar" tone={q.tone} value={q.text}
            note="Процесс Quasar напрямую не проверяется: вывод по тому, кто управляет дисплеем и кольцом."
            fresh={c && r ? worse(clockF, rgbF) : c ? clockF : r ? rgbF : null} />
          <Row label="Дисплей" tone={c ? "ok" : "idle"}
            value={c ? `${describeDevice(c.display)} · яркость ${c.display.brightnessRaw}/${c.display.brightnessMax} (${percentOfMax(c.display)}%)` : clock.value?.state !== undefined && clock.value.state !== "ok" ? clock.value.message : "ожидаю чтение"}
            note={c ? `Управляет: ${CLOCK_OWNER[c.controller]}` : undefined} fresh={c || clock.error ? clockF : null} />
          <Row label="Кольцо" tone={r ? "ok" : "idle"}
            value={r ? `${describeRing(r.ring)} · яркость ${r.ring.brightnessRaw}/${r.ring.brightnessMax}` : rgb.value?.state !== undefined && rgb.value.state !== "ok" ? rgb.value.message : "ожидаю чтение"}
            note={r ? `Управляет: ${RING_OWNER[r.controller]}${r.stockPatterns ? ` · штатных анимаций Quasar: ${r.stockPatterns}` : ""}` : undefined}
            fresh={r || rgb.error ? rgbF : null} />
          <Row label="Spotify (Spotiya)" tone={s?.connected ? "ok" : "idle"}
            value={s ? playbackSummary(s) : spotify.value?.state !== undefined && spotify.value.state !== "ok" ? spotify.value.message : "ожидаю чтение"}
            note={s ? `Приёмник: ${s.receiver ? "запущен" : "нет"} · супервизор: ${s.supervisor ? "запущен" : "нет"}${s.volume !== null ? ` · громкость ${s.volume}` : ""} · Soloist бэкендом не отслеживается` : undefined}
            fresh={s || spotify.error ? spotifyF : null} />
        </ul>
      )}
    </Panel>
  );
}

export function ChangeLog() {
  const events = useEvents();
  return (
    <Panel title="Журнал изменений" desc="Связь и телеметрия, пока открыта эта вкладка" className="glass">
      <div aria-live="polite">
      {events.length === 0 ? (
        <p className="small subtle">Изменений пока не было. Журнал записывает только реальные переходы между двумя чтениями.</p>
      ) : (
        <ol className="changelog">
          {[...events].reverse().map((e) => (
            <li key={e.id} className="changelog__item">
              <time className="changelog__time" dateTime={new Date(e.at).toISOString()}>{clockTime(e.at)}</time>
              <Dot tone={e.tone} />
              <span>{e.text}</span>
            </li>
          ))}
        </ol>
      )}
      </div>
    </Panel>
  );
}
