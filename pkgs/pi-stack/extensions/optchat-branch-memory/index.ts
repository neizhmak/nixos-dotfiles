/**
 * optchat-branch-memory: Canonical OptChat summary-tree memory on top of native
 * Pi / pi-web branching sessions (*.jsonl).
 *
 * Uses `pi-optchat/core` directly for:
 *  - Memory (VIEW = 128 KB sawtooth binary summary tree)
 *  - zoom / date / search tools
 *  - Canonical VIEW_DOC / CONTINUITY / SEARCH_DOC / COMPACT / TURN_REFRESHED prompts
 *  - createCompressor, boundedMessage, logMessage, withView, refreshPoint, refreshedRun
 *
 * Unlike full `pi-optchat`, it NEVER blocks /new, /resume, /fork, /clone,
 * Edit-from-here, or pi-web Side chat (btw). Instead, each branch builds its
 * 0-indexed `entries` list from `ctx.sessionManager.getBranch()` and shares
 * summarized nodes through a content-addressed Merkle-tree disk cache under
 * `$PI_CODING_AGENT_DIR/optchat-cache/`.
 *
 * Result:
 *  - Fork / Side chat (btw) -> 100% cache hit, 0 compactor LLM calls for shared history
 *  - Edit from here         -> prefix hits cache, only edited tail is summarized
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { clampThinkingLevel, isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  ACCEPTED_BYTES,
  CONTINUITY,
  Memory,
  SEARCH_DOC,
  TURN_REFRESHED,
  VIEW,
  VIEW_DOC,
  allowSearch,
  boundedMessage,
  cachePayload,
  completedExchange,
  createCompressor,
  decode,
  isMime,
  memoryTools,
  refreshBudget,
  refreshPoint,
  refreshedRun,
  said,
  searchTool,
  textContent,
  withView,
  type AnyMessage,
  type Entry,
  type ImageContent,
  type Kind,
  type Mime,
  type Part,
  type Saved,
  type Store,
  type Summary,
} from "pi-optchat/core";

export interface BranchMemoryConfig {
  enabled: boolean;
  compactor?: {
    provider?: string;
    model?: string;
    thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  };
  previousExchange: boolean;
  previousExchangeKB: number;
  memorySearch: boolean;
  summaryAcceptBytes: number;
  jobs: number;
  refreshAt: number;
  syncCompaction: boolean;
  cacheDir?: string;
}

const DEFAULT_CONFIG: BranchMemoryConfig = {
  enabled: true,
  compactor: { thinking: "low" },
  previousExchange: true,
  previousExchangeKB: 16,
  memorySearch: false,
  summaryAcceptBytes: ACCEPTED_BYTES,
  jobs: 8,
  refreshAt: 0.3,
  syncCompaction: false,
};

const BRANCH_MASTER = `You are OptChat, an AI agent that works for one user with persistent summary-tree memory.
Each turn starts with the view below, followed by the user's new message.

Do the user's tasks yourself (or delegate to available subagents when it makes sense and when the user asks for them), with your tools, following the user's instructions at the end of this prompt: who they are, how their files are organized and how they want work done.`;

const IGNORED_CUSTOM_TYPES = new Set([
  "pi-web:side-boundary",
  "pi-web:tool-selection",
  "optchat.profile",
  "optchat.run",
  "auto-continue-retry",
]);

function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function loadConfig(): BranchMemoryConfig {
  const file = process.env.OPTCHAT_MEMORY_CONFIG || join(agentDir(), "optchat-memory.json");
  if (!existsSync(file)) return { ...DEFAULT_CONFIG };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<BranchMemoryConfig>;
    return {
      enabled: raw.enabled !== false,
      compactor:
        raw.compactor && typeof raw.compactor === "object"
          ? {
              ...(typeof raw.compactor.provider === "string" && raw.compactor.provider.trim()
                ? { provider: raw.compactor.provider.trim() }
                : {}),
              ...(typeof raw.compactor.model === "string" && raw.compactor.model.trim()
                ? { model: raw.compactor.model.trim() }
                : {}),
              ...(typeof raw.compactor.thinking === "string"
                ? { thinking: raw.compactor.thinking }
                : { thinking: DEFAULT_CONFIG.compactor?.thinking }),
            }
          : DEFAULT_CONFIG.compactor,
      previousExchange: raw.previousExchange ?? DEFAULT_CONFIG.previousExchange,
      previousExchangeKB:
        typeof raw.previousExchangeKB === "number" && raw.previousExchangeKB > 0
          ? raw.previousExchangeKB
          : DEFAULT_CONFIG.previousExchangeKB,
      memorySearch: raw.memorySearch ?? DEFAULT_CONFIG.memorySearch,
      summaryAcceptBytes:
        typeof raw.summaryAcceptBytes === "number" && raw.summaryAcceptBytes >= 512
          ? raw.summaryAcceptBytes
          : DEFAULT_CONFIG.summaryAcceptBytes,
      jobs:
        typeof raw.jobs === "number" && raw.jobs >= 1 && raw.jobs <= 64
          ? Math.floor(raw.jobs)
          : DEFAULT_CONFIG.jobs,
      refreshAt:
        typeof raw.refreshAt === "number" && raw.refreshAt >= 0 && raw.refreshAt <= 0.9
          ? raw.refreshAt
          : DEFAULT_CONFIG.refreshAt,
      syncCompaction: raw.syncCompaction !== false,
      cacheDir: typeof raw.cacheDir === "string" && raw.cacheDir.trim() ? raw.cacheDir.trim() : undefined,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function sha256(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function atomicWrite(file: string, content: string | Uint8Array): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, file);
}

const MIME_EXT: Record<Mime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

const EXT_MIME = new Map<string, Mime>(
  (Object.entries(MIME_EXT) as [Mime, string][]).map(([m, e]) => [e, m]),
);

/**
 * Content-addressed Merkle cache shared across all chats, branches, forks,
 * side chats (btw), and subagents.
 */
export class MerkleTreeCache {
  readonly nodesDir: string;
  readonly imagesDir: string;
  readonly viewsDir: string;

  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.nodesDir = join(rootDir, "nodes");
    this.imagesDir = join(rootDir, "images");
    this.viewsDir = join(rootDir, "views");
  }

  private nodePath(hash: string): string {
    return join(this.nodesDir, hash.slice(0, 2), `${hash}.json`);
  }

  getNode(hash: string): { text: string; size: number } | undefined {
    const file = this.nodePath(hash);
    if (!existsSync(file)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { text?: unknown; size?: unknown };
      if (typeof parsed.text === "string" && typeof parsed.size === "number" && Number.isSafeInteger(parsed.size)) {
        return { text: parsed.text, size: parsed.size };
      }
    } catch {}
    return undefined;
  }

  putNode(hash: string, text: string, size: number): void {
    atomicWrite(this.nodePath(hash), JSON.stringify({ text, size }));
  }

  getView(tipHash: string): string | undefined {
    const file = join(this.viewsDir, `${tipHash.slice(0, 2)}`, `${tipHash}.json`);
    if (!existsSync(file)) return undefined;
    try {
      return readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  }

  putView(tipHash: string, view: string): void {
    const file = join(this.viewsDir, `${tipHash.slice(0, 2)}`, `${tipHash}.json`);
    atomicWrite(file, view);
  }

  putImage(name: string, mimeType: Mime, data: Uint8Array): void {
    const ext = MIME_EXT[mimeType];
    if (!ext) return;
    const file = join(this.imagesDir, `${name}.${ext}`);
    if (existsSync(file)) return;
    atomicWrite(file, data);
  }

  getImage(name: string): { mimeType: Mime; data: Uint8Array } | undefined {
    for (const [ext, mimeType] of EXT_MIME.entries()) {
      const file = join(this.imagesDir, `${name}.${ext}`);
      if (existsSync(file)) {
        try {
          return { mimeType, data: readFileSync(file) };
        } catch {}
      }
    }
    return undefined;
  }
}

export function leafHash(prevChain: string, kind: Kind, text: string): string {
  // Chain each leaf hash onto its exact prefix so:
  // - shared prefixes (fork, side chat, edit-from-here, tree switches) still hit 100%
  // - identical messages appearing under different histories never share cross-context summaries
  return sha256(`leaf\0${prevChain}\0${kind}\0${text}`);
}

export function mergeHash(left: string, right: string): string {
  return sha256(`merge\0${left}\0${right}`);
}

/**
 * In-memory `Store` backed by a MerkleTreeCache. Rebuilt cleanly from the active
 * branch on every branch switch/edit/fork/side-chat so `Memory` always sees a
 * contiguous 0..N-1 log and reuses every cached prefix summary node.
 */
export class MerkleBranchStore implements Store {
  private readonly entries: Entry[] = [];
  private readonly summaries = new Map<string, { text: string; size: number }>();
  private readonly levelHashes: string[][] = [[]]; // levelHashes[l][i]
  private initialTree: Summary[] = [];
  private initialView: string | undefined;
  private chain = "root";

  private readonly cache: MerkleTreeCache;

  constructor(cache: MerkleTreeCache) {
    this.cache = cache;
  }

  private nodeKey(l: number, i: number): string {
    return `${l}:${i}`;
  }

  private computeHash(l: number, i: number): string | undefined {
    const row = this.levelHashes[l];
    if (row && row[i]) return row[i];
    if (l === 0) return undefined;
    const left = this.computeHash(l - 1, 2 * i);
    const right = this.computeHash(l - 1, 2 * i + 1);
    if (!left || !right) return undefined;
    const h = mergeHash(left, right);
    if (!this.levelHashes[l]) this.levelHashes[l] = [];
    this.levelHashes[l][i] = h;
    return h;
  }

  /**
   * Seed initial entries before instantiating `Memory`.
   * Preloads every matching summary node from `MerkleTreeCache` so shared prefixes
   * across forks, side chats (btw), and edited branches require 0 LLM calls.
   */
  seed(rawEntries: { kind: Kind; text: string; date: string }[]): { saved: Saved; tipHash: string } {
    this.entries.length = 0;
    this.summaries.clear();
    this.levelHashes.length = 0;
    this.levelHashes.push([]);
    this.initialTree = [];

    let prevChain = "root";
    for (let i = 0; i < rawEntries.length; i++) {
      const r = rawEntries[i];
      const entry: Entry = { i, kind: r.kind, text: r.text, date: r.date };
      this.entries.push(entry);
      const h = leafHash(prevChain, entry.kind, entry.text);
      this.levelHashes[0][i] = h;
      prevChain = h;
    }
    this.chain = prevChain;

    // Load cached leaves (l = 0) and bottom-up merges (l = 1..maxL)
    const count = this.entries.length;
    for (let l = 0; (1 << l) <= count; l++) {
      const pairs = Math.floor(count / (1 << l));
      for (let i = 0; i < pairs; i++) {
        const h = this.computeHash(l, i);
        if (!h) continue;
        const cached = this.cache.getNode(h);
        if (!cached) continue;
        this.summaries.set(this.nodeKey(l, i), cached);
        this.initialTree.push({ l, i, text: cached.text, size: cached.size });
      }
    }

    const tipHash = prevChain;
    // Only reuse saved view if all referenced leaves/nodes are still valid
    this.initialView = count > 0 ? this.cache.getView(tipHash) : undefined;
    return {
      saved: {
        entries: [...this.entries],
        tree: [...this.initialTree],
        ...(this.initialView !== undefined ? { view: this.initialView } : {}),
      },
      tipHash,
    };
  }

  private tipHash(): string {
    return this.chain;
  }

  load(): Saved {
    return {
      entries: [...this.entries],
      tree: [...this.initialTree],
      ...(this.initialView !== undefined ? { view: this.initialView } : {}),
    };
  }

  text(i: number): string {
    return this.entries[i]?.text ?? "";
  }

  summary(part: Part): string {
    return this.summaries.get(this.nodeKey(part.l, part.i))?.text ?? "";
  }

  append(entry: Entry): undefined {
    if (entry.i !== this.entries.length) {
      throw new Error(`Non-contiguous branch entry ${entry.i}, expected ${this.entries.length}`);
    }
    this.entries.push(entry);
    const h = leafHash(this.chain, entry.kind, entry.text);
    this.levelHashes[0][entry.i] = h;
    this.chain = h;
  }

  appendNode(node: Summary): undefined {
    this.summaries.set(this.nodeKey(node.l, node.i), { text: node.text, size: node.size });
    const h = this.computeHash(node.l, node.i);
    if (h) {
      this.cache.putNode(h, node.text, node.size);
    }
  }

  saveView(view: string): undefined {
    if (this.entries.length > 0) {
      this.cache.putView(this.tipHash(), view);
    }
  }

  putImage(name: string, mimeType: Mime, data: Uint8Array): undefined {
    this.cache.putImage(name, mimeType, data);
  }

  image(name: string): { mimeType: Mime; data: Uint8Array } | undefined {
    return this.cache.getImage(name);
  }
}

export function computeImageId(mimeType: string, bytes: Uint8Array): string {
  return createHash("sha256").update(mimeType).update("\0").update(bytes).digest("hex").slice(0, 16);
}

function imageRefFor(cache: MerkleTreeCache): (image: ImageContent) => string {
  return (image: ImageContent) => {
    const rawMime = (image as { mimeType?: string }).mimeType;
    const rawData = (image as { data?: string }).data;
    if (rawMime && rawData && isMime(rawMime)) {
      const bytes = decode(rawData);
      const name = computeImageId(rawMime, bytes);
      cache.putImage(name, rawMime, bytes);
      return `[image ${name}]`;
    }
    return "[image]";
  };
}

function omittedEntryIds(branch: readonly SessionEntry[]): Set<string> {
  const omitted = new Set<string>();
  for (const row of branch) {
    if (row.type === "context_edit" && row.replacement === null && typeof row.targetId === "string") {
      omitted.add(row.targetId);
    }
  }
  return omitted;
}

/**
 * Strict semi-synchronous wait: blocks ONLY until every node in `mem.view`
 * has a real summary (`mem.ready === true`), never releasing on `stalled`
 * (so `(not summarized yet: zoom it)` placeholders never leak into context),
 * while allowing merges and nodes outside `view` to keep running asynchronously.
 */
export async function waitForViewReady(mem: Memory, signal?: AbortSignal): Promise<void> {
  while (!mem.ready) {
    if (signal?.aborted) throw new Error("Memory wait cancelled.");
    await mem.settle(signal, "turn");
    if (mem.ready) return;
    // `settle(..., "turn")` returned because `mem` stalled (all pending summaries failed
    // and are waiting for retry). Wait for the next state change or abort without busy-looping.
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("Memory wait cancelled."));
        return;
      }
      let unsub = () => {};
      const cleanup = () => {
        unsub();
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("Memory wait cancelled."));
      };
      unsub = mem.onChange(() => {
        cleanup();
        resolve();
      });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export function extractBranchMessages(
  branch: readonly SessionEntry[],
  imageRef: (image: ImageContent) => string,
  omittedIds?: ReadonlySet<string>,
): { messages: AnyMessage[]; entries: { kind: Kind; text: string; date: string }[]; fingerprint: string } {
  const messages: AnyMessage[] = [];
  const entries: { kind: Kind; text: string; date: string }[] = [];
  const ids: string[] = [];
  const omitted = omittedIds ?? omittedEntryIds(branch);

  for (const row of branch) {
    if (typeof (row as any).id === "string" && omitted.has((row as any).id)) continue;
    if (row.type === "message") {
      const msg = row.message as AnyMessage;
      if (!msg || msg.role === "system" || isSkippedAssistantMessage(msg)) continue;
      const bounded = boundedMessage(msg);
      messages.push(bounded);
      ids.push(row.id);
      const date = row.timestamp || new Date(bounded.timestamp || Date.now()).toISOString();
      for (const [kind, text] of said(bounded, { imageRef })) {
        entries.push({ kind, text, date });
      }
    } else if (row.type === "custom_message") {
      if (IGNORED_CUSTOM_TYPES.has(row.customType)) continue;
      const msg = normalizeCustomMessage(row.content, row.timestamp);
      messages.push(msg);
      ids.push(row.id);
      const date = row.timestamp || new Date(msg.timestamp).toISOString();
      for (const [kind, text] of said(msg, { imageRef })) {
        entries.push({ kind, text, date });
      }
    }
  }

  return {
    messages,
    entries,
    fingerprint: sha256(ids.join("\0") + `\0#${entries.length}`),
  };
}

export function computePreviousExchange(
  branch: readonly SessionEntry[],
  limitBytes: number,
  imageRef: (image: ImageContent) => string,
  omittedIds?: ReadonlySet<string>,
): AnyMessage[] {
  // Collect the most recent completed user -> ... -> assistant text exchange.
  const msgs: AnyMessage[] = [];
  const omitted = omittedIds ?? omittedEntryIds(branch);
  for (const row of branch) {
    if (typeof (row as any).id === "string" && omitted.has((row as any).id)) continue;
    if (row.type === "message") {
      const msg = row.message as AnyMessage;
      if (msg && msg.role !== "system" && !isSkippedAssistantMessage(msg)) msgs.push(msg);
    } else if (row.type === "custom_message" && !IGNORED_CUSTOM_TYPES.has(row.customType)) {
      msgs.push(normalizeCustomMessage(row.content, row.timestamp));
    }
  }
  const ex = completedExchange(msgs, imageRef);
  const bytes = ex.reduce((sum, m) => sum + Buffer.byteLength(textContent(m.content), "utf8"), 0);
  return bytes <= limitBytes ? ex : [];
}

export function isRetryStartEvent(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const e = event as Record<string, any>;
  return (
    e.messageType === "custom" &&
    e.message?.role === "custom" &&
    e.message?.customType === "auto-continue-retry"
  );
}

/**
 * Split a session branch for `/retry` so OptChat sees the exact same state it
 * would have seen if the permanent error had never occurred:
 *   - `historyBranch`: all entries strictly before the current unfinished user task
 *   - `unfinishedRun`: bounded messages from the start of the unfinished user task onward
 *   - `omitted`: `context_edit` tombstones computed from the FULL branch
 *
 * Returns `hasUnfinishedTask: false` when there is no non-omitted user message
 * in the branch (caller falls back to normal branch loading).
 */
export function splitBranchForRetry(branch: readonly SessionEntry[]): {
  historyBranch: readonly SessionEntry[];
  unfinishedRun: AnyMessage[];
  omitted: Set<string>;
  hasUnfinishedTask: boolean;
} {
  const omitted = omittedEntryIds(branch);

  // Locate the last non-omitted user message row (fallback to non-ignored custom_message).
  let lastUserRowIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const row = branch[i];
    if (typeof (row as any).id === "string" && omitted.has((row as any).id)) continue;
    if (row.type === "message" && row.message?.role === "user") {
      lastUserRowIdx = i;
      break;
    }
  }
  if (lastUserRowIdx < 0) {
    for (let i = branch.length - 1; i >= 0; i--) {
      const row = branch[i];
      if (typeof (row as any).id === "string" && omitted.has((row as any).id)) continue;
      if (row.type === "custom_message" && !IGNORED_CUSTOM_TYPES.has(row.customType)) {
        lastUserRowIdx = i;
        break;
      }
    }
  }

  if (lastUserRowIdx < 0) {
    return { historyBranch: branch, unfinishedRun: [], omitted, hasUnfinishedTask: false };
  }

  // Keep any contiguous leading user messages belonging to the same task verbatim,
  // matching `taskOf(run)` in pi-optchat.
  let taskStartRowIdx = lastUserRowIdx;
  for (let i = lastUserRowIdx - 1; i >= 0; i--) {
    const row = branch[i];
    if (typeof (row as any).id === "string" && omitted.has((row as any).id)) continue;
    if (row.type === "message") {
      const role = row.message?.role;
      if (role === "system") continue;
      if (role === "user") {
        taskStartRowIdx = i;
        continue;
      }
      break;
    }
    if (row.type === "custom_message" && !IGNORED_CUSTOM_TYPES.has(row.customType)) {
      break;
    }
  }

  const unfinishedRun: AnyMessage[] = [];
  for (let i = taskStartRowIdx; i < branch.length; i++) {
    const row = branch[i];
    if (typeof (row as any).id === "string" && omitted.has((row as any).id)) continue;
    if (row.type === "message") {
      const msg = row.message as AnyMessage;
      if (!msg || msg.role === "system" || isSkippedAssistantMessage(msg)) continue;
      unfinishedRun.push(boundedMessage(msg));
    } else if (row.type === "custom_message" && !IGNORED_CUSTOM_TYPES.has(row.customType)) {
      unfinishedRun.push(normalizeCustomMessage(row.content, row.timestamp));
    }
  }

  return {
    historyBranch: branch.slice(0, taskStartRowIdx),
    unfinishedRun,
    omitted,
    hasUnfinishedTask: unfinishedRun.some((m) => m.role === "user"),
  };
}

function isEmptyAssistantContent(content: unknown): boolean {
  if (typeof content === "string") return content.trim().length === 0;
  if (!Array.isArray(content)) return true;
  return content.every((block: any) => {
    if (!block || typeof block !== "object") return true;
    if (block.type === "toolCall") return false;
    if (block.type === "text") return typeof block.text !== "string" || block.text.trim().length === 0;
    if (block.type === "thinking") return typeof block.thinking !== "string" || block.thinking.trim().length === 0;
    return false;
  });
}

export function isSkippedAssistantMessage(msg: any): boolean {
  if (!msg || msg.role !== "assistant") return false;
  if (msg.stopReason === "error" || msg.stopReason === "aborted") {
    return true;
  }
  return msg.stopReason === "stop" && isEmptyAssistantContent(msg.content);
}

export function normalizeCustomMessage(content: unknown, rawTimestamp?: number | string): AnyMessage {
  const ts =
    typeof rawTimestamp === "number" && Number.isFinite(rawTimestamp)
      ? rawTimestamp
      : (typeof rawTimestamp === "string" ? Date.parse(rawTimestamp) : NaN) || Date.now();
  return {
    role: "user",
    timestamp: ts,
    content: content as string,
  };
}

function extractSystemText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b: any) => b && b.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("");
}

/**
 * Merge all `role: "system"` transcript entries in order into a single head message.
 * Pi emits partial delta system messages mid-session (e.g. only `sections: { model }`
 * after a model switch, without `preamble`/`skills`/`cwd` or `toolsAdded`). Taking only
 * the last system message drops all previously added tools and instructions.
 */
export function getSystemPromptFromMessages(canonical: readonly AnyMessage[], fallback: string): AnyMessage {
  const sysMsgs = canonical.filter((m): m is AnyMessage => Boolean(m) && m.role === "system");
  if (sysMsgs.length === 0) {
    return { role: "system", content: fallback, timestamp: 0 };
  }
  if (sysMsgs.length === 1) {
    return sysMsgs[0];
  }

  const contentParts: string[] = [];
  const sections = new Map<string, string>();
  const toolsMap = new Map<string, any>();
  let hasSections = false;
  let timestamp = 0;

  for (const raw of sysMsgs) {
    const msg = raw as any;
    const text = extractSystemText(msg.content);
    if (text.trim()) {
      contentParts.push(text);
    }
    if (msg.sections && typeof msg.sections === "object") {
      hasSections = true;
      for (const [k, v] of Object.entries(msg.sections)) {
        if (v === null || v === undefined) {
          sections.delete(k);
        } else if (typeof v === "string") {
          sections.set(k, v);
        }
      }
    }
    if (Array.isArray(msg.toolsRemoved)) {
      for (const t of msg.toolsRemoved) {
        const name = typeof t === "string" ? t : t?.name;
        if (typeof name === "string") toolsMap.delete(name);
      }
    }
    if (Array.isArray(msg.toolsAdded)) {
      for (const t of msg.toolsAdded) {
        if (t && typeof t === "object" && typeof t.name === "string") {
          toolsMap.set(t.name, t);
        }
      }
    }
    if (typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)) {
      timestamp = msg.timestamp;
    }
  }

  const merged: Record<string, any> = {
    role: "system",
    content: contentParts.join("\n\n"),
    timestamp,
  };
  if (hasSections && sections.size > 0) {
    merged.sections = Object.fromEntries(sections);
  }
  if (toolsMap.size > 0) {
    merged.toolsAdded = [...toolsMap.values()];
  }
  return merged as AnyMessage;
}

function isBranchMemoryDisabledForCwd(): boolean {
  return process.env.OPTCHAT_BRANCH_MEMORY === "0" || process.env.OPTCHAT_BRANCH_MEMORY === "false";
}

export default function optchatBranchMemory(pi: ExtensionAPI) {
  if (isBranchMemoryDisabledForCwd()) return;

  const cfg = loadConfig();
  if (!cfg.enabled) return;

  const cacheRoot = cfg.cacheDir || join(agentDir(), "optchat-cache");
  const cache = new MerkleTreeCache(cacheRoot);
  const imageRef = imageRefFor(cache);

  let memory: Memory | undefined;
  let currentFingerprint = "";
  let currentCtx: ExtensionContext | undefined;
  let liveModel: ExtensionContext["model"] = undefined;
  let liveThinkingLevel: string | undefined = undefined;
  let run: AnyMessage[] = [];
  let keep = 0;
  let logged = 0;
  let view: string | undefined;
  let previous: AnyMessage[] = [];
  let inRun = false;
  const seenCustomIds = new Set<string>();

  function seedSeenCustomIds(branch: readonly SessionEntry[]): void {
    seenCustomIds.clear();
    for (const row of branch) {
      if (row.type === "custom_message" && typeof (row as any).id === "string") {
        seenCustomIds.add((row as any).id);
      }
    }
  }

  /**
   * Single source of truth for custom messages (`sendMessage` AND `agent_before_settle`
   * boundary drafts, which do NOT emit `message_end`). Appends every newly persisted,
   * non-omitted, non-ignored `custom_message` from `getBranch()` to `run[]` exactly once.
   */
  function syncNewCustomMessages(branch: readonly SessionEntry[]): void {
    const omitted = omittedEntryIds(branch);
    for (const row of branch) {
      if (row.type !== "custom_message") continue;
      const id = (row as any).id;
      if (typeof id !== "string" || seenCustomIds.has(id)) continue;
      seenCustomIds.add(id);
      if (omitted.has(id) || IGNORED_CUSTOM_TYPES.has(row.customType)) continue;
      run.push(normalizeCustomMessage(row.content, row.timestamp));
    }
  }

  function captureMainSelection(ctx: ExtensionContext): void {
    if (ctx.model) liveModel = ctx.model;
    try {
      const level = pi.getThinkingLevel();
      if (level) liveThinkingLevel = level;
    } catch {}
  }

  const resolveCompactor = () => {
    const ctx = currentCtx;
    if (!ctx) throw new Error("OptChat branch memory has no active ExtensionContext.");
    captureMainSelection(ctx);
    const desired = cfg.compactor;
    const hasExplicitModel = Boolean(desired?.provider && desired?.model);
    const explicit = hasExplicitModel ? ctx.modelRegistry.find(desired!.provider!, desired!.model!) : undefined;
    if (hasExplicitModel && !explicit) {
      throw new Error(`Compactor model unavailable: ${desired!.provider}/${desired!.model}.`);
    }
    const model = explicit ?? ctx.model ?? liveModel;
    if (!model) {
      throw new Error("No active model available for OptChat compactor.");
    }
    const rawLevel = (desired?.thinking ?? liveThinkingLevel ?? "off") as Parameters<typeof clampThinkingLevel>[1];
    const clamped = clampThinkingLevel(model, rawLevel);
    return {
      model,
      reasoning: clamped === "off" ? undefined : clamped,
      stream: (m: Parameters<typeof ctx.modelRegistry.streamSimple>[0], c: Parameters<typeof ctx.modelRegistry.streamSimple>[1], o: Parameters<typeof ctx.modelRegistry.streamSimple>[2]) =>
        ctx.modelRegistry.streamSimple(m, c, o),
    };
  };

  const compressor = createCompressor({
    model: resolveCompactor,
    retryable: isRetryableAssistantError,
    accepted: () => cfg.summaryAcceptBytes,
  });

  function ensureMemory(
    branch: readonly SessionEntry[],
    force = false,
    omittedIds?: ReadonlySet<string>,
  ): Memory {
    const extracted = extractBranchMessages(branch, imageRef, omittedIds);
    if (!force && memory && currentFingerprint === extracted.fingerprint) {
      return memory;
    }
    memory?.close?.();
    const store = new MerkleBranchStore(cache);
    const { saved } = store.seed(extracted.entries);
    memory = new Memory({ store, saved }, compressor, (msg) => {
      currentCtx?.ui.notify(`OptChat memory: ${msg}`, "warning");
    }, VIEW, cfg.jobs);
    currentFingerprint = extracted.fingerprint;
    return memory;
  }

  function flushRunIntoMemory(mem: Memory): void {
    while (logged < run.length) {
      const m = run[logged++];
      for (const [kind, text] of said(m, { imageRef })) {
        mem.append(kind, text);
      }
    }
  }

  function syncSearchTool(): void {
    const active = pi.getActiveTools();
    const has = active.includes("search");
    if (cfg.memorySearch && !has) {
      pi.setActiveTools([...active, "search"]);
    } else if (!cfg.memorySearch && has) {
      pi.setActiveTools(active.filter((t) => t !== "search"));
    }
  }

  function resetRunState(ctx: ExtensionContext): void {
    currentCtx = ctx;
    captureMainSelection(ctx);
    memory?.close?.();
    memory = undefined;
    currentFingerprint = "";
    run = [];
    keep = 0;
    logged = 0;
    view = undefined;
    previous = [];
    inRun = false;
    seenCustomIds.clear();
  }

  pi.on("session_start", async (_event, ctx) => {
    resetRunState(ctx);
    const branch = ctx.sessionManager.getBranch();
    seedSeenCustomIds(branch);
    syncSearchTool();
    ensureMemory(branch, true);
  });

  pi.on("model_select", (event, ctx) => {
    currentCtx = ctx;
    if (event.model) liveModel = event.model;
    captureMainSelection(ctx);
  });

  pi.on("thinking_level_select", (event, ctx) => {
    currentCtx = ctx;
    if (event.thinkingLevel) liveThinkingLevel = event.thinkingLevel;
  });

  pi.on("session_shutdown", () => {
    memory?.close?.();
    memory = undefined;
  });

  // Never block /new, /resume, /fork, /clone, Edit from here, or Side chat!
  pi.on("before_agent_start", async (event, ctx) => {
    currentCtx = ctx;
    captureMainSelection(ctx);
    inRun = true;
    run = [];
    keep = 0;
    logged = 0;
    view = undefined;

    const branch = ctx.sessionManager.getBranch();
    if (isRetryStartEvent(event)) {
      const split = splitBranchForRetry(branch);
      if (split.hasUnfinishedTask) {
        previous = cfg.previousExchange
          ? computePreviousExchange(split.historyBranch, cfg.previousExchangeKB * 1000, imageRef, split.omitted)
          : [];
        run = split.unfinishedRun;
        ensureMemory(split.historyBranch, false, split.omitted);
      } else {
        previous = cfg.previousExchange
          ? computePreviousExchange(branch, cfg.previousExchangeKB * 1000, imageRef)
          : [];
        ensureMemory(branch, false);
      }
    } else {
      previous = cfg.previousExchange
        ? computePreviousExchange(branch, cfg.previousExchangeKB * 1000, imageRef)
        : [];

      // Capture exact history BEFORE the new user message lands in getBranch().
      ensureMemory(branch, false);
    }
    syncSearchTool();

    if (event.systemPromptOptions) {
      event.systemPromptOptions.customPrompt = allowSearch(
        `${BRANCH_MASTER}\n\n${VIEW_DOC}${cfg.previousExchange ? CONTINUITY : ""}${cfg.memorySearch ? SEARCH_DOC : ""}`,
        cfg.memorySearch,
      );
    }
  });

  pi.on("message_end", async (event, ctx) => {
    currentCtx = ctx;
    if (!inRun) return;
    const rawMsg = event.message as any;
    if (rawMsg?.role === "custom") {
      // Persisted after message_end (sendMessage) or via _commitBoundaryDrafts (agent_before_settle);
      // ingested strictly once from getBranch() by syncNewCustomMessages().
      return;
    }
    // Keep live run[] and Memory immune to extension load order (`readdirSync`) and retries:
    // never ingest failed/aborted assistant turns or empty suppressed `stop` placeholders.
    if (isSkippedAssistantMessage(rawMsg)) {
      return;
    }
    const bounded = boundedMessage(event.message as AnyMessage);
    run.push(bounded);
    if (view !== undefined && memory) {
      flushRunIntoMemory(memory);
      if (cfg.syncCompaction) {
        try {
          await waitForCompactor(memory, ctx, ctx.signal);
        } catch {
          // Aborted or shutdown during compaction; let Pi handle abort cleanly.
        }
      }
    }
    if (bounded !== event.message) return { message: bounded as typeof event.message };
  });

  pi.on("context_with_system", async (event, ctx) => {
    currentCtx = ctx;
    if (!inRun) return;
    try {
      // Keep the Memory snapshot captured at before_agent_start so Pi's newly persisted
      // user message in getBranch() is never loaded twice alongside flushRunIntoMemory(mem).
      const liveBranch = ctx.sessionManager.getBranch();
      const mem = memory ?? ensureMemory(liveBranch, false);
      syncNewCustomMessages(liveBranch);
      if (view === undefined) {
        await waitForCompactor(mem, ctx, ctx.signal);
        view = mem.render();
        flushRunIntoMemory(mem);
        if (cfg.syncCompaction) {
          await waitForCompactor(mem, ctx, ctx.signal);
        }
      }

      const refresh = refreshPoint(run, keep, refreshBudget(ctx.model?.contextWindow, cfg.refreshAt));
      if (refresh) {
        const { cut, size } = refresh;
        ctx.ui.setWorkingMessage(`OptChat: moving ${Math.round(size / 4000)}k tokens into memory…`);
        try {
          flushRunIntoMemory(mem);
          await waitForCompactor(mem, ctx, ctx.signal);
        } finally {
          ctx.ui.setWorkingMessage();
        }
        view = mem.render();
        keep = cut;
      }

      const head = getSystemPromptFromMessages(event.messages as AnyMessage[], ctx.getSystemPrompt());
      const activeRun = refreshedRun(run, keep, TURN_REFRESHED);
      const body = [...previous, ...activeRun].filter((m) => m.role !== "system");
      if (!activeRun.some((m) => m.role === "user")) {
        return; // Let Pi send normally if run has no user message yet
      }
      const messages = withView(body, view);
      return { messages: [head, ...messages] as typeof event.messages };
    } catch (err) {
      ctx.ui.notify(`OptChat branch memory error: ${err instanceof Error ? err.message : String(err)}`, "error");
      return;
    }
  });

  pi.on("agent_settled", async (event, ctx) => {
    currentCtx = ctx;
    const settledBranch = ctx.sessionManager.getBranch();
    syncNewCustomMessages(settledBranch);
    if (memory) {
      try {
        flushRunIntoMemory(memory);
        if (cfg.syncCompaction && !event.aborted) {
          await waitForCompactor(memory, ctx);
        }
      } catch {}
    }
    inRun = false;
    run = [];
    keep = 0;
    logged = 0;
    view = undefined;
    // Update fingerprint so the next turn on this same branch knows the new tail exists.
    currentFingerprint = extractBranchMessages(settledBranch, imageRef).fingerprint;
  });

  pi.on("before_provider_request", (event, ctx) =>
    ctx.model?.api === "anthropic-messages" ? cachePayload(event.payload) : event.payload,
  );
  pi.on("cache_warming_decision", () => ({ action: "stop" }));

  // OptChat replaces Pi's built-in compaction on every branch.
  pi.on("session_before_compact", (_event, ctx) => {
    ctx.ui.notify("OptChat branch memory replaces compaction.", "info");
    return { cancel: true };
  });

  async function waitForCompactor(mem: Memory, ctx: ExtensionContext, signal?: AbortSignal): Promise<void> {
    let shown: string | undefined;
    const show = () => {
      const err = mem.lastError;
      const text = `Waiting for OptChat compactor…${err ? ` failing: ${err}` : ""}`;
      if (text !== shown) ctx.ui.setWorkingMessage((shown = text));
    };
    show();
    const unsub = mem.onChange(show);
    try {
      if (cfg.syncCompaction) {
        await mem.settle(signal, "tree");
      } else {
        await waitForViewReady(mem, signal);
      }
    } finally {
      unsub();
      ctx.ui.setWorkingMessage();
    }
  }

  const getMem = () => {
    if (memory) return memory;
    if (!currentCtx) throw new Error("OptChat memory is not initialized yet.");
    return ensureMemory(currentCtx.sessionManager.getBranch(), false);
  };

  for (const tool of memoryTools(getMem)) {
    pi.registerTool(tool as Parameters<ExtensionAPI["registerTool"]>[0]);
  }
  pi.registerTool({
    ...(searchTool(getMem) as Parameters<ExtensionAPI["registerTool"]>[0]),
    defaultActive: false,
  });
}
