import { useCallback, useEffect, useState, type FormEvent } from "react";
import { callVoid, gigabytes, sinkLabel, SUGGESTED_MODELS, type VoidSettings, type VoidStatus } from "../lib/void";
import { Segmented } from "../components/ui";

const message = (e: unknown) => (e instanceof Error ? e.message : "Не получилось.");

function Field({ label, value, onChange, type = "text", placeholder }: {
  label: string; value: string; onChange: (v: string) => void; type?: "text" | "password"; placeholder?: string;
}) {
  return (
    <label className="void-field">
      <span>{label}</span>
      <input className="input" type={type} value={value} placeholder={placeholder} autoComplete="off" spellCheck={false}
        onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

/** Untitled Void inside Echo: talk to it, choose what calls it and what thinks for it. */
export function VoidPage({ demo }: { demo: boolean }) {
  const [status, setStatus] = useState<VoidStatus | null>(null);
  const [fault, setFault] = useState("");
  const [note, setNote] = useState("");
  const [draft, setDraft] = useState<VoidSettings | null>(null);
  const [key, setKey] = useState("");
  const [question, setQuestion] = useState("");
  const [talk, setTalk] = useState<{ q: string; a: string }[]>([]);
  const [aloud, setAloud] = useState(true);
  const [thinking, setThinking] = useState(false);
  const [wanted, setWanted] = useState("");
  const [switching, setSwitching] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = await callVoid<VoidStatus>({ op: "status" });
      setStatus(next);
      setDraft((d) => d ?? next.settings);
      setFault("");
    } catch (e) {
      setFault(message(e));
    }
  }, []);

  useEffect(() => { if (!demo) void load(); }, [demo, load]);
  const loading = status?.pull?.state === "loading";
  useEffect(() => {
    if (!loading) return;
    const timer = window.setInterval(() => void load(), 1500);
    return () => window.clearInterval(timer);
  }, [loading, load]);

  async function save(values: Partial<VoidSettings> & { key?: string }, done: string) {
    setNote("");
    try {
      const saved = await callVoid<VoidSettings>({ op: "set", values });
      setDraft(saved);
      setStatus((s) => s && { ...s, settings: saved });
      setKey("");
      setNote(done);
    } catch (e) {
      setNote(message(e));
    }
  }

  async function station(on: boolean) {
    setNote("");
    setSwitching(true);
    try {
      const saved = await callVoid<VoidSettings>({ op: "station", on });
      setDraft((d) => d && { ...d, station: saved.station, wake: saved.wake });
      setStatus((s) => s && { ...s, settings: saved });
      setNote(on ? "Теперь в колонке Void." : "Алиса возвращается, это около полуминуты.");
    } catch (e) {
      setNote(message(e));
    } finally {
      setSwitching(false);
    }
  }

  async function ask(event: FormEvent) {
    event.preventDefault();
    const q = question.trim();
    if (!q || thinking) return;
    setThinking(true);
    setQuestion("");
    try {
      const { answer } = await callVoid<{ answer: string }>({ op: "ask", text: q, aloud });
      setTalk((t) => [...t.slice(-19), { q, a: answer }]);
    } catch (e) {
      setTalk((t) => [...t.slice(-19), { q, a: message(e) }]);
    } finally {
      setThinking(false);
    }
  }

  async function pull(model: string) {
    setNote("");
    try {
      await callVoid({ op: "pull", model });
      await load();
    } catch (e) {
      setNote(message(e));
    }
  }

  if (demo) return <p className="panel void-empty">В демо-режиме Void не подключается. Выключите демо в шапке.</p>;
  if (!status || !draft) {
    return (
      <div className="panel void-empty">
        <p>{fault || "Ищу Void…"}</p>
        {fault && <button type="button" className="btn" onClick={() => void load()}>Проверить снова</button>}
      </div>
    );
  }
  const set = (patch: Partial<VoidSettings>) => setDraft({ ...draft, ...patch });
  const own = status.settings.name.trim();
  const called = own && own.toLowerCase() !== "войд" ? `«${own}» и «Войд»` : "«Войд»";

  return (
    <div className="void-page">
      <section className="panel void-talk" aria-labelledby="void-who">
        <h2 id="void-who">Кто в колонке</h2>
        <Segmented<string> wide label="Кто в колонке" value={status.settings.station ? "void" : "alice"}
          onChange={(v) => { if (!switching) void station(v === "void"); }}
          options={[{ value: "alice", label: "Алиса" }, { value: "void", label: "Войд" }]} />
        <p className="field__help" role="status">
          {switching ? "Переключаю…" : status.settings.station
            ? `Void слушает микрофонами колонки и отвечает из неё. Позовите: ${called}. Кнопки и часы колонки сейчас не работают.`
            : "Сейчас в колонке Алиса. Войд встаёт на её место, пока компьютер включён; удалять ничего не нужно."}
        </p>
      </section>

      <section className="panel void-talk" aria-labelledby="void-talk">
        <h2 id="void-talk">Спросить Void</h2>
        <div className="void-log" aria-live="polite">
          {!talk.length && <p className="subtle">Ответ появится здесь, а если включён голос, прозвучит вслух. Действия, требующие «да», из панели не выполняются.</p>}
          {talk.map((t, i) => (
            <div key={i}>
              <p className="void-q">{t.q}</p>
              <p className="void-a">{t.a}</p>
            </div>
          ))}
          {thinking && <p className="subtle">Думает…</p>}
        </div>
        <form className="void-ask" onSubmit={ask}>
          <input className="input" aria-label="Вопрос" value={question} maxLength={1000} onChange={(e) => setQuestion(e.target.value)} />
          <button type="submit" className="btn btn--primary" disabled={thinking || !question.trim()}>Спросить</button>
        </form>
        <label className="switch switch--row">
          <input type="checkbox" checked={aloud} onChange={(e) => setAloud(e.target.checked)} />
          <span className="switch__track" aria-hidden="true" />
          <span className="switch__label">Отвечать голосом Void</span>
        </label>
      </section>

      <section className="panel" aria-labelledby="void-call">
        <h2 id="void-call">Обращение</h2>
        <p className="field__help">Сейчас Void отзывается на {called}. {status.settings.station ? "Слушают микрофоны колонки." : "Пока в колонке Алиса, слушает микрофон компьютера."}</p>
        <Field label="Своё слово" value={draft.name} onChange={(name) => set({ name })} placeholder="например, Пятница" />
        <label className="void-field">
          <span>Где говорить</span>
          <select className="input" value={draft.sink} onChange={(e) => set({ sink: e.target.value })}>
            <option value="">Как в системе</option>
            {status.sinks.map((s) => <option key={s} value={s}>{sinkLabel(s)}</option>)}
            {draft.sink && !status.sinks.includes(draft.sink) && <option value={draft.sink}>{sinkLabel(draft.sink)} (не подключена)</option>}
          </select>
        </label>
        <label className="ringmotion__color">
          <span>Кольцо колонки, пока Void слушает и говорит{draft.ring ? "" : " (не выбрано)"}</span>
          <input type="color" value={draft.ring || "#000000"} onChange={(e) => set({ ring: e.target.value })} />
        </label>
        {draft.ring && <button type="button" className="chip-btn" onClick={() => set({ ring: "" })}>Не трогать кольцо</button>}
        <label className="switch switch--row">
          <input type="checkbox" checked={draft.wake} onChange={(e) => set({ wake: e.target.checked })} />
          <span className="switch__track" aria-hidden="true" />
          <span className="switch__label">Слушать и отзываться на имя</span>
        </label>
        <button type="button" className="btn btn--primary"
          onClick={() => void save({ name: draft.name, sink: draft.sink, ring: draft.ring, wake: draft.wake }, "Сохранено.")}>Сохранить</button>
      </section>

      <section className="panel" aria-labelledby="void-local">
        <h2 id="void-local">Модель на этом компьютере</h2>
        <p className="field__help">Вопросы никуда не уходят. Колонка для этого слишком мала, поэтому модель работает здесь.</p>
        <div className="chips" role="group" aria-label="Выбрать модель">
          <button type="button" className="chip-btn" aria-pressed={!draft.cloud && !draft.model} onClick={() => void save({ model: "", cloud: false }, "Модель подбирается сама.")}>Сама подберёт</button>
          {status.models.map((m) => (
            <button key={m.name} type="button" className="chip-btn" aria-pressed={!draft.cloud && draft.model === m.name}
              onClick={() => void save({ model: m.name, cloud: false }, `Думает ${m.name}.`)}>{m.name} · {gigabytes(m.size)}</button>
          ))}
        </div>
        <Field label="Скачать ещё" value={wanted} onChange={setWanted} placeholder={SUGGESTED_MODELS[0]} />
        <div className="chips">
          {SUGGESTED_MODELS.filter((s) => !status.models.some((m) => m.name === s)).map((s) => (
            <button key={s} type="button" className="chip-btn" onClick={() => setWanted(s)}>{s}</button>
          ))}
        </div>
        <button type="button" className="btn" disabled={loading || !wanted.trim()} onClick={() => void pull(wanted.trim())}>Скачать</button>
        {status.pull && (
          <p className="field__help" role="status">
            {status.pull.model}: {status.pull.state === "done" ? "скачана." : status.pull.state === "loading" ? `${status.pull.percent}%` : status.pull.state}
          </p>
        )}
        {loading && <progress className="void-progress" max={100} value={status.pull!.percent} />}
      </section>

      <section className="panel" aria-labelledby="void-key">
        <h2 id="void-key">Свой ключ (BYOK)</h2>
        <p className="field__help">Подойдёт любой сервис с OpenAI-совместимым API. Вопросы тогда уходят на этот сервер. Ключ хранится в Void и обратно не показывается.</p>
        <Field label="Адрес API" value={draft.cloud_url} onChange={(cloud_url) => set({ cloud_url })} placeholder="https://api.openai.com/v1" />
        <Field label="Модель" value={draft.cloud_model} onChange={(cloud_model) => set({ cloud_model })} />
        <Field label="Ключ API" type="password" value={key} onChange={setKey} placeholder={status.settings.key_set ? "сохранён; введите новый, чтобы заменить" : "sk-…"} />
        <button type="button" className="btn btn--primary" disabled={!status.settings.key_set && !key}
          onClick={() => void save({ cloud: true, cloud_url: draft.cloud_url, cloud_model: draft.cloud_model, ...(key ? { key } : {}) }, "Думает облачная модель.")}>Использовать ключ</button>
        {status.settings.cloud && <button type="button" className="btn" onClick={() => void save({ cloud: false, key: "" }, "Ключ удалён, снова локальная модель.")}>Удалить ключ</button>}
      </section>
      <p className="void-note" role="status">{note}</p>
    </div>
  );
}
