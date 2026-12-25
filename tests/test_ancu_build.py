import json
import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path


def resolve_ancu_build() -> str:
    env_bin = os.environ.get("ANCU_BUILD_BIN")
    if env_bin:
        return env_bin
    for candidate in ("/run/current-system/sw/bin/ancu-build", "ancu-build"):
        try:
            subprocess.run([candidate, "--help"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
            return candidate
        except (FileNotFoundError, subprocess.CalledProcessError):
            continue
    return ""


class AncuBuildTests(unittest.TestCase):
    def setUp(self):
        self.bin = resolve_ancu_build()
        if not self.bin:
            self.skipTest("ancu-build binary not present in PATH or ANCU_BUILD_BIN")

    def test_start_dry_run_builds_isolated_pi_invocation(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_p = Path(tmp)
            target = tmp_p / "MyApp.AppImage"
            target.write_text("#!/bin/sh\n", encoding="utf-8")
            env = {**os.environ, "ANCU_STATE_DIR": str(tmp_p / "state")}
            res = subprocess.run(
                [self.bin, "start", str(target), "--out", str(tmp_p / "out"), "--workspace", str(tmp_p / "ws"), "--dry-run", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            data = json.loads(res.stdout)
            self.assertEqual(data["status"], "dry-run")
            self.assertEqual(data["name"], "myapp.appimage")
            cmd = data["command"]
            for flag in ("--print", "--no-extensions", "--no-skills", "--no-mcp", "--no-context-files", "--approve"):
                self.assertIn(flag, cmd, f"missing flag {flag}")
            self.assertIn("--append-system-prompt", cmd)
            prompt_file = cmd[cmd.index("--append-system-prompt") + 1]
            self.assertTrue(prompt_file.endswith("/share/ancu-build/builder-prompt.md"))

            skill_args = [cmd[i + 1] for i, tok in enumerate(cmd) if tok == "--skill"]
            self.assertEqual(len(skill_args), 4)
            for expected_skill in (
                "reverse-engineer-anything",
                "exa-cli/SKILL.md",
                "img-read/SKILL.md",
                "agent-browser-skill",
            ):
                self.assertTrue(any(expected_skill in s for s in skill_args), f"missing skill {expected_skill}")

            ext_args = [cmd[i + 1] for i, tok in enumerate(cmd) if tok == "-e"]
            self.assertEqual(len(ext_args), 6)
            for expected_ext in (
                "pi-cliproxyapi-provider",
                "auto-continue.ts",
                "default-timeout.ts",
                "bash-tool.ts",
                "pi-optchat-branch-memory",
                "ancu-completion-guard.ts",
            ):
                self.assertTrue(any(expected_ext in e for e in ext_args), f"missing ext {expected_ext}")
            self.assertFalse(any("append-brief.ts" in e for e in ext_args))

    def test_refuses_output_inside_etc_nixos(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_p = Path(tmp)
            target = tmp_p / "app"
            target.write_text("x", encoding="utf-8")
            env = {**os.environ, "ANCU_STATE_DIR": str(tmp_p / "state")}
            res = subprocess.run(
                [self.bin, "start", str(target), "--out", "/etc/nixos/tmp-ancu", "--dry-run"],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 2)
            self.assertIn("/etc/nixos", res.stderr)

    def test_daemon_start_status_logs_and_install_skill(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_p = Path(tmp)
            target = tmp_p / "demo-app"
            target.write_text("binary", encoding="utf-8")
            out_dir = tmp_p / "out"
            ws_dir = tmp_p / "ws"
            agent_dir = tmp_p / "agent"
            state_dir = tmp_p / "state"
            mock_pi = tmp_p / "mock-pi"
            mock_pi.write_text(
                "#!/usr/bin/env python3\n"
                "import os, time\n"
                "from pathlib import Path\n"
                "time.sleep(0.3)\n"
                "out = Path(os.environ['ANCU_OUT_DIR'])\n"
                "name = os.environ['ANCU_NAME']\n"
                "cli = out / 'bin' / f'{name}-ctl'\n"
                "cli.write_text('#!/bin/sh\\necho ok\\n')\n"
                "cli.chmod(0o755)\n"
                "(out / 'SKILL.md').write_text('---\\nname: demo-app\\ndescription: \"demo\"\\n---\\n')\n"
                "(out / 'REPORT.md').write_text('# Report\\nOK\\n')\n"
                "print('mock daemon complete', flush=True)\n",
                encoding="utf-8",
            )
            mock_pi.chmod(0o755)
            env = {**os.environ, "ANCU_PI_BIN": str(mock_pi), "ANCU_STATE_DIR": str(state_dir)}

            started = subprocess.run(
                [
                    self.bin, "start", str(target),
                    "--name", "demo-app",
                    "--out", str(out_dir),
                    "--workspace", str(ws_dir),
                    "--agent-dir", str(agent_dir),
                    "--install-skill",
                    "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            start_data = json.loads(started.stdout)
            self.assertEqual(start_data["status"], "running")

            # Poll status until daemon finishes
            st_data = {}
            for _ in range(40):
                st = subprocess.run(
                    [self.bin, "status", "demo-app", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                )
                st_data = json.loads(st.stdout)
                if st_data["status"] != "running":
                    break
                time.sleep(0.1)

            self.assertEqual(st_data["status"], "ok")
            self.assertTrue(st_data["cli_ok"])
            self.assertTrue(st_data["skill_ok"])
            self.assertTrue(st_data["report_ok"])
            installed = Path(st_data["installed_skill"])
            self.assertTrue(installed.is_symlink())
            self.assertEqual(installed.resolve(), (out_dir / "SKILL.md").resolve())

            logs = subprocess.run(
                [self.bin, "logs", "demo-app", "--tail", "10"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("mock daemon complete", logs.stdout)

    def test_daemon_stop_terminates_running_job(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_p = Path(tmp)
            target = tmp_p / "slow-app"
            target.write_text("binary", encoding="utf-8")
            state_dir = tmp_p / "state"
            mock_pi = tmp_p / "mock-slow-pi"
            mock_pi.write_text("#!/usr/bin/env python3\nimport time\ntime.sleep(30)\n", encoding="utf-8")
            mock_pi.chmod(0o755)
            env = {**os.environ, "ANCU_PI_BIN": str(mock_pi), "ANCU_STATE_DIR": str(state_dir)}

            subprocess.run(
                [self.bin, "start", str(target), "--name", "slow-app", "--out", str(tmp_p / "out"), "--workspace", str(tmp_p / "ws"), "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            time.sleep(0.25)
            stopped = subprocess.run(
                [self.bin, "stop", "slow-app", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(json.loads(stopped.stdout)["status"], "stopped")
            time.sleep(0.25)
            st = subprocess.run(
                [self.bin, "status", "slow-app", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            st_data = json.loads(st.stdout)
            self.assertEqual(st_data["status"], "stopped")
            self.assertFalse(st_data["alive"])



    def test_completion_guard_enforces_marker_and_deliverables(self):
        # Resolve store path from dry-run command
        with tempfile.TemporaryDirectory() as tmp:
            tmp_p = Path(tmp)
            target = tmp_p / "app"
            target.write_text("x", encoding="utf-8")
            out_dir = tmp_p / "out"
            (out_dir / "bin").mkdir(parents=True)
            dry = subprocess.run(
                [self.bin, "start", str(target), "--out", str(out_dir), "--workspace", str(tmp_p / "ws"), "--dry-run", "--json"],
                env={**os.environ, "ANCU_STATE_DIR": str(tmp_p / "state")},
                capture_output=True,
                text=True,
                check=True,
            )
            cmd = json.loads(dry.stdout)["command"]
            guard_path = next(cmd[i + 1] for i, t in enumerate(cmd) if t == "-e" and "ancu-completion-guard.ts" in cmd[i + 1])

            js = f"""
            import assert from 'node:assert/strict';
            import fs from 'node:fs';
            import path from 'node:path';
            import guard, {{ COMPLETION_MARKER }} from {json.dumps(Path(guard_path).as_uri())};

            const outDir = {json.dumps(str(out_dir))};
            const handlers = new Map();
            guard({{ on: (n, h) => handlers.set(n, h) }}, {{ outDir, name: 'demo', maxContinuations: 2 }});
            const ctx = {{ signal: undefined, ui: {{ setStatus() {{}} }} }};

            // 1. Plain text stop without marker -> continues
            const r1 = await handlers.get('agent_before_settle')({{ outcome: 'completed', entries: [] }}, ctx);
            assert.equal(r1.continue, true);
            assert.equal(r1.entries[0].type, 'custom_message');

            // 2. Premature marker when deliverables missing -> still continues & lists missing files
            handlers.get('tool_execution_end')({{
              toolName: 'bash',
              isError: false,
              result: {{ content: [{{ type: 'text', text: COMPLETION_MARKER }}] }},
            }});
            const r2 = await handlers.get('agent_before_settle')({{ outcome: 'completed', entries: [] }}, ctx);
            assert.equal(r2.continue, true);
            assert.match(r2.entries[0].content, /SKILL\.md/);

            // 3. Transient error outcome OR already-scheduled continue:true (suppressed transient retry) -> guard stays out of auto-continue's way
            const rErr = await handlers.get('agent_before_settle')({{ outcome: 'error', entries: [] }}, ctx);
            assert.equal(rErr, undefined);
            const rSup = await handlers.get('agent_before_settle')({{ outcome: 'completed', continue: true, entries: [] }}, ctx);
            assert.equal(rSup, undefined);

            // 4. Cap reached (2/2) -> allows settle so it cannot loop forever
            const rCap = await handlers.get('agent_before_settle')({{ outcome: 'completed', entries: [] }}, ctx);
            assert.equal(rCap, undefined);

            // 5. Fresh guard with marker + all 3 deliverables present -> settles cleanly
            const h2 = new Map();
            guard({{ on: (n, h) => h2.set(n, h) }}, {{ outDir, name: 'demo', maxContinuations: 2 }});
            const ctl = path.join(outDir, 'bin', 'demo-ctl');
            fs.writeFileSync(ctl, '#!/bin/sh\\necho ok\\n');
            fs.chmodSync(ctl, 0o755);
            fs.writeFileSync(path.join(outDir, 'SKILL.md'), '---\\nname: demo\\ndescription: "ok"\\n---\\n');
            fs.writeFileSync(path.join(outDir, 'REPORT.md'), '# Report\\nOK\\n');
            h2.get('tool_execution_end')({{
              toolName: 'bash',
              isError: false,
              result: {{ content: [{{ type: 'text', text: `done\n${{COMPLETION_MARKER}}\n` }}] }},
            }});
            const rDone = await h2.get('agent_before_settle')({{ outcome: 'completed', entries: [] }}, ctx);
            assert.equal(rDone, undefined);
            """
            res = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, msg=res.stderr + res.stdout)

    def test_retry_resumes_session_and_supports_fresh_and_overrides(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            target = root / "app.bin"
            target.write_bytes(b"ELF")
            out_dir = root / "out"
            ws = root / "ws"
            state_dir = root / "state"
            agent_dir = root / "agent"
            fake_pi = root / "fake-pi"
            fake_pi.write_text(
                "#!/bin/sh\n"
                "echo \"ARGS:$*\" >> \"$ANCU_OUT_DIR/invocations.log\"\n"
                "mkdir -p \"$ANCU_OUT_DIR/bin\"\n"
                "printf '#!/bin/sh\\necho ok\\n' > \"$ANCU_OUT_DIR/bin/$ANCU_NAME-ctl\"\n"
                "chmod +x \"$ANCU_OUT_DIR/bin/$ANCU_NAME-ctl\"\n"
                "echo '# Skill' > \"$ANCU_OUT_DIR/SKILL.md\"\n"
                "echo '# Report' > \"$ANCU_OUT_DIR/REPORT.md\"\n"
                "exit 0\n",
                encoding="utf-8",
            )
            fake_pi.chmod(0o755)
            env = {
                **os.environ,
                "ANCU_STATE_DIR": str(state_dir),
                "ANCU_PI_BIN": str(fake_pi),
            }

            # Seed a failed job with an existing session JSONL
            session_dir = ws / "sessions"
            session_dir.mkdir(parents=True)
            sess_file = session_dir / "2026-12-25T00-00-00Z_abc.jsonl"
            sess_file.write_text('{"type":"session","id":"abc"}\n', encoding="utf-8")
            state_dir.mkdir(parents=True)
            (state_dir / "demo.json").write_text(
                json.dumps({
                    "name": "demo",
                    "status": "failed",
                    "target": str(target),
                    "out_dir": str(out_dir),
                    "workspace": str(ws),
                    "session_dir": str(session_dir),
                    "log_path": str(ws / "build.log"),
                    "agent_dir": str(agent_dir),
                    "state_file": str(state_dir / "demo.json"),
                    "model": "cliproxyapi/gemini-helium-pool:high",
                    "thinking": "high",
                    "install_skill": False,
                    "command": [str(fake_pi)],
                }),
                encoding="utf-8",
            )

            # Dry-run resume includes --session and overrides
            dr = subprocess.run(
                [self.bin, "retry", "demo", "--dry-run", "--json", "--model", "m/custom", "--note", "fix CLI"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            info = json.loads(dr.stdout)
            self.assertEqual(info["mode"], "resume")
            self.assertEqual(info["retry"], 1)
            self.assertEqual(info["session_file"], str(sess_file))
            self.assertIn("--session", info["command"])
            self.assertIn(str(sess_file), info["command"])
            self.assertIn("m/custom", info["command"])
            self.assertIn("fix CLI", info["command"][-1])

            # Dry-run --fresh omits --session
            dr_fresh = subprocess.run(
                [self.bin, "retry", "demo", "--dry-run", "--json", "--fresh"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            info_fresh = json.loads(dr_fresh.stdout)
            self.assertEqual(info_fresh["mode"], "fresh")
            self.assertNotIn("--session", info_fresh["command"])

            # Foreground retry executes and completes job with retries=1
            run = subprocess.run(
                [self.bin, "retry", "demo", "--foreground", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            final = json.loads(run.stdout)
            self.assertEqual(final["status"], "ok")
            self.assertEqual(final["retries"], 1)
            self.assertEqual(final["resumed_from_session"], str(sess_file))
            self.assertTrue((ws / "build.log").is_file())
            self.assertIn("retry #1", (ws / "build.log").read_text(encoding="utf-8"))

if __name__ == "__main__":
    unittest.main()
