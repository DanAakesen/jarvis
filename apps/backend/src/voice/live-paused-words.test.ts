import { afterEach, describe, expect, it } from 'vitest';
import { GoogleApiError } from '../google/api-client.js';
import { closeParityWorlds, createParityWorld, until, type LiveCall, type ParityWorld } from './parity-world.testkit.js';

/*
 * What PI is actually given when Dan pauses, corrects or is talked over on a Live call (#3008): the real trial entry, executor,
 * PI gateway with continuity and memory History, a scripted Foundry and a synthetic provider transcript.
 */

afterEach(closeParityWorlds);

const arrive = () => new Promise<void>(resolve => setTimeout(resolve, 300));
const prompts = (world: ParityWorld) => world.foundry.requests.filter(request => request.kind === 'turn').map(request => request.text!);
/** The words PI is asked to act on; everything before the last blank line is a labelled note. */
const asked = (prompt: string) => prompt.split('\n\n').at(-1)!;
const dan = (world: ParityWorld) => world.store.messages.filter(message => message.role === 'dan').map(message => message.text);

/** Dan's first request, what he adds while PI works, PI's answer (read aloud unless told otherwise), then his next request. */
async function interrupted(first: string, during: string, answer: string, next: string, readAloud = true) {
  const world = await createParityWorld({ live: true, continuity: true });
  const live = await world.openLive();
  world.foundry.enqueue({ steps: [{ hold: 'working' }, { say: answer }] });
  live.say(first);
  await world.foundry.reached('working');
  live.hear(during);
  await arrive();
  world.foundry.release('working');
  await until(() => live.outputs().length === 1, 'the first answer');
  if (readAloud) live.transcript(answer);
  await nextTurn(world, live, next);
  return { world, live, prompt: prompts(world)[1]! };
}

async function nextTurn(world: ParityWorld, live: LiveCall, next: string) {
  const turns = prompts(world).length;
  world.foundry.enqueue({ steps: [{ say: 'Okay.' }] });
  live.say(next);
  await until(() => prompts(world).length === turns + 1, 'the next turn');
}

describe('what PI is given after Dan corrects a running request', () => {
  it.each([
    ['a corrected recipient', 'Draft a reply to Tom.', 'No, make it for Anna.', 'Ready.', 'Send it.', true],
    ['a correction when the answer is not read aloud', 'Draft a reply to Tom.', 'No, make it for Anna.', 'Ready.', 'Send it.', false],
    ['a Danish corrected recipient', 'Skriv et svar til Tom.', 'Nej, til Anna.', 'Klar.', 'Send det.', true],
    ['a cancellation before an unrelated ask', 'Draft a reply to Tom.', 'Cancel that.', 'Ready.', 'What time is it?', true],
  ])('gives PI %s as labelled context, never inside the next request', async (_name, first, during, answer, next, readAloud) => {
    const { world, prompt } = await interrupted(first, during, answer, next, readAloud);

    expect(asked(prompt)).toBe(next);
    expect(prompt).toContain(`Dan (said while Jarvis was working, not sent as a request): ${during}`);
    expect(prompt.split(during)).toHaveLength(2);
    expect(prompt.split(first)).toHaveLength(2);
    expect(dan(world)).toEqual([first, during, next]);
  }, 90_000);

  it('does not carry a sentence Jarvis answered after the answer was read aloud', async () => {
    const world = await createParityWorld({ live: true, continuity: true });
    const live = await world.openLive();
    await nextTurn(world, live, 'Draft a reply to Tom.');
    await until(() => live.outputs().length === 1, 'the first answer');
    live.transcript('Okay.');
    live.hear('Send it.');
    live.transcript('Okay.');
    await nextTurn(world, live, 'What time is it?');

    expect(asked(prompts(world)[1]!)).toBe('What time is it?');
    expect(prompts(world)[1]).not.toContain('not sent as a request');
    expect(dan(world)).toEqual(['Draft a reply to Tom.', 'Send it.', 'What time is it?']);
  }, 90_000);
});

describe('what PI is given when a negation is cut off from its verb', () => {
  it.each([
    ['English', ['Don\'t'], 'send it.', 'Don\'t send it.'],
    ['a capitalised continuation', ['Don\'t'], 'Send it.', 'Don\'t Send it.'],
    ['Danish', ['Du skal ikke'], 'sende den.', 'Du skal ikke sende den.'],
    ['a Danish "lad være med at"', ['Lad være med at'], 'Slette den.', 'Lad være med at Slette den.'],
    ['a trailing negation after other words', ['Draft it but don\'t'], 'send it.', 'Draft it but don\'t send it.'],
  ])('keeps it with the instruction: %s', async (_name, before, rest, whole) => {
    const world = await createParityWorld({ live: true, continuity: true });
    const live = await world.openLive();
    for (const words of before) live.hear(words);
    live.transcript('Okay.', 3_000);
    await nextTurn(world, live, rest);

    expect(asked(prompts(world)[0]!)).toBe(whole);
    expect(prompts(world)[0]).not.toContain('not sent as a request');
    expect(dan(world).join(' ')).toContain(before[0]);
  }, 90_000);

  it.each([
    ['a finished sentence', 'Don\'t worry.'],
    ['a sentence with its verb', 'I don\'t know if'],
  ])('leaves %s out of the next request', async (_name, before) => {
    const world = await createParityWorld({ live: true, continuity: true });
    const live = await world.openLive();
    live.hear(before);
    live.transcript('Okay.', 3_000);
    await nextTurn(world, live, 'What time is it?');

    expect(asked(prompts(world)[0]!)).toBe('What time is it?');
  }, 90_000);
});

describe('what PI is given after a partial booking', () => {
  const batch = [
    { mcp: { tool: 'find_tools' as const, args: { query: 'calendar create events' } } },
    { mcp: { tool: 'call_tool' as const, args: { name: 'calendar_create_events', arguments: { events: [
      { subject: 'Training', startDateTime: '2026-11-24T15:00:00+01:00', endDateTime: '2026-11-24T16:00:00+01:00' },
      { subject: 'Dinner', startDateTime: '2026-11-24T18:00:00+01:00', endDateTime: '2026-11-24T19:00:00+01:00' },
    ] } } } },
    { say: 'Done.' },
  ];

  it('never gives PI Jarvis\'s unverified claim as context, and names the saved lead-in once', async () => {
    let posts = 0;
    const world = await createParityWorld({ live: true, continuity: true, google: async (_api, _path, method) => {
      if (method !== 'POST') return {};
      if (++posts === 1) return { id: 'booked' };
      throw new GoogleApiError('uncertain');
    } });
    const live = await world.openLive();
    world.foundry.enqueue({ steps: batch });
    live.say('Book training at three and dinner at six on Tuesday.');
    await until(() => live.outputs().length === 1, 'the partial booking');
    live.hear('And the');
    live.transcript('Both are booked.', 3_000);
    await nextTurn(world, live, 'Second?');
    const prompt = prompts(world)[1]!;

    expect(asked(prompt)).toBe('Second?');
    expect(prompt.split('\n').filter(line => line.includes('Both are booked') && !line.startsWith('- Unverified Live transcript:')))
      .toEqual([]);
    expect(prompt).toContain('Dan (not sent as a request): And the');
    expect(prompt.split('And the')).toHaveLength(2);
    const history = await world.store.getHistory({ limit: 20 });
    expect(history.messages.find(message => message.text.includes('Both are booked.'))?.provenance).toBe('live_transcript');
    expect(posts).toBe(2);
  }, 90_000);
});
