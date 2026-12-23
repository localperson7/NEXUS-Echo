# Архитектура ANE

Обзор ниже описывает исходный ANE-00. Расширение API, источники живых данных и модель доступа для ANE-UI-02 описаны в [ANE-UI-02](ANE-UI-02.md).

## Обзор

```
 Браузер (127.0.0.1:8787)
   │  GET /, /assets/*         ← статика из frontend/dist
   │  GET /api/health
   │  GET /api/status[?demo=1][&refresh=1]
   ▼
 ane-backend (Rust, std-only, слушает только loopback)
   ├─ config   — значения по умолчанию < ane.local.conf < ANE_* из окружения
   ├─ http     — разбор заголовков, проверка Host, CSP, защита путей
   ├─ api      — сборка статуса, карта возможностей, демо-данные, кэш 3 с
   └─ probe    — адаптеры проверки доступности
        ├─ ADB   :5555  TCP connect (протокол не используется)
        ├─ SSH   :2222  чтение баннера (без аутентификации)
        └─ Luna  :8100  один GET /
   ▼
 Колонка в LAN
```

## Принципы

1. **Только чтение — заложено в устройство кода.** Сервер отвечает `405` на всё, кроме GET/HEAD. Ни один endpoint не принимает тело запроса, команду или адрес цели.
2. **Определение возможностей.** `/api/status` возвращает `capabilities[]` со статусами `available | unavailable | locked | planned`. Интерфейс не включает функцию, пока бэкенд не сообщит, что она доступна.
3. **Нет выдуманных данных.** Демо-данные приходят только по `?demo=1`, помечены `mode: "demo"` и `synthetic: true`, хост `demo-station.invalid`. Фронтенд отклоняет ответ, если эти флаги не согласованы.
4. **Модульные адаптеры.** Каждый сервис устройства — отдельный адаптер. В ANE-01+ появится трейт:

```rust
trait DeviceAdapter {
    fn id(&self) -> &'static str;
    fn detect(&self) -> Capability;                         // read-only
    fn read(&self, q: ReadQuery) -> Result<Reading>;          // read-only
    fn write(&self, op: ApprovedOp) -> Result<()>;            // только за флагом + подтверждением
}
```

   Запись станет возможной только через `ApprovedOp`. Этот тип создаётся после явного подтверждения в UI и проверки по allow-list.

## Почему бэкенд без зависимостей

В ANE-00 API крошечный, а минимальная поверхность атаки и офлайн-сборка важнее удобства. Когда понадобятся WebSocket (живые метрики) или SSH-клиент, планируется переход на `axum` + `tokio` (и `russh` для SSH) с сохранением модулей `config/api/probe`.

## Фронтенд

- React 19 + TypeScript в строгом режиме, бандлер — esbuild (`build.mjs`), без Vite.
- Hash-роутинг (`#/rgb`, `#/clock` …): не нужен серверный fallback, работает при любой статике.
- `lib/` — чистая логика без React, покрыта тестами: валидация API, состояние подключения, движок RGB-кадров, 7-сегментные глифы.
- `pages/` — разделы. `components/ui.tsx` — общие карточки, бейджи, честная заглушка `ModulePlaceholder`.
- Опрос `/api/status` раз в 15 с, только пока вкладка видима.
- Без внешних шрифтов, CDN и аналитики. CSP: `default-src 'self'`.

## API (schema 1)

`GET /api/status` →

```json
{
  "schema": 1,
  "mode": "live | unconfigured | demo",
  "synthetic": false,
  "checked_at_ms": 1764251234000,
  "backend": { "version": "0.1.0", "bind": "127.0.0.1:8787", "read_only": true,
               "config_file_found": true, "probe_timeout_ms": 900 },
  "device": { "host": "192.168.1.50", "configured": true,
              "overall": "online | partial | offline | unknown" },
  "services": [
    { "id": "ssh", "label": "Dropbear SSH", "port": 2222, "method": "ssh-banner",
      "state": "reachable | refused | timeout | unresolved | error",
      "latency_ms": 4.2, "detail": "SSH-2.0-dropbear_2022.83" }
  ],
  "capabilities": [
    { "id": "rgb_write", "title": "…", "status": "locked", "note": "…" }
  ]
}
```
