import { recoveryCopy } from '@jarvis/contracts';
import { afterAll, describe, expect, it } from 'vitest';
import type { AppleMapsServer } from '../core/apple-maps-server.js';
import { GoogleApiError } from '../google/api-client.js';
import { travelLegIds } from '../google/tools.js';
import { createFakeGoogle } from '../pi/conformance/groups/google-fake.testkit.js';
import { NOW, TIME_ZONE, googleSeed } from '../pi/conformance/groups/google-seed.testkit.js';
import { liveTurn, voiceTurn } from './parity-turns.testkit.js';
import { closeParityWorlds, createParityWorld, type ParityWorld } from './parity-world.testkit.js';

// An event that saved stays apart from a drive that is missing or unconfirmed, on every surface, answered or not (#2879).
afterAll(async () => { await closeParityWorlds(); });

const arriveBy = '2026-11-24T10:00:00+01:00';
const request = 'Set the visit to Invented Hall.';
const answered = 'I have set the place.';
type Travel = 'saved' | 'unverified' | 'rejected' | 'conflict';
type Surface = 'chat' | 'voice' | 'live';

const maps: AppleMapsServer = {
  search: async () => [{ name: 'Invented Hall', address: 'Example Way 3', latitude: 55, longitude: 9, mapsUrl: 'https://maps.apple.com/place?id=1' }],
  route: async input => ({ mapsUrl: 'https://maps.apple.com/directions?destination=x', route: {
    from: { name: input.origin }, to: { name: input.destination }, mode: 'driving', distanceMeters: 8_000, durationSeconds: 600,
  } }),
};

function calendar(travel: Travel) {
  const seed = googleSeed();
  seed.events = [{ id: 'visit', summary: 'Visit', status: 'confirmed', start: { dateTime: arriveBy },
    end: { dateTime: '2026-11-24T11:00:00+01:00' } }] as typeof seed.events;
  const google = createFakeGoogle({ seed, down: new Set(), now: () => NOW, timeZone: TIME_ZONE,
    owner: { name: 'Owner', email: 'owner@example.test' } });
  const drive = travelLegIds('visit').there;
  let lost = false;
  const client: typeof google.client = { ...google.client, request: async (service, path, options) => {
    if (options?.method === 'POST' && (options.body as { id?: string } | undefined)?.id === drive) {
      if (travel === 'rejected') throw new GoogleApiError('forbidden', 403);
      const written = await google.client.request(service, path, options);
      if (travel !== 'unverified') return written;
      lost = true;
      throw new GoogleApiError('uncertain', 503);
    }
    if (lost && path.endsWith('/' + drive)) {
      lost = false;
      throw new GoogleApiError('unavailable', 503);
    }
    const read = await google.client.request(service, path, options);
    // The appointment moves elsewhere between the save and its travel.
    if (travel === 'conflict' && options?.method === 'PATCH') {
      await google.client.request(service, path, { method: 'PATCH', body: { location: 'Elsewhere' }, signal: options.signal });
    }
    return read;
  } };
  return { google, client };
}

async function run(surface: Surface, travel: Travel, reply: boolean, verify = false) {
  const { google, client } = calendar(travel);
  const world: ParityWorld = await createParityWorld({ googleFake: { client, now: () => NOW }, appleMapsServer: maps, live: surface === 'live' });
  const tool = (name: string, args: Record<string, unknown>) => ({ mcp: { tool: 'call_tool' as const, args: () => ({ name, arguments: args }) } });
  const find = (query: string) => ({ mcp: { tool: 'find_tools' as const, args: { query } } });
  world.foundry.enqueue({ steps: [
    find('apple maps'), tool('apple_maps', { query: 'Invented Hall', origin: 'Home', arriveBy }),
    find('update calendar event'), tool('calendar_update_event', { eventId: 'visit', location: 'Invented Hall' }),
    ...(verify ? [find('add travel buffer'), tool('calendar_add_travel_buffer', { toEventId: 'visit', from: 'Home', to: 'Invented Hall',
      summary: 'Drive to Invented Hall', startDateTime: '2026-11-24T08:50:00.000Z', endDateTime: '2026-11-24T09:00:00.000Z' })] : []),
    ...(reply ? [{ say: answered }] : []),
  ] });
  let output: Record<string, unknown> | undefined;
  let words: string;
  if (surface === 'chat') {
    await world.chat.turn(request);
    words = world.store.messages.filter(message => message.role === 'jarvis').at(-1)!.text;
  } else if (surface === 'voice') {
    const voice = await world.openVoice();
    voice.say(request);
    await voiceTurn(world, voice, 1);
    output = voice.outputs().at(-1)!;
    words = String(output.answer);
    await voice.end();
  } else {
    const live = await world.openLive();
    live.say(request);
    await liveTurn(world, live, 1);
    output = live.outputs().at(-1)!.output;
    words = String(output.answer);
    await live.end();
  }
  const saved = world.store.toolCalls.find(entry => entry.tool === 'calendar_update_event')!;
  const history = JSON.parse(JSON.stringify(saved.result)) as Record<string, unknown>;
  const place = google.event('visit')?.location;
  await world.close();
  return { output, words, history, place };
}

describe.each(['chat', 'voice', 'live'] as const)('%s keeps a saved event apart from its drive', (surface) => {
  it.each([
    ['unverified', /couldn't confirm the travel block/u], ['rejected', /no travel block was added/u], ['conflict', /travel conflicts with the calendar/u],
  ] as const)('tells a %s drive when no answer is written', async (travel, said) => {
    const { output, words, history, place } = await run(surface, travel, false);
    expect(place).toBe(travel === 'conflict' ? 'Elsewhere' : 'Invented Hall');
    expect(words).toContain('"Invented Hall"');
    expect(words).toMatch(said);
    expect(history).toMatchObject({ status: 'partial' });
    if (surface === 'chat') return;
    expect(output).toMatchObject({ ok: false, outcome: 'failed', doNotRetry: true });
    expect(Boolean(output!.uncertainEffect)).toBe(travel === 'unverified');
    expect(words).not.toContain(recoveryCopy.done.en);
  });

  it('drops the doubt once the same turn has checked the block', async () => {
    const { output, words } = await run(surface, 'unverified', false, true);
    expect(words).toContain('"Invented Hall"');
    expect(words).not.toMatch(/couldn't confirm/u);
    if (surface !== 'chat') expect(output).not.toHaveProperty('uncertainEffect');
  });

  if (surface === 'chat') return;

  it.each([
    ['unverified', { status: 'unverified', uncertainEffect: true, outcomeUnknown: true, doNotRetry: true }],
    ['rejected', { status: 'partial', doNotRetry: true }],
    ['saved', {}],
  ] as const)('marks an answered turn with a %s drive in its result, whatever the answer says', async (travel, flags) => {
    const { output, words } = await run(surface, travel, true);
    expect(words).toContain(answered);
    expect(output).toMatchObject({ ok: true, ...flags });
    if (travel === 'saved') for (const flag of ['status', 'uncertainEffect', 'outcomeUnknown', 'doNotRetry']) expect(output).not.toHaveProperty(flag);
    else if (travel === 'rejected') expect(output).not.toHaveProperty('uncertainEffect');
  });
});
