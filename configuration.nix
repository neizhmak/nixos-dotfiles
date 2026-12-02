{ config, lib, pkgs, inputs ? null, ... }:
let
  cfg = config.portable;
in {
  imports = [
    ./host.nix
    ./modules/options.nix
    ./modules/code-server.nix
    ./modules/tailscale.nix
    ./modules/remote-access.nix
    ./modules/prime-settings.nix
    ./modules/prime-notifier.nix
    ./spec-kit/module.nix
    ./modules/windows-autostart.nix
    ./modules/wsl-stability.nix
    ./modules/resource-tuning.nix
    ./modules/codex-plan.nix
    ./prime-agent.nix
    ./modules/pi.nix
    ./pkgs/pi-stack/module.nix
    ./modules/antigravity-relay.nix
    ./modules/deepseek-balancer.nix
  ]
  ++ lib.optional (inputs == null && builtins.pathExists ./sources.nix) ((import ./sources.nix).nixosWsl + "/modules")
  ++ lib.optional (builtins.pathExists ./hardware-configuration.nix) ./hardware-configuration.nix;

  nixpkgs.overlays = [
    (import ./pkgs/pi-stack/pi-coding-agent-overlay.nix { inherit inputs; })
  ];

  system.stateVersion = "26.05";
  networking.hostName = cfg.hostname;
  
  nix.settings = {
    experimental-features = [ "nix-command" "flakes" ];
    trusted-users = [ "root" "@wheel" ];
    substituters = [
      "https://mirrors.tuna.tsinghua.edu.cn/nix-channels/store"
      "https://mirror.sjtu.edu.cn/nix-channels/store"
      "https://mirrors.ustc.edu.cn/nix-channels/store"
      "https://cache.nixos.org/"
    ];
    trusted-public-keys = [
      "cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY="
    ];
    connect-timeout = 3;
    fallback = true;
  };

  system.autoUpgrade = {
    enable = true;
    flake = "/etc/nixos#nixos";
    flags = [
      "--recreate-lock-file"
      "--commit-lock-file"
    ];
    dates = "daily";
    allowReboot = false;
  };

  users.users.${cfg.user} = {
    isNormalUser = true;
    extraGroups = [ "wheel" "docker" ];
    openssh.authorizedKeys.keys = cfg.sshAuthorizedKeys;
  };
  programs.tmux.enable = true;
  programs.nix-ld.enable = true;
  virtualisation.docker = {
    enable = true;
    autoPrune.enable = true;
  };

  # WSL is a distinct deployment profile. Do not change global .wslconfig.
  wsl = lib.mkIf (cfg.platform == "wsl") {
    enable = true;
    defaultUser = cfg.user;
    wslConf.network.generateResolvConf = true;
  };
  environment.systemPackages = [ pkgs.go ];
  networking.firewall.enable = lib.mkIf (cfg.platform == "wsl") false;
}
