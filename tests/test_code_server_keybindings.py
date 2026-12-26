import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

root = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location(
    "code_server_keybindings", root / "scripts/code-server-keybindings.py"
)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class CodeServerKeybindingsTests(unittest.TestCase):
    def test_creates_missing_file(self):
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / "User/keybindings.json"
            managed = Path(d) / "managed.json"
            entries = [
                {"key": "f1", "command": "-workbench.action.showCommands"},
                {"key": "ctrl+shift+p", "command": "workbench.action.showCommands"},
            ]
            managed.write_text(json.dumps(entries))
            self.assertTrue(mod.reconcile(target, managed))
            self.assertEqual(json.loads(target.read_text()), entries)
            self.assertEqual(target.stat().st_mode & 0o777, 0o644)
            self.assertFalse(mod.reconcile(target, managed))

    def test_parses_jsonc_and_preserves_user_entries_last(self):
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / "keybindings.json"
            managed = Path(d) / "managed.json"
            target.write_text(
                "// Place your key bindings in this file\n"
                "[\n"
                '  /* custom comment */ {"key": "ctrl+k z", "command": "custom.cmd", "when": "a // b"},\n'
                '  {"key": "f1", "command": "-workbench.action.showCommands"},\n'
                "]\n"
            )
            entries = [
                {"key": "f1", "command": "-workbench.action.showCommands"},
                {"key": "ctrl+k shift+p", "command": "workbench.action.showCommands"},
            ]
            managed.write_text(json.dumps(entries))
            self.assertTrue(mod.reconcile(target, managed))
            doc = json.loads(target.read_text())
            self.assertEqual(
                doc,
                entries
                + [{"key": "ctrl+k z", "command": "custom.cmd", "when": "a // b"}],
            )
            self.assertFalse(mod.reconcile(target, managed))

    def test_refuses_symlink(self):
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / "keybindings.json"
            real = Path(d) / "real.json"
            managed = Path(d) / "managed.json"
            real.write_text("[]")
            managed.write_text("[]")
            target.symlink_to(real)
            with self.assertRaises(RuntimeError):
                mod.reconcile(target, managed)

    def test_preserves_invalid_jsonc(self):
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / "keybindings.json"
            managed = Path(d) / "managed.json"
            target.write_text("/* unterminated")
            managed.write_text(json.dumps([{"key": "ctrl+k r", "command": "editor.action.rename"}]))
            self.assertFalse(mod.reconcile(target, managed))
            self.assertEqual(target.read_text(), "/* unterminated")

    def test_preserves_non_array_json(self):
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / "keybindings.json"
            managed = Path(d) / "managed.json"
            target.write_text('{"not": "an array"}')
            managed.write_text(json.dumps([{"key": "ctrl+k r", "command": "editor.action.rename"}]))
            self.assertFalse(mod.reconcile(target, managed))
            self.assertEqual(target.read_text(), '{"not": "an array"}')


if __name__ == "__main__":
    unittest.main()
