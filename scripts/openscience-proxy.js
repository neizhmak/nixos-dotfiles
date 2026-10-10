#!/usr/bin/env node
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TARGET_PORT = parseInt(process.env.OPENSCIENCE_TARGET_PORT || '18090', 10);
const PROXY_PORT = parseInt(process.env.OPENSCIENCE_PROXY_PORT || '18091', 10);
const PASSWORD_FILE = process.env.OPENSCIENCE_PASSWORD_FILE || '/home/nixos/.config/openscience/password';

let cachedPassword = null;
let cachedSessionToken = null;
let lastMtime = 0;

function getPassword() {
  try {
    const stat = fs.statSync(PASSWORD_FILE);
    if (stat.mtimeMs !== lastMtime || cachedPassword === null) {
      cachedPassword = fs.readFileSync(PASSWORD_FILE, 'utf8').trim();
      cachedSessionToken = crypto.createHash('sha256').update(cachedPassword + '-openscience-salt-2026').digest('hex');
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

  // Check Cookie
  const cookies = parseCookies(req.headers['cookie']);
  if (cookies['openscience_session'] && cookies['openscience_session'] === sessionToken) {
    return true;
  }

  // Check Authorization header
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

function renderLoginForm(error = '', returnTo = '/') {
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OpenScience — Вход</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
    body {
      background-color: #0b0f19;
      color: #f1f5f9;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 1rem;
    }
    .card {
      background: #111827;
      border: 1px solid #1f2937;
      border-radius: 16px;
      padding: 2.25rem 2rem;
      width: 100%;
      max-width: 380px;
      box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.5), 0 8px 10px -6px rgba(0, 0, 0, 0.4);
    }
    .logo {
      display: flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 1rem;
    }
    .logo svg {
      width: 48px;
      height: 48px;
    }
    h1 {
      font-size: 1.5rem;
      font-weight: 700;
      text-align: center;
      margin-bottom: 0.35rem;
      background: linear-gradient(135deg, #60a5fa, #38bdf8);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    p.sub {
      font-size: 0.875rem;
      color: #94a3b8;
      text-align: center;
      margin-bottom: 1.75rem;
    }
    .error {
      background: rgba(239, 68, 68, 0.15);
      border: 1px solid #ef4444;
      color: #fca5a5;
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
      font-weight: 500;
      margin-bottom: 0.5rem;
      color: #cbd5e1;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    input[type="password"] {
      width: 100%;
      padding: 0.8rem 1rem;
      border-radius: 10px;
      border: 1px solid #374151;
      background: #1f2937;
      color: #fff;
      font-size: 1rem;
      outline: none;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    input[type="password"]:focus {
      border-color: #38bdf8;
      box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.2);
    }
    button {
      width: 100%;
      padding: 0.8rem;
      border-radius: 10px;
      border: none;
      background: linear-gradient(135deg, #2563eb, #0284c7);
      color: white;
      font-weight: 600;
      font-size: 1rem;
      cursor: pointer;
      transition: opacity 0.2s, transform 0.1s;
    }
    button:hover {
      opacity: 0.95;
    }
    button:active {
      transform: scale(0.99);
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">
      <svg viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/>
      </svg>
    </div>
    <h1>OpenScience</h1>
    <p class="sub">Введите пароль для доступа к серверу</p>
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

const server = http.createServer((req, res) => {
  const host = req.headers['host'] || 'localhost';
  const url = new URL(req.url, `http://${host}`);

  // Handle Login POST
  if (url.pathname === '/login' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1e5) req.destroy();
    });
    req.on('end', () => {
      const params = new URLSearchParams(body);
      const pass = params.get('password');
      const returnTo = params.get('return_to') || '/';
      const { password, sessionToken } = getPassword();

      if (password && pass === password) {
        res.writeHead(302, {
          'Set-Cookie': `openscience_session=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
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

  // Handle Login GET
  if (url.pathname === '/login' && req.method === 'GET') {
    const returnTo = url.searchParams.get('return_to') || '/';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderLoginForm('', returnTo));
    return;
  }

  // Check Authentication
  if (!isAuthenticated(req)) {
    const accept = req.headers['accept'] || '';
    if (accept.includes('text/html') && req.method === 'GET') {
      res.writeHead(302, { 'Location': `/login?return_to=${encodeURIComponent(req.url)}` });
      res.end();
      return;
    }
    res.writeHead(401, {
      'Content-Type': 'application/json',
      'WWW-Authenticate': 'Basic realm="OpenScience"'
    });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  // Handle Logout
  if (url.pathname === '/logout') {
    res.writeHead(302, {
      'Set-Cookie': 'openscience_session=; Path=/; HttpOnly; Max-Age=0',
      'Location': '/login'
    });
    res.end();
    return;
  }

  // Proxy request to OpenScience
  const headers = { ...req.headers };
  headers.host = `127.0.0.1:${TARGET_PORT}`;

  const proxyReq = http.request({
    hostname: '127.0.0.1',
    port: TARGET_PORT,
    path: req.url,
    method: req.method,
    headers: headers
  }, (proxyRes) => {
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (err) => {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Bad Gateway: OpenScience server unreachable', details: err.message }));
  });

  req.pipe(proxyReq);
});

// WebSocket support
server.on('upgrade', (req, clientSocket, head) => {
  if (!isAuthenticated(req)) {
    clientSocket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    clientSocket.destroy();
    return;
  }
  const targetSocket = net.connect(TARGET_PORT, '127.0.0.1', () => {
    let rawReq = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
    for (let [k, v] of Object.entries(req.headers)) {
      if (k.toLowerCase() === 'host') v = `127.0.0.1:${TARGET_PORT}`;
      rawReq += `${k}: ${v}\r\n`;
    }
    rawReq += '\r\n';
    targetSocket.write(rawReq);
    if (head && head.length) targetSocket.write(head);
    targetSocket.pipe(clientSocket);
    clientSocket.pipe(targetSocket);
  });
  targetSocket.on('error', () => clientSocket.destroy());
  clientSocket.on('error', () => targetSocket.destroy());
});

server.listen(PROXY_PORT, '127.0.0.1', () => {
  console.log(`OpenScience Auth Proxy listening on 127.0.0.1:${PROXY_PORT} -> target 127.0.0.1:${TARGET_PORT}`);
});
