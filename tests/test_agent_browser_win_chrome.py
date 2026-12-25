import base64
import importlib.util
import io
import json
from pathlib import Path
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr

ROOT = Path(__file__).resolve().parent.parent
WRAPPER_PY = ROOT / "scripts" / "wsl" / "agent-browser-win-chrome.py"
SUPERVISOR_PS1 = ROOT / "scripts" / "wsl" / "agent-browser-win-chrome.ps1"

SPEC = importlib.util.spec_from_file_location("agent_browser_win_chrome", WRAPPER_PY)
assert SPEC is not None and SPEC.loader is not None
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)

MOCK_PS_CAPTURE = r"""#!{python}
import base64, json, pathlib, sys
raw = sys.stdin.readline().strip()
cfg = json.loads(base64.b64decode(raw).decode("utf-8"))
pathlib.Path({captured!r}).write_text(json.dumps(cfg), encoding="utf-8")
sys.stdout.write('READY {{"sid":0,"pid":1234}}\n')
sys.stdout.flush()
dtap = base64.b64encode(b"41234\n/devtools/browser/mock-1\n").decode("ascii")
sys.stdout.write(f"DTAP {{dtap}}\n")
sys.stdout.flush()
sys.stdout.write("EXIT {exit_code}\n")
sys.stdout.flush()
"""

MOCK_PS_SIGTERM = r"""#!{python}
import base64, pathlib, sys
sys.stdin.readline()
pathlib.Path({ready!r}).write_text("1", encoding="utf-8")
sys.stdout.write('READY {{"sid":0,"pid":99}}\n')
sys.stdout.flush()
dtap = base64.b64encode(b"42222\n/devtools/browser/mock-sig\n").decode("ascii")
sys.stdout.write(f"DTAP {{dtap}}\n")
sys.stdout.flush()
line = sys.stdin.readline()
pathlib.Path({stop!r}).write_text(line.strip(), encoding="utf-8")
sys.stdout.write("EXIT 0\n")
sys.stdout.flush()
"""


class AgentBrowserWinChromeTests(unittest.TestCase):
    def test_normalize_proxy_bypass(self):
        self.assertEqual(
            MOD.normalize_proxy_bypass("localhost, 127.0.0.1, ::1"),
            "localhost;127.0.0.1;[::1]",
        )
        self.assertEqual(
            MOD.normalize_proxy_bypass("localhost;;*.local,[::1], "),
            "localhost;*.local;[::1]",
        )

    def test_split_wrapper_and_chrome_args(self):
        wrapper_args, chrome_args = MOD._split_wrapper_and_chrome_args([
            "--ab-win-distro", "NixOS",
            "--ab-win-skip-interop-check",
            "--user-data-dir=/tmp/prof",
            "--remote-debugging-port=0",
        ])
        self.assertEqual(wrapper_args, ["--ab-win-distro", "NixOS", "--ab-win-skip-interop-check"])
        self.assertEqual(chrome_args, ["--user-data-dir=/tmp/prof", "--remote-debugging-port=0"])

    def test_parse_launch_args_filters_linux_flags(self):
        kept, user_dir = MOD.parse_launch_args([
            "--remote-debugging-port=0",
            "--ozone-platform=x11",
            "--ozone-platform-hint",
            "auto",
            "--display=:99",
            "--use-gl",
            "angle",
            "--use-angle=swiftshader",
            "--enable-unsafe-swiftshader",
            "--disable-dev-shm-usage",
            "--password-store=basic",
            "--use-mock-keychain",
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--proxy-bypass-list=localhost,127.0.0.1,::1",
            "--user-data-dir=/home/nixos/.config/agent-browser/profiles/agent-b",
            "--disable-blink-features=AutomationControlled",
            "--proxy-server=http://127.0.0.1:10809",
        ])
        self.assertEqual(user_dir, "/home/nixos/.config/agent-browser/profiles/agent-b")
        self.assertEqual(
            kept,
            [
                "--remote-debugging-port=0",
                "--proxy-bypass-list=localhost;127.0.0.1;[::1]",
                "--disable-blink-features=AutomationControlled",
                "--proxy-server=http://127.0.0.1:10809",
            ],
        )

    def test_parse_launch_args_split_user_data_dir(self):
        kept, user_dir = MOD.parse_launch_args([
            "--user-data-dir",
            "/tmp/agent-browser-chrome-1234",
            "--proxy-bypass-list",
            "localhost,::1",
        ])
        self.assertEqual(user_dir, "/tmp/agent-browser-chrome-1234")
        self.assertEqual(kept, ["--proxy-bypass-list=localhost;[::1]"])

    def test_classify_profile_dir(self):
        temp_none = MOD.classify_profile_dir(None)
        self.assertEqual(temp_none["mode"], "temp")
        self.assertTrue(temp_none["cleanupTemp"])
        self.assertFalse(temp_none["copyDtap"])
        self.assertTrue(str(temp_none["profileSubdir"]).startswith("tmp\\ab-"))

        temp_ab = MOD.classify_profile_dir("/tmp/agent-browser-chrome-abc-123")
        self.assertEqual(temp_ab["mode"], "temp")
        self.assertTrue(temp_ab["cleanupTemp"])
        self.assertTrue(temp_ab["copyDtap"])
        self.assertEqual(temp_ab["profileSubdir"], "tmp\\agent-browser-chrome-abc-123")

        prof_a = MOD.classify_profile_dir("/home/nixos/.config/agent-browser/profiles/agent-b")
        prof_b = MOD.classify_profile_dir("/home/nixos/.config/agent-browser/profiles/agent-b/")
        self.assertEqual(prof_a["mode"], "persistent")
        self.assertFalse(prof_a["cleanupTemp"])
        self.assertTrue(prof_a["copyDtap"])
        self.assertEqual(prof_a["profileSubdir"], prof_b["profileSubdir"])
        self.assertTrue(str(prof_a["profileSubdir"]).startswith("profiles\\agent-b-"))

        win_explicit = MOD.classify_profile_dir(r"C:\Users\User\MyProfile")
        self.assertEqual(win_explicit["explicitWinProfileDir"], r"C:\Users\User\MyProfile")
        self.assertFalse(win_explicit["cleanupTemp"])
        self.assertFalse(win_explicit["copyDtap"])

        mnt_path = MOD.classify_profile_dir("/mnt/c/Users/User/AppData/Local/TestProf")
        self.assertEqual(mnt_path["explicitWinProfileDir"], r"C:\Users\User\AppData\Local\TestProf")
        self.assertFalse(mnt_path["copyDtap"])

    def test_linux_to_unc_and_parse_dtap(self):
        self.assertEqual(
            MOD.linux_to_unc_path("/nix/store/abc/script.ps1", "NixOS"),
            r"\\wsl.localhost\NixOS\nix\store\abc\script.ps1",
        )
        valid = base64.b64encode(b"49123\n/devtools/browser/test-id\n").decode("ascii")
        self.assertEqual(MOD.parse_dtap(valid), "49123\n/devtools/browser/test-id\n")
        bad_port = base64.b64encode(b"99999\n/devtools/browser/id").decode("ascii")
        self.assertIsNone(MOD.parse_dtap(bad_port))
        bad_path = base64.b64encode(b"9222\n/not-devtools").decode("ascii")
        self.assertIsNone(MOD.parse_dtap(bad_path))
        self.assertIsNone(MOD.parse_dtap("!!!not-base64!!!"))

    def test_run_wrapper_mock_dtap_and_cleanup(self):
        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            profile = td_path / "persist-prof"
            captured = td_path / "captured.json"
            mock_ps = td_path / "mock-ps"
            mock_script = td_path / "supervisor.mock"
            mock_script.write_text("# mock", encoding="utf-8")
            mock_ps.write_text(
                MOCK_PS_CAPTURE.format(python=sys.executable, captured=str(captured), exit_code=0),
                encoding="utf-8",
            )
            mock_ps.chmod(stat.S_IRUSR | stat.S_IWUSR | stat.S_IXUSR)

            stderr_buf = io.StringIO()
            with redirect_stderr(stderr_buf):
                rc = MOD.run_wrapper(
                    [
                        "--remote-debugging-port=0",
                        "--ozone-platform=x11",
                        f"--user-data-dir={profile}",
                        "--proxy-bypass-list=localhost,127.0.0.1,::1",
                        "--disable-blink-features=AutomationControlled",
                    ],
                    powershell_bin=mock_ps,
                    ps1_script=mock_script,
                    distro="NixOS",
                    skip_interop_check=True,
                )
            self.assertEqual(rc, 0)
            self.assertIn("DevTools listening on ws://127.0.0.1:41234/devtools/browser/mock-1", stderr_buf.getvalue())
            cfg = json.loads(captured.read_text(encoding="utf-8"))
            self.assertFalse(cfg["cleanupTemp"])
            self.assertIn("--disable-blink-features=AutomationControlled", cfg["args"])
            self.assertNotIn("--ozone-platform=x11", cfg["args"])
            self.assertIn("--proxy-bypass-list=localhost;127.0.0.1;[::1]", cfg["args"])
            self.assertFalse((profile / "DevToolsActivePort").exists())

    def test_run_wrapper_preserves_nonzero_exit(self):
        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            profile = td_path / "agent-browser-chrome-exit"
            captured = td_path / "captured.json"
            mock_ps = td_path / "mock-ps"
            mock_script = td_path / "supervisor.mock"
            mock_script.write_text("# mock", encoding="utf-8")
            mock_ps.write_text(
                MOCK_PS_CAPTURE.format(python=sys.executable, captured=str(captured), exit_code=7),
                encoding="utf-8",
            )
            mock_ps.chmod(stat.S_IRUSR | stat.S_IWUSR | stat.S_IXUSR)
            stderr_buf = io.StringIO()
            with redirect_stderr(stderr_buf):
                rc = MOD.run_wrapper(
                    [f"--user-data-dir={profile}"],
                    powershell_bin=mock_ps,
                    ps1_script=mock_script,
                    distro="NixOS",
                    skip_interop_check=True,
                )
            self.assertEqual(rc, 7)
            self.assertFalse((profile / "DevToolsActivePort").exists())

    def test_run_wrapper_forwards_sigterm(self):
        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            profile = td_path / "agent-browser-chrome-sigterm"
            ready_file = td_path / "ready"
            stop_file = td_path / "stop"
            mock_ps = td_path / "mock-ps"
            mock_script = td_path / "supervisor.mock"
            mock_script.write_text("# mock", encoding="utf-8")
            mock_ps.write_text(
                MOCK_PS_SIGTERM.format(python=sys.executable, ready=str(ready_file), stop=str(stop_file)),
                encoding="utf-8",
            )
            mock_ps.chmod(stat.S_IRUSR | stat.S_IWUSR | stat.S_IXUSR)

            proc = subprocess.Popen(
                [
                    sys.executable,
                    str(WRAPPER_PY),
                    "--ab-win-powershell", str(mock_ps),
                    "--ab-win-ps1", str(mock_script),
                    "--ab-win-skip-interop-check",
                    f"--user-data-dir={profile}",
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            _out = ""
            err = ""
            try:
                deadline = time.monotonic() + 5.0
                while not (profile / "DevToolsActivePort").exists() and time.monotonic() < deadline:
                    time.sleep(0.05)
                self.assertTrue((profile / "DevToolsActivePort").exists())
                proc.send_signal(signal.SIGTERM)
                _out, err = proc.communicate(timeout=5)
            finally:
                if proc.poll() is None:
                    proc.kill()
                if proc.stdout and not proc.stdout.closed:
                    proc.stdout.close()
                if proc.stderr and not proc.stderr.closed:
                    proc.stderr.close()
            self.assertEqual(proc.returncode, 0)
            self.assertEqual(stop_file.read_text(encoding="utf-8"), "STOP")
            self.assertIn("ws://127.0.0.1:42222/devtools/browser/mock-sig", err)
            self.assertFalse((profile / "DevToolsActivePort").exists())

    def test_powershell_supervisor_contract(self):
        text = SUPERVISOR_PS1.read_text(encoding="utf-8")
        for token in ("SelfCheck", "READY ", "DTAP ", "EXIT ", "taskkill.exe", "CreateNoWindow", "SessionId", "--start-minimized", "--window-position=-32000,-32000", "LocalApplicationData"):
            self.assertIn(token, text)


    def test_classify_profile_dir_per_session_persistent(self):
        # Auto-generated temp dirs promote to isolated persistent profiles per session
        d1 = MOD.classify_profile_dir("/tmp/agent-browser-chrome-111", session_name="default")
        d2 = MOD.classify_profile_dir("/tmp/agent-browser-chrome-222", session_name="default")
        b1 = MOD.classify_profile_dir("/tmp/agent-browser-chrome-333", session_name="agent-b")
        self.assertEqual(d1["mode"], "persistent")
        self.assertFalse(d1["cleanupTemp"])
        self.assertTrue(d1["copyDtap"])
        self.assertEqual(d1["linuxDir"], "/tmp/agent-browser-chrome-111")
        self.assertEqual(d1["profileSubdir"], d2["profileSubdir"])
        self.assertNotEqual(d1["profileSubdir"], b1["profileSubdir"])
        self.assertTrue(str(d1["profileSubdir"]).startswith("profiles\\session-default-"))
        self.assertTrue(str(b1["profileSubdir"]).startswith("profiles\\session-agent-b-"))

        # Explicit --profile paths remain unaffected even when session_name is set
        explicit = MOD.classify_profile_dir("/home/nixos/.config/agent-browser/profiles/custom", session_name="default")
        self.assertEqual(explicit["mode"], "persistent")
        self.assertTrue(str(explicit["profileSubdir"]).startswith("profiles\\custom-"))

        # Missing session_name (e.g. AGENT_BROWSER_EPHEMERAL=1) stays temp
        eph = MOD.classify_profile_dir("/tmp/agent-browser-chrome-444", session_name=None)
        self.assertEqual(eph["mode"], "temp")
        self.assertTrue(eph["cleanupTemp"])

        # Empty raw_dir with session_name also gets a deterministic persistent profile
        empty_s = MOD.classify_profile_dir(None, session_name="worker-1")
        self.assertEqual(empty_s["mode"], "persistent")
        self.assertFalse(empty_s["copyDtap"])
        self.assertTrue(str(empty_s["profileSubdir"]).startswith("profiles\\session-worker-1-"))

if __name__ == "__main__":
    unittest.main()
