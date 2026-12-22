{ config, pkgs, lib, ... }:
let
  cfg = config.portable;
  primeAgent = pkgs.callPackage ../pkgs/prime-agent {};
  cliproxySyncLib = primeAgent.cliproxySyncLib;
  cliproxyProvider = pkgs.callPackage ../pkgs/pi-cliproxyapi-provider {
    peerTree = primeAgent.cliproxyPeerTree;
  };

  primeAgentWrapper = pkgs.writeShellScriptBin "prime-agent" ''
    export PRIME_AGENT_CODING_AGENT_DIR="''${PRIME_AGENT_CODING_AGENT_DIR:-$HOME/.prime/agent}"
    export PRIME_AGENT_WEBSEARCH_PROVIDER="''${PRIME_AGENT_WEBSEARCH_PROVIDER:-exa}"
    export HTTPS_PROXY="''${https_proxy:-''${HTTPS_PROXY:-http://127.0.0.1:10809}}"
    export HTTP_PROXY="''${http_proxy:-''${HTTP_PROXY:-$HTTPS_PROXY}}"
    export NO_PROXY="localhost,127.0.0.1,::1''${NO_PROXY:+,$NO_PROXY}''${no_proxy:+,$no_proxy}"
    export https_proxy="$HTTPS_PROXY"
    export http_proxy="$HTTP_PROXY"
    export no_proxy="$NO_PROXY"
    export NPM_CONFIG_PREFIX="${cliproxyProvider}"

    if [ "${cfg.platform}" = "wsl" ] && [ -z "''${NIX_BUILD_TOP:-}" ]; then
      case "''${1:-}" in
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
        exec ${pkgs.systemd}/bin/systemd-run --user --scope --quiet --collect           --same-dir --expand-environment=no --slice=prime-workloads.slice           --property=OOMPolicy=continue -- "$0" "$@"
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

    exec "${primeAgent}/bin/prime-agent" "''${args[@]}"
  '';
in
{
  environment.systemPackages = with pkgs; [
    primeAgentWrapper
    cliproxySyncLib
    cliproxyProvider
    git
    uv
    nodejs
  ];
}
