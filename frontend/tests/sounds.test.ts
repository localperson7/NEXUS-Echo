import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SoundStudio, SystemSoundCatalog } from "../src/pages/SoundStudio";
import { Breadcrumbs, RouteCollection } from "../src/components/Breadcrumbs";
import { ROUTES, parseHash, routeById, routeTrail } from "../src/lib/nav";
import {
  durationLabel, FORMATS, languageLabel, playSystemOnStation, searchSounds, sizeLabel, stationBusy,
  stationRow, systemSoundFeed, uploadAudio, type Playback, type SystemSound,
} from "../src/lib/sounds";

test("each breadcrumb ancestor resolves to a real hash route and only the page is current", () => {
  for (const page of ROUTES) {
    const trail = routeTrail(page);
    assert.equal(trail.at(-1)?.label, page.title);
    assert.equal(trail.at(-1)?.href, undefined);
    for (const { href } of trail.slice(0, -1)) {
      assert.equal(`#/${parseHash(href!)}`, href);
    }
    const markup = renderToStaticMarkup(createElement(Breadcrumbs, { page }));
    assert.match(markup, /<nav.*aria-label="Путь к странице"/);
    assert.equal((markup.match(/aria-current="page"/g) ?? []).length, 1);
    assert.equal((markup.match(/href="#\//g) ?? []).length, trail.length - 1);
    assert.match(markup, /<span aria-current="page">/);
  }
  assert.deepEqual(routeTrail(routeById(parseHash("#/sounds"))).map((part) => part.label), ["Echo", "Студии", "Sound Studio"]);
  assert.match(renderToStaticMarkup(createElement(RouteCollection, { id: "system" })), /href="#\/terminal"/);
  assert.match(renderToStaticMarkup(createElement(RouteCollection, { id: "studios" })), /href="#\/speak"/);
});

test("the catalog searches returned names and titles rather than a built-in list", () => {
  const sample = [
    { name: "spotter_start.opus", title: "Начало прослушивания", category: "Активация" },
    { name: "volume_sound.opus", title: "Изменение громкости", category: "Громкость" },
  ];
  assert.deepEqual(searchSounds(sample, " ПРОСЛУШИВАНИЯ "), [sample[0]]);
  assert.deepEqual(searchSounds(sample, "VOLUME"), [sample[1]]);
  assert.deepEqual(searchSounds(sample, "volume", "Активация"), []);
  assert.deepEqual(searchSounds([], "spotter_start"), []);
});

function systemSound(id: string, relative: string, language: string, info: Partial<SystemSound>): SystemSound {
  const root = "/data/quasar/data/sounds";
  const name = relative.split("/").at(-1)!;
  return {
    id, relative, path: `${root}/${relative}`, root, language, name, title: name, format: "wav", extension: "wav",
    size: 900, duration_ms: null, categories: [], duplicate: false, previewable: true, ...info,
  };
}

const systemSounds = [
  systemSound("data-01", "ru-RU/calls_fail.wav", "ru-ru", { title: "Ошибка звонка", categories: ["calls", "errors", "calls"], duplicate: true }),
  systemSound("data-02", "ar-SA/calls_fail.wav", "ar-sa", { title: "Ошибка звонка", categories: ["calls", "errors"], duplicate: true }),
  systemSound("data-03", "common/unknown.opus", "common", { format: null, extension: "opus", previewable: false }),
];

test("the feed filters languages and both names, gives unclassified files a place, and counts unique files", () => {
  const { count, groups } = systemSoundFeed(systemSounds, " ОШИБКА ", "ru-ru");
  assert.equal(count, 1);
  assert.deepEqual(groups.map(({ category, sounds }) => [category, sounds.map((sound) => sound.id)]), [
    ["calls", ["data-01"]], ["errors", ["data-01"]],
  ]);
  assert.deepEqual(systemSoundFeed(systemSounds, "CALLS_FAIL", "ar-sa").groups[0]?.sounds, [systemSounds[1]]);
  assert.equal(systemSoundFeed(systemSounds, "CALLS_FAIL", "").count, 2);
  assert.deepEqual(systemSoundFeed(systemSounds, "", "common").groups, [{ category: "other", sounds: [systemSounds[2]] }]);
  assert.equal(systemSoundFeed(systemSounds, "missing", "").count, 0);
  assert.equal(languageLabel("common"), "Общие");
  assert.match(languageLabel("ar-sa"), /العربية/);
});

test("System Sounds puts all categories in one expanded list with passive headings and no autoplay", () => {
  const data = { state: "ok", total: 3, sounds: systemSounds, languages: [
    { code: "ru-ru", count: 1 }, { code: "ar-sa", count: 1 }, { code: "common", count: 1 },
  ] };
  const html = renderToStaticMarkup(createElement(SystemSoundCatalog, { data, loading: false, rescan: () => {} }));
  assert.equal((html.match(/<ul\b/g) ?? []).length, 1);
  assert.equal((html.match(/<select\b/g) ?? []).length, 1);
  assert.match(html, /<input[^>]+type="search"/);
  assert.match(html, /Найдено 3 · показано 3/);
  assert.match(html, /<option value="common">Общие \(1\)<\/option>/);
  assert.doesNotMatch(html, /English|Английский|<details\b|aria-expanded|role="tab"/);
  assert.match(html, /<h3>Звонки<\/h3>.*<h3>Ошибки и предупреждения<\/h3>.*<h3>Прочее<\/h3>/);
  assert.equal((html.match(/class="system-sounds__row"/g) ?? []).length, 5);
  assert.match(html, /unknown\.opus.*Формат не распознан/);
  assert.match(html, /\/data\/quasar\/data\/sounds\/ru-RU\/calls_fail\.wav/);
  // Sound goes only to the station; the page has no browser audio element at all.
  assert.equal((html.match(/<audio\b/g) ?? []).length, 0);
  const offline = renderToStaticMarkup(createElement(SystemSoundCatalog, { data: null, unavailable: "ADB недоступен", loading: false, rescan: () => {} }));
  assert.match(offline, /ADB недоступен/);
  assert.doesNotMatch(offline, /<audio\b|calls_fail/);
});

test("the speaker button allows exactly one station stream and explains every block", () => {
  const ready: Playback = { state: "ready", can_play: true, message: "готов" };
  assert.deepEqual(stationRow(ready, "data-01", false), { kind: "available" });
  assert.deepEqual(stationRow(ready, "data-01", true), { kind: "blocked", reason: "Запускаю…" });
  assert.equal(stationRow(null, "data-01", false).kind, "blocked");
  const locked: Playback = { state: "locked", can_play: false, message: "Воспроизведение на колонке выключено владельцем." };
  assert.deepEqual(stationRow(locked, "data-01", false), { kind: "blocked", reason: locked.message });
  // The Bluetooth sink is missing: no other output is offered.
  const offline: Playback = { state: "offline", can_play: false, message: "Выбранный Bluetooth-выход колонки недоступен." };
  assert.deepEqual(stationRow(offline, "data-01", false), { kind: "blocked", reason: offline.message });
  const active: Playback = { state: "active", can_play: false, message: "", id: "data-01" };
  assert.deepEqual(stationRow(active, "data-01", false), { kind: "playing", stopping: false, connecting: false });
  assert.deepEqual(stationRow({ ...active, state: "stopping" }, "data-01", true), { kind: "playing", stopping: true, connecting: false });
  // Connecting the station already holds the single output.
  const connecting = { ...active, state: "connecting" };
  assert.ok(stationBusy(connecting));
  assert.deepEqual(stationRow(connecting, "data-01", false), { kind: "playing", stopping: false, connecting: true });
  assert.equal(stationRow(connecting, "system-02", false).kind, "blocked");
  // Paired but asleep: Play stays available and connects the station on click.
  assert.deepEqual(stationRow({ state: "standby", can_play: true, message: "" }, "data-01", false), { kind: "available" });
  assert.equal(stationRow(active, "system-02", false).kind, "blocked");
  // A library recording on the station also blocks every system sound row.
  assert.equal(stationRow({ ...active, id: "0123456789abcdef0123456789abcdef" }, "data-01", false).kind, "blocked");
  assert.equal(stationRow({ ...ready, state: "completed", id: "data-01" }, "data-01", false).kind, "available");
});

test("system sound rows offer one Play/Stop control for the station and no PC preview", () => {
  const data = { state: "ok", total: 3, sounds: systemSounds };
  const control = (status: Playback | null) => ({ status, error: null, pending: false, play: () => {}, stop: () => {} });
  const render = (status: Playback | null, withStation = true) => renderToStaticMarkup(createElement(SystemSoundCatalog, {
    data, loading: false, rescan: () => {}, ...(withStation ? { station: control(status) } : {}),
  }));
  const ready = render({ state: "ready", can_play: true, message: "Bluetooth-выход готов." });
  // Playable rows: exactly one station button each. The unknown format stays blocked.
  const playable = 4;
  assert.equal((ready.match(/aria-label="Играть на колонке: /g) ?? []).length, playable);
  assert.equal((ready.match(/<button[^>]*sound-play-btn/g) ?? []).length, playable);
  assert.doesNotMatch(ready, /<button[^>]*disabled=""[^>]*aria-label="Играть на колонке: /);
  // No browser playback path remains in the main flow.
  assert.doesNotMatch(ready, /<audio\b|Слушать в браузере|Этот ПК|lucide-headphones/);
  assert.match(ready, /Колонка · Bluetooth/);

  const locked = render({ state: "locked", can_play: false, message: "Воспроизведение на колонке выключено владельцем." });
  assert.equal((locked.match(/disabled=""[^>]*title="Воспроизведение на колонке выключено владельцем\."/g) ?? []).length, playable);
  assert.match(locked, /Колонка недоступна/);
  const offline = render({ state: "offline", can_play: false, message: "Колонка недоступна по Bluetooth. Звук не отправлен на другие устройства." });
  assert.equal((offline.match(/disabled=""[^>]*title="Колонка недоступна по Bluetooth\./g) ?? []).length, playable);

  const playing = render({ state: "active", can_play: false, message: "", id: "data-01" });
  assert.match(playing, /<strong>На колонке<\/strong> · Ошибка звонка<\/span>/);
  assert.match(playing, /aria-label="Остановить воспроизведение на колонке"/);
  // data-01 is listed in two categories; both rows turn into Stop, the others are blocked.
  assert.equal((playing.match(/aria-label="Остановить: /g) ?? []).length, 2);
  assert.equal((playing.match(/disabled=""[^>]*title="На колонке уже звучит другая запись\. Сначала остановите её\."/g) ?? []).length, playable - 2);
  const connecting = render({ state: "connecting", can_play: false, message: "", id: "data-01" });
  assert.match(connecting, /<strong>Подключаю колонку<\/strong>/);

  const none = render(null, false);
  assert.equal((none.match(/disabled=""[^>]*title="Воспроизведение на колонке недоступно\."/g) ?? []).length, playable);
});

test("Sound Studio never autoplays: rendering issues no play request", (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    return new Response("{}", { status: 200 });
  });
  renderToStaticMarkup(createElement(SoundStudio, { demo: false }));
  assert.ok(!calls.some((call) => call.startsWith("POST")), calls.join(", "));
});

test("Play on Station posts only the scanned ID to its own guarded route", async (t) => {
  const calls: [string, RequestInit | undefined][] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    return new Response(JSON.stringify({ accepted: true }), { status: 202 });
  });
  assert.deepEqual(await playSystemOnStation("system-2f61"), { accepted: true });
  assert.equal(calls[0]![0], "/api/sounds/system/system-2f61/play");
  assert.equal(calls[0]![1]?.method, "POST");
  assert.deepEqual(calls[0]![1]?.headers, { "X-ANE-Action": "audio" });
  assert.equal(calls[0]![1]?.body, undefined);
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ message: "Запись не найдена." }), { status: 404 }));
  await assert.rejects(playSystemOnStation("data-00"), /Запись не найдена/);
});

test("Sound Studio starts with two real audio modes and no simulated sounds in demo", () => {
  assert.equal(routeById("sounds").stage, "live");
  assert.equal(routeById("speak").stage, "live");
  const demo = renderToStaticMarkup(createElement(SoundStudio, { demo: true }));
  assert.match(demo, /Системные звуки/);
  assert.match(demo, /Мои аудио/);
  assert.match(demo, /В демо системные звуки колонки недоступны/);
  assert.doesNotMatch(demo, /<(audio|progress)\b|Колокольчик|Будильник/);
  assert.equal(durationLabel(61_200), "1:01");
  assert.equal(sizeLabel(2_048), "2.0 КиБ");
  assert.equal(FORMATS.opus.mime, 'audio/ogg; codecs="opus"');
});

test("the upload transmits the original bytes and a separate encoded display name", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
  const file = new File([new Uint8Array([12, 34])], "Запись №1.mp3", { type: "audio/mpeg" });
  const written = new Map<string, string>();
  const progress: number[] = [];
  class Xhr {
    status = 200;
    upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
    response = { id: "fixture", name: file.name, format: "mp3", duration_ms: 250, size: 2 };
    onload?: () => void;
    onloadend?: () => void;
    open(method: string, path: string) { assert.equal(method, "POST"); assert.equal(path, "/api/sounds/library"); }
    setRequestHeader(key: string, value: string) { written.set(key, value); }
    send(payload: File) {
      assert.strictEqual(payload, file);
      this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 });
      this.onload?.();
      this.onloadend?.();
    }
  }
  Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, value: Xhr });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "XMLHttpRequest", previous);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
  });
  const result = await uploadAudio(file, new AbortController().signal, (value) => progress.push(value));
  assert.equal(result.id, "fixture");
  assert.deepEqual(progress, [50]);
  assert.equal(written.get("Content-Type"), "application/octet-stream");
  assert.equal(written.get("X-ANE-Action"), "audio");
  assert.equal(decodeURIComponent(written.get("X-ANE-Name")!), file.name);
});
