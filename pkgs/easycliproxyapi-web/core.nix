{
  lib,
  buildGoModule,
  fetchFromGitHub,
  gnutar,
  gzip,
}:

# TEMPORARY SOURCE BUILD — REVERT TO PREBUILT TARBALL IF UPSTREAM MAKES
# ANTIGRAVITY MULTI-HOP FAILOVER CONFIGURABLE OR REMOVES THE 1-HOP PIN.
# Patch: ./patches/antigravity-allow-multi-failover.patch
#   Removes the 1-hop Antigravity cross-account failover refusal at
#   sdk/cliproxy/auth/selector.go:2283,2352 while keeping rebindNeverForModel
#   and CrossAccountFailoverMetadataKey (thinking signature scrubbing) intact.
# Patch: ./patches/acp-tool-transition-guard.patch
#   For ecpa-antigravity-acp OpenAI-compatible requests only, inserts a synthetic
#   user transition note after foreign (non-call_acp_*) tool result blocks when
#   switching into ACP (and retries once on expired/mismatched ACP tool-call 400s).
# Patch: ./patches/acp-quota-error-to-429.patch
#   For ecpa-antigravity-acp OpenAI-compatible requests only, converts HTTP 200
#   responses whose text starts with an ACP quota warning (e.g.
#   "⚠ Individual quota reached... Resets in ...") into HTTP 429 with
#   Retry-After so CLIProxyAPI cools down ACP and fails over cleanly.
buildGoModule rec {
  pname = "cliproxyapi-core";
  version = "8.1.38";

  src = fetchFromGitHub {
    owner = "router-for-me";
    repo = "CLIProxyAPI";
    rev = "v${version}";
    hash = "sha256-MBkQfBwHJ5MmLQLuYFmP23AVGlqMd6p7nAfcQVIwWOo=";
  };

  vendorHash = "sha256-0Z+YLc70yYGHhsEqqLoHCsZe5n9lIFLiRQ+yzejqDfg=";

  patches = [
    ./patches/antigravity-allow-multi-failover.patch
    ./patches/acp-tool-transition-guard.patch
    ./patches/acp-quota-error-to-429.patch
  ];

  # CGO_ENABLED=1 is required to load native .so plugins (aistudio2api)
  env.CGO_ENABLED = "1";

  subPackages = [ "cmd/server" ];
  doCheck = false;

  ldflags = [
    "-s"
    "-w"
    "-X main.Version=${version}"
    "-X main.Commit=41c5a700726273757b3b754fea054f6ebc31e68d"
    "-X main.BuildDate=2026-12-25T12:49:10Z"
  ];

  nativeBuildInputs = [
    gnutar
    gzip
  ];

  postInstall = ''
    mv "$out/bin/server" "$out/bin/cli-proxy-api"

    mkdir -p "$out/share/cpa-core"
    echo -n "${version}" > "$out/share/cpa-core/core-version.txt"

    stageTmp=$(mktemp -d /tmp/cpa-core.XXXXXX)
    cp "$out/bin/cli-proxy-api" "$stageTmp/cli-proxy-api"
    cp LICENSE README.md README_CN.md config.example.yaml "$stageTmp/"
    tar -czf "$out/share/cpa-core/CLIProxyAPI_${version}_linux_amd64.tar.gz" -C "$stageTmp" .
    rm -rf "$stageTmp"
  '';

  passthru = {
    patched = true;
    patchMarker = "antigravity-allow-multi-failover";
  };

  meta = with lib; {
    description = "CLIProxyAPI core binary and distribution archive (with temporary Antigravity multi-failover patch)";
    homepage = "https://github.com/router-for-me/CLIProxyAPI";
    license = licenses.mit;
    mainProgram = "cli-proxy-api";
    platforms = [ "x86_64-linux" ];
  };
}
