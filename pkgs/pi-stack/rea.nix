{
  lib,
  stdenv,
  fetchurl,
  makeWrapper,
  autoPatchelfHook,
  nodejs_24,
  binutils,
  file,
  proxyUrl ? null,
}:

stdenv.mkDerivation rec {
  pname = "rea-agents";
  version = "7.2.0";

  src = fetchurl {
    url = "https://registry.npmjs.org/rea-agents/-/rea-agents-${version}.tgz";
    hash = "sha256-HEnqLfIYeh3LgK3UonHMmBKT2cuZGEEo3OiWB5V9k/g=";
  };

  sourceRoot = "package";

  nativeBuildInputs = [
    makeWrapper
    autoPatchelfHook
  ];

  buildInputs = [
    stdenv.cc.cc.lib
  ];

  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall

    mkdir -p $out/lib/node_modules/rea-agents $out/bin $out/share/rea/skills
    cp -a . $out/lib/node_modules/rea-agents/

    # Remove foreign platform/libc native binaries so autoPatchelfHook only patches matching Linux x86_64 ELF addons
    rm -rf \
      $out/lib/node_modules/rea-agents/native/windows \
      $out/lib/node_modules/rea-agents/node_modules/@lydell/node-pty-darwin-* \
      $out/lib/node_modules/rea-agents/node_modules/@lydell/node-pty-win32-* \
      $out/lib/node_modules/rea-agents/node_modules/@lydell/node-pty-linux-arm64 \
      $out/lib/node_modules/rea-agents/node_modules/@napi-rs/lzma-darwin-* \
      $out/lib/node_modules/rea-agents/node_modules/@napi-rs/lzma-win32-* \
      $out/lib/node_modules/rea-agents/node_modules/@napi-rs/lzma-linux-*-musl \
      $out/lib/node_modules/rea-agents/node_modules/@napi-rs/lzma-linux-arm64-*

    if [ -d "$out/lib/node_modules/rea-agents/skills/reverse-engineer-anything" ]; then
      cp -a "$out/lib/node_modules/rea-agents/skills/reverse-engineer-anything" \
        "$out/share/rea/skills/reverse-engineer-anything"
    fi

    for binName in rea rea-agents; do
      makeWrapper ${nodejs_24}/bin/node "$out/bin/$binName" \
        --prefix PATH : ${lib.makeBinPath [ nodejs_24 binutils file ]} \
        ${lib.optionalString (proxyUrl != null) ''
        --run 'export HTTPS_PROXY="''${https_proxy:-''${HTTPS_PROXY:-${proxyUrl}}}"' \
        --run 'export HTTP_PROXY="''${http_proxy:-''${HTTP_PROXY:-$HTTPS_PROXY}}"' \
        --run 'export NO_PROXY="localhost,127.0.0.1,::1''${NO_PROXY:+,$NO_PROXY}''${no_proxy:+,$no_proxy}"' \
        --run 'export https_proxy="$HTTPS_PROXY" http_proxy="$HTTP_PROXY" no_proxy="$NO_PROXY"' \
        ''}--add-flags "$out/lib/node_modules/rea-agents/scripts/rea.mjs"
    done

    runHook postInstall
  '';

  meta = with lib; {
    description = "REA (Reverse Engineer Anything): CLI, stdio/HTTP MCP server and agent skill";
    homepage = "https://github.com/morluto/rea";
    license = licenses.mit;
    mainProgram = "rea";
    platforms = [ "x86_64-linux" ];
  };
}
