"""Exercise the in-process Hermes contract without a gateway, provider or credentials."""

import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from plugins.hermes import host_run, register

SUB = 'sub_' + 'a' * 64
ROUTE = 'mcp-datum-afe5'
SECRET = "private-message"


class Host:
    def __init__(self):
        self.hooks = {}
        self.calls = []
        self.env = {}
        self.retry = False
        self.responses = []

    def register_hook(self, name, callback):
        self.hooks[name] = callback

    def get_config(self, key, default=None):
        return dict(server="datum", routes={ROUTE: SUB}).get(key, default)

    def on_unload(self, callback):
        self.close = callback

    def in_delegated_child(self):
        return False

    def call_mcp(self, server, name, body, timeout):
        self.calls.append((server, name, body))
        if self.retry:
            self.retry = False
            raise TimeoutError(SECRET)
        response = self.responses.pop(0) if self.responses else {"ok": True}
        if isinstance(response, BaseException):
            raise response
        return response


class Reporting(unittest.TestCase):
    def setUp(self):
        self.host = Host()
        self.webapp = SimpleNamespace(enabled=True, public_url="")
        context = SimpleNamespace(bound_session_env=lambda key: self.host.env.get(key))
        listener = SimpleNamespace(webapp_settings=lambda home: self.webapp)
        modules = {"gateway": SimpleNamespace(), "gateway.session_context": context,
                   "gateway.webapp_listener": listener,
                   "hermes_constants": SimpleNamespace(get_hermes_home=lambda: Path("/h"))}
        fixture = patch.dict(sys.modules, modules)
        fixture.start()
        self.addCleanup(fixture.stop)
        register(self.host)
        self.addCleanup(self.host.close)
        self.hooks = self.host.hooks
        self.reporter = self.hooks["pre_llm_call"].__self__

    def inbound(self, n, **overrides):
        chat = f"webhook:v2:{n}"
        delivery = f"mcp.workspace.{n}.{SUB}"
        source = SimpleNamespace(platform=SimpleNamespace(value="webhook"), chat_id=chat,
                                 user_name=ROUTE, user_id="webhook:" + ROUTE)
        ref = dict(delivery=delivery, subscription=SUB, steps=["execution"])
        raw = dict(eventId=delivery, data=dict(reporting=ref, summary=SECRET))
        fields = dict(raw_message=raw, source=source, message_id="mcp-event:" + delivery)
        self.hooks["pre_gateway_dispatch"](event=SimpleNamespace(**{**fields, **overrides}))

    def switch(self, n):
        self.host.env = dict(HERMES_SESSION_PLATFORM="webhook", HERMES_SESSION_CHAT_ID=f"webhook:v2:{n}",
                             HERMES_SESSION_USER_ID="webhook:" + ROUTE, HERMES_SESSION_KEY=f"k{n}")

    def begin(self, n):
        self.switch(n)
        self.hooks["pre_llm_call"](session_id=f"s{n}", turn_id=f"t{n}", is_first_turn=True,
                                   user_message=SECRET, conversation_history=[SECRET])

    def finish(self, n, **kwargs):
        self.hooks["on_session_end"](session_id=f"s{n}", turn_id=f"t{n}", **kwargs)

    def reports(self):
        self.reporter.queue.join()
        for server, tool, body in self.host.calls:
            self.assertEqual((server, tool), ("datum", "start_workflow_run"))
            self.assertEqual(body["reporting_host"], "Hermes")
            self.assertNotIn(SECRET, json.dumps(body))
        return [call[2] for call in self.host.calls]

    def test_interleaved_turns_and_retry(self):
        self.host.retry = True
        self.inbound(1)
        self.inbound(2)
        self.begin(2)
        self.begin(1)
        self.finish(2, completed=True)  # Wrong session context.
        request = dict(session_key="k1", session_id="s1", request_id="r", kind="approval", prompt=SECRET)
        self.hooks["on_human_input_request"](**request)
        self.hooks["on_human_input_resolved"](**{**request, "request_id": "wrong"}, outcome="once")
        self.hooks["on_human_input_resolved"](**request, outcome="once")
        self.finish(1, completed=True)
        self.finish(1, failed=True)
        self.switch(2)
        self.finish(2, interrupted=True, completed=True)
        reports = self.reports()
        self.assertEqual(reports[0], reports[1])
        self.assertEqual(len(reports), 7)
        self.assertEqual(reports[-1]["execution_key"], reports[0]["execution_key"])
        self.assertEqual(reports[-1]["update"]["state"], "failed")
        turn = reports[2:-1]
        self.assertEqual(len(set(row["execution_key"] for row in turn)), 1)
        updates = [r["update"] for r in turn]
        self.assertEqual([u["sequence"] for u in updates], [1, 2, 3, 4])
        self.assertEqual([u["state"] for u in updates], ["running", "waiting", "running", "completed"])
        self.assertEqual(updates[1]["steps"][0]["reason"], "approval_required")

    def test_error_envelope_retries_and_unfinished_turn_fails(self):
        # Hermes returns transport failures as an envelope instead of raising.
        failure = {"ok": False, "error": "MCP call failed: ReadTimeout: " + SECRET}
        self.host.responses = [failure, failure]
        with self.assertNoLogs("plugins.hermes", "WARNING"):
            self.inbound(1)
            self.begin(1)
            # An exhausted iteration budget can end a turn with all three flags false.
            self.finish(1, completed=False)
            reports = self.reports()
        self.assertEqual(len(reports), 4)
        self.assertEqual(reports[0], reports[1])
        self.assertEqual(reports[0], reports[2])
        final = reports[-1]["update"]
        self.assertEqual((final["sequence"], final["state"]), (2, "failed"))
        self.assertEqual(final["steps"][0]["reason"], "unknown")

    def test_permanent_refusals_are_bounded(self):
        self.host.responses = [PermissionError(SECRET), {"ok": False, "error": "Forbidden " + SECRET}]
        with self.assertLogs("plugins.hermes", "WARNING") as logs:
            self.inbound(1)
            self.begin(1)
            self.finish(1, completed=True)
            reports = self.reports()
        self.assertEqual(len(reports), 2)
        self.assertEqual(len(logs.output), 2)
        self.assertEqual(reports[-1]["update"]["state"], "completed")
        self.assertNotIn(SECRET, "\n".join(logs.output))

    def test_public_webapp_address_locates_the_chat(self):
        self.webapp.public_url = "https://hermes.example.com/app"
        self.inbound(1)
        self.begin(1)
        self.finish(1, completed=True)
        for report in self.reports():
            self.assertEqual(report["host_run"], {"address": self.webapp.public_url, "session": "s1"})
        self.webapp.public_url = "https://hermes.example.com:443"
        self.assertEqual(host_run("s1")["address"], "https://hermes.example.com")

    def test_unusable_webapp_address_never_costs_the_report(self):
        for url in ("", "http://127.0.0.1:9120", "https://Hermes.example.com", "https://h.example.com/a/../b",
                    "https://h.example.com/%2e%2e", "https://1.2.3", "https://h.example.com/" + "a" * 300):
            self.webapp.public_url = url
            self.assertIsNone(host_run("s1"), url)
        self.webapp.public_url = "https://hermes.example.com"
        self.assertIsNone(host_run("two words"))
        self.webapp.enabled = False
        self.assertIsNone(host_run("s1"))
        # A Hermes without the Webapp has no such module.
        with patch.dict(sys.modules, {"gateway.webapp_listener": None}):
            self.inbound(1)
            self.begin(1)
            self.finish(1, completed=True)
            reports = self.reports()
        self.assertEqual([r["update"]["state"] for r in reports], ["running", "completed"])
        self.assertFalse(any("host_run" in r for r in reports))

    def test_invalid_webapp_settings_keep_the_whole_turn(self):
        for n, address in enumerate((None, 42, "https://hermes.example:65536",
                                     "https://hermes.example:8443:443", "https://xn--a.example",
                                     "https://xn--lsa.example")):
            with self.subTest(address=address):
                self.webapp.public_url = address
                self.inbound(n)
                self.begin(n)
                self.finish(n, completed=True)
                reports = self.reports()[2 * n:]
                self.assertEqual([r["update"]["state"] for r in reports], ["running", "completed"])
                self.assertFalse(any("host_run" in r for r in reports))

    def test_webapp_port_and_session_boundaries(self):
        self.webapp.public_url = "https://hermes.example:443/ui"
        self.assertEqual(host_run("s1")["address"], "https://hermes.example/ui")
        self.webapp.public_url = "https://hermes.example:65535/ui"
        self.assertEqual(host_run("s1")["address"], self.webapp.public_url)
        for session in (None, 123, "x" * 201, "s/#?"):
            with self.subTest(session=session):
                self.assertIsNone(host_run(session))

    def test_unrelated_or_unverified(self):
        self.inbound(1, message_id="per-attempt")
        self.inbound(2, raw_message={"data": {"reporting": {}}})
        self.inbound(3)
        self.switch(3)
        self.hooks["pre_llm_call"](session_id="s3", turn_id="t3", is_first_turn=True, parent_session_id="parent")
        for n in (1, 2, 4):
            self.begin(n)
            self.finish(n, completed=True)
        self.assertEqual(self.reports(), [])


if __name__ == "__main__":
    unittest.main()
