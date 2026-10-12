{ config, lib, pkgs, ... }:
let
  cfg = config.portable;
  specKit = import ./spec-kit-package.nix { inherit lib pkgs; };
  resources = import ./resources.nix { inherit lib pkgs specKit; };
  oldWorkflows = [
    "analyze" "checklist" "clarify" "constitution" "converge"
    "implement" "plan" "specify" "tasks" "taskstoissues"
  ];
  oldLinks = [ "skills/spec-kit" "AGENTS.md" ]
    ++ map (name: "skills/speckit-${name}") oldWorkflows
    ++ map (name: "prompts/speckit.${name}.md") oldWorkflows;
in {
  environment.systemPackages = [ specKit ];
  environment.etc."prime-agent/spec-kit".source = resources;

  system.activationScripts.primeAgentSpecKit = {
    deps = [ "users" "etc" ];
    text = ''
      home=${lib.escapeShellArg config.users.users.${cfg.user}.home}
      ${lib.concatMapStringsSep "\n" (name: ''
        dest="$home/.prime/agent/${name}"
        target="/etc/prime-agent/spec-kit/${name}"
        if [ -L "$dest" ] && [ "$(${pkgs.coreutils}/bin/readlink "$dest")" = "$target" ]; then
          ${pkgs.coreutils}/bin/rm -- "$dest"
        fi
      '') oldLinks}
      agent_dir="''${PRIME_AGENT_CODING_AGENT_DIR:-$home/.prime/agent}"
      if ! ${pkgs.util-linux}/bin/runuser -u ${lib.escapeShellArg cfg.user} -- \
        ${pkgs.python313}/bin/python3 ${./install-shell-prefix.py} "$agent_dir/settings.json"; then
        echo "Spec Kit: !init was not configured; existing settings were preserved" >&2
      fi
    '';
  };
}
