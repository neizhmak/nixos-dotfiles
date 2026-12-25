{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  unzip,
}:

stdenv.mkDerivation rec {
  pname = "cpa-plugin-freetier";
  version = "0.1.86";

  src = fetchurl {
    url = "https://github.com/cxy2730/CLIProxyAPI-freetier2api-plugin/releases/download/v${version}/freetier_${version}_linux_amd64.zip";
    hash = "sha256-kiijyH82+xSz96fdevs/VC5IlAhRoU9TiRREM5KPs3U=";
  };

  nativeBuildInputs = [
    autoPatchelfHook
    unzip
  ];

  buildInputs = [
    stdenv.cc.cc.lib
  ];

  dontUnpack = true;
  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/lib/cpa-plugins"
    tmpDir=$(mktemp -d)
    unzip -q "$src" -d "$tmpDir"
    soSrc=$(find "$tmpDir" -maxdepth 2 -name '*.so' | head -n 1)
    cp "$soSrc" "$out/lib/cpa-plugins/freetier-v${version}.so"
    chmod 0755 "$out/lib/cpa-plugins/freetier-v${version}.so"
    rm -rf "$tmpDir"
    runHook postInstall
  '';

  meta = with lib; {
    description = "CLIProxyAPI native plugin for FreeTier AI coding assistants";
    homepage = "https://github.com/cxy2730/CLIProxyAPI-freetier2api-plugin";
    license = licenses.mit;
    platforms = [ "x86_64-linux" ];
  };
}
