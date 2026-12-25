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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "optchat-gc-test-"));
const nm = path.join(tmp, "node_modules");
fs.mkdirSync(path.join(nm, "pi-optchat"), { recursive: true });
fs.mkdirSync(path.join(nm, "@earendil-works", "pi-ai"), { recursive: true });
fs.copyFileSync(path.join(OPTCHAT_DIR, "package.json"), path.join(nm, "pi-optchat", "package.json"));
fs.cpSync(path.join(OPTCHAT_DIR, "dist"), path.join(nm, "pi-optchat", "dist"), { recursive: true });
fs.symlinkSync(path.join(PCA_NM, "typebox"), path.join(nm, "typebox"));
fs.writeFileSync(path.join(nm, "@earendil-works", "pi-ai", "package.json"), '{"name":"@earendil-works/pi-ai","type":"module","exports":"./index.js"}\n');
fs.writeFileSync(path.join(nm, "@earendil-works", "pi-ai", "index.js"), "export const isRetryableAssistantError = () => false;\nexport const clampThinkingLevel = (_m, l) => l;\n");

fs.copyFileSync("/etc/nixos/pkgs/pi-stack/extensions/optchat-branch-memory/index.ts", path.join(tmp, "index.ts"));
fs.copyFileSync("/etc/nixos/pkgs/pi-stack/extensions/optchat-branch-memory/gc.mjs", path.join(tmp, "gc.mjs"));

const { Memory, VIEW } = await import(path.join(nm, "pi-optchat", "dist", "core", "index.js"));
const { MerkleTreeCache, MerkleBranchStore } = await import(path.join(tmp, "index.ts"));
const { runGc } = await import(path.join(tmp, "gc.mjs"));

const long = (t) => `${t}-payload `.repeat(80).trim();
const ts = "2026-12-22T10:00:00.000Z";

function writeSession(filePath, entries) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = [{ type: "session", version: 3, id: path.basename(filePath, ".jsonl"), timestamp: ts }];
  let prev = null;
  for (let i = 0; i < entries.length; i++) {
    const id = `e${i}`;
    lines.push({
      type: "message",
      id,
      parentId: prev,
      timestamp: ts,
      message: {
        role: entries[i].kind === "user" ? "user" : "assistant",
        content: entries[i].kind === "user" ? entries[i].text : [{ type: "text", text: entries[i].text }],
        timestamp: 1000 + i,
      },
    });
    prev = id;
  }
  fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

function listAllFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listAllFiles(full));
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

test("GC deletes orphaned chat nodes while keeping 100% of nodes shared with a surviving fork", async () => {
  const sessionsDir = path.join(tmp, "sessions");
  const cacheDir = path.join(tmp, "cache");
  const cache = new MerkleTreeCache(cacheDir);
  const compress = async (inp) => `S(${inp.part.l}:${inp.part.i}): ${inp.source.slice(0, 16)} ` + "x".repeat(260);

  const shared = [
    { kind: "user", text: long("SHARED0"), date: ts },
    { kind: "talk", text: long("SHARED1"), date: ts },
  ];
  const parentEntries = [...shared, { kind: "user", text: long("PARENT2"), date: ts }, { kind: "talk", text: long("PARENT3"), date: ts }];
  const forkEntries = [...shared, { kind: "user", text: long("FORK2"), date: ts }, { kind: "talk", text: long("FORK3"), date: ts }];

  // Populate cache for both parent and fork
  for (const list of [parentEntries, forkEntries]) {
    const store = new MerkleBranchStore(cache);
    const seeded = store.seed(list);
    const mem = new Memory({ store, saved: seeded.saved }, compress, () => {}, VIEW, 4);
    await mem.settle(undefined, "tree");
    mem.close();
  }

  const parentFile = path.join(sessionsDir, "parent.jsonl");
  const forkFile = path.join(sessionsDir, "fork.jsonl");
  writeSession(parentFile, parentEntries);
  writeSession(forkFile, forkEntries);

  // 1. Both alive: GC deletes 0 files
  const before = listAllFiles(cacheDir).length;
  assert.ok(before >= 10, `expected >=10 cached files, got ${before}`);
  const gcAllAlive = runGc({ sessionsDir, cacheDir, minAgeSeconds: 0 });
  assert.equal(gcAllAlive.deletedFiles, 0, "must delete nothing while both chats exist");

  // 2. Delete parent chat (fork survives): --dry-run deletes nothing
  fs.rmSync(parentFile);
  const dry = runGc({ sessionsDir, cacheDir, dryRun: true, minAgeSeconds: 0 });
  assert.ok(dry.deletedFiles > 0, "dry-run must detect orphaned parent tail");
  assert.equal(listAllFiles(cacheDir).length, before);

  // 3. Grace period protects recent files
  const graced = runGc({ sessionsDir, cacheDir, minAgeSeconds: 3600 });
  assert.equal(graced.deletedFiles, 0);
  assert.equal(graced.skippedRecent, dry.deletedFiles);

  // 4. Actual GC removes parent-only nodes & views, keeps 100% of fork + shared prefix!
  const swept = runGc({ sessionsDir, cacheDir, minAgeSeconds: 0 });
  assert.equal(swept.deletedFiles, dry.deletedFiles);
  assert.ok(listAllFiles(cacheDir).length < before);

  let forkRecomputeCalls = 0;
  const verifyStore = new MerkleBranchStore(cache);
  const verifySeed = verifyStore.seed(forkEntries);
  const verifyMem = new Memory(
    { store: verifyStore, saved: verifySeed.saved },
    async () => {
      forkRecomputeCalls++;
      return "SHOULD_NOT_BE_CALLED";
    },
    () => {},
    VIEW,
    4,
  );
  await verifyMem.settle(undefined, "tree");
  assert.equal(forkRecomputeCalls, 0, "surviving fork must still have 100% cache hit after parent deletion");
  verifyMem.close();

  // 5. Delete surviving fork too -> cache becomes completely empty
  fs.rmSync(forkFile);
  const emptySweep = runGc({ sessionsDir, cacheDir, minAgeSeconds: 0 });
  assert.ok(emptySweep.deletedFiles > 0);
  assert.equal(listAllFiles(cacheDir).length, 0, "all cache files must be gone when no sessions remain");
});


test("GC preserves 100% of live nodes in branches that contain context_edit omissions and sweeps only unreferenced nodes", async () => {
  const sessionsDir = path.join(tmp, "sessions-omit");
  const cacheDir = path.join(tmp, "cache-omit");
  const cache = new MerkleTreeCache(cacheDir);
  const compress = async (inp) => `O(${inp.part.l}:${inp.part.i}): ${inp.source.slice(0, 16)} ` + "y".repeat(260);

  // Build a branch where an assistant error message was omitted by a later context_edit
  // (plus a second fork WITHOUT the context_edit to verify per-branch isolation).
  const errRow = {
    type: "message",
    id: "err1",
    parentId: "u0",
    timestamp: ts,
    message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 429 quota", content: [], timestamp: 2001 },
  };
  const omitRows = [
    { type: "session", version: 3, id: "omit-chat", timestamp: ts },
    { type: "message", id: "u0", parentId: null, timestamp: ts, message: { role: "user", content: long("OMIT_U0"), timestamp: 2000 } },
    errRow,
    { type: "context_edit", id: "ed1", parentId: "err1", timestamp: ts, targetId: "err1", replacement: null },
    { type: "custom_message", id: "cm1", parentId: "ed1", timestamp: ts, customType: "auto-continue-retry", content: "[retry 1]", display: false },
    { type: "message", id: "a1", parentId: "cm1", timestamp: ts, message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: long("OMIT_A1") }], timestamp: 2002 } },
    { type: "message", id: "u2", parentId: "a1", timestamp: ts, message: { role: "user", content: long("OMIT_U2"), timestamp: 2003 } },
  ];
  // Populate cache using the REAL extractBranchMessages (matching optchat-branch-memory/index.ts)
  const { extractBranchMessages } = await import(path.join(tmp, "index.ts"));
  const extracted = extractBranchMessages(omitRows, () => "[image]");
  const store = new MerkleBranchStore(cache);
  const seeded = store.seed(extracted.entries);
  const mem = new Memory({ store, saved: seeded.saved }, compress, () => {}, VIEW, 4);
  await mem.settle(undefined, "tree");
  mem.close();

  // Also inject a genuinely orphaned node in the cache
  cache.putNode("deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef", "orphan", 6);

  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, "omit.jsonl"), omitRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

  const stats = runGc({ sessionsDir, cacheDir, minAgeSeconds: 0 });
  assert.equal(stats.deletedFiles, 1, `expected only the 1 orphan deleted, got ${JSON.stringify(stats)}`);

  // Verify 0 LLM calls needed when reloading the branch with context_edit
  let recompute = 0;
  const vStore = new MerkleBranchStore(cache);
  const vSeed = vStore.seed(extracted.entries);
  const vMem = new Memory(
    { store: vStore, saved: vSeed.saved },
    async () => { recompute++; return "SHOULD_NOT_RUN"; },
    () => {},
    VIEW,
    4,
  );
  await vMem.settle(undefined, "tree");
  vMem.close();
  assert.equal(recompute, 0, "branch with context_edit must keep 100% cache hit after GC");
});


test("GC keeps 100% of nodes in branches with unomitted error/aborted and non-ignored custom_message", async () => {
  const sessionsDir = path.join(tmp, "sessions-sym");
  const cacheDir = path.join(tmp, "cache-sym");
  const cache = new MerkleTreeCache(cacheDir);
  const compress = async (inp) => `M(${inp.part.l}:${inp.part.i}): ${inp.source.slice(0, 16)} ` + "z".repeat(260);
  const rows = [
    { type: "session", version: 3, id: "sym-chat", timestamp: ts },
    { type: "message", id: "u0", parentId: null, timestamp: ts, message: { role: "user", content: long("SYM_U0"), timestamp: 3000 } },
    { type: "message", id: "e_raw", parentId: "u0", timestamp: ts, message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 429", content: [], timestamp: 3001 } },
    { type: "message", id: "a_raw", parentId: "e_raw", timestamp: ts, message: { role: "assistant", stopReason: "aborted", errorMessage: "Request was aborted", content: [], timestamp: 3002 } },
    { type: "custom_message", id: "cm_keep", parentId: "a_raw", timestamp: ts, customType: "ancu-completion-guard", content: long("SYM_CM"), display: false },
    { type: "message", id: "a1", parentId: "cm_keep", timestamp: ts, message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: long("SYM_A1") }], timestamp: 3003 } },
  ];
  const { extractBranchMessages } = await import(path.join(tmp, "index.ts"));
  const extracted = extractBranchMessages(rows, () => "[image]");
  const store = new MerkleBranchStore(cache);
  const seeded = store.seed(extracted.entries);
  const mem = new Memory({ store, saved: seeded.saved }, compress, () => {}, VIEW, 4);
  await mem.settle(undefined, "tree");
  mem.close();

  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, "sym.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

  const stats = runGc({ sessionsDir, cacheDir, minAgeSeconds: 0 });
  assert.equal(stats.deletedFiles, 0, `expected 0 deleted files, got ${JSON.stringify(stats)}`);
});

test.after(() => {
  const walk = (d) => {
    fs.chmodSync(d, 0o755);
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else try { fs.chmodSync(f, 0o644); } catch {}
    }
  };
  try { walk(tmp); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});
