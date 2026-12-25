{ config, pkgs, lib, ... }:
let
  cfg = config.portable;
  manifest = pkgs.writeText "portable-windows-task.json" (builtins.toJSON {
    Distribution = cfg.wslDistribution;
    LinuxUser = cfg.user;
  });
  apply = pkgs.writeShellScriptBin "nixos-windows-autostart" ''
    exec ${pkgs.python3}/bin/python3 ${../../scripts/wsl/windows-task-apply.py} \
      --manifest ${manifest} \
      --installer ${../../scripts/wsl/windows-install.ps1} \
      --runner ${../../scripts/wsl/windows-runner.ps1} \
      --elevator ${../../scripts/wsl/windows-elevate.ps1} "$@"
  '';
in {
  config = lib.mkIf (cfg.platform == "wsl" && cfg.windowsAutostart.enable) {
    # These contain a socket path and distro name, not credentials. Capture the
    # Windows owner before UAC; never elevate headless activation.
    security.sudo.extraConfig = ''
      Defaults env_keep += "WSL_INTEROP WSL_DISTRO_NAME"
    '';
    environment.systemPackages = [ apply ];
    environment.etc = {
      "portable-nixos/windows/task.json".source = manifest;
      "portable-nixos/windows/install.ps1".source = ../../scripts/wsl/windows-install.ps1;
      "portable-nixos/windows/runner.ps1".source = ../../scripts/wsl/windows-runner.ps1;
      "portable-nixos/windows/elevate.ps1".source = ../../scripts/wsl/windows-elevate.ps1;
    };

    # Generic systemd-binfmt start/stop can clear ALL shared rules. This narrow
    # helper adds only missing WSLInterop and never unregisters anything.
    systemd.services.portable-wsl-interop = {
      description = "Ensure only the missing native WSL executable handler";
      after = [ "local-fs.target" "systemd-binfmt.service" ];
      wantedBy = [ "multi-user.target" ];
      unitConfig.ConditionPathExists = [ "/init" "/proc/sys/fs/binfmt_misc/register" ];
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${apply}/bin/nixos-windows-autostart --ensure-interop";
        TimeoutStartSec = 10;
      };
      # Deliberately no ExecStop, restart loop, or global binfmt cleanup.
    };

    system.activationScripts.portableWindowsAutostart = lib.mkIf cfg.windowsAutostart.reconcileOnSwitch {
      deps = [ "etc" ];
      supportsDryActivation = false;
      text = ''
        if [ "''${NIXOS_ACTION:-}" = switch ] && [ -n "''${WSL_INTEROP:-}" ] && [ -S "$WSL_INTEROP" ]; then
          # Best effort only. Do not keep activation open, create a new task,
          # request UAC, or stop/restart a Running keepalive.
          ${pkgs.systemd}/bin/systemd-run --quiet --collect --no-block \
            --unit="portable-windows-task-$(${pkgs.coreutils}/bin/date +%s%N)" \
            --property=Type=oneshot --property=TimeoutStartSec=50 \
            --setenv="WSL_INTEROP=$WSL_INTEROP" \
            --setenv=${lib.escapeShellArg "WSL_DISTRO_NAME=${cfg.wslDistribution}"} \
            ${apply}/bin/nixos-windows-autostart --apply --no-elevate --existing-only \
            || echo "Windows task check pending. Run nixos-windows-autostart --check in the owner WSL session."
        else
          echo "Windows task: no owner interop session. Use nixos-windows-autostart --check or --apply."
        fi
      '';
    };
  };
}
