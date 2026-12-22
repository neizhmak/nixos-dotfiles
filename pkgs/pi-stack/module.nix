{ config, lib, pkgs, ... }:

let
  inherit (lib) mkOption types mkIf;
  cfg = config.services.pi-stack;

  cliproxyProvider = pkgs.callPackage ../pi-cliproxyapi-provider {};
  exaCli = pkgs.callPackage ../exa-cli.nix {};
  imgRead = pkgs.callPackage ../img-read.nix {};

  agentBrowserSkill = pkgs.runCommand "agent-browser-skill" {} ''
    mkdir -p "$out"
    HOME="$(mktemp -d)" "${pkgs.agent-browser}/bin/agent-browser" --help > help.txt
    ${pkgs.python3}/bin/python3 - << 'PYEOF' > "$out/SKILL.md"
import json
from pathlib import Path

lines = Path("help.txt").read_text(encoding="utf-8").splitlines()
desc_lines = []
body_start = 0
for i, line in enumerate(lines):
    s = line.strip()
    if s:
        desc_lines.append(s)
    if s.startswith("Usage:"):
        if s == "Usage:" and i + 1 < len(lines) and lines[i + 1].strip():
            desc_lines.append(lines[i + 1].strip())
            body_start = i + 2
        else:
            body_start = i + 1
        break
desc = " ".join(desc_lines) if desc_lines else "agent-browser CLI"
body = "\n".join(lines[body_start:]).strip()
print("---")
print("name: agent-browser")
print(f"description: {json.dumps(desc, ensure_ascii=False)}")
print("allowed-tools: Bash(agent-browser:*)")
print("hidden: true")
print("---")
print()
print(body)
PYEOF
  '';

  defaultBasePackage = pkgs.callPackage ./. {};
  defaultWrappedPackage = pkgs.callPackage ./wrapped.nix {
    piStack = cfg.package;
    inherit cliproxyProvider;
    appendBriefExtension =
      if builtins.pathExists ../../prime-agent-extensions/append-brief.ts
      then ../../prime-agent-extensions/append-brief.ts
      else null;
    defaultTimeoutExtension =
      if builtins.pathExists ../../prime-agent-extensions/default-timeout.ts
      then ../../prime-agent-extensions/default-timeout.ts
      else null;
    xonshToolExtension =
      if builtins.pathExists ../../prime-agent-extensions/xonsh-tool.ts
      then ../../prime-agent-extensions/xonsh-tool.ts
      else null;
    autoContinueExtension =
      if builtins.pathExists ../../prime-agent-extensions/auto-continue.ts
      then ../../prime-agent-extensions/auto-continue.ts
      else null;
    cliproxyTemplate =
      if builtins.pathExists ../../cliproxyapi-template.json
      then ../../cliproxyapi-template.json
      else null;
  };
in {
  options.services.pi-stack = {
    enable = mkOption {
      type = types.bool;
      default = true;
      description = "Enable Pi Stack Service (pure Pi Web + EasyCLIProxyAPI + OptChat core branch memory)";
    };

    package = mkOption {
      type = types.package;
      default = defaultBasePackage;
      description = "The base pi-stack package.";
    };

    wrappedPackage = mkOption {
      type = types.package;
      default = defaultWrappedPackage;
      description = "The wrapped pi-stack package with EasyCLIProxyAPI and OptChat branch memory.";
    };

    user = mkOption {
      type = types.str;
      default = if config.portable ? user then config.portable.user else "nixos";
      description = "User account under which pi-stack runs.";
    };

    group = mkOption {
      type = types.str;
      default = "users";
      description = "Group under which pi-stack runs.";
    };

    port = mkOption {
      type = types.port;
      default = 30141;
      description = "Port for pure Pi Web UI.";
    };

    hostname = mkOption {
      type = types.str;
      default = "127.0.0.1";
      description = "Host interface to bind Pi Web UI.";
    };

    openFirewall = mkOption {
      type = types.bool;
      default = false;
      description = "Open Pi Web port in firewall.";
    };
  };

  config = mkIf cfg.enable {
    environment.systemPackages = [
      cfg.wrappedPackage
      cfg.package
      exaCli
      imgRead
    ];

    networking.firewall.allowedTCPPorts = mkIf cfg.openFirewall [ cfg.port ];

    systemd.services.pi-stack = {
      description = "Pi Stack Service (Pure Pi Web + EasyCLIProxyAPI + OptChat Core Branch Memory)";
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" "tailscaled.service" "easycliproxyapi-proxy.socket" ];
      wants = [ "tailscaled.service" ];
      path = [
        pkgs.nodejs_24
        pkgs.xonsh
        pkgs.bash
        pkgs.jq
        pkgs.git
        pkgs.ripgrep
        pkgs.fd
        pkgs.coreutils
        pkgs.agent-browser
        exaCli
        imgRead
      ];
      environment = {
        HOME = "/home/${cfg.user}";
        USER = cfg.user;
        PORT = toString cfg.port;
        PI_WEB_HOSTNAME = cfg.hostname;
        PI_CODING_AGENT_DIR = "/home/${cfg.user}/.pi/agent";
        PI_WEB_NO_OPEN = "1";
        NO_PROXY = "localhost,127.0.0.1,::1,100.*,192.168.*";
        no_proxy = "localhost,127.0.0.1,::1,100.*,192.168.*";
        SSL_CERT_FILE = "/etc/ssl/certs/ca-bundle.crt";
      };
      serviceConfig = {
        Type = "simple";
        User = cfg.user;
        Group = cfg.group;
        WorkingDirectory = "/home/${cfg.user}";
        Restart = "always";
        RestartSec = 5;
        OOMPolicy = "continue";
        ExecStart = "${cfg.wrappedPackage}/bin/pi-stack";
      };
    };

    system.activationScripts.piStackAgentBrowserSkill = {
      deps = [ "users" ];
      text = ''
        home=${lib.escapeShellArg config.users.users.${cfg.user}.home}
        skills_dir="$home/.pi/agent/skills"
        ${pkgs.coreutils}/bin/install -d -m 0755 -o ${lib.escapeShellArg cfg.user} -g users "$skills_dir"
        ${pkgs.coreutils}/bin/ln -sfn "${agentBrowserSkill}" "$skills_dir/agent-browser"
        ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$skills_dir/agent-browser"
        ${pkgs.coreutils}/bin/install -d -m 0755 -o ${lib.escapeShellArg cfg.user} -g users "$skills_dir/exa"
        ${pkgs.coreutils}/bin/ln -sfn "${exaCli}/share/exa-cli/SKILL.md" "$skills_dir/exa/SKILL.md"
        ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$skills_dir/exa/SKILL.md"
        ${pkgs.coreutils}/bin/install -d -m 0755 -o ${lib.escapeShellArg cfg.user} -g users "$skills_dir/img-read"
        ${pkgs.coreutils}/bin/ln -sfn "${imgRead}/share/img-read/SKILL.md" "$skills_dir/img-read/SKILL.md"
        ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$skills_dir/img-read/SKILL.md"
      '';
    };

    systemd.user.services.optchat-cache-gc = {
      description = "Garbage-collect orphaned OptChat Merkle cache entries (preserves all live chats, branches, and forks)";
      environment = {
        HOME = "/home/${cfg.user}";
        PI_CODING_AGENT_DIR = "/home/${cfg.user}/.pi/agent";
      };
      serviceConfig = {
        Type = "oneshot";
        Nice = 10;
        ExecStart = "${cfg.package.optchatBranchMemory}/bin/optchat-cache-gc";
      };
    };

    systemd.user.timers.optchat-cache-gc = {
      description = "Daily OptChat Merkle cache garbage collection";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = "daily";
        RandomizedDelaySec = "30m";
        Persistent = true;
        Unit = "optchat-cache-gc.service";
      };
    };
  };
}
