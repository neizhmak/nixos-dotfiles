{ lib
, stdenv
, fetchFromGitHub
, makeWrapper
, nodejs_22
}:

stdenv.mkDerivation rec {
  pname = "gemini-app2api";
  version = "1.19.1";

  src = fetchFromGitHub {
    owner = "ShawTim";
    repo = "gemini-app2api";
    rev = "v${version}";
    hash = "sha256-MaWc6Cyi5TjxB3R1qWhQ49j8/SlCACKF5VEkQc09phI=";
  };

  postPatch = ''
    substituteInPlace src/openai-contract.mjs \
      --replace-warn '!/^[A-Za-z0-9_-]{1,256}$/.test(value)' '!/^[A-Za-z0-9_:.#@/+=|-]{1,256}$/.test(value)'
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

    cp ${./gemini-app2api-numbering-hook.mjs} $out/lib/gemini-app2api-numbering-hook.mjs

    makeWrapper ${nodejs_22}/bin/node $out/bin/gemini-gateway \
      --run 'export NO_PROXY="localhost,127.0.0.1,::1,daily-cloudcode-pa.googleapis.com,cloudcode-pa.googleapis.com,generativelanguage.googleapis.com,alkalimakersuite-pa.clients6.google.com,aistudio.google.com,gemini.google.com,robinfrontend-pa.googleapis.com,push.clients6.google.com,waa-pa.clients6.google.com,webchannel-alkalimakersuite-pa.clients6.google.com,alkalimakersuiteapplets.pa.clients6.google.com,clients6.google.com,people-pa.clients6.google.com,feedback-pa.clients6.google.com,geminiweb-pa.clients6.google.com,aicode.googleapis.com,aiplatform.googleapis.com,ai.google.dev,chatgpt.com,api.openai.com,auth.openai.com,platform.openai.com,api.anthropic.com''${NO_PROXY:+,$NO_PROXY}''${no_proxy:+,$no_proxy}"' \
      --run 'export no_proxy="$NO_PROXY"' \
      --add-flags "--import" \
      --add-flags "$out/lib/gemini-app2api-numbering-hook.mjs" \
      --add-flags "$out/lib/gemini-app2api/bin/gemini-gateway"

    runHook postInstall
  '';

  meta = with lib; {
    description = "Zero-dependency native Gemini HTTP/2 gateway & in-process Pi extension (pi-gemini-app)";
    homepage = "https://github.com/ShawTim/gemini-app2api";
    license = licenses.mit;
    platforms = [ "x86_64-linux" ];
    mainProgram = "gemini-gateway";
  };
}
