import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { isWindowsActionsBlockedForMessage, sharedVoiceTab, windowsOriginForMessage, windowsOwnerRequestForMessage, windowsScrollCueForMessage, withVoiceTab } from '../core/windows-origin.js';
import { failureCopy, recoveryCopy } from '@jarvis/contracts';
import { phoneOriginForMessage } from '../core/phone-origin.js';
import { describe, expect, it, vi } from 'vitest';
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
  it('keeps the scroll Dan named at the cue on the PI turn\'s own message, and releases it with the turn', async () => {
    const origin = { surface: 'desktop' as const, clientId: randomUUID(), ownerId: 'owner' };
    const cue = { workspaceSessionId: 'ws-1', tabId: 'web-1', motionId: 'm1' };
    let during: unknown;
    const { turns, settled } = setup({ async *stream(input) {
      during = windowsScrollCueForMessage(input.messageId);
      yield 'Stopped.';
    } });
    turns.start({ ...turn, windowsOrigin: origin, expectedMotion: cue });
    await settled();

    expect(during).toEqual(cue);
    expect(windowsScrollCueForMessage(turn.messageId)).toBeUndefined();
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
      onEffects: expect.any(Function), onTravelGap: expect.any(Function), deadlineAt: expect.any(Number),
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

  it('speaks only the report when Jarvis already started what Dan can see, without repeating the note', async () => {
    const note = vi.fn();
    const { turns, spoken, logs, settled } = setup(replying(
      'Opening Notepad to write it. ', { type: 'acknowledgment', text: 'Opening Notepad to write it. ' },
      'Typed hello world in Notepad.',
    ));
    turns.start({ ...turn, quietProgress: true, onAcknowledgment: note });
    await settled();
    expect(spoken).toEqual(['Typed hello world in Notepad.']);
    expect(note).not.toHaveBeenCalled();
    expect(logs[0]).toMatchObject({ outcome: 'ok', acknowledged: false });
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

  describe('a correction to a running turn', () => {
    // The simulated provider: a turn reaches its follow-up request by calling the hook the way the gateway does, take then settle.
    const correctable = (stream: PiVoiceAgent['stream']): PiVoiceAgent => ({ stream, takesCorrections: true });
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>(resolve => { open = resolve; });
      return { opened, open };
    };
    const untilStopped = (signal: AbortSignal) =>
      new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    const phone = { ownerId: 'owner', ownerSessionId: 'phone-1' };
    const ask = (rootMessageId: string, messageId: string, text = 'make it Tuesday') => ({ messageId, rootMessageId, sessionId: '7', text });
    const tooLate = (reason: string, messageId = 'C', rootMessageId = 'A', text = 'make it Tuesday') =>
      ({ status: 'too_late', reason, messageId, rootMessageId, text });
    // Resolved only when `promise` has already settled, so a test can say an outcome is still open.
    const pending = async (promise: Promise<unknown>) => await Promise.race([promise.then(() => false), Promise.resolve().then(() => true)]);

    it('delivers a correction once to the turn it names at its next follow-up, while another turn waits, and keeps its origin', async () => {
      const toolGate = gate();
      const aStarted = gate();
      const aDone = gate();
      const streamed: string[] = [];
      const toolRuns: string[] = [];
      const carried: Record<string, string[]> = {};
      let originAtFollowUp: unknown;
      const { turns, spoken, busy } = setup(correctable(async function* (input) {
        streamed.push(input.messageId);
        const continuation = input.continuation!;
        if (input.messageId === 'A') {
          toolRuns.push('lookup');
          aStarted.open();
          await toolGate.opened;
          const items = continuation.take(2);
          carried.A = items.map(item => item.text);
          originAtFollowUp = phoneOriginForMessage('owner', 'A');
          continuation.settle(items, 'accepted');
          aDone.open();
          yield 'Tuesday works.';
          return;
        }
        // The shared conversation runs the second request after the first has finished.
        await aDone.opened;
        carried.B = continuation.take(2).map(item => item.text);
        yield 'B is ready.';
      }));
      const a = turns.run({ ...turn, messageId: 'A', delegationId: 'call-a', phoneOrigin: phone });
      const b = turns.run({ ...turn, messageId: 'B', delegationId: 'call-b', phoneOrigin: phone, text: 'second' });
      await aStarted.opened;

      const ticket = turns.correct({ ...ask('A', 'C'), phoneOrigin: phone });
      // Held is not delivered: nothing has been sent, and the call returned without waiting for anything.
      expect(ticket.admission).toBe('admitted');
      expect(ticket.state()).toBe('held');
      expect(await pending(ticket.outcome)).toBe(true);
      expect(phoneOriginForMessage('owner', 'C')).toBeUndefined();

      toolGate.open();
      expect(await ticket.outcome).toEqual({ status: 'delivered', round: 2, messageId: 'C', rootMessageId: 'A', text: 'make it Tuesday' });
      expect(await a).toMatchObject({ outcome: 'ok', reply: 'Tuesday works.' });
      expect(await b).toMatchObject({ outcome: 'ok', reply: 'B is ready.' });
      expect(carried).toEqual({ A: ['make it Tuesday'], B: [] });
      // No second request, no replayed tool, nothing said, and A kept the origin its own tools answer to.
      expect(streamed).toEqual(['A', 'B']);
      expect(toolRuns).toEqual(['lookup']);
      expect(originAtFollowUp).toEqual(phone);
      expect(spoken).toEqual([]);
      expect(busy).toEqual([true, true, false]);
      expect(ticket.state()).toBe('delivered');
    });

    it('answers a resend with the same outcome, and carries several corrections in order, each once', async () => {
      const held = gate();
      const carried: string[][] = [];
      const { turns } = setup(correctable(async function* (input) {
        await held.opened;
        const items = input.continuation!.take(2);
        carried.push(items.map(item => item.id));
        input.continuation!.settle(items, 'accepted');
        carried.push(input.continuation!.take(3).map(item => item.id));
        yield 'Done.';
      }));
      const a = turns.run({ ...turn, messageId: 'A' });
      const first = turns.correct(ask('A', 'C1', 'Tuesday'));
      const second = turns.correct(ask('A', 'C2', 'not before ten'));
      const resend = turns.correct(ask('A', 'C1', 'Tuesday'));
      expect(resend).toMatchObject({ admission: 'duplicate', outcome: first.outcome });
      // The same id with other words is a different message, never a quiet replacement of the held one.
      expect(turns.correct(ask('A', 'C1', 'Wednesday'))).toMatchObject({ admission: 'refused' });
      expect(await turns.correct(ask('A', 'C1', 'Wednesday')).outcome).toMatchObject({ status: 'refused', reason: 'conflict', text: 'Wednesday' });
      held.open();
      await a;
      expect(carried).toEqual([['C1', 'C2'], []]);
      expect((await first.outcome).status).toBe('delivered');
      expect((await second.outcome).status).toBe('delivered');
      // Once the turn is gone a resend still gets its settled answer and is not asked of anything again.
      const late = turns.correct(ask('A', 'C1', 'Tuesday'));
      expect(late.admission).toBe('duplicate');
      expect(await late.outcome).toMatchObject({ status: 'delivered', round: 2 });
    });

    it('refuses what does not belong to a running turn of this connection, origin and session, and never reaches the turn', async () => {
      const held = gate();
      const offered: string[] = [];
      const { turns } = setup(correctable(async function* (input) {
        await held.opened;
        offered.push(...input.continuation!.take(2).map(item => item.id));
        yield 'ok';
      }));
      const a = turns.run({ ...turn, messageId: 'A', phoneOrigin: phone });
      const twins = [turns.run({ ...turn, messageId: 'T' }), turns.run({ ...turn, messageId: 'T' })];
      const refused = async (correction: Parameters<typeof turns.correct>[0], reason: string) => {
        const ticket = turns.correct(correction);
        expect(ticket.admission).toBe('refused');
        expect(ticket.state()).toBe('refused');
        expect(await ticket.outcome).toEqual({ status: 'refused', reason, messageId: correction.messageId, rootMessageId: correction.rootMessageId, text: correction.text });
      };
      await refused({ ...ask('gone', 'c1'), phoneOrigin: phone }, 'no_running_turn');
      await refused({ ...ask('A', 'c2'), sessionId: '8', phoneOrigin: phone }, 'session_mismatch');
      await refused({ ...ask('A', 'c3'), phoneOrigin: { ...phone, ownerId: 'other' } }, 'origin_mismatch');
      await refused({ ...ask('A', 'c4'), phoneOrigin: { ...phone, ownerSessionId: 'phone-2' } }, 'origin_mismatch');
      await refused(ask('A', 'c5'), 'origin_mismatch');
      await refused({ ...ask('A', 'c6'), phoneOrigin: phone, voiceSurface: 'carplay' }, 'origin_mismatch');
      await refused({ ...ask('A', 'c7', '  '), phoneOrigin: phone }, 'empty');
      await refused({ ...ask('A', 'A'), phoneOrigin: phone }, 'conflict');
      await refused(ask('T', 'c8'), 'ambiguous_root');
      // A refusal is not recorded: the same message can still be admitted once it is addressed correctly.
      const fixed = turns.correct({ ...ask('A', 'c2'), phoneOrigin: phone });
      expect(fixed.admission).toBe('admitted');
      held.open();
      await Promise.all([a, ...twins]);
      expect(offered).toEqual(['c2']);
      // The turn is over: naming it now is refused too, not queued for the next turn.
      await refused({ ...ask('A', 'c9'), phoneOrigin: phone }, 'no_running_turn');
    });

    it('matches a Windows origin by who, where and which share, never by another share of the same tab', async () => {
      const origin = { surface: 'browser' as const, tabId: 'web-' + randomUUID(), clientId: randomUUID(), ownerId: 'owner' };
      const share = randomUUID();
      const held = gate();
      const { turns } = setup(correctable(async function* (input) {
        await held.opened;
        input.continuation!.settle(input.continuation!.take(2), 'accepted');
        yield 'ok';
      }));
      const a = turns.run({ ...turn, messageId: 'A', windowsOrigin: { ...origin, grant: share } });
      const sameShare = turns.correct({ ...ask('A', 'c1'), windowsOrigin: { ...origin, grant: share } });
      const newShare = turns.correct({ ...ask('A', 'c2'), windowsOrigin: { ...origin, grant: randomUUID() } });
      const noShare = turns.correct({ ...ask('A', 'c3'), windowsOrigin: origin });
      const otherTab = turns.correct({ ...ask('A', 'c4'), windowsOrigin: { ...origin, grant: share, tabId: 'web-' + randomUUID() } });
      const otherClient = turns.correct({ ...ask('A', 'c5'), windowsOrigin: { ...origin, grant: share, clientId: randomUUID() } });
      const unbound = turns.correct({ ...ask('A', 'c6'), windowsScopeUnbound: { ownerId: 'owner' } });
      expect([sameShare, newShare, noShare, otherTab, otherClient, unbound].map(ticket => ticket.admission))
        .toEqual(['admitted', 'refused', 'refused', 'refused', 'refused', 'refused']);
      held.open();
      await a;
      expect((await sameShare.outcome).status).toBe('delivered');
      for (const ticket of [newShare, noShare, otherTab, otherClient, unbound]) {
        expect(await ticket.outcome).toMatchObject({ status: 'refused', reason: 'origin_mismatch', text: 'make it Tuesday' });
      }
    });

    it('never hands the receipt of one share to a resend from another, even after the turn is over', async () => {
      const origin = { surface: 'browser' as const, tabId: 'web-' + randomUUID(), clientId: randomUUID(), ownerId: 'owner' };
      const [oldShare, newShare] = [randomUUID(), randomUUID()];
      const holds = { A: gate(), B: gate() };
      const carried: string[] = [];
      const { turns, logs } = setup(correctable(async function* (input) {
        await holds[input.messageId as 'A' | 'B'].opened;
        const items = input.continuation!.take(2);
        carried.push(...items.map(item => `${input.messageId}:${item.text}`));
        input.continuation!.settle(items, 'accepted');
        yield 'ok';
      }));
      const a = turns.run({ ...turn, messageId: 'A', windowsOrigin: { ...origin, grant: oldShare } });
      const first = turns.correct({ ...ask('A', 'C'), windowsOrigin: { ...origin, grant: oldShare } });
      holds.A.open();
      await a;
      expect(await first.outcome).toMatchObject({ status: 'delivered', round: 2 });

      // The same tab is shared again: a new grant is a new share, so it neither inherits that receipt nor is told it was delivered.
      const resent = turns.correct({ ...ask('A', 'C'), windowsOrigin: { ...origin, grant: newShare } });
      expect(resent.admission).toBe('refused');
      expect(await resent.outcome).toEqual({ status: 'refused', reason: 'origin_mismatch', messageId: 'C', rootMessageId: 'A', text: 'make it Tuesday' });
      const unshared = turns.correct({ ...ask('A', 'C'), windowsOrigin: origin });
      expect(await unshared.outcome).toMatchObject({ status: 'refused', reason: 'origin_mismatch' });
      // It is the same message with other words and another origin: the origin is judged first, so it is not told as a mere conflict either.
      const edited = turns.correct({ ...ask('A', 'C', 'Wednesday'), windowsOrigin: { ...origin, grant: newShare } });
      expect(await edited.outcome).toMatchObject({ status: 'refused', reason: 'origin_mismatch', text: 'Wednesday' });
      // The share that admitted it still gets its own settled receipt, which the refused resends did not change.
      const same = turns.correct({ ...ask('A', 'C'), windowsOrigin: { ...origin, grant: oldShare } });
      expect(same).toMatchObject({ admission: 'duplicate', outcome: first.outcome });
      expect(first.state()).toBe('delivered');

      // The new share's own turn takes no correction that was made under the old one, whether it names the turn or reuses the message.
      const b = turns.run({ ...turn, messageId: 'B', windowsOrigin: { ...origin, grant: newShare } });
      const stale = turns.correct({ ...ask('B', 'D'), windowsOrigin: { ...origin, grant: oldShare } });
      const reused = turns.correct({ ...ask('B', 'C'), windowsOrigin: { ...origin, grant: newShare } });
      expect(await stale.outcome).toMatchObject({ status: 'refused', reason: 'origin_mismatch' });
      expect(await reused.outcome).toMatchObject({ status: 'refused', reason: 'origin_mismatch' });
      holds.B.open();
      await b;
      expect(carried).toEqual(['A:make it Tuesday']);
      // No raw grant reaches what the caller sees or what is logged.
      const seen = JSON.stringify([await first.outcome, await resent.outcome, await stale.outcome, logs]);
      expect(seen).not.toContain(oldShare);
      expect(seen).not.toContain(newShare);
    });

    it('names a Live correction by its Live grant and epoch, never by the call id', async () => {
      const origin = { surface: 'browser' as const, tabId: 'web-' + randomUUID(), clientId: randomUUID(), ownerId: 'owner', grant: randomUUID() };
      const live = { liveGrantId: randomUUID(), epoch: 3, callId: 'call-a' };
      const held = gate();
      const { turns } = setup(correctable(async function* (input) {
        await held.opened;
        input.continuation!.settle(input.continuation!.take(2), 'accepted');
        yield 'ok';
      }));
      const a = turns.run({ ...turn, messageId: 'A', windowsOrigin: { ...origin, liveWork: live } });
      // Another call of the same Live grant and epoch is the same share; another grant or epoch, or no Live name, is not.
      const sameCall = turns.correct({ ...ask('A', 'c1'), windowsOrigin: { ...origin, liveWork: { ...live, callId: 'call-b' } } });
      const newGrant = turns.correct({ ...ask('A', 'c2'), windowsOrigin: { ...origin, liveWork: { ...live, liveGrantId: randomUUID() } } });
      const newEpoch = turns.correct({ ...ask('A', 'c3'), windowsOrigin: { ...origin, liveWork: { ...live, epoch: 4 } } });
      const noLive = turns.correct({ ...ask('A', 'c4'), windowsOrigin: origin });
      expect([sameCall, newGrant, newEpoch, noLive].map(ticket => ticket.admission)).toEqual(['admitted', 'refused', 'refused', 'refused']);
      held.open();
      await a;
      expect((await sameCall.outcome).status).toBe('delivered');
      for (const ticket of [newGrant, newEpoch, noLive]) expect(await ticket.outcome).toMatchObject({ status: 'refused', reason: 'origin_mismatch' });
      // After the turn, a resend under another Live grant still gets no receipt.
      const resent = turns.correct({ ...ask('A', 'c1'), windowsOrigin: { ...origin, liveWork: { ...live, liveGrantId: randomUUID() } } });
      expect(await resent.outcome).toMatchObject({ status: 'refused', reason: 'origin_mismatch' });
      expect(turns.correct({ ...ask('A', 'c1'), windowsOrigin: { ...origin, liveWork: live } }).admission).toBe('duplicate');
    });

    it('names an iPhone Live correction by the same trusted Live grant and epoch, with no raw grant in the receipt or the logs', async () => {
      const live = { liveGrantId: randomUUID(), epoch: 7 };
      const held = gate();
      const carried: string[] = [];
      const { turns, logs } = setup(correctable(async function* (input) {
        await held.opened;
        const items = input.continuation!.take(2);
        carried.push(...items.map(item => item.text));
        input.continuation!.settle(items, 'accepted');
        yield 'ok';
      }));
      const a = turns.run({ ...turn, messageId: 'A', phoneOrigin: phone, live });
      // A phone has no Live name of its own: only the identity the host supplies for the Live call separates one call from the next.
      const same = turns.correct({ ...ask('A', 'c1'), phoneOrigin: phone, live: { ...live } });
      const newGrant = turns.correct({ ...ask('A', 'c2'), phoneOrigin: phone, live: { ...live, liveGrantId: randomUUID() } });
      const newEpoch = turns.correct({ ...ask('A', 'c3'), phoneOrigin: phone, live: { ...live, epoch: 8 } });
      const dropped = turns.correct({ ...ask('A', 'c4'), phoneOrigin: phone });
      const otherPhone = turns.correct({ ...ask('A', 'c5'), phoneOrigin: { ...phone, ownerSessionId: 'phone-2' }, live });
      expect([same, newGrant, newEpoch, dropped, otherPhone].map(ticket => ticket.admission))
        .toEqual(['admitted', 'refused', 'refused', 'refused', 'refused']);
      held.open();
      await a;
      expect(await same.outcome).toMatchObject({ status: 'delivered', round: 2 });
      for (const ticket of [newGrant, newEpoch, dropped, otherPhone]) {
        expect(await ticket.outcome).toMatchObject({ status: 'refused', reason: 'origin_mismatch', text: 'make it Tuesday' });
      }
      expect(carried).toEqual(['make it Tuesday']);

      // After the turn is over, a resend from a later Live call, a changed epoch or no Live identity still gets no receipt.
      const later = [
        turns.correct({ ...ask('A', 'c1'), phoneOrigin: phone, live: { ...live, liveGrantId: randomUUID() } }),
        turns.correct({ ...ask('A', 'c1'), phoneOrigin: phone, live: { ...live, epoch: 8 } }),
        turns.correct({ ...ask('A', 'c1'), phoneOrigin: phone }),
        turns.correct({ ...ask('A', 'c1', 'Wednesday'), phoneOrigin: phone, live: { ...live, epoch: 8 } }),
      ];
      for (const ticket of later) expect(await ticket.outcome).toMatchObject({ status: 'refused', reason: 'origin_mismatch' });
      expect(turns.correct({ ...ask('A', 'c1'), phoneOrigin: phone, live: { ...live } })).toMatchObject({ admission: 'duplicate', outcome: same.outcome });

      // A Live call that was not there when the turn started cannot add itself to it.
      const plain = turns.run({ ...turn, messageId: 'B', phoneOrigin: phone });
      const added = turns.correct({ ...ask('B', 'c6'), phoneOrigin: phone, live });
      expect(await added.outcome).toMatchObject({ status: 'refused', reason: 'origin_mismatch' });
      await plain;
      expect(JSON.stringify([await same.outcome, await newGrant.outcome, ...await Promise.all(later.map(ticket => ticket.outcome)), logs]))
        .not.toContain(live.liveGrantId);
    });

    it('refuses a correction when the agent cannot take one, and gives the turn no hook', async () => {
      const inputs: Array<{ continuation?: unknown }> = [];
      const hold = gate();
      const { turns } = setup({ async *stream(input) { inputs.push(input); await hold.opened; yield 'ok'; } });
      const a = turns.run({ ...turn, messageId: 'A' });
      const ticket = turns.correct(ask('A', 'C'));
      expect(await ticket.outcome).toMatchObject({ status: 'refused', reason: 'unsupported', text: 'make it Tuesday' });
      hold.open();
      await a;
      expect(inputs).toHaveLength(1);
      expect('continuation' in inputs[0]!).toBe(false);
    });

    it('reports it too late when the tool was already dispatched and the turn ends with no follow-up, and neither replays nor cancels', async () => {
      const toolGate = gate();
      const started = gate();
      const runs: string[] = [];
      const tools: PiVoiceToolActivity[] = [];
      const { turns } = setup(correctable(async function* (input) {
        input.onToolActivity?.({ state: 'started', id: 't1' });
        runs.push('t1');
        started.open();
        await toolGate.opened;
        input.onToolActivity?.({ state: 'finished', id: 't1' });
        yield 'Found it.';
      }), { tool: activity => tools.push(activity) });
      const a = turns.run({ ...turn, messageId: 'A' });
      await started.opened;
      const ticket = turns.correct(ask('A', 'C'));
      expect(ticket.state()).toBe('held');
      toolGate.open();
      expect(await a).toMatchObject({ outcome: 'ok', reply: 'Found it.' });
      expect(await ticket.outcome).toEqual(tooLate('turn_ended'));
      expect(runs).toEqual(['t1']);
      expect(tools.map(activity => activity.state)).toEqual(['started', 'finished']);
    });

    it('says a failed turn was too late for it', async () => {
      const { turns } = setup(correctable(async function* () { await Promise.resolve(); yield* []; throw new Error('boom'); }));
      const a = turns.run({ ...turn, messageId: 'A' });
      const ticket = turns.correct(ask('A', 'C'));
      expect(await a).toMatchObject({ outcome: 'failed' });
      expect(await ticket.outcome).toEqual(tooLate('failed'));
    });

    // What the other, independent turn does when this one is stopped: the session ending and the deadline reach every turn, nothing else does.
    const stoppedBy = [
      ['cancel', 'cancelled', 'running'], ['a newer spoken turn', 'replaced', 'running'],
      ['the session ending', 'session_ended', 'cancelled'], ['the deadline', 'timeout', 'timeout'],
    ] as const;
    it.each(stoppedBy)('tells a held correction it was too late the moment %s stops its turn, and leaves the other turn running', async (how, reason, otherEnds) => {
      const { turns, session } = setup(correctable(async function* (input, _authorization, signal) {
        if (input.messageId === 'N') { yield 'newer'; return; }
        await untilStopped(signal);
        yield 'unreachable';
      }), how === 'the deadline' ? { deadlineMs: 20 } : {});
      turns.start({ ...turn, messageId: 'A', delegationId: 'call-a' });
      let other = 'running';
      void turns.run({ ...turn, messageId: 'B', delegationId: 'call-b' }).then(result => { other = result.outcome; });
      const ticket = turns.correct(ask('A', 'C'));
      expect(ticket.state()).toBe('held');
      if (how === 'cancel') turns.cancel('call-a');
      else if (how === 'a newer spoken turn') turns.start({ ...turn, messageId: 'N', text: 'newer' });
      else if (how === 'the session ending') session.abort();
      if (how !== 'the deadline') {
        // Before the stream has unwound: nothing waits on the provider for a turn that is no longer wanted.
        expect(ticket.state()).toBe('too_late');
        const late = turns.correct(ask('A', 'C2'));
        expect(late.state()).toBe('too_late');
        expect(await late.outcome).toEqual(tooLate(reason, 'C2'));
      }
      expect(await ticket.outcome).toEqual(tooLate(reason));
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(other).toBe(otherEnds);
      turns.cancel();
    });

    it('keeps a correction that the provider never took and offers it again; one that may have been taken is not offered again', async () => {
      const rounds: string[][] = [];
      const answers = ['not_taken', 'accepted'] as const;
      const said = gate();
      const { turns } = setup(correctable(async function* (input) {
        await said.opened;
        for (const [index, answer] of answers.entries()) {
          const items = input.continuation!.take(index + 2);
          rounds.push(items.map(item => item.id));
          input.continuation!.settle(items, answer);
        }
        yield 'Done.';
      }));
      const retried = turns.run({ ...turn, messageId: 'A' });
      const ticket = turns.correct(ask('A', 'C'));
      said.open();
      await retried;
      expect(rounds).toEqual([['C'], ['C']]);
      expect(await ticket.outcome).toEqual({ status: 'delivered', round: 3, messageId: 'C', rootMessageId: 'A', text: 'make it Tuesday' });

      const unconfirmed: string[][] = [];
      const again = gate();
      const second = setup(correctable(async function* (input) {
        await again.opened;
        const items = input.continuation!.take(2);
        unconfirmed.push(items.map(item => item.id));
        input.continuation!.settle(items, 'unknown');
        unconfirmed.push(input.continuation!.take(3).map(item => item.id));
        yield 'Done.';
      }));
      const ran = second.turns.run({ ...turn, messageId: 'A' });
      const maybe = second.turns.correct(ask('A', 'C'));
      again.open();
      await ran;
      expect(unconfirmed).toEqual([['C'], []]);
      expect(await maybe.outcome).toEqual({ status: 'unknown', reason: 'unconfirmed', messageId: 'C', rootMessageId: 'A', text: 'make it Tuesday' });
    });

    it('does not call a correction delivered while its request is in flight, or when the turn ends before the answer is confirmed', async () => {
      const sent = gate();
      const answer = gate();
      const said = gate();
      const inFlight = setup(correctable(async function* (input) {
        await said.opened;
        const items = input.continuation!.take(2);
        sent.open();
        await answer.opened;
        input.continuation!.settle(items, 'accepted');
        yield 'Done.';
      }));
      const a = inFlight.turns.run({ ...turn, messageId: 'A' });
      const ticket = inFlight.turns.correct(ask('A', 'C'));
      said.open();
      await sent.opened;
      expect(ticket.state()).toBe('sent');
      expect(await pending(ticket.outcome)).toBe(true);
      answer.open();
      await a;
      expect(await ticket.outcome).toMatchObject({ status: 'delivered' });

      const later = gate();
      const never = setup(correctable(async function* (input) { await later.opened; input.continuation!.take(2); yield 'Done.'; }));
      const b = never.turns.run({ ...turn, messageId: 'A' });
      const unsettled = never.turns.correct(ask('A', 'C'));
      later.open();
      await b;
      expect(await unsettled.outcome).toMatchObject({ status: 'unknown', reason: 'unconfirmed' });
    });

    it.each([['unknown', 'unknown'], ['not_taken', 'too_late']] as const)(
      'when a cancel meets a sent correction and the provider reports %s, the outcome is %s and it is never delivered', async (report, status) => {
        const sent = gate();
        const said = gate();
        const { turns } = setup(correctable(async function* (input, _authorization, signal) {
          await said.opened;
          const items = input.continuation!.take(2);
          sent.open();
          await untilStopped(signal).catch(() => undefined);
          input.continuation!.settle(items, report);
          signal.throwIfAborted();
          yield 'unreachable';
        }));
        const a = turns.run({ ...turn, messageId: 'A', delegationId: 'call-a' });
        const ticket = turns.correct(ask('A', 'C'));
        said.open();
        await sent.opened;
        turns.cancel('call-a');
        expect(await a).toMatchObject({ outcome: 'cancelled' });
        expect(await ticket.outcome).toMatchObject({ status, text: 'make it Tuesday' });
      });

    it('keeps a reconnect from carrying a correction to another turn: the old turn ends it, the new connection refuses it', async () => {
      const agent = (offered: string[]) => correctable(async function* (input, _authorization, signal) {
        if (input.messageId === 'A') await untilStopped(signal);
        offered.push(...input.continuation!.take(2).map(item => item.id));
        yield 'ok';
      });
      const before: string[] = [];
      const first = setup(agent(before));
      void first.turns.run({ ...turn, messageId: 'A' }).catch(() => undefined);
      const held = first.turns.correct(ask('A', 'C'));
      first.session.abort();
      expect(await held.outcome).toEqual(tooLate('session_ended'));

      const after: string[] = [];
      const second = setup(agent(after));
      const next = second.turns.run({ ...turn, messageId: 'N' });
      const replay = second.turns.correct(ask('A', 'C'));
      expect(await replay.outcome).toMatchObject({ status: 'refused', reason: 'no_running_turn', text: 'make it Tuesday' });
      expect(await next).toMatchObject({ outcome: 'ok' });
      expect(after).toEqual([]);
      expect(before).toEqual([]);
    });

    describe('one route for each saved message', () => {
      it('refuses a correction under the id of a message that already started as its own turn: running, cancelled or over', async () => {
        const hold = gate();
        const started: string[] = [];
        const offered: string[] = [];
        const { turns } = setup(correctable(async function* (input, _authorization, signal) {
          started.push(input.messageId);
          if (input.messageId === 'A') {
            await hold.opened;
            const items = input.continuation!.take(2);
            offered.push(...items.map(item => item.id));
            input.continuation!.settle(items, 'accepted');
            yield 'A is done.';
            return;
          }
          if (input.messageId === 'X') await untilStopped(signal);
          if (input.messageId === 'W') await hold.opened;
          yield input.messageId;
        }));
        const a = turns.run({ ...turn, messageId: 'A', delegationId: 'call-a' });
        expect(await turns.run({ ...turn, messageId: 'D' })).toMatchObject({ outcome: 'ok', reply: 'D' });
        const cancelled = turns.run({ ...turn, messageId: 'X', delegationId: 'call-x' });
        turns.cancel('call-x');
        expect(await cancelled).toMatchObject({ outcome: 'cancelled' });
        const running = turns.run({ ...turn, messageId: 'W' });

        for (const id of ['D', 'X', 'W']) {
          const ticket = turns.correct(ask('A', id, `words of ${id}`));
          expect(ticket.admission).toBe('refused');
          expect(await ticket.outcome).toEqual({ status: 'refused', reason: 'conflict', messageId: id, rootMessageId: 'A', text: `words of ${id}` });
        }
        // A new message is still taken, and no refusal touched the turns of the connection.
        const taken = turns.correct(ask('A', 'C'));
        hold.open();
        expect(await a).toMatchObject({ outcome: 'ok' });
        expect(await running).toMatchObject({ outcome: 'ok', reply: 'W' });
        expect(await taken.outcome).toMatchObject({ status: 'delivered', messageId: 'C' });
        expect(offered).toEqual(['C']);
        expect(started).toEqual(['A', 'D', 'X', 'W']);
      });

      it('never runs an admitted correction as a turn, cancels or replaces no other turn for it, and keeps its outcome', async () => {
        const hold = gate();
        const streamed: string[] = [];
        const { turns, spoken, busy, logs } = setup(correctable(async function* (input) {
          streamed.push(input.messageId);
          await hold.opened;
          const items = input.continuation!.take(2);
          input.continuation!.settle(items, 'accepted');
          yield `${input.messageId} is done.`;
        }));
        turns.start({ ...turn, messageId: 'A', delegationId: 'call-a' });
        const ticket = turns.correct(ask('A', 'C'));
        expect(ticket.admission).toBe('admitted');
        const before = { busy: [...busy], logs: logs.length };

        // The reverse race: the same saved message reaches the ordinary route after a turn took it for a correction.
        const asTool = await turns.run({ ...turn, messageId: 'C', text: 'make it Tuesday', delegationId: 'call-c' });
        expect(asTool).toEqual({ outcome: 'failed', reply: recoveryCopy.generic.en, acknowledged: false, hadToolActivity: false, writeReceipts: [] });
        turns.start({ ...turn, messageId: 'C', text: 'make it Tuesday' });
        expect(streamed).toEqual(['A']);
        expect({ busy, logs: logs.length }).toEqual(before);
        expect(ticket.state()).toBe('held');

        hold.open();
        expect(await ticket.outcome).toEqual({ status: 'delivered', round: 2, messageId: 'C', rootMessageId: 'A', text: 'make it Tuesday' });
        await new Promise(resolve => setTimeout(resolve, 10));
        // The spoken turn that started it was not replaced and said its answer once; the correction ran nowhere else.
        expect(spoken).toEqual(['A is done.']);
        expect(streamed).toEqual(['A']);
        // Even over, the message cannot run, and a resend of the correction still gets the receipt it already had.
        expect(await turns.run({ ...turn, messageId: 'C' })).toMatchObject({ outcome: 'failed', acknowledged: false });
        expect(streamed).toEqual(['A']);
        expect(turns.correct(ask('A', 'C'))).toMatchObject({ admission: 'duplicate', outcome: ticket.outcome });
      });

      it('does not limit a message to one tool call, treats identical words in distinct messages as distinct, and frees an id refused for another reason', async () => {
        const hold = gate();
        const streamed: string[] = [];
        const offered: string[] = [];
        const { turns } = setup(correctable(async function* (input) {
          streamed.push(input.messageId);
          if (input.messageId === 'A') {
            await hold.opened;
            const items = input.continuation!.take(2);
            offered.push(...items.map(item => item.id));
            input.continuation!.settle(items, 'accepted');
          }
          yield 'ok';
        }));
        // One press may call a tool more than once: each call is a turn of the same message.
        const calls = [turns.run({ ...turn, messageId: 'T', delegationId: 'one' }), turns.run({ ...turn, messageId: 'T', delegationId: 'two' })];
        expect((await Promise.all(calls)).map(result => result.outcome)).toEqual(['ok', 'ok']);
        expect(streamed).toEqual(['T', 'T']);

        const a = turns.run({ ...turn, messageId: 'A' });
        const first = turns.correct(ask('A', 'C1', 'Tuesday'));
        const second = turns.correct(ask('A', 'C2', 'Tuesday'));
        expect([first.admission, second.admission]).toEqual(['admitted', 'admitted']);

        // A message refused because there was nothing to correct was never held, so it is still free to be its own turn once.
        const early = turns.correct(ask('gone', 'R'));
        expect(await early.outcome).toMatchObject({ status: 'refused', reason: 'no_running_turn' });
        expect(await turns.run({ ...turn, messageId: 'R' })).toMatchObject({ outcome: 'ok' });
        expect(await turns.correct(ask('A', 'R')).outcome).toMatchObject({ status: 'refused', reason: 'conflict' });

        hold.open();
        await a;
        expect(offered).toEqual(['C1', 'C2']);
        expect([(await first.outcome).status, (await second.outcome).status]).toEqual(['delivered', 'delivered']);
      });
    });
  });
});
