/**
 * Extension: xonsh tool replacing built-in bash.
 * Exposes xonsh (the hybrid of Python 3 and POSIX shell) with a default 120-second timeout
 * and an out-of-band per-call PI_IMAGE_QUEUE so `img-read` can attach real ImageContent
 * blocks directly into the model's vision context even when stdout is truncated.
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_IMAGES_PER_CALL = 20;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function resolveProfileName(): string | undefined {
  const args = process.argv;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--optchat-profile" && args[i + 1]) {
      return args[i + 1];
    }
  }
  return process.env.PI_OPTCHAT_DEFAULT_PROFILE || undefined;
}

function readPinnedProfileTools(): string[] | undefined {
  const profile = resolveProfileName();
  if (!profile) return undefined;
  const optchatHome = process.env.OPTCHAT_HOME || join(homedir(), ".optchat");
  const toolsFile = join(optchatHome, "profiles", profile, "tools.json");
  if (!existsSync(toolsFile)) return undefined;
  try {
    const data = JSON.parse(readFileSync(toolsFile, "utf8"));
    if (data && data.pinned && Array.isArray(data.toolNames)) {
      return data.toolNames.filter((t: unknown): t is string => typeof t === "string");
    }
  } catch {
    // Ignore malformed tools.json
  }
  return undefined;
}

function consumeQueuedImages(queueFile: string): { type: "image"; mimeType: string; data: string }[] {
  if (!existsSync(queueFile)) return [];
  const blocks: { type: "image"; mimeType: string; data: string }[] = [];
  const seen = new Set<string>();
  try {
    const raw = readFileSync(queueFile, "utf8");
    for (const line of raw.split("\n")) {
      if (blocks.length >= MAX_IMAGES_PER_CALL) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let item: { path?: unknown; mimeType?: unknown };
      try {
        item = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (typeof item.path !== "string" || typeof item.mimeType !== "string") continue;
      if (!ALLOWED_MIMES.has(item.mimeType)) continue;
      const key = `${item.path}\0${item.mimeType}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!existsSync(item.path)) continue;
      try {
        const buf = readFileSync(item.path);
        if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) continue;
        blocks.push({
          type: "image",
          mimeType: item.mimeType,
          data: buf.toString("base64"),
        });
      } catch {
        // Skip unreadable image file
      }
    }
  } catch {
    // Ignore queue read error
  }
  return blocks;
}

export default function (pi: ExtensionAPI) {
  const shellPath = "/run/current-system/sw/bin/xonsh";
  const baseDef = createBashToolDefinition(process.cwd(), { shellPath });

  const xonshTool = {
    ...baseDef,
    name: "xonsh",
    label: "xonsh",
    description:
      "Execute a xonsh (the hybrid of Python 3 and POSIX shell) command in the current working directory. Returns stdout and stderr. Output is truncated to last 2000 lines or 50KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds; the default value is 120 seconds.",
    promptSnippet: "Execute xonsh commands",
    parameters: {
      type: "object",
      required: ["command"],
      properties: {
        command: {
          type: "string",
          description: "Shell command to execute",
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

  pi.registerTool(xonshTool);

  const ensureTools = () => {
    const pinned = readPinnedProfileTools();
    const active = pi.getActiveTools();
    let updated = [...active];

    if (pinned !== undefined) {
      const wantsXonsh = pinned.includes("bash") || pinned.includes("xonsh");
      if (updated.includes("bash")) {
        updated = updated.filter((name: string) => name !== "bash");
      }
      if (wantsXonsh && !updated.includes("xonsh")) {
        updated.push("xonsh");
      } else if (!wantsXonsh && updated.includes("xonsh")) {
        updated = updated.filter((name: string) => name !== "xonsh");
      }
    } else {
      if (updated.includes("bash")) {
        updated = updated.filter((name: string) => name !== "bash");
      }
      if (!updated.includes("xonsh")) {
        updated.push("xonsh");
      }
    }

    if (
      updated.length !== active.length ||
      updated.some((name, i) => name !== active[i])
    ) {
      pi.setActiveTools(updated);
    }
  };

  // Deactivate bash and ensure xonsh is active on session start and turn start
  pi.on("session_start", async () => {
    ensureTools();
  });

  pi.on("before_agent_start", async () => {
    ensureTools();
  });
}
