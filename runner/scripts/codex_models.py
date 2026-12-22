"""Shared validation and container-scoped publication for runner Codex model catalogues."""

from __future__ import annotations

from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import tempfile
import time

BLOB_DATA_CONTRIBUTOR_ROLE = "ba92f5b4-2d11-453d-a403-e96b0029c9fe"
RUNNER_METADATA_CONTAINER = "runner-metadata"
CODEX_MODELS_BLOB = "codex-models.json"
SANDBOX_CODEX_MODELS_BLOB = "sandbox-codex-models.json"
ALLOWED_CODEX_MODELS_BLOBS = frozenset({CODEX_MODELS_BLOB, SANDBOX_CODEX_MODELS_BLOB})
CODEX_MODELS_MAX_BYTES = 128 * 1024
CODEX_MODEL_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
CODEX_REASONING_PATTERN = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
STORAGE_ACCOUNT_PATTERN = re.compile(r"^[a-z0-9]{3,24}$")
BLOB_PUBLISH_RETRY_SECONDS = 180
BLOB_PUBLISH_RETRY_INTERVAL_SECONDS = 15


def _run_az(subscription: str, *arguments: str):
    result = subprocess.run(
        ["az", *arguments, "--subscription", subscription, "--only-show-errors", "--output", "json"],
        capture_output=True,
        text=True,
        timeout=180,
    )
    if result.returncode:
        raise RuntimeError(f"Azure CLI {arguments[0]} command failed")
    return json.loads(result.stdout) if result.stdout.strip() else None


def _grant_role(subscription: str, principal: str, role: str, scope: str, *, az_fn=_run_az) -> None:
    existing = az_fn(
        subscription,
        "role",
        "assignment",
        "list",
        "--scope",
        scope,
        "--fill-principal-name",
        "false",
    )
    if any(
        row.get("principalId") == principal
        and row.get("roleDefinitionId", "").endswith(role)
        and row.get("scope", "").lower() == scope.lower()
        for row in existing
    ):
        return
    az_fn(
        subscription,
        "role",
        "assignment",
        "create",
        "--assignee-object-id",
        principal,
        "--assignee-principal-type",
        "ServicePrincipal",
        "--role",
        role,
        "--scope",
        scope,
    )


def load_codex_models(path: Path) -> tuple[dict, str]:
    raw = path.read_bytes()
    if len(raw) > CODEX_MODELS_MAX_BYTES:
        raise ValueError("Codex model catalogue exceeds maximum size")
    data = json.loads(raw.decode("utf-8"))
    if (
        not isinstance(data, dict)
        or data.get("source") != "runner"
        or not isinstance(data.get("codexCliVersion"), str)
        or not data["codexCliVersion"].strip()
        or not isinstance(data.get("models"), list)
        or not data["models"]
    ):
        raise ValueError("Codex model catalogue is invalid")
    models = []
    seen_ids: set[str] = set()
    for entry in data["models"]:
        if not isinstance(entry, dict):
            raise ValueError("Codex model catalogue entry must be an object")
        model_id = entry.get("id")
        efforts = entry.get("reasoningEfforts")
        if (
            not isinstance(model_id, str)
            or not CODEX_MODEL_ID_PATTERN.fullmatch(model_id)
            or model_id in seen_ids
        ):
            raise ValueError("Codex model catalogue contains an invalid or duplicate model id")
        if (
            not isinstance(efforts, list)
            or not efforts
            or len(set(efforts)) != len(efforts)
            or any(
                not isinstance(effort, str)
                or effort == "default"
                or not CODEX_REASONING_PATTERN.fullmatch(effort)
                for effort in efforts
            )
        ):
            raise ValueError("Codex model catalogue contains invalid reasoning efforts")
        model_doc: dict = {"id": model_id, "reasoningEfforts": list(efforts)}
        name = entry.get("name")
        if isinstance(name, str) and name.strip():
            model_doc["name"] = name.strip()[:128]
        default_effort = entry.get("defaultReasoningEffort")
        if isinstance(default_effort, str) and default_effort in efforts:
            model_doc["defaultReasoningEffort"] = default_effort
        seen_ids.add(model_id)
        models.append(model_doc)
    catalogue: dict = {
        "source": "runner",
        "codexCliVersion": data["codexCliVersion"].strip(),
        "models": models,
    }
    if isinstance(data.get("codexAcpVersion"), str) and data["codexAcpVersion"].strip():
        catalogue["codexAcpVersion"] = data["codexAcpVersion"].strip()
    if isinstance(data.get("generatedAt"), str) and data["generatedAt"].strip():
        catalogue["generatedAt"] = data["generatedAt"].strip()
    return catalogue, sha256(raw).hexdigest()


def publish_codex_models(
    subscription: str,
    outputs: dict,
    principal: str,
    catalogue: dict,
    digest: str,
    *,
    blob_name: str = CODEX_MODELS_BLOB,
    workflow_name: str = "Runner deploy",
    az_fn=None,
    grant_fn=None,
    sleep_fn=None,
    monotonic_fn=None,
    retry_seconds: int = BLOB_PUBLISH_RETRY_SECONDS,
    retry_interval_seconds: int = BLOB_PUBLISH_RETRY_INTERVAL_SECONDS,
) -> None:
    if blob_name not in ALLOWED_CODEX_MODELS_BLOBS:
        raise ValueError(f"Unsupported runner metadata blob name: {blob_name}")
    storage_account = outputs["storageAccountName"]["value"]
    if not isinstance(storage_account, str) or not STORAGE_ACCOUNT_PATTERN.fullmatch(storage_account):
        raise ValueError("Invalid storage account name")
    run_az = az_fn or _run_az
    run_grant = grant_fn or (
        lambda sub, assignee, role, scope: _grant_role(sub, assignee, role, scope, az_fn=run_az)
    )
    sleep = sleep_fn or time.sleep
    monotonic = monotonic_fn or time.monotonic

    # Ensure the private container exists via ARM so first publication succeeds regardless of
    # whether Deploy (infra/main.bicep) or a runner workflow runs first.
    try:
        run_az(
            subscription,
            "storage",
            "container-rm",
            "create",
            "--resource-group",
            "rg-jarvis",
            "--storage-account",
            storage_account,
            "--name",
            RUNNER_METADATA_CONTAINER,
            "--public-access",
            "off",
        )
    except RuntimeError as exc:
        raise RuntimeError(
            f"Failed to ensure private {RUNNER_METADATA_CONTAINER} container before publishing "
            f"{blob_name}; re-run {workflow_name} to recover."
        ) from exc
    container_scope = (
        f"/subscriptions/{subscription}/resourceGroups/rg-jarvis/providers/"
        f"Microsoft.Storage/storageAccounts/{storage_account}/blobServices/default/"
        f"containers/{RUNNER_METADATA_CONTAINER}"
    )
    try:
        run_grant(subscription, principal, BLOB_DATA_CONTRIBUTOR_ROLE, container_scope)
    except RuntimeError as exc:
        raise RuntimeError(
            f"Failed to grant container-scoped Blob Data Contributor on {RUNNER_METADATA_CONTAINER}; "
            f"re-run {workflow_name} to recover."
        ) from exc
    published = {
        **catalogue,
        "publishedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "runnerDigest": f"sha256:{digest}",
    }
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".json", delete=False) as handle:
        handle.write(json.dumps(published, indent=2) + "\n")
        temp_path = Path(handle.name)
    try:
        deadline = monotonic() + retry_seconds
        while True:
            try:
                run_az(
                    subscription,
                    "storage",
                    "blob",
                    "upload",
                    "--account-name",
                    storage_account,
                    "--container-name",
                    RUNNER_METADATA_CONTAINER,
                    "--name",
                    blob_name,
                    "--file",
                    str(temp_path),
                    "--content-type",
                    "application/json",
                    "--overwrite",
                    "true",
                    "--auth-mode",
                    "login",
                )
                break
            except RuntimeError as exc:
                if monotonic() >= deadline:
                    raise RuntimeError(
                        f"Failed to publish {RUNNER_METADATA_CONTAINER}/{blob_name} "
                        f"after container-scoped RBAC grant; re-run {workflow_name} to recover."
                    ) from exc
                sleep(retry_interval_seconds)
    finally:
        temp_path.unlink(missing_ok=True)
