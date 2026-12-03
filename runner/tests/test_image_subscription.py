import asyncio
import json
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from PIL import Image

import app


@pytest.mark.parametrize("login", [
    None, "{}", "invalid", '{"auth_mode":"apikey","OPENAI_API_KEY":"test-key"}',
    '{"auth_mode":"apikey","tokens":{"access_token":"test-token"}}',
    '{"OPENAI_API_KEY":"test-key","tokens":{"access_token":"test-token"}}',
])
def test_image_requires_subscription(login):
    with pytest.raises(app.CodexSubscriptionRequired):
        app._require_subscription_login(login)


def test_image_requires_a_native_artifact(tmp_path):
    (tmp_path / "generated-image.png").write_bytes(b"handmade")
    with pytest.raises(ValueError, match="exactly one"):
        app._find_generated_image(tmp_path)


@pytest.mark.parametrize("result", ["ok", "limit", "bad-login"])
def test_image_subscription_execution(monkeypatch, tmp_path, result):
    monkeypatch.setattr(app, "WORK_ROOT", tmp_path)
    if not hasattr(app.os, "fchmod"):
        # Production containers are Linux. Windows test files inherit their directory ACLs.
        monkeypatch.setattr(app.os, "fchmod", lambda *_: None, raising=False)
    monkeypatch.delenv("JARVIS_CODEX_TOOL_MODEL", raising=False)
    monkeypatch.setenv("OPENAI_API_KEY", "unused-test-key")
    monkeypatch.setenv("CODEX_API_KEY", "unused-test-key")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://unused.invalid")
    monkeypatch.setenv("JARVIS_BACKEND_URL", "https://backend.example")
    monkeypatch.setenv("JARVIS_API_SCOPE", "test-scope")
    login = {"tokens": {"access_token": "subscriber"}}
    if result == "bad-login":
        login = {"auth_mode": "apikey", "OPENAI_API_KEY": "unused-test-key"}
    credentials = AsyncMock(return_value={"codex_login": json.dumps(login)})
    monkeypatch.setattr(app, "_credentials_for", credentials)
    publisher = AsyncMock()
    publisher.upload_image.return_value = "8bec173e-fe15-4048-b0fd-fcc310ff7a47"
    monkeypatch.setattr(app, "RunnerEventPublisher", lambda *_: publisher)
    captured = {}

    async def launch(*argv, cwd, env, **streams):
        captured["workspace"] = Path(cwd)
        assert argv[:5] == ("codex", "--disable", "shell_tool", "--enable", "image_generation")
        assert 'forced_login_method="chatgpt"' in argv
        assert "read-only" in argv
        assert "model_reasoning_effort=medium" in argv
        assert argv[argv.index("--model") + 1] == "gpt-6-luna"
        assert "OPENAI_API_KEY" not in env and "CODEX_API_KEY" not in env and "OPENAI_BASE_URL" not in env
        codex_home = Path(env["CODEX_HOME"])
        assert json.loads((codex_home / "auth.json").read_text(encoding="utf-8")) == login
        if result == "ok":
            directory = codex_home / "generated_images" / "thread"
            directory.mkdir(parents=True)
            Image.new("RGB", (8, 8)).save(directory / "call.png")
        return Mock(returncode=0 if result == "ok" else 1)

    process = AsyncMock(side_effect=launch)
    monkeypatch.setattr(app.asyncio, "create_subprocess_exec", process)
    monkeypatch.setattr(app, "_run_codex_command", AsyncMock(return_value=(b"", b"usage limit reached")))
    state = app.TaskState("i", "s", "codex", "", mode="codex-tool", reasoning="medium")
    asyncio.run(app._run_codex_image_tool(state, "a green circle", "upload"))
    credentials.assert_awaited_once_with("codex", include_github_token=False)
    if result == "bad-login":
        process.assert_not_awaited()
        assert state.error == "Codex subscription sign-in required"
    else:
        process.assert_awaited_once()
        assert not captured["workspace"].exists()
    if result == "ok":
        assert state.status == "completed"
        assert state.result["artifact_id"] == publisher.upload_image.return_value
        assert publisher.upload_image.await_args.args[:2] == ("upload", "image/png")
    else:
        assert state.status == "failed"
        publisher.upload_image.assert_not_awaited()
        if result == "limit":
            assert state.error == "Codex usage limit reached"
