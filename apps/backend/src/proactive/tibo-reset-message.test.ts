import { describe, expect, it } from 'vitest';
import { formatTiboResetPost } from './tibo-reset-message.js';

function format(text: string, createdAt = '2026-12-01T06:13:00Z') {
  return formatTiboResetPost({ id: '123', text, createdAt });
}

describe('Tibo reset alert', () => {
  it('gives the reset time on the Danish date, even when the post date differs in California', () => {
    const message = format('Global reset tomorrow around 4pm PST.');
    expect(message).toContain('around 2 Dec, 01:00 Copenhagen time');
    expect(message).toContain('Tibo on X · 1 Dec, 07:13 Copenhagen time');
    expect(message).toContain('https://x.com/thsottiaux/status/123');
  });

  it('uses both regions’ daylight-saving rules during the March transition', () => {
    expect(format('Codex reset today at 4pm PT', '2026-03-15T15:00:00Z')).toContain('16 Mar, 00:00');
  });

  it.each(['The reset is done.', 'We are resetting all Codex limits by end of day.', 'Tomorrow, we reset again. Details to follow.', 'Your usage limits are restored!'])(
    'preserves the source wording without inventing a scheduled time: %s', text => {
      expect(format(text)).toMatch(/^Codex reset update\n/);
      expect(format(text)).toContain(text);
    },
  );

  it('keeps long post alerts small and retains the original link', () => {
    const result = format('Global reset. ' + 'More details. '.repeat(500))!;
    expect(result.length).toBeLessThan(1500);
    expect(result).toMatch(/…\nTibo on X/);
    expect(result).toMatch(/\/status\/123$/);
  });

  it('falls back to the source link when the post cannot be quoted into chat', () => {
    const result = format('Global reset tomorrow around 4pm PST. Did anyone change their API key?')!;
    expect(result).toContain('around 2 Dec, 01:00 Copenhagen time');
    expect(result).not.toContain('API key');
    expect(result).toMatch(/\/status\/123$/);
  });

  it.each(['Codex is looking good.', 'How do you reset a local Git branch?', 'Taking a break today at 4pm PT.'])(
    'ignores unrelated news: %s', text => expect(format(text)).toBeNull(),
  );
});
