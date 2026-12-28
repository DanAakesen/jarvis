import { describe, expect, it, vi } from 'vitest';
import { isModelCatalogue, type ModelCatalogue } from '@jarvis/contracts';
import {
  codexTaskModels,
  createArmModelCatalogueReader,
  decisionModels,
  defaultRoleModels,
  fallbackModelCatalogue,
  inferCapabilities,
  inferDiscoveryCapabilities,
  isTranscriptionDeployment,
  modelsForRole,
  reasoningForModel,
  routineModel,
  transcriptionModels,
} from './model-catalog.js';
import {
  buildClientSettingsResponse,
  readSettings,
  settingsOptionsForCatalogue,
  validateSettingsPatch,
} from './settings.js';
import { createDecisionResolver, microsoftDecisionDeployment, microsoftDecisionModel } from './decision-provider.js';
import {
  buildVaultExportApprovalPrompt, createApprovalInterpreter,
  type ApprovalModelPrompt, type ApprovalQuestion,
} from './approval-interpreter.js';
import {
  chooseApprovalModel, createFoundryApprovalModel, createFoundryJsonCompletion,
  type FoundryJsonCompletionFailure,
} from './approval-interpreter-foundry.js';

describe('model roles across providers', () => {
  const catalogue = fallbackModelCatalogue();
  const discoveredCodex: ModelCatalogue['codex'] = {
    source: 'runner',
    codexCliVersion: '0.177.3',
    codexAcpVersion: '2.12.1',
    models: [
      { id: 'gpt-6.2-sol', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium' },
      { id: 'gpt-6.2-astra', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium' },
      { id: 'gpt-6.3-astra', reasoningEfforts: ['medium', 'high', 'xhigh'], defaultReasoningEffort: 'high' },
      { id: 'gpt-9-future', reasoningEfforts: ['medium', 'ultra'], defaultReasoningEffort: 'ultra' },
    ],
  };
  const catalogueWithCodex: ModelCatalogue = { ...catalogue, codex: discoveredCodex };
  const empty = { ...catalogue, deployments: [] };
  const settings = (values: Record<string, string>) => ({ read: async () => values, write: async () => {} });

  it('keeps the Azure and subscription defaults even when ARM and runner metadata are absent', async () => {
    const { roles, codex } = await readSettings(settings({}), empty);
    expect(roles.chat.model).toBe('gpt-6.1-terra');
    expect(roles.vision.model).toBe('gpt-6.1-terra');
    expect(roles.image.model).toBe('gpt-6-luna');
    expect(codex.model).toBe(roles.codex.model);
    expect(codex.reasoning).toBe('default');
    expect(roles.codex.reasoningEffort).toBe('default');
    expect(roles.copilot.model).toBe('gpt-6.2-sol');
    expect(validateSettingsPatch({ roles: { copilot: { model: 'default' } } })?.roles?.copilot?.model).toBe('gpt-6.2-sol');
    expect(validateSettingsPatch({ copilot: { model: 'default' } })?.copilot?.model).toBe('gpt-6.2-sol');
    expect(validateSettingsPatch({ copilot: { model: 'claude-sonnet-5.5' } })?.roles?.copilot?.model).toBe('claude-sonnet-5.5');
    // Without discovered runner metadata, Codex offers no static fallback list and rejects writes.
    expect(modelsForRole(empty, 'codex')).toEqual([]);
    expect(codexTaskModels(empty)).toEqual([]);
    expect(validateSettingsPatch({ codex: { model: 'default' } }, empty)).toBeNull();
    expect(validateSettingsPatch({ roles: { codex: { model: 'default' } } }, empty)).toBeNull();
    expect(roles.codex.model).toBe('gpt-6.2-sol');
    expect(modelsForRole(empty, 'image')).toContain('gpt-6-luna');
    expect(modelsForRole(empty, 'vision')).toEqual([]);
    expect(chooseApprovalModel(empty, routineModel)).toBeUndefined();
  });

  it('preserves saved Codex and ARM role assignments through a catalogue outage while normalizing legacy none', async () => {
    expect((await readSettings(settings({ 'roles.chat.model': '"custom-deployment"' }), empty)).roles.chat.model)
      .toBe('custom-deployment');
    expect((await readSettings(settings({ 'jarvis.model': '"custom-deployment"' }), empty)).jarvis.model)
      .toBe('custom-deployment');
    expect(validateSettingsPatch({ roles: { chat: { model: 'custom-deployment' } } }, empty)).toBeNull();

    const preserved = await readSettings(settings({
      'roles.codex.model': '"gpt-6.3-astra"',
      'roles.codex.reasoning_effort': '"xhigh"',
    }), empty);
    expect(preserved.roles.codex).toEqual({ model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' });
    expect(preserved.codex).toEqual({ model: 'gpt-6.3-astra', reasoning: 'xhigh' });

    const legacyNone = await readSettings(settings({
      'roles.codex.model': '"gpt-6.2-sol"',
      'roles.codex.reasoning_effort': '"none"',
    }), empty);
    expect(legacyNone.roles.codex).toEqual({ model: 'gpt-6.2-sol', reasoningEffort: 'default' });
    expect(legacyNone.codex).toEqual({ model: 'gpt-6.2-sol', reasoning: 'default' });
  });

  it('neither offers nor accepts a Copilot model the pinned runner cannot verify', () => {
    const options = settingsOptionsForCatalogue(catalogue);
    for (const offered of [
      options.copilotModels, options.roles.copilot.models, options.taskOnlyModels.copilot.models,
    ]) {
      expect(offered).not.toContain('claude-sonnet-5.6');
    }
    expect(validateSettingsPatch({ copilot: { model: 'claude-sonnet-5.6' } })).toBeNull();
    expect(validateSettingsPatch({ roles: { copilot: { model: 'claude-sonnet-5.6' } } })).toBeNull();
  });

  it('keeps a saved Copilot model that is no longer offered, without accepting it as a new choice', async () => {
    for (const key of ['roles.copilot.model', 'copilot.model']) {
      const saved = await readSettings(settings({
        [key]: '"claude-delisted-model"',
        'roles.copilot.reasoning_effort': '"high"',
      }), catalogue);
      expect(saved.roles.copilot).toEqual({ model: 'claude-delisted-model', reasoningEffort: 'high' });
      expect(saved.copilot.model).toBe('claude-delisted-model');
    }
    expect(validateSettingsPatch({ copilot: { model: 'claude-delisted-model' } })).toBeNull();
  });

  it('uses discovered runner Codex models and per-model efforts without hardcoding while keeping 6.2 Astra explicit-only', async () => {
    expect(modelsForRole(catalogueWithCodex, 'codex')).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-9-future']);
    expect(codexTaskModels(catalogueWithCodex)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra', 'gpt-9-future']);
    expect(reasoningForModel(catalogueWithCodex, 'codex', 'gpt-9-future')).toEqual(['medium', 'ultra']);

    expect(validateSettingsPatch({ codex: { model: 'default' } }, catalogueWithCodex)?.codex?.model).toBe('gpt-6.2-sol');
    expect(validateSettingsPatch({ roles: { codex: { model: 'default' } } }, catalogueWithCodex)?.roles?.codex?.model).toBe('gpt-6.2-sol');
    expect(validateSettingsPatch({ roles: { codex: { model: 'gpt-6.3-astra', reasoningEffort: 'high' } } }, catalogueWithCodex)?.roles?.codex)
      .toEqual({ model: 'gpt-6.3-astra', reasoningEffort: 'high' });
    expect(validateSettingsPatch({ roles: { codex: { model: 'gpt-9-future', reasoningEffort: 'ultra' } } }, catalogueWithCodex)?.roles?.codex)
      .toEqual({ model: 'gpt-9-future', reasoningEffort: 'ultra' });

    // Unsupported efforts (including none/minimal when not advertised) and explicit-only 6.2 Astra are rejected for global settings.
    expect(validateSettingsPatch({ roles: { codex: { model: 'gpt-6.2-sol', reasoningEffort: 'none' } } }, catalogueWithCodex)).toBeNull();
    expect(validateSettingsPatch({ roles: { codex: { model: 'gpt-6.2-sol', reasoningEffort: 'minimal' } } }, catalogueWithCodex)).toBeNull();
    expect(validateSettingsPatch({ roles: { codex: { model: 'gpt-9-future', reasoningEffort: 'high' } } }, catalogueWithCodex)).toBeNull();
    expect(validateSettingsPatch({ roles: { codex: { model: 'gpt-6.2-astra' } } }, catalogueWithCodex)).toBeNull();

    const current = await readSettings(settings({
      'roles.codex.model': '"gpt-9-future"',
      'roles.codex.reasoning_effort': '"ultra"',
    }), catalogueWithCodex);
    const options = settingsOptionsForCatalogue(catalogueWithCodex, undefined, current);
    expect(options.codexModels).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-9-future']);
    expect(options.codexReasoningEfforts).toEqual(['default', 'medium', 'ultra']);
    expect(options.roles.codex.reasoningEffortsByModel).toEqual({
      'gpt-6.2-sol': ['default', 'low', 'medium', 'high', 'xhigh'],
      'gpt-6.3-astra': ['default', 'medium', 'high', 'xhigh'],
      'gpt-9-future': ['default', 'medium', 'ultra'],
    });
    expect(options.taskOnlyModels).toEqual({
      codex: {
        models: ['gpt-6.2-astra'],
        reasoningEffortsByModel: {
          'gpt-6.2-astra': ['default', 'low', 'medium', 'high', 'xhigh'],
        },
      },
      copilot: {
        models: ['gpt-6.2-astra'],
        reasoningEffortsByModel: {
          'gpt-6.2-astra': ['none', 'low', 'medium', 'high'],
        },
      },
    });
    for (const agent of ['codex', 'copilot'] as const) {
      expect(options.taskOnlyModels[agent].models).not.toContain('default');
      for (const model of options.taskOnlyModels[agent].models) {
        expect(options.roles[agent].models).not.toContain(model);
        expect(validateSettingsPatch({ roles: { [agent]: { model } } }, catalogueWithCodex)).toBeNull();
      }
    }
    const withoutCodexAstra: ModelCatalogue = {
      ...catalogue,
      codex: {
        ...discoveredCodex,
        models: discoveredCodex.models.filter((entry) => entry.id !== 'gpt-6.2-astra'),
      },
    };
    expect(settingsOptionsForCatalogue(withoutCodexAstra).taskOnlyModels.codex).toEqual({
      models: [],
      reasoningEffortsByModel: {},
    });
    expect(settingsOptionsForCatalogue(empty).taskOnlyModels).toEqual({
      codex: { models: [], reasoningEffortsByModel: {} },
      copilot: {
        models: ['gpt-6.2-astra'],
        reasoningEffortsByModel: {
          'gpt-6.2-astra': ['none', 'low', 'medium', 'high'],
        },
      },
    });
    // Non-Codex roles are unaffected by runner Codex discovery.
    expect(modelsForRole(catalogueWithCodex, 'image')).toEqual(modelsForRole(catalogue, 'image'));
    expect(modelsForRole(catalogueWithCodex, 'copilot')).toEqual(modelsForRole(catalogue, 'copilot'));
    expect(modelsForRole(catalogueWithCodex, 'chat')).toEqual(modelsForRole(catalogue, 'chat'));
    expect(modelsForRole(catalogueWithCodex, 'voice')).toEqual(modelsForRole(catalogue, 'voice'));
  });

  it('uses a supported effort when an older preference follows a role to Terra', async () => {
    const stored = settings({ 'roles.vision.model': '"gpt-6.1-terra"', 'roles.vision.reasoning_effort': '"minimal"' });
    expect((await readSettings(stored, catalogue)).roles.vision).toEqual({ model: 'gpt-6.1-terra', reasoningEffort: 'none' });
  });

  it('keeps OpenAI multi-capability deployments usable when ARM also lists decision:true (gpt-6-luna), while Microsoft Decision stays exclusive', async () => {
    const lunaCapabilities = {
      agentsV2: 'true', area: 'EUR', assistants: 'true', chatCompletion: 'true', decision: 'true', responses: 'true',
    };
    expect(inferDiscoveryCapabilities('gpt-6-luna', lunaCapabilities, 'OpenAI')).toEqual(['chat', 'responses', 'image']);
    expect(inferCapabilities('gpt-6-luna', lunaCapabilities, 'OpenAI')).toEqual(['chat', 'responses', 'image']);
    // Exclusive Microsoft Decision and transcription isolation are unchanged.
    expect(inferDiscoveryCapabilities('Microsoft-Decision-1.1', lunaCapabilities, 'Microsoft')).toEqual(['decision']);
    expect(inferDiscoveryCapabilities('some-decision-only', { decision: 'true' })).toEqual(['decision']);
    expect(inferDiscoveryCapabilities('Microsoft-Decision-1.1', { decision: 'true' }, 'OpenAI')).toEqual([]);
    expect(inferDiscoveryCapabilities('MAI-Transcribe-2-Streaming', { ...lunaCapabilities, decision: 'true' }, 'OpenAI'))
      .toEqual(['transcription']);

    const reader = createArmModelCatalogueReader({
      resourceId: '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/acct',
      getToken: async () => 'arm-token',
      fetcher: (async () => new Response(JSON.stringify({
        value: [{
          name: 'gpt-6-luna',
          sku: { name: 'GlobalStandard', capacity: 100 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-01-01', capabilities: lunaCapabilities },
          },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
    });
    const live = await reader.read({ fresh: true });
    expect(live.source).toBe('arm');
    expect(live.deployments[0]?.capabilities).toEqual(['chat', 'responses', 'image']);
    expect(modelsForRole(live, 'vision')).toEqual(['gpt-6-luna']);
    expect(modelsForRole(live, 'chat')).toEqual(['gpt-6-luna']);
    expect(isTranscriptionDeployment(live.deployments[0]!)).toBe(false);
    expect(isModelCatalogue(live)).toBe(true);
  });

  it('offers a priced Terra for vision and excludes retired models and task-only Astra from defaults', () => {
    expect(modelsForRole(catalogueWithCodex, 'vision')).toContain(defaultRoleModels.vision);
    for (const role of ['image', 'codex', 'copilot'] as const) {
      const options = modelsForRole(catalogueWithCodex, role);
      expect(options).not.toContain('gpt-6.2-astra');
      expect(options).not.toContain('gpt-6.1-sol');
      expect(validateSettingsPatch({ roles: { [role]: { model: 'gpt-6.2-astra' } } }, catalogueWithCodex)).toBeNull();
    }
    expect(chooseApprovalModel(catalogueWithCodex, routineModel)?.model).toBe('gpt-6-luna');
  });

  it('never fakes a transcription deployment in fallback, surfaces active Transcription only when live in ARM, distinguishes compatible models, preserves legacy GET /models catalogue compatibility, and rejects edits to roles.transcription', async () => {
    expect(transcriptionModels(catalogue)).toEqual([]);
    expect(catalogue.deployments.some((d) => isTranscriptionDeployment(d))).toBe(false);
    expect(isModelCatalogue(catalogue)).toBe(true);

    const stored = await readSettings(settings({}), catalogue);
    const fallbackResponse = buildClientSettingsResponse(stored, catalogue, {
      voice: 'gpt-realtime-2.1',
      transcription: 'MAI-Transcribe-2-Streaming',
    });
    expect(fallbackResponse.settings.roles).not.toHaveProperty('transcription');
    expect(fallbackResponse.options.roles).not.toHaveProperty('transcription');
    expect(fallbackResponse.options.runtimeRoles?.transcription).toEqual({
      configuredDeployment: 'MAI-Transcribe-2-Streaming',
      activeDeployment: null,
      deployed: false,
      compatibleDeployments: [],
      readOnly: true,
    });

    const armWithCompatibleOnly = {
      source: 'arm' as const,
      deployments: [
        ...catalogue.deployments,
        {
          name: 'whisper-compat',
          model: 'whisper',
          version: '001',
          sku: 'Standard',
          capacity: 1,
          capabilities: inferCapabilities('whisper', { audioTranscription: 'true' }),
          reasoningEfforts: ['none' as const],
        },
      ],
    };
    expect(isModelCatalogue(armWithCompatibleOnly)).toBe(true);
    const compatOnlyResponse = buildClientSettingsResponse(stored, armWithCompatibleOnly, {
      voice: 'gpt-realtime-2.1',
      transcription: 'MAI-Transcribe-2-Streaming',
    });
    // Merely compatible deployment is NOT the active transcription assignment
    expect(compatOnlyResponse.settings.roles).not.toHaveProperty('transcription');
    expect(compatOnlyResponse.options.runtimeRoles?.transcription).toEqual({
      configuredDeployment: 'MAI-Transcribe-2-Streaming',
      activeDeployment: null,
      deployed: false,
      compatibleDeployments: ['whisper-compat'],
      readOnly: true,
    });

    const armWithActive = {
      source: 'arm' as const,
      deployments: [
        ...armWithCompatibleOnly.deployments,
        {
          name: 'MAI-Transcribe-2-Streaming',
          model: 'MAI-Transcribe-2-Streaming',
          version: '2026-08-06',
          sku: 'GlobalStandard',
          capacity: 10,
          capabilities: inferCapabilities('MAI-Transcribe-2-Streaming', { audioTranscription: 'true' }),
          reasoningEfforts: ['none' as const],
        },
      ],
    };
    expect(isModelCatalogue(armWithActive)).toBe(true);
    const activeResponse = buildClientSettingsResponse(stored, armWithActive, {
      voice: 'gpt-realtime-2.1',
      transcription: 'MAI-Transcribe-2-Streaming',
    });
    expect(activeResponse.settings.roles.transcription).toEqual({
      model: 'MAI-Transcribe-2-Streaming',
      reasoningEffort: 'none',
    });
    expect(activeResponse.options.roles.transcription).toEqual({
      models: ['MAI-Transcribe-2-Streaming'],
      reasoningEffortsByModel: { 'MAI-Transcribe-2-Streaming': ['none'] },
      readOnly: true,
    });
    expect(activeResponse.options.runtimeRoles?.transcription).toEqual({
      configuredDeployment: 'MAI-Transcribe-2-Streaming',
      activeDeployment: 'MAI-Transcribe-2-Streaming',
      deployed: true,
      compatibleDeployments: ['MAI-Transcribe-2-Streaming', 'whisper-compat'],
      readOnly: true,
    });

    // Editing roles.transcription must be rejected (no ineffective editable role)
    expect(validateSettingsPatch({ roles: { transcription: { model: 'whisper-compat' } } }, armWithActive)).toBeNull();
  });

  it('exposes GPT-Realtime 2.1 for Voice without stale Live or MAI bleed, keeps Microsoft-Decision-1.1 out of legacy /models capabilities, and reports options.decisionProviderModels strictly from live ARM', async () => {
    expect(inferDiscoveryCapabilities('Microsoft-Decision-1.1', { decision: 'true', chatCompletion: 'false' }, 'Microsoft'))
      .toEqual(['decision']);
    expect(inferDiscoveryCapabilities('Microsoft-Decision-1.1', { decision: 'true', chatCompletion: 'false' }, 'OpenAI'))
      .toEqual([]);
    expect(inferCapabilities('Microsoft-Decision-1.1', { decision: 'true', chatCompletion: 'false' }, 'Microsoft'))
      .toEqual([]);

    const armWithVoiceAndDecision = {
      source: 'arm' as const,
      deployments: [
        ...catalogue.deployments.filter((d) => d.name !== 'gpt-realtime-2.1'),
        {
          name: 'gpt-live-1.5',
          model: 'gpt-live-1.5',
          version: '2025-10-01',
          sku: 'GlobalStandard',
          capacity: 1,
          capabilities: ['realtime' as const],
          reasoningEfforts: ['none' as const],
        },
        {
          name: 'gpt-realtime-2.1',
          model: 'gpt-realtime-2.1',
          version: '2026-08-01',
          sku: 'GlobalStandard',
          capacity: 5,
          capabilities: ['realtime' as const],
          reasoningEfforts: ['none' as const],
        },
        {
          name: 'MAI-Transcribe-2-Streaming',
          model: 'MAI-Transcribe-2-Streaming',
          version: '2026-08-06',
          sku: 'GlobalStandard',
          capacity: 10,
          capabilities: inferCapabilities('MAI-Transcribe-2-Streaming', { audioTranscription: 'true' }),
          reasoningEfforts: ['none' as const],
        },
        {
          name: 'decision-1',
          model: 'Microsoft-Decision-1',
          version: '1',
          sku: 'GlobalStandard',
          capacity: 60,
          capabilities: inferCapabilities('Microsoft-Decision-1', { decision: 'true', chatCompletion: 'false' }, 'Microsoft'),
          reasoningEfforts: ['none' as const],
        },
        {
          name: 'decision-1.1',
          model: 'Microsoft-Decision-1.1',
          version: '1',
          sku: 'GlobalStandard',
          capacity: 60,
          capabilities: inferCapabilities('Microsoft-Decision-1.1', { decision: 'true', chatCompletion: 'false' }, 'Microsoft'),
          reasoningEfforts: ['none' as const],
        },
      ],
    };

    // Legacy GET /models validation stays green for installed clients.
    expect(isModelCatalogue(armWithVoiceAndDecision)).toBe(true);
    expect(decisionModels(armWithVoiceAndDecision)).toEqual(['decision-1', 'decision-1.1']);
    expect(modelsForRole(armWithVoiceAndDecision, 'chat')).not.toContain('decision-1.1');
    expect(modelsForRole(armWithVoiceAndDecision, 'chat')).not.toContain('MAI-Transcribe-2-Streaming');
    expect(modelsForRole(armWithVoiceAndDecision, 'voice', 'gpt-realtime-2.1')).toEqual(['gpt-realtime-2.1']);

    // Stale persisted DB voice role ('gpt-live-1.5') must NOT leak into settings.roles.voice or options.roles.voice.
    const storedWithStaleVoice = await readSettings(
      settings({ 'roles.voice.model': '"gpt-live-1.5"', 'roles.voice.reasoning_effort': '"high"' }),
      armWithVoiceAndDecision,
    );
    expect(storedWithStaleVoice.decisions.provider).toBe('jev');
    const liveResponse = buildClientSettingsResponse(storedWithStaleVoice, armWithVoiceAndDecision, {
      voice: 'gpt-realtime-2.1',
      transcription: 'MAI-Transcribe-2-Streaming',
      decision: microsoftDecisionDeployment,
      decisionProviderConfigured: true,
    });
    expect(liveResponse.settings.roles.voice).toEqual({ model: 'gpt-realtime-2.1', reasoningEffort: 'none' });
    expect(liveResponse.options.roles.voice).toEqual({
      models: ['gpt-realtime-2.1'],
      reasoningEffortsByModel: { 'gpt-realtime-2.1': ['none'] },
    });
    expect(liveResponse.settings.roles.transcription).toEqual({
      model: 'MAI-Transcribe-2-Streaming',
      reasoningEffort: 'none',
    });
    expect(liveResponse.options.decisionProviders).toEqual(['jev', 'microsoft']);
    expect(liveResponse.options.decisionProviderModels).toEqual({
      jev: { model: 'jev-latest' },
      microsoft: {
        model: microsoftDecisionModel,
        deployment: 'decision-1.1',
        version: '1',
        available: true,
      },
    });

    // Synthetic fallback NEVER reports Microsoft Decision as available.
    const fallbackResponse = buildClientSettingsResponse(storedWithStaleVoice, catalogue, {
      voice: 'gpt-realtime-2.1',
      transcription: 'MAI-Transcribe-2-Streaming',
      decision: 'decision-1.1',
      decisionProviderConfigured: true,
    });
    expect(fallbackResponse.options.decisionProviderModels).toEqual({
      jev: { model: 'jev-latest' },
      microsoft: {
        model: 'Microsoft-Decision-1.1',
        deployment: 'decision-1.1',
        version: '1',
        available: false,
      },
    });

    // Missing decision-1.1 in live ARM (only decision-1 deployed) reports available: false for decision-1.1 target.
    const armWithout11 = {
      ...armWithVoiceAndDecision,
      deployments: armWithVoiceAndDecision.deployments.filter((d) => d.name !== 'decision-1.1'),
    };
    const missing11Response = buildClientSettingsResponse(storedWithStaleVoice, armWithout11, {
      voice: 'gpt-realtime-2.1',
      decision: 'decision-1.1',
      decisionProviderConfigured: true,
    });
    expect(missing11Response.options.decisionProviderModels?.microsoft).toEqual({
      model: 'Microsoft-Decision-1.1',
      deployment: 'decision-1.1',
      version: '1',
      available: false,
    });

    // Rollback to decision-1 reports Microsoft-Decision-1 as available when decision-1 is live in ARM.
    const rollbackResponse = buildClientSettingsResponse(storedWithStaleVoice, armWithout11, {
      voice: 'gpt-realtime-2.1',
      decision: 'decision-1',
      decisionProviderConfigured: true,
    });
    expect(rollbackResponse.options.decisionProviderModels?.microsoft).toEqual({
      model: 'Microsoft-Decision-1',
      deployment: 'decision-1',
      version: '1',
      available: true,
    });

    // Default Microsoft decision resolver targets decision-1.1 at /providers/microsoft/v1/systemone.
    const resolver = createDecisionResolver({
      getProvider: async () => 'microsoft',
      microsoft: {
        hosts: ['https://foundry-test.services.ai.azure.com'],
        deployment: microsoftDecisionDeployment,
        getToken: async () => 'entra-token',
      },
    });
    const target = await resolver.resolve();
    expect(target).toEqual({
      provider: 'microsoft',
      endpoint: 'https://foundry-test.services.ai.azure.com/providers/microsoft/v1/systemone',
      model: 'decision-1.1',
      token: 'entra-token',
    });
  });
});

describe('approval interpreter JSON-mode prompts and Foundry completion failures', () => {
  it('includes the word JSON in every approval and intent system prompt sent to Foundry json_object mode', async () => {
    const cases: ReadonlyArray<Pick<ApprovalQuestion, 'family' | 'intent'>> = [
      { family: 'calendar' },
      { family: 'mail' },
      { family: 'factory' },
      { family: 'github' },
      { family: 'vault_export' },
      { family: 'proactive_preferences' },
      { family: 'food' },
      { family: 'factory', intent: 'factory_request' },
      { family: 'food', intent: 'food_request' },
      { family: 'vault_export', intent: 'vault_note_request' },
      { family: 'vault_export', intent: 'vault_task_request' },
    ];

    for (const [index, entry] of cases.entries()) {
      const seen: ApprovalModelPrompt[] = [];
      const interpreter = createApprovalInterpreter({
        model: async (prompt) => {
          seen.push(prompt);
          return JSON.stringify({ verdict: 'approve', confidence: 0.95 });
        },
      });
      const result = await interpreter({
        ...entry,
        messageId: `msg-${index}`,
        summary: 'Fixture proposed change summary',
        reply: 'Please go ahead and apply that fixture request now.',
      });
      expect(result).toEqual({ verdict: 'approve', path: 'model' });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.system).toMatch(/\bjson\b/iu);
    }

    for (const intent of ['vault_note_request', 'vault_task_request'] as const) {
      const prompt = buildVaultExportApprovalPrompt({
        intent,
        summary: '{"destinationPath":"Personal/Fixture.md"}',
        reply: 'Please save the fixture item.',
      });
      expect(prompt.system).toMatch(/\bjson\b/iu);
    }
  });

  it('fails closed on non-OK and redirected Foundry responses and emits only safe diagnostic metadata', async () => {
    const failures: FoundryJsonCompletionFailure[] = [];
    const recordUsage = vi.fn(async () => {});
    const secretToken = 'secret-bearer-token-value';
    const secretReply = 'secret-owner-reply-text';
    const secretProposal = 'secret-proposal-content';
    const secretBody = 'secret-provider-error-body';

    const model = createFoundryApprovalModel({
      endpoint: new URL('https://foundry.invalid/models/chat/completions?api-version=2024-05-01-preview'),
      scope: 'fixture-scope',
      getToken: async () => secretToken,
      selectModel: async () => ({ model: 'gpt-6-luna', reasoningEffort: 'low', maxCompletionTokens: 1_024 }),
      recordUsage,
      onFailure: (failure) => failures.push(failure),
      fetcher: async () => new Response(JSON.stringify({ error: { message: secretBody } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    });

    const interpreter = createApprovalInterpreter({ model });
    await expect(interpreter({
      family: 'vault_export',
      intent: 'vault_task_request',
      messageId: 'msg-http-400',
      summary: secretProposal,
      reply: secretReply,
    })).resolves.toEqual({ verdict: 'neither', path: 'failed' });

    expect(recordUsage).not.toHaveBeenCalled();
    expect(failures).toEqual([{ reason: 'http_error', statusCode: 400, model: 'gpt-6-luna' }]);
    const serialized = JSON.stringify(failures);
    for (const leaked of [secretToken, secretReply, secretProposal, secretBody]) {
      expect(serialized).not.toContain(leaked);
    }

    const redirectFailures: FoundryJsonCompletionFailure[] = [];
    const redirectedResponse = new Response(secretBody, { status: 200 });
    Object.defineProperty(redirectedResponse, 'redirected', { value: true });
    const redirectedModel = createFoundryJsonCompletion({
      endpoint: new URL('https://foundry.invalid/models/chat/completions'),
      scope: 'fixture-scope',
      getToken: async () => secretToken,
      selectModel: async () => ({ model: 'gpt-6-luna', reasoningEffort: 'low', maxCompletionTokens: 1_024 }),
      recordUsage,
      onFailure: (failure) => redirectFailures.push(failure),
      fetcher: async () => redirectedResponse,
    });
    await expect(redirectedModel({ system: 'Return JSON.', user: secretReply }, new AbortController().signal))
      .resolves.toBeUndefined();
    expect(redirectFailures).toEqual([{ reason: 'redirected', statusCode: 200, model: 'gpt-6-luna' }]);
    expect(JSON.stringify(redirectFailures)).not.toContain(secretBody);
    expect(JSON.stringify(redirectFailures)).not.toContain(secretReply);
  });

  it('reports safe diagnostics on malformed response, missing usage or invalid choice without breaking fail-closed behaviour', async () => {
    const failures: FoundryJsonCompletionFailure[] = [];
    const makeModel = (fetcher: typeof fetch, throwingHook = false) => createFoundryJsonCompletion({
      endpoint: new URL('https://foundry.invalid/models/chat/completions'),
      scope: 'fixture-scope',
      getToken: async () => 'fixture-token',
      selectModel: async () => ({ model: 'gpt-6-luna', reasoningEffort: 'low', maxCompletionTokens: 1_024 }),
      recordUsage: async () => {},
      onFailure: (failure) => {
        failures.push(failure);
        if (throwingHook) throw new Error('diagnostic-hook-error');
      },
      fetcher,
    });

    await expect(makeModel(async () => new Response('not-json', { status: 200 }))(
      { system: 'Return JSON.', user: 'fixture' }, new AbortController().signal,
    )).rejects.toThrow();

    await expect(makeModel(async () => Response.json({ usage: {}, choices: [] }), true)(
      { system: 'Return JSON.', user: 'fixture' }, new AbortController().signal,
    )).resolves.toBeUndefined();

    await expect(makeModel(async () => Response.json({
      usage: { prompt_tokens: 10, completion_tokens: 5 },
      choices: [{ finish_reason: 'length', message: { content: '{}' } }],
    }))({ system: 'Return JSON.', user: 'fixture' }, new AbortController().signal)).resolves.toBeUndefined();

    expect(failures).toEqual([
      { reason: 'invalid_response', model: 'gpt-6-luna' },
      { reason: 'missing_usage', model: 'gpt-6-luna' },
      { reason: 'invalid_choice', model: 'gpt-6-luna' },
    ]);
  });

  it('records the priced model behind a deployment and never uses an answer from another model', async () => {
    const failures: FoundryJsonCompletionFailure[] = [];
    const recordUsage = vi.fn<(usage: { readonly model: string; readonly pricingUnverified?: boolean }) => Promise<void>>(async () => {});
    let served: string | undefined = 'gpt-6.1-terra-2026-10-26';
    const model = createFoundryJsonCompletion({
      endpoint: new URL('https://foundry.invalid/models/chat/completions'),
      scope: 'fixture-scope',
      getToken: async () => 'fixture-token',
      selectModel: async () => ({
        model: 'pi-background', pricingModel: 'gpt-6.1-terra', servedBy: (name) => name === 'gpt-6.1-terra-2026-10-26',
        reasoningEffort: 'low', maxCompletionTokens: 1_024,
      }),
      recordUsage,
      onFailure: (failure) => failures.push(failure),
      fetcher: async () => Response.json({
        model: served, usage: { prompt_tokens: 10, completion_tokens: 5 },
        choices: [{ finish_reason: 'stop', message: { content: '{}' } }],
      }),
    });
    const complete = () => model({ system: 'Return JSON.', user: 'fixture' }, new AbortController().signal);
    await expect(complete()).resolves.toBe('{}');
    // Another model's tokens are recorded as that model's, never priced as PI's, even when it has a rate of its own.
    served = 'gpt-5.6-luna';
    await expect(complete()).resolves.toBeUndefined();
    served = undefined;
    await expect(complete()).resolves.toBeUndefined();
    expect(recordUsage.mock.calls.map(([usage]) => [usage.model, usage.pricingUnverified ?? false])).toEqual([
      ['gpt-6.1-terra', false], ['gpt-5.6-luna', true], ['pi-background', true],
    ]);
    expect(failures).toEqual(Array(2).fill({ reason: 'served_model_mismatch', model: 'pi-background' }));
  });
});
