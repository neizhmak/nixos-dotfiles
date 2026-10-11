# Prime Agent EasyCLIProxyAPI Sync (`prime-agent-cliproxyapi-sync`)

Нативный C-модуль и NixOS-интеграция для автоматической динамической синхронизации каталога моделей и настроек **Prime Agent** с локальным сервисом **EasyCLIProxyAPI**.

---

## 1. Назначение и решаемая задача

Prime Agent требует статического списка моделей в `~/.prime/agent/models.json`, а также указания модели по умолчанию в `~/.prime/agent/settings.json`. В стандартном виде это требует ручного обновления файлов или внешних скриптов (cron/systemd/python).

Данный компонент решает задачу **полностью бесшовно и автономно**:
1. **Нулевой хардкод**: ни одно название модели не прописано жёстко в кодовой базе.
2. **Динамическое обнаружение**: Prime Agent получает модели напрямую от EasyCLIProxyAPI по HTTP при старте и обращении к каталогам.
3. **Автоматический выбор модели по умолчанию**: библиотека считывает приоритеты моделей (`priority`, где `1` — наивысший) и автоматически назначает лучшую модель.
4. **Устойчивость к удалению и ротации моделей**: если текущая модель исчезает из EasyCLIProxyAPI, библиотека автоматически переключает `defaultModel` на актуальную доступную модель наивысшего приоритета, а также очищает устаревшие модели из `recentModels`.
5. **Динамические уровни мышления (Reasoning)**: поддерживаемые уровни (от `off`/`minimal` до `high`/`xhigh`/`max`) считываются напрямую из `supported_reasoning_levels` API провайдера.

---

## 2. Архитектура компонента

Компонент состоит из трёх взаимодействующих частей:

```
┌────────────────────────────────────────────────────────┐
│                      Prime Agent                       │
│  (CLI, TUI, фоновый демон, воркеры)                    │
│                                                        │
│  ┌──────────────────────────────────────────────────┐  │
│  │ libcliproxyapi_sync.so (DT_NEEDED библиотека)   │  │
│  │  - Constructor: sync_models_if_needed()          │  │
│  │  - Hook open/openat (models.json)                │  │
│  │  - Прямой сокет к EasyCLIProxyAPI:8317           │  │
│  │  - Парсинг priority, reasoning, modalities       │  │
│  │  - Атомарное обновление models.json              │  │
│  │  - Авто-исправление defaultModel в settings.json │  │
│  └───────────────────────┬──────────────────────────┘  │
└──────────────────────────┼─────────────────────────────┘
                           │ HTTP/1.0 GET /v1/models?client_version=pi
                           ▼
               ┌────────────────────────┐
               │    EasyCLIProxyAPI     │
               │ (127.0.0.1:8317)       │
               └────────────────────────┘
```

### 2.1. Библиотека перехвата (`cliproxy_sync.c`)
- Собирается как разделяемая библиотека `libcliproxyapi_sync.so`.
- Внедряется в бинарник `prime-agent` с помощью `patchelf --add-needed libcliproxyapi_sync.so` и включения в RPATH.
- **Точка входа**: `__attribute__((constructor))` выполняется до передачи управления коду Prime Agent.
- **Хуки системных вызовов**: перехватывает `open` и `openat`. При попытке чтения `models.json` проверяется интервал обновления (`SYNC_INTERVAL_SEC = 20` секунд). При превышении интервала выполняется повторный опрос EasyCLIProxyAPI.
- **Сетевой клиент**: использует низкоуровневые BSD-сокеты (`socket`, `connect`, `poll`, `send`, `recv`) с таймаутами 2 секунды. Не использует внешних утилит (curl, python, node).
- **Парсер JSON**: нативный `cJSON` с проверкой на утечки памяти и use-after-free.

### 2.2. Скрипт-обёртка (`prime-agent.nix`)
Расположен в `/run/current-system/sw/bin/prime-agent`.
- Настраивает переменные окружения:
  - `PRIME_AGENT_CODING_AGENT_DIR` (по умолчанию `~/.prime/agent`).
  - `NPM_CONFIG_PREFIX` для провайдера `@router-for-me/pi-cliproxyapi-provider`.
- При вызове с ключом `-p` / `--print` (неинтерактивный режим):
  - Проверяет, передан ли флаг `--model`.
  - Если `--model` не передан, динамически считывает `defaultModel` из `settings.json`, валидируя его наличие в `models.json`. Если модели нет или она устарела, подставляет первую актуальную модель из `models.json`. Это предотвращает аварийный фоллбек Prime Agent на AWS Bedrock.

### 2.3. Декларативные шаблоны NixOS
- `prime-agent-settings.json`: содержит `"defaultModel": null`, `"recentModels": []`.
- `prime-agent-models.json`: содержит пустой массив `"models": []`.
При инициализации нового пользователя эти файлы копируются как заготовки; реальное наполнение происходит динамически при первом запуске через `libcliproxyapi_sync.so`.

---

## 3. Логика работы синхронизации

### 3.1. Получение и парсинг моделей
1. Чтение конфигурации подключения из `~/.prime/agent/cliproxyapi.json` (хост, порт, ключ авторизации, `providerId`). Если файл отсутствует, используются дефолты (`127.0.0.1:8317`, ключ `123456`, ID `cliproxyapi`).
2. Запрос `GET /v1/models?client_version=pi HTTP/1.0`.
3. Фильтрация:
   - Пропускаются модели с `visibility == "hide"`.
4. Извлечение параметров:
   - `id` / `slug`, `display_name` / `name`.
   - `context_window` (или `max_context_window`, `contextWindow`).
   - `max_tokens` (или `max_output_tokens`, `max_completion_tokens`).
   - `input_modalities` (`text`, `image`).
   - `priority` (целое число). Модель с наименьшим числом (наивысшим приоритетом) сохраняется как `best_model_id`.

### 3.2. Обработка уровней мышления (Reasoning)
- Извлекается массив `supported_reasoning_levels` из ответа API.
- Анализируются поддерживаемые усилия: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`.
- Формируется объект `thinkingLevelMap`:
  ```json
  {
    "off": "none" | null,
    "minimal": "minimal" | null,
    "low": "low" | null,
    "medium": "medium" | null,
    "high": "high" | null,
    "xhigh": "xhigh" | null,
    "max": "max" | "ultra" | null
  }
  ```
- *Примечание*: Prime Agent использует serde для парсинга конфигурации, где допустимы только уровни до `max`. Уровень `ultra` прозрачно отображается на `max`, исключая ошибку десериализации.

### 3.3. Обновление `settings.json`
- `defaultProvider` принудительно устанавливается в `"cliproxyapi"`.
- Проверяется текущее значение `defaultModel`:
  - Если оно пустое, `null` или ссылается на модель, которой **нет** в текущем ответе EasyCLIProxyAPI:
    `defaultModel` автоматически заменяется на `cliproxyapi/<best_model_id>`.
  - Если модель существует в списке, выбор пользователя сохраняется.
- Очистка `recentModels`:
  - Из списка недавних моделей удаляются идентификаторы, больше не существующие в EasyCLIProxyAPI.
- Запись производится атомарно: запись во временный файл `settings.json.tmp.<PID>` с последующим системным вызовом `rename()`.

### 3.4. Провайдер Gemini и Google Search Grounding для Web Search
- Веб-поиск в Prime Agent обеспечивается пакетом `prime-agent-web` (`skills/websearch`).
- По умолчанию порядок выбора бэкендов поиска (`AUTO_ORDER`): `("gemini", "tavily", "brave", "serper", "exa", "searxng", "ddg")`.
- Для работы первого по приоритету бэкенда (`gemini` с Google Search Grounding) модуль `websearch` ищет в `models.json` провайдер с `"api": "google-generative-ai"`.
- Библиотека `libcliproxyapi_sync.so` автоматически:
  1. Вычисляет эндпоинт Google Generative AI (на основе `baseUrl`, например `http://127.0.0.1:8317/v1beta`).
  2. Фильтрует из полученного ответа EasyCLIProxyAPI все доступные модели Gemini (`strcasestr(id, "gemini")`).
  3. Генерирует в `models.json` параллельный провайдер `"gemini"` со спецификацией `"api": "google-generative-ai"`, эндпоинтом `/v1beta` и динамическим списком моделей.
  4. Атомарно синхронизирует учётные данные `"gemini"` в `auth.json` (`{"type": "api_key", "key": apiKey}`).
- Благодаря этому Prime Agent при выполнении веб-поиска выполняет нативный Google Grounding через OAuth-аккаунты EasyCLIProxyAPI с реальными ссылками на первоисточники и цитатами `[1]`, `[2]`, без отката на DuckDuckGo.

---

## 4. Конфигурационные файлы

Все файлы рантайма размещаются в `$HOME/.prime/agent/`:

| Файл | Описание |
|---|---|
| `cliproxyapi.json` | Настройки подключения к прокси (URL, порт, токен). |
| `models.json` | Автоматически обновляемый реестр моделей провайдера. |
| `settings.json` | Настройки агента, текущая выбранная модель и провайдер. |
| `auth.json` | Токен авторизации провайдера для Prime Agent. |

---

## 5. Управление и обслуживание

### 5.1. Пересборка компонента в NixOS
При изменении исходного кода в `/etc/nixos/`:
```bash
sudo nixos-rebuild switch --flake /etc/nixos#nixos
```

### 5.2. Применение изменений к запущенному Prime Agent
Поскольку Prime Agent запускает фоновые демоны и воркеры, они удерживают старую версию бинарника в памяти. Для перезапуска выполните:
```bash
prime-agent shutdown
```
При следующем вызове `prime-agent` автоматически стартует обновлённый демон.

### 5.3. Ручная проверка работы
Проверка неинтерактивного вызова:
```bash
prime-agent -p 'Привет'
```
Проверка текущей модели в настройках:
```bash
python3 -c 'import json; s=json.load(open("/home/nixos/.prime/agent/settings.json")); print(s["defaultModel"])'
```