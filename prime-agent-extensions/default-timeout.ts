/**
 * Extension: Default timeout guard for shell commands (bash, powershell, xonsh).
 * Prevents commands from hanging indefinitely when no explicit timeout is set.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Optimal default timeout: 120 seconds (2 minutes).
// Long enough for compilation, tests, and package installs,
// but short enough to safely abort hung processes or interactive prompts.
const DEFAULT_TIMEOUT_SECONDS = 120;

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event) => {
    if (event.toolName === "bash" || event.toolName === "powershell" || event.toolName === "xonsh") {
      const input = event.input as { command?: string; timeout?: number };
      if (!input) return;

      // Only assign default timeout if the caller did not specify one
      if (input.timeout === undefined || input.timeout === null || input.timeout <= 0) {
        const envVal = process.env.PI_DEFAULT_TIMEOUT;
        const envTimeout = envVal ? parseInt(envVal, 10) : NaN;
        input.timeout = Number.isFinite(envTimeout) && envTimeout > 0
          ? envTimeout
          : DEFAULT_TIMEOUT_SECONDS;
      }
    }
  });
}
