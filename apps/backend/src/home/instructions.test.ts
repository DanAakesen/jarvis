import { describe, expect, it } from 'vitest';
import { buildClientSettingsResponse, defaultSettings, flattenSettings, readSettings, validateSettingsPatch, type SettingsPatch } from '../core/settings.js';
import { fallbackModelCatalogue } from '../core/model-catalog.js';
import { homeSystemPrompt } from './generation.js';
import { briefingInstruction } from '../pi/brain/wake.js';
import { defaultHomeBriefingInstruction, homeBriefingFixed, homeBriefingInstructionLimit, homeFixedRules } from './instructions.js';

const approvedDefault =
  'Speak naturally and directly to Dan. Use your understanding of his life, current circumstances, interests and evolving priorities to decide what would be meaningful to share. You may greet him, offer an observation, suggest something useful or ask a thoughtful question. Exercise your own judgement about what is relevant now.';
const retiredRule = ['Do not ask questions', 'Do not address anyone'];

// The calling pattern of the real store: PATCH flattens to rows and a read merges the rows over the defaults.
function memory() {
  const rows: Record<string, string> = {};
  return { rows, store: { read: async () => ({ ...rows }), write: async (patch: SettingsPatch) => { for (const { key, value } of flattenSettings(patch)) rows[key] = value; } } };
}
const save = async (store: ReturnType<typeof memory>['store'], instruction: string) => {
  const patch = validateSettingsPatch({ homeBriefing: { instruction } });
  expect(patch).not.toBeNull();
  await store.write(patch!);
};

describe('the Home briefing instruction setting', () => {
  it('reads as the approved text until it is saved, without storing it', async () => {
    const { rows, store } = memory();
    expect(defaultHomeBriefingInstruction).toBe(approvedDefault);
    expect((await readSettings(store)).homeBriefing.instruction).toBe(approvedDefault);
    expect(defaultSettings.homeBriefing.instruction).toBe(approvedDefault);
    expect(rows).toEqual({});
  });

  it('replaces the default with an edit and returns the edit after a reload', async () => {
    const { rows, store } = memory();
    await save(store, 'Be brief. Skip the greeting.');
    expect(rows['homeBriefing.instruction']).toBe(JSON.stringify('Be brief. Skip the greeting.'));
    expect((await readSettings(store)).homeBriefing.instruction).toBe('Be brief. Skip the greeting.');
    expect((await readSettings({ read: async () => ({ ...rows }), write: async () => {} })).homeBriefing.instruction).toBe('Be brief. Skip the greeting.');
  });

  it('keeps an intentionally cleared instruction empty instead of bringing the default back', async () => {
    const { store } = memory();
    await save(store, '');
    expect((await readSettings(store)).homeBriefing.instruction).toBe('');
  });

  it('leaves the calendar Daily brief instruction and the other saved edits alone', async () => {
    const { store } = memory();
    await store.write({ homeBrief: { instruction: 'Daily only.' }, aboutMe: { text: 'Dan likes trails.' } } as SettingsPatch);
    await save(store, 'Home only.');
    const read = await readSettings(store);
    expect(read.homeBrief.instruction).toBe('Daily only.');
    expect(read.aboutMe.text).toBe('Dan likes trails.');
    expect(read.homeBriefing.instruction).toBe('Home only.');
  });

  it('accepts exactly the limit and refuses more, other fields and non-text', () => {
    expect(validateSettingsPatch({ homeBriefing: { instruction: 'x'.repeat(homeBriefingInstructionLimit) } })).not.toBeNull();
    expect(validateSettingsPatch({ homeBriefing: { instruction: 'x'.repeat(homeBriefingInstructionLimit + 1) } })).toBeNull();
    expect(validateSettingsPatch({ homeBriefing: { instruction: 7 } })).toBeNull();
    expect(validateSettingsPatch({ homeBriefing: { voice: 'warm' } })).toBeNull();
    expect(validateSettingsPatch({ homeBriefing: { instruction: 'bell\u0007' } })).toBeNull();
  });
});

describe('the fixed Home rules shown read-only', () => {
  const strip = (line: string) => line.replace(/^When (Jarvis generates Home itself|PI builds Home in a review): /, '');
  const response = buildClientSettingsResponse(defaultSettings, fallbackModelCatalogue());
  const prompts = [homeSystemPrompt, briefingInstruction('{"instruction":"x"}')];

  it('reach clients and PI with the settings, split into format and privacy', () => {
    expect(response.options.homeBriefingFixed).toEqual(homeBriefingFixed);
    expect(response.settings.homeBriefing).toEqual({ instruction: approvedDefault });
    expect(homeBriefingFixed.format.length).toBeGreaterThan(0);
    expect(homeBriefingFixed.privacy.length).toBeGreaterThan(0);
  });

  it('are the same lines the two outgoing prompts carry, so nothing about Home is hidden', () => {
    for (const line of [...homeBriefingFixed.format, ...homeBriefingFixed.privacy]) {
      expect(prompts.some(prompt => prompt.includes(strip(line)))).toBe(true);
    }
    for (const path of ['generator', 'review'] as const) {
      const prompt = path === 'generator' ? prompts[0]! : prompts[1]!;
      for (const rule of homeFixedRules(path)) expect(prompt).toContain(rule);
    }
  });

  it('label the lines that belong to one path only', () => {
    const labelled = [...homeBriefingFixed.format, ...homeBriefingFixed.privacy].filter(line => strip(line) !== line);
    expect(labelled.length).toBeGreaterThan(0);
    for (const line of labelled) expect(prompts.filter(prompt => prompt.includes(strip(line)))).toHaveLength(1);
  });

  it('no longer carry the retired rule or any built-in voice', () => {
    for (const prompt of prompts) {
      for (const rule of retiredRule) expect(prompt).not.toContain(rule);
      expect(prompt).not.toMatch(/companion|80%|dashboard|priority recital|generic motivation/i);
    }
    expect(JSON.stringify(homeBriefingFixed)).not.toMatch(retiredRule.join('|'));
    expect(approvedDefault).not.toContain(retiredRule[0]);
  });

  it('carry the instruction as data to the PI review and name no style preference', () => {
    const prompt = briefingInstruction('{"instruction":"Speak plainly.","prior":[]}');
    expect(prompt).toContain('{"instruction":"Speak plainly.","prior":[]}');
    expect(prompt).not.toMatch(/style preference/i);
  });
});
