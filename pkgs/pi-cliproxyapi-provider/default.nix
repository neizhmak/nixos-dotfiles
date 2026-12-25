{
  lib,
  stdenvNoCC,
  fetchurl,
  gnutar,
  python3,
  peerTree ? null,
}:

stdenvNoCC.mkDerivation rec {
  pname = "pi-cliproxyapi-provider";
  version = "1.5.3";

  src = fetchurl {
    url = "https://registry.npmjs.org/@router-for-me/pi-cliproxyapi-provider/-/pi-cliproxyapi-provider-${version}.tgz";
    hash = "sha256-vHP7Fp4PLWRC9FcByw4VYgWO27u6osjMOHyGYHcKjpw=";
  };

  nativeBuildInputs = [ gnutar python3 ];
  dontUnpack = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall

    destRoot="$out/lib/node_modules"
    mkdir -p "$destRoot/@router-for-me/pi-cliproxyapi-provider"

    ${lib.optionalString (peerTree != null) ''
      srcRoot="${peerTree}/lib/node_modules"
      for entry in "$srcRoot"/* "$srcRoot"/.[!.]*; do
        [ -e "$entry" ] || continue
        name="$(basename "$entry")"
        if [ "$name" = "@router-for-me" ]; then
          for scoped in "$entry"/*; do
            [ -e "$scoped" ] || continue
            packageName="$(basename "$scoped")"
            if [ "$packageName" != "pi-cliproxyapi-provider" ]; then
              ln -s "$scoped" "$destRoot/@router-for-me/$packageName"
            fi
          done
        else
          ln -s "$entry" "$destRoot/$name"
        fi
      done
    ''}

    tar -xzf "$src" --strip-components=1 -C "$destRoot/@router-for-me/pi-cliproxyapi-provider"

    # Preserve upstream HTTP error status and real message on CLIProxyAPI responses
    # instead of replacing every HTTP 429 JSON error with "You have hit your ChatGPT usage limit.".
    python3 - "$destRoot/@router-for-me/pi-cliproxyapi-provider/extensions/codex-stream.ts" << 'PY_PATCH'
import sys
from pathlib import Path

p = Path(sys.argv[1])
src = p.read_text(encoding="utf-8")
anchor = "\tsrc = patchWebSocketTransport(src);"
assert anchor in src, "patchWebSocketTransport anchor not found in codex-stream.ts"

replacement_lines = [
    anchor,
    "",
    "\t// Preserve real EasyCLIProxyAPI error message + HTTP status instead of fake ChatGPT 429 text.",
    "\tconst codexThrowPattern = /throw new Error\\(info\\.friendlyMessage\\s*\\|\\|\\s*info\\.message\\);?/;",
    "\tif (!codexThrowPattern.test(src)) {",
    '\t\tthrow new Error("openai-codex-responses source no longer throws info.friendlyMessage || info.message");',
    "\t}",
    "\tsrc = src.replace(",
    "\t\tcodexThrowPattern,",
    '\t\t"throw new Error((() => { const detail = info.message || info.friendlyMessage || response.statusText || \\"Request failed\\"; const code = response.status; return code >= 400 && !String(detail).includes(\\"HTTP \\" + code) ? \\"HTTP \\" + code + \\": \\" + detail : detail; })());",',
    "\t);",
]

p.write_text(src.replace(anchor, "\n".join(replacement_lines), 1), encoding="utf-8")
PY_PATCH

    runHook postInstall
  '';

  meta = with lib; {
    description = "Pi provider extension that auto-registers CLIProxyAPI models, plus TUI elapsed/TPS status";
    homepage = "https://github.com/router-for-me/pi-cliproxyapi-provider";
    license = licenses.mit;
    platforms = [ "x86_64-linux" ];
  };
}
