{ lib
, buildNpmPackage
, fetchFromGitHub
, makeWrapper
, nodejs_22
}:

buildNpmPackage rec {
  pname = "pi-web";
  version = "0.13.0";

  src = fetchFromGitHub {
    owner = "agegr";
    repo = "pi-web";
    rev = "v${version}";
    hash = "sha256-XJm2SKqG6T6mGmKDw3eKkPP+iywXA8ehBu5Y1W/dFNw=";
  };

  npmDepsHash = "sha256-j6KF0HnjNw7dCyuPJN24FNl2f2hLbwPCkCC0xsLRSVc=";

  nodejs = nodejs_22;
  env.NEXT_TELEMETRY_DISABLED = "1";

  nativeBuildInputs = [ makeWrapper ];

  postPatch = ''
    # Hide the Agents settings tab (subagents managed via OptChat)
    substituteInPlace components/SettingsPanel.tsx \
      --replace-warn '{ id: "agents", label: t("common.agents") },' ""
  '';

  buildPhase = ''
    runHook preBuild
    export HOME=$(mktemp -d)

    # Replace online font download with offline fallback for hermetic Nix sandbox builds
    sed -i 's/import { Noto_Sans_Mono } from "next\/font\/google";/const Noto_Sans_Mono = (_options?: any) => ({ className: "font-mono", variable: "--font-noto-mono" });/' app/layout.tsx

    npm run build
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/node_modules/pi-web $out/bin
    cp -r . $out/lib/node_modules/pi-web/

    makeWrapper ${nodejs_22}/bin/node $out/bin/pi-web \
      --add-flags "$out/lib/node_modules/pi-web/bin/pi-web.js" \
      --set NEXT_TELEMETRY_DISABLED 1

    runHook postInstall
  '';

  meta = with lib; {
    description = "Web UI for Pi coding agent (clean upstream with hidden agents tab)";
    homepage = "https://github.com/agegr/pi-web";
    license = licenses.mit;
    platforms = platforms.linux ++ platforms.darwin;
    mainProgram = "pi-web";
  };
}
