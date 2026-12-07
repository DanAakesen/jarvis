import { expect, it } from 'vitest';
import { checkAgentContract } from './agent-contract.js';
import { defaultSettings } from './settings.js';
import { identityContract } from './identity-composition.js';

it('retires the legacy tone and Style fields at contract revision 3', async () => {
  expect(identityContract.revision).toBe(3);
  const check = (personality: unknown) => checkAgentContract([], async () => ({
    ...defaultSettings, personality, mode: 'present', awayMode: false,
    changedAt: null, research: { timeoutSeconds: 30 }, capabilityInstructions: '',
  }));
  expect(await check(defaultSettings.personality)).toEqual({ status: 'ok' });
  expect(await check({ ...defaultSettings.personality, tone: 'direct' })).toMatchObject({ status: 'down' });
  expect(await check({ ...defaultSettings.personality, customInstructions: 'Old Style notes' })).toMatchObject({ status: 'down' });
});

it('checks the Soul against the same Unicode limit the owner can save', async () => {
  const check = (description: string) => checkAgentContract([], async () => ({
    ...defaultSettings, identity: { description }, mode: 'present', awayMode: false,
    changedAt: null, research: { timeoutSeconds: 30 }, capabilityInstructions: '',
  }));
  expect(await check('🌍'.repeat(3_000))).toEqual({ status: 'ok' });
  expect(await check('a'.repeat(3_001))).toMatchObject({ status: 'down' });
});
