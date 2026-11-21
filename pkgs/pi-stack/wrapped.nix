{ lib
, writeShellScriptBin
, symlinkJoin
, jq
, piStack
, cliproxyProvider ? null
, geminiApp ? null
, appendBriefExtension ? ../../prime-agent-extensions/append-brief.ts
, cliproxyTemplate ? ../../cliproxyapi-template.json
, modelsSeed ? ../../prime-agent-models.json
}:

let
  wrappedCli = writeShellScriptBin "pi-stack-cli" ''
    export PI_CODING_AGENT_DIR="''${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

    # EasyCLIProxyAPI overlay
    export HTTPS_PROXY="''${https_proxy:-''${HTTPS_PROXY:-http://127.0.0.1:10809}}"
    export HTTP_PROXY="''${http_proxy:-''${HTTP_PROXY:-$HTTPS_PROXY}}"
    export NO_PROXY="localhost,127.0.0.1,::1''${NO_PROXY:+,$NO_PROXY}''${no_proxy:+,$no_proxy}"
    export https_proxy="$HTTPS_PROXY"
    export http_proxy="$HTTP_PROXY"
    export no_proxy="$NO_PROXY"

    # MCP Exa key resolution overlay
    if [ -z "''${EXA_API_KEY:-}" ] && [ -f "$HOME/.prime/agent/auth.json" ]; then
      EXA_API_KEY="$(${jq}/bin/jq -r '.exa.key // empty' "$HOME/.prime/agent/auth.json" 2>/dev/null || true)"
      if [ -n "$EXA_API_KEY" ]; then
        export EXA_API_KEY
      fi
    fi

    # Ensure extensions directory
    mkdir -p "$PI_CODING_AGENT_DIR/extensions"

    # Overlay: cliproxy provider
    ${lib.optionalString (cliproxyProvider != null) ''
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/pi-cliproxyapi-provider" ]; then
      ln -sfn "${cliproxyProvider}/lib/node_modules/@router-for-me/pi-cliproxyapi-provider" "$PI_CODING_AGENT_DIR/extensions/pi-cliproxyapi-provider"
    fi
    ''}

    # Overlay: gemini-app provider
    ${lib.optionalString (geminiApp != null) ''
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/pi-gemini-app" ]; then
      ln -sfn "${geminiApp}/lib/node_modules/pi-gemini-app" "$PI_CODING_AGENT_DIR/extensions/pi-gemini-app"
    fi
    ''}

    # Overlay: append-brief extension ("Кратко")
    ${lib.optionalString (appendBriefExtension != null) ''
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/append-brief.ts" ]; then
      ln -sfn "${appendBriefExtension}" "$PI_CODING_AGENT_DIR/extensions/append-brief.ts"
    fi
    ''}

    # Overlay: seed cliproxyapi.json template if missing
    ${lib.optionalString (cliproxyTemplate != null) ''
    if [ ! -e "$PI_CODING_AGENT_DIR/cliproxyapi.json" ]; then
      cp "${cliproxyTemplate}" "$PI_CODING_AGENT_DIR/cliproxyapi.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/cliproxyapi.json"
    fi
    ''}

    # Overlay: seed models.json if missing
    ${lib.optionalString (modelsSeed != null) ''
    if [ ! -e "$PI_CODING_AGENT_DIR/models.json" ]; then
      cp "${modelsSeed}" "$PI_CODING_AGENT_DIR/models.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/models.json"
    fi
    ''}

    # Overlay: Exa MCP in mcp.json
    exa_cmd="!KEY=\$(${jq}/bin/jq -r '.exa.key // empty' \"\$HOME/.prime/agent/auth.json\" 2>/dev/null); echo -n \"\''${KEY:-\$EXA_API_KEY}\""
    if [ ! -e "$PI_CODING_AGENT_DIR/mcp.json" ]; then
      ${jq}/bin/jq -n --arg cmd "$exa_cmd" \
        '{ mcpServers: { exa: { url: "https://mcp.exa.ai/mcp", headers: { "x-api-key": $cmd }, exposure: "direct" } } }' > "$PI_CODING_AGENT_DIR/mcp.json"
      chmod 0600 "$PI_CODING_AGENT_DIR/mcp.json"
    else
      tmp_mcp=$(mktemp)
      if ${jq}/bin/jq --arg cmd "$exa_cmd" '.mcpServers.exa = {"url":"https://mcp.exa.ai/mcp","headers":{"x-api-key":$cmd},"exposure":"direct"}' "$PI_CODING_AGENT_DIR/mcp.json" > "$tmp_mcp" 2>/dev/null; then
        mv "$tmp_mcp" "$PI_CODING_AGENT_DIR/mcp.json"
        chmod 0600 "$PI_CODING_AGENT_DIR/mcp.json"
      else
        rm -f "$tmp_mcp"
      fi
    fi

    # Delegate to base pi-stack-cli (runs pi-coding-agent + pi-optchat)
    exec "${piStack}/bin/pi-stack-cli" "$@"
  '';

  wrappedRunner = writeShellScriptBin "pi-stack" ''
    export PI_BIN="${wrappedCli}/bin/pi-stack-cli"
    exec "${piStack}/bin/pi-stack" "$@"
  '';
in
symlinkJoin {
  name = "pi-stack-wrapped-0.1.0";
  paths = [
    (lib.hiPrio wrappedRunner)
    (lib.hiPrio wrappedCli)
    piStack
  ] ++ lib.optional (geminiApp != null) geminiApp;
  meta = piStack.meta // {
    description = "${piStack.meta.description or "pi-stack"} (with EasyCLIProxyAPI, Exa MCP, append-brief overlay)";
  };
}
