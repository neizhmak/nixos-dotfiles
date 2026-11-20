{ lib
, stdenv
, fetchurl
, gnutar
, patch
, patchFile ? ../../patches/pi-optchat.patch
}:

let
  data = builtins.fromJSON (builtins.readFile ../../pi-optchat.json);
in
stdenv.mkDerivation {
  pname = "pi-optchat";
  version = data.version;

  src = fetchurl {
    url = data.tarball;
    hash = data.hash;
  };

  nativeBuildInputs = [ gnutar patch ];
  dontBuild = true;

  patches = lib.optional (patchFile != null) patchFile;

  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/node_modules/pi-optchat
    cp -r . $out/lib/node_modules/pi-optchat/
    runHook postInstall
  '';

  meta = with lib; {
    description = "OptChat extension for Pi coding agent";
    homepage = "https://github.com/jonaslsaa/pi-optchat";
    license = licenses.mit;
    platforms = platforms.linux ++ platforms.darwin;
  };
}
