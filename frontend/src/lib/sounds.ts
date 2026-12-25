export type AudioFormat = "mp3" | "wav" | "opus" | "vorbis";

export interface AudioItem {
  id: string;
  name: string;
  size: number;
  format: AudioFormat;
  duration_ms: number;
}

export interface SystemSound extends Omit<AudioItem, "format" | "duration_ms"> {
  title: string;
  categories: SoundCategory[];
  root: string;
  relative: string;
  path: string;
  language: string;
  extension: string | null;
  previewable: boolean;
  duplicate: boolean;
  format: AudioFormat | null;
  duration_ms: number | null;
}

export interface Catalog {
  state: string;
  message?: string;
  sounds: SystemSound[];
  total?: number;
  languages?: { code: string; count: number }[];
  roots?: { path: string; state: "ok" | "missing" | "partial" | "unreadable" }[];
  skipped?: { root: string | null; relative: string | null; reason: "link" | "unreadable" | "invalid_record" }[];
  ignored?: number;
  config_checked?: boolean;
  activation_metadata?: boolean;
}

export interface Library {
  items: AudioItem[];
  max_bytes: number;
}

export interface Playback {
  state: string;
  can_play: boolean;
  message: string;
  id?: string;
}

export const SOUND_API = "/api/sounds";
export const FORMATS: Record<AudioFormat, { label: string; mime: string }> = {
  mp3: { label: "MP3", mime: "audio/mpeg" },
  wav: { label: "WAV", mime: "audio/wav" },
  opus: { label: "Ogg Opus", mime: 'audio/ogg; codecs="opus"' },
  vorbis: { label: "Ogg Vorbis", mime: 'audio/ogg; codecs="vorbis"' },
};

export const SOUND_CATEGORIES = {
  activation: "Активация и сигналы Алисы",
  notifications: "Уведомления",
  calls: "Звонки",
  errors: "Ошибки и предупреждения",
  bluetooth: "Bluetooth",
  connectivity: "Wi-Fi и подключение",
  setup: "Настройка",
  "smart-home": "Умный дом",
  media: "Воспроизведение и медиа",
  other: "Прочее",
} as const;

export type SoundCategory = keyof typeof SOUND_CATEGORIES;

export function languageLabel(code: string): string {
  if (code === "common") return "Общие";
  if (code === "unknown") return "Язык не определён";
  try {
    const label = new Intl.DisplayNames([code], { type: "language", fallback: "none" }).of(code);
    return label ? label[0]!.toLocaleUpperCase(code) + label.slice(1) : code;
  } catch {
    return code;
  }
}

export function systemSoundFeed(items: SystemSound[], input: string, language: string) {
  const matches = searchSounds(items.filter((item) => !language || item.language === language), input);
  const byCategory = new Map<SoundCategory, SystemSound[]>();
  for (const item of matches) {
    const categories = new Set(item.categories.filter((category) => Object.hasOwn(SOUND_CATEGORIES, category)));
    if (!categories.size) categories.add("other");
    for (const category of categories) {
      const group = byCategory.get(category);
      if (group) group.push(item);
      else byCategory.set(category, [item]);
    }
  }
  const groups = (Object.keys(SOUND_CATEGORIES) as SoundCategory[]).flatMap((category) => {
    const sounds = byCategory.get(category);
    return sounds ? [{ category, sounds }] : [];
  });
  return { groups, count: matches.length };
}

/** Connecting, streaming or stopping: the station's single output is taken. */
export const stationBusy = (status: Playback | null | undefined) =>
  status?.state === "connecting" || status?.state === "active" || status?.state === "stopping";

export type StationRow =
  | { kind: "playing"; stopping: boolean; connecting: boolean }
  | { kind: "available" }
  | { kind: "blocked"; reason: string };

/** What the speaker button of one system sound row may do. One stream at a time. */
export function stationRow(status: Playback | null | undefined, id: string, pending: boolean): StationRow {
  if (stationBusy(status)) {
    return status!.id === id
      ? { kind: "playing", stopping: status!.state === "stopping", connecting: status!.state === "connecting" }
      : { kind: "blocked", reason: "На колонке уже звучит другая запись. Сначала остановите её." };
  }
  if (pending) return { kind: "blocked", reason: "Запускаю…" };
  if (!status) return { kind: "blocked", reason: "Проверяю Bluetooth-выход колонки…" };
  if (!status.can_play) return { kind: "blocked", reason: status.message };
  return { kind: "available" };
}

export function playSystemOnStation(id: string, signal?: AbortSignal) {
  return audioRequest<{ accepted: boolean }>(`/system/${encodeURIComponent(id)}/play`, signal, "POST");
}

export function searchSounds<T extends { name: string; title?: string; category?: string }>(items: T[], input: string, category = ""): T[] {
  const search = input.trim().toLocaleLowerCase("ru");
  return items.filter((item) => (!category || item.category === category)
    && [item.name, item.title ?? ""].some((text) => text.toLocaleLowerCase("ru").includes(search)));
}

export function sizeLabel(size: number): string {
  if (size < 1024) return `${size} Б`;
  return size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} КиБ` : `${(size / (1024 * 1024)).toFixed(1)} МиБ`;
}

export function durationLabel(ms: number | null): string {
  if (ms === null) return "длительность уточняется";
  if (ms < 1_000) return `${(ms / 1_000).toFixed(2)} с`;
  const seconds = Math.floor(ms / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function failure(raw: unknown, status: number): Error {
  const value = raw as { message?: unknown } | null;
  return new Error(typeof value?.message === "string" ? value.message : `Ошибка аудиотеки (HTTP ${status}).`);
}

export async function audioRequest<T>(path: string, signal?: AbortSignal, method: "GET" | "POST" | "DELETE" = "GET"): Promise<T> {
  const response = await fetch(`${SOUND_API}${path}`, {
    method, signal, cache: "no-store", headers: method === "GET" ? {} : { "X-ANE-Action": "audio" },
  });
  const raw: unknown = await response.json().catch(() => null);
  if (!response.ok || !raw) throw failure(raw, response.status);
  return raw as T;
}

export function uploadAudio(file: File, signal: AbortSignal, onProgress: (percent: number) => void): Promise<AudioItem> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException("Upload cancelled", "AbortError")); return; }
    const xhr = new XMLHttpRequest();
    const cancel = () => xhr.abort();
    xhr.open("POST", `${SOUND_API}/library`);
    xhr.responseType = "json";
    xhr.timeout = 60_000;
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-ANE-Action", "audio");
    xhr.setRequestHeader("X-ANE-Name", encodeURIComponent(file.name));
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(Math.round(event.loaded * 100 / event.total));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response) resolve(xhr.response as AudioItem);
      else reject(failure(xhr.response, xhr.status));
    };
    xhr.onabort = () => reject(new DOMException("Upload cancelled", "AbortError"));
    xhr.onerror = () => reject(new Error("Не удалось связаться с сервером ANE."));
    xhr.ontimeout = () => reject(new Error("Загрузка не завершилась вовремя."));
    xhr.onloadend = () => signal.removeEventListener("abort", cancel);
    signal.addEventListener("abort", cancel, { once: true });
    xhr.send(file);
  });
}
