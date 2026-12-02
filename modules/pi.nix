{ config, pkgs, lib, inputs ? null, ... }:
let
  cfg = config.portable;
  useOptchatInput = inputs != null && inputs ? pi-optchat-latest-json;

  cliproxyProviderData = builtins.fromJSON (builtins.readFile ../cliproxyapi-provider.json);

  cliproxyProvider = pkgs.stdenvNoCC.mkDerivation {
    pname = "pi-cliproxyapi-provider";
    version = cliproxyProviderData.version;
    src = pkgs.fetchurl {
      url = cliproxyProviderData.dist.tarball;
      hash = cliproxyProviderData.dist.integrity;
    };
    nativeBuildInputs = [ pkgs.gnutar ];
    dontUnpack = true;
    dontBuild = true;
    installPhase = ''
      set -e
      destRoot="$out/lib/node_modules/@router-for-me/pi-cliproxyapi-provider"
      mkdir -p "$destRoot"
      tar -xzf "$src" --strip-components=1 -C "$destRoot"
    '';
    meta.platforms = lib.platforms.linux;
  };

  geminiApp = pkgs.callPackage ../pkgs/gemini-app2api.nix {};

  piOptchatData = if useOptchatInput
    then builtins.fromJSON (builtins.readFile inputs.pi-optchat-latest-json)
    else builtins.fromJSON (builtins.readFile ../pi-optchat.json);
  piOptchatTarball = if piOptchatData ? dist && piOptchatData.dist ? tarball then piOptchatData.dist.tarball else piOptchatData.tarball;
  piOptchatHash = if piOptchatData ? dist && piOptchatData.dist ? integrity then piOptchatData.dist.integrity else piOptchatData.hash;
  piOptchat = pkgs.stdenv.mkDerivation {
    pname = "pi-optchat";
    version = piOptchatData.version;
    src = pkgs.fetchurl {
      url = piOptchatTarball;
      hash = piOptchatHash;
    };
    nativeBuildInputs = [ pkgs.gnutar ] ++ lib.optional (cfg.piOptchat.patchFile != null) pkgs.patch;
    dontBuild = true;
    patches = lib.optional (cfg.piOptchat.patchFile != null) cfg.piOptchat.patchFile;
    installPhase = ''
      mkdir -p "$out/lib/node_modules/pi-optchat"
      cp -r . "$out/lib/node_modules/pi-optchat/"
    '';
    meta.platforms = lib.platforms.linux;
  };

  proxyTemplate = ../cliproxyapi-template.json;
  modelsSeed = ../prime-agent-models.json;
  # Local OpenAI-compatible load balancer (scripts/deepseek-balancer.mjs) that
  # spreads DeepSeek 4.1 Flash across several upstream providers.
  balancerBaseUrl = "http://127.0.0.1:${toString (config.portable.deepseekBalancer.port or 18990)}/v1";
  balancerProviderJq = ''
    .providers = ((.providers // {}) + { "deepseek-balancer": { api: "openai-completions", apiKey: "local-balancer", baseUrl: $base, models: [ { id: "deepseek-v4.1-flash", name: "DeepSeek 4.1 Flash (balanced)", input: ["text"], contextWindow: 1048576, reasoning: true } ] } })
  '';
  appendBriefExt = ../prime-agent-extensions/append-brief.ts;
  defaultTimeoutExt = ../prime-agent-extensions/default-timeout.ts;
  xonshToolExt = ../prime-agent-extensions/xonsh-tool.ts;
  bridgeToolsExt = ../prime-agent-extensions/bridge-tools.ts;
  autoContinueExt = ../prime-agent-extensions/auto-continue.ts;

  piCli = pkgs.writeShellScriptBin "pi" ''
    export PI_CODING_AGENT_DIR="''${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
    export HTTPS_PROXY="''${https_proxy:-''${HTTPS_PROXY:-http://127.0.0.1:10809}}"
    export HTTP_PROXY="''${http_proxy:-''${HTTP_PROXY:-$HTTPS_PROXY}}"
    export NO_PROXY="localhost,127.0.0.1,::1''${NO_PROXY:+,$NO_PROXY}''${no_proxy:+,$no_proxy}"
    export https_proxy="$HTTPS_PROXY"
    export http_proxy="$HTTP_PROXY"
    export no_proxy="$NO_PROXY"

    # Resolve EXA_API_KEY from ~/.prime/agent/auth.json if not already in environment
    if [ -z "''${EXA_API_KEY:-}" ] && [ -f "$HOME/.prime/agent/auth.json" ]; then
      EXA_API_KEY="$(${pkgs.jq}/bin/jq -r '.exa.key // empty' "$HOME/.prime/agent/auth.json" 2>/dev/null || true)"
      if [ -n "$EXA_API_KEY" ]; then
        export EXA_API_KEY
      fi
    fi

    # Ensure $PI_CODING_AGENT_DIR directory structure and extensions
    if [ ! -d "$PI_CODING_AGENT_DIR/extensions" ]; then
      mkdir -p "$PI_CODING_AGENT_DIR/extensions"
    fi

    # Link extensions if missing
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/pi-cliproxyapi-provider" ]; then
      ln -sfn "${cliproxyProvider}/lib/node_modules/@router-for-me/pi-cliproxyapi-provider" "$PI_CODING_AGENT_DIR/extensions/pi-cliproxyapi-provider"
    fi
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/pi-gemini-app" ]; then
      ln -sfn "${geminiApp}/lib/node_modules/pi-gemini-app" "$PI_CODING_AGENT_DIR/extensions/pi-gemini-app"
    fi
    ${if cfg.piOptchat.packageDir != null then ''
    if [ -d "${cfg.piOptchat.packageDir}" ]; then
      ln -sfn "${cfg.piOptchat.packageDir}" "$PI_CODING_AGENT_DIR/extensions/pi-optchat"
    else
      ln -sfn "${piOptchat}/lib/node_modules/pi-optchat" "$PI_CODING_AGENT_DIR/extensions/pi-optchat"
    fi
    '' else ''
      ln -sfn "${piOptchat}/lib/node_modules/pi-optchat" "$PI_CODING_AGENT_DIR/extensions/pi-optchat"
    ''}
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/append-brief.ts" ]; then
      ln -sfn "${appendBriefExt}" "$PI_CODING_AGENT_DIR/extensions/append-brief.ts"
    fi
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/default-timeout.ts" ]; then
      ln -sfn "${defaultTimeoutExt}" "$PI_CODING_AGENT_DIR/extensions/default-timeout.ts"
    fi
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/bridge-tools.ts" ]; then
      ln -sfn "${bridgeToolsExt}" "$PI_CODING_AGENT_DIR/extensions/bridge-tools.ts"
    fi
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/auto-continue.ts" ]; then
      ln -sfn "${autoContinueExt}" "$PI_CODING_AGENT_DIR/extensions/auto-continue.ts"
    fi

    # Seed cliproxyapi.json if missing
    if [ ! -e "$PI_CODING_AGENT_DIR/cliproxyapi.json" ]; then
      cp ${proxyTemplate} "$PI_CODING_AGENT_DIR/cliproxyapi.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/cliproxyapi.json"
    fi

    # Seed models.json if missing
    if [ ! -e "$PI_CODING_AGENT_DIR/models.json" ]; then
      cp ${modelsSeed} "$PI_CODING_AGENT_DIR/models.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/models.json"
    fi

    # Ensure the local DeepSeek load balancer provider is present
    tmp_models=$(mktemp)
    if ${pkgs.jq}/bin/jq --arg base "${balancerBaseUrl}" '${balancerProviderJq}' "$PI_CODING_AGENT_DIR/models.json" > "$tmp_models" 2>/dev/null; then
      mv "$tmp_models" "$PI_CODING_AGENT_DIR/models.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/models.json"
    else
      rm -f "$tmp_models"
    fi

    # Seed or update settings.json with xonsh shellPath
    if [ ! -e "$PI_CODING_AGENT_DIR/settings.json" ]; then
      ${pkgs.jq}/bin/jq -n \
        --arg shell "${pkgs.xonsh}/bin/xonsh" \
        '{ defaultProvider: "cliproxyapi", defaultModel: null, shellPath: $shell, defaultTools: ["-bash", "+xonsh", "+codemode"], codemode: { mode: "on" }, retry: { enabled: true, maxRetries: 1000, baseDelayMs: 2000, maxAgentDelayMs: 30000, provider: { timeoutMs: 3600000 } } }' > "$PI_CODING_AGENT_DIR/settings.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/settings.json"
    else
      tmp_settings=$(mktemp)
      if ${pkgs.jq}/bin/jq --arg shell "${pkgs.xonsh}/bin/xonsh" '.shellPath = $shell | .defaultTools = (if (.defaultTools // []) | index("+codemode") then .defaultTools else ((.defaultTools // ["-bash", "+xonsh"]) + ["+codemode"]) end) | .codemode.mode = "on" | .retry = ((.retry // {}) + { enabled: true, maxRetries: 1000, baseDelayMs: 2000, maxAgentDelayMs: 30000 }) | .retry.provider = ((.retry.provider // {}) + { timeoutMs: 3600000 })' "$PI_CODING_AGENT_DIR/settings.json" > "$tmp_settings" 2>/dev/null; then
        mv "$tmp_settings" "$PI_CODING_AGENT_DIR/settings.json"
        chmod 0600 "$PI_CODING_AGENT_DIR/settings.json"
      else
        rm -f "$tmp_settings"
      fi
    fi

    # Seed or update mcp.json with official Exa MCP server
    exa_key_cmd="!KEY=\$(${pkgs.jq}/bin/jq -r '.exa.key // empty' \"\$HOME/.prime/agent/auth.json\" 2>/dev/null); echo -n \"\''${KEY:-\$EXA_API_KEY}\""
    if [ ! -e "$PI_CODING_AGENT_DIR/mcp.json" ]; then
      ${pkgs.jq}/bin/jq -n --arg cmd "$exa_key_cmd" \
        '{ mcpServers: { exa: { url: "https://mcp.exa.ai/mcp", headers: { "x-api-key": $cmd }, exposure: "direct" } } }' > "$PI_CODING_AGENT_DIR/mcp.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/mcp.json"
    else
      tmp_mcp=$(mktemp)
      if ${pkgs.jq}/bin/jq --arg cmd "$exa_key_cmd" '.mcpServers.exa = {"url":"https://mcp.exa.ai/mcp","headers":{"x-api-key":$cmd},"exposure":"direct"}' "$PI_CODING_AGENT_DIR/mcp.json" > "$tmp_mcp" 2>/dev/null; then
        mv "$tmp_mcp" "$PI_CODING_AGENT_DIR/mcp.json"
        chmod 0600 "$PI_CODING_AGENT_DIR/mcp.json"
      else
        rm -f "$tmp_mcp"
      fi
    fi

    # WSL resource slice management
    if [ "${config.portable.platform}" = "wsl" ] && [ -z "''${NIX_BUILD_TOP:-}" ]; then
      case "''${1:-}" in
        --help|-h|--version|-V|-v|help|version|stop|shutdown|status|doctor) ;;
        *)
          if [ -x /sbin/wslinfo ] && [ "$(/sbin/wslinfo --networking-mode)" = "none" ]; then
            echo "Pi: WSL has no network (networkingMode=None). Restore WSL networking before starting a task." >&2
            exit 69
          fi
          ;;
      esac
      if [ "''${PI_IN_RESOURCE_SCOPE:-}" != "1" ]; then
        uid=$(${pkgs.coreutils}/bin/id -u)
        export XDG_RUNTIME_DIR="''${XDG_RUNTIME_DIR:-/run/user/$uid}"
        export DBUS_SESSION_BUS_ADDRESS="''${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
        if [ -S "$XDG_RUNTIME_DIR/bus" ]; then
          export PI_IN_RESOURCE_SCOPE=1
          exec ${pkgs.systemd}/bin/systemd-run --user --scope --quiet --collect             --same-dir --expand-environment=no --slice=prime-workloads.slice             --property=OOMPolicy=continue -- "$0" "$@"
        fi
      fi
    fi

    exec "${pkgs.pi-coding-agent}/bin/pi" "$@"
  '';
in {
  environment.systemPackages = [
    piCli
    pkgs.pi-coding-agent
    piOptchat
    cliproxyProvider
    geminiApp
    pkgs.ripgrep
    pkgs.fd
    pkgs.jq
    pkgs.xonsh
  ];

  system.activationScripts.piInitialSettings = {
    deps = [ "users" ];
    text = ''
      home=${lib.escapeShellArg config.users.users.${cfg.user}.home}
      agent_dir="$home/.pi/agent"

      ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users         "$agent_dir" "$agent_dir/extensions"

      if [ ! -e "$agent_dir/cliproxyapi.json" ]; then
        ${pkgs.coreutils}/bin/install -m 0600 -o ${lib.escapeShellArg cfg.user} -g users           ${proxyTemplate} "$agent_dir/cliproxyapi.json"
      fi

      if [ ! -e "$agent_dir/models.json" ]; then
        ${pkgs.coreutils}/bin/install -m 0600 -o ${lib.escapeShellArg cfg.user} -g users           ${modelsSeed} "$agent_dir/models.json"
      fi

      # Ensure the local DeepSeek load balancer provider is present
      tmp_models=$(mktemp)
      if ${pkgs.jq}/bin/jq --arg base "${balancerBaseUrl}" '${balancerProviderJq}' "$agent_dir/models.json" > "$tmp_models" 2>/dev/null; then
        mv "$tmp_models" "$agent_dir/models.json"
        ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$agent_dir/models.json"
        ${pkgs.coreutils}/bin/chmod 0600 "$agent_dir/models.json"
      else
        rm -f "$tmp_models"
      fi

      if [ ! -e "$agent_dir/settings.json" ]; then
        ${pkgs.jq}/bin/jq -n \
          --arg shell "${pkgs.xonsh}/bin/xonsh" \
          '{ defaultProvider: "cliproxyapi", defaultModel: null, shellPath: $shell, defaultTools: ["-bash", "+xonsh", "+codemode"], codemode: { mode: "on" }, retry: { enabled: true, maxRetries: 1000, baseDelayMs: 2000, maxAgentDelayMs: 30000, provider: { timeoutMs: 3600000 } } }' > "$agent_dir/settings.json"
        ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$agent_dir/settings.json"
        ${pkgs.coreutils}/bin/chmod 0600 "$agent_dir/settings.json"
      else
        tmp_settings=$(mktemp)
        if ${pkgs.jq}/bin/jq --arg shell "${pkgs.xonsh}/bin/xonsh" '.shellPath = $shell | .defaultTools = (if (.defaultTools // []) | index("+codemode") then .defaultTools else ((.defaultTools // ["-bash", "+xonsh"]) + ["+codemode"]) end) | .codemode.mode = "on" | .retry = ((.retry // {}) + { enabled: true, maxRetries: 1000, baseDelayMs: 2000, maxAgentDelayMs: 30000 }) | .retry.provider = ((.retry.provider // {}) + { timeoutMs: 3600000 })' "$agent_dir/settings.json" > "$tmp_settings" 2>/dev/null; then
          mv "$tmp_settings" "$agent_dir/settings.json"
          ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$agent_dir/settings.json"
          ${pkgs.coreutils}/bin/chmod 0600 "$agent_dir/settings.json"
        else
          rm -f "$tmp_settings"
        fi
      fi

      ${pkgs.coreutils}/bin/ln -sfn "${cliproxyProvider}/lib/node_modules/@router-for-me/pi-cliproxyapi-provider" "$agent_dir/extensions/pi-cliproxyapi-provider"
      ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$agent_dir/extensions/pi-cliproxyapi-provider"

      ${pkgs.coreutils}/bin/ln -sfn "${geminiApp}/lib/node_modules/pi-gemini-app" "$agent_dir/extensions/pi-gemini-app"
      ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$agent_dir/extensions/pi-gemini-app"

      ${if cfg.piOptchat.packageDir != null then ''
      if [ -d "${cfg.piOptchat.packageDir}" ]; then
        ${pkgs.coreutils}/bin/ln -sfn "${cfg.piOptchat.packageDir}" "$agent_dir/extensions/pi-optchat"
      else
        ${pkgs.coreutils}/bin/ln -sfn "${piOptchat}/lib/node_modules/pi-optchat" "$agent_dir/extensions/pi-optchat"
      fi
      '' else ''
        ${pkgs.coreutils}/bin/ln -sfn "${piOptchat}/lib/node_modules/pi-optchat" "$agent_dir/extensions/pi-optchat"
      ''}
      ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$agent_dir/extensions/pi-optchat"

      ${pkgs.coreutils}/bin/ln -sfn "${appendBriefExt}" "$agent_dir/extensions/append-brief.ts"
      ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$agent_dir/extensions/append-brief.ts"

      ${pkgs.coreutils}/bin/ln -sfn "${defaultTimeoutExt}" "$agent_dir/extensions/default-timeout.ts"
      ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$agent_dir/extensions/default-timeout.ts"

      ${pkgs.coreutils}/bin/ln -sfn "${xonshToolExt}" "$agent_dir/extensions/xonsh-tool.ts"
      ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$agent_dir/extensions/xonsh-tool.ts"

      ${pkgs.coreutils}/bin/ln -sfn "${bridgeToolsExt}" "$agent_dir/extensions/bridge-tools.ts"
      ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$agent_dir/extensions/bridge-tools.ts"

      ${pkgs.coreutils}/bin/ln -sfn "${autoContinueExt}" "$agent_dir/extensions/auto-continue.ts"
      ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$agent_dir/extensions/auto-continue.ts"

      # Configure Exa MCP server in mcp.json
      exa_key_cmd="!KEY=\$(${pkgs.jq}/bin/jq -r '.exa.key // empty' \"\$HOME/.prime/agent/auth.json\" 2>/dev/null); echo -n \"\''${KEY:-\$EXA_API_KEY}\""
      if [ ! -e "$agent_dir/mcp.json" ]; then
        ${pkgs.jq}/bin/jq -n --arg cmd "$exa_key_cmd" \
          '{ mcpServers: { exa: { url: "https://mcp.exa.ai/mcp", headers: { "x-api-key": $cmd }, exposure: "direct" } } }' > "$agent_dir/mcp.json"
        ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$agent_dir/mcp.json"
        ${pkgs.coreutils}/bin/chmod 0600 "$agent_dir/mcp.json"
      else
        tmp_mcp=$(mktemp)
        if ${pkgs.jq}/bin/jq --arg cmd "$exa_key_cmd" '.mcpServers.exa = {"url":"https://mcp.exa.ai/mcp","headers":{"x-api-key":$cmd},"exposure":"direct"}' "$agent_dir/mcp.json" > "$tmp_mcp" 2>/dev/null; then
          mv "$tmp_mcp" "$agent_dir/mcp.json"
          ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$agent_dir/mcp.json"
          ${pkgs.coreutils}/bin/chmod 0600 "$agent_dir/mcp.json"
        else
          rm -f "$tmp_mcp"
        fi
      fi

      # Pre-seed OptChat default profile with cliproxyapi settings
      optchat_dir="$home/.optchat"
      optchat_default_dir="$optchat_dir/profiles/default"
      ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users         "$optchat_dir" "$optchat_dir/profiles" "$optchat_default_dir"

      if [ ! -e "$optchat_default_dir/config.json" ]; then
        ${pkgs.coreutils}/bin/cat << 'EOF' > "$optchat_default_dir/config.json"
{
  "compactor": {
    "provider": "cliproxyapi",
    "model": "gemini-3.5-flash-lite",
    "thinking": "low"
  },
  "subagent": {
    "provider": "cliproxyapi",
    "model": "claude-sonnet-4-6",
    "thinking": "high"
  },
  "main": {
    "provider": "cliproxyapi",
    "model": "gemini-3.5-flash-lite",
    "thinking": "low"
  }
}
EOF
        ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$optchat_default_dir/config.json"
        ${pkgs.coreutils}/bin/chmod 0600 "$optchat_default_dir/config.json"
      fi

      if [ ! -e "$optchat_default_dir/AGENTS.md" ]; then
        ${pkgs.coreutils}/bin/cat << 'EOF' > "$optchat_default_dir/AGENTS.md"
# Default Profile

## System Environment (WSL)
- Среда выполнения — NixOS внутри WSL2 на Windows. Учитывай изоляцию сессий Windows (фоновые процессы запускаются в session 0, интерактивный рабочий стол — session 1).

## System Configuration (NixOS-first)
- Предпочтение пользователя — декларативный подход: системные настройки, пакеты, службы, расширения и окружение реализуй через системный конфиг NixOS (`/etc/nixos/`), избегая ручных локальных правок.

## Tool Creation & Self-Evolution
- Для сложных, рутинных или многошаговых задач создавай собственные CLI-скрипты и утилиты (Python, xonsh, bash) в проекте (`scripts/`) или `~/.local/bin/`, вместо громоздких цепочек ручных команд.
- Проверенные и переиспользуемые инструменты сохраняй и фиксируй в `AGENTS.md`, превращая их в постоянный рабочий инструментарий:
  - `pi-programbench` (`~/.local/bin/pi-programbench` -> `~/workspaces/programbench-pi/scripts/run_programbench_pi.py`): агентный запуск бенчмарка ProgramBench для `pi` с полноценными инструментами (`read`, `edit`, `write`, `bash` через изолированный контейнер cleanroom без сети), формированием `submission.tar.gz`, траектории и запуском `programbench eval`.

## Upstream Patching & Portability
- При разработке патчей, форков и расширений (например, pi-web) высший приоритет — максимальная переносимость между версиями апстрима:
  - Минимизируй редактирование чужого кода: выноси функционал в изолированные модули, адаптеры и внешние CSS-правила.
  - Избегай интрузивных правок чужих JSX/TSX-шаблонов, если задачу можно решить через локальные стили, селекторы или обёртки.

## Knowledge Base Self-Evolution (AGENTS.md)
- Самостоятельно дополняй и актуализируй глобальный `AGENTS.md` (`~/.optchat/profiles/default/AGENTS.md`) долговременными правилами: устойчивыми предпочтениями пользователя, архитектурными соглашениями, проверенными процессами и уроками из ошибок.
- Поддерживай базу знаний лаконичной и чистой: формулируй правила емко, не дублируй общеизвестное из претрейна, своевременно удаляй устаревшие или противоречивые пункты, обеспечивая непрерывную самоэволюцию для будущих сессий и субагентов.

## Up-to-Date Knowledge & Fact Verification
- Никогда не ограничивайся только обучением и встроенной памятью модели (особенно относительно актуальных моделей ИИ, версий ПО, библиотек и современных стандартов).
- При вопросах об актуальном контексте, новинках и современных версиях активно используй инструменты внешнего поиска (Exa MCP) и верифицируй факты перед выводами.

## Bug Fixing & Verification Cycle
- Для логических, асинхронных и системных багов (состояния, гонки, IPC, очереди, протоколы) строго следуй E2E-циклу: **Воспроизведение -> Исправление -> Тестирование**. Не начинай исправление без подтверждённого воспроизведения.
- Для очевидных визуальных/UI-дефектов (CSS-курсоры, disabled-состояния кнопок, стили) отдельное воспроизведение избыточно — переходи сразу к правке и валидации.
- Все тестовые сценарии, воспроизведение и верификацию переводи строго на `fauxProvider` (из `@earendil-works/pi-ai`) с моками ответов и вызовов инструментов (`setResponses`, `fauxToolCall`, `fauxAssistantMessage`). Запрещено использовать реальные модели и внешние API (CLIProxyAPI и др.) в тестах, чтобы полностью исключить расход квот пользователя и сетевые задержки.

## Visualization & Diagrams
- Для схем, диаграмм, процессов и визуализации архитектуры/взаимодействий используй Mermaid (`mermaid`).
EOF
        ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$optchat_default_dir/AGENTS.md"
        ${pkgs.coreutils}/bin/chmod 0644 "$optchat_default_dir/AGENTS.md"
      fi

      if [ ! -e "$optchat_dir/last-profile" ]; then
        echo -n "default" > "$optchat_dir/last-profile"
        ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$optchat_dir/last-profile"
        ${pkgs.coreutils}/bin/chmod 0600 "$optchat_dir/last-profile"
      fi
    '';
  };
}
