"""Activate only the exact five-worker-qualified managed runtime."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

sys.path.insert(0, str(Path('.github/scripts').resolve()))
sys.path.insert(0, str(Path('runner/scripts').resolve()))
from release_state import api, artifact, validate_previous, valid_origin, valid_version, UPLOAD  # noqa: E402
from codex_models import (  # noqa: E402
    SANDBOX_CODEX_MODELS_BLOB,
    load_codex_models,
    publish_codex_models,
)


def az(*args):
    result = subprocess.run(['az', *args, '--subscription', os.environ['SUBSCRIPTION_ID'],
        '--only-show-errors', '--output', 'json'], capture_output=True, text=True, timeout=900)
    if result.returncode:
        raise RuntimeError('Azure operation failed: ' + ' '.join(args[:3]))
    return json.loads(result.stdout) if result.stdout.strip() else None


def accepted_backend(release: dict | None, source: str) -> dict:
    backend = (release or {}).get('components', {}).get('backend', {})
    # A script-only change may correctly reuse the same qualified backend image.
    # Require the exact release receipt, including its successful reuse checks.
    if (not release or release.get('accepted') is not True
            or release.get('source') != source or release.get('applied_head') != source
            or backend.get('state') not in {'applied', 'reused'}
            or not valid_version('backend', backend.get('version'))
            or not valid_origin(backend.get('origin')) or not valid_origin(backend.get('revision_origin'))):
        raise RuntimeError('Deploy and accept this exact backend revision before cutover')
    return backend


def cutover(root: Path):
    evidence = json.loads((root/'pool-canary.json').read_text())
    config = json.loads((root/'pool-config.json').read_text())
    outputs = json.loads((root/'infra.json').read_text())
    if (evidence.get('passed') is not True or evidence.get('cleanupPassed') is not True
            or evidence.get('overlappingWorkers') != 5 or len(evidence.get('sessions', [])) != 5
            or config['source'] != os.environ['GITHUB_SHA']):
        raise RuntimeError('Exact five-worker qualification is required before cutover')
    expected_digest = config.get('codexModelsDigest')
    if (not isinstance(expected_digest, str) or not re.fullmatch('[a-f0-9]{64}', expected_digest)
            or evidence.get('codexModelsDigest') != expected_digest):
        raise RuntimeError('Qualified worker Codex model catalogue digest is required before cutover')
    catalogue, digest = load_codex_models(root / 'sandbox-codex-models.json')
    if digest != expected_digest:
        raise RuntimeError('Sandbox Codex model catalogue digest does not match qualified workers')
    bootstrap = json.loads(Path('infra/bootstrap.output.json').read_text())
    principal = bootstrap['deploy']['servicePrincipalId']
    runs = api('/actions/workflows/deploy.yml/runs?branch=main&per_page=10')['workflow_runs']
    if not runs or runs[0]['status'] != 'completed' or runs[0]['conclusion'] != 'success':
        raise RuntimeError('The latest main deployment must finish successfully before cutover')
    release = artifact(runs[0], UPLOAD, 'release-evidence.json')
    validate_previous(runs[0], release)
    backend = accepted_backend(release, config['source'])
    app_name = outputs['backendAppName']['value']
    app = az('containerapp', 'show', '--resource-group', 'rg-jarvis', '--name', app_name)
    image = backend['version']['image']
    if app['properties']['template']['containers'][0]['image'] != image:
        raise RuntimeError('Backend image does not match the accepted deployment')
    # Publish the qualified sandbox image's Codex catalogue strictly before switching
    # JARVIS_FACTORY_SANDBOX_ENABLED=true so the backend reads matching metadata immediately.
    publish_codex_models(
        config['subscription'],
        outputs,
        principal,
        catalogue,
        digest,
        blob_name=SANDBOX_CODEX_MODELS_BLOB,
        workflow_name='Factory runtime',
    )
    settings = {
        'JARVIS_FACTORY_SANDBOX_IMAGE_ID': config['imageId'],
        'JARVIS_FACTORY_SANDBOX_SUBSCRIPTION': config['subscription'],
        'JARVIS_FACTORY_SANDBOX_IDENTITY_CLIENT_ID': config['identityClientId'],
        'JARVIS_FACTORY_SANDBOX_BACKEND_URL': config['backendUrl'],
        'JARVIS_FACTORY_SANDBOX_ENABLED': 'true',
    }
    az('containerapp', 'update', '--resource-group', 'rg-jarvis', '--name', app_name,
       '--set-env-vars', *(f'{key}={value}' for key, value in settings.items()))
    for _ in range(40):
        app = az('containerapp', 'show', '--resource-group', 'rg-jarvis', '--name', app_name)
        properties = app['properties']
        container = properties['template']['containers'][0]
        actual = {item['name']: item.get('value') for item in container.get('env', [])}
        if (properties.get('latestRevisionName') == properties.get('latestReadyRevisionName')
                and properties.get('latestRevisionName') and container['image'] == image
                and all(actual.get(key) == value for key, value in settings.items())):
            evidence['cutoverReadyRevision'] = properties['latestReadyRevisionName']
            evidence['cutoverPassed'] = True
            (root/'pool-canary.json').write_text(json.dumps(evidence, indent=2) + '\n')
            return evidence, outputs
        time.sleep(10)
    raise RuntimeError('Managed Factory backend revision did not become ready')


if __name__ == '__main__':
    root = Path(os.environ['RUNNER_TEMP'])
    try:
        cutover(root)
    except Exception as error:
        print('Factory cutover stopped:', type(error).__name__, str(error) if type(error) is RuntimeError else '')
        raise SystemExit(1) from None
