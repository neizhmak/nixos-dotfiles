#!/usr/bin/env python3
import argparse
import json
import os
import sys
from pathlib import Path


def strip_jsonc(text: str) -> str:
    """Strip // and /* */ comments and trailing commas while preserving strings."""
    out: list[str] = []
    i = 0
    n = len(text)
    in_str = False
    while i < n:
        ch = text[i]
        if in_str:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            i += 2
            while i < n and text[i] != "\n":
                i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            i += 2
            while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                i += 1
            if i + 1 >= n:
                raise json.JSONDecodeError("Unterminated block comment", text, i)
            i += 2
            continue
        out.append(ch)
        i += 1

    no_comments = "".join(out)
    cleaned: list[str] = []
    i = 0
    n = len(no_comments)
    in_str = False
    while i < n:
        ch = no_comments[i]
        if in_str:
            cleaned.append(ch)
            if ch == "\\" and i + 1 < n:
                cleaned.append(no_comments[i + 1])
                i += 2
                continue
            if ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            cleaned.append(ch)
            i += 1
            continue
        if ch == ",":
            j = i + 1
            while j < n and no_comments[j] in " \t\r\n":
                j += 1
            if j < n and no_comments[j] in "]}":
                i += 1
                continue
        cleaned.append(ch)
        i += 1
    return "".join(cleaned)


def entry_key(entry: object) -> str:
    return json.dumps(entry, sort_keys=True, ensure_ascii=False)


def merge_keybindings(current: list, managed: list) -> list:
    managed_keys = {entry_key(item) for item in managed}
    user_extras = []
    seen = set(managed_keys)
    for item in current:
        k = entry_key(item)
        if k in seen:
            continue
        seen.add(k)
        user_extras.append(item)
    return list(managed) + user_extras


def reconcile(target_path: Path, managed_path: Path) -> bool:
    if target_path.is_symlink():
        raise RuntimeError(f"Refusing symlink as keybindings file: {target_path}")
    managed = json.loads(managed_path.read_text(encoding="utf-8"))
    if not isinstance(managed, list):
        raise RuntimeError("Managed keybindings must be a JSON array")

    current: list = []
    has_comments = False
    if target_path.exists():
        raw = target_path.read_text(encoding="utf-8")
        try:
            stripped = strip_jsonc(raw)
            has_comments = stripped != raw
            parsed = json.loads(stripped)
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            print(
                f"Warning: keeping existing unreadable keybindings file {target_path}: {exc}",
                file=sys.stderr,
            )
            return False
        if not isinstance(parsed, list):
            print(
                f"Warning: keeping non-array keybindings file {target_path}",
                file=sys.stderr,
            )
            return False
        current = parsed

    merged = merge_keybindings(current, managed)
    if target_path.exists() and not has_comments and merged == current:
        return False

    target_path.parent.mkdir(parents=True, exist_ok=True)
    rendered = json.dumps(merged, indent=2, ensure_ascii=False) + "\n"
    tmp_path = target_path.with_name(f".{target_path.name}.tmp.{os.getpid()}")
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(rendered)
        os.chmod(tmp_path, 0o644)
        os.replace(tmp_path, target_path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    return True


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--path", required=True, type=Path)
    parser.add_argument("--managed", required=True, type=Path)
    args = parser.parse_args()
    reconcile(args.path, args.managed)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
