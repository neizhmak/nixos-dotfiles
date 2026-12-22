{ config, lib, pkgs, ... }:
let
  cfg = config.portable;
  ab = cfg.agentBrowser;
  userHome = config.users.users.${cfg.user}.home;
  chromeBin = lib.getExe ab.browserPackage;

  chromeStart = pkgs.writeShellScript "agent-browser-chrome-start" ''
    set -eu
    profile=${lib.escapeShellArg ab.profileDir}
    mkdir -p "$profile"
    chmod 0700 "$profile"

    # Wait for Xvfb socket before launching Chrome
    sock="/tmp/.X11-unix/X''${DISPLAY#:}"
    for _ in $(seq 1 50); do
      [ -S "$sock" ] && break
      sleep 0.1
    done

    # Clear stale singleton locks if a previous Chrome crashed uncleanly
    rm -f "$profile/SingletonLock" "$profile/SingletonSocket" "$profile/SingletonCookie"

    export NO_PROXY="localhost,127.0.0.1,::1"
    export no_proxy="$NO_PROXY"

    chrome_args=(
      --user-data-dir="$profile"
      --remote-debugging-address=127.0.0.1
      --remote-debugging-port=${toString ab.cdpPort}
      --window-position=0,0
      --window-size=${toString ab.windowWidth},${toString ab.windowHeight}
      --start-maximized
      --no-first-run
      --no-default-browser-check
      --disable-dev-shm-usage
      --disable-background-timer-throttling
      --disable-renderer-backgrounding
      --disable-backgrounding-occluded-windows
      --disable-blink-features=AutomationControlled
      --restore-last-session
      ${lib.optionalString (ab.proxyServer != null) "--proxy-server=${lib.escapeShellArg ab.proxyServer}"}
      ${lib.optionalString (ab.proxyServer != null) "--proxy-bypass-list=${lib.escapeShellArg "localhost;127.0.0.1;[::1]"}"}
    )

    exec ${chromeBin} "''${chrome_args[@]}"
  '';

  vncHelper = pkgs.writeShellScriptBin "agent-browser-vnc" ''
    set -eu
    export XDG_RUNTIME_DIR="''${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
    export DBUS_SESSION_BUS_ADDRESS="''${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
    echo "noVNC: http://127.0.0.1:${toString ab.novncPort}/vnc.html?autoconnect=1&resize=scale"
    echo "CDP:   http://127.0.0.1:${toString ab.cdpPort}"
    echo "VNC:   127.0.0.1:${toString ab.vncPort} (localhost only)"
    echo "agent-browser: agent-browser snapshot -i  (default CDP config: ~/.agent-browser/config.json)"
    systemctl --user --no-pager --plain list-units 'agent-browser-*'
  '';

  novncWebDir = "${pkgs.novnc}/share/webapps/novnc";
  websockifyBin = "${pkgs.python3Packages.websockify}/bin/websockify";
in {
  options.portable.agentBrowser = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Enable declarative Xvfb + openbox + headed Chrome + x11vnc + noVNC + agent-browser stack.";
    };
    display = lib.mkOption {
      type = lib.types.str;
      default = ":99";
      description = "X11 display number for the virtual browser screen.";
    };
    windowWidth = lib.mkOption {
      type = lib.types.int;
      default = 1280;
      description = "Virtual screen and Chrome window width.";
    };
    windowHeight = lib.mkOption {
      type = lib.types.int;
      default = 800;
      description = "Virtual screen and Chrome window height.";
    };
    cdpPort = lib.mkOption {
      type = lib.types.port;
      default = 9222;
      description = "Loopback port exposed by Chrome DevTools Protocol.";
    };
    vncPort = lib.mkOption {
      type = lib.types.port;
      default = 5900;
      description = "Loopback port exposed by x11vnc.";
    };
    novncPort = lib.mkOption {
      type = lib.types.port;
      default = 6080;
      description = "Loopback port exposed by noVNC (websockify).";
    };
    profileDir = lib.mkOption {
      type = lib.types.str;
      default = "${userHome}/.config/agent-browser/chrome-profile";
      description = "Persistent Chrome user-data-dir for cookies and logins.";
    };
    browserPackage = lib.mkOption {
      type = lib.types.package;
      default = pkgs.google-chrome;
      description = "Browser package launched in headed mode on the virtual X11 display.";
    };
    proxyServer = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Optional --proxy-server value for Chrome (null = default system routing).";
    };
  };

  config = lib.mkIf ab.enable {
    nixpkgs.config.allowUnfreePredicate = pkg:
      builtins.elem (lib.getName pkg) [ "google-chrome" ];

    fonts.packages = with pkgs; [
      noto-fonts
      noto-fonts-color-emoji
      liberation_ttf
      dejavu_fonts
    ];

    environment.systemPackages = [
      pkgs.agent-browser
      ab.browserPackage
      pkgs.xvfb
      pkgs.x11vnc
      pkgs.novnc
      pkgs.openbox
      vncHelper
    ];

    system.activationScripts.agentBrowserInit = {
      deps = [ "users" ];
      text = ''
        ab_home=${lib.escapeShellArg "${userHome}/.agent-browser"}
        ab_cfg_dir=${lib.escapeShellArg "${userHome}/.config/agent-browser"}
        ab_profile=${lib.escapeShellArg ab.profileDir}

        ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users "$ab_home" "$ab_cfg_dir" "$ab_profile"
        if [ ! -e "$ab_home/config.json" ]; then
          ${pkgs.jq}/bin/jq -n --arg cdp ${lib.escapeShellArg (toString ab.cdpPort)} '{ cdp: $cdp }' > "$ab_home/config.json"
          ${pkgs.coreutils}/bin/chmod 0600 "$ab_home/config.json"
          ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$ab_home/config.json"
        fi
      '';
    };

    systemd.user.services.agent-browser-xvfb = {
      description = "Virtual X11 display (Xvfb) for headed agent browser";
      wantedBy = [ "default.target" ];
      serviceConfig = {
        Type = "simple";
        ExecStart = "${pkgs.xvfb}/bin/Xvfb ${ab.display} -screen 0 ${toString ab.windowWidth}x${toString ab.windowHeight}x24 -nolisten tcp -ac";
        Restart = "always";
        RestartSec = "2s";
      };
    };

    systemd.user.services.agent-browser-wm = {
      description = "Lightweight window manager (openbox) for agent browser Xvfb";
      wantedBy = [ "default.target" ];
      requires = [ "agent-browser-xvfb.service" ];
      after = [ "agent-browser-xvfb.service" ];
      environment = {
        DISPLAY = ab.display;
      };
      serviceConfig = {
        Type = "simple";
        ExecStart = "${pkgs.openbox}/bin/openbox";
        Restart = "always";
        RestartSec = "2s";
      };
    };

    systemd.user.services.agent-browser-chrome = {
      description = "Headed Chrome on virtual Xvfb display with persistent profile and CDP";
      wantedBy = [ "default.target" ];
      requires = [ "agent-browser-xvfb.service" ];
      after = [ "agent-browser-xvfb.service" "agent-browser-wm.service" ];
      environment = {
        DISPLAY = ab.display;
        LANG = "en_US.UTF-8";
        NO_PROXY = "localhost,127.0.0.1,::1";
        no_proxy = "localhost,127.0.0.1,::1";
      };
      serviceConfig = {
        Type = "simple";
        ExecStart = "${chromeStart}";
        Restart = "always";
        RestartSec = "3s";
      };
    };

    systemd.user.services.agent-browser-vnc = {
      description = "Loopback x11vnc server attached to agent browser Xvfb";
      wantedBy = [ "default.target" ];
      requires = [ "agent-browser-xvfb.service" ];
      after = [ "agent-browser-xvfb.service" ];
      serviceConfig = {
        Type = "simple";
        ExecStart = "${pkgs.x11vnc}/bin/x11vnc -display ${ab.display} -localhost -rfbport ${toString ab.vncPort} -forever -shared -nopw -noxdamage -wait 10 -quiet";
        Restart = "always";
        RestartSec = "2s";
      };
    };

    systemd.user.services.agent-browser-novnc = {
      description = "Loopback noVNC (websockify) web interface for agent browser";
      wantedBy = [ "default.target" ];
      requires = [ "agent-browser-vnc.service" ];
      after = [ "agent-browser-vnc.service" ];
      serviceConfig = {
        Type = "simple";
        ExecStart = "${websockifyBin} --web ${novncWebDir} 127.0.0.1:${toString ab.novncPort} 127.0.0.1:${toString ab.vncPort}";
        Restart = "always";
        RestartSec = "2s";
      };
    };
  };
}
