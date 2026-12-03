/** Retry transient provider/gateway failures autonomously. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 30_000;
const STATUS_KEY = "auto-continue";

const PERMANENT_FAILURE = /\b(?:401|403|invalid (?:api )?key|missing (?:api )?key|unauthori[sz]ed|forbidden|authentication failed|context (?:length|window|overflow)|too many tokens|prompt too long|request too large|token limit|aborted|cancelled|canceled)\b/i;
const TRANSIENT_FAILURE = /\b(?:NATIVE_QUOTA_(?:INSUFFICIENT|EXHAUSTED)|GXU_(?:BUDGET_LOW|QUOTA_EXHAUSTED)|NO_PROVIDER_AVAILABLE|GATEWAY_BUSY|429|5\d\d|520|521|522|523|524|525|526|527|529|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|socket hang up|other side closed|fetch failed|network error|connection (?:reset|refused|closed|error|lost)|timed out|timeout|temporar(?:y|ily)|overloaded|rate[ -]?limit|service unavailable|provider unavailable|no providers? (?:is|are) available)\b/i;

export function isRetryableTransientError(error: unknown): boolean {
  const text = String(error ?? "");
  if (!text || PERMANENT_FAILURE.test(text)) return false;
  return TRANSIENT_FAILURE.test(text);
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

function sanitizeSuppressedMessage(message: any) {
  const { errorMessage: _errorMessage, rawStopReason: _rawStopReason, ...rest } = message;
  return {
    ...rest,
    content: [],
    stopReason: "stop",
  };
}

function latestAssistantError(messages: any[] | undefined): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "assistant" && message.stopReason === "error") {
      return messageErrorText(message);
    }
  }
  return "";
}

export function omissionDrafts(event: any, suppressedMessages?: WeakSet<object>): any[] {
  const projected = event.context?.contextEntries;
  if (!Array.isArray(projected)) return [];

  let failedIndex = -1;
  let failedMessage: any;
  for (let i = projected.length - 1; i >= 0; i--) {
    const source = projected[i]?.sourceEntry;
    if (
      source?.type === "message" &&
      source.message?.role === "assistant" &&
      (source.message.stopReason === "error" || Boolean(suppressedMessages?.has(source.message)))
    ) {
      failedIndex = i;
      failedMessage = source.message;
      break;
    }
  }
  if (failedIndex < 0) return [];

  const targets = new Set<string>();
  const failedId = projected[failedIndex]?.sourceEntry?.id;
  if (typeof failedId === "string") targets.add(failedId);
  const toolCallIds = new Set(
    (Array.isArray(failedMessage.content) ? failedMessage.content : [])
      .filter((block: any) => block?.type === "toolCall" && typeof block.id === "string")
      .map((block: any) => block.id),
  );
  if (toolCallIds.size > 0) {
    for (let i = failedIndex + 1; i < projected.length; i++) {
      const source = projected[i]?.sourceEntry;
      if (source?.type !== "message") continue;
      if (source.message?.role === "assistant") break;
      if (source.message?.role === "toolResult" && toolCallIds.has(source.message.toolCallId) && typeof source.id === "string") {
        targets.add(source.id);
      }
    }
  }

  const alreadyOmitted = new Set(
    (Array.isArray(event.entries) ? event.entries : [])
      .filter((entry: any) => entry?.type === "context_edit" && entry.replacement === null)
      .map((entry: any) => entry.targetId),
  );
  return [...targets]
    .filter((targetId) => !alreadyOmitted.has(targetId))
    .map((targetId) => ({ type: "context_edit", targetId, replacement: null }));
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

export default function (pi: ExtensionAPI) {
  let fallbackAttempt = 0;
  let lastTransientError = "";
  let hasSuppressedAttempt = false;
  const suppressedMessages = new WeakSet<object>();

  const setStatus = (ctx: any, text?: string) => {
    try {
      ctx?.ui?.setStatus(STATUS_KEY, text);
    } catch {
      // Status is best-effort; retry behavior must not depend on a UI transport.
    }
  };

  const clearState = (ctx?: any) => {
    fallbackAttempt = 0;
    lastTransientError = "";
    hasSuppressedAttempt = false;
    setStatus(ctx, undefined);
  };

  pi.on("before_agent_start", async (_event, ctx) => {
    clearState(ctx);
  });

  pi.on("message_end", async (event, ctx) => {
    const message = event?.message;
    if (!message || message.role !== "assistant") return;

    if (message.stopReason !== "error") {
      hasSuppressedAttempt = false;
      return;
    }

    const error = messageErrorText(message);
    if (ctx.signal?.aborted || !isRetryableTransientError(error)) {
      clearState(ctx);
      return;
    }

    lastTransientError = error;
    setStatus(ctx, "Retrying transient provider failure");

    // Rewrite empty transient failures to stopReason "stop" before pi-optchat sees them
    // so failed retry attempts do not pollute long-term memory or trigger compaction.
    if (!hasSubstantiveOutput(message)) {
      suppressedMessages.add(message);
      hasSuppressedAttempt = true;
      return { message: sanitizeSuppressedMessage(message) };
    }

    hasSuppressedAttempt = false;
  });

  pi.on("agent_end", async (event, ctx) => {
    if (ctx.signal?.aborted) {
      clearState(ctx);
      return;
    }
    const assistant = Array.isArray(event.messages)
      ? [...event.messages].reverse().find((message: any) => message?.role === "assistant")
      : undefined;
    if (!assistant) return;

    if (suppressedMessages.has(assistant)) {
      hasSuppressedAttempt = true;
      setStatus(ctx, "Retrying transient provider failure");
      return;
    }

    const error = assistant.stopReason === "error" ? messageErrorText(assistant) : "";
    if (error && isRetryableTransientError(error)) {
      lastTransientError = error;
      hasSuppressedAttempt = false;
      setStatus(ctx, "Retrying transient provider failure");
    } else {
      clearState(ctx);
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (ctx.signal?.aborted) return;
    if (event.outcome !== "error" && !hasSuppressedAttempt) return;

    const contextualError = latestAssistantError(event.context?.contextMessages);
    const error = contextualError || lastTransientError;
    if (!isRetryableTransientError(error)) return;

    hasSuppressedAttempt = false;
    lastTransientError = error;
    fallbackAttempt++;
    const delayMs = Math.min(BASE_DELAY_MS * 2 ** Math.min(fallbackAttempt - 1, 20), MAX_DELAY_MS);
    setStatus(ctx, `Retrying transient provider failure (attempt ${fallbackAttempt})`);
    const waited = await wait(delayMs, ctx.signal);
    if (!waited || ctx.signal?.aborted) return;

    const edits = omissionDrafts(event, suppressedMessages);
    if (!event.context?.canContinue && edits.length === 0) return;
    return { entries: [...event.entries, ...edits], continue: true };
  });

  pi.on("agent_settled", async (_event, ctx) => {
    clearState(ctx);
  });
}
