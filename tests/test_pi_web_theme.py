from __future__ import annotations

import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
THEME_CSS = ROOT / "pkgs" / "pi-stack" / "pi-web-theme.css"
PI_STACK_NIX = ROOT / "pkgs" / "pi-stack" / "default.nix"

OTHER_BUILTIN_THEMES = (
    "mist",
    "rose",
    "sand",
    "lilac",
    "pine",
    "slate",
    "dusk",
    "ember",
    "contrast-light",
    "contrast-dark",
    "zenburn",
)


class PiWebThemeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.css = THEME_CSS.read_text(encoding="utf-8")
        self.nix = PI_STACK_NIX.read_text(encoding="utf-8")

    def test_css_braces_balanced_and_offline(self) -> None:
        cleaned = re.sub(r"/\*.*?\*/", "", self.css, flags=re.S)
        depth = 0
        for ch in cleaned:
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                self.assertGreaterEqual(depth, 0, "Unexpected closing brace in pi-web-theme.css")
        self.assertEqual(depth, 0, "Unbalanced braces in pi-web-theme.css")
        self.assertNotRegex(cleaned, r"url\(\s*['\"]?https?://", "Theme CSS must stay offline-safe")
        self.assertNotIn("@import", cleaned, "Theme CSS must not use external @import")

    def test_css_scoped_to_default_light_and_dark_themes(self) -> None:
        cleaned = re.sub(r"/\*.*?\*/", "", self.css, flags=re.S)
        for theme in OTHER_BUILTIN_THEMES:
            self.assertNotIn(f"[data-theme={theme}]", cleaned)
        self.assertNotIn("html.dark", cleaned, "Use html[data-theme=dark] to beat upstream specificity")
        self.assertIn("html[data-theme=light]", cleaned)
        self.assertIn("html[data-theme=dark]", cleaned)
        self.assertIn("/_next/static/media/pi-geist-wght.ttf", cleaned)
        self.assertIn("/_next/static/media/pi-geist-italic-wght.ttf", cleaned)
        self.assertIn("/_next/static/media/pi-jetbrains-mono-wght.woff2", cleaned)
        self.assertIn("/_next/static/media/pi-jetbrains-mono-italic-wght.woff2", cleaned)

    def test_default_nix_stages_theme_fonts_and_cache_bust_gracefully(self) -> None:
        self.assertIn("piWebTheme = ./pi-web-theme.css;", self.nix)
        self.assertIn("jetbrains-mono.webfont", self.nix)
        self.assertIn("geist-font", self.nix)
        self.assertIn("pi-geist-wght.ttf", self.nix)
        self.assertIn("pi-geist-italic-wght.ttf", self.nix)
        self.assertIn("pi-jetbrains-mono-wght.woff2", self.nix)
        self.assertIn("pi-jetbrains-mono-italic-wght.woff2", self.nix)
        self.assertIn("grep -qF '[data-theme=light]'", self.nix)
        self.assertIn("theme_applied=0", self.nix)
        self.assertIn("WARNING: [data-theme=light] stylesheet not found", self.nix)
        self.assertIn("WARNING: font not found", self.nix)
        self.assertIn("WARNING: no .next/server references found", self.nix)
        self.assertIn('cat "${piWebTheme}"', self.nix)
        self.assertIn("PY_BUST", self.nix)
        self.assertIn('app/api/models/refresh/route.js', self.nix)


if __name__ == "__main__":
    unittest.main()
