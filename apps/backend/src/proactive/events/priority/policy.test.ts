import { describe, expect, it } from 'vitest';
import {
  createMemoryPriorityPolicyStore, DEFAULT_PRIORITY_POLICY_TEXT, PriorityPolicyConflictError, PriorityPolicyInvalidError,
} from './policy.js';
import { NOW } from './priority.testkit.js';

const LATER = new Date(NOW.getTime() + 60_000);

describe('priority policy store', () => {
  it('is append-only, so every edit is a new version and the old ones stay readable; a stale save is refused and a no-op makes no version', async () => {
    const store = createMemoryPriorityPolicyStore();
    expect(await store.current()).toMatchObject({ version: 1, text: DEFAULT_PRIORITY_POLICY_TEXT });
    expect((await store.update({ floorScore: 10, text: DEFAULT_PRIORITY_POLICY_TEXT }, 1, NOW)).version).toBe(1);

    const second = await store.update({ text: 'Mail matters most and comes first. Everything else scores low.' }, 1, NOW);
    const third = await store.update({ floorScore: 20 }, 2, LATER);
    expect([second.version, third.version]).toEqual([2, 3]);
    expect((await store.at(1))?.text).toBe(DEFAULT_PRIORITY_POLICY_TEXT);
    expect((await store.at(2))?.floorScore).toBe(10);
    expect(await store.at(3)).toMatchObject({ floorScore: 20, text: second.text });

    await expect(store.update({ floorScore: 30 }, 2, LATER)).rejects.toBeInstanceOf(PriorityPolicyConflictError);
    expect((await store.current()).floorScore).toBe(20);
  });

  it('moves a stored policy that is still an earlier default to the current default as a new version, and leaves an edited one alone', async () => {
    const v1 = DEFAULT_PRIORITY_POLICY_TEXT.split('\n').filter((line) => !line.startsWith('6. ') && !line.startsWith('7. ')).join('\n');
    const v2 = DEFAULT_PRIORITY_POLICY_TEXT.split('\n').filter((line) => !line.startsWith('7. ')).join('\n');
    expect(DEFAULT_PRIORITY_POLICY_TEXT).toContain('a payment or cancellation deadline, scores at least 60, also when the sender is automated.');
    expect(DEFAULT_PRIORITY_POLICY_TEXT).toContain('matched post from an X watch the owner configured scores at least 55');
    for (const earlier of [v1, v2]) {
      const unedited = createMemoryPriorityPolicyStore();
      await unedited.update({ text: earlier, floorScore: 20 }, 1, NOW);
      expect(await unedited.current()).toMatchObject({ version: 3, text: DEFAULT_PRIORITY_POLICY_TEXT, floorScore: 20 });
      expect((await unedited.at(2))?.text).toBe(earlier);
      expect((await unedited.current()).version).toBe(3);
    }

    const edited = createMemoryPriorityPolicyStore();
    const own = `${v2}\nMail from a club the owner belongs to matters too.`;
    await edited.update({ text: own }, 1, NOW);
    expect(await edited.current()).toMatchObject({ version: 2, text: own });
  });

  it('refuses a floor that would close nearly everything, a text too short to mean anything and a half-life of seconds, and stores nothing', async () => {
    const store = createMemoryPriorityPolicyStore();
    for (const patch of [{ floorScore: 91 }, { text: 'too short' }, { halfLifeMinutes: 5 }]) {
      await expect(store.update(patch, 1, NOW)).rejects.toBeInstanceOf(PriorityPolicyInvalidError);
    }
    expect((await store.current()).version).toBe(1);
  });
});
