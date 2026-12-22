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
const { MerkleTreeCache, MerkleBranchStore, extractBranchMessages } = await import(extCopy);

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
