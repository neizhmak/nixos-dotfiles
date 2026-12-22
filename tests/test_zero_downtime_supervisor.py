import json
import os
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SUPERVISOR_SCRIPT = ROOT / "scripts" / "zero-downtime-proxy-supervisor.mjs"
NODE_BIN = shutil.which("node") or "node"


class ZeroDowntimeSupervisorTests(unittest.TestCase):
    def test_reload_with_listen_fds_preserves_in_flight_and_zero_errors(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            w1_script = tmp / "worker1.mjs"
            w2_script = tmp / "worker2.mjs"
            spec_file = tmp / "spec.json"
            ctrl_sock = tmp / "sup.sock"

            worker_tpl = """
            import http from 'node:http';
            const fds = process.env.PROXY_LISTEN_FDS.split(',').map(Number);
            const tag = __TAG__;
            let active = 0;
            const srv = http.createServer((req, res) => {
              active++;
              let settled = false;
              const done = () => { if (settled) return; settled = true; active = Math.max(0, active - 1); };
              res.on('finish', done);
              res.on('close', done);
              if (req.url === '/slow') {
                setTimeout(() => res.end('slow-' + tag), 350);
                return;
              }
              res.end('ok-' + tag);
            });
            srv.listen({ fd: fds[0] }, () => {
              process.send?.({ type: 'ready' });
            });
            process.on('message', (msg) => {
              if (msg?.type === 'drain') {
                srv.closeIdleConnections?.();
                srv.close(() => process.exit(0));
                const t = setInterval(() => {
                  if (active === 0) { clearInterval(t); process.exit(0); }
                }, 20);
              }
            });
            """
            w1_script.write_text(worker_tpl.replace("__TAG__", "'w1'"))
            w2_script.write_text(worker_tpl.replace("__TAG__", "'w2'"))
            spec_file.write_text(json.dumps({"nodeBin": NODE_BIN, "script": str(w1_script), "env": {}}))

            # Simulate systemd socket activation (passive listening socket at fd 3)
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", 0))
            sock.listen(128)
            port = sock.getsockname()[1]

            def preexec():
                if sock.fileno() != 3:
                    os.dup2(sock.fileno(), 3)
                os.set_inheritable(3, True)

            env = dict(os.environ, LISTEN_FDS="1")
            proc = subprocess.Popen(
                [NODE_BIN, str(SUPERVISOR_SCRIPT), "--spec", str(spec_file), "--control-sock", str(ctrl_sock)],
                env=env,
                preexec_fn=preexec,
                pass_fds=(3,),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            sock.close()
            try:
                deadline = time.monotonic() + 10.0
                while time.monotonic() < deadline and not ctrl_sock.exists():
                    time.sleep(0.05)
                if not ctrl_sock.exists():
                    out, err = proc.communicate(timeout=2)
                    self.fail(f"supervisor control sock not created; stdout={out} stderr={err}")

                results = []
                errors = []
                slow_results = []
                stop = False

                def hammer():
                    while not stop:
                        try:
                            with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=2.0) as r:
                                results.append(r.read().decode())
                        except Exception as exc:
                            errors.append(str(exc))
                        time.sleep(0.005)

                def slow_call():
                    try:
                        with urllib.request.urlopen(f"http://127.0.0.1:{port}/slow", timeout=3.0) as r:
                            slow_results.append(r.read().decode())
                    except Exception as exc:
                        errors.append(f"slow:{exc}")

                t1 = threading.Thread(target=hammer, daemon=True)
                t2 = threading.Thread(target=slow_call, daemon=True)
                t1.start()
                t2.start()
                time.sleep(0.08)

                spec_file.write_text(json.dumps({"nodeBin": NODE_BIN, "script": str(w2_script), "env": {}}))
                rel = subprocess.run(
                    [NODE_BIN, str(SUPERVISOR_SCRIPT), "--reload", str(ctrl_sock)],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(rel.returncode, 0, rel.stderr)

                time.sleep(0.45)
                stop = True
                t1.join()
                t2.join()

                self.assertEqual(errors, [])
                self.assertEqual(slow_results, ["slow-w1"])
                self.assertTrue(any(x == "ok-w1" for x in results))
                self.assertTrue(any(x == "ok-w2" for x in results))
            finally:
                proc.terminate()
                proc.wait(timeout=10)
                if proc.stdout: proc.stdout.close()
                if proc.stderr: proc.stderr.close()


if __name__ == "__main__":
    unittest.main()
