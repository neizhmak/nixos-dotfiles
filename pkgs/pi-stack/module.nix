{ config, lib, pkgs, inputs ? null, ... }:

let
  inherit (lib) mkOption types mkIf;
  cfg = config.services.pi-stack;

  cliproxyProviderData =
    if builtins.pathExists ../../cliproxyapi-provider.json
    then builtins.fromJSON (builtins.readFile ../../cliproxyapi-provider.json)
    else null;

  cliproxyProvider =
    if cliproxyProviderData != null
    then pkgs.stdenvNoCC.mkDerivation {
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
        destRoot="$out/lib/node_modules/@router-for-me/pi-cliproxyapi-provider"
        mkdir -p "$destRoot"
        tar -xzf "$src" --strip-components=1 -C "$destRoot"
      '';
      meta.platforms = lib.platforms.linux;
    }
    else null;

  geminiApp = pkgs.callPackage ../gemini-app2api.nix {};

  defaultBasePackage = pkgs.callPackage ./. { inherit inputs; };
  # Local DeepSeek 4.1 Flash balancer port (see portable.deepseekBalancer)
  deepseekBalancerPort =
    if config.portable ? deepseekBalancer then config.portable.deepseekBalancer.port else 18990;
  defaultWrappedPackage = pkgs.callPackage ./wrapped.nix {
    piStack = cfg.package;
    inherit cliproxyProvider geminiApp;
    balancerPort = deepseekBalancerPort;
    appendBriefExtension =
      if builtins.pathExists ../../prime-agent-extensions/append-brief.ts
      then ../../prime-agent-extensions/append-brief.ts
      else null;
    xonshToolExtension =
      if builtins.pathExists ../../prime-agent-extensions/xonsh-tool.ts
      then ../../prime-agent-extensions/xonsh-tool.ts
      else null;
    bridgeToolsExtension =
      if builtins.pathExists ../../prime-agent-extensions/bridge-tools.ts
      then ../../prime-agent-extensions/bridge-tools.ts
      else null;
    autoContinueExtension =
      if builtins.pathExists ../../prime-agent-extensions/auto-continue.ts
      then ../../prime-agent-extensions/auto-continue.ts
      else null;
    cliproxyTemplate =
      if builtins.pathExists ../../cliproxyapi-template.json
      then ../../cliproxyapi-template.json
      else null;
    modelsSeed =
      if builtins.pathExists ../../prime-agent-models.json
      then ../../prime-agent-models.json
      else null;
  };
in {
  options.services.pi-stack = {
    enable = mkOption {
      type = types.bool;
      default = if config.portable ? piWeb then config.portable.piWeb.enable else true;
      description = "Enable Pi Stack Service (Pi + OptChat + Bridge + Web UI)";
    };

    package = mkOption {
      type = types.package;
      default = defaultBasePackage;
      description = "The base pi-stack package.";
    };

    wrappedPackage = mkOption {
      type = types.package;
      default = defaultWrappedPackage;
      description = "The wrapped pi-stack package with provider and extensions overlay.";
    };

    user = mkOption {
      type = types.str;
      default = if config.portable ? user then config.portable.user else "nixos";
      description = "User account under which pi-stack runs.";
    };

    group = mkOption {
      type = types.str;
      default = "users";
      description = "Group under which pi-stack runs.";
    };

    port = mkOption {
      type = types.port;
      default = if config.portable ? piWeb then config.portable.piWeb.port else 30141;
      description = "Frontend port for Pi Stack bridge.";
    };

    backendPort = mkOption {
      type = types.port;
      default = 30142;
      description = "Internal backend port for Next.js Pi Web.";
    };

    hostname = mkOption {
      type = types.str;
      default = if config.portable ? piWeb then config.portable.piWeb.hostname else "0.0.0.0";
      description = "Host interface to bind Pi Stack.";
    };

    defaultProfile = mkOption {
      type = types.str;
      default = "default";
      description = "Default OptChat profile to load.";
    };

    openFirewall = mkOption {
      type = types.bool;
      default = false;
      description = "Open frontend port in firewall.";
    };
  };

  # Compatibility option
  options.services.pi-web = {
    enable = mkOption {
      type = types.bool;
      default = false;
      description = "Compatibility alias for services.pi-stack.enable";
    };
  };

  config = mkIf (cfg.enable || config.services.pi-web.enable) {
    environment.systemPackages = [
      cfg.wrappedPackage
      cfg.package
    ];

    networking.firewall.allowedTCPPorts = mkIf cfg.openFirewall [ cfg.port ];

    systemd.services.pi-stack = {
      description = "Pi Stack Service (Pi + OptChat + Bridge + Web UI)";
      restartIfChanged = false;
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" "tailscaled.service" ];
      wants = [ "tailscaled.service" ];
      path = [
        pkgs.nodejs_22
        pkgs.jq
        pkgs.git
        pkgs.ripgrep
        pkgs.fd
        pkgs.coreutils
      ];
      environment = {
        HOME = "/home/${cfg.user}";
        USER = cfg.user;
        PORT = toString cfg.port;
        PI_WEB_BACKEND_PORT = toString cfg.backendPort;
        PI_WEB_HOSTNAME = cfg.hostname;
        PI_CODING_AGENT_DIR = "/home/${cfg.user}/.pi/agent";
        PI_OPTCHAT_DEFAULT_PROFILE = cfg.defaultProfile;
        PI_WEB_NO_OPEN = "1";
        HTTP_PROXY = "http://127.0.0.1:10809";
        HTTPS_PROXY = "http://127.0.0.1:10809";
        NO_PROXY = "localhost,127.0.0.1,::1,100.*,192.168.*";
        SSL_CERT_FILE = "/etc/ssl/certs/ca-bundle.crt";
      };
      serviceConfig = {
        Type = "simple";
        User = cfg.user;
        Group = cfg.group;
        WorkingDirectory = "/home/${cfg.user}";
        Restart = "always";
        RestartSec = 5;
        OOMPolicy = "continue";
        ExecStart = "${cfg.wrappedPackage}/bin/pi-stack";
      };
    };
  };
}
