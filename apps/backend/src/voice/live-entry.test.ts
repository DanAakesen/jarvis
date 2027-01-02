import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { buildApp } from '../app.js';
import { createPiAuth } from '../auth/pi-credential.js';
import { AuthenticationDenied, type TokenVerifier } from '../auth/verify.js';
import { OwnerSessionService } from '../auth/session/service.js';
import { ownerSessionTokenPrefix } from '../auth/session/token.js';
import { loadConfig } from '../config.js';
import { registerUsageRoutes, type UsageStore } from '../core/usage.js';
import { defaultSettings, type SettingsStore } from '../core/settings.js';
import { workspaceCommandTool } from '../core/workspace-commands.js';
import type { DesktopPcFrame } from '../core/desktop-pc.js';
import { createPcModule, pcTurn, type PcTurn } from '../pc/pc-tools.js';
import type { PcActDecision, PcActPlanner } from '../pc/pc-act.js';
import type { PcPointModel } from '../pc/vision-act.js';
import { FakePc } from '../pi/conformance/groups/pc-fake.testkit.js';
import { coreModule } from '../core/index.js';
import {
  ConversationSubmissionConflictError,
  ConversationSubmissionJoinError,
  ConversationSubmissionReceivedError,
  type ConversationMessage,
  type ConversationSession,
  type ConversationStore,
} from '../core/conversation-store.js';
import { decideSubmission, decideTypedAnswer, decideUndispatched, typedAnswerSourceItemId, type SubmissionReceipt } from '../core/conversation-submissions.js';
import { saveTypedAnswer, saveVoicePress, voicePressContext } from '../core/voice-press.js';
import { registerNowRoutes } from '../core/now.js';
import { createBrowserAgent, createBrowserAgentModule } from '../core/browser-agent.js';
import type { ReflexClassifier } from '../core/reflex.js';
import { registerWindowsBrowserReceipt, type WindowsBrowserFrame } from '../core/windows-browser.js';
import { windowsOriginForMessage, isWindowsScopeUnboundForMessage, toolCancel, type WindowsTurnOrigin } from '../core/windows-origin.js';
import { createLogger } from '../logging.js';
import { PiGatewayError } from '../pi/errors.js';
import type { BriefingTurn } from '../home/briefing.js';
import { createLiveEntryModule, LIVE_ENTRY_MAX_SDP_CHARS, type LiveEntryBindContext, type LiveHomeBriefingPort, type LiveWindowsOriginPort } from './live-entry.js';
import { applyLiveObservation, summarizeLiveUsage, type LiveCallObservation, type LiveCallRow } from '../core/live-usage.js';
import { connectLiveDevice, type LiveDevice } from './live-entry-client.testkit.js';
import { speechEvidence, type TypedHistoryMessage } from './live-typed-client.testkit.js';
import { liveTypedReplyAloud } from './live-typed-input.js';
import type { LiveDeviceStoppedReport, LiveStopLinkFactory } from './live-device-stop.js';
import { FAKE_API_KEY, FAKE_API_KEY_HEADER, startFakeFoundry, until, type FakeFoundryService } from './live-foundry-fake.testkit.js';
import { createLiveFoundryTrialPorts } from './live-foundry-trial.js';
import { createLiveShareDiagnostics } from './live-share-diagnostics.js';
import { registerVoiceSettingsRoutes, VOICE_SETTINGS_STORAGE_KEY } from './settings.js';
import { createArmModelCatalogueReader } from '../core/model-catalog.js';
import { createLiveSpokenReplies, LIVE_HEARD_QUIET_MS, LIVE_SPEECH_QUIET_MS, LIVE_SPEECH_VOICING_MS } from './live-spoken-replies.js';
import { createLiveSpokenWords, LIVE_STOP_CLOSED_MS, LIVE_STOP_OPEN_MS } from './live-spoken-words.js';
import { createLiveTrialModule, LIVE_LANGUAGE_CONTINUITY_INSTRUCTION, liveTrialBaseUrl } from './live-entry-trial.js';
import { createLiveSharedView, LIVE_TOOL_REPORT_OBSERVATION, LIVE_TOOL_WATCH_FOR_CHANGE, VISUAL_JUDGE_CHOICE } from './live-shared-view.js';
import { createLiveTrialSessionConfig, type LiveTrialFunctionTool } from './live-trial-config.js';
import { PROPOSED_LIVE_BOUNDS, type LiveClock, type LiveEffectOutcome, type LiveLifecycleEvent } from './live-webrtc.js';
import { LIVE_INTERRUPTED_NOT_STARTED, LIVE_INTERRUPTED_STARTED } from './live-interrupted.js';
import { createPiVoiceTurns, type PiVoiceAgent, type PiVoiceTurns } from './pi-voice.js';
import { buildRealtimeInstructions, buildRealtimeTools, GPT_REALTIME_DEPLOYMENT } from './realtime-protocol.js';
import { createVoiceRelayModule, VOICE_SUBPROTOCOL } from './relay.js';
import { voiceToolIdentity, type VoiceToolExecutor, type VoiceToolIdentity, type VoiceToolRun } from './tool-contract.js';
import { createVoiceToolExecutor, type VoiceToolHost } from './tool-execution.js';
import sharp from 'sharp';
import { FrameStore } from '../vision/frame-store.js';
import { createScreenVisionModule, ScreenVisionService, type ScreenFrameUsageStore } from '../vision/screen.js';
import { createVoiceFrameCaptioner, UNAVAILABLE_DESCRIPTION, type VoiceFrameCaptioner } from './iphone-vision.js';

/*
 * The authenticated host entry to the GPT-Live trial, through the REAL Fastify app, the real Voice authentication and the real
 * broker, against the loopback fake service only. Nothing here calls a model, a paid service or a host outside 127.0.0.1; the
 * Foundry credential is the fake's, the deployment name is made up apart from the trial's own `gpt-live-1.2`, and the clock is a
 * manual one, so no timer fires unless a test moves it.
 *
 * The four kinds of evidence stay apart in what is asserted. DELIVERY is a frame that left or reached a socket. PERSISTENCE is a
 * typed turn in the conversation store. SPEECH is never asserted: nothing here, or in Live, says anything was spoken or heard.
 * EFFECT is never asserted either: only a device receipt reported through the broker could, and this entry reports none. What a
 * test can show about a Foundry session is that the host asked for it to close (`session.close` reached the fake); the fake does
 * not answer unless the test makes it, and only then does the log say `orphan_closed`.
 */
type Frame = Record<string, unknown>;

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net', JARVIS_OWNER_SESSION_ENABLED: 'true' });
const ownerId = config.auth.ownerObjectId;
const tenantId = config.auth.tenantId;
const iphoneToken = `${ownerSessionTokenPrefix}iphone.session`;
const iphoneLaterToken = `${ownerSessionTokenPrefix}laterphone.session`;
const windowsToken = `${ownerSessionTokenPrefix}windows.session`;
const ENTRA = 'owner.entra.token';
const TYPED = 'jarvis.voice.input_text';
const typedId = (n: number) => `5b0e7a11-3c2d-4f10-9a01-6d2c8b1e${String(n).padStart(4, '0')}`;
const offerSdp = (version: number, kinds: readonly string[] = ['audio', 'application']) => `${['v=0', `o=- ${version} 1 IN IP4 127.0.0.1`, 's=-', 't=0 0', ...kinds.map(kind => (kind === 'application' ? 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel' : `m=${kind} 9 UDP/TLS/RTP/SAVPF 111`))].join('\r\n')}\r\n`;
// A short real window for something that should NOT happen: only a real socket makes it necessary.
const quiet = (ms = 40) => new Promise<void>(resolve => setTimeout(resolve, ms));
// What the host writes to be said aloud: a commentary note or spoken lookup, and a typed answer with its reply-aloud instruction.
const isVoiced = (frame: Frame) => frame.type === 'session.commentary.append'
  || (frame.type === 'session.thinking.append' && String(frame.content).startsWith('The caller typed '));
const types = (frames: readonly Frame[]) => frames.map(frame => String(frame.type));

interface ManualClock extends LiveClock { advance(ms: number): void }
function manualClock(): ManualClock {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    after: (ms, run) => {
      const id = next++;
      timers.set(id, { at: now + ms, run });
      return () => { timers.delete(id); };
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
      }
      now = target;
    },
  };
}

interface FakeStore {
  readonly store: ConversationStore;
  readonly created: Array<{ readonly channel: string; readonly ownerObjectId?: string }>;
  readonly ended: Array<{ readonly id: string; readonly usage: unknown }>;
  readonly messages: Array<{
    readonly id: string;
    readonly sessionId: string;
    readonly role: string;
    readonly text: string;
    readonly sourceItemId?: string;
    readonly model?: string;
    readonly replyToTurnId?: string;
    readonly interrupted?: boolean;
    readonly submission?: { readonly owner: string; readonly id: string; readonly kind: string };
  }>;
  /** The next `createSession` waits until released. */
  hold(): { release(): void };
  /** What the next typed Voice press meets: it commits and its acknowledgement is lost, nothing commits, or its join is refused. */
  failNextPress(outcome: 'lost_ack' | 'unavailable' | 'join_refused'): void;
  /** Every press the host asked the store to record as never dispatched, in order, exactly as asked. */
  readonly marks: Array<{ readonly owner: string; readonly sessionId: string; readonly requestMessageId: string }>;
  /** The next mark is refused by the store as a failure, as a transaction that rolled back would. */
  failNextMark(): void;
  /** The store has no `markPressUndispatched`, as an older server has none. */
  withoutMarks(): void;
  /** The next Voice press write waits, before it commits, until released; `reached` settles once it is waiting. */
  gateNextPress(): { readonly reached: Promise<void>; release(): void };
  /** The next typed answer write waits, before it commits, until released; `reached` settles once it is waiting. */
  gateNextAnswer(): { readonly reached: Promise<void>; release(): void };
  /** The next typed answer commits and its acknowledgement is lost, so the caller sees a failure for a write that landed. */
  failNextAnswerAfterCommit(): void;
  /** Every press receipt is gone, so a later answer cannot find the press it belongs to. */
  forgetReceipts(): void;
}

// Message ids are plain numbers, as in the SQL store: the work context orders owner messages by them. The receipt rules are the shared
// ones (`core/conversation-submissions.ts`), applied in the SQL store's order, the way the storage owner's own tests do.
function createFakeStore(firstMessageId = 1): FakeStore {
  const created: FakeStore['created'] = [];
  const ended: FakeStore['ended'] = [];
  const messages: Array<FakeStore['messages'][number]> = [];
  const receipts = new Map<string, SubmissionReceipt & { owner: string }>();
  const marks: FakeStore['marks'] = [];
  let failMark = false;
  let sessions = 0;
  let gate: Promise<void> | undefined;
  let nextPress: 'lost_ack' | 'unavailable' | 'join_refused' | undefined;
  let pressGate: { reached(): void; wait: Promise<void> } | undefined;
  let answerGate: { reached(): void; wait: Promise<void> } | undefined;
  let lostAnswerAck = false;
  const asMessage = (row: FakeStore['messages'][number]) => ({ ...row, model: row.model ?? null, at: new Date() }) as unknown as ConversationMessage;
  const receiptOfMessage = (owner: string, messageId: string) =>
    [...receipts.values()].find(item => item.owner === owner && item.messageId === messageId);
  const answerFor = (sessionId: string, requestId: string) =>
    messages.find(item => item.role === 'jarvis' && item.sessionId === sessionId && item.sourceItemId === typedAnswerSourceItemId(requestId));
  const store = {
    createSession: async (input: { channel: string; ownerObjectId?: string }): Promise<ConversationSession> => {
      created.push(input);
      const wait = gate;
      gate = undefined;
      if (wait) await wait;
      sessions += 1;
      return { id: String(sessions), channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null } as unknown as ConversationSession;
    },
    endSession: async (id: string, usage?: unknown) => {
      ended.push({ id, usage });
      return true;
    },
    readSubmission: async (owner: string, id: string) => receipts.get(`${owner}:${id}`) ?? null,
    addMessage: async (input: Parameters<ConversationStore['addMessage']>[0]) => {
      const submission = input.submission;
      if (submission?.kind === 'voice' && pressGate) {
        const gated = pressGate;
        pressGate = undefined;
        gated.reached();
        await gated.wait;
      }
      const press = nextPress !== undefined && submission?.kind === 'voice' ? nextPress : undefined;
      if (press) nextPress = undefined;
      if (press === 'unavailable') return undefined;
      if (press === 'join_refused') throw new ConversationSubmissionJoinError('no_turn');
      if (submission) {
        const decision = decideSubmission(
          receipts.get(`${submission.owner}:${submission.id}`),
          submission.payloadHash,
          submission.kind === 'voice' ? { sessionId: input.sessionId } : undefined,
        );
        if ('replay' in decision) throw new ConversationSubmissionReceivedError(decision.replay);
        if ('conflict' in decision) throw new ConversationSubmissionConflictError(decision.reason);
      }
      const id = String(messages.length + firstMessageId);
      messages.push({
        id,
        sessionId: input.sessionId,
        role: input.role,
        text: input.text,
        ...(input.model ? { model: input.model } : {}),
        ...(input.replyToTurnId ? { replyToTurnId: input.replyToTurnId } : {}),
        ...(input.interrupted ? { interrupted: true } : {}),
        ...(input.sourceItemId ? { sourceItemId: input.sourceItemId } : {}),
        ...(submission ? { submission: { owner: submission.owner, id: submission.id, kind: submission.kind } } : {}),
      });
      if (submission) {
        receipts.set(`${submission.owner}:${submission.id}`, {
          owner: submission.owner,
          kind: submission.kind,
          payloadHash: submission.payloadHash,
          sessionId: input.sessionId,
          messageId: id,
          turnId: id,
        });
      }
      // The write committed and the answer never arrived: the caller cannot tell it from a write that did not happen.
      if (press === 'lost_ack') throw new Error('connection lost after the commit');
      return asMessage(messages.at(-1)!);
    },
    addTypedAnswer: async (input: Parameters<NonNullable<ConversationStore['addTypedAnswer']>>[0]) => {
      if (answerGate) {
        const gated = answerGate;
        answerGate = undefined;
        gated.reached();
        await gated.wait;
      }
      const refusal = decideTypedAnswer(receiptOfMessage(input.owner, input.requestMessageId), input.sessionId);
      if (refusal) return { status: 'unavailable', reason: refusal } as const;
      const existing = answerFor(input.sessionId, input.requestMessageId);
      if (existing) return { status: 'existing', message: asMessage(existing) } as const;
      const row = {
        id: String(messages.length + 1),
        sessionId: input.sessionId,
        role: 'jarvis',
        text: input.text,
        sourceItemId: typedAnswerSourceItemId(input.requestMessageId),
      };
      messages.push(row);
      if (lostAnswerAck) {
        lostAnswerAck = false;
        throw new Error('connection lost after the answer committed');
      }
      return { status: 'stored', message: asMessage(row) } as const;
    },
    // The shared rules (`decideUndispatched`), in the SQL store's order: the owner's receipt decides, and a press that is its own turn
    // and already has its answer was dispatched, so it is refused and nothing is written.
    markPressUndispatched: async (input: Parameters<NonNullable<ConversationStore['markPressUndispatched']>>[0]) => {
      marks.push({ owner: input.owner, sessionId: input.sessionId, requestMessageId: input.requestMessageId });
      if (failMark) {
        failMark = false;
        throw new Error('the mark transaction rolled back');
      }
      const receipt = receiptOfMessage(input.owner, input.requestMessageId);
      const decision = decideUndispatched(receipt, input.sessionId, answerFor(input.sessionId, input.requestMessageId) !== undefined);
      if (decision === 'record') Object.assign(receipt!, { undispatched: true });
      return decision === 'record' ? { status: 'stored' } as const
        : decision === 'already' ? { status: 'existing' } as const : { status: 'unavailable', reason: decision } as const;
    },
  } as unknown as ConversationStore;
  return {
    store,
    created,
    ended,
    messages,
    marks,
    failNextMark() { failMark = true; },
    withoutMarks() { delete (store as { markPressUndispatched?: unknown }).markPressUndispatched; },
    hold() {
      let release: () => void = () => undefined;
      gate = new Promise<void>(resolve => { release = resolve; });
      return { release: () => release() };
    },
    failNextPress(outcome) { nextPress = outcome; },
    gateNextPress() {
      let release: () => void = () => undefined;
      let reached: () => void = () => undefined;
      const wait = new Promise<void>(resolve => { release = resolve; });
      const arrived = new Promise<void>(resolve => { reached = resolve; });
      pressGate = { reached, wait };
      return { reached: arrived, release: () => release() };
    },
    gateNextAnswer() {
      let release: () => void = () => undefined;
      let reached: () => void = () => undefined;
      const wait = new Promise<void>(resolve => { release = resolve; });
      const arrived = new Promise<void>(resolve => { reached = resolve; });
      answerGate = { reached, wait };
      return { reached: arrived, release: () => release() };
    },
    forgetReceipts() { receipts.clear(); },
    failNextAnswerAfterCommit() { lostAnswerAck = true; },
  };
}

function createAuth(): { auth: TokenVerifier; ownerSessions: OwnerSessionService } {
  const auth: TokenVerifier = async token => {
    if (token === ENTRA) return { objectId: ownerId, tenantId, displayName: 'Owner' };
    if (token === 'other.user.token') return { objectId: '00000000-0000-0000-0000-000000000099', tenantId, displayName: 'Other' };
    throw new AuthenticationDenied(401);
  };
  const principal = { objectId: ownerId, tenantId, displayName: 'Owner' };
  const ownerSessions = {
    verify: async (token: string) => {
      if (token === iphoneToken) return { ok: true as const, principal, session: { id: 'session-ios-1', prefix: 'ios1', deviceLabel: 'iPhone' }, refresh: false };
      if (token === iphoneLaterToken) return { ok: true as const, principal, session: { id: 'session-ios-2', prefix: 'ios2', deviceLabel: 'iPhone' }, refresh: false };
      if (token === windowsToken) return { ok: true as const, principal, session: { id: 'session-win-1', prefix: 'win1', deviceLabel: 'Jarvis Windows' }, refresh: false };
      return { ok: false as const, reason: 'unknown_session' as const, prefix: 'unk' };
    },
  } as unknown as OwnerSessionService;
  return { auth, ownerSessions };
}

interface Started { readonly callId: string; readonly signal: AbortSignal; readonly text: string; readonly request: VoiceToolRun['request'] }

/** One call the join's `stopRunningWork` received from the broker, exactly as it was handed over. */
interface Cancelled { readonly identity: VoiceToolIdentity; readonly tool: string }

/** One grant's stop link as the injected port built it: its binding, how often it was closed, and the report the host routes to the broker. */
interface FakeStopLink {
  readonly binding: { readonly liveGrantId: string };
  readonly report: (report: LiveDeviceStoppedReport) => LiveEffectOutcome;
  closes: number;
  /** The call ids Dan's stop asked this link to stop, and how often he asked for all of them. */
  readonly stops: string[];
  stopAlls: number;
}

interface HarnessOptions {
  readonly enabled?: boolean;
  /**
   * Give the host an in-memory usage store that folds each observation with the same `applyLiveObservation` the SQL store runs.
   * `'hung'`: its writes never settle, as with a database that stops answering.
   */
  readonly usage?: boolean | 'hung';
  readonly typed?: 'answered' | 'unsupported';
  /** Accepts a Windows typed frame's origin, tab grant and Mail selection; the default refuses any of them. */
  readonly bindContext?: () => string | undefined;
  /** Also mount the ordinary Realtime relay against a loopback upstream, to show Live leaves it alone. */
  readonly voice?: boolean;
  /**
   * `true` supplies an injected stop-link port that records every link it builds in `stopLinks`; `'throws'` supplies one that cannot
   * build a link. Left out, the module uses its own default, the real link on the app's Windows channel.
   */
  readonly stopLink?: boolean | 'throws';
  /** The host-built Windows origin the join owner's spoken `resolveOwnerWords` puts on Dan's words. */
  readonly spokenOrigin?: (call: { readonly grantId: string }) => WindowsTurnOrigin;
  /** The join owner's spoken `resolveOwnerWords` puts on Dan's words the origin the host verified at the offer, as the trial entry does. */
  readonly boundOrigin?: boolean;
  /** The words the join owner's spoken `resolveOwnerWords` hands the host for a call; default 'words of Dan'. */
  readonly words?: (callId: string) => string;
  /** A call the join owner finds no spoken request for (`uncorrelated`), as a call the model makes on something it saw. */
  readonly unspoken?: (callId: string) => boolean;
  /** Offer the host each delegation's stored words, as the trial entry does, for the lost-connection line. */
  readonly spokenRequests?: boolean;
  /** Decision for the app's reflex classifier, and the `browser_do` tool its one scoped stop target is built from. */
  readonly classifier?: ReflexClassifier;
  /** Replaces the module's own Windows origin verification. Left out, the module verifies on the app's own Windows channel. */
  readonly windowsOrigin?: LiveWindowsOriginPort;
  /** The Home briefing the host can resolve a `homeBriefingRef` against; left out, the host has none and its entry does not advertise it. */
  readonly homeBriefing?: LiveHomeBriefingPort;
  /** `false`: the join's cancel is recorded in `cancels` but does not end the held run, as a turn that ignores its cancel would. Default: it ends it. */
  readonly cancelEndsTurn?: boolean;
  /** Also mount the app's own Windows stream `/now/events` and its receipt route, the two routes a real Windows app uses. */
  readonly windowsRoutes?: boolean;
  /**
   * The real work executor over the real PI turns, with this simulated provider agent behind them, as the join builds them: its
   * `stopRunningWork` cancels the one turn keyed `delegationId ?? callId`. `started`, `held` and `abandoners` stay unused; the agent's
   * own record is the evidence.
   */
  readonly realTurns?: PiVoiceAgent;
  /** Offer the trial entry's shared-view tools on the call, over the app's own Decision classifier and Windows channel. */
  readonly sharedView?: boolean;
  /** The app's real `/screen/frames` route and the entry's captioner, over one frame store. */
  readonly screen?: { readonly module: BackendModule; readonly vision: VoiceFrameCaptioner };
}

interface Harness {
  /** The real PI turns of `realTurns`; the surface a correction is offered on. */
  readonly turns: PiVoiceTurns | undefined;
  readonly service: FakeFoundryService;
  readonly store: FakeStore;
  readonly clock: ManualClock;
  readonly app: ReturnType<typeof buildApp>;
  readonly started: Started[];
  readonly held: Map<string, (answer: string) => void>;
  /** Every cancel the join's `stopRunningWork` received, in order; each also ends that call's held run, as the join's turn cancel does. */
  readonly cancels: Cancelled[];
  readonly binds: LiveEntryBindContext[];
  readonly stopLinks: FakeStopLink[];
  /** The next spoken message the join owner stores waits, before it commits, until released. */
  holdSpokenWrite(): { readonly reached: Promise<void>; release(): void };
  /** The next work run fails before it is dispatched, as an executor that went away between the stored press and its run would. */
  failNextRun(): void;
  /** The held run of this call settles with exactly this executor output, as the real executor's recovery would hand it over. */
  settle(callId: string, output: Readonly<Record<string, unknown>>, visualAnswer?: boolean): void;
  /** The grant each Foundry session body was authored for, in order. */
  readonly configGrants: Array<Parameters<ReturnType<typeof createLiveTrialSessionConfig>>[0]>;
  readonly logs: string[];
  /** Every observation the host handed the usage store, in order (empty unless `usage`). */
  readonly observations: LiveCallObservation[];
  /** The rows those observations leave, one per provider session. */
  usageRows(): LiveCallRow[];
  readonly gates: Array<{ release(): void }>;
  readonly upstreamSessions: WebSocket[];
  readonly port: number;
  sessionConfig(): Readonly<Record<string, unknown>>;
  refusedAttaches(): number;
  /** The next sideband attach waits until released (the late attach of a session whose attach deadline has passed). */
  holdNextAttach(): { release(): void };
  /** The next Foundry create is not cancelled by the broker's create deadline, so it can finish after it. */
  ignoreNextCreateAbort(): void;
  device(options?: { readonly token?: string; readonly path?: string; readonly protocols?: readonly string[]; readonly headers?: Record<string, string> }): LiveDevice;
  logged(message: string): number;
  sid(index?: number): string;
  closes(sessionId: string): number;
  voiceAsk(sessionId: string, delegation: string, callId: string): void;
  /** PI's note before its first tool, handed over by that call's running work. */
  note(callId: string, text: string): void;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** The phone origin the host stamps on a typed or spoken iPhone turn. A correction must carry this same one to reach the turn. */
const phoneTurnOrigin = { ownerId, ownerSessionId: 'session-ios-1' };

/** The real Voice work executor over real PI turns; only the provider behind them is simulated, as in the join's own wiring. */
function createRealWork(agent: PiVoiceAgent, sessionSignal: AbortSignal) {
  const turns = createPiVoiceTurns({ agent, signal: sessionSignal, speak: () => undefined, busy: () => undefined, log: () => undefined });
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
        clearPinnedSnapshot: () => undefined,
      },
      workspaceCommands: { phoneVoiceOrigin: () => phoneTurnOrigin, windowsScreen: () => undefined },
    },
    request: {},
    log: { info: () => undefined },
    clock: { now: () => 0 },
    language: 'en',
    sessionSignal,
    ownerId,
    ownerSessionId: 'session-ios-1',
    uiNavSessionId: 'voice-session-1',
    voiceScope: 'iphone',
    piTurns: turns,
    windowsControlTiming: { beginAttempt: () => undefined },
    iphoneVision: undefined,
    captureWindowsScreen: () => undefined,
    getActiveUiNavSession: () => undefined,
    emitToolState: () => undefined,
    refreshProactiveContext: () => Promise.resolve(undefined),
    formatVoiceConversationContext: () => undefined,
  } as unknown as VoiceToolHost;
  return {
    turns,
    executor: createVoiceToolExecutor(host),
    // The executor keys a turn `delegationId ?? callId`, so the cancel names exactly that key and never every turn in flight.
    stop: (identity: VoiceToolIdentity, tool: string) => { if (tool === 'ask_jarvis') turns.cancel(identity.delegationId ?? identity.callId); },
  };
}

/** A simulated provider behind the real PI turns: it says only what a test makes it say, and records what the turn did to it. */
function simulatedProvider() {
  interface ProviderRun {
    readonly messageId: string;
    readonly sessionId: string;
    readonly text: string;
    /** The two context notes PI was given for this turn, as Voice gives them. */
    readonly proactiveContext: string | undefined;
    readonly earlierTurns: string | undefined;
    /** The History messages PI was told those earlier turns are. */
    readonly earlierTurnIds: readonly string[] | undefined;
    readonly visualContext: VisualContext | undefined;
    /** The PC window a follow-up's tools are held to. */
    readonly pcTurn: unknown;
    readonly aborted: boolean;
    /** The turn's own signal, which the MCP door hands to a tool that moves Dan's screen. */
    readonly signal: AbortSignal;
    /** The Home card the turn was handed, if any: reading it asks Home again, as the gateway does just before it uses the text. */
    readonly homeBriefing: BriefingTurn | undefined;
    /** The words of every correction this turn's follow-up requests carried. */
    readonly carried: string[];
    finish(reply: string): void;
    /** PI's note before its first tool, streamed as the gateway does while the turn still runs. */
    announce(note: string): void;
    /** The provider fails mid-turn, as a dropped connection would; a string is a plain error, an Error is thrown as it is. */
    fail(error: string | Error): void;
    /** The provider puts a visual on Dan's screen, which can be the whole answer. */
    visual(): void;
    /** The turn's next follow-up request: it carries what is held, and `outcome` is what the provider then did with it. */
    followUp(outcome: 'accepted' | 'unknown'): string[];
  }
  const runs: ProviderRun[] = [];
  const agent: PiVoiceAgent = {
    takesCorrections: true,
    async *stream(input, _authorization, signal) {
      let finish: (reply: string) => void = () => undefined;
      let fail: (error: Error) => void = () => undefined;
      const reply = new Promise<string>((resolve, reject) => {
        finish = resolve;
        fail = reject;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      let announce: (note: string) => void = () => undefined;
      const announced = new Promise<string>(resolve => { announce = resolve; });
      const run: ProviderRun = {
        messageId: input.messageId ?? '',
        sessionId: input.sessionId,
        text: input.text,
        proactiveContext: input.proactiveContext,
        earlierTurns: input.voiceConversationContext,
        earlierTurnIds: input.voiceConversationMessageIds,
        visualContext: input.visualContext,
        pcTurn: input.pcTurn,
        get aborted() { return signal.aborted; },
        signal,
        homeBriefing: input.homeBriefing,
        carried: [],
        finish: text => finish(text),
        announce: text => announce(text),
        fail: error => fail(typeof error === 'string' ? new Error(error) : error),
        visual: () => input.onVisualAnswer?.(),
        followUp(outcome) {
          const items = input.continuation?.take(2) ?? [];
          run.carried.push(...items.map(item => item.text));
          if (items.length > 0) input.continuation?.settle(items, outcome);
          return items.map(item => item.text);
        },
      };
      runs.push(run);
      const note = await Promise.race([announced, reply.then(() => undefined)]);
      if (note) {
        yield note;
        yield { type: 'acknowledgment' as const, text: note };
      }
      yield await reply;
    },
  };
  return { agent, runs };
}

async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const service = await startFakeFoundry();
  const ports = createLiveFoundryTrialPorts({ baseUrl: service.baseUrl, credential: () => ({ [FAKE_API_KEY_HEADER]: FAKE_API_KEY }) });
  const clock = manualClock();
  const store = createFakeStore();
  const started: Started[] = [];
  const held = new Map<string, (answer: string) => void>();
  const cancels: Cancelled[] = [];
  const abandoners = new Map<string, () => void>();
  const settlers = new Map<string, (output: Readonly<Record<string, unknown>>, visualAnswer: boolean) => void>();
  const binds: LiveEntryBindContext[] = [];
  const configGrants: Array<Parameters<typeof sessionConfig>[0]> = [];
  const logs: string[] = [];
  const observations: LiveCallObservation[] = [];
  const ledger = new Map<string, LiveCallRow>();
  const gates: Array<{ release(): void }> = [];
  const devices: LiveDevice[] = [];
  const upstreamSessions: WebSocket[] = [];
  let refusedAttaches = 0;
  let attachGate: Promise<void> | undefined;
  let deafCreate = false;
  let typedIds = 0;
  let failRun = false;
  let spokenGate: { reached(): void; wait: Promise<void> } | undefined;
  const stopLinks: FakeStopLink[] = [];
  const sessionEnd = new AbortController();
  const notes = new Map<string, (note: string) => void>();
  const real = options.realTurns ? createRealWork(options.realTurns, sessionEnd.signal) : undefined;

  // A turn that finishes only when the test says so: the one place a Jarvis work run is observable.
  const executor: VoiceToolExecutor = {
    execute(run: VoiceToolRun) {
      if (failRun) {
        failRun = false;
        throw new Error('the work executor is gone');
      }
      run.dispatched();
      started.push({ callId: run.request.callId, signal: run.signal, text: JSON.stringify(run.request), request: run.request });
      if (run.progress) notes.set(run.request.callId, note => run.progress?.(note));
      return new Promise(resolve => {
        held.set(run.request.callId, answer => {
          resolve({ kind: 'output', identity: voiceToolIdentity(run.request), output: { ok: true, answer }, visualAnswer: false });
        });
        settlers.set(run.request.callId, (output, visualAnswer) => {
          resolve({ kind: 'output', identity: voiceToolIdentity(run.request), output, visualAnswer });
        });
        abandoners.set(run.request.callId, () => resolve({ kind: 'abandoned' }));
      });
    },
  };
  const stopLink: LiveStopLinkFactory = (binding, report) => {
    const link: FakeStopLink = { binding, report, closes: 0, stops: [], stopAlls: 0 };
    stopLinks.push(link);
    return {
      stop: async (_owner, work) => { link.stops.push(work.callId); },
      stopAll: async () => { link.stopAlls += 1; },
      close: () => { link.closes += 1; },
    };
  };
  const unbuildableStopLink: LiveStopLinkFactory = () => { throw new Error('the stop link cannot be built'); };
  const instructions = buildRealtimeInstructions({ language: 'en' });
  const sessionConfig = createLiveTrialSessionConfig({
    liveDeployment: 'gpt-live-1.2',
    instructions,
    backend: { deployment: 'fake-backend-deployment', instructions, tools: buildRealtimeTools({}) as LiveTrialFunctionTool[] },
  });
  // A create the broker's deadline cannot cancel: the request that finishes after its deadline, as a slow Foundry would.
  const session = {
    create: (request: Parameters<typeof ports.session.create>[0], signal: AbortSignal) => {
      const deaf = deafCreate;
      deafCreate = false;
      return ports.session.create(request, deaf ? new AbortController().signal : signal);
    },
  };
  const sideband = {
    attach: async (...args: Parameters<typeof ports.sideband.attach>) => {
      const wait = attachGate;
      attachGate = undefined;
      try {
        if (wait) await wait;
        return await ports.sideband.attach(...args);
      } catch (error) { refusedAttaches += 1; throw error; }
    },
  };

  const modules = [
    createLiveEntryModule({
      enabled: options.enabled ?? true,
      ports: { session, sideband },
      sessionConfig: grant => {
        configGrants.push(grant);
        return sessionConfig(grant);
      },
      clock,
      bounds: PROPOSED_LIVE_BOUNDS,
      typed: options.typed ?? 'answered',
      ...(options.usage
        ? {
          usage: {
            recordLiveCall: async (observation: LiveCallObservation) => {
              observations.push(observation);
              ledger.set(observation.providerSessionId, applyLiveObservation(ledger.get(observation.providerSessionId), observation));
              if (options.usage === 'hung') await new Promise<never>(() => {});
            },
          },
        }
        : {}),
      ...(options.bindContext ? { bindContext: options.bindContext } : {}),
      ...(options.windowsOrigin ? { windowsOrigin: options.windowsOrigin } : {}),
      ...(options.homeBriefing ? { homeBriefing: () => options.homeBriefing } : {}),
      ...(options.stopLink ? { stopLink: options.stopLink === 'throws' ? unbuildableStopLink : stopLink } : {}),
      ...(options.screen ? { vision: options.screen.vision } : {}),
      bind: context => {
        binds.push(context);
        // The join owner's spoken storage: it takes the request view FIRST, stores Dan's utterance once, pins the stop in view only
        // where it CREATES the message, and hands the stored id to the broker as the words' message.
        const spoken = new Map<string, string>();
        // Each delegation's stored words, as the join offers them to the lost-connection line.
        const requested = new Map<string, Promise<string>>();
        const sharedView = options.sharedView && context.request
          ? createLiveSharedView({ request: context.request, origin: () => context.windowsOrigin?.(), sharing: context.sharing })
          : undefined;
        if (sharedView) context.signal.addEventListener('abort', () => { sharedView.end(); }, { once: true });
        return {
          ...(sharedView ? { sideTools: (epoch: number) => sharedView.sideTools(epoch), onLifecycle: (event: LiveLifecycleEvent) => { sharedView.lifecycle(event); } } : {}),
          executor: real?.executor ?? executor,
          stopRunningWork: (identity: VoiceToolIdentity, tool: string) => {
            cancels.push({ identity, tool });
            if (real) real.stop(identity, tool);
            else if (options.cancelEndsTurn !== false) abandoners.get(identity.callId)?.();
          },
          resolveOwnerWords: async call => {
            if (options.unspoken?.(call.identity.callId)) return { kind: 'uncorrelated' };
            const item = `utterance-${call.identity.callId}`;
            const words = options.words?.(call.identity.callId) ?? 'words of Dan';
            let messageId = spoken.get(item);
            if (messageId === undefined) {
              const view = context.acceptRequest();
              let stored!: (id: string) => void;
              requested.set(call.identity.delegationId, new Promise<string>(resolve => { stored = resolve; }));
              const wait = spokenGate;
              spokenGate = undefined;
              if (wait) {
                wait.reached();
                await wait.wait;
              }
              const message = await store.store.addMessage({ sessionId: context.grant.jarvisSessionId, role: 'dan', text: words, model: null, sourceItemId: item });
              messageId = message!.id;
              spoken.set(item, messageId);
              stored(messageId);
              context.anchorRequest(messageId, view);
            }
            return {
              kind: 'final',
              words: {
                turnId: `turn-${call.identity.callId}`, text: words, messageId, sessionId: context.grant.jarvisSessionId, carPlay: false, typed: false,
                ...(options.spokenOrigin ? { windowsOrigin: options.spokenOrigin(call) } : {}),
                ...(options.boundOrigin && context.windowsOrigin?.() ? { windowsOrigin: context.windowsOrigin() } : {}),
              },
            };
          },
          ...(options.spokenRequests ? {
            spokenRequest: (_epoch: number, delegationId: string) => requested.get(delegationId)?.then(messageId =>
              ({ messageId, answerKey: `live-answer:${delegationId}`, answered: undefined })),
          } : {}),
        };
      },
    }),
  ];
  if (options.screen) modules.push(options.screen.module);
  if (options.windowsRoutes) {
    modules.push({
      id: 'windows-stream',
      tools: [],
      registerRoutes: async app => {
        registerNowRoutes(app);
        registerWindowsBrowserReceipt(app);
      },
    });
  }
  if (options.classifier) {
    // Only the reflexSafe `browser_do` tool is used: the one scoped stop target is built from it, and the stop itself is the Windows channel's.
    modules.push(createBrowserAgentModule(createBrowserAgent(
      { decide: async () => ({ operation: 'done' as const, confidence: 1 }) },
      { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' as const }) },
    )));
  }
  let upstream: WebSocketServer | undefined;
  if (options.voice) {
    upstream = new WebSocketServer({ port: 0 });
    upstream.on('connection', socket => {
      upstreamSessions.push(socket);
      socket.on('message', data => {
        const event = JSON.parse(data.toString()) as Frame;
        if (event.type === 'session.update') socket.send(JSON.stringify({ type: 'session.updated', event_id: 'updated-1', session: { id: 'rt-session', audio: { input: { format: { type: 'audio/pcm', rate: 24_000 } }, output: { format: { type: 'audio/pcm', rate: 24_000 }, voice: 'marin' } } } }));
      });
      socket.send(JSON.stringify({ type: 'session.created', event_id: 'created-1', session: { id: 'rt-session' } }));
    });
    await new Promise<void>(resolve => upstream!.once('listening', resolve));
    const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    modules.push(createVoiceRelayModule({ getToken: async () => 'token', connect: () => new WebSocket(upstreamUrl) }));
  }

  const { auth, ownerSessions } = createAuth();
  const app = buildApp(config, createLogger({ logLevel: 'info' }, undefined, new Writable({ write(chunk: Buffer, _encoding, done) { logs.push(chunk.toString()); done(); } })), {
    auth,
    ownerSessions,
    conversationStore: store.store,
    piAgent: { warm: async () => undefined, async *stream() { yield 'unused'; } },
    modules,
    ...(options.classifier ? { reflexClassifier: options.classifier } : {}),
    ...(options.screen ? { settingsStore: { read: async () => ({}), write: async () => undefined } as SettingsStore } : {}),
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  // The frame route asks the conversation store whether the conversation is still open.
  if (options.screen) store.store.getSession = async id => ({ id, endedAt: null }) as ConversationSession;

  cleanups.push(async () => {
    sessionEnd.abort();
    for (const device of devices) device.close();
    for (const gate of gates) gate.release();
    await app.close();
    for (const socket of upstreamSessions) socket.terminate();
    upstream?.close();
    await service.stop();
  });

  const harness: Harness = {
    turns: real?.turns,
    service, store, clock, app, started, held, cancels, binds, stopLinks, configGrants, logs, observations, gates, upstreamSessions, port,
    usageRows: () => [...ledger.values()],
    holdSpokenWrite() {
      let release: () => void = () => undefined;
      let reached: () => void = () => undefined;
      const wait = new Promise<void>(resolve => { release = resolve; });
      const arrived = new Promise<void>(resolve => { reached = resolve; });
      spokenGate = { reached, wait };
      gates.push({ release: () => release() });
      return { reached: arrived, release: () => release() };
    },
    failNextRun() { failRun = true; },
    settle: (callId, output, visualAnswer = false) => settlers.get(callId)?.(output, visualAnswer),
    sessionConfig: () => sessionConfig({ jarvisSessionId: 'x', grantId: 'x', origin: 'iphone', deviceInstanceId: 'x', video: [] }),
    refusedAttaches: () => refusedAttaches,
    holdNextAttach() {
      let release: () => void = () => undefined;
      attachGate = new Promise<void>(resolve => { release = resolve; });
      return { release: () => release() };
    },
    ignoreNextCreateAbort() { deafCreate = true; },
    device(device = {}) {
      const created = connectLiveDevice({
        port,
        path: device.path ?? '/voice/live?scope=iphone',
        protocols: device.protocols ?? [VOICE_SUBPROTOCOL, `jarvis.auth.${device.token ?? ENTRA}`],
        ...(device.headers ? { headers: device.headers } : {}),
        newId: () => typedId(++typedIds),
        owner: ownerId,
      });
      devices.push(created);
      return created;
    },
    logged: message => logs.filter(line => line.includes(`"msg":"${message}"`)).length,
    sid: (index = -1) => service.sessionIds().at(index)!,
    closes: sessionId => service.received(sessionId).filter(frame => frame.type === 'session.close').length,
    note: (callId, text) => { notes.get(callId)?.(text); },
    voiceAsk(sessionId, delegation, callId) {
      service.emit(sessionId, { type: 'session.delegation.created', delegation: { id: delegation, type: 'delegation', target: 'responses', response_id: `resp_${delegation}` } });
      service.emit(sessionId, { type: 'response.event', delegation_id: delegation, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: callId, name: 'ask_jarvis', arguments: '{"request":"synthetic paraphrase"}' } } });
      service.emit(sessionId, { type: 'response.event', delegation_id: delegation, event: { type: 'response.completed' } });
    },
  };
  return harness;
}

/** What a client does first: wait for the entry frame, send one offer, wait for the answer and for the sideband to be up. */
async function enter(harness: Harness, device: LiveDevice, version = 1): Promise<{ jarvisSessionId: string; grantId: string; epoch: number; sessionId: string }> {
  await device.waitFor(() => device.state() === 'entry', 'the entry frame');
  device.offer(offerSdp(version));
  await device.waitFor(() => device.state() === 'live', 'jarvis.live.ready');
  const sessionId = harness.sid();
  await until(() => harness.service.attached(sessionId), 'the sideband');
  return { ...device.binding()!, sessionId };
}

const closed = (device: LiveDevice) => device.waitFor(() => device.closedWith() !== undefined, 'the socket to close');
/** How many device stops the host reported to the broker with this outcome (`voice.live_entry.device_stop`). */
const reported = (harness: Harness, outcome: string) => harness.logs.filter(line => line.includes('"msg":"voice.live_entry.device_stop"') && line.includes(`"outcome":"${outcome}"`)).length;

describe('Live entry: opt-in, experimental and unregistered unless the host asks', () => {
  it('registers no route unless enabled is exactly true, and creates nothing for a device that reaches it', async () => {
    const harness = await startHarness({ enabled: false });
    expect(harness.app.hasRoute({ method: 'GET', url: '/voice/live' })).toBe(false);
    const device = harness.device();
    await device.waitFor(() => device.refusedWith() !== undefined, 'the refused upgrade');
    expect([401, 404]).toContain(device.refusedWith());
    expect(device.frames).toEqual([]);
    expect(harness.store.created).toEqual([]);
    expect(harness.service.creates).toEqual([]);
  });

  it('is imported by nothing in production code but the trial entry, which only the backend\'s index.ts imports', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => (entry.isDirectory() ? sources(join(dir, entry.name)) : [join(dir, entry.name)]));
    const production = sources(join(here, '..')).filter(file => file.endsWith('.ts') && !/\.test(?:kit)?\.ts$/u.test(file));
    // Check both boundaries in one pass. Bound open files even on a cold Windows checkout.
    const entryImporters: string[] = [];
    const trialImporters: string[] = [];
    const batchSize = 16;
    for (let offset = 0; offset < production.length; offset += batchSize) {
      const files = production.slice(offset, offset + batchSize);
      const contents = await Promise.all(files.map(file => readFile(file, 'utf8')));
      contents.forEach((source, index) => {
        if (/['"]\.{1,2}\/(?:voice\/)?live-entry(?:\.js)?['"]/u.test(source)) entryImporters.push(basename(files[index]!));
        if (/['"]\.{1,2}\/(?:voice\/)?live-entry-trial(?:\.js)?['"]/u.test(source)) trialImporters.push(basename(files[index]!));
      });
    }
    expect(entryImporters).toEqual(['live-entry-trial.ts']);
    expect(trialImporters).toEqual(['index.ts']);
  });
});

describe('Live entry: a valid entry and End, from an iPhone and from Windows', () => {
  it.each([
    { client: 'iPhone', token: iphoneToken, scope: 'iphone' },
    { client: 'Windows', token: windowsToken, scope: 'windows' },
  ])('$client: nothing exists until the first offer, then one Live session on the injected deployment, ended once by End', async ({ token, scope }) => {
    const harness = await startHarness();
    const device = harness.device({ token, path: '/voice/live' });
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    // Only a Windows entry says it can verify an origin and end a shared tab: the iPhone derives its own and its offer may name none. Both say an offer may declare what Dan shares and keep a video section reserved.
    expect(device.frames).toEqual([{ type: 'jarvis.live.entry', experimental: true, scope, maxSdpChars: LIVE_ENTRY_MAX_SDP_CHARS, shares: ['camera', 'screen'], reserveVideo: true, ...(scope === 'windows' ? { windowsContext: true, windowsUnshare: true, windowsContextUpdates: true } : {}) }]);
    await quiet();
    // Delivery of the entry frame minted nothing: no conversation, no grant, no paid session.
    expect(harness.store.created).toEqual([]);
    expect(harness.service.creates).toEqual([]);
    expect(harness.binds).toEqual([]);

    device.offer(offerSdp(1));
    // The same offer again while it opens is the device retrying: still one Foundry session.
    device.sendRaw(JSON.stringify({ type: 'jarvis.live.offer', sdp: offerSdp(1) }));
    await device.waitFor(() => device.state() === 'live', 'jarvis.live.ready');
    const ready = device.of('jarvis.live.ready')[0]!;
    expect(ready).toMatchObject({ jarvisSessionId: '1', epoch: 1 });
    expect(typeof ready.grantId).toBe('string');
    expect(String(ready.sdpAnswer)).toContain('v=0');
    expect(harness.service.creates).toHaveLength(1);
    expect(harness.service.invalidSessions).toEqual([]);
    expect(harness.service.unauthorized).toEqual([]);
    // Exactly what the server wrote: the trial deployment, the Responses-capable Jarvis role and its tools, and nothing from the device.
    const created = harness.service.creates[0]!;
    expect(created.session).toEqual(harness.sessionConfig());
    expect(created.session.model).toBe('gpt-live-1.2');
    expect(Object.keys(created.session)).toEqual(['model', 'instructions', 'delegation']);
    expect(created.sdp).toBe(offerSdp(1));
    expect(JSON.stringify(created.session)).toContain('ask_jarvis');
    // The grant was minted from the authenticated socket: its origin is the device kind and it carries no media.
    expect(harness.binds).toHaveLength(1);
    expect(harness.binds[0]!.grant).toEqual({ jarvisSessionId: '1', grantId: ready.grantId, origin: scope, deviceInstanceId: expect.any(String), video: [] });
    expect(harness.store.created).toEqual([{ channel: 'voice', language: 'en', ownerObjectId: ownerId }]);
    await device.waitFor(() => device.of(`${TYPED}.ready`).length === 1, 'the typed ready frame');
    expect(device.of(`${TYPED}.ready`)[0]).toEqual({ type: `${TYPED}.ready`, maxChars: 4000, interruptResponse: false });
    expect(harness.started).toEqual([]);

    const sessionId = harness.sid();
    await until(() => harness.service.attached(sessionId), 'the sideband');
    device.end();
    await closed(device);
    // Delivery: the device was told, once. It is the host's word that the call stopped, not Foundry's confirmation.
    expect(device.of('jarvis.live.ended')).toEqual([{ type: 'jarvis.live.ended', reason: 'end', jarvisSessionId: '1', grantId: ready.grantId }]);
    expect(device.closedWith()).toEqual({ code: 1000, reason: 'Live ended' });
    await until(() => harness.closes(sessionId) === 1, 'session.close at Foundry');
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
    await quiet();
    expect(harness.closes(sessionId)).toBe(1);
    expect(harness.store.ended).toEqual([{ id: '1', usage: { allowWallClockFallback: false } }]);
    expect(harness.binds[0]!.signal.aborted).toBe(true);
    expect(harness.logged('voice.live_entry.ended')).toBe(1);
    expect(harness.service.creates).toHaveLength(1);
  });

  it('also accepts an Entra bearer header with an explicit scope, the same as /voice', async () => {
    const harness = await startHarness();
    const device = harness.device({ path: '/voice/live?scope=windows', protocols: [VOICE_SUBPROTOCOL], headers: { Authorization: `Bearer ${ENTRA}` } });
    await enter(harness, device);
    expect(device.of('jarvis.live.entry')[0]).toMatchObject({ scope: 'windows' });
    expect(harness.binds[0]!.grant.origin).toBe('windows');
  });
});

describe('Live entry: refused identity and a client that carries no authority', () => {
  it('refuses a device that is not the signed-in owner on an iPhone or Windows scope, with no conversation and no Foundry session', async () => {
    const harness = await startHarness();
    const cases: Array<{ name: string; options: Parameters<Harness['device']>[0]; status?: number; close?: readonly [number, string] }> = [
      { name: 'no token', options: { protocols: [VOICE_SUBPROTOCOL] }, status: 401 },
      { name: 'a token the verifier refuses', options: { token: 'nope.nope.nope' }, status: 401 },
      { name: 'another signed-in user', options: { token: 'other.user.token' }, close: [1008, 'Forbidden'] },
      { name: 'a query parameter that is not the scope', options: { path: '/voice/live?scope=iphone&endpoint=https%3A%2F%2Fexample.invalid' }, close: [1008, 'Unsupported voice query parameter'] },
      { name: 'an unknown scope', options: { path: '/voice/live?scope=bogus' }, close: [1008, 'Invalid voice scope'] },
      { name: 'the shared scope', options: { path: '/voice/live?scope=shared' }, close: [1008, 'Live needs an iPhone or Windows voice scope'] },
      { name: 'no scope and nothing to infer it from', options: { path: '/voice/live' }, close: [1008, 'Live needs an iPhone or Windows voice scope'] },
    ];
    for (const { name, options, status, close } of cases) {
      const device = harness.device(options);
      await device.waitFor(() => device.refusedWith() !== undefined || device.closedWith() !== undefined, `${name} to be refused`);
      if (status !== undefined) expect(device.refusedWith(), name).toBe(status);
      if (close) expect(device.closedWith(), name).toEqual({ code: close[0], reason: close[1] });
      // Not even the entry frame: the device learns nothing about Live.
      expect(device.frames, name).toEqual([]);
    }
    await quiet();
    expect(harness.store.created).toEqual([]);
    expect(harness.binds).toEqual([]);
    expect(harness.service.creates).toEqual([]);
  });

  it('closes a device that sends a provider endpoint, credential, origin, grant or any frame outside the handshake', async () => {
    const harness = await startHarness();
    const frames: Frame[] = [
      { type: 'jarvis.live.offer', sdp: offerSdp(1), origin: 'windows', grant: { grantId: 'mine', video: ['camera'] }, endpoint: 'https://example.invalid', apiKey: 'secret' },
      { type: 'jarvis.live.offer', sdp: '' },
      { type: 'jarvis.live.offer', sdp: 'x'.repeat(LIVE_ENTRY_MAX_SDP_CHARS + 1) },
      { type: 'jarvis.live.end', grantId: 'mine' },
      { type: 'jarvis.live.create', baseUrl: 'https://example.invalid', model: 'gpt-realtime-2.1' },
      { type: 'jarvis.live.state', state: 'live' },
    ];
    for (const frame of frames) {
      const device = harness.device();
      await device.waitFor(() => device.state() === 'entry', 'the entry frame');
      device.sendRaw(JSON.stringify(frame));
      await closed(device);
      expect(device.closedWith(), JSON.stringify(frame).slice(0, 60)).toEqual({ code: 1008, reason: 'Invalid live event' });
    }
    const raw = harness.device();
    await raw.waitFor(() => raw.state() === 'entry', 'the entry frame');
    raw.sendRaw('not json');
    await closed(raw);
    expect(raw.closedWith()).toEqual({ code: 1008, reason: 'Invalid live event' });
    await quiet();
    expect(harness.store.created).toEqual([]);
    expect(harness.service.creates).toEqual([]);
    expect(harness.service.unauthorized).toEqual([]);
  });

  it('answers an offer the broker cannot use with a denial that leaves the entry open, and a corrected offer then enters', async () => {
    const harness = await startHarness();
    const device = harness.device();
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer('this is not an sdp');
    await device.waitFor(() => device.of('jarvis.live.refused').length === 1, 'the first refusal');
    expect(device.of('jarvis.live.refused')[0]).toEqual({ type: 'jarvis.live.refused', status: 'denied', reason: 'invalid_offer' });
    expect(device.state()).toBe('entry');
    // Video needs a grant the client cannot give itself: the host mints the grant with no media.
    device.offer(offerSdp(2, ['audio', 'video', 'application']));
    await device.waitFor(() => device.of('jarvis.live.refused').length === 2, 'the second refusal');
    expect(device.of('jarvis.live.refused')[1]).toEqual({ type: 'jarvis.live.refused', status: 'denied', reason: 'video_not_permitted' });
    expect(harness.service.creates).toEqual([]);
    device.offer(offerSdp(3));
    await device.waitFor(() => device.state() === 'live', 'ready after a corrected offer');
    expect(harness.service.creates).toHaveLength(1);
    // One conversation for the whole call, however many offers it took.
    expect(harness.store.created).toHaveLength(1);
    device.end();
    await closed(device);
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
  });
});

describe('Live entry: a second device replaces the first and an old or forged grant is dead', () => {
  it('ends the first call as replaced, closes its session once, and rejects a control that carries the old grant, session or epoch', async () => {
    const harness = await startHarness();
    const first = harness.device();
    const firstCall = await enter(harness, first);

    const second = harness.device();
    const secondCall = await enter(harness, second, 2);
    expect(secondCall.grantId).not.toBe(firstCall.grantId);
    expect(secondCall.jarvisSessionId).toBe('2');
    expect(first.of('jarvis.live.ended')).toEqual([{ type: 'jarvis.live.ended', reason: 'replaced', jarvisSessionId: '1', grantId: firstCall.grantId }]);
    await closed(first);
    expect(first.closedWith()).toEqual({ code: 1000, reason: 'Live replaced' });
    await until(() => harness.closes(firstCall.sessionId) === 1, 'the first session to be closed');
    await until(() => harness.store.ended.length === 1, 'the first conversation to end');
    expect(harness.store.ended).toEqual([{ id: '1', usage: { allowWallClockFallback: false } }]);
    expect(harness.closes(secondCall.sessionId)).toBe(0);

    // Each of these reaches the real broker through the real entry and is refused there, so nothing is stopped.
    const stale = second.control('jarvis.live.stop', { target: { kind: 'speech' } }, { grantId: firstCall.grantId });
    const foreign = second.control('jarvis.live.stop', { target: { kind: 'speech' } }, { jarvisSessionId: firstCall.jarvisSessionId });
    const old = second.control('jarvis.live.stop', { target: { kind: 'speech' } }, { epoch: 99 });
    await second.waitFor(() => second.results.size === 3, 'three control results');
    expect(second.results.get(stale)).toMatchObject({ for: 'jarvis.live.stop', result: { status: 'rejected', reason: 'stale_grant' } });
    expect(second.results.get(foreign)).toMatchObject({ result: { status: 'rejected', reason: 'session_mismatch' } });
    expect(second.results.get(old)).toMatchObject({ result: { status: 'rejected', reason: 'stale_epoch' } });
    const fine = second.control('jarvis.live.stop', { target: { kind: 'speech' } });
    await second.waitFor(() => second.results.has(fine), 'the valid control result');
    expect((second.results.get(fine)!.result as Frame).status).not.toBe('rejected');
    expect(harness.service.creates).toHaveLength(2);
  });

  it('answers a control before any offer with not_live and never reaches Foundry', async () => {
    const harness = await startHarness();
    const device = harness.device();
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    const request = device.control('jarvis.live.hangup', {});
    await device.waitFor(() => device.results.has(request), 'the control result');
    expect(device.results.get(request)).toEqual({ type: 'jarvis.live.control.result', for: 'jarvis.live.hangup', requestId: request, result: { status: 'rejected', reason: 'not_live' } });
    device.sendTyped('Too early');
    expect(device.typed.view().phase).toBe('editing');
    expect(harness.service.creates).toEqual([]);
    expect(harness.store.created).toEqual([]);
  });
});

describe('Live entry: End before ready', () => {
  it('stops a call whose conversation is still being created: nothing reaches Foundry, no ready is sent, the conversation ends once', async () => {
    const harness = await startHarness();
    const gate = harness.store.hold();
    harness.gates.push(gate);
    const device = harness.device();
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(1));
    await until(() => harness.store.created.length === 1, 'the conversation request');
    device.end();
    await closed(device);
    gate.release();
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
    await quiet();
    expect(device.of('jarvis.live.ended')).toEqual([{ type: 'jarvis.live.ended', reason: 'end' }]);
    expect(device.of('jarvis.live.ready')).toEqual([]);
    expect(harness.store.ended).toEqual([{ id: '1', usage: { allowWallClockFallback: false } }]);
    expect(harness.binds).toEqual([]);
    expect(harness.service.creates).toEqual([]);
    expect(harness.service.sessionIds()).toEqual([]);
  });

  it('stops a call whose Foundry session is still being created: the late session is closed exactly once and the device never gets ready', async () => {
    const harness = await startHarness();
    const held = harness.service.holdNextCreate();
    harness.gates.push(held);
    const device = harness.device();
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(1));
    await until(() => harness.binds.length === 1, 'the grant to be minted');
    await quiet(75);
    expect(harness.service.creates).toEqual([]);
    device.end();
    await closed(device);
    expect(device.of('jarvis.live.ended')).toEqual([expect.objectContaining({ type: 'jarvis.live.ended', reason: 'end' })]);

    held.release();
    await until(() => harness.service.sessionIds().length === 1, 'the late Foundry session');
    const sessionId = harness.sid();
    // The broker saw its call end while the create was in flight, so it hands the late session to the host's orphan close.
    await until(() => harness.closes(sessionId) === 1, 'the orphan close request');
    harness.service.closeSession(sessionId, 'close_requested', { input_tokens: 12 });
    await until(() => harness.logged('voice.live_entry.orphan_closed') === 1, 'the orphan close to be confirmed');
    await quiet();
    expect(harness.closes(sessionId)).toBe(1);
    expect(harness.service.sessionIds()).toEqual([sessionId]);
    expect(device.of('jarvis.live.ready')).toEqual([]);
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
    expect(harness.store.ended).toHaveLength(1);
  });
});

describe('Live entry: a dropped sideband, a stale reconnect and the orphan cleanup', () => {
  async function dropped(harness: Harness, device: LiveDevice, sessionId: string): Promise<void> {
    harness.service.dropSideband(sessionId);
    await device.waitFor(() => device.of('jarvis.live.state').some(frame => frame.state === 'degraded'), 'the degraded state');
  }
  async function failedReattach(harness: Harness, delay: number): Promise<void> {
    harness.service.failNextAttach(503);
    const before = harness.refusedAttaches();
    // The broker arms the next timer a moment after the previous attach settled, so keep moving the manual clock until this one was refused.
    await until(() => {
      if (harness.refusedAttaches() === before + 1) return true;
      harness.clock.advance(delay);
      return false;
    }, 'the refused reattach');
  }

  it('recovers on the same Foundry session when the sideband comes back, with no second session and no close', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    await dropped(harness, device, call.sessionId);
    expect(device.of('jarvis.live.state')).toEqual([expect.objectContaining({ state: 'degraded', grantId: call.grantId, epoch: 1 })]);
    await until(() => {
      if (device.of('jarvis.live.state').some(frame => frame.state === 'live')) return true;
      harness.clock.advance(PROPOSED_LIVE_BOUNDS.reattachDelaysMs[0]!);
      return false;
    }, 'the live state again');
    expect(device.state()).toBe('live');
    expect(harness.service.creates).toHaveLength(1);
    expect(harness.closes(call.sessionId)).toBe(0);
    expect(harness.store.ended).toEqual([]);
  });

  it('gives up after three refused reattaches, closes the unreachable session once through the broker cleanup, and a new offer is a new epoch', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    await dropped(harness, device, call.sessionId);
    for (const delay of PROPOSED_LIVE_BOUNDS.reattachDelaysMs) await failedReattach(harness, delay);
    await device.waitFor(() => device.state() === 'between', 'the epoch to end');
    expect(device.of('jarvis.live.session.ended')).toEqual([expect.objectContaining({ reason: 'sideband_lost', reconnectable: true, epoch: 1, grantId: call.grantId })]);

    // The broker could not tell Foundry (no sideband), so it reports the session as an orphan and the host closes it, once, bounded.
    await until(() => harness.closes(call.sessionId) === 1, 'the orphan close request');
    harness.service.closeSession(call.sessionId, 'close_requested', { input_tokens: 12 });
    await until(() => harness.logged('voice.live_entry.orphan_closed') === 1, 'the orphan close to be confirmed');
    expect(harness.logged('voice.live_entry.orphan_unconfirmed')).toBe(0);

    device.offer(offerSdp(2));
    await device.waitFor(() => device.state() === 'live', 'the second epoch');
    expect(device.binding()).toMatchObject({ grantId: call.grantId, epoch: 2 });
    expect(harness.service.creates).toHaveLength(2);
    const second = harness.sid();
    expect(second).not.toBe(call.sessionId);
    await until(() => harness.service.attached(second), 'the second sideband');
    // The new offer arrived in time: the wait it answered ends nothing.
    harness.clock.advance(PROPOSED_LIVE_BOUNDS.reofferMs);
    await quiet();
    expect(device.of('jarvis.live.ended')).toEqual([]);
    device.end();
    await closed(device);
    await until(() => harness.closes(second) === 1, 'the second session to be closed');
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
    await quiet();
    expect(harness.closes(call.sessionId)).toBe(1);
    expect(harness.closes(second)).toBe(1);
    expect(harness.store.ended).toHaveLength(1);
  });

  it.each(['the sideband cannot be reattached', 'Foundry reports the connection lost'])(
    'ends the call but keeps the conversation when %s and no new offer follows, so Dan can return to it',
    async loss => {
      const harness = await startHarness();
      const device = harness.device();
      const call = await enter(harness, device);
      if (loss === 'Foundry reports the connection lost') harness.service.closeSession(call.sessionId, 'connection_lost');
      else {
        await dropped(harness, device, call.sessionId);
        for (const delay of PROPOSED_LIVE_BOUNDS.reattachDelaysMs) await failedReattach(harness, delay);
      }
      await device.waitFor(() => device.state() === 'between', 'the epoch to end');
      harness.clock.advance(PROPOSED_LIVE_BOUNDS.reofferMs - 1);
      await quiet();
      expect(device.of('jarvis.live.ended')).toEqual([]);
      expect(device.closedWith()).toBeUndefined();

      harness.clock.advance(1);
      await closed(device);
      expect(device.of('jarvis.live.ended')).toEqual([expect.objectContaining({ reason: 'session_lost', grantId: call.grantId })]);
      await quiet();
      expect(harness.store.ended).toEqual([]);

      // Nothing waits for Foundry to confirm the first session: the return opens at once, with a grant of its own.
      const next = harness.device();
      await next.waitFor(() => next.state() === 'entry', 'the entry frame');
      next.offer(offerSdp(2), { resume: call.jarvisSessionId });
      await next.waitFor(() => next.state() === 'live', 'jarvis.live.ready');
      expect(next.binding()).toMatchObject({ jarvisSessionId: call.jarvisSessionId, epoch: 1 });
      expect(next.binding()!.grantId).not.toBe(call.grantId);
      expect(harness.sid()).not.toBe(call.sessionId);
      expect(harness.store.created).toHaveLength(1);
      await until(() => harness.service.attached(harness.sid()), 'the sideband');

      // The unreachable session is never confirmed closed. Its cleanup gives up on its own without touching the new call.
      if (loss === 'the sideband cannot be reattached') {
        await until(() => {
          if (harness.logged('voice.live_entry.orphan_unconfirmed') === 1) return true;
          harness.clock.advance(250);
          return false;
        }, 'the unconfirmed orphan');
        expect(harness.logged('voice.live_entry.orphan_closed')).toBe(0);
        expect(next.of('jarvis.live.ended')).toEqual([]);
        expect(next.state()).toBe('live');
      }
      expect(harness.store.ended).toEqual([]);
    },
  );

  it('waits for work that outlives the lost session before it ends the call, and never stops it', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the provider turn');
    harness.service.closeSession(call.sessionId, 'connection_lost');
    await device.waitFor(() => device.state() === 'between', 'the epoch to end');

    for (let window = 0; window < 3; window += 1) harness.clock.advance(PROPOSED_LIVE_BOUNDS.reofferMs);
    await quiet();
    expect(device.of('jarvis.live.ended')).toEqual([]);
    expect(harness.started[0]!.signal.aborted).toBe(false);
    expect(harness.cancels).toEqual([]);

    harness.held.get('call-1')!('Your next meeting is at ten.');
    await until(() => {
      if (device.of('jarvis.live.ended').length === 1) return true;
      harness.clock.advance(PROPOSED_LIVE_BOUNDS.reofferMs);
      return false;
    }, 'the call to end after the work');
    expect(device.of('jarvis.live.ended')).toEqual([expect.objectContaining({ reason: 'session_lost' })]);
    expect(harness.cancels).toEqual([]);

    // Returning to the kept conversation runs nothing again.
    const back = harness.device();
    await back.waitFor(() => back.state() === 'entry', 'the entry frame');
    back.offer(offerSdp(2), { resume: call.jarvisSessionId });
    await back.waitFor(() => back.state() === 'live', 'jarvis.live.ready');
    await quiet();
    expect(harness.started).toHaveLength(1);
    expect(harness.store.created).toHaveLength(1);
    expect(harness.store.ended).toEqual([]);
  });

  it('keeps an old epoch out of the new call: its end arrives after the new ready and is stale, and its controls are refused', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    device.offer(offerSdp(2));
    await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the second ready');
    await device.waitFor(() => device.stale.length > 0, 'the old epoch frame');
    expect(device.binding()).toMatchObject({ grantId: call.grantId, epoch: 2 });
    // Hold-queue order: nothing about epoch 1 may reach the device before epoch 2's ready, so it cannot end the new call.
    const order = types(device.frames).filter(type => type === 'jarvis.live.ready' || type === 'jarvis.live.session.ended');
    expect(order).toEqual(['jarvis.live.ready', 'jarvis.live.ready', 'jarvis.live.session.ended']);
    expect(device.stale).toEqual([expect.objectContaining({ type: 'jarvis.live.session.ended', reason: 'replaced', epoch: 1 })]);
    expect(device.state()).toBe('live');
    await until(() => harness.closes(call.sessionId) === 1, 'the old session to be closed');
    expect(harness.service.creates).toHaveLength(2);

    const old = device.control('jarvis.live.stop', { target: { kind: 'speech' } }, { epoch: 1 });
    await device.waitFor(() => device.results.has(old), 'the old-epoch result');
    expect(device.results.get(old)).toMatchObject({ result: { status: 'rejected', reason: 'stale_epoch' } });
    await quiet();
    expect(harness.store.ended).toEqual([]);
    expect(harness.store.created).toHaveLength(1);
  });
});

describe('Live entry: the broker\'s grant on every envelope and one closer per orphan', () => {
  const unconfirmed = (harness: Harness, why: string) => harness.logs.filter(line => line.includes('"msg":"voice.live_entry.orphan_unconfirmed"') && line.includes(`"why":"${why}"`)).length;
  const outcomes = (harness: Harness) => harness.logged('voice.live_entry.orphan_closed') + harness.logged('voice.live_entry.orphan_unconfirmed');
  // Moves the manual clock a step at a time until the check holds: the broker arms its next timer a moment after the last one fired.
  const advanceUntil = (harness: Harness, ms: number, check: () => boolean, what: string) => until(() => {
    if (check()) return true;
    harness.clock.advance(ms);
    return false;
  }, what);

  it.each([
    { client: 'iPhone', token: iphoneToken, scope: 'iphone' },
    { client: 'Windows', token: windowsToken, scope: 'windows' },
  ])('$client: ready carries the broker\'s session, grant and epoch on connect and on resume, one grant authors both Foundry bodies, and the control envelope is that binding', async ({ token, scope }) => {
    const harness = await startHarness();
    const device = harness.device({ token, path: '/voice/live' });
    await enter(harness, device);
    const grant = harness.binds[0]!.grant;
    expect(grant.origin).toBe(scope);
    const envelope = (epoch: number) => ({ type: 'jarvis.live.ready', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch, sdpAnswer: expect.stringContaining('v=0'), video: false });
    expect(device.of('jarvis.live.ready')).toEqual([envelope(1)]);

    device.offer(offerSdp(2));
    await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the resumed ready');
    expect(device.of('jarvis.live.ready')).toEqual([envelope(1), envelope(2)]);
    // The same grant on resume: nothing was minted or bound a second time, and the server authored the Foundry body once and sent it twice.
    expect(harness.binds).toHaveLength(1);
    expect(harness.configGrants).toEqual([grant]);
    expect(harness.service.creates.map(created => created.session)).toEqual([harness.sessionConfig(), harness.sessionConfig()]);

    const current = device.control('jarvis.live.stop', { target: { kind: 'speech' } });
    const previous = device.control('jarvis.live.stop', { target: { kind: 'speech' } }, { epoch: 1 });
    await device.waitFor(() => device.results.has(current) && device.results.has(previous), 'both control results');
    expect(device.results.get(current)).toMatchObject({ type: 'jarvis.live.control.result', for: 'jarvis.live.stop', requestId: current });
    expect((device.results.get(current)!.result as Frame).status).not.toBe('rejected');
    expect(device.results.get(previous)).toMatchObject({ result: { status: 'rejected', reason: 'stale_epoch' } });
  });

  it('a create that finishes after its deadline is one orphan with one closer: the device was already sent to the ordinary route, and nothing closes it twice', async () => {
    const harness = await startHarness();
    const held = harness.service.holdNextCreate();
    harness.gates.push(held);
    harness.ignoreNextCreateAbort();
    const device = harness.device();
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(1));
    await until(() => harness.binds.length === 1, 'the grant to be minted');
    await advanceUntil(harness, PROPOSED_LIVE_BOUNDS.createMs, () => device.of('jarvis.live.refused').length === 1, 'the refusal at the create deadline');
    expect(device.of('jarvis.live.refused')).toEqual([{ type: 'jarvis.live.refused', status: 'fallback', reason: 'create_failed' }]);
    await closed(device);
    expect(harness.logged('voice.live_entry.orphan_reported')).toBe(0);

    held.release();
    await until(() => harness.service.sessionIds().length === 1, 'the late Foundry session');
    const sessionId = harness.sid();
    await until(() => harness.closes(sessionId) === 1, 'the closer\'s session.close');
    harness.service.closeSession(sessionId, 'close_requested', { input_tokens: 5 });
    await until(() => harness.logged('voice.live_entry.orphan_closed') === 1, 'the close to be confirmed');
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
    await quiet();
    expect(harness.closes(sessionId)).toBe(1);
    expect(harness.logged('voice.live_entry.orphan_reported')).toBe(1);
    expect(outcomes(harness)).toBe(1);
    expect(device.of('jarvis.live.ready')).toEqual([]);
  });

  it('a sideband attach that fails, or comes back after its deadline, leaves one orphan and one closer each, never a ready and never a second close', async () => {
    const harness = await startHarness();
    harness.service.failNextAttach(503);
    const first = harness.device();
    await first.waitFor(() => first.state() === 'entry', 'the entry frame');
    first.offer(offerSdp(1));
    await first.waitFor(() => first.of('jarvis.live.refused').length === 1, 'the refusal');
    expect(first.of('jarvis.live.refused')).toEqual([{ type: 'jarvis.live.refused', status: 'fallback', reason: 'sideband_unavailable' }]);
    const failed = harness.sid();
    await until(() => harness.closes(failed) === 1, 'the closer\'s session.close');
    harness.service.closeSession(failed, 'close_requested');
    await until(() => harness.logged('voice.live_entry.orphan_closed') === 1, 'the close to be confirmed');

    const gate = harness.holdNextAttach();
    harness.gates.push(gate);
    const second = harness.device();
    await second.waitFor(() => second.state() === 'entry', 'the second entry frame');
    second.offer(offerSdp(1));
    await until(() => harness.service.sessionIds().length === 2, 'the second Foundry session');
    const late = harness.sid();
    await advanceUntil(harness, PROPOSED_LIVE_BOUNDS.attachMs, () => second.of('jarvis.live.refused').length === 1, 'the refusal at the attach deadline');
    expect(second.of('jarvis.live.refused')).toEqual([{ type: 'jarvis.live.refused', status: 'fallback', reason: 'sideband_unavailable' }]);
    await until(() => harness.closes(late) === 1, 'the closer\'s session.close');
    harness.service.closeSession(late, 'close_requested');
    await until(() => harness.logged('voice.live_entry.orphan_closed') === 2, 'the close to be confirmed');
    gate.release();
    await quiet(75);
    expect(first.of('jarvis.live.ready')).toEqual([]);
    expect(second.of('jarvis.live.ready')).toEqual([]);
    expect(harness.closes(failed)).toBe(1);
    expect(harness.closes(late)).toBe(1);
    expect(harness.logged('voice.live_entry.orphan_reported')).toBe(2);
    expect(outcomes(harness)).toBe(2);
  });

  it('a close Foundry never confirms is retried on the reattach schedule and then reported unconfirmed once: End did not wait, and nothing says closed', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    device.end();
    await closed(device);
    // The device was told at once: the cleanup is not on its path.
    expect(device.of('jarvis.live.ended')).toEqual([{ type: 'jarvis.live.ended', reason: 'end', jarvisSessionId: call.jarvisSessionId, grantId: call.grantId }]);
    await until(() => harness.closes(call.sessionId) === 1, 'session.close at Foundry');
    expect(harness.logged('voice.live_entry.orphan_reported')).toBe(0);
    expect(harness.logged('voice.live_entry.epoch_ended')).toBe(1);

    // Small steps: one jump past an attach deadline would make that attach the failure instead of the missing confirmation.
    const step = (check: () => boolean, what: string) => advanceUntil(harness, 250, check, what);
    await step(() => harness.logged('voice.live_entry.orphan_reported') === 1, 'the broker\'s close deadline');
    // One attempt, then one more after each reattach delay: a close that was sent but never confirmed is asked for again.
    for (let attempt = 1; attempt <= PROPOSED_LIVE_BOUNDS.reattachDelaysMs.length + 1; attempt += 1) {
      await step(() => harness.closes(call.sessionId) === 1 + attempt, `the closer's session.close, attempt ${attempt}`);
      expect(outcomes(harness)).toBe(0);
      await step(() => harness.logged('voice.live_entry.orphan_attempt') === attempt, `the closer's close deadline, attempt ${attempt}`);
    }
    await until(() => outcomes(harness) === 1, 'the unconfirmed outcome');
    await quiet();
    expect(harness.logged('voice.live_entry.orphan_reported')).toBe(1);
    expect(unconfirmed(harness, 'no_confirmation')).toBe(1);
    expect(harness.logs.some(line => line.includes('"msg":"voice.live_entry.orphan_unconfirmed"') && line.includes('"attempts":4'))).toBe(true);
    expect(harness.logged('voice.live_entry.orphan_closed')).toBe(0);
    // The broker's own session.close, then one per closer attempt.
    expect(harness.closes(call.sessionId)).toBe(1 + PROPOSED_LIVE_BOUNDS.reattachDelaysMs.length + 1);
    expect(harness.store.ended).toHaveLength(1);
  });

  it('a hangup that lands after the sideband dropped is closed by a retried orphan close, and the log tells a session Foundry closed from one it did not', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    harness.service.dropSideband(call.sessionId);
    await device.waitFor(() => device.of('jarvis.live.state').some(frame => frame.state === 'degraded'), 'the degraded state');
    expect(harness.logs.some(line => line.includes('"msg":"voice.live_entry.sideband"') && line.includes('"outcome":"dropped"') && line.includes('"closeCode":1006'))).toBe(true);

    // The first attach to put the close on is refused, the second is let through: the incident's shape.
    harness.service.failNextAttach(503);
    device.end();
    await closed(device);
    await until(() => harness.logged('voice.live_entry.orphan_reported') === 1, 'the orphan');
    await until(() => harness.logs.some(line => line.includes('"msg":"voice.live_entry.orphan_attempt"') && line.includes('"why":"attach_rejected"') && line.includes('"httpStatus":503')), 'the refused first attempt');
    expect(harness.closes(call.sessionId)).toBe(0);
    expect(outcomes(harness)).toBe(0);
    await advanceUntil(harness, 250, () => harness.closes(call.sessionId) === 1, 'the retry after the first reattach delay');
    harness.service.closeSession(call.sessionId, 'close_requested', { seconds: 46 });
    await until(() => harness.logged('voice.live_entry.orphan_closed') === 1, 'the close to be confirmed');
    expect(harness.logs.some(line => line.includes('"msg":"voice.live_entry.orphan_closed"') && line.includes('"attempts":2'))).toBe(true);
    // Foundry's own reason and provider-reported duration are on the line that says the session is closed, as on a sideband close.
    expect(harness.logs.some(line => line.includes('"msg":"voice.live_entry.orphan_closed"') && line.includes('"reason":"close_requested"') && line.includes('"seconds":46'))).toBe(true);
    expect(harness.logged('voice.live_entry.orphan_unconfirmed')).toBe(0);
    expect(harness.logs.some(line => line.includes(call.sessionId))).toBe(false);
  });

  it('a device lost while the sideband is down still gets its Foundry session closed: one orphan, one confirmed closer, and the conversation kept for its return', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    harness.service.dropSideband(call.sessionId);
    await device.waitFor(() => device.of('jarvis.live.state').some(frame => frame.state === 'degraded'), 'the degraded state');
    device.close();
    await until(() => harness.logged('voice.live_entry.orphan_reported') === 1, 'the orphan');
    await until(() => harness.closes(call.sessionId) === 1, 'the closer\'s session.close');
    expect(outcomes(harness)).toBe(0);
    harness.service.closeSession(call.sessionId, 'close_requested', { seconds: 30 });
    await until(() => harness.logged('voice.live_entry.orphan_closed') === 1, 'the close to be confirmed');
    await quiet();
    expect(harness.logged('voice.live_entry.orphan_reported')).toBe(1);
    expect(harness.closes(call.sessionId)).toBe(1);
    expect(unconfirmed(harness, 'no_confirmation') + unconfirmed(harness, 'attach_timeout')).toBe(0);
    expect(harness.logs.some(line => line.includes('"msg":"voice.live_entry.orphan_closed"') && line.includes('"seconds":30'))).toBe(true);
    expect(harness.store.ended).toEqual([]);
  });

  it('an End while the sideband attach is still in flight closes the Foundry session once: the device never gets ready, and the late link is dropped', async () => {
    const harness = await startHarness();
    const gate = harness.holdNextAttach();
    harness.gates.push(gate);
    const device = harness.device();
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(1));
    await until(() => harness.service.sessionIds().length === 1, 'the Foundry session');
    const sessionId = harness.sid();
    device.end();
    await closed(device);
    await until(() => harness.closes(sessionId) === 1, 'the closer\'s session.close');
    harness.service.closeSession(sessionId, 'close_requested', { seconds: 15 });
    await until(() => harness.logged('voice.live_entry.orphan_closed') === 1, 'the close to be confirmed');
    gate.release();
    await quiet(75);
    expect(device.of('jarvis.live.ready')).toEqual([]);
    expect(harness.closes(sessionId)).toBe(1);
    expect(harness.logged('voice.live_entry.orphan_reported')).toBe(1);
    expect(outcomes(harness)).toBe(1);
  });

  it('the log sets Foundry\'s own seconds beside the seconds this host measured, and a bare session.closed is still logged as the close it is', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    harness.clock.advance(60_000);
    harness.service.emit(call.sessionId, { type: 'session.usage.updated', usage: { seconds: 60 } });
    await until(() => harness.logged('voice.live_entry.session_usage') === 1, 'the cumulative usage');
    harness.clock.advance(156_400);
    device.end();
    await closed(device);
    await until(() => harness.closes(call.sessionId) === 1, 'session.close at Foundry');
    harness.service.closeSession(call.sessionId, 'close_requested', { seconds: 216 });
    await until(() => harness.logged('voice.live_entry.session_closed') === 1, 'the confirmed close');
    const line = (message: string) => harness.logs.find(entry => entry.includes(`"msg":"${message}"`)) ?? '';
    expect(line('voice.live_entry.session_usage')).toContain('"seconds":60');
    expect(line('voice.live_entry.epoch_ended')).toContain('"callSeconds":216.4');
    expect(line('voice.live_entry.session_closed')).toContain('"reason":"close_requested"');
    expect(line('voice.live_entry.session_closed')).toContain('"seconds":216');
    expect(line('voice.live_entry.session_closed')).toContain('"callSeconds":216.4');
    expect(harness.logged('voice.live_entry.orphan_reported')).toBe(0);

    const bare = await startHarness();
    const other = bare.device();
    const second = await enter(bare, other);
    bare.service.emit(second.sessionId, { type: 'session.closed' });
    await until(() => bare.logged('voice.live_entry.session_closed') === 1, 'the bare close');
    expect(bare.logs.find(entry => entry.includes('"msg":"voice.live_entry.session_closed"'))).toContain('"reason":"unknown"');
    expect(bare.logs.find(entry => entry.includes('"msg":"voice.live_entry.session_closed"'))).not.toContain('"seconds"');
  });

  it('a teardown while a closer is running waits for it, once: the shutdown ends when Foundry confirms and the close is not repeated', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    harness.service.dropSideband(call.sessionId);
    await device.waitFor(() => device.of('jarvis.live.state').some(frame => frame.state === 'degraded'), 'the degraded state');
    // Every reattach is refused, so the broker gives the session up with no sideband to close it on: an orphan, one closer.
    for (const delay of PROPOSED_LIVE_BOUNDS.reattachDelaysMs) {
      harness.service.failNextAttach(503);
      const before = harness.refusedAttaches();
      await advanceUntil(harness, delay, () => harness.refusedAttaches() === before + 1, 'the refused reattach');
    }
    await device.waitFor(() => device.state() === 'between', 'the epoch to end');
    await until(() => harness.closes(call.sessionId) === 1, 'the closer\'s session.close');
    expect(harness.logged('voice.live_entry.orphan_closed')).toBe(0);

    let down = false;
    const shutdown = harness.app.close().then(() => { down = true; });
    await quiet(75);
    expect(down).toBe(false);
    expect(harness.logged('voice.live_entry.orphan_closed')).toBe(0);
    harness.service.closeSession(call.sessionId, 'close_requested');
    await shutdown;
    expect(harness.logged('voice.live_entry.orphan_closed')).toBe(1);
    expect(harness.closes(call.sessionId)).toBe(1);
    expect(harness.logged('voice.live_entry.orphan_reported')).toBe(1);
    expect(outcomes(harness)).toBe(1);
  });

  it('a stopping service does not wait for Foundry to confirm the call it just closed', async () => {
    const harness = await startHarness({ usage: true });
    const device = harness.device();
    const call = await enter(harness, device);

    await harness.app.close();

    await until(() => harness.closes(call.sessionId) === 1, 'session.close');
    expect(harness.usageRows()).toMatchObject([{ closure: 'unconfirmed' }]);
  });

  it('a stopping service gives up on a close of its own inside the shutdown deadline, and the row stays unconfirmed', async () => {
    const harness = await startHarness({ usage: true });
    const device = harness.device();
    const call = await enter(harness, device);
    harness.service.dropSideband(call.sessionId);
    await device.waitFor(() => device.of('jarvis.live.state').some(frame => frame.state === 'degraded'), 'the degraded state');

    let down = false;
    const shutdown = harness.app.close().then(() => { down = true; });
    await until(() => harness.closes(call.sessionId) === 1, 'the closer\'s session.close');
    await quiet(75);
    expect(down).toBe(false);
    harness.clock.advance(3_000);
    await shutdown;
    expect(harness.logged('voice.live_entry.orphan_closed')).toBe(0);
    expect(harness.usageRows()).toMatchObject([{ closure: 'unconfirmed' }]);
  });

  // A create may take 8 s and a database write may never end; the process stops the service at 5 s.
  it.each(['a Foundry create still pending', 'a Usage write that never settles'] as const)(
    'a stopping service waits no longer than its one shutdown wait for %s', async hung => {
      const creating = hung === 'a Foundry create still pending';
      const harness = await startHarness({ usage: creating ? true : 'hung' });
      const device = harness.device();
      const held = creating ? harness.service.holdNextCreate() : undefined;
      if (held) {
        harness.gates.push(held);
        await device.waitFor(() => device.state() === 'entry', 'the entry frame');
        device.offer(offerSdp(1));
        await until(() => harness.binds.length === 1, 'the grant to be minted');
      } else {
        await enter(harness, device);
      }

      let down = false;
      const shutdown = harness.app.close().then(() => { down = true; });
      await quiet(75);
      expect(down).toBe(false);
      harness.clock.advance(3_000);
      await shutdown;

      if (held) {
        // The session Foundry creates afterwards is still closed, once.
        held.release();
        await until(() => harness.service.sessionIds().length === 1, 'the late Foundry session');
        await until(() => harness.closes(harness.sid()) === 1, 'the orphan close request');
      }
      expect(harness.started).toHaveLength(0);
    });

  describe('Usage: the host records each provider session once', () => {
    const sessionsOf = (...calls: ReadonlyArray<{ readonly sessionId: string }>) => calls.map(call => call.sessionId);
    // The provider session id is the key of the row and is nothing a client or a log may see.
    const keepsProviderIdsInternal = (harness: Harness, devices: readonly LiveDevice[], ids: readonly string[]) => {
      const everything = [...harness.logs, ...devices.flatMap(device => device.frames.map(frame => JSON.stringify(frame)))];
      for (const id of ids) expect(everything.some(text => text.includes(id))).toBe(false);
    };

    it('records two ended calls with the provider seconds apart from the host\'s elapsed seconds and closure unconfirmed, then each receipt confirms its own row once', async () => {
      const harness = await startHarness({ usage: true });
      const ended = async (seconds: number, elapsedMs: number, count: number) => {
        const device = harness.device();
        const call = await enter(harness, device);
        harness.clock.advance(60_000);
        harness.service.emit(call.sessionId, { type: 'session.usage.updated', usage: { seconds } });
        await until(() => harness.logged('voice.live_entry.session_usage') === count, 'the cumulative usage');
        harness.clock.advance(elapsedMs - 60_000);
        device.end();
        await closed(device);
        await until(() => harness.logged('voice.live_entry.epoch_ended') === count, 'the epoch to end');
        await until(() => harness.closes(call.sessionId) === 1, 'session.close at Foundry');
        return { call, device };
      };
      const a = await ended(216, 291_400, 1);
      const b = await ended(46, 61_400, 2);
      await until(() => harness.usageRows().length === 2 && harness.usageRows().every(row => row.endedAt !== null), 'both rows to be recorded');

      // No receipt yet: the provider's seconds are known and the host's elapsed seconds are its own estimate, and nothing is confirmed.
      expect(harness.usageRows().map(row => row.providerSessionId).sort()).toEqual(sessionsOf(a.call, b.call).sort());
      expect(summarizeLiveUsage(harness.usageRows())).toMatchObject({
        calls: 2, providerSeconds: 262, elapsedSeconds: 352.8, unreportedCalls: 0, unconfirmedCalls: 2, mayStillBeCharging: true,
        cost: { status: 'unverified', usd: null, dkk: null },
      });
      expect(harness.usageRows().every(row => !row.providerSecondsFinal && row.closure === 'unconfirmed')).toBe(true);

      // Whether a receipt arrives on the sideband or through the orphan closer depends on the call's teardown; the row is the same.
      harness.service.closeSession(a.call.sessionId, 'close_requested', { seconds: 216 });
      await until(() => harness.usageRows().filter(row => row.closure === 'confirmed').length === 1, 'the first row to confirm');
      expect(summarizeLiveUsage(harness.usageRows())).toMatchObject({ providerSeconds: 262, unconfirmedCalls: 1, mayStillBeCharging: true });
      harness.service.closeSession(b.call.sessionId, 'close_requested', { seconds: 46 });
      await until(() => harness.usageRows().every(row => row.closure === 'confirmed'), 'the second row to confirm');
      expect(summarizeLiveUsage(harness.usageRows())).toMatchObject({ calls: 2, providerSeconds: 262, unconfirmedCalls: 0, mayStillBeCharging: false });
      expect(harness.usageRows().map(row => [row.providerSeconds, row.providerSecondsFinal]).sort()).toEqual([[216, true], [46, true]].sort());
      keepsProviderIdsInternal(harness, [a.device, b.device], sessionsOf(a.call, b.call));
    });

    // UNPROVEN on Foundry: whether an idle video section or a shared track bills. What the host does is fixed here: its row has no video field,
    // so a call that reserved video and shared it is recorded as the provider reports it, exactly as an audio call is. SIMULATED: the figures.
    it('records a call that reserved video and switched sources exactly as an audio call: the provider seconds and the closure, with no video line or estimate', async () => {
      const harness = await startHarness({ usage: true });
      const reservedDevice = harness.device();
      await reservedDevice.waitFor(() => reservedDevice.state() === 'entry', 'the entry frame');
      reservedDevice.offer(offerSdp(1, ['audio', 'video', 'application']), { reserveVideo: true });
      await reservedDevice.waitFor(() => reservedDevice.state() === 'live', 'jarvis.live.ready');
      const reserved = { ...reservedDevice.binding()!, sessionId: harness.sid() };
      await until(() => harness.service.attached(reserved.sessionId), 'the sideband');
      for (const [source, state] of [['camera', 'started'], ['screen', 'started'], ['screen', 'stopped']] as const) {
        const id = reservedDevice.control('jarvis.live.share', { source, state });
        await reservedDevice.waitFor(() => reservedDevice.results.has(id), `the ${source} ${state} result`);
        expect(reservedDevice.results.get(id)!.result).toMatchObject({ status: 'applied' });
      }
      reservedDevice.end();
      await closed(reservedDevice);
      await until(() => harness.closes(reserved.sessionId) === 1, 'session.close at Foundry');
      harness.service.closeSession(reserved.sessionId, 'close_requested', { seconds: 90 });

      const audioDevice = harness.device();
      const audio = await enter(harness, audioDevice);
      audioDevice.end();
      await closed(audioDevice);
      await until(() => harness.closes(audio.sessionId) === 1, 'session.close at Foundry');
      harness.service.closeSession(audio.sessionId, 'close_requested', { seconds: 90 });

      await until(() => harness.usageRows().length === 2 && harness.usageRows().every(row => row.closure === 'confirmed'), 'both rows to confirm');
      const [first, second] = harness.usageRows();
      expect(Object.keys(first!).sort()).toEqual(Object.keys(second!).sort());
      expect(harness.usageRows().map(row => [row.providerSeconds, row.providerSecondsFinal, row.closure])).toEqual([[90, true, 'confirmed'], [90, true, 'confirmed']]);
      expect(summarizeLiveUsage(harness.usageRows())).toMatchObject({ calls: 2, providerSeconds: 180, unconfirmedCalls: 0, cost: { status: 'unverified', usd: null, dkk: null } });
    });

    it('records a duplicated close signal once and never reads an unknown duration as zero', async () => {
      const harness = await startHarness({ usage: true });
      const knownDevice = harness.device();
      const known = await enter(harness, knownDevice);
      harness.service.emit(known.sessionId, { type: 'session.usage.updated', usage: { seconds: 60 } });
      await until(() => harness.logged('voice.live_entry.session_usage') === 1, 'the cumulative usage');
      knownDevice.end();
      await closed(knownDevice);
      await until(() => harness.closes(known.sessionId) === 1, 'session.close at Foundry');
      // Foundry's receipt twice, the second with another figure: the first final figure stands and nothing is added.
      harness.service.emit(known.sessionId, { type: 'session.closed', reason: 'close_requested', usage: { seconds: 216 } });
      harness.service.emit(known.sessionId, { type: 'session.closed', reason: 'close_requested', usage: { seconds: 999 } });
      await until(() => harness.usageRows().some(row => row.closure === 'confirmed'), 'the receipt to be recorded');
      await quiet();
      // Both receipts did reach the recorder, so the single sealed figure below is the row's doing and not the broker's.
      expect(harness.observations.filter(o => o.providerSessionId === known.sessionId && o.providerSecondsFinal === true).map(o => o.providerSeconds)).toEqual([216, 999]);
      expect(harness.usageRows()).toHaveLength(1);
      expect(harness.usageRows()[0]).toMatchObject({ providerSessionId: known.sessionId, epoch: 1, closure: 'confirmed', providerSeconds: 216, providerSecondsFinal: true });
      expect(summarizeLiveUsage(harness.usageRows())).toMatchObject({ calls: 1, providerSeconds: 216, unreportedCalls: 0, unconfirmedCalls: 0, mayStillBeCharging: false });

      // A call whose provider never reported a duration: confirmed, but its seconds are unknown, not zero.
      const silentDevice = harness.device();
      const silent = await enter(harness, silentDevice);
      silentDevice.end();
      await closed(silentDevice);
      await until(() => harness.closes(silent.sessionId) === 1, 'session.close at Foundry');
      harness.service.closeSession(silent.sessionId, 'close_requested');
      await until(() => harness.usageRows().find(row => row.providerSessionId === silent.sessionId)?.closure === 'confirmed', 'the receipt without a duration');
      const silentRow = harness.usageRows().find(row => row.providerSessionId === silent.sessionId)!;
      expect(silentRow).toMatchObject({ providerSeconds: null, providerSecondsFinal: false, closure: 'confirmed' });
      expect(summarizeLiveUsage([silentRow])).toMatchObject({ calls: 1, providerSeconds: null, unreportedCalls: 1, mayStillBeCharging: false });
      expect(summarizeLiveUsage(harness.usageRows())).toMatchObject({ calls: 2, providerSeconds: 216, unreportedCalls: 1 });
      keepsProviderIdsInternal(harness, [knownDevice, silentDevice], sessionsOf(known, silent));
    });

    it('a session the broker never made ready has no epoch: a refused first close stays unconfirmed with no seconds, and the retried close confirms the same row', async () => {
      const harness = await startHarness({ usage: true });
      harness.service.failNextAttach(503);
      const device = harness.device();
      await device.waitFor(() => device.state() === 'entry', 'the entry frame');
      device.offer(offerSdp(1));
      await device.waitFor(() => device.of('jarvis.live.refused').length === 1, 'the refusal');
      const orphan = harness.sid();
      await until(() => harness.closes(orphan) === 1, 'the closer\'s session.close');
      await until(() => harness.usageRows().length === 1, 'the orphan row');
      expect(harness.usageRows()[0]).toMatchObject({ providerSessionId: orphan, epoch: null, closure: 'unconfirmed', providerSeconds: null, providerSecondsFinal: false });
      expect(summarizeLiveUsage(harness.usageRows())).toMatchObject({ calls: 1, providerSeconds: null, unreportedCalls: 1, unconfirmedCalls: 1, mayStillBeCharging: true });

      harness.service.closeSession(orphan, 'close_requested', { seconds: 12 });
      await until(() => harness.logged('voice.live_entry.orphan_closed') === 1, 'the close to be confirmed');
      await until(() => harness.usageRows()[0]?.closure === 'confirmed', 'the row to confirm');
      expect(harness.usageRows()).toHaveLength(1);
      expect(harness.usageRows()[0]).toMatchObject({ providerSessionId: orphan, epoch: null, closure: 'confirmed', providerSeconds: 12, providerSecondsFinal: true });
      keepsProviderIdsInternal(harness, [device], [orphan]);
    });

    it('a close Foundry never confirms leaves the call unconfirmed after every retry: it may still be charging, and one row says so', async () => {
      const harness = await startHarness({ usage: true });
      const device = harness.device();
      const call = await enter(harness, device);
      harness.clock.advance(30_000);
      device.end();
      await closed(device);
      await until(() => harness.closes(call.sessionId) === 1, 'session.close at Foundry');
      const step = (check: () => boolean, what: string) => advanceUntil(harness, 250, check, what);
      await step(() => outcomes(harness) === 1, 'the unconfirmed outcome');
      expect(harness.logged('voice.live_entry.orphan_unconfirmed')).toBe(1);
      await quiet();
      expect(harness.usageRows()).toHaveLength(1);
      expect(harness.usageRows()[0]).toMatchObject({ providerSessionId: call.sessionId, epoch: 1, elapsedSeconds: 30, providerSeconds: null, closure: 'unconfirmed' });
      expect(summarizeLiveUsage(harness.usageRows())).toMatchObject({ calls: 1, providerSeconds: null, elapsedSeconds: 30, unreportedCalls: 1, unconfirmedCalls: 1, mayStillBeCharging: true });
      keepsProviderIdsInternal(harness, [device], [call.sessionId]);
    });

    it('records nothing, and still runs the call, when the host has no usage store', async () => {
      const harness = await startHarness();
      const device = harness.device();
      const call = await enter(harness, device);
      device.end();
      await closed(device);
      await until(() => harness.closes(call.sessionId) === 1, 'session.close at Foundry');
      harness.service.closeSession(call.sessionId, 'close_requested', { seconds: 5 });
      await until(() => harness.logged('voice.live_entry.session_closed') === 1, 'the confirmed close');
      expect(harness.observations).toEqual([]);
    });
  });
});

describe('Live entry: typed text, saved once and handed off once', () => {
  it('a typed Send is saved once under its press id, runs ONE Jarvis work turn, stores its answer before it is spoken, End stops it, and a late answer reaches no session', async () => {
    const harness = await startHarness();
    const device = harness.device();
    // Before any call there is nothing to type into: the host says so, saves nothing and writes nothing.
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(900), text: 'Too early' }));
    await device.waitFor(() => device.of(`${TYPED}.receipt`).length === 1, 'the early receipt');
    expect(device.of(`${TYPED}.receipt`)[0]).toEqual({ type: `${TYPED}.receipt`, clientMessageId: typedId(900), status: 'rejected', reason: 'not_ready' });
    expect(harness.store.messages).toEqual([]);

    const call = await enter(harness, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');

    device.sendTyped('What is next today?');
    await device.waitFor(() => device.typed.view().saved.length === 1, 'the saved receipt');
    await until(() => harness.started.length === 1, 'the work turn');
    // Persistence: Dan's message on the call's own conversation, under his own press id through the shared press API: one receipt, no
    // transport key of its own, so a repeat of the press finds it.
    expect(harness.store.messages).toEqual([{
      id: '1',
      sessionId: call.jarvisSessionId,
      role: 'dan',
      text: 'What is next today?',
      submission: { owner: ownerId.toLowerCase(), id: typedId(1), kind: 'voice' },
    }]);
    expect(device.typed.view().saved).toEqual([{ messageId: '1', text: 'What is next today?' }]);
    // Saved is not answered: nothing has been stored for Jarvis, spoken or written to Foundry yet.
    expect(harness.service.received(call.sessionId).some(isVoiced)).toBe(false);
    harness.held.get(harness.started[0]!.callId)!('Your next meeting is at ten.');
    await until(() => harness.service.received(call.sessionId).filter(isVoiced).length === 1, 'the answer written to Foundry');
    // The answer is a second stored message, keyed on Dan's stored message, and the one work turn is the only one.
    expect(harness.store.messages[1]).toMatchObject({ id: '2', sessionId: call.jarvisSessionId, role: 'jarvis', sourceItemId: 'typed-answer:1' });
    expect(harness.started).toHaveLength(1);

    device.typed.type('And after that?');
    device.typed.send();
    await until(() => harness.started.length === 2, 'the second work turn');
    device.end();
    await closed(device);
    await until(() => harness.closes(call.sessionId) === 1, 'session.close at Foundry');
    expect(harness.started[1]!.signal.aborted).toBe(true);
    // The late answer of a stopped turn is dropped: not one more frame reaches the session, and nothing else starts.
    const before = harness.service.received(call.sessionId).length;
    harness.held.get(harness.started[1]!.callId)!('Too late.');
    await quiet();
    expect(harness.service.received(call.sessionId)).toHaveLength(before);
    expect(harness.service.received(call.sessionId).filter(isVoiced)).toHaveLength(1);
    expect(harness.started).toHaveLength(2);
    expect(harness.service.creates).toHaveLength(1);
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
  });

  it('a press already saved in this call\'s conversation is acknowledged with its first message: no second row, no dispatch, no second pin', async () => {
    const harness = await startHarness();
    const noted = vi.spyOn(harness.app.workContext, 'noteRequest');
    const device = harness.device();
    const call = await enter(harness, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    // The write of this press committed before the connection carrying it was lost; the client sends it again and the call answers
    // with the receipt that is already stored.
    const earlier = await saveVoicePress(harness.store.store, { owner: ownerId, id: typedId(1), sessionId: call.jarvisSessionId, text: 'Open the second tab.' });
    expect(earlier.status).toBe('stored');

    device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: 'Open the second tab.' }));
    await device.waitFor(() => device.of(`${TYPED}.receipt`).length === 1, 'the receipt of the saved press');
    await quiet();
    // Persistence: the first message, not a second one. Delivery of the receipt names it. Nothing was dispatched, pinned or answered.
    expect(device.of(`${TYPED}.receipt`)[0]).toMatchObject({ clientMessageId: typedId(1), status: 'accepted', messageId: '1' });
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    expect(harness.started).toEqual([]);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
    expect(harness.service.received(call.sessionId).some(isVoiced)).toBe(false);
    expect(noted).not.toHaveBeenCalled();
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_saved"') && line.includes('"outcome":"replayed"'))).toHaveLength(1);
    expect(device.closedWith()).toBeUndefined();
  });

  it('a press id reused for other words, or on another call, is refused with a rejected receipt: the call stays open, nothing is dispatched, pinned or answered, and the first message stays the only one', async () => {
    const harness = await startHarness();
    const noted = vi.spyOn(harness.app.workContext, 'noteRequest');
    const first = harness.device();
    await enter(harness, first);
    await first.waitFor(() => first.typed.view().ready, 'typed ready');
    first.sendTyped('Open the second tab.');
    await first.waitFor(() => first.typed.view().saved.length === 1, 'the saved receipt');
    await until(() => harness.started.length === 1, 'the work turn');

    // Another call, a different conversation: the same press id is not that press, whatever the words.
    const second = harness.device();
    await enter(harness, second, 2);
    await second.waitFor(() => second.typed.view().ready, 'typed ready');
    second.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: 'Open the second tab.' }));
    await second.waitFor(() => second.of(`${TYPED}.receipt`).length === 1, 'the refusal');
    expect(second.of(`${TYPED}.receipt`)[0]).toEqual({ type: `${TYPED}.receipt`, clientMessageId: typedId(1), status: 'rejected', reason: 'conflict' });
    expect(second.closedWith()).toBeUndefined();
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_refused"') && line.includes('"outcome":"conflict"') && line.includes('"reason":"conversation"'))).toHaveLength(1);

    // Other words under an id this call's conversation already stored: a different payload, refused the same way. The refusal frees
    // the id, so the words that were saved are then re-acknowledged as the saved press, never rejected.
    const third = harness.device();
    const thirdCall = await enter(harness, third, 3);
    await third.waitFor(() => third.typed.view().ready, 'typed ready');
    await saveVoicePress(harness.store.store, { owner: ownerId, id: typedId(7), sessionId: thirdCall.jarvisSessionId, text: 'Words that were saved.' });
    third.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(7), text: 'Other words.' }));
    await third.waitFor(() => third.of(`${TYPED}.receipt`).length === 1, 'the refusal');
    expect(third.of(`${TYPED}.receipt`)[0]).toMatchObject({ clientMessageId: typedId(7), status: 'rejected', reason: 'conflict' });
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_refused"') && line.includes('"reason":"payload"'))).toHaveLength(1);
    third.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(7), text: 'Words that were saved.' }));
    await third.waitFor(() => third.of(`${TYPED}.receipt`).length === 2, 'the saved receipt');
    expect(third.of(`${TYPED}.receipt`)[1]).toMatchObject({ clientMessageId: typedId(7), status: 'accepted',
      messageId: harness.store.messages.find(message => message.text === 'Words that were saved.')?.id });
    expect(third.closedWith()).toBeUndefined();

    await quiet();
    expect(harness.store.messages.filter(message => message.role === 'dan').map(message => message.text)).toEqual(['Open the second tab.', 'Words that were saved.']);
    expect(harness.started).toHaveLength(1);
    expect(noted.mock.calls).toEqual([[ownerId.toLowerCase(), '1', expect.anything()]]);
  });

  it.each(['unavailable', 'join_refused'] as const)('a press the store cannot commit (%s) is rejected as unavailable on a call that stays open, with no dispatch, no pin and the draft kept', async outcome => {
    const harness = await startHarness();
    const noted = vi.spyOn(harness.app.workContext, 'noteRequest');
    const device = harness.device();
    await enter(harness, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    harness.store.failNextPress(outcome);
    device.sendTyped('Read me the first paragraph.');
    await device.waitFor(() => device.of(`${TYPED}.receipt`).length === 1, 'the refusal');
    await quiet();
    expect(device.of(`${TYPED}.receipt`)[0]).toEqual({ type: `${TYPED}.receipt`, clientMessageId: typedId(1), status: 'rejected', reason: 'unavailable' });
    expect(device.closedWith()).toBeUndefined();
    expect(device.typed.view().saved).toEqual([]);
    expect(device.typed.view().composer).toBe('Read me the first paragraph.');
    expect(harness.store.messages).toEqual([]);
    expect(harness.started).toEqual([]);
    expect(noted).not.toHaveBeenCalled();
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_refused"') && line.includes(`"outcome":"${outcome}"`))).toHaveLength(1);
    expect(harness.logged('voice.live_entry.typed_error')).toBe(0);
    // The call is healthy: the same draft goes through once storage can take it, and runs exactly once.
    device.typed.send();
    await device.waitFor(() => device.typed.view().saved.length === 1, 'the saved receipt');
    await until(() => harness.started.length === 1, 'the work turn');
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
  });

  it('a write that committed with its acknowledgement lost is unknown, not saved: no receipt, no dispatch, no pin, no retry, and the same press on a new call is refused rather than run', async () => {
    const harness = await startHarness();
    const noted = vi.spyOn(harness.app.workContext, 'noteRequest');
    const first = harness.device();
    await enter(harness, first);
    await first.waitFor(() => first.typed.view().ready, 'typed ready');
    harness.store.failNextPress('lost_ack');
    first.sendTyped('Open the second tab.');
    await closed(first);
    await quiet();
    expect(first.closedWith()).toMatchObject({ code: 1011 });
    expect(first.of(`${TYPED}.receipt`)).toEqual([]);
    // The row is in storage; the call does not know it, so it neither claims it nor writes it again.
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    expect(harness.started).toEqual([]);
    expect(noted).not.toHaveBeenCalled();

    // The client sends the draft again on a new call. The press is found in another conversation, so it is neither replayed as
    // saved nor dispatched: it is rejected as a conflict on a call that stays open, and the one stored row stays the only one.
    const second = harness.device();
    await enter(harness, second, 2);
    await second.waitFor(() => second.typed.view().ready, 'typed ready');
    second.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: 'Open the second tab.' }));
    await second.waitFor(() => second.of(`${TYPED}.receipt`).length === 1, 'the refusal');
    await quiet();
    expect(second.of(`${TYPED}.receipt`)[0]).toEqual({ type: `${TYPED}.receipt`, clientMessageId: typedId(1), status: 'rejected', reason: 'conflict' });
    expect(second.closedWith()).toBeUndefined();
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    expect(harness.started).toEqual([]);
    expect(noted).not.toHaveBeenCalled();
  });

  const windowsOrigin = { sessionId: '7c1f1c4e-0a3b-4f5d-9e2a-3b6d8c0f1a21', surface: 'desktop' };
  const mailSelection = { accountId: 'acct-1', threadId: 'thread-1', messageId: 'message-1', revision: 'rev-1' };

  it('a Windows press keeps its origin and mail selection in its identity and never the tab grant: the same press with another grant is the saved one, other context is a conflict', async () => {
    const harness = await startHarness({ bindContext: () => undefined });
    const noted = vi.spyOn(harness.app.workContext, 'noteRequest');
    const device = harness.device({ token: windowsToken, path: '/voice/live' });
    const call = await enter(harness, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    // The other transport stores the press through the same shared API with the same context shape, so this call finds it.
    const context = voicePressContext({ windowsOrigin, mailSelection })!;
    await saveVoicePress(harness.store.store, { owner: ownerId, id: typedId(1), sessionId: call.jarvisSessionId, text: 'Summarise this.', context });

    device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: '  Summarise this.  ', windowsOrigin, mailSelection, windowsTabGrant: 'grant-of-this-connection' }));
    await device.waitFor(() => device.of(`${TYPED}.receipt`).length === 1, 'the receipt of the saved press');
    expect(device.of(`${TYPED}.receipt`)[0]).toMatchObject({ clientMessageId: typedId(1), status: 'accepted', messageId: '1' });

    await saveVoicePress(harness.store.store, { owner: ownerId, id: typedId(2), sessionId: call.jarvisSessionId, text: 'Summarise that.', context });
    device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(2), text: 'Summarise that.', windowsOrigin: { ...windowsOrigin, surface: 'widget' }, mailSelection }));
    await device.waitFor(() => device.of(`${TYPED}.receipt`).length === 2, 'the refusal');
    expect(device.of(`${TYPED}.receipt`)[1]).toEqual({ type: `${TYPED}.receipt`, clientMessageId: typedId(2), status: 'rejected', reason: 'conflict' });
    expect(device.closedWith()).toBeUndefined();
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_refused"') && line.includes('"reason":"payload"'))).toHaveLength(1);
    expect(harness.started).toEqual([]);
    expect(noted).not.toHaveBeenCalled();
  });

  it('a Windows press is stored with the shared context, and a context that is not that shape is refused before anything is written', async () => {
    const harness = await startHarness({ bindContext: () => undefined });
    const first = harness.device({ token: windowsToken, path: '/voice/live' });
    await enter(harness, first);
    await first.waitFor(() => first.typed.view().ready, 'typed ready');
    first.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: 'Summarise this.', windowsOrigin, mailSelection }));
    await first.waitFor(() => first.of(`${TYPED}.receipt`).length === 1, 'the receipt');
    await until(() => harness.started.length === 1, 'the work turn');
    expect(first.of(`${TYPED}.receipt`)[0]).toMatchObject({ status: 'accepted', messageId: '1' });
    expect(harness.store.messages).toEqual([expect.objectContaining({ id: '1', role: 'dan', text: 'Summarise this.', submission: { owner: ownerId.toLowerCase(), id: typedId(1), kind: 'voice' } })]);

    // An origin the shared press cannot name (extra key, a tab on a desktop surface) or a half selection is never silently dropped
    // from the press's identity: it is rejected as a conflict on a call that stays open, and nothing is stored, dispatched or pinned.
    for (const [index, bad] of [
      { windowsOrigin: { ...windowsOrigin, tabId: 'web-7c1f1c4e-0a3b-4f5d-9e2a-3b6d8c0f1a21' } },
      { windowsOrigin: { ...windowsOrigin, extra: true } },
      { mailSelection: { accountId: 'acct-1' } },
    ].entries()) {
      const device = harness.device({ token: windowsToken, path: '/voice/live' });
      await enter(harness, device, index + 2);
      await device.waitFor(() => device.typed.view().ready, 'typed ready');
      device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(10 + index), text: 'Summarise that.', ...bad }));
      await device.waitFor(() => device.of(`${TYPED}.receipt`).length === 1, 'the refusal');
      expect(device.of(`${TYPED}.receipt`)[0]).toEqual({ type: `${TYPED}.receipt`, clientMessageId: typedId(10 + index), status: 'rejected', reason: 'conflict' });
      expect(device.closedWith()).toBeUndefined();
    }
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_refused"') && line.includes('"outcome":"context"'))).toHaveLength(3);
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    expect(harness.started).toHaveLength(1);
  });

  it('a press that stored and then failed before it was dispatched stays saved and unrun: a resend is re-acknowledged, nothing retries, and the receipt proves storage only', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    harness.failNextRun();
    device.sendTyped('Open the second tab.');
    await device.waitFor(() => device.typed.view().saved.length === 1, 'the saved receipt');
    await quiet();
    // Persistence: the row is committed and its receipt reached the client. Nothing started, nothing was answered, nothing was
    // spoken. The saved receipt says none of that, and no later layer says the run failed to the client: that is the evidence gap.
    expect(harness.store.messages).toEqual([expect.objectContaining({ id: '1', role: 'dan', text: 'Open the second tab.' })]);
    expect(harness.started).toEqual([]);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
    expect(harness.service.received(call.sessionId).some(isVoiced)).toBe(false);

    // The client sends the same press again. It is the press the call already saved: acknowledged with its first message, never run.
    device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: 'Open the second tab.' }));
    await device.waitFor(() => device.of(`${TYPED}.receipt`).length === 2, 'the second receipt');
    await quiet();
    expect(device.of(`${TYPED}.receipt`)[1]).toMatchObject({ clientMessageId: typedId(1), status: 'accepted', messageId: '1' });
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    expect(harness.started).toEqual([]);
    expect(device.closedWith()).toBeUndefined();
  });
});

describe('Live entry: the one Jarvis answer to a typed press', () => {
  async function answered(harness: Harness, device = harness.device()) {
    const call = await enter(harness, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('What is next today?');
    await until(() => harness.started.length === 1, 'the work turn');
    return { device, call, callId: harness.started[0]!.callId };
  }
  const commentary = (harness: Harness, sessionId: string) => harness.service.received(sessionId).filter(isVoiced);

  it('an answer already committed for the press stays the answer and is not voiced again: this run\'s different text is dropped, the log says it was already stored, and the device is told nothing', async () => {
    const harness = await startHarness();
    const { device, call, callId } = await answered(harness);
    // Another run of the same press (or a replica) committed its reply first.
    const earlier = await saveTypedAnswer(harness.store.store, { owner: ownerId, sessionId: call.jarvisSessionId, requestMessageId: '1', text: 'Your next meeting is at ten.', model: null });
    expect(earlier.status).toBe('stored');
    harness.held.get(callId)!('A different answer.');
    await until(() => harness.logged('voice.live_entry.typed_answer') === 1, 'the answer to be recognised as stored');
    await quiet();
    expect(harness.store.messages.filter(message => message.role === 'jarvis').map(message => message.text)).toEqual(['Your next meeting is at ten.']);
    expect(commentary(harness, call.sessionId)).toEqual([]);
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_answer"') && line.includes('"outcome":"existing"'))).toHaveLength(1);
    // Stored is not a failure: no "no reply" notice, a finished lookup, and the call goes on.
    expect(device.of('jarvis.voice.reply.unavailable')).toEqual([]);
    expect(device.of('jarvis.live.work.finished')).toEqual([expect.objectContaining({ callId, outcome: 'answered' })]);
    expect(device.closedWith()).toBeUndefined();
  });

  it('an answer whose write committed and whose acknowledgement was lost is in History once, is not voiced, and tells the call once that no reply can be confirmed; the next press is an ordinary one', async () => {
    const harness = await startHarness();
    const { device, call, callId } = await answered(harness);
    harness.store.failNextAnswerAfterCommit();
    harness.held.get(callId)!('Your next meeting is at ten.');
    await device.waitFor(() => device.of('jarvis.voice.reply.unavailable').length === 1, 'the one notice');
    await quiet();
    // The row exists (the commit landed), nothing was voiced, and the notice says unconfirmed, never that the reply is absent.
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([expect.objectContaining({ sourceItemId: 'typed-answer:1', text: 'Your next meeting is at ten.' })]);
    expect(commentary(harness, call.sessionId)).toEqual([]);
    expect(device.of('jarvis.voice.reply.unavailable')).toEqual([{ type: 'jarvis.voice.reply.unavailable', messageId: '1', reason: 'ambiguous' }]);
    expect(device.of('jarvis.live.work.finished')).toEqual([expect.objectContaining({ callId, outcome: 'answered' })]);
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_answer"') && line.includes('"outcome":"existing"'))).toHaveLength(0);
    expect(harness.started).toHaveLength(1);

    // Sent again, the same press is the saved one: acknowledged, never run, never answered a second time. Nothing retries the write.
    device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: 'What is next today?' }));
    await device.waitFor(() => device.of(`${TYPED}.receipt`).length === 2, 'the receipt of the repeated press');
    await quiet();
    expect(harness.started).toHaveLength(1);
    expect(device.of('jarvis.voice.reply.unavailable')).toHaveLength(1);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toHaveLength(1);

    // A different press is a new turn and its answer is stored and voiced once.
    device.sendTyped('And after that?');
    await until(() => harness.started.length === 2, 'the next turn');
    harness.held.get(harness.started[1]!.callId)!('Lunch.');
    await until(() => commentary(harness, call.sessionId).length === 1, 'the next answer written to Foundry');
    expect(harness.store.messages.filter(message => message.role === 'jarvis').map(message => message.text)).toEqual(['Your next meeting is at ten.', 'Lunch.']);
  });

  function trackOwnerCleanup(harness: Harness) {
    const registry = harness.app.ownerSessionConnections!;
    const register = registry.register.bind(registry);
    const removed = vi.fn();
    vi.spyOn(registry, 'register').mockImplementation((id, revoke) => {
      const unregister = register(id, revoke);
      return () => { removed(); unregister(); };
    });
    return removed;
  }

  it('releases the owner registration once when the same socket errors and closes', async () => {
    const harness = await startHarness();
    const removed = trackOwnerCleanup(harness);
    const device = harness.device({ token: iphoneToken });
    await enter(harness, device);
    const [socket] = harness.app.websocketServer.clients;
    socket!.emit('error', new Error('test disconnect'));
    socket!.terminate();
    await closed(device);
    await until(() => harness.app.websocketServer.clients.size === 0, 'socket closed');
    await quiet();
    expect(removed).toHaveBeenCalledTimes(1);
    expect(harness.logged('voice.live_entry.ended')).toBe(1);
  });

  it('refuses to resume an explicitly ended call while its answer is still saving', async () => {
    const harness = await startHarness();
    const { device, call, callId } = await answered(harness);
    const saving = harness.store.gateNextAnswer();
    harness.gates.push(saving);
    harness.held.get(callId)!('Your next meeting is at ten.');
    await saving.reached;
    device.end();
    await closed(device);
    try {
      const next = harness.device();
      await next.waitFor(() => next.state() === 'entry', 'new socket');
      next.offer(offerSdp(2), { resume: call.jarvisSessionId });
      await next.waitFor(() => next.of('jarvis.live.refused').length === 1, 'refusal during drain');
      expect(next.of('jarvis.live.refused')[0]).toMatchObject({ reason: 'conversation_unavailable' });
      expect(harness.store.ended).toHaveLength(0);
      expect(harness.service.creates).toHaveLength(1);
    } finally { saving.release(); }
    await until(() => harness.store.ended.length === 1, 'original session closed');
    expect(harness.store.messages.filter(m => m.role === 'jarvis')).toHaveLength(1);
  });

  it('bounds the End wait for an in-flight answer without keeping the grant alive', async () => {
    const harness = await startHarness();
    const removed = trackOwnerCleanup(harness);
    const { device, call, callId } = await answered(harness, harness.device({ token: iphoneToken }));
    const saving = harness.store.gateNextAnswer();
    harness.gates.push(saving);
    harness.held.get(callId)!('Your next meeting is at ten.');
    await saving.reached;
    device.end();
    await closed(device);
    try {
      await until(() => harness.closes(call.sessionId) === 1, 'provider close');
      harness.service.closeSession(call.sessionId, 'close_requested');
      await quiet();
      expect(harness.binds[0]!.signal.aborted).toBe(true);
      harness.clock.advance(PROPOSED_LIVE_BOUNDS.closeMs - 1);
      expect(removed).not.toHaveBeenCalled();
      expect(harness.store.ended).toHaveLength(0);
      harness.clock.advance(1);
      await until(() => harness.store.ended.length === 1, 'bounded close');
      expect(removed).toHaveBeenCalledTimes(1);
    } finally { saving.release(); }
    await quiet();
    expect(harness.started).toHaveLength(1);
    expect(commentary(harness, call.sessionId)).toEqual([]);
  });

  it('a rejection that settles after the call was replaced is withheld: no notice reaches the old or the new call, the committed answer stays in History, and the new call is untouched', async () => {
    const harness = await startHarness();
    const { device: first, call, callId } = await answered(harness);
    const saving = harness.store.gateNextAnswer();
    harness.gates.push(saving);
    harness.store.failNextAnswerAfterCommit();
    harness.held.get(callId)!('Your next meeting is at ten.');
    await saving.reached;

    const second = harness.device();
    const secondCall = await enter(harness, second, 2);
    await closed(first);
    const toNew = harness.service.received(secondCall.sessionId).length;
    saving.release();
    await until(() => harness.store.messages.some(message => message.role === 'jarvis'), 'the answer to commit');
    await quiet();

    expect(first.of('jarvis.voice.reply.unavailable')).toEqual([]);
    expect(second.of('jarvis.voice.reply.unavailable')).toEqual([]);
    expect(commentary(harness, call.sessionId)).toEqual([]);
    expect(harness.service.received(secondCall.sessionId)).toHaveLength(toNew);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([expect.objectContaining({ sourceItemId: 'typed-answer:1' })]);
    expect(second.closedWith()).toBeUndefined();
  });

  it('an answer whose press the store no longer finds (owner or conversation changed) is not stored and not voiced', async () => {
    const harness = await startHarness();
    const { call, callId } = await answered(harness);
    harness.store.forgetReceipts();
    harness.held.get(callId)!('Your next meeting is at ten.');
    await until(() => harness.logged('voice.live_entry.typed_answer') === 1, 'the answer to be refused');
    await quiet();
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
    expect(commentary(harness, call.sessionId)).toEqual([]);
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_answer"') && line.includes('"outcome":"unavailable"') && line.includes('"reason":"no_press"'))).toHaveLength(1);
  });

  it('a fresh answer is stored once on the press\'s own message and is voiced after it', async () => {
    const harness = await startHarness();
    const { call, callId } = await answered(harness);
    harness.held.get(callId)!('Your next meeting is at ten.');
    await until(() => commentary(harness, call.sessionId).length === 1, 'the answer written to Foundry');
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([expect.objectContaining({ sourceItemId: 'typed-answer:1', text: 'Your next meeting is at ten.' })]);
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_answer"') && line.includes('"outcome":"stored"'))).toHaveLength(1);
  });

  it('logs what Foundry did with a lookup’s progress note, never its words', async () => {
    const harness = await startHarness();
    const call = await enter(harness, harness.device());
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the lookup to start');
    harness.note('call-1', 'Checking your calendar.');
    await until(() => commentary(harness, call.sessionId).length === 1, 'the note written to Foundry');
    harness.service.emit(call.sessionId, { type: 'session.commentary.appended', client_event_id: commentary(harness, call.sessionId)[0]!.event_id });
    await until(() => harness.logged('voice.live_entry.progress') === 1, 'the answer to the note to be logged');
    const line = harness.logs.find(entry => entry.includes('"msg":"voice.live_entry.progress"'))!;
    expect(JSON.parse(line)).toMatchObject({ outcome: 'acknowledged', epoch: 1 });
    expect(line).not.toContain('calendar');
  });

  it('the log records what Foundry did with the typed answer append and whether the model spoke after it, without ever claiming it was heard or logging any text', async () => {
    const harness = await startHarness();
    const { call, callId } = await answered(harness);
    // The model has spoken on this call, so a later silence is evidence rather than a blind spot.
    harness.service.emit(call.sessionId, { type: 'session.output_transcript.delta', delta: 'Let me check that.', start_ms: 0, end_ms: 900 });
    harness.held.get(callId)!('Your next meeting is at ten.');
    await until(() => commentary(harness, call.sessionId).length === 1, 'the answer written to Foundry');
    expect(commentary(harness, call.sessionId)).toEqual([expect.objectContaining({
      type: 'session.thinking.append', delegation_id: null, content: liveTypedReplyAloud('What is next today?', 'Your next meeting is at ten.'),
    })]);
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_handoff"') && line.includes('"outcome":"sent"'))).toHaveLength(1);
    expect(harness.logged('voice.live_entry.typed_speech')).toBe(0);

    harness.service.emit(call.sessionId, { type: 'session.thinking.appended', client_event_id: commentary(harness, call.sessionId)[0]!.event_id });
    await until(() => harness.logs.some(line => line.includes('"msg":"voice.live_entry.typed_handoff"') && line.includes('"outcome":"acknowledged"')), 'the acknowledgement to be logged');
    harness.service.emit(call.sessionId, { type: 'session.input_transcript.delta', delta: 'Never mind that.', start_ms: 2_000, end_ms: 2_600 });
    await until(() => harness.logged('voice.live_entry.typed_speech') === 1, 'the speech evidence to be logged');

    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_speech"') && line.includes('"outcome":"no_model_speech_seen"') && line.includes('"why":"dan_spoke_first"'))).toHaveLength(1);
    const typedLines = harness.logs.filter(line => /"msg":"voice\.live_entry\.typed_(handoff|speech)"/.test(line)).join('\n');
    expect(typedLines).not.toMatch(/meeting is at ten|Never mind|Let me check/);
    expect(typedLines).not.toMatch(/heard/i);
    // The one null-delegation append is still the only frame for this answer: the evidence never retries it.
    expect(commentary(harness, call.sessionId)).toHaveLength(1);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toHaveLength(1);
  });
});

describe('Live entry: a typed Send carries one picture of what Dan shares, uploaded through /screen/frames', () => {
  const frameStores: FrameStore[] = [];
  afterEach(() => { for (const store of frameStores.splice(0)) store.close(); });

  async function sharing(captionHeld?: Promise<void>) {
    const frameStore = new FrameStore();
    frameStores.push(frameStore);
    const reserved: string[] = [];
    const captioned: string[] = [];
    const screenVision = new ScreenVisionService(
      { describe: async () => { captioned.push('caption'); await captionHeld; return { description: 'A red mug.', inputTokens: 1, outputTokens: 1 }; } },
      {
        reserveFrame: async () => { reserved.push('upload'); return 'reserved'; },
        recordTokens: async () => undefined,
        reserveImage: async () => { reserved.push('caption'); return 'reserved'; },
        recordImageTokens: async () => undefined,
      } as unknown as ScreenFrameUsageStore,
    );
    const provider = simulatedProvider();
    const harness = await startHarness({
      realTurns: provider.agent,
      screen: {
        module: createScreenVisionModule(screenVision, frameStore),
        vision: createVoiceFrameCaptioner({ frameStore, screenVision, readVisionSettings: async () => ({ model: 'gpt-6-luna', limitUsd: 2 }) }),
      },
    });
    const device = harness.device();
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(1, ['audio', 'video', 'application']), { share: 'camera' });
    await device.waitFor(() => device.state() === 'live', 'jarvis.live.ready');
    await until(() => harness.service.attached(harness.sid()), 'the sideband');
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    const bound = async (count: number) => {
      await device.waitFor(() => device.of('jarvis.live.share.bound').length === count, `share generation ${count}`);
      return device.of('jarvis.live.share.bound')[count - 1]!.shareId as string;
    };
    const shareId = await bound(1);
    const image = (await sharp({ create: { width: 8, height: 8, channels: 3, background: '#123456' } }).jpeg().toBuffer()).toString('base64');
    const upload = (liveShareId: string, turnId: string, extra: Record<string, unknown> = { mode: 'handle' }) => harness.app.inject({
      method: 'POST', url: '/screen/frames', headers: { authorization: `Bearer ${iphoneToken}` },
      payload: { sessionId: device.binding()!.jarvisSessionId, frame: image, turnId, liveShareId, ...extra },
    });
    // The upload response has more fields than `visual` takes; only these two are copied.
    const send = (n: number, { frameId, capturedAt }: Record<string, unknown>, on = device) => on.sendRaw(JSON.stringify({
      type: TYPED, clientMessageId: typedId(n), text: 'What is this?', visual: { source: 'camera', turnId: typedId(n), frameId, capturedAt },
    }));
    const receipts = () => device.of(`${TYPED}.receipt`);
    const stop = async () => {
      const id = device.control('jarvis.live.share', { source: 'camera', state: 'stopped' });
      await device.waitFor(() => device.results.has(id), 'the share to stop');
    };
    const start = async () => {
      const id = device.control('jarvis.live.share', { source: 'camera', state: 'started' });
      await device.waitFor(() => device.results.has(id), 'the share to start');
    };
    return { harness, device, provider, shareId, bound, upload, send, receipts, stop, start, reserved, captioned };
  }

  it('hands Jarvis the description of the uploaded view once, and a retry only repeats the receipt', async () => {
    const w = await sharing();
    const uploaded = await w.upload(w.shareId, typedId(901));
    expect(uploaded.statusCode).toBe(200);
    const { frameId, capturedAt } = uploaded.json() as { frameId: string; capturedAt: string };
    w.send(901, { frameId, capturedAt });
    await until(() => w.provider.runs.length === 1, 'the Jarvis turn');
    expect(w.provider.runs[0]!.visualContext).toEqual({ source: 'camera', capturedAt, turnId: typedId(901), description: 'A red mug.' });
    await w.device.waitFor(() => w.receipts().length === 1, 'the receipt');

    w.send(901, { frameId, capturedAt });
    await w.device.waitFor(() => w.receipts().length === 2, 'the receipt of the retry');
    // Another picture under the same message ID is a different press.
    const other = (await w.upload(w.shareId, typedId(901))).json() as { frameId: string; capturedAt: string };
    w.send(901, other);
    await w.device.waitFor(() => w.receipts().length === 3, 'the changed retry to be refused');
    expect(w.receipts()[2]).toMatchObject({ clientMessageId: typedId(901), status: 'rejected', reason: 'conflict' });
    await quiet();
    expect(w.provider.runs).toHaveLength(1);
    expect(w.captioned).toHaveLength(1);
    w.provider.runs[0]!.finish('A red mug.');
  });

  it('a line lost while the picture of a saved typed press is still being captioned records it as never dispatched and never asks PI', async () => {
    let release = () => {};
    const w = await sharing(new Promise<void>(resolve => { release = resolve; }));
    const { frameId, capturedAt } = (await w.upload(w.shareId, typedId(904))).json() as { frameId: string; capturedAt: string };
    w.send(904, { frameId, capturedAt });
    await until(() => w.captioned.length === 1 && w.receipts().length === 1, 'the saved press waiting for its caption');
    expect(w.harness.store.marks).toEqual([]);

    w.device.close();
    await until(() => w.harness.logged('voice.live_entry.typed_undispatched') === 1, 'the record');
    release();
    await quiet();

    expect(w.provider.runs).toEqual([]);
    expect(w.harness.store.marks).toHaveLength(1);
    const press = w.harness.store.messages.find(message => message.submission !== undefined)!.submission!;
    expect((await w.harness.store.store.readSubmission(press.owner, press.id))?.undispatched).toBe(true);
    expect(w.harness.store.messages.map(message => message.role)).toEqual(['dan']);
  });

  it.each([
    ['describes the send-time picture', false, 'A red mug.'],
    ['says it is unavailable when Dan stops the camera first', true, 'Shared frame unavailable for this request.'],
  ])('a Send lost with the line, retried verbatim on the returning call, %s', async (_label, stopFirst, description) => {
    const w = await sharing();
    const { frameId, capturedAt } = (await w.upload(w.shareId, typedId(905))).json() as { frameId: string; capturedAt: string };
    const conversation = w.device.binding()!.jarvisSessionId;
    w.device.close();
    await until(() => w.harness.logged('voice.live_entry.ended') === 1, 'the call to end');

    const second = w.harness.device();
    await second.waitFor(() => second.state() === 'entry', 'the entry frame');
    second.offer(offerSdp(2, ['audio', 'video', 'application']), { resume: conversation, share: 'camera' });
    await second.waitFor(() => second.state() === 'live', 'jarvis.live.ready');
    await second.waitFor(() => second.typed.view().ready, 'typed ready');
    await second.waitFor(() => second.of('jarvis.live.share.bound').length === 1, 'the new share generation');
    if (stopFirst) {
      const id = second.control('jarvis.live.share', { source: 'camera', state: 'stopped' });
      await second.waitFor(() => second.results.has(id), 'the share to stop');
    }
    w.send(905, { frameId, capturedAt }, second);
    await until(() => w.provider.runs.length === 1, 'the Jarvis turn');

    expect(w.provider.runs[0]!.visualContext).toMatchObject({ source: 'camera', turnId: typedId(905), description });
    expect(w.captioned).toHaveLength(stopFirst ? 0 : 1);
    expect(w.harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    await second.waitFor(() => second.of(`${TYPED}.receipt`).length === 1, 'the receipt');
    expect(second.of(`${TYPED}.receipt`)[0]).toMatchObject({ clientMessageId: typedId(905), status: 'accepted' });
    w.provider.runs[0]!.finish('Done.');
  });

  it('refuses a frame of a stopped or unknown share, and a picture uploaded before Stop is said as unavailable, never captioned', async () => {
    const w = await sharing();
    expect((await w.upload(w.shareId, typedId(902), {})).statusCode).toBe(400);
    expect((await w.upload('a'.repeat(32), typedId(902))).json()).toMatchObject({ code: 'share_ended' });
    expect(w.reserved).toEqual([]);
    const uploaded = await w.upload(w.shareId, typedId(902));
    expect(uploaded.statusCode).toBe(200);

    await w.stop();
    const late = await w.upload(w.shareId, typedId(903));
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ code: 'share_ended', turnId: typedId(903) });
    await w.start();
    expect(await w.bound(2)).not.toBe(w.shareId);
    expect((await w.upload(w.shareId, typedId(903))).statusCode).toBe(409);
    expect(w.reserved).toEqual(['upload']);

    w.send(902, uploaded.json() as { frameId: string; capturedAt: string });
    await until(() => w.provider.runs.length === 1, 'the Jarvis turn');
    expect(w.provider.runs[0]!.visualContext).toMatchObject({ turnId: typedId(902), description: UNAVAILABLE_DESCRIPTION });
    expect(w.captioned).toEqual([]);
    expect(w.reserved).toEqual(['upload']);
    w.provider.runs[0]!.finish('I could not see it.');
  });
});

describe('Live entry: Dan stops just the typed lookup, and only that dispatched turn is cancelled', () => {
  const commentary = (harness: Harness, sessionId: string) => harness.service.received(sessionId).filter(isVoiced);
  const typedStarts = (device: LiveDevice) => device.of('jarvis.live.work.started').filter(frame => !('delegationId' in frame));
  const byName = (callId: string, epoch: unknown = 1): Frame => ({ kind: 'retained_work', epoch, callId });
  async function stopNamed(device: LiveDevice, target: Frame, envelope: Frame = {}): Promise<Frame> {
    const id = device.control('jarvis.live.stop', { target }, envelope);
    await device.waitFor(() => device.results.has(id), 'the stop result');
    return device.results.get(id)!.result as Frame;
  }
  const callsOf = (result: Frame) => (result.receipt as { calls: Frame[] }).calls;
  const forwarded = (harness: Harness) => harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_stop"') && line.includes('"outcome":"forwarded"')).length;
  async function typedCall(harness: Harness, token?: string) {
    const device = token ? harness.device({ token, path: '/voice/live' }) : harness.device();
    const call = await enter(harness, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    return { device, call };
  }
  async function typedRunning(harness: Harness, token?: string) {
    const opened = await typedCall(harness, token);
    opened.device.sendTyped('What is next today?');
    await until(() => harness.started.length === 1, 'the typed turn');
    return { ...opened, callId: harness.started[0]!.callId };
  }

  it('a typed lookup still queued behind a different provider lookup is stopped as never started: nothing is cancelled, and the provider lookup and its answer go on', async () => {
    const harness = await startHarness();
    const { device, call } = await typedCall(harness);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the provider turn');
    device.sendTyped('What is next today?');
    await device.waitFor(() => typedStarts(device).length === 1, 'the typed work started frame');
    // Listed under its own host call id with no delegation, but waiting on the lane behind the provider turn: not executed, not dispatched.
    expect(typedStarts(device)[0]).toMatchObject({ callId: 'typed_2', tool: 'ask_jarvis', grantId: call.grantId, epoch: 1 });
    expect(harness.started.map(item => item.callId)).toEqual(['call-1']);

    const result = await stopNamed(device, byName('typed_2'));
    expect(result).toMatchObject({ status: 'applied', stoppedCallIds: ['typed_2'], receipt: { scope: 'work', calls: [{ callId: 'typed_2', tool: 'ask_jarvis', effect: 'never_started' }] } });
    expect(callsOf(result)[0]).not.toHaveProperty('delegationId');
    expect(device.of('jarvis.live.work.finished')).toEqual([expect.objectContaining({ callId: 'typed_2', outcome: 'stopped' })]);
    expect(device.of('jarvis.live.work.finished')[0]).not.toHaveProperty('delegationId');
    await quiet();
    expect(harness.cancels).toEqual([]);
    expect(forwarded(harness)).toBe(0);
    expect(harness.started[0]!.signal.aborted).toBe(false);

    // The provider lookup's own answer still arrives; the stopped typed turn never executes and stores or voices nothing.
    harness.held.get('call-1')!('Done.');
    await device.waitFor(() => device.of('jarvis.live.work.finished').some(frame => frame.callId === 'call-1'), 'the provider lookup to finish');
    expect(device.of('jarvis.live.work.finished').find(frame => frame.callId === 'call-1')).toMatchObject({ outcome: 'answered', delegationId: 'delegation-1' });
    await quiet();
    expect(harness.started.map(item => item.callId)).toEqual(['call-1']);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
    expect(commentary(harness, call.sessionId)).toEqual([]);
    expect(device.closedWith()).toBeUndefined();
  });

  it('a dispatched typed lookup stopped by name cancels exactly that turn once, by its host call id alone, and the provider lookup queued behind it then runs normally', async () => {
    const harness = await startHarness();
    const { device, call, callId } = await typedRunning(harness);
    expect(callId).toBe('typed_1');
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await device.waitFor(() => device.of('jarvis.live.work.started').some(frame => frame.delegationId === 'delegation-1'), 'the provider lookup to start');
    expect(harness.started).toHaveLength(1);

    const result = await stopNamed(device, byName(callId));
    expect(result).toMatchObject({ status: 'applied', stoppedCallIds: [callId], receipt: { scope: 'work', calls: [{ callId, tool: 'ask_jarvis', effect: 'unconfirmed' }] } });
    expect(callsOf(result)[0]).not.toHaveProperty('delegationId');
    // The join is told which turn, and nothing more: no delegation, no response, no grant or epoch it could mistake for a provider call.
    expect(harness.cancels).toEqual([{ identity: { callId }, tool: 'ask_jarvis' }]);
    expect(harness.started[0]!.signal.aborted).toBe(true);
    expect(forwarded(harness)).toBe(1);

    // A second stop of the same lookup is nothing running and cancels nothing more.
    expect(await stopNamed(device, byName(callId))).toEqual({ status: 'nothing_running' });
    expect(harness.cancels).toHaveLength(1);

    // The turn behind it was never touched: it starts once the stopped one has unwound, and its answer is its own.
    await until(() => harness.started.length === 2, 'the provider turn to start');
    expect(harness.started[1]!.callId).toBe('call-1');
    expect(harness.started[1]!.signal.aborted).toBe(false);
    harness.held.get('call-1')!('Done.');
    await device.waitFor(() => device.of('jarvis.live.work.finished').some(frame => frame.callId === 'call-1'), 'the provider lookup to finish');
    expect(device.of('jarvis.live.work.finished').find(frame => frame.callId === 'call-1')).toMatchObject({ outcome: 'answered', delegationId: 'delegation-1' });
    expect(harness.cancels).toHaveLength(1);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
  });

  it('a typed lookup still running is waited for when the session is lost, and its answer is kept before the call ends', async () => {
    const harness = await startHarness();
    const { device, call, callId } = await typedRunning(harness);
    harness.service.closeSession(call.sessionId, 'connection_lost');
    await device.waitFor(() => device.state() === 'between', 'the epoch to end');
    harness.clock.advance(PROPOSED_LIVE_BOUNDS.reofferMs);
    await quiet();
    expect(device.of('jarvis.live.ended')).toEqual([]);

    harness.held.get(callId)!('Your next meeting is at ten.');
    await until(() => harness.logged('voice.live_entry.typed_answer') === 1, 'the answer to be stored');
    await until(() => {
      if (device.of('jarvis.live.ended').length === 1) return true;
      harness.clock.advance(PROPOSED_LIVE_BOUNDS.reofferMs);
      return false;
    }, 'the call to end after the lookup');
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toHaveLength(1);
    expect(harness.cancels).toEqual([]);
  });

  it('an answer that arrives after Dan\'s stop is never stored, voiced or announced, even from a turn that ignored its cancel', async () => {
    const harness = await startHarness({ cancelEndsTurn: false });
    const { device, call, callId } = await typedRunning(harness);
    await stopNamed(device, byName(callId));
    expect(harness.cancels).toEqual([{ identity: { callId }, tool: 'ask_jarvis' }]);
    const frames = device.frames.length;
    const toFoundry = harness.service.received(call.sessionId).length;

    harness.held.get(callId)!('Too late.');
    await quiet();
    expect(device.frames).toHaveLength(frames);
    expect(harness.service.received(call.sessionId)).toHaveLength(toFoundry);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
    expect(commentary(harness, call.sessionId)).toEqual([]);
    expect(harness.logged('voice.live_entry.typed_answer')).toBe(0);
    expect(device.closedWith()).toBeUndefined();
  });

  it('a stop that names a typed id before anything listed it, or at another epoch, with a malformed name, or as a delegation or speech, never reaches the typed turn', async () => {
    const harness = await startHarness();
    const { device } = await typedCall(harness);
    const press = harness.store.gateNextPress();
    harness.gates.push(press);
    device.sendTyped('What is next today?');
    await press.reached;
    // The id is predictable, and the prefix is not a turn: nothing of this grant has listed it, so nothing is stopped or cancelled.
    expect(await stopNamed(device, byName('typed_1'))).toEqual({ status: 'rejected', reason: 'unknown_work' });
    press.release();
    await until(() => harness.started.length === 1, 'the typed turn');
    const callId = harness.started[0]!.callId;
    expect(callId).toBe('typed_1');
    expect(harness.started[0]!.signal.aborted).toBe(false);

    expect(await stopNamed(device, byName(callId, 2))).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(await stopNamed(device, byName(callId, '1'))).toEqual({ status: 'rejected', reason: 'malformed' });
    expect(await stopNamed(device, byName(''))).toEqual({ status: 'rejected', reason: 'malformed' });
    expect(await stopNamed(device, { kind: 'work', delegationId: callId })).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(await stopNamed(device, { kind: 'speech' })).not.toMatchObject({ stoppedCallIds: [callId] });
    await quiet();
    expect(harness.cancels).toEqual([]);
    expect(harness.started[0]!.signal.aborted).toBe(false);
    expect(device.of('jarvis.live.work.finished')).toEqual([]);

    // Still Dan's turn: it answers and is stored and voiced once.
    harness.held.get(callId)!('Your next meeting is at ten.');
    await until(() => commentary(harness, harness.sid()).length === 1, 'the answer written to Foundry');
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toHaveLength(1);
  });

  it('a name that a typed lookup and a provider call both answer to stops neither and cancels nothing', async () => {
    const harness = await startHarness();
    const { device, call, callId } = await typedRunning(harness);
    harness.voiceAsk(call.sessionId, 'delegation-1', callId);
    await device.waitFor(() => device.of('jarvis.live.work.started').some(frame => frame.delegationId === 'delegation-1'), 'the provider call to start');

    expect(await stopNamed(device, byName(callId))).toEqual({ status: 'rejected', reason: 'unknown_work' });
    await quiet();
    expect(harness.cancels).toEqual([]);
    expect(harness.started).toHaveLength(1);
    expect(harness.started[0]!.signal.aborted).toBe(false);
    expect(device.of('jarvis.live.work.finished')).toEqual([]);
  });

  it('a typed lookup keeps running through a reconnect, is listed without a delegation and is stopped at the epoch it started in', async () => {
    const harness = await startHarness();
    const { device, callId } = await typedRunning(harness);
    device.offer(offerSdp(2));
    await device.waitFor(() => device.of('jarvis.live.session.resumed').length === 1, 'the resumed frame');
    const resumed = device.of('jarvis.live.session.resumed')[0]!;
    expect(resumed).toMatchObject({ epoch: 2, retained: [{ epoch: 1, callId, tool: 'ask_jarvis', state: 'running' }] });
    expect((resumed.retained as Frame[])[0]).not.toHaveProperty('delegationId');
    expect(harness.started).toHaveLength(1);

    // The new epoch's number does not name it; the epoch it started in does, with the session and grant unchanged.
    const envelope = { epoch: 2 };
    expect(await stopNamed(device, byName(callId, 2), envelope)).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(harness.cancels).toEqual([]);
    const result = await stopNamed(device, byName(callId, 1), envelope);
    expect(result).toMatchObject({ status: 'applied', stoppedCallIds: [callId], receipt: { calls: [{ epoch: 1, callId, tool: 'ask_jarvis', effect: 'unconfirmed' }] } });
    expect(callsOf(result)[0]).not.toHaveProperty('delegationId');
    expect(harness.cancels).toEqual([{ identity: { callId }, tool: 'ask_jarvis' }]);
    expect(device.closedWith()).toBeUndefined();
    expect(harness.service.creates).toHaveLength(2);
  });

  it('an explicit all_work stops a provider lookup and the typed lookup queued behind it, once each: only the dispatched one is cancelled, the queued one never runs, and the call and its audio stay up', async () => {
    const harness = await startHarness();
    const { device, call } = await typedCall(harness);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the provider turn');
    device.sendTyped('What is next today?');
    await device.waitFor(() => typedStarts(device).length === 1, 'the typed work started frame');
    const callId = String(typedStarts(device)[0]!.callId);

    const all = await stopNamed(device, { kind: 'all_work' });
    expect(all).toMatchObject({ status: 'applied', stoppedCallIds: ['call-1', callId] });
    expect(callsOf(all)).toEqual([
      { epoch: 1, callId: 'call-1', delegationId: 'delegation-1', tool: 'ask_jarvis', effect: 'unconfirmed' },
      { epoch: 1, callId, tool: 'ask_jarvis', effect: 'never_started' },
    ]);
    // The join is handed the provider call as the delegation adapter names it. The typed turn was queued, so nothing names it.
    expect(harness.cancels).toHaveLength(1);
    expect(harness.cancels[0]).toMatchObject({ identity: { callId: 'call-1', delegationId: 'delegation-1' }, tool: 'ask_jarvis' });
    expect(forwarded(harness)).toBe(0);
    await quiet();
    // The lane frees for the stopped typed turn, which is answered as never started and never executes.
    expect(harness.started.map(item => item.callId)).toEqual(['call-1']);
    expect(device.of('jarvis.live.work.finished')).toHaveLength(2);
    expect(device.of('jarvis.live.work.finished').find(frame => frame.callId === callId)).toMatchObject({ outcome: 'stopped' });
    expect(await stopNamed(device, { kind: 'all_work' })).toEqual({ status: 'nothing_running' });
    expect(harness.cancels).toHaveLength(1);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
    expect(commentary(harness, call.sessionId)).toEqual([]);
    expect(device.closedWith()).toBeUndefined();
    expect(harness.closes(call.sessionId)).toBe(0);
  });

  it('all_work stops the dispatched typed lookup of an earlier epoch and the provider lookup queued behind it: the host cancel names only the typed turn, once, and its late answer is never stored or voiced', async () => {
    const harness = await startHarness({ cancelEndsTurn: false });
    const { device, callId } = await typedRunning(harness);
    device.offer(offerSdp(2));
    await device.waitFor(() => device.of('jarvis.live.session.resumed').length === 1, 'the resumed frame');
    harness.voiceAsk(harness.sid(), 'delegation-2', 'call-2');
    await device.waitFor(() => device.of('jarvis.live.work.started').some(frame => frame.delegationId === 'delegation-2'), 'the provider lookup to start');
    expect(harness.started).toHaveLength(1);

    const all = await stopNamed(device, { kind: 'all_work' }, { epoch: 2 });
    expect(all).toMatchObject({ status: 'applied', stoppedCallIds: ['call-2', callId] });
    expect(callsOf(all)).toEqual([
      { epoch: 2, callId: 'call-2', delegationId: 'delegation-2', tool: 'ask_jarvis', effect: 'never_started' },
      { epoch: 1, callId, tool: 'ask_jarvis', effect: 'unconfirmed' },
    ]);
    expect(harness.cancels).toEqual([{ identity: { callId }, tool: 'ask_jarvis' }]);
    expect(forwarded(harness)).toBe(1);
    expect(harness.started[0]!.signal.aborted).toBe(true);

    const frames = device.frames.length;
    const toFoundry = harness.service.received(harness.sid()).length;
    harness.held.get(callId)!('Too late.');
    await quiet();
    expect(device.frames).toHaveLength(frames);
    expect(harness.service.received(harness.sid())).toHaveLength(toFoundry);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
    expect(harness.started).toHaveLength(1);
    expect(await stopNamed(device, { kind: 'all_work' }, { epoch: 2 })).toEqual({ status: 'nothing_running' });
    expect(harness.cancels).toHaveLength(1);
    expect(device.closedWith()).toBeUndefined();
  });

  it('a provider call and a typed lookup that share a call id are each stopped once by all_work, the host cancel carries only the dispatched one\'s own identity, and a reused id in one epoch is never run', async () => {
    // The typed lookup is dispatched and the provider call, under the same id, is queued behind it.
    const typedFirst = await startHarness();
    const first = await typedRunning(typedFirst);
    typedFirst.voiceAsk(first.call.sessionId, 'delegation-1', first.callId);
    await first.device.waitFor(() => first.device.of('jarvis.live.work.started').some(frame => frame.delegationId === 'delegation-1'), 'the provider call to start');
    expect(await stopNamed(first.device, byName(first.callId))).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(typedFirst.cancels).toEqual([]);
    const one = await stopNamed(first.device, { kind: 'all_work' });
    expect(one).toMatchObject({ status: 'applied', stoppedCallIds: [first.callId] });
    expect(callsOf(one)).toEqual([
      { epoch: 1, callId: first.callId, delegationId: 'delegation-1', tool: 'ask_jarvis', effect: 'never_started' },
      { epoch: 1, callId: first.callId, tool: 'ask_jarvis', effect: 'unconfirmed' },
    ]);
    expect(typedFirst.cancels).toEqual([{ identity: { callId: first.callId }, tool: 'ask_jarvis' }]);
    await quiet();
    expect(typedFirst.started).toHaveLength(1);
    expect(first.device.of('jarvis.live.work.finished')).toHaveLength(2);
    expect(await stopNamed(first.device, { kind: 'all_work' })).toEqual({ status: 'nothing_running' });
    expect(typedFirst.cancels).toHaveLength(1);

    // The provider call is dispatched in epoch 1 and kept past a reconnect, and the typed lookup of epoch 2 is queued behind it under the same id.
    const providerFirst = await startHarness();
    const second = await typedCall(providerFirst);
    providerFirst.voiceAsk(second.call.sessionId, 'delegation-1', 'typed_2');
    await until(() => providerFirst.started.length === 1, 'the provider turn');
    second.device.offer(offerSdp(2));
    await second.device.waitFor(() => second.device.of('jarvis.live.session.resumed').length === 1, 'the resumed frame');
    second.device.sendTyped('What is next today?');
    await second.device.waitFor(() => typedStarts(second.device).length === 1, 'the typed work started frame');
    expect(typedStarts(second.device)[0]).toMatchObject({ callId: 'typed_2', epoch: 2 });
    expect(providerFirst.cancels).toEqual([]);
    const two = await stopNamed(second.device, { kind: 'all_work' }, { epoch: 2 });
    expect(two).toMatchObject({ status: 'applied', stoppedCallIds: ['typed_2'] });
    expect(callsOf(two)).toEqual([
      { epoch: 1, callId: 'typed_2', delegationId: 'delegation-1', tool: 'ask_jarvis', effect: 'unconfirmed' },
      { epoch: 2, callId: 'typed_2', tool: 'ask_jarvis', effect: 'never_started' },
    ]);
    // The provider call's cancel is never swallowed for sharing the typed turn's id, and the queued typed turn is never cancelled.
    expect(providerFirst.cancels).toHaveLength(1);
    expect(providerFirst.cancels[0]).toMatchObject({ identity: { callId: 'typed_2', delegationId: 'delegation-1' }, tool: 'ask_jarvis' });
    expect(forwarded(providerFirst)).toBe(0);
    await quiet();
    expect(providerFirst.started).toHaveLength(1);
    expect(second.device.of('jarvis.live.work.finished')).toHaveLength(2);
    expect(await stopNamed(second.device, { kind: 'all_work' }, { epoch: 2 })).toEqual({ status: 'nothing_running' });
    expect(providerFirst.cancels).toHaveLength(1);
    expect(second.device.closedWith()).toBeUndefined();

    // In one epoch a typed lookup under a provider call's id is refused: it is never listed or run, so all_work stops the provider call alone.
    const reused = await startHarness();
    const third = await typedCall(reused);
    reused.voiceAsk(third.call.sessionId, 'delegation-1', 'typed_2');
    await until(() => reused.started.length === 1, 'the provider turn');
    third.device.sendTyped('What is next today?');
    await third.device.waitFor(() => third.device.of(`${TYPED}.receipt`).length === 1, 'the receipt');
    await quiet();
    expect(typedStarts(third.device)).toEqual([]);
    expect(reused.started).toHaveLength(1);
    const three = await stopNamed(third.device, { kind: 'all_work' });
    expect(callsOf(three)).toEqual([{ epoch: 1, callId: 'typed_2', delegationId: 'delegation-1', tool: 'ask_jarvis', effect: 'unconfirmed' }]);
    expect(reused.cancels).toHaveLength(1);
    expect(reused.cancels[0]).toMatchObject({ identity: { callId: 'typed_2', delegationId: 'delegation-1' } });
    await quiet();
    expect(reused.started).toHaveLength(1);
    expect(reused.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
  });

  it('a stop while the answer is being saved leaves the lookup complete and the stored reply silent even on redelivery', async () => {
    const harness = await startHarness();
    const { device, call, callId } = await typedRunning(harness);
    const saving = harness.store.gateNextAnswer();
    harness.gates.push(saving);
    harness.held.get(callId)!('Your next meeting is at ten.');
    await saving.reached;

    expect(await stopNamed(device, byName(callId))).toEqual({ status: 'nothing_running' });
    expect(await stopNamed(device, { kind: 'all_work' })).toEqual({ status: 'nothing_running' });
    expect(harness.cancels).toEqual([]);
    saving.release();
    await until(() => harness.store.messages.some(m => m.role === 'jarvis'), 'stored reply');
    await quiet();
    expect(commentary(harness, call.sessionId)).toHaveLength(0);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([expect.objectContaining({ sourceItemId: 'typed-answer:1', text: 'Your next meeting is at ten.' })]);

    // The id is used up: a stop finds nothing, and the same press sent again is acknowledged as saved without a second turn or lookup.
    expect(await stopNamed(device, byName(callId))).toEqual({ status: 'nothing_running' });
    device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: 'What is next today?' }));
    await device.waitFor(() => device.of(`${TYPED}.receipt`).length === 2, 'the receipt of the repeated press');
    await quiet();
    expect(device.of(`${TYPED}.receipt`)[1]).toMatchObject({ clientMessageId: typedId(1), status: 'accepted', messageId: '1' });
    expect(harness.started).toHaveLength(1);
    expect(typedStarts(device)).toHaveLength(1);
    expect(harness.cancels).toEqual([]);
    expect(commentary(harness, call.sessionId)).toHaveLength(0);
  });

  it('a replaced call ends its typed turn without a cancel naming it: a late answer is never stored or voiced, and the new call cannot name the old lookup', async () => {
    const harness = await startHarness({ cancelEndsTurn: false });
    const { device: first, call: firstCall, callId } = await typedRunning(harness);
    const second = harness.device();
    const secondCall = await enter(harness, second, 2);
    await closed(first);
    await until(() => harness.started[0]!.signal.aborted, 'the replaced call\'s turn to be told to stop');

    const toFirst = harness.service.received(firstCall.sessionId).length;
    harness.held.get(callId)!('Too late.');
    await quiet();
    expect(harness.service.received(firstCall.sessionId)).toHaveLength(toFirst);
    expect(commentary(harness, firstCall.sessionId)).toEqual([]);
    expect(commentary(harness, secondCall.sessionId)).toEqual([]);
    // The replaced call's request keeps its one unfinished line; the late answer adds nothing.
    expect(harness.store.messages.filter(message => message.role === 'jarvis'))
      .toEqual([expect.objectContaining({ text: LIVE_INTERRUPTED_STARTED, sourceItemId: 'typed-answer:1' })]);
    // The refused write is visible, never silent, and it is the only attempt.
    expect(harness.logged('voice.live_entry.typed_answer')).toBe(1);
    // The new grant has no such lookup, whatever its epoch or id: the old turn is not its to stop.
    expect(await stopNamed(second, byName(callId, 1))).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(harness.cancels).toEqual([]);
  });

  it('a revoked owner session ends the typed turn the same way: no cancel naming it, no late write or speech', async () => {
    const harness = await startHarness({ cancelEndsTurn: false });
    const { device, call, callId } = await typedRunning(harness, iphoneToken);
    harness.app.ownerSessionConnections!.closeSession('session-ios-1');
    await closed(device);
    await until(() => harness.started[0]!.signal.aborted, 'the revoked call\'s turn to be told to stop');
    await until(() => harness.closes(call.sessionId) === 1, 'session.close at Foundry');

    const toFoundry = harness.service.received(call.sessionId).length;
    harness.held.get(callId)!('Too late.');
    await quiet();
    expect(harness.service.received(call.sessionId)).toHaveLength(toFoundry);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
    expect(harness.logged('voice.live_entry.typed_answer')).toBe(1);
    expect(harness.cancels).toEqual([]);
  });

  // The real executor over the real PI turns, with only the provider simulated. This entry sends no correction (no Live frame carries
  // one), so the test offers it on `PiVoiceTurns.correct` the way the platform-neutral caller will: with the host's own origin.
  async function realTyped(harness: Harness, provider: ReturnType<typeof simulatedProvider>) {
    const device = harness.device();
    const call = await enter(harness, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('What is next today?');
    await until(() => provider.runs.length === 1, 'the typed turn on the real PI turns');
    const run = provider.runs[0]!;
    expect(run).toMatchObject({ messageId: '1', text: 'What is next today?' });
    const correct = (messageId: string, text: string) => harness.turns!.correct({ messageId, rootMessageId: run.messageId, sessionId: run.sessionId, text, phoneOrigin: phoneTurnOrigin });
    return { device, call, run, correct, callId: 'typed_1' };
  }

  it('on the real work path a held correction is not delivery, and Stop ends it as too late with Dan\'s words kept: the cancel reaches only the typed turn, once, and the provider lookup queued behind it runs untouched', async () => {
    const provider = simulatedProvider();
    const harness = await startHarness({ realTurns: provider.agent });
    const { device, call, run, correct, callId } = await realTyped(harness, provider);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await device.waitFor(() => device.of('jarvis.live.work.started').some(frame => frame.delegationId === 'delegation-1'), 'the provider lookup to be listed');
    // Listed, but waiting behind the typed turn: it has not reached the PI turns at all.
    expect(provider.runs).toHaveLength(1);

    const messages = harness.store.messages.length;
    const ticket = correct('9', 'make it tomorrow');
    expect(ticket.admission).toBe('admitted');
    expect(ticket.state()).toBe('held');
    await quiet();
    // Admitted is only held: nothing was carried, no turn started, nothing was stored, sent to the call or cancelled for it.
    expect(run.carried).toEqual([]);
    expect(provider.runs).toHaveLength(1);
    expect(harness.store.messages).toHaveLength(messages);
    expect(harness.cancels).toEqual([]);
    expect(JSON.stringify(device.frames)).not.toContain('make it tomorrow');
    expect(JSON.stringify(harness.service.received(call.sessionId))).not.toContain('make it tomorrow');

    const stopped = await stopNamed(device, byName(callId));
    expect(stopped).toMatchObject({ status: 'applied', stoppedCallIds: [callId], receipt: { scope: 'work', calls: [{ callId, tool: 'ask_jarvis', effect: 'unconfirmed' }] } });
    expect(harness.cancels).toEqual([{ identity: { callId }, tool: 'ask_jarvis' }]);
    expect(run.aborted).toBe(true);
    await expect(ticket.outcome).resolves.toEqual({ status: 'too_late', reason: 'cancelled', messageId: '9', rootMessageId: '1', text: 'make it tomorrow' });
    // A follow-up request the stopped turn never makes would carry nothing, and the same stop again cancels nothing more.
    expect(run.followUp('accepted')).toEqual([]);
    expect(await stopNamed(device, byName(callId))).toEqual({ status: 'nothing_running' });
    expect(harness.cancels).toHaveLength(1);

    // The lookup behind it starts only now, as its own turn: Dan's correction was never moved onto it, and its answer is its own.
    await until(() => provider.runs.length === 2, 'the provider turn on the real PI turns');
    expect(provider.runs[1]).toMatchObject({ text: 'words of Dan', carried: [] });
    expect(provider.runs[1]!.aborted).toBe(false);
    provider.runs[1]!.finish('Done.');
    await device.waitFor(() => device.of('jarvis.live.work.finished').some(frame => frame.callId === 'call-1'), 'the provider lookup to finish');
    expect(device.of('jarvis.live.work.finished').find(frame => frame.callId === 'call-1')).toMatchObject({ outcome: 'answered', delegationId: 'delegation-1' });
    expect(harness.cancels).toHaveLength(1);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
    expect(device.closedWith()).toBeUndefined();
  });

  it('on the real work path a correction the typed turn takes ends delivered, unknown or refused by what the provider did, never by admission, and the typed answer stays the one ordinary answer', async () => {
    const provider = simulatedProvider();
    const harness = await startHarness({ realTurns: provider.agent });
    const { device, call, run, correct } = await realTyped(harness, provider);
    const messages = harness.store.messages.length;

    const first = correct('9', 'make it tomorrow');
    expect(first.admission).toBe('admitted');
    expect(correct('9', 'make it tomorrow').admission).toBe('duplicate');
    expect(correct('9', 'something else')).toMatchObject({ admission: 'refused' });
    // Taken in a follow-up request whose answer is unconfirmed: it may or may not be in the conversation, so it is never called delivered.
    expect(run.followUp('unknown')).toEqual(['make it tomorrow']);
    await expect(first.outcome).resolves.toEqual({ status: 'unknown', reason: 'unconfirmed', messageId: '9', rootMessageId: '1', text: 'make it tomorrow' });

    const second = correct('10', 'and at nine');
    expect(second.state()).toBe('held');
    expect(run.followUp('accepted')).toEqual(['and at nine']);
    await expect(second.outcome).resolves.toMatchObject({ status: 'delivered', round: 2, text: 'and at nine' });

    // A conflicting origin, a missing one and an unknown or foreign turn are refused as they are, each with Dan's words, and nothing is carried.
    // So is a correction that names this call's own Live grant and epoch, or a stale one: the executor does not carry the host's `live` to the turn
    // (`VoiceToolRequest` has no such field), so nothing can name the call on an iPhone, and a name that is offered cannot join.
    const liveName = { liveGrantId: call.grantId, epoch: call.epoch };
    const refusals = [
      harness.turns!.correct({ messageId: '11', rootMessageId: run.messageId, sessionId: run.sessionId, text: 'other phone', phoneOrigin: { ownerId, ownerSessionId: 'session-ios-2' } }),
      harness.turns!.correct({ messageId: '12', rootMessageId: run.messageId, sessionId: run.sessionId, text: 'no origin' }),
      harness.turns!.correct({ messageId: '13', rootMessageId: run.messageId, sessionId: 'another-session', text: 'other session', phoneOrigin: phoneTurnOrigin }),
      harness.turns!.correct({ messageId: '14', rootMessageId: '77', sessionId: run.sessionId, text: 'other turn', phoneOrigin: phoneTurnOrigin }),
      harness.turns!.correct({ messageId: '16', rootMessageId: run.messageId, sessionId: run.sessionId, text: 'this call', phoneOrigin: phoneTurnOrigin, live: liveName }),
      harness.turns!.correct({ messageId: '17', rootMessageId: run.messageId, sessionId: run.sessionId, text: 'stale epoch', phoneOrigin: phoneTurnOrigin, live: { ...liveName, epoch: call.epoch + 1 } }),
      harness.turns!.correct({ messageId: '18', rootMessageId: run.messageId, sessionId: run.sessionId, text: 'stale grant', phoneOrigin: phoneTurnOrigin, live: { ...liveName, liveGrantId: 'grant-of-an-earlier-call' } }),
    ];
    expect(refusals.map(ticket => ticket.admission)).toEqual(Array(7).fill('refused'));
    expect(await Promise.all(refusals.map(ticket => ticket.outcome))).toEqual([
      expect.objectContaining({ status: 'refused', reason: 'origin_mismatch', text: 'other phone' }),
      expect.objectContaining({ status: 'refused', reason: 'origin_mismatch', text: 'no origin' }),
      expect.objectContaining({ status: 'refused', reason: 'session_mismatch', text: 'other session' }),
      expect.objectContaining({ status: 'refused', reason: 'no_running_turn', text: 'other turn' }),
      expect.objectContaining({ status: 'refused', reason: 'origin_mismatch', text: 'this call' }),
      expect.objectContaining({ status: 'refused', reason: 'origin_mismatch', text: 'stale epoch' }),
      expect.objectContaining({ status: 'refused', reason: 'origin_mismatch', text: 'stale grant' }),
    ]);
    expect(run.followUp('accepted')).toEqual([]);

    // Ordinary typed Send is unchanged: one turn, one stored answer on the press's own message, voiced once. No correction became a message or a turn.
    run.finish('Your next meeting is at ten.');
    await until(() => harness.service.received(call.sessionId).filter(isVoiced).length === 1, 'the answer written to Foundry');
    expect(provider.runs).toHaveLength(1);
    expect(harness.store.messages).toHaveLength(messages + 1);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([expect.objectContaining({ sourceItemId: 'typed-answer:1', text: 'Your next meeting is at ten.' })]);
    expect(harness.cancels).toEqual([]);

    // Its turn is over: a late correction is refused, and the words are Dan's to keep.
    const late = correct('15', 'too late');
    expect(late.admission).toBe('refused');
    await expect(late.outcome).resolves.toMatchObject({ status: 'refused', reason: 'no_running_turn', text: 'too late' });
    expect(device.closedWith()).toBeUndefined();
  });

  it('on the real work path all_work cancels only the dispatched turn under its own executor key, even when a provider call and the typed lookup share a call id: the queued one never starts', async () => {
    // The typed lookup (key typed_1) is dispatched; the provider call under the same host call id (key delegation-1) is queued behind it.
    const typedProvider = simulatedProvider();
    const typedFirst = await startHarness({ realTurns: typedProvider.agent });
    const first = await realTyped(typedFirst, typedProvider);
    typedFirst.voiceAsk(first.call.sessionId, 'delegation-1', first.callId);
    await first.device.waitFor(() => first.device.of('jarvis.live.work.started').some(frame => frame.delegationId === 'delegation-1'), 'the provider call to be listed');
    // Two answers to one call id: a named stop is ambiguous and reaches nothing.
    expect(await stopNamed(first.device, byName(first.callId))).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(typedFirst.cancels).toEqual([]);
    expect(first.run.aborted).toBe(false);
    const one = await stopNamed(first.device, { kind: 'all_work' });
    expect(callsOf(one)).toEqual([
      { epoch: 1, callId: first.callId, delegationId: 'delegation-1', tool: 'ask_jarvis', effect: 'never_started' },
      { epoch: 1, callId: first.callId, tool: 'ask_jarvis', effect: 'unconfirmed' },
    ]);
    expect(typedFirst.cancels).toEqual([{ identity: { callId: first.callId }, tool: 'ask_jarvis' }]);
    expect(first.run.aborted).toBe(true);
    await quiet();
    expect(typedProvider.runs).toHaveLength(1);

    // The provider call (key delegation-1) is dispatched in epoch 1 and kept past a reconnect; the typed lookup of epoch 2 shares its call id and is queued.
    const providerProvider = simulatedProvider();
    const providerFirst = await startHarness({ realTurns: providerProvider.agent });
    const device = providerFirst.device();
    const call = await enter(providerFirst, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    providerFirst.voiceAsk(call.sessionId, 'delegation-1', 'typed_2');
    await until(() => providerProvider.runs.length === 1, 'the provider turn on the real PI turns');
    device.offer(offerSdp(2));
    await device.waitFor(() => device.of('jarvis.live.session.resumed').length === 1, 'the resumed frame');
    device.sendTyped('What is next today?');
    await device.waitFor(() => typedStarts(device).length === 1, 'the typed work started frame');
    expect(typedStarts(device)[0]).toMatchObject({ callId: 'typed_2', epoch: 2 });
    const two = await stopNamed(device, { kind: 'all_work' }, { epoch: 2 });
    expect(callsOf(two)).toEqual([
      { epoch: 1, callId: 'typed_2', delegationId: 'delegation-1', tool: 'ask_jarvis', effect: 'unconfirmed' },
      { epoch: 2, callId: 'typed_2', tool: 'ask_jarvis', effect: 'never_started' },
    ]);
    // The provider turn is cancelled under its delegation id, not swallowed for sharing the typed turn's call id, and the queued typed turn never starts.
    expect(providerFirst.cancels).toHaveLength(1);
    expect(providerFirst.cancels[0]).toMatchObject({ identity: { callId: 'typed_2', delegationId: 'delegation-1' }, tool: 'ask_jarvis' });
    expect(providerProvider.runs[0]!.aborted).toBe(true);
    await quiet();
    expect(providerProvider.runs).toHaveLength(1);
    expect(providerFirst.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_stop"') && line.includes('"outcome":"forwarded"'))).toHaveLength(0);
    expect(device.closedWith()).toBeUndefined();
  });

  it('a typed lookup that fails ends failed once and says nothing else; a timeout adds the one reply.unavailable for its own message; a superseded result is no failure; and the call and the next lookup go on', async () => {
    const harness = await startHarness();
    const { device, call, callId } = await typedRunning(harness);
    const finished = (id: string) => device.of('jarvis.live.work.finished').filter(frame => frame.callId === id);
    const notices = () => device.of('jarvis.voice.reply.unavailable');
    const nextCall = async (text: string) => {
      const before = harness.started.length;
      device.sendTyped(text);
      await until(() => harness.started.length === before + 1, 'the next typed turn');
      return harness.started[before]!.callId;
    };

    // An ordinary failed read: the executor's own words, whatever they say, reach no one and are never an answer.
    harness.settle(callId, { ok: false, error: 'raw failure text', answer: 'Nothing changed, try again.' });
    await device.waitFor(() => finished(callId).length === 1, 'the failed finish');
    await quiet();
    expect(finished(callId)).toEqual([expect.objectContaining({ outcome: 'failed' })]);
    expect(finished(callId)[0]).not.toHaveProperty('delegationId');
    expect(notices()).toEqual([]);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
    expect(commentary(harness, call.sessionId)).toEqual([]);
    expect(JSON.stringify([device.frames, harness.service.received(call.sessionId)])).not.toMatch(/raw failure text|Nothing changed/);

    // A timeout is a failed lookup and, for the typed message, the one no-reply notice the turn owes: one finish and one notice, never two of either.
    const second = await nextCall('And then?');
    harness.settle(second, { ok: false, outcome: 'timeout', error: 'timed out' });
    await device.waitFor(() => notices().length === 1, 'the one notice');
    await quiet();
    expect(finished(second)).toEqual([expect.objectContaining({ outcome: 'failed' })]);
    expect(notices()).toEqual([{ type: 'jarvis.voice.reply.unavailable', messageId: '2', reason: 'timeout' }]);

    // A result that was cancelled or superseded is the end of abandoned work: no failure, no notice, and nothing is stored or voiced.
    const third = await nextCall('Anything else?');
    harness.settle(third, { ok: false, outcome: 'superseded' });
    await device.waitFor(() => finished(third).length === 1, 'the superseded finish');
    await quiet();
    expect(finished(third)).toEqual([expect.objectContaining({ outcome: 'session_ended' })]);
    expect(notices()).toHaveLength(1);
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);

    // The call, its lane and its lookups are all still there: the next press answers, is stored once and is voiced once, and a provider lookup runs.
    const fourth = await nextCall('Is the room free?');
    harness.held.get(fourth)!('Yes.');
    await until(() => commentary(harness, call.sessionId).length === 1, 'the answer written to Foundry');
    expect(finished(fourth)).toEqual([expect.objectContaining({ outcome: 'answered' })]);
    expect(harness.store.messages.filter(message => message.role === 'jarvis').map(message => message.text)).toEqual(['Yes.']);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.some(item => item.callId === 'call-1'), 'the provider lookup');
    expect(notices()).toHaveLength(1);
    expect(device.closedWith()).toBeUndefined();
  });

  it('on the real work path a provider that fails ends the typed lookup failed, once, with the raw error shown to no one, and the call takes the next press', async () => {
    const provider = simulatedProvider();
    const harness = await startHarness({ realTurns: provider.agent });
    const { device, call, run, callId } = await realTyped(harness, provider);
    run.fail('upstream exploded with raw detail');
    await device.waitFor(() => device.of('jarvis.live.work.finished').some(frame => frame.callId === callId), 'the finish');
    await quiet();
    expect(device.of('jarvis.live.work.finished').filter(frame => frame.callId === callId)).toEqual([expect.objectContaining({ outcome: 'failed' })]);
    expect(device.of('jarvis.live.work.finished')[0]).not.toHaveProperty('delegationId');
    expect(harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
    expect(commentary(harness, call.sessionId)).toEqual([]);
    expect(JSON.stringify([device.frames, harness.service.received(call.sessionId)])).not.toContain('raw detail');
    expect(harness.cancels).toEqual([]);

    device.sendTyped('Try the calendar.');
    await until(() => provider.runs.length === 2, 'the next turn on the real PI turns');
    provider.runs[1]!.finish('Nothing today.');
    await until(() => commentary(harness, call.sessionId).length === 1, 'the answer written to Foundry');
    expect(harness.store.messages.filter(message => message.role === 'jarvis').map(message => message.text)).toEqual(['Nothing today.']);
    expect(device.closedWith()).toBeUndefined();
  });

  // What the actual shared executor hands the broker for each way a turn can end, and what then survives to History and the device. The
  // broker reads only `ok`, `outcome`, `visual` and `uncertainEffect` of it, so a verified write the model never wrote up (`ok:false`
  // with a receipt as its words) is a failed lookup with its words dropped, exactly like a failed read. Nothing here treats it as success.
  it('on the real work path only a recovered read and a visual-only answer survive a turn that did not end ok: a confirmed write with no closing words is failed and its receipt words reach neither History nor the device', async () => {
    const provider = simulatedProvider();
    const harness = await startHarness({ realTurns: provider.agent });
    const { device, call, run } = await realTyped(harness, provider);
    const finished = () => device.of('jarvis.live.work.finished');
    const jarvis = () => harness.store.messages.filter(message => message.role === 'jarvis').map(message => message.text);
    const press = async (text: string) => {
      const before = provider.runs.length;
      device.sendTyped(text);
      await until(() => provider.runs.length === before + 1, 'the next turn on the real PI turns');
      return provider.runs[before]!;
    };

    // A complete, verified read the model never wrote up: the shared executor's recovery makes it an ordinary ok answer, which is stored and voiced once.
    run.fail(new PiGatewayError('pi_failed', 'no_reply', { detail: 'no_reply', receipt: 'Your next meeting is at ten.', answered: true }));
    await until(() => commentary(harness, call.sessionId).length === 1, 'the recovered read written to Foundry');
    expect(finished()).toEqual([expect.objectContaining({ callId: 'typed_1', outcome: 'answered' })]);
    expect(jarvis()).toEqual(['Your next meeting is at ten.']);

    // A confirmed write whose closing words were never written: the executor's output is `ok:false` with the receipt as its words, so the lookup is failed
    // and the receipt reaches neither History nor Foundry. This is the evidence the broker's `failed` cannot carry (see the report).
    const write = await press('Mark rent as paid.');
    write.fail(new PiGatewayError('pi_failed', 'reply_not_written', { receipt: 'Completed task: Pay rent.' }));
    await device.waitFor(() => finished().length === 2, 'the finish of the write');
    await quiet();
    expect(finished()[1]).toMatchObject({ callId: expect.stringMatching(/^typed_\d+$/), outcome: 'failed' });
    expect(finished()[1]).not.toHaveProperty('delegationId');
    expect(jarvis()).toEqual(['Your next meeting is at ten.']);
    expect(commentary(harness, call.sessionId)).toHaveLength(1);
    expect(JSON.stringify([device.frames, harness.service.received(call.sessionId)])).not.toContain('Pay rent');
    expect(device.of('jarvis.voice.reply.unavailable')).toEqual([]);

    // A visual on Dan's screen that is the whole answer is answered, with nothing stored or voiced: there are no words to keep.
    const shown = await press('Show the map.');
    shown.visual();
    shown.finish('');
    await device.waitFor(() => finished().length === 3, 'the finish of the visual');
    await quiet();
    expect(finished()[2]).toMatchObject({ callId: expect.stringMatching(/^typed_\d+$/), outcome: 'answered' });
    expect(new Set(finished().map(frame => frame.callId)).size).toBe(3);
    expect(jarvis()).toEqual(['Your next meeting is at ten.']);
    expect(commentary(harness, call.sessionId)).toHaveLength(1);
    expect(device.closedWith()).toBeUndefined();
  });

  it('a lookup whose finish the device never saw is still named by its own epoch and call: a named stop finds nothing running for exactly that lookup, another lookup and a late result are untouched, and a bulk stop or an unknown name never say the same', async () => {
    const harness = await startHarness({ cancelEndsTurn: false });
    const { device, call, callId: first } = await typedRunning(harness);
    const finished = (id: string) => device.of('jarvis.live.work.finished').filter(frame => frame.callId === id);
    const nextCall = async (text: string) => {
      const before = harness.started.length;
      device.sendTyped(text);
      await until(() => harness.started.length === before + 1, 'the next typed turn');
      return harness.started[before]!.callId;
    };

    // The first lookup is answered; the client is taken to have dropped its finish. A second lookup is running when Dan's stop names the first.
    harness.held.get(first)!('Ten.');
    await device.waitFor(() => finished(first).length === 1, 'the first finish');
    await until(() => commentary(harness, call.sessionId).length === 1, 'the first answer written to Foundry');
    const second = await nextCall('And then?');
    expect(await stopNamed(device, byName(first))).toEqual({ status: 'nothing_running' });
    expect(harness.cancels).toEqual([]);
    expect(harness.started[1]!.signal.aborted).toBe(false);
    // The same words for a name that was never listed, or listed in another epoch, would be a different answer; it is the host's refusal.
    expect(await stopNamed(device, byName('typed_99'))).toEqual({ status: 'rejected', reason: 'unknown_work' });
    expect(await stopNamed(device, byName(first, 2))).toEqual({ status: 'rejected', reason: 'unknown_work' });

    // Dan stops the second; its executor ignores the cancel. A third press waits behind it and is listed, not run.
    expect(await stopNamed(device, byName(second))).toMatchObject({ status: 'applied', stoppedCallIds: [second], receipt: { calls: [{ callId: second, effect: 'unconfirmed' }] } });
    expect(harness.cancels).toEqual([{ identity: { callId: second }, tool: 'ask_jarvis' }]);
    device.sendTyped('Is the room free?');
    await device.waitFor(() => typedStarts(device).length === 3, 'the third lookup to be listed');
    expect(harness.started).toHaveLength(2);

    // The second lookup's result arrives late, beside the third: it is dropped, and the third then runs and answers as its own lookup.
    harness.held.get(second)!('Too late.');
    await until(() => harness.started.length === 3, 'the third turn');
    const third = harness.started[2]!.callId;
    expect(finished(second)).toEqual([expect.objectContaining({ outcome: 'stopped' })]);
    expect(await stopNamed(device, byName(second))).toEqual({ status: 'nothing_running' });
    expect(harness.cancels).toHaveLength(1);
    expect(harness.started[2]!.signal.aborted).toBe(false);
    expect(harness.store.messages.filter(message => message.role === 'jarvis').map(message => message.text)).toEqual(['Ten.']);
    harness.held.get(third)!('Yes.');
    await until(() => commentary(harness, call.sessionId).length === 2, 'the third answer written to Foundry');
    expect(finished(third)).toEqual([expect.objectContaining({ outcome: 'answered' })]);
    expect(finished(first)).toHaveLength(1);
    expect(finished(second)).toHaveLength(1);
    expect(harness.store.messages.filter(message => message.role === 'jarvis').map(message => message.text)).toEqual(['Ten.', 'Yes.']);

    // With nothing running a bulk stop gives the same bare result: it names no lookup, so only the one the device asked about by name says anything about it.
    expect(await stopNamed(device, { kind: 'all_work' })).toEqual({ status: 'nothing_running' });
    expect(device.closedWith()).toBeUndefined();
  });
});

describe('Live entry: the stop Dan chose stays pinned to his own message', () => {
  const owner = ownerId.toLowerCase();
  const stopAt = (motionId: string) => ({ motion: { workspaceSessionId: 'ws-1', tabId: 'web-1', motionId } });
  const gated = (harness: Harness) => {
    const gate = harness.store.gateNextPress();
    harness.gates.push(gate);
    return gate;
  };

  it('typed: M1 is in view when Dan sends, M2 lands while the first write is still storing, and his message still means M1; a later fresh request sees M2', async () => {
    const harness = await startHarness();
    const workContext = harness.app.workContext;
    const noted = vi.spyOn(workContext, 'noteRequest');
    const device = harness.device();
    await enter(harness, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');

    workContext.recordScrollStop(owner, stopAt('m1'));
    const write = gated(harness);
    device.sendTyped('Read me that passage again.');
    await write.reached;
    // The write has not committed: nothing is stored, bound or dispatched while M2 lands.
    expect(harness.store.messages).toEqual([]);
    expect(noted).not.toHaveBeenCalled();
    workContext.recordScrollStop(owner, stopAt('m2'));
    write.release();
    await device.waitFor(() => device.typed.view().saved.length === 1, 'the saved receipt');

    const messageId = device.typed.view().saved[0]!.messageId;
    expect(noted).toHaveBeenCalledTimes(1);
    expect(noted).toHaveBeenCalledWith(owner, messageId, expect.anything());
    expect(workContext.stopForRequest(owner, messageId, { mayStopItself: false })).toMatchObject({ kind: 'stop', entry: { motion: { motionId: 'm1' } } });
    expect(workContext.stopForRequest(owner, messageId, { mayStopItself: true })).toEqual({ kind: 'moved' });

    // A request that arrives after M2 landed has M2 in view, and the first request's pin is untouched by it.
    await until(() => harness.started.length === 1, 'the first work turn');
    harness.held.get(harness.started[0]!.callId)!('Done.');
    device.typed.type('And now this one.');
    device.typed.send();
    await device.waitFor(() => device.typed.view().saved.length === 2, 'the second saved receipt');
    const later = device.typed.view().saved[1]!.messageId;
    expect(workContext.stopForRequest(owner, later, { mayStopItself: false })).toMatchObject({ kind: 'stop', entry: { motion: { motionId: 'm2' } } });
    expect(workContext.stopForRequest(owner, messageId, { mayStopItself: false })).toMatchObject({ kind: 'stop', entry: { motion: { motionId: 'm1' } } });
  });

  it('typed: with nothing in view when Dan sends, an M2 that lands during the first write is never his', async () => {
    const harness = await startHarness();
    const workContext = harness.app.workContext;
    const device = harness.device();
    await enter(harness, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');

    const write = gated(harness);
    device.sendTyped('Read me that passage again.');
    await write.reached;
    workContext.recordScrollStop(owner, stopAt('m2'));
    write.release();
    await device.waitFor(() => device.typed.view().saved.length === 1, 'the saved receipt');

    const messageId = device.typed.view().saved[0]!.messageId;
    expect(workContext.stopForRequest(owner, messageId, { mayStopItself: false })).toEqual({ kind: 'none' });
    expect(workContext.stopForRequest(owner, messageId, { mayStopItself: true })).toEqual({ kind: 'none' });
  });

  it('typed: a retry of a saved press never takes a view or binds one, so a later stop is not claimed for the old message', async () => {
    const harness = await startHarness();
    const workContext = harness.app.workContext;
    const accepted = vi.spyOn(workContext, 'acceptRequest');
    const noted = vi.spyOn(workContext, 'noteRequest');
    const device = harness.device();
    const call = await enter(harness, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    await saveVoicePress(harness.store.store, { owner: ownerId, id: typedId(1), sessionId: call.jarvisSessionId, text: 'Open the second tab.' });
    workContext.recordScrollStop(owner, stopAt('m1'));

    device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: 'Open the second tab.' }));
    await device.waitFor(() => device.of(`${TYPED}.receipt`).length === 1, 'the receipt of the saved press');
    // A view is taken for every authenticated frame, before the first await, but it is spent only where a message was stored.
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(noted).not.toHaveBeenCalled();
    expect(workContext.stopForRequest(owner, '1', { mayStopItself: false })).toEqual({ kind: 'unknown' });
  });

  it('spoken: the host takes the view first, M2 lands while it stores the words, and the stored message still means M1', async () => {
    const harness = await startHarness();
    const workContext = harness.app.workContext;
    const device = harness.device();
    const call = await enter(harness, device);

    workContext.recordScrollStop(owner, stopAt('m1'));
    const write = harness.holdSpokenWrite();
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await write.reached;
    workContext.recordScrollStop(owner, stopAt('m2'));
    write.release();
    await until(() => harness.started.length === 1, 'the work turn');

    const spoken = harness.store.messages.find(message => message.role === 'dan')!;
    expect(workContext.stopForRequest(owner, spoken.id, { mayStopItself: false })).toMatchObject({ kind: 'stop', entry: { motion: { motionId: 'm1' } } });
  });

  it('spoken: the bind context hands out one opaque view that binds to one message, and a message with no view stays unknown', async () => {
    const harness = await startHarness();
    const workContext = harness.app.workContext;
    const device = harness.device();
    await enter(harness, device);
    const context = harness.binds[0]!;
    workContext.recordScrollStop(owner, stopAt('m1'));

    const view = context.acceptRequest();
    expect(view).toBeDefined();
    expect(context.anchorRequest('50', view)).toBe('pinned');
    // The view is spent by its first message, and a later view cannot be recaptured for it.
    expect(context.anchorRequest('51', view)).toBe('refused');
    // Nothing in the broker marks where an utterance began, so a host that took no view leaves the message unknown, never newest.
    expect(context.anchorRequest('52', undefined)).toBe('no_view');
    workContext.recordScrollStop(owner, stopAt('m2'));
    expect(workContext.stopForRequest(owner, '50', { mayStopItself: false })).toMatchObject({ kind: 'stop', entry: { motion: { motionId: 'm1' } } });
    expect(workContext.stopForRequest(owner, '51', { mayStopItself: false })).toEqual({ kind: 'unknown' });
    expect(workContext.stopForRequest(owner, '52', { mayStopItself: false })).toEqual({ kind: 'unknown' });
  });
});

describe('Live entry: voice work is one execution and stops with the call', () => {
  it('runs a Jarvis work turn once, keeps it across a reconnect without running it again, and stops it with End', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the work turn');
    await device.waitFor(() => device.of('jarvis.live.work.started').length === 1, 'the work started frame');
    expect(device.of('jarvis.live.work.started')[0]).toMatchObject({ callId: 'call-1', tool: 'ask_jarvis', grantId: call.grantId, epoch: 1 });

    // A reconnect keeps the running turn and names it to the device; it does not start it again.
    device.offer(offerSdp(2));
    await device.waitFor(() => device.of('jarvis.live.session.resumed').length === 1, 'the resumed frame');
    expect(device.of('jarvis.live.session.resumed')[0]).toMatchObject({ epoch: 2, retained: [expect.objectContaining({ callId: 'call-1', state: 'running' })] });
    await quiet();
    expect(harness.started).toHaveLength(1);
    expect(harness.started[0]!.signal.aborted).toBe(false);

    device.end();
    await closed(device);
    await until(() => harness.started[0]!.signal.aborted, 'the work turn to be stopped');
    // A late answer reaches no session: the broker already closed both.
    const second = harness.sid();
    await until(() => harness.closes(second) === 1, 'the second session to be closed');
    const before = [harness.service.received(call.sessionId).length, harness.service.received(second).length];
    harness.held.get('call-1')!('Too late.');
    await quiet();
    expect([harness.service.received(call.sessionId).length, harness.service.received(second).length]).toEqual(before);
    expect(harness.started).toHaveLength(1);
  });

  it('a socket that disappears ends the call: the session is closed, the work is stopped and the old grant is dead on a new socket', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the work turn');

    device.close();
    await until(() => harness.closes(call.sessionId) === 1, 'session.close at Foundry');
    expect(harness.started[0]!.signal.aborted).toBe(true);
    expect(harness.binds[0]!.signal.aborted).toBe(true);
    expect(harness.logged('voice.live_entry.ended')).toBe(1);
    // Only the call ends: its conversation stays open for Dan to return to, until he starts a new call.
    expect(harness.store.ended).toEqual([]);

    // A client that comes back without naming the conversation has a new socket, so a new entry with a new grant and no call.
    const again = harness.device();
    await again.waitFor(() => again.state() === 'entry', 'the entry frame');
    const stale = again.control('jarvis.live.stop', { target: { kind: 'speech' } }, { grantId: call.grantId, jarvisSessionId: call.jarvisSessionId, epoch: call.epoch });
    await again.waitFor(() => again.results.has(stale), 'the control result');
    expect(again.results.get(stale)).toMatchObject({ result: { status: 'rejected', reason: 'not_live' } });
    again.offer(offerSdp(3));
    await again.waitFor(() => again.state() === 'live', 'the new call');
    expect(again.binding()!.grantId).not.toBe(call.grantId);
    // A new call is Dan's choice of a new conversation, and ends the one the lost socket left open.
    expect(again.binding()!.jarvisSessionId).not.toBe(call.jarvisSessionId);
    expect(harness.store.ended).toEqual([{ id: call.jarvisSessionId, usage: { allowWallClockFallback: false } }]);
    const oldGrant = again.control('jarvis.live.stop', { target: { kind: 'speech' } }, { grantId: call.grantId });
    await again.waitFor(() => again.results.has(oldGrant), 'the old-grant result');
    expect(again.results.get(oldGrant)).toMatchObject({ result: { status: 'rejected', reason: 'stale_grant' } });
    expect(harness.closes(call.sessionId)).toBe(1);
  });
});

describe('Live entry: revocation and shutdown end the call and ask Foundry to close it', () => {
  it('a revoked owner session ends the call as revoked on the spot and a revoked grant cannot connect again', async () => {
    const harness = await startHarness();
    const device = harness.device({ token: iphoneToken, path: '/voice/live' });
    const call = await enter(harness, device);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the work turn');

    harness.app.ownerSessionConnections!.closeSession('session-ios-1');
    await closed(device);
    expect(device.of('jarvis.live.ended')).toEqual([{ type: 'jarvis.live.ended', reason: 'revoked', jarvisSessionId: call.jarvisSessionId, grantId: call.grantId }]);
    expect(device.closedWith()).toEqual({ code: 1008, reason: 'Session ended' });
    await until(() => harness.closes(call.sessionId) === 1, 'session.close at Foundry');
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
    expect(harness.started[0]!.signal.aborted).toBe(true);
    await quiet();
    expect(harness.closes(call.sessionId)).toBe(1);
    expect(harness.service.creates).toHaveLength(1);
  });

  it('a service that is stopping ends the call as shutdown, closes the session and the conversation, and starts nothing', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    await harness.app.close();
    await closed(device);
    expect(device.of('jarvis.live.ended')).toEqual([{ type: 'jarvis.live.ended', reason: 'shutdown', jarvisSessionId: call.jarvisSessionId, grantId: call.grantId }]);
    expect(device.closedWith()).toEqual({ code: 1012, reason: 'Service restarting; reconnect' });
    await until(() => harness.closes(call.sessionId) === 1, 'session.close at Foundry');
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
    expect(harness.store.ended).toEqual([{ id: '1', usage: { allowWallClockFallback: false } }]);
    expect(harness.service.creates).toHaveLength(1);
  });
});

describe('Live entry: the grant\'s device-stop link is one port per grant and a device stop is not a cancellation', () => {
  const clientId = '7c1f1c4e-0a3b-4f5d-9e2a-3b6d8c0f1a21';
  const origin = (extra: Partial<WindowsTurnOrigin> = {}): WindowsTurnOrigin => ({ clientId, ownerId, surface: 'desktop', ...extra });
  const windows = (harness: Harness) => harness.device({ token: windowsToken, path: '/voice/live' });
  const receipt = (callId = 'call-1', receiptId = 'receipt-1'): LiveDeviceStoppedReport => ({ epoch: 1, callId, effect: 'device_stopped', receiptId });

  it('builds one link per grant for the broker\'s exact grant and keeps it across a recovered sideband and a new epoch of that grant', async () => {
    const harness = await startHarness({ stopLink: true });
    const device = harness.device();
    const call = await enter(harness, device);
    expect(harness.stopLinks.map(link => link.binding)).toEqual([{ liveGrantId: call.grantId }]);

    harness.service.dropSideband(call.sessionId);
    await device.waitFor(() => device.of('jarvis.live.state').some(frame => frame.state === 'degraded'), 'the degraded state');
    await until(() => {
      if (device.of('jarvis.live.state').some(frame => frame.state === 'live')) return true;
      harness.clock.advance(PROPOSED_LIVE_BOUNDS.reattachDelaysMs[0]!);
      return false;
    }, 'the live state again');
    device.offer(offerSdp(2));
    await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the second epoch');
    await quiet();
    expect(device.binding()).toMatchObject({ grantId: call.grantId, epoch: 2 });
    expect(harness.stopLinks).toHaveLength(1);
    expect(harness.stopLinks[0]!.closes).toBe(0);

    device.end();
    await closed(device);
    await until(() => harness.stopLinks[0]!.closes === 1, 'the link to be closed');
    await quiet();
    expect(harness.stopLinks).toHaveLength(1);
    expect(harness.stopLinks[0]!.closes).toBe(1);
  });

  it('a second device replaces the first: the old grant\'s link is closed once, and the new grant has its own link that stays open', async () => {
    const harness = await startHarness({ stopLink: true });
    const first = harness.device();
    const firstCall = await enter(harness, first);
    const second = harness.device();
    const secondCall = await enter(harness, second, 2);
    await until(() => harness.stopLinks[0]!.closes === 1, 'the old link to be closed');
    await quiet();
    expect(harness.stopLinks.map(link => [link.binding.liveGrantId, link.closes])).toEqual([[firstCall.grantId, 1], [secondCall.grantId, 0]]);
  });

  it.each([
    ['a lost socket', async (harness: Harness, device: LiveDevice) => { device.close(); await until(() => harness.logged('voice.live_entry.ended') === 1, 'the call to end'); }],
    ['a revoked owner session', async (harness: Harness) => { harness.app.ownerSessionConnections!.closeSession('session-ios-1'); await until(() => harness.store.ended.length === 1, 'the conversation to end'); }],
    ['a service that is stopping', async (harness: Harness) => { await harness.app.close(); }],
  ])('%s closes the grant\'s link exactly once', async (_name, end) => {
    const harness = await startHarness({ stopLink: true });
    const device = harness.device({ token: iphoneToken, path: '/voice/live' });
    await enter(harness, device);
    await end(harness, device);
    await until(() => harness.stopLinks[0]!.closes === 1, 'the link to be closed');
    await quiet();
    expect(harness.stopLinks).toHaveLength(1);
    expect(harness.stopLinks[0]!.closes).toBe(1);
  });

  it('an End before the Foundry session exists still closes the link made for that grant once, and the late session is closed by the one orphan owner', async () => {
    const harness = await startHarness({ stopLink: true });
    const held = harness.service.holdNextCreate();
    harness.gates.push(held);
    const device = harness.device();
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(1));
    await until(() => harness.binds.length === 1, 'the grant to be minted');
    device.end();
    await closed(device);
    held.release();
    await until(() => harness.service.sessionIds().length === 1, 'the late Foundry session');
    await until(() => harness.closes(harness.sid()) === 1, 'the orphan close request');
    harness.service.closeSession(harness.sid(), 'close_requested', { input_tokens: 12 });
    await until(() => harness.logged('voice.live_entry.orphan_closed') === 1, 'the orphan close to be confirmed');
    await quiet();
    expect(harness.stopLinks.map(link => [link.binding.liveGrantId, link.closes])).toEqual([[harness.binds[0]!.grant.grantId, 1]]);
    expect(harness.closes(harness.sid())).toBe(1);
  });

  it('a stale link never reaches the next grant: after a replacement its receipt is not_stopped, even for the same epoch and call id, and the new call is untouched', async () => {
    const harness = await startHarness({ stopLink: true, spokenOrigin: () => origin() });
    const first = windows(harness);
    const firstCall = await enter(harness, first);
    harness.voiceAsk(firstCall.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the first work turn');

    const second = windows(harness);
    const secondCall = await enter(harness, second, 2);
    await until(() => harness.stopLinks[0]!.closes === 1, 'the old link to be closed');
    harness.voiceAsk(secondCall.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 2, 'the second work turn');

    // Epoch 1 and call-1 name a call in BOTH grants. The old link was bound to the first grant's transport only.
    expect(harness.stopLinks[0]!.report(receipt())).toBe('not_stopped');
    await quiet();
    expect(second.of('jarvis.live.work.effect')).toEqual([]);
    expect(harness.started[1]!.signal.aborted).toBe(false);
    expect(reported(harness, 'recorded')).toBe(0);

    expect(harness.stopLinks[1]!.report(receipt())).toBe('recorded');
    await second.waitFor(() => second.of('jarvis.live.work.effect').length === 1, 'the effect frame for the new call');
    expect(first.of('jarvis.live.work.effect')).toEqual([]);
  });

  describe('the name a call carries on its Windows origin', () => {
    const forged = { liveGrantId: 'forged-grant', epoch: 9, callId: 'forged-call' };
    const windowsPath = { token: windowsToken, path: '/voice/live' };
    const iphonePath = { token: iphoneToken, path: '/voice/live' };
    const otherOwner = '00000000-0000-0000-0000-000000000099';

    it.each([
      ['Windows scope, this owner\'s origin', windowsPath, () => origin(), 'stamped'],
      ['Windows scope, this owner\'s origin carrying a forged name', windowsPath, () => origin({ liveWork: forged }), 'stamped'],
      ['iPhone scope with an origin', iphonePath, () => origin(), 'bare'],
      ['iPhone scope with an origin carrying a forged name', iphonePath, () => origin({ liveWork: forged }), 'bare'],
      ['Windows scope, another owner\'s origin carrying a forged name', windowsPath, () => origin({ ownerId: otherOwner, liveWork: forged }), 'bare'],
    ] as const)('%s', async (_name, path, spoken, expected) => {
      const harness = await startHarness({ stopLink: true, spokenOrigin: spoken });
      const device = harness.device(path);
      const call = await enter(harness, device);
      harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
      await until(() => harness.started.length === 1, 'the work turn');
      const named = harness.started[0]!.request.windowsOrigin!;
      if (expected === 'stamped') expect(named.liveWork).toEqual({ liveGrantId: call.grantId, epoch: 1, callId: 'call-1' });
      else expect(named).not.toHaveProperty('liveWork');
      expect(named).toMatchObject({ clientId, surface: 'desktop' });
    });

    it('no origin, no name: words that carry none are handed on as they are', async () => {
      const harness = await startHarness({ stopLink: true });
      const device = windows(harness);
      const call = await enter(harness, device);
      harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
      await until(() => harness.started.length === 1, 'the work turn');
      expect(harness.started[0]!.request.windowsOrigin).toBeUndefined();
      expect(harness.stopLinks[0]!.report(receipt())).toBe('not_stopped');
    });
  });

  it('a stamped, dispatched call records the device stop once and tells the device; that stop is neither a cancellation of the call nor of anything else', async () => {
    const harness = await startHarness({ stopLink: true, spokenOrigin: () => origin() });
    const device = windows(harness);
    const call = await enter(harness, device);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the work turn');

    expect(harness.stopLinks[0]!.report(receipt())).toBe('recorded');
    await device.waitFor(() => device.of('jarvis.live.work.effect').length === 1, 'the effect frame');
    expect(device.of('jarvis.live.work.effect')[0]).toEqual({
      type: 'jarvis.live.work.effect', delegationId: 'delegation-1', callId: 'call-1', effect: 'device_stopped', receiptId: 'receipt-1',
      jarvisSessionId: call.jarvisSessionId, grantId: call.grantId, epoch: 1,
    });
    expect(harness.stopLinks[0]!.report(receipt('call-1', 'receipt-2'))).toBe('duplicate');
    expect(harness.stopLinks[0]!.report(receipt('call-9'))).toBe('unknown_work');
    await quiet();
    expect(device.of('jarvis.live.work.effect')).toHaveLength(1);
    expect([reported(harness, 'recorded'), reported(harness, 'duplicate'), reported(harness, 'unknown_work')]).toEqual([1, 1, 1]);
    // The motion stopped; the turn that started it still runs, and nothing else was cancelled or ended.
    expect(harness.started[0]!.signal.aborted).toBe(false);
    expect(device.of('jarvis.live.work.finished')).toEqual([]);
    expect(device.closedWith()).toBeUndefined();
    expect(harness.closes(call.sessionId)).toBe(0);
  });

  it.each([
    ['a hangup', async (_harness: Harness, device: LiveDevice) => { device.control('jarvis.live.hangup', {}); }],
    ['End', async (_harness: Harness, device: LiveDevice) => { device.end(); }],
    ['a revoked owner session', async (harness: Harness) => { harness.app.ownerSessionConnections!.closeSession('session-win-1'); }],
  ])('%s: a report that re-enters while the transport stops the call\'s run records nothing and reaches no device, and neither does the old grant afterwards', async (_name, end) => {
    const harness = await startHarness({ stopLink: true, spokenOrigin: () => origin() });
    const device = windows(harness);
    const call = await enter(harness, device);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the work turn');
    const reentrant: LiveEffectOutcome[] = [];
    harness.started[0]!.signal.addEventListener('abort', () => { reentrant.push(harness.stopLinks[0]!.report(receipt())); });

    await end(harness, device);
    await closed(device);
    expect(reentrant).toEqual(['not_stopped']);
    expect(harness.stopLinks[0]!.report(receipt('call-1', 'receipt-2'))).toBe('not_stopped');
    await quiet();
    expect(device.of('jarvis.live.work.effect')).toEqual([]);
    expect(reported(harness, 'recorded')).toBe(0);
    expect(harness.stopLinks[0]!.closes).toBe(1);
  });

  it('an unstamped call is never confirmed from a device receipt, and its run is left alone', async () => {
    const harness = await startHarness({ stopLink: true, spokenOrigin: () => origin() });
    const device = harness.device();
    const call = await enter(harness, device);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the work turn');
    expect(harness.stopLinks[0]!.report(receipt())).toBe('not_stopped');
    await quiet();
    expect(device.of('jarvis.live.work.effect')).toEqual([]);
    expect(harness.started[0]!.signal.aborted).toBe(false);
  });

  it('a stop of a finished start is nothing_running and says nothing about the device, whose own receipt is still recorded for that call', async () => {
    const harness = await startHarness({ stopLink: true, spokenOrigin: () => origin() });
    const device = windows(harness);
    const call = await enter(harness, device);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the work turn');
    harness.held.get('call-1')!('Done.');
    await device.waitFor(() => device.of('jarvis.live.work.finished').length === 1, 'the finished frame');

    const stop = device.control('jarvis.live.stop', { target: { kind: 'work', delegationId: 'delegation-1' } });
    await device.waitFor(() => device.results.has(stop), 'the stop result');
    expect(device.results.get(stop)).toMatchObject({ result: { status: 'nothing_running' } });
    await quiet();
    expect(device.of('jarvis.live.work.effect')).toEqual([]);

    expect(harness.stopLinks[0]!.report(receipt())).toBe('recorded');
    await device.waitFor(() => device.of('jarvis.live.work.effect').length === 1, 'the effect frame');
    expect(device.of('jarvis.live.work.effect')[0]).toMatchObject({ callId: 'call-1', effect: 'device_stopped' });
  });

  it('a press that could not be saved is rejected on a call that stays open and is never reported as a delivered or stopped effect', async () => {
    const harness = await startHarness({ stopLink: true, spokenOrigin: () => origin() });
    const device = windows(harness);
    await enter(harness, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    harness.store.failNextPress('unavailable');
    device.sendTyped('Open the second tab.');
    await device.waitFor(() => device.of(`${TYPED}.receipt`).length === 1, 'the refusal');
    await quiet();
    expect(device.of(`${TYPED}.receipt`)[0]).toMatchObject({ status: 'rejected', reason: 'unavailable' });
    expect(device.closedWith()).toBeUndefined();
    // The grant is still the call's own: its link stays open, and nothing was started, announced or reported.
    expect(harness.stopLinks[0]!.closes).toBe(0);
    expect(harness.started).toEqual([]);
    expect(device.of('jarvis.live.work.effect')).toEqual([]);
    expect(reported(harness, 'recorded')).toBe(0);
    // A lost acknowledgement is unknown and still ends the call, so its grant and link are over.
    harness.store.failNextPress('lost_ack');
    device.sendTyped('Open the second tab.');
    await closed(device);
    expect(device.closedWith()).toMatchObject({ code: 1011 });
    await until(() => harness.stopLinks[0]!.closes === 1, 'the link to be closed');
    expect(harness.stopLinks[0]!.report(receipt())).toBe('not_stopped');
    expect(device.of('jarvis.live.work.effect')).toEqual([]);
  });
});

describe('Live entry: a device stop reaches Live through the app\'s own Windows channel, for the exact call of the grant that started the motion', () => {
  const windowsClient = '7c1f1c4e-0a3b-4f5d-9e2a-3b6d8c0f1a21';
  const SHARE = 'share-grant-1';
  const tab = (n: number) => `web-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const running = { acted: true, action: 'scroll', scrollState: 'running' };
  const stoppedReceipt = { acted: true, action: 'scroll', scrollState: 'stopped' };
  const spoken = (): WindowsTurnOrigin => ({ clientId: windowsClient, ownerId, surface: 'desktop', grant: SHARE });
  const windowsDevice = (harness: Harness) => harness.device({ token: windowsToken, path: '/voice/live' });
  const effects = (device: LiveDevice) => device.of('jarvis.live.work.effect');

  interface WindowsApp {
    readonly sessionId: string;
    /** The commands the stream delivered, in order: each is the motion or stop the receipt will name by `id`. */
    readonly frames: Frame[];
    readonly cancels: Frame[];
    disconnect(): void;
  }

  /** Dan's Windows app as the real stream `/now/events` serves it: the same headers and frames, and receipts posted back over HTTP. */
  function connectWindowsApp(harness: Harness): Promise<WindowsApp> {
    return new Promise((resolve, reject) => {
      const frames: Frame[] = [];
      const cancels: Frame[] = [];
      let buffer = '';
      let ready = false;
      const request = http.request({
        host: '127.0.0.1',
        port: harness.port,
        path: '/now/events',
        headers: { authorization: `Bearer ${ENTRA}`, accept: 'text/event-stream', 'x-jarvis-windows-client': windowsClient, 'x-jarvis-panel-browser': '1' },
      }, response => {
        if (response.statusCode !== 200) {
          reject(new Error(`the stream answered ${response.statusCode}`));
          return;
        }
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          buffer += chunk;
          for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const event = /^event: (.+)$/mu.exec(block)?.[1];
            const data = /^data: (.+)$/mu.exec(block)?.[1];
            if (!event || !data) continue;
            const body = JSON.parse(data) as Frame;
            if (event === 'windows-browser') frames.push(body);
            else if (event === 'windows-browser-cancel') cancels.push(body);
            else if (event === 'workspace-ready' && !ready) {
              ready = true;
              resolve({ sessionId: String(body.sessionId), frames, cancels, disconnect: () => { request.destroy(); } });
            }
          }
        });
      });
      request.on('error', error => { if (!ready) reject(error); });
      request.end();
      cleanups.push(() => { request.destroy(); });
    });
  }

  const post = async (harness: Harness, app: WindowsApp, id: string, tabId: string, success: boolean, result?: unknown): Promise<number> => {
    const response = await fetch(`http://127.0.0.1:${harness.port}/now/windows/browser/${id}/receipt`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ENTRA}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: app.sessionId, tabId, success, ...(result === undefined ? {} : { result }) }),
    });
    return response.status;
  };

  /** The real host with its own Windows channel and one real Windows app on it; the entry builds its stop link on that channel. */
  async function world(options: HarnessOptions = {}) {
    const harness = await startHarness({ spokenOrigin: spoken, windowsRoutes: true, ...options });
    const channel = harness.app.workspaceCommands.windowsBrowser;
    // Every link the entry builds listens to the channel; counting them shows when one is opened and when it is closed.
    const links = { opened: 0, closed: 0 };
    const observe = channel.observeMotions.bind(channel);
    channel.observeMotions = listener => {
      links.opened += 1;
      const unobserve = observe(listener);
      return () => { links.closed += 1; unobserve(); };
    };
    const app = await connectWindowsApp(harness);

    /** The model asks Jarvis for one more piece of work in this call; resolves with the run the executor was handed. */
    const ask = async (live: { readonly sessionId: string }, n: number): Promise<Started> => {
      const before = harness.started.length;
      harness.voiceAsk(live.sessionId, `delegation-${n}`, `call-${n}`);
      await until(() => harness.started.length > before, `the work turn of call-${n}`);
      return harness.started[before]!;
    };
    /** The executor starts a continuous scroll under the share, with the call's own name, and the app confirms it is running. */
    const scroll = async (run: Started, n: number) => {
      const origin = run.request.windowsOrigin!;
      const tabId = tab(n);
      channel.recordSnapshot(ownerId, app.sessionId, tabId, origin.grant, { supportsContinuousScroll: true, snapshotId: `snap-${tabId}`, url: 'https://example.test/long-page' });
      const seen = app.frames.length;
      const start = channel.request(ownerId, app.sessionId, {
        kind: 'act', tabId, input: { tabId, snapshotId: `snap-${tabId}`, action: 'scroll', direction: 'down', mode: 'continuous' },
      } as never, new AbortController().signal, origin.grant, origin.liveWork);
      await until(() => app.frames.length > seen, 'the start command to reach the app');
      const motionId = String(app.frames[seen]!.id);
      expect(await post(harness, app, motionId, tabId, true, running)).toBe(204);
      await start;
      return { tabId, motionId };
    };
    /** Dan's own Stop in the Windows app: a stop command on the tab, under the share and with no Live call named. */
    const stopping = async (tabId: string) => {
      const seen = app.frames.length;
      const controller = new AbortController();
      const outcome = channel.request(ownerId, app.sessionId, {
        kind: 'act', tabId, input: { tabId, snapshotId: `snap-${tabId}`, action: 'scroll', mode: 'stop' },
      } as never, controller.signal, SHARE).then(() => 'resolved' as const, (error: unknown) => error);
      await until(() => app.frames.length > seen, 'the stop command to reach the app');
      return { stopId: String(app.frames[seen]!.id), tabId, controller, outcome };
    };
    const confirm = (stop: { readonly stopId: string; readonly tabId: string }) => post(harness, app, stop.stopId, stop.tabId, true, stoppedReceipt);
    /** The start call of a continuous scroll is answered once the motion runs; the motion goes on and the grant's one lane is free for the next lookup. */
    const answer = (run: Started) => harness.held.get(run.callId)!('The page is scrolling.');
    return { harness, channel, links, app, ask, scroll, stopping, confirm, answer };
  }
  type World = Awaited<ReturnType<typeof world>>;
  type Stop = Awaited<ReturnType<World['stopping']>>;

  it('one accepted stop is reported once for the exact call that started that motion; another motion, a repeated receipt and an unrelated lookup are untouched', async () => {
    const w = await world();
    const device = windowsDevice(w.harness);
    const live = await enter(w.harness, device);
    const calls: Started[] = [await w.ask(live, 1)];
    const m1 = await w.scroll(calls[0]!, 1);
    w.answer(calls[0]!);
    calls.push(await w.ask(live, 2));
    const m2 = await w.scroll(calls[1]!, 2);
    w.answer(calls[1]!);
    // The third call is an unrelated lookup that is still running: it moves no device.
    calls.push(await w.ask(live, 3));
    expect(calls.map(run => run.request.windowsOrigin?.liveWork)).toEqual([1, 2, 3].map(n => ({ liveGrantId: live.grantId, epoch: 1, callId: `call-${n}` })));
    await device.waitFor(() => device.of('jarvis.live.work.finished').length === 2, 'the two start calls to finish');
    const finished = device.of('jarvis.live.work.finished').map(frame => frame.callId);
    expect(finished).toEqual(['call-1', 'call-2']);

    const first = await w.stopping(m1.tabId);
    expect(await w.confirm(first)).toBe(204);
    await device.waitFor(() => effects(device).length === 1, 'the effect frame');
    expect(effects(device)[0]).toEqual({
      type: 'jarvis.live.work.effect', delegationId: 'delegation-1', callId: 'call-1', effect: 'device_stopped', receiptId: first.stopId,
      jarvisSessionId: live.jarvisSessionId, grantId: live.grantId, epoch: 1,
    });
    // The proof is the stop command's receipt, never the start of the motion.
    expect(first.stopId).not.toBe(m1.motionId);
    expect(await w.confirm(first)).toBe(409);
    await quiet();
    expect(effects(device)).toHaveLength(1);
    expect(reported(w.harness, 'recorded')).toBe(1);
    // M2 keeps scrolling and the unrelated lookup (call-3) was not cancelled or finished by the stop of M1.
    expect(w.channel.scrollState(ownerId, w.app.sessionId, m2.tabId, SHARE)?.continuousScrollActive).toBe(true);
    expect(calls[2]!.signal.aborted).toBe(false);
    expect(device.of('jarvis.live.work.finished').map(frame => frame.callId)).toEqual(finished);
    expect(device.closedWith()).toBeUndefined();

    const second = await w.stopping(m2.tabId);
    expect(await w.confirm(second)).toBe(204);
    await device.waitFor(() => effects(device).length === 2, 'the second effect frame');
    expect(effects(device).map(frame => [frame.delegationId, frame.callId, frame.receiptId])).toEqual([
      ['delegation-1', 'call-1', first.stopId],
      ['delegation-2', 'call-2', second.stopId],
    ]);
    await quiet();
    expect(effects(device)).toHaveLength(2);
    expect(reported(w.harness, 'recorded')).toBe(2);
  });

  it('a second grant of the same owner never hears the first grant\'s motion, even for the same epoch and call id, and the first grant\'s Windows Stop stays available', async () => {
    const w = await world();
    const first = windowsDevice(w.harness);
    const firstLive = await enter(w.harness, first);
    const m1 = await w.scroll(await w.ask(firstLive, 1), 1);

    const second = windowsDevice(w.harness);
    const secondLive = await enter(w.harness, second, 2);
    await until(() => w.links.closed === 1, 'the first grant\'s link to be closed');
    // Epoch 1 and call-1 name a call in both grants.
    const m2 = await w.scroll(await w.ask(secondLive, 1), 2);
    expect(w.links).toEqual({ opened: 2, closed: 1 });

    const loose = await w.stopping(m1.tabId);
    expect(await w.confirm(loose)).toBe(204);
    await quiet();
    expect(effects(first)).toEqual([]);
    expect(effects(second)).toEqual([]);
    expect(reported(w.harness, 'recorded')).toBe(0);

    const own = await w.stopping(m2.tabId);
    expect(await w.confirm(own)).toBe(204);
    await second.waitFor(() => effects(second).length === 1, 'the second grant\'s effect frame');
    expect(effects(second)[0]).toMatchObject({ callId: 'call-1', receiptId: own.stopId, grantId: secondLive.grantId, jarvisSessionId: secondLive.jarvisSessionId, epoch: 1 });
    await quiet();
    expect(effects(first)).toEqual([]);
    expect(reported(w.harness, 'recorded')).toBe(1);
  });

  it.each([
    ['stop all work', { kind: 'all_work' }],
    ['that delegation\'s Stop', { kind: 'work', delegationId: 'delegation-1' }],
  ])('%s ends the scroll a finished Live call left running; only Stop all also ends one started elsewhere', async (_name, target) => {
    const w = await world();
    const device = windowsDevice(w.harness);
    const live = await enter(w.harness, device);
    const run = await w.ask(live, 1);
    const m1 = await w.scroll(run, 1);
    w.answer(run);
    await device.waitFor(() => device.of('jarvis.live.work.finished').length === 1, 'the start call to finish');
    // A scroll Dan started elsewhere, under the same share: it carries no Live call's name.
    const loose = tab(3);
    w.channel.recordSnapshot(ownerId, w.app.sessionId, loose, SHARE, { supportsContinuousScroll: true, snapshotId: `snap-${loose}`, url: 'https://example.test/long-page' });
    const looseStart = w.channel.request(ownerId, w.app.sessionId, {
      kind: 'act', tabId: loose, input: { tabId: loose, snapshotId: `snap-${loose}`, action: 'scroll', direction: 'down', mode: 'continuous' },
    } as never, new AbortController().signal, SHARE);
    await until(() => w.app.frames.length === 2, 'the loose scroll to reach the app');
    expect(await post(w.harness, w.app, String(w.app.frames[1]!.id), loose, true, running)).toBe(204);
    await looseStart;

    const speech = device.control('jarvis.live.stop', { target: { kind: 'speech' } });
    await device.waitFor(() => device.results.has(speech), 'the speech stop result');
    await quiet();
    expect(w.app.frames).toHaveLength(2);

    const stop = device.control('jarvis.live.stop', { target });
    // Stop all is owner-wide (#2762): the unrelated scroll gets its own single stop, and a targeted stop leaves it moving.
    const all = target.kind === 'all_work';
    await until(() => w.app.frames.length === (all ? 4 : 3), 'the stop command to reach the app');
    expect(w.app.frames[2]).toMatchObject({ kind: 'act', tabId: m1.tabId, input: { action: 'scroll', mode: 'stop' } });
    if (all) expect(w.app.frames[3]).toMatchObject({ kind: 'act', tabId: loose, input: { action: 'scroll', mode: 'stop' } });
    await device.waitFor(() => device.results.has(stop), 'the stop result');
    // Nothing of the call was still running; only the app's receipt says the page stopped.
    expect(effects(device)).toEqual([]);
    expect(await post(w.harness, w.app, String(w.app.frames[2]!.id), m1.tabId, true, stoppedReceipt)).toBe(204);
    if (all) expect(await post(w.harness, w.app, String(w.app.frames[3]!.id), loose, true, stoppedReceipt)).toBe(204);
    await device.waitFor(() => effects(device).length === 1, 'the effect frame');
    expect(effects(device)[0]).toMatchObject({ callId: 'call-1', effect: 'device_stopped', receiptId: String(w.app.frames[2]!.id) });
    await quiet();
    expect(w.app.frames).toHaveLength(all ? 4 : 3);
    expect(w.channel.scrollState(ownerId, w.app.sessionId, loose, SHARE)?.continuousScrollActive).toBe(!all);
    expect(device.closedWith()).toBeUndefined();
  });

  it('Dan\'s Stop also ends a scroll a finished typed Send left running, records its receipt, and sends the app no effect frame', async () => {
    const w = await world();
    const grant = '3a9d2f4e-6b1c-4e7a-8d5f-0c2b7a9e1d44';
    expect(w.harness.app.workspaceCommands.updateSnapshot(ownerId, w.app.sessionId,
      { device: { kind: 'desktop' }, windows: [{ viewId: tab(1), title: 'Long page' }], contextPanelOpen: false } as never, windowsClient)).toBe(true);
    const device = windowsDevice(w.harness);
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(1), { windowsOrigin: { sessionId: w.app.sessionId, surface: 'browser', tabId: tab(1) }, windowsTabGrant: grant });
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('Keep scrolling down.');
    await until(() => w.harness.started.length === 1, 'the typed turn');
    const run = w.harness.started[0]!;
    const motion = await w.scroll(run, 1);
    w.answer(run);
    await device.waitFor(() => device.of('jarvis.live.work.finished').length === 1, 'the typed turn to finish');

    device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
    await until(() => w.app.frames.length === 2, 'the stop command to reach the app');
    expect(w.app.frames[1]).toMatchObject({ kind: 'act', tabId: motion.tabId, input: { action: 'scroll', mode: 'stop' } });
    expect(reported(w.harness, 'recorded')).toBe(0);
    expect(await post(w.harness, w.app, String(w.app.frames[1]!.id), motion.tabId, true, stoppedReceipt)).toBe(204);
    await until(() => reported(w.harness, 'recorded') === 1, 'the receipt joined to the typed lookup');
    await quiet();
    expect(effects(device)).toEqual([]);
  });

  it('a call without a Live name on its origin is never confirmed by a device stop, and its run is left alone', async () => {
    const w = await world();
    const device = w.harness.device();
    const live = await enter(w.harness, device);
    const run = await w.ask(live, 1);
    expect(run.request.windowsOrigin).not.toHaveProperty('liveWork');
    const motion = await w.scroll(run, 1);
    const stop = await w.stopping(motion.tabId);
    expect(await w.confirm(stop)).toBe(204);
    await quiet();
    expect(effects(device)).toEqual([]);
    expect(reported(w.harness, 'recorded')).toBe(0);
    expect(run.signal.aborted).toBe(false);
  });

  describe.each([
    ['cancelled before the app answers', async (w: World, stop: Stop) => {
      stop.controller.abort();
      await until(() => w.app.cancels.length === 1, 'the cancel to reach the app');
      expect(await w.confirm(stop)).toBe(409);
      return true;
    }],
    ['refused by the app', async (w: World, stop: Stop) => {
      expect(await post(w.harness, w.app, stop.stopId, stop.tabId, false, { acted: false })).toBe(204);
      return true;
    }],
    ['lost when the app disconnects', async (w: World, stop: Stop) => {
      w.app.disconnect();
      await until(() => !w.channel.hasSession(ownerId, w.app.sessionId), 'the Windows session to end');
      expect(await w.confirm(stop)).toBe(409);
      return false;
    }],
  ])('a stop %s', (_name, interrupt) => {
    it('is no proof the device stopped: nothing is reported and nothing is cancelled, and a stop the app does confirm is then reported once', async () => {
      const w = await world();
      const device = windowsDevice(w.harness);
      const live = await enter(w.harness, device);
      const run = await w.ask(live, 1);
      const motion = await w.scroll(run, 1);

      const stop = await w.stopping(motion.tabId);
      const retryable = await interrupt(w, stop);
      expect(await stop.outcome).not.toBe('resolved');
      await quiet();
      expect(effects(device)).toEqual([]);
      expect(reported(w.harness, 'recorded')).toBe(0);
      expect(run.signal.aborted).toBe(false);
      expect(device.of('jarvis.live.work.finished')).toEqual([]);
      expect(device.closedWith()).toBeUndefined();

      if (!retryable) return;
      const retry = await w.stopping(motion.tabId);
      expect(retry.stopId).not.toBe(stop.stopId);
      expect(await w.confirm(retry)).toBe(204);
      await device.waitFor(() => effects(device).length === 1, 'the effect frame of the confirmed stop');
      expect(effects(device)[0]).toMatchObject({ callId: 'call-1', receiptId: retry.stopId });
      expect(reported(w.harness, 'recorded')).toBe(1);
    });
  });

  it('a lookup kept across an authorized reconnect keeps running, and the device stop of a motion from the first epoch is still reported for that epoch', async () => {
    const w = await world();
    const device = windowsDevice(w.harness);
    const live = await enter(w.harness, device);
    const first = await w.ask(live, 1);
    const m1 = await w.scroll(first, 1);
    w.answer(first);
    const lookup = await w.ask(live, 2);
    await device.waitFor(() => device.of('jarvis.live.work.finished').length === 1, 'the start call to finish');

    // The same grant, a new offer: the first epoch is replaced, nothing is revoked, and the link and the unrelated lookup stay.
    device.offer(offerSdp(2));
    await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the second epoch');
    await quiet();
    expect(device.binding()).toMatchObject({ grantId: live.grantId, epoch: 2 });
    expect(w.links).toEqual({ opened: 1, closed: 0 });
    expect(lookup.signal.aborted).toBe(false);

    const stop = await w.stopping(m1.tabId);
    expect(await w.confirm(stop)).toBe(204);
    await device.waitFor(() => effects(device).length === 1, 'the effect frame');
    expect(effects(device)[0]).toMatchObject({ delegationId: 'delegation-1', callId: 'call-1', effect: 'device_stopped', receiptId: stop.stopId, grantId: live.grantId, epoch: 1 });
    await quiet();
    expect(reported(w.harness, 'recorded')).toBe(1);
    expect(lookup.signal.aborted).toBe(false);
    expect(device.of('jarvis.live.work.finished').map(frame => frame.callId)).toEqual(['call-1']);
    expect(device.closedWith()).toBeUndefined();
  });

  it('a recovered sideband and a new epoch of the same grant keep the link, and a stop in the new epoch is reported for that epoch', async () => {
    const w = await world();
    const device = windowsDevice(w.harness);
    const live = await enter(w.harness, device);
    expect(w.links).toEqual({ opened: 1, closed: 0 });

    w.harness.service.dropSideband(live.sessionId);
    await device.waitFor(() => device.of('jarvis.live.state').some(frame => frame.state === 'degraded'), 'the degraded state');
    await until(() => {
      if (device.of('jarvis.live.state').some(frame => frame.state === 'live')) return true;
      w.harness.clock.advance(PROPOSED_LIVE_BOUNDS.reattachDelaysMs[0]!);
      return false;
    }, 'the live state again');
    device.offer(offerSdp(2));
    await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the second epoch');
    await quiet();
    expect(w.links).toEqual({ opened: 1, closed: 0 });

    const run = await w.ask({ sessionId: w.harness.sid() }, 2);
    expect(run.request.windowsOrigin?.liveWork).toEqual({ liveGrantId: live.grantId, epoch: 2, callId: 'call-2' });
    const motion = await w.scroll(run, 1);
    const stop = await w.stopping(motion.tabId);
    expect(await w.confirm(stop)).toBe(204);
    await device.waitFor(() => effects(device).length === 1, 'the effect frame');
    expect(effects(device)[0]).toMatchObject({ callId: 'call-2', epoch: 2, grantId: live.grantId, receiptId: stop.stopId });
    expect(w.links).toEqual({ opened: 1, closed: 0 });
  });

  it.each([
    ['End', async (_w: World, device: LiveDevice) => { device.end(); }],
    ['a revoked owner session', async (w: World) => { w.harness.app.ownerSessionConnections!.closeSession('session-win-1'); }],
  ])('%s closes the grant\'s link once, and the app\'s own Stop still reaches the device with nothing reported to Live', async (_name, end) => {
    const w = await world();
    const device = windowsDevice(w.harness);
    const live = await enter(w.harness, device);
    const motion = await w.scroll(await w.ask(live, 1), 1);

    await end(w, device);
    await closed(device);
    await until(() => w.links.closed === 1, 'the link to be closed');
    await quiet();
    expect(w.links).toEqual({ opened: 1, closed: 1 });

    const stop = await w.stopping(motion.tabId);
    expect(await w.confirm(stop)).toBe(204);
    expect(w.channel.scrollState(ownerId, w.app.sessionId, motion.tabId, SHARE)?.continuousScrollActive).toBe(false);
    await quiet();
    expect(effects(device)).toEqual([]);
    expect(reported(w.harness, 'recorded')).toBe(0);
    expect(w.links).toEqual({ opened: 1, closed: 1 });
  });

  it.each([
    ['End', async (_harness: Harness, device: LiveDevice) => { device.end(); }],
    ['a revoked owner session', async (harness: Harness) => { harness.app.ownerSessionConnections!.closeSession('session-win-1'); }],
  ])('%s: the stop link is closed before the transport stops the call\'s runs', async (_name, end) => {
    const harness = await startHarness({ stopLink: true, spokenOrigin: spoken });
    const device = windowsDevice(harness);
    const live = await enter(harness, device);
    harness.voiceAsk(live.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the work turn');
    let closesWhenStopped: number | undefined;
    harness.started[0]!.signal.addEventListener('abort', () => { closesWhenStopped = harness.stopLinks[0]!.closes; });
    await end(harness, device);
    await closed(device);
    expect(closesWhenStopped).toBe(1);
    expect(harness.stopLinks[0]!.closes).toBe(1);
  });

  it('a stop link that cannot be built ends the call as failed before any Foundry session exists, and says so', async () => {
    const harness = await startHarness({ stopLink: 'throws' });
    const device = harness.device();
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(1));
    await closed(device);
    expect(device.closedWith()).toMatchObject({ code: 1011 });
    expect(device.of('jarvis.live.ready')).toEqual([]);
    expect(harness.service.sessionIds()).toEqual([]);
    expect(harness.logged('voice.live_entry.failed')).toBe(1);
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
  });

  // What Dan shares. REAL here: the entry, the transport's consent and share state, the app's own Windows channel with its stop command and
  // receipt, and the one executor lane. SIMULATED here: what the model sees in the video and when it calls `ask_jarvis` with no new words
  // of Dan's (`unspoken`), and Decision, which is a spy that would answer "stop" to ANY words, so a stop that reaches the app can only
  // mean the host asked it. No frame of video is ever involved, so nothing here shows that a model perceives a cue.
  describe('what Dan shares: declared on the offer, ended without ending the call, and never a reason to stop by itself', () => {
    const lookup = 'Who organised yesterday\'s meeting?';
    const sharedTab = tab(1);
    const tabGrant = '3a9d2f4e-6b1c-4e7a-8d5f-0c2b7a9e1d44';
    const video = ['audio', 'video', 'application'] as const;

    /**
     * `said` replaces the words kept for a call; call 2 is an unrelated lookup and every other call asks to scroll. `shared` offers the two
     * shared-view tools on the call, and then Decision is a stand-in that meets the condition when `meets` accepts the framed report; with
     * no `shared`, it is the spy that would answer "stop" to any words.
     */
    async function sharing(said: Readonly<Record<string, string>> = {}, shared?: { readonly meets: (frame: string) => boolean }) {
      const silent = new Set<string>();
      const asked: string[] = [];
      const classifier: ReflexClassifier = {
        classify: async (text, targets) => {
          asked.push(text);
          const judged = targets.find(({ choice }) => choice === VISUAL_JUDGE_CHOICE);
          if (judged) return { addressed: true, intent: 'chat', confidence: 0.99, needsConfirmation: false, wholeRequest: true, target: shared?.meets(text) ? judged : null };
          return { addressed: true, intent: 'action', confidence: 0.99, needsConfirmation: false, wholeRequest: true, target: targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null };
        },
      };
      const harness = await startHarness({
        boundOrigin: true, windowsRoutes: true, classifier, words: id => said[id] ?? (id === 'call-2' ? lookup : 'Scroll down.'), unspoken: id => silent.has(id),
        ...(shared ? { sharedView: true } : {}),
      });
      const app = await connectWindowsApp(harness);
      expect(harness.app.workspaceCommands.updateSnapshot(
        ownerId, app.sessionId, { device: { kind: 'desktop' }, windows: [{ viewId: sharedTab, title: 'Pricing' }], contextPanelOpen: false } as never, windowsClient,
      )).toBe(true);
      const device = windowsDevice(harness);
      await device.waitFor(() => device.state() === 'entry', 'the entry frame');
      return { harness, app, device, silent, asked, channel: harness.app.workspaceCommands.windowsBrowser };
    }
    type Sharing = Awaited<ReturnType<typeof sharing>>;

    /** The offer Dan's Windows app sends: the shared tab, `share` only when he is sharing it, and `reserveVideo` when he keeps the video section for a later start. */
    async function join(w: Sharing, kinds: readonly string[], share?: 'camera' | 'screen', reserveVideo = false) {
      w.device.offer(offerSdp(1, kinds), {
        windowsOrigin: { sessionId: w.app.sessionId, surface: 'browser', tabId: sharedTab }, windowsTabGrant: tabGrant, ...(share ? { share } : {}), ...(reserveVideo ? { reserveVideo: true } : {}),
      });
      await w.device.waitFor(() => w.device.state() === 'live', 'jarvis.live.ready');
      const sessionId = w.harness.sid();
      await until(() => w.harness.service.attached(sessionId), 'the sideband');
      return { ...w.device.binding()!, sessionId };
    }

    const ask = async (w: Sharing, live: { readonly sessionId: string }, n: number): Promise<Started> => {
      const before = w.harness.started.length;
      w.harness.voiceAsk(live.sessionId, `delegation-${n}`, `call-${n}`);
      await until(() => w.harness.started.length > before, `the work turn of call-${n}`);
      return w.harness.started[before]!;
    };
    const outputOf = async (w: Pick<Sharing, 'harness'>, live: { readonly sessionId: string }, n: number) => {
      const find = () => w.harness.service.received(live.sessionId).find(frame => frame.type === 'response.item.create'
        && (frame.item as { type?: string; call_id?: string }).type === 'function_call_output'
        && (frame.item as { call_id?: string }).call_id === `call-${n}`);
      await until(() => find() !== undefined, `the answer to call-${n}`);
      return String((find()!.item as { output: unknown }).output);
    };
    /** A call the model makes with no new words of Dan's, as it would on something it saw; the output it is handed back. */
    const silentCall = (w: Pick<Sharing, 'harness' | 'silent'>, live: { readonly sessionId: string }, n: number) => {
      w.silent.add(`call-${n}`);
      w.harness.voiceAsk(live.sessionId, `delegation-${n}`, `call-${n}`);
      return outputOf(w, live, n);
    };
    /** The executor starts a continuous scroll on the shared tab for the call, and the app confirms it is running. */
    const startScroll = async (w: Sharing, run: Started) => {
      const origin = run.request.windowsOrigin!;
      w.channel.recordSnapshot(ownerId, w.app.sessionId, sharedTab, origin.grant, { supportsContinuousScroll: true, snapshotId: `snap-${sharedTab}`, url: 'https://example.test/pricing' });
      const seen = w.app.frames.length;
      const start = w.channel.request(ownerId, w.app.sessionId, {
        kind: 'act', tabId: sharedTab, input: { tabId: sharedTab, snapshotId: `snap-${sharedTab}`, action: 'scroll', direction: 'down', mode: 'continuous' },
      } as never, new AbortController().signal, origin.grant, origin.liveWork);
      await until(() => w.app.frames.length > seen, 'the start command to reach the app');
      expect(await post(w.harness, w.app, String(w.app.frames[seen]!.id), sharedTab, true, running)).toBe(204);
      await start;
    };
    const stopFrames = (w: Sharing) => w.app.frames.filter(frame => frame.kind === 'act' && (frame.input as { mode?: string }).mode === 'stop');
    const scrolling = (w: Sharing) => w.channel.scrollState(ownerId, w.app.sessionId, sharedTab, tabGrant)?.continuousScrollActive;
    /** What Dan's app tells the host: it starts or stops one source, and the host answers once. */
    const shareControl = async (w: Sharing, source: 'camera' | 'screen', state: 'started' | 'stopped') => {
      const id = w.device.control('jarvis.live.share', { source, state });
      await w.device.waitFor(() => w.device.results.has(id), `the ${source} ${state} result`);
      return w.device.results.get(id)!.result;
    };

    // The sequence an independent review reproduced on the first version of this change, which kept Dan's earlier words and offered them
    // to Decision on any later silent call: a scroll, a spoken Stop that is confirmed, a new scroll, then an unrelated call.
    it('does not bring a confirmed spoken Stop back as a stop when an unrelated call with no new words arrives after a new scroll', async () => {
      const w = await sharing({ 'call-1': 'Scroll down.', 'call-2': 'Stop.', 'call-3': 'Scroll down again.' });
      const { harness } = w;
      const live = await join(w, video, 'screen');
      await startScroll(w, await ask(w, live, 1));
      harness.held.get('call-1')!('The page is scrolling.');

      // Dan says Stop, by voice; PI's own tool stops the scroll and the app confirms it.
      const spoken = await ask(w, live, 2);
      const seen = w.app.frames.length;
      const confirmed = w.channel.request(ownerId, w.app.sessionId, {
        kind: 'act', tabId: sharedTab, input: { tabId: sharedTab, snapshotId: `snap-${sharedTab}`, action: 'scroll', mode: 'stop' },
      } as never, new AbortController().signal, spoken.request.windowsOrigin!.grant, spoken.request.windowsOrigin!.liveWork);
      await until(() => w.app.frames.length > seen, 'the spoken stop to reach the app');
      expect(await post(harness, w.app, String(w.app.frames[seen]!.id), sharedTab, true, stoppedReceipt)).toBe(204);
      await confirmed;
      harness.held.get('call-2')!('Stopped.');
      expect(scrolling(w)).toBe(false);

      // He scrolls again, then a call with no words of his arrives while he is sharing.
      await startScroll(w, await ask(w, live, 3));
      harness.held.get('call-3')!('The page is scrolling.');
      expect(scrolling(w)).toBe(true);
      const sent = stopFrames(w).length;
      expect(JSON.parse(await silentCall(w, live, 4))).toMatchObject({ status: 'uncorrelated_turn' });
      await quiet();
      expect(stopFrames(w)).toHaveLength(sent);
      expect(scrolling(w)).toBe(true);
      expect(w.asked).toEqual([]);
    });

    it('does not act on a conditional request until Dan says so, whatever calls arrive while its scroll runs or its answer is slow', async () => {
      const w = await sharing({ 'call-1': 'Scroll down until you reach the Pricing heading, then stop.' });
      const { harness, device } = w;
      const live = await join(w, video, 'screen');
      const conditional = await ask(w, live, 1);
      expect(conditional.request.text).toBe('Scroll down until you reach the Pricing heading, then stop.');
      await startScroll(w, conditional);
      expect(stopFrames(w)).toEqual([]);

      // The request is still being worked on: calls with no new words arrive, one after another, and are each "please repeat".
      for (const n of [3, 4]) expect(JSON.parse(await silentCall(w, live, n))).toMatchObject({ status: 'uncorrelated_turn' });
      await quiet();
      expect(stopFrames(w)).toEqual([]);
      expect(scrolling(w)).toBe(true);
      expect(conditional.signal.aborted).toBe(false);

      // Its slow answer then arrives: it is an answer, not a stop, and the scroll runs on.
      harness.held.get('call-1')!('The page is scrolling.');
      await device.waitFor(() => device.of('jarvis.live.work.finished').some(frame => frame.callId === 'call-1' && frame.outcome === 'answered'), 'the scroll request to finish');
      expect(JSON.parse(await silentCall(w, live, 5))).toMatchObject({ status: 'uncorrelated_turn' });
      await quiet();
      expect(stopFrames(w)).toEqual([]);
      expect(scrolling(w)).toBe(true);
      expect(w.asked).toEqual([]);
    });

    it('declares a share on the offer, and ending it neither ends the call nor touches the scroll or the other lookup running', async () => {
      const w = await sharing();
      const { harness, device } = w;
      const live = await join(w, video, 'screen');
      expect(device.of('jarvis.live.entry')[0]).toMatchObject({ shares: ['camera', 'screen'] });

      // Dan asks, by voice, to scroll: his verified words, the shared tab and this call's name. An unrelated lookup then starts.
      const first = await ask(w, live, 1);
      expect(first.request).toMatchObject({ text: 'Scroll down.', windowsOrigin: { tabId: sharedTab, grant: tabGrant, liveWork: { callId: 'call-1' } } });
      await startScroll(w, first);
      harness.held.get('call-1')!('The page is scrolling.');
      await device.waitFor(() => device.of('jarvis.live.work.finished').some(frame => frame.callId === 'call-1'), 'the scroll call to finish');
      const other = await ask(w, live, 2);
      expect(other.request.text).toBe(lookup);

      // His own app ends the share. The host's record changes and nothing else does: no work depended on it, and the tab's own grant is not
      // what ended, so the scroll runs and no stop is sent.
      const ended = device.control('jarvis.live.share', { source: 'screen', state: 'stopped' });
      await device.waitFor(() => device.results.has(ended), 'the share stop result');
      expect(device.results.get(ended)!.result).toMatchObject({ status: 'applied', stoppedCallIds: [] });
      expect(device.state()).toBe('live');
      expect(device.closedWith()).toBeUndefined();
      expect(other.signal.aborted).toBe(false);
      expect(scrolling(w)).toBe(true);
      expect(stopFrames(w)).toEqual([]);

      // A call with no new words is "please repeat" before and after, and never reaches Decision.
      expect(JSON.parse(await silentCall(w, live, 3))).toMatchObject({ status: 'uncorrelated_turn' });

      // The same epoch may share again, and the other lookup finishes as the answer it was.
      const resumed = device.control('jarvis.live.share', { source: 'screen', state: 'started' });
      await device.waitFor(() => device.results.has(resumed), 'the share start result');
      expect(device.results.get(resumed)!.result).toMatchObject({ status: 'applied' });
      harness.held.get('call-2')!('Priya organised it.');
      await device.waitFor(() => device.of('jarvis.live.work.finished').some(frame => frame.callId === 'call-2' && frame.outcome === 'answered'), 'the other lookup to finish');
      expect(stopFrames(w)).toEqual([]);
      expect(w.asked).toEqual([]);
      expect(device.state()).toBe('live');
    });

    // Dan starts with audio and keeps the video section for later; the host learns of each start and stop from his app, and nothing here is a
    // new call, a hidden restart or a new offer. SIMULATED: what the model sees, as above. Not shown: that Foundry accepts the unused video
    // section or that the device's own capture starts and stops with these frames.
    it('starts with audio and the video reserved, then camera, screen, camera and Stop sharing on one call while a scroll and a lookup run on, and End releases everything', async () => {
      const w = await sharing();
      const { harness, device } = w;
      const live = await join(w, video, undefined, true);
      expect(device.of('jarvis.live.ready')).toMatchObject([{ video: true }]);

      const first = await ask(w, live, 1);
      await startScroll(w, first);
      harness.held.get('call-1')!('The page is scrolling.');
      await device.waitFor(() => device.of('jarvis.live.work.finished').some(frame => frame.callId === 'call-1'), 'the scroll call to finish');
      const other = await ask(w, live, 2);
      expect(other.request.text).toBe(lookup);

      // Nothing is shared until his app says so: camera, then the screen on the same sender, then the camera again, then Stop sharing.
      for (const [source, state] of [['camera', 'started'], ['screen', 'started'], ['camera', 'started'], ['camera', 'stopped'], ['camera', 'stopped']] as const) {
        expect(await shareControl(w, source, state), `${source} ${state}`).toMatchObject({ status: 'applied', stoppedCallIds: [] });
        expect(device.state()).toBe('live');
        expect(other.signal.aborted).toBe(false);
        expect(scrolling(w)).toBe(true);
        expect(stopFrames(w)).toEqual([]);
      }
      expect(device.of('jarvis.live.share.revoke')).toEqual([]);

      // The audio and the lookup went on through all of it: a call with no new words is still "please repeat", and the lookup still answers.
      expect(JSON.parse(await silentCall(w, live, 3))).toMatchObject({ status: 'uncorrelated_turn' });
      harness.held.get('call-2')!('Priya organised it.');
      await device.waitFor(() => device.of('jarvis.live.work.finished').some(frame => frame.callId === 'call-2' && frame.outcome === 'answered'), 'the lookup to finish');
      expect(harness.service.creates).toHaveLength(1);
      expect(harness.sid()).toBe(live.sessionId);
      expect(w.channel.isRevoked(tabGrant)).toBe(false);
      expect(w.asked).toEqual([]);

      // End releases the call, its Foundry session and the shared tab, and sends nothing else.
      device.end();
      await closed(device);
      await until(() => harness.closes(live.sessionId) === 1, 'session.close at Foundry');
      await until(() => w.channel.isRevoked(tabGrant), 'the share to be revoked with the call');
      expect(device.of('jarvis.live.ended')).toMatchObject([{ reason: 'end' }]);
      expect(harness.service.creates).toHaveLength(1);
    });

    it('lets a share start with the other declared, never keeps a reservation across a new offer, and tells the device when the call has no video to share', async () => {
      // Declared screen plus a reservation: the screen shares from ready and the camera may be switched to.
      const both = await sharing();
      await join(both, video, 'screen', true);
      expect(await shareControl(both, 'camera', 'started')).toMatchObject({ status: 'applied' });
      expect(await shareControl(both, 'screen', 'started')).toMatchObject({ status: 'applied' });

      // A later offer on the same call states its own consent: without the reservation the camera has none.
      both.device.offer(offerSdp(2, video), { share: 'screen' });
      await both.device.waitFor(() => both.device.of('jarvis.live.ready').length === 2, 'the second ready');
      expect(await shareControl(both, 'camera', 'started')).toEqual({ status: 'rejected', reason: 'video_not_permitted' });
      expect(await shareControl(both, 'screen', 'started')).toMatchObject({ status: 'applied' });

      // A reservation on an offer with no video section gains none: the start is refused, the device is told to drop it, the call goes on.
      const audio = await sharing();
      const call = await join(audio, ['audio', 'application'], undefined, true);
      expect(audio.device.of('jarvis.live.ready')).toMatchObject([{ video: false }]);
      expect(await shareControl(audio, 'camera', 'started')).toEqual({ status: 'rejected', reason: 'video_not_negotiated' });
      expect(audio.device.of('jarvis.live.share.revoke')).toMatchObject([{ source: 'camera', reason: 'video_not_negotiated' }]);
      expect(audio.device.state()).toBe('live');
      expect(audio.harness.service.creates).toHaveLength(1);
      expect(JSON.parse(await silentCall(audio, call, 3))).toMatchObject({ status: 'uncorrelated_turn' });
    });

    it('refuses a reservation that is not a plain boolean as an invalid offer', async () => {
      const bad = await startHarness();
      const badDevice = bad.device();
      await badDevice.waitFor(() => badDevice.state() === 'entry', 'the entry frame');
      badDevice.offer(offerSdp(1, video), { reserveVideo: 'yes' });
      await closed(badDevice);
      expect(bad.service.creates).toEqual([]);
    });

    it('refuses an unknown share source as an invalid offer, and an offer that names a share and no video shares nothing', async () => {
      const bad = await startHarness();
      const badDevice = bad.device();
      await badDevice.waitFor(() => badDevice.state() === 'entry', 'the entry frame');
      badDevice.offer(offerSdp(1, video), { share: 'microphone' });
      await closed(badDevice);
      expect(bad.service.creates).toEqual([]);

      // Declared, but the answer carries no video: the declaration was never recorded, so a later start has no consent behind it.
      const audio = await sharing();
      const audioCall = await join(audio, ['audio', 'application'], 'screen');
      const started = audio.device.control('jarvis.live.share', { source: 'screen', state: 'started' });
      await audio.device.waitFor(() => audio.device.results.has(started), 'the share start result');
      expect(audio.device.results.get(started)!.result).toMatchObject({ status: 'rejected', reason: 'video_not_permitted' });
      expect(JSON.parse(await silentCall(audio, audioCall, 3))).toMatchObject({ status: 'uncorrelated_turn' });
      expect(audio.device.state()).toBe('live');
    });

    // The shared-view tools on the real app. REAL: the entry, the transport and its share state, the app's own Windows channel with its stop command
    // and receipt, the one executor lane, and both tools. SIMULATED: what the model sees (every report is a frame the test sends) and Decision,
    // which here meets the condition only for a report that says the heading is at the top. No frame of video is involved.
    describe('the shared-view tools on the real call', () => {
      const pricing = 'Scroll down until you reach the Pricing heading, then stop.';
      const atTop = 'The Pricing heading is now at the top of the shared tab.';
      const meets = (frame: string) => frame.includes('is now at the top');
      /** The model calls a side tool with no new words of Dan's; the output it is handed back. */
      const callTool = (w: Pick<Sharing, 'harness'>, live: { readonly sessionId: string }, n: number, name: string, args: Record<string, unknown>) => {
        const delegation = `delegation-${n}`;
        const { service } = w.harness;
        service.emit(live.sessionId, { type: 'session.delegation.created', delegation: { id: delegation, type: 'delegation', target: 'responses', response_id: `resp_${delegation}` } });
        service.emit(live.sessionId, { type: 'response.event', delegation_id: delegation, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${n}`, name, arguments: JSON.stringify(args) } } });
        service.emit(live.sessionId, { type: 'response.event', delegation_id: delegation, event: { type: 'response.completed' } });
        return outputOf(w, live, n).then(output => JSON.parse(output) as Record<string, unknown>);
      };
      const report = (w: Sharing, live: { readonly sessionId: string }, n: number, observation: string, watchId?: unknown) => callTool(w, live, n, LIVE_TOOL_REPORT_OBSERVATION, {
        source: 'screen', observation, ...(typeof watchId === 'string' ? { watch_id: watchId } : {}),
      });

      it('stops the scroll once when a report shows the Pricing heading, never for an unrelated or repeated report, and leaves the other lookup running', async () => {
        const w = await sharing({ 'call-3': pricing, 'call-7': pricing }, { meets });
        const { harness } = w;
        const live = await join(w, video, 'screen');
        await startScroll(w, await ask(w, live, 1));
        harness.held.get('call-1')!('The page is scrolling.');
        const other = await ask(w, live, 2);
        expect(other.request.text).toBe(lookup);

        const armed = await callTool(w, live, 3, LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' });
        expect(armed).toMatchObject({ ok: true, status: 'armed', then: 'stop_scroll' });
        expect(harness.started.map(run => run.callId)).toEqual(['call-1', 'call-2']);

        // A report about something else, and one that is delayed: the scroll runs on and nothing is sent.
        expect(await report(w, live, 4, 'A table of contact details is on screen.', armed.watch_id)).toMatchObject({ ok: true, status: 'condition_not_met' });
        expect(stopFrames(w)).toEqual([]);
        expect(scrolling(w)).toBe(true);

        // The report that shows it: one stop reaches the app, and the answer carries the app's own confirmation.
        const met = report(w, live, 5, atTop, armed.watch_id);
        await until(() => stopFrames(w).length === 1, 'the one stop to reach the app');
        expect(await post(harness, w.app, String(stopFrames(w)[0]!.id), sharedTab, true, stoppedReceipt)).toBe(204);
        expect(await met).toMatchObject({ ok: true, status: 'condition_met', action: 'stop_scroll', stopped: true });
        expect(scrolling(w)).toBe(false);

        // The same report again, and the same request again: no second stop, and no question to Decision about either. Exactly the two framed
        // reports reached Decision; the stop itself asked it nothing.
        expect(await report(w, live, 6, atTop, armed.watch_id)).toMatchObject({ ok: true, status: 'noted' });
        expect(await callTool(w, live, 7, LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' })).toMatchObject({ ok: false, status: 'not_registered', reason: 'no_scroll_running' });
        await quiet();
        expect(stopFrames(w)).toHaveLength(1);
        expect(w.asked.map(text => text.startsWith('Dan\'s request:'))).toEqual([true, true]);

        // The unrelated lookup was neither stopped nor answered by any of this, and finishes as its own answer.
        expect(harness.cancels).toEqual([]);
        expect(other.signal.aborted).toBe(false);
        expect(harness.started).toHaveLength(2);
        harness.held.get('call-2')!('Priya organised it.');
        expect(await outputOf(w, live, 2)).toContain('Priya organised it.');
        expect(w.device.state()).toBe('live');
      });

      it('answers an unprompted report with no registration and no new words of Dan\'s, and hands the model a continuation to tell him', async () => {
        const w = await sharing({}, { meets: () => false });
        const live = await join(w, video, 'screen');
        expect(await report(w, live, 1, 'A build error banner just appeared at the top of the page.')).toEqual({ ok: true, status: 'noted' });
        const frames = w.harness.service.received(live.sessionId);
        const output = frames.findIndex(frame => frame.type === 'response.item.create' && (frame.item as { call_id?: string }).call_id === 'call-1');
        expect(output).toBeGreaterThanOrEqual(0);
        await until(() => w.harness.service.received(live.sessionId).findIndex(frame => frame.type === 'response.create') > output, 'the response that tells Dan');
        expect(w.harness.started).toEqual([]);
        expect(w.harness.cancels).toEqual([]);
        expect(w.asked).toEqual([]);
        expect(stopFrames(w)).toEqual([]);
      });

      it('does not record an unprompted report when Dan is not sharing, however meaningful it sounds', async () => {
        const idle = await sharing({}, { meets: () => false });
        const alone = await join(idle, ['audio', 'application']);
        expect(await report(idle, alone, 1, 'A build error banner just appeared.')).toMatchObject({ ok: false, status: 'not_recorded', reason: 'not_sharing' });
        expect(idle.asked).toEqual([]);
        expect(idle.harness.started).toEqual([]);
      });

      it('ends the watch when Dan\'s share ends: a later report of the heading is not recorded, a restarted share has no stale watch, and the scroll is untouched', async () => {
        const w = await sharing({ 'call-3': pricing }, { meets });
        const { device } = w;
        const live = await join(w, video, 'screen');
        await startScroll(w, await ask(w, live, 1));
        w.harness.held.get('call-1')!('The page is scrolling.');
        const armed = await callTool(w, live, 3, LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' });
        expect(armed).toMatchObject({ status: 'armed' });

        const ended = device.control('jarvis.live.share', { source: 'screen', state: 'stopped' });
        await device.waitFor(() => device.results.has(ended), 'the share stop result');
        expect(await report(w, live, 4, atTop, armed.watch_id)).toMatchObject({ ok: false, status: 'not_recorded', reason: 'not_sharing' });

        const resumed = device.control('jarvis.live.share', { source: 'screen', state: 'started' });
        await device.waitFor(() => device.results.has(resumed), 'the share start result');
        expect(await report(w, live, 5, atTop, armed.watch_id)).toMatchObject({ ok: true, status: 'noted' });
        await quiet();
        expect(stopFrames(w)).toEqual([]);
        expect(scrolling(w)).toBe(true);
        expect(w.asked).toEqual([]);
        expect(device.state()).toBe('live');
      });

      it('follows a switch between camera and screen: the old request ends, the running scroll goes on, and only a new request stops it, once', async () => {
        const w = await sharing({ 'call-3': pricing, 'call-8': pricing }, { meets });
        const { device } = w;
        const live = await join(w, video, 'screen', true);
        await startScroll(w, await ask(w, live, 1));
        w.harness.held.get('call-1')!('The page is scrolling.');
        const armed = await callTool(w, live, 3, LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' });
        expect(armed).toMatchObject({ status: 'armed' });

        // The camera takes the sender: Dan's screen request ends, but a switch is not a stop, so the scroll it was about runs on.
        expect(await shareControl(w, 'camera', 'started')).toMatchObject({ status: 'applied', stoppedCallIds: [] });
        expect(await report(w, live, 4, atTop, armed.watch_id)).toMatchObject({ ok: false, status: 'not_recorded', reason: 'not_sharing' });
        expect(await callTool(w, live, 5, LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' })).toMatchObject({ ok: false, status: 'not_registered', reason: 'not_sharing' });
        expect(scrolling(w)).toBe(true);
        expect(stopFrames(w)).toEqual([]);

        // Back on the screen the old request is not revived: its report is noted and never judged.
        expect(await shareControl(w, 'screen', 'started')).toMatchObject({ status: 'applied', stoppedCallIds: [] });
        expect(await report(w, live, 6, atTop, armed.watch_id)).toMatchObject({ ok: true, status: 'noted' });
        await quiet();
        expect(stopFrames(w)).toEqual([]);
        expect(w.asked).toEqual([]);

        // Dan asks again: that request stops the scroll once, and a repeat of the report sends nothing more.
        const again = await callTool(w, live, 8, LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'screen', then: 'stop_scroll' });
        expect(again).toMatchObject({ ok: true, status: 'armed' });
        expect(again.watch_id).not.toBe(armed.watch_id);
        const met = report(w, live, 9, atTop, again.watch_id);
        await until(() => stopFrames(w).length === 1, 'the one stop to reach the app');
        expect(await post(w.harness, w.app, String(stopFrames(w)[0]!.id), sharedTab, true, stoppedReceipt)).toBe(204);
        expect(await met).toMatchObject({ ok: true, status: 'condition_met', action: 'stop_scroll', stopped: true });
        expect(await report(w, live, 10, atTop, again.watch_id)).toMatchObject({ ok: true, status: 'noted' });
        await quiet();
        expect(stopFrames(w)).toHaveLength(1);
        expect(w.asked.map(text => text.startsWith('Dan\'s request:'))).toEqual([true]);
        expect(device.state()).toBe('live');
        // The host leaves the transport's share record off, so nothing about what is shared was written to the model.
        expect(w.harness.service.received(live.sessionId).filter(frame => frame.type === 'session.thinking.append')).toEqual([]);
      });
    });
  });
});

describe('Live entry: the Windows origin an offer names is verified by the host, and the call carries only what it verified', () => {
  const windowsClient = '7c1f1c4e-0a3b-4f5d-9e2a-3b6d8c0f1a21';
  const bareClient = '2e6b0b64-8f1d-4c53-a7e9-4d0a6c1b9e32';
  const tabOne = 'web-00000000-0000-4000-8000-000000000001';
  const tabTwo = 'web-00000000-0000-4000-8000-000000000002';
  const tabGrant = '3a9d2f4e-6b1c-4e7a-8d5f-0c2b7a9e1d44';
  const otherGrant = '5c1e8a77-2d4b-4a39-9f60-7e3d1b2c4a58';
  const stranger = '00000000-0000-0000-0000-000000000099';
  const windowsPath = { token: windowsToken, path: '/voice/live' };
  const shared = (sessionId: string, tabId = tabOne, grant = tabGrant) => ({ windowsOrigin: { sessionId, surface: 'browser', tabId }, windowsTabGrant: grant });
  const desktop = (sessionId: string) => ({ windowsOrigin: { sessionId, surface: 'desktop' } });
  const named = (callId: string, grantId: string) => ({ liveGrantId: grantId, epoch: 1, callId });
  type Context = { windowsOrigin?: unknown; windowsTabGrant?: unknown };
  const refusedFor = (device: LiveDevice) => device.of('jarvis.live.refused').filter(frame => frame.reason === 'windows_context_unavailable');
  const unshared = (device: LiveDevice) => device.of('jarvis.live.windows.unshared');
  const unshare = (device: LiveDevice, extra: Record<string, unknown> = {}) => { device.sendRaw(JSON.stringify({ type: 'jarvis.live.windows.unshare', ...extra })); };
  const nothingMade = (harness: Harness) => [harness.store.created.length, harness.binds.length, harness.service.creates.length];

  /** Dan's Windows app as the broker holds it: connected under its own client id, with a snapshot that lists one open tab. */
  async function world(options: HarnessOptions = {}) {
    const harness = await startHarness({ boundOrigin: true, ...options });
    const workspace = harness.app.workspaceCommands;
    const link = (owner: string, client: string) => {
      const connection = workspace.connect(owner, () => true, false, client);
      cleanups.push(() => { connection.close(); });
      return connection;
    };
    const app = link(ownerId, windowsClient);
    const show = (windows: ReadonlyArray<{ viewId: string; title: string; state?: string }>) =>
      workspace.updateSnapshot(ownerId, app.sessionId, { device: { kind: 'desktop' }, windows, contextPanelOpen: false } as never, windowsClient);
    expect(show([{ viewId: tabOne, title: 'Tab one' }])).toBe(true);
    return { harness, workspace, app, show, link, channel: workspace.windowsBrowser };
  }

  async function enterWith(harness: Harness, device: LiveDevice, context: Context, version = 1) {
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(version), context);
    await device.waitFor(() => device.state() === 'live', 'jarvis.live.ready');
    const sessionId = harness.sid();
    await until(() => harness.service.attached(sessionId), 'the sideband');
    return { ...device.binding()!, sessionId };
  }

  /** One more spoken ask in the call; resolves with the origin the executor was handed for it. */
  async function ask(harness: Harness, live: { readonly sessionId: string }, n: number) {
    harness.voiceAsk(live.sessionId, `delegation-${n}`, `call-${n}`);
    await until(() => harness.started.length === n, `the work turn of call-${n}`);
    return harness.started[n - 1]!.request.windowsOrigin;
  }

  it('a desktop origin the app really holds is bound to the call and named for it on Dan\'s spoken words, with no tab and no share', async () => {
    const { harness, app } = await world();
    const device = harness.device(windowsPath);
    const call = await enterWith(harness, device, desktop(app.sessionId));
    expect(await ask(harness, call, 1)).toEqual({ clientId: windowsClient, ownerId, surface: 'desktop', liveWork: named('call-1', call.grantId), held: expect.any(Function) });
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.windows_context"') && line.includes('"why":"origin_only"'))).toHaveLength(1);
    // The session and the share are Dan's own: neither is ever written to the log.
    expect(harness.logs.join('\n')).not.toContain(app.sessionId);
  });

  it('a shared tab carries its grant and its tab, the grant is Dan\'s only while the call lasts, and the end of the call revokes it', async () => {
    const { harness, app, channel } = await world();
    const device = harness.device(windowsPath);
    const call = await enterWith(harness, device, shared(app.sessionId));
    expect(channel.isRevoked(tabGrant)).toBe(false);
    expect(await ask(harness, call, 1)).toEqual({ clientId: windowsClient, ownerId, surface: 'browser', tabId: tabOne, grant: tabGrant, liveWork: named('call-1', call.grantId), held: expect.any(Function) });
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.windows_context"') && line.includes('"why":"shared_tab"'))).toHaveLength(1);
    expect(harness.logs.join('\n')).not.toContain(tabGrant);

    device.end();
    await closed(device);
    await until(() => channel.isRevoked(tabGrant), 'the share to be revoked with the call');
  });

  it('a share revoked in mid-call is gone from the next ask while the call keeps its tab and its name', async () => {
    const { harness, app, channel } = await world();
    const device = harness.device(windowsPath);
    const call = await enterWith(harness, device, shared(app.sessionId));
    expect((await ask(harness, call, 1))?.grant).toBe(tabGrant);
    harness.held.get('call-1')!('Done.');
    await device.waitFor(() => device.of('jarvis.live.work.finished').length === 1, 'the first ask to finish');

    channel.revokeGrant(tabGrant);
    expect(await ask(harness, call, 2)).toEqual({ clientId: windowsClient, ownerId, surface: 'browser', tabId: tabOne, liveWork: named('call-2', call.grantId), held: expect.any(Function) });
  });

  it.each([
    ['the share is revoked', async (w: Awaited<ReturnType<typeof world>>) => { w.channel.revokeGrant(tabGrant); }],
    ['the call reconnects', async (w: Awaited<ReturnType<typeof world>>, device: LiveDevice) => {
      device.offer(offerSdp(2), shared(w.app.sessionId));
      await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the reconnect');
    }],
  ])('a typed Send carries the workspace and share Dan typed it in, and loses all of it if %s before its lookup runs', async (_name, interrupt) => {
    const w = await world();
    const { harness, app } = w;
    const device = harness.device(windowsPath);
    await enterWith(harness, device, shared(app.sessionId));
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('Read me the first paragraph.');
    await until(() => harness.started.length === 1, 'the typed turn');
    expect(harness.started[0]!.request).toMatchObject({ typed: true, text: 'Read me the first paragraph.' });
    expect(harness.started[0]!.request.windowsOrigin).toEqual({
      clientId: windowsClient, ownerId, surface: 'browser', tabId: tabOne, grant: tabGrant,
      liveWork: named(expect.stringMatching(/^typed_/), device.binding()!.grantId), held: expect.any(Function),
    });

    // The second one waits behind the first, and is bound again when its turn comes.
    await device.waitFor(() => device.typed.view().saved.length === 1, 'the receipt that frees the next Send');
    device.sendTyped('And the next one.');
    await until(() => harness.store.messages.filter(message => message.role === 'dan').length === 2, 'the second press stored');
    await interrupt(w, device);
    expect(harness.started).toHaveLength(1);
    harness.held.get(harness.started[0]!.callId)!('Done.');
    await until(() => harness.started.length === 2, 'the queued typed turn');
    expect(harness.started[1]!.request).toMatchObject({ typed: true, text: 'And the next one.' });
    expect(harness.started[1]!.request).not.toHaveProperty('windowsOrigin');
    expect(harness.store.messages.filter(message => message.role === 'dan').map(message => message.text)).toEqual(['Read me the first paragraph.', 'And the next one.']);
  });

  it('an unshare in mid-call ends the shared tab at once and says so once: the next spoken ask, a reconnect and a typed turn carry no grant, and the call keeps its origin and its name', async () => {
    const { harness, app, channel } = await world();
    const device = harness.device(windowsPath);
    const call = await enterWith(harness, device, shared(app.sessionId));
    expect((await ask(harness, call, 1))?.grant).toBe(tabGrant);
    harness.held.get('call-1')!('Done.');
    await device.waitFor(() => device.of('jarvis.live.work.finished').length === 1, 'the first ask to finish');

    unshare(device, { requestId: 'unshare-1' });
    await device.waitFor(() => unshared(device).length === 1, 'the unshared word');
    expect(unshared(device)[0]).toEqual({ type: 'jarvis.live.windows.unshared', requestId: 'unshare-1', status: 'ended' });
    expect(channel.isRevoked(tabGrant)).toBe(true);
    expect(await ask(harness, call, 2)).toEqual({ clientId: windowsClient, ownerId, surface: 'browser', tabId: tabOne, liveWork: named('call-2', call.grantId), held: expect.any(Function) });
    harness.held.get('call-2')!('Done.');
    await device.waitFor(() => device.of('jarvis.live.work.finished').length === 2, 'the second ask to finish');

    // Nothing is left to end the second time, and the call goes on.
    unshare(device);
    await device.waitFor(() => unshared(device).length === 2, 'the second unshared word');
    expect(unshared(device)[1]).toEqual({ type: 'jarvis.live.windows.unshared', status: 'none' });

    // A reconnect that repeats the first offer's context does not bring the share back.
    device.offer(offerSdp(2), shared(app.sessionId));
    await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the reconnect');
    const again = await ask(harness, { sessionId: harness.sid() }, 3);
    expect(again).toMatchObject({ surface: 'browser', tabId: tabOne });
    expect(again).not.toHaveProperty('grant');
    harness.held.get('call-3')!('Done.');
    await device.waitFor(() => device.of('jarvis.live.work.finished').length === 3, 'the third ask to finish');

    // A muted, typed turn gets the origin a spoken one would, so it cannot carry the ended share either.
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('Read me the first paragraph.');
    await until(() => harness.started.length === 4, 'the typed turn');
    expect(harness.started[3]!.request).toMatchObject({ typed: true });
    expect(harness.started[3]!.request.windowsOrigin).toEqual({
      clientId: windowsClient, ownerId, surface: 'browser', tabId: tabOne,
      liveWork: { liveGrantId: device.binding()!.grantId, epoch: 2, callId: expect.stringMatching(/^typed_/) },
      held: expect.any(Function),
    });
    expect(device.closedWith()).toBeUndefined();
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.windows_context"') && line.includes('"outcome":"unshared"'))).toHaveLength(2);
    expect(harness.logs.join('\n')).not.toContain(tabGrant);
  });

  it.each([
    ['no offer yet', async (w: Awaited<ReturnType<typeof world>>, device: LiveDevice) => {
      await device.waitFor(() => device.state() === 'entry', 'the entry frame');
      return w.app.sessionId;
    }],
    ['an origin that is not a shared tab', async (w: Awaited<ReturnType<typeof world>>, device: LiveDevice) => {
      await enterWith(w.harness, device, desktop(w.app.sessionId));
      return w.app.sessionId;
    }],
  ])('an unshare with %s answers none, revokes nothing and leaves the entry open', async (_name, prepare) => {
    const w = await world();
    const device = w.harness.device(windowsPath);
    await prepare(w, device);
    unshare(device, { requestId: 'unshare-2' });
    await device.waitFor(() => unshared(device).length === 1, 'the unshared word');
    expect(unshared(device)[0]).toEqual({ type: 'jarvis.live.windows.unshared', requestId: 'unshare-2', status: 'none' });
    expect(w.channel.isRevoked(tabGrant)).toBe(false);
    expect(device.closedWith()).toBeUndefined();
  });

  it('an unshare sent while the call is still opening ends the share the offer carried before the call is ready', async () => {
    const { harness, app, channel } = await world();
    const device = harness.device(windowsPath);
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(1), shared(app.sessionId));
    unshare(device);
    await device.waitFor(() => unshared(device).length === 1 && device.state() === 'live', 'the unshared word and ready');
    expect(unshared(device)[0]).toEqual({ type: 'jarvis.live.windows.unshared', status: 'ended' });
    expect(channel.isRevoked(tabGrant)).toBe(true);
    expect(await ask(harness, { sessionId: harness.sid() }, 1)).not.toHaveProperty('grant');
  });

  it.each([
    ['a key it does not take', { grantId: 'any', requestId: 'unshare-3' }],
    ['a request id that is not one', { requestId: 'not a request id' }],
    ['a request id that is not a string', { requestId: 7 }],
  ])('an unshare with %s ends the entry as invalid and leaves the share to the end of the call', async (_name, extra) => {
    const { harness, app } = await world();
    const device = harness.device(windowsPath);
    await enterWith(harness, device, shared(app.sessionId));
    unshare(device, extra);
    await closed(device);
    expect(device.closedWith()).toEqual({ code: 1008, reason: 'Invalid live event' });
    expect(unshared(device)).toEqual([]);
  });

  it('an unshare on an iPhone call ends the entry as invalid: the frame exists only on the Windows scope', async () => {
    const harness = await startHarness();
    const device = harness.device({ token: iphoneToken, path: '/voice/live' });
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    unshare(device);
    await closed(device);
    expect(device.closedWith()).toEqual({ code: 1008, reason: 'Invalid live event' });
  });

  it('a port that does not confirm the revocation fails the call and never reports an unverified success', async () => {
    const origin: WindowsTurnOrigin = { clientId: windowsClient, ownerId, surface: 'browser', tabId: tabOne, grant: tabGrant };
    const port: LiveWindowsOriginPort = { resolve: () => origin, isRevoked: () => false, revoke: () => undefined };
    const harness = await startHarness({ boundOrigin: true, windowsOrigin: port });
    const device = harness.device(windowsPath);
    await enterWith(harness, device, shared(bareClient));
    unshare(device);
    await closed(device);
    expect(device.closedWith()).toEqual({ code: 1011, reason: 'Live failed' });
    expect(unshared(device)).toEqual([]);
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.windows_context"') && line.includes('"outcome":"unconfirmed"'))).toHaveLength(1);
  });

  const move = (device: LiveDevice, revision: number, windowsOrigin: unknown, extra: Record<string, unknown> = {}) => {
    device.sendRaw(JSON.stringify({ type: 'jarvis.live.windows.context', revision, windowsOrigin, ...extra }));
  };
  const moves = (device: LiveDevice) => device.of('jarvis.live.windows.context.result');
  async function moveTo(device: LiveDevice, revision: number, windowsOrigin: unknown) {
    const before = moves(device).length;
    move(device, revision, windowsOrigin);
    await device.waitFor(() => moves(device).length > before, 'the answer to the move');
    return moves(device).at(-1)!;
  }
  async function finishAsk(harness: Harness, device: LiveDevice, n: number) {
    harness.held.get(`call-${n}`)!('Done.');
    await device.waitFor(() => device.of('jarvis.live.work.finished').length === n, `ask ${n} to finish`);
  }

  it('follows where Dan goes during the call: the next ask acts there, and the shared tab\'s grant goes only with that tab', async () => {
    const { harness, app, show, channel } = await world();
    show([{ viewId: tabOne, title: 'Tab one' }, { viewId: tabTwo, title: 'Tab two' }]);
    const device = harness.device(windowsPath);
    const call = await enterWith(harness, device, shared(app.sessionId));
    const at = { sessionId: app.sessionId };

    expect(await moveTo(device, 1, { ...at, surface: 'desktop' })).toEqual({ type: 'jarvis.live.windows.context.result', revision: 1, applied: true });
    expect(await ask(harness, call, 1)).toEqual({ clientId: windowsClient, ownerId, surface: 'desktop', liveWork: named('call-1', call.grantId), held: expect.any(Function) });
    await finishAsk(harness, device, 1);

    await moveTo(device, 2, { ...at, surface: 'browser', tabId: tabTwo });
    expect(await ask(harness, call, 2)).toEqual({ clientId: windowsClient, ownerId, surface: 'browser', tabId: tabTwo, liveWork: named('call-2', call.grantId), held: expect.any(Function) });
    await finishAsk(harness, device, 2);

    await moveTo(device, 4, { ...at, surface: 'browser', tabId: tabOne });
    // An older update that arrives late changes nothing.
    expect(await moveTo(device, 3, { ...at, surface: 'desktop' })).toMatchObject({ revision: 3, applied: false });
    expect(await ask(harness, call, 3)).toEqual({ clientId: windowsClient, ownerId, surface: 'browser', tabId: tabOne, grant: tabGrant, liveWork: named('call-3', call.grantId), held: expect.any(Function) });
    expect(channel.isRevoked(tabGrant)).toBe(false);
    expect(harness.logs.filter(line => line.includes('"outcome":"moved"'))).toHaveLength(3);
    expect(harness.logs.join('\n')).not.toContain(app.sessionId);
  });

  it.each([
    ['another running app of Dan\'s', (w: Awaited<ReturnType<typeof world>>) => {
      const other = w.link(ownerId, bareClient);
      w.workspace.updateSnapshot(ownerId, other.sessionId, { device: { kind: 'desktop' }, windows: [], contextPanelOpen: false } as never, bareClient);
      return { sessionId: other.sessionId, surface: 'desktop' };
    }],
    ['a tab the app does not list', (w: Awaited<ReturnType<typeof world>>) => ({ sessionId: w.app.sessionId, surface: 'browser', tabId: tabTwo })],
    ['an app session the broker does not hold', () => ({ sessionId: stranger, surface: 'desktop' })],
  ])('a move to %s leaves the call with no origin, never the old one, until a move that verifies', async (_name, target) => {
    const w = await world();
    const { harness, app } = w;
    const device = harness.device(windowsPath);
    const call = await enterWith(harness, device, desktop(app.sessionId));

    expect(await moveTo(device, 1, target(w))).toMatchObject({ applied: false });
    expect(await ask(harness, call, 1)).toBeUndefined();
    await finishAsk(harness, device, 1);

    expect(await moveTo(device, 2, desktop(app.sessionId).windowsOrigin)).toMatchObject({ applied: true });
    expect(await ask(harness, call, 2)).toMatchObject({ clientId: windowsClient, surface: 'desktop' });
  });

  it('an update never gives an origin to an entry with no call, or to a call that began with none', async () => {
    const { harness, app } = await world();
    const device = harness.device(windowsPath);
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    expect(await moveTo(device, 1, desktop(app.sessionId).windowsOrigin)).toMatchObject({ applied: false });
    const call = await enterWith(harness, device, {});
    expect(await moveTo(device, 2, desktop(app.sessionId).windowsOrigin)).toMatchObject({ applied: false });
    expect(await ask(harness, call, 1)).toBeUndefined();
  });

  it.each([
    ['a share grant', (sessionId: string) => [1, desktop(sessionId).windowsOrigin, { windowsTabGrant: otherGrant }] as const],
    ['no usable revision', (sessionId: string) => [0, desktop(sessionId).windowsOrigin, {}] as const],
    ['an origin that says who it belongs to', (sessionId: string) => [1, { sessionId, surface: 'desktop', ownerId }, {}] as const],
  ])('an update with %s ends the entry as invalid', async (_name, frame) => {
    const { harness, app } = await world();
    const device = harness.device(windowsPath);
    await enterWith(harness, device, shared(app.sessionId));
    move(device, ...frame(app.sessionId));
    await closed(device);
    expect(device.closedWith()).toEqual({ code: 1008, reason: 'Invalid live event' });
    expect(moves(device)).toEqual([]);
  });

  it('an update on an iPhone call ends the entry as invalid: the frame exists only on the Windows scope', async () => {
    const harness = await startHarness();
    const device = harness.device({ token: iphoneToken, path: '/voice/live' });
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    move(device, 1, { sessionId: windowsClient, surface: 'desktop' });
    await closed(device);
    expect(device.closedWith()).toEqual({ code: 1008, reason: 'Invalid live event' });
  });

  it('an offer that names no origin binds none: the words reach the executor as they are, as before', async () => {
    const { harness } = await world();
    const device = harness.device(windowsPath);
    const call = await enterWith(harness, device, {});
    expect(await ask(harness, call, 1)).toBeUndefined();
    expect(harness.logs.some(line => line.includes('"msg":"voice.live_entry.windows_context"'))).toBe(false);
  });

  it.each([
    ['an app session the broker does not hold', (): Context => shared(stranger)],
    ['a tab the app\'s snapshot does not list', (w: Awaited<ReturnType<typeof world>>): Context => shared(w.app.sessionId, tabTwo)],
    ['a tab the app has minimised', (w: Awaited<ReturnType<typeof world>>): Context => {
      w.show([{ viewId: tabOne, title: 'Tab one', state: 'minimised' }]);
      return shared(w.app.sessionId);
    }],
    ['an app that has reported no snapshot yet', (w: Awaited<ReturnType<typeof world>>): Context => desktop(w.link(ownerId, bareClient).sessionId)],
    ['another owner\'s app, which lists the very tab', (w: Awaited<ReturnType<typeof world>>): Context => {
      const theirs = w.link(stranger, windowsClient);
      w.workspace.updateSnapshot(stranger, theirs.sessionId, { device: { kind: 'desktop' }, windows: [{ viewId: tabOne, title: 'Tab one' }], contextPanelOpen: false } as never, windowsClient);
      return shared(theirs.sessionId);
    }],
  ])('%s: the offer is denied, nothing is created, bound or replaced, and a corrected offer then enters on the same socket', async (_name, context) => {
    const w = await world();
    const { harness, app } = w;
    const device = harness.device(windowsPath);
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(1), context(w));
    await device.waitFor(() => refusedFor(device).length === 1, 'the refusal');
    expect(refusedFor(device)[0]).toEqual({ type: 'jarvis.live.refused', status: 'denied', reason: 'windows_context_unavailable' });
    expect(device.state()).toBe('entry');
    await quiet();
    expect(nothingMade(harness)).toEqual([0, 0, 0]);
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.offer"') && line.includes('"reason":"windows_context_unavailable"'))).toHaveLength(1);

    w.show([{ viewId: tabOne, title: 'Tab one' }]);
    device.offer(offerSdp(2), desktop(app.sessionId));
    await device.waitFor(() => device.state() === 'live', 'ready after a corrected offer');
    expect(nothingMade(harness)).toEqual([1, 1, 1]);
  });

  it('a refused offer from a second socket leaves the call the first one holds exactly as it was', async () => {
    const { harness, app } = await world();
    const first = harness.device(windowsPath);
    const call = await enterWith(harness, first, desktop(app.sessionId));
    const second = harness.device(windowsPath);
    await second.waitFor(() => second.state() === 'entry', 'the entry frame');
    second.offer(offerSdp(1), desktop(stranger));
    await second.waitFor(() => refusedFor(second).length === 1, 'the refusal');
    await quiet();
    expect(first.state()).toBe('live');
    expect(first.closedWith()).toBeUndefined();
    expect(nothingMade(harness)).toEqual([1, 1, 1]);
    expect(harness.closes(call.sessionId)).toBe(0);
    expect(harness.store.ended).toEqual([]);
    expect((await ask(harness, call, 1))?.liveWork).toEqual(named('call-1', call.grantId));
  });

  it.each([
    ['an iPhone call that names an origin', iphoneToken, (app: string): Context => desktop(app)],
    ['an origin that is not an origin', windowsToken, (): Context => ({ windowsOrigin: { sessionId: 'not-a-uuid', surface: 'desktop' } })],
    ['an origin that says who it belongs to', windowsToken, (app: string): Context => ({ windowsOrigin: { sessionId: app, surface: 'desktop', ownerId } })],
    ['a browser origin with no tab', windowsToken, (app: string): Context => ({ windowsOrigin: { sessionId: app, surface: 'browser' } })],
    ['a share with no origin', windowsToken, (): Context => ({ windowsTabGrant: tabGrant })],
    ['a share on a desktop origin', windowsToken, (app: string): Context => ({ ...desktop(app), windowsTabGrant: tabGrant })],
    ['a share that is not a grant', windowsToken, (app: string): Context => ({ ...shared(app), windowsTabGrant: 'share-grant-1' })],
  ])('%s: the entry is ended as invalid, and nothing is asked of the broker', async (_name, token, context) => {
    const { harness, app } = await world();
    const device = harness.device({ token, path: '/voice/live' });
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(1), context(app.sessionId));
    await closed(device);
    expect(device.closedWith()).toEqual({ code: 1008, reason: 'Invalid live event' });
    await quiet();
    expect(nothingMade(harness)).toEqual([0, 0, 0]);
  });

  it('a reconnect may repeat the context, or say nothing, and the call keeps the origin it was bound with', async () => {
    const { harness, app } = await world();
    const device = harness.device(windowsPath);
    const call = await enterWith(harness, device, shared(app.sessionId));
    device.offer(offerSdp(2), shared(app.sessionId));
    await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the reconnect');
    device.offer(offerSdp(3));
    await device.waitFor(() => device.of('jarvis.live.ready').length === 3, 'the reconnect that says nothing');
    expect(harness.binds).toHaveLength(1);
    expect(device.closedWith()).toBeUndefined();
    expect((await ask(harness, { sessionId: harness.sid() }, 1))).toMatchObject({ surface: 'browser', tabId: tabOne, grant: tabGrant, liveWork: { liveGrantId: call.grantId, epoch: 3 } });
  });

  it.each([
    ['another share', (app: string): Context => shared(app, tabOne, otherGrant), (app: string): Context => shared(app)],
    ['another tab', (app: string): Context => shared(app, tabTwo), (app: string): Context => shared(app)],
    ['a context added to a call that had none', (app: string): Context => desktop(app), (): Context => ({})],
    ['a different origin on a call that had one', (app: string): Context => desktop(app), (app: string): Context => shared(app)],
  ])('a reconnect that names %s ends the entry as invalid and binds nothing new', async (_name, again, first) => {
    const { harness, app, show } = await world();
    show([{ viewId: tabOne, title: 'Tab one' }, { viewId: tabTwo, title: 'Tab two' }]);
    const device = harness.device(windowsPath);
    await enterWith(harness, device, first(app.sessionId));
    device.offer(offerSdp(2), again(app.sessionId));
    await closed(device);
    expect(device.closedWith()).toEqual({ code: 1008, reason: 'Invalid live event' });
    expect(harness.binds).toHaveLength(1);
    expect(harness.service.creates).toHaveLength(1);
  });

  it.each([
    ['throws', (): WindowsTurnOrigin | undefined => { throw new Error('the port failed'); }],
    ['answers nothing', (): WindowsTurnOrigin | undefined => undefined],
    ['answers another owner\'s origin', (): WindowsTurnOrigin | undefined => ({ clientId: windowsClient, ownerId: stranger, surface: 'desktop' })],
    ['answers an origin whose share is already revoked', (): WindowsTurnOrigin | undefined => ({ clientId: windowsClient, ownerId, surface: 'browser', tabId: tabOne, grant: tabGrant })],
  ])('a verification port that %s denies the offer, and never binds what it returned', async (_name, resolve) => {
    const port: LiveWindowsOriginPort = { resolve, isRevoked: () => true, revoke: () => undefined };
    const harness = await startHarness({ boundOrigin: true, windowsOrigin: port });
    const device = harness.device(windowsPath);
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(1), shared(bareClient));
    await device.waitFor(() => refusedFor(device).length === 1, 'the refusal');
    await quiet();
    expect(device.state()).toBe('entry');
    expect(nothingMade(harness)).toEqual([0, 0, 0]);
  });
});

const homeCard = { id: 'briefing-1', revision: 'rev-1' };

/** Home as a host reads it: one card at one revision, and every ref the host asked about. */
function fakeHome() {
  const home = {
    revision: homeCard.revision,
    mode: 'ok' as 'ok' | 'unavailable' | 'throws' | 'held',
    reads: [] as Array<{ id: string; revision: string }>,
    release: (() => undefined) as () => void,
  };
  let held: Promise<void> | undefined;
  const port: LiveHomeBriefingPort = {
    resolve: async ref => {
      home.reads.push({ id: ref.id, revision: ref.revision });
      if (home.mode === 'throws') throw new Error('home failed');
      if (home.mode === 'unavailable') return 'unavailable';
      if (home.mode === 'held') await (held ??= new Promise<void>(resolve => { home.release = resolve; }));
      return ref.id === homeCard.id && ref.revision === home.revision ? { headline: 'Dentist', body: 'The dentist moved to ten.' } : 'stale';
    },
  };
  return { home, port };
}

describe('Live entry: the Home briefing an offer names is found current before the call begins, and is never replaced by another', () => {
  const card = homeCard;
  const iphonePath = { token: iphoneToken, path: '/voice/live' };
  const windowsPath = { token: windowsToken, path: '/voice/live' };
  const nothingMade = (harness: Harness) => [harness.store.created.length, harness.binds.length, harness.service.creates.length];
  const refusedFor = (device: LiveDevice, reason: string) => device.of('jarvis.live.refused').filter(frame => frame.reason === reason);

  async function offered(device: LiveDevice, context: { homeBriefingRef?: unknown } | undefined) {
    await device.waitFor(() => device.state() === 'entry', 'the entry frame');
    device.offer(offerSdp(1), context);
  }

  it.each([
    { client: 'iPhone', device: iphonePath },
    { client: 'Windows', device: windowsPath },
  ])('$client: a host that can read Home says so on the entry, and a current card is read once and handed to the call with no origin needed', async ({ device: path }) => {
    const { home, port } = fakeHome();
    const harness = await startHarness({ homeBriefing: port });
    const device = harness.device(path);
    await offered(device, { homeBriefingRef: card });
    expect(device.frames[0]).toMatchObject({ type: 'jarvis.live.entry', homeBriefingVersion: 1 });
    await device.waitFor(() => device.state() === 'live', 'jarvis.live.ready');
    expect(home.reads).toEqual([card]);
    expect(harness.binds).toHaveLength(1);
    expect(harness.binds[0]!.homeBriefing).toMatchObject({ ref: card, port });
    // The log says only the fixed words, never the card or its ids.
    expect(harness.logs.join('\n')).not.toContain(card.id);
  });

  it('a call whose offer names no briefing never reads Home and binds none', async () => {
    const { home, port } = fakeHome();
    const harness = await startHarness({ homeBriefing: port });
    const device = harness.device(iphonePath);
    await offered(device, undefined);
    await device.waitFor(() => device.state() === 'live', 'jarvis.live.ready');
    expect(home.reads).toEqual([]);
    expect(harness.binds[0]!.homeBriefing).toBeUndefined();
  });

  it.each([
    ['stale_briefing', 'a card Home replaced or dismissed', (home: ReturnType<typeof fakeHome>['home']) => { home.revision = 'rev-2'; }],
    ['briefing_unavailable', 'a Home that cannot answer', (home: ReturnType<typeof fakeHome>['home']) => { home.mode = 'unavailable'; }],
    ['briefing_unavailable', 'a Home that throws', (home: ReturnType<typeof fakeHome>['home']) => { home.mode = 'throws'; }],
  ])('%s: %s denies the offer, nothing is created, bound or replaced, and a corrected offer then enters on the same socket', async (reason, _name, change) => {
    const { home, port } = fakeHome();
    const harness = await startHarness({ homeBriefing: port });
    const device = harness.device(iphonePath);
    change(home);
    await offered(device, { homeBriefingRef: card });
    await device.waitFor(() => refusedFor(device, reason).length === 1, 'the refusal');
    expect(refusedFor(device, reason)[0]).toEqual({ type: 'jarvis.live.refused', status: 'denied', reason });
    expect(device.state()).toBe('entry');
    await quiet();
    expect(nothingMade(harness)).toEqual([0, 0, 0]);
    // The exact ref was the only thing asked about: a newer card never stands in for it.
    expect(home.reads).toEqual([card]);
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.offer"') && line.includes(`"reason":"${reason}"`))).toHaveLength(1);

    device.offer(offerSdp(2));
    await device.waitFor(() => device.state() === 'live', 'ready after a corrected offer');
    expect(nothingMade(harness)).toEqual([1, 1, 1]);
    expect(harness.binds[0]!.homeBriefing).toBeUndefined();
    expect(home.reads).toEqual([card]);
  });

  it('a host with no Home refuses an offer that names a briefing, and does not advertise it, rather than ignoring it', async () => {
    const harness = await startHarness();
    const device = harness.device(iphonePath);
    await offered(device, { homeBriefingRef: card });
    expect(device.frames[0]).not.toHaveProperty('homeBriefingVersion');
    await device.waitFor(() => refusedFor(device, 'briefing_unavailable').length === 1, 'the refusal');
    expect(device.state()).toBe('entry');
    await quiet();
    expect(nothingMade(harness)).toEqual([0, 0, 0]);
  });

  it.each([
    ['an unknown key', { ...card, extra: true }],
    ['an empty id', { ...card, id: '' }],
    ['a revision that is not a string', { ...card, revision: 7 }],
    ['a token over 128 characters', { ...card, id: 'x'.repeat(129) }],
    ['no revision', { id: card.id }],
    ['a string, not a ref', 'briefing-1'],
    ['null', null],
  ])('%s is not a briefing ref: the entry is ended as invalid and Home is never asked', async (_name, ref) => {
    const { home, port } = fakeHome();
    const harness = await startHarness({ homeBriefing: port });
    const device = harness.device(iphonePath);
    await offered(device, { homeBriefingRef: ref });
    await closed(device);
    expect(device.closedWith()).toEqual({ code: 1008, reason: 'Invalid live event' });
    await quiet();
    expect(nothingMade(harness)).toEqual([0, 0, 0]);
    expect(home.reads).toEqual([]);
  });

  it('a refused offer from a second socket leaves the call the first one holds exactly as it was', async () => {
    const { home, port } = fakeHome();
    const harness = await startHarness({ homeBriefing: port });
    const first = harness.device(iphonePath);
    await offered(first, { homeBriefingRef: card });
    await first.waitFor(() => first.state() === 'live', 'the first call');
    const sessionId = harness.sid();
    home.revision = 'rev-2';
    const second = harness.device(iphonePath);
    await offered(second, { homeBriefingRef: card });
    await second.waitFor(() => refusedFor(second, 'stale_briefing').length === 1, 'the refusal');
    await quiet();
    expect(first.state()).toBe('live');
    expect(first.closedWith()).toBeUndefined();
    expect(nothingMade(harness)).toEqual([1, 1, 1]);
    expect(harness.closes(sessionId)).toBe(0);
    expect(harness.store.ended).toEqual([]);
  });

  it('a reconnect may repeat the ref or say nothing, and neither reads Home again nor changes what the call was bound with', async () => {
    const { home, port } = fakeHome();
    const harness = await startHarness({ homeBriefing: port });
    const device = harness.device(iphonePath);
    await offered(device, { homeBriefingRef: card });
    await device.waitFor(() => device.state() === 'live', 'jarvis.live.ready');
    home.revision = 'rev-2';
    device.offer(offerSdp(2), { homeBriefingRef: card });
    await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the reconnect');
    device.offer(offerSdp(3));
    await device.waitFor(() => device.of('jarvis.live.ready').length === 3, 'the reconnect that says nothing');
    expect(home.reads).toEqual([card]);
    expect(harness.binds).toHaveLength(1);
    expect(device.closedWith()).toBeUndefined();
  });

  it.each([
    ['another card', { id: card.id, revision: 'rev-2' }, card],
    ['a card added to a call that had none', card, undefined],
  ])('a reconnect that names %s ends the entry as invalid and binds nothing new', async (_name, again, first) => {
    const { home, port } = fakeHome();
    const harness = await startHarness({ homeBriefing: port });
    const device = harness.device(iphonePath);
    await offered(device, first ? { homeBriefingRef: first } : undefined);
    await device.waitFor(() => device.state() === 'live', 'jarvis.live.ready');
    const reads = home.reads.length;
    device.offer(offerSdp(2), { homeBriefingRef: again });
    await closed(device);
    expect(device.closedWith()).toEqual({ code: 1008, reason: 'Invalid live event' });
    expect(harness.binds).toHaveLength(1);
    expect(harness.service.creates).toHaveLength(1);
    expect(home.reads).toHaveLength(reads);
  });

  it.each([
    ['drops the ref', undefined],
    ['changes the ref', { ...card, revision: 'rev-2' }],
  ])('while the call opens, a retry that %s is invalid and creates nothing', async (_name, changed) => {
    const { home, port } = fakeHome();
    home.mode = 'held';
    const harness = await startHarness({ homeBriefing: port });
    const device = harness.device(iphonePath);
    await offered(device, { homeBriefingRef: card });
    await until(() => home.reads.length === 1, 'Home to be asked');
    device.sendRaw(JSON.stringify({ type: 'jarvis.live.offer', sdp: offerSdp(1), ...(changed ? { homeBriefingRef: changed } : {}) }));
    await closed(device);
    expect(device.closedWith()).toEqual({ code: 1008, reason: 'Invalid live event' });
    expect(nothingMade(harness)).toEqual([0, 0, 0]);
  });

  it('while the call opens, the same offer again is a retry: Home is read once and one session is created', async () => {
    const { home, port } = fakeHome();
    home.mode = 'held';
    const harness = await startHarness({ homeBriefing: port });
    const device = harness.device(iphonePath);
    await offered(device, { homeBriefingRef: card });
    device.sendRaw(JSON.stringify({ type: 'jarvis.live.offer', sdp: offerSdp(1), homeBriefingRef: card }));
    await until(() => home.reads.length === 1, 'Home to be asked');
    await quiet();
    home.release();
    await device.waitFor(() => device.state() === 'live', 'jarvis.live.ready');
    expect(home.reads).toEqual([card]);
    expect(harness.service.creates).toHaveLength(1);
    expect(device.closedWith()).toBeUndefined();
  });
});

describe('Live entry: History settles a typed press only by its full storage binding, and a saved press says nothing of an answer or of speech', () => {
  const words = 'Book the 9:30 train.';
  const otherPress = '5b0e7a11-3c2d-4f10-9a01-6d2c8b1e0599';

  /** The client's Send whose receipt it never saw (the link dropped, as in the fixture's h3), while the host stored the press. */
  async function uncertain() {
    const harness = await startHarness();
    const device = harness.device();
    const live = await enter(harness, device);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.typed.type(words);
    expect(device.typed.send()).toBe('sent');
    device.typed.connectionLost();
    await until(() => harness.store.messages.some(message => message.submission !== undefined), 'the press to be stored');
    await until(() => harness.started.length === 1, 'the work turn');
    expect(device.typed.view()).toMatchObject({ phase: 'uncertain', composer: words, saved: [] });

    const stored = harness.store.messages.find(message => message.submission !== undefined)!;
    const receipt = (await harness.store.store.readSubmission(stored.submission!.owner, stored.submission!.id))!;
    // What History reports for that message: its own conversation, the press's id and kind, and the turn the receipt names.
    const full: TypedHistoryMessage = {
      messageId: stored.id,
      conversationId: stored.sessionId,
      text: stored.text,
      submissionId: stored.submission!.id,
      submissionKind: stored.submission!.kind,
      sourceTurnId: receipt.turnId,
    };
    const page = (...messages: TypedHistoryMessage[]) => ({ owner: ownerId, messages });
    return { harness, device, live, stored, full, page };
  }

  it('every other reading leaves the message uncertain and sends nothing again; the full binding read as the owner settles it as stored, and nothing more', async () => {
    const { harness, device, live, stored, full, page } = await uncertain();
    const withoutSource: TypedHistoryMessage = {
      messageId: full.messageId, conversationId: full.conversationId, text: full.text, submissionId: full.submissionId, submissionKind: full.submissionKind,
    };
    const misses: ReadonlyArray<readonly [string, ReturnType<typeof page>]> = [
      ['an empty page', page()],
      ['the same words and no submission fields', page({ messageId: '99', conversationId: live.jarvisSessionId, text: words })],
      ['kind turn', page({ ...full, submissionKind: 'turn' })],
      ['another conversation', page({ ...full, conversationId: 'conversation-2' })],
      ['no sourceTurnId', page(withoutSource)],
      ['a kind this client does not know', page({ ...full, submissionKind: 'dictation' })],
      ['another press with the same words', page({ ...full, submissionId: otherPress })],
      ['the full binding read as another account', { owner: 'owner-2', messages: [full] }],
    ];
    for (const [name, miss] of misses) {
      expect(device.typed.reconcile(miss), name).toBe('not_found');
      expect(device.typed.view(), name).toMatchObject({ phase: 'uncertain', composer: words, saved: [] });
    }
    // A miss is no reason to send again: one Send left this client, and the host stored one press and started one run.
    expect(device.typed.resend()).toBe('not_resendable');
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    expect(harness.started).toHaveLength(1);

    expect(device.typed.reconcile(page(full))).toBe('saved');
    expect(device.typed.view()).toMatchObject({ phase: 'editing', composer: '', saved: [{ messageId: stored.id, text: words }], unanswered: [] });
    // Storage says nothing about speech: no frame reported it, so it is unknown, and nothing was answered, stored as an answer or sent again.
    expect(speechEvidence(undefined)).toBe('unknown');
    expect(harness.store.messages.some(message => message.role === 'jarvis')).toBe(false);
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    expect(harness.started).toHaveLength(1);
  });

  it('the press id on the page matches the client\'s own id in either letter case', async () => {
    const { device, full, page } = await uncertain();
    expect(device.typed.reconcile(page({ ...full, submissionId: full.submissionId!.toUpperCase() }))).toBe('saved');
    expect(device.typed.view().saved).toEqual([{ messageId: full.messageId, text: words }]);
  });
});

describe('Live entry: a typed press saved after its call ended is recorded as never dispatched, and no other press is', () => {
  const words = 'Read me that passage again.';
  const owner = ownerId.toLowerCase();
  const clients = [
    { client: 'iPhone', token: iphoneToken },
    { client: 'Windows', token: windowsToken },
  ];
  const at = (harness: Harness, token: string) => harness.device({ token, path: '/voice/live' });
  const ends = [
    { end: 'an End', run: (device: LiveDevice) => { device.end(); } },
    { end: 'a hangup', run: (device: LiveDevice) => { device.control('jarvis.live.hangup', {}); } },
    { end: 'a lost socket', run: (device: LiveDevice) => { device.close(); } },
  ];
  const cases = clients.flatMap(({ client, token }) => ends.map(({ end, run }) => ({ client, token, end, run })));
  const gated = (harness: Harness) => {
    const gate = harness.store.gateNextPress();
    harness.gates.push(gate);
    return gate;
  };
  const typedReady = (device: LiveDevice) => device.waitFor(() => device.typed.view().ready, 'typed ready');
  /** The press's own receipt in the store: whether the first writer recorded that it was never handed to the model. */
  const undispatched = async (harness: Harness) => {
    const press = harness.store.messages.find(message => message.submission !== undefined);
    return press ? (await harness.store.store.readSubmission(press.submission!.owner, press.submission!.id))?.undispatched : undefined;
  };
  /** Dan sends while the write is still storing and the call ends before it commits. */
  async function endedWhileSaving(token: string, run: (device: LiveDevice) => void, options: HarnessOptions = {}) {
    const harness = await startHarness(options);
    const device = at(harness, token);
    const call = await enter(harness, device);
    await typedReady(device);
    const write = gated(harness);
    device.sendTyped(words);
    await write.reached;
    run(device);
    await until(() => harness.logged('voice.live_entry.ended') === 1, 'the call to end');
    return { harness, device, call, write };
  }

  it.each(cases)('$client: $end while the press is still saving ends the call at once, and the press is then recorded as never dispatched, once, with nothing run', async ({ token, run }) => {
    const { harness, device, call, write } = await endedWhileSaving(token, run);
    // The call ended without waiting for the write, and nothing is recorded before the press is stored.
    expect(harness.store.marks).toEqual([]);
    write.release();
    await until(() => harness.logged('voice.live_entry.typed_undispatched') === 1, 'the record');
    expect(harness.store.marks).toEqual([{ owner, sessionId: call.jarvisSessionId, requestMessageId: '1' }]);
    expect(harness.store.messages.map(message => [message.id, message.role, message.text])).toEqual([['1', 'dan', words]]);
    expect(await undispatched(harness)).toBe(true);
    // Evidence only: no work turn, no answer, no receipt, nothing written to Foundry for it, and no second record.
    await quiet();
    expect(harness.started).toEqual([]);
    expect(device.of(`${TYPED}.receipt`)).toEqual([]);
    expect(harness.service.received(call.sessionId).some(isVoiced)).toBe(false);
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_undispatched"') && line.includes('"outcome":"stored"'))).toHaveLength(1);
    expect(harness.store.marks).toHaveLength(1);
  });

  it.each(clients)('$client: a press that was handed to the model is never recorded as undispatched, whatever ends the call after it', async ({ token }) => {
    const harness = await startHarness();
    const device = at(harness, token);
    await enter(harness, device);
    await typedReady(device);
    device.sendTyped(words);
    await device.waitFor(() => device.typed.view().saved.length === 1, 'the saved receipt');
    await until(() => harness.started.length === 1, 'the work turn');
    device.end();
    await closed(device);
    await until(() => harness.logged('voice.live_entry.ended') === 1, 'the call to end');
    await quiet();
    expect(harness.store.marks).toEqual([]);
    expect(harness.logged('voice.live_entry.typed_undispatched')).toBe(0);
    expect(await undispatched(harness)).toBeUndefined();
  });

  it.each(['unavailable', 'join_refused', 'lost_ack'] as const)('a press whose save failed (%s) as the call ended stays unknown: nothing is recorded, nothing is retried', async outcome => {
    const harness = await startHarness();
    const device = at(harness, iphoneToken);
    await enter(harness, device);
    await typedReady(device);
    const write = gated(harness);
    harness.store.failNextPress(outcome);
    device.sendTyped(words);
    await write.reached;
    device.end();
    await until(() => harness.logged('voice.live_entry.ended') === 1, 'the call to end');
    write.release();
    await until(() => harness.logged('voice.live_entry.typed_refused') + harness.logged('voice.live_entry.typed_error') >= 1, 'the refusal');
    await quiet();
    expect(harness.store.marks).toEqual([]);
    expect(harness.started).toEqual([]);
    // A lost acknowledgement leaves a stored message and an unknown outcome; an unavailable write leaves nothing.
    expect(harness.store.messages).toHaveLength(outcome === 'lost_ack' ? 1 : 0);
    expect(await undispatched(harness)).toBeUndefined();
  });

  it.each(clients)('$client: a press that is a conflict in this conversation as the call ends is refused and never recorded as undispatched: it is another press\'s message, not this call\'s', async ({ token }) => {
    const harness = await startHarness();
    const first = at(harness, token);
    await enter(harness, first);
    await typedReady(first);
    first.sendTyped(words);
    await first.waitFor(() => first.typed.view().saved.length === 1, 'the saved receipt');
    await until(() => harness.started.length === 1, 'the work turn');

    // Another call is another conversation: the id is the first one's, so this save is a conflict, whatever ends the call meanwhile.
    const second = at(harness, token);
    await enter(harness, second, 2);
    await typedReady(second);
    const write = gated(harness);
    second.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: words }));
    await write.reached;
    second.end();
    await until(() => harness.logged('voice.live_entry.ended') === 2, 'the call to end');
    write.release();
    await until(() => harness.logged('voice.live_entry.typed_refused') === 1, 'the refusal');
    await quiet();
    expect(harness.store.marks).toEqual([]);
    expect(harness.logged('voice.live_entry.typed_undispatched')).toBe(0);
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    expect(harness.started).toHaveLength(1);
  });

  it('a save still in flight when the service shuts down completes and is recorded as never dispatched, once', async () => {
    const harness = await startHarness();
    const device = at(harness, iphoneToken);
    const call = await enter(harness, device);
    await typedReady(device);
    const write = gated(harness);
    device.sendTyped(words);
    await write.reached;
    const closing = harness.app.close();
    await until(() => harness.logged('voice.live_entry.ended') === 1, 'the call to end');
    write.release();
    await closing;
    await until(() => harness.logged('voice.live_entry.typed_undispatched') === 1, 'the record');
    expect(harness.store.marks).toEqual([{ owner, sessionId: call.jarvisSessionId, requestMessageId: '1' }]);
    expect(harness.store.messages.map(message => [message.id, message.role, message.text])).toEqual([['1', 'dan', words]]);
    expect(harness.started).toEqual([]);
  });

  it('a record the store refuses or cannot make is only logged: the ended call, its conversation and the stored message are unchanged and the press stays unknown', async () => {
    const failed = await endedWhileSaving(iphoneToken, device => { device.end(); });
    failed.harness.store.failNextMark();
    failed.write.release();
    await until(() => failed.harness.logged('voice.live_entry.typed_undispatched_failed') === 1, 'the failed record');
    await quiet();
    expect(failed.harness.store.marks).toHaveLength(1);
    expect(await undispatched(failed.harness)).toBeUndefined();
    expect(failed.harness.store.messages).toHaveLength(1);
    expect(failed.harness.started).toEqual([]);
    expect(failed.harness.logged('voice.live_entry.failed')).toBe(0);

    // A server whose store has no such record leaves the press unknown the same way.
    const older = await endedWhileSaving(windowsToken, device => { device.end(); });
    older.harness.store.withoutMarks();
    older.write.release();
    await until(() => older.harness.logged('voice.live_entry.typed_undispatched') === 1, 'the refusal');
    expect(older.harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_undispatched"') && line.includes('"outcome":"unavailable"') && line.includes('"reason":"no_store"'))).toHaveLength(1);
    expect(older.harness.store.marks).toEqual([]);
    expect(await undispatched(older.harness)).toBeUndefined();
    expect(older.harness.store.messages).toHaveLength(1);
  });

  it.each(clients)('$client: a new call from another device that replaces the call while its press saves does not change what is recorded: the old conversation is marked, the new call stays live and is not', async ({ token }) => {
    const harness = await startHarness();
    const first = at(harness, token);
    const call = await enter(harness, first);
    await typedReady(first);
    const write = gated(harness);
    first.sendTyped(words);
    await write.reached;

    const second = at(harness, token);
    const next = await enter(harness, second, 2);
    await until(() => harness.logged('voice.live_entry.ended') === 1, 'the first call to end');
    expect(next.jarvisSessionId).not.toBe(call.jarvisSessionId);
    write.release();
    await until(() => harness.logged('voice.live_entry.typed_undispatched') === 1, 'the record');
    expect(harness.store.marks).toEqual([{ owner, sessionId: call.jarvisSessionId, requestMessageId: '1' }]);
    await quiet();
    expect(second.state()).toBe('live');
    expect(second.closedWith()).toBeUndefined();
    expect(harness.started).toEqual([]);
    expect(harness.store.marks).toHaveLength(1);
  });

  it.each(clients)('$client: the held press that was recorded as never dispatched is acknowledged as saved when the client returns with it, and is never run or recorded again', async ({ token }) => {
    const harness = await startHarness();
    const first = at(harness, token);
    const call = await enter(harness, first);
    await typedReady(first);
    const write = gated(harness);
    first.sendTyped(words);
    await write.reached;
    first.close();
    await until(() => harness.logged('voice.live_entry.ended') === 1, 'the call to end');
    write.release();
    await until(() => harness.logged('voice.live_entry.typed_undispatched') === 1, 'the record');

    const second = at(harness, token);
    await second.waitFor(() => second.state() === 'entry', 'the entry frame');
    second.offer(offerSdp(2), { resume: call.jarvisSessionId });
    await second.waitFor(() => second.state() === 'live', 'jarvis.live.ready');
    await typedReady(second);
    second.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: words }));
    await second.waitFor(() => second.of(`${TYPED}.receipt`).length === 1, 'the receipt');
    await quiet();
    // The same message, acknowledged as stored: nothing is asked, stored as an answer or recorded again, and the log says why.
    expect(second.of(`${TYPED}.receipt`)[0]).toMatchObject({ clientMessageId: typedId(1), status: 'accepted', messageId: '1' });
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    expect(harness.started).toEqual([]);
    expect(harness.store.marks).toHaveLength(1);
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_saved"') && line.includes('"outcome":"replayed"') && line.includes('"dispatch":"undispatched"'))).toHaveLength(1);
    expect(second.closedWith()).toBeUndefined();
  });
});

describe('Live entry: a lost socket is a lost call, not a lost conversation', () => {
  const words = 'Open the second tab.';
  const refusal = { type: 'jarvis.live.refused', status: 'denied', reason: 'conversation_unavailable' };
  const clients = [
    { client: 'iPhone', token: iphoneToken },
    { client: 'Windows', token: windowsToken },
  ];
  const at = (harness: Harness, token: string) => harness.device({ token, path: '/voice/live' });
  /** The socket goes without an End, as a phone does when it loses coverage; resolves once the host has seen the call end. */
  const lose = async (harness: Harness, device: LiveDevice) => {
    const before = harness.logged('voice.live_entry.ended');
    device.close();
    await until(() => harness.logged('voice.live_entry.ended') === before + 1, 'the call to end');
  };
  const entered = async (device: LiveDevice) => { await device.waitFor(() => device.state() === 'entry', 'the entry frame'); };
  const returned = async (device: LiveDevice, conversation: string, version = 2) => {
    await entered(device);
    device.offer(offerSdp(version), { resume: conversation });
    await device.waitFor(() => device.state() === 'live', 'jarvis.live.ready');
  };
  const counts = (harness: Harness) => [harness.store.created.length, harness.store.ended.length, harness.service.creates.length, harness.started.length];
  const typedReady = (device: LiveDevice) => device.waitFor(() => device.typed.view().ready, 'typed ready');

  it.each(clients)('$client: returns to the conversation a lost socket left open, with a grant and media consent of its own, and the held press is acknowledged and never run again', async ({ token }) => {
    const harness = await startHarness({ stopLink: true });
    const noted = vi.spyOn(harness.app.workContext, 'noteRequest');
    const first = at(harness, token);
    const call = await enter(harness, first);
    await typedReady(first);
    first.sendTyped(words);
    await first.waitFor(() => first.typed.view().saved.length === 1, 'the saved receipt');
    await until(() => harness.started.length === 1, 'the work turn');
    const pinned = noted.mock.calls.length;

    await lose(harness, first);
    await until(() => harness.stopLinks[0]!.closes === 1, 'the old link to be closed');
    expect(harness.started[0]!.signal.aborted).toBe(true);
    expect(harness.store.ended).toEqual([]);

    const second = at(harness, token);
    await returned(second, call.jarvisSessionId);
    const secondSession = harness.sid();
    await until(() => harness.service.attached(secondSession), 'the sideband');
    // The same conversation, and a grant, a Foundry session, a link and a consent of the new connection's own: nothing created, copied or ended.
    expect(second.binding()).toMatchObject({ jarvisSessionId: call.jarvisSessionId, epoch: 1 });
    expect(second.binding()!.grantId).not.toBe(call.grantId);
    expect(second.of('jarvis.live.ready')[0]).toMatchObject({ video: false });
    expect(harness.binds[1]!.grant).toMatchObject({ jarvisSessionId: call.jarvisSessionId, video: [] });
    expect(harness.binds[1]!.grant.grantId).not.toBe(harness.binds[0]!.grant.grantId);
    expect(secondSession).not.toBe(call.sessionId);
    expect(harness.store.created).toHaveLength(1);
    expect(harness.store.ended).toEqual([]);
    expect(harness.service.creates).toHaveLength(2);
    expect(harness.stopLinks.map(link => [link.binding.liveGrantId, link.closes])).toEqual([[call.grantId, 1], [second.binding()!.grantId, 0]]);

    // The old call's authority does not carry over: its grant is stale here and its stop link reaches nothing.
    const old = second.control('jarvis.live.stop', { target: { kind: 'speech' } }, { grantId: call.grantId });
    await second.waitFor(() => second.results.has(old), 'the old-grant result');
    expect(second.results.get(old)).toMatchObject({ result: { status: 'rejected', reason: 'stale_grant' } });
    expect(harness.stopLinks[0]!.report({ epoch: 1, callId: 'call-1', effect: 'device_stopped', receiptId: 'receipt-1' })).toBe('not_stopped');

    // The press the client still holds goes out again as it was: the stored message is acknowledged, and nothing runs, pins or speaks.
    await typedReady(second);
    second.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: words }));
    await second.waitFor(() => second.of(`${TYPED}.receipt`).length === 1, 'the receipt');
    await quiet();
    expect(second.of(`${TYPED}.receipt`)[0]).toMatchObject({ clientMessageId: typedId(1), status: 'accepted', messageId: '1' });
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    expect(harness.started).toHaveLength(1);
    expect(noted.mock.calls).toHaveLength(pinned);
    expect(harness.service.received(secondSession).some(isVoiced)).toBe(false);

    second.end();
    await closed(second);
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
    expect(harness.store.ended).toEqual([{ id: call.jarvisSessionId, usage: { allowWallClockFallback: false } }]);
  });

  it('Windows: after the host replaced the typed input, the durable press decides a retry: other origin or Mail selection or a malformed target under the reused id is a rejected conflict, the same context in any key order is the saved press, and nothing runs twice', async () => {
    const origin = { sessionId: '7c1f1c4e-0a3b-4f5d-9e2a-3b6d8c0f1a21', surface: 'desktop' };
    const mail = { accountId: 'acct-1', threadId: 'thread-1', messageId: 'message-1', revision: 'rev-1' };
    const harness = await startHarness({ bindContext: () => undefined });
    const noted = vi.spyOn(harness.app.workContext, 'noteRequest');
    const first = at(harness, windowsToken);
    const call = await enter(harness, first);
    await typedReady(first);
    first.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: words, windowsOrigin: origin, mailSelection: mail }));
    await first.waitFor(() => first.of(`${TYPED}.receipt`).length === 1, 'the saved receipt');
    await until(() => harness.started.length === 1, 'the work turn');
    const pinned = noted.mock.calls.length;
    await lose(harness, first);

    // The new connection's typed input remembers nothing of the press: only the stored message and its payload hash can answer.
    const second = at(harness, windowsToken);
    await returned(second, call.jarvisSessionId);
    await typedReady(second);
    const retry = (extra: Record<string, unknown>) => second.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: words, ...extra }));
    const receipts = () => second.of(`${TYPED}.receipt`);
    const conflict = { type: `${TYPED}.receipt`, clientMessageId: typedId(1), status: 'rejected', reason: 'conflict' };
    const refused = async (extra: Record<string, unknown>) => {
      const before = receipts().length;
      retry(extra);
      await second.waitFor(() => receipts().length === before + 1, 'the refusal');
      expect(receipts()[before]).toEqual(conflict);
    };
    await refused({ windowsOrigin: { ...origin, surface: 'widget' }, mailSelection: mail });
    await refused({ windowsOrigin: origin, mailSelection: { ...mail, revision: 'rev-2' } });
    await refused({ windowsOrigin: origin, mailSelection: { ...mail, messageId: 'message-2' } });
    // A target the shared press cannot name never reaches the store, whatever id it reuses.
    await refused({ windowsOrigin: { ...origin, surface: 'desktop', tabId: 'web-7c1f1c4e-0a3b-4f5d-9e2a-3b6d8c0f1a21' }, mailSelection: mail });
    await refused({ windowsOrigin: origin, mailSelection: { accountId: 'acct-1' } });
    // A retry that names nothing hashes as another press on a typed input that never saw the original: the store keeps only the
    // hash, so it is a conflict and never a second run. The client's held press carries its context, so a resend is not rejected.
    await refused({});
    expect(second.closedWith()).toBeUndefined();
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_refused"') && line.includes('"reason":"payload"'))).toHaveLength(4);
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_refused"') && line.includes('"outcome":"context"'))).toHaveLength(2);

    // The same press by its shared representation: another key order and this connection's own tab grant do not change it, and the
    // retry is acknowledged as the stored message, never run or pinned again.
    retry({
      windowsOrigin: { surface: 'desktop', sessionId: origin.sessionId },
      mailSelection: { revision: mail.revision, messageId: mail.messageId, threadId: mail.threadId, accountId: mail.accountId },
      windowsTabGrant: 'grant-of-the-new-connection',
    });
    await second.waitFor(() => receipts().length === 7, 'the saved receipt');
    expect(receipts()[6]).toMatchObject({ clientMessageId: typedId(1), status: 'accepted', messageId: '1' });
    // This input has now seen the press's context, so a later retry that omits it keeps the original binding.
    retry({});
    await second.waitFor(() => receipts().length === 8, 'the second saved receipt');
    expect(receipts()[7]).toMatchObject({ clientMessageId: typedId(1), status: 'accepted', messageId: '1' });
    await quiet();
    expect(second.closedWith()).toBeUndefined();
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    expect(harness.started).toHaveLength(1);
    expect(noted.mock.calls).toHaveLength(pinned);
    expect(harness.store.marks).toEqual([]);

    // The id is free again, and an ordinary press on another id still runs exactly once.
    second.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(2), text: 'Read the next line.', windowsOrigin: origin, mailSelection: mail }));
    await second.waitFor(() => receipts().length === 9, 'the second press receipt');
    await until(() => harness.started.length === 2, 'the second work turn');
    await quiet();
    expect(receipts()[8]).toMatchObject({ clientMessageId: typedId(2), status: 'accepted', messageId: '3' });
    expect(harness.started).toHaveLength(2);
    expect(harness.store.messages.filter(message => message.role === 'dan').map(message => message.id)).toEqual(['1', '3']);
    // The only line in between says the lost call cut the first press off.
    expect(harness.store.messages[1]).toMatchObject({ role: 'jarvis', text: LIVE_INTERRUPTED_STARTED });
  });

  it.each(clients)('$client: a return while a refused press is held leaves the call healthy: the draft is kept, the same id can be sent again once storage takes it, and it runs once', async ({ token }) => {
    const harness = await startHarness();
    const first = at(harness, token);
    const call = await enter(harness, first);
    await typedReady(first);
    harness.store.failNextPress('unavailable');
    first.sendTyped(words);
    await first.waitFor(() => first.of(`${TYPED}.receipt`).length === 1, 'the refusal');
    expect(first.of(`${TYPED}.receipt`)[0]).toEqual({ type: `${TYPED}.receipt`, clientMessageId: typedId(1), status: 'rejected', reason: 'unavailable' });
    expect(first.closedWith()).toBeUndefined();
    await lose(harness, first);

    const second = at(harness, token);
    await returned(second, call.jarvisSessionId);
    await typedReady(second);
    second.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: words }));
    await second.waitFor(() => second.of(`${TYPED}.receipt`).length === 1, 'the saved receipt');
    await until(() => harness.started.length === 1, 'the work turn');
    await quiet();
    expect(second.of(`${TYPED}.receipt`)[0]).toMatchObject({ clientMessageId: typedId(1), status: 'accepted', messageId: '1' });
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    expect(harness.started).toHaveLength(1);
  });

  it.each(clients)('$client: a return while the old socket still looks open takes the call over: its grant, link and work end, and the conversation does not', async ({ token }) => {
    const harness = await startHarness({ stopLink: true });
    const first = at(harness, token);
    const call = await enter(harness, first);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the work turn');

    const second = at(harness, token);
    await returned(second, call.jarvisSessionId);
    expect(second.binding()).toMatchObject({ jarvisSessionId: call.jarvisSessionId });
    expect(second.binding()!.grantId).not.toBe(call.grantId);
    expect(first.of('jarvis.live.ended')).toEqual([{ type: 'jarvis.live.ended', reason: 'replaced', jarvisSessionId: call.jarvisSessionId, grantId: call.grantId }]);
    await closed(first);
    await until(() => harness.closes(call.sessionId) === 1, 'session.close at Foundry');
    await until(() => harness.stopLinks[0]!.closes === 1, 'the old link to be closed');
    expect(harness.started[0]!.signal.aborted).toBe(true);
    await quiet();
    expect(harness.started).toHaveLength(1);
    expect(harness.store.created).toHaveLength(1);
    expect(harness.store.ended).toEqual([]);
    expect(harness.stopLinks[1]!.closes).toBe(0);

    // The replaced socket closing later leaves nothing to return to: the live call holds the conversation.
    second.end();
    await closed(second);
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
    await quiet();
    expect(harness.store.ended).toHaveLength(1);
  });

  describe('a return that cannot be handed back is refused, and nothing is created, replaced, ended or started', () => {
    interface Scenario {
      /** The conversation the client names and the login it names it as. */
      readonly wanted: string;
      readonly as: string;
      readonly path?: string;
      /** Another call that must stay live and untouched. */
      readonly live?: LiveDevice;
      /** A conversation the lost socket left open that the real owner can still return to. */
      readonly kept?: { readonly conversation: string; readonly as: string };
    }
    const lost = async (harness: Harness, token = iphoneToken): Promise<{ call: Awaited<ReturnType<typeof enter>>; conversation: string }> => {
      const device = at(harness, token);
      const call = await enter(harness, device);
      await lose(harness, device);
      return { call, conversation: call.jarvisSessionId };
    };
    const scenarios: ReadonlyArray<readonly [string, (harness: Harness) => Promise<Scenario>]> = [
      ['a conversation this host never held', async harness => {
        const { conversation } = await lost(harness);
        return { wanted: '99', as: iphoneToken, kept: { conversation, as: iphoneToken } };
      }],
      ['another login of the same owner (a later iPhone session)', async harness => {
        const { conversation } = await lost(harness);
        return { wanted: conversation, as: iphoneLaterToken, kept: { conversation, as: iphoneToken } };
      }],
      ['the owner\'s Entra token, which is no owner session', async harness => {
        const { conversation } = await lost(harness);
        return { wanted: conversation, as: ENTRA, path: '/voice/live?scope=iphone', kept: { conversation, as: iphoneToken } };
      }],
      ['the other device kind', async harness => {
        const { conversation } = await lost(harness);
        return { wanted: conversation, as: windowsToken, kept: { conversation, as: iphoneToken } };
      }],
      ['a conversation that ended with End', async harness => {
        const device = at(harness, iphoneToken);
        const call = await enter(harness, device);
        device.end();
        await closed(device);
        await until(() => harness.store.ended.length === 1, 'the conversation to end');
        return { wanted: call.jarvisSessionId, as: iphoneToken };
      }],
      ['a conversation that ended with a hangup', async harness => {
        const device = at(harness, iphoneToken);
        const call = await enter(harness, device);
        device.control('jarvis.live.hangup', {});
        await closed(device);
        await until(() => harness.store.ended.length === 1, 'the conversation to end');
        return { wanted: call.jarvisSessionId, as: iphoneToken };
      }],
      ['a conversation whose owner session was revoked', async harness => {
        const device = at(harness, iphoneToken);
        const call = await enter(harness, device);
        harness.app.ownerSessionConnections!.closeSession('session-ios-1');
        await closed(device);
        await until(() => harness.store.ended.length === 1, 'the conversation to end');
        return { wanted: call.jarvisSessionId, as: iphoneToken };
      }],
      ['a conversation the provider stopped for content', async harness => {
        const device = at(harness, iphoneToken);
        const call = await enter(harness, device);
        harness.service.closeSession(call.sessionId, 'content');
        await closed(device);
        await until(() => harness.store.ended.length === 1, 'the conversation to end');
        return { wanted: call.jarvisSessionId, as: iphoneToken };
      }],
      ['a conversation another device replaced', async harness => {
        const first = at(harness, iphoneToken);
        const call = await enter(harness, first);
        const live = at(harness, iphoneToken);
        await enter(harness, live, 2);
        await until(() => harness.store.ended.length === 1, 'the first conversation to end');
        return { wanted: call.jarvisSessionId, as: iphoneToken, live };
      }],
      ['a conversation a new call ended', async harness => {
        const { conversation } = await lost(harness);
        const live = at(harness, iphoneToken);
        await enter(harness, live, 2);
        expect(harness.store.ended).toEqual([{ id: conversation, usage: { allowWallClockFallback: false } }]);
        return { wanted: conversation, as: iphoneToken, live };
      }],
      ['the active call of another login', async harness => {
        const live = at(harness, iphoneToken);
        const call = await enter(harness, live);
        return { wanted: call.jarvisSessionId, as: iphoneLaterToken, live };
      }],
      ['the active call of the other device kind', async harness => {
        const live = at(harness, iphoneToken);
        const call = await enter(harness, live);
        return { wanted: call.jarvisSessionId, as: windowsToken, live };
      }],
    ];

    it.each(scenarios)('%s', async (_name, arrange) => {
      const harness = await startHarness({ stopLink: true });
      const scenario = await arrange(harness);
      const before = counts(harness);
      const linksBefore = harness.stopLinks.map(link => link.closes);
      const asked = harness.device({ token: scenario.as, path: scenario.path ?? '/voice/live' });
      await entered(asked);
      asked.offer(offerSdp(9), { resume: scenario.wanted });
      await asked.waitFor(() => asked.of('jarvis.live.refused').length === 1, 'the refusal');
      await quiet();
      expect(asked.of('jarvis.live.refused')).toEqual([refusal]);
      expect(asked.of('jarvis.live.ready')).toEqual([]);
      expect(asked.closedWith()).toBeUndefined();
      expect(asked.state()).toBe('entry');
      expect(counts(harness)).toEqual(before);
      expect(harness.stopLinks.map(link => link.closes)).toEqual(linksBefore);
      if (scenario.live) {
        expect(scenario.live.of('jarvis.live.ended')).toEqual([]);
        expect(scenario.live.closedWith()).toBeUndefined();
        expect(scenario.live.state()).toBe('live');
      }
      if (scenario.kept) {
        // The refusal took nothing from the real owner: the conversation is still there to return to.
        const owner = harness.device({ token: scenario.kept.as, path: '/voice/live' });
        await returned(owner, scenario.kept.conversation, 3);
        expect(owner.binding()).toMatchObject({ jarvisSessionId: scenario.kept.conversation });
        expect(harness.store.created).toHaveLength(1);
        expect(harness.store.ended).toEqual([]);
      }
    });
  });

  it.each(['0', '01', '1.5', 'abc', ' 1', '-1', '', '12345678901234567890', 7, null, { id: '1' }])('an offer that names %j as its conversation is invalid and ends the entry with nothing created', async value => {
    const harness = await startHarness();
    const device = harness.device();
    await entered(device);
    device.sendRaw(JSON.stringify({ type: 'jarvis.live.offer', sdp: offerSdp(1), jarvisSessionId: value }));
    await closed(device);
    expect(device.closedWith()).toEqual({ code: 1008, reason: 'Invalid live event' });
    expect(device.of('jarvis.live.ready')).toEqual([]);
    expect(counts(harness)).toEqual([0, 0, 0, 0]);
  });

  it('a later offer on a live call may name only that call\'s own conversation', async () => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    device.offer(offerSdp(2), { resume: call.jarvisSessionId });
    await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the second epoch of the same grant');
    expect(device.binding()).toMatchObject({ jarvisSessionId: call.jarvisSessionId, grantId: call.grantId, epoch: 2 });

    device.offer(offerSdp(3), { resume: '99' });
    await closed(device);
    expect(device.closedWith()).toEqual({ code: 1008, reason: 'Invalid live event' });
    expect(harness.store.created).toHaveLength(1);
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
  });

  it('a return offer is judged like any other: video is refused, nothing is created, and a corrected offer returns to the same conversation', async () => {
    const harness = await startHarness();
    const first = harness.device();
    const call = await enter(harness, first);
    await lose(harness, first);

    const second = harness.device();
    await entered(second);
    second.offer(offerSdp(2, ['audio', 'video', 'application']), { resume: call.jarvisSessionId });
    await second.waitFor(() => second.of('jarvis.live.refused').length === 1, 'the refusal');
    expect(second.of('jarvis.live.refused')[0]).toEqual({ type: 'jarvis.live.refused', status: 'denied', reason: 'video_not_permitted' });
    expect(harness.service.creates).toHaveLength(1);
    expect(harness.store.ended).toEqual([]);

    second.offer(offerSdp(3), { resume: call.jarvisSessionId });
    await second.waitFor(() => second.state() === 'live', 'ready after a corrected offer');
    expect(second.binding()).toMatchObject({ jarvisSessionId: call.jarvisSessionId });
    expect(second.of('jarvis.live.ready')[0]).toMatchObject({ video: false });
    expect(harness.store.created).toHaveLength(1);
    expect(harness.service.creates).toHaveLength(2);
  });

  it('a socket lost again, even before the return was answered, leaves the conversation to return to, still created once', async () => {
    const harness = await startHarness();
    const first = harness.device();
    const call = await enter(harness, first);
    await lose(harness, first);

    const held = harness.service.holdNextCreate();
    harness.gates.push(held);
    const second = harness.device();
    await entered(second);
    second.offer(offerSdp(2), { resume: call.jarvisSessionId });
    await until(() => harness.binds.length === 2, 'the grant of the return to be minted');
    await lose(harness, second);
    held.release();
    await until(() => harness.service.sessionIds().length === 2, 'the late Foundry session');
    const late = harness.sid();
    await until(() => harness.closes(late) === 1, 'the closer\'s session.close');
    harness.service.closeSession(late, 'close_requested');
    await until(() => harness.logged('voice.live_entry.orphan_closed') === 1, 'the orphan close to be confirmed');
    await quiet();
    expect(harness.store.ended).toEqual([]);

    const third = harness.device();
    await returned(third, call.jarvisSessionId, 3);
    expect(third.binding()).toMatchObject({ jarvisSessionId: call.jarvisSessionId });
    await lose(harness, third);
    const fourth = harness.device();
    await returned(fourth, call.jarvisSessionId, 4);
    expect(fourth.binding()).toMatchObject({ jarvisSessionId: call.jarvisSessionId });
    expect(harness.store.created).toHaveLength(1);
    expect(harness.store.ended).toEqual([]);
    fourth.end();
    await closed(fourth);
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
    expect(harness.store.ended).toEqual([{ id: call.jarvisSessionId, usage: { allowWallClockFallback: false } }]);
  });

  it('a socket lost before the client learned the conversation ends it: there was nothing to return to', async () => {
    const harness = await startHarness();
    const held = harness.service.holdNextCreate();
    harness.gates.push(held);
    const device = harness.device();
    await entered(device);
    device.offer(offerSdp(1));
    await until(() => harness.binds.length === 1, 'the grant to be minted');
    await lose(harness, device);
    held.release();
    await until(() => harness.service.sessionIds().length === 1, 'the late Foundry session');
    const late = harness.sid();
    await until(() => harness.closes(late) === 1, 'the closer\'s session.close');
    harness.service.closeSession(late, 'close_requested');
    await until(() => harness.logged('voice.live_entry.orphan_closed') === 1, 'the orphan close to be confirmed');
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
    expect(harness.store.ended).toEqual([{ id: '1', usage: { allowWallClockFallback: false } }]);

    const again = harness.device();
    await entered(again);
    again.offer(offerSdp(2), { resume: '1' });
    await again.waitFor(() => again.of('jarvis.live.refused').length === 1, 'the refusal');
    expect(again.of('jarvis.live.refused')).toEqual([refusal]);
    expect(harness.store.created).toHaveLength(1);
  });

  it('a new call is Dan\'s choice of a new conversation, not a return: the held press sent on it is rejected as a conflict and the first message stays the only one', async () => {
    const harness = await startHarness();
    const first = harness.device();
    await enter(harness, first);
    await typedReady(first);
    first.sendTyped(words);
    await first.waitFor(() => first.typed.view().saved.length === 1, 'the saved receipt');
    await until(() => harness.started.length === 1, 'the work turn');
    await lose(harness, first);

    const second = harness.device();
    const secondCall = await enter(harness, second, 2);
    expect(secondCall.jarvisSessionId).toBe('2');
    expect(harness.store.ended).toEqual([{ id: '1', usage: { allowWallClockFallback: false } }]);
    await typedReady(second);
    second.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: words }));
    await second.waitFor(() => second.of(`${TYPED}.receipt`).length === 1, 'the refusal');
    expect(second.of(`${TYPED}.receipt`)[0]).toEqual({ type: `${TYPED}.receipt`, clientMessageId: typedId(1), status: 'rejected', reason: 'conflict' });
    expect(second.closedWith()).toBeUndefined();
    expect(harness.logs.filter(line => line.includes('"msg":"voice.live_entry.typed_refused"') && line.includes('"reason":"conversation"'))).toHaveLength(1);
    expect(harness.store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    expect(harness.started).toHaveLength(1);
  });

  it.each(['socket', 'session'])('a conversation left open by a lost %s is ended when the service stops: it is no connection\'s to keep', async how => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    if (how === 'socket') await lose(harness, device);
    else {
      harness.service.closeSession(call.sessionId, 'connection_lost');
      await device.waitFor(() => device.state() === 'between', 'the epoch to end');
      await until(() => {
        if (device.closedWith()) return true;
        harness.clock.advance(PROPOSED_LIVE_BOUNDS.reofferMs);
        return false;
      }, 'session_lost');
    }
    expect(harness.store.ended).toEqual([]);
    await harness.app.close();
    expect(harness.store.ended).toEqual([{ id: call.jarvisSessionId, usage: { allowWallClockFallback: false } }]);
  });

  it.each([
    ['a return whose provider session cannot be created', 'return', 'create'],
    ['a reconnect on the same socket whose provider session cannot be created', 'reconnect', 'create'],
    ['a return whose provider session cannot be attached', 'return', 'attach'],
  ] as const)('keeps the conversation after %s, closes what it opened, and the next offer returns to it', async (_name, how, fault) => {
    const harness = await startHarness();
    const first = harness.device();
    const call = await enter(harness, first);
    let asking = first;
    if (how === 'return') {
      await lose(harness, first);
      asking = harness.device();
      await entered(asking);
    }
    if (fault === 'create') harness.service.failNextCreate({ status: 503 });
    else harness.service.failNextAttach(503);
    asking.offer(offerSdp(2), { resume: call.jarvisSessionId });
    await closed(asking);
    expect(asking.of('jarvis.live.refused')).toEqual([expect.objectContaining({ status: 'fallback' })]);
    expect(asking.of('jarvis.live.ended')).toEqual([]);
    await until(() => harness.closes(call.sessionId) === 1, 'the first provider session to be told to close');
    if (fault === 'attach') {
      const orphan = harness.sid();
      expect(orphan).not.toBe(call.sessionId);
      await until(() => {
        if (harness.closes(orphan) === 1) return true;
        harness.clock.advance(250);
        return false;
      }, 'the closer\'s session.close');
      harness.service.closeSession(orphan, 'close_requested');
      await until(() => harness.logged('voice.live_entry.orphan_closed') === 1, 'the orphan close to be confirmed');
    }
    await quiet();
    expect(harness.store.ended).toEqual([]);

    const again = harness.device();
    await returned(again, call.jarvisSessionId, 3);
    expect(again.binding()).toMatchObject({ jarvisSessionId: call.jarvisSessionId });
    expect(again.binding()!.grantId).not.toBe(call.grantId);
    expect(harness.store.created).toHaveLength(1);
    expect(harness.started).toEqual([]);
    again.end();
    await closed(again);
    await until(() => harness.store.ended.length === 1, 'the conversation to end');
    expect(harness.store.ended).toEqual([{ id: call.jarvisSessionId, usage: { allowWallClockFallback: false } }]);
  });

  it.each(['End', 'a hang-up the ended session refuses'])('%s while the host waits for a new offer is Dan ending the call: the conversation is not kept', async how => {
    const harness = await startHarness();
    const device = harness.device();
    const call = await enter(harness, device);
    harness.service.closeSession(call.sessionId, 'connection_lost');
    await device.waitFor(() => device.state() === 'between', 'the epoch to end');
    if (how === 'End') device.end();
    else {
      const sent = device.control('jarvis.live.hangup', {});
      await device.waitFor(() => device.results.has(sent), 'the refusal of the hang-up');
      expect(device.results.get(sent)).toMatchObject({ result: { status: 'rejected', reason: 'not_live' } });
      await until(() => {
        if (device.closedWith()) return true;
        harness.clock.advance(PROPOSED_LIVE_BOUNDS.reofferMs);
        return false;
      }, 'session_lost');
    }
    await closed(device);
    await until(() => harness.store.ended.length === 1, 'the conversation to end');

    const again = harness.device();
    await entered(again);
    again.offer(offerSdp(2), { resume: call.jarvisSessionId });
    await again.waitFor(() => again.of('jarvis.live.refused').length === 1, 'the refusal');
    expect(again.of('jarvis.live.refused')).toEqual([refusal]);
    expect(harness.store.created).toHaveLength(1);
  });

  it('End while a return is still being answered ends the conversation, and the late provider session is closed', async () => {
    const harness = await startHarness();
    const first = harness.device();
    const call = await enter(harness, first);
    await lose(harness, first);

    const held = harness.service.holdNextCreate();
    harness.gates.push(held);
    const second = harness.device();
    await entered(second);
    second.offer(offerSdp(2), { resume: call.jarvisSessionId });
    await until(() => harness.binds.length === 2, 'the grant of the return to be minted');
    second.end();
    await closed(second);
    held.release();
    await until(() => harness.service.sessionIds().length === 2, 'the late Foundry session');
    const late = harness.sid();
    await until(() => harness.closes(late) === 1, 'the closer\'s session.close');
    harness.service.closeSession(late, 'close_requested');
    await until(() => harness.store.ended.length === 1, 'the conversation to end');

    const third = harness.device();
    await entered(third);
    third.offer(offerSdp(3), { resume: call.jarvisSessionId });
    await third.waitFor(() => third.of('jarvis.live.refused').length === 1, 'the refusal');
    expect(third.of('jarvis.live.refused')).toEqual([refusal]);
  });

  // The line a lost connection leaves under Dan's words for work it cut off (#2910).
  const lines = (harness: Harness) => harness.store.messages.filter(message => message.role === 'jarvis');
  const running = async (harness: Harness, words = 'Book the table.') => {
    const device = at(harness, iphoneToken);
    const call = await enter(harness, device);
    await typedReady(device);
    device.sendTyped(words);
    await until(() => harness.started.length === 1, 'the typed turn');
    return { device, call };
  };
  /** The words a typed line answers: the SQL store keys a typed answer by its press. */
  const askedBy = (harness: Harness, line: { readonly sourceItemId?: string }) =>
    harness.store.messages.find(message => line.sourceItemId === typedAnswerSourceItemId(message.id))?.text;

  it('tells a typed request a lost socket cut off once, under his words; a queued one keeps its unsent mark and nothing runs again', async () => {
    const harness = await startHarness({ cancelEndsTurn: false });
    const { device, call } = await running(harness);
    device.sendTyped('And tell me the time.');
    await until(() => harness.store.messages.filter(message => message.role === 'dan').length === 2, 'the queued press');
    await lose(harness, device);
    await until(() => lines(harness).length === 1, 'the line');
    expect(lines(harness)[0]).toMatchObject({ text: LIVE_INTERRUPTED_STARTED, sessionId: call.jarvisSessionId });
    expect(askedBy(harness, lines(harness)[0]!)).toBe('Book the table.');
    await until(() => harness.store.marks.length === 1, 'the queued press marked unsent');

    // The late result of the cut turn is not stored, and returning runs nothing.
    harness.held.get(harness.started[0]!.callId)!('Booked.');
    const back = at(harness, iphoneToken);
    await returned(back, call.jarvisSessionId);
    await lose(harness, back);
    await quiet();
    expect(lines(harness)).toHaveLength(1);
    expect(harness.started).toHaveLength(1);
    expect(harness.store.ended).toEqual([]);
  });

  it('tells a request cut off when the return window passed and the provider then refused a reconnect', async () => {
    const harness = await startHarness();
    const { device, call } = await running(harness);
    harness.service.closeSession(call.sessionId, 'connection_lost');
    await device.waitFor(() => device.state() === 'between', 'the epoch to end');
    harness.service.failNextCreate({ status: 503 });
    device.offer(offerSdp(2), { resume: call.jarvisSessionId });
    await closed(device);
    await until(() => lines(harness).length === 1, 'the line');
    expect(lines(harness)[0]).toMatchObject({ text: LIVE_INTERRUPTED_STARTED, sessionId: call.jarvisSessionId });
    await quiet();
    expect(lines(harness)).toHaveLength(1);
  });

  it('says a spoken request the lost session never handed on was not started', async () => {
    const harness = await startHarness({ spokenRequests: true });
    const device = harness.device();
    const call = await enter(harness, device);
    const write = harness.holdSpokenWrite();
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await write.reached;
    harness.service.closeSession(call.sessionId, 'connection_lost');
    await device.waitFor(() => device.state() === 'between', 'the epoch to end');
    write.release();
    await until(() => lines(harness).length === 1, 'the line');
    expect(lines(harness)[0]).toMatchObject({ text: LIVE_INTERRUPTED_NOT_STARTED, sessionId: call.jarvisSessionId });
    expect(harness.started).toEqual([]);
    device.end();
    await closed(device);
    await quiet();
    expect(lines(harness)).toHaveLength(1);
  });

  it('tells a kept spoken result that reached no session once, and not again when the call then ends', async () => {
    const harness = await startHarness({ spokenRequests: true });
    const device = harness.device();
    const call = await enter(harness, device);
    harness.voiceAsk(call.sessionId, 'delegation-1', 'call-1');
    await until(() => harness.started.length === 1, 'the provider turn');
    harness.service.closeSession(call.sessionId, 'connection_lost');
    await device.waitFor(() => device.state() === 'between', 'the epoch to end');
    harness.held.get('call-1')!('Your next meeting is at ten.');
    await until(() => {
      if (device.of('jarvis.live.ended').length === 1) return true;
      harness.clock.advance(PROPOSED_LIVE_BOUNDS.reofferMs);
      return false;
    }, 'session_lost');
    await quiet();
    expect(lines(harness)).toEqual([expect.objectContaining({ text: LIVE_INTERRUPTED_STARTED })]);
  });

  it.each(['an answer already saved', 'a Stop', 'End', 'an idle drop'] as const)('says nothing after %s', async how => {
    const harness = await startHarness();
    const device = at(harness, iphoneToken);
    await enter(harness, device);
    await typedReady(device);
    let answers = 0;
    if (how !== 'an idle drop') {
      device.sendTyped('Book the table.');
      await until(() => harness.started.length === 1, 'the typed turn');
    }
    if (how === 'an answer already saved') {
      // The write is still on its way when the socket goes; it lands and stays the one reply.
      const gate = harness.store.gateNextAnswer();
      harness.gates.push(gate);
      harness.held.get(harness.started[0]!.callId)!('Booked.');
      await gate.reached;
      await lose(harness, device);
      gate.release();
      answers = 1;
    } else if (how === 'a Stop') {
      const stop = device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
      await device.waitFor(() => device.results.has(stop), 'the Stop');
      await lose(harness, device);
    } else if (how === 'End') {
      device.end();
      await closed(device);
    } else await lose(harness, device);
    await quiet(200);
    expect(lines(harness).map(line => line.text)).toEqual(answers ? ['Booked.'] : []);
  });
});

describe('Live entry: the ordinary Realtime route is neither read nor changed', () => {
  it('keeps /voice open and quiet while Live is entered and ended, and Live never ends the Realtime conversation', async () => {
    const harness = await startHarness({ voice: true });
    const realtime = new WebSocket(`ws://127.0.0.1:${harness.port}/voice`, [VOICE_SUBPROTOCOL, `jarvis.auth.${ENTRA}`]);
    const received: Frame[] = [];
    realtime.on('message', data => { received.push(JSON.parse(data.toString()) as Frame); });
    cleanups.push(() => { realtime.terminate(); });
    await until(() => received.some(frame => frame.type === 'jarvis.session.ready'), 'the Realtime session to be ready');
    expect(harness.store.created).toHaveLength(1);

    const device = harness.device();
    const call = await enter(harness, device);
    expect(call.jarvisSessionId).toBe('2');
    device.end();
    await closed(device);
    await until(() => harness.store.ended.length === 1, 'the Live conversation to end');
    await quiet();

    expect(realtime.readyState).toBe(WebSocket.OPEN);
    expect(harness.store.ended).toEqual([{ id: '2', usage: { allowWallClockFallback: false } }]);
    expect(received.filter(frame => String(frame.type).startsWith('jarvis.live.'))).toEqual([]);
    // Live reached only the fake Foundry; the ordinary Realtime upstream saw no Live session or deployment.
    expect(harness.upstreamSessions).toHaveLength(1);
    expect(harness.service.creates).toHaveLength(1);
    expect(harness.service.creates[0]!.session.model).toBe('gpt-live-1.2');
  });
});

describe('Live entry: ONE authenticated call through the trial entry, the app\'s own wiring and the real shared executor', () => {
  it('is configured only by both deployments together, with a project, and never as the production Realtime deployment', () => {
    const base = { STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net', FOUNDRY_PROJECT_ENDPOINT: 'https://acct.services.ai.azure.com/api/projects/jarvis' };
    expect(loadConfig(base).liveTrial).toBeUndefined();
    expect(loadConfig({ ...base, JARVIS_LIVE_TRIAL_DEPLOYMENT: 'gpt-live-1.2', JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT: 'backend-1' }).liveTrial).toEqual({ deployment: 'gpt-live-1.2', backendDeployment: 'backend-1' });
    expect(() => loadConfig({ ...base, JARVIS_LIVE_TRIAL_DEPLOYMENT: 'gpt-live-1.2' })).toThrow(/together/u);
    expect(() => loadConfig({ ...base, JARVIS_LIVE_TRIAL_DEPLOYMENT: GPT_REALTIME_DEPLOYMENT, JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT: 'backend-1' })).toThrow(/deployment name/u);
    expect(() => loadConfig({ STATIC_WEB_APP_ORIGIN: base.STATIC_WEB_APP_ORIGIN, JARVIS_LIVE_TRIAL_DEPLOYMENT: 'gpt-live-1.2', JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT: 'backend-1' })).toThrow(/FOUNDRY_PROJECT_ENDPOINT/u);
  });

  it('derives the Foundry account host from the project endpoint the Realtime connector already validates, and refuses any other', () => {
    expect(liveTrialBaseUrl('https://acct.services.ai.azure.com/api/projects/jarvis')).toBe('https://acct.openai.azure.com');
    expect(() => liveTrialBaseUrl('https://example.com/api/projects/jarvis')).toThrow(TypeError);
  });

  it('adds no route when PI is not set up, so a client stays on /voice', async () => {
    const { auth, ownerSessions } = createAuth();
    const app = buildApp(config, createLogger({ logLevel: 'silent' }), {
      auth,
      ownerSessions,
      conversationStore: createFakeStore().store,
      modules: [createLiveTrialModule({
        trial: { deployment: 'gpt-live-1.2', backendDeployment: 'fake-backend-deployment' },
        ports: createLiveFoundryTrialPorts({ baseUrl: 'http://127.0.0.1:1', credential: () => ({ [FAKE_API_KEY_HEADER]: FAKE_API_KEY }) }),
      })],
    });
    cleanups.push(() => app.close());
    expect((await app.inject({ method: 'GET', url: '/voice/live?scope=iphone', headers: { authorization: `Bearer ${iphoneToken}` } })).statusCode).toBe(404);
  });

  /** A connected Windows desktop on the app's own workspace channel, which acknowledges each command as the client does. */
  function connectWindowsApp(app: ReturnType<typeof buildApp>, options: { readonly commands: Array<Record<string, unknown>>; readonly shared?: SharedWindowsTab; readonly pcFrames?: DesktopPcFrame[] }) {
    const lease = randomUUID();
    const connection: { sessionId: string } = app.workspaceCommands.connect(ownerId, (event, data) => {
      if (event === 'workspace-command' && 'command' in data) {
        options.commands.push(data.command as unknown as Record<string, unknown>);
        setImmediate(() => app.workspaceCommands.acknowledge(ownerId, connection.sessionId, data.command.commandId, true));
      }
      return true;
    }, false, lease);
    const pcFrames = options.pcFrames;
    if (pcFrames) {
      // The same app is Dan's PC.
      app.workspaceCommands.desktopPc.connect(ownerId, connection.sessionId, frame => {
        pcFrames.push(frame);
        if (frame.event === 'pc-command') setImmediate(() => app.workspaceCommands.desktopPc.receipt(ownerId, connection.sessionId, frame.data.id, { type: 'result', result: { opened: true } }));
        return true;
      }, lease);
      app.workspaceCommands.desktopPc.updateStatus(ownerId, connection.sessionId, { controlPaused: false, wakeWord: false, capabilities: ['apps', 'chrome'] });
    }
    const shared = options.shared;
    app.workspaceCommands.updateSnapshot(ownerId, connection.sessionId, {
      device: { kind: 'desktop' }, windows: shared ? [shared.tabId, shared.otherTabId].filter(Boolean).map(viewId => ({ viewId, title: 'News', state: 'open' })) : [],
      contextPanelOpen: false, view: { page: 'home' },
    } as never, lease);
    if (!shared) return { lease, context: { windowsOrigin: { sessionId: connection.sessionId, surface: 'desktop' } } };
    // The app's browser channel: each frame gets the receipt the client would send.
    app.workspaceCommands.windowsBrowser.connect(ownerId, connection.sessionId, frame => {
      if (frame.kind === 'cancel') return true;
      shared.frames.push(frame);
      setImmediate(() => app.workspaceCommands.windowsBrowser.receipt(ownerId, connection.sessionId, frame.id, frame.tabId, true,
        { acted: true, action: 'scroll', scrollState: frame.kind === 'act' && frame.input.mode === 'stop' ? 'stopped' : 'running' }));
      return true;
    });
    const origin: WindowsTurnOrigin = { ownerId, clientId: lease, surface: 'browser', tabId: shared.tabId, grant: shared.grant };
    return {
      lease,
      context: { windowsOrigin: { sessionId: connection.sessionId, surface: 'browser', tabId: shared.tabId }, windowsTabGrant: shared.grant },
      /** A continuous scroll on the shared tab, started as `browser_do` starts it. */
      scroll: async () => {
        app.workspaceCommands.recordWindowsBrowserSnapshot(origin, shared.tabId, { supportsContinuousScroll: true, snapshotId: 'snap-scroll', url: 'https://www.dr.dk/' });
        await app.workspaceCommands.requestWindowsBrowser(origin, {
          kind: 'act', tabId: shared.tabId,
          input: { tabId: shared.tabId, snapshotId: 'snap-scroll', elementIndex: 0, action: 'scroll', direction: 'down', mode: 'continuous' },
        }, new AbortController().signal);
      },
    };
  }

  interface SharedWindowsTab {
    readonly tabId: string;
    readonly grant: string;
    /** Every frame the browser channel received. */
    readonly frames: WindowsBrowserFrame[];
    /** Another open tab of the same app that Dan has not shared. */
    readonly otherTabId?: string;
  }

  /** The app's own wiring for one authenticated iPhone call: the real executor over the real PI turns, a simulated provider and a fake Foundry. */
  async function startTrialCall(options: {
    readonly proactiveRead?: (owner: string) => Promise<string | undefined>;
    readonly usageStore?: UsageStore;
    /** What the app's Settings store holds, read at each new call; left out, the app has no store. */
    readonly settingsStore?: SettingsStore;
    /** Collects the app's own log lines (otherwise the log is silent). */
    readonly logs?: string[];
    /** The iPhone offers a video section and starts sharing its camera on the offer. */
    readonly shareCamera?: boolean;
    /** Frame upload and captioning as the app wires them; the offer starts sharing the screen. */
    readonly screen?: { readonly module: ReturnType<typeof createScreenVisionModule>; readonly vision: VoiceFrameCaptioner };
    /** The offer keeps a video section with nothing shared, as the Windows app does before Dan picks screen or camera. */
    readonly reserveVideo?: boolean;
    /** Registers the PC app tools, so a spoken Windows command can reach Dan's PC. */
    readonly pcTools?: Parameters<typeof createPcModule>[0];
    /** Home as the app has it, and the card the iPhone's offer names. */
    readonly briefing?: { readonly port: LiveHomeBriefingPort; readonly ref: unknown };
    /** The device the call is from; the iPhone unless set. */
    readonly scope?: 'iphone' | 'windows';
    readonly modelCatalogue?: NonNullable<Parameters<typeof buildApp>[2]>['modelCatalogue'];
    readonly backendDeployment?: string;
    /** A connected Windows app that the Windows offer names (its desktop, or the shared tab); it receives and acknowledges each command. */
    readonly windowsApp?: { readonly commands: Array<Record<string, unknown>>; readonly shared?: SharedWindowsTab; readonly pcFrames?: DesktopPcFrame[] };
    /** Runs once the Windows app is connected and before the call is dialled. */
    readonly beforeDial?: (app: ReturnType<typeof buildApp>, lease: string) => void;
    readonly reflexClassifier?: ReflexClassifier;
    /** Signs PI in to the tool route and adds the core and PC tools. */
    readonly piAuth?: ReturnType<typeof createPiAuth>;
    readonly firstMessageId?: number;
  } = {}) {
    const service = await startFakeFoundry();
    const store = createFakeStore(options.firstMessageId);
    if (options.screen) store.store.getSession = async id => ({ id, endedAt: null }) as ConversationSession;
    const provider = simulatedProvider();
    const { auth, ownerSessions } = createAuth();
    const { logs } = options;
    const clock = manualClock();
    const app = buildApp(config, logs
      ? createLogger({ logLevel: 'info' }, undefined, new Writable({ write(chunk: Buffer, _encoding, done) { logs.push(chunk.toString()); done(); } }))
      : createLogger({ logLevel: 'silent' }), {
      auth,
      ownerSessions,
      conversationStore: store.store,
      piAgent: provider.agent as never,
      ...(options.proactiveRead ? { proactiveConversationContext: { read: options.proactiveRead } as never } : {}),
      ...(options.usageStore ? { usageStore: options.usageStore } : {}),
      ...(options.settingsStore ? { settingsStore: options.settingsStore } : {}),
      ...(options.modelCatalogue ? { modelCatalogue: options.modelCatalogue } : {}),
      ...(options.reflexClassifier ? { reflexClassifier: options.reflexClassifier } : {}),
      // A device action is audited before it is sent, as in production.
      ...(options.windowsApp ? { toolCallStore: { record: async () => undefined } as never } : {}),
      ...(options.piAuth ? { piAuth: options.piAuth } : {}),
      modules: [
        ...(options.piAuth ? [coreModule, createPcModule(options.pcTools)] : []),
        ...(options.pcTools && !options.piAuth ? [createPcModule(options.pcTools)] : []),
        // The app's own workspace and browser tools, as production registers them, so a Windows call's fast path has its targets.
        ...(options.windowsApp && !options.piAuth ? [{ id: 'workspace-test', tools: [workspaceCommandTool], registerRoutes: async () => {} }] : []),
        ...(options.windowsApp ? [
          createBrowserAgentModule(createBrowserAgent(
            { decide: async () => ({ operation: 'done' as const, confidence: 1 }) },
            { generateText: async () => null, verifyCompletion: async () => ({ status: 'complete' as const }) },
          )),
        ] : []),
        createLiveTrialModule({
          trial: { deployment: 'gpt-live-1.2', backendDeployment: options.backendDeployment ?? 'fake-backend-deployment' },
          ports: createLiveFoundryTrialPorts({ baseUrl: service.baseUrl, credential: () => ({ [FAKE_API_KEY_HEADER]: FAKE_API_KEY }) }),
          clock,
          ...(options.screen ? { vision: options.screen.vision } : {}),
        }),
        ...(options.screen ? [options.screen.module] : []),
        ...(options.settingsStore ? [{ id: 'voice-settings', tools: [], registerRoutes: registerVoiceSettingsRoutes }] : []),
        // The real Usage route, so a recorded call is read back the way a client reads it.
        ...(options.usageStore ? [{ id: 'usage', tools: [], registerRoutes: registerUsageRoutes }] : []),
      ],
    });
    if (options.briefing) app.homeBriefing = options.briefing.port;
    await app.listen({ port: 0, host: '127.0.0.1' });
    const windows = options.windowsApp ? connectWindowsApp(app, options.windowsApp) : undefined;
    if (windows) options.beforeDial?.(app, windows.lease);
    // The authenticated device enters and the call is up: the real app minted the grant from the owner-session socket.
    const dial = async (answered = (asked: LiveDevice) => asked.state() === 'live') => {
      const device = connectLiveDevice({
        port: (app.server.address() as AddressInfo).port,
        path: `/voice/live?scope=${options.scope ?? 'iphone'}`,
        protocols: [VOICE_SUBPROTOCOL, `jarvis.auth.${options.scope === 'windows' ? windowsToken : iphoneToken}`],
        newId: (() => { let n = 0; return () => typedId(++n); })(),
        owner: ownerId,
      });
      cleanups.push(async () => { device.close(); });
      await device.waitFor(() => device.state() === 'entry', 'the entry frame');
      const share = options.screen ? 'screen' : options.shareCamera ? 'camera' : undefined;
      const offerContext = { ...(share ? { share } : {}), ...(options.reserveVideo ? { reserveVideo: true } : {}), ...(options.briefing ? { homeBriefingRef: options.briefing.ref } : {}), ...windows?.context };
      device.offer(share || options.reserveVideo ? offerSdp(1, ['audio', 'video', 'application']) : offerSdp(1), Object.keys(offerContext).length > 0 ? offerContext : undefined);
      await device.waitFor(() => answered(device), 'the answer to the offer');
      return device;
    };
    cleanups.push(async () => {
      await app.close();
      await service.stop();
    });

    const device = await dial();
    const sessionId = service.sessionIds().at(-1)!;
    await until(() => service.attached(sessionId), 'the sideband');
    return { app, service, store, provider, device, dial, sessionId, clock, windows, commentary: () => service.received(sessionId).filter(isVoiced) };
  }

  it('a call through the app\'s own wiring reaches GET /usage as one unconfirmed row with no provider id, then the provider\'s receipt confirms it', async () => {
    const rows = new Map<string, LiveCallRow>();
    const usageStore: UsageStore = {
      // The period filter of the SQL read: the host clock here starts at 0, as `performance.now()` does, and a row dated by it is outside every period.
      list: async (from, to) => {
        const liveUsage = summarizeLiveUsage([...rows.values()].filter(row => row.startedAt < to && (from === null || row.startedAt >= from)));
        return { entries: [], totalEntries: '0', ...(liveUsage ? { liveUsage } : {}) };
      },
      recordLiveCall: async observation => { rows.set(observation.providerSessionId, applyLiveObservation(rows.get(observation.providerSessionId), observation)); },
    };
    const before = Date.now();
    const { app, service, device, sessionId } = await startTrialCall({ usageStore });
    const report = async () => (await app.inject({ method: 'GET', url: '/usage?period=7d', headers: { authorization: `Bearer ${iphoneToken}` } })).json() as {
      liveUsage?: { calls: number; providerSeconds: number | null; unreportedCalls: number; unconfirmedCalls: number; mayStillBeCharging: boolean; cost: unknown; recent: Array<Record<string, unknown>> };
    };

    service.emit(sessionId, { type: 'session.usage.updated', usage: { seconds: 21 } });
    await until(() => rows.get(sessionId)?.providerSeconds === 21, 'the provider\'s seconds in the ledger');
    device.end();
    await until(() => rows.get(sessionId)?.endedAt != null, 'the ended call in the ledger');
    const open = await report();
    expect(open.liveUsage).toMatchObject({ calls: 1, providerSeconds: 21, unreportedCalls: 0, unconfirmedCalls: 1, mayStillBeCharging: true, cost: { status: 'unverified', usd: null, dkk: null } });
    expect(open.liveUsage!.recent).toHaveLength(1);
    expect(Date.parse(String(open.liveUsage!.recent[0]!.startedAt))).toBeGreaterThanOrEqual(before);

    service.closeSession(sessionId, 'close_requested', { seconds: 23 });
    await until(() => rows.get(sessionId)?.closure === 'confirmed', 'the receipt in the ledger');
    const confirmed = await report();
    expect(confirmed.liveUsage).toMatchObject({ calls: 1, providerSeconds: 23, unconfirmedCalls: 0, mayStillBeCharging: false });
    expect(JSON.stringify(confirmed)).not.toContain(sessionId);
  });

  it.each([
    ['keeps the picture it was sent with', 'kept'],
    ['loses the picture when its tab share is revoked while Jarvis waits for it', 'revoked while waiting'],
    ['loses the picture when its tab share is revoked while it is still queued', 'revoked while queued'],
    ['never reaches Jarvis after Stop, and frees the lane before its caption ends', 'stopped'],
  ] as const)('a typed Windows command %s', async (_name, when) => {
    const frameStore = new FrameStore();
    cleanups.push(async () => { frameStore.close(); });
    let describing = false;
    let finishCaption: () => void = () => undefined;
    const captionHeld = new Promise<void>(resolve => { finishCaption = resolve; });
    const screenVision = new ScreenVisionService(
      { describe: async () => { describing = true; await captionHeld; return { description: 'A red mug.', inputTokens: 1, outputTokens: 1 }; } },
      { reserveFrame: async () => 'reserved', recordTokens: async () => undefined, reserveImage: async () => 'reserved', recordImageTokens: async () => undefined } as unknown as ScreenFrameUsageStore,
    );
    const shared = { tabId: `web-${randomUUID()}`, grant: randomUUID(), frames: [] as WindowsBrowserFrame[] };
    const { app, provider, device } = await startTrialCall({
      scope: 'windows',
      windowsApp: { commands: [], shared },
      settingsStore: { read: async () => ({}), write: async () => undefined } as unknown as SettingsStore,
      screen: {
        module: createScreenVisionModule(screenVision, frameStore),
        vision: createVoiceFrameCaptioner({ frameStore, screenVision, readVisionSettings: async () => ({ model: 'gpt-6-luna', limitUsd: 2 }) }),
      },
    });
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    await device.waitFor(() => device.of('jarvis.live.share.bound').length === 1, 'the screen share');
    const screenNotes = vi.spyOn(app.workspaceCommands, 'windowsScreen');
    const image = (await sharp({ create: { width: 8, height: 8, channels: 3, background: '#123456' } }).jpeg().toBuffer()).toString('base64');
    const uploaded = await app.inject({
      method: 'POST', url: '/screen/frames', headers: { authorization: `Bearer ${windowsToken}` },
      payload: { sessionId: device.binding()!.jarvisSessionId, frame: image, turnId: typedId(2), mode: 'handle', liveShareId: device.of('jarvis.live.share.bound')[0]!.shareId },
    });
    expect(uploaded.statusCode).toBe(200);
    const { frameId, capturedAt } = uploaded.json() as { frameId: string; capturedAt: string };
    const send = async (n: number, text: string, visual?: Record<string, unknown>) => {
      const receipts = () => device.of(`${TYPED}.receipt`).filter(frame => frame.clientMessageId === typedId(n));
      device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(n), text, ...(visual ? { visual } : {}) }));
      await device.waitFor(() => receipts().length === 1, `the receipt of message ${n}`);
    };
    if (when === 'revoked while queued') {
      await send(1, 'What is next today?');
      await until(() => provider.runs.length === 1, 'the turn ahead');
    }

    await send(2, 'Scroll to what you see here.', { source: 'screen', turnId: typedId(2), frameId, capturedAt });
    await until(() => describing, 'the caption');
    await quiet();
    if (when === 'stopped') {
      const stop = device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
      await device.waitFor(() => device.results.has(stop), 'the stop result');
      await send(3, 'What is next today?');
      await until(() => provider.runs.length === 1, 'the next turn while the caption is still pending');
      finishCaption();
      await quiet();
      expect(provider.runs.map(run => [run.text, run.visualContext])).toEqual([['What is next today?', undefined]]);
      provider.runs[0]!.finish('Nothing.');
      return;
    }
    if (when !== 'kept') app.workspaceCommands.windowsBrowser.revokeGrant(shared.grant);
    finishCaption();
    if (when === 'revoked while queued') provider.runs[0]!.finish('Nothing.');
    const runs = when === 'revoked while queued' ? 2 : 1;
    await until(() => provider.runs.length === runs, 'the Jarvis turn');
    expect(provider.runs.at(-1)!.visualContext).toMatchObject({
      source: 'screen', turnId: typedId(2), description: when === 'kept' ? 'A red mug.' : UNAVAILABLE_DESCRIPTION,
    });
    // The tab Dan shared at Send is still the one the turn is about.
    if (when === 'kept') expect(screenNotes.mock.calls.at(-1)?.[0]).toMatchObject({ surface: 'browser', tabId: shared.tabId, grant: shared.grant });
    provider.runs.at(-1)!.finish('Done.');
    await quiet();
    expect(provider.runs).toHaveLength(runs);
    expect(shared.frames).toEqual([]);
  });

  it('a line lost after a typed press is saved, while the real executor has not dispatched it, records it as never dispatched and never asks PI', async () => {
    let release = () => {};
    const held = new Promise<undefined>(resolve => { release = () => resolve(undefined); });
    let reads = 0;
    const logs: string[] = [];
    const { store, provider, device } = await startTrialCall({ logs, proactiveRead: () => { reads += 1; return held; } });
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('What is next today?');
    await until(() => reads > 0 && device.typed.view().saved.length === 1, 'the turn waiting before dispatch');
    device.close();
    await until(() => logs.some(line => line.includes('"msg":"voice.live_entry.typed_undispatched"')), 'the record');
    release();
    await quiet();
    expect(store.marks).toHaveLength(1);
    const press = store.messages.find(message => message.submission !== undefined)!.submission!;
    expect((await store.store.readSubmission(press.owner, press.id))?.undispatched).toBe(true);
    expect(provider.runs).toEqual([]);
    expect(store.messages.map(message => message.role)).toEqual(['dan']);
  });

  it('a typed Send on a slow agenda lookup says PI’s note first, then stores and voices the one answer; the voiced note is its own History message', async () => {
    const { service, store, provider, device, sessionId, clock, commentary } = await startTrialCall();
    const say = (delta: string, at: number) =>
      service.emit(sessionId, { type: 'session.output_transcript.delta', delta, start_ms: at, end_ms: at + 800 });
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('What is on my agenda today?');
    await until(() => provider.runs.length === 1, 'the typed turn');
    provider.runs[0]!.announce('Checking your calendar.');
    await until(() => commentary().length === 1, 'the note written to Foundry while the lookup runs');
    expect(commentary()).toEqual([expect.objectContaining({ delegation_id: null, content: 'Checking your calendar.' })]);
    expect(store.messages.filter(message => message.role === 'jarvis')).toEqual([]);

    say('Checking your calendar.', 1_000);
    await quiet(200);
    provider.runs[0]!.finish('Your next meeting is at ten.');
    await until(() => commentary().length === 2, 'the answer written to Foundry');
    say('Your next meeting is at ten.', 8_000);
    await quiet(200);
    clock.advance(LIVE_SPEECH_QUIET_MS);
    await quiet(200);
    expect(commentary().map(frame => [frame.type, frame.content])).toEqual([
      ['session.commentary.append', 'Checking your calendar.'],
      ['session.thinking.append', liveTypedReplyAloud('What is on my agenda today?', 'Your next meeting is at ten.')],
    ]);
    expect(store.messages.map(message => `${message.role}/${message.model ?? '-'}: ${message.text}`)).toEqual([
      'dan/-: What is on my agenda today?',
      'jarvis/gpt-live-1.2: Checking your calendar.',
      'jarvis/-: Your next meeting is at ten.',
    ]);
    expect(device.of('jarvis.live.work.finished')).toEqual([expect.objectContaining({ callId: 'typed_1', outcome: 'answered' })]);
  });

  it('a greeting then typed "How are you?" and "?" each run PI once, are told to be said aloud once and leave one History reply; a delegation after that runs nothing', async () => {
    const { service, store, provider, device, sessionId, clock, commentary } = await startTrialCall();
    const say = (delta: string, at: number) =>
      service.emit(sessionId, { type: 'session.output_transcript.delta', delta, start_ms: at, end_ms: at + 800 });
    const settle = async () => { await quiet(200); clock.advance(LIVE_SPEECH_QUIET_MS); await quiet(200); };
    service.emit(sessionId, { type: 'session.input_transcript.delta', delta: 'Hello', start_ms: 1_000, end_ms: 1_800 });
    say('Hello Dan.', 2_000);
    await settle();

    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    const turns = [['How are you?', 'Doing well, thank you.'], ['?', 'Did you want to ask something else?']] as const;
    for (const [index, [asked, answer]] of turns.entries()) {
      device.sendTyped(asked);
      await until(() => provider.runs.length === index + 1, 'the typed turn');
      provider.runs[index]!.finish(answer);
      await until(() => commentary().length === index + 1, 'the answer written to Foundry');
      expect(commentary()[index]).toMatchObject({ type: 'session.thinking.append', delegation_id: null, content: liveTypedReplyAloud(asked, answer) });
      service.emit(sessionId, { type: 'session.thinking.appended', client_event_id: commentary()[index]!.event_id });
      say(answer, 8_000 * (index + 1));
      await settle();
    }

    // The model delegating on the quoted words gets no words of Dan's from them, so nothing runs a second time.
    service.emit(sessionId, { type: 'session.delegation.created', offset_ms: 30_000, delegation: { id: 'delegation-1', type: 'delegation', target: 'responses', response_id: 'resp_1' } });
    service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call-1', name: 'ask_jarvis', arguments: '{"request":"How are you?"}' } } });
    service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.completed' } });
    await until(() => service.received(sessionId).some(frame => frame.type === 'response.item.create'), 'the refusal handed back to the model');
    expect(JSON.stringify(service.received(sessionId))).toContain('typed_answer_only');
    expect(provider.runs.map(run => run.text)).toEqual(['How are you?', '?']);
    expect(commentary()).toHaveLength(2);
    expect(store.messages.map(message => `${message.role}/${message.model ?? '-'}: ${message.text}`)).toEqual([
      'dan/-: Hello',
      'jarvis/gpt-live-1.2: Hello Dan.',
      'dan/-: How are you?',
      'jarvis/-: Doing well, thank you.',
      'dan/-: ?',
      'jarvis/-: Did you want to ask something else?',
    ]);
  });

  it('a typed Send is answered once through the real executor, a second lookup is stopped by name and cancels only its own turn, and a spoken call without verified words is refused', async () => {
    const { service, store, provider, device, sessionId, commentary } = await startTrialCall();
    // Typed Send: stored by the app's store, run by the app's real executor over the real PI turns, answered once and found in History.
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('What is next today?');
    await until(() => provider.runs.length === 1, 'the typed turn on the real executor');
    expect(provider.runs[0]).toMatchObject({ messageId: '1', text: 'What is next today?' });
    provider.runs[0]!.finish('Your next meeting is at ten.');
    await until(() => commentary().length === 1, 'the answer written to Foundry');
    expect(store.messages.filter(message => message.role === 'jarvis')).toEqual([expect.objectContaining({ sourceItemId: 'typed-answer:1', text: 'Your next meeting is at ten.' })]);
    await device.waitFor(() => device.of('jarvis.live.work.finished').length === 1, 'the first completion on the device');
    expect(device.of('jarvis.live.work.finished')).toEqual([expect.objectContaining({ callId: 'typed_1', outcome: 'answered' })]);

    // A second lookup is held, then stopped by name: the executor's own cancel, keyed as the executor keys it, reaches only that turn.
    device.sendTyped('And after that?');
    await until(() => provider.runs.length === 2, 'the second typed turn');
    await device.waitFor(() => device.of('jarvis.live.work.started').length === 2, 'the second start on the device');
    const secondCallId = String(device.of('jarvis.live.work.started').at(-1)!.callId);
    expect(secondCallId).not.toBe('typed_1');
    expect(secondCallId).toBe('typed_' + provider.runs[1]!.messageId);
    const id = device.control('jarvis.live.stop', { target: { kind: 'retained_work', epoch: 1, callId: secondCallId } }, {});
    await device.waitFor(() => device.results.has(id), 'the stop result');
    expect(device.results.get(id)!.result).toMatchObject({ status: 'applied', stoppedCallIds: [secondCallId] });
    expect(provider.runs[1]!.aborted).toBe(true);
    expect(provider.runs[0]!.aborted).toBe(false);

    // A spoken `ask_jarvis` with no input transcript on the session has no verified words of Dan (G1): it is refused, nothing runs, and the model is told so.
    service.emit(sessionId, { type: 'session.delegation.created', delegation: { id: 'delegation-1', type: 'delegation', target: 'responses', response_id: 'resp_1' } });
    service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call-1', name: 'ask_jarvis', arguments: '{"request":"synthetic paraphrase"}' } } });
    service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.completed' } });
    await until(() => JSON.stringify(service.received(sessionId)).includes('transcription_unavailable'), 'the refusal handed back to the model');
    expect(provider.runs).toHaveLength(2);
    expect(device.closedWith()).toBeUndefined();
  });

  it('a spoken calendar question is answered from the provider\'s transcript of Dan, never the model\'s paraphrase, stored once and spoken once', async () => {
    const { service, store, provider, device, sessionId } = await startTrialCall();
    const outputs = () => service.received(sessionId).filter(frame => frame.type === 'response.item.create'
      && (frame.item as { type?: string }).type === 'function_call_output');

    // The model's own earlier speech, then Dan's words in fragments, then the delegation Foundry made for them (one session timeline, in ms).
    service.emit(sessionId, { type: 'session.output_transcript.delta', delta: 'Hello Dan.', start_ms: 0, end_ms: 1_500 });
    service.emit(sessionId, { type: 'session.input_transcript.delta', delta: 'What is on my ', start_ms: 2_000, end_ms: 2_600 });
    service.emit(sessionId, { type: 'session.input_transcript.delta', delta: 'calendar today?', start_ms: 2_600, end_ms: 3_400 });
    service.emit(sessionId, { type: 'session.delegation.created', offset_ms: 3_500, delegation: { id: 'delegation-1', type: 'delegation', target: 'responses', response_id: 'resp_1' } });
    service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call-1', name: 'ask_jarvis', arguments: '{"request":"the model\'s paraphrase"}' } } });
    service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.completed' } });

    await until(() => provider.runs.length === 1, 'the spoken turn on the real executor');
    expect(provider.runs[0]).toMatchObject({ messageId: '2', text: 'What is on my calendar today?' });
    expect(JSON.stringify(provider.runs)).not.toContain('paraphrase');
    // What the model had said before he asked is in History as its own speech, ahead of his question.
    expect(store.messages).toEqual([
      expect.objectContaining({ role: 'jarvis', text: 'Hello Dan.', model: 'gpt-live-1.2' }),
      expect.objectContaining({ role: 'dan', text: 'What is on my calendar today?', sourceItemId: expect.stringMatching(/^live-spoken:[0-9a-f]{64}$/u) }),
    ]);

    provider.runs[0]!.finish('You have two meetings today, the first at ten.');
    await until(() => outputs().length === 1, 'the answer handed back to the model');
    expect(outputs()[0]!.item).toMatchObject({ call_id: 'call-1' });
    expect(String((outputs()[0]!.item as { output: string }).output)).toContain('two meetings');
    expect(provider.runs).toHaveLength(1);
    expect(store.messages.filter(message => message.role === 'dan')).toHaveLength(1);
    // PI's answer is stored once, after Dan's words, as PI's own result, never marked interrupted.
    await until(() => store.messages.length === 3, 'PI\'s answer stored');
    expect(store.messages[2]).toEqual({
      id: '3',
      sessionId: store.messages[0]!.sessionId,
      role: 'jarvis',
      text: 'You have two meetings today, the first at ten.',
      model: 'pi',
      replyToTurnId: '2',
      sourceItemId: expect.stringMatching(/^live-answer:[0-9a-f]{64}$/u),
    });
    expect(device.closedWith()).toBeUndefined();
  });

  it('stores what Jarvis said about what Dan shares once, when it ends: partial and repeated fragments add nothing and no PI turn runs', async () => {
    const { service, store, provider, sessionId, clock } = await startTrialCall({ shareCamera: true });
    const say = (delta: string, start_ms: number, end_ms: number) =>
      service.emit(sessionId, { type: 'session.output_transcript.delta', delta, start_ms, end_ms });
    say('I can see a ', 1_000, 1_600);
    say('red mug ', 1_600, 2_200);
    say('red mug ', 1_600, 2_200);
    say('on the desk.', 2_200, 3_000);
    await quiet(200);
    // Still being said: there is no partial message.
    expect(store.messages).toEqual([]);
    clock.advance(LIVE_SPEECH_QUIET_MS);
    await until(() => store.messages.length === 1, 'the description stored');
    expect(store.messages[0]).toEqual({
      id: '1', sessionId: '1', role: 'jarvis', text: 'I can see a red mug on the desk.', model: 'gpt-live-1.2',
      sourceItemId: expect.stringMatching(/^live-speech:[0-9a-f]{64}$/u),
    });
    expect(provider.runs).toEqual([]);
  });

  it('stores a PI answer once: only speech that repeats it word for word is skipped, and filler, descriptions and a file row stay', async () => {
    const { service, store, provider, device, sessionId, clock, commentary } = await startTrialCall();
    const say = (delta: string, at: number) =>
      service.emit(sessionId, { type: 'session.output_transcript.delta', delta, start_ms: at, end_ms: at + 800 });
    const hear = (delta: string, at: number) =>
      service.emit(sessionId, { type: 'session.input_transcript.delta', delta, start_ms: at, end_ms: at + 800 });
    const lines = () => store.messages.map(message => `${message.role}/${message.model ?? '-'}: ${message.text}`);
    const settle = async () => { await quiet(200); clock.advance(LIVE_SPEECH_QUIET_MS); await quiet(200); };

    hear('What is on my calendar?', 1_000);
    service.emit(sessionId, { type: 'session.delegation.created', offset_ms: 1_900, delegation: { id: 'delegation-1', type: 'delegation', target: 'responses', response_id: 'resp_1' } });
    service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call-1', name: 'ask_jarvis', arguments: '{"request":"x"}' } } });
    service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.completed' } });
    await until(() => provider.runs.length === 1, 'the spoken turn');
    say('Let me check.', 2_000);
    await quiet(200);
    provider.runs[0]!.finish('Two meetings today. The first is the standup at nine.');
    await until(() => store.messages.length === 3, 'the filler and the answer stored');
    say('Right, here it is.', 3_000);
    await settle();
    say('I can see a red mug.', 8_000);
    await settle();
    say('Two meetings today.', 12_000);
    await settle();
    // A file he sends while the answer is being said: a row of his with no text.
    await store.store.addMessage({ sessionId: '1', role: 'dan', text: '', model: null, sourceItemId: 'file-row' });
    say('The first is the standup', 16_000);
    await settle();
    say('at nine.', 20_000);
    await settle();
    expect(lines()).toEqual([
      'dan/-: What is on my calendar?',
      'jarvis/gpt-live-1.2: Let me check.',
      'jarvis/pi: Two meetings today. The first is the standup at nine.',
      'jarvis/gpt-live-1.2: Right, here it is.',
      'jarvis/gpt-live-1.2: I can see a red mug.',
      'dan/-: ',
    ]);

    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('And tomorrow?');
    await until(() => provider.runs.length === 2, 'the typed turn');
    provider.runs[1]!.finish('Nothing tomorrow.');
    await until(() => commentary().length === 1, 'the answer written to Foundry');
    say('Nothing tomorrow.', 24_000);
    await settle();
    // The typed turn stores its own answer, so what Jarvis says of it adds nothing.
    expect(lines().slice(6)).toEqual(['dan/-: And tomorrow?', 'jarvis/-: Nothing tomorrow.']);

    hear('What is this?', 27_000);
    say('That is a mug.', 28_000);
    await settle();
    expect(lines().slice(8)).toEqual(['dan/-: What is this?', 'jarvis/gpt-live-1.2: That is a mug.']);
    expect(provider.runs).toHaveLength(2);
  });

  it('keeps a short reply to Dan\'s new question after it, even where it matches a PI answer just given', async () => {
    const { service, store, provider, sessionId, clock } = await startTrialCall({ shareCamera: true });
    const say = (delta: string, at: number) =>
      service.emit(sessionId, { type: 'session.output_transcript.delta', delta, start_ms: at, end_ms: at + 800 });
    const hear = (delta: string, at: number) =>
      service.emit(sessionId, { type: 'session.input_transcript.delta', delta, start_ms: at, end_ms: at + 800 });
    const settle = async () => { await quiet(200); clock.advance(LIVE_SPEECH_QUIET_MS); await quiet(200); };
    const ask = async (turn: number, words: string, answer: string, at: number) => {
      const delegation = `delegation-${turn}`;
      hear(words, at);
      service.emit(sessionId, { type: 'session.delegation.created', offset_ms: at + 900, delegation: { id: delegation, type: 'delegation', target: 'responses', response_id: `resp_${turn}` } });
      service.emit(sessionId, { type: 'response.event', delegation_id: delegation, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${turn}`, name: 'ask_jarvis', arguments: '{"request":"x"}' } } });
      service.emit(sessionId, { type: 'response.event', delegation_id: delegation, event: { type: 'response.completed' } });
      await until(() => provider.runs.length === turn, 'the spoken turn');
      provider.runs[turn - 1]!.finish(answer);
      await until(() => store.messages.some(message => message.model === 'pi' && message.text === answer), 'the answer stored');
    };

    await ask(1, 'Is the dentist booked?', 'Yes, it is on your calendar.', 1_000);
    say('The dentist is all set.', 4_000);
    await settle();
    hear('Is the door closed?', 9_000);
    say('Yes.', 10_000);
    await settle();
    await ask(2, 'And the light bill?', 'Your light bill reminder is on for Friday.', 20_000);
    say('Your light bill reminder is', 22_000);
    await settle();
    hear('Is the lamp on or off?', 27_000);
    say('On.', 28_000);
    await settle();
    expect(store.messages.map(message => `${message.role}/${message.model ?? '-'}: ${message.text}`)).toEqual([
      'dan/-: Is the dentist booked?',
      'jarvis/pi: Yes, it is on your calendar.',
      'jarvis/gpt-live-1.2: The dentist is all set.',
      'dan/-: Is the door closed?',
      'jarvis/gpt-live-1.2: Yes.',
      'dan/-: And the light bill?',
      'jarvis/pi: Your light bill reminder is on for Friday.',
      'dan/-: Is the lamp on or off?',
      'jarvis/gpt-live-1.2: On.',
    ]);
    expect(provider.runs).toHaveLength(2);
  });

  it('stores the sentence Dan is saying at End as one message, with the words that arrive after it', async () => {
    const { service, store, device, sessionId } = await startTrialCall();
    const hear = (delta: string, at: number) =>
      service.emit(sessionId, { type: 'session.input_transcript.delta', delta, start_ms: at, end_ms: at + 800 });
    hear('Remind me to ', 1_000);
    await quiet(200);
    device.end();
    await quiet(200);
    hear('call Mum.', 1_800);
    service.closeSession(sessionId, 'close_requested');
    await until(() => store.messages.length > 0, 'his words stored');
    await quiet(200);
    expect(store.messages.map(message => `${message.role}: ${message.text}`)).toEqual(['dan: Remind me to call Mum.']);
  });

  it('keeps what Jarvis was saying when the call ends, and takes nothing that arrives after', async () => {
    const { service, store, device, sessionId } = await startTrialCall();
    const addMessage = store.store.addMessage.bind(store.store);
    const inputs: Array<Parameters<typeof addMessage>[0]> = [];
    (store.store as { addMessage: typeof addMessage }).addMessage = async input => { inputs.push(input); return addMessage(input); };
    service.emit(sessionId, { type: 'session.output_transcript.delta', delta: 'The screen shows a build error', start_ms: 0, end_ms: 900 });
    await quiet(200);
    device.end();
    await until(() => store.messages.length === 1, 'the open speech stored');
    service.emit(sessionId, { type: 'session.output_transcript.delta', delta: ' on line ten.', start_ms: 900, end_ms: 1_500 });
    await quiet();
    expect(store.messages.map(message => message.text)).toEqual(['The screen shows a build error']);
    // The conversation may already be closed by then; the real store refuses the write without this.
    expect(inputs[0]).toMatchObject({ role: 'jarvis', allowEndedSession: true });
  });

  it('keeps two short exchanges with no tool in History: each side once, in order, and repeated words as said', async () => {
    const { service, store, provider, device, sessionId } = await startTrialCall();
    const emit = (side: 'input' | 'output', delta: string, at: number) =>
      service.emit(sessionId, { type: `session.${side}_transcript.delta`, delta, start_ms: at, end_ms: at + 800 });
    emit('input', 'Good ', 1_000);
    emit('input', 'morning.', 1_800);
    emit('output', 'Morning, Dan.', 3_000);
    emit('input', 'Thank you, ', 5_000);
    emit('input', 'thank you.', 5_800);
    emit('input', 'thank you.', 5_800); // the same fragment delivered twice
    emit('output', 'Any time.', 7_000);
    await quiet(200);
    device.end();
    await until(() => store.ended.length === 1, 'the conversation to end');
    await quiet(200);
    expect(store.messages.map(message => `${message.role}/${message.model ?? '-'}: ${message.text}`)).toEqual([
      'dan/-: Good morning.',
      'jarvis/gpt-live-1.2: Morning, Dan.',
      'dan/-: Thank you, thank you.',
      'jarvis/gpt-live-1.2: Any time.',
    ]);
    expect(provider.runs).toEqual([]);
  });

  it('stores a delegated request once, among ordinary talk and ahead of what Dan types after it', async () => {
    const { service, store, provider, device, sessionId, commentary } = await startTrialCall();
    const emit = (side: 'input' | 'output', delta: string, at: number) =>
      service.emit(sessionId, { type: `session.${side}_transcript.delta`, delta, start_ms: at, end_ms: at + 800 });
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    emit('input', 'Hello there.', 500);
    emit('output', 'Hi.', 2_000);
    emit('input', 'What is on ', 4_000);
    emit('input', 'my calendar?', 4_800);
    service.emit(sessionId, { type: 'session.delegation.created', offset_ms: 6_000, delegation: { id: 'delegation-1', type: 'delegation', target: 'responses', response_id: 'resp_1' } });
    emit('output', 'Let me check.', 6_100);
    service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call-1', name: 'ask_jarvis', arguments: '{"request":"x"}' } } });
    service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.completed' } });
    await until(() => provider.runs.length === 1, 'the spoken turn');
    provider.runs[0]!.finish('Nothing today.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    emit('input', 'Great, thanks.', 9_000);
    await quiet(200);
    device.sendTyped('And tomorrow?');
    await until(() => provider.runs.length === 2, 'the typed turn');
    provider.runs[1]!.finish('Also nothing.');
    await until(() => commentary().length === 1, 'the typed answer written to Foundry');
    device.end();
    await until(() => store.ended.length === 1, 'the conversation to end');
    await quiet(200);
    expect(store.messages.map(message => `${message.role}/${message.model ?? '-'}: ${message.text}`)).toEqual([
      'dan/-: Hello there.',
      'jarvis/gpt-live-1.2: Hi.',
      'dan/-: What is on my calendar?',
      'jarvis/gpt-live-1.2: Let me check.',
      'jarvis/pi: Nothing today.',
      'dan/-: Great, thanks.',
      'dan/-: And tomorrow?',
      'jarvis/-: Also nothing.',
    ]);
    // PI's turn and its stored answer are tied to the one stored copy of the request, with the words it was given.
    const request = store.messages.find(message => message.text === 'What is on my calendar?')!;
    expect(provider.runs[0]).toMatchObject({ messageId: request.id, text: request.text });
    expect(store.messages.find(message => message.model === 'pi')).toMatchObject({ replyToTurnId: request.id });
    expect(provider.runs).toHaveLength(2);
  });

  it('names for PI the saved message behind each earlier turn it quotes, typed and spoken, and keeps repeated words apart', async () => {
    const { service, store, provider, device, sessionId, commentary } = await startTrialCall();
    const speak = (n: number, at: number) => {
      service.emit(sessionId, { type: 'session.input_transcript.delta', delta: 'What is next today?', start_ms: at, end_ms: at + 800 });
      service.emit(sessionId, { type: 'session.delegation.created', offset_ms: at + 900, delegation: { id: `delegation-${n}`, type: 'delegation', target: 'responses', response_id: `resp_${n}` } });
      service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${n}`, name: 'ask_jarvis', arguments: '{"request":"x"}' } } });
      service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.completed' } });
    };
    const answer = async (run: number) => {
      await until(() => provider.runs.length === run + 1, 'the turn');
      provider.runs[run]!.finish('Your next meeting is at ten.');
    };
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('What is next today?');
    await answer(0);
    await until(() => commentary().length === 1, 'the typed answer');
    speak(1, 2_000);
    await answer(1);
    await until(() => store.messages.length === 4, 'the first spoken exchange stored');
    speak(2, 6_000);
    await answer(2);
    await until(() => store.messages.length === 6, 'the second spoken exchange stored');
    const saved = store.messages.map(message => message.id);

    device.sendTyped('And after that?');
    await until(() => provider.runs.length === 4, 'the follow-up');
    expect(provider.runs[3]!.earlierTurns).toBe(Array(3).fill('Dan: What is next today?\nJarvis: Your next meeting is at ten.').join('\n'));
    // Three exchanges with the same words are six messages, each named once.
    expect(provider.runs[3]!.earlierTurnIds).toEqual(saved);
    expect(new Set(saved).size).toBe(6);
    expect(saved).not.toContain(provider.runs[3]!.messageId);
  });

  it('waits for the earlier answer to be saved before it names the turns for PI\'s next one', async () => {
    const { service, store, provider, sessionId } = await startTrialCall();
    const speak = (n: number, words: string, at: number) => {
      service.emit(sessionId, { type: 'session.input_transcript.delta', delta: words, start_ms: at, end_ms: at + 800 });
      service.emit(sessionId, { type: 'session.delegation.created', offset_ms: at + 900, delegation: { id: `delegation-${n}`, type: 'delegation', target: 'responses', response_id: `resp_${n}` } });
      service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${n}`, name: 'ask_jarvis', arguments: '{"request":"x"}' } } });
      service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.completed' } });
    };
    const addMessage = store.store.addMessage.bind(store.store);
    let release: () => void = () => undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    (store.store as { addMessage: typeof addMessage }).addMessage = async input => {
      if (input.model === 'pi') await held;
      return addMessage(input);
    };
    speak(1, 'What is on my calendar?', 100);
    await until(() => provider.runs.length === 1, 'the first spoken turn');
    // His next question is delegated, and stored, while PI is still on the first.
    speak(2, 'And tomorrow?', 2_000);
    await until(() => store.messages.length === 2, 'both questions stored');
    provider.runs[0]!.finish('Two meetings today.');
    await quiet();
    expect(provider.runs).toHaveLength(1);
    release();
    await until(() => provider.runs.length === 2, 'the second spoken turn');
    const [first, , reply] = store.messages;
    expect(reply).toMatchObject({ model: 'pi', text: 'Two meetings today.' });
    expect(provider.runs[1]!.earlierTurns).toBe('Dan: What is on my calendar?\nJarvis: Two meetings today.');
    expect(provider.runs[1]!.earlierTurnIds).toEqual([first!.id, reply!.id]);
  });

  const speaker = (service: Awaited<ReturnType<typeof startFakeFoundry>>, sessionId: string) => {
    const fragment = (side: 'input' | 'output', delta: string, at: number) =>
      service.emit(sessionId, { type: `session.${side}_transcript.delta`, delta, start_ms: at, end_ms: at + 800 });
    const result = (n: number, event: Record<string, unknown>) => service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event });
    return {
      dan: (delta: string, at: number) => fragment('input', delta, at),
      jarvis: (delta: string, at: number) => fragment('output', delta, at),
      handoff: (n: number, offset_ms: number) =>
        service.emit(sessionId, { type: 'session.delegation.created', offset_ms, delegation: { id: `delegation-${n}`, type: 'delegation', target: 'responses', response_id: `resp_${n}` } }),
      toolCall: (n: number) => {
        result(n, { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${n}`, name: 'ask_jarvis', arguments: '{"request":"x"}' } });
        result(n, { type: 'response.completed' });
      },
    };
  };

  it.each(['typed', 'spoken', 'changed during speech', 'wrong account'])('Live selected Mail pins the verified item, then expires it on clear (%s)', async mode => {
    const { device, windows, provider, service, sessionId } = await startTrialCall({
      scope: 'windows', windowsApp: { commands: [] },
      beforeDial: app => { app.mailService = { google: {} as never }; },
    });
    expect(device.of('jarvis.live.entry')[0]).toMatchObject({ windowsMail: true });
    const selection = { accountId: 'account', threadId: 'thread', messageId: 'message', revision: 'r1' };
    const update = async (revision: number, mailSelection: typeof selection | null, count: number) => {
      device.sendRaw(JSON.stringify({
        type: 'jarvis.live.windows.context', revision, windowsOrigin: windows!.context.windowsOrigin, mailSelection,
      }));
      const frames = () => device.of('jarvis.live.windows.context.result');
      await device.waitFor(() => frames().length === count, 'Mail update');
      return frames().at(-1)?.applied;
    };
    expect(await update(2, selection, 1)).toBe(true);
    expect(await update(1, null, 2)).toBe(false);
    if (mode === 'wrong account') {
      device.sendRaw(JSON.stringify({
        type: TYPED, clientMessageId: typedId(1), text: 'Read this email.', mailSelection: { ...selection, accountId: 'other' },
      }));
      await device.waitFor(() => device.closedWith() !== undefined, 'refusal');
      expect(device.closedWith()?.code).toBe(1008);
      expect(provider.runs).toHaveLength(0);
      return;
    }
    if (mode === 'typed') {
      device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: 'Read this email.', mailSelection: selection }));
    } else {
      const live = speaker(service, sessionId);
      live.dan('Read this email.', 1000);
      live.handoff(1, 2000);
      if (mode === 'changed during speech') {
        await quiet(200);
        expect(await update(3, { ...selection, revision: 'r2' }, 3)).toBe(true);
        live.toolCall(1);
        await until(() => JSON.stringify(service.received(sessionId)).includes('selected email changed'), 'stale Mail refusal');
        expect(provider.runs).toHaveLength(0);
        return;
      }
      live.toolCall(1);
    }
    await until(() => provider.runs.length === 1, 'Mail question at PI');
    const run = provider.runs[0]!;
    const mail = windowsOriginForMessage(ownerId, run.messageId)?.mail;
    expect(mail?.selection).toEqual(selection);
    expect(mail?.active()).toBe(true);
    expect(await update(3, null, 3)).toBe(true);
    expect(mail?.active()).toBe(false);
    expect(await update(4, selection, 4)).toBe(true);
    expect(mail?.active()).toBe(false);
    run.finish('Done.');
  });

  it('refuses a typed turn whose selected Mail access lapsed and keeps the call open', async () => {
    let server: ReturnType<typeof buildApp> | undefined;
    const { device, windows, provider } = await startTrialCall({
      scope: 'windows', windowsApp: { commands: [] },
      beforeDial: app => { server = app; app.mailService = { google: {} as never }; },
    });
    const mailSelection = { accountId: 'account', threadId: 'thread', messageId: 'message', revision: 'r1' };
    const results = () => device.of('jarvis.live.windows.context.result');
    const select = async (revision: number) => {
      device.sendRaw(JSON.stringify({
        type: 'jarvis.live.windows.context', revision, windowsOrigin: windows!.context.windowsOrigin, mailSelection,
      }));
      await device.waitFor(() => results().length === revision - 1, 'Mail update');
      return results().at(-1)?.applied;
    };
    expect(await select(2)).toBe(true);
    const lapsed = vi.spyOn(server!.workspaceCommands, 'resolveWindowsContextUpdate').mockReturnValue(undefined);
    // A normal composer Send names no Mail; the host keeps the selection on it.
    device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: 'Read this email.' }));
    await device.waitFor(() => device.of('jarvis.live.work.finished').length === 1, 'the refused Mail turn');
    expect(device.of('jarvis.live.work.finished')[0]).toMatchObject({ callId: 'typed_1', outcome: 'failed' });
    expect(device.closedWith()).toBeUndefined();
    expect(provider.runs).toHaveLength(0);
    lapsed.mockRestore();
    expect(await select(3)).toBe(true);
    device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(2), text: 'Read it now.' }));
    await until(() => provider.runs.length === 1, 'the reselected Mail turn');
    expect(windowsOriginForMessage(ownerId, provider.runs[0]!.messageId)?.mail?.selection).toEqual(mailSelection);
    provider.runs[0]!.finish('Done.');
  });

  it.each(['End', 'hangup'])('keeps the sentence Dan is still saying as one message when %s comes after a quiet spell', async how => {
    const { service, store, device, sessionId, clock } = await startTrialCall();
    const say = (side: 'input' | 'output', delta: string, start_ms: number, end_ms: number) =>
      service.emit(sessionId, { type: `session.${side}_transcript.delta`, delta, start_ms, end_ms });
    say('input', 'Do not', 1_000, 1_500);
    say('output', 'I see a file.', 1_300, 1_800);
    await quiet(200);
    clock.advance(LIVE_SPEECH_QUIET_MS);
    if (how === 'hangup') device.control('jarvis.live.hangup', {});
    device.end();
    await quiet(200);
    // The rest of the sentence is transcribed only now.
    say('input', ' delete it.', 1_500, 2_200);
    await quiet(200);
    service.closeSession(sessionId, 'close_requested');
    await until(() => store.messages.some(message => message.role === 'jarvis'), 'the speech saved');
    await quiet(200);
    expect(store.messages.map(message => `${message.role}: ${message.text}`)).toEqual(['dan: Do not delete it.', 'jarvis: I see a file.']);
  });

  it('keeps a sentence Jarvis spoke over whole when the tool call comes before the speech is saved, and quotes it whole afterwards', async () => {
    const { service, store, provider, device, sessionId } = await startTrialCall();
    const live = speaker(service, sessionId);
    const say = (side: 'input' | 'output', delta: string, start_ms: number, end_ms: number) =>
      service.emit(sessionId, { type: `session.${side}_transcript.delta`, delta, start_ms, end_ms });
    say('input', 'Do not', 1_000, 1_500);
    say('output', 'I see a file.', 1_300, 1_800);
    say('input', ' delete it.', 1_800, 2_200);
    live.handoff(1, 2_400);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    provider.runs[0]!.finish('Here it is.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    await quiet(200);
    expect(store.messages.map(message => `${message.role}: ${message.text}`)).toEqual(['dan: Do not delete it.', 'jarvis: I see a file.', 'jarvis: Here it is.']);
    expect(provider.runs[0]!.messageId).toBe(store.messages[0]!.id);

    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('And tomorrow?');
    await until(() => provider.runs.length === 2, 'the follow-up');
    expect(provider.runs[1]!.earlierTurns).toBe('Dan: Do not delete it.\nJarvis: Here it is.');
  });

  // With the camera on, the model delegates report_observation on its own.
  const reportOnCamera = (service: Awaited<ReturnType<typeof startFakeFoundry>>, sessionId: string, n: number) => {
    const result = (event: Record<string, unknown>) => service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event });
    result({ type: 'response.output_item.done', item: { type: 'function_call', call_id: `report-${n}`, name: LIVE_TOOL_REPORT_OBSERVATION, arguments: '{"source":"camera","observation":"A desk."}' } });
    result({ type: 'response.completed' });
  };

  /** One spoken question with the camera on, until PI has it or the model is told there are no words to pass on. */
  const askWithCamera = async (reportAt?: number, remark?: string) => {
    const { service, store, provider, sessionId, clock } = await startTrialCall({ shareCamera: true });
    const live = speaker(service, sessionId);
    const sent = () => JSON.stringify(service.received(sessionId));
    const report = async () => {
      live.handoff(1, reportAt!);
      reportOnCamera(service, sessionId, 1);
      await until(() => sent().includes('noted'), 'the camera report taken from the shared camera');
    };
    live.dan('What is on my ', 2_000);
    if (reportAt !== undefined && reportAt < 2_600) await report();
    live.dan('calendar today?', 2_600);
    if (reportAt !== undefined && reportAt >= 2_600) await report();
    if (remark) live.jarvis(remark, 3_500);
    live.handoff(2, 4_400);
    live.toolCall(2);
    await until(() => provider.runs.length > 0 || sent().includes('uncorrelated_turn'), 'PI asked, or the words refused');
    provider.runs[0]?.finish('Nothing today.');
    if (provider.runs.length) await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    await quiet(200);
    clock.advance(LIVE_SPEECH_QUIET_MS);
    await quiet(200);
    const lines = (role: string, model: string | null) => store.messages.filter(message => message.role === role && (message.model ?? null) === model).map(message => message.text);
    return { asked: provider.runs.map(run => run.text), dan: lines('dan', null), jarvisLive: lines('jarvis', 'gpt-live-1.2') };
  };

  const QUESTION = 'What is on my calendar today?';

  it('with the camera on and no report, gives PI Dan\'s whole question once and saves it once', async () => {
    expect(await askWithCamera()).toEqual({ asked: [QUESTION], dan: [QUESTION], jarvisLive: [] });
  });

  // A camera report is its own delegation and asks nothing, so it must not cut Dan's question (#2634, #2755).
  it('gives PI Dan\'s whole question once when the camera is reported while he is still speaking', async () => {
    expect(await askWithCamera(2_550)).toEqual({ asked: [QUESTION], dan: [QUESTION], jarvisLive: [] });
  });

  // Known cuts (#2634): the ask has no words of its own, and no event says which utterance it is about. Taking the unpassed words
  // would also hand PI an old question when a new request's transcript is late. Make these `it` once the ask can be attributed.
  it.fails.each<[string, number, string | undefined]>([
    ['after he finishes, instead of nothing', 3_450, undefined],
    ['and a remark made after he finishes, instead of nothing', 3_450, 'I see a desk.'],
  ])('gives PI Dan\'s whole question once when the camera is reported while %s', async (_name, reportAt, remark) => {
    expect(await askWithCamera(reportAt, remark)).toEqual({ asked: [QUESTION], dan: [QUESTION], jarvisLive: remark ? [remark] : [] });
  });

  // #3027: a camera report and an interjection inside a pause. The request PI gets is the one History stores.
  const HEAD = 'Lav en besked til mig selv med teksten';
  const interjected = `Dan (not sent as a request): ${HEAD}`;
  it.each<[string, string, number, string, string | undefined, boolean?]>([
    ['keeps one sentence when it carries on', ' test en to tre fire', 4_500, `${HEAD} test en to tre fire`, undefined],
    ['keeps one sentence when Jarvis interjects before reporting', ' test en to tre fire', 4_500, `${HEAD} test en to tre fire`, undefined, true],
    ['gives the first half as context to a capital continuation', ' Test en to tre fire', 4_500, 'Test en to tre fire', interjected],
    ['gives the first half as context after a long pause', ' test en to tre fire', 6_000, 'test en to tre fire', interjected],
  ])('with a camera report and an interjection in a pause, %s', async (_name, tail, at, asked, earlier, sayFirst) => {
    const { service, store, provider, sessionId, clock } = await startTrialCall({ shareCamera: true });
    const live = speaker(service, sessionId);
    live.dan('Lav en besked til mig selv', 1_000);
    live.dan(' med teksten', 2_600);
    if (sayFirst) live.jarvis('I see a desk.', 3_600);
    live.handoff(1, 3_500);
    reportOnCamera(service, sessionId, 1);
    await until(() => JSON.stringify(service.received(sessionId)).includes('noted'), 'the camera report');
    if (!sayFirst) live.jarvis('I see a desk.', 3_600);
    await quiet(200);
    live.dan(tail, at);
    live.handoff(2, at + 1_000);
    live.toolCall(2);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    provider.runs[0]!.finish('Klar.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    await quiet(200);
    clock.advance(LIVE_HEARD_QUIET_MS);
    await quiet(200);
    expect([provider.runs[0]!.text, provider.runs[0]!.earlierTurns]).toEqual([asked, earlier]);
    const said = store.messages.filter(message => message.role === 'dan');
    expect(said.map(message => message.text)).toEqual(earlier ? [HEAD, asked] : [asked]);
    expect(said.at(-1)!.id).toBe(provider.runs[0]!.messageId);
  });

  it('gives an unfinished request cut off by Jarvis as context, never as part of a separate question, and quotes it once', async () => {
    const { service, store, provider, sessionId } = await startTrialCall();
    const live = speaker(service, sessionId);
    live.dan(HEAD, 1_000);
    live.jarvis('Mm-hm.', 3_600);
    live.dan('Hvad er klokken?', 6_000);
    live.handoff(1, 7_000);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the question');
    expect([provider.runs[0]!.text, provider.runs[0]!.earlierTurns])
      .toEqual(['Hvad er klokken?', `Dan (not sent as a request): ${HEAD}`]);
    provider.runs[0]!.finish('Klokken er tolv.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    live.jarvis('Klokken er tolv.', 8_000);
    live.dan(' test en to tre fire', 12_000);
    live.handoff(2, 13_000);
    live.toolCall(2);
    await until(() => provider.runs.length === 2, 'the rest');
    expect(provider.runs[1]!.text).toBe('test en to tre fire');
    expect(provider.runs[1]!.earlierTurns!.split(HEAD)).toHaveLength(2);
    expect(store.messages.filter(message => message.role === 'dan').map(message => message.text))
      .toEqual([HEAD, 'Hvad er klokken?', 'test en to tre fire']);
  });

  it.each<[string, string, string, number, string, string | undefined]>([
    ['leaves words from before the answer out of the next question, as context', ' test en to tre fire', 'Hvad er klokken?', 20_000,
      'Hvad er klokken?', 'test en to tre fire'],
    ['still takes a delayed request said before the answer when nothing newer follows', ' Opret en opgave om mælk', '', 0,
      'Opret en opgave om mælk', undefined],
    ['keeps a "don\'t" said before the answer with its verb', ' Don\'t', ' delete it.', 20_000, 'Don\'t delete it.', undefined],
  ])('after an answered request %s', async (_name, during, after, at, asked, left) => {
    const { service, store, provider, sessionId } = await startTrialCall();
    const live = speaker(service, sessionId);
    live.dan(HEAD, 1_000);
    live.handoff(1, 2_000);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the first request');
    live.dan(during, 5_800);
    await quiet(200);
    provider.runs[0]!.finish('Hvad skal teksten være?');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    if (after) live.dan(after, at);
    live.handoff(2, at ? at + 1_000 : 9_000);
    live.toolCall(2);
    await until(() => provider.runs.length === 2, 'the next request');
    expect(provider.runs[1]!.text).toBe(asked);
    expect(provider.runs[1]!.earlierTurns!.includes('not sent as a request')).toBe(!!left);
    if (left) expect(provider.runs[1]!.earlierTurns).toContain(`Dan (said while Jarvis was working, not sent as a request): ${left}`);
    expect(store.messages.filter(message => message.role === 'dan').map(message => message.text).join(' ')).toContain(during.trim());
  });

  it('never runs words a request was given as context when a late camera delegation asks for them', async () => {
    const { service, provider, sessionId } = await startTrialCall({ shareCamera: true });
    const live = speaker(service, sessionId);
    live.dan('Draft a reply to Tom.', 1_000);
    live.handoff(1, 2_000);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the first request');
    live.dan('No, make it for Anna.', 3_000);
    live.handoff(2, 4_500);
    reportOnCamera(service, sessionId, 2);
    await until(() => JSON.stringify(service.received(sessionId)).includes('noted'), 'the camera report');
    provider.runs[0]!.finish('Ready.');
    live.dan('Send it.', 6_000);
    live.handoff(3, 7_000);
    live.toolCall(3);
    await until(() => provider.runs.length === 2, 'the next request');
    live.toolCall(2);
    await until(() => JSON.stringify(service.received(sessionId)).includes('already_executed'), 'the late ask refused');
    provider.runs[1]!.finish('Sent.');
    await quiet(200);
    expect(provider.runs.map(run => run.text)).toEqual(['Draft a reply to Tom.', 'Send it.']);
    expect(provider.runs[1]!.earlierTurns).toContain('Dan (said while Jarvis was working, not sent as a request): No, make it for Anna.');
  });

  it('keeps a negation and its verb as one saved message and one request across a report and a long pause', async () => {
    const { service, store, provider, sessionId, clock } = await startTrialCall({ shareCamera: true });
    const live = speaker(service, sessionId);
    live.dan('Don\'t', 1_000);
    live.handoff(1, 2_000);
    reportOnCamera(service, sessionId, 1);
    await until(() => JSON.stringify(service.received(sessionId)).includes('noted'), 'the camera report');
    live.jarvis('I see a desk.', 2_500);
    await quiet(200);
    clock.advance(LIVE_SPEECH_QUIET_MS);
    await quiet(200);
    live.dan(' send it.', 9_000);
    live.handoff(2, 10_000);
    live.toolCall(2);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    provider.runs[0]!.finish('Not sending it.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    expect(provider.runs[0]!.text).toBe('Don\'t send it.');
    const said = store.messages.filter(message => message.role === 'dan');
    expect(said.map(message => message.text)).toEqual(['Don\'t send it.']);
    expect(provider.runs[0]!.messageId).toBe(said[0]!.id);
  });

  // A rejected fix ignored the report's boundary. The events below look like a cut sentence, so any fix has to keep these two.
  it('gives PI each request once when a delegation reports the view and asks only after a later ask', async () => {
    const { service, provider, sessionId } = await startTrialCall({ shareCamera: true });
    const live = speaker(service, sessionId);
    live.dan('Send the mail.', 100);
    live.handoff(1, 1_000);
    reportOnCamera(service, sessionId, 1);
    live.dan('Why?', 1_200);
    live.handoff(2, 2_100);
    live.toolCall(2);
    await until(() => provider.runs.length === 1, 'the later ask');
    live.toolCall(1);
    provider.runs[0]!.finish('Because.');
    await until(() => provider.runs.length === 2, 'the earlier ask');
    provider.runs[1]!.finish('Sent.');
    await quiet(200);
    expect(provider.runs.map(run => run.text)).toEqual(['Why?', 'Send the mail.']);
  });

  it('does not put a question Jarvis answered in front of the next command when the reply\'s transcript is late', async () => {
    const { service, provider, sessionId } = await startTrialCall({ shareCamera: true });
    const live = speaker(service, sessionId);
    live.dan('What am I holding?', 100);
    live.handoff(1, 1_000);
    reportOnCamera(service, sessionId, 1);
    live.dan('Send the mail.', 2_500);
    live.handoff(2, 3_400);
    live.toolCall(2);
    await until(() => provider.runs.length === 1, 'the command');
    live.jarvis('You are holding a mug.', 1_200);
    provider.runs[0]!.finish('Sent.');
    await quiet(200);
    expect(provider.runs.map(run => run.text)).toEqual(['Send the mail.']);
  });

  it.each<{ name: string; saved: string; asked: string; lines: string[]; talk: (live: ReturnType<typeof speaker>) => void }>([
    {
      name: 'words he adds while Jarvis answers', saved: 'Check my calendar please', asked: 'Check my calendar please',
      lines: ['dan/-: Check my calendar please', 'jarvis/gpt-live-1.2: Sure.'],
      talk: live => { live.dan('Check my calendar', 1_000); live.handoff(1, 1_900); live.dan(' please', 2_000); live.jarvis('Sure.', 3_000); },
    },
    {
      name: 'an interruption he begins over Jarvis', saved: 'Wait, check my mail', asked: 'Wait, check my mail',
      lines: ['jarvis/gpt-live-1.2: Your first meeting', 'dan/-: Wait, check my mail', 'jarvis/gpt-live-1.2: Sure.'],
      talk: live => { live.jarvis('Your first meeting', 0); live.dan('Wait,', 500); live.dan(' check my mail', 2_000); live.handoff(1, 2_900); live.jarvis('Sure.', 3_000); },
    },
  ])('binds a late tool call to the message already saved for what Dan said: $name', async ({ saved, asked, lines, talk }) => {
    const { service, store, provider, device, sessionId, clock } = await startTrialCall();
    const live = speaker(service, sessionId);
    talk(live);
    await quiet(200);
    clock.advance(LIVE_SPEECH_QUIET_MS);
    await until(() => store.messages.length === lines.length, 'the speech saved');
    clock.advance(4_000);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    provider.runs[0]!.finish('Here it is.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    await quiet(200);
    expect(store.messages.map(message => `${message.role}/${message.model ?? '-'}: ${message.text}`)).toEqual([...lines, 'jarvis/pi: Here it is.']);
    const request = store.messages.find(message => message.text === saved)!;
    const reply = store.messages.at(-1)!;
    // PI is asked only the handoff's words, under the id of the one saved message that holds them.
    expect(provider.runs[0]).toMatchObject({ messageId: request.id, text: asked });
    expect(reply).toMatchObject({ replyToTurnId: request.id });

    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('And tomorrow?');
    await until(() => provider.runs.length === 2, 'the follow-up');
    expect(provider.runs[1]!.earlierTurns).toBe(`Dan: ${saved}\nJarvis: Here it is.`);
    expect(provider.runs[1]!.earlierTurnIds).toEqual([request.id, reply.id]);
  });

  // #2755, transcript to History to the request PI acts on. `asked` is that request; `dan` is what History shows he said.
  it.each<{ name: string; asked: string; dan: string[]; talk: (live: ReturnType<typeof speaker>) => void; late?: (live: ReturnType<typeof speaker>) => void }>([
    {
      name: 'keeps a sentence whole across a long pause in which Jarvis is silent', asked: 'Do not delete it.', dan: ['Do not delete it.'],
      talk: live => { live.dan('Do not', 1_000); live.dan(' delete it.', 9_000); live.handoff(1, 9_900); },
    },
    {
      name: 'keeps a late "ikke" that starts before the handoff', asked: 'Slet den ikke.', dan: ['Slet den ikke.'],
      talk: live => { live.dan('Slet den', 1_000); live.handoff(1, 3_000); live.dan(' ikke.', 2_000); },
    },
    {
      name: 'keeps "Do not" across an English acknowledgement', asked: 'Do not delete it.', dan: ['Do not delete it.'],
      talk: live => { live.dan('Do not', 1_000); live.jarvis('Mm-hm.', 1_900); live.dan(' delete it.', 2_800); live.handoff(1, 3_700); },
    },
    {
      name: 'keeps "ikke" across a Danish acknowledgement', asked: 'Du skal ikke slette den.', dan: ['Du skal ikke slette den.'],
      talk: live => { live.dan('Du skal ikke', 1_000); live.jarvis('Mm.', 1_900); live.dan(' slette den.', 2_800); live.handoff(1, 3_700); },
    },
    {
      name: 'keeps an English correction begun over Jarvis', asked: 'Don\'t delete it.', dan: ['Don\'t delete it.'],
      talk: live => { live.jarvis('Your first meeting', 1_000); live.dan('Don\'t', 1_500); live.dan(' delete it.', 2_300); live.handoff(1, 3_200); },
    },
    {
      name: 'keeps a Danish correction begun over Jarvis', asked: 'Nej, slet ikke den.', dan: ['Nej, slet ikke den.'],
      talk: live => { live.jarvis('Din første mail', 1_000); live.dan('Nej, slet', 1_500); live.dan(' ikke den.', 2_300); live.handoff(1, 3_200); },
    },
    {
      name: 'keeps a Danish "ikke" that starts after the handoff', asked: 'Slet den ikke.', dan: ['Slet den ikke.'],
      talk: live => { live.dan('Slet den', 1_000); live.handoff(1, 1_900); live.dan(' ikke.', 2_000); },
    },
    {
      name: 'keeps an English "not" said over Jarvis after the handoff', asked: 'Delete it, not the folder.', dan: ['Delete it, not the folder.'],
      talk: live => { live.dan('Delete it,', 1_000); live.handoff(1, 1_900); live.jarvis('On it.', 1_950); live.dan(' not the folder.', 2_100); },
    },
    {
      name: 'keeps a correction that opens with a comma after the handoff', asked: 'Delete it, not the folder.', dan: ['Delete it, not the folder.'],
      talk: live => { live.dan('Delete it', 1_000); live.handoff(1, 1_900); live.dan(', not the folder.', 2_100); },
    },
    {
      name: 'keeps a Danish correction after a comma of its own', asked: 'Send den nu, ikke senere.', dan: ['Send den nu, ikke senere.'],
      talk: live => { live.dan('Send den', 1_000); live.dan(' nu', 1_500); live.handoff(1, 2_000); live.dan(',', 2_100); live.dan(' ikke', 2_300); live.dan(' senere.', 2_600); },
    },
    {
      name: 'keeps a correction after a number', asked: 'Call him at 5, not before.', dan: ['Call him at 5, not before.'],
      talk: live => { live.dan('Call him at', 1_000); live.handoff(1, 1_900); live.dan(' 5', 2_000); live.dan(',', 2_200); live.dan(' not before.', 2_500); },
    },
    {
      name: 'keeps a correction after "I"', asked: 'Delete it when I say, not now.', dan: ['Delete it when I say, not now.'],
      talk: live => { live.dan('Delete it when', 1_000); live.handoff(1, 1_900); live.dan(' I', 2_000); live.dan(' say,', 2_200); live.dan(' not now.', 2_500); },
    },
    {
      name: 'keeps "Do not" when a comma follows an acknowledgement', asked: 'Do not, delete it', dan: ['Do not, delete it'],
      talk: live => { live.dan('Do not', 1_000); live.jarvis('Mm.', 1_900); live.dan(',', 2_800); live.dan(' delete it', 3_100); live.handoff(1, 3_900); },
    },
    {
      name: 'does not take an answered sentence again', asked: 'What time is it?', dan: ['Send it.', 'What time is it?'],
      talk: live => { live.dan('Send it.', 1_000); live.jarvis('Okay.', 1_900); live.dan(' What time is it?', 2_800); live.handoff(1, 3_700); },
    },
    {
      name: 'leaves a Danish "ikke" delivered after the request was sent out of any second dispatch', asked: 'Slet den', dan: ['Slet den', 'ikke.'],
      talk: live => { live.dan('Slet den', 1_000); live.handoff(1, 3_000); },
      late: live => { live.dan(' ikke.', 2_000); },
    },
  ])('$name', async ({ asked, dan, talk, late }) => {
    const { service, store, provider, sessionId, clock } = await startTrialCall();
    const live = speaker(service, sessionId);
    talk(live);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    late?.(live);
    await quiet(200);
    clock.advance(LIVE_HEARD_QUIET_MS);
    await quiet(200);
    expect(provider.runs.map(run => run.text)).toEqual([asked]);
    // Nothing else tells PI what was cut off.
    expect(provider.runs[0]!.earlierTurns).toBeUndefined();
    expect(store.messages.filter(message => message.role === 'dan').map(message => message.text)).toEqual(dan);
  });

  it.each([
    ['Danish', 'Slet den', ' ikke.', 'Hvad er klokken?'],
    ['English', 'Do it', ' tomorrow, not today.', 'What time is it?'],
  ])('asks late words once, also when %s is delivered again and a new request follows', async (_language, first, rest, next) => {
    const { service, store, provider, sessionId, clock } = await startTrialCall();
    const live = speaker(service, sessionId);
    live.dan(first, 1_000);
    live.handoff(1, 1_900);
    live.dan(rest, 2_000);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    provider.runs[0]!.finish('Done.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    live.dan(rest, 2_000);
    live.dan(next, 6_000);
    live.handoff(2, 7_000);
    live.toolCall(2);
    await until(() => provider.runs.length === 2, 'the next spoken turn');
    await quiet(200);
    clock.advance(LIVE_HEARD_QUIET_MS);
    await quiet(200);
    expect(provider.runs.map(run => run.text)).toEqual([`${first}${rest}`, next]);
    expect(store.messages.filter(message => message.role === 'dan').map(message => message.text)).toEqual([`${first}${rest}`, next]);
  });

  it.each([
    ['Danish', 'Slet den', ' ikke.', 'Hvad er klokken?'],
    ['English', 'Delete it', ' not.', 'What time is it?'],
  ])('asks only the next request after a %s negation that came too late for the one before', async (_language, first, late, next) => {
    const { service, store, provider, sessionId, clock } = await startTrialCall();
    const live = speaker(service, sessionId);
    live.dan(first, 1_000);
    live.handoff(1, 1_900);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    live.dan(late, 2_000);
    provider.runs[0]!.finish('Done.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    live.dan(next, 2_600);
    live.handoff(2, 3_500);
    live.toolCall(2);
    await until(() => provider.runs.length === 2, 'the next spoken turn');
    await quiet(200);
    clock.advance(LIVE_HEARD_QUIET_MS);
    await quiet(200);
    expect(provider.runs.map(run => run.text)).toEqual([first, next]);
    expect(store.messages.filter(message => message.role === 'dan').map(message => message.text)).toEqual([first, late.trim(), next]);
  });

  it.each([
    ['English', 'Open the calendar', ' and do not invite Anna.', ' Send it today.'],
    ['Danish', 'Åbn kalenderen', ' og send ikke mappen.', ' Tak.'],
  ])('gives PI every %s sentence said after the request before was sent', async (_language, first, clause, next) => {
    const { service, store, provider, sessionId } = await startTrialCall();
    const live = speaker(service, sessionId);
    live.dan(first, 1_000);
    live.handoff(1, 1_900);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    live.dan(clause, 2_000);
    provider.runs[0]!.finish('Done.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    live.dan(next, 2_600);
    live.handoff(2, 3_500);
    live.toolCall(2);
    await until(() => provider.runs.length === 2, 'the next spoken turn');
    expect(provider.runs.map(run => run.text)).toEqual([first, `${clause}${next}`.trim()]);
  });

  it('quotes the whole request to the follow-up even when History had already saved the first half apart', async () => {
    const { service, store, provider, device, sessionId, clock } = await startTrialCall();
    const live = speaker(service, sessionId);
    live.dan('Do not', 1_000);
    live.jarvis('Mm-hm.', 1_900);
    await quiet(200);
    // An open negation waits for its verb until the long quiet saves it apart.
    clock.advance(LIVE_HEARD_QUIET_MS);
    await until(() => store.messages.length === 2, 'the speech saved');
    live.dan(' delete it.', 2_800);
    live.handoff(1, 3_700);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    expect(provider.runs[0]!.text).toBe('Do not delete it.');
    provider.runs[0]!.finish('Kept.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('And tomorrow?');
    await until(() => provider.runs.length === 2, 'the follow-up');
    expect(provider.runs[1]!.earlierTurns).toBe('Dan: Do not delete it.\nJarvis: Kept.');
  });

  it('keeps one saved message for each of two handoffs whose tool calls both come late, the same words included', async () => {
    const { service, store, provider, sessionId, clock } = await startTrialCall();
    const live = speaker(service, sessionId);
    live.dan('Check my calendar.', 1_000);
    live.handoff(1, 1_900);
    live.dan('Check my calendar.', 2_000);
    live.handoff(2, 2_900);
    live.jarvis('Sure.', 3_000);
    await quiet(200);
    clock.advance(LIVE_SPEECH_QUIET_MS);
    await until(() => store.messages.some(message => message.role === 'jarvis'), 'the speech saved');
    for (const n of [1, 2]) {
      live.toolCall(n);
      await until(() => provider.runs.length === n, 'the spoken turn');
      provider.runs[n - 1]!.finish(`Answer ${n}.`);
      await until(() => store.messages.some(message => message.text === `Answer ${n}.`), 'the answer stored');
    }
    await quiet(200);
    expect(store.messages.map(message => `${message.role}: ${message.text}`)).toEqual([
      'dan: Check my calendar.', 'dan: Check my calendar.', 'jarvis: Sure.', 'jarvis: Answer 1.', 'jarvis: Answer 2.',
    ]);
    const [first, second] = store.messages;
    expect(provider.runs.map(run => run.messageId)).toEqual([first!.id, second!.id]);
  });

  it('never names one saved message for two requests, even when it was saved before the second was announced', async () => {
    const { service, store, provider, sessionId, clock } = await startTrialCall();
    const live = speaker(service, sessionId);
    live.dan('Check my calendar.', 1_000);
    live.handoff(1, 1_900);
    live.dan(' And my mail.', 2_000);
    live.jarvis('Sure.', 3_000);
    await quiet(200);
    clock.advance(LIVE_SPEECH_QUIET_MS);
    await until(() => store.messages.some(message => message.role === 'jarvis'), 'the speech saved');
    live.handoff(2, 2_900);
    for (const n of [1, 2]) {
      live.toolCall(n);
      await until(() => provider.runs.length === n, 'the spoken turn');
      provider.runs[n - 1]!.finish(`Answer ${n}.`);
      await until(() => store.messages.some(message => message.text === `Answer ${n}.`), 'the answer stored');
    }
    expect(provider.runs.map(run => run.text)).toEqual(['Check my calendar.', 'And my mail.']);
    await quiet(200);
    expect(store.messages.map(message => `${message.role}: ${message.text}`)).toEqual([
      'dan: Check my calendar.', 'dan: And my mail.', 'jarvis: Sure.', 'jarvis: Answer 1.', 'jarvis: Answer 2.',
    ]);
    expect(provider.runs.map(run => run.messageId)).toEqual(store.messages.slice(0, 2).map(message => message.id));
  });

  it.each(['before', 'after'])('keeps two turns around a greeting apart when Jarvis is transcribed late, %s the handoff', async when => {
    const { service, store, provider, device, sessionId } = await startTrialCall();
    const live = speaker(service, sessionId);
    live.dan('Good morning.', 1_000);
    live.dan('Check my calendar.', 4_000);
    if (when === 'before') live.jarvis('How can I help?', 2_200);
    live.handoff(1, 4_900);
    if (when === 'after') live.jarvis('How can I help?', 2_200);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    provider.runs[0]!.finish('Here it is.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    await quiet(200);
    expect(store.messages.map(message => `${message.role}: ${message.text}`)).toEqual([
      'dan: Good morning.', 'jarvis: How can I help?', 'dan: Check my calendar.', 'jarvis: Here it is.',
    ]);
    expect(provider.runs[0]).toMatchObject({ messageId: store.messages[2]!.id, text: 'Check my calendar.' });

    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('And tomorrow?');
    await until(() => provider.runs.length === 2, 'the follow-up');
    expect(provider.runs[1]!.earlierTurns).toBe('Dan: Check my calendar.\nJarvis: Here it is.');
  });

  it.each<{ name: string; announced?: number[]; order: number[]; spoke?: boolean }>([
    { name: 'the later call comes first', order: [2, 1] },
    { name: 'the calls come in order', order: [1, 2] },
    { name: 'his words are saved before either call comes', order: [2, 1], spoke: true },
    { name: 'the later handoff is announced first', announced: [2, 1], order: [2, 1] },
  ])('keeps each request once when both handoffs come before their words and $name', async ({ announced = [1, 2], order, spoke }) => {
    const { service, store, provider, device, sessionId, clock } = await startTrialCall();
    const live = speaker(service, sessionId);
    for (const n of announced) live.handoff(n, n * 1_000 + 900);
    live.dan('Check my calendar.', 1_000);
    live.dan(' And my mail.', 2_000);
    if (spoke) {
      live.jarvis('Sure.', 3_000);
      await quiet(200);
      clock.advance(LIVE_SPEECH_QUIET_MS);
      await until(() => store.messages.some(message => message.role === 'jarvis'), 'the speech saved');
    }
    for (const n of order) live.toolCall(n);
    for (const index of [0, 1]) {
      await until(() => provider.runs.length === index + 1, 'the spoken turn');
      provider.runs[index]!.finish(`Answer to ${provider.runs[index]!.text}`);
      await until(() => store.messages.filter(message => message.model === 'pi').length === index + 1, 'the answer stored');
    }
    await quiet(200);
    const said = store.messages.filter(message => message.role === 'dan');
    expect(said.map(message => message.text)).toEqual(['Check my calendar.', 'And my mail.']);
    for (const run of provider.runs) expect(run.messageId).toBe(said.find(message => message.text === run.text)?.id);

    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('And tomorrow?');
    await until(() => provider.runs.length === 3, 'the follow-up');
    expect(provider.runs[2]!.earlierTurns!.split('\n').filter(line => line.startsWith('Dan:')))
      .toEqual(['Dan: Check my calendar.', 'Dan: And my mail.']);
  });

  /** The device offers again: the broker opens a second provider session, whose speaker this returns once its sideband is up. */
  const offerAgain = async ({ service, device }: Awaited<ReturnType<typeof startTrialCall>>) => {
    device.offer(offerSdp(2));
    await until(() => service.sessionIds().length === 2, 'the second provider session');
    const second = service.sessionIds()[1]!;
    await until(() => service.attached(second), 'the second sideband');
    await device.waitFor(() => device.state() === 'live', 'the second epoch');
    return speaker(service, second);
  };

  it('runs nothing the model delegates on reading a typed answer, unanswered older words included, and runs what Dan asks next, before and after a reconnect', async () => {
    const call = await startTrialCall();
    const { service, store, provider, device, sessionId, commentary } = call;
    const first = speaker(service, sessionId);
    first.dan('Delete the old file.', 1_000);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('What is next?');
    await until(() => provider.runs.length === 1, 'the typed turn');
    provider.runs[0]!.finish('Your next meeting is at ten.');
    await until(() => commentary().length === 1, 'the answer written to Foundry');
    service.emit(sessionId, { type: 'session.thinking.appended', client_event_id: commentary()[0]!.event_id, start_ms: 5_000, end_ms: 5_100 });
    first.handoff(1, 6_000);
    first.toolCall(1);
    await until(() => JSON.stringify(service.received(sessionId)).includes('typed_answer_only'), 'the refusal handed back to the model');
    expect(provider.runs).toHaveLength(1);

    first.jarvis('Your next meeting is at ten.', 7_000);
    first.dan('And tomorrow?', 9_000);
    first.handoff(2, 10_000);
    first.toolCall(2);
    await until(() => provider.runs.length === 2, 'the next spoken turn');
    expect(provider.runs[1]!.text).toBe('And tomorrow?');
    provider.runs[1]!.finish('Nothing tomorrow.');
    await until(() => store.messages.some(message => message.text === 'Nothing tomorrow.'), 'the answer stored');

    service.closeSession(sessionId, 'connection_lost');
    await device.waitFor(() => device.state() === 'between', 'the epoch to end');
    const second = await offerAgain(call);
    second.dan('What is on Friday?', 100);
    second.handoff(3, 2_000);
    second.toolCall(3);
    await until(() => provider.runs.length === 3, 'the spoken turn after the reconnect');
    expect(provider.runs[2]!.text).toBe('What is on Friday?');
    // The typed answer is never written to the new session.
    expect(service.received(service.sessionIds()[1]!).filter(frame => frame.type === 'session.thinking.append')).toEqual([]);
  });

  it.each([
    ['Okay.', 'on time'], ['Stop.', 'on time'], ['Okay.', 'late'], ['Stop.', 'late'], [undefined, 'late'],
  ] as const)('gives a delegation after a typed hand-off only %j, never the older unanswered words whose transcript came %s', async (said, transcript) => {
    const { service, provider, device, sessionId, commentary, clock } = await startTrialCall();
    const live = speaker(service, sessionId);
    const old = () => live.dan('Delete the old file.', 1_000);
    if (transcript === 'on time') old();
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('What is next?');
    await until(() => provider.runs.length === 1, 'the typed turn');
    provider.runs[0]!.finish('Your next meeting is at ten.');
    await until(() => commentary().length === 1, 'the answer written to Foundry');
    service.emit(sessionId, { type: 'session.thinking.appended', client_event_id: commentary()[0]!.event_id, start_ms: 5_000, end_ms: 5_000 });
    if (transcript === 'late') old();
    if (said) live.dan(said, 5_200);
    live.handoff(1, 6_000);
    live.toolCall(1);
    if (said === 'Stop.') {
      await stoppedInstead(provider, service, sessionId, clock);
    } else if (said) {
      await until(() => provider.runs.length === 2, 'the new words');
      expect(provider.runs[1]!.text).toBe(said);
    } else {
      await until(() => JSON.stringify(service.received(sessionId)).includes('typed_answer_only'), 'the refusal handed back to the model');
      expect(provider.runs).toHaveLength(1);
    }
  });

  it('takes nothing older than a typed answer too long to hand to Live', async () => {
    const { service, provider, store, device, sessionId, commentary } = await startTrialCall();
    const live = speaker(service, sessionId);
    live.dan('Delete the old file.', 1_000);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('Tell me everything.');
    await until(() => provider.runs.length === 1, 'the typed turn');
    const long = 'Long answer. '.repeat(150).trim();
    provider.runs[0]!.finish(long);
    await until(() => store.messages.some(message => message.text === long), 'the typed answer stored');
    live.dan('Okay.', 5_200);
    live.handoff(1, 6_000);
    live.toolCall(1);
    await until(() => provider.runs.length === 2, 'the new words');
    expect(commentary()).toEqual([]);
    expect(provider.runs[1]!.text).toBe('Okay.');
  });

  type TrialCall = Awaited<ReturnType<typeof startTrialCall>>;
  /** A standalone "Stop" is Stop all: after it settles the call is answered as cancelled and nothing more reaches PI. */
  const stoppedInstead = async (provider: TrialCall['provider'], service: TrialCall['service'], sessionId: string, clock: TrialCall['clock']) => {
    const runs = provider.runs.length;
    await quiet(200);
    clock.advance(LIVE_STOP_CLOSED_MS);
    await until(() => JSON.stringify(service.received(sessionId)).includes('cancelled_before_dispatch'), 'the stopped call answered');
    await quiet();
    expect(provider.runs).toHaveLength(runs);
  };
  const sendTyped = async ({ device, provider }: TrialCall) => {
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('What is next?');
    await until(() => provider.runs.length === 1, 'the typed turn');
    return provider.runs[0]!;
  };
  // Ways a typed turn ends without Live being given its answer.
  const unspoken: Record<string, (call: TrialCall) => Promise<unknown>> = {
    'shows only a visual': async call => { const turn = await sendTyped(call); turn.visual(); turn.finish(''); },
    'answers with nothing': async call => (await sendTyped(call)).finish('  '),
    'fails': async call => (await sendTyped(call)).fail('upstream is gone'),
    'is stopped': async call => { await sendTyped(call); await call.device.control('jarvis.live.stop', { target: { kind: 'all_work' } }); },
    'has an answer too long for Live': async call => (await sendTyped(call)).finish('Long answer. '.repeat(150)),
    'has an answer whose save fails': async call => {
      const turn = await sendTyped(call);
      call.store.failNextAnswerAfterCommit();
      turn.finish('Your next meeting is at ten.');
    },
    'has an answer that was already saved': async call => {
      const turn = await sendTyped(call);
      const request = call.store.messages.find(message => message.text === 'What is next?')!;
      await saveTypedAnswer(call.store.store, { owner: ownerId, sessionId: call.device.binding()!.jarvisSessionId, requestMessageId: String(request.id), text: 'At ten.', model: null });
      turn.finish('A different answer.');
    },
    'is refused by the store': async ({ device, store }) => {
      await device.waitFor(() => device.typed.view().ready, 'typed ready');
      store.failNextPress('unavailable');
      device.sendTyped('What is next?');
    },
  };

  it.each(Object.keys(unspoken).flatMap(how => [[how, 'Stop.'], [how, undefined]] as const))(
    'carries nothing said before a typed message that %s into a later delegation (newer words: %j)', async (how, said) => {
      const call = await startTrialCall();
      const { service, provider, sessionId, commentary, clock } = call;
      const live = speaker(service, sessionId);
      live.dan('Delete the old file.', 1_000);
      await quiet();
      await unspoken[how]!(call);
      await quiet(200);
      const runs = provider.runs.length;
      if (said) live.dan(said, 5_200);
      live.handoff(1, 6_000);
      live.toolCall(1);
      if (said) {
        await stoppedInstead(provider, service, sessionId, clock);
      } else {
        await until(() => JSON.stringify(service.received(sessionId)).includes('typed_answer_only'), 'the refusal handed back to the model');
        expect(provider.runs).toHaveLength(runs);
      }
      expect(commentary()).toEqual([]);
    });

  it.each([
    ['says Stop while it runs', 'Delete the old file.', 'Stop.', undefined],
    ['says no more, so that the late delegation of what he just said still runs', 'Check my calendar.', undefined, 'Check my calendar.'],
  ] as const)('after a typed message, when Dan %s', async (_name, before, after, asked) => {
    const call = await startTrialCall();
    const { service, provider, sessionId, clock } = call;
    const live = speaker(service, sessionId);
    live.dan(before, 1_000);
    await quiet();
    const turn = await sendTyped(call);
    if (after) live.dan(after, 5_200);
    live.handoff(1, 6_000);
    live.toolCall(1);
    await quiet(200);
    if (asked === undefined) {
      await stoppedInstead(provider, service, sessionId, clock);
      expect(turn.aborted).toBe(true);
      return;
    }
    turn.fail('upstream is gone');
    await until(() => provider.runs.length === 2, 'the spoken turn');
    expect(provider.runs[1]!.text).toBe(asked);
  });

  it.each(['fails', 'has an answer too long for Live'])('keeps what Dan said while a typed message that %s was running', async how => {
    const call = await startTrialCall();
    const { service, provider, sessionId } = call;
    const live = speaker(service, sessionId);
    live.dan('Delete the old file.', 1_000);
    await quiet();
    const turn = await sendTyped(call);
    live.dan('Add milk.', 5_200);
    await quiet();
    if (how === 'fails') turn.fail('upstream is gone'); else turn.finish('Long answer. '.repeat(150));
    await quiet(200);
    live.dan(' Please.', 7_000);
    live.handoff(1, 8_000);
    live.toolCall(1);
    await until(() => provider.runs.length === 2, 'the spoken turn');
    expect(provider.runs[1]!.text).toBe('Add milk. Please.');
  });

  // As the sideband reflects Dan's input audio (PCM16, 48 bytes a millisecond); the content is never read.
  const reflectedAudio = (ms: number) => ({ type: 'session.input_audio.append', audio: Buffer.alloc(ms * 48, 7).toString('base64') });

  // The same events in the same order; only where the first words sit on the session timeline differs from the 3 s of audio at Send.
  it.each([
    ['transcribes words said before Send', 1_000, ' Stop.', []],
    ['transcribes words said before Send', 1_000, undefined, []],
    ['hears the same words said after Send', 4_000, ' Stop.', []],
    ['hears the same words said after Send', 4_000, undefined, ['Delete the old file.']],
  ] as const)('after an unspoken typed message, when Live late %s (at %i ms) and then %j', async (_name, at, more, asked) => {
    const logs: string[] = [];
    const call = await startTrialCall({ logs });
    const { service, provider, sessionId, clock } = call;
    const live = speaker(service, sessionId);
    service.emit(sessionId, reflectedAudio(3_000));
    await quiet(200);
    const turn = await sendTyped(call);
    live.dan('Delete the old file.', at);
    if (more) live.dan(more, 5_200);
    await quiet();
    turn.fail('upstream is gone');
    await quiet(200);
    live.handoff(1, 6_000);
    live.toolCall(1);
    if (more) await stoppedInstead(provider, service, sessionId, clock);
    else if (asked.length > 0) await until(() => provider.runs.length === 2, 'the spoken turn');
    else await until(() => JSON.stringify(service.received(sessionId)).includes('typed_answer_only'), 'the refusal handed back to the model');
    expect(provider.runs.slice(1).map(run => run.text)).toEqual(asked);
    expect(logs.filter(line => line.includes('"msg":"voice.live_entry.typed_boundary"') && line.includes('"outcome":"audio"'))).toHaveLength(1);
  });

  // Where the transcript lags Send, the host cannot tell which came first, so the late Stop also stops that typed turn.
  it.each(['runs', 'has ended unanswered'])('takes a late Stop that starts before where the audio stood at Send as Stop all, while the typed message %s', async state => {
    const call = await startTrialCall();
    const { service, provider, sessionId, clock } = call;
    const live = speaker(service, sessionId);
    service.emit(sessionId, reflectedAudio(3_000));
    await quiet(200);
    const turn = await sendTyped(call);
    if (state !== 'runs') { turn.fail('upstream is gone'); await quiet(200); }
    live.dan('Delete the old file.', 1_000);
    live.dan(' Stop.', 2_500);
    live.handoff(1, 4_000);
    live.toolCall(1);
    await stoppedInstead(provider, service, sessionId, clock);
    expect(turn.aborted).toBe(state === 'runs');
  });

  // Spoken Stop (#2762). iPhone and Windows share this sideband path; only the Windows scroll differs.
  const stopOutputs = (service: TrialCall['service'], sessionId: string) => service.received(sessionId)
    .filter(frame => frame.type === 'response.item.create' && (frame.item as { type?: string }).type === 'function_call_output')
    .map(frame => JSON.parse((frame.item as { output: string }).output) as Record<string, unknown>);
  const sayStop = async (live: ReturnType<typeof speaker>, clock: TrialCall['clock'], at: number, words = ' Stop.') => {
    live.dan(words, at);
    await quiet(200);
    clock.advance(LIVE_STOP_OPEN_MS);
  };

  it('a spoken Stop ends all running work at once, unrelated tasks included, runs nothing again, keeps the call and runs what he asks next', async () => {
    const { service, provider, device, sessionId, clock } = await startTrialCall();
    const live = speaker(service, sessionId);
    live.dan('Find the flights.', 1_000);
    live.handoff(1, 2_000);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the first task');
    // An unrelated spoken task and a typed one wait behind it.
    live.dan(' Add milk to the list.', 4_000);
    live.handoff(2, 5_000);
    live.toolCall(2);
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('What is next?');
    await device.waitFor(() => device.of('jarvis.live.work.started').length === 3, 'three items listed');

    await sayStop(live, clock, 8_000);
    await device.waitFor(() => device.of('jarvis.live.work.finished').length === 3, 'every item ended');
    expect(device.of('jarvis.live.work.finished').map(frame => frame.outcome)).toEqual(['stopped', 'stopped', 'stopped']);
    expect(provider.runs[0]!.aborted).toBe(true);
    // Honest: the dispatched one may have had an effect, the queued one never started.
    expect(stopOutputs(service, sessionId).map(output => output.status)).toEqual(['interrupted_after_dispatch', 'cancelled_before_dispatch']);

    // The model asks again for what was stopped: nothing runs, and the model is not continued for it.
    live.handoff(3, 9_500);
    live.toolCall(3);
    await until(() => stopOutputs(service, sessionId).length === 3, 'the repeat answered');
    expect(stopOutputs(service, sessionId)[2]).toMatchObject({ status: 'cancelled_before_dispatch' });
    await quiet();
    expect(service.received(sessionId).some(frame => frame.type === 'response.create')).toBe(false);
    expect(provider.runs).toHaveLength(1);
    expect(device.state()).toBe('live');
    expect(device.of('jarvis.live.control.result')).toEqual([]);

    live.dan(' Check my calendar.', 12_000);
    live.handoff(4, 13_000);
    live.toolCall(4);
    await until(() => provider.runs.length === 2, 'the work asked after Stop');
    expect(provider.runs[1]!.text).toBe('Check my calendar.');
    expect(provider.runs[1]!.aborted).toBe(false);
  });

  it('decides a Stop still being waited out before a call that would run its request, so it never dispatches', async () => {
    const { service, provider, sessionId, clock } = await startTrialCall();
    const live = speaker(service, sessionId);
    live.dan('Send the mail.', 1_000);
    live.dan(' Stop.', 2_000);
    live.handoff(1, 2_900);
    live.toolCall(1);
    await quiet(200);
    expect(provider.runs).toHaveLength(0);
    clock.advance(LIVE_STOP_CLOSED_MS);
    await until(() => stopOutputs(service, sessionId).length === 1, 'the call answered');
    expect(stopOutputs(service, sessionId)[0]).toMatchObject({ status: 'cancelled_before_dispatch' });
    expect(provider.runs).toHaveLength(0);
  });

  it.each(['Don’t stop.', 'Stop the timer.', 'Stop ikke.', 'Stop musikken.', 'Find the bus stop.'])(
    'keeps running work when Dan says %j', async said => {
      const { service, provider, device, sessionId, clock } = await startTrialCall();
      const live = speaker(service, sessionId);
      live.dan('Find the flights.', 1_000);
      live.handoff(1, 2_000);
      live.toolCall(1);
      await until(() => provider.runs.length === 1, 'the task');
      await sayStop(live, clock, 5_000, ` ${said}`);
      await quiet();
      expect(provider.runs[0]!.aborted).toBe(false);
      expect(device.of('jarvis.live.work.finished')).toEqual([]);
    });

  it('stops the scroll running on a shared Windows tab once, whoever started it, with the lookup behind it', async () => {
    const shared = { tabId: `web-${randomUUID()}`, grant: randomUUID(), frames: [] as WindowsBrowserFrame[] };
    const { service, provider, sessionId, windows, clock } = await startTrialCall({ scope: 'windows', windowsApp: { commands: [], shared } });
    await windows!.scroll!();
    const live = speaker(service, sessionId);
    live.dan('Who organized yesterday\'s meeting?', 1_000);
    live.handoff(1, 2_000);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the running lookup');
    await sayStop(live, clock, 5_000);
    await until(() => shared.frames.length === 2, 'the scroll stop');
    await quiet();
    expect(shared.frames.map(frame => frame.kind === 'act' && frame.input.mode)).toEqual(['continuous', 'stop']);
    expect(provider.runs[0]!.aborted).toBe(true);
  });

  it.each(['a spoken Stop', 'a tapped Stop all'])('%s ends a waiting watch on what Dan shares', async how => {
    const { service, sessionId, device, clock } = await startTrialCall({
      shareCamera: true,
      reflexClassifier: { classify: async () => ({ addressed: false, intent: 'question', confidence: 0, needsConfirmation: false, wholeRequest: false, target: null }) },
    });
    const live = speaker(service, sessionId);
    const callTool = (n: number, offset: number, name: string, args: Record<string, unknown>) => {
      service.emit(sessionId, { type: 'session.delegation.created', offset_ms: offset, delegation: { id: `delegation-${n}`, type: 'delegation', target: 'responses', response_id: `resp_${n}` } });
      service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${n}`, name, arguments: JSON.stringify(args) } } });
      service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.completed' } });
    };
    live.dan('Tell me when the light turns green.', 1_000);
    callTool(1, 2_000, LIVE_TOOL_WATCH_FOR_CHANGE, { source: 'camera', then: 'respond' });
    await until(() => stopOutputs(service, sessionId).length === 1, 'the watch');
    expect(stopOutputs(service, sessionId)[0]).toMatchObject({ status: 'armed' });
    if (how === 'a spoken Stop') await sayStop(live, clock, 5_000);
    else await device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
    await quiet();
    callTool(2, 8_000, LIVE_TOOL_REPORT_OBSERVATION, { source: 'camera', observation: 'The light is green.' });
    await until(() => stopOutputs(service, sessionId).length === 2, 'the report');
    expect(stopOutputs(service, sessionId)[1]).toEqual({ ok: true, status: 'noted' });
  });

  it('keeps the boundary where a typed message was first sent when its frame arrives twice', async () => {
    const call = await startTrialCall();
    const { service, provider, device, sessionId } = call;
    const live = speaker(service, sessionId);
    live.dan('Delete the old file.', 1_000);
    await quiet();
    const turn = await sendTyped(call);
    live.dan('Add milk.', 5_200);
    await quiet();
    device.sendRaw(JSON.stringify({ type: TYPED, clientMessageId: typedId(1), text: 'What is next?' }));
    await device.waitFor(() => device.of(`${TYPED}.receipt`).length === 2, 'the second receipt');
    expect(device.of(`${TYPED}.receipt`)[1]).toMatchObject({ status: 'accepted' });
    live.dan(' Please.', 7_000);
    live.handoff(1, 8_000);
    live.toolCall(1);
    await quiet(200);
    turn.fail('upstream is gone');
    await until(() => provider.runs.length === 2, 'the spoken turn');
    expect(provider.runs[1]!.text).toBe('Add milk. Please.');
  });

  it('takes nothing from before a reconnect, whose new session counts its timeline from zero', async () => {
    const call = await startTrialCall();
    const { service, provider, device, sessionId } = call;
    const first = speaker(service, sessionId);
    first.dan('Call Mum.', 100);
    first.handoff(1, 1_000);
    first.toolCall(1);
    await until(() => provider.runs.length === 1, 'the first spoken turn');
    provider.runs[0]!.finish('Calling.');
    first.dan(' Delete the old file.', 3_000);
    service.closeSession(sessionId, 'connection_lost');
    await device.waitFor(() => device.state() === 'between', 'the epoch to end');
    const second = await offerAgain(call);
    second.dan('What is next?', 100);
    second.handoff(2, 8_000);
    second.toolCall(2);
    await until(() => provider.runs.length === 2, 'the second spoken turn');
    expect(provider.runs[1]!.text).toBe('What is next?');
  });

  it('keeps what a replaced session still sends out of the new session\'s request and its saved message', async () => {
    const call = await startTrialCall();
    const { service, store, provider, device, sessionId } = call;
    const first = speaker(service, sessionId);
    const second = await offerAgain(call);
    // The replaced session's sideband stays up until its `session.closed`.
    first.dan(' Delete my mail.', 3_000);
    first.jarvis('Done.', 1_500);
    first.handoff(9, 2_500);
    first.toolCall(9);
    await quiet(200);
    second.dan('What is', 1_000);
    second.dan(' on my calendar?', 5_000);
    second.handoff(1, 6_000);
    second.toolCall(1);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    expect(provider.runs[0]!.text).toBe('What is on my calendar?');
    expect(store.messages.find(message => message.id === provider.runs[0]!.messageId)?.text).toBe('What is on my calendar?');
    provider.runs[0]!.finish('Nothing today.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('And tomorrow?');
    await until(() => provider.runs.length === 2, 'the follow-up');
    expect(provider.runs[1]!.earlierTurns).toBe('Dan: What is on my calendar?\nJarvis: Nothing today.');
    // Both sessions' words are still in History, as separate messages.
    expect(store.messages.filter(message => message.role === 'dan').map(message => message.text)).toEqual(['Delete my mail.', 'What is on my calendar?', 'And tomorrow?']);
  });

  it('takes what a replaced session sends again once, its late words too, and the same words in the new session as new', async () => {
    const call = await startTrialCall();
    const { service, store, provider, device, sessionId } = call;
    const first = speaker(service, sessionId);
    const exchange = (live: ReturnType<typeof speaker>) => {
      live.dan('Do not send it.', 30_000);
      live.jarvis('Okay.', 31_000);
    };
    exchange(first);
    await quiet(200);
    const second = await offerAgain(call);
    // The replaced session sends both again, then words it had not sent before, twice.
    exchange(first);
    for (let delivery = 0; delivery < 2; delivery += 1) {
      first.dan('Or call.', 33_000);
      first.jarvis('Sure.', 35_000);
    }
    // The same words at the same times are said again in the new session.
    exchange(second);
    await quiet(200);
    // A typed message has everything said so far saved ahead of it.
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('And tomorrow?');
    await until(() => provider.runs.length === 1, 'the follow-up');
    expect(store.messages.map(message => `${message.role}: ${message.text}`)).toEqual([
      'dan: Do not send it.', 'jarvis: Okay.',
      'dan: Or call.', 'jarvis: Sure.',
      'dan: Do not send it.', 'jarvis: Okay.',
      'dan: And tomorrow?',
    ]);
  });

  it('never takes the place in time a replaced session gave a delegation id for the new session\'s own', async () => {
    const call = await startTrialCall();
    const { service, store, provider, sessionId } = call;
    const first = speaker(service, sessionId);
    const second = await offerAgain(call);
    // The replaced session still sends a request, under the id the new session uses next and with no tool call of its own.
    first.dan('Delete my mail.', 100);
    first.handoff(1, 3_000);
    await quiet(200);
    second.jarvis('I am back.', 200);
    second.dan('Do not delete my mail.', 1_200);
    second.handoff(1, 3_000);
    second.toolCall(1);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    expect(provider.runs[0]!.text).toBe('Do not delete my mail.');
    expect(store.messages.find(message => message.id === provider.runs[0]!.messageId)?.text).toBe('Do not delete my mail.');
  });

  it('keeps a delegation and call id that a reconnect reuses apart from the lost session\'s own lookup', async () => {
    const call = await startTrialCall();
    const { service, store, provider, device, sessionId } = call;
    const first = speaker(service, sessionId);
    first.dan('Call Mum.', 100);
    first.handoff(1, 1_000);
    first.toolCall(1);
    await until(() => provider.runs.length === 1, 'the first spoken turn');
    const second = await offerAgain(call);
    // The lost session's lookup is still running: stopping it still reaches its PI turn.
    device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
    await until(() => provider.runs[0]!.aborted, 'the retained lookup to stop');
    second.dan('Do not call anyone.', 100);
    second.handoff(1, 1_000);
    second.toolCall(1);
    await until(() => provider.runs.length === 2, 'the second spoken turn');
    expect(provider.runs[1]!.text).toBe('Do not call anyone.');
    expect(provider.runs[1]!.messageId).not.toBe(provider.runs[0]!.messageId);
    expect(store.messages.find(message => message.id === provider.runs[1]!.messageId)?.text).toBe('Do not call anyone.');
    provider.runs[1]!.finish('Nobody was called.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    expect(store.messages.find(message => message.model === 'pi')).toMatchObject({ text: 'Nobody was called.', replyToTurnId: provider.runs[1]!.messageId });
  });

  it('keeps the new session\'s reply when a replaced session says the same words late on its own timeline', async () => {
    const call = await startTrialCall();
    const { service, store, provider, clock, sessionId } = call;
    const first = speaker(service, sessionId);
    const second = await offerAgain(call);
    second.dan('Is the file ready?', 100);
    second.handoff(1, 1_000);
    second.toolCall(1);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    provider.runs[0]!.finish('It is ready.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    second.dan('What about the second file?', 1_600);
    first.jarvis('It is ready.', 30_000);
    await quiet(200);
    clock.advance(LIVE_SPEECH_QUIET_MS);
    // The replaced session confirms its close; otherwise its bounded cleanup, on the manual clock, would still be running at teardown.
    service.closeSession(sessionId, 'requested');
    await quiet(200);
    second.jarvis('It is ready', 2_800);
    await quiet(200);
    clock.advance(LIVE_SPEECH_QUIET_MS);
    await until(() => store.messages.some(message => message.text === 'It is ready'), 'the new session\'s reply saved');
    const texts = store.messages.map(message => message.text);
    expect(texts.indexOf('It is ready')).toBeGreaterThan(texts.indexOf('What about the second file?'));
    expect(store.messages.filter(message => message.model === 'gpt-live-1.2').map(message => message.text)).toEqual(['It is ready.', 'It is ready']);
  });

  // Dan says calendar at 1000 and mail at 4000; Jarvis greets at 2200 and replies at 4900, less than a speech gap apart. Handoff
  // and call 1 are the calendar's, 2 the mail's. `quiet` lets what Jarvis has said be saved.
  it.each([
    ['Jarvis is transcribed after both and the calendar handoff comes after the mail lookup', 'calendar mail H2 greeting reply T2 H1 T1'],
    ['Jarvis is transcribed after both and the calls come in order', 'calendar mail H1 H2 greeting reply T1 T2'],
    ['Jarvis is transcribed before either handoff', 'calendar mail greeting reply H2 T2 H1 T1'],
    ['Jarvis is transcribed before either request', 'greeting reply calendar mail H2 T2 H1 T1'],
    ['Jarvis is transcribed between the two requests and his words', 'calendar greeting reply mail H2 T2 H1 T1'],
    ['Jarvis is saved before either request is transcribed', 'greeting reply quiet calendar mail H2 T2 H1 T1'],
    ['everything comes in timeline order', 'calendar H1 greeting mail H2 reply T1 T2'],
    ['Jarvis replies over the end of his words', 'calendar mail H2 greeting earlyReply T2 H1 T1'],
    ['Jarvis talks over the first request and its handoff comes after the mail lookup', 'calendar mail H2 talkOver reply T2 H1 T1'],
  ])('saves and quotes each request once when %s', async (_name, order) => {
    const { service, store, provider, device, sessionId, clock } = await startTrialCall();
    const live = speaker(service, sessionId);
    const asked = ['Check my calendar.', 'Check my mail.'];
    const speech = () => store.messages.filter(message => message.model !== 'pi').map(message => `${message.role}: ${message.text}`);
    const steps: Record<string, () => void> = {
      calendar: () => live.dan(asked[0]!, 1_000),
      mail: () => live.dan(asked[1]!, 4_000),
      greeting: () => live.jarvis('How can I help?', 2_200),
      reply: () => live.jarvis('Sure.', 4_900),
      earlyReply: () => live.jarvis('Sure.', 4_500),
      talkOver: () => live.jarvis('How can I help?', 1_200),
      H1: () => live.handoff(1, 1_900),
      H2: () => live.handoff(2, 4_850),
    };
    let calls = 0;
    for (const step of order.split(' ')) {
      if (step === 'quiet') {
        await quiet(200);
        clock.advance(LIVE_SPEECH_QUIET_MS);
        await until(() => store.messages.length === 1, 'the speech saved');
      } else if (step.startsWith('T')) {
        live.toolCall(Number(step.slice(1)));
        calls += 1;
        await until(() => provider.runs.length === calls, 'the spoken turn');
        provider.runs[calls - 1]!.finish(`Answer ${calls}.`);
        await until(() => store.messages.some(message => message.text === `Answer ${calls}.`), 'the answer stored');
      } else steps[step]!();
    }
    await quiet(200);
    const said = store.messages.filter(message => message.role === 'dan');
    expect(said.map(message => message.text)).toEqual(asked);
    expect(provider.runs.map(run => run.text).sort()).toEqual(asked);
    for (const run of provider.runs) expect(run.messageId).toBe(said.find(message => message.text === run.text)?.id);
    if (!order.includes('quiet')) {
      expect(speech()).toEqual([`dan: ${asked[0]}`, 'jarvis: How can I help?', `dan: ${asked[1]}`, 'jarvis: Sure.']);
    }

    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('And tomorrow?');
    await until(() => provider.runs.length === 3, 'the follow-up');
    expect(provider.runs[2]!.earlierTurns!.split('\n').filter(line => line.startsWith('Dan:')))
      .toEqual(asked.map(text => `Dan: ${text}`));
  });

  // The mail's handoff and call arrive before anything of Jarvis's, so that one run is given both requests and the calendar's own
  // call finds its words taken.
  it.each([
    ['is still running', { earlierStatus: 'pending', outcomeUnknown: true }],
    ['succeeds', { earlierStatus: 'completed' }],
    ['fails', { earlierStatus: 'failed', outcomeUnknown: true }],
    ['is stopped', { earlierStatus: 'stopped', outcomeUnknown: true }],
  ] as const)('says what became of the run that took an overtaken request\'s words when it %s, and runs them no more', async (how, became) => {
    const { service, provider, device, sessionId } = await startTrialCall();
    const live = speaker(service, sessionId);
    const output = (call: string) => service.received(sessionId)
      .map(frame => frame.item as { type?: string; call_id?: string; output?: string } | undefined)
      .find(item => item?.type === 'function_call_output' && item.call_id === call)?.output;
    live.dan('Check my calendar.', 1_000);
    live.dan(' Check my mail.', 4_000);
    live.handoff(2, 4_850);
    live.toolCall(2);
    await until(() => provider.runs.length === 1, 'the combined turn');
    expect(provider.runs[0]!.text).toBe('Check my calendar. Check my mail.');
    if (how === 'succeeds') provider.runs[0]!.finish('Two meetings, no new mail.');
    if (how === 'fails') provider.runs[0]!.fail(new Error('provider unavailable'));
    if (how === 'is stopped') await device.control('jarvis.live.stop', { target: { kind: 'work', delegationId: 'delegation-2' } });
    if (how !== 'is still running') await until(() => output('call-2') !== undefined, 'the first answer');

    live.handoff(1, 1_900);
    live.toolCall(1);
    await until(() => output('call-1') !== undefined, 'the overtaken call\'s answer');
    const answer = JSON.parse(output('call-1')!) as Record<string, unknown>;
    expect(answer).toMatchObject({ ok: false, status: 'already_executed', doNotRetry: true, ...became });
    expect(answer.outcomeUnknown).toBe('outcomeUnknown' in became ? true : undefined);
    await quiet(200);
    expect(provider.runs).toHaveLength(1);
  });

  // Jarvis speaks on through the pause inside his sentence, so part of its speech has none of his words over it.
  it.each(['before', 'after'])('keeps a sentence Jarvis spoke over whole when Jarvis is transcribed %s it', async when => {
    const { service, store, provider, sessionId } = await startTrialCall();
    const live = speaker(service, sessionId);
    const jarvis = () => { live.jarvis('I see', 1_500); live.jarvis(' a file.', 2_300); };
    if (when === 'before') jarvis();
    live.dan('Check', 1_000);
    live.dan(' my mail.', 3_100);
    if (when === 'after') jarvis();
    live.handoff(1, 4_000);
    live.toolCall(1);
    await until(() => provider.runs.length === 1, 'the spoken turn');
    provider.runs[0]!.finish('Here it is.');
    await until(() => store.messages.some(message => message.model === 'pi'), 'the answer stored');
    await quiet(200);
    expect(store.messages.map(message => `${message.role}: ${message.text}`)).toEqual([
      'dan: Check my mail.', 'jarvis: I see a file.', 'jarvis: Here it is.',
    ]);
    expect(provider.runs[0]!.messageId).toBe(store.messages[0]!.id);
  });

  it.each(['connection_lost', 'sideband_lost'])('keeps each spoken reply exactly once, a short Yes still being said included, when %s ends in session_lost', async loss => {
    const logs: string[] = [];
    const { service, store, provider, device, sessionId, clock, commentary } = await startTrialCall({ logs });
    const addMessage = store.store.addMessage.bind(store.store);
    const inputs: Array<Parameters<typeof addMessage>[0]> = [];
    (store.store as { addMessage: typeof addMessage }).addMessage = async input => { inputs.push(input); return addMessage(input); };
    const lines = () => store.messages.map(message => `${message.role}/${message.model ?? '-'}: ${message.text}`);

    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('Is the dentist booked?');
    await until(() => provider.runs.length === 1, 'the typed turn');
    provider.runs[0]!.finish('Yes, it is on your calendar.');
    await until(() => commentary().length === 1, 'the answer written to Foundry');
    service.emit(sessionId, { type: 'session.output_transcript.delta', delta: 'The dentist is all set.', start_ms: 1_000, end_ms: 1_800 });
    service.emit(sessionId, { type: 'session.input_transcript.delta', delta: 'Is the door closed?', start_ms: 5_000, end_ms: 5_800 });
    await until(() => store.messages.length === 3, 'the first reply stored when Dan takes over');
    service.emit(sessionId, { type: 'session.output_transcript.delta', delta: 'Yes.', start_ms: 6_000, end_ms: 6_800 });
    await quiet(200);
    expect(store.messages).toHaveLength(3);

    if (loss === 'connection_lost') {
      service.closeSession(sessionId, 'connection_lost');
    } else {
      service.dropSideband(sessionId);
      await device.waitFor(() => device.of('jarvis.live.state').some(frame => frame.state === 'degraded'), 'degraded');
    }
    // Stored at the loss itself: the manual clock has not moved, so no quiet timer fired and the host has not given up yet.
    await until(() => store.messages.length === 5, 'the open reply stored at the loss');
    expect(device.of('jarvis.live.ended')).toEqual([]);
    if (loss === 'sideband_lost') {
      for (let i = 0; i < 3; i += 1) service.failNextAttach(503);
      await until(() => {
        if (device.state() === 'between') return true;
        clock.advance(250);
        return false;
      }, 'the epoch to end');
    } else await device.waitFor(() => device.state() === 'between', 'the epoch to end');
    await until(() => {
      if (device.of('jarvis.live.ended').length === 1) return true;
      clock.advance(PROPOSED_LIVE_BOUNDS.reofferMs);
      return false;
    }, 'session_lost');
    expect(device.of('jarvis.live.ended')).toEqual([expect.objectContaining({ reason: 'session_lost' })]);
    await quiet(200);
    // The call is over, the conversation is kept for Dan's return.
    expect(store.ended).toEqual([]);
    expect(lines()).toEqual([
      'dan/-: Is the dentist booked?',
      'jarvis/-: Yes, it is on your calendar.',
      'jarvis/gpt-live-1.2: The dentist is all set.',
      'dan/-: Is the door closed?',
      'jarvis/gpt-live-1.2: Yes.',
    ]);
    const replies = inputs.filter(input => input.sourceItemId?.startsWith('live-speech:'));
    expect(replies.map(input => input.text)).toEqual(['The dentist is all set.', 'Yes.']);
    expect(replies[1]).toMatchObject({ role: 'jarvis', allowEndedSession: true });
    expect(logs.join('')).toContain('"msg":"voice.live_entry.speech_stored"');
    expect(logs.join('')).not.toContain('all set');
    expect(logs.join('')).not.toContain('door');
    if (loss === 'sideband_lost') {
      // The unreachable session's bounded cleanup runs on the manual clock; let it finish before the app closes.
      await until(() => {
        if (logs.join('').includes('voice.live_entry.orphan_unconfirmed') || logs.join('').includes('voice.live_entry.orphan_closed')) return true;
        clock.advance(250);
        return false;
      }, 'the orphan cleanup');
    }
  });

  it('stores PI\'s answer to a spoken question only while Dan\'s job is current, and keeps his next question after it in History', async () => {
    const { service, store, provider, device, sessionId } = await startTrialCall();
    const speak = (n: number, words: string, at: number) => {
      service.emit(sessionId, { type: 'session.input_transcript.delta', delta: words, start_ms: at, end_ms: at + 800 });
      service.emit(sessionId, { type: 'session.delegation.created', offset_ms: at + 900, delegation: { id: `delegation-${n}`, type: 'delegation', target: 'responses', response_id: `resp_${n}` } });
      service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${n}`, name: 'ask_jarvis', arguments: '{"request":"x"}' } } });
      service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.completed' } });
    };
    const roles = () => store.messages.map(message => message.role);

    // The answer's write is held: Dan's next question is not stored before it, so History keeps the order he spoke and PI answered in.
    const addMessage = store.store.addMessage.bind(store.store);
    let releaseAnswer: () => void = () => undefined;
    const answerHeld = new Promise<void>(resolve => { releaseAnswer = resolve; });
    let held = false;
    (store.store as { addMessage: typeof addMessage }).addMessage = async input => {
      if (input.role === 'jarvis' && !held) { held = true; await answerHeld; }
      return addMessage(input);
    };
    speak(1, 'What is on my calendar?', 100);
    await until(() => provider.runs.length === 1, 'the first spoken turn');
    provider.runs[0]!.finish('Two meetings today.');
    await until(() => held, 'the answer write to start');
    speak(2, 'And tomorrow?', 2_000);
    await quiet();
    expect(provider.runs).toHaveLength(1);
    expect(roles()).toEqual(['dan']);
    releaseAnswer();
    await until(() => provider.runs.length === 2, 'the second spoken turn');
    expect(roles()).toEqual(['dan', 'jarvis', 'dan']);

    // A failure is no answer, and neither is a result that arrives after Dan stopped the lookup by name: only his words are kept.
    provider.runs[1]!.fail('provider unavailable');
    speak(3, 'Anything after that?', 4_000);
    await until(() => provider.runs.length === 3, 'the third spoken turn');
    const stop = device.control('jarvis.live.stop', { target: { kind: 'work', delegationId: 'delegation-3' } });
    await device.waitFor(() => device.results.has(stop), 'the stop result');
    expect(device.results.get(stop)!.result).toMatchObject({ status: 'applied' });
    provider.runs[2]!.finish('Nothing after that.');
    await quiet();
    expect(roles()).toEqual(['dan', 'jarvis', 'dan', 'dan']);
    expect(store.messages.filter(message => message.role === 'jarvis')).toEqual([expect.objectContaining({ text: 'Two meetings today.', model: 'pi', replyToTurnId: '1' })]);
    expect(device.closedWith()).toBeUndefined();
  });

  it('gives each PI turn the owner\'s proactive context and the verified earlier turns, never the model\'s speech or a turn that did not answer', async () => {
    const proactiveRead = vi.fn(async (owner: string) => (owner === ownerId ? 'Jarvis told Dan: the ten o\'clock moved to eleven.' : undefined));
    const { provider, device, commentary } = await startTrialCall({ proactiveRead });
    await device.waitFor(() => device.typed.view().ready, 'typed ready');

    // The first turn has the proactive note for this owner and nothing earlier.
    device.sendTyped('What is next today?');
    await until(() => provider.runs.length === 1, 'the first turn');
    expect(provider.runs[0]).toMatchObject({ proactiveContext: 'Jarvis told Dan: the ten o\'clock moved to eleven.', earlierTurns: undefined });
    expect(proactiveRead.mock.calls.every(([owner]) => owner === ownerId)).toBe(true);
    provider.runs[0]!.finish('Your next meeting is at eleven.');
    await until(() => commentary().length === 1, 'the first answer');

    // The second turn sees Dan's words and PI's answer to the first, in order, and not its own words.
    device.sendTyped('And after that?');
    await until(() => provider.runs.length === 2, 'the second turn');
    expect(provider.runs[1]!.earlierTurns).toBe('Dan: What is next today?\nJarvis: Your next meeting is at eleven.');
    provider.runs[1]!.fail('provider unavailable');
    await until(() => device.of('jarvis.live.work.finished').length === 2, 'the failed turn reported');

    // A turn that did not answer leaves Dan's question, and no Jarvis line for it.
    device.sendTyped('Anything else?');
    await until(() => provider.runs.length === 3, 'the third turn');
    expect(provider.runs[2]!.earlierTurns).toBe('Dan: What is next today?\nJarvis: Your next meeting is at eleven.\nDan: And after that?');
  });

  it('goes on without the proactive context when it cannot be read', async () => {
    const { provider, device } = await startTrialCall({ proactiveRead: () => Promise.reject(new Error('private detail')) });
    await device.waitFor(() => device.typed.view().ready, 'typed ready');
    device.sendTyped('What is next today?');
    await until(() => provider.runs.length === 1, 'the turn runs without it');
    expect(provider.runs[0]!.proactiveContext).toBeUndefined();
    expect(device.closedWith()).toBeUndefined();
  });

  // The session body the fake Foundry receives when each device places a call. SIMULATED: Foundry; no Azure service or model is reached.
  describe('the saved Live preferences', () => {
    const preferences = (values: Record<string, unknown>) => {
      const stored = new Map([[VOICE_SETTINGS_STORAGE_KEY, JSON.stringify({ shared: { voice: 'ash' }, windows: {}, iphone: {}, updatedAt: null, ...values })]]);
      const store = { read: async () => ({}), readInternal: async (key: string) => stored.get(key), write: async () => undefined } as unknown as SettingsStore;
      return { stored, store };
    };
    const modelCatalogue = { read: async () => ({ source: 'arm' as const, deployments: [{
      name: 'fake-backend-deployment', model: 'gpt-6-sol', version: '1', sku: 'GlobalStandard', capacity: 1,
      capabilities: ['chat' as const], reasoningEfforts: ['low' as const, 'high' as const],
    }] }) };
    const chosen = { voiceModel: 'live', live: { voice: 'marin', reasoningEffort: 'high', verbosity: 'low' } };
    const responsesOf = (session: Record<string, unknown>) => (session.delegation as { responses: Record<string, unknown> }).responses;
    const hangUp = async (device: LiveDevice) => {
      device.end();
      await device.waitFor(() => device.state() === 'ended', 'the ended call');
    };

    it('sends the shared choices with a call from either device', async () => {
      const { store } = preferences({ shared: chosen });
      for (const scope of ['windows', 'iphone'] as const) {
        const { service } = await startTrialCall({ scope, settingsStore: store, modelCatalogue });
        const [{ session }] = service.creates as [{ session: Record<string, unknown> }];
        expect(session.audio).toEqual({ output: { voice: 'marin' } });
        expect(responsesOf(session)).toMatchObject({ reasoning: { effort: 'high' }, text: { verbosity: 'low' } });
      }
    });

    it('keeps a call on what it started with across a reconnect, and sends a saved change, effort as it is, with the next call', async () => {
      const { stored, store } = preferences({});
      const { service, device, dial } = await startTrialCall({ settingsStore: store, modelCatalogue });
      expect(service.creates[0]!.session).not.toHaveProperty('audio');

      stored.set(VOICE_SETTINGS_STORAGE_KEY, JSON.stringify({ shared: { live: { voice: 'marin', reasoningEffort: 'medium', verbosity: 'high' } }, windows: {}, iphone: {}, updatedAt: null }));
      device.offer(offerSdp(2));
      await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the reconnect');
      expect(service.creates[1]!.session).toEqual(service.creates[0]!.session);

      await hangUp(device);
      await dial();
      const next = service.creates[2]!.session;
      expect(next.audio).toEqual({ output: { voice: 'marin' } });
      // The deployment lists only low and high: the saved effort is sent as it is.
      expect(responsesOf(next)).toMatchObject({ reasoning: { effort: 'medium' }, text: { verbosity: 'high' } });
    });

    it('refuses a new call, with no Foundry session on other values, when the saved settings cannot be read', async () => {
      const { stored, store } = preferences({ shared: chosen });
      const logs: string[] = [];
      const { service, device, dial } = await startTrialCall({ settingsStore: store, modelCatalogue, logs });

      stored.set(VOICE_SETTINGS_STORAGE_KEY, '{');
      device.offer(offerSdp(2));
      await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the reconnect of the running call');
      await hangUp(device);
      const next = await dial(asked => asked.of('jarvis.live.refused').length === 1);
      expect(next.of('jarvis.live.refused')).toEqual([{ type: 'jarvis.live.refused', status: 'fallback', reason: 'create_failed' }]);
      expect(service.creates).toHaveLength(2);
      expect(logs.join('')).toContain('live_settings_unreadable');
    });

    // The backend deployment the Live trial is configured with in production. SIMULATED: the ARM listing, Foundry and both devices.
    it('offers what gpt-6-luna takes and carries either device\'s choice into the other\'s next call', async () => {
      const modelCatalogue = createArmModelCatalogueReader({
        resourceId: '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/acct',
        getToken: async () => 'arm-token',
        fetcher: (async () => new Response(JSON.stringify({ value: [{
          name: 'gpt-6-luna', sku: { name: 'GlobalStandard', capacity: 100 },
          properties: {
            provisioningState: 'Succeeded',
            model: { format: 'OpenAI', name: 'gpt-6-luna', version: '2026-01-01', capabilities: { chatCompletion: 'true', responses: 'true' } },
          },
        }] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
      });
      const stored = new Map<string, string>();
      const settingsStore = {
        read: async () => ({}),
        readInternal: async (key: string) => stored.get(key),
        compareAndWriteInternal: async (key: string, expected: string | undefined, value: string) => {
          if (stored.get(key) !== expected) return { ok: false, current: stored.get(key) };
          stored.set(key, value);
          return { ok: true };
        },
      } as unknown as SettingsStore;
      const call = (scope: 'windows' | 'iphone') =>
        startTrialCall({ scope, settingsStore, modelCatalogue, backendDeployment: 'gpt-6-luna' });
      const save = async (app: ReturnType<typeof buildApp>, scope: 'windows' | 'iphone', live: Record<string, string>) => {
        const url = `/settings/voice?scope=${scope}&version=4`;
        const headers = { authorization: `Bearer ${scope === 'windows' ? windowsToken : iphoneToken}` };
        const current = (await app.inject({ method: 'GET', url, headers })).json();
        expect(current.options.live).toMatchObject({
          reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'], verbosities: ['low', 'medium', 'high'],
        });
        const saved = await app.inject({ method: 'PATCH', url, headers, payload: { expectedRevision: current.revision, live } });
        expect(saved.statusCode).toBe(200);
      };

      const windows = await call('windows');
      await save(windows.app, 'windows', { reasoningEffort: 'none', verbosity: 'high' });
      const iphone = await call('iphone');
      expect(responsesOf(iphone.service.creates[0]!.session)).toMatchObject({ reasoning: { effort: 'none' }, text: { verbosity: 'high' } });

      await save(iphone.app, 'windows', { reasoningEffort: 'xhigh', verbosity: 'low' });
      // Saving does not touch the call that is running, and neither does its own reconnect; the next call takes the change.
      expect(iphone.service.received(iphone.sessionId).map(frame => frame.type)).not.toContain('session.update');
      iphone.device.offer(offerSdp(2));
      await iphone.device.waitFor(() => iphone.device.of('jarvis.live.ready').length === 2, 'the reconnect');
      expect(responsesOf(iphone.service.creates[1]!.session)).toMatchObject({ reasoning: { effort: 'none' }, text: { verbosity: 'high' } });
      await hangUp(iphone.device);
      await iphone.dial();
      expect(responsesOf(iphone.service.creates[2]!.session)).toMatchObject({ reasoning: { effort: 'xhigh' }, text: { verbosity: 'low' } });
    });
  });

  // What Dan shares, as the app wires it. REAL: the trial module, the app's Settings read, the session body the fake Foundry receives and the
  // two tools running on the Live host. SIMULATED: Foundry, and every frame the model would send; no model looks at any video here.
  describe('the shared-view tools and the visible Instructions text', () => {
    const settingsWith = (stored: Record<string, string>): SettingsStore => ({ read: async () => stored, write: async () => undefined }) as SettingsStore;
    const toolNames = (session: Record<string, unknown>) => ((session.delegation as { responses: { tools: Array<{ name: string }> } }).responses.tools).map(tool => tool.name);
    const instructionsOf = (session: Record<string, unknown>) => ({
      live: String(session.instructions),
      responses: String((session.delegation as { responses: { instructions: string } }).responses.instructions),
    });
    const baseline = `${buildRealtimeInstructions({ language: 'en' })}\n\n${LIVE_LANGUAGE_CONTINUITY_INSTRUCTION}`;

    it('offers control_windows only to a call whose first offer names a verified Windows desktop, and a spoken navigation reaches it with no PI turn', async () => {
      const commands: Array<Record<string, unknown>> = [];
      const decided: string[] = [];
      const { app, service, provider, sessionId } = await startTrialCall({
        scope: 'windows', windowsApp: { commands },
        reflexClassifier: {
          classify: async (text, targets) => {
            decided.push(text);
            return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
              target: targets.find(({ arguments: args }) => args.operation === 'navigate' && args.page === 'notes') ?? null };
          },
        },
      });
      const session = service.creates[0]!.session;
      expect(toolNames(session)).toEqual(['ask_jarvis', 'control_windows', LIVE_TOOL_WATCH_FOR_CHANGE, LIVE_TOOL_REPORT_OBSERVATION]);
      expect(instructionsOf(session).live.startsWith(buildRealtimeInstructions({ language: 'en', windowsControlAvailable: true }))).toBe(true);
      expect(app.workspaceCommands.isConnected(ownerId)).toBe(true);

      service.emit(sessionId, { type: 'session.input_transcript.delta', delta: 'Open Notes.', start_ms: 0, end_ms: 900 });
      service.emit(sessionId, { type: 'session.delegation.created', offset_ms: 1_000, delegation: { id: 'delegation-1', type: 'delegation', target: 'responses', response_id: 'resp_1' } });
      service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call-1', name: 'control_windows', arguments: '{"request":"model paraphrase"}' } } });
      service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.completed' } });
      const output = () => service.received(sessionId).find(frame => frame.type === 'response.item.create' && (frame.item as { type?: string }).type === 'function_call_output');
      await until(() => output() !== undefined, 'the control result');
      expect(JSON.parse(String((output()!.item as { output: unknown }).output))).toMatchObject({ ok: true, status: 'completed' });
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({ operation: 'navigate', page: 'notes' });
      expect(decided).toEqual(['Open Notes.']);
      expect(provider.runs).toEqual([]);
    });

    it.each([
      ['during a screen share', true],
      ['on an audio-only call', false],
    ])('runs a spoken Windows command %s on Dan\'s PC, and Stop cancels the pending one with no further input', async (_name, video) => {
      const commands: Array<Record<string, unknown>> = [];
      const decided: string[] = [];
      let choose: ((decision: PcActDecision) => void) | undefined;
      let pc!: FakePc;
      const { service, provider, device, sessionId } = await startTrialCall({
        scope: 'windows', windowsApp: { commands }, reserveVideo: video,
        // Dan's PC is connected before he calls, as the Windows app is.
        beforeDial: (app, lease) => {
          pc = new FakePc(app.workspaceCommands.desktopPc, { owner: ownerId, client: lease });
          pc.attach();
        },
        // The step choice is held until the test releases it, as a slow Decision would.
        pcTools: { pcActPlanner: { decide: () => new Promise<PcActDecision>(resolve => { choose = resolve; }) } },
        reflexClassifier: {
          classify: async (text, targets) => {
            decided.push(text);
            const app = /^Open (Spotify|Notepad)\.$/u.exec(text)?.[1];
            const found = targets.find(({ choice }) => choice === (app ? 'pc_app_open' : 'pc_app_act'));
            return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
              target: found ? { ...found, arguments: { ...found.arguments, ...(app ? { value: app } : { goal: text }) } } : null };
          },
        },
      });
      const offered = service.creates[0]!.session;
      expect(instructionsOf(offered).live).toContain('opening or closing an installed app on this PC');
      expect(JSON.stringify(offered)).toContain('open or close an installed app on this PC, such as Spotify');

      expect(device.of('jarvis.live.ready')[0]).toMatchObject({ video });
      if (video) {
        const share = device.control('jarvis.live.share', { source: 'screen', state: 'started' });
        await device.waitFor(() => device.results.has(share), 'the screen share');
        expect(device.results.get(share)).toMatchObject({ result: { status: 'applied' } });
      }

      const call = (turn: number, offset: number, words = 'Open Notepad.') => {
        service.emit(sessionId, { type: 'session.input_transcript.delta', delta: words, start_ms: offset - 900, end_ms: offset - 100 });
        service.emit(sessionId, { type: 'session.delegation.created', offset_ms: offset, delegation: { id: `delegation-${turn}`, type: 'delegation', target: 'responses', response_id: `resp_${turn}` } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${turn}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${turn}`, name: 'control_windows', arguments: '{"request":"model paraphrase"}' } } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${turn}`, event: { type: 'response.completed' } });
      };
      const outputs = () => service.received(sessionId).filter(frame => frame.type === 'response.item.create' && (frame.item as { type?: string }).type === 'function_call_output')
        .map(frame => frame.item as { call_id: string; output: string });

      call(1, 1_000, 'Open Spotify.');
      await until(() => outputs().length === 1, 'the command receipt');
      expect(pc.commands).toEqual([{ command: 'open_app', arguments: { app: 'Spotify' } }]);
      expect(outputs()[0]!.call_id).toBe('call-1');
      expect(JSON.parse(outputs()[0]!.output)).toMatchObject({ ok: true, status: 'completed', message: 'Opened Spotify.' });

      pc.mode = 'silent';
      call(2, 5_000);
      await until(() => pc.commands.length === 2, 'the pending PC command');
      expect(pc.cancelled).toEqual([]);

      const stop = device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
      // Well inside the PC command timeout, which would cancel too and hide a Stop that does nothing.
      await until(() => pc.cancelled.length === 1, 'the PC cancel');
      await device.waitFor(() => device.results.has(stop), 'the stop result');
      expect(device.results.get(stop)).toMatchObject({ result: {
        status: 'applied', stoppedCallIds: ['call-2'], receipt: { calls: [{ callId: 'call-2', effect: 'unconfirmed' }] },
      } });
      await quiet();
      expect(pc.commands).toHaveLength(2);
      expect(pc.cancelled).toHaveLength(1);
      // The model is told the effect is uncertain, and the stopped turn does not ask it to carry on.
      expect(outputs().map(item => item.call_id)).toEqual(['call-1', 'call-2']);
      expect(JSON.parse(outputs()[1]!.output)).toMatchObject({ ok: false, status: 'interrupted_after_dispatch', uncertainEffect: true });
      expect(types(service.received(sessionId)).filter(type => type === 'response.create')).toHaveLength(1);

      // Stop between steps: a click Decision that arrives afterwards must not become input.
      pc.mode = 'healthy';
      call(3, 9_000, 'Click the File menu.');
      await until(() => choose !== undefined, 'the step choice');
      // No accessible control carries the named word, so the window is checked, read on the PC and observed again first.
      const beforeChoice = ['open_app', 'open_app', 'active_window', 'uia_snapshot', 'uia_snapshot', 'window_text', 'uia_snapshot'];
      expect(pc.commands.map(({ command }) => command)).toEqual(beforeChoice);
      const stopAct = device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
      await device.waitFor(() => device.results.has(stopAct), 'the second stop result');
      expect(device.results.get(stopAct)).toMatchObject({ result: { status: 'applied', stoppedCallIds: ['call-3'] } });
      choose!({ intent: { kind: 'named' as const }, operation: 'click', confidence: 0.99, targetIndex: 1 });
      await quiet();
      expect(pc.commands).toHaveLength(beforeChoice.length);

      expect(commands).toEqual([]);
      expect(provider.runs).toEqual([]);
      expect(decided).toEqual(['Open Spotify.', 'Open Notepad.', 'Click the File menu.']);
      expect(device.state()).toBe('live');
    });

    it.each([
      ['during a screen share', true],
      ['on an audio-only call', false],
    ])('gives PI a spoken compound request once %s, and Stop cancels the handed-off turn', async (_name, video) => {
      const decided: string[] = [];
      const commands: Array<Record<string, unknown>> = [];
      let pc!: FakePc;
      const { service, provider, device, sessionId } = await startTrialCall({
        scope: 'windows', windowsApp: { commands }, reserveVideo: video,
        beforeDial: (app, lease) => {
          pc = new FakePc(app.workspaceCommands.desktopPc, { owner: ownerId, client: lease });
          pc.attach();
        },
        reflexClassifier: {
          classify: async text => {
            decided.push(text);
            return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: false, target: null };
          },
        },
      });
      expect(device.of('jarvis.live.ready')[0]).toMatchObject({ video });
      const call = (turn: number, offset: number) => {
        service.emit(sessionId, { type: 'session.input_transcript.delta', delta: 'Open Notepad and type hello.', start_ms: offset - 900, end_ms: offset - 100 });
        service.emit(sessionId, { type: 'session.delegation.created', offset_ms: offset, delegation: { id: `delegation-${turn}`, type: 'delegation', target: 'responses', response_id: `resp_${turn}` } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${turn}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${turn}`, name: 'control_windows', arguments: '{"request":"model paraphrase"}' } } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${turn}`, event: { type: 'response.completed' } });
      };
      const outputs = () => service.received(sessionId).filter(frame => frame.type === 'response.item.create' && (frame.item as { type?: string }).type === 'function_call_output')
        .map(frame => frame.item as { call_id: string; output: string });

      call(1, 1_000);
      await until(() => provider.runs.length === 1, 'the PI turn');
      expect(provider.runs[0]!.text).toBe('Open Notepad and type hello.');
      provider.runs[0]!.finish('Typed hello in Notepad.');
      await until(() => outputs().length === 1, 'the PI answer');
      expect(outputs()[0]!.call_id).toBe('call-1');
      expect(JSON.parse(outputs()[0]!.output)).toMatchObject({ ok: true, answer: 'Typed hello in Notepad.' });

      call(2, 5_000);
      await until(() => provider.runs.length === 2, 'the second PI turn');
      const stop = device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
      await until(() => provider.runs[1]!.aborted, 'the PI cancel');
      await device.waitFor(() => device.results.has(stop), 'the stop result');
      expect(device.results.get(stop)).toMatchObject({ result: { status: 'applied', stoppedCallIds: ['call-2'] } });
      await quiet();
      expect(provider.runs).toHaveLength(2);
      expect(decided).toHaveLength(2);
      expect(pc.commands).toEqual([]);
      expect(commands).toEqual([]);
      expect(device.state()).toBe('live');
    });

    it('uses the available Live continuation before choosing a Windows launch, and consumes it once', async () => {
      const decided: string[] = [];
      let pc!: FakePc;
      const { service, provider, sessionId } = await startTrialCall({
        scope: 'windows', windowsApp: { commands: [] }, reserveVideo: false, pcTools: {},
        beforeDial: (app, lease) => {
          pc = new FakePc(app.workspaceCommands.desktopPc, { owner: ownerId, client: lease });
          pc.attach();
        },
        reflexClassifier: {
          classify: async (text, targets) => {
            decided.push(text);
            // Simulated Decision would open the app on the prefix alone.
            const app = text === 'Open Outlook' ? 'Outlook' : text === 'Open Spotify.' ? 'Spotify' : undefined;
            const target = targets.find(item => item.choice === 'pc_app_open');
            return { addressed: !!app, intent: 'action', confidence: 0.99, needsConfirmation: false, wholeRequest: true,
              target: app && target ? { ...target, arguments: { ...target.arguments, value: app } } : null };
          },
        },
      });
      const say = (delta: string, start_ms: number) =>
        service.emit(sessionId, { type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 300 });
      const control = (id: string, offset_ms: number, continuation?: string) => {
        service.emit(sessionId, { type: 'session.delegation.created', offset_ms, delegation: { id, type: 'delegation', target: 'responses', response_id: `resp_${id}` } });
        if (continuation) say(continuation, offset_ms + 100);
        service.emit(sessionId, { type: 'response.event', delegation_id: id, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${id}`, name: 'control_windows', arguments: '{"request":"Open Outlook"}' } } });
        service.emit(sessionId, { type: 'response.event', delegation_id: id, event: { type: 'response.completed' } });
      };
      const count = () => service.received(sessionId).filter(frame => frame.type === 'response.item.create').length;
      say('Open Outlook', 100);
      control('first', 500, ", actually don't.");
      await until(() => count() === 1, 'the corrected request');
      expect(pc.commands).toEqual([]);
      expect(decided).toEqual(["Open Outlook, actually don't."]);
      control('again', 1_500);
      await until(() => count() === 2, 'a repeated delegation');
      expect(decided).toHaveLength(1);
      expect(pc.commands).toEqual([]);
      say('Open Spotify.', 3_000);
      control('affirmative', 3_500);
      await until(() => count() === 3, 'one complete affirmative request');
      expect(decided).toEqual(["Open Outlook, actually don't.", 'Open Spotify.']);
      expect(pc.commands).toEqual([{ command: 'open_app', arguments: { app: 'Spotify' } }]);
      expect(provider.runs).toEqual([]);
    });

    it('gives PI the whole sentence once when Dan went on past the delegation, with his correction, and runs none of it again', async () => {
      const decided: string[] = [];
      let pc!: FakePc;
      const { service, provider, device, sessionId } = await startTrialCall({
        scope: 'windows', windowsApp: { commands: [] }, reserveVideo: false,
        beforeDial: (app, lease) => {
          pc = new FakePc(app.workspaceCommands.desktopPc, { owner: ownerId, client: lease });
          pc.attach();
        },
        reflexClassifier: {
          classify: async text => {
            decided.push(text);
            return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: false, target: null };
          },
        },
      });
      const say = (delta: string, start_ms: number) => service.emit(sessionId, { type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 300 });
      const call = (turn: number, offset: number, heardSince: ReadonlyArray<readonly [string, number]> = []) => {
        service.emit(sessionId, { type: 'session.delegation.created', offset_ms: offset, delegation: { id: `delegation-${turn}`, type: 'delegation', target: 'responses', response_id: `resp_${turn}` } });
        for (const [delta, start] of heardSince) say(delta, start);
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${turn}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${turn}`, name: 'control_windows', arguments: '{"request":"model paraphrase"}' } } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${turn}`, event: { type: 'response.completed' } });
      };
      const outputs = () => service.received(sessionId).filter(frame => frame.type === 'response.item.create' && (frame.item as { type?: string }).type === 'function_call_output')
        .map(frame => frame.item as { call_id: string; output: string });

      say('Open Notepad and', 100);
      call(1, 500, [[' type hello.', 600], [' No, type goodbye.', 1_000], [' Thanks.', 1_400]]);
      await until(() => provider.runs.length === 1, 'the PI turn');
      expect(provider.runs[0]!.text).toBe('Open Notepad and type hello. No, type goodbye. Thanks.');
      provider.runs[0]!.finish('Typed goodbye in Notepad.');
      await until(() => outputs().length === 1, 'the PI answer');

      // GPT-Live may delegate the rest of that sentence too.
      call(2, 2_500);
      await until(() => outputs().length === 2, 'the second receipt');
      expect(JSON.parse(outputs()[1]!.output)).toMatchObject({ ok: false, status: 'already_executed', doNotRetry: true });
      await quiet();
      expect(provider.runs).toHaveLength(1);
      expect(decided).toEqual(['Open Notepad and type hello.']);
      expect(pc.commands).toEqual([]);
      expect(device.state()).toBe('live');
    });

    it.each([
      ['during a screen share', true],
      ['on an audio-only call', false],
    ])('gives PI a spoken correction once %s, held to the window the call\'s last command used', async (_name, video) => {
      let pc!: FakePc;
      const { service, provider, device, sessionId } = await startTrialCall({
        scope: 'windows', windowsApp: { commands: [] }, reserveVideo: video,
        beforeDial: (app, lease) => {
          pc = new FakePc(app.workspaceCommands.desktopPc, { owner: ownerId, client: lease });
          pc.attach();
        },
        pcTools: {},
        reflexClassifier: {
          classify: async (text, targets) => {
            const app = /^Open (Notepad)\.$/u.exec(text)?.[1];
            const found = app ? targets.find(({ choice }) => choice === 'pc_app_open') : undefined;
            return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
              target: found ? { ...found, arguments: { ...found.arguments, value: app! } } : null };
          },
        },
      });
      const call = (turn: number, offset: number, words: string) => {
        service.emit(sessionId, { type: 'session.input_transcript.delta', delta: words, start_ms: offset - 900, end_ms: offset - 100 });
        service.emit(sessionId, { type: 'session.delegation.created', offset_ms: offset, delegation: { id: `delegation-${turn}`, type: 'delegation', target: 'responses', response_id: `resp_${turn}` } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${turn}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${turn}`, name: 'control_windows', arguments: '{"request":"model paraphrase"}' } } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${turn}`, event: { type: 'response.completed' } });
      };
      const outputs = () => service.received(sessionId).filter(frame => frame.type === 'response.item.create' && (frame.item as { type?: string }).type === 'function_call_output');

      expect(device.of('jarvis.live.ready')[0]).toMatchObject({ video });
      call(1, 1_000, 'Open Notepad.');
      await until(() => outputs().length === 1, 'the command receipt');
      call(2, 5_000, 'No, the other one.');
      await until(() => provider.runs.length === 1, 'the PI turn');

      expect(provider.runs[0]!.text).toBe('No, the other one.');
      expect(provider.runs[0]!.pcTurn).toEqual({ target: { windowId: expect.any(String), carried: true }, overtaken: expect.any(Function) });
      expect(pc.commands).toEqual([{ command: 'open_app', arguments: { app: 'Notepad' } }]);
      provider.runs[0]!.finish('Which one do you mean?');
      await until(() => outputs().length === 2, 'the PI answer');
    });

    type CallOptions = Parameters<typeof startTrialCall>[0];
    /** A Windows call with Dan's PC attached, whose spoken words and PI's PC tools run through the real routes. */
    const spokenPcCall = async (planner: PcActPlanner, classifier: NonNullable<NonNullable<CallOptions>['reflexClassifier']>,
      pcPointModel?: PcPointModel, firstMessageId?: number) => {
      let pc!: FakePc;
      const piAuth = createPiAuth(config.auth.tenantId, 'B'.repeat(43));
      const logs: string[] = [];
      const { app, service, store, provider, device, sessionId, clock } = await startTrialCall({
        scope: 'windows', windowsApp: { commands: [] }, piAuth, logs, ...(firstMessageId ? { firstMessageId } : {}),
        beforeDial: (app, lease) => {
          pc = new FakePc(app.workspaceCommands.desktopPc, { owner: ownerId, client: lease });
          pc.attach();
        },
        pcTools: { pcActPlanner: planner, ...(pcPointModel ? { pcPointModel } : {}) },
        reflexClassifier: classifier,
      });
      store.store.getHistory = async () => ({ messages: store.messages }) as never;
      /** The provider delegates, with no new words of Dan's unless `say` sent some first. */
      const delegate = (turn: number, offset: number, name = 'ask_jarvis') => {
        service.emit(sessionId, { type: 'session.delegation.created', offset_ms: offset, delegation: { id: `delegation-${turn}`, type: 'delegation', target: 'responses', response_id: `resp_${turn}` } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${turn}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${turn}`, name, arguments: '{"request":"model paraphrase"}' } } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${turn}`, event: { type: 'response.completed' } });
      };
      const say = (turn: number, offset: number, words: string, name = 'ask_jarvis') => {
        service.emit(sessionId, { type: 'session.input_transcript.delta', delta: words, start_ms: offset - 900, end_ms: offset - 100 });
        delegate(turn, offset, name);
      };
      const outputs = () => service.received(sessionId).filter(frame => frame.type === 'response.item.create' && (frame.item as { type?: string }).type === 'function_call_output');
      // PI calls its tools on the tool route with the turn's PC target, as pi/mcp.ts does.
      const tool = (run: (typeof provider.runs)[number], name: string, payload: object) => pcTurn.run(run.pcTurn as PcTurn, async () => (await app.inject({
        method: 'POST', url: `/tools/${name}`, payload,
        headers: { authorization: `Bearer ${piAuth.dispatch.token}`, 'x-jarvis-message-id': run.messageId, 'x-jarvis-pi': 'turn' },
      })).json() as Record<string, unknown>);
      const receipt = (index: number) => JSON.parse((outputs()[index]!.item as { output: string }).output) as Record<string, unknown>;
      return { app, pc, provider, device, say, delegate, outputs, receipt, tool, service, store, sessionId, clock, logs };
    };

    describe('one visible effect per intended step, clicked from pictures of the window', () => {
      const keys = [['7', 10, 10], ['3', 100, 10], ['5', 200, 10], ['+', 290, 10]] as const;
      const centres: Readonly<Record<string, readonly [number, number]>> = { '7': [15, 20], '3': [105, 20], '5': [205, 20], '+': [295, 20] };
      type Point = Awaited<ReturnType<PcPointModel['next']>>;
      /** Fixed replies, independent of both what was asked and what Decision selects. */
      const presser = (beforeAnswer?: (answer: number) => void | Promise<void>,
        scripts = [['7', '3'], ['3']]): PcPointModel => {
        let answers = 0;
        let asked: string[] = [];
        return {
          next: async ({ clicked, plan }): Promise<Point> => {
            await beforeAnswer?.(++answers);
            if (!clicked.length) asked = scripts.shift() ?? [];
            const key = asked[clicked.length];
            if (!key) return { kind: 'done' };
            const [x, y] = centres[key]!;
            return { kind: 'click', x, y, target: key, step: clicked.length + 1, ...(plan ? {} : { plan: asked }),
              completes: clicked.length + 1 === asked.length };
          },
        };
      };
      /** Asks for 7 again whatever has been pressed. */
      const insisting: PcPointModel = { next: async () => ({ kind: 'click', x: 15, y: 20, target: '7', step: 1, completes: true }) };
      const actsInTheWindow: NonNullable<NonNullable<CallOptions>['reflexClassifier']> = {
        classify: async (text, targets) => {
          const found = targets.find(({ choice }) => choice === 'pc_app_act');
          return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
            target: found ? { ...found, arguments: { ...found.arguments, goal: text } } : null };
        },
      };
      /** Message ids no other case used: the fast path's process-wide receipts are keyed by them. */
      let messageIds = 700_000;
      /** A call with a calculator in front, whose display shows every key pressed. */
      const calculatorCall = async (model: PcPointModel = presser(), choices: {
        targetIndex: number; times: number; completes?: boolean;
      }[] = [{ targetIndex: 0, times: 1, completes: false }, { targetIndex: 1, times: 1, completes: true }],
      planner?: PcActPlanner) => {
        const decide = vi.fn(async () => ({ intent: { kind: 'named' as const }, operation: 'click' as const, confidence: 1, ...choices.shift() }));
        const call = await spokenPcCall(planner ?? { decide }, actsInTheWindow, model,
          messageIds += 1_000);
        const display = (clicked: readonly string[]) => [...keys, [`= ${clicked.join('')}`.trim(), 10, 200] as const];
        call.pc.switchTo('mspaint');
        call.pc.painted = { application: 'mspaint', labels: display([]), after: display };
        const clicksSent = () => call.pc.commands.filter(({ command }) => command === 'click_point').length;
        const piTurn = async (number: number) => {
          await until(() => call.provider.runs.length === number, `PI turn ${number}`, 10_000);
          return call.provider.runs[number - 1]!;
        };
        /** One spoken request through Live's quick control, or through PI, which clicks and answers. */
        const ask = async (turn: number, words: string, through: string) => {
          call.say(turn, turn * 4_000, words, through);
          if (through === 'ask_jarvis') {
            const run = await piTurn(call.provider.runs.length + 1);
            await call.tool(run, 'pc_act', { goal: words });
            run.finish('Done.');
          }
          await until(() => call.outputs().length === turn, `answer ${turn}`, 10_000);
        };
        return { ...call, clicksSent, piTurn, ask, decide };
      };
      const paths = ['control_windows', 'ask_jarvis'];

      it.each([
        ['control_windows', 'low'], ['ask_jarvis', 'low'], ['ask_jarvis', 'none'],
        ['ask_jarvis', 'done'], ['ask_jarvis', 'other'], ['ask_jarvis', 'wrong'],
      ])('reports the real effect of %s through the transcript with a %s proposal', async (through, kind) => {
        const { createJevPcActPlanner } = await import('../pc/pc-act.js');
        const { createPcPointModel } = await import('../pc/vision-act.js');
        const choice = (value: string, confidence = 0.99) => ({ type: 'choice', choice: value, confidence });
        const queue = kind === 'none' ? [{ none: 'unsure' }] : kind === 'done' ? [{ done: true }]
          : kind === 'other' ? [{ other: 'keys' }] : kind === 'wrong'
            ? [{ plan: Array<string>(7).fill('3'), target: '3', x: 105, y: 20, step: 1 }]
            : [{ plan: ['7', '3'], target: '7', x: 15, y: 20, step: 1 },
              { step: 2, target: '3', x: 105, y: 20, completes: true }];
        const points = createPcPointModel({
          model: { imageJson: async () => ({ content: JSON.stringify(queue.shift() ?? { done: true }),
            inputTokens: 1, outputTokens: 1 }) }, deployment: 'fake', recordUsage: async () => {},
        });
        const requests: string[] = [];
        const planner = createJevPcActPlanner(
          async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'fake' }),
          async (_url, init) => {
            const body = JSON.parse(String(init?.body)) as { state: { request: string } };
            requests.push(body.state.request);
            const action = kind === 'other' ? { operation: choice('keys'), key_sequence: choice('keys_5') }
              : { operation: choice('click'), target: choice('element_0'), written_name: choice('name_1') };
            return Response.json({ answers: { ...action, owner_intent: choice('ordered'), times: choice('once'), completes: choice('yes', 0.4) } });
          });
        const call = await calculatorCall(points, [], planner);
        await call.ask(1, 'klik på 7', through!);
        expect(requests).toEqual(kind === 'none' || kind === 'done' ? [] : ['klik på 7']);
        expect(call.clicksSent()).toBe(0);
        expect(call.pc.commands.filter(c => c.command === 'uia_act')).toEqual([]);
        expect(call.receipt(0)).toMatchObject(kind === 'done'
          ? { status: 'unverified', uncertainEffect: true, outcomeUnknown: true, doNotRetry: true }
          : { ok: false, status: 'refused' });
      });

      it.each(paths)('types 73 for two separate requests, 7 and then 3, through %s', async (through) => {
        const { pc, ask } = await calculatorCall(presser(undefined, [['7'], ['3']]),
          [{ targetIndex: 0, times: 1, completes: true }, { targetIndex: 1, times: 1, completes: true }]);
        await ask(1, 'Press 7.', through);
        await ask(2, 'Press 3.', through);
        expect(pc.clicked).toEqual(['7', '3']);
      });

      it.each(paths)('presses a key twice through %s when the request asks for it twice', async (through) => {
        const { pc, ask, decide, receipt } = await calculatorCall(presser(undefined, [['5', '+', '5']]), [
          { targetIndex: 2, times: 2, completes: false }, { targetIndex: 3, times: 1, completes: false },
        ]);
        await ask(1, 'Press 5 + 5.', through);
        expect(pc.clicked).toEqual(['5', '+', '5']);
        expect(decide).toHaveBeenCalledTimes(2);
        expect(receipt(0)).toMatchObject({ ok: true });
        expect(receipt(0)).not.toHaveProperty('uncertainEffect', true);
      });

      it.each(['none', 'takeover'])('retains the partial click receipt through PI after %s', async why => {
        const queue: Point[] = [
          { kind: 'click', plan: ['7', '3'], target: '7', step: 1, x: 15, y: 20 },
          { kind: 'done' }, { kind: 'none' },
        ];
        const call = await calculatorCall({ next: async () => queue.shift()! });
        call.say(1, 1_000, 'Press 7 then 3', 'ask_jarvis');
        const run = await call.piTurn(1);
        await call.tool(run, 'pc_act', { goal: 'Press 7' });
        if (why === 'takeover') call.pc.takenOver = true;
        await call.tool(run, 'pc_act', { goal: 'Press 3' });
        run.finish('Done.');
        await until(() => call.outputs().length === 1, 'partial receipt', 10_000);
        expect(call.pc.clicked).toEqual(['7']);
        expect(call.receipt(0)).toMatchObject({
          status: 'unverified', uncertainEffect: true, outcomeUnknown: true, doNotRetry: true,
        });
        expect(JSON.stringify(call.receipt(0))).toContain('1 of 2');
      });

      it.each(paths)('rejects seven threes before any input for one seven through %s', async (through) => {
        const { clicksSent, ask, decide, receipt } = await calculatorCall(presser(undefined, [Array<string>(7).fill('3')]));
        await ask(1, 'klik på 7', through);
        expect(clicksSent()).toBe(0);
        expect(decide).toHaveBeenCalledTimes(1);
        expect(decide).toHaveBeenCalledWith(expect.objectContaining({ goal: 'klik på 7' }), expect.anything());
        expect(receipt(0)).toMatchObject({ ok: false, status: 'refused' });
        expect(receipt(0)).not.toHaveProperty('answer', 'Done.');
      });

      it.each(paths)('accepts seven threes exactly once through %s', async (through) => {
        const presses = Array<string>(7).fill('3');
        const { pc, ask, clicksSent, decide } = await calculatorCall(presser(undefined, [presses]), [{ targetIndex: 1, times: 7 }]);
        await ask(1, 'tryk på 3 syv gange', through);
        expect(pc.clicked).toEqual(presses);
        expect(clicksSent()).toBe(7);
        expect(decide).toHaveBeenCalledTimes(1);
      });

      it('clicks once when PI asks for the same press again in other words', async () => {
        const { say, piTurn, tool, clicksSent } = await calculatorCall(insisting, [{ targetIndex: 0, times: 1, completes: true }]);
        say(1, 1_000, 'Press 7.');
        const run = await piTurn(1);
        await tool(run, 'pc_act', { goal: 'Press 7' });
        expect(await tool(run, 'pc_act', { goal: 'Click the seven key' })).toMatchObject({ outcome: 'refused' });
        expect(clicksSent()).toBe(1);
        run.finish('Pressed 7.');
      });

      it.each(paths)('does not click again for a repeated delegation of words already handled through %s', async (through) => {
        const { provider, ask, delegate, outputs, receipt, clicksSent } = await calculatorCall(insisting, [{ targetIndex: 0, times: 1, completes: true }]);
        await ask(1, 'Press 7.', through);
        // Delegated again for the same words, then later with nothing new said.
        delegate(2, 4_000, through);
        await until(() => outputs().length === 2, 'the repeat', 10_000);
        delegate(3, 6_000, through);
        await until(() => outputs().length === 3, 'the later repeat', 10_000);
        expect(receipt(1)).toMatchObject({ status: 'already_executed', doNotRetry: true });
        expect(receipt(2)).toMatchObject({ status: 'uncorrelated_turn' });
        expect(provider.runs).toHaveLength(through === 'ask_jarvis' ? 1 : 0);
        expect(clicksSent()).toBe(1);
      });

      it.each(paths)('sends no second click through %s when the PC does not confirm the first', async (through) => {
        const { app, say, piTurn, tool, outputs, receipt, clicksSent } = await calculatorCall();
        const channel = app.workspaceCommands.desktopPc;
        const deliver = channel.receipt.bind(channel);
        vi.spyOn(channel, 'receipt').mockImplementation((owner, session, id, reply) => deliver(owner, session, id,
          JSON.stringify(reply).includes('"action":"click"') ? { type: 'error', error: 'failed' } : reply));
        say(1, 1_000, 'Press 7 then 3.', through);
        if (through === 'ask_jarvis') {
          const run = await piTurn(1);
          await tool(run, 'pc_act', { goal: 'Press 7 then 3.' });
          await tool(run, 'pc_act', { goal: 'Press 3.' });
          run.finish('I could not confirm the click.');
        }
        await until(() => outputs().length === 1, 'the answer', 10_000);
        expect(receipt(0)).toMatchObject({ status: 'unverified', uncertainEffect: true, doNotRetry: true });
        expect(clicksSent()).toBe(1);
      });

      it.each(paths)('sends no further click through %s once Dan stops the work', async (through) => {
        let release = () => {};
        const held = new Promise<void>(resolve => { release = resolve; });
        let pictures = 0;
        const { pc, device, say, piTurn, tool, clicksSent } = await calculatorCall(presser(async (answer) => {
          pictures = answer;
          if (answer === 2) await held;
        }));
        say(1, 1_000, 'Press 7 then 3.', through);
        const run = through === 'ask_jarvis' ? await piTurn(1) : undefined;
        const act = (goal: string) => run && toolCancel.run(run.signal, () => tool(run, 'pc_act', { goal }));
        const clicking = act('Press 7 then 3.');
        await until(() => pictures === 2, 'the picture after the first click', 10_000);
        device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
        await device.waitFor(() => device.of('jarvis.live.work.finished').length === 1, 'the stopped work');
        release();
        await clicking;
        await act('Press 3.');
        await quiet(100);
        expect(clicksSent()).toBe(1);
        expect(pc.clicked).toEqual(['7']);
      });

      it.each(paths)('sends nothing more through %s once Dan uses the mouse or keyboard, until he asks again', async (through) => {
        const { pc, say, piTurn, tool, ask, outputs, receipt, clicksSent } = await calculatorCall(presser((answer) => {
          if (answer === 2) pc.takenOver = true;
        }), [{ targetIndex: 0, times: 1, completes: false }, { targetIndex: 1, times: 1, completes: true },
          { targetIndex: 1, times: 1, completes: true }]);
        say(1, 4_000, 'Press 7 then 3.', through);
        if (through === 'ask_jarvis') {
          const run = await piTurn(1);
          expect(JSON.stringify(await tool(run, 'pc_act', { goal: 'Press 7 then 3.' }))).toContain('mouse or keyboard');
          pc.takenOver = false;
          await tool(run, 'pc_act', { goal: 'Press 3.' });
          run.finish('You took over.');
        }
        await until(() => outputs().length === 1, 'the answer', 10_000);
        if (through === 'control_windows') expect(JSON.stringify(receipt(0))).toContain('mouse or keyboard');
        pc.takenOver = false;
        // One click landed and one was refused by the PC.
        expect(clicksSent()).toBe(2);
        await ask(2, 'Press 3.', through);
        expect(pc.clicked).toEqual(['7', '3']);
      });

      it.each(paths)('sends nothing more through %s once another window comes to the front', async (through) => {
        const { app, pc, say, piTurn, tool, outputs, clicksSent } = await calculatorCall();
        const channel = app.workspaceCommands.desktopPc;
        const deliver = channel.receipt.bind(channel);
        vi.spyOn(channel, 'receipt').mockImplementation((owner, session, id, reply) => {
          if (JSON.stringify(reply).includes('"action":"click"')) pc.switchTo('notepad');
          return deliver(owner, session, id, reply);
        });
        say(1, 1_000, 'Press 7 then 3.', through);
        if (through === 'ask_jarvis') {
          const run = await piTurn(1);
          await tool(run, 'pc_act', { goal: 'Press 7 then 3.' });
          await tool(run, 'pc_act', { goal: 'Press 3.' });
          run.finish('Another window came up.');
        }
        await until(() => outputs().length === 1, 'the answer', 10_000);
        expect(clicksSent()).toBe(1);
      });

      it.each([
        ['moved', { x: 60, y: 20, target: '7' }],
        ['renamed', { x: 15, y: 20, target: '7 key' }],
        ['renamed and nudged', { x: 30, y: 24, target: '7 key' }],
        ['renamed and moved far', { x: 200, y: 100, target: 'Seven' }],
      ])('presses once when a later look claims more presses and finds the key again, %s', async (_how, again) => {
        let answers = 0;
        const { ask, clicksSent } = await calculatorCall({ next: async () => (++answers === 1
          ? { kind: 'click', x: 15, y: 20, target: '7', plan: ['7'], step: 1 }
          : { kind: 'click', ...again, plan: ['7', '7', '7'], step: 2 }) }, [{ targetIndex: 0, times: 1, completes: true }]);
        await ask(1, 'Press 7.', 'control_windows');
        expect(clicksSent()).toBe(1);
      });
    });

    it.each(['has closed it', 'is still closing it'])(
      'keeps words queued behind a busy PI turn out of what comes to the front once a faster command %s', async (state) => {
        const { app, pc, provider, say, outputs, tool } = await spokenPcCall(
          { decide: async ({ goal, previousActions }): Promise<PcActDecision> => previousActions.length > 0
            ? { operation: 'done', confidence: 1 }
            : { intent: { kind: 'text' as const }, operation: 'type', targetIndex: 2, text: /"([^"]+)"/u.exec(goal)![1]!, confidence: 1 } },
          {
            classify: async (text, targets) => {
              const closing = text.startsWith('Close');
              const found = targets.find(({ choice }) => choice === (closing ? 'pc_app_close' : 'pc_app_act'));
              return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
                target: found
                  ? { ...found, arguments: { ...found.arguments, ...(closing ? { app: 'Visual Studio Code' } : { goal: text }) } }
                  : null };
            },
          },
        );
        // The PC closes at once; in one case its receipt is held back, so the command is still at work.
        const channel = app.workspaceCommands.desktopPc;
        const deliver = channel.receipt.bind(channel);
        let answerClose = () => {};
        vi.spyOn(channel, 'receipt').mockImplementation((owner, session, id, reply) => {
          if (state === 'has closed it' || !JSON.stringify(reply).includes('"closing"')) return deliver(owner, session, id, reply);
          answerClose = () => { deliver(owner, session, id, reply); };
          return true;
        });
        const status = (turn: number) => {
          const sent = outputs().map(frame => frame.item as { call_id?: string; output: string })
            .find(item => item.call_id === `call-${turn}`);
          return sent && (JSON.parse(sent.output) as { status?: string }).status;
        };

        say(1, 1_000, 'What is new today?');
        await until(() => provider.runs.length === 1, 'the first PI turn');
        say(2, 5_000, 'Type "hello".');
        say(3, 9_000, 'Close Visual Studio Code.', 'control_windows');
        await until(() => pc.commands.some(({ command }) => command === 'close_app'), 'the close reaching the PC');
        if (state === 'has closed it') await until(() => status(3) === 'unverified', 'the close receipt');
        provider.runs[0]!.finish('Nothing much.');
        await until(() => provider.runs.length === 2, 'the queued words');

        expect(await tool(provider.runs[1]!, 'pc_act', { goal: 'Type "hello"' })).toMatchObject({ outcome: 'refused' });
        expect(pc.typed).toEqual([]);
        provider.runs[1]!.finish('An app was closed meanwhile.');
        await until(() => outputs().length === (state === 'has closed it' ? 3 : 2), 'both answers');

        // Words said after the close are not held back by it, whether or not its receipt is in.
        say(4, 13_000, 'Type "world".', 'control_windows');
        await until(() => status(4) !== undefined, 'the fresh command');
        expect(status(4)).toBe('completed');
        expect(pc.typed).toEqual(['world']);
        answerClose();
        await until(() => status(3) === 'unverified', 'the close receipt');
      });

    it('keeps words queued behind a busy PI turn out of an app a faster command opens meanwhile', async () => {
      const { pc, provider, say, outputs, receipt, tool } = await spokenPcCall(
        { decide: async ({ goal, previousActions }): Promise<PcActDecision> => previousActions.length > 0
          ? { operation: 'done', confidence: 1 }
          : { intent: { kind: 'text' as const }, operation: 'type', targetIndex: 0, text: /"([^"]+)"/u.exec(goal)![1]!, confidence: 1 } },
        {
          classify: async (text, targets) => {
            const opening = text.startsWith('Open');
            const found = targets.find(({ choice }) => choice === (opening ? 'pc_app_open' : 'pc_app_act'));
            return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
              target: found ? { ...found, arguments: { ...found.arguments, ...(opening ? { value: 'Spotify' } : { goal: text }) } } : null };
          },
        },
      );
      const type = (run: (typeof provider.runs)[number], text: string) => tool(run, 'pc_act', { goal: `Type "${text}"` });

      say(1, 1_000, 'What is new today?');
      await until(() => provider.runs.length === 1, 'the first PI turn');
      say(2, 5_000, 'Type "hello".');
      say(3, 9_000, 'Open Spotify.', 'control_windows');
      await until(() => outputs().length === 1, 'the faster command');
      expect(receipt(0)).toMatchObject({ status: 'completed' });
      expect(provider.runs).toHaveLength(1);
      provider.runs[0]!.finish('Nothing much.');
      await until(() => provider.runs.length === 2, 'the queued words');

      expect(await type(provider.runs[1]!, 'hello')).toMatchObject({ outcome: 'refused' });
      expect(pc.typed).toEqual([]);
      provider.runs[1]!.finish('Spotify was opened meanwhile.');
      await until(() => outputs().length === 3, 'the queued answer');

      // The refused older words did not take over, so the next ones reach what Dan opened.
      say(4, 13_000, 'Now type "world" there.', 'control_windows');
      await until(() => outputs().length === 4, 'the next command');
      expect(receipt(3)).toMatchObject({ status: 'completed' });
      expect(pc.typed).toEqual(['world']);
      expect(provider.runs).toHaveLength(2);
    });

    const typesQuoted: PcActPlanner = { decide: async ({ goal, previousActions }): Promise<PcActDecision> => previousActions.length > 0
      ? { operation: 'done', confidence: 1 }
      : goal.startsWith('Scroll')
        ? { intent: { kind: 'scroll' as const }, operation: 'scroll_down', targetIndex: 1, confidence: 1 }
        : { intent: { kind: 'text' as const }, operation: 'type', targetIndex: 1, text: /"([^"]+)"/u.exec(goal)![1]!, confidence: 1 } };
    const opensSpotifyOrActs: NonNullable<NonNullable<CallOptions>['reflexClassifier']> = {
      classify: async (text, targets) => {
        const opening = text.startsWith('Open Spotify');
        const found = targets.find(({ choice }) => choice === (opening ? 'pc_app_open' : 'pc_app_act'));
        return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
          target: found ? { ...found, arguments: { ...found.arguments, ...(opening ? { value: 'Spotify' } : { goal: text }) } } : null };
      },
    };
    /** A call in which PI has just typed "milk" into the Chrome tab in front, for Dan's next spoken words. */
    const typedMilkInChrome = async () => {
      const { pc, provider, device, say, outputs, receipt, tool } = await spokenPcCall(typesQuoted, opensSpotifyOrActs);

      say(1, 1_000, 'Open Chrome and type "milk" into the search bar.');
      await until(() => provider.runs.length === 1, 'the first PI turn');
      const first = provider.runs[0]!;
      expect(await tool(first, 'pc_open', { target: 'app', value: 'Google Chrome' })).toMatchObject({ outcome: 'ok' });
      expect(await tool(first, 'pc_act', { goal: 'Type "milk" into the search bar' })).toMatchObject({ outcome: 'ok' });
      first.finish('Typed milk.');
      await until(() => outputs().length === 1, 'the first answer');
      const heldToFirstTab = { target: {
        windowId: expect.any(String), document: { tabId: pc.tabs[0]!.id, url: pc.tabs[0]!.url }, carried: true,
      }, overtaken: expect.any(Function) };
      const switchTab = (to = 1) => { pc.tabs.forEach((tab, index) => { tab.focused = index === to; }); };
      return { pc, provider, device, say, outputs, receipt, tool, heldToFirstTab, switchTab };
    };

    it.each(['spoken', 'typed'])(
      'keeps a %s follow-up waiting behind a busy PI turn on the Chrome tab it was about', async (how) => {
        const { provider, device, say, outputs, heldToFirstTab } = await typedMilkInChrome();
        say(2, 5_000, 'What is new today?');
        await until(() => provider.runs.length === 2, 'the busy turn');
        if (how === 'typed') device.sendTyped('Now type "eggs" there too.');
        else say(3, 9_000, 'Now type "eggs" there too.');
        const before = outputs().length;
        say(4, 13_000, 'Open Spotify.', 'control_windows');
        await until(() => outputs().length === before + 1, 'the faster command');
        provider.runs[1]!.finish('Nothing much.');
        await until(() => provider.runs.length === 3, 'the waiting follow-up');

        expect(provider.runs[2]!.pcTurn).toEqual(heldToFirstTab);
        provider.runs[2]!.finish('Spotify was opened meanwhile.');
      });

    it.each([
      ['PI', 'the same tab', false, ['milk', 'eggs']],
      ['PI', 'another tab of that window', true, ['milk']],
      ['the quick control', 'the same tab', false, ['milk', 'eggs']],
      ['the quick control', 'another tab of that window', true, ['milk']],
    ])('types a spoken follow-up handled by %s only into the Chrome tab PI worked in, with %s in front', async (by, _name, switched, typed) => {
      const { pc, provider, say, outputs, receipt, tool, heldToFirstTab, switchTab } = await typedMilkInChrome();

      if (switched) switchTab();
      if (by === 'the quick control') {
        say(2, 5_000, 'Now type "eggs" there too.', 'control_windows');
        await until(() => outputs().length === 2, 'the command receipt');
        expect(receipt(1)).toMatchObject({ status: switched ? 'refused' : 'completed' });
        expect(pc.typed).toEqual(typed);
        expect(provider.runs).toHaveLength(1);
        return;
      }
      say(2, 5_000, 'Now type "eggs" there too.');
      await until(() => provider.runs.length === 2, 'the follow-up');
      const second = provider.runs[1]!;
      expect(second.pcTurn).toEqual(heldToFirstTab);
      const answer = await tool(second, 'pc_act', { goal: 'Type "eggs" into the search bar' });
      if (switched) {
        expect(answer).toMatchObject({ outcome: 'refused' });
        expect(JSON.stringify(answer)).toContain('another tab or document');
      } else expect(answer).toMatchObject({ outcome: 'ok' });
      expect(pc.typed).toEqual(typed);
      second.finish(switched ? 'The tab changed.' : 'Typed eggs.');
      await until(() => outputs().length === 2, 'the second answer');
    });

    const PI_CONFIRMATION = 'Done. I wrote hello world in Notepad.';
    const REPHRASED = 'Done. Notepad is open with “hello world” written.';
    const FRESH = 'The screen also shows an unsaved document.';
    it.each([
      { said: REPHRASED, kept: [] },
      { said: PI_CONFIRMATION, kept: [] },
      // Contractions, and the words of the step the PC completed ("type").
      { said: "I've opened Notepad and typed hello world.", kept: [] },
      { said: `${REPHRASED} ${FRESH}`, kept: [FRESH] },
      { said: FRESH, kept: [FRESH] },
      { said: 'Notepad is open, but hello world was not written.', kept: ['Notepad is open, but hello world was not written.'] },
      { said: 'Is Notepad open with hello world?', kept: ['Is Notepad open with hello world?'] },
      // A readback that claims another result than the PC's receipt stays in History.
      ...[
        'Notepad is open with “world hello” written.',
        'Notepad is open with “hello hello world” written.',
        'Notepad is open with “hello” written.',
        'The document is open with “hello world” written. Notepad is now open with “world hello” written.',
        'I wrote hello, world in Notepad.',
        'Notepad is open with “hello world!” written.',
      ].map(said => ({ said, kept: [said] })),
      { said: REPHRASED, kept: [REPHRASED], but: 'one step failed' },
      { said: REPHRASED, kept: [REPHRASED], but: 'Dan spoke again' },
    ].map(row => ({ but: '', ...row })))('records one confirmation of a verified launch and write when Live says: $said $but', async ({ said, kept, but }) => {
      const { pc, service, sessionId, store, provider, clock, say, outputs, tool } =
        await spokenPcCall(typesQuoted, { classify: async () => null });
      say(1, 1_000, 'Open Notepad and write hello world.');
      await until(() => provider.runs.length === 1, 'the PI turn');
      const run = provider.runs[0]!;
      if (but === 'one step failed') {
        expect(await tool(run, 'pc_open', { target: 'app', value: 'Calculator' })).toMatchObject({ outcome: 'refused' });
      }
      expect(await tool(run, 'pc_open', { target: 'app', value: 'Notepad' })).toMatchObject({ outcome: 'ok' });
      expect(await tool(run, 'pc_act', { goal: 'Type "hello world" in the open document' })).toMatchObject({ outcome: 'ok' });
      run.finish(PI_CONFIRMATION);
      await until(() => outputs().length === 1 && store.messages.some(message => message.model === 'pi'), 'the saved result');
      if (but === 'Dan spoke again') {
        service.emit(sessionId, { type: 'session.input_transcript.delta', delta: 'What now?', start_ms: 2_500, end_ms: 3_000 });
      }
      service.emit(sessionId, { type: 'session.output_transcript.delta', delta: said, start_ms: 3_500, end_ms: 4_600 });
      await quiet(200);
      clock.advance(LIVE_SPEECH_QUIET_MS);
      await quiet(200);

      expect(pc.typed).toEqual(['hello world']);
      expect(store.messages.filter(message => message.role === 'jarvis').map(message => message.text))
        .toEqual([PI_CONFIRMATION, ...kept]);
    });

    it('records one confirmation when the write after the open needs no PI turn', async () => {
      const { pc, service, sessionId, store, provider, clock, say, outputs, receipt } = await spokenPcCall(typesQuoted, {
        classify: async (_text, targets) => {
          // An app launch target carries no turn-ending scope, as the real classifier builds it.
          const { choice, tool, ownerTextArgument, arguments: args } = targets.find(target => target.choice === 'pc_app_open')!;
          return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: false, target: null,
            appOpens: { literalWrite: true, complete: false,
              targets: [{ choice, tool, ownerTextArgument, arguments: { ...args, value: 'Notepad', newDocument: true } }] } };
        },
        literalText: async () => 'hello world',
      });
      say(1, 1_000, 'Open Notepad and write hello world.');
      await until(() => outputs().length === 1 && store.messages.some(message => message.model === 'pi'), 'the saved result', 10_000);
      service.emit(sessionId, { type: 'session.output_transcript.delta', delta: REPHRASED, start_ms: 3_500, end_ms: 4_600 });
      await quiet(200);
      clock.advance(LIVE_SPEECH_QUIET_MS);
      await quiet(200);

      expect(provider.runs).toEqual([]);
      expect(pc.typed).toEqual(['hello world']);
      expect(store.messages.filter(message => message.role === 'jarvis').map(message => message.text))
        .toEqual([receipt(0).answer]);
    });

    it('times how long a spoken request waited behind a busy PI turn, without any of Dan\'s words', async () => {
      const { logs, provider, say } = await spokenPcCall(typesQuoted, { classify: async () => null });
      say(1, 1_000, 'What is new today?');
      await until(() => provider.runs.length === 1, 'the busy turn');
      say(2, 5_000, 'Open Notepad and write hello world.');
      await quiet(120);
      provider.runs[0]!.finish('Nothing much.');
      await until(() => provider.runs.length === 2, 'the waiting request');

      const lines = logs.filter(line => line.includes('"msg":"voice.ask_dispatch"'));
      expect(lines.map(line => JSON.parse(line) as object)).toMatchObject([{ route: 'pi' }, { route: 'pi', handedOff: false }]);
      expect((JSON.parse(lines[1]!) as { queuedMs: number }).queuedMs).toBeGreaterThanOrEqual(100);
      expect(lines.join('')).not.toMatch(/Notepad|hello/u);
      provider.runs[1]!.finish('Done.');
    });

    const expectOvertaken = (answer: Record<string, unknown>) => {
      expect(answer).toMatchObject({ outcome: 'refused' });
      expect(JSON.stringify(answer)).toContain('nothing was clicked or typed');
      expect(JSON.stringify(answer)).not.toMatch(/browser_do|opened/u);
    };

    it('does not scroll the app a faster command opens for a scroll queued behind a busy PI turn', async () => {
      const { pc, provider, say, outputs, tool } = await typedMilkInChrome();
      say(2, 5_000, 'What is new today?');
      await until(() => provider.runs.length === 2, 'the busy turn');
      say(3, 9_000, 'Scroll down.');
      say(4, 13_000, 'Open Spotify.', 'control_windows');
      await until(() => outputs().length === 2, 'the faster command');
      provider.runs[1]!.finish('Nothing much.');
      await until(() => provider.runs.length === 3, 'the queued scroll');

      expectOvertaken(await tool(provider.runs[2]!, 'pc_act', { goal: 'Scroll down' }));
      expect(pc.commands.filter(({ arguments: args }) => args.action === 'scroll_down')).toEqual([]);
      provider.runs[2]!.finish('Spotify was opened meanwhile.');
    });

    it.each([
      { front: 'the window', untitled: false },
      { front: 'an untitled window', untitled: true },
    ])('binds no queued typing to $front a faster command brought forward before it, until it opens its own', async ({ untitled }) => {
      const { pc, provider, say, outputs, tool } = await spokenPcCall(typesQuoted, opensSpotifyOrActs);
      const fake = pc as unknown as {
        execute: (command: string, args: Record<string, unknown>) => Record<string, unknown>;
        receive: (session: string, message: { command: string }) => void;
      };
      const execute = fake.execute.bind(pc);
      if (untitled) fake.execute = (command, args) => command === 'active_window' ? { title: '' } : execute(command, args);
      const receive = fake.receive.bind(pc);
      let holding = false;
      let release: (() => void) | undefined;
      fake.receive = (session, message) => {
        if (!holding || message.command !== 'active_window') return receive(session, message);
        holding = false;
        release = () => receive(session, message);
      };

      say(1, 1_000, 'What is new today?');
      await until(() => provider.runs.length === 1, 'the first PI turn');
      say(2, 5_000, 'Type "hello".');
      provider.runs[0]!.finish('Nothing much.');
      await until(() => provider.runs.length === 2, 'the queued words');
      const run = provider.runs[1]!;
      holding = true;
      const typing = tool(run, 'pc_act', { goal: 'Type "hello"' });
      await until(() => release !== undefined, 'the first look at the front window');
      say(3, 9_000, 'Open Spotify.', 'control_windows');
      await until(() => outputs().length === 2, 'the faster command');
      release!();

      expectOvertaken(await typing);
      expect(pc.typed).toEqual([]);
      // Naming its own window is an explicit retarget, which the later command does not block.
      if (!untitled) {
        expect(await tool(run, 'pc_open', { target: 'app', value: 'Notepad' })).toMatchObject({ outcome: 'ok' });
        expect(await tool(run, 'pc_act', { goal: 'Type "hello"' })).toMatchObject({ outcome: 'ok' });
        expect(pc.typed).toEqual(['hello']);
      }
      run.finish('Spotify was opened meanwhile.');
    });

    it.each([
      { window: 'an untitled window', app: 'Notepad++', before: '', after: '', typed: false },
      { window: 'the same window, now showing another document,', app: 'Notepad++', before: 'draft', after: 'other', typed: false },
      { window: 'the same window still showing the same document', app: 'Notepad++', before: 'draft', after: 'draft', typed: true },
      // Notepad takes the words in a new tab without asking for a decision, so its first look is held instead.
      { window: 'a Notepad now showing another document', app: 'Notepad', before: 'draft', after: 'other', typed: false },
      { window: 'a Notepad still showing the same document', app: 'Notepad', before: 'draft', after: 'draft', typed: true },
    ])('after a faster command acts before it types, types into $window: $typed', async ({ app, before, after, typed }) => {
      let proceed: (() => void) | undefined;
      const { pc, provider, say, outputs, tool } = await spokenPcCall({
        decide: async (choice, signal) => {
          if (app !== 'Notepad' && choice.previousActions.length === 0) {
            await new Promise<void>(resolve => { proceed = resolve; });
          }
          return typesQuoted.decide(choice, signal);
        },
      }, {
        classify: async (text, targets) => {
          const found = targets.find(({ choice }) => choice === 'pc_app_open');
          return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
            target: found ? { ...found, arguments: { ...found.arguments, value: app } } : null };
        },
      });
      const fake = pc as unknown as {
        execute: (command: string, args: Record<string, unknown>) => Record<string, unknown>;
        bringToFront: (application: string) => void;
        receive: (session: string, message: { command: string }) => void;
      };
      const execute = fake.execute.bind(pc);
      let title = before;
      fake.execute = (command, args) => command !== 'active_window' ? execute(command, args)
        : title ? { ...execute(command, args), title } : { title };
      const receive = fake.receive.bind(pc);
      fake.receive = (session, message) => {
        if (app !== 'Notepad' || message.command !== 'uia_snapshot' || proceed) return receive(session, message);
        proceed = () => receive(session, message);
      };
      fake.bringToFront(app.toLowerCase());

      say(1, 1_000, 'What is new today?');
      await until(() => provider.runs.length === 1, 'the first PI turn');
      say(2, 5_000, 'Type "hello".');
      provider.runs[0]!.finish('Nothing much.');
      await until(() => provider.runs.length === 2, 'the queued words');
      const typing = tool(provider.runs[1]!, 'pc_act', { goal: 'Type "hello"' });
      await until(() => proceed !== undefined, 'the look or decision');
      say(3, 9_000, `Open a new ${app}.`, 'control_windows');
      await until(() => outputs().length === 2, 'the faster command');
      title = after;
      proceed!();

      if (typed) expect(await typing).toMatchObject({ outcome: 'ok' });
      else expectOvertaken(await typing);
      expect(pc.typed).toEqual(typed ? ['hello'] : []);
      provider.runs[1]!.finish(`Another ${app} was opened meanwhile.`);
    });

    it.each(['PI', 'the quick control'])(
      'keeps a correction %s repeats off another tab, through a failed PI turn, and types it once Dan is back', async (by) => {
        const { pc, provider, say, outputs, receipt, tool, heldToFirstTab, switchTab } = await typedMilkInChrome();
        const words = 'Now type "eggs" there too.';
        const act = (run: (typeof provider.runs)[number]) => tool(run, 'pc_act', { goal: 'Type "eggs" into the search bar' });
        let turn = 1;
        const askPi = async (tools: (run: (typeof provider.runs)[number]) => Promise<void>, end: 'finishes' | 'fails') => {
          const started = provider.runs.length;
          turn += 1;
          say(turn, turn * 4_000, words);
          await until(() => provider.runs.length === started + 1, 'the follow-up');
          const run = provider.runs[started]!;
          expect(run.pcTurn).toEqual(heldToFirstTab);
          await tools(run);
          if (end === 'fails') run.fail('provider unavailable');
          else run.finish('Done.');
          await until(() => outputs().length === turn, 'the answer');
        };
        // One spoken correction with one real pc_act, on the named route.
        const correct = async (outcome: 'refused' | 'ok') => {
          if (by === 'PI') return askPi(async run => { expect(await act(run)).toMatchObject({ outcome }); }, 'finishes');
          turn += 1;
          say(turn, turn * 4_000, words, 'control_windows');
          await until(() => outputs().length === turn, 'the command receipt');
          expect(receipt(turn - 1)).toMatchObject({ status: outcome === 'ok' ? 'completed' : 'refused' });
        };

        switchTab();
        await correct('refused');
        await askPi(async run => {
          // An app the PC does not have: the open definitely did not happen, so the hold stays.
          expect(await tool(run, 'pc_open', { target: 'app', value: 'Calculator' })).toMatchObject({ outcome: 'refused' });
          expect(await act(run)).toMatchObject({ outcome: 'refused' });
        }, 'fails');
        await correct('refused');
        expect(pc.typed).toEqual(['milk']);
        switchTab(0);
        await correct('ok');
        expect(pc.typed).toEqual(['milk', 'eggs']);
      });

    it.each(['PI', 'the quick control'])(
      'scrolls the tab Dan switched to when %s handles his words, and still types only into the one PI worked in', async (by) => {
        const { pc, provider, say, outputs, receipt, tool, heldToFirstTab, switchTab } = await typedMilkInChrome();
        const scrolls = () => pc.commands.filter(({ command, arguments: args }) => command === 'uia_act' && args.action === 'scroll_down');
        switchTab();

        if (by === 'the quick control') {
          say(2, 5_000, 'Scroll down.', 'control_windows');
          await until(() => outputs().length === 2, 'the scroll receipt');
          expect(receipt(1)).toMatchObject({ status: 'completed' });
          say(3, 9_000, 'Now type "eggs" there too.', 'control_windows');
          await until(() => outputs().length === 3, 'the typing receipt');
          expect(receipt(2)).toMatchObject({ status: 'refused' });
        } else {
          say(2, 5_000, 'Scroll down.');
          await until(() => provider.runs.length === 2, 'the scroll turn');
          expect(await tool(provider.runs[1]!, 'pc_act', { goal: 'Scroll down' })).toMatchObject({ outcome: 'ok' });
          provider.runs[1]!.finish('Scrolled.');
          await until(() => outputs().length === 2, 'the scroll answer');
          say(3, 9_000, 'Now type "eggs" there too.');
          await until(() => provider.runs.length === 3, 'the follow-up');
          expect(provider.runs[2]!.pcTurn).toEqual(heldToFirstTab);
          expect(await tool(provider.runs[2]!, 'pc_act', { goal: 'Type "eggs" into the search bar' })).toMatchObject({ outcome: 'refused' });
          provider.runs[2]!.finish('The tab changed.');
          await until(() => outputs().length === 3, 'the second answer');
        }
        expect(scrolls()).toHaveLength(1);
        expect(pc.typed).toEqual(['milk']);
      });

    /** A call in which PI has just opened a page in Chrome on a PC that showed no window for it. */
    const openedPage = async (names: 'the tab' | 'nothing') => {
      const { pc, provider, say, outputs, receipt, tool } = await spokenPcCall(typesQuoted, opensSpotifyOrActs);
      const fake = pc as unknown as { execute: (command: string, args: Record<string, unknown>) => Record<string, unknown> };
      const execute = fake.execute.bind(pc);
      fake.execute = (command, args) => {
        const result = execute(command, args);
        return command === 'open_url'
          ? { ...result, tab: names === 'the tab' ? pc.tabs.find(tab => tab.focused)!.id : 'unknown' } : result;
      };
      let turn = 0;
      /** Speaks to PI, which does `tools`, and waits for its answer. */
      const askPi = async (words: string, tools: (run: (typeof provider.runs)[number]) => Promise<void>) => {
        const [runs, answers] = [provider.runs.length, outputs().length];
        say(++turn, turn * 4_000, words);
        await until(() => provider.runs.length === runs + 1, 'the PI turn');
        await tools(provider.runs[runs]!);
        provider.runs[runs]!.finish('Done.');
        await until(() => outputs().length === answers + 1, 'the answer');
      };
      const open = (words: string, payload: object) =>
        askPi(words, async run => { await tool(run, 'pc_open', payload); });
      await open('Open the example page.', { target: 'url', value: 'https://example.org/' });
      const opened = pc.tabs.at(-1)!.id;
      const switchTo = (id: string) => { pc.tabs.forEach(tab => { tab.focused = tab.id === id; }); };
      const follow = 'Now type "eggs" there too.';
      /** The follow-up on one route, with the target it was held to and whether it typed. */
      const typeEggs = async (by: string, outcome: 'refused' | 'ok', target: object) => {
        if (by === 'PI') {
          return askPi(follow, async run => {
            expect(run.pcTurn).toEqual({ target, overtaken: expect.any(Function) });
            expect(await tool(run, 'pc_act', { goal: 'Type "eggs" into the search bar' })).toMatchObject({ outcome });
          });
        }
        const answers = outputs().length;
        say(++turn, turn * 4_000, follow, 'control_windows');
        await until(() => outputs().length === answers + 1, 'the command receipt');
        expect(receipt(answers)).toMatchObject({ status: outcome === 'ok' ? 'completed' : 'refused' });
      };
      return { pc, provider, say, outputs, tool, opened, switchTo, open, typeEggs };
    };

    it.each(['PI', 'the quick control'])(
      'types a follow-up %s handles only into the page opened without a window, not a tab Dan switched to', async (by) => {
        const { pc, opened, switchTo, typeEggs } = await openedPage('the tab');
        const held = { document: { tabId: opened }, carried: true };
        switchTo('tab-101');

        await typeEggs(by, 'refused', held);
        expect(pc.typed).toEqual([]);
        switchTo(opened);
        await typeEggs(by, 'ok', held);
        expect(pc.typed).toEqual(['eggs']);
      });

    it.each(['PI', 'the quick control'])(
      'types nothing through %s after a page open that named no tab or window, until Dan opens an app', async (by) => {
        const { pc, opened, open, typeEggs } = await openedPage('nothing');

        await typeEggs(by, 'refused', { document: { unverified: true }, carried: true });
        expect(pc.typed).toEqual([]);
        await open('Open Chrome.', { target: 'app', value: 'Google Chrome' });
        await typeEggs(by, 'ok', { windowId: expect.any(String), document: { tabId: opened, url: 'https://example.org/' }, carried: true });
        expect(pc.typed).toEqual(['eggs']);
      });

    it('keeps a follow-up queued behind a busy turn on the opened page, not the app a faster command opens', async () => {
      const { pc, provider, say, outputs, tool, opened } = await openedPage('the tab');
      say(2, 8_000, 'What is new today?');
      await until(() => provider.runs.length === 2, 'the busy turn');
      say(3, 12_000, 'Now type "eggs" there too.');
      say(4, 16_000, 'Open Spotify.', 'control_windows');
      await until(() => outputs().length === 2, 'the faster command');
      provider.runs[1]!.finish('Nothing much.');
      await until(() => provider.runs.length === 3, 'the waiting follow-up');

      expect(provider.runs[2]!.pcTurn).toEqual({ target: { document: { tabId: opened }, carried: true }, overtaken: expect.any(Function) });
      expect(await tool(provider.runs[2]!, 'pc_act', { goal: 'Type "eggs" into the search bar' }))
        .toMatchObject({ outcome: 'refused' });
      expect(pc.typed).toEqual([]);
      provider.runs[2]!.finish('Spotify was opened meanwhile.');
    });

    it.each(['the page PI opened', 'no tab'])(
      'does not hand a queued browser request a newer tab after a faster command, when it holds %s', async (held) => {
        const call = held === 'no tab' ? { ...await spokenPcCall(typesQuoted, opensSpotifyOrActs), opened: undefined }
          : await openedPage('the tab');
        const { pc, provider, say, outputs, tool, opened } = call;
        const [turns, answers] = [provider.runs.length, outputs().length];
        say(2, 8_000, 'What is new today?');
        await until(() => provider.runs.length === turns + 1, 'the busy turn');
        say(3, 12_000, 'What does this page say?');
        say(4, 16_000, 'Open Spotify.', 'control_windows');
        await until(() => outputs().length === answers + 1, 'the faster command');
        pc.tabs.forEach(tab => { tab.focused = false; });
        pc.tabs.push({ id: 'tab-new', title: 'Newer page', url: 'https://newer.example/', focused: true, elements: [] });
        provider.runs[turns]!.finish('Nothing much.');
        await until(() => provider.runs.length === turns + 2, 'the waiting request');
        const run = provider.runs[turns + 1]!;
        const read = () => pc.commands.filter(({ command }) => command === 'browser_snapshot').map(({ arguments: args }) => args.tabId);
        const before = read().length;

        const listed = await tool(run, 'pc_browser_tabs', {});
        const { tabs, note } = listed.result as { tabs: { focused: boolean }[]; note: string };
        expect(tabs.filter(tab => tab.focused)).toEqual([]);
        expect(note).toContain(opened ? `This request was on tab ${opened}.` : 'ask him which tab he means');
        const look = { goal: 'What does this page say?', surface: 'chrome', mode: 'observe' };
        expect(await tool(run, 'browser_do', look)).toMatchObject({ outcome: 'refused' });
        expect(read()).toHaveLength(before);
        // A tab the request names is still read.
        const named = opened ?? pc.tabs[0]!.id;
        expect(await tool(run, 'browser_do', { ...look, tabId: named })).toMatchObject({ outcome: 'ok' });
        expect(new Set(read().slice(before))).toEqual(new Set([named]));
        provider.runs[turns + 1]!.finish('Spotify was opened meanwhile.');
      });

    it.each([
      ['the quick control', 'lands', ['vscode', 'notepad']],
      ['PI', 'lands', ['vscode', 'notepad']],
      ['the quick control', 'fails', ['vscode']],
      ['the quick control', 'is overtaken by a later one', ['vscode', 'spotify']],
    ])('types words said while %s is still opening an app only into what it opens, when the open %s', async (by, how, into) => {
      const typedInto: string[] = [];
      const { pc, provider, say, outputs, tool } = await spokenPcCall(
        { decide: async ({ goal, previousActions, snapshot }): Promise<PcActDecision> => {
          if (previousActions.length > 0) return { operation: 'done', confidence: 1 };
          typedInto.push(snapshot.application);
          return { intent: { kind: 'text' as const }, operation: 'type', targetIndex: snapshot.elements.find(({ role }) => role === 'edit')!.index,
            text: /"([^"]+)"/u.exec(goal)![1]!, confidence: 1 };
        } },
        { classify: async (text, targets) => {
          const opening = /^Open (\w+)/u.exec(text)?.[1];
          const found = text.startsWith('Pause') ? targets.find(({ arguments: args }) => args.action === 'play_pause')
            : targets.find(({ choice }) => choice === (opening ? 'pc_app_open' : 'pc_app_act'));
          return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
            target: !found || text.startsWith('Pause') ? found ?? null
              : { ...found, arguments: { ...found.arguments, ...(opening ? { value: opening } : { goal: text }) } } };
        } },
      );
      // The PC holds back its answer to the Notepad open until the test lets it through.
      const fake = pc as unknown as { receive: (session: string, message: { command: string; arguments: { app?: string } }) => void };
      const receive = fake.receive.bind(pc);
      let answerOpen: (() => void) | undefined;
      fake.receive = (session, message) => {
        // Only the open Dan asked for: the words then open a tab of their own.
        if (message.command === 'open_app' && message.arguments.app === 'Notepad' && !answerOpen)
          answerOpen = () => receive(session, message);
        else receive(session, message);
      };
      const status = (turn: number) => {
        const sent = outputs().map(frame => frame.item as { call_id?: string; output: string })
          .find(item => item.call_id === `call-${turn}`);
        return sent && (JSON.parse(sent.output) as { status?: string }).status;
      };

      say(1, 1_000, 'Type "milk".', 'control_windows');
      await until(() => status(1) !== undefined, 'the first words');
      let piOpen: Promise<unknown> | undefined;
      if (by === 'PI') {
        say(2, 5_000, 'Get my notes ready.');
        await until(() => provider.runs.length === 1, 'the PI turn');
        piOpen = tool(provider.runs[0]!, 'pc_open', { target: 'app', value: 'Notepad' });
      } else say(2, 5_000, 'Open Notepad.', 'control_windows');
      await until(() => answerOpen !== undefined, 'the open reaching the PC');
      if (how === 'is overtaken by a later one') {
        say(3, 9_000, 'Open Spotify.', 'control_windows');
        await until(() => status(3) === 'completed', 'the later open');
      }

      say(4, 13_000, 'Type "hello".', 'control_windows');
      // Other commands go on meanwhile.
      say(5, 17_000, 'Pause the music.', 'control_windows');
      await until(() => status(5) === 'completed', 'the unrelated command');
      await quiet();
      expect(typedInto).toEqual(into.length === 2 && into[1] === 'spotify' ? into : ['vscode']);

      if (how === 'fails') pc.mode = 'failing';
      answerOpen!();
      pc.mode = 'healthy';
      await until(() => status(4) !== undefined, 'the waiting words');
      expect(status(4)).toBe(into.length === 2 ? 'completed' : 'refused');
      // Notepad takes the words in a new tab of what was opened, which asks no decision.
      expect(typedInto).toEqual(into.filter(app => app !== 'notepad'));
      expect(pc.typed).toEqual(into.length === 2 ? ['milk', 'hello'] : ['milk']);
      expect(pc.commands.filter(({ command, arguments: args }) => command === 'open_app' && args.newDocument)
        .map(({ arguments: args }) => args)).toEqual(into.includes('notepad') ? [{ app: 'Notepad', newDocument: true }] : []);
      await piOpen;
      if (by === 'PI') provider.runs[0]!.finish('Notepad is open.');
    });

    it('stops a shared tab\'s running scroll while a spoken lookup is still working, and the lookup still answers', async () => {
      const commands: Array<Record<string, unknown>> = [];
      const shared = { tabId: `web-${randomUUID()}`, grant: randomUUID(), frames: [] as WindowsBrowserFrame[] };
      const { service, provider, sessionId, windows } = await startTrialCall({
        scope: 'windows', windowsApp: { commands, shared },
        reflexClassifier: {
          classify: async (_text, targets) => ({ addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
            target: targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null }),
        },
      });
      await windows!.scroll!();
      const call = (delegation: number, offset: number, name: string, words: string) => {
        service.emit(sessionId, { type: 'session.input_transcript.delta', delta: words, start_ms: offset - 900, end_ms: offset - 100 });
        service.emit(sessionId, { type: 'session.delegation.created', offset_ms: offset, delegation: { id: `delegation-${delegation}`, type: 'delegation', target: 'responses', response_id: `resp_${delegation}` } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${delegation}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${delegation}`, name, arguments: '{"request":"model paraphrase"}' } } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${delegation}`, event: { type: 'response.completed' } });
      };
      const outputs = () => service.received(sessionId).filter(frame => frame.type === 'response.item.create' && (frame.item as { type?: string }).type === 'function_call_output')
        .map(frame => frame.item as { call_id: string; output: string });

      call(1, 1_000, 'ask_jarvis', 'Who organized yesterday\'s meeting?');
      await until(() => provider.runs.length === 1, 'the running lookup');
      call(2, 3_000, 'control_windows', 'Stop scrolling.');
      await until(() => outputs().length === 1, 'the stop answered while the lookup runs');
      expect(shared.frames.map(frame => frame.kind === 'act' && frame.input.mode)).toEqual(['continuous', 'stop']);
      expect(outputs()[0]!.call_id).toBe('call-2');
      expect(JSON.parse(outputs()[0]!.output)).toMatchObject({ ok: true, status: 'completed' });
      expect(provider.runs[0]!.aborted).toBe(false);
      expect(provider.runs).toHaveLength(1);

      provider.runs[0]!.finish('Maja Hansen organized it.');
      await until(() => outputs().length === 2, 'the lookup answer');
      expect(outputs()[1]).toMatchObject({ call_id: 'call-1', output: expect.stringContaining('Maja Hansen') as string });
    });

    it.each([
      ['the scroll that ran at Send', false, ['continuous', 'stop']],
      ['never a scroll that replaced it', true, ['continuous', 'continuous']],
    ])('sends a typed stop past a working lookup to %s', async (_name, replaced, modes) => {
      const shared = { tabId: `web-${randomUUID()}`, grant: randomUUID(), frames: [] as WindowsBrowserFrame[] };
      const app: { scroll?: () => Promise<void> } = {};
      const decided: string[] = [];
      const trial = await startTrialCall({
        scope: 'windows', windowsApp: { commands: [], shared },
        reflexClassifier: {
          classify: async (text, targets) => {
            decided.push(text);
            const stop = text === 'Stop scrolling.';
            if (stop && replaced) await app.scroll!();
            return { addressed: true, intent: stop ? 'action' : 'question', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
              target: stop ? targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null : null };
          },
        },
      });
      const { store, provider, device } = trial;
      app.scroll = trial.windows!.scroll!;
      await app.scroll();
      await device.waitFor(() => device.typed.view().ready, 'typed ready');
      device.sendTyped('Who organized yesterday\'s meeting?');
      await until(() => provider.runs.length === 1, 'the working lookup');
      await device.waitFor(() => device.typed.view().saved.length === 1, 'the receipt that frees the next Send');

      device.sendTyped('Stop scrolling.');
      const answers = () => store.messages.filter(message => message.role === 'jarvis');
      if (replaced) await until(() => decided.includes('Stop scrolling.') && shared.frames.length === 2, 'the Decision over the replaced scroll');
      else await until(() => answers().length === 1, 'the stop answered while the lookup works');
      expect(shared.frames.map(frame => frame.kind === 'act' && frame.input.mode)).toEqual(modes);
      expect(provider.runs).toHaveLength(1);
      expect(provider.runs[0]!.aborted).toBe(false);
      expect(store.messages.filter(message => message.role === 'dan').map(message => message.text)).toEqual(['Who organized yesterday\'s meeting?', 'Stop scrolling.']);

      provider.runs[0]!.finish('Maja Hansen organized it.');
      // A stop that did not apply leaves the whole message with Jarvis, in Send order.
      if (replaced) {
        await until(() => provider.runs.length === 2, 'the message handed to Jarvis');
        expect(provider.runs[1]).toMatchObject({ text: 'Stop scrolling.' });
        expect(shared.frames.map(frame => frame.kind === 'act' && frame.input.mode)).toEqual(modes);
      } else {
        await until(() => answers().length === 2, 'the lookup answer');
        expect(provider.runs).toHaveLength(1);
      }
    });

    it('a line lost after a typed stop reached the PC, before its receipt, does not record it as never dispatched', async () => {
      const shared = { tabId: `web-${randomUUID()}`, grant: randomUUID(), frames: [] as WindowsBrowserFrame[] };
      const { app, store, provider, device, windows } = await startTrialCall({
        scope: 'windows', windowsApp: { commands: [], shared },
        reflexClassifier: {
          classify: async (text, targets) => {
            const stop = text === 'Stop scrolling.';
            return { addressed: true, intent: stop ? 'action' : 'question', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
              target: stop ? targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null : null };
          },
        },
      });
      await windows!.scroll!();
      await device.waitFor(() => device.typed.view().ready, 'typed ready');
      device.sendTyped('Who organized yesterday\'s meeting?');
      await until(() => provider.runs.length === 1, 'the working lookup');
      await device.waitFor(() => device.typed.view().saved.length === 1, 'the receipt that frees the next Send');

      // The PC gets the stop and never answers it.
      vi.spyOn(app.workspaceCommands.windowsBrowser, 'receipt').mockReturnValue(false);
      device.sendTyped('Stop scrolling.');
      await until(() => shared.frames.length === 2, 'the stop sent to the PC');
      device.close();
      await quiet();
      expect(shared.frames.map(frame => frame.kind === 'act' && frame.input.mode)).toEqual(['continuous', 'stop']);
      expect(store.marks).toEqual([]);
    });

    it('acts where Dan was when he began to speak, and on the surface he has since moved to for the next request', async () => {
      const commands: Array<Record<string, unknown>> = [];
      const shared = { tabId: `web-${randomUUID()}`, grant: randomUUID(), frames: [] as WindowsBrowserFrame[] };
      const offeredSharedTab: boolean[] = [];
      const { service, device, sessionId, windows } = await startTrialCall({
        scope: 'windows', windowsApp: { commands, shared },
        reflexClassifier: {
          classify: async (_text, targets) => {
            offeredSharedTab.push(targets.some(({ choice }) => choice.startsWith('browser_shared_')));
            return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
              target: targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ??
                targets.find(({ arguments: args }) => args.operation === 'navigate' && args.page === 'notes') ?? null };
          },
        },
      });
      await windows!.scroll!();
      const say = (words: string, at: number) => { service.emit(sessionId, { type: 'session.input_transcript.delta', delta: words, start_ms: at, end_ms: at + 800 }); };
      const delegate = (n: number, at: number) => {
        service.emit(sessionId, { type: 'session.delegation.created', offset_ms: at, delegation: { id: `delegation-${n}`, type: 'delegation', target: 'responses', response_id: `resp_${n}` } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${n}`, name: 'control_windows', arguments: '{"request":"model paraphrase"}' } } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.completed' } });
        return until(() => service.received(sessionId).some(frame => frame.type === 'response.item.create' && (frame.item as { call_id?: string }).call_id === `call-${n}`), `the result of call-${n}`);
      };

      say('Stop scrolling.', 0);
      await quiet();
      const desktopOrigin = { sessionId: windows!.context.windowsOrigin.sessionId, surface: 'desktop' };
      device.sendRaw(JSON.stringify({ type: 'jarvis.live.windows.context', revision: 1, windowsOrigin: desktopOrigin }));
      await device.waitFor(() => device.of('jarvis.live.windows.context.result').length === 1, 'the move');
      await delegate(1, 1_000);
      expect(shared.frames.map(frame => frame.kind === 'act' && frame.input.mode)).toEqual(['continuous', 'stop']);
      expect(commands).toEqual([]);

      say('Open Notes.', 2_000);
      await delegate(2, 3_000);
      expect(offeredSharedTab).toEqual([true, false]);
      expect(commands).toEqual([expect.objectContaining({ operation: 'navigate', page: 'notes' })]);
      expect(shared.frames).toHaveLength(2);
    });

    /** A trial call sharing a scrolling tab, whose Decision over a typed message answers only once `decide` is called. */
    async function heldDecision(stops: boolean) {
      const shared = { tabId: `web-${randomUUID()}`, grant: randomUUID(), frames: [] as WindowsBrowserFrame[] };
      let decide!: () => void;
      const decided = new Promise<void>(resolve => { decide = resolve; });
      const asked: string[] = [];
      const trial = await startTrialCall({
        scope: 'windows', windowsApp: { commands: [], shared },
        reflexClassifier: {
          classify: async (text, targets) => {
            asked.push(text);
            await decided;
            return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
              target: stops ? targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null : null };
          },
        },
      });
      await trial.windows!.scroll!();
      await trial.device.waitFor(() => trial.device.typed.view().ready, 'typed ready');
      const modes = () => shared.frames.map(frame => frame.kind === 'act' && frame.input.mode);
      return { ...trial, shared, asked, decide, modes };
    }
    type Held = Awaited<ReturnType<typeof heldDecision>>;
    const reconnect = async ({ device, windows }: Held) => {
      device.offer(offerSdp(2), windows!.context);
      await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the reconnect');
    };
    const messages = ({ store }: Held) => store.messages.map(message => [message.role, message.text]);
    const spoken = ({ service }: Held) => service.sessionIds().flatMap(id => service.received(id)).filter(isVoiced);

    it.each([
      ['the call reconnected', 'The call connection changed before the stop was sent, so nothing was stopped.', reconnect],
      ['sharing the tab ended', 'Sharing that tab has ended, so nothing was stopped.', async ({ app, shared }: Held) => {
        app.workspaceCommands.windowsBrowser.revokeGrant(shared.grant);
      }],
    ])('answers a typed stop it could not send because %s while Decision decided it, and sends nothing', async (_name, reply, interrupt) => {
      const held = await heldDecision(true);
      held.device.sendTyped('Stop scrolling.');
      await until(() => held.asked.length === 1, 'the Decision');
      await interrupt(held);
      held.decide();
      await until(() => held.store.messages.length === 2, 'the stored outcome');
      await quiet();
      expect(messages(held)).toEqual([['dan', 'Stop scrolling.'], ['jarvis', reply]]);
      expect(held.modes()).toEqual(['continuous']);
      expect(held.provider.runs).toEqual([]);
    });

    it('sends nothing for a typed stop, and answers nothing, if Dan presses Stop while Decision decides it', async () => {
      const held = await heldDecision(true);
      held.device.sendTyped('Stop scrolling.');
      await until(() => held.asked.length === 1, 'the Decision');
      const id = held.device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
      await held.device.waitFor(() => held.device.results.has(id), 'the stop result');
      held.decide();
      await quiet();
      // Stop all itself stops the running scroll (#2762); the typed stop sends none of its own.
      expect(held.modes()).toEqual(['continuous', 'stop']);
      expect(held.provider.runs).toEqual([]);
      expect(messages(held)).toEqual([['dan', 'Stop scrolling.']]);
    });

    it('asks Jarvis an ordinary typed message the call reconnected under, with no Windows authority, and Dan\'s Stop still reaches it', async () => {
      const held = await heldDecision(false);
      held.device.sendTyped('Open the first result.');
      await until(() => held.asked.length === 1, 'the Decision');
      await reconnect(held);
      held.decide();
      await until(() => held.provider.runs.length === 1, 'the Jarvis turn');
      const run = held.provider.runs[0]!;
      expect(run.text).toBe('Open the first result.');
      // Unbound Windows turns are refused every implicit desktop, browser and PC action.
      expect(isWindowsScopeUnboundForMessage(ownerId, run.messageId)).toBe(true);
      run.finish('I could not reach your tab.');
      await until(() => held.store.messages.length === 2, 'the stored answer');
      await quiet();
      expect(messages(held)).toEqual([['dan', 'Open the first result.'], ['jarvis', 'I could not reach your tab.']]);
      expect(spoken(held)).toEqual([]);

      held.device.sendTyped('Then open Notes.');
      await until(() => held.provider.runs.length === 2, 'the next Jarvis turn');
      held.device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
      await until(() => held.provider.runs[1]!.aborted, 'the stopped turn');
      await until(() => held.modes().length === 2, 'the running scroll to be stopped');
      expect(held.modes()).toEqual(['continuous', 'stop']);
    });

    it('never dispatches a typed message Dan stopped after the call reconnected under it', async () => {
      const held = await heldDecision(false);
      held.device.sendTyped('Open the first result.');
      await until(() => held.asked.length === 1, 'the Decision');
      await reconnect(held);
      const id = held.device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
      await held.device.waitFor(() => held.device.results.has(id), 'the stop result');
      held.decide();
      await quiet();
      expect(held.provider.runs).toEqual([]);
      expect(messages(held)).toEqual([['dan', 'Open the first result.']]);
    });

    /** A typed Windows trial call whose app is also Dan's PC, with PI calling tools as the running turn does. */
    async function pcTurnCall(reflexClassifier?: ReflexClassifier, firstMessageId?: number) {
      const shared = { tabId: `web-${randomUUID()}`, otherTabId: `web-${randomUUID()}`, grant: randomUUID(), frames: [] as WindowsBrowserFrame[] };
      const commands: Array<Record<string, unknown>> = [];
      const pcFrames: DesktopPcFrame[] = [];
      const piAuth = createPiAuth(config.auth.tenantId, 'B'.repeat(43));
      let release: (() => void) | undefined;
      let pause = false;
      let reading = false;
      const trial = await startTrialCall({
        scope: 'windows', windowsApp: { commands, shared, pcFrames }, piAuth, ...(reflexClassifier ? { reflexClassifier } : {}), firstMessageId,
        proactiveRead: () => pause ? new Promise(resolve => { reading = true; release = () => resolve(undefined); }) : Promise.resolve(undefined),
      });
      // The tool route reads the turn's owner message before it runs a tool.
      trial.store.store.getHistory = async () => ({ messages: trial.store.messages }) as never;
      const tool = async (messageId: string, name: string, payload: object) => (await trial.app.inject({
        method: 'POST', url: `/tools/${name}`, payload,
        headers: { authorization: `Bearer ${piAuth.dispatch.token}`, 'x-jarvis-message-id': messageId, 'x-jarvis-pi': 'turn' },
      })).json() as Record<string, unknown>;
      const openApp = (messageId: string) => tool(messageId, 'pc_open', { target: 'app', value: 'spotify' });
      const openNotes = (messageId: string, target?: 'desktop' | 'all') => tool(messageId, 'workspace_command',
        { commandId: `notes-${randomUUID()}`, operation: 'navigate', page: 'notes', ...(target ? { target } : {}) });
      const pcCommands = () => pcFrames.flatMap(frame => frame.event === 'pc-command' ? [frame.data.command] : []);
      await trial.device.waitFor(() => trial.device.typed.view().ready, 'typed ready');
      return {
        ...trial, shared, commands, openApp, openNotes, pcCommands, tool,
        pauseProactive: () => { pause = true; },
        readingProactive: () => reading,
        resumeProactive: () => release?.(),
      };
    }
    const lostAccess = [
      ['the call reconnected', async ({ device, windows }: Awaited<ReturnType<typeof pcTurnCall>>) => {
        device.offer(offerSdp(2), windows!.context);
        await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the reconnect');
      }],
      ['sharing the tab ended', async ({ app, shared }: Awaited<ReturnType<typeof pcTurnCall>>) => {
        app.workspaceCommands.windowsBrowser.revokeGrant(shared.grant);
        // Many later shares end too: none of them may bring this one back.
        for (let ended = 0; ended < 300; ended += 1) app.workspaceCommands.windowsBrowser.revokeGrant(randomUUID());
      }],
    ] as const;

    it.each(lostAccess)('gives PI no Windows authority if %s while it prepared a typed turn, and keeps the ordinary answer', async (_name, interrupt) => {
      const call = await pcTurnCall();
      call.pauseProactive();
      call.device.sendTyped('Open Spotify.');
      await until(() => call.readingProactive(), 'the typed turn preparing');
      await interrupt(call);
      call.resumeProactive();
      await until(() => call.provider.runs.length === 1, 'the Jarvis turn');
      const run = call.provider.runs[0]!;
      expect((await call.openApp(run.messageId)).outcome).toBe('refused');
      for (const target of [undefined, 'desktop', 'all'] as const) {
        expect((await call.openNotes(run.messageId, target)).outcome).toBe('refused');
      }
      expect(call.pcCommands()).toEqual([]);
      expect(call.commands).toEqual([]);
      run.finish('I could not open it on your PC.');
      await until(() => call.store.messages.length === 2, 'the stored answer');
      expect(call.store.messages.map(message => [message.role, message.text])).toEqual([['dan', 'Open Spotify.'], ['jarvis', 'I could not open it on your PC.']]);
    });

    it.each(lostAccess)('refuses a running typed turn\'s PC and app actions once %s', async (_name, interrupt) => {
      const call = await pcTurnCall();
      call.device.sendTyped('Open Spotify, then my notes.');
      await until(() => call.provider.runs.length === 1, 'the Jarvis turn');
      const run = call.provider.runs[0]!;
      expect(await call.openApp(run.messageId)).toMatchObject({ outcome: 'ok' });
      expect(call.pcCommands()).toEqual(['open_app']);
      await interrupt(call);
      expect((await call.openApp(run.messageId)).outcome).toBe('refused');
      for (const target of [undefined, 'desktop', 'all'] as const) {
        expect((await call.openNotes(run.messageId, target)).outcome).toBe('refused');
      }
      expect(call.pcCommands()).toEqual(['open_app']);
      expect(call.commands).toEqual([]);
      run.finish('Spotify is open.');
      await until(() => call.store.messages.length === 2, 'the stored answer');
    });

    /** A spoken ask as the provider delivers it: Dan's words, then the delegation and its tool call. */
    const sayAsk = (
      { service }: Awaited<ReturnType<typeof pcTurnCall>>, sessionId: string, words: string, at: number,
      { delegation = 'delegation-1', callId = 'call-1', name = 'ask_jarvis' } = {},
    ) => {
      service.emit(sessionId, { type: 'session.input_transcript.delta', delta: words, start_ms: at, end_ms: at + 800 });
      service.emit(sessionId, { type: 'session.delegation.created', offset_ms: at + 900, delegation: { id: delegation, type: 'delegation', target: 'responses', response_id: `resp_${delegation}` } });
      service.emit(sessionId, { type: 'response.event', delegation_id: delegation, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: callId, name, arguments: '{"request":"model paraphrase"}' } } });
      service.emit(sessionId, { type: 'response.event', delegation_id: delegation, event: { type: 'response.completed' } });
    };
    const refusesWindows = async (call: Awaited<ReturnType<typeof pcTurnCall>>, messageId: string) => {
      expect((await call.openApp(messageId)).outcome).toBe('refused');
      for (const target of [undefined, 'desktop', 'all'] as const) {
        expect((await call.openNotes(messageId, target)).outcome).toBe('refused');
      }
    };
    const spokenHistory = (call: Awaited<ReturnType<typeof pcTurnCall>>) => call.store.messages.map(message => [message.role, message.text]);

    it.each(lostAccess)('gives PI no Windows authority if %s while it prepared a spoken turn, and keeps the ordinary answer', async (_name, interrupt) => {
      const call = await pcTurnCall();
      call.pauseProactive();
      sayAsk(call, call.sessionId, 'Open Spotify.', 0);
      await until(() => call.readingProactive(), 'the spoken turn preparing');
      await interrupt(call);
      call.resumeProactive();
      await until(() => call.provider.runs.length === 1, 'the Jarvis turn');
      const run = call.provider.runs[0]!;
      await refusesWindows(call, run.messageId);
      expect(call.pcCommands()).toEqual([]);
      expect(call.commands).toEqual([]);
      run.finish('I could not open it on your PC.');
      await until(() => call.store.messages.length === 2, 'the stored answer');
      expect(spokenHistory(call)).toEqual([['dan', 'Open Spotify.'], ['jarvis', 'I could not open it on your PC.']]);
    });

    it.each(lostAccess)('refuses a running spoken turn\'s PC and app actions once %s', async (_name, interrupt) => {
      const call = await pcTurnCall();
      sayAsk(call, call.sessionId, 'Open Spotify, then my notes.', 0);
      await until(() => call.provider.runs.length === 1, 'the Jarvis turn');
      const run = call.provider.runs[0]!;
      expect(await call.openApp(run.messageId)).toMatchObject({ outcome: 'ok' });
      expect(call.pcCommands()).toEqual(['open_app']);
      await interrupt(call);
      await refusesWindows(call, run.messageId);
      expect(call.pcCommands()).toEqual(['open_app']);
      expect(call.commands).toEqual([]);
      run.finish('Spotify is open.');
      await until(() => call.store.messages.length === 2, 'the stored answer');
    });

    it('gives a spoken turn no Windows authority when sharing ended between his words and the delegation', async () => {
      const call = await pcTurnCall();
      call.service.emit(call.sessionId, { type: 'session.input_transcript.delta', delta: 'Open Spotify.', start_ms: 0, end_ms: 800 });
      await quiet();
      call.app.workspaceCommands.windowsBrowser.revokeGrant(call.shared.grant);
      call.service.emit(call.sessionId, { type: 'session.delegation.created', offset_ms: 900, delegation: { id: 'delegation-1', type: 'delegation', target: 'responses', response_id: 'resp_1' } });
      call.service.emit(call.sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call-1', name: 'ask_jarvis', arguments: '{"request":"x"}' } } });
      call.service.emit(call.sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.completed' } });
      await until(() => call.provider.runs.length === 1, 'the Jarvis turn');
      await refusesWindows(call, call.provider.runs[0]!.messageId);
      expect(call.pcCommands()).toEqual([]);
      expect(call.commands).toEqual([]);
    });

    it('never lets a reconnect that reuses the provider\'s ids give an older spoken turn access again, while a new request gets its own', async () => {
      const call = await pcTurnCall();
      sayAsk(call, call.sessionId, 'Open Spotify.', 0);
      await until(() => call.provider.runs.length === 1, 'the Jarvis turn');
      const older = call.provider.runs[0]!;
      call.device.offer(offerSdp(2), call.windows!.context);
      await call.device.waitFor(() => call.device.of('jarvis.live.ready').length === 2, 'the reconnect');
      const reconnected = call.service.sessionIds().at(-1)!;
      await until(() => call.service.attached(reconnected), 'the new sideband');

      sayAsk(call, reconnected, 'Open Spotify.', 10_000);
      await quiet();
      expect(call.provider.runs).toHaveLength(1);
      await refusesWindows(call, older.messageId);
      expect(call.pcCommands()).toEqual([]);
      older.finish('I could not open it on your PC.');
      await until(() => call.store.messages.some(message => message.role === 'jarvis'), 'the older answer');

      sayAsk(call, reconnected, 'Open Spotify now.', 20_000, { delegation: 'delegation-2', callId: 'call-2' });
      await until(() => call.provider.runs.length === 2, 'the new turn');
      expect(await call.openApp(call.provider.runs[1]!.messageId)).toMatchObject({ outcome: 'ok' });
      expect(call.pcCommands()).toEqual(['open_app']);
    });

    it('gives a truly new spoken request the tab Dan has moved to, and nothing of the share he ended', async () => {
      const call = await pcTurnCall();
      call.app.workspaceCommands.windowsBrowser.revokeGrant(call.shared.grant);
      call.device.sendRaw(JSON.stringify({
        type: 'jarvis.live.windows.context', revision: 1,
        windowsOrigin: { sessionId: call.windows!.context.windowsOrigin.sessionId, surface: 'browser', tabId: call.shared.otherTabId },
      }));
      await call.device.waitFor(() => call.device.of('jarvis.live.windows.context.result').length === 1, 'the move');
      expect(call.device.of('jarvis.live.windows.context.result')[0]).toMatchObject({ applied: true });

      sayAsk(call, call.sessionId, 'Open Spotify.', 1_000);
      await until(() => call.provider.runs.length === 1, 'the Jarvis turn');
      const run = call.provider.runs[0]!;
      expect(await call.openApp(run.messageId)).toMatchObject({ outcome: 'ok' });
      expect(call.pcCommands()).toEqual(['open_app']);
    });

    /** Every way PI can move what Dan shared: the shared tab, Chrome on the PC, a new internal tab and the app's own controls. */
    const sharedBrowserAsks = [
      ['browser_do', { goal: 'scroll down' }],
      ['browser_do_shared', { goal: 'scroll down' }],
      ['browser_do', { goal: 'scroll down', surface: 'chrome' }],
      ['browser_do', { goal: 'open the news', url: 'https://www.dr.dk/', newTab: true }],
    ] as const;
    const reached = (call: Awaited<ReturnType<typeof pcTurnCall>>) => call.shared.frames.length + call.pcCommands().length + call.commands.length;
    const connectPhone = (app: ReturnType<typeof buildApp>) => {
      const commands: Array<Record<string, unknown>> = [];
      const connection: { sessionId: string } = app.workspaceCommands.connect(ownerId, (event, data) => {
        if (event === 'workspace-command' && 'command' in data) {
          commands.push(data.command as unknown as Record<string, unknown>);
          setImmediate(() => app.workspaceCommands.acknowledge(ownerId, connection.sessionId, data.command.commandId, true));
        }
        return true;
      }, false);
      app.workspaceCommands.updateSnapshot(ownerId, connection.sessionId,
        { device: { kind: 'phone' }, windows: [], contextPanelOpen: false, view: { page: 'home' } } as never);
      return commands;
    };

    const askers = [
      ['spoken', (call: Awaited<ReturnType<typeof pcTurnCall>>) => sayAsk(call, call.sessionId, 'Scroll the news, then open Notes on my phone.', 0)],
      ['typed', (call: Awaited<ReturnType<typeof pcTurnCall>>) => { call.device.sendTyped('Scroll the news, then open Notes on my phone.'); }],
    ] as const;
    it.each(askers.flatMap(asker => lostAccess.map(lost => [asker[0], lost[0], asker[1], lost[1]] as const)))(
      'refuses a running %s turn\'s browser and Windows control once %s, and still opens what Dan names on his phone',
      async (_kind, _name, ask, interrupt) => {
        // Ids no earlier case used: the fast path's process-wide receipts are keyed by message id and would answer for browser_do.
        const call = await pcTurnCall(undefined, 900_000);
        const phone = connectPhone(call.app);
        ask(call);
        await until(() => call.provider.runs.length === 1, 'the Jarvis turn');
        const run = call.provider.runs[0]!;
        for (const [name, input] of sharedBrowserAsks) {
          const before = reached(call);
          const response = await call.tool(run.messageId, name, input);
          expect(reached(call), `${name} ${JSON.stringify(input)} reaches the app while he shares: ${JSON.stringify(response)}`).toBeGreaterThan(before);
        }
        expect(call.shared.frames.length).toBeGreaterThan(0);
        expect(call.pcCommands().length).toBeGreaterThan(0);

        await interrupt(call);
        const after = reached(call);
        for (const [name, input] of [...sharedBrowserAsks, ['control_windows', { request: 'Open Notes.' }] as const]) {
          expect((await call.tool(run.messageId, name, input)).outcome, `${name} ${JSON.stringify(input)}`).toBe('refused');
        }
        expect(reached(call)).toBe(after);

        expect(await call.tool(run.messageId, 'workspace_command',
          { commandId: `phone-${randomUUID()}`, operation: 'navigate', page: 'notes', target: 'phone' })).toMatchObject({ outcome: 'ok' });
        expect(phone).toEqual([expect.objectContaining({ page: 'notes', target: 'phone' })]);
        expect(await call.tool(run.messageId, 'get_system_health', {})).toMatchObject({ outcome: 'ok' });
        expect(reached(call)).toBe(after);
      });

    it.each(lostAccess)('sends nothing for a spoken Windows control if %s while it was being decided', async (name, interrupt) => {
      let decide!: () => void;
      const decided = new Promise<void>(resolve => { decide = resolve; });
      let asked = false;
      const call = await pcTurnCall({
        classify: async (_text, targets) => {
          asked = true;
          await decided;
          return { addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
            target: targets.find(({ arguments: args }) => args.operation === 'navigate' && args.page === 'notes') ?? null };
        },
      });
      sayAsk(call, call.sessionId, 'Open Notes.', 0, { name: 'control_windows' });
      await until(() => asked, 'the Decision');
      await interrupt(call);
      decide();
      await until(() => call.device.of('jarvis.live.work.finished').length === 1, 'the end of the old control');
      expect(call.commands).toEqual([]);
      expect(call.pcCommands()).toEqual([]);
      const outputs = call.service.sessionIds().flatMap(id => call.service.received(id))
        .flatMap(frame => {
          const item = frame.item as { type?: string; output?: unknown } | undefined;
          return item?.type === 'function_call_output' ? [JSON.parse(String(item.output)) as unknown] : [];
        });
      // A replaced call has nobody to answer: the work detaches and nothing reaches the new connection.
      if (name === 'the call reconnected') {
        expect(call.device.of('jarvis.live.work.finished')[0]).toMatchObject({ outcome: 'detached_done' });
        expect(outputs).toEqual([]);
      } else {
        expect(outputs).toEqual([{ ok: false, status: 'refused', message: 'Windows access for this request ended, so nothing was sent.' }]);
      }
    });

    it('lists typed actions before Decision, and Dan\'s Stop cancels the one deciding and the one waiting behind it for good', async () => {
      const held = await heldDecision(false);
      const { device } = held;
      device.sendTyped('Open the first result.');
      await until(() => held.asked.length === 1, 'the Decision');
      await device.waitFor(() => device.typed.view().saved.length === 1, 'the receipt that frees the next Send');
      device.sendTyped('Then open Notes.');
      await device.waitFor(() => device.of('jarvis.live.work.started').length === 2, 'both lookups listed');

      device.control('jarvis.live.stop', { target: { kind: 'all_work' } });
      await device.waitFor(() => device.of('jarvis.live.work.finished').length === 2, 'both lookups stopped');
      expect(device.of('jarvis.live.work.finished').map(frame => frame.outcome)).toEqual(['stopped', 'stopped']);
      held.decide();
      await quiet();
      expect(held.provider.runs).toEqual([]);
      expect(held.modes()).toEqual(['continuous', 'stop']);
      expect(held.store.messages.map(message => [message.role, message.text])).toEqual([['dan', 'Open the first result.'], ['dan', 'Then open Notes.']]);
    });

    it('offers both tools beside the three Voice tools and the default Instructions text in both places, with no Settings stored', async () => {
      const { service } = await startTrialCall({ settingsStore: settingsWith({}) });
      const [{ session }] = service.creates as [{ session: Record<string, unknown> }];
      expect(toolNames(session)).toEqual(expect.arrayContaining([LIVE_TOOL_WATCH_FOR_CHANGE, LIVE_TOOL_REPORT_OBSERVATION]));
      expect(toolNames(session)).toHaveLength(buildRealtimeTools({}).length + 2);
      const { live, responses } = instructionsOf(session);
      expect(live).toBe(`${baseline}\n\n${defaultSettings.voice.sharedViewInstruction}`);
      expect(responses).toBe(live);
      // Dan's approved language rule, spelled out so an empty or reworded constant cannot pass.
      expect(live).toContain('\n\nMaintain the conversation language when starting video or changing the scene.\n\n');
      expect(defaultSettings.voice.sharedViewInstruction).toContain('even when he hasn\'t asked you to watch for anything');
    });

    it('offers the same text when the app has no Settings store, and falls back to it, with a log, when the store cannot be read', async () => {
      const none = await startTrialCall();
      expect(instructionsOf(none.service.creates[0]!.session).live).toBe(`${baseline}\n\n${defaultSettings.voice.sharedViewInstruction}`);

      const broken = await startTrialCall({ settingsStore: { read: async () => { throw new Error('private detail'); }, write: async () => undefined } as SettingsStore });
      const { live } = instructionsOf(broken.service.creates[0]!.session);
      expect(live).toBe(`${baseline}\n\n${defaultSettings.voice.sharedViewInstruction}`);
      expect(live).not.toContain('private detail');
      expect(toolNames(broken.service.creates[0]!.session)).toContain(LIVE_TOOL_REPORT_OBSERVATION);
    });

    it('keeps the text for the running call across a reconnect, reads Dan\'s edit for the next call, and a blank text drops only the text: both tools stay', async () => {
      const stored: Record<string, string> = { 'voice.shared_view_instruction': JSON.stringify('Say nothing about my screen unless I ask.') };
      const { service, device, dial } = await startTrialCall({ settingsStore: settingsWith(stored) });
      expect(instructionsOf(service.creates[0]!.session).live).toBe(`${baseline}\n\nSay nothing about my screen unless I ask.`);

      stored['voice.shared_view_instruction'] = JSON.stringify('   ');
      device.offer(offerSdp(2));
      await device.waitFor(() => device.of('jarvis.live.ready').length === 2, 'the reconnect');
      expect(service.creates[1]!.session).toEqual(service.creates[0]!.session);

      device.end();
      await device.waitFor(() => device.state() === 'ended', 'the ended call');
      await dial();
      expect(service.creates).toHaveLength(3);
      const blank = service.creates[2]!.session;
      expect(instructionsOf(blank).live).toBe(baseline);
      expect(instructionsOf(blank).responses).toBe(baseline);
      expect(toolNames(blank)).toEqual(expect.arrayContaining([LIVE_TOOL_WATCH_FOR_CHANGE, LIVE_TOOL_REPORT_OBSERVATION]));
    });

    it('answers a report with no share, and no registration of any kind, as not recorded, through the app\'s own tools, and runs no Voice work', async () => {
      const { service, provider, sessionId } = await startTrialCall();
      service.emit(sessionId, { type: 'session.delegation.created', delegation: { id: 'delegation-1', type: 'delegation', target: 'responses', response_id: 'resp_1' } });
      service.emit(sessionId, {
        type: 'response.event', delegation_id: 'delegation-1',
        event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call-1', name: LIVE_TOOL_REPORT_OBSERVATION, arguments: JSON.stringify({ source: 'screen', observation: 'A build error banner is showing.' }) } },
      });
      service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.completed' } });
      await until(() => JSON.stringify(service.received(sessionId)).includes('not_sharing'), 'the answer to the report');
      const frames = service.received(sessionId);
      const output = frames.find(frame => frame.type === 'response.item.create' && (frame.item as { type?: string }).type === 'function_call_output');
      expect(JSON.parse(String((output!.item as { output: unknown }).output))).toMatchObject({ ok: false, status: 'not_recorded', reason: 'not_sharing' });
      expect(frames.some(frame => frame.type === 'response.create')).toBe(true);
      expect(provider.runs).toEqual([]);
    });

    // The next live test of "Jarvis notices what I share while I stay silent" reads these rows. REAL: the trial wiring, the transport's share lifecycle
    // and the tools. SIMULATED: every provider frame. The log carries stages and counts, never a word of Dan's, an observation or the model's text.
    it('logs the share, an unprompted delegation, the observation, the model\'s speech and a refused stale report as stages, with no content', async () => {
      const logs: string[] = [];
      const { service, device, sessionId } = await startTrialCall({ logs, shareCamera: true });
      const stages = () => logs.filter(line => line.includes('"msg":"voice.live_entry.shared_view"')).map(line => JSON.parse(line) as Record<string, unknown>);
      const delegate = (n: number, name: string, args: Record<string, unknown>, offset_ms: number) => {
        service.emit(sessionId, { type: 'session.delegation.created', offset_ms, delegation: { id: `delegation-${n}`, type: 'delegation', target: 'responses', response_id: `resp_${n}` } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${n}`, name, arguments: JSON.stringify(args) } } });
        service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.completed' } });
        return until(() => service.received(sessionId).some(frame => frame.type === 'response.item.create' && (frame.item as { call_id?: string }).call_id === `call-${n}`), `the answer to call-${n}`);
      };
      const report = (n: number, offset_ms: number) => delegate(n, LIVE_TOOL_REPORT_OBSERVATION, { source: 'camera', observation: `PRIVATE-OBSERVATION-${n}` }, offset_ms);
      expect(stages()).toEqual([expect.objectContaining({ stage: 'share', source: 'camera', state: 'started', epoch: 1 })]);

      // The model delegates with nothing from Dan, reports what it sees, and then speaks.
      await report(1, 4_000);
      service.emit(sessionId, { type: 'session.output_transcript.delta', delta: 'PRIVATE-SPEECH', start_ms: 4_500, end_ms: 5_000 });
      await until(() => stages().some(row => row.stage === 'spoke'), 'the model speech to be seen');
      expect(stages().slice(1)).toEqual([
        expect.objectContaining({ stage: 'delegation', target: 'responses', sharing: 'camera', inputFragments: 0 }),
        expect.objectContaining({ stage: 'call', tool: LIVE_TOOL_REPORT_OBSERVATION, sharing: 'camera', inputFragments: 0 }),
        expect.objectContaining({ stage: 'result', tool: LIVE_TOOL_REPORT_OBSERVATION, source: 'camera', status: 'noted', epoch: 1 }),
        expect.objectContaining({ stage: 'spoke', after: LIVE_TOOL_REPORT_OBSERVATION }),
      ]);
      expect(stages().find(row => row.stage === 'delegation')).not.toHaveProperty('sinceInputMs');

      // A delegation after Dan spoke says so in numbers; the words themselves are not logged.
      service.emit(sessionId, { type: 'session.input_transcript.delta', delta: 'PRIVATE-WORDS', start_ms: 6_000, end_ms: 6_400 });
      service.emit(sessionId, { type: 'session.delegation.created', offset_ms: 6_900, delegation: { id: 'delegation-2', type: 'delegation', target: 'responses', response_id: 'resp_2' } });
      await until(() => stages().filter(row => row.stage === 'delegation').length === 2, 'the second delegation');
      expect(stages().filter(row => row.stage === 'delegation')[1]).toMatchObject({ inputFragments: 1, sinceInputMs: 500 });

      // Dan stops sharing: the old source is over, and a report about it afterwards is refused as such.
      const stop = device.control('jarvis.live.share', { source: 'camera', state: 'stopped' });
      await device.waitFor(() => device.results.has(stop), 'the share stop result');
      await report(3, 8_000);
      const rows = stages();
      expect(rows).toContainEqual(expect.objectContaining({ stage: 'share', source: 'camera', state: 'stopped', epoch: 1 }));
      expect(rows.filter(row => row.stage === 'call').at(-1)).toMatchObject({ sharing: 'none' });
      expect(rows.filter(row => row.stage === 'result').at(-1)).toMatchObject({ status: 'not_recorded', reason: 'not_sharing', source: 'camera' });

      const everything = logs.join('\n');
      for (const secret of ['PRIVATE-OBSERVATION', 'PRIVATE-SPEECH', 'PRIVATE-WORDS', 'delegation-1', 'call-1', 'resp_1', sessionId]) expect(everything).not.toContain(secret);
    });

    // Whether the model stops when Dan talks over it, read from the provider's own transcript timeline. SIMULATED: every provider frame.
    it('logs how long the model went on after Dan began talking over it, clipped to the overlap and whatever order fragments arrive in', async () => {
      const logs: string[] = [];
      const { service, device, sessionId } = await startTrialCall({ logs, shareCamera: true });
      const stages = () => logs.filter(line => line.includes('"msg":"voice.live_entry.shared_view"')).map(line => JSON.parse(line) as Record<string, unknown>);
      const say = (side: 'input' | 'output', spans: readonly (readonly [number, number])[]) => {
        for (const [start_ms, end_ms] of spans) service.emit(sessionId, { type: `session.${side}_transcript.delta`, delta: 'PRIVATE', start_ms, end_ms });
      };
      // The model's stretches, delivered out of order. A break of 800 ms splits the first from the answer after it.
      say('output', [[40_000, 41_000], [2_100, 4_000], [20_000, 23_000], [10_000, 11_000], [1_000, 2_000], [30_000, 33_000], [4_800, 6_000]]);
      // His words arrive after the speech they overlapped, also out of order.
      say('input', [
        // 100 ms over the end of the model, then three seconds on his own.
        [10_900, 14_000],
        // Already talking when the model began, and carrying on: not an interruption.
        [20_400, 21_000], [19_500, 20_200],
        // Carried over, then a new interruption after a break.
        [31_000, 31_500], [29_800, 30_200],
        // Two fragments that overlap each other and run past the model's end.
        [40_700, 41_500], [40_500, 40_900],
        // A repeated fragment and one inside another count once.
        [2_200, 2_400], [1_500, 1_900], [2_200, 2_400], [1_700, 1_900],
        // He talks once the model has finished.
        [7_000, 7_500],
      ]);
      // A delegation sent after those frames, on the same link, shows the host has read them.
      service.emit(sessionId, { type: 'session.delegation.created', offset_ms: 42_000, delegation: { id: 'delegation-9', type: 'delegation', target: 'responses', response_id: 'resp_9' } });
      await until(() => stages().some(row => row.stage === 'delegation'), 'the frames to be read');
      expect(stages().filter(row => row.stage === 'overlap')).toEqual([]);

      device.control('jarvis.live.hangup');
      await until(() => stages().some(row => row.stage === 'overlap'), 'the overlap records');
      const rows = stages().filter(row => row.stage === 'overlap');
      expect(rows.map(({ epoch, sharing, ranOnMs, spokeMs }) => ({ epoch, sharing, ranOnMs, spokeMs }))).toEqual(
        [[2_500, 600], [100, 100], [2_000, 500], [500, 500]].map(([ranOnMs, spokeMs]) => ({ epoch: 1, sharing: 'camera', ranOnMs, spokeMs })),
      );
      expect(logs.join('\n')).not.toContain('PRIVATE');
    });

    // A replaced session's link stays up until it confirms its close, and its timeline is not the new session's. SIMULATED: every provider frame.
    it('keeps what a replaced session still sends out of the new session\'s diagnostics', async () => {
      const logs: string[] = [];
      const call = await startTrialCall({ logs });
      const { service, device, sessionId } = call;
      const rows = (stage: string) => logs.filter(line => line.includes('"msg":"voice.live_entry.shared_view"'))
        .map(line => JSON.parse(line) as Record<string, unknown>).filter(row => row.stage === stage);
      const say = (session: string, side: 'input' | 'output', start_ms: number, end_ms: number) =>
        service.emit(session, { type: `session.${side}_transcript.delta`, delta: 'PRIVATE', start_ms, end_ms });
      const handoff = (session: string, id: string) =>
        service.emit(session, { type: 'session.delegation.created', offset_ms: 20_000, delegation: { id, type: 'delegation', target: 'responses', response_id: `resp_${id}` } });
      say(sessionId, 'output', 1_000, 3_000);
      say(sessionId, 'input', 2_500, 2_900);
      handoff(sessionId, 'delegation-1');
      await until(() => rows('delegation').length === 1, 'the first session\'s frames');
      await offerAgain(call);
      const second = service.sessionIds()[1]!;

      // Late from the replaced session: an overlap of its own, and speech that would stretch or hide the new session's.
      say(sessionId, 'output', 1_000, 6_000);
      say(sessionId, 'input', 2_000, 2_500);
      say(sessionId, 'output', 12_200, 15_000);
      say(sessionId, 'input', 9_800, 10_900);
      handoff(sessionId, 'delegation-2');
      await quiet(200);
      say(second, 'output', 10_000, 12_000);
      say(second, 'input', 11_000, 11_300);
      handoff(second, 'delegation-3');
      await until(() => rows('delegation').some(row => row.epoch === 2), 'the second session\'s frames');

      device.control('jarvis.live.hangup');
      await until(() => rows('overlap').some(row => row.epoch === 2), 'the overlap records');
      expect(rows('overlap').map(({ epoch, ranOnMs, spokeMs }) => ({ epoch, ranOnMs, spokeMs }))).toEqual([
        { epoch: 1, ranOnMs: 500, spokeMs: 400 },
        { epoch: 2, ranOnMs: 1_000, spokeMs: 300 },
      ]);
      expect(rows('delegation').map(row => row.epoch)).toEqual([1, 2]);
      expect(logs.join('\n')).not.toContain('PRIVATE');
    });

    // SIMULATED provider frames: whether Azure reflects input audio or delivers words this late is what these rows are to find out.
    it('logs how much reflected input audio a delegation follows, and words that arrive after PI was asked, never the audio or words', async () => {
      const logs: string[] = [];
      const { service, provider, sessionId } = await startTrialCall({ logs });
      const stages = (stage: string) => logs.filter(line => line.includes('"msg":"voice.live_entry.shared_view"'))
        .map(line => JSON.parse(line) as Record<string, unknown>).filter(row => row.stage === stage);
      const input = (delta: string, start_ms: number) => service.emit(sessionId, { type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 200 });
      const audio = Buffer.alloc(100 * 48, 7).toString('base64');

      service.emit(sessionId, { type: 'session.input_audio.append', audio });
      service.emit(sessionId, { type: 'session.input_audio.append', audio });
      input('PRIVATE-ASK', 100);
      service.emit(sessionId, { type: 'session.delegation.created', offset_ms: 1_000, delegation: { id: 'delegation-1', type: 'delegation', target: 'responses', response_id: 'resp_1' } });
      service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call-1', name: 'ask_jarvis', arguments: '{"request":"x"}' } } });
      service.emit(sessionId, { type: 'response.event', delegation_id: 'delegation-1', event: { type: 'response.completed' } });
      await until(() => provider.runs.length === 1, 'PI asked');
      input('PRIVATE-NEXT', 1_200);
      input('PRIVATE-LATE', 400);
      input('PRIVATE-LATER', 700);
      await until(() => stages('late_input').length > 0, 'the late words to be seen');
      provider.runs[0]!.finish('Done.');
      await quiet(200);

      expect(stages('delegation')).toEqual([expect.objectContaining({ offsetMs: 1_000, inputAudioMs: 200 })]);
      expect(stages('late_input')).toEqual([expect.objectContaining({ behindMs: 600 })]);
      const everything = logs.join('\n');
      for (const secret of ['PRIVATE-', audio.slice(0, 32)]) expect(everything).not.toContain(secret);
    });

    it('holds a bounded number of delegations for late words, writes a bounded number of rows and forgets them with the session', () => {
      const rows: Record<string, unknown>[] = [];
      const diagnostics = createLiveShareDiagnostics({ log: { info: fields => rows.push(fields) }, now: () => 0, sharing: () => false });
      const send = (event: Record<string, unknown>) => diagnostics.provider(event, 1);
      const delegate = (n: number) => send({ type: 'session.delegation.created', offset_ms: n * 1_000, delegation: { id: `delegation-${n}`, type: 'delegation', target: 'responses' } });
      const ask = (n: number) => send({ type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${n}`, name: 'ask_jarvis', arguments: '{}' } } });
      const late = () => send({ type: 'session.input_transcript.delta', delta: 'PRIVATE', start_ms: 1, end_ms: 2 });
      const lateRows = () => rows.filter(row => row.stage === 'late_input').length;
      const ready = () => diagnostics.lifecycle({ kind: 'ready', epoch: 1 } as LiveLifecycleEvent);

      ready();
      for (let n = 1; n <= 33; n += 1) delegate(n);
      ask(1);
      late();
      expect(lateRows()).toBe(0);
      ask(2);
      late();
      late();
      expect(lateRows()).toBe(1);
      // The offset was used up, so a second call of the same delegation starts nothing.
      ask(2);
      late();
      expect(lateRows()).toBe(1);

      for (let n = 34; n <= 100; n += 1) { delegate(n); ask(n); late(); }
      expect(lateRows()).toBe(50);

      ready();
      delegate(1);
      diagnostics.lifecycle({ kind: 'ended', epoch: 1 } as LiveLifecycleEvent);
      ready();
      ask(1);
      late();
      expect(lateRows()).toBe(50);
    });
  });

  describe('the Home briefing Dan opened Live from', () => {
    const speakAsk = (service: FakeFoundryService, sessionId: string, n: number, words: string, at: number) => {
      service.emit(sessionId, { type: 'session.input_transcript.delta', delta: words, start_ms: at, end_ms: at + 800 });
      service.emit(sessionId, { type: 'session.delegation.created', offset_ms: at + 900, delegation: { id: `delegation-${n}`, type: 'delegation', target: 'responses', response_id: `resp_${n}` } });
      service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `call-${n}`, name: 'ask_jarvis', arguments: '{"request":"x"}' } } });
      service.emit(sessionId, { type: 'response.event', delegation_id: `delegation-${n}`, event: { type: 'response.completed' } });
    };
    const notices = (device: LiveDevice) => device.of('jarvis.voice.home_briefing');
    const toModel = (service: FakeFoundryService, sessionId: string) => service.received(sessionId).filter(frame => frame.type === 'response.item.create'
      && (frame.item as { type?: string }).type === 'function_call_output').map(frame => frame.item as { call_id: string; output: string });
    const named = (read: { id: string; revision: string }) => read.id === homeCard.id && read.revision === homeCard.revision;
    const signal = () => new AbortController().signal;

    it('the first spoken ask carries exactly the card Dan opened Live from, the client is told once, and a later ask carries nothing', async () => {
      const { home, port } = fakeHome();
      const { service, store, provider, device, sessionId } = await startTrialCall({ briefing: { port, ref: homeCard } });
      speakAsk(service, sessionId, 1, 'What does that say?', 100);
      await until(() => provider.runs.length === 1, 'the first spoken turn');
      expect(await provider.runs[0]!.homeBriefing!.resolve(signal())).toEqual({ headline: 'Dentist', body: 'The dentist moved to ten.' });
      // The notice is sent before PI's turn starts, but the client reads it from the socket later.
      await device.waitFor(() => notices(device).length === 1, 'the notice');
      expect(notices(device)).toEqual([{ type: 'jarvis.voice.home_briefing', status: 'bound' }]);
      // Home was only ever asked about the one ref, and the card's text is in no frame, no stored line and no log: only PI's turn holds it.
      expect(home.reads.every(named)).toBe(true);
      expect(JSON.stringify([device.frames, store.messages, service.received(sessionId)])).not.toContain('The dentist moved');

      provider.runs[0]!.finish('Done.');
      await until(() => toModel(service, sessionId).length === 1, 'the answer handed back to the model');
      speakAsk(service, sessionId, 2, 'And after that?', 2_000);
      await until(() => provider.runs.length === 2, 'the second spoken turn');
      expect(provider.runs[1]!.homeBriefing).toBeUndefined();
      expect(notices(device)).toHaveLength(1);
      expect(device.closedWith()).toBeUndefined();
    });

    it.each([
      ['stale', 'a newer briefing replaced it since the tap', (home: ReturnType<typeof fakeHome>['home']) => { home.revision = 'rev-2'; }],
      ['unavailable', 'Home cannot answer', (home: ReturnType<typeof fakeHome>['home']) => { home.mode = 'unavailable'; }],
      ['unavailable', 'Home throws', (home: ReturnType<typeof fakeHome>['home']) => { home.mode = 'throws'; }],
    ])('%s: when %s, the ask is withheld before PI is called, the client is told, nothing stands in for the card and the call stays open', async (status, _name, change) => {
      const { home, port } = fakeHome();
      const { service, store, provider, device, sessionId } = await startTrialCall({ briefing: { port, ref: homeCard } });
      const stored = store.messages.length;
      change(home);
      speakAsk(service, sessionId, 1, 'What does that say?', 100);
      await device.waitFor(() => notices(device).length === 1, 'the notice');
      expect(notices(device)).toEqual([{ type: 'jarvis.voice.home_briefing', status }]);
      await until(() => toModel(service, sessionId).length === 1, 'the withheld ask handed back to the model');
      expect(JSON.parse(toModel(service, sessionId)[0]!.output)).toMatchObject({ ok: false, status: 'cancelled_before_dispatch' });
      expect(provider.runs).toHaveLength(0);
      expect(home.reads.every(named)).toBe(true);
      expect(device.state()).toBe('live');
      expect(device.closedWith()).toBeUndefined();
      // Dan's words are his own and stay; the briefing is not asked about again, and the next ask runs without it and without a second notice.
      expect(store.messages.slice(stored).map(message => message.role)).toEqual(['dan']);
      home.mode = 'ok';
      speakAsk(service, sessionId, 2, 'Never mind, what is next?', 2_000);
      await until(() => provider.runs.length === 1, 'the next spoken turn');
      // The withheld question is not asked again behind Dan's back: the only turn PI ever got is the one he asked next, unbound.
      expect(provider.runs[0]!.text).toBe('Never mind, what is next?');
      expect(provider.runs[0]!.homeBriefing).toBeUndefined();
      expect(notices(device)).toHaveLength(1);
    });

    it('a card replaced between the ask\'s own check and the gateway\'s read ends that turn, tells the client after "bound", and stays silent', async () => {
      const { home, port } = fakeHome();
      const { service, provider, device, sessionId } = await startTrialCall({ briefing: { port, ref: homeCard } });
      speakAsk(service, sessionId, 1, 'What does that say?', 100);
      await until(() => provider.runs.length === 1, 'the spoken turn');
      home.revision = 'rev-2';
      const late = await provider.runs[0]!.homeBriefing!.resolve(signal()).catch((error: unknown) => error);
      expect(late).toMatchObject({ status: 'stale' });
      provider.runs[0]!.fail(late as Error);
      await device.waitFor(() => notices(device).length === 2, 'the second notice');
      expect(notices(device).map(frame => frame.status)).toEqual(['bound', 'stale']);
      await until(() => toModel(service, sessionId).length === 1, 'the turn handed back to the model');
      expect(JSON.parse(toModel(service, sessionId)[0]!.output)).toMatchObject({ ok: false, status: 'interrupted_after_dispatch' });
      expect(device.closedWith()).toBeUndefined();
    });

    it('a typed press is the first ask too: it carries the card and the client is told', async () => {
      const { port } = fakeHome();
      const { provider, device } = await startTrialCall({ briefing: { port, ref: homeCard } });
      await device.waitFor(() => device.typed.view().ready, 'typed ready');
      device.sendTyped('What does that say?');
      await until(() => provider.runs.length === 1, 'the typed turn');
      expect(await provider.runs[0]!.homeBriefing!.resolve(signal())).toMatchObject({ headline: 'Dentist' });
      await device.waitFor(() => notices(device).length === 1, 'the notice');
      expect(notices(device)).toEqual([{ type: 'jarvis.voice.home_briefing', status: 'bound' }]);
    });

    it('a typed press that meets a newer briefing is saved and told stale, is never run unbound, not even when the same press is sent again, and the call stays open', async () => {
      const { home, port } = fakeHome();
      const { provider, device } = await startTrialCall({ briefing: { port, ref: homeCard } });
      await device.waitFor(() => device.typed.view().ready, 'typed ready');
      home.revision = 'rev-2';
      device.sendTyped('What does that say?');
      await device.waitFor(() => notices(device).length === 1 && device.typed.view().saved.length === 1, 'the notice and the saved receipt');
      expect(notices(device)).toEqual([{ type: 'jarvis.voice.home_briefing', status: 'stale' }]);
      device.sendRaw(JSON.stringify({ type: 'jarvis.voice.input_text', clientMessageId: typedId(1), text: 'What does that say?' }));
      await quiet();
      expect(provider.runs).toHaveLength(0);
      expect(notices(device)).toHaveLength(1);
      expect(device.closedWith()).toBeUndefined();

      // Dan's own next press is a new question: it runs, without the briefing and without a second notice.
      device.sendTyped('What is next today?');
      await until(() => provider.runs.length === 1, 'the next typed turn');
      expect(provider.runs[0]).toMatchObject({ text: 'What is next today?', homeBriefing: undefined });
      expect(notices(device)).toHaveLength(1);
    });

    it('a call that named no briefing hands PI none and sends no notice, even where Home is available', async () => {
      const { home, port } = fakeHome();
      const { service, provider, device, sessionId } = await startTrialCall({ briefing: { port, ref: undefined } });
      speakAsk(service, sessionId, 1, 'What is next?', 100);
      await until(() => provider.runs.length === 1, 'the spoken turn');
      expect(provider.runs[0]!.homeBriefing).toBeUndefined();
      expect(notices(device)).toEqual([]);
      expect(home.reads).toEqual([]);
    });
  });

  it('takes for each delegation only the words Dan said after the last turn boundary and before it, and nothing it cannot place', () => {
    const words = createLiveSpokenWords();
    const say = (delta: string, start_ms: number, end_ms: number) => words.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms });
    const delegate = (id: string, offset_ms: number) => words.observe({ type: 'session.delegation.created', offset_ms, delegation: { id } });
    expect(words.read('d1')).toEqual({ status: 'no_transcript' });
    say('Check my calendar.', 100, 900);
    expect(words.read('d1')).toEqual({ status: 'uncorrelated' });
    delegate('d1', 1_000);
    delegate('d1', 9_999);
    words.observe({ type: 'session.output_transcript.delta', delta: 'Sure.', start_ms: 1_100, end_ms: 1_800 });
    say('And tomorrow?', 2_000, 2_500);
    say(' Please.', 2_500, 2_900);
    words.observe({ type: 'session.input_transcript.delta', delta: 'unplaceable', start_ms: 'x', end_ms: 1 });
    delegate('d2', 3_000);
    say('Later words.', 3_100, 3_600);
    expect(words.read('d1')).toEqual({ status: 'words', text: 'Check my calendar.' });
    expect(words.read('d2')).toEqual({ status: 'words', text: 'And tomorrow? Please.' });
    expect(words.read('d3')).toEqual({ status: 'uncorrelated' });
  });

  it('counts a typed message as a newer turn where it was sent, unless it was one already saved', () => {
    const asked = (ending: 'none' | 'unanswered' | 'replayed') => {
      const words = createLiveSpokenWords();
      const say = (delta: string, start_ms: number) => words.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 500 });
      say('Call Mum.', 100);
      const sent = words.typedMessageSent();
      expect(sent.hasLaterSpeech?.()).toBe(false);
      if (ending === 'replayed') sent.replayed();
      if (ending === 'unanswered') sent.unanswered();
      say(' Tomorrow.', 2_000);
      expect(sent.hasLaterSpeech?.()).toBe(true);
      words.observe({ type: 'session.delegation.created', offset_ms: 4_000, delegation: { id: 'd' } });
      return words.read('d');
    };
    expect(asked('none')).toEqual({ status: 'words', text: 'Tomorrow.' });
    expect(asked('unanswered')).toEqual({ status: 'words', text: 'Tomorrow.' });
    expect(asked('replayed')).toEqual({ status: 'words', text: 'Call Mum. Tomorrow.' });
  });

  // What arrives after Send is the same in kind each time; a delegation follows at 9 s. No acknowledgement of anything is given.
  // `asked` undefined means nothing runs and Dan is asked to say it again.
  it.each([
    ['late old words and then Stop, no audio reflected', undefined, [], [['Delete the file.', 1_000], [' Stop.', 2_000]], 'Stop.'],
    ['unpunctuated old words, and stop past where the audio stood', 3_000, [], [['delete the file', 2_000], [' stop', 3_200]], undefined],
    ['unpunctuated old words, and stop after a pause', undefined, [], [['delete the file', 1_000], [' stop', 5_200]], 'stop'],
    ['old words transcribed before Send, and stop after it', undefined, [['delete the file', 1_000]], [[' stop', 2_000]], undefined],
    ['a cancel that comes in pieces', undefined, [], [['Delete the file.', 1_000], [' No,', 2_000], [' cancel that.', 2_600]], 'No, cancel that.'],
    ['a stop that belongs to its sentence', undefined, [], [['Don’t', 1_000], [' stop.', 1_300]], 'Don’t stop.'],
    ['a sentence that ends in the word', undefined, [], [['Add a bus', 1_000], [' stop', 1_300]], 'Add a bus stop'],
    ['all of it said after where the audio stood', 500, [], [['Delete the old file.', 1_000], [' Stop.', 5_200]], 'Delete the old file. Stop.'],
    ['Do not | cancel that', undefined, [['Do not', 1_000]], [[' cancel that', 1_600]], 'Do not cancel that'],
    ['Don’t | cancel it', undefined, [['Don’t', 1_000]], [[' cancel it', 1_600]], 'Don’t cancel it'],
    ['Don’t | Stop with a capital', undefined, [['Don’t', 1_000]], [[' Stop', 1_600]], 'Don’t Stop'],
    ['Don’t | stop after a long pause', undefined, [['Don’t', 1_000]], [[' stop', 5_000]], 'stop'],
    ['I don’t | 60 s | Cancel that', undefined, [['I don’t', 1_000]], [[' Cancel that.', 61_500]], 'Cancel that.'],
    ['Slet den ikke | 60 s | Stop', 1_500, [['Slet den ikke', 1_000]], [[' Stop.', 61_500]], 'Stop.'],
    ['Call Mum, not | Add milk', undefined, [['Call Mum, not', 1_000]], [[' Add milk', 1_600]], undefined],
    ['Delete everything, not | call Mum', undefined, [['Delete everything, not', 1_000]], [[' call Mum', 1_600]], undefined],
    ['Text Bob, don’t | Call Mum', undefined, [['Text Bob, don’t', 1_000]], [[' Call Mum', 1_600]], undefined],
    ['Ring mor, ikke | Tilføj mælk', undefined, [['Ring mor, ikke', 1_000]], [[' Tilføj mælk', 1_600]], undefined],
    ['Send it without | Add milk', undefined, [['Send it without', 1_000]], [[' Add milk', 1_600]], undefined],
    ['No, can you please not | Delete it', undefined, [['No, can you please not', 1_000]], [[' Delete it', 1_600]], 'No, can you please not Delete it'],
    ['Do not | cancel that, past where the audio stood', 2_000, [], [['Do not', 1_000], [' cancel that', 2_100]], 'Do not cancel that'],
    ['Add a bus | stop', undefined, [['Add a bus', 1_000]], [[' stop', 1_600]], undefined],
    ['Ikke | stop', undefined, [['Du skal ikke', 1_000]], [[' stop', 1_600]], 'Du skal ikke stop'],
    ['Lad være med at | annuller det', undefined, [['Lad være med at', 1_000]], [[' annuller det', 1_600]], 'Lad være med at annuller det'],
    ['Lad være med at | annullere det', undefined, [['Lad være med at', 1_000]], [[' annullere det', 1_600]], 'Lad være med at annullere det'],
    ['Du må aldrig | afbryd', undefined, [['Du må aldrig', 1_000]], [[' afbryd', 1_600]], 'Du må aldrig afbryd'],
    ['old command, then Don’t | stop', undefined, [['Delete the file.', 1_000]], [[' Don’t', 3_000], [' stop', 3_600]], 'Don’t stop'],
    ['old command, Don’t | stop', undefined, [['Delete the file.', 1_000], [' Don’t', 2_000]], [[' stop', 2_600]], 'Don’t stop'],
    ['a negation that ended its own sentence', undefined, [['I don’t know.', 1_000]], [[' Stop.', 2_000]], 'Stop.'],
    ['Don’t | Delete it, written as a new sentence', undefined, [['Don’t', 1_000]], [[' Delete it', 1_600]], 'Don’t Delete it'],
    ['I don’t want you to | Delete it', undefined, [['I don’t want you to', 1_000]], [[' Delete it', 1_600]], 'I don’t want you to Delete it'],
    ['Lad vær med at | Stop', undefined, [['Lad vær med at', 1_000]], [[' Stop', 1_600]], 'Lad vær med at Stop'],
    ['a finished question that ends in not', undefined, [['Delete the file, why not?', 1_000]], [[' Stop.', 2_000]], 'Stop.'],
    ['a finished Danish sentence that ends in ikke, 30 s earlier', undefined, [['Slet filen, hvorfor ikke.', 1_000]], [[' Stop.', 31_500]], 'Stop.'],
    ['a finished negation 60 s earlier', undefined, [['Det ved jeg ikke.', 1_000]], [[' Stop.', 61_500]], 'Stop.'],
    ['an unfinished command with a negation in it', undefined, [['delete the file I don’t mind', 1_000]], [[' Stop', 1_600]], undefined],
    ['an unfinished command ending in why not, then other words', undefined, [['Delete the file why not', 1_000]], [[' Add milk', 1_600]], undefined],
    ['the same with the other words in lower case', undefined, [['Delete the file why not', 1_000]], [[' add milk', 1_600]], undefined],
    ['Don’t delete | it', undefined, [['Don’t delete', 1_000]], [[' it', 1_600]], 'Don’t delete it'],
    ['an unfinished command ending in why not, then stop after a pause', undefined, [['Delete the file why not', 1_000]], [[' Stop', 5_000]], 'Stop'],
    ['I don’t think you should | Delete it', undefined, [['I don’t think you should', 1_000]], [[' Delete it', 1_600]], undefined],
    ['Don’t | Delete it after a long pause', undefined, [['Don’t', 1_000]], [[' Delete it', 5_000]], undefined],
  ] as const)('after a typed message, takes a bare cancel without the older words: %s', (_name, audio, earlier, later, asked) => {
    for (const unanswered of [false, true]) {
      const words = createLiveSpokenWords();
      const say = ([delta, start_ms]: readonly [string, number]) =>
        words.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 500 });
      if (audio !== undefined) words.observe({ type: 'session.input_audio.append', audio: Buffer.alloc(audio * 48).toString('base64') });
      earlier.forEach(say);
      const sent = words.typedMessageSent();
      if (unanswered) sent.unanswered();
      later.forEach(say);
      words.observe({ type: 'session.delegation.created', offset_ms: 90_000, delegation: { id: 'd' } });
      expect(words.onlyTypedAnswer('d')).toBe(false);
      expect(words.read('d')).toEqual(asked === undefined ? { status: 'uncorrelated' } : { status: 'words', text: asked });
      // Said again, it is heard by itself.
      if (asked !== undefined) continue;
      say([' Stop.', 100_000]);
      words.observe({ type: 'session.delegation.created', offset_ms: 110_000, delegation: { id: 'again' } });
      expect(words.read('again')).toEqual({ status: 'words', text: 'Stop.' });
    }
  });

  it('takes a delegation after a typed hand-off as the model reading that answer unless Dan has spoken since', () => {
    const words = createLiveSpokenWords();
    const say = (delta: string, start_ms: number) => words.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 500 });
    const delegate = (id: string, offset_ms: number) => words.observe({ type: 'session.delegation.created', offset_ms, delegation: { id } });
    delegate('before', 500);
    words.typedAnswerHandedOff('e1');
    // Not yet acknowledged, and no input transcript at all on this session.
    delegate('unacked', 900);
    expect(words.onlyTypedAnswer('unacked')).toBe(true);
    expect(words.onlyTypedAnswer('before')).toBe(false);
    say('Book it.', 1_000);
    words.typedAnswerHandedOff('e2');
    words.observe({ type: 'session.thinking.appended', client_event_id: 'e2', start_ms: 3_000, end_ms: 3_100 });
    // Said before the answer and delegated from before the append: it is his request.
    delegate('early', 2_000);
    expect(words.onlyTypedAnswer('early')).toBe(false);
    delegate('reading', 4_000);
    expect(words.onlyTypedAnswer('reading')).toBe(true);
    say('And tell Mum.', 5_000);
    delegate('spoken', 6_000);
    expect(words.onlyTypedAnswer('spoken')).toBe(false);
    expect(words.onlyTypedAnswer('unknown')).toBe(false);
  });

  it.each([
    ['keeps whole a sentence he was still saying as the answer landed', ['Do not', 4_200], ['delete it.', 5_200], 5_000, 'Do not delete it.'],
    ['drops finished words said just before the answer landed', ['Delete it.', 4_200], ['Stop.', 5_200], 5_000, 'Stop.'],
    ['drops older words when the hand-off is never acknowledged', ['Delete it.', 1_000], ['Stop.', 5_200], undefined, 'Stop.'],
  ] as const)('%s', (_name, before, after, placed, asked) => {
    const words = createLiveSpokenWords();
    const say = ([delta, start_ms]: readonly [string, number]) =>
      words.observe({ type: 'session.input_transcript.delta', delta: ` ${delta}`, start_ms, end_ms: start_ms + 500 });
    say(before);
    words.typedAnswerHandedOff('e1');
    if (placed !== undefined) words.observe({ type: 'session.thinking.appended', client_event_id: 'e1', start_ms: placed, end_ms: placed });
    say(after);
    words.observe({ type: 'session.delegation.created', offset_ms: 6_000, delegation: { id: 'd1' } });
    expect(words.onlyTypedAnswer('d1')).toBe(false);
    expect(words.read('d1')).toEqual({ status: 'words', text: asked });
  });

  describe('when Jarvis starts to speak inside Dan\'s sentence', () => {
    const interleavings = <T>(streams: T[][]): T[][] => streams.every(stream => stream.length === 0)
      ? [[]]
      : streams.flatMap((stream, index) => stream.length === 0 ? [] : interleavings(streams.map((other, at) => (at === index ? other.slice(1) : other)))
        .map(rest => [stream[0]!, ...rest]));
    // Read after every delivery order that keeps each stream's own order.
    const reads = (first: string, reply: string, rest: string) => interleavings<Record<string, unknown>>([
      [
        { type: 'session.input_transcript.delta', delta: first, start_ms: 1_000, end_ms: 1_500 },
        { type: 'session.input_transcript.delta', delta: rest, start_ms: 1_800, end_ms: 2_200 },
      ],
      [{ type: 'session.output_transcript.delta', delta: reply, start_ms: 1_300, end_ms: 1_800 }],
      [{ type: 'session.delegation.created', offset_ms: 2_400, delegation: { id: 'd1' } }],
    ]).map(events => {
      const words = createLiveSpokenWords();
      for (const event of events) words.observe(event);
      return words.read('d1');
    });

    it.each([
      ['an English acknowledgement', 'Do not', 'Mm-hm.', ' delete it.', 'Do not delete it.'],
      ['a Danish acknowledgement', 'Du skal ikke', 'Mm.', ' slette den.', 'Du skal ikke slette den.'],
      ['Jarvis talking on over him', 'Don\'t', 'Your first meeting', ' send it.', 'Don\'t send it.'],
    ])('keeps the negation at %s', (_name, first, reply, rest, asked) => {
      for (const read of reads(first, reply, rest)) expect(read).toEqual({ status: 'words', text: asked });
    });

    // The same times as above: only how the words are written differs.
    it.each([
      ['what ended with a full stop', 'Send it.', ' what time is it?'],
      ['what a new sentence follows', 'Send it', ' What time is it?'],
      ['words the transcriber never capitalised', 'send it', ' what time is it?'],
    ])('does not give PI again %s', (_name, first, rest) => {
      for (const read of reads(first, 'Okay.', rest)) expect(read).toEqual({ status: 'words', text: rest.trim() });
    });

    it('carries a sentence over several acknowledgements, not past a long pause, a delegation or words already passed on', () => {
      const words = createLiveSpokenWords();
      const say = (delta: string, start_ms: number) => words.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 500 });
      const jarvis = (start_ms: number) => words.observe({ type: 'session.output_transcript.delta', delta: 'Mm.', start_ms, end_ms: start_ms + 200 });
      const delegate = (id: string, offset_ms: number) => words.observe({ type: 'session.delegation.created', offset_ms, delegation: { id } });
      const text = (id: string) => words.read(id, true);
      say('Okay. Do', 100);
      jarvis(650);
      say(' not', 900);
      jarvis(1_450);
      say(' delete it', 1_700);
      delegate('d1', 2_300);
      expect(text('d1')).toEqual({ status: 'words', text: 'Okay. Do not delete it' });
      // A delegation ends the reach, so nothing d1 was asked comes back.
      jarvis(2_350);
      say(' now.', 2_600);
      delegate('d2', 3_300);
      expect(text('d2')).toEqual({ status: 'words', text: 'now.' });
      say('Wait', 10_000);
      jarvis(10_600);
      say(' for me.', 13_000);
      delegate('d3', 13_600);
      expect(text('d3')).toEqual({ status: 'words', text: 'for me.' });
      say('Open it', 20_000);
      delegate('d4', 20_600);
      say(' again', 20_700);
      expect(text('d4')).toEqual({ status: 'words', text: 'Open it again' });
      // Reading twice gives the same words; a later delegation is not given them.
      expect(text('d4')).toEqual({ status: 'words', text: 'Open it again' });
      delegate('d5', 21_500);
      expect(text('d4')).toEqual({ status: 'words', text: 'Open it again' });
      expect(text('d5')).toEqual({ status: 'taken', by: ['d4'] });
    });

    it.each(['not yet seen', 'control_windows'])('known limit (#2755): a handoff whose tool call is %s still cuts it, unless a negation waits', name => {
      const cut = (first: string) => {
        const words = createLiveSpokenWords();
        const say = (delta: string, start_ms: number) => words.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 500 });
        const delegate = (id: string, offset_ms: number) => words.observe({ type: 'session.delegation.created', offset_ms, delegation: { id } });
        say(first, 100);
        delegate('other', 700);
        if (name === 'control_windows') {
          words.observe({ type: 'response.event', delegation_id: 'other', event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name, arguments: '{}' } } });
        }
        say(' delete it.', 800);
        delegate('ask', 1_400);
        return words.read('ask');
      };
      expect(cut('Go on and')).toEqual({ status: 'words', text: 'delete it.' });
      expect(cut('Do not')).toEqual({ status: 'words', text: 'Do not delete it.' });
    });
  });

  describe('when the rest of Dan\'s sentence opens with punctuation, a number or "I" (#2755)', () => {
    const transcript = () => {
      const words = createLiveSpokenWords();
      let at = 0;
      const say = (delta: string, pause = 0) => {
        const start_ms = at + 100 + pause;
        at = start_ms + 200;
        words.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms: at });
      };
      const jarvis = (delta: string) => words.observe({ type: 'session.output_transcript.delta', delta, start_ms: at + 10, end_ms: at + 60 });
      const delegate = (id: string) => words.observe({ type: 'session.delegation.created', offset_ms: at + 80, delegation: { id } });
      return { words, say, jarvis, delegate };
    };

    it.each<[string, ...string[]]>([
      ['Delete it', ', not the folder.'],
      ['Send it', ' now', ',', ' not', ' later.'],
      ['Call him at', ' 5', ',', ' not before.'],
      ['Delete it when', ' I', ' say,', ' not now.'],
      ['Do not', ',', ' delete it'],
      ['Send it to Bob,', ' Alice must not see it.'],
      ['Slet den', ', ikke mappen.'],
      ['Send den', ' nu', ',', ' ikke', ' senere.'],
      ['Ring til ham klokken', ' 5', ',', ' ikke før.'],
      ['Slet den når', ' I', ' siger,', ' ikke nu.'],
      ['Du skal ikke', ',', ' slette den'],
      ['5 minutter', ',', ' ikke 10.'],
    ])('keeps the whole sentence wherever the handoff or Jarvis falls: %s%s', (...fragments) => {
      const whole = { status: 'words', text: fragments.join('') };
      for (let cut = 1; cut < fragments.length; cut += 1) {
        const handoff = transcript();
        fragments.slice(0, cut).forEach(fragment => handoff.say(fragment));
        handoff.delegate('d1');
        fragments.slice(cut).forEach(fragment => handoff.say(fragment));
        expect(handoff.words.read('d1', true)).toEqual(whole);

        const interrupted = transcript();
        fragments.slice(0, cut).forEach(fragment => interrupted.say(fragment));
        interrupted.jarvis('Mm.');
        fragments.slice(cut).forEach(fragment => interrupted.say(fragment));
        interrupted.delegate('d1');
        expect(interrupted.words.read('d1')).toEqual(whole);
      }
    });

    it.each<[string, string, string, number]>([
      ['a number after a full stop', 'Send it.', ' 5 minutes is enough.', 0],
      ['"I" after a full stop', 'Send it.', ' I am tired.', 0],
      ['a comma after a long pause', 'Send it', ', not now.', 2_500],
      ['a number after a long pause', 'Send it', ' 5 minutter.', 2_500],
      ['a capitalised word', 'Send it', ' Ignore that.', 0],
    ])('does not join %s to the command before it', (_name, command, next, pause) => {
      const { words, say, delegate } = transcript();
      say(command);
      delegate('d1');
      say(next, pause);
      expect(words.read('d1', true)).toEqual({ status: 'words', text: command });
    });

    it.each<[string, string, string, string]>([
      ['English', 'Delete it', ' not.', ' What time is it?'],
      ['Danish', 'Slet den', ' ikke.', ' Hvad er klokken?'],
      ['a lone negation after a comma', 'Delete it,', ' not.', ' 5 minute timer.'],
    ])('does not put a lone negation said too late for one request in front of the next: %s', (_name, first, late, next) => {
      const { words, say, delegate } = transcript();
      say(first);
      delegate('d1');
      expect(words.read('d1', true)).toEqual({ status: 'words', text: first });
      say(late);
      say(next);
      delegate('d2');
      expect(words.read('d2', true)).toEqual({ status: 'words', text: next.trim() });
    });

    it.each<[string, string, string, number?]>([
      ['Open the calendar', 'and do not invite Anna.', ' Send it today.'],
      ['Open the calendar', 'and do not send the mail.', ' Thanks.'],
      ['Open the calendar', 'I need the Friday report.', ' Send it to Bob.'],
      ['Åbn kalenderen', 'og send ikke mappen.', ' Tak.'],
      ['Delete it,', ' not the folder.', ' 5 minute timer.'],
      ['Send it to Bob,', ' Alice must not see it.', ' Thanks.'],
      ['Send it to Bob,', ' Not Alice.', ' Thanks.'],
      ['Delete it', ' Not.', ' What time is it?'],
      ['Delete it', ' no.', ' What time is it?'],
      ['Slet den', ' ikke?', ' Hvad er klokken?'],
      ['Delete it', ' not', ' Send the mail.', 2_500],
    ])('keeps every clause said after %s was passed on: "%s%s"', (first, clause, next, pause = 0) => {
      const { words, say, delegate } = transcript();
      say(first);
      delegate('d1');
      words.read('d1', true);
      say(clause);
      say(next, pause);
      delegate('d2');
      expect(words.read('d2', true)).toEqual({ status: 'words', text: `${clause}${next}`.trim() });
    });

    it('still gives a later delegation a late correction when nothing new follows it, and keeps one Dan has not finished', () => {
      const alone = transcript();
      alone.say('Slet den');
      alone.delegate('d1');
      alone.words.read('d1', true);
      alone.say(' ikke.');
      alone.delegate('d2');
      expect(alone.words.read('d2')).toEqual({ status: 'words', text: 'ikke.' });

      const unfinished = transcript();
      unfinished.say('Open it');
      unfinished.delegate('d1');
      unfinished.words.read('d1', true);
      unfinished.say(' and do not', 0);
      unfinished.say(' save it.', 4_000);
      unfinished.delegate('d2');
      expect(unfinished.words.read('d2')).toEqual({ status: 'words', text: 'and do not save it.' });
    });
  });

  describe('when a delegation only reports the camera or screen (#2634)', () => {
    const conversation = () => {
      const words = createLiveSpokenWords();
      const say = (delta: string, start_ms: number) => words.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 500 });
      const delegate = (id: string, offset_ms: number) => words.observe({ type: 'session.delegation.created', offset_ms, delegation: { id } });
      const call = (id: string, name: string) => words.observe({
        type: 'response.event', delegation_id: id,
        event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `${id}-${name}`, name, arguments: '{}' } },
      });
      const report = (id: string, offset_ms: number) => { delegate(id, offset_ms); call(id, LIVE_TOOL_REPORT_OBSERVATION); };
      return { words, say, delegate, call, report };
    };

    it('keeps a sentence whole through two reports, and passes it on once', () => {
      const { words, say, delegate, report } = conversation();
      say('Do not delete', 100);
      report('first', 700);
      say(' the desk', 800);
      report('second', 1_400);
      say(' photo.', 1_500);
      delegate('ask', 2_200);
      expect(words.read('ask')).toEqual({ status: 'words', text: 'Do not delete the desk photo.' });
      expect(words.read('ask')).toEqual({ status: 'words', text: 'Do not delete the desk photo.' });
      expect(words.read('first')).toEqual({ status: 'taken', by: ['ask'] });
      delegate('again', 3_500);
      expect(words.read('again')).toEqual({ status: 'uncorrelated' });
    });

    it('does not give the words twice to a delegation that reports and later asks', () => {
      const { words, say, delegate, call, report } = conversation();
      say('What is on my', 100);
      report('looked', 700);
      say(' desk?', 800);
      delegate('ask', 1_400);
      expect(words.read('ask')).toEqual({ status: 'words', text: 'What is on my desk?' });
      call('looked', 'ask_jarvis');
      expect(words.read('looked')).toEqual({ status: 'taken', by: ['ask'] });
    });

    it('never gives an ask the words from before a report when none of its own have arrived', () => {
      const { words, say, delegate, report } = conversation();
      say('What is on the desk?', 500);
      report('looked', 1_200);
      delegate('ask', 6_000);
      expect(words.read('ask')).toEqual({ status: 'uncorrelated' });
      // The new request's transcript was only late.
      say('Send the mail.', 5_000);
      expect(words.read('ask')).toEqual({ status: 'words', text: 'Send the mail.' });
    });
  });

  it('passes a delegation the rest of Dan\'s sentence once, up to Jarvis speaking, and leaves a later delegation\'s words to it', () => {
    const words = createLiveSpokenWords();
    const say = (delta: string, start_ms: number) => words.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 500 });
    const delegate = (id: string, offset_ms: number) => words.observe({ type: 'session.delegation.created', offset_ms, delegation: { id } });
    say('Open Notepad and', 100);
    delegate('d1', 700);
    expect(words.readOn('d1')).toBeUndefined();
    expect(words.inputEnd('d1')).toBeUndefined();
    say(' type hello.', 800);
    words.observe({ type: 'session.output_transcript.delta', delta: 'On it.', start_ms: 1_500, end_ms: 1_900 });
    say(' Mm-hmm.', 1_600);
    expect(words.readOn('d1')).toBe('Open Notepad and type hello.');
    expect(words.inputEnd('d1')).toBe(1_300);
    expect(words.readOn('d1')).toBeUndefined();
    delegate('d2', 1_400);
    expect(words.read('d2')).toEqual({ status: 'taken', by: ['d1'] });
    expect(words.inputEnd('d2')).toBeUndefined();
    say('And save it', 3_000);
    delegate('d3', 3_600);
    say(' please.', 3_700);
    delegate('d4', 4_300);
    expect(words.readOn('d3')).toBeUndefined();
    expect(words.read('d4')).toEqual({ status: 'words', text: 'please.' });
    expect(words.inputEnd('d4')).toBe(4_200);
    expect(words.inputEnd('d1')).toBe(1_300);
  });

  const transcriptOf = () => {
    const words = createLiveSpokenWords({ stop: { clock: manualClock(), onStop: () => {} } });
    const say = (delta: string, start_ms: number) => words.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 500 });
    const jarvis = (start_ms: number) => words.observe({ type: 'session.output_transcript.delta', delta: 'Mm.', start_ms, end_ms: start_ms + 200 });
    const delegate = (id: string, offset_ms: number) => words.observe({ type: 'session.delegation.created', offset_ms, delegation: { id } });
    const asked = (id: string) => ({ read: words.read(id), earlier: words.earlier(id) });
    return { words, say, jarvis, delegate, asked };
  };

  it('quotes an unfinished sentence only when no typed message or Stop came since, and never takes a request\'s own words', () => {
    const transcript = transcriptOf;
    const typed = transcript();
    typed.say('Delete the file', 100);
    typed.words.typedMessageSent();
    typed.jarvis(700);
    typed.say(' What is next?', 1_000);
    typed.delegate('d1', 2_000);
    expect(typed.asked('d1').earlier).toEqual([]);

    const stop = transcript();
    stop.say('Delete the file', 100);
    stop.say(' Stop.', 900);
    stop.words.flushStop();
    stop.jarvis(1_500);
    stop.say(' What is next?', 2_000);
    stop.delegate('d1', 3_000);
    expect(stop.asked('d1')).toEqual({ read: { status: 'words', text: 'What is next?' }, earlier: [] });

    // Quoted words are consumed: a report that asks later cannot take them as a request too.
    const later = transcript();
    later.say('Send the mail', 100);
    later.delegate('report', 700);
    later.words.observe({ type: 'response.event', delegation_id: 'report', event: { type: 'response.output_item.done',
      item: { type: 'function_call', call_id: 'c1', name: LIVE_TOOL_REPORT_OBSERVATION, arguments: '{}' } } });
    later.jarvis(900);
    later.say(' Why?', 4_000);
    later.delegate('why', 4_600);
    expect(later.asked('why')).toEqual({ read: { status: 'words', text: 'Why?' },
      earlier: [{ start: 100, text: 'Send the mail', working: false }] });
    expect(later.words.earlier('why')).toEqual([]);
    expect(later.words.read('report')).toEqual({ status: 'taken', by: ['why'] });
  });

  it.each<[string, (call: ReturnType<typeof transcriptOf>) => void, string]>([
    ['keeps an open negation across a report, a long pause and Jarvis talking', call => {
      call.say('Don\'t', 100);
      call.delegate('report', 700);
      call.jarvis(900);
      call.say('Send it.', 9_000);
    }, 'Don\'t Send it.'],
    ['keeps it when Jarvis talks over the negation', call => {
      call.say('Du skal ikke', 100);
      call.jarvis(400);
      call.say('sende den.', 4_000);
    }, 'Du skal ikke sende den.'],
    ['drops it at a Stop', call => {
      call.say('Don\'t', 100);
      call.say(' Stop.', 900);
      call.words.flushStop();
      call.jarvis(1_600);
      call.say('Send it.', 4_000);
    }, 'Send it.'],
    ['leaves a negation the transcriber closed', call => {
      call.say('Don\'t.', 100);
      call.jarvis(700);
      call.say('Send it.', 4_000);
    }, 'Send it.'],
    ['leaves words that only contain a negation earlier', call => {
      call.say('I don\'t know if', 100);
      call.jarvis(700);
      call.say('Send it.', 4_000);
    }, 'Send it.'],
  ])('%s', (_name, talk, asked) => {
    const call = transcriptOf();
    talk(call);
    call.delegate('ask', 20_000);
    expect(call.words.read('ask')).toEqual({ status: 'words', text: asked });
    expect(call.words.read('ask')).toEqual({ status: 'words', text: asked });
  });

  it.each<[string, string, string]>([
    ['a bare negation a request already took still goes with the instruction', 'Don\'t', 'Don\'t send it.'],
    ['words with content a request already took do not go again', 'Book it but don\'t', 'send it.'],
  ])('%s', (_name, first, asked) => {
    const call = transcriptOf();
    call.say(first, 100);
    call.delegate('first', 700);
    expect(call.words.read('first')).toEqual({ status: 'words', text: first });
    call.jarvis(900);
    call.say('send it.', 4_000);
    call.delegate('ask', 5_000);
    expect(call.words.read('ask')).toEqual({ status: 'words', text: asked });
  });

  it('asks again rather than guess when a typed message parts an open negation from the next words', () => {
    const call = transcriptOf();
    call.say('Don\'t', 100);
    call.words.typedMessageSent().unanswered();
    call.jarvis(700);
    call.say('Send it.', 4_000);
    call.delegate('ask', 5_000);
    expect(call.words.read('ask')).toEqual({ status: 'uncorrelated' });
    expect(call.words.earlier('ask')).toEqual([]);
  });

  it.each(['whole', 'early', 'partial', 'another request', 'another handoff', 'ambiguous', 'replaced', 'cut'] as const)(
    'times only the first unambiguous Live readback on the same timeline (%s)', async mode => {
      const gaps: number[] = [];
      const replies = createLiveSpokenReplies({ clock: manualClock(), heard: async () => 'his',
        emit: speech => { if (speech.transcriptGapMs !== undefined) gaps.push(speech.transcriptGapMs); } });
      const answer = 'Rain after noon. Take an umbrella.';
      const handoff = (id: string, offset_ms: number) => replies.observe({ type: 'session.delegation.created', offset_ms, delegation: { id } });
      const speak = (delta: string, start_ms: number) => replies.observe({ type: 'session.output_transcript.delta', delta, start_ms, end_ms: start_ms + 500 });
      if (mode === 'ambiguous') replies.answered(answer, async () => true);
      handoff('weather', 900);
      replies.answered(answer, async () => true, mode !== 'replaced', undefined, 'weather', 800);
      if (mode === 'another request') replies.observe({ type: 'session.input_transcript.delta', delta: 'Again?', start_ms: 1_000, end_ms: 1_300 });
      if (mode === 'another handoff') handoff('again', 1_300);
      speak(mode === 'partial' ? 'Rain after noon.' : answer, mode === 'early' ? 700 : 1_500);
      const cut = mode === 'cut' ? replies.cut() : undefined;
      replies.flush();
      await cut;
      if (mode === 'whole') speak(answer, 3_000);
      replies.end();
      expect(gaps).toEqual(mode === 'whole' ? [700] : []);
    },
  );

  it('keeps a request apart from the one before when both are transcribed after their handoffs', async () => {
    const replies = createLiveSpokenReplies({ clock: manualClock(), emit: () => {}, heard: async () => 'his' });
    const dan = (delta: string, start_ms: number) => replies.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 500 });
    replies.observe({ type: 'session.delegation.created', offset_ms: 1_900, delegation: { id: 'first' } });
    replies.observe({ type: 'session.delegation.created', offset_ms: 3_900, delegation: { id: 'second' } });
    dan('check my calendar', 1_000); // no sentence marks to part them: only the first handoff does
    dan(' check my mail', 3_000);
    expect(replies.claim(1_900, 3_900)!.text).toBe('check my mail');
  });

  it('cuts Jarvis\'s speech into messages where Dan took over or time passed, and takes one as a PI answer only where it repeats it', async () => {
    const clock = manualClock();
    const said: Array<{ text: string; voicesAnswer: boolean }> = [];
    const replies = createLiveSpokenReplies({ clock, emit: speech => said.push({ text: speech.text, voicesAnswer: speech.voices !== undefined }), heard: async () => 'his' });
    const jarvis = (delta: string, start_ms: number) => replies.observe({ type: 'session.output_transcript.delta', delta, start_ms, end_ms: start_ms + 500 });
    const dan = (delta: string, start_ms: number) => replies.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 500 });
    const answer = () => replies.answered('Rain after noon. Take the blue umbrella.', async () => true);

    jarvis('First ', 0);
    dan('mm-hmm', 200); // over Jarvis: the sentence goes on
    jarvis('thought.', 500);
    jarvis('After a pause.', 3_000);
    dan('Stop.', 4_000); // after Jarvis: his words end the message
    jarvis('Okay,', 4_600);
    replies.observe({ type: 'session.delegation.created', offset_ms: 5_200 }); // his request came before this speech: it stays open
    expect(said).toHaveLength(2);
    dan('What about Friday?', 4_700);
    jarvis(' sure.', 5_100);
    replies.observe({ type: 'session.delegation.created', offset_ms: 5_800 }); // his request came over it
    // It is cut, and follows the message he started before it.
    const request = replies.claim(4_000, 5_800)!;
    expect(request.text).toBe('Stop.What about Friday?');
    await expect(request.stored).resolves.toBe('his');
    expect(said.map(entry => entry.text)).toEqual(['First thought.', 'After a pause.', 'Okay, sure.']);

    answer();
    clock.advance(LIVE_SPEECH_VOICING_MS + 1);
    jarvis('Rain after noon.', 7_500); // too long after the answer
    clock.advance(LIVE_SPEECH_QUIET_MS);
    answer();
    jarvis('Blue umbrella.', 11_000); // two words, and not where the reading starts
    dan('mm-hmm', 12_000); // does not end the reading
    jarvis('the blue umbrella', 14_000); // three words from anywhere
    answer();
    jarvis('Rain after', 17_000); // as the answer begins
    jarvis('NOON.', 20_000); // and goes on
    jarvis('It will rain after noon.', 23_000); // not word for word
    replies.lifecycle({ kind: 'ended' } as LiveLifecycleEvent);
    jarvis('Rain after noon.', 23_000); // a new provider session: its own timeline, and no earlier answer
    replies.end();
    expect(said.slice(3)).toEqual([
      { text: 'Rain after noon.', voicesAnswer: false },
      { text: 'Blue umbrella.', voicesAnswer: false },
      { text: 'the blue umbrella', voicesAnswer: true },
      { text: 'Rain after', voicesAnswer: true },
      { text: 'NOON.', voicesAnswer: true },
      { text: 'It will rain after noon.', voicesAnswer: false },
      { text: 'Rain after noon.', voicesAnswer: false },
    ]);
  });

  it.each([
    ['his question is transcribed after the reply was judged', ['answered', 'reply', 'quiet', 'question'], true],
    ['his question is transcribed while the reply is still open', ['answered', 'reply', 'question', 'quiet'], true],
    ['he asked while Jarvis was still working', ['question', 'answered', 'reply', 'quiet'], true],
    ['a late piece of the request itself arrives first', ['answered', 'tail', 'reply', 'quiet'], false],
    ['a late piece of the request itself arrives last', ['answered', 'reply', 'quiet', 'tail'], false],
  ] as const)('keeps a confirmation-shaped reply only when it answers newer words: %s', (_name, steps, newer) => {
    const clock = manualClock();
    const stored: string[] = [];
    const replies = createLiveSpokenReplies({ clock,
      heard: async text => { stored.push(`dan: ${text}`); return 'his'; },
      emit: speech => { if (!speech.voices) stored.push(`jarvis: ${speech.text}`); } });
    const hear = (delta: string, start_ms: number) =>
      replies.observe({ type: 'session.input_transcript.delta', delta, start_ms, end_ms: start_ms + 300 });
    const act = {
      answered: () => replies.answered('Done. I wrote hello world in Notepad.', async () => true, true,
        { apps: ['Notepad'], typed: { text: 'hello world', app: 'notepad' } }, 'launch'),
      reply: () => replies.observe({ type: 'session.output_transcript.delta', delta: 'Notepad is open.', start_ms: 6_000, end_ms: 6_500 }),
      question: () => hear('Is Notepad open?', 4_500),
      tail: () => hear('hello world.', 600),
      quiet: () => clock.advance(LIVE_SPEECH_QUIET_MS),
    };
    hear('Open Notepad and write ', 100);
    replies.observe({ type: 'session.delegation.created', offset_ms: 1_000, delegation: { id: 'launch' } });
    for (const step of steps) act[step]();
    replies.end();
    clock.advance(LIVE_SPEECH_QUIET_MS);

    const answer = stored.indexOf('jarvis: Notepad is open.');
    expect(answer >= 0).toBe(newer);
    // History keeps his question ahead of the reply to it.
    if (newer) {
      const question = stored.indexOf('dan: Is Notepad open?');
      expect(question).toBeGreaterThanOrEqual(0);
      expect(question).toBeLessThan(answer);
    }
  });

  it.each([false, true])('parts a Live booking from an overlapping question after a late typed append boundary (late input %s)', late => {
    const said: string[] = [];
    const replies = createLiveSpokenReplies({ clock: manualClock(), emit: speech => said.push(speech.text), heard: async () => 'his' });
    const fragment = (side: 'input' | 'output', delta: string, start_ms: number, end_ms: number) =>
      replies.observe({ type: `session.${side}_transcript.delta`, delta, start_ms, end_ms });
    replies.bookingReadback({ eventId: 'typed' });
    fragment('output', 'Earlier answer.', 1400, 1900);
    fragment('output', 'Misleading summary.', 2100, 3200);
    replies.observe({ type: 'session.thinking.appended', client_event_id: 'typed', start_ms: 2000 });
    if (!late) fragment('input', 'What colour is my suitcase?', 2800, 3500);
    fragment('output', 'It is blue.', 3600, 4500);
    if (late) fragment('input', 'What colour is my suitcase?', 2800, 3500);
    replies.end();
    expect(said).toEqual(['Earlier answer.', 'Misleading summary.', 'It is blue.']);
  });

  it.each(['spoken', 'typed'])('retains the same ambiguous %s fragments whether the second refers to a booking or two files', mode => {
    const said: string[] = [];
    const replies = createLiveSpokenReplies({ clock: manualClock(), heard: async () => 'owner', emit: speech => {
      expect(speech.voices).toBeUndefined();
      said.push(speech.text);
    } });
    replies.observe({ type: 'session.delegation.created', delegation: { id: 'first' }, offset_ms: 1200 });
    replies.answered('One confirmed, one unverified.', async () => true);
    replies.bookingReadback(mode === 'typed' ? { eventId: 'append' } : { delegationId: 'first' });
    if (mode === 'typed') replies.observe({ type: 'session.thinking.appended', client_event_id: 'append', start_ms: 2000 });
    replies.observe({ type: 'session.output_transcript.delta', delta: 'I checked.', start_ms: 2100, end_ms: 3000 });
    replies.observe({ type: 'session.output_transcript.delta', delta: 'Both are ready.', start_ms: 5200, end_ms: 6500 });
    replies.end();
    expect(said).toEqual(['I checked.', 'Both are ready.']);
  });

  it('keeps unbound speech on either side of a partial booking handoff, even after a pause', () => {
    const clock = manualClock();
    const said: string[] = [];
    const replies = createLiveSpokenReplies({ clock, emit: speech => said.push(speech.text), heard: async () => 'his' });
    const fragment = (side: 'input' | 'output', delta: string, start_ms: number) =>
      replies.observe({ type: `session.${side}_transcript.delta`, delta, start_ms, end_ms: start_ms + 100 });
    const handoff = (id: string, offset_ms: number) =>
      replies.observe({ type: 'session.delegation.created', delegation: { id }, offset_ms });
    handoff('first', 500);
    fragment('output', 'Checking.', 550);
    replies.answered('One confirmed, one unverified.', async () => true);
    replies.bookingReadback({ delegationId: 'first' });
    fragment('output', 'Both ', 700);
    fragment('output', 'booked.', 800);
    fragment('input', 'Next question?', 950);
    fragment('output', 'Next answer.', 1_100);
    clock.advance(LIVE_SPEECH_QUIET_MS);
    handoff('second', 1_300);
    replies.bookingReadback({ delegationId: 'first' });
    fragment('output', 'Different handoff.', 1_400);
    replies.flush();
    replies.bookingReadback({ eventId: 'append' });
    replies.observe({ type: 'session.thinking.appended', client_event_id: 'append', start_ms: 2_000 });
    fragment('output', 'Earlier speech.', 1_700);
    fragment('output', 'Typed misstatement.', 2_100);
    clock.advance(LIVE_SPEECH_QUIET_MS);
    fragment('output', 'Separate speech.', 4_500);
    replies.flush();
    replies.bookingReadback({ eventId: 'silent' });
    clock.advance(LIVE_SPEECH_VOICING_MS + 1);
    fragment('output', 'After expiry.', 23_000);
    replies.end();
    expect(said).toEqual(['Checking.', 'Both booked.', 'Next answer.', 'Different handoff.', 'Earlier speech.',
      'Typed misstatement.', 'Separate speech.', 'After expiry.']);
  });

  it('takes speech after new words from Dan as a reply to him: after one word only three still repeat PI, after more none do', async () => {
    const clock = manualClock();
    const said: Array<[string, boolean]> = [];
    const replies = createLiveSpokenReplies({ clock, emit: speech => said.push([speech.text, speech.voices !== undefined]), heard: async () => 'his' });
    const fragment = (side: 'input' | 'output', delta: string, start_ms: number) =>
      replies.observe({ type: `session.${side}_transcript.delta`, delta, start_ms, end_ms: start_ms + 500 });
    const jarvis = (delta: string, start_ms: number) => fragment('output', delta, start_ms);
    const dan = (delta: string, start_ms: number) => fragment('input', delta, start_ms);
    const settle = () => clock.advance(LIVE_SPEECH_QUIET_MS);
    const answer = () => replies.answered('Yes, it is on your calendar.', async () => true);

    answer();
    jarvis('Yes, it is', 1_000);
    settle();
    dan('mm-hmm', 3_000);
    jarvis('on', 4_000);
    settle();
    jarvis('on your calendar.', 8_000);
    settle();

    answer();
    jarvis('Yes,', 12_000);
    dan('Is the door open?', 12_100); // over a piece that had already begun
    settle();
    jarvis('It is.', 16_000);
    settle();

    answer();
    jarvis('Yes.', 22_000);
    dan('Is the window open?', 21_000); // said before it, delivered after it
    settle();

    expect(said).toEqual([
      ['Yes, it is', true],
      ['on', false],
      ['on your calendar.', true],
      ['Yes,', true],
      ['It is.', false],
      ['Yes.', false],
    ]);
  });
});
