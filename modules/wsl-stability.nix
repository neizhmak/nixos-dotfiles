{ config, lib, pkgs, ... }:
let
  cfg = config.portable;
in {
  config = lib.mkIf (cfg.platform == "wsl") {
    # Never stop WSL init/session relays because an interactive child hit OOM.
    systemd.units."init.scope" = {
      overrideStrategy = "asDropin";
      text = "[Scope]\nOOMPolicy=continue\n";
    };

    # Current WSL account UID. Preserve the systemd user template/delegation.
    systemd.services."user@1000" = {
      overrideStrategy = "asDropin";
      serviceConfig = {
        OOMPolicy = "continue";
      };
    };
    users.users.${cfg.user}.linger = true;

    systemd.services.code-server.serviceConfig = {
      OOMPolicy = "continue";
    };
    systemd.services.nix-daemon.serviceConfig = {
      OOMPolicy = "continue";
    };
    systemd.services.nixos-upgrade.serviceConfig = {
      OOMPolicy = "continue";
    };

    # Dynamic system-wide early OOM prevention:
    # Instead of freezing in kernel livelocks via MemoryHigh,
    # terminate runaway build/compiler hogs when RAM+swap are near exhaustion (<4%),
    # while protecting system services and interactive shells.
    services.earlyoom = {
      enable = true;
      enableNotifications = false;
      freeMemThreshold = 4;
      freeSwapThreshold = 4;
      extraArgs = [
        "-g"
        "--prefer" "(^|/)(rustc|cargo|next-build|node|npm|webpack|esbuild|tsc)$"
        "--avoid" "(^|/)(systemd|init|login|sshd|tailscaled|pi-web|code-server|bash|zsh|xonsh)$"
      ];
    };

    # Allow Nix to utilize all available CPU cores when needed without throttling,
    # relying on nix-daemon's default low priority (Nice=19) to prevent interactive starvation.
    nix.settings.max-jobs = lib.mkDefault "auto";
    nix.settings.cores = lib.mkDefault 0;

    # WSL owns the DNS tunneling resolver; Linux resolvconf must not replace it.
    networking.resolvconf.enable = lib.mkForce false;
  };
}

