#!/usr/bin/env python3
"""Print the opt-in GPT-Live trial pair that ordinary Bicep deployments carry forward.

The running backend app is the only owner of the pair: it is an explicit, owner-made production
setting that Bicep does not create. The output is `{}` (trial off, nothing to carry) or both
deployment names, never one. Values are deployment names, not secrets, but they are not printed
on failure either.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

DEPLOYMENT_ENV = "JARVIS_LIVE_TRIAL_DEPLOYMENT"
BACKEND_ENV = "JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT"
LIVE_ENV = {DEPLOYMENT_ENV, BACKEND_ENV}
# Mirrors the backend's own validation in apps/backend/src/config.ts, so a pair it would refuse is never re-applied.
NAME_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
REALTIME_DEPLOYMENT = "gpt-realtime-2.1"


class InvalidConfiguration(ValueError):
    pass


def one(items: list[dict], name: str) -> str:
    matches = [item for item in items if item.get("name") == name]
    if len(matches) > 1:
        raise InvalidConfiguration("live_trial_duplicate")
    if not matches:
        return ""
    value = matches[0].get("value")
    if not isinstance(value, str):
        raise InvalidConfiguration("live_trial_value_invalid")
    return value.strip()


def configuration(backends: object) -> dict[str, str]:
    if not isinstance(backends, list) or len(backends) > 1:
        raise InvalidConfiguration("backend_identity_invalid")
    if not backends:
        return {}
    candidate = backends[0].get("live") if isinstance(backends[0], dict) else None
    if not isinstance(candidate, list) or any(
        not isinstance(item, dict) or item.get("name") not in LIVE_ENV for item in candidate
    ):
        raise InvalidConfiguration("live_trial_environment_invalid")
    deployment = one(candidate, DEPLOYMENT_ENV)
    backend_deployment = one(candidate, BACKEND_ENV)
    if bool(deployment) != bool(backend_deployment):
        raise InvalidConfiguration("live_trial_incomplete")
    if not deployment:
        return {}
    for value in (deployment, backend_deployment):
        if not NAME_PATTERN.fullmatch(value) or value == REALTIME_DEPLOYMENT:
            raise InvalidConfiguration("live_trial_name_invalid")
    return {"deployment": deployment, "backendDeployment": backend_deployment}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--backends", type=Path, required=True)
    args = parser.parse_args()
    try:
        values = configuration(json.loads(args.backends.read_text(encoding="utf-8")))
    except (InvalidConfiguration, OSError, ValueError, KeyError, TypeError):
        print(
            "::error::The existing Live trial settings are incomplete or invalid. "
            "Set both JARVIS_LIVE_TRIAL_DEPLOYMENT and JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT "
            "to valid deployment names other than the Realtime one, or remove both, then rerun Deploy.",
            file=sys.stderr,
        )
        return 1
    print(json.dumps(values, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
