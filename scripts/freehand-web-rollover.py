#!/usr/bin/env python3
"""Zero-downtime Blue/Green rollover controller for Freehand Web."""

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


def unit_state(unit: str) -> str:
    return subprocess.check_output(
        ["systemctl", "show", unit, "-p", "ActiveState", "--value"],
        text=True,
    ).strip()


def http_json(
    url: str,
    method: str = "GET",
    payload: dict | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 5.0,
) -> tuple[int, dict]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req_headers = dict(headers or {})
    if payload is not None:
        req_headers.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, method=method, headers=req_headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", "replace")
        try:
            return err.code, json.loads(raw)
        except Exception:
            return err.code, {"error": raw}


def read_slot_token(token_file: Path, fallback_token_file: Path | None) -> str:
    for p in (token_file, fallback_token_file):
        if p is not None:
            t = read_text(p)
            if t:
                return t
    return ""


def query_ping(port: int, token: str) -> dict | None:
    if not token:
        return None
    try:
        st, data = http_json(
            f"http://127.0.0.1:{port}/api/ping",
            headers={"Host": f"127.0.0.1:{port}", "Authorization": f"Bearer {token}"},
            timeout=1.5,
        )
        return data if st == 200 else None
    except Exception:
        return None


def fetch_busy_sessions(port: int, token: str) -> tuple[bool, list[str]]:
    if not token:
        return False, []
    try:
        st, data = http_json(
            f"http://127.0.0.1:{port}/api/state?all_no_project=1",
            headers={"Host": f"127.0.0.1:{port}", "Authorization": f"Bearer {token}"},
            timeout=3.0,
        )
        if st != 200 or not isinstance(data, dict):
            return False, []
        busy: set[str] = set()
        for sess in data.get("sessions") or []:
            if sess.get("busy") and sess.get("id"):
                busy.add(str(sess["id"]))
        for sess in (data.get("no_project") or {}).get("sessions") or []:
            if sess.get("busy") and sess.get("id"):
                busy.add(str(sess["id"]))
        for sess in data.get("pinned") or []:
            if sess.get("busy") and sess.get("id"):
                busy.add(str(sess["id"]))
        for proj in data.get("projects") or []:
            for sess in proj.get("sessions") or []:
                if sess.get("busy") and sess.get("id"):
                    busy.add(str(sess["id"]))
        return True, sorted(busy)
    except Exception:
        return False, []


def collect_busy_sessions(port: int, token: str) -> list[str]:
    ok, busy = fetch_busy_sessions(port, token)
    return busy if ok else []


def slot_is_idle(slot: dict, proxy_status: dict) -> bool:
    port = slot["port"]
    in_flight = (proxy_status.get("inFlightByPort") or {}).get(str(port), 0)
    upgrades = (proxy_status.get("upgradesByPort") or {}).get(str(port), 0)
    if in_flight != 0 or upgrades != 0:
        return False
    token = read_slot_token(slot["token_file"], slot.get("fallback_token_file"))
    # Prefer /api/state busy sessions over /api/ping.busy because /api/ping reports
    # busy=true whenever an idle workbench bash terminal shell is open.
    ok, busy = fetch_busy_sessions(port, token)
    if ok:
        return len(busy) == 0
    ping = query_ping(port, token)
    if ping is not None and ping.get("busy"):
        return False
    return True


def wait_slot_ready(slot: dict, timeout_s: float = 20.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        token = read_slot_token(slot["token_file"], None)
        if token and query_ping(slot["port"], token) is not None:
            return True
        time.sleep(0.2)
    return False


def perform_rollover(
    desired_id_file: Path,
    control_port: int,
    primary_slot: dict,
    standby_slot: dict,
    drain_wait_s: float = 3.0,
) -> int:
    desired = read_text(desired_id_file)
    if not desired:
        return 0

    slots = {"primary": primary_slot, "standby": standby_slot}

    # Check proxy control API
    try:
        st, proxy_status = http_json(f"http://127.0.0.1:{control_port}/_proxy/status", timeout=2.0)
        if st != 200:
            proxy_status = {}
    except Exception:
        proxy_status = {}

    # 1. Finish draining any old slot if it is now completely idle
    draining_info = proxy_status.get("draining")
    if draining_info and draining_info.get("slot") in slots:
        d_slot = slots[draining_info["slot"]]
        if unit_state(d_slot["unit"]) == "active":
            if slot_is_idle(d_slot, proxy_status):
                print(f"[freehand-rollover] Draining slot {d_slot['slot']} ({d_slot['unit']}) is now idle; stopping.", flush=True)
                subprocess.check_call(["systemctl", "stop", d_slot["unit"]], timeout=30)
                http_json(f"http://127.0.0.1:{control_port}/_proxy/clear-drain", method="POST", timeout=2.0)
            else:
                print(f"[freehand-rollover] Draining slot {d_slot['slot']} still busy; keeping alive.", flush=True)
        else:
            http_json(f"http://127.0.0.1:{control_port}/_proxy/clear-drain", method="POST", timeout=2.0)

    # Refresh states after potential drain stop
    p_active = unit_state(primary_slot["unit"]) == "active"
    s_active = unit_state(standby_slot["unit"]) == "active"

    if not p_active and not s_active:
        print(f"[freehand-rollover] Neither slot is active; starting {primary_slot['unit']}.", flush=True)
        subprocess.check_call(["systemctl", "start", primary_slot["unit"]], timeout=30)
        wait_slot_ready(primary_slot, 20.0)
        if proxy_status:
            http_json(
                f"http://127.0.0.1:{control_port}/_proxy/switch",
                method="POST",
                payload={
                    "activeSlot": "primary",
                    "activePort": primary_slot["port"],
                    "activeTokenFile": str(primary_slot["token_file"]),
                    "activeFallbackTokenFile": str(primary_slot["fallback_token_file"]),
                    "drainingPort": primary_slot["port"],
                },
                timeout=2.0,
            )
        return 0

    active_slot_name = (proxy_status.get("active") or {}).get("slot")
    if active_slot_name not in slots or unit_state(slots[active_slot_name]["unit"]) != "active":
        active_slot_name = "primary" if p_active else "standby"

    cur_slot = slots[active_slot_name]
    cur_running = read_text(cur_slot["running_id_file"])
    if cur_running == desired:
        # Heal proxy routing if proxy points to an inactive or mismatched slot (e.g. after reboot)
        proxy_active = proxy_status.get("active") or {}
        if proxy_status and (
            proxy_active.get("slot") != cur_slot["slot"]
            or proxy_active.get("port") != cur_slot["port"]
        ):
            if wait_slot_ready(cur_slot, 20.0):
                print(
                    f"[freehand-rollover] Reconciling proxy active slot "
                    f"{proxy_active.get('slot')}:{proxy_active.get('port')} -> {cur_slot['slot']}:{cur_slot['port']}.",
                    flush=True,
                )
                http_json(
                    f"http://127.0.0.1:{control_port}/_proxy/switch",
                    method="POST",
                    payload={
                        "activeSlot": cur_slot["slot"],
                        "activePort": cur_slot["port"],
                        "activeTokenFile": str(cur_slot["token_file"]),
                        "activeFallbackTokenFile": str(cur_slot["fallback_token_file"]),
                        "drainingPort": cur_slot["port"],
                    },
                    timeout=2.0,
                )
        # Also stop any leftover non-active slot if it's idle and not draining
        other_name = "standby" if active_slot_name == "primary" else "primary"
        other_slot = slots[other_name]
        if unit_state(other_slot["unit"]) == "active" and slot_is_idle(other_slot, proxy_status):
            print(f"[freehand-rollover] Stopping idle leftover slot {other_slot['unit']}.", flush=True)
            subprocess.check_call(["systemctl", "stop", other_slot["unit"]], timeout=30)
        return 0

    # Active slot is outdated -> roll over to the alternate slot!
    next_name = "standby" if active_slot_name == "primary" else "primary"
    next_slot = slots[next_name]
    print(f"[freehand-rollover] Rolling over {cur_slot['slot']} ({cur_slot['unit']}) -> {next_slot['slot']} ({next_slot['unit']})", flush=True)

    # If alternate slot was already started (e.g. wantedBy=multi-user.target during switch) with stale code, restart it first if it has no busy sessions
    if unit_state(next_slot["unit"]) == "active":
        if read_text(next_slot["running_id_file"]) != desired:
            if slot_is_idle(next_slot, proxy_status):
                subprocess.check_call(["systemctl", "restart", next_slot["unit"]], timeout=30)
            else:
                print(f"[freehand-rollover] Alternate slot {next_slot['unit']} is busy; deferring rollover.", flush=True)
                return 0
    else:
        subprocess.check_call(["systemctl", "start", next_slot["unit"]], timeout=30)

    if not wait_slot_ready(next_slot, 25.0):
        print(f"[freehand-rollover] New slot {next_slot['unit']} failed readiness check; aborting switch.", file=sys.stderr)
        return 1

    cur_token = read_slot_token(cur_slot["token_file"], cur_slot.get("fallback_token_file"))
    busy_sessions = collect_busy_sessions(cur_slot["port"], cur_token)

    if proxy_status:
        http_json(
            f"http://127.0.0.1:{control_port}/_proxy/switch",
            method="POST",
            payload={
                "activeSlot": next_slot["slot"],
                "activePort": next_slot["port"],
                "activeTokenFile": str(next_slot["token_file"]),
                "activeFallbackTokenFile": str(next_slot["fallback_token_file"]),
                "drainingSlot": cur_slot["slot"],
                "drainingPort": cur_slot["port"],
                "drainingTokenFile": str(cur_slot["token_file"]),
                "drainingFallbackTokenFile": str(cur_slot["fallback_token_file"]),
                "drainingBusySessions": busy_sessions,
            },
            timeout=3.0,
        )

    # Give quick active requests a brief window to finish cleanly before deciding to defer stop
    deadline = time.monotonic() + drain_wait_s
    while time.monotonic() < deadline:
        try:
            _, latest_status = http_json(f"http://127.0.0.1:{control_port}/_proxy/status", timeout=1.5)
        except Exception:
            latest_status = {}
        if slot_is_idle(cur_slot, latest_status):
            print(f"[freehand-rollover] Old slot {cur_slot['unit']} is idle; stopping cleanly.", flush=True)
            subprocess.check_call(["systemctl", "stop", cur_slot["unit"]], timeout=30)
            if proxy_status:
                http_json(f"http://127.0.0.1:{control_port}/_proxy/clear-drain", method="POST", timeout=2.0)
            return 0
        time.sleep(0.25)

    print(
        f"[freehand-rollover] Old slot {cur_slot['unit']} still has active session(s) ({busy_sessions}); "
        "leaving it running until idle (new requests already served by new slot).",
        flush=True,
    )
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description="Blue/Green zero-downtime rollover controller for Freehand Web")
    p.add_argument("--desired-id-file", default="/etc/freehand/desired-unit-id")
    p.add_argument("--control-port", type=int, default=18125)
    p.add_argument("--config-dir", default="/home/nixos/.config/freehand")
    p.add_argument("--primary-unit", default="freehand-web.service")
    p.add_argument("--primary-port", type=int, default=18123)
    p.add_argument("--standby-unit", default="freehand-web-standby.service")
    p.add_argument("--standby-port", type=int, default=18124)
    p.add_argument("--drain-wait-s", type=float, default=3.0)
    args = p.parse_args()

    cfg_dir = Path(args.config_dir)
    primary_slot = {
        "slot": "primary",
        "unit": args.primary_unit,
        "port": args.primary_port,
        "token_file": cfg_dir / "web-token-primary",
        "fallback_token_file": cfg_dir / "web-token",
        "running_id_file": cfg_dir / ".running-unit-id-primary",
    }
    standby_slot = {
        "slot": "standby",
        "unit": args.standby_unit,
        "port": args.standby_port,
        "token_file": cfg_dir / "web-token-standby",
        "fallback_token_file": cfg_dir / "web-token",
        "running_id_file": cfg_dir / ".running-unit-id-standby",
    }

    try:
        return perform_rollover(
            Path(args.desired_id_file),
            args.control_port,
            primary_slot,
            standby_slot,
            drain_wait_s=args.drain_wait_s,
        )
    except Exception as exc:
        print(f"[freehand-rollover] Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
