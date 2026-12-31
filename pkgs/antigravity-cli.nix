{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  makeBinaryWrapper,
  gnutar,
  gzip,
}:

# Proprietary Google Antigravity CLI (agy) with ACP support.
stdenv.mkDerivation rec {
  pname = "antigravity-cli";
  version = "1.6.6";

  src = fetchurl {
    url = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.6-5246849309868032/linux-x64/cli_linux_x64.tar.gz";
    hash = "sha512-wJS8JvKOX+GAitncaDYssePTuqAt28dDHaha7naiQIh1Vss09BKBDMlThRsy5cuWZwE3ldV0sbz7tjfIn0nJag==";
  };

  nativeBuildInputs = [
    autoPatchelfHook
    makeBinaryWrapper
    gnutar
    gzip
  ];

  dontUnpack = true;
  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall

    mkdir -p "$out/libexec" "$out/bin"
    tar -xzf "$src" -C "$out/libexec" antigravity
    chmod 0755 "$out/libexec/antigravity"

    for binName in agy antigravity; do
      makeBinaryWrapper "$out/libexec/antigravity" "$out/bin/$binName" \
        --set-default AGY_CLI_DISABLE_AUTO_UPDATE 1 \
        --set-default AGY_CLI_FORCE_FILE_TOKEN_STORAGE 1 \
        --set-default SSL_CERT_FILE /etc/ssl/certs/ca-bundle.crt
    done

    runHook postInstall
  '';

  meta = with lib; {
    description = "Official Google Antigravity CLI (agy) with ACP support";
    homepage = "https://antigravity.google/docs/cli/install/";
    mainProgram = "agy";
    platforms = [ "x86_64-linux" ];
  };
}
