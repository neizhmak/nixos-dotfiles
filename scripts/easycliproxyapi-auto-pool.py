#!/usr/bin/env python3
"""Live cross-provider Gemini family pool sync for EasyCLIProxyAPI.

Discovers available models from local CLIProxyAPI OAuth model-definitions and the
configured openai-compatibility provider (e.g. gemini-app2api), persists non-secret
provider snapshots in <data-dir>/auto-pool-state.json (retaining prior snapshots on
transient fetch errors), and runs easycliproxyapi-reconcile-config.py so CLIProxyAPI
hot-reloads cpa-core/config.yaml with zero downtime.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable

import yaml


def load_reconciler(reconcile_script: Path) -> Any:
    spec = importlib.util.spec_from_file_location("ecpa_reconcile", reconcile_script)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load reconciler from {reconcile_script}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _extract_first_key(entries: Any) -> str:
    if not isinstance(entries, list):
        return ""
    for item in entries:
        if isinstance(item, str) and item.strip():
            return item.strip()
        if isinstance(item, dict):
            val = item.get("api-key") or item.get("key") or ""
            if isinstance(val, str) and val.strip():
                return val.strip()
    return ""


def fetch_json(url: str, headers: dict[str, str], timeout: float = 5.0) -> Any:
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def extract_oauth_model_ids(payload: Any) -> list[str]:
    models = payload.get("models", []) if isinstance(payload, dict) else []
    result: list[str] = []
    for item in models:
        if not isinstance(item, dict):
            continue
        methods = item.get("supportedGenerationMethods")
        if isinstance(methods, list) and "generateContent" not in methods:
            continue
        mid = item.get("id") or item.get("name")
        if isinstance(mid, str) and mid.strip():
            val = mid.strip()
            if val.startswith("models/"):
                val = val[7:]
            if val not in result:
                result.append(val)
    return sorted(result)


def extract_compat_model_ids(payload: Any) -> list[str]:
    data = payload.get("data", []) if isinstance(payload, dict) else []
    result: list[str] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        mid = item.get("id")
        if isinstance(mid, str) and mid.strip():
            val = mid.strip()
            if val not in result:
                result.append(val)
    return result


def merge_provider_snapshots(
    previous_state: dict[str, Any],
    fetched_providers: dict[str, list[str] | None],
) -> tuple[dict[str, Any], bool]:
    """Update only providers that returned a non-empty list; preserve prior data on errors."""
    prev_providers = previous_state.get("providers") if isinstance(previous_state, dict) else {}
    merged: dict[str, list[str]] = {}
    if isinstance(prev_providers, dict):
        for k, v in prev_providers.items():
            if isinstance(v, list):
                merged[str(k)] = [str(x) for x in v if isinstance(x, str)]
    for prov, fresh in fetched_providers.items():
        if fresh:
            merged[prov] = list(fresh)
    next_state = {"providers": {k: merged[k] for k in sorted(merged)}}
    prev_norm = {"providers": prev_providers} if isinstance(prev_providers, dict) else {"providers": {}}
    changed = next_state != prev_norm
    return next_state, changed


def discover_providers(
    data_dir: Path,
    backend_core_port: int,
    oauth_channels: list[str],
    compat_provider: str,
    extra_compat_providers: list[str] | None = None,
    gemini_api_config: dict[str, Any] | None = None,
    fetcher: Callable[[str, dict[str, str], float], Any] = fetch_json,
) -> tuple[dict[str, list[str] | None], dict[str, str]]:
    """Query local provider model catalogs without logging secrets."""
    fetched: dict[str, list[str] | None] = {}
    errors: dict[str, str] = {}

    toml_path = data_dir / "config.toml"
    yaml_path = data_dir / "cpa-core" / "config.yaml"
    mgmt_secret = ""
    if toml_path.is_file():
        toml_cfg = tomllib.loads(toml_path.read_text(encoding="utf-8"))
        mgmt_secret = str(toml_cfg.get("management-secret-key") or "").strip()

    if mgmt_secret:
        mgmt_hdr = {"Authorization": f"Bearer {mgmt_secret}"}
        for ch in oauth_channels:
            url = f"http://127.0.0.1:{backend_core_port}/v0/management/model-definitions/{urllib.parse.quote(ch)}"
            try:
                payload = fetcher(url, mgmt_hdr, 5.0)
                ids = extract_oauth_model_ids(payload)
                fetched[ch] = ids or None
                if not ids:
                    errors[ch] = "empty model list"
            except Exception as exc:
                fetched[ch] = None
                errors[ch] = type(exc).__name__
    else:
        errors["oauth"] = "missing management secret"

    compat_targets = list(
        dict.fromkeys(
            [p for p in [compat_provider, *(extra_compat_providers or [])] if isinstance(p, str) and p]
        )
    )
    compat_entries: dict[str, dict[str, Any]] = {}
    if yaml_path.is_file():
        yaml_cfg = yaml.safe_load(yaml_path.read_text(encoding="utf-8")) or {}
        compat_list = ((yaml_cfg.get("api-keys") or {}).get("openai-compatibility") or [])
        for entry in compat_list:
            if isinstance(entry, dict) and isinstance(entry.get("name"), str):
                compat_entries[entry["name"]] = entry

    for target_name in compat_targets:
        entry = compat_entries.get(target_name)
        is_extra = target_name != compat_provider
        if entry is None:
            if not is_extra:
                errors[target_name] = "missing endpoint or key"
            continue
        if is_extra and entry.get("disabled") is True:
            continue
        c_base_url = str(entry.get("base-url") or "").rstrip("/")
        c_key = _extract_first_key(entry.get("keys") or entry.get("api-key-entries"))
        if c_base_url and c_key:
            url = f"{c_base_url}/models"
            try:
                payload = fetcher(url, {"Authorization": f"Bearer {c_key}"}, 5.0)
                ids = extract_compat_model_ids(payload)
                fetched[target_name] = ids or None
                if not ids:
                    errors[target_name] = "empty model list"
            except Exception as exc:
                fetched[target_name] = None
                errors[target_name] = type(exc).__name__
        else:
            errors[target_name] = "missing endpoint or key"

    # Optionally discover generateContent-capable models directly from the configured official Gemini API group.
    if isinstance(gemini_api_config, dict) and gemini_api_config.get("enable") and yaml_path.is_file():
        group_name = str(gemini_api_config.get("groupName") or "aistudio-api")
        yaml_cfg = yaml.safe_load(yaml_path.read_text(encoding="utf-8")) or {}
        api_keys_sec = yaml_cfg.get("api-keys") or {}
        g_base_url = str(gemini_api_config.get("baseUrl") or "https://generativelanguage.googleapis.com").rstrip("/")
        g_key = ""
        for entry in (api_keys_sec.get("gemini") or []):
            if isinstance(entry, dict) and entry.get("name") == group_name:
                g_base_url = str(entry.get("base-url") or g_base_url).rstrip("/")
                g_key = _extract_first_key(entry.get("keys") or entry.get("api-key-entries"))
                break
        if not g_key:
            for sec in ("gemini", "interactions"):
                for entry in (api_keys_sec.get(sec) or []):
                    if isinstance(entry, dict):
                        g_key = _extract_first_key(entry.get("keys") or entry.get("api-key-entries"))
                        if g_key:
                            break
                if g_key:
                    break
        if g_key:
            url = f"{g_base_url}/v1beta/models?pageSize=200"
            try:
                payload = fetcher(url, {"x-goog-api-key": g_key}, 10.0)
                ids = extract_oauth_model_ids(payload)
                fetched[group_name] = ids or None
                if not ids:
                    errors[group_name] = "empty model list"
            except Exception as exc:
                fetched[group_name] = None
                errors[group_name] = type(exc).__name__
        else:
            errors[group_name] = "missing gemini api key"

    return fetched, errors


def wait_for_hot_reload(
    data_dir: Path,
    core_port: int,
    expected_pools: set[str],
    timeout_sec: float = 5.0,
) -> bool:
    if not expected_pools:
        return True
    toml_path = data_dir / "config.toml"
    api_key = ""
    if toml_path.is_file():
        toml_cfg = tomllib.loads(toml_path.read_text(encoding="utf-8"))
        api_key = _extract_first_key(toml_cfg.get("api-keys"))
    if not api_key:
        yaml_path = data_dir / "cpa-core" / "config.yaml"
        if yaml_path.is_file():
            yaml_cfg = yaml.safe_load(yaml_path.read_text(encoding="utf-8")) or {}
            api_key = _extract_first_key((yaml_cfg.get("access") or {}).get("api-keys"))
    if not api_key:
        time.sleep(0.5)
        return False

    deadline = time.monotonic() + timeout_sec
    url = f"http://127.0.0.1:{core_port}/v1/models"
    headers = {"Authorization": f"Bearer {api_key}"}
    while time.monotonic() < deadline:
        try:
            payload = fetch_json(url, headers, 2.0)
            live_ids = {str(m.get("id")) for m in (payload.get("data") or []) if isinstance(m, dict)}
            if expected_pools.issubset(live_ids):
                return True
        except Exception:
            pass
        time.sleep(0.25)
    return False


def refresh_pi_web(pi_agent_dir: Path, pi_refresh_url: str, cache_files: list[str]) -> bool:
    for fname in cache_files:
        target = pi_agent_dir / fname
        try:
            if target.is_file():
                target.unlink()
        except OSError:
            pass
    if not pi_refresh_url:
        return True
    parsed = urllib.parse.urlparse(pi_refresh_url)
    host_hdr = parsed.netloc
    origin = f"{parsed.scheme}://{parsed.netloc}"
    req = urllib.request.Request(
        pi_refresh_url,
        data=b"{}",
        method="POST",
        headers={
            "Host": host_hdr,
            "Origin": origin,
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20.0) as resp:
            resp.read()
            return 200 <= resp.status < 300
    except (urllib.error.URLError, OSError):
        return False


def main() -> int:
    parser = argparse.ArgumentParser(description="Sync live Gemini family pools into EasyCLIProxyAPI config.yaml")
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--reconcile-script", required=True, type=Path)
    parser.add_argument("--declarative-toml", required=True, type=Path)
    parser.add_argument("--declarative-yaml", required=True, type=Path)
    parser.add_argument("--plugins-json", required=True, type=Path)
    parser.add_argument("--provider-overrides-json", required=True, type=Path)
    parser.add_argument("--auto-pool-config", required=True, type=Path)
    parser.add_argument("--gemini-api-config", type=Path, default=None)
    parser.add_argument("--cli-proxy-api", type=Path, default=None)
    parser.add_argument("--core-port", type=int, default=8317)
    parser.add_argument("--backend-core-port", type=int, default=18317)
    parser.add_argument("--pi-agent-dir", type=Path, default=None)
    parser.add_argument("--pi-refresh-url", type=str, default="")
    parser.add_argument("--pi-cache-file", action="append", default=[])
    args = parser.parse_args()

    auto_pool_config = json.loads(args.auto_pool_config.read_text(encoding="utf-8"))
    gemini_api_config = (
        json.loads(args.gemini_api_config.read_text(encoding="utf-8"))
        if args.gemini_api_config is not None and args.gemini_api_config.is_file()
        else None
    )
    if not auto_pool_config.get("enable"):
        return 0

    mod = load_reconciler(args.reconcile_script)
    oauth_channels = [str(c) for c in (auto_pool_config.get("oauthChannels") or []) if c]
    compat_provider = str(auto_pool_config.get("compatProvider") or "gemini-app2api")
    extra_compat_providers = [
        str(item["name"]).strip()
        for item in (auto_pool_config.get("extraCompatProviders") or [])
        if isinstance(item, dict) and str(item.get("name") or "").strip()
    ]

    fetched, errors = discover_providers(
        data_dir=args.data_dir,
        backend_core_port=args.backend_core_port,
        oauth_channels=oauth_channels,
        compat_provider=compat_provider,
        extra_compat_providers=extra_compat_providers,
        gemini_api_config=gemini_api_config,
    )
    prev_state = mod.load_auto_pool_state(args.data_dir)
    next_state, state_changed = merge_provider_snapshots(prev_state, fetched)

    state_path = args.data_dir / mod.AUTO_POOL_STATE_NAME
    if state_changed and next_state["providers"]:
        mod.atomic_write_if_changed(
            state_path,
            json.dumps(next_state, indent=2, sort_keys=True) + "\n",
            mode=0o600,
        )

    plugin_specs = json.loads(args.plugins_json.read_text(encoding="utf-8"))
    provider_overrides = json.loads(args.provider_overrides_json.read_text(encoding="utf-8"))
    res = mod.reconcile_files(
        data_dir=args.data_dir,
        declarative_toml_path=args.declarative_toml,
        declarative_yaml_path=args.declarative_yaml,
        plugin_specs=plugin_specs,
        provider_overrides=provider_overrides,
        cli_proxy_api=args.cli_proxy_api,
        auto_pool_config=auto_pool_config,
        yaml_only=True,
        gemini_api_config=gemini_api_config,
    )

    pi_refreshed = False
    hot_reloaded = None
    if res.get("yaml_changed"):
        pool_suffix = str(auto_pool_config.get("poolSuffix") or "-pool")
        yaml_cfg = yaml.safe_load((args.data_dir / "cpa-core" / "config.yaml").read_text(encoding="utf-8")) or {}
        expected_pools: set[str] = set()
        for entries in ((yaml_cfg.get("oauth") or {}).get("model-alias") or {}).values():
            if isinstance(entries, list):
                for item in entries:
                    alias = item.get("alias") if isinstance(item, dict) else ""
                    if isinstance(alias, str) and alias.endswith(pool_suffix):
                        expected_pools.add(alias)
        hot_reloaded = wait_for_hot_reload(args.data_dir, args.core_port, expected_pools)
        if args.pi_agent_dir is not None:
            pi_refreshed = refresh_pi_web(args.pi_agent_dir, args.pi_refresh_url, args.pi_cache_file)

    print(
        json.dumps(
            {
                "state_changed": state_changed,
                "yaml_changed": bool(res.get("yaml_changed")),
                "hot_reloaded": hot_reloaded,
                "pi_refreshed": pi_refreshed,
                "errors": errors,
            },
            sort_keys=True,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
