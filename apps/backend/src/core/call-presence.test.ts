import { afterEach, expect, it, vi } from 'vitest';
import { createCallRecovery, holdCallPresence, type CallPresence } from './call-presence.js';
import { createMemoryCallDatabase } from './call-presence.testkit.js';

afterEach(() => { vi.useRealTimers(); });

it('registers an ordinary call again after a failure, and releases it even when the call ended first', async () => {
  vi.useFakeTimers();
  const release = vi.fn(async () => {});
  let answer: (held: { release: typeof release }) => void = () => {};
  const enter = vi.fn<CallPresence['enter']>().mockRejectedValueOnce(new Error('down'))
    .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  const failed = vi.fn();
  const hold = holdCallPresence({ enter }, 'dan', failed);
  await vi.advanceTimersByTimeAsync(5_000);
  expect([enter.mock.calls.length, failed.mock.calls.length]).toEqual([2, 1]);
  const released = hold.release();
  answer({ release });
  await released;
  expect(release).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(enter).toHaveBeenCalledTimes(2);
});

it('lets an end mark only the recorded conversation, and only its owner read it', async () => {
  const records = createCallRecovery(createMemoryCallDatabase().process().settings)!;
  const record = { jarvisSessionId: '8', login: 'login', holder: 'server', ended: false };
  await records.write('dan', 'iphone', record);
  await records.end('dan', 'iphone', '7');
  expect(await records.read('dan', 'iphone')).toEqual(record);
  expect(await records.read('someone', 'iphone')).toBeUndefined();
  await records.end('dan', 'iphone', '8');
  expect(await records.read('dan', 'iphone')).toEqual({ ...record, ended: true });
});
