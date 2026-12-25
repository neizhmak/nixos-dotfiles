# AGENTS.md

Operational guide for agents editing `/etc/nixos`.

## Core Invariants

1. **No secrets in repo or Nix store.** Runtime secret paths (`codeConfigFile`, `tailscaleAuthKeyFile`) must remain absolute strings, never Nix paths/imports. Do not commit credentials, keys, or host-specific tailnet IPs/DNS.
2. **Track new files before Nix evaluation.** Flakes ignore untracked files; `nixos-rebuild-latest` aborts if any untracked files exist. Run `git add <files>` before building or checking.
3. **Commit completed changes.** Do not leave finished work uncommitted; commit only the files relevant to the task with a clear message.
4. **Preserve zero-downtime service patterns.** Long-lived services (`easycliproxyapi`, `gemini-gateway`, `freehand-web`, `pi-stack`) use loopback proxies, `zero-downtime-proxy-supervisor.mjs`, or rollover scripts with `desired-unit-id` / `.running-unit-id`. Keep health checks and `OOMPolicy=continue` intact so active sessions are not killed.
5. **Respect the WSL/native split.** Gate WSL-specific config on `portable.platform == "wsl"` inside `modules/wsl/`. Do not touch global `.wslconfig`.
6. **Runtime patching for `pi-web`.** `pkgs/pi-stack/default.nix` stages a small writable runtime dir over the Nix store package (for rotating Next.js manifests, CSS hiding compaction buttons, and `/api/models/refresh`). Prefer adjusting the wrapper over rebuilding `pi-web` unnecessarily.

## Where to Edit

- Host defaults (non-secret): `host.nix`, `modules/options.nix`.
- System services & timers: `modules/*.nix`, `modules/wsl/*.nix`, `pkgs/pi-stack/module.nix`.
- Package pins & updates: `pkgs/` — keep `update_pkg` / `update_npm_lock_pkg` entries in `modules/system-update.nix` aligned when adding/renaming updatable packages.
- Proxies/rollovers/WSL scripts: `scripts/` and `scripts/wsl/`.
- Tests: `tests/test_*.py` (Python `unittest`, run by `nix flake check`) and `tests/pi-stack/*.test.mjs` (Node test runner).

## Verification

- `python3` may not be on the default system `PATH`; use `nix flake check` or `nix shell nixpkgs#python3 ...` when running Python helpers manually.
- Before switching:
  ```bash
  git add <changed-or-new-files>
  nixos-rebuild-latest --check-only --offline
  ```
  This builds `nixosConfigurations.nixos.config.system.build.toplevel` and `checks.x86_64-linux.helpers`.
- If modifying `pkgs/pi-stack/extensions/*.ts`, also run:
  ```bash
  node --test tests/pi-stack/*.test.mjs
  ```
- Activate only with: `nixos-rebuild-latest switch --offline` (or without `--offline` when intentionally updating flake inputs and external pins).
- `nixos-rebuild-latest` automatically rolls back individual package pins if `nix-update` or npm lockfile updates fail to build.
