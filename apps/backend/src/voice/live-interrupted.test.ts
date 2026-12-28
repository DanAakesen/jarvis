import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationStore } from '../core/conversation-store.js';
import { LIVE_INTERRUPTED_NOT_STARTED, LIVE_INTERRUPTED_STARTED, tellInterrupted, type LiveInterruption } from './live-interrupted.js';
import type { LiveLedgerEntry } from './live-webrtc.js';
import { closeParityWorlds, createParityWorld, savePressReplies, until, type ParityWorld } from './parity-world.testkit.js';

/*
 * A dropped Live call and Dan's one conversation (#2910): the real trial entry, PI gateway and memory History.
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

  it.each(['an answer saved before the drop', 'Dan\'s Stop', 'End', 'an idle drop'] as const)('says nothing more after %s', async how => {
    const world = await createParityWorld({ live: true });
    const live = await world.openLive();
    if (how === 'an answer saved before the drop') {
      world.foundry.enqueue({ steps: [{ say: 'Two meetings.' }] });
      live.say('What is on my calendar?');
      await until(() => replies(world, live.sessionId).length === 1, 'the answer');
      live.device.close();
    } else if (how !== 'an idle drop') {
      world.foundry.enqueue({ steps: [{ hold: 'pi' }, { say: 'Two meetings.' }] });
      live.say('What is on my calendar?');
      await world.foundry.reached('pi');
      if (how === 'End') await live.end();
      else {
        await live.device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
        await until(() => live.outputs().length === 1, 'the stopped lookup');
        live.device.close();
      }
    } else live.device.close();
    await arrive();
    expect(replies(world, live.sessionId).map(line => line.text))
      .toEqual(how === 'an answer saved before the drop' ? ['Two meetings.'] : []);
  }, 90_000);

  it('a typed message that had started gets the line; one still queued does not', async () => {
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
    live.device.close();
    await until(() => replies(world, live.sessionId).length === 1, 'the line');
    world.foundry.release('pi');
    await arrive();
    expect(replies(world, live.sessionId)).toEqual([{ to: 'Book the table.', text: LIVE_INTERRUPTED_STARTED }]);
    expect(turns(world)).toBe(1);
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
    return { lines: addMessage.mock.calls.map(([input]) => [input.replyToTurnId, input.text]), written, onError };
  };

  it('claims no result: what started is unconfirmed, what never started was not done', async () => {
    const { lines, written } = await told([call('1'), call('2', { dispatched: false }), call('3', { tool: 'report_observation' }),
      call('4', { delegationId: '1', tool: 'ask_jarvis' })]);
    expect(lines).toEqual([['1', LIVE_INTERRUPTED_STARTED], ['2', LIVE_INTERRUPTED_NOT_STARTED]]);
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
