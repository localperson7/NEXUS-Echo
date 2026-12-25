import { useEffect, useState } from "react";
import type { PageProps } from "../App";
import { Icon } from "../components/Icon";
import { Callout, CapBadge, Dot, EmptyState, Panel } from "../components/ui";
import type { StationMood } from "../components/Station";
import { Station3D } from "../components/Station3D";
import { ChangeLog, OVERVIEW_MS, StationNow } from "../components/StationNow";
import { Vitals, vitalsNote } from "../components/Vitals";
import { clockTime, freshnessLabel, type Freshness } from "../lib/freshness";
import { formatUptime, type Info } from "../lib/live";
import { formatAgo, formatLatency, PROBE_LABEL, probeTone } from "../lib/status";
import type { StatusPayload } from "../lib/types";
import { useFreshness, useLive } from "../lib/useLive";
import { describePreview, displayFrame, useDisplay } from "../lib/display";
import { deviceFace, describeDevice, percentOfMax, type ClockOk } from "../lib/clock";
import { NowPlaying } from "./LivePanels";

function useNow(intervalMs = 5000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function Dashboard(p: PageProps) {
  const { conn } = p;
  if (conn.kind === "loading") return <DashboardSkeleton />;
  if (conn.kind === "backend-error") return <BackendError {...p} message={conn.message} />;
  return <DashboardReady {...p} status={conn.status} />;
}

function DashboardSkeleton() {
  return (
    <div className="dash" aria-busy="true">
      <p className="sr-only" role="status">
        Загружаю состояние колонки…
      </p>
      <div className="dash__top" aria-hidden="true">
        <div className="hero glass hero--skeleton">
          <div className="skeleton-line skeleton-line--sm" />
          <div className="skeleton-line skeleton-line--lg" />
          <div className="skeleton-line skeleton-line--md" />
        </div>
        <div className="glass hero--skeleton">
          <div className="skeleton-line skeleton-line--sm" />
          <div className="skeleton-line" />
        </div>
      </div>
    </div>
  );
}

function BackendError({ message, refresh, setDemo, busy }: PageProps & { message: string }) {
  return (
    <div className="panel">
      <EmptyState
        tone="bad"
        icon="unplug"
        title="Нет связи с локальным бэкендом"
        actions={
          <>
            <button className="btn btn--primary" onClick={() => refresh()} disabled={busy} aria-busy={busy}>
              <Icon name="refresh" size={15} className={busy ? "spin" : ""} /> Повторить
            </button>
            <button className="btn" onClick={() => setDemo(true)}>
              <Icon name="flask" size={15} /> Открыть демо-режим
            </button>
          </>
        }
      >
        <p className="empty__error" role="alert">
          {message}
        </p>
        <p>
          Пока бэкенд недоступен, панель не показывает данных о колонке. Запустите его командой{" "}
          <code>./scripts/dev.sh</code> или <code>cargo run</code> в каталоге <code>backend/</code>.
        </p>
      </EmptyState>
    </div>
  );
}

function stationMood(status: StatusPayload, playing: boolean): StationMood {
  if (status.mode !== "live") return "idle";
  if (status.device.overall === "offline") return "offline";
  return playing ? "playing" : "online";
}

/* ---------- Hero ---------- */

const CONTROLLER = { ane: "показывает ANE", quasar: "часы Quasar", unknown: "возврат часов не подтверждён" } as const;

/**
 * What the station's display shows: the speaker's own reading (marked when it is not current)
 * or the Clock Studio preview (a local setting, never sent to the speaker).
 */
export function DisplayReadout({ go, device, wanted, fresh }: {
  go: PageProps["go"]; device: ClockOk | null; wanted: boolean; fresh: Freshness;
}) {
  const d = useDisplay();
  const parts = d.mode === "time"
    ? [d.hour12 ? "время, 12 ч" : "время, 24 ч"]
    : [describePreview(d, displayFrame(d, new Date()))];
  const old = device && fresh.kind !== "live" && fresh.okAt !== null ? (fresh.kind === "offline" ? "offline" : "stale") : null;
  const reading = device && `${describeDevice(device.display)} · яркость ${percentOfMax(device.display)}% · ${CONTROLLER[device.controller]}`;
  return (
    <p className={`hero__display${old ? ` hero__display--${old}` : ""}`} data-freshness={device || wanted ? fresh.kind : "preview"}>
      {device && !old && <span>Дисплей колонки: {reading}</span>}
      {device && old && (
        <span role="status">
          {old === "offline" ? "Нет связи с колонкой" : "Устарело"} · последнее чтение дисплея в {clockTime(fresh.okAt!)}: {reading}
        </span>
      )}
      {!device && wanted && <span>Дисплей колонки: {fresh.kind === "waiting" ? "ожидание чтения" : "чтение недоступно"}</span>}
      {!device && !wanted && <span>Предпросмотр: {parts.filter(Boolean).join(", ")} · яркость {Math.round(d.brightness * 100)}%</span>}
      <button className="link-btn" onClick={() => go("clock")}>
        Изменить в Clock Studio
      </button>
    </p>
  );
}

function Hero({ p, status, info, uptime, uptimeStale }: {
  p: PageProps; status: StatusPayload; info: Info | null; uptime: number | null; uptimeStale: Freshness["kind"] | null;
}) {
  const { refresh, busy, go } = p;
  const now = useNow();
  const view = p.link;
  const demo = p.demo || status.synthetic;
  const live = status.mode === "live" && !demo;
  const spotify = useLive("spotify", live);
  // The real ring, read back from the speaker. Shown only from a reading, never lit for effect.
  const rgb = useLive("rgb", live, OVERVIEW_MS);
  const rgbReading = useFreshness("rgb", rgb, OVERVIEW_MS);
  const rgbFresh = view.kind === "offline" ? "offline" : rgbReading.kind;
  const display = useDisplay();
  const wantDevice = live && display.source === "device";
  const clock = useLive("clock", wantDevice);
  const clockReading = useFreshness("clock", clock);
  const clockFresh = view.kind === "offline" ? { ...clockReading, kind: "offline" as const } : clockReading;
  // The last real reading, live or cached; a cached one is always drawn and described as such.
  const face = wantDevice ? clock.lastOk : null;
  const staleFace = face && clockFresh.kind !== "live" ? freshnessLabel(clockFresh, clockFresh.now) : null;
  const playing = spotify.value?.state === "ok" && spotify.value.playback === "playing";
  const unconfigured = status.mode === "unconfigured";
  const reachable = status.services.filter((s) => s.state === "reachable").length;
  const identity = [
    info?.model ?? "Яндекс Станция Мини 2 с часами",
    info?.firmware && `прошивка ${info.firmware}`,
    info?.kernel && `Linux ${info.kernel}`,
  ].filter(Boolean).join(", ");

  return (
    <section className="hero glass" aria-labelledby="device-name">
      <div className="hero__stage">
        <Station3D mood={stationMood(status, playing)} device={face ? deviceFace(face) : null} stale={staleFace}
          ring={rgb.lastOk?.ring.leds ?? null} ringFresh={live ? rgbFresh : null}
          live={live} demo={demo} />
        <DisplayReadout go={go} device={face} wanted={wantDevice} fresh={clockFresh} />
      </div>
      <div className="hero__body">
        <p className={`hero__state hero__state--${view.tone}`} data-link={view.kind}>
          <Dot tone={view.tone} />
          <span>{view.label}</span>
          <span className="hero__hint">{view.hint}</span>
        </p>
        <h2 className="hero__name" id="device-name">
          {status.synthetic ? "Станция Мини 2 (демо)" : info?.hostname ?? "Станция Мини 2"}
        </h2>
        <p className="hero__model">{identity}</p>

        <dl className="hero__facts">
          <div>
            <dt>Адрес</dt>
            <dd className="mono">{status.device.host ?? "не задан"}</dd>
          </div>
          <div>
            <dt>Работает</dt>
            <dd>
              {uptime === null ? "—" : formatUptime(uptime)}
              {uptime !== null && uptimeStale && (
                <span className={`stale-tag${uptimeStale === "offline" ? " stale-tag--offline" : ""}`}>
                  {uptimeStale === "offline" ? "нет связи" : "устарело"}
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>Сервисы</dt>
            <dd>{status.services.length ? `${reachable} из ${status.services.length}` : "—"}</dd>
          </div>
          <div>
            <dt>Проверено</dt>
            <dd>{formatAgo(status.checked_at_ms, now)}</dd>
          </div>
        </dl>

        {status.services.length > 0 && (
          <ul className="hero__services" aria-label="Сервисы колонки">
            {status.services.map((s) => (
              <li key={s.id} className={`chip chip--${probeTone(s.state)}`}>
                <Dot tone={probeTone(s.state)} />
                <span>{s.label}</span>
                <span className="chip__meta">{s.latency_ms === null ? PROBE_LABEL[s.state] : formatLatency(s.latency_ms)}</span>
              </li>
            ))}
          </ul>
        )}

        <div className="hero__actions">
          <button className={unconfigured ? "btn" : "btn btn--primary"} onClick={() => refresh()} disabled={busy} aria-busy={busy}>
            <Icon name="refresh" size={15} className={busy ? "spin" : ""} /> Проверить сейчас
          </button>
          <button className={unconfigured ? "btn btn--primary" : "btn"} onClick={() => go("connection")}>
            <Icon name="link" size={15} /> {unconfigured ? "Настроить подключение" : "Подключение"}
          </button>
          <button className="btn btn--ghost" onClick={() => go("terminal")}>
            <Icon name="terminal" size={15} /> Терминал
          </button>
        </div>
      </div>
    </section>
  );
}

/* ---------- Page ---------- */

function DashboardReady(p: PageProps & { status: StatusPayload }) {
  const { status, setDemo, go } = p;
  const live = status.mode === "live";
  const metrics = useLive("metrics", live);
  const info = useLive("info", live);
  const metricsFresh = useFreshness("metrics", metrics);
  // Last real readings: shown even when no longer current, but then marked with their time.
  const m = metrics.lastOk;
  const i = info.lastOk;
  const mStale = m && metricsFresh.kind !== "live" && metricsFresh.kind !== "waiting" ? metricsFresh.kind : null;
  const note = status.synthetic ? "В демо-режиме колонка не опрашивается: показатели не выводятся."
    : !live ? "Показатели появятся, когда будет задан адрес колонки."
    : vitalsNote(metricsFresh, "Графики строятся по замерам этой вкладки, обновление каждые 10 секунд.");

  return (
    <div className="dash">
      {live && status.device.overall === "offline" && (
        <Callout tone="warn" icon="alert" title="Колонка не отвечает">
          Проверьте, что колонка включена и в той же сети, что адрес <code>{status.device.host}</code> не изменился
          (DHCP) и что сервисы ADB, SSH и Luna запущены.{" "}
          <button className="link-btn" onClick={() => go("connection")}>
            Подробнее о проверках
          </button>
        </Callout>
      )}

      <div className="dash__top">
        <Hero p={p} status={status} info={i} uptime={m?.uptime_seconds ?? null} uptimeStale={mStale} />
        <NowPlaying demo={p.demo || !live} />
      </div>

      <Vitals metrics={m} info={i} note={note} fresh={live ? metricsFresh : null} />

      <div className="dash__now">
        <StationNow live={live} link={p.link} />
        <ChangeLog />
      </div>

      <div className="dash__bottom">
        <div className="dash__col">
          <Panel title="Сервисы" desc="Проверка доступности без входа и без протоколов" flush className="glass">
            {status.services.length === 0 ? (
              <EmptyState
                icon="link"
                title="Адрес колонки не задан"
                actions={
                  <>
                    <button className="btn" onClick={() => go("connection")}>
                      Как настроить
                    </button>
                    <button className="btn btn--ghost" onClick={() => setDemo(true)}>
                      <Icon name="flask" size={15} /> Посмотреть демо
                    </button>
                  </>
                }
              >
                <p>
                  Создайте <code>ane.local.conf</code> по образцу <code>ane.example.conf</code> и укажите{" "}
                  <code>ANE_DEVICE_HOST</code>. Пока адрес не задан, бэкенд ничего не опрашивает.
                </p>
              </EmptyState>
            ) : (
              <ul className="services">
                {status.services.map((s) => (
                  <li key={s.id} className="svc">
                    <span className="svc__name">
                      {s.label} <span className="svc__port">:{s.port}</span>
                    </span>
                    <span className="svc__state">
                      <Dot tone={probeTone(s.state)} /> {PROBE_LABEL[s.state]}
                    </span>
                    <span className="svc__lat">
                      <span className="sr-only">Задержка </span>
                      {formatLatency(s.latency_ms)}
                    </span>
                    <span className="svc__detail" title={s.detail ?? undefined}>
                      {s.detail ?? "—"}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel title="Доступ к колонке" className="glass">
            <ul className="checklist">
              <li>
                <Icon name="check" size={16} />
                <span>
                  Панель слушает <code>{status.backend.bind}</code>
                </span>
              </li>
              <li>
                <Icon name="check" size={16} />
                <span>Метрики, терминал и Spotify читаются через уже подключённый ADB</span>
              </li>
              <li>
                <Icon name="check" size={16} />
                <span>SSH: только баннер, вход не выполняется</span>
              </li>
              <li>
                <Icon name="check" size={16} />
                <span>
                  Luna: один запрос <code>GET /</code>
                </span>
              </li>
              <li className="is-locked">
                <Icon name="lock" size={16} />
                <span>Управление Spotify включает владелец. Подсветка, часы и пакеты заблокированы.</span>
              </li>
            </ul>
          </Panel>
        </div>

        <Panel title="Возможности" desc="Что уже работает и что ждёт проверки" flush className="glass">
          <ul className="caps caps--grid">
            {status.capabilities.filter((c) => c.status !== "planned").map((c) => (
              <li key={c.id} className="caps__item">
                <div>
                  <div className="caps__title">{c.title}</div>
                  <div className="caps__note">{c.note}</div>
                </div>
                <CapBadge status={c.status} />
              </li>
            ))}
          </ul>
        </Panel>
      </div>
    </div>
  );
}
