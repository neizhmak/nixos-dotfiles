import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const OPTCHAT_DIR =
  process.env.PI_OPTCHAT_DIR ||
  "/nix/store/k4p66lab9gvlfgg7yys52mildfwb0dra-pi-optchat-0.16.1/lib/node_modules/pi-optchat";
const PCA_NM =
  process.env.PI_PCA_NM ||
  "/nix/store/xx04prp17jw1k8kf3dy658gdkzph61m2-pi-coding-agent-1.11.0/lib/node_modules/@earendil-works/pi-coding-agent/node_modules";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "optchat-bm-test-"));
const nm = path.join(tmp, "node_modules");
fs.mkdirSync(path.join(nm, "pi-optchat"), { recursive: true });
fs.mkdirSync(path.join(nm, "@earendil-works"), { recursive: true });
fs.copyFileSync(path.join(OPTCHAT_DIR, "package.json"), path.join(nm, "pi-optchat", "package.json"));
fs.cpSync(path.join(OPTCHAT_DIR, "dist"), path.join(nm, "pi-optchat", "dist"), { recursive: true });
fs.symlinkSync(path.join(PCA_NM, "typebox"), path.join(nm, "typebox"));
fs.writeFileSync(
  path.join(nm, "@earendil-works", "pi-ai", "index.js").replace("/index.js", "") &&
    (() => {
      fs.mkdirSync(path.join(nm, "@earendil-works", "pi-ai"), { recursive: true });
      fs.writeFileSync(
        path.join(nm, "@earendil-works", "pi-ai", "package.json"),
        '{"name":"@earendil-works/pi-ai","type":"module","exports":"./index.js"}\n',
      );
      return path.join(nm, "@earendil-works", "pi-ai", "index.js");
    })(),
  "export const isRetryableAssistantError = () => false;\nexport const clampThinkingLevel = (_m, l) => l;\n",
);

const extCopy = path.join(tmp, "index.ts");
fs.copyFileSync("/etc/nixos/pkgs/pi-stack/extensions/optchat-branch-memory/index.ts", extCopy);

const { Memory, VIEW, memoryTools, searchTool } = await import(
  path.join(nm, "pi-optchat", "dist", "core", "index.js")
);
const { default: optchatBranchMemory, MerkleTreeCache, MerkleBranchStore, extractBranchMessages, computePreviousExchange, isRetryStartEvent, isSkippedAssistantMessage, normalizeCustomMessage, splitBranchForRetry,
  getSystemPromptFromMessages, waitForViewReady } = await import(extCopy);

test("MerkleBranchStore reuses 100% cached summary nodes on fork and side chat (btw), and only misses edited tail on Edit-from-here", async () => {
  const cacheDir = path.join(tmp, "cache");
  const cache = new MerkleTreeCache(cacheDir);
  let llmCalls = 0;

  const mockCompress = async (input) => {
    llmCalls++;
    return `sum(${input.part.l}:${input.part.i}): ${input.source.slice(0, 60).replace(/\s+/g, " ")}`;
  };

  const longText = (tag) => `${tag} `.repeat(120).trim();
  const baseEntries = [
    { kind: "user", text: longText("turn0-user"), date: "2026-12-22T10:00:00.000Z" },
    { kind: "talk", text: longText("turn0-talk"), date: "2026-12-22T10:01:00.000Z" },
    { kind: "user", text: longText("turn1-user"), date: "2026-12-22T10:02:00.000Z" },
    { kind: "talk", text: longText("turn1-talk"), date: "2026-12-22T10:03:00.000Z" },
  ];

  // 1. Original chat summarizes all 4 messages
  const s1 = new MerkleBranchStore(cache);
  const seeded1 = s1.seed(baseEntries);
  const m1 = new Memory({ store: s1, saved: seeded1.saved }, mockCompress, () => {}, VIEW, 4);
  await m1.settle();
  const initialCalls = llmCalls;
  assert.ok(initialCalls >= 4, `expected >=4 compressor calls, got ${initialCalls}`);
  const view1 = m1.render();
  assert.ok(view1.includes("sum("));
  m1.close();

  // 2. Fork / Side chat (btw) with identical prefix -> ZERO new LLM calls!
  llmCalls = 0;
  const sFork = new MerkleBranchStore(cache);
  const seededFork = sFork.seed(baseEntries);
  const mFork = new Memory({ store: sFork, saved: seededFork.saved }, mockCompress, () => {}, VIEW, 4);
  await mFork.settle();
  assert.equal(llmCalls, 0, "fork / side chat must hit Merkle cache with 0 LLM calls");
  assert.equal(mFork.render(), view1, "fork view must match parent view verbatim");

  // zoom, date, and search work identically on the forked Memory
  const [zoomTool, dateTool] = memoryTools(() => mFork);
  const z = await zoomTool.execute("t1", { id: 0, n: 1 });
  assert.match(z.content[0].text, /turn0-user/);
  const dt = await dateTool.execute("t2", { id: 0 });
  assert.match(dt.content[0].text, /2026/);
  const srch = searchTool(() => mFork);
  const sh = await srch.execute("t3", { text: "turn1-talk" });
  assert.match(sh.content[0].text, /3 ·/);
  mFork.close();

  // 3. Edit from here (replace message 3) -> prefix 0..2 hits cache, only message 3 runs compressor!
  llmCalls = 0;
  const editedEntries = [
    ...baseEntries.slice(0, 3),
    { kind: "talk", text: longText("turn1-edited-talk"), date: "2026-12-22T10:05:00.000Z" },
  ];
  const sEdit = new MerkleBranchStore(cache);
  const seededEdit = sEdit.seed(editedEntries);
  const mEdit = new Memory({ store: sEdit, saved: seededEdit.saved }, mockCompress, () => {}, VIEW, 4);
  await mEdit.settle();
  assert.equal(llmCalls, 1, `expected exactly 1 call for edited tail, got ${llmCalls}`);
  const zEdit = await memoryTools(() => mEdit)[0].execute("t4", { id: 3, n: 1 });
  assert.match(zEdit.content[0].text, /turn1-edited-talk/);
  mEdit.close();
});

test("extractBranchMessages skips pi-web:side-boundary and produces contiguous 0-indexed entries", () => {
  const branch = [
    { type: "message", id: "m1", timestamp: "2026-12-22T10:00:00.000Z", message: { role: "user", content: "hi", timestamp: 1 } },
    { type: "custom_message", id: "sb", customType: "pi-web:side-boundary", content: "Side chat starts here", timestamp: "2026-12-22T10:00:01.000Z" },
    { type: "message", id: "m2", timestamp: "2026-12-22T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 2 } },
  ];
  const out = extractBranchMessages(branch, () => "[image]");
  assert.equal(out.entries.length, 2);
  assert.equal(out.entries[0].kind, "user");
  assert.equal(out.entries[1].kind, "talk");
});


test("syncCompaction mode waits until the entire binary summary tree is built (leaves + merges)", async () => {
  const cacheDir = path.join(tmp, "sync-cache");
  const cache = new MerkleTreeCache(cacheDir);
  const store = new MerkleBranchStore(cache);
  const longText = (tag) => `${tag} `.repeat(120).trim();
  const entries = [
    { kind: "user", text: longText("sync-u0"), date: "2026-12-22T10:00:00.000Z" },
    { kind: "talk", text: longText("sync-t0"), date: "2026-12-22T10:01:00.000Z" },
    { kind: "user", text: longText("sync-u1"), date: "2026-12-22T10:02:00.000Z" },
    { kind: "talk", text: longText("sync-t1"), date: "2026-12-22T10:03:00.000Z" },
  ];
  const seeded = store.seed(entries);
  let calls = 0;
  const slowCompress = async (input) => {
    calls++;
    await new Promise((r) => setTimeout(r, 15));
    return `summary-${input.part.l}-${input.part.i}: ` + "x".repeat(320);
  };
  const mem = new Memory({ store, saved: seeded.saved }, slowCompress, () => {}, VIEW, 2);
  await mem.settle(undefined, "tree");
  // For 4 leaves, full binary tree has 4 (l=0) + 2 (l=1) + 1 (l=2) = 7 nodes
  assert.equal(mem.tree.size, 7, `expected all 7 binary tree nodes built, got ${mem.tree.size}`);
  assert.equal(calls, 7, `expected 7 synchronous compressor calls, got ${calls}`);
  mem.close();
});


test("MerkleBranchStore handles A -> B -> A -> C tree switches with 0 calls on return and isolates identical messages under different prefixes", async () => {
  const cache = new MerkleTreeCache(path.join(tmp, "tree-switch-cache"));
  const long = (t) => `${t}-payload `.repeat(80).trim();
  const d = "2026-12-22T10:00:00.000Z";
  let calls = 0;
  const compress = async (inp) => {
    calls++;
    return `sum(${inp.part.l}:${inp.part.i}): ${inp.source.slice(0, 20)} ` + "x".repeat(280);
  };
  const run = async (entries) => {
    calls = 0;
    const store = new MerkleBranchStore(cache);
    const seeded = store.seed(entries);
    const mem = new Memory({ store, saved: seeded.saved }, compress, () => {}, VIEW, 4);
    await mem.settle(undefined, "tree");
    const c = calls;
    const v = mem.render();
    mem.close();
    return { calls: c, view: v };
  };

  const A = [0, 1, 2, 3].map((i) => ({ kind: i % 2 ? "talk" : "user", text: long(`A${i}`), date: d }));
  const B = [...A.slice(0, 2), { kind: "user", text: long("B2"), date: d }, { kind: "talk", text: long("B3"), date: d }];
  const C = [
    { kind: "user", text: long("OTHER-PREFIX"), date: d },
    A[1], // identical message text to A[1], but under a DIFFERENT prefix!
  ];

  const rA1 = await run(A);
  assert.ok(rA1.calls >= 4);
  const rB = await run(B);
  assert.ok(rB.calls >= 2);
  // Returning to A and B must hit cache completely (0 calls) and match exact rendered view
  const rA2 = await run(A);
  assert.equal(rA2.calls, 0);
  assert.equal(rA2.view, rA1.view);
  const rB2 = await run(B);
  assert.equal(rB2.calls, 0);
  assert.equal(rB2.view, rB.view);

  // Different prefix + identical message at i=1 must NOT reuse A[1]'s summary (must call 3: leaf0, leaf1, root)
  const rC = await run(C);
  assert.equal(rC.calls, 3, `expected 3 isolated calls for C, got ${rC.calls}`);

  // Returning to C via seed() hits cache (0 calls), AND append()-ed leaves match seed() hashes identically!
  const rC2 = await run(C);
  assert.equal(rC2.calls, 0);

  // Verify live append() writes the exact same prefix-chained hash keys that seed() reads
  const liveCache = new MerkleTreeCache(path.join(tmp, "live-append-cache"));
  const liveStore = new MerkleBranchStore(liveCache);
  const liveSeed = liveStore.seed([]);
  const liveMem = new Memory({ store: liveStore, saved: liveSeed.saved }, compress, () => {}, VIEW, 4);
  for (const e of A) liveMem.append(e.kind, e.text, e.date);
  await liveMem.settle(undefined, "tree");
  liveMem.close();

  calls = 0;
  const reopenStore = new MerkleBranchStore(liveCache);
  const reopenSeed = reopenStore.seed(A);
  const reopenMem = new Memory({ store: reopenStore, saved: reopenSeed.saved }, compress, () => {}, VIEW, 4);
  await reopenMem.settle(undefined, "tree");
  assert.equal(calls, 0, "seeded reopen after live append() must hit 100% cache with 0 calls");
  reopenMem.close();
});


test("Images use 16-hex SHA-256 IDs, are passed to compactor on leaf compression, and returned by zoom(id, 1)", async () => {
  const { ref } = await import(path.join(nm, "pi-optchat", "dist", "core", "index.js"));
  const { computeImageId } = await import(extCopy);
  const cache = new MerkleTreeCache(path.join(tmp, "img-cache"));
  const store = new MerkleBranchStore(cache);
  // 1x1 PNG
  const b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const rawBytes = Buffer.from(b64, "base64");
  const imgId = computeImageId("image/png", rawBytes);
  assert.match(imgId, /^[0-9a-f]{16}$/);
  cache.putImage(imgId, "image/png", rawBytes);

  const branch = [
    {
      type: "message",
      id: "im1",
      timestamp: "2026-12-22T10:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "xonsh",
        content: [
          { type: "text", text: "Queued image" },
          { type: "image", mimeType: "image/png", data: b64 },
        ],
        timestamp: 1000,
      },
    },
  ];
  const imgRef = (image) => {
    const data = Buffer.from(image.data, "base64");
    const name = computeImageId(image.mimeType, data);
    cache.putImage(name, image.mimeType, data);
    return ref(name);
  };
  const extracted = extractBranchMessages(branch, imgRef);
  assert.match(extracted.entries[0].text, new RegExp(`\\[image ${imgId}\\]`));

  let compactorSawImages = 0;
  const seeded = store.seed(extracted.entries);
  const mem = new Memory(
    { store, saved: seeded.saved },
    async (inp) => {
      compactorSawImages += inp.images.length;
      return `echo: saw ${inp.images.length} image(s) (${imgId})`;
    },
    () => {},
    VIEW,
    2,
  );
  await mem.settle(undefined, "tree");
  assert.equal(compactorSawImages, 1, "compactor must receive the actual ImageContent on leaf creation");

  const [zoom] = memoryTools(() => mem);
  const z = await zoom.execute("z1", { id: 0, n: 1 });
  assert.ok(z.content.some((b) => b.type === "image" && b.mimeType === "image/png" && b.data === b64), "zoom(0, 1) must return original PNG");
  mem.close();
});

test.after(() => {
  try { fs.chmodSync(tmp, 0o755); } catch {}
  const distDir = path.join(nm, "pi-optchat", "dist");
  if (fs.existsSync(distDir)) {
    const walk = (d) => { fs.chmodSync(d, 0o755); for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else try { fs.chmodSync(f, 0o644); } catch {} } };
    try { walk(distDir); } catch {}
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("extractBranchMessages and computePreviousExchange respect context_edit omissions and ignore auto-continue-retry", () => {
  const branch = [
    { type: "message", id: "u1", timestamp: "2026-12-22T00:00:00.000Z", message: { role: "user", timestamp: 1, content: "hello" } },
    { type: "message", id: "a1", timestamp: "2026-12-22T00:00:01.000Z", message: { role: "assistant", timestamp: 2, stopReason: "stop", content: [{ type: "text", text: "world" }] } },
    { type: "message", id: "e1", timestamp: "2026-12-22T00:00:02.000Z", message: { role: "assistant", timestamp: 3, stopReason: "error", errorMessage: "HTTP 401 unauthorized", content: [] } },
    { type: "context_edit", id: "ce1", timestamp: "2026-12-22T00:00:03.000Z", targetId: "e1", replacement: null },
    { type: "custom_message", id: "cm1", timestamp: "2026-12-22T00:00:04.000Z", customType: "auto-continue-retry", content: "[retry 123]", display: false },
  ];

  const extracted = extractBranchMessages(branch, () => "[image]");
  assert.equal(extracted.messages.length, 2);
  assert.deepEqual(extracted.entries.map((e) => e.text), ["hello", "world"]);
  assert.ok(!extracted.entries.some((e) => e.text.includes("401") || e.text.includes("[retry")));

  const prev = computePreviousExchange(branch, 16000, () => "[image]");
  assert.equal(prev.length, 2);
  assert.equal(prev[0].role, "user");
  assert.equal(prev[1].role, "assistant");
});

test("waitForViewReady waits past transient compactor stall (zero placeholders) without waiting for unrelated merges", async () => {
  const cacheDir = path.join(tmp, "semi-sync-cache");
  const cache = new MerkleTreeCache(cacheDir);
  const store = new MerkleBranchStore(cache);
  const longText = (tag) => `${tag} `.repeat(120).trim();
  const entries = [
    { kind: "user", text: longText("semi-u0"), date: "2026-12-22T10:00:00.000Z" },
    { kind: "talk", text: longText("semi-t0"), date: "2026-12-22T10:01:00.000Z" },
  ];
  const seeded = store.seed(entries);
  let calls = 0;
  // Fail once (causes `stalled` under plain `turn`!), then succeed on retry.
  const compressor = async (input) => {
    calls++;
    if (calls === 1) throw new Error("transient 429");
    return `Summary(${calls}, ${input.part.l}:${input.part.i}): ${String(input.source).slice(0, 24)} ` + "x".repeat(280);
  };
  const mem = new Memory({ store, saved: seeded.saved }, compressor, () => {}, 64_000, 8, 50);
  try {
    // Plain settle("turn") would return early while stalled with placeholder text;
    // waitForViewReady MUST keep waiting until the retry builds the view node.
    await waitForViewReady(mem);
    assert.equal(mem.ready, true);
    const rendered = mem.render();
    assert.ok(!rendered.includes("not summarized yet"), `unexpected placeholder in view: ${rendered}`);
    assert.ok(calls >= 2, `expected retry after stall, got calls=${calls}`);

    // AbortSignal must cancel cleanly even if stalled.
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => waitForViewReady({
      ready: false,
      settle: async (sig) => { if (sig?.aborted) throw new Error("Memory wait cancelled."); },
      onChange: () => () => {},
    }, ac.signal), /cancelled/i);
  } finally {
    mem.close();
  }
});

test("splitBranchForRetry and isRetryStartEvent preserve exact uninterrupted state on /retry without over-compression", async () => {
  assert.equal(isRetryStartEvent({ messageType: "custom", message: { role: "custom", customType: "auto-continue-retry" } }), true);
  assert.equal(isRetryStartEvent({ messageType: "user", message: { role: "user", content: "hello" } }), false);
  assert.equal(isRetryStartEvent({ messageType: "custom", message: { role: "custom", customType: "other" } }), false);

  const imgRef = () => "[image]";
  // Long chat: 2 completed exchanges + 1 unfinished task that ran a tool call before failing permanently.
  const branch = [
    { type: "message", id: "sys", timestamp: "2026-12-23T00:00:00.000Z", message: { role: "system", content: "sys", timestamp: 0 } },
    { type: "message", id: "u1", timestamp: "2026-12-23T00:00:01.000Z", message: { role: "user", content: "first task", timestamp: 1 } },
    { type: "message", id: "a1", timestamp: "2026-12-23T00:00:02.000Z", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "first answer" }], timestamp: 2 } },
    { type: "message", id: "u2", timestamp: "2026-12-23T00:00:03.000Z", message: { role: "user", content: "second task", timestamp: 3 } },
    { type: "message", id: "a2", timestamp: "2026-12-23T00:00:04.000Z", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "second answer" }], timestamp: 4 } },
    // Unfinished turn 3
    { type: "message", id: "u3", timestamp: "2026-12-23T00:00:05.000Z", message: { role: "user", content: "third task", timestamp: 5 } },
    { type: "message", id: "a3_tc", timestamp: "2026-12-23T00:00:06.000Z", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }], timestamp: 6 } },
    { type: "message", id: "tr1", timestamp: "2026-12-23T00:00:07.000Z", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "file.txt" }], timestamp: 7 } },
    // Permanent error omitted by /retry
    { type: "message", id: "a3_err", timestamp: "2026-12-23T00:00:08.000Z", message: { role: "assistant", stopReason: "error", content: [], errorMessage: "quota error", timestamp: 8 } },
    { type: "context_edit", targetId: "a3_err", replacement: null },
    // Earlier message omitted after u3 must still be respected in historyBranch!
    { type: "context_edit", targetId: "a1", replacement: null },
    // Hidden retry trigger must be ignored
    { type: "custom_message", id: "cm_retry", timestamp: "2026-12-23T00:00:09.000Z", customType: "auto-continue-retry", content: "[retry 999]", display: false },
  ];

  const split = splitBranchForRetry(branch);
  assert.equal(split.hasUnfinishedTask, true);

  // History strictly before u3, honoring omissions from the FULL branch (a1 omitted)
  const hist = extractBranchMessages(split.historyBranch, imgRef, split.omitted);
  assert.deepEqual(
    hist.entries.map((e) => e.text),
    ["first task", "second task", "second answer"],
  );

  // Because a1 was omitted, u1 + u2 + a2 is the single trailing completed exchange.
  const prevOmitted = computePreviousExchange(split.historyBranch, 16000, imgRef, split.omitted);
  assert.deepEqual(prevOmitted.map((m) => m.role), ["user", "user", "assistant"]);
  assert.equal(prevOmitted[0].content, "first task");
  assert.equal(prevOmitted[1].content, "second task");
  assert.equal(prevOmitted[2].content[0].text, "second answer");

  // `previous` on /retry must equal byte-for-byte what `computePreviousExchange` returned BEFORE u3 started.
  const branchBeforeU3 = [
    ...branch.slice(0, 5),
    { type: "context_edit", targetId: "a1", replacement: null },
  ];
  const prevBefore = computePreviousExchange(branchBeforeU3, 16000, imgRef);
  assert.deepEqual(prevOmitted, prevBefore);

  // `unfinishedRun` contains u3 -> a3_tc -> tr1 verbatim (NOT compressed into history, error & trigger excluded)
  assert.deepEqual(
    split.unfinishedRun.map((m) => m.role),
    ["user", "assistant", "toolResult"],
  );
  assert.equal(split.unfinishedRun[0].content, "third task");

  // Normal branch without any user message falls back safely
  const emptySplit = splitBranchForRetry([
    { type: "message", id: "sys", timestamp: "2026-12-23T00:00:00.000Z", message: { role: "system", content: "sys", timestamp: 0 } },
  ]);
  assert.equal(emptySplit.hasUnfinishedTask, false);
  assert.equal(emptySplit.unfinishedRun.length, 0);

  // Verify 100% Merkle cache hit on historyBranch (0 compactor calls for shared prefix before u3)
  const cacheDir = path.join(tmp, "retry-merkle-cache");
  const cache = new MerkleTreeCache(cacheDir);
  const store1 = new MerkleBranchStore(cache);
  const s1 = store1.seed(hist.entries);
  let calls = 0;
  const comp = async (input) => {
    calls++;
    return `Summary(${calls}, ${input.part.l}:${input.part.i}): ` + "z".repeat(280);
  };
  const m1 = new Memory({ store: store1, saved: s1.saved }, comp, () => {}, 64_000, 8, 50);
  await waitForViewReady(m1);
  m1.close();
  const callsAfterHistory = calls;

  const store2 = new MerkleBranchStore(cache);
  const s2 = store2.seed(hist.entries);
  const m2 = new Memory({ store: store2, saved: s2.saved }, comp, () => {}, 64_000, 8, 50);
  await waitForViewReady(m2);
  m2.close();
  assert.equal(calls, callsAfterHistory, "retry historyBranch must hit Merkle cache with 0 compactor LLM calls");
});

test("optchat-branch-memory message_end ignores error, aborted, and empty suppressed stop messages regardless of load order", async () => {
  const handlers = new Map();
  const pi = {
    on: (name, fn) => handlers.set(name, fn),
    registerTool: () => {},
    getActiveTools: () => [],
    setActiveTools: () => {},
    getThinkingLevel: () => "low",
  };
  optchatBranchMemory(pi);
  const ctx = {
    model: { provider: "cliproxyapi", id: "gemini-helium-pool", contextWindow: 1048576, input: ["text"] },
    ui: { notify: () => {}, setWorkingMessage: () => {} },
    sessionManager: { getBranch: () => [] },
    getSystemPrompt: () => "sys",
  };

  await handlers.get("before_agent_start")({}, ctx);
  const me = handlers.get("message_end");

  const realUser = { role: "user", content: "hello", timestamp: 1 };
  await me({ message: realUser }, ctx);

  // Simulate optchat running BEFORE auto-continue (sees raw error/aborted)
  assert.equal(await me({ message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 429", content: [], timestamp: 2 } }, ctx), undefined);
  assert.equal(await me({ message: { role: "assistant", stopReason: "aborted", errorMessage: "Request was aborted", content: [], timestamp: 3 } }, ctx), undefined);

  // Simulate optchat running AFTER auto-continue (sees empty suppressed stop)
  assert.equal(await me({ message: { role: "assistant", stopReason: "stop", content: [], timestamp: 4 } }, ctx), undefined);
  assert.equal(await me({ message: { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "   " }], timestamp: 5 } }, ctx), undefined);

  // Now inspect context_with_system: ONLY the real user message may be present (none of the 4 failed/suppressed placeholders)
  // Avoid compactor network calls by testing via empty historyBranch; view is "" immediately.
  const cw = await handlers.get("context_with_system")({
    messages: [{ role: "system", content: "sys", timestamp: 0 }, realUser],
  }, ctx);
  assert.ok(cw && Array.isArray(cw.messages));
  const assistantRoles = cw.messages.filter((m) => m.role === "assistant");
  assert.equal(assistantRoles.length, 0);
});

test("extractBranchMessages, live syncNewCustomMessages, and splitBranchForRetry handle custom_message append-only without duplicates or cache breaks", async () => {
  assert.equal(isSkippedAssistantMessage({ role: "assistant", stopReason: "error", content: [] }), true);
  assert.equal(isSkippedAssistantMessage({ role: "assistant", stopReason: "aborted", content: [] }), true);
  assert.equal(isSkippedAssistantMessage({ role: "assistant", stopReason: "stop", content: [] }), true);
  assert.equal(isSkippedAssistantMessage({ role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "  " }] }), true);
  assert.equal(isSkippedAssistantMessage({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] }), false);
  assert.equal(isSkippedAssistantMessage({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] }), false);

  const norm = normalizeCustomMessage("external reminder", "2026-12-25T10:00:00.000Z");
  assert.equal(norm.role, "user");
  assert.equal(norm.content, "external reminder");

  const branch = [
    { type: "message", id: "u1", timestamp: "2026-12-25T10:00:00.000Z", message: { role: "user", content: "hello", timestamp: 1 } },
    { type: "message", id: "e_unomitted", timestamp: "2026-12-25T10:00:01.000Z", message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 429", content: [], timestamp: 2 } },
    { type: "message", id: "a_unomitted", timestamp: "2026-12-25T10:00:02.000Z", message: { role: "assistant", stopReason: "aborted", errorMessage: "Request was aborted", content: [], timestamp: 3 } },
    { type: "message", id: "s_empty", timestamp: "2026-12-25T10:00:03.000Z", message: { role: "assistant", stopReason: "stop", content: [], timestamp: 4 } },
    { type: "custom_message", id: "cm_keep", timestamp: "2026-12-25T10:00:04.000Z", customType: "goal-continue", content: "keep going", display: false },
    { type: "custom_message", id: "cm_drop", timestamp: "2026-12-25T10:00:05.000Z", customType: "auto-continue-retry", content: "[retry 1]", display: false },
    { type: "message", id: "a1", timestamp: "2026-12-25T10:00:06.000Z", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }], timestamp: 5 } },
  ];

  const extracted = extractBranchMessages(branch, () => "[image]");
  assert.deepEqual(
    extracted.entries.map((e) => [e.kind, e.text]),
    [
      ["user", "hello"],
      ["user", "keep going"],
      ["talk", "done"],
    ],
  );

  // Verify splitBranchForRetry keeps non-ignored goal-continue inside unfinishedRun
  const split = splitBranchForRetry(branch);
  assert.equal(split.hasUnfinishedTask, true);
  assert.deepEqual(
    split.unfinishedRun.map((m) => [m.role, typeof m.content === "string" ? m.content : m.content[0]?.text]),
    [
      ["user", "hello"],
      ["user", "keep going"],
      ["assistant", "done"],
    ],
  );

  // Verify live run:
  //  1) `agent_before_settle` appends custom_message to getBranch() WITHOUT emitting message_end -> STILL appears!
  //  2) Subsequent toolCall + toolResult keep goal-continue IN PLACE (append-only, zero cache break)!
  //  3) `sendMessage` custom_message (emits message_end AND lands in getBranch()) -> ingested EXACTLY ONCE!
  const liveBranch = [];
  const handlers = new Map();
  optchatBranchMemory({
    on: (name, fn) => handlers.set(name, fn),
    registerTool: () => {},
    getActiveTools: () => [],
    setActiveTools: () => {},
    getThinkingLevel: () => "low",
  });
  const ctx = {
    model: { provider: "cliproxyapi", id: "gemini-helium-pool", contextWindow: 1048576, input: ["text"] },
    ui: { notify: () => {}, setWorkingMessage: () => {} },
    sessionManager: { getBranch: () => liveBranch },
    getSystemPrompt: () => "sys",
  };
  await handlers.get("before_agent_start")({}, ctx);
  const u1 = { role: "user", content: "earn", timestamp: 1 };
  const a1 = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "report" }], timestamp: 2 };
  await handlers.get("message_end")({ message: u1 }, ctx);
  await handlers.get("message_end")({ message: a1 }, ctx);
  liveBranch.push(
    { type: "message", id: "u1", timestamp: "2026-12-25T10:00:00.000Z", message: u1 },
    { type: "message", id: "a1", timestamp: "2026-12-25T10:00:01.000Z", message: a1 },
    // Committed by _commitBoundaryDrafts: NO message_end!
    { type: "custom_message", id: "gc1", timestamp: "2026-12-25T10:00:02.000Z", customType: "goal-continue", content: "Goal is still active", display: false },
  );

  const textOf = (m) => (typeof m.content === "string" ? m.content : (m.content || []).map((b) => b.text || "").join(" ")).replace(/^<chat>[\s\S]*?<\/chat>\s*/, "");
  const cw1 = await handlers.get("context_with_system")({ messages: [{ role: "system", content: "sys", timestamp: 0 }, u1, a1] }, ctx);
  assert.deepEqual(
    cw1.messages.slice(1).map((m) => [m.role, textOf(m).includes("Goal is still active") ? "goal-continue" : textOf(m).slice(0, 12)]),
    [
      ["user", "earn"],
      ["assistant", "report"],
      ["user", "goal-continue"],
    ],
  );

  // Next step inside the same run: toolCall + toolResult -> goal-continue MUST remain right where it was!
  const a2 = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: {} }], timestamp: 3 };
  const tr2 = { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: "ok" }], timestamp: 4 };
  await handlers.get("message_end")({ message: a2 }, ctx);
  await handlers.get("message_end")({ message: tr2 }, ctx);
  // Also simulate a sendMessage custom message that emits message_end AND is appended to getBranch()
  const cm2 = { role: "custom", customType: "ancu-completion-guard", content: "finish", display: false, timestamp: 5 };
  assert.equal(await handlers.get("message_end")({ message: cm2 }, ctx), undefined);
  liveBranch.push(
    { type: "message", id: "a2", timestamp: "2026-12-25T10:00:03.000Z", message: a2 },
    { type: "message", id: "tr2", timestamp: "2026-12-25T10:00:04.000Z", message: tr2 },
    { type: "custom_message", id: "cm2", timestamp: "2026-12-25T10:00:05.000Z", customType: "ancu-completion-guard", content: "finish", display: false },
  );

  const cw2 = await handlers.get("context_with_system")({ messages: [{ role: "system", content: "sys", timestamp: 0 }, u1, a1, a2, tr2, cm2] }, ctx);
  const seq2 = cw2.messages.slice(1).map((m) => [m.role, textOf(m).includes("Goal is still active") ? "goal-continue" : textOf(m).slice(0, 12)]);
  assert.equal(seq2.filter(([, t]) => t === "goal-continue").length, 1);
  assert.equal(seq2.filter(([, t]) => t === "finish").length, 1);
  // Exact prefix preserved: [u1, a1, goal-continue] is untouched before [a2, tr2, finish]
  assert.deepEqual(seq2.slice(0, 3), cw1.messages.slice(1).map((m) => [m.role, textOf(m).includes("Goal is still active") ? "goal-continue" : textOf(m).slice(0, 12)]));
  assert.equal(seq2[3][0], "assistant");
  assert.equal(seq2[4][0], "toolResult");
  assert.deepEqual(seq2[5], ["user", "finish"]);

  // Reloading from liveBranch must match the exact same sequence (100% cache hit on reload/GC)
  const reloaded = extractBranchMessages(liveBranch, () => "[image]");
  assert.deepEqual(
    reloaded.entries.map((e) => e.kind),
    ["user", "talk", "user", "tool", "echo", "user"],
  );
});

test("getSystemPromptFromMessages merges mid-session system deltas without dropping sections or toolsAdded", () => {
  const sys1 = {
    role: "system",
    content: "",
    sections: {
      preamble: "You are OptChat.",
      skills: "skills list",
      model: "<model>old</model>",
      cwd: "/etc/nixos",
    },
    toolsAdded: [
      { name: "bash", description: "run bash" },
      { name: "date", description: "get date" },
      { name: "zoom", description: "zoom memory" },
    ],
    timestamp: 100,
  };
  const user1 = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 101 };
  const sys2 = {
    role: "system",
    content: "",
    sections: {
      model: "<model>app</model>",
      skills: null,
    },
    toolsRemoved: [{ name: "date" }],
    toolsAdded: [{ name: "bash", description: "run bash v2" }],
    timestamp: 200,
  };

  // Single system message is returned untouched (reference equality)
  assert.equal(getSystemPromptFromMessages([sys1, user1], "fallback"), sys1);

  // Zero system messages falls back
  assert.deepEqual(getSystemPromptFromMessages([user1], "fallback"), {
    role: "system",
    content: "fallback",
    timestamp: 0,
  });

  // Multiple system messages merge sections (preserving order, deleting nulls) and tool deltas
  const merged = getSystemPromptFromMessages([sys1, user1, sys2], "fallback");
  assert.equal(merged.role, "system");
  assert.equal(merged.timestamp, 200);
  assert.deepEqual(Object.keys(merged.sections), ["preamble", "model", "cwd"]);
  assert.equal(merged.sections.preamble, "You are OptChat.");
  assert.equal(merged.sections.model, "<model>app</model>");
  assert.equal(merged.sections.cwd, "/etc/nixos");
  assert.deepEqual(merged.toolsAdded, [
    { name: "bash", description: "run bash v2" },
    { name: "zoom", description: "zoom memory" },
  ]);

  // Real-world model switch delta (only sections.model, no toolsAdded) keeps all initial tools & sections
  const switchOnly = { role: "system", content: "", sections: { model: "<model>app</model>" }, timestamp: 300 };
  const mergedSwitch = getSystemPromptFromMessages([sys1, user1, switchOnly], "fallback");
  assert.deepEqual(mergedSwitch.sections, {
    preamble: "You are OptChat.",
    skills: "skills list",
    model: "<model>app</model>",
    cwd: "/etc/nixos",
  });
  assert.deepEqual(
    mergedSwitch.toolsAdded.map((t) => t.name),
    ["bash", "date", "zoom"],
  );
});

test("session_start handler initializes branch state without throwing ReferenceError", async () => {
  const handlers = new Map();
  const branch = [
    { type: "message", id: "u1", timestamp: "2026-12-25T10:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 } },
    { type: "custom_message", id: "cm1", timestamp: "2026-12-25T10:00:01.000Z", customType: "goal-continue", content: "keep going", display: false },
  ];
  const pi = {
    on: (name, fn) => handlers.set(name, fn),
    registerTool: () => {},
    getThinkingLevel: () => "low",
    getActiveTools: () => [],
    setActiveTools: () => {},
    getAllTools: () => [],
  };
  const ctx = {
    model: { provider: "cliproxyapi", id: "gemini-helium-pool", contextWindow: 1048576, input: ["text"] },
    modelRegistry: {},
    sessionManager: { getBranch: () => branch },
    ui: { notify: () => {}, setWorkingMessage: () => {} },
    getSystemPrompt: () => "sys",
  };
  optchatBranchMemory(pi);
  assert.ok(handlers.has("session_start"));
  await handlers.get("session_start")({}, ctx);
});
