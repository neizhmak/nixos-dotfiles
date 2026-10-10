#!/usr/bin/env python3
"""Apply the Nix-generated WSL boot task. Check never writes to Windows or binfmt."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys

# Only this small loader appears on the Windows command line. Sources travel on
# stdin, so a large installer cannot exceed CreateProcess's command-line limit.
LOADER = r"""$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false);try{$raw=[Console]::In.ReadToEnd().Trim();$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($raw))|ConvertFrom-Json;$b=[Text.Encoding]::UTF8.GetBytes([string]$p.Sources.Installer);$s=[Security.Cryptography.SHA256]::Create();try{$h=-join($s.ComputeHash($b)|%{$_.ToString('x2')})}finally{$s.Dispose()};if($h -cne [string]$p.Hashes.Installer){throw 'Installer transport hash mismatch'};&([ScriptBlock]::Create([string]$p.Sources.Installer)) -PacketBase64 $raw}catch{[Console]::Error.WriteLine($_.Exception.Message);exit 1}"""


def report_error(message: str, code: int = 1) -> int:
    print(json.dumps({"Matches": False, "Error": message, "ColdBootTested": False}))
    return code


def interop_state(repair: bool = False) -> dict[str, object]:
    """Never clear other rules or replace a disabled/foreign WSLInterop rule."""
    root = Path("/proc/sys/fs/binfmt_misc")
    status = root / "status"
    entry = root / "WSLInterop"
    if not status.is_file() or status.read_text().strip() != "enabled":
        raise RuntimeError("binfmt_misc is absent or globally disabled; refusing to mount or enable it")
    if entry.exists():
        lines = entry.read_text().splitlines()
        values = {line.split(" ", 1)[0]: line.split(" ", 1)[1] for line in lines[1:] if " " in line}
        interpreter = Path(values.get("interpreter", ""))
        if (not lines or lines[0] != "enabled" or values.get("magic") != "4d5a"
                or values.get("offset") != "0" or set(values.get("flags:", "")) != {"P", "F"}
                or interpreter.resolve() != Path("/init")):
            raise RuntimeError("Existing WSLInterop is disabled or differs from MZ /init PF; refusing to replace it")
        return {"WSLInterop": "ready", "Changed": False}
    if not repair:
        raise RuntimeError("WSLInterop is missing; run sudo nixos-windows-autostart --ensure-interop")
    if os.geteuid() != 0:
        raise RuntimeError("Missing WSLInterop needs explicit Linux root repair; run sudo nixos-windows-autostart --ensure-interop")
    if not os.access("/init", os.X_OK):
        raise RuntimeError("WSL /init is absent; refusing to register an interpreter")
    try:
        # PF matches the native WSL rule. There is intentionally no unregister,
        # global status write, mount, service restart, or shutdown operation.
        (root / "register").write_text(":WSLInterop:M::MZ::/init:PF\n")
    except OSError:
        # Another distro/session may have raced to register it. Accept only an
        # exact equivalent rule, not a random replacement or a disabled rule.
        if not entry.exists():
            raise
    interop_state(False)
    return {"WSLInterop": "ready", "Changed": True}


def powershell_path() -> Path:
    # Use the native Windows PowerShell executable, never a PATH command shim.
    for drive in ("/mnt/c",):
        candidate = Path(drive) / "Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
        if candidate.is_file():
            return candidate
    raise RuntimeError("Native Windows PowerShell was not found under /mnt/c; use standard WSL automounts")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="read-only owner/task/payload check (default)")
    mode.add_argument("--apply", action="store_true", help="reconcile; may request one Windows UAC approval")
    mode.add_argument("--ensure-interop", action="store_true", help="Linux root: add only a missing native MZ handler; do not launch Windows")
    parser.add_argument("--no-elevate", action="store_true", help="never show UAC; report pending if approval is needed")
    parser.add_argument("--existing-only", action="store_true", help="do not create a missing task (for noninteractive activation)")
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--installer", type=Path, required=True)
    parser.add_argument("--runner", type=Path, required=True)
    parser.add_argument("--elevator", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.ensure_interop:
            print(json.dumps(interop_state(True)))
            return 0
        # Check is strictly read-only. Explicit apply can repair ONLY a missing
        # handler if already root. A configured boot oneshot does the same.
        interop_state(repair=args.apply and os.geteuid() == 0)
        socket = os.environ.get("WSL_INTEROP", "")
        if not socket or not Path(socket).exists() or not stat.S_ISSOCK(Path(socket).stat().st_mode):
            raise RuntimeError("No live invoking-owner WSL_INTEROP socket; use an owner WSL desktop session (sudo must preserve WSL_INTEROP)")
        config = json.loads(args.manifest.read_text(encoding="utf-8"))
        if config.get("Distribution") != os.environ.get("WSL_DISTRO_NAME"):
            raise RuntimeError("Configured distro differs from the invoking WSL_DISTRO_NAME; refusing to change another distribution's task")
        sources = {"Installer": args.installer.read_text(encoding="utf-8"),
                   "Runner": args.runner.read_text(encoding="utf-8"),
                   "Elevator": args.elevator.read_text(encoding="utf-8")}
        hashes = {name: hashlib.sha256(text.encode("utf-8")).hexdigest() for name, text in sources.items()}
        # Public runtime identity, plus a separate immutable installer generation.
        # Task action itself uses a stable managed runner path, so source-only
        # changes need no task policy update or UAC.
        runtime_spec = {"Config": config, "Runner": hashes["Runner"]}
        hashes["Bundle"] = hashlib.sha256(json.dumps(runtime_spec, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        hashes["Bootstrap"] = hashlib.sha256((hashes["Installer"] + hashes["Elevator"]).encode()).hexdigest()
        packet = {"Version": 1, "Config": config, "Sources": sources, "Hashes": hashes,
                  "Mode": "apply" if args.apply else "check",
                  "NoElevate": args.no_elevate, "ExistingOnly": args.existing_only}
        payload = base64.b64encode(json.dumps(packet, ensure_ascii=True, separators=(",", ":")).encode("utf-8"))
        command = base64.b64encode(LOADER.encode("utf-16-le")).decode("ascii")
        ps = powershell_path()
        result = subprocess.run(
            [str(ps), "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", command],
            input=payload, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            timeout=45 if args.no_elevate or not args.apply else 600, check=False,
        )
        # All transport and task output is public metadata. No credential input
        # or app/auth files are read, logged, copied, or passed to Windows.
        if result.stdout:
            sys.stdout.write(result.stdout.decode("utf-8-sig", errors="replace"))
        if result.stderr:
            sys.stderr.write(result.stderr.decode("utf-8-sig", errors="replace"))
        return result.returncode
    except subprocess.TimeoutExpired:
        return report_error("Windows task reconciliation timed out. It may have applied; rerun --check before retrying.", 2)
    except (OSError, ValueError, RuntimeError) as exc:
        return report_error(str(exc))


if __name__ == "__main__":
    raise SystemExit(main())
