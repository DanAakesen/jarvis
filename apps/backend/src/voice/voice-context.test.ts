import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProactiveContextRead, createVoiceHistory, VOICE_PROACTIVE_CONTEXT_MS, type VoiceProactiveFailure } from './voice-context.js';

afterEach(() => { vi.useRealTimers(); });

describe('the earlier turns of one call', () => {
  it('keeps the most recent turns in order, leaves out the current one, and puts a late question before the answer it prompted', () => {
    const history = createVoiceHistory();
    expect(history.format()).toBeUndefined();
    history.record('dan', 'd1', '  First question  ');
    history.record('jarvis', 'j1', 'First answer', 'd1');
    history.record('jarvis', 'j2', 'Second answer', 'd2');
    history.record('dan', 'd2', 'Second question');
    history.record('dan', 'blank', '   ');
    expect(history.format()).toBe('Dan: First question\nJarvis: First answer\nDan: Second question\nJarvis: Second answer');
    expect(history.format('d2')).toBe('Dan: First question\nJarvis: First answer\nJarvis: Second answer');
    history.record('dan', 'd1', 'First question, as finally transcribed');
    expect(history.format('d2')).toBe('Dan: First question, as finally transcribed\nJarvis: First answer\nJarvis: Second answer');
  });

  it.each([
    ['the later one is stored first', ['calendar', 'mail']],
    ['the earlier one is stored first', ['mail', 'calendar']],
  ])('quotes Dan in the order his words were stored, whichever was quoted first, when %s', (_name, recorded) => {
    for (const reported of [['calendar', 'mail'], ['mail', 'calendar']]) {
      const history = createVoiceHistory({ storedOrder: true });
      history.record('dan', 'greeting', 'Hello');
      for (const id of recorded) history.record('dan', id, id);
      history.record('jarvis', 'a1', 'About the mail', 'mail');
      history.record('jarvis', 'a2', 'About the calendar', 'calendar');
      history.stored('dan', 'greeting', '9');
      for (const id of reported) history.stored('dan', id, id === 'calendar' ? '10' : '20');
      expect(history.format()).toBe('Dan: Hello\nDan: calendar\nDan: mail\nJarvis: About the mail\nJarvis: About the calendar');
    }
  });

  it('is bounded in entries and in characters, and keeps the newest', () => {
    const history = createVoiceHistory();
    for (let n = 1; n <= 12; n += 1) history.record('dan', `d${n}`, `question ${n}`);
    expect(history.format()!.split('\n')).toEqual(Array.from({ length: 8 }, (_, index) => `Dan: question ${index + 5}`));
    history.record('jarvis', 'long', 'x'.repeat(5_000));
    const text = history.format()!;
    expect(text.length).toBeLessThanOrEqual(2_000);
    expect(text.endsWith('x'.repeat(100))).toBe(true);
  });
});

describe('the owner\'s proactive context for one turn', () => {
  const read = (reader: () => { read(owner: string): Promise<string | undefined> } | null | undefined, signal = new AbortController().signal) => {
    const failures: VoiceProactiveFailure[] = [];
    const proactive = createProactiveContextRead({ reader, ownerId: 'owner-1', signal, unavailable: failure => failures.push(failure) });
    return { proactive, failures };
  };

  it('reads for the owner only and gives the text as read', async () => {
    const reader = { read: vi.fn(async () => 'Jarvis told Dan something.') };
    const { proactive, failures } = read(() => reader);
    await expect(proactive()).resolves.toBe('Jarvis told Dan something.');
    expect(reader.read).toHaveBeenCalledWith('owner-1');
    expect(failures).toEqual([]);
  });

  it('is absent, without a report, when there is no reader, nothing to say or the call has ended', async () => {
    expect(await read(() => null).proactive()).toBeUndefined();
    expect(await read(() => ({ read: async () => undefined })).proactive()).toBeUndefined();
    expect(await read(() => ({ read: async () => '   ' })).proactive()).toBeUndefined();
    const ended = new AbortController();
    ended.abort();
    const reader = { read: vi.fn(async () => 'text') };
    const { proactive, failures } = read(() => reader, ended.signal);
    expect(await proactive()).toBeUndefined();
    expect(reader.read).not.toHaveBeenCalled();
    expect(failures).toEqual([]);
  });

  it('reports only a fixed word when the read fails, never its error', async () => {
    const { proactive, failures } = read(() => ({ read: () => Promise.reject(new Error('private detail')) }));
    expect(await proactive()).toBeUndefined();
    expect(failures).toEqual(['failed']);
  });

  it('does not make the turn wait past its bound, and ends with the call', async () => {
    vi.useFakeTimers();
    const slow = read(() => ({ read: () => new Promise<string | undefined>(() => undefined) }));
    const waiting = slow.proactive();
    await vi.advanceTimersByTimeAsync(VOICE_PROACTIVE_CONTEXT_MS);
    await expect(waiting).resolves.toBeUndefined();
    expect(slow.failures).toEqual(['timeout']);

    const call = new AbortController();
    const cut = read(() => ({ read: () => new Promise<string | undefined>(() => undefined) }), call.signal);
    const ending = cut.proactive();
    call.abort();
    await expect(ending).resolves.toBeUndefined();
    expect(cut.failures).toEqual([]);
  });

  it('shares one read between concurrent turns and reads again for the next', async () => {
    let release: (text: string) => void = () => undefined;
    const reader = { read: vi.fn(() => new Promise<string | undefined>(resolve => { release = resolve; })) };
    const { proactive } = read(() => reader);
    const first = proactive();
    const second = proactive();
    expect(reader.read).toHaveBeenCalledTimes(1);
    release('one');
    await expect(Promise.all([first, second])).resolves.toEqual(['one', 'one']);
    const third = proactive();
    expect(reader.read).toHaveBeenCalledTimes(2);
    release('two');
    await expect(third).resolves.toBe('two');
  });
});
