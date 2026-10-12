#!/usr/bin/env python3
"""Add Prime's !init shell function while preserving other user settings."""
import json
import os
import stat
import sys
import tempfile
import time
from pathlib import Path

PREFIX = ". /etc/prime-agent/spec-kit/shell-init.sh || exit $?"


def update_prefix(settings):
    if settings.is_symlink():
        raise ValueError("Settings are a symlink; leaving them unchanged")
    previous = settings.read_bytes() if settings.exists() else None
    data = json.loads(previous) if previous is not None else {}
    if not isinstance(data, dict):
        raise ValueError("Settings must be a JSON object; leaving them unchanged")
    shell = data.get("shellPath")
    if shell and (not isinstance(shell, str) or Path(shell).name not in {"bash", "sh", "dash", "zsh"}):
        raise ValueError("Custom shell is not a supported Bourne shell; leaving settings unchanged")
    prefix = data.get("shellCommandPrefix")
    if prefix is not None and not isinstance(prefix, str):
        raise ValueError("shellCommandPrefix is not text; leaving settings unchanged")
    if prefix and PREFIX in prefix.splitlines():
        return
    data["shellCommandPrefix"] = PREFIX + ("\n" + prefix if prefix else "")
    contents = (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode()
    mode = stat.S_IMODE(settings.stat().st_mode) if previous is not None else 0o600
    settings.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    descriptor, temporary = tempfile.mkstemp(prefix=".spec-kit-settings-", dir=settings.parent)
    try:
        with os.fdopen(descriptor, "wb") as output:
            os.fchmod(output.fileno(), mode)
            output.write(contents)
            output.flush()
            os.fsync(output.fileno())
        if settings.is_symlink() or (settings.read_bytes() if settings.exists() else None) != previous:
            raise ValueError("Settings changed during activation; leaving them unchanged")
        os.replace(temporary, settings)
    finally:
        Path(temporary).unlink(missing_ok=True)
    print("Spec Kit: !init enabled for Prime user-bash; other settings and any prefix preserved")


def install_prefix(settings):
    settings.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Prime uses an empty directory at settings.json.lock, not flock().
    lock = Path(str(settings) + ".lock")
    for attempt in range(10):
        try:
            lock.mkdir(mode=0o700)
            break
        except FileExistsError:
            if attempt == 9:
                raise ValueError("Settings are locked by another process; leaving them unchanged")
            time.sleep(0.02)
    try:
        update_prefix(settings)
    finally:
        lock.rmdir()


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: install-shell-prefix.py SETTINGS_JSON")
    try:
        install_prefix(Path(sys.argv[1]).expanduser())
    except (OSError, ValueError) as error:
        sys.exit(f"Spec Kit: {error}")
