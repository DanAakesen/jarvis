import { describe, expect, it } from 'vitest';
import { readSettings, validateSettingsPatch } from './settings.js';
import { updateProfileTool } from './settings-tools.js';
import { isWakeTool } from './tool-registry.js';

describe('shared profile settings', () => {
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
  });

  it('keeps response length and mode instructions but rejects retired tone and Style fields', async () => {
    expect(validateSettingsPatch({ personality: { responseStyle: 'balanced' } })).toEqual({
      personality: { responseStyle: 'balanced' },
    });
    expect(validateSettingsPatch({ personality: { tone: 'warm' } })).toBeNull();
    expect(validateSettingsPatch({ personality: { customInstructions: 'Old Style notes' } })).toBeNull();
    const settings = await readSettings({
      read: async () => ({
        'personality.tone': JSON.stringify('playful'),
        'personality.custom_instructions': JSON.stringify('Old Style notes'),
      }),
      write: async () => {},
    });
    expect(settings.personality).toEqual({
      responseStyle: 'concise',
      modeInstructions: expect.any(Object),
    });
  });
});
