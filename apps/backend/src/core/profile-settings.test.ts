import { describe, expect, it, vi } from 'vitest';
import { defaultSettings, flattenSettings, readSettings, validateSettingsPatch, type SettingsPatch } from './settings.js';
import { fallbackModelCatalogue } from './model-catalog.js';
import { applySettingsPatch, getSettingsTool, updateProfileTool, updateSettingsTool } from './settings-tools.js';
import { confirmToolCall } from './tool-calls.js';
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

  it('keeps the shared-view Instructions text visible, editable and bounded, also through update_settings in Chat', async () => {
    const stored: Record<string, string> = {};
    const store = {
      read: async () => stored,
      write: async (patch: SettingsPatch) => {
        for (const { key, value } of flattenSettings(patch)) stored[key] = value;
      },
    };
    const exact = 'While Dan shares his camera or screen, use your judgment to notice and respond to what matters, even when he hasn\'t asked you to watch for anything. When Dan asks you to watch for something and react, register the request once. Report relevant observations from the shared camera or screen as they occur, without waiting for another spoken instruction.';
    expect((await readSettings(store)).voice.sharedViewInstruction).toBe(exact);
    expect(defaultSettings.voice.sharedViewInstruction).toBe(exact);

    const edit = { voice: { sharedViewInstruction: 'Tell me only when a build fails.' } };
    expect(validateSettingsPatch(edit)).toEqual(edit);
    expect(validateSettingsPatch({ voice: { sharedViewInstruction: '' } })).toEqual({ voice: { sharedViewInstruction: '' } });
    for (const bad of ['x'.repeat(2_001), 'bell\u0007', 7, null]) expect(validateSettingsPatch({ voice: { sharedViewInstruction: bad } })).toBeNull();

    const request = {
      server: { settingsStore: store, modelCatalogue: { read: async () => fallbackModelCatalogue() }, nowEventHub: { publish: vi.fn() } },
    } as unknown as FastifyRequest;
    await applySettingsPatch(request, edit, new AbortController().signal);
    expect(stored['voice.shared_view_instruction']).toBe(JSON.stringify('Tell me only when a build fails.'));
    expect((await readSettings(store)).voice.sharedViewInstruction).toBe('Tell me only when a build fails.');
    // A blank text is kept as the owner's choice and is not replaced by the default.
    await applySettingsPatch(request, { voice: { sharedViewInstruction: '' } }, new AbortController().signal);
    expect((await readSettings(store)).voice.sharedViewInstruction).toBe('');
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

  it('writes work calendar mirror and event alerts via update_settings and returns masked owner-worded confirmations', async () => {
    const stored: Record<string, string> = {};
    const store = {
      read: async () => stored,
      write: async (patch: SettingsPatch) => {
        for (const { key, value } of flattenSettings(patch)) stored[key] = value;
      },
      readInternal: async (key: string) => stored[key],
      writeInternal: async (key: string, value: string) => { stored[key] = value; },
    };
    const onCalendarWorkMirrorChanged = vi.fn(async () => {});
    const request = {
      jarvisPi: 'turn',
      server: {
        settingsStore: store,
        modelCatalogue: { read: async () => fallbackModelCatalogue() },
        nowEventHub: { publish: vi.fn() },
        onCalendarWorkMirrorChanged,
      },
    } as unknown as FastifyRequest;
    const signal = new AbortController().signal;

    const mirrorInput = { settings: { calendar: { workMirrorEmail: 'owner@example.com' } } };
    const mirrorResult = await updateSettingsTool.execute(mirrorInput, request, signal);
    expect(stored['calendar.work_mirror_email']).toBe(JSON.stringify('owner@example.com'));
    expect(onCalendarWorkMirrorChanged).toHaveBeenCalledOnce();
    const mirrorConfirmation = confirmToolCall('update_settings', 'ok', mirrorResult, {
      effect: 'action', receipt: updateSettingsTool.receipt, input: mirrorInput,
    });
    expect(mirrorConfirmation).toBe('Work calendar mirror is on for o***@example.com.');
    expect(mirrorConfirmation).not.toContain('owner@example.com');

    const alertInput = { settings: { calendar: { eventAlerts: true } } };
    const alertResult = await updateSettingsTool.execute(alertInput, request, signal);
    expect(stored['calendar.event_alerts']).toBe('true');
    expect(confirmToolCall('update_settings', 'ok', alertResult, {
      effect: 'action', receipt: updateSettingsTool.receipt, input: alertInput,
    })).toBe('Event alerts are on.');

    const offInput = { settings: { calendar: { workMirrorEmail: '', eventAlerts: false } } };
    const offResult = await updateSettingsTool.execute(offInput, request, signal);
    expect(confirmToolCall('update_settings', 'ok', offResult, {
      effect: 'action', receipt: updateSettingsTool.receipt, input: offInput,
    })).toBe('Work calendar mirror is off. Event alerts are off.');

    // Never claim the mirror is on when the returned settings did not persist the address.
    expect(confirmToolCall('update_settings', 'ok', offResult, {
      effect: 'action', receipt: updateSettingsTool.receipt, input: mirrorInput,
    })).toBe('Nothing was changed.');
  });

  it('includes plain descriptions for work calendar mirror and event alert fields in get_settings(calendar)', async () => {
    const store = { read: async () => ({}), write: async () => {} };
    const request = {
      jarvisPi: 'turn',
      server: { settingsStore: store, modelCatalogue: { read: async () => fallbackModelCatalogue() } },
    } as unknown as FastifyRequest;
    const result = await getSettingsTool.execute({ area: 'calendar' }, request, new AbortController().signal) as {
      fields: { path: string; description?: string }[];
    };
    const byPath = new Map(result.fields.map((field) => [field.path, field.description ?? '']));
    expect(byPath.get('calendar.workMirrorEmail')).toMatch(/work calendar mirror/iu);
    expect(byPath.get('calendar.workMirrorEmail')).toMatch(/100 upcoming/iu);
    expect(byPath.get('calendar.workMirrorPrivate')).toMatch(/private/iu);
    expect(byPath.get('calendar.eventAlerts')).toMatch(/push notification/iu);
    expect(byPath.get('calendar.eventAlerts')).toMatch(/Not email/iu);
  });
});
