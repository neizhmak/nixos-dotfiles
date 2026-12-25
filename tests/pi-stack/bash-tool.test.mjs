import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Load bash-tool.ts without requiring @earendil-works/pi-coding-agent on NODE_PATH
const src = fs.readFileSync(
  new URL("../../pkgs/pi-stack/extensions/bash-tool.ts", import.meta.url),
  "utf8",
);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bash-tool-test-"));
const nm = path.join(tmp, "node_modules", "@earendil-works", "pi-coding-agent");
fs.mkdirSync(nm, { recursive: true });
fs.writeFileSync(path.join(nm, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module", main: "index.js" }));
fs.writeFileSync(path.join(nm, "index.js"), "export function createBashToolDefinition() { return { execute: async () => ({ content: [] }) }; }\n");
const copyPath = path.join(tmp, "bash-tool.ts");
fs.writeFileSync(copyPath, src);
const { consumeQueuedImages } = await import(copyPath);

test("consumeQueuedImages loads img-read path entries as base64 ImageContent and preserves direct data entries", () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  const imgFile = path.join(tmp, "shot.png");
  fs.writeFileSync(imgFile, pngBytes);
  const queueFile = path.join(tmp, "queue.jsonl");
  const lines = [
    JSON.stringify({ path: imgFile, mimeType: "image/png", bytes: pngBytes.length }),
    JSON.stringify({ mimeType: "image/webp", data: "AAAA" }),
    JSON.stringify({ path: path.join(tmp, "missing.png"), mimeType: "image/png", bytes: 10 }),
    JSON.stringify({ path: imgFile, mimeType: "application/octet-stream", bytes: pngBytes.length }),
    JSON.stringify({ path: tmp, mimeType: "image/png", bytes: 10 }),
    "{malformed",
  ];
  fs.writeFileSync(queueFile, lines.join("\n") + "\n");

  const images = consumeQueuedImages(queueFile);
  assert.deepEqual(images, [
    { type: "image", mimeType: "image/png", data: pngBytes.toString("base64") },
    { type: "image", mimeType: "image/webp", data: "AAAA" },
  ]);
  assert.equal(fs.existsSync(queueFile), false);
});
