// Preload hook for gemini-gateway (--import) that prepends deterministic
// sequential message numbers ([Message #1], [Message #2], ...) to user and
// tool turns on /v1/chat/completions and /v1/responses requests.
//
// Assistant turns are intentionally left unprefixed (while still advancing the
// positional sequence counter) so ContinuationCache's post-turn commitSeed
// hash (which hashes raw assistant output) matches the next turn's prefix
// byte-for-byte, preserving GATEWAY_PREFIX_CACHE=1 hits across all turns.

import { createRequire } from "node:module";
import { Readable } from "node:stream";

export const NUMBERING_MAX_HOOK_BYTES = 16 * 1024 * 1024;
const TARGET_PATHS = new Set(["/v1/chat/completions", "/v1/responses"]);
const REPLAY_STREAM_EVENTS = new Set(["data", "end", "readable", "pause", "resume"]);
const EXISTING_TAG_RE = /^\[Message #\d+\](?:\r?\n|$)/;

export function formatMessageTag(index) {
  return `[Message #${index}]`;
}

export function prependNumberTag(text, index) {
  if (typeof text !== "string") return text;
  if (EXISTING_TAG_RE.test(text)) return text;
  const tag = formatMessageTag(index);
  return text.length > 0 ? `${tag}\n${text}` : tag;
}

function numberContentParts(parts, index) {
  if (!Array.isArray(parts)) return false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || typeof part !== "object") continue;
    const t = typeof part.type === "string" ? part.type.trim().toLowerCase() : "";
    if ((t === "text" || t === "input_text" || t === "output_text") && typeof part.text === "string") {
      const updated = prependNumberTag(part.text, index);
      if (updated === part.text) return false;
      part.text = updated;
      return true;
    }
  }
  return false;
}

function numberChatMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  let seq = 0;
  let changed = false;
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const role = typeof msg.role === "string" ? msg.role.trim().toLowerCase() : "";
    if (!role || role === "system" || role === "developer") continue;
    seq += 1;
    if (role === "assistant") continue;

    if (typeof msg.content === "string") {
      const updated = prependNumberTag(msg.content, seq);
      if (updated !== msg.content) {
        msg.content = updated;
        changed = true;
      }
    } else if (Array.isArray(msg.content)) {
      if (numberContentParts(msg.content, seq)) {
        changed = true;
      }
    }
  }
  return changed;
}

function numberResponsesInput(input) {
  if (typeof input === "string") {
    const updated = prependNumberTag(input, 1);
    return updated === input ? null : updated;
  }
  if (!Array.isArray(input) || input.length === 0) return null;
  let seq = 0;
  let changed = false;
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const itemType = typeof item.type === "string" ? item.type.trim().toLowerCase() : "";
    if (itemType === "reasoning") continue;

    if (itemType === "function_call" || itemType === "custom_tool_call") {
      seq += 1;
      continue;
    }

    if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
      seq += 1;
      if (typeof item.output === "string") {
        const updated = prependNumberTag(item.output, seq);
        if (updated !== item.output) {
          item.output = updated;
          changed = true;
        }
      } else if (Array.isArray(item.output)) {
        if (numberContentParts(item.output, seq)) {
          changed = true;
        }
      }
      continue;
    }

    if (itemType === "input_text") {
      seq += 1;
      if (typeof item.text === "string") {
        const updated = prependNumberTag(item.text, seq);
        if (updated !== item.text) {
          item.text = updated;
          changed = true;
        }
      }
      continue;
    }

    if (itemType === "" || itemType === "message") {
      const role = typeof item.role === "string" ? item.role.trim().toLowerCase() : "";
      if (!role || role === "system" || role === "developer") continue;
      seq += 1;
      if (role === "assistant") continue;
      if (typeof item.content === "string") {
        const updated = prependNumberTag(item.content, seq);
        if (updated !== item.content) {
          item.content = updated;
          changed = true;
        }
      } else if (Array.isArray(item.content)) {
        if (numberContentParts(item.content, seq)) {
          changed = true;
        }
      }
    }
  }
  return changed ? input : null;
}

export function applyMessageNumbering(buf, routePath = "/v1/chat/completions") {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > NUMBERING_MAX_HOOK_BYTES) {
    return buf;
  }
  let body;
  try {
    body = JSON.parse(buf.toString("utf8"));
  } catch {
    return buf;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return buf;
  }

  let changed = false;
  if (routePath === "/v1/responses" || (body.input !== undefined && body.messages === undefined)) {
    const updatedInput = numberResponsesInput(body.input);
    if (updatedInput !== null) {
      body.input = updatedInput;
      changed = true;
    }
  } else {
    changed = numberChatMessages(body.messages);
  }

  if (!changed) {
    return buf;
  }
  try {
    return Buffer.from(JSON.stringify(body), "utf8");
  } catch {
    return buf;
  }
}

export function createReplayRequest(req, outBuf) {
  const replay = Readable.from([outBuf]);
  const headers = { ...req.headers };
  if (headers["content-length"] !== undefined) {
    headers["content-length"] = String(outBuf.length);
  }
  return new Proxy(req, {
    get(target, prop, receiver) {
      if (prop === "headers") return headers;
      if (prop === Symbol.asyncIterator) return () => replay[Symbol.asyncIterator]();
      if (prop === "read" || prop === "pipe" || prop === "unpipe") {
        return (...args) => replay[prop](...args);
      }
      if (prop === "resume" || prop === "pause") {
        return () => {
          replay[prop]();
          target[prop]();
          return receiver;
        };
      }
      if (prop === "on" || prop === "once" || prop === "addListener") {
        return (event, fn) => {
          if (REPLAY_STREAM_EVENTS.has(event)) {
            replay[prop](event, fn);
            return receiver;
          }
          target[prop](event, fn);
          return receiver;
        };
      }
      if (prop === "off" || prop === "removeListener") {
        return (event, fn) => {
          if (REPLAY_STREAM_EVENTS.has(event)) {
            replay[prop](event, fn);
            return receiver;
          }
          target[prop](event, fn);
          return receiver;
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

function createErrorStreamRequest(req, err) {
  const failing = new Readable({
    read() {
      this.destroy(err);
    },
  });
  return new Proxy(req, {
    get(target, prop, receiver) {
      if (prop === Symbol.asyncIterator) return () => failing[Symbol.asyncIterator]();
      if (prop === "read" || prop === "pipe" || prop === "unpipe") {
        return (...args) => failing[prop](...args);
      }
      if (prop === "on" || prop === "once" || prop === "addListener") {
        return (event, fn) => {
          if (REPLAY_STREAM_EVENTS.has(event) || event === "error") {
            failing[prop](event, fn);
            return receiver;
          }
          target[prop](event, fn);
          return receiver;
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

export function wrapRequestListener(origListener) {
  return async function numberingWrappedListener(req, res) {
    const urlPath = String(req.url || "").split("?")[0];
    const ct = String(req.headers["content-type"] || "");
    const clHeader = req.headers["content-length"];
    const cl = clHeader === undefined ? NaN : Number(clHeader);

    const shouldInspect =
      req.method === "POST" &&
      TARGET_PATHS.has(urlPath) &&
      /^application\/json(?:;|$)/i.test(ct) &&
      (!Number.isFinite(cl) || cl <= NUMBERING_MAX_HOOK_BYTES);

    if (!shouldInspect) {
      return origListener(req, res);
    }

    const chunks = [];
    let total = 0;
    let exceeded = false;
    try {
      for await (const chunk of req) {
        total += chunk.length;
        chunks.push(chunk);
        if (total > NUMBERING_MAX_HOOK_BYTES) {
          exceeded = true;
          break;
        }
      }
    } catch (err) {
      return origListener(createErrorStreamRequest(req, err), res);
    }

    if (exceeded) {
      async function* stitched() {
        for (const c of chunks) yield c;
        for await (const c of req) yield c;
      }
      const replay = Readable.from(stitched());
      const passthroughReq = new Proxy(req, {
        get(target, prop) {
          if (prop === Symbol.asyncIterator) return () => replay[Symbol.asyncIterator]();
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
      return origListener(passthroughReq, res);
    }

    const rawBuf = Buffer.concat(chunks, total);
    const outBuf = applyMessageNumbering(rawBuf, urlPath);
    return origListener(createReplayRequest(req, outBuf), res);
  };
}

let installed = false;
export function installHttpNumberingHook() {
  if (installed) return;
  installed = true;
  const require = createRequire(import.meta.url);
  const http = require("node:http");
  const origCreateServer = http.createServer;
  http.createServer = function patchedCreateServer(...args) {
    let listenerIdx = -1;
    if (typeof args[0] === "function") listenerIdx = 0;
    else if (typeof args[1] === "function") listenerIdx = 1;
    if (listenerIdx >= 0) {
      args[listenerIdx] = wrapRequestListener(args[listenerIdx]);
    }
    const server = origCreateServer.apply(this, args);
    const origOn = server.on.bind(server);
    const origAddListener = server.addListener.bind(server);
    server.on = function patchedOn(event, fn) {
      return origOn(event, event === "request" && typeof fn === "function" ? wrapRequestListener(fn) : fn);
    };
    server.addListener = function patchedAddListener(event, fn) {
      return origAddListener(event, event === "request" && typeof fn === "function" ? wrapRequestListener(fn) : fn);
    };
    return server;
  };
}

if (!process.env.GEMINI_NUMBERING_HOOK_NO_AUTO && process.env.GEMINI_MESSAGE_NUMBERING !== "0") {
  installHttpNumberingHook();
}
