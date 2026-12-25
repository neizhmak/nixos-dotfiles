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


if __name__ == "__main__":
    unittest.main()
