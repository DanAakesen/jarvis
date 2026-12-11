import { describe, expect, it, vi } from 'vitest';
import { flattenSettings, readSettings, validateSettingsPatch, type SettingsPatch } from './settings.js';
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

  it('keeps calendar event alerts off until the owner switches them on, also through update_settings in Chat', async () => {
    const stored: Record<string, string> = {};
    const store = {
      read: async () => stored,
      write: async (patch: SettingsPatch) => {
        for (const { key, value } of flattenSettings(patch)) stored[key] = value;
      },
    };
    expect((await readSettings(store)).calendar.eventAlerts).toBe(false);
    expect(validateSettingsPatch({ calendar: { eventAlerts: 'true' } })).toBeNull();
    const publish = vi.fn();
    const request = {
      server: { settingsStore: store, modelCatalogue: { read: async () => fallbackModelCatalogue() }, nowEventHub: { publish } },
    } as unknown as FastifyRequest;
    await applySettingsPatch(request, { calendar: { eventAlerts: true } }, new AbortController().signal);
    expect(stored['calendar.event_alerts']).toBe('true');
    expect((await readSettings(store)).calendar.eventAlerts).toBe(true);
    // The planner listens for this to plan the alerts at once.
    expect(publish).toHaveBeenCalledWith({ type: 'settings_changed' });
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

  it('validates calendar work mirror settings, defaults private visibility to true, and blocks wake edits', async () => {
    const stored: Record<string, string> = {};
    const store = { read: async () => stored, write: async () => {} };
    expect((await readSettings(store)).calendar).toEqual({ workMirrorEmail: '', workMirrorPrivate: true, eventAlerts: false });
    expect(validateSettingsPatch({ calendar: { workMirrorEmail: 'work@example.com' } })).toEqual({
      calendar: { workMirrorEmail: 'work@example.com' },
    });
    expect(validateSettingsPatch({ calendar: { workMirrorEmail: '' } })).toEqual({
      calendar: { workMirrorEmail: '' },
    });
    expect(validateSettingsPatch({ calendar: { workMirrorPrivate: false } })).toEqual({
      calendar: { workMirrorPrivate: false },
    });
    expect(validateSettingsPatch({ calendar: { workMirrorEmail: 'not-an-email' } })).toBeNull();
    expect(validateSettingsPatch({ calendar: { workMirrorEmail: ' work@example.com ' } })).toBeNull();
    expect(validateSettingsPatch({ calendar: { workMirrorPrivate: 'true' } })).toBeNull();
    stored['calendar.work_mirror_email'] = JSON.stringify('work@example.com');
    stored['calendar.work_mirror_private'] = 'false';
    expect((await readSettings(store)).calendar).toEqual({ workMirrorEmail: 'work@example.com', workMirrorPrivate: false, eventAlerts: false });
    await expect(applySettingsPatch({ jarvisPi: 'wake' } as unknown as FastifyRequest, { calendar: { workMirrorEmail: 'work@example.com' } }, new AbortController().signal))
      .rejects.toThrow('Work calendar mirror');
    await expect(applySettingsPatch({ jarvisPi: 'wake' } as unknown as FastifyRequest, { calendar: { workMirrorPrivate: false } }, new AbortController().signal))
      .rejects.toThrow('Work calendar mirror');
  });
});
