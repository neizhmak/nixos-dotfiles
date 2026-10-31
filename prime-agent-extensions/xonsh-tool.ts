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

  // Deactivate bash and activate xonsh on session start
  pi.on("session_start", async () => {
    const active = pi.getActiveTools();
    if (active.includes("bash")) {
      const filtered = active.filter((name: string) => name !== "bash");
      if (!filtered.includes("xonsh")) filtered.push("xonsh");
      pi.setActiveTools(filtered);
    } else if (!active.includes("xonsh")) {
      pi.setActiveTools([...active, "xonsh"]);
    }
  });
}
