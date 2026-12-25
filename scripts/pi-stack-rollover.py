#!/usr/bin/env python3
"""Deferred safe rollover controller for pi-stack.service.

Never restarts pi-stack while any pi-web session is actively running
(`runningSessionIds` non-empty) or while the running status cannot be verified
(fail-closed when ActiveState == active).
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path


def read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def fetch_running_sessions(host: str, port: int, timeout: float = 3.0) -> tuple[bool, list[str], str]:
    """Query pi-web /api/sessions directly. Returns (ok, running_ids, detail)."""
    url = f"http://{host}:{port}/api/sessions"
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                return False, [], f"HTTP {resp.status}"
            body = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return False, [], f"HTTP {exc.code}"
    except Exception as exc:
        return False, [], str(exc)

    try:
        data = json.loads(body)
    except json.JSONDecodeError as exc:
        return False, [], f"invalid JSON: {exc}"

    if not isinstance(data, dict) or not isinstance(data.get("runningSessionIds"), list):
        return False, [], "missing runningSessionIds list"

    ids = [str(item) for item in data["runningSessionIds"]]
    return True, ids, "ok"


def wait_ready(host: str, port: int, deadline: float) -> bool:
    while time.monotonic() < deadline:
        ok, _, _ = fetch_running_sessions(host, port, timeout=1.5)
        if ok:
            return True
        time.sleep(0.25)
    return False


def get_active_state(unit: str) -> str:
    return subprocess.check_output(
        ["systemctl", "show", unit, "-p", "ActiveState", "--value"],
        text=True,
    ).strip()


def perform_rollover(
    *,
    unit: str,
    desired_id_file: Path,
    running_id_file: Path,
    host: str,
    port: int,
    wait_seconds: float = 30.0,
) -> int:
    desired = read_text(desired_id_file)
    if not desired:
        return 0

    state = get_active_state(unit)
    running_id = read_text(running_id_file)
    if state == "active" and running_id == desired:
        return 0

    if state == "active":
        ok, running_ids, detail = fetch_running_sessions(host, port)
        if not ok:
            print(
                f"[pi-stack-rollover] Could not verify running sessions ({detail}); deferring restart (fail-closed).",
                flush=True,
            )
            return 0
        if running_ids:
            print(
                f"[pi-stack-rollover] Active pi-web session(s) {running_ids}; deferring rollover to keep them uninterrupted.",
                flush=True,
            )
            return 0

    print(
        f"[pi-stack-rollover] Restarting {unit} (state={state}, desired={desired.splitlines()[0][:64]})",
        flush=True,
    )
    subprocess.check_call(["systemctl", "restart", unit], timeout=60)
    ready = wait_ready(host, port, time.monotonic() + wait_seconds)
    if ready:
        print(f"[pi-stack-rollover] Seamlessly rolled over {unit}.", flush=True)
    else:
        print(f"[pi-stack-rollover] Warning: {unit} restarted but /api/sessions not ready after {wait_seconds}s.", file=sys.stderr)
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description="Deferred safe rollover controller for pi-stack.service")
    p.add_argument("--unit", default="pi-stack.service")
    p.add_argument("--desired-id-file", default="/etc/pi-stack/desired-unit-id")
    p.add_argument("--running-id-file", default="/var/lib/pi-stack/.running-unit-id")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=30141)
    p.add_argument("--wait-seconds", type=float, default=30.0)
    args = p.parse_args()

    try:
        return perform_rollover(
            unit=args.unit,
            desired_id_file=Path(args.desired_id_file),
            running_id_file=Path(args.running_id_file),
            host=args.host,
            port=args.port,
            wait_seconds=args.wait_seconds,
        )
    except Exception as exc:
        print(f"[pi-stack-rollover] Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
