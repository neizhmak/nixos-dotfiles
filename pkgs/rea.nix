{ lib
, stdenv
, fetchurl
, makeWrapper
, autoPatchelfHook
, nodejs_24
, binutils
, file
, inputs ? null
}:

let
  useFlakeInput = inputs != null && inputs ? rea-latest-json;
  data = if useFlakeInput
    then builtins.fromJSON (builtins.readFile inputs.rea-latest-json)
    else {
      version = "7.1.0";
      dist = {
        tarball = "https://registry.npmjs.org/rea-agents/-/rea-agents-7.1.0.tgz";
        integrity = "sha256-pd8XwAf9aoUHKjaMm5RPV2mRhZCc3u5pDQuidMvr9Dk=";
      };
    };
in
stdenv.mkDerivation rec {
  pname = "rea-agents";
  version = data.version;

  src = fetchurl {
    url = data.dist.tarball;
    hash = data.dist.integrity;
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

    # Remove foreign platform/libc native binaries so autoPatchelfHook only patches matching ELF addons
    rm -rf \
      $out/lib/node_modules/rea-agents/native/windows \
      $out/lib/node_modules/rea-agents/node_modules/@lydell/node-pty-darwin-* \
      $out/lib/node_modules/rea-agents/node_modules/@lydell/node-pty-win32-* \
      $out/lib/node_modules/rea-agents/node_modules/@napi-rs/lzma-darwin-* \
      $out/lib/node_modules/rea-agents/node_modules/@napi-rs/lzma-win32-* \
      $out/lib/node_modules/rea-agents/node_modules/@napi-rs/lzma-linux-*-musl
    ${lib.optionalString stdenv.hostPlatform.isx86_64 ''
      rm -rf \
        $out/lib/node_modules/rea-agents/node_modules/@lydell/node-pty-linux-arm64 \
        $out/lib/node_modules/rea-agents/node_modules/@napi-rs/lzma-linux-arm64-*
    ''}
    ${lib.optionalString stdenv.hostPlatform.isAarch64 ''
      rm -rf \
        $out/lib/node_modules/rea-agents/node_modules/@lydell/node-pty-linux-x64 \
        $out/lib/node_modules/rea-agents/node_modules/@napi-rs/lzma-linux-x64-* \
        $out/lib/node_modules/rea-agents/node_modules/@napi-rs/lzma/node_modules/@napi-rs/lzma-linux-x64-*
    ''}

    if [ -d "$out/lib/node_modules/rea-agents/skills/reverse-engineer-anything" ]; then
      cp -a "$out/lib/node_modules/rea-agents/skills/reverse-engineer-anything" \
        "$out/share/rea/skills/reverse-engineer-anything"
    fi

    for binName in rea rea-agents; do
      makeWrapper ${nodejs_24}/bin/node "$out/bin/$binName" \
        --prefix PATH : ${lib.makeBinPath [ nodejs_24 binutils file ]} \
        --run 'export HTTPS_PROXY="''${https_proxy:-''${HTTPS_PROXY:-http://127.0.0.1:10809}}"' \
        --run 'export HTTP_PROXY="''${http_proxy:-''${HTTP_PROXY:-$HTTPS_PROXY}}"' \
        --run 'export NO_PROXY="localhost,127.0.0.1,::1''${NO_PROXY:+,$NO_PROXY}''${no_proxy:+,$no_proxy}"' \
        --run 'export https_proxy="$HTTPS_PROXY" http_proxy="$HTTP_PROXY" no_proxy="$NO_PROXY"' \
        --add-flags "$out/lib/node_modules/rea-agents/scripts/rea.mjs"
    done

    runHook postInstall
  '';

  meta = with lib; {
    description = "REA (Reverse Engineer Anything): CLI, stdio/HTTP MCP server and agent skill";
    homepage = "https://github.com/morluto/rea";
    license = licenses.mit;
    mainProgram = "rea";
    platforms = [ "x86_64-linux" "aarch64-linux" ];
  };
}
