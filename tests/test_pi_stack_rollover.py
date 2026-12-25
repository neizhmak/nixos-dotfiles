import importlib.util
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "pi-stack-rollover.py"


def load_mod():
    spec = importlib.util.spec_from_file_location("pi_stack_rollover", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


class PiStackRolloverTests(unittest.TestCase):
    def _start_server(self, payload_ref):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path != "/api/sessions":
                    self.send_response(404)
                    self.end_headers()
                    return
                code, body = payload_ref["resp"]
                raw = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, format, *args):
                pass

        srv = HTTPServer(("127.0.0.1", 0), Handler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        return srv

    def test_defers_when_sessions_running_and_restarts_when_idle(self):
        mod = load_mod()
        state = {"resp": (200, {"runningSessionIds": ["sess-1"]})}
        srv = self._start_server(state)
        try:
            port = srv.server_address[1]
            with tempfile.TemporaryDirectory() as td:
                desired = Path(td) / "desired"
                running = Path(td) / "running"
                desired.write_text("/nix/store/new-pi-stack\n", encoding="utf-8")
                running.write_text("/nix/store/old-pi-stack\n", encoding="utf-8")

                with mock.patch.object(mod, "get_active_state", return_value="active"), \
                     mock.patch.object(mod.subprocess, "check_call") as cc:
                    # Busy -> deferred
                    self.assertEqual(mod.perform_rollover(
                        unit="pi-stack.service",
                        desired_id_file=desired,
                        running_id_file=running,
                        host="127.0.0.1",
                        port=port,
                        wait_seconds=2.0,
                    ), 0)
                    cc.assert_not_called()

                    # Idle -> restarts
                    state["resp"] = (200, {"runningSessionIds": []})
                    self.assertEqual(mod.perform_rollover(
                        unit="pi-stack.service",
                        desired_id_file=desired,
                        running_id_file=running,
                        host="127.0.0.1",
                        port=port,
                        wait_seconds=2.0,
                    ), 0)
                    cc.assert_called_once_with(["systemctl", "restart", "pi-stack.service"], timeout=60)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_fail_closed_when_endpoint_unhealthy_while_active(self):
        mod = load_mod()
        state = {"resp": (500, {"error": "busy"})}
        srv = self._start_server(state)
        try:
            port = srv.server_address[1]
            with tempfile.TemporaryDirectory() as td:
                desired = Path(td) / "desired"
                running = Path(td) / "running"
                desired.write_text("/nix/store/new-pi-stack\n", encoding="utf-8")
                running.write_text("/nix/store/old-pi-stack\n", encoding="utf-8")

                with mock.patch.object(mod, "get_active_state", return_value="active"), \
                     mock.patch.object(mod.subprocess, "check_call") as cc:
                    self.assertEqual(mod.perform_rollover(
                        unit="pi-stack.service",
                        desired_id_file=desired,
                        running_id_file=running,
                        host="127.0.0.1",
                        port=port,
                        wait_seconds=2.0,
                    ), 0)
                    cc.assert_not_called()
        finally:
            srv.shutdown()
            srv.server_close()

    def test_skips_when_already_up_to_date(self):
        mod = load_mod()
        with tempfile.TemporaryDirectory() as td:
            desired = Path(td) / "desired"
            running = Path(td) / "running"
            desired.write_text("/nix/store/same\n", encoding="utf-8")
            running.write_text("/nix/store/same\n", encoding="utf-8")
            with mock.patch.object(mod, "get_active_state", return_value="active"), \
                 mock.patch.object(mod.subprocess, "check_call") as cc:
                self.assertEqual(mod.perform_rollover(
                    unit="pi-stack.service",
                    desired_id_file=desired,
                    running_id_file=running,
                    host="127.0.0.1",
                    port=1,
                    wait_seconds=1.0,
                ), 0)
                cc.assert_not_called()


if __name__ == "__main__":
    unittest.main()
