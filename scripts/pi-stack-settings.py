#!/usr/bin/env python3
import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any


def json_equal(left: Any, right: Any) -> bool:
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        if left.keys() != right.keys():
            return False
        return all(json_equal(left[k], right[k]) for k in left)
    if isinstance(left, list):
        if len(left) != len(right):
            return False
        return all(json_equal(a, b) for a, b in zip(left, right))
    return left == right


def deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    merged = dict(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = deep_merge(merged[key], value)
        else:
            merged[key] = value
    return merged


def _load_json_object(path: Path, label: str) -> dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise RuntimeError(f"{label} must be a JSON object: {path}")
    return data


def _write_atomic(target_path: Path, data: dict[str, Any], mode: int = 0o600) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    rendered = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    tmp_path = target_path.with_name(f".{target_path.name}.tmp.{os.getpid()}")
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(rendered)
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, target_path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def reconcile(
    target_path: Path,
    managed_path: Path,
    defaults_path: Path | None = None,
    mode: int = 0o600,
) -> bool:
    if target_path.is_symlink():
        raise RuntimeError(f"Refusing symlink as settings file: {target_path}")

    managed = _load_json_object(managed_path, "Managed settings")
    defaults = (
        _load_json_object(defaults_path, "Default settings")
        if defaults_path is not None
        else {}
    )

    if not target_path.exists():
        desired = deep_merge(defaults, managed)
        _write_atomic(target_path, desired, mode=mode)
        return True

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

    merged = deep_merge(parsed, managed)
    if json_equal(merged, parsed):
        return False

    _write_atomic(target_path, merged, mode=mode)
    return True


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Seed and declaratively reconcile pi-stack settings.json"
    )
    parser.add_argument("--path", required=True, type=Path)
    parser.add_argument("--managed", required=True, type=Path)
    parser.add_argument("--defaults", type=Path, default=None)
    args = parser.parse_args()
    reconcile(args.path, args.managed, defaults_path=args.defaults)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
