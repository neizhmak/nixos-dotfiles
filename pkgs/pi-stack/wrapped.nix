{ lib
, writeShellScriptBin
, writeText
, symlinkJoin
, jq
, python3
, piStack
, appendBriefExtension ? ./extensions/append-brief.ts
, defaultTimeoutExtension ? ./extensions/default-timeout.ts
, bashToolExtension ? ./extensions/bash-tool.ts
, autoContinueExtension ? ./extensions/auto-continue.ts
, goalExtension ? ./extensions/goal.ts
, extraExtensions ? {}
, extraConfigFiles ? {}
, defaultSettings ? {
    transport = "sse";
    defaultTools = [ "bash" "date" "zoom" ];
    codemode = { mode = "off"; };
    compaction = { enabled = false; };
    retry = {
      enabled = false;
      maxRetries = 0;
      baseDelayMs = 2000;
      maxAgentDelayMs = 30000;
      provider = { timeoutMs = 3600000; };
    };
  }
, managedSettings ? {
    compaction = { enabled = false; };
  }
, settingsHelper ? ../../scripts/pi-stack-settings.py
}:

let
  defaultSettingsFile = writeText "pi-stack-default-settings.json" (builtins.toJSON defaultSettings);
  managedSettingsFile = writeText "pi-stack-managed-settings.json" (builtins.toJSON managedSettings);
  syncEnv = ''
    export PI_CODING_AGENT_DIR="''${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

    # Always bypass proxy for loopback and LAN hosts
    export NO_PROXY="localhost,127.0.0.1,::1,100.*,192.168.*''${NO_PROXY:+,$NO_PROXY}''${no_proxy:+,$no_proxy}"
    export no_proxy="$NO_PROXY"

    mkdir -p "$PI_CODING_AGENT_DIR/extensions"

    # Optional external provider/addon extensions
    ${lib.concatStringsSep "\n" (lib.mapAttrsToList (name: path: ''
      ln -sfn ${lib.escapeShellArg (toString path)} "$PI_CODING_AGENT_DIR/extensions/${name}"
    '') extraExtensions)}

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
    ${lib.optionalString (bashToolExtension != null) ''
    ln -sfn "${bashToolExtension}" "$PI_CODING_AGENT_DIR/extensions/bash-tool.ts"
    ''}
    ${lib.optionalString (autoContinueExtension != null) ''
    ln -sfn "${autoContinueExtension}" "$PI_CODING_AGENT_DIR/extensions/auto-continue.ts"
    ''}
    ${lib.optionalString (goalExtension != null) ''
    ln -sfn "${goalExtension}" "$PI_CODING_AGENT_DIR/extensions/goal.ts"
    ''}

    # Seed optchat-memory.json config if missing
    if [ ! -e "$PI_CODING_AGENT_DIR/optchat-memory.json" ]; then
      ${jq}/bin/jq -n '{
        enabled: true,
        compactor: {
          thinking: "low"
        },
        previousExchange: true,
        previousExchangeKB: 16,
        memorySearch: false,
        jobs: 8,
        refreshAt: 0.3,
        syncCompaction: false
      }' > "$PI_CODING_AGENT_DIR/optchat-memory.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/optchat-memory.json"
    fi

    # Seed defaults if missing and declaratively reconcile managed settings
    ${python3}/bin/python3 ${settingsHelper} \
      --path "$PI_CODING_AGENT_DIR/settings.json" \
      --defaults ${defaultSettingsFile} \
      --managed ${managedSettingsFile}

    # Seed optional external config files if missing
    ${lib.concatStringsSep "\n" (lib.mapAttrsToList (name: srcPath: ''
      if [ ! -e "$PI_CODING_AGENT_DIR/${name}" ]; then
        cp "${srcPath}" "$PI_CODING_AGENT_DIR/${name}"
        chmod 0600 "$PI_CODING_AGENT_DIR/${name}"
      fi
    '') extraConfigFiles)}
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
    description = "${piStack.meta.description or "pi-stack"} (wrapped with OptChat branch memory)";
  };
}
