# Untitled Echo

Приватный локальный центр управления для рутованной **Яндекс Станции Мини 2 с часами**.
По умолчанию панель работает в режиме чтения.

Часть серии независимых инструментов **Untitled**. Раньше проект назывался Alice Nexus Edition, поэтому переменные `ANE_*`, имя файла `ane.local.conf` и номера этапов ANE остались прежними.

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
| Терминал Алисы | Интерактивная консоль чтения с логотипом Алисы, `alicefetch`, командами статуса, историей и режимом приватности |
| Подключение | Адрес, порты, описание каждой проверки |
| Дополнения и пресеты | Разделы для будущих возможностей |

### Локальные предпросмотры

Эти разделы работают на синтетических данных. На их маршрутах опрос колонки приостановлен.

| Раздел | Маршрут | Возможности |
|---|---|---|
| Sound Studio | `#/sounds` | Поиск в демо-каталоге, визуальный предпросмотр, смена и восстановление варианта звука |
| Animation Library | `#/animations` | Предпросмотр эффектов кольца и часов |
| Speak on Speaker | `#/speak` | Текстовая симуляция с двумя демо-голосами, отменой и журналом |
| Alice + Max | `#/assistants` | Выбор помощника по первому слову и показ фиксированного демо-ответа |

## Требования

- Rust stable и Cargo. Разбор статуса Spotiya использует `serde_json`.
- Node.js 20+ (проверено на 22) и npm.
- Опционально для разведки: `android-tools` (adb), `curl`, `ripgrep`.

## Быстрый старт (CachyOS, fish или bash)

**1. Зависимости**

```sh
sudo pacman -Syu --needed git base-devel
command -v cargo >/dev/null || sudo pacman -S --needed rust
command -v npm >/dev/null || sudo pacman -S --needed nodejs npm
```

Rust и Node.js ставятся, только если их ещё нет: `rust` конфликтует с `rustup`, `nodejs` — с пакетами `nodejs-lts-*`. Если `cargo` отвечает `rustup could not choose a version of cargo to run`, выполните `rustup default stable`.

**2. Запуск**

```sh
git clone https://github.com/localperson7/Untitled-Echo.git
cd Untitled-Echo
test -f ane.local.conf || cp ane.example.conf ane.local.conf
# укажите IP колонки в ane.local.conf:  ANE_DEVICE_HOST=192.168.x.x
./scripts/dev.sh
```

Откройте <http://127.0.0.1:8787/>.

`dev.sh` при первом запуске выполняет `npm install`, затем собирает фронтенд (esbuild → `frontend/dist`) и запускает бэкенд, который отдаёт и API, и интерфейс.

- `./scripts/dev.sh --watch` — пересборка фронтенда при изменениях (обновите страницу в браузере).
- `./scripts/dev.sh --release` — оптимизированная сборка бэкенда.

Без `ane.local.conf` панель запускается со статусом «Не настроено» и доступным демо. Для реальных метрик и Spotify укажите `ANE_DEVICE_HOST` и используйте существующее подключение к локальному серверу ADB. Инструкции и границы доступа описаны в [ANE-UI-02](docs/ANE-UI-02.md), дизайн-система — в [ANE-UI-03](docs/ANE-UI-03.md), станция и Терминал Алисы — в [ANE-UI-04](docs/ANE-UI-04.md).

### Лаунчер: `alice-on` / `alice-off` / `alice web` (ANE-LAUNCHER-02/03)

```fish
launcher/install.sh      # один раз: alice, alice-on, alice-off, alice-status, alice-restart, alice-terminal, alicefetch, alice-help, alice-web
alice-on                 # запускает только недостающее; повторный вызов: «ANE is already running»
alice-status             # RUNNING / PARTIAL / STOPPED / CONFLICT
alice-terminal           # независимое окно Alice Terminal, работает и без ANE
alice-off                # останавливает только то, что запустил лаунчер
alice web                # открыть веб-панель работающей сессии (или запустить ANE и открыть)
```

Если найдена одобренная конфигурация колонки (по умолчанию `~/Projects/Alice-Nexus-Edition/ane.local.conf`, только чтение), лаунчер запускает backend в живом режиме только для чтения и показывает CONNECTED / OFFLINE; иначе — демо-режим. Флаги записи всегда равны `0`. Подробности: [docs/ANE-LAUNCHER-02.md](docs/ANE-LAUNCHER-02.md).

### Ручной запуск

Из корня репозитория:

```sh
cd frontend; npm install; npm run build; cd ..
cd backend; env ANE_CONFIG=../ane.local.conf cargo run --release
```

## Тесты

Из корня репозитория:

```sh
cd backend; cargo test; cd ..                # Rust, маршруты и интеграция
cd frontend; npm install; npm test           # модули и компоненты React
npm run typecheck; cd ..                     # строгий TypeScript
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
- [docs/ANE-LAUNCHER-02.md](docs/ANE-LAUNCHER-02.md) — идемпотентный лаунчер, Alice Terminal, управление процессами.
- [docs/ANE-LIVE-01.md](docs/ANE-LIVE-01.md) — живой пульт: общий статус подключения, Дашборд, веб-терминал, геометрия кольца, статусы модулей.
- [docs/ANE-ALICE-MAX.md](docs/ANE-ALICE-MAX.md) — текстовый предпросмотр и границы будущей интеграции помощников.

## Структура

```
Untitled-Echo/
├── backend/            Rust: HTTP-сервер, проверки, API
├── frontend/           React 19 + TypeScript, сборка esbuild
├── scripts/            dev.sh, probe-readonly.sh
├── docs/               архитектура, безопасность, разведка, roadmap
└── ane.example.conf    образец локальной конфигурации
```
