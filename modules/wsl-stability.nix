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

    # One shared ceiling keeps the guest runtime/network outside workload OOM.
    # All child budgets below share this ceiling; they do not add together.
    systemd.slices.wsl-workloads.sliceConfig = {
      MemoryAccounting = true;
      MemoryMax = "5400M";
      MemorySwapMax = "4G";
    };
    systemd.slices.wsl-workloads-servers.sliceConfig = {
      MemoryAccounting = true;
      MemoryHigh = "1792M";
      MemoryMax = "2G";
      MemorySwapMax = "512M";
    };
    systemd.slices.wsl-workloads-builders.sliceConfig = {
      MemoryAccounting = true;
      MemoryMax = "4G";
      MemorySwapMax = "2G";
    };

    # Current WSL account UID. Preserve the systemd user template/delegation.
    systemd.services."user@1000" = {
      overrideStrategy = "asDropin";
      serviceConfig = {
        Slice = "wsl-workloads.slice";
        OOMPolicy = "continue";
      };
    };
    users.users.${cfg.user}.linger = true;
    systemd.user.slices.prime-workloads.sliceConfig = {
      MemoryAccounting = true;
      MemoryMax = "5120M";
      MemorySwapMax = "4G";
    };

    systemd.services.code-server.serviceConfig = {
      Slice = "wsl-workloads-servers.slice";
      OOMPolicy = "continue";
    };
    systemd.services.nix-daemon.serviceConfig = {
      Slice = "wsl-workloads-builders.slice";
      OOMPolicy = "continue";
    };
    systemd.services.nixos-upgrade.serviceConfig = {
      Slice = "wsl-workloads-builders.slice";
      OOMPolicy = "continue";
    };

    # Allow Nix to utilize all available CPU cores when needed without throttling,
    # relying on nix-daemon's default low priority (Nice=19) to prevent interactive starvation.
    nix.settings.max-jobs = lib.mkDefault "auto";
    nix.settings.cores = lib.mkDefault 0;

    # WSL owns the DNS tunneling resolver; Linux resolvconf must not replace it.
    networking.resolvconf.enable = lib.mkForce false;
  };
}
