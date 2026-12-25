# Portable NixOS-WSL Services

Copy **this whole directory** (not just `configuration.nix`) when migrating to a new machine. It contains NixOS modules, packages, runtime helpers, npm lockfiles, and non-secret defaults. Passwords, OAuth tokens, Tailscale identity, and chat histories stay outside Git and `/nix/store`.

## Apply and Update

Edit `host.nix` for your Linux user, hostname, WSL distribution name, ports, and SSH public keys. Keep `system.stateVersion` unchanged on an existing installation.

```sh
# Build without activating
nixos-rebuild build --flake /etc/nixos#nixos --no-update-lock-file

# Activate (make sure no active pi-web session is running first)
sudo nixos-rebuild switch --flake /etc/nixos#nixos --no-update-lock-file

# Run helper test suite in Nix sandbox
nix build /etc/nixos#checks.x86_64-linux.helpers --no-link
```

Run `nixos-rebuild-latest` (or `nixos-rebuild-latest --check-only`) to update `flake.lock`, upstream derivations, and vendored npm packages with automatic rollback on build failure. Daily updates run via `nixos-system-update.timer`.

Storage maintenance is configured in `modules/resource-tuning.nix`:
- `auto-optimise-store = false` (avoids per-build deduplication overhead on large `node_modules` trees)
- `nix-optimise.timer` runs weekly
- `nix-gc.timer` runs daily with `--delete-older-than 3d`

## Public Web Endpoints (Tailscale Funnel)

| Port | Routes | Service | Auth helper |
|---:|---|---|---|
| `443` | `/` | `code-server` (`127.0.0.1:18080`) | `nixos-secrets code-password` |
| `8443` | `/`, `/pi/`, `/browser/` | `freehand-web-proxy` (`:8765`) → Freehand (`:18123`/`:18124`), `pi-web` (`:30141`), `agent-browser` dashboard (`:4848`) | `freehand-password` |
| `10000` | `/` | `EasyCLIProxyAPI` WebUI (`:9317` → `:19317`) | `easycliproxyapi-password` |

```sh
systemctl status tailscale-funnel.service tailscale-funnel.timer
sudo tailscale funnel status
```

All endpoints enforce password/session authentication; never expose them without auth.

## AI Stack

### `pi-stack` (`pkgs/pi-stack/`)
Active coding agent stack (`services.pi-stack.enable = true`), exposed via `freehand-web-proxy` at `/pi/` and backed by `pi-coding-agent`, `pi-web`, and `optchat-branch-memory` (Merkle summary-tree cache + `optchat-cache-gc.service`).
- Extensions live in `pkgs/pi-stack/extensions/`: `append-brief.ts`, `auto-continue.ts` (single retry owner + `/retry`), `bash-tool.ts`, `default-timeout.ts`, `goal.ts` (`/goal`), and `optchat-branch-memory/`.
- Bundled tools: `exa-cli.nix`, `rea.nix` (also shared with `freehand`), `img-read.nix` (`PI_IMAGE_QUEUE`), `ancu-build.nix` (isolated builder), `agent-browser`, and `gui.nix` (optional GTK3/WebKitGTK wrapper). `pkgs/pi-cliproxyapi-provider/` (+ `cliproxyapi-template.json`) is kept outside as an optional provider addon.
- Refresh model catalog after provider/alias changes: `pi-refresh-models`.
- Runtime `pi-web` patches (CSS + `/api/models/refresh/route.js`) are applied in `/run/pi-stack/pi-web` without rebuilding the full `pi-web` store path.

### `EasyCLIProxyAPI` (`modules/easycliproxyapi.nix`)
Unified model proxy (`127.0.0.1:8317` core, `127.0.0.1:9317` WebUI) using upstream `CLIProxyAPI` + native plugins (`aistudio2api`, `freetier`, `gemini-web2api`) behind a zero-downtime hold-and-forward proxy.
- Non-secret settings (`pluginEnabled`, `oauthModelAliases`, `oauthModelSettings`, `openaiProviderOverrides`, `webuiSettings`, `coreSettings`) are managed declaratively in Nix and applied atomically by `scripts/easycliproxyapi-reconcile-config.py` (with `cli-proxy-api -check-config` validation).
- OAuth credentials, `server-id`, `api-keys`, usage DB, and WebUI sessions stay in `/var/lib/easycliproxyapi` and are preserved across updates.

### `gemini-gateway` & `antigravity-relay`
- `modules/gemini-gateway.nix` runs `gemini-app2api` as a user systemd service (`127.0.0.1:18989` → `:18990`, zero-downtime proxy), consumed by `EasyCLIProxyAPI`.
- `modules/antigravity-relay.nix` runs a local SNI/TCP relay on `127.0.0.1:443` for Google/OpenAI/Anthropic endpoints (`sync-ai-windows-hosts [--check|--apply]` on WSL).

### `freehand` & `agent-browser`
- `modules/freehand.nix` runs Blue/Green `freehand-web` slots behind `freehand-web-proxy` (`:8765`), integrating `rea-agents` MCP.
- `modules/wsl/agent-browser.nix` (enabled by default only on `platform = "wsl"`) manages an invisible Windows Chrome instance via WSLInterop (CDP `:9222`, dashboard `:4848`).

## Code Server, Tailscale, and SSH

```sh
# code-server password
nixos-secrets code-password
nixos-secrets code-password --set
sudo systemctl restart code-server

# Tailscale enrollment (fresh node)
sudo nixos-secrets tailscale-key
sudo systemctl start tailscale-enroll.service
```

SSH listens on `tailscale0:2222` (key-only login via `BindToDevice=tailscale0`). Existing host keys and `/var/lib/tailscale` state remain local.

## Optional Windows Boot Helper

All WSL2/Windows-specific code lives in `modules/wsl/` and `scripts/wsl/` (including `portable.proxyUrl = "http://127.0.0.1:10809"`). On native Linux (`portable.platform = "native"`), these modules and the proxy default are automatically disabled.

For WSL2 deployments, `modules/wsl/windows-autostart.nix` keeps the WSL distribution running via a Windows scheduled task without altering global `.wslconfig`:

```sh
nixos-windows-autostart --check          # read-only
nixos-windows-autostart --apply          # may prompt for UAC
sudo nixos-windows-autostart --ensure-interop
```

## Safety

- Never commit plaintext passwords, API keys, OAuth tokens, or Tailscale auth keys into Nix, `/nix/store`, or Git.
- For native Linux set `portable.platform = "native"` and provide `hardware-configuration.nix`.
