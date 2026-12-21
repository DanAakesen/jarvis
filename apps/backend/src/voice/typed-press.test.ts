import { describe, expect, it } from 'vitest';
import { typedPressContext } from './typed-press.js';

describe('typed press context', () => {
  const mail = { accountId: 'acc', threadId: 'thr', messageId: 'msg', revision: 'rev' };

  it('keeps only the surface, tab and Mail message that give the words their meaning', () => {
    const origin = { surface: 'windows', tabId: 'tab-1', grant: 'grant-1', clientId: 'lease-1', epoch: 4 };
    expect(typedPressContext({ origin, mailSelection: mail })).toEqual({ surface: 'windows', tabId: 'tab-1', mail });
    expect(typedPressContext({ origin: { surface: 'windows' } })).toEqual({ surface: 'windows' });
    expect(typedPressContext({ mailSelection: mail })).toEqual({ mail });
  });

  it('has no context for a press typed with neither a Windows origin nor a Mail selection', () => {
    expect(typedPressContext({})).toBeUndefined();
  });
});
