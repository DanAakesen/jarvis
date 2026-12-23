import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import { rememberFastPathAnswer, startWindowsVoiceFastPath, takeFastPathAnswer } from '../core/reflex.js';
import { pcUsedWindow } from '../pc/pc-tools.js';
import { executeUiNavigationToolRequest } from '../ui-navigation/tool.js';
import type { PiVoiceAgent, PiVoiceTurn, PiVoiceTurnResult } from './pi-voice.js';
import { createPiVoiceTurns } from './pi-voice.js';
import {
  VOICE_TOOL_ASK_JARVIS,
  VOICE_TOOL_CONTROL_WINDOWS,
  VOICE_TOOL_NAVIGATE_JARVIS_UI,
  type VoiceToolRequest,
  type VoiceToolRun,
} from './tool-contract.js';
import { createVoiceToolExecutor, followUpWindowMs, type VoiceToolHost } from './tool-execution.js';
import { handOffToPi } from './tool-policy.js';

vi.mock('../core/reflex.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/reflex.js')>()),
  startWindowsVoiceFastPath: vi.fn(),
  rememberFastPathAnswer: vi.fn(),
  takeFastPathAnswer: vi.fn(() => undefined),
}));
vi.mock('../ui-navigation/tool.js', () => ({ executeUiNavigationToolRequest: vi.fn() }));

const windowsOrigin = { appId: 'windows-app' } as unknown as WindowsTurnOrigin;
const phoneOrigin = { deviceId: 'phone-1' };

const okTurn: PiVoiceTurnResult = { outcome: 'ok', reply: 'Done.', acknowledged: true };

interface Fixture {
  host: VoiceToolHost;
  piRuns: PiVoiceTurn[];
  events: string[];
  phoneVoiceOrigin: ReturnType<typeof vi.fn>;
  releasePi(result?: PiVoiceTurnResult): void;
}

function fixture(options: {
  voiceScope?: VoiceToolHost['voiceScope'];
  reflex?: boolean;
  uiSession?: boolean;
  /** Holds PI open until releasePi, so a test can change the request's identity while the turn is in flight. */
  holdPi?: boolean;
} = {}): Fixture {
  const piRuns: PiVoiceTurn[] = [];
  const events: string[] = [];
  const owners = new Map<string, string>();
  const phoneVoiceOrigin = vi.fn(() => phoneOrigin);
  let release: (result: PiVoiceTurnResult) => void = () => {};
  const app = {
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
      preparePiDraftSave: vi.fn(),
      settlePiDraftSave: vi.fn(),
      settlePiDraftSaveFromReceipts: vi.fn(),
    },
    workspaceCommands: { phoneVoiceOrigin, windowsScreen: () => undefined },
    reflexClassifier: options.reflex === false ? undefined : {},
    windowsAppTurnLedger: {},
    uiNavigationDecisionProvider: undefined,
  };
  const host = {
    app,
    request: {} as FastifyRequest,
    log: { info: vi.fn() },
    clock: { now: () => 0 },
    language: 'en',
    sessionSignal: new AbortController().signal,
    ownerId: 'owner-1',
    ownerSessionId: 'owner-session-1',
    uiNavSessionId: 'voice-session-1',
    voiceScope: options.voiceScope ?? 'iphone',
    piTurns: {
      run: (turn: PiVoiceTurn) => {
        piRuns.push(turn);
        events.push('pi');
        return options.holdPi
          ? new Promise<PiVoiceTurnResult>((resolve) => { release = resolve; })
          : Promise.resolve(okTurn);
      },
      start: vi.fn(),
      cancel: vi.fn(),
      warm: vi.fn(),
    },
    windowsControlTiming: { beginAttempt: () => undefined },
    iphoneVision: undefined,
    captureWindowsScreen: () => undefined,
    getActiveUiNavSession: () => (options.uiSession ? { bindingToken: 'binding', deviceInstanceId: 'device' } : undefined),
    emitToolState: (state: string) => events.push(`state:${state}`),
    refreshProactiveContext: () => Promise.resolve(undefined),
    formatVoiceConversationContext: () => undefined,
  } as unknown as VoiceToolHost;
  return { host, piRuns, events, phoneVoiceOrigin, releasePi: (result = okTurn) => release(result) };
}

function request(overrides: Partial<VoiceToolRequest> = {}): VoiceToolRequest {
  return {
    tool: VOICE_TOOL_ASK_JARVIS,
    callId: 'call-1',
    turnId: 'turn-1',
    text: 'what is on my calendar',
    messageId: 'message-1',
    sessionId: 'session-1',
    carPlay: false,
    typed: false,
    ...overrides,
  };
}

function run(fx: Fixture, req: VoiceToolRequest, extra: Partial<VoiceToolRun> = {}) {
  const controller = new AbortController();
  let current = true;
  const settled: VoiceToolRun = {
    request: req,
    signal: controller.signal,
    isCurrent: () => current && !controller.signal.aborted,
    dispatched: () => { fx.events.push('dispatched'); },
    ...extra,
  };
  return { run: settled, supersede: () => { current = false; controller.abort(); } };
}

beforeEach(() => {
  vi.mocked(startWindowsVoiceFastPath).mockReset();
  vi.mocked(executeUiNavigationToolRequest).mockReset();
});

describe('Voice tool execution boundary', () => {
  it('hands PI the verified words, the call identity and the routed surface, once per spoken utterance', async () => {
    const fx = fixture({ voiceScope: 'iphone' });
    const executor = createVoiceToolExecutor(fx.host);

    const first = await executor.execute(run(fx, request()).run);
    const second = await executor.execute(run(fx, request({ callId: 'call-2' })).run);

    expect(first).toMatchObject({ kind: 'output', visualAnswer: false, output: { ok: true, answer: 'Done.' } });
    expect(fx.piRuns).toHaveLength(1);
    expect(fx.piRuns[0]).toMatchObject({
      text: 'what is on my calendar',
      messageId: 'message-1',
      sessionId: 'session-1',
      delegationId: 'call-1',
      phoneOrigin,
    });
    expect(fx.piRuns[0]).not.toHaveProperty('windowsOrigin');
    expect(fx.phoneVoiceOrigin).toHaveBeenCalledWith('owner-1', 'owner-session-1', true);
    expect(second).toMatchObject({ kind: 'output', output: { status: 'already_executed', doNotRetry: true } });
  });

  it('hands a spoken follow-up the choices on screen, the voice conversation and the answer Jarvis already gave', async () => {
    const actual = await vi.importActual<typeof import('../core/reflex.js')>('../core/reflex.js');
    vi.mocked(rememberFastPathAnswer).mockImplementationOnce(actual.rememberFastPathAnswer);
    vi.mocked(takeFastPathAnswer).mockImplementationOnce(actual.takeFastPathAnswer);
    const answerNote = '[Jarvis told Dan: "Opened Budget 2025."]';
    vi.mocked(startWindowsVoiceFastPath).mockResolvedValue(
      { terminalStatus: 'completed', reply: 'Opened Budget 2025.', answerNote } as never);
    const fx = fixture({ voiceScope: 'windows' });
    Object.assign(fx.host.app.workspaceCommands, { windowsScreen: () => 'CHOICES ON SCREEN' });
    fx.host.formatVoiceConversationContext = () => 'Dan: Open the budget note';
    const executor = createVoiceToolExecutor(fx.host);
    const spoken = { sessionId: 'follow-up-session', windowsOrigin };

    await executor.execute(run(fx, request({ ...spoken, tool: VOICE_TOOL_CONTROL_WINDOWS, text: 'Open the budget note' })).run);
    await executor.execute(run(fx, request({ ...spoken, turnId: 'turn-2', messageId: 'message-2', text: 'No, the other one' })).run);

    expect(fx.piRuns).toHaveLength(1);
    expect(fx.piRuns[0]).toMatchObject({
      text: 'No, the other one', windowsScreen: 'CHOICES ON SCREEN',
      voiceConversationContext: 'Dan: Open the budget note', fastPath: { note: answerNote },
    });
  });

  it('routes a Windows-origin turn to Windows and never names a phone', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const executor = createVoiceToolExecutor(fx.host);

    await executor.execute(run(fx, request({ windowsOrigin })).run);

    expect(fx.piRuns[0]).toMatchObject({ windowsOrigin });
    expect(fx.piRuns[0]).not.toHaveProperty('phoneOrigin');
    expect(fx.phoneVoiceOrigin).not.toHaveBeenCalled();
  });

  it('keeps control_windows off the iPhone and never marks an effect as dispatched', async () => {
    const fx = fixture({ voiceScope: 'iphone' });
    const executor = createVoiceToolExecutor(fx.host);

    const settlement = await executor.execute(run(fx, request({ tool: VOICE_TOOL_CONTROL_WINDOWS })).run);

    expect(settlement).toMatchObject({ kind: 'output', output: { ok: false, status: 'unavailable' } });
    expect(startWindowsVoiceFastPath).not.toHaveBeenCalled();
    expect(fx.events).not.toContain('dispatched');
  });

  it('sends one spoken Windows request once and reports an unverified one as uncertain', async () => {
    vi.mocked(startWindowsVoiceFastPath).mockResolvedValue({ terminalStatus: 'unverified' } as never);
    const fx = fixture({ voiceScope: 'windows' });
    const executor = createVoiceToolExecutor(fx.host);
    const req = request({ tool: VOICE_TOOL_CONTROL_WINDOWS, windowsOrigin });

    const first = await executor.execute(run(fx, req).run);
    const resumed = await executor.execute(run(fx, { ...req, callId: 'call-2' }).run);

    expect(first).toMatchObject({ kind: 'output', output: { uncertainEffect: true, outcomeUnknown: true, doNotRetry: true } });
    expect(resumed).toMatchObject({ kind: 'output', output: { status: 'already_executed', outcomeUnknown: true } });
    expect(startWindowsVoiceFastPath).toHaveBeenCalledTimes(1);
    expect(fx.events.filter((event) => event === 'dispatched')).toHaveLength(1);
  });

  it('gives PI a compound spoken request that sent nothing, once, under the same call and utterance', async () => {
    vi.mocked(startWindowsVoiceFastPath).mockResolvedValue({ terminalStatus: 'ambiguous', piHandOff: true } as never);
    const fx = fixture({ voiceScope: 'windows', holdPi: true });
    const executor = handOffToPi(createVoiceToolExecutor(fx.host));
    const handedToPi = vi.fn();
    const req = request({ tool: VOICE_TOOL_CONTROL_WINDOWS, text: 'Open Notepad and type hello', windowsOrigin });
    const spoken = run(fx, req, { handedToPi });

    const pending = executor.execute(spoken.run);
    await vi.waitFor(() => expect(fx.piRuns).toHaveLength(1));
    const resumed = await executor.execute(run(fx, { ...req, callId: 'call-2' }).run);
    fx.releasePi();

    expect(await pending).toMatchObject({ kind: 'output', identity: { callId: 'call-1' }, output: { ok: true, answer: 'Done.' } });
    expect(resumed).toMatchObject({ kind: 'output', output: { status: 'already_executed', doNotRetry: true } });
    expect(fx.piRuns).toHaveLength(1);
    expect(fx.piRuns[0]).toMatchObject({
      text: 'Open Notepad and type hello', messageId: 'message-1', delegationId: 'call-1', windowsOrigin,
    });
    expect(handedToPi).toHaveBeenCalledTimes(1);
    expect(fx.host.piTurns.cancel).not.toHaveBeenCalled();
  });

  it('cancels the handed-off PI turn when the call is stopped, and withholds its answer', async () => {
    vi.mocked(startWindowsVoiceFastPath).mockResolvedValue({ piHandOff: true } as never);
    const fx = fixture({ voiceScope: 'windows', holdPi: true });
    const spoken = run(fx, request({ tool: VOICE_TOOL_CONTROL_WINDOWS, windowsOrigin }));

    const pending = handOffToPi(createVoiceToolExecutor(fx.host)).execute(spoken.run);
    await vi.waitFor(() => expect(fx.piRuns).toHaveLength(1));
    spoken.supersede();
    fx.releasePi();

    expect(fx.host.piTurns.cancel).toHaveBeenCalledWith('call-1');
    expect(await pending).toEqual({ kind: 'abandoned' });
  });

  it.each(['the request is superseded', 'Windows access ends'] as const)(
    'never gives PI a compound request when %s before the hand-off', async (when) => {
      let held = true;
      const fx = fixture({ voiceScope: 'windows' });
      const origin = { appId: 'windows-app', held: () => held } as unknown as WindowsTurnOrigin;
      const spoken = run(fx, request({ tool: VOICE_TOOL_CONTROL_WINDOWS, windowsOrigin: origin }));
      vi.mocked(startWindowsVoiceFastPath).mockImplementation(async () => {
        if (when === 'Windows access ends') held = false;
        else spoken.supersede();
        return { terminalStatus: 'ambiguous', piHandOff: true } as never;
      });

      await handOffToPi(createVoiceToolExecutor(fx.host)).execute(spoken.run);

      expect(fx.piRuns).toHaveLength(0);
    });

  const pcOrigin = (clientId: string) => ({ appId: 'windows-app', clientId }) as unknown as WindowsTurnOrigin;
  /** Speaks one control_windows utterance and says whether the fast path was offered it as a follow-up. */
  function speaker(fx: Fixture) {
    const executor = handOffToPi(createVoiceToolExecutor(fx.host));
    let turn = 0;
    return async (
      outcome: Record<string, unknown>,
      { session = 'session-1', client = 'pc-1', usedWindowId = '' } = {},
    ) => {
      vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(async () => {
        if (usedWindowId) pcUsedWindow.getStore()!.windowId = usedWindowId;
        return outcome as never;
      });
      turn += 1;
      await executor.execute(run(fx, request({
        tool: VOICE_TOOL_CONTROL_WINDOWS, callId: `call-${turn}`, turnId: `turn-${turn}`, messageId: `message-${turn}`,
        sessionId: session, windowsOrigin: pcOrigin(client),
      })).run);
      return (vi.mocked(startWindowsVoiceFastPath).mock.lastCall![6] as { followUp?: true }).followUp === true;
    };
  }

  it('treats a command as a follow-up only for a fresh confirmed action in the same session on the same computer', async () => {
    let now = 0;
    const fx = fixture({ voiceScope: 'windows' });
    fx.host.clock = { now: () => now } as VoiceToolHost['clock'];
    const speak = speaker(fx);
    const done = { terminalStatus: 'completed', reply: 'Opened.' };

    expect(await speak({ terminalStatus: 'rejected' })).toBe(false);
    expect(await speak(done)).toBe(false);
    expect(await speak({ terminalStatus: 'rejected' })).toBe(true);
    expect(await speak(done, { session: 'session-2' })).toBe(false);
    expect(await speak(done)).toBe(false);
    expect(await speak(done, { client: 'pc-2' })).toBe(false);
    expect(await speak({ terminalStatus: 'ambiguous', reply: 'Which one?' }, { client: 'pc-2' })).toBe(true);
    expect(await speak({ terminalStatus: 'unverified' }, { client: 'pc-2' })).toBe(true);
    expect(await speak(done, { client: 'pc-2' })).toBe(false);
    now += followUpWindowMs + 1;
    expect(await speak(done, { client: 'pc-2' })).toBe(false);
    expect(fx.piRuns).toHaveLength(0);
  });

  it('pins a handed-off follow-up to the window the earlier command used, and only while PI confirms it', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    let piOutcome: PiVoiceTurnResult = okTurn;
    fx.host.piTurns.run = async (turn) => { fx.piRuns.push(turn); return piOutcome; };
    const speak = speaker(fx);
    const followUp = { piHandOff: true, followUpHandOff: true };

    await speak({ terminalStatus: 'completed', reply: 'Clicked.' }, { usedWindowId: 'w-1' });
    expect(await speak(followUp)).toBe(true);
    expect(await speak(followUp)).toBe(true);
    piOutcome = { ...okTurn, outcome: 'failed' };
    expect(await speak({ piHandOff: true })).toBe(true);
    expect(await speak(followUp)).toBe(false);

    await speak({ terminalStatus: 'completed', reply: 'Clicked.' });
    fx.host.piTurns.run = async () => { throw new Error('PI stopped'); };
    await expect(speak(followUp)).rejects.toThrow('PI stopped');
    expect(await speak({ terminalStatus: 'rejected' })).toBe(false);

    const carried = { target: { windowId: 'w-1', carried: true } };
    // A compound request names its own target, so it is never pinned.
    expect(fx.piRuns.map((turn) => turn.pcTurn)).toEqual([carried, carried, {}, {}]);
  });

  it.each([
    { name: 'nothing scrolling', cue: null },
    { name: 'a named scroll', cue: { workspaceSessionId: 'ws-1', tabId: 'tab-1', motionId: 'm1' } },
  ] as const)('hands the Windows fast path the scroll Dan named at the cue exactly as read ($name), never a stand-in', async ({ cue }) => {
    vi.mocked(startWindowsVoiceFastPath).mockResolvedValue({ terminalStatus: 'unverified' } as never);
    const fx = fixture({ voiceScope: 'windows' });

    await createVoiceToolExecutor(fx.host).execute(run(fx, request({ tool: VOICE_TOOL_CONTROL_WINDOWS, windowsOrigin, expectedMotion: cue })).run);

    const options = vi.mocked(startWindowsVoiceFastPath).mock.calls[0]![6] as { expectedMotion?: unknown };
    expect(options).toHaveProperty('expectedMotion');
    expect(options.expectedMotion).toEqual(cue);
  });

  it('carries the scroll Dan named at the cue into PI\'s own Windows turn, so PI cannot stop a newer one', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const cue = { workspaceSessionId: 'ws-1', tabId: 'tab-1', motionId: 'm1' };

    await createVoiceToolExecutor(fx.host).execute(run(fx, request({ windowsOrigin, expectedMotion: cue })).run);

    expect(fx.piRuns[0]!.expectedMotion).toEqual(cue);
  });

  it('adds no expected scroll of its own when the relay could not tell what scrolled at the cue', async () => {
    vi.mocked(startWindowsVoiceFastPath).mockResolvedValue({ terminalStatus: 'unverified' } as never);
    const fx = fixture({ voiceScope: 'windows' });

    await createVoiceToolExecutor(fx.host).execute(run(fx, request({ tool: VOICE_TOOL_CONTROL_WINDOWS, windowsOrigin })).run);

    expect(vi.mocked(startWindowsVoiceFastPath).mock.calls[0]![6]).not.toHaveProperty('expectedMotion');
  });

  it('refuses a second tool on a turn another tool already owns', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const executor = createVoiceToolExecutor(fx.host);

    await executor.execute(run(fx, request({ windowsOrigin })).run);
    const settlement = await executor.execute(
      run(fx, request({ tool: VOICE_TOOL_CONTROL_WINDOWS, callId: 'call-2', windowsOrigin })).run,
    );

    expect(settlement).toMatchObject({ kind: 'output', output: { status: 'refused_ambiguous' } });
    expect(startWindowsVoiceFastPath).not.toHaveBeenCalled();
  });

  it('abandons a request that went stale before dispatch without marking an effect', async () => {
    const fx = fixture();
    const executor = createVoiceToolExecutor(fx.host);
    const { run: staleRun, supersede } = run(fx, request());
    supersede();

    expect(await executor.execute(staleRun)).toEqual({ kind: 'abandoned' });
    expect(fx.piRuns).toHaveLength(0);
    expect(fx.events).not.toContain('dispatched');
  });

  it('claims nothing for a request already stale at entry, so the utterance stays free for the live request', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    vi.mocked(startWindowsVoiceFastPath).mockResolvedValue({ terminalStatus: 'unverified' } as never);
    const executor = createVoiceToolExecutor(fx.host);
    const stale = run(fx, request({ tool: VOICE_TOOL_CONTROL_WINDOWS, windowsOrigin }));
    stale.supersede();

    expect(await executor.execute(stale.run)).toEqual({ kind: 'abandoned' });
    expect(startWindowsVoiceFastPath).not.toHaveBeenCalled();

    // The stale request took no claim on the turn for Windows control, so PI may still act on the same utterance.
    expect(await executor.execute(run(fx, request({ callId: 'call-2', windowsOrigin })).run))
      .toMatchObject({ kind: 'output', output: { ok: true, answer: 'Done.' } });
    expect(fx.piRuns).toHaveLength(1);
  });

  it('lets UI navigation repeat within its own utterance, where PI and Windows control run once', async () => {
    const fx = fixture({ uiSession: true });
    vi.mocked(executeUiNavigationToolRequest).mockResolvedValue({ ok: true, outcome: 'navigated' } as never);
    const executor = createVoiceToolExecutor(fx.host);
    const navigate = (callId: string) =>
      executor.execute(run(fx, request({ tool: VOICE_TOOL_NAVIGATE_JARVIS_UI, callId })).run);

    expect(await navigate('call-1')).toMatchObject({ kind: 'output', output: { ok: true, outcome: 'navigated' } });
    expect(await navigate('call-2')).toMatchObject({ kind: 'output', output: { ok: true, outcome: 'navigated' } });
    expect(executeUiNavigationToolRequest).toHaveBeenCalledTimes(2);
    expect(vi.mocked(executeUiNavigationToolRequest).mock.calls.map(([call]) => call.turnId)).toEqual(['turn-1', 'turn-1']);
  });

  it('abandons when the adapter ends the turn at its briefing step, before any effect', async () => {
    const fx = fixture();
    const executor = createVoiceToolExecutor(fx.host);

    const settlement = await executor.execute(run(fx, request(), { resolveBriefing: () => Promise.resolve('abandon') }).run);

    expect(settlement).toEqual({ kind: 'abandoned' });
    expect(fx.piRuns).toHaveLength(0);
    expect(fx.events).not.toContain('dispatched');
  });

  it('answers a typed Send from the picture it named, never from a new capture, and drops it if stopped while reading', async () => {
    const captureWindowsScreen = vi.fn();
    const visual = { source: 'screen' as const, description: 'A spreadsheet', capturedAt: '2026-05-01T10:00:00.000Z' };
    const fx = fixture({ voiceScope: 'windows' });
    const executor = createVoiceToolExecutor({ ...fx.host, captureWindowsScreen });

    await executor.execute(run(fx, request({ typed: true, windowsOrigin }), { resolveVisual: () => Promise.resolve(visual) }).run);
    expect(fx.piRuns[0]).toMatchObject({ visualContext: visual });
    expect(captureWindowsScreen).not.toHaveBeenCalled();

    const stopped = run(fx, request({ typed: true, turnId: 'turn-2', callId: 'call-2' }), {
      resolveVisual: () => { stopped.supersede(); return Promise.resolve(visual); },
    });
    expect(await executor.execute(stopped.run)).toEqual({ kind: 'abandoned' });
    expect(fx.piRuns).toHaveLength(1);
  });

  it('takes a last look at the picture at the handoff to PI, after the settings wait', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const visual = { source: 'screen' as const, description: 'A spreadsheet', capturedAt: '2026-05-01T10:00:00.000Z' };
    const withdrawn = { ...visual, description: 'Shared frame unavailable for this request.' };
    const prepared = run(fx, request({ typed: true }), { resolveVisual: () => Promise.resolve(visual) }).run;

    await createVoiceToolExecutor(fx.host).execute({ ...prepared, confirmVisual: seen => (seen === visual ? withdrawn : seen) });

    expect(fx.piRuns[0]).toMatchObject({ visualContext: withdrawn });
  });

  it('never hands off a result that arrives after its identity ended, and cleans up', async () => {
    const fx = fixture({ holdPi: true });
    const executor = createVoiceToolExecutor(fx.host);
    const { run: lateRun, supersede } = run(fx, request());

    const pending = executor.execute(lateRun);
    await vi.waitFor(() => expect(fx.piRuns).toHaveLength(1));
    expect(fx.events).toContain('dispatched');
    supersede();
    fx.releasePi();

    expect(await pending).toEqual({ kind: 'abandoned' });
    expect((fx.host.app as unknown as { uiNavigation: { clearPinnedSnapshot: ReturnType<typeof vi.fn> } })
      .uiNavigation.clearPinnedSnapshot).toHaveBeenCalledWith('owner-1', 'turn-1');
  });

  it('keeps an unrelated request intact when another request loses its identity', async () => {
    const fx = fixture();
    const executor = createVoiceToolExecutor(fx.host);
    const lookup = run(fx, request({ callId: 'call-a', turnId: 'turn-a' }));
    const other = run(fx, request({ callId: 'call-b', turnId: 'turn-b' }));
    lookup.supersede();

    const [lookupResult, otherResult] = await Promise.all([executor.execute(lookup.run), executor.execute(other.run)]);

    expect(lookupResult).toEqual({ kind: 'abandoned' });
    expect(otherResult).toMatchObject({ kind: 'output', output: { ok: true } });
  });

  it('answers a result under the call, response and outer delegation identity it was asked under, and under no other', async () => {
    const fx = fixture();
    const executor = createVoiceToolExecutor(fx.host);

    const full = await executor.execute(run(fx, request({
      callId: 'call_123',
      responseId: 'resp_123',
      delegationId: 'item_delegation_456',
    })).run);
    const bare = await executor.execute(run(fx, request({ callId: 'call_789', turnId: 'turn-2' })).run);

    expect(full).toMatchObject({
      kind: 'output',
      identity: { callId: 'call_123', responseId: 'resp_123', delegationId: 'item_delegation_456' },
    });
    expect(bare).toMatchObject({ kind: 'output', identity: { callId: 'call_789' } });
    expect((bare as { identity: object }).identity).not.toHaveProperty('responseId');
    expect((bare as { identity: object }).identity).not.toHaveProperty('delegationId');
    // A call without an outer delegation (Realtime) keeps addressing its commentary by its call id, as before.
    expect(fx.piRuns[1]).toMatchObject({ delegationId: 'call_789' });
  });

  it('addresses commentary to the outer delegation and the result to the call when the ids differ', async () => {
    const fx = fixture();
    const executor = createVoiceToolExecutor(fx.host);
    const ids = { callId: 'call_123', responseId: 'resp_123', delegationId: 'item_delegation_456' };

    const settlement = await executor.execute(run(fx, request(ids)).run);

    // The result stays under the nested call (what a function_call_output names), with the outer delegation kept beside it.
    expect(settlement).toMatchObject({ kind: 'output', identity: ids });
    // The PI turn, and so any commentary a Live adapter speaks for it, is addressed to the outer delegation, never the call.
    const spoken: Array<{ text: string; delegationId: string | undefined }> = [];
    const turns = createPiVoiceTurns({
      agent: { async *stream() { yield 'Two meetings today.'; } } as PiVoiceAgent,
      signal: new AbortController().signal,
      speak: (text, delegationId) => spoken.push({ text, delegationId }),
      busy: () => undefined,
      log: () => undefined,
      now: () => 0,
    });
    turns.start(fx.piRuns[0]!);
    await vi.waitFor(() => expect(spoken).toHaveLength(1));
    expect(spoken).toEqual([{ text: 'Two meetings today.', delegationId: 'item_delegation_456' }]);
  });

  it('refuses a call without verified owner words, a message or a turn, under its identity, and runs nothing', async () => {
    const fx = fixture();
    const executor = createVoiceToolExecutor(fx.host);
    const identity = { callId: 'call_x', responseId: 'resp_x', delegationId: 'deleg_x' };

    for (const incomplete of [{ text: '  ' }, { messageId: '' }, { turnId: '' }]) {
      expect(await executor.execute(run(fx, request({ ...identity, ...incomplete })).run)).toEqual({
        kind: 'output',
        identity,
        visualAnswer: false,
        output: { ok: false, status: 'invalid_arguments', error: 'Invalid arguments for voice tool: ask_jarvis' },
      });
    }

    expect(await executor.execute(run(fx, request({ ...identity, tool: 'get_weather' as never })).run)).toEqual({
      kind: 'output',
      identity,
      visualAnswer: false,
      output: { ok: false, error: 'Unsupported voice tool: get_weather' },
    });
    expect(fx.piRuns).toHaveLength(0);
    expect(startWindowsVoiceFastPath).not.toHaveBeenCalled();
    expect(fx.events).toEqual([]);
  });

  it('reports a visual that is the whole answer so the model stays silent', async () => {
    const fx = fixture();
    vi.spyOn(fx.host.piTurns, 'run').mockResolvedValue({ outcome: 'ok', acknowledged: true, visualShown: true });
    const executor = createVoiceToolExecutor(fx.host);

    expect(await executor.execute(run(fx, request()).run)).toMatchObject({
      kind: 'output',
      visualAnswer: true,
      output: { visual: 'shown' },
    });
  });

  it('says UI navigation is unavailable without a bound client session, and marks no effect', async () => {
    const fx = fixture({ uiSession: false });
    const executor = createVoiceToolExecutor(fx.host);

    const settlement = await executor.execute(run(fx, request({ tool: VOICE_TOOL_NAVIGATE_JARVIS_UI })).run);

    expect(settlement).toMatchObject({ kind: 'output', output: { ok: false, outcome: 'unsupported' } });
    expect(executeUiNavigationToolRequest).not.toHaveBeenCalled();
    expect(fx.events).not.toContain('dispatched');
  });

  it('marks UI navigation dispatched before it acts and drops a result that outlived its turn', async () => {
    const fx = fixture({ uiSession: true });
    const executor = createVoiceToolExecutor(fx.host);
    const nav = run(fx, request({ tool: VOICE_TOOL_NAVIGATE_JARVIS_UI }));
    vi.mocked(executeUiNavigationToolRequest).mockImplementation(async () => {
      expect(fx.events).toEqual(['state:started', 'dispatched']);
      nav.supersede();
      return { ok: true, outcome: 'navigated' } as never;
    });

    expect(await executor.execute(nav.run)).toEqual({ kind: 'abandoned' });
    expect(fx.events.at(-1)).toBe('state:finished');
  });
});
