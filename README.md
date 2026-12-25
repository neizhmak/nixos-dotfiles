# Portable NixOS-WSL Services

Declarative NixOS flake (`x86_64-linux`) running local AI/proxy/dev services with WSL support, Tailscale remote access, and zero-downtime service rollovers.

## Layout

- `flake.nix` / `default.nix` — flake inputs (`nixpkgs` unstable, `nixpkgs-stable` 26.05, `nixos-wsl`, `flake-compat`), `nixosConfigurations.nixos`, packages, `checks.x86_64-linux.helpers`, and `nixosModules.pi-stack`.
- `configuration.nix`, `host.nix` — base system config and non-secret host settings (`portable.*`).
- `modules/` — NixOS modules:
  - `options.nix` — `portable.*` options (`user`, `hostname`, `platform`, ports, secret paths, `proxyUrl`, `windowsAutostart`).
  - `code-server.nix` — `code-server` on loopback (from `nixpkgs-stable`) + `nixos-secrets` CLI.
  - `tailscale.nix` — `tailscaled` (auto proxy fallback), enrollment, and exclusive Funnel routing.
  - `remote-access.nix` — `sshd` socket bound to the Tailscale interface with key-only auth.
  - `easycliproxyapi.nix` — EasyCLIProxyAPI WebUI + CLIProxyAPI core + zero-downtime proxy & rollover.
  - `gemini-gateway.nix` — `gemini-app2api` user service + zero-downtime proxy & rollover.
  - `freehand.nix` — `freehand-ai` primary/standby web instances + proxy & rollover.
  - `antigravity-relay.nix` — TCP pass-through TLS relay on port `443` (+ Windows hosts sync helper).
  - `resource-tuning.nix` — journald limits and `fstrim`.
  - `system-update.nix` — `nixos-rebuild-latest` pipeline and daily timer.
  - `wsl/` — WSL-only config (`windows-autostart.nix`, `wsl-stability.nix`, `wsl-tuning.nix` zram/memory trim, `agent-browser.nix` Windows Chrome CDP).
- `pkgs/` — custom packages:
  - `easycliproxyapi-web/` — core + plugins (`aistudio2api`, `freetier`, `gemini-web2api`).
  - `pi-stack/` — `pi-coding-agent`, `pi-web`, `optchat`, `optchat-branch-memory`, `gui`, `extensions/`, `rea`, `exa-cli`, `img-read`, `ancu-build`, `wrapped.nix`, and `module.nix`.
  - `pi-cliproxyapi-provider/`, `gemini-app2api.nix`, `freehand.nix` (+ policy/history scripts).
- `scripts/` — runtime proxies, `zero-downtime-proxy-supervisor.mjs`, rollover scripts, credential/Tailscale helpers, and `scripts/wsl/` PowerShell/Python helpers.
- `tests/` — Python `unittest` suite (`test_*.py`) and Node tests (`tests/pi-stack/*.test.mjs`).

## Default Ports & Exposure

| Service | Loopback port(s) | External / Funnel |
| --- | --- | --- |
| `code-server` | `18080` | Tailscale Funnel `443` |
| `freehand-web` | proxy `8765` (primary `18123`, standby `18124`, control `18125`) | Tailscale Funnel `8443` |
| `easycliproxyapi` | core `8317` (backend `18317`), web `9317` (backend `19317`), control `19318` | Tailscale Funnel `10000` (web) |
| `gemini-gateway` | `18989` (backend `18990`, control `18991`) | loopback only |
| `pi-stack` (`pi-web`) | `30141` | loopback only |
| `antigravity-relay` | `443` | local relay |
| `agent-browser` (WSL) | CDP `9222`, dashboard `4848` | loopback only |
| `sshd` | `2222` | Tailscale interface only |

## Common Commands

```bash
# Build candidate + run checks without updating flake inputs
nixos-rebuild-latest --check-only --offline

# Update flake inputs & pinned packages, verify, and switch
nixos-rebuild-latest switch

# Run Nix helper checks (Python unittest suite)
nix flake check

# Run pi-stack extension tests (not included in nix flake check)
node --test tests/pi-stack/*.test.mjs

# Manage runtime secrets (never committed or placed in /nix/store)
nixos-secrets code-password [--set | --stdin]
nixos-secrets tailscale-key [--stdin]

# WSL Windows autostart helper (when platform = "wsl")
nixos-windows-autostart
```

## Notes

- No passwords, private keys, or hardcoded tailnet IPs/hostnames belong in this repo.
- `portable.platform = "wsl"` loads `modules/wsl` and defaults `portable.proxyUrl` to `http://127.0.0.1:10809`.
- `system.stateVersion` is `26.05`.
