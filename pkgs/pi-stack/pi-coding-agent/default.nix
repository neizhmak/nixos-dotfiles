{
  lib,
  stdenv,
  buildNpmPackage,
  fetchurl,
  makeBinaryWrapper,
  autoPatchelfHook,
  nodejs_24,
  libxcb,
  ripgrep,
  fd,
}:

buildNpmPackage rec {
  pname = "pi-coding-agent";
  version = "1.11.0";

  src = fetchurl {
    url = "https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-${version}.tgz";
    hash = "sha256-qNamhK9MZ0Ta/BKnKljoWqGIU09U3uTbA6J346niY44=";
  };

  npmDepsHash = "sha256-Wb0jWCkl+zmxUgVQykCq9wUUeiZamLCHnyaNsKpBQvw=";

  nodejs = nodejs_24;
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

    makeWrapper ${nodejs_24}/bin/node "$out/bin/pi" \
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
