{ config, pkgs, lib, ... }:
let
  cfg = config.portable;
  rcfg = cfg.antigravityRelay;
  relayScript = ../scripts/antigravity-relay.mjs;
  winSyncPs1 = ../scripts/wsl/sync-windows-hosts.ps1;
  defaultDomains = [
    "daily-cloudcode-pa.googleapis.com"
    "cloudcode-pa.googleapis.com"
    "generativelanguage.googleapis.com"
    "alkalimakersuite-pa.clients6.google.com"
    "aistudio.google.com"
    "gemini.google.com"
    "robinfrontend-pa.googleapis.com"
    "push.clients6.google.com"
    "waa-pa.clients6.google.com"
    "webchannel-alkalimakersuite-pa.clients6.google.com"
    "alkalimakersuiteapplets.pa.clients6.google.com"
    "clients6.google.com"
    "people-pa.clients6.google.com"
    "feedback-pa.clients6.google.com"
    "geminiweb-pa.clients6.google.com"
    "aicode.googleapis.com"
    "aiplatform.googleapis.com"
    "ai.google.dev"
    "chatgpt.com"
    "api.openai.com"
    "auth.openai.com"
    "platform.openai.com"
    "api.anthropic.com"
  ];
  domainsArg = lib.concatStringsSep "," rcfg.domains;
  syncWinHosts = pkgs.writeShellScriptBin "sync-ai-windows-hosts" ''
    set -eu
    mode="''${1:---check}"
    ps="/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
    win_temp="$("$ps" -NoProfile -Command '[IO.Path]::GetTempPath()' | tr -d '\r')"
    wsl_temp="$(/bin/wslpath -u "$win_temp")"
    tmp_ps="$(mktemp "$wsl_temp/nixos-sync-hosts-XXXXXX.ps1")"
    trap 'rm -f "$tmp_ps"' EXIT
    cp ${winSyncPs1} "$tmp_ps"
    win_ps="$(/bin/wslpath -w "$tmp_ps")"
    case "$mode" in
      --check)
        "$ps" -NoProfile -ExecutionPolicy Bypass -File "$win_ps" \
          -Domains ${lib.escapeShellArg domainsArg} -Check
        ;;
      --apply)
        "$ps" -NoProfile -ExecutionPolicy Bypass -File "$win_ps" \
          -Domains ${lib.escapeShellArg domainsArg} -Elevate
        ;;
      *)
        echo "Usage: sync-ai-windows-hosts [--check|--apply]" >&2
        exit 2
        ;;
    esac
  '';
in {
  options.portable.antigravityRelay = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Enable local Antigravity Smart-Relay TCP pass-through balancer on port 443.";
    };
    port = lib.mkOption {
      type = lib.types.port;
      default = 443;
      description = "Port to listen on for transparent TCP pass-through.";
    };
    domains = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = defaultDomains;
      description = "AI service hostnames mapped to 127.0.0.1 for local SNI SmartRelay routing.";
    };
  };

  config = lib.mkIf (rcfg.enable or true) {
    environment.systemPackages = lib.optionals (cfg.platform == "wsl") [ syncWinHosts ];

    systemd.services.antigravity-relay = {
      description = "Antigravity Smart-Relay TCP Balancer";
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" ];
      unitConfig.StartLimitIntervalSec = 0;
      serviceConfig = {
        ExecStart = "${pkgs.nodejs}/bin/node ${relayScript}";
        Restart = "always";
        RestartSec = 2;
        OOMPolicy = "continue";
        User = cfg.user;
        Group = "users";
        AmbientCapabilities = [ "CAP_NET_BIND_SERVICE" ];
        CapabilityBoundingSet = [ "CAP_NET_BIND_SERVICE" ];
        Environment = [
          "RELAY_PORT=${toString (rcfg.port or 443)}"
          "SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
        ];
      };
    };
  };
}
