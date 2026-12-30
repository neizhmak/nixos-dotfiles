import test from "node:test";
import assert from "node:assert/strict";
import autoContinue, {
  RETRY_TRIGGER_TYPE,
  computeRetryDelayMs,
  UNKNOWN_TOOL_OUTCOME_TEXT,
  findRetryableErrorTarget,
  extractRetryAfterMs,
  isRetryableTransientError,
  normalizeTransientAssistantError,
  omissionDrafts,
} from "../../pkgs/pi-stack/extensions/auto-continue.ts";

test("classifies real transient errors and rejects permanent/false-positive errors", () => {
  for (const error of [
    "NATIVE_QUOTA_INSUFFICIENT",
    "GXU_BUDGET_LOW",
    "NATIVE_IMAGE_UPLOAD_RESET",
    "GATEWAY_BUSY",
    "NO_PROVIDER_AVAILABLE",
    "HTTP 429 rate limit",
    "429: too many requests",
    '{"status": 502, "error": "Bad Gateway"}',
    "HTTP 503 service unavailable",
    "UND_ERR_SOCKET: other side closed",
    "closed network connection",
    "stream closed before response.completed",
    "invalid SSE data JSON",
    "network error: upstream reset",
    "no provider is available",
    "server_busy",
    "model is at capacity",
    "Codex error: This model is currently experiencing high demand",
    "INVALID_TOOL_JSON",
    "unexpected EOF",
    "All available accounts for model gemini-helium are cooling down, earliest available at 2026-12-27T15:58:26Z; Plan limit: You've reached your usage limit for this model (resets in 16 hours, 3 minutes). Retry with an alternative Gemini model or upgrade your Google AI plan for higher limits. To view plans head to https://one.google.com/ai. Please try again in 192s.",
    "All available accounts for model gemini-helium are cooling down, earliest available at 2026-12-27T15:33:31Z; Daily limit: You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_requests_per_model_per_user",
  ]) {
    assert.equal(isRetryableTransientError(error), true, `expected retryable: ${error}`);
  }

  for (const error of [
    "invalid API key",
    "HTTP 401 unauthorized",
    "HTTP 403 forbidden",
    "context window overflow",
    "prompt too long",
    "PROMPT_SIZE_LIMIT",
    "insufficient_quota",
    "quota exceeded",
    "Monthly usage limit reached",
    "available balance exhausted",
    "GoUsageLimitError",
    "FreeUsageLimitError",
    "Cooldown wait budget exhausted after 1800s: All credentials cooling down",
    "Cooldown wait budget exhausted after 1800s: All available accounts for model gemini-helium are cooling down, earliest available at 2026-12-27T15:58:26Z",
    "HTTP 403 forbidden: All available accounts for model gemini-helium are cooling down",
    "HTTP 400: Unknown or expired ACP tool call; restart this agent turn",
    "request aborted",
    "cancelled by user",
    "unrecognized provider error",
    "syntax error at line 512",
    "invalid value at offset 429",
    "unknown error code 5010",
  ]) {
    assert.equal(isRetryableTransientError(error), false, `expected non-retryable: ${error}`);
  }
});

test("computes bounded exponential backoff and honors capped retry-after hints", () => {
  assert.equal(extractRetryAfterMs("Please try again in 12s"), 12_000);
  assert.equal(extractRetryAfterMs("Retry-After: 900s", 30_000), 30_000);
  assert.equal(extractRetryAfterMs("retry after 500ms"), 500);
  assert.equal(extractRetryAfterMs("no hint"), null);

  assert.equal(computeRetryDelayMs(1, undefined, { baseDelayMs: 2_000, maxDelayMs: 30_000 }), 2_000);
  assert.equal(computeRetryDelayMs(2, undefined, { baseDelayMs: 2_000, maxDelayMs: 30_000 }), 4_000);
  assert.equal(computeRetryDelayMs(10, undefined, { baseDelayMs: 2_000, maxDelayMs: 30_000 }), 30_000);
  assert.equal(computeRetryDelayMs(1, "try again in 15s", { baseDelayMs: 2_000, maxDelayMs: 30_000 }), 15_000);
  assert.equal(computeRetryDelayMs(1, "try again in 999s", { baseDelayMs: 2_000, maxDelayMs: 30_000 }), 30_000);
});

test("silently suppresses empty transient errors (even across object clones) and stops at maxRetries", async () => {
  const handlers = new Map();
  const statuses = [];
  autoContinue(
    { on: (name, handler) => handlers.set(name, handler) },
    { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5 },
  );
  const ctx = { signal: undefined, ui: { setStatus: (key, text) => statuses.push([key, text]) } };

  await handlers.get("before_agent_start")({}, ctx);

  // Attempt 1: suppressed silently so pi-optchat logs nothing
  const err1 = {
    role: "assistant",
    stopReason: "error",
    errorMessage: "NATIVE_IMAGE_UPLOAD_RESET",
    rawStopReason: "error",
    timestamp: 1001,
    content: [{ type: "thinking", thinking: "partial" }],
  };
  const m1 = await handlers.get("message_end")({ message: err1 }, ctx);
  assert.equal(m1.message.stopReason, "stop");
  assert.deepEqual(m1.message.content, []);
  assert.equal("errorMessage" in m1.message, false);
  assert.equal("rawStopReason" in m1.message, false);

  // Clone the sanitized message (would have broken the old WeakSet!)
  const cloned1 = structuredClone(m1.message);
  await handlers.get("agent_end")({ messages: [cloned1] }, ctx);
  const r1 = await handlers.get("agent_before_settle")({
    outcome: "completed",
    entries: [],
    context: {
      canContinue: false,
      contextMessages: [{ role: "user", content: "hi" }, cloned1],
      contextEntries: [{ sourceEntry: { type: "message", id: "sup-1", message: cloned1 }, messages: [cloned1] }],
    },
  }, ctx);
  assert.equal(r1.continue, true);
  assert.deepEqual(r1.entries, [{ type: "context_edit", targetId: "sup-1", replacement: null }]);

  // Attempt 2: also suppressed & retried
  const err2 = { ...err1, timestamp: 1002 };
  const m2 = await handlers.get("message_end")({ message: err2 }, ctx);
  assert.equal(m2.message.stopReason, "stop");
  const cloned2 = structuredClone(m2.message);
  const r2 = await handlers.get("agent_before_settle")({
    outcome: "completed",
    entries: [],
    context: {
      canContinue: false,
      contextMessages: [{ role: "user", content: "hi" }, cloned2],
      contextEntries: [{ sourceEntry: { type: "message", id: "sup-2", message: cloned2 }, messages: [cloned2] }],
    },
  }, ctx);
  assert.equal(r2.continue, true);
  assert.deepEqual(r2.entries, [{ type: "context_edit", targetId: "sup-2", replacement: null }]);

  // Attempt 3: budget exhausted -> NO suppression and NO "network error:" prefix
  // (so built-in pi-ai retry cannot hijack the exhausted error into a second loop).
  const err3 = { ...err1, timestamp: 1003 };
  const m3 = await handlers.get("message_end")({ message: err3 }, ctx);
  assert.equal(m3, undefined);
  const r3 = await handlers.get("agent_before_settle")({
    outcome: "error",
    entries: [],
    context: {
      canContinue: false,
      contextMessages: [{ role: "user", content: "hi" }, err3],
      contextEntries: [{ sourceEntry: { type: "message", id: "err-3", message: err3 }, messages: [err3] }],
    },
  }, ctx);
  assert.equal(r3, undefined);
  assert.ok(statuses.some(([k, t]) => k === "auto-continue" && t?.includes("limit reached (2)")));

  // Healthy substantive reply resets counter even inside the same run
  await handlers.get("message_end")({
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] },
  }, ctx);
  const err4 = { ...err1, timestamp: 1004 };
  const m4 = await handlers.get("message_end")({ message: err4 }, ctx);
  assert.equal(m4.message.stopReason, "stop");
  assert.deepEqual(m4.message.content, []);
});

test("drops truncated text and unexecuted toolCalls on transient error, preserves permanent errors", async () => {
  const handlers = new Map();
  autoContinue({ on: (name, handler) => handlers.set(name, handler) });
  const ctx = { signal: undefined, ui: { setStatus() {} } };

  // Permanent errors MUST keep stopReason:"error" so subagents/CLI/window-bridge report failure truthfully
  const auth = { role: "assistant", stopReason: "error", errorMessage: "HTTP 401 unauthorized", content: [] };
  assert.equal(await handlers.get("message_end")({ message: auth }, ctx), undefined);

  // Transient error with truncated text + unexecuted toolCall MUST be wiped cleanly before retry
  const partial = {
    role: "assistant",
    stopReason: "error",
    errorMessage: "GATEWAY_BUSY",
    rawStopReason: "error",
    timestamp: 2001,
    content: [
      { type: "text", text: "Half-finished sentence..." },
      { type: "toolCall", id: "unexecuted-1", name: "bash", arguments: { command: "echo hi" } },
    ],
  };
  const res = await handlers.get("message_end")({ message: partial }, ctx);
  assert.equal(res.message.stopReason, "stop");
  assert.deepEqual(res.message.content, []);
  assert.equal("errorMessage" in res.message, false);
  assert.equal("rawStopReason" in res.message, false);
  assert.equal(normalizeTransientAssistantError(res.message), res.message);
});

test("omissionDrafts removes trailing failed response + paired toolResults, never earlier errors", () => {
  const event = {
    entries: [],
    context: {
      contextEntries: [
        { sourceEntry: { type: "message", id: "user-1", message: { role: "user" } }, messages: [] },
        {
          sourceEntry: {
            type: "message",
            id: "failed-1",
            message: { role: "assistant", stopReason: "error", content: [{ type: "toolCall", id: "call-1" }] },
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

  // Never delete earlier errors once a newer assistant message follows
  event.context.contextEntries.push({
    sourceEntry: { type: "message", id: "ok-2", message: { role: "assistant", stopReason: "stop", content: [] } },
    messages: [],
  });
  assert.deepEqual(omissionDrafts(event), []);
});

test("findRetryableErrorTarget returns unresolved dangling toolCalls instead of refusing", () => {
  // 1. Clean trailing permanent error after user message -> OK, no dangling calls
  const clean = [
    { type: "message", id: "u1", message: { role: "user", content: "hi" } },
    { type: "message", id: "e1", message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 401 unauthorized", content: [] } },
  ];
  assert.deepEqual(findRetryableErrorTarget(clean), {
    ok: true,
    targetId: "e1",
    errorMessage: "HTTP 401 unauthorized",
    danglingToolCalls: [],
  });

  // 2. Trailing error after resolved toolCall (with matching toolResult) -> OK, no dangling calls
  const resolved = [
    { type: "message", id: "u1", message: { role: "user", content: "run" } },
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: {} }] } },
    { type: "message", id: "t1", message: { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "ok" }] } },
    { type: "message", id: "e2", message: { role: "assistant", stopReason: "error", errorMessage: "insufficient_quota", content: [] } },
  ];
  assert.deepEqual(findRetryableErrorTarget(resolved), {
    ok: true,
    targetId: "e2",
    errorMessage: "insufficient_quota",
    danglingToolCalls: [],
  });

  // 3. Trailing error after dangling toolCall WITHOUT toolResult -> OK, lists unresolved calls
  const dangling = [
    { type: "message", id: "u1", message: { role: "user", content: "run" } },
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "call-open", name: "bash", arguments: {} }] } },
    { type: "message", id: "e3", message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 401 unauthorized", content: [] } },
  ];
  assert.deepEqual(findRetryableErrorTarget(dangling), {
    ok: true,
    targetId: "e3",
    errorMessage: "HTTP 401 unauthorized",
    danglingToolCalls: [{ id: "call-open", name: "bash" }],
  });

  // 4. Already omitted error leaving trailing user message -> OK, retry without deleting user message
  const omitted = [
    ...clean,
    { type: "context_edit", targetId: "e1", replacement: null },
  ];
  assert.deepEqual(findRetryableErrorTarget(omitted), {
    ok: true,
    targetId: null,
    errorMessage: null,
    danglingToolCalls: [],
  });

  // 4b. Empty branch (all messages omitted or system-only) -> no_error
  const emptyAfterOmit = [
    { type: "message", id: "u1", message: { role: "user", content: "hi" } },
    { type: "context_edit", targetId: "u1", replacement: null },
  ];
  assert.equal(findRetryableErrorTarget(emptyAfterOmit).reason, "no_error");

  // 5. Earlier error followed by healthy reply -> not_trailing_error
  const earlier = [
    ...clean,
    { type: "message", id: "ok1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } },
  ];
  assert.equal(findRetryableErrorTarget(earlier).reason, "not_trailing_error");
});

test("/retry command omits trailing permanent error, triggers hidden retry, and context strips trigger", async () => {
  const handlers = new Map();
  const commands = new Map();
  const sent = [];
  const edits = [];
  const notes = [];

  autoContinue({
    on: (name, handler) => handlers.set(name, handler),
    registerCommand: (name, def) => commands.set(name, def),
    sendMessage: async (msg, opts) => sent.push({ msg, opts }),
  });

  assert.ok(commands.has("retry"));

  const branch = [
    { type: "message", id: "u1", message: { role: "user", content: "hello" } },
    { type: "message", id: "e1", message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 401 unauthorized", content: [] } },
  ];
  const ctx = {
    isIdle: () => true,
    ui: { setStatus() {}, notify: (m, t) => notes.push([t, m]) },
    sessionManager: {
      getBranch: () => branch,
      appendContextEdit: (targetId, replacement) => {
        edits.push({ targetId, replacement });
        branch.push({ type: "context_edit", targetId, replacement });
        return "edit-1";
      },
    },
  };

  await commands.get("retry").handler("", ctx);
  assert.deepEqual(edits, [{ targetId: "e1", replacement: null }]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].msg.customType, RETRY_TRIGGER_TYPE);
  assert.equal(sent[0].msg.display, false);
  assert.equal(sent[0].opts.triggerTurn, true);

  // Both `context` AND `context_with_system` MUST strip the trigger — both as `custom`
  // AND after pi-optchat's `asUser(msg, wake=true)` turns it into a `user` message.
  const asUserMsg = { role: "user", content: `[${RETRY_TRIGGER_TYPE}] ${sent[0].msg.content}` };
  for (const hook of ["context", "context_with_system"]) {
    const ctxRes = await handlers.get(hook)({
      messages: [
        { role: "user", content: "hello" },
        { role: "custom", customType: RETRY_TRIGGER_TYPE, content: sent[0].msg.content, display: false },
        asUserMsg,
      ],
    }, ctx);
    assert.deepEqual(ctxRes.messages, [{ role: "user", content: "hello" }]);
  }

  // Plain-text /retry via input hook automatically closes dangling toolCall with explicit unknown-outcome toolResult
  const appended = [];
  const danglingBranch = [
    { type: "message", id: "u1", message: { role: "user", content: "run" } },
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c9", name: "bash", arguments: {} }] } },
    { type: "message", id: "e9", message: { role: "assistant", stopReason: "error", errorMessage: "insufficient_quota", content: [] } },
  ];
  const danglingCtx = {
    ...ctx,
    sessionManager: {
      getBranch: () => danglingBranch,
      appendContextEdit: (targetId, replacement) => edits.push({ targetId, replacement }),
      appendMessage: (message) => { appended.push(message); return "syn-1"; },
    },
  };
  const inputRes = await handlers.get("input")({ text: "/retry" }, danglingCtx);
  assert.equal(inputRes.action, "handled");
  assert.deepEqual(edits[1], { targetId: "e9", replacement: null });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].role, "toolResult");
  assert.equal(appended[0].toolCallId, "c9");
  assert.equal(appended[0].toolName, "bash");
  assert.equal(appended[0].isError, false);
  assert.equal(appended[0].content[0].text, UNKNOWN_TOOL_OUTCOME_TEXT);
  assert.match(appended[0].content[0].text, /may have executed.*may not have executed.*may or may not have caused the error/i);
  assert.equal(sent.length, 2);
  assert.ok(notes.some(([t, m]) => t === "info" && m.includes("1 unresolved toolCall")));
});

test("findRetryableErrorTarget and /retry accept trailing stopped (aborted) assistant responses", async () => {
  const aborted = [
    { type: "message", id: "u1", message: { role: "user", content: "go" } },
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "aborted", errorMessage: "Request was aborted", content: [] } },
  ];
  assert.deepEqual(findRetryableErrorTarget(aborted), {
    ok: true,
    targetId: "a1",
    errorMessage: "Request was aborted",
    danglingToolCalls: [],
  });

  // Aborted with empty errorMessage falls back to "aborted"
  const abortedNoMsg = [
    { type: "message", id: "u1", message: { role: "user", content: "go" } },
    { type: "message", id: "a2", message: { role: "assistant", stopReason: "aborted", content: [] } },
  ];
  assert.equal(findRetryableErrorTarget(abortedNoMsg).errorMessage, "aborted");

  // Earlier aborted followed by healthy reply -> not_trailing_error
  const earlierAborted = [
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "aborted", content: [] } },
    { type: "message", id: "ok1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } },
  ];
  assert.equal(findRetryableErrorTarget(earlierAborted).reason, "not_trailing_error");

  // End-to-end /retry command omits trailing aborted response and triggers hidden retry
  const handlers = new Map();
  const commands = new Map();
  const edits = [];
  const sent = [];
  autoContinue({
    on: (name, fn) => handlers.set(name, fn),
    registerCommand: (name, def) => commands.set(name, def),
    sendMessage: async (msg, opts) => sent.push({ msg, opts }),
  });

  await commands.get("retry").handler("", {
    isIdle: () => true,
    sessionManager: {
      getBranch: () => aborted,
      appendContextEdit: (targetId, replacement) => edits.push({ targetId, replacement }),
    },
    ui: { notify: () => {}, setStatus: () => {} },
  });
  assert.deepEqual(edits, [{ targetId: "a1", replacement: null }]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].msg.display, false);
});

test("findRetryableErrorTarget and /retry continue after toolResult, user, toolUse, and empty stop, refusing only final responses", async () => {
  // 1. Trailing toolResult after auto-omitted error -> retry without omitting toolResult
  const afterOmittedErr = [
    { type: "message", id: "u1", message: { role: "user", content: "check" } },
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] } },
    { type: "message", id: "t1", message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "ok" }] } },
    { type: "message", id: "e1", message: { role: "assistant", stopReason: "error", errorMessage: "network error: You have hit your ChatGPT usage limit.", content: [] } },
    { type: "context_edit", targetId: "e1", replacement: null },
  ];
  assert.deepEqual(findRetryableErrorTarget(afterOmittedErr), {
    ok: true,
    targetId: null,
    errorMessage: null,
    danglingToolCalls: [],
  });

  // 2. Trailing partial toolResult (one parallel call still missing) -> closes only missing call
  const partialTools = [
    { type: "message", id: "u1", message: { role: "user", content: "check" } },
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", id: "c1", name: "bash", arguments: {} },
      { type: "toolCall", id: "c2", name: "read", arguments: {} },
    ] } },
    { type: "message", id: "t1", message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "ok" }] } },
  ];
  assert.deepEqual(findRetryableErrorTarget(partialTools), {
    ok: true,
    targetId: null,
    errorMessage: null,
    danglingToolCalls: [{ id: "c2", name: "read" }],
  });

  // 3. Trailing toolUse with zero toolResults -> keeps toolUse and lists dangling call
  const rawToolUse = [
    { type: "message", id: "u1", message: { role: "user", content: "run" } },
    { type: "message", id: "a1", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c9", name: "bash", arguments: {} }] } },
  ];
  assert.deepEqual(findRetryableErrorTarget(rawToolUse), {
    ok: true,
    targetId: null,
    errorMessage: null,
    danglingToolCalls: [{ id: "c9", name: "bash" }],
  });

  // 4. Empty suppressed assistant stop / pending -> omits the empty assistant message
  const emptyStop = [
    { type: "message", id: "u1", message: { role: "user", content: "hi" } },
    { type: "message", id: "s1", message: { role: "assistant", stopReason: "stop", content: [] } },
  ];
  assert.deepEqual(findRetryableErrorTarget(emptyStop), {
    ok: true,
    targetId: "s1",
    errorMessage: "stop",
    danglingToolCalls: [],
  });
  const pending = [
    { type: "message", id: "u1", message: { role: "user", content: "hi" } },
    { type: "message", id: "p1", message: { role: "assistant", stopReason: "pending", content: [] } },
  ];
  assert.deepEqual(findRetryableErrorTarget(pending), {
    ok: true,
    targetId: "p1",
    errorMessage: "pending",
    danglingToolCalls: [],
  });

  // 5. Completed non-empty final response (stop / length) -> refused
  const finalStop = [
    { type: "message", id: "u1", message: { role: "user", content: "hi" } },
    { type: "message", id: "ok1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } },
  ];
  assert.deepEqual(findRetryableErrorTarget(finalStop).ok, false);
  assert.equal(findRetryableErrorTarget(finalStop).reason, "no_error");
  const finalLength = [
    { type: "message", id: "u1", message: { role: "user", content: "hi" } },
    { type: "message", id: "len1", message: { role: "assistant", stopReason: "length", content: [{ type: "text", text: "partial" }] } },
  ];
  assert.equal(findRetryableErrorTarget(finalLength).ok, false);
  assert.equal(findRetryableErrorTarget(finalLength).reason, "no_error");

  // 6. End-to-end /retry on trailing toolResult (no appendContextEdit needed or called!)
  const commands = new Map();
  const edits = [];
  const appended = [];
  const sent = [];
  autoContinue({
    on: () => {},
    registerCommand: (name, def) => commands.set(name, def),
    sendMessage: async (msg, opts) => sent.push({ msg, opts }),
  });
  await commands.get("retry").handler("", {
    isIdle: () => true,
    sessionManager: {
      getBranch: () => afterOmittedErr,
      appendContextEdit: (id, r) => edits.push({ id, r }),
    },
    ui: { notify: () => {}, setStatus: () => {} },
  });
  assert.equal(edits.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].msg.display, false);
  assert.equal(sent[0].opts.triggerTurn, true);

  // 7. End-to-end /retry on partial parallel toolResults closes missing call without omitting t1
  await commands.get("retry").handler("", {
    isIdle: () => true,
    sessionManager: {
      getBranch: () => partialTools,
      appendContextEdit: (id, r) => edits.push({ id, r }),
      appendMessage: (msg) => { appended.push(msg); return "syn-2"; },
    },
    ui: { notify: () => {}, setStatus: () => {} },
  });
  assert.equal(edits.length, 0);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].toolCallId, "c2");
  assert.equal(appended[0].toolName, "read");
  assert.equal(sent.length, 2);

  // 8. Also works even when sessionManager lacks appendContextEdit (targetId === null)
  await commands.get("retry").handler("", {
    isIdle: () => true,
    sessionManager: {
      getBranch: () => afterOmittedErr,
    },
    ui: { notify: () => {}, setStatus: () => {} },
  });
  assert.equal(sent.length, 3);
});
