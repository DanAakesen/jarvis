import { expect, it } from 'vitest';
import { checkAgentContract } from './agent-contract.js';
import { defaultSettings } from './settings.js';
import { identityContract } from './identity-composition.js';

it('retires the legacy tone, Style, and modeInstructions fields on /agent/settings at contract revision 3', async () => {
  expect(identityContract.revision).toBe(3);
  const personality = { responseStyle: defaultSettings.personality.responseStyle };
  const check = (value: unknown) => checkAgentContract([], async () => ({
    ...defaultSettings, personality: value,
    research: { timeoutSeconds: 30 }, capabilityInstructions: '',
  }));
  expect(await check(personality)).toEqual({ status: 'ok' });
  expect(await check({ ...personality, tone: 'direct' })).toMatchObject({ status: 'down' });
  expect(await check({ ...personality, customInstructions: 'Old Style notes' })).toMatchObject({ status: 'down' });
  expect(await check(defaultSettings.personality)).toMatchObject({ status: 'down' });
});

it('checks the Soul against the same Unicode limit the owner can save', async () => {
  const check = (description: string) => checkAgentContract([], async () => ({
    ...defaultSettings,
    personality: { responseStyle: defaultSettings.personality.responseStyle },
    identity: { description },
    research: { timeoutSeconds: 30 }, capabilityInstructions: '',
  }));
  expect(await check('🌍'.repeat(3_000))).toEqual({ status: 'ok' });
  expect(await check('a'.repeat(3_001))).toMatchObject({ status: 'down' });
});
