{ config, lib, pkgs, ... }:
{
  # 1. Systemd journald resource bounding: prevent log file and memory buffer bloat
  services.journald.settings.Journal = {
    SystemMaxUse = "100M";
    RuntimeMaxUse = "32M";
    MaxRetentionSec = "1month";
  };

  # 2. Storage reclamation: periodic ext4 TRIM
  services.fstrim.enable = true;
  systemd.services.fstrim.unitConfig.ConditionVirtualization = "";
  systemd.timers.fstrim.unitConfig.ConditionVirtualization = "";

  # 3. Disable unused background logrotate and coredump storage
  services.logrotate.enable = false;
  systemd.coredump.enable = false;

  # 4. Disable unneeded documentation generation to save disk space and build time
  documentation = {
    enable = false;
    doc.enable = false;
    info.enable = false;
    nixos.enable = false;
  };

  # Disable unneeded sound theme
  xdg.sounds.enable = false;

  # 5. Nix store periodic optimisation and automatic garbage collection
  nix = {
    settings = {
      auto-optimise-store = false;
    };
    optimise = {
      automatic = true;
      dates = [ "weekly" ];
    };
    gc = {
      automatic = true;
      dates = "daily";
      options = "--delete-older-than 3d";
    };
  };
}
