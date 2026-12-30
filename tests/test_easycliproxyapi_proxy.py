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



    def test_cooldown_wait_parsers_and_waitability(self):
        js = f"""
        import assert from 'node:assert/strict';
        import {{ parseDurationPartsSec, parseCooldownWaitMs, isWaitablePool429 }} from {json.dumps(PROXY_SCRIPT.as_uri())};

        assert.equal(parseDurationPartsSec('59.5s'), 59.5);
        assert.equal(parseDurationPartsSec('17 hours, 45 minutes'), 17 * 3600 + 45 * 60);
        assert.equal(parseDurationPartsSec('17h1m36.5s or upgrade'), 17 * 3600 + 60 + 36.5);
        assert.equal(parseDurationPartsSec('2 hours and 5 minutes'), 2 * 3600 + 5 * 60);
        assert.equal(parseDurationPartsSec('500ms'), 0.5);

        // Picks smallest meaningful (>2s) hint + 1s safety margin, clamped to maxSleepMs
        const soonIso = new Date(Date.now() + 18_000).toISOString().replace(/\\.\\d{{3}}Z$/, 'Z');
        const wIso = parseCooldownWaitMs(
          {{ 'retry-after': '1' }},
          JSON.stringify({{ error: {{ message: `earliest available at ${{soonIso}}; resets in 17 hours` }} }}),
          1,
          {{ minSleepMs: 5000, maxSleepMs: 300_000 }},
        );
        assert.ok(wIso >= 15_000 && wIso <= 22_000, `unexpected wIso=${{wIso}}`);

        // Go compound retry string falls back to maxSleepMs when far away
        const wFar = parseCooldownWaitMs(
          {{ 'retry-after': '1' }},
          JSON.stringify({{ error: {{ message: 'Please retry in 17h1m36.687837804s or upgrade' }} }}),
          1,
          {{ minSleepMs: 5000, maxSleepMs: 300_000 }},
        );
        assert.equal(wFar, 300_000);

        // Retry-After <= 2 with no body hint uses bounded exponential backoff
        assert.equal(parseCooldownWaitMs({{ 'retry-after': '1' }}, '{{"error":{{"message":"NATIVE_QUOTA_INSUFFICIENT"}}}}', 1, {{ minSleepMs: 5000, maxSleepMs: 60_000 }}), 5000);
        assert.equal(parseCooldownWaitMs({{ 'retry-after': '1' }}, '{{"error":{{"message":"NATIVE_QUOTA_INSUFFICIENT"}}}}', 2, {{ minSleepMs: 5000, maxSleepMs: 60_000 }}), 10000);
        assert.equal(parseCooldownWaitMs({{ 'retry-after': '1' }}, '{{"error":{{"message":"NATIVE_QUOTA_INSUFFICIENT"}}}}', 3, {{ minSleepMs: 5000, maxSleepMs: 60_000 }}), 20000);

        // Waitability: AI Studio quota message mentioning "billing details" MUST remain waitable
        assert.equal(isWaitablePool429(429, {{}}, 'You exceeded your current quota, please check your plan and billing details.'), true);
        assert.equal(isWaitablePool429(429, {{ 'x-should-retry': 'false' }}, 'quota'), false);
        assert.equal(isWaitablePool429(429, {{}}, 'This account has been disabled for violation of terms of service'), false);
        assert.equal(isWaitablePool429(403, {{}}, 'forbidden'), false);
        """
        res = subprocess.run([NODE_BIN, "--input-type=module", "-e", js], capture_output=True, text=True, check=False)
        self.assertEqual(res.returncode, 0, res.stderr + "\n" + res.stdout)

    def test_cooldown_wait_streams_keepalive_recovers_and_allows_rollover(self):
        js = f"""
        import assert from 'node:assert/strict';
        import http from 'node:http';
        import {{ createEasyProxy }} from {json.dumps(PROXY_SCRIPT.as_uri())};

        const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
        const closeSrv = (srv) => new Promise((r) => {{ srv.closeAllConnections?.(); srv.close(() => r()); }});

        let calls = 0;
        const seenBodies = [];
        const core = http.createServer((req, res) => {{
          if (req.url === '/healthz') {{
            res.writeHead(200);
            res.end('ok');
            return;
          }}
          const chunks = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {{
            calls++;
            seenBodies.push(Buffer.concat(chunks).toString('utf8'));
            if (req.url === '/backend-api/codex/responses' && calls === 1) {{
              res.writeHead(429, {{ 'Content-Type': 'application/json', 'Retry-After': '1' }});
              res.end(JSON.stringify({{ error: {{ code: 'model_cooldown', message: 'All cooling' }} }}));
              return;
            }}
            res.writeHead(200, {{ 'Content-Type': 'text/event-stream' }});
            res.end('data: {{"type":"response.completed","ok":true}}\\n\\n');
          }});
        }});
        const web = http.createServer((req, res) => {{
          res.writeHead(200);
          res.end('ok');
        }});
        const coreTargetPort = await listen(core);
        const webTargetPort = await listen(web);
        const proxy = createEasyProxy({{
          coreListenPort: 0, webListenPort: 0, controlListenPort: 0,
          coreTargetPort, webTargetPort,
          cooldownWaitEnabled: true,
          cooldownWaitMaxMs: 5000,
          cooldownWaitMinSleepMs: 120,
          cooldownWaitMaxSleepMs: 500,
          cooldownWaitKeepaliveMs: 40,
        }});
        const addrs = await proxy.listen({{ reusePort: false }});

        const post = (path, payload) => new Promise((resolve, reject) => {{
          const body = JSON.stringify(payload);
          const req = http.request({{
            host: '127.0.0.1', port: addrs.corePort, path, method: 'POST',
            headers: {{ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }},
          }}, (res) => {{
            const out = [];
            res.on('data', (c) => out.push(c));
            res.on('end', () => resolve({{ status: res.statusCode, headers: res.headers, body: Buffer.concat(out).toString('utf8') }}));
          }});
          req.on('error', reject);
          req.end(body);
        }});
        const ctrl = (path, method = 'GET') => new Promise((resolve, reject) => {{
          const req = http.request({{ host: '127.0.0.1', port: addrs.controlPort, path, method }}, (res) => {{
            const out = [];
            res.on('data', (c) => out.push(c));
            res.on('end', () => resolve({{ status: res.statusCode, body: JSON.parse(Buffer.concat(out).toString('utf8')) }}));
          }});
          req.on('error', reject);
          req.end();
        }});
        try {{
          const payload = {{ model: 'gemini-helium-pool', stream: true, input: [{{ role: 'user', content: 'hi' }}] }};
          const reqPromise = post('/backend-api/codex/responses', payload);
          await new Promise((r) => setTimeout(r, 50));

          // While sleeping on cooldown timer, /status shows waitingCoreRequests=1 and /rollover/arm succeeds (not blocked)
          const st = await ctrl('/status');
          assert.equal(st.body.waitingCoreRequests, 1);
          const arm = await ctrl('/rollover/arm?timeoutMs=200', 'POST');
          assert.equal(arm.status, 200);
          assert.equal(arm.body.held, true);
          await ctrl('/rollover/release?waitMs=500', 'POST');

          const resp = await reqPromise;
          assert.equal(resp.status, 200);
          assert.ok(resp.body.includes(': waiting-for-quota'), `missing keepalive: ${{resp.body}}`);
          assert.ok(resp.body.includes('response.completed'), `missing completion: ${{resp.body}}`);
          assert.equal(calls, 2);
          assert.equal(seenBodies[0], seenBodies[1]);
        }} finally {{
          proxy.close();
          await Promise.all([closeSrv(core), closeSrv(web)]);
        }}
        """
        res = subprocess.run([NODE_BIN, "--input-type=module", "-e", js], capture_output=True, text=True, check=False)
        self.assertEqual(res.returncode, 0, res.stderr + "\n" + res.stdout)

    def test_cooldown_wait_budget_exhausted_and_client_abort(self):
        js = f"""
        import assert from 'node:assert/strict';
        import http from 'node:http';
        import {{ createEasyProxy }} from {json.dumps(PROXY_SCRIPT.as_uri())};

        const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
        const closeSrv = (srv) => new Promise((r) => {{ srv.closeAllConnections?.(); srv.close(() => r()); }});

        let calls = 0;
        const core = http.createServer((req, res) => {{
          req.resume();
          req.on('end', () => {{
            calls++;
            res.writeHead(429, {{ 'Content-Type': 'application/json', 'Retry-After': '1' }});
            res.end(JSON.stringify({{ error: {{ code: 'model_cooldown', message: 'still cooling' }} }}));
          }});
        }});
        const web = http.createServer((req, res) => {{ res.writeHead(200); res.end('ok'); }});
        const coreTargetPort = await listen(core);
        const webTargetPort = await listen(web);
        const proxy = createEasyProxy({{
          coreListenPort: 0, webListenPort: 0, controlListenPort: 0,
          coreTargetPort, webTargetPort,
          cooldownWaitEnabled: true,
          cooldownWaitMaxMs: 280,
          cooldownWaitMinSleepMs: 110,
          cooldownWaitMaxSleepMs: 150,
          cooldownWaitKeepaliveMs: 40,
        }});
        const addrs = await proxy.listen({{ reusePort: false }});

        const post = (path, payload) => new Promise((resolve, reject) => {{
          const body = JSON.stringify(payload);
          const req = http.request({{
            host: '127.0.0.1', port: addrs.corePort, path, method: 'POST',
            headers: {{ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }},
          }}, (res) => {{
            const out = [];
            res.on('data', (c) => out.push(c));
            res.on('end', () => resolve({{ status: res.statusCode, headers: res.headers, body: Buffer.concat(out).toString('utf8') }}));
          }});
          req.on('error', reject);
          req.end(body);
        }});

        try {{
          // 1. Streaming budget exhaustion emits response.failed with Cooldown wait budget exhausted
          calls = 0;
          const sResp = await post('/backend-api/codex/responses', {{ model: 'pool', stream: true }});
          assert.equal(sResp.status, 200);
          assert.ok(sResp.body.includes('event: response.failed'), sResp.body);
          assert.ok(sResp.body.includes('Cooldown wait budget exhausted'), sResp.body);
          assert.ok(calls >= 2, `expected retries before exhaustion, got ${{calls}}`);

          // 2. Non-stream budget exhaustion returns 429 with x-should-retry: false
          calls = 0;
          const nResp = await post('/v1/chat/completions', {{ model: 'pool', stream: false }});
          assert.equal(nResp.status, 429);
          assert.equal(nResp.headers['x-should-retry'], 'false');
          assert.ok(nResp.body.includes('Cooldown wait budget exhausted'), nResp.body);

          // 3. Client abort cancels waiting timer and does NOT retry afterwards
          calls = 0;
          const req = http.request({{
            host: '127.0.0.1', port: addrs.corePort, path: '/backend-api/codex/responses', method: 'POST',
            headers: {{ 'Content-Type': 'application/json' }},
          }});
          req.on('error', () => {{}});
          req.end(JSON.stringify({{ model: 'pool', stream: true }}));
          await new Promise((r) => setTimeout(r, 40));
          req.destroy();
          await new Promise((r) => setTimeout(r, 260));
          assert.equal(calls, 1, `aborted request must not retry, got ${{calls}}`);
          assert.equal(proxy.getState().activeCoreRequests, 0);
          assert.equal(proxy.getState().waitingCoreRequests, 0);
        }} finally {{
          proxy.close();
          await Promise.all([closeSrv(core), closeSrv(web)]);
        }}
        """
        res = subprocess.run([NODE_BIN, "--input-type=module", "-e", js], capture_output=True, text=True, check=False)
        self.assertEqual(res.returncode, 0, res.stderr + "\n" + res.stdout)


    def test_cooldown_wait_catches_200_sse_bootstrap_errors_and_preserves_normal_stream(self):
        js = f"""
        import assert from 'node:assert/strict';
        import http from 'node:http';
        import {{ createEasyProxy, classifyBootstrapSseEvent }} from {json.dumps(PROXY_SCRIPT.as_uri())};

        // Direct unit checks on classifyBootstrapSseEvent
        assert.equal(classifyBootstrapSseEvent([': keepalive']).action, 'buffer');
        assert.equal(classifyBootstrapSseEvent(['event: ping', 'data: {{}}']).action, 'buffer');
        assert.equal(classifyBootstrapSseEvent(['event: response.in_progress', 'data: {{"type":"response.in_progress","sequence_number":1}}']).action, 'buffer');
        assert.equal(classifyBootstrapSseEvent(['event: response.created', 'data: {{"type":"response.created","sequence_number":0}}']).action, 'buffer');
        const single = classifyBootstrapSseEvent([
          'data: {{"error":{{"code":"rate_limit_exceeded","message":"You\\'ve reached your usage limit for this model (resets in 15 hours, 57 minutes). Please try again in 57389s."}},"sequence_number":2}}',
        ]);
        assert.equal(single.action, 'retry');
        assert.equal(single.isAllCooling, false);
        const cooling = classifyBootstrapSseEvent([
          'event: response.failed',
          'data: {{"type":"response.failed","response":{{"error":{{"code":"rate_limit_exceeded","message":"All available accounts for model gemini-helium are cooling down, earliest available at 2026-12-27T15:58:26Z; Daily limit: You exceeded your current quota, please check your plan and billing details."}}}}}}',
        ]);
        assert.equal(cooling.action, 'retry');
        assert.equal(cooling.isAllCooling, true);
        assert.equal(classifyBootstrapSseEvent(['event: error', 'data: {{"error":{{"code":"rate_limit_exceeded","message":"invalid api key"}}}}']).action, 'flush');
        assert.equal(classifyBootstrapSseEvent(['data: {{"type":"response.output_text.delta","delta":"hi"}}']).action, 'flush');
        assert.equal(classifyBootstrapSseEvent(['data: [DONE]']).action, 'flush');

        const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
        const closeSrv = (srv) => new Promise((r) => {{ srv.closeAllConnections?.(); srv.close(() => r()); }});

        let mode = 'single_then_ok';
        let calls = 0;
        const core = http.createServer((req, res) => {{
          req.resume();
          req.on('end', () => {{
            calls++;
            if (mode === 'single_then_ok' && calls === 1) {{
              res.writeHead(200, {{ 'Content-Type': 'text/event-stream' }});
              res.write(': keepalive\\n\\n');
              res.write('event: response.in_progress\\ndata: {{"type":"response.in_progress","sequence_number":1}}\\n\\n');
              setTimeout(() => {{
                res.end('data: {{"error":{{"code":"rate_limit_exceeded","message":"You\\'ve reached your usage limit for this model (resets in 15 hours, 57 minutes). Please try again in 57389s."}},"sequence_number":2}}\\n\\n');
              }}, 20);
              return;
            }}
            if (mode === '429_then_200err_then_ok') {{
              if (calls === 1) {{
                res.writeHead(429, {{ 'Content-Type': 'application/json', 'Retry-After': '1' }});
                res.end(JSON.stringify({{ error: {{ code: 'model_cooldown', message: 'All cooling' }} }}));
                return;
              }}
              if (calls === 2) {{
                res.writeHead(200, {{ 'Content-Type': 'text/event-stream' }});
                res.write('event: response.in_progress\\ndata: {{"type":"response.in_progress","sequence_number":1}}\\n\\n');
                setTimeout(() => {{
                  res.end('data: {{"error":{{"code":"rate_limit_exceeded","message":"All available accounts for model gemini-helium are cooling down, earliest available at 2099-01-01T00:00:00Z; Please try again in 192s."}},"sequence_number":2}}\\n\\n');
                }}, 20);
                return;
              }}
            }}
            if (mode === 'perm_200err') {{
              res.writeHead(200, {{ 'Content-Type': 'text/event-stream' }});
              res.write('event: response.in_progress\\ndata: {{"type":"response.in_progress","sequence_number":1}}\\n\\n');
              res.end('data: {{"error":{{"code":"rate_limit_exceeded","message":"invalid api key"}},"sequence_number":2}}\\n\\n');
              return;
            }}
            if (mode === 'always_200err') {{
              res.writeHead(200, {{ 'Content-Type': 'text/event-stream' }});
              res.write('event: response.in_progress\\ndata: {{"type":"response.in_progress","sequence_number":1}}\\n\\n');
              res.end('data: {{"error":{{"code":"rate_limit_exceeded","message":"All available accounts are cooling down"}},"sequence_number":2}}\\n\\n');
              return;
            }}
            res.writeHead(200, {{ 'Content-Type': 'text/event-stream' }});
            res.write('event: response.created\\ndata: {{"type":"response.created","sequence_number":0}}\\n\\n');
            res.write('data: {{"type":"response.output_text.delta","delta":"hello"}}\\n\\n');
            res.end('data: {{"type":"response.completed","ok":true}}\\n\\n');
          }});
        }});
        const web = http.createServer((req, res) => {{ res.writeHead(200); res.end('ok'); }});
        const coreTargetPort = await listen(core);
        const webTargetPort = await listen(web);
        const proxy = createEasyProxy({{
          coreListenPort: 0, webListenPort: 0, controlListenPort: 0,
          coreTargetPort, webTargetPort,
          cooldownWaitEnabled: true,
          cooldownWaitMaxMs: 900,
          cooldownWaitMinSleepMs: 80,
          cooldownWaitMaxSleepMs: 300,
          cooldownWaitKeepaliveMs: 40,
        }});
        const addrs = await proxy.listen({{ reusePort: false }});

        const post = (path, payload) => new Promise((resolve, reject) => {{
          const body = JSON.stringify(payload);
          const req = http.request({{
            host: '127.0.0.1', port: addrs.corePort, path, method: 'POST',
            headers: {{ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }},
          }}, (res) => {{
            const out = [];
            res.on('data', (c) => out.push(c));
            res.on('end', () => resolve({{ status: res.statusCode, headers: res.headers, body: Buffer.concat(out).toString('utf8') }}));
          }});
          req.on('error', reject);
          req.end(body);
        }});

        try {{
          // 1. Primary 200 SSE single-account error retries quickly (<< 57389s) and completes cleanly
          mode = 'single_then_ok';
          calls = 0;
          const t0 = Date.now();
          const r1 = await post('/backend-api/codex/responses', {{ model: 'gemini-helium-pool', stream: true }});
          const dt1 = Date.now() - t0;
          assert.equal(r1.status, 200);
          assert.equal(calls, 2);
          assert.ok(dt1 < 800, `single-account 200 SSE error slept too long: ${{dt1}}ms`);
          assert.ok(r1.body.includes(': waiting-for-quota'), r1.body);
          assert.ok(r1.body.includes('response.completed'), r1.body);
          assert.equal((r1.body.match(/event: response\\.created/g) || []).length, 1, r1.body);
          assert.ok(!r1.body.includes('rate_limit_exceeded'), r1.body);

          // 2. 429 -> sseKeepaliveStarted -> 200 SSE cooling error -> retry -> ok
          mode = '429_then_200err_then_ok';
          calls = 0;
          const r2 = await post('/backend-api/codex/responses', {{ model: 'gemini-helium-pool', stream: true }});
          assert.equal(r2.status, 200);
          assert.equal(calls, 3);
          assert.ok(r2.body.includes('response.completed'), r2.body);
          assert.ok(!r2.body.includes('rate_limit_exceeded'), r2.body);

          // 3. Normal 200 SSE stream passes through with exact single frames
          mode = 'normal';
          calls = 0;
          const r3 = await post('/backend-api/codex/responses', {{ model: 'gemini-helium-pool', stream: true }});
          assert.equal(r3.status, 200);
          assert.equal(calls, 1);
          assert.equal((r3.body.match(/event: response\\.created/g) || []).length, 1, r3.body);
          assert.ok(r3.body.includes('response.output_text.delta'), r3.body);
          assert.ok(r3.body.includes('response.completed'), r3.body);

          // 4. Permanent error inside 200 SSE flushes verbatim without retrying
          mode = 'perm_200err';
          calls = 0;
          const r4 = await post('/backend-api/codex/responses', {{ model: 'gemini-helium-pool', stream: true }});
          assert.equal(r4.status, 200);
          assert.equal(calls, 1);
          assert.ok(r4.body.includes('invalid api key'), r4.body);

          // 5. Repeated 200 SSE error exhausts budget cleanly with non-retryable marker
          mode = 'always_200err';
          calls = 0;
          const r5 = await post('/backend-api/codex/responses', {{ model: 'gemini-helium-pool', stream: true }});
          assert.equal(r5.status, 200);
          assert.ok(calls >= 2, `expected retries before exhaustion, got ${{calls}}`);
          assert.ok(r5.body.includes('event: response.failed'), r5.body);
          assert.ok(r5.body.includes('Cooldown wait budget exhausted'), r5.body);
        }} finally {{
          proxy.close();
          await Promise.all([closeSrv(core), closeSrv(web)]);
        }}
        """
        res = subprocess.run([NODE_BIN, "--input-type=module", "-e", js], capture_output=True, text=True, check=False)
        self.assertEqual(res.returncode, 0, res.stderr + "\n" + res.stdout)

    def test_cooldown_wait_retries_upstream_stream_502_with_bounded_cap(self):
        script = (ROOT / "scripts" / "easycliproxyapi-proxy.mjs").as_uri()
        js = f"""
        import assert from 'node:assert/strict';
        import http from 'node:http';
        import {{ createEasyProxy, isRetryableUpstreamStream502 }} from {json.dumps(script)};

        assert.equal(isRetryableUpstreamStream502(502, '{{"error":"upstream stream returned an error payload"}}'), true);
        assert.equal(isRetryableUpstreamStream502(502, 'Bad Gateway'), false);
        assert.equal(isRetryableUpstreamStream502(500, 'upstream stream returned an error payload'), false);

        const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
        const closeSrv = (srv) => new Promise((r) => srv.close(() => r()));

        let mode = 'recover_on_3';
        let calls = 0;

        const core = http.createServer((req, res) => {{
          req.resume();
          req.on('end', () => {{
            calls++;
            if (mode === 'recover_on_3' && calls <= 2) {{
              res.writeHead(502, {{ 'Content-Type': 'application/json' }});
              res.end(JSON.stringify({{ error: {{ message: 'upstream stream returned an error payload' }} }}));
              return;
            }}
            if (mode === 'always_502') {{
              res.writeHead(502, {{ 'Content-Type': 'application/json' }});
              res.end(JSON.stringify({{ error: {{ message: 'upstream stream returned an error payload' }} }}));
              return;
            }}
            if (mode === 'plain_502') {{
              res.writeHead(502, {{ 'Content-Type': 'application/json' }});
              res.end(JSON.stringify({{ error: {{ message: 'Bad Gateway' }} }}));
              return;
            }}
            res.writeHead(200, {{ 'Content-Type': 'text/event-stream' }});
            res.end('event: response.completed\\ndata: {{"type":"response.completed"}}\\n\\n');
          }});
        }});
        const web = http.createServer((_, res) => {{ res.writeHead(200); res.end('ok'); }});

        const coreTargetPort = await listen(core);
        const webTargetPort = await listen(web);
        const proxy = createEasyProxy({{
          coreListenPort: 0,
          coreTargetPort,
          webListenPort: 0,
          webTargetPort,
          controlListenPort: 0,
          cooldownWaitEnabled: true,
          cooldownWaitMaxMs: 2000,
          cooldownWaitMinSleepMs: 30,
          cooldownWaitMaxSleepMs: 60,
          cooldownWaitKeepaliveMs: 20,
          cooldownWaitUpstreamStream502Retries: 2,
        }});
        const ports = await proxy.listen({{ reusePort: false }});

        const post = (path, payload) => new Promise((resolve, reject) => {{
          const data = JSON.stringify(payload);
          const r = http.request({{
            host: '127.0.0.1', port: ports.corePort, path, method: 'POST',
            headers: {{ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }},
          }}, (res) => {{
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({{ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }}));
          }});
          r.on('error', reject);
          r.end(data);
        }});

        try {{
          // 1. Two 502 upstream-stream errors then 200 SSE recovers seamlessly
          mode = 'recover_on_3';
          calls = 0;
          const r1 = await post('/backend-api/codex/responses', {{ model: 'gemini-helium-pool', stream: true }});
          assert.equal(r1.status, 200);
          assert.equal(calls, 3);
          assert.ok(r1.body.includes(': waiting-for-quota'), r1.body);
          assert.ok(r1.body.includes('event: response.completed'), r1.body);

          // 2. Repeated 502 upstream-stream errors stop after 2 retries (3 total calls)
          mode = 'always_502';
          calls = 0;
          const r2 = await post('/backend-api/codex/responses', {{ model: 'gemini-helium-pool', stream: true }});
          assert.equal(r2.status, 200);
          assert.equal(calls, 3);
          assert.ok(r2.body.includes('upstream stream returned an error payload'), r2.body);

          // 3. Unrelated 502 is NOT retried
          mode = 'plain_502';
          calls = 0;
          const r3 = await post('/backend-api/codex/responses', {{ model: 'gemini-helium-pool', stream: true }});
          assert.equal(r3.status, 502);
          assert.equal(calls, 1);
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
