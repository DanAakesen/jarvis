import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCodexCatalogue } from './discover-codex-models.mjs';

test('buildCodexCatalogue filters hidden/unsupported entries and supports unknown future models and efforts', () => {
  const bundled = {
    models: [
      { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list', supported_in_api: true, default_reasoning_level: 'medium' },
      { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list', supported_in_api: true, default_reasoning_level: 'high' },
      { slug: 'gpt-9-future', display_name: 'GPT-9 Future', visibility: 'list', supported_in_api: true, default_reasoning_level: 'ultra' },
      { slug: 'hidden-internal', visibility: 'hide', supported_in_api: true },
      { slug: 'non-api-model', visibility: 'list', supported_in_api: false },
      { slug: 'bundled-only-unselectable', visibility: 'list', supported_in_api: true },
    ],
  };

  const catalogue = buildCodexCatalogue({
    bundled,
    acpModels: ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-9-future', 'hidden-internal', 'acp-only-unbundled'],
    acpModelEfforts: new Map([
      ['gpt-6.2-sol', ['low', 'medium', 'high', 'xhigh']],
      ['gpt-6.3-astra', ['medium', 'high', 'xhigh', 'default', 'INVALID!']],
      ['gpt-9-future', ['medium', 'ultra']],
      ['hidden-internal', ['high']],
      ['acp-only-unbundled', ['high']],
    ]),
    acpModelDefaultEfforts: new Map([
      ['gpt-6.2-sol', 'medium'],
      ['gpt-6.3-astra', 'high'],
      ['gpt-9-future', 'ultra'],
    ]),
    codexCliVersion: '0.199.0',
    codexAcpVersion: '2.12.1',
    generatedAt: '2026-12-10T10:00:00.000Z',
  });

  assert.equal(catalogue.schemaVersion, 1);
  assert.equal(catalogue.source, 'runner');
  assert.equal(catalogue.codexCliVersion, '0.199.0');
  assert.equal(catalogue.codexAcpVersion, '2.12.1');
  assert.deepEqual(catalogue.models, [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', defaultReasoningEffort: 'medium', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', defaultReasoningEffort: 'high', reasoningEfforts: ['medium', 'high', 'xhigh'] },
    { id: 'gpt-9-future', name: 'GPT-9 Future', defaultReasoningEffort: 'ultra', reasoningEfforts: ['medium', 'ultra'] },
  ]);
});

test('buildCodexCatalogue fails closed when no visible usable models intersect ACP', () => {
  assert.throws(() => buildCodexCatalogue({
    bundled: { models: [{ slug: 'hidden-only', visibility: 'hide', supported_in_api: true }] },
    acpModels: ['hidden-only'],
    acpModelEfforts: new Map([['hidden-only', ['high']]]),
    codexCliVersion: '0.177.3',
    codexAcpVersion: '2.12.1',
  }), /No usable visible Codex models/);
});
