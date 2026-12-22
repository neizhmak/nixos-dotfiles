{ lib
, writeShellScriptBin
, symlinkJoin
, jq
, piStack
, cliproxyProvider ? null
, appendBriefExtension ? ../../prime-agent-extensions/append-brief.ts
, defaultTimeoutExtension ? ../../prime-agent-extensions/default-timeout.ts
, xonshToolExtension ? ../../prime-agent-extensions/xonsh-tool.ts
, autoContinueExtension ? ../../prime-agent-extensions/auto-continue.ts
, cliproxyTemplate ? ../../cliproxyapi-template.json
}:

let
  syncEnv = ''
    export PI_CODING_AGENT_DIR="''${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

    # Always bypass proxy for local EasyCLIProxyAPI (127.0.0.1:8317) and loopback/LAN hosts
    export NO_PROXY="localhost,127.0.0.1,::1,100.*,192.168.*''${NO_PROXY:+,$NO_PROXY}''${no_proxy:+,$no_proxy}"
    export no_proxy="$NO_PROXY"

    mkdir -p "$PI_CODING_AGENT_DIR/extensions"

    # Remove stale provider/bridge/full-optchat symlinks left by older generations
    for stale in pi-gemini-app pi-optchat bridge-tools.ts seamless-resume.ts; do
      if [ -L "$PI_CODING_AGENT_DIR/extensions/$stale" ]; then
        target="$(readlink "$PI_CODING_AGENT_DIR/extensions/$stale" 2>/dev/null || true)"
        case "$target" in
          /nix/store/*)
            rm -f "$PI_CODING_AGENT_DIR/extensions/$stale"
            ;;
        esac
      fi
    done

    # EasyCLIProxyAPI provider (only external provider integration)
    ${lib.optionalString (cliproxyProvider != null) ''
    ln -sfn "${cliproxyProvider}/lib/node_modules/@router-for-me/pi-cliproxyapi-provider" "$PI_CODING_AGENT_DIR/extensions/pi-cliproxyapi-provider"
    ''}

    # Canonical OptChat summary-tree memory with Merkle cache (non-blocking for fork/edit/side-chat)
    ln -sfn "${piStack.optchatBranchMemory}/lib/node_modules/pi-optchat-branch-memory" "$PI_CODING_AGENT_DIR/extensions/optchat-branch-memory"

    # Local helper extensions
    ${lib.optionalString (appendBriefExtension != null) ''
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/append-brief.ts" ]; then
      ln -sfn "${appendBriefExtension}" "$PI_CODING_AGENT_DIR/extensions/append-brief.ts"
    fi
    ''}
    ${lib.optionalString (defaultTimeoutExtension != null) ''
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/default-timeout.ts" ]; then
      ln -sfn "${defaultTimeoutExtension}" "$PI_CODING_AGENT_DIR/extensions/default-timeout.ts"
    fi
    ''}
    ${lib.optionalString (xonshToolExtension != null) ''
    ln -sfn "${xonshToolExtension}" "$PI_CODING_AGENT_DIR/extensions/xonsh-tool.ts"
    ''}
    ${lib.optionalString (autoContinueExtension != null) ''
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/auto-continue.ts" ]; then
      ln -sfn "${autoContinueExtension}" "$PI_CODING_AGENT_DIR/extensions/auto-continue.ts"
    fi
    ''}

    # Seed optchat-memory.json config if missing
    if [ ! -e "$PI_CODING_AGENT_DIR/optchat-memory.json" ]; then
      ${jq}/bin/jq -n '{
        enabled: true,
        previousExchange: true,
        previousExchangeKB: 16,
        memorySearch: false,
        jobs: 8,
        refreshAt: 0.3,
        syncCompaction: true
      }' > "$PI_CODING_AGENT_DIR/optchat-memory.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/optchat-memory.json"
    fi

    # Seed retry settings
    if [ ! -e "$PI_CODING_AGENT_DIR/settings.json" ]; then
      ${jq}/bin/jq -n '{ defaultProvider: "cliproxyapi", defaultModel: "gemini-helium-pool", defaultTools: ["xonsh", "date", "zoom"], codemode: { mode: "off" }, retry: { enabled: true, maxRetries: 1000, baseDelayMs: 2000, maxAgentDelayMs: 30000, provider: { timeoutMs: 3600000 } } }' > "$PI_CODING_AGENT_DIR/settings.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/settings.json"
    fi

    # Seed EasyCLIProxyAPI config template if missing
    ${lib.optionalString (cliproxyTemplate != null) ''
    if [ ! -e "$PI_CODING_AGENT_DIR/cliproxyapi.json" ]; then
      cp "${cliproxyTemplate}" "$PI_CODING_AGENT_DIR/cliproxyapi.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/cliproxyapi.json"
    fi
    ''}
  '';

  wrappedCli = writeShellScriptBin "pi-stack-cli" ''
    ${syncEnv}
    exec "${piStack}/bin/pi-stack-cli" "$@"
  '';

  wrappedRunner = writeShellScriptBin "pi-stack" ''
    ${syncEnv}
    export PI_BIN="${wrappedCli}/bin/pi-stack-cli"
    exec "${piStack}/bin/pi-stack" "$@"
  '';
in
symlinkJoin {
  name = "pi-stack-wrapped-0.2.0";
  paths = [
    (lib.hiPrio wrappedRunner)
    (lib.hiPrio wrappedCli)
    piStack
  ];
  meta = piStack.meta // {
    description = "${piStack.meta.description or "pi-stack"} (EasyCLIProxyAPI + OptChat core branch memory)";
  };
}
