import json
import os
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROXY_SCRIPT = ROOT / "scripts" / "easycliproxyapi-proxy.mjs"
NODE_BIN = shutil.which("node") or "node"


class EasyCLIProxyApiProxyTests(unittest.TestCase):
    def test_zero_downtime_hold_release_and_in_flight_drain(self):
        js = f"""
        import assert from 'node:assert/strict';
        import http from 'node:http';
        import net from 'node:net';
        import {{ createEasyProxy }} from {json.dumps(PROXY_SCRIPT.as_uri())};

        const listen = (srv, port = 0) => new Promise((r) => srv.listen(port, '127.0.0.1', () => r(srv.address().port)));
        const closeSrv = (srv) => new Promise((r) => {{
          srv.closeIdleConnections?.();
          srv.closeAllConnections?.();
          srv.close(() => r());
        }});

        const makeBackend = (tag) => {{
          const core = http.createServer((req, res) => {{
            if (req.url === '/healthz') {{
              res.writeHead(200, {{ 'Content-Type': 'application/json' }});
              res.end(JSON.stringify({{ status: 'ok', tag }}));
              return;
            }}
            if (req.url === '/slow') {{
              res.writeHead(200, {{ 'Content-Type': 'text/event-stream' }});
              res.write(`data: ${{tag}}-chunk1\\n\\n`);
              setTimeout(() => {{
                res.end(`data: ${{tag}}-chunk2\\n\\n`);
              }}, 350);
              return;
            }}
            let body = '';
            req.on('data', (c) => body += c);
            req.on('end', () => {{
              res.writeHead(200, {{ 'Content-Type': 'application/json' }});
              res.end(JSON.stringify({{ tag, url: req.url, body, host: req.headers['x-forwarded-host'] }}));
            }});
          }});
          const web = http.createServer((req, res) => {{
            res.writeHead(200, {{ 'Content-Type': 'text/plain' }});
            res.end(`${{tag}}-web:${{req.url}}`);
          }});
          web.on('upgrade', (req, sock) => {{
            sock.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n');
            sock.write(`${{tag}}-ws-hello`);
            sock.end();
          }});
          return {{ core, web }};
        }};

        const b1 = makeBackend('v1');
        const coreTargetPort = await listen(b1.core);
        const webTargetPort = await listen(b1.web);

        const proxy = createEasyProxy({{
          coreListenPort: 0,
          webListenPort: 0,
          controlListenPort: 0,
          coreTargetPort,
          webTargetPort,
          holdMaxMs: 10000,
          retryWindowMs: 5000,
        }});
        const addrs = await proxy.listen({{ reusePort: false }});

        const httpCall = (port, path, method = 'GET', body = null) => new Promise((resolve, reject) => {{
          const req = http.request({{ host: '127.0.0.1', port, path, method, headers: {{ Host: 'nixos.example.ts.net:10000' }} }}, (res) => {{
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({{ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }}));
          }});
          req.on('error', reject);
          if (body) req.write(body);
          req.end();
        }});

        try {{
          // 1. Start slow in-flight stream on v1
          const slowPromise = httpCall(addrs.corePort, '/slow', 'GET');
          await new Promise((r) => setTimeout(r, 60));

          // 2. Arm rollover while slow stream is active — must NOT fail or cut stream!
          const armPromise = httpCall(addrs.controlPort, '/rollover/arm?timeoutMs=5000', 'POST');

          // Wait for slow stream to complete AND arm to succeed right after
          const [slowRes, armRes] = await Promise.all([slowPromise, armPromise]);
          assert.equal(slowRes.status, 200);
          assert.ok(slowRes.body.includes('v1-chunk1') && slowRes.body.includes('v1-chunk2'));
          assert.equal(armRes.status, 200);
          assert.equal(JSON.parse(armRes.body).held, true);

          // 3. Send new HTTP & WS requests while backend is DOWN (simulating restart gap!)
          await Promise.all([closeSrv(b1.core), closeSrv(b1.web)]);

          const heldCoreReq = httpCall(addrs.corePort, '/v1/chat/completions', 'POST', '{{"model":"gpt"}}');
          const heldWebReq = httpCall(addrs.webPort, '/api/settings', 'GET');
          const heldWsReq = new Promise((resolve, reject) => {{
            const s = net.connect(addrs.webPort, '127.0.0.1', () => {{
              s.write('GET /ws HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n');
            }});
            const chunks = [];
            s.on('data', (c) => chunks.push(c));
            s.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            s.on('error', reject);
          }});

          await new Promise((r) => setTimeout(r, 120));
          assert.equal(proxy.getState().queuedRequests, 3);

          // 4. Bring up v2 on the exact backend ports and release hold
          const b2 = makeBackend('v2');
          await listen(b2.core, coreTargetPort);
          await listen(b2.web, webTargetPort);

          const relRes = await httpCall(addrs.controlPort, '/rollover/release?waitMs=5000', 'POST');
          assert.equal(relRes.status, 200);

          const [coreAns, webAns, wsAns] = await Promise.all([heldCoreReq, heldWebReq, heldWsReq]);
          assert.equal(coreAns.status, 200);
          const parsedCore = JSON.parse(coreAns.body);
          assert.equal(parsedCore.tag, 'v2');
          assert.equal(parsedCore.body, '{{"model":"gpt"}}');
          assert.equal(parsedCore.host, 'nixos.example.ts.net:10000');

          assert.equal(webAns.status, 200);
          assert.equal(webAns.body, 'v2-web:/api/settings');
          assert.ok(wsAns.includes('v2-ws-hello'));

          await Promise.all([closeSrv(b2.core), closeSrv(b2.web)]);
        }} finally {{
          proxy.close();
        }}
        """
        res = subprocess.run(
            [NODE_BIN, "--input-type=module", "-e", js],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res.returncode, 0, res.stderr + "\n" + res.stdout)



    def test_caps_excessive_429_retry_after_header_only_on_core(self):
        js = f"""
        import assert from 'node:assert/strict';
        import http from 'node:http';
        import {{ createEasyProxy }} from {json.dumps(PROXY_SCRIPT.as_uri())};

        const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
        const closeSrv = (srv) => new Promise((r) => {{ srv.closeAllConnections?.(); srv.close(() => r()); }});

        const core = http.createServer((req, res) => {{
          if (req.url === '/long') {{
            res.writeHead(429, {{ 'Retry-After': '42360', 'Content-Type': 'application/json' }});
            res.end(JSON.stringify({{ error: 'quota' }}));
          }} else if (req.url === '/short') {{
            res.writeHead(429, {{ 'Retry-After': '5', 'Content-Type': 'application/json' }});
            res.end(JSON.stringify({{ error: 'brief' }}));
          }} else if (req.url === '/http-date') {{
            const future = new Date(Date.now() + 3600_000).toUTCString();
            res.writeHead(429, {{ 'Retry-After': future, 'Content-Type': 'application/json' }});
            res.end(JSON.stringify({{ error: 'date' }}));
          }} else {{
            res.writeHead(200, {{ 'Retry-After': '9999' }});
            res.end('ok');
          }}
        }});
        const web = http.createServer((req, res) => {{
          res.writeHead(429, {{ 'Retry-After': '1200' }});
          res.end('web-429');
        }});
        const coreTargetPort = await listen(core);
        const webTargetPort = await listen(web);
        const proxy = createEasyProxy({{
          coreListenPort: 0, webListenPort: 0, controlListenPort: 0,
          coreTargetPort, webTargetPort, maxRetryAfterSec: 30,
        }});
        const addrs = await proxy.listen({{ reusePort: false }});
        const call = (port, path) => new Promise((resolve, reject) => {{
          http.get({{ host: '127.0.0.1', port, path }}, (res) => {{
            res.resume();
            res.on('end', () => resolve({{ status: res.statusCode, retryAfter: res.headers['retry-after'] }}));
          }}).on('error', reject);
        }});
        try {{
          assert.deepEqual(await call(addrs.corePort, '/long'), {{ status: 429, retryAfter: '30' }});
          assert.deepEqual(await call(addrs.corePort, '/short'), {{ status: 429, retryAfter: '5' }});
          assert.deepEqual(await call(addrs.corePort, '/http-date'), {{ status: 429, retryAfter: '30' }});
          assert.deepEqual(await call(addrs.corePort, '/ok'), {{ status: 200, retryAfter: '9999' }});
          assert.deepEqual(await call(addrs.webPort, '/'), {{ status: 429, retryAfter: '1200' }});
        }} finally {{
          proxy.close();
          await Promise.all([closeSrv(core), closeSrv(web)]);
        }}
        """
        res = subprocess.run([NODE_BIN, "--input-type=module", "-e", js], capture_output=True, text=True, check=False)
        self.assertEqual(res.returncode, 0, res.stderr + "\n" + res.stdout)


import importlib.util
import tempfile
import http.server
import threading


class EasyCLIProxyApiRolloverTests(unittest.TestCase):
    def test_rollover_defers_when_busy_and_executes_when_idle(self):
        spec = importlib.util.spec_from_file_location("ecpa_rollover", ROOT / "scripts" / "easycliproxyapi-rollover.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            desired = base / "desired"
            running = base / "running"
            desired.write_text("/nix/store/new-pkg\n", encoding="utf-8")
            running.write_text("/nix/store/old-pkg\n", encoding="utf-8")

            calls = []
            arm_mode = {"code": 409, "body": {"held": False, "activeCoreRequests": 1}}

            class Handler(http.server.BaseHTTPRequestHandler):
                def log_message(self, *args):
                    pass
                def do_GET(self):
                    calls.append(("GET", self.path))
                    if self.path in ("/status", "/healthz"):
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(b"{}")
                    elif self.path == "/":
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(b"<!doctype html><html><body>WebUI</body></html>")
                def do_POST(self):
                    calls.append(("POST", self.path))
                    if self.path.startswith("/rollover/arm"):
                        self.send_response(arm_mode["code"])
                        self.end_headers()
                        self.wfile.write(json.dumps(arm_mode["body"]).encode())
                    elif self.path.startswith("/rollover/release"):
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(b'{"released":true}')

            srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
            port = srv.server_address[1]
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()

            orig_check_out = mod.subprocess.check_output
            orig_check_call = mod.subprocess.check_call
            restarted = []
            mod.subprocess.check_output = lambda *a, **kw: "active\n"
            mod.subprocess.check_call = lambda cmd, **kw: (restarted.append(cmd), running.write_text(desired.read_text())) and 0
            try:
                # 1. Busy (409) -> must defer without restarting
                rc1 = mod.perform_rollover("easycliproxyapi.service", desired, running, port, port, port, 100)
                self.assertEqual(rc1, 0)
                self.assertEqual(restarted, [])

                # 2. Idle (200) -> must arm, restart, and always release
                arm_mode["code"] = 200
                arm_mode["body"] = {"held": True}
                rc2 = mod.perform_rollover("easycliproxyapi.service", desired, running, port, port, port, 100)
                self.assertEqual(rc2, 0)
                self.assertEqual(len(restarted), 1)
                self.assertTrue(any(p.startswith("/rollover/release") for _, p in calls))

                # 3. Now running == desired -> no-op
                calls.clear()
                rc3 = mod.perform_rollover("easycliproxyapi.service", desired, running, port, port, port, 100)
                self.assertEqual(rc3, 0)
                self.assertEqual(calls, [])
            finally:
                mod.subprocess.check_output = orig_check_out
                mod.subprocess.check_call = orig_check_call
                srv.shutdown()
                srv.server_close()


    def test_rollover_waits_for_v1_models_provider_registration_before_release(self):
        spec = importlib.util.spec_from_file_location("ecpa_rollover", ROOT / "scripts" / "easycliproxyapi-rollover.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            data_dir = base / "data"
            (data_dir / "oauth").mkdir(parents=True)
            (data_dir / "oauth" / "antigravity-user@example.com.json").write_text("{}")
            (data_dir / "config.toml").write_text('api-keys = [{ key = "test-key", remark = "r" }]\n')
            desired = base / "desired"
            running = base / "running"
            desired.write_text("/nix/store/new-pkg\n")
            running.write_text("/nix/store/old-pkg\n")

            models_polls = {"n": 0}
            events = []

            class Handler(http.server.BaseHTTPRequestHandler):
                def log_message(self, *args):
                    pass
                def do_GET(self):
                    if self.path in ("/status", "/healthz"):
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(b"{}")
                    elif self.path == "/":
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(b"ok")
                    elif self.path == "/v1/models":
                        models_polls["n"] += 1
                        if models_polls["n"] < 2:
                            # Simulate CLIProxyAPI startup window before antigravity registers
                            payload = {"data": [{"id": "gpt-6", "owned_by": "openai"}]}
                        else:
                            payload = {"data": [{"id": "gpt-6", "owned_by": "openai"}, {"id": "gemini-4-hydrogen-high", "owned_by": "antigravity"}]}
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(json.dumps(payload).encode())
                def do_POST(self):
                    events.append(self.path)
                    self.send_response(200)
                    self.end_headers()
                    if self.path.startswith("/rollover/arm"):
                        self.wfile.write(b'{"held":true}')
                    else:
                        events.append(f"models_polls_at_release={models_polls['n']}")
                        self.wfile.write(b'{"released":true}')

            srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
            port = srv.server_address[1]
            threading.Thread(target=srv.serve_forever, daemon=True).start()

            orig_out = mod.subprocess.check_output
            orig_call = mod.subprocess.check_call
            mod.subprocess.check_output = lambda *a, **kw: "active\n"
            mod.subprocess.check_call = lambda *a, **kw: running.write_text(desired.read_text()) and 0
            try:
                rc = mod.perform_rollover(
                    "easycliproxyapi.service",
                    desired,
                    running,
                    port,
                    port,
                    port,
                    100,
                    data_dir=data_dir,
                )
                self.assertEqual(rc, 0)
                self.assertGreaterEqual(models_polls["n"], 3)
                self.assertTrue(any(e.startswith("models_polls_at_release=3") or e.startswith("models_polls_at_release=4") for e in events), events)
            finally:
                mod.subprocess.check_output = orig_out
                mod.subprocess.check_call = orig_call
                srv.shutdown()
                srv.server_close()

    def test_rollover_triggers_on_complete_unit_and_marker_only_when_performed(self):
        spec = importlib.util.spec_from_file_location("ecpa_rollover", ROOT / "scripts" / "easycliproxyapi-rollover.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            desired = base / "desired"
            running = base / "running"
            marker = base / "auto-pool-rollover-marker"
            desired.write_text("/nix/store/new-pkg\n", encoding="utf-8")
            running.write_text("/nix/store/old-pkg\n", encoding="utf-8")

            arm_mode = {"code": 409, "body": {"held": False, "activeCoreRequests": 1}}

            class Handler(http.server.BaseHTTPRequestHandler):
                def log_message(self, *args):
                    pass
                def do_GET(self):
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"{}")
                def do_POST(self):
                    if self.path.startswith("/rollover/arm"):
                        self.send_response(arm_mode["code"])
                        self.end_headers()
                        self.wfile.write(json.dumps(arm_mode["body"]).encode())
                    else:
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(b'{"released":true}')

            srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
            port = srv.server_address[1]
            threading.Thread(target=srv.serve_forever, daemon=True).start()

            orig_out = mod.subprocess.check_output
            orig_call = mod.subprocess.check_call
            cmds = []
            mod.subprocess.check_output = lambda *a, **kw: "active\n"
            def fake_call(cmd, **kw):
                cmds.append(cmd)
                if "restart" in cmd:
                    running.write_text(desired.read_text(encoding="utf-8"), encoding="utf-8")
                return 0
            mod.subprocess.check_call = fake_call
            try:
                # Deferred (409) -> no marker and no follow-up trigger
                rc1 = mod.perform_rollover(
                    "easycliproxyapi.service", desired, running, port, port, port, 100,
                    on_complete_unit="easycliproxyapi-auto-pool.service",
                    on_complete_marker=marker,
                )
                self.assertEqual(rc1, 0)
                self.assertFalse(marker.exists())
                self.assertEqual(cmds, [])

                # Successful rollover -> writes marker and triggers follow-up unit (--no-block)
                arm_mode["code"] = 200
                arm_mode["body"] = {"held": True}
                rc2 = mod.perform_rollover(
                    "easycliproxyapi.service", desired, running, port, port, port, 100,
                    on_complete_unit="easycliproxyapi-auto-pool.service",
                    on_complete_marker=marker,
                )
                self.assertEqual(rc2, 0)
                self.assertTrue(marker.exists())
                self.assertIn("/nix/store/new-pkg", marker.read_text(encoding="utf-8"))
                self.assertIn(["systemctl", "start", "--no-block", "easycliproxyapi-auto-pool.service"], cmds)

                # Up to date -> no extra trigger
                cmds.clear()
                rc3 = mod.perform_rollover(
                    "easycliproxyapi.service", desired, running, port, port, port, 100,
                    on_complete_unit="easycliproxyapi-auto-pool.service",
                    on_complete_marker=marker,
                )
                self.assertEqual(rc3, 0)
                self.assertEqual(cmds, [])
            finally:
                mod.subprocess.check_output = orig_out
                mod.subprocess.check_call = orig_call
                srv.shutdown()
                srv.server_close()

if __name__ == "__main__":
    unittest.main()
