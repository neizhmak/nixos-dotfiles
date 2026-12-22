{
  lib,
  stdenvNoCC,
  fetchurl,
  gnutar,
  peerTree ? null,
}:

stdenvNoCC.mkDerivation rec {
  pname = "pi-cliproxyapi-provider";
  version = "1.5.3";

  src = fetchurl {
    url = "https://registry.npmjs.org/@router-for-me/pi-cliproxyapi-provider/-/pi-cliproxyapi-provider-${version}.tgz";
    hash = "sha256-vHP7Fp4PLWRC9FcByw4VYgWO27u6osjMOHyGYHcKjpw=";
  };

  nativeBuildInputs = [ gnutar ];
  dontUnpack = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall

    destRoot="$out/lib/node_modules"
    mkdir -p "$destRoot/@router-for-me/pi-cliproxyapi-provider"

    ${lib.optionalString (peerTree != null) ''
      srcRoot="${peerTree}/lib/node_modules"
      for entry in "$srcRoot"/* "$srcRoot"/.[!.]*; do
        [ -e "$entry" ] || continue
        name="$(basename "$entry")"
        if [ "$name" = "@router-for-me" ]; then
          for scoped in "$entry"/*; do
            [ -e "$scoped" ] || continue
            packageName="$(basename "$scoped")"
            if [ "$packageName" != "pi-cliproxyapi-provider" ]; then
              ln -s "$scoped" "$destRoot/@router-for-me/$packageName"
            fi
          done
        else
          ln -s "$entry" "$destRoot/$name"
        fi
      done
    ''}

    tar -xzf "$src" --strip-components=1 -C "$destRoot/@router-for-me/pi-cliproxyapi-provider"

    runHook postInstall
  '';

  meta = with lib; {
    description = "Pi provider extension that auto-registers CLIProxyAPI models, plus TUI elapsed/TPS status";
    homepage = "https://github.com/router-for-me/pi-cliproxyapi-provider";
    license = licenses.mit;
    platforms = [ "x86_64-linux" ];
  };
}
