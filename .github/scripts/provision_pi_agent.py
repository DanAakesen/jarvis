"""Provision PI and verify the GA GPT-Realtime 2.1 voice deployment from the files in agents/pi.

Runs in the Deploy workflow with the deployment identity. It creates the Jarvis skills, a Foundry project connection
that holds the MCP secret (Foundry refuses credentials in an MCP tool's own headers), then one prompt agent version
that carries the instructions, the Jarvis MCP server (by connection) and the skill references, pins the endpoint to
that version, and gives the backend the agent name and the MCP secret. It is idempotent: when nothing changed it creates nothing.
It invokes no model and prints no definition, because the definition carries the MCP credential.

Foundry owns the instructions text, active model deployment and reasoning effort of `jarvis-pi`. `agents/pi/instructions.md`
and `agents/pi/definition.json`'s `model`/`reasoningEffort` only seed version 1 when the agent does not exist. Afterwards this
script never restores or overwrites those live values; when a code-owned part (skills, MCP, tools, harness settings) needs a
new version, the new version carries forward the live instructions, model and reasoning effort of the version that serves
traffic (the pinned version, otherwise the latest).

Voice runs directly on the GA Azure OpenAI GPT-Realtime 2.1 deployment (`gpt-realtime-2.1`, model version `2026-07-07`)
provisioned by `infra/main.bicep`. This script verifies that deployment is active and configures the backend voice
settings (`JARVIS_VOICE_DEPLOYMENT_NAME`, `JARVIS_VOICE_STARTUP_GREETING`) without deleting any live deployments or
legacy Foundry agents.

Reach: the full GitHub MCP server and the Azure MCP server (Contributor on the Jarvis resource group, scale to zero) are
attached when their inputs exist. Neither is a harness tool: listing every tool of every server in each turn cost seconds and
tokens (GitHub's alone about 13k tokens), and a server that is slow to start or to authenticate failed the whole turn. The
backend holds what it needs (the owner's fine-grained GitHub token as a Container App secret, the Azure server's URL and Entra
client ID as settings; it calls Azure with its own managed identity) and offers their tools through the Jarvis MCP door
(find_tools and call_tool), where they are searched like every other tool. A server whose input is missing is reported as not
attached.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[2]
PI = ROOT / "agents" / "pi"
# The harness needs MicrosoftCopilot; skills need Skills. A skill reference in an agent definition needs both.
AGENT_FEATURES = "MicrosoftCopilot=V1Preview,Skills=V1Preview"
SKILL_FEATURES = "Skills=V1Preview"
# Values that must never reach a log, even when Foundry echoes part of the request back in its error message.
REDACT: list[str] = []
SECRET_NAME = "pi-mcp-secret"
GITHUB_SECRET_NAME = "pi-github-token"
# Settings the backend only has while the owner has provided the input behind them.
MANAGED_OPTIONAL_ENV = ("JARVIS_PI_GITHUB_TOKEN", "JARVIS_PI_GITHUB_FP", "JARVIS_PI_AZURE_MCP_URL", "JARVIS_PI_AZURE_MCP_CLIENT_ID")
OBSOLETE_VOICE_ENV = ("JARVIS_VOICE_INCREMENTAL_PREP_ENABLED",)
ARM = "https://management.azure.com"
CONNECTIONS_API = "2025-04-01-preview"
FINGERPRINT_KEY = "jarvis_pi_fingerprint"
GITHUB_TOKEN_PATTERN = re.compile(r"github_pat_[A-Za-z0-9_]{50,255}")
UUID_PATTERN = re.compile(r"[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
VOICE_AUDIO_FORMAT = {"type": "audio/pcm", "rate": 24000}
DEPLOYMENTS_API = "2024-10-01"
VALID_REASONING_EFFORTS = frozenset({"none", "minimal", "low", "medium", "high", "xhigh"})
LIVE_OWNED_SPEC_KEYS = frozenset({"model", "reasoningEffort"})


class Blocked(Exception):
    """A fixed, content-free failure code."""


def require(condition: bool, code: str) -> None:
    if not condition:
        raise Blocked(code)


def canonical(value: object) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def load_spec() -> dict:
    spec = json.loads((PI / "definition.json").read_text(encoding="utf-8"))
    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", spec["agentName"]) is not None, "agent_name_invalid")
    require(spec["reasoningEffort"] in {"none", "low", "medium", "high"}, "reasoning_effort_invalid")
    require(spec["mcp"]["requireApproval"] == "never", "approval_policy_unsupported")
    builtins = spec.get("builtinTools")
    require(isinstance(builtins, dict) and set(builtins) == {"web", "subagents", "shell", "filesystem_read", "filesystem_write"}
            and all(value is False for value in builtins.values()), "builtin_tools_invalid")
    require(spec["github"]["url"].startswith("https://") and re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", spec["github"]["tokenEnv"]) is not None, "github_spec_invalid")
    require(re.fullmatch(r"[a-z][a-z0-9_]{0,31}", spec["mcp"]["serverLabel"]) is not None, "mcp_label_invalid")
    return spec


def load_voice_spec() -> dict:
    spec = json.loads((PI / "voice-definition.json").read_text(encoding="utf-8"))
    require(spec.get("deploymentName") == "gpt-realtime-2.1", "voice_deployment_name_invalid")
    require(spec.get("modelFormat") == "OpenAI", "voice_model_format_invalid")
    require(spec.get("model") == "gpt-realtime-2.1", "voice_model_invalid")
    require(spec.get("modelVersion") == "2026-07-07", "voice_model_version_invalid")
    require(spec.get("sku") == "GlobalStandard" and spec.get("capacity") == 10, "voice_deployment_sku_invalid")
    transcription = spec.get("transcriptionDeployment")
    require(isinstance(transcription, dict), "voice_transcription_spec_invalid")
    require(transcription.get("deploymentName") == "MAI-Transcribe-2-Streaming", "voice_transcription_deployment_invalid")
    require(transcription.get("modelFormat") == "Microsoft", "voice_transcription_format_invalid")
    require(transcription.get("model") == "MAI-Transcribe-2-Streaming", "voice_transcription_model_invalid")
    require(transcription.get("modelVersion") == "2026-08-06", "voice_transcription_version_invalid")
    require(
        transcription.get("sku") == "GlobalStandard" and transcription.get("capacity") == 10,
        "voice_transcription_sku_invalid",
    )
    require(type(spec.get("backendStartupGreeting")) is bool, "voice_startup_greeting_invalid")
    audio = spec.get("audio")
    require(isinstance(audio, dict) and audio.get("format") == VOICE_AUDIO_FORMAT, "voice_audio_invalid")
    output = audio.get("output")
    require(isinstance(output, dict) and output.get("voice") == "marin", "voice_audio_invalid")
    instructions_file = spec.get("instructionsFile")
    require(isinstance(instructions_file, str) and re.fullmatch(r"[A-Za-z0-9._-]+\.md", instructions_file) is not None,
            "voice_instructions_file_invalid")
    require((PI / instructions_file).read_text(encoding="utf-8").strip() != "", "voice_instructions_empty")
    return spec


def instructions_text() -> str:
    """The seed persona for version 1: agents/pi/instructions.md with the shared identity contract filled in.

    The leading HTML comment explains the file to editors and is not part of the seed. Foundry owns the text afterwards.
    """
    contract = json.loads((ROOT / "agents" / "jarvis" / "identity-contract.json").read_text(encoding="utf-8"))
    text = (PI / "instructions.md").read_text(encoding="utf-8")
    text = re.sub(r"\A<!--.*?-->\s*", "", text, count=1, flags=re.DOTALL)
    text = text.replace("{{identity_kernel}}", contract["fixedKernel"]["en"])
    text = text.replace("{{product_identity}}", contract["productIdentity"]["en"])
    # A leftover placeholder would be read by Foundry as a structured input.
    require("{{" not in text, "instructions_placeholder_unresolved")
    return text


def parse_skill(name: str) -> dict:
    raw = (PI / "skills" / name / "SKILL.md").read_text(encoding="utf-8")
    match = re.fullmatch(r"---\n(.*?)\n---\n(.*)", raw, flags=re.DOTALL)
    require(match is not None, "skill_format_invalid")
    fields = dict(re.findall(r"^([a-z-]+): (.*)$", match[1], flags=re.MULTILINE))
    require(fields.get("name") == name and 0 < len(fields.get("description", "")) <= 1024, "skill_metadata_invalid")
    require(re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", name) is not None, "skill_name_invalid")
    return {"name": name, "description": fields["description"], "instructions": match[2].strip() + "\n",
            "sha256": sha256(raw)}


EXPERIMENTS = ("none", "builtins_off", "skills_off")


def apply_experiment(spec: dict, skills: list[dict], experiment: str) -> tuple[dict, list[dict]]:
    """Keep the workflow's builtins_off option compatible. The deployed agent already has them off."""
    require(experiment in EXPERIMENTS, "experiment_unknown")
    if experiment == "skills_off":
        return spec, []
    return spec, skills


def build_definition(
    spec: dict,
    instructions: str,
    server_url: str,
    skills: list[dict],
    *,
    model: str | None = None,
    reasoning_effort: str | None = None,
) -> dict:
    return {
        "kind": "prompt", "harness": {"type": "microsoft_copilot_preview"},
        "model": spec["model"] if model is None else model,
        "reasoning": {"effort": spec["reasoningEffort"] if reasoning_effort is None else reasoning_effort},
        "instructions": instructions,
        "tools": [
            # One default also covers new or renamed capabilities without sending obsolete names.
            {"type": "microsoft_copilot_toolset_preview", "default_config": {"enabled": False}},
            {"type": "mcp", "server_label": spec["mcp"]["serverLabel"], "server_url": server_url,
             "require_approval": spec["mcp"]["requireApproval"],
             # The secret lives in this project connection and is injected as a header; the tool carries no headers.
             "project_connection_id": spec["mcp"]["connection"]},
            # GitHub and Azure are not harness tools: the backend offers their tools through this one door (find_tools, call_tool).
        ],
        "skills": [{"type": "skill_reference", "name": skill["name"], "version": skill["version"]} for skill in skills],
    }


def fingerprint(spec: dict, server_url: str, skills: list[dict]) -> str:
    """Everything code owns that makes a new agent version necessary, hashed.

    Foundry owns the live instructions, model and reasoning effort after version 1, so none of them trigger a re-provision.
    Skill versions are not part of it either; their content is.
    """
    code_spec = {key: value for key, value in spec.items() if key not in LIVE_OWNED_SPEC_KEYS}
    return sha256(canonical({
        "spec": code_spec, "server_url": server_url,
        "skills": [[skill["name"], skill["sha256"]] for skill in skills],
    }))


class Az:
    def __init__(self, endpoint: str):
        self.endpoint = endpoint.rstrip("/")
        self.deadline = time.monotonic() + 600

    def rest(
        self,
        method: str,
        path: str,
        body: dict | None = None,
        *,
        content_type: str = "application/json",
        features: str | None = None,
    ) -> dict:
        require(time.monotonic() < self.deadline, "provision_budget_exhausted")
        url = self.endpoint + path + ("&" if "?" in path else "?") + "api-version=v1"
        features = features or (SKILL_FEATURES if path.startswith("/skills") else AGENT_FEATURES)
        command = ["az", "rest", "--method", method, "--url", url, "--resource", "https://ai.azure.com",
                   "--only-show-errors", "--output", "json", "--headers", "Foundry-Features=" + features]
        with tempfile.TemporaryDirectory(prefix="jarvis-pi-") as directory:
            if body is not None:
                file = Path(directory) / "body.json"
                file.write_text(canonical(body), encoding="utf-8")
                file.chmod(0o600)
                command += ["Content-Type=" + content_type, "--body", "@" + str(file)]
            result = subprocess.run(command, capture_output=True, check=False, timeout=60)
        if result.returncode != 0:
            # Never echo stderr as is: it can quote the request body, which holds the MCP credential.
            raise Blocked(f"foundry_{method.lower()}_failed:{path.split('?')[0]}:{classify(result.stderr)}"
                          + describe_error(result.stderr))
        return json.loads(result.stdout) if result.stdout.strip() else {}


def arm_request(method: str, path: str, body: dict | None = None) -> dict:
    """An Azure Resource Manager call as the deployment identity (project connections live there)."""
    url = f"{ARM}{path}?api-version={CONNECTIONS_API}"
    command = ["az", "rest", "--method", method, "--url", url, "--resource", ARM, "--only-show-errors", "--output", "json"]
    if body is not None:
        # The body carries the MCP secret, so it goes on the command line of this short-lived call rather than into a file
        # (the job's runner is ephemeral and single-tenant, and the secret is also given to `az containerapp secret set`).
        command += ["--headers", "Content-Type=application/json", "--body", canonical(body)]
    result = subprocess.run(command, capture_output=True, check=False, timeout=60)
    if result.returncode != 0:
        raise Blocked(f"arm_{method.lower()}_failed:{path.rsplit('/', 1)[-1]}:{classify(result.stderr)}" + describe_error(result.stderr))
    return json.loads(result.stdout) if result.stdout.strip() else {}


def classify(stderr: bytes) -> str:
    text = stderr[:4096].decode("utf-8", "replace")
    if "ResourceNotFound" in text or "NotFound" in text:
        return "not_found"
    for label in ("Bad Request", "Unauthorized", "Forbidden", "Not Found", "Conflict", "Too Many Requests"):
        if label in text:
            return label.lower().replace(" ", "_")
    return "error"


def sanitize(text: str, limit: int = 300) -> str:
    """Make provider text safe to print: no credentials, identifiers, long opaque values or quoted payloads."""
    for secret in REDACT:
        if secret:
            text = text.replace(secret, "[redacted]")
    text = re.sub(r"(?i)bearer\s+\S+", "[redacted]", text)
    text = re.sub(r"\bjp\.[A-Za-z0-9_-]+", "[redacted]", text)
    text = re.sub(r"\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_.-]+", "[redacted]", text)
    text = re.sub(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", "[id]", text)
    text = re.sub(r"https://[^\s\"']+", "[url]", text)
    text = re.sub(r"[A-Za-z0-9+/_=-]{32,}", "[redacted]", text)
    # A long quoted string is most likely the request body or instructions echoed back.
    text = re.sub(r"(['\"])[^'\"]{60,}\1", "[quoted text omitted]", text)
    text = " ".join(text.split())
    return text[:limit]


def describe_error(stderr: bytes) -> str:
    """Foundry's error code, param and message from an az rest failure, sanitized; empty when it has none."""
    text = stderr[:16384].decode("utf-8", "replace")
    fields: dict[str, str] = {}
    start, end = text.find("{"), text.rfind("}")
    if 0 <= start < end:
        try:
            payload = json.loads(text[start:end + 1])
            error = payload.get("error", payload) if isinstance(payload, dict) else {}
            if isinstance(error, dict):
                fields = {key: error[key] for key in ("code", "param", "type", "message") if isinstance(error.get(key), (str, int))}
        except ValueError:
            pass
    if not fields:
        for key in ("code", "param", "message"):
            match = re.search(r'"%s"\s*:\s*"([^"]{1,300})"' % key, text)
            if match:
                fields[key] = match[1]
    parts = []
    for key, limit in (("code", 64), ("type", 64), ("param", 100), ("message", 300)):
        if key in fields:
            parts.append(f"{key}={sanitize(str(fields[key]), limit)}")
    return (" [" + "; ".join(parts) + "]") if parts else ""


def shell(*command: str) -> str:
    result = subprocess.run(command, capture_output=True, text=True, check=False, timeout=180)
    require(result.returncode == 0, "az_command_failed:" + " ".join(command[:3]))
    return result.stdout


def backend_secret(app: str, group: str, subscription: str) -> str | None:
    listing = json.loads(shell("az", "containerapp", "secret", "list", "--name", app, "--resource-group", group,
                               "--subscription", subscription, "--show-values", "--only-show-errors", "--output", "json"))
    for item in listing:
        if item.get("name") == SECRET_NAME and isinstance(item.get("value"), str):
            return item["value"]
    return None


def configure_backend(app: str, group: str, subscription: str, agent_name: str, github_token: str | None = None,
                      azure: tuple[str, str] | None = None) -> str:
    """Return the MCP secret, creating it once. The backend gets it as a Container App secret, never as plain text.

    The owner's GitHub token goes the same way, as a second secret, and is removed again when the owner withdraws it.

    The value is never printed: az output and errors are not echoed anywhere in this script.
    """
    secret = backend_secret(app, group, subscription)
    created = secret is None
    if secret is None:
        # An infrastructure deployment drops the Container App secret. A fresh one is generated and the project connection
        # below is updated to match; the agent version does not change because it only names the connection.
        secret = secrets.token_urlsafe(48)
    env = json.loads(shell("az", "containerapp", "show", "--name", app, "--resource-group", group, "--subscription", subscription,
                           "--query", "properties.template.containers[0].env", "--only-show-errors", "--output", "json"))
    current = {item["name"]: item.get("secretRef") or item.get("value") for item in env}
    if created:
        shell("az", "containerapp", "secret", "set", "--name", app, "--resource-group", group, "--subscription", subscription,
              "--secrets", f"{SECRET_NAME}={secret}", "--only-show-errors", "--output", "none")
    # A fingerprint of the token (not the token) tells whether the backend already has this one.
    github_fp = sha256(github_token)[:16] if github_token else ""
    github_changed = current.get("JARVIS_PI_GITHUB_FP", "") != github_fp
    if github_changed and github_token:
        shell("az", "containerapp", "secret", "set", "--name", app, "--resource-group", group, "--subscription", subscription,
              "--secrets", f"{GITHUB_SECRET_NAME}={github_token}", "--only-show-errors", "--output", "none")
    # The settings this script owns; anything of these the owner has withdrawn is removed again.
    set_vars = {"JARVIS_PI_AGENT_NAME": agent_name, "JARVIS_PI_MCP_SECRET": f"secretref:{SECRET_NAME}"}
    if github_token:
        set_vars.update({"JARVIS_PI_GITHUB_TOKEN": f"secretref:{GITHUB_SECRET_NAME}", "JARVIS_PI_GITHUB_FP": github_fp})
    if azure:
        set_vars.update({"JARVIS_PI_AZURE_MCP_URL": azure[0], "JARVIS_PI_AZURE_MCP_CLIENT_ID": azure[1]})
    withdrawn = [key for key in MANAGED_OPTIONAL_ENV if key in current and key not in set_vars]
    current_plain = {key: (f"secretref:{value}" if key in ("JARVIS_PI_MCP_SECRET", "JARVIS_PI_GITHUB_TOKEN") and value else value) for key, value in current.items()}
    if created or github_changed or withdrawn or any(current_plain.get(key) != value for key, value in set_vars.items()):
        command = ["az", "containerapp", "update", "--name", app, "--resource-group", group, "--subscription", subscription,
                   "--set-env-vars", *[f"{key}={value}" for key, value in set_vars.items()]]
        if withdrawn:
            command += ["--remove-env-vars", *withdrawn]
        shell(*command, "--only-show-errors", "--output", "none")
        wait_ready(app, group, subscription)
        if not github_token and github_changed:
            listing = json.loads(shell("az", "containerapp", "secret", "list", "--name", app, "--resource-group", group, "--subscription",
                                       subscription, "--only-show-errors", "--output", "json"))
            if any(item.get("name") == GITHUB_SECRET_NAME for item in listing):
                shell("az", "containerapp", "secret", "remove", "--name", app, "--resource-group", group, "--subscription", subscription,
                      "--secret-names", GITHUB_SECRET_NAME, "--only-show-errors", "--output", "none")
    return secret


def wait_ready(app: str, group: str, subscription: str) -> str:
    for _ in range(40):
        state = json.loads(shell("az", "containerapp", "show", "--name", app, "--resource-group", group, "--subscription",
                                 subscription, "--query", "{latest:properties.latestRevisionName,ready:properties.latestReadyRevisionName}",
                                 "--only-show-errors", "--output", "json"))
        if state["latest"] and state["latest"] == state["ready"]:
            return state["latest"]
        time.sleep(15)
    raise Blocked("backend_not_ready")


def configure_voice_backend(
    app: str,
    group: str,
    subscription: str,
    voice_deployment_name: str,
    startup_greeting: bool,
    transcription_deployment_name: str = "MAI-Transcribe-2-Streaming",
) -> str:
    require(voice_deployment_name == "gpt-realtime-2.1", "voice_deployment_name_invalid")
    require(transcription_deployment_name == "MAI-Transcribe-2-Streaming", "voice_transcription_deployment_invalid")
    require(type(startup_greeting) is bool, "voice_startup_greeting_invalid")
    env = json.loads(shell("az", "containerapp", "show", "--name", app, "--resource-group", group, "--subscription", subscription,
                           "--query", "properties.template.containers[0].env", "--only-show-errors", "--output", "json"))
    current = {item["name"]: item.get("value") for item in (env or [])}
    desired = {
        "JARVIS_VOICE_DEPLOYMENT_NAME": voice_deployment_name,
        "JARVIS_VOICE_TRANSCRIPTION_MODEL": transcription_deployment_name,
        "JARVIS_VOICE_STARTUP_GREETING": "true" if startup_greeting else "false",
    }
    obsolete = [key for key in OBSOLETE_VOICE_ENV if key in current]
    if obsolete or any(current.get(key) != value for key, value in desired.items()):
        command = [
            "az", "containerapp", "update", "--name", app, "--resource-group", group, "--subscription", subscription,
            "--set-env-vars", *[f"{key}={value}" for key, value in desired.items()],
        ]
        if obsolete:
            command += ["--remove-env-vars", *obsolete]
        shell(*command, "--only-show-errors", "--output", "none")
    return wait_ready(app, group, subscription)


def arm_deployment_request(method: str, account: str, name: str, group: str, subscription: str) -> dict | None:
    require(method == "GET", "arm_deployment_method_unsupported")
    path = (
        f"/subscriptions/{subscription}/resourceGroups/{group}/providers/"
        f"Microsoft.CognitiveServices/accounts/{account}/deployments/{quote(name, safe='')}"
    )
    url = f"{ARM}{path}?api-version={DEPLOYMENTS_API}"
    result = subprocess.run(
        [
            "az", "rest", "--method", method, "--url", url, "--resource", ARM,
            "--only-show-errors", "--output", "json",
        ],
        capture_output=True,
        check=False,
        timeout=60,
    )
    if result.returncode != 0:
        if classify(result.stderr) == "not_found":
            return None
        raise Blocked(
            f"arm_{method.lower()}_failed:{name}:{classify(result.stderr)}" + describe_error(result.stderr),
        )
    return json.loads(result.stdout) if result.stdout.strip() else {}


def ensure_skills(azure: Az, skills: list[dict], existing_fingerprint_matches: bool, versions: dict[str, str]) -> None:
    for skill in skills:
        if existing_fingerprint_matches and skill["name"] in versions:
            skill["version"] = versions[skill["name"]]
            continue
        created = azure.rest("POST", f"/skills/{skill['name']}/versions", {
            "inline_content": {"description": skill["description"], "instructions": skill["instructions"]},
        })
        version = as_version(created.get("version"))
        require(isinstance(version, str) and re.fullmatch(r"[A-Za-z0-9._-]{1,64}", version) is not None, "skill_version_invalid")
        skill["version"] = version


def as_version(value: object) -> object:
    """Foundry returns versions as strings or integers."""
    return str(value) if isinstance(value, int) and not isinstance(value, bool) else value


def current_state(azure: Az, name: str, features: str | None = None) -> dict | None:
    options = {} if features is None else {"features": features}
    try:
        agent = azure.rest("GET", f"/agents/{name}", **options)
    except Blocked as error:
        if ":not_found" in str(error):
            return None
        raise
    rules = ((agent.get("agent_endpoint") or {}).get("version_selector") or {}).get("version_selection_rules") or []
    pinned = rules[0].get("agent_version") if rules and isinstance(rules[0], dict) else None
    if not pinned:
        return {"pinned": None, "metadata": {}, "skills": {}}
    version = azure.rest("GET", f"/agents/{name}/versions/{pinned}", **options)
    skills = {item["name"]: item["version"] for item in (version.get("definition") or {}).get("skills") or []
              if isinstance(item, dict) and "name" in item and "version" in item}
    return {"pinned": pinned, "metadata": version.get("metadata") or {}, "skills": skills, "status": version.get("status")}


def pin(azure: Az, name: str, version: str, features: str | None = None) -> None:
    selector = {"version_selection_rules": [{"type": "FixedRatio", "agent_version": version, "traffic_percentage": 100}]}
    options = {} if features is None else {"features": features}
    azure.rest(
        "PATCH", f"/agents/{name}", {"agent_endpoint": {"version_selector": selector}},
        content_type="application/merge-patch+json", **options,
    )


def wait_active(azure: Az, name: str, version: str, features: str | None = None) -> dict:
    options = {} if features is None else {"features": features}
    for _ in range(60):
        readback = azure.rest("GET", f"/agents/{name}/versions/{version}", **options)
        if readback.get("status") == "active":
            return readback
        require(readback.get("status") == "creating", "agent_version_not_active")
        time.sleep(5)
    raise Blocked("agent_activation_timeout")


def upsert_connection(project_id: str, name: str, properties: dict, marker: dict, compare: list[str]) -> bool:
    """Create or update a project connection. True when it was written; an identical one is left alone."""
    path = f"{project_id}/connections/{name}"
    try:
        current = arm_request("GET", path).get("properties") or {}
        if all(current.get(key) == properties[key] for key in compare) and \
                all((current.get("metadata") or {}).get(k) == v for k, v in marker.items()):
            return False
    except Blocked as error:
        if ":not_found" not in str(error):
            raise
    arm_request("PUT", path, {"properties": {**properties, "metadata": marker}})
    return True


def ensure_connection(project_id: str, spec: dict, server_url: str, secret: str) -> bool:
    """Create or update the project connection that injects the Jarvis MCP secret. True when it was written."""
    return upsert_connection(project_id, spec["mcp"]["connection"], {
        "category": "CustomKeys", "authType": "CustomKeys", "target": server_url, "isSharedToAll": False,
        "credentials": {"keys": {"Authorization": f"Bearer jp.{secret}"}}},
        {"jarvis_secret_sha256": sha256(secret), "jarvis_purpose": "pi-mcp"}, ["target"])


def resolve_azure(args: argparse.Namespace) -> tuple[tuple[str, str] | None, str]:
    """The Azure MCP server's URL and Entra client ID, or None, with a plain-words status."""
    url = (getattr(args, "azure_mcp_url", "") or "").strip()
    client = (getattr(args, "azure_mcp_client_id", "") or "").strip()
    if not url or not client:
        return None, "not attached: the Azure MCP container is not deployed (needs the JARVIS_AZURE_MCP_CLIENT_ID variable and a deploy)"
    require(url.startswith("https://") and UUID_PATTERN.fullmatch(client) is not None, "azure_mcp_input_invalid")
    return (url.rstrip("/"), client), "attached"


def resolve_github(spec: dict) -> tuple[str | None, str]:
    """The owner's GitHub token, or None, with a plain-words status."""
    env = spec["github"]["tokenEnv"]
    token = os.environ.get(env, "").strip()
    if not token:
        return None, f"not attached: the owner has not provided the {env} secret"
    # Only a fine-grained token can be limited to chosen repositories and permissions; a classic token reaches everything.
    require(GITHUB_TOKEN_PATTERN.fullmatch(token) is not None, "github_token_not_fine_grained")
    REDACT.append(token)
    return token, "attached"


def remove_connection(project_id: str, name: str) -> None:
    """Delete a project connection that no longer has a purpose (its key was readable by project members). Absent is fine."""
    try:
        arm_request("DELETE", f"{project_id}/connections/{name}")
    except Blocked as error:
        if ":not_found" not in str(error):
            raise


def builtins_match(tools: list[dict]) -> bool:
    # A missing override inherits the disabled default, including for newly added capabilities.
    toolsets = [tool for tool in tools if tool.get("type") == "microsoft_copilot_toolset_preview"]
    if len(toolsets) != 1 or (toolsets[0].get("default_config") or {}).get("enabled") is not False:
        return False
    if any(tool.get("type") not in {"microsoft_copilot_toolset_preview", "mcp"} for tool in tools):
        return False
    return not any(config.get("enabled") for config in toolsets[0].get("configs") or [])


def verify(
    readback: dict,
    spec: dict,
    *,
    expected_model: str | None = None,
    expected_reasoning_effort: str | None = None,
) -> None:
    """Fail on drift in what code owns and confirm carried-forward model/reasoning settings match."""
    definition = readback.get("definition") or {}
    require(definition.get("harness") == {"type": "microsoft_copilot_preview"}, "readback_harness_mismatch")
    target_model = spec["model"] if expected_model is None else expected_model
    target_effort = spec["reasoningEffort"] if expected_reasoning_effort is None else expected_reasoning_effort
    require(definition.get("model") == target_model, "readback_model_mismatch")
    require((definition.get("reasoning") or {}).get("effort") == target_effort, "readback_reasoning_mismatch")
    tools = definition.get("tools") or []
    require(builtins_match(tools), "readback_builtins_mismatch")
    mcp = {tool.get("server_label"): tool for tool in tools if tool.get("type") == "mcp"}
    wanted = {spec["mcp"]["serverLabel"]: spec["mcp"]["connection"]}
    require(len([tool for tool in tools if tool.get("type") == "mcp"]) == len(wanted) and set(mcp) == set(wanted), "readback_mcp_mismatch")
    for label, connection in wanted.items():
        require(mcp[label].get("require_approval") == "never", "readback_mcp_mismatch")
        require(mcp[label].get("project_connection_id") == connection and not mcp[label].get("headers"), "readback_mcp_connection_mismatch")


def verify_voice_deployment(deployment: dict | None, spec: dict) -> None:
    require(deployment is not None and deployment.get("name") == spec["deploymentName"], "voice_deployment_missing")
    properties = deployment.get("properties") or {}
    model = properties.get("model") or {}
    sku = deployment.get("sku") or {}
    require(properties.get("provisioningState") == "Succeeded", "voice_deployment_not_active")
    expected_format = spec.get("modelFormat", "OpenAI")
    require(
        model.get("format") == expected_format
        and model.get("name") == spec["model"]
        and model.get("version") == spec["modelVersion"],
        "voice_deployment_model_mismatch",
    )
    require(
        sku.get("name") == spec["sku"] and sku.get("capacity") == spec["capacity"],
        "voice_deployment_sku_mismatch",
    )


_UNSET = object()


def effective_version(azure: Az, name: str, features: str | None, unknown_code: str) -> tuple[str, bool] | None:
    """The version that serves traffic and whether a pin rule selects it: a single 100% FixedRatio pin rule selects a
    specific version (or @latest resolved from versions.latest as unpinned), and empty/absent routing selects latest.
    Ambiguous, split, non-100%, or unknown routing shapes fail closed. None when the agent is absent."""
    options = {} if features is None else {"features": features}
    try:
        agent = azure.rest("GET", f"/agents/{name}", **options)
    except Blocked as error:
        if ":not_found" in str(error):
            return None
        raise
    require(isinstance(agent, dict), unknown_code)
    agent_endpoint = agent.get("agent_endpoint")
    require(agent_endpoint is None or isinstance(agent_endpoint, dict), unknown_code)
    version_selector = agent_endpoint.get("version_selector") if isinstance(agent_endpoint, dict) else None
    require(version_selector is None or isinstance(version_selector, dict), unknown_code)
    if isinstance(version_selector, dict):
        require(set(version_selector).issubset({"version_selection_rules"}), unknown_code)
    rules = version_selector.get("version_selection_rules") if isinstance(version_selector, dict) else None
    require(rules is None or isinstance(rules, list), unknown_code)

    def resolve_latest() -> str:
        versions_obj = agent.get("versions")
        require(isinstance(versions_obj, dict), unknown_code)
        latest = versions_obj.get("latest")
        resolved = as_version(latest.get("version") if isinstance(latest, dict) else latest)
        require(
            isinstance(resolved, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", resolved) is not None,
            unknown_code,
        )
        return resolved

    if rules:
        require(len(rules) == 1 and isinstance(rules[0], dict), unknown_code)
        rule = rules[0]
        require(rule.get("type") == "FixedRatio", unknown_code)
        pct = rule.get("traffic_percentage")
        require(not isinstance(pct, bool) and isinstance(pct, (int, float)) and pct == 100, unknown_code)
        target = as_version(rule.get("agent_version"))
        if target == "@latest":
            return resolve_latest(), False
        require(
            isinstance(target, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", target) is not None,
            unknown_code,
        )
        return target, True

    return resolve_latest(), False


def effective_state(azure: Az, name: str) -> dict | None:
    """What the serving version of the main agent holds. None when the agent does not exist yet."""
    found = effective_version(azure, name, None, "agent_version_unknown")
    if found is None:
        return None
    version, pinned = found
    readback = azure.rest("GET", f"/agents/{name}/versions/{version}")
    definition = readback.get("definition") or {}
    skills = {item["name"]: item["version"] for item in definition.get("skills") or []
              if isinstance(item, dict) and "name" in item and "version" in item}
    reasoning = definition.get("reasoning") if isinstance(definition.get("reasoning"), dict) else {}
    raw_metadata = readback.get("metadata")
    metadata = dict(raw_metadata) if isinstance(raw_metadata, dict) else {}
    raw_description = readback.get("description")
    description = raw_description if isinstance(raw_description, str) else None
    return {
        "version": version,
        "pinned": pinned,
        "readback": readback,
        "metadata": metadata,
        "description": description,
        "skills": skills,
        "status": readback.get("status"),
        "instructions": definition.get("instructions"),
        "model": definition.get("model"),
        "reasoning_effort": reasoning.get("effort"),
    }


def require_effective(
    azure: Az,
    name: str,
    version: str | None,
    instructions: str | None,
    model: str | None = None,
    reasoning_effort: str | None = None,
    *,
    description: object = _UNSET,
    metadata: object = _UNSET,
) -> None:
    """Fail unless the serving version is still the one this run read (None: the agent still does not exist).

    Dan can save a portal edit or change PI's model/reasoning via /settings/pi while Deploy runs;
    publishing or pinning from a stale read would put the old live settings back.
    """
    now = effective_state(azure, name)
    if version is None:
        require(now is None, "agent_changed_during_deploy")
    else:
        require(
            now is not None
            and now["version"] == version
            and now["instructions"] == instructions
            and (model is None or now["model"] == model)
            and (reasoning_effort is None or now["reasoning_effort"] == reasoning_effort)
            and (description is _UNSET or now["description"] == description)
            and (metadata is _UNSET or now["metadata"] == metadata),
            "agent_changed_during_deploy",
        )


def verify_voice_readiness(
    spec: dict,
    account: str,
    group: str,
    subscription: str,
) -> dict:
    """Verify that the GA GPT-Realtime 2.1 and MAI-Transcribe-2-Streaming deployments provisioned by infra/main.bicep are active.

    Never creates or deletes Azure deployments or legacy Foundry voice agents.
    """
    verify_voice_deployment(
        arm_deployment_request("GET", account, spec["deploymentName"], group, subscription),
        spec,
    )
    transcription = spec["transcriptionDeployment"]
    verify_voice_deployment(
        arm_deployment_request("GET", account, transcription["deploymentName"], group, subscription),
        transcription,
    )
    return {
        "deployment": spec["deploymentName"],
        "model": spec["model"],
        "modelVersion": spec["modelVersion"],
        "sku": spec["sku"],
        "capacity": spec["capacity"],
        "transcriptionDeployment": transcription["deploymentName"],
        "transcriptionModelVersion": transcription["modelVersion"],
        "startupGreeting": spec["backendStartupGreeting"],
    }


def provision(args: argparse.Namespace) -> dict:
    spec = load_spec()
    voice_spec = load_voice_spec()
    name = spec["agentName"]
    skills = [parse_skill(skill) for skill in spec["skills"]]
    experiment = getattr(args, "experiment", "none") or "none"
    spec, skills = apply_experiment(spec, skills, experiment)
    azure_mcp, azure_status = resolve_azure(args)
    github_token, github_status = resolve_github(spec)
    foundry = Az(args.project_endpoint)
    state = effective_state(foundry, name)
    secret = configure_backend(args.backend_app, args.resource_group, args.subscription, name, github_token, azure_mcp)
    REDACT.append(secret)
    server_url = f"https://{args.backend_fqdn}{spec['mcp']['path']}"
    project_id = (f"/subscriptions/{args.subscription}/resourceGroups/{args.resource_group}/providers/"
                  f"Microsoft.CognitiveServices/accounts/{args.foundry_account}/projects/{args.foundry_project}")
    connection_written = ensure_connection(project_id, spec, server_url, secret)
    # GitHub and Azure used to be harness tools with their own connections (one held the token, the other needed the project's
    # identity); the backend reaches both now, so those connections have no purpose left.
    for legacy in (spec["github"]["legacyConnection"], spec["azure"]["legacyConnection"]):
        remove_connection(project_id, legacy)
    wanted = fingerprint(spec, server_url, skills)
    unchanged = bool(state and state["metadata"].get(FINGERPRINT_KEY) == wanted and state.get("status") == "active"
                     and builtins_match(state["readback"]["definition"].get("tools") or []))
    ensure_skills(foundry, skills, unchanged, state["skills"] if state else {})
    result = {"agent": name, "connection": spec["mcp"]["connection"], "connectionWritten": connection_written,
              "skills": {s["name"]: s["version"] for s in skills}, "reach": {"github": github_status, "azure": azure_status},
              "experiment": experiment}
    if unchanged:
        version = state["version"]
        created = False
        if not state["pinned"]:
            # An unpinned version serves as the latest, and an earlier run can have died between the POST and the pin.
            # Verify it and pin it, so a version is never left serving without having been checked.
            live_model = state["model"]
            live_effort = state["reasoning_effort"]
            require(
                isinstance(live_model, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", live_model) is not None,
                "agent_model_unreadable",
            )
            require(live_effort in VALID_REASONING_EFFORTS, "agent_reasoning_unreadable")
            verify(
                state["readback"],
                spec,
                expected_model=live_model,
                expected_reasoning_effort=live_effort,
            )
            require_effective(foundry, name, version, state["instructions"], live_model, live_effort)
            pin(foundry, name, version)
    else:
        if state is None:
            instructions = instructions_text()
            model = spec["model"]
            reasoning_effort = spec["reasoningEffort"]
        else:
            # Foundry owns the live instructions, model and reasoning effort: carry forward what serves traffic now.
            instructions = state["instructions"]
            require(isinstance(instructions, str), "agent_instructions_unreadable")
            model = state["model"]
            require(
                isinstance(model, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", model) is not None,
                "agent_model_unreadable",
            )
            reasoning_effort = state["reasoning_effort"]
            require(reasoning_effort in VALID_REASONING_EFFORTS, "agent_reasoning_unreadable")
        definition = build_definition(
            spec,
            instructions,
            server_url,
            skills,
            model=model,
            reasoning_effort=reasoning_effort,
        )
        metadata = {**(state["metadata"] if state else {}), FINGERPRINT_KEY: wanted}
        description = state["description"] if state else None
        require_effective(
            foundry,
            name,
            state["version"] if state else None,
            state["instructions"] if state else None,
            state["model"] if state else None,
            state["reasoning_effort"] if state else None,
            description=state["description"] if state else _UNSET,
            metadata=state["metadata"] if state else _UNSET,
        )
        payload = {"metadata": metadata, "definition": definition}
        if description is not None:
            payload["description"] = description
        # Versions-first: this creates the agent when it does not exist yet, so there is no separate POST /agents.
        version = as_version(foundry.rest("POST", f"/agents/{name}/versions", payload).get("version"))
        require(
            isinstance(version, str)
            and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", version) is not None,
            "agent_version_unknown",
        )
        verify(
            wait_active(foundry, name, version),
            spec,
            expected_model=model,
            expected_reasoning_effort=reasoning_effort,
        )
        # Without a pin rule the new version is now the latest; with one, the pinned version must be the one carried forward.
        serving = state["version"] if state and state["pinned"] else version
        require_effective(
            foundry,
            name,
            serving,
            instructions,
            model,
            reasoning_effort,
            description=description,
            metadata=state["metadata"] if state and state["pinned"] else _UNSET,
        )
        pin(foundry, name, version)
        created = True
    voice = verify_voice_readiness(
        voice_spec,
        args.foundry_account,
        args.resource_group,
        args.subscription,
    )
    backend_revision = configure_voice_backend(
        args.backend_app,
        args.resource_group,
        args.subscription,
        voice_spec["deploymentName"],
        voice_spec["backendStartupGreeting"],
        voice_spec["transcriptionDeployment"]["deploymentName"],
    )
    return {
        **result,
        "version": version,
        "created": created,
        "voiceDeployment": voice,
        "backendRevision": backend_revision,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project-endpoint", required=True)
    parser.add_argument("--foundry-account", required=True)
    parser.add_argument("--foundry-project", required=True)
    parser.add_argument("--backend-fqdn", required=True)
    parser.add_argument("--backend-app", required=True)
    parser.add_argument("--resource-group", required=True)
    parser.add_argument("--subscription", required=True)
    parser.add_argument("--azure-mcp-url", default="")
    parser.add_argument("--azure-mcp-client-id", default="")
    parser.add_argument("--experiment", default="none", choices=EXPERIMENTS)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args(argv)
    try:
        result = provision(args)
    except Blocked as error:
        print(f"::error::PI provisioning stopped: {error}", file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
        print("::error::PI provisioning stopped: unexpected_failure", file=sys.stderr)
        return 1
    args.output.write_text(json.dumps(result) + "\n", encoding="utf-8")
    print("pi_agent_ready " + json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
