from __future__ import annotations

import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
WRAPPED_NIX = ROOT / "pkgs" / "pi-stack" / "wrapped.nix"
MODULE_NIX = ROOT / "pkgs" / "pi-stack" / "module.nix"
PROVIDER_NIX = ROOT / "pkgs" / "pi-cliproxyapi-provider" / "default.nix"


class PiCliproxyapiAutoCompactTests(unittest.TestCase):
    def test_default_settings_disable_compaction(self) -> None:
        for nix_file in (WRAPPED_NIX, MODULE_NIX):
            text = nix_file.read_text(encoding="utf-8")
            self.assertRegex(
                text,
                r"compaction\s*=\s*\{\s*enabled\s*=\s*false\s*;\s*\}\s*;",
                f"{nix_file.relative_to(ROOT)} must default compaction.enabled = false",
            )

    def test_provider_patches_auto_compact_for_optchat_memory(self) -> None:
        text = PROVIDER_NIX.read_text(encoding="utf-8")
        self.assertIn("extensions/auto-compact.ts", text)
        self.assertIn("hasActiveOptChatMemory", text)
        self.assertIn("optchat-branch-memory", text)
        self.assertIn("!settings || !settings.enabled || hasActiveOptChatMemory(pi)", text)
        self.assertIn("this.pending = undefined;", text)


if __name__ == "__main__":
    unittest.main()
