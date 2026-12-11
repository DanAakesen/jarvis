from types import SimpleNamespace

import pytest

from jarvis_tools import BackendTool, ToolExecutionMetadata, _execution_metadata, _model_settings
from model_client import chat_model_tools, personalize_instructions
from tool_lookup import LOOKUP_TOOLS, resolve_lookup_calls


def _tool(name: str, description: str) -> BackendTool:
    schema = {"type": "object", "properties": {}, "additionalProperties": False}
    return BackendTool(name, description, schema, ToolExecutionMetadata("action"))


def _call(name: str, arguments: str) -> SimpleNamespace:
    return SimpleNamespace(name=name, call_id=f"call_{name}", id="", arguments=arguments)


def test_weather_effect_is_read_only_when_the_report_is_disabled() -> None:
    metadata = _execution_metadata({
        "defaultEffect": "action",
        "operation": {"field": "report", "effects": {"false": "read", "*": "action"}},
    })
    assert metadata.effect_for('{"report":false}') == "read"
    assert metadata.effect_for('{"report":true}') == "action"
    assert metadata.effect_for("{}") == "action"


def test_lookup_offers_two_small_tools_and_refuses_a_tool_not_looked_up() -> None:
    assert [tool["name"] for tool in LOOKUP_TOOLS] == ["find_tools", "call_tool"]
    assert len(str(LOOKUP_TOOLS)) < 1_500

    catalogue = [
        _tool("vault_task_create", "Create a task or reminder."),
        _tool("workspace_command", "Control Jarvis windows and pages."),
    ]
    discovered: set[str] = set()

    def resolve(*calls: SimpleNamespace) -> list:
        return resolve_lookup_calls(
            calls, catalogue, discovered, use_anthropic=False,
            shape_definitions=chat_model_tools,
        )

    refused = resolve(_call("call_tool", '{"name":"workspace_command","arguments":{}}'))[0]
    assert refused.local_result["outcome"] == "refused"
    assert "find_tools" in refused.local_result["result"]["refused"]

    found = resolve(_call("find_tools", '{"query":"task reminder"}'))[0]
    assert found.local_result["outcome"] == "ok"
    assert found.local_result["result"]["tools"][0]["name"] == "vault_task_create"

    real = resolve(
        _call("call_tool", '{"name":"vault_task_create","arguments":{"title":"Milk"}}')
    )[0]
    assert real.local_result is None
    assert (real.name, real.arguments) == ("vault_task_create", '{"title":"Milk"}')


def test_stream_failure_code_reports_only_known_content_free_codes() -> None:
    from model_client import stream_failure_code

    rate_limited = SimpleNamespace(code="rate_limit_exceeded")
    failed = SimpleNamespace(type="response.failed", response=SimpleNamespace(error=rate_limited))
    assert stream_failure_code(failed) == "rate_limit_exceeded"
    unknown = SimpleNamespace(code="a made-up value with user text")
    error = SimpleNamespace(type="error", error=unknown)
    assert stream_failure_code(error) == "other"
    assert stream_failure_code(SimpleNamespace(type="response.incomplete")) == "other"


def test_agent_settings_accepts_response_style_without_presence_fields() -> None:
    payload = {
        "model": "gpt-6-luna",
        "reasoningEffort": "none",
        "personality": {"responseStyle": "balanced"},
        "identity": {"description": "Warm and direct."},
    }
    settings = _model_settings(payload)
    assert settings.response_style == "balanced"
    prompt = personalize_instructions("Channel guidance.", settings, language="en")
    assert "Warm and direct." in prompt
    assert "current mode" not in prompt.lower()

    with pytest.raises(ValueError):
        _model_settings({
            **payload,
            "personality": {
                "responseStyle": "balanced",
                "modeInstructions": {"present": "", "away": "", "on_the_move": ""},
            },
        })
