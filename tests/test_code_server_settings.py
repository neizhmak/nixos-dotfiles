import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

root = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location(
    "code_server_settings", root / "scripts/code-server-settings.py"
)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class CodeServerSettingsTests(unittest.TestCase):
    def test_creates_missing_file(self):
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / "User/settings.json"
            managed = Path(d) / "managed.json"
            managed.write_text(json.dumps({"window.autoDetectColorScheme": True}))
            self.assertTrue(mod.reconcile(target, managed))
            self.assertEqual(
                json.loads(target.read_text()),
                {"window.autoDetectColorScheme": True},
            )
            self.assertEqual(target.stat().st_mode & 0o777, 0o644)

    def test_merges_and_preserves_user_keys(self):
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / "settings.json"
            managed = Path(d) / "managed.json"
            target.write_text(
                json.dumps(
                    {
                        "editor.fontSize": 15,
                        "workbench.colorCustomizations": {
                            "[Other]": {"editor.background": "#111111"},
                            "[Dark 2026]": {"statusBar.background": "#222222"},
                        },
                    }
                )
            )
            managed.write_text(
                json.dumps(
                    {
                        "workbench.statusBar.visible": False,
                        "workbench.colorCustomizations": {
                            "[Dark 2026]": {"editor.background": "#0f0f11"}
                        },
                    }
                )
            )
            self.assertTrue(mod.reconcile(target, managed))
            doc = json.loads(target.read_text())
            self.assertEqual(doc["editor.fontSize"], 15)
            self.assertFalse(doc["workbench.statusBar.visible"])
            self.assertEqual(
                doc["workbench.colorCustomizations"]["[Other]"],
                {"editor.background": "#111111"},
            )
            self.assertEqual(
                doc["workbench.colorCustomizations"]["[Dark 2026]"],
                {
                    "statusBar.background": "#222222",
                    "editor.background": "#0f0f11",
                },
            )
            self.assertFalse(mod.reconcile(target, managed))

    def test_refuses_symlink(self):
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / "settings.json"
            real = Path(d) / "real.json"
            managed = Path(d) / "managed.json"
            real.write_text("{}")
            managed.write_text("{}")
            target.symlink_to(real)
            with self.assertRaises(RuntimeError):
                mod.reconcile(target, managed)

    def test_preserves_invalid_json(self):
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / "settings.json"
            managed = Path(d) / "managed.json"
            target.write_text("{bad json")
            managed.write_text(json.dumps({"editor.minimap.enabled": False}))
            self.assertFalse(mod.reconcile(target, managed))
            self.assertEqual(target.read_text(), "{bad json")


if __name__ == "__main__":
    unittest.main()
