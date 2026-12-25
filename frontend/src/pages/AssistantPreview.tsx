import { useId, useRef, useState, type FormEvent } from "react";
import { Icon } from "../components/Icon";
import { Panel } from "../components/ui";
import {
  ASSISTANT_TEXT_LIMIT, DEMO_ASSISTANTS, parseAssistantInput, recordAssistantReply, type AssistantExchange,
} from "../lib/assistants";

const ERRORS = {
  missing: "Добавьте фразу после обращения.",
  unknown: "Начните фразу с «Алиса» или «Макс».",
  ambiguous: "Выберите одного адресата в начале фразы.",
  tooLong: `Сократите обращение до ${ASSISTANT_TEXT_LIMIT} символов.`,
};

export function AssistantLog({ journal, clear }: { journal: readonly AssistantExchange[]; clear: () => void }) {
  return (
    <Panel title="Демо-ответы" actions={journal.length > 0 && (
      <button type="button" className="btn btn--sm" onClick={clear}>Очистить журнал</button>
    )}>
      <div role="log" aria-label="Журнал демо-ответов">
        {journal.length ? (
          <ul className="preview-log">
            {journal.map(({ id, assistant, text, reply }) => (
              <li key={id} className="preview-log__item">
                <strong>{DEMO_ASSISTANTS[assistant].name}</strong>
                <p className="preview-log__text subtle">{text}</p>
                <p>{reply}</p>
              </li>
            ))}
          </ul>
        ) : <p className="subtle">Обращений пока нет.</p>}
      </div>
    </Panel>
  );
}

export function AssistantPreview() {
  const fieldId = useId();
  const field = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [journal, setJournal] = useState<AssistantExchange[]>([]);

  function updateText(value: string) {
    setText(value);
    setError(null);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = parseAssistantInput(text);
    if ("error" in result) {
      setError(ERRORS[result.error]);
    } else {
      setJournal((previous) => recordAssistantReply(previous, result.request));
      updateText("");
    }
    field.current?.focus();
  }

  return (
    <div className="grid grid--split">
      <Panel title="Текстовое обращение">
        <form className="stack" noValidate onSubmit={submit}>
          <div className="field">
            <label className="field__head" htmlFor={fieldId}>Начните фразу с «Алиса» или «Макс»</label>
            <input id={fieldId} className="input" ref={field} type="text" value={text} autoComplete="off" required
              aria-invalid={error ? true : undefined} aria-describedby={error ? `${fieldId}-error` : undefined}
              onChange={(event) => updateText(event.currentTarget.value)} />
            {error && <p id={`${fieldId}-error`} className="feedback feedback--bad" role="alert">{error}</p>}
          </div>
          <div className="row" role="group" aria-label="Примеры обращений">
            {Object.values(DEMO_ASSISTANTS).map(({ name, example }) => (
              <button key={name} type="button" className="btn btn--sm" onClick={() => {
                updateText(example);
                field.current?.focus();
              }}>
                {example}
              </button>
            ))}
          </div>
          <div className="row">
            <button type="submit" className="btn btn--primary">
              <Icon name="send" size={15} />
              Получить демо-ответ
            </button>
          </div>
        </form>
      </Panel>
      <AssistantLog journal={journal} clear={() => {
        field.current?.focus();
        setJournal([]);
      }} />
    </div>
  );
}
