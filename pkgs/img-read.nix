{
  lib,
  stdenvNoCC,
  python3,
}:

stdenvNoCC.mkDerivation {
  pname = "img-read";
  version = "0.1.0";
  dontUnpack = true;
  nativeBuildInputs = [ python3 ];

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/bin" "$out/share/img-read"

    cat > "$out/bin/img-read" << 'PY_EOF'
#!${python3}/bin/python3
"""img-read: Queue local image files into the active Pi agent vision context."""

import argparse
import json
import os
import sys
from pathlib import Path

MAX_BYTES = 20 * 1024 * 1024  # 20 MiB per image


def detect_mime(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def main() -> int:
    parser = argparse.ArgumentParser(
        prog="img-read",
        description="Attach local PNG/JPEG/GIF/WebP images directly into the model's vision context via the active xonsh call.",
    )
    parser.add_argument("paths", nargs="+", help="Image file path(s) to attach")
    parser.add_argument(
        "--max-bytes",
        type=int,
        default=MAX_BYTES,
        help=f"Maximum allowed file size per image in bytes (default: {MAX_BYTES})",
    )
    args = parser.parse_args()

    queue_path = os.environ.get("PI_IMAGE_QUEUE", "").strip()
    if not queue_path:
        print(
            "img-read: PI_IMAGE_QUEUE is not set (run img-read inside the pi-stack xonsh tool).",
            file=sys.stderr,
        )
        return 1

    queued = []
    errors = []
    for raw in args.paths:
        p = Path(raw).expanduser()
        if not p.is_file():
            errors.append(f"{raw}: file not found")
            continue
        try:
            st = p.stat()
        except OSError as exc:
            errors.append(f"{raw}: {exc}")
            continue
        if st.st_size <= 0:
            errors.append(f"{raw}: empty file")
            continue
        if st.st_size > args.max_bytes:
            errors.append(f"{raw}: exceeds size limit ({st.st_size} > {args.max_bytes} bytes)")
            continue
        try:
            with p.open("rb") as fh:
                head = fh.read(16)
        except OSError as exc:
            errors.append(f"{raw}: {exc}")
            continue
        mime = detect_mime(head)
        if not mime:
            errors.append(f"{raw}: unsupported image format (expected PNG, JPEG, GIF, or WebP)")
            continue
        abs_path = str(p.resolve())
        queued.append({"path": abs_path, "mimeType": mime, "bytes": st.st_size})

    if queued:
        qp = Path(queue_path)
        qp.parent.mkdir(parents=True, exist_ok=True)
        with qp.open("a", encoding="utf-8") as fh:
            for item in queued:
                fh.write(json.dumps(item, ensure_ascii=False) + "\n")
        for item in queued:
            print(f"Queued image: {item['path']} ({item['mimeType']}, {item['bytes']} bytes)")

    for err in errors:
        print(f"img-read error: {err}", file=sys.stderr)

    return 1 if (errors and not queued) else (2 if errors else 0)


if __name__ == "__main__":
    raise SystemExit(main())
PY_EOF
    chmod +x "$out/bin/img-read"

    # Generate SKILL.md directly from `img-read --help`
    "$out/bin/img-read" --help > help.txt
    python3 - << 'PY' > "$out/share/img-read/SKILL.md"
import json
from pathlib import Path

text = Path("help.txt").read_text(encoding="utf-8")
parts = [p.strip() for p in text.strip().split("\n\n") if p.strip()]
usage = " ".join(parts[0].splitlines()) if parts else "usage: img-read paths [paths ...]"
summary = " ".join(parts[1].splitlines()) if len(parts) > 1 else ""
desc = f"{summary} {usage}".strip() if summary else usage
body = "\n\n".join(parts[2:]).strip()
print("---")
print("name: img-read")
print(f"description: {json.dumps(desc, ensure_ascii=False)}")
print("allowed-tools: Bash(img-read:*)")
print("hidden: true")
print("---")
print()
print(body)
PY

    runHook postInstall
  '';

  meta = with lib; {
    description = "Queue local images into the active Pi agent vision context via PI_IMAGE_QUEUE";
    license = licenses.mit;
    mainProgram = "img-read";
    platforms = [ "x86_64-linux" ];
  };
}
