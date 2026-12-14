import { describe, expect, it, vi } from 'vitest';
import { defaultRoleModels, fallbackModelCatalogue, modelsForRole, routineModel } from './model-catalog.js';
import { readSettings, validateSettingsPatch } from './settings.js';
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
  const empty = { ...catalogue, deployments: [] };
  const settings = (values: Record<string, string>) => ({ read: async () => values, write: async () => {} });

  it('keeps the Azure and subscription defaults even when ARM has no deployments', async () => {
    const { roles, codex } = await readSettings(settings({}), empty);
    expect(roles.chat.model).toBe('gpt-6.1-terra');
    expect(roles.vision.model).toBe('gpt-6.1-terra');
    expect(roles.image.model).toBe('gpt-6-luna');
    expect(codex.model).toBe(roles.codex.model);
    expect(roles.copilot.model).toBe('gpt-6.2-sol');
    expect(validateSettingsPatch({ roles: { copilot: { model: 'default' } } })?.roles?.copilot?.model).toBe('gpt-6.2-sol');
    expect(validateSettingsPatch({ copilot: { model: 'default' } })?.copilot?.model).toBe('gpt-6.2-sol');
    expect(validateSettingsPatch({ copilot: { model: 'claude-opus-5.5' } })?.roles?.copilot?.model).toBe('claude-opus-5.5');
    expect(validateSettingsPatch({ codex: { model: 'default' } })?.codex?.model).toBe('gpt-6.2-sol');
    expect(validateSettingsPatch({ roles: { codex: { model: 'default' } } })?.roles?.codex?.model).toBe('gpt-6.2-sol');
    expect(roles.codex.model).toBe('gpt-6.2-sol');
    expect(modelsForRole(empty, 'image')).toContain('gpt-6-luna');
    expect(modelsForRole(empty, 'vision')).toEqual([]);
    expect(chooseApprovalModel(empty, routineModel)).toBeUndefined();
  });

  it('preserves an owner selection through a catalogue outage and still validates writes', async () => {
    expect((await readSettings(settings({ 'roles.chat.model': '"custom-deployment"' }), empty)).roles.chat.model)
      .toBe('custom-deployment');
    expect((await readSettings(settings({ 'jarvis.model': '"custom-deployment"' }), empty)).jarvis.model)
      .toBe('custom-deployment');
    expect(validateSettingsPatch({ roles: { chat: { model: 'custom-deployment' } } }, empty)).toBeNull();
  });

  it('uses a supported effort when an older preference follows a role to Terra', async () => {
    const stored = settings({ 'roles.vision.model': '"gpt-6.1-terra"', 'roles.vision.reasoning_effort': '"minimal"' });
    expect((await readSettings(stored, catalogue)).roles.vision).toEqual({ model: 'gpt-6.1-terra', reasoningEffort: 'none' });
  });

  it('offers a priced Terra for vision and excludes retired models and task-only Astra from defaults', () => {
    expect(modelsForRole(catalogue, 'vision')).toContain(defaultRoleModels.vision);
    for (const role of ['image', 'codex', 'copilot'] as const) {
      const options = modelsForRole(catalogue, role);
      expect(options).not.toContain('gpt-6.2-astra');
      expect(options).not.toContain('gpt-6.1-sol');
      expect(validateSettingsPatch({ roles: { [role]: { model: 'gpt-6.2-astra' } } }, catalogue)).toBeNull();
    }
    expect(chooseApprovalModel(catalogue, routineModel)?.model).toBe('gpt-6-luna');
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
      { family: 'vault_export', intent: 'vault_task_edit_request' },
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

    for (const intent of ['vault_note_request', 'vault_task_request', 'vault_task_edit_request'] as const) {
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
});
