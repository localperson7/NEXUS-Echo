import type { PageProps } from "../App";
import { Icon } from "../components/Icon";
import { Badge, Panel } from "../components/ui";

const MILESTONES: { id: string; title: string; status: "done" | "next" | "later"; items: string[] }[] = [
  {
    id: "ANE-00",
    title: "Прототип",
    status: "done",
    items: ["Оболочка, навигация, дашборд", "Read-only проверка ADB/SSH/Luna", "Демо-режим и состояния ошибок", "Локальные предпросмотры RGB и часов"],
  },
  {
    id: "ANE-01",
    title: "Разведка API (только чтение)",
    status: "next",
    items: ["Запуск scripts/probe-readonly.sh у владельца", "Разбор YAPanel Web и трафика Luna", "Документ docs/DEVICE-API.md с проверенными endpoint-ами"],
  },
  {
    id: "ANE-02",
    title: "RGB Studio — запись",
    status: "later",
    items: ["Адаптер подсветки за флагом", "Подтверждение перед первой записью", "Откат к стандартной подсветке"],
  },
  { id: "ANE-03", title: "Clock Studio — запись", status: "later", items: ["Адаптер дисплея", "Возврат к стандартным часам"] },
  { id: "ANE-UI-02", title: "Spotify и системный монитор", status: "done", items: ["Метрики через существующий ADB", "Локальное управление Spotiya по разрешению владельца"] },
  { id: "ANE-04", title: "Дополнения", status: "later", items: ["Чтение списка установленных компонентов"] },
];

const STATUS_LABEL = { done: "Готово", next: "Следующий", later: "Позже" } as const;
const STATUS_TONE = { done: "ok", next: "idle", later: "muted" } as const;

const FUTURE = [
  {
    title: "Собственный голос ассистента",
    text: "Исследовать замену стандартного голоса Алисы на собственный, возможно в стиле JARVIS: где формируется TTS, можно ли подменить его без изменения прошивки, юридические и этические ограничения на клонирование голоса.",
  },
  {
    title: "Alice Fetch — терминальный дашборд",
    text: "Красивая сводка в стиле Neofetch/Fastfetch по референсу владельца: ASCII-логотип, реальные данные устройства, палитра.",
  },
];

export function RoadmapPage(_: PageProps) {
  return (
    <div className="grid grid--split">
      <Panel title="Этапы" flush>
        <ol className="timeline">
          {MILESTONES.map((m) => (
            <li key={m.id} className={`milestone milestone--${m.status}`}>
              <span className="milestone__mark" aria-hidden="true">
                {m.status === "done" && <Icon name="check" size={14} />}
              </span>
              <div>
                <div className="milestone__head">
                  <h3 className="milestone__title">{m.title}</h3>
                  <span className="milestone__id">{m.id}</span>
                  <Badge tone={STATUS_TONE[m.status]}>{STATUS_LABEL[m.status]}</Badge>
                </div>
                <ul className="list">
                  {m.items.map((i) => (
                    <li key={i}>{i}</li>
                  ))}
                </ul>
              </div>
            </li>
          ))}
        </ol>
      </Panel>
      <Panel title="Будущие цели" desc="Пока не реализуются" flush>
        <div className="future">
          {FUTURE.map((f) => (
            <div key={f.title}>
              <h3>{f.title}</h3>
              <p>{f.text}</p>
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}
