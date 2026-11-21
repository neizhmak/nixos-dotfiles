{
  description = "Portable NixOS-WSL services: pure Nix autonomous updates";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    nixos-wsl = {
      url = "github:nix-community/NixOS-WSL";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    prime-agent-latest-json = {
      url = "https://github.com/PrimeIntellect-ai/prime-agent/releases/latest/download/latest.json";
      flake = false;
    };
    nixpkgs-stable = {
      url = "github:NixOS/nixpkgs/nixos-26.05";
    };
  };

  outputs = { self, nixpkgs, nixos-wsl, ... }@inputs:
    let
      mkHost = system: nixpkgs.lib.nixosSystem {
        inherit system;
        specialArgs = { inherit inputs; };
        modules = [
          nixos-wsl.nixosModules.default
          ./configuration.nix
        ];
      };
      mkChecks = system:
        let
          pkgs = import nixpkgs { inherit system; };
          python = pkgs.python3.withPackages (p: [ (p.pyyaml.override { libyaml = null; }) ]);
        in {
          helpers = pkgs.runCommand "portable-nixos-helper-tests" { nativeBuildInputs = [ python ]; } ''
            export PYTHONDONTWRITEBYTECODE=1
            python3 -B -m unittest discover -s ${self}/tests -v
            touch "$out"
          '';
          spec-kit = import ./spec-kit/check.nix { inherit pkgs; inherit (pkgs) lib; };
        };
      mkPackages = system:
        let
          pkgs = import nixpkgs { inherit system; };
          geminiApp = pkgs.callPackage ./pkgs/gemini-app2api.nix {};
          piStack = pkgs.callPackage ./pkgs/pi-stack {};
          piStackWrapped = pkgs.callPackage ./pkgs/pi-stack/wrapped.nix {
            inherit piStack geminiApp;
          };
        in {
          pi-stack = piStack;
          pi-stack-wrapped = piStackWrapped;
          gemini-app2api = geminiApp;
          default = piStack;
        };
    in {
      nixosConfigurations.nixos = mkHost "x86_64-linux";
      nixosConfigurations.nixos-arm64 = mkHost "aarch64-linux";
      checks.x86_64-linux = mkChecks "x86_64-linux";
      checks.aarch64-linux = mkChecks "aarch64-linux";
      packages.x86_64-linux = mkPackages "x86_64-linux";
      packages.aarch64-linux = mkPackages "aarch64-linux";
      nixosModules = {
        pi-stack = import ./pkgs/pi-stack/module.nix;
        default = self.nixosModules.pi-stack;
      };
    };
}
