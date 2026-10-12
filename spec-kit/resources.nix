{ lib, pkgs, specKit ? import ./spec-kit-package.nix { inherit lib pkgs; } }:
pkgs.runCommand "prime-agent-spec-kit-short-init" {} ''
  mkdir -p "$out"
  substitute ${./shell-init.sh} "$out/shell-init.sh" \
    --replace-fail '@specify@' '${specKit}/bin/specify'
''
