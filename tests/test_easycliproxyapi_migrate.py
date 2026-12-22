import importlib.util
import sqlite3
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("ecpa_migrate", ROOT / "scripts" / "easycliproxyapi-migrate.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class EasyCLIProxyApiMigrateTests(unittest.TestCase):
    def test_adapt_configs_and_migrate_sqlite_wal(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            win = base / "win"
            dst = base / "linux"
            (win / "cpa-core").mkdir(parents=True)
            (win / "oauth").mkdir(parents=True)
            (win / "usage-records").mkdir(parents=True)
            (win / "agent-usage").mkdir(parents=True)

            (win / "config.toml").write_text(
                'port = 8317\n'
                'run-on-startup = true\n'
                'auth-dir = \'..\\oauth\'\n'
                'routing-strategy = "round-robin"\n',
                encoding="utf-8",
            )
            (win / "cpa-core" / "config.yaml").write_text(
                'server:\n'
                '  host: 127.0.0.1\n'
                '  port: 8317\n'
                'plugins:\n'
                '  configs:\n'
                '    gemini-app2api:\n'
                '      data_dir: "C:\\Users\\User\\Downloads\\ECPA\\cpa-core\\data\\gemini-app2api"\n'
                'oauth:\n'
                '  auth-dir: ..\\oauth\n',
                encoding="utf-8",
            )
            (win / "oauth" / "antigravity-test@gmail.com.json").write_text('{"token":"abc"}', encoding="utf-8")
            (win / "oauth" / "codex.json.lock").write_text("", encoding="utf-8")

            # Create WAL-mode SQLite DB
            db_path = win / "usage-records" / "usage.db"
            conn = sqlite3.connect(str(db_path))
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("CREATE TABLE records (id INTEGER PRIMARY KEY, model TEXT);")
            conn.execute("INSERT INTO records (model) VALUES ('gemini-hydrogen');")
            conn.commit()
            conn.close()

            m.migrate(win, dst, target_port=8317)
            self.assertTrue(m.disable_windows_autostart(win))
            self.assertIn("run-on-startup = false", (win / "config.toml").read_text(encoding="utf-8"))

            migrated_toml = (dst / "config.toml").read_text(encoding="utf-8")
            self.assertIn('auth-dir = "../oauth"', migrated_toml)
            self.assertIn("run-on-startup = false", migrated_toml)
            self.assertIn('routing-strategy = "round-robin"', migrated_toml)

            migrated_yaml = (dst / "cpa-core" / "config.yaml").read_text(encoding="utf-8")
            self.assertIn(f'data_dir: "{dst}/cpa-core/data/gemini-app2api"', migrated_yaml)
            self.assertIn("  auth-dir: ../oauth", migrated_yaml)

            self.assertTrue((dst / "oauth" / "antigravity-test@gmail.com.json").is_file())
            self.assertFalse((dst / "oauth" / "codex.json.lock").exists())

            dst_conn = sqlite3.connect(str(dst / "usage-records" / "usage.db"))
            rows = dst_conn.execute("SELECT model FROM records").fetchall()
            dst_conn.close()
            self.assertEqual(rows, [("gemini-hydrogen",)])


if __name__ == "__main__":
    unittest.main()
