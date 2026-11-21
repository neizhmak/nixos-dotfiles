{ lib
, stdenv
, fetchFromGitHub
, makeWrapper
, nodejs_22
}:

stdenv.mkDerivation rec {
  pname = "gemini-app2api";
  version = "1.6.3";

  src = fetchFromGitHub {
    owner = "ShawTim";
    repo = "gemini-app2api";
    rev = "v${version}";
    hash = "sha256-sAxG+sScbgsWbh1Kxysuldo0d8T1uJ81/p+2g95Ltvk=";
  };

  nativeBuildInputs = [ makeWrapper ];
  buildInputs = [ nodejs_22 ];

  buildPhase = ''
    runHook preBuild
    # Build the in-process Pi extension (pi-gemini-app)
    ${nodejs_22}/bin/node scripts/build-pi-package.mjs --clean --out=.pi-package-build/package
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    # 1. Install pi-gemini-app extension
    mkdir -p $out/lib/node_modules/pi-gemini-app
    cp -r .pi-package-build/package/* $out/lib/node_modules/pi-gemini-app/

    # 2. Install standalone gateway server & CLI
    mkdir -p $out/lib/gemini-app2api $out/bin
    cp -r bin src native-wire .env.example package.json $out/lib/gemini-app2api/

    makeWrapper ${nodejs_22}/bin/node $out/bin/gemini-gateway \
      --add-flags "$out/lib/gemini-app2api/bin/gemini-gateway"

    runHook postInstall
  '';

  meta = with lib; {
    description = "Zero-dependency native Gemini HTTP/2 gateway & in-process Pi extension (pi-gemini-app)";
    homepage = "https://github.com/ShawTim/gemini-app2api";
    license = licenses.mit;
    platforms = platforms.all;
    mainProgram = "gemini-gateway";
  };
}
