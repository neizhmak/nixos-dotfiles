{ config, lib, pkgs, ... }:
let
  cfg = config.portable;
  python = pkgs.python3.withPackages (p: [
    (p.pyyaml.override { libyaml = null; })
  ]);
  credentials = pkgs.writeText "nixos-credentials.py" (builtins.readFile ../scripts/credentials.py);
  secretsCLI = pkgs.writeShellScriptBin "nixos-secrets" ''
    exec ${python}/bin/python3 ${credentials} --config ${lib.escapeShellArg cfg.codeConfigFile} --key-file ${lib.escapeShellArg cfg.tailscaleAuthKeyFile} --openscience-password-file ${lib.escapeShellArg cfg.openSciencePasswordFile} --studio-password-file ${lib.escapeShellArg cfg.studioPasswordFile} --port ${toString cfg.codePort} "$@"
  '';
in {
  environment.systemPackages = [ secretsCLI ];
  services.code-server = {
    enable = true;
    user = cfg.user;
    group = "users";
    host = "127.0.0.1";
    port = cfg.codePort;
    auth = "password";
    # A runtime string: the secret is NOT read into /nix/store.
    extraArguments = [ "--config" cfg.codeConfigFile ];
    disableTelemetry = true;
    disableUpdateCheck = true;
  };
  systemd.services.code-server.preStart = ''
    ${python}/bin/python3 ${credentials} --config ${lib.escapeShellArg cfg.codeConfigFile} --key-file ${lib.escapeShellArg cfg.tailscaleAuthKeyFile} --openscience-password-file ${lib.escapeShellArg cfg.openSciencePasswordFile} --studio-password-file ${lib.escapeShellArg cfg.studioPasswordFile} --port ${toString cfg.codePort} ensure-code
  '';
}
