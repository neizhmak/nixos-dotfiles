#!/usr/bin/env node
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';

const LISTEN_PORT = 18445;
const LISTEN_HOST = '127.0.0.1';
const PROBE_DOMAIN = 'daily-cloudcode-pa.googleapis.com';
const PROBE_INTERVAL_MS = 30_000;
const PROBE_TIMEOUT_MS = 2_500;

// Seed relay pool (EU / US / NL known SNI proxies)
const SEED_RELAYS = [
  { host: '31.58.216.201', port: 443, name: 'BezMezhau-NL' },
  { host: '37.221.93.141', port: 443, name: 'GeoHide-EU-1' },
  { host: '5.175.161.3', port: 443, name: 'GeoHide-EU-2' },
  { host: '192.255.159.241', port: 443, name: 'GeoHide-US-1' },
  { host: '192.3.233.253', port: 443, name: 'GeoHide-US-2' },
];

const TARGET_DOMAINS = new Set([
  'daily-cloudcode-pa.googleapis.com',
  'cloudcode-pa.googleapis.com',
  'generativelanguage.googleapis.com',
  'aistudio.google.com',
  'alkalimakersuite-pa.clients6.google.com',
  'gemini.google.com'
]);

class RelayPool {
  constructor() {
    this.relays = SEED_RELAYS.map(r => ({
      ...r,
      healthy: true,
      latency: 9999,
      lastCheck: 0,
      failures: 0
    }));
  }

  getHealthyRelays() {
    const list = this.relays.filter(r => r.healthy);
    list.sort((a, b) => a.latency - b.latency);
    // If all are marked unhealthy, fall back to seed list so we don't hard-fail
    if (list.length === 0) {
      return this.relays.slice(0, 3);
    }
    return list;
  }

  async checkRelay(relay) {
    return new Promise((resolve) => {
      const start = Date.now();
      let finished = false;

      const finish = (healthy, latency) => {
        if (finished) return;
        finished = true;
        relay.lastCheck = Date.now();
        relay.healthy = healthy;
        relay.latency = healthy ? latency : 9999;
        if (healthy) {
          relay.failures = 0;
        } else {
          relay.failures++;
        }
        resolve(healthy);
      };

      const sock = tls.connect({
        host: relay.host,
        port: relay.port,
        servername: PROBE_DOMAIN,
        timeout: PROBE_TIMEOUT_MS,
        rejectUnauthorized: false
      }, () => {
        const latency = Date.now() - start;
        sock.destroy();
        finish(true, latency);
      });

      sock.on('timeout', () => {
        sock.destroy();
        finish(false, 9999);
      });

      sock.on('error', () => {
        sock.destroy();
        finish(false, 9999);
      });
    });
  }

  async runHealthChecks() {
    await Promise.all(this.relays.map(r => this.checkRelay(r)));
    const healthy = this.getHealthyRelays();
    const statusStr = healthy.map(r => `${r.name}(${r.host}:${r.latency}ms)`).join(', ');
    console.log(`[RelayPool] Active relays (${healthy.length}/${this.relays.length}): ${statusStr || 'NONE'}`);
  }
}

const pool = new RelayPool();

const server = http.createServer((req, res) => {
  if (req.url === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      healthyRelays: pool.getHealthyRelays(),
      allRelays: pool.relays
    }, null, 2));
    return;
  }
  res.writeHead(400, { 'Content-Type': 'text/plain' });
  res.end('Antigravity Smart-Relay: CONNECT method required.');
});

server.on('connect', (req, clientSocket, head) => {
  const [targetHost, targetPortStr] = req.url.split(':');
  const targetPort = parseInt(targetPortStr) || 443;

  const needsRelay = TARGET_DOMAINS.has(targetHost) || targetHost.includes('cloudcode');

  if (!needsRelay) {
    const upstream = net.createConnection({ host: targetHost, port: targetPort }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', (err) => {
      clientSocket.end(`HTTP/1.1 502 Bad Gateway\r\n\r\nDirect connect failed: ${err.message}`);
    });
    clientSocket.on('error', () => upstream.destroy());
    return;
  }

  const healthyList = pool.getHealthyRelays();
  let attemptIndex = 0;

  function tryNextRelay() {
    if (attemptIndex >= healthyList.length) {
      clientSocket.end('HTTP/1.1 504 Gateway Timeout\r\n\r\nAll healthy relays failed to connect\r\n');
      return;
    }

    const relay = healthyList[attemptIndex++];
    const upstream = net.createConnection({
      host: relay.host,
      port: relay.port,
      timeout: 3000
    }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.on('timeout', () => {
      relay.healthy = false;
      relay.latency = 9999;
      upstream.destroy();
      tryNextRelay();
    });

    upstream.on('error', () => {
      relay.healthy = false;
      relay.latency = 9999;
      upstream.destroy();
      tryNextRelay();
    });

    clientSocket.on('error', () => upstream.destroy());
  }

  tryNextRelay();
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`[SmartRelay] Daemon listening on http://${LISTEN_HOST}:${LISTEN_PORT}`);
  // Run initial checks in background immediately
  pool.runHealthChecks().catch(err => console.error('[SmartRelay] Initial probe error:', err));
});

// Periodic background probe
setInterval(() => {
  pool.runHealthChecks().catch(err => console.error('[SmartRelay] Probe error:', err));
}, PROBE_INTERVAL_MS);
