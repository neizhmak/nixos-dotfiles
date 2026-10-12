# Loaded only for Prime Agent's direct user-bash commands.
init() {
    case "$#:${1-}" in
        0:) ;;
        1:--force) ;;
        *)
            printf '%s\n' 'Usage in Prime Agent: !init [--force] (run in the project root)' >&2
            return 2
            ;;
    esac
    root=$(pwd -P) || return
    home=$(cd "$HOME" && pwd -P) || return
    agent_dir="${PRIME_AGENT_CODING_AGENT_DIR:-$home/.prime/agent}"
    if [ -d "$agent_dir" ]; then
        agent_dir=$(cd "$agent_dir" && pwd -P) || return
    fi
    case "$root" in
        /|"$home"|/nix/store|/nix/store/*|/etc/prime-agent|/etc/prime-agent/*|"$home/.prime"|"$home/.prime/"*|"$agent_dir"|"$agent_dir/"*)
            printf '%s\n' 'Spec Kit: open a project root, not HOME or agent resources' >&2
            return 2
            ;;
    esac
    for path in .prime .prime/agent .prime/agent/skills \
        .prime/agent/skills/speckit-* .prime/agent/skills/speckit-*/SKILL.md; do
        if [ -L "$path" ]; then
            printf '%s\n' "Spec Kit: inspect symlinked skill target before initializing: $path" >&2
            return 2
        fi
    done
    "@specify@" init --here \
        --integration generic \
        --integration-options="--commands-dir .prime/agent/skills --skills" \
        --script sh --non-interactive "$@"
}
