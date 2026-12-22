{
  lib,
  stdenvNoCC,
  makeWrapper,
  nodejs_24,
  optchat,
  pi-coding-agent,
}:

stdenvNoCC.mkDerivation {
  pname = "pi-optchat-branch-memory";
  version = "0.1.0";
  src = ./extensions/optchat-branch-memory;

  nativeBuildInputs = [ makeWrapper ];
  dontBuild = true;

  installPhase = ''
    runHook preInstall

    # Put source outside node_modules so Node 24 native TypeScript stripping allows
    # optchat-cache-gc to import ./index.ts directly (single source of truth for hashes).
    share="$out/share/pi-optchat-branch-memory"
    dest="$out/lib/node_modules/pi-optchat-branch-memory"
    mkdir -p "$share/node_modules/pi-optchat" "$share/node_modules/@earendil-works" "$dest" "$out/bin"

    cp index.ts "$share/index.ts"
    cp gc.mjs "$share/gc.mjs"

    cp "${optchat}/lib/node_modules/pi-optchat/package.json" "$share/node_modules/pi-optchat/package.json"
    cp -r "${optchat}/lib/node_modules/pi-optchat/dist" "$share/node_modules/pi-optchat/dist"
    cp -r "${optchat}/lib/node_modules/pi-optchat/src" "$share/node_modules/pi-optchat/src"

    pcaNM="${pi-coding-agent}/lib/node_modules/@earendil-works/pi-coding-agent/node_modules"
    ln -s "$pcaNM/typebox" "$share/node_modules/typebox"
    for pkg in "$pcaNM/@earendil-works/"*; do
      [ -e "$pkg" ] || continue
      ln -s "$pkg" "$share/node_modules/@earendil-works/$(basename "$pkg")"
    done
    ln -s "${pi-coding-agent}/lib/node_modules/@earendil-works/pi-coding-agent" "$share/node_modules/@earendil-works/pi-coding-agent"

    # Expose Pi extension layout under lib/node_modules pointing to the same files
    ln -s "$share/index.ts" "$dest/index.ts"
    ln -s "$share/gc.mjs" "$dest/gc.mjs"
    ln -s "$share/node_modules" "$dest/node_modules"

    cat > "$dest/package.json" << 'PKG'
{
  "name": "pi-optchat-branch-memory",
  "version": "0.1.0",
  "type": "module",
  "pi": {
    "extensions": ["./index.ts"]
  }
}
PKG

    makeWrapper ${nodejs_24}/bin/node "$out/bin/optchat-cache-gc" \
      --add-flags "$share/gc.mjs"

    runHook postInstall
  '';

  meta = with lib; {
    description = "Canonical OptChat summary-tree memory extension with Merkle cache and mark-and-sweep GC for native Pi/pi-web branching sessions";
    license = licenses.mit;
    platforms = [ "x86_64-linux" ];
  };
}
