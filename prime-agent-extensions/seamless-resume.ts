/** Seamless resume for interrupted OptChat runs without polluting history. */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SNAPSHOT_FILE = "resume-snapshot.json";
const RESUME_STATUS_KEY = "command:/resume";
const RESUME_STATUS_LABEL = "↻ Продолжить бесшовно";
const RESUME_TRIGGER_TYPE = "optchat-report";
const RESUME_TRIGGER_PREFIX = "↻";
const RESUME_COMMAND_TEXT = "/resume";
const DANGLING_TOOL_RESULT_TEXT = "undefined";
const VIEW_BLOCK_RE = /^<chat>\n[\s\S]*?\n<\/chat>(?:\n\n)?/;
const AT_WORK_PREFIX = "Background agents currently working:";

interface SnapshotData {
  version: 1;
  profile: string;
  updatedAt: string;
  view?: string;
  previous: any[];
  run: any[];
}

export function resolveProfileName(pi: any, ctx?: any): string {
  const flag = typeof pi?.getFlag === "function" ? pi.getFlag("optchat-profile") : undefined;
  if (typeof flag === "string" && flag.trim()) return flag.trim();
  try {
    const entries = ctx?.sessionManager?.getBranch?.() ?? ctx?.sessionManager?.getEntries?.();
    if (Array.isArray(entries)) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (
          entry?.type === "custom" &&
          entry.customType === "optchat.profile" &&
          typeof entry.data?.name === "string" &&
          entry.data.name.trim()
        ) {
          return entry.data.name.trim();
        }
      }
    }
  } catch {}
  const envProfile = process.env.PI_OPTCHAT_DEFAULT_PROFILE;
  if (typeof envProfile === "string" && envProfile.trim()) return envProfile.trim();
  return "default";
}

export function resolveProfileDir(profile: string): string {
  const optchatHome = process.env.OPTCHAT_HOME?.trim() || path.join(os.homedir(), ".optchat");
  return path.join(optchatHome, "profiles", profile);
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("\n");
}

function stripViewPrefix(message: any): any {
  if (!message || message.role !== "user") return message;
  if (typeof message.content === "string") {
    const stripped = message.content.replace(VIEW_BLOCK_RE, "");
    return stripped === message.content ? message : { ...message, content: stripped };
  }
  if (!Array.isArray(message.content) || message.content.length === 0) return message;
  const [first, ...rest] = message.content;
  if (first?.type === "text" && typeof first.text === "string" && VIEW_BLOCK_RE.test(first.text)) {
    const stripped = first.text.replace(VIEW_BLOCK_RE, "");
    const nextContent = stripped ? [{ ...first, text: stripped }, ...rest] : rest;
    return { ...message, content: nextContent };
  }
  return message;
}

function cloneMessages(messages: readonly any[]): any[] {
  return JSON.parse(JSON.stringify(messages));
}

function isTriggerText(raw: string): boolean {
  const clean = raw.replace(VIEW_BLOCK_RE, "").trim();
  return (
    clean === RESUME_COMMAND_TEXT ||
    clean === RESUME_TRIGGER_PREFIX ||
    clean.startsWith(`${RESUME_TRIGGER_PREFIX} `)
  );
}

function isTriggerMessage(message: any): boolean {
  if (!message) return false;
  if (message.role === "custom" && message.customType === RESUME_TRIGGER_TYPE) {
    return isTriggerText(extractText(message.content));
  }
  if (message.role === "user") {
    return isTriggerText(extractText(message.content));
  }
  return false;
}

function isEmptyTerminalAssistant(message: any): boolean {
  if (!message || message.role !== "assistant") return false;
  if (message.stopReason !== "error" && message.stopReason !== "aborted") return false;
  if (typeof message.content === "string") return message.content.trim().length === 0;
  if (!Array.isArray(message.content)) return true;
  return !message.content.some(
    (block: any) =>
      block?.type === "toolCall" ||
      (block?.type === "text" && typeof block.text === "string" && block.text.trim().length > 0),
  );
}

/**
 * Ensures every assistant toolCall has a matching toolResult immediately following its assistant turn.
 * Any dangling toolCallId receives a synthetic toolResult with text "undefined" so API schemas stay valid
 * and the model sees the tool invocation occurred before the interruption.
 */
export function closeDanglingToolCalls(messages: readonly any[]): { messages: any[]; synthesized: Array<{ toolCallId: string; toolName: string }> } {
  const trimmed = messages.filter(Boolean).map((m) => ({ ...m }));
  while (trimmed.length > 0 && isEmptyTerminalAssistant(trimmed[trimmed.length - 1])) {
    trimmed.pop();
  }

  const out: any[] = [];
  const synthesized: Array<{ toolCallId: string; toolName: string }> = [];

  let i = 0;
  while (i < trimmed.length) {
    const msg = trimmed[i];
    if (msg?.role === "assistant" && Array.isArray(msg.content)) {
      const toolCalls = msg.content.filter(
        (b: any) => b && b.type === "toolCall" && typeof (b.id || b.toolCallId) === "string",
      );
      if (toolCalls.length > 0) {
        const existingResults = new Set<string>();
        const resultMsgs: any[] = [];
        let j = i + 1;
        while (j < trimmed.length && trimmed[j]?.role === "toolResult") {
          const tr = trimmed[j];
          const id = tr.toolCallId || tr.id;
          if (typeof id === "string") existingResults.add(id);
          resultMsgs.push(tr);
          j++;
        }
        const missingCalls = toolCalls.filter((tc: any) => !existingResults.has(tc.id || tc.toolCallId));
        const normalizedAssistant = { ...msg };
        if (
          missingCalls.length > 0 &&
          (normalizedAssistant.stopReason === "error" || normalizedAssistant.stopReason === "aborted")
        ) {
          normalizedAssistant.stopReason = "toolUse";
          delete normalizedAssistant.errorMessage;
          delete normalizedAssistant.rawStopReason;
        }
        out.push(normalizedAssistant, ...resultMsgs);

        const baseTs = typeof normalizedAssistant.timestamp === "number" ? normalizedAssistant.timestamp : Date.now();
        for (const tc of missingCalls) {
          const toolCallId = tc.id || tc.toolCallId;
          const toolName = tc.name || tc.toolName || "tool";
          synthesized.push({ toolCallId, toolName });
          out.push({
            role: "toolResult",
            toolCallId,
            toolName,
            content: [{ type: "text", text: DANGLING_TOOL_RESULT_TEXT }],
            isError: false,
            timestamp: baseTs + 1,
          });
        }
        i = j;
        continue;
      }
    }
    out.push(msg);
    i++;
  }

  return { messages: out, synthesized };
}

function parseToolLine(text: string): { toolName: string; input: Record<string, unknown> } {
  const trimmed = (text || "").trim();
  const spaceIdx = trimmed.indexOf(" ");
  if (spaceIdx === -1) return { toolName: trimmed || "tool", input: {} };
  const toolName = trimmed.slice(0, spaceIdx) || "tool";
  const rest = trimmed.slice(spaceIdx + 1).trim();
  if (rest.startsWith("{")) {
    try {
      const parsed = JSON.parse(rest);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { toolName, input: parsed };
      }
    } catch {}
  }
  return { toolName, input: rest ? { command: rest } : {} };
}

function takeMatchingMainToolCall(pendingCalls: Array<{ toolCallId: string; toolName: string }>, echoText: string) {
  if (pendingCalls.length === 0) return null;
  const colonIdx = echoText.indexOf(":");
  if (colonIdx > 0) {
    const prefix = echoText.slice(0, colonIdx).trim();
    if (prefix) {
      const matchIdx = pendingCalls.findIndex((c) => c.toolName === prefix);
      if (matchIdx !== -1) {
        return pendingCalls.splice(matchIdx, 1)[0];
      }
    }
  }
  return pendingCalls.shift() || null;
}

function readMainEntries(profileDir: string): any[] {
  const mainDir = path.join(profileDir, "main");
  if (!fs.existsSync(mainDir)) return [];
  const files = fs.readdirSync(mainDir).filter((f) => f.endsWith(".jsonl")).sort();
  const rows: any[] = [];
  for (const file of files) {
    const lines = fs.readFileSync(path.join(mainDir, file), "utf8").split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {}
    }
  }
  rows.sort((a, b) => (a.i ?? 0) - (b.i ?? 0));
  return rows;
}

/**
 * Reconstructs an unfinished run from Pi's session branch (between the latest optchat.run:start
 * and the end, if no optchat.run:end follows it) or falls back to the tail of main/*.jsonl.
 */
export function recoverInterruptedRun(profileDir: string, branchEntries?: readonly any[]): { previous: any[]; run: any[] } | null {
  // 1. Prefer Pi session branch entries since the last open optchat.run:start
  if (Array.isArray(branchEntries) && branchEntries.length > 0) {
    let lastStartIdx = -1;
    let hasEndAfterStart = false;
    for (let i = branchEntries.length - 1; i >= 0; i--) {
      const entry = branchEntries[i];
      if (entry?.type === "custom" && entry.customType === "optchat.run") {
        if (entry.data?.state === "end") {
          hasEndAfterStart = true;
        } else if (entry.data?.state === "start") {
          lastStartIdx = i;
          break;
        }
      }
    }

    if (lastStartIdx >= 0 && !hasEndAfterStart) {
      const omittedIds = new Set<string>();
      for (const entry of branchEntries) {
        if (entry?.type === "context_edit" && entry.replacement === null && typeof entry.targetId === "string") {
          omittedIds.add(entry.targetId);
        }
      }
      const tail = branchEntries.slice(lastStartIdx + 1);
      const rawRun: any[] = [];
      let isFirstInput = true;
      for (const entry of tail) {
        if (typeof entry?.id === "string" && omittedIds.has(entry.id)) continue;
        if (entry?.type === "message" && entry.message) {
          const msg = entry.message;
          if (msg.role === "system") continue;
          if (msg.role === "assistant" && (msg.stopReason === "error" || msg.stopReason === "aborted")) continue;
          isFirstInput = false;
          rawRun.push(cloneMessages([msg])[0]);
        } else if (entry?.type === "custom_message") {
          if (entry.customType === RESUME_TRIGGER_TYPE && isTriggerText(extractText(entry.content))) continue;
          if (entry.display || isFirstInput) {
            const ts = entry.timestamp ? Date.parse(entry.timestamp) : Date.now();
            const content = entry.customType === "optchat-report"
              ? entry.content
              : typeof entry.content === "string"
                ? `[${entry.customType}] ${entry.content}`
                : entry.content;
            rawRun.push({ role: "user", content, timestamp: ts });
            isFirstInput = false;
          }
        }
      }
      if (rawRun.some((m) => m.role === "user")) {
        const { messages } = closeDanglingToolCalls(rawRun);
        return { previous: [], run: messages };
      }
    }
  }

  // 2. Fallback: reconstruct tail from main/*.jsonl since the last user/work message
  // if the log does not end with a settled assistant text reply (`talk`).
  const rows = readMainEntries(profileDir);
  if (rows.length === 0) return null;
  const lastRow = rows[rows.length - 1];
  if (lastRow.kind === "talk") return null;

  let startIdx = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].kind === "user" || rows[i].kind === "work") {
      if (rows[i].kind === "work" && isTriggerText(rows[i].text || "")) continue;
      startIdx = i;
      break;
    }
  }
  if (startIdx < 0) return null;

  const slice = rows.slice(startIdx);
  const rebuilt: any[] = [];
  const pendingCalls: Array<{ toolCallId: string; toolName: string }> = [];
  for (const row of slice) {
    const ts = row.date ? Date.parse(row.date) : Date.now();
    if (row.kind === "user" || row.kind === "work") {
      if (row.kind === "work" && isTriggerText(row.text || "")) continue;
      pendingCalls.length = 0;
      rebuilt.push({ role: "user", content: row.text || "", timestamp: ts });
    } else if (row.kind === "talk") {
      pendingCalls.length = 0;
      rebuilt.push({
        role: "assistant",
        content: [{ type: "text", text: row.text || "" }],
        stopReason: "stop",
        timestamp: ts,
      });
    } else if (row.kind === "tool") {
      const { toolName, input } = parseToolLine(row.text || "");
      const toolCallId = `call_resume_${row.i ?? rebuilt.length}`;
      pendingCalls.push({ toolCallId, toolName });
      const prev = rebuilt[rebuilt.length - 1];
      const block = { type: "toolCall", id: toolCallId, toolCallId, name: toolName, toolName, input, arguments: input };
      if (prev?.role === "assistant" && prev.stopReason === "toolUse" && Array.isArray(prev.content)) {
        prev.content.push(block);
      } else {
        rebuilt.push({
          role: "assistant",
          content: [block],
          stopReason: "toolUse",
          timestamp: ts,
        });
      }
    } else if (row.kind === "echo") {
      if (/^Agent (?:error|aborted):/.test(row.text || "")) continue;
      const matched = takeMatchingMainToolCall(pendingCalls, row.text || "");
      if (matched) {
        const prefix = `${matched.toolName}: `;
        const body = (row.text || "").startsWith(prefix) ? (row.text || "").slice(prefix.length) : (row.text || "");
        rebuilt.push({
          role: "toolResult",
          toolCallId: matched.toolCallId,
          toolName: matched.toolName,
          content: [{ type: "text", text: body }],
          isError: false,
          timestamp: ts,
        });
      }
    }
  }

  if (!rebuilt.some((m) => m.role === "user")) return null;
  const { messages } = closeDanglingToolCalls(rebuilt);
  return { previous: [], run: messages };
}

export function loadResumeSnapshot(profileDir: string, branchEntries?: readonly any[]): SnapshotData | null {
  const snapPath = path.join(profileDir, SNAPSHOT_FILE);
  if (fs.existsSync(snapPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(snapPath, "utf8"));
      if (raw && Array.isArray(raw.run) && raw.run.some((m: any) => m?.role === "user")) {
        const { messages } = closeDanglingToolCalls(raw.run);
        return {
          version: 1,
          profile: typeof raw.profile === "string" ? raw.profile : path.basename(profileDir),
          updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
          view: typeof raw.view === "string" ? raw.view : undefined,
          previous: Array.isArray(raw.previous) ? raw.previous : [],
          run: messages,
        };
      }
    } catch {}
  }
  const recovered = recoverInterruptedRun(profileDir, branchEntries);
  if (!recovered) return null;
  return {
    version: 1,
    profile: path.basename(profileDir),
    updatedAt: new Date().toISOString(),
    previous: recovered.previous,
    run: recovered.run,
  };
}

export function hasPendingResume(profileDir: string, branchEntries?: readonly any[]): boolean {
  return loadResumeSnapshot(profileDir, branchEntries) !== null;
}

function extractViewAndSplit(messages: readonly any[]): { view?: string; previous: any[]; run: any[] } {
  const nonSystem = messages.filter((m) => m && m.role !== "system" && !isTriggerMessage(m));
  if (nonSystem.length === 0) return { previous: [], run: [] };

  let view: string | undefined;
  const firstUserIdx = nonSystem.findIndex((m) => m.role === "user");
  if (firstUserIdx >= 0) {
    const firstUser = nonSystem[firstUserIdx];
    const rawText = typeof firstUser.content === "string"
      ? firstUser.content
      : Array.isArray(firstUser.content) && firstUser.content[0]?.type === "text"
        ? firstUser.content[0].text
        : "";
    const match = rawText.match(VIEW_BLOCK_RE);
    if (match) {
      view = match[0].trim();
    }
  }

  const cleaned = nonSystem.map((m, idx) => (idx === firstUserIdx ? stripViewPrefix(m) : cloneMessages([m])[0]));
  // Split completed previous exchange (user + final text assistant) from current active run
  let splitIdx = 0;
  for (let i = 0; i < cleaned.length - 1; i++) {
    const m = cleaned[i];
    if (m.role === "assistant" && m.stopReason === "stop" && (!Array.isArray(m.content) || !m.content.some((b: any) => b?.type === "toolCall"))) {
      if (cleaned.slice(i + 1).some((later) => later.role === "user")) {
        splitIdx = i + 1;
      }
    }
  }
  return {
    view,
    previous: cleaned.slice(0, splitIdx),
    run: cleaned.slice(splitIdx),
  };
}

function applyViewToFirstUser(messages: readonly any[], view: string): any[] {
  let injected = false;
  return messages.map((m) => {
    if (m?.role !== "user" || injected) return m;
    injected = true;
    if (typeof m.content === "string") {
      return { ...m, content: [{ type: "text", text: view }, { type: "text", text: `\n\n${m.content}` }] };
    }
    if (Array.isArray(m.content)) {
      const [first, ...rest] = m.content;
      if (first?.type === "text") {
        return { ...m, content: [{ type: "text", text: view }, { ...first, text: `\n\n${first.text}` }, ...rest] };
      }
      return { ...m, content: [{ type: "text", text: view }, ...m.content] };
    }
    return m;
  });
}

function stripTransientAtWorkTail(messages: readonly any[]): { body: any[]; trailingStatus: any[] } {
  if (messages.length === 0) return { body: [], trailingStatus: [] };
  const tail = messages[messages.length - 1];
  if (tail?.role === "user" && tail.timestamp === 0 && extractText(tail.content).startsWith(AT_WORK_PREFIX)) {
    return { body: messages.slice(0, -1), trailingStatus: [tail] };
  }
  return { body: [...messages], trailingStatus: [] };
}

export default function (pi: ExtensionAPI) {
  let pendingResumeSnapshot: SnapshotData | null = null;
  let activeResumeSnapshot: SnapshotData | null = null;
  let resumeTurnDelta: any[] = [];
  let triggerTextToSuppress: string | null = null;

  const setResumeButton = (ctx: any, visible: boolean) => {
    try {
      ctx?.ui?.setStatus(RESUME_STATUS_KEY, visible ? RESUME_STATUS_LABEL : undefined);
    } catch {}
  };

  const triggerResume = async (ctx: any) => {
    const profile = resolveProfileName(pi, ctx);
    const profileDir = resolveProfileDir(profile);
    const branch = ctx?.sessionManager?.getBranch?.();
    const snap = loadResumeSnapshot(profileDir, branch);
    if (!snap) {
      setResumeButton(ctx, false);
      ctx?.ui?.notify?.("Нет прерванного выполнения для бесшовного продолжения.", "info");
      return false;
    }

    const { messages } = closeDanglingToolCalls(snap.run);
    const triggerContent = `${RESUME_TRIGGER_PREFIX} ${Date.now()}`;

    pendingResumeSnapshot = { ...snap, run: messages };
    activeResumeSnapshot = null;
    resumeTurnDelta = [];
    triggerTextToSuppress = triggerContent;
    setResumeButton(ctx, false);

    pi.sendMessage(
      {
        customType: RESUME_TRIGGER_TYPE,
        content: triggerContent,
        display: false,
      },
      {
        triggerTurn: true,
        ...(ctx?.isIdle?.() === false ? { deliverAs: "steer" as const } : {}),
      },
    );
    return true;
  };

  pi.registerCommand("resume", {
    description: "Бесшовно продолжить прерванное выполнение чата без добавления нового сообщения",
    handler: async (_args, ctx) => {
      await triggerResume(ctx);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    const profile = resolveProfileName(pi, ctx);
    const profileDir = resolveProfileDir(profile);
    const branch = ctx?.sessionManager?.getBranch?.();
    setResumeButton(ctx, hasPendingResume(profileDir, branch));
  });

  // Intercept "/resume" typed as plain user text (e.g. from pi-web composer or button click)
  pi.on("input", async (event, ctx) => {
    if (typeof event?.text === "string" && event.text.trim() === RESUME_COMMAND_TEXT) {
      await triggerResume(ctx);
      return { action: "handled" };
    }
    return { action: "continue" };
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    setResumeButton(ctx, false);
    if (pendingResumeSnapshot) {
      activeResumeSnapshot = pendingResumeSnapshot;
      pendingResumeSnapshot = null;
      resumeTurnDelta = [];
    } else {
      activeResumeSnapshot = null;
      resumeTurnDelta = [];
    }
  });

  // Suppress the hidden trigger message and track messages produced after resume
  pi.on("message_end", async (event) => {
    const msg = event?.message;
    if (!msg) return;
    if (
      isTriggerMessage(msg) ||
      (triggerTextToSuppress && msg.role === "user" && extractText(msg.content).trim() === triggerTextToSuppress)
    ) {
      triggerTextToSuppress = null;
      return {
        message: {
          ...msg,
          role: msg.role,
          content: [],
        },
      };
    }

    if (activeResumeSnapshot) {
      if (msg.role === "assistant" || msg.role === "toolResult" || msg.role === "user") {
        resumeTurnDelta.push(cloneMessages([msg])[0]);
      } else if (msg.role === "custom" && msg.customType === "optchat-report") {
        const text = extractText(msg.content);
        if (text && text !== "(duplicate report, already delivered)" && !isTriggerText(text)) {
          resumeTurnDelta.push({
            role: "user",
            content: msg.content,
            timestamp: typeof msg.timestamp === "number" ? msg.timestamp : Date.now(),
          });
        }
      }
    }
  });

  // Runs AFTER pi-optchat's context_with_system
  pi.on("context_with_system", async (event, ctx) => {
    const profile = resolveProfileName(pi, ctx);
    const profileDir = resolveProfileDir(profile);
    const messages = Array.isArray(event?.messages) ? event.messages : [];
    const systemMsg = messages[0]?.role === "system" ? messages[0] : null;

    if (activeResumeSnapshot) {
      const snap = activeResumeSnapshot;

      // Extract the freshly rendered <chat> view that pi-optchat placed on the trigger user message
      let freshView = snap.view;
      const firstUser = messages.find((m: any) => m?.role === "user");
      if (firstUser) {
        const raw = typeof firstUser.content === "string"
          ? firstUser.content
          : Array.isArray(firstUser.content) && firstUser.content[0]?.type === "text"
            ? firstUser.content[0].text
            : "";
        const m = raw.match(VIEW_BLOCK_RE);
        if (m) freshView = m[0].trim();
      }

      const { trailingStatus } = stripTransientAtWorkTail(messages.slice(1));
      const fullRun = [...snap.run.map((m) => stripViewPrefix(m)), ...resumeTurnDelta];
      const restoredBody = [...snap.previous.map((m) => stripViewPrefix(m)), ...fullRun];
      const withViewBody = freshView ? applyViewToFirstUser(restoredBody, freshView) : restoredBody;
      const rebuiltMessages = systemMsg
        ? [systemMsg, ...withViewBody, ...trailingStatus]
        : [...withViewBody, ...trailingStatus];

      atomicWriteJson(path.join(profileDir, SNAPSHOT_FILE), {
        version: 1,
        profile,
        updatedAt: new Date().toISOString(),
        view: freshView,
        previous: snap.previous,
        run: fullRun,
      } satisfies SnapshotData);

      return { messages: rebuiltMessages };
    }

    // Normal step: persist exact { view, previous, run } snapshot for crash/restart recovery
    const { body: nonSystemBody } = stripTransientAtWorkTail(messages.slice(1));
    const split = extractViewAndSplit(nonSystemBody);
    if (split.run.some((m) => m.role === "user")) {
      atomicWriteJson(path.join(profileDir, SNAPSHOT_FILE), {
        version: 1,
        profile,
        updatedAt: new Date().toISOString(),
        view: split.view,
        previous: split.previous,
        run: split.run,
      } satisfies SnapshotData);
    }
  });

  // Omit the synthetic trigger entry from Pi's session projection before next step / settle
  pi.on("agent_before_settle", async (event) => {
    const projected = event?.context?.contextEntries;
    if (!Array.isArray(projected)) return;
    const alreadyOmitted = new Set(
      (Array.isArray(event.entries) ? event.entries : [])
        .filter((e: any) => e?.type === "context_edit" && e.replacement === null)
        .map((e: any) => e.targetId),
    );
    const edits: any[] = [];
    for (const item of projected) {
      const src = item?.sourceEntry;
      if (!src || typeof src.id !== "string" || alreadyOmitted.has(src.id)) continue;
      if (src.type === "custom_message" && src.customType === RESUME_TRIGGER_TYPE && isTriggerMessage({ role: "custom", customType: src.customType, content: src.content })) {
        edits.push({ type: "context_edit", targetId: src.id, replacement: null });
      } else if (src.type === "message" && isTriggerMessage(src.message)) {
        edits.push({ type: "context_edit", targetId: src.id, replacement: null });
      }
    }
    if (edits.length > 0) {
      return { entries: [...(event.entries || []), ...edits] };
    }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    pendingResumeSnapshot = null;
    activeResumeSnapshot = null;
    resumeTurnDelta = [];
    triggerTextToSuppress = null;
    setResumeButton(ctx, false);
    const profile = resolveProfileName(pi, ctx);
    const profileDir = resolveProfileDir(profile);
    try {
      fs.unlinkSync(path.join(profileDir, SNAPSHOT_FILE));
    } catch {}
  });
}
