#!/usr/bin/env node
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream');

const TARGET_PORT = parseInt(process.env.FREEHAND_TARGET_PORT || '18123', 10);
const PROXY_PORT = parseInt(process.env.FREEHAND_PROXY_PORT || '8765', 10);
const CONTROL_PORT = parseInt(process.env.FREEHAND_CONTROL_PORT || '18125', 10);
const PASSWORD_FILE = process.env.FREEHAND_PASSWORD_FILE || '/home/nixos/.config/freehand/web-password';
const TOKEN_FILE = process.env.FREEHAND_TOKEN_FILE || '/home/nixos/.config/freehand/web-token';
const FALLBACK_TOKEN_FILE = process.env.FREEHAND_FALLBACK_TOKEN_FILE || '/home/nixos/.config/freehand/web-token';
const ROUTING_FILE = process.env.FREEHAND_ROUTING_FILE || '';
const DRAIN_TIMEOUT_MS = parseInt(process.env.FREEHAND_PROXY_DRAIN_TIMEOUT_MS || '1800000', 10);

const COMPRESS_MIN_BYTES = 1024;
const STATIC_ASSET_RE = /\.(?:js|css|svg|ico|woff2?)$/i;
const COMPRESSIBLE_TYPE_RE = /^(?:text\/(?!event-stream\b)|application\/(?:json|javascript|x-javascript|xml)|image\/svg\+xml)/i;
const PEN_SUPPRESS_PREFIX = Buffer.from(
  "window.addEventListener('error',function(e){if(e.message&&(e.message.indexOf('ResizeObserver')!==-1||e.message.indexOf('undelivered notifications')!==-1)){e.stopImmediatePropagation();}},true);\n"
);

const upstreamAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 64,
  keepAliveMsecs: 15000,
});

function getWebToken(tokenFile = TOKEN_FILE, fallbackTokenFile = FALLBACK_TOKEN_FILE) {
  for (const tf of [tokenFile, fallbackTokenFile]) {
    if (!tf) continue;
    try {
      if (fs.existsSync(tf)) {
        const tok = fs.readFileSync(tf, 'utf8').trim();
        if (tok) return tok;
      }
    } catch (e) {}
  }
  return process.env.FREEHAND_WEB_TOKEN || 'freehand-default-web-token-2026';
}

let cachedPassword = null;
let cachedSessionToken = null;
let lastMtime = 0;

function getPassword() {
  try {
    const stat = fs.statSync(PASSWORD_FILE);
    if (stat.mtimeMs !== lastMtime || cachedPassword === null) {
      cachedPassword = fs.readFileSync(PASSWORD_FILE, 'utf8').trim();
      cachedSessionToken = crypto.createHash('sha256').update(cachedPassword + '-freehand-salt-2026').digest('hex');
      lastMtime = stat.mtimeMs;
    }
  } catch (err) {
    if (cachedPassword === null) {
      console.error(`Warning: Could not read password file ${PASSWORD_FILE}: ${err.message}`);
    }
  }
  return { password: cachedPassword, sessionToken: cachedSessionToken };
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  cookieHeader.split(';').forEach(c => {
    const idx = c.indexOf('=');
    if (idx > -1) {
      const k = c.slice(0, idx).trim();
      const v = c.slice(idx + 1).trim();
      if (k) cookies[k] = v;
    }
  });
  return cookies;
}

function isAuthenticated(req) {
  const { password, sessionToken } = getPassword();
  if (!password) return false;

  const cookies = parseCookies(req.headers['cookie']);
  if (cookies['freehand_session'] && cookies['freehand_session'] === sessionToken) {
    return true;
  }

  const auth = req.headers['authorization'];
  if (auth) {
    if (auth.toLowerCase().startsWith('basic ')) {
      const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      const pass = idx > -1 ? decoded.slice(idx + 1) : decoded;
      if (pass === password) return true;
    }
    if (auth.toLowerCase().startsWith('bearer ')) {
      if (auth.slice(7).trim() === password) return true;
    }
  }
  return false;
}

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function pickEncoding(acceptEncodingHeader) {
  if (!acceptEncodingHeader) return null;
  const raw = String(acceptEncodingHeader).toLowerCase();
  if (/\bbr\b/.test(raw) && !/\bbr\s*;\s*q=0(?:\.0+)?\b/.test(raw)) return 'br';
  if (/\bgzip\b/.test(raw) && !/\bgzip\s*;\s*q=0(?:\.0+)?\b/.test(raw)) return 'gzip';
  return null;
}

function isStaticAssetPath(pathname) {
  return !pathname.startsWith('/api/') && STATIC_ASSET_RE.test(pathname);
}

function shouldCompressResponse(req, proxyRes, knownSize = null) {
  if (req.method === 'HEAD') return null;
  if (proxyRes.statusCode !== 200) return null;
  if (req.headers['range']) return null;
  if (proxyRes.headers['content-encoding']) return null;
  const contentType = String(proxyRes.headers['content-type'] || '');
  if (!COMPRESSIBLE_TYPE_RE.test(contentType)) return null;
  const len = knownSize !== null
    ? knownSize
    : (proxyRes.headers['content-length'] !== undefined ? Number(proxyRes.headers['content-length']) : NaN);
  if (Number.isFinite(len) && len < COMPRESS_MIN_BYTES) return null;
  return pickEncoding(req.headers['accept-encoding']);
}

function createCompressor(encoding) {
  if (encoding === 'br') {
    return zlib.createBrotliCompress({
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
    });
  }
  if (encoding === 'gzip') {
    return zlib.createGzip({ level: 4 });
  }
  return null;
}

function compressBuffer(buf, encoding) {
  if (encoding === 'br') {
    return zlib.brotliCompressSync(buf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
    });
  }
  if (encoding === 'gzip') {
    return zlib.gzipSync(buf, { level: 4 });
  }
  return buf;
}

function appendVary(headers, value) {
  const existing = headers['vary'];
  if (!existing) {
    headers['vary'] = value;
  } else if (!String(existing).toLowerCase().includes(value.toLowerCase())) {
    headers['vary'] = `${existing}, ${value}`;
  }
}

function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch) return false;
  const header = String(ifNoneMatch).trim();
  if (header === '*') return true;
  return header.split(',').some(tag => tag.trim().replace(/^W\//, '') === etag);
}

function buildUpstreamHeaders(req, token, targetPort = TARGET_PORT) {
  const headers = { ...req.headers };
  headers.host = `127.0.0.1:${targetPort}`;
  if (headers.origin) {
    headers.origin = `http://127.0.0.1:${targetPort}`;
  }
  if (headers['sec-fetch-site'] === 'cross-site') {
    headers['sec-fetch-site'] = 'same-origin';
  }
  delete headers['if-none-match'];
  delete headers['if-modified-since'];
  headers.authorization = `Bearer ${token}`;
  const existingCookie = headers['cookie'] ? headers['cookie'] + '; ' : '';
  headers['cookie'] = `${existingCookie}freehand_token_${targetPort}=${token}`;
  return headers;
}

function extractSessionId(pathname, searchParams) {
  const m = /^\/api\/sessions\/([^/]+)/.exec(pathname || '');
  if (m && m[1]) {
    try { return decodeURIComponent(m[1]); } catch { return m[1]; }
  }
  if (searchParams) {
    const sid = searchParams.get('session') || searchParams.get('sessionId');
    if (sid) return sid;
  }
  return null;
}

function renderLoginForm(error = '', returnTo = '/') {
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Freehand Agent — Вход</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
    body {
      background-color: #0d1117;
      color: #c9d1d9;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      min-height: 100dvh;
      padding: 1.5rem;
    }
    .card {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 16px;
      padding: 2.5rem 2rem;
      width: 100%;
      max-width: 400px;
      box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.5), 0 8px 10px -6px rgba(0, 0, 0, 0.4);
    }
    .brand {
      width: 52px;
      height: 52px;
      display: grid;
      place-items: center;
      background: #238636;
      color: #ffffff;
      border-radius: 12px;
      font-size: 28px;
      font-weight: 700;
      margin: 0 auto 1.25rem auto;
    }
    h1 {
      font-size: 1.5rem;
      font-weight: 600;
      text-align: center;
      margin-bottom: 0.35rem;
      color: #f0f6fc;
    }
    p.sub {
      font-size: 0.875rem;
      color: #8b949e;
      text-align: center;
      margin-bottom: 1.75rem;
    }
    .error {
      background: rgba(248, 81, 73, 0.15);
      border: 1px solid #f85149;
      color: #ff7b72;
      padding: 0.75rem 1rem;
      border-radius: 8px;
      font-size: 0.875rem;
      margin-bottom: 1.25rem;
      text-align: center;
    }
    .form-group {
      margin-bottom: 1.5rem;
    }
    label {
      display: block;
      font-size: 0.8125rem;
      font-weight: 600;
      margin-bottom: 0.5rem;
      color: #8b949e;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    input[type="password"] {
      width: 100%;
      padding: 0.8rem 1rem;
      border-radius: 8px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #f0f6fc;
      font-size: 1rem;
      outline: none;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    input[type="password"]:focus {
      border-color: #58a6ff;
      box-shadow: 0 0 0 3px rgba(56, 139, 253, 0.25);
    }
    button {
      width: 100%;
      padding: 0.85rem;
      border-radius: 8px;
      border: none;
      background: #238636;
      color: #ffffff;
      font-weight: 600;
      font-size: 1rem;
      cursor: pointer;
      transition: background-color 0.2s;
    }
    button:hover {
      background: #2ea043;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">F</div>
    <h1>Freehand Agent</h1>
    <p class="sub">Введите пароль для доступа к веб-интерфейсу</p>
    ${error ? `<div class="error">${escapeHtml(error)}</div>` : ''}
    <form method="POST" action="/login">
      <input type="hidden" name="return_to" value="${escapeHtml(returnTo)}">
      <div class="form-group">
        <label for="password">Пароль</label>
        <input type="password" id="password" name="password" required autofocus autocomplete="current-password" placeholder="••••••••••••">
      </div>
      <button type="submit">Войти</button>
    </form>
  </div>
</body>
</html>`;
}

function sendBufferedAssetResponse(req, res, proxyRes, rawBody) {
  const newHeaders = { ...proxyRes.headers };
  delete newHeaders['transfer-encoding'];
  let etag = null;
  if (proxyRes.statusCode === 200 && isStaticAssetPath(new URL(req.url, 'http://127.0.0.1').pathname)) {
    const hash = crypto.createHash('sha256').update(rawBody).digest('base64url').slice(0, 24);
    etag = `"${hash}"`;
    newHeaders['etag'] = etag;
    newHeaders['cache-control'] = 'no-cache';
    if (etagMatches(req.headers['if-none-match'], etag)) {
      delete newHeaders['content-length'];
      delete newHeaders['content-encoding'];
      res.writeHead(304, newHeaders);
      res.end();
      return;
    }
  }

  const encoding = shouldCompressResponse(req, proxyRes, rawBody.length);
  if (encoding) {
    const compressed = compressBuffer(rawBody, encoding);
    newHeaders['content-encoding'] = encoding;
    newHeaders['content-length'] = compressed.length;
    appendVary(newHeaders, 'Accept-Encoding');
    res.writeHead(proxyRes.statusCode, newHeaders);
    res.end(compressed);
    return;
  }

  newHeaders['content-length'] = rawBody.length;
  res.writeHead(proxyRes.statusCode, newHeaders);
  res.end(rawBody);
}

function createRoutingState({
  targetPort = parseInt(process.env.FREEHAND_TARGET_PORT || String(TARGET_PORT), 10),
  tokenFile = process.env.FREEHAND_TOKEN_FILE || TOKEN_FILE,
  fallbackTokenFile = process.env.FREEHAND_FALLBACK_TOKEN_FILE || FALLBACK_TOKEN_FILE,
  routingFile = process.env.FREEHAND_ROUTING_FILE || ROUTING_FILE,
} = {}) {
  const state = {
    active: { slot: 'primary', port: targetPort, tokenFile, fallbackTokenFile },
    draining: null,
    drainingBusySessions: new Set(),
    inFlightByPort: new Map(),
    upgradesByPort: new Map(),
  };

  function loadPersisted() {
    if (!routingFile) return;
    try {
      if (!fs.existsSync(routingFile)) return;
      const raw = JSON.parse(fs.readFileSync(routingFile, 'utf8'));
      if (raw && raw.active && Number.isFinite(raw.active.port)) {
        state.active = {
          slot: raw.active.slot || 'primary',
          port: raw.active.port,
          tokenFile: raw.active.tokenFile || tokenFile,
          fallbackTokenFile: raw.active.fallbackTokenFile || fallbackTokenFile,
        };
      }
      if (raw && raw.draining && Number.isFinite(raw.draining.port)) {
        state.draining = {
          slot: raw.draining.slot || 'standby',
          port: raw.draining.port,
          tokenFile: raw.draining.tokenFile || tokenFile,
          fallbackTokenFile: raw.draining.fallbackTokenFile || fallbackTokenFile,
        };
        state.drainingBusySessions = new Set(Array.isArray(raw.drainingBusySessions) ? raw.drainingBusySessions : []);
      }
    } catch (err) {
      console.error(`[freehand-proxy] Failed to load routing file ${routingFile}: ${err.message}`);
    }
  }

  function persist() {
    if (!routingFile) return;
    try {
      fs.mkdirSync(path.dirname(routingFile), { recursive: true });
      const tmp = `${routingFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({
        active: state.active,
        draining: state.draining,
        drainingBusySessions: [...state.drainingBusySessions],
      }, null, 2));
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, routingFile);
    } catch (err) {
      console.error(`[freehand-proxy] Failed to persist routing file ${routingFile}: ${err.message}`);
    }
  }

  loadPersisted();

  function incCount(map, port) {
    map.set(port, (map.get(port) || 0) + 1);
  }
  function decCount(map, port) {
    const next = Math.max(0, (map.get(port) || 0) - 1);
    if (next === 0) map.delete(port);
    else map.set(port, next);
  }

  function selectTarget(pathname, searchParams, method = 'GET') {
    const sid = extractSessionId(pathname, searchParams);
    if (state.draining && sid && state.drainingBusySessions.has(sid)) {
      return state.draining;
    }
    return state.active;
  }

  function totalActiveRequests() {
    let sum = 0;
    for (const v of state.inFlightByPort.values()) sum += v;
    return sum;
  }
  function totalActiveUpgrades() {
    let sum = 0;
    for (const v of state.upgradesByPort.values()) sum += v;
    return sum;
  }

  function switchSlot(payload) {
    const activePort = Number(payload.activePort);
    if (!Number.isFinite(activePort) || activePort < 1) {
      throw new Error('Invalid activePort');
    }
    const prev = state.active;
    state.active = {
      slot: payload.activeSlot || (activePort === 18124 ? 'standby' : 'primary'),
      port: activePort,
      tokenFile: payload.activeTokenFile || tokenFile,
      fallbackTokenFile: payload.activeFallbackTokenFile || fallbackTokenFile,
    };
    const drainingPort = payload.drainingPort !== undefined ? Number(payload.drainingPort) : prev.port;
    if (Number.isFinite(drainingPort) && drainingPort !== activePort) {
      state.draining = {
        slot: payload.drainingSlot || prev.slot,
        port: drainingPort,
        tokenFile: payload.drainingTokenFile || prev.tokenFile,
        fallbackTokenFile: payload.drainingFallbackTokenFile || prev.fallbackTokenFile,
      };
      const busy = Array.isArray(payload.drainingBusySessions) ? payload.drainingBusySessions : [];
      state.drainingBusySessions = new Set(busy.map(String));
    } else {
      state.draining = null;
      state.drainingBusySessions.clear();
    }
    persist();
  }

  function clearDrain() {
    state.draining = null;
    state.drainingBusySessions.clear();
    persist();
  }

  function statusJson() {
    const inFlightByPort = {};
    for (const [k, v] of state.inFlightByPort.entries()) inFlightByPort[String(k)] = v;
    const upgradesByPort = {};
    for (const [k, v] of state.upgradesByPort.entries()) upgradesByPort[String(k)] = v;
    return {
      active: state.active,
      draining: state.draining ? { ...state.draining, busySessions: [...state.drainingBusySessions] } : null,
      inFlightByPort,
      upgradesByPort,
    };
  }

  return {
    state,
    incHttp: (port) => incCount(state.inFlightByPort, port),
    decHttp: (port) => decCount(state.inFlightByPort, port),
    incUpgrade: (port) => incCount(state.upgradesByPort, port),
    decUpgrade: (port) => decCount(state.upgradesByPort, port),
    selectTarget,
    totalActiveRequests,
    totalActiveUpgrades,
    switchSlot,
    clearDrain,
    statusJson,
  };
}

function createProxyServer(options = {}) {
  const routing = options.routing || createRoutingState(options);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');

    if (url.pathname === '/login' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 4096) {
          res.writeHead(413, { 'Content-Type': 'text/plain' });
          res.end('Request body too large');
          req.destroy();
        }
      });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const submittedPassword = params.get('password') || '';
        const returnTo = params.get('return_to') || '/';
        const { password, sessionToken } = getPassword();

        if (password && submittedPassword === password) {
          res.writeHead(302, {
            'Set-Cookie': `freehand_session=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
            'Location': returnTo.startsWith('/') ? returnTo : '/'
          });
          res.end();
        } else {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderLoginForm('Неверный пароль. Попробуйте снова.', returnTo));
        }
      });
      return;
    }

    if (url.pathname === '/logout') {
      res.writeHead(302, {
        'Set-Cookie': 'freehand_session=; Path=/; HttpOnly; Max-Age=0',
        'Location': '/login'
      });
      res.end();
      return;
    }

    if (!isAuthenticated(req)) {
      if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/login' || (req.method === 'GET' && (req.headers.accept || '').includes('text/html'))) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderLoginForm('', req.url));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized: authentication required' }));
      return;
    }

    if (url.pathname === '/login') {
      res.writeHead(302, { 'Location': '/' });
      res.end();
      return;
    }

    const target = routing.selectTarget(url.pathname, url.searchParams, req.method);
    const targetPort = target.port;
    const token = getWebToken(target.tokenFile, target.fallbackTokenFile);
    const headers = buildUpstreamHeaders(req, token, targetPort);
    const isPen = url.pathname === '/pen.js' && req.method === 'GET';
    const isStaticGet = req.method === 'GET' && isStaticAssetPath(url.pathname);

    let settled = false;
    routing.incHttp(targetPort);
    const doneHttp = () => {
      if (settled) return;
      settled = true;
      routing.decHttp(targetPort);
    };
    res.once('finish', doneHttp);
    res.once('close', doneHttp);

    const proxyReq = http.request({
      hostname: '127.0.0.1',
      port: targetPort,
      path: req.url,
      method: req.method,
      headers,
      agent: upstreamAgent,
    }, (proxyRes) => {
      if (isPen || (isStaticGet && proxyRes.statusCode === 200 && !proxyRes.headers['content-encoding'] && Number(proxyRes.headers['content-length'] || 0) <= 2 * 1024 * 1024)) {
        const chunks = [];
        proxyRes.on('data', chunk => chunks.push(chunk));
        proxyRes.on('end', () => {
          const rawBody = isPen
            ? Buffer.concat([PEN_SUPPRESS_PREFIX, ...chunks])
            : Buffer.concat(chunks);
          sendBufferedAssetResponse(req, res, proxyRes, rawBody);
        });
        return;
      }

      const encoding = shouldCompressResponse(req, proxyRes);
      if (encoding) {
        const compressor = createCompressor(encoding);
        const newHeaders = { ...proxyRes.headers };
        delete newHeaders['content-length'];
        delete newHeaders['transfer-encoding'];
        newHeaders['content-encoding'] = encoding;
        appendVary(newHeaders, 'Accept-Encoding');
        res.writeHead(proxyRes.statusCode, newHeaders);
        pipeline(proxyRes, compressor, res, (err) => {
          if (err && !res.destroyed) {
            res.destroy();
          }
        });
        return;
      }

      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      proxyRes.pipe(res);
    });

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Bad Gateway: Freehand Web server unreachable', details: err.message }));
      } else if (!res.destroyed) {
        res.destroy();
      }
      doneHttp();
    });

    res.on('close', () => {
      if (!res.writableFinished && !proxyReq.destroyed) {
        proxyReq.destroy();
      }
    });

    req.pipe(proxyReq);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    if (!isAuthenticated(req)) {
      clientSocket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const target = routing.selectTarget(url.pathname, url.searchParams, req.method);
    const targetPort = target.port;
    const token = getWebToken(target.tokenFile, target.fallbackTokenFile);

    let upgClosed = false;
    const doneUpgrade = () => {
      if (upgClosed) return;
      upgClosed = true;
      routing.decUpgrade(targetPort);
    };

    const targetSocket = net.connect(targetPort, '127.0.0.1', () => {
      routing.incUpgrade(targetPort);
      let rawReq = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (let [k, v] of Object.entries(req.headers)) {
        const lk = k.toLowerCase();
        if (lk === 'host') v = `127.0.0.1:${targetPort}`;
        if (lk === 'origin') v = `http://127.0.0.1:${targetPort}`;
        if (lk === 'sec-fetch-site' && v === 'cross-site') v = 'same-origin';
        if (lk === 'authorization') v = `Bearer ${token}`;
        if (lk === 'cookie') {
          v = `${v ? v + '; ' : ''}freehand_token_${targetPort}=${token}`;
        }
        rawReq += `${k}: ${v}\r\n`;
      }
      if (!req.headers['cookie']) {
        rawReq += `Cookie: freehand_token_${targetPort}=${token}\r\n`;
      }
      if (!req.headers['authorization']) {
        rawReq += `Authorization: Bearer ${token}\r\n`;
      }
      rawReq += '\r\n';
      targetSocket.write(rawReq);
      if (head && head.length) targetSocket.write(head);
      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });
    targetSocket.on('close', doneUpgrade);
    clientSocket.on('close', doneUpgrade);
    targetSocket.on('error', () => {
      doneUpgrade();
      clientSocket.destroy();
    });
    clientSocket.on('error', () => {
      doneUpgrade();
      targetSocket.destroy();
    });
  });

  server._routing = routing;
  return server;
}

function createControlServer(routing) {
  return http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/_proxy/status' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(routing.statusJson()));
      return;
    }
    if (url.pathname === '/_proxy/switch' && req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        try {
          const payload = body ? JSON.parse(body) : {};
          routing.switchSlot(payload);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...routing.statusJson() }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
    if (url.pathname === '/_proxy/clear-drain' && req.method === 'POST') {
      routing.clearDrain();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...routing.statusJson() }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
}

async function startFreehandProxy({
  proxyPort = PROXY_PORT,
  controlPort = CONTROL_PORT,
  listenFds = null,
  routingOptions = {},
} = {}) {
  const routing = createRoutingState(routingOptions);
  const proxyServer = createProxyServer({ routing });
  const controlServer = createControlServer(routing);

  const fds = listenFds || (process.env.PROXY_LISTEN_FDS
    ? process.env.PROXY_LISTEN_FDS.split(',').map(s => parseInt(s.trim(), 10)).filter(Number.isFinite)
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
      listenOne(proxyServer, { host: '127.0.0.1', port: proxyPort, reusePort: true }),
      listenOne(controlServer, { host: '127.0.0.1', port: controlPort, reusePort: true }),
    ]);
  }

  return {
    proxyServer,
    controlServer,
    routing,
    addrs: {
      proxyPort: proxyServer.address().port,
      controlPort: controlServer.address().port,
    },
    close() {
      upstreamAgent.destroy();
      try { controlServer.closeIdleConnections?.(); controlServer.close(); } catch {}
      try { proxyServer.closeIdleConnections?.(); proxyServer.close(); } catch {}
    },
  };
}

if (require.main === module) {
  (async () => {
    const stack = await startFreehandProxy();
    console.log(
      `Freehand Web Auth Proxy listening on 127.0.0.1:${stack.addrs.proxyPort} ` +
      `control=127.0.0.1:${stack.addrs.controlPort} -> active=${stack.routing.state.active.slot}:${stack.routing.state.active.port}`
    );
    if (typeof process.send === 'function') {
      process.send({ type: 'ready', addrs: stack.addrs });
    }

    let draining = false;
    const shutdown = (sig) => {
      if (draining) return;
      draining = true;
      console.log(`[freehand-proxy] ${sig} received: draining active requests...`);
      try { stack.controlServer.closeIdleConnections?.(); stack.controlServer.close(); } catch {}
      try { stack.proxyServer.closeIdleConnections?.(); stack.proxyServer.close(); } catch {}
      const check = setInterval(() => {
        if (stack.routing.totalActiveRequests() === 0 && stack.routing.totalActiveUpgrades() === 0) {
          clearInterval(check);
          stack.close();
          process.exit(0);
        }
      }, 50);
      setTimeout(() => {
        clearInterval(check);
        stack.close();
        process.exit(0);
      }, DRAIN_TIMEOUT_MS).unref();
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('message', (msg) => {
      if (msg && msg.type === 'drain') shutdown('IPC_DRAIN');
    });
  })().catch((err) => {
    console.error('[freehand-proxy] Fatal error:', err);
    process.exit(1);
  });
}

module.exports = {
  createProxyServer,
  createRoutingState,
  createControlServer,
  startFreehandProxy,
  extractSessionId,
  pickEncoding,
  isStaticAssetPath,
  shouldCompressResponse,
  etagMatches,
};
