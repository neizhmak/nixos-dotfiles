import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import { config, getProfilesDir } from './config.mjs';
import {
  listProfiles,
  getProfileInfo,
  getProfileTranscript,
  getProfileImageFile,
  createProfile,
  deleteProfile,
  renameProfile,
  forkProfile,
  sanitizeProfileName,
  searchProfiles,
  getSessionStats,
  autoNameProfile,
  exportSessionHtml,
} from './profiles.mjs';
import {
  getSubagentRunInfo,
  findSubagent,
  parseSubagentSessionFile,
  sendSocketAction,
  hasUnsettledSubagents,
} from './subagents.mjs';
import { agentPool } from './agent-pool.mjs';

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 10 * 1024 * 1024) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, data, status = 200, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(data));
}

function proxyToUpstream(req, res) {
  const upstreamAuthority = `${config.upstreamHost}:${config.upstreamPort}`;
  const headers = { ...req.headers };
  headers.host = upstreamAuthority;
  if (headers.origin) {
    headers.origin = `http://${upstreamAuthority}`;
  }
  const clientHost = req.headers.host || upstreamAuthority;
  headers['x-forwarded-host'] = clientHost;
  headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'http';
  headers['x-forwarded-for'] = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '127.0.0.1';

  const options = {
    hostname: config.upstreamHost,
    port: config.upstreamPort,
    path: req.url,
    method: req.method,
    headers,
  };

  const proxyReq = http.request(options, (proxyRes) => {
    const resHeaders = { ...proxyRes.headers };
    if (resHeaders.location) {
      try {
        const loc = new URL(resHeaders.location, `http://${upstreamAuthority}`);
        if (loc.host === upstreamAuthority) {
          resHeaders.location = `${loc.pathname}${loc.search}${loc.hash}`;
        }
      } catch {}
    }
    res.writeHead(proxyRes.statusCode || 500, resHeaders);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      sendJson(res, { error: 'Upstream unavailable', details: err.message }, 502);
    }
  });

  req.pipe(proxyReq);
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = parsedUrl.pathname;
    const method = req.method;

    try {
      // 1. GET /api/sessions
      if (pathname === '/api/sessions' && method === 'GET') {
        const sessions = listProfiles();
        return sendJson(res, {
          sessions,
          sessionListVersion: String(Date.now()),
          runningSessionIds: agentPool.getRunningSessionIds(),
          awaitingInputSessionIds: [],
          completionNotificationSuppressedSessionIds: [],
        });
      }

      // 2. POST /api/sessions/delete
      if (pathname === '/api/sessions/delete' && method === 'POST') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.ids) ? body.ids : [];
        for (const id of ids) {
          const session = agentPool.getSession(id, false);
          if (session) session.stop();
          deleteProfile(id);
        }
        return sendJson(res, { ok: true, deleted: ids.length });
      }

      // 2a. GET /api/sessions/search
      if (pathname === '/api/sessions/search' && method === 'GET') {
        const q = (parsedUrl.searchParams.get('q') || '').trim();
        if (q.length > 200) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify({ error: 'Search query exceeds 200 characters' }));
        }
        const searchRes = searchProfiles(q);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify(searchRes));
      }

      // 2b. POST /api/sessions/stats
      if (pathname === '/api/sessions/stats' && method === 'POST') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body?.ids) ? body.ids : [];
        const stats = {};
        for (const id of ids.slice(0, 200)) {
          const summary = getSessionStats(id);
          if (summary) stats[id] = summary;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ stats }));
      }

      // 3. POST /api/sessions/:id/fork
      const forkMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/fork$/);
      if (forkMatch && method === 'POST') {
        const id = decodeURIComponent(forkMatch[1]);
        const newSessionId = forkProfile(id);
        if (!newSessionId) return sendJson(res, { error: 'Fork failed' }, 404);
        const info = getProfileInfo(newSessionId);
        return sendJson(res, { sessionId: newSessionId, session: info });
      }

      // 4. GET /api/sessions/:id/context
      const contextMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/context$/);
      if (contextMatch && method === 'GET') {
        const id = decodeURIComponent(contextMatch[1]);
        const leafId = parsedUrl.searchParams.get('leafId') || undefined;
        const rawTail = parseInt(parsedUrl.searchParams.get('tail') || '50', 10);
        const tail = isNaN(rawTail) ? 50 : Math.min(Math.max(rawTail, 1), 1000);

        const before = parsedUrl.searchParams.get('before') || undefined;

        const transcript = getProfileTranscript(id, { leafId, tail, before });
        if (transcript) {
          return sendJson(res, {
            context: transcript.context,
            tail,
            before: before || null,
          });
        }
        return sendJson(res, { error: 'Session not found' }, 404);
      }

      // 4a. POST /api/sessions/:id/auto-name
      const autoNameMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/auto-name$/);
      if (autoNameMatch && method === 'POST') {
        const id = decodeURIComponent(autoNameMatch[1]);
        const result = autoNameProfile(id);
        if (!result) return sendJson(res, { error: 'Session not found' }, 404);
        return sendJson(res, result);
      }

      // 4b. GET /api/sessions/:id/export
      const exportMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/export$/);
      if (exportMatch && method === 'GET') {
        const id = decodeURIComponent(exportMatch[1]);
        const inline = parsedUrl.searchParams.get('inline') === '1';
        return await exportSessionHtml(id, inline, res);
      }

      // 4c. GET /api/sessions/:id/state
      const sessionStateMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/state$/);
      if (sessionStateMatch && method === 'GET') {
        const id = decodeURIComponent(sessionStateMatch[1]);
        const session = agentPool.getSession(id, false);
        if (session && session.isAlive) {
          const state = await session.send({ type: 'get_state' });
          return sendJson(res, { running: true, state });
        }
        const info = getProfileInfo(id);
        if (info) {
          return sendJson(res, { running: false });
        }
        const sub = getSubagentRunInfo(id);
        if (sub) {
          return sendJson(res, { running: sub.status === 'running' });
        }
        return sendJson(res, { error: 'Session not found' }, 404);
      }

      // 4d. GET /api/sessions/:id/images/:hash
      const imageMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/images\/([0-9a-fA-F]+)$/);
      if (imageMatch && method === 'GET') {
        const id = decodeURIComponent(imageMatch[1]);
        const hash = imageMatch[2];
        const filePath = getProfileImageFile(id, hash);
        if (!filePath || !fs.existsSync(filePath)) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          return res.end('Image not found');
        }

        const ext = path.extname(filePath).toLowerCase();
        const mimeTypes = {
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
          '.gif': 'image/gif',
          '.svg': 'image/svg+xml',
        };
        const mime = mimeTypes[ext] || 'application/octet-stream';
        res.writeHead(200, {
          'Content-Type': mime,
          'Cache-Control': 'public, max-age=31536000, immutable',
        });
        const stream = fs.createReadStream(filePath);
        return stream.pipe(res);
      }

      // 5. /api/sessions/:id
      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessionMatch) {
        const id = decodeURIComponent(sessionMatch[1]);

        if (method === 'GET') {
          const leafId = parsedUrl.searchParams.get('leafId') || undefined;
          const tailParam = parsedUrl.searchParams.get('tail');
          const tail = tailParam ? parseInt(tailParam, 10) : 50;

          // Check if profile
          const transcript = getProfileTranscript(id, { leafId, tail });
          if (transcript) return sendJson(res, transcript);

          // Check if subagent
          const found = findSubagent(id);
          if (found && found.sessionFile) {
            const subSession = parseSubagentSessionFile(found.sessionFile, id, found.profile);
            if (subSession) return sendJson(res, subSession);
          }

          return sendJson(res, { error: 'Session not found' }, 404);
        }

        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          if (!body.name) return sendJson(res, { error: 'name is required' }, 400);
          const ok = renameProfile(id, body.name);
          return ok ? sendJson(res, { ok: true }) : sendJson(res, { error: 'Rename failed' }, 400);
        }

        if (method === 'DELETE') {
          const session = agentPool.getSession(id, false);
          if (session) session.stop();
          const ok = deleteProfile(id);
          return ok ? sendJson(res, { ok: true }) : sendJson(res, { error: 'Not found' }, 404);
        }
      }

      // 6. POST /api/agent/new
      if (pathname === '/api/agent/new' && method === 'POST') {
        const body = await readJsonBody(req);
        let name = body.name;
        if (!name && body.message) {
          name = sanitizeProfileName(body.message.slice(0, 30));
        }
        if (!name) name = `chat_${Date.now().toString(36)}`;

        const profileName = createProfile(name);
        const session = agentPool.getSession(profileName, true);

        if (body.type === 'prompt' && body.message) {
          session.send({ type: 'prompt', message: body.message });
        }

        return sendJson(res, {
          success: true,
          realSessionId: profileName,
          model: 'default',
          thinkingLevel: 'high',
        });
      }

      // 7. GET /api/agent/running
      if (pathname === '/api/agent/running' && method === 'GET') {
        return sendJson(res, {
          sessionListVersion: String(Date.now()),
          runningSessionIds: agentPool.getRunningSessionIds(),
          awaitingInputSessionIds: [],
          completionNotificationSuppressedSessionIds: [],
          subagentsActiveSessionIds: [],
          sessionUiStateRevision: null,
        });
      }

      // 8. GET /api/agent/:id/events (SSE)
      const eventsMatch = pathname.match(/^\/api\/agent\/([^/]+)\/events$/);
      if (eventsMatch && method === 'GET') {
        const id = decodeURIComponent(eventsMatch[1]);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });

        const session = agentPool.getSession(id, true);
        session.addClient(res);
        return;
      }

      // 8a. POST /api/agent/:id/lease
      const leaseMatch = pathname.match(/^\/api\/agent\/([^/]+)\/lease$/);
      if (leaseMatch && method === 'POST') {
        const id = decodeURIComponent(leaseMatch[1]);
        const session = agentPool.getSession(id, false);
        const alive = Boolean(session && session.isAlive);
        if (alive) {
          session.touch();
        }
        let running = alive && session.isRunning();
        if (!running) {
          // Check if profile had recent file appends (active TUI or external turn)
          try {
            const mainDir = path.join(getProfilesDir(), id, 'main');
            if (fs.existsSync(mainDir)) {
              const files = fs.readdirSync(mainDir).filter(f => f.endsWith('.jsonl')).sort();
              if (files.length > 0) {
                const stat = fs.statSync(path.join(mainDir, files[files.length - 1]));
                if (Date.now() - stat.mtimeMs < 30000) {
                  running = true;
                }
              }
            }
          } catch {}
        }
        const awaitingInput = alive && session.isAwaitingInput();
        const subagentsActive = hasUnsettledSubagents(id);

        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        return res.end(JSON.stringify({
          success: true,
          running,
          awaitingInput,
          subagentsActive,
        }));
      }

      // 9. /api/agent/:id
      const agentMatch = pathname.match(/^\/api\/agent\/([^/]+)$/);
      if (agentMatch) {
        const id = decodeURIComponent(agentMatch[1]);

        if (method === 'GET') {
          const session = agentPool.getSession(id, true);
          const state = await session.send({ type: 'get_state' });
          return sendJson(res, {
            running: session.isAlive,
            state,
          });
        }

        if (method === 'POST') {
          const body = await readJsonBody(req);
          const session = agentPool.getSession(id, true);

          if (body.type === 'abort') {
            session.abort();
            return sendJson(res, { success: true });
          }

          const result = await session.send(body);
          return sendJson(res, { success: true, data: result });
        }
      }

      // 10. /api/subagents/settings
      if (pathname === '/api/subagents/settings') {
        if (method === 'GET') {
          return sendJson(res, { enabled: false, maxConcurrent: 0 });
        }
        if (method === 'PUT') {
          return sendJson(res, { error: 'Built-in subagents disabled in OptChat mode' }, 403);
        }
      }

      // 11. /api/subagents/profiles
      if (pathname === '/api/subagents/profiles' && method === 'GET') {
        return sendJson(res, { profiles: [] });
      }

      // 12. GET & POST /api/subagents/:id
      const subagentMatch = pathname.match(/^\/api\/subagents\/([^/]+)$/);
      if (subagentMatch) {
        const id = decodeURIComponent(subagentMatch[1]);

        if (method === 'GET') {
          const run = getSubagentRunInfo(id);
          if (!run) return sendJson(res, { error: 'Subagent run not found' }, 404);
          return sendJson(res, { run });
        }

        if (method === 'POST') {
          const body = await readJsonBody(req);
          const found = findSubagent(id);
          if (!found) return sendJson(res, { error: 'Subagent not found' }, 404);

          if (body.action === 'steer') {
            await sendSocketAction(found.profile, { action: 'say', id, text: body.message || '' });
            return sendJson(res, { ok: true });
          } else if (body.action === 'abort') {
            await sendSocketAction(found.profile, { action: 'interrupt', id });
            return sendJson(res, { ok: true });
          }
          return sendJson(res, { error: 'Unknown action' }, 400);
        }
      }

      // 13. Fallback: proxy all other requests to upstream Next.js
      return proxyToUpstream(req, res);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, { error: err.message || 'Internal Server Error' }, 500);
      }
    }
  });
}

if (process.argv[1] && process.argv[1].endsWith('server.mjs')) {
  const server = createServer();
  server.listen(config.port, '0.0.0.0', () => {
    console.log(`[pi-web-bridge] Listening on 0.0.0.0:${config.port}`);
    console.log(`[pi-web-bridge] Upstream target: http://${config.upstreamHost}:${config.upstreamPort}`);
    console.log(`[pi-web-bridge] OptChat home: ${config.optchatHome}`);
  });
}
