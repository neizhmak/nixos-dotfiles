{ config, pkgs, lib, ... }:
let
  cfg = config.portable;
  relayScript = ../scripts/antigravity-relay.mjs;
in {
  options.portable.antigravityRelay = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Enable local Antigravity Smart-Relay proxy daemon with automatic health checks and failover.";
    };
    port = lib.mkOption {
      type = lib.types.port;
      default = 18445;
      description = "Port to listen on for HTTP CONNECT proxy.";
    };
  };

  config = lib.mkIf (cfg.antigravityRelay.enable or true) {
    systemd.services.antigravity-relay = {
      description = "Antigravity Smart-Relay Proxy Daemon";
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" ];
      serviceConfig = {
        ExecStart = "${pkgs.nodejs}/bin/node ${relayScript}";
        Restart = "always";
        RestartSec = 3;
        User = cfg.user;
        Group = "users";
        Environment = [
          "RELAY_PORT=${toString (cfg.antigravityRelay.port or 18445)}"
          "SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
        ];
      };
    };
  };
}
