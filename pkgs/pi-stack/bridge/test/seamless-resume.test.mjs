import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import seamlessResume, {
  closeDanglingToolCalls,
  hasPendingResume,
  loadResumeSnapshot,
  recoverInterruptedRun,
} from "../../../../prime-agent-extensions/seamless-resume.ts";

test("closeDanglingToolCalls synthesizes 'undefined' toolResult for orphaned toolCall and drops empty terminal error", () => {
  const { messages, synthesized } = closeDanglingToolCalls([
    { role: "user", content: "Work on tasks" },
    {
      role: "assistant",
      stopReason: "error",
      errorMessage: "429 GATEWAY_BUSY",
      content: [
        { type: "toolCall", id: "call_1", name: "xonsh", arguments: { command: "ls" } },
        { type: "toolCall", id: "call_2", name: "read", arguments: { path: "a.txt" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "xonsh",
      content: [{ type: "text", text: "ok" }],
      isError: false,
    },
    {
      role: "assistant",
      stopReason: "error",
      errorMessage: "NATIVE_QUOTA_INSUFFICIENT",
      content: [],
    },
  ]);

  assert.equal(synthesized.length, 1);
  assert.deepEqual(synthesized[0], { toolCallId: "call_2", toolName: "read" });
  assert.equal(messages.length, 4);
  assert.equal(messages[1].stopReason, "toolUse");
  assert.equal("errorMessage" in messages[1], false);
  assert.equal(messages[3].role, "toolResult");
  assert.equal(messages[3].toolCallId, "call_2");
  assert.equal(messages[3].content[0].text, "undefined");
});

test("recoverInterruptedRun reconstructs unfinished run from main/*.jsonl with dangling tool calls", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "seamless-resume-main-"));
  const mainDir = path.join(tmp, "main");
  fs.mkdirSync(mainDir, { recursive: true });
  fs.writeFileSync(
    path.join(mainDir, "2026-12-02.jsonl"),
    [
      JSON.stringify({ i: 1, kind: "user", date: "2026-12-02T10:00:00.000Z", text: "Initial goal" }),
      JSON.stringify({ i: 2, kind: "talk", date: "2026-12-02T10:00:05.000Z", text: "First step done." }),
      JSON.stringify({ i: 3, kind: "user", date: "2026-12-02T10:01:00.000Z", text: "Continue autonomous work" }),
      JSON.stringify({ i: 4, kind: "tool", date: "2026-12-02T10:01:02.000Z", text: "xonsh {\"command\":\"echo one\"}" }),
      JSON.stringify({ i: 5, kind: "tool", date: "2026-12-02T10:01:02.000Z", text: "xonsh {\"command\":\"echo two\"}" }),
      JSON.stringify({ i: 6, kind: "echo", date: "2026-12-02T10:01:05.000Z", text: "xonsh: one" }),
    ].join("\n") + "\n",
  );

  const recovered = recoverInterruptedRun(tmp);
  assert.ok(recovered);
  assert.equal(recovered.run.length, 4);
  assert.equal(recovered.run[0].role, "user");
  assert.equal(recovered.run[0].content, "Continue autonomous work");
  assert.equal(recovered.run[1].role, "assistant");
  assert.equal(recovered.run[1].content.length, 2);
  assert.equal(recovered.run[2].toolCallId, "call_resume_4");
  assert.equal(recovered.run[2].content[0].text, "one");
  assert.equal(recovered.run[3].toolCallId, "call_resume_5");
  assert.equal(recovered.run[3].content[0].text, "undefined");
});

test("seamless-resume extension lifecycle restores context without polluting history and cleans up on settle", async () => {
  const optchatHome = fs.mkdtempSync(path.join(os.tmpdir(), "seamless-resume-ext-"));
  const prevHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = optchatHome;

  try {
    const profileDir = path.join(optchatHome, "profiles", "chat_test");
    fs.mkdirSync(path.join(profileDir, "main"), { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, "main", "2026-12-02.jsonl"),
      [
        JSON.stringify({ i: 1, kind: "user", date: "2026-12-02T10:00:00.000Z", text: "Earn money" }),
        JSON.stringify({ i: 2, kind: "tool", date: "2026-12-02T10:00:02.000Z", text: "xonsh {\"command\":\"check\"}" }),
      ].join("\n") + "\n",
    );

    assert.equal(hasPendingResume(profileDir), true);

    const handlers = new Map();
    const commands = new Map();
    const sentMessages = [];
    const statuses = [];

    seamlessResume({
      getFlag: (name) => (name === "optchat-profile" ? "chat_test" : undefined),
      on: (name, handler) => handlers.set(name, handler),
      registerCommand: (name, def) => commands.set(name, def),
      sendMessage: (msg, opts) => sentMessages.push({ msg, opts }),
    });

    const ctx = {
      isIdle: () => true,
      ui: {
        setStatus: (k, v) => statuses.push([k, v]),
        notify: () => {},
      },
      sessionManager: { getBranch: () => [] },
    };

    await handlers.get("session_start")({}, ctx);
    assert.ok(statuses.some(([k, v]) => k === "command:/resume" && v === "↻ Продолжить бесшовно"));

    const inputRes = await handlers.get("input")({ text: "/resume" }, ctx);
    assert.deepEqual(inputRes, { action: "handled" });
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].msg.customType, "optchat-report");
    assert.equal(sentMessages[0].msg.display, false);
    assert.equal(sentMessages[0].opts.triggerTurn, true);

    await handlers.get("before_agent_start")({}, ctx);

    // Trigger message_end blanks out the trigger message content
    const triggerMsg = {
      role: "custom",
      customType: "optchat-report",
      content: sentMessages[0].msg.content,
      display: false,
    };
    const endRes = await handlers.get("message_end")({ message: triggerMsg }, ctx);
    assert.deepEqual(endRes.message.content, []);

    // context_with_system injects fresh <chat> view + restored run with "undefined" toolResult
    const ctxRes = await handlers.get("context_with_system")(
      {
        messages: [
          { role: "system", content: "System prompt" },
          { role: "user", content: "<chat>\n1+1|user: Earn money\n</chat>\n\n↻ 123" },
        ],
      },
      ctx,
    );
    assert.equal(ctxRes.messages.length, 4);
    assert.equal(ctxRes.messages[0].role, "system");
    assert.equal(ctxRes.messages[1].role, "user");
    assert.equal(ctxRes.messages[1].content[0].text, "<chat>\n1+1|user: Earn money\n</chat>");
    assert.ok(ctxRes.messages[1].content[1].text.includes("Earn money"));
    assert.equal(ctxRes.messages[2].role, "assistant");
    assert.equal(ctxRes.messages[3].role, "toolResult");
    assert.equal(ctxRes.messages[3].content[0].text, "undefined");

    const loadedSnap = loadResumeSnapshot(profileDir);
    assert.ok(loadedSnap);

    // agent_before_settle omits the trigger entry via context_edit
    const settleRes = await handlers.get("agent_before_settle")(
      {
        entries: [],
        context: {
          contextEntries: [
            {
              sourceEntry: {
                type: "custom_message",
                id: "trigger-entry-1",
                customType: "optchat-report",
                content: sentMessages[0].msg.content,
              },
              messages: [],
            },
          ],
        },
      },
      ctx,
    );
    assert.deepEqual(settleRes.entries, [
      { type: "context_edit", targetId: "trigger-entry-1", replacement: null },
    ]);

    await handlers.get("agent_settled")({}, ctx);
    assert.equal(fs.existsSync(path.join(profileDir, "resume-snapshot.json")), false);
  } finally {
    if (prevHome === undefined) delete process.env.OPTCHAT_HOME;
    else process.env.OPTCHAT_HOME = prevHome;
  }
});
