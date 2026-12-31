{ config, lib, pkgs, ... }:

let
  inherit (lib) mkOption types mkIf;
  cfg = config.services.pi-stack;

  exaCli = pkgs.callPackage ./exa-cli.nix { proxyUrl = config.portable.proxyUrl or null; };
  imgRead = pkgs.callPackage ./img-read.nix {};
  reaPkg = pkgs.callPackage ./rea.nix { proxyUrl = config.portable.proxyUrl or null; };
  piCodingAgentPkg = pkgs.callPackage ./pi-coding-agent {};
  ancuBuild = pkgs.callPackage ./ancu-build.nix {
    inherit exaCli imgRead agentBrowserSkill;
    rea = reaPkg;
    pi-coding-agent = piCodingAgentPkg;
    optchatBranchMemory = cfg.package.optchatBranchMemory;
    extraExtensions = builtins.attrValues cfg.extraExtensions;
    defaultModel = cfg.defaultModel;
  };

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

  baseDefaultSettings = {
    transport = "sse";
    defaultTools = [ "bash" "date" "zoom" ];
    codemode = { mode = "off"; };
    compaction = { enabled = false; };
    retry = {
      enabled = false;
      maxRetries = 0;
      baseDelayMs = 2000;
      maxAgentDelayMs = 30000;
      provider = { timeoutMs = 3600000; };
    };
  };

  settingsHelper = ../../scripts/pi-stack-settings.py;
  effectiveDefaultSettings = lib.recursiveUpdate (lib.recursiveUpdate baseDefaultSettings cfg.defaultSettings) cfg.managedSettings;
  defaultSettingsFile = pkgs.writeText "pi-stack-default-settings.json" (builtins.toJSON effectiveDefaultSettings);
  managedSettingsFile = pkgs.writeText "pi-stack-managed-settings.json" (builtins.toJSON cfg.managedSettings);

  defaultBasePackage = pkgs.callPackage ./. {};
  defaultWrappedPackage = pkgs.callPackage ./wrapped.nix {
    piStack = cfg.package;
    extraExtensions = cfg.extraExtensions;
    extraConfigFiles = cfg.extraConfigFiles;
    defaultSettings = effectiveDefaultSettings;
    managedSettings = cfg.managedSettings;
    inherit settingsHelper;
    appendBriefExtension =
      if builtins.pathExists ./extensions/append-brief.ts
      then ./extensions/append-brief.ts
      else null;
    defaultTimeoutExtension =
      if builtins.pathExists ./extensions/default-timeout.ts
      then ./extensions/default-timeout.ts
      else null;
    bashToolExtension =
      if builtins.pathExists ./extensions/bash-tool.ts
      then ./extensions/bash-tool.ts
      else null;
    autoContinueExtension =
      if builtins.pathExists ./extensions/auto-continue.ts
      then ./extensions/auto-continue.ts
      else null;
    goalExtension =
      if builtins.pathExists ./extensions/goal.ts
      then ./extensions/goal.ts
      else null;
  };
  piRefreshModels = pkgs.writeShellScriptBin "pi-refresh-models" ''
    set -euo pipefail
    agent_dir="''${PI_CODING_AGENT_DIR:-/home/${cfg.user}/.pi/agent}"
    port="${toString cfg.port}"
    host="${cfg.hostname}"
    ${lib.concatMapStringsSep "\n" (fname: ''
      cache_file="$agent_dir/${fname}"
      if [ -f "$cache_file" ]; then
        rm -f "$cache_file"
        echo "Removed stale model cache: $cache_file"
      fi
    '') cfg.refreshCacheFiles}
    resp="$(${pkgs.curl}/bin/curl -sf -m 20 -X POST \
      -H "Host: $host:$port" \
      -H "Origin: http://$host:$port" \
      -H "Content-Type: application/json" \
      -d '{}' \
      "http://$host:$port/api/models/refresh" 2>&1 || true)"
    if [ -n "$resp" ]; then
      echo "pi-web refresh response: $resp"
    else
      echo "Note: pi-web refresh endpoint did not respond; restarting pi-stack.service may be needed."
    fi
  '';

  rolloverScript = ../../scripts/pi-stack-rollover.py;
  piStackStart = pkgs.writeShellScript "pi-stack-start" ''
    set -euo pipefail
    if [ -f /etc/pi-stack/desired-unit-id ] && [ -n "''${STATE_DIRECTORY:-}" ]; then
      cp -f /etc/pi-stack/desired-unit-id "$STATE_DIRECTORY/.running-unit-id"
      chmod 0600 "$STATE_DIRECTORY/.running-unit-id"
    fi
    exec "${cfg.wrappedPackage}/bin/pi-stack"
  '';
  piStackPath = [
    pkgs.nodejs
    pkgs.xonsh
    pkgs.bash
    pkgs.coreutils
    pkgs.gnugrep
    pkgs.jq
    pkgs.curl
    pkgs.python3
    pkgs.ripgrep
    pkgs.fd
    pkgs.git
    pkgs.agent-browser
    exaCli
    imgRead
    ancuBuild
    reaPkg
    "/run/wrappers"
    "/run/current-system/sw"
  ];
  desiredUnitId = "${cfg.wrappedPackage}
${piStackStart}
${lib.concatLines (map toString piStackPath)}";
in {
  options.services.pi-stack = {
    enable = mkOption {
      type = types.bool;
      default = true;
      description = "Enable Pi Stack Service (pure Pi Web + OptChat core branch memory)";
    };

    package = mkOption {
      type = types.package;
      default = defaultBasePackage;
      description = "The base pi-stack package.";
    };

    wrappedPackage = mkOption {
      type = types.package;
      default = defaultWrappedPackage;
      description = "The wrapped pi-stack package with OptChat branch memory and configured extensions.";
    };

    user = mkOption {
      type = types.str;
      default = "nixos";
      description = "User under which pi-stack runs.";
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

    extraExtensions = mkOption {
      type = types.attrsOf types.str;
      default = {};
      description = "Optional external extensions linked into ~/.pi/agent/extensions/<name> and passed to ancu-build.";
    };

    extraConfigFiles = mkOption {
      type = types.attrsOf types.path;
      default = {};
      description = "Optional external seed config files copied into ~/.pi/agent/<name> if missing.";
    };

    defaultSettings = mkOption {
      type = types.attrs;
      default = {};
      description = "Extra defaults merged into ~/.pi/agent/settings.json when seeding a fresh install.";
    };

    managedSettings = mkOption {
      type = types.attrs;
      default = {
        compaction = {
          enabled = false;
        };
      };
      description = "Declarative settings recursively merged into ~/.pi/agent/settings.json on activation and startup (preserving unrelated user keys).";
    };

    defaultModel = mkOption {
      type = types.str;
      default = "";
      description = "Optional default model ID passed to ancu-build.";
    };

    refreshCacheFiles = mkOption {
      type = types.listOf types.str;
      default = [];
      description = "Model cache filenames under ~/.pi/agent/ cleared by pi-refresh-models before refreshing.";
    };

    afterUnits = mkOption {
      type = types.listOf types.str;
      default = [];
      description = "Extra systemd units that pi-stack.service should wait for.";
    };
  };

  config = mkIf cfg.enable {
    environment.systemPackages = [
      cfg.wrappedPackage
      exaCli
      imgRead
      piRefreshModels
      ancuBuild
    ];

    networking.firewall.allowedTCPPorts = mkIf cfg.openFirewall [ cfg.port ];

    environment.etc."pi-stack/desired-unit-id".text = desiredUnitId;

    systemd.services.pi-stack = {
      description = "Pi Stack Service (Pure Pi Web + OptChat Core Branch Memory)";
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" "tailscaled.service" ] ++ cfg.afterUnits;
      wants = [ "tailscaled.service" ];
      reloadIfChanged = true;
      restartTriggers = [ cfg.wrappedPackage piStackStart ];
      path = piStackPath;
      environment = {
        HOME = "/home/${cfg.user}";
        USER = cfg.user;
        PORT = toString cfg.port;
        PI_WEB_HOSTNAME = cfg.hostname;
        PI_WEB_NO_OPEN = "1";
        PI_CODING_AGENT_DIR = "/home/${cfg.user}/.pi/agent";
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
        RuntimeDirectory = "pi-stack";
        RuntimeDirectoryMode = "0700";
        StateDirectory = "pi-stack";
        StateDirectoryMode = "0700";
        ExecStart = "${piStackStart}";
        ExecReload = "+${pkgs.systemd}/bin/systemctl start --no-block pi-stack-rollover.service";
      };
    };

    systemd.services.pi-stack-rollover = {
      description = "Deferred safe rollover controller for pi-stack.service";
      after = [ "pi-stack.service" ];
      serviceConfig = {
        Type = "oneshot";
        OOMPolicy = "continue";
        ExecStart = "${pkgs.python3}/bin/python3 ${rolloverScript} --unit pi-stack.service --desired-id-file /etc/pi-stack/desired-unit-id --running-id-file /var/lib/pi-stack/.running-unit-id --host ${lib.escapeShellArg cfg.hostname} --port ${toString cfg.port}";
      };
    };

    systemd.timers.pi-stack-rollover = {
      description = "Periodic deferred rollover check for pi-stack.service";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "1min";
        OnUnitInactiveSec = "1min";
        AccuracySec = "10s";
        Unit = "pi-stack-rollover.service";
      };
    };

    system.activationScripts.piStackManagedSettings = {
      deps = [ "users" ];
      supportsDryActivation = false;
      text = ''
        home=${lib.escapeShellArg config.users.users.${cfg.user}.home}
        agent_dir="$home/.pi/agent"
        ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g ${lib.escapeShellArg cfg.group} "$agent_dir"
        ${pkgs.util-linux}/bin/runuser -u ${lib.escapeShellArg cfg.user} -- \
          ${pkgs.python3}/bin/python3 ${settingsHelper} \
            --path "$agent_dir/settings.json" \
            --defaults ${defaultSettingsFile} \
            --managed ${managedSettingsFile}
      '';
    };

    system.activationScripts.piStackRollover = {
      deps = [ "etc" ];
      supportsDryActivation = false;
      text = ''
        if [ "''${NIXOS_ACTION:-}" = switch ] && ${pkgs.systemd}/bin/systemctl is-active --quiet pi-stack.service 2>/dev/null; then
          ${pkgs.systemd}/bin/systemd-run --quiet --collect --no-block             --unit="pi-stack-rollover-$(${pkgs.coreutils}/bin/date +%s%N)"             ${pkgs.systemd}/bin/systemctl start pi-stack-rollover.service || true
        fi
      '';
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
        ${pkgs.coreutils}/bin/install -d -m 0755 -o ${lib.escapeShellArg cfg.user} -g users "$skills_dir/ancu-build"
        ${pkgs.coreutils}/bin/ln -sfn "${ancuBuild}/share/ancu-build/SKILL.md" "$skills_dir/ancu-build/SKILL.md"
        ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$skills_dir/ancu-build/SKILL.md"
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
        Persistent = true;
        RandomizedDelaySec = "15min";
      };
    };
  };
}
