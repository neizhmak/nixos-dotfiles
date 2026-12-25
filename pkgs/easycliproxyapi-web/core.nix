{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  gnutar,
  gzip,
}:

stdenv.mkDerivation rec {
  pname = "cliproxyapi-core";
  version = "8.1.38";

  src = fetchurl {
    url = "https://github.com/router-for-me/CLIProxyAPI/releases/download/v${version}/CLIProxyAPI_${version}_linux_amd64.tar.gz";
    hash = "sha256-7Uc68uKg5vXMNjFtx8SoveY4g2ctRcSqRgU8gAa7mTo=";
  };

  sourceRoot = ".";

  nativeBuildInputs = [
    autoPatchelfHook
    gnutar
    gzip
  ];

  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall

    mkdir -p "$out/bin" "$out/share/cpa-core"
    chmod 0755 cli-proxy-api
    autoPatchelf cli-proxy-api

    cp cli-proxy-api "$out/bin/cli-proxy-api"
    echo -n "${version}" > "$out/share/cpa-core/core-version.txt"

    stageTmp=$(mktemp -d /tmp/cpa-core.XXXXXX)
    cp -a . "$stageTmp/"
    rm -f "$stageTmp/env-vars" 2>/dev/null || true
    tar -czf "$out/share/cpa-core/CLIProxyAPI_${version}_linux_amd64.tar.gz" -C "$stageTmp" .
    rm -rf "$stageTmp"

    runHook postInstall
  '';

  meta = with lib; {
    description = "CLIProxyAPI core binary and distribution archive";
    homepage = "https://github.com/router-for-me/CLIProxyAPI";
    license = licenses.mit;
    mainProgram = "cli-proxy-api";
    platforms = [ "x86_64-linux" ];
  };
}
