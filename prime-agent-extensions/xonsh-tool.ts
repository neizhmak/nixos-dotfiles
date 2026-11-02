/**
 * Extension: xonsh tool replacing built-in bash.
 * Exposes xonsh (the hybrid of Python 3 and POSIX shell) with a default 120-second timeout.
 */

import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const shellPath = "/run/current-system/sw/bin/xonsh";
  const bashDef = createBashToolDefinition(process.cwd(), { shellPath });

  const xonshTool = {
    ...bashDef,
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
      return bashDef.execute(id, { ...args, timeout }, signal, onUpdate, safeCtx);
    },
  };

  pi.registerTool(xonshTool);

  const ensureTools = () => {
    const active = pi.getActiveTools();
    let updated = [...active];
    if (updated.includes("bash")) {
      updated = updated.filter((name: string) => name !== "bash");
    }
    if (!updated.includes("xonsh")) {
      updated.push("xonsh");
    }
    if (!updated.includes("codemode")) {
      const all = pi.getAllTools();
      if (all.some((t: any) => t.name === "codemode")) {
        updated.push("codemode");
      }
    }
    if (
      updated.length !== active.length ||
      updated.some((name, i) => name !== active[i])
    ) {
      pi.setActiveTools(updated);
    }
  };

  // Deactivate bash and activate xonsh and codemode on session start and turn start
  pi.on("session_start", async () => {
    ensureTools();
  });

  pi.on("before_agent_start", async () => {
    ensureTools();
  });
}
