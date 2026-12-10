{ lib
, stdenv
, fetchFromGitHub
, makeWrapper
, nodejs_22
}:

stdenv.mkDerivation rec {
  pname = "gemini-app2api";
  version = "1.8.0";

  src = fetchFromGitHub {
    owner = "ShawTim";
    repo = "gemini-app2api";
    rev = "v${version}";
    hash = "sha256-7fy0IGfHv3HwuPeyuc381fqdvpoEcex404T+69XoGds=";
  };

  postPatch = ''
    substituteInPlace src/openai-contract.mjs \
      --replace-warn '!/^[A-Za-z0-9_-]{1,256}$/.test(value)' '!/^[A-Za-z0-9_:.#@/+=|-]{1,256}$/.test(value)'

    substituteInPlace src/native-provider.mjs \
      --replace-warn 'attempt < 2 && Date.now() + 250 < deadline' 'attempt < 4 && Date.now() + 500 < deadline' \
      --replace-warn "setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, 200)" "setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, (attempt + 1) * 350)"
  '';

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
      --run 'export HTTPS_PROXY="''${https_proxy:-''${HTTPS_PROXY:-http://127.0.0.1:10809}}"' \
      --run 'export HTTP_PROXY="''${http_proxy:-''${HTTP_PROXY:-$HTTPS_PROXY}}"' \
      --run 'export NO_PROXY="localhost,127.0.0.1,::1''${NO_PROXY:+,$NO_PROXY}''${no_proxy:+,$no_proxy}"' \
      --run 'export https_proxy="$HTTPS_PROXY" http_proxy="$HTTP_PROXY" no_proxy="$NO_PROXY"' \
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
