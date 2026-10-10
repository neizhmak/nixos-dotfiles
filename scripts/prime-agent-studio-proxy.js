#!/usr/bin/env node
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TARGET_PORT = parseInt(process.env.STUDIO_TARGET_PORT || '18095', 10);
const PROXY_PORT = parseInt(process.env.STUDIO_PROXY_PORT || '18096', 10);
const PASSWORD_FILE = process.env.STUDIO_PASSWORD_FILE || '/home/nixos/.config/prime-agent-studio/password';

let cachedPassword = null;
let cachedSessionToken = null;
let lastMtime = 0;

function getPassword() {
  try {
    const stat = fs.statSync(PASSWORD_FILE);
    if (stat.mtimeMs !== lastMtime || cachedPassword === null) {
      cachedPassword = fs.readFileSync(PASSWORD_FILE, 'utf8').trim();
      cachedSessionToken = crypto.createHash('sha256').update(cachedPassword + '-studio-salt-2026').digest('hex');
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
  if (cookies['studio_session'] && cookies['studio_session'] === sessionToken) {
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
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Prime Agent Studio — Вход</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
    body {
      background-color: #1b1c1e;
      color: #ededea;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      min-height: 100dvh;
      padding: 1.5rem;
    }
    .card {
      background: #242528;
      border: 1px solid #37383c;
      border-radius: 20px;
      padding: 2.5rem 2rem;
      width: 100%;
      max-width: 400px;
      box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.6), 0 8px 10px -6px rgba(0, 0, 0, 0.5);
    }
    .brand {
      width: 52px;
      height: 52px;
      display: grid;
      place-items: center;
      background: #b7b2e7;
      color: #292737;
      border-radius: 16px;
      font-size: 32px;
      font-weight: 700;
      margin: 0 auto 1.25rem auto;
    }
    h1 {
      font-size: 1.6rem;
      font-weight: 700;
      text-align: center;
      margin-bottom: 0.35rem;
      color: #ededea;
      letter-spacing: -0.5px;
    }
    p.sub {
      font-size: 0.875rem;
      color: #aaaab2;
      text-align: center;
      margin-bottom: 1.75rem;
    }
    .error {
      background: rgba(239, 68, 68, 0.15);
      border: 1px solid #ef4444;
      color: #fca5a5;
      padding: 0.75rem 1rem;
      border-radius: 10px;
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
      color: #cbd5e1;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    input[type="password"] {
      width: 100%;
      padding: 0.9rem 1rem;
      border-radius: 12px;
      border: 1px solid #575363;
      background: #1b1c1e;
      color: #fff;
      font-size: 1.1rem;
      outline: none;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    input[type="password"]:focus {
      border-color: #b7b2e7;
      box-shadow: 0 0 0 3px rgba(183, 178, 231, 0.25);
    }
    button {
      width: 100%;
      padding: 0.9rem;
      border-radius: 12px;
      border: none;
      background: #b7b2e7;
      color: #262437;
      font-weight: 700;
      font-size: 1rem;
      cursor: pointer;
      transition: opacity 0.2s, transform 0.1s;
    }
    button:hover {
      opacity: 0.92;
    }
    button:active {
      transform: scale(0.99);
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">P</div>
    <h1>Prime Agent Studio</h1>
    <p class="sub">Введите пароль для доступа к рабочему пространству</p>
    ${error ? `<div class="error">${escapeHtml(error)}</div>` : ''}
    <form method="POST" action="/login">
      <input type="hidden" name="return_to" value="${escapeHtml(returnTo)}">
      <div class="form-group">
        <label for="password">Пароль / PIN</label>
        <input type="password" id="password" name="password" required autofocus autocomplete="current-password" placeholder="••••••••••••">
      </div>
      <button type="submit">Войти</button>
    </form>
  </div>
</body>
</html>`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');

  // Handle Login POST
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
          'Set-Cookie': `studio_session=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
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

  // Handle Logout
  if (url.pathname === '/logout') {
    res.writeHead(302, {
      'Set-Cookie': 'studio_session=; Path=/; HttpOnly; Max-Age=0',
      'Location': '/login'
    });
    res.end();
    return;
  }

  // Authenticate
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

  // If already authenticated and visiting /login directly, redirect to /
  if (url.pathname === '/login') {
    res.writeHead(302, { 'Location': '/' });
    res.end();
    return;
  }

  // Proxy request to Prime Agent Studio
  const headers = { ...req.headers };
  headers.host = `127.0.0.1:${TARGET_PORT}`;
  if (headers.origin) {
    headers.origin = `http://127.0.0.1:${TARGET_PORT}`;
  }
  if (headers['sec-fetch-site'] === 'cross-site') {
    headers['sec-fetch-site'] = 'same-origin';
  }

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
    res.end(JSON.stringify({ error: 'Bad Gateway: Prime Agent Studio server unreachable', details: err.message }));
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
      if (k.toLowerCase() === 'origin') v = `http://127.0.0.1:${TARGET_PORT}`;
      if (k.toLowerCase() === 'sec-fetch-site' && v === 'cross-site') v = 'same-origin';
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
  console.log(`Prime Agent Studio Auth Proxy listening on 127.0.0.1:${PROXY_PORT} -> target 127.0.0.1:${TARGET_PORT}`);
});
