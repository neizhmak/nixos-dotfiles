# Portable NixOS-WSL services

Copy **this whole directory**, not only `configuration.nix`. It contains service
modules, runtime helpers, package metadata, npm lock files and non-secret defaults.
Passwords, enrollment keys, chats and app login state are not configuration inputs.

## Apply and test

Edit `host.nix` for the Linux user, hostname, WSL distribution name, ports and SSH
public keys. Keep `system.stateVersion` unchanged on an existing installation.

```sh
sudo nixos-rebuild switch --flake /etc/nixos#nixos
nix build /etc/nixos#checks.x86_64-linux.helpers --no-link
```

ARM64 uses `#nixos-arm64` and `checks.aarch64-linux.helpers`. This profile is defined,
but was not built on the current x86_64 host. Current package revisions avoid an
unrelated upgrade. Unstable and later revisions are allowed; update `sources.nix`
and the public package records separately.

## Authenticated public editor

code-server listens on `127.0.0.1:18080` by default. Its systemd command always sets
`--auth=password` and the loopback address, regardless of old YAML defaults.
An existing `~/.config/code-server/config.yaml` is never rewritten during startup.
Its permissions are restricted to mode 600. A fresh installation creates a random
initial password in that runtime file.

```sh
nixos-secrets code-password          # show ONLY in your own terminal
nixos-secrets code-password --set    # hidden input; keeps a private old backup
sudo systemctl restart code-server
```

The Nix oneshot and timer own the node's TCP/Web/AllowFunnel configuration. They
use the actual MagicDNS name and reconcile the exact HTTPS route. A correct route
is left unchanged. Missing or old node mappings are repaired. Nonempty unrelated
Services/Foreground configurations block a destructive reset. Do not let another
controller manage the same node routing concurrently.

```sh
systemctl status tailscale-funnel.service tailscale-funnel.timer
sudo tailscale funnel status
```

Public clients need only a browser, not Tailscale. Local route status does not prove
public reachability or certificate issuance. Test the reported HTTPS URL separately.
A new device can receive a different IP or a suffixed hostname.

## Tailscale account and state

Existing `/var/lib/tailscale` identity and preferences stay in place. For a fresh
node, provide an enrollment auth key in a runtime file or log in once:

```sh
sudo nixos-secrets tailscale-key     # hidden input; private runtime file only
sudo systemctl start tailscale-enroll.service
# Alternative: sudo tailscale up
```

MagicDNS, HTTPS, Funnel permission, ACLs and device approval belong to the tailnet
account. Nix cannot grant them. Auth keys can expire or be single-use. The helper
accepts enrollment auth keys, not OAuth client secrets. Enrollment timers do not
replace a running node identity or undo authentication to test a configuration.

To preserve an existing node identity/IP, restore its protected `/var/lib/tailscale`
backup only with the old node OFF. NEVER run duplicate machine identities.

## SSH

SSH uses public-key-only login on port 2222 by default. No fixed Tailscale IP is
embedded. `sshd.socket` uses `BindToDevice=tailscale0` at kernel level. Incoming
connections on other interfaces, including loopback, cannot use it. Native `sshd@`
instances handle accepted connections. A slow timer recovers failed socket starts.
Existing SSH host keys remain local. Fresh machines generate new host keys.

## Optional Windows boot helper (outside the WSL portability requirement)

The portability requirement covers NixOS inside WSL only. Windows applications
and services are not migrated by this bundle. This optional helper keeps an
existing WSL distribution alive; it is not a prerequisite for applying the WSL
configuration. Set `portable.windowsAutostart.enable = false` to omit the helper
on a new deployment. This does not delete an existing Windows task.

Nix declares the installer, runner, policy and desired WSL arguments. The installer
discovers the invoking Windows owner SID/profile BEFORE elevation. None is baked
into these sources. A foreground Windows `wsl.exe` client keeps WSL alive; systemd
services alone do not keep a WSL distribution running.

```sh
nixos-windows-autostart --check     # strictly read-only
nixos-windows-autostart --apply     # may request Windows UAC
```

Initial BootTrigger creation, and policy changes denied to the owner, need Windows
admin approval. Linux root cannot grant that permission. Normal switches attempt
only a noninteractive update of an existing managed task. Unchanged definitions do
not prompt. Runner-only updates are atomic and backed up. The S4U/Limited owner
principal is preserved. A Running keepalive is never stopped or restarted.

Apply from an owner desktop WSL terminal with a live `WSL_INTEROP` socket. No UAC
is requested on boot or in a headless activation. Cross-account Windows policy may
reject registration; the helper never requests or stores a plaintext password.
If the native handler alone is missing:

```sh
sudo nixos-windows-autostart --ensure-interop
```

This repairs only a missing MZ `/init` PF rule. Disabled or foreign rules are not
replaced. It never clears the shared binfmt registry, changes `.wslconfig`, runs
`wsl --shutdown`, or starts Arch. Verify real cold boot without a Windows login
separately; successful task registration is not that test.

## OpenScience AI workbench

OpenScience runs as an automatic systemd service (`openscience.service`) listening on
`127.0.0.1:18090` by default. It is declared in `openscience.nix` and configured in `host.nix`:

- `portable.openSciencePort` (default `18090`)
- `portable.openScienceProxyPort` (default `18091`)
- `portable.openScienceFunnelPort` (default `8443`)
- `portable.openSciencePasswordFile` (default `/home/nixos/.config/openscience/password`)

Public internet access on port 8443 is protected by an authentication reverse proxy (`openscience-proxy.service`),
supporting a responsive web login form (session cookie) and HTTP Basic/Bearer auth. Local Windows host access
remains direct on `http://localhost:18090/`.

```sh
nixos-secrets openscience-password          # show ONLY in your own terminal
nixos-secrets openscience-password --set    # hidden input; updates password and restarts proxy
```

CLIProxyAPI integration is declared declaratively in `/etc/openscience/openscience.json`.

## Prime Agent Studio

Prime Agent Studio runs as an automatic systemd service (`prime-agent-studio.service`) listening on
`127.0.0.1:18095` by default. It provides a visual workspace for managing Prime Agent sessions, subagents,
and MCP tools. It is declared in `prime-agent-studio.nix` and configured in `host.nix`:

- `portable.studioPort` (default `18095`)
- `portable.studioProxyPort` (default `18096`)
- `portable.studioFunnelPort` (default `10000`)
- `portable.studioPasswordFile` (default `/home/nixos/.config/prime-agent-studio/password`)

Public internet access on port 10000 via Tailscale Funnel is protected by an authentication reverse proxy (`prime-agent-studio-proxy.service`),
supporting a responsive mobile-friendly web login form (session cookie) and HTTP Basic/Bearer auth. This allows access
from any mobile phone or browser without needing Tailscale VPN installed on the client device.
Local host access remains direct on `http://127.0.0.1:18095/`.

```sh
nixos-secrets studio-password          # show ONLY in your own terminal
nixos-secrets studio-password --set    # hidden input; updates password and restarts proxy
```



## GitHub Spec Kit for Prime Agent

Original Spec Kit 1.1.3 (`specify`) is installed declaratively by
`spec-kit/module.nix`. Source and private runtime dependencies are hash-pinned;
existing flake inputs are unchanged. The setup uses upstream `generic` output
and Prime's native project-local Agent Skills, without a custom guide, global
workflows, bootstrap, or prompt aliases.

Open Prime at a selected project root and run `!init` for an empty directory,
or `!init --force` for an existing nonempty project. This short function executes
the original `specify init` with generic skills parameters, without a model turn.
Explicit `--force` permits upstream merge/overwrite; inspect existing Spec Kit
assets first. No projects are initialized at startup or during system activation.

```sh
specify --version
cd /path/to/project
prime-agent
```

After initialization open a new session in that project and use native commands
such as `/skill:speckit-specify Describe the feature` and
`/skill:speckit-plan Describe constraints`. Prime Agent 0.10.0 does not discover
new skills in an existing daemon resource snapshot on `/reload`. Its skills append
the request rather than interpolate `$ARGUMENTS`; upstream printed slash names
and automatic handoffs are not Prime aliases/features. The daemon, existing chats,
user resources and unrelated settings are preserved. See
[spec-kit/README.md](spec-kit/README.md) for exact commands, safety and validation.

## Prime Agent data and external services

Packages, non-secret initial settings and the Gemini extension are declared here.
Existing preferences, chats, memory, credentials and extensions are never replaced
or deleted. Missing files receive defaults only. Restore the separate protected
app-state backup to retain history/login, or authenticate a fresh installation.
Provider accounts/API keys and the configured local proxy endpoint are external
prerequisites. They cannot be reconstructed from Nix sources alone.

## Native Linux and safety

For native Linux set `portable.platform = "native"`. Supply the new host's generated
`hardware-configuration.nix`, disk/boot settings and local account provisioning.
The tested deployment here is NixOS-WSL, not an arbitrary native Linux installation.

Never store plaintext or bearer-equivalent password hashes, auth keys or tokens in
Nix inputs, the store or Git. Public code-server grants file and terminal access;
never change public authentication to `none`. Use a private browser window and
sign out on shared computers.

## Fleet using native Prime Agent

Fleet listens only on `http://localhost:18097/` (`portable.fleetPort`). Its Nix
package bundles the web client/server, not an old Prime SDK engine. The server
connects through an independent JSONL client to the installed `prime-agent`
daemon. Prime owns settings, auth, instructions, Python kernels, RLM, Harness,
conversation trees and durable session writes. Fleet never adds a system prompt.

```sh
systemctl status fleet-prime.service
sudo systemctl restart fleet-prime.service
```

Restarting Fleet detaches its UI; it does not stop the external daemon or resident
sessions. The service uses `KillMode=process`, including when Fleet originally
started the daemon. A compatible resident daemon can remain on an older binary
until its sessions have ended and you explicitly restart it. Updating a CLI does
not by itself upgrade that running daemon. There is no SDK/legacy fallback.

Read models, provider availability, loaded commands/resources and MCP connections
for an explicitly selected native session. Before selection, catalog/resource
lists are empty with diagnostics. Fleet does not create hidden metadata workers:
native `noSession` can still initialize a kernel and write runtime files.
Auth/OAuth, settings inspection/editing, provider/model administration, resource
editing, MCP administration, inactive child-transcript reads, detached/cross-project
forks and extension dialogs are not provided by this adapter. Unsupported requests return explicit errors;
use the native Prime interface for these features. Tree navigation preserves the
native kernel; it is not a rewind of Python variables. Native user/custom-message
navigation can return the entry text to the editor and select its parent.

The adapter currently supports daemon protocol **7**. Isolated candidate checks
cover native create/attach, chunked snapshots including custom context rows,
getters, labels/tree navigation, durable transcripts, detach and reattachment.
They send no model requests and use a test-only blocked-model policy in a fresh
HOME/socket. Future breaking protocol or Fleet source changes fail closed and
can require adapter maintenance. This is not guaranteed arbitrary-version parity.

### One guarded daily update

The existing `nixos-upgrade.timer` remains the only daily system updater. Its
service runs `fleet-prime-update`: it stages **all** input updates, applies the
source overlay, refreshes only the designated frozen dependency derivation hash,
builds the full candidate and helper/native checks, and activates that exact
checked generation. Failed checks do not copy locks or activate a candidate.

```sh
sudo fleet-prime-update --check-only  # build/check, no source writes or activation
sudo fleet-prime-update             # same gates, then exact-generation activation
systemctl status nixos-upgrade.timer nixos-upgrade.service
```

The updater requires the public configuration to be tracked in Git. It defers
when unrelated source edits are pending, when the configuration/generation
changes during its build, or when the Prime executable would change while any
resident session exists. It checks the default and discovered custom native
supervisor sockets; it never sends `--replace`, shutdown or daemon signals.
Generated `flake.lock` and `fleet-prime-deps.json` may remain dirty; successful
updates do not auto-commit user work or block the next day's refresh. Review and
commit your source edits yourself before unattended activation is enabled. Newly
installed source files must also be added to Git; the installer never commits
existing user work automatically.

`fleet-prime-deps.json` records lockfile/overlay fingerprints, pnpm version,
fetcher version and the aggregate integrity-checked dependency hash. Network,
tarball-integrity and unrelated fixed-output failures are not treated as a hash
refresh. Detailed failed command logs are root-private under
`/var/lib/fleet-prime-update/last-failure.log`.

Activation is not atomic across NixOS services. On failure the updater restores
generated source records and the system profile pointer, but does not run an
automatic old activation that might restart other services. Review partial
runtime changes before a manual rollback. Neither activation nor rollback is
allowed to replace an active Prime daemon.
