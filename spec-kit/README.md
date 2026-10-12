# GitHub Spec Kit in Prime Agent

## What Nix installs

- Original `specify` CLI 1.1.3 from github/spec-kit tag `v1.1.3`, commit
  `0282d03eb6fc3091b3deaa3a855d4030dc40cd6c`.
- Private Python 3.13 dependencies. Seven wheel packages are version/hash-pinned
  in `spec-kit-python-wheels.json`. Nothing is installed in the user's or agent's
  Python environment. Existing Nixpkgs/flake input pins are unchanged.
- A short `!init` function for Prime's direct user-bash commands. It calls the
  original CLI, not a prebuilt scaffold or a modified workflow.

Spec Kit 1.1.3 does not have a named Prime Agent integration. This setup uses
its official `generic` Agent Skills output and Prime's native Markdown skills.
There are no global Spec Kit workflows, prompt aliases, custom guide, or global
bootstrap instructions. Project files are generated only on the user's request.

## Initialize a selected project

Open Prime in the intended project root. For an empty project:

```text
!init
```

For a project containing code or other files:

```text
!init --force
```

This executes the original command with these fixed parameters:

```sh
specify init --here \
  --integration generic \
  --integration-options="--commands-dir .prime/agent/skills --skills" \
  --script sh --non-interactive
```

`!init --force` additionally passes the original `--force` option. Prime's direct
user-bash has no interactive stdin, so upstream confirmation cannot be answered
there. Without `--force`, upstream refuses a nonempty directory without changing
it. Explicit `--force` authorizes its merge/overwrite behavior: existing Spec Kit
assets and same-name workflows can be overwritten. It is not an update preserving
all previous Spec Kit customizations. Inspect or back up an existing `.specify`
and matching skills before using it. Unrelated project code and other local skills
are not initialization targets.

The CLI creates `.specify/` and ten project-local workflows under
`.prime/agent/skills/speckit-*/SKILL.md`. Their bodies and metadata are the original
upstream output. No manifest file list is cleared and no timestamps are rewritten.
Core generic initialization uses bundled offline assets; Git initialization,
extensions, external integrations and services are not silently enabled.

The short command is scoped to Prime's direct user-bash and makes no model request.
It accepts only no arguments or `--force`, so `!init 6` is refused. It does not
initialize HOME, agent-private directories, or Nix store resources. It does not
change the system `init`, global PATH, shell profiles, or initialize at startup.
Symlinked `.prime` skill ancestors or `speckit-*` skill targets are refused before
calling upstream, because upstream's forced skill writes can follow such links.
Inspect them explicitly rather than writing outside the selected project.

Outside Prime, or when using the model's REPL `bash()`, use the full `specify init`
command, never bare `init`. In an ordinary terminal you can omit
`--non-interactive` and let upstream ask for confirmation in a nonempty directory.

## Native workflow use

After initialization, open a **new Prime session in the project root**. Prime
0.10.0 snapshots the discovered resources at session creation; `/reload` or
reattaching the same chat does not discover newly added skills. The existing daemon
and chats need not be restarted or deleted.

```text
/skill:speckit-constitution Describe the project principles
/skill:speckit-specify Describe the feature
/skill:speckit-clarify Resolve unclear requirements
/skill:speckit-plan Describe technical constraints
/skill:speckit-tasks Generate tasks for the current feature
/skill:speckit-analyze Check the current feature artifacts
/skill:speckit-implement Implement the current feature tasks
/skill:speckit-converge Review remaining differences
```

`/skill:speckit-checklist` builds a requirements-quality checklist.
`/skill:speckit-taskstoissues` is deprecated upstream and requires GitHub access.
Prime's TUI requires a request after a skill command, even when upstream documents
an invocation without arguments. Project skills take precedence over same-name
global skills in the native session resolver.

Prime reads the unchanged selected `SKILL.md`, strips its YAML frontmatter, and
appends the invocation request to its body. It does not substitute literal
`$ARGUMENTS` inside native skills. Use the appended request as the workflow input;
do not treat that token as a shell variable. Upstream references such as
`/speckit-plan` are not Prime command aliases: invoke `/skill:speckit-plan` yourself.
There are no automatic handoff buttons or an adapter that launches Prime from
Spec Kit. Necessary external MCP/service connections remain separately configured.

Run project scripts from the repo root and implementation tests in the project's
own environment. Native unmodified skills avoid Prime 0.10.0's Unicode indexing
bug in flat prompt-template argument substitution. No rewritten ASCII templates
or prompt wrappers are needed for native skills.

## Short command settings and migration

`/etc/prime-agent/spec-kit` contains only the short shell function with its CLI
path bound to the same pinned Nix package. Activation retains the exact managed
shell prefix:

```sh
. /etc/prime-agent/spec-kit/shell-init.sh || exit $?
```

The source guard stops execution if the function is unavailable, rather than
falling through to the system `init`. The prefix is read for each direct user-bash
call, so changing the function does not require a daemon restart. The installer
preserves other JSON settings, any prior prefix, ownership and mode. It uses
Prime's native empty-directory `settings.json.lock` protocol and atomic replacement.
Busy locks, settings symlinks, invalid JSON and unsupported custom shells are
preserved with a warning. `PRIME_AGENT_CODING_AGENT_DIR` selects a custom settings
directory at activation.

A project-local `shellCommandPrefix` override, including an empty string, replaces
the global prefix. Do not use bare `!init` under such an override: use the full
`!specify init --here ...` command. The model's REPL `bash()` also does not apply
this prefix.

Migration removes only old home symlinks whose raw targets exactly match the
managed `/etc/prime-agent/spec-kit/skills/...`, `prompts/...`, or `AGENTS.md` paths.
User-created regular files, directories and other links are preserved. Existing
project `.specify` and project-local skills are not removed or force-initialized.
No global instructions remain after removing the old managed bootstrap link.

## Validation and updates

```sh
nix build path:/etc/nixos#checks.x86_64-linux.spec-kit --no-link --no-update-lock-file
sudo nixos-rebuild switch --flake path:/etc/nixos#nixos --no-update-lock-file
specify --version
```

The check runs without network access in the Nix sandbox. It compares all ten
skills generated by the short command with original CLI output, checks project
manifest metadata, and runs feature/plan/tasks/prerequisites scripts. It also
checks empty initialization, unchanged refusal in a nonempty project, explicit
`--force` with unrelated code and local skills preserved, HOME/argument refusals,
and settings preservation/idempotence/lock refusal. Installed Prime's native
loader is checked separately with an isolated project and global resources;
no real LLM workflow is claimed. aarch64-linux checks are declared but must be
built there before claiming validation on that platform.

To update, change the CLI source and compatible wheel pins together, then run the
checks before switching. Update system Nix pins here, not with `specify self upgrade`,
`pip install`, or `uv tool install`. Existing project upgrades remain explicit
upstream operations, not automatic changes on system activation.
