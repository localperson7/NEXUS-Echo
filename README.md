# Alice Nexus Edition (ANE)

Приватный локальный центр управления для рутованной **Яндекс Станции Мини 2 с часами**.
Текущий этап — **ANE-05** (Clock Studio Live). По умолчанию панель работает в режиме чтения.

> Только для частной разработки. Без публичных репозиториев, облака и телеметрии.

## Что умеет ANE

| Раздел | Состояние |
|---|---|
| Дашборд | Станция Мини 2 с часами, нарисованная кодом (SVG): на дисплее то, что выбрано в Clock Studio, кольцо горит только как у настоящей колонки, имя и прошивка колонки, «Сейчас играет», CPU / RAM / температура / `/data` с графиками за сеанс |
| Системный монитор | Те же показатели, разделы `/` и `/data`, сведения об устройстве и подключении |
| Spotify | Трек, артист, альбом, позиция, громкость и здоровье Spotiya. Кнопки управления доступны после явного включения владельцем |
| Демо-режим | Вымышленные данные, явно помеченные `[ДЕМО]` и `synthetic: true` |
| RGB Studio | Локальный предпросмотр анимаций, без записи на колонку |
| Clock Studio | Чтение настоящего дисплея колонки и сравнение с запрошенным; текст, яркость и возврат штатных часов — только с `ANE_CLOCK_WRITES=1` ([ANE-05](docs/ANE-05.md)) |
| Терминал Алисы | Окно терминала в стиле fastfetch: блочный логотип Алисы слева, сведения с колонки справа; строки без данных скрыты |
| Подключение | Адрес, порты, описание каждой проверки |
| Дополнения и пресеты | Разделы для будущих возможностей |

## Требования

- Rust stable и Cargo. Разбор статуса Spotiya использует `serde_json`.
- Node.js 20+ (проверено на 22) и npm.
- Опционально для разведки: `android-tools` (adb), `curl`, `ripgrep`.

## Быстрый старт (CachyOS, fish или bash)

```fish
cd ~/Projects/Alice-Nexus-Edition
test -f ane.local.conf || cp ane.example.conf ane.local.conf
# укажите IP колонки в ane.local.conf:  ANE_DEVICE_HOST=192.168.x.x
./scripts/dev.sh
```

Откройте <http://127.0.0.1:8787/>.

`dev.sh` при первом запуске выполняет `npm install`, затем собирает фронтенд (esbuild → `frontend/dist`) и запускает бэкенд, который отдаёт и API, и интерфейс.

- `./scripts/dev.sh --watch` — пересборка фронтенда при изменениях (обновите страницу в браузере).
- `./scripts/dev.sh --release` — оптимизированная сборка бэкенда.

Без `ane.local.conf` панель запускается со статусом «Не настроено» и доступным демо. Для реальных метрик и Spotify укажите `ANE_DEVICE_HOST` и используйте существующее подключение к локальному серверу ADB. Инструкции и границы доступа описаны в [ANE-UI-02](docs/ANE-UI-02.md), дизайн-система — в [ANE-UI-03](docs/ANE-UI-03.md), станция и Терминал Алисы — в [ANE-UI-04](docs/ANE-UI-04.md).

### Ручной запуск

```fish
cd frontend; npm install; npm run build; cd ..
cd backend; env ANE_CONFIG=../ane.local.conf cargo run --release
```

## Тесты

```fish
cd backend;  cargo test              # Rust, маршруты и интеграция
cd frontend; npm test                # модули и компоненты React
cd frontend; npm run typecheck       # строгий TypeScript (после npm install)
```

## Разведка колонки (read-only)

Прежде чем делать запись RGB или часов, нужно проверить реальные интерфейсы устройства:

```fish
bash scripts/probe-readonly.sh --plan        # сначала посмотреть, что именно будет сделано
bash scripts/probe-readonly.sh --host 192.168.x.x --yapanel ~/Projects/yapanel-web
```

Отчёт сохраняется в `discovery/` (файл в .gitignore, права 600). Подробности — в [docs/DISCOVERY.md](docs/DISCOVERY.md).

## Документация

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — устройство бэкенда и фронтенда, адаптеры, API.
- [docs/SECURITY.md](docs/SECURITY.md) — модель угроз и правила проекта.
- [docs/DISCOVERY.md](docs/DISCOVERY.md) — что проверено, что нет, как провести разведку.
- [docs/ROADMAP.md](docs/ROADMAP.md) — этапы и будущие цели (голос, Spotify, Alice Fetch).

## Структура

```
Alice-Nexus-Edition/
├── backend/            Rust: HTTP-сервер, проверки, API
├── frontend/           React 19 + TypeScript, сборка esbuild
├── scripts/            dev.sh, probe-readonly.sh
├── docs/               архитектура, безопасность, разведка, roadmap
└── ane.example.conf    образец локальной конфигурации
```
