import { afterEach, expect, it } from 'vitest';
import { GoogleApiError, type GoogleApiClient } from '../google/api-client.js';
import { createFakeGoogle } from '../pi/conformance/groups/google-fake.testkit.js';
import { NOW, OWNER, TIME_ZONE, googleSeed } from '../pi/conformance/groups/google-seed.testkit.js';
import { closeParityWorlds, createParityWorld, until } from './parity-world.testkit.js';
import { liveTurn, voiceTurn } from './parity-turns.testkit.js';
import type { ScriptedMcp } from './parity-foundry.testkit.js';

const text = 'Send Anna an email that I cannot meet tomorrow and book the dentist at three.';
const press = '5b0e7a11-3c2d-4f10-9a01-000000000001';
const next = '5b0e7a11-3c2d-4f10-9a01-000000000002';
const typed = 'jarvis.voice.input_text';
const send = [
  { mcp: { tool: 'find_tools' as const, args: { query: 'mail send' } } },
  { mcp: { tool: 'call_tool' as const, args: { name: 'mail_send',
    arguments: { to: ['anna@example.com'], subject: 'Tomorrow', body: 'I cannot meet tomorrow.' } } } },
];

const book = [
  { mcp: { tool: 'find_tools' as const, args: { query: 'calendar create event' } } },
  { mcp: { tool: 'call_tool' as const, args: { name: 'calendar_create_event',
    arguments: { subject: 'Dentist', startDateTime: '2026-11-24T15:00:00+01:00', endDateTime: '2026-11-24T16:00:00+01:00' } } } },
];

async function setup(live = false, first: { mcp: ScriptedMcp }[] = [...send, ...book], fault?: 'lost' | 'reject-second', failStream = false) {
  const google = createFakeGoogle({ seed: googleSeed(), down: new Set(), now: () => NOW, timeZone: TIME_ZONE, owner: OWNER });
  const initial = google.sent().length;
  const initialEvents = google.events().length;
  let posts = 0;
  const client: GoogleApiClient = fault ? {
    ...google.client,
    async request(api, path, options) {
      if (options.method === 'POST' && ++posts === 2 && fault === 'reject-second') throw new GoogleApiError('throttled', 429);
      const response = await google.client.request(api, path, options);
      if (options.method === 'POST' && fault === 'lost') throw new GoogleApiError('uncertain');
      return response;
    },
  } : google.client;
  const world = await createParityWorld({ googleFake: { client, now: () => NOW }, live, iphoneVoice: true });
  const writes = () => ({ sent: google.sent().length - initial, booked: google.events().length - initialEvents });
  if (failStream) {
    world.foundry.enqueue({ steps: [...first, { say: 'Unfinished model text' }], failWith: 'server_error' });
  } else {
    world.foundry.enqueue({ steps: [...first, { hold: 'after-write' }, { say: fault ? 'Check Gmail and Calendar.' : 'Done.' }] });
    world.foundry.enqueue({ steps: [...send, ...book, { say: 'Done.' }] });
  }
  return { world, writes };
}

afterEach(closeParityWorlds);

const batch = [
  { mcp: { tool: 'find_tools' as const, args: { query: 'calendar create events' } } },
  { mcp: { tool: 'call_tool' as const, args: { name: 'calendar_create_events', arguments: { events: [
    { subject: 'Training', startDateTime: '2026-11-24T15:00:00+01:00', endDateTime: '2026-11-24T16:00:00+01:00' },
    { subject: 'Dinner', startDateTime: '2026-11-24T18:00:00+01:00', endDateTime: '2026-11-24T19:00:00+01:00' },
  ] } } } },
];

async function bookPair(world: Awaited<ReturnType<typeof setup>>['world'], surface: string, speech = true) {
  const words = 'Book training at three and dinner at six.';
  if (surface === 'Chat') await world.chat.turn(words);
  else if (surface === 'Realtime') {
    const voice = await world.openVoice({ scope: 'iphone' });
    voice.say(words);
    await voiceTurn(world, voice, 1, speech);
    await voice.end();
  } else {
    const live = await world.openLive();
    live.say(words);
    await liveTurn(world, live, 1);
    await live.end();
  }
}

it.each(['Chat', 'Realtime', 'Live'])('%s supplies per-item evidence before the provider stream fails', async surface => {
  const { world, writes } = await setup(surface === 'Live', batch, 'reject-second', true);
  await bookPair(world, surface, false);
  expect(writes().booked).toBe(1);
  const calls = world.foundry.mcp.filter(record => record.tool === 'call_tool');
  expect(calls).toHaveLength(1);
  const body = calls[0]!.outcome.body;
  expect(body).toMatchObject({
    outcome: 'error', confirmation: '1 of 2 calendar events confirmed. 1 failed.',
    result: { status: 'partial', items: [{ status: 'completed' }, { status: 'failed' }] },
  });
  expect(body?.result).not.toHaveProperty('outcomeUnknown');
  expect(world.logs.some(log => log.msg === 'pi.stream_failed')).toBe(true);
  expect(world.store.toolCalls[0]?.result).toMatchObject({ redacted: true });
  expect(world.store.toolCalls[0]?.result).not.toHaveProperty('items');
}, 45000);

it.each(['Chat', 'Realtime', 'Live'])('%s cannot continue an interrupted batch as a single create', async surface => {
  const dinner = { mcp: { tool: 'call_tool' as const, args: { name: 'calendar_create_event',
    arguments: { subject: 'Evening meal', startDateTime: '2026-11-24T17:00:00Z', endDateTime: '2026-11-24T18:00:00Z' } } } };
  const { world, writes } = await setup(surface === 'Live', [...batch, book[0]!, dinner], 'lost');
  world.foundry.release('after-write');
  await bookPair(world, surface);
  const calls = world.foundry.mcp.filter(record => record.tool === 'call_tool');
  expect(calls).toHaveLength(2);
  expect(calls[0]?.outcome.body).toMatchObject({
    outcome: 'error', result: { outcomeUnknown: true, items: [{ status: 'unverified' }, { status: 'not_attempted' }] },
  });
  expect(calls[1]?.outcome.body).toMatchObject({ outcome: 'refused' });
  expect(writes().booked).toBe(1);
}, 45000);

it.each(['Chat', 'Realtime', 'Live'])('%s keeps a lost first booking receipt on the original batch and its replay', async surface => {
  const { world, writes } = await setup(surface === 'Live', [...batch, ...batch], 'lost');
  world.foundry.release('after-write');
  await bookPair(world, surface);
  expect(writes().booked).toBe(1);
  const calls = world.foundry.mcp.filter(record => record.tool === 'call_tool');
  expect(calls).toHaveLength(2);
  const finished = world.activity.filter(event => event.type === 'tool-call-finished' && event.toolName === 'calendar_create_events');
  expect(finished.map(event => event.outcome)).toEqual(['error', 'error']);
  const history = await world.app.inject({ method: 'GET', url: '/conversation/history', headers: { authorization: 'Bearer a.b.c' } });
  expect(history.json().messages[0].toolCalls).toMatchObject([{ outcome: 'error' }, { outcome: 'error' }]);
  for (const [index, call] of calls.entries()) {
    expect(call.outcome.body).toMatchObject({
      outcome: 'error', result: { status: 'partial', outcomeUnknown: true, ...(index ? { replayed: true } : {}),
        items: [{ status: 'unverified' }, { status: 'not_attempted' }] },
    });
    expect(world.store.toolCalls[index]?.result).toMatchObject({ redacted: true });
    expect(world.store.toolCalls[index]?.result).not.toHaveProperty('items');
  }
}, 45000);

it('keeps a confirmed first event and a refused second event out of the unknown category', async () => {
  const { world, writes } = await setup(false, [...batch, ...batch], 'reject-second');
  world.foundry.release('after-write');
  await world.chat.turn('Book training at three and dinner at six.');
  expect(writes().booked).toBe(1);
  const calls = world.foundry.mcp.filter(record => record.tool === 'call_tool');
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(call.outcome.body).toMatchObject({
      outcome: 'error', confirmation: '1 of 2 calendar events confirmed. 1 failed.',
      result: { status: 'partial', items: [{ status: 'completed' }, { status: 'failed' }] },
    });
    expect(call.outcome.body?.result).not.toHaveProperty('outcomeUnknown');
  }
  const finished = world.activity.filter(event => event.type === 'tool-call-finished' && event.toolName === 'calendar_create_events');
  expect(finished).toHaveLength(2);
  for (const event of finished) {
    expect(event.outcome).toBe('error');
    expect(event).not.toHaveProperty('outcomeUnknown');
  }
}, 45000);

it('loses the provider acknowledgements after both writes and does not repeat either reworded action', async () => {
  const retryMail = { mcp: { tool: 'call_tool' as const, args: { name: 'mail_send',
    arguments: { to: ['anna@example.com'], subject: 'Meeting', body: 'Tomorrow does not work.' } } } };
  const retryBooking = { mcp: { tool: 'call_tool' as const, args: { name: 'calendar_create_event',
    arguments: { subject: 'Dental appointment', startDateTime: '2026-11-24T14:00:00Z', endDateTime: '2026-11-24T15:00:00Z' } } } };
  const { world, writes } = await setup(false, [...send, ...book, retryMail, retryBooking], 'lost');
  world.foundry.release('after-write');
  await world.chat.turn(text);
  expect(writes()).toEqual({ sent: 1, booked: 1 });
  const calls = world.foundry.mcp.filter(record => record.tool === 'call_tool');
  expect(calls).toHaveLength(4);
  for (const call of calls.slice(2)) expect(call.outcome.body).toMatchObject({
    outcome: 'error', result: { status: 'unverified', outcomeUnknown: true, replayed: true },
  });
}, 45000);

it('one Chat grant sends two different emails to Anna and replays each without sending again', async () => {
  const second = { mcp: { tool: 'call_tool' as const, args: { name: 'mail_send',
    arguments: { to: ['anna@example.com'], subject: 'Report', body: 'Please share the report.' } } } };
  const { world, writes } = await setup(false, [...send, second, ...send, second, ...book]);
  world.foundry.release('after-write');
  await world.chat.turn(text + ' In a separate email, ask her to share the report.');
  expect(writes()).toEqual({ sent: 2, booked: 1 });
  expect(world.begun).toHaveLength(1);
  expect(world.store.toolCalls.map(call => call.outcome)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
}, 45000);

it('Chat redelivery while the answer is running and after cancellation finds the same stored submission', async () => {
  const { world, writes } = await setup();
  const sessionId = await world.chat.session();
  const post = (submissionId: string) => world.app.inject({
    method: 'POST', url: '/conversation/sessions/' + sessionId + '/turns',
    headers: { authorization: 'Bearer a.b.c' }, payload: { text, submissionId },
  }).then(response => response);
  const original = post(press);
  await world.foundry.reached('after-write');
  expect(writes()).toEqual({ sent: 1, booked: 1 });
  const messageId = world.begun[0]!.messageId;
  const receipt = { code: 'submission_received', messageId };
  expect((await post(press)).json()).toMatchObject(receipt);
  await world.chat.cancel(sessionId, messageId);
  world.foundry.release('after-write');
  await original;
  expect((await post(press)).json()).toMatchObject(receipt);
  expect(world.begun).toHaveLength(1);
  expect(writes()).toEqual({ sent: 1, booked: 1 });
  expect((await post(next)).statusCode).toBe(200);
  expect(writes()).toEqual({ sent: 2, booked: 2 });
}, 45000);

it.each(['Realtime', 'Live'])('%s typed press survives a disconnect after both Google writes', async surface => {
  const live = surface === 'Live';
  const { world, writes } = await setup(live);
  const connect = async (resume?: string) => {
    if (live) {
      const { device, sessionId } = await world.openLive(resume);
      await device.waitFor(() => device.of(typed + '.ready').length > 0, 'Live typing');
      return { sessionId, frames: device.frames, disconnect: () => device.close(),
        type: (clientMessageId: string) => device.sendRaw(JSON.stringify({ type: typed, clientMessageId, text })) };
    }
    const voice = await world.openVoice({ scope: resume ? 'windows' : 'iphone' });
    return { sessionId: voice.sessionId, frames: voice.received, disconnect: voice.disconnect,
      type: (id: string) => voice.type(text, id) };
  };
  const first = await connect();
  first.type(press);
  first.type(press);
  await world.foundry.reached('after-write');
  expect(writes()).toEqual({ sent: 1, booked: 1 });
  const messageId = world.begun[0]!.messageId;
  first.disconnect();
  await until(() => world.logs.some(record => record.msg === 'voice.live_entry.ended') ||
    world.store.sessions[0]?.endedAt != null, 'the original socket to close');
  world.foundry.release('after-write');
  const second = await connect(first.sessionId);
  second.type(press);
  const receipt = () => second.frames.find(frame => frame.type === typed + '.receipt' && frame.clientMessageId === press);
  await until(() => !!receipt(), 'receipt for the redelivered press');
  // Live resumes the original conversation. Realtime opens a new one and rejects the old press.
  expect(receipt()).toMatchObject(live ? { status: 'accepted', messageId } : { status: 'rejected', reason: 'conflict' });
  expect(world.begun).toHaveLength(1);
  expect(writes()).toEqual({ sent: 1, booked: 1 });
  second.type(next);
  await until(() => writes().booked === 2, 'the intentional second press');
  expect(writes()).toEqual({ sent: 2, booked: 2 });
  expect(world.begun).toHaveLength(2);
  expect(world.begun[1]!.messageId).not.toBe(messageId);
}, 60000);

it.each(['Realtime', 'Live'])('%s redelivered speech in one call and two fresh identical requests', async surface => {
  const { world, writes } = await setup(surface === 'Live');
  for (const index of [0, 1]) {
    const call = surface === 'Live' ? await world.openLive() : await world.openVoice({ scope: index ? 'windows' : 'iphone' });
    let replay: () => void;
    if ('redeliver' in call) {
      const delegation = call.say(text);
      replay = () => call.redeliver(delegation);
    } else replay = call.say(text, { id: 'same123' }).replay;
    if (!index) {
      await world.foundry.reached('after-write');
      replay();
      world.foundry.release('after-write');
    }
    await until(() => world.logs.filter(record => record.msg === 'voice.pi_turn').length > index, 'the speech turn');
    await call.end();
    expect(writes()).toEqual({ sent: index + 1, booked: index + 1 });
    expect(world.begun).toHaveLength(index + 1);
  }
}, 60000);
