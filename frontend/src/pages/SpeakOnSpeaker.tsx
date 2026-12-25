import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Icon } from "../components/Icon";
import { Badge, Callout, Panel } from "../components/ui";
import {
  SPEAK_POLL_MS, SPEAK_TEXT_LIMIT, fetchSpeakStatus, sendSpeak, speakFeedback, speakTextLength, validateSpeakText,
  type SpeakStatus,
} from "../lib/speak";

export function SpeakStatusPanel({ status, error }: { status: SpeakStatus | null; error: string | null }) {
  const feedback = status ? speakFeedback(status) : null;
  return (
    <Panel title="Состояние" desc="Голос Алисы, штатный речевой сервис станции">
      <div className="stack" role="status" aria-live="polite">
        {error && <p className="feedback feedback--bad">{error}</p>}
        {!status && !error && <p className="subtle">Проверяем бэкенд…</p>}
        {status && feedback && (
          <>
            <div className="row">
              <strong>{status.enabled ? "Озвучка разрешена" : "Озвучка выключена"}</strong>
              <Badge tone={feedback.tone}>{feedback.label}</Badge>
            </div>
            <p className="small subtle">{feedback.detail}</p>
          </>
        )}
        <p className="small subtle">
          Остановки нет: штатный протокол не умеет отменить только эту фразу, не прерывая работу Алисы.
          Одна фраза за раз, без повторных попыток.
        </p>
      </div>
    </Panel>
  );
}

export function SpeakOnSpeaker({ demo = false }: { demo?: boolean }) {
  const textId = useId();
  const [text, setText] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [status, setStatus] = useState<SpeakStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const next = await fetchSpeakStatus();
      if (!alive.current) return;
      setStatus(next);
      setError(null);
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    if (!demo) void refresh();
    return () => { alive.current = false; };
  }, [demo, refresh]);

  // Poll only while the backend reports a phrase in progress.
  const busy = status?.busy ?? false;
  useEffect(() => {
    if (!busy || demo) return;
    const timer = window.setTimeout(() => void refresh(), SPEAK_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [busy, demo, refresh, status]);

  const problem = submitted ? validateSpeakText(text) : undefined;
  const enabled = !demo && status?.enabled === true;
  const blocked = !enabled || busy || sending;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitted(true);
    if (blocked || validateSpeakText(text)) return;
    setSending(true);
    setError(null);
    try {
      await sendSpeak(text);
      setSubmitted(false);
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    } finally {
      if (alive.current) setSending(false);
      void refresh();
    }
  }

  return (
    <div className="grid grid--split">
      <Panel title="Фраза для Алисы" desc="Колонка произнесёт её своим голосом">
        <form className="stack" noValidate onSubmit={submit}>
          {demo && <Callout tone="plain">В демо озвучка недоступна: колонка не используется.</Callout>}
          {!demo && status && !status.enabled && (
            <Callout tone="warn">
              Озвучка выключена. Владелец включает её строкой ALICE_SPEECH=1 в launcher.conf и перезапуском alice-restart.
            </Callout>
          )}
          <div className="field">
            <div className="field__head">
              <label htmlFor={textId}>Текст</label>
              <span id={`${textId}-count`} className="field__value">{speakTextLength(text)} / {SPEAK_TEXT_LIMIT}</span>
            </div>
            <textarea
              id={textId} className="input speak-text" required value={text} maxLength={SPEAK_TEXT_LIMIT * 2}
              lang="ru" aria-invalid={Boolean(problem)}
              aria-describedby={problem ? `${textId}-count ${textId}-error` : `${textId}-count`}
              onChange={(event) => setText(event.currentTarget.value)}
            />
            {problem && <p id={`${textId}-error`} className="feedback feedback--bad" role="alert">{problem}</p>}
          </div>
          <div className="row">
            <button className="btn btn--primary" type="submit" disabled={blocked}>
              <Icon name="send" size={15} />
              {sending ? "Отправка…" : busy ? "Алиса говорит…" : "Произнести"}
            </button>
          </div>
        </form>
      </Panel>
      <SpeakStatusPanel status={demo ? null : status} error={demo ? null : error} />
    </div>
  );
}
