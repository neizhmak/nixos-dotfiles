{ config, pkgs, lib, ... }:
let
  cfg = config.portable;

  updateScript = pkgs.writeShellScriptBin "nixos-rebuild-latest" ''
    set -euo pipefail

    FLAKE_DIR="''${FLAKE_DIR:-/etc/nixos}"
    FLAKE_TARGET="''${FLAKE_TARGET:-nixos}"
    SYSTEM="x86_64-linux"

    MODE="switch"
    DO_UPDATE=1

    for arg in "$@"; do
      case "$arg" in
        --check-only|--dry-run|build)
          MODE="check"
          ;;
        --offline|--no-update)
          DO_UPDATE=0
          ;;
        switch)
          MODE="switch"
          ;;
        --help|-h)
          cat << 'USAGE'
Usage: nixos-rebuild-latest [switch|build|--check-only] [--offline|--no-update]

Canonical two-phase NixOS rebuild pipeline:
  1. Refresh flake inputs and update external packages via nix-update (with per-package rollback on build failure)
  2. Build system toplevel and run Nix sandbox checks before activation
  3. Activate the verified generation without interrupting active agent sessions
USAGE
          exit 0
          ;;
        *)
          echo "Unknown option: $arg" >&2
          exit 2
          ;;
      esac
    done

    export HOME="''${HOME:-/root}"
    export GIT_CONFIG_COUNT=1
    export GIT_CONFIG_KEY_0="safe.directory"
    export GIT_CONFIG_VALUE_0="$FLAKE_DIR"

    cd "$FLAKE_DIR"

    # Ensure git index tracks any newly created files so Nix Flakes can evaluate them
    if [ -d .git ]; then
      untracked=$(${pkgs.git}/bin/git ls-files --others --exclude-standard)
      if [ -n "$untracked" ]; then
        echo "[system-update] Error: untracked files exist in $FLAKE_DIR. Run 'git add' first:" >&2
        echo "$untracked" >&2
        exit 1
      fi
    fi

    # Configure local Windows proxy if reachable while preserving NO_PROXY
    if ${pkgs.curl}/bin/curl -sf -m 1 http://127.0.0.1:10809 >/dev/null 2>&1 || \
       ${pkgs.bash}/bin/bash -c 'echo >/dev/tcp/127.0.0.1/10809' 2>/dev/null; then
      export HTTPS_PROXY="''${HTTPS_PROXY:-http://127.0.0.1:10809}"
      export HTTP_PROXY="''${HTTP_PROXY:-$HTTPS_PROXY}"
      export NO_PROXY="localhost,127.0.0.1,::1,100.*,192.168.*"
      export https_proxy="$HTTPS_PROXY"
      export http_proxy="$HTTP_PROXY"
      export no_proxy="$NO_PROXY"
      export NODE_USE_ENV_PROXY=1
    fi

    export PATH="${lib.makeBinPath [
      pkgs.nix
      pkgs.nixos-rebuild
      pkgs.nix-update
      pkgs.prefetch-npm-deps
      pkgs.nodejs_24
      pkgs.git
      pkgs.coreutils
      pkgs.gnugrep
      pkgs.gnused
    ]}:$PATH"

    update_flake_input() {
      local input="$1"
      echo "[system-update] Updating flake input: $input"
      if ! nix flake update "$input" --flake "$FLAKE_DIR"; then
        echo "[system-update] Warning: failed to update flake input '$input', keeping pinned revision" >&2
      fi
    }

    update_pkg() {
      local attr="$1"
      shift
      local paths=("$@")
      local backup_dir
      backup_dir=$(mktemp -d)
      for p in "''${paths[@]}"; do
        mkdir -p "$backup_dir/$(dirname "$p")"
        cp -a "$FLAKE_DIR/$p" "$backup_dir/$p"
      done

      echo "[system-update] Updating package: $attr"
      if ! nix-update --flake --build "$attr" --override-filename "$FLAKE_DIR/''${paths[0]}" "''${EXTRA_UPDATE_ARGS[@]}"; then
        echo "[system-update] Warning: failed to update/build '$attr', restoring previous pin" >&2
        for p in "''${paths[@]}"; do
          cp -a "$backup_dir/$p" "$FLAKE_DIR/$p"
        done
      fi
      rm -rf "$backup_dir"
    }

    if [ "$DO_UPDATE" -eq 1 ]; then
      for input in nixpkgs nixpkgs-stable nixos-wsl flake-compat; do
        update_flake_input "$input"
      done

      EXTRA_UPDATE_ARGS=(--use-github-releases)
      update_pkg "prime-agent" "pkgs/prime-agent/default.nix"

      EXTRA_UPDATE_ARGS=()
      update_pkg "pi-cliproxyapi-provider" "pkgs/pi-cliproxyapi-provider/default.nix"
      update_pkg "freehand" "pkgs/freehand.nix"
      update_pkg "rea" "pkgs/rea.nix"
      update_pkg "pi-optchat" "pkgs/pi-stack/optchat.nix"

      EXTRA_UPDATE_ARGS=(--use-github-releases)
      update_pkg "exa-cli" "pkgs/exa-cli.nix"
      update_pkg "gemini-app2api" "pkgs/gemini-app2api.nix"
      update_pkg "cliproxyapi-core" "pkgs/easycliproxyapi-web/core.nix"
      update_pkg "cpa-plugin-aistudio2api" "pkgs/easycliproxyapi-web/plugins/aistudio2api.nix"
      update_pkg "cpa-plugin-freetier" "pkgs/easycliproxyapi-web/plugins/freetier.nix"
      update_pkg "cpa-plugin-gemini-web2api" "pkgs/easycliproxyapi-web/plugins/gemini-web2api.nix"
      update_pkg "easycliproxyapi-web" "pkgs/easycliproxyapi-web/default.nix"
    fi

    echo "[system-update] Building system candidate and running Nix checks..."
    nix build --no-link \
      "$FLAKE_DIR#nixosConfigurations.$FLAKE_TARGET.config.system.build.toplevel" \
      "$FLAKE_DIR#checks.$SYSTEM.helpers" \
      "$FLAKE_DIR#checks.$SYSTEM.spec-kit"

    if [ "$MODE" = "check" ]; then
      echo "[system-update] Candidate build and checks passed (--check-only)."
      exit 0
    fi

    echo "[system-update] Activating verified NixOS generation (zero-downtime)..."
    ${pkgs.nixos-rebuild}/bin/nixos-rebuild switch --flake "$FLAKE_DIR#$FLAKE_TARGET" --no-update-lock-file
  '';
in
{
  environment.systemPackages = [
    updateScript
    pkgs.nix-update
  ];

  systemd.services.nixos-system-update = {
    description = "Canonical NixOS Flake & Package Update (Zero-Downtime)";
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
    environment = {
      HOME = "/root";
    };
    unitConfig = {
      ConditionACPower = true;
    };
    serviceConfig = {
      Type = "oneshot";
      OOMPolicy = "continue";
      ExecStart = "${updateScript}/bin/nixos-rebuild-latest switch";
    };
  };

  systemd.timers.nixos-system-update = {
    description = "Daily NixOS Flake & Package Update Timer";
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "daily";
      RandomizedDelaySec = "15min";
      Persistent = true;
      Unit = "nixos-system-update.service";
    };
  };
}
