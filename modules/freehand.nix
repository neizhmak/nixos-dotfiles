{ config, pkgs, lib, ... }:
let
  cfg = config.portable;
  relayDomainsCsv = lib.concatStringsSep "," (cfg.antigravityRelay.domains or []);
  freehandPkg = pkgs.callPackage ../pkgs/freehand.nix {};
  reaPkg = pkgs.callPackage ../pkgs/pi-stack/rea.nix { proxyUrl = cfg.proxyUrl; };
  proxyScript = ../scripts/freehand-web-proxy.js;
  supervisorScript = ../scripts/zero-downtime-proxy-supervisor.mjs;
  rolloverScript = ../scripts/freehand-web-rollover.py;
  exaMcpUrl = "https://mcp.exa.ai/mcp";
  exaKeyHeader = "\${EXA_API_KEY}";

  primaryPort = 18123;
  standbyPort = 18124;
  controlPort = 18125;
  proxyPort = 8765;

  proxySpecJson = builtins.toJSON {
    nodeBin = "${pkgs.nodejs_22}/bin/node";
    script = "${proxyScript}";
    env = {
      FREEHAND_TARGET_PORT = toString primaryPort;
      FREEHAND_PROXY_PORT = toString proxyPort;
      FREEHAND_CONTROL_PORT = toString controlPort;
      FREEHAND_PASSWORD_FILE = "/home/${cfg.user}/.config/freehand/web-password";
      FREEHAND_TOKEN_FILE = "/home/${cfg.user}/.config/freehand/web-token-primary";
      FREEHAND_FALLBACK_TOKEN_FILE = "/home/${cfg.user}/.config/freehand/web-token";
      FREEHAND_ROUTING_FILE = "/run/freehand-web-proxy/proxy-routing.json";
      PI_WEB_UPSTREAM_PORT = toString (if config.services ? pi-stack then config.services.pi-stack.port else 30141);
      AGENT_BROWSER_DASHBOARD_PORT = toString (if (cfg.agentBrowser.enable or false) then (cfg.agentBrowser.dashboardPort or 4848) else 0);
    };
  };

  freehand = pkgs.writeShellScriptBin "freehand" ''
    set -eu
    ${lib.optionalString (cfg.proxyUrl != null)  ''
    export HTTPS_PROXY="''${https_proxy:-''${HTTPS_PROXY:-${cfg.proxyUrl}}}"
    export HTTP_PROXY="''${http_proxy:-''${HTTP_PROXY:-$HTTPS_PROXY}}"
    ''}
    export NO_PROXY="localhost,127.0.0.1,::1,${relayDomainsCsv}''${NO_PROXY:+,$NO_PROXY}''${no_proxy:+,$no_proxy}"
    export https_proxy="$HTTPS_PROXY"
    export http_proxy="$HTTP_PROXY"
    export no_proxy="$NO_PROXY"

    # Resolve EasyCLIProxyAPI key from ~/.prime/agent/cliproxyapi.json if present, else default to 123456
    key="123456"
    if [ -f "$HOME/.prime/agent/cliproxyapi.json" ]; then
      k="$(${pkgs.jq}/bin/jq -r '.apiKey // empty' "$HOME/.prime/agent/cliproxyapi.json" 2>/dev/null || true)"
      if [ -n "$k" ]; then
        key="$k"
      fi
    fi
    export EASYCLIPROXY_API_KEY="$key"

    # Resolve EXA_API_KEY from ~/.prime/agent/auth.json if not already in environment
    if [ -z "''${EXA_API_KEY:-}" ] && [ -f "$HOME/.prime/agent/auth.json" ]; then
      EXA_API_KEY="$(${pkgs.jq}/bin/jq -r '.exa.key // empty' "$HOME/.prime/agent/auth.json" 2>/dev/null || true)"
      if [ -n "$EXA_API_KEY" ]; then
        export EXA_API_KEY
      fi
    fi

    # Ensure ~/.freehand directory and permissions
    FREEHAND_DIR="''${FREEHAND_HOME:-$HOME/.freehand}"
    if [ ! -d "$FREEHAND_DIR" ]; then
      mkdir -p "$FREEHAND_DIR"
      chmod 0700 "$FREEHAND_DIR"
    fi

    # Ensure REA Agent Skill symlink in $FREEHAND_DIR/skills
    mkdir -p "$FREEHAND_DIR/skills"
    ln -sfn "${reaPkg}/share/rea/skills/reverse-engineer-anything" "$FREEHAND_DIR/skills/reverse-engineer-anything"

    # Seed or update config.json with EasyCLIProxyAPI, Exa MCP, and REA MCP server
    if [ ! -f "$FREEHAND_DIR/config.json" ]; then
      ${pkgs.jq}/bin/jq -n \
        --arg exa_url '${exaMcpUrl}' \
        --arg exa_key_header '${exaKeyHeader}' \
        '{
          provider: "openai-chat",
          api_base: "http://127.0.0.1:8317/v1",
          api_key_env: "EASYCLIPROXY_API_KEY",
          model: "gpt-6-luna",
          model_options: {
            "gemini-helium": { context_window: 1048576 },
            "gemini-hydrogen": { context_window: 1048576 },
            "gemini-neon": { context_window: 1048576 },
            "gemini-carbon": { context_window: 1048576 },
            "gemini-helium-pool": { context_window: 1048576 },
            "gemini-hydrogen-pool": { context_window: 1048576 },
            "gemini-flash-lite": { context_window: 128000 }
          },
          mcp_servers: {
            exa: {
              url: $exa_url,
              headers: {
                "x-api-key": $exa_key_header
              }
            },
            rea: {
              command: "rea-agents",
              args: ["mcp"]
            }
          }
        }' > "$FREEHAND_DIR/config.json"
      chmod 0600 "$FREEHAND_DIR/config.json"
    elif ! ${pkgs.jq}/bin/jq -e \
      --arg exa_url '${exaMcpUrl}' \
      --arg exa_key_header '${exaKeyHeader}' \
      '.mcp_servers.exa == { url: $exa_url, headers: { "x-api-key": $exa_key_header } } and .mcp_servers.rea == { command: "rea-agents", args: ["mcp"] }' \
      "$FREEHAND_DIR/config.json" >/dev/null 2>&1; then
      (
        ${pkgs.util-linux}/bin/flock -x 9
        if ! ${pkgs.jq}/bin/jq -e \
          --arg exa_url '${exaMcpUrl}' \
          --arg exa_key_header '${exaKeyHeader}' \
          '.mcp_servers.exa == { url: $exa_url, headers: { "x-api-key": $exa_key_header } } and .mcp_servers.rea == { command: "rea-agents", args: ["mcp"] }' \
          "$FREEHAND_DIR/config.json" >/dev/null 2>&1; then
          tmp_cfg=$(mktemp "$FREEHAND_DIR/.config.json.XXXXXX")
          if ${pkgs.jq}/bin/jq \
            --arg exa_url '${exaMcpUrl}' \
            --arg exa_key_header '${exaKeyHeader}' \
            '.mcp_servers = ((.mcp_servers // {}) + { exa: { url: $exa_url, headers: { "x-api-key": $exa_key_header } }, rea: { command: "rea-agents", args: ["mcp"] } })' \
            "$FREEHAND_DIR/config.json" > "$tmp_cfg" 2>/dev/null; then
            mv "$tmp_cfg" "$FREEHAND_DIR/config.json"
            chmod 0600 "$FREEHAND_DIR/config.json"
          else
            rm -f "$tmp_cfg"
          fi
        fi
      ) 9>"$FREEHAND_DIR/config.lock"
    fi

    # Seed or synchronize auth.json with EASYCLIPROXY_API_KEY
    if [ ! -f "$FREEHAND_DIR/auth.json" ]; then
      ${pkgs.jq}/bin/jq -n \
        --arg key "$key" \
        '{ api_keys: { EASYCLIPROXY_API_KEY: $key } }' > "$FREEHAND_DIR/auth.json"
      chmod 0600 "$FREEHAND_DIR/auth.json"
    else
      tmp_auth=$(mktemp "$FREEHAND_DIR/.auth.json.XXXXXX")
      if ${pkgs.jq}/bin/jq --arg key "$key" '.api_keys.EASYCLIPROXY_API_KEY = $key' "$FREEHAND_DIR/auth.json" > "$tmp_auth" 2>/dev/null; then
        mv "$tmp_auth" "$FREEHAND_DIR/auth.json"
        chmod 0600 "$FREEHAND_DIR/auth.json"
      else
        rm -f "$tmp_auth"
      fi
    fi

    exec "${freehandPkg}/bin/freehand" "$@"
  '';

  freehandPassword = pkgs.writeShellScriptBin "freehand-password" ''
    set -eu
    pass_file="$HOME/.config/freehand/web-password"
    if [ "''${1:-}" = "--set" ]; then
      if [ -n "''${2:-}" ]; then
        new_pass="$2"
      else
        read -r -s -p "New Freehand Web password: " new_pass
        echo
      fi
      if [ -z "$new_pass" ]; then
        echo "Password cannot be empty" >&2
        exit 1
      fi
      mkdir -p "$(dirname "$pass_file")"
      chmod 0700 "$(dirname "$pass_file")"
      echo -n "$new_pass" > "$pass_file"
      chmod 0600 "$pass_file"
      echo "Password updated in $pass_file."
      sudo systemctl reload freehand-web-proxy.service 2>/dev/null || true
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

  mkFreehandWebStart = { slotName, port, tokenFile, runningIdFile }:
    pkgs.writeShellScript "freehand-web-start-${slotName}" ''
      set -eu
      home="/home/${cfg.user}"
      token_file=${lib.escapeShellArg tokenFile}
      legacy_token_file="$home/.config/freehand/web-token"
      running_id_file=${lib.escapeShellArg runningIdFile}
      mkdir -p "$home/.config/freehand"
      chmod 0700 "$home/.config/freehand"

      ${lib.optionalString (cfg.proxyUrl != null)  ''
      export HTTPS_PROXY="''${https_proxy:-''${HTTPS_PROXY:-${cfg.proxyUrl}}}"
      export HTTP_PROXY="''${http_proxy:-''${HTTP_PROXY:-$HTTPS_PROXY}}"
      ''}
      export NO_PROXY="localhost,127.0.0.1,::1,${relayDomainsCsv}''${NO_PROXY:+,$NO_PROXY}''${no_proxy:+,$no_proxy}"
      export https_proxy="$HTTPS_PROXY"
      export http_proxy="$HTTP_PROXY"
      export no_proxy="$NO_PROXY"

      # Resolve EXA_API_KEY from ~/.prime/agent/auth.json if not already in environment
      if [ -z "''${EXA_API_KEY:-}" ] && [ -f "$home/.prime/agent/auth.json" ]; then
        EXA_API_KEY="$(${pkgs.jq}/bin/jq -r '.exa.key // empty' "$home/.prime/agent/auth.json" 2>/dev/null || true)"
        if [ -n "$EXA_API_KEY" ]; then
          export EXA_API_KEY
        fi
      fi

      if [ -f /etc/freehand/desired-unit-id ]; then
        cp -f /etc/freehand/desired-unit-id "$running_id_file"
        chmod 0600 "$running_id_file"
      fi

      # Launch freehand web with native upstream --json flag and capture startup token
      exec "${freehandPkg}/bin/freehand" web --port ${toString port} --json --no-open | while IFS= read -r line; do
        token=$(echo "$line" | ${pkgs.jq}/bin/jq -r '.url // empty' 2>/dev/null | grep -o 'token=[^ &]*' | cut -d= -f2 || true)
        if [ -n "$token" ]; then
          tmp_tok=$(mktemp "$(dirname "$token_file")/.tok.XXXXXX")
          printf '%s' "$token" > "$tmp_tok"
          chmod 0600 "$tmp_tok"
          mv -f "$tmp_tok" "$token_file"
          cp -f "$token_file" "$legacy_token_file"
          chmod 0600 "$legacy_token_file"
        fi
        echo "$line"
      done
    '';

  primaryStart = mkFreehandWebStart {
    slotName = "primary";
    port = primaryPort;
    tokenFile = "/home/${cfg.user}/.config/freehand/web-token-primary";
    runningIdFile = "/home/${cfg.user}/.config/freehand/.running-unit-id-primary";
  };

  standbyStart = mkFreehandWebStart {
    slotName = "standby";
    port = standbyPort;
    tokenFile = "/home/${cfg.user}/.config/freehand/web-token-standby";
    runningIdFile = "/home/${cfg.user}/.config/freehand/.running-unit-id-standby";
  };

  desiredUnitId = "${freehandPkg}
${reaPkg}
${primaryStart}
";

  commonBackendService = {
    path = [
      pkgs.bashInteractive
      pkgs.coreutils
      pkgs.git
      pkgs.ripgrep
      pkgs.fd
      pkgs.jq
      pkgs.curl
      reaPkg
      "/run/current-system/sw"
    ];
    environment = {
      HOME = "/home/${cfg.user}";
      USER = cfg.user;
      SHELL = "${pkgs.bashInteractive}/bin/bash";
      NO_PROXY = "localhost,127.0.0.1,::1,${relayDomainsCsv}";
      no_proxy = "localhost,127.0.0.1,::1,${relayDomainsCsv}";
    } // lib.optionalAttrs (cfg.proxyUrl != null) {
      HTTP_PROXY = cfg.proxyUrl;
      HTTPS_PROXY = cfg.proxyUrl;
      http_proxy = cfg.proxyUrl;
      https_proxy = cfg.proxyUrl;
    };
  };
in {
  environment.systemPackages = [ freehand freehandPassword reaPkg ];

  environment.etc."freehand/desired-unit-id".text = desiredUnitId;
  environment.etc."freehand/proxy-spec.json".text = proxySpecJson;

  systemd.services.freehand-web = commonBackendService // {
    description = "Freehand Agent Web Service (Primary Blue/Green Slot)";
    wantedBy = [ "multi-user.target" ];
    after = [ "network.target" ];
    reloadIfChanged = true;
    restartTriggers = [ freehandPkg reaPkg primaryStart ];
    serviceConfig = {
      Type = "simple";
      User = cfg.user;
      Group = "users";
      WorkingDirectory = "/home/${cfg.user}";
      Restart = "always";
      RestartSec = 3;
      OOMPolicy = "continue";
      ExecStart = "${primaryStart}";
      ExecReload = "+${pkgs.systemd}/bin/systemctl start --no-block freehand-web-rollover.service";
    };
  };

  systemd.services.freehand-web-standby = commonBackendService // {
    description = "Freehand Agent Web Service (Standby Blue/Green Slot)";
    wantedBy = [ ];
    after = [ "network.target" ];
    reloadIfChanged = true;
    restartTriggers = [ freehandPkg reaPkg standbyStart ];
    serviceConfig = {
      Type = "simple";
      User = cfg.user;
      Group = "users";
      WorkingDirectory = "/home/${cfg.user}";
      Restart = "always";
      RestartSec = 3;
      OOMPolicy = "continue";
      ExecStart = "${standbyStart}";
      ExecReload = "+${pkgs.systemd}/bin/systemctl start --no-block freehand-web-rollover.service";
    };
  };

  systemd.sockets.freehand-web-proxy = {
    description = "Freehand Web Proxy Listening Sockets";
    wantedBy = [ "sockets.target" ];
    listenStreams = [
      "127.0.0.1:${toString proxyPort}"
      "127.0.0.1:${toString controlPort}"
    ];
    socketConfig = {
      ReusePort = true;
      Backlog = 4096;
    };
  };

  systemd.services.freehand-web-proxy = {
    description = "Freehand Web Authentication Reverse Proxy";
    wantedBy = [ "multi-user.target" ];
    requires = [ "freehand-web-proxy.socket" ];
    after = [ "network.target" "freehand-web-proxy.socket" ];
    wants = [ "freehand-web.service" ];
    reloadIfChanged = true;
    restartTriggers = [ proxySpecJson ];
    serviceConfig = {
      Type = "simple";
      User = cfg.user;
      Group = "users";
      WorkingDirectory = "/home/${cfg.user}";
      RuntimeDirectory = "freehand-web-proxy";
      RuntimeDirectoryMode = "0700";
      RuntimeDirectoryPreserve = "yes";
      Restart = "always";
      RestartSec = 2;
      OOMPolicy = "continue";
      ExecStart = "${pkgs.nodejs_22}/bin/node ${supervisorScript} --spec /etc/freehand/proxy-spec.json --control-sock /run/freehand-web-proxy/supervisor.sock";
      ExecReload = "${pkgs.nodejs_22}/bin/node ${supervisorScript} --reload /run/freehand-web-proxy/supervisor.sock";
    };
  };

  systemd.services.freehand-web-rollover = {
    description = "Zero-downtime Blue/Green rollover reconciler for Freehand Web";
    after = [ "freehand-web-proxy.service" ];
    serviceConfig = {
      Type = "oneshot";
      OOMPolicy = "continue";
      ExecStart = "${pkgs.python3}/bin/python3 ${rolloverScript} --desired-id-file /etc/freehand/desired-unit-id --control-port ${toString controlPort} --config-dir /home/${cfg.user}/.config/freehand --primary-unit freehand-web.service --primary-port ${toString primaryPort} --standby-unit freehand-web-standby.service --standby-port ${toString standbyPort}";
    };
  };

  systemd.timers.freehand-web-rollover = {
    description = "Periodic Blue/Green drain & rollover check for Freehand Web";
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnBootSec = "30s";
      OnUnitInactiveSec = "30s";
      AccuracySec = "5s";
      Unit = "freehand-web-rollover.service";
    };
  };

  system.activationScripts.freehandInitialSettings = {
    deps = [ "users" ];
    text = ''
      home=${lib.escapeShellArg config.users.users.${cfg.user}.home}
      agent_dir="$home/.freehand"
      config_dir="$home/.config/freehand"

      ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users "$agent_dir" "$agent_dir/skills" "$config_dir"
      ${pkgs.coreutils}/bin/ln -sfn "${reaPkg}/share/rea/skills/reverse-engineer-anything" "$agent_dir/skills/reverse-engineer-anything"
      ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$agent_dir/skills/reverse-engineer-anything"

      if [ ! -e "$agent_dir/config.json" ]; then
        ${pkgs.jq}/bin/jq -n \
          --arg exa_url '${exaMcpUrl}' \
          --arg exa_key_header '${exaKeyHeader}' \
          '{
            provider: "openai-chat",
            api_base: "http://127.0.0.1:8317/v1",
            api_key_env: "EASYCLIPROXY_API_KEY",
            model: "gpt-6-luna",
            model_options: {
              "gemini-helium": { context_window: 1048576 },
              "gemini-hydrogen": { context_window: 1048576 },
              "gemini-neon": { context_window: 1048576 },
              "gemini-carbon": { context_window: 1048576 },
              "gemini-helium-pool": { context_window: 1048576 },
              "gemini-hydrogen-pool": { context_window: 1048576 },
              "gemini-flash-lite": { context_window: 128000 }
            },
            mcp_servers: {
              exa: {
                url: $exa_url,
                headers: {
                  "x-api-key": $exa_key_header
                }
              },
              rea: {
                command: "rea-agents",
                args: ["mcp"]
              }
            }
          }' > "$agent_dir/config.json"
        ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$agent_dir/config.json"
        ${pkgs.coreutils}/bin/chmod 0600 "$agent_dir/config.json"
      else
        if ! ${pkgs.jq}/bin/jq -e \
          --arg exa_url '${exaMcpUrl}' \
          --arg exa_key_header '${exaKeyHeader}' \
          '.mcp_servers.exa == { url: $exa_url, headers: { "x-api-key": $exa_key_header } } and .mcp_servers.rea == { command: "rea-agents", args: ["mcp"] }' \
          "$agent_dir/config.json" >/dev/null 2>&1; then
          tmp_cfg=$(mktemp "$agent_dir/.config.json.XXXXXX")
          if ${pkgs.jq}/bin/jq \
            --arg exa_url '${exaMcpUrl}' \
            --arg exa_key_header '${exaKeyHeader}' \
            '.mcp_servers = ((.mcp_servers // {}) + { exa: { url: $exa_url, headers: { "x-api-key": $exa_key_header } }, rea: { command: "rea-agents", args: ["mcp"] } })' \
            "$agent_dir/config.json" > "$tmp_cfg" 2>/dev/null; then
            mv "$tmp_cfg" "$agent_dir/config.json"
            ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$agent_dir/config.json"
            ${pkgs.coreutils}/bin/chmod 0600 "$agent_dir/config.json"
          else
            rm -f "$tmp_cfg"
          fi
        fi
      fi

      if [ ! -e "$agent_dir/auth.json" ]; then
        ${pkgs.jq}/bin/jq -n \
          '{
            api_keys: {
              EASYCLIPROXY_API_KEY: "123456"
            }
          }' > "$agent_dir/auth.json"
        ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$agent_dir/auth.json"
        ${pkgs.coreutils}/bin/chmod 0600 "$agent_dir/auth.json"
      fi

      if [ ! -e "$config_dir/web-password" ]; then
        ${pkgs.coreutils}/bin/tr -dc 'a-zA-Z0-9' < /dev/urandom | ${pkgs.coreutils}/bin/head -c 16 > "$config_dir/web-password"
        ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$config_dir/web-password"
        ${pkgs.coreutils}/bin/chmod 0600 "$config_dir/web-password"
      fi
    '';
  };

  system.activationScripts.freehandProxySocketMigration = {
    deps = [ "etc" ];
    supportsDryActivation = false;
    text = ''
      # One-time migration from legacy non-socket-activated freehand-web-proxy
      if [ "''${NIXOS_ACTION:-}" = switch ] \
         && ! ${pkgs.systemd}/bin/systemctl is-active --quiet freehand-web-proxy.socket 2>/dev/null \
         && ${pkgs.systemd}/bin/systemctl is-active --quiet freehand-web-proxy.service 2>/dev/null; then
        ${pkgs.systemd}/bin/systemctl stop freehand-web-proxy.service || true
      fi
    '';
  };

  system.activationScripts.freehandRollover = {
    deps = [ "etc" ];
    supportsDryActivation = false;
    text = ''
      if [ "''${NIXOS_ACTION:-}" = switch ]; then
        ${pkgs.systemd}/bin/systemd-run --quiet --collect --no-block \
          --unit="freehand-rollover-$(${pkgs.coreutils}/bin/date +%s%N)" \
          ${pkgs.systemd}/bin/systemctl start freehand-web-rollover.service || true
      fi
    '';
  };
}
