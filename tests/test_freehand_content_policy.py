import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PATCH_SCRIPT = ROOT / "pkgs" / "freehand-content-policy-continue.py"


def _pkg_version_key(pkg_dir: Path) -> tuple[int, ...]:
    store_name = pkg_dir.parents[3].name
    m = re.search(r"-freehand-ai-([0-9]+(?:\.[0-9]+)*)$", store_name)
    return tuple(int(part) for part in m.group(1).split(".")) if m else ()


def find_installed_freehand_pkg() -> Path | None:
    cur_py = f"python{sys.version_info.major}.{sys.version_info.minor}"
    candidates = [
        p
        for p in Path("/nix/store").glob("*-freehand-ai-*/lib/python*/site-packages/freehand")
        if (p / "runtime" / "agent.py").is_file()
    ]
    if not candidates:
        return None
    candidates.sort(
        key=lambda p: (p.parents[1].name == cur_py, _pkg_version_key(p), str(p)),
        reverse=True,
    )
    return candidates[0]


class FreehandContentPolicyContinueTests(unittest.TestCase):
    def test_patch_script_on_synthetic_agent_fixture(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            agent_py = Path(tmpdir) / "agent.py"
            agent_py.write_text(
                'import re\n'
                'USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded"\n'
                'def f():\n'
                '    try:\n'
                '        pass\n'
                '    except Exception:\n'
                '        if True:\n'
                '            if True:\n'
                '                if exc.status < 500 or err.code in NON_RETRYABLE_CODES or _compaction.overflow(err) or attempt == limit:\n'
                '                    raise\n'
                '            except StreamFailure as exc:\n'
                '                self._check_cancel()\n'
                '                last = ModelError(429 if exc.code == USAGE_LIMIT_CODE else 200, exc.body)\n'
                '                if (exc.code in NON_RETRYABLE_CODES or image_input_error(exc.body) or _compaction.overflow(last)\n'
                '                        or (self.edited_pending and last.rejects_transcript_edit())):\n'
                '                    raise last from None\n'
                '        start_turn = self.meta["turn"]\n'
                '        empty_replies = 0\n'
                '        progress = _progress.Reminder() if self.cfg.get("progress_updates") is True else None\n'
                '        overflow_compacted = False\n'
                '                if exc.code == USAGE_LIMIT_CODE:\n'
                '                    return "stopped_usage_limit", ("Usage limit reached on your ChatGPT plan (or on Freehand\'s share "\n'
                '                                                   f"of it). Manage usage: {_auth.USAGE_URL}")\n'
                '            self.edited_pending = False      # the API accepted what we sent\n',
                encoding="utf-8",
            )
            res = subprocess.run(
                [sys.executable, str(PATCH_SCRIPT), str(agent_py)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            patched = agent_py.read_text(encoding="utf-8")
            self.assertIn("is_content_policy_other", patched)
            self.assertNotIn("MAX_CONTENT_POLICY_OTHER_CONTINUES", patched)

    def test_patch_script_and_unbounded_auto_continue_behavior(self):
        fh_pkg = find_installed_freehand_pkg()
        if fh_pkg is None:
            self.skipTest("freehand-ai not present in /nix/store during isolated build")

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            pkg_copy = tmp / "freehand"
            shutil.copytree(fh_pkg, pkg_copy)
            for p in [pkg_copy, *pkg_copy.rglob("*")]:
                p.chmod(p.stat().st_mode | 0o200)
            agent_py = pkg_copy / "runtime" / "agent.py"

            # Installed /nix/store/freehand-ai is already patched during Nix build;
            # only run PATCH_SCRIPT when testing against an unpatched copy.
            agent_text = agent_py.read_text(encoding="utf-8")
            if "def is_content_policy_other(" not in agent_text:
                res = subprocess.run(
                    [sys.executable, str(PATCH_SCRIPT), str(agent_py)],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(res.returncode, 0, res.stderr)

            sess_dir = tmp / "sess_ok"
            sess_dir.mkdir()
            (sess_dir / "config.json").write_text(json.dumps({
                "provider": "openai-chat",
                "api_base": "http://127.0.0.1:8317/v1",
                "model": "gemini-4-hydrogen",
                "status_line": False,
            }))
            (sess_dir / "prompt.md").write_text("System prompt")

            runner = f"""
import json, sys
from pathlib import Path
sys.path.insert(0, {json.dumps(str(tmp))})

from freehand.runtime import agent as ag
from freehand.runtime import providers

assert ag.is_content_policy_other('AI Studio ended generation for content policy: OTHER: blocked')
assert not ag.is_content_policy_other('content_policy_violation')

# 1. Verify StreamFailure with content policy OTHER auto-continues beyond 4 attempts (7 cuts -> recovers on 8th)
a = ag.Agent(Path({json.dumps(str(sess_dir))}))
a.log_to_stderr = False
a.start()
a._sleep = lambda _s: None
a.items = [a.provider.user([{{"type": "input_text", "text": "Initial prompt"}}])]

calls = []
class FakeProvider:
    name = "openai-chat"
    api_key_env = "EASYCLIPROXY_API_KEY"
    api_base = "http://127.0.0.1:8317/v1"
    def user(self, parts):
        return {{"role": "user", "content": "".join(p.get("text", "") for p in parts)}}
    def add_note(self, agent, text):
        agent.items.append({{"role": "user", "content": text}})
    def open_calls(self, items):
        return []
    def send(self, agent, token, kind):
        calls.append([dict(m) for m in agent.items])
        if len(calls) <= 7:
            raise providers.StreamFailure(
                "upstream_error",
                json.dumps({{"error": {{"message": "Internal server error: AI Studio ended generation for content policy: OTHER: blocked", "code": "upstream_error"}}}}),
            )
        return {{"status": "completed", "output": [{{"type": "message", "content": [{{"type": "output_text", "text": "Recovered cleanly"}}]}}], "usage": {{}}}}
    def digest(self, resp, keep_reasoning):
        return [{{"role": "assistant", "content": "Recovered cleanly"}}], [], "Recovered cleanly"

a.provider = FakeProvider()
status, reply = a.run_turn(interactive=True)
assert status == "replied", f"Expected replied, got {{status}}: {{reply}}"
assert reply == "Recovered cleanly"
assert len(calls) == 8, f"Expected 8 calls, got {{len(calls)}}"
assert calls[0] == [{{"role": "user", "content": "Initial prompt"}}]
assert calls[-1] == [{{"role": "user", "content": "Initial prompt"}}] + [{{"role": "user", "content": "Продолжай"}}] * 7

# 2. Verify cancellation still interrupts unbounded auto-continue cleanly
sess_cancel = Path({json.dumps(str(tmp / 'sess_cancel'))})
sess_cancel.mkdir()
(sess_cancel / "config.json").write_text((Path({json.dumps(str(sess_dir))}) / "config.json").read_text())
(sess_cancel / "prompt.md").write_text("System prompt")
b = ag.Agent(sess_cancel)
b.log_to_stderr = False
b.start()
b.items = [b.provider.user([{{"type": "input_text", "text": "Initial prompt"}}])]
cancel_calls = 0
class CancelProvider(FakeProvider):
    def send(self, agent, token, kind):
        global cancel_calls
        cancel_calls += 1
        if cancel_calls >= 3:
            b._cancel.set()
        raise providers.StreamFailure(
            "upstream_error",
            json.dumps({{"error": {{"message": "AI Studio ended generation for content policy: OTHER: blocked", "code": "upstream_error"}}}}),
        )
b.provider = CancelProvider()
try:
    b.run_turn(interactive=True)
    raise AssertionError("Expected Cancelled")
except ag.Cancelled:
    pass
assert cancel_calls == 3
"""
            res = subprocess.run([sys.executable, "-c", runner], capture_output=True, text=True, check=False)
            self.assertEqual(res.returncode, 0, res.stderr + "\n" + res.stdout)


if __name__ == "__main__":
    unittest.main()
