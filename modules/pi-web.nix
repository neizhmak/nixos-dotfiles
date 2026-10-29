{ config, pkgs, lib, ... }:
let
  cfg = config.portable;
  piWebCfg = cfg.piWeb;

  packageDir = piWebCfg.packageDir;
  pkgEntry = "${packageDir}/bin/pi-web.js";

  piWebCli = pkgs.writeShellScriptBin "pi-web" ''
    export HOME="''${HOME:-/home/${cfg.user}}"
    export PI_CODING_AGENT_DIR="''${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
    export PI_OPTCHAT_DEFAULT_PROFILE="''${PI_OPTCHAT_DEFAULT_PROFILE:-default}"
    export HTTPS_PROXY="''${https_proxy:-''${HTTPS_PROXY:-http://127.0.0.1:10809}}"
    export HTTP_PROXY="''${http_proxy:-''${HTTP_PROXY:-$HTTPS_PROXY}}"
    export NO_PROXY="localhost,127.0.0.1,::1,100.*,192.168.*''${NO_PROXY:+,$NO_PROXY}"
    export PATH="/run/wrappers/bin:/run/current-system/sw/bin:$PATH"

    # Resolve EXA_API_KEY from ~/.prime/agent/auth.json if not already in environment
    if [ -z "''${EXA_API_KEY:-}" ] && [ -f "$HOME/.prime/agent/auth.json" ]; then
      EXA_API_KEY="$(${pkgs.jq}/bin/jq -r '.exa.key // empty' "$HOME/.prime/agent/auth.json" 2>/dev/null || true)"
      if [ -n "$EXA_API_KEY" ]; then
        export EXA_API_KEY
      fi
    fi

    if [ ! -f "${pkgEntry}" ]; then
      echo "pi-web entry point not found at ${pkgEntry}." >&2
      exit 1
    fi

    exec ${pkgs.nodejs}/bin/node "${pkgEntry}" "$@"
  '';
in {
  config = lib.mkIf piWebCfg.enable {
    environment.systemPackages = [ piWebCli ];

    system.activationScripts.piWebSetup = {
      deps = [ "users" ];
      text = ''
        ${pkgs.coreutils}/bin/install -d -m 0755 -o ${lib.escapeShellArg cfg.user} -g users "${packageDir}"
      '';
    };

    systemd.services.pi-web = {
      description = "Pi Web UI (Browser & Mobile Interface for Pi Coding Agent)";
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" "tailscaled.service" ];
      wants = [ "tailscaled.service" ];
      path = [
        pkgs.nodejs
        pkgs.xonsh
        pkgs.jq
        pkgs.git
        pkgs.ripgrep
        pkgs.fd
        pkgs.coreutils
      ];
      environment = {
        HOME = "/home/${cfg.user}";
        USER = cfg.user;
        PI_CODING_AGENT_DIR = "/home/${cfg.user}/.pi/agent";
        PI_OPTCHAT_DEFAULT_PROFILE = "default";
        PI_WEB_HOSTNAME = piWebCfg.hostname;
        PORT = toString piWebCfg.port;
        PI_WEB_NO_OPEN = "1";
        PI_WEB_ALLOWED_HOSTS = lib.concatStringsSep "," piWebCfg.allowedHosts;
        PI_WEB_IDLE_TIMEOUT_MS = toString piWebCfg.idleTimeoutMs;
        HTTP_PROXY = "http://127.0.0.1:10809";
        HTTPS_PROXY = "http://127.0.0.1:10809";
        NO_PROXY = "localhost,127.0.0.1,::1,100.*,192.168.*";
        SSL_CERT_FILE = "/etc/ssl/certs/ca-bundle.crt";
        PATH = lib.mkForce "/run/wrappers/bin:/run/current-system/sw/bin:/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0:/mnt/c/WINDOWS/system32";
        SHELL = "${pkgs.xonsh}/bin/xonsh";
      };
      preStart = ''
        if [ -z "''${EXA_API_KEY:-}" ] && [ -f "/home/${cfg.user}/.prime/agent/auth.json" ]; then
          KEY="$(${pkgs.jq}/bin/jq -r '.exa.key // empty' "/home/${cfg.user}/.prime/agent/auth.json" 2>/dev/null || true)"
          if [ -n "$KEY" ]; then
            export EXA_API_KEY="$KEY"
          fi
        fi

        if [ ! -d "${packageDir}/node_modules" ]; then
          echo "Installing dependencies in ${packageDir}..."
          cd "${packageDir}"
          ${pkgs.nodejs}/bin/npm install --no-audit --no-fund --no-progress
        fi

        if [ ! -d "${packageDir}/.next" ]; then
          echo "Building pi-web in ${packageDir}..."
          cd "${packageDir}"
          ${pkgs.nodejs}/bin/npm run build
        fi
      '';
      serviceConfig = {
        Type = "simple";
        User = cfg.user;
        Group = "users";
        WorkingDirectory = packageDir;
        Restart = "always";
        RestartSec = 5;
        OOMPolicy = "continue";
        EnvironmentFile = "-/home/${cfg.user}/.config/pi-web.env";
        ExecStart = "${pkgs.nodejs}/bin/node ${pkgEntry}";
      };
    };
  };
}
