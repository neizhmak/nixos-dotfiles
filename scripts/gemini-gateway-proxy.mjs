#!/usr/bin/env node
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const LISTEN_HOST = process.env.GEMINI_PROXY_HOST || '127.0.0.1';
const LISTEN_PORT = parseInt(process.env.GEMINI_PROXY_PORT || '18989', 10);
const TARGET_PORT = parseInt(process.env.GEMINI_BACKEND_PORT || '18990', 10);
const CONTROL_PORT = parseInt(process.env.GEMINI_PROXY_CONTROL_PORT || '18991', 10);
const HOLD_MAX_MS = parseInt(process.env.GEMINI_PROXY_HOLD_MAX_MS || '45000', 10);
const RETRY_WINDOW_MS = parseInt(process.env.GEMINI_PROXY_RETRY_WINDOW_MS || '10000', 10);
const DRAIN_TIMEOUT_MS = parseInt(process.env.GEMINI_PROXY_DRAIN_TIMEOUT_MS || '180000', 10);

function probeHealth(host, port, path = '/health', timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path, headers: { Host: `${host}:${port}` }, timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

export function createGeminiProxy({
  host = LISTEN_HOST,
  listenPort = LISTEN_PORT,
  targetPort = TARGET_PORT,
  controlPort = CONTROL_PORT,
  holdMaxMs = HOLD_MAX_MS,
  retryWindowMs = RETRY_WINDOW_MS,
} = {}) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256, keepAliveMsecs: 15000 });

  let mode = 'NORMAL'; // 'NORMAL' | 'HOLDING'
  let holdTimer = null;
  let activeRequests = 0;
  let activeUpgrades = 0;
  let totalActiveConnections = 0;
  let nextReqId = 1;
  const activeMap = new Map();
  const queuedActions = [];
  const idleWaiters = [];

  function notifyIdleWaiters() {
    if (activeRequests === 0) {
      while (idleWaiters.length > 0) {
        idleWaiters.shift()();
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
      console.warn(`[gemini-proxy] Hold timeout (${holdMaxMs}ms) reached; auto-releasing ${queuedActions.length} queued requests`);
      releaseHold();
    }, holdMaxMs);
    holdTimer.unref();
  }

  function buildUpstreamHeaders(req) {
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
    headers.host = `127.0.0.1:${targetPort}`;
    if (headers.origin) {
      headers.origin = `http://127.0.0.1:${targetPort}`;
    }
    return headers;
  }

  function forwardHttp(req, res) {
    const startTime = Date.now();
    const reqId = nextReqId++;
    let released = false;
    let settled = false;

    activeRequests++;
    activeMap.set(reqId, { method: req.method, url: req.url, startedAt: startTime });

    let activeUpstreamReq = null;

    const doneTracking = () => {
      if (settled) return;
      settled = true;
      activeRequests = Math.max(0, activeRequests - 1);
      activeMap.delete(reqId);
      notifyIdleWaiters();
    };

    res.once('finish', doneTracking);
    res.once('close', () => {
      if (!res.writableFinished && activeUpstreamReq && !activeUpstreamReq.destroyed) {
        activeUpstreamReq.destroy();
      }
      doneTracking();
    });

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

      upstreamWritable = false;
      const proxyReq = http.request(
        {
          host,
          port: targetPort,
          path: req.url,
          method: req.method,
          headers: buildUpstreamHeaders(req),
          agent,
        },
        (proxyRes) => {
          released = true;
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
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
          if (Date.now() - startTime < retryWindowMs) {
            setTimeout(() => {
              if (mode === 'HOLDING') queuedActions.push(attemptForward);
              else attemptForward();
            }, 120);
            return;
          }
        }
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'gemini-app2api upstream unavailable', details: err.message }));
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

  function forwardUpgrade(req, clientSocket, head) {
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
        const headers = buildUpstreamHeaders(req);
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

  const proxyServer = http.createServer(forwardHttp);
  proxyServer.on('upgrade', forwardUpgrade);
  proxyServer.on('connection', (sock) => {
    totalActiveConnections++;
    sock.once('close', () => {
      totalActiveConnections = Math.max(0, totalActiveConnections - 1);
    });
  });

  const controlServer = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', `http://${host}`);
    if (parsed.pathname === '/status' && req.method === 'GET') {
      const healthy = await probeHealth(host, targetPort, '/health');
      const now = Date.now();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        mode,
        activeRequests,
        activeUpgrades,
        activeDetails: [...activeMap.values()].map((x) => ({ ...x, ageMs: now - x.startedAt })),
        queuedRequests: queuedActions.length,
        totalActiveConnections,
        backendHealthy: healthy,
      }));
      return;
    }

    if (parsed.pathname === '/rollover/arm' && req.method === 'POST') {
      const timeoutMs = Math.max(100, parseInt(parsed.searchParams.get('timeoutMs') || '25000', 10));
      if (activeRequests > 0) {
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

      if (activeRequests > 0) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ held: false, activeRequests }));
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
        if (await probeHealth(host, targetPort, '/health')) break;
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
    if (fds && fds.length === 2) {
      await Promise.all([
        listenOne(proxyServer, { fd: fds[0] }),
        listenOne(controlServer, { fd: fds[1] }),
      ]);
    } else {
      await Promise.all([
        listenOne(proxyServer, { host, port: listenPort, reusePort }),
        listenOne(controlServer, { host, port: controlPort, reusePort }),
      ]);
    }
    return {
      proxyPort: proxyServer.address().port,
      controlPort: controlServer.address().port,
    };
  }

  function close() {
    if (holdTimer) clearTimeout(holdTimer);
    releaseHold();
    agent.destroy();
    try { controlServer.closeIdleConnections?.(); controlServer.close(); } catch {}
    try { proxyServer.closeIdleConnections?.(); proxyServer.close(); } catch {}
  }

  return {
    proxyServer,
    controlServer,
    listen,
    close,
    getState: () => ({ mode, activeRequests, activeUpgrades, queuedRequests: queuedActions.length }),
  };
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  const proxy = createGeminiProxy();
  const addrs = await proxy.listen({ reusePort: true });
  console.log(`[gemini-proxy] Listening ${LISTEN_HOST}:${addrs.proxyPort}->${TARGET_PORT} control=${LISTEN_HOST}:${addrs.controlPort}`);
  if (typeof process.send === 'function') {
    process.send({ type: 'ready', addrs });
  }

  let draining = false;
  const shutdown = (sig) => {
    if (draining) return;
    draining = true;
    console.log(`[gemini-proxy] ${sig} received: draining active requests...`);
    try { proxy.controlServer.closeIdleConnections?.(); proxy.controlServer.close(); } catch {}
    try { proxy.proxyServer.closeIdleConnections?.(); proxy.proxyServer.close(); } catch {}

    const check = setInterval(() => {
      const st = proxy.getState();
      if (st.activeRequests === 0 && st.activeUpgrades === 0 && st.queuedRequests === 0) {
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
