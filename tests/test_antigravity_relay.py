import json
import os
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RELAY_SCRIPT = ROOT / "scripts" / "antigravity-relay.mjs"
NODE_BIN = shutil.which("node") or "node"


def run_node(js_code: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [NODE_BIN, "--input-type=module", "-e", js_code],
        capture_output=True,
        text=True,
        check=False,
    )


class AntigravityRelayTests(unittest.TestCase):
    def test_extract_tls_sni_and_capability_selection(self):
        js = f"""
        import assert from 'node:assert/strict';
        import {{ extractTlsSni, capabilityForHost, RelayPool }} from {json.dumps(RELAY_SCRIPT.as_uri())};

        function buildClientHello(hostname) {{
          const hostBuf = Buffer.from(hostname, 'utf8');
          const sniEntry = Buffer.concat([Buffer.from([0x00]), Buffer.alloc(2), hostBuf]);
          sniEntry.writeUInt16BE(hostBuf.length, 1);
          const sniList = Buffer.concat([Buffer.alloc(2), sniEntry]);
          sniList.writeUInt16BE(sniEntry.length, 0);
          const ext = Buffer.concat([Buffer.alloc(4), sniList]);
          ext.writeUInt16BE(0x0000, 0);
          ext.writeUInt16BE(sniList.length, 2);
          const extBlock = Buffer.concat([Buffer.alloc(2), ext]);
          extBlock.writeUInt16BE(ext.length, 0);

          const body = Buffer.concat([
            Buffer.from([0x03, 0x03]), // TLS 1.2
            Buffer.alloc(32),          // random
            Buffer.from([0x00]),       // session id len
            Buffer.from([0x00, 0x02, 0x13, 0x01]), // cipher suites
            Buffer.from([0x01, 0x00]), // compression
            extBlock,
          ]);
          const hs = Buffer.concat([Buffer.from([0x01, 0x00, 0x00, 0x00]), body]);
          hs.writeUInt16BE(body.length, 2);
          const rec = Buffer.concat([Buffer.from([0x16, 0x03, 0x01, 0x00, 0x00]), hs]);
          rec.writeUInt16BE(hs.length, 3);
          return rec;
        }}

        const hello = buildClientHello('push.clients6.google.com');
        assert.equal(extractTlsSni(hello), 'push.clients6.google.com');
        assert.equal(extractTlsSni(Buffer.from('GET / HTTP/1.1\\r\\n')), null);
        assert.equal(capabilityForHost('push.clients6.google.com'), 'push');
        assert.equal(capabilityForHost('waa-pa.clients6.google.com'), 'aistudio');
        assert.equal(capabilityForHost('api.openai.com'), 'openai');

        const pool = new RelayPool([
          {{ host: '198.51.100.1', port: 443, name: 'fast-limited', region: 'NL', seed: true }},
          {{ host: '31.58.216.201', port: 443, name: 'full-nl', region: 'NL', seed: true }},
        ]);
        pool.relays[0].latency = 50;
        pool.relays[0].capabilities = {{ aistudio: true, push: false }};
        pool.relays[1].latency = 150;
        pool.relays[1].capabilities = {{ aistudio: true, push: true }};

        assert.equal(pool.getHealthyRelays('alkalimakersuite-pa.clients6.google.com')[0].host, '198.51.100.1');
        assert.equal(pool.getHealthyRelays('push.clients6.google.com')[0].host, '31.58.216.201');
        """
        res = run_node(js)
        self.assertEqual(res.returncode, 0, res.stderr)

    def test_pre_server_hello_transparent_failover(self):
        js = f"""
        import assert from 'node:assert/strict';
        import net from 'node:net';
        import {{ RelayPool, createRelayTcpServer }} from {json.dumps(RELAY_SCRIPT.as_uri())};

        function buildClientHello(hostname) {{
          const hostBuf = Buffer.from(hostname, 'utf8');
          const sniEntry = Buffer.concat([Buffer.from([0x00]), Buffer.alloc(2), hostBuf]);
          sniEntry.writeUInt16BE(hostBuf.length, 1);
          const sniList = Buffer.concat([Buffer.alloc(2), sniEntry]);
          sniList.writeUInt16BE(sniEntry.length, 0);
          const ext = Buffer.concat([Buffer.alloc(4), sniList]);
          ext.writeUInt16BE(0x0000, 0);
          ext.writeUInt16BE(sniList.length, 2);
          const extBlock = Buffer.concat([Buffer.alloc(2), ext]);
          extBlock.writeUInt16BE(ext.length, 0);
          const body = Buffer.concat([
            Buffer.from([0x03, 0x03]), Buffer.alloc(32), Buffer.from([0x00]),
            Buffer.from([0x00, 0x02, 0x13, 0x01]), Buffer.from([0x01, 0x00]), extBlock,
          ]);
          const hs = Buffer.concat([Buffer.from([0x01, 0x00, 0x00, 0x00]), body]);
          hs.writeUInt16BE(body.length, 2);
          const rec = Buffer.concat([Buffer.from([0x16, 0x03, 0x01, 0x00, 0x00]), hs]);
          rec.writeUInt16BE(hs.length, 3);
          return rec;
        }}

        // Upstream 1: drops TCP immediately after receiving ClientHello (simulates SNI TLS EOF)
        const eofUpstream = net.createServer((sock) => {{
          sock.once('data', () => sock.destroy());
        }});
        // Upstream 2: replies with SERVER_HELLO_OK upon receiving ClientHello
        let receivedHelloLen = 0;
        const okUpstream = net.createServer((sock) => {{
          sock.once('data', (d) => {{
            receivedHelloLen = d.length;
            sock.write(Buffer.from('SERVER_HELLO_OK'));
          }});
        }});

        await new Promise(r => eofUpstream.listen(0, '127.0.0.1', r));
        await new Promise(r => okUpstream.listen(0, '127.0.0.1', r));

        const p1 = eofUpstream.address().port;
        const p2 = okUpstream.address().port;

        const pool = new RelayPool([
          {{ host: '127.0.0.1', port: p1, name: 'bad-sni', region: 'NL', seed: true }},
          {{ host: '127.0.0.1', port: p2, name: 'good-sni', region: 'NL', seed: true }},
        ]);
        pool.relays[0].latency = 10;
        pool.relays[0].capabilities = {{ push: true, aistudio: true }};
        pool.relays[1].latency = 50;
        pool.relays[1].capabilities = {{ push: true, aistudio: true }};

        const relayServer = createRelayTcpServer(pool, {{ connectTimeoutMs: 1000, handshakeTimeoutMs: 1000 }});
        await new Promise(r => relayServer.listen(0, '127.0.0.1', r));
        const relayPort = relayServer.address().port;

        const hello = buildClientHello('push.clients6.google.com');
        const reply = await new Promise((resolve, reject) => {{
          const c = net.createConnection({{ host: '127.0.0.1', port: relayPort }}, () => c.write(hello));
          c.once('data', (d) => {{ c.destroy(); resolve(d.toString('utf8')); }});
          c.once('error', reject);
        }});

        assert.equal(reply, 'SERVER_HELLO_OK');
        assert.equal(receivedHelloLen, hello.length);
        assert.equal(pool.metrics.failovers, 1);
        assert.equal(pool.isDomainCooledDown(pool.relays[0], 'push.clients6.google.com'), true);

        relayServer.close();
        eofUpstream.close();
        okUpstream.close();
        """
        res = run_node(js)
        self.assertEqual(res.returncode, 0, res.stderr)



    def test_missing_capabilities_and_ttl_quarantine(self):
        js = f"""
        import assert from 'node:assert/strict';
        import {{ RelayPool }} from {json.dumps(RELAY_SCRIPT.as_uri())};

        let now = 1_000_000;
        const pool = new RelayPool([
          {{ host: '10.0.0.1', port: 443, name: 'R1', region: 'NL' }},
          {{ host: '10.0.0.2', port: 443, name: 'R2', region: 'DE' }},
        ], {{ now: () => now }});
        pool.relays[0].healthy = true;
        pool.relays[0].capabilities = {{ aistudio: true, robin: true, cloudcode: true, push: false, geminiWeb: true }};
        pool.relays[0].latency = 100;
        pool.relays[1].healthy = true;
        pool.relays[1].capabilities = {{ aistudio: true, robin: true, cloudcode: true, push: false, geminiWeb: true }};
        pool.relays[1].latency = 150;

        assert.deepEqual(pool.missingCapabilities(), ['push']);
        assert.deepEqual(pool.getHealthyRelays('push.clients6.google.com'), []);

        // TTL quarantine excludes R1 for the TTL, then automatically restores it
        pool.quarantineRelay('10.0.0.1', 5000, 'google_geo_ru');
        assert.deepEqual(pool.getHealthyRelays('robinfrontend-pa.googleapis.com').map(r => r.host), ['10.0.0.2']);
        now += 6000;
        assert.deepEqual(pool.getHealthyRelays('robinfrontend-pa.googleapis.com').map(r => r.host), ['10.0.0.1', '10.0.0.2']);
        """
        res = run_node(js)
        self.assertEqual(res.returncode, 0, msg=res.stderr + res.stdout)

    def test_direct_fallback_only_for_push_upload_host(self):
        js = f"""
        import assert from 'node:assert/strict';
        import net from 'node:net';
        import {{ createRelayTcpServer, RelayPool }} from {json.dumps(RELAY_SCRIPT.as_uri())};

        function buildClientHello(hostname) {{
          const hostBuf = Buffer.from(hostname, 'utf8');
          const sniEntry = Buffer.concat([Buffer.from([0x00]), Buffer.alloc(2), hostBuf]);
          sniEntry.writeUInt16BE(hostBuf.length, 1);
          const sniList = Buffer.concat([Buffer.alloc(2), sniEntry]);
          sniList.writeUInt16BE(sniEntry.length, 0);
          const ext = Buffer.concat([Buffer.alloc(4), sniList]);
          ext.writeUInt16BE(0x0000, 0);
          ext.writeUInt16BE(sniList.length, 2);
          const extBlock = Buffer.concat([Buffer.alloc(2), ext]);
          extBlock.writeUInt16BE(ext.length, 0);
          const body = Buffer.concat([
            Buffer.from([0x03, 0x03]), Buffer.alloc(32), Buffer.from([0x00]),
            Buffer.from([0x00, 0x02, 0x13, 0x01]), Buffer.from([0x01, 0x00]), extBlock,
          ]);
          const hs = Buffer.concat([Buffer.from([0x01, 0x00, 0x00, 0x00]), body]);
          hs.writeUInt16BE(body.length, 2);
          const rec = Buffer.concat([Buffer.from([0x16, 0x03, 0x01, 0x00, 0x00]), hs]);
          rec.writeUInt16BE(hs.length, 3);
          return rec;
        }}

        const mockPush = net.createServer((sock) => {{
          sock.once('data', () => sock.write('PUSH_DIRECT_OK'));
        }});
        await new Promise((r) => mockPush.listen(0, '127.0.0.1', r));

        const pool = new RelayPool([]);
        const srv = createRelayTcpServer(pool, {{
          resolveDirectIp: async () => '127.0.0.1',
          directFallbackPort: mockPush.address().port,
        }});
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));

        // 1. push.clients6.google.com falls back directly when no relay has push
        const c1 = net.createConnection(srv.address().port, '127.0.0.1');
        const reply1 = await new Promise((resolve, reject) => {{
          c1.once('connect', () => c1.write(buildClientHello('push.clients6.google.com')));
          c1.once('data', (d) => resolve(d.toString('utf8')));
          c1.once('error', reject);
        }});
        assert.equal(reply1, 'PUSH_DIRECT_OK');
        assert.equal(pool.metrics.directFallbackConnections, 1);
        c1.destroy();

        // 2. Non-push geo-sensitive Google hosts NEVER fall back directly
        const c2 = net.createConnection(srv.address().port, '127.0.0.1');
        await new Promise((resolve) => {{
          c2.once('connect', () => c2.write(buildClientHello('gemini.google.com')));
          c2.once('close', resolve);
        }});
        assert.equal(pool.metrics.directFallbackConnections, 1);
        assert.equal(pool.metrics.droppedConnections, 1);

        srv.close();
        mockPush.close();
        """
        res = run_node(js)
        self.assertEqual(res.returncode, 0, msg=res.stderr + res.stdout)

    def test_cooldown_endpoint_marks_only_target_relay(self):
        js = f"""
        import assert from 'node:assert/strict';
        import {{ createStatusServer, RelayPool }} from {json.dumps(RELAY_SCRIPT.as_uri())};

        const pool = new RelayPool([
          {{ host: '10.0.0.1', port: 443, name: 'R1', region: 'NL' }},
          {{ host: '10.0.0.2', port: 443, name: 'R2', region: 'DE' }},
        ]);
        for (const r of pool.relays) {{
          r.healthy = true;
          r.capabilities = {{ aistudio: true, robin: true, cloudcode: true, push: true, geminiWeb: true }};
        }}
        pool.relays[0].latency = 100;
        pool.relays[1].latency = 200;
        pool.lastRelayByHost.set('robinfrontend-pa.googleapis.com', '10.0.0.1');

        const statusSrv = createStatusServer(pool);
        await new Promise((r) => statusSrv.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${{statusSrv.address().port}}`;

        const resp = await fetch(`${{base}}/cooldown`, {{
          method: 'POST',
          headers: {{ 'Content-Type': 'application/json' }},
          body: JSON.stringify({{ domain: 'robinfrontend-pa.googleapis.com', reason: 'google_geo_ru', ttlMs: 60000 }}),
        }});
        assert.equal(resp.status, 200);
        const body = await resp.json();
        assert.equal(body.host, '10.0.0.1');

        // Only R1 is quarantined; R2 stays healthy and serves robinfrontend-pa
        assert.deepEqual(pool.getHealthyRelays('robinfrontend-pa.googleapis.com').map(r => r.host), ['10.0.0.2']);

        const st = await (await fetch(`${{base}}/status`)).json();
        assert.equal(st.quarantine.length, 1);
        assert.equal(st.quarantine[0].host, '10.0.0.1');

        statusSrv.close();
        """
        res = run_node(js)
        self.assertEqual(res.returncode, 0, msg=res.stderr + res.stdout)

if __name__ == "__main__":
    unittest.main()
