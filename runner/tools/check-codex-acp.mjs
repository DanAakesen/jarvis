import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Run in the directory containing the runner's installed CLI packages.
const toolsDir = process.cwd();
const discoveryModuleUrl = pathToFileURL(resolve(toolsDir, 'discover-codex-models.mjs')).href;
const {
  discoverCodexModels,
  extractConfigCurrentValue,
  withOfflineAcpSession,
} = await import(discoveryModuleUrl);
const require = createRequire(resolve(toolsDir, 'package.json'));
const codex = require.resolve('@openai/codex/bin/codex.js');
const codexVersion = execFileSync(process.execPath, [codex, '--version'], { encoding: 'utf8' }).trim();
const version = /^codex-cli (\d+)\.(\d+)\.\d+/.exec(codexVersion);
assert.ok(version && (Number(version[1]) > 0 || Number(version[2]) >= 166),
  `The standalone Codex CLI must support GPT-6.2: ${codexVersion}`);
console.log(`Standalone ${codexVersion} meets the GPT-6.2 CLI requirement`);

const catalogue = await discoverCodexModels({ toolsDir });
assert.ok(catalogue.models.length > 0, 'Expected at least one discovered usable Codex model');
console.log(`Discovered ${catalogue.models.length} usable Codex models from CLI ${catalogue.codexCliVersion} / ACP ${catalogue.codexAcpVersion}`);

const bundledCataloguePath = resolve(toolsDir, 'codex-models.json');
const existing = JSON.parse(await readFile(bundledCataloguePath, 'utf8'));
assert.deepEqual(existing.models, catalogue.models,
  'Built-in codex-models.json does not match live CLI/ACP discovery');
assert.equal(existing.codexCliVersion, catalogue.codexCliVersion,
  'Built-in codex-models.json CLI version mismatch');
assert.equal(existing.codexAcpVersion, catalogue.codexAcpVersion,
  'Built-in codex-models.json ACP version mismatch');
console.log('Verified built-in codex-models.json matches live discovery');

const home = await mkdtemp(join(tmpdir(), 'jarvis-acp-check-'));
try {
  await withOfflineAcpSession({ toolsDir, home }, async ({ sessionId, request, requestRaw }) => {
    const set = (configId, value) => request('session/set_config_option', { sessionId, configId, value });
    for (const model of catalogue.models) {
      await set('model', model.id);
      assert.ok(model.reasoningEfforts.length > 0, `Expected reasoning efforts for ${model.id}`);
      for (const effort of model.reasoningEfforts) {
        const { configOptions } = await set('reasoning_effort', effort);
        assert.equal(extractConfigCurrentValue(configOptions, 'model'), model.id);
        assert.equal(extractConfigCurrentValue(configOptions, 'reasoning_effort'), effort);
      }
      console.log(`ACP confirmed ${model.id} with all advertised efforts (${model.reasoningEfforts.join(', ')})`);
    }

    const unsupportedModel = await requestRaw('session/set_config_option', {
      sessionId,
      configId: 'model',
      value: 'gpt-nonexistent-model-check',
    });
    assert.ok(unsupportedModel.error, 'ACP must reject an unknown Codex model');

    const firstModel = catalogue.models[0];
    await request('session/set_config_option', { sessionId, configId: 'model', value: firstModel.id });
    const unsupportedEffort = await requestRaw('session/set_config_option', {
      sessionId,
      configId: 'reasoning_effort',
      value: 'unsupported_effort_check',
    });
    assert.ok(unsupportedEffort.error, 'ACP must reject an unsupported Codex reasoning effort');
  });
} finally {
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
