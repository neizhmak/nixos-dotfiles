{
  lib,
  stdenv,
  fetchurl,
  gnutar,
  patch,
  patchFile ? null,
}:

stdenv.mkDerivation rec {
  pname = "pi-optchat";
  version = "0.16.1";

  src = fetchurl {
    url = "https://registry.npmjs.org/pi-optchat/-/pi-optchat-${version}.tgz";
    hash = "sha256-49yLBXcCBTl1TqOkQ3ItoP6JurM9BJASqr3evin6hoY=";
  };

  nativeBuildInputs = [ gnutar ] ++ lib.optional (patchFile != null) patch;
  dontBuild = true;
  patches = lib.optional (patchFile != null) patchFile;

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/lib/node_modules/pi-optchat"
    cp -r . "$out/lib/node_modules/pi-optchat/"
    runHook postInstall
  '';

  meta = with lib; {
    description = "OptChat extension for Pi coding agent";
    homepage = "https://github.com/jonaslsaa/pi-optchat";
    license = licenses.mit;
    platforms = [ "x86_64-linux" ];
  };
}
