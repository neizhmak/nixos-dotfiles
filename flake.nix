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

      primeAgent = pkgs.callPackage ./pkgs/prime-agent {};
      cliproxyProvider = pkgs.callPackage ./pkgs/pi-cliproxyapi-provider {
        peerTree = primeAgent.cliproxyPeerTree;
      };
      geminiApp = pkgs.callPackage ./pkgs/gemini-app2api.nix {};
      freehand = pkgs.callPackage ./pkgs/freehand.nix {};
      rea = pkgs.callPackage ./pkgs/rea.nix {};
      exaCli = pkgs.callPackage ./pkgs/exa-cli.nix {};
      imgRead = pkgs.callPackage ./pkgs/img-read.nix {};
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
    in {
      nixosConfigurations.nixos = nixpkgs.lib.nixosSystem {
        inherit system;
        specialArgs = { inherit inputs; };
        modules = [
          nixos-wsl.nixosModules.default
          ./configuration.nix
        ];
      };

      checks.${system} = {
        helpers = pkgs.runCommand "portable-nixos-helper-tests" {
          nativeBuildInputs = [ pythonTestEnv pkgs.nodejs_24 ];
        } ''
          export PYTHONDONTWRITEBYTECODE=1
          python3 -B -m unittest discover -s ${self}/tests -v
          touch "$out"
        '';
        spec-kit = import ./spec-kit/check.nix {
          inherit pkgs;
          inherit (pkgs) lib;
        };
      };

      packages.${system} = {
        prime-agent = primeAgent;
        pi-cliproxyapi-provider = cliproxyProvider;
        gemini-app2api = geminiApp;
        freehand = freehand;
        rea = rea;
        exa-cli = exaCli;
        img-read = imgRead;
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
