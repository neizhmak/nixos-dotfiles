{ config, pkgs, lib, ... }:
let
  cfg = config.portable;
  seed = ../prime-agent-settings.json;
  proxyTemplate = ../cliproxyapi-template.json;
  modelsSeed = ../prime-agent-models.json;
  extensionSeed = ../prime-agent-extensions;
in {
  system.activationScripts.primeAgentInitialSettings = {
    deps = [ "users" ];
    text = ''
      home=${lib.escapeShellArg config.users.users.${cfg.user}.home}
      if [ ! -e "$home/.prime/agent/settings.json" ]; then
        ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users "$home/.prime/agent"
        ${pkgs.coreutils}/bin/install -m 0600 -o ${lib.escapeShellArg cfg.user} -g users ${seed} "$home/.prime/agent/settings.json"
      fi
      if [ ! -e "$home/.prime/agent/cliproxyapi.json" ]; then
        ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users "$home/.prime/agent"
        ${pkgs.coreutils}/bin/install -m 0600 -o ${lib.escapeShellArg cfg.user} -g users ${proxyTemplate} "$home/.prime/agent/cliproxyapi.json"
      fi
      if [ ! -e "$home/.prime/agent/models.json" ]; then
        ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users "$home/.prime/agent"
        ${pkgs.coreutils}/bin/install -m 0600 -o ${lib.escapeShellArg cfg.user} -g users ${modelsSeed} "$home/.prime/agent/models.json"
      fi
      ${lib.concatMapStringsSep "\n" (name: ''
        if [ ! -e "$home/.prime/agent/extensions/${name}" ]; then
          ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users "$home/.prime/agent/extensions"
          ${pkgs.coreutils}/bin/install -m 0644 -o ${lib.escapeShellArg cfg.user} -g users ${extensionSeed}/${name} "$home/.prime/agent/extensions/${name}"
        fi
      '') (builtins.attrNames (builtins.readDir extensionSeed))}
    '';
  };
}
