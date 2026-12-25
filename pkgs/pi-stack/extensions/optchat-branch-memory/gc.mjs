#!/usr/bin/env node
/**
 * optchat-cache-gc: Mark-and-sweep garbage collector for ~/.pi/agent/optchat-cache/.
 *
 * Reuses the exact `leafHash`, `mergeHash`, and `extractBranchMessages` logic from
 * `./index.ts` so reachable node/view/image keys can never drift from the extension.
 *
 * Safety properties:
 *  - Walks EVERY branch in EVERY `*.jsonl` under `$PI_CODING_AGENT_DIR/sessions/`
 *    (main chats, forks, Side chats, subagents).
 *  - If any chat is deleted while a fork/side-chat still exists, only unshared
 *    nodes/views/images are swept; the shared prefix stays intact.
 *  - Protects recently written files (`--min-age-seconds`, default 3600) so an
 *    in-flight turn can never have a freshly written cache entry swept before its
 *    `.jsonl` entry finishes flushing.
 *  - Aborts without deleting if any session file fails to read.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, isMime } from "pi-optchat/core";
import { computeImageId, extractBranchMessages, leafHash, mergeHash } from "./index.ts";

function collectJsonlFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collectJsonlFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}

function collectCacheFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collectCacheFiles(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

/**
 * Compute all reachable node hashes, view tip hashes, and image hashes across
 * every branch in a single session `.jsonl` file in O(nodes) via DFS.
 */
export function markSessionFile(filePath, reachable) {
  const raw = fs.readFileSync(filePath, "utf8");
  const rows = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // Tolerate a single truncated tail line if a session is actively writing
    }
  }

  const byId = new Map();
  const children = new Map();
  const roots = [];

  for (const row of rows) {
    if (!row || typeof row !== "object" || typeof row.id !== "string") continue;
    byId.set(row.id, row);
    const parentId = typeof row.parentId === "string" ? row.parentId : null;
    if (!parentId) {
      roots.push(row.id);
    } else {
      let arr = children.get(parentId);
      if (!arr) {
        arr = [];
        children.set(parentId, arr);
      }
      arr.push(row.id);
    }
  }

  // Also treat rows whose parentId is missing from this file as roots (e.g. truncated/forked header)
  for (const [id, row] of byId.entries()) {
    const parentId = typeof row.parentId === "string" ? row.parentId : null;
    if (parentId && !byId.has(parentId)) {
      roots.push(id);
    }
  }

  const imageRef = (image) => {
    const rawMime = image?.mimeType;
    const rawData = image?.data;
    if (rawMime && rawData && isMime(rawMime)) {
      const name = computeImageId(rawMime, decode(rawData));
      reachable.images.add(name);
      return `[image ${name}]`;
    }
    return "[image]";
  };

  // Iterative DFS maintaining the exact prefix-chained Merkle stack.
  // Each frame holds undo info for popping `entries` pushed by that node.
  const visited = new Set();
  const leafStack = []; // leafHash at index i
  const levelStacks = [[]]; // levelStacks[l][i]
  let chain = "root";

  const pushEntry = (kind, text) => {
    const prevChain = chain;
    const idx = leafStack.length;
    const h = leafHash(prevChain, kind, text);
    leafStack.push(h);
    chain = h;
    reachable.nodes.add(h);
    reachable.views.add(chain);

    if (!levelStacks[0]) levelStacks[0] = [];
    levelStacks[0][idx] = h;

    const addedLevels = [[0, idx]];
    let l = 0;
    let curIdx = idx;
    while (curIdx % 2 === 1) {
      const left = levelStacks[l][curIdx - 1];
      const right = levelStacks[l][curIdx];
      const parentIdx = (curIdx - 1) >> 1;
      const parentLevel = l + 1;
      const mh = mergeHash(left, right);
      if (!levelStacks[parentLevel]) levelStacks[parentLevel] = [];
      levelStacks[parentLevel][parentIdx] = mh;
      reachable.nodes.add(mh);
      addedLevels.push([parentLevel, parentIdx]);
      l = parentLevel;
      curIdx = parentIdx;
    }

    return { prevChain, addedLevels };
  };

  const popEntry = (undo) => {
    leafStack.pop();
    chain = undo.prevChain;
    for (const [l, i] of undo.addedLevels) {
      levelStacks[l].length = i;
    }
  };

  // Collect root-to-leaf branches and group them by their exact `context_edit`
  // omission set so DFS computes the exact same Merkle hashes as `extractBranchMessages(branch, ...)`.
  // Without this, passing `[row]` dropped every tombstone and caused GC to delete live cache nodes.
  const leaves = [];
  for (const id of byId.keys()) {
    const kids = children.get(id);
    if (!kids || kids.length === 0) leaves.push(id);
  }
  // Fallback for a degenerate cycle with no childless nodes.
  if (leaves.length === 0 && roots.length > 0) {
    leaves.push(...roots);
  }

  const groups = new Map(); // omissionKey -> { omitted: Set<string>, allowedIds: Set<string> }
  for (const leafId of leaves) {
    const pathIds = [];
    const omitted = new Set();
    const seen = new Set();
    let cur = leafId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const row = byId.get(cur);
      if (!row) break;
      pathIds.push(cur);
      if (row.type === "context_edit" && row.replacement === null && typeof row.targetId === "string") {
        omitted.add(row.targetId);
      }
      cur = typeof row.parentId === "string" ? row.parentId : null;
    }
    const key = omitted.size === 0 ? "" : [...omitted].sort().join("\0");
    let group = groups.get(key);
    if (!group) {
      group = { omitted, allowedIds: new Set() };
      groups.set(key, group);
    }
    for (const id of pathIds) group.allowedIds.add(id);
  }

  // Run one explicit-stack DFS per distinct omission set, restricted to branches sharing it.
  for (const { omitted, allowedIds } of groups.values()) {
    visited.clear();
    leafStack.length = 0;
    levelStacks.length = 1;
    levelStacks[0] = [];
    chain = "root";

    const groupRoots = roots.filter((id) => allowedIds.has(id));
    const work = groupRoots.map((id) => ({ id, exiting: false, undos: null }));
    while (work.length > 0) {
      const frame = work.pop();
      if (frame.exiting) {
        for (let i = frame.undos.length - 1; i >= 0; i--) {
          popEntry(frame.undos[i]);
        }
        visited.delete(frame.id);
        continue;
      }
      if (!allowedIds.has(frame.id) || visited.has(frame.id)) continue;
      const row = byId.get(frame.id);
      if (!row) continue;

      visited.add(frame.id);
      const { entries } = extractBranchMessages([row], imageRef, omitted);
      const undos = entries.map((e) => pushEntry(e.kind, e.text));
      work.push({ id: frame.id, exiting: true, undos });

      const kids = children.get(frame.id);
      if (kids) {
        for (let i = kids.length - 1; i >= 0; i--) {
          if (allowedIds.has(kids[i])) {
            work.push({ id: kids[i], exiting: false, undos: null });
          }
        }
      }
    }
  }
}

export function runGc({
  sessionsDir,
  cacheDir,
  dryRun = false,
  minAgeSeconds = 3600,
  nowMs = Date.now(),
}) {
  const reachable = {
    nodes: new Set(),
    views: new Set(),
    images: new Set(),
  };

  const sessionFiles = collectJsonlFiles(sessionsDir);
  for (const file of sessionFiles) {
    // Let read errors propagate so we never sweep based on an incomplete scan.
    markSessionFile(file, reachable);
  }

  const cutoffMs = nowMs - Math.max(0, minAgeSeconds) * 1000;
  const stats = {
    sessionFiles: sessionFiles.length,
    reachableNodes: reachable.nodes.size,
    reachableViews: reachable.views.size,
    reachableImages: reachable.images.size,
    deletedFiles: 0,
    deletedBytes: 0,
    keptFiles: 0,
    skippedRecent: 0,
  };

  const buckets = [
    { sub: "nodes", set: reachable.nodes, keyOf: (f) => path.basename(f, ".json") },
    { sub: "views", set: reachable.views, keyOf: (f) => path.basename(f, ".json") },
    { sub: "images", set: reachable.images, keyOf: (f) => path.basename(f, path.extname(f)) },
  ];

  for (const { sub, set, keyOf } of buckets) {
    const dir = path.join(cacheDir, sub);
    for (const file of collectCacheFiles(dir)) {
      const key = keyOf(file);
      if (set.has(key)) {
        stats.keptFiles++;
        continue;
      }
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (minAgeSeconds > 0 && st.mtimeMs > cutoffMs) {
        stats.skippedRecent++;
        continue;
      }
      stats.deletedFiles++;
      stats.deletedBytes += st.size;
      if (!dryRun) {
        fs.rmSync(file, { force: true });
      }
    }
  }

  return stats;
}

function parseArgs(argv) {
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  let sessionsDir = path.join(agentDir, "sessions");
  let cacheDir = path.join(agentDir, "optchat-cache");
  let dryRun = false;
  let minAgeSeconds = 3600;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") dryRun = true;
    else if (a === "--now") minAgeSeconds = 0;
    else if (a === "--min-age-seconds" && argv[i + 1]) minAgeSeconds = Number(argv[++i]);
    else if (a === "--sessions-dir" && argv[i + 1]) sessionsDir = argv[++i];
    else if (a === "--cache-dir" && argv[i + 1]) cacheDir = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log("Usage: optchat-cache-gc [--dry-run] [--now] [--min-age-seconds N] [--sessions-dir DIR] [--cache-dir DIR]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return { sessionsDir, cacheDir, dryRun, minAgeSeconds };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const stats = runGc(opts);
  const verb = opts.dryRun ? "Would delete" : "Deleted";
  console.log(
    `[optchat-cache-gc] Scanned ${stats.sessionFiles} session(s); ` +
      `reachable: ${stats.reachableNodes} nodes, ${stats.reachableViews} views, ${stats.reachableImages} images. ` +
      `${verb} ${stats.deletedFiles} file(s) (${stats.deletedBytes} bytes); kept ${stats.keptFiles}, skipped recent ${stats.skippedRecent}.`,
  );
}
