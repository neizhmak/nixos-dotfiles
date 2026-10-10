{ lib, config, ... }:
let
  inherit (lib) mkOption types;
  cfg = config.portable;
in {
  options.portable = {
    user = mkOption { type = types.str; default = "nixos"; };
    hostname = mkOption { type = types.str; default = "nixos"; };
    platform = mkOption { type = types.enum [ "wsl" "native" ]; default = "wsl"; };
    wslDistribution = mkOption { type = types.str; default = "NixOS"; };
    sshPort = mkOption { type = types.port; default = 2222; };
    sshAuthorizedKeys = mkOption { type = types.listOf types.str; default = [ ]; };
    codePort = mkOption { type = types.port; default = 18080; };
    openSciencePort = mkOption { type = types.port; default = 18090; };
    openScienceProxyPort = mkOption { type = types.port; default = 18091; };
    funnelPort = mkOption { type = types.enum [ 443 8443 10000 ]; default = 443; };
    openScienceFunnelPort = mkOption { type = types.nullOr (types.enum [ 443 8443 10000 ]); default = 8443; };
    studioPort = mkOption { type = types.port; default = 18095; };
    studioProxyPort = mkOption { type = types.port; default = 18096; };
    studioFunnelPort = mkOption { type = types.nullOr (types.enum [ 443 8443 10000 ]); default = 10000; };
    studioPasswordFile = mkOption { type = types.str; default = "/home/${cfg.user}/.config/prime-agent-studio/password"; };
    codeConfigFile = mkOption { type = types.str; default = "/home/${cfg.user}/.config/code-server/config.yaml"; };
    openSciencePasswordFile = mkOption { type = types.str; default = "/home/${cfg.user}/.config/openscience/password"; };
    tailscaleAuthKeyFile = mkOption { type = types.str; default = "/var/lib/secrets/tailscale/auth.key"; };
    windowsAutostart = {
      enable = mkOption { type = types.bool; default = cfg.platform == "wsl"; };
      reconcileOnSwitch = mkOption { type = types.bool; default = true; };
    };
  };
  config.assertions = [
    { assertion = builtins.match "[a-z_][a-z0-9_-]*" cfg.user != null; message = "portable.user must be a Linux login name"; }
    { assertion = builtins.substring 0 1 cfg.codeConfigFile == "/"; message = "codeConfigFile is a runtime absolute path, never a Nix source"; }
    { assertion = builtins.substring 0 1 cfg.openSciencePasswordFile == "/"; message = "openSciencePasswordFile is a runtime absolute path"; }
    { assertion = builtins.substring 0 1 cfg.tailscaleAuthKeyFile == "/"; message = "tailscaleAuthKeyFile is a runtime absolute path"; }
    { assertion = builtins.substring 0 1 cfg.studioPasswordFile == "/"; message = "studioPasswordFile is a runtime absolute path"; }
  ];
}
