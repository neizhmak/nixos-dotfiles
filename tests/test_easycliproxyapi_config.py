import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RECONCILE_PATH = ROOT / "scripts" / "easycliproxyapi-reconcile-config.py"

try:
    import tomllib  # noqa: F401
    import tomli_w  # noqa: F401
    import yaml  # noqa: F401

    HAS_DEPS = True
except ImportError:
    HAS_DEPS = False


def load_reconciler():
    spec = importlib.util.spec_from_file_location("ecpa_reconcile", RECONCILE_PATH)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


@unittest.skipUnless(HAS_DEPS, "requires pyyaml and tomli_w")
class TestEasyCLIProxyAPIConfigReconciler(unittest.TestCase):
    def setUp(self):
        self.mod = load_reconciler()

    def test_reconcile_toml_preserves_secrets_and_enforces_declarative(self):
        existing = {
            "port": 9999,
            "routing-strategy": "fill-first",
            "management-secret-key": "mgmt-secret-xyz",
            "api-keys": [{"key": "client-key-1"}],
            "api-access-remarks": {"client-key-1": "local"},
            "webui": {
                "host": "0.0.0.0",
                "port": 9999,
                "password-hash": "$2b$10$hashvalue",
                "session-secret": "sess-secret",
                "session-version": 2,
            },
            "window-width": 1400,
        }
        declarative = {
            "port": 18317,
            "routing-strategy": "round-robin",
            "management-secret-key": "MUST-NOT-OVERRIDE",
            "webui": {
                "host": "127.0.0.1",
                "port": 18317,
                "password-hash": "MUST-NOT-OVERRIDE",
            },
            "auto-update": {"enabled": False, "update-app": False, "update-core": False},
        }
        merged = self.mod.reconcile_toml_data(existing, declarative)
        self.assertEqual(merged["port"], 18317)
        self.assertEqual(merged["routing-strategy"], "round-robin")
        self.assertEqual(merged["management-secret-key"], "mgmt-secret-xyz")
        self.assertEqual(merged["api-keys"], [{"key": "client-key-1"}])
        self.assertEqual(merged["api-access-remarks"], {"client-key-1": "local"})
        self.assertEqual(merged["webui"]["host"], "127.0.0.1")
        self.assertEqual(merged["webui"]["port"], 18317)
        self.assertEqual(merged["webui"]["password-hash"], "$2b$10$hashvalue")
        self.assertEqual(merged["webui"]["session-secret"], "sess-secret")
        self.assertEqual(merged["webui"]["session-version"], 2)
        self.assertEqual(merged["window-width"], 1400)
        self.assertEqual(merged["auto-update"]["enabled"], False)

    def test_reconcile_yaml_preserves_secrets_drops_stale_plugins_and_applies_overrides(self):
        existing = {
            "config-version": 8,
            "server": {
                "server-id": "uuid-1234",
                "github-token": "ghp_secret",
                "host": "0.0.0.0",
                "port": 8317,
            },
            "access": {"api-keys": ["client-key-1"]},
            "management": {"allow-remote": False, "secret-key": "mgmt-hash"},
            "plugins": {
                "enabled": False,
                "configs": {
                    "aistudio2api": {
                        "enabled": False,
                        "store": {"id": "aistudio2api", "version": "1.0.0", "release-tag": "v1.0.0", "author": "alice"},
                    },
                    "example": {"enabled": True},
                },
            },
            "oauth": {
                "auth-dir": "../oauth",
                "model-alias": {"antigravity": [{"name": "old-model", "alias": "stale"}]},
                "settings": {"antigravity": [{"name": "old-model", "max-context-length": 123}]},
            },
            "api-keys": {
                "openai-compatibility": [
                    {
                        "name": "example-provider",
                        "base-url": "https://api.example.com/v1",
                        "disabled": False,
                        "keys": [{"api-key": "sk-keep-me"}],
                        "models": [{"name": "m1"}],
                    },
                    {
                        "name": "gemini-app2api",
                        "base-url": "http://127.0.0.1:9999/v1",
                        "disabled": True,
                        "keys": [{"api-key": "sk-app2api"}],
                        "models": [{"name": "gemini-helium"}],
                    },
                ]
            },
        }
        declarative = {
            "config-version": 8,
            "server": {"host": "127.0.0.1", "port": 18317},
            "management": {"allow-remote": True},
            "plugins": {"enabled": True, "dir": "plugins", "store-sources": ["https://example.com/reg.json"]},
            "oauth": {
                "auth-dir": "../oauth",
                "model-alias": {"antigravity": [{"name": "gemini-helium", "alias": "gemini-helium-pool"}]},
                "settings": {"antigravity": [{"name": "gemini-helium", "max-context-length": 1048576}]},
            },
        }
        plugin_specs = [
            {"id": "aistudio2api", "enabled": True, "version": "1.3.1", "releaseTag": "v1.3.1"},
            {"id": "freetier", "enabled": False, "version": "0.1.86", "releaseTag": "v0.1.86"},
        ]
        provider_overrides = {
            "gemini-app2api": {
                "base-url": "http://127.0.0.1:18989/v1",
                "disabled": False,
                "keys": [{"api-key": "MUST-NOT-OVERRIDE"}],
                "models": [{"name": "gemini-helium", "max-context-length": 1048576}],
            }
        }
        merged = self.mod.reconcile_yaml_data(existing, declarative, plugin_specs, provider_overrides)
        # Runtime secrets preserved
        self.assertEqual(merged["server"]["server-id"], "uuid-1234")
        self.assertEqual(merged["server"]["github-token"], "ghp_secret")
        self.assertEqual(merged["access"]["api-keys"], ["client-key-1"])
        self.assertEqual(merged["management"]["secret-key"], "mgmt-hash")
        # Declarative fields enforced
        self.assertEqual(merged["server"]["host"], "127.0.0.1")
        self.assertEqual(merged["server"]["port"], 18317)
        self.assertTrue(merged["management"]["allow-remote"])
        self.assertTrue(merged["plugins"]["enabled"])
        # Stale "example" plugin removed, rich metadata preserved, versions updated
        self.assertEqual(sorted(merged["plugins"]["configs"].keys()), ["aistudio2api", "freetier"])
        self.assertEqual(merged["plugins"]["configs"]["aistudio2api"]["enabled"], True)
        self.assertEqual(merged["plugins"]["configs"]["aistudio2api"]["store"]["version"], "1.3.1")
        self.assertEqual(merged["plugins"]["configs"]["aistudio2api"]["store"]["release-tag"], "v1.3.1")
        self.assertEqual(merged["plugins"]["configs"]["aistudio2api"]["store"]["author"], "alice")
        # OAuth aliases/settings replaced authoritatively
        self.assertEqual(merged["oauth"]["model-alias"]["antigravity"], [{"name": "gemini-helium", "alias": "gemini-helium-pool"}])
        self.assertEqual(merged["oauth"]["settings"]["antigravity"], [{"name": "gemini-helium", "max-context-length": 1048576}])
        # Providers preserved & override applied without touching keys
        compat = {e["name"]: e for e in merged["api-keys"]["openai-compatibility"]}
        self.assertEqual(compat["example-provider"]["keys"], [{"api-key": "sk-keep-me"}])
        self.assertEqual(compat["gemini-app2api"]["keys"], [{"api-key": "sk-app2api"}])
        self.assertEqual(compat["gemini-app2api"]["base-url"], "http://127.0.0.1:18989/v1")
        self.assertFalse(compat["gemini-app2api"]["disabled"])
        self.assertEqual(compat["gemini-app2api"]["models"], [{"name": "gemini-helium", "max-context-length": 1048576}])

    def test_reconcile_files_is_idempotent(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            data_dir = root / "data"
            (data_dir / "cpa-core").mkdir(parents=True)
            decl_toml = root / "decl.toml"
            decl_yaml = root / "decl.yaml"
            decl_toml.write_text('port = 18317\nhost = "127.0.0.1"\n', encoding="utf-8")
            decl_yaml.write_text('config-version: 8\nserver:\n  host: 127.0.0.1\n  port: 18317\nplugins:\n  enabled: true\n', encoding="utf-8")

            r1 = self.mod.reconcile_files(
                data_dir=data_dir,
                declarative_toml_path=decl_toml,
                declarative_yaml_path=decl_yaml,
                plugin_specs=[{"id": "aistudio2api", "enabled": True, "version": "1.3.1", "releaseTag": "v1.3.1"}],
                provider_overrides={},
                cli_proxy_api=None,
            )
            self.assertEqual(r1, {"toml_changed": True, "yaml_changed": True})

            r2 = self.mod.reconcile_files(
                data_dir=data_dir,
                declarative_toml_path=decl_toml,
                declarative_yaml_path=decl_yaml,
                plugin_specs=[{"id": "aistudio2api", "enabled": True, "version": "1.3.1", "releaseTag": "v1.3.1"}],
                provider_overrides={},
                cli_proxy_api=None,
            )
            self.assertEqual(r2, {"toml_changed": False, "yaml_changed": False})

    def test_reconcile_files_aborts_on_invalid_check_config(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            data_dir = root / "data"
            (data_dir / "cpa-core").mkdir(parents=True)
            live_yaml = data_dir / "cpa-core" / "config.yaml"
            live_yaml.write_text("config-version: 8\nserver:\n  port: 18317\n", encoding="utf-8")
            decl_toml = root / "decl.toml"
            decl_yaml = root / "decl.yaml"
            decl_toml.write_text("port = 18317\n", encoding="utf-8")
            decl_yaml.write_text("config-version: 8\nserver:\n  port: 99999\n", encoding="utf-8")
            fake_bin = root / "fake-cpa"
            fake_bin.write_text('#!/bin/sh\necho \'{"valid": false, "errors": ["bad port"]}\'\nexit 1\n', encoding="utf-8")
            fake_bin.chmod(0o755)

            with self.assertRaises(RuntimeError):
                self.mod.reconcile_files(
                    data_dir=data_dir,
                    declarative_toml_path=decl_toml,
                    declarative_yaml_path=decl_yaml,
                    plugin_specs=[],
                    provider_overrides={},
                    cli_proxy_api=fake_bin,
                )
            self.assertIn("port: 18317", live_yaml.read_text(encoding="utf-8"))




AUTO_POOL_PATH = ROOT / "scripts" / "easycliproxyapi-auto-pool.py"


def load_auto_pool():
    spec = importlib.util.spec_from_file_location("ecpa_auto_pool", AUTO_POOL_PATH)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


@unittest.skipUnless(HAS_DEPS, "requires pyyaml and tomli_w")
class TestEasyCLIProxyAPIAutoPool(unittest.TestCase):
    def setUp(self):
        self.rec = load_reconciler()
        self.ap = load_auto_pool()

    def test_extract_and_pick_best_family_models(self):
        models = [
            "gemini-4-neon-xhigh",
            "gemini-4-carbon-high",
            "gemini-4-hydrogen",
            "gemini-5-hydrogen",
            "gemini-helium",
            "gemini-auto",
            "gemini-3.8-flash-high",
            "gemini-3.1-pro-preview",
            "gemini-4-live",
            "gemini-4-live-translate",
            "gemini-nano-banana-3",
            "gemini-decision-2",
            "gemini-5-xenon",
            "gemini-xenon",
            "gpt-6-luna",
        ]
        picked = self.rec.pick_best_family_models(
            models,
            excluded_families=self.rec.DEFAULT_EXCLUDED_FAMILIES,
            strip_thinking_suffix=True,
        )
        self.assertEqual(
            picked,
            {
                "carbon": "gemini-4-carbon",
                "helium": "gemini-helium",
                "hydrogen": "gemini-5-hydrogen",
                "neon": "gemini-4-neon",
                "xenon": "gemini-5-xenon",
            },
        )

    def test_merge_auto_pool_future_family_and_idempotency(self):
        existing = {
            "config-version": 8,
            "server": {"host": "127.0.0.1", "port": 18317},
            "api-keys": {
                "openai-compatibility": [
                    {
                        "name": "gemini-app2api",
                        "base-url": "http://127.0.0.1:18989/v1",
                        "disabled": False,
                        "keys": [{"api-key": "sk-keep"}],
                        "models": [],
                    }
                ]
            },
        }
        declarative = {
            "config-version": 8,
            "server": {"host": "127.0.0.1", "port": 18317},
            "oauth": {
                "auth-dir": "../oauth",
                "model-alias": {
                    "aistudio2api": [
                        {"name": "gemini-helium", "alias": "gemini-helium-pool", "fork": True, "force-mapping": True},
                    ],
                    "antigravity": [],
                },
                "settings": {
                    "aistudio2api": [
                        {"name": "gemini-helium", "alias": "gemini-helium-pool", "max-context-length": 1048576},
                    ],
                    "antigravity": [],
                },
            },
        }
        provider_overrides = {
            "gemini-app2api": {
                "base-url": "http://127.0.0.1:18989/v1",
                "disabled": False,
                "models": [
                    {
                        "name": "gemini-helium",
                        "alias": "gemini-helium-pool",
                        "display-name": "Gemini Helium",
                        "force-mapping": True,
                        "max-context-length": 1048576,
                    },
                    {
                        "name": "gemini-helium",
                        "alias": "app",
                        "display-name": "Gemini Helium (app2api)",
                        "max-context-length": 1048576,
                    },
                    {"name": "gemini-helium", "max-context-length": 1048576},
                    {"name": "gemini-auto"},
                ],
            }
        }
        auto_pool_config = {
            "enable": True,
            "oauthChannels": ["aistudio2api", "antigravity"],
            "compatProvider": "gemini-app2api",
            "poolSuffix": "-pool",
            "compatAliasSuffix": "-app2api",
            "familyAppAliases": {"helium": "app"},
            "maxContextLength": 1048576,
            "minProviders": 2,
        }
        auto_pool_state = {
            "providers": {
                "aistudio2api": ["gemini-helium", "gemini-5-xenon", "gemini-4-argon"],
                "antigravity": ["gemini-5-xenon-xhigh"],
                "gemini-app2api": ["gemini-helium", "gemini-xenon", "gemini-auto"],
            }
        }
        # Note: make argon single-provider only to verify it is NOT pooled.
        auto_pool_state["providers"]["aistudio2api"] = ["gemini-helium", "gemini-5-xenon", "gemini-4-argon"]
        merged = self.rec.reconcile_yaml_data(
            existing,
            declarative,
            plugin_specs=[],
            provider_overrides=provider_overrides,
            auto_pool_config=auto_pool_config,
            auto_pool_state=auto_pool_state,
        )
        # Re-running is idempotent.
        merged2 = self.rec.reconcile_yaml_data(
            merged,
            declarative,
            plugin_specs=[],
            provider_overrides=provider_overrides,
            auto_pool_config=auto_pool_config,
            auto_pool_state=auto_pool_state,
        )
        self.assertEqual(merged, merged2)

        ai_aliases = {(e["name"], e["alias"]): e for e in merged["oauth"]["model-alias"]["aistudio2api"]}
        self.assertIn(("gemini-helium", "gemini-helium-pool"), ai_aliases)
        self.assertIn(("gemini-5-xenon", "gemini-xenon-pool"), ai_aliases)
        self.assertNotIn(("gemini-4-argon", "gemini-argon-pool"), ai_aliases)

        ag_aliases = {(e["name"], e["alias"]): e for e in merged["oauth"]["model-alias"]["antigravity"]}
        self.assertIn(("gemini-5-xenon", "gemini-xenon-pool"), ag_aliases)
        self.assertEqual(ag_aliases[("gemini-5-xenon", "gemini-xenon-pool")]["display-name"], "Gemini Xenon")

        compat = merged["api-keys"]["openai-compatibility"][0]
        self.assertEqual(compat["keys"], [{"api-key": "sk-keep"}])
        entries = [(m["name"], m.get("alias", "")) for m in compat["models"]]
        self.assertEqual(
            entries,
            [
                ("gemini-helium", "gemini-helium-pool"),
                ("gemini-helium", "app"),
                ("gemini-helium", ""),
                ("gemini-auto", ""),
                ("gemini-xenon", "gemini-xenon-pool"),
                ("gemini-xenon", "gemini-xenon-app2api"),
                ("gemini-xenon", ""),
            ],
        )
        by_key = {(m["name"], m.get("alias", "")): m for m in compat["models"]}
        self.assertEqual(by_key[("gemini-helium", "app")]["display-name"], "Gemini Helium (app2api)")
        self.assertEqual(by_key[("gemini-xenon", "gemini-xenon-app2api")]["display-name"], "Gemini Xenon (app2api)")
        self.assertTrue(by_key[("gemini-xenon", "gemini-xenon-pool")]["force-mapping"])
        self.assertEqual(by_key[("gemini-xenon", "gemini-xenon-pool")]["max-context-length"], 1048576)

    def test_snapshot_merge_preserves_prior_on_error(self):
        prev = {"providers": {"aistudio2api": ["gemini-helium"], "gemini-app2api": ["gemini-helium"]}}
        nxt, changed = self.ap.merge_provider_snapshots(
            prev,
            {"aistudio2api": None, "gemini-app2api": ["gemini-helium"]},
        )
        self.assertFalse(changed)
        self.assertEqual(nxt, prev)

        nxt2, changed2 = self.ap.merge_provider_snapshots(
            prev,
            {"aistudio2api": ["gemini-helium", "gemini-5-xenon"], "gemini-app2api": None},
        )
        self.assertTrue(changed2)
        self.assertEqual(nxt2["providers"]["aistudio2api"], ["gemini-helium", "gemini-5-xenon"])
        self.assertEqual(nxt2["providers"]["gemini-app2api"], ["gemini-helium"])

    def test_extract_model_ids_filters_non_generate_content(self):
        oauth_payload = {
            "models": [
                {"id": "gemini-4-neon", "supportedGenerationMethods": ["generateContent"]},
                {"id": "gemini-4-live", "supportedGenerationMethods": ["bidiGenerateContent"]},
                {"id": "models/gemini-4-carbon-high"},
            ]
        }
        self.assertEqual(
            self.ap.extract_oauth_model_ids(oauth_payload),
            ["gemini-4-carbon-high", "gemini-4-neon"],
        )
        compat_payload = {"data": [{"id": "gemini-neon"}, {"id": "gemini-auto"}]}
        self.assertEqual(self.ap.extract_compat_model_ids(compat_payload), ["gemini-neon", "gemini-auto"])

    def test_reconcile_files_yaml_only_leaves_toml_untouched(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            data_dir = root / "data"
            (data_dir / "cpa-core").mkdir(parents=True)
            toml_file = data_dir / "config.toml"
            toml_file.write_text("port = 9999\n", encoding="utf-8")
            decl_toml = root / "decl.toml"
            decl_yaml = root / "decl.yaml"
            decl_toml.write_text("port = 18317\n", encoding="utf-8")
            decl_yaml.write_text("config-version: 8\nserver:\n  port: 18317\n", encoding="utf-8")

            res = self.rec.reconcile_files(
                data_dir=data_dir,
                declarative_toml_path=decl_toml,
                declarative_yaml_path=decl_yaml,
                plugin_specs=[],
                provider_overrides={},
                yaml_only=True,
            )
            self.assertEqual(res, {"toml_changed": False, "yaml_changed": True})
            self.assertEqual(toml_file.read_text(encoding="utf-8"), "port = 9999\n")




class TestEasyCLIProxyAPIGeminiApiConsolidation(unittest.TestCase):
    def setUp(self):
        self.rec = load_reconciler()
        self.ap = load_auto_pool()

    def test_consolidates_gemini_and_interactions_keys_deduped(self):
        existing = {
            "oauth": {
                "model-alias": {
                    "aistudio2api": [
                        {"name": "gemini-helium", "alias": "gemini-helium-pool"},
                        {"name": "gemini-4-neon", "alias": "gemini-neon-pool"},
                    ]
                }
            },
            "api-keys": {
                "interactions": [
                    {"name": "interactions-1", "keys": [{"api-key": "k1"}]},
                    {"name": "interactions-2", "keys": [{"api-key": "k2"}]},
                    {"name": "interactions-3", "keys": [{"api-key": "k3"}]},
                ],
                "gemini": [
                    {"name": "gemini-1", "keys": [{"api-key": "k3"}]},
                    {"name": "gemini-2", "keys": [{"api-key": "k4"}]},
                ],
            },
        }
        gemini_cfg = {
            "enable": True,
            "migrateInteractions": True,
            "groupName": "aistudio-api",
            "baseUrl": "https://generativelanguage.googleapis.com",
            "priority": -1,
            "includeInPoolsAsFallback": True,
            "aliasSuffix": "-api",
            "maxContextLength": 1048576,
            "thinkingLevels": ["low", "medium", "high"],
            "models": ["gemini-4-helium", "gemini-4-neon", "gemini-4-argon"],
            "extraModels": ["gemini-3.8-flash"],
        }
        state = {
            "providers": {
                "aistudio-api": [
                    "gemini-4-helium",
                    "gemini-helium",
                    "gemini-4-neon",
                    "gemini-4-argon",
                    "gemini-3.8-flash",
                ]
            }
        }
        out = self.rec.reconcile_yaml_data(
            existing,
            {"config-version": 8},
            [],
            {},
            auto_pool_config={"enable": True, "poolSuffix": "-pool"},
            auto_pool_state=state,
            gemini_api_config=gemini_cfg,
        )
        ak = out["api-keys"]
        self.assertNotIn("interactions", ak)
        self.assertEqual(len(ak["gemini"]), 1)
        grp = ak["gemini"][0]
        self.assertEqual(grp["name"], "aistudio-api")
        self.assertEqual(grp["priority"], -1)
        self.assertFalse(grp["disable-cooling"])
        self.assertEqual([k["api-key"] for k in grp["keys"]], ["k3", "k4", "k1", "k2"])

        pairs = [(m["name"], m.get("alias", "")) for m in grp["models"]]
        # helium & neon have existing pools -> fallback pool entry + dedicated -api + raw
        self.assertIn(("gemini-4-helium", "gemini-helium-pool"), pairs)
        self.assertIn(("gemini-4-helium", "gemini-helium-api"), pairs)
        self.assertIn(("gemini-4-helium", ""), pairs)
        self.assertIn(("gemini-4-neon", "gemini-neon-pool"), pairs)
        # argon has no existing pool -> only -api + raw
        self.assertNotIn(("gemini-4-argon", "gemini-argon-pool"), pairs)
        self.assertIn(("gemini-4-argon", "gemini-argon-api"), pairs)
        # prefers versioned gemini-4-helium over unversioned gemini-helium
        self.assertFalse(any(m["name"] == "gemini-helium" for m in grp["models"]))
        # extra model included with explicit thinking levels and 1M ctx
        extra = [m for m in grp["models"] if m["name"] == "gemini-3.8-flash"]
        self.assertEqual(len(extra), 1)
        self.assertEqual(extra[0]["max-context-length"], 1048576)
        self.assertEqual(extra[0]["thinking"], {"levels": ["low", "medium", "high"]})

    def test_discover_providers_queries_gemini_api_v1beta_models(self):
        with tempfile.TemporaryDirectory() as td:
            data_dir = Path(td)
            (data_dir / "cpa-core").mkdir(parents=True)
            (data_dir / "cpa-core" / "config.yaml").write_text(
                "api-keys:\n"
                "  interactions:\n"
                "    - name: i1\n"
                "      keys:\n"
                "        - api-key: secret-key-1\n",
                encoding="utf-8",
            )
            calls = []

            def fake_fetch(url, headers, timeout):
                calls.append((url, dict(headers)))
                return {
                    "models": [
                        {"name": "models/gemini-4-helium", "supportedGenerationMethods": ["generateContent"]},
                        {"name": "models/gemini-embedding-001", "supportedGenerationMethods": ["embedContent"]},
                    ]
                }

            fetched, errors = self.ap.discover_providers(
                data_dir=data_dir,
                backend_core_port=18317,
                oauth_channels=[],
                compat_provider="gemini-app2api",
                gemini_api_config={"enable": True, "groupName": "aistudio-api"},
                fetcher=fake_fetch,
            )
            self.assertEqual(fetched["aistudio-api"], ["gemini-4-helium"])
            self.assertNotIn("aistudio-api", errors)
            self.assertTrue(any("/v1beta/models?pageSize=200" in u and h.get("x-goog-api-key") == "secret-key-1" for u, h in calls))


    def test_merge_auto_pool_includes_acp_prefixed_models_with_thinking_levels(self):
        existing = {
            "api-keys": {
                "openai-compatibility": [
                    {
                        "name": "ecpa-antigravity-acp",
                        "base-url": "http://127.0.0.1:46397/v1",
                        "disabled": False,
                        "keys": [{"api-key": "acp-secret", "proxy-url": "direct"}],
                        "models": [
                            {"name": "acp/gemini-helium-low"},
                            {"name": "acp/gemini-helium-medium"},
                            {"name": "acp/gemini-helium-high"},
                            {"name": "acp/gemini-helium-xhigh"},
                            {"name": "acp/gemini-4-hydrogen-low"},
                            {"name": "acp/gemini-4-hydrogen-high"},
                        ],
                    },
                ]
            },
            "oauth": {"model-alias": {}, "settings": {}},
        }
        auto_pool_config = {
            "enable": True,
            "oauthChannels": ["aistudio2api"],
            "compatProvider": "gemini-app2api",
            "extraCompatProviders": [
                {
                    "name": "ecpa-antigravity-acp",
                    "modelPrefix": "acp/",
                    "stripThinkingSuffix": False,
                    "thinkingLevels": ["low", "medium", "high"],
                    "dedicatedAliasSuffix": None,
                }
            ],
            "poolSuffix": "-pool",
            "compatAliasSuffix": "-app2api",
            "familyAppAliases": {"helium": "app"},
            "maxContextLength": 1048576,
            "minProviders": 2,
        }
        state = {
            "providers": {
                "aistudio2api": ["gemini-helium", "gemini-4-hydrogen", "gemini-5-xenon"],
                "ecpa-antigravity-acp": [
                    "acp/gemini-helium-low",
                    "acp/gemini-helium-medium",
                    "acp/gemini-helium-high",
                    "acp/gemini-helium-xhigh",
                    "acp/gemini-4-hydrogen-low",
                    "acp/gemini-4-hydrogen-high",
                    "acp/gemini-5-xenon-low",
                    "acp/gemini-5-xenon-high",
                    "acp/gemini-5-xenon-xhigh",
                ],
            }
        }
        out = self.rec.reconcile_yaml_data(
            existing,
            {"config-version": 8},
            [],
            {},
            auto_pool_config=auto_pool_config,
            auto_pool_state=state,
        )
        out2 = self.rec.reconcile_yaml_data(
            out,
            {"config-version": 8},
            [],
            {},
            auto_pool_config=auto_pool_config,
            auto_pool_state=state,
        )
        self.assertEqual(out, out2)

        acp = out["api-keys"]["openai-compatibility"][0]
        self.assertEqual(acp["keys"], [{"api-key": "acp-secret", "proxy-url": "direct"}])
        by_key = {(m["name"], m.get("alias", "")): m for m in acp["models"]}
        # Prefers -high over -xhigh/-medium/-low and skips dedicated selector aliases.
        for name, alias, display in [
            ("acp/gemini-helium-high", "gemini-helium-pool", "Gemini Helium"),
            ("acp/gemini-4-hydrogen-high", "gemini-hydrogen-pool", "Gemini Hydrogen"),
            ("acp/gemini-5-xenon-high", "gemini-xenon-pool", "Gemini Xenon"),
        ]:
            self.assertIn((name, alias), by_key)
            entry = by_key[(name, alias)]
            self.assertEqual(entry["display-name"], display)
            self.assertTrue(entry["force-mapping"])
            self.assertEqual(entry["max-context-length"], 1048576)
            self.assertEqual(entry["thinking"], {"levels": ["low", "medium", "high"]})
        # No alias on -low or -xhigh, and raw entries remain intact.
        self.assertFalse(any(alias and name.endswith(("-low", "-xhigh")) for name, alias in by_key))
        self.assertIn(("acp/gemini-helium-low", ""), by_key)
        self.assertIn(("acp/gemini-helium-xhigh", ""), by_key)
        # No extra dedicated alias created when dedicatedAliasSuffix is None.
        self.assertFalse(any(alias and not alias.endswith("-pool") for _, alias in by_key))

    def test_discover_providers_queries_extra_compat_and_skips_disabled(self):
        with tempfile.TemporaryDirectory() as td:
            data_dir = Path(td)
            (data_dir / "cpa-core").mkdir(parents=True)
            (data_dir / "cpa-core" / "config.yaml").write_text(
                "api-keys:\n"
                "  openai-compatibility:\n"
                "    - name: gemini-app2api\n"
                "      base-url: http://127.0.0.1:18989/v1\n"
                "      keys: [{api-key: k-app}]\n"
                "    - name: ecpa-antigravity-acp\n"
                "      base-url: http://127.0.0.1:46397/v1\n"
                "      disabled: false\n"
                "      keys: [{api-key: k-acp}]\n"
                "    - name: disabled-extra\n"
                "      base-url: http://127.0.0.1:49999/v1\n"
                "      disabled: true\n"
                "      keys: [{api-key: k-off}]\n",
                encoding="utf-8",
            )
            calls = []

            def fake_fetch(url, headers, timeout):
                calls.append((url, headers.get("Authorization")))
                if "46397" in url:
                    return {"data": [{"id": "acp/gemini-helium-high"}, {"id": "acp/gemini-helium-low"}]}
                return {"data": [{"id": "gemini-helium"}]}

            fetched, errors = self.ap.discover_providers(
                data_dir=data_dir,
                backend_core_port=18317,
                oauth_channels=[],
                compat_provider="gemini-app2api",
                extra_compat_providers=["ecpa-antigravity-acp", "disabled-extra"],
                fetcher=fake_fetch,
            )
            self.assertEqual(fetched["gemini-app2api"], ["gemini-helium"])
            self.assertEqual(
                fetched["ecpa-antigravity-acp"],
                ["acp/gemini-helium-high", "acp/gemini-helium-low"],
            )
            self.assertNotIn("disabled-extra", fetched)
            self.assertNotIn("gemini-app2api", errors)
            self.assertNotIn("ecpa-antigravity-acp", errors)
            self.assertNotIn("disabled-extra", errors)
            self.assertEqual(len(calls), 2)

    def test_reconcile_strips_stale_pool_aliases_from_unpooled_acp_provider(self):
        existing = {
            "api-keys": {
                "openai-compatibility": [
                    {
                        "name": "ecpa-antigravity-acp",
                        "base-url": "http://127.0.0.1:46397/v1",
                        "disabled": False,
                        "keys": [{"api-key": "acp-secret", "proxy-url": "direct"}],
                        "models": [
                            {
                                "name": "acp/gemini-helium-high",
                                "alias": "gemini-helium-pool",
                                "display-name": "Gemini Helium",
                                "force-mapping": True,
                                "max-context-length": 1048576,
                            },
                            {"name": "acp/gemini-helium-high"},
                            {
                                "name": "acp/gemini-4-hydrogen-high",
                                "alias": "gemini-hydrogen-pool",
                                "display-name": "Gemini Hydrogen",
                                "force-mapping": True,
                                "max-context-length": 1048576,
                            },
                            {"name": "acp/gemini-4-hydrogen-high"},
                            {
                                "name": "acp/gemini-helium-low",
                                "alias": "my-custom-acp",
                                "force-mapping": True,
                            },
                        ],
                    }
                ]
            },
            "oauth": {"model-alias": {}, "settings": {}},
        }
        auto_pool_config = {
            "enable": True,
            "oauthChannels": ["aistudio2api"],
            "compatProvider": "gemini-app2api",
            "extraCompatProviders": [],
            "poolSuffix": "-pool",
            "compatAliasSuffix": "-app2api",
            "familyAppAliases": {"helium": "app"},
            "maxContextLength": 1048576,
            "minProviders": 2,
        }
        out = self.rec.reconcile_yaml_data(
            existing,
            {"config-version": 8},
            [],
            {},
            auto_pool_config=auto_pool_config,
            auto_pool_state={"providers": {"aistudio2api": ["gemini-helium"]}},
        )
        acp_models = out["api-keys"]["openai-compatibility"][0]["models"]
        self.assertEqual(
            acp_models,
            [
                {"name": "acp/gemini-helium-high"},
                {"name": "acp/gemini-4-hydrogen-high"},
                {"name": "acp/gemini-helium-low", "alias": "my-custom-acp", "force-mapping": True},
            ],
        )


if __name__ == "__main__":
    unittest.main()
