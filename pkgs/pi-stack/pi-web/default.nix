{
  lib,
  stdenv,
  buildNpmPackage,
  fetchurl,
  makeWrapper,
  autoPatchelfHook,
  libxcb,
  nodejs_24,
}:

buildNpmPackage rec {
  pname = "pi-web";
  version = "0.25.0";

  src = fetchurl {
    url = "https://registry.npmjs.org/@agegr/pi-web/-/pi-web-${version}.tgz";
    hash = "sha256-ANd4nej5ok5wWDTQoHqTzKM1k0xlGljJZm7eCHlrsiQ=";
  };

  npmDepsHash = "sha256-sLm+kZHBlY7ER0ZJo847jgx69kRz9ickULvcgE87l8k=";

  nodejs = nodejs_24;
  env.NEXT_TELEMETRY_DISABLED = "1";

  nativeBuildInputs = [
    makeWrapper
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

    mkdir -p $out/lib/node_modules/pi-web $out/bin
    cp -r . $out/lib/node_modules/pi-web/

    # Remove foreign platform prebuilds so autoPatchelfHook only patches matching Linux x86_64 ELF addons
    rm -rf \
      $out/lib/node_modules/pi-web/node_modules/node-pty/prebuilds/darwin-* \
      $out/lib/node_modules/pi-web/node_modules/node-pty/prebuilds/win32-* \
      $out/lib/node_modules/pi-web/node_modules/node-pty/prebuilds/linux-arm64 \
      $out/lib/node_modules/pi-web/node_modules/@earendil-works/pi-tui/native/linux/prebuilds/linux-arm64 \
      $out/lib/node_modules/pi-web/node_modules/@earendil-works/pi-tui/native/darwin \
      $out/lib/node_modules/pi-web/node_modules/@earendil-works/pi-tui/native/win32
    find $out/lib/node_modules/pi-web/node_modules -maxdepth 3 -iname '*musl*' -exec rm -rf {} +

    makeWrapper ${nodejs_24}/bin/node $out/bin/pi-web \
      --add-flags "$out/lib/node_modules/pi-web/bin/pi-web.js" \
      --set NEXT_TELEMETRY_DISABLED 1

    runHook postInstall
  '';

  meta = with lib; {
    description = "Web UI for Pi coding agent (pure upstream, native fork/edit/side-chat/subagents)";
    homepage = "https://github.com/agegr/pi-web";
    license = licenses.mit;
    mainProgram = "pi-web";
    platforms = [ "x86_64-linux" ];
  };
}
