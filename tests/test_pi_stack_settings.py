import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location(
    "pi_stack_settings", ROOT / "scripts" / "pi-stack-settings.py"
)
MOD = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MOD)


class PiStackSettingsTests(unittest.TestCase):
    def test_creates_missing_file_from_defaults_and_managed(self):
        with tempfile.TemporaryDirectory() as d:
            base = Path(d)
            target = base / ".pi/agent/settings.json"
            defaults = base / "defaults.json"
            managed = base / "managed.json"
            defaults.write_text(
                json.dumps(
                    {
                        "transport": "sse",
                        "compaction": {"enabled": True, "reserveTokens": 16384},
                    }
                )
            )
            managed.write_text(json.dumps({"compaction": {"enabled": False}}))

            self.assertTrue(MOD.reconcile(target, managed, defaults_path=defaults))
            self.assertEqual(
                json.loads(target.read_text()),
                {
                    "transport": "sse",
                    "compaction": {"enabled": False, "reserveTokens": 16384},
                },
            )
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)

    def test_deep_merges_managed_and_preserves_user_keys(self):
        with tempfile.TemporaryDirectory() as d:
            base = Path(d)
            target = base / "settings.json"
            managed = base / "managed.json"
            target.write_text(
                json.dumps(
                    {
                        "defaultModel": "gemini-helium-pool",
                        "compaction": {"enabled": True, "reserveTokens": 24000},
                    }
                )
            )
            managed.write_text(json.dumps({"compaction": {"enabled": False}}))

            self.assertTrue(MOD.reconcile(target, managed))
            self.assertEqual(
                json.loads(target.read_text()),
                {
                    "defaultModel": "gemini-helium-pool",
                    "compaction": {"enabled": False, "reserveTokens": 24000},
                },
            )
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)

    def test_is_idempotent_when_already_matching(self):
        with tempfile.TemporaryDirectory() as d:
            base = Path(d)
            target = base / "settings.json"
            managed = base / "managed.json"
            raw = '{"compaction": {"enabled": false}, "defaultModel": "x"}\n'
            target.write_text(raw)
            managed.write_text(json.dumps({"compaction": {"enabled": False}}))

            self.assertFalse(MOD.reconcile(target, managed))
            self.assertEqual(target.read_text(), raw)

    def test_replaces_non_bool_and_non_dict_values(self):
        with tempfile.TemporaryDirectory() as d:
            base = Path(d)
            target = base / "settings.json"
            managed = base / "managed.json"
            managed.write_text(json.dumps({"compaction": {"enabled": False}}))

            target.write_text(json.dumps({"compaction": {"enabled": 0}}))
            self.assertTrue(MOD.reconcile(target, managed))
            self.assertIs(json.loads(target.read_text())["compaction"]["enabled"], False)

            target.write_text(json.dumps({"compaction": True}))
            self.assertTrue(MOD.reconcile(target, managed))
            self.assertEqual(
                json.loads(target.read_text()), {"compaction": {"enabled": False}}
            )

    def test_refuses_symlink(self):
        with tempfile.TemporaryDirectory() as d:
            base = Path(d)
            real = base / "real.json"
            real.write_text("{}")
            target = base / "settings.json"
            target.symlink_to(real)
            managed = base / "managed.json"
            managed.write_text(json.dumps({"compaction": {"enabled": False}}))

            with self.assertRaises(RuntimeError):
                MOD.reconcile(target, managed)

    def test_preserves_unreadable_and_non_object_files(self):
        with tempfile.TemporaryDirectory() as d:
            base = Path(d)
            target = base / "settings.json"
            managed = base / "managed.json"
            managed.write_text(json.dumps({"compaction": {"enabled": False}}))

            target.write_text("{bad json")
            self.assertFalse(MOD.reconcile(target, managed))
            self.assertEqual(target.read_text(), "{bad json")

            target.write_text("[]")
            self.assertFalse(MOD.reconcile(target, managed))
            self.assertEqual(target.read_text(), "[]")


if __name__ == "__main__":
    unittest.main()
