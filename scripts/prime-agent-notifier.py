#!/usr/bin/env python3
# Prime Agent & Pi Inotify Event Notifier
# Uses Linux kernel inotify (pure event-driven, zero polling, zero CPU when idle)
# to detect when any Prime Agent or Pi/OptChat chat completes an assistant turn.

import os
import sys
import time
import json
import struct
import select
import ctypes
import shutil
import subprocess
import traceback
import urllib.request
import urllib.parse
from pathlib import Path

if "SSL_CERT_FILE" not in os.environ:
    for ca_path in ("/etc/ssl/certs/ca-bundle.crt", "/etc/ssl/certs/ca-certificates.crt"):
        if os.path.exists(ca_path):
            os.environ["SSL_CERT_FILE"] = ca_path
            break

CONFIG_PATHS = [
    Path.home() / ".pi" / "agent" / "notifications.json",
    Path.home() / ".prime" / "agent" / "notifications.json",
]

SESSION_ROOTS = [
    Path.home() / ".prime" / "agent" / "sessions",
    Path.home() / ".pi" / "agent" / "sessions",
]

DEFAULT_CONFIG = {
    "sound": {
        "enabled": True,
        "systemSound": True,
        "windowsToast": True,
        "soundFile": "C:\\Windows\\Media\\Windows Notify System Generic.wav"
    },
    "phone": {
        "enabled": False,
        "provider": "telegram",
        "ntfy": {
            "topic": "",
            "server": "https://ntfy.sh",
            "priority": "default"
        },
        "telegram": {
            "botToken": "",
            "chatId": ""
        }
    },
    "minDurationSeconds": 1
}

libc = ctypes.CDLL(None)
IN_MODIFY = 0x00000002
IN_MOVED_TO = 0x00000080
IN_CREATE = 0x00000100
IN_ISDIR = 0x40000000
IN_IGNORED = 0x00008000

def get_powershell_executable():
    which_ps = shutil.which("powershell.exe")
    if which_ps and os.path.exists(which_ps):
        return which_ps
    for candidate in [
        "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
        "/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0/powershell.exe",
        "/mnt/c/Windows/system32/WindowsPowerShell/v1.0/powershell.exe",
        "/mnt/c/WINDOWS/system32/WindowsPowerShell/v1.0/powershell.exe",
    ]:
        if os.path.exists(candidate):
            return candidate
    for match in Path("/mnt").glob("*/[Ww][Ii][Nn][Dd][Oo][Ww][Ss]/[Ss][Yy][Ss][Tt][Ee][Mm]32/[Ww][Ii][Nn][Dd][Oo][Ww][Ss][Pp][Oo][Ww][Ee][Rr][Ss][Hh][Ee][Ll][Ll]/v1.0/powershell.exe"):
        if match.exists():
            return str(match)
    return "powershell.exe"

def get_env_fallback():
    env_file = Path.home() / "prime-tg" / ".env"
    creds = {}
    if env_file.exists():
        try:
            with open(env_file, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line.startswith("TELEGRAM_BOT_TOKEN="):
                        creds["token"] = line.split("=", 1)[1].strip().strip('"').strip("'")
                    elif line.startswith("SUPERGROUP_CHAT_ID="):
                        creds["chat_id"] = line.split("=", 1)[1].strip().strip('"').strip("'")
                    elif line.startswith("OWNER_TELEGRAM_USER_ID=") and "chat_id" not in creds:
                        creds["chat_id"] = line.split("=", 1)[1].strip().strip('"').strip("'")
        except Exception:
            pass
    return creds

def load_config():
    for p in CONFIG_PATHS:
        if p.exists():
            try:
                with open(p, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    cfg = dict(DEFAULT_CONFIG)
                    cfg["sound"] = {**DEFAULT_CONFIG["sound"], **data.get("sound", {})}
                    cfg["phone"] = {**DEFAULT_CONFIG["phone"], **data.get("phone", {})}
                    cfg["phone"]["ntfy"] = {**DEFAULT_CONFIG["phone"]["ntfy"], **data.get("phone", {}).get("ntfy", {})}
                    cfg["phone"]["telegram"] = {**DEFAULT_CONFIG["phone"]["telegram"], **data.get("phone", {}).get("telegram", {})}
                    cfg["minDurationSeconds"] = data.get("minDurationSeconds", DEFAULT_CONFIG["minDurationSeconds"])

                    fb = get_env_fallback()
                    if not cfg["phone"]["telegram"].get("botToken") and fb.get("token"):
                        cfg["phone"]["telegram"]["botToken"] = fb["token"]
                    if not cfg["phone"]["telegram"].get("chatId") and fb.get("chat_id"):
                        cfg["phone"]["telegram"]["chatId"] = fb["chat_id"]

                    return cfg
            except Exception as e:
                print(f"Error loading config {p}: {e}", file=sys.stderr)
    return DEFAULT_CONFIG

def play_windows_sound_and_toast(title, body, sound_file=None, play_sound=True, show_toast=True):
    powershell_commands = []
    
    if show_toast:
        safe_title = title.replace("'", "''").replace("\n", " ")
        safe_body = body.replace("'", "''").replace("\n", " ")
        toast_script = (
            "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; "
            "$template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); "
            "$textNodes = $template.GetElementsByTagName('text'); "
            f"$textNodes.Item(0).InnerText = '{safe_title}'; "
            f"$textNodes.Item(1).InnerText = '{safe_body}'; "
            "$toast = [Windows.UI.Notifications.ToastNotification]::new($template); "
            "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('OptChat Agent').Show($toast)"
        )
        powershell_commands.append(toast_script)

    if play_sound:
        sf = sound_file or "C:\\Windows\\Media\\Windows Notify System Generic.wav"
        escaped_sf = sf.replace("'", "''")
        powershell_commands.append(f"(New-Object Media.SoundPlayer '{escaped_sf}').PlaySync()")

    if powershell_commands:
        full_cmd = "; ".join(powershell_commands)
        ps_bin = get_powershell_executable()
        try:
            p = subprocess.Popen([ps_bin, "-NoProfile", "-Command", full_cmd],
                                 stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            _, err = p.communicate()
            if p.returncode != 0 and err:
                print(f"PowerShell notification error (code {p.returncode}): {err.decode('utf-8', errors='ignore')}", file=sys.stderr, flush=True)
            else:
                print(f"PowerShell notification executed successfully via {ps_bin}", flush=True)
        except Exception as e:
            print(f"Failed to launch PowerShell executable ({ps_bin}): {e}", file=sys.stderr, flush=True)

def send_ntfy(cfg, title, body):
    topic = cfg["phone"]["ntfy"].get("topic", "").strip()
    if not topic:
        return False
    server = cfg["phone"]["ntfy"].get("server", "https://ntfy.sh").strip().rstrip("/")
    priority = cfg["phone"]["ntfy"].get("priority", "default")
    url = f"{server}/{topic}"
    req = urllib.request.Request(url, data=body.encode("utf-8"), method="POST")
    req.add_header("Title", title.encode("utf-8", "replace").decode("latin1"))
    req.add_header("Priority", priority)
    req.add_header("Tags", "robot,white_check_mark")
    try:
        with urllib.request.urlopen(req, timeout=5) as response:
            if response.status == 200:
                print(f"[ntfy] Notification sent successfully to topic {topic}", flush=True)
                return True
            print(f"[ntfy] Unexpected response status: {response.status}", file=sys.stderr, flush=True)
            return False
    except Exception as e:
        print(f"[ntfy] send error: {e}", file=sys.stderr, flush=True)
        return False

def send_telegram(cfg, html_text):
    token = cfg["phone"]["telegram"].get("botToken", "").strip()
    raw_chat_id = cfg["phone"]["telegram"].get("chatId", "").strip()
    if not token or not raw_chat_id:
        return False
    chat_ids = [c.strip() for c in str(raw_chat_id).split(",") if c.strip()]
    success = False
    for cid in chat_ids:
        url = f"https://api.telegram.org/bot{token}/sendMessage"
        payload = {
            "chat_id": cid,
            "text": html_text,
            "parse_mode": "HTML"
        }
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(url, data=data, method="POST")
        req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=5) as response:
                if response.status == 200:
                    success = True
        except Exception as e:
            print(f"Telegram send error to {cid}: {e}", file=sys.stderr, flush=True)
    return success

def extract_session_name(filepath):
    session_name = None
    first_user_msg = None
    try:
        with open(filepath, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                    if entry.get("type") == "session_info" and entry.get("name"):
                        session_name = entry.get("name")
                    elif entry.get("type") == "message" and first_user_msg is None:
                        msg = entry.get("message", {})
                        if msg.get("role") == "user":
                            content = msg.get("content", [])
                            if isinstance(content, list):
                                texts = [p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text"]
                                first_user_msg = "".join(texts).strip()
                            elif isinstance(content, str):
                                first_user_msg = content.strip()
                    if session_name and first_user_msg:
                        break
                except Exception:
                    pass
    except Exception:
        pass
    return session_name or first_user_msg or Path(filepath).stem

def notify_turn_done(filepath, assistant_msg):
    cfg = load_config()
    content = assistant_msg.get("content", [])
    texts = []
    if isinstance(content, list):
        for part in content:
            if isinstance(part, dict) and part.get("type") == "text":
                texts.append(part.get("text", ""))
    elif isinstance(content, str):
        texts.append(content)
    full_text = "".join(texts).strip()
    preview = (full_text[:350] + "...") if len(full_text) > 350 else full_text

    raw_name = extract_session_name(filepath)
    name = (raw_name[:57] + "...") if len(raw_name) > 60 else raw_name

    # 1. Local Sound and Toast
    sound_cfg = cfg.get("sound", {})
    if sound_cfg.get("enabled", True):
        play_windows_sound_and_toast(
            title=f"Агент [{name}]",
            body="Чат ответил и ожидает ввода",
            sound_file=sound_cfg.get("soundFile"),
            play_sound=sound_cfg.get("systemSound", True),
            show_toast=sound_cfg.get("windowsToast", True)
        )

    # 2. Phone notifications
    phone_cfg = cfg.get("phone", {})
    if phone_cfg.get("enabled", False):
        prov = phone_cfg.get("provider", "telegram")
        
        plain_body = f"Чат \"{name}\" завершил ответ!"
        if preview:
            plain_body += f"\n\n{preview}"
        
        safe_name = name.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        safe_preview = preview.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        tg_body = (
            f"🤖 <b>Ответ готов!</b>\n"
            f"💬 <b>Чат:</b> <code>{safe_name}</code>"
        )
        if safe_preview:
            tg_body += f"\n\n<b>Итог:</b>\n{safe_preview}"
        
        if prov in ("ntfy", "both"):
            send_ntfy(cfg, f"Агент: {name}", plain_body)
        if prov in ("telegram", "both"):
            send_telegram(cfg, tg_body)

def run_inotify_loop():
    fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
    if fd < 0:
        raise OSError("Failed to initialize inotify")

    wd_to_dir = {}
    file_offsets = {}

    def watch_directory(d: Path):
        try:
            d.mkdir(parents=True, exist_ok=True)
            wd = libc.inotify_add_watch(fd, str(d).encode("utf-8"), IN_MODIFY | IN_CREATE | IN_MOVED_TO)
            if wd >= 0:
                wd_to_dir[wd] = d
                for p in d.glob("*.jsonl"):
                    try:
                        file_offsets[str(p)] = p.stat().st_size
                    except Exception:
                        pass
                return wd
        except Exception as e:
            print(f"Error watching {d}: {e}", file=sys.stderr, flush=True)
        return -1

    for root in SESSION_ROOTS:
        watch_directory(root)
        if root.exists():
            for sub in root.iterdir():
                if sub.is_dir():
                    watch_directory(sub)

    ps_exec = get_powershell_executable()
    print(f"Agent Inotify Notifier: watching {len(wd_to_dir)} directories ({len(file_offsets)} sessions initialized, powershell: {ps_exec})", flush=True)

    while True:
        try:
            r, _, _ = select.select([fd], [], [])
            if not r:
                continue

            event_data = os.read(fd, 16384)
            offset = 0
            modified_files = set()

            while offset + 16 <= len(event_data):
                wd_val, mask, cookie, name_len = struct.unpack_from("iIII", event_data, offset)
                offset += 16
                name_bytes = event_data[offset:offset + name_len]
                offset += name_len
                filename = name_bytes.rstrip(b"\x00").decode("utf-8", errors="ignore")

                dir_path = wd_to_dir.get(wd_val)
                if not dir_path:
                    continue

                if mask & IN_IGNORED:
                    wd_to_dir.pop(wd_val, None)
                    continue

                full_path = dir_path / filename

                if (mask & IN_ISDIR) and (mask & (IN_CREATE | IN_MOVED_TO)):
                    if full_path.is_dir():
                        watch_directory(full_path)
                    continue

                if filename.endswith(".jsonl"):
                    modified_files.add(full_path)

            for filepath in modified_files:
                if not filepath.exists():
                    continue

                path_str = str(filepath)
                prev_offset = file_offsets.get(path_str, 0)
                try:
                    current_size = filepath.stat().st_size
                except Exception:
                    continue

                if current_size <= prev_offset:
                    continue

                new_lines = []
                try:
                    with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
                        f.seek(prev_offset)
                        new_text = f.read()
                        file_offsets[path_str] = f.tell()
                        new_lines = new_text.splitlines()
                except Exception:
                    continue

                for line in new_lines:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        entry = json.loads(line)
                        if entry.get("type") == "message":
                            msg = entry.get("message", {})
                            if msg.get("role") == "assistant":
                                stop_reason = msg.get("stopReason")
                                if stop_reason and stop_reason not in ("toolUse", "aborted"):
                                    print(f"[{filepath.name}] Assistant finished turn (stopReason: {stop_reason})", flush=True)
                                    notify_turn_done(filepath, msg)
                    except Exception as e:
                        pass

        except Exception as e:
            print(f"Inotify loop error: {e}", file=sys.stderr, flush=True)
            time.sleep(1)

def main():
    if "--test" in sys.argv:
        print("Testing Agent notification...")
        test_msg = {
            "role": "assistant",
            "content": [{"type": "text", "text": "Тестовое оповещение: ответ готов!"}]
        }
        notify_turn_done(Path.home() / ".pi" / "agent" / "sessions" / "test.jsonl", test_msg)
        print("Test complete. Check sound, Windows Toast, and mobile device.")
        return

    run_inotify_loop()

if __name__ == "__main__":
    main()
