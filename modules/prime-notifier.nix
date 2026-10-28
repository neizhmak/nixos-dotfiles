{ config, pkgs, lib, ... }:
let
  cfg = config.portable;
  template = ../prime-agent-notifications-template.json;
  primeAgentNotifier = pkgs.writeShellScriptBin "prime-agent-notifier" ''
    exec ${pkgs.python3}/bin/python3 ${../scripts/prime-agent-notifier.py} "$@"
  '';
in {
  options.portable.primeNotifier = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Enable Prime Agent sound and phone notifications service on chat completion.";
    };
  };

  config = lib.mkIf cfg.primeNotifier.enable {
    environment.systemPackages = [ primeAgentNotifier ];

    # Seed notifications.json if not present in ~/.prime/agent
    system.activationScripts.primeAgentNotifications = {
      deps = [ "users" ];
      text = ''
        home=${lib.escapeShellArg config.users.users.${cfg.user}.home}
        if [ ! -e "$home/.prime/agent/notifications.json" ]; then
          ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users "$home/.prime/agent"
          ${pkgs.coreutils}/bin/install -m 0600 -o ${lib.escapeShellArg cfg.user} -g users ${template} "$home/.prime/agent/notifications.json"
        fi
        if [ -d "$home/.pi/agent" ] && [ ! -e "$home/.pi/agent/notifications.json" ]; then
          ln -sf "$home/.prime/agent/notifications.json" "$home/.pi/agent/notifications.json"
        fi
      '';
    };

    # Declarative user systemd service
    systemd.user.services.prime-agent-notifier = {
      description = "Prime Agent & Pi Notification Service (Sound & Phone alerts)";
      wantedBy = [ "default.target" ];
      after = [ "default.target" ];
      unitConfig.ConditionUser = cfg.user;
      serviceConfig = {
        ExecStart = "${primeAgentNotifier}/bin/prime-agent-notifier";
        Restart = "always";
        RestartSec = 3;
        Slice = "prime-workloads.slice";
        Environment = [
          "PATH=/run/wrappers/bin:/run/current-system/sw/bin:/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0:/mnt/c/WINDOWS/system32"
          "HTTPS_PROXY=http://127.0.0.1:10809"
          "HTTP_PROXY=http://127.0.0.1:10809"
          "NO_PROXY=localhost,127.0.0.1,::1"
          "SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
        ];
      };
    };
  };
}
