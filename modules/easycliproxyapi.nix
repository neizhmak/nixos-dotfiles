{ config, options, pkgs, lib, ... }:
let
  cfg = config.portable;
  ecfg = cfg.easycliproxyapi;
  relayDomainsCsv = lib.concatStringsSep "," (cfg.antigravityRelay.domains or []);
  geminiGatewayPort = if cfg ? geminiGateway then cfg.geminiGateway.port else 18989;
  antigravityCli = pkgs.callPackage ../pkgs/antigravity-cli.nix {};
  ecpaPkg = pkgs.callPackage ../pkgs/easycliproxyapi-web {};
  piCliproxyProvider = pkgs.callPackage ../pkgs/pi-cliproxyapi-provider {};
  corePkg = ecpaPkg.passthru.core;
  ecpaPython = pkgs.python3.withPackages (p: [ p.pyyaml p.tomli-w ]);

  tomlFormat = pkgs.formats.toml {};
  yamlFormat = pkgs.formats.yaml {};

  proxyScript = ../scripts/easycliproxyapi-proxy.mjs;
  supervisorScript = ../scripts/zero-downtime-proxy-supervisor.mjs;
  rolloverScript = ../scripts/easycliproxyapi-rollover.py;
  reconcileScript = ../scripts/easycliproxyapi-reconcile-config.py;
  autoPoolScript = ../scripts/easycliproxyapi-auto-pool.py;

  pluginSpecs = map (p:
    let
      id = lib.removePrefix "cpa-plugin-" (p.pname or p.name);
      enabled = ecfg.pluginEnabled.${id} or true;
    in {
      inherit id enabled;
      version = p.version;
      releaseTag = "v${p.version}";
    }
  ) ecpaPkg.passthru.plugins;

  defaultWebuiSettings = {
    locale = "en";
    port = ecfg.backendCorePort;
    allow-lan = false;
    host = "127.0.0.1";
    run-on-startup = true;
    start-core-on-launch = true;
    silent-start = true;
    close-behavior = "minimize-to-tray";
    default-terminal = "auto";
    auth-dir = "../oauth";
    debug = false;
    commercial-mode = false;
    logging-to-file = false;
    logs-max-total-size-mb = 0;
    error-logs-max-files = 10;
    usage-statistics-enabled = true;
    redis-usage-queue-retention-seconds = 60;
    request-log = false;
    plugins-enabled = true;
    routing-strategy = "round-robin";
    proxy-url = "";
    download-source = "github";
    prefer-gitcode-downloads = false;
    routing-session-affinity = true;
    routing-session-affinity-ttl = "";
    disable-cooling = false;
    request-retry = 3;
    max-retry-credentials = 0;
    max-retry-interval = 0;
    streaming-bootstrap-retries = 0;
    proxy-override = true;
    auth-dir-user-selected = false;
    transient-error-cooldown-seconds = 0;
    update-channel = "stable";
    auto-update = {
      enabled = false;
      update-app = false;
      update-core = false;
    };
    webui = {
      host = "127.0.0.1";
      port = ecfg.backendCorePort;
    };
  };

  defaultCoreSettings = {
    config-version = 8;
    models = {
      catalog = "";
      codex-catalog = "";
      devin-catalog = "";
    };
    server = {
      host = "127.0.0.1";
      port = ecfg.backendCorePort;
      trusted-proxies = [];
      tls = {
        enable = false;
        cert = "";
        key = "";
      };
      discovery = {
        enabled = false;
        service-type = "_ai-gateway._tcp";
        subtypes = [
          "_chat-completions"
          "_responses"
          "_messages"
          "_generate-content"
          "_interactions"
        ];
      };
      commercial-mode = false;
    };
    routing = {
      strategy = "round-robin";
      session-affinity = true;
      session-affinity-ttl = "";
      session-affinity-subagents = false;
      force-model-prefix = false;
      cooldown = {
        disable-cooling = false;
        save-cooldown-status = false;
        transient-error-cooldown-seconds = 0;
      };
      retry = {
        request-retry = 3;
        max-retry-credentials = 0;
        max-retry-interval = 0;
      };
    };
    client = {
      codex = {
        enable-apply-patch = false;
        optimize-multi-agent-v2 = false;
      };
    };
    plugins = {
      enabled = true;
      dir = "plugins";
      store-sources = [
        "https://raw.githubusercontent.com/stark-shadow/ecpa-plugins-store/main/registry.json"
      ];
    };
    quota-exceeded = {
      switch-project = true;
      switch-preview-model = true;
    };
    requests = {
      proxy-url = "";
      passthrough-headers = false;
      streaming = {
        bootstrap-retries = 0;
      };
      nonstream-keepalive-interval = 0;
    };
    multimedia = {
      disable-image-generation = false;
      video-result-auth-cache-ttl = "3h";
    };
    observability = {
      logs = {
        request-log = false;
        debug = false;
        logging-to-file = false;
        logs-max-total-size-mb = 0;
        error-logs-max-files = 10;
      };
      pprof = {
        enable = false;
        addr = "127.0.0.1:8316";
      };
      usage = {
        usage-statistics-enabled = true;
        redis-usage-queue-retention-seconds = 60;
      };
    };
    upstream = {
      claude = {
        disable-cloaking-model-list = false;
        model-level-cooling = false;
        disable-claude-cloak-mode = false;
      };
      xai = {
        inject-x-search = false;
      };
      codex = {
        disable-codex-cloaking = false;
        stream-bootstrap-buffering = false;
        stream-bootstrap-timeout = "0";
        orphan-delegation-compatibility = false;
        model-level-cooling = false;
        response-steering = false;
      };
    };
    credentials = {
      concurrency = {
        cpa-heartbeat-timeout = "3s";
        cpa-cancel-bound = "5s";
        reclaim-grace = "5s";
        cleanup-interval = "5s";
        release-flush-interval = "250ms";
        release-max-backoff = "2s";
        busy-retry-min = "250ms";
        busy-retry-max = "1s";
        max-limit = 1000000;
      };
      in-flight = {
        snapshot-interval = "2s";
        stale-after = "10s";
        max-part-bytes = 262144;
        max-part-count = 64;
        max-revision-bytes = 16777216;
        max-aggregate-groups = 100000;
        max-details = 10000;
        max-string-bytes = 256;
        staging-retention = "1m";
      };
    };
    management = {
      allow-remote = true;
      disable-control-panel = false;
      panel-github-repository = "https://github.com/router-for-me/Cli-Proxy-API-Management-Center";
    };
    oauth = {
      auth-dir = "../oauth";
      providers = {
        antigravity = {
          antigravity-credits = true;
        };
        aistudio = {
          ws-auth = true;
        };
        codex = {
          live-media-relay = {
            enabled = false;
            max-sessions = 32;
            disable-private-remote-ips = false;
            public-ip = "";
            udp-port-min = 0;
            udp-port-max = 0;
          };
        };
      };
      model-alias = ecfg.oauthModelAliases;
      settings = ecfg.oauthModelSettings;
    };
  };

  effectiveWebuiSettings = lib.recursiveUpdate defaultWebuiSettings ecfg.webuiSettings;
  effectiveCoreSettings = lib.recursiveUpdate defaultCoreSettings ecfg.coreSettings;

  declarativeTomlFile = tomlFormat.generate "easycliproxyapi-config.toml" effectiveWebuiSettings;
  declarativeYamlFile = yamlFormat.generate "cpa-core-config.yaml" effectiveCoreSettings;
  pluginsJsonFile = pkgs.writeText "easycliproxyapi-plugins.json" (builtins.toJSON pluginSpecs);
  providerOverridesJsonFile = pkgs.writeText "easycliproxyapi-provider-overrides.json" (builtins.toJSON ecfg.openaiProviderOverrides);
  autoPoolConfigJsonFile = pkgs.writeText "easycliproxyapi-auto-pool.json" (builtins.toJSON ecfg.autoPool);
  geminiApiConfigJsonFile = pkgs.writeText "easycliproxyapi-gemini-api.json" (builtins.toJSON ecfg.geminiApi);
  piStackPort = if options.services ? pi-stack then config.services.pi-stack.port else 30141;
  piStackHost = if options.services ? pi-stack then config.services.pi-stack.hostname else "127.0.0.1";
  piStackRefreshCacheFiles = if options.services ? pi-stack then config.services.pi-stack.refreshCacheFiles else [ "cliproxyapi-models.json" ];

  proxySpecJson = builtins.toJSON {
    nodeBin = "${pkgs.nodejs_22}/bin/node";
    script = "${proxyScript}";
    env = {
      ECPA_PROXY_HOST = "127.0.0.1";
      ECPA_PROXY_CORE_PORT = toString ecfg.corePort;
      ECPA_BACKEND_CORE_PORT = toString ecfg.backendCorePort;
      ECPA_PROXY_WEB_PORT = toString ecfg.webPort;
      ECPA_BACKEND_WEB_PORT = toString ecfg.backendWebPort;
      ECPA_PROXY_CONTROL_PORT = toString ecfg.controlPort;
      ECPA_PROXY_COOLDOWN_WAIT_ENABLED = if ecfg.cooldownWait.enable then "1" else "0";
      ECPA_PROXY_COOLDOWN_WAIT_MAX_MS = toString (ecfg.cooldownWait.maxWaitSeconds * 1000);
      ECPA_PROXY_COOLDOWN_WAIT_MIN_SLEEP_MS = toString (ecfg.cooldownWait.minSleepSeconds * 1000);
      ECPA_PROXY_COOLDOWN_WAIT_MAX_SLEEP_MS = toString (ecfg.cooldownWait.maxSleepSeconds * 1000);
      ECPA_PROXY_COOLDOWN_WAIT_KEEPALIVE_MS = toString (ecfg.cooldownWait.keepaliveSeconds * 1000);
      ECPA_PROXY_UPSTREAM_STREAM_502_RETRIES = toString ecfg.cooldownWait.upstreamStream502Retries;
    };
  };

  ecpaPassword = pkgs.writeShellScriptBin "easycliproxyapi-password" ''
    set -eu
    pass_file=${lib.escapeShellArg ecfg.passwordFile}
    if [ "''${1:-}" = "--set" ]; then
      if [ -n "''${2:-}" ]; then
        new_pass="$2"
      else
        read -r -s -p "New EasyCLIProxyAPI WebUI password: " new_pass
        echo
      fi
      if [ -z "$new_pass" ]; then
        echo "Password cannot be empty" >&2
        exit 1
      fi
      mkdir -p "$(dirname "$pass_file")"
      chmod 0700 "$(dirname "$pass_file")"
      printf '%s' "$new_pass" > "$pass_file"
      chmod 0600 "$pass_file"
      echo "Password updated in $pass_file."
      # Reset password hash marker and perform zero-downtime rollover if active
      rm -f ${lib.escapeShellArg ecfg.dataDir}/.password-applied-hash ${lib.escapeShellArg ecfg.dataDir}/.running-unit-id 2>/dev/null || true
      if systemctl is-active --quiet easycliproxyapi.service 2>/dev/null; then
        sudo systemctl start easycliproxyapi-rollover.service
      fi
    else
      if [ -f "$pass_file" ]; then
        cat "$pass_file"
        echo
      else
        echo "Password file not found at $pass_file" >&2
        exit 1
      fi
    fi
  '';

  ecpaStart = pkgs.writeShellScript "easycliproxyapi-web-start" ''
    set -euo pipefail
    data_dir=${lib.escapeShellArg ecfg.dataDir}
    pass_file=${lib.escapeShellArg ecfg.passwordFile}
    pkg_share="${ecpaPkg}/share/easycliproxyapi-web"
    core_version="${corePkg.version}"
    backend_web_port="${toString ecfg.backendWebPort}"

    mkdir -p "$data_dir" "$data_dir/cpa-core/plugins/linux/amd64"
    chmod 0700 "$data_dir"

    # Keep bundled CLIProxyAPI core archive, binary, and metadata synchronized with Nix store.
    for tar_src in "$pkg_share/cpa-core"/CLIProxyAPI_*_linux_amd64.tar.gz; do
      [ -e "$tar_src" ] || continue
      base_tar="$(basename "$tar_src")"
      for old_tar in "$data_dir/cpa-core"/CLIProxyAPI_*_linux_amd64.tar.gz; do
        [ -e "$old_tar" ] || continue
        if [ "$(basename "$old_tar")" != "$base_tar" ]; then
          rm -f "$old_tar"
        fi
      done
      if [ ! -f "$data_dir/cpa-core/$base_tar" ] || ! cmp -s "$tar_src" "$data_dir/cpa-core/$base_tar"; then
        cp -f "$tar_src" "$data_dir/cpa-core/$base_tar"
        chmod 0644 "$data_dir/cpa-core/$base_tar"
        core_tmp=$(mktemp -d "$data_dir/cpa-core/.unpack.XXXXXX")
        ${pkgs.gnutar}/bin/tar -xzf "$data_dir/cpa-core/$base_tar" -C "$core_tmp"
        if [ -f "$core_tmp/cli-proxy-api" ]; then
          chmod 0755 "$core_tmp/cli-proxy-api"
          mv -f "$core_tmp/cli-proxy-api" "$data_dir/cpa-core/cli-proxy-api"
        fi
        rm -rf "$core_tmp"
        printf 'v%s' "$core_version" > "$data_dir/cpa-core/cpa-gui-bundled-core-handled.txt"
        printf '{"version":"v%s","assetName":"%s","installedAtUnix":%s}\n' \
          "$core_version" "$base_tar" "$(date +%s)" > "$data_dir/cpa-core/cpa-gui-meta.json"
      fi
    done

    # Keep native Linux plugin .so binaries strictly synchronized with Nix store
    # (removes both stale versions and deleted plugins).
    for existing_so in "$data_dir/cpa-core/plugins/linux/amd64"/*.so; do
      [ -e "$existing_so" ] || continue
      if [ ! -e "$pkg_share/plugins/linux/amd64/$(basename "$existing_so")" ]; then
        rm -f "$existing_so"
      fi
    done
    for so_src in "$pkg_share/plugins/linux/amd64"/*.so; do
      [ -e "$so_src" ] || continue
      base_so="$(basename "$so_src")"
      prefix="''${base_so%%-v[0-9]*}"
      if [ -n "$prefix" ] && [ "$prefix" != "$base_so" ]; then
        for old_so in "$data_dir/cpa-core/plugins/linux/amd64/$prefix"-v*.so; do
          [ -e "$old_so" ] || continue
          if [ "$(basename "$old_so")" != "$base_so" ]; then
            rm -f "$old_so"
          fi
        done
      fi
      so_dst="$data_dir/cpa-core/plugins/linux/amd64/$base_so"
      if [ ! -f "$so_dst" ] || ! cmp -s "$so_src" "$so_dst"; then
        cp -f "$so_src" "$so_dst"
        chmod 0755 "$so_dst"
      fi
    done

    # Reconcile declarative config.toml & cpa-core/config.yaml via real TOML/YAML parsers
    # and validate config.yaml with `cli-proxy-api -check-config` before atomic replacement.
    "${ecpaPython}/bin/python3" "${reconcileScript}" \
      --data-dir "$data_dir" \
      --declarative-toml "${declarativeTomlFile}" \
      --declarative-yaml "${declarativeYamlFile}" \
      --plugins-json "${pluginsJsonFile}" \
      --provider-overrides-json "${providerOverridesJsonFile}" \
      --auto-pool-config "${autoPoolConfigJsonFile}" \
      --gemini-api-config "${geminiApiConfigJsonFile}" \
      --cli-proxy-api "$data_dir/cpa-core/cli-proxy-api"

    # Ensure WebUI password exists and apply --password only when needed so active sessions survive restarts.
    if [ ! -s "$pass_file" ]; then
      mkdir -p "$(dirname "$pass_file")"
      chmod 0700 "$(dirname "$pass_file")"
      ${pkgs.coreutils}/bin/tr -dc 'a-zA-Z0-9' < /dev/urandom | ${pkgs.coreutils}/bin/head -c 20 > "$pass_file"
      chmod 0600 "$pass_file"
    fi

    pass_val="$(tr -d '\r\n' < "$pass_file")"
    pass_hash="$(printf '%s' "$pass_val" | ${pkgs.coreutils}/bin/sha256sum | awk '{print $1}')"
    marker_file="$data_dir/.password-applied-hash"
    applied_hash="$(cat "$marker_file" 2>/dev/null || true)"

    extra_args=()
    if [ ! -f "$data_dir/config.toml" ] || ! grep -q '^password-hash\s*=' "$data_dir/config.toml" 2>/dev/null || [ "$pass_hash" != "$applied_hash" ]; then
      extra_args+=(--password "$pass_val")
      printf '%s' "$pass_hash" > "$marker_file"
      chmod 0600 "$marker_file"
    fi

    if [ -f /etc/easycliproxyapi/desired-unit-id ]; then
      cp -f /etc/easycliproxyapi/desired-unit-id "$data_dir/.running-unit-id"
      chmod 0600 "$data_dir/.running-unit-id"
    fi

    exec "${ecpaPkg}/bin/easycliproxyapi-web" \
      --host 127.0.0.1 \
      --port "$backend_web_port" \
      --data-dir "$data_dir" \
      --trust-proxy \
      "''${extra_args[@]}"
  '';

  desiredUnitId = "${ecpaPkg}
${antigravityCli}
${ecpaStart}
";
in
{
  options.portable.easycliproxyapi = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Enable EasyCLIProxyAPI Headless WebUI and bundled CLIProxyAPI core in Linux.";
    };
    corePort = lib.mkOption {
      type = lib.types.port;
      default = 8317;
      description = "Public loopback port exposed via zero-downtime proxy for CLIProxyAPI inference.";
    };
    backendCorePort = lib.mkOption {
      type = lib.types.port;
      default = 18317;
      description = "Internal loopback port bound by the managed cli-proxy-api backend.";
    };
    webPort = lib.mkOption {
      type = lib.types.port;
      default = 9317;
      description = "Public loopback port exposed via zero-downtime proxy for EasyCLIProxyAPI Headless WebUI.";
    };
    backendWebPort = lib.mkOption {
      type = lib.types.port;
      default = 19317;
      description = "Internal loopback port bound by the managed EasyCLIProxyAPI-web backend.";
    };
    controlPort = lib.mkOption {
      type = lib.types.port;
      default = 19318;
      description = "Internal loopback control port for zero-downtime proxy rollover orchestration.";
    };
    dataDir = lib.mkOption {
      type = lib.types.str;
      default = "/var/lib/easycliproxyapi";
      description = "Persistent state directory for EasyCLIProxyAPI OAuth credentials, secrets, plugins and usage DB.";
    };
    passwordFile = lib.mkOption {
      type = lib.types.str;
      default = "/home/${cfg.user}/.config/easycliproxyapi/web-password";
      description = "Path to plaintext password file used to initialize or reset EasyCLIProxyAPI WebUI login.";
    };
    pluginEnabled = lib.mkOption {
      type = lib.types.attrsOf lib.types.bool;
      default = {
        aistudio2api = true;
      };
      description = "Declarative enable/disable flags for bundled native CLIProxyAPI plugins.";
    };
    oauthModelAliases = lib.mkOption {
      type = yamlFormat.type;
      default = {
        aistudio2api = [
          {
            name = "gemini-4-hydrogen";
            alias = "gemini-hydrogen-pool";
            fork = true;
            force-mapping = true;
          }
          {
            name = "gemini-helium";
            alias = "gemini-helium-pool";
            fork = true;
            force-mapping = true;
          }
        ];
        antigravity = [
          {
            name = "gemini-4-hydrogen";
            alias = "gemini-hydrogen-pool";
            display-name = "Gemini Hydrogen";
            fork = true;
            force-mapping = true;
          }
          {
            name = "gemini-helium";
            alias = "gemini-helium-pool";
            display-name = "Gemini Helium";
            fork = true;
            force-mapping = true;
          }
        ];
      };
      description = "Declarative oauth.model-alias entries merged into cpa-core/config.yaml.";
    };
    oauthModelSettings = lib.mkOption {
      type = yamlFormat.type;
      default = {
        aistudio2api = [
          {
            name = "gemini-4-hydrogen";
            alias = "gemini-hydrogen-pool";
            max-context-length = 1048576;
          }
          {
            name = "gemini-helium";
            alias = "gemini-helium-pool";
            max-context-length = 1048576;
          }
        ];
        antigravity = [
          {
            name = "gemini-4-hydrogen";
            alias = "gemini-hydrogen-pool";
            max-context-length = 1048576;
          }
          {
            name = "gemini-helium";
            alias = "gemini-helium-pool";
            max-context-length = 1048576;
          }
        ];
      };
      description = "Declarative oauth.settings entries (e.g. max-context-length) merged into cpa-core/config.yaml.";
    };
    openaiProviderOverrides = lib.mkOption {
      type = yamlFormat.type;
      default = {
        gemini-app2api = {
          base-url = "http://127.0.0.1:${toString geminiGatewayPort}/v1";
          disabled = false;
          models = [
            {
              name = "gemini-neon";
              max-context-length = 1048576;
            }
            {
              name = "gemini-carbon";
              max-context-length = 1048576;
            }
            {
              name = "gemini-helium";
              alias = "gemini-helium-pool";
              display-name = "Gemini Helium";
              force-mapping = true;
              max-context-length = 1048576;
            }
            {
              name = "gemini-helium";
              alias = "app";
              display-name = "Gemini Helium (app2api)";
              max-context-length = 1048576;
            }
            {
              name = "gemini-helium";
              max-context-length = 1048576;
            }
            {
              name = "gemini-auto";
            }
          ];
        };
      };
      description = "Declarative non-secret overrides applied by provider name under api-keys.openai-compatibility (keys are preserved).";
    };
    autoPool = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Automatically discover Gemini codename families shared across providers and pool them under gemini-<family>-pool.";
      };
      oauthChannels = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ "aistudio2api" "antigravity" ];
        description = "OAuth/plugin channels queried via /v0/management/model-definitions/<channel>.";
      };
      compatProvider = lib.mkOption {
        type = lib.types.str;
        default = "gemini-app2api";
        description = "OpenAI-compatible provider name queried via <base-url>/models and pooled alongside OAuth channels.";
      };
      extraCompatProviders = lib.mkOption {
        type = lib.types.listOf (lib.types.submodule {
          options = {
            name = lib.mkOption {
              type = lib.types.str;
              description = "OpenAI-compatible provider name in cpa-core/config.yaml.";
            };
            modelPrefix = lib.mkOption {
              type = lib.types.str;
              default = "";
              description = "Optional upstream model ID prefix (e.g. \"acp/\") stripped when matching Gemini families.";
            };
            stripThinkingSuffix = lib.mkOption {
              type = lib.types.bool;
              default = false;
              description = "Strip trailing thinking suffix when selecting the upstream model ID (false keeps exact model IDs required by upstream).";
            };
            thinkingLevels = lib.mkOption {
              type = lib.types.listOf lib.types.str;
              default = [];
              description = "Explicit thinking levels declared on pooled aliases for this provider.";
            };
            dedicatedAliasSuffix = lib.mkOption {
              type = lib.types.nullOr lib.types.str;
              default = null;
              description = "Optional suffix for dedicated single-provider selector aliases; null skips creating extra aliases.";
            };
          };
        });
        default = [
          {
            name = "ecpa-antigravity-acp";
            modelPrefix = "acp/";
            stripThinkingSuffix = false;
            thinkingLevels = [ "low" "medium" "high" ];
            dedicatedAliasSuffix = null;
          }
        ];
        description = "Additional OpenAI-compatible providers pooled alongside oauthChannels and compatProvider. ecpa-antigravity-acp is safe to pool with the cliproxyapi-core acp-tool-transition-guard patch.";
      };
      poolSuffix = lib.mkOption {
        type = lib.types.str;
        default = "-pool";
        description = "Suffix appended to gemini-<family> for shared cross-provider pool aliases.";
      };
      compatAliasSuffix = lib.mkOption {
        type = lib.types.str;
        default = "-app2api";
        description = "Suffix appended to gemini-<family> for dedicated compat-provider selector aliases.";
      };
      familyAppAliases = lib.mkOption {
        type = lib.types.attrsOf lib.types.str;
        default = {
          helium = "app";
        };
        description = "Explicit dedicated compat-provider selector alias overrides by Gemini family name.";
      };
      maxContextLength = lib.mkOption {
        type = lib.types.int;
        default = 1048576;
        description = "Context window advertised for auto-pooled Gemini family aliases.";
      };
      minProviders = lib.mkOption {
        type = lib.types.int;
        default = 2;
        description = "Minimum distinct providers exposing a Gemini family before creating a shared pool.";
      };
      excludedFamilies = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [
          "auto" "live" "flash" "pro" "ultra" "nano" "mini" "plus" "fast"
          "omni" "image" "tts" "transcribe" "robotics" "decision" "embedding"
          "computer" "research" "banana" "audio" "preview" "latest" "lite"
          "customtools" "thinking" "tiered" "search" "sonar" "code" "codex"
          "chat" "instruct" "exp" "experimental"
        ];
        description = "Non-codename Gemini tokens excluded from automatic cross-provider pooling.";
      };
      interval = lib.mkOption {
        type = lib.types.str;
        default = "3h";
        description = "Fallback systemd timer interval between live auto-pool discovery runs (primary sync is triggered after service rollovers).";
      };
    };
    geminiApi = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Consolidate official AI Studio / Gemini API keys into a single generateContent group (migrating api-keys.interactions) with proper thinking levels and context metadata.";
      };
      migrateInteractions = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Move unique API keys from api-keys.interactions into api-keys.gemini (avoids /v1beta/interactions tool/schema errors).";
      };
      groupName = lib.mkOption {
        type = lib.types.str;
        default = "aistudio-api";
        description = "Group name under api-keys.gemini for consolidated AI Studio API keys.";
      };
      baseUrl = lib.mkOption {
        type = lib.types.str;
        default = "https://generativelanguage.googleapis.com";
        description = "Official Gemini API base URL.";
      };
      priority = lib.mkOption {
        type = lib.types.int;
        default = -1;
        description = "Routing priority for aistudio-api (lower than default 0 so pooled aliases prefer OAuth/app2api first and fall back to API keys when others are unavailable).";
      };
      includeInPoolsAsFallback = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Also bind codename models to existing gemini-<family>-pool aliases at the configured priority.";
      };
      aliasSuffix = lib.mkOption {
        type = lib.types.str;
        default = "-api";
        description = "Suffix appended to gemini-<family> for dedicated direct API selector aliases.";
      };
      maxContextLength = lib.mkOption {
        type = lib.types.int;
        default = 1048576;
        description = "Context window advertised for Gemini API model entries.";
      };
      thinkingLevels = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ "low" "medium" "high" ];
        description = "Explicit thinking levels declared for Gemini API models (ensures CLIProxyAPI forwards thinkingConfig instead of dropping reasoning_effort).";
      };
      models = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [
          "gemini-4-argon"
          "gemini-4-carbon"
          "gemini-4-helium"
          "gemini-4-hydrogen"
          "gemini-4-neon"
        ];
        description = "Baseline codename models used before live /v1beta/models discovery populates auto-pool-state.json.";
      };
      extraModels = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [
          "gemini-3.8-flash"
          "gemini-3.1-pro-preview"
          "gemini-3.1-flash-lite"
          "gemini-2.5-pro"
          "gemini-2.5-flash"
        ];
        description = "Additional non-codename generateContent models advertised directly under aistudio-api.";
      };
    };
    cooldownWait = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Hold inference POST requests inside the EasyCLIProxyAPI proxy when all providers/accounts for a model are cooling down, send SSE keepalives, and retry after the earliest reset window.";
      };
      maxWaitSeconds = lib.mkOption {
        type = lib.types.int;
        default = 1800;
        description = "Maximum total time (seconds) a single inference request waits for pool cooldown recovery before returning an error.";
      };
      minSleepSeconds = lib.mkOption {
        type = lib.types.int;
        default = 5;
        description = "Minimum sleep/backoff interval (seconds) between cooldown retry attempts to avoid hammering upstreams.";
      };
      maxSleepSeconds = lib.mkOption {
        type = lib.types.int;
        default = 300;
        description = "Maximum single sleep interval (seconds) before re-checking pool recovery (handles multi-hour reset hints when another account/provider may recover sooner).";
      };
      keepaliveSeconds = lib.mkOption {
        type = lib.types.int;
        default = 15;
        description = "Interval (seconds) for SSE ': waiting-for-quota' keepalive comments emitted to streaming clients during cooldown waits.";
      };
      upstreamStream502Retries = lib.mkOption {
        type = lib.types.int;
        default = 2;
        description = "Maximum bounded retry attempts in the proxy when CLIProxyAPI converts a late upstream SSE error into HTTP 502 'upstream stream returned an error payload'.";
      };
    };
    webuiSettings = lib.mkOption {
      type = tomlFormat.type;
      default = {};
      description = "Extra declarative overrides merged onto default config.toml settings (secrets and session keys are preserved).";
    };
    coreSettings = lib.mkOption {
      type = yamlFormat.type;
      default = {};
      description = "Extra declarative overrides merged onto default cpa-core/config.yaml settings (secrets, server-id, and api-keys are preserved).";
    };
  };

  config = lib.mkIf ecfg.enable {
    # Wire CLIProxyAPI provider addon into pi-stack without coupling pi-stack to cliproxyapi.
    services.pi-stack = lib.mkIf (options.services ? pi-stack) {
      extraExtensions.pi-cliproxyapi-provider = "${piCliproxyProvider}/lib/node_modules/@router-for-me/pi-cliproxyapi-provider";
      extraConfigFiles."cliproxyapi.json" = ../pkgs/pi-cliproxyapi-provider/cliproxyapi-template.json;
      defaultSettings = {
        defaultProvider = "cliproxyapi";
        defaultModel = "gemini-helium-pool";
      };
      defaultModel = lib.mkDefault "cliproxyapi/gemini-helium-pool:high";
      refreshCacheFiles = [ "cliproxyapi-models.json" ];
      afterUnits = [ "easycliproxyapi-proxy.socket" ];
    };

    environment.systemPackages = [
      antigravityCli
      ecpaPkg
      ecpaPassword
    ];

    environment.etc."easycliproxyapi/desired-unit-id".text = desiredUnitId;
    environment.etc."easycliproxyapi/proxy-spec.json".text = proxySpecJson;
    environment.etc."easycliproxyapi/declarative-config.toml".source = declarativeTomlFile;
    environment.etc."easycliproxyapi/declarative-core-config.yaml".source = declarativeYamlFile;

    system.activationScripts.easycliproxyapiSetup = {
      deps = [ "users" ];
      text = ''
        home=${lib.escapeShellArg config.users.users.${cfg.user}.home}
        ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users \
          ${lib.escapeShellArg ecfg.dataDir} "$home/.config/easycliproxyapi"
      '';
    };

    systemd.sockets.easycliproxyapi-proxy = {
      description = "EasyCLIProxyAPI Proxy Listening Sockets";
      wantedBy = [ "sockets.target" ];
      listenStreams = [
        "127.0.0.1:${toString ecfg.corePort}"
        "127.0.0.1:${toString ecfg.webPort}"
        "127.0.0.1:${toString ecfg.controlPort}"
      ];
      socketConfig = {
        ReusePort = true;
        Backlog = 4096;
      };
    };

    systemd.services.easycliproxyapi-proxy = {
      description = "EasyCLIProxyAPI Zero-Downtime Hold-and-Forward Proxy";
      wantedBy = [ "multi-user.target" ];
      requires = [ "easycliproxyapi-proxy.socket" ];
      after = [ "network.target" "easycliproxyapi-proxy.socket" ];
      wants = [ "easycliproxyapi.service" ];
      reloadIfChanged = true;
      restartTriggers = [ proxySpecJson ];
      serviceConfig = {
        Type = "simple";
        User = cfg.user;
        Group = "users";
        WorkingDirectory = "/home/${cfg.user}";
        RuntimeDirectory = "easycliproxyapi-proxy";
        RuntimeDirectoryMode = "0700";
        Restart = "always";
        RestartSec = 2;
        OOMPolicy = "continue";
        ExecStart = "${pkgs.nodejs_22}/bin/node ${supervisorScript} --spec /etc/easycliproxyapi/proxy-spec.json --control-sock /run/easycliproxyapi-proxy/supervisor.sock";
        ExecReload = "${pkgs.nodejs_22}/bin/node ${supervisorScript} --reload /run/easycliproxyapi-proxy/supervisor.sock";
      };
    };

    systemd.services.easycliproxyapi = {
      description = "EasyCLIProxyAPI Headless WebUI & Proxy Core";
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" "antigravity-relay.service" ];
      wants = [ "antigravity-relay.service" ];
      reloadIfChanged = true;
      restartTriggers = [ ecpaPkg ecpaStart ];
      path = [
        antigravityCli
        pkgs.coreutils
        pkgs.gnugrep
        pkgs.gawk
        pkgs.diffutils
        pkgs.gnutar
        pkgs.gzip
      ];
      environment = {
        HOME = "/home/${cfg.user}";
        USER = cfg.user;
        ECPA_DATA_DIR = ecfg.dataDir;
        ECPA_WEB_HOST = "127.0.0.1";
        ECPA_WEB_PORT = toString ecfg.backendWebPort;
        ECPA_WEB_TRUST_PROXY = "1";
        NO_PROXY = "localhost,127.0.0.1,::1,100.*,192.168.*,${relayDomainsCsv}";
        no_proxy = "localhost,127.0.0.1,::1,100.*,192.168.*,${relayDomainsCsv}";
        SSL_CERT_FILE = "/etc/ssl/certs/ca-bundle.crt";
      } // lib.optionalAttrs (cfg.proxyUrl != null) {
        HTTP_PROXY = cfg.proxyUrl;
        HTTPS_PROXY = cfg.proxyUrl;
        http_proxy = cfg.proxyUrl;
        https_proxy = cfg.proxyUrl;
      };
      serviceConfig = {
        Type = "simple";
        User = cfg.user;
        Group = "users";
        WorkingDirectory = ecfg.dataDir;
        Restart = "always";
        RestartSec = 3;
        OOMPolicy = "continue";
        ExecStart = "${ecpaStart}";
        ExecReload = "+${pkgs.systemd}/bin/systemctl start --no-block easycliproxyapi-rollover.service";
      };
    };

    systemd.services.easycliproxyapi-rollover = {
      description = "Zero-downtime rollover reconciler for EasyCLIProxyAPI";
      after = [ "easycliproxyapi.service" "easycliproxyapi-proxy.service" ];
      serviceConfig = {
        Type = "oneshot";
        OOMPolicy = "continue";
        ExecStart = lib.concatStringsSep " " (
          [
            "${pkgs.python3}/bin/python3"
            "${rolloverScript}"
            "--unit"
            "easycliproxyapi.service"
            "--desired-id-file"
            "/etc/easycliproxyapi/desired-unit-id"
            "--running-id-file"
            "${lib.escapeShellArg ecfg.dataDir}/.running-unit-id"
            "--data-dir"
            (lib.escapeShellArg ecfg.dataDir)
            "--control-port"
            (toString ecfg.controlPort)
            "--core-port"
            (toString ecfg.backendCorePort)
            "--web-port"
            (toString ecfg.backendWebPort)
          ]
          ++ lib.optionals ecfg.autoPool.enable [
            "--on-complete-unit"
            "easycliproxyapi-auto-pool.service"
          ]
        );
      };
    };

    systemd.services.easycliproxyapi-auto-pool = lib.mkIf ecfg.autoPool.enable {
      description = "Sync live cross-provider Gemini family pools into EasyCLIProxyAPI";
      after = [ "easycliproxyapi.service" "easycliproxyapi-proxy.service" ];
      serviceConfig = {
        Type = "oneshot";
        User = cfg.user;
        Group = "users";
        OOMPolicy = "continue";
        ExecStart = lib.concatStringsSep " " (
          [
            "${ecpaPython}/bin/python3"
            "${autoPoolScript}"
            "--data-dir"
            (lib.escapeShellArg ecfg.dataDir)
            "--reconcile-script"
            "${reconcileScript}"
            "--declarative-toml"
            "${declarativeTomlFile}"
            "--declarative-yaml"
            "${declarativeYamlFile}"
            "--plugins-json"
            "${pluginsJsonFile}"
            "--provider-overrides-json"
            "${providerOverridesJsonFile}"
            "--auto-pool-config"
            "${autoPoolConfigJsonFile}"
            "--gemini-api-config"
            "${geminiApiConfigJsonFile}"
            "--cli-proxy-api"
            (lib.escapeShellArg "${ecfg.dataDir}/cpa-core/cli-proxy-api")
            "--core-port"
            (toString ecfg.corePort)
            "--backend-core-port"
            (toString ecfg.backendCorePort)
          ]
          ++ lib.optionals (options.services ? pi-stack) (
            [
              "--pi-agent-dir"
              (lib.escapeShellArg "/home/${cfg.user}/.pi/agent")
              "--pi-refresh-url"
              (lib.escapeShellArg "http://${piStackHost}:${toString piStackPort}/api/models/refresh")
            ]
            ++ lib.concatMap (f: [ "--pi-cache-file" (lib.escapeShellArg f) ]) piStackRefreshCacheFiles
          )
        );
      };
    };

    systemd.paths.easycliproxyapi-auto-pool-gemini-gateway = lib.mkIf (ecfg.autoPool.enable && (cfg ? geminiGateway) && cfg.geminiGateway.enable) {
      description = "Trigger EasyCLIProxyAPI auto-pool sync after gemini-gateway rollover";
      wantedBy = [ "paths.target" ];
      pathConfig = {
        PathChanged = "${cfg.geminiGateway.dataDir}/auto-pool-rollover-marker";
        Unit = "easycliproxyapi-auto-pool.service";
        TriggerLimitIntervalSec = "30s";
        TriggerLimitBurst = 5;
      };
    };

    systemd.timers.easycliproxyapi-auto-pool = lib.mkIf ecfg.autoPool.enable {
      description = "Fallback periodic live Gemini family pool sync for EasyCLIProxyAPI";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "1min";
        OnUnitInactiveSec = ecfg.autoPool.interval;
        AccuracySec = "1min";
        Unit = "easycliproxyapi-auto-pool.service";
      };
    };

    systemd.timers.easycliproxyapi-rollover = {
      description = "Periodic zero-downtime rollover check for EasyCLIProxyAPI";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "1min";
        OnUnitInactiveSec = "1min";
        AccuracySec = "10s";
        Unit = "easycliproxyapi-rollover.service";
      };
    };

    system.activationScripts.easycliproxyapiProxySocketMigration = {
      deps = [ "etc" ];
      supportsDryActivation = false;
      text = ''
        # One-time migration from legacy non-socket-activated easycliproxyapi-proxy
        if [ "''${NIXOS_ACTION:-}" = switch ] \
           && ! ${pkgs.systemd}/bin/systemctl is-active --quiet easycliproxyapi-proxy.socket 2>/dev/null \
           && ${pkgs.systemd}/bin/systemctl is-active --quiet easycliproxyapi-proxy.service 2>/dev/null; then
          for _i in $(seq 1 20); do
            if ${pkgs.curl}/bin/curl -sf --max-time 1 http://127.0.0.1:${toString ecfg.controlPort}/status | ${pkgs.jq}/bin/jq -e '.activeCoreRequests == 0 and .activeWebMutatingRequests == 0' >/dev/null 2>&1; then
              break
            fi
            sleep 0.5
          done
          ${pkgs.systemd}/bin/systemctl stop easycliproxyapi-proxy.service || true
        fi
      '';
    };

    system.activationScripts.easycliproxyapiRollover = {
      deps = [ "etc" ];
      supportsDryActivation = false;
      text = ''
        if [ "''${NIXOS_ACTION:-}" = switch ] && ${pkgs.systemd}/bin/systemctl is-active --quiet easycliproxyapi.service 2>/dev/null; then
          ${pkgs.systemd}/bin/systemd-run --quiet --collect --no-block \
            --unit="ecpa-rollover-$(${pkgs.coreutils}/bin/date +%s%N)" \
            ${pkgs.systemd}/bin/systemctl start easycliproxyapi-rollover.service || true
        fi
      '';
    };
  };
}
