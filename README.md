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
