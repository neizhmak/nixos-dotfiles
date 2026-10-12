{ lib, pkgs }:
let
  specKit = import ./spec-kit-package.nix { inherit lib pkgs; };
  resources = import ./resources.nix { inherit lib pkgs specKit; };
  python = pkgs.python313.withPackages (p: [ p.pyyaml ]);
in pkgs.runCommand "spec-kit-canonical-prime-check" {
  nativeBuildInputs = [ python pkgs.bash ];
} ''
  export HOME="$TMPDIR/home"
  mkdir -p "$HOME"
  python3 ${./test-integration.py} ${specKit}/bin/specify ${resources} ${./install-shell-prefix.py}
  touch "$out"
''
