#!/usr/bin/env python3
"""Launch Windows Google Chrome invisibly via WSLInterop for agent-browser."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import re
import secrets
import signal
import subprocess
import sys

DEFAULT_POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
DEFAULT_PS1 = Path(__file__).resolve().with_name("agent-browser-win-chrome.ps1")
DEFAULT_DISTRO = "NixOS"

LINUX_ONLY_VALUE_FLAGS = {
    "--ozone-platform",
    "--ozone-platform-hint",
    "--display",
    "--use-gl",
    "--use-angle",
    "--password-store",
}

LINUX_ONLY_BARE_FLAGS = {
    "--enable-unsafe-swiftshader",
    "--disable-dev-shm-usage",
    "--use-mock-keychain",
    "--disable-setuid-sandbox",
    "--no-sandbox",
}


def normalize_proxy_bypass(raw: str) -> str:
    """Convert comma-separated bypass lists to Windows Chromium semicolon syntax."""
    items: list[str] = []
    for part in re.split(r"[,;]", raw):
        token = part.strip()
        if not token:
            continue
        if token == "::1":
            token = "[::1]"
        items.append(token)
    return ";".join(items)


def parse_launch_args(argv: list[str]) -> tuple[list[str], str | None]:
    """Filter Linux-only Chromium flags and extract --user-data-dir."""
    kept: list[str] = []
    user_data_dir: str | None = None
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--user-data-dir" and i + 1 < len(argv):
            user_data_dir = argv[i + 1]
            i += 2
            continue
        if arg.startswith("--user-data-dir="):
            user_data_dir = arg.split("=", 1)[1]
            i += 1
            continue
        if arg in LINUX_ONLY_BARE_FLAGS:
            i += 1
            continue
        if arg in LINUX_ONLY_VALUE_FLAGS and i + 1 < len(argv):
            i += 2
            continue
        if any(arg.startswith(flag + "=") for flag in LINUX_ONLY_VALUE_FLAGS):
            i += 1
            continue
        if arg == "--proxy-bypass-list" and i + 1 < len(argv):
            normalized = normalize_proxy_bypass(argv[i + 1])
            if normalized:
                kept.append(f"--proxy-bypass-list={normalized}")
            i += 2
            continue
        if arg.startswith("--proxy-bypass-list="):
            normalized = normalize_proxy_bypass(arg.split("=", 1)[1])
            if normalized:
                kept.append(f"--proxy-bypass-list={normalized}")
            i += 1
            continue
        kept.append(arg)
        i += 1
    return kept, user_data_dir


def _sanitize_segment(raw: str, fallback: str = "profile") -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]", "-", raw).strip(".-")
    return (cleaned or fallback)[:48]


def _session_profile_spec(session_name: str, linux_dir: str | None, copy_dtap: bool) -> dict[str, object]:
    """Build a persistent isolated Windows Chrome profile spec keyed by session name."""
    norm_session = session_name.strip()
    digest = hashlib.sha256(f"session:{norm_session}".encode("utf-8")).hexdigest()[:12]
    slug = _sanitize_segment(norm_session, fallback="default")
    return {
        "mode": "persistent",
        "profileSubdir": f"profiles\\session-{slug}-{digest}",
        "explicitWinProfileDir": None,
        "linuxDir": linux_dir,
        "cleanupTemp": False,
        "copyDtap": copy_dtap,
    }


def classify_profile_dir(raw_dir: str | None, session_name: str | None = None) -> dict[str, object]:
    """Map a Linux/WSL/Windows --user-data-dir to a Windows Chrome directory spec.

    When agent-browser supplies an auto-generated temp directory (`agent-browser-chrome-*`)
    or omits --user-data-dir, and `session_name` is provided, promote it to a persistent
    isolated Windows profile keyed by the session name so logins survive restarts without
    sharing cookies across parallel sessions.
    """
    if not raw_dir:
        if session_name and session_name.strip():
            return _session_profile_spec(session_name, linux_dir=None, copy_dtap=False)
        slug = f"ab-{os.getpid()}-{secrets.token_hex(4)}"
        return {
            "mode": "temp",
            "profileSubdir": f"tmp\\{slug}",
            "explicitWinProfileDir": None,
            "linuxDir": None,
            "cleanupTemp": True,
            "copyDtap": False,
        }

    if re.match(r"^[A-Za-z]:[\\/]", raw_dir):
        drive = raw_dir[0]
        win_norm = str(PureWindowsPath(raw_dir.replace("/", "\\")))
        rest = win_norm[2:].lstrip("\\").replace("\\", "/")
        linux_mount = f"/mnt/{drive.lower()}/{rest}" if rest else f"/mnt/{drive.lower()}"
        return {
            "mode": "persistent",
            "profileSubdir": None,
            "explicitWinProfileDir": win_norm,
            "linuxDir": linux_mount,
            "cleanupTemp": False,
            "copyDtap": False,
        }

    mnt_match = re.match(r"^/mnt/([A-Za-z])(?:/(.*))?$", raw_dir)
    if mnt_match:
        drive = mnt_match.group(1).upper()
        rest = (mnt_match.group(2) or "").strip("/").replace("/", "\\")
        win_path = f"{drive}:\\{rest}" if rest else f"{drive}:\\"
        return {
            "mode": "persistent",
            "profileSubdir": None,
            "explicitWinProfileDir": win_path,
            "linuxDir": os.path.normpath(raw_dir),
            "cleanupTemp": False,
            "copyDtap": False,
        }

    norm = os.path.normpath(os.path.abspath(raw_dir))
    base = Path(norm).name
    if base.startswith("agent-browser-chrome-"):
        if session_name and session_name.strip():
            return _session_profile_spec(session_name, linux_dir=norm, copy_dtap=True)
        slug = _sanitize_segment(base, fallback=f"ab-{os.getpid()}")
        return {
            "mode": "temp",
            "profileSubdir": f"tmp\\{slug}",
            "explicitWinProfileDir": None,
            "linuxDir": norm,
            "cleanupTemp": True,
            "copyDtap": True,
        }

    digest = hashlib.sha256(norm.encode("utf-8")).hexdigest()[:12]
    slug = _sanitize_segment(base, fallback="profile")
    return {
        "mode": "persistent",
        "profileSubdir": f"profiles\\{slug}-{digest}",
        "explicitWinProfileDir": None,
        "linuxDir": norm,
        "cleanupTemp": False,
        "copyDtap": True,
    }


def linux_to_unc_path(linux_path: str | Path, distro: str) -> str:
    path_str = os.path.normpath(os.path.abspath(str(linux_path)))
    return f"\\\\wsl.localhost\\{distro}" + path_str.replace("/", "\\")


def parse_dtap(b64_payload: str) -> str | None:
    try:
        text = base64.b64decode(b64_payload.strip(), validate=True).decode("utf-8")
    except Exception:
        return None
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if len(lines) < 2:
        return None
    port_str, ws_path = lines[0], lines[1]
    if not port_str.isdigit():
        return None
    port = int(port_str)
    if not (1 <= port <= 65535):
        return None
    if not ws_path.startswith("/devtools/"):
        return None
    return f"{port}\n{ws_path}\n"


def write_atomic(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    tmp.write_text(content, encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, path)


def check_interop(powershell_bin: Path, binfmt_entry: Path = Path("/proc/sys/fs/binfmt_misc/WSLInterop")) -> None:
    if not powershell_bin.is_file():
        raise RuntimeError(
            f"Windows PowerShell not found at {powershell_bin}. Is /mnt/c mounted?"
        )
    if not binfmt_entry.is_file():
        raise RuntimeError(
            "WSLInterop is missing; run 'sudo nixos-windows-autostart --ensure-interop' to restore it."
        )
    try:
        lines = binfmt_entry.read_text(encoding="utf-8", errors="replace").splitlines()
        first = lines[0].strip() if lines else ""
    except Exception as exc:
        raise RuntimeError(f"Could not read {binfmt_entry}: {exc}") from exc
    if first != "enabled":
        raise RuntimeError(
            f"WSLInterop is not enabled (state: {first!r}); run 'sudo nixos-windows-autostart --ensure-interop'."
        )


def run_wrapper(
    argv: list[str],
    *,
    powershell_bin: Path,
    ps1_script: Path,
    distro: str,
    chrome_path: str | None = None,
    skip_interop_check: bool = False,
) -> int:
    if not skip_interop_check:
        check_interop(powershell_bin)
    if not ps1_script.is_file():
        raise RuntimeError(f"PowerShell supervisor script not found: {ps1_script}")

    chrome_args, raw_user_data_dir = parse_launch_args(argv)
    ephemeral = os.environ.get("AGENT_BROWSER_EPHEMERAL", "").strip().lower() in ("1", "true", "yes")
    raw_session = os.environ.get("AGENT_BROWSER_SESSION", "").strip()
    effective_session = None if ephemeral else (raw_session or "default")
    profile = classify_profile_dir(raw_user_data_dir, session_name=effective_session)
    copy_dtap = bool(profile["copyDtap"])
    linux_dir_str = profile["linuxDir"]
    dtap_file = Path(str(linux_dir_str)) / "DevToolsActivePort" if (copy_dtap and linux_dir_str) else None

    if dtap_file is not None:
        dtap_file.parent.mkdir(parents=True, exist_ok=True)
        try:
            dtap_file.unlink()
        except FileNotFoundError:
            pass
        except OSError:
            pass

    payload = {
        "chromePath": chrome_path or "",
        "profileSubdir": profile["profileSubdir"],
        "explicitWinProfileDir": profile["explicitWinProfileDir"],
        "cleanupTemp": bool(profile["cleanupTemp"]),
        "args": chrome_args,
    }
    encoded_payload = base64.b64encode(
        json.dumps(payload, separators=(",", ":")).encode("utf-8")
    ).decode("ascii")

    is_ps1_native = str(ps1_script).endswith(".ps1")
    if is_ps1_native:
        unc_ps1 = linux_to_unc_path(ps1_script, distro)
        cmd = [
            str(powershell_bin),
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            unc_ps1,
        ]
    else:
        # Test hook: allows passing a mock executable as --powershell.
        cmd = [str(powershell_bin), str(ps1_script)]

    # Use a minimal environment so Linux proxy vars do not pollute PowerShell.
    env = {"PATH": "/run/current-system/sw/bin:/usr/bin:/bin"}
    if "HOME" in os.environ:
        env["HOME"] = os.environ["HOME"]

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=None,
        env=env,
        bufsize=0,
    )

    signaled = False
    stop_sent = False
    written_dtap: str | None = None
    reported_exit: int | None = None
    stdin_fd: int | None = proc.stdin.fileno() if proc.stdin is not None else None

    def request_stop_from_signal() -> None:
        nonlocal signaled, stop_sent
        signaled = True
        if stop_sent:
            return
        stop_sent = True
        fd = stdin_fd
        if fd is not None:
            try:
                os.write(fd, b"STOP\n")
            except OSError:
                pass

    def request_stop() -> None:
        nonlocal stop_sent, stdin_fd
        fd = stdin_fd
        stdin_fd = None
        if not stop_sent and fd is not None:
            stop_sent = True
            try:
                os.write(fd, b"STOP\n")
            except OSError:
                pass
        if proc.stdin is not None and not proc.stdin.closed:
            try:
                proc.stdin.close()
            except (OSError, ValueError):
                pass

    def _on_signal(_signum: int, _frame: object) -> None:
        request_stop_from_signal()

    prev_handlers: dict[int, object] = {}
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        try:
            prev_handlers[sig] = signal.getsignal(sig)
            signal.signal(sig, _on_signal)
        except (OSError, ValueError):
            pass

    try:
        assert proc.stdin is not None and proc.stdout is not None
        proc.stdin.write((encoded_payload + "\n").encode("ascii"))
        proc.stdin.flush()

        while True:
            raw_line = proc.stdout.readline()
            if not raw_line:
                break
            line = raw_line.decode("utf-8", errors="replace").strip()
            if line.startswith("DTAP "):
                dtap_text = parse_dtap(line[5:])
                if dtap_text is not None:
                    if dtap_file is not None:
                        write_atomic(dtap_file, dtap_text)
                        written_dtap = dtap_text
                    port_str, ws_path = dtap_text.splitlines()[0], dtap_text.splitlines()[1]
                    sys.stderr.write(f"DevTools listening on ws://127.0.0.1:{port_str}{ws_path}\n")
                    sys.stderr.flush()
            elif line.startswith("EXIT "):
                try:
                    reported_exit = int(line[5:].strip())
                except ValueError:
                    reported_exit = None
            elif line.startswith("READY "):
                continue

        proc_rc = proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc_rc = proc.wait(timeout=5)
    finally:
        for sig, handler in prev_handlers.items():
            try:
                signal.signal(sig, handler)
            except (OSError, ValueError):
                pass
        request_stop()
        if proc.stdout is not None and not proc.stdout.closed:
            try:
                proc.stdout.close()
            except (OSError, ValueError):
                pass
        if dtap_file is not None and written_dtap is not None:
            try:
                if dtap_file.is_file() and dtap_file.read_text(encoding="utf-8") == written_dtap:
                    dtap_file.unlink()
            except OSError:
                pass

    if signaled:
        return 0
    if reported_exit is not None:
        return reported_exit
    return proc_rc


WRAPPER_VALUE_FLAGS = {
    "--ab-win-ps1",
    "--ab-win-powershell",
    "--ab-win-distro",
    "--ab-win-chrome-path",
}


def _split_wrapper_and_chrome_args(argv: list[str]) -> tuple[list[str], list[str]]:
    """Split wrapper-only flags (leading --ab-win-*) from Chromium arguments."""
    wrapper_args: list[str] = []
    i = 0
    while i < len(argv):
        token = argv[i]
        if token == "--":
            return wrapper_args, argv[i + 1 :]
        if token.startswith("--ab-win-"):
            wrapper_args.append(token)
            if token in WRAPPER_VALUE_FLAGS and i + 1 < len(argv):
                wrapper_args.append(argv[i + 1])
                i += 2
            else:
                i += 1
            continue
        break
    return wrapper_args, argv[i:]


def main(argv: list[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    wrapper_argv, chrome_argv = _split_wrapper_and_chrome_args(raw_argv)

    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--ab-win-ps1", default=str(DEFAULT_PS1))
    parser.add_argument("--ab-win-powershell", default=os.environ.get("AGENT_BROWSER_WIN_POWERSHELL", DEFAULT_POWERSHELL))
    parser.add_argument("--ab-win-distro", default=os.environ.get("WSL_DISTRO_NAME") or DEFAULT_DISTRO)
    parser.add_argument("--ab-win-chrome-path", default=os.environ.get("AGENT_BROWSER_WIN_CHROME_PATH") or None)
    parser.add_argument("--ab-win-skip-interop-check", action="store_true")
    opts = parser.parse_args(wrapper_argv)

    try:
        return run_wrapper(
            chrome_argv,
            powershell_bin=Path(opts.ab_win_powershell),
            ps1_script=Path(opts.ab_win_ps1),
            distro=opts.ab_win_distro,
            chrome_path=opts.ab_win_chrome_path,
            skip_interop_check=opts.ab_win_skip_interop_check,
        )
    except Exception as exc:
        sys.stderr.write(f"agent-browser-win-chrome: {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
