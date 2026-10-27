{ config, pkgs, lib, ... }:
let
  cfg = config.portable;

  cliproxyProviderData = builtins.fromJSON (builtins.readFile ../cliproxyapi-provider.json);
  cliproxyLock = builtins.fromJSON (builtins.readFile ../prime-agent-npm/package-lock.json);
  cliproxyPeerPiAiVersion = cliproxyLock.packages."node_modules/@earendil-works/pi-ai".version;
  cliproxyPeerCodingAgentVersion = cliproxyLock.packages."node_modules/@earendil-works/pi-coding-agent".version;

  cliproxyPeerTree = pkgs.buildNpmPackage {
    pname = "pi-cliproxyapi-peer-tree";
    version = cliproxyLock.version;
    src = ../prime-agent-npm;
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

  piOptchatData = builtins.fromJSON (builtins.readFile ../pi-optchat.json);
  piOptchat = pkgs.stdenv.mkDerivation {
    pname = "pi-optchat";
    version = piOptchatData.version;
    src = pkgs.fetchurl {
      url = piOptchatData.tarball;
      hash = piOptchatData.hash;
    };
    nativeBuildInputs = [ pkgs.gnutar ];
    dontBuild = true;
    postPatch = ''
      substituteInPlace src/profiles.ts         --replace-fail "provider: 'anthropic', model: 'claude-sonnet-5-5', thinking: 'medium'" "provider: 'cliproxyapi', model: 'gemini-3.5-flash-lite', thinking: 'low'"         --replace-fail "provider: 'anthropic', model: 'claude-opus-5-5', thinking: 'high'" "provider: 'cliproxyapi', model: 'claude-sonnet-4-6', thinking: 'high'"
    '';
    installPhase = ''
      mkdir -p "$out/lib/node_modules/pi-optchat"
      cp -r . "$out/lib/node_modules/pi-optchat/"
    '';
    meta.platforms = lib.platforms.linux;
  };

  proxyTemplate = ../cliproxyapi-template.json;
  modelsSeed = ../prime-agent-models.json;

  piCli = pkgs.writeShellScriptBin "pi" ''
    export PI_CODING_AGENT_DIR="''${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
    export HTTPS_PROXY="''${https_proxy:-''${HTTPS_PROXY:-http://127.0.0.1:10809}}"
    export HTTP_PROXY="''${http_proxy:-''${HTTP_PROXY:-$HTTPS_PROXY}}"
    export NO_PROXY="localhost,127.0.0.1,::1''${NO_PROXY:+,$NO_PROXY}''${no_proxy:+,$no_proxy}"
    export https_proxy="$HTTPS_PROXY"
    export http_proxy="$HTTP_PROXY"
    export no_proxy="$NO_PROXY"

    # Ensure $PI_CODING_AGENT_DIR directory structure and extensions
    if [ ! -d "$PI_CODING_AGENT_DIR/extensions" ]; then
      mkdir -p "$PI_CODING_AGENT_DIR/extensions"
    fi

    # Link extensions if missing
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/pi-cliproxyapi-provider" ]; then
      ln -sfn "${cliproxyProvider}/lib/node_modules/@router-for-me/pi-cliproxyapi-provider" "$PI_CODING_AGENT_DIR/extensions/pi-cliproxyapi-provider"
    fi
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/pi-optchat" ]; then
      ln -sfn "${piOptchat}/lib/node_modules/pi-optchat" "$PI_CODING_AGENT_DIR/extensions/pi-optchat"
    fi

    # Seed cliproxyapi.json if missing
    if [ ! -e "$PI_CODING_AGENT_DIR/cliproxyapi.json" ]; then
      cp ${proxyTemplate} "$PI_CODING_AGENT_DIR/cliproxyapi.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/cliproxyapi.json"
    fi

    # Seed models.json if missing
    if [ ! -e "$PI_CODING_AGENT_DIR/models.json" ]; then
      cp ${modelsSeed} "$PI_CODING_AGENT_DIR/models.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/models.json"
    fi

    # Seed settings.json if missing
    if [ ! -e "$PI_CODING_AGENT_DIR/settings.json" ]; then
      cat << 'EOF' > "$PI_CODING_AGENT_DIR/settings.json"
{
  "defaultProvider": "cliproxyapi",
  "defaultModel": null
}
EOF
      chmod 0600 "$PI_CODING_AGENT_DIR/settings.json"
    fi

    # WSL resource slice management
    if [ "${config.portable.platform}" = "wsl" ] && [ -z "''${NIX_BUILD_TOP:-}" ]; then
      case "''${1:-}" in
        --help|-h|--version|-V|-v|help|version|stop|shutdown|status|doctor) ;;
        *)
          if [ -x /sbin/wslinfo ] && [ "$(/sbin/wslinfo --networking-mode)" = "none" ]; then
            echo "Pi: WSL has no network (networkingMode=None). Restore WSL networking before starting a task." >&2
            exit 69
          fi
          ;;
      esac
      if [ "''${PI_IN_RESOURCE_SCOPE:-}" != "1" ]; then
        uid=$(${pkgs.coreutils}/bin/id -u)
        export XDG_RUNTIME_DIR="''${XDG_RUNTIME_DIR:-/run/user/$uid}"
        export DBUS_SESSION_BUS_ADDRESS="''${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
        if [ -S "$XDG_RUNTIME_DIR/bus" ]; then
          export PI_IN_RESOURCE_SCOPE=1
          exec ${pkgs.systemd}/bin/systemd-run --user --scope --quiet --collect             --same-dir --expand-environment=no --slice=prime-workloads.slice             --property=OOMPolicy=continue -- "$0" "$@"
        fi
      fi
    fi

    exec ${pkgs.nodejs}/bin/node "${cliproxyPeerTree}/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" "$@"
  '';
in {
  environment.systemPackages = [
    piCli
    piOptchat
    cliproxyProvider
  ];

  system.activationScripts.piInitialSettings = {
    deps = [ "users" ];
    text = ''
      home=${lib.escapeShellArg config.users.users.${cfg.user}.home}
      agent_dir="$home/.pi/agent"

      ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users         "$agent_dir" "$agent_dir/extensions"

      if [ ! -e "$agent_dir/cliproxyapi.json" ]; then
        ${pkgs.coreutils}/bin/install -m 0600 -o ${lib.escapeShellArg cfg.user} -g users           ${proxyTemplate} "$agent_dir/cliproxyapi.json"
      fi

      if [ ! -e "$agent_dir/models.json" ]; then
        ${pkgs.coreutils}/bin/install -m 0600 -o ${lib.escapeShellArg cfg.user} -g users           ${modelsSeed} "$agent_dir/models.json"
      fi

      if [ ! -e "$agent_dir/settings.json" ]; then
        ${pkgs.coreutils}/bin/cat << 'EOF' > "$agent_dir/settings.json"
{
  "defaultProvider": "cliproxyapi",
  "defaultModel": null
}
EOF
        ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$agent_dir/settings.json"
        ${pkgs.coreutils}/bin/chmod 0600 "$agent_dir/settings.json"
      fi

      ${pkgs.coreutils}/bin/ln -sfn "${cliproxyProvider}/lib/node_modules/@router-for-me/pi-cliproxyapi-provider" "$agent_dir/extensions/pi-cliproxyapi-provider"
      ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$agent_dir/extensions/pi-cliproxyapi-provider"

      ${pkgs.coreutils}/bin/ln -sfn "${piOptchat}/lib/node_modules/pi-optchat" "$agent_dir/extensions/pi-optchat"
      ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users "$agent_dir/extensions/pi-optchat"

      # Pre-seed OptChat default profile with cliproxyapi settings
      optchat_dir="$home/.optchat"
      optchat_default_dir="$optchat_dir/profiles/default"
      ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users         "$optchat_dir" "$optchat_dir/profiles" "$optchat_default_dir"

      if [ ! -e "$optchat_default_dir/config.json" ]; then
        ${pkgs.coreutils}/bin/cat << 'EOF' > "$optchat_default_dir/config.json"
{
  "compactor": {
    "provider": "cliproxyapi",
    "model": "gemini-3.5-flash-lite",
    "thinking": "low"
  },
  "subagent": {
    "provider": "cliproxyapi",
    "model": "claude-sonnet-4-6",
    "thinking": "high"
  },
  "main": {
    "provider": "cliproxyapi",
    "model": "gemini-3.5-flash-lite",
    "thinking": "low"
  }
}
EOF
        ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$optchat_default_dir/config.json"
        ${pkgs.coreutils}/bin/chmod 0600 "$optchat_default_dir/config.json"
      fi

      if [ ! -e "$optchat_default_dir/AGENTS.md" ]; then
        ${pkgs.coreutils}/bin/cat << 'EOF' > "$optchat_default_dir/AGENTS.md"
# Default Profile

OptChat persistent profile configured for CLIProxyAPI.
EOF
        ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$optchat_default_dir/AGENTS.md"
        ${pkgs.coreutils}/bin/chmod 0644 "$optchat_default_dir/AGENTS.md"
      fi

      if [ ! -e "$optchat_dir/last-profile" ]; then
        echo -n "default" > "$optchat_dir/last-profile"
        ${pkgs.coreutils}/bin/chown ${lib.escapeShellArg cfg.user}:users "$optchat_dir/last-profile"
        ${pkgs.coreutils}/bin/chmod 0600 "$optchat_dir/last-profile"
      fi
    '';
  };
}
