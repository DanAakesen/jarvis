import type sql from 'mssql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationStore } from '../core/conversation-store.js';
import { createConversationStore } from '../database/conversation-store.js';
import { manualClock } from './live-foundry-fake.testkit.js';
import { LIVE_INTERRUPTED_NOT_STARTED, LIVE_INTERRUPTED_STARTED, tellInterrupted, type LiveInterruption } from './live-interrupted.js';
import { LIVE_SPEECH_QUIET_MS } from './live-spoken-replies.js';
import { LIVE_STOP_CLOSED_MS } from './live-spoken-words.js';
import type { LiveLedgerEntry } from './live-webrtc.js';
import { closeParityWorlds, createParityWorld, savePressReplies, until, type ParityWorld } from './parity-world.testkit.js';

/*
 * A dropped Live call and Dan's one conversation (#2910): the real trial entry, PI gateway and memory History. A service restart
 * is `app.close()`, its real shutdown hooks; what History holds when that resolves is what survives, as the database closes next.
 */

afterEach(closeParityWorlds);

/** Each Jarvis line of the conversation with the words it answers. */
const replies = (world: ParityWorld, sessionId: string) => {
  const rows = world.store.messages.filter(message => message.sessionId === sessionId);
  return rows.filter(message => message.role === 'jarvis')
    .map(message => ({ to: rows.find(row => row.id === message.replyToTurnId)?.text, text: message.text }));
};
const turns = (world: ParityWorld) => world.foundry.requests.filter(request => request.kind === 'turn').length;
const arrive = () => new Promise<void>(resolve => setTimeout(resolve, 300));
/** An action of Dan's that stays running for as long as `run` does, and the model steps that call it. */
const slowAction = (run: () => Promise<void>) => () => [{ id: 'slow', registerRoutes: async () => {}, tools: [{
  name: 'slow_action', description: 'Cancel the gym booking.',
  inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
  execution: { defaultEffect: 'action' as const },
  execute: async () => { await run(); return { status: 'done' }; },
}] }];
const act = [
  { mcp: { tool: 'find_tools' as const, args: { query: 'gym' } } },
  { mcp: { tool: 'call_tool' as const, args: { name: 'slow_action', arguments: {} } } },
  { say: 'Cancelled.' }];
/** The quiet context a call that goes on was given. */
const appended = (live: { sideband(): Array<Record<string, unknown>> }) => live.sideband()
  .filter(frame => frame.type === 'session.thinking.append').map(frame => JSON.parse(String(frame.content)));

describe('a dropped Live call says what it cut off, once, in the same conversation', () => {
  it('a spoken request cut off by a lost socket gets one line under his words; the late answer adds nothing and a return runs nothing', async () => {
    const world = await createParityWorld({ live: true });
    world.foundry.enqueue({ steps: [{ hold: 'pi' }, { say: 'Two meetings.' }] });
    const live = await world.openLive();
    live.say('What is on my calendar?');
    await world.foundry.reached('pi');
    live.device.close();
    await until(() => replies(world, live.sessionId).length === 1, 'the line');

    const back = await world.openLive(live.sessionId);
    world.foundry.release('pi');
    await arrive();
    expect(replies(world, live.sessionId)).toEqual([{ to: 'What is on my calendar?', text: LIVE_INTERRUPTED_STARTED }]);
    expect(turns(world)).toBe(1);
    expect(back.sessionId).toBe(live.sessionId);
    // Another conversation of the owner's gets nothing.
    const windows = await world.openLive('windows');
    await arrive();
    expect(replies(world, windows.sessionId)).toEqual([]);
  }, 90_000);

  it.each(['a lost socket', 'a service restart'].flatMap(loss =>
    ['an answer saved before it', 'Dan\'s Stop', 'End', 'a hang-up', 'an idle call'].map(how => [how, loss] as const)))(
    'says nothing more after %s and %s', async (how, loss) => {
      const world = await createParityWorld({ live: true });
      const live = await world.openLive();
      if (how === 'an answer saved before it') {
        world.foundry.enqueue({ steps: [{ say: 'Two meetings.' }] });
        live.say('What is on my calendar?');
        await until(() => replies(world, live.sessionId).length === 1, 'the answer');
      } else if (how !== 'an idle call') {
        world.foundry.enqueue({ steps: [{ hold: 'pi' }, { say: 'Two meetings.' }] });
        live.say('What is on my calendar?');
        await world.foundry.reached('pi');
        if (how === 'End') await live.end();
        else if (how === 'a hang-up') {
          live.device.control('jarvis.live.hangup', {});
          await until(() => live.device.closedWith() !== undefined, 'the hang-up');
        } else {
          live.device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
          await until(() => live.outputs().length === 1, 'the stopped lookup');
        }
      }
      if (loss === 'a lost socket') live.device.close();
      else await world.app.close();
      await arrive();
      expect(replies(world, live.sessionId).map(line => line.text))
        .toEqual(how === 'an answer saved before it' ? ['Two meetings.'] : []);
    }, 90_000);

  it.each(['a lost socket', 'a service restart'] as const)('a typed message that had started gets the line after %s; one still queued does not', async loss => {
    const world = await createParityWorld({ live: true });
    savePressReplies(world);
    world.foundry.enqueue({ steps: [{ hold: 'pi' }, { say: 'Booked.' }] });
    const live = await world.openLive();
    await live.device.waitFor(() => live.device.typed.view().ready, 'typed ready');
    live.device.sendTyped('Book the table.');
    await world.foundry.reached('pi');
    await live.device.waitFor(() => live.device.typed.view().phase === 'editing', 'the first receipt');
    live.device.sendTyped('And tell me the time.');
    await until(() => world.store.messages.filter(message => message.role === 'dan').length === 2, 'the queued press');
    if (loss === 'a lost socket') live.device.close();
    else await world.app.close();
    await until(() => replies(world, live.sessionId).length === 1, 'the line');
    world.foundry.release('pi');
    await arrive();
    expect(replies(world, live.sessionId)).toEqual([{ to: 'Book the table.', text: LIVE_INTERRUPTED_STARTED }]);
    // The press's one reply is marked unfinished, so no client reads it as the answer to the typed request.
    expect(world.store.messages.find(message => message.text === LIVE_INTERRUPTED_STARTED)?.interrupted).toBe(true);
    expect(turns(world)).toBe(1);
  }, 90_000);
});

describe('a service restart keeps the one conversation', () => {
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  /** Holds every write of rows saved under `prefix` until released, so a stop lands while one is under way. */
  const holdWrites = (world: ParityWorld, prefix: string) => {
    const add = world.store.addMessage.bind(world.store);
    const gate = Promise.withResolvers<void>();
    const held = { writing: 0, release: gate.resolve };
    world.store.addMessage = async input => {
      if (input.sourceItemId?.startsWith(prefix)) {
        held.writing += 1;
        await gate.promise;
      }
      return add(input);
    };
    return held;
  };

  it.each(['iPhone Live', 'Chat'] as const)('an action still running at the stop runs once, and %s is told it ran', async from => {
    const gate = Promise.withResolvers<void>();
    let runs = 0;
    const world = await createParityWorld({ live: true, continuity: true,
      modules: slowAction(async () => { runs += 1; await gate.promise; }) });
    world.foundry.enqueue({ steps: act });
    const live = await world.openLive();
    live.say('Cancel the gym booking.');
    await until(() => runs === 1, 'the action');
    await world.app.close();
    gate.resolve();
    await until(() => world.store.toolCalls.length === 1, 'the receipt');

    const next = await createParityWorld({ live: true, continuity: true, restartOf: world });
    next.foundry.enqueue({ steps: [{ say: 'It did.' }] });
    if (from === 'Chat') await next.chat.turn('Did that go through?');
    else (await next.openLive()).say('Did that go through?');
    await until(() => turns(next) === 1, 'the follow-up');
    await arrive();

    const sent = next.foundry.requests.find(request => request.kind === 'turn')!;
    expect(sent.text).toContain('tools already run: slow_action:ok');
    expect(sent.text).toContain(LIVE_INTERRUPTED_STARTED);
    expect(runs).toBe(1);
  }, 90_000);

  it.each(['Windows Live', 'Chat'] as const)('an action Dan\'s Stop reached stays saved once through a restart, and %s is told it ran', async from => {
    const clock = manualClock();
    const gate = Promise.withResolvers<void>();
    let runs = 0;
    const world = await createParityWorld({ live: true, continuity: true, liveClock: clock,
      modules: slowAction(async () => { runs += 1; await gate.promise; }) });
    // History is replayed once it holds a reply of Jarvis's.
    world.foundry.enqueue({ steps: [{ say: 'Noon.' }] });
    world.foundry.enqueue({ steps: act });
    const live = await world.openLive();
    live.say('What time is it?');
    await until(() => replies(world, live.sessionId).length === 1, 'the earlier answer');
    live.say('Cancel the gym booking.');
    await until(() => runs === 1, 'the action');
    live.hear(' Stop.');
    await until(() => { clock.advance(LIVE_STOP_CLOSED_MS); return live.outputs().length === 2; }, 'the Stop');
    expect(live.device.state()).toBe('live');
    gate.resolve();
    await until(() => world.store.toolCalls.length === 1, 'the receipt');
    await world.app.close();

    const next = await createParityWorld({ live: true, continuity: true, restartOf: world });
    next.foundry.enqueue({ steps: [{ say: 'It did.' }] });
    if (from === 'Chat') await next.chat.turn('Did that go through?');
    else (await next.openLive('windows')).say('Did that go through?');
    await until(() => turns(next) === 1, 'the follow-up');
    await arrive();

    const sent = next.foundry.requests.find(request => request.kind === 'turn')!;
    expect(sent.text).toContain('Dan (voice): "Cancel the gym booking." [tools already run: slow_action:ok]');
    expect(sent.text).toContain('Dan (voice): "Stop."');
    expect(sent.text).not.toContain(LIVE_INTERRUPTED_STARTED);
    expect([runs, world.store.toolCalls.length, turns(next)]).toEqual([1, 1, 1]);
  }, 90_000);

  it.each(['iPhone Live', 'Windows Live', 'Chat'] as const)('keeps what was just said and marks what it cut off, for a follow-up from %s', async from => {
    const world = await createParityWorld({ live: true, continuity: true });
    const add = world.store.addMessage.bind(world.store);
    // A database write takes time: the reply still being said must be waited for, not raced.
    world.store.addMessage = async input => {
      if (input.sourceItemId?.startsWith('live-speech:')) await sleep(200);
      return add(input);
    };
    world.foundry.enqueue({ steps: [{ hold: 'pi' }, { say: 'Cancelled.' }] });
    const live = await world.openLive();
    live.say('Cancel the gym booking.');
    await world.foundry.reached('pi');
    live.hear('And remember the blue folder.');
    live.transcript('I will remember the blue folder.');
    await arrive();
    await world.app.close();

    const kept = world.store.messages.map(message => `${message.role}/${message.model ?? '-'}: ${message.text}`);
    expect([...kept].sort()).toEqual([
      'dan/-: And remember the blue folder.',
      'dan/-: Cancel the gym booking.',
      'jarvis/gpt-live-1.2: I will remember the blue folder.',
      `jarvis/pi: ${LIVE_INTERRUPTED_STARTED}`,
    ]);
    expect(replies(world, live.sessionId).find(line => line.to)).toEqual({ to: 'Cancel the gym booking.', text: LIVE_INTERRUPTED_STARTED });
    expect(world.store.sessions.find(session => session.id === live.sessionId)?.endedAt).not.toBeNull();
    expect(turns(world)).toBe(1);

    const next = await createParityWorld({ live: true, continuity: true, restartOf: world });
    next.foundry.enqueue({ steps: [{ say: 'The blue folder.' }] });
    const asked = 'What did I ask you to remember?';
    if (from === 'Chat') await next.chat.turn(asked);
    else (await next.openLive(from === 'Windows Live' ? 'windows' : 'iphone')).say(asked);
    await until(() => turns(next) === 1, 'the follow-up');
    await arrive();

    const sent = next.foundry.requests.find(request => request.kind === 'turn')!;
    expect(sent.conversation).toBe(world.foundry.requests[0]!.conversation);
    expect(next.foundry.conversations()).toBe(0);
    expect(sent.text).toContain('I will remember the blue folder.');
    expect(sent.text).toContain(LIVE_INTERRUPTED_STARTED);
    // Only the follow-up runs: nothing that was cut off is sent again.
    expect(turns(next)).toBe(1);
  }, 90_000);

  it('keeps an answer that was being written when the service stopped, with nothing added', async () => {
    const world = await createParityWorld({ live: true });
    const held = holdWrites(world, 'live-answer:');
    world.foundry.enqueue({ steps: [{ say: 'Two meetings.' }] });
    const live = await world.openLive();
    live.say('What is on my calendar?');
    await until(() => held.writing === 1, 'the answer being written');
    const stopped = world.app.close();
    await arrive();
    held.release();
    await stopped;
    expect(replies(world, live.sessionId)).toEqual([{ to: 'What is on my calendar?', text: 'Two meetings.' }]);
  }, 90_000);

  it('gives an answer whose write had not started the one line instead, never both', async () => {
    const clock = manualClock();
    const world = await createParityWorld({ live: true, liveClock: clock });
    const held = holdWrites(world, 'live-speech:');
    world.foundry.enqueue({ steps: [{ hold: 'pi' }, { say: 'Two meetings.' }] });
    const live = await world.openLive();
    live.say('What is on my calendar?');
    await world.foundry.reached('pi');
    live.transcript('One moment.');
    await arrive();
    clock.advance(LIVE_SPEECH_QUIET_MS);
    await until(() => held.writing === 1, 'the earlier reply being written');
    world.foundry.release('pi');
    await arrive();
    const stopped = world.app.close();
    await arrive();
    held.release();
    await stopped;
    expect(replies(world, live.sessionId).filter(line => line.to))
      .toEqual([{ to: 'What is on my calendar?', text: LIVE_INTERRUPTED_STARTED }]);
  }, 90_000);

  it('still stops within its wait when History does not answer', async () => {
    const clock = manualClock();
    const world = await createParityWorld({ live: true, liveClock: clock });
    const held = holdWrites(world, 'live-speech:');
    const live = await world.openLive();
    live.transcript('Good morning.');
    await arrive();
    let stopped = false;
    const stopping = world.app.close().then(() => { stopped = true; });
    await until(() => held.writing === 1, 'the reply being written');
    await arrive();
    expect(stopped).toBe(false);
    clock.advance(3_000);
    await stopping;
  }, 90_000);
});

describe('a reply a lost connection cut off is partial, and the call that goes on knows it', () => {
  it.each(['before any tool', 'with a tool started'] as const)(
    'a spoken request lost %s gets one unfinished reply, which the returned call and the spoken follow-up see', async when => {
      const gate = Promise.withResolvers<void>();
      let runs = 0;
      const world = await createParityWorld({ live: true, continuity: true,
        modules: slowAction(async () => { runs += 1; await gate.promise; }) });
      world.foundry.enqueue({ steps: when === 'before any tool' ? [{ hold: 'pi' }, { say: 'Cancelled.' }] : act });
      const live = await world.openLive();
      live.say('Cancel the gym booking.');
      if (when === 'before any tool') await world.foundry.reached('pi');
      else await until(() => runs === 1, 'the action');
      live.device.close();
      await until(() => replies(world, live.sessionId).length === 1, 'the line');

      const back = await world.openLive(live.sessionId);
      await until(() => appended(back).length === 1, 'the quiet context');
      expect(appended(back)[0]).toEqual({ jarvis_live_interrupted: {
        dan: 'Cancel the gym booking.', jarvis: [LIVE_INTERRUPTED_STARTED] } });
      world.foundry.release('pi');
      gate.resolve();
      await arrive();
      // The late reply adds nothing: History holds the one reply under his words, marked unfinished.
      expect(world.store.messages.map(message => [message.role, message.text, message.interrupted])).toEqual([
        ['dan', 'Cancel the gym booking.', false], ['jarvis', LIVE_INTERRUPTED_STARTED, true]]);
      expect(turns(world)).toBe(1);

      world.foundry.enqueue({ steps: [{ say: 'Check it first.' }] });
      back.say('Did that go through?');
      await until(() => replies(world, live.sessionId).length === 2, 'the follow-up answer');
      const sent = world.foundry.requests.filter(request => request.kind === 'turn')[1]!;
      expect(sent.text).toContain(`Jarvis (voice, cut off): "${LIVE_INTERRUPTED_STARTED}"`);
      expect([turns(world), runs, back.sessionId]).toEqual([2, when === 'before any tool' ? 0 : 1, live.sessionId]);
    }, 90_000);

  it('before any tool: the words are stored as partial and both the returned call and PI are told, with nothing run', async () => {
    const world = await createParityWorld({ live: true, continuity: true });
    const live = await world.openLive();
    live.hear('Tell me about the trip.');
    live.transcript('The trip starts on Monday and');
    await arrive();
    live.device.close();
    await until(() => world.store.messages.some(message => message.interrupted), 'the partial reply');
    expect(world.store.messages.map(message => [message.role, message.text, message.interrupted])).toEqual([
      ['dan', 'Tell me about the trip.', false], ['jarvis', 'The trip starts on Monday and', true]]);

    const back = await world.openLive(live.sessionId);
    await until(() => appended(back).length === 1, 'the quiet context');
    expect(appended(back)[0]).toEqual({ jarvis_live_interrupted: {
      dan: 'Tell me about the trip.', jarvis: ['The trip starts on Monday and'] } });
    expect(turns(world)).toBe(0);

    world.foundry.enqueue({ steps: [{ say: 'On Monday.' }] });
    back.say('What were you saying?');
    await until(() => turns(world) === 1, 'the follow-up');
    const sent = world.foundry.requests.find(request => request.kind === 'turn')!;
    expect(sent.text).toContain('Jarvis (voice direct / gpt-live-1.2, cut off): "The trip starts on Monday and"');
  }, 90_000);

  it('a finished reply is not partial, and a return with nothing cut off is told nothing', async () => {
    const clock = manualClock();
    const world = await createParityWorld({ live: true, liveClock: clock });
    const live = await world.openLive();
    live.hear('Tell me about the trip.');
    live.transcript('The trip starts on Monday.');
    await arrive();
    clock.advance(LIVE_SPEECH_QUIET_MS);
    await until(() => replies(world, live.sessionId).length === 1, 'the finished reply');
    live.device.close();
    const back = await world.openLive(live.sessionId);
    await arrive();
    expect(world.store.messages.some(message => message.interrupted)).toBe(false);
    expect(appended(back)).toEqual([]);
  }, 90_000);
});

describe('the lost-connection line', () => {
  const call = (callId: string, extra: Partial<LiveLedgerEntry> = {}): LiveLedgerEntry => ({ epoch: 1, callId, delegationId: callId,
    tool: 'control_windows', outcome: 'running', lateResultWithheld: false, dispatched: true, ...extra });
  const told = async (calls: readonly LiveLedgerEntry[], answered: Record<string, Promise<boolean> | undefined> = {},
    extra: Partial<LiveInterruption> = {}) => {
    const addMessage = vi.fn(async (input: Parameters<ConversationStore['addMessage']>[0]) => ({ ...input, id: '9' }));
    const written = vi.fn();
    const onError = vi.fn();
    await tellInterrupted({
      store: { addMessage } as unknown as ConversationStore, owner: 'owner', sessionId: '3', calls,
      spokenRequest: (_epoch, delegationId) => Promise.resolve(
        { messageId: delegationId.replace(/\D/gu, ''), answerKey: 'live-answer:' + delegationId, answered: answered[delegationId] }),
      typed: [], writes: [], written, onError, ...extra,
    });
    return { lines: addMessage.mock.calls.map(([input]) => [input.replyToTurnId, input.text]), written, onError,
      partial: addMessage.mock.calls.map(([input]) => input.interrupted) };
  };

  it('claims no result: what started is unconfirmed, what never started was not done', async () => {
    const { lines, written, partial } = await told([call('1'), call('2', { dispatched: false }), call('3', { tool: 'report_observation' }),
      call('4', { delegationId: '1', tool: 'ask_jarvis' })]);
    expect(lines).toEqual([['1', LIVE_INTERRUPTED_STARTED], ['2', LIVE_INTERRUPTED_NOT_STARTED]]);
    expect(partial).toEqual([true, true]);
    expect(written).toHaveBeenCalledTimes(2);
    expect(LIVE_INTERRUPTED_STARTED).not.toMatch(/failed|succeeded/u);
  });

  it('waits for an answer write: saved stays the one reply, unsaved is told, and an answer the model already had is not', async () => {
    let release!: (value: unknown) => void;
    const writes = [new Promise(resolve => { release = resolve; })];
    const answered = { 'a1': Promise.resolve(true), 'a2': Promise.resolve(false) };
    const pending = told([
      call('a1', { tool: 'ask_jarvis' }), call('a2', { tool: 'ask_jarvis', outcome: 'answered' }),
      call('a3', { tool: 'ask_jarvis', outcome: 'answered' }),
    ], answered, { writes });
    release(undefined);
    expect((await pending).lines).toEqual([['2', LIVE_INTERRUPTED_STARTED]]);
  });

  it('the SQL store keeps a cut-off Live reply as that request\'s one unfinished reply, and links no other partial reply', async () => {
    const bound: Record<string, unknown> = {};
    let inserted = '';
    const request = {
      input(name: string, _type: unknown, value: unknown) { bound[name] = value; return this; },
      async query(text: string) {
        inserted = text;
        return { recordset: [{ id: '9', session_id: '3', role: 'jarvis', text: bound.text, model: bound.model, at: new Date(),
          metadata: bound.metadata, source_item_id: bound.sourceItemId, interrupted: bound.interrupted }] };
      },
    };
    const store = createConversationStore({ request: () => request } as unknown as sql.ConnectionPool);
    const line = { sessionId: '3', role: 'jarvis' as const, text: LIVE_INTERRUPTED_STARTED, model: 'pi', replyToTurnId: '1',
      sourceItemId: `live-answer:${'a'.repeat(64)}`, interrupted: true };
    expect(await store.addMessage(line)).toMatchObject({ id: '9', replyToTurnId: '1' });
    expect([bound.interrupted, inserted.includes('@language, @interrupted')]).toEqual([true, true]);
    await expect(store.addMessage({ ...line, sourceItemId: 'realtime-answer:1' })).rejects.toThrow('Invalid reply turn ID');
  });

  it('reports a line it could not write and still writes the others', async () => {
    const failing = vi.fn(async (input: Parameters<ConversationStore['addMessage']>[0]) => {
      if (input.replyToTurnId === '1') throw new Error('store down');
      return { ...input, id: '9' };
    });
    const { written, onError } = await told([call('1'), call('2')], {}, { store: { addMessage: failing } as unknown as ConversationStore });
    expect(failing).toHaveBeenCalledTimes(2);
    expect([written.mock.calls.length, onError.mock.calls.length]).toEqual([1, 1]);
  });
});
