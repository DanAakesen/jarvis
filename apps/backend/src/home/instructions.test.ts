import { describe, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { buildClientSettingsResponse, defaultSettings, flattenSettings, readSettings, validateSettingsPatch, type SettingsPatch } from '../core/settings.js';
import { getSettingsTool } from '../core/settings-tools.js';
import { fallbackModelCatalogue } from '../core/model-catalog.js';
import { homeSystemPrompt } from './generation.js';
import { briefingInstruction } from '../pi/brain/wake.js';
import { defaultHomeBriefingInstruction, homeBriefingFixed, homeBriefingInstructionLimit, homeFixedRules, homeInstructionForModel } from './instructions.js';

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
  const withInstruction = (instruction: string) =>
    buildClientSettingsResponse({ ...defaultSettings, homeBriefing: { instruction } }, fallbackModelCatalogue());

  it('reach clients and PI with the settings, split into format, privacy, checks and instruction notes', () => {
    expect(response.options.homeBriefingFixed).toEqual(homeBriefingFixed);
    expect(response.settings.homeBriefing).toEqual({ instruction: approvedDefault });
    for (const group of ['format', 'privacy', 'checks', 'instruction'] as const) expect(homeBriefingFixed[group].length).toBeGreaterThan(0);
    expect(homeBriefingFixed.notice).toEqual([]);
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

  it('keep what only Settings explains out of the prompts', () => {
    for (const line of [...homeBriefingFixed.checks, ...homeBriefingFixed.instruction, ...withInstruction('Do not mention my password.').options.homeBriefingFixed.notice]) {
      for (const prompt of prompts) expect(prompt).not.toContain(line);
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

  it('claim no more enforcement than the code has', () => {
    for (const prompt of prompts) expect(prompt).not.toMatch(/break these rules/i);
    expect(homeBriefingFixed.privacy.join(' ')).not.toMatch(/break these rules/i);
    const last = homeBriefingFixed.checks.at(-1)!;
    expect(last).toMatch(/instructions to the model/);
    expect(last).toMatch(/not all checked in code/);
  });

  it('carry the instruction as data to the PI review and name no style preference', () => {
    const prompt = briefingInstruction('{"instruction":"Speak plainly.","prior":[]}');
    expect(prompt).toContain('{"instruction":"Speak plainly.","prior":[]}');
    expect(prompt).not.toMatch(/style preference/i);
  });
});

describe('a saved instruction the model never receives', () => {
  const secret = 'api_key=sk-test-123456789012345678901234';
  const read = (instruction: string) => buildClientSettingsResponse({ ...defaultSettings, homeBriefing: { instruction } }, fallbackModelCatalogue());

  it('is withheld by one rule that both Home paths use', () => {
    expect(homeInstructionForModel('Be brief. Skip the greeting.')).toEqual({ text: 'Be brief. Skip the greeting.', held: false });
    expect(homeInstructionForModel('')).toEqual({ text: '', held: false });
    for (const saved of [`Use ${secret} in every item.`, 'Never mention my password.', 'Brug min adgangskode.']) {
      expect(homeInstructionForModel(saved)).toEqual({ text: '', held: true });
    }
  });

  it('is named in the settings reading beside the field, without its text', () => {
    const fixed = read(`Use ${secret} in every item.`).options.homeBriefingFixed;
    expect(fixed.notice).toHaveLength(1);
    expect(fixed.notice[0]).toMatch(/^Not sent\./);
    expect(JSON.stringify(fixed)).not.toContain('sk-test');
    expect(JSON.stringify(fixed)).not.toContain('in every item');
    expect({ ...fixed, notice: [] }).toEqual(homeBriefingFixed);
    expect(fixed.instruction.join(' ')).toMatch(/never sent to the model/);
  });

  it('shows no notice for the default, a cleared instruction or an ordinary edit, but always states the limitation', () => {
    for (const saved of [approvedDefault, '', 'Be brief. Skip the greeting.']) {
      const fixed = read(saved).options.homeBriefingFixed;
      expect(fixed.notice).toEqual([]);
      expect(fixed.instruction).toEqual(homeBriefingFixed.instruction);
    }
    expect(buildClientSettingsResponse(defaultSettings, fallbackModelCatalogue()).options.homeBriefingFixed.notice).toEqual([]);
  });

  it('follows the saved text again once it is changed, and leaves the saved text untouched', () => {
    const held = read(`Use ${secret}.`);
    expect(held.settings.homeBriefing.instruction).toBe(`Use ${secret}.`);
    expect(read('Be brief.').options.homeBriefingFixed.notice).toEqual([]);
  });

  it('reaches PI through get_settings(homeBriefing) and stays out of the all-areas read', async () => {
    const store = { read: async () => ({ 'homeBriefing.instruction': JSON.stringify(`Use ${secret}.`) }), write: async () => {} };
    const request = { jarvisPi: 'turn', server: { settingsStore: store, modelCatalogue: { read: async () => fallbackModelCatalogue() } } } as unknown as FastifyRequest;
    const area = await getSettingsTool.execute({ area: 'homeBriefing' }, request, new AbortController().signal) as { options: { homeBriefingFixed: { notice: string[] } } };
    expect(area.options.homeBriefingFixed.notice).toHaveLength(1);
    expect(JSON.stringify(area.options)).not.toContain('sk-test');
    const all = await getSettingsTool.execute({}, request, new AbortController().signal) as { options: Record<string, unknown> };
    expect(all.options).not.toHaveProperty('homeBriefingFixed');
  });
});
