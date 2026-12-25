/**
 * Extension: bash tool with an out-of-band per-call PI_IMAGE_QUEUE so `img-read`
 * can attach real ImageContent blocks directly into the model's vision context
 * even when stdout is truncated.
 */

import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_QUEUED_IMAGES = 16;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

interface QueuedImageEntry {
  mimeType?: string;
  data?: string;
  path?: string;
  bytes?: number;
}

export function consumeQueuedImages(queueFile: string): Array<{ type: "image"; mimeType: string; data: string }> {
  if (!existsSync(queueFile)) return [];
  const images: Array<{ type: "image"; mimeType: string; data: string }> = [];
  try {
    const raw = readFileSync(queueFile, "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (images.length >= MAX_QUEUED_IMAGES) break;
      try {
        const entry = JSON.parse(trimmed) as QueuedImageEntry;
        if (!entry || typeof entry.mimeType !== "string" || !ALLOWED_MIMES.has(entry.mimeType)) {
          continue;
        }
        if (typeof entry.data === "string" && entry.data.length > 0) {
          images.push({ type: "image", mimeType: entry.mimeType, data: entry.data });
          continue;
        }
        if (typeof entry.path === "string" && entry.path.length > 0 && existsSync(entry.path)) {
          const st = statSync(entry.path);
          if (st.isFile() && st.size > 0 && st.size <= MAX_IMAGE_BYTES) {
            const data = readFileSync(entry.path).toString("base64");
            if (data.length > 0) {
              images.push({ type: "image", mimeType: entry.mimeType, data });
            }
          }
        }
      } catch {
        // Ignore malformed or unreadable queue lines
      }
    }
  } catch {
    // Best-effort read
  } finally {
    try {
      rmSync(queueFile, { force: true });
    } catch {}
  }
  return images;
}

export default function (pi: ExtensionAPI) {
  const shellPath = "/run/current-system/sw/bin/bash";
  const baseDef = createBashToolDefinition(process.cwd(), { shellPath });

  const bashTool = {
    ...baseDef,
    name: "bash",
    label: "bash",
    description:
      "Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to last 2000 lines or 50KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds; the default value is 120 seconds.",
    promptSnippet: "Execute bash commands",
    parameters: {
      type: "object",
      required: ["command"],
      properties: {
        command: {
          type: "string",
          description: "Bash command to execute",
        },
        timeout: {
          type: "number",
          description: "Timeout in seconds (optional, default: 120)",
        },
      },
    },
    async execute(
      id: string,
      args: { command: string; timeout?: number },
      signal?: AbortSignal,
      onUpdate?: any,
      ctx?: any,
    ) {
      const timeout =
        args.timeout !== undefined && args.timeout !== null && args.timeout > 0
          ? args.timeout
          : 120;
      const safeCtx =
        ctx && !ctx.sessionManager
          ? {
              ...ctx,
              sessionManager: {
                getSessionId: () => undefined,
                getSessionFile: () => undefined,
              },
            }
          : ctx;

      const safeId = String(id || "call").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
      const queueFile = join(tmpdir(), `pi-img-${safeId}-${randomUUID().slice(0, 8)}.jsonl`);
      const callDef = createBashToolDefinition(process.cwd(), {
        shellPath,
        spawnHook: (spawnCtx) => ({
          ...spawnCtx,
          env: {
            ...spawnCtx.env,
            PI_IMAGE_QUEUE: queueFile,
          },
        }),
      });

      try {
        const result = await callDef.execute(id, { ...args, timeout }, signal, onUpdate, safeCtx);
        const images = consumeQueuedImages(queueFile);
        if (images.length === 0) {
          return result;
        }
        return {
          ...result,
          content: [...(Array.isArray(result.content) ? result.content : []), ...images],
        };
      } finally {
        try {
          rmSync(queueFile, { force: true });
        } catch {}
      }
    },
  };

  pi.registerTool(bashTool);
}
