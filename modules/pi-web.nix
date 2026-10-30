{ config, pkgs, lib, ... }:
let
  cfg = config.portable;
  piWebCfg = cfg.piWeb;

  packageDir = piWebCfg.packageDir;
  pkgEntry = "${packageDir}/bin/pi-web.js";

  piWebSync = pkgs.writeShellScriptBin "pi-web-sync" ''
    set -euo pipefail

    PACKAGE_DIR="${packageDir}"
    PATCH_FILE="${piWebCfg.patchFile}"
    TARGET_REF="${piWebCfg.upstreamRef}"
    ACTION="''${1:-}"

    GIT="${pkgs.git}/bin/git"
    NODE="${pkgs.nodejs}/bin/node"
    NPM="${pkgs.nodejs}/bin/npm"

    export HOME="''${HOME:-/home/${cfg.user}}"
    export HTTPS_PROXY="''${https_proxy:-''${HTTPS_PROXY:-http://127.0.0.1:10809}}"
    export HTTP_PROXY="''${http_proxy:-''${HTTP_PROXY:-$HTTPS_PROXY}}"
    export NO_PROXY="localhost,127.0.0.1,::1,100.*,192.168.*''${NO_PROXY:+,$NO_PROXY}"

    export GIT_AUTHOR_NAME="OptChat"
    export GIT_AUTHOR_EMAIL="optchat@local"
    export GIT_COMMITTER_NAME="OptChat"
    export GIT_COMMITTER_EMAIL="optchat@local"

    if [ ! -d "$PACKAGE_DIR/.git" ]; then
      echo "[pi-web-sync] Initializing repository in $PACKAGE_DIR..."
      mkdir -p "$PACKAGE_DIR"
      $GIT clone https://github.com/agegr/pi-web.git "$PACKAGE_DIR"
    fi

    cd "$PACKAGE_DIR"

    LAST_GOOD_FILE="$PACKAGE_DIR/.git/LAST_GOOD_PATCHED_COMMIT"
    CURRENT_HEAD="$($GIT rev-parse HEAD 2>/dev/null || true)"

    if [ ! -f "$LAST_GOOD_FILE" ] && [ -n "$CURRENT_HEAD" ]; then
      echo "$CURRENT_HEAD" > "$LAST_GOOD_FILE"
    fi

    SHOULD_UPDATE=0
    if [ "$ACTION" = "--force" ] || [ "$ACTION" = "update" ]; then
      SHOULD_UPDATE=1
    elif ${if piWebCfg.autoUpdate then "true" else "false"}; then
      SHOULD_UPDATE=1
    fi

    if [ "$SHOULD_UPDATE" -eq 1 ]; then
      echo "[pi-web-sync] Fetching upstream updates..."
      $GIT fetch origin --tags --prune 2>/dev/null || {
        echo "[pi-web-sync] Warning: git fetch origin failed, checking local state..." >&2
      }

      TARGET_SHA="$($GIT rev-parse "origin/$TARGET_REF" 2>/dev/null || $GIT rev-parse "$TARGET_REF" 2>/dev/null || true)"
      if [ -z "$TARGET_SHA" ]; then
        echo "[pi-web-sync] Notice: Target ref '$TARGET_REF' not found, keeping current version."
      else
        FALLBACK_COMMIT="$(cat "$LAST_GOOD_FILE" 2>/dev/null || echo "$CURRENT_HEAD")"

        ALREADY_APPLIED=0
        if [ "$CURRENT_HEAD" = "$TARGET_SHA" ]; then
          ALREADY_APPLIED=0
        elif [ -f "$PACKAGE_DIR/lib/optchat-bridge.ts" ] && [ "$ACTION" != "--force" ]; then
          UPSTREAM_BASE="$($GIT merge-base "$CURRENT_HEAD" "$TARGET_SHA" 2>/dev/null || true)"
          if [ "$UPSTREAM_BASE" = "$TARGET_SHA" ]; then
            ALREADY_APPLIED=1
          fi
        fi

        if [ "$ALREADY_APPLIED" -eq 1 ]; then
          echo "[pi-web-sync] pi-web is already up-to-date with $TARGET_REF ($TARGET_SHA)."
        else
          echo "================================================================"
          echo "[pi-web-sync] Attempting to update and patch upstream to $TARGET_REF ($TARGET_SHA)..."
          echo "================================================================"

          $GIT checkout -B optchat-update "$TARGET_SHA"

          PATCH_SUCCESS=0
          if $GIT apply --3way "$PATCH_FILE"; then
            echo "[pi-web-sync] 3-way patch applied successfully. Verifying build..."
            if [ -f "$PACKAGE_DIR/scripts/merge-theme.mjs" ]; then
              echo "[pi-web-sync] Running theme merge script..."
              $NODE "$PACKAGE_DIR/scripts/merge-theme.mjs"
            fi
            $GIT add -A
            $GIT commit -m "chore(optchat): auto-patch upstream $TARGET_REF ($TARGET_SHA)" || true

            if [ ! -d "$PACKAGE_DIR/node_modules" ]; then
              $NPM install --no-audit --no-fund --no-progress
            fi

            if $NPM run build; then
              PATCH_SUCCESS=1
              NEW_HEAD="$($GIT rev-parse HEAD)"
              echo "$NEW_HEAD" > "$LAST_GOOD_FILE"
              $GIT branch -M optchat-update optchat-subagents
              echo "================================================================"
              echo "[pi-web-sync] SUCCESS: Upstream $TARGET_REF successfully patched and built!"
              echo "================================================================"
            else
              echo "[pi-web-sync] WARNING: Build failed after applying patch."
            fi
          else
            echo "[pi-web-sync] WARNING: Patch failed to apply cleanly to upstream $TARGET_REF."
          fi

          if [ "$PATCH_SUCCESS" -eq 0 ]; then
            echo "****************************************************************"
            echo "[pi-web-sync] NOTICE: Automatic patching of upstream $TARGET_REF failed!"
            echo "[pi-web-sync] Falling back to previous working version: $FALLBACK_COMMIT"
            echo "[pi-web-sync] pi-web will continue running on the last stable patched build."
            echo "****************************************************************"
            $GIT reset --hard HEAD 2>/dev/null || true
            $GIT clean -fd 2>/dev/null || true
            $GIT checkout -B optchat-subagents "$FALLBACK_COMMIT"
          fi
        fi
      fi
    fi

    if [ ! -d "$PACKAGE_DIR/node_modules" ]; then
      echo "[pi-web-sync] Installing dependencies in $PACKAGE_DIR..."
      cd "$PACKAGE_DIR"
      $NPM install --no-audit --no-fund --no-progress
    fi

    if [ ! -d "$PACKAGE_DIR/.next" ]; then
      echo "[pi-web-sync] Building pi-web in $PACKAGE_DIR..."
      cd "$PACKAGE_DIR"
      if [ -f "$PACKAGE_DIR/scripts/merge-theme.mjs" ]; then
        $NODE "$PACKAGE_DIR/scripts/merge-theme.mjs"
      fi
      $NPM run build
    fi
  '';

  piWebCli = pkgs.writeShellScriptBin "pi-web" ''
    export HOME="''${HOME:-/home/${cfg.user}}"
    export PI_CODING_AGENT_DIR="''${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
    export PI_OPTCHAT_DEFAULT_PROFILE="''${PI_OPTCHAT_DEFAULT_PROFILE:-default}"
    export HTTPS_PROXY="''${https_proxy:-''${HTTPS_PROXY:-http://127.0.0.1:10809}}"
    export HTTP_PROXY="''${http_proxy:-''${HTTP_PROXY:-$HTTPS_PROXY}}"
    export NO_PROXY="localhost,127.0.0.1,::1,100.*,192.168.*''${NO_PROXY:+,$NO_PROXY}"
    export PATH="/run/wrappers/bin:/run/current-system/sw/bin:$PATH"

    if [ "''${1:-}" = "update" ] || [ "''${1:-}" = "sync" ]; then
      echo "Syncing pi-web upstream and applying OptChat patches..."
      ${piWebSync}/bin/pi-web-sync --force
      if systemctl is-active --quiet pi-web.service 2>/dev/null; then
        echo "Restarting pi-web.service..."
        sudo systemctl restart pi-web.service
      fi
      exit 0
    fi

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
    environment.systemPackages = [ piWebCli piWebSync ];

    system.activationScripts.piWebSetup = {
      deps = [ "users" ];
      text = ''
        ${pkgs.coreutils}/bin/install -d -m 0755 -o ${lib.escapeShellArg cfg.user} -g users "${packageDir}"
      '';
    };

    systemd.services.pi-web = {
      description = "Pi Web UI (Browser & Mobile Interface for Pi Coding Agent)";
      restartIfChanged = false;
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

        ${piWebSync}/bin/pi-web-sync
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
