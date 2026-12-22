#!/usr/bin/env node
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

const CORE_LISTEN_PORT = parseInt(process.env.ECPA_PROXY_CORE_PORT || '8317', 10);
const CORE_TARGET_PORT = parseInt(process.env.ECPA_BACKEND_CORE_PORT || '18317', 10);
const WEB_LISTEN_PORT = parseInt(process.env.ECPA_PROXY_WEB_PORT || '9317', 10);
const WEB_TARGET_PORT = parseInt(process.env.ECPA_BACKEND_WEB_PORT || '19317', 10);
const CONTROL_LISTEN_PORT = parseInt(process.env.ECPA_PROXY_CONTROL_PORT || '19318', 10);
const LISTEN_HOST = process.env.ECPA_PROXY_HOST || '127.0.0.1';
const HOLD_MAX_MS = parseInt(process.env.ECPA_PROXY_HOLD_MAX_MS || '45000', 10);
const RETRY_WINDOW_MS = parseInt(process.env.ECPA_PROXY_RETRY_WINDOW_MS || '10000', 10);
const DRAIN_TIMEOUT_MS = parseInt(process.env.ECPA_PROXY_DRAIN_TIMEOUT_MS || '120000', 10);
const MAX_RETRY_AFTER_S = parseInt(process.env.ECPA_PROXY_MAX_RETRY_AFTER_S || '30', 10);

function probeHttp(host, port, path, timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path, timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 500);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

function isMutatingWebRequest(req) {
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    return true;
  }
  const url = req.url || '/';
  return url.includes('/oauth/') && !url.endsWith('/status');
}


function capRetryAfterHeaders(statusCode, rawHeaders, maxSec) {
  if (statusCode !== 429 || !Number.isFinite(maxSec) || maxSec <= 0 || !rawHeaders) {
    return rawHeaders;
  }
  const key = Object.keys(rawHeaders).find((k) => k.toLowerCase() === 'retry-after');
  if (!key) return rawHeaders;
  const val = Array.isArray(rawHeaders[key]) ? rawHeaders[key][0] : rawHeaders[key];
  let seconds = Number(val);
  if (!Number.isFinite(seconds)) {
    const parsedMs = Date.parse(String(val));
    if (!Number.isFinite(parsedMs)) return rawHeaders;
    seconds = Math.max(0, (parsedMs - Date.now()) / 1000);
  }
  if (seconds <= maxSec) return rawHeaders;
  return { ...rawHeaders, [key]: String(Math.floor(maxSec)) };
}

export function createEasyProxy({
  host = LISTEN_HOST,
  coreListenPort = CORE_LISTEN_PORT,
  coreTargetPort = CORE_TARGET_PORT,
  webListenPort = WEB_LISTEN_PORT,
  webTargetPort = WEB_TARGET_PORT,
  controlListenPort = CONTROL_LISTEN_PORT,
  holdMaxMs = HOLD_MAX_MS,
  retryWindowMs = RETRY_WINDOW_MS,
  maxRetryAfterSec = MAX_RETRY_AFTER_S,
} = {}) {
  const coreAgent = new http.Agent({ keepAlive: true, maxSockets: 256, keepAliveMsecs: 15000 });
  const webAgent = new http.Agent({ keepAlive: true, maxSockets: 128, keepAliveMsecs: 15000 });

  let mode = 'NORMAL'; // 'NORMAL' | 'HOLDING'
  let holdTimer = null;
  let activeCoreRequests = 0;
  let activeWebMutatingRequests = 0;
  let activeWebReadRequests = 0;
  let activeUpgrades = 0;
  let totalActiveConnections = 0;
  let nextReqId = 1;
  const activeCoreMap = new Map();
  const queuedActions = [];
  const idleWaiters = [];

  function notifyIdleWaiters() {
    if (activeCoreRequests === 0 && activeWebMutatingRequests === 0) {
      while (idleWaiters.length > 0) {
        const resolve = idleWaiters.shift();
        resolve();
      }
    }
  }

  function releaseHold() {
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    mode = 'NORMAL';
    while (queuedActions.length > 0) {
      const fn = queuedActions.shift();
      try {
        fn();
      } catch {}
    }
  }

  function enterHold() {
    mode = 'HOLDING';
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      console.warn(`[ecpa-proxy] Hold timeout (${holdMaxMs}ms) reached; auto-releasing ${queuedActions.length} queued requests`);
      releaseHold();
    }, holdMaxMs);
    holdTimer.unref();
  }

  function forwardHttp(req, res, { targetPort, agent, trackKind }) {
    const startTime = Date.now();
    const reqId = nextReqId++;
    let released = false;
    let settled = false;

    if (trackKind === 'core') {
      activeCoreRequests++;
      activeCoreMap.set(reqId, { method: req.method, url: req.url, startedAt: startTime });
    } else if (trackKind === 'web' && isMutatingWebRequest(req)) {
      activeWebMutatingRequests++;
    } else {
      trackKind = 'web-read';
      activeWebReadRequests++;
    }

    let activeUpstreamReq = null;

    const doneTracking = () => {
      if (settled) return;
      settled = true;
      if (trackKind === 'core') {
        activeCoreRequests = Math.max(0, activeCoreRequests - 1);
        activeCoreMap.delete(reqId);
      } else if (trackKind === 'web') {
        activeWebMutatingRequests = Math.max(0, activeWebMutatingRequests - 1);
      } else {
        activeWebReadRequests = Math.max(0, activeWebReadRequests - 1);
      }
      notifyIdleWaiters();
    };

    res.once('finish', doneTracking);
    res.once('close', () => {
      if (!res.writableFinished && activeUpstreamReq && !activeUpstreamReq.destroyed) {
        activeUpstreamReq.destroy();
      }
      doneTracking();
    });

    // Buffer incoming request body while queued or connecting so retries never lose body bytes
    const bufferedChunks = [];
    let reqEnded = false;
    let reqAborted = false;
    let upstreamWritable = false;

    req.on('data', (chunk) => {
      if (!upstreamWritable) {
        bufferedChunks.push(chunk);
      } else if (activeUpstreamReq && !activeUpstreamReq.destroyed) {
        activeUpstreamReq.write(chunk);
      }
    });
    req.on('end', () => {
      reqEnded = true;
      if (upstreamWritable && activeUpstreamReq && !activeUpstreamReq.destroyed) {
        activeUpstreamReq.end();
      }
    });
    req.on('aborted', () => {
      reqAborted = true;
      if (activeUpstreamReq && !activeUpstreamReq.destroyed) {
        activeUpstreamReq.destroy();
      }
      doneTracking();
    });

    const attemptForward = () => {
      if (reqAborted || res.destroyed || settled) {
        doneTracking();
        return;
      }
      if (mode === 'HOLDING') {
        queuedActions.push(attemptForward);
        return;
      }

      const headers = { ...req.headers };
      if (!headers['x-forwarded-host'] && headers.host) {
        headers['x-forwarded-host'] = headers.host;
      }
      if (!headers['x-forwarded-for'] && req.socket?.remoteAddress) {
        headers['x-forwarded-for'] = req.socket.remoteAddress;
      }
      if (!headers['x-forwarded-proto']) {
        headers['x-forwarded-proto'] = 'http';
      }

      upstreamWritable = false;
      const proxyReq = http.request(
        {
          host,
          port: targetPort,
          path: req.url,
          method: req.method,
          headers,
          agent,
        },
        (proxyRes) => {
          released = true;
          const outStatus = proxyRes.statusCode || 502;
          const outHeaders = trackKind === 'core'
            ? capRetryAfterHeaders(outStatus, proxyRes.headers, maxRetryAfterSec)
            : proxyRes.headers;
          res.writeHead(outStatus, outHeaders);
          proxyRes.pipe(res);
        },
      );
      activeUpstreamReq = proxyReq;

      const flushBody = () => {
        if (proxyReq.destroyed || upstreamWritable) return;
        upstreamWritable = true;
        for (const c of bufferedChunks) {
          proxyReq.write(c);
        }
        if (reqEnded) {
          proxyReq.end();
        }
      };

      proxyReq.once('socket', (sock) => {
        if (!sock.connecting) {
          flushBody();
        } else {
          sock.once('connect', flushBody);
        }
      });

      proxyReq.on('error', (err) => {
        upstreamWritable = false;
        if (activeUpstreamReq === proxyReq) activeUpstreamReq = null;
        if (!released && !reqAborted && !res.headersSent && (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET')) {
          const elapsed = Date.now() - startTime;
          if (elapsed < retryWindowMs) {
            setTimeout(() => {
              if (mode === 'HOLDING') {
                queuedActions.push(attemptForward);
              } else {
                attemptForward();
              }
            }, 120);
            return;
          }
        }
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'EasyCLIProxyAPI upstream unavailable', details: err.message }));
        } else if (!res.destroyed) {
          res.destroy();
        }
        doneTracking();
      });
    };

    if (mode === 'HOLDING') {
      queuedActions.push(attemptForward);
    } else {
      attemptForward();
    }
  }

  function forwardUpgrade(req, clientSocket, head, { targetPort }) {
    const startTime = Date.now();
    const attemptUpgrade = () => {
      if (clientSocket.destroyed) return;
      if (mode === 'HOLDING') {
        queuedActions.push(attemptUpgrade);
        return;
      }

      let upgClosed = false;
      const doneUpgrade = () => {
        if (upgClosed) return;
        upgClosed = true;
        activeUpgrades = Math.max(0, activeUpgrades - 1);
      };
      const targetSocket = net.connect(targetPort, host, () => {
        activeUpgrades++;
        const headers = { ...req.headers };
        if (!headers['x-forwarded-host'] && headers.host) {
          headers['x-forwarded-host'] = headers.host;
        }
        if (!headers['x-forwarded-for'] && clientSocket.remoteAddress) {
          headers['x-forwarded-for'] = clientSocket.remoteAddress;
        }
        if (!headers['x-forwarded-proto']) {
          headers['x-forwarded-proto'] = 'http';
        }
        let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
        for (const [k, v] of Object.entries(headers)) {
          if (Array.isArray(v)) {
            for (const item of v) raw += `${k}: ${item}\r\n`;
          } else if (v !== undefined) {
            raw += `${k}: ${v}\r\n`;
          }
        }
        raw += '\r\n';
        targetSocket.write(raw);
        if (head && head.length) targetSocket.write(head);
        targetSocket.pipe(clientSocket);
        clientSocket.pipe(targetSocket);
      });

      targetSocket.on('close', doneUpgrade);
      clientSocket.on('close', doneUpgrade);
      targetSocket.on('error', (err) => {
        doneUpgrade();
        if ((err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET') && Date.now() - startTime < retryWindowMs) {
          setTimeout(() => {
            if (mode === 'HOLDING') queuedActions.push(attemptUpgrade);
            else attemptUpgrade();
          }, 120);
          return;
        }
        clientSocket.destroy();
      });
      clientSocket.on('error', () => targetSocket.destroy());
    };

    if (mode === 'HOLDING') {
      queuedActions.push(attemptUpgrade);
    } else {
      attemptUpgrade();
    }
  }

  const coreServer = http.createServer((req, res) =>
    forwardHttp(req, res, { targetPort: coreTargetPort, agent: coreAgent, trackKind: 'core' }),
  );
  coreServer.on('upgrade', (req, sock, head) =>
    forwardUpgrade(req, sock, head, { targetPort: coreTargetPort }),
  );

  const webServer = http.createServer((req, res) =>
    forwardHttp(req, res, { targetPort: webTargetPort, agent: webAgent, trackKind: 'web' }),
  );
  webServer.on('upgrade', (req, sock, head) =>
    forwardUpgrade(req, sock, head, { targetPort: webTargetPort }),
  );

  for (const srv of [coreServer, webServer]) {
    srv.on('connection', (sock) => {
      totalActiveConnections++;
      sock.once('close', () => {
        totalActiveConnections = Math.max(0, totalActiveConnections - 1);
      });
    });
  }

  const controlServer = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', `http://${host}`);
    if (parsed.pathname === '/status' && req.method === 'GET') {
      const [coreHealthy, webHealthy] = await Promise.all([
        probeHttp(host, coreTargetPort, '/healthz'),
        probeHttp(host, webTargetPort, '/'),
      ]);
      const now = Date.now();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        mode,
        activeCoreRequests,
        activeWebMutatingRequests,
        activeCoreDetails: [...activeCoreMap.values()].map((x) => ({ ...x, ageMs: now - x.startedAt })),
        queuedRequests: queuedActions.length,
        totalActiveConnections,
        coreHealthy,
        webHealthy,
      }));
      return;
    }

    if (parsed.pathname === '/rollover/arm' && req.method === 'POST') {
      const timeoutMs = Math.max(100, parseInt(parsed.searchParams.get('timeoutMs') || '25000', 10));
      if (activeCoreRequests > 0 || activeWebMutatingRequests > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            const idx = idleWaiters.indexOf(onIdle);
            if (idx !== -1) idleWaiters.splice(idx, 1);
            resolve();
          }, timeoutMs);
          const onIdle = () => {
            clearTimeout(timer);
            resolve();
          };
          idleWaiters.push(onIdle);
        });
      }

      if (activeCoreRequests > 0 || activeWebMutatingRequests > 0) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          held: false,
          activeCoreRequests,
          activeWebMutatingRequests,
        }));
        return;
      }

      enterHold();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ held: true }));
      return;
    }

    if (parsed.pathname === '/rollover/release' && req.method === 'POST') {
      const waitMs = Math.max(500, parseInt(parsed.searchParams.get('waitMs') || '15000', 10));
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        const [coreOk, webOk] = await Promise.all([
          probeHttp(host, coreTargetPort, '/healthz'),
          probeHttp(host, webTargetPort, '/'),
        ]);
        if (coreOk && webOk) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      releaseHold();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ released: true, mode }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  async function listen({ reusePort = true, listenFds = null } = {}) {
    const fds = listenFds || (process.env.PROXY_LISTEN_FDS
      ? process.env.PROXY_LISTEN_FDS.split(',').map((s) => parseInt(s.trim(), 10)).filter(Number.isFinite)
      : null);
    const listenOne = (srv, opts) => new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(opts, () => {
        srv.off('error', reject);
        resolve();
      });
    });
    if (fds && fds.length === 3) {
      await Promise.all([
        listenOne(coreServer, { fd: fds[0] }),
        listenOne(webServer, { fd: fds[1] }),
        listenOne(controlServer, { fd: fds[2] }),
      ]);
    } else {
      await Promise.all([
        listenOne(coreServer, { host, port: coreListenPort, reusePort }),
        listenOne(webServer, { host, port: webListenPort, reusePort }),
        listenOne(controlServer, { host, port: controlListenPort, reusePort }),
      ]);
    }
    return {
      corePort: coreServer.address().port,
      webPort: webServer.address().port,
      controlPort: controlServer.address().port,
    };
  }

  function close() {
    if (holdTimer) clearTimeout(holdTimer);
    releaseHold();
    coreAgent.destroy();
    webAgent.destroy();
    try { controlServer.closeIdleConnections?.(); controlServer.close(); } catch {}
    try { coreServer.closeIdleConnections?.(); coreServer.close(); } catch {}
    try { webServer.closeIdleConnections?.(); webServer.close(); } catch {}
  }

  return {
    coreServer,
    webServer,
    controlServer,
    listen,
    close,
    getState: () => ({ mode, activeCoreRequests, activeWebMutatingRequests, activeWebReadRequests, activeUpgrades, queuedRequests: queuedActions.length }),
  };
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  const proxy = createEasyProxy();
  const addrs = await proxy.listen({ reusePort: true });
  console.log(
    `[ecpa-proxy] Listening core=${LISTEN_HOST}:${addrs.corePort}->${CORE_TARGET_PORT} ` +
    `web=${LISTEN_HOST}:${addrs.webPort}->${WEB_TARGET_PORT} control=${LISTEN_HOST}:${addrs.controlPort}`,
  );
  if (typeof process.send === 'function') {
    process.send({ type: 'ready', addrs });
  }

  let draining = false;
  const shutdown = (sig) => {
    if (draining) return;
    draining = true;
    console.log(`[ecpa-proxy] ${sig} received: draining active requests...`);
    try { proxy.controlServer.closeIdleConnections?.(); proxy.controlServer.close(); } catch {}
    try { proxy.coreServer.closeIdleConnections?.(); proxy.coreServer.close(); } catch {}
    try { proxy.webServer.closeIdleConnections?.(); proxy.webServer.close(); } catch {}

    const check = setInterval(() => {
      const st = proxy.getState();
      if (
        st.activeCoreRequests === 0 &&
        st.activeWebMutatingRequests === 0 &&
        st.activeWebReadRequests === 0 &&
        st.activeUpgrades === 0 &&
        st.queuedRequests === 0
      ) {
        clearInterval(check);
        proxy.close();
        process.exit(0);
      }
    }, 50);
    setTimeout(() => {
      clearInterval(check);
      proxy.close();
      process.exit(0);
    }, DRAIN_TIMEOUT_MS).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('message', (msg) => {
    if (msg && msg.type === 'drain') shutdown('IPC_DRAIN');
  });
}
