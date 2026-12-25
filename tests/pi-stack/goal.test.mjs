import test from "node:test";
import assert from "node:assert/strict";
import goalExtension, {
  GOAL_CONTINUE_TYPE,
  GOAL_ENTRY_TYPE,
  parseGoalMarker,
  readGoalState,
} from "../../pkgs/pi-stack/extensions/goal.ts";

test("parseGoalMarker matches only standalone lines (never inline prose mentions)", () => {
  assert.deepEqual(parseGoalMarker("Finished!\n[GOAL_DONE]"), { kind: "done" });
  assert.deepEqual(parseGoalMarker("GOAL_DONE\n"), { kind: "done" });
  assert.deepEqual(parseGoalMarker("Blocked.\n[NEED_USER: solve captcha on tab t1]"), {
    kind: "need_user",
    reason: "solve captcha on tab t1",
  });
  assert.deepEqual(parseGoalMarker("NEED_USER: 2FA code"), {
    kind: "need_user",
    reason: "2FA code",
  });

  // Inline prose mentions must NEVER stop the goal prematurely
  assert.equal(parseGoalMarker("I will emit [GOAL_DONE] later once revenue arrives."), null);
  assert.equal(parseGoalMarker("If blocked I will write [NEED_USER: reason]."), null);
  assert.equal(parseGoalMarker("Summary report: earned $0 so far, continuing."), null);
});

test("readGoalState respects latest branch entry and isolates forks", () => {
  const base = [{ type: "custom", customType: GOAL_ENTRY_TYPE, data: { active: true, text: "earn $100" } }];
  assert.deepEqual(readGoalState(base), { active: true, text: "earn $100" });

  const cleared = [...base, { type: "custom", customType: GOAL_ENTRY_TYPE, data: { active: false, text: "" } }];
  assert.deepEqual(readGoalState(cleared), { active: false, text: "" });

  const replaced = [...cleared, { type: "custom", customType: GOAL_ENTRY_TYPE, data: { active: true, text: "ship v2" } }];
  assert.deepEqual(readGoalState(replaced), { active: true, text: "ship v2" });
  assert.deepEqual(readGoalState([]), { active: false, text: "" });
});

test("/goal command, persistence, unbounded continuation, stop markers, and cache-safe append-only behavior", async () => {
  const handlers = new Map();
  const commands = new Map();
  const branch = [];
  const sentUser = [];
  const notes = [];
  const statuses = [];

  goalExtension({
    on: (name, fn) => handlers.set(name, fn),
    registerCommand: (name, def) => commands.set(name, def),
    sendUserMessage: async (text) => sentUser.push(text),
  });

  assert.ok(commands.has("goal"));
  // Never prune or mutate earlier messages in context (preserves KV/prompt cache prefix).
  assert.equal(handlers.has("context"), false);
  assert.equal(handlers.has("context_with_system"), false);

  const ctx = {
    isIdle: () => true,
    signal: undefined,
    sessionManager: {
      getBranch: () => branch,
      appendCustomEntry: (customType, data) => {
        branch.push({ type: "custom", customType, data });
        return `c-${branch.length}`;
      },
    },
    ui: {
      notify: (m, l) => notes.push([l, m]),
      setStatus: (k, t) => statuses.push([k, t]),
    },
  };

  // Inactive by default -> agent_before_settle does nothing
  assert.equal(
    await handlers.get("agent_before_settle")({ outcome: "completed", entries: [], context: { contextMessages: [] } }, ctx),
    undefined,
  );

  // Activate via plain-text /goal input
  const inp = await handlers.get("input")({ source: "user", text: "/goal Build and verify demo" }, ctx);
  assert.equal(inp.action, "handled");
  assert.deepEqual(sentUser, ["Build and verify demo"]);
  assert.deepEqual(readGoalState(branch), { active: true, text: "Build and verify demo" });

  // Yields to user Stop (aborted), auto-continue errors, and already-scheduled continue:true
  assert.equal(
    await handlers.get("agent_before_settle")({ outcome: "completed", entries: [], context: { contextMessages: [] } }, { ...ctx, signal: { aborted: true } }),
    undefined,
  );
  assert.equal(
    await handlers.get("agent_before_settle")({ outcome: "error", entries: [], context: { contextMessages: [] } }, ctx),
    undefined,
  );
  assert.equal(
    await handlers.get("agent_before_settle")({ outcome: "completed", continue: true, entries: [], context: { contextMessages: [] } }, ctx),
    undefined,
  );
  assert.equal(readGoalState(branch).active, true);

  // Unbounded continuation on repeated premature reports (no artificial turn cap!)
  for (let i = 0; i < 12; i++) {
    const res = await handlers.get("agent_before_settle")({
      outcome: "completed",
      entries: [],
      context: {
        contextMessages: [{ role: "assistant", content: [{ type: "text", text: `Progress report #${i}` }] }],
      },
    }, ctx);
    assert.equal(res.continue, true);
    assert.equal(res.entries.length, 1);
    assert.equal(res.entries[0].type, "custom_message");
    assert.equal(res.entries[0].customType, GOAL_CONTINUE_TYPE);
    assert.equal(res.entries[0].display, false);
    assert.match(res.entries[0].content, /Build and verify demo/);
  }

  // [NEED_USER: ...] pauses turn WITHOUT clearing the goal
  const needRes = await handlers.get("agent_before_settle")({
    outcome: "completed",
    entries: [],
    context: {
      contextMessages: [{ role: "assistant", content: [{ type: "text", text: "Need captcha.\n[NEED_USER: captcha]" }] }],
    },
  }, ctx);
  assert.equal(needRes, undefined);
  assert.equal(readGoalState(branch).active, true);
  assert.ok(notes.some(([l, m]) => l === "warning" && m.includes("captcha")));

  // [GOAL_DONE] clears the goal and stops
  const doneRes = await handlers.get("agent_before_settle")({
    outcome: "completed",
    entries: [],
    context: {
      contextMessages: [{ role: "assistant", content: [{ type: "text", text: "All done.\n[GOAL_DONE]" }] }],
    },
  }, ctx);
  assert.equal(doneRes, undefined);
  assert.equal(readGoalState(branch).active, false);

  // Re-enable and clear via /goal off
  await commands.get("goal").handler("Second goal", { ...ctx, isIdle: () => false });
  assert.equal(readGoalState(branch).active, true);
  await commands.get("goal").handler("off", ctx);
  assert.equal(readGoalState(branch).active, false);
});
