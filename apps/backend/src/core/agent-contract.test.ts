import { expect, it } from 'vitest';
import { checkAgentContract } from './agent-contract.js';
import { defaultSettings } from './settings.js';

it('checks the Soul against the same Unicode limit the owner can save', async () => {
  const check = (description: string) => checkAgentContract([], async () => ({
    ...defaultSettings, identity: { description }, mode: 'present', awayMode: false,
    changedAt: null, research: { timeoutSeconds: 30 }, capabilityInstructions: '',
  }));
  expect(await check('🌍'.repeat(3_000))).toEqual({ status: 'ok' });
  expect(await check('a'.repeat(3_001))).toMatchObject({ status: 'down' });
});
