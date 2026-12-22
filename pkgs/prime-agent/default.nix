{
  lib,
  stdenv,
  fetchurl,
  buildNpmPackage,
  autoPatchelfHook,
  gnutar,
  patchelf,
  glibc,
  cjson,
}:

let
  cliproxySyncLib = stdenv.mkDerivation {
    pname = "prime-agent-cliproxyapi-sync";
    version = "1.0.0";
    src = ./cliproxyapi-sync;

    nativeBuildInputs = [ patchelf ];
    buildInputs = [ cjson ];

    buildPhase = ''
      $CC -shared -fPIC -O2 -Wall -Wextra -Werror cliproxy_sync.c -o libcliproxyapi_sync.so -lcjson -ldl
    '';

    installPhase = ''
      mkdir -p "$out/lib"
      cp libcliproxyapi_sync.so "$out/lib/"
    '';
  };

  cliproxyLock = builtins.fromJSON (builtins.readFile ./npm/package-lock.json);

  cliproxyPeerTree = buildNpmPackage {
    pname = "pi-cliproxyapi-peer-tree";
    version = cliproxyLock.version;
    src = ./npm;
    npmDepsHash = "sha256-UJP3sUv/mzG6gfUzIWFvim+r07DOGx8YJqm60ELKxO4=";
    npmDepsFetcherVersion = 2;
    dontNpmBuild = true;

    installPhase = ''
      runHook preInstall
      mkdir -p "$out/lib/node_modules"
      cp -a node_modules/. "$out/lib/node_modules/"
      runHook postInstall
    '';

    meta.platforms = [ "x86_64-linux" ];
  };
in
stdenv.mkDerivation rec {
  pname = "prime-agent";
  version = "0.10.10";

  src = fetchurl {
    url = "https://github.com/PrimeIntellect-ai/prime-agent/releases/download/v${version}/prime-agent-${version}-linux-x64.tar.gz";
    hash = "sha256-6SlsqItKRS0lV7QxIdnvE4VOqHnPZMtL0qkq3HPCqOI=";
  };

  nativeBuildInputs = [
    autoPatchelfHook
    gnutar
    patchelf
  ];

  buildInputs = [
    glibc
    stdenv.cc.cc.lib
    cjson
    cliproxySyncLib
  ];

  dontUnpack = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/share/prime-agent" "$out/bin"
    tar -xzf "$src" -C "$out/share/prime-agent"
    ln -s "$out/share/prime-agent/prime-agent" "$out/bin/prime-agent"
    runHook postInstall
  '';

  postFixup = ''
    patchelf --add-rpath "${cliproxySyncLib}/lib:${cjson}/lib" "$out/share/prime-agent/prime-agent"
    patchelf --add-needed libcliproxyapi_sync.so "$out/share/prime-agent/prime-agent"
  '';

  passthru = {
    inherit cliproxySyncLib cliproxyPeerTree;
  };

  meta = with lib; {
    description = "Prime Agent CLI and daemon with dynamic CLIProxyAPI model sync";
    homepage = "https://github.com/PrimeIntellect-ai/prime-agent";
    license = licenses.mit;
    mainProgram = "prime-agent";
    platforms = [ "x86_64-linux" ];
  };
}
