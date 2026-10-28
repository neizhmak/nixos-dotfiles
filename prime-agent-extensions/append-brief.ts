/**
 * User extension: Automatically append ". Кратко" to user messages.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("input", async (event) => {
    if (event.source === "extension") return;

    const text = event.text;
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("!")) return;

    // Do not append if the message already ends with "кратко" (case-insensitive, with/without dot)
    const briefRegex = /(\.|\s|^)\s*кратко\.?$/i;
    if (briefRegex.test(trimmed)) return;

    const newText = text.trimEnd().endsWith(".")
      ? text.trimEnd() + " Кратко"
      : text.trimEnd() + ". Кратко";

    return { action: "transform", text: newText, images: event.images };
  });
}
