#!/usr/bin/env python3
# Prime Agent Event Notifier
# Listens to Prime Agent daemon's roster_subscribe push stream and fires sound / phone alerts
# when any session transitions from 'working' to 'idle'.

import os
import sys
import time
import json
import asyncio
import subprocess
import urllib.request
import urllib.parse
from pathlib import Path

CONFIG_PATH = Path.home() / ".prime" / "agent" / "notifications.json"

DEFAULT_CONFIG = {
    "sound": {
        "enabled": True,
        "systemSound": True,
        "windowsToast": True,
        "soundFile": "C:\\Windows\\Media\\Windows Notify System Generic.wav"
    },
    "phone": {
        "enabled": False,
        "provider": "ntfy",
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

def load_config():
    if CONFIG_PATH.exists():
        try:
            with open(CONFIG_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
                cfg = dict(DEFAULT_CONFIG)
                cfg["sound"] = {**DEFAULT_CONFIG["sound"], **data.get("sound", {})}
                cfg["phone"] = {**DEFAULT_CONFIG["phone"], **data.get("phone", {})}
                cfg["phone"]["ntfy"] = {**DEFAULT_CONFIG["phone"]["ntfy"], **data.get("phone", {}).get("ntfy", {})}
                cfg["phone"]["telegram"] = {**DEFAULT_CONFIG["phone"]["telegram"], **data.get("phone", {}).get("telegram", {})}
                cfg["minDurationSeconds"] = data.get("minDurationSeconds", DEFAULT_CONFIG["minDurationSeconds"])
                return cfg
        except Exception:
            pass
    return DEFAULT_CONFIG

def get_daemon_socket_path():
    uid = os.getuid()
    sock = Path(f"/tmp/prime-agent-{uid}/daemon.sock")
    if sock.exists():
        return str(sock)
    env_sock = os.environ.get("PRIME_AGENT_DAEMON_SOCKET")
    if env_sock and Path(env_sock).exists():
        return env_sock
    return None

def play_windows_sound_and_toast(title, body, sound_file=None, play_sound=True, show_toast=True):
    powershell_commands = []
    
    if play_sound:
        sf = sound_file or "C:\\Windows\\Media\\Windows Notify System Generic.wav"
        escaped_sf = sf.replace("'", "''")
        powershell_commands.append(f"(New-Object Media.SoundPlayer '{escaped_sf}').Play()")
    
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
            "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Prime Agent').Show($toast)"
        )
        powershell_commands.append(toast_script)
    
    if powershell_commands:
        full_cmd = "; ".join(powershell_commands)
        try:
            subprocess.Popen(["powershell.exe", "-NoProfile", "-Command", full_cmd],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception:
            pass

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
            return response.status == 200
    except Exception:
        return False

def send_telegram(cfg, html_text):
    token = cfg["phone"]["telegram"].get("botToken", "").strip()
    chat_id = cfg["phone"]["telegram"].get("chatId", "").strip()
    if not token or not chat_id:
        return False
    url = f"https://api.telegram.org/bot{token}/sendMessage"
    payload = {
        "chat_id": chat_id,
        "text": html_text,
        "parse_mode": "HTML"
    }
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST")
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=5) as response:
            return response.status == 200
    except Exception:
        return False

def get_last_assistant_text(session_file):
    if not session_file or not os.path.exists(session_file):
        return ""
    try:
        with open(session_file, "r", encoding="utf-8") as f:
            lines = [line.strip() for line in f if line.strip()]
        for line in reversed(lines):
            entry = json.loads(line)
            if entry.get("type") == "message" and entry.get("message", {}).get("role") == "assistant":
                content = entry["message"].get("content", [])
                texts = []
                if isinstance(content, list):
                    for part in content:
                        if isinstance(part, dict) and part.get("type") == "text":
                            texts.append(part.get("text", ""))
                elif isinstance(content, str):
                    texts.append(content)
                res = "".join(texts).strip()
                if res:
                    return res
    except Exception:
        pass
    return ""

def format_duration(seconds):
    sec = int(round(seconds))
    if sec < 60:
        return f"{sec}с"
    m = sec // 60
    rem = sec % 60
    return f"{m}м {rem}с"

def notify_session_done(summary, duration):
    cfg = load_config()
    min_dur = cfg.get("minDurationSeconds", 1)
    if duration < min_dur:
        return

    name = summary.get("sessionName") or summary.get("firstMessage") or summary.get("id") or "Без названия"
    if len(name) > 60:
        name = name[:57] + "..."

    session_file = summary.get("sessionFile")
    dur_str = format_duration(duration)
    
    last_text = get_last_assistant_text(session_file)
    preview = (last_text[:250] + "...") if len(last_text) > 250 else last_text
    
    # 1. Local Sound and Toast
    sound_cfg = cfg.get("sound", {})
    if sound_cfg.get("enabled", True):
        play_windows_sound_and_toast(
            title=f"Prime Agent [{name}]",
            body=f"Чат завершил работу ({dur_str})",
            sound_file=sound_cfg.get("soundFile"),
            play_sound=sound_cfg.get("systemSound", True),
            show_toast=sound_cfg.get("windowsToast", True)
        )
    
    # 2. Phone notifications
    phone_cfg = cfg.get("phone", {})
    if phone_cfg.get("enabled", False):
        prov = phone_cfg.get("provider", "ntfy")
        
        # Plain text for ntfy
        plain_body = f"Чат \"{name}\" завершил работу ({dur_str})"
        if preview:
            plain_body += f"\n\n{preview}"
        
        # HTML text for telegram
        safe_name = name.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        safe_preview = preview.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        tg_body = (
            f"🤖 <b>Prime Agent: Чат завершил работу!</b>\n"
            f"💬 <b>Чат:</b> <code>{safe_name}</code>\n"
            f"⏱ <b>Время работы:</b> {dur_str}"
        )
        if safe_preview:
            tg_body += f"\n\n<b>Итог:</b>\n{safe_preview}"
        
        if prov in ("ntfy", "both"):
            send_ntfy(cfg, f"Prime Agent: {name}", plain_body)
        if prov in ("telegram", "both"):
            send_telegram(cfg, tg_body)

async def run_event_loop():
    active_states = {}

    while True:
        sock_path = get_daemon_socket_path()
        if not sock_path:
            await asyncio.sleep(2)
            continue
        
        try:
            reader, writer = await asyncio.open_unix_connection(sock_path)
            # Read daemon_hello
            _ = await reader.readline()

            # Subscribe to roster events
            sub_id = f"sub_{int(time.time()*1000)}"
            cmd = {
                "type": "command",
                "id": sub_id,
                "protocol": {"name": "prime-agent.daemon", "version": 7},
                "clientId": "daemon-client:event_notifier",
                "command": {"type": "roster_subscribe", "id": sub_id}
            }
            writer.write(json.dumps(cmd).encode("utf-8") + b"\n")
            await writer.drain()

            init_resp = await reader.readline()
            init_data = json.loads(init_resp.decode("utf-8"))
            if init_data.get("success"):
                roster = init_data.get("data", {}).get("roster", [])
                now = time.time()
                for agent in roster:
                    aid = agent.get("agentId")
                    summary = agent.get("summary", {})
                    is_working = (agent.get("status") == "running") or (summary.get("activity") == "working")
                    active_states[aid] = {
                        "is_working": is_working,
                        "start_time": now if is_working else None,
                        "summary": summary
                    }

            print("Prime Agent Event Notifier: push event stream active", flush=True)

            while True:
                line = await reader.readline()
                if not line:
                    break
                
                try:
                    event = json.loads(line.decode("utf-8"))
                except Exception:
                    continue
                
                if event.get("type") == "roster_update":
                    changed_list = event.get("changed", [])
                    now = time.time()
                    for item in changed_list:
                        aid = item.get("agentId")
                        summary = item.get("summary", {})
                        status = item.get("status")
                        activity = summary.get("activity")
                        
                        is_working = (status == "running") or (activity == "working")
                        prev = active_states.get(aid)

                        if prev is None:
                            active_states[aid] = {
                                "is_working": is_working,
                                "start_time": now if is_working else None,
                                "summary": summary
                            }
                        else:
                            was_working = prev["is_working"]
                            if was_working and not is_working:
                                # TRANSITION TO IDLE
                                start_t = prev.get("start_time") or now
                                duration = now - start_t
                                prev["is_working"] = False
                                prev["start_time"] = None
                                prev["summary"] = summary
                                try:
                                    notify_session_done(summary, duration)
                                except Exception as e:
                                    print(f"Notification error: {e}", file=sys.stderr)
                            elif not was_working and is_working:
                                prev["is_working"] = True
                                prev["start_time"] = now
                                prev["summary"] = summary
                            else:
                                prev["summary"] = summary

        except (ConnectionRefusedError, FileNotFoundError, BrokenPipeError, ConnectionResetError):
            await asyncio.sleep(2)
        except Exception as e:
            print(f"Event loop exception: {e}", file=sys.stderr)
            await asyncio.sleep(2)

def main():
    if "--test" in sys.argv:
        print("Testing Prime Agent notification...")
        test_summary = {
            "id": "test-id",
            "sessionName": "Тестовый чат",
            "sessionFile": None
        }
        notify_session_done(test_summary, duration=5.0)
        print("Test complete. Check sound, Windows Toast, and mobile device.")
        return

    asyncio.run(run_event_loop())

if __name__ == "__main__":
    main()
