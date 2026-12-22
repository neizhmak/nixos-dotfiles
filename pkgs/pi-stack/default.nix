{
  lib,
  writeShellScriptBin,
  runCommand,
  symlinkJoin,
  nodejs_24,
  pi-coding-agent,
  callPackage,
  optchat ? callPackage ./optchat.nix {},
  optchatBranchMemory ? callPackage ./optchat-branch-memory.nix { inherit optchat pi-coding-agent; },
  web ? callPackage ./pi-web {},
  gui ? callPackage ./gui.nix {},
}:

let
  cli = writeShellScriptBin "pi-stack-cli" ''
    export PI_CODING_AGENT_DIR="''${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
    exec "${pi-coding-agent}/bin/pi" "$@"
  '';

  runner = writeShellScriptBin "pi-stack" ''
    set -euo pipefail

    PORT="''${PORT:-30141}"
    HOST="''${PI_WEB_HOSTNAME:-127.0.0.1}"

    export PORT="$PORT"
    export PI_WEB_HOSTNAME="$HOST"
    export PI_WEB_NO_OPEN=1
    export PI_BIN="''${PI_BIN:-${cli}/bin/pi-stack-cli}"
    export PATH="${lib.makeBinPath [ nodejs_24 ]}:$PATH"

    echo "[pi-stack] Starting pure pi-web on $HOST:$PORT (no bridge)..."
    exec "${web}/bin/pi-web" --port "$PORT" --hostname "$HOST" --no-open
  '';

  systemdUnits = runCommand "pi-stack-systemd-units" {} ''
    mkdir -p "$out/lib/systemd/system" "$out/lib/systemd/user"

    cat << 'UNIT_EOF' > "$out/lib/systemd/system/pi-stack.service"
[Unit]
Description=Pi Stack Service (Pure Pi Web + OptChat Core Branch Memory)
After=network.target

[Service]
Type=simple
ExecStart=${runner}/bin/pi-stack
Restart=always
RestartSec=5
Environment=PORT=30141
Environment=PI_WEB_HOSTNAME=127.0.0.1

[Install]
WantedBy=multi-user.target
UNIT_EOF

    cat << 'UNIT_EOF' > "$out/lib/systemd/user/pi-stack.service"
[Unit]
Description=Pi Stack Service (Pure Pi Web + OptChat Core Branch Memory)
After=network.target

[Service]
Type=simple
ExecStart=${runner}/bin/pi-stack
Restart=always
RestartSec=5
Environment=PORT=30141
Environment=PI_WEB_HOSTNAME=127.0.0.1

[Install]
WantedBy=default.target
UNIT_EOF
  '';
in
symlinkJoin {
  name = "pi-stack-0.2.0";
  paths = [
    runner
    cli
    web
    optchatBranchMemory
    gui
  ];
  passthru = {
    inherit optchat optchatBranchMemory web cli gui pi-coding-agent systemdUnits;
    nixosModule = ./module.nix;
  };
  meta = with lib; {
    description = "Pure Pi Web + EasyCLIProxyAPI + canonical OptChat summary-tree branch memory";
    license = licenses.mit;
    platforms = [ "x86_64-linux" ];
    mainProgram = "pi-stack";
  };
}
