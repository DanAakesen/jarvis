import { afterEach, describe, expect, it } from 'vitest';
import { defaultRoleModels, isCompatibleVoiceDeployment, realtimeVoiceModels } from '../core/model-catalog.js';
import { FAKE_API_KEY, FAKE_API_KEY_HEADER, manualClock, startFakeFoundry, strictSessionProblem, until, type FakeFoundryService, type ManualClock } from './live-foundry-fake.testkit.js';
import { closeLiveSession, createLiveFoundryTrialPorts } from './live-foundry-trial.js';
import { createLiveTrialSessionConfig, LIVE_TRIAL_IDENTITY, type LiveTrialConfigInput } from './live-trial-config.js';
import { GPT_REALTIME_DEPLOYMENT, buildRealtimeTools } from './realtime-protocol.js';
import { createLiveTransport, PROPOSED_LIVE_BOUNDS, type LiveLifecycleEvent, type LiveOrphanOutcome, type LiveSidebandPort, type LiveTransport } from './live-webrtc.js';
import type { VoiceToolExecutor } from './tool-contract.js';

/*
 * The GPT-Live 1.2 trial session config and what an owner-initiated test needs to enter, run and end a session, offline. The
 * names below are made up: the real deployment names belong to the deployment owner, and nothing here calls a service, spends
 * money or reaches a network beyond the loopback fake, which refuses a `session` the documentation does not allow.
 */
type Frame = Record<string, unknown>;

const ASK = { type: 'function', name: 'ask_jarvis', description: 'Ask Jarvis.', parameters: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] } } as const;
const NAVIGATE = { type: 'function', name: 'navigate_jarvis_ui' } as const;

const validInput = (): LiveTrialConfigInput => ({
  liveDeployment: 'trial-live-deployment',
  instructions: 'host live instructions',
  backend: { deployment: 'trial-backend-deployment', instructions: 'host backend instructions', tools: [ASK, NAVIGATE] },
});
interface Draft { liveDeployment?: unknown; instructions?: unknown; voice?: unknown; backend: { deployment?: unknown; instructions?: unknown; tools?: unknown; reasoningEffort?: unknown; verbosity?: unknown } }
const withInput = (change: (input: Draft) => void): LiveTrialConfigInput => {
  const input = validInput() as unknown as Draft;
  change(input);
  return input as unknown as LiveTrialConfigInput;
};

describe('GPT-Live 1.2 trial session config', () => {
  it('lays the injected values out as exactly the documented body, with no Jarvis field and nothing invented', () => {
    const body = createLiveTrialSessionConfig(validInput())();
    expect(body).toEqual({
      model: 'trial-live-deployment',
      instructions: 'host live instructions',
      delegation: {
        type: 'responses',
        responses: {
          model: 'trial-backend-deployment',
          instructions: 'host backend instructions',
          tools: [ASK, NAVIGATE],
          tool_choice: 'auto',
          parallel_tool_calls: true,
        },
      },
    });
    expect(Object.keys(body)).toEqual(['model', 'instructions', 'delegation']);
    expect(strictSessionProblem(body as Record<string, unknown>)).toBeUndefined();
    // The verified identity is a label: the wire carries the deployment name the owner chose, never the version or the region.
    expect(LIVE_TRIAL_IDENTITY).toEqual({ model: 'gpt-live-1.2', version: '2026-12-18', region: 'swedencentral' });
    expect(JSON.stringify(body)).not.toMatch(/2026-12-18|swedencentral/u);
  });

  it('ignores the call grant, gives every session its own copy, and is not changed by the host object afterwards', () => {
    const parameters: Record<string, unknown> = { type: 'object' };
    const input = withInput(draft => { draft.backend.tools = [{ type: 'function', name: 'ask_jarvis', parameters }]; });
    const build = createLiveTrialSessionConfig(input);
    const first = build() as { delegation: { responses: { tools: Array<{ parameters: Record<string, unknown> }> } } };
    first.delegation.responses.tools[0]!.parameters.changed = true;
    parameters.late = 'edit';
    expect(build()).toEqual({
      model: 'trial-live-deployment',
      instructions: 'host live instructions',
      delegation: {
        type: 'responses',
        responses: { model: 'trial-backend-deployment', instructions: 'host backend instructions', tools: [{ type: 'function', name: 'ask_jarvis', parameters: { type: 'object' } }], tool_choice: 'auto', parallel_tool_calls: true },
      },
    });
    expect((build as (grant?: unknown) => unknown)({ origin: 'windows', jarvisSessionId: 'x' })).toEqual(build());
  });

  it.each<[string, (input: Draft) => void, string]>([
    ['the production Realtime deployment as the Live deployment', input => { input.liveDeployment = GPT_REALTIME_DEPLOYMENT; }, 'live_trial_live_deployment_is_production_realtime'],
    ['the production Realtime deployment as the backend deployment', input => { input.backend.deployment = GPT_REALTIME_DEPLOYMENT; }, 'live_trial_backend_deployment_is_production_realtime'],
    ['a missing Live deployment', input => { delete input.liveDeployment; }, 'live_trial_live_deployment_invalid'],
    ['a Live deployment with a space', input => { input.liveDeployment = 'gpt live'; }, 'live_trial_live_deployment_invalid'],
    ['a Live deployment name over 64 characters', input => { input.liveDeployment = 'a'.repeat(65); }, 'live_trial_live_deployment_invalid'],
    ['a backend deployment that is empty', input => { input.backend.deployment = ''; }, 'live_trial_backend_deployment_invalid'],
    ['blank Live instructions', input => { input.instructions = '   '; }, 'live_trial_instructions_invalid'],
    ['blank backend instructions', input => { input.backend.instructions = ''; }, 'live_trial_backend_instructions_invalid'],
    ['a hosted tool, which runs outside the Voice execution boundary', input => { input.backend.tools = [{ type: 'web_search' }]; }, 'live_trial_tool_not_function'],
    ['a tool field the service does not document', input => { input.backend.tools = [{ type: 'function', name: 'ask_jarvis', strict: true }]; }, 'live_trial_tool_field_unknown'],
    ['a tool name with a space', input => { input.backend.tools = [{ type: 'function', name: 'ask jarvis' }]; }, 'live_trial_tool_name_invalid'],
    ['two tools with one name', input => { input.backend.tools = [ASK, ASK]; }, 'live_trial_tool_name_duplicate'],
    ['tools that are not a list', input => { input.backend.tools = { ask_jarvis: ASK }; }, 'live_trial_tools_invalid'],
    ['tool parameters that are not an object', input => { input.backend.tools = [{ type: 'function', name: 'ask_jarvis', parameters: 'x' }]; }, 'live_trial_tool_parameters_invalid'],
  ])('refuses %s before any session is made', (_name, change, code) => {
    expect(() => createLiveTrialSessionConfig(withInput(change))).toThrow(new Error(code));
  });

  it('carries only the chosen voice, reasoning effort and verbosity, and refuses a value outside the lists', () => {
    const chosen = createLiveTrialSessionConfig(withInput(draft => {
      draft.voice = 'marin';
      draft.backend.reasoningEffort = 'high';
      draft.backend.verbosity = 'low';
    }))() as { audio: unknown; delegation: { responses: Record<string, unknown> } };
    expect(chosen.audio).toEqual({ output: { voice: 'marin' } });
    expect(chosen.delegation.responses).toMatchObject({ reasoning: { effort: 'high' }, text: { verbosity: 'low' } });
    expect(strictSessionProblem(chosen as unknown as Record<string, unknown>)).toBeUndefined();

    expect(() => createLiveTrialSessionConfig(withInput(draft => { draft.voice = 'cedar'; }))).toThrow('live_trial_voice_invalid');
    expect(() => createLiveTrialSessionConfig(withInput(draft => { draft.backend.reasoningEffort = 'extreme'; }))).toThrow('live_trial_reasoning_effort_invalid');
    expect(() => createLiveTrialSessionConfig(withInput(draft => { draft.backend.verbosity = 'loud'; }))).toThrow('live_trial_verbosity_invalid');
  });

  it('never repeats an instruction in an error, and takes the Live model id as a deployment name like any other name', () => {
    try {
      createLiveTrialSessionConfig(withInput(input => { input.liveDeployment = 'bad name'; input.instructions = 'SECRET-INSTRUCTION-TEXT'; }));
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain('SECRET-INSTRUCTION-TEXT');
    }
    expect(createLiveTrialSessionConfig(withInput(input => { input.liveDeployment = LIVE_TRIAL_IDENTITY.model; }))()).toMatchObject({ model: 'gpt-live-1.2' });
  });

  it('leaves the production Realtime selection as it was: Live cannot become the Voice role by settings', () => {
    expect(defaultRoleModels.voice).toBe(GPT_REALTIME_DEPLOYMENT);
    expect(realtimeVoiceModels).toEqual([GPT_REALTIME_DEPLOYMENT]);
    expect(isCompatibleVoiceDeployment({ name: LIVE_TRIAL_IDENTITY.model, model: LIVE_TRIAL_IDENTITY.model, capabilities: ['realtime'] })).toBe(false);
    expect(isCompatibleVoiceDeployment({ name: GPT_REALTIME_DEPLOYMENT, model: GPT_REALTIME_DEPLOYMENT, capabilities: ['realtime'] })).toBe(true);
  });

  it('carries the registered Voice functions exactly as Realtime registers them, for the surface that has them, and nothing else', () => {
    const configFor = (flags: Parameters<typeof buildRealtimeTools>[0]) => {
      const tools = buildRealtimeTools(flags);
      const body = createLiveTrialSessionConfig(withInput(input => { input.backend.tools = tools; }))() as { delegation: { responses: { tools: unknown[] } } };
      expect(strictSessionProblem(body as unknown as Record<string, unknown>)).toBeUndefined();
      return { tools, sent: body.delegation.responses.tools };
    };
    const windows = configFor({ windowsControlAvailable: true, uiNavigationAvailable: true });
    expect(windows.sent.map(tool => (tool as { name: string }).name)).toEqual(['ask_jarvis', 'control_windows', 'navigate_jarvis_ui']);
    expect(windows.sent).toEqual(windows.tools);
    // A surface without a Windows or in-app control function is not offered one it cannot run.
    expect(configFor({}).sent.map(tool => (tool as { name: string }).name)).toEqual(['ask_jarvis']);
    expect(configFor({ uiNavigationAvailable: true }).sent.map(tool => (tool as { name: string }).name)).toEqual(['ask_jarvis', 'navigate_jarvis_ui']);
  });
});

const sdp = `${['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel'].join('\r\n')}\r\n`;
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

interface Rig {
  readonly service: FakeFoundryService;
  readonly transport: LiveTransport;
  readonly sideband: LiveSidebandPort;
  readonly clock: ManualClock;
  readonly lifecycle: LiveLifecycleEvent[];
  readonly orphans: string[];
  readonly settledOrphans: Array<{ sessionId: string; outcome: LiveOrphanOutcome }>;
  readonly toDevice: Frame[];
  attachesSettled(): number;
  sent(sessionId: string): string[];
  hangup(): Frame;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

// `closeOrphans` wires the host's own close of an orphan to the same sideband the broker uses, as the entry owner would, retried on the
// broker's own reattach delays unless `retryDelaysMs` says otherwise.
async function createRig(
  sessionConfig: () => Record<string, unknown>,
  options: { readonly closeOrphans?: boolean; readonly retryDelaysMs?: readonly number[] } = {},
): Promise<Rig> {
  const service = await startFakeFoundry();
  const ports = createLiveFoundryTrialPorts({ baseUrl: service.baseUrl, credential: () => ({ [FAKE_API_KEY_HEADER]: FAKE_API_KEY }) });
  const clock = manualClock();
  const lifecycle: LiveLifecycleEvent[] = [];
  const orphans: string[] = [];
  const settledOrphans: Array<{ sessionId: string; outcome: LiveOrphanOutcome }> = [];
  const toDevice: Frame[] = [];
  let attachesSettled = 0;
  const sideband: LiveSidebandPort = {
    attach: async (sessionId, handlers, signal) => {
      try { return await ports.sideband.attach(sessionId, handlers, signal); } finally { attachesSettled += 1; }
    },
  };
  const executor: VoiceToolExecutor = { execute: () => Promise.reject(new Error('no tool runs in this test')) };
  const transport = createLiveTransport({
    grant: { jarvisSessionId: 'js-1', grantId: 'grant-1', origin: 'windows', deviceInstanceId: 'device-1', video: [] },
    session: ports.session,
    sideband,
    clock,
    bounds: PROPOSED_LIVE_BOUNDS,
    sessionConfig,
    client: frame => { toDevice.push(JSON.parse(JSON.stringify(frame)) as Frame); },
    executor,
    resolveOwnerWords: call => ({
      kind: 'final',
      words: { turnId: `turn-${call.identity.callId}`, text: 'words of Dan', messageId: `message-${call.identity.callId}`, sessionId: 'session-1', carPlay: false, typed: false },
    }),
    onLifecycle: event => { lifecycle.push(event); },
    onOrphan: id => { orphans.push(id); },
    ...(options.closeOrphans
      ? {
        closeOrphan: (sessionId: string) => closeLiveSession(sideband, sessionId, {
          clock,
          attachMs: PROPOSED_LIVE_BOUNDS.attachMs,
          closeMs: PROPOSED_LIVE_BOUNDS.closeMs,
          retryDelaysMs: options.retryDelaysMs ?? PROPOSED_LIVE_BOUNDS.reattachDelaysMs,
        }),
        onOrphanSettled: (sessionId: string, outcome: LiveOrphanOutcome) => { settledOrphans.push({ sessionId, outcome }); },
      }
      : {}),
  });
  cleanups.push(async () => {
    transport.close();
    await service.stop();
  });
  return {
    service,
    transport,
    sideband,
    clock,
    lifecycle,
    orphans,
    settledOrphans,
    toDevice,
    attachesSettled: () => attachesSettled,
    sent: sessionId => service.received(sessionId).map(frame => String(frame.type)),
    hangup: () => ({ type: 'jarvis.live.hangup', jarvisSessionId: 'js-1', grantId: 'grant-1', epoch: transport.snapshot().epoch ?? 0, requestId: 'req-hangup' }),
  };
}

describe('GPT-Live 1.2 trial: enter, run and end, offline over real loopback sockets', () => {
  it('enters with exactly the documented body, which the strict service accepts, and a body with a Jarvis field is refused', async () => {
    const entered = await createRig(createLiveTrialSessionConfig(validInput()));
    expect(await entered.transport.connect({ sdp })).toMatchObject({ status: 'ready', epoch: 1 });
    expect(entered.service.invalidSessions).toEqual([]);
    expect(entered.service.creates.map(create => create.session)).toEqual([createLiveTrialSessionConfig(validInput())()]);

    // The shape the broker tests used before the fake was strict: an `origin` the service does not know.
    const legacy = await createRig(() => ({ model: 'trial-live-deployment', instructions: 'host live instructions', origin: 'windows' }));
    expect(await legacy.transport.connect({ sdp })).toEqual({ status: 'fallback', reason: 'create_failed' });
    expect(legacy.service.invalidSessions).toEqual(['unknown_field:origin']);
    expect(legacy.service.sessionIds()).toEqual([]);
    expect(legacy.orphans).toEqual([]);
  });

  it('on a hangup asks Foundry to close, keeps the link for the final usage, and leaves no open link or timer', async () => {
    const rig = await createRig(createLiveTrialSessionConfig(validInput()));
    await rig.transport.connect({ sdp });
    const id = rig.service.sessionIds()[0]!;
    expect(rig.transport.fromClient(rig.hangup())).toMatchObject({ status: 'applied' });
    await until(() => rig.sent(id).includes('session.close'), 'session.close at Foundry');
    expect(rig.service.attached(id)).toBe(true);
    rig.service.closeSession(id, 'close_requested', { input_tokens: 9 });
    await until(() => !rig.service.attached(id), 'the sideband to close');
    expect(rig.lifecycle.find(event => event.kind === 'ended')).toMatchObject({ reason: 'hangup', closeSent: true });
    expect(rig.lifecycle.find(event => event.kind === 'usage')).toMatchObject({ closeReason: 'close_requested', usage: { input_tokens: 9 } });
    expect(rig.toDevice.filter(frame => frame.type === 'jarvis.live.session.ended')).toMatchObject([{ reason: 'hangup', reconnectable: false }]);
    expect(rig.orphans).toEqual([]);
    expect(rig.clock.pending()).toBe(0);
  });

  it('on a closed transport asks Foundry to close too, and stops waiting for a service that stays silent at the close deadline', async () => {
    const rig = await createRig(createLiveTrialSessionConfig(validInput()));
    await rig.transport.connect({ sdp });
    const id = rig.service.sessionIds()[0]!;
    rig.transport.close();
    await until(() => rig.sent(id).includes('session.close'), 'session.close at Foundry');
    expect(rig.lifecycle.find(event => event.kind === 'ended')).toMatchObject({ reason: 'transport_closed', closeSent: true });
    expect(rig.service.attached(id)).toBe(true);
    rig.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs);
    await until(() => !rig.service.attached(id), 'the sideband to close at its deadline');
    // A close Foundry never confirmed is not a closed session: it is reported, so the host can close it from a new attach.
    expect(rig.orphans).toEqual([id]);
  });

  it('closes an orphan from a new attach through the broker, and calls it closed only when the service says so', async () => {
    const rig = await createRig(createLiveTrialSessionConfig(validInput()), { closeOrphans: true });
    await rig.transport.connect({ sdp });
    const id = rig.service.sessionIds()[0]!;
    rig.transport.close();
    await until(() => rig.sent(id).includes('session.close'), 'session.close at Foundry');
    rig.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs);
    await until(() => rig.sent(id).filter(type => type === 'session.close').length === 2, 'the host close from a new attach');
    expect(rig.orphans).toEqual([id]);
    expect(rig.transport.snapshot().orphanCloses).toEqual([{ sessionId: id, status: 'closing' }]);
    expect(rig.settledOrphans).toEqual([]);

    rig.service.closeSession(id, 'close_requested', { input_tokens: 5 });
    await rig.transport.settled();
    expect(rig.settledOrphans).toEqual([{ sessionId: id, outcome: { status: 'closed', reason: 'close_requested', usage: { input_tokens: 5 }, attempts: 1 } }]);
    expect(rig.transport.snapshot().orphanCloses).toEqual([{ sessionId: id, status: 'closed', reason: 'close_requested', usage: { input_tokens: 5 }, attempts: 1 }]);
    await until(() => !rig.service.attached(id), 'the host link to close');
    expect(rig.clock.pending()).toBe(0);
  });

  // The first real call: the hangup landed while the sideband was down, so the transport had no link to send `session.close` on and
  // handed the session to the host's closer at once. That closer used to try one attach and give up.
  it.each<[string, readonly number[], object]>([
    ['retried on the broker\'s reattach delays, closes the session from the second attach', PROPOSED_LIVE_BOUNDS.reattachDelaysMs, { status: 'closed', reason: 'close_requested', usage: {}, attempts: 2 }],
    ['not retried (the earlier behaviour), leaves the session unconfirmed after one refused attach', [], { status: 'unconfirmed', why: 'attach_rejected', httpStatus: 503, stage: 'upgrade', tokenMs: 0, attempts: 1 }],
  ])('a hangup that lands while the sideband is down, with the host close %s', async (_name, retryDelaysMs, expected) => {
    const rig = await createRig(createLiveTrialSessionConfig(validInput()), { closeOrphans: true, retryDelaysMs });
    await rig.transport.connect({ sdp });
    const id = rig.service.sessionIds()[0]!;
    rig.service.dropSideband(id);
    await until(() => rig.transport.snapshot().phase === 'degraded', 'the broker to see the drop');
    // The service refuses the next attach, as it did the first time the host tried.
    rig.service.failNextAttach(503);
    const settledBefore = rig.attachesSettled();
    expect(rig.transport.fromClient(rig.hangup())).toMatchObject({ status: 'applied' });
    expect(rig.lifecycle.find(event => event.kind === 'ended')).toMatchObject({ reason: 'hangup', closeSent: false });
    expect(rig.orphans).toEqual([id]);
    expect(rig.sent(id)).not.toContain('session.close');
    if (retryDelaysMs.length > 0) {
      await until(() => rig.attachesSettled() === settledBefore + 1, 'the refused first attach');
      await until(() => rig.clock.pending() === 1, 'the wait before the second attach');
      rig.clock.advance(retryDelaysMs[0]!);
      await until(() => rig.sent(id).includes('session.close'), 'session.close from the retried host attach');
      rig.service.closeSession(id, 'close_requested');
    }
    await rig.transport.settled();
    expect(rig.settledOrphans).toEqual([{ sessionId: id, outcome: expected }]);
    await until(() => !rig.service.attached(id), 'the host link to close');
    expect(rig.clock.pending()).toBe(0);
  });

  it('keeps an orphan unconfirmed when the host close gets no confirmation on any attempt, instead of calling it closed', async () => {
    const rig = await createRig(createLiveTrialSessionConfig(validInput()), { closeOrphans: true });
    await rig.transport.connect({ sdp });
    const id = rig.service.sessionIds()[0]!;
    const closes = () => rig.sent(id).filter(type => type === 'session.close').length;
    rig.transport.close();
    await until(() => closes() === 1, 'session.close at Foundry');
    rig.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs);
    for (const [index, delay] of PROPOSED_LIVE_BOUNDS.reattachDelaysMs.entries()) {
      await until(() => closes() === 2 + index, 'the host close from a new attach');
      rig.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs);
      await until(() => rig.clock.pending() === 1, 'the wait before the next attach');
      rig.clock.advance(delay);
    }
    await until(() => closes() === 2 + PROPOSED_LIVE_BOUNDS.reattachDelaysMs.length, 'the last host close');
    rig.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs);
    await rig.transport.settled();
    const unconfirmed = { status: 'unconfirmed', why: 'no_confirmation', attempts: 1 + PROPOSED_LIVE_BOUNDS.reattachDelaysMs.length };
    expect(rig.settledOrphans).toEqual([{ sessionId: id, outcome: unconfirmed }]);
    expect(rig.transport.snapshot().orphanCloses).toEqual([{ sessionId: id, ...unconfirmed }]);
    expect(rig.clock.pending()).toBe(0);
  });

  it('when the sideband never returns, ends without a close, reports the session, and the host closes it from a new attach', async () => {
    const rig = await createRig(createLiveTrialSessionConfig(validInput()));
    await rig.transport.connect({ sdp });
    const id = rig.service.sessionIds()[0]!;
    rig.service.dropSideband(id);
    await until(() => rig.transport.snapshot().phase === 'degraded', 'the broker to see the drop');
    const settledBefore = rig.attachesSettled();
    for (const [index, delay] of PROPOSED_LIVE_BOUNDS.reattachDelaysMs.entries()) {
      rig.service.failNextAttach(503);
      rig.clock.advance(delay);
      await until(() => rig.attachesSettled() === settledBefore + index + 1, 'a refused re-attach');
      await settle();
    }
    expect(rig.lifecycle.find(event => event.kind === 'ended')).toMatchObject({ reason: 'sideband_lost', closeSent: false });
    expect(rig.lifecycle.filter(event => event.kind === 'reattach_failed')).toEqual(PROPOSED_LIVE_BOUNDS.reattachDelaysMs.map((_delay, index) => (
      { kind: 'reattach_failed', epoch: 1, attempt: index + 1, why: 'attach_rejected', httpStatus: 503, stage: 'upgrade', tokenMs: 0 })));
    expect(rig.orphans).toEqual([id]);
    expect(rig.sent(id)).not.toContain('session.close');

    const closing = closeLiveSession(rig.sideband, id, { clock: rig.clock, attachMs: PROPOSED_LIVE_BOUNDS.attachMs, closeMs: PROPOSED_LIVE_BOUNDS.closeMs });
    await until(() => rig.sent(id).includes('session.close'), 'session.close from the host');
    rig.service.closeSession(id, 'close_requested', { input_tokens: 12 });
    expect(await closing).toEqual({ status: 'closed', reason: 'close_requested', usage: { input_tokens: 12 }, attempts: 1 });
    await until(() => !rig.service.attached(id), 'the host link to close');
    expect(rig.clock.pending()).toBe(0);
  });

  it.each<[string, 'attach_rejected' | 'no_confirmation' | 'link_lost']>([
    ['a session that cannot be attached', 'attach_rejected'],
    ['a service that never confirms the close', 'no_confirmation'],
    ['a link that drops before the confirmation', 'link_lost'],
  ])('reports %s as unconfirmed, never as closed', async (_name, why) => {
    const rig = await createRig(createLiveTrialSessionConfig(validInput()));
    const { sessionId } = await createLiveFoundryTrialPorts({ baseUrl: rig.service.baseUrl, credential: () => ({ [FAKE_API_KEY_HEADER]: FAKE_API_KEY }) })
      .session.create({ session: createLiveTrialSessionConfig(validInput())(), sdpOffer: sdp }, new AbortController().signal);
    const bounds = { clock: rig.clock, attachMs: PROPOSED_LIVE_BOUNDS.attachMs, closeMs: PROPOSED_LIVE_BOUNDS.closeMs };
    if (why === 'attach_rejected') rig.service.failNextAttach(503);
    const closing = closeLiveSession(rig.sideband, sessionId, bounds);
    if (why !== 'attach_rejected') {
      await until(() => rig.sent(sessionId).includes('session.close'), 'session.close from the host');
      if (why === 'no_confirmation') rig.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs);
      else rig.service.dropSideband(sessionId);
    }
    expect(await closing).toEqual({ status: 'unconfirmed', why, attempts: 1, ...(why === 'attach_rejected' ? { httpStatus: 503, stage: 'upgrade', tokenMs: 0 } : {}) });
    await until(() => !rig.service.attached(sessionId), 'the host link to close');
    expect(rig.clock.pending()).toBe(0);
  });

  it('keeps a session unconfirmed, never closed, when every retried attach is refused, and sends no close', async () => {
    const rig = await createRig(createLiveTrialSessionConfig(validInput()));
    const { sessionId } = await createLiveFoundryTrialPorts({ baseUrl: rig.service.baseUrl, credential: () => ({ [FAKE_API_KEY_HEADER]: FAKE_API_KEY }) })
      .session.create({ session: createLiveTrialSessionConfig(validInput())(), sdpOffer: sdp }, new AbortController().signal);
    const delays = PROPOSED_LIVE_BOUNDS.reattachDelaysMs;
    const attempts: Array<[number, string]> = [];
    for (let attempt = 0; attempt <= delays.length; attempt += 1) rig.service.failNextAttach(attempt === delays.length ? 404 : 503);
    const closing = closeLiveSession(rig.sideband, sessionId, {
      clock: rig.clock,
      attachMs: PROPOSED_LIVE_BOUNDS.attachMs,
      closeMs: PROPOSED_LIVE_BOUNDS.closeMs,
      retryDelaysMs: delays,
      onAttempt: (attempt, result) => { attempts.push([attempt, result.status === 'closed' ? 'closed' : `${result.why}:${result.httpStatus}`]); },
    });
    for (const [index, delay] of delays.entries()) {
      await until(() => attempts.length === index + 1 && rig.clock.pending() === 1, 'the wait before the next attach');
      rig.clock.advance(delay);
    }
    // The last refusal is the one reported, with the number of attempts made.
    expect(await closing).toEqual({ status: 'unconfirmed', why: 'attach_rejected', httpStatus: 404, stage: 'upgrade', tokenMs: 0, attempts: delays.length + 1 });
    expect(attempts).toEqual([[1, 'attach_rejected:503'], [2, 'attach_rejected:503'], [3, 'attach_rejected:503'], [4, 'attach_rejected:404']]);
    expect(rig.sent(sessionId)).toEqual([]);
    expect(rig.clock.pending()).toBe(0);
  });

  it('tells a silent attach from a failed one, and never calls either closed', async () => {
    const clock = manualClock();
    const script: Array<'hang' | 'fail'> = ['hang', 'fail', 'hang'];
    const attached: string[] = [];
    const sideband: LiveSidebandPort = {
      attach: (sessionId, _handlers, signal) => new Promise((_resolve, reject) => {
        attached.push(sessionId);
        if (script.shift() === 'fail') reject(new Error('live_sideband_unavailable'));
        else signal.addEventListener('abort', () => reject(new Error('live_sideband_aborted')), { once: true });
      }),
    };
    const whys: string[] = [];
    const closing = closeLiveSession(sideband, 'fs-1', {
      clock,
      attachMs: PROPOSED_LIVE_BOUNDS.attachMs,
      closeMs: PROPOSED_LIVE_BOUNDS.closeMs,
      retryDelaysMs: [250, 1000],
      onAttempt: (_attempt, result) => { whys.push(result.status === 'closed' ? 'closed' : result.why); },
    });
    clock.advance(PROPOSED_LIVE_BOUNDS.attachMs);
    await settle();
    clock.advance(250);
    await settle();
    clock.advance(1000);
    await settle();
    clock.advance(PROPOSED_LIVE_BOUNDS.attachMs);
    expect(await closing).toEqual({ status: 'unconfirmed', why: 'attach_timeout', attempts: 3 });
    expect(whys).toEqual(['attach_timeout', 'attach_error', 'attach_timeout']);
    expect(attached).toEqual(['fs-1', 'fs-1', 'fs-1']);
    expect(clock.pending()).toBe(0);
  });
});
