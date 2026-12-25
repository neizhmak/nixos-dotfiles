/**
 * Extension: Per-branch persistent autonomous goal (`/goal`).
 *
 * Follows Freehand's minimal contract:
 *  - Inactive by default; affects only branches where `/goal <text>` is enabled.
 *  - No artificial turn cap, no heuristics, no platform logic, no `[WAIT]` crutch
 *    (if the model needs to wait for an external event, it can sleep/poll with tools).
 *  - User owns stopping: Stop button (`aborted`) pauses immediately without clearing
 *    the goal; `/goal off` (or `/goal clear` / `/goal done`) explicitly clears it.
 *  - Model may end the run only with a standalone line marker:
 *      [GOAL_DONE]              -> marks goal complete (clears state) and stops
 *      [NEED_USER: <reason>]    -> pauses this turn for user input (keeps goal active)
 *  - Yields completely to `auto-continue.ts` on `outcome === "error"` or `continue: true`.
 *  - State is stored in branch `custom` entries (`customType: "goal"`) so restarts,
 *    forks, and side chats stay isolated and consistent with OptChat Merkle hashes.
 *  - Continuation prompts use `customType: "goal-continue"` (`display: false`)
 *    and stay append-only in history and OptChat memory so the prompt cache prefix
 *    is never invalidated and the model always remembers the stop protocol.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const GOAL_ENTRY_TYPE = "goal";
export const GOAL_CONTINUE_TYPE = "goal-continue";
const STATUS_KEY = "goal";

const GOAL_DONE_LINE_RE = /^\[?GOAL_DONE\]?$/;
const NEED_USER_LINE_RE = /^\[?NEED_USER:\s*(.+?)\]?$/;

export interface GoalState {
  active: boolean;
  text: string;
}

export function readGoalState(branchEntries: any[] | undefined): GoalState {
  if (!Array.isArray(branchEntries)) return { active: false, text: "" };
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i];
    if (entry?.type !== "custom" || entry.customType !== GOAL_ENTRY_TYPE) continue;
    const data = entry.data;
    if (data && typeof data === "object" && data.active === true && typeof data.text === "string" && data.text.trim()) {
      return { active: true, text: data.text.trim() };
    }
    return { active: false, text: "" };
  }
  return { active: false, text: "" };
}

export function extractAssistantText(message: any): string {
  if (!message || message.role !== "assistant") return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("\n");
}

function trailingAssistantMessage(messages: any[] | undefined): any | null {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") return messages[i];
  }
  return null;
}

export type GoalMarker =
  | { kind: "done" }
  | { kind: "need_user"; reason: string }
  | null;

/**
 * Only recognizes standalone full-line markers so prose mentioning
 * `[GOAL_DONE]` or `[NEED_USER: ...]` never stops an active goal by accident.
 */
export function parseGoalMarker(text: string): GoalMarker {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    if (GOAL_DONE_LINE_RE.test(line)) return { kind: "done" };
    const need = NEED_USER_LINE_RE.exec(line);
    if (need && need[1]?.trim()) {
      return { kind: "need_user", reason: need[1].trim() };
    }
  }
  return null;
}

export function buildGoalContinuePrompt(goalText: string): string {
  return (
    `Goal is still active and not marked complete:\n${goalText}\n\n` +
    `Continue working on it. Do not stop to send a progress report. ` +
    `If you need to wait for an external event, wait using your tools. ` +
    `Only stop when the goal is genuinely complete (put [GOAL_DONE] on its own line) ` +
    `or you truly require user action such as a captcha, login, or decision (put [NEED_USER: <reason>] on its own line).`
  );
}


export default function (pi: ExtensionAPI) {
  const syncStatus = (ctx: any, state?: GoalState) => {
    try {
      const s = state ?? readGoalState(ctx?.sessionManager?.getBranch?.());
      if (s.active) {
        const label = s.text.length > 48 ? `${s.text.slice(0, 45)}...` : s.text;
        ctx?.ui?.setStatus?.(STATUS_KEY, `Goal: ${label}`);
      } else {
        ctx?.ui?.setStatus?.(STATUS_KEY, undefined);
      }
    } catch {
      // Status display is best-effort.
    }
  };

  const notify = (ctx: any, msg: string, level: "info" | "warning" | "error" = "info") => {
    try {
      ctx?.ui?.notify?.(msg, level);
    } catch {}
  };

  const saveState = (ctx: any, state: GoalState): boolean => {
    if (typeof ctx?.sessionManager?.appendCustomEntry !== "function") {
      notify(ctx, "Session manager does not support custom entries for /goal.", "error");
      return false;
    }
    ctx.sessionManager.appendCustomEntry(GOAL_ENTRY_TYPE, state);
    syncStatus(ctx, state);
    return true;
  };

  const handleGoalCommand = async (rawArgs: string, ctx: any): Promise<void> => {
    const args = rawArgs.trim();
    const lower = args.toLowerCase();

    if (!args || lower === "status") {
      const state = readGoalState(ctx?.sessionManager?.getBranch?.());
      syncStatus(ctx, state);
      if (state.active) {
        notify(ctx, `Active goal: ${state.text}`, "info");
      } else {
        notify(ctx, "No active goal. Use /goal <goal text> to start, /goal off to clear.", "info");
      }
      return;
    }

    if (lower === "off" || lower === "clear" || lower === "stop" || lower === "done") {
      if (saveState(ctx, { active: false, text: "" })) {
        notify(ctx, "Goal cleared.", "info");
      }
      return;
    }

    const next: GoalState = { active: true, text: args };
    if (!saveState(ctx, next)) return;

    const isIdle = ctx?.isIdle?.() !== false;
    if (isIdle && typeof (pi as any).sendUserMessage === "function") {
      await (pi as any).sendUserMessage(args);
    } else if (isIdle && typeof (pi as any).sendMessage === "function") {
      await (pi as any).sendMessage(
        {
          customType: GOAL_CONTINUE_TYPE,
          content: buildGoalContinuePrompt(args),
          display: false,
        },
        { triggerTurn: true },
      );
    } else {
      notify(ctx, `Goal set: ${args}`, "info");
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    syncStatus(ctx);
  });

  if (typeof (pi as any).registerCommand === "function") {
    (pi as any).registerCommand("goal", {
      description: "Задать автономную цель для текущей ветки (/goal <цель>, /goal status, /goal off)",
      handler: async (args: unknown, ctx: any) => {
        await handleGoalCommand(typeof args === "string" ? args : "", ctx);
      },
    });
  }

  // Also intercept plain-text "/goal ..." from pi-web composer.
  pi.on("input", async (event: any, ctx: any) => {
    if (event?.source === "extension") return { action: "continue" as const };
    const raw = typeof event?.text === "string" ? event.text.trim() : "";
    if (raw === "/goal" || raw.startsWith("/goal ")) {
      await handleGoalCommand(raw.slice("/goal".length), ctx);
      return { action: "handled" as const };
    }
    return { action: "continue" as const };
  });


  pi.on("agent_before_settle", async (event: any, ctx: any) => {
    if (ctx?.signal?.aborted) return;
    if (event?.outcome !== "completed") return; // Respect auto-continue.ts on errors and user Stop on abort
    if (event?.continue === true) return; // Respect already-scheduled continuation

    const state = readGoalState(ctx?.sessionManager?.getBranch?.());
    if (!state.active) {
      syncStatus(ctx, state);
      return;
    }

    const trailing = trailingAssistantMessage(event?.context?.contextMessages);
    const marker = trailing ? parseGoalMarker(extractAssistantText(trailing)) : null;

    if (marker?.kind === "done") {
      saveState(ctx, { active: false, text: "" });
      notify(ctx, "Goal completed ([GOAL_DONE]).", "info");
      return;
    }

    if (marker?.kind === "need_user") {
      // Keep goal active so replying after captcha/login/decision resumes autonomous mode.
      syncStatus(ctx, state);
      notify(ctx, `Goal paused — user action needed: ${marker.reason}`, "warning");
      return;
    }

    syncStatus(ctx, state);
    return {
      entries: [
        ...(Array.isArray(event?.entries) ? event.entries : []),
        {
          type: "custom_message",
          customType: GOAL_CONTINUE_TYPE,
          content: buildGoalContinuePrompt(state.text),
          display: false,
        },
      ],
      continue: true,
    };
  });
}
