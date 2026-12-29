import { describe, expect, it } from 'vitest';
import { failureCopy } from '@jarvis/contracts';
import { releaseFinishedReplays, RecoverableChat } from './recoverable-chat.js';

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const user = frame('user', { id: '42' });
const done = frame('done', { id: '43', text: 'Hello' });

async function* frames(...values: string[]): AsyncGenerator<string> { for (const value of values) yield value; }

async function replay(chat: RecoverableChat): Promise<string> {
  let text = '';
  for await (const chunk of chat.stream()) text += String(chunk);
  return text;
}

describe('RecoverableChat', () => {
  it('replays a finished turn in order', async () => {
    const chat = new RecoverableChat('7', '42');
    await chat.run(frames(user, frame('delta', { text: 'Hel' }), done));
    expect(await replay(chat)).toBe(`${user}${frame('delta', { text: 'Hel' })}${done}`);
  });

  it('never follows a saved reply with an error, so the turn cannot be called failed afterwards', async () => {
    const chat = new RecoverableChat('7', '42');
    await chat.run(frames(user, done, frame('error', { error: 'late' })));
    const text = await replay(chat);
    expect(text).toContain('event: done');
    expect(text).not.toContain('event: error');
  });

  it('adds no interruption error when the source fails after the saved reply', async () => {
    const chat = new RecoverableChat('7', '42');
    async function* source(): AsyncGenerator<string> { yield user; yield done; throw new Error('late failure'); }
    await expect(chat.run(source())).rejects.toThrow('late failure');
    expect(await replay(chat)).not.toContain('event: error');
  });

  it('still reports a failure that happens before the reply, in plain words', async () => {
    const chat = new RecoverableChat('7', '42');
    async function* source(): AsyncGenerator<string> { yield user; throw new Error('boom'); }
    await expect(chat.run(source())).rejects.toThrow('boom');
    const text = await replay(chat);
    expect(text).toContain(frame('error', { error: failureCopy.cut_off.chat }));
    expect(text).not.toContain('boom');
  });

  it('stops a turn that overflows the replay before its reply, with a plain error', async () => {
    const chat = new RecoverableChat('7', '42');
    const big = frame('delta', { text: 'x'.repeat(600 * 1024) });
    await chat.run(frames(user, big, big, done));
    const text = await replay(chat);
    expect(chat.controller.signal.aborted).toBe(true);
    expect(text).toContain(frame('error', { error: failureCopy.reply_too_long.chat }));
    expect(text).not.toContain('event: done');
  });

  it('always keeps the done frame of a saved reply, even when the replay is already full', async () => {
    const chat = new RecoverableChat('7', '42');
    const nearlyFull = frame('delta', { text: 'x'.repeat(900 * 1024) });
    const reply = frame('done', { id: '43', text: 'y'.repeat(300 * 1024) });
    await chat.run(frames(user, nearlyFull, reply));
    const text = await replay(chat);
    expect(chat.controller.signal.aborted).toBe(false);
    expect(text).toContain('event: done');
    expect(text).not.toContain('event: error');
  });

  const saved = (event: string, id: string, size: number, fill = 'x') =>
    frame(event, { id, text: 'kept words', blocks: [{ value: fill.repeat(size) }], nativeResults: [{ blockId: id }] });
  const withoutDetail = (event: string, id: string) => frame(event, { id, text: 'kept words', detailOmitted: true });

  it.each(['continued', 'interrupted'])('keeps a large saved %s reply whole and lets the next turn finish', async event => {
    const chat = new RecoverableChat('7', '42');
    const all = [user, saved(event, '43', 3 * 1024 * 1024), frame('delta', { text: 'Next' }), done];
    await chat.run(frames(...all));
    expect(chat.controller.signal.aborted).toBe(false);
    expect(await replay(chat)).toBe(all.join(''));
    expect(await replay(chat)).toBe(all.join(''));
  });

  it('still caps unsaved progress after a saved reply', async () => {
    const chat = new RecoverableChat('7', '42');
    const progress = frame('delta', { text: 'x'.repeat(600 * 1024) });
    await chat.run(frames(user, saved('continued', '43', 2 * 1024 * 1024), progress, progress, done));
    const text = await replay(chat);
    expect(chat.controller.signal.aborted).toBe(true);
    expect(text).toContain('event: continued');
    expect(text).toContain(frame('error', { error: failureCopy.reply_too_long.chat }));
    expect(text).not.toContain('event: done');
  });

  it('keeps a whole turn under the 16 MiB the web and iPhone read, counting multibyte replies and done', async () => {
    const chat = new RecoverableChat('7', '42');
    const progress = frame('delta', { text: 'x'.repeat(900 * 1024) });
    // 1.5 Mi characters but 4.5 MiB on the wire: two fit in the 13 MiB for whole replies.
    const reply = (event: string, id: string) => saved(event, id, 1.5 * 1024 * 1024, '€');
    const first = reply('continued', '43'), second = reply('interrupted', '45');
    await chat.run(frames(user, progress, first, second, reply('continued', '47'), reply('done', '49')));
    const text = await replay(chat);
    expect(chat.controller.signal.aborted).toBe(false);
    expect(text).toBe(`${user}${progress}${first}${second}${withoutDetail('continued', '47')}${withoutDetail('done', '49')}`);
    expect(Buffer.byteLength(text)).toBeLessThan(16 * 1024 * 1024);
  });

  it('sends the largest stored reply whole and withholds the detail of an event Windows would refuse', async () => {
    const largest = saved('done', '43', 4 * 1024 * 1024 - 1024, '€');
    const chat = new RecoverableChat('7', '42');
    await chat.run(frames(user, largest));
    expect(await replay(chat)).toBe(`${user}${largest}`);

    const over = new RecoverableChat('7', '42');
    await over.run(frames(user, saved('done', '43', 6 * 1024 * 1024)));
    expect(await replay(over)).toBe(`${user}${withoutDetail('done', '43')}`);
  });

  // About 12 MiB held: V8 keeps a string at up to two bytes per character.
  const big = (id: string) => saved('done', id, 6 * 1024 * 1024 - 1024);
  const turnOf = async (id: string, ...values: string[]) => {
    const chat = new RecoverableChat('7', id);
    await chat.run(frames(...values));
    return chat;
  };
  const held = (turns: RecoverableChat[]) => turns.reduce((total, turn) => total + turn.heldBytes, 0);
  const limit = 64 * 1024 * 1024;

  it('holds at most 64 MiB of finished turns, giving up the oldest saved ones first', async () => {
    const turns: RecoverableChat[] = [];
    for (let index = 0; index < 20; index += 1) {
      turns.push(await turnOf(String(index), user, big(String(index))));
      releaseFinishedReplays(turns);
      expect(held(turns)).toBeLessThanOrEqual(limit);
    }
    expect(turns.map(turn => turn.released)).toEqual(turns.map((_, index) => index < 15));
    expect(await replay(turns[19]!)).toBe(`${user}${big('19')}`);
  });

  it('never gives up a turn that is running, being read, unsaved, holding an invitation or small', async () => {
    const running = new RecoverableChat('7', 'running');
    const more = Promise.withResolvers<void>();
    const run = running.run((async function* () { yield user; yield saved('continued', '1', 6 * 1024 * 1024 - 1024); await more.promise; })());
    const read = await turnOf('read', user, big('2'));
    const reader = read.stream();
    // The write of the answer failed: the words streamed before it exist only here.
    const unsaved = await turnOf('unsaved', user, saved('continued', '3', 6 * 1024 * 1024 - 1024),
      frame('delta', { text: 'only here' }), frame('error', { error: 'lost' }));
    const invited = await turnOf('invited', user, frame('food_invitation', { id: 'x' }), big('4'));
    const small = await turnOf('small', user, saved('done', '5', 512 * 1024));
    const newer: RecoverableChat[] = [];
    for (let index = 0; index < 8; index += 1) newer.push(await turnOf(`new-${index}`, user, big(`n${index}`)));
    const all = [running, read, unsaved, invited, small, ...newer];
    releaseFinishedReplays(all);
    expect([running, read, unsaved, invited, small].map(turn => turn.released)).toEqual([false, false, false, false, false]);
    // Release stops at the limit: the 37 MiB that only memory or a reader still needs leaves room for the two newest.
    expect(newer.map(turn => turn.released)).toEqual(newer.map((_, index) => index < 6));
    expect(held(all.filter(turn => turn !== running))).toBeLessThanOrEqual(limit);
    expect(await replay(unsaved)).toContain('only here');

    const closed = new Promise(resolve => reader.once('close', resolve));
    reader.destroy();
    await closed;
    // Its reader is gone, so it is now the oldest that may go.
    newer.push(await turnOf('after', user, big('a')));
    releaseFinishedReplays([...all, newer.at(-1)!]);
    expect(read.released).toBe(true);
    more.resolve();
    await run;
  });
});
