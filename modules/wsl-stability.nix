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
      MemoryHigh = "4800M";
      MemoryMax = "5120M";
      MemorySwapMax = "2G";
    };
    systemd.slices.wsl-workloads-servers.sliceConfig = {
      MemoryHigh = "1792M";
      MemoryMax = "2G";
      MemorySwapMax = "512M";
    };
    systemd.slices.wsl-workloads-builders.sliceConfig = {
      MemoryHigh = "2G";
      MemoryMax = "2560M";
      MemorySwapMax = "512M";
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
      MemoryHigh = "4400M";
      MemoryMax = "4800M";
      MemorySwapMax = "2G";
    };

    systemd.services.code-server.serviceConfig = {
      Slice = "wsl-workloads-servers.slice";
      OOMPolicy = "continue";
    };
    systemd.services.nix-daemon.serviceConfig = {
      Slice = "wsl-workloads-builders.slice";
      MemoryHigh = "2G";
      MemoryMax = "2560M";
      MemorySwapMax = "512M";
      OOMPolicy = "continue";
    };
    systemd.services.nixos-upgrade.serviceConfig = {
      Slice = "wsl-workloads-builders.slice";
      MemoryHigh = "2G";
      MemoryMax = "2560M";
      MemorySwapMax = "512M";
      OOMPolicy = "continue";
    };
    nix.settings.max-jobs = 1;
    nix.settings.cores = 2;

    # WSL owns the DNS tunneling resolver; Linux resolvconf must not replace it.
    networking.resolvconf.enable = lib.mkForce false;
  };
}
