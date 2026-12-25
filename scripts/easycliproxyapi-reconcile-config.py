#!/usr/bin/env python3
"""Declarative config reconciler for EasyCLIProxyAPI (config.toml + cpa-core/config.yaml).

Applies Nix-generated declarative configuration authoritatively using real TOML/YAML
parsers (no regex or indentation hacks), preserves runtime-only secrets/OAuth/session
state, validates config.yaml via `cli-proxy-api -check-config`, and writes atomically
only when content actually changes.
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path
from typing import Any

import tomli_w
import yaml

# Keys in config.toml that are strictly runtime/secret-owned and never come from Nix.
TOML_PRESERVED_TOP_KEYS = (
    "management-secret-key",
    "api-keys",
    "api-access-remarks",
    "custom-download-mirrors",
    "active-custom-download-mirror",
)
TOML_PRESERVED_WEBUI_KEYS = (
    "password-hash",
    "session-secret",
    "session-version",
)

# Dotted paths in cpa-core/config.yaml that are strictly runtime/secret-owned.
YAML_PRESERVED_PATHS: tuple[tuple[str, ...], ...] = (
    ("server", "server-id"),
    ("server", "github-token"),
    ("access", "api-keys"),
    ("management", "secret-key"),
)


def deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    """Return a deep copy of base with override values applied authoritatively."""
    result = copy.deepcopy(base)
    for key, val in override.items():
        if isinstance(val, dict) and isinstance(result.get(key), dict):
            result[key] = deep_merge(result[key], val)
        else:
            result[key] = copy.deepcopy(val)
    return result


def get_nested(data: dict[str, Any], path: tuple[str, ...]) -> tuple[bool, Any]:
    cur: Any = data
    for key in path:
        if not isinstance(cur, dict) or key not in cur:
            return False, None
        cur = cur[key]
    return True, cur


def set_nested(data: dict[str, Any], path: tuple[str, ...], value: Any) -> None:
    cur = data
    for key in path[:-1]:
        nxt = cur.get(key)
        if not isinstance(nxt, dict):
            nxt = {}
            cur[key] = nxt
        cur = nxt
    cur[path[-1]] = copy.deepcopy(value)


def atomic_write_if_changed(path: Path, content: str, mode: int = 0o600) -> bool:
    """Write content atomically only when it differs from the current file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file():
        try:
            if path.read_text(encoding="utf-8") == content:
                return False
        except OSError:
            pass
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    return True


def reconcile_toml_data(
    existing: dict[str, Any],
    declarative: dict[str, Any],
) -> dict[str, Any]:
    """Merge declarative TOML settings while preserving runtime secrets/session keys."""
    result = deep_merge(existing, declarative)
    for key in TOML_PRESERVED_TOP_KEYS:
        if key in existing:
            result[key] = copy.deepcopy(existing[key])
    existing_webui = existing.get("webui")
    if isinstance(existing_webui, dict):
        result_webui = result.setdefault("webui", {})
        if isinstance(result_webui, dict):
            for key in TOML_PRESERVED_WEBUI_KEYS:
                if key in existing_webui:
                    result_webui[key] = copy.deepcopy(existing_webui[key])
    return result


def reconcile_plugins(
    existing_plugins: dict[str, Any] | None,
    declarative_plugins: dict[str, Any],
    plugin_specs: list[dict[str, Any]],
) -> dict[str, Any]:
    """Build plugins section declaratively from Nix plugin specs, retaining rich store metadata."""
    plugins = copy.deepcopy(declarative_plugins)
    existing_configs = {}
    if isinstance(existing_plugins, dict) and isinstance(existing_plugins.get("configs"), dict):
        existing_configs = existing_plugins["configs"]

    new_configs: dict[str, Any] = {}
    for spec in plugin_specs:
        pid = str(spec["id"])
        enabled = bool(spec.get("enabled", True))
        version = str(spec["version"])
        release_tag = str(spec.get("releaseTag") or f"v{version}")

        prev_entry = existing_configs.get(pid)
        entry: dict[str, Any] = copy.deepcopy(prev_entry) if isinstance(prev_entry, dict) else {}
        entry["enabled"] = enabled

        prev_store = entry.get("store")
        store: dict[str, Any] = copy.deepcopy(prev_store) if isinstance(prev_store, dict) else {}
        store["id"] = pid
        store["version"] = version
        store["release-tag"] = release_tag
        entry["store"] = store

        new_configs[pid] = entry

    plugins["configs"] = new_configs
    return plugins


def reconcile_api_keys(
    existing_api_keys: dict[str, Any] | None,
    provider_overrides: dict[str, dict[str, Any]],
) -> dict[str, Any] | None:
    """Preserve all runtime api-keys/providers while applying declarative non-secret overrides by name."""
    if not isinstance(existing_api_keys, dict):
        if not provider_overrides:
            return None
        existing_api_keys = {}

    result = copy.deepcopy(existing_api_keys)
    if not provider_overrides:
        return result

    compat = result.get("openai-compatibility")
    if not isinstance(compat, list):
        compat = []
    seen_names: set[str] = set()
    updated_compat: list[Any] = []
    for entry in compat:
        if not isinstance(entry, dict):
            updated_compat.append(entry)
            continue
        name = entry.get("name")
        if isinstance(name, str) and name in provider_overrides:
            seen_names.add(name)
            merged = copy.deepcopy(entry)
            for k, v in provider_overrides[name].items():
                if k == "keys":
                    # Never overwrite secret API keys from declarative overrides.
                    continue
                merged[k] = copy.deepcopy(v)
            updated_compat.append(merged)
        else:
            updated_compat.append(entry)

    # Seed any declared provider not yet present only if it has no missing keys requirement.
    for name, override in provider_overrides.items():
        if name not in seen_names:
            seeded = {"name": name}
            for k, v in override.items():
                if k != "keys":
                    seeded[k] = copy.deepcopy(v)
            updated_compat.append(seeded)

    result["openai-compatibility"] = updated_compat
    return result


def reconcile_yaml_data(
    existing: dict[str, Any],
    declarative: dict[str, Any],
    plugin_specs: list[dict[str, Any]],
    provider_overrides: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Merge declarative YAML settings while preserving secrets, provider keys, and server-id."""
    result = deep_merge(existing, declarative)

    # Reconcile plugins authoritatively (drops stale entries like upstream "example").
    decl_plugins = declarative.get("plugins")
    if isinstance(decl_plugins, dict) and plugin_specs:
        result["plugins"] = reconcile_plugins(
            existing.get("plugins") if isinstance(existing.get("plugins"), dict) else None,
            decl_plugins,
            plugin_specs,
        )

    # Authoritatively replace oauth.model-alias and oauth.settings when declared so removed aliases disappear.
    decl_oauth = declarative.get("oauth")
    if isinstance(decl_oauth, dict):
        res_oauth = result.setdefault("oauth", {})
        if isinstance(res_oauth, dict):
            for key in ("model-alias", "settings"):
                if key in decl_oauth:
                    res_oauth[key] = copy.deepcopy(decl_oauth[key])

    # Preserve strictly runtime/secret-owned fields.
    for path in YAML_PRESERVED_PATHS:
        found, val = get_nested(existing, path)
        if found:
            set_nested(result, path, val)

    # Preserve api-keys (with non-secret provider overrides merged by provider name).
    merged_api_keys = reconcile_api_keys(
        existing.get("api-keys") if isinstance(existing.get("api-keys"), dict) else None,
        provider_overrides,
    )
    if merged_api_keys is not None:
        result["api-keys"] = merged_api_keys

    return result


def validate_core_config(cli_proxy_api: Path, config_path: Path) -> None:
    """Validate config.yaml using `cli-proxy-api -check-config`."""
    proc = subprocess.run(
        [str(cli_proxy_api), "-check-config", "-config", str(config_path)],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    report: dict[str, Any] | None = None
    try:
        report = json.loads(proc.stdout) if proc.stdout.strip() else None
    except json.JSONDecodeError:
        report = None

    if proc.returncode != 0 or not report or not report.get("valid"):
        detail = report if report is not None else (proc.stderr.strip() or proc.stdout.strip())
        raise RuntimeError(f"cli-proxy-api -check-config rejected {config_path}: {detail}")


def render_yaml(data: dict[str, Any]) -> str:
    header = "# Managed declaratively by NixOS (modules/easycliproxyapi.nix).\n"
    header += "# Runtime secrets (api-keys, server.server-id, management.secret-key) are preserved.\n"
    return header + yaml.safe_dump(data, allow_unicode=True, sort_keys=False, width=120)


def reconcile_files(
    data_dir: Path,
    declarative_toml_path: Path,
    declarative_yaml_path: Path,
    plugin_specs: list[dict[str, Any]],
    provider_overrides: dict[str, dict[str, Any]],
    cli_proxy_api: Path | None = None,
    dry_run: bool = False,
) -> dict[str, bool]:
    toml_path = data_dir / "config.toml"
    yaml_path = data_dir / "cpa-core" / "config.yaml"

    existing_toml: dict[str, Any] = {}
    if toml_path.is_file():
        existing_toml = tomllib.loads(toml_path.read_text(encoding="utf-8"))
    decl_toml = tomllib.loads(declarative_toml_path.read_text(encoding="utf-8"))
    merged_toml = reconcile_toml_data(existing_toml, decl_toml)
    toml_text = tomli_w.dumps(merged_toml)

    existing_yaml: dict[str, Any] = {}
    if yaml_path.is_file():
        loaded = yaml.safe_load(yaml_path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            existing_yaml = loaded
    decl_yaml = yaml.safe_load(declarative_yaml_path.read_text(encoding="utf-8")) or {}
    merged_yaml = reconcile_yaml_data(existing_yaml, decl_yaml, plugin_specs, provider_overrides)
    yaml_text = render_yaml(merged_yaml)

    # Validate candidate config.yaml before touching disk.
    if cli_proxy_api is not None and cli_proxy_api.is_file():
        yaml_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=".config.yaml.check.", suffix=".yaml", dir=str(yaml_path.parent))
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(yaml_text)
            validate_core_config(cli_proxy_api, tmp_path)
        finally:
            tmp_path.unlink(missing_ok=True)

    if dry_run:
        toml_changed = (not toml_path.is_file()) or toml_path.read_text(encoding="utf-8") != toml_text
        yaml_changed = (not yaml_path.is_file()) or yaml_path.read_text(encoding="utf-8") != yaml_text
        return {"toml_changed": toml_changed, "yaml_changed": yaml_changed}

    toml_changed = atomic_write_if_changed(toml_path, toml_text, mode=0o600)
    yaml_changed = atomic_write_if_changed(yaml_path, yaml_text, mode=0o600)
    return {"toml_changed": toml_changed, "yaml_changed": yaml_changed}


def main() -> int:
    parser = argparse.ArgumentParser(description="Reconcile EasyCLIProxyAPI declarative configs")
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--declarative-toml", required=True, type=Path)
    parser.add_argument("--declarative-yaml", required=True, type=Path)
    parser.add_argument("--plugins-json", required=True, type=Path)
    parser.add_argument("--provider-overrides-json", required=True, type=Path)
    parser.add_argument("--cli-proxy-api", type=Path, default=None)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    plugin_specs = json.loads(args.plugins_json.read_text(encoding="utf-8"))
    provider_overrides = json.loads(args.provider_overrides_json.read_text(encoding="utf-8"))

    res = reconcile_files(
        data_dir=args.data_dir,
        declarative_toml_path=args.declarative_toml,
        declarative_yaml_path=args.declarative_yaml,
        plugin_specs=plugin_specs,
        provider_overrides=provider_overrides,
        cli_proxy_api=args.cli_proxy_api,
        dry_run=args.dry_run,
    )
    print(json.dumps(res))
    return 0


if __name__ == "__main__":
    sys.exit(main())
