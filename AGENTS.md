# AGENTS.md — Руководство и инженерный контракт репозитория `/etc/nixos`

Этот репозиторий содержит портативную декларативную конфигурацию **NixOS-WSL** (`system.stateVersion = "26.05"`), разворачивающую среду разработки, AI-агентов (`pi-stack`, `freehand`, `rea`), локальные шлюзы/балансировщики и удалённый доступ через Tailscale.

Весь каталог `/etc/nixos` является единым переносимым пакетом: при миграции переносится вся директория целиком, а не только `configuration.nix`.

---

## 1. Главные инженерные принципы

### 1.1. Стабильность и бесшовные обновления (Zero-Downtime)
- **Не прерывать активные сессии при переключениях**:
  - Долгоживущие сервисы и прокси работают через `reloadIfChanged = true`, `systemd.sockets` (`ReusePort = true`), `scripts/zero-downtime-proxy-supervisor.mjs` и rollover-контроллеры (`scripts/easycliproxyapi-rollover.py`, `scripts/freehand-web-rollover.py`).
  - `freehand-web` использует Blue/Green слоты (`:18123` / `:18124`) за `freehand-web-proxy` (`:8765`, control `:18125`). Тот же прокси обслуживает `/pi/` (`pi-web` на `:30141`) и `/browser/` (`agent-browser` dashboard на `:4848` при `platform = "wsl"`) за общей авторизацией `freehand_session`.
  - `easycliproxyapi` (`:8317`/`:9317` → `:18317`/`:19317`, control `:19318`) и `gemini-gateway` (`:18989` → `:18990`, control `:18991`) работают за hold-and-forward прокси с буферизацией запросов во время ротации.
  - **Не запускайте `nixos-rebuild switch`, пока в `pi-web` есть активная сессия** (`runningSessionIds` via `GET http://127.0.0.1:8765/api/sessions` с `Referer: http://127.0.0.1:8765/pi/` и cookie `freehand_session`), чтобы перезапуск `pi-stack.service` не оборвал текущий ход.
  - Активационные скрипты обязаны быть неблокирующими, идемпотентными и атомарными (временный файл + `os.replace`/`mv`, сохранение прав `0600`), не затирая пользовательские сессии, OAuth-токены и работающий keepalive Windows (`windows-runner.ps1`).
- **Защита от OOM и настройка WSL2**:
  - Сохраняются `OOMPolicy = "continue"` на критических сервисах, сжатый `zram` swap, `earlyoom`, cgroup v2 `wsl-memory-trim`, `fstrim`.
  - `nix.settings.auto-optimise-store = false` (дедупликация идёт еженедельно по `nix-optimise.timer`, сборка мусора — ежедневно по `nix-gc.timer` с `--delete-older-than 3d`).
  - `https://cache.nixos.org/` стоит первым в `nix.settings.substituters`.
  - Не изменять глобальный `.wslconfig` на Windows, не включать `networking.resolvconf` и не менять `system.stateVersion` (`"26.05"`).

### 1.2. Актуальные апстримные пакеты (`modules/system-update.nix`)
- Основной `nixpkgs` отслеживает `nixos-unstable` (`nixpkgs-stable` = `nixos-26.05` используется точечно, например для `code-server`).
- `nixos-rebuild-latest` (и ежедневный `nixos-system-update.timer`) обновляет `flake.lock` (`nixpkgs`, `nixpkgs-stable`, `nixos-wsl`, `flake-compat`), пакеты через `nix-update` и npm-пакеты с vendored `package-lock.json` (`pi-coding-agent`, `pi-web`) с автоматическим откатом при ошибке сборки, затем собирает `toplevel` и гоняет `checks.x86_64-linux.helpers`.
- Автообновление охватывает: `pi-cliproxyapi-provider`, `freehand`, `rea`, `pi-optchat`, `pi-coding-agent`, `pi-web`, `exa-cli`, `gemini-app2api`, `cliproxyapi-core`, `cpa-plugin-{aistudio2api,freetier,gemini-web2api}`, `easycliproxyapi-web`.
- Локальные патчи поверх апстрима должны быть минимальными и явно задокументированными (сейчас это `pkgs/freehand.nix`, `pkgs/pi-cliproxyapi-provider/default.nix`, `pkgs/gemini-app2api.nix` regex `tool_call` ID и runtime-патчи `pi-web` в `pkgs/pi-stack/default.nix`).

### 1.3. Структура и безопасность
- `configuration.nix` — импорты, `nix.settings`, `users`, `wsl`, `services.pi-stack.enable = true`.
- `host.nix` — параметры конкретного хоста (`portable.*`), без логики и секретов.
- `modules/*.nix` — системные подсистемы с опциями в `options.portable.*`.
- `pkgs/*.nix` — общие/внешние пакеты; `pkgs/pi-stack/` — самодостаточный стек `pi-stack`.
- `scripts/*` — исполняемые хелперы (Node.js ESM, Python 3, PowerShell).
- `tests/*` — Python-тесты (`checks.x86_64-linux.helpers`) и JS-тесты (`tests/pi-stack/*.test.mjs`).
- Никаких секретов, токенов, паролей, ключей или жёстких `*.ts.net`/Tailscale IP в Nix, `/nix/store` или Git.
- Новые файлы перед сборкой flake должны быть добавлены в Git (`git add -N` или `git add`).
- **Обязательно коммитить завершённые изменения**: разбивать работу на логические атомарные коммиты в стиле Conventional Commits (`feat(...)`, `fix(...)`, `chore(...)`, `docs(...)`). Чистое дерево необходимо для штатной работы `nixos-system-update.timer` (он останавливается при наличии untracked-файлов), надёжного отката (`git revert`/`git log`) и прозрачной истории правок. Не оставляйте большие пачки несохранённых изменений между задачами.

---

## 2. Архитектура репозитория

### Точки входа
- `flake.nix`, `flake.lock` — flake под `x86_64-linux` (`nixosConfigurations.nixos`, `checks.x86_64-linux.helpers`, `packages.x86_64-linux.*`).
- `default.nix` — совместимость через `flake-compat`.
- `configuration.nix`, `host.nix`.

### Модули (`modules/`)
- `modules/options.nix` — схема `portable.*` и `assertions`.
- `modules/resource-tuning.nix` — переносимая часть: `journald`, `fstrim`, `documentation.enable = false`, `nix.gc` (daily `3d`), `nix.optimise` (weekly, `auto-optimise-store = false`).
- `modules/code-server.nix`, `modules/tailscale.nix`, `modules/remote-access.nix` — `code-server` (`:18080`) + `nixos-secrets`, `tailscaled` + `tailscale-enroll` + `tailscale-funnel`, `sshd` на `tailscale0:2222`.
- `modules/wsl/` — всё Windows/WSL-специфичное под `lib.mkIf (cfg.platform == "wsl")`: `default.nix` (`wsl.*`, `networking.firewall.enable = false`, `portable.proxyUrl = "http://127.0.0.1:10809"`), `windows-autostart.nix`, `wsl-stability.nix`, `wsl-tuning.nix` (`zram`, `sysctl`, `MALLOC_ARENA_MAX`, `wsl-memory-trim`), `agent-browser.nix` (Windows Chrome CDP `:9222`, дашборд `:4848`); соответствующие скрипты лежат в `scripts/wsl/`.
- `modules/antigravity-relay.nix` — SNI/TCP-балансировщик `antigravity-relay` (`127.0.0.1:443`) и `sync-ai-windows-hosts`.
- `modules/gemini-gateway.nix` — user-systemd `gemini-gateway.service` (`:18990`) за hold-and-forward прокси (`:18989`, control `:18991`).
- `modules/easycliproxyapi.nix` — `easycliproxyapi.service` (`:18317`/`:19317`) за прокси (`:8317`/`:9317`, control `:19318`). Декларативные опции `portable.easycliproxyapi.{pluginEnabled,oauthModelAliases,oauthModelSettings,openaiProviderOverrides,webuiSettings,coreSettings}` применяются через `scripts/easycliproxyapi-reconcile-config.py` (`pyyaml` + `tomllib` + `tomli-w`, с проверкой `cli-proxy-api -check-config`), сохраняя OAuth-токены, `server-id`, `api-keys` и WebUI-сессии.
- `modules/freehand.nix` — CLI `freehand` (`pkgs/freehand.nix` + `pkgs/rea.nix`), Blue/Green `freehand-web.service` (`:18123` / `:18124`) за `freehand-web-proxy` (`:8765`, control `:18125`), маршрутизирующим `/`, `/pi/` (`pi-web`) и `/browser/` (`agent-browser` dashboard).
- `modules/system-update.nix` — `nixos-rebuild-latest` и `nixos-system-update.timer`.

### Пакеты (`pkgs/`)
- `pkgs/pi-stack/` — активный агентный стек (`services.pi-stack.enable = true`):
  - `module.nix` — systemd-сервис `pi-stack.service` (`:30141`), `pi-refresh-models`, `optchat-cache-gc.service`;
  - `default.nix` — staging `pi-web` в `/run/pi-stack/pi-web` (с мягкими runtime-патчами CSS и `/api/models/refresh/route.js`), тонкий `symlinkJoin` (`webBin`, `optchatGcBin`);
  - `wrapped.nix` — обёртки с сидированием `settings.json` (`transport: "sse"`, `retry.enabled: false`) и опциональным подключением надстройки `pi-cliproxyapi-provider`;
  - `extensions/` — `append-brief.ts`, `auto-continue.ts`, `bash-tool.ts`, `default-timeout.ts`, `goal.ts` и `optchat-branch-memory/` (Merkle-кэш + mark-and-sweep GC с учётом `context_edit`);
  - `pi-coding-agent/`, `pi-web/`, `optchat.nix`, `optchat-branch-memory.nix`, `pi-coding-agent-overlay.nix`;
  - встроенные инструменты: `exa-cli.nix` (опциональный `proxyUrl`), `rea.nix` (опциональный `proxyUrl`, переиспользуется и в `freehand`), `img-read.nix` (`PI_IMAGE_QUEUE`), `ancu-build.nix` (изолированный builder `pi-stack`), `gui.nix` + `gui/` (GTK3/WebKitGTK-обёртка).
- `pkgs/pi-cliproxyapi-provider/` — внешняя надстройка провайдера CLIProxyAPI (+ `cliproxyapi-template.json`), не входит в ядро `pi-stack`.
- `pkgs/easycliproxyapi-web/` — `default.nix` (`0.3.161`), апстримный тарбол `core.nix` (`CLIProxyAPI 8.1.38`), `plugins/{aistudio2api,freetier,gemini-web2api}.nix`.
- `pkgs/freehand.nix`, `pkgs/gemini-app2api.nix`.

---

## 3. Сетевая топология

| Компонент | Локальный адрес / порт | Внешний доступ (Tailscale Funnel) | Примечание |
|---|---|---|---|
| Windows Happ HTTP Proxy | `127.0.0.1:10809` | — | Прокси в WSL2 (`NO_PROXY` включает loopback, `100.*`, `192.168.*` и `portable.antigravityRelay.domains`) |
| `antigravity-relay` | `127.0.0.1:443` | — | SNI/TCP-балансировщик для Google/OpenAI/Anthropic API |
| `easycliproxyapi` | Core `:8317` (`:18317`), WebUI `:9317` (`:19317`) | `https://<node>:10000/` → `:9317` | Пароль: `easycliproxyapi-password` |
| `gemini-gateway` | `:18989` (`:18990`, control `:18991`) | — | `gemini-app2api` для `EasyCLIProxyAPI` |
| `code-server` | `127.0.0.1:18080` | `https://<node>:443/` | Пароль: `nixos-secrets code-password` |
| `freehand-web-proxy` | `:8765` (`freehand` `:18123`/`:18124`, `pi-web` `:30141`, `agent-browser` dashboard `:4848`) | `https://<node>:8443/` (`/`, `/pi/`, `/browser/`) | Общий пароль: `freehand-password` |
| `agent-browser` | CDP `:9222`, dashboard `:4848` | — | Windows Chrome через WSLInterop |
| `sshd` | `tailscale0:2222` | Только внутри tailnet | Вход только по SSH-ключам |

---

## 4. Основные команды

```bash
# Сборка без переключения
nixos-rebuild build --flake /etc/nixos#nixos --no-update-lock-file

# Активация (только когда runningSessionIds в pi-web == [])
sudo nixos-rebuild switch --flake /etc/nixos#nixos --no-update-lock-file

# Автообновление с проверками и откатом
nixos-rebuild-latest --check-only
sudo nixos-rebuild-latest

# Проверки и тесты
nix build /etc/nixos#checks.x86_64-linux.helpers --no-link
python3 -B -m unittest discover -s /etc/nixos/tests -v
nix-shell -p 'python3.withPackages (p: [ p.pyyaml p.tomli-w ])' --run 'python3 -m unittest /etc/nixos/tests/test_easycliproxyapi_config.py -v'
node --test /etc/nixos/tests/pi-stack/auto-continue.test.mjs /etc/nixos/tests/pi-stack/goal.test.mjs
node --test /etc/nixos/pkgs/pi-stack/extensions/optchat-branch-memory/test.mjs /etc/nixos/pkgs/pi-stack/extensions/optchat-branch-memory/gc.test.mjs

# Обновление каталога моделей pi-web
pi-refresh-models

# Бесшовный reload/rollover
sudo systemctl reload easycliproxyapi.service easycliproxyapi-proxy.service
sudo systemctl reload freehand-web.service freehand-web-proxy.service
systemctl --user reload gemini-gateway.service gemini-gateway-proxy.service
```

---

## 5. Чек-лист перед завершением задачи

1. **Бесшовность**: не перезапускать `pi-stack.service` при активной сессии `pi-web`; использовать `reloadIfChanged = true` и rollover-контроллеры для проксируемых сервисов.
2. **Декларативность**: структурные настройки `EasyCLIProxyAPI` менять через `modules/easycliproxyapi.nix`, не хранить секреты в `/etc/nixos` и `/nix/store`.
3. **Свежесть и чистота**: не ломать `nix-update` в `modules/system-update.nix`, держать внутренние части `pi-stack` в `pkgs/pi-stack/`, не оставлять временных и untracked-файлов.
4. **Проверки**: прогонять профильные тесты и `nixos-rebuild build` перед отчётом.
5. **Коммиты**: закоммитить проверенные изменения отдельными логическими коммитами (Conventional Commits) и убедиться, что `git status` чист.
