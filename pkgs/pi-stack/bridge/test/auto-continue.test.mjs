import test from "node:test";
import assert from "node:assert/strict";
import autoContinue, {
  isRetryableTransientError,
  omissionDrafts,
} from "../../../../prime-agent-extensions/auto-continue.ts";

test("auto-continue retries transient provider errors, not permanent failures", () => {
  for (const error of [
    "NATIVE_QUOTA_INSUFFICIENT",
    "GATEWAY_BUSY",
    "HTTP 429 rate limit",
    "HTTP 502 service unavailable",
    "UND_ERR_SOCKET: other side closed",
    "no provider is available",
  ]) {
    assert.equal(isRetryableTransientError(error), true, error);
  }
  for (const error of [
    "invalid API key",
    "HTTP 401 unauthorized",
    "context window overflow",
    "prompt too long",
    "request aborted",
    "unrecognized provider error",
  ]) {
    assert.equal(isRetryableTransientError(error), false, error);
  }
});

test("auto-continue requests a delayed continuation for a transient terminal failure", async () => {
  const handlers = new Map();
  const statuses = [];
  autoContinue({ on: (name, handler) => handlers.set(name, handler) });
  const ctx = {
    signal: undefined,
    abort() {},
    ui: { setStatus: (key, text) => statuses.push([key, text]) },
  };
  const failedMessage = {
    role: "assistant",
    stopReason: "error",
    errorMessage: "GATEWAY_BUSY",
    content: [{ type: "text", text: "GATEWAY_BUSY" }],
  };
  const source = {
    type: "message",
    id: "failed-terminal-attempt",
    message: failedMessage,
  };
  await handlers.get("before_agent_start")({}, ctx);
  await handlers.get("agent_end")({ messages: [failedMessage] }, ctx);
  const result = await handlers.get("agent_before_settle")({
    outcome: "error",
    entries: [],
    context: {
      canContinue: false,
      contextMessages: [{ role: "user", content: "continue" }, failedMessage],
      contextEntries: [{ sourceEntry: source, messages: [failedMessage] }],
    },
  }, ctx);
  assert.equal(result.continue, true);
  assert.deepEqual(result.entries, [
    { type: "context_edit", targetId: "failed-terminal-attempt", replacement: null },
  ]);
  assert.ok(statuses.some(([key, text]) => key === "auto-continue" && text?.includes("Retrying")));
  await handlers.get("agent_settled")({ aborted: false }, ctx);
});

test("auto-continue omits the failed response and its paired tool results", () => {
  const event = {
    entries: [],
    context: {
      contextEntries: [
        { sourceEntry: { type: "message", id: "user-1", message: { role: "user" } }, messages: [] },
        {
          sourceEntry: {
            type: "message",
            id: "failed-1",
            message: {
              role: "assistant",
              stopReason: "error",
              content: [{ type: "toolCall", id: "call-1" }],
            },
          },
          messages: [],
        },
        { sourceEntry: { type: "message", id: "result-1", message: { role: "toolResult", toolCallId: "call-1" } }, messages: [] },
        { sourceEntry: { type: "message", id: "result-other", message: { role: "toolResult", toolCallId: "other" } }, messages: [] },
      ],
    },
  };
  assert.deepEqual(omissionDrafts(event), [
    { type: "context_edit", targetId: "failed-1", replacement: null },
    { type: "context_edit", targetId: "result-1", replacement: null },
  ]);
  event.entries.push({ type: "context_edit", targetId: "failed-1", replacement: null });
  assert.deepEqual(omissionDrafts(event), [
    { type: "context_edit", targetId: "result-1", replacement: null },
  ]);
});

test("auto-continue suppresses empty transient errors in message_end and retries cleanly", async () => {
  const handlers = new Map();
  const statuses = [];
  autoContinue({ on: (name, handler) => handlers.set(name, handler) });
  const ctx = {
    signal: undefined,
    abort() {},
    ui: { setStatus: (key, text) => statuses.push([key, text]) },
  };

  const failedMessage = {
    role: "assistant",
    stopReason: "error",
    errorMessage: '429: {"message":"NATIVE_QUOTA_INSUFFICIENT","code":"NATIVE_QUOTA_INSUFFICIENT"}',
    rawStopReason: "error",
    content: [{ type: "thinking", thinking: "partial thought" }],
  };

  await handlers.get("before_agent_start")({}, ctx);
  const msgResult = await handlers.get("message_end")({ message: failedMessage }, ctx);
  assert.ok(msgResult?.message, "expected message replacement");
  assert.equal(msgResult.message.stopReason, "stop");
  assert.equal("errorMessage" in msgResult.message, false);
  assert.equal("rawStopReason" in msgResult.message, false);
  assert.deepEqual(msgResult.message.content, []);

  // Simulate Pi's _replaceMessageInPlace(event.message, normalized)
  for (const key of Object.keys(failedMessage)) delete failedMessage[key];
  Object.assign(failedMessage, msgResult.message);

  await handlers.get("agent_end")({ messages: [failedMessage] }, ctx);
  const settleResult = await handlers.get("agent_before_settle")({
    outcome: "completed",
    entries: [],
    context: {
      canContinue: false,
      contextMessages: [{ role: "user", content: "hi" }, failedMessage],
      contextEntries: [
        { sourceEntry: { type: "message", id: "suppressed-1", message: failedMessage }, messages: [failedMessage] },
      ],
    },
  }, ctx);

  assert.equal(settleResult.continue, true);
  assert.deepEqual(settleResult.entries, [
    { type: "context_edit", targetId: "suppressed-1", replacement: null },
  ]);
  assert.ok(statuses.some(([key, text]) => key === "auto-continue" && text?.includes("attempt 1")));
});

test("auto-continue does not suppress non-retryable or substantive partial errors", async () => {
  const handlers = new Map();
  autoContinue({ on: (name, handler) => handlers.set(name, handler) });
  const ctx = { signal: undefined, abort() {}, ui: { setStatus() {} } };

  const authError = {
    role: "assistant",
    stopReason: "error",
    errorMessage: "HTTP 401 unauthorized",
    content: [],
  };
  assert.equal(await handlers.get("message_end")({ message: authError }, ctx), undefined);
  assert.equal(authError.stopReason, "error");

  const partialTextError = {
    role: "assistant",
    stopReason: "error",
    errorMessage: "GATEWAY_BUSY",
    content: [{ type: "text", text: "Partial answer" }],
  };
  assert.equal(await handlers.get("message_end")({ message: partialTextError }, ctx), undefined);
  assert.equal(partialTextError.stopReason, "error");
});
