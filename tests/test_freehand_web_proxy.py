import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROXY_SCRIPT = ROOT / "scripts" / "freehand-web-proxy.js"
NODE_BIN = shutil.which("node") or "node"


class FreehandWebProxyTests(unittest.TestCase):
    def test_compression_etag_and_sse_passthrough(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            pw_file = tmp / "web-password"
            tok_file = tmp / "web-token"
            pw_file.write_text("secret-pass\n")
            tok_file.write_text("upstream-tok\n")

            js = f"""
            import assert from 'node:assert/strict';
            import http from 'node:http';
            import zlib from 'node:zlib';
            import {{ createRequire }} from 'node:module';

            const require = createRequire(import.meta.url);
            process.env.FREEHAND_PASSWORD_FILE = {json.dumps(str(pw_file))};
            process.env.FREEHAND_TOKEN_FILE = {json.dumps(str(tok_file))};

            let appJsBody = 'console.log("v1");' + 'x'.repeat(2000);
            const bigJson = JSON.stringify({{ items: Array.from({{ length: 200 }}, (_, i) => ({{ i, txt: 'hello world '.repeat(5) }})) }});

            const upstream = http.createServer((req, res) => {{
              assert.equal(req.headers.authorization, 'Bearer upstream-tok');
              if (req.url === '/api/sessions/test') {{
                res.writeHead(200, {{ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }});
                res.end(bigJson);
                return;
              }}
              if (req.url === '/app.js') {{
                res.writeHead(200, {{ 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' }});
                res.end(appJsBody);
                return;
              }}
              if (req.url === '/pen.js') {{
                res.writeHead(200, {{ 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' }});
                res.end('console.log("pen");');
                return;
              }}
              if (req.url === '/api/sessions/test/events') {{
                res.writeHead(200, {{ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' }});
                res.write('data: {{"type":"hello"}}\\n\\n');
                setTimeout(() => res.end(), 30);
                return;
              }}
              res.writeHead(404);
              res.end('not found');
            }});

            await new Promise(r => upstream.listen(0, '127.0.0.1', r));
            const upPort = upstream.address().port;
            process.env.FREEHAND_TARGET_PORT = String(upPort);

            // Re-require after setting env vars
            delete require.cache[require.resolve({json.dumps(str(PROXY_SCRIPT))})];
            const {{ createProxyServer }} = require({json.dumps(str(PROXY_SCRIPT))});
            const proxy = createProxyServer();
            await new Promise(r => proxy.listen(0, '127.0.0.1', r));
            const pPort = proxy.address().port;

            const auth = {{ Authorization: 'Bearer secret-pass' }};

            const reqRaw = (path, headers = {{}}) => new Promise((resolve, reject) => {{
              http.get({{ hostname: '127.0.0.1', port: pPort, path, headers: {{ ...auth, ...headers }} }}, (res) => {{
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => resolve({{ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }}));
              }}).on('error', reject);
            }});

            try {{
              // 1. Brotli compression on large JSON
              const brRes = await reqRaw('/api/sessions/test', {{ 'Accept-Encoding': 'gzip, br' }});
              assert.equal(brRes.status, 200);
              assert.equal(brRes.headers['content-encoding'], 'br');
              assert.equal(zlib.brotliDecompressSync(brRes.body).toString('utf8'), bigJson);
              assert.ok(brRes.body.length < bigJson.length / 3);

              // 2. Gzip fallback
              const gzRes = await reqRaw('/api/sessions/test', {{ 'Accept-Encoding': 'gzip' }});
              assert.equal(gzRes.status, 200);
              assert.equal(gzRes.headers['content-encoding'], 'gzip');
              assert.equal(zlib.gunzipSync(gzRes.body).toString('utf8'), bigJson);

              // 3. Static asset ETag + 304 + immediate invalidation on upstream change
              const s1 = await reqRaw('/app.js', {{ 'Accept-Encoding': 'br' }});
              assert.equal(s1.status, 200);
              assert.equal(s1.headers['cache-control'], 'no-cache');
              assert.ok(s1.headers['etag']);
              assert.equal(zlib.brotliDecompressSync(s1.body).toString('utf8'), appJsBody);

              const s304 = await reqRaw('/app.js', {{ 'Accept-Encoding': 'br', 'If-None-Match': s1.headers['etag'] }});
              assert.equal(s304.status, 304);
              assert.equal(s304.body.length, 0);

              appJsBody = 'console.log("v2");' + 'y'.repeat(2000);
              const s2 = await reqRaw('/app.js', {{ 'Accept-Encoding': 'br', 'If-None-Match': s1.headers['etag'] }});
              assert.equal(s2.status, 200);
              assert.notEqual(s2.headers['etag'], s1.headers['etag']);
              assert.equal(zlib.brotliDecompressSync(s2.body).toString('utf8'), appJsBody);

              // 4. /pen.js prefix + ETag
              const pen = await reqRaw('/pen.js', {{ 'Accept-Encoding': 'gzip' }});
              assert.equal(pen.status, 200);
              assert.ok(pen.headers['etag']);
              const penText = pen.headers['content-encoding'] === 'gzip'
                ? zlib.gunzipSync(pen.body).toString('utf8')
                : pen.body.toString('utf8');
              assert.ok(penText.includes('ResizeObserver'));
              assert.ok(penText.includes('console.log("pen");'));

              // 5. SSE must never be compressed or buffered
              const sse = await reqRaw('/api/sessions/test/events', {{ 'Accept-Encoding': 'gzip, br' }});
              assert.equal(sse.status, 200);
              assert.equal(sse.headers['content-encoding'], undefined);
              assert.ok(sse.body.toString('utf8').includes('data: {{"type":"hello"}}'));
            }} finally {{
              proxy.close();
              upstream.close();
            }}
            """
            res = subprocess.run(
                [NODE_BIN, "--input-type=module", "-e", js],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr + "\n" + res.stdout)




class FreehandBlueGreenRolloverTests(unittest.TestCase):
    def test_blue_green_switch_routes_busy_sessions_to_old_slot_and_new_to_new_slot(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            pw_file = tmp / "web-password"
            tok1 = tmp / "web-token-primary"
            tok2 = tmp / "web-token-standby"
            routing_file = tmp / "proxy-routing.json"
            pw_file.write_text("secret-pass\n")
            tok1.write_text("tok-primary\n")
            tok2.write_text("tok-standby\n")

            js = f"""
            import assert from 'node:assert/strict';
            import http from 'node:http';
            import {{ createRequire }} from 'node:module';

            const require = createRequire(import.meta.url);
            process.env.FREEHAND_PASSWORD_FILE = {json.dumps(str(pw_file))};
            const {{ startFreehandProxy }} = require({json.dumps(str(PROXY_SCRIPT))});

            const makeBackend = (tag, expectedTok) => http.createServer((req, res) => {{
              assert.equal(req.headers.authorization, `Bearer ${{expectedTok}}`);
              res.writeHead(200, {{ 'Content-Type': 'application/json' }});
              res.end(JSON.stringify({{ tag, url: req.url, host: req.headers.host }}));
            }});

            const b1 = makeBackend('primary', 'tok-primary');
            const b2 = makeBackend('standby', 'tok-standby');
            await new Promise(r => b1.listen(0, '127.0.0.1', r));
            await new Promise(r => b2.listen(0, '127.0.0.1', r));
            const p1 = b1.address().port;
            const p2 = b2.address().port;

            const stack = await startFreehandProxy({{
              proxyPort: 0,
              controlPort: 0,
              routingOptions: {{
                targetPort: p1,
                tokenFile: {json.dumps(str(tok1))},
                fallbackTokenFile: {json.dumps(str(tok1))},
                routingFile: {json.dumps(str(routing_file))},
              }},
            }});

            const callProxy = (path) => new Promise((resolve, reject) => {{
              http.get({{
                hostname: '127.0.0.1',
                port: stack.addrs.proxyPort,
                path,
                headers: {{ Authorization: 'Bearer secret-pass' }},
              }}, (res) => {{
                const c = [];
                res.on('data', x => c.push(x));
                res.on('end', () => resolve(JSON.parse(Buffer.concat(c).toString('utf8'))));
              }}).on('error', reject);
            }});

            const callCtrl = (path, method = 'GET', body = null) => new Promise((resolve, reject) => {{
              const req = http.request({{
                hostname: '127.0.0.1',
                port: stack.addrs.controlPort,
                path,
                method,
                headers: body ? {{ 'Content-Type': 'application/json' }} : {{}},
              }}, (res) => {{
                const c = [];
                res.on('data', x => c.push(x));
                res.on('end', () => resolve({{ status: res.statusCode, data: JSON.parse(Buffer.concat(c).toString('utf8')) }}));
              }});
              req.on('error', reject);
              if (body) req.write(JSON.stringify(body));
              req.end();
            }});

            try {{
              const r0 = await callProxy('/api/state');
              assert.equal(r0.tag, 'primary');

              const sw = await callCtrl('/_proxy/switch', 'POST', {{
                activeSlot: 'standby',
                activePort: p2,
                activeTokenFile: {json.dumps(str(tok2))},
                drainingSlot: 'primary',
                drainingPort: p1,
                drainingTokenFile: {json.dumps(str(tok1))},
                drainingBusySessions: ['sess-busy-1'],
              }});
              assert.equal(sw.status, 200);
              assert.equal(sw.data.active.slot, 'standby');

              // Busy session stays pinned to primary while draining
              const rBusy = await callProxy('/api/sessions/sess-busy-1/events');
              assert.equal(rBusy.tag, 'primary');

              // New/idle sessions immediately go to standby
              const rNew = await callProxy('/api/sessions/sess-new-2');
              assert.equal(rNew.tag, 'standby');
              const rState = await callProxy('/api/state');
              assert.equal(rState.tag, 'standby');

              // Clear drain -> all traffic goes to standby
              const clr = await callCtrl('/_proxy/clear-drain', 'POST');
              assert.equal(clr.status, 200);
              const rAfter = await callProxy('/api/sessions/sess-busy-1');
              assert.equal(rAfter.tag, 'standby');
            }} finally {{
              stack.close();
              b1.close();
              b2.close();
            }}
            """
            res = subprocess.run(
                [NODE_BIN, "--input-type=module", "-e", js],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr + "\n" + res.stdout)

    def test_rollover_controller_preserves_busy_slot_until_idle(self):
        import importlib.util
        import http.server
        import threading

        spec = importlib.util.spec_from_file_location("fh_rollover", ROOT / "scripts" / "freehand-web-rollover.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            desired = base / "desired"
            desired.write_text("new-build\n")
            run_p = base / "run_p"
            run_s = base / "run_s"
            run_p.write_text("old-build\n")
            tok_p = base / "tok_p"
            tok_s = base / "tok_s"
            tok_p.write_text("tp\n")
            tok_s.write_text("ts\n")

            busy_flag = {"p": True}
            drain_state = {"draining": None}
            proxy_calls = []

            def make_backend(is_primary):
                class H(http.server.BaseHTTPRequestHandler):
                    def log_message(self, *a):
                        pass
                    def do_GET(self):
                        if self.path == "/api/ping":
                            self.send_response(200)
                            self.end_headers()
                            self.wfile.write(json.dumps({"busy": busy_flag["p"] if is_primary else False}).encode())
                        elif self.path.startswith("/api/state"):
                            self.send_response(200)
                            self.end_headers()
                            self.wfile.write(json.dumps({"sessions": [{"id": "s1", "busy": busy_flag["p"] if is_primary else False}]}).encode())
                return http.server.HTTPServer(("127.0.0.1", 0), H)

            class CtrlH(http.server.BaseHTTPRequestHandler):
                def log_message(self, *a):
                    pass
                def do_GET(self):
                    if self.path == "/_proxy/status":
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(json.dumps({
                            "active": {"slot": "standby" if drain_state["draining"] else "primary"},
                            "draining": drain_state["draining"],
                            "inFlightByPort": {},
                            "upgradesByPort": {},
                        }).encode())
                def do_POST(self):
                    length = int(self.headers.get("Content-Length", 0))
                    raw = self.rfile.read(length) if length else b"{}"
                    proxy_calls.append((self.path, json.loads(raw)))
                    if self.path == "/_proxy/switch":
                        drain_state["draining"] = {"slot": "primary"}
                    elif self.path == "/_proxy/clear-drain":
                        drain_state["draining"] = None
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'{"ok":true}')

            s_p = make_backend(True)
            s_s = make_backend(False)
            s_c = http.server.HTTPServer(("127.0.0.1", 0), CtrlH)
            for s in (s_p, s_s, s_c):
                threading.Thread(target=s.serve_forever, daemon=True).start()

            unit_states = {"freehand-web.service": "active", "freehand-web-standby.service": "inactive"}
            stopped = []
            orig_state = mod.unit_state
            orig_call = mod.subprocess.check_call
            mod.unit_state = lambda u: unit_states[u]
            def fake_call(cmd, **kw):
                if cmd[:2] == ["systemctl", "start"]:
                    unit_states[cmd[2]] = "active"
                    run_s.write_text(desired.read_text())
                elif cmd[:2] == ["systemctl", "stop"]:
                    unit_states[cmd[2]] = "inactive"
                    stopped.append(cmd[2])
                return 0
            mod.subprocess.check_call = fake_call

            primary_slot = {"slot": "primary", "unit": "freehand-web.service", "port": s_p.server_address[1], "token_file": tok_p, "fallback_token_file": tok_p, "running_id_file": run_p}
            standby_slot = {"slot": "standby", "unit": "freehand-web-standby.service", "port": s_s.server_address[1], "token_file": tok_s, "fallback_token_file": tok_s, "running_id_file": run_s}
            try:
                # 1. Primary is busy -> start standby, switch proxy, do NOT stop primary
                rc1 = mod.perform_rollover(desired, s_c.server_address[1], primary_slot, standby_slot, drain_wait_s=0.3)
                self.assertEqual(rc1, 0)
                self.assertEqual(unit_states["freehand-web-standby.service"], "active")
                self.assertEqual(stopped, [])
                self.assertEqual(proxy_calls[0][0], "/_proxy/switch")
                self.assertEqual(proxy_calls[0][1]["drainingBusySessions"], ["s1"])

                # 2. Primary becomes idle -> next timer pass stops primary and clears drain
                busy_flag["p"] = False
                rc2 = mod.perform_rollover(desired, s_c.server_address[1], primary_slot, standby_slot, drain_wait_s=0.3)
                self.assertEqual(rc2, 0)
                self.assertEqual(stopped, ["freehand-web.service"])
                self.assertTrue(any(p == "/_proxy/clear-drain" for p, _ in proxy_calls))
            finally:
                mod.unit_state = orig_state
                mod.subprocess.check_call = orig_call
                for s in (s_p, s_s, s_c):
                    s.shutdown()
                    s.server_close()

    def test_rollover_heals_stale_proxy_routing_after_reboot(self):
        import importlib.util
        import http.server
        import threading

        spec = importlib.util.spec_from_file_location("fh_rollover", ROOT / "scripts" / "freehand-web-rollover.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            desired = base / "desired"
            desired.write_text("same-build\n")
            run_p = base / "run_p"
            run_s = base / "run_s"
            run_p.write_text("same-build\n")
            tok_p = base / "tok_p"
            tok_s = base / "tok_s"
            tok_p.write_text("tp\n")
            tok_s.write_text("ts\n")

            switch_calls = []

            class PrimaryH(http.server.BaseHTTPRequestHandler):
                def log_message(self, *a):
                    pass
                def do_GET(self):
                    if self.path == "/api/ping":
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(b'{"busy":false}')

            class CtrlH(http.server.BaseHTTPRequestHandler):
                def log_message(self, *a):
                    pass
                def do_GET(self):
                    if self.path == "/_proxy/status":
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(json.dumps({
                            "active": {"slot": "standby", "port": 18124},
                            "draining": None,
                            "inFlightByPort": {},
                            "upgradesByPort": {},
                        }).encode())
                def do_POST(self):
                    length = int(self.headers.get("Content-Length", 0))
                    raw = self.rfile.read(length) if length else b"{}"
                    switch_calls.append((self.path, json.loads(raw)))
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'{"ok":true}')

            s_p = http.server.HTTPServer(("127.0.0.1", 0), PrimaryH)
            s_c = http.server.HTTPServer(("127.0.0.1", 0), CtrlH)
            for s in (s_p, s_c):
                threading.Thread(target=s.serve_forever, daemon=True).start()

            unit_states = {"freehand-web.service": "active", "freehand-web-standby.service": "inactive"}
            orig_state = mod.unit_state
            mod.unit_state = lambda u: unit_states[u]
            primary_slot = {"slot": "primary", "unit": "freehand-web.service", "port": s_p.server_address[1], "token_file": tok_p, "fallback_token_file": tok_p, "running_id_file": run_p}
            standby_slot = {"slot": "standby", "unit": "freehand-web-standby.service", "port": 18124, "token_file": tok_s, "fallback_token_file": tok_s, "running_id_file": run_s}
            try:
                rc = mod.perform_rollover(desired, s_c.server_address[1], primary_slot, standby_slot, drain_wait_s=0.1)
                self.assertEqual(rc, 0)
                self.assertEqual(len(switch_calls), 1)
                self.assertEqual(switch_calls[0][0], "/_proxy/switch")
                self.assertEqual(switch_calls[0][1]["activeSlot"], "primary")
                self.assertEqual(switch_calls[0][1]["activePort"], s_p.server_address[1])
                self.assertEqual(switch_calls[0][1]["drainingPort"], s_p.server_address[1])
            finally:
                mod.unit_state = orig_state
                for s in (s_p, s_c):
                    s.shutdown()
                    s.server_close()



    def test_slot_is_idle_ignores_idle_workbench_terminal_ping_busy(self):
        import importlib.util
        import http.server
        import threading

        spec = importlib.util.spec_from_file_location("fh_rollover", ROOT / "scripts" / "freehand-web-rollover.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        with tempfile.TemporaryDirectory() as td:
            tok = Path(td) / "tok"
            tok.write_text("t\n")
            state_busy = {"val": False}

            class H(http.server.BaseHTTPRequestHandler):
                def log_message(self, *a):
                    pass
                def do_GET(self):
                    self.send_response(200)
                    self.end_headers()
                    if self.path == "/api/ping":
                        self.wfile.write(b'{"busy":true}')
                    elif self.path.startswith("/api/state"):
                        self.wfile.write(json.dumps({"sessions": [{"id": "s1", "busy": state_busy["val"]}]}).encode())

            srv = http.server.HTTPServer(("127.0.0.1", 0), H)
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            slot = {"slot": "standby", "port": srv.server_address[1], "token_file": tok, "fallback_token_file": tok}
            try:
                self.assertTrue(mod.slot_is_idle(slot, {"inFlightByPort": {}, "upgradesByPort": {}}))
                state_busy["val"] = True
                self.assertFalse(mod.slot_is_idle(slot, {"inFlightByPort": {}, "upgradesByPort": {}}))
                state_busy["val"] = False
                self.assertFalse(mod.slot_is_idle(slot, {"inFlightByPort": {str(srv.server_address[1]): 1}, "upgradesByPort": {}}))
            finally:
                srv.shutdown()
                srv.server_close()


    def test_pi_web_subpath_and_referer_routing(self):
        js = f"""
        import assert from 'node:assert/strict';
        import http from 'node:http';
        import fs from 'node:fs';
        import os from 'node:os';
        import path from 'node:path';
        import {{ createRequire }} from 'node:module';
        const require = createRequire(import.meta.url);
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-pi-'));
        const pwFile = path.join(tmp, 'pw');
        const tokFile = path.join(tmp, 'tok');
        fs.writeFileSync(pwFile, 'secret123\\n');
        fs.writeFileSync(tokFile, 'tok123\\n');
        process.env.FREEHAND_PASSWORD_FILE = pwFile;
        process.env.FREEHAND_TOKEN_FILE = tokFile;

        const {{ createProxyServer, resolvePiWebTarget }} = require({json.dumps(str(PROXY_SCRIPT))});

        // 1. Unit checks for route classification
        assert.deepEqual(resolvePiWebTarget({{ headers: {{}} }}, '/pi', ''), {{ redirect: '/pi/' }});
        assert.deepEqual(resolvePiWebTarget({{ headers: {{}} }}, '/pi/', '?a=1'), {{ pi: true, upstreamPath: '/?a=1' }});
        assert.deepEqual(resolvePiWebTarget({{ headers: {{}} }}, '/_next/static/app.js', ''), {{ pi: true, upstreamPath: '/_next/static/app.js' }});
        assert.deepEqual(resolvePiWebTarget({{ headers: {{}} }}, '/api/skills', ''), {{ pi: true, upstreamPath: '/api/skills' }});
        assert.equal(resolvePiWebTarget({{ headers: {{}} }}, '/api/sessions', ''), null); // Freehand default
        assert.deepEqual(
          resolvePiWebTarget({{ headers: {{ referer: 'https://host:8443/pi/' }} }}, '/api/sessions', ''),
          {{ pi: true, upstreamPath: '/api/sessions' }},
        );
        assert.deepEqual(
          resolvePiWebTarget({{ headers: {{ referer: 'https://host:8443/pi/' }} }}, '/sw.js', ''),
          {{ blockStatus: 404 }},
        );

        // 2. Live HTTP forwarding behind Freehand auth

        const fh = http.createServer((req, res) => {{
          res.writeHead(200, {{ 'Content-Type': 'application/json' }});
          res.end(JSON.stringify({{ app: 'freehand', url: req.url }}));
        }});
        const pi = http.createServer((req, res) => {{
          res.writeHead(200, {{ 'Content-Type': 'application/json' }});
          res.end(JSON.stringify({{ app: 'pi-web', url: req.url, host: req.headers.host, cookie: req.headers.cookie || '' }}));
        }});
        await new Promise((r) => fh.listen(0, '127.0.0.1', r));
        await new Promise((r) => pi.listen(0, '127.0.0.1', r));

        const {{ createRoutingState }} = require({json.dumps(str(PROXY_SCRIPT))});
        const routing = createRoutingState({{
          targetPort: fh.address().port,
          tokenFile: tokFile,
          fallbackTokenFile: tokFile,
          routingFile: path.join(tmp, 'routing.json'),
        }});
        const proxy = createProxyServer({{
          routing,
          piWebPort: pi.address().port,
        }});
        await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${{proxy.address().port}}`;

        // Unauthenticated /pi/ must NOT reach pi-web
        const unauth = await fetch(`${{base}}/pi/`, {{ headers: {{ Accept: 'application/json' }} }});
        assert.equal(unauth.status, 401);

        // Login via Freehand password form
        const login = await fetch(`${{base}}/login`, {{
          method: 'POST',
          headers: {{ 'Content-Type': 'application/x-www-form-urlencoded' }},
          body: 'password=secret123&return_to=/pi/',
          redirect: 'manual',
        }});
        assert.equal(login.status, 302);
        const cookie = login.headers.get('set-cookie').split(';')[0];

        // `/pi` redirects to `/pi/`
        const redir = await fetch(`${{base}}/pi`, {{ headers: {{ Cookie: cookie }}, redirect: 'manual' }});
        assert.equal(redir.status, 302);
        assert.equal(redir.headers.get('location'), '/pi/');

        // `/` hits Freehand
        const fhRes = await (await fetch(`${{base}}/api/sessions`, {{ headers: {{ Cookie: cookie }} }})).json();
        assert.equal(fhRes.app, 'freehand');

        // `/pi/` hits pi-web with rewritten host and stripped Freehand cookie
        const piRes = await (await fetch(`${{base}}/pi/`, {{ headers: {{ Cookie: cookie }} }})).json();
        assert.equal(piRes.app, 'pi-web');
        assert.equal(piRes.url, '/');
        assert.equal(piRes.host, `127.0.0.1:${{pi.address().port}}`);
        assert.equal(piRes.cookie, '');

        // Shared `/api/sessions` with Referer `/pi/` hits pi-web
        const piApi = await (await fetch(`${{base}}/api/sessions`, {{ headers: {{ Cookie: cookie, Referer: `${{base}}/pi/` }} }})).json();
        assert.equal(piApi.app, 'pi-web');

        // `/sw.js` from `/pi/` is blocked so it never hijacks `/`
        const swRes = await fetch(`${{base}}/sw.js`, {{ headers: {{ Cookie: cookie, Referer: `${{base}}/pi/` }} }});
        assert.equal(swRes.status, 404);

        proxy.close();
        fh.close();
        pi.close();
        fs.rmSync(tmp, {{ recursive: true, force: true }});
        """
        proc = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr + proc.stdout)

    def test_agent_browser_dashboard_subpath_and_referer_routing(self):
        js = rf"""
        import assert from 'node:assert/strict';
        import http from 'node:http';
        import net from 'node:net';
        import fs from 'node:fs';
        import os from 'node:os';
        import path from 'node:path';
        import {{ createRequire }} from 'node:module';

        const require = createRequire(import.meta.url);
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-ab-'));
        const pwFile = path.join(tmp, 'pw');
        const tokFile = path.join(tmp, 'tok');
        fs.writeFileSync(pwFile, 'secret123\n');
        fs.writeFileSync(tokFile, 'tok123\n');
        process.env.FREEHAND_PASSWORD_FILE = pwFile;
        process.env.FREEHAND_TOKEN_FILE = tokFile;

        const {{ createProxyServer, createRoutingState, resolveBrowserTarget, rewriteBrowserHtml, rewriteBrowserTurbopack }} = require({json.dumps(str(PROXY_SCRIPT))});

        // 1. Unit checks for /browser route classification
        assert.deepEqual(resolveBrowserTarget({{ headers: {{}} }}, '/browser', ''), {{ redirect: '/browser/' }});
        assert.deepEqual(resolveBrowserTarget({{ headers: {{}} }}, '/browser/', ''), {{ browser: true, upstreamPath: '/' }});
        assert.deepEqual(resolveBrowserTarget({{ headers: {{}} }}, '/browser/_next/static/app.js', ''), {{ browser: true, upstreamPath: '/_next/static/app.js' }});
        assert.deepEqual(resolveBrowserTarget({{ headers: {{}} }}, '/api/exec', ''), {{ browser: true, upstreamPath: '/api/exec' }});
        assert.deepEqual(resolveBrowserTarget({{ headers: {{}} }}, '/api/kill', ''), {{ browser: true, upstreamPath: '/api/kill' }});
        assert.deepEqual(resolveBrowserTarget({{ headers: {{}} }}, '/api/chat/status', ''), {{ browser: true, upstreamPath: '/api/chat/status' }});
        assert.deepEqual(resolveBrowserTarget({{ headers: {{}} }}, '/api/session/58168/stream', ''), {{ browser: true, upstreamPath: '/api/session/58168/stream' }});
        assert.equal(resolveBrowserTarget({{ headers: {{}} }}, '/api/sessions', ''), null);
        assert.equal(resolveBrowserTarget({{ headers: {{ referer: 'https://host:8443/pi/' }} }}, '/api/sessions', ''), null);
        assert.deepEqual(
          resolveBrowserTarget({{ headers: {{ referer: 'https://host:8443/browser/' }} }}, '/api/sessions', ''),
          {{ browser: true, upstreamPath: '/api/sessions' }},
        );
        assert.deepEqual(
          resolveBrowserTarget({{ headers: {{ referer: 'https://host:8443/browser/' }} }}, '/_next/static/lazy.js', ''),
          {{ browser: true, upstreamPath: '/_next/static/lazy.js' }},
        );
        assert.deepEqual(
          resolveBrowserTarget({{ headers: {{ referer: 'https://host:8443/browser/' }} }}, '/favicon.ico', '?v=1'),
          {{ browser: true, upstreamPath: '/favicon.ico?v=1' }},
        );

        const rewritten = rewriteBrowserHtml(Buffer.from('<link href="/_next/static/a.css"/><link href="/favicon.ico?x=1"/><script>["\\/_next/static/b.js","/_next/static/c.js"]</script>')).toString('utf8');
        assert.ok(rewritten.includes('href="/browser/_next/static/a.css"'), rewritten);
        assert.ok(rewritten.includes('href="/browser/favicon.ico?x=1"'), rewritten);
        assert.ok(rewritten.includes('"/browser/_next/static/c.js"'), rewritten);

        const flightInput = 'self.__next_f.push([1,"[\\"/_next/static/chunks/main.js\\",\\"/favicon.ico?v=2\\"]"])';
        const flightRewritten = rewriteBrowserHtml(Buffer.from(flightInput)).toString('utf8');
        assert.ok(flightRewritten.includes('\\"/browser/_next/static/chunks/main.js\\"'), flightRewritten);
        assert.ok(flightRewritten.includes('\\"/browser/favicon.ico?v=2\\"'), flightRewritten);

        const tbInput = '(()=>{{if(!Array.isArray(globalThis.TURBOPACK))return;let t="/_next/",r="";return t+r}})()';
        const tbRewritten = rewriteBrowserTurbopack(Buffer.from(tbInput)).toString('utf8');
        assert.ok(tbRewritten.includes('let t="/browser/_next/"'), tbRewritten);

        // 2. Live HTTP + WS proxy checks behind Freehand auth alongside pi-web and Freehand
        const fh = http.createServer((req, res) => {{
          res.writeHead(200, {{ 'Content-Type': 'application/json' }});
          res.end(JSON.stringify({{ app: 'freehand', url: req.url }}));
        }});
        const pi = http.createServer((req, res) => {{
          res.writeHead(200, {{ 'Content-Type': 'application/json' }});
          res.end(JSON.stringify({{ app: 'pi-web', url: req.url }}));
        }});
        const browser = http.createServer((req, res) => {{
          if (req.url === '/') {{
            res.writeHead(200, {{ 'Content-Type': 'text/html; charset=utf-8' }});
            res.end('<script src="/_next/static/chunks/main.js"></script><link rel="icon" href="/favicon.ico?abc"/>');
            return;
          }}
          if (req.url === '/_next/static/chunks/turbopack-abc123.js') {{
            res.writeHead(200, {{ 'Content-Type': 'application/javascript; charset=utf-8' }});
            res.end('let t="/_next/";console.log(t);');
            return;
          }}
          res.writeHead(200, {{ 'Content-Type': 'application/json' }});
          res.end(JSON.stringify({{
            app: 'browser',
            url: req.url,
            host: req.headers.host,
            origin: req.headers.origin || '',
            cookie: req.headers.cookie || '',
            referer: req.headers.referer || '',
          }}));
        }});
        browser.on('upgrade', (req, sock) => {{
          sock.write(
            'HTTP/1.1 101 Switching Protocols\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `X-Saw-Url: ${{req.url}}\r\n` +
            `X-Saw-Host: ${{req.headers.host}}\r\n` +
            `X-Saw-Origin: ${{req.headers.origin || ''}}\r\n` +
            `X-Saw-Cookie: ${{req.headers.cookie || ''}}\r\n` +
            '\r\n'
          );
          sock.end();
        }});

        await new Promise((r) => fh.listen(0, '127.0.0.1', r));
        await new Promise((r) => pi.listen(0, '127.0.0.1', r));
        await new Promise((r) => browser.listen(0, '127.0.0.1', r));

        const routing = createRoutingState({{
          targetPort: fh.address().port,
          tokenFile: tokFile,
          fallbackTokenFile: tokFile,
          routingFile: path.join(tmp, 'routing.json'),
        }});
        const proxy = createProxyServer({{
          routing,
          piWebPort: pi.address().port,
          browserPort: browser.address().port,
        }});
        await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${{proxy.address().port}}`;

        const unauth = await fetch(`${{base}}/browser/`, {{ headers: {{ Accept: 'application/json' }} }});
        assert.equal(unauth.status, 401);
        const unauthExec = await fetch(`${{base}}/api/exec`, {{ method: 'POST', headers: {{ Accept: 'application/json' }} }});
        assert.equal(unauthExec.status, 401);

        const login = await fetch(`${{base}}/login`, {{
          method: 'POST',
          headers: {{ 'Content-Type': 'application/x-www-form-urlencoded' }},
          body: 'password=secret123&return_to=/browser/',
          redirect: 'manual',
        }});
        assert.equal(login.status, 302);
        assert.equal(login.headers.get('location'), '/browser/');
        const cookie = login.headers.get('set-cookie').split(';')[0];

        // /browser redirects to /browser/
        const redir = await fetch(`${{base}}/browser`, {{ headers: {{ Cookie: cookie }}, redirect: 'manual' }});
        assert.equal(redir.status, 302);
        assert.equal(redir.headers.get('location'), '/browser/');

        // /browser/ rewrites /_next/ and /favicon.ico
        const html = await (await fetch(`${{base}}/browser/`, {{ headers: {{ Cookie: cookie }} }})).text();
        assert.ok(html.includes('src="/browser/_next/static/chunks/main.js"'), html);
        assert.ok(html.includes('href="/browser/favicon.ico?abc"'), html);

        // /browser/_next/static/chunks/turbopack-*.js rewrites Turbopack base prefix
        const tbJs = await (await fetch(`${{base}}/browser/_next/static/chunks/turbopack-abc123.js`, {{ headers: {{ Cookie: cookie }} }})).text();
        assert.equal(tbJs, 'let t="/browser/_next/";console.log(t);');

        // Shared routes separate Freehand, pi-web, and dashboard cleanly
        assert.equal((await (await fetch(`${{base}}/api/sessions`, {{ headers: {{ Cookie: cookie }} }})).json()).app, 'freehand');
        assert.equal((await (await fetch(`${{base}}/api/sessions`, {{ headers: {{ Cookie: cookie, Referer: `${{base}}/pi/` }} }})).json()).app, 'pi-web');
        const bApi = await (await fetch(`${{base}}/api/sessions`, {{ headers: {{ Cookie: cookie, Referer: `${{base}}/browser/`, Origin: base }} }})).json();
        assert.equal(bApi.app, 'browser');
        assert.equal(bApi.host, `127.0.0.1:${{browser.address().port}}`);
        assert.equal(bApi.origin, `http://127.0.0.1:${{browser.address().port}}`);
        assert.equal(bApi.referer, `http://127.0.0.1:${{browser.address().port}}/`);
        assert.equal(bApi.cookie, '');

        // /_next/* from /browser/ tab vs /pi/ tab
        assert.equal((await (await fetch(`${{base}}/_next/static/lazy.js`, {{ headers: {{ Cookie: cookie, Referer: `${{base}}/browser/` }} }})).json()).app, 'browser');
        assert.equal((await (await fetch(`${{base}}/_next/static/lazy.js`, {{ headers: {{ Cookie: cookie, Referer: `${{base}}/pi/` }} }})).json()).app, 'pi-web');

        // Authenticated WS upgrade to /api/session/58168/stream
        const authWs = await new Promise((resolve) => {{
          const s = net.connect(proxy.address().port, '127.0.0.1', () => {{
            s.write(
              'GET /api/session/58168/stream HTTP/1.1\r\n' +
              `Host: 127.0.0.1:${{proxy.address().port}}\r\n` +
              `Origin: ${{base}}\r\n` +
              `Cookie: ${{cookie}}\r\n` +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              'Sec-WebSocket-Version: 13\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
              '\r\n'
            );
          }});
          let buf = '';
          s.on('data', (c) => {{ buf += c.toString(); }});
          s.on('end', () => resolve(buf));
          s.on('error', () => resolve(buf));
        }});
        assert.ok(authWs.startsWith('HTTP/1.1 101'), authWs);
        assert.ok(authWs.includes('X-Saw-Url: /api/session/58168/stream\r\n'), authWs);
        assert.ok(authWs.includes(`X-Saw-Host: 127.0.0.1:${{browser.address().port}}\r\n`), authWs);
        assert.ok(authWs.includes('X-Saw-Cookie: \r\n'), authWs);

        proxy.close();
        fh.close();
        pi.close();
        browser.close();
        fs.rmSync(tmp, {{ recursive: true, force: true }});
        """
        proc = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr + proc.stdout)

if __name__ == "__main__":
    unittest.main()
