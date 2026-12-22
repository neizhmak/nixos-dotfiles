/**
 * Extension: bridge-tools
 * Applies profile tool presets (tools.json) cleanly without stripping extension tools,
 * and publishes the real registered/active tools of the Pi session to pi-web-bridge
 * via RPC status events and a profile runtime snapshot file.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "bridge.tools";
const BUILTIN_TOOL_NAMES = new Set([
  "read",
  "bash",
  "powershell",
  "xonsh",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
]);

function resolveProfileName(): string | undefined {
  const args = process.argv;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--optchat-profile" && args[i + 1]) {
      return args[i + 1];
    }
  }
  return process.env.PI_OPTCHAT_DEFAULT_PROFILE || undefined;
}

function resolveProfileDir(profile: string | undefined): string | undefined {
  if (!profile) return undefined;
  const optchatHome = process.env.OPTCHAT_HOME || join(homedir(), ".optchat");
  return join(optchatHome, "profiles", profile);
}

function readPinnedToolNames(profileDir: string | undefined): string[] | undefined {
  if (!profileDir) return undefined;
  const toolsFile = join(profileDir, "tools.json");
  if (!existsSync(toolsFile)) return undefined;
  try {
    const data = JSON.parse(readFileSync(toolsFile, "utf8"));
    if (data && data.pinned && Array.isArray(data.toolNames)) {
      return data.toolNames.filter((t: unknown): t is string => typeof t === "string");
    }
  } catch {
    // Ignore invalid JSON
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  const profile = resolveProfileName();
  const profileDir = resolveProfileDir(profile);
  const snapshotPath = profileDir ? join(profileDir, "runtime-tools.json") : undefined;
  let lastSerialized = "";
  let publishTimer: ReturnType<typeof setTimeout> | null = null;

  const applyPinnedToolsIfConfigured = () => {
    const pinned = readPinnedToolNames(profileDir);
    if (pinned === undefined) return;

    const allTools = pi.getAllTools();
    const registeredNames = new Set(allTools.map((t) => t.name));
    const currentActive = pi.getActiveTools();

    if (pinned.length === 0) {
      if (currentActive.length > 0) {
        pi.setActiveTools([]);
      }
      return;
    }

    const desiredBuiltins = new Set<string>();
    for (const name of pinned) {
      if (name === "bash" && registeredNames.has("xonsh")) {
        desiredBuiltins.add("xonsh");
      } else if (BUILTIN_TOOL_NAMES.has(name) && registeredNames.has(name)) {
        desiredBuiltins.add(name);
      }
    }

    const nextActive: string[] = [];
    const seen = new Set<string>();

    for (const name of currentActive) {
      if (BUILTIN_TOOL_NAMES.has(name)) {
        if (desiredBuiltins.has(name) && !seen.has(name)) {
          seen.add(name);
          nextActive.push(name);
        }
      } else if (registeredNames.has(name) && !seen.has(name)) {
        seen.add(name);
        nextActive.push(name);
      }
    }

    for (const name of desiredBuiltins) {
      if (!seen.has(name)) {
        seen.add(name);
        nextActive.push(name);
      }
    }

    for (const name of pinned) {
      if (!BUILTIN_TOOL_NAMES.has(name) && registeredNames.has(name) && !seen.has(name)) {
        seen.add(name);
        nextActive.push(name);
      }
    }

    if (
      nextActive.length !== currentActive.length ||
      nextActive.some((name, i) => name !== currentActive[i])
    ) {
      pi.setActiveTools(nextActive);
    }
  };

  const publishToolsNow = (ctx?: ExtensionContext) => {
    try {
      applyPinnedToolsIfConfigured();

      const allTools = pi.getAllTools();
      const activeSet = new Set(pi.getActiveTools());

      const tools = allTools
        .filter((t) => t.exposure !== "hidden")
        .map((t) => ({
          name: t.name,
          description: t.description || "",
          parameters: t.parameters ?? { type: "object", properties: {} },
          ...(t.promptGuidelines && t.promptGuidelines.length > 0
            ? { promptGuidelines: t.promptGuidelines }
            : {}),
          exposure: t.exposure || "direct",
          ...(t.namespace ? { namespace: t.namespace } : {}),
          active: activeSet.has(t.name),
          declarationHidden: false,
        }));

      const serialized = JSON.stringify(tools);
      if (serialized === lastSerialized) return;
      lastSerialized = serialized;

      if (snapshotPath) {
        try {
          mkdirSync(dirname(snapshotPath), { recursive: true });
          const tmpPath = `${snapshotPath}.tmp.${process.pid}`;
          writeFileSync(tmpPath, serialized + "\n", "utf8");
          renameSync(tmpPath, snapshotPath);
        } catch {
          // Ignore snapshot write failures
        }
      }

      if (ctx?.ui?.setStatus) {
        ctx.ui.setStatus(STATUS_KEY, serialized);
      }
    } catch {
      // Ignore introspection errors during early startup
    }
  };

  const schedulePublish = (ctx?: ExtensionContext, delayMs = 25) => {
    if (publishTimer) clearTimeout(publishTimer);
    publishTimer = setTimeout(() => {
      publishTimer = null;
      publishToolsNow(ctx);
    }, delayMs);
    if (typeof publishTimer.unref === "function") {
      publishTimer.unref();
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    schedulePublish(ctx, 10);
    setTimeout(() => publishToolsNow(ctx), 300).unref?.();
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    publishToolsNow(ctx);
  });

  pi.on("mcp_servers_change", async (_event, ctx) => {
    schedulePublish(ctx, 25);
  });

  pi.on("turn_end", async (_event, ctx) => {
    publishToolsNow(ctx);
  });
}
