{ config, lib, pkgs, ... }:
let
  cfg = config.portable;

  # Fetch the original template directly from the upstream openai/codex repository
  codexPlanSrc = pkgs.fetchurl {
    url = "https://raw.githubusercontent.com/openai/codex/rust-v0.163.0/codex-rs/collaboration-mode-templates/templates/plan.md";
    hash = "sha256-1tRsLUYKnZGtohZ2BajfxW795rKrYeEBRExzbG/Wlgo=";
  };

  primeAgentCodexPlan = pkgs.runCommand "prime-agent-codex-plan" { } ''
    mkdir -p "$out/prompts" "$out/skills/plan"

    # 1. Prompt template for /plan [prompt]
    cat << 'EOF' > "$out/prompts/plan.md"
---
description: Switch to Plan Mode to explore and create a decision-complete plan
argument-hint: "[prompt]"
---
EOF
    cat "${codexPlanSrc}" >> "$out/prompts/plan.md"
    printf '\n\n$@\n' >> "$out/prompts/plan.md"

    # 2. Skill for model-level discovery and /skill:plan
    cat << 'EOF' > "$out/skills/plan/SKILL.md"
---
name: plan
description: Explore the codebase and draft a decision-complete implementation plan wrapped in <proposed_plan> without modifying any files.
---
EOF
    cat "${codexPlanSrc}" >> "$out/skills/plan/SKILL.md"
  '';
in {
  environment.etc."prime-agent/codex-plan".source = primeAgentCodexPlan;

  system.activationScripts.primeAgentCodexPlan = {
    deps = [ "users" "etc" ];
    text = ''
      home=${lib.escapeShellArg config.users.users.${cfg.user}.home}
      agent_dir="''${PRIME_AGENT_CODING_AGENT_DIR:-$home/.prime/agent}"

      ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users \
        "$agent_dir/prompts" "$agent_dir/skills"

      ${pkgs.coreutils}/bin/ln -sfn "/etc/prime-agent/codex-plan/prompts/plan.md" "$agent_dir/prompts/plan.md"
      ${pkgs.coreutils}/bin/ln -sfn "/etc/prime-agent/codex-plan/skills/plan" "$agent_dir/skills/plan"

      ${pkgs.coreutils}/bin/chown -h ${lib.escapeShellArg cfg.user}:users \
        "$agent_dir/prompts/plan.md" "$agent_dir/skills/plan"
    '';
  };
}
