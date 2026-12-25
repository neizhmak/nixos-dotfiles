{
  lib,
  stdenvNoCC,
  fetchurl,
  gnutar,
  gzip,
  jq,
  python3,
  proxyUrl ? null,
}:

stdenvNoCC.mkDerivation rec {
  pname = "exa-cli";
  version = "0.2.0";

  src = fetchurl {
    url = "https://github.com/iamnikolie/exa-cli/releases/download/v${version}/exa-cli_${version}_linux_amd64.tar.gz";
    hash = "sha256-ZZWoErpThCVIRHbED0v31cNK5mxW5i9340GBzkWyMPg=";
  };

  nativeBuildInputs = [ gnutar gzip python3 ];
  dontUnpack = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/libexec" "$out/bin" "$out/share/exa-cli"
    tar -xzf "$src" -C "$out/libexec"
    chmod +x "$out/libexec/exa"

    cat > "$out/bin/exa" << WRAPPER
#!/bin/sh
if [ -z "\''${EXA_API_KEY:-}" ] && [ -f "\$HOME/.prime/agent/auth.json" ]; then
  EXA_API_KEY="\$(${jq}/bin/jq -r '.exa.key // empty' "\$HOME/.prime/agent/auth.json" 2>/dev/null || true)"
  if [ -n "\$EXA_API_KEY" ]; then
    export EXA_API_KEY
  fi
fi
${lib.optionalString (proxyUrl != null) ''
if [ -z "\''${HTTPS_PROXY:-}\''${https_proxy:-}\''${HTTP_PROXY:-}\''${http_proxy:-}\''${ALL_PROXY:-}\''${all_proxy:-}" ]; then
  export HTTPS_PROXY="${proxyUrl}"
  export HTTP_PROXY="${proxyUrl}"
  export https_proxy="${proxyUrl}"
  export http_proxy="${proxyUrl}"
fi
''}
exec "$out/libexec/exa" "\$@"
WRAPPER
    chmod +x "$out/bin/exa"

    # Generate SKILL.md directly from `exa --help`
    "$out/libexec/exa" --help > help.txt
    python3 - << 'PY' > "$out/share/exa-cli/SKILL.md"
import json
from pathlib import Path

lines = Path("help.txt").read_text(encoding="utf-8").splitlines()
desc_lines = []
body_start = 0
for i, line in enumerate(lines):
    s = line.strip()
    if s:
        desc_lines.append(s)
    if s.startswith("Usage:"):
        if s == "Usage:" and i + 1 < len(lines) and lines[i + 1].strip():
            desc_lines.append(lines[i + 1].strip())
            body_start = i + 2
        else:
            body_start = i + 1
        break
desc = " ".join(desc_lines) if desc_lines else "exa CLI"
body = "\n".join(lines[body_start:]).strip()
print("---")
print("name: exa")
print(f"description: {json.dumps(desc, ensure_ascii=False)}")
print("allowed-tools: Bash(exa:*)")
print("hidden: true")
print("---")
print()
print(body)
PY

    runHook postInstall
  '';

  meta = with lib; {
    description = "Agent-facing CLI for the Exa Search API (search, fetch, similar, code, answer, agent)";
    homepage = "https://github.com/iamnikolie/exa-cli";
    license = licenses.mit;
    mainProgram = "exa";
    platforms = [ "x86_64-linux" ];
  };
}
