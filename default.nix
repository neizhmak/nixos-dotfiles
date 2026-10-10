let
  sources = import ./sources.nix;
in import (sources.nixpkgs + "/nixos") { configuration = ./configuration.nix; }
