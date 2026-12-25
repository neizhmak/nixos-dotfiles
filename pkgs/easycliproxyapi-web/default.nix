{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  gnutar,
  gzip,
  callPackage,
  core ? callPackage ./core.nix {},
  plugins ? [
    (callPackage ./plugins/aistudio2api.nix {})
    (callPackage ./plugins/freetier.nix {})
    (callPackage ./plugins/gemini-web2api.nix {})
  ],
}:

stdenv.mkDerivation rec {
  pname = "easycliproxyapi-web";
  version = "0.3.161";

  src = fetchurl {
    url = "https://github.com/router-for-me/EasyCLIProxyAPI/releases/download/v${version}/EasyCLIProxyAPI-web-v${version}-Linux-amd64.tar.gz";
    hash = "sha256-/jy4Vp20Dz0hf3iAo8h/FpR+x8kHgjEIpXSQy+L+mrA=";
  };

  nativeBuildInputs = [
    autoPatchelfHook
    gnutar
    gzip
  ];

  buildInputs = [
    stdenv.cc.cc.lib
  ];

  dontConfigure = true;
  dontBuild = true;
  dontAutoPatchelf = true;

  installPhase = ''
    runHook preInstall

    appDir="$out/share/easycliproxyapi-web"
    pluginDir="$appDir/plugins/linux/amd64"
    mkdir -p "$appDir" "$pluginDir" "$out/bin"

    cp -a . "$appDir/"
    chmod 0755 "$appDir/EasyCLIProxyAPI-web"

    bundledCoreVer="$(tr -d 'v\r\n ' < "$appDir/core-version.txt" 2>/dev/null || echo 0)"
    if [ "${if (core.passthru.patched or false) then "1" else "0"}" = "1" ] || { [ "${core.version}" != "$bundledCoreVer" ] && [ "$(printf '%s\n%s\n' "$bundledCoreVer" "${core.version}" | sort -V | tail -n 1)" = "${core.version}" ]; }; then
      rm -f "$appDir/cpa-core"/CLIProxyAPI_*_linux_amd64.tar.gz
      cp "${core}/share/cpa-core/CLIProxyAPI_${core.version}_linux_amd64.tar.gz" "$appDir/cpa-core/"
      printf 'v%s' "${core.version}" > "$appDir/core-version.txt"
    else
      coreTar=$(find "$appDir/cpa-core" -maxdepth 1 -name 'CLIProxyAPI_*_linux_amd64.tar.gz' | head -n 1)
      if [ -n "$coreTar" ]; then
        coreTmp=$(mktemp -d)
        tar -xzf "$coreTar" -C "$coreTmp"
        chmod 0755 "$coreTmp/cli-proxy-api"
        autoPatchelf "$coreTmp/cli-proxy-api"
        tar -czf "$coreTar" -C "$coreTmp" .
        rm -rf "$coreTmp"
      fi
    fi

    # Install pre-patched native Linux x86_64 plugins
    ${lib.concatMapStringsSep "\n" (p: ''
      for soFile in "${p}/lib/cpa-plugins"/*.so; do
        [ -e "$soFile" ] || continue
        cp "$soFile" "$pluginDir/$(basename "$soFile")"
        chmod 0755 "$pluginDir/$(basename "$soFile")"
      done
    '') plugins}

    autoPatchelf "$appDir/EasyCLIProxyAPI-web"

    ln -s "$appDir/EasyCLIProxyAPI-web" "$out/bin/easycliproxyapi-web"

    runHook postInstall
  '';

  passthru = {
    inherit core plugins;
  };

  meta = with lib; {
    description = "EasyCLIProxyAPI Headless WebUI and bundled CLIProxyAPI core";
    homepage = "https://github.com/router-for-me/EasyCLIProxyAPI";
    license = licenses.mit;
    mainProgram = "easycliproxyapi-web";
    platforms = [ "x86_64-linux" ];
  };
}
