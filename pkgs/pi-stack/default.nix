{
  lib,
  writeShellScriptBin,
  runCommand,
  symlinkJoin,
  nodejs,
  python3,
  gnugrep,
  jetbrains-mono,
  geist-font,
  pi-coding-agent,
  callPackage,
  optchat ? callPackage ./optchat.nix {},
  optchatBranchMemory ? callPackage ./optchat-branch-memory.nix { inherit optchat pi-coding-agent; },
  web ? callPackage ./pi-web {},
  gui ? callPackage ./gui.nix {},
  proxyUrl ? null,
  exaCli ? callPackage ./exa-cli.nix { inherit proxyUrl; },
  imgRead ? callPackage ./img-read.nix {},
  rea ? callPackage ./rea.nix { inherit proxyUrl; },
}:

let
  piWebTheme = ./pi-web-theme.css;

  cli = writeShellScriptBin "pi-stack-cli" ''
    export PI_CODING_AGENT_DIR="''${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
    exec "${pi-coding-agent}/bin/pi" "$@"
  '';

  runner = writeShellScriptBin "pi-stack" ''
    set -euo pipefail

    PORT="''${PORT:-30141}"
    HOST="''${PI_WEB_HOSTNAME:-127.0.0.1}"

    export PORT="$PORT"
    export PI_WEB_HOSTNAME="$HOST"
    export PI_WEB_NO_OPEN=1
    export PI_BIN="''${PI_BIN:-${cli}/bin/pi-stack-cli}"
    export PATH="${lib.makeBinPath [ nodejs ]}:$PATH"

    # pi-web >=0.25.0 enforces rotating previewModeId/signing/encryption keys inside
    # .next/prerender-manifest.json and .next/server/preview-props.json on every launch.
    # Stage a tiny writable runtime directory (~85 KB copied) while symlinking node_modules,
    # public, and read-only .next artifacts from the Nix store.
    SRC_DIR="${web}/lib/node_modules/pi-web"
    RUNTIME_DIR="''${PI_WEB_RUNTIME_DIR:-''${RUNTIME_DIRECTORY:+''${RUNTIME_DIRECTORY}/pi-web}}"
    if [ -z "$RUNTIME_DIR" ]; then
      RUNTIME_DIR="''${TMPDIR:-/tmp}/pi-web-runtime-$(id -u)-$PORT"
    fi

    rm -rf "$RUNTIME_DIR"
    mkdir -p -m 0700 "$RUNTIME_DIR" "$RUNTIME_DIR/bin" "$RUNTIME_DIR/.next" "$RUNTIME_DIR/.next/server"

    for entry in "$SRC_DIR"/* "$SRC_DIR"/.[!.]*; do
      [ -e "$entry" ] || continue
      name="$(basename "$entry")"
      case "$name" in
        .|..|.next|bin|next.config.ts|package.json) ;;
        *) ln -sfn "$entry" "$RUNTIME_DIR/$name" ;;
      esac
    done
    cp -f "$SRC_DIR/next.config.ts" "$SRC_DIR/package.json" "$RUNTIME_DIR/"
    chmod 0644 "$RUNTIME_DIR/next.config.ts" "$RUNTIME_DIR/package.json"

    cp -f "$SRC_DIR/bin"/* "$RUNTIME_DIR/bin/"
    chmod 0644 "$RUNTIME_DIR/bin"/*.js 2>/dev/null || true
    chmod 0755 "$RUNTIME_DIR/bin/pi-web.js"

    for entry in "$SRC_DIR/.next"/* "$SRC_DIR/.next"/.[!.]*; do
      [ -e "$entry" ] || continue
      name="$(basename "$entry")"
      case "$name" in
        .|..|server|static|prerender-manifest.json) ;;
        *) ln -sfn "$entry" "$RUNTIME_DIR/.next/$name" ;;
      esac
    done
    cp -f "$SRC_DIR/.next/prerender-manifest.json" "$RUNTIME_DIR/.next/prerender-manifest.json"
    chmod 0600 "$RUNTIME_DIR/.next/prerender-manifest.json"

    # Stage writable .next/static/css and .next/static/media so hide-compaction CSS,
    # minimalist monochrome theme, Geist, and JetBrains Mono apply without rebuilding pi-web (884 MB).
    mkdir -p -m 0700 "$RUNTIME_DIR/.next/static" "$RUNTIME_DIR/.next/static/css" "$RUNTIME_DIR/.next/static/media"
    for entry in "$SRC_DIR/.next/static"/* "$SRC_DIR/.next/static"/.[!.]*; do
      [ -e "$entry" ] || continue
      name="$(basename "$entry")"
      case "$name" in
        .|..|css|media) ;;
        *) ln -sfn "$entry" "$RUNTIME_DIR/.next/static/$name" ;;
      esac
    done
    if [ -d "$SRC_DIR/.next/static/media" ]; then
      for entry in "$SRC_DIR/.next/static/media"/* "$SRC_DIR/.next/static/media"/.[!.]*; do
        [ -e "$entry" ] || continue
        ln -sfn "$entry" "$RUNTIME_DIR/.next/static/media/$(basename "$entry")"
      done
    fi
    for font_spec in \
      "${jetbrains-mono.webfont}/share/fonts/woff2/JetBrainsMono[wght].woff2:pi-jetbrains-mono-wght.woff2" \
      "${jetbrains-mono.webfont}/share/fonts/woff2/JetBrainsMono-Italic[wght].woff2:pi-jetbrains-mono-italic-wght.woff2" \
      "${geist-font}/share/fonts/truetype/Geist[wght].ttf:pi-geist-wght.ttf" \
      "${geist-font}/share/fonts/truetype/Geist-Italic[wght].ttf:pi-geist-italic-wght.ttf"; do
      font_src="''${font_spec%%:*}"
      font_dst="$RUNTIME_DIR/.next/static/media/''${font_spec#*:}"
      if [ -f "$font_src" ]; then
        ln -sfn "$font_src" "$font_dst"
      else
        echo "[pi-stack] WARNING: font not found: $font_src" >&2
      fi
    done
    theme_applied=0
    theme_css_name=""
    for css_src in "$SRC_DIR/.next/static/css"/*.css; do
      [ -f "$css_src" ] || continue
      css_base="$(basename "$css_src")"
      css_dst="$RUNTIME_DIR/.next/static/css/$css_base"
      cp -f "$css_src" "$css_dst"
      chmod 0644 "$css_dst"
      cat >> "$css_dst" << 'CSS_EOF'
button[aria-label="Compact context"],
button[title="Compact context"],
button[aria-label="Stop compaction"],
button[title="Stop compaction"],
button[aria-label="Сжать контекст"],
button[title="Сжать контекст"],
button[aria-label="Остановить сжатие"],
button[title="Остановить сжатие"],
button[aria-label="压缩上下文"],
button[title="压缩上下文"],
button[aria-label="停止压缩"],
button[title="停止压缩"],
button[aria-label="壓縮上下文"],
button[title="壓縮上下文"],
button[aria-label="停止壓縮"],
button[title="停止壓縮"],
button[aria-label="컨텍스트 압축"],
button[title="컨텍스트 압축"],
button[aria-label="압축 중지"],
button[title="압축 중지"],
button[aria-label="ضغط السياق"],
button[title="ضغط السياق"],
button[aria-label="إيقاف الضغط"],
button[title="إيقاف الضغط"] {
  display: none !important;
}
CSS_EOF
      if [ "$theme_applied" -eq 0 ] && ${gnugrep}/bin/grep -qF '[data-theme=light]' "$css_src"; then
        printf '\n' >> "$css_dst"
        cat "${piWebTheme}" >> "$css_dst"
        theme_applied=1
        theme_css_name="$css_base"
      fi
    done
    if [ "$theme_applied" -eq 0 ]; then
      echo "[pi-stack] WARNING: [data-theme=light] stylesheet not found; skipping pi-web-theme.css" >&2
    fi

    for entry in "$SRC_DIR/.next/server"/* "$SRC_DIR/.next/server"/.[!.]*; do
      [ -e "$entry" ] || continue
      name="$(basename "$entry")"
      case "$name" in
        .|..|app|preview-props.json) ;;
        *) ln -sfn "$entry" "$RUNTIME_DIR/.next/server/$name" ;;
      esac
    done
    cp -f "$SRC_DIR/.next/server/preview-props.json" "$RUNTIME_DIR/.next/server/preview-props.json"
    chmod 0600 "$RUNTIME_DIR/.next/server/preview-props.json"

    # Stage writable app/api/models/refresh/route.js so Refresh catalog resets __piWebSharedModelRuntime.
    if [ -f "$SRC_DIR/.next/server/app/api/models/refresh/route.js" ]; then
      mkdir -p -m 0700 "$RUNTIME_DIR/.next/server/app" "$RUNTIME_DIR/.next/server/app/api" "$RUNTIME_DIR/.next/server/app/api/models" "$RUNTIME_DIR/.next/server/app/api/models/refresh"
      for entry in "$SRC_DIR/.next/server/app"/* "$SRC_DIR/.next/server/app"/.[!.]*; do
        [ -e "$entry" ] || continue
        name="$(basename "$entry")"
        case "$name" in
          .|..|api) ;;
          *) ln -sfn "$entry" "$RUNTIME_DIR/.next/server/app/$name" ;;
        esac
      done
      for entry in "$SRC_DIR/.next/server/app/api"/* "$SRC_DIR/.next/server/app/api"/.[!.]*; do
        [ -e "$entry" ] || continue
        name="$(basename "$entry")"
        case "$name" in
          .|..|models) ;;
          *) ln -sfn "$entry" "$RUNTIME_DIR/.next/server/app/api/$name" ;;
        esac
      done
      for entry in "$SRC_DIR/.next/server/app/api/models"/* "$SRC_DIR/.next/server/app/api/models"/.[!.]*; do
        [ -e "$entry" ] || continue
        name="$(basename "$entry")"
        case "$name" in
          .|..|refresh) ;;
          *) ln -sfn "$entry" "$RUNTIME_DIR/.next/server/app/api/models/$name" ;;
        esac
      done
      for entry in "$SRC_DIR/.next/server/app/api/models/refresh"/* "$SRC_DIR/.next/server/app/api/models/refresh"/.[!.]*; do
        [ -e "$entry" ] || continue
        name="$(basename "$entry")"
        case "$name" in
          .|..|route.js) ;;
          *) ln -sfn "$entry" "$RUNTIME_DIR/.next/server/app/api/models/refresh/$name" ;;
        esac
      done
      cp -f "$SRC_DIR/.next/server/app/api/models/refresh/route.js" "$RUNTIME_DIR/.next/server/app/api/models/refresh/route.js"
      chmod 0644 "$RUNTIME_DIR/.next/server/app/api/models/refresh/route.js"
      ${python3}/bin/python3 - "$RUNTIME_DIR/.next/server/app/api/models/refresh/route.js" << 'PY_WEB'
import sys
from pathlib import Path
refresh = Path(sys.argv[1])
rsrc = refresh.read_text(encoding="utf-8")
old_r = "let l=i(b.getModels())!==h;return l&&(0,f.kn)(),{completed:k,changed:l}"
new_r = "let l=i(b.getModels())!==h;return (0,e.nx)(),(0,f.kn)(),{completed:k,changed:l}"
if old_r in rsrc:
    refresh.write_text(rsrc.replace(old_r, new_r, 1), encoding="utf-8")
elif new_r not in rsrc:
    print("[pi-stack] WARNING: /api/models/refresh anchor not found; skipping patch", file=sys.stderr)
PY_WEB
    else
      ln -sfn "$SRC_DIR/.next/server/app" "$RUNTIME_DIR/.next/server/app"
    fi

    # Bust both Next.js immutable HTTP cache and pi-web's sw.js cacheFirst store
    # whenever pi-web-theme.css changes by appending ?v=<sha256[:10]> to the patched
    # stylesheet URL inside prerendered HTML, RSC payloads, and client manifests.
    if [ -n "$theme_css_name" ]; then
      ${python3}/bin/python3 - "$SRC_DIR/.next/server" "$RUNTIME_DIR/.next/server" "$theme_css_name" "$RUNTIME_DIR/.next/static/css/$theme_css_name" << 'PY_BUST'
import hashlib
import re
import sys
from pathlib import Path

src_root = Path(sys.argv[1])
dst_root = Path(sys.argv[2])
css_name = sys.argv[3]
css_path = Path(sys.argv[4])

ver = hashlib.sha256(css_path.read_bytes()).hexdigest()[:10]
pattern = re.compile(rf"(static/css/{re.escape(css_name)})(?!\?v=)")

def ensure_real_dir(dst_dir: Path, src_dir: Path) -> None:
    if dst_dir.is_symlink():
        dst_dir.unlink()
        dst_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        for entry in src_dir.iterdir():
            (dst_dir / entry.name).symlink_to(entry)
    elif not dst_dir.exists():
        dst_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        for entry in src_dir.iterdir():
            (dst_dir / entry.name).symlink_to(entry)

patched = 0
for src_file in sorted(src_root.rglob("*")):
    if not src_file.is_file() or src_file.suffix not in (".html", ".rsc", ".js"):
        continue
    rel = src_file.relative_to(src_root)
    if rel.as_posix() == "app/api/models/refresh/route.js":
        continue
    text = src_file.read_text(encoding="utf-8", errors="ignore")
    if f"static/css/{css_name}" not in text:
        continue
    new_text, count = pattern.subn(rf"\1?v={ver}", text)
    if count == 0:
        continue
    cur_src = src_root
    cur_dst = dst_root
    for part in rel.parts[:-1]:
        cur_src = cur_src / part
        cur_dst = cur_dst / part
        ensure_real_dir(cur_dst, cur_src)
    dst_file = cur_dst / rel.name
    if dst_file.is_symlink() or dst_file.exists():
        dst_file.unlink()
    dst_file.write_text(new_text, encoding="utf-8")
    dst_file.chmod(0o644)
    patched += 1

if patched == 0:
    print(f"[pi-stack] WARNING: no .next/server references found for {css_name}; skipping CSS cache-busting", file=sys.stderr)
PY_BUST
    fi

    echo "[pi-stack] Starting pure pi-web on $HOST:$PORT (runtime=$RUNTIME_DIR, no bridge)..."
    exec "${nodejs}/bin/node" "$RUNTIME_DIR/bin/pi-web.js" --port "$PORT" --hostname "$HOST" --no-open
  '';

  systemdUnits = runCommand "pi-stack-systemd-units" {} ''
    mkdir -p "$out/lib/systemd/system" "$out/lib/systemd/user"

    cat << 'UNIT_EOF' > "$out/lib/systemd/system/pi-stack.service"
[Unit]
Description=Pi Stack Service (Pure Pi Web + OptChat Core Branch Memory)
After=network.target

[Service]
Type=simple
ExecStart=${runner}/bin/pi-stack
Restart=always
RestartSec=5
Environment=PORT=30141
Environment=PI_WEB_HOSTNAME=127.0.0.1

[Install]
WantedBy=multi-user.target
UNIT_EOF

    cat << 'UNIT_EOF' > "$out/lib/systemd/user/pi-stack.service"
[Unit]
Description=Pi Stack Service (Pure Pi Web + OptChat Core Branch Memory)
After=network.target

[Service]
Type=simple
ExecStart=${runner}/bin/pi-stack
Restart=always
RestartSec=5
Environment=PORT=30141
Environment=PI_WEB_HOSTNAME=127.0.0.1

[Install]
WantedBy=default.target
UNIT_EOF
  '';
  webBin = runCommand "pi-web-bin" {} ''
    mkdir -p "$out/bin"
    ln -s "${web}/bin/pi-web" "$out/bin/pi-web"
  '';
  optchatGcBin = runCommand "optchat-cache-gc-bin" {} ''
    mkdir -p "$out/bin"
    ln -s "${optchatBranchMemory}/bin/optchat-cache-gc" "$out/bin/optchat-cache-gc"
  '';
in
symlinkJoin {
  name = "pi-stack-0.2.0";
  paths = [
    runner
    cli
    webBin
    optchatGcBin
    gui
  ];
  passthru = {
    inherit optchat optchatBranchMemory web cli gui pi-coding-agent systemdUnits exaCli imgRead rea;
    nixosModule = ./module.nix;
  };
  meta = with lib; {
    description = "Pure Pi Web + canonical OptChat summary-tree branch memory";
    license = licenses.mit;
    platforms = [ "x86_64-linux" ];
    mainProgram = "pi-stack";
  };
}
