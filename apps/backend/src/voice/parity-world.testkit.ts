import { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { buildApp, type BuildAppOptions } from '../app.js';
import { createPiAuth, piMcpPath } from '../auth/pi-credential.js';
import type { OwnerSessionService } from '../auth/session/service.js';
import { ownerSessionTokenPrefix } from '../auth/session/token.js';
import { loadConfig } from '../config.js';
import type { AppleMapsServer } from '../core/apple-maps-server.js';
import type { ConversationAgentChunk } from '../core/chat-agent.js';
import type { ConversationMessage } from '../core/conversation-store.js';
import { createConversationModule } from '../core/conversation.js';
import { coreModule } from '../core/index.js';
import { readAttachedOwnerMessage } from '../core/owner-message.js';
import { defaultSettings } from '../core/settings.js';
import { createApprovalInterpreter } from '../core/approval-interpreter.js';
import type { JarvisTool } from '../core/tool-registry.js';
import type { OwnerInteractionService } from '../core/owner-interactions.js';
import type { ToolCallRecord } from '../core/tool-calls.js';
import type { GoogleApiClient } from '../google/api-client.js';
import { PendingGoogleActions } from '../google/pending-actions.js';
import { createGoogleModule } from '../google/tools.js';
import { createLogger } from '../logging.js';
import type { BackendModule } from '../modules.js';
import type { PiActivationService } from '../pi/activation.js';
import { buildPiContext, buildPiEnvironment } from '../pi/context.js';
import { createPiGateway, type PiGateway, type PiGatewayOptions } from '../pi/gateway.js';
import { createOwnerGreetingContinuity } from '../pi/greeting-continuity.js';
import { createProactiveConversationContext } from '../proactive/conversation-context.js';
import { dayKey } from '../proactive/time.js';
import { createPiRoutes } from '../pi/routes.js';
import { createMemoryPiStore, type PiMessageRecord } from '../pi/store.js';
import { createPiTurnRegistry, type PiTurnGrant } from '../pi/turns.js';
import type { ConformanceContext } from '../pi/conformance/types.testkit.js';
import { createMemoryConversationStore, type MemoryConversationStore } from './parity-memory-store.testkit.js';
import {
  createScriptedFoundry, type McpOutcome, type ScriptedFoundry,
} from './parity-foundry.testkit.js';
import type { PiVoiceAgent } from './pi-voice.js';
import { createDailyCore, type DailyCore } from './parity-tools.testkit.js';
import { connectLiveDevice, type LiveDevice } from './live-entry-client.testkit.js';
import { createLiveTrialModule } from './live-entry-trial.js';
import { FAKE_API_KEY, FAKE_API_KEY_HEADER, manualClock, startFakeFoundry, type FakeFoundryService } from './live-foundry-fake.testkit.js';
import { createLiveFoundryTrialPorts } from './live-foundry-trial.js';
import { createVoiceRelayModule, VOICE_SUBPROTOCOL } from './relay.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
// The Live entry and iPhone Realtime calls use device owner sessions.
const liveConfig = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net', JARVIS_OWNER_SESSION_ENABLED: 'true' });
export const parityOwner = config.auth.ownerObjectId;
const liveWindowsToken = `${ownerSessionTokenPrefix}windows.session`;
const liveIphoneToken = `${ownerSessionTokenPrefix}iphone.session`;
const liveTypedId = (n: number) => `5b0e7a11-3c2d-4f10-9a01-6d2c8b1e${String(n).padStart(4, '0')}`;
const liveOffer = `${['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel'].join('\r\n')}\r\n`;
const mcpSecret = 'P'.repeat(43);
const fixedNow = new Date('2026-11-21T22:00:00Z');
export const sleep = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds));

export async function until(check: () => boolean, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(5);
  }
}

/** The conformance context the fakes expect, answered from this world's stored messages. */
export function contextOver(store: MemoryConversationStore): ConformanceContext {
  return {
    config, owner: parityOwner, down: new Set<string>(),
    get ownerMessage() {
      const message = store.messages.filter(candidate => candidate.role === 'dan').at(-1);
      return { id: message?.id ?? '0', text: message?.text ?? '', sessionId: message?.sessionId ?? '0' };
    },
  };
}

export const savePressReplies = (world: ParityWorld) => {
  // Deliberately no dedupe here. A second answer write must fail the test.
  world.store.addTypedAnswer = async input => {
    const message = await world.store.addMessage({ sessionId: input.sessionId, role: 'jarvis', text: input.text,
      model: input.model, replyToTurnId: input.requestMessageId, ...(input.interrupted ? { interrupted: true } : {}) });
    if (!message) throw new Error('Missing session');
    return { status: 'stored', message };
  };
};

export interface WorldOptions {
  /** The situational-state block the activation service adds to every turn (PI sends it with the persona block when it changes). */
  readonly situation?: string;
  readonly monthlyCapDkk?: number;
  /** What the stub Google API answers; the default lists two events and accepts a create. */
  readonly google?: (api: string, path: string, method: string, body: unknown) => Promise<Record<string, unknown>>;
  /** Make the PI spend read fail, as a SQL outage would. */
  readonly spendUnreadable?: boolean;
  /** Withhold the first provider reply entirely, or end it without a transcript and optionally deliver that transcript late. */
  readonly firstReplyWithoutTranscript?: 'completed' | 'cancelled' | 'pending';
  readonly lateTranscript?: string;
  readonly firstReplyTranscript?: string;
  /** How long GPT-Realtime 2.1 takes to speak a tool output once the relay has sent it (default none); the stub echoes it as the output transcript that much later. */
  readonly speechLagMs?: (text: string) => number;
  readonly onGatewayTurn?: (channel: 'chat' | 'voice') => void;
  readonly memoryContext?: PiGatewayOptions['memoryContext'];
  /**
   * Also mount the opt-in Live trial entry (`/voice/live?scope=iphone`) over the same PI gateway, tool door and registry, so `openLive()` can
   * speak to it. Provider and Foundry are loopback fakes; nothing is paid or reached on a network.
   */
  readonly live?: boolean;
  readonly liveClock?: ReturnType<typeof manualClock>;
  /** `openVoice()` is the call Dan's iPhone makes: `?scope=iphone`, signed in with the phone's own owner session, as the workspace stream is. */
  readonly iphoneVoice?: boolean;
  readonly voiceDrainMs?: number;
  readonly isConnectionSessionActive?: (id: string) => Promise<boolean>;
  /** Wire the Chat/Voice continuity owner into the gateway and the relay, as `index.ts` does. */
  readonly continuity?: boolean;
  /** A complete Google client and its clock in place of the `google` stub, e.g. the conformance fake; `googleCalls` then stays empty. */
  readonly googleFake?: { readonly client: GoogleApiClient; readonly now: () => Date };
  /** Modules in place of the daily-core ones (vault, gym, Jarvis work, nutrition), built over this world's conversation store. */
  readonly modules?: (store: MemoryConversationStore) => readonly BackendModule[];
  /** Stores and services those modules read through the app; the world's own options win. */
  readonly appOptions?: BuildAppOptions;
  /** Told of every tool handler run, before any dedupe inside the handler or its store. */
  readonly onToolRun?: (tool: string) => void;
  /** The delete-approval service some tools require; the app has none by default. */
  readonly ownerInteractions?: OwnerInteractionService;
  /** A fake Apple Maps Server API; without it every lookup needs a connected iPhone. */
  readonly appleMapsServer?: AppleMapsServer;
  /** Stamps new messages, for tools that only act on a recent owner request; fixed times by default. */
  readonly messageClock?: () => Date;
  /** The process that starts after `restartOf` stopped: the same History and PI store, everything else new. */
  readonly restartOf?: Pick<ParityWorld, 'store' | 'piStore'>;
}

export interface ChatTurn {
  readonly status: number;
  readonly events: Array<{ name: string; data: Record<string, unknown> }>;
  readonly sessionId: string;
}

export interface VoiceCall {
  /** Script the speaker independently of the PI results returned to it. */
  providerFrame(event: Record<string, unknown>): void;
  responseCreates(): Record<string, unknown>[];
  readonly sessionId: string;
  readonly received: Array<Record<string, unknown>>;
  /** Each tool result exactly as GPT-Realtime 2.1 received it, with its structured flags. */
  outputs(): Array<Record<string, unknown>>;
  /** What the relay returned to GPT-Realtime 2.1 for each completed `ask_jarvis` tool call. */
  commentary(): Array<{ delegationId: unknown; content: string }>;
  /** Dan speaks: transcription deltas, completion, and (by default) an `ask_jarvis` tool call. */
  say(text: string, options?: { readonly id?: string; readonly delegate?: boolean; readonly preamble?: string }): { readonly replay: () => void };
  /** Dan types into an iPhone- or Windows-scoped call and GPT-Realtime 2.1 answers with an `ask_jarvis` tool call. */
  type(text: string, pressId?: string): void;
  disconnect(): void;
  stopWork(callId: string): void;
  /** The tool call ids of the utterances Dan has spoken, in order. */
  delegations(): string[];
  /** When GPT-Realtime 2.1 last received tool output (epoch ms). */
  lastCommentaryAt(): number;
  /**
   * Resolves once the relay has taken in everything GPT-Realtime 2.1 has sent it so far. Events arrive in order and are handled as they arrive, so a
   * blank word sent last and echoed back to the client proves it; the blank word changes nothing Dan said.
   */
  settle(): Promise<void>;
  end(): Promise<void>;
}

/** One Live trial call as the device sees it: Dan speaks, Foundry's provider hands the model's `ask_jarvis` call to the backend, the answer goes back to the model. */
export interface LiveCall {
  readonly device: LiveDevice;
  /** A provider transcript repeating the result. It is absent unless the scenario supplies it. */
  transcript(text: string, delayMs?: number): void;
  /** Dan speaks without a new delegation, for example during a typed lookup. */
  hear(text: string): void;
  /** The Jarvis conversation the call opened. */
  readonly sessionId: string;
  /** Dan speaks: the provider's input transcript, the delegation it made for it and the model's `ask_jarvis` call. Returns the delegation id. */
  say(text: string): string;
  /** The delegation ids of the utterances Dan has spoken, in order. */
  delegations(): string[];
  /** The provider delivers one delegation's frames again, as a duplicated sideband delivery would. */
  redeliver(delegationId: string): void;
  /**
   * The `session.commentary.append` frames the backend wrote: PI's note while a lookup runs. A note names no delegation (`delegationId`
   * null), so `before` is the delegation of the next result the backend wrote after it.
   */
  commentary(): Array<{ delegationId: unknown; content: string; before?: string }>;
  /** The `ask_jarvis` results handed back to the model, by delegation, exactly as it received them: the answer Live speaks. */
  outputs(): Array<{ delegationId: string; output: Record<string, unknown> }>;
  /** Every frame the backend wrote to the provider's sideband. */
  sideband(): Array<Record<string, unknown>>;
  /** The session body the Live provider was created with, instructions included. */
  readonly session: Record<string, unknown>;
  confirmClose(): Promise<void>;
  end(): Promise<void>;
}

export interface GrantFacts {
  readonly ownerObjectId: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly activation: { readonly type: string; readonly source: string | null } | null;
  readonly results: ReadonlyArray<{ readonly tool: string; readonly outcome: string }>;
  readonly requests: number;
  readonly actions: number;
  readonly discovered: readonly string[];
  readonly aborted: boolean;
}

export interface ParityWorld {
  /** The Live provider fake, the only server of this world that is reached through `fetch`; unset without `live`. */
  readonly liveOrigin: string | undefined;
  /** Makes the Live provider's next session create answer with `status`. */
  failNextLiveCreate(status: number): void;
  readonly app: ReturnType<typeof buildApp>;
  readonly store: MemoryConversationStore;
  readonly piStore: ReturnType<typeof createMemoryPiStore>;
  readonly gateway: PiGateway;
  /** The agent the Voice relay was given: the real gateway's stream, tapped. It claims a correction only when the gateway does. */
  readonly voiceAgent: PiVoiceAgent;
  readonly foundry: ScriptedFoundry<ParityWorld>;
  /** Every structured log record the backend wrote, after the real logger's allowlist. */
  readonly logs: Array<Record<string, unknown>>;
  readonly activity: Array<Record<string, unknown>>;
  readonly begun: Array<{ type: string; source: string | null; sessionId: string; messageId: string }>;
  readonly grants: PiTurnGrant[];
  readonly usage: Array<{ model: string; inputTokens: number; outputTokens: number; eventId: string }>;
  readonly googleCalls: Array<{ api: string; path: string; method: string; body: unknown }>;
  readonly replyPushes: Array<{ sessionId: string; messageId: string }>;
  /** What the gateway streamed to the channel for each turn: the same chunks reach chat and voice. */
  readonly taps: Array<{ readonly messageId: string; readonly channel: string; readonly chunks: ConversationAgentChunk[] }>;
  readonly persona: string;
  /** The daily-core tools and what they changed: notes and tasks, gym lifts, Jarvis work, nutrition. */
  readonly daily: DailyCore;
  /**
   * Copenhagen day keys for the clock the vault tools read (`new Date()`), so "today" and "tomorrow" hold on any run date. The one
   * clock-dependent window: a run that straddles Copenhagen midnight sees two different days, so rerun it.
   */
  readonly today: string;
  readonly tomorrow: string;
  readonly registrySize: () => number;
  deliverProactive(text: string, receipt?: Pick<PiMessageRecord, 'evidence' | 'followUpIds'>): Promise<ConversationMessage>;
  situation: string;
  /** The harness calling Jarvis over MCP with the static credential. */
  mcp(tool: 'find_tools' | 'call_tool', args: Record<string, unknown>): Promise<McpOutcome>;
  chat: {
    session(language?: 'en' | 'da'): Promise<string>;
    turn(text: string): Promise<ChatTurn>;
    /** Starts the turn without waiting for it to end; `ended` resolves with the parsed stream. */
    start(text: string): Promise<{ readonly sessionId: string; readonly ended: Promise<ChatTurn> }>;
    cancel(sessionId: string, messageId: string): Promise<number>;
    steer(sessionId: string, text: string): Promise<number>;
    reattach(sessionId: string, messageId: string): Promise<ChatTurn>;
  };
  openVoice(options?: { readonly scope: 'iphone' | 'windows' }): Promise<VoiceCall>;
  /** Needs `live: true`. */
  /** A Live call; `recover` returns to `scopeOrResume` with `onlyIfIdle`, resolving whether it got a call or a refusal. */
  openLive(scopeOrResume?: string, recover?: boolean): Promise<LiveCall>;
  grantFacts(): GrantFacts[];
  piTurnLogs(): Array<Record<string, unknown>>;
  close(): Promise<void>;
}

const parseEvents = (body: string) => body.split('\n\n').filter(frame => frame.startsWith('event:')).map(frame => ({
  name: /^event: (.*)$/mu.exec(frame)![1]!,
  data: JSON.parse(/^data: (.*)$/mu.exec(frame)![1]!) as Record<string, unknown>,
}));

const defaultGoogle: NonNullable<WorldOptions['google']> = async (_api, path, method) => {
  if (method === 'POST') return { id: 'created-event' };
  if (path.includes('/events')) {
    return {
      items: [
        { id: 'e1', summary: 'Dentist', start: { dateTime: '2026-11-22T09:00:00+01:00' }, end: { dateTime: '2026-11-22T09:30:00+01:00' } },
        { id: 'e2', summary: 'Lunch with Maja', start: { dateTime: '2026-11-22T12:00:00+01:00' }, end: { dateTime: '2026-11-22T13:00:00+01:00' } },
      ],
    };
  }
  return {};
};

/** Tools that exist only for the parity runs; everything else is the production catalogue code (core, conversation, Google). */
function fixtureTools(): JarvisTool[] {
  return [
    {
      name: 'weather',
      description: 'Weather forecast for a place and a day (vejret). Read-only.',
      inputSchema: {
        type: 'object', properties: { place: { type: 'string', maxLength: 80 }, day: { type: 'string', maxLength: 40 } }, additionalProperties: false,
      },
      execution: { defaultEffect: 'read' },
      execute: async (input) => ({ ...(input as object), summary: 'Sunny, 12 degrees, 10 percent chance of rain' }),
    },
    {
      name: 'parity_owner_probe',
      description: 'Reports which stored owner message this call is attributed to. Keyword: probe.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execution: { defaultEffect: 'read' },
      execute: async (_input, request, signal) => {
        const owner = await readAttachedOwnerMessage(request, signal);
        return {
          ownerMessageId: owner?.id ?? null, ownerText: owner?.text ?? null, ownerSessionId: owner?.sessionId ?? null,
          pi: request.jarvisPi ?? null, asAgent: request.agentPrincipal !== null && request.agentPrincipal !== undefined,
        };
      },
    },
    {
      name: 'parity_large_result',
      description: 'Returns a result of the requested size. Keyword: large.',
      inputSchema: {
        type: 'object', properties: { characters: { type: 'integer', minimum: 1, maximum: 2_000_000 } }, required: ['characters'], additionalProperties: false,
      },
      execution: { defaultEffect: 'read' },
      execute: async (input) => ({ rows: 'x'.repeat((input as { characters: number }).characters) }),
    },
  ];
}

const cleanups: Array<() => Promise<void>> = [];
export async function closeParityWorlds(): Promise<void> {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
}

/**
 * One world starts at a time. A world is a full Fastify app plus three loopback servers, and avvio gives every plugin 10 s of wall time to start.
 * Concurrent drives used to start up to nine worlds together on one event loop; on a CI worker with a few slow cores that stretched a single
 * plugin past 10 s ("Plugin did not start in time") and the Live entry frame past its wait, with nothing wrong in the app. Starting in line costs
 * no throughput, because the work is CPU-bound on that one loop either way, and each start is then timed against its own work only.
 */
const startInLine = (() => {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(start: () => Promise<T>): Promise<T> => {
    const started = tail.then(start);
    tail = started.catch(() => undefined);
    return started;
  };
})();

export function createParityWorld(options: WorldOptions = {}): Promise<ParityWorld> {
  return startInLine(() => buildParityWorld(options));
}

async function buildParityWorld(options: WorldOptions): Promise<ParityWorld> {
  const store = options.restartOf?.store ?? createMemoryConversationStore(options.messageClock);
  const piStore = options.restartOf?.piStore ?? createMemoryPiStore(() => fixedNow);
  if (options.spendUnreadable) piStore.spendSince = async () => { throw new Error('SQL unavailable'); };
  const registry = createPiTurnRegistry();
  const logs: Array<Record<string, unknown>> = [];
  const activity: Array<Record<string, unknown>> = [];
  const begun: ParityWorld['begun'] = [];
  const grants: PiTurnGrant[] = [];
  const usage: ParityWorld['usage'] = [];
  const googleCalls: ParityWorld['googleCalls'] = [];
  const replyPushes: ParityWorld['replyPushes'] = [];
  const taps: ParityWorld['taps'] = [];
  const today = dayKey(new Date());
  const tomorrow = dayKey(new Date(Date.now() + 86_400_000));
  const daily = createDailyCore(store, today, parityOwner);
  const secretAuth = createPiAuth(config.auth.tenantId, mcpSecret);

  const logger = createLogger({ ...config, logLevel: 'info' } as typeof config, undefined, new Writable({
    write(chunk: Buffer, _encoding, done) {
      for (const line of chunk.toString().split('\n').filter(Boolean)) logs.push(JSON.parse(line) as Record<string, unknown>);
      done();
    },
  }));

  const world = {
    situation: options.situation ?? 'SITUATIONAL STATE revision 1',
    async deliverProactive(text, receipt = {}) {
      const session = await store.createSession({ channel: 'chat', language: 'en' });
      const message = (await store.addMessage({ sessionId: session.id, role: 'jarvis', text, model: 'pi' }))!;
      await piStore.recordMessage({
        ...receipt, ownerObjectId: parityOwner, runId: 'fixture-wake', sessionId: session.id,
        messageId: message.id, textHash: 'a'.repeat(64), text,
      }, fixedNow, new AbortController().signal);
      return message;
    },
  } as ParityWorld;

  const activations: PiActivationService = {
    situation: { context: async () => ({ text: world.situation, view: {} as never }) } as never,
    async begin(input) {
      begun.push({ type: input.type, source: input.source, sessionId: input.sessionId, messageId: input.messageId });
      const grant = registry.open({
        ownerObjectId: input.ownerObjectId, sessionId: input.sessionId, messageId: input.messageId,
        ...(input.brain ? { brain: input.brain } : {}), signal: input.signal,
        activation: {
          id: `00000000-0000-4000-8000-${String(begun.length).padStart(12, '0')}`, type: input.type, source: input.source,
          slotKey: input.slotKey ?? null, stateRevision: 1, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: [],
        },
      });
      grants.push(grant);
      return {
        grant, context: world.situation,
        situation: {
          state: null, revision: 1, hash: null, policyRevision: 'a'.repeat(64), staleSources: [], missingSources: [], disabledSources: [],
          freshSources: [], asOf: null, updatedAt: null, lastActivation: null,
        },
      };
    },
    async failed() {},
  };

  const persona = buildPiContext(defaultSettings, buildPiEnvironment({}));
  const greetingContinuity = options.continuity
    ? createOwnerGreetingContinuity({ conversationStore: store, now: () => fixedNow })
    : undefined;
  const foundry = createScriptedFoundry<ParityWorld>({ world: () => world, callMcp: (tool, args) => world.mcp(tool, args) });
  const gateway = createPiGateway({
    projectEndpoint: 'https://foundry.example/api/projects/jarvis', agentName: 'jarvis-pi', owner: parityOwner,
    monthlyCapDkk: options.monthlyCapDkk ?? 250, timeZone: 'Europe/Copenhagen', store: piStore, registry, activations,
    getToken: async () => 'token', context: async () => persona, fetcher: foundry.fetcher, now: () => fixedNow, streamRetryDelayMs: 0,
    recordUsage: async (record) => { usage.push(record); },
    ...(options.memoryContext ? { memoryContext: options.memoryContext } : {}),
    log: (event, fields) => logger.info({ msg: event, ...fields }, event),
    ...(greetingContinuity ? { greetingContinuity } : {}),
  });

  const tapped: PiVoiceAgent = {
    warm: (signal) => gateway.warm(signal),
    // Only what the real gateway says: a correction is never claimed to be taken here when the gateway does not take one.
    ...(gateway.takesCorrections === true ? { takesCorrections: true as const } : {}),
    async *stream(input, authorization, signal) {
      const tap = { messageId: input.messageId, channel: input.channel ?? 'chat', chunks: [] as ConversationAgentChunk[] };
      taps.push(tap);
      options.onGatewayTurn?.(tap.channel);
      for await (const chunk of gateway.stream(input, authorization, signal)) { tap.chunks.push(chunk); yield chunk; }
    },
  };

  const google: GoogleApiClient = {
    async request(api, path, requestOptions) {
      const method = requestOptions.method ?? 'GET';
      googleCalls.push({ api, path, method, body: requestOptions.body });
      return (options.google ?? defaultGoogle)(api, path, method, requestOptions.body);
    },
  };

  const upstream = new WebSocketServer({ port: 0 });
  const upstreamSockets: WebSocket[] = [];
  const upstreamEvents: Record<string, unknown>[] = [];
  let spoken = 0;
  let commentaryAt = 0;
  const speechTimers = new Set<NodeJS.Timeout>();
  // Delegation ids are unique across a world's voice sessions, so what each utterance got can be told apart after a reconnect.
  let utterances = 0;
  let settles = 0;
  const typedCalls = new Map<string, string>();
  const eventsBySocket = new WeakMap<WebSocket, Record<string, unknown>[]>();
  upstream.on('connection', (socket) => {
    upstreamSockets.push(socket);
    eventsBySocket.set(socket, []);
    let pendingToolOutput: { readonly callId: string; readonly content: string } | undefined;
    let pendingTyped: string | undefined;
    const queuedSpeech: Array<{ readonly at: number; readonly frames: string[] }> = [];
    let speechTimer: NodeJS.Timeout | undefined;
    const speakQueued = () => {
      if (speechTimer) speechTimers.delete(speechTimer);
      speechTimer = undefined;
      while (queuedSpeech.length > 0 && queuedSpeech[0]!.at <= Date.now()) {
        const next = queuedSpeech.shift()!;
        if (socket.readyState === WebSocket.OPEN) {
          for (const frame of next.frames) socket.send(frame);
        }
      }
      if (queuedSpeech.length > 0) {
        speechTimer = setTimeout(speakQueued, Math.max(1, queuedSpeech[0]!.at - Date.now()));
        speechTimer.unref();
        speechTimers.add(speechTimer);
      }
    };
    socket.on('message', (data) => {
      const event = JSON.parse(data.toString()) as Record<string, unknown>;
      upstreamEvents.push(event);
      eventsBySocket.get(socket)!.push(event);
      if (event.type === 'session.update') {
        socket.send(JSON.stringify({
          type: 'session.updated',
          session: {
            audio: {
              input: { format: { type: 'audio/pcm', rate: 24_000 } },
              output: { format: { type: 'audio/pcm', rate: 24_000 } },
            },
          },
        }));
      } else if (event.type === 'conversation.item.create') {
        const item = event.item as Record<string, unknown> | undefined;
        const typed = item?.type === 'message' ? (item.content as Array<{ text?: string }> | undefined)?.[0]?.text : undefined;
        if (typed !== undefined && typedCalls.has(typed)) pendingTyped = typed;
        if (item?.type === 'function_call_output' && typeof item.call_id === 'string' && typeof item.output === 'string') {
          const parsed = JSON.parse(item.output) as { answer?: unknown; message?: unknown };
          const content = typeof parsed.answer === 'string'
            ? parsed.answer
            : typeof parsed.message === 'string'
              ? parsed.message
              : '';
          if (content) {
            pendingToolOutput = { callId: item.call_id, content };
            commentaryAt = Date.now();
          }
        }
      } else if (event.type === 'response.create' && pendingToolOutput) {
        const { content } = pendingToolOutput;
        pendingToolOutput = undefined;
        commentaryAt = Date.now();
        spoken += 1;
        const responseId = `resp-${spoken}`;
        const noTranscript = spoken === 1 ? options.firstReplyWithoutTranscript : undefined;
        if (noTranscript === 'pending') return;
        const frames = [
          JSON.stringify({ type: 'response.created', event_id: `created-${spoken}`, response: { id: responseId } }),
          ...(noTranscript ? [] : [JSON.stringify({ type: 'response.output_audio_transcript.delta', event_id: `spoken-${spoken}`, response_id: responseId,
            delta: spoken === 1 ? options.firstReplyTranscript ?? content : content })]),
          JSON.stringify({ type: 'response.done', event_id: `done-${spoken}`, response: { id: responseId, status: noTranscript ?? 'completed', output: [] } }),
          ...(noTranscript && options.lateTranscript ? [JSON.stringify({
            type: 'response.output_audio_transcript.done', event_id: 'late', response_id: responseId, transcript: options.lateTranscript,
          })] : []),
        ];
        const lag = options.speechLagMs?.(content) ?? 0;
        if (lag <= 0 && queuedSpeech.length === 0) {
          for (const frame of frames) socket.send(frame);
        } else {
          queuedSpeech.push({ at: Math.max(Date.now() + lag, queuedSpeech.at(-1)?.at ?? 0), frames });
          if (!speechTimer) speakQueued();
        }
      } else if (event.type === 'response.create' && pendingTyped !== undefined) {
        const id = typedCalls.get(pendingTyped)!;
        const request = pendingTyped;
        pendingTyped = undefined;
        socket.send(JSON.stringify({ type: 'response.created', event_id: `${id}-created`, response: { id: `${id}-resp` } }));
        socket.send(JSON.stringify({
          type: 'response.done',
          event_id: `${id}-call`,
          response: {
            id: `${id}-resp`,
            status: 'completed',
            output: [{ type: 'function_call', call_id: `${id}-d`, name: 'ask_jarvis', arguments: JSON.stringify({ request }) }],
          },
        }));
      }
    });
    socket.send(JSON.stringify({
      type: 'session.created',
      session: { id: 'realtime-session' },
    }));
  });
  await new Promise<void>(resolve => upstream.once('listening', resolve));
  const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  interface PendingUtterance {
    readonly trimmedText: string;
    readonly sendAudio: () => void;
    readonly sendSpeechBoundary: () => void;
    readonly sendMai: () => void;
    readonly sendToolCall?: () => void;
  }
  interface MaiSocketState {
    sessionUpdated: boolean;
    inFlight: {
      stage: 'awaiting_append' | 'awaiting_commit' | 'awaiting_transcript_completed';
      readonly utterance: PendingUtterance;
    } | undefined;
    readonly queued: PendingUtterance[];
  }
  const maiUpstream = new WebSocketServer({ port: 0 });
  const maiSockets: WebSocket[] = [];
  const maiStateBySocket = new WeakMap<WebSocket, MaiSocketState>();
  const startNextUtterance = (state: MaiSocketState) => {
    if (state.inFlight || state.queued.length === 0) return;
    const utterance = state.queued.shift()!;
    state.inFlight = { stage: 'awaiting_append', utterance };
    utterance.sendAudio();
  };
  const completeTranscriptWait = (state: MaiSocketState) => {
    if (state.inFlight?.stage !== 'awaiting_transcript_completed') return;
    const { utterance } = state.inFlight;
    state.inFlight = undefined;
    utterance.sendToolCall?.();
    startNextUtterance(state);
  };
  maiUpstream.on('connection', (socket) => {
    maiSockets.push(socket);
    const state: MaiSocketState = { sessionUpdated: false, inFlight: undefined, queued: [] };
    maiStateBySocket.set(socket, state);
    socket.on('close', () => {
      state.inFlight = undefined;
      state.queued.length = 0;
    });
    socket.on('message', (data) => {
      const event = JSON.parse(data.toString()) as Record<string, unknown>;
      if (event.type === 'session.update') {
        socket.send(JSON.stringify({ type: 'session.updated', session: event.session }));
        state.sessionUpdated = true;
      } else if (event.type === 'input_audio_buffer.append') {
        // On the real wire, GPT-Realtime cannot commit speech before the relay has received and forwarded audio to MAI.
        if (state.inFlight?.stage === 'awaiting_append') {
          state.inFlight.stage = 'awaiting_commit';
          state.inFlight.utterance.sendSpeechBoundary();
        }
      } else if (event.type === 'input_audio_buffer.commit') {
        // With turn_detection: null, MAI only emits committed + transcript completion after receiving input_audio_buffer.commit.
        if (state.inFlight?.stage === 'awaiting_commit') {
          const { utterance } = state.inFlight;
          const waitForCompletion = Boolean(utterance.sendToolCall && utterance.trimmedText);
          if (waitForCompletion) {
            state.inFlight.stage = 'awaiting_transcript_completed';
          } else {
            state.inFlight = undefined;
          }
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'input_audio_buffer.committed' }));
            utterance.sendMai();
          }
          if (!waitForCompletion) {
            utterance.sendToolCall?.();
            startNextUtterance(state);
          }
        }
      }
    });
    socket.send(JSON.stringify({ type: 'session.created', session: { id: 'mai-parity-session' } }));
  });
  await new Promise<void>(resolve => maiUpstream.once('listening', resolve));
  const maiUpstreamUrl = `ws://127.0.0.1:${(maiUpstream.address() as AddressInfo).port}`;

  const toolCallStore = { record: async (call: ToolCallRecord) => { store.toolCalls.push(call); } };
  const liveService: FakeFoundryService | undefined = options.live ? await startFakeFoundry() : undefined;
  const ownerPrincipal = { objectId: parityOwner, tenantId: config.auth.tenantId, displayName: 'Dan' };
  // Use the device label that production checks against each scope. `session-ios-2` is a later login of the same owner.
  const ownerSessions = {
    isConnectionSessionActive: options.isConnectionSessionActive ?? (async () => true),
    verify: async (token: string) => token === liveIphoneToken
      ? { ok: true as const, principal: ownerPrincipal, session: { id: 'session-ios-1', prefix: 'ios1', deviceLabel: 'iPhone' }, refresh: false }
      : token === `${ownerSessionTokenPrefix}laterphone.session`
      ? { ok: true as const, principal: ownerPrincipal, session: { id: 'session-ios-2', prefix: 'ios2', deviceLabel: 'iPhone' }, refresh: false }
      : token === liveWindowsToken
      ? { ok: true as const, principal: ownerPrincipal, session: { id: 'session-win-1', prefix: 'win1', deviceLabel: 'Jarvis Windows' }, refresh: false }
      : { ok: false as const, reason: 'unknown_session' as const, prefix: 'unk' },
  } as unknown as OwnerSessionService;
  const countRuns = (modules: readonly BackendModule[]): BackendModule[] => modules.map((module) => !options.onToolRun || !module.tools ? module : {
    ...module,
    tools: module.tools.map((tool) => ({
      ...tool,
      execute: (...args: Parameters<typeof tool.execute>) => { options.onToolRun!(tool.name); return tool.execute(...args); },
    })),
  });
  // A production module's tool replaces the stand-in of the same name.
  const counted = (modules: readonly BackendModule[]): BackendModule[] => {
    const provided = new Set(modules.filter(module => module.id !== 'parity')
      .flatMap(module => (module.tools ?? []).map(tool => tool.name)));
    return countRuns(modules.map(module => module.id !== 'parity' ? module
      : { ...module, tools: module.tools!.filter(tool => !provided.has(tool.name)) }));
  };

  const app = buildApp(liveService || options.iphoneVoice ? liveConfig : config, logger, {
    ...options.appOptions,
    approvalInterpreter: createApprovalInterpreter({ model: async () =>
      JSON.stringify({ verdict: 'approve', confidence: 1 }) }),
    auth: async () => ({ objectId: parityOwner, tenantId: config.auth.tenantId, displayName: 'Dan' }),
    ...(liveService || options.iphoneVoice ? { ownerSessions } : {}),
    conversationStore: store, piAgent: tapped, piAuth: secretAuth, toolCallStore,
    ...(options.ownerInteractions ? { ownerInteractions: options.ownerInteractions } : {}),
    proactiveConversationContext: createProactiveConversationContext(
      parityOwner, { get: async () => undefined },
      {
        read: async () => undefined, select: async () => true,
        async message({ messageId }) {
          const found = piStore.messages.find(item => item.messageId === messageId);
          return found && { ...found, ownerObjectId: parityOwner, text: found.text ?? '',
            evidence: [...found.evidence ?? []], followUpIds: [...found.followUpIds ?? []] };
        },
      }, piStore, () => fixedNow, store,
    ),
    notifyReply: (reply) => { replyPushes.push({ sessionId: reply.sessionId, messageId: reply.messageId }); },
    awaitReplyNotificationApproval: async () => {},
    ...(options.appleMapsServer ? { appleMapsServer: options.appleMapsServer } : {}),
    modules: [
      ...counted([coreModule, createConversationModule()]),
      createVoiceRelayModule({
        ...(options.voiceDrainMs !== undefined ? { drainTimeoutMs: options.voiceDrainMs } : {}),
        getToken: async () => 'token',
        connect: () => new WebSocket(upstreamUrl),
        connectTranscription: () => new WebSocket(maiUpstreamUrl),
        ...(greetingContinuity ? { greetingContinuity } : {}),
      }),
      ...counted([
        { id: 'parity', tools: fixtureTools(), registerRoutes: async () => {} },
        ...(options.modules ? options.modules(store) : daily.modules),
        createGoogleModule(options.googleFake?.client ?? google, {
          timeZone: 'Europe/Copenhagen', now: options.googleFake?.now ?? (() => fixedNow),
          // Pending changes must share the clock that stamps Dan's messages, or no later reply could confirm them.
          pendingActions: new PendingGoogleActions(() => (store.messages.at(-1)?.at.getTime() ?? fixedNow.getTime()) + 1),
        }),
      ]),
      { id: 'pi', tools: [], registerRoutes: createPiRoutes({ gateway, registry, auth: secretAuth, monthlyCapDkk: options.monthlyCapDkk ?? 250 }) },
      ...(liveService ? [createLiveTrialModule({
        trial: { deployment: 'gpt-live-1.2', backendDeployment: 'fake-backend-deployment' },
        ports: createLiveFoundryTrialPorts({ baseUrl: liveService.baseUrl, credential: () => ({ [FAKE_API_KEY_HEADER]: FAKE_API_KEY }) }),
        clock: options.liveClock ?? manualClock(),
      })] : []),
    ],
  });
  app.jarvisActivityHub.subscribe((event) => { activity.push({ ...event }); });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;

  let rpc = 0;
  async function mcp(tool: 'find_tools' | 'call_tool', args: Record<string, unknown>): Promise<McpOutcome> {
    rpc += 1;
    const response = await app.inject({
      method: 'POST', url: piMcpPath, remoteAddress: '10.0.0.9',
      headers: {
        authorization: `Bearer jp.${mcpSecret}`, accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18',
        'content-type': 'application/json',
      },
      payload: { jsonrpc: '2.0', id: rpc, method: 'tools/call', params: { name: tool, arguments: args } },
    });
    const data = response.body.includes('data:') ? response.body.split('\n').find(line => line.startsWith('data:'))!.slice(5) : response.body;
    const json = data ? JSON.parse(data) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } } : undefined;
    const text = json?.result?.content?.[0]?.text;
    return { status: response.statusCode, isError: json?.result?.isError === true, body: text?.startsWith('{') ? JSON.parse(text) : undefined };
  }

  const headers = { authorization: 'Bearer a.b.c', 'content-type': 'application/json' };
  let chatSession: string | undefined;
  const chat: ParityWorld['chat'] = {
    async session(language = 'en') {
      chatSession ??= (await store.createSession({ channel: 'chat', language })).id;
      return chatSession;
    },
    async start(text) {
      const sessionId = await chat.session();
      const ended = app.inject({ method: 'POST', url: `/conversation/sessions/${sessionId}/turns`, headers, payload: { text } })
        .then((response): ChatTurn => ({ status: response.statusCode, sessionId, events: response.statusCode === 200 ? parseEvents(response.body) : [] }));
      return { sessionId, ended };
    },
    async turn(text) { return (await chat.start(text)).ended; },
    async cancel(sessionId, messageId) {
      return (await app.inject({ method: 'POST', url: `/conversation/sessions/${sessionId}/turns/${messageId}/cancel`, headers, payload: {} })).statusCode;
    },
    async steer(sessionId, text) {
      return (await app.inject({ method: 'POST', url: `/conversation/sessions/${sessionId}/steer`, headers, payload: { text } })).statusCode;
    },
    async reattach(sessionId, messageId) {
      const response = await app.inject({ method: 'GET', url: `/conversation/sessions/${sessionId}/turns/${messageId}/events`, headers });
      return { status: response.statusCode, sessionId, events: response.statusCode === 200 ? parseEvents(response.body) : [] };
    },
  };

  async function openVoice(voiceOptions?: { readonly scope: 'iphone' | 'windows' }): Promise<VoiceCall> {
    const before = upstreamSockets.length;
    const beforeMai = maiSockets.length;
    const scope = voiceOptions?.scope ?? (options.iphoneVoice ? 'iphone' : undefined);
    const query = scope ? `?scope=${scope}` : '';
    const token = options.iphoneVoice && scope === 'iphone' ? liveIphoneToken : 'aaa.bbb.ccc';
    const browser = new WebSocket(`ws://127.0.0.1:${port}/voice${query}`, [VOICE_SUBPROTOCOL, `jarvis.auth.${token}`]);
    const received: Array<Record<string, unknown>> = [];
    browser.on('message', (data) => { received.push(JSON.parse(data.toString()) as Record<string, unknown>); });
    cleanups.push(async () => { browser.terminate(); });
    await until(
      () => received.some(event => event.type === 'jarvis.session.ready') &&
        upstreamSockets.length === before + 1 &&
        maiSockets.length === beforeMai + 1 &&
        maiStateBySocket.get(maiSockets[beforeMai]!)?.sessionUpdated === true,
      'GPT-Realtime 2.1 + MAI relay readiness',
    );
    browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    const socket = upstreamSockets[before]!;
    const maiSocket = maiSockets[beforeMai]!;
    const maiState = maiStateBySocket.get(maiSocket)!;
    browser.on('message', (data) => {
      if (maiState.inFlight?.stage !== 'awaiting_transcript_completed') return;
      const event = JSON.parse(data.toString()) as Record<string, unknown>;
      if (event.type === 'jarvis.voice.input_transcript.completed' && event.transcript === maiState.inFlight.utterance.trimmedText) {
        completeTranscriptWait(maiState);
      }
    });
    browser.on('close', () => {
      maiState.inFlight = undefined;
      maiState.queued.length = 0;
    });
    const ready = received.find(event => event.type === 'jarvis.session.ready')!;
    const delegationIds: string[] = [];
    return {
      sessionId: String(ready.sessionId),
      providerFrame: event => socket.send(JSON.stringify(event)),
      responseCreates: () => eventsBySocket.get(socket)!.filter(event => event.type === 'response.create'),
      received,
      outputs: () => eventsBySocket.get(socket)!.flatMap((event) => {
        const item = event.item as Record<string, unknown> | undefined;
        return event.type === 'conversation.item.create' && item?.type === 'function_call_output' && typeof item.output === 'string'
          ? [JSON.parse(item.output) as Record<string, unknown>] : [];
      }),
      commentary: () => eventsBySocket.get(socket)!
        .filter(event => event.type === 'conversation.item.create')
        .flatMap((event) => {
          const item = event.item as Record<string, unknown> | undefined;
          if (item?.type !== 'function_call_output' || typeof item.call_id !== 'string' || typeof item.output !== 'string') return [];
          const parsed = JSON.parse(item.output) as { answer?: unknown; message?: unknown };
          const content = typeof parsed.answer === 'string'
            ? parsed.answer
            : typeof parsed.message === 'string'
              ? parsed.message
              : '';
          return content ? [{ delegationId: item.call_id, content }] : [];
        }),
      say(text, sayOptions = {}) {
        utterances += 1;
        const id = sayOptions.id ?? `u${utterances}`;
        const itemId = `${id}-item`;
        if (sayOptions.delegate !== false) delegationIds.push(`${id}-d`);
        const words = text.split(/(?<= )/u);
        const size = Math.max(1, Math.ceil(words.length / 3));
        const audio = Buffer.alloc(320, 7).toString('base64');
        const speechBoundaryEvents: Array<Record<string, unknown>> = [
          { type: 'input_audio_buffer.speech_started', event_id: `${id}-start`, item_id: itemId },
          { type: 'input_audio_buffer.committed', event_id: `${id}-commit`, item_id: itemId },
        ];
        const maiEvents: Array<Record<string, unknown>> = [];
        for (let index = 0; index * size < words.length; index += 1) {
          maiEvents.push({
            type: 'conversation.item.input_audio_transcription.delta',
            event_id: `${id}-in-${index}`,
            item_id: itemId,
            delta: words.slice(index * size, (index + 1) * size).join(''),
          });
        }
        maiEvents.push({
          type: 'conversation.item.input_audio_transcription.completed',
          event_id: `${id}-in-done`,
          item_id: itemId,
          transcript: text,
        });
        // Without a tool call the words are only heard: GPT-Realtime 2.1 did not invoke `ask_jarvis`.
        const toolCallEvent: Record<string, unknown> | undefined = sayOptions.delegate === false
          ? undefined
          : {
              type: 'response.done',
              event_id: `${id}-call`,
              response: {
                id: `${id}-resp`,
                status: 'completed',
                output: [{
                  type: 'function_call',
                  call_id: `${id}-d`,
                  name: 'ask_jarvis',
                  arguments: JSON.stringify({ request: text }),
                }],
              },
            };
        const sendSpeechBoundary = () => {
          if (socket.readyState !== WebSocket.OPEN) return;
          for (const event of speechBoundaryEvents) socket.send(JSON.stringify(event));
        };
        const sendToolCall = toolCallEvent
          ? () => {
              if (socket.readyState !== WebSocket.OPEN) return;
              socket.send(JSON.stringify({ type: 'response.created', event_id: `${id}-created`, response: { id: `${id}-resp` } }));
              if (sayOptions.preamble) {
                socket.send(JSON.stringify({ type: 'response.output_audio_transcript.done', event_id: `${id}-pre`, response_id: `${id}-resp`, transcript: sayOptions.preamble }));
              }
              socket.send(JSON.stringify(toolCallEvent));
            }
          : undefined;
        const sendMai = () => {
          if (maiSocket.readyState !== WebSocket.OPEN) return;
          for (const event of maiEvents) maiSocket.send(JSON.stringify(event));
        };
        maiState.queued.push({
          trimmedText: text.trim(),
          sendAudio: () => {
            if (browser.readyState !== WebSocket.OPEN) return;
            browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio }));
          },
          sendSpeechBoundary,
          sendMai,
          ...(sendToolCall ? { sendToolCall } : {}),
        });
        startNextUtterance(maiState);
        return {
          replay() {
            sendSpeechBoundary();
            sendToolCall?.();
            sendMai();
          },
        };
      },
      disconnect() { browser.terminate(); },
      stopWork(callId) { browser.send(JSON.stringify({ type: 'jarvis.voice.work.stop', callId })); },
      type(text, pressId) {
        utterances += 1;
        const id = `u${utterances}`;
        delegationIds.push(`${id}-d`);
        typedCalls.set(text, id);
        const clientMessageId = pressId ?? `5b0e7a11-3c2d-4f10-9a01-${String(utterances).padStart(12, '0')}`;
        browser.send(JSON.stringify({ type: 'jarvis.voice.input_text', clientMessageId, text }));
      },
      delegations: () => [...delegationIds],
      lastCommentaryAt: () => commentaryAt,
      async settle() {
        settles += 1;
        const eventId = `settle-${settles}`;
        maiSocket.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', event_id: eventId, delta: ' ' }));
        await until(() => received.some(event => event.type === 'jarvis.voice.input_transcript.delta' && event.eventId === eventId), 'the relay to take in what MAI sent');
      },
      async end() {
        if (browser.readyState !== WebSocket.OPEN) return;
        browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
        await until(() => received.some(event => event.type === 'jarvis.session.ended' || event.type === 'jarvis.session.failed'), 'voice session end');
      },
    };
  }

  async function openLive(scopeOrResume = 'iphone', recover = false): Promise<LiveCall> {
    const scope = scopeOrResume === 'windows' ? 'windows' : 'iphone';
    const resume = scopeOrResume === scope ? undefined : scopeOrResume;
    if (!liveService) throw new Error('openLive needs a world created with live: true');
    let typedIds = 0;
    const device = connectLiveDevice({
      port, path: `/voice/live?scope=${scope}`, protocols: [VOICE_SUBPROTOCOL, `jarvis.auth.${scope === 'windows' ? liveWindowsToken : liveIphoneToken}`],
      newId: () => liveTypedId(++typedIds), owner: parityOwner,
    });
    cleanups.push(async () => { device.close(); });
    await until(() => device.state() === 'entry', 'the Live entry frame');
    device.offer(liveOffer, resume ? { resume, ...(recover ? { onlyIfIdle: true as const } : {}) } : {});
    await until(() => device.state() === 'live', 'jarvis.live.ready');
    const providerSession = liveService.sessionIds().at(-1)!;
    await until(() => liveService.attached(providerSession), 'the Live sideband');
    const delegationIds: string[] = [];
    // The provider's session timeline in ms: each utterance starts after the delegation that ended the one before it.
    let timeline = 0;
    const outputs: LiveCall['outputs'] = () => liveService.received(providerSession).flatMap(frame => {
      const item = frame.type === 'response.item.create' ? frame.item as Record<string, unknown> | undefined : undefined;
      if (item?.type !== 'function_call_output' || typeof item.call_id !== 'string' || typeof item.output !== 'string') return [];
      return [{ delegationId: item.call_id.replace(/-call$/u, ''), output: JSON.parse(item.output) as Record<string, unknown> }];
    });
    const delegationFrames = new Map<string, Array<Record<string, unknown>>>();
    const redeliver = (id: string) => { for (const frame of delegationFrames.get(id) ?? []) liveService.emit(providerSession, frame); };
    return {
      device,
      transcript(delta, delayMs = 10) {
        timeline += delayMs;
        liveService.emit(providerSession, { type: 'session.output_transcript.delta', delta, start_ms: timeline, end_ms: timeline + 500 });
        timeline += 500;
      },
      sessionId: device.binding()!.jarvisSessionId,
      hear(text) {
        liveService.emit(providerSession, { type: 'session.input_transcript.delta', delta: text, start_ms: timeline + 100, end_ms: timeline + 1100 });
        timeline += 1300;
      },
      say(text) {
        const id = `live-d${delegationIds.length + 1}`;
        delegationIds.push(id);
        const middle = Math.max(1, Math.floor(text.length / 2));
        const start = timeline + 100;
        const end = start + 1_000;
        liveService.emit(providerSession, { type: 'session.input_transcript.delta', delta: text.slice(0, middle), start_ms: start, end_ms: start + 500 });
        liveService.emit(providerSession, { type: 'session.input_transcript.delta', delta: text.slice(middle), start_ms: start + 500, end_ms: end });
        delegationFrames.set(id, [
          { type: 'session.delegation.created', offset_ms: end + 100, delegation: { id, type: 'delegation', target: 'responses', response_id: `${id}-response` } },
          // The model's own paraphrase is never what runs; only the provider's transcript of Dan is.
          {
            type: 'response.event', delegation_id: id,
            event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: `${id}-call`, name: 'ask_jarvis', arguments: JSON.stringify({ request: 'the model paraphrase' }) } },
          },
          { type: 'response.event', delegation_id: id, event: { type: 'response.completed' } },
        ]);
        redeliver(id);
        timeline = end + 200;
        return id;
      },
      redeliver,
      delegations: () => [...delegationIds],
      outputs,
      commentary: () => liveService.received(providerSession).flatMap((frame, index, frames) => {
        if (frame.type !== 'session.commentary.append') return [];
        const result = frames.slice(index + 1).find(later => later.type === 'response.item.create')?.item as { call_id?: string } | undefined;
        const before = result?.call_id?.replace(/-call$/u, '');
        return [{ delegationId: frame.delegation_id, content: String(frame.content), ...(before ? { before } : {}) }];
      }),
      sideband: () => liveService.received(providerSession),
      session: liveService.creates.at(-1)!.session,
      async confirmClose() {
        await until(() => liveService.received(providerSession).some(frame => frame.type === 'session.close'), 'provider close request');
        liveService.closeSession(providerSession, 'close_requested', { input_tokens: 12 });
        await until(() => !liveService.attached(providerSession), 'provider close acknowledgement');
      },
      async end() {
        if (device.state() !== 'live') return;
        device.end();
        await until(() => device.state() === 'ended' || device.closedWith() !== undefined, 'the Live call to end');
      },
    };
  }

  Object.assign(world, {
    liveOrigin: liveService?.baseUrl, failNextLiveCreate: (status: number) => liveService!.failNextCreate({ status }),
    app, store, piStore, gateway, voiceAgent: tapped, foundry, logs, activity, begun, grants, usage, googleCalls, replyPushes, taps, persona, daily, today, tomorrow,
    registrySize: () => registry.size, mcp, chat, openVoice, openLive,
    grantFacts: (): GrantFacts[] => grants.map(grant => ({
      ownerObjectId: grant.ownerObjectId, sessionId: grant.sessionId, messageId: grant.messageId,
      activation: grant.activation ? { type: grant.activation.type, source: grant.activation.source } : null,
      results: grant.results.map(result => ({ tool: result.tool, outcome: result.outcome })),
      requests: grant.requests.count, actions: grant.actions.count, discovered: [...grant.discovered].sort(), aborted: grant.signal.aborted,
    })),
    piTurnLogs: () => logs.filter(record => record.msg === 'pi.turn'),
    async close() {
      for (const timer of speechTimers) clearTimeout(timer);
      for (const socket of upstreamSockets) socket.terminate();
      for (const socket of maiSockets) socket.terminate();
      await app.close();
      await liveService?.stop();
      upstream.close();
      maiUpstream.close();
    },
  });
  cleanups.push(() => world.close());
  return world;
}
