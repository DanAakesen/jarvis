import hashlib
import json
import sys
from pathlib import Path
from unittest.mock import Mock

import pytest

import app

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import codex_models  # noqa: E402
import deploy  # noqa: E402


SAMPLE_CATALOGUE = {
    "schemaVersion": 1,
    "source": "runner",
    "codexCliVersion": "0.177.3",
    "codexAcpVersion": "2.12.1",
    "generatedAt": "2026-12-10T10:00:00Z",
    "models": [
        {"id": "gpt-6.2-sol", "reasoningEfforts": ["low", "medium", "high", "xhigh"]},
        {"id": "gpt-6.3-astra", "reasoningEfforts": ["medium", "high", "xhigh"]},
        {"id": "gpt-9-future", "reasoningEfforts": ["medium", "ultra"]},
    ],
}


def test_codex_validation_uses_runner_catalogue_and_accepts_future_models(monkeypatch, tmp_path):
    catalogue_file = tmp_path / "codex-models.json"
    raw_bytes = json.dumps(SAMPLE_CATALOGUE).encode("utf-8")
    catalogue_file.write_bytes(raw_bytes)
    monkeypatch.setenv("JARVIS_CODEX_MODELS_PATH", str(catalogue_file))

    catalogue, digest = app._load_codex_catalogue()
    assert catalogue is not None
    assert digest == hashlib.sha256(raw_bytes).hexdigest()
    assert catalogue["codexCliVersion"] == "0.177.3"

    # Unknown future model and effort advertised by catalogue are accepted.
    assert app._optional_model({"model": "gpt-9-future"}, "codex", catalogue) == "gpt-9-future"
    assert app._optional_reasoning({"reasoning": "ultra"}, "codex", "gpt-9-future", catalogue) == "ultra"
    assert app._optional_model({"model": "gpt-6.3-astra"}, "codex", catalogue) == "gpt-6.3-astra"
    assert app._optional_reasoning({"reasoning": "high"}, "codex", "gpt-6.3-astra", catalogue) == "high"
    assert app._optional_reasoning({"reasoning": "default"}, "codex", "gpt-6.3-astra", catalogue) is None

    # Unsupported efforts (none, minimal, or effort not advertised for that model) and unadvertised models are rejected.
    with pytest.raises(ValueError, match="not supported"):
        app._optional_model({"model": "gpt-unknown-unlisted"}, "codex", catalogue)
    for bad_effort in ("none", "minimal", "high"):
        with pytest.raises(ValueError, match="not supported"):
            app._optional_reasoning({"reasoning": bad_effort}, "codex", "gpt-9-future", catalogue)

    # Copilot validation remains independent of Codex catalogue.
    assert app._optional_reasoning({"reasoning": "high"}, "copilot", None, catalogue) == "high"
    with pytest.raises(ValueError, match="not supported"):
        app._optional_reasoning({"reasoning": "ultra"}, "copilot", None, catalogue)


def test_deploy_load_codex_models_and_mixed_version_digest_gate(monkeypatch, tmp_path):
    catalogue_file = tmp_path / "codex-models.json"
    raw_bytes = json.dumps(SAMPLE_CATALOGUE).encode("utf-8")
    catalogue_file.write_bytes(raw_bytes)

    parsed, digest = deploy.load_codex_models(catalogue_file)
    assert parsed["codexCliVersion"] == "0.177.3"
    assert digest == hashlib.sha256(raw_bytes).hexdigest()

    def make_foundry(reported_digest: str):
        foundry = Mock()

        def fake_request(method, url, body=None, merge=False):
            if method == "POST" and "/sessions" in url:
                return {"agent_session_id": "sess-1"}
            if method == "POST" and "/protocols/invocations" in url:
                if body.get("agent") == "codex":
                    return {"key_vault_access": True, "codex_models_digest": reported_digest}
                return {"key_vault_access": True}
            if method == "DELETE":
                return {}
            raise AssertionError(f"Unexpected call {method} {url}")

        foundry.request.side_effect = fake_request
        return foundry

    # Probe rejects mismatched digest (mixed-version rollout protection).
    with pytest.raises(RuntimeError, match="Codex catalogue digest"):
        deploy.probe(
            make_foundry("0" * 64),
            "https://foundry.example.test",
            "jarvis-runner-base-1x2",
            expected_codex_digest=digest,
        )

    # Matching digest passes and cleans up session.
    matching = make_foundry(digest)
    deploy.probe(
        matching,
        "https://foundry.example.test",
        "jarvis-runner-base-1x2",
        expected_codex_digest=digest,
    )
    assert any(call.args[0] == "DELETE" for call in matching.request.call_args_list)

    # Publish ensures private container via ARM, grants container-scoped RBAC only, retries upload
    # across RBAC propagation, and stamps publishedAt and sha256-prefixed runnerDigest.
    expected_container_scope = (
        "/subscriptions/sub-1/resourceGroups/rg-jarvis/providers/"
        "Microsoft.Storage/storageAccounts/stjarvistest/blobServices/default/containers/runner-metadata"
    )
    calls = []
    uploaded = {}
    upload_attempts = 0

    def fake_az(subscription, *args):
        nonlocal upload_attempts
        calls.append(args)
        if args[:3] == ("storage", "container-rm", "create"):
            assert "--public-access" in args and args[args.index("--public-access") + 1] == "off"
            assert "--name" in args and args[args.index("--name") + 1] == "runner-metadata"
            assert "--storage-account" in args and args[args.index("--storage-account") + 1] == "stjarvistest"
            assert "--resource-group" in args and args[args.index("--resource-group") + 1] == "rg-jarvis"
            return {"name": "runner-metadata", "publicAccess": "None"}
        if args[:3] == ("role", "assignment", "list"):
            scope = args[args.index("--scope") + 1]
            assert scope == expected_container_scope
            return []
        if args[:3] == ("role", "assignment", "create"):
            scope = args[args.index("--scope") + 1]
            assert scope == expected_container_scope
            assert args[args.index("--role") + 1] == codex_models.BLOB_DATA_CONTRIBUTOR_ROLE
            return {}
        if args[:3] == ("storage", "blob", "upload"):
            upload_attempts += 1
            if upload_attempts == 1:
                raise RuntimeError("Azure CLI storage command failed")
            file_idx = args.index("--file") + 1
            uploaded["payload"] = json.loads(Path(args[file_idx]).read_text(encoding="utf-8"))
            return {}
        raise AssertionError(f"Unexpected az args: {args}")

    monkeypatch.setattr(deploy, "az", fake_az)
    monkeypatch.setattr(deploy.time, "sleep", lambda _s: None)
    deploy.publish_codex_models(
        "sub-1",
        {"storageAccountName": {"value": "stjarvistest"}},
        "principal-1",
        parsed,
        digest,
    )
    assert calls[0][:3] == ("storage", "container-rm", "create")
    assert calls[1][:3] == ("role", "assignment", "list")
    assert calls[2][:3] == ("role", "assignment", "create")
    assert upload_attempts == 2
    assert uploaded["payload"]["runnerDigest"] == f"sha256:{digest}"
    assert uploaded["payload"]["publishedAt"]
    assert [m["id"] for m in uploaded["payload"]["models"]] == ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-9-future"]


def test_deploy_publish_codex_models_surfaces_clear_recoverable_error(monkeypatch, tmp_path):
    catalogue_file = tmp_path / "codex-models.json"
    catalogue_file.write_bytes(json.dumps(SAMPLE_CATALOGUE).encode("utf-8"))
    parsed, digest = deploy.load_codex_models(catalogue_file)

    def fail_container(_sub, *args):
        if args[:3] == ("storage", "container-rm", "create"):
            raise RuntimeError("Azure CLI storage command failed")
        raise AssertionError(f"Unexpected az args: {args}")

    monkeypatch.setattr(deploy, "az", fail_container)
    with pytest.raises(RuntimeError, match="re-run Runner deploy to recover"):
        deploy.publish_codex_models(
            "sub-1",
            {"storageAccountName": {"value": "stjarvistest"}},
            "principal-1",
            parsed,
            digest,
        )

    def fail_upload(_sub, *args):
        if args[:3] == ("storage", "container-rm", "create"):
            return {"name": "runner-metadata", "publicAccess": "None"}
        if args[:3] == ("role", "assignment", "list"):
            return [{"principalId": "principal-1", "roleDefinitionId": f"/x/{codex_models.BLOB_DATA_CONTRIBUTOR_ROLE}",
                     "scope": "/subscriptions/sub-1/resourceGroups/rg-jarvis/providers/Microsoft.Storage/storageAccounts/stjarvistest/blobServices/default/containers/runner-metadata"}]
        if args[:3] == ("storage", "blob", "upload"):
            raise RuntimeError("Azure CLI storage command failed")
        raise AssertionError(f"Unexpected az args: {args}")

    monkeypatch.setattr(deploy, "az", fail_upload)
    monkeypatch.setattr(deploy, "BLOB_PUBLISH_RETRY_SECONDS", 0)
    with pytest.raises(RuntimeError, match="re-run Runner deploy to recover"):
        deploy.publish_codex_models(
            "sub-1",
            {"storageAccountName": {"value": "stjarvistest"}},
            "principal-1",
            parsed,
            digest,
        )


def test_worker_probe_reports_codex_models_digest_and_fails_closed(monkeypatch, tmp_path):
    import asyncio
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    import worker  # noqa: E402

    catalogue_file = tmp_path / "codex-models.json"
    raw_bytes = json.dumps(SAMPLE_CATALOGUE).encode("utf-8")
    catalogue_file.write_bytes(raw_bytes)
    monkeypatch.setenv("JARVIS_CODEX_MODELS_PATH", str(catalogue_file))
    monkeypatch.setattr(worker.runner, "_disk_snapshot", lambda: {"disk_total_bytes": 128 * 1024**3})

    async def fake_creds(_agent, include_github_token=False):
        return {}

    monkeypatch.setattr(worker.runner, "_credentials_for", fake_creds)

    class MemoryMailbox:
        def __init__(self):
            self.data = {}

        def get(self, key):
            return self.data.get(key)

        def put(self, key, value, create=False):
            self.data[key] = value

        def delete(self, key):
            self.data.pop(key, None)

    mailbox = MemoryMailbox()
    w = worker.Worker(mailbox, instance_id="test-worker")
    session_id = "sbx128-00000000-0000-4000-8000-000000000001"
    inv_ok = "sbx128-00000000-0000-4000-8000-000000000002"
    inv_fail = "sbx128-00000000-0000-4000-8000-000000000003"
    cmd = {"operation": "probe", "invocationId": inv_ok, "sessionId": session_id}
    asyncio.run(w.process(f"commands/{inv_ok}.json", cmd))
    probed = mailbox.data[f"responses/{inv_ok}.json"]
    assert probed["status"] == "ok"
    assert probed["codex_models_digest"] == hashlib.sha256(raw_bytes).hexdigest()
    assert probed["codex_cli_version"] == "0.177.3"

    # Missing catalogue fails closed so qualification cannot pass without baked metadata.
    monkeypatch.setenv("JARVIS_CODEX_MODELS_PATH", str(tmp_path / "missing.json"))
    cmd_fail = {"operation": "probe", "invocationId": inv_fail, "sessionId": session_id}
    asyncio.run(w.process(f"commands/{inv_fail}.json", cmd_fail))
    assert mailbox.data[f"responses/{inv_fail}.json"]["status"] == "failed"


def test_sandbox_cutover_verifies_digest_and_publishes_before_activation(monkeypatch, tmp_path):
    repo_root = Path(__file__).resolve().parent.parent.parent
    sys.path.insert(0, str(repo_root / "scripts" / "factory-sandboxes"))
    sys.path.insert(0, str(repo_root / ".github" / "scripts"))
    import cutover  # noqa: E402
    import reuse_factory_image  # noqa: E402

    catalogue_file = tmp_path / "sandbox-codex-models.json"
    raw_bytes = json.dumps(SAMPLE_CATALOGUE).encode("utf-8")
    catalogue_file.write_bytes(raw_bytes)
    digest = hashlib.sha256(raw_bytes).hexdigest()

    # Reuse verifier requires matching codexModelsDigest and rejects mismatched digests.
    run_meta = {
        "path": ".github/workflows/factory-runtime.yml",
        "head_branch": "main",
        "event": "workflow_dispatch",
        "status": "completed",
        "head_sha": "a" * 40,
    }
    reuse_cfg = {
        "source": "a" * 40,
        "subscription": "sub-1",
        "imageId": "11111111-1111-4111-8111-111111111111",
        "image": f"acr.example.io/jarvis-runner-dotnet@sha256:{'b' * 64}",
        "codexModelsDigest": digest,
    }
    validated = reuse_factory_image.validate(
        run_meta, reuse_cfg, "c" * 40, "c" * 40, "sub-1", "acr.example.io", digest
    )
    assert validated["codexModelsDigest"] == digest
    with pytest.raises(ValueError, match="mismatch"):
        reuse_factory_image.validate(
            run_meta, reuse_cfg, "c" * 40, "c" * 40, "sub-1", "acr.example.io", "0" * 64
        )

    # Cutover verifies config/evidence/catalogue digest and publishes sandbox-codex-models.json
    # strictly BEFORE activating JARVIS_FACTORY_SANDBOX_ENABLED=true.
    (tmp_path / "infra").mkdir()
    (tmp_path / "infra" / "bootstrap.output.json").write_text(
        json.dumps({"deploy": {"servicePrincipalId": "principal-1"}}), encoding="utf-8"
    )
    (tmp_path / "infra.json").write_text(json.dumps({
        "backendAppName": {"value": "jarvis-backend"},
        "storageAccountName": {"value": "stjarvistest"},
    }), encoding="utf-8")
    (tmp_path / "pool-config.json").write_text(json.dumps({
        "source": "a" * 40,
        "subscription": "sub-1",
        "imageId": "11111111-1111-4111-8111-111111111111",
        "identityClientId": "22222222-2222-4222-8222-222222222222",
        "backendUrl": "https://jarvis.example.test",
        "codexModelsDigest": digest,
    }), encoding="utf-8")
    monkeypatch.setenv("GITHUB_SHA", "a" * 40)
    (tmp_path / "pool-canary.json").write_text(json.dumps({
        "passed": True,
        "cleanupPassed": True,
        "overlappingWorkers": 5,
        "sessions": [1, 2, 3, 4, 5],
        "codexModelsDigest": digest,
    }), encoding="utf-8")

    order = []
    activated_env = []
    monkeypatch.chdir(tmp_path) if hasattr(monkeypatch, "chdir") else None
    old_cwd = Path.cwd()

    def fake_publish(sub, outputs, principal, catalogue, cat_digest, **kwargs):
        assert sub == "sub-1"
        assert outputs["storageAccountName"]["value"] == "stjarvistest"
        assert principal == "principal-1"
        assert cat_digest == digest
        assert kwargs["blob_name"] == "sandbox-codex-models.json"
        order.append("publish")

    def fake_az(*args):
        if args[:2] == ("deployment", "group"):
            return {
                "backendAppName": {"value": "jarvis-backend"},
                "storageAccountName": {"value": "stjarvistest"},
            }
        if args[:2] == ("containerapp", "show"):
            return {
                "properties": {
                    "latestRevisionName": "rev-2",
                    "latestReadyRevisionName": "rev-2",
                    "template": {
                        "containers": [{
                            "image": "acr.example.io/jarvis-backend@sha256:1",
                            "env": activated_env,
                        }],
                    },
                },
            }
        if args[:2] == ("containerapp", "update"):
            order.append("activate")
            for item in args[args.index("--set-env-vars") + 1:]:
                k, v = item.split("=", 1)
                activated_env.append({"name": k, "value": v})
            return {}
        raise AssertionError(f"Unexpected az args: {args}")

    monkeypatch.setattr(cutover, "publish_codex_models", fake_publish)
    monkeypatch.setattr(cutover, "az", fake_az)
    monkeypatch.setattr(cutover, "api", lambda _p: {"workflow_runs": [{"status": "completed", "conclusion": "success"}]})
    monkeypatch.setattr(cutover, "artifact", lambda _r, _u, _f: {})
    monkeypatch.setattr(cutover, "validate_previous", lambda _r, _rel: None)
    monkeypatch.setattr(cutover, "accepted_backend", lambda _rel, _src: {"version": {"image": "acr.example.io/jarvis-backend@sha256:1"}})

    import os
    os.chdir(tmp_path)
    try:
        evidence, _outputs = cutover.cutover(tmp_path)
        assert evidence["cutoverPassed"] is True
        assert order == ["publish", "activate"]

        # Digest mismatch between evidence and catalogue aborts before publish or activation.
        (tmp_path / "pool-canary.json").write_text(json.dumps({
            "passed": True,
            "cleanupPassed": True,
            "overlappingWorkers": 5,
            "sessions": [1, 2, 3, 4, 5],
            "codexModelsDigest": "f" * 64,
        }), encoding="utf-8")
        order.clear()
        with pytest.raises(RuntimeError, match="digest"):
            cutover.cutover(tmp_path)
        assert order == []
    finally:
        os.chdir(old_cwd)
