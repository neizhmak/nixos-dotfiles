#!/usr/bin/env node
// Local OpenAI-compatible load balancer that spreads one logical model
// (e.g. "DeepSeek 4.1 Flash") across several OpenAI-compatible providers.
//
// Upstreams are read from pi's models.json, so API keys never live in the Nix
// store. Configure the upstream list with LB_UPSTREAMS:
//
//   LB_UPSTREAMS="new-provider:deepseek-v4-1-flash,new-provider-1:deepseek/deepseek-v4.1-flash:free"
//
// Left part = provider key in models.json, right part = that provider's model id.
//
// Behaviour
//   * round-robin first choice, healthy upstreams preferred (lower fail count,
//     lower latency), cooling-down upstreams are skipped;
//   * retryable upstream failures (429, 408, 5xx, connection errors, timeouts)
//     mark the upstream and transparently replay the request on the next one —
//     only while nothing has been sent to the client yet;
//   * exponential cooldown per upstream (5s .. 5min), reset on success;
//   * GET /health returns live stats, GET /v1/models lists the exposed model.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const PORT = Number(process.env.LB_PORT || 18990);
const HOST = process.env.LB_HOST || '127.0.0.1';
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
const MODELS_FILE = process.env.LB_MODELS_FILE || path.join(AGENT_DIR, 'models.json');
const EXPOSED_MODEL = process.env.LB_MODEL_ID || 'deepseek-v4.1-flash';
const HEADERS_TIMEOUT_MS = Number(process.env.LB_HEADERS_TIMEOUT_MS || 3_600_000);
const IDLE_TIMEOUT_MS = Number(process.env.LB_IDLE_TIMEOUT_MS || 3_600_000);
const FIRST_BYTE_TIMEOUT_MS = Number(process.env.LB_FIRST_BYTE_TIMEOUT_MS || 120_000);
const COOLDOWN_BASE_MS = Number(process.env.LB_COOLDOWN_BASE_MS || 5_000);
const COOLDOWN_MAX_MS = Number(process.env.LB_COOLDOWN_MAX_MS || 300_000);
const MAX_ATTEMPTS = Number(process.env.LB_MAX_ATTEMPTS || 6);
const VERBOSE = process.env.LB_VERBOSE !== '0';

const DEFAULT_UPSTREAMS = 'new-provider:deepseek-v4-1-flash,new-provider-1:deepseek/deepseek-v4.1-flash:free';

function log(...args) {
  if (VERBOSE) console.log(new Date().toISOString(), '[lb]', ...args);
}

function die(message) {
  console.error(`[lb] ${message}`);
  process.exit(1);
}

function readModelsConfig() {
  try {
    return JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8')).providers || {};
  } catch (err) {
    die(`cannot read ${MODELS_FILE}: ${err.message}`);
  }
}

function parseUpstreamSpec(spec) {
  return spec
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const idx = part.indexOf(':');
      if (idx <= 0) die(`bad LB_UPSTREAMS entry "${part}" (expected provider:model-id)`);
      return { provider: part.slice(0, idx), model: part.slice(idx + 1) };
    });
}

class Upstream {
  constructor({ provider, model, baseUrl, apiKey }) {
    this.provider = provider;
    this.model = model;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.fails = 0;
    this.coolUntil = 0;
    this.latency = 2_000;
    this.ok = 0;
    this.err = 0;
    this.inflight = 0;
    this.lastError = null;
    this.url = new URL(`${this.baseUrl}/chat/completions`);
    this.transport = this.url.protocol === 'https:' ? https : http;
  }

  available(now) {
    // Once the cooldown expired the upstream gets a clean slate, otherwise a
    // single old failure would keep it deprioritised (and never retried).
    if (this.coolUntil !== 0 && now >= this.coolUntil) {
      this.coolUntil = 0;
      this.fails = 0;
    }
    return now >= this.coolUntil;
  }

  markSuccess(latencyMs) {
    this.ok += 1;
    this.fails = 0;
    this.coolUntil = 0;
    this.lastError = null;
    if (Number.isFinite(latencyMs) && latencyMs > 0) {
      this.latency = Math.round(this.latency * 0.7 + Math.min(latencyMs, 600_000) * 0.3);
    }
  }

  markFailure(reason) {
    this.err += 1;
    this.fails += 1;
    this.lastError = String(reason || 'error').slice(0, 200);
    const cool = Math.min(COOLDOWN_MAX_MS, COOLDOWN_BASE_MS * 2 ** Math.min(this.fails - 1, 10));
    this.coolUntil = Date.now() + cool;
    log(`upstream ${this.provider} failing (${this.lastError}) -> cooldown ${cool}ms`);
  }

  stats() {
    return {
      provider: this.provider,
      model: this.model,
      baseUrl: this.baseUrl,
      ok: this.ok,
      err: this.err,
      fails: this.fails,
      inflight: this.inflight,
      latencyMs: this.latency,
      coolingDownMs: Math.max(0, this.coolUntil - Date.now()),
      lastError: this.lastError,
    };
  }
}

const providers = readModelsConfig();
const specs = parseUpstreamSpec(process.env.LB_UPSTREAMS || DEFAULT_UPSTREAMS);
const upstreams = specs.map(({ provider, model }) => {
  const cfg = providers[provider];
  if (!cfg) die(`provider "${provider}" not found in ${MODELS_FILE}`);
  if (!cfg.baseUrl) die(`provider "${provider}" has no baseUrl in ${MODELS_FILE}`);
  return new Upstream({ provider, model, baseUrl: cfg.baseUrl, apiKey: cfg.apiKey || '' });
});
if (upstreams.length === 0) die('no upstreams configured');

const modelIds = [...new Set([EXPOSED_MODEL, ...upstreams.map((u) => u.model)])];
let rr = 0;

function pickOrder() {
  const now = Date.now();
  const availableNow = upstreams.filter((u) => u.available(now));
  const cooling = upstreams.filter((u) => !u.available(now));
  // Rotate round-robin among healthy upstreams so traffic is actually spread
  // (latency is only a tie-breaker, not a reason to pin one provider).
  let head = availableNow;
  if (head.length > 1) {
    const shift = rr % head.length;
    rr += 1;
    head = head.slice(shift).concat(head.slice(0, shift));
  } else {
    rr += 1;
  }
  head = [...head].sort((a, b) => a.fails - b.fails);
  return head.concat([...cooling].sort((a, b) => a.latency - b.latency));
}

function isRetryableStatus(status) {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

function statsPayload() {
  return {
    ok: true,
    exposedModel: EXPOSED_MODEL,
    modelsFile: MODELS_FILE,
    upstreams: upstreams.map((u) => u.stats()),
  };
}

function handleChat(req, res) {
  readBody(req)
    .then((raw) => {
      let body;
      try {
        body = JSON.parse(raw.toString('utf8') || '{}');
      } catch (err) {
        sendJson(res, 400, { error: { message: `invalid JSON body: ${err.message}`, type: 'invalid_request_error' } });
        return;
      }
      const wantsStream = body.stream === true;
      const clientWantsModel = body.model || EXPOSED_MODEL;
      const order = pickOrder();
      let attempt = 0;
      const tried = new Map();

      // Prefer an upstream that is healthy and not tried yet in this request;
      // fall back to the least-tried one so transient 429s still get retried.
      const chooseUpstream = () => {
        const now = Date.now();
        const scored = order.map((u, i) => ({ u, i, n: tried.get(u.provider) || 0 }));
        const healthy = scored.filter((s) => s.u.available(now));
        const pool = healthy.length ? healthy : scored;
        pool.sort((a, b) => (a.n !== b.n ? a.n - b.n : a.i - b.i));
        return pool[0].u;
      };

      const attemptNext = (reason) => {
        if (res.writableEnded || res.destroyed) return;
        if (attempt >= MAX_ATTEMPTS) {
          log(`giving up after ${attempt} attempt(s): ${reason}`);
          sendJson(res, 502, {
            error: {
              message: `all upstreams failed: ${reason}`,
              type: 'provider_unavailable',
              code: 'provider_unavailable',
            },
          });
          return;
        }
        const upstream = chooseUpstream();
        tried.set(upstream.provider, (tried.get(upstream.provider) || 0) + 1);
        attempt += 1;
        const payload = { ...body, model: upstream.model };
        const buf = Buffer.from(JSON.stringify(payload));
        const headers = {
          'content-type': 'application/json',
          accept: wantsStream ? 'text/event-stream' : 'application/json',
          'content-length': buf.length,
        };
        if (upstream.apiKey) headers.authorization = `Bearer ${upstream.apiKey}`;
        if (req.headers['openai-beta']) headers['openai-beta'] = req.headers['openai-beta'];

        const startedAt = Date.now();
        upstream.inflight += 1;
        let settled = false;
        let clientStarted = false;
        let idleTimer = null;
        let firstByteTimer = null;

        const release = () => {
          if (settled) return;
          settled = true;
          upstream.inflight -= 1;
          if (idleTimer) clearTimeout(idleTimer);
          if (firstByteTimer) clearTimeout(firstByteTimer);
        };

        const upReq = upstream.transport.request(
          {
            protocol: upstream.url.protocol,
            hostname: upstream.url.hostname,
            port: upstream.url.port,
            method: 'POST',
            path: `${upstream.url.pathname}${upstream.url.search}`,
            headers,
          },
          (upRes) => {
            const status = upRes.statusCode || 502;
            const okStatus = status >= 200 && status < 300;

            if (!okStatus) {
              const chunks = [];
              upRes.on('data', (c) => chunks.push(c));
              upRes.on('end', () => {
                release();
                const text = Buffer.concat(chunks).toString('utf8');
                if (isRetryableStatus(status)) {
                  upstream.markFailure(`HTTP ${status} ${text.slice(0, 160)}`);
                  attemptNext(`HTTP ${status} from ${upstream.provider}`);
                  return;
                }
                upstream.markSuccess(Date.now() - startedAt);
                res.writeHead(status, {
                  'content-type': upRes.headers['content-type'] || 'application/json',
                  'cache-control': 'no-store',
                });
                res.end(text);
              });
              upRes.on('error', () => {
                release();
                attemptNext('upstream response error');
              });
              return;
            }

            const startTimer = () => {
              if (idleTimer) clearTimeout(idleTimer);
              idleTimer = setTimeout(() => {
                log(`upstream ${upstream.provider} idle timeout`);
                upRes.destroy(new Error('idle timeout'));
              }, IDLE_TIMEOUT_MS);
            };
            startTimer();
            if (firstByteTimer) {
              clearTimeout(firstByteTimer);
              firstByteTimer = null;
            }

            if (!wantsStream) {
              const chunks = [];
              upRes.on('data', (c) => {
                startTimer();
                chunks.push(c);
              });
              upRes.on('end', () => {
                release();
                upstream.markSuccess(Date.now() - startedAt);
                const text = Buffer.concat(chunks).toString('utf8');
                res.writeHead(200, {
                  'content-type': upRes.headers['content-type'] || 'application/json',
                  'cache-control': 'no-store',
                });
                res.end(text);
              });
              upRes.on('error', (err) => {
                release();
                upstream.markFailure(`body: ${err.message}`);
                attemptNext(`body error ${err.message}`);
              });
              return;
            }

            // Streaming: hold the response until the first real byte so a
            // failure right after headers can still be retried elsewhere.
            const beginStream = (firstChunk) => {
              if (clientStarted) return;
              clientStarted = true;
              upstream.markSuccess(Date.now() - startedAt);
              res.writeHead(200, {
                'content-type': upRes.headers['content-type'] || 'text/event-stream',
                'cache-control': 'no-store',
                connection: 'keep-alive',
              });
              if (firstChunk) res.write(firstChunk);
            };

            upRes.on('data', (chunk) => {
              startTimer();
              if (!clientStarted) {
                if (!chunk || chunk.length === 0) return;
                beginStream(chunk);
                return;
              }
              res.write(chunk);
            });
            upRes.on('end', () => {
              release();
              if (!clientStarted) {
                upstream.markFailure('empty stream');
                attemptNext(`empty stream from ${upstream.provider}`);
                return;
              }
              upstream.markSuccess(Date.now() - startedAt);
              res.end();
            });
            upRes.on('error', (err) => {
              release();
              if (clientStarted) {
                log(`stream broke mid-response on ${upstream.provider}: ${err.message}`);
                res.destroy();
                return;
              }
              upstream.markFailure(`stream: ${err.message}`);
              attemptNext(`stream error ${err.message}`);
            });
          },
        );

        upReq.setTimeout(HEADERS_TIMEOUT_MS, () => {
          upReq.destroy(new Error('headers timeout'));
        });
        firstByteTimer = setTimeout(() => {
          if (settled || clientStarted) return;
          log(`upstream ${upstream.provider} first-byte timeout`);
          upReq.destroy(new Error('first byte timeout'));
        }, FIRST_BYTE_TIMEOUT_MS);
        upReq.on('error', (err) => {
          release();
          if (clientStarted) {
            log(`upstream error after stream start: ${err.message}`);
            res.destroy();
            return;
          }
          upstream.markFailure(err.message);
          attemptNext(`${upstream.provider}: ${err.message}`);
        });
        res.on('close', () => {
          if (!res.writableFinished) upReq.destroy();
        });

        log(`-> ${upstream.provider} model=${upstream.model} stream=${wantsStream} client=${clientWantsModel}`);
        upReq.end(buf);
      };

      attemptNext('no attempt made');
    })
    .catch((err) => {
      if (!res.headersSent) sendJson(res, 400, { error: { message: err.message, type: 'invalid_request_error' } });
      else res.destroy();
    });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const route = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && (route === '/health' || route === '/healthz' || route === '/')) {
    sendJson(res, 200, statsPayload());
    return;
  }
  if (req.method === 'GET' && (route === '/v1/models' || route === '/models')) {
    sendJson(res, 200, {
      object: 'list',
      data: modelIds.map((id) => ({ id, object: 'model', owned_by: 'deepseek-balancer' })),
    });
    return;
  }
  if (req.method === 'POST' && (route === '/v1/chat/completions' || route === '/chat/completions')) {
    handleChat(req, res);
    return;
  }
  sendJson(res, 404, { error: { message: `unknown route ${req.method} ${route}`, type: 'invalid_request_error' } });
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}, model "${EXPOSED_MODEL}" -> ${upstreams.map((u) => `${u.provider}(${u.model})`).join(', ')}`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    log(`received ${sig}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  });
}
