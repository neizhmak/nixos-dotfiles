/**
 * User extension: Custom Context Window for Gemini models.
 * Location: ~/.prime/agent/extensions/gemini-context.ts
 *
 * Sets the contextWindow property for Gemini models in user space.
 * Auto-compaction is handled automatically by Prime Agent's built-in engine
 * based on this contextWindow value (contextTokens > contextWindow - reserveTokens).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Default limit: 300k tokens (300_000)
let currentLimit = 300_000;

function applyLimits(ctx: ExtensionContext) {
    // 1. Clamp context window for all Gemini models in the registry
    if (ctx.modelRegistry) {
        for (const model of ctx.modelRegistry.getAll()) {
            if (model.id.toLowerCase().includes("gemini") && model.contextWindow > currentLimit) {
                (model as any).contextWindow = currentLimit;
            }
        }
    }

    // 2. Clamp active session model
    if (ctx.model && ctx.model.id.toLowerCase().includes("gemini") && ctx.model.contextWindow > currentLimit) {
        (ctx.model as any).contextWindow = currentLimit;
    }
}

export default function (pi: ExtensionAPI) {
    // Apply limits on model lifecycle events
    pi.on("session_start", async (_event, ctx) => {
        applyLimits(ctx);
    });

    pi.on("model_select", async (_event, ctx) => {
        applyLimits(ctx);
    });

    pi.on("turn_start", async (_event, ctx) => {
        applyLimits(ctx);
    });

    pi.on("before_agent_start", async (_event, ctx) => {
        applyLimits(ctx);
    });

    // Command to check or change the context limit on the fly: /gemini-context [tokens]
    pi.registerCommand("gemini-context", {
        description: "View or set context window limit for Gemini models (e.g. /gemini-context 300000)",
        handler: async (args, ctx) => {
            const val = parseInt(args.trim(), 10);
            if (!isNaN(val) && val > 10000) {
                currentLimit = val;
                applyLimits(ctx);
                ctx.ui.notify(`Gemini context window limit set to ${currentLimit.toLocaleString()} tokens`, "info");
            } else {
                ctx.ui.notify(`Current Gemini context window limit: ${currentLimit.toLocaleString()} tokens. Usage: /gemini-context <tokens>`, "info");
            }
        },
    });
}
