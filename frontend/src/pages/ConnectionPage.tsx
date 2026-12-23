import type { PageProps } from "../App";
import { Icon } from "../components/Icon";
import { Badge, Callout, Dot, EmptyState, KV, Panel } from "../components/ui";
import { connectionView, formatLatency, PROBE_LABEL, probeTone } from "../lib/status";

const METHOD_TEXT: Record<string, string> = {
  "tcp-connect": "Открывается TCP-соединение и сразу закрывается. Протокол ADB не используется.",
  "ssh-banner": "Читается строка-приветствие SSH-сервера. Ключи и пароли не используются.",
  "http-get-root": "Один запрос GET / — то же самое, что открыть страницу в браузере.",
};

export function ConnectionPage({ conn, status, refresh, busy, setDemo }: PageProps) {
  const view = connectionView(conn);
  return (
    <div className="stack">
      <div className="grid grid--2">
        <Panel
          title="Текущее подключение"
          actions={
            <button className="btn btn--sm" onClick={() => refresh()} disabled={busy} aria-busy={busy}>
              <Icon name="refresh" size={14} className={busy ? "spin" : ""} /> Проверить
            </button>
          }
        >
          <div className="stack">
            <div>
              <div className="conn-state">
                <Dot tone={view.tone} /> {view.label}
              </div>
              <p className="muted small">{view.hint}</p>
            </div>
            {status ? (
              <KV
                rows={[
                  ["Адрес колонки", <code key="h">{status.device.host ?? "не задан"}</code>],
                  ["Режим", status.synthetic ? <Badge tone="demo">Демо</Badge> : status.mode === "live" ? "Живой" : "Не настроен"],
                  ["Файл конфигурации", status.backend.config_file_found ? "Найден" : "Не найден, используются значения по умолчанию"],
                  ["Таймаут проверки", `${status.backend.probe_timeout_ms} мс`],
                  ["Бэкенд", <code key="b">{status.backend.bind}</code>],
                ]}
              />
            ) : conn.kind === "loading" ? (
              <p className="subtle small" role="status">
                Загружаю данные…
              </p>
            ) : (
              <Callout tone="bad" icon="unplug" title="Бэкенд недоступен">
                Данные о подключении появятся, когда бэкенд снова ответит.
              </Callout>
            )}
          </div>
        </Panel>

        <Panel title="Как настроить" desc="Адрес хранится только на этом компьютере">
          <div className="stack">
            <ol className="steps">
              <li>
                <span>
                  Скопируйте <code>ane.example.conf</code> в <code>ane.local.conf</code> — файл уже в .gitignore.
                </span>
              </li>
              <li>
                <span>
                  Укажите IP колонки в <code>ANE_DEVICE_HOST=</code>. Порты по умолчанию: ADB 5555, SSH 2222, Luna 8100.
                </span>
              </li>
              <li>
                <span>Перезапустите бэкенд. Пароли и ключи в ANE-00 не нужны и не хранятся.</span>
              </li>
            </ol>
            <Callout tone="plain" icon="shield" title="Почему адрес нельзя ввести здесь">
              Бэкенд не принимает адреса из браузера — так ни одна веб-страница не сможет использовать панель для
              сканирования вашей сети.
            </Callout>
          </div>
        </Panel>
      </div>

      <Panel title="Проверки сервисов" desc="Что именно делает бэкенд при каждой проверке" flush>
        {!status || status.services.length === 0 ? (
          <EmptyState
            icon="server"
            title="Нет результатов проверки"
            actions={
              !status?.synthetic && (
                <button className="btn btn--ghost" onClick={() => setDemo(true)}>
                  <Icon name="flask" size={15} /> Посмотреть демо
                </button>
              )
            }
          >
            <p>
              {status?.mode === "unconfigured"
                ? "Адрес колонки не задан, поэтому бэкенд ничего не опрашивает."
                : "Результаты появятся после первого ответа бэкенда."}
            </p>
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Сервис</th>
                  <th scope="col">Порт</th>
                  <th scope="col">Состояние</th>
                  <th scope="col">Задержка</th>
                  <th scope="col">Ответ</th>
                  <th scope="col">Метод</th>
                </tr>
              </thead>
              <tbody>
                {status.services.map((s) => (
                  <tr key={s.id}>
                    <th scope="row" className="table__name">
                      {s.label}
                    </th>
                    <td className="mono">{s.port}</td>
                    <td className="table__state">
                      <Dot tone={probeTone(s.state)} />
                      {PROBE_LABEL[s.state]}
                    </td>
                    <td className="mono">{formatLatency(s.latency_ms)}</td>
                    <td className="table__detail">{s.detail ?? "—"}</td>
                    <td className="table__method">{METHOD_TEXT[s.method] ?? s.method}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel title="Учётные данные">
        <p className="muted small">
          ANE-00 не использует и не хранит пароли, SSH-ключи или токены. Когда появятся операции, которым нужна
          аутентификация, ключи будут храниться вне репозитория — например, в <code>~/.config/ane/</code> с правами 600
          или в системном keyring — и никогда не будут передаваться во фронтенд.
        </p>
      </Panel>
    </div>
  );
}
