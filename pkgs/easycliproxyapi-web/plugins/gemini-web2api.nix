{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  unzip,
}:

stdenv.mkDerivation rec {
  pname = "cpa-plugin-gemini-web2api";
  version = "1.0.12";

  src = fetchurl {
    url = "https://github.com/jianli9158/cpa-plugin-gemini-web2api/releases/download/v${version}/gemini-web2api_${version}_linux_amd64.zip";
    hash = "sha256-9tINQWdgOm/d9YCYp32hKhyVZzgVosIFcP9Q/90rgDY=";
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
    cp "$soSrc" "$out/lib/cpa-plugins/gemini-web2api-v${version}.so"
    chmod 0755 "$out/lib/cpa-plugins/gemini-web2api-v${version}.so"
    rm -rf "$tmpDir"
    runHook postInstall
  '';

  meta = with lib; {
    description = "CLIProxyAPI native plugin for Gemini Web";
    homepage = "https://github.com/jianli9158/cpa-plugin-gemini-web2api";
    license = licenses.mit;
    platforms = [ "x86_64-linux" ];
  };
}
