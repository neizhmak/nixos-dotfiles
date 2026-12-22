{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  unzip,
}:

stdenv.mkDerivation rec {
  pname = "cpa-plugin-aistudio2api";
  version = "1.3.0";

  src = fetchurl {
    url = "https://github.com/jianli9158/cpa-plugin-aistudio2api/releases/download/v${version}/aistudio2api_${version}_linux_amd64.zip";
    hash = "sha256-V065JBVsKrkXpl5bps/p27Jufb1WgTDInm4zDty5YHM=";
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
    cp "$soSrc" "$out/lib/cpa-plugins/aistudio2api-v${version}.so"
    chmod 0755 "$out/lib/cpa-plugins/aistudio2api-v${version}.so"
    rm -rf "$tmpDir"
    runHook postInstall
  '';

  meta = with lib; {
    description = "CLIProxyAPI native plugin for Google AI Studio";
    homepage = "https://github.com/jianli9158/cpa-plugin-aistudio2api";
    license = licenses.mit;
    platforms = [ "x86_64-linux" ];
  };
}
