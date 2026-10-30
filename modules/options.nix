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
    windowsAutostart = {
      enable = mkOption { type = types.bool; default = cfg.platform == "wsl"; };
      reconcileOnSwitch = mkOption { type = types.bool; default = true; };
    };
    piOptchat = {
      packageDir = mkOption {
        type = types.str;
        default = "/home/${cfg.user}/workspaces/pi-optchat";
        description = "Path to pi-optchat workspace fork";
      };
      patchFile = mkOption {
        type = types.path;
        default = ../patches/pi-optchat.patch;
        description = "Resilience and persistence patch for pi-optchat";
      };
    };
    piWeb = {
      enable = mkOption { type = types.bool; default = true; description = "Enable Pi Web UI service"; };
      port = mkOption { type = types.port; default = 30141; description = "Pi Web UI port"; };
      hostname = mkOption { type = types.str; default = "0.0.0.0"; description = "Pi Web UI bind hostname"; };
      packageDir = mkOption {
        type = types.str;
        default = "/home/${cfg.user}/workspaces/pi-web";
        description = "Path to pi-web package or workspace fork";
      };
      allowedHosts = mkOption {
        type = types.listOf types.str;
        default = [ "nixos" "nixos.example.ts.net" "localhost" "127.0.0.1" ];
        description = "Additional allowed Host header names for Pi Web API requests";
      };
      idleTimeoutMs = mkOption {
        type = types.int;
        default = 600000;
        description = "Pi Web session idle timeout in milliseconds (0 disables)";
      };
      upstreamRef = mkOption {
        type = types.str;
        default = "upstream";
        description = "Target upstream git ref / tag / branch to track and patch";
      };
      autoUpdate = mkOption {
        type = types.bool;
        default = false;
        description = "Automatically fetch and patch upstream pi-web on service start";
      };
      patchFile = mkOption {
        type = types.path;
        default = ../patches/pi-web-optchat.patch;
        description = "OptChat integration patch file for pi-web";
      };
    };
  };
  config.assertions = [
    { assertion = builtins.match "[a-z_][a-z0-9_-]*" cfg.user != null; message = "portable.user must be a Linux login name"; }
    { assertion = builtins.substring 0 1 cfg.codeConfigFile == "/"; message = "codeConfigFile is a runtime absolute path, never a Nix source"; }
    { assertion = builtins.substring 0 1 cfg.tailscaleAuthKeyFile == "/"; message = "tailscaleAuthKeyFile is a runtime absolute path"; }
  ];
}
