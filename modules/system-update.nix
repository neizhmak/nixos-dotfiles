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

    ${lib.optionalString (config.portable.proxyUrl != null)  ''
    # Configure configured local proxy if reachable while preserving NO_PROXY
    if ${pkgs.curl}/bin/curl -sf -m 1 ${lib.escapeShellArg config.portable.proxyUrl} >/dev/null 2>&1 || \
       ${pkgs.curl}/bin/curl -sS -m 1 ${lib.escapeShellArg config.portable.proxyUrl} >/dev/null 2>&1; then
      export HTTPS_PROXY="''${HTTPS_PROXY:-${config.portable.proxyUrl}}"
      export HTTP_PROXY="''${HTTP_PROXY:-$HTTPS_PROXY}"
      export NO_PROXY="localhost,127.0.0.1,::1,100.*,192.168.*"
      export https_proxy="$HTTPS_PROXY"
      export http_proxy="$HTTP_PROXY"
      export no_proxy="$NO_PROXY"
      export NODE_USE_ENV_PROXY=1
    fi
    ''}

    export PATH="${lib.makeBinPath [
      pkgs.nix
      pkgs.nixos-rebuild
      pkgs.nix-update
      pkgs.prefetch-npm-deps
      pkgs.nodejs
      pkgs.curl
      pkgs.jq
      pkgs.gnutar
      pkgs.gzip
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

    # Update an npm tarball buildNpmPackage with a vendored package-lock.json and npmDepsHash.
    # Safely skips when already latest, and rolls back default.nix + package-lock.json on any failure.
    update_npm_lock_pkg() {
      local attr="$1"
      local npm_pkg="$2"
      local pkg_dir="$3"
      local nix_file="$FLAKE_DIR/$pkg_dir/default.nix"
      local lock_file="$FLAKE_DIR/$pkg_dir/package-lock.json"

      local current latest tar_url tgz src_hash npm_deps_hash backup_dir workdir
      current=$(sed -nE 's/^[[:space:]]*version[[:space:]]*=[[:space:]]*"([^"]+)".*/\1/p' "$nix_file" | head -n 1)
      if [ -z "$current" ]; then
        echo "[system-update] Warning: could not parse current version in $nix_file" >&2
        return 0
      fi

      echo "[system-update] Checking npm package: $attr ($npm_pkg, current=$current)"
      local meta
      if ! meta=$(curl -fsSL -m 20 "https://registry.npmjs.org/$npm_pkg/latest"); then
        echo "[system-update] Warning: failed to query npm registry for '$npm_pkg', keeping $current" >&2
        return 0
      fi
      latest=$(printf '%s' "$meta" | jq -r '.version // empty')
      tar_url=$(printf '%s' "$meta" | jq -r '.dist.tarball // empty')
      if [ -z "$latest" ] || [ -z "$tar_url" ]; then
        echo "[system-update] Warning: incomplete npm metadata for '$npm_pkg', keeping $current" >&2
        return 0
      fi
      if [ "$latest" = "$current" ]; then
        echo "[system-update] $attr is already up to date ($current)."
        return 0
      fi

      echo "[system-update] Updating $attr: $current -> $latest"
      backup_dir=$(mktemp -d)
      workdir=$(mktemp -d)
      cp -a "$nix_file" "$backup_dir/default.nix"
      cp -a "$lock_file" "$backup_dir/package-lock.json"

      restore_and_cleanup() {
        cp -a "$backup_dir/default.nix" "$nix_file"
        cp -a "$backup_dir/package-lock.json" "$lock_file"
        rm -rf "$backup_dir" "$workdir"
      }

      tgz="$workdir/pkg.tgz"
      if ! curl -fsSL -m 60 "$tar_url" -o "$tgz"; then
        echo "[system-update] Warning: failed to download $tar_url, restoring $current" >&2
        restore_and_cleanup
        return 0
      fi

      if ! src_hash=$(nix hash file --sri --type sha256 "$tgz"); then
        echo "[system-update] Warning: failed to compute src hash for '$attr', restoring $current" >&2
        restore_and_cleanup
        return 0
      fi

      mkdir -p "$workdir/pkg"
      if ! tar -xzf "$tgz" --strip-components=1 -C "$workdir/pkg"; then
        echo "[system-update] Warning: failed to extract tarball for '$attr', restoring $current" >&2
        restore_and_cleanup
        return 0
      fi

      if ! (cd "$workdir/pkg" && npm install --package-lock-only --ignore-scripts --no-audit --no-fund >/dev/null 2>&1); then
        echo "[system-update] Warning: failed to regenerate package-lock.json for '$attr', restoring $current" >&2
        restore_and_cleanup
        return 0
      fi

      if ! npm_deps_hash=$(prefetch-npm-deps "$workdir/pkg/package-lock.json" 2>/dev/null | tail -n 1); then
        echo "[system-update] Warning: prefetch-npm-deps failed for '$attr', restoring $current" >&2
        restore_and_cleanup
        return 0
      fi

      if [ -z "$npm_deps_hash" ]; then
        echo "[system-update] Warning: empty npmDepsHash for '$attr', restoring $current" >&2
        restore_and_cleanup
        return 0
      fi

      cp "$workdir/pkg/package-lock.json" "$lock_file"
      ${pkgs.python3}/bin/python3 - "$nix_file" "$latest" "$src_hash" "$npm_deps_hash" << 'PYEOF'
import re, sys
path, version, src_hash, deps_hash = sys.argv[1:5]
with open(path, "r", encoding="utf-8") as f:
    text = f.read()
text, n1 = re.subn(r'^([ \t]*version[ \t]*=[ \t]*")[^"]+(".*)', lambda m: m.group(1) + version + m.group(2), text, count=1, flags=re.M)
text, n2 = re.subn(r'^([ \t]*hash[ \t]*=[ \t]*")[^"]+(".*)', lambda m: m.group(1) + src_hash + m.group(2), text, count=1, flags=re.M)
text, n3 = re.subn(r'^([ \t]*npmDepsHash[ \t]*=[ \t]*")[^"]+(".*)', lambda m: m.group(1) + deps_hash + m.group(2), text, count=1, flags=re.M)
if (n1, n2, n3) != (1, 1, 1):
    sys.exit(f"Unexpected substitution counts for {path}: {(n1, n2, n3)}")
with open(path, "w", encoding="utf-8") as f:
    f.write(text)
PYEOF

      if ! nix build --no-link "$FLAKE_DIR#$attr"; then
        echo "[system-update] Warning: build failed for '$attr@$latest', restoring $current" >&2
        restore_and_cleanup
        return 0
      fi

      echo "[system-update] Successfully updated $attr to $latest"
      rm -rf "$backup_dir" "$workdir"
    }


    update_antigravity_cli() {
      local nix_file="$FLAKE_DIR/pkgs/antigravity-cli.nix"
      local manifest_url="https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json"
      local current meta latest dl_url sha512 sri_hash backup_dir

      current=$(sed -nE 's/^[[:space:]]*version[[:space:]]*=[[:space:]]*"([^"]+)".*/\1/p' "$nix_file" | head -n 1)
      if [ -z "$current" ]; then
        echo "[system-update] Warning: could not parse current version in $nix_file" >&2
        return 0
      fi

      echo "[system-update] Checking Antigravity CLI manifest (current=$current)"
      if ! meta=$(curl -fsSL -m 20 "$manifest_url"); then
        echo "[system-update] Warning: failed to query Antigravity CLI manifest, keeping $current" >&2
        return 0
      fi

      latest=$(printf '%s' "$meta" | jq -r '.version // empty')
      dl_url=$(printf '%s' "$meta" | jq -r '.url // empty')
      sha512=$(printf '%s' "$meta" | jq -r '.sha512 // empty')
      if [ -z "$latest" ] || [ -z "$dl_url" ] || [ -z "$sha512" ]; then
        echo "[system-update] Warning: incomplete Antigravity CLI manifest, keeping $current" >&2
        return 0
      fi
      if [ "$latest" = "$current" ]; then
        echo "[system-update] antigravity-cli is already up to date ($current)."
        return 0
      fi
      if ! sri_hash=$(nix hash convert --hash-algo sha512 --to sri "$sha512" 2>/dev/null); then
        echo "[system-update] Warning: failed to convert sha512 for antigravity-cli@$latest, keeping $current" >&2
        return 0
      fi

      backup_dir=$(mktemp -d)
      cp -a "$nix_file" "$backup_dir/antigravity-cli.nix"
      ${pkgs.python3}/bin/python3 - "$nix_file" "$latest" "$dl_url" "$sri_hash" << 'PYEOF'
import re, sys
path, version, dl_url, sri_hash = sys.argv[1:5]
with open(path, "r", encoding="utf-8") as f:
    text = f.read()
text, n1 = re.subn(r'^([ 	]*version[ 	]*=[ 	]*")[^"]+(".*)', lambda m: m.group(1) + version + m.group(2), text, count=1, flags=re.M)
text, n2 = re.subn(r'^([ 	]*url[ 	]*=[ 	]*")[^"]+(".*)', lambda m: m.group(1) + dl_url + m.group(2), text, count=1, flags=re.M)
text, n3 = re.subn(r'^([ 	]*hash[ 	]*=[ 	]*")[^"]+(".*)', lambda m: m.group(1) + sri_hash + m.group(2), text, count=1, flags=re.M)
if (n1, n2, n3) != (1, 1, 1):
    sys.exit(f"Unexpected substitution counts for {path}: {(n1, n2, n3)}")
with open(path, "w", encoding="utf-8") as f:
    f.write(text)
PYEOF

      if ! nix build --no-link "$FLAKE_DIR#antigravity-cli"; then
        echo "[system-update] Warning: build failed for antigravity-cli@$latest, restoring $current" >&2
        cp -a "$backup_dir/antigravity-cli.nix" "$nix_file"
        rm -rf "$backup_dir"
        return 0
      fi

      echo "[system-update] Successfully updated antigravity-cli to $latest"
      rm -rf "$backup_dir"
    }

    if [ "$DO_UPDATE" -eq 1 ]; then
      for input in nixpkgs nixpkgs-stable nixos-wsl flake-compat; do
        update_flake_input "$input"
      done

      EXTRA_UPDATE_ARGS=()
      update_pkg "pi-cliproxyapi-provider" "pkgs/pi-cliproxyapi-provider/default.nix"
      update_pkg "freehand" "pkgs/freehand.nix"
      update_pkg "rea" "pkgs/pi-stack/rea.nix"
      update_pkg "pi-optchat" "pkgs/pi-stack/optchat.nix"
      update_npm_lock_pkg "pi-coding-agent" "@earendil-works/pi-coding-agent" "pkgs/pi-stack/pi-coding-agent"
      update_npm_lock_pkg "pi-web" "@agegr/pi-web" "pkgs/pi-stack/pi-web"

      EXTRA_UPDATE_ARGS=(--use-github-releases)
      update_pkg "exa-cli" "pkgs/pi-stack/exa-cli.nix"
      update_pkg "gemini-app2api" "pkgs/gemini-app2api.nix"
      if grep -q "antigravity-allow-multi-failover" "$FLAKE_DIR/pkgs/easycliproxyapi-web/core.nix"; then
        latest_tag="$(curl -sf -m 10 "https://api.github.com/repos/router-for-me/CLIProxyAPI/releases/latest" | ${pkgs.jq}/bin/jq -r '.tag_name // "unknown"' 2>/dev/null || echo "unknown")"
        echo "[system-update] NOTE: cliproxyapi-core carries temporary antigravity-allow-multi-failover patch (latest release: $latest_tag)."
        echo "[system-update] Skipping automatic update of cliproxyapi-core so the patch is not dropped."
      else
        update_pkg "cliproxyapi-core" "pkgs/easycliproxyapi-web/core.nix"
      fi
      update_pkg "cpa-plugin-aistudio2api" "pkgs/easycliproxyapi-web/plugins/aistudio2api.nix"
      update_pkg "easycliproxyapi-web" "pkgs/easycliproxyapi-web/default.nix"
      update_antigravity_cli
    fi

    echo "[system-update] Building system candidate and running Nix checks..."
    nix build --no-link \
      "$FLAKE_DIR#nixosConfigurations.$FLAKE_TARGET.config.system.build.toplevel" \
      "$FLAKE_DIR#checks.$SYSTEM.helpers" \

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
    restartIfChanged = false;
    stopIfChanged = false;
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
