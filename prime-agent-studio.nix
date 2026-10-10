{ config, pkgs, lib, inputs ? null, ... }:
let
  cfg = config.portable;
  useFlakeInput = inputs != null && inputs ? prime-agent-studio;
  releaseData = if !useFlakeInput then builtins.fromJSON (builtins.readFile ./prime-agent-studio-release.json) else null;

  studioSrc = if useFlakeInput then inputs.prime-agent-studio else pkgs.fetchFromGitHub {
    owner = "zerr0o";
    repo = "prime-agent-studio";
    rev = releaseData.rev;
    hash = releaseData.hash;
  };

  primeAgentStudio = pkgs.stdenvNoCC.mkDerivation {
    pname = "prime-agent-studio";
    version = if useFlakeInput then "latest" else releaseData.version;
    src = studioSrc;
    nativeBuildInputs = [ pkgs.makeWrapper ];
    postPatch = ''
      substituteInPlace lib/agent.mjs \
        --replace-fail 'node: !/\.exe$/i.test(path)' 'node: /\.(?:[cm]?js)$/i.test(path)'
    '';
    installPhase = ''
      mkdir -p $out/share/prime-agent-studio $out/bin
      cp -r . $out/share/prime-agent-studio/
      ln -s "/home/${cfg.user}/.local/share/prime-agent-studio/node_modules" "$out/share/prime-agent-studio/node_modules"
      makeWrapper ${pkgs.nodejs}/bin/node $out/bin/prime-agent-studio \
        --add-flags "$out/share/prime-agent-studio/server.mjs"
    '';
    meta = with lib; {
      description = "A local workspace for Prime Agent with persistent sessions and mobile access";
      homepage = "https://github.com/zerr0o/prime-agent-studio";
      license = licenses.mit;
      platforms = platforms.linux;
      mainProgram = "prime-agent-studio";
    };
  };

  proxyScript = pkgs.writeText "prime-agent-studio-proxy.js" (builtins.readFile ./scripts/prime-agent-studio-proxy.js);

  python = pkgs.python3.withPackages (p: [
    (p.pyyaml.override { libyaml = null; })
  ]);
  credentials = pkgs.writeText "nixos-credentials.py" (builtins.readFile ./scripts/credentials.py);
in {
  environment.systemPackages = [
    primeAgentStudio
  ];

  systemd.services.prime-agent-studio = {
    description = "Prime Agent Studio workspace server";
    wantedBy = [ "multi-user.target" ];
    after = [ "network.target" ];
    preStart = ''
      DATA_DIR="/home/${cfg.user}/.local/share/prime-agent-studio"
      mkdir -p "$DATA_DIR" /home/${cfg.user}/.config/prime-agent-studio
      if [ ! -f "$DATA_DIR/package-lock.json" ] || ! cmp -s "${primeAgentStudio}/share/prime-agent-studio/package-lock.json" "$DATA_DIR/package-lock.json"; then
        cp -f "${primeAgentStudio}/share/prime-agent-studio/package.json" "${primeAgentStudio}/share/prime-agent-studio/package-lock.json" "$DATA_DIR/"
        chmod u+w "$DATA_DIR/package.json" "$DATA_DIR/package-lock.json" 2>/dev/null || true
        cd "$DATA_DIR"
        ${pkgs.nodejs}/bin/npm ci --omit=dev --no-audit --no-fund
      fi
    '';
    serviceConfig = {
      Type = "simple";
      User = cfg.user;
      WorkingDirectory = "/home/" + cfg.user;
      ExecStart = "${primeAgentStudio}/bin/prime-agent-studio";
      Restart = "always";
      RestartSec = "10s";
      Environment = [
        ("PORT=" + (toString cfg.studioPort))
        ("HOME=/home/" + cfg.user)
        ("PATH=/run/current-system/sw/bin:${pkgs.nodejs}/bin:${pkgs.python3}/bin")
        ("NODE_PATH=/home/" + cfg.user + "/.local/share/prime-agent-studio/node_modules")
        ("PRIME_AGENT_GUI_DATA_DIR=/home/" + cfg.user + "/.local/share/prime-agent-studio")
        ("PRIME_AGENT_GUI_INITIAL_CWD=/home/" + cfg.user)
        ("PRIME_AGENT_CODING_AGENT_DIR=/home/" + cfg.user + "/.prime/agent")
        "PRIME_AGENT_CLI=/run/current-system/sw/bin/prime-agent"
      ];
    };
  };

  systemd.services.prime-agent-studio-proxy = {
    description = "Prime Agent Studio authentication reverse proxy for Funnel access";
    wantedBy = [ "multi-user.target" ];
    after = [ "network.target" "prime-agent-studio.service" ];
    wants = [ "prime-agent-studio.service" ];
    preStart = ''
      ${python}/bin/python3 ${credentials} --studio-password-file ${lib.escapeShellArg cfg.studioPasswordFile} ensure-studio
    '';
    serviceConfig = {
      Type = "simple";
      User = cfg.user;
      WorkingDirectory = "/home/" + cfg.user;
      ExecStart = "${pkgs.nodejs}/bin/node ${proxyScript}";
      Restart = "always";
      RestartSec = "5s";
      Environment = [
        ("STUDIO_TARGET_PORT=" + (toString cfg.studioPort))
        ("STUDIO_PROXY_PORT=" + (toString cfg.studioProxyPort))
        ("STUDIO_PASSWORD_FILE=" + cfg.studioPasswordFile)
      ];
    };
  };
}
