import json
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROXY_SCRIPT = ROOT / "scripts" / "gemini-gateway-proxy.mjs"
NODE_BIN = shutil.which("node") or "node"


class GeminiGatewayProxyTests(unittest.TestCase):
    def test_hold_release_host_rewrite_and_in_flight_preservation(self):
        js = f"""
        import assert from 'node:assert/strict';
        import http from 'node:http';
        import {{ createGeminiProxy }} from {json.dumps(PROXY_SCRIPT.as_uri())};

        const listen = (srv, port = 0) => new Promise((r) => srv.listen(port, '127.0.0.1', () => r(srv.address().port)));
        const closeSrv = (srv) => new Promise((r) => {{
          srv.closeIdleConnections?.();
          srv.closeAllConnections?.();
          srv.close(() => r());
        }});

        const makeBackend = (tag, expectedPort) => http.createServer((req, res) => {{
          if (req.url === '/health') {{
            res.writeHead(200, {{ 'Content-Type': 'application/json' }});
            res.end(JSON.stringify({{ status: 'ok', tag }}));
            return;
          }}
          if (req.url === '/slow') {{
            res.writeHead(200, {{ 'Content-Type': 'text/event-stream' }});
            res.write(`data: ${{tag}}-1\\n\\n`);
            setTimeout(() => res.end(`data: ${{tag}}-2\\n\\n`), 300);
            return;
          }}
          let body = '';
          req.on('data', (c) => body += c);
          req.on('end', () => {{
            res.writeHead(200, {{ 'Content-Type': 'application/json' }});
            res.end(JSON.stringify({{
              tag,
              host: req.headers.host,
              origin: req.headers.origin,
              fwdHost: req.headers['x-forwarded-host'],
              body,
            }}));
          }});
        }});

        const b1 = makeBackend('g1');
        const targetPort = await listen(b1);

        const proxy = createGeminiProxy({{
          listenPort: 0,
          targetPort,
          controlPort: 0,
          holdMaxMs: 10000,
          retryWindowMs: 5000,
        }});
        const addrs = await proxy.listen({{ reusePort: false }});

        const httpCall = (port, path, method = 'GET', body = null) => new Promise((resolve, reject) => {{
          const req = http.request({{
            host: '127.0.0.1',
            port,
            path,
            method,
            headers: {{ Host: `127.0.0.1:${{addrs.proxyPort}}`, Origin: `http://127.0.0.1:${{addrs.proxyPort}}` }},
          }}, (res) => {{
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({{ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }}));
          }});
          req.on('error', reject);
          if (body) req.write(body);
          req.end();
        }});

        try {{
          // 1. Start slow request on g1
          const slowP = httpCall(addrs.proxyPort, '/slow');
          await new Promise((r) => setTimeout(r, 50));

          // 2. Arm rollover -> waits for slowP, does not abort it
          const armP = httpCall(addrs.controlPort, '/rollover/arm?timeoutMs=5000', 'POST');
          const [slowRes, armRes] = await Promise.all([slowP, armP]);
          assert.equal(slowRes.status, 200);
          assert.ok(slowRes.body.includes('g1-1') && slowRes.body.includes('g1-2'));
          assert.equal(JSON.parse(armRes.body).held, true);

          // 3. Stop g1 completely and send request while held
          await closeSrv(b1);
          const heldP = httpCall(addrs.proxyPort, '/v1/chat/completions', 'POST', '{{"hello":1}}');
          await new Promise((r) => setTimeout(r, 100));
          assert.equal(proxy.getState().queuedRequests, 1);

          // 4. Start g2 on targetPort and release
          const b2 = makeBackend('g2');
          await listen(b2, targetPort);
          const relRes = await httpCall(addrs.controlPort, '/rollover/release?waitMs=5000', 'POST');
          assert.equal(relRes.status, 200);

          const ans = await heldP;
          assert.equal(ans.status, 200);
          const parsed = JSON.parse(ans.body);
          assert.equal(parsed.tag, 'g2');
          assert.equal(parsed.host, `127.0.0.1:${{targetPort}}`);
          assert.equal(parsed.origin, `http://127.0.0.1:${{targetPort}}`);
          assert.equal(parsed.fwdHost, `127.0.0.1:${{addrs.proxyPort}}`);
          assert.equal(parsed.body, '{{"hello":1}}');

          await closeSrv(b2);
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


if __name__ == "__main__":
    unittest.main()
