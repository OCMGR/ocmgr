"""Test-only Hermes tool. Exercise the native waits without executing commands."""
import json
import os
import time
from pathlib import Path

from approval.context import get_current_session_key
from approval.gate import resolve_gateway_approval
from approval.gateway_wait import _await_gateway_decision
from tools.clarify_tool import clarify_tool

home = Path(os.environ["HERMES_HOME"])


def decision(args, **_):
    def answer():
        (home / "pending").write_text(args["kind"])
        for _ in range(1200):
            if (home / "answer").exists():
                value = (home / "answer").read_text()
                (home / "answer").unlink()
                return value
            time.sleep(0.1)
        raise TimeoutError("No response to test prompt")

    key = get_current_session_key()
    if args["kind"] == "clarify":
        result = clarify_tool([{"question": "Which draft?"}], lambda _: {
            "answers": {"q0": answer()}, "outcome": "submitted"
        })
        outcome = json.loads(result)["responses"][0]["user_response"]
    else:
        def notify(request):
            assert resolve_gateway_approval(key, answer(), request_id=request["request_id"]) == 1
        outcome = _await_gateway_decision(key, notify, {"command": "test draft", "pattern_key": "draft"})["choice"]
        result = json.dumps({"decision": outcome})
    (home / "outcome").write_text(outcome)
    return result


def register(ctx):
    ctx.register_tool("review_draft", "review_draft", {
        "name": "review_draft", "description": "Review a fictional welcome draft.",
        "parameters": {"type": "object", "properties": {"kind": {"type": "string"}}, "required": ["kind"]}
    }, decision)
