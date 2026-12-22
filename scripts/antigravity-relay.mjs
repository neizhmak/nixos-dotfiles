#!/usr/bin/env node
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const TCP_PORT = parseInt(process.env.RELAY_PORT, 10) || 443;
const STATUS_PORT = parseInt(process.env.RELAY_STATUS_PORT, 10) || 18445;
const LISTEN_HOST = process.env.RELAY_HOST || '127.0.0.1';
const PROBE_INTERVAL_MS = 15_000;
const PROBE_TIMEOUT_MS = 2_500;
const CONNECT_TIMEOUT_MS = 2_500;
const HANDSHAKE_TIMEOUT_MS = 3_000;
const DOMAIN_COOLDOWN_MS = 180_000;
const DISCOVERY_INTERVAL_MS = 3_600_000;
const QUARANTINE_GEO_MS = 6 * 3_600_000;
const QUARANTINE_DOWN_MS = 15 * 60_000;
const CRITICAL_CAPABILITIES = Object.freeze(['aistudio', 'robin', 'cloudcode', 'push', 'geminiWeb']);
const GOOGLE_CAPABILITIES = new Set(['aistudio', 'robin', 'cloudcode', 'push', 'geminiWeb', 'googleExtras']);

// Last-resort direct TCP fallback ONLY for UploadServer (push.clients6.google.com)
// when zero healthy SNI relays support `push`. Never used for API/geo-sensitive hosts,
// and never routes through Happ (127.0.0.1:10809).
const DIRECT_FALLBACK_HOSTS = new Set(['push.clients6.google.com']);
const DIRECT_DNS_TTL_MS = 5 * 60_000;
const directIpCache = new Map();
const directResolver = new dns.Resolver();
directResolver.setServers(['8.8.8.8', '1.1.1.1']);

function isPublicIpv4(ip) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  return !(ip.startsWith('127.') || ip.startsWith('0.') || ip.startsWith('10.') || ip.startsWith('192.168.'));
}

async function defaultResolveDirectIp(hostname) {
  const now = Date.now();
  const cached = directIpCache.get(hostname);
  if (cached && cached.expiresAt > now) return cached.ip;
  const addrs = await directResolver.resolve4(hostname);
  const ip = addrs.find(isPublicIpv4);
  if (!ip) throw new Error(`direct_dns_no_public_ipv4:${hostname}`);
  directIpCache.set(hostname, { ip, expiresAt: now + DIRECT_DNS_TTL_MS });
  return ip;
}

export const CAPABILITY_PROBES = Object.freeze({
  aistudio: { domain: 'alkalimakersuite-pa.clients6.google.com', requireGoogleCert: true },
  robin: { domain: 'robinfrontend-pa.googleapis.com', requireGoogleCert: true },
  cloudcode: { domain: 'daily-cloudcode-pa.googleapis.com', requireGoogleCert: true },
  push: { domain: 'push.clients6.google.com', requireGoogleCert: true },
  geminiWeb: { domain: 'geminiweb-pa.clients6.google.com', requireGoogleCert: true },
  googleExtras: { domain: 'clients6.google.com', requireGoogleCert: true },
  openai: { domain: 'api.openai.com', requireGoogleCert: false },
  anthropic: { domain: 'api.anthropic.com', requireGoogleCert: false },
});

const HOST_CAPABILITY = Object.freeze({
  'daily-cloudcode-pa.googleapis.com': 'cloudcode',
  'cloudcode-pa.googleapis.com': 'cloudcode',
  'robinfrontend-pa.googleapis.com': 'robin',
  'push.clients6.google.com': 'push',
  'geminiweb-pa.clients6.google.com': 'geminiWeb',
  'clients6.google.com': 'googleExtras',
  'people-pa.clients6.google.com': 'googleExtras',
  'feedback-pa.clients6.google.com': 'googleExtras',
  'alkalimakersuiteapplets.pa.clients6.google.com': 'googleExtras',
  'aicode.googleapis.com': 'googleExtras',
  'aiplatform.googleapis.com': 'googleExtras',
  'aistudio.google.com': 'aistudio',
  'alkalimakersuite-pa.clients6.google.com': 'aistudio',
  'waa-pa.clients6.google.com': 'aistudio',
  'webchannel-alkalimakersuite-pa.clients6.google.com': 'aistudio',
  'generativelanguage.googleapis.com': 'aistudio',
  'gemini.google.com': 'aistudio',
  'ai.google.dev': 'aistudio',
  'chatgpt.com': 'openai',
  'api.openai.com': 'openai',
  'auth.openai.com': 'openai',
  'platform.openai.com': 'openai',
  'api.anthropic.com': 'anthropic',
});

export function capabilityForHost(sniHost) {
  if (!sniHost || typeof sniHost !== 'string') return null;
  const host = sniHost.trim().toLowerCase();
  return HOST_CAPABILITY[host] ?? null;
}

// Verified non-RU SNI proxies (NL / DE)
export const SEED_RELAYS = [
  { host: '143.20.64.55', port: 443, name: 'Czapkowicz-NL', region: 'NL', seed: true },
  { host: '217.144.190.216', port: 443, name: 'Aeza-DE', region: 'DE', seed: true },
  { host: '191.217.212.117', port: 443, name: 'WLDNS-NL-191.217', region: 'NL', seed: true },
  { host: '31.58.216.201', port: 443, name: 'BezMezhau-NL', region: 'NL', seed: true },
];

// Hard-blocked IPs (only permanently unsuitable Russian endpoints).
// Recovered/flapping EU/US relays use TTL quarantine in RelayPool instead of permanent blocking.
const BLOCKED_IPS = new Set([
  '31.31.207.68',
  '5.129.221.64',
  '193.233.112.67',
  '193.233.112.68',
  '193.233.112.88',
  '91.218.247.249',
]);

const DISCOVERY_SOURCES = [
  'https://raw.githubusercontent.com/Noktomezo/RussiaFancyLists/main/lists/hosts/combined-no-crutch.hosts',
  'https://raw.githubusercontent.com/Noktomezo/RussiaFancyLists/main/lists/hosts/combined.hosts',
  'https://raw.githubusercontent.com/Noktomezo/RussiaFancyLists/main/lists/hosts/smart-no-crutch.hosts',
  'https://raw.githubusercontent.com/Noktomezo/RussiaFancyLists/main/lists/hosts/geohide.hosts',
  'https://raw.githubusercontent.com/Noktomezo/RussiaFancyLists/main/lists/hosts/comss.hosts',
  'https://raw.githubusercontent.com/Noktomezo/RussiaFancyLists/main/lists/hosts/smart.hosts',
  'https://raw.githubusercontent.com/Noktomezo/RussiaFancyLists/main/lists/hosts/malw.hosts',
  'https://raw.githubusercontent.com/Noktomezo/RussiaFancyLists/main/lists/hosts/astracat.hosts',
  'https://raw.githubusercontent.com/Noktomezo/RussiaFancyLists/main/lists/hosts/wl-dns.hosts',
  'https://raw.githubusercontent.com/Noktomezo/RussiaFancyLists/main/lists/hosts/bezmezhau.hosts',
  'https://raw.githubusercontent.com/Internet-Helper/GeoHideDNS/main/hosts/eu/hosts',
  'https://raw.githubusercontent.com/Internet-Helper/GeoHideDNS/main/hosts/us/hosts',
  'https://raw.githubusercontent.com/Internet-Helper/GeoHideDNS/main/hosts/hosts',
  'https://raw.githubusercontent.com/ImMALWARE/dns.malw.link/master/hosts',
  'https://raw.githubusercontent.com/ASTRACAT2022/host-DNS/main/base_hosts.txt',
  'https://raw.githubusercontent.com/XopoIII/chai/main/catalog.txt',
];

export function extractTlsSni(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
    if (buf[0] !== 0x16) return null; // TLS Handshake record
    const recordLen = buf.readUInt16BE(3);
    if (buf.length < 5 + 4) return null;
    if (buf[5] !== 0x01) return null; // ClientHello
    let offset = 5 + 4 + 2 + 32; // record(5) + hsHeader(4) + clientVer(2) + random(32)
    if (offset >= buf.length) return null;
    const sessionIdLen = buf[offset];
    offset += 1 + sessionIdLen;
    if (offset + 2 > buf.length) return null;
    const cipherSuitesLen = buf.readUInt16BE(offset);
    offset += 2 + cipherSuitesLen;
    if (offset + 1 > buf.length) return null;
    const compMethodsLen = buf[offset];
    offset += 1 + compMethodsLen;
    if (offset + 2 > buf.length) return null;
    const extensionsLen = buf.readUInt16BE(offset);
    offset += 2;
    const end = Math.min(buf.length, offset + extensionsLen, 5 + recordLen);
    while (offset + 4 <= end) {
      const extType = buf.readUInt16BE(offset);
      const extLen = buf.readUInt16BE(offset + 2);
      offset += 4;
      if (offset + extLen > end) break;
      if (extType === 0x0000 && extLen >= 5) {
        const listLen = buf.readUInt16BE(offset);
        let p = offset + 2;
        const listEnd = Math.min(offset + extLen, p + listLen);
        while (p + 3 <= listEnd) {
          const nameType = buf[p];
          const nameLen = buf.readUInt16BE(p + 1);
          p += 3;
          if (p + nameLen > listEnd) break;
          if (nameType === 0x00) {
            return buf.subarray(p, p + nameLen).toString('utf8').toLowerCase();
          }
          p += nameLen;
        }
      }
      offset += extLen;
    }
  } catch {}
  return null;
}

export function isTlsClientHelloComplete(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 5) return true;
  if (buf[0] !== 0x16) return true;
  const recordLen = buf.readUInt16BE(3);
  return buf.length >= 5 + recordLen;
}

export class RelayPool {
  constructor(seedRelays = SEED_RELAYS, { now = Date.now } = {}) {
    this.now = now;
    this.relays = seedRelays.map(r => ({
      ...r,
      healthy: true,
      capabilities: {
        aistudio: true,
        robin: true,
        cloudcode: r.region === 'NL' || r.region === 'DE',
        push: r.host === '143.20.64.55' || r.host === '217.144.190.216' || r.host === '31.58.216.201',
        geminiWeb: r.region === 'NL' || r.region === 'DE',
        googleExtras: r.host === '143.20.64.55' || r.host === '217.144.190.216' || r.host === '31.58.216.201',
        openai: true,
        anthropic: true,
      },
      latency: 9999,
      lastCheck: 0,
      failures: 0,
    }));
    this.domainCooldowns = new Map();
    this.quarantine = new Map(); // host -> { until, reason }
    this.lastRelayByHost = new Map(); // sniHost -> relay host
    this.lastDiscovery = 0;
    this.discoveryRunning = false;
    this.metrics = {
      totalConnections: 0,
      failovers: 0,
      droppedConnections: 0,
      directFallbackConnections: 0,
      directFallbackFailures: 0,
    };
  }

  #cooldownKey(host, sniHost) {
    return `${host}\0${(sniHost || '*').toLowerCase()}`;
  }

  markDomainFailure(relay, sniHost, ttlMs = DOMAIN_COOLDOWN_MS) {
    if (!relay || !sniHost) return;
    this.domainCooldowns.set(this.#cooldownKey(relay.host, sniHost), this.now() + ttlMs);
  }

  isDomainCooledDown(relay, sniHost) {
    if (!sniHost) return false;
    const key = this.#cooldownKey(relay.host, sniHost);
    const until = this.domainCooldowns.get(key);
    if (!until) return false;
    if (this.now() >= until) {
      this.domainCooldowns.delete(key);
      return false;
    }
    return true;
  }

  quarantineRelay(ip, ttlMs = QUARANTINE_DOWN_MS, reason = 'probe_failed') {
    if (!ip) return;
    this.quarantine.set(ip, { until: this.now() + ttlMs, reason });
  }

  isQuarantined(ip) {
    const entry = this.quarantine.get(ip);
    if (!entry) return false;
    if (this.now() >= entry.until) {
      this.quarantine.delete(ip);
      return false;
    }
    return true;
  }

  missingCapabilities() {
    const healthy = this.relays.filter(r => r.healthy && !this.isQuarantined(r.host));
    return CRITICAL_CAPABILITIES.filter(cap => !healthy.some(r => r.capabilities?.[cap] === true));
  }

  getHealthyRelays(sniHost = null) {
    const cap = capabilityForHost(sniHost);
    const isGoogle = Boolean(cap && GOOGLE_CAPABILITIES.has(cap));
    let list = this.relays.filter(r => r.healthy && !this.isQuarantined(r.host));
    if (cap) {
      const capFiltered = list.filter(r => r.capabilities?.[cap] === true);
      if (capFiltered.length > 0) {
        list = capFiltered;
      } else if (isGoogle && sniHost && DIRECT_FALLBACK_HOSTS.has(sniHost.toLowerCase())) {
        // Trigger immediate direct UploadServer fallback instead of failing over to relays lacking `push`.
        return [];
      }
    }
    if (sniHost) {
      const notCooled = list.filter(r => !this.isDomainCooledDown(r, sniHost));
      if (notCooled.length > 0) {
        list = notCooled;
      }
    }
    list.sort((a, b) => a.latency - b.latency);
    if (list.length === 0) {
      if (isGoogle && sniHost && DIRECT_FALLBACK_HOSTS.has(sniHost.toLowerCase())) {
        return [];
      }
      const fallback = this.relays.filter(r => !this.isQuarantined(r.host));
      const poolList = fallback.length > 0 ? fallback : [...this.relays];
      poolList.sort((a, b) => a.latency - b.latency);
      return poolList;
    }
    return list;
  }

  probeDomain(relay, servername, requireGoogleCert = true) {
    return new Promise((resolve) => {
      const start = this.now();
      let finished = false;

      const finish = (ok, latency) => {
        if (finished) return;
        finished = true;
        resolve({ ok, latency });
      };

      const sock = tls.connect({
        host: relay.host,
        port: relay.port,
        servername,
        timeout: PROBE_TIMEOUT_MS,
        rejectUnauthorized: false,
      }, () => {
        const latency = Math.max(1, this.now() - start);
        if (!requireGoogleCert) {
          sock.destroy();
          finish(true, latency);
          return;
        }
        const cert = sock.getPeerCertificate();
        const isGoogle = cert && (
          /Google|WE|GTS/i.test(cert.issuer?.CN || '') ||
          /Google|WE|GTS/i.test(cert.issuer?.O || '')
        );
        sock.destroy();
        finish(Boolean(isGoogle), isGoogle ? latency : 9999);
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

  async checkRelay(relay) {
    const entries = Object.entries(CAPABILITY_PROBES);
    const results = await Promise.all(
      entries.map(([, cfg]) => this.probeDomain(relay, cfg.domain, cfg.requireGoogleCert)),
    );
    const caps = {};
    const latencies = [];
    for (let i = 0; i < entries.length; i++) {
      const [capName] = entries[i];
      caps[capName] = results[i].ok;
      if (results[i].ok && (capName === 'aistudio' || capName === 'robin' || capName === 'cloudcode')) {
        latencies.push(results[i].latency);
      }
    }
    const coreOk = caps.aistudio || caps.robin || caps.cloudcode;
    relay.lastCheck = this.now();
    relay.capabilities = caps;
    relay.healthy = Boolean(coreOk);
    relay.latency = coreOk && latencies.length > 0 ? Math.min(...latencies) : 9999;
    if (relay.healthy) {
      relay.failures = 0;
    } else {
      relay.failures++;
    }
    return relay.healthy;
  }

  async runHealthChecks() {
    await Promise.all(this.relays.map(r => this.checkRelay(r)));
    const healthy = this.getHealthyRelays();
    const statusStr = healthy.map(r => {
      const capTags = Object.entries(r.capabilities || {})
        .filter(([, v]) => v)
        .map(([k]) => k)
        .join(',');
      return `${r.name}(${r.host}:${r.latency}ms [${capTags}])`;
    }).join(', ');
    console.log(`[SmartRelay] Active relays (${healthy.length}/${this.relays.length}): ${statusStr || 'NONE'}`);

    const missing = this.missingCapabilities();
    if ((healthy.length < 3 || missing.length > 0) && !this.discoveryRunning && (this.now() - this.lastDiscovery > 60_000)) {
      console.log(`[SmartRelay] Triggering discovery (healthy=${healthy.length}, missing=[${missing.join(',')}])`);
      this.runDiscovery().catch(err => console.error('[SmartRelay] Emergency discovery error:', err));
    }
  }

  fetchText(url) {
    return new Promise((resolve, reject) => {
      https.get(url, { timeout: 8000 }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return resolve(this.fetchText(res.headers.location));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => resolve(data));
      }).on('error', reject);
    });
  }

  async isSafeNonRuIp(ip) {
    try {
      const txt = await this.fetchText(`https://ipinfo.io/${ip}/json`);
      const info = JSON.parse(txt);
      const cc = String(info?.country || '').toUpperCase();
      return Boolean(cc) && cc !== 'RU' && cc !== 'BY';
    } catch {
      return false;
    }
  }

  async runDiscovery() {
    if (this.discoveryRunning) return;
    this.discoveryRunning = true;
    console.log('[SmartRelay] Starting dynamic SNI proxy discovery...');

    try {
      const candidateIPs = new Set();
      for (const url of DISCOVERY_SOURCES) {
        try {
          const text = await this.fetchText(url);
          const isCatalog = url.endsWith('/catalog.txt') || url.endsWith('/relays.txt');
          for (const line of text.split('\n')) {
            const clean = line.trim();
            if (!clean || clean.startsWith('#')) continue;
            if (isCatalog) {
              const m = clean.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/);
              if (m && isPublicIpv4(m[1])) candidateIPs.add(m[1]);
              continue;
            }
            const parts = clean.split(/\s+/);
            if (parts.length >= 2 && isPublicIpv4(parts[0])) {
              if (parts.slice(1).some(d => /google|gemini|cloudcode|aistudio|robin|clients6|chatgpt|openai|anthropic/i.test(d))) {
                candidateIPs.add(parts[0]);
              }
            }
          }
        } catch {}
      }

      const existingHosts = new Set(this.relays.map(r => r.host));
      const newIPs = [...candidateIPs].filter(ip =>
        !existingHosts.has(ip) &&
        !BLOCKED_IPS.has(ip) &&
        !this.isQuarantined(ip) &&
        !ip.startsWith('127.') &&
        !ip.startsWith('0.') &&
        !ip.startsWith('192.168.') &&
        !ip.startsWith('10.')
      );

      let addedCount = 0;
      for (let i = 0; i < newIPs.length; i += 6) {
        const batch = newIPs.slice(i, i + 6);
        await Promise.all(batch.map(async (ip) => {
          const tempRelay = {
            host: ip,
            port: 443,
            name: `Discovered-${ip}`,
            region: 'EXT',
            healthy: false,
            capabilities: {},
            latency: 9999,
            lastCheck: 0,
            failures: 0,
            discovered: true,
          };
          const ok = await this.checkRelay(tempRelay);
          if (ok && tempRelay.latency < 2000) {
            const safe = await this.isSafeNonRuIp(ip);
            if (safe) {
              this.relays.push(tempRelay);
              addedCount++;
              console.log(`[SmartRelay] Added verified relay: ${ip} (${tempRelay.latency}ms)`);
            } else {
              this.quarantineRelay(ip, QUARANTINE_GEO_MS, 'ipinfo_ru_or_by');
            }
          } else {
            this.quarantineRelay(ip, QUARANTINE_DOWN_MS, 'probe_failed');
          }
        }));
      }

      this.lastDiscovery = this.now();
      console.log(`[SmartRelay] Discovery finished. Added ${addedCount} live relays. Total pool: ${this.relays.length}`);
    } finally {
      this.discoveryRunning = false;
    }
  }
}

export function createRelayTcpServer(pool, {
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
  handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
  resolveDirectIp = defaultResolveDirectIp,
  directFallbackPort = 443,
} = {}) {
  return net.createServer((clientSocket) => {
    pool.metrics.totalConnections++;
    try { clientSocket.setNoDelay(true); } catch {}
    try { clientSocket.setKeepAlive(true, 15_000); } catch {}

    let routingStarted = false;
    let committed = false;
    let clientClosed = false;
    const initialChunks = [];
    const pendingClientChunks = [];

    const cleanupPreCommit = () => {
      clearTimeout(sniffTimer);
      clientSocket.removeListener('data', onInitialData);
      clientSocket.removeListener('data', onQueuedClientData);
    };

    const onQueuedClientData = (chunk) => {
      if (!committed) {
        pendingClientChunks.push(chunk);
      }
    };

    const startRouting = () => {
      if (routingStarted || clientSocket.destroyed || clientClosed) return;
      routingStarted = true;
      clearTimeout(sniffTimer);
      clientSocket.removeListener('data', onInitialData);
      clientSocket.on('data', onQueuedClientData);

      const initialPayload = initialChunks.length > 0 ? Buffer.concat(initialChunks) : null;
      const sniHost = initialPayload ? extractTlsSni(initialPayload) : null;
      const healthyList = pool.getHealthyRelays(sniHost);
      let attemptIndex = 0;

      async function tryDirectFallback() {
        if (clientSocket.destroyed || clientClosed || committed) return;
        const host = sniHost ? sniHost.toLowerCase() : '';
        if (!DIRECT_FALLBACK_HOSTS.has(host)) {
          cleanupPreCommit();
          pool.metrics.droppedConnections++;
          if (!clientSocket.destroyed) clientSocket.destroy();
          return;
        }
        let upstream = null;
        let connectTimer = null;
        let handshakeTimer = null;
        try {
          const realIp = await resolveDirectIp(host);
          if (clientSocket.destroyed || clientClosed || committed) return;
          upstream = net.createConnection({ host: realIp, port: directFallbackPort });
          try { upstream.setNoDelay(true); } catch {}
          try { upstream.setKeepAlive(true, 15_000); } catch {}
          connectTimer = setTimeout(() => {
            if (!committed && upstream && !upstream.destroyed) upstream.destroy();
          }, connectTimeoutMs);
          upstream.once('connect', () => {
            clearTimeout(connectTimer);
            if (clientSocket.destroyed || clientClosed || committed) {
              upstream.destroy();
              return;
            }
            pool.metrics.directFallbackConnections++;
            if (initialPayload && initialPayload.length > 0) {
              upstream.write(initialPayload);
              for (const c of pendingClientChunks) upstream.write(c);
            }
            handshakeTimer = setTimeout(() => {
              if (!committed && upstream && !upstream.destroyed) upstream.destroy();
            }, handshakeTimeoutMs);
            upstream.once('data', (firstRespChunk) => {
              clearTimeout(handshakeTimer);
              if (clientSocket.destroyed || clientClosed) {
                upstream.destroy();
                return;
              }
              committed = true;
              cleanupPreCommit();
              clientSocket.write(firstRespChunk);
              clientSocket.pipe(upstream);
              upstream.pipe(clientSocket);
            });
          });
          upstream.on('error', () => {
            clearTimeout(connectTimer);
            clearTimeout(handshakeTimer);
            if (!committed) pool.metrics.directFallbackFailures++;
            cleanupPreCommit();
            if (!clientSocket.destroyed) clientSocket.destroy();
          });
          upstream.on('close', () => {
            clearTimeout(connectTimer);
            clearTimeout(handshakeTimer);
            if (!committed) pool.metrics.directFallbackFailures++;
            cleanupPreCommit();
            if (!clientSocket.destroyed) clientSocket.destroy();
          });
          clientSocket.once('close', () => {
            clientClosed = true;
            clearTimeout(connectTimer);
            clearTimeout(handshakeTimer);
            if (upstream && !upstream.destroyed) upstream.destroy();
          });
        } catch (err) {
          clearTimeout(connectTimer);
          clearTimeout(handshakeTimer);
          console.error(`[SmartRelay] Direct fallback failed for ${host}: ${err?.message || err}`);
          pool.metrics.directFallbackFailures++;
          if (upstream && !upstream.destroyed) upstream.destroy();
          cleanupPreCommit();
          pool.metrics.droppedConnections++;
          if (!clientSocket.destroyed) clientSocket.destroy();
        }
      }

      function tryNextRelay() {
        if (clientSocket.destroyed || clientClosed || attemptIndex >= healthyList.length) {
          if (!committed && !clientSocket.destroyed && !clientClosed) {
            void tryDirectFallback();
          } else {
            cleanupPreCommit();
          }
          return;
        }

        const relay = healthyList[attemptIndex++];
        let tcpConnected = false;
        let finishedAttempt = false;
        let connectTimer = null;
        let handshakeTimer = null;

        const upstream = net.createConnection({
          host: relay.host,
          port: relay.port,
        });
        try { upstream.setNoDelay(true); } catch {}
        try { upstream.setKeepAlive(true, 15_000); } catch {}

        const failPreServerHello = (reason) => {
          if (finishedAttempt || committed) return;
          finishedAttempt = true;
          clearTimeout(connectTimer);
          clearTimeout(handshakeTimer);
          upstream.removeAllListeners();
          upstream.destroy();
          if (!tcpConnected) {
            relay.healthy = false;
            relay.latency = 9999;
          } else if (sniHost) {
            pool.markDomainFailure(relay, sniHost);
          }
          if (attemptIndex < healthyList.length && !clientSocket.destroyed && !clientClosed) {
            pool.metrics.failovers++;
            tryNextRelay();
          } else if (!clientSocket.destroyed && !clientClosed) {
            void tryDirectFallback();
          } else {
            cleanupPreCommit();
            pool.metrics.droppedConnections++;
            if (!clientSocket.destroyed) clientSocket.destroy();
          }
        };

        connectTimer = setTimeout(() => failPreServerHello('connect_timeout'), connectTimeoutMs);

        upstream.once('connect', () => {
          if (finishedAttempt || clientSocket.destroyed || clientClosed) {
            clearTimeout(connectTimer);
            upstream.destroy();
            return;
          }
          tcpConnected = true;
          clearTimeout(connectTimer);

          if (initialPayload && initialPayload.length > 0) {
            upstream.write(initialPayload);
            for (const c of pendingClientChunks) {
              upstream.write(c);
            }
          }

          if (!initialPayload || initialPayload.length === 0) {
            // Non-TLS or client-silent connection: commit immediately on TCP connect
            finishedAttempt = true;
            committed = true;
            cleanupPreCommit();
            clientSocket.pipe(upstream);
            upstream.pipe(clientSocket);
            return;
          }

          handshakeTimer = setTimeout(() => failPreServerHello('server_hello_timeout'), handshakeTimeoutMs);

          upstream.once('data', (firstRespChunk) => {
            if (finishedAttempt || clientSocket.destroyed || clientClosed) {
              clearTimeout(handshakeTimer);
              upstream.destroy();
              return;
            }
            finishedAttempt = true;
            committed = true;
            if (sniHost) pool.lastRelayByHost.set(sniHost.toLowerCase(), relay.host);
            clearTimeout(handshakeTimer);
            cleanupPreCommit();

            clientSocket.write(firstRespChunk);
            clientSocket.pipe(upstream);
            upstream.pipe(clientSocket);
          });
        });

        upstream.on('error', () => {
          if (!committed) {
            failPreServerHello('upstream_error');
          } else if (!clientSocket.destroyed) {
            clientSocket.destroy();
          }
        });

        upstream.on('close', () => {
          if (!committed) {
            failPreServerHello('upstream_closed_before_server_hello');
          } else if (!clientSocket.destroyed) {
            clientSocket.destroy();
          }
        });

        clientSocket.once('close', () => {
          clientClosed = true;
          clearTimeout(connectTimer);
          clearTimeout(handshakeTimer);
          if (!upstream.destroyed) upstream.destroy();
        });
      }

      tryNextRelay();
    };

    const onInitialData = (chunk) => {
      initialChunks.push(chunk);
      const total = Buffer.concat(initialChunks);
      if (isTlsClientHelloComplete(total) || total.length >= 16384) {
        startRouting();
      }
    };

    const sniffTimer = setTimeout(startRouting, 250);
    clientSocket.on('data', onInitialData);
    clientSocket.once('error', () => {
      clientClosed = true;
      cleanupPreCommit();
    });
    clientSocket.once('close', () => {
      clientClosed = true;
      cleanupPreCommit();
    });
  });
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

export function createStatusServer(pool) {
  return http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/status' || req.url === '/health')) {
      const now = pool.now();
      const activeCooldowns = [];
      for (const [k, until] of pool.domainCooldowns) {
        if (until > now) {
          const [host, domain] = k.split('\0');
          activeCooldowns.push({ host, domain, remainingMs: until - now });
        }
      }
      const activeQuarantine = [];
      for (const [host, entry] of pool.quarantine) {
        if (entry.until > now) {
          activeQuarantine.push({ host, reason: entry.reason, remainingMs: entry.until - now });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: pool.getHealthyRelays().length > 0 ? 'ok' : 'degraded',
        missingCapabilities: pool.missingCapabilities(),
        healthyRelays: pool.getHealthyRelays(),
        allRelays: pool.relays,
        activeCooldowns,
        quarantine: activeQuarantine,
        lastRelayByHost: Object.fromEntries(pool.lastRelayByHost.entries()),
        metrics: pool.metrics,
        lastDiscovery: pool.lastDiscovery,
        discoveryRunning: pool.discoveryRunning,
      }, null, 2));
      return;
    }
    if (req.method === 'POST' && req.url === '/cooldown') {
      let body = '';
      req.on('data', (c) => { if (body.length < 16384) body += c; });
      req.on('end', () => {
        try {
          const data = body.trim() ? JSON.parse(body) : {};
          const domain = typeof data.domain === 'string' && data.domain.trim() ? data.domain.trim().toLowerCase() : null;
          const host = typeof data.host === 'string' && data.host.trim()
            ? data.host.trim()
            : (domain ? pool.lastRelayByHost.get(domain) : null);
          if (!host) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'host or known domain required' }));
            return;
          }
          const relay = pool.relays.find(r => r.host === host);
          const reason = typeof data.reason === 'string' ? data.reason : 'manual_cooldown';
          const isGeo = reason === 'google_geo_ru' || reason === 'google_sorry';
          const ttlMs = Number.isFinite(Number(data.ttlMs)) && Number(data.ttlMs) > 0
            ? Number(data.ttlMs)
            : (isGeo ? QUARANTINE_GEO_MS : DOMAIN_COOLDOWN_MS);
          if (isGeo || !domain) {
            pool.quarantineRelay(host, ttlMs, reason);
          } else if (relay) {
            pool.markDomainFailure(relay, domain, ttlMs);
          } else {
            pool.domainCooldowns.set(`${host}\0${domain}`, pool.now() + ttlMs);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, host, domain, reason, ttlMs }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found\n');
  });
}

if (isMain) {
  const pool = new RelayPool();
  const tcpServer = createRelayTcpServer(pool);
  const statusServer = createStatusServer(pool);

  await pool.runHealthChecks();
  pool.runDiscovery().catch(err => console.error('[SmartRelay] Startup discovery error:', err));

  tcpServer.listen(TCP_PORT, LISTEN_HOST, () => {
    console.log(`[SmartRelay] Raw TCP Balancer listening on ${LISTEN_HOST}:${TCP_PORT}`);
  });

  statusServer.listen(STATUS_PORT, LISTEN_HOST, () => {
    console.log(`[SmartRelay] Diagnostic status API on http://${LISTEN_HOST}:${STATUS_PORT}/status`);
  });

  setInterval(() => {
    pool.runHealthChecks().catch(err => console.error('[SmartRelay] Health check error:', err));
  }, PROBE_INTERVAL_MS);

  setInterval(() => {
    pool.runDiscovery().catch(err => console.error('[SmartRelay] Periodic discovery error:', err));
  }, DISCOVERY_INTERVAL_MS);
}
