import { describe, expect, it } from 'vitest';
import { defaultRoleModels, fallbackModelCatalogue, modelsForRole, routineModel } from './model-catalog.js';
import { readSettings, validateSettingsPatch } from './settings.js';
import { chooseApprovalModel } from './approval-interpreter-foundry.js';

describe('model roles across providers', () => {
  const catalogue = fallbackModelCatalogue();
  const empty = { ...catalogue, deployments: [] };
  const settings = (values: Record<string, string>) => ({ read: async () => values, write: async () => {} });

  it('keeps the Azure and subscription defaults even when ARM has no deployments', async () => {
    const { roles, codex } = await readSettings(settings({}), empty);
    expect(roles.chat.model).toBe('gpt-6.1-terra');
    expect(roles.vision.model).toBe('gpt-6.1-terra');
    expect(roles.image.model).toBe('gpt-6-luna');
    expect(roles.research.model).toBe('gpt-6.2-sol');
    expect(codex.model).toBe(roles.codex.model);
    expect(roles.copilot.model).toBe('gpt-6.2-sol');
    expect(validateSettingsPatch({ roles: { copilot: { model: 'default' } } })?.roles?.copilot?.model).toBe('gpt-6.2-sol');
    expect(validateSettingsPatch({ copilot: { model: 'default' } })?.copilot?.model).toBe('gpt-6.2-sol');
    expect(validateSettingsPatch({ copilot: { model: 'claude-opus-5.5' } })?.roles?.copilot?.model).toBe('claude-opus-5.5');
    expect(validateSettingsPatch({ codex: { model: 'default' } })?.codex?.model).toBe('gpt-6.2-sol');
    expect(validateSettingsPatch({ roles: { codex: { model: 'default' } } })?.roles?.codex?.model).toBe('gpt-6.2-sol');
    expect(roles.codex.model).toBe('gpt-6.2-sol');
    expect(modelsForRole(empty, 'research')).toContain('gpt-6.2-sol');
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
    for (const role of ['research', 'image', 'codex', 'copilot'] as const) {
      const options = modelsForRole(catalogue, role);
      expect(options).not.toContain('gpt-6.2-astra');
      expect(options).not.toContain('gpt-6.1-sol');
      expect(validateSettingsPatch({ roles: { [role]: { model: 'gpt-6.2-astra' } } }, catalogue)).toBeNull();
    }
    expect(chooseApprovalModel(catalogue, routineModel)?.model).toBe('gpt-6-luna');
  });
});
