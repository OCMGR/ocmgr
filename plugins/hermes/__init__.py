"""In-process Hermes observer. No message text, tools, HTTP listener or separate token."""

import hashlib
import json
import logging
import queue
import re
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field

log = logging.getLogger(__name__)


def digest(*parts):
    return hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()


# Datum checks for a canonical https address. Match a strict subset, because a
# missing link must never cost the outcome.
_ADDRESS = re.compile(
    r"https://(?P<host>(?:[a-z0-9-]+\.)*[a-z][a-z0-9-]*)(?::(?P<port>[1-9][0-9]{0,4}))?"
    r"(?:/(?!\.{1,2}(?:/|$))[A-Za-z0-9._~-]+)*"
)


def host_run(session_id):
    """The chat's page in the Hermes Webapp, as parts. Datum builds the link and
    shows it after an owner allows the address."""
    try:
        from gateway.webapp_listener import webapp_settings
        from hermes_constants import get_hermes_home

        webapp = webapp_settings(get_hermes_home())
        address = webapp.public_url if webapp.enabled else ""
    except Exception:
        # An older Hermes has no Webapp. Its settings are not a public contract.
        return None
    if not isinstance(address, str) or not isinstance(session_id, str):
        return None
    if len(address) > 300 + len(":443"):
        return None
    match = _ADDRESS.fullmatch(address)
    if not match or not re.fullmatch(r"[A-Za-z0-9._:-]{1,200}", session_id):
        return None
    # Python's IDNA codec accepts some labels the gateway URL parser rejects.
    if any(label.startswith("xn--") for label in match["host"].split(".")):
        return None
    if match["port"] and int(match["port"]) > 65535:
        return None
    if match["port"] == "443":
        address = address.replace(":443", "", 1)
    if len(address) > 300:
        return None
    return {"address": address, "session": session_id}


@dataclass
class Turn:
    delivery: str
    subscription: str
    execution: str
    host_run: dict | None = None
    sequence: int = 0
    waiting: dict = field(default_factory=dict)


# The in-process client serializes many failures, including permission
# denials, into the same envelope. Only retry known temporary exceptions.
_TRANSIENT = re.compile(
    r"^MCP call failed: (?:TimeoutError|ReadTimeout|WriteTimeout|ConnectTimeout|"
    r"ConnectError|ConnectionError|ConnectionResetError|ConnectionRefusedError|"
    r"ReadError|WriteError|RemoteProtocolError):"
)


class Reporter:
    def __init__(self, ctx):
        self.ctx = ctx
        self.server = ctx.get_config("server")
        self.routes = ctx.get_config("routes", {})
        if not (isinstance(self.server, str) and self.server and isinstance(self.routes, dict)
                and 0 < len(self.routes) <= 100 and all(
                    isinstance(route, str) and re.fullmatch(r"mcp-[a-z0-9-]+", route)
                    and isinstance(sub, str) and re.fullmatch(r"sub_[0-9a-f]{64}", sub)
                    for route, sub in self.routes.items())):
            raise ValueError("Configure the Datum server and MCP route subscriptions")
        self.lock = threading.Lock()
        self.pending = OrderedDict()
        self.active = {}
        self.queue = queue.Queue(maxsize=32)
        self.stopped = threading.Event()

    def close(self):
        self.stopped.set()

    def expire(self):
        now = time.monotonic()
        with self.lock:
            for items, ttl in ((self.pending, 3600), (self.active, 86400)):
                for key in [k for k, v in items.items() if now - v[0] > ttl]:
                    del items[key]

    def drain(self):
        # Never block a webhook, model call or approval on the network.
        next_cleanup = time.monotonic() + 60
        while not self.stopped.is_set():
            if time.monotonic() >= next_cleanup:
                self.expire()
                next_cleanup = time.monotonic() + 60
            try:
                body = self.queue.get(timeout=1)
            except queue.Empty:
                continue
            try:
                self.submit(body)
            finally:
                self.queue.task_done()

    def submit(self, body):
        for attempt in range(3):
            if self.stopped.is_set():
                return
            try:
                result = self.ctx.call_mcp(self.server, "start_workflow_run", body, timeout=5)
            except PermissionError:
                log.warning("Datum reporting needs the MCP server in this plugin's mcp_allowlist")
                return
            except (ConnectionError, TimeoutError):
                retry = True
            except Exception:
                retry = False
            else:
                if isinstance(result, dict) and result.get("ok") is True:
                    return
                error = result.get("error") if isinstance(result, dict) else None
                retry = isinstance(error, str) and _TRANSIENT.match(error)
            if not retry or attempt == 2:
                # The envelope and exception can contain provider text or credentials.
                log.warning("Datum did not record a workflow report. Check the MCP grant and subscription")
                return
            self.stopped.wait(0.25 * 2**attempt)

    def emit(self, turn, state, reason=None):
        turn.sequence += 1
        step = {"key": "execution", "state": state}
        if reason:
            step["reason"] = reason
        body = {
            "reporting_host": "Hermes",
            "subscription": turn.subscription,
            "delivery": turn.delivery,
            "execution_key": turn.execution,
            "update": {
                "update_id": digest(turn.execution, turn.sequence),
                "sequence": turn.sequence,
                "state": state,
                "steps": [step],
            },
        }
        if turn.host_run:
            body["host_run"] = turn.host_run
        try:
            self.queue.put_nowait(body)
        except queue.Full:
            log.warning("Datum reporting queue full. Dropped an observation")

    def inbound(self, *, event, **_):
        # Hermes has already authenticated the MCP webhook and assigned its own
        # per-delivery chat. Ignore ordinary webhooks, controls and aggregates.
        source = event.source
        if getattr(source.platform, "value", None) != "webhook":
            return
        route = source.user_name
        subscription = self.routes.get(route)
        if not subscription or source.user_id != f"webhook:{route}":
            return
        raw = event.raw_message
        if not isinstance(raw, dict) or not isinstance(raw.get("data"), dict):
            return
        delivery = raw.get("eventId")
        ref = raw["data"].get("reporting")
        if not (isinstance(source.chat_id, str) and isinstance(delivery, str) and len(delivery) <= 512
                and re.fullmatch(r"mcp\.[a-zA-Z0-9_.-]+", delivery)
                and delivery.endswith("." + subscription)
                and event.message_id == "mcp-event:" + delivery
                and isinstance(ref, dict) and ref.get("subscription") == subscription
                and ref.get("delivery") == delivery and ref.get("steps") == ["execution"]
                and source.chat_id.startswith("webhook:v2:")):
            return
        with self.lock:
            self.pending[source.chat_id] = (time.monotonic(), route, delivery, subscription)
            if len(self.pending) > 256:
                self.pending.popitem(last=False)

    def start(self, *, session_id, turn_id, parent_session_id="", is_first_turn=False, **_):
        from gateway.session_context import bound_session_env as bound
        if (not session_id or not turn_id or parent_session_id or not is_first_turn
                or bound("HERMES_SESSION_PLATFORM") != "webhook" or self.ctx.in_delegated_child()):
            return
        chat = bound("HERMES_SESSION_CHAT_ID")
        key = bound("HERMES_SESSION_KEY")
        if not key or self.stopped.is_set():
            return
        with self.lock:
            now = time.monotonic()
            pending = self.pending.get(chat)
            if not pending or now - pending[0] > 3600 or len(self.active) >= 256:
                return
            _, route, delivery, sub = pending
            if bound("HERMES_SESSION_USER_ID") != "webhook:" + route or key in self.active:
                return
            del self.pending[chat]
            turn = Turn(delivery, sub, digest(sub, "Hermes", route, delivery, session_id, turn_id),
                        host_run(session_id))
            self.active[key] = (now, session_id, turn_id, turn)
            self.emit(turn, "running")

    def human(self, *, session_id, session_key, request_id, kind, outcome=None, **_):
        from gateway.session_context import bound_session_env as bound
        if (kind not in ("approval", "clarify") or not request_id
                or session_key != bound("HERMES_SESSION_KEY") or self.ctx.in_delegated_child()):
            return
        with self.lock:
            active = self.active.get(session_key)
            if not active or active[1] != session_id:
                return
            turn = active[3]
            if outcome is None:
                if request_id in turn.waiting or len(turn.waiting) >= 32:
                    return
                turn.waiting[request_id] = kind
            elif turn.waiting.get(request_id) == kind:
                del turn.waiting[request_id]
            else:
                return
            # A declined tool may still be followed by a successful alternative.
            # Only the owning turn can decide its terminal state.
            if turn.waiting:
                reason = "approval_required" if "approval" in turn.waiting.values() else "input_required"
                self.emit(turn, "waiting", reason)
            else:
                self.emit(turn, "running")

    def end(self, *, session_id, turn_id, completed=False, failed=False, interrupted=False, **_):
        from gateway.session_context import bound_session_env as bound
        key = bound("HERMES_SESSION_KEY")
        with self.lock:
            active = self.active.get(key)
            if not active or active[1:3] != (session_id, turn_id):
                return
            del self.active[key]
            # Hermes also ends turns with completed, failed and interrupted all false:
            # an exhausted iteration budget, a pre_llm_call veto or an early return.
            # The turn is over without success, so never leave the run open.
            if completed is True and not (failed or interrupted):
                self.emit(active[3], "completed")
            else:
                self.emit(active[3], "failed", "unknown")


def register(ctx):
    reporter = Reporter(ctx)
    ctx.on_unload(reporter.close)
    ctx.register_hook("pre_gateway_dispatch", reporter.inbound)
    ctx.register_hook("pre_llm_call", reporter.start)
    ctx.register_hook("on_human_input_request", reporter.human)
    ctx.register_hook("on_human_input_resolved", reporter.human)
    ctx.register_hook("on_session_end", reporter.end)
    threading.Thread(target=reporter.drain, name="datum-reporter", daemon=True).start()
