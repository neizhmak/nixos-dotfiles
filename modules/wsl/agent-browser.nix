{ config, lib, pkgs, ... }:
let
  cfg = config.portable;
  ab = cfg.agentBrowser;
  userHome = config.users.users.${cfg.user}.home;
  socketDir = "${userHome}/.agent-browser";
  winChromeWrapper = pkgs.writeShellScriptBin "agent-browser-win-chrome" ''
    exec ${pkgs.python3}/bin/python3 ${../../scripts/wsl/agent-browser-win-chrome.py} \
      --ab-win-ps1 ${../../scripts/wsl/agent-browser-win-chrome.ps1} \
      --ab-win-distro ${lib.escapeShellArg cfg.wslDistribution} \
      ${lib.optionalString (ab.windowsChromePath != null) "--ab-win-chrome-path ${lib.escapeShellArg ab.windowsChromePath}"} \
      "$@"
  '';
  winChromeBin = "/run/current-system/sw/bin/agent-browser-win-chrome";

  chromeStart = pkgs.writeShellScript "agent-browser-chrome-start" ''
    set -eu
    profile=${lib.escapeShellArg ab.profileDir}
    mkdir -p "$profile"
    chmod 0700 "$profile"

    chrome_args=(
      --user-data-dir="$profile"
      --remote-debugging-address=127.0.0.1
      --remote-debugging-port=${toString ab.cdpPort}
      --no-first-run
      --no-default-browser-check
      --disable-background-timer-throttling
      --disable-renderer-backgrounding
      --disable-backgrounding-occluded-windows
      --disable-blink-features=AutomationControlled
      --restore-last-session
      ${lib.optionalString (ab.proxyServer != null) "--proxy-server=${lib.escapeShellArg ab.proxyServer}"}
      ${lib.optionalString (ab.proxyServer != null) "--proxy-bypass-list=${lib.escapeShellArg "localhost;127.0.0.1;[::1]"}"}
    )

    exec ${winChromeWrapper}/bin/agent-browser-win-chrome "''${chrome_args[@]}"
  '';

in {
  options.portable.agentBrowser = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = cfg.platform == "wsl";
      description = "Enable agent-browser backed by invisible Windows Chrome via WSLInterop.";
    };
    cdpPort = lib.mkOption {
      type = lib.types.port;
      default = 9222;
      description = "Loopback port exposed by the persistent Windows Chrome DevTools Protocol instance.";
    };
    dashboardPort = lib.mkOption {
      type = lib.types.port;
      default = 4848;
      description = "Loopback port exposed by agent-browser observability dashboard.";
    };
    profileDir = lib.mkOption {
      type = lib.types.str;
      default = "${userHome}/.config/agent-browser/chrome-profile";
      description = "Persistent profile identifier path mapped to Windows LocalAppData\\agent-browser\\profiles.";
    };
    windowsChromePath = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Optional explicit Windows path to chrome.exe (null = auto-detect standard locations).";
    };
    proxyServer = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Optional --proxy-server value for Chrome (null = default system routing).";
    };
  };

  config = lib.mkIf ab.enable {
    assertions = [
      {
        assertion = cfg.platform == "wsl";
        message = "portable.agentBrowser uses the Windows Chrome WSLInterop wrapper and requires portable.platform = \"wsl\".";
      }
    ];

    environment.sessionVariables = {
      AGENT_BROWSER_SOCKET_DIR = socketDir;
    };

    environment.systemPackages = [
      pkgs.agent-browser
      winChromeWrapper
    ];

    system.activationScripts.agentBrowserInit = {
      deps = [ "users" ];
      text = ''
        ab_home=${lib.escapeShellArg socketDir}
        ab_cfg_dir=${lib.escapeShellArg "${userHome}/.config/agent-browser"}
        ab_profile=${lib.escapeShellArg ab.profileDir}

        ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users "$ab_home" "$ab_cfg_dir" "$ab_profile"
        cfg_file="$ab_home/config.json"
        default_proxy=${lib.escapeShellArg (if ab.proxyServer != null then ab.proxyServer else "")}
        default_cdp=${lib.escapeShellArg (toString ab.cdpPort)}
        legacy_args_v2="--disable-blink-features=AutomationControlled,--ozone-platform=x11,--display=:99"
        legacy_args_v3="--disable-blink-features=AutomationControlled,--ozone-platform=x11,--display=:99,--enable-unsafe-swiftshader"
        default_args="--disable-blink-features=AutomationControlled"
        default_exe=${lib.escapeShellArg winChromeBin}
        if [ ! -e "$cfg_file" ]; then
          ${pkgs.jq}/bin/jq -n --arg proxy "$default_proxy" --arg args "$default_args" --arg exe "$default_exe" '
            { headed: true, args: $args, executablePath: $exe }
            + (if $proxy != "" then { proxy: $proxy, proxyBypass: "localhost,127.0.0.1,::1" } else {} end)
          ' > "$cfg_file"
          ${pkgs.coreutils}/bin/chmod 0600 "$cfg_file"
          ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$cfg_file"
        else
          # Migrate away from legacy global cdp:9222 pin and WSL Xvfb/Chrome settings to the Windows Chrome wrapper.
          tmp_cfg=$(mktemp "$ab_home/.config.json.XXXXXX")
          if ${pkgs.jq}/bin/jq --arg proxy "$default_proxy" --arg cdp "$default_cdp" --arg legacy_args_v2 "$legacy_args_v2" --arg legacy_args_v3 "$legacy_args_v3" --arg args "$default_args" --arg exe "$default_exe" '
            (if (.cdp | tostring) == $cdp then del(.cdp) else . end)
            | (if .headed == null then . + { headed: true } else . end)
            | (if ((.args // "") == "") or ((.args // "") == $legacy_args_v2) or ((.args // "") == $legacy_args_v3) then . + { args: $args } else . end)
            | (if ((.executablePath // "") == "")
                or ((.executablePath | tostring) | startswith("/nix/store/"))
                or (.executablePath == "/run/current-system/sw/bin/google-chrome-stable")
                or (.executablePath == "/run/current-system/sw/bin/google-chrome")
              then . + { executablePath: $exe } else . end)
            | (if ($proxy != "") and ((.proxy // "") == "") then . + { proxy: $proxy } else . end)
            | (if ($proxy != "") and ((.proxyBypass // "") == "") then . + { proxyBypass: "localhost,127.0.0.1,::1" } else . end)
          ' "$cfg_file" > "$tmp_cfg" 2>/dev/null; then
            if ! ${pkgs.diffutils}/bin/cmp -s "$cfg_file" "$tmp_cfg"; then
              mv "$tmp_cfg" "$cfg_file"
              ${pkgs.coreutils}/bin/chmod 0600 "$cfg_file"
              ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$cfg_file"
            else
              rm -f "$tmp_cfg"
            fi
          else
            rm -f "$tmp_cfg"
          fi
        fi
      '';
    };

    systemd.user.services.agent-browser-chrome = {
      description = "Invisible Windows Chrome (Session 0 via WSLInterop) with persistent profile and CDP";
      wantedBy = [ "default.target" ];
      after = [ "network.target" ];
      environment = {
        HOME = userHome;
        LANG = "en_US.UTF-8";
        NO_PROXY = "localhost,127.0.0.1,::1";
        no_proxy = "localhost,127.0.0.1,::1";
      };
      serviceConfig = {
        Type = "simple";
        ExecStart = "${chromeStart}";
        KillMode = "mixed";
        TimeoutStopSec = "10s";
        Restart = "always";
        RestartSec = "3s";
      };
    };

    systemd.user.services.agent-browser-dashboard = {
      description = "Loopback agent-browser multi-session dashboard";
      wantedBy = [ "default.target" ];
      after = [ "network.target" ];
      path = [
        pkgs.agent-browser
        winChromeWrapper
        pkgs.coreutils
      ];
      environment = {
        HOME = userHome;
        AGENT_BROWSER_SOCKET_DIR = socketDir;
        LANG = "en_US.UTF-8";
        NO_PROXY = "localhost,127.0.0.1,::1";
        no_proxy = "localhost,127.0.0.1,::1";
      } // lib.optionalAttrs (ab.proxyServer != null) {
        HTTP_PROXY = ab.proxyServer;
        HTTPS_PROXY = ab.proxyServer;
        http_proxy = ab.proxyServer;
        https_proxy = ab.proxyServer;
      };
      serviceConfig = {
        Type = "forking";
        PIDFile = "${socketDir}/dashboard.pid";
        ExecStartPre = "${pkgs.agent-browser}/bin/agent-browser dashboard stop";
        ExecStart = "${pkgs.agent-browser}/bin/agent-browser dashboard start --port ${toString ab.dashboardPort}";
        ExecStop = "${pkgs.agent-browser}/bin/agent-browser dashboard stop";
        Restart = "always";
        RestartSec = "2s";
      };
    };
  };
}
