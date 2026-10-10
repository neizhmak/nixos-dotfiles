{
  description = "Portable NixOS-WSL services: pure Nix autonomous updates";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
    nixos-wsl = {
      url = "github:nix-community/NixOS-WSL";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    prime-agent-latest-json = {
      url = "https://github.com/PrimeIntellect-ai/prime-agent/releases/latest/download/latest.json";
      flake = false;
    };
    openscience-bin-x86_64 = {
      url = "tarball+https://github.com/synthetic-sciences/openscience/releases/latest/download/openscience-linux-x64.tar.gz";
      flake = false;
    };
    openscience-bin-aarch64 = {
      url = "tarball+https://github.com/synthetic-sciences/openscience/releases/latest/download/openscience-linux-arm64.tar.gz";
      flake = false;
    };
    prime-agent-studio = {
      url = "github:zerr0o/prime-agent-studio";
      flake = false;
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
        };
    in {
      nixosConfigurations.nixos = mkHost "x86_64-linux";
      nixosConfigurations.nixos-arm64 = mkHost "aarch64-linux";
      checks.x86_64-linux = mkChecks "x86_64-linux";
      checks.aarch64-linux = mkChecks "aarch64-linux";
    };
}
