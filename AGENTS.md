# AGENTS.md — Руководство и инженерный контракт репозитория `/etc/nixos`

Этот репозиторий содержит портативную декларативную конфигурацию **NixOS-WSL** (`system.stateVersion = "26.05"`), разворачивающую среду разработки, AI-агентов (`prime-agent`, `freehand`, `rea`), локальные шлюзы/балансировщики и удалённый доступ через Tailscale.

Весь каталог `/etc/nixos` является единым переносимым пакетом: при миграции переносится вся директория целиком, а не только `configuration.nix`.

---

## 1. Главные инженерные принципы

Любые изменения в этом репозитории обязаны строго подчиняться трём фундаментальным принципам:

### 1.1. Максимальная стабильность и бесшовные обновления (Zero-Downtime)
- **Никаких прерываний активных процессов при обновлениях**:
  - Долгоживущие сервисы и прокси не используют `restartIfChanged = false`: вместо этого везде применяется стандартное поведение NixOS с `reloadIfChanged = true`, `systemd.sockets` (Socket Activation с `ReusePort = true`), супервизором воркеров (`zero-downtime-proxy-supervisor.mjs`) и контроллерами бесшовного переключения (`easycliproxyapi-rollover.py`, `freehand-web-rollover.py`).
  - `freehand-web` работает по схеме Blue/Green (`freehand-web.service` на `:18123` и `freehand-web-standby.service` на `:18124`) за `freehand-web-proxy` (`:8765`, control `:18125`), сохраняя активные агентные сессии на старом слоте до их естественного завершения.
  - `easycliproxyapi` (`:8317`/`:9317` -> `:18317`/`:19317`) и `gemini-gateway` (`:18989` -> `:18990`, control `:18991`) работают за hold-and-forward прокси с буферизацией входящих запросов на время ротации и ожиданием завершения активных генераций.
  - Фоновые демоны `prime-agent` и `prime-agent-notifier.service` не завершаются принудительно (`prime-agent shutdown`) в ходе автоматической активации.
  - Активационные скрипты (`system.activationScripts.*`) обязаны быть неблокирующими (например, `systemd-run --no-block` для `portableWindowsAutostart`), идемпотентными и атомарными (запись во временный файл + `mv`/`rename` с сохранением прав `0600` и владельца), никогда не перезаписывая пользовательские сессии, чаты, авторизацию и работающий keepalive-процесс Windows (`windows-runner.ps1`).
- **Защита от OOM и сбоев подсистемы WSL2**:
  - Для критических скоупов и сервисов (`init.scope`, `user@1000`, `prime-workloads.slice`, `code-server`, `nix-daemon`, `nixos-system-update`) сохраняется `OOMPolicy = "continue"`.
  - Рабочие нагрузки агентов (`prime-agent`, `gemini-gateway`, `prime-agent-notifier`) изолируются в `prime-workloads.slice` через `systemd-run --user --scope` или параметр юнита `Slice=`.
  - Поддерживаются сжатый `zram` swap (`/dev/zram0`, приоритет `100`), `earlyoom` (порог 4% RAM/swap с приоритетным завершением тяжёлых сборщиков `rustc|cargo|next-build|node|npm|webpack|esbuild|tsc` и защитой системных/пользовательских демонов), cgroup v2 `wsl-memory-trim` и лимиты `journald`/`nix.gc`.
  - Запрещено изменять глобальный `.wslconfig` на стороне Windows, включать `networking.resolvconf` (WSL сам управляет DNS-туннелированием) или менять `system.stateVersion` (`"26.05"`).
- **Отказоустойчивость и проверка до активации**:
  - Сетевые прокси и шлюзы (`antigravity-relay`, `gemini-gateway`) и расширения агентов (`auto-continue.ts`, `seamless-resume.ts`) реализуют прозрачный retry/failover, health-пробы и cooldown без потери состояния диалога.
  - Перед активацией новой генерации обязательно прогоняются проверки сборкой (`checks.x86_64-linux.helpers`, `checks.x86_64-linux.spec-kit`). При сбое обновления выполняется откат изменённых lock/nix-файлов без аварийного перезапуска служб.

### 1.2. Всегда самые актуальные версии пакетов (Continuous Freshness)
- **Актуальная пакетная база**:
  - Основной вход `nixpkgs` отслеживает `github:NixOS/nixpkgs/nixos-unstable` (`nixpkgs-stable` = `nixos-26.05` используется только точечно там, где необходима стабилизация конкретного пакета, например `code-server`).
- **Декларативное отслеживание upstream-релизов через `nix-update` и `flake.lock`**:
  - Внешние AI-инструменты и пакеты оформлены как чистые деривации в `pkgs/` с `passthru.updateScript = nix-update-script { ... };`:
    - `pkgs/prime-agent/default.nix` (`PrimeIntellect-ai/prime-agent` GitHub Releases + `pkgs/prime-agent/npm/package-lock.json`)
    - `pkgs/pi-cliproxyapi-provider/default.nix` (npm `@router-for-me/pi-cliproxyapi-provider`)
    - `pkgs/gemini-app2api.nix` (`ShawTim/gemini-app2api` GitHub Releases)
    - `pkgs/freehand.nix` (PyPI `freehand-ai`)
    - `pkgs/rea.nix` (npm `rea-agents`)
- **Автоматическая ежедневная синхронизация (`modules/system-update.nix`)**:
  - Системный юнит `nixos-system-update.service` (по таймеру `nixos-system-update.timer` или вручную через `nixos-rebuild-latest`) выполняет двухфазный пайплайн: обновляет входы `flake.lock` (`nixpkgs`, `nixpkgs-stable`, `nixos-wsl`, `flake-compat`), обновляет каждый пакет через `nix-update --flake --build` (с автоматическим откатом изменённых файлов при сбое сборки), собирает целевой `toplevel` и прогоняет `checks.x86_64-linux.*` перед активацией новой генерации (`nixos-rebuild switch --no-update-lock-file`).
  - Не фиксируйте устаревшие версии пакетов вручную, если пакет подключён к контуру `nix-update`.

### 1.3. Каноничный порядок, структура и однородность кода (Nix, Linux & Clean Code)
- **Каноничная модульная структура NixOS**:
  - `configuration.nix` — только верхнеуровневая композиция импортов, системные базовые настройки (`nix.settings`, `system.autoUpgrade`, `users`, `wsl`) и оверлеи.
  - `host.nix` — исключительно декларативные параметры инстанса (`portable.*`), без бизнес-логики, императивных скриптов и секретов.
  - `modules/*.nix` — модули подсистем с единой сигнатурой `{ config, pkgs, lib, inputs ? null, ... }:` (или `{ config, pkgs, lib, ... }:`), объявляющие опции в `options.portable.*` (или `options.services.*` для переиспользуемых flake-модулей) и конфигурацию через `lib.mkIf`.
  - `pkgs/*.nix` и `pkgs/<stack>/*.nix` — чистые деривации для `callPackage`, полностью отвязанные от `config.portable` (все настройки передаются явными аргументами функции).
  - `scripts/*` — исполняемые хелперы (Node.js ESM, Python 3, POSIX sh, PowerShell) с явным shebang, строгой обработкой ошибок и без захардкоженных путей/секретов.
  - `tests/*` — изолированные модульные и интеграционные тесты (`unittest` / `node --test`), зарегистрированные в `flake.nix` (`checks.<system>.*`).
- **Каноничность Linux, systemd и безопасности**:
  - Соблюдение XDG Base Directory и строгое разделение декларативных конфигов (`/etc/...`), runtime-секретов (`~/.config/<app>/`, `/var/lib/secrets/` с правами `0700`/`0600`) и состояния агентов (`~/.prime/agent/`, `~/.pi/agent/`, `~/.freehand/`).
  - Службы запускаются от непривилегированного пользователя (`User = cfg.user; Group = "users";`) с минимально необходимыми привилегиями (например, `AmbientCapabilities = [ "CAP_NET_BIND_SERVICE" ]` для порта `443` в `antigravity-relay`, вместо запуска от `root`).
  - Никаких секретов, токенов, паролей, приватных ключей или жёстких Tailscale IP / `*.ts.net` имён в Nix-исходниках, `/nix/store` или Git. Все публичные эндпоинты закрыты аутентификацией (`code-server --auth=password`, `freehand-web-proxy`), SSH разрешён только по ключам на интерфейсе `tailscale0`.
- **Однородность и Clean Code**:
  - **DRY (Единый источник истины)**: общие параметры (`portable.user`, порты `portable.*Port`, домены `portable.antigravityRelay.domains`) берутся из `config.portable`, без дублирования магических констант.
  - **Явные контракты и fail-closed валидация**: проверка инвариантов через `config.assertions`, `assert` на контракты `peerDependencies`, строгая валидация версий/SRI-хешей перед записью файлов, явные коды завершения (`exit 69` при отсутствии сети WSL).
  - **Чистота репозитория**: единое именование файлов (`kebab-case.nix`, `kebab-case.mjs`), отсутствие мёртвого кода, избыточных обёрток и временных файлов (`*.bak*`).

---

## 2. Архитектура и состав репозитория

### Точки входа и пины
- `flake.nix`, `flake.lock` — каноничная flake-конфигурация под `x86_64-linux` (`nixosConfigurations.nixos`, `checks.x86_64-linux.{helpers,spec-kit}`, `packages.x86_64-linux.*`).
- `default.nix` — тонкая совместимая обёртка над `flake-compat`, читающая ревизию `flake-compat` из `flake.lock`.
- `configuration.nix`, `host.nix` — базовая конфигурация системы и параметры хоста.

### Модули (`modules/`)
- `modules/options.nix` — схема опций `portable.*` и системные `assertions`.
- `modules/wsl-stability.nix`, `modules/resource-tuning.nix` — OOM-устойчивость (`OOMPolicy=continue`, `earlyoom`), `zram` swap, `sysctl`, `MALLOC_ARENA_MAX=2`, cgroup v2 `wsl-memory-trim`, `fstrim`, `nix.gc`.
- `modules/code-server.nix`, `modules/tailscale.nix`, `modules/remote-access.nix` — `code-server` (`127.0.0.1:18080`) + `nixos-secrets`, `tailscaled` + авто-регистрация (`tailscale-enroll`) + согласование маршрутов Funnel (`tailscale-funnel`), `sshd` на `tailscale0:2222`.
- `modules/windows-autostart.nix` — `nixos-windows-autostart` (задача планировщика Windows для поддержания активности WSL2) и `portable-wsl-interop` (восстановление `binfmt_misc` WSLInterop).
- `modules/antigravity-relay.nix` — прозрачный SNI TCP-балансировщик `antigravity-relay` (`127.0.0.1:443`, статус `:18445`) и `sync-ai-windows-hosts`.
- `modules/gemini-gateway.nix` — пользовательский сервис `gemini-gateway.service` (`:18990`), socket-activated прокси `gemini-gateway-proxy.service` (`:18989`, control `:18991`) и `gemini-gateway-rollover.service` (`pkgs/gemini-app2api.nix` + `pkgs/gemini-app2api-numbering-hook.mjs`).
- `modules/freehand.nix` — CLI `freehand` (`pkgs/freehand.nix` + `pkgs/rea.nix`), Blue/Green слоты `freehand-web.service` (`:18123`) и `freehand-web-standby.service` (`:18124`), socket-activated прокси `freehand-web-proxy.service` (`:8765`, control `:18125`), `freehand-web-rollover.service` и `freehand-password`.
- `modules/easycliproxyapi.nix` — hold-and-forward прокси `easycliproxyapi-proxy.service` (`127.0.0.1:8317` и `:9317`), бэкенд `easycliproxyapi.service` (`pkgs/easycliproxyapi-web/` + автоавтообновляемые ядро `pkgs/easycliproxyapi-web/core.nix` и плагины `pkgs/easycliproxyapi-web/plugins/*.nix` на внутренних портах `:18317`/`:19317`), бесшовный контроллер `easycliproxyapi-rollover.service` и утилита `easycliproxyapi-password`.
- `modules/pi.nix`, `pkgs/pi-stack/` — отключены из активной конфигурации системы (исходные файлы и наработки сохранены без удаления).
- `modules/prime-agent.nix`, `modules/prime-settings.nix`, `modules/prime-notifier.nix`, `modules/codex-plan.nix`, `modules/system-update.nix` — системный пакет `prime-agent`, инициализация `~/.prime/agent/`, пользовательский сервис уведомлений `prime-agent-notifier.service`, интеграция `/plan` и каноничный пайплайн автообновления `nixos-rebuild-latest`.

### Пакеты, расширения и Spec Kit
- `pkgs/prime-agent/` (`default.nix`, `npm/package-lock.json`, `cliproxyapi-sync/`) — `prime-agent` с нативной C-библиотекой `libcliproxyapi_sync.so` (`patchelf --add-needed`) для живой синхронизации моделей с EasyCLIProxyAPI (`127.0.0.1:8317`), веб-поиском `exa` и запуском в `prime-workloads.slice`.
- `pkgs/pi-stack/` — сборка и обёртка `pi-stack` (`default.nix`, `wrapped.nix`, `bridge.nix`, `optchat.nix`, `gui.nix`, `pi-coding-agent-overlay.nix`), мост `pkgs/pi-stack/bridge/src/*.mjs`, отдельные деривации `pi-coding-agent/` и `pi-web/` со своими `package-lock.json`.
- `pkgs/freehand.nix`, `pkgs/gemini-app2api.nix`, `pkgs/rea.nix`, `pkgs/pi-cliproxyapi-provider/default.nix` — локальные Nix-пакеты, обновляемые через `nix-update`.
- `prime-agent-extensions/` — TypeScript-расширения (`append-brief.ts`, `auto-continue.ts`, `bridge-tools.ts`, `default-timeout.ts`, `gemini-context.ts`, `seamless-resume.ts`, `xonsh-tool.ts`).
- `spec-kit/` — декларативная установка GitHub Spec Kit `1.1.3` (`specify`) и регистрация команды `!init`.

---

## 3. Сетевая топология и правила `NO_PROXY`

| Компонент | Локальный адрес / порт | Внешний доступ (Tailscale Funnel) | Примечание |
|---|---|---|---|
| Windows Happ HTTP Proxy | `127.0.0.1:10809` | — | Исходящий `HTTP_PROXY`/`HTTPS_PROXY` в WSL2 (`networkingMode=mirrored`) |
| `antigravity-relay` | `127.0.0.1:443` (статус `:18445`) | — | Прозрачный SNI TCP-балансировщик для Google/OpenAI/Anthropic AI API |
| `easycliproxyapi` (Core + WebUI) | `127.0.0.1:8317` (WebUI `:9317`) | `https://<node>:10000/` -> `:9317` | Локальный провайдер моделей (`cliproxyapi`/`gemini`) и Headless WebUI (`easycliproxyapi-password`) |
| `code-server` | `127.0.0.1:18080` | `https://<node>:443/` | Парольная аутентификация (`nixos-secrets code-password`) |
| `freehand-web` + `proxy` | `127.0.0.1:18123`/`18124`, proxy `:8765` | `https://<node>:8443/` | Blue/Green за `freehand-web-proxy` (`freehand-password`) |
| `gemini-gateway` + `proxy` | `127.0.0.1:18990`, proxy `:18989` | — | Hold-and-forward прокси `gemini-gateway-proxy` перед `gemini-app2api` |
| `sshd` | `tailscale0:2222` | Только внутри tailnet | Привязан к интерфейсу `tailscale0` |

- Все локальные адреса (`localhost,127.0.0.1,::1`), подсети Tailscale/LAN (`100.*,192.168.*`) и домены из `portable.antigravityRelay.domains` **обязаны** присутствовать в `NO_PROXY`, чтобы запросы к AI API маршрутизировались через локальный `antigravity-relay` (`127.0.0.1:443`).

---

## 4. Команды сборки, тестирования и эксплуатации

```bash
# Применение конфигурации (без лишних сетевых запросов)
sudo nixos-rebuild switch --flake path:/etc/nixos#nixos --no-update-lock-file

# Применение конфигурации с актуальным flake.lock
sudo nixos-rebuild switch --flake /etc/nixos#nixos

# Проверка в песочнице Nix (Python/Node хелперы и Spec Kit)
nix build /etc/nixos#checks.x86_64-linux.helpers --no-link
nix build path:/etc/nixos#checks.x86_64-linux.spec-kit --no-link --no-update-lock-file

# Быстрый локальный прогон unit-тестов
python3 -B -m unittest discover -s /etc/nixos/tests -v
node --test /etc/nixos/pkgs/pi-stack/bridge/test/bridge.test.mjs   /etc/nixos/pkgs/pi-stack/bridge/test/auto-continue.test.mjs   /etc/nixos/pkgs/pi-stack/bridge/test/seamless-resume.test.mjs

# Бесшовная проверка/запуск rollover сервисов
sudo systemctl reload easycliproxyapi.service easycliproxyapi-proxy.service
sudo systemctl reload freehand-web.service freehand-web-proxy.service
systemctl --user reload gemini-gateway.service gemini-gateway-proxy.service
prime-agent shutdown
```

---

## 5. Чек-лист перед завершением любой задачи

1. **Бесшовность**: работают ли прокси через `systemd.sockets` + `zero-downtime-proxy-supervisor.mjs` (`reloadIfChanged = true`), без `restartIfChanged = false` и без обрыва активных запросов/сессий?
2. **Актуальность**: подключены ли внешние пакеты к `nix-update` (`passthru.updateScript`) в `modules/system-update.nix` вместо жёстко устаревших версий? При изменении зависимостей `prime-agent` обновлены ли соответствующие `package-lock.json` и `npmDepsHash`?
3. **Каноничность и чистота**: соблюдено ли разделение `host.nix` / `modules/` / `pkgs/` / `scripts/` / `tests/`, отсутствуют ли дублирование констант, временные `*.bak*` файлы и любые секреты в репозитории?
4. **Git и проверки**: добавлены ли новые файлы через `git add` (чтобы flake их видел) и пройдены ли профильные тесты и сборка?
