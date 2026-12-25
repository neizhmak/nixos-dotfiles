{ config, lib, ... }:
let
  cfg = config.portable;
in {
  imports = [
    ./windows-autostart.nix
    ./wsl-stability.nix
    ./wsl-tuning.nix
    ./agent-browser.nix
  ];

  config = lib.mkIf (cfg.platform == "wsl") {
    # WSL is a distinct deployment profile. Do not change global .wslconfig.
    wsl = {
      enable = true;
      defaultUser = cfg.user;
      wslConf.network.generateResolvConf = true;
    };
    networking.firewall.enable = false;
    portable.proxyUrl = lib.mkDefault "http://127.0.0.1:10809";
    portable.agentBrowser.proxyServer = lib.mkDefault cfg.proxyUrl;
  };
}
