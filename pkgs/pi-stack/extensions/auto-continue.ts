/**
 * Extension: Silent transient provider failure recovery (bounded).
 *
 * Goal: When a transient upstream error interrupts a turn (`stopReason: "error"`),
 * the model and pi-optchat memory must NEVER see any trace of the error,
 * truncated text, or unexecuted partial tool calls.
 *
 * How it works cleanly without the old bugs:
 *  1. `message_end` suppresses ANY transient `stopReason: "error"` while retries
 *     remain (non-retryable / permanent errors keep `stopReason: "error"` so
 *     subagents, window-bridge, and CLI callers still detect failure truthfully):
 *     - Rewrites `{ ...rest, content: [], stopReason: "stop" }` and strips
 *       `errorMessage` / `rawStopReason`, so pi-optchat logs zero `echo|Agent error:`
 *       lines into `main/*.jsonl`, memory, or `run[]`.
 *     - Records the suppressed attempt by plain state (`suppressedTimestamp`,
 *       `hasSuppressedAttempt`) instead of a brittle `WeakSet` reference match.
 *  Note: `auto-continue.ts` is the sole owner of agent-turn retries
 *  (`settings.retry.enabled` is kept `false`, `provider.timeoutMs` stays intact).
 *  2. `agent_before_settle` handles BOTH suppressed empty transient errors and
 *     any terminal transient `outcome === "error"` with:
 *     - A hard retry cap (default 8, env `PI_AUTO_CONTINUE_MAX_RETRIES`).
 *     - Capped exponential backoff (2s..30s), honoring capped retry-after hints.
 *     - Immediate counter reset on every healthy substantive assistant reply.
 *     - Trailing-only `omissionDrafts()` (never deletes an earlier error/toolResult
 *       once a newer assistant message exists at the tail).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_BASE_DELAY_MS = 2_000;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_MAX_RETRIES = 8;
const STATUS_KEY = "auto-continue";
const NETWORK_ERROR_PREFIX = "network error:";
export const RETRY_TRIGGER_TYPE = "auto-continue-retry";
const RETRY_TRIGGER_PREFIX = "[auto-continue-retry]";
const RETRY_TRIGGER_BODY_RE = /^\[retry \d+\]$/;

export function isRetryTriggerMessage(msg: any): boolean {
  if (!msg || typeof msg !== "object") return false;
  if (msg.role === "custom" && msg.customType === RETRY_TRIGGER_TYPE) return true;
  if (msg.role !== "user") return false;
  let text = "";
  if (typeof msg.content === "string") {
    text = msg.content.trim();
  } else if (Array.isArray(msg.content)) {
    text = msg.content
      .filter((b: any) => b?.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("\n")
      .trim();
  }
  if (!text) return false;
  if (text.startsWith(`${RETRY_TRIGGER_PREFIX} `)) {
    const body = text.slice(RETRY_TRIGGER_PREFIX.length + 1).trim();
    return RETRY_TRIGGER_BODY_RE.test(body);
  }
  return RETRY_TRIGGER_BODY_RE.test(text);
}

const HARD_PERMANENT_FAILURE_PATTERNS = [
  // Auth & credentials
  "\\binvalid (?:api )?key\\b",
  "\\bmissing (?:api )?key\\b",
  "\\bunauthori[sz]ed\\b",
  "\\bforbidden\\b",
  "\\bauthentication failed\\b",
  "(?:\\bHTTP\\s+|^\\s*|\\bstatus(?:\\s+code)?[\\s:=]+|\"(?:status|code)\"\\s*:\\s*\"?)(?:401|403)\\b",
  // Context & payload limits
  "\\bcontext (?:length|window|overflow)\\b",
  "\\btoo many tokens\\b",
  "\\bprompt too long\\b",
  "\\brequest too large\\b",
  "\\btoken limit\\b",
  "\\bPROMPT_SIZE_LIMIT\\b",
  // Hard billing / account exhaustion (aligned with pi-coding-agent 1.11.0)
  "\\bGoUsageLimitError\\b",
  "\\bFreeUsageLimitError\\b",
  "\\bMonthly usage limit reached\\b",
  "\\bavailable balance\\b",
  "\\binsufficient_quota\\b",
  "\\bout of budget\\b",
  "\\bsubscription_sharing_usage_limit_exceeded\\b",
  "\\bsubscription_sharing_workplace_individual_usage_limit_exceeded\\b",
  '"code"\\s*:\\s*"?1308(?![0-9])',
  "\\bMonthly Google AI Ultra allowance reached\\b",
  // Balancer already waited its full cooldown budget; surface error instead of multiplying waits
  "\\bcooldown wait budget exhausted\\b",
  "\\bis not available on the Google AI Ultra plan\\b",
  // Stateful ACP bridge lost or rejected a tool-call ID; retrying the same turn will always return 400
  "\\bunknown or expired acp tool call\\b",
  // Explicit cancellation
  "\\baborted\\b",
  "\\bcancell?ed\\b",
];

const PERMANENT_FAILURE = new RegExp(
  [...HARD_PERMANENT_FAILURE_PATTERNS, "\\bquota exceeded\\b", "\\bbilling\\b"].join("|"),
  "i",
);

const HARD_PERMANENT_FAILURE = new RegExp(HARD_PERMANENT_FAILURE_PATTERNS.join("|"), "i");

// Pooled cooldown messages can embed upstream quota/billing boilerplate
// (e.g. "Daily limit: You exceeded your current quota, please check your plan and billing details")
// while other accounts or providers may recover after a short retry.
const POOL_COOLDOWN_FAILURE = /\b(?:are cooling down|earliest available at\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/i;

const TRANSIENT_FAILURE = new RegExp(
  [
    // Explicit HTTP transient status codes (never bare numbers like "line 512")
    "(?:\\bHTTP\\s+|^\\s*|\\bstatus(?:\\s+code)?[\\s:=]+|\"(?:status|code)\"\\s*:\\s*\"?)(?:408|429|500|502|503|504|520|521|522|523|524|525|526|527|529)\\b",
    // Gateway / Gemini pool transient errors
    "\\bNATIVE_QUOTA_(?:INSUFFICIENT|EXHAUSTED)\\b",
    "\\bGXU_(?:BUDGET_LOW|QUOTA_EXHAUSTED)\\b",
    "\\bNATIVE_IMAGE_UPLOAD_RESET\\b",
    "\\bNO_PROVIDER_AVAILABLE\\b",
    "\\bGATEWAY_BUSY\\b",
    "\\bINVALID_TOOL_JSON\\b",
    "\\bserver_busy\\b",
    "\\bservers are currently busy\\b",
    "\\bmodel is at capacity\\b",
    "\\bexperiencing high demand\\b",
    "\\badmission ceiling\\b",
    "\\bunable to forward upstream\\b",
    "\\bexceeded request buffer limit\\b",
    // Stream & SSE drops (also covered by pi-cliproxyapi-provider, duplicated for load-order safety)
    "\\bclosed network connection\\b",
    "\\bunexpected EOF\\b",
    "\\bstream closed before response\\.completed\\b",
    "\\bstream disconnected before completion\\b",
    "\\binvalid SSE data JSON\\b",
    // Transport / network errors
    "\\bECONNRESET\\b",
    "\\bECONNREFUSED\\b",
    "\\bEHOSTUNREACH\\b",
    "\\bENETUNREACH\\b",
    "\\bETIMEDOUT\\b",
    "\\bUND_ERR_SOCKET\\b",
    "\\bUND_ERR_CONNECT_TIMEOUT\\b",
    "\\bUND_ERR_HEADERS_TIMEOUT\\b",
    "\\bsocket hang up\\b",
    "\\bother side closed\\b",
    "\\bfetch failed\\b",
    "\\bnetwork error\\b",
    "\\bconnection (?:reset|refused|closed|error|lost)\\b",
    "\\bupstream (?:connect|error|timeout)\\b",
    "\\btimed out\\b",
    "\\btimeout\\b",
    "\\btemporar(?:y|ily) unavailable\\b",
    "\\boverloaded\\b",
    "\\brate[ -]?limit(?:ed| exceeded)?\\b",
    "\\bhit your .*usage limit\\b",
    "\\btoo many requests\\b",
    "\\bservice unavailable\\b",
    "\\bprovider unavailable\\b",
    "\\bno providers? (?:is|are) available\\b",
    "\\binternal server error\\b",
  ].join("|"),
  "i",
);

const RETRY_AFTER_HINT_RE = /(?:retry[- ]after|try again in|retry in)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?)?\b/i;

export function parseMaxRetries(raw: string | undefined = process.env.PI_AUTO_CONTINUE_MAX_RETRIES): number {
  if (raw === undefined || raw === "") return DEFAULT_MAX_RETRIES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MAX_RETRIES;
  return parsed;
}

export function isRetryableTransientError(error: unknown): boolean {
  const text = String(error ?? "").trim();
  if (!text) return false;
  if (HARD_PERMANENT_FAILURE.test(text)) return false;
  if (POOL_COOLDOWN_FAILURE.test(text)) return true;
  if (PERMANENT_FAILURE.test(text)) return false;
  return TRANSIENT_FAILURE.test(text);
}

export function extractRetryAfterMs(error: unknown, maxDelayMs = DEFAULT_MAX_DELAY_MS): number | null {
  const text = String(error ?? "");
  const match = RETRY_AFTER_HINT_RE.exec(text);
  if (!match) return null;
  const value = Number.parseFloat(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = (match[2] ?? "s").toLowerCase();
  const ms = unit === "ms" ? value : value * 1_000;
  return Math.min(Math.ceil(ms), maxDelayMs);
}

export function computeRetryDelayMs(
  attempt: number,
  error?: unknown,
  opts: { baseDelayMs?: number; maxDelayMs?: number } = {},
): number {
  const baseDelayMs = opts.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = opts.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const exp = Math.min(baseDelayMs * 2 ** Math.max(0, Math.min(attempt - 1, 20)), maxDelayMs);
  const hinted = extractRetryAfterMs(error, maxDelayMs);
  return hinted !== null ? Math.max(exp, hinted) : exp;
}

function hasSubstantiveOutput(message: any): boolean {
  if (!message) return false;
  if (typeof message.content === "string") return message.content.trim().length > 0;
  if (!Array.isArray(message.content)) return false;
  return message.content.some(
    (block: any) =>
      block?.type === "toolCall" ||
      (block?.type === "text" && typeof block.text === "string" && block.text.trim().length > 0),
  );
}

function isEmptyMessage(message: any): boolean {
  if (!message) return false;
  if (typeof message.content === "string") return message.content.trim().length === 0;
  return !Array.isArray(message.content) || message.content.length === 0;
}

function sanitizeSuppressedMessage(message: any) {
  const { errorMessage: _errorMessage, rawStopReason: _rawStopReason, ...rest } = message;
  return {
    ...rest,
    content: [],
    stopReason: "stop",
  };
}

function messageErrorText(message: any): string {
  if (!message || message.role !== "assistant") return "";
  const parts: string[] = [];
  if (typeof message.errorMessage === "string") parts.push(message.errorMessage);
  if (typeof message.content === "string") parts.push(message.content);
  else if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
    }
  }
  return parts.join(" ").trim();
}

function trailingAssistantEntry(entries: any[] | undefined): { index: number; entry: any } | null {
  if (!Array.isArray(entries)) return null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const source = entries[i]?.sourceEntry;
    if (source?.type === "message" && source.message?.role === "assistant") {
      return { index: i, entry: source };
    }
  }
  return null;
}

function trailingAssistantMessage(messages: any[] | undefined): any | null {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") return messages[i];
  }
  return null;
}

function matchesSuppressedMarker(
  message: any,
  marker: { active: boolean; timestamp: number | undefined },
): boolean {
  if (!marker.active || !message || message.role !== "assistant") return false;
  if (message.stopReason !== "stop" || !isEmptyMessage(message)) return false;
  if (marker.timestamp !== undefined && message.timestamp !== undefined) {
    return message.timestamp === marker.timestamp;
  }
  return true;
}

export function normalizeTransientAssistantError(message: any): any {
  if (!message || message.role !== "assistant" || message.stopReason !== "error") {
    return message;
  }
  const errorText = typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
  if (!errorText || errorText.toLowerCase().startsWith(NETWORK_ERROR_PREFIX)) {
    return message;
  }
  if (!isRetryableTransientError(errorText)) {
    return message;
  }
  return {
    ...message,
    errorMessage: `${NETWORK_ERROR_PREFIX} ${errorText}`,
  };
}

/**
 * Omit ONLY the trailing failed (or silently suppressed) assistant entry and
 * any paired toolResult entries immediately following it.
 */
export function omissionDrafts(
  event: any,
  suppressedMarker: { active: boolean; timestamp: number | undefined } = { active: false, timestamp: undefined },
): any[] {
  const projected = event?.context?.contextEntries;
  const trailing = trailingAssistantEntry(projected);
  if (!trailing) return [];
  const failedMessage = trailing.entry.message;
  if (failedMessage?.stopReason !== "error" && !matchesSuppressedMarker(failedMessage, suppressedMarker)) {
    return [];
  }

  const targets = new Set<string>();
  if (typeof trailing.entry.id === "string") targets.add(trailing.entry.id);

  const toolCallIds = new Set(
    (Array.isArray(failedMessage.content) ? failedMessage.content : [])
      .filter((block: any) => block?.type === "toolCall" && typeof block.id === "string")
      .map((block: any) => block.id),
  );
  if (toolCallIds.size > 0) {
    for (let i = trailing.index + 1; i < projected.length; i++) {
      const source = projected[i]?.sourceEntry;
      if (source?.type !== "message") continue;
      if (source.message?.role === "assistant") break;
      if (
        source.message?.role === "toolResult" &&
        toolCallIds.has(source.message.toolCallId) &&
        typeof source.id === "string"
      ) {
        targets.add(source.id);
      }
    }
  }

  const alreadyOmitted = new Set(
    (Array.isArray(event?.entries) ? event.entries : [])
      .filter((entry: any) => entry?.type === "context_edit" && entry.replacement === null)
      .map((entry: any) => entry.targetId),
  );
  return [...targets]
    .filter((targetId) => !alreadyOmitted.has(targetId))
    .map((targetId) => ({ type: "context_edit", targetId, replacement: null }));
}

export const UNKNOWN_TOOL_OUTCOME_TEXT =
  "undefined — unknown outcome: no toolResult was recorded before the turn stopped. " +
  "This tool call may have executed partially or completely, may not have executed at all, " +
  "and may or may not have caused the error. Verify the actual state before repeating side-effecting actions.";

export interface DanglingToolCall {
  id: string;
  name: string;
}

export type RetryTargetResult =
  | { ok: true; targetId: string | null; errorMessage: string | null; danglingToolCalls: DanglingToolCall[] }
  | { ok: false; reason: "no_error" | "not_trailing_error"; message: string };

function isRetryableStopMessage(message: any): boolean {
  return message?.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted");
}

function shouldOmitTrailingAssistant(message: any): boolean {
  if (message?.role !== "assistant") return false;
  if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "pending") {
    return true;
  }
  return (message.stopReason === "stop" || message.stopReason === "length") && isEmptyMessage(message);
}

function isFinalAssistantResponse(message: any): boolean {
  if (message?.role !== "assistant") return false;
  return (message.stopReason === "stop" || message.stopReason === "length") && !isEmptyMessage(message);
}

/**
 * Decide whether `/retry` can continue or retry the active branch.
 * Refuses only when the branch is empty or already ends on a non-empty final
 * assistant response (`stop` / `length`).
 *   - Trailing `error`, `aborted`, `pending`, or empty `stop`/`length` assistant
 *     entry -> `targetId` is set so `/retry` omits it before retrying.
 *   - Trailing `user`, `toolResult`, or `toolUse` entry (for example after
 *     auto-retry already omitted a failed response via `context_edit`) ->
 *     `targetId` is `null` so nothing is deleted and the turn simply continues.
 * Also collects any unresolved `toolCall` blocks without a matching `toolResult`.
 */
export function findRetryableErrorTarget(branchEntries: any[] | undefined): RetryTargetResult {
  if (!Array.isArray(branchEntries) || branchEntries.length === 0) {
    return { ok: false, reason: "no_error", message: "No unfinished turn to retry." };
  }

  const omittedIds = new Set<string>();
  for (const entry of branchEntries) {
    if (entry?.type === "context_edit" && entry.replacement === null && typeof entry.targetId === "string") {
      omittedIds.add(entry.targetId);
    }
  }

  const active = branchEntries.filter((entry) => {
    if (!entry || typeof entry !== "object") return false;
    if (entry.type !== "message") return false;
    if (typeof entry.id === "string" && omittedIds.has(entry.id)) return false;
    const role = entry.message?.role;
    return role === "user" || role === "assistant" || role === "toolResult";
  });

  if (active.length === 0) {
    return { ok: false, reason: "no_error", message: "No unfinished turn to retry." };
  }

  const last = active[active.length - 1];
  if (isFinalAssistantResponse(last.message)) {
    const hasEarlierError = active.some((entry) => isRetryableStopMessage(entry.message));
    return {
      ok: false,
      reason: hasEarlierError ? "not_trailing_error" : "no_error",
      message: hasEarlierError
        ? "Latest message is already a completed model response; refusing to drop an earlier error."
        : "Latest message is already a completed model response.",
    };
  }

  let targetId: string | null = null;
  let errorMessage: string | null = null;
  if (shouldOmitTrailingAssistant(last.message)) {
    if (typeof last.id !== "string" || !last.id) {
      return { ok: false, reason: "no_error", message: "Failed or stopped response has no entry ID to omit." };
    }
    targetId = last.id;
    errorMessage = messageErrorText(last.message) || last.message.stopReason || "error";
  }

  const scanEnd = targetId === null ? active.length : active.length - 1;
  const openToolCalls = new Map<string, DanglingToolCall>();
  for (let i = 0; i < scanEnd; i++) {
    const msg = active[i].message;
    if (msg?.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === "toolCall" && typeof block.id === "string" && !openToolCalls.has(block.id)) {
          openToolCalls.set(block.id, {
            id: block.id,
            name: typeof block.name === "string" && block.name.trim() ? block.name.trim() : "unknown_tool",
          });
        }
      }
    } else if (msg?.role === "toolResult" && typeof msg.toolCallId === "string") {
      openToolCalls.delete(msg.toolCallId);
    }
  }

  return {
    ok: true,
    targetId,
    errorMessage,
    danglingToolCalls: [...openToolCalls.values()],
  };
}

export function buildUnknownOutcomeToolResult(call: DanglingToolCall, timestamp = Date.now()) {
  return {
    role: "toolResult" as const,
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text" as const, text: UNKNOWN_TOOL_OUTCOME_TEXT }],
    details: { synthetic: true, reason: "retry_unresolved_tool_call" },
    isError: false,
    timestamp,
  };
}

function wait(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (completed: boolean) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(completed);
    };
    const onAbort = () => finish(false);
    timer = setTimeout(() => finish(true), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface AutoContinueOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export default function (pi: ExtensionAPI, options: AutoContinueOptions = {}) {
  const maxRetries = options.maxRetries ?? parseMaxRetries();
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;

  let fallbackAttempt = 0;
  let lastTransientError = "";
  const suppressed: { active: boolean; timestamp: number | undefined } = { active: false, timestamp: undefined };

  const setStatus = (ctx: any, text?: string) => {
    try {
      ctx?.ui?.setStatus(STATUS_KEY, text);
    } catch {
      // Status updates are best-effort; retry logic must not depend on UI transport.
    }
  };

  const clearSuppressed = () => {
    suppressed.active = false;
    suppressed.timestamp = undefined;
  };

  const clearState = (ctx?: any) => {
    fallbackAttempt = 0;
    lastTransientError = "";
    clearSuppressed();
    setStatus(ctx, undefined);
  };

  pi.on("before_agent_start", async (_event, ctx) => {
    clearState(ctx);
  });

  pi.on("message_end", async (event, ctx) => {
    const message = event?.message;
    if (!message || message.role !== "assistant") return;

    if (message.stopReason !== "error") {
      // Healthy substantive response resets retry counter & backoff even within a long run.
      if (hasSubstantiveOutput(message) && (fallbackAttempt > 0 || lastTransientError || suppressed.active)) {
        clearState(ctx);
      }
      return;
    }

    if (ctx?.signal?.aborted) {
      clearState(ctx);
      return;
    }

    const error = messageErrorText(message);
    if (!isRetryableTransientError(error)) {
      clearState(ctx);
      return;
    }

    lastTransientError = error;

    // Silent suppression: on ANY transient `stopReason: "error"` while retries remain,
    // drop truncated text, thinking, and unexecuted toolCalls (no tools have executed
    // before message_end on an error turn). Rewrite to stopReason:"stop", content:[]
    // so pi-optchat logs zero `echo|Agent error:` lines and the model never sees the cut.
    // Once maxRetries is exhausted, keep `stopReason: "error"` so failure surfaces truthfully.
    if (maxRetries > 0 && fallbackAttempt < maxRetries) {
      suppressed.active = true;
      suppressed.timestamp = typeof message.timestamp === "number" ? message.timestamp : undefined;
      setStatus(ctx, "Retrying transient provider failure");
      return { message: sanitizeSuppressedMessage(message) };
    }

    // Exhausted retry budget: preserve stopReason:"error" and original errorMessage verbatim.
    // Do NOT prepend "network error:", which previously tricked pi-ai into starting a
    // second built-in retry loop (resetting backoff and omitting the error before sleep).
    clearSuppressed();
    return;
  });

  pi.on("agent_end", async (event, ctx) => {
    if (ctx?.signal?.aborted) {
      clearState(ctx);
      return;
    }
    const assistant = trailingAssistantMessage(event?.messages);
    if (!assistant) return;

    if (matchesSuppressedMarker(assistant, suppressed)) {
      setStatus(ctx, "Retrying transient provider failure");
      return;
    }

    const error = assistant.stopReason === "error" ? messageErrorText(assistant) : "";
    if (error && isRetryableTransientError(error)) {
      clearSuppressed();
      lastTransientError = error;
      setStatus(ctx, "Retrying transient provider failure");
    } else {
      clearState(ctx);
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (ctx?.signal?.aborted || maxRetries <= 0) return;
    if (event?.outcome !== "error" && !suppressed.active) return;

    const trailing = trailingAssistantMessage(event?.context?.contextMessages);
    if (trailing && trailing.stopReason !== "error" && !matchesSuppressedMarker(trailing, suppressed)) {
      clearState(ctx);
      return;
    }

    const error = (trailing?.stopReason === "error" ? messageErrorText(trailing) : "") || lastTransientError;
    if (!isRetryableTransientError(error)) {
      clearState(ctx);
      return;
    }

    if (fallbackAttempt >= maxRetries) {
      clearSuppressed();
      setStatus(ctx, `Transient retry limit reached (${maxRetries})`);
      return;
    }

    const currentSuppressed = { ...suppressed };
    clearSuppressed();
    fallbackAttempt++;
    lastTransientError = error;
    const delayMs = computeRetryDelayMs(fallbackAttempt, error, { baseDelayMs, maxDelayMs });
    setStatus(ctx, `Retrying transient provider failure (attempt ${fallbackAttempt}/${maxRetries})`);

    const waited = await wait(delayMs, ctx?.signal);
    if (!waited || ctx?.signal?.aborted) {
      clearState(ctx);
      return;
    }

    const edits = omissionDrafts(event, currentSuppressed);
    if (!event?.context?.canContinue && edits.length === 0) return;
    return { entries: [...(Array.isArray(event?.entries) ? event.entries : []), ...edits], continue: true };
  });

  pi.on("agent_settled", async (_event, ctx) => {
    clearState(ctx);
  });

  // Never let the internal /retry trigger reach the LLM prompt — whether still
  // `custom` OR already converted to `user` by pi-optchat's `asUser(msg, wake=true)`.
  const stripRetryTrigger = (event: any) => {
    if (!Array.isArray(event?.messages)) return;
    const filtered = event.messages.filter((msg: any) => !isRetryTriggerMessage(msg));
    if (filtered.length !== event.messages.length) {
      return { messages: filtered };
    }
  };
  pi.on("context", async (event) => stripRetryTrigger(event));
  pi.on("context_with_system", async (event) => stripRetryTrigger(event));

  const runManualRetry = async (ctx: any): Promise<boolean> => {
    if (ctx?.isIdle?.() === false) {
      try { ctx?.ui?.notify?.("Wait for the current run to finish before using /retry.", "warning"); } catch {}
      return false;
    }

    const branch = ctx?.sessionManager?.getBranch?.();
    const target = findRetryableErrorTarget(branch);
    if (!target.ok) {
      try { ctx?.ui?.notify?.(target.message, "warning"); } catch {}
      return false;
    }

    if (target.targetId !== null && typeof ctx?.sessionManager?.appendContextEdit !== "function") {
      try { ctx?.ui?.notify?.("Session manager does not support context edits.", "error"); } catch {}
      return false;
    }

    if (target.danglingToolCalls.length > 0 && typeof ctx?.sessionManager?.appendMessage !== "function") {
      try {
        ctx?.ui?.notify?.(
          "Session manager does not support appending synthetic toolResult entries for unresolved toolCall(s).",
          "error",
        );
      } catch {}
      return false;
    }

    if (target.targetId !== null) {
      ctx.sessionManager.appendContextEdit(target.targetId, null);
    }

    if (target.danglingToolCalls.length > 0) {
      const now = Date.now();
      for (const call of target.danglingToolCalls) {
        ctx.sessionManager.appendMessage(buildUnknownOutcomeToolResult(call, now));
      }
      try {
        ctx?.ui?.notify?.(
          `Closed ${target.danglingToolCalls.length} unresolved toolCall(s) with unknown-outcome toolResult and retrying.`,
          "info",
        );
      } catch {}
    }

    clearState(ctx);
    setStatus(ctx, target.targetId !== null ? "Retrying after removing error" : "Retrying unfinished turn");

    if (typeof (pi as any).sendMessage === "function") {
      await (pi as any).sendMessage(
        {
          customType: RETRY_TRIGGER_TYPE,
          content: `[retry ${Date.now()}]`,
          display: false,
        },
        { triggerTurn: true },
      );
    }
    return true;
  };

  if (typeof (pi as any).registerCommand === "function") {
    (pi as any).registerCommand("retry", {
      description: "Продолжить незавершённый ход (после toolResult/user/toolUse или удалив последнюю ошибку/остановку и закрыв незакрытые toolCall)",
      handler: async (_args: unknown, ctx: any) => {
        await runManualRetry(ctx);
      },
    });
  }

  // Also intercept plain-text "/retry" input (e.g. from pi-web composer)
  pi.on("input", async (event: any, ctx: any) => {
    const raw = typeof event?.text === "string" ? event.text.trim() : "";
    if (raw === "/retry") {
      await runManualRetry(ctx);
      return { action: "handled" as const };
    }
    return { action: "continue" as const };
  });
}
