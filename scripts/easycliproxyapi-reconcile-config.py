#!/usr/bin/env python3
"""Declarative config reconciler for EasyCLIProxyAPI (config.toml + cpa-core/config.yaml).

Applies Nix-generated declarative configuration authoritatively using real TOML/YAML
parsers (no regex or indentation hacks), merges optional auto-discovered Gemini family
pools from auto-pool-state.json, preserves runtime-only secrets/OAuth/session state,
validates changed config.yaml via `cli-proxy-api -check-config`, and writes atomically
only when content actually changes.
"""

from __future__ import annotations

import argparse
import copy
import fcntl
import json
import os
import re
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

DEFAULT_EXCLUDED_FAMILIES = frozenset({
    "auto",
    "live",
    "flash",
    "pro",
    "ultra",
    "nano",
    "mini",
    "plus",
    "fast",
    "omni",
    "image",
    "tts",
    "transcribe",
    "robotics",
    "decision",
    "embedding",
    "computer",
    "research",
    "banana",
    "audio",
    "preview",
    "latest",
    "lite",
    "customtools",
    "thinking",
    "tiered",
    "search",
    "sonar",
    "code",
    "codex",
    "chat",
    "instruct",
    "exp",
    "experimental",
})

THINKING_SUFFIX_RE = re.compile(r"-(?:minimal|low|medium|high|xhigh|max|tiered|thinking)$")
THINKING_SUFFIX_PRIORITY: dict[str, int] = {
    "": 100,
    "-high": 90,
    "-medium": 80,
    "-low": 70,
    "-xhigh": 60,
    "-max": 50,
    "-minimal": 40,
    "-tiered": 30,
    "-thinking": 20,
}
GEMINI_FAMILY_RE = re.compile(
    r"^gemini-(?:(\d+(?:\.\d+)?)-)?([a-z][a-z0-9]*?)(?:-(?:minimal|low|medium|high|xhigh|max|tiered|thinking))?$"
)
AUTO_POOL_STATE_NAME = "auto-pool-state.json"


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


def extract_gemini_family(
    model_id: str,
    excluded_families: set[str] | frozenset[str] = DEFAULT_EXCLUDED_FAMILIES,
    strip_thinking_suffix: bool = True,
    model_prefix: str = "",
) -> tuple[str, str, tuple[int, ...]] | None:
    """Return (family, upstream_name, version_tuple) for a Gemini codename model, else None."""
    if not isinstance(model_id, str):
        return None
    mid = model_id.strip().lower()
    prefix = model_prefix.strip().lower()
    if prefix:
        if not mid.startswith(prefix):
            return None
        bare = mid[len(prefix):]
    else:
        bare = mid
    match = GEMINI_FAMILY_RE.match(bare)
    if not match:
        return None
    ver_str, family = match.group(1), match.group(2)
    if family in excluded_families:
        return None
    upstream_name = THINKING_SUFFIX_RE.sub("", mid) if strip_thinking_suffix else mid
    ver_tuple = tuple(int(part) for part in ver_str.split(".")) if ver_str else ()
    return family, upstream_name, ver_tuple


def format_family_display(family: str) -> str:
    return f"Gemini {family.capitalize()}"


def pick_best_family_models(
    model_ids: list[str],
    excluded_families: set[str] | frozenset[str],
    strip_thinking_suffix: bool = True,
    model_prefix: str = "",
) -> dict[str, str]:
    """Pick the highest-versioned upstream model name per Gemini codename family."""
    best: dict[str, tuple[tuple[int, ...], int, int, str]] = {}
    for mid in model_ids:
        parsed = extract_gemini_family(
            mid,
            excluded_families=excluded_families,
            strip_thinking_suffix=strip_thinking_suffix,
            model_prefix=model_prefix,
        )
        if parsed is None:
            continue
        family, upstream_name, ver_tuple = parsed
        # Prefer higher numeric version, then unsuffixed exact match, then preferred thinking tier (-high > -medium > -low > -xhigh).
        raw_lower = mid.strip().lower()
        exact_bonus = 1 if upstream_name == raw_lower else 0
        suffix_match = THINKING_SUFFIX_RE.search(raw_lower)
        suffix_rank = THINKING_SUFFIX_PRIORITY.get(suffix_match.group(0) if suffix_match else "", 0)
        candidate = (ver_tuple, exact_bonus, suffix_rank, upstream_name)
        prev = best.get(family)
        if prev is None or (candidate[0], candidate[1], candidate[2]) > (prev[0], prev[1], prev[2]):
            best[family] = candidate
    return {family: info[3] for family, info in sorted(best.items())}


def load_auto_pool_state(data_dir: Path) -> dict[str, Any]:
    state_path = data_dir / AUTO_POOL_STATE_NAME
    if not state_path.is_file():
        return {}
    try:
        loaded = json.loads(state_path.read_text(encoding="utf-8"))
        return loaded if isinstance(loaded, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _merge_named_alias_entry(
    entries: list[dict[str, Any]],
    new_entry: dict[str, Any],
    fill_defaults: bool = True,
) -> None:
    name = new_entry.get("name")
    alias = new_entry.get("alias") or ""
    for existing in entries:
        if existing.get("name") == name and (existing.get("alias") or "") == alias:
            if fill_defaults:
                for k, v in new_entry.items():
                    if k not in existing or existing[k] in (None, ""):
                        existing[k] = copy.deepcopy(v)
            return
    entries.append(copy.deepcopy(new_entry))


def _extract_gemini_key_strings(entries: Any) -> list[str]:
    keys: list[str] = []
    seen: set[str] = set()
    if not isinstance(entries, list):
        return keys
    for group in entries:
        if not isinstance(group, dict):
            continue
        raw_keys = group.get("keys")
        if not isinstance(raw_keys, list):
            continue
        for item in raw_keys:
            if not isinstance(item, dict):
                continue
            val = item.get("api-key")
            if isinstance(val, str):
                k = val.strip()
                if k and k not in seen:
                    seen.add(k)
                    keys.append(k)
    return keys


def _default_gemini_api_model_entry(
    name: str,
    *,
    alias: str | None = None,
    display_name: str | None = None,
    max_context_length: int = 1048576,
    thinking_levels: list[str] | None = None,
) -> dict[str, Any]:
    entry: dict[str, Any] = {"name": name}
    if alias:
        entry["alias"] = alias
    if display_name:
        entry["display-name"] = display_name
    entry["max-context-length"] = max_context_length
    if thinking_levels:
        entry["thinking"] = {"levels": list(thinking_levels)}
    return entry


def consolidate_gemini_api_groups(
    result: dict[str, Any],
    gemini_api_config: dict[str, Any] | None,
    auto_pool_state: dict[str, Any] | None,
    auto_pool_config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Consolidate api-keys.gemini (and optionally migrate api-keys.interactions) into one clean group."""
    if not isinstance(gemini_api_config, dict) or not gemini_api_config.get("enable"):
        return result
    api_keys = result.get("api-keys")
    if not isinstance(api_keys, dict):
        return result

    migrate_interactions = bool(gemini_api_config.get("migrateInteractions", True))
    group_name = str(gemini_api_config.get("groupName") or "aistudio-api")
    base_url = str(gemini_api_config.get("baseUrl") or "https://generativelanguage.googleapis.com")
    priority = int(gemini_api_config.get("priority", -1))
    pool_fallback = bool(gemini_api_config.get("includeInPoolsAsFallback", True))
    max_ctx = int(gemini_api_config.get("maxContextLength") or 1048576)
    api_alias_suffix = str(gemini_api_config.get("aliasSuffix") or "-api")
    thinking_levels = [
        str(x) for x in (gemini_api_config.get("thinkingLevels") or ["low", "medium", "high"]) if x
    ]
    base_models = [str(x) for x in (gemini_api_config.get("models") or []) if x]
    extra_models = [str(x) for x in (gemini_api_config.get("extraModels") or []) if x]

    keys: list[str] = []
    seen_keys: set[str] = set()
    sources = ["gemini"]
    if migrate_interactions:
        sources.append("interactions")
    for sec in sources:
        for k in _extract_gemini_key_strings(api_keys.get(sec)):
            if k not in seen_keys:
                seen_keys.add(k)
                keys.append(k)

    if not keys:
        return result

    pool_suffix = str((auto_pool_config or {}).get("poolSuffix") or "-pool")
    raw_excluded = (auto_pool_config or {}).get("excludedFamilies")
    excluded_families = (
        frozenset(str(x).lower() for x in raw_excluded)
        if isinstance(raw_excluded, list)
        else DEFAULT_EXCLUDED_FAMILIES
    )

    providers_state = (auto_pool_state or {}).get("providers")
    discovered_raw = (
        providers_state.get(group_name)
        if isinstance(providers_state, dict) and isinstance(providers_state.get(group_name), list)
        else []
    )
    discovered = [str(x) for x in discovered_raw if isinstance(x, str) and x.strip()]

    family_map = pick_best_family_models(
        discovered if discovered else base_models,
        excluded_families=excluded_families,
        strip_thinking_suffix=True,
    )

    existing_pool_aliases: set[str] = set()
    oauth_aliases = (result.get("oauth") or {}).get("model-alias")
    if isinstance(oauth_aliases, dict):
        for entries in oauth_aliases.values():
            if isinstance(entries, list):
                for item in entries:
                    if isinstance(item, dict):
                        al = item.get("alias")
                        if isinstance(al, str) and al.endswith(pool_suffix):
                            existing_pool_aliases.add(al)
    for entry in (api_keys.get("openai-compatibility") or []):
        if isinstance(entry, dict):
            for item in (entry.get("models") or []):
                if isinstance(item, dict):
                    al = item.get("alias")
                    if isinstance(al, str) and al.endswith(pool_suffix):
                        existing_pool_aliases.add(al)

    models_out: list[dict[str, Any]] = []
    for fam, upstream_name in sorted(family_map.items()):
        display = format_family_display(fam)
        pool_alias = f"gemini-{fam}{pool_suffix}"
        if pool_fallback and pool_alias in existing_pool_aliases:
            _merge_named_alias_entry(
                models_out,
                _default_gemini_api_model_entry(
                    upstream_name,
                    alias=pool_alias,
                    display_name=display,
                    max_context_length=max_ctx,
                    thinking_levels=thinking_levels,
                ),
                fill_defaults=True,
            )
        _merge_named_alias_entry(
            models_out,
            _default_gemini_api_model_entry(
                upstream_name,
                alias=f"gemini-{fam}{api_alias_suffix}",
                display_name=f"{display} (API)",
                max_context_length=max_ctx,
                thinking_levels=thinking_levels,
            ),
            fill_defaults=True,
        )
        _merge_named_alias_entry(
            models_out,
            _default_gemini_api_model_entry(
                upstream_name,
                max_context_length=max_ctx,
                thinking_levels=thinking_levels,
            ),
            fill_defaults=True,
        )

    discovered_set = set(discovered)
    for raw_name in extra_models:
        if discovered_set and raw_name not in discovered_set:
            continue
        _merge_named_alias_entry(
            models_out,
            _default_gemini_api_model_entry(
                raw_name,
                max_context_length=max_ctx,
                thinking_levels=thinking_levels,
            ),
            fill_defaults=True,
        )

    api_keys["gemini"] = [
        {
            "name": group_name,
            "base-url": base_url,
            "priority": priority,
            "disable-cooling": False,
            "models": models_out,
            "keys": [{"api-key": k} for k in keys],
        }
    ]
    if migrate_interactions and "interactions" in api_keys:
        del api_keys["interactions"]
    return result


def merge_auto_pool_into_yaml(
    result: dict[str, Any],
    auto_pool_config: dict[str, Any] | None,
    auto_pool_state: dict[str, Any] | None,
) -> dict[str, Any]:
    """Merge discovered cross-provider Gemini family pools into reconciled YAML without dropping baseline entries."""
    if not isinstance(auto_pool_config, dict) or not auto_pool_config.get("enable"):
        return result
    providers_state = (auto_pool_state or {}).get("providers")
    if not isinstance(providers_state, dict) or not providers_state:
        return result

    oauth_channels = [str(c) for c in (auto_pool_config.get("oauthChannels") or []) if c]
    compat_provider = str(auto_pool_config.get("compatProvider") or "gemini-app2api")
    pool_suffix = str(auto_pool_config.get("poolSuffix") or "-pool")
    compat_alias_suffix = str(auto_pool_config.get("compatAliasSuffix") or "-app2api")
    family_app_aliases = {
        str(k).lower(): str(v)
        for k, v in (auto_pool_config.get("familyAppAliases") or {}).items()
        if k and v
    }
    max_ctx = int(auto_pool_config.get("maxContextLength") or 1048576)
    min_providers = max(2, int(auto_pool_config.get("minProviders") or 2))
    raw_excluded = auto_pool_config.get("excludedFamilies")
    excluded_families = (
        frozenset(str(x).lower() for x in raw_excluded)
        if isinstance(raw_excluded, list)
        else DEFAULT_EXCLUDED_FAMILIES
    )

    extra_compat_specs: dict[str, dict[str, Any]] = {}
    for item in (auto_pool_config.get("extraCompatProviders") or []):
        if isinstance(item, dict) and str(item.get("name") or "").strip():
            pname = str(item["name"]).strip()
            extra_compat_specs[pname] = {
                "name": pname,
                "modelPrefix": str(item.get("modelPrefix") or ""),
                "stripThinkingSuffix": bool(item.get("stripThinkingSuffix", False)),
                "thinkingLevels": [str(x) for x in (item.get("thinkingLevels") or []) if x],
                "dedicatedAliasSuffix": item.get("dedicatedAliasSuffix"),
                "isPrimary": False,
            }

    compat_specs: dict[str, dict[str, Any]] = {
        compat_provider: {
            "name": compat_provider,
            "modelPrefix": "",
            "stripThinkingSuffix": False,
            "thinkingLevels": [],
            "dedicatedAliasSuffix": compat_alias_suffix,
            "isPrimary": True,
        }
    }
    for pname, spec in extra_compat_specs.items():
        if pname != compat_provider:
            compat_specs[pname] = spec

    # Normalize discovered models per provider into {family: upstream_name}.
    by_provider: dict[str, dict[str, str]] = {}
    all_providers = list(dict.fromkeys([*oauth_channels, *compat_specs.keys()]))
    for prov in all_providers:
        raw_ids = providers_state.get(prov)
        if isinstance(raw_ids, list):
            ids = [str(x) for x in raw_ids if isinstance(x, str)]
            spec = compat_specs.get(prov)
            by_provider[prov] = pick_best_family_models(
                ids,
                excluded_families=excluded_families,
                strip_thinking_suffix=(prov in oauth_channels) if spec is None else bool(spec["stripThinkingSuffix"]),
                model_prefix="" if spec is None else str(spec["modelPrefix"]),
            )

    # Determine which families exist across >= min_providers.
    family_providers: dict[str, dict[str, str]] = {}
    for prov, fam_map in by_provider.items():
        for fam, upstream_name in fam_map.items():
            family_providers.setdefault(fam, {})[prov] = upstream_name

    pooled_families = {
        fam: prov_map
        for fam, prov_map in sorted(family_providers.items())
        if len(prov_map) >= min_providers
    }

    # Also enrich any baseline pool aliases already declared in OAuth channels.
    oauth_sec = result.setdefault("oauth", {})
    if isinstance(oauth_sec, dict) and pooled_families:
        model_alias = oauth_sec.setdefault("model-alias", {})
        settings = oauth_sec.setdefault("settings", {})
        if isinstance(model_alias, dict) and isinstance(settings, dict):
            for ch in oauth_channels:
                ch_aliases = list(model_alias.get(ch) or [])
                ch_settings = list(settings.get(ch) or [])
                for fam, prov_map in pooled_families.items():
                    if ch not in prov_map:
                        continue
                    upstream_name = prov_map[ch]
                    pool_alias = f"gemini-{fam}{pool_suffix}"
                    _merge_named_alias_entry(
                        ch_aliases,
                        {
                            "name": upstream_name,
                            "alias": pool_alias,
                            "display-name": format_family_display(fam),
                            "fork": True,
                            "force-mapping": True,
                        },
                        fill_defaults=True,
                    )
                    _merge_named_alias_entry(
                        ch_settings,
                        {
                            "name": upstream_name,
                            "alias": pool_alias,
                            "max-context-length": max_ctx,
                        },
                        fill_defaults=True,
                    )
                if ch_aliases:
                    model_alias[ch] = ch_aliases
                if ch_settings:
                    settings[ch] = ch_settings

    # Reconcile compat provider models (e.g. gemini-app2api, ecpa-antigravity-acp) cleanly in deterministic order.
    api_keys = result.get("api-keys")
    if isinstance(api_keys, dict):
        compat_list = api_keys.get("openai-compatibility")
        if isinstance(compat_list, list):
            for entry in compat_list:
                if not isinstance(entry, dict):
                    continue
                prov_name = str(entry.get("name") or "")
                spec = compat_specs.get(prov_name)
                if spec is None:
                    if prov_name == "ecpa-antigravity-acp" and isinstance(entry.get("models"), list):
                        pool_alias_re = re.compile(rf"^gemini-[a-z0-9-]+{re.escape(pool_suffix)}$")
                        cleaned = [
                            m for m in entry["models"]
                            if not (
                                isinstance(m, dict)
                                and m.get("force-mapping") is True
                                and isinstance(m.get("alias"), str)
                                and pool_alias_re.fullmatch(m["alias"])
                            )
                        ]
                        if len(cleaned) != len(entry["models"]):
                            entry["models"] = cleaned
                    continue
                if not spec["isPrimary"] and entry.get("disabled") is True:
                    continue
                existing_models = [
                    copy.deepcopy(m) for m in (entry.get("models") or []) if isinstance(m, dict)
                ]
                existing_by_key: dict[tuple[str, str], dict[str, Any]] = {}
                ordered_raw_names: list[str] = []
                extra_aliased: dict[str, list[dict[str, Any]]] = {}
                for m in existing_models:
                    name = str(m.get("name") or "")
                    if not name:
                        continue
                    alias = str(m.get("alias") or "")
                    existing_by_key[(name, alias)] = m
                    if name not in ordered_raw_names:
                        ordered_raw_names.append(name)
                    if alias:
                        extra_aliased.setdefault(name, []).append(m)

                # Append any newly discovered raw model IDs from compat provider state.
                discovered_compat = providers_state.get(prov_name)
                if isinstance(discovered_compat, list):
                    for raw_id in discovered_compat:
                        if isinstance(raw_id, str) and raw_id and raw_id not in ordered_raw_names:
                            ordered_raw_names.append(raw_id)

                compat_family_map = by_provider.get(prov_name) or {}
                model_prefix = str(spec["modelPrefix"])
                strip_suffix = bool(spec["stripThinkingSuffix"])
                thinking_levels = list(spec["thinkingLevels"])
                ded_suffix = spec["dedicatedAliasSuffix"]
                is_primary = bool(spec["isPrimary"])
                new_models: list[dict[str, Any]] = []
                for raw_name in ordered_raw_names:
                    parsed = extract_gemini_family(
                        raw_name,
                        excluded_families=excluded_families,
                        strip_thinking_suffix=strip_suffix,
                        model_prefix=model_prefix,
                    )
                    fam = parsed[0] if parsed else None
                    is_pooled_here = (
                        fam is not None
                        and fam in pooled_families
                        and compat_family_map.get(fam) == raw_name
                    )
                    if is_pooled_here and fam is not None:
                        display = format_family_display(fam)
                        pool_alias = f"gemini-{fam}{pool_suffix}"
                        pool_entry = copy.deepcopy(existing_by_key.get((raw_name, pool_alias)) or {})
                        pool_entry.setdefault("name", raw_name)
                        pool_entry.setdefault("alias", pool_alias)
                        pool_entry.setdefault("display-name", display)
                        pool_entry.setdefault("force-mapping", True)
                        pool_entry.setdefault("max-context-length", max_ctx)
                        if thinking_levels:
                            pool_entry["thinking"] = {"levels": list(thinking_levels)}
                        _merge_named_alias_entry(new_models, pool_entry, fill_defaults=True)

                        if is_primary:
                            dedicated_alias = family_app_aliases.get(
                                fam, f"gemini-{fam}{ded_suffix}"
                            )
                            dedicated_existing = existing_by_key.get((raw_name, dedicated_alias))
                            if dedicated_existing is not None:
                                dedicated_entry = copy.deepcopy(dedicated_existing)
                                dedicated_entry.setdefault("display-name", f"{display} (app2api)")
                                dedicated_entry.setdefault("max-context-length", max_ctx)
                            else:
                                dedicated_entry = {
                                    "name": raw_name,
                                    "alias": dedicated_alias,
                                    "display-name": f"{display} (app2api)",
                                    "force-mapping": True,
                                    "max-context-length": max_ctx,
                                }
                            _merge_named_alias_entry(new_models, dedicated_entry, fill_defaults=True)
                        elif isinstance(ded_suffix, str) and ded_suffix:
                            dedicated_alias = f"gemini-{fam}{ded_suffix}"
                            dedicated_existing = existing_by_key.get((raw_name, dedicated_alias))
                            if dedicated_existing is not None:
                                dedicated_entry = copy.deepcopy(dedicated_existing)
                                dedicated_entry.setdefault("display-name", f"{display} ({prov_name})")
                                dedicated_entry.setdefault("max-context-length", max_ctx)
                            else:
                                dedicated_entry = {
                                    "name": raw_name,
                                    "alias": dedicated_alias,
                                    "display-name": f"{display} ({prov_name})",
                                    "force-mapping": True,
                                    "max-context-length": max_ctx,
                                }
                            if thinking_levels:
                                dedicated_entry["thinking"] = {"levels": list(thinking_levels)}
                            _merge_named_alias_entry(new_models, dedicated_entry, fill_defaults=True)

                        # Preserve any extra custom declarative aliases on this raw model.
                        for m in extra_aliased.get(raw_name, []):
                            _merge_named_alias_entry(new_models, m, fill_defaults=False)

                        raw_entry = copy.deepcopy(existing_by_key.get((raw_name, "")) or {"name": raw_name})
                        if is_primary:
                            raw_entry.setdefault("max-context-length", max_ctx)
                        _merge_named_alias_entry(new_models, raw_entry, fill_defaults=True)
                    else:
                        for m in extra_aliased.get(raw_name, []):
                            _merge_named_alias_entry(new_models, m, fill_defaults=False)
                        raw_entry = copy.deepcopy(existing_by_key.get((raw_name, "")) or {"name": raw_name})
                        if fam is not None and is_primary:
                            raw_entry.setdefault("max-context-length", max_ctx)
                        _merge_named_alias_entry(new_models, raw_entry, fill_defaults=True)
                entry["models"] = new_models
    return result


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
    auto_pool_config: dict[str, Any] | None = None,
    auto_pool_state: dict[str, Any] | None = None,
    gemini_api_config: dict[str, Any] | None = None,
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

    # Merge auto-discovered cross-provider Gemini family pools on top of declarative baseline.
    merge_auto_pool_into_yaml(result, auto_pool_config, auto_pool_state)

    # Consolidate official Gemini API (AI Studio API keys) onto generateContent with proper thinking/context metadata.
    consolidate_gemini_api_groups(result, gemini_api_config, auto_pool_state, auto_pool_config)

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
    auto_pool_config: dict[str, Any] | None = None,
    yaml_only: bool = False,
    gemini_api_config: dict[str, Any] | None = None,
) -> dict[str, bool]:
    data_dir.mkdir(parents=True, exist_ok=True)
    lock_path = data_dir / ".reconcile.lock"
    with lock_path.open("a+", encoding="utf-8") as lock_file:
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
        try:
            toml_path = data_dir / "config.toml"
            yaml_path = data_dir / "cpa-core" / "config.yaml"

            toml_text: str | None = None
            toml_changed = False
            if not yaml_only:
                existing_toml_text = toml_path.read_text(encoding="utf-8") if toml_path.is_file() else None
                existing_toml: dict[str, Any] = tomllib.loads(existing_toml_text) if existing_toml_text is not None else {}
                decl_toml = tomllib.loads(declarative_toml_path.read_text(encoding="utf-8"))
                merged_toml = reconcile_toml_data(existing_toml, decl_toml)
                toml_text = tomli_w.dumps(merged_toml)
                toml_changed = (existing_toml_text is None) or (existing_toml_text != toml_text)

            existing_yaml_text = yaml_path.read_text(encoding="utf-8") if yaml_path.is_file() else None
            existing_yaml: dict[str, Any] = {}
            if existing_yaml_text is not None:
                loaded = yaml.safe_load(existing_yaml_text)
                if isinstance(loaded, dict):
                    existing_yaml = loaded
            decl_yaml = yaml.safe_load(declarative_yaml_path.read_text(encoding="utf-8")) or {}
            auto_pool_state = load_auto_pool_state(data_dir) if (auto_pool_config or gemini_api_config) else None
            merged_yaml = reconcile_yaml_data(
                existing_yaml,
                decl_yaml,
                plugin_specs,
                provider_overrides,
                auto_pool_config=auto_pool_config,
                auto_pool_state=auto_pool_state,
                gemini_api_config=gemini_api_config,
            )
            yaml_text = render_yaml(merged_yaml)

            yaml_changed = (existing_yaml_text is None) or (existing_yaml_text != yaml_text)

            # Validate candidate config.yaml before touching disk whenever YAML changes.
            if yaml_changed and cli_proxy_api is not None and cli_proxy_api.is_file():
                yaml_path.parent.mkdir(parents=True, exist_ok=True)
                fd, tmp_name = tempfile.mkstemp(
                    prefix=".config.yaml.check.", suffix=".yaml", dir=str(yaml_path.parent)
                )
                tmp_path = Path(tmp_name)
                try:
                    with os.fdopen(fd, "w", encoding="utf-8") as f:
                        f.write(yaml_text)
                    validate_core_config(cli_proxy_api, tmp_path)
                finally:
                    tmp_path.unlink(missing_ok=True)

            if dry_run:
                return {"toml_changed": toml_changed, "yaml_changed": yaml_changed}

            toml_written = (
                atomic_write_if_changed(toml_path, toml_text, mode=0o600)
                if toml_text is not None
                else False
            )
            yaml_written = atomic_write_if_changed(yaml_path, yaml_text, mode=0o600)
            return {"toml_changed": toml_written, "yaml_changed": yaml_written}
        finally:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)


def main() -> int:
    parser = argparse.ArgumentParser(description="Reconcile EasyCLIProxyAPI declarative configs")
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--declarative-toml", required=True, type=Path)
    parser.add_argument("--declarative-yaml", required=True, type=Path)
    parser.add_argument("--plugins-json", required=True, type=Path)
    parser.add_argument("--provider-overrides-json", required=True, type=Path)
    parser.add_argument("--auto-pool-config", type=Path, default=None)
    parser.add_argument("--gemini-api-config", type=Path, default=None)
    parser.add_argument("--cli-proxy-api", type=Path, default=None)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--yaml-only", action="store_true")
    args = parser.parse_args()

    plugin_specs = json.loads(args.plugins_json.read_text(encoding="utf-8"))
    provider_overrides = json.loads(args.provider_overrides_json.read_text(encoding="utf-8"))
    auto_pool_config = (
        json.loads(args.auto_pool_config.read_text(encoding="utf-8"))
        if args.auto_pool_config is not None and args.auto_pool_config.is_file()
        else None
    )
    gemini_api_config = (
        json.loads(args.gemini_api_config.read_text(encoding="utf-8"))
        if args.gemini_api_config is not None and args.gemini_api_config.is_file()
        else None
    )

    res = reconcile_files(
        data_dir=args.data_dir,
        declarative_toml_path=args.declarative_toml,
        declarative_yaml_path=args.declarative_yaml,
        plugin_specs=plugin_specs,
        provider_overrides=provider_overrides,
        cli_proxy_api=args.cli_proxy_api,
        dry_run=args.dry_run,
        auto_pool_config=auto_pool_config,
        yaml_only=args.yaml_only,
        gemini_api_config=gemini_api_config,
    )
    print(json.dumps(res))
    return 0


if __name__ == "__main__":
    sys.exit(main())
