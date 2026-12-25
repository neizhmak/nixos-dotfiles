{
  description = "Portable NixOS-WSL services: canonical flake + nix-update automation";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    nixpkgs-stable.url = "github:NixOS/nixpkgs/nixos-26.05";
    nixos-wsl = {
      url = "github:nix-community/NixOS-WSL";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    flake-compat = {
      url = "github:edolstra/flake-compat";
      flake = false;
    };
  };

  outputs = { self, nixpkgs, nixos-wsl, ... }@inputs:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs {
        inherit system;
      };
      pythonTestEnv = pkgs.python3.withPackages (p: [
        p.pyyaml
      ]);

      cliproxyProvider = pkgs.callPackage ./pkgs/pi-cliproxyapi-provider {};
      geminiApp = pkgs.callPackage ./pkgs/gemini-app2api.nix {};
      freehand = pkgs.callPackage ./pkgs/freehand.nix {};
      rea = pkgs.callPackage ./pkgs/pi-stack/rea.nix {};
      exaCli = pkgs.callPackage ./pkgs/pi-stack/exa-cli.nix {};
      imgRead = pkgs.callPackage ./pkgs/pi-stack/img-read.nix {};
      piCodingAgent = pkgs.callPackage ./pkgs/pi-stack/pi-coding-agent {};
      piWeb = pkgs.callPackage ./pkgs/pi-stack/pi-web {};
      piOptchat = pkgs.callPackage ./pkgs/pi-stack/optchat.nix {};
      piStack = pkgs.callPackage ./pkgs/pi-stack {
        pi-coding-agent = piCodingAgent;
        optchat = piOptchat;
        web = piWeb;
      };
      piStackWrapped = pkgs.callPackage ./pkgs/pi-stack/wrapped.nix {
        inherit piStack cliproxyProvider;
      };
      agentBrowserSkill = pkgs.runCommand "agent-browser-skill" {} ''
        mkdir -p "$out"
        HOME="$(mktemp -d)" "${pkgs.agent-browser}/bin/agent-browser" --help > help.txt
        ${pkgs.python3}/bin/python3 - << 'PYEOF' > "$out/SKILL.md"
import json
from pathlib import Path
lines = Path("help.txt").read_text(encoding="utf-8").splitlines()
desc_lines = []
body_start = 0
for i, line in enumerate(lines):
    s = line.strip()
    if s:
        desc_lines.append(s)
    if s.startswith("Usage:"):
        if s == "Usage:" and i + 1 < len(lines) and lines[i + 1].strip():
            desc_lines.append(lines[i + 1].strip())
            body_start = i + 2
        else:
            body_start = i + 1
        break
desc = " ".join(desc_lines) if desc_lines else "agent-browser CLI"
body = "\n".join(lines[body_start:]).strip()
print("---")
print("name: agent-browser")
print(f"description: {json.dumps(desc, ensure_ascii=False)}")
print("allowed-tools: Bash(agent-browser:*)")
print("hidden: true")
print("---")
print()
print(body)
PYEOF
      '';
      ancuBuild = pkgs.callPackage ./pkgs/pi-stack/ancu-build.nix {
        inherit rea exaCli imgRead agentBrowserSkill;
        pi-coding-agent = piCodingAgent;
        extraExtensions = [ "${cliproxyProvider}/lib/node_modules/@router-for-me/pi-cliproxyapi-provider" ];
        defaultModel = "cliproxyapi/gemini-helium-pool:high";
        optchatBranchMemory = piStack.optchatBranchMemory;
      };
      cliproxyapiCore = pkgs.callPackage ./pkgs/easycliproxyapi-web/core.nix {};
      cpaPluginAistudio2api = pkgs.callPackage ./pkgs/easycliproxyapi-web/plugins/aistudio2api.nix {};
      cpaPluginFreetier = pkgs.callPackage ./pkgs/easycliproxyapi-web/plugins/freetier.nix {};
      cpaPluginGeminiWeb2api = pkgs.callPackage ./pkgs/easycliproxyapi-web/plugins/gemini-web2api.nix {};
      easycliproxyapiWeb = pkgs.callPackage ./pkgs/easycliproxyapi-web {
        core = cliproxyapiCore;
        plugins = [
          cpaPluginAistudio2api
          cpaPluginFreetier
          cpaPluginGeminiWeb2api
        ];
      };
      isWsl = ((import ./host.nix {}).portable.platform or "wsl") == "wsl";
    in {
      nixosConfigurations.nixos = nixpkgs.lib.nixosSystem {
        inherit system;
        specialArgs = { inherit inputs; };
        modules =
          nixpkgs.lib.optionals isWsl [
            nixos-wsl.nixosModules.default
            ./modules/wsl
          ]
          ++ [ ./configuration.nix ];
      };

      checks.${system} = {
        helpers = pkgs.runCommand "portable-nixos-helper-tests" {
          nativeBuildInputs = [ pythonTestEnv pkgs.nodejs_24 ];
        } ''
          export PYTHONDONTWRITEBYTECODE=1
          python3 -B -m unittest discover -s ${self}/tests -v
          touch "$out"
        '';
      };

      packages.${system} = {
        pi-cliproxyapi-provider = cliproxyProvider;
        gemini-app2api = geminiApp;
        freehand = freehand;
        rea = rea;
        exa-cli = exaCli;
        img-read = imgRead;
        ancu-build = ancuBuild;
        pi-coding-agent = piCodingAgent;
        pi-web = piWeb;
        pi-optchat = piOptchat;
        pi-stack = piStack;
        pi-stack-wrapped = piStackWrapped;
        cliproxyapi-core = cliproxyapiCore;
        cpa-plugin-aistudio2api = cpaPluginAistudio2api;
        cpa-plugin-freetier = cpaPluginFreetier;
        cpa-plugin-gemini-web2api = cpaPluginGeminiWeb2api;
        easycliproxyapi-web = easycliproxyapiWeb;
        default = easycliproxyapiWeb;
      };

      nixosModules = {
        pi-stack = import ./pkgs/pi-stack/module.nix;
      };
    };
}
