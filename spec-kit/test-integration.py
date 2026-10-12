#!/usr/bin/env python3
"""Offline checks for original Spec Kit skills, scripts, and Prime's short command."""
import hashlib
import json
import subprocess
import sys
from pathlib import Path

import yaml

specify, resources, prefix_installer = sys.argv[1], Path(sys.argv[2]), sys.argv[3]


def run(*args, cwd=None, check=True):
    return subprocess.run(args, cwd=cwd, text=True, check=check, capture_output=True)


def snapshot(root):
    return {str(path.relative_to(root)): (hashlib.sha256(path.read_bytes()).hexdigest(),
            path.stat().st_mtime_ns, path.stat().st_mode)
            for path in root.rglob("*") if path.is_file()}


def short_init(root, argument=""):
    return run("bash", "-c", 'set -eu; . "$1"; shift; init "$@"', "bash",
               str(resources / "shell-init.sh"), *([argument] if argument else []),
               cwd=root, check=False)


assert run(specify, "--version").stdout.strip() == "specify 1.1.3"
original = Path("original").resolve()
run(specify, "init", str(original), "--integration", "generic",
    "--integration-options=--commands-dir .prime/agent/skills --skills",
    "--script", "sh", "--non-interactive")
project = Path("short command").resolve()
project.mkdir()
assert short_init(project).returncode == 0
skills = sorted((project / ".prime/agent/skills").glob("speckit-*/SKILL.md"))
assert len(skills) == 10
for skill in skills:
    relative = skill.relative_to(project)
    assert skill.read_bytes() == (original / relative).read_bytes()
    metadata = yaml.safe_load(skill.read_text().split("---", 2)[1])
    assert metadata["name"] == skill.parent.name
assert (project / ".specify/memory/constitution.md").is_file()
assert not (project / ".git").exists()
assert not (resources / "skills").exists()
assert not (resources / "prompts").exists()
assert not (resources / "project-scaffold").exists()
assert json.loads((project / ".specify/integrations/generic.manifest.json").read_text())["files"]

feature = json.loads(run("bash", ".specify/scripts/bash/create-new-feature.sh",
    "--json", "--short-name", "smoke-feature", "Test original workflow", cwd=project).stdout)
assert Path(feature["SPEC_FILE"]).is_file()
plan = json.loads(run("bash", ".specify/scripts/bash/setup-plan.sh", "--json", cwd=project).stdout)
assert Path(plan["IMPL_PLAN"]).stat().st_size > 0
assert plan["BRANCH"] == feature["BRANCH_NAME"]
tasks = json.loads(run("bash", ".specify/scripts/bash/setup-tasks.sh", "--json", cwd=project).stdout)
assert tasks["TASKS_TEMPLATE_CONTENT"]
(Path(tasks["FEATURE_DIR"]) / "tasks.md").write_text("# Tasks\n\n- [ ] T001 Test original workflow\n")
prerequisites = json.loads(run("bash", ".specify/scripts/bash/check-prerequisites.sh",
    "--json", "--require-spec", "--require-tasks", "--include-tasks", cwd=project).stdout)
assert "tasks.md" in prerequisites["AVAILABLE_DOCS"]

existing = Path("existing code").resolve()
existing.mkdir()
(existing / "README.md").write_text("Existing project code\n")
custom_skill = existing / ".prime/agent/skills/local/SKILL.md"
custom_skill.parent.mkdir(parents=True)
custom_skill.write_text("User-owned skill\n")
before = snapshot(existing)
assert short_init(existing).returncode != 0
assert snapshot(existing) == before
assert short_init(existing, "--force").returncode == 0
for relative, state in before.items():
    assert snapshot(existing)[relative] == state
assert len(list((existing / ".prime/agent/skills").glob("speckit-*/SKILL.md"))) == 10
assert (existing / ".specify/memory/constitution.md").is_file()
repeat_before = snapshot(existing)
assert short_init(existing).returncode != 0
assert snapshot(existing) == repeat_before
assert short_init(existing, "6").returncode == 2
assert snapshot(existing) == repeat_before
assert short_init(Path.home(), "--force").returncode == 2
assert not (Path.home() / ".specify").exists()
home_alias = Path("home-alias").absolute()
home_alias.symlink_to(Path.home(), target_is_directory=True)
assert short_init(home_alias, "--force").returncode == 2
assert not (Path.home() / ".specify").exists()
linked_project = Path("linked infrastructure").resolve()
linked_project.mkdir()
external = Path("external infrastructure").resolve()
external.mkdir()
(external / "keep.txt").write_text("Unrelated external content\n")
(linked_project / ".specify").symlink_to(external, target_is_directory=True)
external_before = snapshot(external)
assert short_init(linked_project, "--force").returncode != 0
assert (linked_project / ".specify").is_symlink() and snapshot(external) == external_before
linked_skill_project = Path("linked skill target").resolve()
skill_dir = linked_skill_project / ".prime/agent/skills/speckit-plan"
skill_dir.mkdir(parents=True)
external_skill = external / "SKILL.md"
external_skill.write_text("External skill to preserve\n")
(skill_dir / "SKILL.md").symlink_to(external_skill)
linked_skill_before = snapshot(external)
assert short_init(linked_skill_project, "--force").returncode == 2
assert snapshot(external) == linked_skill_before and (skill_dir / "SKILL.md").is_symlink()
assert not (linked_skill_project / ".specify").exists()
print("OK: original offline CLI, 10 unchanged project skills, scripts, !init and explicit nonempty !init --force")

prefix = ". /etc/prime-agent/spec-kit/shell-init.sh || exit $?"
settings = Path("prefix-settings.json").resolve()
settings_doc = {"theme": "dark", "customSetting": {"keep": "yes"},
                "shellCommandPrefix": "export KEEP_PREFIX=yes"}
settings.write_text(json.dumps(settings_doc))
settings.chmod(0o600)
run("python3", prefix_installer, str(settings))
merged = json.loads(settings.read_text())
assert merged == {**settings_doc, "shellCommandPrefix": prefix + "\n" + settings_doc["shellCommandPrefix"]}
assert settings.stat().st_mode & 0o777 == 0o600
installed_bytes = settings.read_bytes()
run("python3", prefix_installer, str(settings))
assert settings.read_bytes() == installed_bytes and not Path(str(settings) + ".lock").exists()
for bad_name, content in [("bad.json", "not JSON"),
                          ("custom-shell.json", '{"shellPath": "/bin/fish"}')]:
    bad = Path(bad_name).resolve()
    bad.write_text(content)
    failure = run("python3", prefix_installer, str(bad), check=False)
    assert failure.returncode != 0 and bad.read_text() == content
    assert not Path(str(bad) + ".lock").exists()
linked = Path("linked-settings.json").absolute()
linked.symlink_to(settings)
assert run("python3", prefix_installer, str(linked), check=False).returncode != 0
assert linked.is_symlink() and settings.read_bytes() == installed_bytes
lock = Path(str(settings) + ".lock")
lock.mkdir()
assert run("python3", prefix_installer, str(settings), check=False).returncode != 0
assert lock.is_dir() and settings.read_bytes() == installed_bytes
lock.rmdir()
print("OK: prefix preserves other settings, is idempotent, and refuses symlinks, invalid settings and busy locks")
