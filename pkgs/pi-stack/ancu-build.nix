{
  lib,
  stdenvNoCC,
  python3,
  rea,
  pi-coding-agent,
  extraExtensions ? [],
  defaultModel ? "",
  optchatBranchMemory,
  exaCli,
  imgRead,
  agent-browser,
  agentBrowserSkill,
  xonsh,
  defaultTimeoutExtension ? ./extensions/default-timeout.ts,
  bashToolExtension ? ./extensions/bash-tool.ts,
  autoContinueExtension ? ./extensions/auto-continue.ts,
}:

stdenvNoCC.mkDerivation {
  pname = "ancu-build";
  version = "0.7.0";
  dontUnpack = true;
  nativeBuildInputs = [ python3 ];

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/bin" "$out/share/ancu-build"

    # 1. Distilled Agent-Native Computer Use builder instructions
    #    Passed via --append-system-prompt to the isolated child pi run ONLY (never main chat).
    cat > "$out/share/ancu-build/builder-prompt.md" << 'BUILDER_MD'
# Agent-Native Computer Use Builder (CLI Target)

Your job is to inspect a target application (binary, Electron/JS bundle, Python-embedded app, or installed Linux package), discover its real internal state and callable interfaces using REA and live testing, and build a **reusable standalone CLI** (NOT an MCP server) plus a **concise `SKILL.md`**.

## Environment, Timeouts & Persistence

- Provided env vars: `ANCU_TARGET` (target path), `ANCU_OUT_DIR` (output directory, also referred to as `OUT_DIR`), `ANCU_NAME` (adapter slug).
- Shell calls default to a **120-second timeout** (`default-timeout.ts`). For long `rea` analyses, builds, or slow app launches, pass an explicit larger `timeout` parameter on your `bash` call.
- **There is no artificial tool-call limit in this harness.** Do NOT stop after Phase 1 or Phase 2 to print deliverables inline. A completion guard will automatically continue the run if you stop without finishing. Only after all three deliverables (`OUT_DIR/bin/<name>-ctl`, `OUT_DIR/SKILL.md`, `OUT_DIR/REPORT.md`) are written, executable, and verified end-to-end, finish by running: `echo "ANCU-BUILD TASK COMPLETED"`

## On-Demand Analysis Tools (Self-Install in Workspace)

Install whatever extra reverse-engineering, debugging, or dynamic-inspection tools the target actually needs — do not settle for weaker methods just because a tool is not preinstalled:
- Detect what package managers are available in the current environment and install ephemerally or into the isolated workspace whenever possible (never modify system configuration repositories or global user config).
- **Native / system tools** (`frida-tools`, `rizin`, `ghidra`, `gdb`, `strace`, `ltrace`, `binutils`, `Xvfb`, `xdotool`, `wmctrl`, `xprop`, `patchelf`, `asar`, etc.): use whatever ephemeral/local mechanism the host provides (for example, portable prebuilt archives unpacked into the workspace, `nix shell`, `brew`, `apt`/`dnf`/`pacman`, or `winget`/`scoop` — whichever matches the host OS and permissions).
- **Python packages / custom helpers** (e.g. `frida`, `pyelftools`, `python-xlib`, `capstone`, or small target-specific `apptool`/`memtool`-style inspection scripts): install into a scratch venv inside your isolated workspace (`python3 -m venv .venv && .venv/bin/pip install ...` or `uv`).
- **Node packages** (e.g. `@electron/asar`, `esbuild`): use a scratch folder inside your isolated workspace (`npm --prefix "$PWD/.npm" install ...`).
- Prefer lightweight tools first; only pull heavy engines like Ghidra when static inspection/exports/strings/runtime probing cannot resolve what you need.

## Hard Output Contract

Write deliverables strictly inside `OUT_DIR` (`$ANCU_OUT_DIR`):
1. `OUT_DIR/bin/<name>-ctl` — executable CLI (`chmod +x`) supporting `--help`, structured output (`--json` where appropriate), explicit error messages, and clean exit codes.
2. `OUT_DIR/SKILL.md` — concise CLI-oriented skill (< 2000 bytes if possible) with valid YAML frontmatter:
   - `name: <name>`
   - `description: "..."` — **always double-quoted** so colons inside the text cannot break YAML parsing
   - `hidden: true`
   - body describing verified commands, flags, and limitations.
3. `OUT_DIR/REPORT.md` — short factual summary of: what was discovered inside the app, how the adapter talks to it (internal API / IPC / Electron / Python / memory / fallback), exact verification commands run and their real results, and any known limits.

Do NOT modify the user's system configuration or live production app data. Always test against an isolated workspace/temp profile.

## The 4-Phase Loop

### 1. Analyze (static & metadata first)
- Run `rea --help | grep -i <keyword>` to find only the relevant REA commands (never dump the full `rea --help`).
- Use `rea <cmd> --help` before invoking a command.
- Identify the application kind:
  - Electron / JS / web bundle -> `rea analyze-javascript-application`, `rea analyze-web-bundle`, inspect `app.asar` / IPC handlers / preload scripts / internal HTTP or WebSocket ports.
  - Python-embedded / Qt / GTK / native ELF -> inspect exported symbols, embedded interpreters, D-Bus/IPC sockets, CLI flags, config/state files, RTTI/vtables.
  - Closed-source binary -> inspect exports/imports, strings, RTTI, and runtime behavior.
- Use `exa` (or `agent-browser` for JS-rendered pages) when external docs, flags, or API references help clarify behavior.
- Never stop at source-level guesses when shipped binaries or live behavior can confirm.

### 2. Test (verify hypotheses on the running app)
- Launch the app inside an isolated profile/temp directory whenever possible.
- Test real state reads and operations live before building the final CLI.
- Use `img-read` whenever visually checking a GUI screenshot or rendered artifact helps verify state.
- **Avoid classic RE traps** (from `MIT-MI/Agent-Native-Computer-Use-Code` `RE-LESSONS.md`):
  - **Do NOT filter out unexpected values** (e.g., negative coords, non-pixel internal units, non-UTF8 fields). Inspect unfiltered values first and fit transforms from multiple observations.
  - **Test during active state**, not idle/finished/empty screens.
  - **Confirm you read the right function** (e.g., updater/action vs initializer/constructor).
  - **Never hardcode PIDs or ephemeral addresses** across restarts; resolve processes/sockets/ports dynamically on every call.
  - **Thread safety**: when calling internal GUI/interpreter APIs from an injected script, dispatch calls onto the application's main thread.
  - **Do NOT settle for OCR/screenshots/GUI clicking** when a real internal API, IPC, DBus, embedded interpreter, or memory structure is reachable. Use GUI automation only for the narrow parts that truly have no internal interface — and disclose it honestly in `REPORT.md`.

### 3. Build (clean CLI, not MCP)
- Build a cohesive command surface where each subcommand performs a meaningful whole operation (e.g. `status`, `list`, `get`, `set`, `export`, `run`), rather than raw clicks or arbitrary script-eval backdoors.
- Keep arguments descriptive of domain operations and data.
- Return structured, honest errors (never fabricate success on timeout or missing state).
- Respect existing conventions: `OUT_DIR/bin/<name>-ctl` must work even when invoked from another working directory.

### 4. Check (real end-to-end verification)
- Run `OUT_DIR/bin/<name>-ctl --help` and exercise every key subcommand against the real isolated target.
- Test at least one failure path (missing file, bad ID, app not running) and verify non-zero exit + clear error.
- Re-check generated artifacts exist and are executable.
- Write `OUT_DIR/SKILL.md` and `OUT_DIR/REPORT.md` from verified behavior only.
BUILDER_MD

    # 1b. Completion guard extension (ONLY loaded in the isolated child pi run!)
    #     Prevents premature text-only stops and requires `echo "ANCU-BUILD TASK COMPLETED"`
    #     with all 3 deliverables present on disk before allowing the run to settle.
    cat > "$out/share/ancu-build/ancu-completion-guard.ts" << 'GUARD_TS'
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const COMPLETION_MARKER = "ANCU-BUILD TASK COMPLETED";
const DEFAULT_MAX_CONTINUATIONS = 10;
const STATUS_KEY = "ancu-completion-guard";

function parseMaxContinuations(raw: string | undefined = process.env.ANCU_MAX_CONTINUATIONS): number {
  if (raw === undefined || raw === "") return DEFAULT_MAX_CONTINUATIONS;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MAX_CONTINUATIONS;
}

function resultText(result: any): string {
  const content = result?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("\n");
}

export function hasCompletionMarker(result: any): boolean {
  const text = resultText(result);
  if (!text) return false;
  return text.split(/\r?\n/).some((line) => line.trim() === COMPLETION_MARKER);
}

export function missingDeliverables(outDir: string | undefined, name: string | undefined): string[] {
  if (!outDir) return ["ANCU_OUT_DIR not set"];
  const missing: string[] = [];
  const binDir = join(outDir, "bin");
  let hasExec = false;
  if (name) {
    const preferred = join(binDir, `''${name}-ctl`);
    if (existsSync(preferred)) {
      try {
        accessSync(preferred, constants.X_OK);
        hasExec = statSync(preferred).isFile();
      } catch {}
    }
  }
  if (!hasExec && existsSync(binDir)) {
    try {
      for (const entry of readdirSync(binDir)) {
        const full = join(binDir, entry);
        try {
          if (statSync(full).isFile()) {
            accessSync(full, constants.X_OK);
            hasExec = true;
            break;
          }
        } catch {}
      }
    } catch {}
  }
  if (!hasExec) missing.push(`''${binDir}/''${name || "<name>"}-ctl (executable)`);

  for (const fname of ["SKILL.md", "REPORT.md"]) {
    const p = join(outDir, fname);
    try {
      if (!existsSync(p) || statSync(p).size === 0) missing.push(p);
    } catch {
      missing.push(p);
    }
  }
  return missing;
}

export interface GuardOptions {
  outDir?: string;
  name?: string;
  maxContinuations?: number;
}

export default function (pi: ExtensionAPI, options: GuardOptions = {}) {
  const outDir = options.outDir ?? process.env.ANCU_OUT_DIR;
  const name = options.name ?? process.env.ANCU_NAME;
  const maxContinuations = options.maxContinuations ?? parseMaxContinuations();

  let completed = false;
  let continuations = 0;
  let lastMissing: string[] = [];

  pi.on("tool_execution_end", (event: any) => {
    if (event?.isError) return;
    if (event?.toolName !== "bash" && event?.toolName !== "xonsh") return;
    if (!hasCompletionMarker(event?.result)) return;

    const missing = missingDeliverables(outDir, name);
    if (missing.length === 0) {
      completed = true;
      lastMissing = [];
    } else {
      lastMissing = missing;
    }
  });

  pi.on("agent_before_settle", (event: any, ctx: any) => {
    if (ctx?.signal?.aborted) return;
    if (event?.outcome === "error" || event?.continue === true) return; // Let auto-continue.ts handle transient API retries (even when suppressed to outcome:"completed")
    if (completed) return;
    if (maxContinuations <= 0 || continuations >= maxContinuations) return;

    continuations++;
    const missing = lastMissing.length > 0 ? lastMissing : missingDeliverables(outDir, name);
    const reason =
      missing.length > 0
        ? `Required deliverable(s) still missing on disk: ''${missing.join(", ")}.`
        : `Deliverables appear present, but completion marker was not confirmed.`;
    lastMissing = [];

    try {
      ctx?.ui?.setStatus?.(STATUS_KEY, `Continuing build (''${continuations}/''${maxContinuations})`);
    } catch {}

    const prompt =
      `[ancu-completion-guard] You have not finished the build yet (reminder ''${continuations}/''${maxContinuations}). ` +
      `''${reason} Continue executing the remaining Analyze/Test/Build/Check steps — do NOT print deliverables inline. ` +
      `Only after all three files exist in ''${outDir || "OUT_DIR"} (bin/''${name || "<name>"}-ctl executable, SKILL.md, REPORT.md) ` +
      `and are verified end-to-end, run: echo "''${COMPLETION_MARKER}"`;

    return {
      entries: [
        ...(Array.isArray(event?.entries) ? event.entries : []),
        {
          type: "custom_message",
          customType: "ancu-completion-guard",
          content: prompt,
          display: false,
        },
      ],
      continue: true,
    };
  });
}
GUARD_TS

    # 2. Main CLI executable: ancu-build (daemon-first: start / status / logs / stop)
    cat > "$out/bin/ancu-build" << 'PY_EOF'
#!__PY3__/bin/python3
"""ancu-build: Daemonized isolated pi-stack + REA CLI builder (start/status/logs/stop)."""

from __future__ import annotations

import argparse
import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

DEFAULT_MODEL = "__DEFAULT_MODEL__"
REA_BIN_DIR = "__REA__/bin"
EXA_BIN_DIR = "__EXA__/bin"
IMG_READ_BIN_DIR = "__IMG_READ__/bin"
AGENT_BROWSER_BIN_DIR = "__AGENT_BROWSER__/bin"
XONSH_BIN_DIR = "__XONSH__/bin"

PI_BIN = "__PI__/bin/pi"
BUILDER_PROMPT_FILE = "__OUT__/share/ancu-build/builder-prompt.md"

EXTENSIONS = (
    __EXTRA_EXTENSIONS__
    "__AUTO_CONTINUE__",
    "__DEFAULT_TIMEOUT__",
    "__BASH_TOOL__",
    "__OPTCHAT_BRANCH_MEMORY__/lib/node_modules/pi-optchat-branch-memory",
    "__OUT__/share/ancu-build/ancu-completion-guard.ts",
)

SKILLS = (
    "__REA__/share/rea/skills/reverse-engineer-anything",
    "__EXA__/share/exa-cli/SKILL.md",
    "__IMG_READ__/share/img-read/SKILL.md",
    "__AGENT_BROWSER_SKILL__",
)


def state_dir() -> Path:
    raw = os.environ.get("ANCU_STATE_DIR")
    if raw:
        return Path(raw).expanduser().resolve(strict=False)
    return (Path.home() / ".local" / "state" / "ancu-build" / "jobs").resolve(strict=False)


def slugify(raw: str) -> str:
    base = re.sub(r"[^a-zA-Z0-9._-]+", "-", raw.strip().lower()).strip("-._")
    base = re.sub(r"-{2,}", "-", base)
    return base[:48] or "app"


def is_inside(child: Path, parent: Path) -> bool:
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def utc_now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def write_state(path: Path, data: dict[str, object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def read_state(path: Path) -> dict[str, object]:
    return json.loads(path.read_text(encoding="utf-8"))


def pid_alive(pid: object) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def build_prompt(target: Path, name: str, out_dir: Path, workspace: Path, goal: str | None) -> str:
    goal_block = (
        f"\nRequested operations / goal:\n{goal.strip()}\n"
        if goal and goal.strip()
        else "\nNo narrow task list was supplied: inspect the application and design a cohesive, general-purpose CLI covering its core read/inspect/modify/export operations.\n"
    )
    return (
        f"Build a reusable standalone CLI adapter and lean SKILL.md for the target application below.\n"
        f"Follow the builder instructions in your system prompt (4-phase loop: Analyze -> Test -> Build -> Check) and use the `rea` CLI "
        f"(plus the `reverse-engineer-anything`, `exa`, `agent-browser`, `img-read` skills) as needed.\n\n"
        f"- Target path: {target}\n"
        f"- Adapter slug: {name}\n"
        f"- Expected CLI path: {out_dir / 'bin' / f'{name}-ctl'}\n"
        f"- Output directory (OUT_DIR): {out_dir}\n"
        f"- Isolated scratch workspace: {workspace}\n"
        f"- REA binary: {REA_BIN_DIR}/rea\n"
        f"{goal_block}\n"
        f"Required deliverables before finishing:\n"
        f"1. `{out_dir / 'bin' / f'{name}-ctl'}` (executable, supports `--help`)\n"
        f"2. `{out_dir / 'SKILL.md'}` (lean CLI skill with valid YAML frontmatter and double-quoted `description`)\n"
        f"3. `{out_dir / 'REPORT.md'}` (factual summary of findings, live verification commands/results, and limitations)\n"
        f"\nDo not touch the user's system configuration or live production app data."
    )


def build_pi_command(
    *,
    pi_bin: str,
    model: str,
    thinking: str | None,
    agent_dir: Path,
    session_dir: Path,
    prompt: str,
    session_file: Path | None = None,
) -> list[str]:
    cmd = [
        pi_bin,
        "--print",
        "--mode", "text",
        "--model", model,
        "--agent-dir", str(agent_dir),
        "--session-dir", str(session_dir),
    ]
    if session_file is not None:
        cmd.extend(["--session", str(session_file)])
    cmd.extend([
        "--append-system-prompt", BUILDER_PROMPT_FILE,
        "--no-extensions",
    ])
    for ext in EXTENSIONS:
        cmd.extend(["-e", ext])
    cmd.append("--no-skills")
    for skill in SKILLS:
        cmd.extend(["--skill", skill])
    cmd.extend([
        "--no-mcp",
        "--no-context-files",
        "--approve",
    ])
    if thinking:
        cmd.extend(["--thinking", thinking])
    cmd.extend(["--", prompt])
    return cmd


def check_deliverables(out_dir: Path, name: str) -> dict[str, object]:
    cli_path = out_dir / "bin" / f"{name}-ctl"
    skill_path = out_dir / "SKILL.md"
    report_path = out_dir / "REPORT.md"
    bin_dir = out_dir / "bin"
    extra_bins = []
    if bin_dir.is_dir():
        extra_bins = sorted(
            str(p) for p in bin_dir.iterdir() if p.is_file() and os.access(p, os.X_OK)
        )
    cli_exists = cli_path.is_file() and os.access(cli_path, os.X_OK)
    if not cli_exists and extra_bins:
        cli_path = Path(extra_bins[0])
        cli_exists = True
    return {
        "cli_ok": cli_exists,
        "cli_path": str(cli_path) if cli_exists else None,
        "skill_ok": skill_path.is_file() and skill_path.stat().st_size > 0,
        "skill_path": str(skill_path) if skill_path.is_file() else None,
        "report_ok": report_path.is_file() and report_path.stat().st_size > 0,
        "report_path": str(report_path) if report_path.is_file() else None,
        "executables": extra_bins,
    }


def summarize_session(session_dir: Path) -> dict[str, object]:
    if not session_dir.is_dir():
        return {"entries": 0, "tool_calls": 0, "last_tool": None, "recent_steps": []}
    files = sorted(session_dir.glob("*.jsonl"))
    if not files:
        return {"entries": 0, "tool_calls": 0, "last_tool": None, "recent_steps": []}
    latest = files[-1]
    entries = 0
    tool_calls = 0
    last_tool = None
    steps: list[str] = []
    try:
        for line in latest.read_text(encoding="utf-8", errors="replace").splitlines():
            if not line.strip():
                continue
            entries += 1
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            msg = obj.get("message") or {}
            if obj.get("type") != "message":
                continue
            role = msg.get("role")
            if role == "assistant":
                for c in msg.get("content") or []:
                    if c.get("type") == "toolCall":
                        tool_calls += 1
                        name = c.get("name") or "tool"
                        last_tool = name
                        cmd = str((c.get("arguments") or {}).get("command") or "").strip().splitlines()
                        hint = (cmd[0][:80] if cmd else "")
                        steps.append(f"call {name}: {hint}".strip())
            elif role == "toolResult":
                err = bool(msg.get("isError"))
                steps.append(f"result {msg.get('toolName')}: {'ERROR' if err else 'ok'}")
    except OSError:
        pass
    return {
        "session_file": str(latest),
        "entries": entries,
        "tool_calls": tool_calls,
        "last_tool": last_tool,
        "recent_steps": steps[-10:],
    }


def run_job_worker(state_file: Path) -> int:
    job = read_state(state_file)
    name = str(job["name"])
    target = Path(str(job["target"]))
    out_dir = Path(str(job["out_dir"]))
    workspace = Path(str(job["workspace"]))
    session_dir = Path(str(job["session_dir"]))
    log_path = Path(str(job["log_path"]))
    agent_dir = Path(str(job["agent_dir"]))
    install_skill = bool(job.get("install_skill"))
    cmd = list(job["command"])

    (out_dir / "bin").mkdir(parents=True, exist_ok=True)
    session_dir.mkdir(parents=True, exist_ok=True)

    env = os.environ.copy()
    env.setdefault("NO_PROXY", "localhost,127.0.0.1,::1,100.*,192.168.*")
    env.setdefault("no_proxy", env["NO_PROXY"])
    extra_path = ":".join([
        REA_BIN_DIR,
        EXA_BIN_DIR,
        IMG_READ_BIN_DIR,
        AGENT_BROWSER_BIN_DIR,
        XONSH_BIN_DIR,
    ])
    env["PATH"] = extra_path + ":" + env.get("PATH", "")
    env["ANCU_TARGET"] = str(target)
    env["ANCU_OUT_DIR"] = str(out_dir)
    env["ANCU_NAME"] = name

    stopped = False
    child: subprocess.Popen[str] | None = None

    def handle_stop(signum, _frame):
        nonlocal stopped
        stopped = True
        if child is not None and child.poll() is None:
            try:
                child.terminate()
            except OSError:
                pass

    signal.signal(signal.SIGTERM, handle_stop)
    signal.signal(signal.SIGINT, handle_stop)

    job["worker_pid"] = os.getpid()
    job["status"] = "running"
    job["started_at"] = utc_now_iso()
    write_state(state_file, job)

    rc = -1
    with log_path.open("a", encoding="utf-8") as log_f:
        child = subprocess.Popen(
            cmd,
            cwd=str(workspace),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log_f,
            stderr=subprocess.STDOUT,
            text=True,
        )
        job["pid"] = child.pid
        write_state(state_file, job)
        rc = child.wait()

    deliverables = check_deliverables(out_dir, name)
    installed_skill = None
    ok = (not stopped) and (rc == 0) and bool(deliverables["cli_ok"]) and bool(deliverables["skill_ok"])

    if ok and install_skill and deliverables["skill_path"]:
        dest_dir = agent_dir / "skills" / name
        dest_dir.mkdir(parents=True, exist_ok=True)
        dest_link = dest_dir / "SKILL.md"
        if dest_link.exists() or dest_link.is_symlink():
            dest_link.unlink()
        dest_link.symlink_to(Path(str(deliverables["skill_path"])))
        installed_skill = str(dest_link)

    if stopped:
        status = "stopped"
    elif ok:
        status = "ok"
    elif rc == 0:
        status = "incomplete"
    else:
        status = "failed"

    job.update({
        "status": status,
        "exit_code": rc,
        "finished_at": utc_now_iso(),
        "installed_skill": installed_skill,
        **deliverables,
    })
    write_state(state_file, job)
    return 0 if ok else (rc or 1)


def cmd_start(args: argparse.Namespace) -> int:
    target = Path(args.target).expanduser().resolve(strict=False)
    if not args.allow_missing and not target.exists():
        print(f"ancu-build: target does not exist: {target}", file=sys.stderr)
        return 2

    name = slugify(args.name or target.name)
    out_dir = Path(args.out).expanduser().resolve(strict=False) if args.out else (
        Path.home() / ".local" / "share" / "ancu-tools" / name
    ).resolve(strict=False)

    if is_inside(out_dir, Path("/etc/nixos")):
        print(f"ancu-build: refusing to write output inside /etc/nixos: {out_dir}", file=sys.stderr)
        return 2

    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    workspace = Path(args.workspace).expanduser().resolve(strict=False) if args.workspace else (
        Path.home() / ".cache" / "ancu-build" / f"{name}-{stamp}"
    ).resolve(strict=False)
    session_dir = workspace / "sessions"
    log_path = workspace / "build.log"
    agent_dir = Path(args.agent_dir).expanduser().resolve(strict=False)
    state_file = state_dir() / f"{name}.json"

    prompt = build_prompt(target, name, out_dir, workspace, args.goal)
    cmd = build_pi_command(
        pi_bin=os.environ.get("ANCU_PI_BIN", PI_BIN),
        model=args.model,
        thinking=args.thinking,
        agent_dir=agent_dir,
        session_dir=session_dir,
        prompt=prompt,
    )

    if args.print_prompt:
        print(prompt)
        if not args.dry_run:
            return 0

    if args.dry_run:
        summary = {
            "status": "dry-run",
            "name": name,
            "target": str(target),
            "out_dir": str(out_dir),
            "workspace": str(workspace),
            "state_file": str(state_file),
            "model": args.model,
            "command": cmd,
        }
        if args.json:
            print(json.dumps(summary, indent=2, ensure_ascii=False))
        else:
            print(f"name:       {name}")
            print(f"target:     {target}")
            print(f"out_dir:    {out_dir}")
            print(f"workspace:  {workspace}")
            print(f"state_file: {state_file}")
            print(f"model:      {args.model}")
            print("command:")
            for part in cmd[:-1]:
                print(f"  {part}")
            print(f"  <prompt: {len(prompt)} chars>")
        return 0

    # Refuse double-starting an already live job with the same name
    if state_file.is_file():
        existing = read_state(state_file)
        if existing.get("status") == "running" and (
            pid_alive(existing.get("worker_pid")) or pid_alive(existing.get("pid"))
        ):
            print(f"ancu-build: job '{name}' is already running (pid={existing.get('pid')}); use status/logs/stop.", file=sys.stderr)
            return 1

    (out_dir / "bin").mkdir(parents=True, exist_ok=True)
    session_dir.mkdir(parents=True, exist_ok=True)

    job: dict[str, object] = {
        "name": name,
        "status": "starting",
        "target": str(target),
        "out_dir": str(out_dir),
        "workspace": str(workspace),
        "session_dir": str(session_dir),
        "log_path": str(log_path),
        "agent_dir": str(agent_dir),
        "state_file": str(state_file),
        "model": args.model,
        "thinking": args.thinking,
        "install_skill": bool(args.install_skill),
        "created_at": utc_now_iso(),
        "command": cmd,
    }
    write_state(state_file, job)

    if args.foreground:
        rc = run_job_worker(state_file)
        final = read_state(state_file)
        if args.json:
            print(json.dumps(final, indent=2, ensure_ascii=False))
        else:
            print(f"[ancu-build] status={final['status']} exit_code={final.get('exit_code')}")
            print(f"  out_dir: {final['out_dir']}")
            print(f"  cli:     {final.get('cli_path') or 'MISSING'}")
            print(f"  skill:   {final.get('skill_path') or 'MISSING'}")
            print(f"  report:  {final.get('report_path') or 'MISSING'}")
            print(f"  log:     {final['log_path']}")
            if final.get("installed_skill"):
                print(f"  linked:  {final['installed_skill']}")
        return rc

    # Spawn detached daemon worker (returns immediately — never hit by pi's 120s bash timeout!)
    worker = subprocess.Popen(
        [sys.executable, str(Path(__file__).resolve()), "_run", "--state", str(state_file)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        close_fds=True,
    )
    job["worker_pid"] = worker.pid
    job["status"] = "running"
    write_state(state_file, job)

    info = {
        "status": "running",
        "name": name,
        "worker_pid": worker.pid,
        "target": str(target),
        "out_dir": str(out_dir),
        "workspace": str(workspace),
        "log_path": str(log_path),
        "state_file": str(state_file),
    }
    if args.json:
        print(json.dumps(info, indent=2, ensure_ascii=False))
    else:
        print(f"[ancu-build] started daemon job '{name}' (worker_pid={worker.pid})")
        print(f"  out_dir: {out_dir}")
        print(f"  log:     {log_path}")
        print(f"  status:  ancu-build status {name}")
        print(f"  logs:    ancu-build logs {name}")
        print(f"  stop:    ancu-build stop {name}")
    return 0


def refresh_job_status(path: Path) -> dict[str, object]:
    job = read_state(path)
    alive = pid_alive(job.get("worker_pid")) or pid_alive(job.get("pid"))
    if job.get("status") == "running" and not alive:
        deliverables = check_deliverables(Path(str(job["out_dir"])), str(job["name"]))
        job.update(deliverables)
        job["status"] = "ok" if (deliverables["cli_ok"] and deliverables["skill_ok"]) else "incomplete"
        job["finished_at"] = job.get("finished_at") or utc_now_iso()
        write_state(path, job)
    session = summarize_session(Path(str(job.get("session_dir") or "")))
    deliverables = check_deliverables(Path(str(job["out_dir"])), str(job["name"]))
    return {
        "name": job.get("name"),
        "status": job.get("status"),
        "alive": alive,
        "worker_pid": job.get("worker_pid"),
        "pid": job.get("pid"),
        "target": job.get("target"),
        "out_dir": job.get("out_dir"),
        "workspace": job.get("workspace"),
        "log_path": job.get("log_path"),
        "model": job.get("model"),
        "thinking": job.get("thinking"),
        "started_at": job.get("started_at") or job.get("created_at"),
        "finished_at": job.get("finished_at"),
        "exit_code": job.get("exit_code"),
        "installed_skill": job.get("installed_skill"),
        "session": session,
        **deliverables,
    }



def latest_session_file(session_dir: Path) -> Path | None:
    if not session_dir.is_dir():
        return None
    files = sorted(session_dir.glob("*.jsonl"))
    return files[-1] if files else None


def build_retry_prompt(
    *,
    name: str,
    target: Path,
    out_dir: Path,
    missing: list[str],
    note: str | None,
) -> str:
    parts = [
        f"Retry/resume the interrupted or incomplete ancu-build job for `{name}`.",
        f"Target: {target}",
        f"Output dir: {out_dir}",
    ]
    if missing:
        parts.append(f"Currently missing deliverable(s): {', '.join(missing)}.")
    else:
        parts.append("All deliverables exist on disk; verify them end-to-end and confirm completion.")
    if note:
        parts.append(f"Additional guidance: {note.strip()}")
    parts.append(
        f"Continue from the existing workspace and session state without redoing finished work. "
        f"When all three deliverables (`{out_dir}/bin/{name}-ctl`, `{out_dir}/SKILL.md`, `{out_dir}/REPORT.md`) "
        f"are verified end-to-end, run: echo \"ANCU-BUILD TASK COMPLETED\""
    )
    return "\n".join(parts)


def cmd_retry(args: argparse.Namespace) -> int:
    name = slugify(args.name)
    state_file = state_dir() / f"{name}.json"
    if not state_file.is_file():
        print(f"ancu-build: unknown job '{name}'", file=sys.stderr)
        return 1

    job = read_state(state_file)
    if job.get("status") == "running" and (
        pid_alive(job.get("worker_pid")) or pid_alive(job.get("pid"))
    ):
        print(
            f"ancu-build: job '{name}' is already running (pid={job.get('pid')}); use status/logs/stop.",
            file=sys.stderr,
        )
        return 1

    target = Path(str(job["target"]))
    out_dir = Path(str(job["out_dir"]))
    workspace = Path(str(job["workspace"]))
    session_dir = Path(str(job["session_dir"]))
    log_path = Path(str(job["log_path"]))
    agent_dir = Path(str(job["agent_dir"]))
    model = args.model or str(job.get("model") or DEFAULT_MODEL)
    thinking = args.thinking if args.thinking is not None else job.get("thinking")
    install_skill = bool(args.install_skill or job.get("install_skill"))

    session_file = None if args.fresh else latest_session_file(session_dir)
    deliverables = check_deliverables(out_dir, name)
    missing = [
        label
        for key, label in (
            ("cli_ok", f"bin/{name}-ctl (executable)"),
            ("skill_ok", "SKILL.md"),
            ("report_ok", "REPORT.md"),
        )
        if not deliverables.get(key)
    ]

    if session_file is not None:
        prompt = build_retry_prompt(
            name=name,
            target=target,
            out_dir=out_dir,
            missing=missing,
            note=args.note,
        )
    else:
        prompt = build_prompt(target=target, name=name, out_dir=out_dir, workspace=workspace, goal=args.note or None)

    cmd = build_pi_command(
        pi_bin=os.environ.get("ANCU_PI_BIN", PI_BIN),
        model=model,
        thinking=thinking,
        agent_dir=agent_dir,
        session_dir=session_dir,
        prompt=prompt,
        session_file=session_file,
    )

    retry_num = int(job.get("retries") or 0) + 1
    if args.dry_run:
        info = {
            "name": name,
            "mode": "resume" if session_file else "fresh",
            "retry": retry_num,
            "session_file": str(session_file) if session_file else None,
            "model": model,
            "thinking": thinking,
            "missing": missing,
            "command": cmd,
        }
        if args.json:
            print(json.dumps(info, indent=2, ensure_ascii=False))
        else:
            print(f"name:         {name}")
            print(f"mode:         {info['mode']} (retry #{retry_num})")
            print(f"session_file: {info['session_file'] or '(new session)'}")
            print(f"model:        {model}")
            print(f"missing:      {', '.join(missing) if missing else 'none'}")
            print("command:")
            for part in cmd[:-1]:
                print(f"  {part}")
            print(f"  <prompt: {len(prompt)} chars>")
        return 0

    (out_dir / "bin").mkdir(parents=True, exist_ok=True)
    session_dir.mkdir(parents=True, exist_ok=True)
    workspace.mkdir(parents=True, exist_ok=True)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8") as log_f:
        log_f.write(
            f"\n=== [ancu-build] retry #{retry_num} ({utc_now_iso()}) mode={'resume' if session_file else 'fresh'} model={model} ===\n"
        )

    job.update({
        "status": "starting",
        "model": model,
        "thinking": thinking,
        "install_skill": install_skill,
        "retries": retry_num,
        "retried_at": utc_now_iso(),
        "resumed_from_session": str(session_file) if session_file else None,
        "command": cmd,
    })
    job.pop("pid", None)
    job.pop("worker_pid", None)
    job.pop("exit_code", None)
    job.pop("finished_at", None)
    write_state(state_file, job)

    if args.foreground:
        rc = run_job_worker(state_file)
        final = read_state(state_file)
        if args.json:
            print(json.dumps(final, indent=2, ensure_ascii=False))
        else:
            print(f"[ancu-build] retry #{retry_num} status={final['status']} exit_code={final.get('exit_code')}")
            print(f"  out_dir: {final['out_dir']}")
            print(f"  cli:     {final.get('cli_path') or 'MISSING'}")
            print(f"  skill:   {final.get('skill_path') or 'MISSING'}")
            print(f"  report:  {final.get('report_path') or 'MISSING'}")
            print(f"  log:     {final['log_path']}")
        return rc

    worker = subprocess.Popen(
        [sys.executable, str(Path(__file__).resolve()), "_run", "--state", str(state_file)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        close_fds=True,
    )
    job["worker_pid"] = worker.pid
    job["status"] = "running"
    write_state(state_file, job)

    if args.json:
        print(json.dumps(job, indent=2, ensure_ascii=False))
    else:
        print(f"[ancu-build] retried '{name}' (retry #{retry_num}, mode={'resume' if session_file else 'fresh'}, worker_pid={worker.pid})")
        print(f"  status: ancu-build status {name}")
        print(f"  logs:   ancu-build logs {name}")
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    root = state_dir()
    if args.name:
        path = root / f"{slugify(args.name)}.json"
        if not path.is_file():
            print(f"ancu-build: unknown job '{args.name}'", file=sys.stderr)
            return 2
        info = refresh_job_status(path)
        if args.json:
            print(json.dumps(info, indent=2, ensure_ascii=False))
        else:
            sess = info["session"]
            print(f"job:        {info['name']} [{info['status']}] alive={info['alive']}")
            print(f"pids:       worker={info['worker_pid']} pi={info['pid']}")
            print(f"model:      {info['model']} (thinking={info['thinking']})")
            print(f"progress:   entries={sess['entries']} tool_calls={sess['tool_calls']} last_tool={sess['last_tool']}")
            print(f"out_dir:    {info['out_dir']}")
            print(f"cli:        {info['cli_path'] or 'MISSING'}")
            print(f"skill:      {info['skill_path'] or 'MISSING'}")
            print(f"report:     {info['report_path'] or 'MISSING'}")
            print(f"log:        {info['log_path']}")
        return 0

    files = sorted(root.glob("*.json")) if root.is_dir() else []
    items = [refresh_job_status(f) for f in files]
    if args.json:
        print(json.dumps(items, indent=2, ensure_ascii=False))
    elif not items:
        print("No ancu-build jobs recorded.")
    else:
        for it in items:
            s = it["session"]
            print(f"{it['name']:24s} {str(it['status']):12s} alive={str(it['alive']):5s} tools={s['tool_calls']:3d} cli={bool(it['cli_ok'])} skill={bool(it['skill_ok'])}")
    return 0


def cmd_logs(args: argparse.Namespace) -> int:
    path = state_dir() / f"{slugify(args.name)}.json"
    if not path.is_file():
        print(f"ancu-build: unknown job '{args.name}'", file=sys.stderr)
        return 2
    job = read_state(path)
    if args.steps > 0:
        sess = summarize_session(Path(str(job.get("session_dir") or "")))
        print(f"=== Recent session steps (entries={sess['entries']}, tool_calls={sess['tool_calls']}) ===")
        for line in sess["recent_steps"][-args.steps:]:
            print(f"  {line}")
    log_path = Path(str(job.get("log_path") or ""))
    print(f"=== {log_path} (last {args.tail} lines) ===")
    if log_path.is_file():
        lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
        for line in lines[-args.tail:]:
            print(line)
    else:
        print("(no log file yet)")
    return 0


def cmd_stop(args: argparse.Namespace) -> int:
    path = state_dir() / f"{slugify(args.name)}.json"
    if not path.is_file():
        print(f"ancu-build: unknown job '{args.name}'", file=sys.stderr)
        return 2
    job = read_state(path)
    signaled = []
    for key in ("worker_pid", "pid"):
        pid = job.get(key)
        if pid_alive(pid):
            try:
                os.killpg(os.getpgid(int(pid)), signal.SIGTERM)
                signaled.append(int(pid))
            except (OSError, ValueError):
                try:
                    os.kill(int(pid), signal.SIGTERM)
                    signaled.append(int(pid))
                except OSError:
                    pass
    job["status"] = "stopped"
    job["finished_at"] = utc_now_iso()
    write_state(path, job)
    if args.json:
        print(json.dumps({"name": job["name"], "status": "stopped", "signaled": signaled}, indent=2))
    else:
        print(f"Stopped job '{job['name']}' (signaled={signaled}).")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ancu-build",
        description="Build a reusable standalone CLI adapter (+ lean SKILL.md) for a frequently used proprietary/GUI/binary app in a daemonized isolated full pi-stack + REA session (skip for websites, one-off clicks, or ordinary source repos).",
    )
    sub = parser.add_subparsers(dest="subcommand", required=True)

    p_start = sub.add_parser("start", help="Launch a build job in the background daemon mode (returns immediately)")
    p_start.add_argument("target", help="Path to target binary, Electron/JS bundle, or app directory")
    p_start.add_argument("--name", help="Adapter slug name (default: derived from target filename)")
    p_start.add_argument("--goal", help="Optional description of desired CLI operations")
    p_start.add_argument("--out", help="Output directory (default: ~/.local/share/ancu-tools/<name>)")
    p_start.add_argument("--workspace", help="Isolated scratch workspace (default: ~/.cache/ancu-build/<name>-<ts>)")
    p_start.add_argument(
        "--model",
        default=os.environ.get("ANCU_MODEL", DEFAULT_MODEL),
        help=f"Model pattern for the isolated pi run (default: {DEFAULT_MODEL})",
    )
    p_start.add_argument("--thinking", help="Optional thinking level override (off|minimal|low|medium|high|xhigh|max)")
    p_start.add_argument(
        "--agent-dir",
        default=os.environ.get("PI_CODING_AGENT_DIR", str(Path.home() / ".pi" / "agent")),
        help="Pi agent config dir (default: $PI_CODING_AGENT_DIR or ~/.pi/agent)",
    )
    p_start.add_argument("--install-skill", action="store_true", help="On success, symlink OUT_DIR/SKILL.md into <agent-dir>/skills/<name>/SKILL.md")
    p_start.add_argument("--allow-missing", action="store_true", help="Allow target path to not exist (useful for --dry-run)")
    p_start.add_argument("--dry-run", action="store_true", help="Print the isolated pi command without starting it")
    p_start.add_argument("--print-prompt", action="store_true", help="Print the full builder prompt")
    p_start.add_argument("--foreground", action="store_true", help="Run synchronously instead of spawning a daemon")
    p_start.add_argument("--json", action="store_true", help="Emit structured JSON output")

    p_status = sub.add_parser("status", help="Show progress and deliverable status for one or all jobs")
    p_status.add_argument("name", nargs="?", help="Job name (omit to list all jobs)")
    p_status.add_argument("--json", action="store_true", help="Emit structured JSON output")

    p_logs = sub.add_parser("logs", help="Show recent session steps and build.log tail for a job")
    p_logs.add_argument("name", help="Job name")
    p_logs.add_argument("--tail", type=int, default=40, help="Lines from build.log (default: 40)")
    p_logs.add_argument("--steps", type=int, default=10, help="Recent tool steps from session JSONL (default: 10)")

    p_stop = sub.add_parser("stop", help="Stop a running background build job")
    p_stop.add_argument("name", help="Job name")
    p_stop.add_argument("--json", action="store_true", help="Emit structured JSON output")

    p_retry = sub.add_parser("retry", help="Retry or resume a failed, stopped, or incomplete build job")
    p_retry.add_argument("name", help="Job name")
    p_retry.add_argument("--note", help="Optional extra guidance appended to the retry prompt")
    p_retry.add_argument("--model", help="Optional model override for the retry run")
    p_retry.add_argument("--thinking", help="Optional thinking level override (off|minimal|low|medium|high|xhigh|max)")
    p_retry.add_argument("--install-skill", action="store_true", help="On success, symlink OUT_DIR/SKILL.md into <agent-dir>/skills/<name>/SKILL.md")
    p_retry.add_argument("--fresh", action="store_true", help="Start a fresh session instead of resuming the latest .jsonl session")
    p_retry.add_argument("--dry-run", action="store_true", help="Print the retry command without launching it")
    p_retry.add_argument("--foreground", action="store_true", help="Run synchronously instead of spawning a daemon")
    p_retry.add_argument("--json", action="store_true", help="Emit structured JSON output")

    return parser


def main() -> int:
    if len(sys.argv) >= 4 and sys.argv[1] == "_run" and sys.argv[2] == "--state":
        return run_job_worker(Path(sys.argv[3]))
    parser = build_parser()
    args = parser.parse_args()
    if args.subcommand == "start":
        return cmd_start(args)
    if args.subcommand == "status":
        return cmd_status(args)
    if args.subcommand == "logs":
        return cmd_logs(args)
    if args.subcommand == "stop":
        return cmd_stop(args)
    if args.subcommand == "retry":
        return cmd_retry(args)
    if args.subcommand == "_run":
        return run_job_worker(Path(args.state))
    parser.error(f"Unknown subcommand: {args.subcommand}")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
PY_EOF

    substituteInPlace "$out/bin/ancu-build" \
      --replace-fail "__PY3__" "${python3}" \
      --replace-fail "__REA__" "${rea}" \
      --replace-fail "__PI__" "${pi-coding-agent}" \
      --replace-fail "__DEFAULT_MODEL__" "${defaultModel}" \
      --replace-fail "__EXTRA_EXTENSIONS__" ${lib.escapeShellArg (lib.concatMapStringsSep ",
    " (e: builtins.toJSON e) extraExtensions + lib.optionalString (extraExtensions != []) ",")} \
      --replace-fail "__OPTCHAT_BRANCH_MEMORY__" "${optchatBranchMemory}" \
      --replace-fail "__EXA__" "${exaCli}" \
      --replace-fail "__IMG_READ__" "${imgRead}" \
      --replace-fail "__AGENT_BROWSER__" "${agent-browser}" \
      --replace-fail "__AGENT_BROWSER_SKILL__" "${agentBrowserSkill}" \
      --replace-fail "__XONSH__" "${xonsh}" \
      --replace-fail "__DEFAULT_TIMEOUT__" "${defaultTimeoutExtension}" \
      --replace-fail "__BASH_TOOL__" "${bashToolExtension}" \
      --replace-fail "__AUTO_CONTINUE__" "${autoContinueExtension}" \
      --replace-fail "__OUT__" "$out"

    chmod +x "$out/bin/ancu-build"
    ${python3}/bin/python3 -m py_compile "$out/bin/ancu-build"

    # Generate SKILL.md directly from `ancu-build --help` (matching img-read.nix & exa-cli.nix)
    "$out/bin/ancu-build" --help > help.txt
    ${python3}/bin/python3 - << 'PYEOF' > "$out/share/ancu-build/SKILL.md"
import json
from pathlib import Path

text = Path("help.txt").read_text(encoding="utf-8")
parts = [p.strip() for p in text.strip().split("\n\n") if p.strip()]
usage = " ".join(parts[0].splitlines()) if parts else "usage: ancu-build {start,status,logs,stop}"
summary = " ".join(parts[1].splitlines()) if len(parts) > 1 else ""
desc = f"{summary} {usage}".strip() if summary else usage
body = "\n\n".join(parts[2:]).strip()
print("---")
print("name: ancu-build")
print(f"description: {json.dumps(desc, ensure_ascii=False)}")
print("allowed-tools: Bash(ancu-build:*)")
print("hidden: true")
print("---")
print()
print(body)
PYEOF

    runHook postInstall
  '';

  meta = with lib; {
    description = "Daemonized isolated full pi-stack + REA CLI builder inspired by Agent-Native Computer Use";
    homepage = "https://mit-mi.github.io/Agent-Native-Computer-Use/";
    license = licenses.mit;
    mainProgram = "ancu-build";
    platforms = [ "x86_64-linux" ];
  };
}
