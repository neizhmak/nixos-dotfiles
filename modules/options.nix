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
    funnelPort = mkOption { type = types.enum [ 443 8443 10000 ]; default = 443; };
    codeConfigFile = mkOption { type = types.str; default = "/home/${cfg.user}/.config/code-server/config.yaml"; };
    tailscaleAuthKeyFile = mkOption { type = types.str; default = "/var/lib/secrets/tailscale/auth.key"; };
    proxyUrl = mkOption {
      type = types.nullOr types.str;
      default = null;
      description = "Optional outbound HTTP/HTTPS proxy URL for services (set automatically in modules/wsl/default.nix for WSL).";
    };
    windowsAutostart = {
      enable = mkOption { type = types.bool; default = cfg.platform == "wsl"; };
      reconcileOnSwitch = mkOption { type = types.bool; default = true; };
    };
  };
  config.assertions = [
    { assertion = builtins.match "[a-z_][a-z0-9_-]*" cfg.user != null; message = "portable.user must be a Linux login name"; }
    { assertion = builtins.substring 0 1 cfg.codeConfigFile == "/"; message = "codeConfigFile is a runtime absolute path, never a Nix source"; }
    { assertion = builtins.substring 0 1 cfg.tailscaleAuthKeyFile == "/"; message = "tailscaleAuthKeyFile is a runtime absolute path"; }
  ];
}
