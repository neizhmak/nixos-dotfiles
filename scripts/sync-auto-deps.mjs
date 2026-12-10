#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const ROOT = "/etc/nixos";
const TARGETS = [
  {
    name: "pi-web",
    registryUrl: "https://registry.npmjs.org/@agegr%2fpi-web/latest",
    depsDir: path.join(ROOT, "pkgs/pi-stack/web-deps"),
    nixFile: path.join(ROOT, "pkgs/pi-stack/web.nix"),
    pkgName: "pi-web-runtime-deps",
  },
  {
    name: "pi-coding-agent",
    registryUrl: "https://registry.npmjs.org/@earendil-works%2fpi-coding-agent/latest",
    depsDir: path.join(ROOT, "pkgs/pi-stack/pi-coding-agent-deps"),
    nixFile: path.join(ROOT, "pkgs/pi-stack/pi-coding-agent-overlay.nix"),
    pkgName: "pi-coding-agent-runtime-deps",
  },
];

function sameDeps(a, b) {
  return JSON.stringify(a ?? {}, Object.keys(a ?? {}).sort()) ===
         JSON.stringify(b ?? {}, Object.keys(b ?? {}).sort());
}

for (const t of TARGETS) {
  try {
    const res = await fetch(t.registryUrl, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      console.error(`[sync-auto-deps] ${t.name}: HTTP ${res.status}, keeping existing deps`);
      continue;
    }
    const meta = await res.json();
    const pkgJsonPath = path.join(t.depsDir, "package.json");
    const current = fs.existsSync(pkgJsonPath)
      ? JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"))
      : { dependencies: {} };

    const nextDeps = meta.dependencies ?? {};
    if (sameDeps(current.dependencies, nextDeps) && fs.existsSync(path.join(t.depsDir, "package-lock.json"))) {
      console.log(`[sync-auto-deps] ${t.name}: dependencies unchanged (${meta.version})`);
      continue;
    }

    console.log(`[sync-auto-deps] ${t.name}: updating deps for ${meta.version}...`);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sync-deps-"));
    try {
      const nextPkgJson = {
        name: t.pkgName,
        version: meta.version,
        private: true,
        dependencies: nextDeps,
      };
      fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify(nextPkgJson, null, 2) + "\n");
      execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts"], {
        cwd: tmp,
        stdio: "pipe",
        timeout: 90_000,
      });
      const newHash = execFileSync("prefetch-npm-deps", [path.join(tmp, "package-lock.json")], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 90_000,
      }).trim().split(/\s+/).pop();
      if (!/^sha256-[A-Za-z0-9+/=]+$/.test(newHash)) {
        throw new Error(`unexpected prefetch-npm-deps output: ${newHash}`);
      }

      const nixSrc = fs.readFileSync(t.nixFile, "utf8");
      const hashRe = /(npmDeps\s*=\s*(?:prev\.)?fetchNpmDeps\s*\{[\s\S]*?hash\s*=\s*")sha256-[^"]+(")/;
      if (!hashRe.test(nixSrc)) {
        throw new Error(`could not locate npmDeps hash in ${t.nixFile}`);
      }
      const nextNixSrc = nixSrc.replace(hashRe, `$1${newHash}$2`);

      fs.mkdirSync(t.depsDir, { recursive: true });
      fs.copyFileSync(path.join(tmp, "package.json"), path.join(t.depsDir, "package.json"));
      fs.copyFileSync(path.join(tmp, "package-lock.json"), path.join(t.depsDir, "package-lock.json"));
      fs.writeFileSync(t.nixFile, nextNixSrc);
      console.log(`[sync-auto-deps] ${t.name}: synced to ${meta.version} (${newHash})`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } catch (err) {
    console.error(`[sync-auto-deps] ${t.name}: failed (${err.message}), keeping existing deps`);
  }
}
