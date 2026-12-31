import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import { rememberFastPathAnswer, startWindowsVoiceFastPath, takeFastPathAnswer } from '../core/reflex.js';
import { pcTurn, pcUsedWindow } from '../pc/pc-tools.js';
import { executeUiNavigationToolRequest } from '../ui-navigation/tool.js';
import type { PiVoiceAgent, PiVoiceTurn, PiVoiceTurnResult } from './pi-voice.js';
import { createPiVoiceTurns } from './pi-voice.js';
import { IphoneVoiceVision } from './iphone-vision.js';
import { createVirtualClock } from './virtual-clock.testkit.js';
import {
  VOICE_TOOL_ASK_JARVIS,
  VOICE_TOOL_CONTROL_WINDOWS,
  VOICE_TOOL_NAVIGATE_JARVIS_UI,
  type VoiceToolRequest,
  type VoiceToolRun,
} from './tool-contract.js';
import { createVoiceToolExecutor, followUpWindowMs, type VoiceToolHost } from './tool-execution.js';
import { handOffToPi, serializeAskJarvis } from './tool-policy.js';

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
  it('measures only the remaining preparation waits before PI starts', async () => {
    const fx = fixture();
    let ms = 0;
    const executor = createVoiceToolExecutor({
      ...fx.host,
      clock: { ...fx.host.clock, now: () => ms },
      refreshProactiveContext: async () => { await Promise.resolve(); ms += 5; return undefined; },
      voiceConversationMessageIds: async () => { ms += 11; return []; },
    });
    await executor.execute(run(fx, request()).run);
    expect(fx.host.log.info).toHaveBeenCalledWith({
      route: 'pi', handedOff: false, queuedMs: 0, prepareMs: 16,
      captureWaitMs: 0, proactiveWaitMs: 5, historyWaitMs: 11, decisionWaitMs: 0,
    }, 'voice.ask_dispatch');
  });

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

  describe('PC and Calendar receipts in one Voice settlement', () => {
    const refusal = { refusal: 'The window changed.' };
    const uncertain = { unconfirmed: true, unverifiedResult: 'The click was not verified.' };
    const flags = { status: 'unverified', uncertainEffect: true, outcomeUnknown: true, doNotRetry: true };
    const booking = {
      ...okTurn, retainedResult: 'partial_change', itemizedBooking: true,
      reply: 'Training was booked. Dinner was not booked.',
    } as const;

    async function settle(pc: NonNullable<PiVoiceTurn['pcTurn']>, result: PiVoiceTurnResult, stop = false) {
      const fx = fixture({ holdPi: true });
      const job = run(fx, request());
      const pending = createVoiceToolExecutor(fx.host).execute(job.run);
      await vi.waitFor(() => expect(fx.piRuns).toHaveLength(1));
      Object.assign(fx.piRuns[0]!.pcTurn!, pc);
      if (stop) job.supersede();
      fx.releasePi(result);
      const settlement = await pending;
      expect(fx.piRuns).toHaveLength(1);
      expect(fx.events.filter(event => event === 'dispatched')).toHaveLength(1);
      return settlement;
    }

    it('keeps the PC-only refusal and uncertain words over a misleading success', async () => {
      expect(await settle(refusal, okTurn)).toMatchObject({
        output: { ok: false, status: 'refused', message: refusal.refusal, doNotRetry: true },
      });
      expect(await settle(uncertain, okTurn)).toMatchObject({
        output: { answer: uncertain.unverifiedResult, ...flags },
      });
      // A later refusal or doubt never takes back an open the PC proved.
      expect(await settle({ ...refusal, opened: ['Calculator'] }, okTurn)).toMatchObject({
        output: { ok: false, status: 'partial', message: `Opened Calculator. ${refusal.refusal}`, doNotRetry: true },
      });
      expect(await settle({ ...uncertain, opened: ['Calculator'] }, okTurn)).toMatchObject({
        output: { answer: `Opened Calculator. ${uncertain.unverifiedResult}`, ...flags },
      });
    });

    it('keeps PI\'s words beside the Chrome account only for a result, not for the receipts of failed attempts', async () => {
      const chrome = { text: 'Opened dmi.dk in Chrome; nothing was clicked or typed there.', doubt: false, clicked: false,
        covered: new Set<string>() };
      // With UI context Voice asks for receipts, and they include reads and attempts that failed.
      const failed = { ...okTurn, writeReceipts: [{ tool: 'pc_active_window', effect: 'read', outcome: 'error', changed: false }] } as const;
      expect(await settle({ chrome }, failed)).toMatchObject({ output: { answer: chrome.text } });
      expect(await settle({ chrome, elsewhere: true }, failed)).toMatchObject({
        output: { answer: `${okTurn.reply}\n\n${chrome.text}` },
      });
    });

    it.each([
      ['partial_change', booking.reply],
      ['failed_booking', 'Neither appointment was booked.'],
      ['mixed_change', 'Training was booked. Dinner could not be verified.'],
      ['unverified_booking', 'Neither appointment could be verified.'],
    ] as const)('preserves %s without write receipts, alone and alongside a PC result',
      async (retainedResult, reply) => {
        for (const pc of [{}, refusal, uncertain]) {
          const settlement = await settle(pc, { ...booking, retainedResult, reply });
          expect(settlement).toMatchObject({
            retainedResult, itemizedBooking: true,
            output: { ok: false, outcome: 'failed', answer: reply, doNotRetry: true, ...(pc === uncertain ? flags : {}) },
          });
          if (settlement.kind === 'output') {
            expect(settlement.output.uncertainEffect).toBe(pc === uncertain || retainedResult === 'mixed_change' ||
              retainedResult === 'unverified_booking' ? true : undefined);
          }
        }
      });

    it('abandons a late mixed result after Stop without dispatching again', async () => {
      expect(await settle(uncertain, booking, true)).toEqual({ kind: 'abandoned' });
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
      { session = 'session-1', client = 'pc-1', usedWindowId = '', unconfirmed = false } = {},
    ) => {
      vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(async () => {
        if (usedWindowId) pcUsedWindow.getStore()!.windowId = usedWindowId;
        // As a pc_act does whose click went in but showed no result.
        if (unconfirmed) Object.assign(pcTurn.getStore()!, { acted: true, unconfirmed: true });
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

  it('still takes the next command as a follow-up after a click that could not be confirmed', async () => {
    const speak = speaker(fixture({ voiceScope: 'windows' }));

    expect(await speak({ terminalStatus: 'unverified' }, { unconfirmed: true })).toBe(false);
    expect(await speak({ terminalStatus: 'completed', reply: 'Opened.' })).toBe(true);
  });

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

  it('pins a handed-off follow-up to the window the earlier command used, and keeps that pin when PI fails', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    let piOutcome: PiVoiceTurnResult = okTurn;
    fx.host.piTurns.run = async (turn) => {
      fx.piRuns.push(turn);
      // As pc_act does after working in the window it was handed.
      if (turn.pcTurn?.target) {
        turn.pcTurn.used = { windowId: 'w-1' };
        turn.pcTurn.target = { windowId: 'w-1', carried: true };
      }
      return piOutcome;
    };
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

    const held = { windowId: 'w-1', carried: true };
    expect(fx.piRuns.map((turn) => turn.pcTurn?.target)).toEqual([held, held, held, held]);
  });

  /** Speaks to either tool in one Voice session, with a PI whose PC tools write to the turn as the real ones do. */
  function conversation(fx: Fixture, { lane = false } = {}) {
    const core = createVoiceToolExecutor(fx.host);
    const executor = handOffToPi(lane ? serializeAskJarvis(core) : core);
    type Pc = NonNullable<PiVoiceTurn['pcTurn']>;
    const windows: (string | undefined)[] = [];
    let turn = 0;
    let pi: (pc: Pc) => Promise<PiVoiceTurnResult> | PiVoiceTurnResult = () => okTurn;
    fx.host.piTurns.run = async (dispatched) => {
      fx.piRuns.push(dispatched);
      const target = dispatched.pcTurn?.target;
      windows.push(target && 'windowId' in target && target.carried ? target.windowId : undefined);
      return pi(dispatched.pcTurn ?? {});
    };
    const say = (tool: string, extra: Partial<VoiceToolRequest>) => {
      turn += 1;
      const spoken = run(fx, request({
        tool: tool as VoiceToolRequest['tool'], callId: `call-${turn}`, turnId: `turn-${turn}`, messageId: `message-${turn}`,
        windowsOrigin: pcOrigin('pc-1'), ...extra,
      }));
      return { ...spoken, done: executor.execute(spoken.run) };
    };
    return {
      /** The window each PI turn was held to, in order. */
      windows,
      say,
      /** A `control_windows` utterance; answers whether the fast path was offered it as a follow-up. */
      async control(outcome: Record<string, unknown>, usedWindowId = '', extra: Partial<VoiceToolRequest> = {}) {
        vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(async () => {
          if (usedWindowId) Object.assign(pcUsedWindow.getStore()!, { windowId: usedWindowId, document: { title: usedWindowId } });
          return outcome as never;
        });
        await say(VOICE_TOOL_CONTROL_WINDOWS, extra).done;
        return (vi.mocked(startWindowsVoiceFastPath).mock.lastCall![6] as { followUp?: true }).followUp === true;
      },
      /** An `ask_jarvis` utterance, with what PI's PC tools do in it. */
      async ask(tools: (pc: Pc) => Promise<PiVoiceTurnResult> | PiVoiceTurnResult = () => okTurn,
        extra: Partial<VoiceToolRequest> = {}) {
        pi = tools;
        await say(VOICE_TOOL_ASK_JARVIS, extra).done;
        pi = () => okTurn;
      },
      pi(tools: (pc: Pc) => Promise<PiVoiceTurnResult> | PiVoiceTurnResult) { pi = tools; },
    };
  }
  // As pc_open and pc_act do: note what this latest call proved and, when it opened or acted, replace the turn's target.
  const uses = (windowId?: string) => (pc: NonNullable<PiVoiceTurn['pcTurn']>) => {
    pc.used = windowId ? { windowId } : {};
    pc.target = windowId ? { windowId } : { unnamed: true };
    return okTurn;
  };
  const completed = { terminalStatus: 'completed', reply: 'Opened.' };
  const compound = { terminalStatus: 'ambiguous', reply: 'One thing at a time.', piHandOff: true };
  const correction = { terminalStatus: 'ambiguous', reply: 'Which one?', piHandOff: true, followUpHandOff: true };
  const missing = { terminalStatus: 'missing', reply: 'I cannot find that.', piHandOff: true, followUpHandOff: true };

  it('holds a compound correction, a missing click and a correction through ask_jarvis to the window just used', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const say = conversation(fx);

    await say.control(completed, 'notepad');
    // "No, close that and open the other one": compound, so PI gets it without the follow-up flag.
    await say.control(compound);
    await say.control(completed, 'notepad');
    await say.control(missing);
    await say.control(completed, 'notepad');
    // "Actually go back", sent straight to ask_jarvis.
    await say.ask();

    expect(say.windows).toEqual(['notepad', 'notepad', 'notepad']);
    // The tab or document the PC named travels with its window.
    expect(fx.piRuns.at(-1)!.pcTurn!.target).toEqual({ windowId: 'notepad', document: { title: 'notepad' }, carried: true });
  });

  it('grounds a control_windows follow-up in what PI used on its own ask_jarvis turn', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const say = conversation(fx);
    const tab = { windowId: 'chrome', document: { tabId: 'tab-1', url: 'https://example.com/' } };

    await say.ask((pc) => { pc.used = { ...tab }; pc.target = { ...tab }; return okTurn; });
    say.pi(uses('chrome'));
    expect(await say.control(correction)).toBe(true);
    expect(fx.piRuns.at(-1)!.pcTurn!.target).toMatchObject({ windowId: 'chrome' });
    expect(fx.piRuns.at(-1)!.pcTurn).not.toBe(fx.piRuns[0]!.pcTurn);
    // An app PI opened is the new target even before anything is clicked in it.
    await say.ask(uses('spotify'));
    await say.control(correction);

    expect(say.windows).toEqual([undefined, 'chrome', 'chrome', 'spotify']);
  });

  it('drops the window after a PC call that proved none, keeps it over a turn without one, and still follows up', async () => {
    let now = 0;
    const fx = fixture({ voiceScope: 'windows' });
    fx.host.clock = { now: () => now } as VoiceToolHost['clock'];
    const say = conversation(fx);

    // As a first action through PI's browser tools does, which prove no window.
    await say.ask((pc) => { pc.used = {}; return okTurn; });
    expect(await say.control(correction)).toBe(true);
    await say.control(completed, 'notepad');
    // Something unrelated, such as the calendar.
    await say.ask();
    await say.control(correction);
    await say.control(completed, 'notepad');
    await say.ask(uses());
    await say.control(correction);
    now = followUpWindowMs + 1;
    expect(await say.control(correction)).toBe(false);

    // The page PI opened last names no window, so the Notepad window is not held on.
    expect(say.windows).toEqual([undefined, undefined, 'notepad', 'notepad', 'notepad', undefined, undefined]);
  });

  // As pc_open does for a page Chrome had shown no window for: it names the tab, or says it cannot.
  const openedTab = (document: { tabId: string } | { unverified: true }) => (pc: NonNullable<PiVoiceTurn['pcTurn']>) => {
    pc.used = { document };
    pc.target = 'tabId' in document ? { document } : { unconfirmed: true, held: { document } };
    pc.acted = true;
    return okTurn;
  };

  it.each([
    { name: 'the tab', document: { tabId: 'tab-1' } },
    { name: 'the unverified document', document: { unverified: true as const } },
  ])('holds PI and quick follow-ups to $name a page open named without a window', async ({ document }) => {
    const fx = fixture({ voiceScope: 'windows' });
    const say = conversation(fx);
    const held = { document, carried: true };

    await say.control(completed, 'notepad');
    await say.ask(openedTab(document));
    await say.ask();
    expect(fx.piRuns.at(-1)!.pcTurn!.target).toEqual(held);

    let quick: unknown;
    vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(async () => {
      quick = pcTurn.getStore()!.target;
      return completed as never;
    });
    await say.say(VOICE_TOOL_CONTROL_WINDOWS, {}).done;
    expect(quick).toEqual(held);
  });

  it('holds what a quick command opened without naming a window, not the window before it', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const say = conversation(fx);
    await say.control(completed, 'notepad');
    // As opening an app does when it stays in the background and Windows showed no window of it.
    vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(async () => {
      pcUsedWindow.getStore()!.document = { unverified: true };
      return { terminalStatus: 'unverified', reply: 'Not in front.' } as never;
    });
    await say.say(VOICE_TOOL_CONTROL_WINDOWS, {}).done;
    await say.ask();

    expect(fx.piRuns.at(-1)!.pcTurn!.target).toEqual({ document: { unverified: true }, carried: true });
  });

  it('does not restart the time of a held tab when a look first shows its window', async () => {
    let now = 0;
    const fx = fixture({ voiceScope: 'windows' });
    fx.host.clock = { now: () => now } as VoiceToolHost['clock'];
    const say = conversation(fx);
    const document = { tabId: 'tab-1' };

    await say.ask(openedTab(document));
    now = followUpWindowMs - 1;
    await say.ask((pc) => { pc.used = { windowId: 'chrome', document }; return okTurn; });
    await say.ask();
    expect(fx.piRuns.at(-1)!.pcTurn!.target).toEqual({ windowId: 'chrome', document, carried: true });

    now = followUpWindowMs + 1;
    await say.ask();
    expect(fx.piRuns.at(-1)!.pcTurn).toEqual({ overtaken: expect.any(Function) });
  });

  it('gives an ordinary ask_jarvis turn a PC turn, and carries what its latest PC call proved until one proves none', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const say = conversation(fx);
    const held = () => fx.piRuns.at(-1)!.pcTurn!.target;
    const tab = { windowId: 'chrome', document: { tabId: 'tab-2', url: 'https://example.com/' } };

    await say.ask();
    expect(fx.piRuns[0]!.pcTurn).toEqual({ overtaken: expect.any(Function) });
    // As pc_active_window does: it proves a window and leaves the target alone.
    await say.ask((pc) => { pc.used = { ...tab }; return okTurn; });
    // `used` unset: no PC tool ran, so the window and its tab both stay.
    await say.ask();
    await say.ask();
    expect(held()).toEqual({ ...tab, carried: true });
    // A window proved without a document never borrows the earlier one.
    await say.ask((pc) => { pc.used = { windowId: 'calculator' }; return okTurn; });
    await say.ask();
    expect(held()).toEqual({ windowId: 'calculator', carried: true });
    // Empty, as a close or a stopped pc_open leaves it: neither stays, although the turn's target still names them.
    await say.ask((pc) => {
      expect(pc.target).toEqual({ windowId: 'calculator', carried: true });
      pc.used = {};
      return okTurn;
    });
    await say.ask();
    expect(held()).toBeUndefined();
  });

  it('forgets the window when a quick control command\'s PC call proves none, but not before handing it to PI', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const say = conversation(fx);
    // As a stopped open inside the quick control leaves the turn it was held by.
    const unproven = async (outcome: Record<string, unknown>) => {
      vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(async () => {
        pcTurn.getStore()!.used = {};
        return outcome as never;
      });
      await say.say(VOICE_TOOL_CONTROL_WINDOWS, {}).done;
    };

    await say.control(completed, 'notepad');
    // The same words go on to PI, still held.
    await unproven(missing);
    await say.control(completed, 'notepad');
    await unproven({ terminalStatus: 'refused', reply: 'Not in front.' });
    expect(await say.control(correction)).toBe(true);

    expect(say.windows).toEqual(['notepad', undefined]);
  });

  it('holds a window for two minutes from its last confirmed input, not from refusals or turns without any', async () => {
    let now = 0;
    const fx = fixture({ voiceScope: 'windows' });
    fx.host.clock = { now: () => now } as VoiceToolHost['clock'];
    const say = conversation(fx);
    const notepad = { windowId: 'notepad', document: { title: 'notepad' } };
    const failed: PiVoiceTurnResult = { ...okTurn, outcome: 'failed' };
    // As pc_act leaves the turn: a stopped call keeps the held window, and only confirmed input marks it acted.
    const stopped = (result = okTurn) => (pc: NonNullable<PiVoiceTurn['pcTurn']>) => {
      pc.used = { ...notepad };
      return result;
    };
    const typed = (result = okTurn) => (pc: NonNullable<PiVoiceTurn['pcTurn']>) => {
      pc.acted = true;
      return stopped(result)(pc);
    };

    await say.control(completed, 'notepad');
    now = 50_000;
    vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(async () => {
      pcTurn.getStore()!.used = { ...notepad };
      return { terminalStatus: 'refused', reply: 'Not in front.' } as never;
    });
    await say.say(VOICE_TOOL_CONTROL_WINDOWS, {}).done;
    await say.ask(stopped());
    await say.ask(stopped(failed));
    now = 100_000;
    await say.ask();
    now = followUpWindowMs + 1;
    await say.ask();

    // Confirmed input renews it, even in a turn that then failed.
    await say.control(completed, 'notepad');
    now += 100_000;
    await say.ask(typed(failed));
    now += 100_000;
    await say.ask();
    // An unconfirmed command leaves what it may have typed held.
    await say.control({ terminalStatus: 'unverified' });
    await say.ask();

    expect(say.windows).toEqual(['notepad', 'notepad', 'notepad', undefined, 'notepad', 'notepad', 'notepad']);
  });

  it('waits for Dan\'s answer to one clarification, and no repeated one holds the window for longer', async () => {
    let now = 0;
    const fx = fixture({ voiceScope: 'windows' });
    fx.host.clock = { now: () => now } as VoiceToolHost['clock'];
    const say = conversation(fx);
    const whichOne = { terminalStatus: 'ambiguous', reply: 'Which one?' };

    await say.control(completed, 'notepad');
    now = 100_000;
    await say.control(whichOne);
    now = 200_000;
    // Still within two minutes of the question, after the input itself expired.
    await say.control(whichOne);
    await say.ask();
    now = 100_000 + followUpWindowMs + 1;
    await say.ask();

    // Confirmed input earns a new wait.
    await say.control(completed, 'notepad');
    await say.control(whichOne);
    await say.ask((pc) => { pc.acted = true; return uses('notepad')(pc); });
    now += 100_000;
    await say.control(whichOne);
    now += 100_000;
    await say.ask();

    expect(say.windows).toEqual(['notepad', undefined, 'notepad', 'notepad']);
  });

  it('narrows a held window to the tab a refused call saw, without restarting its time or making a follow-up', async () => {
    let now = 0;
    const fx = fixture({ voiceScope: 'windows' });
    fx.host.clock = { now: () => now } as VoiceToolHost['clock'];
    const say = conversation(fx);
    const tab = { windowId: 'chrome', document: { tabId: 'tab-1', url: 'https://example.com/' } };

    // A confirmed open names a window and no tab, and its turn then failed.
    await say.ask((pc) => { pc.acted = true; uses('chrome')(pc); return { ...okTurn, outcome: 'failed' }; });
    now = 100_000;
    // As a refused pc_act does once its run has seen the tab.
    vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(async () => {
      pcTurn.getStore()!.used = { ...tab };
      return { terminalStatus: 'refused', reply: 'Not in front.' } as never;
    });
    await say.say(VOICE_TOOL_CONTROL_WINDOWS, {}).done;
    expect(await say.control(completed)).toBe(false);
    await say.ask();
    expect(fx.piRuns.at(-1)!.pcTurn!.target).toEqual({ ...tab, carried: true });
    now = followUpWindowMs + 1;
    await say.ask();

    expect(say.windows).toEqual([undefined, 'chrome', undefined]);
  });

  it('forgets the window when access is revoked, keeps it held after PI fails, and never gives it to another computer or session', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const say = conversation(fx);
    const revoked = { appId: 'windows-app', clientId: 'pc-1', held: () => false } as unknown as WindowsTurnOrigin;

    await say.control(completed, 'notepad');
    await say.ask(undefined, { windowsOrigin: pcOrigin('pc-2') });
    await say.ask(undefined, { sessionId: 'session-2' });
    await say.control(completed, 'notepad');
    await say.ask(undefined, { windowsOrigin: revoked });
    expect(await say.control(correction)).toBe(false);
    await say.control(completed, 'notepad');
    await say.say(VOICE_TOOL_CONTROL_WINDOWS, { windowsOrigin: revoked }).done;
    expect(await say.control(correction)).toBe(false);
    await say.control(completed, 'notepad');
    await say.ask(() => ({ ...okTurn, outcome: 'failed' }));
    expect(await say.control(correction)).toBe(false);

    expect(say.windows).toEqual([undefined, undefined, undefined, undefined, undefined, 'notepad', 'notepad']);
  });

  it('follows the window a running PI turn reached, and lets no older turn replace what came after it', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const say = conversation(fx);
    let finish!: (result: PiVoiceTurnResult) => void;
    await say.control(completed, 'notepad');

    say.pi((pc) => {
      uses('chrome')(pc);
      return new Promise((resolve) => { finish = resolve; });
    });
    const running = say.say(VOICE_TOOL_ASK_JARVIS, {});
    await vi.waitFor(() => expect(say.windows).toHaveLength(1));
    // Said while PI still works: it means where PI is now, not where the last finished command was.
    running.supersede();
    const finishFirst = finish;
    say.pi(uses('paint'));
    await say.say(VOICE_TOOL_ASK_JARVIS, {}).done;
    finishFirst({ ...okTurn, outcome: 'superseded' });
    await running.done;
    await say.control(correction);

    // Dan talking over a command's result does not undo what it did.
    let release!: (outcome: never) => void;
    vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(() => {
      pcUsedWindow.getStore()!.windowId = 'word';
      return new Promise((resolve) => { release = resolve; });
    });
    const talkedOver = say.say(VOICE_TOOL_CONTROL_WINDOWS, {});
    talkedOver.supersede();
    release(completed as never);
    await talkedOver.done;
    await say.control(correction);

    expect(say.windows).toEqual(['notepad', 'chrome', 'paint', 'word']);
  });

  describe('a request behind a busy PI turn or a slow command', () => {
    /** Starts a PI turn that stays busy until released, doing `tools` as it ends. */
    async function busy(say: ReturnType<typeof conversation>, tools: (pc: NonNullable<PiVoiceTurn['pcTurn']>) => unknown = () => {}) {
      let finish!: () => void;
      const before = say.windows.length;
      say.pi((pc) => new Promise((resolve) => { finish = () => { tools(pc); resolve(okTurn); }; }));
      const turn = say.say(VOICE_TOOL_ASK_JARVIS, {});
      await vi.waitFor(() => expect(say.windows).toHaveLength(before + 1));
      say.pi(() => okTurn);
      return async () => { finish(); await turn.done; };
    }
    const setup = () => {
      const fx = fixture({ voiceScope: 'windows' });
      return { fx, say: conversation(fx, { lane: true }) };
    };

    it('stays on the window it was said over, and leaves the newer one to the next command', async () => {
      const { say } = setup();
      await say.control(completed, 'notepad');
      const finish = await busy(say);
      const waiting = say.say(VOICE_TOOL_ASK_JARVIS, {});
      await say.control(completed, 'spotify');
      await finish();
      await waiting.done;
      await say.ask();

      expect(say.windows).toEqual(['notepad', 'notepad', 'spotify']);
    });

    it('keeps a waiting follow-up on the tab it was said over when a later command opens an app', async () => {
      const { fx, say } = setup();
      const document = { tabId: 'tab-1' };
      await say.ask((pc) => { pc.used = { document }; pc.target = { document }; pc.acted = true; return okTurn; });
      const finish = await busy(say);
      const waiting = say.say(VOICE_TOOL_ASK_JARVIS, {});
      await say.control(completed, 'spotify');
      await finish();
      await waiting.done;
      await say.ask();

      expect(fx.piRuns[2]!.pcTurn!.target).toEqual({ document, carried: true });
      expect(say.windows.at(-1)).toBe('spotify');
    });

    it.each([
      { name: 'takes the window an older turn proves while it waits', said: '', expected: 'word' },
      { name: 'keeps its window over an older turn that lands late', said: 'notepad', expected: 'notepad' },
    ])('$name', async ({ said, expected }) => {
      const { say } = setup();
      const finish = await busy(say, uses('word'));
      if (said) await say.control(completed, said);
      const waiting = say.say(VOICE_TOOL_ASK_JARVIS, {});
      await say.control(completed, 'spotify');
      await finish();
      await waiting.done;

      expect(say.windows).toEqual([undefined, expected]);
    });

    it.each([
      { name: 'takes none a quicker command opens', window: 'spotify', overtaken: true },
      { name: 'is not held back by a command that names none', window: '', overtaken: false },
    ])('with no window, $name', async ({ window, overtaken }) => {
      const { fx, say } = setup();
      const finish = await busy(say);
      const waiting = say.say(VOICE_TOOL_ASK_JARVIS, {});
      await say.control(completed, window);
      await finish();
      await waiting.done;

      expect(fx.piRuns[1]!.pcTurn?.target).toBeUndefined();
      expect(fx.piRuns[1]!.pcTurn?.overtaken?.()).toBe(overtaken);
    });

    it('keeps a handed-off utterance on its window while it waits', async () => {
      const { say } = setup();
      await say.control(completed, 'notepad');
      const finish = await busy(say);
      vi.mocked(startWindowsVoiceFastPath).mockResolvedValueOnce(compound as never);
      const handedOff = say.say(VOICE_TOOL_CONTROL_WINDOWS, {});
      await vi.waitFor(() => expect(startWindowsVoiceFastPath).toHaveBeenCalledTimes(2));
      await say.control(completed, 'spotify');
      await finish();
      await handedOff.done;

      expect(say.windows).toEqual(['notepad', 'notepad']);
    });

    it('still waits for the open it was said after once a later command has opened something else', async () => {
      const { fx, say } = setup();
      const finishBusy = await busy(say);
      const notepad = { verified: new Promise<undefined>(() => {}) };
      let finishOpen!: () => void;
      vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(() => new Promise((resolve) => {
        const turn = pcTurn.getStore()!;
        turn.opening = notepad;
        turn.onCall!();
        finishOpen = () => resolve(completed as never);
      }));
      const opening = say.say(VOICE_TOOL_CONTROL_WINDOWS, {});
      await vi.waitFor(() => expect(finishOpen).toBeDefined());
      const waiting = say.say(VOICE_TOOL_ASK_JARVIS, {});
      vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(async () => {
        pcTurn.getStore()!.opening = { verified: Promise.resolve(undefined) };
        return completed as never;
      });
      await say.say(VOICE_TOOL_CONTROL_WINDOWS, {}).done;
      await finishBusy();
      await waiting.done;
      await say.ask();

      const after = await Promise.all(fx.piRuns[1]!.pcTurn!.after!);
      expect(after).toHaveLength(1);
      expect(after[0]).toBe(notepad);
      expect(fx.piRuns[2]!.pcTurn!.after).toBeUndefined();
      finishOpen();
      await opening.done;
    });

    it('runs nothing for a cancelled wait, and gives the next command the newest window', async () => {
      const { say } = setup();
      await say.control(completed, 'notepad');
      const finish = await busy(say);
      const waiting = say.say(VOICE_TOOL_ASK_JARVIS, {});
      waiting.supersede();
      await waiting.done;
      await say.control(completed, 'spotify');
      await finish();
      await say.ask();

      expect(say.windows).toEqual(['notepad', 'spotify']);
    });

    it('does not get its window back after access was taken away', async () => {
      const { fx, say } = setup();
      await say.control(completed, 'notepad');
      const finish = await busy(say);
      const waiting = say.say(VOICE_TOOL_ASK_JARVIS, {});
      await say.say(VOICE_TOOL_CONTROL_WINDOWS, { windowsOrigin: { ...pcOrigin('pc-1'), held: () => false } }).done;
      await finish();
      await waiting.done;

      expect(fx.piRuns[1]!.pcTurn?.overtaken?.()).toBe(true);
    });

    it('keeps a slow quick command with no window out of one a later command took', async () => {
      const { say } = setup();
      const overtaken: unknown[] = [];
      let finish!: () => void;
      vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(() => new Promise((resolve) => {
        const turn = pcTurn.getStore()!;
        overtaken.push(turn.overtaken?.());
        finish = () => { overtaken.push(turn.overtaken?.()); resolve(completed as never); };
      }));
      const slow = say.say(VOICE_TOOL_CONTROL_WINDOWS, {});
      await vi.waitFor(() => expect(finish).toBeDefined());
      await say.control(completed, 'spotify');
      finish();
      await slow.done;

      expect(overtaken).toEqual([false, true]);
    });
  });

  describe.each(['control command', 'PI turn'] as const)('when an earlier %s lands late', (earlierRoute) => {
    it.each([
      { name: 'a later control command', later: 'control', expected: 'notepad' },
      { name: 'a later PI turn that used the PC', later: 'pi', expected: 'chrome' },
      { name: 'a later PI turn that proved no window', later: 'unproven', expected: undefined },
      // Nothing newer was done on the PC, so the late command is still what happened there.
      { name: 'a later PI turn without PC use', later: 'talk', expected: 'word' },
      { name: 'a stop alone', later: 'stop', expected: 'word' },
      { name: 'access being taken back', later: 'revoked', expected: undefined },
    ] as const)('keeps what $name left', async ({ later, expected }) => {
      const fx = fixture({ voiceScope: 'windows' });
      const say = conversation(fx);
      let land!: () => void;
      if (earlierRoute === 'control command') {
        vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(() => {
          Object.assign(pcUsedWindow.getStore()!, { windowId: 'word' });
          return new Promise((resolve) => { land = () => resolve(completed as never); });
        });
      } else {
        say.pi((pc) => {
          uses('word')(pc);
          return new Promise((resolve) => { land = () => resolve({ ...okTurn, outcome: 'superseded' }); });
        });
      }
      const earlier = say.say(earlierRoute === 'PI turn' ? VOICE_TOOL_ASK_JARVIS : VOICE_TOOL_CONTROL_WINDOWS, {});
      await vi.waitFor(() => expect(land).toBeDefined());
      // Dan talks over it.
      earlier.supersede();
      let finish = (): void => {};
      let running: Promise<unknown> = Promise.resolve();
      if (later === 'control') await say.control(completed, 'notepad');
      else if (later === 'revoked') {
        await say.ask(undefined, { windowsOrigin: { ...pcOrigin('pc-1'), held: () => false } });
      } else if (later !== 'stop') {
        const before = say.windows.length;
        say.pi((pc) => {
          if (later === 'pi') uses('chrome')(pc);
          if (later === 'unproven') uses()(pc);
          return new Promise((resolve) => { finish = () => resolve(okTurn); });
        });
        running = say.say(VOICE_TOOL_ASK_JARVIS, {}).done;
        await vi.waitFor(() => expect(say.windows).toHaveLength(before + 1));
      }
      land();
      await earlier.done;
      finish();
      await running;
      say.pi(() => okTurn);
      await say.ask();

      expect(say.windows.at(-1)).toBe(expected);
    });
  });

  it('keeps the window an interrupted command reports over the older one a clarification was held to', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const say = conversation(fx);
    await say.control(completed, 'notepad');
    let land!: () => void;
    vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(() => {
      Object.assign(pcUsedWindow.getStore()!, { windowId: 'paint' });
      return new Promise((resolve) => { land = () => resolve(completed as never); });
    });
    const earlier = say.say(VOICE_TOOL_CONTROL_WINDOWS, {});
    earlier.supersede();
    await say.control({ terminalStatus: 'ambiguous', reply: 'Which one?' });
    land();
    await earlier.done;
    await say.ask();

    expect(say.windows).toEqual(['paint']);
  });

  it('keeps a later control command\'s window when an earlier PI turn lands late, and lets no looking replace either', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const say = conversation(fx);
    let finish!: () => void;
    say.pi((pc) => {
      uses('chrome')(pc);
      return new Promise((resolve) => { finish = () => resolve(okTurn); });
    });
    const earlier = say.say(VOICE_TOOL_ASK_JARVIS, {});
    await vi.waitFor(() => expect(say.windows).toHaveLength(1));
    earlier.supersede();
    await say.control(completed, 'notepad');
    finish();
    await earlier.done;
    say.pi(() => okTurn);
    await say.ask();
    // A quick command that only played music names no window and leaves the held one to its own time.
    await say.control(completed);
    await say.ask();

    expect(say.windows).toEqual([undefined, 'notepad', 'notepad']);
  });

  it('keeps the window a running PI turn reached after a newer turn took its place', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const say = conversation(fx);
    let land!: () => void;
    vi.mocked(startWindowsVoiceFastPath).mockImplementationOnce(() => {
      Object.assign(pcUsedWindow.getStore()!, { windowId: 'word' });
      return new Promise((resolve) => { land = () => resolve(completed as never); });
    });
    const oldest = say.say(VOICE_TOOL_CONTROL_WINDOWS, {});
    oldest.supersede();
    say.pi((pc) => { uses('chrome')(pc); return new Promise(() => {}); });
    say.say(VOICE_TOOL_ASK_JARVIS, {});
    await vi.waitFor(() => expect(say.windows).toHaveLength(1));
    say.pi(() => okTurn);
    await say.ask();
    land();
    await oldest.done;
    await say.ask();

    expect(say.windows).toEqual([undefined, 'chrome', 'chrome']);
  });

  it('holds a handed-off request that a later command overtook to the window it was said over', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const say = conversation(fx);
    await say.control(completed, 'notepad');
    let ready!: () => void;
    fx.host.refreshProactiveContext = () => new Promise((resolve) => { ready = () => resolve(undefined); });
    const handedOff = say.control(compound);
    await vi.waitFor(() => expect(ready).toBeDefined());
    fx.host.refreshProactiveContext = () => Promise.resolve(undefined);
    await say.control(completed, 'paint');
    ready();
    await handedOff;
    await say.ask();

    expect(say.windows).toEqual(['notepad', 'paint']);
  });

  it('keeps a handed-off request off the window a later, still running PI turn has reached', async () => {
    const fx = fixture({ voiceScope: 'windows' });
    const say = conversation(fx);
    await say.control(completed, 'notepad');
    let ready!: () => void;
    fx.host.refreshProactiveContext = () => new Promise((resolve) => { ready = () => resolve(undefined); });
    const handedOff = say.control(compound);
    await vi.waitFor(() => expect(ready).toBeDefined());
    fx.host.refreshProactiveContext = () => Promise.resolve(undefined);
    let finish!: () => void;
    say.pi((pc) => {
      uses('chrome')(pc);
      return new Promise((resolve) => { finish = () => resolve(okTurn); });
    });
    const later = say.say(VOICE_TOOL_ASK_JARVIS, {}).done;
    await vi.waitFor(() => expect(say.windows).toHaveLength(1));
    say.pi(() => okTurn);
    ready();
    await handedOff;
    finish();
    await later;
    await say.ask();

    expect(say.windows).toEqual(['notepad', 'notepad', 'chrome']);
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

  it('withdraws an iPhone caption when Stop arrives during turn preparation', async () => {
    const fx = fixture();
    const clock = createVirtualClock();
    const vision = new IphoneVoiceVision({
      clock, ownerObjectId: 'owner-1', getSessionId: () => '91', sendClient: () => {},
      captioner: { captionFrame: async () => { throw new Error('Already captioned'); } },
    });
    const turnId = 'input_a';
    vision.receive({ type: 'jarvis.screen.state', shareId: 'one' });
    vision.beginScreenTurn(turnId);
    const executor = createVoiceToolExecutor({
      ...fx.host, iphoneVision: vision,
      voiceConversationMessageIds: async () => {
        // The wait has started, but is not blocking conversation preparation.
        expect(clock.nextDeadline()).toBeDefined();
        vision.receive({
          type: 'jarvis.screen.context', itemId: turnId, source: 'screen', shareId: 'one',
          description: 'Old window', capturedAt: new Date().toISOString(),
        });
        expect(clock.nextDeadline()).toBeUndefined();
        vision.receive({ type: 'jarvis.screen.state' });
        return [];
      },
    });
    await executor.execute(run(fx, request({ turnId })).run);
    expect(fx.piRuns).toHaveLength(1);
    expect(fx.piRuns[0]?.visualContext).toBeUndefined();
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
