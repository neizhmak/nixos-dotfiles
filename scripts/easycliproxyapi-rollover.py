#!/usr/bin/env python3
"""Zero-downtime rollover controller for hold-and-forward proxied services."""

import argparse
import json
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path


def http_call(
    url: str,
    method: str = "GET",
    timeout: float = 35.0,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict]:
    req = urllib.request.Request(url, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", "replace")
            try:
                return resp.status, (json.loads(body) if body else {})
            except Exception:
                return resp.status, {}
    except urllib.error.HTTPError as err:
        body = err.read().decode("utf-8", "replace")
        try:
            return err.code, json.loads(body)
        except Exception:
            return err.code, {"error": body}


def http_status(url: str, timeout: float = 1.0) -> int:
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            resp.read(256)
            return resp.status
    except urllib.error.HTTPError as err:
        return err.code


def read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def read_ecpa_api_key(data_dir: Path | None) -> str:
    if not data_dir:
        return ""
    toml_p = data_dir / "config.toml"
    if toml_p.is_file():
        raw = read_text(toml_p)
        m = re.search(r'(?m)^api-keys\s*=\s*\[[^\]]*?key\s*=\s*"([^"]+)"', raw)
        if m:
            return m.group(1)
    yaml_p = data_dir / "cpa-core" / "config.yaml"
    if yaml_p.is_file():
        lines = read_text(yaml_p).splitlines()
        in_access = False
        in_keys = False
        for line in lines:
            if line and not line[0].isspace() and not line.startswith("#"):
                in_access = line.startswith("access:")
                in_keys = False
            elif in_access and re.match(r"^\s{2}api-keys:\s*$", line):
                in_keys = True
            elif in_access and in_keys:
                m = re.match(r"^\s*-\s*['\"]?([^'\"#\s]+)['\"]?", line)
                if m:
                    return m.group(1)
                if re.match(r"^\s{0,2}[a-zA-Z0-9_-]+:", line):
                    in_keys = False
    return ""


def expected_ecpa_providers(data_dir: Path | None) -> set[str]:
    if not data_dir:
        return set()
    oauth_dir = data_dir / "oauth"
    if not oauth_dir.is_dir():
        return set()
    needed = set()
    if any(oauth_dir.glob("antigravity-*.json")):
        needed.add("antigravity")
    return needed


def wait_ecpa_models_ready(
    core_port: int,
    data_dir: Path | None,
    deadline: float,
) -> bool:
    api_key = read_ecpa_api_key(data_dir)
    if not api_key:
        time.sleep(1.5)
        return True
    expected_owners = expected_ecpa_providers(data_dir)
    last_count = -1
    stable_hits = 0
    url = f"http://127.0.0.1:{core_port}/v1/models"
    while time.monotonic() < deadline:
        st, body = http_call(url, timeout=1.5, headers={"Authorization": f"Bearer {api_key}"})
        if st == 200 and isinstance(body, dict):
            data = body.get("data") or []
            owners = {str(item.get("owned_by") or "") for item in data if isinstance(item, dict)}
            if len(data) > 0 and expected_owners.issubset(owners):
                if len(data) == last_count:
                    stable_hits += 1
                    if stable_hits >= 2:
                        return True
                else:
                    last_count = len(data)
                    stable_hits = 1
        time.sleep(0.35)
    return False


def _systemctl_cmd(user_mode: bool, *args: str) -> list[str]:
    return ["systemctl", *(["--user"] if user_mode else []), *args]


def service_needs_rollover(
    unit: str,
    desired_id_file: Path,
    running_id_file: Path,
    user_mode: bool = False,
) -> tuple[bool, str]:
    desired = read_text(desired_id_file)
    if not desired:
        return False, "no desired-unit-id file"

    state = subprocess.check_output(
        _systemctl_cmd(user_mode, "show", unit, "-p", "ActiveState", "--value"),
        text=True,
    ).strip()
    if state != "active":
        return True, f"unit state is {state}"

    running = read_text(running_id_file)
    if running != desired:
        return True, f"running unit id differs from desired ({running[:24]} != {desired[:24]})"

    return False, "up to date"


def perform_rollover(
    unit: str,
    desired_id_file: Path,
    running_id_file: Path,
    control_port: int,
    core_port: int,
    web_port: int,
    arm_timeout_ms: int,
    user_mode: bool = False,
    health_urls: list[str] | None = None,
    data_dir: Path | None = None,
    on_complete_unit: str | None = None,
    on_complete_marker: Path | None = None,
) -> int:
    needed, reason = service_needs_rollover(unit, desired_id_file, running_id_file, user_mode=user_mode)
    if not needed:
        return 0

    print(f"[hold-rollover] Rollover required for {unit}: {reason}", flush=True)

    proxy_up = False
    try:
        st, _ = http_call(f"http://127.0.0.1:{control_port}/status", method="GET", timeout=2.0)
        proxy_up = (st == 200)
    except Exception:
        proxy_up = False

    if proxy_up:
        status_code, data = http_call(
            f"http://127.0.0.1:{control_port}/rollover/arm?timeoutMs={arm_timeout_ms}",
            method="POST",
            timeout=(arm_timeout_ms / 1000.0) + 5.0,
        )
        if status_code == 409:
            print(
                f"[hold-rollover] Active requests still in progress ({data}); deferring rollover to preserve zero-downtime.",
                flush=True,
            )
            return 0
        if status_code != 200 or not data.get("held"):
            print(f"[hold-rollover] Unexpected arm response {status_code}: {data}; deferring.", file=sys.stderr)
            return 1

    urls = health_urls if health_urls else [
        f"http://127.0.0.1:{core_port}/healthz",
        f"http://127.0.0.1:{web_port}/",
    ]
    is_ecpa = (health_urls is None and unit == "easycliproxyapi.service")

    try:
        subprocess.check_call(_systemctl_cmd(user_mode, "restart", unit), timeout=60)
        deadline = time.monotonic() + 25.0
        while time.monotonic() < deadline:
            try:
                statuses = [http_status(u, timeout=1.0) for u in urls]
                if all(200 <= s < 500 for s in statuses) and statuses[0] == 200:
                    break
            except Exception:
                pass
            time.sleep(0.15)
        if is_ecpa:
            wait_ecpa_models_ready(core_port, data_dir, deadline)
    finally:
        if proxy_up:
            http_call(f"http://127.0.0.1:{control_port}/rollover/release?waitMs=15000", method="POST", timeout=20.0)

    if on_complete_marker is not None:
        try:
            on_complete_marker.parent.mkdir(parents=True, exist_ok=True)
            marker_val = f"{read_text(desired_id_file).splitlines()[0]}\n{time.time_ns()}\n"
            tmp = on_complete_marker.with_suffix(on_complete_marker.suffix + ".tmp")
            tmp.write_text(marker_val, encoding="utf-8")
            tmp.chmod(0o644)
            tmp.replace(on_complete_marker)
        except Exception as exc:
            print(f"[hold-rollover] Warning: failed to write marker {on_complete_marker}: {exc}", file=sys.stderr, flush=True)

    if on_complete_unit:
        try:
            subprocess.check_call(
                _systemctl_cmd(user_mode, "start", "--no-block", on_complete_unit),
                timeout=10,
            )
            print(f"[hold-rollover] Triggered {on_complete_unit}", flush=True)
        except Exception as exc:
            print(f"[hold-rollover] Warning: failed to trigger {on_complete_unit}: {exc}", file=sys.stderr, flush=True)

    print(f"[hold-rollover] Seamlessly rolled over {unit} to {read_text(desired_id_file).splitlines()[0]}", flush=True)
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description="Zero-downtime rollover controller for hold-and-forward proxied services")
    p.add_argument("--unit", default="easycliproxyapi.service")
    p.add_argument("--desired-id-file", default="/etc/easycliproxyapi/desired-unit-id")
    p.add_argument("--running-id-file", default="/var/lib/easycliproxyapi/.running-unit-id")
    p.add_argument("--data-dir", default="/var/lib/easycliproxyapi")
    p.add_argument("--control-port", type=int, default=19318)
    p.add_argument("--core-port", type=int, default=18317)
    p.add_argument("--web-port", type=int, default=19317)
    p.add_argument("--arm-timeout-ms", type=int, default=25000)
    p.add_argument("--user", action="store_true", help="Operate on systemd --user units")
    p.add_argument("--health-url", action="append", default=None, help="Explicit health URL(s) to wait for after restart")
    p.add_argument("--on-complete-unit", default=None, help="Optional systemd unit to start (--no-block) after a successful rollover")
    p.add_argument("--on-complete-marker", default=None, help="Optional marker file atomically updated after a successful rollover")
    args = p.parse_args()

    try:
        return perform_rollover(
            args.unit,
            Path(args.desired_id_file),
            Path(args.running_id_file),
            args.control_port,
            args.core_port,
            args.web_port,
            args.arm_timeout_ms,
            user_mode=args.user,
            health_urls=args.health_url,
            data_dir=Path(args.data_dir) if args.data_dir else None,
            on_complete_unit=args.on_complete_unit,
            on_complete_marker=Path(args.on_complete_marker) if args.on_complete_marker else None,
        )
    except Exception as exc:
        print(f"[hold-rollover] Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
