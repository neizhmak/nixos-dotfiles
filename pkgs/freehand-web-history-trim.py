#!/usr/bin/env python3
"""Temporary workaround for upstream Freehand (0.1.5) slow web session loading.

Upstreams loads and renders the entire session history (every tool output and intermediate step)
on every GET /api/sessions/<id>. This patch adds a web-only trimmed view (preserving all user
messages/indices, final replies, compaction/change notes, and full recent tail + tool outputs)
without modifying agent.py, transcript.json, journal.jsonl, export.py, or default control.history().
"""
import argparse
from pathlib import Path

CONTROL_ANCHOR = '''def history(d: Path) -> list[dict[str, Any]]:
    """The session so far as the events an interface shows, from its journal. "at" is when each happened, where the
    journal says: how long a turn took is read from it."""'''

CONTROL_OLD_BODY = '''def history(d: Path) -> list[dict[str, Any]]:
    """The session so far as the events an interface shows, from its journal. "at" is when each happened, where the
    journal says: how long a turn took is read from it."""
    out: list[dict[str, Any]] = []
    asked = 0
    # the images sent with each message, stored in order: matched to the messages by when they were sent (a rewound
    # message keeps its images in the folder, so counting the messages shown would go wrong after a rewind)
    stored = iter(export.stored_images(d))
    pictures: dict[Any, list[str]] = {}
    for ev in export.journal(d):
        if ev.get("kind") == "user" and int(ev.get("images") or 0):
            pictures[ev.get("ts")] = [p.name for p in (next(stored, None) for _ in range(int(ev["images"]))) if p]
    for e in export.timeline(d):
        k = e["kind"]
        if k == "user":
            entry = {"type": "user", "text": e["text"], "queued": bool(e.get("queued")), "images": e.get("images", 0),
                     "at": e.get("ts"), "pictures": pictures.get(e.get("ts"), [])}
            if not e.get("queued"):
                entry["n"] = asked               # which of the person's messages this is: what a rewind names
                asked += 1
            out.append(entry)
        elif k == "shared":
            out.append({"type": "shared", "text": clip(e["text"])})
        elif k == "assistant":
            out.append({"type": "assistant", "text": e["text"], "at": e.get("ts")})
        elif k == "reasoning":
            out.append({"type": "thought", "text": e["text"], "at": e.get("ts")})
        elif k == "finish":
            out.append({"type": "finish", "summary": e["summary"], "at": e.get("ts")})
        elif k == "edit":
            keys = ("tokens_before", "tokens_after_est", "before", "after", "viewed", "images_before", "images_after")
            out.append(edit_event({key: e.get(key) for key in keys}, bool(e.get("you"))))
        elif k in ("compaction", "compaction_failed"):
            out.append({"type": "compaction", "note": ui.compaction_note(e)})
        elif k == "interrupt":
            if out and out[-1]["type"] == "assistant":
                out[-1]["cut"] = True                    # what the model was writing when it was stopped
            out.append({"type": "interrupt", "at": e.get("ts")})
        elif k == "refusal":
            out.append({"type": "turn_end", "status": "stopped_refusal", "summary": ""})
        elif k == "turn_end":
            out.append({"type": "turn_end", "status": e["status"], "summary": e["summary"], "at": e.get("ts")})
        elif k == "changes":
            out.append({"type": "changes", "files": e["files"], "commit": e.get("commit"), "to": e.get("to")})
        elif k in ("bash", "apply_patch", "view_image"):
            r = e.get("result") or {}
            args = e["args"] if "_truncated" not in e["args"] else {"command": e["args"]["_truncated"]}
            entry = {"type": "tool", "name": k, "args": args, "done": bool(r), "ok": True, "status": "",
                     "at": r.get("ts")}
            if k == "bash" and r:
                took = f"{float(r.get('duration_s') or 0):.1f}s"
                ok = r.get("exit_code") == 0 and not r.get("killed")
                entry.update(output=clip(export.bash_output(e).rstrip("\\n")), ok=ok,
                             status=(f"killed after {took}" if r.get("killed") else took if ok
                                     else f"exit {r.get('exit_code')} · {took}"))
            elif not r:
                entry.update(ok=False, status="stopped" if e.get("stopped") else "no result")
            out.append(entry)
    return out'''

CONTROL_NEW_BODY = '''def _env_int(name: str, default: int) -> int:
    try:
        v = int(os.environ.get(name, ""))
        return v if v > 0 else default
    except ValueError:
        return default


def web_history(d: Path) -> list[dict[str, Any]]:
    """Trimmed history for the web UI only (never touches transcript/model context)."""
    return history(
        d,
        tail_events=_env_int("FREEHAND_WEB_HISTORY_TAIL", 240),
        full_tools=_env_int("FREEHAND_WEB_FULL_TOOLS", 40),
        include_thoughts=False,
    )


def history(
    d: Path,
    *,
    tail_events: int | None = None,
    full_tools: int | None = None,
    include_thoughts: bool = True,
) -> list[dict[str, Any]]:
    """The session so far as the events an interface shows, from its journal. "at" is when each happened, where the
    journal says: how long a turn took is read from it."""
    out: list[dict[str, Any]] = []
    asked = 0
    # the images sent with each message, stored in order: matched to the messages by when they were sent (a rewound
    # message keeps its images in the folder, so counting the messages shown would go wrong after a rewind)
    stored = iter(export.stored_images(d))
    pictures: dict[Any, list[str]] = {}
    for ev in export.journal(d):
        if ev.get("kind") == "user" and int(ev.get("images") or 0):
            pictures[ev.get("ts")] = [p.name for p in (next(stored, None) for _ in range(int(ev["images"]))) if p]

    entries = list(export.timeline(d))
    tail_start = max(0, len(entries) - tail_events) if tail_events is not None and len(entries) > tail_events else 0
    full_tool_set: set[int] | None = None
    if full_tools is not None:
        tool_indices = [
            idx for idx in range(tail_start, len(entries))
            if entries[idx].get("kind") in ("bash", "apply_patch", "view_image")
        ]
        full_tool_set = set(tool_indices[-full_tools:]) if full_tools > 0 else set()

    omitted_tools = 0
    omitted_steps = 0
    notice_added = False

    for idx, e in enumerate(entries):
        k = e["kind"]
        in_tail = idx >= tail_start
        if tail_start > 0 and in_tail and not notice_added and (omitted_tools or omitted_steps):
            out.append({
                "type": "compaction",
                "note": (f"Web view trimmed {omitted_tools} earlier tool calls and "
                         f"{omitted_steps} intermediate steps for fast loading; use /export for the full session."),
            })
            notice_added = True

        if k == "user":
            entry = {"type": "user", "text": e["text"], "queued": bool(e.get("queued")), "images": e.get("images", 0),
                     "at": e.get("ts"), "pictures": pictures.get(e.get("ts"), [])}
            if not e.get("queued"):
                entry["n"] = asked               # which of the person's messages this is: what a rewind names
                asked += 1
            out.append(entry)
        elif k == "shared":
            if in_tail:
                out.append({"type": "shared", "text": clip(e["text"])})
            else:
                omitted_steps += 1
        elif k == "assistant":
            nxt_kind = entries[idx + 1]["kind"] if idx + 1 < len(entries) else None
            nxt_queued = entries[idx + 1].get("queued") if idx + 1 < len(entries) else False
            is_final_reply = (
                nxt_kind is None
                or (nxt_kind == "user" and not nxt_queued)
                or nxt_kind in ("turn_end", "finish", "interrupt", "refusal")
            )
            if in_tail or is_final_reply:
                out.append({"type": "assistant", "text": e["text"], "at": e.get("ts")})
            else:
                omitted_steps += 1
        elif k == "reasoning":
            if include_thoughts and in_tail:
                out.append({"type": "thought", "text": e["text"], "at": e.get("ts")})
            elif not in_tail:
                omitted_steps += 1
        elif k == "finish":
            out.append({"type": "finish", "summary": e["summary"], "at": e.get("ts")})
        elif k == "edit":
            if in_tail:
                keys = ("tokens_before", "tokens_after_est", "before", "after", "viewed", "images_before", "images_after")
                out.append(edit_event({key: e.get(key) for key in keys}, bool(e.get("you"))))
            else:
                omitted_steps += 1
        elif k in ("compaction", "compaction_failed"):
            out.append({"type": "compaction", "note": ui.compaction_note(e)})
        elif k == "interrupt":
            if out and out[-1]["type"] == "assistant":
                out[-1]["cut"] = True                    # what the model was writing when it was stopped
            out.append({"type": "interrupt", "at": e.get("ts")})
        elif k == "refusal":
            out.append({"type": "turn_end", "status": "stopped_refusal", "summary": ""})
        elif k == "turn_end":
            out.append({"type": "turn_end", "status": e["status"], "summary": e["summary"], "at": e.get("ts")})
        elif k == "changes":
            out.append({"type": "changes", "files": e["files"], "commit": e.get("commit"), "to": e.get("to")})
        elif k in ("bash", "apply_patch", "view_image"):
            if not in_tail:
                omitted_tools += 1
                continue
            r = e.get("result") or {}
            args = e["args"] if "_truncated" not in e["args"] else {"command": e["args"]["_truncated"]}
            entry = {"type": "tool", "name": k, "args": args, "done": bool(r), "ok": True, "status": "",
                     "at": r.get("ts")}
            if k == "bash" and r:
                took = f"{float(r.get('duration_s') or 0):.1f}s"
                ok = r.get("exit_code") == 0 and not r.get("killed")
                if full_tool_set is None or idx in full_tool_set:
                    output_text = clip(export.bash_output(e).rstrip("\\n"))
                else:
                    chars = int(r.get("chars") or 0)
                    output_text = f"(output omitted in web view for speed: {chars:,} chars; full log: {r.get('output') or 'n/a'})"
                entry.update(output=output_text, ok=ok,
                             status=(f"killed after {took}" if r.get("killed") else took if ok
                                     else f"exit {r.get('exit_code')} · {took}"))
            elif not r:
                entry.update(ok=False, status="stopped" if e.get("stopped") else "no result")
            out.append(entry)
    return out'''

CONTROL_WATCH_OLD = "                    shown = history(self.dir)"
CONTROL_WATCH_NEW = "                    shown = web_history(self.dir)"

SERVER_IMPORT_OLD = "from freehand.control import IMAGES_MAX, ControlError, Controller, history"
SERVER_IMPORT_NEW = "from freehand.control import IMAGES_MAX, ControlError, Controller, history, web_history"

SERVER_GET_OLD = '            self.json({"state": c.state(), "history": history(c.dir),'
SERVER_GET_NEW = '            self.json({"state": c.state(), "history": web_history(c.dir),'

SERVER_REWIND_OLD = '                return {**done, "pictures": pictures, "state": c.state(), "history": history(c.dir)}'
SERVER_REWIND_NEW = '                return {**done, "pictures": pictures, "state": c.state(), "history": web_history(c.dir)}'


def patch_freehand(pkg_dir: Path, strict: bool = True) -> bool:
    control_p = pkg_dir / "control.py"
    server_p = pkg_dir / "server.py"
    c_text = control_p.read_text(encoding="utf-8")
    s_text = server_p.read_text(encoding="utf-8")

    if "def web_history(" in c_text and "web_history(c.dir)" in s_text:
        print(f"Already patched {pkg_dir}")
        return True

    missing = []
    for name, haystack, needle in [
        ("control.history", c_text, CONTROL_OLD_BODY),
        ("control.watch", c_text, CONTROL_WATCH_OLD),
        ("server.import", s_text, SERVER_IMPORT_OLD),
        ("server.get", s_text, SERVER_GET_OLD),
        ("server.rewind", s_text, SERVER_REWIND_OLD),
    ]:
        if needle not in haystack:
            missing.append(name)

    if missing:
        msg = f"Anchors not found ({', '.join(missing)}) in {pkg_dir}; upstream may have fixed/changed web history."
        if strict:
            raise AssertionError(msg)
        print("Skipping temporary web-history-trim patch:", msg)
        return False

    if "import os\n" not in c_text and "\nimport os\n" not in c_text:
        c_text = c_text.replace("import json\n", "import json\nimport os\n", 1)

    c_text = c_text.replace(CONTROL_OLD_BODY, CONTROL_NEW_BODY, 1)
    c_text = c_text.replace(CONTROL_WATCH_OLD, CONTROL_WATCH_NEW, 1)

    s_text = s_text.replace(SERVER_IMPORT_OLD, SERVER_IMPORT_NEW, 1)
    s_text = s_text.replace(SERVER_GET_OLD, SERVER_GET_NEW, 1)
    s_text = s_text.replace(SERVER_REWIND_OLD, SERVER_REWIND_NEW, 1)

    control_p.write_text(c_text, encoding="utf-8")
    server_p.write_text(s_text, encoding="utf-8")
    print(f"Patched {pkg_dir}")
    return True


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("pkg_dir", type=Path)
    parser.add_argument("--version", default="0.1.5")
    parser.add_argument("--strict", action="store_true")
    args = parser.parse_args()
    strict = args.strict or args.version == "0.1.5"
    patch_freehand(args.pkg_dir, strict=strict)


if __name__ == "__main__":
    main()
