"""Shared, conservative impact selection for qualification and production inputs."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess

PARTS = ("infra", "backend", "web", "agent")
CHECKS = ("web", "backend", "vault-mirror", "database", "foundry", "runner", "jarvis-agent",
          "infra", "python", "ios")
NODE_CHECKS = {"web", "backend", "vault-mirror", "database", "foundry"}
PI_AGENT_FILES = {".github/scripts/provision_pi_agent.py"}


def git(*args: str) -> str:
    result = subprocess.run(["git", *args], capture_output=True, check=False, timeout=60)
    if result.returncode:
        raise RuntimeError("Git input lookup failed")
    return result.stdout.decode("utf-8").strip()


def is_documentation(path: str) -> bool:
    # The retired root mockup and agent skills (.agents) are not production either.
    return (path == "idea.proactive.html" or path.endswith(".md")
            or path.startswith(("docs/", ".agents/")))


def deploy_parts(path: str) -> set[str]:
    """Production parts a path feeds. A path this function does not know feeds none."""
    if path.startswith(("apps/ios/", "apps/windows/")):
        return set()
    # These Markdown/JSON files really enter the backend image.
    if path in {"docs/features.md", "agents/jarvis/identity-contract.json"}:
        return {"backend"} | ({"agent"} if path.startswith("agents/") else set())
    # The backend Dockerfile copies PI's voice instructions and skills into the image.
    if path == "agents/pi/voice-instructions.md" or (
            path.startswith("agents/pi/skills/") and path.endswith("/SKILL.md")):
        return {"backend"}
    if is_documentation(path):
        return set()
    if path.startswith("infra/"):
        return {"infra"}
    # The mirror image is built during infrastructure deployment.
    if path.startswith("apps/vault-mirror/"):
        return {"infra"}
    if path == "apps/backend/package.json":
        return {"backend", "infra"}
    if path == "apps/web/package.json":
        return {"web", "backend", "infra"}
    if path == ".dockerignore":
        return {"backend", "infra"}
    if path.startswith("apps/backend/") or path.startswith("db/"):
        return {"backend"}
    if path.startswith("packages/contracts/"):
        return {"backend", "web", "infra"}
    if path in {"package.json", "package-lock.json", "tsconfig.base.json"}:
        return {"backend", "web", "infra"}
    if path == ".nvmrc":
        return {"backend", "web"}
    if path.startswith("apps/web/"):
        return {"web"}
    if path.startswith("agents/jarvis/"):
        return {"agent"}
    # The rest of the PI agent definition and skills are read by the Deploy PI job, not baked into an image.
    if path.startswith("agents/pi/"):
        return set()
    if path in {".github/scripts/backend_log_preflight.py", ".github/scripts/backend_log_probe_parameters.py",
                ".github/scripts/backend_log_sources.py", ".github/scripts/pi_backend_configuration.py",
                ".github/scripts/live_trial_configuration.py"}:
        return {"infra"}
    if path == ".github/scripts/deploy_bicep.sh":
        return {"infra", "backend"}
    # Everything else (the other workflows and scripts, runner, iOS, Windows, tooling files)
    # is not a production input; Deploy's own trigger list decides when its machinery runs.
    return set()


def pi_agent_inputs_changed(base: str, head: str) -> bool:
    """True when a file the PI agent job itself reads, or that job's definition, changed."""
    changed = git("diff", "--name-only", "--no-renames", base, head).splitlines()
    if any(path.startswith("agents/pi/") or path in PI_AGENT_FILES for path in changed):
        return True
    if ".github/workflows/deploy.yml" not in changed:
        return False
    try:
        before = job_sections(git("show", f"{base}:.github/workflows/deploy.yml")).get("pi-agent")
    except (RuntimeError, ValueError):
        return True
    return before is None or before != job_sections(
        git("show", f"{head}:.github/workflows/deploy.yml")).get("pi-agent")


def checks_for(path: str) -> set[str]:
    if path.startswith("apps/ios/"):
        return {"ios"}
    if path == "docs/features.md" or path.startswith("agents/pi/"):
        return {"backend"}
    if is_documentation(path):
        return set()
    if path.startswith("apps/web/"):
        return {"web", "backend"} if path.endswith("/package.json") else {"web"}
    if path.startswith("apps/vault-mirror/"):
        # The backend's folder rename guard keeps a copy of the mirror's path rule and tests it against this folder.
        return {"vault-mirror", "backend"} if path.startswith("apps/vault-mirror/src/engine/") else {"vault-mirror"}
    if path.startswith(("apps/backend/", "db/")):
        return {"backend", "database", "foundry", "web", "jarvis-agent", "runner", "python"}
    if path.startswith("packages/contracts/") or path in {
        "package.json", "package-lock.json", "tsconfig.base.json", ".nvmrc", ".dockerignore",
    }:
        return NODE_CHECKS | {"jarvis-agent"}
    if path.startswith("agents/jarvis/"):
        return {"jarvis-agent", "python", "backend", "foundry"}
    if path.startswith("runner/"):
        return {"runner", "python", "backend", "database"}
    if path.startswith("pc-bridge/"):
        return {"backend"}
    # Folders that no iPhone or Watch target is built from still qualify every other consumer, but not the Mac build.
    # The app project reads nothing outside apps/ios (checked in project.yml), so only apps/ios, the CI workflow and
    # its scripts, and paths this function does not know (below) start it.
    if path.startswith(("infra/", "apps/windows/", "agents/")):
        return set(CHECKS) - {"ios"}
    # Workflow/planner/shared/unknown changes qualify all consumers. They do
    # not become application build inputs merely by living under .github.
    return set(CHECKS)


def selection(changed: list[str] | None) -> dict[str, bool]:
    selected = set(CHECKS) if changed is None else {"python"}
    for path in changed or []:
        selected |= checks_for(path)
    return {check: check in selected for check in CHECKS}


def require_results(results: dict, selected: dict[str, bool]) -> bool:
    return set(results) == set(selected) and all(
        results[key].get("result") == ("success" if needed else "skipped")
        for key, needed in selected.items()
    )


def split_workflow(source: str) -> tuple[str, dict[str, str]]:
    prefix, separator, jobs = source.partition("\njobs:\n")
    if not separator:
        raise ValueError("Deployment workflow has no jobs")
    sections = {}
    current = None
    for line in jobs.splitlines():
        if line.startswith("  ") and not line.startswith("   ") and line.endswith(":"):
            current = line.strip()[:-1]
            sections[current] = []
        if current is not None:
            sections[current].append(line)
    return prefix, {name: "\n".join(lines) for name, lines in sections.items()}


def job_sections(source: str) -> dict[str, str]:
    return split_workflow(source)[1]


def workflow_recipe(source: str, part: str) -> str:
    """Hash shared configuration and this component's job, not smoke/other jobs."""
    prefix, sections = split_workflow(source)
    if part not in sections:
        raise ValueError("Deployment workflow is missing a component")
    return prefix + "\n" + sections[part]


def fingerprints(head: str, configuration: str) -> dict[str, str]:
    records = git("ls-tree", "-r", head).splitlines()
    recipe = git("show", f"{head}:.github/workflows/deploy.yml")
    direct = {}
    for part in PARTS:
        inputs = [record for record in records if part in deploy_parts(record.split("\t", 1)[1])]
        direct[part] = hashlib.sha256(
            ("\n".join(inputs) + workflow_recipe(recipe, part) + configuration).encode()
        ).hexdigest()
    # Infrastructure can change URLs, identities and application configuration.
    return {part: hashlib.sha256((direct[part] + direct["infra"]).encode()).hexdigest()
            for part in PARTS}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="")
    args = parser.parse_args()
    changed = None
    if args.base:
        # Missing or rewritten bases retain full coverage.
        result = subprocess.run(["git", "merge-base", "--is-ancestor", args.base, "HEAD"],
                                capture_output=True, check=False, timeout=60)
        if result.returncode == 0:
            changed = git("diff", "--name-only", "--no-renames", args.base, "HEAD").splitlines()
    selected = selection(changed)
    Path("ci-selection.json").write_text(json.dumps(selected), encoding="utf-8")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        for key, value in selected.items():
            output.write(f"{key}={str(value).lower()}\n")
        output.write("selection=" + json.dumps(selected) + "\n")
    print("Required checks: " + ", ".join(key for key, value in selected.items() if value))


if __name__ == "__main__":
    main()
