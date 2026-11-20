{ lib
, stdenv
, makeWrapper
, writeShellScriptBin
, runCommand
, symlinkJoin
, nodejs_22
, pi-coding-agent
, callPackage
, optchat ? callPackage ./optchat.nix {}
, web ? callPackage ./web.nix {}
, bridge ? callPackage ./bridge.nix {}
, gui ? callPackage ./gui.nix {}
}:

let
  cli = writeShellScriptBin "pi-stack-cli" ''
    export PI_CODING_AGENT_DIR="''${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
    mkdir -p "$PI_CODING_AGENT_DIR/extensions"
    if [ ! -e "$PI_CODING_AGENT_DIR/extensions/pi-optchat" ]; then
      ln -sfn "${optchat}/lib/node_modules/pi-optchat" "$PI_CODING_AGENT_DIR/extensions/pi-optchat"
    fi
    exec "${pi-coding-agent}/bin/pi" "$@"
  '';

  runner = writeShellScriptBin "pi-stack" ''
    set -euo pipefail

    PORT="''${PORT:-30141}"
    UPSTREAM_PORT="''${PI_WEB_BACKEND_PORT:-$((PORT + 1))}"
    HOST="''${PI_WEB_HOSTNAME:-0.0.0.0}"

    export PORT="$PORT"
    export UPSTREAM_PORT="$UPSTREAM_PORT"
    export UPSTREAM_HOST="127.0.0.1"
    export PI_WEB_BRIDGE_PORT="$PORT"
    export PI_WEB_BRIDGE_HOST="$HOST"
    export PI_WEB_UPSTREAM="http://127.0.0.1:$UPSTREAM_PORT"
    export PI_BIN="''${PI_BIN:-${cli}/bin/pi-stack-cli}"

    export PATH="${lib.makeBinPath [ nodejs_22 ]}:$PATH"

    cleanup() {
      echo "[pi-stack] Shutting down..."
      trap - SIGINT SIGTERM SIGHUP EXIT
      kill -TERM "$BRIDGE_PID" 2>/dev/null || true
      kill -TERM "$WEB_PID" 2>/dev/null || true
      wait "$WEB_PID" 2>/dev/null || true
      wait "$BRIDGE_PID" 2>/dev/null || true
      exit 0
    }

    trap cleanup SIGINT SIGTERM SIGHUP EXIT

    echo "[pi-stack] Starting pi-web on 127.0.0.1:$UPSTREAM_PORT..."
    PORT="$UPSTREAM_PORT" PI_WEB_HOSTNAME="127.0.0.1" "${web}/bin/pi-web" &
    WEB_PID=$!

    echo "[pi-stack] Starting pi-web-bridge on $HOST:$PORT..."
    "${bridge}/bin/pi-web-bridge" &
    BRIDGE_PID=$!

    wait -n "$WEB_PID" "$BRIDGE_PID" || true
    cleanup
  '';

  systemdUnits = runCommand "pi-stack-systemd-units" {} ''
    mkdir -p "$out/lib/systemd/system" "$out/lib/systemd/user"

    cat << 'EOF' > "$out/lib/systemd/system/pi-stack.service"
[Unit]
Description=Pi Stack Service (Pi + OptChat + Bridge + Web UI)
After=network.target

[Service]
Type=simple
ExecStart=${runner}/bin/pi-stack
Restart=always
RestartSec=5
Environment=PORT=30141
Environment=PI_WEB_BACKEND_PORT=30142
Environment=PI_WEB_HOSTNAME=0.0.0.0
Environment=PI_OPTCHAT_DEFAULT_PROFILE=default

[Install]
WantedBy=multi-user.target
EOF

    cat << 'EOF' > "$out/lib/systemd/user/pi-stack.service"
[Unit]
Description=Pi Stack Service (Pi + OptChat + Bridge + Web UI)
After=network.target

[Service]
Type=simple
ExecStart=${runner}/bin/pi-stack
Restart=always
RestartSec=5
Environment=PORT=30141
Environment=PI_WEB_BACKEND_PORT=30142
Environment=PI_WEB_HOSTNAME=0.0.0.0
Environment=PI_OPTCHAT_DEFAULT_PROFILE=default

[Install]
WantedBy=default.target
EOF
  '';
in
symlinkJoin {
  name = "pi-stack-0.1.0";
  paths = [
    runner
    cli
    bridge
    web
    optchat
    gui
  ];
  passthru = {
    inherit optchat web bridge cli gui systemdUnits;
    nixosModule = ./module.nix;
  };
  meta = with lib; {
    description = "Integrated Pi coding agent stack with OptChat and Pi-Web";
    license = licenses.mit;
    platforms = platforms.linux ++ platforms.darwin;
    mainProgram = "pi-stack";
  };
}
