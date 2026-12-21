import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { isWindowsActionsBlockedForMessage, sharedVoiceTab, windowsOriginForMessage, windowsOwnerRequestForMessage, withVoiceTab } from '../core/windows-origin.js';
import { failureCopy, recoveryCopy } from '@jarvis/contracts';
import { phoneOriginForMessage } from '../core/phone-origin.js';
import { describe, expect, it } from 'vitest';
import type { ConversationAgentChunk, ConversationAgentInput } from '../core/chat-agent.js';
import { PiGatewayError } from '../pi/errors.js';
import {
  createPiVoiceTurns, PI_VOICE_TURN_DEADLINE_MS, type PiVoiceAgent, type PiVoiceToolActivity, type PiVoiceTurnLog,
} from './pi-voice.js';

const turn = { text: 'what is next', messageId: '42', sessionId: '7', startedAt: 0 };

function setup(agent: PiVoiceAgent, options: { deadlineMs?: number; tool?: (activity: PiVoiceToolActivity) => void } = {}) {
  const spoken: string[] = [];
  const logs: PiVoiceTurnLog[] = [];
  const busy: boolean[] = [];
  const session = new AbortController();
  const turns = createPiVoiceTurns({
    agent, signal: session.signal, speak: text => spoken.push(text), busy: active => busy.push(active), log: entry => logs.push(entry),
    now: () => 100, ...options,
  });
  const settled = async () => { await new Promise(resolve => setTimeout(resolve, 10)); };
  return { turns, spoken, logs, busy, session, settled };
}

const replying = (...chunks: ConversationAgentChunk[]): PiVoiceAgent => ({
  async *stream() { for (const chunk of chunks) yield chunk; },
});

describe('PI voice turns', () => {
  it('keeps a shared browser grant scoped to the owner and live delegated message', async () => {
    const origin = { surface: 'browser' as const, tabId: 'web-' + randomUUID(), clientId: randomUUID(), ownerId: 'owner' };
    const grant = randomUUID();
    expect(withVoiceTab(undefined, grant)).toBeUndefined();
    expect(withVoiceTab({ ...origin, surface: 'desktop' }, grant)).toBeUndefined();
    expect(withVoiceTab(origin, 'invalid')).toBeUndefined();
    expect(sharedVoiceTab(withVoiceTab(origin, undefined))).toBeUndefined();
    const inputs: ConversationAgentInput[] = [];
    let shared;
    const { turns, settled } = setup({ async *stream(input) {
      inputs.push(input);
      shared = sharedVoiceTab(windowsOriginForMessage('owner', turn.messageId));
      expect(windowsOriginForMessage('other', turn.messageId)).toBeUndefined();
      yield 'Ready';
    } });
    turns.start({ ...turn, windowsOrigin: withVoiceTab(origin, grant)! });
    await settled();
    expect(shared).toMatchObject({ windowsTab: { id: origin.tabId, grant } });
    expect(inputs[0]).toMatchObject({ windowsSurface: 'browser', windowsVoiceTabShared: true });
    expect(JSON.stringify(inputs)).not.toContain(grant);
    expect(windowsOriginForMessage('owner', turn.messageId)).toBeUndefined();

    // Safe-conversation blocked voice turn binds the block for the turn duration, hides origin, and releases on finish.
    let blockedReason: string | undefined;
    let originWhileBlocked: unknown;
    const blockedSetup = setup({ async *stream(input) {
      blockedReason = isWindowsActionsBlockedForMessage('owner', input.messageId);
      originWhileBlocked = windowsOriginForMessage('owner', input.messageId);
      yield 'Safe voice answer';
    } });
    blockedSetup.turns.start({
      ...turn,
      messageId: '43',
      windowsActionsBlocked: { ownerId: 'owner', reason: 'decision_timeout' },
    });
    await blockedSetup.settled();
    expect(blockedReason).toBe('decision_timeout');
    expect(originWhileBlocked).toBeUndefined();
    expect(isWindowsActionsBlockedForMessage('owner', '43')).toBeUndefined();
  });
  it('binds the authenticated Voice request to the PI turn so control_windows is authorised, scoped to the owner and message, and released after the turn', async () => {
    const origin = { surface: 'desktop' as const, clientId: randomUUID(), ownerId: 'owner' };
    const request = { id: 'upgrade-request' } as unknown as FastifyRequest;
    const seen: Array<{ owner?: FastifyRequest; other?: FastifyRequest; wrongMessage?: FastifyRequest }> = [];
    const { turns, logs, settled } = setup({ async *stream(input) {
      seen.push({
        owner: windowsOwnerRequestForMessage('owner', input.messageId),
        other: windowsOwnerRequestForMessage('other', input.messageId),
        wrongMessage: windowsOwnerRequestForMessage('owner', 'another-message'),
      });
      yield 'Closed.';
    } });
    turns.start({ ...turn, windowsOrigin: origin, windowsOwnerRequest: request });
    await settled();
    expect(seen).toEqual([{ owner: request, other: undefined, wrongMessage: undefined }]);
    expect(logs[0]).toMatchObject({ windowsBinding: 'authenticated' });
    expect(windowsOwnerRequestForMessage('owner', turn.messageId)).toBeUndefined();

    // Without the request the origin still routes, but no tool can claim owner authority.
    const originOnly: Array<FastifyRequest | undefined> = [];
    const second = setup({ async *stream(input) { originOnly.push(windowsOwnerRequestForMessage('owner', input.messageId)); yield 'Ok.'; } });
    second.turns.start({ ...turn, messageId: '44', windowsOrigin: origin });
    await second.settled();
    expect(originOnly).toEqual([undefined]);
    expect(second.logs[0]).toMatchObject({ windowsBinding: 'origin_only' });
  });
  it('binds the asking phone to the PI turn for its owner and message only, and releases it after the turn', async () => {
    const seen: Array<{ owner?: unknown; other?: unknown; wrongMessage?: unknown }> = [];
    const phoneOrigin = { ownerId: 'owner', ownerSessionId: 'session-a' };
    const { turns, settled } = setup({ async *stream(input) {
      seen.push({
        owner: phoneOriginForMessage('owner', input.messageId),
        other: phoneOriginForMessage('other', input.messageId),
        wrongMessage: phoneOriginForMessage('owner', 'another-message'),
      });
      yield 'Shown.';
    } });
    turns.start({ ...turn, messageId: '45', phoneOrigin });
    await settled();
    expect(seen).toEqual([{ owner: phoneOrigin, other: undefined, wrongMessage: undefined }]);
    expect(phoneOriginForMessage('owner', '45')).toBeUndefined();
  });
  it('speaks the Windows fast path answer without starting PI, and otherwise tells PI what was already done', async () => {
    const inputs: ConversationAgentInput[] = [];
    const { turns, spoken, logs, busy, settled } = setup({ async *stream(input) { inputs.push(input); yield 'PI answered.'; } });
    turns.start({ ...turn, delegationId: 'delegate-1', fastPath: { reply: 'Opened YouTube.' } });
    await settled();
    expect(inputs).toEqual([]);
    expect(spoken).toEqual(['Opened YouTube.']);
    expect(logs).toEqual([{ reqId: expect.any(String), engine: 'fast_path', outcome: 'ok', transcriptToFirstTextMs: 100, transcriptToDoneMs: 100, acknowledged: false }]);
    expect(busy).toEqual([true, false]);

    turns.start({ ...turn, fastPath: { note: '[Already acted on for this message by the fast decision path, before this turn: done.]' } });
    await settled();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ fastPathNote: expect.stringContaining('Already acted on') });
    expect(logs[1]).toMatchObject({ engine: 'pi', outcome: 'ok' });
  });
  it('sends the utterance to the PI agent as a voice turn and speaks its answer', async () => {
    const inputs: ConversationAgentInput[] = [];
    const agent: PiVoiceAgent = { async *stream(input) { inputs.push(input); yield 'Two meetings today.'; } };
    const { turns, spoken, logs, busy, settled } = setup(agent);
    const before = performance.now();
    turns.start({ ...turn, proactiveContext: 'Jarvis told Dan about a build.' });
    const after = performance.now();
    await settled();
    expect(inputs).toEqual([{
      messageId: '42', requestId: expect.stringMatching(/^[a-f0-9-]{36}$/u), sessionId: '7', text: 'what is next', channel: 'voice',
      proactiveContext: 'Jarvis told Dan about a build.', onTurnDeadline: expect.any(Function), onVisualAnswer: expect.any(Function),
      onEffects: expect.any(Function), deadlineAt: expect.any(Number),
    }]);
    expect(inputs[0]!.deadlineAt).toBeGreaterThanOrEqual(before + PI_VOICE_TURN_DEADLINE_MS);
    expect(inputs[0]!.deadlineAt).toBeLessThanOrEqual(after + PI_VOICE_TURN_DEADLINE_MS);
    expect(spoken).toEqual(['Two meetings today.']);
    expect(logs).toEqual([{ reqId: inputs[0]!.requestId, engine: 'pi', outcome: 'ok', transcriptToFirstTextMs: 100, transcriptToDoneMs: 100, acknowledged: false }]);
    expect(busy).toEqual([true, false]);
  });

  it('speaks the PI result on the matching client delegation', async () => {
    const spoken: Array<{ text: string; delegationId?: string }> = [];
    const agent = replying('  Authoritative PI result.  ');
    const session = new AbortController();
    const turns = createPiVoiceTurns({
      agent,
      signal: session.signal,
      speak: (text, delegationId) => spoken.push({ text, ...(delegationId ? { delegationId } : {}) }),
      busy: () => undefined,
      log: () => undefined,
      now: () => 100,
    });

    turns.start({ ...turn, delegationId: 'delegate-7' });
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(spoken).toEqual([{
      text: 'Authoritative PI result.',
      delegationId: 'delegate-7',
    }]);
  });

  it('speaks the note before a tool call at once and the answer after it, without repeating the note', async () => {
    const { turns, spoken, logs, settled } = setup(replying(
      'Let me check your calendar. ', { type: 'acknowledgment', text: 'Let me check your calendar. ' },
      'You have two meetings.', { type: 'commentary', text: '' },
    ));
    turns.start(turn);
    await settled();
    expect(spoken).toEqual(['Let me check your calendar.', 'You have two meetings.']);
    expect(logs[0]).toMatchObject({ outcome: 'ok', acknowledged: true });
  });

  it('keeps a long unannounced segment in the answer and still strips a later note', async () => {
    const long = 'First a long stretch of text that the gateway did not announce. '.repeat(10);
    const { turns, spoken, logs, settled } = setup(replying(
      long, 'One moment. ', { type: 'acknowledgment', text: 'One moment. ' }, 'Done.',
    ));
    turns.start(turn);
    await settled();
    expect(logs[0]).toMatchObject({ outcome: 'ok', acknowledged: true });
    expect(spoken).toEqual(['One moment.', `${long}Done.`.trim()]);
  });

  it('says a failure in one short plain sentence and never runs another engine', async () => {
    // eslint-disable-next-line require-yield
    const agent: PiVoiceAgent = { async *stream() { throw new PiGatewayError('pi_unavailable', 'unreachable', { detail: 'connect_failed' }); } };
    const { turns, spoken, logs, settled } = setup(agent);
    turns.start(turn);
    await settled();
    expect(spoken).toEqual([failureCopy.unreachable.voice]);
    expect(logs[0]).toMatchObject({ outcome: 'failed' });
  });

  it('does not let a provider message reach the speaker', async () => {
    // eslint-disable-next-line require-yield
    const agent: PiVoiceAgent = { async *stream() { throw new Error('secret provider detail'); } };
    const { turns, spoken, settled } = setup(agent);
    turns.start(turn);
    await settled();
    expect(spoken).toEqual([recoveryCopy.unsure.en]);
  });

  it('treats an empty answer as a failure instead of speaking silence', async () => {
    const { turns, spoken, logs, settled } = setup(replying('  '));
    turns.start(turn);
    await settled();
    expect(spoken).toEqual([recoveryCopy.unsure.en]);
    expect(logs[0]).toMatchObject({ outcome: 'failed' });
  });

  describe('an empty answer', () => {
    // Chat tells the same: the warning needs a tool that could have run, which only reported tool starts can rule out.
    const agent = (toolRan: boolean): PiVoiceAgent => ({ async *stream(input) {
      if (toolRan) input.onToolActivity?.({ state: 'started', id: 'call_1' });
      yield ' ';
    } });
    it.each([
      [false, failureCopy.no_reply_stream.voice],
      [true, recoveryCopy.unsure.en],
    ])('with a tool run: %s', async (toolRan, expected) => {
      const { turns, spoken, settled } = setup(agent(toolRan), { tool: () => undefined });
      turns.start(turn);
      await settled();
      expect(spoken).toEqual([expected]);
    });

    // The gateway's own tool ledger outranks "a read started": a verified read cannot have changed anything.
    it.each([
      [false, failureCopy.no_reply_stream.voice],
      [true, recoveryCopy.unsure.en],
    ])('follows the engine when it reports whether anything could have run: %s', async (possible, expected) => {
      const { turns, spoken, settled } = setup({ async *stream(input) {
        input.onToolActivity?.({ state: 'started', id: 'call_1' });
        input.onEffects?.(possible);
        yield ' ';
      } }, { tool: () => undefined });
      turns.start(turn);
      await settled();
      expect(spoken).toEqual([expected]);
    });
  });

  describe('an error nobody expected', () => {
    const failing = (possible?: boolean): PiVoiceAgent => ({
      // eslint-disable-next-line require-yield
      async *stream(input) {
        input.onToolActivity?.({ state: 'started', id: 'call_1' });
        if (possible !== undefined) input.onEffects?.(possible);
        throw new Error('secret provider detail');
      },
    });

    it.each([
      ['a verified read only', false, recoveryCopy.generic.en],
      ['something that may have changed', true, recoveryCopy.unsure.en],
      ['no report from the engine', undefined, recoveryCopy.unsure.en],
    ])('warns about a half-done request only after %s', async (_name, possible, expected) => {
      const { turns, spoken, logs, settled } = setup(failing(possible), { tool: () => undefined });
      turns.start(turn);
      await settled();
      expect(spoken).toEqual([expected]);
      expect(logs[0]).toMatchObject({ outcome: 'failed' });
      expect(logs[0]).not.toHaveProperty('answeredFromResult');
    });

    it('keeps the warning when a write was recorded even if the engine says nothing could have run', async () => {
      const { turns, spoken, settled } = setup({
        // eslint-disable-next-line require-yield
        async *stream(input) {
          input.onWriteReceipts?.([{ tool: 'vault_task_complete', effect: 'action', outcome: 'ok', changed: true }]);
          input.onEffects?.(false);
          throw new Error('boom');
        },
      }, { tool: () => undefined });
      turns.start({ ...turn, uiNavigationContext: 'Dan is on the tasks page.' });
      await settled();
      expect(spoken).toEqual([recoveryCopy.unsure.en]);
    });

    it('says it in Danish when Dan spoke Danish', async () => {
      const { turns, spoken, settled } = setup(failing(false), { tool: () => undefined });
      turns.start({ ...turn, text: 'Hvad har jeg på programmet i dag, og hvad skal jeg huske?' });
      await settled();
      expect(spoken).toEqual([recoveryCopy.generic.da]);
    });
  });

  it('gives a verified read told from its own result and marks the turn answered, without changing the outcome', async () => {
    const readout = 'There is nothing in your calendar today, Sunday 20 December.';
    // eslint-disable-next-line require-yield
    const agent: PiVoiceAgent = { async *stream() { throw new PiGatewayError('pi_failed', 'no_reply', { detail: 'no_reply', receipt: readout, answered: true }); } };
    const { turns, logs } = setup(agent);
    const result = await turns.run(turn);
    expect(logs[0]).toMatchObject({ outcome: 'failed', answeredFromResult: true });
    expect(result).toMatchObject({ outcome: 'failed', reply: readout, answeredFromResult: true });
  });

  it('does not mark a write receipt as an answered read', async () => {
    // eslint-disable-next-line require-yield
    const agent: PiVoiceAgent = { async *stream() { throw new PiGatewayError('pi_failed', 'reply_not_written', { receipt: 'Completed task: Pay rent.' }); } };
    const { turns, logs } = setup(agent);
    const result = await turns.run(turn);
    expect(result.reply).toBe('Completed task: Pay rent.');
    expect(logs[0]).not.toHaveProperty('answeredFromResult');
    expect(result).not.toHaveProperty('answeredFromResult');
  });

  it('says nothing and reports the visual when a window Dan can see is the whole answer', async () => {
    const agent: PiVoiceAgent = {
      async *stream(input) { input.onVisualAnswer?.(); yield ' '; },
    };
    const { turns, spoken, logs, settled } = setup(agent);
    turns.start(turn);
    await settled();
    expect(spoken).toEqual([]);
    expect(logs[0]).toMatchObject({ outcome: 'ok' });
  });

  it('still speaks the reply when a visual came with extra context', async () => {
    const agent: PiVoiceAgent = {
      async *stream(input) { input.onVisualAnswer?.(); yield 'You have a clash at three.'; },
    };
    const { turns, spoken, settled } = setup(agent);
    turns.start(turn);
    await settled();
    expect(spoken).toEqual(['You have a clash at three.']);
  });

  it('stops a turn at the deadline and says so in one sentence', async () => {
    const agent: PiVoiceAgent = {
      async *stream(_input, _authorization, signal) {
        await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        yield '';
      },
    };
    const { turns, spoken, logs, settled } = setup(agent, { deadlineMs: 5 });
    turns.start(turn);
    await settled();
    expect(spoken).toEqual([recoveryCopy.unsure.en]);
    expect(logs[0]).toMatchObject({ outcome: 'timeout' });
  });

  it('cancels the turn in flight when Dan says something new, and answers only the newest', async () => {
    const aborted: boolean[] = [];
    const agent: PiVoiceAgent = {
      async *stream(input, _authorization, signal) {
        if (input.text === 'first') {
          await new Promise<void>(resolve => signal.addEventListener('abort', () => { aborted.push(true); resolve(); }, { once: true }));
          throw signal.reason;
        }
        yield 'Second answer.';
      },
    };
    const { turns, spoken, logs, busy, settled } = setup(agent);
    turns.start({ ...turn, text: 'first' });
    await new Promise(resolve => setTimeout(resolve, 1));
    turns.start({ ...turn, text: 'second' });
    await settled();
    expect(aborted).toEqual([true]);
    expect(spoken).toEqual(['Second answer.']);
    expect(logs.map(entry => entry.outcome)).toEqual(['superseded', 'ok']);
    expect(busy).toEqual([true, true, false]);
  });

  it('says nothing more when the relay explicitly stops the turn', async () => {
    let aborted = false;
    const agent: PiVoiceAgent = {
      async *stream(_input, _authorization, signal) {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true }));
        if (signal.aborted) throw signal.reason;
        yield 'Too late.';
      },
    };
    const { turns, spoken, logs, settled } = setup(agent);
    turns.start(turn);
    await new Promise(resolve => setTimeout(resolve, 1));
    turns.cancel();
    await settled();
    expect(aborted).toBe(true);
    expect(spoken).toEqual([]);
    expect(logs[0]).toMatchObject({ outcome: 'cancelled' });
  });

  it('keeps independent work running beside another turn, ends only the one that is named, and busy ends with the last', async () => {
    const aborted: string[] = [];
    const agent: PiVoiceAgent = {
      async *stream(input, _authorization, signal) {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => { aborted.push(input.text); resolve(); }, { once: true }));
        if (signal.aborted) throw signal.reason;
        yield 'Too late.';
      },
    };
    const { turns, spoken, busy, settled } = setup(agent);
    const results = ['a', 'b', 'c'].map(id => turns.run({ ...turn, text: id, messageId: id, delegationId: `call_${id}` }));
    // A spoken turn answers only itself: the independent lookups beside it are not its to cancel.
    turns.start({ ...turn, text: 'spoken', messageId: 'spoken' });
    await settled();
    expect(aborted).toEqual([]);

    turns.cancel('call_b');
    expect((await results[1]!).outcome).toBe('cancelled');
    expect(aborted).toEqual(['b']);
    turns.cancel('call_unknown');
    expect(aborted).toEqual(['b']);
    expect(busy.at(-1)).toBe(true);

    turns.cancel();
    expect((await Promise.all([results[0]!, results[2]!])).map(result => result.outcome)).toEqual(['cancelled', 'cancelled']);
    await settled();
    expect(aborted.sort()).toEqual(['a', 'b', 'c', 'spoken']);
    expect(spoken).toEqual([]);
    expect(busy.at(-1)).toBe(false);
    expect(busy.filter(active => !active)).toHaveLength(1);
  });

  it('says nothing when the voice session ends mid-turn', async () => {
    const agent: PiVoiceAgent = {
      async *stream(_input, _authorization, signal) {
        await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        yield '';
      },
    };
    const { turns, spoken, logs, session, settled } = setup(agent);
    turns.start(turn);
    session.abort();
    await settled();
    expect(spoken).toEqual([]);
    expect(logs[0]).toMatchObject({ outcome: 'cancelled' });
  });

  it('pairs every tool start with one finish when a turn succeeds, fails, is interrupted or the call ends', async () => {
    const tools: PiVoiceToolActivity[] = [];
    const outcomes: string[] = [];
    let reached!: () => void;
    let allLogged!: () => void;
    const logged = new Promise<void>(resolve => { allLogged = resolve; });
    const agent: PiVoiceAgent = {
      async *stream(input, _authorization, signal) {
        const tool = (state: 'started' | 'finished', id: string) => input.onToolActivity?.({ state, id });
        if (input.text === 'success') {
          // Two calls at once: the gateway finishes one (a repeat is ignored), the turn's end finishes the other.
          tool('started', 'a'); tool('started', 'b'); tool('started', 'a'); tool('finished', 'a'); tool('finished', 'a');
          yield 'Done.';
          return;
        }
        tool('started', input.text);
        if (input.text === 'failure') throw new Error('stream broke');
        reached();
        // A stream that reports a call after its turn was stopped is not believed.
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        tool('started', 'late');
      },
    };
    const turnsFor = (signal: AbortSignal) => createPiVoiceTurns({
      agent, signal, speak: () => undefined, busy: () => undefined, now: () => 100,
      tool: activity => tools.push(activity),
      log: entry => { outcomes.push(entry.outcome); if (outcomes.length === 4) allLogged(); },
    });
    const session = new AbortController();
    const turns = turnsFor(session.signal);
    const run = async (text: string) => {
      const waiting = new Promise<void>(resolve => { reached = resolve; });
      turns.start({ ...turn, text });
      await waiting;
    };
    const openIds = () => {
      const open = new Set<string>();
      for (const { state, toolCallId } of tools) {
        if (state === 'started') open.add(toolCallId);
        else open.delete(toolCallId);
      }
      return open;
    };

    await run('interrupted');
    const [interrupted] = openIds();
    // Dan's newer request supersedes the turn: its tool finishes at once, not when its stream unwinds.
    const superseding = run('call end');
    expect(openIds().has(interrupted!)).toBe(false);
    await superseding;
    expect(openIds().size).toBe(1);
    // The call ends with a tool running: it finishes at once too.
    session.abort();
    expect(openIds().size).toBe(0);

    turnsFor(new AbortController().signal).start({ ...turn, text: 'success' });
    turnsFor(new AbortController().signal).start({ ...turn, text: 'failure' });
    await logged;

    expect(outcomes.sort()).toEqual(['cancelled', 'failed', 'ok', 'superseded']);
    expect(openIds().size).toBe(0);
    const started = tools.filter(activity => activity.state === 'started').map(activity => activity.toolCallId);
    const finished = tools.filter(activity => activity.state === 'finished').map(activity => activity.toolCallId);
    // interrupted, call end, a, b, failure: each once, each finished once, and nothing after a turn closed.
    expect(started).toHaveLength(5);
    expect(new Set(started).size).toBe(5);
    expect(finished.sort()).toEqual([...started].sort());
    for (const id of started) expect(id).toMatch(/^tool_[a-f0-9]{32}$/u);
    expect(tools.every(activity => Object.keys(activity).sort().join() === 'state,toolCallId')).toBe(true);
  });

  it('warms the shared conversation when the agent can, and ignores a warm-up failure', async () => {
    let warmed = 0;
    const agent: PiVoiceAgent = { stream: replying().stream, warm: async () => { warmed += 1; throw new Error('cold'); } };
    const { turns, spoken, settled } = setup(agent);
    turns.warm();
    await settled();
    expect(warmed).toBe(1);
    expect(spoken).toEqual([]);
  });
});
