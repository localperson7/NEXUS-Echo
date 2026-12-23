import { useEffect, useState, type ReactNode } from "react";
import type { PageProps } from "../App";
import { Icon } from "../components/Icon";
import { Badge, Callout, Dot, KV, Panel } from "../components/ui";
import { CoverArt } from "../components/Visuals";
import { Vitals, vitalsNote } from "../components/Vitals";
import { readingAge, type FreshnessKind } from "../lib/freshness";
import {
  formatBytes, formatClock, formatUptime, percentOf, positionAt, sendSpotify, socName, usageTone,
  type LiveData, type Spotify, type SpotifyAction, type Unavailable,
} from "../lib/live";
import { connectionView, formatAgo } from "../lib/status";
import { useFreshness, useLive, type LiveState } from "../lib/useLive";

/** Re-render every `ms` while `on`; used for relative times and the running track position. */
function useTicker(on: boolean, ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [on, ms]);
  return now;
}

/* ---------- Shared freshness / failure line ---------- */

/** "Обновлено 5 с назад" while live; otherwise says the data is stale or offline and from when. */
function FreshnessLine<K extends keyof LiveData>({ resource, live, retry }: {
  resource: K; live: LiveState<LiveData[K]>; retry: () => void;
}) {
  const f = useFreshness(resource, live);
  if (f.kind === "waiting") return null;
  if (f.kind === "live") return <p className="live-stamp" data-freshness="live">Обновлено {formatAgo(f.okAt!, f.now)}</p>;
  return (
    <div className="live-stamp live-stamp--stale" role="status" data-freshness={f.kind}>
      <Icon name="alert" size={14} />
      <span className="live-stamp__msg">
        {f.kind === "offline" ? "Нет связи." : "Устарело."} {f.reason}
        {f.okAt !== null && ` Показаны ${readingAge(f.okAt, f.now)}.`}
      </span>
      <button className="btn btn--sm" onClick={retry}>Повторить</button>
    </div>
  );
}

function DeviceUnavailable({ value, retry }: { value: Unavailable; retry: () => void }) {
  return (
    <div className="live-empty" role="status">
      <Dot tone={value.state === "unconfigured" ? "idle" : "bad"} />
      <span className="live-empty__msg">{value.message}</span>
      {value.state !== "unconfigured" && <button className="btn btn--sm" onClick={retry}>Повторить</button>}
    </div>
  );
}

/** Loading / backend-unreachable / device-unavailable gate shared by both resources. */
function LiveBody<K extends keyof LiveData>({
  resource, live, retry, loading, children,
}: {
  resource: K;
  live: LiveState<LiveData[K]>;
  retry: () => void;
  loading: string;
  /** `fresh` is false for a reading that is no longer current: nothing may be extrapolated from it. */
  children: (value: Extract<LiveData[K], { state: "ok" }>, fresh: boolean) => ReactNode;
}) {
  const f = useFreshness(resource, live);
  if (live.value === null) {
    return live.error
      ? <FreshnessLine resource={resource} live={live} retry={retry} />
      : <p className="subtle live-loading" role="status">{loading}</p>;
  }
  if (live.value.state !== "ok") return <DeviceUnavailable value={live.value as Unavailable} retry={retry} />;
  const kind: FreshnessKind = f.kind;
  return (
    <>
      {children(live.value as Extract<LiveData[K], { state: "ok" }>, kind === "live")}
      <FreshnessLine resource={resource} live={live} retry={retry} />
    </>
  );
}

/* ---------- Spotify ---------- */

const PLAYBACK_LABEL: Record<Spotify["playback"], string> = {
  idle: "Ожидает трек", loading: "Загрузка трека", playing: "Играет",
  paused: "На паузе", external: "Играет AirPlay или YouTube",
};

function playbackTone(spotify: Spotify) {
  if (!spotify.connected || spotify.service_error) return "warn" as const;
  return spotify.playback === "playing" ? ("ok" as const) : ("muted" as const);
}

function trackTitle(spotify: Spotify) {
  return spotify.title ?? (spotify.connected ? "Нет текущего трека" : "Spotify не подключён");
}

function Timeline({ spotify, receivedAt }: { spotify: Spotify; receivedAt: number | null }) {
  const playing = spotify.playback === "playing";
  const now = useTicker(playing && receivedAt !== null);
  const position = receivedAt === null ? spotify.position_ms : positionAt(spotify, receivedAt, now);
  if (position === null || spotify.duration_ms === null || spotify.duration_ms <= 0) return null;
  return (
    <div className="track-progress">
      <progress aria-label="Позиция текущего трека" max={spotify.duration_ms} value={position} />
      <div className="track-progress__time">
        <span>{formatClock(position)}</span>
        <span>{formatClock(spotify.duration_ms)}</span>
      </div>
    </div>
  );
}

export function SpotifyPlayer({
  spotify, compact = false, refresh, receivedAt = null,
}: {
  spotify: Spotify;
  compact?: boolean;
  refresh: () => void;
  receivedAt?: number | null;
}) {
  const [volume, setVolume] = useState<number | null>(null);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const playing = spotify.playback === "playing";
  const disabled = !spotify.can_control || pending;
  const trackDisabled = disabled || !spotify.has_session || spotify.playback === "loading";
  const selectedVolume = volume ?? spotify.volume;
  const seed = `${spotify.title ?? ""}|${spotify.artist ?? ""}`;

  async function control(action: SpotifyAction) {
    if (pending) return;
    setPending(true);
    setFeedback(null);
    try {
      await sendSpotify(action);
      if (typeof action !== "string") setVolume(null);
      setFeedback({ error: false, message: "Команда принята. Состояние обновится при следующем опросе." });
    } catch (error) {
      setFeedback({ error: true, message: error instanceof Error ? error.message : "Команда не подтверждена." });
    } finally {
      setPending(false);
      refresh();
    }
  }

  const hint = pending ? "Отправляю команду…"
    : feedback?.message
    ?? (!spotify.controls_enabled ? "Управление выключено. Владелец включает его в настройках ANE."
      : !spotify.can_control ? "Управление недоступно для текущего состояния Spotify."
      : !spotify.has_session ? "Выберите колонку и трек в приложении Spotify." : null);

  if (compact) {
    return (
      <div className={`player player--compact${playing ? " is-playing" : ""}`}>
        <CoverArt seed={seed} className="player__cover" />
        <div className="player__meta">
          <Badge tone={playbackTone(spotify)}>{spotify.connected ? PLAYBACK_LABEL[spotify.playback] : "Нет подключения"}</Badge>
          <p className="player__title">{trackTitle(spotify)}</p>
          {spotify.artist && <p className="player__artist">{spotify.artist}</p>}
        </div>
        <div className="player__wide">
          <Timeline spotify={spotify} receivedAt={receivedAt} />
          {spotify.service_error && <Callout tone="warn" icon="alert">Spotiya сообщает об ошибке воспроизведения.</Callout>}
        </div>
        <dl className="player__facts">
          <div>
            <dt>Громкость</dt>
            <dd>{spotify.volume === null ? "—" : `${spotify.volume}%`}</dd>
          </div>
          <div>
            <dt>Приёмник</dt>
            <dd><Dot tone={spotify.receiver ? "ok" : "bad"} />{spotify.receiver ? "работает" : "не найден"}</dd>
          </div>
          <div>
            <dt>Управление</dt>
            <dd>{spotify.controls_enabled ? "разрешено" : "выключено"}</dd>
          </div>
        </dl>
      </div>
    );
  }

  return (
    <div className={`player player--full${playing ? " is-playing" : ""}`}>
      {/* Spotiya 0.10.1 status carries no artwork; the cover is generated from the track name. */}
      <CoverArt seed={seed} className="player__cover" />
      <div className="player__meta">
        <p className="player__state">
          <Badge tone={playbackTone(spotify)}>{spotify.connected ? PLAYBACK_LABEL[spotify.playback] : "Нет подключения"}</Badge>
          {spotify.album && <span className="player__album">{spotify.album}</span>}
        </p>
        <p className="player__title">{trackTitle(spotify)}</p>
        {spotify.artist && <p className="player__artist">{spotify.artist}</p>}

        <Timeline spotify={spotify} receivedAt={receivedAt} />

        <div className="player__controls">
          <button className="round-btn" aria-label="Предыдущий трек" title="Предыдущий трек" disabled={trackDisabled}
            onClick={() => void control("previous")}>
            <Icon name="previous" size={20} />
          </button>
          <button className="round-btn round-btn--main" aria-label={playing ? "Пауза" : "Продолжить"}
            title={playing ? "Пауза" : "Продолжить"} disabled={trackDisabled} aria-busy={pending || undefined}
            onClick={() => void control(playing ? "pause" : "resume")}>
            <Icon name={playing ? "pause" : "play"} size={24} />
          </button>
          <button className="round-btn" aria-label="Следующий трек" title="Следующий трек" disabled={trackDisabled}
            onClick={() => void control("next")}>
            <Icon name="next" size={20} />
          </button>
        </div>

        {selectedVolume !== null && (
          <div className="player__volume">
            <Icon name="volume" size={18} />
            <label className="sr-only" htmlFor="spotify-volume">Громкость</label>
            <input id="spotify-volume" type="range" min={0} max={100} step={1} value={selectedVolume}
              disabled={disabled} onChange={(event) => setVolume(event.currentTarget.valueAsNumber)} />
            <output htmlFor="spotify-volume" className="player__volume-value">{selectedVolume}</output>
            <button className="btn btn--sm" disabled={disabled || volume === null || volume === spotify.volume}
              onClick={() => void control({ volume: selectedVolume })}>Применить</button>
          </div>
        )}

        {spotify.service_error && <Callout tone="warn" icon="alert">Spotiya сообщает об ошибке воспроизведения.</Callout>}
        <p className={`player__hint${feedback?.error ? " is-error" : ""}`} role={feedback?.error ? "alert" : "status"}>
          {hint}
        </p>
      </div>
    </div>
  );
}

export function SpotifyPanel({ demo, compact = false }: { demo: boolean; compact?: boolean }) {
  const { retry, ...live } = useLive("spotify", !demo);
  return (
    <Panel title="Spotify Connect" className="glass"
      actions={compact ? <a className="btn btn--sm" href="#/audio">Открыть</a> : undefined}>
      {demo ? <p className="subtle">Spotify отключён в демо-режиме.</p> : (
        <LiveBody resource="spotify" live={live} retry={retry} loading="Проверяю Spotiya…">
          {(spotify, fresh) => <SpotifyPlayer spotify={spotify} compact={compact} refresh={retry} receivedAt={fresh ? live.receivedAt : null} />}
        </LiveBody>
      )}
    </Panel>
  );
}

/** Dashboard summary of Spotify: the same shared poll as the Spotify page. */
export function NowPlaying({ demo }: { demo: boolean }) {
  const { retry, ...live } = useLive("spotify", !demo);
  return (
    <Panel title="Сейчас играет" className="glass now-playing"
      actions={<a className="btn btn--sm btn--ghost" href="#/audio">Плеер</a>}>
      {demo ? <p className="subtle">Spotify не опрашивается: демо-режим или колонка не настроена.</p> : (
        <LiveBody resource="spotify" live={live} retry={retry} loading="Проверяю Spotiya…">
          {(spotify, fresh) => <SpotifyPlayer spotify={spotify} compact refresh={retry} receivedAt={fresh ? live.receivedAt : null} />}
        </LiveBody>
      )}
    </Panel>
  );
}

function yesNo(ok: boolean, yes: string, no: string) {
  return <span className="live-flag"><Dot tone={ok ? "ok" : "bad"} />{ok ? yes : no}</span>;
}

function ReceiverHealth({ spotify }: { spotify: Spotify }) {
  const tiles: [string, boolean, string, string][] = [
    ["Приёмник", spotify.receiver, "работает", "не найден"],
    ["Супервизор", spotify.supervisor, "работает", "не найден"],
    ["Spotify Connect", spotify.connected, "подключён", "нет связи"],
    ["Ошибки", !spotify.service_error, "нет", "есть"],
  ];
  return (
    <>
      <ul className="health">
        {tiles.map(([label, ok, yes, no]) => (
          <li key={label} className={`health__tile${ok ? "" : " is-bad"}`}>
            <span className="health__label">{label}</span>
            {yesNo(ok, yes, no)}
          </li>
        ))}
      </ul>
      <div className={`control-lock${spotify.controls_enabled ? " is-open" : ""}`}>
        <Icon name={spotify.controls_enabled ? "check" : "lock"} size={18} />
        <div>
          <strong>{spotify.controls_enabled ? "Управление разрешено владельцем" : "Управление выключено"}</strong>
          {!spotify.controls_enabled && (
            <p>
              Добавьте <code>ANE_SPOTIFY_CONTROLS=1</code> в <code>ane.local.conf</code> и перезапустите бэкенд ANE.
              Работает только при локальной привязке без <code>ANE_ALLOW_LAN</code>. Сервис Spotify на колонке не
              перезапускается.
            </p>
          )}
        </div>
      </div>
      <p className="subtle live-note">
        Процессы сверяются по PID-файлам и пути к исполняемому файлу. Обложку Spotiya 0.10.1 не передаёт, поэтому
        рисунок обложки создаётся из названия трека.
      </p>
    </>
  );
}

export function SpotifyPage({ demo }: PageProps) {
  const { retry, ...live } = useLive("spotify", !demo);
  if (demo) {
    return (
      <Panel title="Spotify Connect" className="glass">
        <p className="subtle">Spotify отключён в демо-режиме: колонка не опрашивается, команды не отправляются.</p>
      </Panel>
    );
  }
  const spotify = live.value?.state === "ok" ? live.value : null;
  return (
    <div className="spotify-page">
      <section className={`stage-card glass${spotify?.playback === "playing" ? " is-playing" : ""}`} aria-label="Сейчас играет">
        <LiveBody resource="spotify" live={live} retry={retry} loading="Проверяю Spotiya…">
          {(value, fresh) => <SpotifyPlayer spotify={value} refresh={retry} receivedAt={fresh ? live.receivedAt : null} />}
        </LiveBody>
      </section>
      <Panel title="Приёмник Spotiya" desc="Состояние сервиса на колонке" className="glass">
        {spotify ? <ReceiverHealth spotify={spotify} />
          : <p className="subtle">{live.value ? "Нет данных о приёмнике." : "Ожидаю первый ответ…"}</p>}
      </Panel>
    </div>
  );
}

/* ---------- System monitor page ---------- */

function StorageRow({ label, total, available }: { label: string; total: number | null; available: number | null }) {
  if (total === null || available === null) {
    return (
      <div className="storage__row">
        <span className="storage__name">{label}</span>
        <span className="subtle">нет данных</span>
      </div>
    );
  }
  const used = percentOf(total - available, total) ?? 0;
  const tone = usageTone(used);
  return (
    <div className={`storage__row storage__row--${tone}`}>
      <span className="storage__name">{label}</span>
      <span className="storage__value">{formatBytes(available)} свободно</span>
      <meter className="meter" min={0} max={100} low={80} high={90} optimum={0} value={used} aria-label={`Заполнение ${label}`} />
      <span className="storage__detail">занято {Math.round(used)}% из {formatBytes(total)}</span>
    </div>
  );
}

export function MonitorPage({ demo, conn, status, go }: PageProps) {
  const view = connectionView(conn);
  const now = useTicker(true, 5000);
  const live = !demo && status?.mode === "live";
  const metrics = useLive("metrics", live);
  const info = useLive("info", live);
  const metricsFresh = useFreshness("metrics", metrics);
  // Vitals show the last real reading, marked when it is not current; the panels below keep the latest answer only.
  const m = metrics.value?.state === "ok" ? metrics.value : null;
  const i = info.value?.state === "ok" ? info.value : null;
  const note = demo || status?.synthetic ? "В демо-режиме колонка не опрашивается."
    : !live ? "Показатели появятся, когда будет задан адрес колонки."
    : metricsFresh.kind === "waiting" ? "Считываю показатели…"
    : vitalsNote(metricsFresh, "Графики строятся по замерам этой вкладки, обновление каждые 10 секунд.");

  return (
    <div className="dash">
      <Vitals metrics={metrics.lastOk} info={info.lastOk} note={note} fresh={live ? metricsFresh : null} />
      <div className="monitor-grid">
        <Panel title="Хранилище" desc="Свободное место на разделах колонки" className="glass">
          <div className="storage">
            <StorageRow label="/data" total={m?.storage_total_bytes ?? null} available={m?.storage_available_bytes ?? null} />
            <StorageRow label="/ (rootfs)" total={i?.rootfs_total_bytes ?? null} available={i?.rootfs_available_bytes ?? null} />
          </div>
          {m && m.storage_total_bytes !== null && m.storage_available_bytes !== null
            && (percentOf(m.storage_total_bytes - m.storage_available_bytes, m.storage_total_bytes) ?? 0) >= 90 && (
            <Callout tone="warn" icon="alert" title="На /data почти нет места">
              Когда раздел заполнится, сервисы колонки могут перестать записывать журналы и настройки. Панель ничего не
              удаляет: освободить место можно вручную после проверки содержимого.
            </Callout>
          )}
        </Panel>

        <Panel title="Устройство" desc="Сведения, прочитанные с колонки" className="glass">
          <KV rows={[
            ["Модель", i?.model ?? "—"],
            ["Процессор", [socName(i?.soc ?? null), i?.cpu_cores && `${i.cpu_cores} ядра`].filter(Boolean).join(", ") || "—"],
            ["Ядро", i?.kernel ? `Linux ${i.kernel}` : "—"],
            ["Система", i?.os ?? "—"],
            ["Прошивка", i?.firmware ?? "—"],
            ["Процессы", i?.processes ?? "—"],
            ["Время работы", m?.uptime_seconds == null ? "—" : formatUptime(m.uptime_seconds)],
          ]} />
        </Panel>

        <Panel title="Подключение" desc="Сетевая проверка колонки" className="glass"
          actions={<button className="btn btn--sm" onClick={() => go("connection")}>Настроить</button>}>
          <KV rows={[
            ["Колонка", <span className="live-flag"><Dot tone={view.tone} />{view.label}</span>],
            ["Адрес", status ? <span className="mono">{status.device.host ?? "не задан"}</span> : "—"],
            ["IP в сети", i?.ip ? <span className="mono">{i.ip}</span> : "—"],
            ["Сервисы", status?.services.length
              ? `${status.services.filter((s) => s.state === "reachable").length} из ${status.services.length} отвечают` : "—"],
            ["Проверка", status ? formatAgo(status.checked_at_ms, now) : "—"],
          ]} />
          <p className="subtle live-note">
            Метрики читаются из <code>/proc</code>, <code>df</code> и <code>/sys/class/thermal</code> через уже подключённый ADB.
            Значения, которые колонка не сообщает, не показываются.
          </p>
        </Panel>
      </div>
    </div>
  );
}
