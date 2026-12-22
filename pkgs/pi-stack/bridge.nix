{ lib
, stdenv
, makeWrapper
, nodejs_24
}:

stdenv.mkDerivation {
  pname = "pi-web-bridge";
  version = "0.1.0";
  src = ./bridge;

  nativeBuildInputs = [ makeWrapper ];

  dontBuild = true;

  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/pi-web-bridge $out/bin
    cp -r package.json src $out/lib/pi-web-bridge/

    makeWrapper ${nodejs_24}/bin/node $out/bin/pi-web-bridge \
      --add-flags "$out/lib/pi-web-bridge/src/server.mjs"

    runHook postInstall
  '';

  meta = with lib; {
    description = "OptChat compatibility bridge for pi-web";
    license = licenses.mit;
    platforms = [ "x86_64-linux" ];
    mainProgram = "pi-web-bridge";
  };
}
