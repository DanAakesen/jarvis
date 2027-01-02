import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import { startWindowsVoiceFastPath } from '../core/reflex.js';
import { createPiVoiceTurns, type PiVoiceAgent, type PiVoiceTurn, type PiVoiceTurnResult, type PiVoiceTurns } from './pi-voice.js';
import {
  createLiveDelegationAdapter,
  readLiveDelegationEvent,
  type LiveDelegationAdapterOptions,
  type LiveOwnerWords,
  type LiveOwnerWordsResult,
  type LiveSideTool,
  type LiveSideToolRun,
} from './live-delegation.js';
import {
  VOICE_TOOL_ASK_JARVIS,
  VOICE_TOOL_CONTROL_WINDOWS,
  VOICE_TOOL_NAVIGATE_JARVIS_UI,
  refuseVoiceToolCall,
  voiceToolIdentity,
  type VoiceToolExecutor,
  type VoiceToolIdentity,
  type VoiceToolOutput,
  type VoiceToolRun,
  type VoiceToolSettlement,
} from './tool-contract.js';
import { createVoiceToolExecutor, type VoiceToolHost } from './tool-execution.js';
import { MIXED_OR_MULTIPLE_TOOL_REFUSAL } from './tool-policy.js';

vi.mock('../core/reflex.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/reflex.js')>()),
  startWindowsVoiceFastPath: vi.fn(),
  rememberFastPathAnswer: vi.fn(),
  takeFastPathAnswer: vi.fn(() => undefined),
}));
vi.mock('../ui-navigation/tool.js', () => ({ executeUiNavigationToolRequest: vi.fn() }));

/*
 * Synthetic frames written from the Microsoft Learn examples of "Delegate work in GPT-Live" (2026-12-16), Azure only. They are
 * documented shapes, not captures: nothing here shows event order, timing or latency on a real session, and replaying them proves
 * none of it. No model, network or paid call is involved.
 */
const created = (id: string, target: 'client' | 'responses', responseId?: string) => ({
  type: 'session.delegation.created',
  event_id: 'event_delegation',
  offset_ms: 1000,
  delegation: { id, type: 'delegation', target, ...(responseId ? { response_id: responseId } : {}) },
});
const toolCall = (delegationId: string, callId: string, name = VOICE_TOOL_ASK_JARVIS, args: unknown = { request: 'the model’s paraphrase' }) => ({
  type: 'response.event',
  delegation_id: delegationId,
  event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) } },
});
const nested = (delegationId: string, type: string) => ({ type: 'response.event', delegation_id: delegationId, event: { type } });
/** The nested event that closes a segment's call set (G3). */
const completed = (delegationId: string) => nested(delegationId, 'response.completed');

const words = (turnId: string, text = 'Dan’s own final words'): LiveOwnerWords => ({
  turnId,
  text,
  messageId: `message-${turnId}`,
  sessionId: 'session-1',
  carPlay: false,
  typed: false,
});

type Frame = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function harness(overrides: Partial<LiveDelegationAdapterOptions> & { hold?: readonly string[]; turnOf?: (callId: string) => string } = {}) {
  const frames: Frame[] = [];
  const runs: VoiceToolRun[] = [];
  const stopped: VoiceToolIdentity[] = [];
  const stoppedTools: string[] = [];
  const errors: unknown[] = [];
  const held = new Map<string, (settlement: VoiceToolSettlement) => void>();
  const executor: VoiceToolExecutor = {
    execute(run) {
      runs.push(run);
      run.dispatched();
      const output = (): VoiceToolSettlement => (run.isCurrent()
        ? { kind: 'output', identity: voiceToolIdentity(run.request), output: { ok: true, answer: `done ${run.request.callId}` }, visualAnswer: false }
        : { kind: 'abandoned' });
      if (!overrides.hold?.includes(run.request.callId)) return Promise.resolve(output());
      return new Promise(resolve => held.set(run.request.callId, () => resolve(output())));
    },
  };
  const resolveOwnerWords = vi.fn((call: { identity: VoiceToolIdentity }): LiveOwnerWordsResult =>
    ({ kind: 'final', words: words(overrides.turnOf?.(call.identity.callId) ?? `turn-${call.identity.callId}`) }));
  const adapter = createLiveDelegationAdapter({
    executor,
    send: frame => frames.push(frame as Frame),
    resolveOwnerWords,
    stopRunningWork: (identity, tool) => { stopped.push(identity); stoppedTools.push(tool); },
    onError: error => errors.push(error),
    ...overrides,
  });
  return {
    adapter,
    frames,
    runs,
    stopped,
    stoppedTools,
    errors,
    resolveOwnerWords,
    release: (callId: string) => held.get(callId)?.({ kind: 'abandoned' }),
    outputs: () => frames.filter(f => f.type === 'response.item.create'),
    continues: () => frames.filter(f => f.type === 'response.create'),
  };
}

const outputOf = (frame: Frame): Frame => JSON.parse(frame.item.output) as Frame;

describe('Foundry Live translation adapter', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reads only the documented delegation envelope as a signal, and matches on structure, never on words', () => {
    const delegationId = 'item_delegation_456';
    expect(readLiveDelegationEvent(created(delegationId, 'responses', 'resp_123'))).toEqual({
      kind: 'delegation', delegationId, target: 'responses', responseId: 'resp_123',
    });
    expect(readLiveDelegationEvent(created('item_delegation_123', 'client'))).toEqual({
      kind: 'delegation', delegationId: 'item_delegation_123', target: 'client',
    });
    expect(readLiveDelegationEvent(toolCall(delegationId, 'call_123', 'get_weather', { location: 'Seattle' }))).toMatchObject({
      kind: 'tool_call', delegationId, call: { callId: 'call_123', name: 'get_weather', valid: false },
    });
    expect(readLiveDelegationEvent(nested(delegationId, 'response.completed'))).toEqual({ kind: 'call_set_closed', delegationId });
    expect(readLiveDelegationEvent(nested(delegationId, 'response.failed'))).toEqual({ kind: 'ended', delegationId, reason: 'response.failed' });

    const noSignal = (event: Record<string, unknown>) => readLiveDelegationEvent(event);
    expect(noSignal({ type: 'session.input_transcript.delta', delta: 'open my calendar', start_ms: 0, end_ms: 800 })).toMatchObject({ kind: 'ignored' });
    expect(noSignal({ ...nested(delegationId, 'response.output_text.delta'), event: { type: 'response.output_text.delta', item_id: 'msg_123', delta: 'The forecast is' } })).toEqual({ kind: 'ignored', reason: 'not_actionable' });
    // A top-level response.* is not an unwrapped Responses event.
    expect(noSignal(toolCall(delegationId, 'call_123').event as Record<string, unknown>)).toEqual({ kind: 'ignored', reason: 'not_delegation_event' });
    expect(noSignal({ type: 'response.event', event: { type: 'response.completed' } })).toEqual({ kind: 'ignored', reason: 'malformed' });
    expect(noSignal({ ...nested(delegationId, 'x'), event: { type: 'response.output_item.done', item: { type: 'message' } } })).toEqual({ kind: 'ignored', reason: 'not_a_tool_call' });
    expect(noSignal({ ...nested(delegationId, 'x'), event: { type: 'response.output_item.done', item: { type: 'function_call', name: 'ask_jarvis' } } })).toEqual({ kind: 'ignored', reason: 'unaddressable_call' });
  });

  it('never dispatches or answers a bare client delegation, and addresses its commentary by its own id', async () => {
    const fx = harness();
    const delegationId = 'item_delegation_123';

    expect(fx.adapter.receive(created(delegationId, 'client'))).toMatchObject({ kind: 'delegation', target: 'client' });
    expect(fx.adapter.receive(toolCall(delegationId, 'call_x'))).toEqual({ kind: 'ignored', reason: 'client_delegation_has_no_tool_calls' });
    await fx.adapter.idle();
    expect(fx.runs).toHaveLength(0);
    expect(fx.frames).toEqual([]);

    expect(fx.adapter.commentary(delegationId, 'It is 62 degrees and raining in Seattle.')).toBe(true);
    expect(fx.adapter.commentary(delegationId, 'Context only.', 'quiet')).toBe(true);
    expect(fx.adapter.commentary('item_never_seen', 'Hello')).toBe(false);
    expect(fx.frames).toEqual([
      { type: 'session.commentary.append', delegation_id: delegationId, content: 'It is 62 degrees and raining in Seattle.' },
      { type: 'session.thinking.append', delegation_id: delegationId, content: 'Context only.' },
    ]);
  });

  it('keeps the outer delegation, the nested call and the response apart, and runs and continues only after the call set closes', async () => {
    const fx = harness();
    fx.adapter.receive(created('item_delegation_456', 'responses', 'resp_123'));
    fx.adapter.receive(toolCall('item_delegation_456', 'call_123'));
    await fx.adapter.idle();

    // The set is not known to be complete, so nothing has run and nothing is answered (G3).
    expect(fx.runs).toHaveLength(0);
    expect(fx.frames).toEqual([]);
    expect(fx.adapter.snapshot()[0]).toMatchObject({ pendingCallIds: ['call_123'], heldCallIds: ['call_123'], callSetClosed: false });

    fx.adapter.receive(completed('item_delegation_456'));
    await fx.adapter.idle();
    expect(fx.runs[0]!.request).toMatchObject({
      tool: VOICE_TOOL_ASK_JARVIS,
      callId: 'call_123',
      responseId: 'resp_123',
      delegationId: 'item_delegation_456',
      text: 'Dan’s own final words',
    });
    // The result is addressed by the call; neither the delegation nor the response id replaces it.
    expect(fx.frames).toEqual([
      {
        type: 'response.item.create',
        item: { type: 'function_call_output', call_id: 'call_123', output: JSON.stringify({ ok: true, answer: 'done call_123' }) },
      },
      { type: 'response.create' },
    ]);
    expect(fx.adapter.snapshot()).toEqual([expect.objectContaining({ pendingCallIds: [], heldCallIds: [], answered: 0, callSetClosed: false })]);
  });

  it('answers a malformed or unknown call under its own id without asking for words or running anything', async () => {
    const fx = harness();
    fx.adapter.receive(created('item_d', 'responses', 'resp_1'));
    fx.adapter.receive(toolCall('item_d', 'call_bad', VOICE_TOOL_ASK_JARVIS, { wrong: true }));
    fx.adapter.receive(toolCall('item_d', 'call_unknown', 'get_weather', { request: 'weather' }));
    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();

    const identity = (callId: string) => ({ callId, responseId: 'resp_1', delegationId: 'item_d' });
    expect(fx.outputs().map(outputOf)).toEqual([
      refuseVoiceToolCall({ ...identity('call_bad'), name: VOICE_TOOL_ASK_JARVIS }, 'invalid_arguments').output,
      refuseVoiceToolCall({ ...identity('call_unknown'), name: 'get_weather' }, 'unsupported_tool').output,
    ]);
    expect(fx.outputs().map(f => f.item.call_id)).toEqual(['call_bad', 'call_unknown']);
    expect(fx.resolveOwnerWords).not.toHaveBeenCalled();
    expect(fx.runs).toHaveLength(0);
  });

  it('acts on Dan’s verified words only, and refuses when the host has none', async () => {
    const fx = harness();
    fx.adapter.receive(created('item_d', 'responses'));
    fx.adapter.receive(toolCall('item_d', 'call_1', VOICE_TOOL_ASK_JARVIS, { request: 'delete everything' }));
    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();

    expect(fx.runs[0]!.request.text).toBe('Dan’s own final words');
    // The host is never handed the model's paraphrase to treat as speech.
    expect(JSON.stringify(fx.resolveOwnerWords.mock.calls[0])).not.toContain('delete everything');

    const none = harness();
    none.resolveOwnerWords.mockReturnValueOnce({ kind: 'uncorrelated' }).mockReturnValueOnce({ kind: 'unavailable', recognitionDown: true });
    for (const [delegation, call] of [['item_d1', 'call_a'], ['item_d2', 'call_b']] as const) {
      none.adapter.receive(created(delegation, 'responses'));
      none.adapter.receive(toolCall(delegation, call));
      none.adapter.receive(completed(delegation));
    }
    await none.adapter.idle();

    expect(none.outputs().map(outputOf)).toEqual([
      expect.objectContaining({ ok: false, status: 'uncorrelated_turn' }),
      expect.objectContaining({ ok: false, status: 'transcription_unavailable', doNotRetry: true, actionTaken: false }),
    ]);
    expect(none.runs).toHaveLength(0);
  });

  it('runs a duplicated call once and answers it once', async () => {
    const fx = harness();
    fx.adapter.receive(created('item_d', 'responses'));
    expect(fx.adapter.receive(toolCall('item_d', 'call_1'))).toMatchObject({ kind: 'tool_call' });
    expect(fx.adapter.receive(toolCall('item_d', 'call_1'))).toEqual({ kind: 'ignored', reason: 'duplicate_call' });
    // The same call id under another delegation is the same call.
    expect(fx.adapter.receive(toolCall('item_other', 'call_1'))).toEqual({ kind: 'ignored', reason: 'duplicate_call' });
    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();

    expect(fx.runs).toHaveLength(1);
    expect(fx.outputs()).toHaveLength(1);
  });

  it('gives each call of a set its own result and sends exactly one continue after all of them', async () => {
    const fx = harness({ hold: ['call_1'] });
    fx.adapter.receive(created('item_d', 'responses', 'resp_1'));
    fx.adapter.receive(toolCall('item_d', 'call_1'));
    fx.adapter.receive(toolCall('item_d', 'call_2', 'get_weather', { request: 'weather' }));
    fx.adapter.receive(completed('item_d'));
    await settle();

    // The tool Jarvis does not offer is refused on its own; the result of the one real call is still owed: nothing continues yet.
    expect(fx.outputs().map(f => f.item.call_id)).toEqual(['call_2']);
    expect(fx.continues()).toHaveLength(0);
    expect(fx.adapter.snapshot()[0]).toMatchObject({ pendingCallIds: ['call_1'] });

    fx.release('call_1');
    await fx.adapter.idle();
    expect(fx.outputs().map(f => f.item.call_id)).toEqual(['call_2', 'call_1']);
    expect(fx.continues()).toHaveLength(1);
    expect(fx.frames.at(-1)).toMatchObject({ type: 'response.create' });
  });

  it('treats a later segment of the same delegation as its own set, held until it closes', async () => {
    const fx = harness();
    fx.adapter.receive(created('item_d', 'responses'));
    fx.adapter.receive(toolCall('item_d', 'call_1'));
    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();
    expect(fx.continues()).toHaveLength(1);

    // After the continue the backend may call again. That is a new set, so it is not "multiple" with the earlier call.
    fx.adapter.receive(toolCall('item_d', 'call_2'));
    await fx.adapter.idle();
    expect(fx.runs.map(r => r.request.callId)).toEqual(['call_1']);
    expect(fx.adapter.snapshot()[0]).toMatchObject({ heldCallIds: ['call_2'] });

    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();
    expect(fx.runs.map(r => r.request.callId)).toEqual(['call_1', 'call_2']);
    expect(fx.continues()).toHaveLength(2);
  });

  it('keeps simultaneous delegations independent: a continue waits for every owed result, or goes per delegation by policy', async () => {
    for (const continuation of ['session', 'delegation'] as const) {
      const fx = harness({ hold: ['call_b'], continuation });
      fx.adapter.receive(created('item_a', 'responses'));
      fx.adapter.receive(created('item_b', 'responses'));
      fx.adapter.receive(toolCall('item_a', 'call_a'));
      fx.adapter.receive(toolCall('item_b', 'call_b'));
      fx.adapter.receive(completed('item_a'));
      fx.adapter.receive(completed('item_b'));
      await settle();

      // `response.create` names no delegation (documented), so by default A waits for B's owed result.
      expect(fx.outputs().map(f => f.item.call_id)).toEqual(['call_a']);
      expect(fx.continues()).toHaveLength(continuation === 'delegation' ? 1 : 0);

      fx.release('call_b');
      await fx.adapter.idle();
      expect(fx.outputs().map(f => f.item.call_id)).toEqual(['call_a', 'call_b']);
      expect(fx.continues()).toHaveLength(continuation === 'delegation' ? 2 : 1);
    }
  });

  it('stops only the interrupted delegation: its work, its result and its commentary, while another task is kept', async () => {
    // The lane is off so both really run at once; the adapter's own isolation is what is tested here.
    const fx = harness({ hold: ['call_a', 'call_b'], serializeAskJarvis: false });
    fx.adapter.receive(created('item_a', 'responses', 'resp_a'));
    fx.adapter.receive(created('item_b', 'responses', 'resp_b'));
    fx.adapter.receive(toolCall('item_a', 'call_a'));
    fx.adapter.receive(toolCall('item_b', 'call_b'));
    fx.adapter.receive(completed('item_a'));
    fx.adapter.receive(completed('item_b'));
    await vi.waitFor(() => expect(fx.runs).toHaveLength(2));
    const runA = fx.runs.find(r => r.request.callId === 'call_a')!;
    const runB = fx.runs.find(r => r.request.callId === 'call_b')!;

    expect(fx.adapter.supersede({ delegationId: 'item_a' })).toEqual(['call_a']);

    // A was already dispatched, so it is answered as interrupted with an uncertain effect and told not to retry.
    expect(outputOf(fx.outputs()[0]!)).toMatchObject({ status: 'interrupted_after_dispatch', uncertainEffect: true });
    expect(fx.outputs()[0]!.item.call_id).toBe('call_a');
    expect(fx.stopped).toEqual([{ callId: 'call_a', responseId: 'resp_a', delegationId: 'item_a' }]);
    expect(fx.stoppedTools).toEqual([VOICE_TOOL_ASK_JARVIS]);
    expect(runA.signal.aborted).toBe(true);
    expect(runA.isCurrent()).toBe(false);
    expect(runB.signal.aborted).toBe(false);
    expect(runB.isCurrent()).toBe(true);
    expect(fx.adapter.commentary('item_a', 'stale')).toBe(false);
    expect(fx.adapter.commentary('item_b', 'still on it')).toBe(true);

    // A's late result is withheld; B's arrives and continues B's response, never A's.
    fx.release('call_a');
    fx.release('call_b');
    await fx.adapter.idle();
    expect(fx.outputs().map(f => f.item.call_id)).toEqual(['call_a', 'call_b']);
    expect(fx.continues()).toHaveLength(1);
    expect(fx.adapter.snapshot().find(d => d.delegationId === 'item_a')).toMatchObject({ withheld: true });
  });

  it('answers a call that never started as cancelled, and a late call of an interrupted delegation without starting it', async () => {
    let resolveWords: (value: LiveOwnerWordsResult) => void = () => undefined;
    const fx = harness();
    fx.resolveOwnerWords.mockImplementationOnce(() => new Promise<LiveOwnerWordsResult>(resolve => { resolveWords = resolve; }) as never);
    fx.adapter.receive(created('item_a', 'responses'));
    fx.adapter.receive(toolCall('item_a', 'call_1'));
    fx.adapter.receive(completed('item_a'));
    await settle();

    fx.adapter.supersede({ delegationId: 'item_a' });
    resolveWords({ kind: 'final', words: words('turn-1') });
    fx.adapter.receive(toolCall('item_a', 'call_2'));
    await fx.adapter.idle();

    expect(fx.outputs().map(outputOf)).toEqual([
      expect.objectContaining({ status: 'cancelled_before_dispatch', interrupted: true }),
      expect.objectContaining({ status: 'cancelled_before_dispatch', interrupted: true }),
    ]);
    expect(fx.runs).toHaveLength(0);
    expect(fx.continues()).toHaveLength(0);
    expect(fx.stopped).toHaveLength(0);
  });

  it('hands nothing on from a response that ended, and stops its work', async () => {
    const fx = harness({ hold: ['call_1'] });
    fx.adapter.receive(created('item_d', 'responses'));
    fx.adapter.receive(toolCall('item_d', 'call_1'));
    fx.adapter.receive(completed('item_d'));
    await vi.waitFor(() => expect(fx.runs).toHaveLength(1));

    fx.adapter.receive(nested('item_d', 'response.failed'));
    fx.release('call_1');
    await fx.adapter.idle();

    expect(fx.frames).toEqual([]);
    expect(fx.runs[0]!.signal.aborted).toBe(true);
    expect(fx.stopped).toHaveLength(1);
    expect(fx.adapter.receive(toolCall('item_d', 'call_late'))).toEqual({ kind: 'ignored', reason: 'delegation_ended' });
  });

  it('says so when the executor throws, answers the call once, and marks an effect that may have happened', async () => {
    const fx = harness({
      executor: { execute: async (run: VoiceToolRun) => { run.dispatched(); throw new Error('boom'); } },
    });
    fx.adapter.receive(created('item_d', 'responses'));
    fx.adapter.receive(toolCall('item_d', 'call_1'));
    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();

    expect(fx.errors).toHaveLength(1);
    expect(fx.outputs()).toHaveLength(1);
    expect(outputOf(fx.outputs()[0]!)).toMatchObject({ ok: false, status: 'failed', uncertainEffect: true });
  });

  it('hands nothing on after the session closes', async () => {
    const fx = harness({ hold: ['call_1'] });
    fx.adapter.receive(created('item_d', 'responses'));
    fx.adapter.receive(toolCall('item_d', 'call_1'));
    fx.adapter.receive(completed('item_d'));
    await vi.waitFor(() => expect(fx.runs).toHaveLength(1));

    fx.adapter.close();
    fx.release('call_1');
    await fx.adapter.idle();

    expect(fx.frames).toEqual([]);
    expect(fx.runs[0]!.signal.aborted).toBe(true);
    expect(fx.adapter.receive(toolCall('item_d', 'call_2'))).toEqual({ kind: 'ignored', reason: 'adapter_closed' });
  });
});

describe('Foundry Live adapter: mixed sets, independent requests and supersession', () => {
  beforeEach(() => vi.clearAllMocks());

  const open = (fx: ReturnType<typeof harness>, ...ids: string[]) => ids.forEach(id => fx.adapter.receive(created(id, 'responses', `resp_${id}`)));
  const callIds = (fx: ReturnType<typeof harness>) => fx.runs.map(run => run.request.callId);

  it.each([
    ['two ask_jarvis', [VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_ASK_JARVIS]],
    ['ask_jarvis with control_windows', [VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_CONTROL_WINDOWS]],
    ['ask_jarvis with navigate_jarvis_ui', [VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_NAVIGATE_JARVIS_UI]],
    ['two navigate_jarvis_ui', [VOICE_TOOL_NAVIGATE_JARVIS_UI, VOICE_TOOL_NAVIGATE_JARVIS_UI]],
    ['control_windows with navigate_jarvis_ui', [VOICE_TOOL_CONTROL_WINDOWS, VOICE_TOOL_NAVIGATE_JARVIS_UI]],
  ])('refuses %s in one set whole, with nothing run and one continue, as Realtime does', async (_label, names) => {
    const fx = harness();
    open(fx, 'item_d');
    names.forEach((name, index) => fx.adapter.receive(toolCall('item_d', `call_${index}`, name)));
    await settle();
    expect(fx.frames).toEqual([]);

    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();
    expect(fx.runs).toHaveLength(0);
    expect(fx.resolveOwnerWords).not.toHaveBeenCalled();
    expect(fx.outputs().map(outputOf)).toEqual(names.map(() => MIXED_OR_MULTIPLE_TOOL_REFUSAL));
    expect(fx.outputs().map(f => f.item.call_id)).toEqual(names.map((_name, index) => `call_${index}`));
    expect(fx.frames.at(-1)).toMatchObject({ type: 'response.create' });
    expect(fx.continues()).toHaveLength(1);
  });

  it('counts a malformed call, so a valid one cannot be run next to it', async () => {
    const fx = harness();
    open(fx, 'item_d');
    fx.adapter.receive(toolCall('item_d', 'call_1'));
    fx.adapter.receive(toolCall('item_d', 'call_2', VOICE_TOOL_ASK_JARVIS, { wrong: true }));
    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();

    expect(fx.runs).toHaveLength(0);
    expect(fx.outputs().map(outputOf)).toEqual([MIXED_OR_MULTIPLE_TOOL_REFUSAL, MIXED_OR_MULTIPLE_TOOL_REFUSAL]);
  });

  it('shows a held set that never closes, and never runs it on a guess', async () => {
    const fx = harness();
    open(fx, 'item_d');
    fx.adapter.receive(toolCall('item_d', 'call_1'));
    await settle();
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(fx.runs).toHaveLength(0);
    expect(fx.frames).toEqual([]);
    expect(fx.adapter.snapshot()[0]).toMatchObject({ heldCallIds: ['call_1'], pendingCallIds: ['call_1'], callSetClosed: false });
  });

  it('queues a second independent request behind the first instead of replacing or refusing it', async () => {
    const fx = harness({ hold: ['call_a'] });
    open(fx, 'item_a', 'item_b');
    fx.adapter.receive(toolCall('item_a', 'call_a'));
    fx.adapter.receive(toolCall('item_b', 'call_b'));
    fx.adapter.receive(completed('item_a'));
    fx.adapter.receive(completed('item_b'));
    await settle();

    // Seeing a new delegation or a new call stops nothing: only the first has started.
    expect(callIds(fx)).toEqual(['call_a']);
    expect(fx.runs[0]!.signal.aborted).toBe(false);
    expect(fx.stopped).toEqual([]);
    expect(fx.adapter.snapshot().find(d => d.delegationId === 'item_b')).toMatchObject({ pendingCallIds: ['call_b'], withheld: false });

    fx.release('call_a');
    await vi.waitFor(() => expect(callIds(fx)).toEqual(['call_a', 'call_b']));
    await fx.adapter.idle();
    expect(fx.outputs().map(f => f.item.call_id)).toEqual(['call_a', 'call_b']);
    expect(fx.outputs().map(outputOf)).toEqual([{ ok: true, answer: 'done call_a' }, { ok: true, answer: 'done call_b' }]);
    // One continue, once every result owed to the session is in.
    expect(fx.continues()).toHaveLength(1);
    expect(fx.stopped).toEqual([]);
  });

  it('does not queue other tools behind ask_jarvis', async () => {
    const fx = harness({ hold: ['call_a'] });
    open(fx, 'item_a', 'item_b');
    fx.adapter.receive(toolCall('item_a', 'call_a'));
    fx.adapter.receive(toolCall('item_b', 'call_b', VOICE_TOOL_NAVIGATE_JARVIS_UI));
    fx.adapter.receive(completed('item_a'));
    fx.adapter.receive(completed('item_b'));
    await settle();

    expect(callIds(fx).sort()).toEqual(['call_a', 'call_b']);
    expect(fx.outputs().map(f => f.item.call_id)).toEqual(['call_b']);
  });

  it('supersedes only the running request when asked to; the queued independent one then runs and is answered', async () => {
    const fx = harness({ hold: ['call_a'] });
    open(fx, 'item_a', 'item_b');
    fx.adapter.receive(toolCall('item_a', 'call_a'));
    fx.adapter.receive(toolCall('item_b', 'call_b'));
    fx.adapter.receive(completed('item_a'));
    fx.adapter.receive(completed('item_b'));
    await settle();

    expect(fx.adapter.supersede({ delegationId: 'item_a' })).toEqual(['call_a']);
    expect(fx.stoppedTools).toEqual([VOICE_TOOL_ASK_JARVIS]);
    // The executor's work for A winds down; B starts only after it has, so the two never overlap.
    expect(callIds(fx)).toEqual(['call_a']);
    fx.release('call_a');
    await vi.waitFor(() => expect(callIds(fx)).toEqual(['call_a', 'call_b']));
    await fx.adapter.idle();

    expect(fx.outputs().map(f => f.item.call_id)).toEqual(['call_a', 'call_b']);
    expect(outputOf(fx.outputs()[0]!)).toMatchObject({ status: 'interrupted_after_dispatch', uncertainEffect: true });
    expect(outputOf(fx.outputs()[1]!)).toEqual({ ok: true, answer: 'done call_b' });
    expect(fx.continues()).toHaveLength(1);
  });

  it('supersedes a queued request without touching the running one', async () => {
    const fx = harness({ hold: ['call_a'] });
    open(fx, 'item_a', 'item_b');
    fx.adapter.receive(toolCall('item_a', 'call_a'));
    fx.adapter.receive(toolCall('item_b', 'call_b'));
    fx.adapter.receive(completed('item_a'));
    fx.adapter.receive(completed('item_b'));
    await settle();

    expect(fx.adapter.supersede({ delegationId: 'item_b' })).toEqual(['call_b']);
    expect(outputOf(fx.outputs()[0]!)).toMatchObject({ status: 'cancelled_before_dispatch' });
    // B never started, so there is nothing to stop and nothing was dispatched for it.
    expect(fx.stopped).toEqual([]);
    expect(fx.runs[0]!.signal.aborted).toBe(false);

    fx.release('call_a');
    await fx.adapter.idle();
    expect(callIds(fx)).toEqual(['call_a']);
    expect(fx.outputs().map(f => f.item.call_id)).toEqual(['call_b', 'call_a']);
    expect(outputOf(fx.outputs()[1]!)).toEqual({ ok: true, answer: 'done call_a' });
    expect(fx.continues()).toHaveLength(1);
  });

  it('on Dan’s barge-in without a target stops the running request once and cancels the queued one', async () => {
    const fx = harness({ hold: ['call_a'] });
    open(fx, 'item_a', 'item_b');
    fx.adapter.receive(toolCall('item_a', 'call_a'));
    fx.adapter.receive(toolCall('item_b', 'call_b'));
    fx.adapter.receive(completed('item_a'));
    fx.adapter.receive(completed('item_b'));
    await settle();

    expect(fx.adapter.supersede()).toEqual(['call_a', 'call_b']);
    fx.release('call_a');
    await fx.adapter.idle();

    expect(fx.stoppedTools).toEqual([VOICE_TOOL_ASK_JARVIS]);
    expect(callIds(fx)).toEqual(['call_a']);
    expect(fx.outputs().map(f => outputOf(f).status)).toEqual(['interrupted_after_dispatch', 'cancelled_before_dispatch']);
    expect(fx.continues()).toHaveLength(0);
  });

  it('cancels a held call before its set closes, and runs nothing when the set then closes', async () => {
    const fx = harness();
    open(fx, 'item_a');
    fx.adapter.receive(toolCall('item_a', 'call_a'));
    expect(fx.adapter.supersede({ delegationId: 'item_a' })).toEqual(['call_a']);
    fx.adapter.receive(completed('item_a'));
    await fx.adapter.idle();

    expect(fx.runs).toHaveLength(0);
    expect(fx.stopped).toEqual([]);
    expect(fx.outputs().map(outputOf)).toEqual([expect.objectContaining({ status: 'cancelled_before_dispatch' })]);
    expect(fx.continues()).toHaveLength(0);
  });

  // UNVERIFIED(G4): what the backend does after a cancelled output is unknown, so both policies are tested and the default is Realtime's.
  it.each([
    ['withhold', 0, false],
    ['resume', 1, true],
  ] as const)('after a supersede, afterSupersede=%s continues the delegation %i time(s)', async (afterSupersede, continues, speaks) => {
    const fx = harness({ hold: ['call_a'], afterSupersede });
    open(fx, 'item_a');
    fx.adapter.receive(toolCall('item_a', 'call_a'));
    fx.adapter.receive(completed('item_a'));
    await vi.waitFor(() => expect(fx.runs).toHaveLength(1));

    fx.adapter.supersede({ delegationId: 'item_a' });
    expect(fx.continues()).toHaveLength(continues);
    expect(fx.adapter.commentary('item_a', 'Stopped.')).toBe(speaks);
    // A late result from the stopped call is never handed on under either policy.
    fx.release('call_a');
    await fx.adapter.idle();
    expect(fx.outputs()).toHaveLength(1);
    expect(fx.continues()).toHaveLength(continues);
  });

  it('in resume mode, a delegation superseded before its set closes continues once the set closes, with nothing run', async () => {
    const fx = harness({ afterSupersede: 'resume' });
    open(fx, 'item_a');
    fx.adapter.receive(toolCall('item_a', 'call_a'));
    fx.adapter.supersede({ delegationId: 'item_a' });
    expect(fx.continues()).toHaveLength(0);

    fx.adapter.receive(completed('item_a'));
    await fx.adapter.idle();
    expect(fx.runs).toHaveLength(0);
    expect(fx.continues()).toHaveLength(1);
  });
});

describe('Foundry Live adapter against the real Voice tool executor', () => {
  const windowsOrigin = { appId: 'windows-app' } as unknown as WindowsTurnOrigin;
  const phoneOrigin = { deviceId: 'phone-1' };
  const okTurn: PiVoiceTurnResult = { outcome: 'ok', reply: 'Two meetings today.', acknowledged: true };

  /**
   * By default the utterance is the same for every call: a resumed response brings a new call id for the same words. `turnFor`
   * gives separate utterances (independent requests); `piTurns` swaps in the real single-slot PI turns. `capture` is the work the
   * executor does before PI starts: the Windows screen on Windows, the iPhone vision capture on the iPhone.
   */
  function session(scope: 'windows' | 'iphone', options: {
    piTurns?: PiVoiceTurns;
    turnFor?: (callId: string) => string;
    serialize?: boolean;
    continuation?: 'session' | 'delegation';
    freeLaneOn?: 'settled' | 'aborted';
    capture?: (signal: AbortSignal) => Promise<undefined>;
  } = {}) {
    const piRuns: PiVoiceTurn[] = [];
    const owners = new Map<string, string>();
    const host = {
      app: {
        uiNavigation: {
          claimTurnExecution: (_owner: string, turnId: string, tool: string) => {
            const existing = owners.get(turnId);
            if (existing && existing !== tool) return { allowed: false, existingOwner: existing };
            owners.set(turnId, tool);
            return { allowed: true };
          },
          shouldGateDraftSave: () => false,
          buildPiUiContextNote: () => undefined,
          clearPinnedSnapshot: vi.fn(),
        },
        workspaceCommands: { phoneVoiceOrigin: () => phoneOrigin, windowsScreen: () => undefined },
        reflexClassifier: {},
        windowsAppTurnLedger: {},
        uiNavigationDecisionProvider: undefined,
      },
      request: {} as FastifyRequest,
      log: { info: vi.fn() },
      clock: { now: () => 0 },
      language: 'en',
      sessionSignal: new AbortController().signal,
      ownerId: 'owner-1',
      ownerSessionId: 'owner-session-1',
      uiNavSessionId: 'voice-session-1',
      voiceScope: scope,
      piTurns: options.piTurns ?? { run: (turn: PiVoiceTurn) => { piRuns.push(turn); return Promise.resolve(okTurn); }, start: vi.fn(), cancel: vi.fn(), warm: vi.fn() },
      windowsControlTiming: { beginAttempt: () => undefined },
      // No screen is being shared, so there is no screen turn to wait for after an empty capture.
      iphoneVision: (options.capture ? {
        capture: (_turnId: string, _text: string, signal: AbortSignal) => options.capture!(signal),
        prepareScreenTurn: () => undefined,
      } : undefined) satisfies VoiceToolHost['iphoneVision'],
      captureWindowsScreen: (signal: AbortSignal) => options.capture?.(signal),
      getActiveUiNavSession: () => undefined,
      emitToolState: vi.fn(),
      refreshProactiveContext: () => Promise.resolve(undefined),
      formatVoiceConversationContext: () => undefined,
    } as unknown as VoiceToolHost;
    const frames: Frame[] = [];
    const adapter = createLiveDelegationAdapter({
      executor: createVoiceToolExecutor(host),
      send: frame => frames.push(frame as Frame),
      resolveOwnerWords: ({ identity }) => {
        const turn = options.turnFor?.(identity.callId) ?? 'turn-1';
        return { kind: 'final', words: { ...words(turn, `Dan said ${turn}`), ...(scope === 'windows' ? { windowsOrigin } : {}) } };
      },
      stopRunningWork: (_identity, tool) => { if (tool === VOICE_TOOL_ASK_JARVIS) host.piTurns.cancel(); },
      ...(options.serialize === undefined ? {} : { serializeAskJarvis: options.serialize }),
      ...(options.continuation ? { continuation: options.continuation } : {}),
      ...(options.freeLaneOn ? { freeLaneOn: options.freeLaneOn } : {}),
    });
    adapter.receive(created('item_delegation_456', 'responses', 'resp_123'));
    return { adapter, frames, piRuns };
  }

  /**
   * The real PI turn holder, which keeps one turn and replaces it when another starts, over an agent that waits to be released.
   * A `stubborn` agent ignores the abort and only ends when released, as slow work behind a gateway can.
   */
  function realPi(options: { stubborn?: boolean } = {}) {
    const started: string[] = [];
    const release = new Map<string, () => void>();
    const agent: PiVoiceAgent = {
      async *stream(input, _authorization, signal) {
        started.push(input.text);
        await new Promise<void>((resolve, reject) => {
          release.set(input.text, resolve);
          if (!options.stubborn) signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        yield `Answer to ${input.text}`;
      },
    };
    const turns = createPiVoiceTurns({
      agent, signal: new AbortController().signal, speak: () => undefined, busy: () => undefined, log: () => undefined,
    });
    return { turns, started, finish: (text: string) => release.get(text)?.() };
  }
  const separateTurns = (callId: string) => `turn-${callId}`;

  it('answers one Live envelope identically on Windows and on the iPhone, routing only the origin differently', async () => {
    const windows = session('windows');
    const phone = session('iphone');
    for (const fx of [windows, phone]) {
      fx.adapter.receive(toolCall('item_delegation_456', 'call_123'));
      fx.adapter.receive(nested('item_delegation_456', 'response.completed'));
      await fx.adapter.idle();
    }

    const expected = [
      {
        type: 'response.item.create',
        item: { type: 'function_call_output', call_id: 'call_123', output: JSON.stringify({ ok: true, outcome: 'ok', answer: 'Two meetings today.' }) },
      },
      { type: 'response.create' },
    ];
    expect(windows.frames).toEqual(expected);
    expect(phone.frames).toEqual(expected);
    // Commentary follows the outer delegation on both; the surface decides only where the turn is routed.
    expect(windows.piRuns[0]).toMatchObject({ delegationId: 'item_delegation_456', windowsOrigin });
    expect(phone.piRuns[0]).toMatchObject({ delegationId: 'item_delegation_456', phoneOrigin });
    expect(phone.piRuns[0]).not.toHaveProperty('windowsOrigin');
  });

  it('controls Windows only from a Windows session, never from the iPhone', async () => {
    vi.mocked(startWindowsVoiceFastPath).mockResolvedValue({ terminalStatus: 'completed', reply: 'Scrolled.' } as never);
    const windows = session('windows');
    const phone = session('iphone');
    windows.adapter.receive(toolCall('item_delegation_456', 'call_w', VOICE_TOOL_CONTROL_WINDOWS, { request: 'scroll down' }));
    windows.adapter.receive(completed('item_delegation_456'));
    await windows.adapter.idle();
    expect(startWindowsVoiceFastPath).toHaveBeenCalledTimes(1);
    expect(outputOf(windows.frames[0]!)).toMatchObject({ ok: true, status: 'completed' });

    phone.adapter.receive(toolCall('item_delegation_456', 'call_p', VOICE_TOOL_CONTROL_WINDOWS, { request: 'scroll down' }));
    phone.adapter.receive(completed('item_delegation_456'));
    await phone.adapter.idle();
    expect(startWindowsVoiceFastPath).toHaveBeenCalledTimes(1);
    expect(outputOf(phone.frames[0]!)).toMatchObject({ ok: false, status: 'unavailable' });
  });

  it('runs PI once for one utterance even when a resumed response brings a new call id', async () => {
    const fx = session('iphone');
    fx.adapter.receive(toolCall('item_delegation_456', 'call_1'));
    fx.adapter.receive(completed('item_delegation_456'));
    await fx.adapter.idle();
    fx.adapter.receive(toolCall('item_delegation_456', 'call_2'));
    fx.adapter.receive(completed('item_delegation_456'));
    await fx.adapter.idle();

    expect(fx.piRuns).toHaveLength(1);
    const outputs = fx.frames.filter(f => f.type === 'response.item.create');
    expect(outputs.map(f => f.item.call_id)).toEqual(['call_1', 'call_2']);
    expect(outputOf(outputs[1]!)).toMatchObject({ ok: false, status: 'already_executed', doNotRetry: true });
  });

  it.each([
    ['two ask_jarvis', [VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_ASK_JARVIS]],
    ['ask_jarvis with control_windows', [VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_CONTROL_WINDOWS]],
    ['control_windows with navigate_jarvis_ui', [VOICE_TOOL_CONTROL_WINDOWS, VOICE_TOOL_NAVIGATE_JARVIS_UI]],
  ])('refuses %s in one set whole before any side effect, as Realtime does', async (_label, names) => {
    const fx = session('windows');
    names.forEach((name, index) => fx.adapter.receive(toolCall('item_delegation_456', `call_${index}`, name, { request: 'scroll down' })));
    await settle();
    // Nothing has run while the set is open, so no call can have an effect before the others are known.
    expect(fx.frames).toEqual([]);
    fx.adapter.receive(completed('item_delegation_456'));
    await fx.adapter.idle();

    expect(fx.frames.filter(f => f.type === 'response.item.create').map(outputOf)).toEqual(names.map(() => MIXED_OR_MULTIPLE_TOOL_REFUSAL));
    expect(fx.frames.filter(f => f.type === 'response.create')).toHaveLength(1);
    expect(fx.piRuns).toHaveLength(0);
    expect(startWindowsVoiceFastPath).not.toHaveBeenCalled();
  });

  describe('independent requests against the real single-slot PI turns', () => {
    const askBoth = (fx: ReturnType<typeof session>) => {
      fx.adapter.receive(created('item_b', 'responses', 'resp_b'));
      fx.adapter.receive(toolCall('item_delegation_456', 'call_a'));
      fx.adapter.receive(toolCall('item_b', 'call_b'));
      fx.adapter.receive(completed('item_delegation_456'));
      fx.adapter.receive(completed('item_b'));
    };
    const outputsByCall = (frames: Frame[]) => Object.fromEntries(
      frames.filter(f => f.type === 'response.item.create').map(f => [f.item.call_id as string, outputOf(f)]),
    );

    it('shows the lane only orders independent requests now: without it, both run at once and neither replaces the other', async () => {
      const pi = realPi();
      const fx = session('iphone', { piTurns: pi.turns, turnFor: separateTurns, serialize: false });
      askBoth(fx);
      await vi.waitFor(() => expect(pi.started).toHaveLength(2));
      pi.finish('Dan said turn-call_a');
      pi.finish('Dan said turn-call_b');
      await fx.adapter.idle();

      expect(outputsByCall(fx.frames)).toMatchObject({
        call_a: { ok: true, outcome: 'ok' },
        call_b: { ok: true, outcome: 'ok' },
      });
    });

    it.each(['windows', 'iphone'] as const)('answers both, in order and without duplicate PI starts, on %s', async (scope) => {
      const pi = realPi();
      const fx = session(scope, { piTurns: pi.turns, turnFor: separateTurns });
      askBoth(fx);
      await vi.waitFor(() => expect(pi.started).toEqual(['Dan said turn-call_a']));
      await settle();
      // The second request waits; it is neither refused nor allowed to replace the first.
      expect(pi.started).toEqual(['Dan said turn-call_a']);
      expect(fx.frames).toEqual([]);

      pi.finish('Dan said turn-call_a');
      await vi.waitFor(() => expect(pi.started).toEqual(['Dan said turn-call_a', 'Dan said turn-call_b']));
      pi.finish('Dan said turn-call_b');
      await fx.adapter.idle();

      expect(fx.frames.map(f => f.item?.call_id ?? f.type)).toEqual(['call_a', 'call_b', 'response.create']);
      expect(outputsByCall(fx.frames)).toMatchObject({
        call_a: { ok: true, outcome: 'ok', answer: expect.stringContaining('turn-call_a') },
        call_b: { ok: true, outcome: 'ok', answer: expect.stringContaining('turn-call_b') },
      });
    });

    it('stops only the running request when Dan interrupts it; the queued independent one still runs', async () => {
      const pi = realPi();
      const fx = session('iphone', { piTurns: pi.turns, turnFor: separateTurns });
      askBoth(fx);
      await vi.waitFor(() => expect(pi.started).toHaveLength(1));

      expect(fx.adapter.supersede({ delegationId: 'item_delegation_456' })).toEqual(['call_a']);
      await vi.waitFor(() => expect(pi.started).toEqual(['Dan said turn-call_a', 'Dan said turn-call_b']));
      pi.finish('Dan said turn-call_b');
      await fx.adapter.idle();

      expect(outputsByCall(fx.frames)).toMatchObject({
        call_a: { ok: false, status: 'interrupted_after_dispatch', uncertainEffect: true },
        call_b: { ok: true, outcome: 'ok' },
      });
      expect(fx.frames.filter(f => f.type === 'response.create')).toHaveLength(1);
    });

    it('runs PI once when two delegations carry the same utterance', async () => {
      const pi = realPi();
      const fx = session('iphone', { piTurns: pi.turns });
      askBoth(fx);
      await vi.waitFor(() => expect(pi.started).toHaveLength(1));
      pi.finish('Dan said turn-1');
      await fx.adapter.idle();

      expect(pi.started).toHaveLength(1);
      expect(outputsByCall(fx.frames)).toMatchObject({
        call_a: { ok: true, outcome: 'ok' },
        call_b: { ok: false, status: 'already_executed', doNotRetry: true },
      });
    });
  });

  describe('a call whose words went with an earlier request', () => {
    const first = 'item_delegation_456';
    const later = async (fx: ReturnType<typeof harness>) => {
      fx.resolveOwnerWords.mockReturnValueOnce({ kind: 'taken', by: [first] });
      fx.adapter.receive(created('item_b', 'responses', 'resp_b'));
      fx.adapter.receive(toolCall('item_b', 'call_b'));
      fx.adapter.receive(completed('item_b'));
      await settle();
      return outputOf(fx.outputs().find(frame => frame.item.call_id === 'call_b')!);
    };
    const ask = (fx: ReturnType<typeof harness>, callId: string) => {
      fx.adapter.receive(toolCall(first, callId));
      fx.adapter.receive(completed(first));
    };

    it('says nothing was done only when the run that took them was stopped before it started', async () => {
      const fx = harness();
      fx.resolveOwnerWords.mockImplementationOnce(() => new Promise<LiveOwnerWordsResult>(() => undefined) as never);
      ask(fx, 'call_a');
      fx.adapter.supersede({ delegationId: first });

      const answer = await later(fx);
      expect(answer).toMatchObject({ status: 'already_executed', doNotRetry: true, earlierStatus: 'stopped' });
      expect(answer).not.toHaveProperty('outcomeUnknown');
      expect(answer.message).toContain('before anything was started');
      expect(fx.runs).toHaveLength(0);
    });

    it('keeps the effect unknown when the response of the run that took them ended first', async () => {
      const fx = harness({ hold: ['call_a'] });
      ask(fx, 'call_a');
      await settle();
      fx.adapter.receive(nested(first, 'response.failed'));

      expect(await later(fx)).toMatchObject({ earlierStatus: 'stopped', outcomeUnknown: true });
    });

    it.each([
      ['every change was confirmed', { changeConfirmed: true, doNotRetry: true }, { earlierStatus: 'completed' }],
      ['a change is unconfirmed', { uncertainEffect: true, doNotRetry: true }, { earlierStatus: 'failed', outcomeUnknown: true }],
    ] as const)('says what became of a repeated request when the turn failed but %s', async (_case, output, became) => {
      const fx = harness({
        executor: {
          execute: run => {
            run.dispatched();
            return Promise.resolve({ kind: 'output', identity: voiceToolIdentity(run.request),
              output: { ok: false, outcome: 'failed', ...output }, visualAnswer: false });
          },
        },
      });
      ask(fx, 'call_a');
      await fx.adapter.idle();

      const answer = await later(fx);
      expect(answer).toMatchObject({ status: 'already_executed', doNotRetry: true, ...became });
      expect('outcomeUnknown' in answer).toBe('outcomeUnknown' in became);
    });

    it('does not call a successful run failed because a resumed response was refused after it', async () => {
      const fx = harness({
        executor: {
          execute: run => {
            const ran = run.request.callId === 'call_a';
            if (ran) run.dispatched();
            return Promise.resolve({ kind: 'output', identity: voiceToolIdentity(run.request), output: { ok: ran }, visualAnswer: false });
          },
        },
      });
      ask(fx, 'call_a');
      await fx.adapter.idle();
      ask(fx, 'call_again');
      await fx.adapter.idle();
      expect(fx.outputs()).toHaveLength(2);

      expect(await later(fx)).toMatchObject({ earlierStatus: 'completed' });
    });
  });

  describe('urgent input and independent work while a slow read runs', () => {
    beforeEach(() => vi.clearAllMocks());

    const origins = ['windows', 'iphone'] as const;
    const A = 'Dan said turn-call_a';
    const B = 'Dan said turn-call_b';
    const open = (fx: ReturnType<typeof session>, ...ids: string[]) => ids.forEach(id => fx.adapter.receive(created(id, 'responses', `resp_${id}`)));
    const ask = (fx: ReturnType<typeof session>, delegationId: string, callId: string, name = VOICE_TOOL_ASK_JARVIS, args: unknown = { request: 'words' }) => {
      fx.adapter.receive(toolCall(delegationId, callId, name, args));
      fx.adapter.receive(completed(delegationId));
    };
    const outputsByCall = (frames: Frame[]) => Object.fromEntries(
      frames.filter(f => f.type === 'response.item.create').map(f => [f.item.call_id as string, outputOf(f)]),
    );
    const continues = (fx: ReturnType<typeof session>) => fx.frames.filter(f => f.type === 'response.create').length;

    it.each(origins)('answers an interruption at once while PI still works, and withholds the late answer, on %s', async (scope) => {
      const pi = realPi({ stubborn: true });
      const fx = session(scope, { piTurns: pi.turns, turnFor: separateTurns });
      ask(fx, 'item_delegation_456', 'call_a');
      await vi.waitFor(() => expect(pi.started).toEqual([A]));

      // No await: the stop and its answer happen in the same tick, while PI has not finished.
      expect(fx.adapter.supersede({ delegationId: 'item_delegation_456' })).toEqual(['call_a']);
      expect(outputsByCall(fx.frames)).toMatchObject({ call_a: { status: 'interrupted_after_dispatch', uncertainEffect: true } });

      pi.finish(A);
      await fx.adapter.idle();
      // The obsolete answer is never sent, never spoken as commentary and never continued.
      expect(fx.frames).toHaveLength(1);
      expect(fx.adapter.commentary('item_delegation_456', 'The answer is ready.')).toBe(false);
      expect(continues(fx)).toBe(0);
    });

    it.each(origins)('keeps an unrelated second request waiting, visible and cancellable at once, on %s', async (scope) => {
      const pi = realPi();
      const fx = session(scope, { piTurns: pi.turns, turnFor: separateTurns });
      open(fx, 'item_b');
      ask(fx, 'item_delegation_456', 'call_a');
      ask(fx, 'item_b', 'call_b');
      await vi.waitFor(() => expect(pi.started).toEqual([A]));
      await settle();

      // Dan's steering words arrive as a new delegation. Nothing here can tell it from an unrelated request, so it waits its turn.
      expect(pi.started).toEqual([A]);
      expect(fx.adapter.snapshot().find(d => d.delegationId === 'item_b')).toMatchObject({ pendingCallIds: ['call_b'], withheld: false });

      expect(fx.adapter.supersede({ delegationId: 'item_b' })).toEqual(['call_b']);
      expect(outputsByCall(fx.frames)).toMatchObject({ call_b: { status: 'cancelled_before_dispatch' } });
      expect(fx.adapter.snapshot().find(d => d.delegationId === 'item_delegation_456')).toMatchObject({ withheld: false });

      pi.finish(A);
      await fx.adapter.idle();
      expect(pi.started).toEqual([A]);
      expect(outputsByCall(fx.frames)).toMatchObject({ call_a: { ok: true, outcome: 'ok' }, call_b: { status: 'cancelled_before_dispatch' } });
      expect(continues(fx)).toBe(1);
    });

    it.each([
      ['windows', 'session'],
      ['windows', 'delegation'],
      ['iphone', 'session'],
      ['iphone', 'delegation'],
    ] as const)('runs other tools during the slow read, and voices their answer only by continuation, on %s with continuation %s', async (scope, continuation) => {
      vi.mocked(startWindowsVoiceFastPath).mockResolvedValue({ terminalStatus: 'completed', reply: 'Scrolled.' } as never);
      const pi = realPi();
      const fx = session(scope, { piTurns: pi.turns, turnFor: separateTurns, continuation });
      open(fx, 'item_c', 'item_n');
      ask(fx, 'item_delegation_456', 'call_a');
      await vi.waitFor(() => expect(pi.started).toEqual([A]));
      ask(fx, 'item_c', 'call_c', VOICE_TOOL_CONTROL_WINDOWS, { request: 'scroll down' });
      ask(fx, 'item_n', 'call_n', VOICE_TOOL_NAVIGATE_JARVIS_UI, { request: 'open the calendar' });
      await vi.waitFor(() => expect(Object.keys(outputsByCall(fx.frames)).sort()).toEqual(['call_c', 'call_n']));

      // Neither tool waited for the read, which is still running.
      expect(outputsByCall(fx.frames)).toMatchObject({
        call_c: scope === 'windows' ? { ok: true, status: 'completed' } : { ok: false, status: 'unavailable' },
        call_n: { ok: false, outcome: 'unsupported' },
      });
      expect(pi.started).toEqual([A]);
      // The model speaks a result only at a response.create. By default that waits for every result owed, the read included.
      expect(continues(fx)).toBe(continuation === 'delegation' ? 2 : 0);

      pi.finish(A);
      await fx.adapter.idle();
      expect(outputsByCall(fx.frames)).toMatchObject({ call_a: { ok: true, outcome: 'ok' } });
      expect(continues(fx)).toBe(continuation === 'delegation' ? 3 : 1);
    });

    it.each([
      ['windows', 'settled'],
      ['windows', 'aborted'],
      ['iphone', 'settled'],
      ['iphone', 'aborted'],
    ] as const)('after an interruption, the next request waits for stopped PI work only when the lane frees on settle, on %s freeing on %s', async (scope, freeLaneOn) => {
      const pi = realPi({ stubborn: true });
      const fx = session(scope, { piTurns: pi.turns, turnFor: separateTurns, freeLaneOn });
      open(fx, 'item_b');
      ask(fx, 'item_delegation_456', 'call_a');
      ask(fx, 'item_b', 'call_b');
      await vi.waitFor(() => expect(pi.started).toEqual([A]));

      expect(fx.adapter.supersede({ delegationId: 'item_delegation_456' })).toEqual(['call_a']);
      if (freeLaneOn === 'aborted') {
        // Dan's next request starts while the stopped one still unwinds; PI replaces it, as it does for Realtime.
        await vi.waitFor(() => expect(pi.started).toEqual([A, B]));
      } else {
        await settle();
        expect(pi.started).toEqual([A]);
        pi.finish(A);
        await vi.waitFor(() => expect(pi.started).toEqual([A, B]));
      }
      pi.finish(B);
      pi.finish(A);
      await fx.adapter.idle();

      // The stopped read's late end changes nothing for the request that ran beside it, and never reaches the model.
      expect(fx.frames.map(f => f.item?.call_id ?? f.type)).toEqual(['call_a', 'call_b', 'response.create']);
      expect(outputsByCall(fx.frames)).toMatchObject({
        call_a: { status: 'interrupted_after_dispatch', uncertainEffect: true },
        call_b: { ok: true, outcome: 'ok', answer: expect.stringContaining('turn-call_b') },
      });
    });

    it.each([
      ['windows', 'settled'],
      ['windows', 'aborted'],
      ['iphone', 'settled'],
      ['iphone', 'aborted'],
    ] as const)('a stop during the pre-dispatch capture starts nothing for the stopped request, on %s freeing on %s', async (scope, freeLaneOn) => {
      const pi = realPi();
      let calls = 0;
      let releaseCapture!: () => void;
      const gate = new Promise<void>(resolve => { releaseCapture = resolve; });
      // Only the first capture is slow, and it ignores the abort.
      const capture = async () => { calls += 1; if (calls === 1) await gate; return undefined; };
      const fx = session(scope, { piTurns: pi.turns, turnFor: separateTurns, freeLaneOn, capture });
      open(fx, 'item_b');
      ask(fx, 'item_delegation_456', 'call_a');
      ask(fx, 'item_b', 'call_b');
      await vi.waitFor(() => expect(calls).toBe(1));
      expect(pi.started).toEqual([]);

      expect(fx.adapter.supersede({ delegationId: 'item_delegation_456' })).toEqual(['call_a']);
      // Nothing was dispatched, so there is no uncertain effect and nothing for PI to stop.
      expect(outputsByCall(fx.frames).call_a).toMatchObject({ status: 'cancelled_before_dispatch' });
      expect(outputsByCall(fx.frames).call_a).not.toHaveProperty('uncertainEffect');

      if (freeLaneOn === 'aborted') {
        await vi.waitFor(() => expect(pi.started).toEqual([B]));
      } else {
        await settle();
        expect(pi.started).toEqual([]);
        releaseCapture();
        await vi.waitFor(() => expect(pi.started).toEqual([B]));
      }
      releaseCapture();
      pi.finish(B);
      await fx.adapter.idle();

      // The stopped request never reached PI, whichever way the lane was freed.
      expect(pi.started).toEqual([B]);
      expect(outputsByCall(fx.frames)).toMatchObject({ call_b: { ok: true, outcome: 'ok' } });
      expect(continues(fx)).toBe(1);
    });
  });
});

describe('Foundry Live adapter: urgent input on a slow read, with a clock', () => {
  afterEach(() => vi.useRealTimers());

  it('detaches a running call whose work may outlive the session, and hands its one late output to the host, never to the session', async () => {
    const detached: Array<{ callId: string; tool: string; output: Frame }> = [];
    const fx = harness({ hold: ['call_run'], onDetached: (identity, tool, output) => detached.push({ callId: identity.callId, tool, output: output as Frame }) });
    fx.adapter.receive(created('item_run', 'responses', 'resp_run'));
    fx.adapter.receive(toolCall('item_run', 'call_run'));
    fx.adapter.receive(completed('item_run'));
    // A call still waiting for its call set, and one still waiting for Dan's words, never started: there is nothing to keep.
    fx.adapter.receive(created('item_wait', 'responses', 'resp_wait'));
    fx.adapter.receive(toolCall('item_wait', 'call_wait'));
    await vi.waitFor(() => expect(fx.runs).toHaveLength(1));
    const keep = vi.fn((identity: VoiceToolIdentity) => identity.callId === 'call_run');

    const kept = fx.adapter.detach(keep);
    expect(kept.map(call => [call.identity.callId, call.identity.delegationId, call.tool])).toEqual([['call_run', 'item_run', 'ask_jarvis']]);
    expect(keep).toHaveBeenCalledTimes(1);
    expect(fx.stopped).toEqual([]);
    expect(fx.runs[0]!.signal.aborted).toBe(false);
    expect(fx.adapter.receive(toolCall('item_run', 'call_late'))).toEqual({ kind: 'ignored', reason: 'adapter_closed' });

    fx.release('call_run');
    await fx.adapter.idle();
    expect(fx.frames).toEqual([]);
    expect(detached).toEqual([{ callId: 'call_run', tool: 'ask_jarvis', output: expect.objectContaining({ ok: true, answer: 'done call_run' }) }]);
  });

  it('stops detached work on request once, withholds its late result, and treats a kept call that never answers as its owner\'s', async () => {
    const detached: string[] = [];
    const fx = harness({ hold: ['call_run'], onDetached: identity => detached.push(identity.callId) });
    fx.adapter.receive(created('item_run', 'responses', 'resp_run'));
    fx.adapter.receive(toolCall('item_run', 'call_run'));
    fx.adapter.receive(completed('item_run'));
    await vi.waitFor(() => expect(fx.runs).toHaveLength(1));
    const [kept] = fx.adapter.detach(() => true);

    expect(kept!.stop()).toBe(true);
    expect(fx.stopped.map(identity => identity.callId)).toEqual(['call_run']);
    expect(fx.runs[0]!.signal.aborted).toBe(true);
    expect(kept!.stop()).toBe(false);
    fx.release('call_run');
    await fx.adapter.idle();
    expect(detached).toEqual([]);
    expect(fx.frames).toEqual([]);
    expect(fx.adapter.supersede()).toEqual([]);
  });

  it('reports a failure after detaching to the host as an uncertain effect that must not be retried', async () => {
    const detached: Frame[] = [];
    const fail: { now: () => void } = { now: () => undefined };
    const fx = harness({
      executor: {
        execute: (run: VoiceToolRun) => new Promise((_resolve, reject) => { run.dispatched(); fail.now = () => reject(new Error('boom')); }),
      },
      onDetached: (_identity, _tool, output) => detached.push(output as Frame),
    });
    fx.adapter.receive(created('item_run', 'responses', 'resp_run'));
    fx.adapter.receive(toolCall('item_run', 'call_run'));
    fx.adapter.receive(completed('item_run'));
    await settle();
    fx.adapter.detach(() => true);
    fail.now();
    await fx.adapter.idle();
    expect(detached).toEqual([expect.objectContaining({ ok: false, status: 'failed', uncertainEffect: true, doNotRetry: true })]);
    expect(fx.frames).toEqual([]);
  });

  it('stops a call whose owner words are still pending on detach, and never starts it', async () => {
    const fx = harness({
      resolveOwnerWords: (_call, signal) => new Promise(resolve => signal.addEventListener('abort', () => resolve({ kind: 'unavailable', recognitionDown: false }))),
    });
    fx.adapter.receive(created('item_w', 'responses', 'resp_w'));
    fx.adapter.receive(toolCall('item_w', 'call_w'));
    fx.adapter.receive(completed('item_w'));
    await settle();
    expect(fx.adapter.detach(() => true)).toEqual([]);
    expect(fx.runs).toEqual([]);
    expect(fx.stopped).toEqual([]);
    await fx.adapter.idle();
    expect(fx.frames).toEqual([]);
  });

  it('stops, ends and closes in the same tick with no time passing, and withholds every late read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const SLOW_MS = 60_000;
    const stopped: string[] = [];
    // A read that ignores the abort and only returns when its time is up, with an answer nobody should hear any more.
    const executor: VoiceToolExecutor = {
      execute(run) {
        run.dispatched();
        return new Promise(resolve => setTimeout(() => resolve({
          kind: 'output',
          identity: voiceToolIdentity(run.request),
          output: { ok: true, answer: `late ${run.request.callId}` },
          visualAnswer: false,
        }), SLOW_MS));
      },
    };
    const frames: Frame[] = [];
    const adapter = createLiveDelegationAdapter({
      executor,
      serializeAskJarvis: false,
      send: frame => frames.push(frame as Frame),
      resolveOwnerWords: ({ identity }) => ({ kind: 'final', words: words(`turn-${identity.callId}`) }),
      stopRunningWork: identity => stopped.push(identity.callId),
    });
    for (const id of ['a', 'b', 'c']) {
      adapter.receive(created(`item_${id}`, 'responses', `resp_${id}`));
      adapter.receive(toolCall(`item_${id}`, `call_${id}`));
      adapter.receive(completed(`item_${id}`));
    }
    await settle();
    expect(vi.getTimerCount()).toBe(3);

    adapter.supersede({ delegationId: 'item_a' });
    expect(frames.map(f => f.item?.call_id)).toEqual(['call_a']);
    adapter.receive(nested('item_b', 'response.failed'));
    adapter.close();
    expect(stopped.sort()).toEqual(['call_a', 'call_b', 'call_c']);
    expect(['item_a', 'item_b', 'item_c'].map(id => adapter.commentary(id, 'Still on it.'))).toEqual([false, false, false]);

    await vi.advanceTimersByTimeAsync(SLOW_MS);
    await adapter.idle();
    expect(frames.map(f => f.item?.call_id)).toEqual(['call_a']);
    expect(outputOf(frames[0]!)).toMatchObject({ status: 'interrupted_after_dispatch' });
  });
});

describe('Foundry Live adapter: Live-only side tools (G11)', () => {
  const OBSERVE = 'report_observation';
  const WATCH = 'watch_for_change';
  const observation = (text: string) => ({ source: 'screen', observation: text });

  function sideHarness(tools: readonly LiveSideTool[], overrides: Parameters<typeof harness>[0] = {}) {
    return harness({ sideTools: tools, ...overrides });
  }

  it('answers a tool that needs no owner words with no words, no executor and no new speech, then continues once', async () => {
    const seen: LiveSideToolRun[] = [];
    const fx = sideHarness([{ name: OBSERVE, needsOwnerWords: false, run: input => { seen.push(input); return { ok: true, status: 'noted' }; } }]);
    fx.adapter.receive(created('item_d', 'responses', 'resp_1'));
    fx.adapter.receive(toolCall('item_d', 'call_1', OBSERVE, observation('The page shows Pricing.')));
    await settle();
    // Held with the rest of its call set until the response closes it.
    expect(seen).toEqual([]);
    expect(fx.frames).toEqual([]);
    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ arguments: observation('The page shows Pricing.'), identity: { callId: 'call_1', delegationId: 'item_d', responseId: 'resp_1' } });
    expect(seen[0]!.owner).toBeUndefined();
    expect(fx.resolveOwnerWords).not.toHaveBeenCalled();
    expect(fx.runs).toEqual([]);
    expect(fx.frames).toEqual([
      { type: 'response.item.create', item: { type: 'function_call_output', call_id: 'call_1', output: JSON.stringify({ ok: true, status: 'noted' }) } },
      { type: 'response.create' },
    ]);
  });

  it('gives a tool that needs Dan\'s words only his verified words, and refuses when the host has none', async () => {
    const seen: Array<string | undefined> = [];
    const fx = sideHarness([{ name: WATCH, needsOwnerWords: true, run: input => { seen.push(input.owner?.text); return { ok: true, status: 'armed' }; } }]);
    fx.adapter.receive(created('item_d', 'responses'));
    fx.adapter.receive(toolCall('item_d', 'call_1', WATCH, { source: 'screen', then: 'stop_scroll', words: 'the model\'s own wording' }));
    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();
    expect(seen).toEqual(['Dan’s own final words']);
    expect(JSON.stringify(fx.resolveOwnerWords.mock.calls[0])).not.toContain('own wording');

    const none = sideHarness([{ name: WATCH, needsOwnerWords: true, run: () => { throw new Error('must not run'); } }]);
    none.resolveOwnerWords.mockReturnValueOnce({ kind: 'uncorrelated' });
    none.adapter.receive(created('item_n', 'responses'));
    none.adapter.receive(toolCall('item_n', 'call_n', WATCH, { source: 'screen', then: 'stop_scroll' }));
    none.adapter.receive(completed('item_n'));
    await none.adapter.idle();
    expect(none.outputs().map(outputOf)).toEqual([expect.objectContaining({ ok: false, status: 'uncorrelated_turn' })]);
  });

  it('refuses arguments that are not a JSON object without running the tool', async () => {
    const run = vi.fn(() => ({ ok: true }));
    const fx = sideHarness([{ name: OBSERVE, needsOwnerWords: false, run }]);
    fx.adapter.receive(created('item_d', 'responses'));
    fx.adapter.receive({
      type: 'response.event',
      delegation_id: 'item_d',
      event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_bad', name: OBSERVE, arguments: '[1, 2' } },
    });
    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();
    expect(run).not.toHaveBeenCalled();
    expect(fx.outputs().map(outputOf)).toEqual([
      refuseVoiceToolCall({ callId: 'call_bad', delegationId: 'item_d', name: OBSERVE }, 'invalid_arguments').output,
    ]);
  });

  it('reads what the host saw when the call arrived, before the set closes, and hands it to the run', async () => {
    let scene = 'one';
    const arrivedAt: unknown[] = [];
    const fx = sideHarness([{
      name: OBSERVE,
      needsOwnerWords: false,
      arrive: () => scene,
      run: input => { arrivedAt.push(input.arrived); return { ok: true }; },
    }]);
    fx.adapter.receive(created('item_d', 'responses'));
    fx.adapter.receive(toolCall('item_d', 'call_1', OBSERVE, observation('x')));
    scene = 'two';
    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();
    expect(arrivedAt).toEqual(['one']);
  });

  it('runs next to ask_jarvis in one call set, each answered under its own id, with one continue', async () => {
    const fx = sideHarness([{ name: OBSERVE, needsOwnerWords: false, run: () => ({ ok: true, status: 'noted' }) }]);
    fx.adapter.receive(created('item_d', 'responses'));
    fx.adapter.receive(toolCall('item_d', 'call_ask'));
    fx.adapter.receive(toolCall('item_d', 'call_obs', OBSERVE, observation('x')));
    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();
    expect(fx.outputs().map(f => f.item.call_id).sort()).toEqual(['call_ask', 'call_obs']);
    expect(fx.runs.map(run => run.request.callId)).toEqual(['call_ask']);
    expect(fx.continues()).toHaveLength(1);
  });

  it('refuses a name that is a Voice tool or is given twice, at construction', () => {
    const tool = (name: string): LiveSideTool => ({ name, needsOwnerWords: false, run: () => ({ ok: true }) });
    const executor: VoiceToolExecutor = { execute: () => Promise.resolve({ kind: 'abandoned' }) };
    const make = (tools: readonly LiveSideTool[]) => () => createLiveDelegationAdapter({
      executor, send: () => undefined, resolveOwnerWords: () => ({ kind: 'uncorrelated' }), sideTools: tools,
    });
    expect(make([tool(VOICE_TOOL_ASK_JARVIS)])).toThrow('live_side_tool_name_invalid');
    expect(make([tool(OBSERVE), tool(OBSERVE)])).toThrow('live_side_tool_name_invalid');
    expect(make([tool(OBSERVE), tool(WATCH)])).not.toThrow();
  });

  it('answers a call stopped before it acted as cancelled, and after it acted as an uncertain effect, once, with no late answer', async () => {
    const release: Array<() => void> = [];
    const fx = sideHarness([
      { name: OBSERVE, needsOwnerWords: false, run: () => new Promise<VoiceToolOutput>(resolve => { release.push(() => resolve({ ok: true, status: 'late' })); }) },
      {
        name: WATCH,
        needsOwnerWords: false,
        run: input => { input.dispatched(); return new Promise<VoiceToolOutput>(resolve => { release.push(() => resolve({ ok: true, status: 'late' })); }); },
      },
    ]);
    fx.adapter.receive(created('item_d', 'responses'));
    fx.adapter.receive(toolCall('item_d', 'call_before', OBSERVE, observation('x')));
    fx.adapter.receive(toolCall('item_d', 'call_after', WATCH, { source: 'screen', then: 'respond' }));
    fx.adapter.receive(completed('item_d'));
    await settle();
    expect(release).toHaveLength(2);

    expect(fx.adapter.supersede().sort()).toEqual(['call_after', 'call_before']);
    expect(fx.outputs().map(outputOf)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'cancelled_before_dispatch' }),
      expect.objectContaining({ status: 'interrupted_after_dispatch' }),
    ]));
    // The host's stop hook hears only about the call that acted.
    expect(fx.stopped.map(identity => identity.callId)).toEqual(['call_after']);
    for (const done of release) done();
    await fx.adapter.idle();
    expect(fx.outputs()).toHaveLength(2);
  });

  it('answers a failed tool once, and marks an uncertain effect only when it had acted', async () => {
    const fx = sideHarness([
      { name: OBSERVE, needsOwnerWords: false, run: () => { throw new Error('boom'); } },
      { name: WATCH, needsOwnerWords: false, run: input => { input.dispatched(); throw new Error('boom'); } },
    ]);
    fx.adapter.receive(created('item_d', 'responses'));
    fx.adapter.receive(toolCall('item_d', 'call_a', OBSERVE, observation('x')));
    fx.adapter.receive(toolCall('item_d', 'call_b', WATCH, { source: 'screen', then: 'respond' }));
    fx.adapter.receive(completed('item_d'));
    await fx.adapter.idle();
    const byCall = new Map(fx.outputs().map(frame => [frame.item.call_id as string, outputOf(frame)]));
    expect(byCall.get('call_a')).toMatchObject({ ok: false, status: 'failed' });
    expect(byCall.get('call_a')).not.toHaveProperty('uncertainEffect');
    expect(byCall.get('call_b')).toMatchObject({ ok: false, status: 'failed', uncertainEffect: true, doNotRetry: true });
    expect(fx.errors).toHaveLength(2);
  });

  it('keeps nothing of a side tool after the session ends: detach stops it and no late answer is sent', async () => {
    let finish: () => void = () => undefined;
    const fx = sideHarness([{ name: OBSERVE, needsOwnerWords: false, run: () => new Promise<VoiceToolOutput>(resolve => { finish = () => resolve({ ok: true }); }) }]);
    fx.adapter.receive(created('item_d', 'responses'));
    fx.adapter.receive(toolCall('item_d', 'call_1', OBSERVE, observation('x')));
    fx.adapter.receive(completed('item_d'));
    await settle();
    expect(fx.adapter.detach(() => true)).toEqual([]);
    finish();
    await fx.adapter.idle();
    expect(fx.frames).toEqual([]);
  });
});
