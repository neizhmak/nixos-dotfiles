import functools
import json
import re
import shutil
import site
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PATCH_SCRIPT = ROOT / "pkgs" / "freehand-web-history-trim.py"


def find_installed_freehand_wrapped() -> tuple[Path | None, Path | None]:
    for pkg in sorted(Path("/nix/store").glob("*-freehand-ai-*/lib/python3.12/site-packages/freehand")):
        wrapped = pkg.parents[3] / "bin" / ".freehand-wrapped"
        if (pkg / "control.py").is_file() and (pkg / "server.py").is_file() and wrapped.is_file():
            return pkg, wrapped
    return None, None


class FreehandWebHistoryTrimTests(unittest.TestCase):
    def test_graceful_skip_when_upstream_version_changes(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            pkg = Path(tmpdir)
            (pkg / "control.py").write_text("def history(d):\n    return []\n", encoding="utf-8")
            (pkg / "server.py").write_text("from freehand.control import history\n", encoding="utf-8")

            # Strict on 0.1.5 fails loudly
            res_strict = subprocess.run(
                [sys.executable, str(PATCH_SCRIPT), str(pkg), "--version", "0.1.5"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res_strict.returncode, 0)

            # Future upstream version skips cleanly without breaking build
            res_future = subprocess.run(
                [sys.executable, str(PATCH_SCRIPT), str(pkg), "--version", "0.2.0"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_future.returncode, 0, res_future.stderr)
            self.assertIn("Skipping temporary web-history-trim patch", res_future.stdout)

    def test_web_history_trims_old_tools_without_affecting_model_or_default_history(self):
        fh_pkg, wrapped = find_installed_freehand_wrapped()
        if fh_pkg is None or wrapped is None:
            self.skipTest("freehand-ai not present in /nix/store during isolated build")

        wrapped_text = wrapped.read_text(encoding="utf-8")
        py_interp = wrapped_text.splitlines()[0].lstrip("#!").strip()
        extra_paths = re.findall(r"'(/nix/store/[^']+site-packages)'", wrapped_text)

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            pkg_copy = tmp / "freehand"
            shutil.copytree(fh_pkg, pkg_copy)
            for p in [pkg_copy, *pkg_copy.rglob("*")]:
                p.chmod(p.stat().st_mode | 0o200)

            # Patch is idempotent and applies cleanly
            res = subprocess.run(
                [sys.executable, str(PATCH_SCRIPT), str(pkg_copy), "--version", "0.1.5"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            res2 = subprocess.run(
                [sys.executable, str(PATCH_SCRIPT), str(pkg_copy), "--version", "0.1.5"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res2.returncode, 0, res2.stderr)

            sess = tmp / "sess"
            (sess / "log" / "outputs").mkdir(parents=True)
            (sess / ".state").mkdir(parents=True)
            transcript_orig = {"items": [{"role": "user", "content": "stay untouched"}]}
            (sess / "transcript.json").write_text(json.dumps(transcript_orig), encoding="utf-8")

            journal_rows = []
            ts = 1797000000.0
            for turn in range(1, 151):
                if turn in (1, 80, 145):
                    journal_rows.append({"ts": ts, "turn": turn, "kind": "user", "text": f"User msg {turn}", "images": 0})
                    ts += 1
                journal_rows.append({"ts": ts, "turn": turn, "kind": "reasoning", "text": f"Thought {turn}"})
                journal_rows.append({"ts": ts, "turn": turn, "kind": "assistant", "text": f"Step reply {turn}"})
                out_file = sess / "log" / "outputs" / f"t{turn:03d}_c1.txt"
                out_file.write_text(f"$ echo {turn}\n" + ("X" * 8000), encoding="utf-8")
                journal_rows.append({
                    "ts": ts, "turn": turn, "kind": "tool_call", "tool": "bash",
                    "args": json.dumps({"command": f"echo {turn}"}),
                })
                journal_rows.append({
                    "ts": ts + 0.5, "turn": turn, "kind": "tool_result", "tool": "bash",
                    "exit_code": 0, "killed": False, "duration_s": 0.5, "chars": 8000, "output": str(out_file),
                })
                if turn in (79, 144, 150):
                    journal_rows.append({"ts": ts + 0.6, "turn": turn, "kind": "assistant", "text": f"Final reply {turn}"})
                    journal_rows.append({"ts": ts + 0.7, "turn": turn, "kind": "turn_end", "status": "replied", "summary": ""})
                ts += 2.0

            (sess / "log" / "journal.jsonl").write_text(
                "\n".join(json.dumps(r, ensure_ascii=False) for r in journal_rows) + "\n",
                encoding="utf-8",
            )

            runner = f"""
import functools, json, os, site, sys
from pathlib import Path
sys.path.insert(0, {json.dumps(str(tmp))})
functools.reduce(lambda k, p: site.addsitedir(p, k), {json.dumps(extra_paths)}, site._init_pathinfo())

from freehand import control

d = Path({json.dumps(str(sess))})
full_hist = control.history(d)
os.environ["FREEHAND_WEB_HISTORY_TAIL"] = "40"
os.environ["FREEHAND_WEB_FULL_TOOLS"] = "5"
web_hist = control.web_history(d)

full_bytes = len(json.dumps(full_hist, ensure_ascii=False).encode("utf-8"))
web_bytes = len(json.dumps(web_hist, ensure_ascii=False).encode("utf-8"))

assert web_bytes < full_bytes * 0.15, f"Expected massive reduction: full={{full_bytes}}, web={{web_bytes}}"

# 1. All user messages and rewind indices 'n' preserved identically
full_users = [(e.get("n"), e.get("text")) for e in full_hist if e["type"] == "user"]
web_users = [(e.get("n"), e.get("text")) for e in web_hist if e["type"] == "user"]
assert full_users == web_users == [(0, "User msg 1"), (1, "User msg 80"), (2, "User msg 145")]

# 2. Final replies of earlier turns preserved; thoughts omitted in web view
web_texts = [e.get("text") for e in web_hist if e["type"] == "assistant"]
assert "Final reply 79" in web_texts and "Final reply 144" in web_texts and "Final reply 150" in web_texts
assert not any(e["type"] == "thought" for e in web_hist)
assert any(e["type"] == "thought" for e in full_hist)

# 3. Only last 5 tools keep full output; earlier tail tools show omitted notice with file path
web_tools = [e for e in web_hist if e["type"] == "tool"]
assert len(web_tools) > 5
for t in web_tools[:-5]:
    assert "output omitted in web view for speed" in t["output"]
for t in web_tools[-5:]:
    assert "X" * 100 in t["output"]

# 4. Transcript on disk untouched
assert json.loads((d / "transcript.json").read_text(encoding="utf-8")) == {json.dumps(transcript_orig)}
"""
            run_res = subprocess.run([py_interp, "-c", runner], capture_output=True, text=True, check=False)
            self.assertEqual(run_res.returncode, 0, run_res.stderr + "\n" + run_res.stdout)


if __name__ == "__main__":
    unittest.main()
