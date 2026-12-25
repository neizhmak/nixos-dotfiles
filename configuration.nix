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
    ./modules/resource-tuning.nix
    ./modules/freehand.nix
    ./modules/easycliproxyapi.nix
    ./modules/antigravity-relay.nix
    ./modules/gemini-gateway.nix
    ./pkgs/pi-stack/module.nix
    ./modules/system-update.nix
  ]
  ++ lib.optional (builtins.pathExists ./hardware-configuration.nix) ./hardware-configuration.nix;

  nixpkgs.overlays = [
    (import ./pkgs/pi-stack/pi-coding-agent-overlay.nix)
  ];

  system.stateVersion = "26.05";
  networking.hostName = cfg.hostname;

  nix.settings = {
    experimental-features = [ "nix-command" "flakes" ];
    trusted-users = [ "root" "@wheel" ];
    substituters = [
      "https://cache.nixos.org/"
      "https://mirrors.tuna.tsinghua.edu.cn/nix-channels/store"
      "https://mirrors.ustc.edu.cn/nix-channels/store"
      "https://mirror.sjtu.edu.cn/nix-channels/store"
    ];
    trusted-public-keys = [
      "cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY="
    ];
    connect-timeout = 3;
    fallback = true;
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


  environment.systemPackages = with pkgs; [ go jq ripgrep fd xonsh ];
  services.pi-stack.enable = true;
}
