#!/usr/bin/env node
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import zlib from 'node:zlib';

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
const COOLDOWN_WAIT_ENABLED = process.env.ECPA_PROXY_COOLDOWN_WAIT_ENABLED === '1' || process.env.ECPA_PROXY_COOLDOWN_WAIT_ENABLED === 'true';
const COOLDOWN_WAIT_MAX_MS = parseInt(process.env.ECPA_PROXY_COOLDOWN_WAIT_MAX_MS || '1800000', 10); // 30m default cap per request
const COOLDOWN_WAIT_MIN_SLEEP_MS = parseInt(process.env.ECPA_PROXY_COOLDOWN_WAIT_MIN_SLEEP_MS || '5000', 10);
const COOLDOWN_WAIT_MAX_SLEEP_MS = parseInt(process.env.ECPA_PROXY_COOLDOWN_WAIT_MAX_SLEEP_MS || '300000', 10); // 5m max single sleep
const COOLDOWN_WAIT_KEEPALIVE_MS = parseInt(process.env.ECPA_PROXY_COOLDOWN_WAIT_KEEPALIVE_MS || '15000', 10);
const COOLDOWN_WAIT_MAX_BODY_BYTES = parseInt(process.env.ECPA_PROXY_COOLDOWN_WAIT_MAX_BODY_BYTES || String(64 * 1024 * 1024), 10);
const COOLDOWN_WAIT_SSE_BOOTSTRAP_MAX_BYTES = parseInt(process.env.ECPA_PROXY_COOLDOWN_WAIT_SSE_BOOTSTRAP_MAX_BYTES || String(1024 * 1024), 10); // 1 MiB
const COOLDOWN_WAIT_UPSTREAM_STREAM_502_RETRIES = parseInt(process.env.ECPA_PROXY_UPSTREAM_STREAM_502_RETRIES || '2', 10);
const UPSTREAM_STREAM_502_RE = /upstream stream returned an error payload/i;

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

const INFERENCE_PATH_RE = /^\/(?:v1\/chat\/completions|v1\/responses|v1\/messages|backend-api\/codex\/responses|v1beta\/models\/[^/]+:(?:generateContent|streamGenerateContent)|v1beta\/interactions)(?:\?|$)/;
const PERMANENT_429_RE = /\b(?:invalid (?:api )?key|unauthori[sz]ed|forbidden|terms of service|tos_violation|account suspended|account disabled|insufficient[_ ]balance|payment required)\b/i;

function isInferenceRequest(method, url) {
  return String(method || '').toUpperCase() === 'POST' && INFERENCE_PATH_RE.test(String(url || ''));
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  const key = Object.keys(headers).find((k) => k.toLowerCase() === target);
  if (!key) return undefined;
  const val = headers[key];
  return Array.isArray(val) ? val[0] : val;
}

function parseRetryAfterHeaderSec(headers) {
  const raw = getHeaderCaseInsensitive(headers, 'retry-after-ms');
  if (raw !== undefined) {
    const ms = Number(raw);
    if (Number.isFinite(ms) && ms > 0) return ms / 1000;
  }
  const ra = getHeaderCaseInsensitive(headers, 'retry-after');
  if (ra === undefined) return null;
  const num = Number(ra);
  if (Number.isFinite(num) && num > 0) return num;
  const parsedMs = Date.parse(String(ra));
  if (Number.isFinite(parsedMs)) {
    const sec = (parsedMs - Date.now()) / 1000;
    if (sec > 0) return sec;
  }
  return null;
}

function parseDurationPartsSec(text) {
  let total = 0;
  let matched = false;
  let pos = 0;
  const s = String(text || '');
  const partRx = /^\s*(?:(?:,|and)\s*)?(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|ms|m|seconds?|secs?|s)(?![a-zA-Z])/i;
  while (pos < s.length) {
    const m = partRx.exec(s.slice(pos));
    if (!m) break;
    const val = Number(m[1]);
    if (!Number.isFinite(val)) break;
    const u = m[2].toLowerCase();
    matched = true;
    if (u.startsWith('ms')) total += val / 1000;
    else if (u.startsWith('h')) total += val * 3600;
    else if (u.startsWith('m')) total += val * 60;
    else total += val;
    pos += m[0].length;
  }
  return matched && total > 0 ? total : null;
}

/**
 * Compute exact cooldown wait duration (ms) from a 429 response emitted by CLIProxyAPI
 * when ALL eligible accounts/providers for the requested model are in cooldown.
 * Never returns null for ambiguous bodies — falls back to bounded backoff instead of hammering.
 */
function parseCooldownWaitMs(rawHeaders, bodyText, attempt, {
  minSleepMs = COOLDOWN_WAIT_MIN_SLEEP_MS,
  maxSleepMs = COOLDOWN_WAIT_MAX_SLEEP_MS,
} = {}) {
  const candidatesSec = [];

  // 1. Structured JSON hints (CPA model_cooldown reset_seconds / nested last_upstream_error)
  let parsed = null;
  try {
    parsed = JSON.parse(bodyText || '');
  } catch {}
  const errObj = parsed && typeof parsed === 'object' ? (parsed.error || parsed) : null;
  if (errObj && typeof errObj === 'object') {
    if (typeof errObj.reset_seconds === 'number' && errObj.reset_seconds > 0) {
      candidatesSec.push(errObj.reset_seconds);
    }
    if (typeof errObj.retry_after_seconds === 'number' && errObj.retry_after_seconds > 0) {
      candidatesSec.push(errObj.retry_after_seconds);
    }
  }

  // 2. HTTP Retry-After / Retry-After-Ms header
  const headerSec = parseRetryAfterHeaderSec(rawHeaders);
  if (headerSec !== null) {
    candidatesSec.push(headerSec);
  }

  // 3. Explicit upstream reset timestamps / durations inside body text
  const searchTexts = [String(bodyText || '')];
  if (errObj && typeof errObj.last_upstream_error === 'string') {
    searchTexts.push(errObj.last_upstream_error);
  }
  for (const txt of searchTexts) {
    const isoRx = /earliest available at\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/gi;
    for (const m of txt.matchAll(isoRx)) {
      const targetMs = Date.parse(m[1]);
      if (Number.isFinite(targetMs)) {
        const sec = (targetMs - Date.now()) / 1000;
        if (sec > 0) candidatesSec.push(sec);
      }
    }
    const retryInRx = /(?:please\s+retry\s+in|try\s+again\s+in|retry\s+in|resets\s+in)\s+([^;\n)\]]{1,64})/gi;
    for (const m of txt.matchAll(retryInRx)) {
      const sec = parseDurationPartsSec(m[1]);
      if (sec !== null) candidatesSec.push(sec);
    }
    const delayRx = /"(?:retryDelay|retry_delay|quotaResetDelay|quota_reset_delay)"\s*:\s*"([^"]+)"/gi;
    for (const m of txt.matchAll(delayRx)) {
      const sec = parseDurationPartsSec(m[1]);
      if (sec !== null) candidatesSec.push(sec);
    }
  }

  // Prefer the strongest real hint: if we have a hint > 2s, use the SMALLEST hint > 2s
  // (wait for the earliest recovering provider, never sleep longer than needed when
  // one provider gave 45s and another gave 17h). If all hints are <= 2s (CPA's default
  // fallback Retry-After: 1 for unparseable upstream messages), fall back to exponential backoff.
  const meaningful = candidatesSec.filter((s) => Number.isFinite(s) && s > 2);
  let waitMs;
  if (meaningful.length > 0) {
    waitMs = Math.ceil(Math.min(...meaningful) * 1000) + 1000; // +1s safety margin past reset boundary
  } else {
    waitMs = minSleepMs * (2 ** Math.min(Math.max(0, attempt - 1), 6));
  }
  return Math.max(minSleepMs, Math.min(waitMs, maxSleepMs));
}

function isWaitablePool429(statusCode, rawHeaders, bodyText) {
  if (statusCode !== 429) return false;
  const shouldRetry = String(getHeaderCaseInsensitive(rawHeaders, 'x-should-retry') || '').toLowerCase();
  if (shouldRetry === 'false') return false;
  if (PERMANENT_429_RE.test(String(bodyText || ''))) return false;
  return true;
}

function isRetryableUpstreamStream502(statusCode, bodyText) {
  if (statusCode !== 502) return false;
  return UPSTREAM_STREAM_502_RE.test(String(bodyText || ''));
}

const SSE_BOOTSTRAP_EVENT_TYPES = new Set([
  'response.created',
  'response.in_progress',
  'response.queued',
  'ping',
  'keepalive',
]);
const WAITABLE_SSE_ERR_CODES = new Set([
  'rate_limit_exceeded',
  'rate_limit_error',
  'model_cooldown',
  'insufficient_quota',
]);
const ALL_COOLING_RE = /\b(?:are cooling down|earliest available at)\b/i;
const WAITABLE_SSE_TEXT_RE = /\b(?:are cooling down|earliest available at|rate[ -]?limit(?:ed| exceeded)?|too many requests)\b/i;

/**
 * Classify a single completed SSE event block received during the 2xx pre-output bootstrap phase.
 * Returns:
 *   - { action: 'buffer' } for keepalive comments / pre-token lifecycle events
 *   - { action: 'retry', code, text, rawText, isAllCooling } for waitable rate-limit / cooling-down errors
 *   - { action: 'flush' } for real output, terminal non-waitable events, or unrecognized payloads
 */
function classifyBootstrapSseEvent(rawLines) {
  let eventName = '';
  const dataLines = [];
  for (const rawLine of rawLines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value.trim().toLowerCase();
    else if (field === 'data') dataLines.push(value);
  }
  if (!eventName && dataLines.length === 0) return { action: 'buffer' };
  if (eventName === 'ping' || eventName === 'keepalive') return { action: 'buffer' };
  const dataStr = dataLines.join('\n').trim();
  if (!dataStr) {
    if (SSE_BOOTSTRAP_EVENT_TYPES.has(eventName)) return { action: 'buffer' };
    return { action: 'flush' };
  }
  if (dataStr === '[DONE]') return { action: 'flush' };
  let parsed;
  try {
    parsed = JSON.parse(dataStr);
  } catch {
    return { action: 'flush' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { action: 'flush' };
  }
  const evtType = String(parsed.type || eventName || '').toLowerCase();
  const hasOutputFields = Boolean(
    parsed.delta !== undefined
    || parsed.output !== undefined
    || parsed.choices !== undefined
    || parsed.candidates !== undefined
  );
  const isErrorEvent = (
    eventName === 'error'
    || evtType === 'error'
    || eventName === 'response.failed'
    || evtType === 'response.failed'
    || (!hasOutputFields && parsed.error && typeof parsed.error === 'object')
  );
  if (isErrorEvent) {
    const errObj = (parsed.error && typeof parsed.error === 'object')
      ? parsed.error
      : ((parsed.response?.error && typeof parsed.response.error === 'object') ? parsed.response.error : null);
    const errCode = String(errObj?.code || parsed.code || '').toLowerCase();
    const errType = String(errObj?.type || parsed.type || '').toLowerCase();
    const errMsg = String(errObj?.message || parsed.message || '').trim();
    const combinedText = [errCode, errType, errMsg, dataStr].filter(Boolean).join('\n');
    if (PERMANENT_429_RE.test(combinedText)) return { action: 'flush' };
    if (
      WAITABLE_SSE_ERR_CODES.has(errCode)
      || WAITABLE_SSE_ERR_CODES.has(errType)
      || WAITABLE_SSE_TEXT_RE.test(combinedText)
    ) {
      return {
        action: 'retry',
        code: errCode || errType || 'rate_limit_exceeded',
        text: errMsg || dataStr,
        rawText: dataStr,
        isAllCooling: ALL_COOLING_RE.test(combinedText),
      };
    }
    return { action: 'flush' };
  }
  if (SSE_BOOTSTRAP_EVENT_TYPES.has(evtType)) {
    return { action: 'buffer' };
  }
  return { action: 'flush' };
}

function buildSseErrorPayload(reqUrl, statusCode, bodyText) {
  let msg = '';
  try {
    const parsed = JSON.parse(bodyText || '');
    msg = parsed?.error?.message || parsed?.message || '';
  } catch {}
  if (!msg) msg = String(bodyText || `HTTP ${statusCode}`).trim();
  const url = String(reqUrl || '');
  if (url.startsWith('/backend-api/codex/responses') || url.startsWith('/v1/responses')) {
    return `event: response.failed\ndata: ${JSON.stringify({
      type: 'response.failed',
      response: {
        status: 'failed',
        error: { code: statusCode === 429 ? 'rate_limit_exceeded' : 'upstream_error', message: msg },
      },
    })}\n\n`;
  }
  return `data: ${JSON.stringify({
    error: {
      message: msg,
      type: statusCode === 429 ? 'rate_limit_error' : 'upstream_error',
      code: statusCode === 429 ? 'model_cooldown' : `http_${statusCode}`,
    },
  })}\n\n`;
}

function detectClientWantsStream(req, reqBodyBuf) {
  const url = String(req.url || '');
  if (url.includes(':streamGenerateContent')) return true;
  const accept = String(req.headers?.accept || '').toLowerCase();
  if (accept.includes('text/event-stream')) return true;
  if (!reqBodyBuf || reqBodyBuf.length === 0) return false;
  try {
    const enc = String(req.headers?.['content-encoding'] || '').toLowerCase();
    let jsonStr = '';
    if (enc === 'zstd' && typeof zlib.zstdDecompressSync === 'function') {
      jsonStr = zlib.zstdDecompressSync(reqBodyBuf).toString('utf8');
    } else if (enc === 'gzip') {
      jsonStr = zlib.gunzipSync(reqBodyBuf).toString('utf8');
    } else if (enc === 'br') {
      jsonStr = zlib.brotliDecompressSync(reqBodyBuf).toString('utf8');
    } else if (!enc || enc === 'identity') {
      jsonStr = reqBodyBuf.toString('utf8');
    } else {
      return false;
    }
    const obj = JSON.parse(jsonStr);
    return obj && obj.stream === true;
  } catch {
    return false;
  }
}

function sleepAbortable(ms, isCancelled, onCancelRegister) {
  return new Promise((resolve) => {
    if (isCancelled()) {
      resolve(false);
      return;
    }
    let done = false;
    let timer = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      onCancelRegister(null);
      resolve(ok);
    };
    timer = setTimeout(() => finish(true), ms);
    onCancelRegister(() => finish(false));
  });
}

export { parseDurationPartsSec, parseCooldownWaitMs, isWaitablePool429, isRetryableUpstreamStream502, classifyBootstrapSseEvent };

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
  cooldownWaitEnabled = COOLDOWN_WAIT_ENABLED,
  cooldownWaitMaxMs = COOLDOWN_WAIT_MAX_MS,
  cooldownWaitMinSleepMs = COOLDOWN_WAIT_MIN_SLEEP_MS,
  cooldownWaitMaxSleepMs = COOLDOWN_WAIT_MAX_SLEEP_MS,
  cooldownWaitKeepaliveMs = COOLDOWN_WAIT_KEEPALIVE_MS,
  cooldownWaitMaxBodyBytes = COOLDOWN_WAIT_MAX_BODY_BYTES,
  cooldownWaitSseBootstrapMaxBytes = COOLDOWN_WAIT_SSE_BOOTSTRAP_MAX_BYTES,
  cooldownWaitUpstreamStream502Retries = COOLDOWN_WAIT_UPSTREAM_STREAM_502_RETRIES,
} = {}) {
  const coreAgent = new http.Agent({ keepAlive: true, maxSockets: 256, keepAliveMsecs: 15000 });
  const webAgent = new http.Agent({ keepAlive: true, maxSockets: 128, keepAliveMsecs: 15000 });

  let mode = 'NORMAL'; // 'NORMAL' | 'HOLDING'
  let holdTimer = null;
  let activeCoreRequests = 0;
  let waitingCoreRequests = 0;
  let activeWebMutatingRequests = 0;
  let activeWebReadRequests = 0;
  let activeUpgrades = 0;
  let totalActiveConnections = 0;
  let nextReqId = 1;
  const activeCoreMap = new Map();
  const queuedActions = [];
  const idleWaiters = [];

  function getBusyCoreRequests() {
    return Math.max(0, activeCoreRequests - waitingCoreRequests);
  }

  function notifyIdleWaiters() {
    if (getBusyCoreRequests() === 0 && activeWebMutatingRequests === 0) {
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
    let isWaitingCooldown = false;
    let cancelWait = null;
    let keepaliveTimer = null;
    let bootstrapKeepaliveTimer = null;
    let sseKeepaliveStarted = false;
    let cooldownAttempts = 0;
    let upstreamStream502Attempts = 0;
    let singleAcctInStreamAttempts = 0;
    let allCoolingInStreamAttempts = 0;
    const canWaitForCooldown = trackKind === 'core' && cooldownWaitEnabled && cooldownWaitMaxMs > 0 && isInferenceRequest(req.method, req.url);

    const stopBootstrapKeepalive = () => {
      if (bootstrapKeepaliveTimer) {
        clearTimeout(bootstrapKeepaliveTimer);
        bootstrapKeepaliveTimer = null;
      }
    };

    const stopKeepalive = () => {
      stopBootstrapKeepalive();
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
    };

    const setWaitingCooldown = (flag) => {
      if (isWaitingCooldown === flag) return;
      isWaitingCooldown = flag;
      const entry = activeCoreMap.get(reqId);
      if (entry) entry.waitingCooldown = flag;
      if (flag) {
        waitingCoreRequests++;
        notifyIdleWaiters();
      } else {
        waitingCoreRequests = Math.max(0, waitingCoreRequests - 1);
      }
    };

    const startSseKeepalive = () => {
      stopBootstrapKeepalive();
      if (sseKeepaliveStarted || res.headersSent || res.destroyed || reqAborted) return;
      sseKeepaliveStarted = true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': waiting-for-quota\n\n');
      if (cooldownWaitKeepaliveMs > 0) {
        keepaliveTimer = setInterval(() => {
          if (res.destroyed || res.writableEnded || reqAborted) {
            stopKeepalive();
            return;
          }
          try {
            res.write(': waiting-for-quota\n\n');
          } catch {
            stopKeepalive();
          }
        }, cooldownWaitKeepaliveMs);
        keepaliveTimer.unref?.();
      }
    };

    const doneTracking = () => {
      if (settled) return;
      settled = true;
      stopKeepalive();
      if (cancelWait) {
        const fn = cancelWait;
        cancelWait = null;
        fn();
      }
      setWaitingCooldown(false);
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
      if (!res.writableFinished) {
        reqAborted = true;
        if (activeUpstreamReq && !activeUpstreamReq.destroyed) {
          activeUpstreamReq.destroy();
        }
      }
      doneTracking();
    });

    // Buffer incoming request body while queued/connecting and for waitable inference retries
    const bufferedChunks = [];
    let bufferedBytes = 0;
    let bodyOverflow = false;
    let attemptCount = 0;
    let reqEnded = false;
    let reqAborted = false;
    let upstreamWritable = false;

    req.on('data', (chunk) => {
      if (!upstreamWritable) {
        bufferedChunks.push(chunk);
        bufferedBytes += chunk.length;
        if (bufferedBytes > cooldownWaitMaxBodyBytes) bodyOverflow = true;
      } else {
        if (canWaitForCooldown && !bodyOverflow) {
          if (bufferedBytes + chunk.length <= cooldownWaitMaxBodyBytes) {
            bufferedChunks.push(chunk);
            bufferedBytes += chunk.length;
          } else {
            bufferedChunks.length = 0;
            bufferedBytes = 0;
            bodyOverflow = true;
          }
        }
        if (activeUpstreamReq && !activeUpstreamReq.destroyed) {
          activeUpstreamReq.write(chunk);
        }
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
      stopKeepalive();
      if (cancelWait) {
        const fn = cancelWait;
        cancelWait = null;
        fn();
      }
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
      if (canWaitForCooldown) {
        delete headers['accept-encoding'];
      }
      if (attemptCount > 0) {
        delete headers['expect'];
      }
      attemptCount++;
      let attemptRetried = false;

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

          // If this is a pooled inference POST returning 429 (all accounts/providers cooling down),
          // wait until the earliest reset window instead of failing the turn immediately.
          // NOTE: CLIProxyAPI already exhausted all eligible providers/keys for this request
          // before emitting 429, so retrying after the cooldown window hits whichever provider
          // recovers first (and never pins to a single account).
          if (
            canWaitForCooldown
            && outStatus === 502
            && cooldownWaitUpstreamStream502Retries > 0
            && !reqAborted
            && !res.destroyed
          ) {
            const chunks = [];
            proxyRes.on('data', (c) => chunks.push(c));
            proxyRes.on('error', () => {
              if (!reqAborted && !res.destroyed && !res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Upstream 502 body read failed' }));
              }
              doneTracking();
            });
            proxyRes.on('end', async () => {
              if (reqAborted || res.destroyed || settled) {
                doneTracking();
                return;
              }
              const bodyBuf = Buffer.concat(chunks);
              const bodyText = bodyBuf.toString('utf8');
              const elapsedMs = Date.now() - startTime;
              const remainingBudgetMs = cooldownWaitMaxMs - elapsedMs;
              const wantStream = sseKeepaliveStarted || (!bodyOverflow && detectClientWantsStream(req, Buffer.concat(bufferedChunks)));

              if (activeUpstreamReq === proxyReq) activeUpstreamReq = null;
              const retryable = (
                reqEnded
                && !bodyOverflow
                && upstreamStream502Attempts < cooldownWaitUpstreamStream502Retries
                && isRetryableUpstreamStream502(outStatus, bodyText)
              );
              if (retryable && remainingBudgetMs >= Math.min(cooldownWaitMinSleepMs, cooldownWaitMaxMs)) {
                upstreamStream502Attempts++;
                const computedSleepMs = Math.max(
                  cooldownWaitMinSleepMs,
                  Math.min(
                    cooldownWaitMinSleepMs * (2 ** Math.min(Math.max(0, upstreamStream502Attempts - 1), 4)),
                    cooldownWaitMaxSleepMs,
                  ),
                );
                const sleepMs = Math.min(computedSleepMs, remainingBudgetMs);
                if (sleepMs > 0) {
                  if (wantStream) startSseKeepalive();
                  setWaitingCooldown(true);
                  const entry = activeCoreMap.get(reqId);
                  if (entry) {
                    entry.cooldownAttempts = cooldownAttempts + upstreamStream502Attempts;
                    entry.nextRetryAt = Date.now() + sleepMs;
                  }
                  console.log(
                    `[ecpa-proxy] upstream-stream 502 on ${req.url} ` +
                    `(attempt=${upstreamStream502Attempts}/${cooldownWaitUpstreamStream502Retries}, ` +
                    `wait=${Math.round(sleepMs / 1000)}s, elapsed=${Math.round(elapsedMs / 1000)}s/${Math.round(cooldownWaitMaxMs / 1000)}s, stream=${wantStream})`,
                  );
                  const ok = await sleepAbortable(sleepMs, () => reqAborted || res.destroyed || settled, (fn) => { cancelWait = fn; });
                  setWaitingCooldown(false);
                  if (!ok || reqAborted || res.destroyed || settled) {
                    doneTracking();
                    return;
                  }
                  attemptForward();
                  return;
                }
              }

              stopKeepalive();
              if (sseKeepaliveStarted) {
                try {
                  res.end(buildSseErrorPayload(req.url, outStatus, bodyText));
                } catch {}
                doneTracking();
                return;
              }
              const outHeaders = { ...proxyRes.headers };
              delete outHeaders['content-length'];
              delete outHeaders['transfer-encoding'];
              res.writeHead(outStatus, outHeaders);
              res.end(bodyBuf);
              doneTracking();
            });
            return;
          }

          if (canWaitForCooldown && outStatus === 429 && !reqAborted && !res.destroyed) {
            const chunks = [];
            proxyRes.on('data', (c) => chunks.push(c));
            proxyRes.on('error', () => {
              if (!reqAborted && !res.destroyed && !res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Upstream 429 body read failed' }));
              }
              doneTracking();
            });
            proxyRes.on('end', async () => {
              if (reqAborted || res.destroyed || settled) {
                doneTracking();
                return;
              }
              const bodyBuf = Buffer.concat(chunks);
              const bodyText = bodyBuf.toString('utf8');
              const elapsedMs = Date.now() - startTime;
              const remainingBudgetMs = cooldownWaitMaxMs - elapsedMs;
              const wantStream = sseKeepaliveStarted || (!bodyOverflow && detectClientWantsStream(req, Buffer.concat(bufferedChunks)));

              if (activeUpstreamReq === proxyReq) activeUpstreamReq = null;
              const waitable = reqEnded && !bodyOverflow && isWaitablePool429(outStatus, proxyRes.headers, bodyText);
              let budgetExhausted = false;
              if (waitable) {
                if (remainingBudgetMs >= Math.min(cooldownWaitMinSleepMs, cooldownWaitMaxMs)) {
                  cooldownAttempts++;
                  const computedSleepMs = parseCooldownWaitMs(
                    proxyRes.headers,
                    bodyText,
                    cooldownAttempts,
                    { minSleepMs: cooldownWaitMinSleepMs, maxSleepMs: cooldownWaitMaxSleepMs },
                  );
                  const sleepMs = Math.min(computedSleepMs, remainingBudgetMs);
                  if (sleepMs > 0) {
                    if (wantStream) {
                      startSseKeepalive();
                    }
                    setWaitingCooldown(true);
                    const entry = activeCoreMap.get(reqId);
                    if (entry) {
                      entry.cooldownAttempts = cooldownAttempts;
                      entry.nextRetryAt = Date.now() + sleepMs;
                    }
                    console.log(
                      `[ecpa-proxy] pool 429 on ${req.url} (attempt=${cooldownAttempts}, wait=${Math.round(sleepMs / 1000)}s, ` +
                      `elapsed=${Math.round(elapsedMs / 1000)}s/${Math.round(cooldownWaitMaxMs / 1000)}s, stream=${wantStream})`,
                    );
                    const ok = await sleepAbortable(sleepMs, () => reqAborted || res.destroyed || settled, (fn) => { cancelWait = fn; });
                    setWaitingCooldown(false);
                    if (!ok || reqAborted || res.destroyed || settled) {
                      doneTracking();
                      return;
                    }
                    attemptForward();
                    return;
                  }
                }
                budgetExhausted = cooldownAttempts > 0;
              }

              // Budget exhausted or non-waitable 429: return error to client cleanly.
              stopKeepalive();
              let finalBodyText = bodyText;
              let finalBodyBuf = bodyBuf;
              if (budgetExhausted) {
                const suffix = `Cooldown wait budget exhausted after ${Math.round(elapsedMs / 1000)}s`;
                try {
                  const parsedErr = JSON.parse(bodyText || '{}');
                  if (parsedErr && typeof parsedErr === 'object' && parsedErr.error && typeof parsedErr.error === 'object') {
                    const prevMsg = String(parsedErr.error.message || '').trim();
                    parsedErr.error.message = prevMsg ? `${suffix}: ${prevMsg}` : suffix;
                    finalBodyText = JSON.stringify(parsedErr);
                    finalBodyBuf = Buffer.from(finalBodyText, 'utf8');
                  } else {
                    finalBodyText = `${suffix}: ${bodyText}`;
                    finalBodyBuf = Buffer.from(finalBodyText, 'utf8');
                  }
                } catch {
                  finalBodyText = `${suffix}: ${bodyText}`;
                  finalBodyBuf = Buffer.from(finalBodyText, 'utf8');
                }
              }
              if (sseKeepaliveStarted) {
                try {
                  res.end(buildSseErrorPayload(req.url, outStatus, finalBodyText));
                } catch {}
                doneTracking();
                return;
              }
              const outHeaders = {
                ...capRetryAfterHeaders(outStatus, proxyRes.headers, maxRetryAfterSec),
              };
              if (budgetExhausted) {
                outHeaders['x-should-retry'] = 'false';
              }
              delete outHeaders['content-length'];
              delete outHeaders['transfer-encoding'];
              res.writeHead(outStatus, outHeaders);
              res.end(finalBodyBuf);
              doneTracking();
            });
            return;
          }

          const outContentType = String(getHeaderCaseInsensitive(proxyRes.headers, 'content-type') || '').toLowerCase();
          const outContentEnc = String(getHeaderCaseInsensitive(proxyRes.headers, 'content-encoding') || '').toLowerCase().trim();
          const isUncompressedSse2xx = (
            outStatus >= 200
            && outStatus < 300
            && outContentType.includes('text/event-stream')
            && (!outContentEnc || outContentEnc === 'identity')
          );

          // 2xx SSE bootstrap gate: hold keepalive/pre-token lifecycle frames (up to 1 MiB) so
          // in-stream rate_limit_exceeded / cooling-down errors (e.g. from aistudio2api after
          // response.in_progress) re-enter the proxy cooldown wait / failover loop cleanly.
          if (
            canWaitForCooldown
            && isUncompressedSse2xx
            && reqEnded
            && !bodyOverflow
            && cooldownWaitSseBootstrapMaxBytes > 0
            && !reqAborted
            && !res.destroyed
          ) {
            const heldChunks = [];
            let heldBytes = 0;
            let sseGateFlushed = false;
            let lineCarry = Buffer.alloc(0);
            let eventLines = [];
            const outHeaders = trackKind === 'core'
              ? capRetryAfterHeaders(outStatus, proxyRes.headers, maxRetryAfterSec)
              : proxyRes.headers;

            if (!sseKeepaliveStarted && cooldownWaitKeepaliveMs > 0) {
              bootstrapKeepaliveTimer = setTimeout(() => {
                bootstrapKeepaliveTimer = null;
                if (!sseGateFlushed && !attemptRetried && !settled && !reqAborted && !res.destroyed) {
                  startSseKeepalive();
                }
              }, cooldownWaitKeepaliveMs);
              bootstrapKeepaliveTimer.unref?.();
            }

            const flushSseGate = () => {
              if (sseGateFlushed || attemptRetried || settled || reqAborted || res.destroyed) return;
              sseGateFlushed = true;
              stopKeepalive();
              if (!sseKeepaliveStarted) {
                res.writeHead(outStatus, outHeaders);
              }
              for (const c of heldChunks) {
                res.write(c);
              }
              heldChunks.length = 0;
              heldBytes = 0;
            };

            const handleWaitableSseError = async (errInfo) => {
              attemptRetried = true;
              stopBootstrapKeepalive();
              proxyRes.removeAllListeners('data');
              proxyRes.removeAllListeners('end');
              proxyRes.on('error', () => {});
              if (activeUpstreamReq === proxyReq) activeUpstreamReq = null;
              try { proxyRes.destroy(); } catch {}
              try { proxyReq.destroy(); } catch {}
              heldChunks.length = 0;
              heldBytes = 0;

              if (reqAborted || res.destroyed || settled) {
                doneTracking();
                return;
              }
              const elapsedMs = Date.now() - startTime;
              const remainingBudgetMs = cooldownWaitMaxMs - elapsedMs;
              let budgetExhausted = false;
              if (remainingBudgetMs >= Math.min(cooldownWaitMinSleepMs, cooldownWaitMaxMs)) {
                cooldownAttempts++;
                let computedSleepMs;
                if (!errInfo.isAllCooling) {
                  // Single-account error inside HTTP 200 SSE: another account/provider may be
                  // free right now, so retry quickly with bounded backoff instead of honoring
                  // a 16h single-account reset window.
                  singleAcctInStreamAttempts++;
                  computedSleepMs = Math.min(
                    cooldownWaitMinSleepMs * (2 ** Math.min(singleAcctInStreamAttempts - 1, 4)),
                    cooldownWaitMaxSleepMs,
                  );
                } else {
                  allCoolingInStreamAttempts++;
                  if (allCoolingInStreamAttempts === 1) {
                    // First in-stream 200 all-cooling error may have short-circuited CPA failover
                    // before fallback providers were tried; probe once after minSleepMs first.
                    computedSleepMs = cooldownWaitMinSleepMs;
                  } else {
                    computedSleepMs = parseCooldownWaitMs(
                      proxyRes.headers,
                      errInfo.rawText || errInfo.text,
                      cooldownAttempts,
                      { minSleepMs: cooldownWaitMinSleepMs, maxSleepMs: cooldownWaitMaxSleepMs },
                    );
                  }
                }
                const sleepMs = Math.max(cooldownWaitMinSleepMs, Math.min(computedSleepMs, remainingBudgetMs));
                if (sleepMs > 0) {
                  startSseKeepalive();
                  setWaitingCooldown(true);
                  const entry = activeCoreMap.get(reqId);
                  if (entry) {
                    entry.cooldownAttempts = cooldownAttempts;
                    entry.nextRetryAt = Date.now() + sleepMs;
                  }
                  console.log(
                    `[ecpa-proxy] pool 200-SSE ${errInfo.isAllCooling ? 'cooling' : 'single-acct'} error on ${req.url} ` +
                    `(attempt=${cooldownAttempts}, wait=${Math.round(sleepMs / 1000)}s, ` +
                    `elapsed=${Math.round(elapsedMs / 1000)}s/${Math.round(cooldownWaitMaxMs / 1000)}s, code=${errInfo.code})`,
                  );
                  const ok = await sleepAbortable(sleepMs, () => reqAborted || res.destroyed || settled, (fn) => { cancelWait = fn; });
                  setWaitingCooldown(false);
                  if (!ok || reqAborted || res.destroyed || settled) {
                    doneTracking();
                    return;
                  }
                  attemptForward();
                  return;
                }
              }
              budgetExhausted = cooldownAttempts > 0;
              stopKeepalive();
              const finalText = budgetExhausted
                ? `Cooldown wait budget exhausted after ${Math.round(elapsedMs / 1000)}s: ${errInfo.text}`
                : errInfo.text;
              if (!sseKeepaliveStarted && !res.headersSent) {
                res.writeHead(200, {
                  'Content-Type': 'text/event-stream; charset=utf-8',
                  'Cache-Control': 'no-cache, no-transform',
                  'Connection': 'keep-alive',
                  'X-Accel-Buffering': 'no',
                });
              }
              try {
                res.end(buildSseErrorPayload(req.url, 429, finalText));
              } catch {}
              doneTracking();
            };

            const processBootstrapLines = (chunk) => {
              const combined = lineCarry.length > 0 ? Buffer.concat([lineCarry, chunk]) : chunk;
              let start = 0;
              while (true) {
                const nl = combined.indexOf(0x0a, start);
                if (nl === -1) break;
                const lineStr = combined.slice(start, nl).toString('utf8');
                start = nl + 1;
                const trimmed = lineStr.endsWith('\r') ? lineStr.slice(0, -1) : lineStr;
                if (trimmed === '') {
                  if (eventLines.length > 0) {
                    const cls = classifyBootstrapSseEvent(eventLines);
                    eventLines = [];
                    if (cls.action === 'retry') {
                      handleWaitableSseError(cls);
                      return true;
                    }
                    if (cls.action === 'flush') {
                      flushSseGate();
                      return true;
                    }
                  }
                } else {
                  eventLines.push(trimmed);
                }
              }
              lineCarry = combined.slice(start);
              return false;
            };

            proxyRes.on('data', (chunk) => {
              if (attemptRetried || settled || reqAborted || res.destroyed) return;
              if (sseGateFlushed) {
                if (!res.write(chunk)) {
                  proxyRes.pause();
                  res.once('drain', () => {
                    if (!proxyRes.destroyed) proxyRes.resume();
                  });
                }
                return;
              }
              heldChunks.push(chunk);
              heldBytes += chunk.length;
              if (processBootstrapLines(chunk)) return;
              if (heldBytes > cooldownWaitSseBootstrapMaxBytes) {
                flushSseGate();
              }
            });
            proxyRes.on('end', () => {
              if (attemptRetried || settled) return;
              if (!sseGateFlushed) {
                if (lineCarry.length > 0) {
                  const tail = lineCarry.toString('utf8');
                  const trimmed = tail.endsWith('\r') ? tail.slice(0, -1) : tail;
                  if (trimmed !== '') eventLines.push(trimmed);
                  lineCarry = Buffer.alloc(0);
                }
                if (eventLines.length > 0) {
                  const cls = classifyBootstrapSseEvent(eventLines);
                  eventLines = [];
                  if (cls.action === 'retry') {
                    handleWaitableSseError(cls);
                    return;
                  }
                }
                flushSseGate();
              }
              if (!res.destroyed && !res.writableEnded) {
                try { res.end(); } catch {}
              }
              doneTracking();
            });
            proxyRes.on('error', () => {
              if (attemptRetried || settled) return;
              if (!sseGateFlushed) {
                flushSseGate();
              }
              if (!res.destroyed && !res.writableEnded) {
                try { res.end(buildSseErrorPayload(req.url, 502, 'Upstream stream interrupted')); } catch {}
              }
              doneTracking();
            });
            return;
          }

          // Non-429 response (or non-waitable request)
          if (sseKeepaliveStarted) {
            stopKeepalive();
            if (outStatus >= 200 && outStatus < 300) {
              // Keepalive already sent 200 text/event-stream headers; pipe SSE body directly.
              proxyRes.on('error', () => {
                if (!res.destroyed && !res.writableEnded) {
                  try { res.end(buildSseErrorPayload(req.url, 502, 'Upstream stream interrupted')); } catch {}
                }
                doneTracking();
              });
              proxyRes.pipe(res);
            } else {
              const chunks = [];
              proxyRes.on('data', (c) => chunks.push(c));
              proxyRes.on('end', () => {
                const bodyText = Buffer.concat(chunks).toString('utf8');
                try {
                  res.end(buildSseErrorPayload(req.url, outStatus, bodyText));
                } catch {}
                doneTracking();
              });
              proxyRes.on('error', () => doneTracking());
            }
            return;
          }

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
        if (attemptRetried) return;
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
        stopKeepalive();
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'EasyCLIProxyAPI upstream unavailable', details: err.message }));
        } else if (sseKeepaliveStarted && !res.destroyed) {
          try {
            res.end(buildSseErrorPayload(req.url, 502, err.message));
          } catch {}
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
  // Disable Node's default 300s requestTimeout so pool cooldown waits (up to cooldownWaitMaxMs) stay alive
  coreServer.requestTimeout = 0;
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
        waitingCoreRequests,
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
      if (getBusyCoreRequests() > 0 || activeWebMutatingRequests > 0) {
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

      const busyCoreRequests = getBusyCoreRequests();
      if (busyCoreRequests > 0 || activeWebMutatingRequests > 0) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          held: false,
          activeCoreRequests: busyCoreRequests,
          waitingCoreRequests,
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
    getState: () => ({ mode, activeCoreRequests, waitingCoreRequests, activeWebMutatingRequests, activeWebReadRequests, activeUpgrades, queuedRequests: queuedActions.length }),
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
