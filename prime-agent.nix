{ config, pkgs, lib, inputs ? null, ... }:
let
  useFlakeInput = inputs != null && inputs ? prime-agent-latest-json;
  primeAgentReleaseData = if useFlakeInput
    then builtins.fromJSON (builtins.readFile inputs.prime-agent-latest-json)
    else builtins.fromJSON (builtins.readFile ./prime-agent-release.json);
  primeAgentReleaseAssets = primeAgentReleaseData.binaries_v2 or primeAgentReleaseData.binariesV2 or primeAgentReleaseData.binaries;
  primeAgentLinuxAsset = builtins.head (
    builtins.filter (asset: asset.platform == (
      if pkgs.stdenv.hostPlatform.system == "x86_64-linux" then "linux-x64"
      else if pkgs.stdenv.hostPlatform.system == "aarch64-linux" then "linux-arm64"
      else throw "Prime Agent binary is unavailable for this platform"
    )) primeAgentReleaseAssets
  );

  cliproxySyncLib = pkgs.stdenv.mkDerivation {
    pname = "prime-agent-cliproxyapi-sync";
    version = "1.0.0";
    src = ./cliproxyapi-sync;
    nativeBuildInputs = [ pkgs.patchelf ];
    buildInputs = [ pkgs.cjson ];
    buildPhase = ''
      $CC -shared -fPIC -O2 -Wall -Wextra -Werror cliproxy_sync.c -o libcliproxyapi_sync.so -lcjson -ldl
    '';
    installPhase = ''
      mkdir -p $out/lib
      cp libcliproxyapi_sync.so $out/lib/
    '';
  };

  primeAgentPayload = pkgs.stdenv.mkDerivation {
    pname = "prime-agent-payload";
    version = lib.removePrefix "v" primeAgentReleaseData.version;
    src = pkgs.fetchurl {
      url = "https://github.com/PrimeIntellect-ai/prime-agent/releases/download/${primeAgentReleaseData.version}/${primeAgentLinuxAsset.file}";
      sha256 = primeAgentLinuxAsset.sha256;
    };
    nativeBuildInputs = [ pkgs.autoPatchelfHook pkgs.gnutar pkgs.patchelf ];
    buildInputs = [ pkgs.glibc pkgs.stdenv.cc.cc.lib pkgs.cjson cliproxySyncLib ];
    dontUnpack = true;
    dontBuild = true;
    installPhase = ''
      mkdir -p "$out/share/prime-agent"
      tar -xzf "$src" -C "$out/share/prime-agent"
    '';
    postFixup = ''
      patchelf --add-rpath "${cliproxySyncLib}/lib:${pkgs.cjson}/lib" "$out/share/prime-agent/prime-agent"
      patchelf --add-needed libcliproxyapi_sync.so "$out/share/prime-agent/prime-agent"
    '';
    meta.mainProgram = "prime-agent";
  };

  cliproxyProviderData = builtins.fromJSON (builtins.readFile ./cliproxyapi-provider.json);
  cliproxyLock = builtins.fromJSON (builtins.readFile ./prime-agent-npm/package-lock.json);
  cliproxyPeerPiAiVersion = cliproxyLock.packages."node_modules/@earendil-works/pi-ai".version;
  cliproxyPeerCodingAgentVersion = cliproxyLock.packages."node_modules/@earendil-works/pi-coding-agent".version;

  # Keep a reproducible Nix-built peer dependency tree. A new upstream plugin
  # release is accepted only while its published peer contract still matches
  # this lock; otherwise evaluation fails instead of silently dropping peers.
  cliproxyPeerTree = pkgs.buildNpmPackage {
    pname = "pi-cliproxyapi-peer-tree";
    version = cliproxyLock.version;
    src = ./prime-agent-npm;
    npmDepsHash = "sha256-UJP3sUv/mzG6gfUzIWFvim+r07DOGx8YJqm60ELKxO4=";
    npmDepsFetcherVersion = 2;
    dontNpmBuild = true;
    installPhase = ''
      runHook preInstall
      mkdir -p "$out/lib/node_modules"
      cp -a node_modules/. "$out/lib/node_modules/"
      runHook postInstall
    '';
    meta.platforms = lib.platforms.linux;
  };

  cliproxyProvider = pkgs.stdenvNoCC.mkDerivation {
    pname = "pi-cliproxyapi-provider";
    version = cliproxyProviderData.version;
    src = pkgs.fetchurl {
      url = cliproxyProviderData.dist.tarball;
      hash = cliproxyProviderData.dist.integrity;
    };
    nativeBuildInputs = [ pkgs.gnutar ];
    dontUnpack = true;
    dontBuild = true;
    installPhase = ''
      set -e
      srcRoot="${cliproxyPeerTree}/lib/node_modules"
      destRoot="$out/lib/node_modules"
      mkdir -p "$destRoot"
      for entry in "$srcRoot"/* "$srcRoot"/.[!.]*; do
        [ -e "$entry" ] || continue
        name="$(basename "$entry")"
        if [ "$name" = "@router-for-me" ]; then
          mkdir -p "$destRoot/@router-for-me"
          for scoped in "$entry"/*; do
            [ -e "$scoped" ] || continue
            packageName="$(basename "$scoped")"
            if [ "$packageName" != "pi-cliproxyapi-provider" ]; then
              ln -s "$scoped" "$destRoot/@router-for-me/$packageName"
            fi
          done
        else
          ln -s "$entry" "$destRoot/$name"
        fi
      done
      mkdir -p "$destRoot/@router-for-me/pi-cliproxyapi-provider"
      tar -xzf "$src" --strip-components=1 -C "$destRoot/@router-for-me/pi-cliproxyapi-provider"
    '';
    meta.platforms = lib.platforms.linux;
  };

  primeAgent = pkgs.writeShellScriptBin "prime-agent" ''
    export PRIME_AGENT_CODING_AGENT_DIR="''${PRIME_AGENT_CODING_AGENT_DIR:-$HOME/.prime/agent}"
    export PRIME_AGENT_WEBSEARCH_PROVIDER="''${PRIME_AGENT_WEBSEARCH_PROVIDER:-exa}"
    export HTTPS_PROXY="''${https_proxy:-''${HTTPS_PROXY:-http://127.0.0.1:10809}}"
    export HTTP_PROXY="''${http_proxy:-''${HTTP_PROXY:-$HTTPS_PROXY}}"
    export NO_PROXY="localhost,127.0.0.1,::1''${NO_PROXY:+,$NO_PROXY}''${no_proxy:+,$no_proxy}"
    export https_proxy="$HTTPS_PROXY"
    export http_proxy="$HTTP_PROXY"
    export no_proxy="$NO_PROXY"
    export NPM_CONFIG_PREFIX="${cliproxyProvider}"

    # Every entry point (CLI, Fleet, Studio) moves the resident daemon and
    # its worker/kernel children out of WSL init.scope into a bounded slice.
    # Nix sandbox package checks already run inside the bounded build service.
    if [ "${config.portable.platform}" = "wsl" ] && [ -z "''${NIX_BUILD_TOP:-}" ]; then
      case "''${1:-}" in
        # Local control and diagnostics remain available without WSL networking.
        --help|-h|--version|-V|-v|help|version|stop|shutdown|status|doctor) ;;
        *)
          if [ -x /sbin/wslinfo ] && [ "$(/sbin/wslinfo --networking-mode)" = "none" ]; then
            echo "Prime: WSL has no network (networkingMode=None). Restore WSL networking before starting a task." >&2
            exit 69
          fi
          ;;
      esac
      if [ "''${PRIME_AGENT_IN_RESOURCE_SCOPE:-}" != "1" ]; then
        uid=$(${pkgs.coreutils}/bin/id -u)
        export XDG_RUNTIME_DIR="''${XDG_RUNTIME_DIR:-/run/user/$uid}"
        export DBUS_SESSION_BUS_ADDRESS="''${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
        if [ ! -S "$XDG_RUNTIME_DIR/bus" ]; then
          echo "Prime: bounded user manager is unavailable; refusing an unbounded launch." >&2
          exit 69
        fi
        export PRIME_AGENT_IN_RESOURCE_SCOPE=1
        exec ${pkgs.systemd}/bin/systemd-run --user --scope --quiet --collect \
          --same-dir --expand-environment=no --slice=prime-workloads.slice \
          --property=OOMPolicy=continue -- "$0" "$@"
      fi
    fi

    args=("$@")
    has_print=false
    has_model=false
    for arg in "$@"; do
      if [ "$arg" = "-p" ] || [ "$arg" = "--print" ]; then
        has_print=true
      elif [ "$arg" = "-m" ] || [ "$arg" = "--model" ] || [[ "$arg" == --model=* ]] || [[ "$arg" == -m=* ]]; then
        has_model=true
      fi
    done

    if [ "$has_print" = true ] && [ "$has_model" = false ]; then
      def_m=$(${pkgs.python3}/bin/python3 -c '
import json, os
try:
    mf_path = os.path.expanduser("~/.prime/agent/models.json")
    valid_ids = set()
    first_model = ""
    if os.path.exists(mf_path):
        with open(mf_path) as mf:
            md = json.load(mf)
        mods = md.get("providers", {}).get("cliproxyapi", {}).get("models", [])
        for mod in mods:
            mid = mod.get("id")
            if mid:
                valid_ids.add(mid)
                valid_ids.add("cliproxyapi/" + mid)
                if not first_model:
                    first_model = "cliproxyapi/" + mid

    sf_path = os.path.expanduser("~/.prime/agent/settings.json")
    m = ""
    if os.path.exists(sf_path):
        with open(sf_path) as sf:
            s = json.load(sf)
        m = s.get("defaultModel") or ""

    if m and m in valid_ids:
        if "/" not in m:
            m = "cliproxyapi/" + m
        print(m)
    elif first_model:
        print(first_model)
except Exception:
    pass
' 2>/dev/null)
      if [ -n "$def_m" ]; then
        args=("--model" "$def_m" "''${args[@]}")
      fi
    fi

    exec "${primeAgentPayload}/share/prime-agent/prime-agent" "''${args[@]}"
  '';
in
assert (cliproxyProviderData.dependencies or {}) == {};
assert (cliproxyProviderData.peerDependencies."@earendil-works/pi-ai" or null) == "*";
assert (cliproxyProviderData.peerDependencies."@earendil-works/pi-coding-agent" or null) == ">=0.82.0";
assert lib.versionAtLeast cliproxyPeerCodingAgentVersion "0.82.0";
{
  environment.systemPackages = with pkgs; [
    primeAgent
    cliproxySyncLib
    cliproxyProvider
    git
    uv
    nodejs
  ];
}
