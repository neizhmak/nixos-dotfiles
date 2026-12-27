{
  lib,
  stdenv,
  buildNpmPackage,
  fetchurl,
  makeBinaryWrapper,
  autoPatchelfHook,
  nodejs,
  libxcb,
  ripgrep,
  fd,
}:

buildNpmPackage rec {
  pname = "pi-coding-agent";
  version = "1.12.0";

  src = fetchurl {
    url = "https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-${version}.tgz";
    hash = "sha256-pfwf44XAhgeA2siK5c2UKCsJnsXafuOXsRWC3lcTvxI=";
  };

  npmDepsHash = "sha256-6B3PRa+4Us1DjJb3B+jSlwtBKkxPvy8SdoD3BqVcbuY=";

  inherit nodejs;
  nativeBuildInputs = [
    makeBinaryWrapper
    autoPatchelfHook
  ];
  buildInputs = [
    stdenv.cc.cc.lib
    libxcb
  ];
  npmRebuildFlags = [ "--ignore-scripts" ];
  dontNpmBuild = true;

  postPatch = ''
    cp ${./package-lock.json} package-lock.json
  '';

  installPhase = ''
    runHook preInstall

    pkgDir="$out/lib/node_modules/@earendil-works/pi-coding-agent"
    mkdir -p "$pkgDir" "$out/bin"
    cp -r . "$pkgDir/"

    rm -rf \
      "$pkgDir/node_modules/@earendil-works/pi-tui/native/darwin" \
      "$pkgDir/node_modules/@earendil-works/pi-tui/native/win32" \
      "$pkgDir/node_modules/@earendil-works/pi-tui/native/linux/prebuilds/linux-arm64"

    makeWrapper ${nodejs}/bin/node "$out/bin/pi" \
      --add-flags "$pkgDir/dist/bundle/cli.js" \
      --prefix PATH : ${lib.makeBinPath [ ripgrep fd ]} \
      --set-default PI_SKIP_VERSION_CHECK 1 \
      --set-default PI_TELEMETRY 0

    runHook postInstall
  '';

  meta = with lib; {
    description = "Coding agent CLI with read, bash, edit, write tools and session management";
    homepage = "https://github.com/earendil-works/pi";
    license = licenses.mit;
    mainProgram = "pi";
    platforms = [ "x86_64-linux" ];
  };
}
