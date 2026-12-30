{ config, pkgs, lib, ... }:
let
  cfg = config.portable;
  gcfg = cfg.geminiGateway;
  geminiApp = gcfg.package;
  proxyScript = ../scripts/gemini-gateway-proxy.mjs;
  supervisorScript = ../scripts/zero-downtime-proxy-supervisor.mjs;
  rolloverScript = ../scripts/easycliproxyapi-rollover.py;
  relayDomains = lib.concatStringsSep "," (cfg.antigravityRelay.domains or [
    "robinfrontend-pa.googleapis.com"
    "push.clients6.google.com"
  ]);

  proxySpecJson = builtins.toJSON {
    nodeBin = "${pkgs.nodejs_22}/bin/node";
    script = "${proxyScript}";
    env = {
      GEMINI_PROXY_HOST = "127.0.0.1";
      GEMINI_PROXY_PORT = toString gcfg.port;
      GEMINI_BACKEND_PORT = toString gcfg.backendPort;
      GEMINI_PROXY_CONTROL_PORT = toString gcfg.controlPort;
    };
  };

  geminiStart = pkgs.writeShellScript "gemini-gateway-start" ''
    set -eu
    data_dir=${lib.escapeShellArg gcfg.dataDir}
    mkdir -p "$data_dir"
    chmod 0700 "$data_dir"
    if [ -f /etc/gemini-gateway/desired-unit-id ]; then
      cp -f /etc/gemini-gateway/desired-unit-id "$data_dir/.running-unit-id"
      chmod 0600 "$data_dir/.running-unit-id"
    fi
    exec "${geminiApp}/bin/gemini-gateway" start
  '';

  desiredUnitId = "${geminiApp}
${geminiStart}
";
in {
  options.portable.geminiGateway = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Enable declarative user systemd service for gemini-app2api gateway.";
    };
    port = lib.mkOption {
      type = lib.types.port;
      default = 18989;
      description = "Public loopback port exposed via zero-downtime proxy for gemini-app2api.";
    };
    backendPort = lib.mkOption {
      type = lib.types.port;
      default = 18990;
      description = "Internal loopback port bound by gemini-gateway backend.";
    };
    controlPort = lib.mkOption {
      type = lib.types.port;
      default = 18991;
      description = "Internal loopback control port for zero-downtime proxy rollover.";
    };
    dataDir = lib.mkOption {
      type = lib.types.str;
      default = "/home/${cfg.user}/.gemini-app2api";
      description = "State directory for gemini-app2api gateway.";
    };
    keepaliveHeadersDelayMs = lib.mkOption {
      type = lib.types.int;
      default = 240000;
      description = "Delay (ms) before emitting early SSE 200 keepalive headers so late NATIVE_QUOTA_* failures return real HTTP 429 with Retry-After instead of 200->502.";
    };
    proxyUrl = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Optional outbound HTTP/HTTPS proxy URL for gemini-app2api gateway. Null uses hosts + antigravity-relay directly.";
    };
    package = lib.mkOption {
      type = lib.types.package;
      default = pkgs.callPackage ../pkgs/gemini-app2api.nix {};
      description = "gemini-app2api package derivation.";
    };
  };

  config = lib.mkIf gcfg.enable {
    environment.systemPackages = [ geminiApp ];

    environment.etc."gemini-gateway/desired-unit-id".text = desiredUnitId;
    environment.etc."gemini-gateway/proxy-spec.json".text = proxySpecJson;

    # Ensure ~/.config/systemd/user does not shadow /etc/systemd/user/gemini-gateway.service
    system.activationScripts.geminiGatewayMigrateUserUnit = {
      deps = [ "users" ];
      text = ''
        home=${lib.escapeShellArg config.users.users.${cfg.user}.home}
        user_unit_dir="$home/.config/systemd/user"
        if [ -L "$user_unit_dir/default.target.wants/gemini-gateway.service" ]; then
          rm -f "$user_unit_dir/default.target.wants/gemini-gateway.service"
        fi
        if [ -e "$user_unit_dir/gemini-gateway.service" ] || [ -L "$user_unit_dir/gemini-gateway.service" ]; then
          rm -f "$user_unit_dir/gemini-gateway.service"
        fi

        # One-time migration from legacy direct-port gemini-gateway to socket-activated proxy
        if [ "''${NIXOS_ACTION:-}" = switch ]; then
          uid=$(${pkgs.coreutils}/bin/id -u ${lib.escapeShellArg cfg.user})
          bus="/run/user/$uid/bus"
          if [ -S "$bus" ]; then
            if ! ${pkgs.util-linux}/bin/runuser -u ${lib.escapeShellArg cfg.user} -- \
              env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=$bus" \
              ${pkgs.systemd}/bin/systemctl --user is-active --quiet gemini-gateway-proxy.socket 2>/dev/null \
              && ${pkgs.util-linux}/bin/runuser -u ${lib.escapeShellArg cfg.user} -- \
              env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=$bus" \
              ${pkgs.systemd}/bin/systemctl --user is-active --quiet gemini-gateway.service 2>/dev/null; then
              ${pkgs.util-linux}/bin/runuser -u ${lib.escapeShellArg cfg.user} -- \
                env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=$bus" \
                ${pkgs.systemd}/bin/systemctl --user stop gemini-gateway.service || true
            fi
          fi
        fi
      '';
    };

    systemd.user.sockets.gemini-gateway-proxy = {
      description = "Gemini App2API Proxy Listening Sockets";
      wantedBy = [ "sockets.target" ];
      unitConfig.ConditionUser = cfg.user;
      listenStreams = [
        "127.0.0.1:${toString gcfg.port}"
        "127.0.0.1:${toString gcfg.controlPort}"
      ];
      socketConfig = {
        ReusePort = true;
        Backlog = 4096;
      };
    };

    systemd.user.services.gemini-gateway-proxy = {
      description = "Gemini App2API Zero-Downtime Hold-and-Forward Proxy";
      wantedBy = [ "default.target" ];
      requires = [ "gemini-gateway-proxy.socket" ];
      after = [ "network.target" "gemini-gateway-proxy.socket" ];
      wants = [ "gemini-gateway.service" ];
      unitConfig.ConditionUser = cfg.user;
      reloadIfChanged = true;
      restartTriggers = [ proxySpecJson ];
      serviceConfig = {
        Type = "simple";
        WorkingDirectory = "/home/${cfg.user}";
        Restart = "always";
        RestartSec = 2;
        OOMPolicy = "continue";
        ExecStart = "${pkgs.nodejs_22}/bin/node ${supervisorScript} --spec /etc/gemini-gateway/proxy-spec.json --control-sock %t/gemini-gateway-proxy-supervisor.sock";
        ExecReload = "${pkgs.nodejs_22}/bin/node ${supervisorScript} --reload %t/gemini-gateway-proxy-supervisor.sock";
      };
    };

    systemd.user.services.gemini-gateway = {
      description = "Gemini App2API Gateway Server";
      wantedBy = [ "default.target" ];
      after = [ "network.target" ];
      unitConfig.ConditionUser = cfg.user;
      reloadIfChanged = true;
      restartTriggers = [ geminiApp geminiStart ];
      serviceConfig = {
        Type = "simple";
        WorkingDirectory = "/home/${cfg.user}";
        ExecStart = "${geminiStart}";
        ExecReload = "${pkgs.systemd}/bin/systemctl --user start --no-block gemini-gateway-rollover.service";
        Restart = "always";
        RestartSec = 3;
        OOMPolicy = "continue";
        Slice = "prime-workloads.slice";
        Environment = [
          "HOME=/home/${cfg.user}"
          "PATH=/run/current-system/sw/bin:/home/${cfg.user}/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/usr/bin:/bin"
          "NO_PROXY=localhost,127.0.0.1,::1,100.*,192.168.*,${relayDomains}"
          "SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
          "GATEWAY_DATA_DIR=${gcfg.dataDir}"
          "GATEWAY_HOST=127.0.0.1"
          "PORT=${toString gcfg.backendPort}"
          "GATEWAY_AUTOMATIC_RECOVERY=1"
          "GATEWAY_QUOTA_FAILOVER=1"
          "GATEWAY_EMPTY_RESPONSE_FAILOVER=1"
          "GATEWAY_PREFIX_CACHE=1"
          "GATEWAY_KEEPALIVE_HEADERS_DELAY_MS=${toString gcfg.keepaliveHeadersDelayMs}"
        ] ++ lib.optionals (gcfg.proxyUrl != null) [
          "HTTPS_PROXY=${gcfg.proxyUrl}"
          "HTTP_PROXY=${gcfg.proxyUrl}"
        ];
      };
    };

    systemd.user.services.gemini-gateway-rollover = {
      description = "Zero-downtime rollover reconciler for Gemini App2API Gateway";
      after = [ "gemini-gateway.service" "gemini-gateway-proxy.service" ];
      unitConfig.ConditionUser = cfg.user;
      serviceConfig = {
        Type = "oneshot";
        OOMPolicy = "continue";
        ExecStart = "${pkgs.python3}/bin/python3 ${rolloverScript} --user --unit gemini-gateway.service --desired-id-file /etc/gemini-gateway/desired-unit-id --running-id-file ${lib.escapeShellArg gcfg.dataDir}/.running-unit-id --control-port ${toString gcfg.controlPort} --core-port ${toString gcfg.backendPort} --web-port ${toString gcfg.backendPort} --health-url http://127.0.0.1:${toString gcfg.backendPort}/health --on-complete-marker ${lib.escapeShellArg gcfg.dataDir}/auto-pool-rollover-marker";
      };
    };

    systemd.user.timers.gemini-gateway-rollover = {
      description = "Periodic zero-downtime rollover check for Gemini App2API Gateway";
      wantedBy = [ "timers.target" ];
      unitConfig.ConditionUser = cfg.user;
      timerConfig = {
        OnBootSec = "1min";
        OnUnitInactiveSec = "1min";
        AccuracySec = "10s";
        Unit = "gemini-gateway-rollover.service";
      };
    };
  };
}
