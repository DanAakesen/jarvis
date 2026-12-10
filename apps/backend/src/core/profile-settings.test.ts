import { describe, expect, it } from 'vitest';
import { defaultSettings, flattenSettings, readSettings, settingsFieldsForCatalogue, settingsStoreKeys, validateSettingsPatch } from './settings.js';
import { fallbackModelCatalogue } from './model-catalog.js';
import { applySettingsPatch, updateProfileTool } from './settings-tools.js';
import type { FastifyRequest } from 'fastify';
import { isWakeTool } from './tool-registry.js';

describe('shared profile settings', () => {
  it('requires a runtime opt-in for automatic health and finance capture', async () => {
    const stored: Record<string, string> = {};
    const store = { read: async () => stored, write: async () => {} };
    expect((await readSettings(store)).memory.captureHealthAndFinance).toBe(false);
    const patch = { memory: { captureHealthAndFinance: true } };
    expect(validateSettingsPatch(patch)).toEqual(patch);
    expect(validateSettingsPatch({ memory: { captureHealthAndFinance: 'true' } })).toBeNull();
    stored['memory.capture_health_and_finance'] = 'true';
    expect((await readSettings(store)).memory.captureHealthAndFinance).toBe(true);
    await expect(applySettingsPatch({ jarvisPi: 'wake' } as unknown as FastifyRequest, patch, new AbortController().signal))
      .rejects.toThrow('Personal Memory preferences');
  });

  it('accepts a bounded About me field and includes it in global reads', async () => {
    expect(validateSettingsPatch({ aboutMe: { text: 'Dan prefers a short morning summary.' } })).toEqual({
      aboutMe: { text: 'Dan prefers a short morning summary.' },
    });
    expect(validateSettingsPatch({ aboutMe: { text: 'x'.repeat(3_001) } })).toBeNull();
    const settings = await readSettings({
      read: async () => ({ 'profile.about_me': JSON.stringify('Dan prefers a short morning summary.') }),
      write: async () => {},
    });
    expect(settings.aboutMe.text).toBe('Dan prefers a short morning summary.');
    expect(settings.aboutMe.interview).toBe(true);
    expect(validateSettingsPatch({ aboutMe: { interview: false } })).toEqual({ aboutMe: { interview: false } });
  });

  it('keeps profile edits interactive-only and rejects them through update_settings', async () => {
    expect(updateProfileTool.name).toBe('update_profile');
    expect(isWakeTool(updateProfileTool.name)).toBe(false);
    expect(isWakeTool('vault_write')).toBe(false);
  });

  it('keeps response length and treats retired modeInstructions as an empty compatibility no-op while rejecting tone and Style', async () => {
    expect(validateSettingsPatch({ personality: { responseStyle: 'balanced' } })).toEqual({
      personality: { responseStyle: 'balanced' },
    });
    expect(validateSettingsPatch({ personality: { modeInstructions: { away: 'Keep brief' } } })).toEqual({
      personality: { modeInstructions: { away: 'Keep brief' } },
    });
    expect(flattenSettings({ personality: { modeInstructions: { present: 'Hi', away: 'Keep brief', on_the_move: 'Drive' } } })).toEqual([]);
    expect(settingsStoreKeys.some((key) => key.startsWith('personality.modeInstructions.'))).toBe(false);
    expect(settingsFieldsForCatalogue(fallbackModelCatalogue(), defaultSettings)
      .some((field) => field.path.startsWith('personality.modeInstructions'))).toBe(false);
    expect(validateSettingsPatch({ personality: { tone: 'warm' } })).toBeNull();
    expect(validateSettingsPatch({ personality: { customInstructions: 'Old Style notes' } })).toBeNull();
    const settings = await readSettings({
      read: async () => ({
        'personality.tone': JSON.stringify('playful'),
        'personality.custom_instructions': JSON.stringify('Old Style notes'),
        'personality.modeInstructions.present': JSON.stringify('Stored present text'),
        'personality.modeInstructions.away': JSON.stringify('Stored away text'),
        'personality.modeInstructions.on_the_move': JSON.stringify('Stored driving text'),
      }),
      write: async () => {},
    });
    expect(settings.personality).toEqual({
      responseStyle: 'concise',
      modeInstructions: { present: '', away: '', on_the_move: '' },
    });
  });
});
