#!/usr/bin/env python3
import argparse
import json
import os
import sys
from pathlib import Path

DEEP_MERGE_KEYS = (
    "workbench.colorCustomizations",
    "editor.tokenColorCustomizations",
    "editor.semanticTokenColorCustomizations",
)


def merge_settings(current: dict, managed: dict) -> dict:
    merged = dict(current)
    for key, value in managed.items():
        if (
            key in DEEP_MERGE_KEYS
            and isinstance(value, dict)
            and isinstance(merged.get(key), dict)
        ):
            section = dict(merged[key])
            for subkey, subval in value.items():
                if isinstance(subval, dict) and isinstance(section.get(subkey), dict):
                    nested = dict(section[subkey])
                    nested.update(subval)
                    section[subkey] = nested
                else:
                    section[subkey] = subval
            merged[key] = section
        else:
            merged[key] = value
    return merged


def reconcile(target_path: Path, managed_path: Path) -> bool:
    if target_path.is_symlink():
        raise RuntimeError(f"Refusing symlink as settings file: {target_path}")
    managed = json.loads(managed_path.read_text(encoding="utf-8"))
    if not isinstance(managed, dict):
        raise RuntimeError("Managed settings must be a JSON object")

    current: dict = {}
    if target_path.exists():
        try:
            parsed = json.loads(target_path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            print(
                f"Warning: keeping existing unreadable settings file {target_path}: {exc}",
                file=sys.stderr,
            )
            return False
        if not isinstance(parsed, dict):
            print(
                f"Warning: keeping non-object settings file {target_path}",
                file=sys.stderr,
            )
            return False
        current = parsed

    merged = merge_settings(current, managed)
    if target_path.exists() and merged == current:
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
