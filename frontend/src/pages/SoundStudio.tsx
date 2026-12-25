import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "../components/Icon";
import {
  audioRequest, durationLabel, FORMATS, languageLabel, playSystemOnStation, searchSounds, sizeLabel,
  SOUND_CATEGORIES, stationBusy, stationRow, systemSoundFeed, uploadAudio,
  type AudioFormat, type AudioItem, type Catalog, type Library, type Playback, type SystemSound,
} from "../lib/sounds";

function message(error: unknown) {
  return error instanceof Error ? error.message : "Не удалось выполнить операцию.";
}

function useAudioResource<T>(path: string, poll?: (data: T) => boolean) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((value) => value + 1);
  useEffect(() => {
    const controller = new AbortController();
    let timer = 0;
    setLoading(true);
    setError(null);
    async function load() {
      try {
        const answer = await audioRequest<T>(path, controller.signal);
        if (!controller.signal.aborted) {
          setData(answer);
          setError(null);
          if (poll?.(answer)) timer = window.setTimeout(load, 1_800);
        }
      } catch (error) {
        if (!controller.signal.aborted) { setData(null); setError(message(error)); }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [path, revision, poll]);
  return { data, error, loading, refresh };
}

function SoundList<T extends { id: string; name: string; title?: string; size: number; format: AudioFormat | null }>({
  items, selected, select, note,
}: { items: T[]; selected: string | undefined; select: (id: string) => void; note?: (item: T) => ReactNode }) {
  if (!items.length) return <p className="sound-empty">Записей для показа нет.</p>;
  return (
    <ul className="sound-list">
      {items.map((item) => (
        <li key={item.id}>
          <button type="button" className="sound-list__item" onClick={() => select(item.id)} aria-pressed={item.id === selected}>
            <span className="sound-list__icon" aria-hidden="true">
              <Icon name="audio-lines" size={16} />
            </span>
            <span className="sound-list__label">
              <strong>{item.title ?? item.name}</strong>
              <small>{item.title && item.title !== item.name ? item.name : (item.format ? FORMATS[item.format].label : "Неизвестный формат")}{note?.(item)}</small>
            </span>
            <span className="sound-list__size">{sizeLabel(item.size)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

const ROOT_STATES = { ok: "прочитан", missing: "отсутствует", partial: "прочитан частично", unreadable: "недоступен" };
const SKIP_REASONS = { link: "ссылка или путь вне каталога", unreadable: "недоступен для чтения", invalid_record: "неподдерживаемый путь или метаданные" };

/** The Bluetooth job is shared with «Мои аудио»: the backend runs one stream at a time. */
export interface StationControl {
  status: Playback | null;
  error: string | null;
  pending: boolean;
  play: (sound: SystemSound) => void;
  stop: () => void;
}

const playbackActive = (status: Playback) => stationBusy(status);

function useStation(demo: boolean): StationControl {
  const playback = useAudioResource<Playback>(`/playback${demo ? "?demo=1" : ""}`, demo ? undefined : playbackActive);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const command = useRef<AbortController | null>(null);
  useEffect(() => () => command.current?.abort(), []);
  async function send(run: (signal: AbortSignal) => Promise<unknown>) {
    if (command.current) return;
    const controller = new AbortController();
    command.current = controller;
    setPending(true);
    setError(null);
    try {
      await run(controller.signal);
    } catch (problem) {
      if (!controller.signal.aborted) setError(message(problem));
    } finally {
      command.current = null;
      if (!controller.signal.aborted) { setPending(false); playback.refresh(); }
    }
  }
  return {
    status: demo ? null : playback.data,
    error: demo ? null : error ?? playback.error,
    pending,
    play: (sound) => void send((signal) => playSystemOnStation(sound.id, signal)),
    stop: () => void send((signal) => audioRequest("/playback/stop", signal, "POST")),
  };
}

function SystemSounds({ demo }: { demo: boolean }) {
  const [scan, setScan] = useState(0);
  const { data, error, loading } = useAudioResource<Catalog>(`/catalog?${demo ? "demo=1" : (scan ? `refresh=1&scan=${scan}` : "")}`);
  const station = useStation(demo);
  const unavailable = demo ? "В демо системные звуки колонки недоступны." : error ?? (data?.state !== "ok" ? data?.message : undefined);
  return <SystemSoundCatalog data={!demo && data?.state === "ok" ? data : null}
    loading={loading && !demo} unavailable={unavailable} demo={demo} station={demo ? undefined : station}
    rescan={() => setScan((value) => value + 1)} />;
}

export function SystemSoundCatalog({ data, loading, unavailable, demo = false, rescan, station }: {
  data: Catalog | null;
  loading: boolean;
  unavailable?: string;
  demo?: boolean;
  rescan: () => void;
  station?: StationControl;
}) {
  const [search, setSearch] = useState("");
  const [language, setLanguage] = useState("");
  const options = data?.languages ?? [];
  const filter = options.some((option) => option.code === language) ? language : "";
  const { groups, count } = useMemo(() => systemSoundFeed(data?.sounds ?? [], search, filter), [data, search, filter]);
  const incomplete = !!data?.skipped?.length || data?.roots?.some((root) => root.state === "partial" || root.state === "unreadable");
  const onStation = stationBusy(station?.status);
  const stationSound = onStation ? data?.sounds.find((sound) => sound.id === station?.status?.id) : undefined;
  const stationNote = !station ? "Воспроизведение на колонке недоступно." : station.status?.message ?? "Проверяю Bluetooth-выход колонки…";

  return (
    <section className="system-sounds glass" aria-labelledby="system-sounds-heading" aria-busy={loading}>
      <div className="system-sounds__toolbar">
        <div className="sound-panel__heading">
          <div className="system-sounds__title-wrap">
            <h2 id="system-sounds-heading">Системные звуки Quasar</h2>
            <p className="system-sounds__stat">
              {data ? `Найдено ${data.total ?? data.sounds.length} · показано ${count}` : "Инвентарь с подключённой колонки"}
            </p>
          </div>
          <div className="system-sounds__actions">
            <span className="sound-dest-pill" title={stationNote}>
              <Icon name="speaker" size={13} />
              <span>{station?.status?.can_play || onStation ? "Колонка · Bluetooth" : "Колонка недоступна"}</span>
            </span>
            <button type="button" className="btn btn--sm" disabled={loading || demo} onClick={rescan} title="Пересканировать звуковые каталоги колонки" aria-label="Сканировать системные звуки">
              <Icon name="refresh" size={14} className={loading ? "spin" : ""} />
              <span>Сканировать</span>
            </button>
          </div>
        </div>

        <div className="sound-filters system-sounds__filters">
          <label className="sound-filter">
            <span className="sound-filter__label">Язык</span>
            <select className="input" value={filter} onChange={(event) => setLanguage(event.target.value)}>
              <option value="">Все языки{data ? ` (${data.total ?? data.sounds.length})` : ""}</option>
              {options.map(({ code, count: languageCount }) => (
                <option key={code} value={code}>{languageLabel(code)} ({languageCount})</option>
              ))}
            </select>
          </label>
          <label className="sound-filter sound-filter--search">
            <span className="sound-filter__label">Поиск</span>
            <div className="input-icon-wrap">
              <Icon name="search" size={15} className="input-icon-wrap__icon" />
              <input className="input input--with-icon" type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Имя или название…" />
            </div>
          </label>
        </div>
      </div>

      {onStation && (
        <div className="system-sounds__playing">
          <Icon name="speaker" size={15} />
          <span role="status">
            <strong>{station?.status?.state === "stopping" ? "Останавливаю" : station?.status?.state === "connecting" ? "Подключаю колонку" : "На колонке"}</strong>
            {" · "}{stationSound?.title ?? "запись из «Моих аудио»"}
          </span>
          <button type="button" className="icon-btn icon-btn--sm" onClick={station?.stop}
            disabled={station?.pending || station?.status?.state === "stopping"}
            title="Остановить воспроизведение на колонке" aria-label="Остановить воспроизведение на колонке">
            <Icon name="stop" size={13} />
          </button>
        </div>
      )}

      {station?.error && <p role="alert" className="sound-error">{station.error}</p>}
      {!station?.error && station?.status?.state === "failed" && <p role="status" className="sound-error">{station.status.message}</p>}
      {loading && <p role="status" className="sound-empty">Читаю список файлов…</p>}
      {unavailable && <p role="status" className="sound-empty">{unavailable}</p>}
      {!loading && incomplete && <p className="field__help">Сканирование неполное. Подробности под списком.</p>}
      {!loading && data && !groups.length && (
        <p className="sound-empty">
          {data.sounds.length ? "По выбранному языку и запросу ничего не найдено." : "В доступных каталогах звуков не найдено."}
        </p>
      )}

      {!loading && groups.length > 0 && (
        <ul className="system-sounds__list" aria-label="Системные звуки по категориям">
          {groups.map(({ category, sounds }) => (
            <Fragment key={category}>
              <li className="system-sounds__section" role="presentation">
                <h3>{SOUND_CATEGORIES[category]}</h3>
                <span className="system-sounds__cat-count" aria-hidden="true">{sounds.length}</span>
              </li>
              {sounds.map((sound) => {
                const format = sound.format ? FORMATS[sound.format].label : sound.extension?.toUpperCase() ?? "Формат неизвестен";
                // The station plays the verified bytes of the file, so an unreadable file cannot play.
                const reason = !sound.format ? "Формат не распознан" :
                  !sound.previewable ? "Файл недоступен для воспроизведения" : null;
                const speaker = station ? stationRow(station.status, sound.id, station.pending)
                  : { kind: "blocked" as const, reason: stationNote };
                const here = speaker.kind === "playing";
                return (
                  <li className="system-sounds__row" key={`${category}-${sound.id}`} data-playing={here ? "true" : undefined}>
                    <span className="sound-row-actions">
                      {reason ? (
                        <span className="sound-play-btn sound-play-btn--disabled" title={reason} aria-hidden="true">
                          <Icon name="alert" size={14} />
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={`icon-btn sound-play-btn sound-play-btn--station${here ? " is-playing" : ""}`}
                          onClick={() => here ? station?.stop() : station?.play(sound)}
                          disabled={here ? speaker.stopping || !!station?.pending : speaker.kind !== "available"}
                          title={here ? "Остановить" : speaker.kind === "blocked" ? speaker.reason : "Играть на колонке"}
                          aria-label={`${here ? "Остановить" : "Играть на колонке"}: ${sound.title} (${sound.path})`}
                        >
                          <Icon name={here ? "stop" : "play"} size={14} />
                        </button>
                      )}
                    </span>
                    <div className="system-sounds__file">
                      <div className="system-sounds__main">
                        <strong>{sound.title}</strong>
                        <span className="system-sounds__meta">
                          <bdi>{sound.name}</bdi> · {format} · {sizeLabel(sound.size)}{sound.duplicate ? " · повтор имени" : ""}
                        </span>
                      </div>
                      <code className="system-sounds__path" title={sound.path}>{sound.path}</code>
                    </div>
                    {reason ? (
                      <span className="system-sounds__reason">{reason}</span>
                    ) : here ? (
                      <span className="system-sounds__active-tag">
                        <Icon name="speaker" size={12} />
                        {speaker.stopping ? "Останавливаю…" : speaker.connecting ? "Подключаю…" : "На колонке"}
                      </span>
                    ) : null}
                  </li>
                );
              })}
            </Fragment>
          ))}
        </ul>
      )}

      {!loading && data?.roots && (
        <footer className="system-sounds__scan">
          <h3>Результаты сканирования</h3>
          <div className="system-sounds__roots">
            {data.roots.map((root) => (
              <span key={root.path} className="system-sounds__root-chip">
                <code>{root.path}</code> · {ROOT_STATES[root.state]}
              </span>
            ))}
          </div>
          {!!data.ignored && <p>Файлов без признаков аудио: {data.ignored}.</p>}
          {data.skipped?.map((file, index) => (
            <p key={index}>
              {file.relative ? `${file.root}/${file.relative}` : file.root ?? "Файл"} · {SKIP_REASONS[file.reason]}
            </p>
          ))}
        </footer>
      )}
    </section>
  );
}

function MyAudio({ demo }: { demo: boolean }) {
  const library = useAudioResource<Library>("/library");
  const playback = useAudioResource<Playback>(`/playback${demo ? "?demo=1" : ""}`, demo ? undefined : playbackActive);
  const [search, setSearch] = useState("");
  const [id, setId] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const upload = useRef<AbortController | null>(null);
  const command = useRef<AbortController | null>(null);
  useEffect(() => () => { upload.current?.abort(); command.current?.abort(); }, []);

  const items = library.data?.items ?? [];
  const shown = searchSounds(items, search);
  const selected = shown.find((item) => item.id === id) ?? shown[0];
  const max = library.data?.max_bytes;
  const transport = playback.data;
  const active = !!transport && playbackActive(transport);
  const playingName = active ? items.find((item) => item.id === transport?.id)?.name ?? "системный звук" : null;

  async function add(file: File | undefined) {
    if (!file || !max || upload.current) return;
    setActionError(null);
    if (file.size > max || !file.size) { setActionError(`Выберите непустой файл размером до ${sizeLabel(max)}.`); return; }
    const controller = new AbortController();
    upload.current = controller;
    setProgress(0);
    try {
      const item = await uploadAudio(file, controller.signal, setProgress);
      setSearch("");
      setId(item.id);
      library.refresh();
    } catch (error) {
      if (!controller.signal.aborted) setActionError(message(error));
    } finally {
      upload.current = null;
      if (!controller.signal.aborted) setProgress(null);
    }
  }

  async function perform(path: string, method: "POST" | "DELETE") {
    if (command.current) return;
    const controller = new AbortController();
    command.current = controller;
    setActionBusy(true);
    setActionError(null);
    try {
      await audioRequest(path, controller.signal, method);
      if (method === "DELETE") { setDeleteId(null); library.refresh(); }
      else playback.refresh();
    } catch (error) {
      if (!controller.signal.aborted) setActionError(message(error));
    } finally {
      command.current = null;
      if (!controller.signal.aborted) setActionBusy(false);
    }
  }

  return (
    <div className="sound-columns">
      <section className="glass sound-panel" aria-labelledby="my-audio-heading">
        <div className="sound-panel__heading">
          <div>
            <h2 id="my-audio-heading">Мои аудио</h2>
            <p>{`Записей ${items.length} · хранение на компьютере`}</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={library.refresh}
            disabled={library.loading}
            title="Обновить аудиотеку"
            aria-label="Обновить аудиотеку"
          >
            <Icon name="refresh" size={15} className={library.loading ? "spin" : ""} />
          </button>
        </div>

        <div
          className={`sound-drop${dragging ? " is-over" : ""}`}
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={(e) => {
            if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDragging(false);
          }}
          onDrop={(e) => { e.preventDefault(); setDragging(false); void add(e.dataTransfer.files[0]); }}
        >
          <Icon name="upload" size={20} />
          <div className="sound-drop__copy">
            <strong>Перетащите аудиофайл</strong>
            <p>MP3, WAV, Ogg Opus или Vorbis{max ? ` · до ${sizeLabel(max)}` : ""}</p>
          </div>
          <input
            ref={fileInput}
            type="file"
            hidden
            accept=".mp3,.wav,.ogg,.opus,audio/mpeg,audio/wav,audio/ogg"
            onChange={(e) => { void add(e.currentTarget.files?.[0]); e.currentTarget.value = ""; }}
          />
          <button type="button" className="btn btn--sm" onClick={() => fileInput.current?.click()} disabled={!max || progress !== null}>
            <Icon name="upload" size={14} /> Выбрать файл
          </button>
          {progress !== null && (
            <div className="sound-upload-status" role="status">
              <progress value={progress} max={100} aria-label="Ход загрузки" />
              {progress < 100 ? `${progress}%` : "Проверяю формат и длительность…"}
            </div>
          )}
        </div>

        <label className="sound-search">
          <span className="sound-filter__label">Поиск</span>
          <div className="input-icon-wrap">
            <Icon name="search" size={15} className="input-icon-wrap__icon" />
            <input className="input input--with-icon" type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Имя файла…" />
          </div>
        </label>

        {library.error && <p className="sound-error" role="alert">{library.error}</p>}
        {library.loading && !library.data ? (
          <p className="sound-empty" role="status">Читаю аудиотеку…</p>
        ) : (
          <SoundList<AudioItem>
            items={shown}
            selected={selected?.id}
            select={(value) => { setId(value); setDeleteId(null); }}
          />
        )}
      </section>

      <section className="glass sound-panel sound-details" aria-label="Воспроизведение записи на колонке">
        <div className="sound-details__header">
          <div>
            <h2>{selected?.name ?? "Воспроизведение"}</h2>
            {selected && (
              <p className="sound-details__meta">
                {FORMATS[selected.format].label} · {sizeLabel(selected.size)} · {durationLabel(selected.duration_ms)}
              </p>
            )}
          </div>
          {selected && deleteId !== selected.id && (
            <button
              type="button"
              className="icon-btn sound-delete"
              onClick={() => setDeleteId(selected.id)}
              disabled={active && transport?.id === selected.id}
              title="Удалить из аудиотеки"
              aria-label="Удалить из аудиотеки"
            >
              <Icon name="trash" size={15} />
            </button>
          )}
        </div>

        {selected && deleteId === selected.id && (
          <div className="sound-delete-confirm">
            <span>Удалить запись из аудиотеки?</span>
            <div className="sound-actions">
              <button type="button" className="btn btn--sm" disabled={actionBusy} onClick={() => void perform(`/library/${selected.id}`, "DELETE")}>
                <Icon name="trash" size={13} /> Удалить
              </button>
              <button type="button" className="btn btn--sm btn--ghost" onClick={() => setDeleteId(null)}>Отмена</button>
            </div>
          </div>
        )}

        <div className="sound-output">
          <div className="sound-panel__heading">
            <span className="sound-dest-title">
              <Icon name="bluetooth" size={15} />
              <strong>На колонке · Яндекс Станция Мини 2 (Bluetooth)</strong>
            </span>
            {!demo && (
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                onClick={playback.refresh}
                disabled={playback.loading || active}
                title="Проверить Bluetooth-выход PipeWire"
              >
                <Icon name="refresh" size={13} className={playback.loading ? "spin" : ""} /> Проверить Bluetooth
              </button>
            )}
          </div>
          <p role="status" className="sound-output__status">
            {demo
              ? "В демо звук на колонку не отправляется."
              : playback.error ?? (active && playingName
                ? `${transport?.state === "connecting" ? "Подключаю колонку" : "На колонке"} · ${playingName}`
                : transport?.message) ?? "Проверяю Bluetooth-выход…"}
          </p>
          <div className="sound-actions">
            {/* One control: Stop whenever the station plays anything, Play otherwise. */}
            {active && !demo ? (
              <button
                type="button"
                className="btn btn--primary"
                disabled={actionBusy || transport?.state === "stopping"}
                onClick={() => void perform("/playback/stop", "POST")}
              >
                <Icon name="stop" size={14} /> {transport?.state === "stopping" ? "Останавливаю…" : "Остановить"}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn--primary"
                disabled={demo || !selected || !transport?.can_play || actionBusy}
                title={!demo && transport && !transport.can_play ? transport.message : undefined}
                onClick={() => { if (selected) void perform(`/library/${selected.id}/play`, "POST"); }}
              >
                <Icon name="play" size={15} /> Играть на колонке
              </button>
            )}
          </div>
        </div>

        {actionError && <p role="alert" className="sound-error">{actionError}</p>}
      </section>
    </div>
  );
}

export function SoundStudio({ demo }: { demo: boolean }) {
  const [tab, setTab] = useState<"system" | "mine">("system");
  return (
    <div className="sound-studio">
      <div className="sound-studio__top">
        <div className="sound-tabs modetabs" role="group" aria-label="Источник аудио">
          <button type="button" className="modetabs__tab" aria-pressed={tab === "system"} onClick={() => setTab("system")}>
            <Icon name="speaker" size={15} />
            <span>Системные звуки</span>
          </button>
          <button type="button" className="modetabs__tab" aria-pressed={tab === "mine"} onClick={() => setTab("mine")}>
            <Icon name="audio-lines" size={15} />
            <span>Мои аудио</span>
          </button>
        </div>
        <div className="sound-studio__dest-note">
          <span>
            <Icon name="speaker" size={13} /> Звук играет на колонке через Bluetooth, одна запись за раз
          </span>
        </div>
      </div>
      {tab === "system" ? <SystemSounds key={String(demo)} demo={demo} /> : <MyAudio demo={demo} />}
    </div>
  );
}
